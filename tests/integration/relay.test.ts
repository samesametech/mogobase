// Remote live queries end to end: an owner with a database (attachMogobaseWebSocket with `authorize`), a relay in front
// of it (mogobase/relay) and `ws` clients in the browsers' place.
import { AsyncLocalStorage } from "node:async_hooks"
import http from "http"
import type { AddressInfo } from "net"
import { MongoPaging } from "@/runtime/paging"
import type { MongoClient } from "mongodb"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { changeStreamsOn, cleanCollections, connectTestMongo, getTestMongoUri } from "../helpers/mongo"
import { createWsClient } from "../helpers/wsClient"
import DB from "@/db"
import { attachMogobaseRelay } from "@/relay"
import { defineModel } from "@/runtime/models"
import { attachMogobaseWebSocket } from "@/server/attachWs"
import { mutation, query, v } from "@/server/handlers"
import type { Authorize } from "@/server/socketCaller"

const MODEL = "relay_rows"
const SYNCED = "relay_synced"
const person = new AsyncLocalStorage<string>()
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))
const gate = () => {
  let open!: () => void
  return { passed: new Promise<void>((res) => (open = res)), open }
}

let mongo: MongoClient
// The people the owner accepts, and for how long a token of each lasts.
let accepted: Record<string, number>
// The people the relay's app can get a token for: null is signed out, "down" an outage.
let signedIn: Record<string, string | null | "down">
let tokensAsked: number
// Every handler run at the owner, as "<handler> <person>".
let runs: string[]
// When set, a run of remote.slow waits here once it has read.
let hold: { passed: Promise<void>; open: () => void } | undefined
let stops: (() => Promise<unknown>)[] = []

// A token is "<person>" or "<person>#<n>": the relay's app makes a new one each time it is asked.
const authorize: Authorize = async (token) => {
  const who = token.split("#")[0]
  if (!(who in accepted)) return null
  return {
    id: who,
    headers: { "x-person": who },
    expiresAt: Date.now() + accepted[who],
    allow: (name) => name !== "remote.private",
    run: (fn) => person.run(who, fn),
  }
}

async function startOwner(port = 0) {
  const server = http.createServer()
  const wss = attachMogobaseWebSocket(server, "/ws", { authorize, refetchDebounceMs: 20 })
  let handshakes = 0
  server.on("request", (_req, res) => res.end())
  wss.on("connection", () => handshakes++)
  await new Promise<void>((res) => server.listen(port, "127.0.0.1", res))
  let stopped: Promise<void> | undefined
  const stop = () =>
    (stopped ??= (async () => {
      await wss.stop()
      await new Promise<void>((res) => server.close(() => res()))
    })())
  stops.push(stop)
  const at = (server.address() as AddressInfo).port
  return { wss, stop, port: at, url: `ws://127.0.0.1:${at}/ws`, handshakes: () => handshakes }
}

