# mogobase

[![npm version](https://img.shields.io/npm/v/mogobase.svg)](https://www.npmjs.com/package/mogobase)
[![npm downloads](https://img.shields.io/npm/dm/mogobase.svg)](https://www.npmjs.com/package/mogobase)
[![license](https://img.shields.io/npm/l/mogobase.svg)](#license)

A lightweight backend for Next.js apps on MongoDB: typed query and mutation handlers, live queries over WebSockets, and opt-in offline mode and local-first sync.

You write handlers once, with plain MongoDB driver calls. On the server they run against MongoDB and re-run when the collections they watch change. With offline mode on, the same handlers run in the browser against a local store. The two stores for that, RxDB and WatermelonDB, are [deprecated](#rxdb-and-watermelondb-are-deprecated).

## Contents

- [Features](#features)
- [Requirements](#requirements)
- [Installation](#installation)
- [Quick start](#quick-start)
- [Online, offline and local-first sync](#online-offline-and-local-first-sync)
- [Multiple databases](#multiple-databases)
- [Live queries another app owns](#live-queries-another-app-owns)
- [Configuration](#configuration)
- [Scaling and known limits](#scaling-and-known-limits)
- [Package entry points](#package-entry-points)
- [CLI](#cli)
- [AI assistants (MCP)](#ai-assistants-mcp)
- [Documentation](#documentation)
- [Upgrading](#upgrading)
- [Contributing](#contributing)
- [Security](#security)
- [License](#license)

## Features

- **Typed handlers.** `query()` and `mutation()` validate their arguments with zod. Set `dbValidation: true` on a model to also check every write against its schema.
- **Live queries.** `useQuery` and `usePaginatedQuery` re-run their handler when a collection it watches (`ctx.watch`) changes. A paginated query re-reads the pages already loaded, so the list keeps its place.
- **Offline mode (opt-in, on [deprecated](#rxdb-and-watermelondb-are-deprecated) stores).** The same handlers run in the browser against RxDB (IndexedDB) or WatermelonDB (LokiJS). Both are optional peer dependencies: an online-only app installs neither.
- **Local-first sync (opt-in, on the same deprecated stores).** Reads and writes go to the local store while a background engine replicates it with MongoDB over `/ws`. Writes made offline are pushed when the connection is back.
- **Sync security.** Only models declared `sync: true` can sync. A `SyncPolicy` decides every pull, push and stream, and sync is refused without one. `clientFields` keeps server-only fields off the client, timestamps are the server's, and a push carries at most 500 rows.
- **Native apps (trial).** `mogobase generate` writes a typed Swift or Kotlin client from your models: the app reads and writes its own SQLite, live, and PowerSync syncs it with MongoDB. See the [native guide](src/mcp/guides/native.md).
- **One server.** A custom Next.js `server.ts` serves your app and the mogobase WebSocket.
- **MongoDB-native.** A thin layer over the official driver: no ORM, no query language of its own.
- **AI-assistant ready.** `mogobase mcp` runs a [Model Context Protocol](https://modelcontextprotocol.io) server with guides, setup checks and scaffolding.

## Requirements

- Node.js 20 or newer.
- Next.js 14+ (App Router) and React 18+.
- MongoDB 4.2 or newer, run as a replica set or sharded cluster. Live queries and sync use change streams, which a standalone `mongod` does not provide. A single-node replica set is enough for development.
- The `mongodb` driver, 6.0 or newer, installed by your app (a peer dependency). With a `mongodb+srv://` connection string, use 7.8 or newer, a security fix, which needs Node.js 20.19+ and MongoDB 4.4+; see the [upgrading guide](src/mcp/guides/upgrading.md) (D1).

## Installation

```bash
npm install mogobase mongodb ws
npm install -D @types/ws
npx mogobase install
```

`@types/ws` is needed because mogobase's server types refer to `ws`. With yarn or pnpm, use `yarn add` / `pnpm add`.

An app that uses offline mode or sync also installs one local store (both are [deprecated](#rxdb-and-watermelondb-are-deprecated)):

```bash
npm install rxdb                  # RxDB on IndexedDB (Dexie)
npm install @nozbe/watermelondb   # or WatermelonDB on LokiJS
```

`npx mogobase install` copies these files into your Next.js project and **overwrites them if they exist**, so run it once:

- the hooks (`useQuery`, `useMutation`, `usePaginatedQuery` and their socket helper), into an existing `src/hooks/` or `hooks/` folder, else `src/hooks/` (or `hooks/` when there is no `src/`)
- `app/api/handlers/route.ts`: the HTTP endpoint mutations are sent to (under `src/` when the project has one)
- `app/api/sync/route.ts`: an HTTP fallback for sync, idle unless you use sync
- `server.ts`: a custom Next.js server that also serves the mogobase WebSocket
- an empty `mogobase/` folder for your handlers

Then point your scripts at the custom server:

```json
{
  "scripts": {
    "dev": "tsx server.ts",
    "build": "next build",
    "start": "NODE_ENV=production tsx server.ts"
  }
}
```

and set the connection in `.env.local`:

```bash
MONGO_URI=mongodb://localhost:27017
MONGO_DB=myapp
```

## Quick start

### 1. Define a model and its handlers

Put handler files in `./mogobase/`. The server loads each one at boot, and offline mode loads them in the browser too. Import from `mogobase/runtime`, which is browser-safe: it has no `mongodb` or `ws` imports.

```ts
// mogobase/tasks.ts
import { query, mutation, defineModel, v } from "mogobase/runtime"

defineModel(
  "tasks",
  v.object({
    _id: v.string(),
    title: v.string(),
    done: v.boolean(),
  })
)

query("listTasks", {
  args: v.object({}),
  handler: async (_args, ctx) => {
    ctx.watch("tasks") // re-run this query when "tasks" changes
    const docs = await ctx.db.model("tasks").find({}).sort({ createdAt: -1 }).toArray()
    return docs.map((d) => ({ _id: String(d._id), title: d.title, done: !!d.done }))
  },
})

mutation("createTask", {
  args: v.object({ title: v.string().min(1) }),
  handler: async ({ title }, ctx) => {
    const task = { _id: crypto.randomUUID(), title, done: false }
    await ctx.db.model("tasks").insertOne(task)
    return task
  },
})

mutation("toggleTask", {
  args: v.object({ id: v.string(), done: v.boolean() }),
  handler: async ({ id, done }, ctx) => {
    await ctx.db.model("tasks").updateOne({ _id: id }, { $set: { done } })
    return { ok: true }
  },
})
```

`createdAt`, `updatedAt` and `deletedAt` are added to every model and stamped on every write as numeric milliseconds, so you never declare or set them. After an insert, the object you passed carries the stored stamps.

A handler's `ctx` has:

- `ctx.db`: the database (MongoDB on the server, the local store offline). `ctx.db.model(name)` returns a collection with `find`, `insertOne`, `updateOne` and the rest.
- `ctx.watch(model, filter?, options?)`: queries only. Re-runs the query when the collection changes. A document filter or a `$match` pipeline narrows which changes count, and `{ ignoreFields }` skips updates that touched only those fields. See the [handlers guide](src/mcp/guides/handlers.md).
- `ctx.runQuery(name, args)` / `ctx.runMutation(name, args)`: call other handlers, including `internal.*` ones.
- `ctx.headers`: the request's headers, read with `ctx.headers.get(name)` on every transport. Online only.
- `ctx.useDatabase(name)` / `ctx.useRawDatabase(name)`: server only, see [Multiple databases](#multiple-databases).

Use `internalQuery()` / `internalMutation()` for handlers that only server code may call. They are stored under the `internal.` prefix.

`defineModel(name, schema?, options?)` creates the collection and its indexes on the server and gives the offline stores a schema (offline mode needs one). Its options:

- `indexSpecs`: your indexes, passed to `createIndexes`. mogobase adds `updatedAt`, `deletedAt` and `createdAt` indexes (sync needs `updatedAt`); `stampIndexes: false` or `{ createdAt: false }` leaves some out. mogobase never drops an index on its own: `DB.diffIndexes(model)` reports missing, conflicting and undeclared ones, and `DB.dropUndeclaredIndexes(model, { dryRun, keep })` drops the undeclared ones when you call it.
- `clientFields: string[]`: the fields a client may see and write, applied by `filterClientFields(model, doc)` and by sync. `_id` and the three timestamps are always included. Omit it for no restriction.
- `sync: true`: allows the model to sync. Every other model is refused.
- `dbValidation: true`: inserts, updates and replaces are checked against the schema before they reach MongoDB (`$set` / `$setOnInsert` as partial documents; aggregation-pipeline updates are not checked). A failure throws `[mogobase] Validation failed for <model>.<op>: …`.
- `timeseries: { timeField, metaField?, … }`: creates a MongoDB time-series collection. It cannot be combined with `sync`.
- `databases`: the databases the model lives in (a list or a predicate). See [Multiple databases](#multiple-databases).
- `streamWhere: string`: for native apps, which rows a person can read on a device, as SQL. A model without it is in no stream and no generated client. See the [native guide](src/mcp/guides/native.md).
- `deviceIndexes: string[]`: for native apps, SQLite indexes on the device, such as `["done, createdAt DESC"]`.

### 2. Wrap your app in `MogobaseProvider`

```tsx
// app/providers.tsx
"use client"
import { MogobaseProvider } from "mogobase/provider"

export function Providers({ children }: { children: React.ReactNode }) {
  return <MogobaseProvider online={true}>{children}</MogobaseProvider>
}
```

### 3. Use the hooks

```tsx
"use client"
import { useQuery, useMutation } from "@/hooks"

export default function Tasks() {
  const tasks = useQuery("listTasks", {})
  const createTask = useMutation("createTask")
  const toggleTask = useMutation("toggleTask")

  if (!tasks) return <p>Loading…</p>

  return (
    <ul>
      {tasks.map((t) => (
        <li key={t._id}>
          <input
            type="checkbox"
            checked={t.done}
            onChange={(e) => toggleTask({ id: t._id, done: e.target.checked })}
          />
          {t.title}
        </li>
      ))}
      <button onClick={() => createTask({ title: "New task" })}>Add</button>
    </ul>
  )
}
```

The hooks are also published as `mogobase/hooks`. Use either the copies or the package, not both: with `sharedSocket`, each would open its own socket per tab.

### 4. Run it

```bash
npm run dev
# > Mogobase + Next.js ready on http://localhost:3000
```

## Online, offline and local-first sync

The provider's `online` and `sync` props pick where the hooks read and write. Your components stay the same.

| Mode | Props | Handlers run against | Also needs |
| --- | --- | --- | --- |
| Online | `online` | MongoDB on the server: live queries over the WebSocket, mutations over HTTP | nothing |
| Offline | `online={false}` | `clientDB`, in the browser | `clientDB`, `handlers` |
| Local-first sync | `online sync` | `clientDB`, replicated with MongoDB in the background | `clientDB`, `handlers`, `dbName`, server-side sync setup |

`clientDB` is the store you import, `mogobase/client-db` (RxDB) or `mogobase/client-db/watermelon` (WatermelonDB); only the one you import ends up in your bundle. `handlers` loads your `./mogobase` folder in the browser. The provider throws a clear error if a mode needs `clientDB` and none was given.

### RxDB and WatermelonDB are deprecated

Both local stores are deprecated: `mogobase/client-db` (RxDB) and `mogobase/client-db/watermelon` (WatermelonDB). In the browser, offline mode and local-first sync run on one of them, so don't start new work on either mode.

- **Existing apps keep working.** Nothing is removed in 4.x, and no code has to change now. No date is set for the removal.
- **Native apps** (Swift, Kotlin) use PowerSync over their own SQLite instead: see the [native guide](src/mcp/guides/native.md) (trial).
- **In the browser** mogobase has no replacement for them yet: use online mode, which needs neither.

### Online and offline

```tsx
"use client"
import { MogobaseProvider } from "mogobase/provider"
import RxClientDB from "mogobase/client-db" // or "mogobase/client-db/watermelon"
import { useEffect, useState } from "react"

export function Providers({ children }: { children: React.ReactNode }) {
  const [online, setOnline] = useState(true)
  useEffect(() => {
    const update = () => setOnline(navigator.onLine)
    update()
    window.addEventListener("online", update)
    window.addEventListener("offline", update)
    return () => {
      window.removeEventListener("online", update)
      window.removeEventListener("offline", update)
    }
  }, [])

  return (
    <MogobaseProvider online={online} clientDB={RxClientDB} handlers={() => import("@/mogobase")}>
      {children}
    </MogobaseProvider>
  )
}
```

Both stores pass writes between tabs of the same origin through `BroadcastChannel`.

### One socket per tab, and signing in and out

By default each live query opens a socket of its own. With `<MogobaseProvider sharedSocket>`, a tab's live queries share one. A socket keeps the cookies of its handshake, so an app with sign-in should tell the provider who is signed in:

```tsx
<MogobaseProvider online sharedSocket session={loading ? undefined : (user?.id ?? null)}>
```

When `session` changes, every mogobase socket (live queries and sync) reconnects, in every tab. Report `null` when signed out; `undefined` means "still loading" and is ignored. See the [provider guide](src/mcp/guides/provider.md).

### Local-first sync

```tsx
"use client"
import { MogobaseProvider } from "mogobase/provider"
import RxClientDB from "mogobase/client-db" // or "mogobase/client-db/watermelon"

const SYNC_OPTIONS = { batchSize: 200 } // module scope: the provider restarts sync when this object changes

export function Providers({ children }: { children: React.ReactNode }) {
  return (
    <MogobaseProvider
      online
      sync
      clientDB={RxClientDB}
      dbName="my-app"
      handlers={() => import("@/mogobase")}
      syncOptions={SYNC_OPTIONS}
    >
      {children}
    </MogobaseProvider>
  )
}
```

- Reads are served from the local store, and writes land there first, then are pushed to MongoDB. Writes made offline are pushed on reconnect.
- Changes from other clients arrive as they happen: the server sends a `sync-stream` notice and the client pulls.
- Timestamps are the server's: a push cannot set `createdAt`, `updatedAt` or `deletedAt`.
- On a `sync: true` model, `deleteOne` / `deleteMany` / `findOneAndDelete` become soft deletes (`deletedAt` set), so other clients pull the deletion. Reach the driver's collection directly for a hard delete.

#### Securing sync

Every pull, push and stream goes through a `SyncPolicy`. **Always give one**: without it, sync is refused (since 4.3.0). Define it once, outside `./mogobase/` (offline mode and sync load that folder in the browser, and the policy imports your server-side auth), and pass it to both transports:

```ts
// server/syncPolicy.ts
import type { SyncPolicy } from "mogobase/server"
import { getSession } from "./auth"

export const syncPolicy: SyncPolicy = async ({ model, headers }) => {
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

```ts
// server.ts
import { attachMogobaseWebSocket } from "mogobase/server"
import { syncPolicy } from "./server/syncPolicy"
attachMogobaseWebSocket(server, "/ws", { syncPolicy, allowedOrigins: "same-origin" })
```

```ts
// src/app/api/sync/route.ts: the HTTP fallback the installer copied; replace its placeholder policy
import { syncPolicy } from "../../../../server/syncPolicy"
```

`filter` narrows what a client pulls and which changes it is told about. `transform(doc, existing)` runs for each pushed row: throw to refuse it (the client gets the stored row back as a conflict, if it may pull it), or return the row to store. Combine it with `clientFields` so server-only fields never ship and a push can only write allowed fields. Keep `allowedOrigins: "same-origin"` (the copied `server.ts` sets it): without it, another site's page can open the socket with your users' cookies. Under `mogobase dev`, export the policy as `syncPolicy` from a file in `./mogobase/` that your browser loader does not import (`export { syncPolicy } from "../server/syncPolicy"`).

Caveats:

- `_id` must be a string. Collections with `ObjectId` `_id`s cannot sync.
- The server loads only `./mogobase/*.ts`. A model whose `sync: true` is declared elsewhere is not syncable on the server, unless you extend `loadHandlers()` in `server.ts`.
- Don't hard-delete rows of a synced model with a per-tenant `filter`: a delete event carries no document to match the filter, so clients never hear of it.
- WatermelonDB pulls everything on each cycle, so a first sync of more than about 10K rows per model is slow. RxDB does not have this limit.
- Page with `MongoPaging.find` from `mogobase/runtime`: it reads a MongoDB collection a page at a time by an index, and an offline store whole, so one paginated handler runs in both places. See the [handlers guide](src/mcp/guides/handlers.md).

The [sync guide](src/mcp/guides/sync.md) covers the wire protocol, conflict resolution and the rest of the security model.

## Multiple databases

Handlers can use several databases: one per tenant on the same cluster, or a database on another cluster. All of this is server-only; offline mode and sync use the default database.

**A database per request.** Register a resolver at boot. It runs once per request and binds `ctx.db` to the database it names, nested `ctx.runQuery` / `ctx.runMutation` calls included. Derive the name from what you can verify (a session), never from a name the client sent.

```ts
// server.ts, or a module it imports
import DB from "mogobase/db"

DB.setRequestResolver(async ({ headers }) => {
  const session = await sessionOf(headers.get("cookie"))
  return session ? `tenant_${session.tenantId}` : null // null keeps MONGO_DB
})
```

A resolver that throws fails the request with `DB resolver threw …`.

**Collections that live in one database.** A watch listens in the database the request resolved to. A collection kept in one place whatever the tenant (users, reference tables) must be watched there, or its live queries never re-run. Say where, in order of precedence:

- on the watch: `ctx.watch(model, filter, { dbName: "identity" })`;
- for every socket: `attachMogobaseWebSocket(server, "/ws", { watchDatabaseFor: (model) => (SHARED.includes(model) ? process.env.MONGO_DB : null) })`;
- on the model: `defineModel(name, schema, { databases: ["identity"] })`, a single home.

The handler still reads it from there itself, with `ctx.useDatabase(name)`.

**Another database on the same cluster:** `ctx.useDatabase(name)` returns a view with the same models. Indexes are built the first time a model is used there, and in a mutation, writes are stamped and validated as on `ctx.db`.

```ts
mutation("createPost", {
  args: v.object({ title: v.string() }),
  handler: async ({ title }, { useDatabase }) => {
    await useDatabase("archive").model("posts").insertOne({ title })
  },
})
```

**Another cluster.** Register it at boot, then use `ctx.useRawDatabase(name)`. It returns the driver's own `Db`: no stamping, no validation, no models. Connections are pooled per URI and opened on first use.

```ts
DB.registerDatabase("analytics", { uri: process.env.ANALYTICS_MONGO_URI!, dbName: "analytics" })

query("recentEvents", {
  args: v.object({}),
  handler: async (_a, { useRawDatabase }) => {
    const analytics = await useRawDatabase("analytics")
    return analytics.collection("events").find({}).sort({ ts: -1 }).limit(50).toArray()
  },
})
```

## Live queries another app owns

An app without a database can show another app's live queries, in the name of the person at the browser. Its browsers and hooks change nothing: its own server passes each query on (since 4.3.0).

```ts
// The owner: the app with the database and the handlers
attachMogobaseWebSocket(server, "/ws-remote", {
  authorize: async (token) => {
    const pass = await verifyPass(token) // null refuses (401), a throw is an outage (503)
    return pass && {
      id: `${pass.org}/${pass.userId}`, // who, and where: everything that decides what they may see
      expiresAt: pass.expiresAt,
      allow: (name) => REMOTE_QUERIES.has(name),
      run: (fn) => caller.run(pass, fn), // an AsyncLocalStorage, around every run
    }
  },
})

// The relay: the app without one (it needs no MongoDB)
import { attachMogobaseRelay } from "mogobase/relay"

attachMogobaseRelay(server, "/ws", {
  accept: async (req) => { // asked again before every token
    const session = await sessionOf(req.headers.cookie)
    if (!session) return null
    const orders = { url: "wss://orders.internal/ws-remote", token: () => passFor(session) }
    return (name) => (name.startsWith("orders.") ? orders : null)
  },
})
```

Tokens are renewed on the open connection, an owner that restarts shows no error, and one that refuses the person ends their live queries. The `mogobase dev` server does not support this. See the [remote guide](src/mcp/guides/remote.md).

## Configuration

| Environment variable | Default | Purpose |
| --- | --- | --- |
| `MONGO_URI` | `mongodb://localhost:27017` | MongoDB connection string |
| `MONGO_DB` | `mogobase` | Default database. Set it per app. |
| `MOGOBASE_PORT` | `4000` | Port of the standalone `mogobase dev` server |
| `MOGOBASE_HOST` | `127.0.0.1` | Address `mogobase dev` listens on |
| `NEXT_MOGOBASE_URL` / `MOGOBASE_URL` | *(same origin)* | Base URL of a mogobase server on another origin, such as `https://api.example.com` (no path): the hooks' live queries connect to its `/ws`, and mutations post to its `/api/handlers`. |

A browser only sees `NEXT_MOGOBASE_URL` / `MOGOBASE_URL` where the bundler inlines them. Next.js inlines `NEXT_PUBLIC_*` variables and those listed under `env` in `next.config`, so list it there. The sync engines read it only outside a browser, as a whole WebSocket URL (`wss://api.example.com/ws`); for sync in a browser, pass `syncOptions.wsUrl`.

Every other option, with its default and how to choose a value, is in the [configuration guide](src/mcp/guides/configuration.md). That covers `attachMogobaseWebSocket`'s options (`allowedOrigins`, `maxSubscriptionsPerSocket`, `maxPayload`, `refetchDebounceMs`, …), `defineModel`'s, `ctx.watch`'s, the `DB`'s and the client's. For an app signed in by cookie, set `allowedOrigins`.

## Scaling and known limits

Each Node process opens **one shared change stream per (database, model)** that has live queries, whatever the number of sockets. Each change is matched against every subscriber's filter in JavaScript. Re-runs are debounced per subscription: `refetchDebounceMs` defaults to 100 ms, and a burst of changes still re-runs at least every `refetchMaxWaitMs` (1000 ms). Each open stream holds a pooled connection, so size the driver's `maxPoolSize` above (watched models × databases).

Options that cut the work, all opt-in:

- `ctx.watch(model, filter, { ignoreFields: [...] })` skips updates that touched only those fields, such as a cron's stamps.
- `attachMogobaseWebSocket(server, "/ws", { serverSideWatchFilters: true })` puts the subscribers' filters into each shared stream's `$match`, so MongoDB never sends changes no subscriber matches.
- `streamFields: { model: ["field", …] }` has MongoDB send a model's changes with only the fields its watch filters read.

The [scaling guide](src/mcp/guides/scaling.md) covers pool sizing, backpressure and rough capacity estimates (estimates, not benchmarks).

Known limits:

- **Per process.** N processes open N times the streams. There is no cross-process layer (such as Redis pub/sub).
- **Filter operators.** The shared stream matches `$eq`, `$ne`, `$gt`, `$gte`, `$lt`, `$lte`, `$in`, `$nin`, `$exists`, `$and`, `$or`, `$nor` and `$not` itself. A watch filter using another operator (`$expr`, `$elemMatch`, …) or a non-`$match` stage gets a change stream of its own, up to `maxOwnStreams`; past that, it shares the collection's stream unfiltered. Patterns (`$regex`) are left out of a shared stream's filter, which only widens it: more re-runs, never more data, since the handler decides what is sent. A watch using `$where`, `$text` or `$near` watches its whole collection.
- **Hot shared queries.** A query with N subscribers runs its handler N times per change. There is no result cache or request collapsing.
- **Sync** stays on the default database; multi-tenant sync is not supported.

## Package entry points

| Import | Use from | Contents |
| --- | --- | --- |
| `mogobase/runtime` | handler files (isomorphic) | `query`, `mutation`, `internalQuery`, `internalMutation`, `defineModel`, `v`, `filterClientFields`, `isServer`, `isClient`, `MongoPaging` (cursor pages, on the server and offline) |
| `mogobase/provider` (or `mogobase`) | client | `MogobaseProvider`, `useMogobase` |
| `mogobase/hooks` | client | `useQuery`, `useMutation`, `usePaginatedQuery`, the same hooks the installer copies |
| `mogobase/server` | server only | `attachMogobaseWebSocket`, `runQuery` / `runMutation` for the route, `SyncPolicy` and other types |
| `mogobase/server/sync` | server only | `pullChanges`, `pushChanges`, `streamChanges`, for the HTTP fallback or your own transport |
| `mogobase/server/powersync` | server only | `createPowerSyncHandler`, for native apps over PowerSync (trial) |
| `mogobase/relay` | server only | `attachMogobaseRelay`, for an app that passes live queries to another. Needs no MongoDB. |
| `mogobase/db` | server only | The `DB` singleton, `Id`, `buildFilters`, `DataLoaderGenerate` |
| `mogobase/client-db` | client only | Deprecated. The RxDB store, to pass as `clientDB`. Needs `rxdb`. |
| `mogobase/client-db/watermelon` | client only | Deprecated. The WatermelonDB store, to pass as `clientDB`. Needs `@nozbe/watermelondb`. |
| `mogobase/sync-types` | isomorphic | Sync wire types: `SyncDoc`, `SyncOptions`, `SyncHandle` |

Prefer `mogobase/runtime` for anything that may run in the browser.

## CLI

- `mogobase install` copies the hooks, routes and `server.ts` into your project (see [Installation](#installation)). It overwrites them, so to refresh files you have changed, follow the [upgrading guide](src/mcp/guides/upgrading.md) instead.
- `mogobase dev` runs a standalone dev server (Hono) on `127.0.0.1:4000` that loads `./mogobase/*.ts`, for when you don't run Next.js.
- `mogobase generate swift | kotlin | streams --out <folder>` writes a native app's typed client, or PowerSync's config (trial, see the [native guide](src/mcp/guides/native.md)).
- `mogobase mcp` starts the bundled MCP server over stdio.

## AI assistants (MCP)

mogobase ships a [Model Context Protocol](https://modelcontextprotocol.io) server, so AI coding assistants (Claude Code, Claude Desktop, Cursor, …) can set up, inspect and extend a mogobase project from its guides instead of guessing.

With Claude Code, from the project root:

```bash
claude mcp add mogobase -- npx -y mogobase mcp
```

With any other MCP client (`.mcp.json`, `claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "mogobase": {
      "command": "npx",
      "args": ["-y", "mogobase", "mcp"]
    }
  }
}
```

The server works on the project in the client's working directory.

| Tool | Purpose |
| --- | --- |
| `mogobase_check_setup` | Reports what is wired up and what is missing: project type, `server.ts`, the route, the provider mount, handler files, env vars, scripts and dependencies. Call it first. |
| `mogobase_install` | The same scaffolding as `npx mogobase install`. Overwrites files: check first. |
| `mogobase_list_handlers` | Every `query` / `mutation` / `internalQuery` / `internalMutation` in `./mogobase/*.ts`, with file and line. |
| `mogobase_list_models` | Every `defineModel(...)` call in the handler files. |
| `mogobase_inspect_handler` | About 30 lines of source around a handler, by name (`internal.*` accepted). |

Prompts:

- `setup-mogobase` walks the onboarding: check the setup, read the guides, propose the changes, and ask before installing.
- `upgrade-mogobase` walks an upgrade through the upgrading guide. It fixes each breaking change and proposes the optional steps without applying them unasked.

The guides below are served as resources at `mogobase://guide/<name>`.

## Documentation

| Guide | What it covers |
| --- | --- |
| [overview](src/mcp/guides/overview.md) | What mogobase is and the shape of a Next.js setup |
| [setup](src/mcp/guides/setup.md) | Installing and wiring up a Next.js App Router project, step by step |
| [handlers](src/mcp/guides/handlers.md) | `query`, `mutation`, internal handlers, `ctx`, `ctx.watch` filters, isomorphic pagination |
| [models](src/mcp/guides/models.md) | `defineModel`, schemas, indexes, `ObjectId`, `DataLoader`, `buildFilters`, time-series |
| [hooks](src/mcp/guides/hooks.md) | `useQuery`, `useMutation`, `usePaginatedQuery`, sockets and reconnects |
| [provider](src/mcp/guides/provider.md) | `MogobaseProvider`: modes, the handlers loader, signing in and out |
| [offline-backends](src/mcp/guides/offline-backends.md) | The RxDB and WatermelonDB stores (deprecated) and how they differ |
| [sync](src/mcp/guides/sync.md) | Local-first sync: setup, security model, conflicts, limits |
| [remote](src/mcp/guides/remote.md) | Live queries another app owns: `authorize` and the relay |
| [native](src/mcp/guides/native.md) | Swift and Kotlin apps over PowerSync, with `mogobase generate` (trial) |
| [configuration](src/mcp/guides/configuration.md) | Every option, environment variable and default |
| [scaling](src/mcp/guides/scaling.md) | The shared change streams, debounce, backpressure, pool sizing, capacity |
| [protocol](src/mcp/guides/protocol.md) | Every `/ws` message and frame, for writing your own client |
| [troubleshooting](src/mcp/guides/troubleshooting.md) | Common errors and how to fix them |
| [upgrading](src/mcp/guides/upgrading.md) | Each release's breaking changes and optional steps, with how to find and apply them |

## Upgrading

Each release's changes are in [CHANGELOG.md](CHANGELOG.md). The [upgrading guide](src/mcp/guides/upgrading.md) gives, for each change, a search that finds it in your app, the fix, and what to check. An AI assistant can walk it for you with the `upgrade-mogobase` MCP prompt. Do not re-run `npx mogobase install` to refresh files: it overwrites your changes.

## Contributing

Bug reports and pull requests are welcome on [GitHub](https://github.com/samesametech/mogobase).

```bash
git clone https://github.com/samesametech/mogobase.git
cd mogobase
npm install
npx tsc --noEmit   # type-check
npm test           # unit tests, then integration tests against a throwaway MongoDB replica set
npm run build
```

The integration tests download a MongoDB binary on their first run (through `mongodb-memory-server`). A bug fix should come with a test that fails without it.

## Security

Please do not report security vulnerabilities in public issues. Report them privately through GitHub's [private vulnerability reporting](https://github.com/samesametech/mogobase/security/advisories/new).

## License

[MIT](LICENSE) © SameSame Tech Team
