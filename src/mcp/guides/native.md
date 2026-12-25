# Native apps (Swift, Kotlin): trial

A native app's UI reads and writes the app's own SQLite database and nothing else. PowerSync keeps that database in step with MongoDB in the background, online or not. mogobase supplies the three parts around it:

- `mogobase/server/powersync`: the token PowerSync's service checks, and the endpoint a device's writes are sent to.
- `mogobase generate streams`: PowerSync's `sync-config.yaml`, from your models.
- `mogobase generate swift | kotlin`: a typed client, written as source into the app. There is no package to install; the app adds PowerSync's own SDK.

```
UI ⇄ SQLite ⇄ PowerSync SDK ── reads ── PowerSync service ⇐ MongoDB
                     └──────── writes ── /api/powersync/upload ⇒ MongoDB
```

## Needs

- **MongoDB 7.0 or later**, as a replica set (PowerSync's requirement; the rest of mogobase takes older ones).
- A PowerSync service: hosted, or self-hosted from `journeyapps/powersync-service` (Apache 2.0). It needs a database of its own for storage, which may be on the same MongoDB.
- Swift: `https://github.com/powersync-ja/powersync-swift` (tried with 1.17.3, in apps for iOS 17 and macOS 14), with Xcode 16.3 or later (Swift 6.1); the files build whatever the target's Default Actor Isolation is. Kotlin 2.3 or later (tried with 2.4.21): `com.powersync:core` (1.16.3) and `kotlinx-serialization-json` with its compiler plugin (tried with minSdk 26), and for the hooks Compose and `androidx.lifecycle:lifecycle-runtime-compose`; in an app without Compose delete `Hooks.kt` once, and `generate` leaves it out from then on.

## 1. Mark the model

```ts
defineModel("todos", v.object({ title: v.string(), done: v.boolean().default(false), userId: v.string() }), {
  sync: true,
  clientFields: ["title", "done", "userId"],
  streamWhere: "userId = auth.user_id()",
  deviceIndexes: ["done, createdAt DESC"], // optional: SQLite indexes on the device, each as the ORDER BY it serves
})
```

`streamWhere` is **which rows a person can read**: the WHERE of the model's stream, in PowerSync's SQL. `auth.user_id()` is the `userId` your `authenticate` returned; `auth.parameter('orgId')` reads one of its `claims`. `"everyone"` sends every row to every signed-in person. Without it (the default) the model is in no stream and no generated client, and the command says so. Read what `generate` prints: PowerSync takes a misspelled name for null without an error, so the command lists the names that are no field of the model (not one behind a dot, as in `todos.userid`, nor any in a condition that has a SELECT). A row stored before a field was added has null there, not the schema's default, so `archived = false` leaves it out: write `ifnull(archived, 0) = 0` (`generate` names such fields too, and the `clientFields` that are none of the schema's, such as `place.city`: list the whole `place`). Reads do **not** go through the sync policy: `streamWhere` is the only gate. Names may be written as they are, capitals included (`generate` quotes them); one that is also a word of SQL's, such as a field `ORDER`, needs its double quotes. Fields outside `clientFields` are never sent; deleted rows never are. A subquery sees deleted rows like any other, so say so there: `orgId IN (SELECT orgId FROM members WHERE userId = auth.user_id() AND deletedAt IS NULL)`, or a removed member reads on.

## 2. The server

```ts
// app/api/powersync/[action]/route.ts
import { createPowerSyncHandler } from "mogobase/server/powersync"
import { syncPolicy } from "@/syncPolicy"

const handler = createPowerSyncHandler({
  authenticate: async (headers) => {
    const session = await getSession(headers) // yours
    return session ? { userId: session.userId, claims: { orgId: session.orgId } } : null
  },
  syncPolicy,
  key: process.env.POWERSYNC_KEY!, // JSON.stringify(generatePowerSyncKey()), made once and kept secret
  audience: "powersync",
})
export { handler as GET, handler as POST }
```

