// The sync messages both WebSocket transports (attachWs.ts, the legacy ws.ts) answer the same
// way: the policy check, the sync-pull and sync-push frames, and which database a sync stream
// watches. One copy, so a fix to the policy gate or a frame reaches both — the copies had
// already drifted in how they word an error.

import DB from "@/db"
import {
  evaluateSyncPolicy,
  openSyncStreamRetrying,
  logRefusal,
  policyThrew,
  pullableFilter,
  pullChanges,
  pushChanges,
  requireSyncEnabled,
  subscribeSyncStream,
  syncChangeMatch,
  type SyncPolicy,
} from "./sync"
import { latestModelDefs } from "@/runtime/models"
import { pullFailedFrame, pushFailedFrame } from "./routeMessage"
import type { StreamHub } from "./streamHub"


/** The answer to a `sync-pull` message, whose text it parses once its policy has answered: in memory it can be long. */
export async function syncPullFrame(
  raw: string,
  model: string,
  headers: unknown,
  policy: SyncPolicy | undefined,
  formatError: (error: unknown) => string
): Promise<Record<string, unknown>> {
  try {
    const decision = await evaluateSyncPolicy(policy, "pull", model, headers)
    if (!decision.allow) throw new Error("Forbidden")
    const { checkpoint, batchSize } = JSON.parse(raw)
    const rs = await pullChanges({ model, checkpoint: checkpoint ?? null, batchSize, extraFilter: decision.filter })
    return { type: "SyncPullResult", model, documents: rs.documents, checkpoint: rs.checkpoint }
  } catch (error) {
    return pullFailedFrame(JSON.parse(raw), formatError(error))
  }
}

/** The answer to a `sync-push` message, parsed as late. */
export async function syncPushFrame(
  raw: string,
  model: string,
  headers: unknown,
  policy: SyncPolicy | undefined,
  formatError: (error: unknown) => string
): Promise<Record<string, unknown>> {
  try {
    const decision = await evaluateSyncPolicy(policy, "push", model, headers)
    if (!decision.allow) throw new Error("Forbidden")
    const { rows } = JSON.parse(raw)
    const rs = await pushChanges({
      model,
      rows: Array.isArray(rows) ? rows : [],
      transform: decision.transform,
      pullFilter: () => pullableFilter(policy, model, headers),
    })
    return { type: "SyncPushResult", model, conflicts: rs.conflicts }
  } catch (error) {
    return pushFailedFrame({ model }, formatError(error))
  }
}

// The app's own models a client names: each costs a subscription's work, and a client may send any number of names.
function appModels(list: unknown): { models: string[]; unknown: string | undefined } {
  const named = Array.isArray(list) ? [...new Set(list.filter((m): m is string => typeof m === "string"))] : []
  const known = new Set(latestModelDefs().map((def) => def.name))
  return { models: named.filter((m) => known.has(m)), unknown: named.find((m) => !known.has(m)) }
}

/**
 * The database a sync stream watches: the one pullChanges and pushChanges read and write — the
 * default database, whatever the request resolves to and wherever the model's live queries are
 * watched. attachWs watched the request's database (and, for a while, a model's declared
 * home): pushes landed in the default database where nobody listened, and no client heard of
 * another client's write until it reconnected.
 */
export async function syncDbName(): Promise<string> {
  await DB.connect()
  return DB.db.databaseName
}

/**
 * End a socket's sync subscription — at its close, or when the transport stops — and make a
 * sync-subscribe still running for it drop what it makes (its generation is no longer the
 * newest). One copy for attachWs's close and stop() and ws.ts's close, which had each grown one.
 */
export function endSync(state: SyncSocketState | undefined): void {
  if (!state) return
  state.syncGen = (state.syncGen ?? 0) + 1
  try {
    state.syncUnsub?.()
  } catch {}
  state.syncUnsub = undefined
}

/** A socket has gone, and is gone by its transport's account: its requests that wait for a turn find that out and end. */
export function closeSync(state: SyncSocketState | undefined): void {
  endSync(state)
  for (const resume of state?.syncWaiting?.splice(0) ?? []) resume()
}

/** What a transport keeps per socket for its sync subscription, and the sync requests under way on it (syncTurn). */
export type SyncSocketState = {
  syncGen?: number
  syncUnsub?: () => void
  syncRunning?: number
  /** Those that gave up their turn and are still going. */
  syncOvertime?: number
  syncWaiting?: (() => void)[]
  /** What the requests waiting and under way were asked with, in length. */
  syncBytes?: number
}

/** Whether a socket has gone, and whether it waits: it holds too much unsent. */
type SyncSocket = { gone(): boolean; waits(): boolean }

const MAX_SYNC_AT_ONCE = 4
const SYNC_TURN_MS = 10_000
const DRAIN_POLL_MS = 100

/**
 * One of a socket's sync requests, at most four of them at once and none while the socket waits: one client could
 * otherwise take the whole database pool. One that takes 10 s lets the next one start, as at most four may.
 */
