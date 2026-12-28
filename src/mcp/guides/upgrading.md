# Upgrading mogobase

What changes in each release, and how to find and fix (or adopt) each change in an app: every breaking change of
a major, and the optional steps of a minor. Written to be followed step by step by the app's AI agent.

## 4.4.1 → 4.5.0: decimals in plain digits; `.env.local` over `.env`; sync keeps decimals and dates; native apps (trial)

`npm i mogobase@^4.5.0`. No API is removed or renamed, and no file that `mogobase install` copied has to change but, where B2 applies, `server.ts`. An app that comes from 4.4.0 also takes the 4.4.1 section below.

Find the app's rows, and do only those:

| The app | Checks |
|---|---|
| is online only (no `sync`, no `clientDB`) | B1, B2 |
| has a `v.decimal128()` field | B1 |
| has a variable in both `.env` and `.env.local` | B2 |
| syncs a model with a `v.decimal128()` or a `v.date()` | **B3: servers first, then a repair of stored rows** |
| gives a `conflictResolver` | B5 on WatermelonDB, B6 on RxDB |
| has a sync client of its own (not mogobase's) | B4, B7 (optional) |
| is to have a Swift or Kotlin app | A1 (optional) |

**A1. Native apps over PowerSync (optional, a trial).** `mogobase generate` writes a typed Swift or Kotlin client from the models, and `mogobase/server/powersync` stores what the apps write: `mogobase://guide/native`. Nothing of it runs in an app that does not use it, and no dependency is added.

**B1. A decimal is read back without an exponent.** MongoDB writes some as `0E-8` or `1E+3`; handlers now read `0.00000000` and `1000` (an exponent past 40 either way stays). The number is the same, and so is what is stored.
- Find: `rg -n 'decimal128' --glob '!node_modules'`, then code that compares, caches or keys by such a field's text.
- Fix: compare by value, or by the plain text.
- Verify: a stored zero or a round thousand shows as before, or better.

**B2. `.env.local` wins over `.env`, as in Next.js.** `mogobase dev` and the installed `server.ts` gave a variable set in both the value of `.env`, so a local `MONGO_URI` could be ignored and the shared database written to. The host's own environment still wins over both.
- Find: the variables that stand in both files, on each machine that runs the app, and `rg -n 'loadDotenv' server.ts`.
- Fix: `mogobase dev` needs none. In the app's own `server.ts`, which an upgrade does not touch, put `.env.local` first: `loadDotenv({ path: [path.join(cwd, ".env.local"), path.join(cwd, ".env")] })`. Where `.env`'s value was the wanted one, take the variable out of `.env.local`.
- Verify: the app connects to the database that `.env.local` names.

**B3. Sync stores a `v.decimal128()` as a Decimal128 and a `v.date()` as a Date.** Until now a web client's push stored a decimal as text or as `{ "$numberDecimal": "12.5" }`, and a date as text. Rows stored so stay so until repaired, and new ones no longer match a query written for text. The policy's `transform` now sees a `Date` and a decimal's text, in the row and in `existing`.
- Find: each `defineModel` with `sync: true` whose schema has `v.date()` or `v.decimal128()`, then for each such field `db.orders.countDocuments({ price: { $type: ["string", "object"] } })` and `db.orders.countDocuments({ due: { $type: "string" } })`; code and transforms that take such a date for text (`.slice(0, 10)`, a comparison with a string, a transform that parses it).
- Leave out a decimal that mogobase cannot see and keeps as text: behind `.refine()`, `.describe()` or another check put on the `v.decimal128()` itself, or in a union, a record, a tuple, a `v.lazy()`, an intersection or a transform (`.optional()`, `.nullable()`, `.default()` and `.readonly()` are fine). Repaired, it would reach clients as an object, or be stored as text again by their next push. Change its schema first: `v.decimal128()`, or `v.decimal128().nullable()` for a union with null, with the check in the handler and the `transform`.
- A date in a union goes back to text with the next push: write `v.date().nullable()` first.
- Fix: upgrade the servers first, then repair the rows, with a new stamp so that clients pull them (MongoDB 5.0+; in chunks by `_id` on a large collection). A value that is no decimal or date (`"NaN"`, or a number of more than 34 digits, which MongoDB would round, too) stays as it is. **A field inside a list needs `inList`**: given the path `$lines.cost` itself, the update would write the whole list of costs into every item.

```js
const stamp = { updatedAt: { $toLong: "$$NOW" } }
const toDecimal = (field) => ({ $let: { vars: { text: { $convert: { input: { $cond: [{ $eq: [{ $type: field }, "object"] }, { $getField: { field: { $literal: "$numberDecimal" }, input: field } }, field] }, to: "string", onError: "", onNull: "" } } }, in: { $cond: [{ $and: [{ $regexMatch: { input: "$$text", regex: "^-?[0.]*+([0-9][.]?){0,34}+(E.*)?$" } }, { $regexMatch: { input: "$$text", regex: "^-?[0-9]++([.][0-9]++)?(E[+-]?[0-9]+)?$" } }] }, { $convert: { input: "$$text", to: "decimal", onError: field } }, field] } } })
const toDate = (field) => ({ $convert: { input: field, to: "date", onError: field, onNull: field } })
const inList = (list, name, to) => ({ $map: { input: list, as: "item", in: { $cond: [{ $in: [{ $type: `$$item.${name}` }, ["string", "object"]] }, { $mergeObjects: ["$$item", { [name]: to(`$$item.${name}`) }] }, "$$item"] } } })

db.orders.updateMany({ price: { $type: ["string", "object"] } }, [{ $set: { price: toDecimal("$price"), ...stamp } }])
db.orders.updateMany({ due: { $type: "string" } }, [{ $set: { due: toDate("$due"), ...stamp } }])
// prices: v.array(v.decimal128())
db.orders.updateMany({ prices: { $elemMatch: { $type: ["string", "object"] } } }, [{ $set: { prices: { $map: { input: "$prices", as: "item", in: toDecimal("$$item") } }, ...stamp } }])
// lines: v.array(v.object({ cost: v.decimal128() })); a list within a list needs a $map of its own around this
db.orders.updateMany({ lines: { $elemMatch: { cost: { $type: ["string", "object"] } } } }, [{ $set: { lines: inList("$lines", "cost", toDecimal), ...stamp } }])
```

  Run it when the clients have pushed what they hold: the new stamp makes a repaired row newer than an edit of it that a device has not sent yet, and without a `conflictResolver` that edit is lost.

  Browsers keep a decimal they pulled before as an object until its row is pulled again. If there are many, change the provider's `dbName` once the clients have pushed what they hold: a new store pulls everything. Dates that an RxDB store saved as `{}` cannot be brought back.
- Verify: the counts are 0, but for values that are no decimal or date; a row edited in the browser keeps its decimal and its date in MongoDB.

**B4. A pull's last answer has a checkpoint up to 5 s back, and the next one brings those seconds' rows again.** The bundled clients need nothing.
- Find: `rg -n 'sync-pull|SyncPullResult|action=pull' --glob '!node_modules'`, in a client of the app's own.
- Fix: it stops at an answer that is not full (`documents.length < batchSize`), not at an empty one only, asks for at most 1000 rows, takes a row it has once more without undoing an edit made since, and goes back to the first `heldCheckpoint` of its full answers once it has stopped (sync guide).
- Verify: after a write the client pulls, and comes to rest.

**B5. On WatermelonDB, `conflictResolver` gets rows, and is asked about conflicts alone.** It got WatermelonDB's raw records (`{ id, data, … }`, the row as JSON text in `data`), and for every pulled row the device had; returning `remote`, as the guide said to, made the device send each such row back without end.
- Find: `rg -n 'conflictResolver' --glob '!node_modules'`, in an app on `mogobase/client-db/watermelon`.
- Fix: read and return rows as handlers see them (`{ _id, …, updatedAt }`), without `JSON.parse(local.data)`.
- Verify: a change on the server reaches the device, and the device sends no `sync-push` for it.

**B6. On RxDB, what a `conflictResolver` returns now counts.** A merged row, or `local`, is stored and sent; before, the device and the server both kept the server's row.
- Find: `rg -n 'conflictResolver' --glob '!node_modules'`, in an app on `mogobase/client-db`.
- Fix: check that it returns the row you want kept: one that returned `local` now overwrites the server's newer row.
- Verify: change one row on a device that is offline and on the server, reconnect: both have what the resolver returned.

**B7. For a sync client of the app's own (optional): a push's answer has `stored`.** It names the rows the server wrote, with the `updatedAt` it gave each. Without it, an edit made before the row is pulled back is judged by the device's older stamp, and lost.
- Find: `rg -n 'sync-push|action=push' --glob '!node_modules'`.
- Fix: send the next edit of such a row with that `updatedAt` in `assumedMasterState`; see "An edit made right after another" in the sync guide.
- Verify: change one row twice within a second: the server has the second.

## 4.4.0 → 4.4.1: a security fix, nothing to change

`npm i mogobase@^4.4.1`, soon if clients can call a paginated query or write a `v.decimal128()` field: a request of very long decimals blocked the server for seconds. So did one nested thousands of levels deep, which any client of a live query or of sync can send.

- What changed: a page cursor holding a decimal of over 50 characters is refused (mogobase makes none); a socket message, a request body or a cursor nested more than 200 levels is refused (MongoDB stores at most 180); a list of lists is no longer taken for the value within it (`[["1.5"]]` for a `v.decimal128()` field, a `_contains` filter, or a sync push's `updatedAt`), but refused or passed over; and writing a `v.decimal128()` text of over 200 characters, leading zeros not counted, throws `Not a decimal`. MongoDB keeps 34 digits, so such a text was nearly always refused already.
- An `app/api/handlers/route.ts` or `app/api/sync/route.ts` that reads its body with `request.json()` (copied before `readJson`) has no such limit: use `const { body, refused } = await readJson(request)` and `if (refused) return refused`, from `mogobase/server`, as today's templates do. In the sync route give it the length a push may have, `readJson(request, 16 * 1024 * 1024)`: without one it takes 1 MiB.
- Verify: `npm ls mogobase` says 4.4.1, and a paginated list still loads its second page.

## 4.3.0 → 4.4.0: MongoPaging pages a MongoDB collection; the MongoDB driver

`npm i mogobase@^4.4.0`. One optional step (A1), a security step for an app on `mongodb+srv://` (D1), and two checks: B1 for a handler that already gave `mogobase/runtime`'s `MongoPaging` a MongoDB collection, B2 for a list sorted case-insensitively at the client's request. mogobase does not install the MongoDB driver: the app does (`mongodb`, a peer dependency, 6.0 or newer), so the driver's security fixes are the app's to take. GHSA-77w5-j825-v4qm (driver 6.11 to 6.21) concerns only an app that sets `timeoutMS`; mogobase never does.

**D1. An app connecting with `mongodb+srv://` should run driver 7.8 or newer** (GHSA-qmhq-mh7j-xr7c, critical: a crafted DNS answer could send the database traffic to another host; no 6.x release has the fix). An app whose connection string is `mongodb://` with its hosts listed is not affected.
- Find: `rg -n --hidden 'mongodb\+srv://' --glob '!node_modules' .`, and the `MONGO_URI` of every deployment (set in the host's settings, not in the repository); `npm ls mongodb` for the driver's version.
- Fix: `npm i mongodb@^7.8.0`. Driver 7 needs Node.js 20.19 or newer and MongoDB 4.4 or newer. Then A1, if the app uses `mongo-cursor-pagination`: under driver 7 it throws `BSONVersionError`.
- Verify: `npm ls mongodb` shows one 7.8+; the app starts and connects; a live query updates after a write.

**A1. Page with mogobase's `MongoPaging` instead of `mongo-cursor-pagination`** (optional; needed for driver 7, under which mongo-cursor-pagination 9.1.1, built on bson 6, throws `BSONVersionError: Unsupported BSON version, bson types must be from bson 6.x.x` on a page whose cursor holds an `ObjectId`). `MongoPaging.find` from `mogobase/runtime` takes its params, gives its answer and reads its tokens, so the cursors clients hold keep working. It reads a MongoDB collection one page at a time by an index, and an offline store whole, so the `isServer()` switch of an isomorphic handler goes too.
- Find: `rg -n 'mongo-cursor-pagination|MongoPagingPolyfill' --glob '!node_modules'`.
- Fix: in each handler, `import { MongoPaging } from "mogobase/runtime"` and call `MongoPaging.find(db.model(name), { ...paginationOpts, query, paginatedField })`, without `as any` or an `isServer() ? … : …` switch; then `npm uninstall mongo-cursor-pagination` once nothing imports it. A list paged by a field other than `_id` needs an index `{ <field>: 1, _id: 1 }` (in the model's `indexSpecs`) to read one page, not sort every row. Check each handler against what differs:
  - `fields` is a MongoDB projection: a row keeps `_id` unless `_id: 0` (mongo-cursor-pagination left it out unless `_id: 1`), and `fields` applies with `sortCaseInsensitive` too, where mongo-cursor-pagination ignored it;
  - `after`, `before`, `hint` and `collation` are not taken: keep mongo-cursor-pagination for a handler that needs one, with bson 7 under driver 7 (npm: `"overrides": { "mongo-cursor-pagination": { "bson": "^7.3.4" } }`; yarn `resolutions`, pnpm `pnpm.overrides`);
  - a `null` and a missing value are one value, the lowest, as MongoDB sorts them;
  - `limit` is 1 to 300, as before; 50 when it is not a number, and a fraction is rounded down;
  - a token it cannot read throws `[mogobase] MongoPaging.find: unreadable cursor`, so a garbled `next` fails the query instead of answering a wrong page;
  - `next` and `previous` are `null` on an empty page (they were left out).
- Verify: each paginated list loads, goes to its next page and back, and updates live after a write; if mongo-cursor-pagination stays, `npm ls bson` shows one version.

**B1. `MongoPaging` from `mogobase/runtime`, given a MongoDB collection, now reads it a page at a time.** Before 4.4.0 it read every matching row and paged them in JS (the guides sent the server to mongo-cursor-pagination instead). A handler that gave it one on the server now:
  - gets 1 to 300 rows a page, 50 when `limit` is not a number (it took any number, and 1 when none was given);
  - pages in MongoDB's order: a date by time (it compared dates as text), mixed types in MongoDB's type order;
  - hands out EJSON tokens: one handed out before the upgrade reads differently, an ObjectId `_id` as a string that matches no row (an empty page). mogobase's hooks keep no token across a server restart (the server holds a live window's cursors, and a reconnect starts from the first page); an app's own client that stores `next` does;
  - throws on a token it cannot read (it answered the first page), and applies `fields` as MongoDB does, dotted paths included.
- Find: `rg -n 'MongoPaging' --glob '!node_modules'`, then each call that passes `db.model(...)` and runs on the server: one with no `isServer()` switch, or the server side of one.
- Fix: usually none. A handler that asked for more than 300 rows a page gets pages of 300 with `hasNext`. An app's own client that keeps tokens across a deploy starts its list again from the first page when a load fails.
- Verify: each such list loads, goes to its next page and back, and updates live after a write.

**B2. `PaginationQueryArgs` no longer takes `sortCaseInsensitive` from the client.** It makes `MongoPaging` (and mongo-cursor-pagination) sort every matching row in memory, on each page and each live re-run, so any client could load the database with it. A client that still sends it has it dropped, and its list sorts by case.
- Find: `rg -n 'sortCaseInsensitive' --glob '!node_modules'`: a screen passing it to `usePaginatedQuery`, or a handler reading it from its args.
- Fix: set it in the handler, after the client's options: `{ ...paginationOpts, query, paginatedField: "name", sortCaseInsensitive: true }`. For a screen that lets the user choose, on a collection small enough to sort whole for every page: `PaginationQueryArgs.extend({ sortCaseInsensitive: v.boolean().optional() })`.
- Verify: the list sorts as before, and pages forward and back.

## 4.2.0 → 4.3.0: a security release

**Upgrade soon**: `npm i mogobase@^4.3.0`. Most apps run as before with no code change. Two things need you: the files `mogobase install` copied into the app, which an upgrade does not touch (**C1 to C3, for every app**), and a few behaviours that became stricter (**B1 to B9: run each search; no match means it does not concern the app**).

Defaults that changed, for an app that sets nothing: sync without a `syncPolicy` is refused (B5); a WebSocket message is at most 1 MiB, 16 MiB in an app that syncs (B6); a client that does not read gets no more answers until it does, and one with more than 256 requests unanswered is read no further (B6); a client's page `limit` no longer lifts `maxRerunRows`; at most `maxOwnStreams` watches hold a change stream of their own (four fifths of the pool, less the shared streams; the rest share their collection's); `mogobase dev` listens on this machine only and answers pages of localhost and `NEXT_PUBLIC_HOST` only (B8); a renewed `authorize` token reads what is on screen again (B9); the refreshed route templates take JSON only, at most 1 MiB (16 MiB for sync) (C2).

### To change in every app

**C1. Say whose pages may open the WebSocket.** A browser sends its cookies with a WebSocket from any site's page.
- Find: `rg -n 'attachMogobaseWebSocket\(' --glob '!node_modules'`.
- Fix: add `allowedOrigins: "same-origin"` to its options; behind a proxy that changes the `Host` header, or for pages of another origin, the list: `allowedOrigins: ["https://app.example.com"]`. An app that already checks `req.headers.origin` before the upgrade, or has no logins, needs none. An attach with `authorize` needs none either (a browser cannot send its token).
- Verify: the app's live screens still connect, locally and behind the production proxy; `curl -s -o /dev/null -w '%{http_code}' --max-time 5 --http1.1 -H 'Origin: https://elsewhere.example' -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: AAAAAAAAAAAAAAAAAAAAAA==' <app>/ws` prints 400, not 101.

**C2. Refresh the copied route and server files**, carrying over the app's own edits (do not run `npx mogobase install`: it overwrites them).
- Find: `rg -ln 'runMutation|pushChanges' --glob '**/route.ts' --glob '!node_modules'`; the app's `server.ts`.
- Fix, against `node_modules/mogobase/src/client/`:
  - `app/api/handlers/route.ts`: read a POST with `const { body, refused } = await readJson(request); if (refused) return refused` (from `mogobase/server`), which takes `Content-Type: application/json` only, at most 1 MiB; in GET, the `sec-fetch-site` check and the `Cache-Control: private, no-store` answer. Errors as `` `${publicError(error)}` ``.
  - `app/api/sync/route.ts`, in an app that syncs: the same `readJson`, and `pullFilter: () => pullableFilter(syncPolicy, body.model, request.headers)` in the `pushChanges` call (from `mogobase/server/sync`).
  - `server.ts`: the `try` / `catch` around parsing the URL and Next's handler.
- Verify: a mutation from the app works; `curl -X POST <app>/api/handlers -d '{"name":"x"}'` (no JSON type) answers 415. A server or script of yours that posts to the route must send `Content-Type: application/json`; the bundled hooks do.

**C3. Refresh copied hooks**: `useQuery.ts` and `usePaginatedQuery.ts` now take the last person's rows off the screen when `session` changes. As in "4.1.0 → 4.2.0", A1. Not needed with `mogobase/hooks`.

### Stricter, so check

**B1. `PaginationQueryArgs` no longer takes `paginatedField` from the client.** A cursor holds that field's value.
- Find: `rg -n 'paginatedField' --glob '!node_modules'` where a handler reads it from its args.
- Fix: `PaginationQueryArgs.extend({ paginatedField: v.enum(["createdAt", "name"]).optional() })`, listing fields the client may see.

**B2. Handlers that spread the client's page options over their own.** Nothing changed in mogobase, but the guides used to show it the wrong way round.
- Find: `rg -n '\.\.\.\(?(args\.)?paginationOpts|paginationOpts: v\.any' mogobase/`.
- Fix: the client's options first, the handler's keys after them (`{ ...paginationOpts, query, paginatedField: "_id" }`), declared with `PaginationQueryArgs`, not `v.any()`.

**B3. `buildFilters` applies every condition.** Two conditions on one field used to replace each other, and two keys in one member of `OR` were either of them: `OR: [{ name_contains: q, email_contains: q }]` now asks for both.
- Find: `rg -n 'buildFilters\(' --glob '!node_modules'`, then each `OR` given to it, the client's too.
- Fix: one key per member for "either": `OR: [{ name_contains: q }, { email_contains: q }]`. Put conditions that decide access outside: `{ $and: [buildFilters(args.filter), { organizationId }] }`.
  A value that is `undefined` beside another condition on its field (`{ status: undefined, status_in: ["open"] }`) is a condition too, and matches no row with a status: leave the key out.
- Verify: each such list still shows its rows.

**B4. Sync push.** A conflict's row is shown only if the client may pull it; a row changed while its push was being checked is a conflict; a `transform` sees a stored row's own `createdAt`, and a deletion as `_deleted: true` and `deletedAt` both; without `clientFields`, a key that is a path (`"billing.plan"`) is dropped. A policy whose pull filter a row can leave (`archived: false`) no longer sends that row back to a client that edits its stale copy: the edit is dropped, as before, and the copy stays as it is there.
- Find: `rg -n 'transform' --glob '!node_modules' mogobase/`, in a sync policy.
- Fix: a transform that sets `deletedAt` to keep a row alive must throw instead.

**B5. Sync without a `syncPolicy` is refused.** Pull and push answer `Forbidden` and a `sync-subscribe` streams nothing, for every model, through every door mogobase provides (`attachMogobaseWebSocket`, `mogobase dev`, the sync route template); the log says so once (`there is no syncPolicy: sync is refused`). Before, anyone who reached the server could read and write every `sync: true` model.
- Find: `rg -n 'sync: true' --glob '!node_modules'`; if it matches, `rg -n 'syncPolicy' --glob '!node_modules'` for the policy given to `attachMogobaseWebSocket` and the sync route; under `mogobase dev`, a file in `./mogobase/` exporting `syncPolicy` (the sync guide re-exports it from `server/syncPolicy.ts`), which it now uses for its `/api/sync` and `/ws`.
- Fix: give a policy (sync guide). To keep sync open to anyone who reaches the server, as before, say so: `syncPolicy: () => ({ allow: true })`.
- Verify: a client syncs, and the log has no `there is no syncPolicy` line.

**B6. Sizes.** A WebSocket message over 1 MiB (16 MiB in an app that syncs) closes its socket with 1009: `maxPayload` (an option now: an app that sets `wss.options.maxPayload` moves it there). One socket's live queries may be 1 MiB (or `maxPayload`) together. A client that does not read its answers gets no more until it does. One with more than 256 requests (or `maxPayload` of them) unanswered is read no further until they are, and is closed by the heartbeat (1006) if they still are a minute later (within two of its intervals more): a client connects again, but give upstream calls in handlers a timeout.

**B7. `DataLoaderGenerate` batches and no longer caches.** An app that called `.prime()` or `.clear()` on it can drop the calls.

**B8. `mogobase dev` listens on this machine only (`127.0.0.1`), answers pages of localhost and of `NEXT_PUBLIC_HOST` (or `HOST`) only, and, while it listens on this machine only, requests naming `localhost`, `127.0.0.1`, `[::1]`, a `*.localhost` name or the host of `NEXT_PUBLIC_HOST` only.** Before, it listened on every network interface.
- Find: a `mogobase dev` reached from another device, a phone or a container (`MOGOBASE_URL` naming another host than `localhost`).
- Fix: `MOGOBASE_HOST=::` (every interface, as before; `0.0.0.0`: every IPv4 one) or the one address it should listen on; pages of another origin: `NEXT_PUBLIC_HOST` set to theirs. A refused host is logged once (`[mogobase dev] refused a request for host`).
- Its POSTs take `Content-Type: application/json` only, at most 1 MiB (16 MiB for `/api/sync`), as the route templates do (C2): a script of yours that posts to it must send that type; the bundled hooks do.

**B9. A renewed `authorize` token reads what is on screen again.** Only in an app that sets `authorize`, which is new in 4.3.0 (A1): no 4.2 app is affected. Each token a socket renews to runs every live query of the socket again under the new answer, its loaded pages included, as a change would (renewals within `refetchDebounceMs` of each other run each once), and a re-run under way as the previous caller sends nothing: a role lowered since shows at the next renewal. It costs one run of each live query per renewal; the relay renews between half and two thirds of what a token has left, and again nearer its end when `token()` answers the same token.

Also: a watch's regular expressions are ignored (it re-runs more often; with nothing else in its filter, on every write to its collection); at most `maxOwnStreams` watches hold a change stream of their own; a failure of MongoDB reads `The database is unavailable` to a client, and one to connect is a plain `Error` with the driver's `name`, `code` and `codeName` (check those, not `instanceof` or `.reason`).

### New and optional

**A1. Remote live queries** (remote guide): an app without a database shows another app's live queries, in the name of the person at the browser. Not for an app that only reads its own database.
- Find: a server that polls another mogobase app to keep its screens fresh, `rg -n 'setInterval|setTimeout' --glob '!node_modules' -g '*server*' -g '**/server/**'`; a `/ws` endpoint the app wrote itself, `rg -n 'new WebSocketServer|handleUpgrade' --glob '!node_modules'`.
- Fix: in the app that owns the data, a second `attachMogobaseWebSocket(server, "/ws-remote", { authorize })`; in the app that shows it, `attachMogobaseRelay(server, "/ws", { accept })` from `mogobase/relay` in place of the polling. Upgrade the owner first: a 4.2 owner has no `authorize`, ignores the token and answers anyone who reaches it. The browsers' code does not change.
- Verify: the remote guide's checklist. The owner's log shows no request every few seconds any more.

## 4.1.0 → 4.2.0: nothing to change

No breaking change: `npm i mogobase@^4.2.0`, and an app on 4.1 runs as before — the bundled hooks keep a socket per live query unless the provider asks for one per tab. What changes without any option: every mogobase client socket (the hooks' and both sync engines') reconnects on a jittered backoff (0.5–1 s, up to 15–30 s for live queries; the sync engines within 3 s, as their fixed 3 s) and at once when the tab comes back online or into view; a test that waits a fixed reconnect delay should wait for the outcome instead. The server fixes two counts of `maxSubscriptionsPerSocket` (changelog "Fixed").

New and optional, to adopt in this order:

**A1. One socket per tab** (`<MogobaseProvider sharedSocket>`). Browsers open sockets to a host one at a time, so a page with many live queries queued their handshakes.
- Find: the provider mount, `rg -n '<MogobaseProvider' --glob '!node_modules'`; the hooks the app uses — copied ones (`rg -ln 'openResilientWs' --glob '!node_modules'` finds 4.1 copies, which keep a socket per live query whatever the prop) or `mogobase/hooks` (`rg -n 'from "mogobase/hooks"' --glob '!node_modules'`). An app with a live-query client of its own (its own `wsConnect.ts` sending `sid`s) does not need this.
- Fix: refresh copied hooks — copy `wsConnect.ts`, `useQuery.ts` and `usePaginatedQuery.ts` from `node_modules/mogobase/src/client/hooks/` over the app's, changing `from "../provider"` to `from "mogobase/provider"` and `from "../../runtime"` to `from "mogobase/runtime"` and carrying over the app's own edits (do not run `npx mogobase install`: it overwrites `server.ts` and the routes too). Use one copy of the hooks in an app: copied ones and `mogobase/hooks` would each open a tab socket. Then pass `sharedSocket` with `session` (A2), and set the server's caps (A3).
- Verify: on a screen with several live queries, the network tab shows one `/ws` socket, and the screen still updates after a write.

**A2. Tell the provider who is signed in** (`session`). A socket keeps the cookies of its handshake; the tab socket outlives screens, so after a logout and a login in one tab without a page load, new live queries would run on the previous login's socket. With `session`, a change reconnects every mogobase socket (live queries and sync) in every tab of the origin — worth passing even without `sharedSocket`, for the sync socket and live queries kept mounted across a login.
- Find: the auth state the app reads (`useSession`, `useAuth`, `useUser`, …); its login and logout code, `rg -n -i 'signOut|logout|signIn\(|login\(' --glob '!node_modules'`.
- Fix: `<MogobaseProvider … session={loading ? undefined : (user?.id ?? null)}>` (`undefined` only while the auth state loads, `null` signed out: `session={user?.id}` reports a logout as `undefined`, which is ignored, and `user?.id ?? null` without the loading check reports `null` on every page load, reconnecting the other tabs); `session={null}` in an app without logins. Where a login or logout runs outside React and changes pages without a full load, call `setLiveSession(newIdOrNull)` from `mogobase/runtime` right after it.
- Sync apps: a session change reconnects the sync socket, but the local store and its checkpoints stay the previous user's (as in 4.1). Key `dbName` on the user (`` dbName={`app-${userId}`} ``) and do a full page load on login and logout: `clientDB.connect()` keeps the database it first opened for the page's lifetime.
- Verify: with `sharedSocket`, no `[mogobase] With sharedSocket, … pass <MogobaseProvider session=` warning in a development build's console; log in as A, open a live screen, log out, log in as B in the same tab: the network tab shows `/ws` reconnecting at each change, and B's screens show B's rows.

**A3. With `sharedSocket`, a tab's live queries count together toward `maxSubscriptionsPerSocket`** (default 32). Past it a live query waits, with a console warning once per wait (`Too many subscriptions on this socket …: <name> waits for a place …`), and gets in when another unmounts. A live query unmounted while its handler or its watches still run keeps its place for up to 15 s, so a route change away from a slow screen briefly counts both screens. The other per-socket limits cover the tab too: `maxConcurrentRunsPerSocket` (4) runs at once, and the `maxBufferedBytes` (1 MiB) backpressure holds every live query's re-runs while one large frame drains.
- Find: the screen that mounts the most `useQuery(` / `usePaginatedQuery(` at once (its components and layouts); `rg -n 'maxSubscriptionsPerSocket|maxConcurrentRunsPerSocket' server.ts` for values already set.
- Fix: if it can pass the cap, raise it in `server.ts`: `attachMogobaseWebSocket(server, "/ws", { …, maxSubscriptionsPerSocket: 64 })`, above the most live queries a tab shows, with margin for a route change between two busy screens; for a dashboard of many cheap queries, `maxConcurrentRunsPerSocket` 4–8. Upgrade the server with the client: the tab socket relies on 4.2.0's server freeing an unsubscribed idle place at once.
- Verify: no `Too many subscriptions on this socket` warning on the busiest screens.

New in `mogobase/runtime`: `setLiveSession`, `openClientSocket` (the reconnect rules, for an app's own client), `jitteredDelay` and the `ClientSocket` / `ClientSocketOptions` types.

## 4.0.1 → 4.1.0: nothing to change

No breaking change: `npm i mogobase@^4.1.0`. New and optional: **`streamFields`**, an `attachMogobaseWebSocket` option projecting a model's shared live-query stream to the document fields its watch filters read (configuration and scaling guides). To adopt it for a collection with big rows:
- Find: the watches on it, `rg -n 'ctx\.watch\("<model>"' mogobase/` (and any `ctx.watch(<variable>` that may name it); note every field their filters read.
- Fix: `attachMogobaseWebSocket(server, "/ws", { ..., streamFields: { <model>: ["<field>", …] } })` in `server.ts`.
- Verify: after opening the app's screens, no `does not keep` line in the log (each names a field to add); live queries on the model still update on insert, update and delete.

## 4.0.0 → 4.0.1: zod 4.6.6 or newer

mogobase's `v` is its own `zod/v4`, and its floor is now `zod ^4.6.6` (security: GHSA-mrhx-c7xc-m3w5, memory exhaustion while validating an oversized constrained collection, reachable through any handler's args). A fresh install of 4.0.0 already resolved zod 4.4 or newer, so this can apply to 4.0.0 too. Upgrade with `npm i mogobase@^4.0.1`.

**Z1. An object key declared `v.any()` or `v.unknown()` is required** (zod 4.4+). A request that leaves it out is refused with `Invalid args: <key>: Invalid input: expected nonoptional, received undefined`. Before, a missing key passed as `undefined`. A paginated live query's first run now always gets a `paginationOpts` object, as its re-runs and loads did, so `paginationOpts: v.any()` keeps working over the WebSocket. Over HTTP the handler gets what the client sent.
- Find: `rg -n '\b(v|z)\.(any|unknown)\(\)' mogobase/ | rg -v 'optional|nullish|default'`; keep the matches that are keys of an `args` object.
- Fix: add `.optional()` to each key a caller may leave out: `filter: v.any().optional()`.
- Verify: no `expected nonoptional, received undefined` in answers or in the log.

## 3.x → 4.0.0

### Workflow (for an AI agent upgrading an app)

1. Read this guide to the end before changing anything.
2. Upgrade the package: `npm i mogobase@^4` (or `yarn add mogobase@^4`). Check that MongoDB is **4.2 or newer** (`db.version()` in mongosh; every Atlas tier is).
3. **Do not run `npx mogobase install` to refresh the templates.** It overwrites `hooks/`, `app/api/handlers/route.ts`, `app/api/sync/route.ts` and `server.ts` without asking, and apps customise those files. Apply the one-line edits below instead.
4. For each change below, run its **Find** search from the app's root (ripgrep skips `node_modules`; with grep, add `--exclude-dir=node_modules`). No match means the change does not touch the app: say so and move on. On a match, apply **Fix**.
5. Run the app's type check and tests, start the server, and read the log for the warnings listed under "Warnings to look for after boot".
6. Read `mogobase://guide/configuration` and propose any option whose 4.0.0 default does not fit the app, giving the reason for each.
7. Report to the user: which changes applied, what you changed, what you left alone and why.

Most apps need no code change: the defaults keep 3.x clients working, and a socket that sends no `sid` behaves as before.

### Sync

**S1. Sync streams are default-deny, like pull and push.** `streamChanges` and `sync-subscribe` no longer stream a model that is not declared `sync: true`, nor a time-series model. Before, they streamed any model the policy allowed (all of them when there was no policy).
- Find: `rg -n 'streamChanges|startSync|syncOptions'`, then for each model the clients sync: `rg -n 'defineModel\("<model>"'`.
- Fix: `defineModel(name, schema, { sync: true, clientFields: [...] })` in a file under `./mogobase/` that `server.ts` loads.
- Verify: no `sync-subscribe refused for <model>` or `streamChanges refused for <model>` warning in the log.

**S2. Sync streams watch the default database**, the one `pullChanges` / `pushChanges` read and write (`MONGO_DB`), whatever `DB.setRequestResolver` returns. Before, attachWs's stream followed the resolver, so it could watch a database pull never read.
- Find: `rg -n 'setRequestResolver'` and `rg -n 'sync: true'`; it applies only if both match.
- Fix: none, unless synced models live in a resolved, per-tenant database. Multi-tenant sync is not supported: keep synced models in the default database.

**S3. A sync stream narrowed by a policy `filter` no longer forwards hard deletes.** A hard delete carries no document to tell its tenant by, so it used to reach every tenant's client.
- Find: `rg -n '\.collection\.(deleteOne|deleteMany)|useRawDatabase' mogobase/` (hard deletes that bypass the wrapper).
- Fix: delete synced rows through `ctx.db.model(name).deleteOne(...)`. On a `sync: true` model that is a soft delete (`deletedAt` stamped), which every client pulls.

**S4. The policy `filter` narrows the sync stream on both transports, `$expr` included.** Before, `mogobase dev`'s ws.ts streamed every tenant's changes to every client, and a filter with `$expr` matched nothing on the stream.
- Find: `rg -n 'SyncPolicy|syncPolicy'`.
- Fix: none. Check that each model's `filter` selects exactly the rows its user may see: clients now receive only those. A filter using `$where`, `$text` or `$near` cannot narrow a change stream. Its stream watches the whole collection: the client pulls on every write to the model, and each pull still applies the filter. The warning `a sync stream on <db>.<model> uses $where, which a change stream cannot run` names the operator once. Express the filter without it to narrow the stream.

**S4b. `filterToWatchPipeline` (deprecated, exported from `mogobase/server/sync`) prefixes fields inside `$or` / `$and` / `$nor` too.** Before, they were left unprefixed and matched nothing on a change event. A filter a change stream cannot run (`$where`, `$text`, `$near`) is kept, so the caller's stream fails to open rather than widening.
- Find: `rg -n 'filterToWatchPipeline'`.
- Fix: none.

**S5. A policy that throws, or answers anything but an object, is a logged denial everywhere.** A fallthrough that returns `undefined` counts. Over HTTP (`hono.ts`, the sync route template) a throw now answers **403 Forbidden**; it used to answer 400 with the error text.
- Find: `rg -n 'syncPolicy|SyncPolicy' -A30`, and look for a path through the function that returns nothing.
- Fix: end every policy with `return { allow: false }`. A client that read the 400 body should treat 403 as "not allowed".

**S6. Sync route template: ask the policy through `evaluateSyncPolicy`.** This only matters if `app/api/sync/route.ts` was copied before 4.0.0. The old copy keeps working, but a policy that throws there answers 400 with the error text (sent to the client) instead of a logged 403.
- Find: `rg -n 'await syncPolicy\(' app src/app`.
- Fix: import `evaluateSyncPolicy` from `mogobase/server/sync` and replace `await syncPolicy({ op: "pull", model: body.model, headers: request.headers })` with `await evaluateSyncPolicy(syncPolicy, "pull", body.model, request.headers)`. Make the same edit for `"push"`.

**S7. A `sync-subscribe` whose policy threw, or whose stream failed to open, is retried** on a 1 s → 30 s backoff, asking the policy again each time. Once it opens, the client is told to pull. Before, it was dropped until the socket reconnected. The exported `streamChanges` retries the same way; it used to give up on the first failure.
- Fix: none. A policy that throws on purpose to refuse should return `{ allow: false }` instead, or it will be asked again on every retry.

**S8. Deleting a row that is already soft-deleted is a no-op** (on a `sync: true` model: `deleteOne` / `deleteMany` / `findOneAndDelete`). It returns `deletedCount: 0` and keeps the row's `updatedAt`, so clients do not pull the tombstone again.
- Find: `rg -n 'deletedCount'`.
- Fix: none, unless code relied on re-deleting to bump `updatedAt`. In that case, `updateOne` the row's `updatedAt` yourself.

**S9. `sync: true` together with `timeseries` is refused at registration**, even when the two come from different `defineModel` calls for the same model.
- Find: `rg -n 'timeseries' mogobase/`.
- Fix: remove one of the two options.

**S10. A pull answer can be longer than `batchSize`.** A batch never ends inside a group of rows that share one `updatedAt`; the rest of that group comes in the same answer. A soft `deleteMany` stamps every row with one `updatedAt`, so in 3.x a batch cut inside the group lost the rest of it for good. The bundled RxDB and WatermelonDB engines already handle this.
- Find: only apps with their own sync client: `rg -n 'documents\.length (===|==|<) ' ` near `sync-pull` / `SyncPullResult`.
- Fix: keep pulling while `documents.length >= batchSize` (not `===`).
- Rows whose `updatedAt` is a Date (an import's, or a caller's `new Date()`), and rows with no `updatedAt` but a numeric `createdAt`, are pulled in order with the rest. In 3.x a Date-stamped row was never pulled after the first pull, and a batch ending on an unstamped row skipped older rows.
- Rows a pull cannot page (a string `updatedAt`, no `updatedAt` with a Date or string `createdAt`, or no timestamp at all) come only in a client's first pull, as in 3.x. The server warns once per model: `<model> has rows sync cannot page`. A full batch of such rows no longer makes a client pull the same rows forever.
- Find: the warning, or in mongosh: `db.<model>.countDocuments({ updatedAt: { $not: { $type: "number" } } })` for each `sync: true` model.
- Fix: stamp them with the time of the fix, in chunks, using the loop in the sync guide. Stamping them with their old date would leave them behind clients' checkpoints.
- Also: a soft `deleteMany` of a very large set is one pull answer of that many tombstones for every client. A client that pulls while such a write is still being applied never gets the rest of it; 3.x behaves the same. Delete such sets in chunks of a few thousand rows (by `_id` range).
- Find: `rg -n 'deleteMany\(' mogobase/` on `sync: true` models.
- Fix: chunk any `deleteMany` that can match tens of thousands of rows.

Sync needs no option to work: both client engines (RxDB, WatermelonDB) reconnect on their own every 3 s, re-subscribe and pull; a server-side stream that dies reopens itself and makes clients pull.

### Headers (resolver, sync policy, handler `ctx.headers`)

**H1. `DB.setRequestResolver`, every sync policy, and WebSocket handlers' `ctx.headers` receive a `headerView`.** It is a real Fetch `Headers` **copy** that also carries one plain lowercase key per header, as Node's headers do. That makes it a superset of both 3.x shapes: `headers.cookie`, `headers.get("cookie")` and `instanceof Headers` all work, from every door. HTTP handlers' `ctx.headers` is still the route's own `Headers`.

Three details matter:
- A plain key reads the `Headers`' list, so its value is a string (set-cookie: a list).
- A header named like a member (`get`, `keys`, `constructor`) is read with `headers.get(name)`, not as a plain key.
- Each request gets its own copy: one live-query run (its resolver call and its handler), or one sync policy call.
- Find: `rg -n 'setRequestResolver|syncPolicy|ctx\.headers' -A10`, then look for code that **writes** to the headers object (`headers.set(`, `headers.append(`, `headers["x"] =`).
- Fix: nothing for code that reads. A write changes that request's copy only. On 3.x attachWs it changed the socket's shared object, so every later request on the socket saw it. Pass values forward explicitly instead of writing them into the headers.
- Also: a cache keyed by the headers object (a `WeakMap` of sessions) misses on every run now, since each run's copy is new.
- Find: `rg -n 'WeakMap' -A3` near `setRequestResolver`, `syncPolicy` or `ctx.headers`.
- Fix: key the cache by the session's value (`headers.get("cookie")`, the authorization header).
- Simplify (optional): code that branched on the header shape (`typeof h.get === "function" ? h.get("cookie") : h.cookie`) can read `h.get("cookie")` everywhere.

### Writes through `ctx.db`

**W1. A replace keeps the stored row's `createdAt` and `deletedAt`.** This applies to `replaceOne`, `findOneAndReplace` and bulkWrite's `replaceOne`. Before, a replace reset both: a birth date of today, and a tombstone undone on every client. A replace now runs as an update pipeline, so MongoDB 4.2+ is required, and its change event is usually `update` (still `replace` when MongoDB logs the whole document).
- Find: `rg -n 'operationType' mogobase/` (watches, and change streams of the app's own).
- Fix: where a filter takes `"replace"`, take both, `operationType: { $in: ["update", "replace"] }`.

**W2. `insertOne` / `insertMany` write the stored `_id`, `createdAt`, `updatedAt` and `deletedAt` back onto the object passed in.** A handler can then return what it inserted without reading it again. Inserting that object again, or a spread copy of it, still creates a new row with a fresh `_id`.
- Find: `rg -n 'insert(One|Many)\(' mogobase/`, and look for an object that is inserted and then compared, serialised or reused.
- Fix: none. If a caller's object must stay untouched, insert a copy: `insertOne({ ...doc })`.

**W3. `dbValidation` models with a refined schema** (`z.object({...}).refine(...)`) are validated on replace and `$set` like any other. The object's refinements run on a replace; a `$set` is checked field by field. Before 4.0.0, every `$set` on such a model threw `.partial() cannot be used on object schemas containing refinements`.
- Find: `rg -n '\.refine\(|\.superRefine\(' mogobase/`, then look for `dbValidation: true` on the same model.
- Fix: remove any try/catch or workaround written around that throw.

### Live queries

**L1. A paginated re-run re-reads at most `maxRerunRows` rows** (default 1000, never below the first page). Past the cap, the list shrinks to the cap with `hasNext: true`, and `loadNext` continues from there.
- Find: `rg -n 'usePaginatedQuery|paginated-query'`, then ask whether users scroll past about 1000 rows of one live list.
- Fix: to keep the whole window, use `attachMogobaseWebSocket(server, "/ws", { maxRerunRows: Infinity })`, at the cost of every write re-reading it.

**L2. A burst of writes re-runs a live query at least every `refetchMaxWaitMs`** (default 1000 ms). Before, it waited for a quiet gap, however long the burst.
- Fix: `refetchMaxWaitMs: Infinity` restores the old behaviour.

**L3. A socket whose send buffer is over `maxBufferedBytes` (default 1 MiB) gets no change-triggered re-runs until it drains.** It then gets one catch-up re-run per subscription. (Since 4.3.0 its own requests are answered then too.)
- Fix: `maxBufferedBytes: Infinity` restores the old behaviour.

**L4. The `stop()` that `attachMogobaseWebSocket` returns closes every client socket with code 1001.** Before, it left them open on a stopped server.
- Find: `rg -n 'attachMogobaseWebSocket\(' -A3`, and look for a call to `stop()`.
- Fix: none. Clients should treat 1001 like any other drop: reconnect.

**L5. A numeric option that is not a usable number is replaced by its default, with a warning.** That covers `NaN` from an unset env var, strings and negatives. Limits are taken whole.
- Find: `rg -n 'Number\(process\.env' server.ts`.
- Fix: pass numbers, and read the boot log. `maxRerunRows`, `maxSubscriptionsPerSocket` and `maxConcurrentRunsPerSocket` are taken whole (`100.5` → `100`).

**L6. Watches the shared stream cannot run get a change stream of their own.** These are filters using `$elemMatch`, `$expr`, `$size`, `$all`, `$mod`, `$type`, or a pipeline stage other than `$match`. Before, some threw at subscribe and left the query unwatched. Each one costs a pooled connection per subscriber, logged once.

A watch using `$where`, `$text` or `$near` (which no change stream runs) **watches its whole collection** instead: every write to the collection re-runs the query. In 3.x such a watch left the query unwatched. This is logged once per collection and operator. Inside a live watch's `$expr`, paths are the change event's: write `$fullDocument.total`.
- Find: `rg -n '\$(elemMatch|expr|where|text|size|all|mod|type)\b|\$project' mogobase/`, then keep the matches inside `ctx.watch(` calls.
- Fix: on collections many clients watch, rewrite the filter with the supported operators (scaling guide), or raise `maxPoolSize` in `MONGO_URI`.

### Filters (the shared hub's matcher, and the offline WatermelonDB adapter)

**F1. Filters match the way MongoDB does.**
- A field holding an array matches when any element does (`{ tags: "x" }`).
- Dotted paths run through arrays (`items.sku`).
- A RegExp value is a regex match.
- Numbers compare across number, Decimal128 and Long.
- Ranges compare within one type: `{ age: { $lt: 10 } }` no longer matches `null`, `"5"` or `false`.
- `$gt: null` matches nothing.
- Embedded documents compare in key order.

Live queries may now re-run for writes they missed before, and stop re-running for type-mismatched ones. Offline queries may return different rows.
- Find: `rg -n 'ctx\.watch\(' -A3 mogobase/`, and the offline handlers' filters (`rg -n '\.find\(\{' mogobase/`). Look for range operators on fields that can hold strings or null.
- Fix: nothing for a filter that is right for MongoDB. Fix a filter that only worked through loose JS comparison.

**F2. Offline WatermelonDB filters and sorts on `v.decimal128()` fields compare by value**, as on the server: `{ amount: { $gt: 10 } }` matches `"12.50"`. Other strings stay strings.
- Fix: none. RxDB still compares decimal strings as text (a known limit).

**F3. An empty or non-array `$and` / `$or` / `$nor` throws**, as MongoDB does.
- Find: `rg -n '\$(and|or|nor): \[\]'`, and filters built from a list that can be empty.
- Fix: leave out the operator when its list is empty.

### Errors and registration

**E1. "Invalid args" names every failing field**, e.g. `Invalid args: email: Invalid email address; age: Too small: expected number to be >=18`. Before, it gave the first issue's message only, without a path. The prefix is unchanged, and the issues are also on `error.issues` (`InvalidArgsError`).
- Find: `rg -n 'Invalid args'`.
- Fix: match the `Invalid args: ` prefix, or read `error.issues`, never the full text.

**E2. A second `internalQuery` / `internalMutation` of one name is reported** (`is registered twice`). The later one still replaces the earlier, as before; the duplicate check never fired in 3.x.
- Find: the boot log, or `rg -n 'internal(Query|Mutation)\("' mogobase/ | sort` and look for repeated names.
- Fix: rename one of the two (and its `runInternalQuery("internal.<name>")` callers).

**E3. Over the WebSocket, a `mutation` message always gets the `MutationResult` refusal** that names `POST /api/handlers`, and an unknown `type` always gets `Unknown type`, with or without a `name`. Before, either one without a name got "Name is required".
- Find: only apps with their own WebSocket client: `rg -n "Name is required"`.
- Fix: none.

### Warnings to look for after boot

| Log line | Meaning | Fix |
| --- | --- | --- |
| `<option>: … is not a number of at least N — using the default` | A bad option value | Pass a number. |
| `internalQuery "x" is registered twice` | Two handlers share a name | Rename one. |
| `a live-query watch on db.coll uses operator $… , which the shared change stream cannot evaluate` | That watch costs a connection per subscriber | Rewrite the filter (L6). |
| `a live-query watch on db.coll uses $text, which a change stream cannot run: it watches the whole collection instead` | Every write to the collection re-runs that query | Rewrite the watch filter without the operator (L6). |
| `sync-subscribe refused for <model>: … (logged once per model)` | A client asked to stream a model registered without `sync: true` | Declare it (S1), or stop the client asking. |
| `sync-subscribe refused for <name>: no model of that name is registered` | A client asked for a model no `defineModel` registers (at most one line a minute) | Fix the client's model list. |
| `defineModel("<model>"): two definitions name an index "<name>" on two keys` | Two files give one index name to two keys; MongoDB refuses one | Rename one. |
| `policy threw for …` / `policy returned … — denied` | The sync policy threw, or returned nothing | Return `{ allow: … }` on every path (S5). |
| `a sync stream on <db>.<model> uses $where, which a change stream cannot run` | That model's sync stream watches the whole collection | Express the policy filter without the operator (S4). |
| `sync-subscribe failed, retrying, for <model>` / `streamChanges failed, retrying, for <model>` | MongoDB was unreachable as the stream opened; it is being retried | None if it stops; otherwise check the cluster. |
| `[mogobase/ws] setLiveQueryOptions: <key> ignored` | `mogobase dev` was given an option it does not take | Use attachMogobaseWebSocket's names (configuration guide). |
| `a sync model without the updatedAt index` | `stampIndexes` turned off the index sync pulls use | Keep `updatedAt` in `stampIndexes`. |
| `<model> has rows sync cannot page` | Imported rows whose stamps an index range cannot page; only a client's first pull gets them | Stamp them with `$$NOW`, in chunks (S10, sync guide). |

### New in 4.0.0 (optional to adopt)

- **Many live subscriptions on one WebSocket** (`sid`; `unsubscribe`). A tab can use one socket instead of one per live query. See `mogobase://guide/protocol`, section "One socket per tab: moving a client over".
- **`rid`** on a request is echoed on its answer.
- **New options** with defaults that need no setting: `refetchMaxWaitMs`, `maxRerunRows`, `maxBufferedBytes`, `maxSubscriptionsPerSocket`, `maxConcurrentRunsPerSocket`, `turnTimeoutMs` and `serverSideWatchFilters`. See `mogobase://guide/configuration`.
- **`ctx.watch` options:** `ignoreFields` and `dbName`.
- **Indexes:** the `stampIndexes` and `databases` model options, plus `DB.setModelDatabases`, `DB.diffIndexes`, `DB.dropUndeclaredIndexes` (always `dryRun: true` first), `DB.indexReport` and `DB.onIndexError`.
- **Exports:** `headerView`, `evaluateSyncPolicy` and `syncChangeMatch`.
- **MCP:** the guides `upgrading` (this one), `configuration` and `protocol`, and the prompt `upgrade-mogobase`, which starts this workflow.
