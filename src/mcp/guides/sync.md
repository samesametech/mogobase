# Sync Mode (Local-First)

Mogobase has three runtime modes:

| Provider props                                   | Reads / writes go through       | Server contact                |
| ------------------------------------------------ | ------------------------------- | ----------------------------- |
| `online={true}`                                  | WebSocket / `/api/handlers`     | every read & write            |
| `online={false}` + `clientDB`                    | clientDB (RxDB or Watermelon)   | none                          |
| `online={true}` + `sync={true}` + `clientDB`     | clientDB                        | continuous background sync    |

This guide covers the third mode. The stores it runs on in the browser, RxDB and WatermelonDB, are **deprecated**: existing apps keep working, but don't add sync to a new one (`mogobase://guide/offline-backends`).

## Enabling sync (client)

```tsx
"use client"
import MogobaseProvider from "mogobase/provider"
import RxClientDB from "mogobase/client-db" // or "mogobase/client-db/watermelon"

const syncOptions = {} // module-scope or useMemo — see "Stability" below

export default function Layout({ children }) {
  return (
    <MogobaseProvider
      online={true}
      sync={true}
      clientDB={RxClientDB}
      syncOptions={syncOptions}
      handlers={() => import("@/mogobase")}
    >
      {children}
    </MogobaseProvider>
  )
}
```

Behavior:

- `useQuery` / `usePaginatedQuery` always read from `clientDB` (no WS query
  channel is opened for these hooks). They re-run on `clientDB.observeChanges()`
  events.
- `useMutation` always writes to `clientDB`. The sync engine batches and
  forwards writes to MongoDB.
- A background engine pushes incoming server changes (via the `/ws`
  change-stream) into `clientDB` and pushes local writes up to MongoDB.

## Security model

Enforced server-side. A model syncs only if it is declared `sync: true`; **who
may sync it is the policy's to say, and without a policy nobody may** (a warning
says so once). Give one, on both transports; to open sync to anyone who reaches
the server, say so: `syncPolicy: () => ({ allow: true })`.

### 1. Default-deny model allowlist

A model is syncable only when `defineModel(...)` opts in:

```ts
import { defineModel, v } from "mogobase/runtime"

defineModel(
  "posts",
  v.object({ title: v.string(), userId: v.string() }),
  { sync: true }
)
```

Pull/push/watch for any model without `sync: true` throws `Model "<name>" is
not configured for sync`. This includes models registered for online-only
handlers — no model is silently exposed to the sync transport.

### 2. Field-level allowlist (`clientFields`)

`clientFields` defines which document fields are visible to clients. It
applies to both the sync engine **and** online handler return values via
`filterClientFields(model, doc)` (see `mogobase://guide/handlers`).

```ts
defineModel("posts", schema, {
  clientFields: ["title", "content", "categoryId", "userId"],
  sync: true,
})
```

What it does:

- **Sync pull** projects each doc to `clientFields ∪ engine fields` so server-
  only fields (audit columns, internal flags, soft-delete metadata you don't
  want shipped) never reach the client store.
- **Sync push** strips incoming docs to the same allowlist before storage.
  Clients can't write `role`, `createdBy`, `isInternal`, etc. — those keys are
  silently dropped.
- Engine fields are always included regardless of allowlist:
  `_id`, `createdAt`, `updatedAt`, `deletedAt` (plus `_deleted` on push).
- Omitting `clientFields` means no field restriction (every field is visible
  and writable).

`clientFields` and `sync: true` are independent. A model can have field
filtering for online use without being sync-enabled, or be sync-enabled with
no field allowlist (every field flows through).

### 3. Per-request `SyncPolicy`

A single policy callback evaluated for every pull/push/watch op. Returns
`allow`, an optional `filter` (per-user scoping on pull/watch), and an
optional `transform` (server-owned invariants on push). Keep it outside `./mogobase/`: offline mode and sync load that folder in the browser, and the policy imports server-side auth (under `mogobase dev`, re-export it from a `./mogobase/` file the browser loader does not import).

```ts
// server/syncPolicy.ts
import type { SyncPolicy } from "mogobase/server"
import { getSession } from "./auth"

export const syncPolicy: SyncPolicy = async ({ op, model, headers }) => {
  const session = await getSession({ headers })
  if (!session) return { allow: false }
  const userId = session.user.id

  if (model === "posts" || model === "categories") {
    return {
      allow: true,
      filter: { userId },
      transform: (doc, existing) => {
        if (existing && existing.userId !== userId) {
          throw new Error("Forbidden: cross-tenant write")
        }
        return { ...doc, userId }
      },
    }
  }

  return { allow: false }
}
```

