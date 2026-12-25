// WatermelonDB sync engine. Uses synchronize() from @nozbe/watermelondb/sync.
//
// Wire shape: same /ws as RxDB, multiplexed by `model` field. We open one WS;
// on `sync-stream` events we trigger a debounced runSync(). The synchronize
// helper does a full pull-then-push per cycle for all tables.
//
// Two known limitations:
//   1. synchronize() writes through Watermelon's internal _applyChanges path,
//      so sync-applied writes do NOT fire MogobaseWatermelonDB's BroadcastChannel.
//      Each tab pulls independently — by design.
//   2. Watermelon does a full pull per cycle. For >10K records per model the
//      initial sync is slow. RxDB does not have this limitation.

import type { Database } from "@nozbe/watermelondb"

import type {
  SyncDoc,
  SyncHandle,
  SyncOptions,
  SyncPullResult,
  SyncPushResult,
  SyncStatus,
} from "@/client/sync-types"
import { MAX_PUSH_ROWS, pullEnd, syncBatchSize, SYNC_RECONNECT_MAX_MS } from "@/client/sync-types"
import { openClientSocket, type ClientSocket } from "@/runtime/clientSocket"

type PullResp = Pick<SyncPullResult, "documents" | "checkpoint" | "heldCheckpoint">
type PushResp = Pick<SyncPushResult, "conflicts" | "stored">

// Rows are remembered this long before the checkpoint too: a server whose clock is behind brings them again.
const REMEMBER_MS = 60_000

/** A record of the store as the row it holds. */
function rowOf(raw: any): SyncDoc {
  let blob: any = {}
  try {
    blob = raw.data ? JSON.parse(raw.data) : raw
  } catch {}
  const updatedAt = typeof blob.updatedAt === "number" ? blob.updatedAt : Date.now()
  const deletedAt = raw.deleted_at ?? blob.deletedAt ?? null
  return { ...blob, _id: raw.id || blob._id, updatedAt, deletedAt, _deleted: !!deletedAt }
}

function defaultWsUrl(): string {
  if (typeof window === "undefined") {
    return process.env.NEXT_MOGOBASE_URL || process.env.MOGOBASE_URL || "ws://localhost:3000/ws"
  }
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:"
  return `${proto}//${window.location.host}/ws`
}

