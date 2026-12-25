// A WebSocketServer's place on an app's HTTP server: several attaches stopped in any order, the upgrades nobody takes,
// the check before one is accepted.
import http from "http"
import net, { type AddressInfo } from "net"
import { afterEach, describe, expect, it, vi } from "vitest"
import WebSocket, { WebSocketServer } from "ws"
import { allowOrigins, handshakeGate, takeUpgrades } from "@/server/upgrade"
import { shortTimers } from "../../helpers/shortTimers"

afterEach(() => void vi.restoreAllMocks())

describe("an upgrade to a path nobody takes", () => {
  const started = async () => {
    const server = http.createServer((_req, res) => res.end("ok"))
    const wss = new WebSocketServer({ noServer: true })
    const giveBack = takeUpgrades(server, "/ws", wss)
    await new Promise<void>((res) => server.listen(0, "127.0.0.1", res))
    const { port } = server.address() as AddressInfo
    const sockets: net.Socket[] = []
    /** The answer to an upgrade request, once the server has sent it all; `then` gets the open connection. */
    const upgrade = (path: string, then?: (socket: net.Socket) => void) =>
      new Promise<string>((resolve) => {
        let got = ""
        const socket = net.connect({ port, host: "127.0.0.1", allowHalfOpen: true }, () => {
          socket.write(`GET ${path} HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`)
          then?.(socket)
        })
        sockets.push(socket)
        socket.on("data", (data) => (got += data))
        socket.on("error", () => {})
        for (const over of ["end", "close"]) socket.on(over, () => resolve(got.split("\r\n")[0])) // its own end stays open
      })
    const open = () => new Promise<number>((res) => server.getConnections((_err, n) => res(n)))
    const stop = () => {
      for (const socket of sockets) socket.destroy()
      server.closeAllConnections()
      return new Promise<void>((res) => server.close(() => res()))
    }
    return { server, upgrade, open, giveBack, port, stop }
  }

  it("is answered 404 and closed, before and after the path is given back", async () => {
    const s = await started()
    expect(await s.upgrade("/other")).toBe("HTTP/1.1 404 Not Found")
    s.giveBack()
    expect(await s.upgrade("/ws")).toBe("HTTP/1.1 404 Not Found")
    await vi.waitFor(async () => expect(await s.open()).toBe(0))
    await s.stop()
  })

  it("does not take the process down when its client resets it", async () => {
    const s = await started()
    for (let i = 0; i < 20; i++) await s.upgrade("/other", (socket) => setTimeout(() => socket.resetAndDestroy(), i))
    expect(await (await fetch(`http://127.0.0.1:${s.port}/`)).text()).toBe("ok") // and vitest fails a run with an uncaught error
    await s.stop()
  })

  it("is the app's own to answer once it listens, however late", async () => {
    const s = await started()
    s.server.on("upgrade", (_req, socket) => socket.end("HTTP/1.1 418 Teapot\r\n\r\n", () => socket.destroy()))
    expect(await s.upgrade("/other")).toBe("HTTP/1.1 418 Teapot")
    await s.stop()
  })
})

describe("handshakeGate", () => {
  it("refuses with 503 a handshake whose check never answers", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {})
    const done = vi.fn()
    shortTimers({ 10_000: 50 })
    handshakeGate("test", () => new Promise(() => {})).verifyClient({ req: {} } as any, done)
    await vi.waitFor(() => expect(done).toHaveBeenCalledWith(false, 503))
    expect(done).toHaveBeenCalledTimes(1)
  })
})

describe("takeUpgrades", () => {
  for (const order of ["first to last", "last to first"])
    it(`given back, ${order}, each path's upgrades are the app's own again`, async () => {
      const server = http.createServer()
      server.on("upgrade", (_req, socket) => socket.end("HTTP/1.1 418 Teapot\r\n\r\n"))
      const paths = ["/ws", "/ws-remote"]
      const taken = paths.map((path) => {
        const wss = new WebSocketServer({ noServer: true })
        return { wss, giveBack: takeUpgrades(server, path, wss) }
      })
      await new Promise<void>((res) => server.listen(0, "127.0.0.1", res))
      const statusOf = (path: string) =>
        new Promise<number>((resolve) => {
          const ws = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}${path}`)
          ws.on("error", () => {})
          ws.on("open", () => (resolve(101), ws.terminate()))
          ws.on("unexpected-response", (_req, res) => (resolve(res.statusCode!), ws.terminate()))
        })
      expect([await statusOf("/ws"), await statusOf("/ws-remote"), await statusOf("/other")]).toEqual([101, 101, 418])
      if (order === "last to first") taken.reverse()
      for (const { wss, giveBack } of taken) {
        giveBack()
        wss.close()
      }
      expect([await statusOf("/ws"), await statusOf("/ws-remote")]).toEqual([418, 418])
      await new Promise<void>((res) => server.close(() => res()))
    })
})

// A browser puts no same-origin rule on a WebSocket and sends its cookies with the handshake: a page of another site
// would speak in its visitor's name.
describe("allowOrigins: whose pages may open a socket", () => {
  const doorOf = async (allowed: any) => {
    const server = http.createServer()
    const wss = new WebSocketServer({ noServer: true })
    allowOrigins("test", wss, allowed)
    takeUpgrades(server, "/ws", wss)
    await new Promise<void>((res) => server.listen(0, "127.0.0.1", res))
    const { port } = server.address() as AddressInfo
    const opens = (origin?: string, host?: string) =>
      new Promise<boolean>((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { ...(origin === undefined ? {} : { origin }), ...(host ? { host } : {}) } })
        ws.on("open", () => (ws.terminate(), resolve(true)))
        ws.on("error", () => resolve(false))
      })
    return { port, opens, stop: () => new Promise<void>((res) => (server.close(() => res()), server.closeAllConnections())) }
  }

  it("a list: those origins, and clients that are not pages", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const door = await doorOf(["https://app.example.com", "https://admin.example.com"])
    expect(await door.opens("https://app.example.com")).toBe(true)
    expect(await door.opens("https://admin.example.com")).toBe(true)
    expect(await door.opens(undefined)).toBe(true)
    for (const other of ["https://evil.example.com", "http://app.example.com", "https://app.example.com:444", "https://app.example.co", "null", ""]) {
      expect(await door.opens(other), other).toBe(false)
    }
    expect(warn).toHaveBeenCalledTimes(1) // not once per attempt
    await door.stop()
  })

  it("same-origin: a page of the host it connects to", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {})
    const door = await doorOf("same-origin")
    expect(await door.opens(`http://127.0.0.1:${door.port}`)).toBe(true)
    expect(await door.opens("https://app.example.com", "app.example.com")).toBe(true)
    expect(await door.opens("https://app.example.com", "app.example.com:443")).toBe(true)
    expect(await door.opens(undefined)).toBe(true)
    expect(await door.opens("https://evil.example.com", "app.example.com")).toBe(false)
    expect(await door.opens("https://app.example.com", "app.example.com:8443")).toBe(false)
    expect(await door.opens(`http://127.0.0.1:${door.port + 1}`)).toBe(false)
    expect(await door.opens("null")).toBe(false)
    await door.stop()
  })

  it("nothing given: any page, as before", async () => {
    const door = await doorOf(undefined)
    expect(await door.opens("https://evil.example.com")).toBe(true)
    await door.stop()
  })

  it("a list given wrong lets no page in", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {})
    for (const wrong of ["https://app.example.com", "", [], null]) {
      const door = await doorOf(wrong)
      expect(await door.opens("https://app.example.co")).toBe(false)
      expect(await door.opens("h")).toBe(false)
      await door.stop()
    }
  })
})
