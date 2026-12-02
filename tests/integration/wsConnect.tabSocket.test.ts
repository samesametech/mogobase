// The hooks' live queries over a real server: one socket per tab, each live query a `sid`; `shared: false`
// keeps a socket each; a session change (logout, login) reconnects every socket.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import http from "http"
import { AddressInfo } from "net"
import MongoPagingUpstream from "mongo-cursor-pagination"
import { cleanCollections, connectTestMongo, getTestMongoUri } from "../helpers/mongo"
import DB from "@/db"
import { defineModel } from "@/runtime/models"
import { setLiveSession } from "@/runtime/liveSession"
import { attachMogobaseWebSocket } from "@/server/attachWs"
import { query, v } from "@/server/handlers"
import { openLive } from "@/client/hooks/wsConnect"

const MODEL = "tab_socket_rows"
let server: http.Server
let wss: ReturnType<typeof attachMogobaseWebSocket>
let connections = 0

beforeAll(async () => {
  process.env.MONGO_URI = getTestMongoUri()
  process.env.MONGO_DB = "mogobase_test_integration"
  await DB.connect()
  defineModel(MODEL)
  query("tabSocket.rows", {
    args: v.object({ org: v.string() }),
    handler: async ({ org }, ctx) => {
      ctx.watch(MODEL, { org })
      return (await ctx.db.model(MODEL).find({ org }).toArray()).map((r: any) => r._id).sort()
    },
  })
  query("tabSocket.page", {
    args: v.object({ org: v.string(), paginationOpts: v.any().optional() }),
    handler: async ({ org, paginationOpts }, ctx) => {
      ctx.watch(MODEL, { org })
      return await (MongoPagingUpstream as any).find(ctx.db.model(MODEL), { query: { org }, ...paginationOpts, limit: paginationOpts?.limit ?? 10 })
    },
  })
  server = http.createServer()
  wss = attachMogobaseWebSocket(server, "/ws", { refetchDebounceMs: 20 })
  wss.on("connection", () => connections++)
  await new Promise<void>((res) => server.listen(0, res))
  process.env.MOGOBASE_URL = `http://localhost:${(server.address() as AddressInfo).port}`
})

afterAll(async () => {
  delete process.env.MOGOBASE_URL
  await wss.stop()
  await new Promise<void>((res) => server.close(() => res()))
})

beforeEach(async () => {
  const { db, client } = await connectTestMongo("mogobase_test_integration")
  await cleanCollections(db, [MODEL])
  await client.close()
})

const insert = (_id: string, org: string) => DB.model(MODEL).insertOne({ _id: _id as any, org, createdAt: 0, updatedAt: 0, deletedAt: null })
const settle = (ms = 300) => new Promise((r) => setTimeout(r, ms))
const openSockets = () => [...wss.clients].filter((c) => c.readyState === c.OPEN).length

function live(org: string, shared = true) {
  const frames: any[] = []
  const conn = openLive({ type: "query", name: "tabSocket.rows", args: { org } }, (frame) => frames.push(frame), shared)
  const rows = () => frames.filter((f) => f.type === "QueryResult" && f.success).map((f) => f.data)
  return { conn, frames, rows, latest: () => rows().at(-1) }
}

