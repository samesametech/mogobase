// A WebSocketServer's place on the app's own HTTP server, for attachWs and the relay.
import type { Duplex } from "stream"
import type { IncomingMessage, Server as HttpServer } from "http"
import type { VerifyClientCallbackAsync, WebSocketServer } from "ws"
import { inTime } from "./inTime"

/** Hands `path`'s upgrades to `wss`, every other to the app's own listeners. Returns what undoes it. */
export function takeUpgrades(server: HttpServer, path: string, wss: WebSocketServer): () => void {
  // Node emits 'upgrade' only to a server that listens for it. One that does not has no taker for any other path:
  // left unanswered, its socket stayed open for good, and with no error listener its reset took the process down.
  if (server.listenerCount("upgrade") === 0) {
    server.on("upgrade", (_req: IncomingMessage, socket: Duplex) => {
      if (server.listenerCount("upgrade") > 1) return // the app listens after all
      socket.on("error", () => {})
      socket.once("finish", () => socket.destroy())
      socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n")
    })
  }

  let taking = true
  const origEmit = server.emit.bind(server)
  const patchedEmit = function (event: string, ...args: any[]): boolean {
    if (event === "upgrade" && taking) {
      const req = args[0] as IncomingMessage
      const socket = args[1]
      const head = args[2]
      try {
        const url = new URL(req.url || "/", "http://localhost")
        if (url.pathname === path) {
          wss.handleUpgrade(req, socket, head, (ws) => {
            wss.emit("connection", ws, req)
          })
          return true
        }
      } catch {
        socket.destroy()
        return true
      }
    }
    return origEmit(event, ...args)
  } as typeof server.emit
  server.emit = patchedEmit

  // Under another attach's emit, this one cannot be taken out: it lets every upgrade through instead.
  return () => {
    taking = false
    if (server.emit === patchedEmit) server.emit = origEmit
  }
}

/** Whose pages may open a socket: `"same-origin"`, those of the host they connect to; or the origins listed. */
export type AllowedOrigins = "same-origin" | readonly string[]

/** Refuses the handshake of any other page. Nothing given: any page's. A client that sends no Origin is not a page. */
export function allowOrigins(label: string, wss: WebSocketServer, allowed: AllowedOrigins | undefined): void {
  if (allowed === undefined) return
  const listed = allowed === "same-origin" ? undefined : new Set(Array.isArray(allowed) ? allowed : [])
  let warned = false
  wss.shouldHandle = ({ headers: { origin, host } }) => {
    if (origin === undefined || (listed ? listed.has(origin) : isSameHost(origin, host))) return true
    if (!warned) console.warn(`[mogobase/${label}] refused a page of ${JSON.stringify(origin.slice(0, 200))} at ${JSON.stringify(host)}: see allowedOrigins. (Logged once.)`)
    warned = true
    return false
  }
}

function isSameHost(origin: string, host: string | undefined): boolean {
  try {
    const page = new URL(origin)
    return page.host !== "" && page.host === new URL(`${page.protocol}//${host}`).host
  } catch {
    return false
  }
}

/**
 * Asks `check` before a handshake is accepted. Null refuses it with 401; a throw, or no answer, with 503, so that an
 * outage never reads as a refusal. `granted(req)` is what it answered for an accepted one.
 */
export function handshakeGate<T extends object>(label: string, check: (req: IncomingMessage) => Promise<T | null | undefined>) {
  const answers = new WeakMap<IncomingMessage, T>()
  const ask = async (req: IncomingMessage): Promise<number> => {
    try {
      // Node's own timeouts end with the upgrade: a check that never answers would hold its socket for good.
      const answer = await inTime("the check", () => check(req))
      if (!answer) return 401
      answers.set(req, answer)
      return 101
    } catch (err) {
      console.warn(`[mogobase/${label}] a connection could not be checked, refused with 503:`, err)
      return 503
    }
  }
  const verifyClient: VerifyClientCallbackAsync = ({ req }, done) => {
    ask(req)
      .then((status) => (status === 101 ? done(true) : done(false, status)))
      .catch((err) => {
        console.warn(`[mogobase/${label}] a connection failed:`, err)
        req.socket.destroy()
      })
  }
  return { verifyClient, granted: (req: IncomingMessage) => answers.get(req) }
}
