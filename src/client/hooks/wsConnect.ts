// With `sharedSocket` (opt-in), live queries share the tab's one socket, each a `sid` subscription (protocol guide):
// browsers open sockets to a host one at a time, so a socket per query queued a page's handshakes.
import { jitteredDelay, openClientSocket, type ClientSocket } from "../../runtime"

// Read in a try: with no `process` global and no bundler replacement of these, reading them throws.
function envUrl(): string | undefined {
  try {
    return process.env.NEXT_MOGOBASE_URL || process.env.MOGOBASE_URL
  } catch {
    return undefined
  }
}

export function wsUrl(): string {
  const override = envUrl()
  if (override) return override.replace(/^http/, "ws") + "/ws"
  if (typeof window !== "undefined") {
    const proto = window.location.protocol === "https:" ? "wss:" : "ws:"
    return `${proto}//${window.location.host}/ws`
  }
  return "ws://localhost:3000/ws"
}

export type LiveConnection = {
  /** A follow-up request for this live query (a page load); false while the socket is not open. */
  send: (msg: object) => boolean
  close: () => void
}

type Listener = (frame: any) => void
type LiveMessage = { type: string; name?: string; [key: string]: unknown }

/** Subscribes `msg` (a `query` or `paginated-query` message); its frames go to `onFrame`. */
export function openLive(msg: LiveMessage, onFrame: Listener, shared = false): LiveConnection {
  return shared ? subscribeOnTab(msg, onFrame) : openOwn(msg, onFrame)
}

function openOwn(msg: LiveMessage, onFrame: Listener): LiveConnection {
  return openClientSocket({ url: wsUrl, label: `${msg.type} ${msg.name}`, onOpen: (send) => send(msg), onMessage: onFrame })
}

// A tab with no live queries lets its socket go; the wait rides out a remount (Strict Mode, a route change).
const IDLE_CLOSE_MS = 5_000
// The server's refusal past maxSubscriptionsPerSocket: the live query waits for room rather than failing.
const OVER_CAP = /^Too many subscriptions/
// The server frees a lingering place without a word (its run ends, at most 15 s later), and a refusal runs no
// handler: a waiting live query tries at most this far apart.
const OVER_CAP_MAX_WAIT_MS = 4_000

type Subscription = {
  sid: string
  msg: LiveMessage
  onFrame: Listener
  refusals: number
  retry?: ReturnType<typeof setTimeout>
  // Its latest send's: a frame with another answers an earlier send of the sid (a taken-back query's old one).
  rid: number
  // Sent and neither refused nor ended: it holds a place on the server (made on accepting it), which closing it frees.
  held: boolean
  // Sent early into a place another freed: a refusal of that try (a run still held it) does not lengthen its backoff.
  woken: boolean
}

const subs = new Map<string, Subscription>()
// A tick's closes and opens (React runs a commit's cleanups and mounts in one) are sent at its end, by `flush`:
// an open of a query closed in that tick keeps its sid whatever the mount order, and unsubscribes go out first.
const closing = new Set<Subscription>()
const opening = new Set<Subscription>()
let flushing = false
let tab: ClientSocket | null = null
let idleTimer: ReturnType<typeof setTimeout> | undefined
let lastSid = 0
let lastRid = 0

function subscribe(sub: Subscription) {
  clearTimeout(sub.retry)
  sub.retry = undefined
  opening.delete(sub)
  sub.rid = ++lastRid
  sub.held = !!tab?.send({ ...sub.msg, sid: sub.sid, rid: sub.rid })
}

// A place freed on the server goes to a live query waiting past the cap, rather than after its backoff.
function wakeOne() {
  // Not one closed this tick: sent now, its handler would run for a component that is gone.
  const waiting = [...subs.values()].find((s) => s.retry !== undefined && !closing.has(s))
  if (!waiting) return
  waiting.woken = true
  subscribe(waiting)
}

function route(frame: any) {
  const sub = subs.get(String(frame.sid))
  // An earlier send's refusal, end or rows would arm a retry, drop a place still held, or show the old component's page.
  if (!sub || frame.rid !== sub.rid) return
  const overCap = frame.ended && OVER_CAP.test(String(frame.error))
  if (frame.ended) {
    const freed = sub.held && !overCap
    sub.held = false
    if (freed) wakeOne()
  }
  if (overCap) {
    clearTimeout(sub.retry)
    if (!sub.woken && ++sub.refusals === 1) {
      console.warn(`[mogobase] ${frame.error}: ${sub.msg.name} waits for a place, trying again at most every ${OVER_CAP_MAX_WAIT_MS / 1000} s`)
    }
    const wait = jitteredDelay(sub.refusals, OVER_CAP_MAX_WAIT_MS)
    sub.woken = false
    sub.retry = setTimeout(() => subs.get(sub.sid) === sub && subscribe(sub), wait)
    return
  }
  if (frame.success) {
    sub.refusals = 0
    sub.held = true
    sub.woken = false
  }
  sub.onFrame(frame)
}

// Sent ahead of the unsubscribes, a route change's new queries were refused at the cap.
function flush() {
  flushing = false
  let freed = 0
  for (const sub of closing) {
    clearTimeout(sub.retry)
    subs.delete(sub.sid)
    opening.delete(sub)
    // Never sent, refused or ended, it holds nothing on the server to give back.
    if (!sub.held) continue
    tab?.send({ type: "unsubscribe", sid: sub.sid })
    freed++
  }
  closing.clear()
  while (freed-- > 0) wakeOne()
  for (const sub of [...opening]) subscribe(sub)
  if (!subs.size) idleTimer = setTimeout(closeIdle, IDLE_CLOSE_MS)
}

function schedule() {
  if (flushing) return
  flushing = true
  queueMicrotask(flush)
}

function subscribeOnTab(msg: LiveMessage, onFrame: Listener): LiveConnection {
  clearTimeout(idleTimer)
  // A new socket has no subscriptions on the server: every live query is sent on each open.
  tab ??= openClientSocket({ url: wsUrl, label: "live queries", onOpen: () => subs.forEach(subscribe), onMessage: route, onDown: dropPlaces })
  tab.retryNow()
  const key = JSON.stringify(msg)
  let sub = [...closing].find((s) => JSON.stringify(s.msg) === key)
  if (sub) {
    // Taken back and asked again on its sid, which the server replaces in place: the new component gets its own
    // answer (the old one had the last), and Strict Mode's first mount, never sent yet, goes out once.
    closing.delete(sub)
    sub.onFrame = onFrame
  } else {
    sub = { sid: String(++lastSid), msg, onFrame, refusals: 0, rid: 0, held: false, woken: false }
    subs.set(sub.sid, sub)
  }
  opening.add(sub)
  schedule()
  const own = sub
  let closed = false
  return {
    // Only for one holding a place: the server refuses a load for a sid it has no subscription for.
    send: (m) => !closed && own.held && !!tab?.send({ ...m, sid: own.sid, rid: own.rid }),
    close() {
      if (closed) return
      closed = true
      closing.add(own)
      schedule()
    },
  }
}

// A socket gone holds no place on the server.
function dropPlaces() {
  for (const sub of subs.values()) {
    sub.held = false
    sub.woken = false
  }
}

function closeIdle() {
  if (subs.size) return
  tab?.close()
  tab = null
}
