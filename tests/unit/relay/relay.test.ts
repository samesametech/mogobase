// The relay (mogobase/relay), against owners the test plays itself. With a real owner: tests/integration/relay.test.ts.
import http from "http"
import type { AddressInfo } from "net"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import WebSocket from "ws"
import { attachMogobaseRelay, type RelayOptions, type RelayOwner } from "@/relay"
import { fakeOwner } from "../../helpers/fakeOwner"
import { keptInMemory } from "../../helpers/keptInMemory"
import { shortTimers } from "../../helpers/shortTimers"
import { createWsClient } from "../../helpers/wsClient"

type Owner = Awaited<ReturnType<typeof fakeOwner>>
let cleanups: (() => unknown)[] = []
let warn: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  warn = vi.spyOn(console, "warn").mockImplementation(() => {})
})
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  vi.restoreAllMocks()
})

// JSON that parses, and overflows the stack of what stringifies it (a thread's is larger than a process's).
const deep = "[".repeat(32_000) + "]".repeat(32_000)
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function owner(port?: number): Promise<Owner> {
  const o = await fakeOwner(port)
  cleanups.push(o.stop)
  return o
}

/** A relay whose `a.*` queries one owner answers and whose `b.*` another. */
async function relay(owners: Record<string, RelayOwner>, options: Partial<RelayOptions> = {}) {
  const server = http.createServer()
  const wss = attachMogobaseRelay(server, "/ws", { accept: () => (name) => owners[name.split(".")[0]], ...options })
  await new Promise<void>((res) => server.listen(0, res))
  const stop = async () => {
    await wss.stop()
    await new Promise<void>((res) => server.close(() => res()))
  }
  cleanups.push(stop)
  return { server, wss, stop, url: `ws://localhost:${(server.address() as AddressInfo).port}/ws` }
}

async function browser(url: string, headers?: Record<string, string>) {
  const client = createWsClient(url, headers)
  cleanups.push(() => client.ws.terminate())
  await client.open()
  return client
}

const at = (o: Owner, token: RelayOwner["token"] = () => "t"): RelayOwner => ({ url: o.url, token })
const got = (o: Owner, i = 0) => o.sockets[i]?.got ?? []
const statusOf = (url: string) =>
  new Promise<number>((resolve) => {
    const ws = new WebSocket(url)
    ws.on("error", () => resolve(0))
    ws.on("open", () => (ws.terminate(), resolve(101)))
    ws.on("unexpected-response", (_req, res) => (resolve(res.statusCode!), ws.terminate()))
  })

describe("relay: what it keeps of a live query", () => {
  it("is its text, which may be twenty times shorter than what it stands for", async () => {
    const a = await owner()
    await a.stop()
    const { url } = await relay({ a: at(a) })
    const client = await browser(url)
    const heard = await keptInMemory("kept-mark", async () => {
      client.send({ type: "paginated-query", name: "a.x", sid: 1, rid: "r1", args: { list: ["kept-mark"] } })
      client.send({ type: "paginated-query-load-next", sid: 1, rid: "r2" })
      client.send({ type: "unsubscribe", sid: 2 })
      await client.waitFor((m) => m.type === "Unsubscribed")
    })
    expect(heard).toEqual({ made: expect.any(Number), kept: 0 })
    expect(heard.made).toBeGreaterThan(1)
  })

  it("is not gone through again for each of its page loads, and after a reconnect is asked with the latest's rid", async () => {
    const a = await owner()
    const { url } = await relay({ a: at(a) })
    const client = await browser(url)
    const [parse, stringify] = [vi.spyOn(JSON, "parse"), vi.spyOn(JSON, "stringify")]
    client.send({ type: "paginated-query", name: "a.x", sid: 1, rid: "r0", args: { list: ["kept-mark"] } })
    await vi.waitFor(() => expect(got(a)).toHaveLength(1))
    parse.mockClear()
    stringify.mockClear()
    for (let n = 1; n <= 5; n++) client.send({ type: "paginated-query-load-next", sid: 1, rid: `r${n}` })
    await vi.waitFor(() => expect(got(a)).toHaveLength(6))
    const whole = [...parse.mock.calls.map(([text]) => String(text)), ...stringify.mock.results.map((r) => String(r.value))]
    expect(whole.length).toBeGreaterThan(5)
    expect(whole.filter((text) => text.includes("kept-mark"))).toEqual([])
    vi.restoreAllMocks()
    a.sockets[0].ws.terminate()
    await vi.waitFor(() => expect(got(a, 1)).toEqual([{ type: "paginated-query", name: "a.x", sid: 1, rid: "r5", args: { list: ["kept-mark"] } }]), 5000)
  })
})

describe("relay: accepting a browser", () => {
  it("accept decides: null is 401, a throw 503", async () => {
    let answer: RelayOptions["accept"] = () => () => null
    const { url } = await relay({}, { accept: (req) => answer(req) })
    expect(await statusOf(url)).toBe(101)
    answer = async () => null
    expect(await statusOf(url)).toBe(401)
    answer = async () => Promise.reject(new Error("down"))
    expect(await statusOf(url)).toBe(503)
  })
})

describe("relay: what goes upstream", () => {
  it("one connection per owner, on first use, with the token and the app's headers and nothing of the browser's", async () => {
    const [a, b] = [await owner(), await owner()]
    const { url } = await relay({ a: { ...at(a, () => "ann"), headers: { "x-mode": "test" } }, b: at(b) })
    const tab = await browser(url, { cookie: "session=secret", "x-from-browser": "1", authorization: "Bearer browser", origin: "https://app", host: "app" })
    await pause(50)
    expect(a.handshakes + b.handshakes).toBe(0)
    tab.send({ type: "query", name: "a.one", sid: 1, rid: 5, args: { x: 1 } })
    tab.send({ type: "paginated-query", name: "a.two", sid: 2 })
    await vi.waitFor(() => expect(got(a)).toHaveLength(2))
    expect(got(a)[0]).toEqual({ type: "query", name: "a.one", sid: 1, rid: 5, args: { x: 1 } })
    expect(a.handshakes).toBe(1)
    expect(b.handshakes).toBe(0)
    const { headers } = a.sockets[0]
    expect(headers.authorization).toBe("Bearer ann")
    expect(headers["x-mode"]).toBe("test")
    expect(JSON.stringify(headers)).not.toMatch(/secret|x-from-browser|https:\/\/app|Bearer browser/)
  })

  it("never shares a connection between two browsers", async () => {
    const a = await owner()
    const { url } = await relay({ a: at(a) })
    const tabs = [await browser(url), await browser(url)]
    for (const tab of tabs) tab.send({ type: "query", name: "a.one", sid: 1 })
    await vi.waitFor(() => expect(a.sockets.map((s) => s.got.length)).toEqual([1, 1]))
    a.sockets[0].send({ type: "QueryResult", success: true, data: "first", sid: 1 })
    a.sockets[1].send({ type: "QueryResult", success: true, data: "second", sid: 1 })
    const answers = await Promise.all(tabs.map((tab) => tab.waitFor((m) => m.sid === 1)))
    expect(answers.map((m) => m.data).sort()).toEqual(["first", "second"])
  })

  it("only live-query messages: the rest is answered here, the renewal message included", async () => {
    const a = await owner()
    const { url } = await relay({ a: at(a) })
    const tab = await browser(url)
    tab.send({ type: "query", name: "a.one", sid: 1 })
    await vi.waitFor(() => expect(got(a)).toHaveLength(1))
    tab.send({ type: "authorize", token: "stolen", rid: "r" })
    tab.send({ type: "mutation", name: "a.write", rid: "m" })
    tab.send({ type: "sync-pull", model: "rows" })
    tab.send({ type: "sync-push", model: "rows", rows: [{}] })
    tab.send({ type: "sync-subscribe", models: ["rows"] })
    tab.send({ type: "Authorized", success: true, expiresIn: 1 })
    tab.ws.send("{oops")
    // Two keys of one name: what is checked and what is sent are the same one.
    tab.ws.send('{"type":"query","name":"a.one","type":"authorize","token":"stolen","rid":"d"}')
    tab.send({ type: "unsubscribe", sid: "last" })
    await tab.waitFor((m) => m.sid === "last")
    expect(await tab.waitFor((m) => m.rid === "r")).toEqual({ success: false, error: "Unknown type: authorize", rid: "r" })
    expect(await tab.waitFor((m) => m.rid === "d")).toMatchObject({ error: "Unknown type: authorize" })
    expect(await tab.waitFor((m) => m.rid === "m")).toMatchObject({ type: "MutationResult", success: false })
    expect(await tab.waitFor((m) => m.type === "SyncPullResult")).toMatchObject({ success: false, error: "Forbidden", documents: [] })
    expect(await tab.waitFor((m) => m.type === "SyncPushResult")).toMatchObject({ success: false, error: "Forbidden" })
    expect(tab.inbox.some((m) => m.error === "Invalid JSON")).toBe(true)
    await pause(50)
    expect(got(a)).toHaveLength(1)
  })

  it("a name no owner has is refused here, as is one the route throws on", async () => {
    const a = await owner()
    const route = (name: string) => {
      if (name === "b.throws") throw new Error("bad route")
      return name.startsWith("a.") ? at(a) : null
    }
    const { url } = await relay({}, { accept: () => route })
    const tab = await browser(url)
    for (const [i, name] of ["c.none", "b.throws", { $ne: 1 }].entries()) {
      tab.send({ type: "query", name, sid: i })
      expect(await tab.waitFor((m) => m.sid === i)).toMatchObject({ type: "QueryResult", success: false, ended: true, error: expect.stringMatching(/^Query .* not found$/) })
    }
    expect(a.handshakes).toBe(0)
  })
})

