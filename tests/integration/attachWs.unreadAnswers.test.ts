// What one socket can make the server hold: answers it asks for and does not read, requests it sends faster than they
// are answered, pings, one long message.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import http from "http"
import type { AddressInfo } from "net"
import { WebSocket } from "ws"
import { getTestMongoUri } from "../helpers/mongo"
import { createWsClient } from "../helpers/wsClient"
import DB from "@/db"
import { defineModel } from "@/runtime/models"
import { query, v } from "@/server/handlers"
import { attachMogobaseWebSocket, type AttachMogobaseOptions } from "@/server/attachWs"
import { unreadExcused } from "@/server/socketLimits"

const BIG = "x".repeat(256 * 1024)
let runs = 0
let hold: Promise<void> | undefined
let stops: (() => Promise<void>)[] = []

async function attach(options: AttachMogobaseOptions = {}) {
  const server = http.createServer()
  const wss = attachMogobaseWebSocket(server, "/ws", options)
  await new Promise<void>((res) => server.listen(0, "127.0.0.1", res))
  stops.push(async () => {
    await wss.stop()
    await new Promise<void>((res) => server.close(() => res()))
  })
  const client = createWsClient(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws`)
  client.ws.on("error", () => {})
  const closed = new Promise<number>((res) => client.ws.once("close", (code: number) => res(code)))
  await client.open()
  return { client, closed, socket: [...wss.clients][0] }
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))
const ask = (client: { send(m: unknown): void }, name: string, n: number) => {
  for (let i = 0; i < n; i++) client.send({ type: "query", name, args: {}, rid: i })
}

beforeAll(async () => {
  process.env.MONGO_URI = getTestMongoUri()
  process.env.MONGO_DB = "mogobase_test_integration"
  await DB.connect()
  query("unread.big", { args: v.object({}), handler: async () => (runs++, BIG) })
  query("unread.held", { args: v.object({ pad: v.string().optional() }), handler: async () => (runs++, await hold, 1) })
})

beforeEach(() => {
  runs = 0
  hold = undefined
})

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop()
})

describe("a client that asks and does not read", () => {
  it("has a few answers made for it, and the rest once it reads", async () => {
    const { client, socket } = await attach()
    client.ws.pause()
    ask(client, "unread.big", 200)
    await pause(1500)
    expect(socket.bufferedAmount).toBeLessThan(5 * 1024 * 1024) // of 50 MiB asked for
    expect(runs).toBeLessThan(100)
    client.ws.resume()
    await vi.waitFor(() => expect(client.inbox).toHaveLength(200), { timeout: 15_000 })
    expect(client.inbox.map((m) => m.rid)).toEqual(Array.from({ length: 200 }, (_, i) => i))
  }, 30_000)

  it("is not read while too many of its requests wait, and each is answered in the end", async () => {
    let release!: () => void
    hold = new Promise((r) => (release = r))
    const { client, socket } = await attach()
    ask(client, "unread.held", 5)
    await vi.waitFor(() => expect(runs).toBe(1))
    expect(socket.isPaused).toBe(false) // an ordinary tab's few
    ask(client, "unread.held", 2000)
    await vi.waitFor(() => expect(socket.isPaused).toBe(true))
    release()
    await vi.waitFor(() => expect(client.inbox).toHaveLength(2005), { timeout: 15_000 })
    expect(socket.isPaused).toBe(false)
  }, 30_000)

  // Its pongs wait unread meanwhile.
  it("is not taken for dead while what it waits for is the server", async () => {
    let release!: () => void
    hold = new Promise((r) => (release = r))
    const { client, socket } = await attach({ heartbeatMs: 100 })
    ask(client, "unread.held", 2000)
    await vi.waitFor(() => expect(socket.isPaused).toBe(true))
    await pause(500)
    release()
    await vi.waitFor(() => expect(client.inbox).toHaveLength(2000), { timeout: 15_000 })
    expect(client.ws.readyState).toBe(WebSocket.OPEN)
  }, 30_000)

  it("and is once its handlers have held it unread too long: they never settle", async () => {
    hold = new Promise(() => {})
    unreadExcused.ms = 300
    try {
      const { client, closed, socket } = await attach({ heartbeatMs: 100 })
      ask(client, "unread.held", 2000)
      await vi.waitFor(() => expect(socket.isPaused).toBe(true))
      expect(await closed).toBe(1006)
    } finally {
      unreadExcused.ms = 60_000
    }
  }, 30_000)

  it("but one that does not read what it is sent is", async () => {
    const { client, socket } = await attach({ heartbeatMs: 100 })
    client.ws.pause()
    ask(client, "unread.big", 50)
    await vi.waitFor(() => expect(socket.isPaused).toBe(true))
    await vi.waitFor(() => expect(socket.readyState).toBe(WebSocket.CLOSED), { timeout: 5000 }) // the client, paused, hears nothing of it
    client.ws.resume()
  }, 30_000)

  it("is not read while what it waits for is long, however few that is", async () => {
    let release!: () => void
    hold = new Promise((r) => (release = r))
    const { client, socket } = await attach()
    const long = (rid: number) => client.send({ type: "query", name: "unread.held", rid, args: { pad: "x".repeat(400 * 1024) } })
    for (const rid of [1, 2]) long(rid)
    await vi.waitFor(() => expect(runs).toBe(1))
    await pause(100)
    expect(socket.isPaused).toBe(false)
    for (let rid = 3; rid <= 20; rid++) long(rid)
    await vi.waitFor(() => expect(socket.isPaused).toBe(true))
    release()
    await vi.waitFor(() => expect(client.inbox).toHaveLength(20), { timeout: 15_000 })
    expect(socket.isPaused).toBe(false)
  }, 30_000)

  it("can still be closed while it is not read", async () => {
    hold = new Promise(() => {})
    const { client, closed, socket } = await attach()
    ask(client, "unread.held", 2000)
    await vi.waitFor(() => expect(socket.isPaused).toBe(true))
    const started = Date.now()
    await stops.splice(0)[0]()
    expect(await closed).toBe(1001)
    expect(Date.now() - started).toBeLessThan(5000)
  })
})

describe("a socket's live queries", () => {
  const long = (sid: number, kb: number) => ({ type: "query", name: "unread.held", sid, rid: `${sid}-${kb}`, args: { pad: "x".repeat(kb * 1024) } })
  const ask = async (client: any, sid: number, kb: number) => {
    client.send(long(sid, kb))
    return client.waitFor((m: any) => m.rid === `${sid}-${kb}`)
  }

  it("may be so long together: what each was asked with is kept to run it again", async () => {
    const { client } = await attach()
    for (const sid of [1, 2, 3]) expect((await ask(client, sid, 300)).success).toBe(true)
    expect(await ask(client, 4, 301)).toMatchObject({ success: false, ended: true, error: expect.stringMatching(/too long/) })
    expect((await ask(client, 3, 302)).success).toBe(true) // in its own place
    expect(await ask(client, 3, 600)).toMatchObject({ success: false, ended: true })
    expect((await ask(client, 5, 303)).success).toBe(true) // in 3's: refused, it has ended
    client.send({ type: "unsubscribe", sid: 1 })
    expect((await ask(client, 6, 304)).success).toBe(true)
  })

  it("maxPayload moves it", async () => {
    const { client } = await attach({ maxPayload: 3 * 1024 * 1024 })
    for (const sid of [1, 2]) expect((await ask(client, sid, 1400)).success).toBe(true)
    expect((await ask(client, 3, 1401)).success).toBe(false)
  })
})

describe("pings", () => {
  it("are answered, one pong at a time", async () => {
    const { client, socket } = await attach()
    const pong = vi.spyOn(socket, "pong")
    const heard: string[] = []
    client.ws.on("pong", (data) => heard.push(String(data)))
    client.ws.ping("one")
    await vi.waitFor(() => expect(heard).toEqual(["one"]))
    for (let i = 0; i < 500; i++) client.ws.ping(String(i))
    await vi.waitFor(() => expect(heard.at(-1)).toBe("499"))
    expect(pong.mock.calls.length).toBeLessThan(250) // all in one chunk or a few, each chunk's latest answered
  })
})

describe("maxPayload", () => {
  const message = (bytes: number) => ({ type: "query", name: "unread.held", args: { pad: "x".repeat(bytes) } })
  const TOO_BIG = [1009, 1006] // the latter where the client was still sending and the reset overtook the code

  it("a longer message ends its own socket; one within it is answered", async () => {
    const { client, closed } = await attach({ maxPayload: 2000 })
    client.send(message(1500))
    expect((await client.waitFor((m) => m.type === "QueryResult")).data).toBe(1)
    client.send(message(2000))
    expect(TOO_BIG).toContain(await closed)
  })

  it("is 1 MiB, and 16 MiB once a model syncs", async () => {
    const small = await attach()
    small.client.send(message(1024 * 1024))
    expect(TOO_BIG).toContain(await small.closed)
    defineModel("unread_synced", undefined, { sync: true })
    const synced = await attach()
    synced.client.send({ type: "sync-push", model: "unread_synced", rows: [], pad: "x".repeat(2 * 1024 * 1024) })
    expect(await synced.client.waitFor((m) => m.type === "SyncPushResult")).toMatchObject({ conflicts: [] })
    synced.client.send(message(2 * 1024 * 1024)) // for the sync engines: a live query's is what it was
    expect(await synced.client.waitFor((m) => m.type === "QueryResult")).toMatchObject({ success: false, error: expect.stringMatching(/too long/) })
    const callers = await attach({ maxPayload: NaN })
    callers.client.send(message(17 * 1024 * 1024))
    expect(TOO_BIG).toContain(await callers.closed)
  })
})
