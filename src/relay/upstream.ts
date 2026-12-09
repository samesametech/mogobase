// The relay's connection to one owner for one browser socket: opened with the person's token, renewed in place before
// the token ends, reconnected when it drops.
import { WebSocket } from "ws"
import { jitteredDelay } from "@/runtime/backoff"
import { RETRY_NOW_FLOOR_MS, SOCKET_STABLE_MS } from "@/runtime/clientSocket"
import { inTime } from "@/server/inTime"
import { readSid, sidKey, type Sid } from "@/server/liveQuery"
import { CLOSE_EXPIRED, CLOSE_REFUSED } from "@/server/socketCaller"

export type RelayOwner = {
  /** The address of the owner's `attachMogobaseWebSocket`, its path included: `ws://orders.internal:4100/ws`. */
  url: string
  /**
   * The person's token for this owner, asked on each connect and before each token ends. Null: they are signed out,
   * which ends their live queries. A throw is an outage, and so is no answer within 10 s: it is asked again.
   */
  token(): string | null | Promise<string | null>
  /** Sent with the handshake, for the owner's `authorize` to read. */
  headers?: Record<string, string>
}

export type Upstream = {
  /** The connection, while it is open. */
  socket(): WebSocket | undefined
  /** A query's message: sent now, or with the rest of the tab's when the connection opens. */
  subscribe(text: string): void
  /** A page load's: dropped while there is no connection, since the first page is read again when there is. */
  send(text: string): void
  unsubscribe(sid: Sid | undefined): void
  /** For good: the browser has gone. */
  close(): void
}

const HANDSHAKE_TIMEOUT_MS = 10_000
// The longest answer an owner may give: a longer one ends the connection, which asks for it again and again.
const MAX_OWNER_PAYLOAD = 32 * 1024 * 1024

// Of what the token has left, at random between the two: each renewal re-reads every live query, and the tabs one restart
// brought back renewed together. A token() that keeps its token answers it again, and is asked again nearer the end.
const RENEW_AFTER = [1 / 2, 2 / 3] as const
const RENEW_FLOOR_MS = 500
// How long a token() may take to notice that its token has ended: a cache's, and two machines' clocks apart.
const STALE_TOKEN_MS = 60_000
// How far two machines' clocks may differ on when a token ends.
const CLOCKS_APART_MS = 10_000
// How often a connection is looked at for having no live query left.
const IDLE_CHECK_MS = 60_000

