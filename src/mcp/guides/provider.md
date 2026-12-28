# MogobaseProvider

The provider supplies the runtime mode flag and (in offline mode) the client DB to every hook.

## Import

```ts
import MogobaseProvider, { useMogobase } from "mogobase/provider"
```

## Props

| Prop | Type | Purpose |
|---|---|---|
| `online` | `boolean` (required) | When `true`, hooks use HTTP + WebSocket. When `false`, hooks run handlers against `clientDB`. |
| `handlers` | `() => Promise<unknown>` | Async loader that triggers handler registration. Typically `() => import("@/mogobase")`. Required for offline mode; optional for online (the server already loaded handlers). |
| `dbName` | `string` | Custom DB name for the offline store. Defaults to backend-specific default. |
| `clientDB` | `MogobaseClientDB` | **Required when `online={false}` OR when `sync={true}`.** The offline-store singleton — import from `mogobase/client-db` (RxDB) or `mogobase/client-db/watermelon` (WatermelonDB) and pass the default export. The provider holds zero references to either backend module, so consumers that never pass `clientDB` ship neither package's code. |
| `sync` | `boolean` | When `true` (and `online={true}`), enables local-first mode: hooks always go through `clientDB`, and a background engine continuously replicates between `clientDB` and the server. See the **Sync Mode (Local-First)** guide for the full wire protocol and limitations. |
| `syncOptions` | `SyncOptions` | Configuration for the sync engine: `wsUrl`, `getAuth`, `models`, `conflictResolver`, `batchSize`. **Memoize this object** — it's part of the boot effect's dep array and an inline `{}` will tear down + restart sync on every render. |
| `session` | `string \| number \| null` | Who is signed in: a user or session id, `null` when signed out, `undefined` while your auth state loads (ignored: report `null`, not `undefined`, when signed out). A WebSocket keeps the cookies of its handshake, so when this changes every mogobase socket reconnects (live queries and sync, in every tab of the origin). Pass it whenever live queries or sync run under a login: see **Signing in and out**. |
| `sharedSocket` | `boolean` (default `false`) | `true`: a tab's live queries share one WebSocket, each a `sid` subscription on it (4.2.0; pass `session` with it). `false`: a socket per live query, as before. |

## Online-only setup

No offline backend, no extra installs. `rxdb` and `@nozbe/watermelondb` stay out of `node_modules`.

```tsx
// app/providers.tsx
"use client"
import MogobaseProvider from "mogobase/provider"

export default function Providers({ children }: { children: React.ReactNode }) {
  return <MogobaseProvider online={true}>{children}</MogobaseProvider>
}
```

```tsx
// app/layout.tsx
import Providers from "./providers"

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body><Providers>{children}</Providers></body>
    </html>
  )
}
```

## Online + offline (RxDB, deprecated)

```tsx
"use client"
import MogobaseProvider from "mogobase/provider"
import RxClientDB from "mogobase/client-db"
import { useEffect, useState } from "react"

export default function Providers({ children }: { children: React.ReactNode }) {
  const [online, setOnline] = useState<boolean>(
    typeof navigator === "undefined" ? true : navigator.onLine
  )
  useEffect(() => {
    const up = () => setOnline(true)
    const down = () => setOnline(false)
    window.addEventListener("online", up)
    window.addEventListener("offline", down)
    return () => {
      window.removeEventListener("online", up)
      window.removeEventListener("offline", down)
    }
  }, [])

  return (
    <MogobaseProvider
      online={online}
      clientDB={RxClientDB}
      handlers={() => import("@/mogobase")}
    >
      {children}
    </MogobaseProvider>
  )
}
```

Install: `yarn add rxdb`.

## Online + offline (WatermelonDB, deprecated)

```tsx
"use client"
import MogobaseProvider from "mogobase/provider"
import WatermelonClientDB from "mogobase/client-db/watermelon"

export default function Providers({ children }: { children: React.ReactNode }) {
  return (
    <MogobaseProvider
      online={true /* or a network-aware boolean */}
      clientDB={WatermelonClientDB}
      handlers={() => import("@/mogobase")}
    >
      {children}
    </MogobaseProvider>
  )
}
```

Install: `yarn add @nozbe/watermelondb`.

## Local-first with continuous sync