/** A relay that knows its people by cookie, and passes every `remote.*` query to the owner. */
async function startRelay(url: string) {
  const server = http.createServer()
  const wss = attachMogobaseRelay(server, "/ws", {
    accept: (req) => {
      const who = /person=(\w+)/.exec(req.headers.cookie ?? "")?.[1]
      if (!who) return null
      const owner = {
        url,
        token: async () => {
          const token = signedIn[who]
          if (token === "down") throw new Error("the sign-in service is down")
          return token && `${token}#${++tokensAsked}`
        },
      }
      return (name) => (name.startsWith("remote.") ? owner : null)
    },
  })
  await new Promise<void>((res) => server.listen(0, "127.0.0.1", res))
  const stop = async () => {
    await wss.stop()
    await new Promise<void>((res) => server.close(() => res()))
  }
  stops.push(stop)
  return { wss, url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws` }
}

async function browser(url: string, who: string) {
  const client = createWsClient(url, { cookie: `person=${who}` })
  stops.push(async () => client.ws.terminate())
  await client.open()
  const answers = (sid: unknown) => client.inbox.filter((m) => m.sid === sid)
  const errors = () => client.inbox.filter((m) => m.success === false)
  return { ...client, answers, errors, last: (sid: unknown) => answers(sid).at(-1) }
}

const write = (_id: string, n: number) => DB.model(MODEL).updateOne({ _id: _id as any }, { $set: { n } })

beforeAll(async () => {
  process.env.MONGO_URI = getTestMongoUri()
  process.env.MONGO_DB = "mogobase_test_integration"
  await DB.connect()
  mongo = (await connectTestMongo()).client
  defineModel(MODEL)
  defineModel(SYNCED, undefined, { sync: true })
  const ran = (name: string) => runs.push(`${name} ${person.getStore()}`)
  const mine = (ctx: any) => ctx.db.model(MODEL).findOne({ _id: `${person.getStore()}0` })
  // What a person sees is decided by who the run is for, as the scope and as the headers say it.
  query("remote.mine", {
    args: v.object({}),
    handler: async (_args, ctx: any) => {
      ran("mine")
      ctx.watch(MODEL)
      return { scope: person.getStore(), header: ctx.headers.get("x-person"), n: (await mine(ctx))?.n }
    },
  })
  query("remote.slow", {
    args: v.object({}),
    handler: async (_args, ctx: any) => {
      ran("slow")
      ctx.watch(MODEL)
      const row = await mine(ctx)
      await hold?.passed
      return row?.n
    },
  })
  query("remote.page", {
    args: v.object({ paginationOpts: v.any().optional() }),
    handler: async (args, ctx: any) => {
      ran("page")
      ctx.watch(MODEL)
      return MongoPaging.find(ctx.db.model(MODEL), { query: { of: person.getStore() }, sortAscending: true, ...args.paginationOpts })
    },
  })
  query("remote.private", { args: v.object({}), handler: async () => (ran("private"), "private") })
  mutation("remote.write", { args: v.object({}), handler: async () => ran("write") })
})

afterAll(() => mongo.close())

beforeEach(async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {})
  accepted = { ann: 60_000, bob: 60_000 }
  signedIn = { ann: "ann", bob: "bob" }
  tokensAsked = 0
  runs = []
  hold = undefined
  await cleanCollections(mongo.db("mogobase_test_integration"), [MODEL, SYNCED])
  await DB.model(MODEL).insertMany(["ann", "bob"].flatMap((of) => Array.from({ length: 7 }, (_, i) => ({ _id: `${of}${i}` as any, of, n: 0 }))))
})

afterEach(async () => {
  hold?.open()
  for (const stop of stops.splice(0).reverse()) await stop()
  delete process.env.MOGOBASE_URL
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe("remote live queries", () => {
  it("a write in the owner's database reaches the browser, and nothing runs in between", async () => {
    const owner = await startOwner()
    const ann = await browser((await startRelay(owner.url)).url, "ann")
    ann.send({ type: "query", name: "remote.mine", sid: "m", rid: 1 })
    expect(await ann.waitFor((m) => m.sid === "m")).toEqual({ type: "QueryResult", success: true, data: { scope: "ann", header: "ann", n: 0 }, sid: "m", rid: 1 })
    await pause(1_500)
    expect(runs).toEqual(["mine ann"]) // not polled
    await write("ann0", 5)
    await ann.waitFor((m) => m.data?.n === 5)
    expect(runs).toEqual(["mine ann", "mine ann"])
  })

  it("a paginated query with two pages loaded sends its whole window again after a change, before and after a renewal", async () => {
    accepted.ann = 1_500 // renewed about every second
    const owner = await startOwner()
    const ann = await browser((await startRelay(owner.url)).url, "ann")
    ann.send({ type: "paginated-query", name: "remote.page", sid: "p", args: { paginationOpts: { limit: 2 } } })
    await ann.waitFor((m) => m.type === "PaginatedQueryResult")
    ann.send({ type: "paginated-query-load-next", sid: "p" })
    expect((await ann.waitFor((m) => m.type === "PaginatedQueryPage")).data.results.map((r: any) => r._id)).toEqual(["ann2", "ann3"])
    const window = (n: number) => (m: any) => m.type === "PaginatedQueryResult" && m.data.results[3]?.n === n
    const ids = (m: any) => m.data.results.map((r: any) => r._id)

    await write("ann3", 1) // on the second page
    expect(ids(await ann.waitFor(window(1)))).toEqual(["ann0", "ann1", "ann2", "ann3"])
    expect(tokensAsked).toBe(1)

    await vi.waitFor(() => expect(tokensAsked).toBeGreaterThanOrEqual(3), { timeout: 6_000 })
    await pause(1_500) // past the end of the first two tokens
    await write("ann3", 2)
    expect(ids(await ann.waitFor(window(2)))).toEqual(["ann0", "ann1", "ann2", "ann3"])
    expect(owner.handshakes()).toBe(1) // renewed in place
    expect(ann.errors()).toEqual([])
  })

  it("two people on one relay never see each other's answers, and each run is its own person's, re-runs included", async () => {
    const owner = await startOwner()
    const { url } = await startRelay(owner.url)
    const people = { ann: await browser(url, "ann"), bob: await browser(url, "bob") }
    // The same sids, rids and names on both, so that nothing but the connection tells them apart.
    for (const tab of Object.values(people)) {
      tab.send({ type: "query", name: "remote.mine", sid: 1, rid: 1 })
      tab.send({ type: "paginated-query", name: "remote.page", sid: 2, rid: 2, args: { paginationOpts: { limit: 2 } } })
    }
    for (const tab of Object.values(people)) {
      await tab.waitFor((m) => m.sid === 1)
      await tab.waitFor((m) => m.sid === 2)
      tab.send({ type: "paginated-query-load-next", sid: 2, rid: 3 })
    }
    for (const tab of Object.values(people)) await tab.waitFor((m) => m.type === "PaginatedQueryPage")
    for (let n = 1; n <= 5; n++) {
      await Promise.all([write("ann0", n), write("bob0", n * 10)])
      await people.ann.waitFor((m) => m.data?.n === n)
      await people.bob.waitFor((m) => m.data?.n === n * 10)
    }
    for (const [who, tab] of Object.entries(people)) {
      expect(tab.answers(1).length).toBeGreaterThanOrEqual(6)
      for (const m of tab.answers(1)) expect(m.data).toMatchObject({ scope: who, header: who })
      expect(tab.answers(2).filter((m) => m.type === "PaginatedQueryResult").length).toBeGreaterThanOrEqual(2)
      for (const m of tab.answers(2)) for (const row of m.data.results) expect(row.of).toBe(who)
    }
    expect(owner.wss.clients.size).toBe(2)
  })

  it("a person the owner stops accepting gets nothing more, a run in flight included, and is told so", async () => {
    accepted = { ann: 2_000, bob: 60_000 }
    const owner = await startOwner()
    const { url } = await startRelay(owner.url)
    const [ann, bob] = [await browser(url, "ann"), await browser(url, "bob")]
    for (const tab of [ann, bob]) tab.send({ type: "query", name: "remote.slow", sid: 1 })
    for (const tab of [ann, bob]) await tab.waitFor((m) => m.sid === 1)
    delete accepted.ann
    hold = gate()
    await Promise.all([write("ann0", 7), write("bob0", 7)])
    await vi.waitFor(() => expect(runs).toEqual(expect.arrayContaining(["slow ann", "slow ann", "slow bob", "slow bob"])))
    await ann.waitFor((m) => m.ended)
    hold.open()
    expect((await bob.waitFor((m) => m.data === 7)).sid).toBe(1) // the run itself does answer
    await write("ann0", 8)
    await pause(500)
    expect(ann.answers(1)).toEqual([
      { type: "QueryResult", success: true, data: 0, sid: 1 },
      { type: "QueryResult", success: false, error: "Unauthorized", ended: true, sid: 1 },
    ])
    expect(runs.filter((r) => r === "slow ann")).toHaveLength(2)
  })

  it("a token that ends unrenewed (its source is down) ends the answers too, without an error, until it is back", async () => {
    accepted.ann = 1_500
    const owner = await startOwner()
    const ann = await browser((await startRelay(owner.url)).url, "ann")
    ann.send({ type: "query", name: "remote.slow", sid: 1 })
    await ann.waitFor((m) => m.sid === 1)
    signedIn.ann = "down"
    hold = gate()
    await write("ann0", 7)
    await vi.waitFor(() => expect(runs).toHaveLength(2))
    await vi.waitFor(() => expect(owner.wss.clients.size).toBe(0), { timeout: 3_000 })
    hold.open()
    await pause(500)
    expect(ann.inbox).toHaveLength(1)
    signedIn.ann = "ann"
    expect(await ann.waitFor((m) => m.data === 7, 8_000)).toMatchObject({ sid: 1, success: true })
    expect(ann.errors()).toEqual([])
  })

  it("signing out ends them", async () => {
    accepted.ann = 1_500
    const owner = await startOwner()
    const ann = await browser((await startRelay(owner.url)).url, "ann")
    ann.send({ type: "query", name: "remote.mine", sid: 1 })
    await ann.waitFor((m) => m.sid === 1)
    signedIn.ann = null
    expect(await ann.waitFor((m) => m.ended)).toMatchObject({ sid: 1, error: "Unauthorized" })
    await vi.waitFor(() => expect(owner.wss.clients.size).toBe(0))
  })

  it("an owner that restarts: the browser sees no error and is live again", async () => {
    const owner = await startOwner()
    const ann = await browser((await startRelay(owner.url)).url, "ann")
    ann.send({ type: "query", name: "remote.mine", sid: 1 })
    ann.send({ type: "paginated-query", name: "remote.page", sid: 2, args: { paginationOpts: { limit: 2 } } })
    await ann.waitFor((m) => m.sid === 1)
    await ann.waitFor((m) => m.sid === 2)
    await owner.stop()
    await write("ann0", 3) // while it is down
    await pause(1_000)
    expect(ann.inbox).toHaveLength(2)
    const again = await startOwner(owner.port)
    await ann.waitFor((m) => m.data?.n === 3, 8_000)
    await vi.waitFor(() => expect(ann.last(2).data.results[0].n).toBe(3))
    expect(again.handshakes()).toBe(1)
    await write("ann0", 4)
    await ann.waitFor((m) => m.data?.n === 4)
    await vi.waitFor(() => expect(ann.last(2).data.results[0].n).toBe(4))
    expect(ann.errors()).toEqual([])
  })

  it("an owner that refuses: the browser's live queries end", async () => {
    const owner = await startOwner()
    const ann = await browser((await startRelay(owner.url)).url, "ann")
    ann.send({ type: "query", name: "remote.mine", sid: 1 })
    ann.send({ type: "paginated-query", name: "remote.page", sid: 2, args: { paginationOpts: { limit: 2 } } })
    await ann.waitFor((m) => m.sid === 1)
    await ann.waitFor((m) => m.sid === 2)
    delete accepted.ann
    await owner.stop()
    await startOwner(owner.port)
    await ann.waitFor((m) => m.ended && m.sid === 2, 8_000)
    expect(ann.errors()).toEqual([
      { type: "QueryResult", success: false, error: "Unauthorized", ended: true, sid: 1 },
      { type: "PaginatedQueryResult", success: false, error: "Unauthorized", ended: true, sid: 2 },
    ])
    expect(ann.ws.readyState).toBe(ann.ws.OPEN)
  })

  it("a browser cannot reach a disallowed query, a mutation, sync or the renewal message", async () => {
    await DB.model(SYNCED).insertOne({ _id: "s" as any, secret: 1 })
    const owner = await startOwner()
    const ann = await browser((await startRelay(owner.url)).url, "ann")
    ann.send({ type: "query", name: "remote.mine", sid: "mine" })
    await ann.waitFor((m) => m.sid === "mine")

    // Refused as a name nobody has.
    for (const [sid, name] of [["p", "remote.private"], ["u", "remote.unknown"], ["l", "local.unknown"]]) ann.send({ type: "query", name, sid })
    for (const [sid, name] of [["p", "remote.private"], ["u", "remote.unknown"], ["l", "local.unknown"]])
      expect(await ann.waitFor((m) => m.sid === sid)).toEqual({ type: "QueryResult", success: false, error: `Query ${name} not found`, ended: true, sid })

    ann.send({ type: "mutation", name: "remote.write", args: {}, rid: "w" })
    expect(await ann.waitFor((m) => m.rid === "w")).toMatchObject({ type: "MutationResult", success: false })
    ann.send({ type: "sync-pull", model: SYNCED, checkpoint: null })
    expect(await ann.waitFor((m) => m.type === "SyncPullResult")).toMatchObject({ success: false, documents: [] })
    ann.send({ type: "sync-push", model: SYNCED, rows: [{ _id: "x" }] })
    expect(await ann.waitFor((m) => m.type === "SyncPushResult")).toMatchObject({ success: false })
    ann.send({ type: "sync-subscribe", models: [SYNCED] })
    // Another person's token, which the owner itself would take for what it is and close the connection.
    ann.send({ type: "authorize", token: "bob", rid: "a" })
    expect(await ann.waitFor((m) => m.rid === "a")).toMatchObject({ success: false, error: "Unknown type: authorize" })

    await DB.model(SYNCED).updateOne({ _id: "s" as any }, { $set: { secret: 2 } })
    await write("ann0", 2)
    expect((await ann.waitFor((m) => m.data?.n === 2)).data.scope).toBe("ann")
    expect(ann.inbox.filter((m) => m.type === "sync-stream")).toEqual([])
    expect(await DB.model(SYNCED).findOne({ _id: "x" as any })).toBeNull()
    expect(new Set(runs)).toEqual(new Set(["mine ann"]))
    expect(owner.handshakes()).toBe(1)
  })

  it("the bundled hooks' client works through it unchanged, with a socket per tab and with one per live query", async () => {
    const owner = await startOwner()
    const relay = await startRelay(owner.url)
    vi.stubGlobal("BroadcastChannel", undefined)
    // Node's own WebSocket, with the cookie a browser would send.
    vi.stubGlobal("WebSocket", class extends WebSocket { constructor(url: string) { super(url, { headers: { cookie: "person=ann" } } as any) } })
    process.env.MOGOBASE_URL = relay.url.replace("ws:", "http:").replace("/ws", "")
    const { openLive } = await import("@/client/hooks/wsConnect")
    for (const shared of [true, false]) {
      const [mine, page]: any[][] = [[], []]
      const open = [
        openLive({ type: "query", name: "remote.mine", args: {} }, (f) => mine.push(f), shared),
        openLive({ type: "paginated-query", name: "remote.page", args: { paginationOpts: { limit: 2 } } }, (f) => page.push(f), shared),
      ]
      await vi.waitFor(() => expect([mine.length, page.length]).toEqual([1, 1]), { timeout: 3_000 })
      open[1].send({ type: "paginated-query-load-next" })
      await vi.waitFor(() => expect(page.at(-1)).toMatchObject({ type: "PaginatedQueryPage", success: true }))
      const n = shared ? 1 : 2
      await write("ann0", n)
      await vi.waitFor(() => expect(mine.at(-1).data).toMatchObject({ scope: "ann", n }))
      await vi.waitFor(() => expect(page.at(-1).data.results.map((r: any) => [r._id, r.n])).toEqual([["ann0", n], ["ann1", 0], ["ann2", 0], ["ann3", 0]]))
      expect(relay.wss.clients.size).toBe(shared ? 1 : 2)
      for (const live of open) live.close()
      await vi.waitFor(() => expect(owner.wss.clients.size).toBe(0), { timeout: 8_000 }) // a tab's socket closes 5 s after its last
    }
  })

  it("leaves no socket, timer or change stream once everything closes", async () => {
    const owner = await startOwner()
    const relay = await startRelay(owner.url)
    const set = vi.spyOn(globalThis, "setTimeout")
    const pending = () => set.mock.results.filter((r) => !(r.value as any)._destroyed).length
    const [ann, bob] = [await browser(relay.url, "ann"), await browser(relay.url, "bob")]
    for (const tab of [ann, bob]) {
      tab.send({ type: "query", name: "remote.mine", sid: 1 })
      tab.send({ type: "paginated-query", name: "remote.page", sid: 2, args: { paginationOpts: { limit: 2 } } })
      await tab.waitFor((m) => m.sid === 1)
      await tab.waitFor((m) => m.sid === 2)
    }
    expect([owner.wss.clients.size, relay.wss.clients.size]).toEqual([2, 2])
    await vi.waitFor(async () => expect(await changeStreamsOn(mongo, MODEL)).toBeGreaterThan(0))
    expect(pending()).toBeGreaterThanOrEqual(4) // each connection's expiry and renewal

    // One browser leaves: the other's are untouched.
    ann.ws.terminate()
    await vi.waitFor(() => expect([owner.wss.clients.size, relay.wss.clients.size]).toEqual([1, 1]))
    await write("bob0", 1)
    await bob.waitFor((m) => m.data?.n === 1)

    await bob.close()
    await vi.waitFor(() => expect([owner.wss.clients.size, relay.wss.clients.size]).toEqual([0, 0]))
    await vi.waitFor(async () => expect(await changeStreamsOn(mongo, MODEL)).toBe(0), { timeout: 5_000 })
    await vi.waitFor(() => expect(pending()).toBe(0), { timeout: 5_000 })
    const asked = tokensAsked
    await pause(1_000)
    expect(tokensAsked).toBe(asked)
  })
})
