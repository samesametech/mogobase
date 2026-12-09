# Handlers: query, mutation, internalQuery, internalMutation

Mogobase handlers live in `./mogobase/*.ts`. Each file runs at module scope — calling `query()` or `mutation()` registers the handler on the global singleton.

## Golden rule: import from `mogobase/runtime`

```ts
import { query, mutation, internalQuery, internalMutation, v, defineModel } from "mogobase/runtime"
```

NEVER import from `mogobase/server` in handler files. The `runtime` barrel is isomorphic (works in browser for offline replay) and excludes Node-only modules. `mogobase/server` brings in `mongodb`, `ws`, and `hono` which will break the browser bundle.

## Args validation

`args` is a **zod v4** schema (re-exported as `v`). Args are validated via `safeParseAsync` before the handler runs. A refusal throws an `Error` whose message names the failing fields by their paths, the first issue first — at most 10, then `; …and N more`:

```
Invalid args: customer.email: Invalid input: expected string, received undefined; items.0.price: Invalid input: expected number, received string
```

An issue with the args as a whole (not an object at all) has no path: `Invalid args: Invalid input: expected object, received string`. The same issues are on the error as `issues: { path, code, message }[]` (type `InvalidArgsError` from `mogobase/server` or `mogobase/runtime`), so an app can map them to its own error codes — e.g. `code === "invalid_type"` on a path whose value is `undefined` is a missing field — without parsing the message. Only the message crosses the wire: the HTTP route and `/ws` send the text, not `issues`.

```ts
import { query, v } from "mogobase/runtime"

query("getUser", {
  args: v.object({ id: v.string() }),
  handler: async ({ id }, { db }) => {
    return db.model("users").findOne({ _id: id })
  },
})
```

For queries with no args: `args: v.object({})`.

`args` is the **only** validation that runs by default. Anything the handler
writes to `db.model(name)` directly (composed docs, computed fields,
side-effect inserts) is not re-checked against the model schema. To get a
second layer at the database boundary, set `dbValidation: true` on
`defineModel` — see the models guide. The two layers compose: `args`
guards the public surface; `dbValidation` guards the storage boundary.

## Handler context (`ctx`)

The second parameter of every handler is `ctx` with these fields:

| Field | Available in | Purpose |
|---|---|---|
| `db` | queries + mutations | The `MogobaseDB` (online) or `MogobaseClientDB` (offline) singleton. Use `db.model(name)` to get a collection-shaped adapter. If a request resolver is registered (see "Multi-database access" below), `ctx.db` is a `MogobaseDBView` bound to the resolved tenant DB rather than the default. |
| `runQuery(name, args)` | queries + mutations | Call another query handler. Internal names must be prefixed: `runQuery("internal.foo", args)`. |
| `runMutation(name, args)` | queries + mutations | Call another mutation handler. |
| `headers` | queries + mutations | Incoming request headers (from the HTTP POST or the WebSocket upgrade). Use for auth. `ctx.headers.get(name)` works on every transport: over HTTP it is the route's Fetch `Headers`, over both WebSocket transports a `headerView` (a real Fetch `Headers` copy that also carries Node's plain lowercase keys, so `ctx.headers.cookie` works too, and auth libraries that want a `Headers` take it). On the WebSocket each run gets its own copy, shared with that run's DB resolver call: a write to it stays with the run. So do not key a cache by the headers object (it is new every run) — key it by the value that identifies the session (`ctx.headers.get("cookie")`, the authorization header). |
| `watch(modelName, filterOrPipeline?, options?)` | **queries only** | Opt into live-query semantics. The filter is read when the watch opens: to watch other values, pass a new filter (a list in it changed in place is not seen). When called, the server keeps a MongoDB change stream open and pushes updates on the open WebSocket to this query subscription. Both `useQuery` and `usePaginatedQuery` trigger a fresh handler run on every passing change-stream event — `usePaginatedQuery` re-runs the handler with the loaded window as the `limit` and pushes a new `PaginatedQueryResult`. |
| `useDatabase(dbName)` | **server only** | Returns a `MogobaseDB` view bound to a different database **on the same cluster**. Carries schemas, indexes, and (in mutations) autoStamp + `dbValidation`. See "Multi-database access". |
| `useRawDatabase(name)` | **server only** | `Promise<Db>`. Returns the raw MongoDB driver `Db` for a connection registered via `DB.registerDatabase(name, …)` — typically a different cluster (analytics, legacy). No autoStamp, no schema awareness. |

