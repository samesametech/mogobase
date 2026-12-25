// attachMogobaseWebSocket's `authorize`: who is at the other end of a socket, for an owner another app's server
// connects to in a person's name.
import { AsyncLocalStorage } from "node:async_hooks"
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import http from "http"
import type { AddressInfo } from "net"
import WebSocket from "ws"
import { MongoPaging } from "@/runtime/paging"
import { changeStreamsOn, cleanCollections, connectTestMongo, getTestMongoUri } from "../helpers/mongo"
import { createWsClient } from "../helpers/wsClient"
import DB from "@/db"
import { defineModel } from "@/runtime/models"
import { query, v } from "@/server/handlers"
import { attachMogobaseWebSocket, type AttachMogobaseOptions } from "@/server/attachWs"
import type { Authorize } from "@/server/socketCaller"

const MODEL = "authorize_rows"
const SYNCED = "authorize_synced"
const person = new AsyncLocalStorage<string>()

// What each token stands for. "down": the app cannot tell (authorize throws).
type Token = { id: string; ms: number } | "down"
let tokens: Record<string, Token>
let allowed: Set<string>
let runRefused: string | undefined
// Every handler run, as "<handler> <person>".
let runs: string[]
let hold: Promise<void> | undefined

const authorize: Authorize = async (token, req) => {
  const known = tokens[token]
  if (known === "down") throw new Error("the sign-in service is down")
  if (!known) return null
  return {
    id: known.id,
    headers: { "x-mode": String(req.headers["x-mode"] ?? "live") },
    expiresAt: Date.now() + known.ms,
    allow: (name) => allowed.has(name),
    run: (fn) => {
      if (runRefused === known.id) throw new Error("Not any more")
      return person.run(known.id, fn)
    },
  }
}