describe("relay: what comes back", () => {
  it("frames reach the browser as the owner sent them, its token frames aside", async () => {
    const a = await owner()
    a.expiresIn = 60_000
    const { url } = await relay({ a: at(a) })
    const tab = await browser(url)
    const raw: string[] = []
    tab.ws.on("message", (data) => raw.push(String(data)))
    tab.send({ type: "query", name: "a.one", sid: "x", rid: 3 })
    await vi.waitFor(() => expect(got(a)).toHaveLength(1))
    const sent = '{ "rid":3, "type":"QueryResult","success":true, "data":{"n":1.50},"sid":"x" }'
    a.sockets[0].ws.send(sent)
    a.sockets[0].send({ type: "PaginatedQueryPage", success: true, sid: "unheld", data: "not for anything the tab asked" })
    await vi.waitFor(() => expect(raw.length).toBeGreaterThan(0))
    await pause(50)
    expect(raw).toEqual([sent])
  })

  it("a load and an unsubscribe go to the owner that holds the sid", async () => {
    const [a, b] = [await owner(), await owner()]
    const { url } = await relay({ a: at(a), b: at(b) })
    const tab = await browser(url)
    tab.send({ type: "paginated-query", name: "a.page", sid: 1 })
    tab.send({ type: "paginated-query", name: "b.page", sid: 2 })
    await vi.waitFor(() => expect([got(a).length, got(b).length]).toEqual([1, 1]))
    tab.send({ type: "paginated-query-load-next", sid: 2, rid: 7 })
    tab.send({ type: "paginated-query-load-previous", sid: 1 })
    tab.send({ type: "unsubscribe", sid: 2, rid: 8 })
    expect(await tab.waitFor((m) => m.rid === 8)).toEqual({ type: "Unsubscribed", sid: 2, rid: 8 })
    await vi.waitFor(() => expect(got(b)).toHaveLength(3))
    expect(got(b).slice(1)).toEqual([{ type: "paginated-query-load-next", sid: 2, rid: 7 }, { type: "unsubscribe", sid: 2 }])
    expect(got(a).slice(1)).toEqual([{ type: "paginated-query-load-previous", sid: 1 }])
    // Nothing holds these: answered here, as a server with no such subscription does.
    tab.send({ type: "paginated-query-load-next", sid: 2, rid: 9 })
    expect(await tab.waitFor((m) => m.rid === 9)).toMatchObject({ type: "PaginatedQueryPage", success: false, direction: "next", error: "No active paginated subscription" })
    tab.send({ type: "query", name: "a.one", sid: { not: "a sid" }, rid: 10 })
    expect(await tab.waitFor((m) => m.rid === 10)).toMatchObject({ success: false, error: expect.stringMatching(/^Invalid sid/) })
  })

  it("a sid re-used for another owner's query ends the first, whose late answers are not taken for the second's", async () => {
    const [a, b] = [await owner(), await owner()]
    const { url } = await relay({ a: at(a), b: at(b) })
    const tab = await browser(url)
    tab.send({ type: "query", name: "a.one", sid: 1 })
    await vi.waitFor(() => expect(got(a)).toHaveLength(1))
    tab.send({ type: "query", name: "b.one", sid: 1 })
    await vi.waitFor(() => expect(got(b)).toHaveLength(1))
    expect(got(a)[1]).toEqual({ type: "unsubscribe", sid: 1 })
    a.sockets[0].send({ type: "QueryResult", success: true, data: "late", sid: 1 })
    a.sockets[0].send({ type: "Unsubscribed", sid: 1 })
    a.sockets[0].send({ type: "QueryResult", success: true, data: "not a's to answer any more", sid: 1 })
    await pause(50)
    b.sockets[0].send({ type: "QueryResult", success: true, data: "b's", sid: 1 })
    await tab.waitFor((m) => m.sid === 1)
    // And back again before the first owner has answered the unsubscribe.
    tab.send({ type: "query", name: "a.one", sid: 1 })
    tab.send({ type: "unsubscribe", sid: 1 })
    tab.send({ type: "query", name: "a.two", sid: 1 })
    await vi.waitFor(() => expect(got(a).at(-1)).toMatchObject({ name: "a.two" }))
    a.sockets[0].send({ type: "QueryResult", success: true, data: "a.one's", sid: 1 })
    a.sockets[0].send({ type: "Unsubscribed", sid: 1 })
    a.sockets[0].send({ type: "QueryResult", success: true, data: "a.two's", sid: 1 })
    await tab.waitFor((m) => m.data === "a.two's")
    expect(tab.inbox.filter((m) => m.type === "QueryResult").map((m) => m.data)).toEqual(["b's", "a.two's"])
  })

  it("works without sids too: one live query per socket, the next replacing it", async () => {
    const [a, b] = [await owner(), await owner()]
    const { url } = await relay({ a: at(a), b: at(b) })
    const tab = await browser(url)
    tab.send({ type: "query", name: "a.one" })
    await vi.waitFor(() => expect(got(a)).toHaveLength(1))
    a.sockets[0].send({ type: "QueryResult", success: true, data: 1 })
    expect(await tab.waitFor((m) => m.data === 1)).toEqual({ type: "QueryResult", success: true, data: 1 })
    tab.send({ type: "query", name: "b.one" })
    await vi.waitFor(() => expect(got(b)).toHaveLength(1))
    expect(got(a)[1]).toEqual({ type: "unsubscribe" })
  })
})

