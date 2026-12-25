// RxDB sync engine. Uses replicateRxCollection from rxdb/plugins/replication.
// Each collection gets its own replication stream over a single shared WS to
// the server. Pull responses are multiplexed by `model` field; we keep a
// per-model rxjs Subject so pending pull handlers can resolve when the
// matching SyncPullResult arrives.
//
// Dynamic imports for rxdb/plugins/replication and rxjs keep these out of the
// base bundle when sync isn't enabled.

import type { RxDatabase } from "rxdb"

import type {
  SyncDoc,
  SyncHandle,
  SyncOptions,
  SyncStatus,
  SyncPullResult,
  SyncPushResult,
} from "@/client/sync-types"
import { MAX_PULL_BATCH, pullEnd, SYNC_RECONNECT_MAX_MS } from "@/client/sync-types"
import { openClientSocket, type ClientSocket } from "@/runtime/clientSocket"

type PullResp = Pick<SyncPullResult, "documents" | "checkpoint" | "heldCheckpoint">
type PendingPull = {
  resolve: (rs: PullResp) => void
  reject: (err: any) => void
}
type PendingPush = {
  resolve: (rs: { conflicts: SyncDoc[] }) => void
  reject: (err: any) => void
}

function defaultWsUrl(): string {
  if (typeof window === "undefined") {
    return process.env.NEXT_MOGOBASE_URL || process.env.MOGOBASE_URL || "ws://localhost:3000/ws"
  }
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:"
  return `${proto}//${window.location.host}/ws`
}

