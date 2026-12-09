# Remote Live Queries (4.3.0)

Live queries answered by another app. The **owner** has the database and the handlers. The **relay** is an app without that database (an admin console, a portal over several services): its browsers speak the normal mogobase protocol to its own server, and its server passes each live query to the owner, in the name of the person at the browser. A write in the owner's database reaches the browser as it does in the owner's own app: nothing polls, and a list scrolled past its first page stays live.

```
browser  →  /ws on the relay app's server  →  /ws-remote on the owner's server, with the person's token  →  MongoDB
```

- Owner: `attachMogobaseWebSocket(server, path, { authorize })`, from `mogobase/server`.
- Relay: `attachMogobaseRelay(server, path, { accept })`, from `mogobase/relay`. It needs no MongoDB: importing it neither loads the driver nor connects.
- Browser: nothing new. `useQuery`, `usePaginatedQuery` and any client of the protocol guide work unchanged.

Mutations do not go through it: send them over HTTP, relay server to owner, as today. **The legacy `mogobase dev` transport (`ws.ts`) does not get this**: it has no `authorize` and cannot be a relay.

## The owner

```ts
// remoteCaller.ts of the app with the database: a module of its own, since handlers import it too
import { AsyncLocalStorage } from "node:async_hooks"

export const caller = new AsyncLocalStorage<{ userId: string; org: string }>()
```

```ts
// server.ts of the same app
import { attachMogobaseWebSocket } from "mogobase/server"
import { caller } from "./remoteCaller"

const REMOTE = new Set(["orders.list", "orders.get"])

attachMogobaseWebSocket(server, "/ws") // the app's own browsers, as before

attachMogobaseWebSocket(server, "/ws-remote", {
  authorize: async (token, req) => {
    const pass = await verifyPass(token) // null: not a valid pass. Let it throw when it cannot tell.
    if (!pass) return null
    return {
      id: `${pass.org}/${pass.userId}`,
      headers: { "x-org": pass.org },
      expiresAt: pass.expiresAt, // ms since the epoch
      allow: (name) => REMOTE.has(name),
      run: (fn) => caller.run(pass, fn),
    }
  },
})
```

`authorize` covers every socket of its attach, so an app with browsers of its own attaches twice, on two paths.

| `authorize` returns | What it does |
| --- | --- |
| `null` | The handshake is refused with **401**. So is one with no `Authorization: Bearer` token (`authorize` is not called). |
| (throws) | Refused with **503**: an outage never reads as "signed out". So is one not answered within 10 s. The error is logged, not sent. |
| `id` | Who it is. Required. A renewal that answers another `id` closes the socket. Where a token also says *where* (an organization, live or test) and the socket syncs, put that in the `id` too: a sync subscription's policy is asked once, when it subscribes. |
| `headers` | What the DB resolver, every handler (`ctx.headers`) and the sync policy get, in place of the handshake's. Nothing else of the handshake reaches a handler. Default: none. |
| `expiresAt` | When the token ends, in ms. The socket closes then: no run starts after it, and one that started before it and finishes after sends nothing. `Infinity`: never, and then a sign-out ends nothing until the connection drops. Missing or past: refused. |
| `allow(name)` | Asked before the handler is looked up, on every path that can start a run. Only `true` allows. A name it refuses gets what an unknown name gets (`Query <name> not found`). Not asked about what a handler runs itself with `ctx.runQuery`. |
| `run(fn)` | Wraps every run of the socket: the first, each re-run after a change, each page load, each page of a window read again. Return `fn()`'s promise. A throw refuses the run, which ends that live query. |

**Why `run`, and not a scope opened at connect:** a re-run starts from a change stream's event, which no scope around the connection reaches.

**Who is asking comes from `run`'s scope, never from `ctx.headers`.** The headers `authorize` returns are for choosing a database or a locale. The same handler is reachable on the app's own `/ws` and over `/api/handlers`, where every header is whatever the client sent.

**Handlers the browser loads too** (offline and sync apps) cannot import `remoteCaller.ts`, whose `node:` import does not bundle: keep those out of `allow`, and give remote callers handlers of their own.

**A handler only remote callers may run must check for one.** Handlers are the whole app's: the same names are reachable on the app's own `/ws` and over `/api/handlers`, where no `run` wraps them. Refuse there: `const who = caller.getStore(); if (!who) throw new Error("Forbidden")`.

**Renewal.** The client may send `{ type: "authorize", token }` on the open socket (the relay does): `authorize` is asked again, and its answer replaces the caller whole (headers, `allow`, `run`, `expiresAt`). Subscriptions and loaded pages stay, and each live query is read again under the new answer, as a change would make it (renewals within `refetchDebounceMs` of each other read it once): a role lowered since shows at the next renewal, and a name `allow` now refuses ends that live query. That is one run of each live query per renewal. A different `id`, `null` or an expired answer closes the socket; a throw keeps it on the token it has.

**Sync** messages are denied unless a `syncPolicy` is given too.

## The relay

```ts
// server.ts of the app without the database
import { attachMogobaseRelay } from "mogobase/relay"

attachMogobaseRelay(server, "/ws", {
  accept: async (req) => {
    const session = await sessionOf(req.headers.cookie) // let it throw when it cannot tell
    if (!session) return null
    const orders = { url: "wss://orders.internal/ws-remote", token: () => passFor(session, "orders") }
    const users = { url: "wss://users.internal/ws-remote", token: () => passFor(session, "users") }
    return (name) => (name.startsWith("orders.") ? orders : name.startsWith("users.") ? users : null)
  },
})
```