### `ctx.watch` second arg: aggregation pipeline

The second arg is the same shape you'd pass to `collection.watch(pipeline)` — an aggregation pipeline operating on the change event document. Paths use the native change-stream layout (`fullDocument.<field>`, `operationType`, `documentKey._id`, …):

```ts
ctx.watch("itemMembers", {
  $match: {
    $or: [
      { "fullDocument.documentId": args.id },
      { "operationType": "delete" },
    ],
  },
})
```

Accepted shapes:

- **Single `$match` stage object** (above) — fast path. The filter is evaluated in JS by the shared streamHub, so all sockets watching the same model share one MongoDB change stream.
- **Array of stages** — full aggregation pipeline. If every stage is `$match`, still on the streamHub fast path (stages are AND'd). Any non-`$match` stage (e.g., `$project`, `$addFields`) falls back to a per-socket `collection.watch(pipeline)`.
- **Bare doc filter** (e.g., `{ userId: "x" }`) — backward-compat shorthand. Auto-translated to `{ $or: [{ "fullDocument.userId": "x" }, { "operationType": "delete" }] }` so deletes still notify the subscriber even though delete events carry no `fullDocument`.
- **Omitted** — unfiltered watch. The handler re-runs on every change to the collection.

Filter operators the JS matcher does not support (`$expr`, `$elemMatch`) are fine: such a watch gets a change stream of its own, with your filter as its `$match`, evaluated by MongoDB. It costs one open change stream per subscription instead of a share of the hub's, so prefer the supported operators on hot collections. Inside a bare filter's `$expr`, write change-event paths: `$fullDocument.total`, not `$total` — the filter's plain fields are prefixed for you, its `$expr` is not. `$where`, `$text` and `$near` cannot run in a change stream at all: such a watch watches the whole collection (every write to it re-runs the query), with a warning.

Regular expressions (`$regex`, a `RegExp` value) in a watch on the shared stream are ignored since 4.3.0: the rest of the filter still narrows it. A watch with nothing else in its filter re-runs on every write to its collection. What the query itself reads is unchanged.

**Watches follow the data.** Every run of a subscription — the first, each re-run, each loaded page — registers its watches afresh, and after the run succeeds the server diffs them against the ones it has open: new ones open, dropped ones close, unchanged ones stay open (no stream churn). So a watch built from data the handler read is safe and stays current — and when a re-run opens a watch it did not have, the subscription runs once more after it opens, so a write between that run's read and the new watch is not missed:

```ts
const ids = (await ctx.db.model("members").find({ teamId }).toArray()).map((m) => m.userId)
ctx.watch("members", { teamId })                 // membership changes re-run the query…
ctx.watch("posts", { authorId: { $in: ids } })   // …and the re-run watches the new member's posts
```

Watches open only after a run succeeds, so calling `watch()` before your auth check is fine: a refused run opens nothing, and a run refused later (access revoked) closes every watch the subscription held.

### `ctx.watch` options

The third arg is forwarded to `collection.watch(pipeline, options)` as `ChangeStreamOptions` (e.g., `startAfter`, `resumeAfter`) when the watch has a change stream of its own (a pipeline with a non-`$match` stage); a watch on the shared hub stream uses only `ignoreFields` from it. `fullDocument` and `fullDocumentBeforeChange` are ignored: mogobase sets `fullDocument` itself, and an event only triggers a re-run, so a pre-image is never read (asking for one would kill the watch on a collection without pre-images, or on MongoDB before 6.0). Pagination options like `paginatedField` / `sortAscending` are **not** needed on `ctx.watch` anymore — they only live in `args.paginationOpts`.

**`ignoreFields`** — skip updates that changed nothing the query shows:

```ts
ctx.watch("mp_payments", { organizationId }, { ignoreFields: ["reconciledAt", "splitCheckedAt"] })
```

An update whose changed paths are all in the list (or under one of them: `meta` covers `meta.at`) does not re-run the query. `updatedAt` is added automatically, since every write through mogobase stamps it. Inserts and deletes always re-run, as does an update that also changed any other field. A replace made through `ctx.db` (replaceOne, findOneAndReplace) is an update pipeline that keeps the row's createdAt/deletedAt, so it usually arrives as an update — `operationType: "update"`, its changed fields checked like any update's — but MongoDB still reports a `replace` when it logs the whole document; a watch filtering on the event type should take both: `operationType: { $in: ["update", "replace"] }`. Without the option every matching change re-runs, as before. Use it for fields a cron or a background job stamps on rows the screen lists but does not display: the stamp still matches the watch's filter, so no filter can tell it from a real change. Works on both the shared hub and a watch's own change stream; `ignoreFields` never reaches the driver.

**`streamFields`** — when the server lists the model in `attachMogobaseWebSocket(..., { streamFields })` (configuration guide), its shared stream carries only those document fields. A watch filter reading another field still works — it watches the model's unprojected stream, with a `does not keep` warning naming the field — but costs a second stream carrying whole documents: add the field to `streamFields` instead.

The server sets `fullDocument: "updateLookup"` automatically, so it never needs to be passed. `paginatedField` / `sortAscending` (accepted for older code) and `ignoreFields` are mogobase's own and are never forwarded to the driver.

## Multi-database access (server only)

Handlers can read and write across multiple databases on the same cluster, and read across clusters. All three patterns are server-only — in offline / sync mode `ctx.db` is the local store and `useDatabase` / `useRawDatabase` are no-ops you should not call.

### Pattern 1 — Per-request resolver (auto-tenant)

Register once at boot. The resolver runs at the handler entry boundary, picks a database name from what it can verify of the headers (a session cookie, a signed token), and `ctx.db` is bound to that DB for the rest of the request — including recursive `ctx.runQuery` / `ctx.runMutation` calls (the resolver does not re-run).

```ts
// server.ts (or any module imported at boot)
import DB from "mogobase/db"

DB.setRequestResolver(async ({ headers }) => {
  const session = await sessionOf(headers.get("cookie"))
  return session ? `tenant_${session.tenantId}` : null   // null → fall back to MONGO_DB default
})
```

Never return a name a client sent as it is (`x-tenant-id`): any client can send any other tenant's. Check it against the session first.

After this is registered, every existing handler reads/writes against the tenant DB without code changes:

```ts
query("listPosts", {
  args: v.object({}),
  handler: async (_a, { db }) => db.model("posts").find({}).toArray(),
})
```

Resolver semantics:

- Async; receives `{ headers }` as a `headerView` from every door (HTTP or WebSocket): a real Fetch `Headers` copy carrying the plain lowercase keys too, so `headers["cookie"]` and `headers.get("cookie")` both work, and so does `instanceof Headers`. Before 4.0.0 it got whatever the door passed — a Fetch `Headers` over HTTP, a plain object over attachWs — so a resolver written for one read nothing on the other.
- Returns a string → bind a `MogobaseDBView` for that DB on the default cluster.
- Returns `null` / `undefined` → keep the default singleton (`MONGO_DB`).
- Throws → surfaced to the caller as `DB resolver threw <err>`.

You do **not** need to call `registerDatabase` for resolver-returned names — `useDatabase(name)` is what the resolver actually binds, and it pools the connection on the default `MONGO_URI` automatically.

#### Collections that live in one database

A change stream follows the database the query **read** (the resolved one), which is right for tenant data. A collection you keep in one database whatever the request resolves to — identity, reference tables — must be watched there instead, or the stream opens on the tenant's empty copy and the subscription answers correctly once and never re-runs. Name those collections when attaching:

```ts
attachMogobaseWebSocket(server, "/ws", {
  watchDatabaseFor: (model, activeDbName) => (SHARED.includes(model) ? process.env.MONGO_DB : null),
})
```

Return a database name to redirect that model's stream, `null` / `undefined` to keep the default. The handler still has to read the collection from that database itself (`ctx.useDatabase(name)`); the option only decides where the watch listens. A model declared with exactly one home (`defineModel(name, schema, { databases: ["identity"] })`) is watched in that home without this option, on both transports; `watchDatabaseFor` still wins when it returns a name. A predicate or several homes keep the request's database. Or name it on the watch itself — `ctx.watch(model, filter, { dbName: "identity" })` — the plainest way, and the only one for a model placed by `DB.setModelDatabases` or a predicate: an explicit `dbName` wins over everything else.

### Pattern 2 — Explicit `ctx.useDatabase` (no resolver)

If only some handlers are multi-tenant, skip the resolver and pick a DB inline:

```ts
mutation("createPost", {
  args: v.object({ tenant: v.string(), title: v.string() }),
  handler: async ({ tenant, title }, { useDatabase }) => {
    const tenantDb = useDatabase(tenant)
    await tenantDb.model("posts").insertOne({ title })
  },
})
```

`ctx.useDatabase(dbName)` returns a `MogobaseDB` view sharing the singleton's schemas. Same cluster only. Indexes are applied lazily the first time a model is touched on that DB. In a mutation handler the returned view is autoStamp-wrapped automatically (timestamps + `dbValidation` apply). Calls within a single request are cached — `useDatabase("x") === useDatabase("x")`.

### Pattern 3 — Cross-cluster raw reads (`ctx.useRawDatabase`)

For databases on a **different** MongoDB cluster (different URI / credentials), register them at boot and reach through `ctx.useRawDatabase`:

```ts
// server.ts
import DB from "mogobase/db"

DB.registerDatabase("analytics", {
  uri: process.env.ANALYTICS_MONGO_URI!,
  dbName: "analytics",
})
```

```ts
query("recentEvents", {
  args: v.object({}),
  handler: async (_a, { useRawDatabase }) => {
    const analytics = await useRawDatabase("analytics")
    return analytics.collection("events").find({}).sort({ ts: -1 }).limit(50).toArray()
  },
})
```

`ctx.useRawDatabase(name)` returns the raw `mongodb.Db` — no autoStamp, no `dbValidation`, no model wrapper. Connections are pooled per URI; first access opens the `MongoClient` lazily. Throws `Raw database "<name>" is not registered` if the alias is missing.

### Caveats

- **Server only.** Hooks ignore these in offline / sync mode. Don't call `useDatabase` / `useRawDatabase` from handlers that need to run isomorphically.
- **Sync stays on the default DB.** Multi-tenant sync is not supported in this version; `defineModel(..., { sync: true })` only opts the model into sync against `MONGO_DB`.
- **Schemas are global.** `defineModel` registers once on the singleton; every view sees the same model. Per-DB indexes are applied lazily on first model access for that DB.
- **`useDatabase` is for the same cluster.** For a different `MONGO_URI`, register the connection with `DB.registerDatabase` and use `useRawDatabase`.

## Queries

Queries are idempotent read handlers. In a WebSocket-subscribed query, call `ctx.watch("modelName")` once at the top to enable live updates.

```ts
import { query, v } from "mogobase/runtime"

query("listTodos", {
  args: v.object({ done: v.boolean().optional() }),
  handler: async ({ done }, { db, watch }) => {
    watch("todos")
    const filter = done === undefined ? {} : { done }
    return db.model("todos").find(filter).sort({ createdAt: -1 }).toArray()
  },
})
```

## Mutations

Mutations are writes. No `watch`. Return whatever you want — the value is sent back to the caller.

```ts
import { mutation, v } from "mogobase/runtime"

mutation("updateTodo", {
  args: v.object({ id: v.string(), done: v.boolean() }),
  handler: async ({ id, done }, { db }) => {
    await db.model("todos").updateOne({ _id: id }, { $set: { done, updatedAt: Date.now() } })
    return true
  },
})
```

## internalQuery / internalMutation

Same signature as `query` / `mutation` but NOT exposed to clients. Only callable from other handlers via `ctx.runQuery("internal.xxx", args)` / `ctx.runMutation("internal.xxx", args)`. The name is automatically prefixed with `internal.` when stored.

```ts
import { internalMutation, mutation, v } from "mogobase/runtime"

internalMutation("_stampAudit", {
  args: v.object({ userId: v.string(), action: v.string() }),
  handler: async ({ userId, action }, { db }) => {
    await db.model("audit").insertOne({ userId, action, at: Date.now() })
  },
})

mutation("publishPost", {
  args: v.object({ id: v.string() }),
  handler: async ({ id }, { db, runMutation, headers }) => {
    await db.model("posts").updateOne({ _id: id }, { $set: { published: true } })
    const userId = headers?.["x-user-id"]
    if (userId) await runMutation("internal._stampAudit", { userId, action: "publishPost" })
    return true
  },
})
```

## Paginated queries

Use the exported `PaginationQueryArgs` helper for cursor-based args — pairs with `usePaginatedQuery` on the client — and page with `MongoPaging.find` from `mogobase/runtime`. It answers the shape the hook reads, `{ results, hasNext, hasPrevious, next, previous }`, on the server and in the browser alike, so one handler serves online, offline and sync mode:

```ts
import { query, v, PaginationQueryArgs, MongoPaging } from "mogobase/runtime"

query("listPosts", {
  args: v.object({ authorId: v.string().optional(), paginationOpts: PaginationQueryArgs }),
  handler: async ({ authorId, paginationOpts }, { db, watch }) => {
    // Re-run whenever a post changes: the server re-reads the window the client has loaded
    // (initial pageSize + any loadNext or loadPrevious calls).
    watch("posts")

    // The client's options first, the handler's own last: a key the client may set never replaces one of these.
    return MongoPaging.find(db.model("posts"), {
      ...paginationOpts,
      query: { ...(authorId ? { authorId } : {}), deletedAt: null },
      paginatedField: "_id",
    })
  },
})
```

**Spread the client's `paginationOpts` first and the handler's own keys after it**, and declare them with `PaginationQueryArgs`, which lets through only a page's options; never `v.any()`, whose `query` would take the place of the handler's. The same goes for filters: declare the fields a client may filter on (`authorId: v.string()`) rather than take a filter object. Hide fields with `clientFields` and `filterClientFields`, the allowlist sync reads too, rather than with the pager's `fields`.

On a MongoDB collection (the server; 4.4.0, where it was mongo-cursor-pagination's job):

- It asks MongoDB for one page: the rows after the cursor, sorted on `paginatedField` then `_id`, limited to the page and one more row (to tell `hasNext`). Index what you page by: `_id` needs nothing; another field wants `{ <field>: 1, _id: 1 }` in the model's `indexSpecs`, or MongoDB sorts every matching row for each page.
- A page holds 1 to 300 rows: `limit`, 50 when it is not a number.
- Rows come in MongoDB's sort order: a missing value and `null` are one value, the lowest; ties go by `_id`. Keep the field one type (numbers, dates or strings): a range query compares within a type.
- `sortCaseInsensitive` reads through an aggregation (`$toLower` of the field), which sorts every matching row in memory on each page and re-run: the handler sets it, for a collection small enough (`PaginationQueryArgs` takes it from no client, 4.4.0). `fields` is a MongoDB projection: `_id` comes unless `_id: 0`.
- A `v.decimal128()` field pages by value.
- A token carries the row's `paginatedField` value whole, in `base64url(EJSON)` a client can read, as mongo-cursor-pagination's did: page by a field every reader may see. `fields` takes the field, or a part of it, out of the rows, never out of the tokens.
- Tokens are mongo-cursor-pagination's: a handler moved from it keeps the cursors its clients hold. A token it cannot read is an error, never the first page again.
- It reads tokens with the app's own MongoDB driver, so `mogobase/db` must be loaded in the process (it always is in a mogobase server).

On an offline store (`RxMongoAdapter`, `WatermelonMongoAdapter`, any `find(filter).toArray()`):

- It reads every matching row, then sorts and slices in JS: fine for one user's data, never a stand-in for the server.
- Tokens are `base64url(JSON)`. They do not mix with the server's within one paginated query, but each side stays consistent within its own page sequence, which is what the hook needs.
- `limit` is any number, 1 at least.

The handler hardcodes `paginatedField: "_id"`: that is the source of truth for the sort field. `PaginationQueryArgs` takes none from the client (4.3.0; `usePaginatedQuery` accepts the option and sends nothing). Pick one field per handler and stick with it, or name those a client may choose: `PaginationQueryArgs.extend({ paginatedField: v.enum(["createdAt", "name"]).optional() })`. `sortCaseInsensitive` likewise comes from the handler (`{ ...paginationOpts, query, paginatedField: "name", sortCaseInsensitive: true }`), or from a client only through `PaginationQueryArgs.extend({ sortCaseInsensitive: v.boolean().optional() })` on a collection small enough to sort whole for every page.

If the handler enriches rows from other collections (e.g., `post.category`), call `ctx.watch("categories")` too — every watched collection triggers a full refetch on change, so category-name edits propagate into the rendered posts.

## Filtering server-only fields out of return values

When a model has `clientFields` set on `defineModel`, online handlers should
strip server-only fields before returning. The runtime ships
`filterClientFields(model, input)` for this:

```ts
import { query, v, filterClientFields } from "mogobase/runtime"
import { Id } from "mogobase/db"

query("posts.get", {
  args: v.object({ id: v.string() }),
  handler: async ({ id }, { db, watch }) => {
    watch("posts")
    const doc = await db.model("posts").findOne({ _id: new Id(id) })
    if (!doc) return null
    return filterClientFields("posts", doc)
  },
})
```

Behavior:

- Looks up the model's `clientFields` allowlist; projects each doc to
  `clientFields ∪ engine fields` (`_id`, `createdAt`, `updatedAt`,
  `deletedAt`).
- If the model has no `clientFields` configured, returns `input` unchanged.
- Handles three input shapes:
  - single document → projected document
  - array of documents → array of projected documents
  - paginated result `{ results: [...], hasNext, ... }` → same shape with
    `results` projected, other fields preserved.

The same allowlist also enforces the sync engine's pull projection and push
strip. Setting `clientFields` once on `defineModel` covers both transports.

For enrichment fields (e.g. `post.category` joined from another collection),
project the base doc first, then attach the enrichment:

```ts
const projected: any = filterClientFields("posts", doc)
if (doc.categoryId) projected.category = await categoryByIdLoader.load(doc.categoryId)
return projected
```

## Naming conventions

- Query names are verbs or noun+verbs: `listTodos`, `getUser`, `searchPosts`.
- Mutation names are verbs: `createTodo`, `updateTodo`, `deleteTodo`.
- Internal names start with `internal` (then any suffix you want). Example: `internalCleanupExpiredSessions`.

## Don't do this

- Don't define handlers outside `./mogobase/*.ts` — the custom `server.ts` only imports that folder.
- Don't duplicate handler names — registration throws `Handler ${name} already exists`.
- Don't perform heavy work at module scope — keep module-level code to `defineModel()` + `query()` / `mutation()` registrations.
- Don't rely on module-level closures for request-scoped state — handlers may run concurrently.
