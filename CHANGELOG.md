# Changelog

## Unreleased

### Deprecated

- **The browser's local stores, RxDB (`mogobase/client-db`) and WatermelonDB (`mogobase/client-db/watermelon`)**, and with them offline mode and local-first sync in the browser. They keep working in 4.x, no code has to change now, and no date is set for the removal. Guide: `mogobase://guide/offline-backends`.

## 4.5.0

### Added

- **Native apps (Swift, Kotlin) over PowerSync: a trial.** `mogobase generate swift | kotlin | streams`, `mogobase/server/powersync`, and the `defineModel` options `streamWhere` and `deviceIndexes`. Guide: `mogobase://guide/native`. An app that uses none of them needs no change.

### Fixed

- **Sync keeps decimals and dates.** A web client pulled a `v.decimal128()` as `{ "$numberDecimal": … }`, and its next push stored that, or a date's text, in place of the Decimal128 or the Date. They are now text in the browser and turned back by the push. Rows damaged before need a repair: upgrading guide, "4.4.1 → 4.5.0".
- **Sync misses no write that shows late**: one whose transaction committed, or which was retried, after a later stamp was pulled, or whose server's clock was behind, was never pulled. The end of a pull now holds its checkpoint 5 s behind the clock, and the next brings those seconds again.
- **A WatermelonDB client sends what was written while it was offline.** A request that found no connection went on waiting for an answer and took the next one's, so that after a reconnect sync hung until the connection dropped again.
- **A WatermelonDB client with a `conflictResolver` no longer sends rows back without end** (hundreds of pushes a second after one change on the server). It is given rows, not raw records, and only where there is a conflict. An edit the server refuses is put back at once.
- **A sync client with a `batchSize` over 1000 pulls everything**: it took the server's 1000 rows for the last ones. And the WatermelonDB engine keeps no checkpoint of a pull that failed before its rows were stored.
- **An edit made right after another of the same row is no longer lost.** Until the first was pulled back, the server took the second for a conflict (RxDB), or the first's echo overwrote it (WatermelonDB, a row just created). A push's answer now has `stored`, the server's stamps. A `/api/sync` route that answers `pushChanges`' result, as the template does, passes it on.
- **More than 500 rows changed at once are sent**, in several pushes: the server refused them whole, and a WatermelonDB client, or an RxDB one with a `batchSize` over 500, never sent them.
- **A row merged by a `conflictResolver` on RxDB is stored on both sides**; only a resolver that returned the server's row worked.
- **The RxDB store keeps a `Date`** a handler writes (as ISO text; it was stored as `{}`), and a filter with a `Date` finds rows in both offline stores.
- **A schema that holds itself** (a tree of comments, through a getter) no longer overflows the stack when mogobase looks for its decimal fields.
- **A filter in a live query's watch or on the WatermelonDB offline store takes NaN for NaN**, as MongoDB does, and a key held as undefined is no longer taken for another key that is missing.
- **Bytes and Maps in a watch's or a policy's filter are kept whole**: within an `$expr`, a Buffer was taken apart into its numbers and matched nothing. And a live query whose filter holds a Buffer hears of a row with the same bytes.
- **`mogobase --version`** says which version is installed; it always said 1.0.0.

### Security

- **`hono` 4.13.26 or newer.** mogobase's own routes are not exposed by the advisories fixed since 4.13.11, but the routes an app adds to `mogobase dev`'s server may: before 4.13.16 a wildcard middleware could be skipped for some route patterns (GHSA-h7mg-cq63-vhpq, medium). A fresh install already took a fixed one; an app whose lockfile holds an older one gets it with this upgrade.

### Changed

- **`.env.local` wins over `.env`** in `mogobase dev` and the `server.ts` template, as in Next.js: a variable set in both had `.env`'s value. A `server.ts` already in an app keeps its order until changed. Upgrading guide: "4.4.1 → 4.5.0".
- **A `v.decimal128()` value whose text had an exponent is read back in plain digits**: `0E-8` as `0.00000000`, `1E+3` as `1000` (an exponent past 40 either way stays). The number is the same and what is stored is untouched. Upgrading guide: "4.4.1 → 4.5.0".

## 4.4.1

### Security