```tsx
"use client"
import MogobaseProvider from "mogobase/provider"
import RxClientDB from "mogobase/client-db"

const syncOptions = {} // module-scope — must be a stable reference

export default function Providers({ children }: { children: React.ReactNode }) {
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

Reads always come from the local store; writes are forwarded to MongoDB
asynchronously, and server changes are pushed back live. See the **Sync Mode**
guide for the wire protocol, conflict resolution, and known limitations.

## Signing in and out

A WebSocket carries the cookies its handshake sent for as long as it stays open. With `sharedSocket`, a tab's live queries share one socket that outlives any one screen, so after a logout and a login in the same tab, without a page load, new live queries would run on a socket opened under the previous login; the sync engines' socket, and a live query kept mounted across the login, do the same in any mode. Tell mogobase who is signed in:

```tsx
const { user, loading } = useAuth() // your auth library
return (
  <MogobaseProvider online={true} session={loading ? undefined : (user?.id ?? null)}>
    {children}
  </MogobaseProvider>
)
```

- When `session` changes from one known value to another (a login, a logout, an account switch), every mogobase socket closes and reconnects with the tab's cookies as they are now, and sends its live queries and sync subscription again. Until their answers come, live queries show no rows (4.3.0). The origin's other tabs, which share the cookies, are told over a `BroadcastChannel` and reconnect too. A tab whose own auth state then reports the same session reconnects once more (its own report is authoritative: another tab's may be stale); no other tab does. A tab reporting the session it reported before, after another tab changed it (a silent re-login after another tab's logout), reconnects too.
- `undefined` means "not known": a loading auth state, ignored whenever it comes, so a refetch or a token refresh that briefly reloads it reconnects nothing. Report `null` when signed out: `session={user?.id}` turns `undefined` on a logout, and that logout is missed.
- The first known value does not reconnect this tab (its sockets already carry its cookies) unless another tab told it a different one, and it is told to the other tabs: a login that loaded this page changed theirs. So report the real value from the start: `user?.id ?? null` without the loading check reports `null` first, and every other open tab reconnects twice.
- In development, a provider with `sharedSocket` and no `session` prop warns once in the console. Pass `session={null}` in an app without logins.
- Outside React (a logout handler that redirects), call `setLiveSession(null)` from `mogobase/runtime` before the redirect.
- A full page load (`window.location.href = "/login"`) opens fresh sockets anyway.
- The server still checks every run against the socket's handshake headers, so a session your auth store revoked is refused there. A stateless token (a signed cookie, a JWT) stays valid until it expires, which is why the socket must reconnect.
- Sync's local store and its checkpoints are not cleared on a session change: after one, the new user would see the previous user's local rows and pull only past the previous user's checkpoint. In sync mode key `dbName` on the user (`` dbName={`app-${user.id}`} ``) and do a full page load on login and logout — `clientDB.connect()` keeps the database it first opened for the page's lifetime.

## Boot sequence

When `online={false}` the provider:

1. Throws if `clientDB` is missing — message points at `mogobase/client-db` and `mogobase/client-db/watermelon`.
2. Calls `clientDB.connect(dbName)`.
3. Calls your `handlers()` loader (which imports `./mogobase/*.ts` and registers all handlers via `mogobase/runtime`).
4. Replays the model registry (`getModels()` from `mogobase/runtime`) into `clientDB.defineModel(...)`.
5. Sets `ready: true` and exposes `clientDB` via `useMogobase().clientDB`.

Online mode is instant — `ready: true` immediately; the provider never touches an offline backend.

## Toggle at runtime

Changing the `online` prop re-runs the boot effect. Going online → offline remounts the offline-store subscriptions; going offline → online closes them. Hook consumers don't need to handle this themselves. Pass the same `clientDB` reference across renders so React's dep array doesn't churn.

## Why caller-injected `clientDB`?

Bundlers (Webpack, Turbopack, Vite) treat literal-string dynamic-import targets as known chunks and walk into them at build time. If the provider tried to choose a backend at runtime — e.g. `await import("./db/watermelon")` — the bundler would still resolve `@nozbe/watermelondb` during the build, forcing every consumer to install it. By moving the import into the consumer's own code, only the backend you actually pass is in the bundle, and only its peer package is in your `package.json`.

## Gotchas

- **Must be a client component** — the file has `"use client"` at the top. React context doesn't cross the RSC boundary.
- **Handlers loader must be stable** — changing the `handlers` prop on every render will re-trigger boot. Define it at module scope or inline (inline is fine since `() => import("@/mogobase")` is a new function but the `import()` is cached).
- **Stable `clientDB` reference** — pass the imported singleton directly. Don't wrap it in `useMemo` per-render or construct a new object each render; the dep array would invalidate every commit.
- **SSR-safety**: `useMogobase()` throws if no provider is found. Don't call hooks in server components — wrap in client components only.
- **Missing `clientDB` when offline** — throws `[mogobase] <MogobaseProvider online={false}> requires a 'clientDB' prop. …` with a fix-it hint.
