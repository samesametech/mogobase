// The reconnect rule of every mogobase client socket: jittered waits, failures kept until a socket stays up,
// no wait once back online or in view, and a fresh handshake when the session changes (liveSession.ts).
import { jitteredDelay } from "./backoff"
import { onLiveSessionChange } from "./liveSession"

/** A socket that stayed open this long had recovered: its earlier failures stop counting. */
export const SOCKET_STABLE_MS = 10_000

// retryNow skips a wait at most this soon after the last attempt: rows mounting while the server is down
// otherwise made a handshake each.
export const RETRY_NOW_FLOOR_MS = 1_000

export type ClientSocket = {
  /** Sends `msg` as JSON on the open socket; false while it (re)connects. */
  send: (msg: object) => boolean
  /** A waiting reconnect goes now (at most once a second), so a new live query does not wait out the backoff. */
  retryNow: () => void
  /** Closes for good. */
  close: () => void
}

export type ClientSocketOptions = {
  url: () => string
  /** Names the socket in warnings. */
  label: string
  /** The socket opened: send what it carries (a new socket has nothing on the server). `send` reaches this socket only. */
  onOpen: (send: (msg: object) => boolean) => void
  onMessage: (msg: any) => void
  /** The socket went down: it closed or failed to open, or was dropped for a session change. Not called by close(). */
  onDown?: (why: "closed" | "session") => void
  /** The longest wait between attempts (default 30 s; the sync engines keep 3 s, as their old fixed retry). */
  maxWaitMs?: number
}

const offline = () => typeof navigator !== "undefined" && navigator.onLine === false

// Closed mid-handshake, a browser logs an error: a socket still connecting is closed once it opens.
function closeQuietly(socket: WebSocket) {
  if (socket.readyState === WebSocket.CONNECTING) socket.addEventListener("open", () => socket.close(), { once: true })
  else socket.close()
}

export function openClientSocket(opts: ClientSocketOptions): ClientSocket {
  let socket: WebSocket | null = null
  let openedAt = 0
  let attemptedAt = 0
  let failures = 0
  // A retry is waiting, for its timer or for the network.
  let due = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let closed = false

  const retry = (why: string) => {
    if (closed) return
    failures++
    due = true
    // Offline, it waits for the network, with the longest wait as a fallback: navigator.onLine can be wrong.
    const wait = jitteredDelay(offline() ? Infinity : failures, opts.maxWaitMs)
    console.warn(`[mogobase] ${opts.label} ws ${why}; ${offline() ? "offline, " : ""}reconnecting in ${wait}ms`)
    timer = setTimeout(connect, wait)
  }

  const connect = () => {
    clearTimeout(timer)
    timer = undefined
    due = false
    attemptedAt = Date.now()
    let s: WebSocket
    try {
      s = new WebSocket(opts.url())
    } catch (err) {
      opts.onDown?.("closed")
      return retry(`could not open (${err})`)
    }
    socket = s
    s.addEventListener("open", () => {
      if (socket !== s) return
      openedAt = Date.now()
      opts.onOpen((msg) => sendOn(s, msg))
    })
    s.addEventListener("message", (event) => {
      if (socket !== s) return
      let msg: unknown
      try {
        msg = JSON.parse(typeof event.data === "string" ? event.data : String(event.data))
      } catch {
        return
      }
      opts.onMessage(msg)
    })
    s.addEventListener("close", (event) => {
      if (socket !== s) return
      socket = null
      if (openedAt && Date.now() - openedAt >= SOCKET_STABLE_MS) failures = 0
      openedAt = 0
      opts.onDown?.("closed")
      retry(`closed (${event.code})`)
    })
  }

  const resume = () => {
    if (due && !closed && !offline()) connect()
  }
  const retryNow = () => {
    if (Date.now() - attemptedAt >= RETRY_NOW_FLOOR_MS) resume()
  }
  // A tab brought into view while the server is down would otherwise try once per focus.
  const onVisibility = () => {
    if (document.visibilityState === "visible") retryNow()
  }

  // An async onOpen that finishes after its socket was replaced must not send on the new one.
  const sendOn = (s: WebSocket, msg: object): boolean => {
    if (socket !== s || s.readyState !== WebSocket.OPEN) return false
    s.send(JSON.stringify(msg))
    return true
  }

  const drop = (): boolean => {
    const s = socket
    socket = null
    openedAt = 0
    if (s) closeQuietly(s)
    return s !== null
  }

  const reconnect = () => {
    if (closed) return
    if (drop()) opts.onDown?.("session")
    failures = 0
    connect()
  }

  const offSession = onLiveSessionChange(reconnect)
  if (typeof window !== "undefined") window.addEventListener("online", resume)
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibility)
  connect()

  return {
    send: (msg) => socket !== null && sendOn(socket, msg),
    retryNow,
    close() {
      if (closed) return
      closed = true
      clearTimeout(timer)
      offSession()
      if (typeof window !== "undefined") window.removeEventListener("online", resume)
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibility)
      drop()
    },
  }
}