describe("hooks' live queries: one socket per tab", () => {
  it("live queries share the tab's one socket; each is answered and updated on its own", async () => {
    const a = live("a")
    const b = live("b")
    await vi.waitFor(() => {
      expect(a.latest()).toEqual([])
      expect(b.latest()).toEqual([])
    })
    expect(openSockets()).toBe(1)
    await insert("a1", "a")
    await vi.waitFor(() => expect(a.latest()).toEqual(["a1"]))
    await settle()
    expect(b.rows()).toHaveLength(1) // b's filter did not match: no re-run, no frame
    a.conn.close()
    b.conn.close()
  })

  it("closing one live query leaves its sibling on the same filter live", async () => {
    const a = live("s")
    const b = live("s")
    await vi.waitFor(() => {
      expect(a.latest()).toEqual([])
      expect(b.latest()).toEqual([])
    })
    a.conn.close()
    await settle()
    await insert("s1", "s")
    await vi.waitFor(() => expect(b.latest()).toEqual(["s1"]))
    await settle()
    expect(a.rows()).toHaveLength(1)
    b.conn.close()
  })

  it("a dropped socket: one new socket, every live query sent again on it", async () => {
    const a = live("d1")
    const b = live("d2")
    await vi.waitFor(() => expect(a.rows().length + b.rows().length).toBe(2))
    for (const client of wss.clients) client.terminate()
    await vi.waitFor(() => {
      expect(a.rows()).toHaveLength(2)
      expect(b.rows()).toHaveLength(2)
    }, { timeout: 5_000 })
    expect(openSockets()).toBe(1)
    a.conn.close()
    b.conn.close()
  })

  it("a paginated load is answered to its own live query, not a sibling's", async () => {
    for (const id of ["p1", "p2", "p3", "p4"]) await insert(id, "p")
    const framesA: any[] = []
    const framesB: any[] = []
    const msg = { type: "paginated-query", name: "tabSocket.page", args: { org: "p", paginationOpts: { limit: 2 } } }
    const a = openLive(msg, (f) => framesA.push(f), true)
    const b = openLive(msg, (f) => framesB.push(f), true)
    await vi.waitFor(() => {
      expect(framesA.some((f) => f.type === "PaginatedQueryResult")).toBe(true)
      expect(framesB.some((f) => f.type === "PaginatedQueryResult")).toBe(true)
    })
    expect(a.send({ type: "paginated-query-load-next" })).toBe(true)
    await vi.waitFor(() => expect(framesA.find((f) => f.type === "PaginatedQueryPage")?.data.results).toHaveLength(2))
    await settle()
    expect(framesB.filter((f) => f.type === "PaginatedQueryPage")).toHaveLength(0)
    a.close()
    b.close()
  })

  it("the socket closes 5 s after the tab's last live query; one opened meanwhile keeps it", async () => {
    const a = live("i")
    await vi.waitFor(() => expect(a.latest()).toEqual([]))
    const before = connections
    a.conn.close()
    await settle(3_000)
    const b = live("i")
    await vi.waitFor(() => expect(b.latest()).toEqual([]))
    expect(connections).toBe(before) // the same socket
    b.conn.close()
    await settle(3_000)
    expect(openSockets()).toBe(1)
    await vi.waitFor(() => expect(openSockets()).toBe(0), { timeout: 5_000 })
  }, 20_000)

  it("with no option, a socket per live query, as in 4.1: the tab socket is opt-in", async () => {
    const before = connections
    const frames: any[] = []
    const a = openLive({ type: "query", name: "tabSocket.rows", args: { org: "n1" } }, (f) => frames.push(f))
    const b = openLive({ type: "query", name: "tabSocket.rows", args: { org: "n2" } }, (f) => frames.push(f))
    await vi.waitFor(() => expect(frames.filter((f) => f.type === "QueryResult" && f.success)).toHaveLength(2))
    expect(connections - before).toBe(2)
    expect(frames.every((f) => f.sid === undefined)).toBe(true) // no sid: each socket's one subscription
    a.close()
    b.close()
  })

  it("shared: false keeps a socket per live query", async () => {
    const before = connections
    const a = live("o1", false)
    const b = live("o2", false)
    await vi.waitFor(() => {
      expect(a.latest()).toEqual([])
      expect(b.latest()).toEqual([])
    })
    expect(connections - before).toBe(2)
    a.conn.close()
    b.conn.close()
  })

  it("a session change reconnects every socket, the tab's and one of its own, and their live queries are answered again", async () => {
    setLiveSession(`alice-${Date.now()}`)
    const a = live("u")
    const own = live("u", false)
    await vi.waitFor(() => {
      expect(a.rows()).toHaveLength(1)
      expect(own.rows()).toHaveLength(1)
    })
    const before = connections
    setLiveSession(null) // logged out
    await vi.waitFor(() => expect(connections - before).toBe(2))
    await vi.waitFor(() => {
      expect(a.rows()).toHaveLength(2)
      expect(own.rows()).toHaveLength(2)
    })
    a.conn.close()
    own.conn.close()
  })
})