export async function syncTurn(own: SyncSocketState, socket: SyncSocket, run: () => Promise<void>, bytes = 0): Promise<void> {
  const waiting = (own.syncWaiting ??= [])
  own.syncOvertime ??= 0
  own.syncBytes = (own.syncBytes ?? 0) + bytes
  if ((own.syncRunning ??= 0) < MAX_SYNC_AT_ONCE) own.syncRunning++
  else await new Promise<void>((resolve) => waiting.push(resolve))

  const handOver = () => {
    const next = waiting.shift()
    if (next) next()
    else own.syncRunning!--
  }
  let over = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const arm = () => {
    timer = setTimeout(() => {
      if (own.syncOvertime! >= MAX_SYNC_AT_ONCE) return arm()
      over = true
      own.syncOvertime!++
      handOver()
    }, SYNC_TURN_MS)
    timer.unref?.()
  }
  try {
    while (!socket.gone() && socket.waits()) await new Promise((resolve) => setTimeout(resolve, DRAIN_POLL_MS).unref?.())
    arm()
    if (!socket.gone()) await run()
  } finally {
    clearTimeout(timer)
    own.syncBytes -= bytes
    if (over) own.syncOvertime!--
    else handOver()
  }
}

/** Tells a client to pull a model: while its socket waits, once for any number of changes, when it waits no longer. */
export function syncNotifier(socket: SyncSocket, send: (model: string) => void): (model: string) => void {
  const due = new Set<string>()
  const flush = () => {
    if (socket.gone()) return
    if (socket.waits()) return void setTimeout(flush, DRAIN_POLL_MS).unref?.()
    for (const model of due) send(model)
    due.clear()
  }
  return (model) => {
    if (due.has(model)) return
    due.add(model)
    if (due.size === 1) flush()
  }
}

/**
 * Answer a `sync-subscribe`, the same on both transports. The newest one wins: each bumps the
 * socket's `syncGen`, drops the previous subscription, and stores its own unsubscriber at once
 * (so a socket closing, or a newer sync-subscribe, ends what it opened so far) — an open landing
 * after that unsubscribes itself, and one finishing after a newer one, or after its socket closed
 * (`current()` gives undefined), unsubscribes what it made. Every model's policy at
 * once; each allowed model subscribed in the database sync uses (syncDbName), narrowed by the
 * policy's filter (subscribeSyncStream: default-deny, hub or a stream of its own).
 *
 * A model whose stream could not be opened (MongoDB unreachable as the client subscribed), or
 * whose policy threw, is tried again — 1 s, doubling to 30 s, policy asked afresh each time —
 * until it opens or the subscription ends; once open, the client is told to pull what it missed.
 * A policy's allow: false is its answer, and is not asked again. It used to be logged
 * and dropped, and the client, its socket still up, heard of no write until it reconnected. A
 * model not declared for sync is refused for good, not retried.
 */
export function syncSubscribe(args: SyncSubscribe): Promise<void> {
  // Of what a client asked for, only the app's models wait with the subscription.
  return subscribeModels({ ...args, ...appModels(args.models) })
}

type SyncSubscribe = {
  own: SyncSocketState
  current: () => SyncSocketState | undefined
  models: unknown
  headers: unknown
  policy: SyncPolicy | undefined
  hub: StreamHub
  notify: (model: string) => void
  label: string
}

async function subscribeModels(args: SyncSubscribe & ReturnType<typeof appModels>): Promise<void> {
  const { own, current, models, unknown, headers, policy, hub, notify, label } = args
  // Ends the previous subscription; this one is the newest generation from here on.
  endSync(own)
  const gen = own.syncGen!
  const unsubscribes: (() => Promise<void>)[] = []
  const retries = new Set<ReturnType<typeof setTimeout>>()
  let ended = false
  const unsubscribeAll = () => {
    ended = true
    for (const timer of retries) clearTimeout(timer)
    retries.clear()
    for (const u of unsubscribes.splice(0)) u().catch(() => {})
  }
  // Stored at once, not once every model's first open has settled: one model's policy hanging (a
  // session store that never answers) left it unset, and the socket's close could not end the
  // models already open. An open landing after it ran unsubscribes itself (`ended`).
  own.syncUnsub = unsubscribeAll
  // Retried by openSyncStreamRetrying (shared with streamChanges) unless refused for good.
  const subscribe = (model: string) =>
    openSyncStreamRetrying({
      model,
      label,
      what: "sync-subscribe",
      open: async () => {
        // The default-deny gate before the policy, which is often a session-store read: asked
        // first, it ran for every model a client listed, even one that could never stream.
        requireSyncEnabled(model)
        const decision = await evaluateSyncPolicy(policy, "watch", model, headers)
        if (ended) return undefined
        if (!decision.allow) {
          // The policy threw (logged): retried as a failed open is, asking it afresh. Not retried,
          // a session store's blip at connect time left the socket without live sync for good.
          if (policyThrew(decision)) throw new Error("the sync policy threw (logged above)")
          return undefined
        }
        const dbName = await syncDbName()
        return subscribeSyncStream(hub, dbName, model, () => notify(model), { match: syncChangeMatch(decision.filter) })
      },
      ended: () => ended,
      opened: (unsubscribe) => unsubscribes.push(unsubscribe),
      reopened: () => notify(model), // writes made while it could not open were seen by nothing
      timers: retries,
    })
  await Promise.all(models.map(subscribe))
  if (unknown !== undefined) logRefusal(label, "sync-subscribe", unknown, new Error("no such model"))
  const now = current()
  if (now && now.syncGen === gen) now.syncUnsub = unsubscribeAll
  else unsubscribeAll()
}