- **Very long decimals no longer hold the server up.** The driver's Decimal128 parser takes time by the square of a text's length. A page cursor under 1 MB made of such texts, which any client may send to a paginated query, blocked the server for almost five seconds, and so did a list of them sent to a handler that writes a `v.decimal128()` field. A cursor with one is refused (`unreadable cursor`), and a write of a decimal of over 200 characters (leading zeros not counted) throws `Not a decimal`. Affects 4.4.0 (cursors) and every version with `v.decimal128()` (writes).
- **Nor do deep nests of lists.** Made into text, as a sync push's timestamp, a pull's `batchSize` or a number in a cursor was, one message of up to 16 MB blocked the server for over 15 seconds. A list of lists is no longer taken for the value within it there, in a `v.decimal128()` write (it throws `Not a decimal`) or in a `_contains` / `_regex` filter (MongoDB refuses it). A socket message, a body read by `readJson` or a cursor nested more than 200 levels is refused; MongoDB itself stores at most 180.
- **Nor does a decimal of very many zeros in a synced row hold up the browsers that pull it.** WatermelonDB's filters and sorts took seconds on one of 100,000.

### Fixed

- **Offline, a list paged by a field that holds a list or a plain object goes on to its next page**; it gave the first one again, without end.

## 4.4.0

### Added

- **`MongoPaging.find` (`mogobase/runtime`) pages a MongoDB collection**, so a paginated handler needs neither `mongo-cursor-pagination` nor an `isServer()` switch between it and the offline pager: one call, with mongo-cursor-pagination's params, answer and tokens (the cursors clients hold keep working). On a MongoDB collection it reads one page by an index: the rows after the cursor, sorted on the field then `_id`, the page and one row more. On an offline store it reads the store whole, as before. It reads its tokens with the app's own MongoDB driver, so it runs on driver 6 and 7 alike, where mongo-cursor-pagination 9.1.1 (bson 6) throws `BSONVersionError` under driver 7. Next to mongo-cursor-pagination: a `null` and a missing value page as one value, as MongoDB sorts them; a `v.decimal128()` field pages by value through `ctx.db`; `fields` is a MongoDB projection (`_id` kept unless `_id: 0`), with `sortCaseInsensitive` too; a token it cannot read is an error; a `limit` that is not a number gives 50 and a fraction is rounded down; `after`, `before`, `hint` and `collation` are not taken. Upgrading guide: "4.3.0 → 4.4.0", A1.

### Security