describe("relay: refusals and outages", () => {
  it("an owner's 401 ends every live query of that owner, with the app's text, and no other's", async () => {
    const [a, b] = [await owner(), await owner()]
    a.status = 401
    const { url } = await relay({ a: at(a), b: at(b) }, { refusedError: "Please sign in" })
    const tab = await browser(url)
    tab.send({ type: "query", name: "a.one", sid: 1, rid: "x" })
    tab.send({ type: "paginated-query", name: "a.two", sid: 2 })
    tab.send({ type: "query", name: "b.one", sid: 3 })
    expect(await tab.waitFor((m) => m.sid === 1)).toEqual({ type: "QueryResult", success: false, error: "Please sign in", ended: true, sid: 1, rid: "x" })
    expect(await tab.waitFor((m) => m.sid === 2)).toEqual({ type: "PaginatedQueryResult", success: false, error: "Please sign in", ended: true, sid: 2 })
    await pause(1_200)
    expect(a.handshakes).toBe(1) // not tried again by itself
    expect(tab.inbox.filter((m) => m.sid === 3)).toEqual([])
    a.status = 101
    tab.send({ type: "query", name: "a.one", sid: 1 })
    await vi.waitFor(() => expect(got(a)).toHaveLength(1), { timeout: 2_000 })
  })

  it("so does token() answering null, on connect and on renewal", async () => {
    const a = await owner()
    a.expiresIn = 900
    let token: string | null = null
    const { url } = await relay({ a: at(a, async () => token) })
    const tab = await browser(url)
    tab.send({ type: "query", name: "a.one", sid: 1 })
    expect(await tab.waitFor((m) => m.sid === 1)).toEqual({ type: "QueryResult", success: false, error: "Unauthorized", ended: true, sid: 1 })
    expect(a.handshakes).toBe(0)
    token = "t"
    tab.send({ type: "query", name: "a.one", sid: 2 })
    await vi.waitFor(() => expect(got(a)).toHaveLength(1), { timeout: 2_000 })
    token = null
    expect(await tab.waitFor((m) => m.sid === 2)).toMatchObject({ ended: true })
    await vi.waitFor(() => expect(a.sockets[0].ws.readyState).toBe(WebSocket.CLOSED))
  })

  it("and a renewal the owner refuses (close code 4401)", async () => {
    const a = await owner()
    const { url } = await relay({ a: at(a) })
    const tab = await browser(url)
    tab.send({ type: "query", name: "a.one", sid: 1 })
    await vi.waitFor(() => expect(got(a)).toHaveLength(1))
    a.sockets[0].ws.close(4401)
    expect(await tab.waitFor((m) => m.sid === 1)).toMatchObject({ ended: true })
  })

  it("503, no answer, a dropped connection, an ended token and a token() that throws are outages: no frame, and it resubscribes", async () => {
    const a = await owner()
    vi.spyOn(Math, "random").mockReturnValue(0) // the shortest waits
    const { url } = await relay({ a: at(a, () => (fail-- > 0 ? Promise.reject(new Error("id is down")) : "t")) })
    let fail = 1
    const tab = await browser(url)
    tab.send({ type: "query", name: "a.one", sid: 1 })
    await pause(100)
    expect(a.handshakes).toBe(0)
    a.status = 503
    await vi.waitFor(() => expect(a.handshakes).toBe(1), { timeout: 2_000 })
    a.status = 101
    await vi.waitFor(() => expect(got(a)).toHaveLength(1), { timeout: 3_000 })
    tab.send({ type: "query", name: "a.two", sid: 2, rid: 4 })
    tab.send({ type: "query", name: "a.gone", sid: 3 })
    tab.send({ type: "unsubscribe", sid: 3 })
    await vi.waitFor(() => expect(got(a)).toHaveLength(4))
    for (const [i, drop] of [(s: WebSocket) => s.terminate(), (s: WebSocket) => s.close(4408)].entries()) {
      drop(a.sockets[i].ws)
      await vi.waitFor(() => expect(got(a, i + 1)).toHaveLength(2), { timeout: 9_000 })
      expect(got(a, i + 1)).toEqual([{ type: "query", name: "a.one", sid: 1 }, { type: "query", name: "a.two", sid: 2, rid: 4 }])
    }
    expect(tab.inbox.filter((m) => m.type !== "Unsubscribed")).toEqual([])
    expect(warn.mock.calls.filter(([line]: any[]) => String(line).includes("trying again"))).toHaveLength(1) // not one per attempt
  }, 30_000)

  it("a live query that ended is not asked again after a reconnect, unless the end was of one it replaced", async () => {
    const a = await owner()
    const { url } = await relay({ a: at(a) })
    const tab = await browser(url)
    for (const sid of [1, 2]) tab.send({ type: "query", name: `a.q${sid}`, sid })
    await vi.waitFor(() => expect(got(a)).toHaveLength(2))
    for (const sid of [1, 2]) a.sockets[0].send({ type: "QueryResult", success: false, error: "no", ended: true, sid })
    // Crossed on the wire: the owner's end of sid 2 is of the first query, and the second one's answer follows it.
    tab.send({ type: "query", name: "a.q2", sid: 2 })
    await vi.waitFor(() => expect(got(a)).toHaveLength(3))
    a.sockets[0].send({ type: "QueryResult", success: false, error: "no", ended: true, sid: 2 })
    a.sockets[0].send({ type: "QueryResult", success: true, data: "alive", sid: 2 })
    expect(await tab.waitFor((m) => m.data === "alive")).toMatchObject({ sid: 2 })
    a.sockets[0].ws.terminate()
    await vi.waitFor(() => expect(got(a, 1)).toHaveLength(1), { timeout: 3_000 })
    expect(got(a, 1)[0]).toMatchObject({ name: "a.q2", sid: 2 })
  })

  it("is not asked again and again by a client that asks again at every end", async () => {
    const a = await owner()
    a.status = 401
    const token = vi.fn(() => "t")
    const { url } = await relay({ a: at(a, token) })
    const tab = await browser(url)
    const ask = () => tab.send({ type: "query", name: "a.one", sid: 1 })
    tab.ws.on("message", ask)
    ask()
    await pause(2_500)
    tab.ws.off("message", ask)
    expect(a.handshakes).toBeGreaterThanOrEqual(2) // it is asked again
    expect(a.handshakes).toBeLessThanOrEqual(4)
    expect(token.mock.calls.length).toBeLessThanOrEqual(4)
  })

  it("a token() that still answers the token that has just ended is an outage, for a while", async () => {
    const now = Date.now
    let later = 0
    vi.spyOn(Date, "now").mockImplementation(() => now() + later)
    vi.spyOn(Math, "random").mockReturnValue(0)
    const a = await owner()
    let token = "old"
    const { url } = await relay({ a: at(a, () => token) })
    const end = async (i: number, status: number) => {
      await vi.waitFor(() => expect(got(a, i)).toHaveLength(1), { timeout: 4_000 })
      a.status = status
      a.sockets[i].ws.close(4408)
    }
    const tab = await browser(url)
    tab.send({ type: "query", name: "a.one", sid: 1 })
    await vi.waitFor(() => expect(got(a)).toHaveLength(1))
    token = "renewed"
    a.sockets[0].send({ type: "Authorized", success: true, expiresIn: 600 })
    await vi.waitFor(() => expect(got(a).at(-1)).toEqual({ type: "authorize", token }))
    a.sockets[0].send({ type: "Authorized", success: true, expiresIn: 60_000 })
    await pause(50)
    a.status = 401
    a.sockets[0].ws.close(4408)
    await vi.waitFor(() => expect(a.handshakes).toBe(3), { timeout: 4_000 }) // refused twice
    expect(tab.inbox).toEqual([])
    token = "new"
    a.status = 101
    await end(1, 401)
    token = "newer" // refused, and not for being old
    expect(await tab.waitFor((m) => m.ended)).toMatchObject({ sid: 1, error: "Unauthorized" })

    a.status = 101
    tab.send({ type: "query", name: "a.one", sid: 2 })
    await end(2, 401)
    await pause(50)
    later = 61_000 // longer than a token() needs to notice
    expect(await tab.waitFor((m) => m.ended && m.sid === 2)).toMatchObject({ error: "Unauthorized" })
  }, 20_000)

  it("a renewal refused as its token is about to end is that end, if the token is the one the owner had taken", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0)
    const a = await owner()
    let token = "t"
    const { url } = await relay({ a: at(a, () => token) })
    const tab = await browser(url)
    tab.send({ type: "query", name: "a.one", sid: 1 })
    const refuse = async (i: number) => {
      await vi.waitFor(() => expect(got(a, i)).toHaveLength(1), { timeout: 4_000 })
      a.sockets[i].send({ type: "Authorized", success: true, expiresIn: 600 })
      await vi.waitFor(() => expect(got(a, i).at(-1)).toEqual({ type: "authorize", token }), { timeout: 2_000 })
      a.sockets[i].ws.close(4401)
    }
    await refuse(0)
    await vi.waitFor(() => expect(got(a, 1)).toHaveLength(1), { timeout: 4_000 })
    expect(tab.inbox).toEqual([])
    token = "another"
    await refuse(1)
    expect(await tab.waitFor((m) => m.ended)).toMatchObject({ sid: 1, error: "Unauthorized" })
  }, 10_000)

  it("a frame whose sid is none a browser can have is nobody's, and does not take the process down", async () => {
    const a = await owner()
    const { url } = await relay({ a: at(a) })
    const tab = await browser(url)
    tab.send({ type: "query", name: "a.one", sid: 1 })
    await vi.waitFor(() => expect(got(a)).toHaveLength(1))
    for (const sid of [{ toString: 1, valueOf: 1 }, [], true, "x".repeat(65)]) a.sockets[0].send({ type: "QueryResult", success: true, data: "odd", sid })
    a.sockets[0].send({ type: "QueryResult", success: true, data: "own", sid: 1 })
    await tab.waitFor((m) => m.data === "own")
    expect(tab.inbox).toHaveLength(1)
  })

  it("a token() that never settles is an outage too", async () => {
    const waits = shortTimers({ 10_000: 100 })
    const a = await owner()
    let asked = 0
    const { url } = await relay({ a: at(a, () => (++asked === 1 ? new Promise<string>(() => {}) : "t")) })
    const tab = await browser(url)
    tab.send({ type: "query", name: "a.one", sid: 1 })
    await vi.waitFor(() => expect(got(a)).toHaveLength(1), { timeout: 3_000 })
    expect(asked).toBe(2)
    expect(tab.inbox).toEqual([])
    waits.mockRestore()
  })

  it("with rids, an end of the query a sid held before is not taken for the new one's", async () => {
    const a = await owner()
    const { url } = await relay({ a: at(a) })
    const tab = await browser(url)
    for (const sid of ["replaced", "own", "load"]) tab.send({ type: "paginated-query", name: "a.q1", sid, rid: 1 })
    await vi.waitFor(() => expect(got(a)).toHaveLength(3))
    for (const sid of ["replaced", "own", "load"]) tab.send({ type: "paginated-query", name: "a.q2", sid, rid: 2 })
    for (const rid of [3, 4]) tab.send({ type: "paginated-query-load-next", sid: "load", rid })
    await vi.waitFor(() => expect(got(a)).toHaveLength(8))
    // The first of two loads fails: the owner ends the query there, and does not answer the second.
    for (const [sid, rid] of [["replaced", 1], ["own", 2], ["load", 3]]) a.sockets[0].send({ type: "PaginatedQueryResult", success: false, error: "no", ended: true, sid, rid })
    await tab.waitFor((m) => m.sid === "load")
    expect(tab.inbox).toHaveLength(3)
    a.sockets[0].ws.terminate()
    await vi.waitFor(() => expect(got(a, 1).length).toBeGreaterThan(0), { timeout: 3_000 })
    await pause(50)
    expect(got(a, 1)).toEqual([{ type: "paginated-query", name: "a.q2", sid: "replaced", rid: 2 }])
  })

  it("a load's rid is the live query's from then on, as at the owner: in an end of the relay's own too", async () => {
    const a = await owner()
    const { url } = await relay({ a: at(a) })
    const tab = await browser(url)
    for (const sid of ["list", "other"]) tab.send({ type: "paginated-query", name: "a.q", sid, rid: 1 })
    await vi.waitFor(() => expect(got(a)).toHaveLength(2))
    tab.send({ type: "paginated-query-load-next", sid: "list", rid: 2 })
    tab.send({ type: "paginated-query-load-next", sid: "list" }) // without one it stays
    await vi.waitFor(() => expect(got(a)).toHaveLength(4))
    a.sockets[0].ws.close(4401)
    await vi.waitFor(() => expect(tab.inbox).toHaveLength(2))
    expect(tab.inbox.map((m) => [m.sid, m.rid, m.ended])).toEqual([["list", 2, true], ["other", 1, true]])
  })

  it("a name that makes no text is one no owner has", async () => {
    const { url } = await relay({})
    const tab = await browser(url)
    for (const [sid, name] of ['{"toString":1}', deep].entries()) {
      tab.ws.send(`{"type":"query","sid":${sid},"name":${name}}`)
      expect(await tab.waitFor((m) => m.sid === sid)).toMatchObject({ success: false })
    }
    expect(tab.inbox[0]).toMatchObject({ type: "QueryResult", error: "Query [object Object] not found", ended: true })
  })

  it("a message nested too deep to be passed on is refused, and takes nothing down when its owner is there", async () => {
    const a = await owner()
    const { url } = await relay({ a: at(a) })
    const tab = await browser(url)
    const send = (type: string, sid: number) => tab.ws.send(`{"type":"${type}","name":"a.one","sid":${sid},"rid":1,"args":${deep}}`)
    send("query", 1) // before its owner is connected
    expect(await tab.waitFor((m) => m.sid === 1)).toEqual({ success: false, error: "Invalid message", sid: 1, rid: 1 })
    tab.send({ type: "paginated-query", name: "a.one", sid: 2, rid: 2 })
    await vi.waitFor(() => expect(got(a)).toHaveLength(1))
    for (const type of ["paginated-query", "paginated-query-load-next"]) send(type, 2) // and once it is
    await vi.waitFor(() => expect(tab.inbox).toHaveLength(3))
    a.sockets[0].ws.terminate()
    await vi.waitFor(() => expect(got(a, 1)).toHaveLength(1), { timeout: 3_000 })
    expect(got(a, 1)).toEqual([{ type: "paginated-query", name: "a.one", sid: 2, rid: 2 }]) // the one that was there stays
  })

  it("a load of a query that has no pages is refused here, as the owner would", async () => {
    const a = await owner()
    const { url } = await relay({ a: at(a) })
    const tab = await browser(url)
    tab.send({ type: "query", name: "a.one", sid: 1, rid: 3 })
    tab.send({ type: "paginated-query-load-next", sid: 1, rid: 4 })
    expect(await tab.waitFor((m) => m.rid === 4)).toEqual({ type: "PaginatedQueryPage", success: false, direction: "next", error: "No active paginated subscription", sid: 1, rid: 4 })
    await vi.waitFor(() => expect(got(a)).toHaveLength(1))
    a.sockets[0].send({ type: "QueryResult", success: false, error: "no", ended: true, sid: 1, rid: 3 })
    await tab.waitFor((m) => m.ended)
    tab.send({ type: "query", name: "a.one", sid: 2 })
    await vi.waitFor(() => expect(got(a)).toHaveLength(2))
    a.sockets[0].ws.terminate()
    await vi.waitFor(() => expect(got(a, 1)).toHaveLength(1), { timeout: 3_000 })
    await pause(50)
    expect(got(a, 1).map((m) => m.sid)).toEqual([2]) // the end was seen
  })

  it("a load of a query that has ended is refused here: its owner may go before it answers, and nothing else would", async () => {
    const a = await owner()
    const { url } = await relay({ a: at(a) })
    const tab = await browser(url)
    for (const sid of [1, 2]) tab.send({ type: "paginated-query", name: "a.q", sid, rid: 1 })
    await vi.waitFor(() => expect(got(a)).toHaveLength(2))
    a.sockets[0].send({ type: "PaginatedQueryResult", success: false, error: "no", ended: true, sid: 1, rid: 1 })
    await tab.waitFor((m) => m.ended)
    const load = async (sid: number, rid: number) => tab.send({ type: "paginated-query-load-next", sid, rid })
    load(1, 2)
    expect(await tab.waitFor((m) => m.rid === 2)).toMatchObject({ type: "PaginatedQueryPage", success: false, error: "No active paginated subscription", sid: 1 })
    load(2, 2)
    await vi.waitFor(() => expect(got(a)).toHaveLength(3)) // the live one's goes on
    expect(got(a)[2].sid).toBe(2)
    a.sockets[0].ws.terminate()
    await pause(50)
    load(1, 3)
    expect(await tab.waitFor((m) => m.rid === 3)).toMatchObject({ success: false, sid: 1 })
  })

  it("after a reconnect a query is asked again with the latest load's rid, which that answers, and ends by it", async () => {
    const a = await owner()
    const { url } = await relay({ a: at(a) })
    const tab = await browser(url)
    for (const sid of ["ends", "stays"]) tab.send({ type: "paginated-query", name: "a.q", sid, rid: 1 })
    await vi.waitFor(() => expect(got(a)).toHaveLength(2))
    tab.send({ type: "paginated-query-load-next", sid: "ends", rid: 2 })
    await vi.waitFor(() => expect(got(a)).toHaveLength(3))
    a.sockets[0].ws.terminate()
    await pause(50)
    tab.send({ type: "paginated-query-load-next", sid: "ends", rid: 3 }) // while its owner is away
    await vi.waitFor(() => expect(got(a, 1)).toHaveLength(2), { timeout: 3_000 })
    expect(got(a, 1).map((m) => [m.type, m.sid, m.rid])).toEqual([["paginated-query", "ends", 3], ["paginated-query", "stays", 1]])
    a.sockets[1].send({ type: "PaginatedQueryResult", success: false, error: "no", ended: true, sid: "ends", rid: 3 })
    await tab.waitFor((m) => m.ended)
    a.sockets[1].ws.terminate()
    await vi.waitFor(() => expect(got(a, 2).length).toBeGreaterThan(0), { timeout: 4_000 })
    await pause(50)
    expect(got(a, 2).map((m) => m.sid)).toEqual(["stays"])
  }, 10_000)

  it("a live query without a sid ends too, with `ended`", async () => {
    const a = await owner()
    a.status = 401
    const { url } = await relay({ a: at(a) })
    const tab = await browser(url)
    tab.send({ type: "query", name: "a.one" })
    expect(await tab.waitFor((m) => m.type === "QueryResult")).toEqual({ type: "QueryResult", success: false, error: "Unauthorized", ended: true })
  })

  it("an unsubscribe the owner never answered does not silence its sid on the next connection", async () => {
    const a = await owner()
    const { url } = await relay({ a: at(a) })
    const tab = await browser(url)
    tab.send({ type: "query", name: "a.one", sid: 1 })
    tab.send({ type: "query", name: "a.two", sid: 2 })
    await vi.waitFor(() => expect(got(a)).toHaveLength(2))
    tab.send({ type: "unsubscribe", sid: 1 })
    await vi.waitFor(() => expect(got(a)).toHaveLength(3))
    a.sockets[0].ws.terminate()
    tab.send({ type: "query", name: "a.one", sid: 1 })
    await vi.waitFor(() => expect(got(a, 1)).toHaveLength(2), { timeout: 3_000 })
    a.sockets[1].send({ type: "QueryResult", success: true, data: "back", sid: 1 })
    expect(await tab.waitFor((m) => m.data === "back")).toMatchObject({ sid: 1 })
  })

  it("a new live query does not wait out the backoff", async () => {
    const a = await owner()
    a.status = 503
    const random = vi.spyOn(Math, "random").mockReturnValue(1) // the longest waits: 1 s, 2 s, 4 s
    const { url } = await relay({ a: at(a) })
    const tab = await browser(url)
    tab.send({ type: "query", name: "a.one", sid: 1 })
    await vi.waitFor(() => expect(a.handshakes).toBe(2), { timeout: 2_000 })
    a.status = 101
    await pause(1_050) // of the 2 s
    tab.send({ type: "query", name: "a.two", sid: 2 })
    await vi.waitFor(() => expect(got(a)).toHaveLength(2), { timeout: 500 })
    random.mockRestore()
  })
})

