// keepCaller: one socket's caller. The rest of it is tested on real sockets (tests/integration/attachWs.authorize.test.ts).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { keepCaller, type SocketCaller } from "@/server/socketCaller"

const person = (lasts: number): SocketCaller => ({ id: "a", expiresAt: Date.now() + lasts, allow: () => true, run: (fn) => fn() })

it("a renewal that comes after the token's end revives nothing, though the timer for that end is late", async () => {
  vi.useFakeTimers()
  const end = vi.fn()
  const reread = vi.fn()
  const renewAfter = async (ms: number) => {
    let answer!: (caller: SocketCaller) => void
    const caller = keepCaller(person(60_000), { check: () => new Promise((r) => (answer = r)), send: () => {}, end, renewed: reread })
    caller.start()
    const renewed = caller.renew({ token: "new" })
    vi.setSystemTime(Date.now() + ms) // and no timer has run
    answer(person(90_000))
    await renewed
    caller.stop()
  }
  await renewAfter(59_999)
  expect(end).not.toHaveBeenCalled()
  expect(reread).toHaveBeenCalledTimes(1)
  await renewAfter(60_000) // what came meanwhile was not heard: the socket cannot go on as if it had been
  expect(end.mock.calls).toEqual([[4408, "token expired"]])
  expect(reread).toHaveBeenCalledTimes(1)
  vi.useRealTimers()
})

describe("a renewal whose check never answers", () => {
  let sent: Record<string, unknown>[]
  let check: () => Promise<SocketCaller | null>
  let reread: ReturnType<typeof vi.fn>
  const keep = () => keepCaller(person(60_000), { check: () => check(), send: (frame) => sent.push(frame), end: () => {}, renewed: reread })

  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(console, "warn").mockImplementation(() => {})
    sent = []
    reread = vi.fn()
    check = () => new Promise(() => {})
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it("has failed after 10 s, and the next one is checked", async () => {
    const caller = keep()
    caller.start()
    void caller.renew({ token: "hangs", rid: 1 })
    await vi.advanceTimersByTimeAsync(9_999)
    expect(sent).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(sent.slice(1)).toEqual([{ type: "Authorized", success: false, error: "The token could not be checked", rid: 1 }])
    expect(reread).not.toHaveBeenCalled()
    check = async () => person(90_000)
    await caller.renew({ token: "answers", rid: 2 })
    expect(sent.slice(2)).toEqual([{ type: "Authorized", success: true, expiresIn: 90_000, rid: 2 }])
    expect(reread).toHaveBeenCalledTimes(1)
  })

  it("leaves no timer once its socket has closed", async () => {
    const caller = keep()
    caller.start()
    void caller.renew({ token: "hangs" })
    await vi.advanceTimersByTimeAsync(0)
    expect(vi.getTimerCount()).toBe(2) // the token's end, the check
    caller.stop()
    expect(vi.getTimerCount()).toBe(0)
  })
})
