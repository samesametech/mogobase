// Which message goes where: the WebSocket protocol's routing, for both transports (messages.ts) and the relay.
// Nothing imported here reaches the database: the relay runs in an app that has none.
import { asText } from "@/runtime/asText"
import { MAX_DEPTH, tooDeep } from "@/runtime/parseClientJson"
import { answerTypeOf, withRid } from "./liveQuery"

export type MessageRoutes = {
  /** Send a frame, if the socket is still open. */
  send(payload: Record<string, unknown>): void
  /** A `query` or `paginated-query` with a name, a load, an `unsubscribe`. */
  live(msg: any): void
  sync(msg: any): void | Promise<void>
  /** A new token on an open socket; without it, a message of a type nobody knows. */
  renew?(msg: any): void | Promise<void>
}

const SYNC_TYPES = new Set(["sync-subscribe", "sync-pull", "sync-push"])

/** Answer one message from a client. */
export async function routeMessage(raw: string, r: MessageRoutes): Promise<void> {
  let data: any
  try {
    data = JSON.parse(raw)
  } catch {
    return r.send({ success: false, error: "Invalid JSON" })
  }
  if (!data || typeof data !== "object") return r.send({ success: false, error: "Invalid message" })
  if (tooDeep(raw)) return r.send(tooDeepFrame(data))
  const { type, name } = data

  if (type === "paginated-query-load-next" || type === "paginated-query-load-previous" || type === "unsubscribe") return r.live(data)
  if (SYNC_TYPES.has(type)) return r.sync(data)
  if (type === "authorize" && r.renew) return r.renew(data)

  // Only a query needs a name: checked first, a mutation without one got "Name is required", not
  // the refusal naming the fix (POST /api/handlers), and a mistyped type was told to add a name.
  if (type === "mutation") return r.send(mutationRefusedFrame(data)) // mutations go to /api/handlers
  if (type !== "query" && type !== "paginated-query") return r.send(unknownTypeFrame(data))
  if (!name) {
    // For a sid, on the frame type its request would get: a client routes a sid's frames by type.
    // Without one, as before 4.0.0.
    const typed = data.sid !== undefined && data.sid !== null
    return r.send(withRid({ ...(typed ? { type: answerTypeOf(type) } : {}), success: false, error: "Name is required" }, data))
  }
  r.live(data)
}

/**
 * The answer to a `mutation` message. Writes go through the HTTP route alone, which an app can wrap to record who is
 * acting (an audit trail, a tenant stamp): through a second door, the same write went unattributed.
 */
export function mutationRefusedFrame(msg: unknown): Record<string, unknown> {
  return withRid(
    {
      type: "MutationResult",
      success: false,
      error: "[mogobase] Mutations are not accepted over the WebSocket — POST them to /api/handlers, which is what useMutation does.",
    },
    msg
  )
}

/** The answer to a message nested too deep, as its type's: a sync engine waits for the one of its type and model. */
function tooDeepFrame({ type, model, rid, sid }: any): Record<string, unknown> {
  const error = `Message nested more than ${MAX_DEPTH} levels`
  const named = { model: typeof model === "string" ? model : undefined }
  if (type === "sync-pull") return pullFailedFrame(named, error)
  if (type === "sync-push") return pushFailedFrame(named, error)
  const live = type === "query" || type === "paginated-query"
  return withRid({ ...(live ? { type: answerTypeOf(type) } : {}), success: false, error }, { rid, sid })
}

/** The answer to a message of a type the transport does not know, on both transports. */
export function unknownTypeFrame(msg: any): Record<string, unknown> {
  return withRid({ success: false, error: `Unknown type: ${asText(msg?.type)}` }, msg)
}

/** The answer to a `sync-pull` that was refused or failed. */
export function pullFailedFrame(msg: any, error: string): Record<string, unknown> {
  return { type: "SyncPullResult", model: msg.model, success: false, error, documents: [], checkpoint: msg.checkpoint ?? null }
}

/** The answer to a `sync-push` that was refused or failed. */
export function pushFailedFrame(msg: any, error: string): Record<string, unknown> {
  return { type: "SyncPushResult", model: msg.model, success: false, error, conflicts: [] }
}
