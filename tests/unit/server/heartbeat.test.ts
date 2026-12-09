import { EventEmitter } from "events"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { startHeartbeat } from "@/server/heartbeat"
import { owedAnswers, readWhile, unreadExcused } from "@/server/socketLimits"

const socket = () => Object.assign(new EventEmitter(), { OPEN: 1, readyState: 1, isPaused: false, ping: vi.fn(), pong: vi.fn(), terminate: vi.fn() }) as any
const pausable = () => Object.assign(socket(), { pause: vi.fn(function (this: any) { this.isPaused = true }), resume: vi.fn(function (this: any) { this.isPaused = false }) })

describe("a socket the server stops reading while it owes it answers", () => {
  beforeEach(() => void vi.useFakeTimers())
  afterEach(() => void vi.useRealTimers())

  // A failover holds handlers for seconds: dropped then, every tab connected again into the same wait.
  it("is not taken for dead while its answers are slow, and is once they are a minute late", () => {
    const ws = pausable()
    let may = false
    readWhile(ws, () => may, undefined)()
    expect(ws.isPaused).toBe(true)
    const heartbeat = startHeartbeat(1000)
    heartbeat.watch(ws, owedAnswers(ws, () => false))
    vi.advanceTimersByTime(unreadExcused.ms - 1000)
    expect(ws.terminate).not.toHaveBeenCalled()
    vi.advanceTimersByTime(3000)
    expect(ws.terminate).toHaveBeenCalled()
    heartbeat.stop()
  })

  it("a socket read again starts the minute over, and is heard until its next ping: its pong waits behind what it sent", () => {
    const ws = pausable()
    let may = false
    const heartbeat = startHeartbeat(1000)
    const settle = readWhile(ws, () => may, heartbeat)
    settle()
    heartbeat.watch(ws, owedAnswers(ws, () => false))
    vi.advanceTimersByTime(unreadExcused.ms - 5000)
    may = true
    settle()
    may = false
    settle()
    vi.advanceTimersByTime(unreadExcused.ms - 5000)
    expect(ws.terminate).not.toHaveBeenCalled()
    heartbeat.stop()
  })

  it("one that sends and never answers a ping is ended, whatever it sends", () => {
    const ws = pausable()
    const heartbeat = startHeartbeat(100)
    heartbeat.watch(ws, owedAnswers(ws, () => false))
    for (let t = 0; t < 10; t++) {
      ws.emit("message")
      vi.advanceTimersByTime(50)
    }
    expect(ws.terminate).toHaveBeenCalled()
    heartbeat.stop()
  })

  it("the minute is the server's: time the client spent not reading what it was sent is not counted", () => {
    const ws = pausable()
    let backedUp = true
    readWhile(ws, () => false, undefined)()
    const heartbeat = startHeartbeat(20_000)
    heartbeat.watch(ws, owedAnswers(ws, () => backedUp))
    vi.advanceTimersByTime(20_000) // judged at this ping, and pinged
    backedUp = false
    vi.advanceTimersByTime(65_000) // excused from 30 to 70 s; out of time at 80 s, and passed by its tick at 70
    expect(ws.terminate).not.toHaveBeenCalled()
    vi.advanceTimersByTime(20_000)
    expect(ws.terminate).toHaveBeenCalled()
    heartbeat.stop()
  })

  it("and adds up: a client backed up at every other ping is still ended", () => {
    const ws = pausable()
    let backedUp = false
    readWhile(ws, () => false, undefined)()
    const heartbeat = startHeartbeat(1000)
    heartbeat.watch(ws, owedAnswers(ws, () => backedUp))
    for (let t = 0; t < 200 && !ws.terminate.mock.calls.length; t++) {
      backedUp = t % 2 === 1
      vi.advanceTimersByTime(1000)
    }
    expect(ws.terminate).toHaveBeenCalled()
    heartbeat.stop()
  })

  it("one that does not read what it is sent is not excused", () => {
    const ws = pausable()
    readWhile(ws, () => false, undefined)()
    const heartbeat = startHeartbeat(1000)
    heartbeat.watch(ws, owedAnswers(ws, () => true))
    vi.advanceTimersByTime(2500)
    expect(ws.terminate).toHaveBeenCalled()
    heartbeat.stop()
  })
})

