// The signed-in session the app reports. A socket keeps its handshake's cookies, so a change reconnects
// every mogobase socket, in every tab (they share the cookies).

const CHANNEL = "mogobase-session"

type Session = string | number | null

let known = false
// This tab's last report, and the last value heard from any tab (this one included).
let own: Session = null
let seen: Session | undefined
const listeners = new Set<() => void>()
let channel: BroadcastChannel | null | undefined

function notify() {
  for (const listener of [...listeners]) listener()
}

function tabs(): BroadcastChannel | null {
  if (channel !== undefined) return channel
  channel = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel(CHANNEL)
  if (channel) {
    channel.onmessage = (event) => adopt(event.data)
    // Node keeps a process alive on an open channel; a browser has no unref.
    ;(channel as any).unref?.()
  }
  return channel
}

// Another tab's report: the cookies may have changed under this tab's sockets. One already heard costs nothing,
// else each tab repeating a login made every tab reconnect once per tab.
function adopt(data: unknown) {
  if (!data || typeof data !== "object" || !("session" in data)) return
  const session = (data as { session: Session | undefined }).session
  if (session === undefined || session === seen) return
  seen = session
  notify()
}

/**
 * Tells mogobase who is signed in: a user or session id, `null` when signed out. `undefined` (an auth state
 * loading) is ignored. A change reconnects this tab's sockets and is told to the other tabs.
 */
export function setLiveSession(session: Session | undefined): void {
  // The same as its own last report is nothing, unless another tab changed the cookies since (a silent re-login).
  if (session === undefined || (known && session === own && session === seen)) return
  // Its own change always reconnects, even to a value another tab told (that report may have been stale); a first
  // value only if another tab told a different one, since the cookies of this tab's sockets are then unknown.
  const reconnect = known || (seen !== undefined && seen !== session)
  known = true
  own = session
  seen = session
  if (reconnect) notify()
  // A first value is told too: a login that loaded this page changed the cookies of the tabs already open.
  tabs()?.postMessage({ session })
}

/** Calls `listener` on every session change, this tab's or another's; returns the unsubscriber. */
export function onLiveSessionChange(listener: () => void): () => void {
  listeners.add(listener)
  tabs()
  return () => {
    listeners.delete(listener)
  }
}