`accept(req)` is called before a browser's socket is accepted. `null` refuses it with 401; a throw, or no answer within 10 s, with 503. **It is called again, with the same request, before every token**, so let it look the session up each time (what it puts on `req` is not there the next time) and use nothing that works once (a ticket in the URL). Its new answer counts: the token comes from the owner it now names. `null` ends the person's live queries and closes their socket (code 4401), and an owner that differs for a query they have open closes it too, with a warning in the log; the browser then connects again with the cookies it has by then. A throw is an outage. Someone signed out, or whose role is gone, so keeps receiving for at most the time their last token has left. Give tokens minutes, not hours.

**Only the app's own pages may connect**: `allowedOrigins` is `"same-origin"` unless set. Behind a proxy that changes the `Host` header, list the origins: `allowedOrigins: ["https://app.example.com"]`. **With logins, pass `session` to `<MogobaseProvider>`** (provider guide, "Signing in and out"): a socket stays the person's who opened it, so after a sign-out and another person's sign-in without a page load, one kept open would go on asking as the first. `accept` returns the function from a query's name to the owner that answers it (`null`: no owner, refused as an unknown query):

| Owner | |
| --- | --- |
| `url` | The owner's WebSocket, its path included. Use `wss://` across any network you do not trust: the token travels in the handshake. |
| `token()` | The person's token for that owner, asked on every connect and before every token ends. `null`: the person is signed out. A throw is an outage, and so is no answer within 10 s. It may keep a token and answer it again, until a minute before the token's end: kept longer, a token the owner's clock has already ended may be what a new tab connects with, and is refused. |
| `headers` | Sent with the handshake, for the owner's `authorize` to read (`req.headers`). Two owners with the same `url` and `headers` are one, so answer the same `url` and `headers` for a person every time: with ones that differ per call (a request id, a replica picked at random) their browser is disconnected before it gets an answer. |

Other options (`allowedOrigins`, `refusedError`, `maxSubscriptionsPerSocket`, `maxPayload`, `maxBufferedBytes`, `heartbeatMs`) are in the configuration guide. `attachMogobaseRelay` returns its `WebSocketServer`, with `stop()`.

### What it does

- **One connection per browser socket per owner**, opened by the first live query that needs it. It is never shared between browser sockets, so two people's answers cannot mix.
- **Forwards only** `query`, `paginated-query`, the two loads and `unsubscribe`. A mutation, sync, `authorize` and anything else is answered by the relay itself and never goes to an owner. No header or cookie of the browser does either.
- **Passes frames on as the owner sent them**, `type`, `sid` and `rid` included. A load or an unsubscribe goes to the owner that holds its `sid`; a `sid` used again for a query of another owner ends the first.
- **Renews the token** once between half and two thirds of its time have gone (at random, so tabs spread their renewals, each of which re-reads their live queries), on the open connection. A connection with no live query left is closed instead, within a minute (a failed one without a `sid` counts until it is replaced or unsubscribed: nothing in its frame says that it ended).
- **Bounds each browser socket**: the length of a message, the number of live queries, and what may wait unsent. Past `maxBufferedBytes` nothing is read for that browser, from it or from its owners, until it drains.

### What ends a live query, and what does not

| What happens | The browser gets |
| --- | --- |
| The owner refuses the person (401, or a renewal it refuses) | an error frame with `ended: true` and the `refusedError` text (default `"Unauthorized"`), for each live query of that owner |
| `token()` answers `null` | the same |
| `accept` answers `null` when asked again | the same for every live query, and its socket closes (4401). A bundled hook connects again, and while signed out is refused with 401 every 15-30 s |
| The owner is down, restarts or answers 503; the connection drops; `token()` throws; the token ended unrenewed | **nothing**: what is on screen stays. The relay reconnects on a jittered backoff (0.5-1 s, up to 15-30 s) and subscribes again |
| The handler throws | the owner's own frame, as in the owner's app |
| The browser's socket closes | its connections, timers and reconnects stop |

Where the owner or `token()` ended it, the browser's socket stays open, and sending the query again tries the owner again, at most once a second.

## Known limits

- After a reconnect to the owner, a paginated list starts at its first page again, as it does when a browser reconnects to the owner directly. A renewal does not reconnect.
- A browser that takes longer than `heartbeatMs` (30 s) to receive what waits for it may be taken for dead and reconnect, as on a direct connection. Its owners' connections outlast that wait, and an owner's slow handlers (a failover) for up to a minute, when the apps' `heartbeatMs` are the same (or less than twice each other, and not 0).
- An owner that does not set `authorize` ignores the token and answers anyone who reaches it.
- Each browser socket is one socket on the owner too: count them in its capacity (scaling guide).

## Checklist

1. Owner: `authorize` verifies the token's signature, audience and expiry; returns `null` for "no" and throws for "cannot tell".
2. Owner: `allow` is a list of names, not a prefix of everything the app has.
3. Owner: the handlers listed read who is asking from `run`'s scope, and refuse when there is nobody.
4. Relay: `accept` looks the session up every time it is asked, and throws rather than return `null` when it cannot.
5. Verify: a write in the owner's database shows on the relay's screen without a reload; stop the owner and start it again, and the screen shows no error and is live again; sign out, and the screen's live queries end.
