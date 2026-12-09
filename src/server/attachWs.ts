import type { Server as HttpServer } from "http"
import { WebSocketServer, WebSocket } from "ws"
import { randomUUID } from "crypto"

import DB from "@/db"
import type { SyncPolicy } from "./sync"
import { closeSync, endSync, type SyncSocketState } from "./syncMessages"
import { copyHeaders, headerView } from "./headers"
import { answerPings, startHeartbeat } from "./heartbeat"
import { limitPayload, mayAsk, owedAnswers, readWhile } from "./socketLimits"
import { handleMessage } from "./messages"
import { bearerToken, callerOf, keepCaller, type Authorize } from "./socketCaller"
import { createStreamHub, onChangeOrResync, type StreamHub } from "./streamHub"
import { routeWatchInput } from "./watchInput"
import { normalizeStreamFields, projectedFields } from "./streamProjection"
import { claimOwnStream, limitOwnStreams, openHubStream, openSpecWatch, streamStarted, warnOwnStream, warnUnnarrowed, watchKey } from "./changeStreamWatch"
import { createLiveQueries, DEFAULT_MAX_BUFFERED_BYTES, numberOption, type WatchSpec } from "./liveQuery"
import { defaultFormatError, resolveRequestDb, watchTarget } from "./requestDb"
import { allowOrigins, handshakeGate, takeUpgrades, type AllowedOrigins } from "./upgrade"

// The sync fields are syncMessages' own (SyncSocketState), not a copy kept in step by hand.
type SocketState = SyncSocketState & { ws: WebSocket }

