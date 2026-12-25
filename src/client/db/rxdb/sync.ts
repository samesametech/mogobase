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
import { MAX_PUSH_ROWS, pullEnd, syncBatchSize, SYNC_RECONNECT_MAX_MS } from "@/client/sync-types"
import { openClientSocket, type ClientSocket } from "@/runtime/clientSocket"

type PullResp = Pick<SyncPullResult, "documents" | "checkpoint" | "heldCheckpoint">
type PendingPull = {
  resolve: (rs: PullResp) => void
  reject: (err: any) => void
}
type PushResp = Pick<SyncPushResult, "conflicts" | "stored">
type PendingPush = {
  resolve: (rs: PushResp) => void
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
  const batchSize = syncBatchSize(options.batchSize)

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
        next.resolve({ conflicts: r.conflicts || [], stored: r.stored })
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

  function awaitPush(model: string): Promise<PushResp> {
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
    // The server's stamps for the rows it stored. RxDB takes a row as it was sent for the server's version: named by the
    // device's own stamp, the next edit of it was a conflict.
    const stamps = new Map<string, { sent: number; stored: number; given: Map<number, SyncDoc> }>()
    const asStored = (doc: SyncDoc): SyncDoc => {
      const stamp = stamps.get(doc._id)
      return stamp?.sent === doc.updatedAt ? { ...doc, updatedAt: stamp.stored } : doc
    }

    const sameContent = (a: SyncDoc, b: SyncDoc) => {
      const content = (doc: any) => ({ ...doc, createdAt: 0, updatedAt: 0, deletedAt: !!doc.deletedAt, _deleted: !!(doc._deleted || doc.deletedAt) })
      return collection.conflictHandler.isEqual(content(a), content(b), "sync-content")
    }
    // The server's row, put into the store by another tab, is no edit. Two tabs pushed such rows to each other without end; named
    // as made on an older one, it is always a conflict. The stamp alone does not tell: an edit can have the same millisecond.
    const isServers = (doc: SyncDoc) => {
      const given = stamps.get(doc._id)?.given.get(doc.updatedAt)
      return !!given && sameContent(given, doc)
    }
    /** What a transform made of a row this tab sent is known from the server's own word alone. */
    const heard = (docs: SyncDoc[]) => {
      for (const doc of docs) {
        const given = stamps.get(doc._id)?.given
        if (given?.has(doc.updatedAt)) given.set(doc.updatedAt, doc)
      }
    }
    const assumed = ({ newDocumentState: doc, assumedMasterState }: any) =>
      isServers(doc) ? { ...doc, updatedAt: doc.updatedAt - 1 } : assumedMasterState ? asStored(assumedMasterState) : null

    // RxDB stores what `resolve` answers and sends it; a merge answered by the push itself, it takes for the server's row.
    // The app is asked in the push all the same, which RxDB repeats when the resolver throws.
    const merged = new Map<string, SyncDoc>()
    collection.conflictHandler = {
      ...collection.conflictHandler,
      resolve: async ({ realMasterState: theirs }: any) => merged.get(theirs._id) ?? theirs,
    }
    // Rows stored by a push that then failed here, since the resolver threw: RxDB sends that batch again.
    const unheard = new Set<string>()
    const merge = (theirs: SyncDoc, { newDocumentState: mine, assumedMasterState }: any) => {
      merged.delete(theirs._id)
      // No newer than the row the edit was made on: the policy refused it, as it would a merge.
      const base = assumedMasterState ? asStored(assumedMasterState) : mine
      if (theirs._deleted || isServers(mine) || theirs.updatedAt <= base.updatedAt) return void unheard.delete(theirs._id)
      // This device's own row, in a batch sent again: no conflict. The stamp alone is no proof: a late pull may have put an older row under the edit.
      const own = unheard.has(theirs._id) && theirs.updatedAt === stamps.get(theirs._id)?.stored
      if (!own && !options.conflictResolver) return
      // Copies: the app may change what it is given, and `theirs` is what the push answers.
      const pick = own ? mine : options.conflictResolver!(model, structuredClone(mine), structuredClone(theirs))
      const doc = { ...pick, _deleted: !!(pick._deleted || pick.deletedAt) }
      // Its own stamp: with theirs, it could not be told from their row.
      if (!sameContent(doc, theirs))
        merged.set(theirs._id, { ...doc, updatedAt: Math.max(Date.now(), theirs.updatedAt + 1) })
    }

    // RxDB sends a large write's batches side by side, and answers are told apart by their order alone.
    let turn: Promise<unknown> = Promise.resolve()

    const push = async (rows: any[]): Promise<any[]> => {
      setStatus("pushing")
      const pending = awaitPush(model)
      const sent = sendOrThrow({
        type: "sync-push",
        model,
        rows: rows.map((r) => ({
          assumedMasterState: assumed(r),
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
      const byId = new Map(rows.map((r) => [r.newDocumentState._id, r]))
      for (const { _id, updatedAt } of rs.stored ?? []) {
        const sent = byId.get(_id).newDocumentState
        const given = new Map([...(stamps.get(_id)?.given ?? []), [updatedAt, sent] as const].slice(-5)) // what another tab still writes is seconds old
        stamps.set(_id, { sent: sent.updatedAt, stored: updatedAt, given })
        unheard.add(_id)
      }
      heard(rs.conflicts)
      for (const theirs of rs.conflicts) merge(theirs, byId.get(theirs._id))
      for (const { _id } of rs.stored ?? []) unheard.delete(_id)
      return rs.conflicts
    }

    const replication = replicateRxCollection({
      collection,
      replicationIdentifier: `mogobase-sync-${model}`,
      live: true,
      retryTime: 5000,
      deletedField: "_deleted",
      pull: {
        batchSize,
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
          heard(rs.documents)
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
        batchSize: Math.min(batchSize, MAX_PUSH_ROWS),
        handler(rows: any[]) {
          const mine = turn.then(() => push(rows))
          turn = mine.catch(() => {})
          return mine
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