let stops: (() => Promise<void>)[] = []
async function owner(options: AttachMogobaseOptions = {}) {
  const server = http.createServer()
  const wss = attachMogobaseWebSocket(server, "/ws", { refetchDebounceMs: 20, authorize, ...options })
  await new Promise<void>((res) => server.listen(0, "127.0.0.1", res))
  stops.push(async () => {
    await wss.stop()
    await new Promise<void>((res) => server.close(() => res()))
  })
  return { wss, url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws` }
}

const connect = async (url: string, token: string, headers: Record<string, string> = {}) => {
  const client = createWsClient(url, { authorization: `Bearer ${token}`, ...headers })
  const closed = new Promise<number>((res) => client.ws.once("close", (code: number) => res(code)))
  await client.open()
  return { ...client, closed }
}

// The status a refused handshake is answered with; 101 for an accepted one.
const statusOf = (url: string, headers: Record<string, string> = {}) =>
  new Promise<number>((resolve) => {
    const ws = new WebSocket(url, { headers })
    ws.on("error", () => {})
    ws.on("open", () => (ws.terminate(), resolve(101)))
    ws.on("unexpected-response", (_req, res) => (ws.terminate(), resolve(res.statusCode!)))
  })

const frames = (client: { inbox: any[] }, type: string) => client.inbox.filter((m) => m.type === type)
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))
const touch = (_id = "r0") => DB.model(MODEL).updateOne({ _id: _id as any }, { $inc: { n: 1 } })
let resolverSaw: any[] = []

beforeAll(async () => {
  process.env.MONGO_URI = getTestMongoUri()
  process.env.MONGO_DB = "mogobase_test_integration"
  await DB.connect()
  defineModel(MODEL)
  defineModel(SYNCED, undefined, { sync: true })
  const ran = (name: string) => runs.push(`${name} ${person.getStore()}`)
  query("auth.who", {
    args: v.object({}),
    handler: async (_args, ctx: any) => {
      ran("who")
      ctx.watch(MODEL)
      return { who: person.getStore(), headers: Object.fromEntries(ctx.headers.entries()), n: (await ctx.db.model(MODEL).findOne({ _id: "r0" }))?.n }
    },
  })
  query("auth.page", {
    args: v.object({ paginationOpts: v.any().optional() }),
    handler: async (args, ctx: any) => {
      ran("page")
      ctx.watch(MODEL)
      return MongoPaging.find(ctx.db.model(MODEL), { ...args.paginationOpts })
    },
  })
  query("auth.slow", {
    args: v.object({}),
    handler: async (_args, ctx: any) => {
      ran("slow")
      ctx.watch(MODEL)
      await hold
      return "slow"
    },
  })
  query("auth.hidden", { args: v.object({}), handler: async () => (ran("hidden"), "hidden") })
  query("auth.heldPage", {
    args: v.object({ paginationOpts: v.any().optional() }),
    handler: async (_args, ctx: any) => {
      ran("heldPage")
      ctx.watch(MODEL)
      const mode = ctx.headers.get("x-mode")
      await hold
      return { results: [{ _id: mode }], hasNext: false, hasPrevious: false }
    },
  })
  query("auth.heldWho", {
    args: v.object({}),
    handler: async (_args, ctx: any) => {
      ran("heldWho")
      ctx.watch(MODEL)
      const mode = ctx.headers.get("x-mode")
      await hold
      return mode
    },
  })
})

beforeEach(async () => {
  tokens = { ann: { id: "ann", ms: 60_000 }, bob: { id: "bob", ms: 60_000 } }
  allowed = new Set(["auth.who", "auth.page", "auth.slow", "auth.missing"])
  runs = []
  hold = undefined
  runRefused = undefined
  resolverSaw = []
  const { db, client } = await connectTestMongo("mogobase_test_integration")
  await cleanCollections(db, [MODEL, SYNCED])
  await client.close()
  await DB.model(MODEL).insertMany(Array.from({ length: 9 }, (_, i) => ({ _id: `r${i}` as any, n: 0 })))
})

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop()
  ;(DB as any).setRequestResolver(null)
  vi.restoreAllMocks()
})

describe("authorize: the handshake", () => {
  it("accepts a token it knows, refuses one it does not (or none) with 401, and answers 503 when it cannot tell", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {})
    tokens.old = { id: "ann", ms: -1 }
    tokens.down = "down"
    const { url } = await owner()
    expect(await statusOf(url, { authorization: "Bearer ann" })).toBe(101)
    expect(await statusOf(url, { authorization: "Bearer nobody" })).toBe(401)
    expect(await statusOf(url)).toBe(401)
    expect(await statusOf(url, { authorization: "Basic ann" })).toBe(401)
    expect(await statusOf(url, { authorization: "Bearer old" })).toBe(401)
    expect(await statusOf(url, { authorization: "Bearer down" })).toBe(503)
  })

  it("refuses one still being checked when the owner stops: nothing would answer it, or close it", async () => {
    let answer!: () => void
    const { url, wss } = await owner({
      authorize: async (token, req) => {
        if (token === "slow") await new Promise<void>((r) => (answer = r))
        return authorize("ann", req)
      },
    })
    const client = await connect(url, "ann")
    client.send({ type: "query", name: "auth.who", sid: "q" })
    await client.waitFor((m) => m.sid === "q") // a change stream, so that stopping takes a while
    const late = statusOf(url, { authorization: "Bearer slow" })
    await vi.waitFor(() => expect(answer).toBeDefined())
    const stopping = wss.stop()
    answer()
    expect(await late).toBe(503)
    await stopping
  })

  it("refuses a caller without an id or an expiry: neither may read as 'the same person' or 'never'", async () => {
    const full = { id: "ann", expiresAt: Date.now() + 60_000, allow: () => true, run: (fn: any) => fn() }
    for (const [missing, status] of [[{}, 101], [{ id: undefined }, 401], [{ expiresAt: undefined }, 401], [{ expiresAt: NaN }, 401]] as const) {
      const { url } = await owner({ authorize: async () => ({ ...full, ...missing }) as any })
      expect(await statusOf(url, { authorization: "Bearer x" })).toBe(status)
    }
  })

  it("tells the caller how long the token lasts", async () => {
    const { url } = await owner()
    const client = await connect(url, "ann")
    const hello = await client.waitFor((m) => m.type === "Authorized")
    expect(hello.success).toBe(true)
    expect(hello.expiresIn).toBeGreaterThan(50_000)
    expect(hello.expiresIn).toBeLessThanOrEqual(60_000)
    await client.close()
  })
})

describe("authorize: headers", () => {
  it("the caller's headers are all a handler and the DB resolver see: nothing of the handshake", async () => {
    ;(DB as any).setRequestResolver(({ headers }: any) => (resolverSaw.push(Object.fromEntries(headers.entries())), null))
    const { url } = await owner()
    const client = await connect(url, "ann", { cookie: "session=secret", "x-mode": "test", "x-other": "1" })
    client.send({ type: "query", name: "auth.who", sid: "q" })
    const first = await client.waitFor((m) => m.sid === "q")
    expect(first.data.headers).toEqual({ "x-mode": "test" })
    await touch()
    const again = await client.waitFor((m) => m.sid === "q" && m.data.n === 1)
    expect(again.data.headers).toEqual({ "x-mode": "test" })
    expect(resolverSaw.length).toBeGreaterThanOrEqual(2)
    for (const seen of resolverSaw) expect(seen).toEqual({ "x-mode": "test" })
    await client.close()
  })
})

describe("authorize: allow", () => {
  it("a disallowed name and an unknown one get the same refusal, and no handler runs", async () => {
    const { url } = await owner()
    const client = await connect(url, "ann")
    const refusalOf = async (type: string, name: string) => {
      client.send({ type, name, sid: "x", rid: `${type} ${name}` })
      const { rid, ...frame } = await client.waitFor((m) => m.rid === `${type} ${name}`)
      return JSON.stringify(frame).replaceAll(name, "<name>")
    }
    for (const type of ["query", "paginated-query"]) {
      const hidden = await refusalOf(type, "auth.hidden") // registered, not allowed
      expect(hidden).toContain('"success":false')
      expect(hidden).toContain('"ended":true')
      expect(await refusalOf(type, "auth.nowhere")).toBe(hidden) // neither
      expect(await refusalOf(type, "auth.missing")).toBe(hidden) // allowed, not registered
    }
    expect(runs).toEqual([])
    allowed.add("auth.hidden")
    client.send({ type: "query", name: "auth.hidden", sid: "y" })
    expect((await client.waitFor((m) => m.sid === "y")).data).toBe("hidden")
    await client.close()
  })

  it("only a literal true allows: a forgotten await answers a promise, which is truthy", async () => {
    const { url } = await owner({
      authorize: async () => ({ id: "ann", expiresAt: Date.now() + 60_000, allow: (async () => false) as any, run: (fn) => fn() }),
    })
    const client = await connect(url, "x")
    client.send({ type: "query", name: "auth.who", sid: "q" })
    expect(await client.waitFor((m) => m.sid === "q")).toMatchObject({ success: false, ended: true })
    expect(runs).toEqual([])
    await client.close()
  })

  it("is asked again by a re-run and by a page load", async () => {
    const { url } = await owner()
    const client = await connect(url, "ann")
    client.send({ type: "query", name: "auth.who", sid: "q" })
    client.send({ type: "paginated-query", name: "auth.page", sid: "p", args: { paginationOpts: { limit: 2 } } })
    await client.waitFor((m) => m.sid === "q")
    await client.waitFor((m) => m.sid === "p")
    allowed.clear()
    const before = runs.length
    client.send({ type: "paginated-query-load-next", sid: "p" })
    expect(await client.waitFor((m) => m.type === "PaginatedQueryPage")).toMatchObject({ success: false, ended: true })
    await touch()
    expect(await client.waitFor((m) => m.sid === "q" && !m.success)).toMatchObject({ ended: true })
    expect(runs.length).toBe(before)
    await client.close()
  })
})

describe("authorize: run", () => {
  it("wraps every run: the first, a re-run, a page load, a window re-read", async () => {
    const { url } = await owner()
    const client = await connect(url, "ann")
    client.send({ type: "query", name: "auth.who", sid: "q" })
    client.send({ type: "paginated-query", name: "auth.page", sid: "p", args: { paginationOpts: { limit: 2 } } })
    await client.waitFor((m) => m.sid === "q")
    await client.waitFor((m) => m.sid === "p")
    client.send({ type: "paginated-query-load-next", sid: "p" })
    await client.waitFor((m) => m.type === "PaginatedQueryPage")
    await touch()
    await client.waitFor((m) => m.sid === "q" && m.data.n === 1)
    const window = await client.waitFor((m) => m.type === "PaginatedQueryResult" && m.data.results.length === 4)
    expect(window.success).toBe(true)
    expect(runs.filter((r) => r.startsWith("who"))).toHaveLength(2)
    expect(runs.filter((r) => r.startsWith("page"))).toHaveLength(3)
    expect(runs.every((r) => r.endsWith(" ann"))).toBe(true)
    await client.close()
  })

  it("two callers on one change each run as themselves", async () => {
    const { url } = await owner()
    const [ann, bob] = [await connect(url, "ann"), await connect(url, "bob")]
    for (const client of [ann, bob]) client.send({ type: "query", name: "auth.who", sid: "q" })
    await ann.waitFor((m) => m.sid === "q")
    await bob.waitFor((m) => m.sid === "q")
    await touch()
    expect((await ann.waitFor((m) => m.data?.n === 1)).data.who).toBe("ann")
    expect((await bob.waitFor((m) => m.data?.n === 1)).data.who).toBe("bob")
    await ann.close()
    await bob.close()
  })

  it("a throw from it is a refusal that ends the subscription", async () => {
    const { url } = await owner()
    const client = await connect(url, "ann")
    client.send({ type: "query", name: "auth.who", sid: "q" })
    await client.waitFor((m) => m.sid === "q" && m.success)
    runRefused = "ann"
    await touch()
    expect(await client.waitFor((m) => m.sid === "q" && !m.success)).toMatchObject({ error: "Not any more", ended: true })
    expect(runs).toHaveLength(1)
    await client.close()
  })
})

describe("authorize: expiresAt", () => {
  it("closes the socket then, and a run in flight sends nothing", async () => {
    tokens.short = { id: "ann", ms: 400 }
    let release!: () => void
    hold = new Promise((r) => (release = r))
    const { url } = await owner()
    const client = await connect(url, "short")
    client.send({ type: "query", name: "auth.slow", sid: "s" })
    await vi.waitFor(() => expect(runs).toEqual(["slow ann"]))
    expect(await client.closed).toBe(4408)
    release()
    await pause(200)
    expect(frames(client, "QueryResult")).toEqual([])
    // The same run does answer a caller whose token still stands.
    const lasting = await connect(url, "ann")
    lasting.send({ type: "query", name: "auth.slow", sid: "s" })
    expect((await lasting.waitFor((m) => m.sid === "s")).data).toBe("slow")
    await lasting.close()
  })

  it("ends even for a peer that never completes the close: no run starts, no change stream stays", async () => {
    tokens.short = { id: "ann", ms: 300 }
    const { url } = await owner()
    const client = await connect(url, "short")
    client.send({ type: "query", name: "auth.who", sid: "q" })
    await client.waitFor((m) => m.sid === "q")
    const { client: mongo } = await connectTestMongo()
    expect(await changeStreamsOn(mongo, MODEL)).toBe(1)
    client.ws.pause() // reads nothing more, the close frame included
    await vi.waitFor(async () => expect(await changeStreamsOn(mongo, MODEL)).toBe(0), { timeout: 3_000 })
    await touch()
    await pause(300)
    expect(runs).toHaveLength(1)
    await mongo.close()
    client.ws.resume()
    expect(await client.closed).toBe(4408)
  })

  it("a run whose database was still being resolved does not start after it", async () => {
    tokens.short = { id: "ann", ms: 300 }
    let release!: () => void
    const resolved = new Promise<null>((r) => (release = () => r(null)))
    const resolver = vi.fn(() => resolved)
    ;(DB as any).setRequestResolver(resolver)
    const { url } = await owner()
    const [short, lasting] = [await connect(url, "short"), await connect(url, "bob")]
    for (const client of [short, lasting]) client.send({ type: "query", name: "auth.who", sid: "q" })
    await vi.waitFor(() => expect(resolver).toHaveBeenCalledTimes(2))
    expect(await short.closed).toBe(4408)
    release()
    await lasting.waitFor((m) => m.sid === "q")
    await pause(200)
    expect(runs).toEqual(["who bob"])
    await lasting.close()
  })

  it("holds when the process is too busy to close the socket in time", async () => {
    tokens.short = { id: "ann", ms: 1_000 }
    const resolver = vi.fn(() => null)
    ;(DB as any).setRequestResolver(resolver)
    const { url } = await owner({ refetchDebounceMs: 500 })
    const client = await connect(url, "short")
    const end = Date.now() + 1_000
    client.send({ type: "query", name: "auth.who", sid: "q" })
    await client.waitFor((m) => m.sid === "q")
    // Due before the token ends, as the re-run the write asks for is: a run in flight that finishes.
    hold = pause(600) as Promise<void>
    client.send({ type: "query", name: "auth.slow", sid: "s" })
    await vi.waitFor(() => expect(runs).toEqual(["who ann", "slow ann"]))
    await touch()
    await pause(200)
    const asked = resolver.mock.calls.length
    while (Date.now() < end + 50); // and then nothing gets a chance until it has ended
    expect(await client.closed).toBe(4408)
    await pause(200)
    expect(frames(client, "QueryResult").map((m) => m.sid)).toEqual(["q"])
    expect(runs).toEqual(["who ann", "slow ann"])
    expect(resolver).toHaveBeenCalledTimes(asked)
  })

  it("nothing a peer sends after it is heard, though it never completes the close", async () => {
    tokens.short = { id: "ann", ms: 500 }
    let asked = 0
    const { url } = await owner({ syncPolicy: () => ({ allow: true }), authorize: (token, req) => (asked++, authorize(token, req)) })
    const client = await connect(url, "short")
    const push = (_id: string) => client.send({ type: "sync-push", model: SYNCED, rows: [{ newDocumentState: { _id } }] })
    push("before")
    await client.waitFor((m) => m.type === "SyncPushResult")
    client.ws.pause() // reads nothing more, the close frame included
    await pause(700)
    push("after")
    client.send({ type: "authorize", token: "ann" })
    await pause(300)
    expect(await DB.model(SYNCED).findOne({ _id: "before" as any })).not.toBeNull()
    expect(await DB.model(SYNCED).findOne({ _id: "after" as any })).toBeNull()
    expect(asked).toBe(1)
    client.ws.resume()
    expect(await client.closed).toBe(4408)
  })

  it("a run waiting for its turn does not start after it", async () => {
    tokens.short = { id: "ann", ms: 400 }
    let release!: () => void
    hold = new Promise((r) => (release = r))
    const { url } = await owner({ maxConcurrentRunsPerSocket: 1 })
    const client = await connect(url, "short")
    client.send({ type: "query", name: "auth.slow", sid: "s" })
    client.send({ type: "query", name: "auth.who", sid: "q" })
    await client.closed
    release()
    await pause(200)
    expect(runs).toEqual(["slow ann"])
  })
})

describe("authorize: renewal in place", () => {
  it("a new token moves the expiry, re-reads each window whole, and nothing more runs until a change", async () => {
    tokens.short = { id: "ann", ms: 600 }
    const { url } = await owner()
    const client = await connect(url, "short")
    client.send({ type: "paginated-query", name: "auth.page", sid: "p", args: { paginationOpts: { limit: 2, sortAscending: true } } })
    await client.waitFor((m) => m.sid === "p")
    client.send({ type: "paginated-query-load-next", sid: "p" })
    await client.waitFor((m) => m.type === "PaginatedQueryPage")
    client.send({ type: "authorize", token: "ann", rid: 9 })
    const renewed = await client.waitFor((m) => m.type === "Authorized" && m.rid === 9)
    expect(renewed.success).toBe(true)
    expect(renewed.expiresIn).toBeGreaterThan(50_000)
    const reread = await client.waitFor((m) => m.type === "PaginatedQueryResult" && m.data.results.length === 4)
    expect(reread.data.results.map((r: any) => r._id)).toEqual(["r0", "r1", "r2", "r3"])
    client.inbox.length = 0
    const before = runs.length
    await pause(700) // past the first token's end
    expect(client.ws.readyState).toBe(WebSocket.OPEN)
    expect(runs.length).toBe(before)
    await touch()
    const window = await client.waitFor((m) => m.type === "PaginatedQueryResult" && m.data.results.length === 4)
    expect(window.data.results.map((r: any) => r._id)).toEqual(["r0", "r1", "r2", "r3"])
    await client.close()
  })

  it("closes the socket for another person, for a token refused and for one already over", async () => {
    tokens.old = { id: "ann", ms: -1 }
    const { url } = await owner()
    for (const token of ["bob", "nobody", "old", undefined, { $gt: "" }]) {
      const client = await connect(url, "ann")
      client.send({ type: "query", name: "auth.who", sid: "q" })
      await client.waitFor((m) => m.sid === "q")
      client.send({ type: "authorize", token })
      expect(await client.closed).toBe(4401)
      const before = frames(client, "QueryResult").length
      await touch()
      await pause(100)
      expect(frames(client, "QueryResult").length).toBe(before)
    }
  })

  it("a throw leaves the socket open on the token it has", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {})
    tokens.down = "down"
    const { url } = await owner()
    const client = await connect(url, "ann")
    client.send({ type: "authorize", token: "down", rid: 1 })
    const answer = await client.waitFor((m) => m.rid === 1)
    expect(answer).toMatchObject({ type: "Authorized", success: false })
    expect(answer.error).not.toContain("sign-in service")
    client.send({ type: "query", name: "auth.who", sid: "q" })
    expect((await client.waitFor((m) => m.sid === "q")).data.who).toBe("ann")
    await client.close()
  })

  it("re-reads what is on screen as the new answer says, with no change needed", async () => {
    let mode = "one"
    const { url } = await owner({
      authorize: async () => ({ id: "ann", headers: { "x-mode": mode }, expiresAt: Date.now() + 60_000, allow: (n) => n === "auth.who" && mode !== "three", run: (fn) => fn() }),
    })
    const client = await connect(url, "x")
    client.send({ type: "query", name: "auth.who", sid: "q" })
    client.send({ type: "query", name: "auth.who", sid: "r" })
    await client.waitFor((m) => m.sid === "q")
    await client.waitFor((m) => m.sid === "r")
    mode = "two"
    client.send({ type: "authorize", token: "x", rid: 1 })
    for (const sid of ["q", "r"]) expect((await client.waitFor((m) => m.sid === sid && m.data?.headers?.["x-mode"] === "two")).data.n).toBe(0)
    mode = "three"
    client.send({ type: "authorize", token: "x", rid: 2 })
    for (const sid of ["q", "r"]) expect(await client.waitFor((m) => m.sid === sid && !m.success)).toMatchObject({ ended: true })
    await client.close()
  })

  it("a re-run under way when a token is renewed does not answer as the caller it replaced", async () => {
    let mode = "one"
    const { url } = await owner({
      authorize: async () => ({ id: "ann", headers: { "x-mode": mode }, expiresAt: Date.now() + 60_000, allow: () => true, run: (fn) => fn() }),
    })
    const client = await connect(url, "x")
    client.send({ type: "query", name: "auth.heldWho", sid: "q" })
    expect((await client.waitFor((m) => m.sid === "q")).data).toBe("one")
    let release!: () => void
    hold = new Promise<void>((r) => (release = r))
    const started = runs.length
    await touch()
    await vi.waitFor(() => expect(runs.length).toBeGreaterThan(started)) // under way, as "one"
    mode = "two"
    client.send({ type: "authorize", token: "x", rid: 1 })
    await client.waitFor((m) => m.rid === 1)
    const at = client.inbox.length
    release()
    await client.waitFor((m) => m.sid === "q" && m.data === "two")
    await pause(100)
    expect(client.inbox.slice(at).filter((m) => m.sid === "q").map((m) => m.data)).toEqual(["two"])
    await client.close()
  })

  it("so does a list's re-read under way", async () => {
    let mode = "one"
    const { url } = await owner({
      authorize: async () => ({ id: "ann", headers: { "x-mode": mode }, expiresAt: Date.now() + 60_000, allow: () => true, run: (fn) => fn() }),
    })
    const client = await connect(url, "x")
    client.send({ type: "paginated-query", name: "auth.heldPage", sid: "p", args: { paginationOpts: { limit: 5 } } })
    expect((await client.waitFor((m) => m.sid === "p")).data.results).toEqual([{ _id: "one" }])
    let release!: () => void
    hold = new Promise<void>((r) => (release = r))
    const started = runs.length
    await touch()
    await vi.waitFor(() => expect(runs.length).toBeGreaterThan(started))
    mode = "two"
    client.send({ type: "authorize", token: "x", rid: 1 })
    await client.waitFor((m) => m.rid === 1)
    const at = client.inbox.length
    release()
    await client.waitFor((m) => m.sid === "p" && m.data?.results?.[0]?._id === "two")
    await pause(100)
    expect(client.inbox.slice(at).filter((m) => m.sid === "p").map((m) => m.data.results[0]._id)).toEqual(["two"])
    await client.close()
  })

  it("renewals in a row re-read each subscription once, as a burst of changes would", async () => {
    const { url } = await owner({ refetchDebounceMs: 200 })
    const client = await connect(url, "ann")
    client.send({ type: "query", name: "auth.who", sid: "q" })
    await client.waitFor((m) => m.sid === "q")
    const before = runs.length
    for (let i = 0; i < 10; i++) {
      client.send({ type: "authorize", token: "ann", rid: i })
      await client.waitFor((m) => m.rid === i)
    }
    await pause(500)
    expect(runs.length - before).toBe(1)
    await client.close()
  })

  it("the new answer's headers and allow are what later runs get", async () => {
    let mode = "one"
    const { url } = await owner({
      authorize: async () => ({ id: "ann", headers: { "x-mode": mode }, expiresAt: Date.now() + 60_000, allow: (n) => n === "auth.who" && mode !== "three", run: (fn) => fn() }),
    })
    const client = await connect(url, "x")
    client.send({ type: "query", name: "auth.who", sid: "q" })
    expect((await client.waitFor((m) => m.sid === "q")).data.headers).toEqual({ "x-mode": "one" })
    mode = "two"
    client.send({ type: "authorize", token: "x", rid: 1 })
    await client.waitFor((m) => m.rid === 1)
    await touch()
    expect((await client.waitFor((m) => m.data?.n === 1)).data.headers).toEqual({ "x-mode": "two" })
    mode = "three"
    client.send({ type: "authorize", token: "x", rid: 2 })
    await client.waitFor((m) => m.rid === 2)
    await touch()
    expect(await client.waitFor((m) => m.sid === "q" && !m.success)).toMatchObject({ ended: true })
    await client.close()
  })

  it("one renewal at a time: a flood of them asks the app once", async () => {
    let asked = 0
    let answer!: () => void
    const { url } = await owner({
      authorize: async (token) => {
        if (token === "slow") await (asked++, new Promise<void>((r) => (answer = r)))
        return { id: "ann", expiresAt: Date.now() + 60_000, allow: () => true, run: (fn) => fn() }
      },
    })
    const client = await connect(url, "x")
    for (let i = 0; i < 20; i++) client.send({ type: "authorize", token: "slow", rid: i })
    await client.waitFor((m) => m.rid === 19)
    expect(asked).toBe(1)
    answer()
    expect(await client.waitFor((m) => m.rid === 0)).toMatchObject({ success: true })
    await client.close()
  })
})

describe("authorize: a renewal answered too late", () => {
  it("is of a socket that has closed: it starts nothing", async () => {
    let answer!: () => void
    const { url } = await owner({
      authorize: async (token) => {
        if (token === "slow") await new Promise<void>((r) => (answer = r))
        return { id: "ann", expiresAt: Date.now() + (token === "short" ? 400 : 60_000), allow: () => true, run: (fn) => fn() }
      },
    })
    const renewed = async (inTime: boolean) => {
      const client = await connect(url, "short")
      const set = vi.spyOn(globalThis, "setTimeout")
      client.send({ type: "authorize", token: "slow", rid: 1 })
      await pause(100)
      if (!inTime) expect(await client.closed).toBe(4408)
      answer()
      await pause(100)
      const expiryTimers = set.mock.calls.filter(([, ms]) => ms! > 50_000).length
      set.mockRestore()
      client.ws.terminate()
      return expiryTimers
    }
    expect(await renewed(true)).toBe(1)
    expect(await renewed(false)).toBe(0)
  })
})

describe("authorize: sync", () => {
  const pull = async (url: string) => {
    const client = await connect(url, "ann", { cookie: "session=secret" })
    client.send({ type: "sync-pull", model: SYNCED })
    client.send({ type: "sync-push", model: SYNCED, rows: [{ newDocumentState: { _id: "x" } }] })
    const frames = [await client.waitFor((m) => m.type === "SyncPullResult"), await client.waitFor((m) => m.type === "SyncPushResult")]
    client.send({ type: "sync-subscribe", models: [SYNCED] })
    await pause(300)
    await DB.model(SYNCED).insertOne({ _id: "s1" as any, updatedAt: Date.now() })
    await pause(500)
    frames.push(client.inbox.find((m) => m.type === "sync-stream"))
    await client.close()
    return frames
  }

  it("is denied without a syncPolicy", async () => {
    const { url } = await owner()
    const [pulled, pushed, streamed] = await pull(url)
    expect(pulled).toMatchObject({ success: false, error: "Forbidden", documents: [] })
    expect(pushed).toMatchObject({ success: false, error: "Forbidden" })
    expect(streamed).toBeUndefined()
  })

  it("is the policy's to decide with one, and the policy sees the caller's headers", async () => {
    const saw: any[] = []
    const { url } = await owner({ syncPolicy: ({ headers }: any) => (saw.push(Object.fromEntries(headers.entries())), { allow: true }) })
    const [pulled, pushed, streamed] = await pull(url)
    expect(pulled.error).toBeUndefined()
    expect(pushed.error).toBeUndefined()
    expect(streamed).toMatchObject({ model: SYNCED })
    for (const seen of saw) expect(seen).toEqual({ "x-mode": "live" })
  })

  it("a policy that answers once its caller has been refused, or their token has ended, lets nothing be written", async () => {
    const answers: (() => void)[] = []
    const { url } = await owner({ syncPolicy: () => new Promise((r) => answers.push(() => r({ allow: true }))) })
    tokens.short = { id: "ann", ms: 500 }
    const push = async (_id: string, token: string, meanwhile: (client: Awaited<ReturnType<typeof connect>>) => unknown) => {
      const client = await connect(url, token)
      client.send({ type: "sync-push", model: SYNCED, rows: [{ newDocumentState: { _id } }] })
      await vi.waitFor(() => expect(answers).toHaveLength(1))
      await meanwhile(client)
      answers.pop()!()
      await pause(300)
      client.ws.terminate()
      return (await DB.model(SYNCED).findOne({ _id: _id as any })) !== null
    }
    expect(await push("kept", "ann", () => {})).toBe(true)
    expect(await push("refused", "ann", (client) => (client.send({ type: "authorize", token: "unknown" }), client.closed))).toBe(false)
    expect(await push("ended", "short", (client) => client.closed)).toBe(false)
  })

  it("a sync-subscribe tried again after a renewal asks the policy with the renewed caller's headers", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {})
    let mode = "one"
    const saw: string[] = []
    const { url } = await owner({
      authorize: async () => ({ id: "ann", headers: { "x-mode": mode }, expiresAt: Date.now() + 60_000, allow: () => true, run: (fn) => fn() }),
      syncPolicy: ({ headers }: any) => {
        saw.push(headers.get("x-mode"))
        if (saw.length === 1) throw new Error("the session store is down")
        return { allow: true }
      },
    })
    const client = await connect(url, "x")
    client.send({ type: "sync-subscribe", models: [SYNCED] })
    await vi.waitFor(() => expect(saw).toEqual(["one"]))
    mode = "two"
    client.send({ type: "authorize", token: "x", rid: 1 })
    await client.waitFor((m) => m.rid === 1)
    await vi.waitFor(() => expect(saw).toEqual(["one", "two"]), { timeout: 4_000 })
    await client.close()
  })
})

describe("authorize: beside the app's own browsers", () => {
  it("a second attach, on a path of its own, asks for a token; the first does not", async () => {
    const server = http.createServer()
    const own = attachMogobaseWebSocket(server, "/ws", { refetchDebounceMs: 20 })
    const remote = attachMogobaseWebSocket(server, "/ws-remote", { refetchDebounceMs: 20, authorize })
    await new Promise<void>((res) => server.listen(0, "127.0.0.1", res))
    stops.push(async () => {
      await remote.stop()
      await own.stop()
      await new Promise<void>((res) => server.close(() => res()))
    })
    const base = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`
    expect(await statusOf(`${base}/ws`)).toBe(101)
    expect(await statusOf(`${base}/ws-remote`)).toBe(401)
    const [browser, ann] = [createWsClient(`${base}/ws`), await connect(`${base}/ws-remote`, "ann")]
    await browser.open()
    for (const client of [browser, ann]) client.send({ type: "query", name: "auth.who", sid: "q" })
    for (const client of [browser, ann]) await client.waitFor((m) => m.sid === "q")
    await touch()
    expect((await ann.waitFor((m) => m.data?.n === 1)).data.who).toBe("ann")
    expect((await browser.waitFor((m) => m.data?.n === 1)).data.who).toBeUndefined() // nobody's run but its own
    await Promise.all([browser.close(), ann.close()])
  })
})

describe("no authorize", () => {
  it("nothing changes: no token asked, the handshake's headers, no greeting, and `authorize` is an unknown type", async () => {
    const { url } = await owner({ authorize: undefined })
    const client = createWsClient(url, { cookie: "a=b" })
    await client.open()
    client.send({ type: "query", name: "auth.who", sid: "q" })
    const answer = await client.waitFor((m) => m.sid === "q")
    expect(answer.data.headers.cookie).toBe("a=b")
    client.send({ type: "authorize", token: "ann", rid: 1 })
    expect(await client.waitFor((m) => m.rid === 1)).toEqual({ success: false, error: "Unknown type: authorize", rid: 1 })
    expect(frames(client, "Authorized")).toEqual([])
    await client.close()
  })
})