describe("relay: an owner that is down", () => {
  it("is not asked once per new live query", async () => {
    const a = await owner()
    a.status = 503
    const { url } = await relay({ a: at(a) })
    const tab = await browser(url)
    for (let sid = 0; sid < 20; sid++) {
      tab.send({ type: "query", name: "a.one", sid })
      await pause(20)
    }
    expect(a.handshakes).toBeGreaterThanOrEqual(1)
    expect(a.handshakes).toBeLessThanOrEqual(2)
  })

  it("is found out by the heartbeat when it says nothing", async () => {
    const a = await owner()
    const { url } = await relay({ a: at(a) }, { heartbeatMs: 100 })
    const tab = await browser(url)
    tab.send({ type: "query", name: "a.one", sid: 1 })
    await vi.waitFor(() => expect(got(a)).toHaveLength(1))
    await pause(400)
    expect(a.handshakes).toBe(1) // it answers pings
    a.sockets[0].ws.pause()
    await vi.waitFor(() => expect(got(a, 1)).toEqual([{ type: "query", name: "a.one", sid: 1 }]), { timeout: 3_000 })
    expect(tab.inbox).toEqual([])
  })

  // An owner that owes answers reads nothing meanwhile, our pings included: what it sends shows that it lives.
  it("is not taken for dead while it sends, though it does not read", async () => {
    const a = await owner()
    const { url } = await relay({ a: at(a) }, { heartbeatMs: 100 })
    const tab = await browser(url)
    tab.send({ type: "query", name: "a.one", sid: 1 })
    await vi.waitFor(() => expect(got(a)).toHaveLength(1))
    a.sockets[0].ws.pause()
    const sending = setInterval(() => a.sockets[0].send({ type: "QueryResult", success: true, data: 1, sid: 1 }), 30)
    try {
      await pause(2500) // dropped, it would be asked again within a second
      expect(a.handshakes).toBe(1)
    } finally {
      clearInterval(sending)
    }
  })
})

