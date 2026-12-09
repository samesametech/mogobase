// The WebSocket protocol on both transports: routeMessage's routing, with sync answered from the database. One copy,
// since the two there were kept drifting apart, each drift a bug on one transport only.

import type { LiveQueries } from "./liveQuery"
import { routeMessage } from "./routeMessage"
import type { StreamHub } from "./streamHub"
import type { SyncPolicy } from "./sync"
import { syncNotifier, syncPullFrame, syncPushFrame, syncSubscribe, syncTurn, type SyncSocketState } from "./syncMessages"

export { mutationRefusedFrame, unknownTypeFrame } from "./routeMessage"

export type MessageTransport = {
  /** The socket's id in the live-query engine. */
  id: string
  /** The handshake's headers, or its caller's (attachWs's authorize): what the sync policy sees. */
  headers: unknown
  /** Send a frame, if the socket is still open. */
  send(payload: Record<string, unknown>): void
  live: LiveQueries
  /** The socket's sync state; undefined once it has closed. */
  syncState(): SyncSocketState | undefined
  syncPolicy: SyncPolicy | undefined
  /** The hub sync streams subscribe on. */
  syncHub: StreamHub
  /** Whether the socket holds too much unsent: its sync requests then wait, as its live queries' runs do. */
  isBackedUp?(): boolean
  formatError(error: unknown): string
  /** For log lines: "attachWs", "ws". */
  label: string
  /** Take a new token from the socket's caller (attachWs's authorize). */
  renew?(msg: any): Promise<void>
}

// Made out here: a subscription keeps these, and made beside the message that asked for it would keep that too. (A
// message in memory can be twenty times its text, so one that waits is its text alone.)
const syncSocket = (t: MessageTransport) => ({ gone: () => !t.syncState(), waits: () => !!t.isBackedUp?.() })
const notifier = (t: MessageTransport) => syncNotifier(syncSocket(t), (model) => t.send({ type: "sync-stream", model }))

/** Answer one message from a client. */
export async function handleMessage(raw: string, t: MessageTransport): Promise<void> {
  return routeMessage(raw, {
    send: t.send,
    live: (msg) => void t.live.handle(t.id, msg, raw),
    sync: async (msg) => {
      const own = t.syncState()
      if (!own) return
      const type = msg.type
      const model = typeof msg.model === "string" ? msg.model : ""
      const answer = async () => {
        if (type === "sync-pull") return t.send(await syncPullFrame(raw, model, t.headers, t.syncPolicy, t.formatError))
        if (type === "sync-push") return t.send(await syncPushFrame(raw, model, t.headers, t.syncPolicy, t.formatError))
        return syncSubscribe({
          own,
          current: t.syncState,
          models: JSON.parse(raw).models,
          headers: t.headers,
          policy: t.syncPolicy,
          hub: t.syncHub,
          notify: notifier(t),
          label: t.label,
        })
      }
      return syncTurn(own, syncSocket(t), answer, Buffer.byteLength(raw))
    },
    renew: t.renew,
  })
}