export type AttachMogobaseOptions = {
  syncPolicy?: SyncPolicy
  refetchDebounceMs?: number
  /**
   * The longest a burst of changes may hold a live query's re-run back (default 1000 ms). The
   * debounce alone waits for a quiet gap of refetchDebounceMs, so writes arriving faster than
   * that froze every subscriber's updates for the whole burst.
   */
  refetchMaxWaitMs?: number
  /**
   * The most rows a paginated live query re-reads after a change (default 1000, never below its
   * first page). Past it, the re-run answers with the first `maxRerunRows` rows and
   * `hasNext: true`: the client's list shrinks to the cap and loadNext continues from there. A
   * client that had scrolled further sees its list jump back. `Infinity` restores re-reading
   * the whole loaded window, whose cost — ceil(rows / 300) handler calls and one frame of every
   * row, per matching change — grows with how far a client scrolls.
   */
  maxRerunRows?: number
  /**
   * Backpressure: while a socket has more than this many bytes waiting to be sent (its
   * `bufferedAmount`), no handler runs for it and nothing is read from it; both go on once the
   * buffer drains. Default 1 MiB. A client reading slower than its frames arrive used to have
   * them pile up in the server until the heartbeat dropped it.
   */
  maxBufferedBytes?: number
  /**
   * The longest message a client may send, in bytes: a longer one closes its socket. Default 1 MiB, or 16 MiB
   * in an app with a `sync: true` model, whose clients push their rows in one message.
   */
  maxPayload?: number
  /**
   * The most live subscriptions one socket may hold at once (default 32): its default one
   * (messages without `sid`) and one per client-chosen `sid`. A new one past it is refused with
   * an error frame carrying its sid and `ended: true`. A watch the shared stream cannot run holds
   * a change stream — a pooled connection — per subscription, so this bounds what one tab can
   * take of `maxPoolSize`. See the protocol and configuration guides.
   */
  maxSubscriptionsPerSocket?: number
  /**
   * The most handler runs of one socket's subscriptions in flight at once (default 4): a tab
   * with many subscriptions cannot take the whole database pool. A subscription's own runs are
   * always one at a time; a slow one does not hold up its siblings.
   */
  maxConcurrentRunsPerSocket?: number
  /**
   * How long one run may hold one of those turns (default 5000 ms) before giving it up — the run
   * goes on, outside the cap — so a handler that never settles cannot stop the rest of the tab.
   */
  turnTimeoutMs?: number
  // Interval for protocol-level ping frames to every client. Keeps sockets
  // alive through idle-timeout proxies (Cloudflare drops a WebSocket after
  // 100 s of silence) and reaps dead ones: a client that misses a whole
  // interval without a pong is terminated, which frees its change streams
  // and hub subscriptions. 0 disables. Default 30 000.
  heartbeatMs?: number
  // Sanitizes every error before it is sent to a WS client. Handler errors
  // otherwise reach the browser verbatim — the same leak the HTTP transport
  // guards against. Provide an allowlist-style formatter (log the raw error
  // server-side, return a generic message for anything off-contract) in
  // production. Defaults to the raw message for backward compatibility.
  formatError?: (error: unknown) => string
  // Which database a model's change stream opens on. Default: the one the query read (the
  // resolved request database, see resolveRequestDb). Return another name for a
  // collection that lives in ONE database whatever the request resolves to — identity,
  // reference tables — or the stream listens to an empty copy there and the subscription
  // answers correctly once and never re-runs. null / undefined keeps the default.
  watchDatabaseFor?: (model: string, activeDbName: string) => string | null | undefined
  // Filter the shared change streams in MongoDB instead of in this process. Default false:
  // each (database, model) gets ONE unfiltered stream with every change's full document, and
  // each subscriber's filter is matched here. True: the stream's $match is the OR of the live
  // subscribers' filters, so a change none of them matches is never sent to this process,
  // and the full document is looked up only when a subscriber filters on it. The stream
  // reopens (from a resume token) when the set of subscriber filters changes, so it suits
  // many writes to rows few subscribers watch more than a fast-changing subscriber set.
  serverSideWatchFilters?: boolean
  /**
   * Per model, the document fields its shared live-query stream carries — `{ app_records:
   * ["organizationId", "tableId"] }`. A live query uses a change only to decide whether to
   * re-run, so a model whose rows hold big values no watch filter reads (maps of cells, of sort
   * keys) can have MongoDB send each change with just these `fullDocument` fields and mogobase's
   * own (`_id`, `createdAt`, `updatedAt`, `deletedAt`), the event's routing fields (`_id`, the
   * resume token; `operationType`, `documentKey`, `ns`, `clusterTime`) and the NAMES of the
   * fields an update changed, which `ignoreFields` reads — never the updated values. A model not
   * listed: unchanged. Works in both hub modes.
   *
   * A watch whose filter reads anything else (a `fullDocument` field not listed,
   * `updateDescription.*`) is not refused: it watches the model's unprojected shared stream —
   * a second stream for the model in each database, carrying whole documents — with a warning
   * once per model and path. Sync streams are never projected; watches on a change stream of
   * their own (a pipeline with other stages, $elemMatch, $expr, …) are not either. If a
   * projected stream fails three times in a row before it starts, the same stream is opened with
   * and without the projection side by side; only if the one with it fails while the one without
   * starts is the projection given up — its watches move to the unprojected stream, with a
   * warning.
   */
  streamFields?: Record<string, readonly string[]>
  /**
   * The most change streams of their own the watches may hold, a pooled connection each (the scaling guide). Default:
   * what the shared streams leave of four fifths of `maxPoolSize`.
   */
  maxOwnStreams?: number
  /**
   * Whose pages may connect: `"same-origin"`, or a list such as `["https://app.example.com"]`. Unset: any site's page
   * may, with its visitor's cookies (a browser puts no same-origin rule on a WebSocket).
   */
  allowedOrigins?: AllowedOrigins
  /**
   * Who may connect, for live queries another app's server asks for in a person's name (the remote guide): called with
   * the handshake's bearer token, and with each token the socket is renewed with. Unset: anyone may.
   */
  authorize?: Authorize
}

