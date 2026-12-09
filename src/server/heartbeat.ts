import type { WebSocket } from "ws"
import { MAX_TIMER_MS } from "./liveQuery"

/**
 * Answers `ws`'s pings in place of ws itself (its `autoPong: false`): one pong waits unsent at a time, the latest
 * ping's, as RFC 6455 allows. Ws's own pile up for a peer that pings and does not read.
 */
export function answerPings(ws: WebSocket): void {
  let sending = false
  let latest: Buffer | undefined
  const answer = (data: Buffer) => {
    if (sending) return void (latest = data)
    sending = true
    ws.pong(data, undefined, () => {
      sending = false
      const next = latest
      latest = undefined
      if (next) answer(next)
    })
  }
  ws.on("ping", answer)
}

export type Heartbeat = {
  /** `excused()`: this end has stopped reading it for a reason of its own, and takes no silence for its death meanwhile. */
  watch(ws: WebSocket, excused?: () => boolean): void
  /** `ws` shows it lives though its pong may wait (read again after a pause; an owner's frame): heard until the next ping. */
  heard(ws: WebSocket): void
  stop(): void
}

/**
 * Pings every watched socket each `ms` (0: never), which keeps a proxy from closing a quiet one. One that misses a
 * whole interval without a pong is dead half-open TCP: terminate() fires 'close', which runs the normal cleanup.
 */
export function startHeartbeat(ms: number): Heartbeat {
  const sockets = new Map<WebSocket, (() => boolean) | undefined>()
  const alive = new WeakSet<WebSocket>()
  let ticks = 0
  // Ticks twice an interval for the unasked pongs: a peer judging at the same interval, in any phase, hears one in each.
  const timer =
    ms > 0
      ? setInterval(() => {
          const judging = ++ticks % 2 === 0
          for (const [ws, excused] of sockets) {
            if (excused?.()) {
              // Its pings go unread here as its pongs do: unasked, a pong tells its heartbeat that this end lives.
              ws.pong()
              alive.add(ws)
              continue
            }
            if (!judging) continue
            if (!alive.has(ws)) {
              ws.terminate()
              continue
            }
            alive.delete(ws)
            if (ws.readyState === ws.OPEN) ws.ping()
          }
        }, Math.min(ms, MAX_TIMER_MS) / 2)
      : undefined
  timer?.unref?.()
  return {
    watch(ws, excused) {
      sockets.set(ws, excused)
      alive.add(ws)
      ws.on("pong", () => alive.add(ws))
      ws.on("close", () => sockets.delete(ws))
    },
    // Not on every message of every socket: a browser that never reads could keep its place by sending.
    heard: (ws) => void alive.add(ws),
    stop: () => clearInterval(timer),
  }
}