export function openUpstream(
  owner: RelayOwner,
  tab: {
    /** Whether the tab has a live query here (a closed one has none): without one it is neither renewed nor reconnected. */
    wanted(): boolean
    opened(ws: WebSocket): void
    /** A frame for the browser, as text and parsed, and the key of its sid. */
    frame(raw: string, frame: any, key: string): void
    /** The owner refused the person, they are signed out, or no live query is left. A new one connects again. */
    ended(): void
    /** What the connection holds unsent has changed. */
    sent(): void
  }
): Upstream {
  let ws: WebSocket | undefined
  let asking = false // for a token to connect with

  let failures = 0
  let attemptedAt = 0
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let checkTimer: ReturnType<typeof setTimeout> | undefined
  let tokenTimer: ReturnType<typeof setTimeout> | undefined
  // The token that last ended a connection by ending.
  let spent: { token: string; at: number } | undefined
  // The unsubscribes the owner has yet to answer, by sid: until it does, a frame for the sid is of what was dropped.
  const dropped = new Map<string, number>()

  const socket = () => (ws?.readyState === WebSocket.OPEN ? ws : undefined)
  const send = (text: string): boolean => {
    const s = socket()
    s?.send(text, tab.sent)
    if (s) tab.sent()
    return !!s
  }

  const disconnect = () => {
    clearTimeout(retryTimer)
    clearTimeout(checkTimer)
    clearTimeout(tokenTimer)
    dropped.clear()
    failures = 0
    const s = ws
    ws = undefined
    s?.terminate()
  }
  const end = () => {
    disconnect()
    tab.ended()
  }

  const askToken = () => inTime("token()", () => owner.token(), (timer) => (tokenTimer = timer))

  const retry = (why: unknown) => {
    if (!tab.wanted()) return end()
    failures++
    // Once per outage, not once per attempt of every tab.
    if (failures === 1) console.warn(`[mogobase/relay] no connection to ${owner.url}, trying again:`, why)
    retryTimer = setTimeout(connect, jitteredDelay(failures))
  }

  const connect = async () => {
    if (!tab.wanted()) return end()
    attemptedAt = Date.now()
    let token: string | null
    let s: WebSocket
    asking = true
    try {
      token = await askToken()
    } catch (err) {
      return retry(err)
    } finally {
      asking = false
    }
    if (!token || !tab.wanted()) return end()
    try {
      s = new WebSocket(owner.url, {
        headers: { ...owner.headers, authorization: `Bearer ${token}` },
        handshakeTimeout: HANDSHAKE_TIMEOUT_MS,
        maxPayload: MAX_OWNER_PAYLOAD,
        perMessageDeflate: false, // an owner's few compressed bytes could be many here
        autoPong: false,
      })
    } catch (err) {
      return retry(err) // an address or a token no request can carry
    }
    ws = s
    follow(s, token)
  }

  const follow = (s: WebSocket, token: string) => {
    let openedAt = 0
    let status: number | undefined
    let failure: unknown
    let expiresAt = Infinity
    let renewAt = Infinity
    let offered = token // in renewal, until the owner takes it

    const checkLater = () => {
      clearTimeout(checkTimer)
      checkTimer = setTimeout(check, Math.min(renewAt - Date.now(), IDLE_CHECK_MS))
    }
    const check = () => {
      if (!tab.wanted()) return end()
      if (Date.now() >= renewAt) return void renew()
      checkLater()
    }
    const renewLater = () => {
      const share = RENEW_AFTER[0] + Math.random() * (RENEW_AFTER[1] - RENEW_AFTER[0])
      renewAt = Date.now() + Math.max((expiresAt - Date.now()) * share, RENEW_FLOOR_MS)
      checkLater()
    }
    const renew = async () => {
      let next: string | null
      try {
        next = await askToken()
      } catch (err) {
        if (ws !== s) return
        console.warn(`[mogobase/relay] no new token for ${owner.url}, trying again:`, err)
        return renewLater()
      }
      if (ws !== s) return
      if (!next) return end()
      offered = next
      send(JSON.stringify({ type: "authorize", token: next })) // answered with an Authorized frame
    }

    s.on("open", () => {
      if (ws !== s) return
      openedAt = Date.now()
      checkLater()
      tab.opened(s)
    })
    s.on("message", (data) => {
      if (ws !== s) return
      const raw = String(data)
      let frame: any
      try {
        frame = JSON.parse(raw)
      } catch {}
      if (!frame || typeof frame !== "object") return
      if (frame.type === "Authorized") {
        if (frame.success) {
          token = offered
          // Null, JSON's Infinity: a token that does not end.
          expiresAt = typeof frame.expiresIn === "number" ? Date.now() + frame.expiresIn : Infinity
        }
        return renewLater()
      }
      const sid = readSid(frame.sid)
      if (sid === null) return // none a browser can have, and perhaps no value that makes a key
      const key = sidKey(sid)
      const left = dropped.get(key) ?? 0
      if (frame.type === "Unsubscribed") return void (left > 1 ? dropped.set(key, left - 1) : dropped.delete(key))
      if (!left) tab.frame(raw, frame, key)
    })
    s.on("unexpected-response", (_req, res) => {
      status = res.statusCode
      s.terminate()
    })
    s.on("error", (err) => {
      failure ??= err
      s.terminate() // 'close' follows: at once, not when an owner that broke the protocol has answered
    })
    s.on("close", (code) => {
      if (ws !== s) return
      ws = undefined
      clearTimeout(checkTimer)
      clearTimeout(tokenTimer)
      dropped.clear()
      // Offered again just before its end and refused, a token has ended by another clock. A new one refused is not it.
      const ending = expiresAt - Date.now() < CLOCKS_APART_MS
      if (code === CLOSE_EXPIRED || (code === CLOSE_REFUSED && ending)) spent = { token, at: Date.now() }
      const stale = offered === spent?.token && Date.now() - spent.at < STALE_TOKEN_MS
      if ((code === CLOSE_REFUSED || status === 401) && !stale) return end()
      if (openedAt && Date.now() - openedAt >= SOCKET_STABLE_MS) failures = 0
      retry(status ?? failure ?? code)
    })
  }

  return {
    socket,
    subscribe(text) {
      if (send(text) || ws || asking) return
      // Not waiting out a backoff, but at most once a second: a refusal would otherwise let a client that asks again at
      // once make a handshake per round trip.
      clearTimeout(retryTimer)
      retryTimer = setTimeout(connect, Math.max(0, attemptedAt + RETRY_NOW_FLOOR_MS - Date.now()))
    },
    send: (text) => void send(text),
    unsubscribe(sid) {
      const key = sidKey(sid)
      if (send(JSON.stringify({ type: "unsubscribe", sid }))) dropped.set(key, (dropped.get(key) ?? 0) + 1)
    },
    close: disconnect,
  }
}
