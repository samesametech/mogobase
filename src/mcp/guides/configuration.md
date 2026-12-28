# Configuration Reference

Every setting mogobase has, its default, and when to change it. Defaults are chosen for a typical
Next.js app (tens of live queries per tab, a few thousand users per process); an AI agent setting
mogobase up for a project should read the project's shape — how many live queries a screen shows,
how hot its collections are, how many tenants, whether clients are trusted — and set the few that
differ, rather than accept or copy every default.

## Environment variables

`mogobase dev`, `mogobase generate` and the `server.ts` that `mogobase install` writes read `.env.local`, then `.env`: the first to set a variable wins, as in Next.js, and the host's own environment wins over both (4.5.0; before, `.env` won over `.env.local`, and it still does in a `server.ts` copied earlier: upgrading guide, 4.5.0, B2).

| Variable | Default | Used by |
| --- | --- | --- |
| `MONGO_URI` | `mongodb://localhost:27017` | `DB.connect()`, and a `registerDatabase` alias without `uri`. Put the driver's `maxPoolSize` here (`?maxPoolSize=300`) — its own default is **100**, and every change stream holds one connection (see the scaling guide). |
| `MONGO_DB` | `mogobase` | The default database. |
| `MOGOBASE_PORT` | `4000` | `mogobase dev` (the standalone server) only. |
| `MOGOBASE_HOST` (4.3.0) | `127.0.0.1`: this machine only | `mogobase dev` only: the address it listens on. `::` listens on every network interface, `0.0.0.0` on every IPv4 one (a phone, another device or a container reaching it); on an address beyond this machine it also answers requests naming any host (on this machine only, it answers those naming `localhost`, `127.0.0.1`, `[::1]`, `*.localhost` or `NEXT_PUBLIC_HOST`'s host). |
| `NEXT_MOGOBASE_URL` / `MOGOBASE_URL` | none: a browser uses its own origin (`window.location` + `/ws`), off-browser `ws://localhost:3000/ws` | The hooks: the base URL of a mogobase server on another origin (`https://api.example.com`, no path), live queries at its `/ws` and mutations at its `/api/handlers`; a browser sees it only where the bundler inlines it (Next.js: `NEXT_PUBLIC_*` variables and `env` in `next.config`). The sync engines: read off-browser only (SSR, tests), as a whole WebSocket URL (`wss://api.example.com/ws`); in a browser, pass `syncOptions.wsUrl`. |
| `NEXT_PUBLIC_HOST` / `HOST` | `http://localhost:3000` | `mogobase dev`: the origin whose pages it answers (4.3.0), besides localhost's. |

## `attachMogobaseWebSocket(server, path, options)`

`path` defaults to `"/ws"`.

| Option | Default | What it does | Change it when |
| --- | --- | --- | --- |
| `syncPolicy` | none: sync is refused for every model (4.3.0; before, every model declared `sync: true` could pull, push and stream), warned once | Per-operation sync authorization: `{ allow, filter?, transform? }` | Always, in production, for an app using sync (see the sync guide). |
| `authorize` (4.3.0) | none: anyone may connect, as the handshake's headers say | `(token, req) => { id, headers, expiresAt, allow, run } \| null`: who is at the other end, for an app whose live queries another app's server relays. Sync is then denied unless `syncPolicy` is set too | Another app shows this one's live queries (see the remote guide). On a path of its own: it covers every socket of its attach. |
| `allowedOrigins` (4.3.0) | none: any site's page may connect | Whose pages may open the socket: `"same-origin"` (those of the host they connect to, as the `Host` header names it), or a list such as `["https://app.example.com"]`. A client that is no browser sends no origin and is not affected | **Set it in every app signed in by cookie**: a browser sends its cookies with a WebSocket from any site's page. The list, behind a proxy that changes the `Host` header. |
| `refetchDebounceMs` | `100` | Quiet gap that folds a burst of changes into one re-run of a live query | Raise (250–500) on write-heavy collections whose screens tolerate a little lag; lower for chat-like latency. |
| `refetchMaxWaitMs` | `1000` | The longest a burst may hold a re-run back | Raise if continuous imports re-run lists too often; `Infinity` waits for the burst to end. |
| `maxRerunRows` | `1000` | Rows a paginated re-run re-reads (never below its first page); past it the list shrinks to the cap with `hasNext: true` | Lower for big rows or busy collections; raise (or `Infinity`) for lists users scroll far and that change rarely. |
| `maxBufferedBytes` | `1048576` (1 MiB) | A socket's send buffer above which nothing more runs for it until it drains: neither change-triggered re-runs nor (4.3.0) its own requests | Lower for memory-tight replicas; raise for large frames on fast clients. |
| `maxPayload` (4.3.0) | `1048576` (1 MiB); `16777216` (16 MiB) in an app with a `sync: true` model | The longest message a client may send, in bytes; a longer one closes its socket (1009). Also how long one socket's live queries may be together (1 MiB in an app that syncs too): one that passes it is refused | Queries with very large arguments, or sync rows so large that one push passes it. |
| `maxOwnStreams` (4.3.0) | what the shared streams leave of four fifths of the driver's `maxPoolSize` (80) | The most watches of the process that may hold a change stream, and so a pooled connection, of their own: those whose filter the shared stream cannot run. Further ones share their collection's stream, and re-run on every write to it | Lower to leave more connections for queries; raise together with `maxPoolSize`. |
| `maxSubscriptionsPerSocket` | `32` | Live subscriptions one socket may hold (the default one and every `sid`'s); past it a new one is refused | Raise for screens with more simultaneous live queries per tab; lower for untrusted clients, or when watches use operators the shared stream cannot run (each such subscription holds a pooled connection). |
| `maxConcurrentRunsPerSocket` | `4` | Handler runs of one socket in flight at once | Raise for dashboards whose many queries are cheap; lower to protect a small `maxPoolSize`. |
| `turnTimeoutMs` | `5000` | The longest one run holds one of those turns before giving it up (it keeps running, outside the cap; at most `maxConcurrentRunsPerSocket` runs may be over time at once, past which a run keeps its turn) — and the longest a replaced subscription's run delays its replacement | Raise if handlers legitimately run longer and the cap must hold (`Infinity`: never give a turn up); lower if a slow upstream should not delay siblings. |
| `heartbeatMs` | `30000` (`0` disables) | Ping interval; a socket missing a whole interval is dropped | Lower behind proxies that cut idle sockets sooner than 100 s. |
| `formatError` | the error's message | What a client sees of a handler error. By default the message as it is, except that a failure of MongoDB itself (no primary, a lost connection) reads `The database is unavailable` | Production: log the error and return a generic message. |
| `watchDatabaseFor` | none — the request's database (or the model's one declared home) | Which database a model's change stream opens on | A collection living in one database whatever the tenant (identity, reference data). |
| `serverSideWatchFilters` | `false` | Push subscriber filters into each shared stream's `$match` | Many writes to rows few subscribers watch (a big multi-tenant collection). |
| `streamFields` | none — every shared stream carries whole documents | Per model, the document fields its shared live-query stream carries: `{ app_records: ["organizationId", "tableId"] }`. MongoDB sends each change with those `fullDocument` fields plus mogobase's own (`_id`, `createdAt`, `updatedAt`, `deletedAt`), the event's routing fields (`_id`, `operationType`, `documentKey`, `ns`, `clusterTime`) and the names, not the values, of the fields an update changed | A watched collection whose rows are big (maps, blobs, long text) while its watch filters read a few fields. List every field a watch filter on the model reads. |

Every numeric option is checked: the three per-socket limits, `maxPayload` and `maxRerunRows` must be numbers of at least 1, `maxOwnStreams`, `refetchDebounceMs`, `refetchMaxWaitMs`, `maxBufferedBytes` and `heartbeatMs` at least 0 (`Infinity` allowed except for the debounce and the heartbeat). Anything else — `NaN` from an unset environment variable (`Number(process.env.X)`), a string, a negative — is replaced by its default, with a warning in the log. The three per-socket limits and `maxRerunRows` are taken whole (`100.5` is `100`). Removed subscriptions whose work is still running count toward `maxSubscriptionsPerSocket` until it settles, or for at most 15 s.

`streamFields` is checked once, at attach, with a warning for what it cannot use: a value that is not a plain object (a `Map` included) projects nothing; a model whose value is not an array is not projected; a field name that is empty, has an empty segment, a segment starting with `$` or a numeric segment (`items.0`) is left out of its list, and a model none of whose names is usable is not projected (an empty list given as such is kept: `_id` and the stamps only). A field under another listed one is covered by it (`meta` keeps `meta.a`). At run time a live-query watch on a listed model is projected only when its filter reads nothing else: a filter on a field not listed (or on `updateDescription.*`) is not refused but watches the model's unprojected shared stream — a second stream in each database the model is watched in (a pooled connection each), carrying whole documents — logging once per model and path `a live-query watch on <db>.<model> filters on fullDocument.<field>, which streamFields.<model> does not keep … Add "<field>" to streamFields.<model>`. A filter on `_id` or the stamps needs no listing. Sync streams are never projected, so a synced model keeps a whole-document stream in every process where a sync client subscribed; nor are watches on a change stream of their own. Works with `serverSideWatchFilters` (the projection runs after the `$match`). If a projected stream fails three times in a row before it starts (an error MongoDB answered with, not a cluster failure or a transient one such as a killed cursor), mogobase opens the same stream with and without the projection, side by side. Only if the one with it fails while the one without starts is the projection given up, logging `MongoDB refuses the projected stream of <db>.<model>` once: its watches move to the model's unprojected stream and re-run, and for the rest of the process new watches on the model go unprojected in any database where no projected stream of it is running (one that runs keeps its watches, and takes new ones). Anything else — both fail (authentication, a filter MongoDB refuses), the projected one starts, fails for another reason (a lost connection, a full pool) or is merely slow to start (10 s) — leaves the projection on.

## `attachMogobaseRelay(server, path, options)` (4.3.0)

From `mogobase/relay`: live queries another app answers (see the remote guide). Each limit is per browser socket.

| Option | Default | What it does | Change it when |
| --- | --- | --- | --- |
| `accept` | required | `(req) => ((name) => owner \| null) \| null`: whether to accept a browser's socket, and which owner answers each query. Asked again before every token of the person's, which the new answer's owner gives | |
| `allowedOrigins` | `"same-origin"` | Whose pages may connect, as above | The list, behind a proxy that changes the `Host` header, or for pages of another origin. |
| `refusedError` | `"Unauthorized"` | The error a live query ends with when its owner refuses the person or they are signed out | The app's client shows, or acts on, a text of its own. |
| `maxSubscriptionsPerSocket` | `32` | Live queries at once, over all owners; past it a new one is refused | As on the owner, whose own limit applies to each connection too: raise both. |
| `maxPayload` | `65536` (64 KiB) | The longest message a browser may send; a longer one closes its socket (1009) | Queries with large arguments. |
| `maxBufferedBytes` | `1048576` (1 MiB) | While more than this waits to be sent on one of the browser's connections, none of them is read | Lower where memory is tight; raise for large frames. |
| `heartbeatMs` | `30000` (`0` disables) | Ping interval, for the browsers' sockets and the owners' | Lower behind proxies that cut idle sockets sooner than 100 s. |

## `mogobase dev` (legacy `ws.ts` / `hono.ts`)

No remote live queries here: neither `authorize` nor the relay.

| Call | Default | Notes |
| --- | --- | --- |
| `export const syncPolicy` in a file of `./mogobase/` | none: sync refused | `mogobase dev`'s sync policy, for both its doors (`/api/sync` and `/ws`), as `syncPolicy` above (4.3.0). With more than one file exporting it, none is used (warned). Keep that file out of the browser's `handlers` loader (it imports server-side auth): define the policy outside `./mogobase/` and re-export it, `export { syncPolicy } from "../server/syncPolicy"`. |
| `ws.setLiveQueryOptions({ maxSubscriptionsPerSocket, maxConcurrentRunsPerSocket, turnTimeoutMs, maxRerunRows, maxBufferedBytes })` | `32`, `4`, `5000`, `1000`, 1 MiB | attachMogobaseWebSocket's names and defaults (not `refetchMaxWaitMs`: re-runs here are not debounced, so there is no wait to bound). Call before the server takes connections; a later call adds to an earlier one; any other key is ignored with a warning. Every watch here is a change stream of its own. |
| re-run debounce | `0` ms (fixed) | |

## `createPowerSyncHandler(options)` and `mogobase generate` (native clients, trial)

| Option | Default | |
|---|---|---|
| `authenticate` | required | Who is asking; null answers 401 and the device keeps its writes. |
| `syncPolicy` | required | Which rows a person may write (`op: "push"` only). |
| `key` | required | A P-256 private JWK with a `kid`, or its JSON (`generatePowerSyncKey()`), read on the first request. |
| `audience` | required | One of the PowerSync service's `client_auth.audience`. |
| `tokenSeconds` | 300 | At most 86400. A removed person reads on for this long. |

An upload is at most 500 writes and 16 MiB (fixed). `mogobase generate swift|kotlin|streams --out <folder>` writes a client or the streams; `--package <name>` is the Kotlin package (default `mogobase`). See the `native` guide.

## `ctx.watch(model, pipelineOrFilter?, options?)`

| Option | Default | What it does |
| --- | --- | --- |
| `ignoreFields` | none | Updates touching only these fields (plus `updatedAt`) do not re-run the subscriber — a cron's stamps. |
| `dbName` | the request's database, else the model's one declared home | The database to watch; wins over everything. |
| any `ChangeStreamOptions` | — | Passed to a watch's own change stream (not `fullDocument` / `fullDocumentBeforeChange`). |

## `defineModel(name, schema?, options?)`

| Option | Default | What it does |
| --- | --- | --- |
| `indexSpecs` | none | Indexes to build (never dropped by mogobase; see `DB.dropUndeclaredIndexes`). |
| `stampIndexes` | all three (`updatedAt`, `deletedAt`, `createdAt`) | `false` for none, `{ createdAt: false }` to skip one. Sync needs `updatedAt`. |
| `sync` | `false` | Opt in to sync (default-deny). |
| `clientFields` | none — every field | The fields sync and `filterClientFields` let through. |
| `streamWhere` | none — no native client has the model | Which rows a native client gets through PowerSync: a WHERE in its SQL (`userId = auth.user_id()`), or `"everyone"`. Needs `sync: true`. The only gate on those reads: the sync policy is asked for writes. See the `native` guide. |
| `deviceIndexes` | none | SQLite indexes in native clients, each written as the ORDER BY it serves: `["done, createdAt DESC"]`. Client fields, `createdAt` and `updatedAt` only. |
| `dbValidation` | `false` | Validate handler writes against the schema. |
| `timeseries` | none | Make the collection a time-series one (no sync). |
| `databases` | every database | Where the model lives: a list, or `(dbName) => boolean`. |

## `DB` (the `mogobase/db` singleton)

| Call | Default | Notes |
| --- | --- | --- |
| `setRequestResolver(fn)` | none — every request uses `MONGO_DB` | Per-request database (multi-tenant). Gets the headers as a `headerView`. |
| `setModelDatabases(rule)` | none — every model lives everywhere | App-wide `databases`; set before `connect()`. The rule (and a model's own `databases` function) runs again on each `model()` access in a database where the model does not live — so a rule that grows (a tenant added later) is followed: keep it cheap (a set lookup, not a query). |
| `registerDatabase(name, { uri?, dbName })` | `uri`: `MONGO_URI` | A raw alias for `ctx.useRawDatabase`. |
| `onIndexError(listener)` | none (failures are logged) | Alerting on index builds that fail. |
| `dropUndeclaredIndexes(model, { dbName?, dryRun?, keep?, shadow? })` | `dryRun: false`, `keep: []`, `shadow: false` | Always run with `dryRun: true` first. |
| `indexReport({ dbNames?, models? })` | every known database, every model | |

## Client (`MogobaseProvider`, `startSync`)

| Setting | Default | Notes |
| --- | --- | --- |
| `online` | — (required) | `true`: live queries over `/ws`. |
| `sharedSocket` | `false` | `true`: a tab's live queries share one socket, each a `sid` subscription (4.2.0; pass `session` with it, and set `maxSubscriptionsPerSocket` above the most live queries a tab shows). The shared socket closes 5 s after the tab's last live query. `false`: a socket per live query. |
| `session` | none (`undefined`: not known) | Who is signed in (a user or session id, `null` signed out; `undefined`, a loading state, is ignored). A change reconnects every mogobase socket, in every tab. With `sharedSocket` and no `session`, development builds warn once (`session={null}` for an app without logins). Pass it in any app with logins; `setLiveSession` in `mogobase/runtime` does the same outside React. |
| `sync` | `false` | Local-first sync through `clientDB`. |
| `dbName` | `mogobase` | The offline database's name. |
| `syncOptions.wsUrl` | the page's origin + `/ws` | |
| `syncOptions.models` | every collection defined on the client DB | |
| `syncOptions.batchSize` | `200` | Rows per pull / push (the server caps a pull at 1000, a push at 500; more go in several). |
| `syncOptions.getAuth` | none | Extra headers for `sync-subscribe` (the handshake's headers are what the server checks). |
| `syncOptions.conflictResolver` | server wins | `(model, local, remote) => row`: asked when the server's row is newer than the one edited; what it returns is stored on both sides (4.5.0). Give one that merges where people edit the same rows, or have two tabs of an RxDB app open. It must not throw for good, and takes the fields the policy's `transform` sets from `remote` (sync guide, "Conflict resolution"). |
| reconnect | 0.5–1 s, then up to 15–30 s: each wait random between half and all of 1 s doubling to 30 s (the sync engines: at most 3 s, as 4.1's fixed 3 s) | Every client socket (the hooks' and both sync engines'). A socket up 10 s forgets its failures. Offline: waits for the network, trying anyway at the longest wait (navigator.onLine can be wrong). A new live query makes a waiting tab socket try at once. Back online or a session change: at once; back in view: at once, at most once a second. They re-subscribe (sync also pulls) on their own. |

## Fixed internals (not settable; here so their effects are not a surprise)

| What | Value |
| --- | --- |
| Rows per page of a paginated re-run | 300 (`MongoPaging`'s largest page) |
| A change stream counts as open | after its first `resumeTokenChanged`, or 10 s |
| Watch / stream / sync-stream retries | 1 s, doubling to 30 s; a stream that lived 60 s forgets earlier failures |
| Shared stream: reopen coalescing (`serverSideWatchFilters`) | 50 ms |
| Backed-up socket poll | every 100 ms |
| Requests of one socket waiting for an answer | 256, or `maxPayload` in all, past which the socket is read no further until some are answered |
| Sync pulls and pushes of one socket at once | 4 |
| How late after its stamp a write may show and still be pulled (4.5.0) | 5 s: a pull's last answer holds its checkpoint that far behind the clock, so those seconds' rows come again |
| A row pushed to a model with a `streamWhere` (4.5.0) | at most 20 levels deep and 15 MiB, which is what PowerSync takes. Past it an edit is a conflict; a new row is not stored and the client is not told: the server's log says so, once per model |
| An owner's frame, at a relay | 32 MiB; a longer one ends the connection |
| Index build retries after a cluster failure | 15 s, 30 s, 1 min, 2 min, 4 min, each ±25% |
| `indexReport` listings in parallel | 8 |
| `rid` / `sid` | a string of at most 200 / 64 characters, or a finite number |
| A decimal that is written (4.4.1) | 34 digits (the driver's error: `… is not a valid Decimal128 string`), in a text of at most 200 characters after its leading zeros (`Not a decimal`) |
| Nesting of a client's JSON (4.4.1) | 200 levels (MongoDB stores at most 180); else `Message nested more than 200 levels` on a socket, `Invalid JSON` over HTTP |
| A decimal in a page cursor (4.4.1) | 50 characters; else `unreadable cursor` |

## Choosing values for a project

- **Many live queries per screen** (dashboards, multi-pane apps): one socket per tab (`<MogobaseProvider sharedSocket session>` since 4.2.0; an own client: `sid`s, protocol guide); `maxSubscriptionsPerSocket` above the most live queries a tab shows, with margin; `maxConcurrentRunsPerSocket` 4–8; `maxPoolSize` above shared streams + subscriptions with own streams + query concurrency.
- **Write-heavy collections** (webhooks, imports, metrics): `ignoreFields` on watches of stamped fields; `refetchDebounceMs` 200–500; `serverSideWatchFilters: true` if most writes concern rows few subscribers watch.
- **Big rows on watched collections** (a row holding maps of cells, attachments, long text): `streamFields: { <model>: [...] }` listing exactly the fields that model's watch filters read — usually the tenant and parent ids (`rg -n 'ctx\.watch\("<model>"' mogobase/`). After deploying, open the app's screens and check the log for `does not keep`: each such line names a field to add.
- **Long scrolled lists**: keep `maxRerunRows` near what users actually see; it bounds every write's cost.
- **Multi-tenant**: `setRequestResolver`, `databases` / `setModelDatabases` for models that live in one database, `watchDatabaseFor` for shared collections; `maxPoolSize` grows with databases × watched models.
- **Any app signed in by cookie**: `allowedOrigins: "same-origin"`.
- **Untrusted or public clients**: a real `formatError`; a `syncPolicy` for every synced model; a lower `maxSubscriptionsPerSocket` (8–16) and watches the shared stream can run (no `$elemMatch` / `$expr` on hot collections).
- **Small apps and development**: the defaults.