describe("relay: somebody signed out since their socket was accepted", () => {
  // token() itself would go on answering: it has not looked.
  async function tab() {
    const a = await owner()
    a.expiresIn = 900 // renewed after 600
    a.answer = (msg, s) => msg.type === "authorize" && s.send({ type: "Authorized", success: true, expiresIn: 60_000 })
    const accept = vi.fn<(req: http.IncomingMessage) => any>(() => () => at(a))
    const { url } = await relay({}, { accept })
    const client = await browser(url, { cookie: "session=ann" })
    client.send({ type: "query", name: "a.one", sid: 1 })
    await vi.waitFor(() => expect(got(a)).toHaveLength(1))
    return { a, accept, client }
  }

  const closed = (client: Awaited<ReturnType<typeof browser>>) => new Promise<number>((res) => client.ws.on("close", res))

  // Closed, not only told: a browser whose cookie is newer than its socket's connects again and is accepted.
  it("gets no further token: their live queries end, and their socket with them", async () => {
    const { a, accept, client } = await tab()
    accept.mockImplementation((req) => (expect(req.headers.cookie).toBe("session=ann"), null))
    expect(await closed(client)).toBe(4401)
    expect(client.inbox).toEqual([expect.objectContaining({ sid: 1, success: false, ended: true, error: "Unauthorized" })])
    expect(got(a)).toHaveLength(1)
    await vi.waitFor(() => expect(a.sockets[0].ws.readyState).toBe(WebSocket.CLOSED))
  })

  it("somebody who is less than they were gets a token for what they are now", async () => {
    const { a, accept } = await tab()
    const member = vi.fn(() => "member")
    accept.mockImplementation(() => () => at(a, member))
    await vi.waitFor(() => expect(got(a)[1]).toEqual({ type: "authorize", token: "member" }), 3000)
  })

  it.each<[string, (a: Owner, b: Owner) => RelayOwner | null]>([
    ["of no owner", () => null],
    ["of another owner", (_a, b) => at(b)],
    ["of the owner, asked otherwise", (a) => ({ ...at(a), headers: { "x-role": "member" } })],
  ])("somebody whose query is now %s connects again", async (_what, now) => {
    const { a, accept, client } = await tab()
    const b = await owner()
    const token = vi.fn(() => "t")
    const next = now(a, b)
    client.ws.pause() // a browser that leaves the close unanswered
    accept.mockImplementation(() => () => next && { ...next, token })
    await vi.waitFor(() => expect(a.sockets[0].ws.readyState).toBe(WebSocket.CLOSED), 3000)
    client.send({ type: "query", name: "a.one", sid: 2 })
    await pause(200)
    expect([token.mock.calls.length, a.handshakes, b.handshakes]).toEqual([0, 1, 0])
    expect(warn.mock.calls.join()).toContain(a.url) // an app whose answers differ by accident would never connect
    const closing = closed(client)
    client.ws.resume()
    expect(await closing).toBe(4401)
    expect(client.inbox).toEqual([])
  })

  it("owner headers that come in another order are the same", async () => {
    const a = await owner()
    a.expiresIn = 900
    let asked = 0
    const headers = () => (++asked % 2 ? { x: "1", y: "2" } : { y: "2", x: "1" })
    const { url } = await relay({}, { accept: () => () => ({ ...at(a), headers: headers() }) })
    const client = await browser(url)
    client.send({ type: "query", name: "a.one", sid: 1 })
    await vi.waitFor(() => expect(got(a).map((m) => m.type)).toContain("authorize"), 3000)
  })

  // As session middleware does: what it found, it keeps on the request.
  it("is found out though the app keeps the session it found on the request", async () => {
    const a = await owner()
    a.expiresIn = 900
    const sessions = new Set(["session=ann"])
    const accept = (req: any) => {
      Object.setPrototypeOf(req, Object.create(http.IncomingMessage.prototype)) // as an Express app does
      return (req.session ??= sessions.has(req.headers.cookie)) ? () => at(a) : null
    }
    const { url } = await relay({}, { accept })
    const client = await browser(url, { cookie: "session=ann" })
    client.send({ type: "query", name: "a.one", sid: 1 })
    await vi.waitFor(() => expect(got(a)).toHaveLength(1))
    sessions.clear()
    expect(await closed(client)).toBe(4401)
  })

  it("a refusal counts whenever it comes: the answer asked for after it may have been read before", async () => {
    const [a, b] = [await owner(), await owner()]
    const answers: ((route: any) => void)[] = []
    const route = (name: string) => ({ a: at(a), b: at(b) })[name.split(".")[0] as "a"]
    const { url } = await relay({}, { accept: () => (answers.length ? new Promise((res) => answers.push(res)) : (answers.push(() => {}), route)) })
    const client = await browser(url)
    for (const [sid, name] of [[1, "a.one"], [2, "b.one"]]) client.send({ type: "query", name, sid })
    await vi.waitFor(() => expect(answers).toHaveLength(3))
    answers[2](route)
    await vi.waitFor(() => expect(b.handshakes).toBe(1))
    const closing = closed(client)
    answers[1](null)
    expect(await closing).toBe(4401)
    expect(a.handshakes).toBe(0)
  })

  it("the latest answer counts, whichever comes first", async () => {
    const [a, b] = [await owner(), await owner()]
    const answers: ((route: any) => void)[] = []
    const route = (more: object) => (name: string) => ({ a: at(a), b: at(b), ...more })[name.split(".")[0] as "a"]
    const { url } = await relay({}, { accept: () => (answers.length ? new Promise((res) => answers.push(res)) : (answers.push(() => {}), route({}))) })
    const client = await browser(url)
    for (const [sid, name] of [[1, "a.one"], [2, "b.one"]]) client.send({ type: "query", name, sid })
    await vi.waitFor(() => expect(answers).toHaveLength(3))
    answers[2](route({}))
    await vi.waitFor(() => expect(b.handshakes).toBe(1))
    answers[1](route({ staff: at(a) })) // asked before, when they still were
    await vi.waitFor(() => expect(a.handshakes).toBe(1))
    client.send({ type: "query", name: "staff.one", sid: 3 })
    expect(await client.waitFor((m) => m.sid === 3)).toMatchObject({ success: false, ended: true })
  })

  it.each<[string, () => any]>([
    ["", () => Promise.reject(new Error("session store down"))],
    [", its route included,", () => () => { throw new Error("no roles yet") }],
  ])("one the app%s cannot tell of keeps what they have until it can", async (_what, down) => {
    const { a, accept, client } = await tab()
    accept.mockImplementation(down)
    await pause(700)
    expect(got(a)).toHaveLength(1)
    accept.mockImplementation(() => () => at(a))
    await vi.waitFor(() => expect(got(a).map((m) => m.type)).toEqual(["query", "authorize"]), 3000)
    expect(client.inbox).toEqual([])
  })
})

