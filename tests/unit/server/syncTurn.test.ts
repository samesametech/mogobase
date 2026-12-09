// A socket's sync requests take turns, and its "pull this" frames wait while it does not read.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { closeSync, syncNotifier, syncTurn, type SyncSocketState } from "@/server/syncMessages"

beforeEach(() => void vi.useFakeTimers())
afterEach(() => void vi.useRealTimers())

const socket = { gone: () => false, waits: () => false }

describe("syncTurn", () => {
  it("runs four at once; one that takes long lets the next start, four of those at most", async () => {
    const own: SyncSocketState = {}
    let started = 0
    const ends: (() => void)[] = []
    for (let i = 0; i < 50; i++) void syncTurn(own, socket, () => (started++, new Promise<void>((res) => ends.push(res))))
    await vi.advanceTimersByTimeAsync(9_000)
    expect(started).toBe(4)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(started).toBe(8)
    ends[0]() // one over its time: the next over its time gives its turn up
    await vi.advanceTimersByTimeAsync(11_000)
    expect(started).toBe(9)
    for (let i = 0; i < 50; i++) {
      ends[i]?.()
      await vi.advanceTimersByTimeAsync(0)
    }
    expect(started).toBe(50)
    expect(own).toMatchObject({ syncRunning: 0, syncOvertime: 0, syncWaiting: [] })
  })

  it("a turn is not given up for a socket that does not read", async () => {
    const own: SyncSocketState = {}
    let waits = true
    let started = 0
    for (let i = 0; i < 50; i++) void syncTurn(own, { gone: () => false, waits: () => waits }, () => (started++, new Promise(() => {})))
    await vi.advanceTimersByTimeAsync(60_000)
    waits = false
    await vi.advanceTimersByTimeAsync(1000)
    expect(started).toBe(4)
  })

  it("those that wait end with their socket, unrun, though those before them never do", async () => {
    const own: SyncSocketState = {}
    let [gone, started, ended] = [false, 0, 0]
    for (let i = 0; i < 20; i++) void syncTurn(own, { gone: () => gone, waits: () => false }, () => (started++, new Promise(() => {}))).then(() => ended++)
    await vi.advanceTimersByTimeAsync(60_000)
    gone = true
    closeSync(own)
    await vi.advanceTimersByTimeAsync(0)
    expect([started, ended]).toEqual([8, 12])
  })

  it("counts what its requests were asked with until they are answered", async () => {
    const own: SyncSocketState = {}
    let end!: () => void
    const turns = [syncTurn(own, socket, () => new Promise<void>((res) => (end = res)), 100), syncTurn(own, socket, () => Promise.reject(new Error("x")), 20)]
    expect(own.syncBytes).toBe(120)
    await expect(turns[1]).rejects.toThrow("x")
    expect(own.syncBytes).toBe(100)
    end()
    await turns[0]
    expect(own.syncBytes).toBe(0)
  })
})

describe("syncNotifier", () => {
  it("tells at once, or once per model when the socket reads again; a socket gone hears nothing", async () => {
    let waits = false
    let gone = false
    const sent: string[] = []
    const notify = syncNotifier({ gone: () => gone, waits: () => waits }, (model) => sent.push(model))
    for (const model of ["a", "a", "b"]) notify(model)
    expect(sent).toEqual(["a", "a", "b"])
    waits = true
    for (let i = 0; i < 100; i++) for (const model of ["a", "b"]) notify(model)
    expect(vi.getTimerCount()).toBe(1)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(sent).toHaveLength(3)
    waits = false
    await vi.advanceTimersByTimeAsync(200)
    expect(sent.slice(3)).toEqual(["a", "b"])
    notify("a")
    expect(sent.slice(5)).toEqual(["a"])
    waits = true
    notify("a")
    gone = true
    await vi.advanceTimersByTimeAsync(5_000)
    expect([sent.length, vi.getTimerCount()]).toEqual([6, 0])
  })
})