- **The MongoDB driver, for an app on `mongodb+srv://`: 7.8 or newer.** GHSA-qmhq-mh7j-xr7c (critical): a crafted DNS answer could send an app's database traffic to another host, and no 6.x release has the fix. mogobase does not install the driver, the app does (`mongodb`, a peer dependency, 6.0 or newer, unchanged). mogobase runs on driver 7, and its test suite now does (7.10). Driver 7 needs Node.js 20.19+ and MongoDB 4.4+. Upgrading guide: "4.3.0 → 4.4.0", D1.
- **`PaginationQueryArgs` no longer takes `sortCaseInsensitive` from a client.** It made `MongoPaging` (and mongo-cursor-pagination before it) sort every matching row in memory on each page and live re-run, a load any client could cause. A handler sets it, or extends the args for a small collection. Upgrading guide: "4.3.0 → 4.4.0", B2.
- GHSA-77w5-j825-v4qm (driver 6.11 to 6.21: a timed-out write's reply read by the next operation) concerns only an app that sets `timeoutMS`; mogobase never does.
- The development lockfile takes `ws` 8.23.0 (GHSA-37g9-w4hg-h9qr: mogobase answers pings itself, so its sockets were not exposed) and `cross-spawn` 7.1.2 (Windows command injection: mogobase starts no process through it). A fresh install of 4.3.0 already resolves both.

### Changed

- The README follows the usual layout of an open-source project and corrects what had gone out of date (install, requirements, sync, scaling, entry points, CLI). The repository has a LICENSE file (MIT, as before).
- The guides keep the sync policy outside `./mogobase/`: their examples put it there, where the browser's `handlers` loader imports it with the server-side auth it uses. `NEXT_MOGOBASE_URL` is described as the code reads it: a base URL, which a browser sees only where the bundler inlines it.
- The guides page with `MongoPaging` everywhere; the online-only example passed `db.model(name).collection`, which a driver collection does not have.
- **`MongoPaging` given a MongoDB collection** (on the server, which the guides did not advise) takes the new path: 1 to 300 rows a page (50 when `limit` is not a number; it took any number, and 1 when none was given), MongoDB's order (dates by time, not as text), EJSON tokens (one handed out before the upgrade reads differently), and an error for a token it cannot read. Upgrading guide: "4.3.0 → 4.4.0", B1.

## 4.3.0

### Added

- **Remote live queries: an app without a database shows another app's, live, in the name of the person at the browser.** The browsers speak the normal protocol to their own app's server, which passes each live query to the app that owns it. Guide: `mogobase://guide/remote`. Upgrading guide: "4.2.0 → 4.3.0".
  - **`authorize`**, an `attachMogobaseWebSocket` option, on the app with the database: `(token, req) => { id, headers, expiresAt, allow, run } | null`. Asked with the handshake's `Authorization: Bearer` token before the upgrade is accepted (`null` refuses with 401, a throw with 503). `headers` take the place of the handshake's for the DB resolver and every handler; `allow(name)` decides which queries may run, and a name it refuses reads as one that does not exist; `run(fn)` wraps every run of the socket, re-runs after a change included; at `expiresAt` the socket closes, and a run still going sends nothing. A new token on the open socket (`{ type: "authorize", token }`, answered `Authorized`) moves `expiresAt`, and every live query of the socket is read again under the new answer, loaded pages included. Sync is then denied unless a `syncPolicy` is given too. Without `authorize`, nothing changes.
  - **`mogobase/relay`**, on the app without one: `attachMogobaseRelay(server, path, { accept })`, which needs no MongoDB. One connection per browser socket per owner, never shared between two people; only live-query messages go to an owner, and nothing of the browser's headers or cookies; tokens are renewed before they end; an owner that is down or restarts shows no error (the relay reconnects on the jittered backoff and subscribes again), and one that refuses the person ends their live queries. Message size, live queries and unsent bytes are bounded per browser socket. Only the app's own pages may connect (`allowedOrigins`), and `accept` is asked again before every token: someone signed out gets no further one, and someone whose role changed one for what they are now.
  - The legacy `mogobase dev` transport (`ws.ts`) has neither.
- **`allowedOrigins`**, an `attachMogobaseWebSocket` option: whose pages may open the WebSocket, `"same-origin"` or a list. Unset, any site's may, as before. **Set it in an app signed in by cookie.**
- **`maxPayload`** (default 1 MiB; 16 MiB in an app with a `sync: true` model) and **`maxOwnStreams`** (default four fifths of `maxPoolSize`), `attachMogobaseWebSocket` options.
- `mogobase/server` exports `readJson` and `publicError`, for the copied route files, and the `Authorize` and `SocketCaller` types; `mogobase/server/sync` exports `pullableFilter`; `mogobase/runtime` exports `onLiveSessionChange`.
- `MOGOBASE_HOST`: the address `mogobase dev` listens on (default `127.0.0.1`).

### Changed defaults

For an app that sets nothing. The upgrading guide's "4.2.0 → 4.3.0" says how to find each in an app.

- **Sync without a `syncPolicy` is refused**: pull, push and the sync stream, through every door mogobase provides, with a warning once. Before, anyone who reached the server could read and write every `sync: true` model. To keep it open, say so: `syncPolicy: () => ({ allow: true })`.
- **`mogobase dev` listens on this machine only** (`127.0.0.1`), answers pages of localhost and of `NEXT_PUBLIC_HOST` (or `HOST`) only, and, while it listens on this machine only, requests naming this machine or that host only. `MOGOBASE_HOST=::` listens on every interface, as before. Its POSTs take JSON only, as the route templates do. Its sync policy is a `syncPolicy` exported from a file in `./mogobase/`.
- **A renewed `authorize` token reads what is on screen again** (`authorize` is new in this release: no 4.2 app is affected): each renewal runs every live query of the socket again under the new answer, as a change would, so a role lowered since shows at the next renewal. The relay renews between half and two thirds of what a token has left, at random.
- **A WebSocket message is at most 1 MiB** (16 MiB in an app with a `sync: true` model): `maxPayload`. Before, 100 MiB.
- **A client that does not read gets no more answers until it does**, and one with more than 256 requests unanswered is read no further.
- **A client's own page `limit` no longer lifts `maxRerunRows`.**
- **At most `maxOwnStreams` watches hold a change stream of their own** (four fifths of `maxPoolSize`, less the shared streams); the rest share their collection's. Before, no limit.
- **The route templates take JSON only**, at most 1 MiB (16 MiB for sync), in copies refreshed as the upgrading guide says.

### Security

Upgrade soon. The upgrading guide's "4.2.0 → 4.3.0" has what to change in an app, the files `mogobase install` copied into it above all.

- **One connection can no longer make the server hold without limit.** A client that does not read its answers gets no more until it does, its own requests included; a socket with more than 256 requests (or `maxPayload` bytes of them) unanswered is read no further; pings are answered one at a time; a message is at most `maxPayload` long, and so are a socket's live queries together; a socket's sync requests run four at a time; a client's page `limit` no longer lifts `maxRerunRows`; at most `maxOwnStreams` watches hold a change stream of their own.
- **A watch's regular expressions no longer run in the server's process.** They are left out of a live query's (or a sync stream's) filter on the shared stream: the rest of it still narrows. A list of ids in one is looked up, not walked, for every change.
- **The route templates take JSON only.** A POST without `Content-Type: application/json` is 415, one over 1 MiB (16 MiB for sync) 413; a GET from another site's page is 403, and its answer may not be cached. The `server.ts` template answers a request it cannot parse, and sets `allowedOrigins`. `mogobase dev` refuses pages of other origins.
- **Sync push.** A conflict shows the client only what a pull would (the policy's filter and `clientFields`); a write lands only on the row that was read and given to `transform`, and one that changed meanwhile is a conflict; `transform` sees a deletion, and a stored row's `createdAt`, as they will be stored, and a key that is a path (`"billing.plan"`) is dropped in a model without `clientFields`. A sync-subscribe takes the app's own models only. A server whose sync has no policy says so once in its log.
- **`buildFilters` applies every condition.** A second one on a field used to take the first one's place, and two keys in one member of `OR` were either of them.
- **`PaginationQueryArgs` no longer lets the client choose `paginatedField`**, whose value a cursor holds.
- **`filterClientFields`** took a document with a list called `results` for a page, and left its other fields in.
- **`DataLoaderGenerate` no longer caches**: a loader made once answered a row as it had first read it.
- A failure of MongoDB reaches a client as `The database is unavailable`, without its hosts; what a failed connection throws or logs no longer quotes the connection string.
- The bundled hooks take the last person's rows off the screen when `session` changes.

### Fixed

- **One malformed WebSocket frame stopped the server.** `attachMogobaseWebSocket` did not listen for a socket's errors, so a frame `ws` refuses (bad UTF-8, a reserved bit, more than 100 MiB), from any client, signed in or not, was an uncaught exception that took the process down. It now ends that client's socket alone.
- **An upgrade request to another path stopped the server too.** On an HTTP server with no `upgrade` listener of its own, `attachMogobaseWebSocket` adds one so that Node reports upgrades at all, and it left those of every other path unanswered: each stayed open for good, and one its client reset was an uncaught exception that took the process down. They are now answered 404 and closed; a server that does listen is not affected. `mogobase dev` had the second half of it: the reset of an upgrade to any path but its own, or an upgrade to no URL at all (`//`), ended the process.
- With two `attachMogobaseWebSocket` on one HTTP server, `stop()` on both left the first one's hook behind: an upgrade to its path was answered 503 instead of reaching the app's own `upgrade` listener.

Most apps on 4.2 run as before with no code change; a few behaviours are stricter ("Security" above). Upgrading guide: "4.2.0 → 4.3.0".

## 4.2.0

### Added

- **`<MogobaseProvider sharedSocket>`: one WebSocket per tab for the bundled live-query hooks (opt-in).** With it, `useQuery` and `usePaginatedQuery` subscribe each live query as a `sid` on the tab's one socket (the 4.0.0 protocol) instead of opening a socket each: browsers open sockets to a host one at a time, so a page's live queries queued their handshakes. The socket opens with the first live query and closes 5 s after the last. A tab's live queries then count together toward the server's `maxSubscriptionsPerSocket` (default 32); past it a live query waits and retries (at most every 4 s, at once when another of the tab's live queries frees a place), with a console warning, instead of failing. The other per-socket limits cover the tab too: `maxConcurrentRunsPerSocket` (4) runs at once, and the 1 MiB backpressure holds every live query's re-runs while one large frame drains. A tick's unsubscribes go out before its subscribes, and a live query unmounted and mounted again in one tick (React Strict Mode, a route change between screens sharing it) keeps its `sid` and is asked again on it. Without the prop, nothing changes: a socket per live query, as in 4.1. Upgrading guide: "4.1.0 → 4.2.0".
- **`<MogobaseProvider session={…}>`, or `setLiveSession(…)` from `mogobase/runtime`: who is signed in.** A socket keeps the cookies of its handshake, so a socket that outlives a logout and a login without a page load (the shared tab socket above, the sync engines' socket, a live query kept mounted) runs as the previous login. When the session changes from one known value to another, every mogobase socket (the hooks' and both sync engines') reconnects at once with the tab's current cookies, in every tab of the origin (`BroadcastChannel`). `undefined` means "not known" (a loading auth state) and is ignored; report `null` when signed out. A tab's own change always reconnects it; another tab's reconnects it unless it already heard that value. The first known value does not reconnect its own tab (unless another tab told it a different one) but is told to the others (a login that loaded the page). A development build warns once when `sharedSocket` is on with no `session` prop. Without the prop, nothing changes.
- `mogobase/runtime` exports `setLiveSession`, `openClientSocket` (the reconnect rules below, for an app's own client), `jitteredDelay` and the `ClientSocket` / `ClientSocketOptions` types.

### Changed

- **Steadier reconnects, one rule for every client socket** (`openClientSocket`). Each wait is random between half and all of 1 s doubling to 30 s, so tabs a deploy dropped together come back apart (before: the hooks doubled from 1 s with no jitter); the sync engines' waits stay within 3 s, as their fixed 3 s did. Failures are forgotten only once a socket stayed up 10 s (before: on open, so a server that accepted and dropped at once was retried every second). While the browser reports offline, only the longest wait (`navigator.onLine` can be wrong); a tab coming back online reconnects at once, and one coming back into view too (at most once a second). Nothing to change in an app; only a test that waits a fixed reconnect delay may need to wait for the outcome instead.

### Fixed

- An unsubscribed live query with no run going frees its place on the socket at once. It held it until a later microtask, and `ws` delivers the messages of one network chunk in one tick, so at `maxSubscriptionsPerSocket` a `query` sent with an `unsubscribe` (a client's route change) was refused. One whose handler or watch opens still run keeps its place until they end, at most 15 s, as before.
- A removed live query whose run hung stopped counting toward `maxSubscriptionsPerSocket` once a replacement of it stopped waiting for that run (`turnTimeoutMs`), while the run went on; it now counts until its last run ends (or 15 s). Since 4.0.0.
- The bundled hooks' `wsUrl()` read `process.env` with no guard: in a bundle with no `process` global (Vite without a shim) it threw, and live queries never connected. It falls back to the page's origin.

No breaking change: an app on 4.1 needs no change. Upgrading guide: "4.1.0 → 4.2.0".

## 4.1.0

### Added

- **`streamFields`**, an `attachMogobaseWebSocket` option: per model, the document fields its shared live-query change stream carries — `streamFields: { app_records: ["organizationId", "livemode", "tableId"] }`. MongoDB then sends each change of that model with the listed `fullDocument` fields and mogobase's own (`_id`, `createdAt`, `updatedAt`, `deletedAt`), the event's routing fields (`_id` — the resume token, unchanged — `operationType`, `documentKey`, `ns`, `clusterTime`) and the names of the fields an update changed (which `ignoreFields` reads), never the updated values. A collection whose rows hold big maps no watch filter reads no longer ships them, with every change, to every app server. Works in both hub modes (after the `$match` with `serverSideWatchFilters`). A model not listed is unchanged. The stage was run against MongoDB 6.0, 7.0 and 8.0.
  - A watch whose filter reads anything the projection drops (a field not listed, `updateDescription.*`) is not refused: it watches the model's unprojected shared stream, as without the option, with a warning once per model and path (`… filters on fullDocument.status, which streamFields.app_records does not keep … Add "status" to streamFields.app_records …`).
  - Sync streams are never projected; nor are watches on a change stream of their own.
  - If a projected stream fails three times in a row before it starts (an error MongoDB answered with, not a cluster failure or a transient one), the same stream is opened with and without the projection side by side. Only if the one with it fails while the one without starts is the projection given up (`MongoDB refuses the projected stream of …`): its live queries move to the model's unprojected stream and re-run, and new ones go unprojected wherever no projected stream of the model runs, rather than be left without updates.
  - What the option cannot use (not a plain object, a model's value not an array, an invalid field name, a model with no usable field) is warned about at attach and left out.

No breaking change. Upgrading guide: "4.0.1 → 4.1.0".

## 4.0.1

### Security

Dependency floors raised to their patched versions: `zod ^4.6.6` (GHSA-mrhx-c7xc-m3w5: memory exhaustion while validating handler args), `hono ^4.13.11`, `@hono/node-server ^1.19.15`, `@modelcontextprotocol/sdk ^1.32.0` (which brings fixed `express`, `body-parser`, `proxy-addr`, `qs`, `fast-uri` and `ip-address`), `ws ^8.21.0` and `tsx ^4.22.0` (esbuild 0.28). The lockfile takes the patched development tools too. `@hono/node-server` 1.x keeps GHSA-rmxm-3fg6-px4f (fixed only in 2.1.3, which `@hono/node-ws` does not accept yet): it is in `serveStatic`, which mogobase never calls.

### Changed

- **Zod 4.4+: an object key declared `v.any()` or `v.unknown()` is required.** A request leaving it out gets `Invalid args: <key>: Invalid input: expected nonoptional, received undefined`. Fix: `.optional()` on each key a caller may leave out. A fresh 4.0.0 install already resolved zod 4.4+. Upgrading guide: Z1.

### Fixed

- A paginated live query's first run gets a `paginationOpts` object (`{}` when the client sent none), as its re-runs and loads always did. A handler declaring `paginationOpts` refused the first run only.

## 4.0.0

A major release, centred on four things:

- many live subscriptions on one WebSocket;
- sync that works and reconnects with zero configuration;
- a bounded cost per write for live queries;
- a long list of correctness fixes.

**Upgrading:** read `mogobase://guide/upgrading` (`src/mcp/guides/upgrading.md`). For every change it gives:

- how to find it in an app (a search pattern);
- the fix;
- how to check it.

An app's AI agent can follow it step by step. The `upgrade-mogobase` MCP prompt starts that workflow. Requirements: MongoDB 4.2+. Do not re-run `npx mogobase install` to refresh templates: it overwrites customised files.

### Breaking changes, each with its one-line fix

Most apps need no change. IDs match the upgrading guide.

#### Sync

| ID | Change | Fix |
| --- | --- | --- |
| S1 | `streamChanges` / `sync-subscribe` are default-deny: a model not declared `sync: true` (or a time-series one) does not stream, and the policy is not asked for it. | `defineModel(name, schema, { sync: true })` |
| S2 | Sync streams watch the default database (the one pull/push use), not the request resolver's. | None; multi-tenant sync is not supported, so keep synced models in the default database. |
| S3 | A policy-filtered sync stream no longer forwards hard deletes to every tenant. | Delete through `ctx.db` (a soft delete on a sync model). |
| S4 | The policy `filter` narrows sync streams on both transports, `$expr` included. A filter using `$where`/`$text`/`$near` leaves its stream unnarrowed, with a warning. | Check each filter selects only the rows its user may see. |
| S4b | The deprecated `filterToWatchPipeline` prefixes fields inside `$or`/`$and`/`$nor`, and keeps a filter a stream cannot run (fails closed). | None. |
| S5 | A policy that throws or returns a non-object is a logged denial; over HTTP that is 403 (was 400 with the error text). | `return { allow: false }` on every path. |
| S6 | The sync route template asks the policy through `evaluateSyncPolicy` (a throw is a logged 403, not a 400 carrying its text). | In a route copied before 4.0.0: `await evaluateSyncPolicy(syncPolicy, op, model, request.headers)`. |
| S7 | A sync-subscribe (and `streamChanges`) whose policy threw or whose stream failed to open is retried (1 s → 30 s). | Refuse with `{ allow: false }`, not a throw. |
| S8 | Deleting an already soft-deleted row is a no-op (`deletedCount: 0`, `updatedAt` kept). | None. |
| S9 | `sync: true` + `timeseries` is refused even across two `defineModel` calls. | Remove one option. |
| S10 | A pull answer can be longer than `batchSize`: a group of rows sharing one `updatedAt` comes whole (a soft `deleteMany` larger than a batch lost its tail). Rows with a Date `updatedAt`, or none and a numeric `createdAt`, are pulled in order; rows with a string `updatedAt`, a Date/string `createdAt` and none, or no stamp come in a first pull only, warned (`<model> has rows sync cannot page`). | Own sync clients: keep pulling while `documents.length >= batchSize`. Stamp unpageable rows with `$$NOW`, in chunks (sync guide). |

#### Headers (compatible)

| ID | Change | Fix |
| --- | --- | --- |
| H1 | The resolver, sync policies and WebSocket handlers' `ctx.headers` get a `headerView`: a Fetch `Headers` copy carrying Node's plain lowercase keys too. It is a superset of both 3.x shapes. A header named like a member (`get`, `keys`) is read with `get(name)`. | Code that writes to the headers object now writes to a copy: pass values on explicitly. |

#### Writes through `ctx.db`

| ID | Change | Fix |
| --- | --- | --- |
| W1 | Replaces keep the row's `createdAt` / `deletedAt`. They run as an update pipeline (MongoDB 4.2+), so the change event is usually `update`. | Watch `operationType: { $in: ["update", "replace"] }`. |
| W2 | `insertOne` / `insertMany` write the stored `_id` and stamps back onto the object passed in. | Insert a copy (`{ ...doc }`) if the object must stay untouched. |
| W3 | Refined `dbValidation` schemas validate replaces and `$set`; `$set` used to throw. | Remove workarounds for that throw. |

#### Live queries

| ID | Change | Fix |
| --- | --- | --- |
| L1 | A paginated re-run re-reads at most `maxRerunRows` (1000). | `maxRerunRows: Infinity` |
| L2 | A burst of writes re-runs at least every `refetchMaxWaitMs` (1000 ms). | `refetchMaxWaitMs: Infinity` |
| L3 | A socket over `maxBufferedBytes` (1 MiB) gets no change re-runs until it drains. | `maxBufferedBytes: Infinity` |
| L4 | `stop()` closes client sockets with 1001. | Clients reconnect on 1001. |
| L5 | A bad numeric option falls back to its default, with a warning; limits are taken whole. | Pass numbers. |
| L6 | Watches the shared stream cannot run get a stream (and a pooled connection) of their own, logged once. One using `$where` / `$text` / `$near` watches its whole collection (it was left unwatched). | Rewrite hot filters with the supported operators, or raise `maxPoolSize`. |

#### Filters (hub matcher, offline WatermelonDB)

| ID | Change | Fix |
| --- | --- | --- |
| F1 | Filters match as MongoDB does: arrays, dotted paths through arrays, RegExp values, numbers across BSON types, type bracketing for ranges, `$gt: null` matches nothing, embedded documents in key order. | Fix filters that relied on loose JS comparison. |
| F2 | WatermelonDB compares and sorts `v.decimal128()` fields by value. | None. |
| F3 | An empty or non-array `$and` / `$or` / `$nor` throws. | Leave the operator out when its list is empty. |

#### Errors and registration

| ID | Change | Fix |
| --- | --- | --- |
| E1 | "Invalid args" lists every failing field with its path; the issues are on `error.issues`. | Match the `Invalid args: ` prefix or read `error.issues`. |
| E2 | A duplicate `internalQuery` / `internalMutation` name warns; the later one still wins. | Rename one. |
| E3 | A nameless `mutation` or unknown-type message gets its own refusal, not "Name is required". | None. |

### New

- **Many live subscriptions on one WebSocket.**
  - A request may carry a client-chosen `sid`, and each sid is its own subscription.
  - `unsubscribe { sid }` ends one, answered with `Unsubscribed`.
  - Every frame for a sid echoes it, and `ended: true` marks the frame that ends it.
  - Without `sid`, nothing changes.
  - Protocol: `mogobase://guide/protocol`.
- **`rid`**: sent on a request, it is echoed on that request's answer.
- **New `attachMogobaseWebSocket` options:**

  | Option | Default |
  | --- | --- |
  | `refetchMaxWaitMs` | 1000 |
  | `maxRerunRows` | 1000 |
  | `maxBufferedBytes` | 1 MiB |
  | `maxSubscriptionsPerSocket` | 32 |
  | `maxConcurrentRunsPerSocket` | 4 |
  | `turnTimeoutMs` | 5000 |
  | `serverSideWatchFilters` | false |

  Legacy dev server: `ws.setLiveQueryOptions(...)`, which takes the same names. Every option, with how to choose values: `mogobase://guide/configuration`.
- **`ctx.watch` options:** `ignoreFields` and `dbName`.
- **Indexes:**
  - the `stampIndexes` and `databases` model options;
  - `DB.setModelDatabases`, `DB.livesIn`, `DB.diffIndexes`, `DB.dropUndeclaredIndexes`, `DB.indexReport` and `DB.onIndexError`;
  - a spec that fails no longer blocks the rest;
  - builds that fail because the cluster is unavailable are retried from 15 s up to 4 min.
- **Exports:** `headerView` / `HeaderView`, `evaluateSyncPolicy`, `syncChangeMatch`, and the `InvalidArgsError` / `ArgsIssue` types.
- **`DataLoaderGenerate`** loads string ids.
- **Offline adapters** expose `decimalFields`, and the paging polyfill orders decimal fields by value.
- **MCP:** new guides `upgrading`, `configuration` and `protocol`, and a new prompt `upgrade-mogobase`.

### Fixed

- **Sync with zero configuration, proven by integration tests:**
  - RxDB and WatermelonDB clients that lose the socket reconnect, pull, and receive later changes;
  - a sync stream that dies reopens and makes clients pull;
  - no option needs to be set.
- **Live queries:**
  - watches are registered on every run, not only the first;
  - a dead or failed watch reopens itself on a backoff;
  - a subscription catches up after it opens a new watch;
  - a watch counts as open only once its stream runs on the server;
  - loads answer with their own rid;
  - paginated re-runs past 300 rows read in pages and keep the window's start and sort;
  - a filter the hub cannot run gets a stream of its own instead of throwing.
- **Sync pull (wrong in 3.x too):**
  - a soft `deleteMany` larger than a batch no longer loses its tail, since a batch never ends inside a group of rows sharing one `updatedAt`;
  - rows with a Date `updatedAt` (an import's, or `new Date()`) are pulled after the first pull too;
  - rows with no `updatedAt` are pulled in order, by `createdAt`, so they no longer make a batch skip older rows;
  - a full batch of rows with no timestamp no longer makes a client pull the same rows forever;
  - each read is an index range sorted on one field;
  - a client's `batchSize` is made a whole number.
- **Sync streams:**
  - a policy filter using `$jsonSchema` works;
  - one using `$where`, `$text` or `$near` watches the whole collection instead of retrying a stream that cannot start;
  - a refused model is logged once, not once per message.
- **Shared streams:** they reconnect with backoff after an error or an unrequested close, resync every subscriber, and resolve a subscribe only once the stream runs.
- **autoStamp:**
  - `findOneAndReplace` is stamped;
  - wrapping twice is a no-op;
  - bulkWrite's soft deletes keep `collation` / `hint`;
  - refined schemas validate.
- **DB:**
  - one client per URI;
  - `disconnect()` waits for a `connect()` in flight and cancels retries;
  - models are built from their merged definition;
  - a model first used where it did not live yet is built once it does.
- **Handlers:** a nested `ctx.runQuery` registers its watches on the caller's run, in the database it ran against.
- **Client:**
  - the provider defines each model once, from its merged definition;
  - RxDB keeps the adapter it built.

### Known limits

- A sync pull never ends inside a group of rows sharing one `updatedAt`, so a soft `deleteMany` of N rows is one pull answer of N tombstones. Bounding it needs a compound checkpoint, which is a protocol change. Delete very large sets in chunks.
- A client that pulls while a long bulk write is still being applied gets the rows written so far and never the rest; 3.x behaves the same. Holding checkpoints back a few seconds would close this, at a cost to every pull. Delete in chunks.
- Rows a pull cannot page (a string `updatedAt`, no `updatedAt` with a Date or string `createdAt`, or no timestamp) come in a client's first pull only, as in 3.x. The server warns; stamp them with `$$NOW`.
- On a WebSocket, each live-query run gets its own copy of the headers, so a cache keyed by the headers object misses; key it by the session value.
- RxDB compares `v.decimal128()` strings as text in filters; WatermelonDB compares them by value.
- bulkWrite's soft deletes count in `modifiedCount`, not `deletedCount`.
- Offline, a `v.decimal128()` field inside an embedded document that is compared as a whole compares as text.
- Each watch the shared stream cannot run holds a change stream and a pooled connection per subscription.
- Index specs declared in several files add up, as 3.x built every definition. Removing a spec from one file keeps it while another declares it. Pairs MongoDB refuses are reported by `DB.onIndexError`; only one name on two keys is warned at registration.
- `defineModel` before `connect()` builds indexes twice; this is harmless.
