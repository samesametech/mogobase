// An owner a relay connects to, without a database: the test sees each handshake and message, and sends the frames.
import http from "http"
import type { AddressInfo } from "net"
import { WebSocketServer, type WebSocket } from "ws"

export type OwnerSocket = { ws: WebSocket; headers: http.IncomingHttpHeaders; got: any[]; send(frame: unknown): void }

export async function fakeOwner(port = 0) {
  const sockets: OwnerSocket[] = []
  // What the next handshakes are answered with: 101 accepts.
  const owner = { status: 101, handshakes: 0, expiresIn: undefined as number | undefined, answer: undefined as ((msg: any, s: OwnerSocket) => void) | undefined }
  const server = http.createServer()
  const wss = new WebSocketServer({
    server,
    verifyClient: (_info: unknown, done: (ok: boolean, code?: number) => void) => {
      owner.handshakes++
      done(owner.status === 101, owner.status)
    },
  })
  wss.on("connection", (ws, req) => {
    const s: OwnerSocket = { ws, headers: req.headers, got: [], send: (frame) => ws.send(JSON.stringify(frame)) }
    sockets.push(s)
    ws.on("error", () => {})
    ws.on("message", (data) => {
      const msg = JSON.parse(String(data))
      s.got.push(msg)
      owner.answer?.(msg, s)
    })
    if (owner.expiresIn !== undefined) s.send({ type: "Authorized", success: true, expiresIn: owner.expiresIn })
  })
  await new Promise<void>((res) => server.listen(port, "127.0.0.1", res))
  return Object.assign(owner, {
    sockets,
    port: (server.address() as AddressInfo).port,
    url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws`,
    stop: async () => {
      for (const ws of wss.clients) ws.terminate()
      await new Promise<void>((res) => wss.close(() => server.close(() => res())))
    },
  })
}