describe("relay: renewing the token", () => {
  it("sends a fresh one before the old one ends, on the same connection, and the browser hears nothing of it", async () => {
    const a = await owner()
    a.expiresIn = 900
    a.answer = (msg, s) => msg.type === "authorize" && s.send({ type: "Authorized", success: true, expiresIn: 60_000 })
    let n = 0
    const { url } = await relay({ a: at(a, () => `t${++n}`) })
    const tab = await browser(url)
    tab.send({ type: "query", name: "a.one", sid: 1 })
    const started = Date.now()
    await vi.waitFor(() => expect(got(a).at(-1)).toEqual({ type: "authorize", token: "t2" }), { timeout: 2_000 })
    expect(Date.now() - started).toBeLessThan(900)
    await pause(700)
    expect(got(a).filter((m) => m.type === "authorize")).toHaveLength(1)
    expect(a.handshakes).toBe(1)
    expect(tab.inbox).toEqual([])
  })

  // Fixed at two thirds, the tabs one owner restart brought back together renewed together, and since each renewal
  // reads every live query again, the owner had their re-runs all at once every time.
  it("comes between half and two thirds of what the token has left, at random", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0)
    const a = await owner()
    a.expiresIn = 1_500
    a.answer = (msg, s) => msg.type === "authorize" && s.send({ type: "Authorized", success: true, expiresIn: 60_000 })
    const { url } = await relay({ a: at(a) })
    const tab = await browser(url)
    tab.send({ type: "query", name: "a.one", sid: 1 })
    const started = Date.now()
    await vi.waitFor(() => expect(got(a).some((m) => m.type === "authorize")).toBe(true), { timeout: 2_000 })
    expect(Date.now() - started).toBeLessThan(900) // half of 1.5 s; two thirds would be 1 s
    vi.restoreAllMocks()
  })

  it("is tried again while token() throws or the owner cannot tell", async () => {
    const a = await owner()
    a.expiresIn = 2_000
    let renewals = 0
    a.answer = (msg, s) => msg.type === "authorize" && s.send(++renewals === 1 ? { type: "Authorized", success: false, error: "down" } : { type: "Authorized", success: true, expiresIn: 60_000 })
    let asked = 0
    const { url } = await relay({ a: at(a, () => (++asked === 2 ? Promise.reject(new Error("id is down")) : `t${asked}`)) })
    const tab = await browser(url)
    tab.send({ type: "query", name: "a.one", sid: 1 })
    await vi.waitFor(() => expect(got(a).filter((m) => m.type === "authorize").map((m) => m.token)).toEqual(["t3", "t4"]), { timeout: 4_000 })
    expect(a.handshakes).toBe(1)
    expect(tab.inbox).toEqual([])
  })

  it("a token renewed for good is not asked for again", async () => {
    const a = await owner()
    a.expiresIn = 900
    a.answer = (msg, s) => msg.type === "authorize" && s.send({ type: "Authorized", success: true, expiresIn: null }) // Infinity, in JSON
    const { url } = await relay({ a: at(a) })
    const tab = await browser(url)
    tab.send({ type: "query", name: "a.one", sid: 1 })
    await pause(2_500)
    expect(got(a).filter((m) => m.type === "authorize")).toHaveLength(1)
  })

  it("a query that comes while a slow token is asked for waits for it, not for a connection of its own", async () => {
    const a = await owner()
    const token = vi.fn(() => pause(1_500).then(() => "t"))
    const { url } = await relay({ a: at(a, token) })
    const tab = await browser(url)
    tab.send({ type: "query", name: "a.one", sid: 1 })
    await vi.waitFor(() => expect(token).toHaveBeenCalledTimes(1))
    tab.send({ type: "query", name: "a.one", sid: 2 })
    await vi.waitFor(() => expect(got(a)).toHaveLength(2), { timeout: 3_000 })
    await pause(1_600)
    expect([token.mock.calls.length, a.handshakes]).toEqual([1, 1])
  })

  it("no connection is made for a live query that has gone by the time the token is there", async () => {
    const a = await owner()
    const answers: (() => void)[] = []
    const { url } = await relay({ a: at(a, () => new Promise<string>((r) => answers.push(() => r("t")))) })
    const tab = await browser(url)
    tab.send({ type: "query", name: "a.one", sid: 1 })
    await vi.waitFor(() => expect(answers).toHaveLength(1))
    tab.send({ type: "unsubscribe", sid: 1 })
    await tab.waitFor((m) => m.type === "Unsubscribed")
    answers[0]()
    await pause(100)
    expect(a.handshakes).toBe(0)
    tab.send({ type: "query", name: "a.one", sid: 1 })
    await vi.waitFor(() => expect(answers).toHaveLength(2))
    answers[1]()
    await vi.waitFor(() => expect(got(a)).toHaveLength(1))
  })

  it("a connection with no live query left is closed even if its token does not end", async () => {
    const waits = shortTimers({ 60_000: 100 })
    const a = await owner()
    const { url } = await relay({ a: at(a) })
    const tab = await browser(url)
    tab.send({ type: "query", name: "a.one", sid: 1 })
    await vi.waitFor(() => expect(got(a)).toHaveLength(1))
    await pause(500)
    expect(a.sockets[0].ws.readyState).toBe(WebSocket.OPEN)
    tab.send({ type: "unsubscribe", sid: 1 })
    await vi.waitFor(() => expect(a.sockets[0].ws.readyState).toBe(WebSocket.CLOSED))
    waits.mockRestore()
  })

  it("a connection with no live query left is closed then, not renewed", async () => {
    const a = await owner()
    a.expiresIn = 900
    const token = vi.fn(() => "t")
    const { url } = await relay({ a: at(a, token) })
    const tab = await browser(url)
    tab.send({ type: "query", name: "a.one", sid: 1 })
    await vi.waitFor(() => expect(got(a)).toHaveLength(1))
    tab.send({ type: "unsubscribe", sid: 1 })
    await vi.waitFor(() => expect(a.sockets[0].ws.readyState).toBe(WebSocket.CLOSED), { timeout: 2_000 })
    expect(token).toHaveBeenCalledTimes(1)
    tab.send({ type: "query", name: "a.one", sid: 1 })
    await vi.waitFor(() => expect(got(a, 1)).toHaveLength(1))
  })
})