Wire the same policy into both transports:

```ts
// server.ts (custom Next.js server)
import { attachMogobaseWebSocket } from "mogobase/server"
import { syncPolicy } from "./server/syncPolicy"

attachMogobaseWebSocket(server, "/ws", { syncPolicy, allowedOrigins: "same-origin" })
```

```ts
// app/api/sync/route.ts (HTTP fallback — `mogobase install` writes a template
// you fill in; replace its inline policy with your shared one)
import { syncPolicy } from "../../../../server/syncPolicy"
```

Decision contract:

```ts
type SyncPolicyContext = {
  op: "pull" | "push" | "watch"
  model: string
  headers: HeaderView  // one shape from every door (headerView): a Fetch Headers copy, plus plain lowercase keys
}

type SyncPolicyDecision = {
  allow: boolean
  filter?: Record<string, any>
  transform?: (doc: any, existing: any | null) => any | Promise<any>
}
```

`headers` is the same object whichever transport the call came by — attachWs, the legacy `ws.ts`, `hono.ts`'s `/api/sync`, or the Next.js sync route template (which asks it through `evaluateSyncPolicy`, exported from `mogobase/server/sync` with `headerView`): read it as `headers["authorization"]` or `headers.get("authorization")`. It is a real `Headers` (a copy), so a library that wants one — an `instanceof Headers` check, `new Request(url, { headers })` — takes it as it is. An app route copied before 4.0.0 calls the policy itself with `request.headers` — replace `syncPolicy({ op, model, headers: request.headers })` with `evaluateSyncPolicy(syncPolicy, op, model, request.headers)` to give it the same shape, and a throwing policy the same logged 403.

Behavior:

- `allow: false` → WS subscribe drops that model from the spec list; pull/push
  return `Forbidden`. The HTTP route returns 403.
- `filter` — merged into the pull query as a server-side WHERE (combines with
  the `updatedAt > checkpoint` filter via `$and`), and translated to a change-
  stream `$match` pipeline (`{userId: x}` → `[{$match: {"fullDocument.userId": x}}]`)
  so MongoDB only notifies for docs in scope. Don't emulate filtering in the
  transform — it must run in the database.
- `transform(doc, existing)` runs once per pushed row. Throw to reject: the
  row is treated as a conflict, and nothing is written. Its return value (or
  `doc` if you return `undefined`) becomes the persisted shape after a defensive
  re-strip against `clientFields`. A `v.date()` is a `Date` in both, and a
  `v.decimal128()` its text, as in a handler. To copy a stored `NaN` or `1E+60`
  into another decimal field, return a `Decimal128`: such text is taken for one
  only where that field already holds it. On a web push alone: a native app's
  upload is refused with either, so leave the field out there. `doc` is what would be stored (4.3.0), but for
  the client's own `updatedAt`, and `createdAt` of a new row: a stored row's
  `createdAt` is its own, a client's deletion has both `_deleted: true` and a
  `deletedAt`, and without
  `clientFields` a key that is a path (`"billing.plan"`) is dropped. Deleting is
  refused by throwing; a `deletedAt` the transform sets is not used. The write
  lands only if the stored row is still the `existing` it was given; changed
  meanwhile, the row is a conflict.
- **A conflict shows the client only what a pull would**: the stored row
  through the policy's `pull` filter and `clientFields` (4.3.0). A row it may
  not pull is not written and not shown. A route of your own that calls
  `pushChanges` passes
  `pullFilter: () => pullableFilter(syncPolicy, model, headers)`
  (from `mogobase/server/sync`).
- Policy throws are caught and treated as `{allow: false}` — fail-closed.

### 4. Server-owned timestamps

Regardless of what the client sends, every write to MongoDB gets:

```
updatedAt:  Date.now()
createdAt:  existing.createdAt ?? Date.now()
deletedAt:  isTombstone ? (existing.deletedAt ?? Date.now()) : null
```

The client's `updatedAt` is still used for conflict detection (last-writer-
wins ordering), but storage is always authoritative. A client lying about
timestamps to win a conflict can still lose subsequent writes.

### 5. Push batch cap