export async function startWatermelonSync(
  wdb: Database,
  options: SyncOptions = {}
): Promise<SyncHandle> {
  const { synchronize } = await import("@nozbe/watermelondb/sync")

  const wsUrl = options.wsUrl || defaultWsUrl()
  const batchSize = syncBatchSize(options.batchSize)
  const pushRows = Math.min(batchSize, MAX_PUSH_ROWS)

  // Watermelon doesn't expose its own "list of registered tables" surface in a
  // type-safe way, so we rely on the caller-provided list or sniff via the
  // internal collections map.
  const targetModels: string[] =
    options.models && options.models.length > 0
      ? options.models
      : (() => {
          const map = (wdb as any).collections?.map
          if (map && typeof map === "object") return Object.keys(map)
          return []
        })()

  let status: SyncStatus = "idle"
  const statusSubs = new Set<(s: SyncStatus) => void>()
  const setStatus = (next: SyncStatus) => {
    if (status === next) return
    status = next
    for (const cb of statusSubs) {
      try { cb(status) } catch {}
    }
  }

  // Per-model checkpoint cache (numeric ms timestamps). lastPulledAt from
  // synchronize is a single number — but we sync per-model with our own
  // per-model checkpoint, so we ignore lastPulledAt and use this map instead.
  type Place = {
    cursor: number | null
    /** A pull that its last cycle did not end, and its first held checkpoint. */
    open?: { held?: number }
    /** The rows that a next pull brings again, as they were applied. Applied again they would undo what was done here
     * since: a tombstone destroys a row made anew, a conflictResolver takes the old row. */
    rows: Map<string, { at: number; data: string }>
  }
  const places = new Map<string, Place>()
  // The server's rows in place of edits it refused, which WatermelonDB takes for synced: the next cycle applies them.
  // `mine`: an edit refused for its age alone, which the app's conflictResolver may merge.
  const refused = new Map<string, Map<string, { theirs: SyncDoc; mine?: SyncDoc }>>()

  // The server's stamps for the rows this device sent: an edit made here since is newer, whatever the clocks say.
  const stamps = new Map<string, Map<string, number>>(targetModels.map((model) => [model, new Map()]))

  let cancelled = false
  let conn: ClientSocket | null = null
  // Dropped for a session change and its successor not open yet: a cycle failing meanwhile is no error.
  let reconnecting = false
  let runningPromise: Promise<void> | null = null
  let pendingTrigger = false
  // Set true while synchronize() is mid-flight so the local-change observer
  // doesn't loop on the writes it makes via _applyChanges during the pull.
  let inSyncCycle = false
  let localSub: { unsubscribe: () => void } | null = null

  const pullPending = new Map<string, ((rs: PullResp) => void)[]>()
  const pullErrors = new Map<string, ((err: any) => void)[]>()
  const pushPending = new Map<string, ((rs: PushResp) => void)[]>()
  const pushErrors = new Map<string, ((err: any) => void)[]>()

  function awaitPull(model: string): Promise<PullResp> {
    return new Promise((resolve, reject) => {
      const r = pullPending.get(model) || []
      const e = pullErrors.get(model) || []
      r.push(resolve); e.push(reject)
      pullPending.set(model, r); pullErrors.set(model, e)
    })
  }
  function awaitPush(model: string): Promise<PushResp> {
    return new Promise((resolve, reject) => {
      const r = pushPending.get(model) || []
      const e = pushErrors.get(model) || []
      r.push(resolve); e.push(reject)
      pushPending.set(model, r); pushErrors.set(model, e)
    })
  }

  function sendOrFail(payload: any): boolean {
    return conn?.send(payload) ?? false
  }

  async function wsPull(model: string, checkpoint: number | null): Promise<PullResp> {
    // Sent first: one that waits for an answer to nothing takes the next request's, which then waits for good.
    const sent = sendOrFail({ type: "sync-pull", model, checkpoint, batchSize })
    if (!sent) throw new Error("WebSocket not open")
    return awaitPull(model)
  }
  async function wsPush(
    model: string,
    rows: { assumedMasterState: SyncDoc | null; newDocumentState: SyncDoc }[]
  ): Promise<PushResp> {
    const sent = sendOrFail({ type: "sync-push", model, rows })
    if (!sent) throw new Error("WebSocket not open")
    return awaitPush(model)
  }

  async function runSync() {
    if (cancelled) return
    if (runningPromise) {
      pendingTrigger = true
      return runningPromise
    }
    runningPromise = (async () => {
      inSyncCycle = true
      setStatus("pulling")
      const pulled = new Map<string, Place>()
      let again = false
      let failure: unknown
      try {
        await synchronize({
          database: wdb,
          // We ignore the synchronize lastPulledAt because we use per-model
          // checkpoints for finer granularity.
          pullChanges: async () => {
            const changes: any = {}
            for (const model of targetModels) {
              changes[model] = { created: [], updated: [], deleted: [] }
              const place = places.get(model)
              let cursor = place?.cursor ?? null
              let held = place?.open?.held
              let ended = false
              const latest = new Map<string, SyncDoc>()
              // Page until the server returns an empty/unchanging checkpoint.
              for (let i = 0; i < 100; i++) {
                const rs = await wsPull(model, cursor)
                held ??= rs.heldCheckpoint
                for (const d of rs.documents) latest.set(d._id, d)
                ended = rs.documents.length < batchSize || rs.checkpoint === cursor
                cursor = rs.checkpoint
                if (ended) break
              }
              const end = pullEnd(cursor, held)
              const recent = (at: number) => end === null || at > end - REMEMBER_MS
              const rows = new Map([...(place?.rows ?? [])].filter(([, row]) => recent(row.at)))
              for (const [id, { theirs }] of refused.get(model) ?? []) if (!latest.has(id)) latest.set(id, theirs)
              for (const [id, d] of latest) {
                const data = JSON.stringify(d)
                const known = !refused.get(model)?.has(id) && place?.rows.get(id)?.data === data
                if (recent(d.updatedAt)) rows.set(id, { at: d.updatedAt, data })
                if (known) continue
                if (d._deleted) changes[model].deleted.push(id)
                // Watermelon merges create-or-update from `updated`.
                else changes[model].updated.push({ id, data, deleted_at: d.deletedAt ?? null })
              }
              pulled.set(model, ended ? { cursor: end, rows } : { cursor, open: { held }, rows })
            }
            return { changes, timestamp: Date.now() }
          },
          // Only now: rows of a pull that failed on a later model are not in the store.
          onDidPullChanges: async () => {
            for (const [model, place] of pulled) {
              places.set(model, place)
              // Whatever comes of the push: the pull has got further, so this ends.
              if (place.open) pendingTrigger = true
            }
            refused.clear()
          },
          pushChanges: async ({ changes }: { changes: any; lastPulledAt: number }) => {
            setStatus("pushing")
            const unsent: Record<string, string[]> = {}
            for (const model of Object.keys(changes)) {
              if (!targetModels.includes(model)) continue
              const set = changes[model] as {
                created: any[]
                updated: any[]
                deleted: string[]
              }
              const rows: { assumedMasterState: SyncDoc | null; newDocumentState: SyncDoc }[] = []
              for (const raw of [...set.created, ...set.updated]) rows.push({ assumedMasterState: null, newDocumentState: rowOf(raw) })
              for (const id of set.deleted) {
                const now = Date.now()
                rows.push({
                  assumedMasterState: null,
                  newDocumentState: {
                    _id: id,
                    updatedAt: now,
                    deletedAt: now,
                    _deleted: true,
                  } as SyncDoc,
                })
              }
              const own = stamps.get(model)!
              const sent = new Map<string, SyncDoc>()
              for (const { newDocumentState: d } of rows) {
                d.updatedAt = Math.max(d.updatedAt, own.get(d._id) ?? 0)
                sent.set(d._id, d)
              }
              // One as new as the server's row was refused by its transform, and a merge would be as well.
              const older = (d: SyncDoc) => (sent.get(d._id)!.updatedAt < d.updatedAt ? sent.get(d._id) : undefined)
              const put = new Map<string, { theirs: SyncDoc; mine?: SyncDoc }>()
              refused.set(model, put)
              for (let from = 0; from < rows.length; from += pushRows) {
                const part = rows.slice(from, from + pushRows)
                try {
                  const { conflicts, stored } = await wsPush(model, part)
                  for (const { _id, updatedAt } of stored ?? []) own.set(_id, updatedAt)
                  for (const d of conflicts) put.set(d._id, { theirs: d, mine: older(d) })
                } catch (err) {
                  failure ??= err
                  unsent[model] = [...(unsent[model] ?? []), ...part.map((r) => r.newDocumentState._id)]
                }
              }
              if (put.size) again = true
            }
            // The rest is marked synced: sent again, it would be stored again, which starts the next cycle.
            return { experimentalRejectedIds: unsent }
          },
          // WatermelonDB asks about every pulled row it has, and pushes an answer that is not marked synced.
          conflictResolver: (table: string, local: any, remote: any, resolved: any) => {
            const theirs = JSON.parse(remote.data)
            const unsent = local._status !== "synced"
            const sentAs = stamps.get(table)?.get(local.id)
            // This device's own row, back under an edit made since.
            if (unsent && sentAs === theirs.updatedAt) return local
            // An edited row outlives a pull, and the push decides. WatermelonDB calls one created until it is marked synced;
            // one never sent is not an edit of the server's.
            if (!options.conflictResolver) return local._status === "created" && sentAs !== undefined ? local : resolved
            const mine = unsent ? rowOf(local) : refused.get(table)?.get(local.id)?.mine
            if (!mine) return resolved
            const pick = options.conflictResolver(table, mine, theirs)
            const data = JSON.stringify(pick)
            if (data === remote.data) return { ...remote, _status: "synced", _changed: "" }
            // Newer than the row it answers, or the server would refuse it.
            const updatedAt = Math.max(Date.now(), theirs.updatedAt + 1)
            return { ...resolved, data: JSON.stringify({ ...pick, updatedAt }), deleted_at: pick.deletedAt ?? null, _status: "updated", _changed: "data,deleted_at" }
          },
          sendCreatedAsUpdated: true,
        } as any)
        if (failure) throw failure
        // For the refused rows, and not after a failure: it would come again at once.
        if (again) pendingTrigger = true
        setStatus("live")
      } catch (err) {
        console.warn("[mogobase/sync] watermelon synchronize failed:", err)
        setStatus(reconnecting ? "idle" : "error")
      } finally {
        inSyncCycle = false
        runningPromise = null
        if (pendingTrigger && !cancelled) {
          pendingTrigger = false
          // Re-trigger after the current cycle.
          runSync().catch(() => {})
        }
      }
    })()
    return runningPromise
  }

  function rejectPending() {
    for (const [model, errs] of pullErrors) {
      for (const e of errs) e(new Error("WebSocket closed"))
      errs.length = 0
      pullPending.get(model)!.length = 0
    }
    for (const [model, errs] of pushErrors) {
      for (const e of errs) e(new Error("WebSocket closed"))
      errs.length = 0
      pushPending.get(model)!.length = 0
    }
  }

  async function onOpen(send: (msg: object) => boolean) {
    let extraHeaders: Record<string, string> | undefined
    try {
      if (options.getAuth) extraHeaders = await options.getAuth()
    } catch (err) {
      console.warn("[mogobase/sync] getAuth failed:", err)
    }
    // A socket replaced while getAuth ran sends nothing: its successor subscribes and syncs for itself.
    if (!send({ type: "sync-subscribe", models: targetModels, headers: extraHeaders })) return
    reconnecting = false
    setStatus("live")
    runSync().catch(() => {})
  }

  function onMessage(msg: any) {
    if (!msg || typeof msg !== "object") return
    if (msg.type === "sync-stream") {
      runSync().catch(() => {})
      return
    }
    if (msg.type === "SyncPullResult") {
      const queue = pullPending.get(msg.model)
      const errs = pullErrors.get(msg.model)
      const next = queue?.shift()
      const nextErr = errs?.shift()
      if (!next) return
      if (msg.success === false || msg.error) {
        nextErr?.(new Error(msg.error || "sync-pull failed"))
      } else {
        next({ documents: msg.documents || [], checkpoint: msg.checkpoint ?? null, heldCheckpoint: msg.heldCheckpoint })
      }
      return
    }
    if (msg.type === "SyncPushResult") {
      const queue = pushPending.get(msg.model)
      const errs = pushErrors.get(msg.model)
      const next = queue?.shift()
      const nextErr = errs?.shift()
      if (!next) return
      if (msg.success === false || msg.error) {
        nextErr?.(new Error(msg.error || "sync-push failed"))
      } else {
        next({ conflicts: msg.conflicts || [], stored: msg.stored })
      }
      return
    }
  }

  function onDown(why: "closed" | "session") {
    // Set first: the cycle the rejections fail reads it in its catch.
    reconnecting = why === "session"
    rejectPending()
    setStatus(reconnecting ? "idle" : "error")
  }

  conn = openClientSocket({ url: () => wsUrl, label: "sync", onOpen, onMessage, onDown, maxWaitMs: SYNC_RECONNECT_MAX_MS })

  // Watch for local writes (user mutations) so we trigger a sync push
  // immediately rather than waiting for a server-side change-stream tick.
  // Skip self-fired events from synchronize's pull-apply path via inSyncCycle.
  // Also drop the initial replay value so a fresh subscriber doesn't
  // self-trigger on mount.
  try {
    let primed = false
    localSub = wdb.withChangesForTables(targetModels).subscribe(() => {
      if (!primed) {
        primed = true
        return
      }
      if (cancelled || inSyncCycle) return
      runSync().catch(() => {})
    })
  } catch (err) {
    console.warn("[mogobase/sync] watermelon local change observer failed:", err)
  }

  return {
    get status() {
      return status
    },
    async cancel() {
      cancelled = true
      pendingTrigger = false
      try { localSub?.unsubscribe() } catch {}
      localSub = null
      // Reject pending pulls/pushes before closing ws, in case onclose isn't
      // fired synchronously by ws.close() — keeps caller awaits from hanging.
      rejectPending()
      conn?.close()
      conn = null
      setStatus("idle")
      statusSubs.clear()
    },
    onStatusChange(cb) {
      statusSubs.add(cb)
      return () => statusSubs.delete(cb)
    },
  } as SyncHandle
}
