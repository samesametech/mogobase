// A malformed frame ends its own socket only. With no 'error' listener on the socket, Node threw it as an uncaught
// exception: one bad frame from any client took the whole server down.
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import http from "http"
import net, { AddressInfo } from "net"
import { getTestMongoUri } from "../helpers/mongo"
import { createWsClient } from "../helpers/wsClient"
import DB from "@/db"
import { attachMogobaseWebSocket } from "@/server/attachWs"

let server: http.Server
let wss: ReturnType<typeof attachMogobaseWebSocket>
let port: number

beforeAll(async () => {
  process.env.MONGO_URI = getTestMongoUri()
  process.env.MONGO_DB = "mogobase_test_integration"
  await DB.connect()
  server = http.createServer()
  wss = attachMogobaseWebSocket(server)
  await new Promise<void>((res) => server.listen(0, "127.0.0.1", res))
  port = (server.address() as AddressInfo).port
})

afterAll(async () => {
  await wss.stop()
  await new Promise<void>((res) => server.close(() => res()))
})

describe("attachWs: a malformed frame", () => {
  it("closes the socket that sent it, throws nothing, and leaves the others alone", async () => {
    const uncaught: unknown[] = []
    const earlier = process.listeners("uncaughtException")
    process.removeAllListeners("uncaughtException")
    process.on("uncaughtException", (err) => void uncaught.push(err))
    try {
      const bystander = createWsClient(`ws://127.0.0.1:${port}/ws`)
      await bystander.open()
      const raw = net.connect(port, "127.0.0.1")
      raw.on("error", () => {})
      raw.write(
        "GET /ws HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
          "Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n"
      )
      const handshake = await new Promise<string>((res) => raw.once("data", (d) => res(String(d))))
      expect(handshake).toContain("101 Switching Protocols")
      const gone = new Promise<void>((res) => raw.once("close", () => res()))
      raw.write(Buffer.from([0xff, 0xff, 0, 0, 0, 0])) // reserved bits set
      await gone
      expect(uncaught).toEqual([])
      bystander.send({ type: "unsubscribe", sid: "x" })
      await bystander.waitFor((m) => m.type === "Unsubscribed")
      await bystander.close()
    } finally {
      process.removeAllListeners("uncaughtException")
      for (const listener of earlier) process.on("uncaughtException", listener)
    }
  })
})