`pushChanges` rejects batches larger than 500 rows with
`Push batch exceeds 500 rows`. The whole batch is rejected (not silently
truncated) so the client knows to reduce its push size. The bundled clients
send more in several pushes.

### 6. Soft-delete invariant

Sync requires soft-deletes (the auto-stamp wrapper rewrites `deleteOne` →
`$set: {deletedAt, updatedAt}`). MongoDB delete events don't carry
`fullDocument`, so a `{$match: {"fullDocument.userId": x}}` pipeline drops
hard-delete events — clients miss tombstones and the doc lives forever in
their local store. If you bypass the wrapper for a hard delete on a synced
model, sync correctness breaks for clients with policy filters.

### Shared change streams

`streamChanges` and the WebSocket sync-subscribe path both go through a
`streamHub` (`src/server/streamHub.ts`). One MongoDB change stream is opened
per active (database, model) — sync always watches the default database —
regardless of how many clients are subscribed; the policy `filter` returned by
`syncPolicy({op:"watch",...})` is evaluated in JS via `runtime/filterMatcher`
to decide which clients receive each event. This bounds MongoDB cursor count
by *number of synced models*, not number of connected users — **except** for a
policy filter the JS matcher cannot evaluate (`$elemMatch`, `$expr`, …): that
model's stream is opened per subscribed client, each holding a pooled
connection (logged once, naming the operator). Keep watch filters to the
supported operators, and size `maxPoolSize` as the scaling guide describes.

Only models declared `sync: true` stream — a `sync-subscribe` naming any other
model (or a time-series one) is refused, like pull and push. The exported
`streamChanges(specs, onEvent)` follows the same rule: for a model not declared
`sync: true` it logs `Model "X" is not configured for sync` and streams nothing.
Code that used it as a general change notifier on other collections should use
`collection.watch()` (or declare the model `sync: true`, with a policy).

## Wire protocol

All sync traffic is multiplexed onto the same `/ws` socket the existing
mogobase setup uses. Message types:

```ts
{ type: "sync-subscribe", models: string[] }                          // C→S
{ type: "sync-stream",    model: string }                             // S→C, fires on any change in scope
{ type: "sync-pull",      model, checkpoint, batchSize }              // C→S
{ type: "SyncPullResult", model, documents: SyncDoc[], checkpoint, heldCheckpoint? }   // S→C
{ type: "sync-push",      model, rows: { assumedMasterState, newDocumentState }[] }  // C→S
{ type: "SyncPushResult", model, conflicts: SyncDoc[], stored: { _id, updatedAt }[] }  // S→C
```

A pull answers the rows changed after `checkpoint` (a numeric `updatedAt`), oldest first, at most `batchSize` (capped at 1000) — except that a batch never ends inside a group of rows sharing one `updatedAt`: the rest of that group comes in the same answer, past `batchSize`. A soft `deleteMany` stamps every row it deletes with one `updatedAt`, and a batch cut inside the group lost the rest of it for good (the next pull asks for rows after the checkpoint). A client keeps pulling while an answer is full (`documents.length >= batchSize`); one that stops at exactly `batchSize` must use `>=`. So a soft `deleteMany` of 100 000 rows is one pull answer of 100 000 tombstones for every client — and a client that pulls while such a write is still being applied, more than 5 s after it began (see below), never gets the rest. Delete very large sets in chunks of a few thousand rows (by `_id` range), each chunk a separate `deleteMany`: each write is then short, and each pull answer small.

**A write that shows late is not missed**, up to 5 s: a transaction's commit, a retry on a new primary, or a server whose clock is behind makes a row visible after others with a later stamp were pulled. So (4.5.0) the answer that ends a pull (one that is not full, or empty) has a checkpoint at least 5 s behind the server's clock, and the next pull brings the rows of those seconds again. The bundled clients leave alone what they have. A client of your own:
- does not apply a row again that it applied as it is: a tombstone would delete a row made anew since;
- keeps the checkpoint of an empty answer too;
- on a full answer goes on from `checkpoint`, and remembers the first `heldCheckpoint` it is given (a full answer has one if it reaches into those seconds). Once the pull ends, it goes on next time from the lower of the two: a page asked for late would otherwise go past a write that showed in between;
- asks for at most 1000 rows, or it takes a full answer for the last one.