export function attachMogobaseWebSocket(server: HttpServer, path: string = "/ws", options: AttachMogobaseOptions = {}) {
  const authorize = options.authorize
  const gate = authorize && handshakeGate("attachWs", (req) => callerOf(authorize, bearerToken(req), req))
  const wss = new WebSocketServer({ noServer: true, autoPong: false, ...(gate ? { verifyClient: gate.verifyClient } : {}) })
  const maxLiveBytes = limitPayload(wss, options.maxPayload)
  allowOrigins("attachWs", wss, options.allowedOrigins)
  limitOwnStreams(numberOption("maxOwnStreams", options.maxOwnStreams, undefined, 0, true, "four fifths of maxPoolSize, less the shared streams"))
  const state = new Map<string, SocketState>()
  const syncPolicy = options.syncPolicy
  const formatError = options.formatError ?? defaultFormatError

  const debounceMs = options.refetchDebounceMs ?? 100
  // Checked once (normalizeStreamFields): what it cannot use is warned about and left out.
  const streamFields = normalizeStreamFields(options.streamFields)
  // Checked (numberOption): NaN — an unset environment variable — turned backpressure off.
  const maxBufferedBytes = numberOption("maxBufferedBytes", options.maxBufferedBytes, DEFAULT_MAX_BUFFERED_BYTES, 0)

  // Checked: NaN turned the heartbeat off without a word (0 still does, on purpose).
  const heartbeat = startHeartbeat(numberOption("heartbeatMs", options.heartbeatMs, 30_000, 0, false))
  const hub: StreamHub = createStreamHub({
    serverSideFilters: options.serverSideWatchFilters === true,
    whenReady: (stream) => streamStarted(stream as any),
    openStream: openHubStream,
  })

  // THE database this socket's request resolves to (resolveRequestDb) — run once per run (each
  // first run, change-triggered re-run and page load calls the resolver: a resolver that reads a
  // session store is called that often), and used for BOTH the handler and the change streams it
  // opens. Resolving
  // separately in two places is how they drift: with a per-request resolver
  // (DB.setRequestResolver) the handler would read the tenant's database while the watch
  // listened to the default one, so the query returned correct rows exactly once and then never
  // updated again. Nothing throws, and a screen that has simply stopped refreshing looks like a
  // slow network.
  // The exceptions to "watch what you read" (see watchTarget): the watch's own `dbName`, a
  // collection the app says lives elsewhere (watchDatabaseFor), a model's one declared home.


  // How one ctx.watch() call is watched: a $match-only filter joins the shared hub stream for
  // its (database, model); a pipeline with other stages gets a change stream of its own. The
  // key is what a re-run's watch is compared by — equal watches are the open one, kept.
  // `ignoreFields` is part of the key: the same filter ignoring other fields is another watch.
  const watchSpec = (model: string, pipelineOrFilter: any, watchOptions: any, active: typeof DB): WatchSpec => {
    const { dbName, db, driverOptions, ignoreFields } = watchTarget(model, watchOptions, active, options.watchDatabaseFor)
    // The shared hub, or a change stream of its own for what its matcher cannot run (routeWatchInput).
    const normalized = routeWatchInput(pipelineOrFilter)
    if (normalized.kind === "pipeline") {
      warnOwnStream(dbName, model, normalized.reason, "live-query watch")
      return {
        key: watchKey({ kind: "stream", dbName, model, filter: normalized.pipeline, driverOptions, ignoreFields }),
        kind: "pipeline",
        model,
        dbName,
        db: db(),
        pipeline: normalized.pipeline,
        options: driverOptions,
        ignoreFields,
      }
    }
    if (normalized.unnarrowed) warnUnnarrowed(dbName, model, normalized.unnarrowed, "live-query watch")
    // The model's projected stream (streamFields) when the filter reads only what it keeps. Not in
    // the key: it follows from the model and the filter, which are.
    const fields = projectedFields(streamFields, dbName, model, normalized.matchFilter)
    return {
      key: watchKey({ kind: "hub", dbName, model, filter: normalized.matchFilter, ignoreFields }),
      kind: "hub",
      model,
      dbName,
      filter: normalized.matchFilter,
      ignoreFields,
      ...(fields ? { fields } : {}),
    }
  }

  const live = createLiveQueries({
    debounceMs,
    maxRerunRows: options.maxRerunRows,
    maxWaitMs: options.refetchMaxWaitMs,
    maxSubscriptionsPerSocket: options.maxSubscriptionsPerSocket,
    maxConcurrentRunsPerSocket: options.maxConcurrentRunsPerSocket,
    turnTimeoutMs: options.turnTimeoutMs,
    maxLiveBytes,
    formatError,
    resolveActive: resolveRequestDb,
    watchSpec,
    openWatch: async (spec, onEvent, onDead) => {
      const giveBack = spec.kind === "pipeline" ? claimOwnStream(spec.model) : undefined
      if (!giveBack) {
        const fields = spec.kind === "hub" ? spec.fields : projectedFields(streamFields, spec.dbName, spec.model, undefined)
        // A change or a "resync" re-runs it; an "error" does not end it: the hub keeps
        // reconnecting on its own backoff and resyncs every subscriber once back. Taken as the
        // watch's death, the engine unsubscribed and resubscribed at once — for the slot's last
        // subscriber a new slot with its failure count reset — so the backoff never built up.
        const unsubscribe = await hub.subscribe(spec.dbName, spec.model, spec.filter, onChangeOrResync(onEvent), {
          ignoreFields: spec.ignoreFields,
          ...(fields ? { fields } : {}),
        })
        return { close: unsubscribe }
      }
      try {
        const own = await openSpecWatch(spec, onEvent, () => (giveBack(), onDead()), "attachWs")
        return { close: () => own.close().finally(giveBack) }
      } catch (err) {
        giveBack()
        throw err
      }
    },
  })

  wss.on("connection", (ws, req) => {
    // Without a listener Node throws it: one malformed frame from any client took the process down.
    ws.on("error", () => ws.terminate())
    const id = randomUUID()
    const granted = gate?.granted(req)
    if (gate && !granted) return ws.terminate() // not let in by the gate
    const caller =
      granted &&
      keepCaller(granted, {
        check: (token) => callerOf(authorize!, token, req),
        send: (payload) => send(payload),
        end: (code, reason) => {
          ws.close(code, reason)
          ws.resume() // paused, it would never read the peer's answer to that
          void close() // not on 'close': a peer that never completes it would hold its change streams for 30 s more
        },
        renewed: () => live.refresh(id),
      })
    // Node's headers plus the Fetch methods (headerView), built once for the socket: handlers'
    // ctx.headers.get(name) works here as over HTTP and ws.ts; the plain keys are unchanged.
    const handshake = caller ? undefined : headerView(req.headers)
    const headers = () => caller?.headers() ?? handshake
    const isOpen = () => ws.readyState === ws.OPEN && !caller?.expired()
    const isBackedUp = () => ws.bufferedAmount > maxBufferedBytes
    const settle = readWhile(ws, () => !isBackedUp() && mayAsk(wss, live, id, state.get(id)), heartbeat)
    const send = (payload: unknown) => {
      if (!isOpen()) return
      ws.send(JSON.stringify(payload), settle)
      settle()
    }
    const close = async () => {
      const s = state.get(id)
      state.delete(id)
      caller?.stop()
      closeSync(s)
      await live.close(id)
    }
    const heard = () => !stopped && state.has(id) && !caller?.expired() // else its socket is closing (see stop, keepCaller)
    // Asked as the caller is by then (a sync-subscribe tried again may outlast a token), and heard only while they are
    // here: a slow answer let someone refused in the meantime write.
    const callersPolicy: SyncPolicy | undefined =
      caller &&
      syncPolicy &&
      (async (ctx) => {
        const decision = await syncPolicy({ ...ctx, headers: copyHeaders(caller.headers()) })
        return heard() ? decision : { allow: false }
      })
    state.set(id, { ws })
    live.open(id, {
      get headers() {
        return headers()
      },
      isOpen,
      send,
      isBackedUp,
      onSettled: settle,
      ...(caller ? { run: caller.run } : {}),
    })
    heartbeat.watch(ws, owedAnswers(ws, isBackedUp))
    answerPings(ws)
    ws.on("message", (buf) => {
      if (!heard()) return
      // The routing is the protocol's, shared with ws.ts (messages.ts); this is the socket wiring.
      handleMessage(buf.toString(), {
        id,
        headers: headers(),
        send,
        live,
        syncState: () => state.get(id),
        syncPolicy: callersPolicy ?? syncPolicy,
        syncHub: hub,
        isBackedUp,
        formatError,
        label: "attachWs",
        ...(caller ? { renew: caller.renew } : {}),
        // Never left to reject unhandled: a resolver or policy that throws here would otherwise
        // take the process down (Node's default for an unhandled rejection).
      }).catch((err) => console.warn("[mogobase/attachWs] message failed:", err)).finally(settle)
      settle()
    })
    ws.on("close", close)
    caller?.start()
  })

  const giveBackUpgrades = takeUpgrades(server, path, wss)

  let stopped = false
  const stop = async () => {
    stopped = true
    giveBackUpgrades()
    // First, so that a handshake `authorize` is still checking is refused (503): let in below, nobody would close it.
    const closed = new Promise<void>((resolve) => wss.close(() => resolve()))
    // Close the clients (1001, going away): wss.close() leaves their sockets open, and a socket
    // left open kept talking to a hub that had shut down — a sync-subscribe opened a stream
    // nothing would ever close, a query got no answer at all. They reconnect to whatever
    // attaches next.
    for (const client of wss.clients) {
      try {
        client.close(1001, "server stopping")
        client.resume() // paused, it would never read the client's answer to that
      } catch {}
    }
    heartbeat.stop()
    // Sync subscriptions too: wss.close() leaves client sockets open, so their 'close' (which
    // unsubscribes) may never come, and a sync stream of its own would outlive the attach.
    for (const s of state.values()) endSync(s)
    try {
      await live.shutdown()
    } catch {}
    try {
      await hub.shutdown()
    } catch {}
    await closed
  }

  return Object.assign(wss, { stop }) as typeof wss & { stop: () => Promise<void> }
}