describe("startHeartbeat", () => {
  beforeEach(() => void vi.useFakeTimers())
  afterEach(() => void vi.useRealTimers())

  it("drops a socket that misses a whole interval, and not one that answers", () => {
    const [quiet, well] = [socket(), socket()]
    well.ping = vi.fn(() => well.emit("pong"))
    const heartbeat = startHeartbeat(100)
    for (const ws of [quiet, well]) heartbeat.watch(ws)
    vi.advanceTimersByTime(550)
    expect(quiet.terminate).toHaveBeenCalled()
    expect(well.terminate).not.toHaveBeenCalled()
    heartbeat.stop()
  })

  // The relay judges its owners as they judge it: at one interval, in any phase, an unasked pong a tick late was missed.
  it("a peer judging at the same interval hears an unasked pong in each of its intervals, in any phase", () => {
    const held = socket()
    const heartbeat = startHeartbeat(100)
    heartbeat.watch(held, () => true)
    const at: number[] = []
    held.pong = vi.fn(() => at.push(Date.now()))
    const start = Date.now()
    vi.advanceTimersByTime(1000)
    for (let phase = 0; phase < 100; phase += 7)
      for (let from = start + phase; from + 100 <= start + 1000; from += 100)
        expect(at.some((t) => t > from + 5 && t <= from + 100 - 5)).toBe(true)
    heartbeat.stop()
  })

  it("an interval longer than a timer can be is a long one, not 1 ms", () => {
    const ws = socket()
    const heartbeat = startHeartbeat(Number.MAX_SAFE_INTEGER)
    heartbeat.watch(ws)
    vi.advanceTimersByTime(60_000)
    expect(ws.ping).not.toHaveBeenCalled()
    expect(ws.terminate).not.toHaveBeenCalled()
    heartbeat.stop()
  })

  it("one read again just before a tick is heard until its next ping: its pong may wait behind what it sent", () => {
    const [read, quiet] = [socket(), socket()]
    const heartbeat = startHeartbeat(100)
    for (const ws of [read, quiet]) heartbeat.watch(ws, () => ws.isPaused)
    vi.advanceTimersByTime(160) // pinged at 100, and a tick that does not judge at 150
    for (const ws of [read, quiet]) ws.isPaused = true
    vi.advanceTimersByTime(30)
    for (const ws of [read, quiet]) ws.isPaused = false
    heartbeat.heard(read)
    vi.advanceTimersByTime(20) // judged at 200
    expect(read.terminate).not.toHaveBeenCalled()
    expect(quiet.terminate).toHaveBeenCalled()
    heartbeat.stop()
  })

  it("a paused one that may be: is not dropped for what is not read from it, and hears that this end lives", () => {
    const [held, browser] = [socket(), socket()]
    const heartbeat = startHeartbeat(100)
    heartbeat.watch(held, () => held.isPaused)
    heartbeat.watch(browser) // a peer that stops reading may not hold its place by it
    held.isPaused = browser.isPaused = true
    vi.advanceTimersByTime(550)
    expect(held.terminate).not.toHaveBeenCalled()
    expect(held.pong).toHaveBeenCalledTimes(11) // twice an interval
    expect(browser.terminate).toHaveBeenCalled()
    held.isPaused = false // and from here on it is heard again: a whole interval to answer in
    vi.advanceTimersByTime(100)
    expect(held.terminate).not.toHaveBeenCalled()
    vi.advanceTimersByTime(100)
    expect(held.terminate).toHaveBeenCalled()
    heartbeat.stop()
  })
})