**An edit made right after another of the same row** is a further edit, not a conflict: a push's answer names the rows it stored and the `updatedAt` the server gave each (`stored`, 4.5.0). A client of your own sends the next edit of such a row with that `updatedAt`, in `assumedMasterState` or, without one, in `newDocumentState` where its own clock is behind it. Known limit: the bundled clients keep these in memory, so an edit made in the moment after a reload, in another tab, or after the connection dropped with a push stored but not answered, before the row was pulled back, still loses to the row's own last push.

Rows whose `updatedAt` is a Date (an import's, or a caller's `new Date()`), and rows with no `updatedAt` but a numeric `createdAt` (written before sync), are pulled in order with the rest. Rows a pull cannot page — a string `updatedAt`, a `createdAt` that is not a number with no `updatedAt`, or no timestamp at all — come only in a client's first pull, ahead of the rest and at most one batch of them: the server warns once per model (`<model> has rows sync cannot page`). Stamp them before enabling sync, with the time of the fix — stamped with their own old date, a client whose checkpoint is already past it would never pull them — in chunks, so no pull answer carries them all (MongoDB 4.2+):

```js
let ids
do {
  ids = db.todos.find({ updatedAt: { $not: { $type: "number" } } }, { _id: 1 }).limit(1000).toArray().map((d) => d._id)
  db.todos.updateMany({ _id: { $in: ids } }, [{ $set: { updatedAt: { $toLong: "$$NOW" } } }])
} while (ids.length)
```

### Decimals and dates

The wire is JSON, and the browser's store keeps JSON: there a `v.decimal128()` is its text (`"12.50"`) and a `v.date()` its ISO text (`"2026-12-24T10:00:00.000Z"`). A handler that runs in the browser reads that text, may write a `Date` and may filter with one (`{ due: { $lt: new Date() } }`). A push turns both back into what the schema says before the `transform` sees the row, so MongoDB keeps a Decimal128 and a Date. A value that is neither (`"Room 5"`, more than 34 digits, or over 200 characters) is stored as the client sent it, since a push is not checked against the schema: refuse it in the `transform`. As everywhere, a decimal behind `.refine()`, in a union, a record, a tuple, a `v.lazy()`, an intersection or a transform stays text, and so does a date in a union.

`SyncDoc` adds three sync-specific fields on top of your record:

```ts
{
  _id:        string                   // server normalizes ObjectId.toString()
  updatedAt:  number                   // ms; server-owned
  deletedAt:  number | null
  _deleted:   boolean                  // !!deletedAt
  // ...your clientFields
}
```

An HTTP fallback is also available at `POST /api/sync?action=pull|push` —
shipped by `mogobase install` into your Next.js app — for environments where
WebSockets are blocked. Wire the same `syncPolicy` into the HTTP route as
into `attachMogobaseWebSocket` so both transports enforce the same rules.

## Auto-stamping

Sync correctness rests on `updatedAt`. Mogobase stamps it transparently:

- **Server**: `_runMutation` wraps the `db.model(name)` collection in a Proxy.
  - `insertOne` / `insertMany` inject `createdAt`, `updatedAt`, default
    `deletedAt: null`.
  - `updateOne` / `updateMany` inject `updatedAt` into the update.
  - **`deleteOne` / `deleteMany` are rewritten to soft-delete** (`$set` of
    `deletedAt` + `updatedAt`). Handlers needing a real hard delete must
    bypass the wrapper and call `db.collection.deleteOne()` directly via
    the underlying MongoDB client. **Don't do this on a sync-enabled model
    if any client uses a policy filter** — see "Soft-delete invariant" above.
  - When the model has `dbValidation: true` (see models guide), the same
    wrapper validates each write against the zod schema after stamping. Note
    that **sync push (`pushChanges`) writes to the raw collection, not
    through this wrapper**, so `dbValidation` does **not** gate
    sync-pushed rows — the policy `transform` callback is what guards
    sync-push payload shape.
- **Sync push**: server timestamps override client values. The client's
  `updatedAt` is consulted for conflict detection only.
- **Client (RxDB and Watermelon adapters)**: same pattern. Writes go through
  the same wrappers so an offline write replays through the sync engine with
  the correct `updatedAt`.
- **Indexes**: `defineModel` always creates indexes on `updatedAt`,
  `deletedAt`, `createdAt` (server) and on `updatedAt`/`deletedAt` (RxDB).
  MongoDB no-ops on duplicate index creates.

## Conflict resolution

