"use client"
// <MogobaseProvider online clientDB handlers sync> — runtime flag + handler bootstrap for hooks.
// Written with React.createElement to avoid JSX (tsconfig.jsxImportSource is hono/jsx).

import * as React from "react"

import type { SyncHandle, SyncOptions } from "./sync-types"
import { setLiveSession } from "../runtime/liveSession"

export type { SyncHandle, SyncOptions } from "./sync-types"

// Structural type for the offline client DB. Defined here so importing the type
// does NOT pull rxdb / watermelon into the bundle. The concrete backend modules
// (`mogobase/client-db`, `mogobase/client-db/watermelon`) export richer types
// for consumers that want them. Parameters use `any` (not `unknown`) so concrete
// backends with stricter signatures (Mongo IndexDescription[], etc.) satisfy
// this contract — function parameters are contravariant under strict checks.
export type MogobaseClientDB = {
  connect: (dbName?: string) => Promise<any>
  defineModel: (name: string, schema?: any, indexes?: any) => Promise<any> | any
  model: (name: string) => any
  observeChanges: (name: string) => {
    subscribe: (fn: () => void) => { unsubscribe: () => void }
  }
  startSync?: (options?: SyncOptions) => Promise<SyncHandle>
  stopSync?: () => Promise<void>
}

export type MogobaseContextValue = {
  online: boolean
  sync: boolean
  ready: boolean
  clientDB: MogobaseClientDB | null
  // Optional, so a context built by hand (a test, a wrapper) still type-checks; undefined is the default, off.
  sharedSocket?: boolean
}

export const MogobaseContext = React.createContext<MogobaseContextValue | null>(null)

export function useMogobase(): MogobaseContextValue {
  const ctx = React.useContext(MogobaseContext)
  if (!ctx) {
    throw new Error("[mogobase] MogobaseContext not found — wrap your app in <MogobaseProvider>.")
  }
  return ctx
}

export type MogobaseProviderProps = {
  online: boolean
  // Async loader that registers handlers on the runtime singleton. Typical:
  //   handlers={() => import("@/mogobase")}
  handlers?: () => Promise<unknown>
  // Optional custom DB name for the offline store.
  dbName?: string
  // Required when online={false} OR sync={true}. Import from "mogobase/client-db"
  // (RxDB) or "mogobase/client-db/watermelon" (WatermelonDB) and pass the
  // default export.
  clientDB?: MogobaseClientDB
  // When true (and online), hooks read/write through clientDB and a background
  // engine continuously replicates between clientDB and MongoDB. Requires
  // `clientDB` to be provided. Memoize `syncOptions` (or pass a stable
  // reference) — it's part of the boot effect's dep array.
  sync?: boolean
  syncOptions?: SyncOptions
  // Who is signed in: a user or session id, null when signed out, undefined while not known. A socket
  // keeps its handshake's cookies, so a change reconnects every mogobase socket, in every tab.
  session?: string | number | null
  // true: a tab's live queries share one socket (4.2.0; pass `session` with it). Default: a socket per live query.
  sharedSocket?: boolean
  children?: React.ReactNode
}

let warnedSession = false

// Bundlers replace `process.env.NODE_ENV` in the source; left as is with no `process`, it stays quiet.
function production(): boolean {
  try {
    return process.env.NODE_ENV === "production"
  } catch {
    return true
  }
}

/** The development warning for a shared tab socket (it outlives screens) with no `session` to reconnect it on a logout. */
export function missingSessionWarning(p: { online: boolean; sync?: boolean; sharedSocket?: boolean; hasSession: boolean }): string | undefined {
  // In sync mode the hooks read the client DB: there is no live-query socket to share.
  if (!p.online || p.sync || p.hasSession || p.sharedSocket !== true) return undefined
  return (
    "[mogobase] With sharedSocket, a tab's live queries share one WebSocket, which outlives screens and keeps its handshake's cookies: " +
    "pass <MogobaseProvider session={loading ? undefined : (user?.id ?? null)}> so a logout or a login reconnects it " +
    "(session={null} in an app without logins). " +
    "See mogobase://guide/provider."
  )
}

export function MogobaseProvider(props: MogobaseProviderProps): React.ReactElement {
  const { online, handlers, dbName, clientDB, sync, syncOptions, session, sharedSocket = false, children } = props
  const useClientDB = !online || (online && !!sync)
  const [ready, setReady] = React.useState<boolean>(useClientDB ? false : true)
  const [resolvedDB, setResolvedDB] = React.useState<MogobaseClientDB | null>(null)
  const syncHandleRef = React.useRef<SyncHandle | null>(null)

  React.useEffect(() => {
    let cancelled = false
    async function boot() {
      if (online && !sync) {
        setReady(true)
        return
      }
      if (!clientDB) {
        throw new Error(
          "[mogobase] <MogobaseProvider> requires a `clientDB` prop when offline " +
            "or when `sync={true}`. Import from 'mogobase/client-db' (RxDB) or " +
            "'mogobase/client-db/watermelon' (WatermelonDB) and pass it as the prop."
        )
      }
      await clientDB.connect(dbName)
      if (handlers) await handlers()
      // Apply any models registered via runtime.defineModel() in handler files.
      await defineRegisteredModels(clientDB)
      if (cancelled) return
      setResolvedDB(clientDB)
      setReady(true)

      if (online && sync) {
        if (typeof clientDB.startSync !== "function") {
          throw new Error(
            "[mogobase] sync={true} requires a clientDB that implements startSync(). " +
              "RxDB and WatermelonDB backends both support sync."
          )
        }
        try {
          const handle = await clientDB.startSync(syncOptions || {})
          if (cancelled) {
            await handle.cancel().catch(() => {})
          } else {
            syncHandleRef.current = handle
          }
        } catch (err) {
          console.error("[mogobase] startSync failed:", err)
        }
      }
    }
    setReady(useClientDB ? false : true)
    boot().catch((err) => {
      console.error("[mogobase] boot failed:", err)
    })
    return () => {
      cancelled = true
      const h = syncHandleRef.current
      syncHandleRef.current = null
      if (h) {
        h.cancel().catch(() => {})
      }
    }
  }, [online, sync, handlers, dbName, clientDB, syncOptions, useClientDB])

  React.useEffect(() => setLiveSession(session), [session])

  const hasSession = "session" in props
  React.useEffect(() => {
    if (warnedSession || production()) return
    const warning = missingSessionWarning({ online, sync, sharedSocket, hasSession })
    if (!warning) return
    warnedSession = true
    console.warn(warning)
  }, [online, sync, sharedSocket, hasSession])

  const value = React.useMemo<MogobaseContextValue>(
    () => ({ online, sync: !!sync, ready, clientDB: resolvedDB, sharedSocket }),
    [online, sync, ready, resolvedDB, sharedSocket]
  )

  return React.createElement(MogobaseContext.Provider, { value }, children)
}

export default MogobaseProvider

/**
 * Define every model registered through runtime.defineModel() on the client DB — once each, from
 * its merged definition (latestModelDefs: each field from the latest definition that set it, a
 * definition without a schema keeping the earlier one's), as the server builds it. Every raw
 * definition used to be replayed, so a later one without a schema (a file that only opts the
 * model into sync) gave the client a timestamps-only schema and dropped its decimal fields.
 */
export async function defineRegisteredModels(clientDB: Pick<MogobaseClientDB, "defineModel">): Promise<void> {
  const { latestModelDefs, indexEnvelope } = await import("../runtime/models")
  for (const m of latestModelDefs()) {
    await clientDB.defineModel(m.name, m.schema, indexEnvelope(m))
  }
}
