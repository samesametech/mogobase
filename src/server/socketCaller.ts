// Who is at the other end of a socket, when the app says so (attachMogobaseWebSocket's `authorize`): checked before
// the upgrade, wrapped around every handler run, and gone when their token is.
import type { IncomingMessage } from "http"
import { queryNotFound } from "./handlers"
import { headerView, type HeaderView } from "./headers"
import { inTime } from "./inTime"
import { MAX_TIMER_MS, withRid } from "./liveQuery"

export type SocketCaller = {
  /** Who it is. A renewal that answers another id closes the socket. */
  id: string
  /** What the DB resolver, every handler and the sync policy get as headers, in place of the handshake's. Default none. */
  headers?: Headers | Record<string, string | string[] | undefined>
  /** When the token ends, in ms since the epoch: the socket closes then. */
  expiresAt: number
  /** Whether this caller may run the query `name`. Only `true` allows it. */
  allow(name: string): boolean
  /** Runs one handler run as this caller (an AsyncLocalStorage scope): return `fn()`'s promise. A throw refuses the run. */
  run<T>(fn: () => Promise<T>): Promise<T>
}

/** Null: refused. A throw: could not tell, which is never taken for a refusal. */
export type Authorize = (token: string, req: IncomingMessage) => SocketCaller | null | Promise<SocketCaller | null>

/** Close code: a renewal was refused (or was another person's). */
export const CLOSE_REFUSED = 4401
/** Close code: the token ended. */
export const CLOSE_EXPIRED = 4408

/** The caller a token stands for; null when there is none. */
export async function callerOf(authorize: Authorize, token: unknown, req: IncomingMessage): Promise<SocketCaller | null> {
  if (typeof token !== "string" || !token) return null
  const caller = await authorize(token, req)
  // Written so that a missing id or expiry refuses: compared the other way round, they would last for good.
  return caller?.id && caller.expiresAt > Date.now() ? caller : null
}

/** The token of an `Authorization: Bearer` header. */
export function bearerToken(req: IncomingMessage): string | undefined {
  return /^Bearer +(\S+) *$/i.exec(req.headers.authorization ?? "")?.[1]
}

export type KeptCaller = {
  headers(): HeaderView
  expired(): boolean
  /** One handler run of the query `name`, as the caller. */
  run<T>(name: string, fn: () => Promise<T>): Promise<T>
  /** Tell the caller how long the token lasts, and close the socket when it ends. */
  start(): void
  /** Answer an `authorize` message: a new token for the same caller. */
  renew(msg: any): Promise<void>
  /** The socket has closed. */
  stop(): void
}

/** One socket's caller, for as long as the token lasts. `check` asks the app about a new token. */
export function keepCaller(
  first: SocketCaller,
  socket: {
    check(token: unknown): Promise<SocketCaller | null>
    send(payload: Record<string, unknown>): void
    /** Close the socket at once: nothing more runs or is sent for it. */
    end(code: number, reason: string): void
    /** A new token was taken: what the socket shows is read again under it. */
    renewed(): void
  }
): KeptCaller {
  let caller = first
  let headers: HeaderView = headerView(caller.headers ?? {})
  let timer: ReturnType<typeof setTimeout> | undefined
  let checkTimer: ReturnType<typeof setTimeout> | undefined
  let renewing = false
  let stopped = false

  const expired = () => Date.now() >= caller.expiresAt
  const start = (msg?: unknown) => {
    clearTimeout(timer)
    const end = () => {
      if (expired()) return socket.end(CLOSE_EXPIRED, "token expired")
      timer = setTimeout(end, Math.min(caller.expiresAt - Date.now(), MAX_TIMER_MS))
    }
    end()
    // How long, not when: the two machines' clocks need not agree.
    socket.send(withRid({ type: "Authorized", success: true, expiresIn: caller.expiresAt - Date.now() }, msg))
  }

  return {
    headers: () => headers,
    expired,
    async run(name, fn) {
      // The refusal an unknown name gets: which names exist is not this caller's to know.
      if (typeof name !== "string" || caller.allow(name) !== true) throw queryNotFound(name)
      return caller.run(fn)
    },
    start: () => start(),
    async renew(msg) {
      const failed = (error: string) => socket.send(withRid({ type: "Authorized", success: false, error }, msg))
      if (renewing) return failed("A token is already being checked")
      renewing = true
      let next: SocketCaller | null
      try {
        next = await inTime("authorize", () => socket.check(msg.token), (t) => (checkTimer = t))
      } catch (err) {
        console.warn("[mogobase/attachWs] a token could not be checked, the socket keeps the one it has:", err)
        return failed("The token could not be checked")
      } finally {
        renewing = false
      }
      if (stopped) return
      // The old token's end may come first and its timer late: what was not heard since would go unanswered for good.
      if (expired()) return socket.end(CLOSE_EXPIRED, "token expired")
      if (next?.id !== caller.id) return socket.end(CLOSE_REFUSED, "token refused")
      caller = next
      headers = headerView(caller.headers ?? {})
      start(msg)
      socket.renewed()
    },
    stop() {
      stopped = true
      clearTimeout(timer)
      clearTimeout(checkTimer)
    },
  }
}