describe("relay: bounds per browser socket", () => {
  it("maxSubscriptionsPerSocket: the next is refused, replacing one is not, and an ended one gives up its place", async () => {
    const a = await owner()
    const { url } = await relay({ a: at(a) }, { maxSubscriptionsPerSocket: 2 })
    const tab = await browser(url)
    for (const sid of [1, 2, 3]) tab.send({ type: "query", name: "a.one", sid })
    await vi.waitFor(() => expect(got(a)).toHaveLength(2))
    expect(await tab.waitFor((m) => m.sid === 3)).toEqual({
      type: "QueryResult",
      success: false,
      error: "Too many subscriptions on this socket (at most 2): unsubscribe one first",
      ended: true,
      sid: 3,
    })
    tab.send({ type: "query", name: "a.other", sid: 2 })
    await vi.waitFor(() => expect(got(a).map((m) => m.sid)).toEqual([1, 2, 2]))
    a.sockets[0].send({ type: "QueryResult", success: false, error: "no", ended: true, sid: 1 })
    await tab.waitFor((m) => m.sid === 1)
    tab.send({ type: "query", name: "a.one", sid: 4 })
    await vi.waitFor(() => expect(got(a).at(-1)).toMatchObject({ sid: 4 }))
    tab.send({ type: "unsubscribe", sid: 2 })
    tab.send({ type: "query", name: "a.one", sid: 5 })
    await vi.waitFor(() => expect(got(a).at(-1)).toMatchObject({ sid: 5 }))
  })

  it("maxPayload: a longer message closes the browser's socket (1009) and nothing else", async () => {
    const a = await owner()
    const { url } = await relay({ a: at(a) }, { maxPayload: 1_000 })
    const [big, small] = [await browser(url), await browser(url)]
    const closed = new Promise((res) => big.ws.once("close", res))
    big.send({ type: "query", name: "a.one", sid: 1, args: { x: "x".repeat(2_000) } })
    expect(await closed).toBe(1009)
    small.send({ type: "query", name: "a.one", sid: 1, args: { x: "x".repeat(500) } })
    await vi.waitFor(() => expect(got(a)).toHaveLength(1))
  })

  it("maxBufferedBytes: a browser that does not read stops its owner being read, and gets everything once it does", async () => {
    const a = await owner()
    const { url, wss } = await relay({ a: at(a) }, { maxBufferedBytes: 256 * 1024 })
    const tab = await browser(url)
    tab.send({ type: "query", name: "a.one", sid: 1 })
    await vi.waitFor(() => expect(got(a)).toHaveLength(1))
    tab.ws.pause()
    const data = "x".repeat(64 * 1024)
    const frames = 800 // 50 MiB: more than the kernel's buffers on the way
    for (let i = 0; i < frames; i++) a.sockets[0].send({ type: "QueryResult", success: true, data, sid: 1, i })
    await pause(500)
    const [held] = wss.clients
    expect(held.bufferedAmount).toBeGreaterThan(256 * 1024)
    expect(held.bufferedAmount).toBeLessThan(2 * 1024 * 1024)
    expect(a.sockets[0].ws.bufferedAmount).toBeGreaterThan(20 * 1024 * 1024) // what it was not read is the owner's to see
    tab.ws.resume()
    await vi.waitFor(() => expect(tab.inbox).toHaveLength(frames), { timeout: 4_000 })
    expect(tab.inbox.map((m) => m.i)).toEqual(Array.from({ length: frames }, (_, i) => i))
  })

  it("maxBufferedBytes: an owner not being read hears from the heartbeat that the relay lives", async () => {
    const a = await owner()
    const { url, wss } = await relay({ a: at(a) }, { maxBufferedBytes: 256 * 1024, heartbeatMs: 300 })
    const tab = await browser(url)
    tab.send({ type: "query", name: "a.one", sid: 1 })
    await vi.waitFor(() => expect(got(a)).toHaveLength(1))
    const pong = vi.fn()
    a.sockets[0].ws.on("pong", pong) // it pings nobody itself
    await pause(700)
    expect(pong).not.toHaveBeenCalled()
    tab.ws.pause()
    const data = "x".repeat(64 * 1024)
    for (let i = 0; i < 800; i++) a.sockets[0].send({ type: "QueryResult", success: true, data, sid: 1 })
    await vi.waitFor(() => expect([...wss.clients][0].isPaused).toBe(true))
    await vi.waitFor(() => expect(pong).toHaveBeenCalled())
  })

  it("pings are answered one pong at a time, a browser's and an owner's", async () => {
    const a = await owner()
    const { url, wss } = await relay({ a: at(a) })
    const client = await browser(url)
    client.send({ type: "query", name: "a.x" })
    await vi.waitFor(() => expect(got(a)).toHaveLength(1))
    for (const [pinger, answers] of [[client.ws, [] as string[]], [a.sockets[0].ws, [] as string[]]] as const) {
      pinger.on("pong", (data) => answers.push(String(data)))
      pinger.ping("first")
      await vi.waitFor(() => expect(answers).toEqual(["first"]))
      for (let i = 0; i < 500; i++) pinger.ping(String(i))
      await vi.waitFor(() => expect(answers.at(-1)).toBe("499"))
      expect(answers.length).toBeLessThan(250)
    }
    expect([...wss.clients][0].readyState).toBe(WebSocket.OPEN)
  })

  it("an owner's answer is at most 32 MiB, and never compressed", async () => {
    const a = await owner()
    const { url } = await relay({ a: at(a) })
    const client = await browser(url)
    client.send({ type: "query", name: "a.x" })
    await vi.waitFor(() => expect(got(a)).toHaveLength(1))
    expect(a.sockets[0].headers["sec-websocket-extensions"]).toBeUndefined()
    a.sockets[0].send({ type: "QueryResult", success: true, data: "x".repeat(2 * 1024 * 1024) })
    await client.waitFor((m) => m.success)
    a.sockets[0].send({ type: "QueryResult", success: true, data: "x".repeat(33 * 1024 * 1024) })
    await vi.waitFor(() => expect(a.sockets).toHaveLength(2), { timeout: 5000 }) // dropped, and asked again
    expect(client.inbox).toHaveLength(1)
  })

  it("maxBufferedBytes: a browser that only asks and never reads is not heard", async () => {
    const { url, wss } = await relay({}, { maxBufferedBytes: 64 * 1024 })
    const tab = await browser(url)
    tab.ws.pause()
    const name = "x".repeat(32 * 1024) // echoed in the refusal
    for (let i = 0; i < 1_500; i++) tab.send({ type: "query", name, sid: 1 })
    await pause(500)
    const [held] = wss.clients
    expect(held.bufferedAmount).toBeGreaterThan(64 * 1024)
    expect(held.bufferedAmount).toBeLessThan(1024 * 1024)
  })

  it("maxBufferedBytes: an owner that does not read stops the browser being heard, until it goes", async () => {
    const [a, b] = [await owner(), await owner()]
    const { url, wss } = await relay({ a: at(a), b: at(b) }, { maxBufferedBytes: 64 * 1024 })
    const tab = await browser(url)
    tab.send({ type: "paginated-query", name: "a.page", sid: 1 })
    await vi.waitFor(() => expect(got(a)).toHaveLength(1))
    a.sockets[0].ws.pause()
    const pad = "x".repeat(32 * 1024)
    for (let i = 0; i < 1_500; i++) tab.send({ type: "paginated-query-load-next", sid: 1, pad })
    tab.send({ type: "unsubscribe", sid: "last" })
    await vi.waitFor(() => expect([...wss.clients][0].isPaused).toBe(true))
    await pause(100)
    expect(tab.inbox).toEqual([])
    a.status = 503 // and is not back
    a.sockets[0].ws.terminate()
    expect(await tab.waitFor((m) => m.sid === "last")).toMatchObject({ type: "Unsubscribed" })
    tab.send({ type: "query", name: "b.one", sid: 2 })
    await vi.waitFor(() => expect(got(b)).toHaveLength(1))
  })
})