Default: server wins. The push handler compares the assumed-master
`updatedAt` against the server's actual `updatedAt`. If the server is ahead,
the server's row is returned in the `conflicts` array and the client merges
it into its local store on the next pull.

A policy `transform` that throws also produces a conflict: the client's write
is rejected without modifying storage, and the stored row is returned if the
client may pull it. So is a value nested more than 20 levels deep, and a row
whose client fields pass 15 MiB, in a model with a `streamWhere` (native apps
read it); the server logs each once per model. A new row refused so has no stored
row to answer with: it is in neither `conflicts` nor `stored`, and stays on the
device alone. A delete is stored all the same,
without the deep value.

To customize on the client:

```ts
const syncOptions = {
  conflictResolver: (model, local, remote) => {
    // Return the doc you want to keep. Default is `remote`.
    return remote
  },
}
```

It is asked when the server refuses an edit because its row is newer (on WatermelonDB also when a pull brings a newer version of a row with an edit not sent yet), and what it returns is kept and sent, with an `updatedAt` of its own. If it throws, the edit stays and it is asked again: until it answers, the model's other edits wait too (on WatermelonDB, all of sync), so return `remote` for a row it cannot merge. Where the policy's `transform` changes a field, take that field from `remote`: taken from `local`, or with `local` returned whole, two open tabs of an RxDB app send the row back and forth for as long as both are open. And without a `conflictResolver`, two open tabs of an RxDB app may lose the last of several quick edits of one row: give it one that merges. It is not asked about an edit that the policy's `transform` refuses, which is put back, nor about a row deleted on the server, which is deleted on the device.

## Status & lifecycle

`SyncHandle` returned by the engines exposes:

```ts
type SyncHandle = {
  status: "idle" | "pulling" | "pushing" | "live" | "error"
  cancel: () => Promise<void>
  onStatusChange: (cb) => () => void
}
```

The provider stores the handle in a ref and cancels it on unmount or when
`online`/`sync`/`clientDB` props change.

WS reconnection: each engine's socket comes from `openClientSocket` (`mogobase/runtime`),
as the hooks' does: it reconnects after 0.5–1 s, then waits up to 1.5–3 s (jittered; never longer
than 4.1's fixed 3 s), at once when the tab comes back online or into view, and at once when the
provider's `session` changes
(a socket keeps its handshake's cookies). A session reconnect is not reported as an `error` status
(a request it cuts short leaves the status `idle` until the new socket opens). It does not clear the
local store or its checkpoints: key `dbName` on the user and do a full page load on login and logout. On reconnect a `sync-subscribe` is re-sent and a
fresh resync is triggered.

## Stability

`syncOptions` is in the provider's effect dep array. An inline `{}` literal
will tear down + restart sync every render. **Always memoize:**

```tsx
const syncOptions = useMemo(() => ({ batchSize: 500 }), [])
```

…or define at module scope.

## Pagination in sync handlers

Sync-mode handlers run on both the server (real MongoDB) and the client (RxDB / WatermelonDB adapter). Page them with `MongoPaging.find` from `mogobase/runtime`, which reads a MongoDB collection a page at a time and an offline store whole, with the same answer: one handler, no `isServer()` switch. See `mogobase://guide/handlers` ("Paginated queries") for the example and what each side does.

## Edge cases

- **`_id` must be string**: client UUIDs are produced via `crypto.randomUUID()`.
  Existing collections with `ObjectId` `_id`s are incompatible.
- **`updatedAt` retrofit**: pre-existing docs without `updatedAt` are treated
  as `epoch` so they're picked up on first pull.
- **Soft-delete propagation**: `pullChanges` does NOT filter `deletedAt: null`
  — tombstones must travel. Client queries that filter via
  `buildMongoFilters` continue to filter out deleted rows on read.
- **Hard delete on a synced model with a policy filter** breaks tombstone
  propagation (Mongo delete events don't carry `fullDocument`). Either accept
  soft-delete or remove `sync: true` for that model.
- **WatermelonDB cross-tab + sync**: `synchronize()` writes through Watermelon's
  internal `_applyChanges` path, bypassing `WatermelonMongoAdapter`'s
  `BroadcastChannel`. So sync-applied writes don't broadcast to peer tabs.
  Each tab pulls independently. This is correct behavior — peers stay
  consistent through the server.
- **WatermelonDB initial sync**: `synchronize()` does a full pull per cycle.
  For >10K records per model the first sync may be slow. RxDB does not have
  this limitation.
