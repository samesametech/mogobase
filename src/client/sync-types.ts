// Wire protocol types for mogobase sync mode.
// Browser-safe — no Node imports.

export type SyncDoc = {
  _id: string
  updatedAt: number
  deletedAt: number | null
  _deleted: boolean
  [k: string]: any
}

export type SyncSubscribeRequest = {
  type: "sync-subscribe"
  models: string[]
}

export type SyncStreamEvent = {
  type: "sync-stream"
  model: string
}

export type SyncPullRequest = {
  type: "sync-pull"
  model: string
  checkpoint: number | null
  batchSize: number
}

export type SyncPullResult = {
  type: "SyncPullResult"
  model: string
  documents: SyncDoc[]
  checkpoint: number | null
  /** On a full answer with rows of the last seconds: no later than this may the pull end, whatever the answers after it say. */
  heldCheckpoint?: number
}

/** The most rows a pull answers, but for a group of one stamp. A client that asks for more takes a full answer for the last one. */
export const MAX_PULL_BATCH = 1000

/** Where a pull goes on from once it has ended: the first held checkpoint of its answers, if that is earlier. */
export const pullEnd = (checkpoint: number | null, held: number | undefined): number | null =>
  held === undefined || checkpoint === null ? checkpoint : Math.min(checkpoint, held)

/** `syncOptions.batchSize`, or the default for what is no size: unread, NaN marked rows as sent and 0 never ended. */
export const syncBatchSize = (size: number | undefined): number => (size !== undefined && size >= 1 ? Math.min(Math.floor(size), MAX_PULL_BATCH) : 200)

/** The most rows a push may hold. */
export const MAX_PUSH_ROWS = 500

export type SyncPushRow = {
  assumedMasterState: SyncDoc | null
  newDocumentState: SyncDoc
}

export type SyncPushRequest = {
  type: "sync-push"
  model: string
  rows: SyncPushRow[]
}

export type SyncPushResult = {
  type: "SyncPushResult"
  model: string
  conflicts: SyncDoc[]
  /** The rows it stored, with the server's stamps: an edit made meanwhile is a further edit of that version, not a conflict. */
  stored?: { _id: string; updatedAt: number }[]
}

export type SyncWireMessage =
  | SyncSubscribeRequest
  | SyncStreamEvent
  | SyncPullRequest
  | SyncPullResult
  | SyncPushRequest
  | SyncPushResult

export type SyncStatus = "idle" | "pulling" | "pushing" | "live" | "error"

export type SyncConflictResolver = (
  model: string,
  local: SyncDoc,
  remote: SyncDoc
) => SyncDoc

export type SyncOptions = {
  wsUrl?: string
  getAuth?: () => Promise<Record<string, string>>
  models?: string[]
  conflictResolver?: SyncConflictResolver
  batchSize?: number
}

export type SyncHandle = {
  status: SyncStatus
  cancel: () => Promise<void>
  onStatusChange: (cb: (s: SyncStatus) => void) => () => void
}

/** The longest wait between the sync engines' reconnect attempts: 4.1 retried every 3 s, and a sync app should not wait longer. */
export const SYNC_RECONNECT_MAX_MS = 3_000