describe("relay: closing", () => {
  it("a browser that goes takes its connections with it", async () => {
    const [a, b] = [await owner(), await owner()]
    const { url } = await relay({ a: at(a), b: at(b) })
    const tab = await browser(url)
    tab.send({ type: "query", name: "a.one", sid: 1 })
    tab.send({ type: "query", name: "b.one", sid: 2 })
    await vi.waitFor(() => expect(got(a).length + got(b).length).toBe(2))
    tab.ws.terminate()
    await vi.waitFor(() => expect([a, b].map((o) => o.sockets[0].ws.readyState)).toEqual([WebSocket.CLOSED, WebSocket.CLOSED]))
  })

  it("and whatever was under way: a backoff, a token being asked, a handshake", async () => {
    const a = await owner()
    a.status = 503
    let answer: (() => void) | undefined
    const tokens = { backoff: vi.fn(() => "t"), asking: vi.fn(() => new Promise<string>((r) => (answer = () => r("t")))) }
    const { url } = await relay({ a: at(a, tokens.backoff), b: at(a, tokens.asking) }, { accept: () => (name) => ({ url: a.url, headers: { q: name }, token: name === "wait" ? tokens.asking : tokens.backoff }) })
    const tab = await browser(url)
    tab.send({ type: "query", name: "retry", sid: 1 })
    tab.send({ type: "query", name: "wait", sid: 2 })
    await vi.waitFor(() => expect(a.handshakes).toBe(1))
    await pause(50)
    tab.ws.terminate()
    await pause(50)
    answer!()
    await pause(2_500)
    expect(a.handshakes).toBe(1)
    expect(tokens.backoff).toHaveBeenCalledTimes(1)
  })

  it("at once when it breaks the protocol, though it never completes the close", async () => {
    const a = await owner()
    const { url } = await relay({ a: at(a) })
    const tab = await browser(url)
    tab.send({ type: "query", name: "a.one", sid: 1 })
    await vi.waitFor(() => expect(got(a)).toHaveLength(1))
    tab.ws.pause()
    ;(tab.ws as any)._socket.write(Buffer.from([0xff, 0xff, 0, 0, 0, 0])) // reserved bits set
    await vi.waitFor(() => expect(a.sockets[0].ws.readyState).toBe(WebSocket.CLOSED))
    tab.ws.terminate()
  })

  it("leaves no timer: not a renewal's, not a backoff's, not that of a token being asked", async () => {
    const [a, b] = [await owner(), await owner()]
    a.expiresIn = 60_000
    b.status = 503
    let fail: (() => void) | undefined
    const asked = () => new Promise<string>((_, reject) => (fail = () => reject(new Error("no token"))))
    const { url } = await relay({ a: at(a), b: at(b), c: { ...at(a, asked), headers: { an: "other" } } })
    const set = vi.spyOn(globalThis, "setTimeout")
    const pending = () => set.mock.results.filter((r) => !(r.value as any)._destroyed).length
    const tab = await browser(url)
    tab.send({ type: "query", name: "a.one", sid: 1 })
    tab.send({ type: "query", name: "b.one", sid: 2 })
    tab.send({ type: "query", name: "c.one", sid: 3 })
    await vi.waitFor(() => expect([got(a).length, b.handshakes]).toEqual([1, 3]), { timeout: 4_000 }) // the next wait is 2 s or more
    await pause(100)
    expect(pending()).toBe(3)
    await tab.close()
    await pause(100)
    expect(pending()).toBe(0)
    fail!()
    await pause(100)
    expect(pending()).toBe(0)
  })

  it("stop() ends them all at once, for a browser that never answers the close too", async () => {
    const a = await owner()
    const r = await relay({ a: at(a) })
    cleanups.pop() // stopped here
    const tab = await browser(r.url)
    tab.send({ type: "query", name: "a.one", sid: 1 })
    await vi.waitFor(() => expect(got(a)).toHaveLength(1))
    tab.ws.pause()
    const stopping = r.stop()
    await vi.waitFor(() => expect(a.sockets[0].ws.readyState).toBe(WebSocket.CLOSED))
    tab.ws.resume()
    await stopping
    expect(await statusOf(r.url)).toBe(0)
  })
})
