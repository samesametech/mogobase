// Each door a browser reaches, opened from another site's page.
import http from "http"
import { type AddressInfo } from "net"
import { afterEach, describe, expect, it, vi } from "vitest"
import WebSocket from "ws"
import { serve } from "@hono/node-server"
import { attachMogobaseRelay } from "@/relay"
import { attachMogobaseWebSocket } from "@/server/attachWs"
import app from "@/server/hono"
import legacy from "@/server/ws"

afterEach(() => void vi.restoreAllMocks())

const opens = (server: any, origin?: string) =>
  new Promise<boolean>((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws`, { headers: { authorization: "Bearer t", ...(origin ? { origin } : {}) } })
    ws.on("open", () => (ws.terminate(), resolve(true)))
    ws.on("error", () => resolve(false))
  })

const listening = async (attach: (server: http.Server) => { stop: () => Promise<unknown> }) => {
  const server = http.createServer()
  const wss = attach(server)
  await new Promise<void>((res) => server.listen(0, "127.0.0.1", res))
  return { server, own: () => `http://127.0.0.1:${(server.address() as AddressInfo).port}`, stop: () => wss.stop() }
}

describe("another site's page", () => {
  const OWN = "https://app.example.com"
  const OTHER = "https://evil.example.com"
  const caller = () => ({ id: "ann", headers: {}, expiresAt: Date.now() + 60_000, allow: () => true })

  it.each([
    ["", {}],
    [", with authorize", { authorize: caller }],
  ])("attachMogobaseWebSocket refuses it with allowedOrigins%s", async (_with, options: any) => {
    vi.spyOn(console, "warn").mockImplementation(() => {})
    const s = await listening((server) => attachMogobaseWebSocket(server, "/ws", { allowedOrigins: [OWN], ...options }))
    expect(await opens(s.server, OTHER)).toBe(false)
    expect(await opens(s.server, OWN)).toBe(true)
    expect(await opens(s.server)).toBe(true)
    await s.stop()
  })

  it("the relay refuses it, with nothing set", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {})
    const accept = vi.fn(() => () => null)
    const s = await listening((server) => attachMogobaseRelay(server, "/ws", { accept }))
    expect(await opens(s.server, OTHER)).toBe(false)
    expect(accept).not.toHaveBeenCalled()
    expect(await opens(s.server, s.own())).toBe(true)
    expect(await opens(s.server)).toBe(true)
    await s.stop()
  })

  it("the relay takes the origins it is given", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {})
    const s = await listening((server) => attachMogobaseRelay(server, "/ws", { accept: () => () => null, allowedOrigins: [OWN] }))
    expect(await opens(s.server, OWN)).toBe(true)
    expect(await opens(s.server, s.own())).toBe(false)
    await s.stop()
  })

  it("mogobase dev refuses it: its socket and its writes", async () => {
    const server = await new Promise<any>((res) => {
      const s = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, () => res(s))
    })
    legacy.injectWebSocket(server)
    for (const local of ["http://localhost:3000", "http://localhost:5173", "http://127.0.0.1:3000"]) expect(await opens(server, local)).toBe(true)
    expect(await opens(server)).toBe(true)
    for (const origin of [OTHER, "null", "http://localhost.evil.example.com"]) {
      expect(await opens(server, origin), origin).toBe(false)
      for (const path of ["/api/handlers", "/api/sync?action=push"]) {
        const res = await app.request(path, { method: "POST", body: "{}", headers: { origin, "content-type": "text/plain" } })
        expect(res.status, `${path} ${origin}`).toBe(403)
      }
    }
    const own = await app.request("/api/handlers", { method: "POST", body: "{}", headers: { origin: "http://localhost:3000", "content-type": "application/json" } })
    expect(await own.text()).toBe("Name is required")
    await new Promise((res) => server.close(res))
  })
})