export async function startRxSync(db: RxDatabase, options: SyncOptions = {}): Promise<SyncHandle> {
  const { replicateRxCollection } = await import("rxdb/plugins/replication")
  const { Subject } = await import("rxjs")

  const wsUrl = options.wsUrl || defaultWsUrl()
  const batchSize = options.batchSize ?? 200

  const targetModels: string[] =
    options.models && options.models.length > 0
      ? options.models
      : Object.keys(db.collections)

  // Per-model rxjs Subject feeds RxDB's replicate stream — events: object means
  // "fresh batch from server", "RESYNC" means "re-pull from current checkpoint".
  const subjects = new Map<string, any>()
  for (const m of targetModels) subjects.set(m, new Subject())

  const pendingPulls = new Map<string, PendingPull[]>()
  const pendingPushes = new Map<string, PendingPush[]>()

  let status: SyncStatus = "idle"
  const statusSubs = new Set<(s: SyncStatus) => void>()
  const setStatus = (next: SyncStatus) => {
    if (status === next) return
    status = next
    for (const cb of statusSubs) {
      try { cb(status) } catch {}
    }
  }

  let conn: ClientSocket | null = null
  // Dropped for a session change and its successor not open yet: a request failing meanwhile is no error.
  let reconnecting = false
  const replications: any[] = []

  async function onOpen(send: (msg: object) => boolean) {
    let extraHeaders: Record<string, string> | undefined
    try {
      if (options.getAuth) extraHeaders = await options.getAuth()
    } catch (err) {
      console.warn("[mogobase/sync] getAuth failed:", err)
    }
    // A socket replaced while getAuth ran sends nothing: its successor subscribes and resyncs for itself.
    if (!send({ type: "sync-subscribe", models: targetModels, headers: extraHeaders })) return
    reconnecting = false
    setStatus("live")
    // Trigger an initial resync so RxDB pulls any data available since the
    // last persisted checkpoint.
    for (const m of targetModels) {
      subjects.get(m)?.next("RESYNC")
    }
  }

  function onMessage(msg: any) {
    if (!msg || typeof msg !== "object") return

    if (msg.type === "sync-stream") {
      const subj = subjects.get(msg.model)
      if (subj) subj.next("RESYNC")
      return
    }

    if (msg.type === "SyncPullResult") {
      const r = msg as SyncPullResult & { error?: string }
      const queue = pendingPulls.get(r.model)
      const next = queue?.shift()
      if (!next) return
      if ((msg as any).success === false || (msg as any).error) {
        next.reject(new Error((msg as any).error || "sync-pull failed"))
      } else {
        next.resolve({ documents: r.documents || [], checkpoint: r.checkpoint ?? null, heldCheckpoint: r.heldCheckpoint })
      }
      return
    }

    if (msg.type === "SyncPushResult") {
      const r = msg as SyncPushResult & { error?: string }
      const queue = pendingPushes.get(r.model)
      const next = queue?.shift()
      if (!next) return
      if ((msg as any).success === false || (msg as any).error) {
        next.reject(new Error((msg as any).error || "sync-push failed"))
      } else {
        next.resolve({ conflicts: r.conflicts || [] })
      }
      return
    }
  }

  function onDown(why: "closed" | "session") {
    // Drop pending — replication retries will re-issue them.
    for (const queue of pendingPulls.values()) {
      for (const p of queue) p.reject(new Error("WebSocket closed"))
      queue.length = 0
    }
    for (const queue of pendingPushes.values()) {
      for (const p of queue) p.reject(new Error("WebSocket closed"))
      queue.length = 0
    }
    // A reconnect for a session change is no failure: the new socket resyncs once open.
    reconnecting = why === "session"
    if (reconnecting) return setStatus("idle")
    // Trigger RxDB to resync once connection is restored.
    for (const m of targetModels) {
      subjects.get(m)?.next("RESYNC")
    }
    setStatus("error")
  }

  function sendOrThrow(payload: any): boolean {
    return conn?.send(payload) ?? false
  }

  function awaitPull(model: string): Promise<PullResp> {
    return new Promise((resolve, reject) => {
      const q = pendingPulls.get(model) || []
      q.push({ resolve, reject })
      pendingPulls.set(model, q)
    })
  }

  function awaitPush(model: string): Promise<{ conflicts: SyncDoc[] }> {
    return new Promise((resolve, reject) => {
      const q = pendingPushes.get(model) || []
      q.push({ resolve, reject })
      pendingPushes.set(model, q)
    })
  }

  // Set up replication per collection.
  for (const model of targetModels) {
    const collection = db.collections[model]
    if (!collection) continue
    const subj = subjects.get(model)
    // RxDB drops the checkpoint of an empty answer, which ends a pull of full batches: the server's word where to go on.
    let goOnFrom: number | null = null
    let held: number | undefined

    const replication = replicateRxCollection({
      collection,
      replicationIdentifier: `mogobase-sync-${model}`,
      live: true,
      retryTime: 5000,
      deletedField: "_deleted",
      pull: {
        batchSize: Math.min(batchSize, MAX_PULL_BATCH),
        stream$: subj.asObservable(),
        async handler(checkpointOrNull: any, batch: number) {
          setStatus("pulling")
          const checkpoint: number | null =
            checkpointOrNull && typeof checkpointOrNull === "object" && "ts" in checkpointOrNull
              ? (typeof checkpointOrNull.ts === "number" ? checkpointOrNull.ts : null)
              : (typeof checkpointOrNull?.updatedAt === "number" ? checkpointOrNull.updatedAt : null)
          const pending = awaitPull(model)
          const sent = sendOrThrow({
            type: "sync-pull",
            model,
            checkpoint: goOnFrom ?? checkpoint,
            batchSize: batch,
          })
          if (!sent) {
            // WS isn't open. Drop the queued listener and throw so RxDB
            // retries on its next live tick / RESYNC instead of advancing
            // its checkpoint as if the pull had succeeded.
            const q = pendingPulls.get(model)
            if (q?.length) q.pop()
            setStatus(reconnecting ? "idle" : "error")
            throw new Error("sync-pull: WebSocket not open")
          }
          const rs = await pending
          held ??= rs.heldCheckpoint
          let next = rs.checkpoint
          if (rs.documents.length < batch) {
            next = pullEnd(next, held)
            held = undefined
          }
          goOnFrom = rs.documents.length ? null : next
          setStatus("live")
          return {
            documents: rs.documents as any[],
            checkpoint: next != null ? { ts: next, updatedAt: next } : checkpointOrNull,
          }
        },
      },
      push: {
        batchSize,
        async handler(rows: any[]) {
          setStatus("pushing")
          const pending = awaitPush(model)
          const sent = sendOrThrow({
            type: "sync-push",
            model,
            rows: rows.map((r) => ({
              assumedMasterState: r.assumedMasterState ?? null,
              newDocumentState: r.newDocumentState,
            })),
          })
          if (!sent) {
            // WS isn't open. Returning [] would tell RxDB the batch was
            // pushed successfully and the local rows would be marked clean,
            // silently dropping offline edits. Throw so RxDB keeps the rows
            // dirty and retries after retryTime.
            const q = pendingPushes.get(model)
            if (q?.length) q.pop()
            setStatus(reconnecting ? "idle" : "error")
            throw new Error("sync-push: WebSocket not open")
          }
          const rs = await pending
          setStatus("live")
          // RxDB conflict resolution path.
          if (options.conflictResolver) {
            return rs.conflicts.map((c) => {
              const local = rows.find((r) => r.newDocumentState?._id === c._id)?.newDocumentState
              if (!local) return c
              return options.conflictResolver!(model, local as SyncDoc, c)
            })
          }
          return rs.conflicts as any[]
        },
      },
    })

    replications.push(replication)
  }

  conn = openClientSocket({ url: () => wsUrl, label: "sync", onOpen, onMessage, onDown, maxWaitMs: SYNC_RECONNECT_MAX_MS })

  const handle: SyncHandle = {
    get status() {
      return status
    },
    async cancel() {
      // Reject any pending pull/push waiters so their resolvers don't pin
      // RxDB's replication state and so the caller's await chain unwinds.
      // The ws.onclose handler also drains these, but if cancel() runs while
      // ws is still in CLOSING state (or already null), onclose may not fire.
      const cancelErr = new Error("sync cancelled")
      for (const queue of pendingPulls.values()) {
        for (const p of queue) p.reject(cancelErr)
        queue.length = 0
      }
      pendingPulls.clear()
      for (const queue of pendingPushes.values()) {
        for (const p of queue) p.reject(cancelErr)
        queue.length = 0
      }
      pendingPushes.clear()
      conn?.close()
      conn = null
      for (const r of replications) {
        try { await r.cancel() } catch {}
      }
      replications.length = 0
      for (const subj of subjects.values()) {
        try { subj.complete() } catch {}
      }
      subjects.clear()
      setStatus("idle")
      statusSubs.clear()
    },
    onStatusChange(cb) {
      statusSubs.add(cb)
      return () => statusSubs.delete(cb)
    },
  } as SyncHandle

  return handle
}
