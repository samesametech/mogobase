// Live queries another app answers. This app's browsers speak the normal protocol to its own server, which passes each
// query to the app that owns it, in the name of the person at the browser. Nothing here needs a database.
import type { IncomingMessage, Server as HttpServer } from "http"
import { WebSocket, WebSocketServer } from "ws"
import { queryNotFound } from "@/server/handlers"
import { answerPings, startHeartbeat, type Heartbeat } from "@/server/heartbeat"
import {
  answerTypeOf,
  DEFAULT_MAX_BUFFERED_BYTES,
  DEFAULT_MAX_SUBSCRIPTIONS_PER_SOCKET,
  directionOf,
  invalidSidPayload,
  noPagePayload,
  numberOption,
  readRid,
  readSid,
  type Rid,
  type Sid,
  sidKey,
  tooManyPayload,
  withRid,
} from "@/server/liveQuery"
import { pullFailedFrame, pushFailedFrame, routeMessage } from "@/server/routeMessage"
import { CLOSE_REFUSED } from "@/server/socketCaller"
import { readWhile } from "@/server/socketLimits"
import { allowOrigins, handshakeGate, takeUpgrades, type AllowedOrigins } from "@/server/upgrade"
import { openUpstream, type RelayOwner, type Upstream } from "./upstream"

export type { RelayOwner }

/** Which owner answers a query, for one browser socket. Null: none does. */
export type RelayRoute = (name: string) => RelayOwner | null | undefined

export type RelayOptions = {
  /**
   * Whether to accept a browser's socket (by its cookies), and who answers its queries: null is 401, a throw 503. Asked
   * again of the same request before each token (the remote guide): null, or another owner for a query, closes it (4401).
   */
  accept(req: IncomingMessage): RelayRoute | null | undefined | Promise<RelayRoute | null | undefined>
  /**
   * Whose pages may connect. Default `"same-origin"`: those of the host they connect to, as the Host header names it.
   * Behind a proxy that changes that header, or for pages of another origin, list them: `["https://app.example.com"]`.
   */
  allowedOrigins?: AllowedOrigins
  /** The error a live query ends with when its owner refuses the person or they are signed out. Default "Unauthorized". */
  refusedError?: string
  /** The most live queries one browser socket may hold at once. Default 32. */
  maxSubscriptionsPerSocket?: number
  /** The longest message a browser may send, in bytes. Default 64 KiB. */
  maxPayload?: number
  /** While more than this waits to be sent on one of a browser's connections, none of them is read. Default 1 MiB. */
  maxBufferedBytes?: number
  /** As attachMogobaseWebSocket's, for the browsers' sockets and the owners' alike. Default 30 000. */
  heartbeatMs?: number
}

type Limits = { refusedError: string; maxSubscriptions: number; maxBufferedBytes: number }

/** Answers `path` on the app's own HTTP server with the live queries of the apps that own them. */
export function attachMogobaseRelay(server: HttpServer, path: string, options: RelayOptions) {
  const limits: Limits = {
    refusedError: options.refusedError ?? "Unauthorized",
    maxSubscriptions: numberOption("maxSubscriptionsPerSocket", options.maxSubscriptionsPerSocket, DEFAULT_MAX_SUBSCRIPTIONS_PER_SOCKET, 1),
    maxBufferedBytes: numberOption("maxBufferedBytes", options.maxBufferedBytes, DEFAULT_MAX_BUFFERED_BYTES, 0),
  }
  const maxPayload = numberOption("maxPayload", options.maxPayload, 64 * 1024, 1, false)
  const heartbeat = startHeartbeat(numberOption("heartbeatMs", options.heartbeatMs, 30_000, 0, false))
  // A copy each time: what an app's session middleware found, it keeps on the request, a signed-out session too.
  const accept = async (req: IncomingMessage) =>
    options.accept(Object.create(Object.getPrototypeOf(req), Object.getOwnPropertyDescriptors(req)))
  const gate = handshakeGate("relay", accept)
  const wss = new WebSocketServer({ noServer: true, autoPong: false, maxPayload, verifyClient: gate.verifyClient })
  allowOrigins("relay", wss, options.allowedOrigins ?? "same-origin")
  const tabs = new Set<ReturnType<typeof serveTab>>()
  let stopped = false

  wss.on("connection", (browser, req) => {
    const route = gate.granted(req)
    if (!route) return browser.terminate()
    const tab = serveTab(browser, route, () => accept(req), limits, heartbeat)
    const leave = () => {
      tabs.delete(tab)
      tab.close()
    }
    tabs.add(tab)
    heartbeat.watch(browser)
    answerPings(browser)
    browser.on("close", leave)
    // ws closes the socket then, but a browser that never completes that holds 'close' up for 30 s.
    browser.on("error", leave)
    browser.on("message", (data) => {
      if (stopped) return
      routeMessage(String(data), tab).catch((err) => console.warn("[mogobase/relay] message failed:", err))
    })
  })

  const giveBackUpgrades = takeUpgrades(server, path, wss)

  const stop = async () => {
    stopped = true
    giveBackUpgrades()
    heartbeat.stop()
    for (const tab of tabs) tab.close() // not on the browsers' 'close', which a silent one holds up for 30 s
    for (const browser of wss.clients) {
      browser.close(1001, "server stopping")
      browser.resume() // paused, it would never read the browser's answer to that
    }
    await new Promise<void>((resolve) => wss.close(() => resolve()))
  }

  return Object.assign(wss, { stop }) as typeof wss & { stop: () => Promise<void> }
}

