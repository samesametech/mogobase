// What one client's socket may make this process hold, for both WebSocket transports.
import type { WebSocket, WebSocketServer } from "ws"
import type { Heartbeat } from "./heartbeat"
import { latestModelDefs } from "@/runtime/models"
import { DEFAULT_MAX_LIVE_BYTES, numberOption, type LiveQueries } from "./liveQuery"
import type { SyncSocketState } from "./syncMessages"

// A sync engine pushes up to 500 rows, or all of a model's changes, in one message, and pushes it again for good when
// the socket closes on it.
const MAX_SYNC_PAYLOAD = 16 * DEFAULT_MAX_LIVE_BYTES

/** Requests of one socket that may wait to be answered before it is read no further. A busy tab has a few dozen. */
const MAX_WAITING_REQUESTS = 256

/** The longest message `wss` takes. Answers how long those of a socket's live queries may be together. */
export function limitPayload(wss: WebSocketServer, option?: number): number {
  let asked = numberOption("maxPayload", option, 0, 1, false)
  // ws reads it at each handshake: a model may be declared after the attach. Set, by apps from before the option.
  Object.defineProperty(wss.options, "maxPayload", {
    get: () => asked || (latestModelDefs().some((def) => def.sync) ? MAX_SYNC_PAYLOAD : DEFAULT_MAX_LIVE_BYTES),
    set: (bytes: number) => void (asked = bytes),
  })
  return asked || DEFAULT_MAX_LIVE_BYTES
}

/** Whether a socket may ask for more: what it asked for and has no answer to is neither too much nor too long. */
export const mayAsk = (wss: WebSocketServer, live: LiveQueries, id: string, own: SyncSocketState | undefined): boolean =>
  live.waiting(id) + (own?.syncWaiting?.length ?? 0) <= MAX_WAITING_REQUESTS &&
  live.waitingBytes(id) + (own?.syncBytes ?? 0) <= wss.options.maxPayload!

/** How long a socket may go unread for its answers' sake before the heartbeat judges it: twice an election's 30 s. */
export const unreadExcused = { ms: 60_000 } // an object: tests shorten it

// Since when a paused socket was last looked at, and how much of its pause has been the server's.
const unread = new WeakMap<WebSocket, { at: number; owed: number }>()

/**
 * Reads `ws` only while `may()` holds. Returns what looks again: to be called whenever the answer may have changed.
 * Read again, it is heard by `heartbeat` until its next ping: its pong may wait behind what it sent.
 */
export function readWhile(ws: WebSocket, may: () => boolean, heartbeat: Pick<Heartbeat, "heard"> | undefined): () => void {
  return () => {
    if (ws.readyState !== ws.OPEN) return
    const read = may()
    if (ws.isPaused !== read) return
    if (read) {
      unread.delete(ws)
      ws.resume()
      heartbeat?.heard(ws)
    } else {
      unread.set(ws, { at: performance.now(), owed: 0 })
      ws.pause()
    }
  }
}

/**
 * For the heartbeat: whether `ws` goes unread because the server owes it answers (its pongs then wait), for a minute at
 * most. Later, its handlers are taken as hung and the socket is ended; one that does not read what it is sent never is.
 */
export const owedAnswers = (ws: WebSocket, backedUp: () => boolean) => () => {
  const pause = unread.get(ws)
  if (!ws.isPaused || !pause) return false
  const [now, owes] = [performance.now(), !backedUp()]
  // As seen at each tick, it adds up and never starts over: a client backed up at some ticks must not reset it.
  if (owes) pause.owed += now - pause.at
  pause.at = now
  return owes && pause.owed < unreadExcused.ms
}