| Option | Default | |
|---|---|---|
| `authenticate` | required | null answers 401: the device keeps its writes and asks again |
| `syncPolicy` | required | asked with `op: "push"`; no answer, or a throw, answers 503, and the device keeps its writes |
| `key` | required | a P-256 private JWK with a `kid`, or its JSON; read on the first request, so a build needs no secret |
| `audience` | required | one of the service's `client_auth.audience` |
| `tokenSeconds` | 300 | a removed person reads on for at most this long; more than 86400 (a day) is 86400, the PowerSync service's own default limit |

The policy's `filter` is which rows a person may write: MongoDB checks it on the row before **and** after the write, so nobody edits another's row or gives one away. The policy is asked again at each write and sees what the ones before it stored: where it looks up the person's live lists, an app adds a list before its items, and deletes the items before the list. `transform(row, existing)` gets the whole row as it will be stored, what the schema makes of a value (`.trim()`, a default) included, on updates and deletes too (`row._deleted`), and a throw refuses the write with its message (so does an answer that is no row, such as `false`). A field it adds must be in the schema (or the schema a `v.looseObject`): another is not stored, which the log says once per model. What it changes goes through that field's schema again, so it returns such a field as the schema takes it. It may run more than once for one write (MongoDB's transactions are tried again when two meet), so give it no side effects. A field its answer leaves out stays as it is; one set to `undefined` is cleared. What it changes on a delete (a `deletedBy`) is stored with the delete. The model's whole schema is checked, rules across fields and async ones included; a check that throws refuses the write, as a `transform` does. As a whole it only checks: put a `.transform()` or an `.overwrite()` on a field, not on the object. A row that already breaks a rule across fields may still be edited, as long as an edit breaks no more of them than were seen before (a rule that throws or aborts hides those after it, so mending it may be refused until they are mended). An upload is at most 500 writes and 16 MiB; the generated clients send 100 at a time, and fewer when they are long.

The process that serves this route must have loaded the models (`./mogobase/*.ts`, as mogobase's `server.ts` does): it answers 503 for a model it does not know, and the devices keep their writes until one does. So a model that apps still write to is not deleted from the code but left with `sync: false`, which refuses those writes and lets the queue go on (`mogobase generate` then leaves it out, and says so).

## 3. PowerSync's service

```yaml
replication:
  connections: [{ type: mongodb, uri: "mongodb://…/yourdb?replicaSet=rs0", post_images: auto_configure }]
storage: { type: mongodb, uri: "mongodb://…/powersync_storage?replicaSet=rs0" }
port: 8080
sync_config: { path: sync-config.yaml }
client_auth: { jwks_uri: "https://example.com/api/powersync/jwks", audience: ["powersync"] }
```

`post_images: auto_configure` turns on `changeStreamPreAndPostImages` for the collections in the streams, which costs storage and needs the right to run `collMod`. Restart the service after `sync-config.yaml` changes.

## 4. Generate

```sh
npx mogobase generate streams --out powersync
npx mogobase generate swift   --out ../ios/App/Mogobase
npx mogobase generate kotlin  --out ../android/app/src/main/java/com/example/mogobase --package com.example.mogobase
```

Run in the server's project: it loads `.env.local`, `.env` (the first wins, as in Next.js) and `./mogobase/*.ts`. Run it again when a model changes, and never edit what it writes. Deploy the service's new streams before the app that needs them.

## 5. In the app

Set it up once per sign-in, and put a provider above the screens:

```swift
let mogobase = Mogobase(userId: "alice", config: MogobaseConfig(
    api: URL(string: "https://example.com/api/powersync")!,
    powerSync: "https://sync.example.com",
    headers: { ["Authorization": "Bearer \(try await session.token())"] },
    onRejected: { print("not saved:", $0) }
))
try await mogobase.connect() // it syncs and reconnects by itself

MogobaseProvider(mogobase) { TodoScreen() }
```

```kotlin
val mogobase = Mogobase(DatabaseDriverFactory(context), userId = "alice", config = MogobaseConfig(api, powerSync, headers, onRejected))
mogobase.connect()

MogobaseProvider(mogobase) { TodoScreen() }
```

`userId` is the one your `authenticate` answers for that person. Each request says whose database it comes from, and the server answers 401 when it is signed in as somebody else: while an app switches accounts, nobody's writes are stored as another's. (The header is `X-Mogobase-User`, the hex of the id's UTF-8; a client of your own may leave it out.) `Mogobase(…, file: "….sqlite")` names the database file yourself, for a second one of the same person's, as in a test.

### Handlers

As on the web, a query says what to read and a mutation writes. They are functions on `Mogobase`, one file per feature, and yours: `generate` never touches them.

```swift
extension Mogobase {
    func openTodos(search: String) -> MogobaseQuery<Todo> {
        todos.query(where: "done = 0 AND instr(title, ?) > 0", [search], orderBy: "createdAt DESC", limit: 200)
    }
    func addTodo(_ title: String) async throws { try await todos.insert(Todo(title: title, userId: userId)) }
    func finishTodo(_ id: String) async throws { try await todos.update(id) { $0.done = true } }
}
```

```kotlin
fun Mogobase.openTodos(search: String) =
    todos.query("done = 0 AND instr(title, ?) > 0", search, orderBy = "createdAt DESC", limit = 200)
suspend fun Mogobase.addTodo(title: String) = todos.insert(Todo(title = title, userId = userId))
suspend fun Mogobase.finishTodo(id: String) = todos.update(id) { it.copy(done = true) }
```

A mutation takes at most three arguments in Kotlin. A join, or a total, is `mogobase.query(sql, parameters) { row in … }`; a query is told from another by its SQL and parameters, so what the closure needs beside the row is a parameter too (`SELECT ? AS rate, price FROM …`), or a live list goes on with the old value. Outside a view, a query has `.get()` (once) and `.watch()` (a stream or `Flow`).

### Hooks

```swift
struct OpenTodos: View {
    @UseQuery<Todo> var todos: [Todo]
    @UseMutation(Mogobase.finishTodo) var finishTodo

    init(search: String) { _todos = UseQuery { $0.openTodos(search: search) } }

    var body: some View {
        List(todos) { todo in Button(todo.title) { finishTodo(todo.id) } }
    }
}
```

```kotlin
val todos by useQuery { openTodos(search) }
val finishTodo = useMutation(Mogobase::finishTodo)
```

- **`useQuery` is live**: it redraws after every write to the tables it reads, this device's at once and others' as they sync. New arguments are a new query, and never show the last one's rows. A query without arguments is `@UseQuery({ $0.allTodos() }) var todos`; one whose arguments change needs a view that takes them, as above: a Swift property cannot read the view's own `@State`. Compose has no such limit.
- `$todos.isLoading` and `$todos.error` (Kotlin: `val todos = useQuery { … }`, then `todos.value`, `todos.isLoading`, `todos.error`) tell an empty list from one not read yet, or not readable. A query that failed is read again after a second, then after longer waits, up to 30 seconds.
- **`useMutation` is a function** that runs to its end even if the screen is left. `finishTodo.isRunning` and `.error` are for the view; `try await finishTodo(id).value` (Kotlin `.await()`) waits for it. It ends once SQLite has the write; the server's refusal comes later, in `onRejected`.
- One query per screen, not one per row, and a `limit` on a long list: every change to a table runs its queries again. `deviceIndexes` makes an ordered, limited one quick.

Every call answers from SQLite. `where` and `orderBy` are SQL: put values in the parameters, never in the text. A `v.date()` is text there, so compare it with a date's text: `query(where: "dueAt < ?", [SQLValue.date(day).parameter])`, in Kotlin `dateText(day)`. `createdAt` and `updatedAt` are whole milliseconds since 1970. `update` sends only the fields that changed, so two devices editing different fields of a row both win; on the same field the last to arrive wins. An object or a list is one field, sent and stored whole: keep values that several devices edit apart in top-level fields. `mogobase.db` is PowerSync's own database, with its sync status (`currentStatus`).

**A refused write** (the policy, the schema, a unique index, a single one over 16 MiB, one that makes a row's client fields over 15 MiB, which is all PowerSync sends, an id over 512 characters) leaves the queue, its row goes back to the server's, and `onRejected` gets the reason (which names the field, one outside `clientFields` too, as a web handler's error does), unless the person has deleted the row since. A row added with a bad value and corrected before it was sent is refused too, both writes: check what the schema asks before the insert, in the mutation. A proxy or a host in front of the app must let 16 MiB through too: a 413 of its own drops the write as one that is too long (nginx's default is 1 MB: `client_max_body_size 16m`). So does Next.js where the app has a `proxy.ts` (or middleware), which cuts a body at 10 MB: leave `/api/powersync` out of its `matcher`, or raise `experimental.proxyClientMaxBodySize` (Next.js 15: `middlewareClientMaxBodySize`). Anything else (offline, a timeout, 401, 503) keeps the queue and is tried again, with half as many writes each time, down to one, so a `transform` must finish one write within the time your host allows a request.

**One database file per person.** `close()` on sign-out keeps their data, and unsent writes, for their next sign-in; wait for it before you open that person's database again. To wipe a shared device, `try await mogobase.db.disconnectAndClear()` first, which also throws unsent writes away. A macOS app that is not sandboxed shares its database folder (`~/Library/Application Support/databases`) with every other such app: sandbox it.

## Types

| Schema | MongoDB | Swift | Kotlin |
|---|---|---|---|
| `v.string()`, an enum, an id | string | `String` | `String` |
| `v.int()` | number | `Int` | `Long` |
| `v.number()` | number | `Double` | `Double` |
| `v.boolean()` | boolean | `Bool` | `Boolean` |
| `v.decimal128()` | Decimal128 | `Decimal` | `BigDecimal` |
| `v.date()` | Date | `Date` | `Instant` |
| object, array | the same | a nested struct, `[T]` | a nested data class, `List<T>` |
| anything else: a `looseObject`, a union of objects, an object inside itself | the same | its JSON, `String?` | its JSON, `String?` |

Within an object or an array, a decimal and a date are strings; the date's is ISO text with its zone, `2026-12-22T10:00:00Z` or `…+07:00`, and any other is refused (a `v.coerce.date()` reads it its own way). A `v.date()` in a union with another type, or within a `looseObject`, a `v.record`, a tuple, an intersection, a union of objects, a `lazy`, an object inside itself or a list whose items may be null cannot be written from a device (`onRejected` says so; beside a `v.string()` it is stored as text, without a word): there use a string or a number of milliseconds. Nor can a field whose schema takes a value JSON has none of, such as `v.bigint()` or an `ObjectId` instance: use `v.int()`, or `v.string()` for an id. An enum, literals or a union are of the type their values share, and JSON if they share none. Text in a field that is JSON arrives without its quotes, so `"42"` and `42` look alike: write a string back as JSON, quotes and all, or one that reads as a number, a boolean or null is stored as that. A boolean alone in such a field comes back as `1` or `0`. A decimal is a Decimal128 only as `v.decimal128()`, with `.nullable()`, `.optional()` or a default: after a `.refine()` or a `.describe()`, in a union, a preprocess or a transform mogobase stores its text, as on the web (`generate` says so where the app still has a decimal). Bytes never reach a device, within an object or a list or alone: where that field is JSON there, its edits are refused, so keep bytes in a field of their own, outside `clientFields`. Swift counts dates before 15 October 1582 by the older calendar, so such a one is another day there than on the server, and a date after the year 9999 written on a device is refused. A schema that stores what its type does not read as (`v.date().transform((d) => +d)`, or a day without its time) gives a field that no device can read back, which `generate` says where it can tell: keep the type, and convert in a query. A NaN or an infinity is refused on the device (`MogobaseNotFinite`, in Kotlin an `IllegalArgumentException`, which within an `update` is the cause of a `PowerSyncException`). A default is written into the client if it is one plain value (or `[]`) that its own field takes and keeps as it is; any other, such as a function's, a number as long as `1e21`, `v.email().default("")` or one after a `.transform`, makes the field optional there, and the server fills it (within an object, only where the schema refuses null: a nil there is sent as null). A name that a language or the client already uses gets a `Row` (types) or a `_` (properties) after it.

A required field that a stored row lacks reads as its default or zero, so that one old row cannot end a list; an object, or a field that is JSON, has no zero: its type is optional, but a new row is asked for it (within an object or a list it, and a date too, is nil if you give none, which the server refuses; there Kotlin gives any other required field its zero where your code leaves it out, `Place(indoor = true)` with an empty `city`, while Swift asks for it); the stream fills in a default too, so `done = 0` finds that row. A nested value, a date or a decimal that is stored in another shape than the model's reads as missing, and an `update` that would write over it throws `MogobaseUnreadable`: the app is older than the data. (Setting it to what it reads as already, such as nil, is no change, and writes nothing.) A number or a boolean is not guarded so: PowerSync casts each to its column's type, so where `v.int()` became `v.number()` an older app reads 1.5 as 1, and may write that back. Give such a change a field of a new name.

An older app that edits an object keeps the fields in it that it does not know, unless such a field's schema changes a value's type (`v.string().transform(Number)`): what is stored is then no value it takes, and the edit is refused. In a list nobody can say which item was which, so there its edit is refused ("older than the data") once a stored item has such a field. Neither holds for a field that has no type of its own on the device: add an untyped field (`v.any()`, a `looseObject`, a union of objects) to an object or a list that apps already have, and all of it becomes JSON, which an older app's edit replaces whole. Give such a field a place at the top level. A decimal is rounded to the 34 digits MongoDB holds. SQLite holds a decimal as text: `CAST(price AS REAL)` to compare or sort by it.

## Limits

- The default database only, as all sync: `useDatabase` and the request resolver are not used.
- Each write is its own transaction on the server: two writes made in one local transaction may be stored one without the other.
- An insert whose id is stored already changes nothing: it is a retry of one whose answer was lost. If that row was deleted, the insert is refused ("The row was deleted"): an undo inserts a copy with a new id.
- A field left nil in an insert gets the schema's default, if it has one: a device sends no nulls with an insert. An update that clears it stores null, where the schema takes null.

- Write schemas with `v`, or a zod of the app's own from 4.1 on: an older one drops the rules of a whole object (`v.object(…).refine(…)`) as `defineModel` adds the timestamps, so they are never asked.
- An async check in a schema (`.refine(async …)`) answers false for a value it refuses rather than throw: zod loses the second of two that throw on one field, and a check of a union's option before the one that matches, and Node.js ends a process over that.
- Web clients may sync the same model (`mogobase://guide/sync`): decimals and dates stay what they are, a row they push over the 15 MiB is refused as a device's is, and a write is missed by a web client only if it shows more than 5 s after its stamp. What they push is not checked against the schema: a `transform` does that. Such a model needs `_id: v.string()` in its schema: theirs are strings, and an ObjectId pushed back by one of them would be stored as a second row.
- New rows get an ObjectId made on the device (a string, if the schema says so), or a UUID where `_id` is a `v.uuid()`. For an `_id` that takes neither (`v.string().regex(/^s_/)`), the app gives each new row its id. One that is no text, such as `v.int()`, is refused by `generate`; where the schema names no `_id`, a stored row with such a one can be read on a device but not changed there, and a delete of it is not reported either. A field that refers to another row is a string on both sides if its schema says `v.string()`.
- A sync policy that throws, one that is missing or returns nothing for a model, one whose `filter` MongoDB does not take, or a model no client can have (a field named `id`, two whose names differ in case alone, or a name with a space, a dot, a quote or a leading `$`, or one that every JavaScript object has, such as `constructor`: `generate` refuses it too) answers 503, which holds that device's queue until it is fixed: watch the log for `[mogobase/powersync]`. A `transform` that throws, a bug of its own included, refuses the write for good, and the device drops it; an error of MongoDB's from a read it makes (a lost connection, a timeout) answers 503 instead, unless MongoDB calls the query itself a bad value.
- A Kotlin class holds about 240 fields, a number counting as two (`generate kotlin` refuses a wider one): put some of them in an object of their own.
- **Nothing nested more than 20 levels deep** in a collection that is in a stream: PowerSync's service throws on such a row, whoever wrote it, and streams nothing further until it is mended. An upload refuses one, and so does a web client's sync push to a model with a `streamWhere` (the server's log says so; a delete is stored without the value); your own handlers must not store one either.
- No Windows (C#) generator yet.
