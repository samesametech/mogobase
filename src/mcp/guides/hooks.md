# React Hooks: useQuery, useMutation, usePaginatedQuery

Hooks are copied into your project via `mogobase install` (to `@/hooks` or `./hooks`). They're templates — feel free to edit. Re-exported as a barrel `@/hooks/index.ts` so:

```ts
import { useQuery, useMutation, usePaginatedQuery } from "@/hooks"
```

## useQuery

```tsx
"use client"
import { useQuery } from "@/hooks"

export function TodoList() {
  const { data, loading, error } = useQuery("listTodos", {})
  if (loading) return <p>Loading…</p>
  if (error) return <p>Error: {error.message}</p>
  return <ul>{data?.map(t => <li key={t._id}>{t.title}</li>)}</ul>
}
```

**Online mode**: opens a WebSocket to `/ws` on `window.location.origin` (with `<MogobaseProvider sharedSocket>`, subscribes on the tab's one socket instead, each live query a `sid` on it; see **Sockets and reconnects**), sends `{ type: "query", name: "listTodos", args: {} }` (with a `sid` on the tab socket), receives a `QueryResult`, and re-runs the handler on every matching change-stream event. Each re-run replaces `data` wholesale. For cursor-paginated results, use `usePaginatedQuery` instead.

**Offline mode**: runs the handler directly against `clientDB` and re-runs on `clientDB.observeChanges(collectionName)` events.

Args are deep-compared between renders — changing `args` re-subscribes.

## useMutation

```tsx
"use client"
import { useMutation } from "@/hooks"
import { useState } from "react"

export function CreateTodo() {
  const [title, setTitle] = useState("")
  const { mutate, loading } = useMutation("createTodo")
  return (
    <form onSubmit={async (e) => {
      e.preventDefault()
      await mutate({ title })
      setTitle("")
    }}>
      <input value={title} onChange={e => setTitle(e.target.value)} />
      <button disabled={loading}>Add</button>
    </form>
  )
}
```

**Online mode**: POSTs to `/api/handlers`.
**Offline mode**: runs the mutation against `clientDB`.

## usePaginatedQuery

For cursor-paginated queries (handler uses `PaginationQueryArgs`):

```tsx
"use client"
import { usePaginatedQuery } from "@/hooks"

export function Feed() {
  const { results, loadNext, hasNext, loadPrevious, hasPrevious, isLoading } =
    usePaginatedQuery(
      "listPosts",
      { authorId },
      { pageSize: 20, sortAscending: false }
    )
  return (
    <>
      {results.map(p => <article key={p._id}>{p.title}</article>)}
      {hasNext && <button onClick={loadNext} disabled={isLoading}>Load more</button>}
    </>
  )
}
```

### Protocol (online)

When any `ctx.watch(...)`-registered collection emits a change-stream event, the server re-reads the currently loaded window — **up to `maxRerunRows` rows (default 1000, never below the first page)** — and pushes a fresh `PaginatedQueryResult`. It reads the window in pages of at most 300 rows (mongo-cursor-pagination's `MAX_LIMIT`), walking the `next` cursor, so a list scrolled past 300 rows keeps every row; your handler runs once per page. The client replaces `results` wholesale. This matches `useQuery`'s semantics — pagination just scopes the result set. **Cost:** a re-run is one handler call per 300 re-read rows, run one after another (each page needs the previous page's cursor), and ships every re-read row. **Past the cap** (`attachMogobaseWebSocket(server, "/ws", { maxRerunRows })`): the re-run answers with the first `maxRerunRows` rows and `hasNext: true`, so a client scrolled to 3,000 rows sees its list shrink to 1,000 on the next change — a scroll jump if it was looking past row 1,000 — and `loadNext` continues from row 1,000. A window that grew **upward** past the cap (`loadPrevious` over 1,000 rows above where it started) keeps the 1,000 rows nearest where it started, with `hasPrevious: true`, and `loadPrevious` continues from there: finding its first rows would mean reading every row above them, which is the cost the cap exists to bound. That bounds a change's cost at ceil(1000 / 300) = 4 handler calls and 1,000 rows whatever a client loaded; without it the loaded window, which a client grows at will with `loadNext`, set the cost of every write. `maxRerunRows: Infinity` restores the uncapped re-read. For long lists, a virtualized view that keeps its scroll anchor by row id handles the shrink best. Keep busy collections' lists short, use `ignoreFields` to skip writes the list does not show, or narrow the watch.

Client → server:

| Frame | When |
|---|---|
| `{ type: "paginated-query", name, args: { ...args, paginationOpts }, sid }` | First mount or when `args` / `pageSize` change. |
| `{ type: "paginated-query-load-next", sid }` | `loadNext()` — appends the next page using the stored next cursor. |
| `{ type: "paginated-query-load-previous", sid }` | `loadPrevious()` — prepends the previous page. |

Server → client:

| Frame | Contains |
|---|---|
| `PaginatedQueryResult` | `data` with `{ results, hasNext, hasPrevious, next, previous }`. Emitted on initial subscribe **and** on every subsequent watched change. Replaces the whole displayed result set. |
| `PaginatedQueryPage` | `{ direction: "next" \| "previous", data: { results, hasNext \| hasPrevious } }` — result of a subsequent load. |

The server tracks `loadedCount` per subscription and re-reads that many rows on refetches (up to `maxRerunRows`), so scrolled-through pages stay visible after a live refresh as long as the window is within the cap. Concurrent `loadNext`/`loadPrevious` and live refetches are serialized on a per-subscription promise chain, so client frames never arrive out of order.

**Request ids (`rid`).** Any request frame above (and `{ type: "query" }`) may carry `rid` — a string of at most 200 characters, or a number. The server echoes it on the answers: the request's own answer, and every re-run after it, carry the rid that was current when that run **started**; a load message's `rid` becomes the subscription's current one. So after a write, a client that re-asks with a new `rid` can tell the answer it asked for (new `rid`, read after the request arrived) from one already in flight (older `rid`, possibly read before the write), and clear a "stale" mark only on the former. A client that sends no `rid` gets frames without one. On the shared tab socket the bundled hooks send a fresh `rid` with every subscribe (their loads carry the current one) and drop any frame answering an earlier send of the same `sid`; with `sharedSocket={false}` they send none.

### TanStack Virtual compatibility

`isLoading` only flips `true` on user-initiated ops (initial subscribe, `loadNext`, `loadPrevious`) — background live refetches leave it `false`. This preserves the canonical infinite-scroll guard:

```tsx
const parentRef = useRef<HTMLDivElement>(null)
const virtualizer = useVirtualizer({
  count: results.length,
  getScrollElement: () => parentRef.current,
  estimateSize: () => 120,
  getItemKey: (i) => results[i]?._id ?? i,
})

const virtualItems = virtualizer.getVirtualItems()
const lastItem = virtualItems[virtualItems.length - 1]

useEffect(() => {
  if (!lastItem) return
  if (lastItem.index >= results.length - 1 && hasNext && !isLoading) {
    loadNext()
  }
}, [lastItem, results.length, hasNext, isLoading, loadNext])
```

Pass `getItemKey: (i) => results[i]?._id` to keep virtualizer row positions stable across refetches. The server returns results in the same sort order (as defined by the handler's `MongoPaging.find` call) on every refetch.

### Protocol (offline)

In offline mode the hook runs the handler directly against `clientDB`, uses returned cursors for `loadNext` / `loadPrevious`, and re-runs the page fetch whenever any watched collection fires `observeChanges`. Unlike the online path, offline refetches are always scoped to the initial `pageSize` — the loaded window is not preserved offline, so scrolled-through pages collapse back to a single page on any watched change. Preserving scroll position is the consumer's job.

## Sockets and reconnects

- **A socket per live query**, by default: each `useQuery` / `usePaginatedQuery` opens its own, closed when the component unmounts.
- **One socket per tab** (4.2.0, opt-in: `<MogobaseProvider sharedSocket>`, with `session`). The first live query opens it; each `useQuery` / `usePaginatedQuery` is a `sid` subscription on it, unsubscribed when the component unmounts. A tick's subscribes and unsubscribes (React runs a commit's cleanups and mounts in one) go out together at its end: the unsubscribes first, then the subscribes; a query unmounted and mounted again with the same arguments in that tick (React Strict Mode, a route change between screens sharing it, in any mount order) keeps its `sid` and is asked again on it, which the server replaces in place, so the new component gets its own answer — and Strict Mode's first mount sends one subscribe. The socket closes 5 s after the tab's last live query unmounts, which rides out a remount (Strict Mode, a route change). Without `sharedSocket`, each hook keeps a socket of its own.
- **Reconnects.** A socket that closes on its own (a deploy, a proxy cutting an idle connection, the network) reconnects after 0.5–1 s, then waits up to twice as long each time, to 15–30 s: each wait is random between half and all of 1 s doubling to 30 s, so tabs a deploy dropped together come back apart. Failures are forgotten once a socket stays up 10 s. While the browser reports offline it waits for the network, trying anyway at the longest wait (15–30 s), since `navigator.onLine` can be wrong; a tab coming back online reconnects at once, and one coming back into view or a new live query mounting does too (at most once a second). On the new socket every live query is sent again; the server runs each handler afresh, so a reconnect is also a refetch. A paginated query comes back as its first page.
- **Sessions.** When the provider's `session` changes, every socket reconnects at once, in every tab, so none keeps the previous login's cookies (provider guide, **Signing in and out**), and every live query is as while loading until its new answer comes (4.3.0: the previous person's rows stayed).
- **The subscription cap** (with `sharedSocket`). A tab's live queries count together toward the server's `maxSubscriptionsPerSocket` (default 32). Past it, a live query waits, with a console warning once per wait (`Too many subscriptions on this socket …: <name> waits for a place, trying again at most every 4 s`), and gets in as soon as another live query of the tab that held a place unmounts or is ended by a failed run (else it retries at most every 4 s — 0.5–1 s, 1–2 s, then 2–4 s — since the server frees a place whose run was still going without telling the client; a refusal of that early try does not lengthen its wait). A live query unmounted while its handler or its watches are still running keeps its place on the server until they finish (at most 15 s), so on a route change away from a slow screen the two screens' queries can briefly count together. Raise the server's cap above the most live queries a tab shows, with that margin.
- **The other per-socket limits cover the tab** (with `sharedSocket`). `maxConcurrentRunsPerSocket` (default 4) handler runs at once for all the tab's live queries, so four slow handlers delay the others' first answers (up to `turnTimeoutMs`, 5 s); and backpressure (`maxBufferedBytes`, 1 MiB) holds the change-triggered re-runs of every live query of the tab while one large frame drains. For dashboards of many cheap queries, raise `maxConcurrentRunsPerSocket` (4–8); keep large paginated windows bounded with `maxRerunRows`.
- The sync engines' socket reconnects the same way: one function does it for every client socket, `openClientSocket` in `mogobase/runtime`.

## URL resolution

Hooks derive the WS/HTTP origin from `window.location` by default. Override via env:

- `NEXT_PUBLIC_MOGOBASE_URL` — client-visible override (exposed to browser bundle).
- `MOGOBASE_URL` — server-side override for SSR.

Useful when the mogobase server runs on a different origin than the Next.js app.

## Hooks are templates

The files copied by `mogobase install` are intentionally normal TS files — not compiled library code. You can edit them to:

- Add auth headers to the fetch + WebSocket handshake.
- Change how the tab's socket is shared or retried (`wsConnect.ts`).
- Swap the WebSocket transport for server-sent events.
- Add toast notifications on mutation errors.
- Use a different loading state shape.

Do NOT edit `@/hooks` to change handler semantics — the custom behavior lives in your handler code, not the transport layer.

## Provider requirement

All three hooks rely on `useMogobase()` to get `online` / `clientDB` / `sharedSocket`. They throw if the consumer hasn't wrapped the app in `<MogobaseProvider>`. See `provider` guide.
