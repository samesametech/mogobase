// The tab socket against a server that takes one subscription per socket: a live query past the cap is not
// shown as failed; it waits, and gets in as soon as another live query of the tab closes.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import http from "http"
import { AddressInfo } from "net"
import { getTestMongoUri } from "../helpers/mongo"
import DB from "@/db"
import { attachMogobaseWebSocket } from "@/server/attachWs"
import { query, v } from "@/server/handlers"
import { openLive } from "@/client/hooks/wsConnect"

let server: http.Server
let wss: ReturnType<typeof attachMogobaseWebSocket>
let triesOfTwo = 0

beforeAll(async () => {
  process.env.MONGO_URI = getTestMongoUri()
  process.env.MONGO_DB = "mogobase_test_integration"
  await DB.connect()
  query("tabCap.echo", { args: v.object({ n: v.number() }), handler: async ({ n }) => n })
  server = http.createServer()
  wss = attachMogobaseWebSocket(server, "/ws", { maxSubscriptionsPerSocket: 1 })
  wss.on("connection", (ws) =>
    ws.on("message", (raw) => {
      const m = JSON.parse(String(raw))
      if (m.type === "query" && m.args?.n === 2) triesOfTwo++
    })
  )
  await new Promise<void>((res) => server.listen(0, "127.0.0.1", res))
  process.env.MOGOBASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterAll(async () => {
  delete process.env.MOGOBASE_URL
  await wss.stop()
  await new Promise<void>((res) => server.close(() => res()))
})

describe("tab socket: maxSubscriptionsPerSocket", () => {
  it("a live query past the cap waits, and gets in as soon as another closes, not after its backoff", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const first: any[] = []
    const second: any[] = []
    const a = openLive({ type: "query", name: "tabCap.echo", args: { n: 1 } }, (f) => first.push(f), true)
    await vi.waitFor(() => expect(first.some((f) => f.success && f.data === 1)).toBe(true))
    const b = openLive({ type: "query", name: "tabCap.echo", args: { n: 2 } }, (f) => second.push(f), true)
    // Three tries refused: the next wait is 2–4 s.
    await vi.waitFor(() => expect(triesOfTwo).toBeGreaterThanOrEqual(3), { timeout: 10_000 })
    await new Promise((r) => setTimeout(r, 50))
    expect(warn.mock.calls.filter((c) => /Too many subscriptions/.test(String(c[0])))).toHaveLength(1) // once per wait
    expect(second).toEqual([]) // the refusal is not handed to the hook as a failure
    a.close()
    await vi.waitFor(() => expect(second.some((f) => f.success && f.data === 2)).toBe(true), { timeout: 1_000 })
    b.close()
  }, 20_000)
})