/** One of a browser's live queries: the connection that answers it, and what asked for it. */
type Sub = {
  up: Upstream
  /** With the latest load's rid, as at the owner: an end sent here, or the answer to asking again, is that load's too. */
  msg: { type: string; name: string; sid?: Sid; rid?: Rid }
  /** All of it but the rid, as text: in memory it can be twenty times that. */
  body: string
  /** The rids its frames may carry: the latest one seen, and those of the loads sent since, in order. */
  rids: (Rid | undefined)[]
  ended: boolean
}

// Of loads not answered yet: a browser may send as many as it likes.
const MAX_RIDS = 64

// `body` is a message's text without its rid: a rid is put in without going through the rest of it again.
const textOf = (body: string, rid: Rid | undefined): string => (rid === undefined ? body : `{"rid":${JSON.stringify(rid)},${body.slice(1)}`)

const keyOf = (owner: RelayOwner): string => JSON.stringify([owner.url, Object.entries(owner.headers ?? {}).sort()])

function serveTab(
  browser: WebSocket,
  route: RelayRoute,
  accept: () => Promise<RelayRoute | null | undefined>,
  limits: Limits,
  heartbeat: Heartbeat
) {
  let closed = false
  let [asked, heard] = [0, 0] // the latest `accept`, and the latest that answered
  const subs = new Map<string, Sub>()
  // The tab's own, one per owner: shared with another tab, a slip could show one person another's answers.
  const upstreams = new Map<string, Upstream>()

  // Nothing is read for the tab while one of its sockets holds too much unsent: a browser that reads slowly then
  // holds up its owners (who hold their re-runs), and one that only asks is not heard.
  let full = false
  const readers = new WeakMap<WebSocket, () => void>()
  const settle = () => {
    const open = [browser, ...[...upstreams.values()].map((up) => up.socket())].filter((ws) => ws?.readyState === WebSocket.OPEN) as WebSocket[]
    full = open.some((ws) => ws.bufferedAmount > limits.maxBufferedBytes)
    for (const ws of open) {
      if (!readers.has(ws)) readers.set(ws, readWhile(ws, () => !full, heartbeat))
      readers.get(ws)!()
    }
  }
  const sendText = (text: string) => {
    if (browser.readyState !== WebSocket.OPEN) return
    browser.send(text, settle)
    settle()
  }
  const send = (payload: Record<string, unknown>) => sendText(JSON.stringify(payload))

  const refused = ({ msg, ended }: Sub) => {
    if (!ended) send(withRid({ type: answerTypeOf(msg.type), success: false, error: limits.refusedError, ended: true }, msg))
  }
  const close = () => {
    closed = true
    subs.clear()
    for (const up of upstreams.values()) up.close()
    upstreams.clear()
  }
  // For the browser to connect again, as whoever its cookies name now: they may be newer than those of its handshake.
  const leave = () => {
    close() // not on 'close', which a silent browser holds up for 30 s
    browser.close(CLOSE_REFUSED, "refused")
    browser.resume() // paused, it would never read the browser's answer to that
  }

  const upstreamFor = (owner: RelayOwner): Upstream => {
    const ownerKey = keyOf(owner)
    const known = upstreams.get(ownerKey)
    if (known) return known
    const mine = () => [...subs].filter(([, sub]) => sub.up === up)
    // Of who the person is now: a token() made when the socket was accepted goes on naming who they were then.
    const token = async () => {
      const nth = ++asked
      const now = await accept()
      if (closed) return null
      if (!now) {
        for (const sub of subs.values()) refused(sub)
        return leave(), null
      }
      if (nth > heard) {
        heard = nth
        route = now
      }
      const owners = mine().flatMap(([, sub]) => (sub.ended ? [] : [route(sub.msg.name)])) // its throw is an outage
      if (owners.some((o) => !o || keyOf(o) !== ownerKey)) {
        console.warn(
          `[mogobase/relay] accept no longer names ${owner.url}, with the same headers, for a live query: its browser is ` +
            `disconnected, to connect again. (Where accept answers differently each time, it never gets an answer.)`
        )
        return leave(), null
      }
      return owners[0]?.token() ?? null
    }
    const up: Upstream = openUpstream({ url: owner.url, headers: owner.headers, token }, {
      wanted: () => mine().some(([, sub]) => !sub.ended),
      opened(ws) {
        heartbeat.watch(ws, () => ws.isPaused)
        // An owner that owes answers reads none of ours meanwhile, pings included: what it sends shows that it lives.
        ws.on("message", () => heartbeat.heard(ws))
        answerPings(ws)
        for (const [key, sub] of mine()) sub.ended ? subs.delete(key) : up.send(textOf(sub.body, sub.msg.rid))
        settle()
      },
      frame(raw, frame, key) {
        const sub = subs.get(key)
        if (sub?.up !== up) return
        // Another rid is of a query this sid held before. Without rids an end of that one is taken for this one's, until
        // an answer follows.
        const nth = sub.rids.indexOf(readRid(frame.rid))
        if (nth >= 0) {
          sub.rids.splice(0, nth)
          if (frame.ended) sub.ended = true
          else if (frame.success) sub.ended = false
        }
        sendText(raw)
      },
      ended() {
        for (const [key, sub] of mine()) {
          subs.delete(key)
          refused(sub)
        }
        settle()
      },
      sent: settle,
    })
    upstreams.set(ownerKey, up)
    return up
  }

  const ownerOf = (name: unknown): RelayOwner | null => {
    if (typeof name !== "string") return null
    try {
      return route(name) ?? null
    } catch (err) {
      console.warn("[mogobase/relay] no owner for a query, its route threw:", err)
      return null
    }
  }

  const drop = (key: string) => {
    const sub = subs.get(key)
    subs.delete(key)
    sub?.up.unsubscribe(sub.msg.sid)
  }

  // A place for one more live query: a free one, or one whose query has ended.
  const hasRoom = (): boolean => {
    if (subs.size < limits.maxSubscriptions) return true
    const ended = [...subs].find(([, sub]) => sub.ended)
    if (ended) drop(ended[0])
    return !!ended
  }

  const live = (msg: any) => {
    if (closed) return
    const sid = readSid(msg.sid)
    if (sid === null) return send(withRid(invalidSidPayload(msg), msg))
    const key = sidKey(sid)
    if (msg.type === "unsubscribe") {
      drop(key)
      return send(withRid({ type: "Unsubscribed" }, msg))
    }
    const rid = readRid(msg.rid)
    let body: string
    try {
      body = JSON.stringify({ ...msg, rid: undefined }) // throws on one nested too deep
    } catch {
      return send(withRid({ success: false, error: "Invalid message" }, msg))
    }
    const held = subs.get(key)
    if (directionOf(msg.type)) {
      // An ended one is not asked again after a reconnect: if its owner went before it answered, nothing would.
      if (held?.msg.type !== "paginated-query" || held.ended) return send(withRid(noPagePayload(msg.type), msg))
      if (rid !== undefined && rid !== held.rids.at(-1)) {
        held.msg.rid = rid
        held.rids = [...held.rids, rid].slice(-MAX_RIDS)
      }
      return held.up.send(textOf(body, rid))
    }

    const owner = ownerOf(msg.name)
    if (!owner) {
      drop(key)
      const ended = sid === undefined ? {} : { ended: true }
      return send(withRid({ type: answerTypeOf(msg.type), success: false, error: queryNotFound(msg.name).message, ...ended }, msg))
    }
    if (!held && !hasRoom()) return send(withRid(tooManyPayload(msg, limits.maxSubscriptions), msg))
    const up = upstreamFor(owner)
    if (held && held.up !== up) drop(key)
    subs.set(key, { up, msg: { type: msg.type, name: msg.name, sid, rid }, body, rids: [rid], ended: false })
    up.subscribe(textOf(body, rid))
  }

  return {
    send,
    live,
    // As on a server that syncs nothing.
    sync(msg: any) {
      if (msg.type === "sync-pull") send(pullFailedFrame(msg, "Forbidden"))
      if (msg.type === "sync-push") send(pushFailedFrame(msg, "Forbidden"))
    },
    close,
  }
}
