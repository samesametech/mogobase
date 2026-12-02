// The hooks' tab socket against a fake WebSocket: the server's frames are written as the protocol guide gives them.
// Math.random is 0, so each wait is half of 1 s doubling to 30 s: 500 ms, 1 s, 2 s, 4 s…
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { FakeSocket, installFakeBrowser, latestSocket } from "../../helpers/fakeWebSocket"

const OVER_CAP = "Too many subscriptions on this socket (at most 1): unsubscribe one first"
const query = (name: string) => ({ type: "query", name, args: {} })
// The end of the tick, where a tab's closes and opens are sent (React runs a commit's cleanups and mounts in one).
const tick = () => Promise.resolve()

// The tab socket is opt-in: every openLive here asks for it, as the hooks do with `sharedSocket`.
async function freshTab() {
  vi.resetModules()
  const mod = await import("@/client/hooks/wsConnect")
  return { ...mod, openLive: (msg: any, onFrame: (f: any) => void) => mod.openLive(msg, onFrame, true) }
}

beforeEach(() => {
  vi.useFakeTimers()
  installFakeBrowser()
  vi.stubGlobal("BroadcastChannel", undefined) // Node's crosses the test threads: no other file's sessions here
  process.env.MOGOBASE_URL = "http://test"
  vi.spyOn(console, "warn").mockImplementation(() => {})
  vi.spyOn(Math, "random").mockReturnValue(0)
})

afterEach(() => {
  delete process.env.MOGOBASE_URL
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const sendsOf = (socket: FakeSocket, name: string) => socket.sent.filter((m) => m.type === "query" && m.name === name)
const sidOf = (socket: FakeSocket, name: string) => sendsOf(socket, name)[0].sid
// A frame answers one send: the server echoes its rid (the latest send's, unless given).
const frame = (socket: FakeSocket, name: string, fields: object, rid = sendsOf(socket, name).at(-1).rid) =>
  socket.receive({ type: "QueryResult", sid: sidOf(socket, name), rid, ...fields })
const answer = (socket: FakeSocket, name: string, data: unknown = 1) => frame(socket, name, { success: true, data })
const refuse = (socket: FakeSocket, name: string) => frame(socket, name, { success: false, ended: true, error: OVER_CAP })
const fail = (socket: FakeSocket, name: string) => frame(socket, name, { success: false, ended: true, error: "Forbidden" })

// A tab whose socket is open with live query "a" answered.
async function openTab() {
  const tab = await freshTab()
  const a = tab.openLive(query("a"), () => {})
  const socket = latestSocket()
  socket.accept()
  answer(socket, "a")
  return { ...tab, a, socket }
}

describe("the tab socket: closes and opens", () => {
  it("a route change: the old screen's unsubscribe goes out before the new screen's subscribe", async () => {
    const { openLive, a, socket } = await openTab()
    a.close() // the old screen's cleanup…
    openLive(query("b"), () => {}) // …and the new screen's mount, in one tick
    await tick()
    expect(socket.sent.map((m) => `${m.type} ${m.name ?? m.sid}`)).toEqual(["query a", `unsubscribe ${sidOf(socket, "a")}`, "query b"])
  })

  it("a route change keeps the sid of a query both screens show, whatever order the new screen mounts in", async () => {
    const { openLive, socket } = await openTab()
    const y = openLive(query("y"), () => {})
    const z = openLive(query("z"), () => {})
    await tick()
    const seen: any[] = []
    y.close()
    z.close()
    openLive(query("x"), () => {}) // new to the screen, mounted first
    openLive(query("y"), (f) => seen.push(f)) // shared, mounted after
    await tick()
    expect(sendsOf(socket, "y").map((m) => m.sid)).toEqual([sidOf(socket, "y"), sidOf(socket, "y")]) // asked again on its sid
    expect(socket.sent.filter((m) => m.type === "unsubscribe").map((m) => m.sid)).toEqual([sidOf(socket, "z")])
    answer(socket, "y", 9)
    expect(seen.map((f) => f.data)).toEqual([9])
  })

  it("React Strict Mode's mount, cleanup, mount sends one subscribe and no unsubscribe", async () => {
    const { openLive, socket } = await openTab()
    const first: any[] = []
    const second: any[] = []
    openLive(query("x"), (f) => first.push(f)).close()
    openLive(query("x"), (f) => second.push(f))
    await tick()
    expect(sendsOf(socket, "x")).toHaveLength(1)
    expect(socket.sent.filter((m) => m.type === "unsubscribe")).toEqual([])
    answer(socket, "x", 7)
    expect(second.map((f) => f.data)).toEqual([7])
    expect(first).toEqual([])
  })

  it("a component taking over a live query whose answer the old one already got is answered too", async () => {
    const { openLive, socket } = await openTab()
    const second: any[] = []
    const old = openLive(query("x"), () => {})
    await tick()
    answer(socket, "x", 7) // the old screen's answer
    old.close()
    openLive(query("x"), (f) => second.push(f)) // the new screen, same query, same tick
    await tick()
    expect(sendsOf(socket, "x")).toHaveLength(2) // asked again: the server replaces it in place and answers
    answer(socket, "x", 8)
    expect(second.map((f) => f.data)).toEqual([8])
  })

  it("a live query closed and not mounted again in its tick is unsubscribed; one never sent is just dropped", async () => {
    const { openLive, socket } = await openTab()
    const x = openLive(query("x"), () => {})
    await tick()
    x.close()
    openLive(query("never"), () => {}).close()
    await tick()
    expect(socket.sent.filter((m) => m.type === "unsubscribe")).toEqual([{ type: "unsubscribe", sid: sidOf(socket, "x") }])
    expect(sendsOf(socket, "never")).toEqual([])
  })
})

describe("the tab socket: which send a frame answers", () => {
  it("every subscribe carries a fresh rid; frames answering an earlier send of a taken-back query change nothing", async () => {
    const { openLive, socket } = await openTab()
    const seen: any[] = []
    const x = openLive(query("x"), () => {})
    await tick()
    const first = sendsOf(socket, "x")[0].rid
    x.close()
    openLive(query("x"), (f) => seen.push(f)) // taken back: sent again on its sid
    await tick()
    const second = sendsOf(socket, "x")[1].rid
    expect(second).not.toBe(first)
    frame(socket, "x", { success: true, data: "old" }, first) // the earlier send's answer
    frame(socket, "x", { success: false, ended: true, error: OVER_CAP }, first) // its refusal
    frame(socket, "x", { success: false, ended: true, error: "Forbidden" }, first) // its end
    vi.advanceTimersByTime(5_000)
    expect(sendsOf(socket, "x")).toHaveLength(2) // no retry armed
    expect(seen).toEqual([])
    answer(socket, "x", "new")
    expect(seen.map((f) => f.data)).toEqual(["new"])
  })

  it("a stale end of an earlier send leaves the place held: closing the query still unsubscribes it", async () => {
    const { openLive, socket } = await openTab()
    const x = openLive(query("x"), () => {})
    await tick()
    const first = sendsOf(socket, "x")[0].rid
    x.close()
    const again = openLive(query("x"), () => {})
    await tick()
    frame(socket, "x", { success: false, ended: true, error: "Forbidden" }, first)
    again.close()
    await tick()
    expect(socket.sent.filter((m) => m.type === "unsubscribe").map((m) => m.sid)).toEqual([sidOf(socket, "x")])
  })

  it("a load goes out only for a live query that holds a place, with its current rid", async () => {
    const { openLive, socket } = await openTab()
    const b = openLive({ type: "paginated-query", name: "b", args: {} }, () => {})
    await tick()
    const sent = socket.sent.filter((m) => m.name === "b").at(-1)
    socket.receive({ type: "PaginatedQueryResult", success: false, ended: true, error: OVER_CAP, sid: sent.sid, rid: sent.rid })
    expect(b.send({ type: "paginated-query-load-next" })).toBe(false) // waiting past the cap
    expect(socket.sent.filter((m) => m.type === "paginated-query-load-next")).toEqual([])
    const a = openLive({ type: "paginated-query", name: "c", args: {} }, () => {})
    await tick()
    const c = socket.sent.filter((m) => m.name === "c").at(-1)
    expect(a.send({ type: "paginated-query-load-next" })).toBe(true)
    expect(socket.sent.at(-1)).toEqual({ type: "paginated-query-load-next", sid: c.sid, rid: c.rid })
  })
})

describe("the tab socket: the subscription cap", () => {
  it("a freed place never goes to a waiting live query closed in the same tick", async () => {
    const { openLive, socket } = await openTab()
    const w = openLive(query("w"), () => {})
    await tick()
    refuse(socket, "w") // waiting past the cap
    w.close() // its component unmounts…
    fail(socket, "a") // …and in the same tick a held one ends, freeing a place
    await tick()
    expect(sendsOf(socket, "w")).toHaveLength(1) // not run again for a component that is gone
  })

  it("a closed live query that held a place hands it at once to one waiting past the cap; a refusal of that early try keeps its wait", async () => {
    const { openLive, a, socket } = await openTab()
    const framesB: any[] = []
    openLive(query("b"), (f) => framesB.push(f))
    await tick()
    refuse(socket, "b") // waits 500 ms
    a.close()
    await tick()
    expect(sendsOf(socket, "b")).toHaveLength(2) // at once
    refuse(socket, "b") // a's run still going
    vi.advanceTimersByTime(499)
    expect(sendsOf(socket, "b")).toHaveLength(2)
    vi.advanceTimersByTime(1) // still 500 ms, not 1 s
    expect(sendsOf(socket, "b")).toHaveLength(3)
    expect(framesB).toEqual([])
  })

  it("closing a live query that held no place (itself waiting past the cap) wakes no one", async () => {
    const { openLive, socket } = await openTab()
    openLive(query("b"), () => {})
    const c = openLive(query("c"), () => {})
    await tick()
    refuse(socket, "b")
    refuse(socket, "c")
    c.close()
    await tick()
    expect(sendsOf(socket, "b")).toHaveLength(1)
    expect(socket.sent.filter((m) => m.type === "unsubscribe")).toEqual([]) // it held nothing to give back
  })

  it("a live query sent and not refused holds a place: ended by its first run, it frees it for one waiting", async () => {
    const tab = await freshTab()
    tab.openLive(query("a"), () => {})
    const socket = latestSocket()
    socket.accept()
    tab.openLive(query("b"), () => {})
    await tick()
    refuse(socket, "b")
    fail(socket, "a") // no success before
    expect(sendsOf(socket, "b")).toHaveLength(2)
  })

  it("a held live query ended by a failed run frees its place: one waiting past the cap is sent at once", async () => {
    const { openLive, socket } = await openTab()
    openLive(query("b"), () => {})
    await tick()
    refuse(socket, "b")
    fail(socket, "a")
    expect(sendsOf(socket, "b")).toHaveLength(2)
  })

  it("a woken live query that gets in is woken no more: its later refusals lengthen its wait again", async () => {
    const { openLive, a, socket } = await openTab()
    openLive(query("b"), () => {})
    await tick()
    refuse(socket, "b")
    a.close()
    await tick()
    expect(sendsOf(socket, "b")).toHaveLength(2) // woken
    answer(socket, "b", 2) // and got in
    refuse(socket, "b") // later, over the cap again: 500 ms
    vi.advanceTimersByTime(500)
    expect(sendsOf(socket, "b")).toHaveLength(3)
    refuse(socket, "b") // then 1 s
    vi.advanceTimersByTime(999)
    expect(sendsOf(socket, "b")).toHaveLength(3)
    vi.advanceTimersByTime(1)
    expect(sendsOf(socket, "b")).toHaveLength(4)
  })

  it("a dropped tab socket holds no place: a live query closed while it reconnects wakes no one", async () => {
    const { openLive, a, socket } = await openTab()
    openLive(query("b"), () => {})
    await tick()
    refuse(socket, "b") // b retries at 500 ms
    socket.end() // the tab socket reconnects at 500 ms
    a.close()
    await tick()
    vi.advanceTimersByTime(500)
    const next = latestSocket()
    next.accept() // b sent again on the new socket
    expect(sendsOf(next, "b")).toHaveLength(1)
    refuse(next, "b") // its 2nd refusal: 1 s
    vi.advanceTimersByTime(999)
    expect(sendsOf(next, "b")).toHaveLength(1)
    vi.advanceTimersByTime(1)
    expect(sendsOf(next, "b")).toHaveLength(2)
  })

  it("a live query waiting past the cap tries at most every 4 s, and warns once per wait", async () => {
    const { openLive, socket } = await openTab()
    openLive(query("b"), () => {})
    await tick()
    for (const wait of [500, 1_000, 2_000, 2_000, 2_000]) {
      refuse(socket, "b")
      const sent = sendsOf(socket, "b").length
      vi.advanceTimersByTime(wait - 1)
      expect(sendsOf(socket, "b")).toHaveLength(sent)
      vi.advanceTimersByTime(1)
      expect(sendsOf(socket, "b")).toHaveLength(sent + 1)
    }
    const warned = (console.warn as any).mock.calls.filter((c: any[]) => /Too many subscriptions/.test(String(c[0])))
    expect(warned).toHaveLength(1)
  })

  it("two refusals of one live query leave one retry, at the second refusal's wait", async () => {
    const { openLive, socket } = await openTab()
    openLive(query("b"), () => {})
    await tick()
    refuse(socket, "b") // 500 ms
    refuse(socket, "b") // 1 s
    vi.advanceTimersByTime(999)
    expect(sendsOf(socket, "b")).toHaveLength(1)
    vi.advanceTimersByTime(1)
    expect(sendsOf(socket, "b")).toHaveLength(2)
  })
})

describe("the tab socket: reconnecting", () => {
  it("a new live query makes a socket waiting out its backoff try at once", async () => {
    const { openLive } = await freshTab()
    openLive(query("a"), () => {})
    latestSocket().end()
    vi.advanceTimersByTime(500)
    latestSocket().end()
    vi.advanceTimersByTime(1_000)
    latestSocket().end() // waiting 2 s now
    vi.advanceTimersByTime(1_000) // its last attempt a second ago
    expect(FakeSocket.all).toHaveLength(3)
    openLive(query("b"), () => {})
    expect(FakeSocket.all).toHaveLength(4)
  })

  it("a live query taken back while the tab socket waits out its backoff makes it try at once", async () => {
    const { openLive } = await freshTab()
    const x = openLive(query("x"), () => {})
    latestSocket().accept()
    vi.advanceTimersByTime(2_000)
    latestSocket().end() // waiting 500 ms
    x.close()
    openLive(query("x"), () => {})
    expect(FakeSocket.all).toHaveLength(2)
  })

  it("wsUrl: with no process global (a bundler without one), it uses the page's origin", async () => {
    const { wsUrl } = await freshTab()
    vi.stubGlobal("window", { location: { protocol: "https:", host: "app.test" } })
    const env = Object.getOwnPropertyDescriptor(process, "env")!
    Object.defineProperty(process, "env", { configurable: true, get: () => { throw new ReferenceError("process is not defined") } })
    try {
      expect(wsUrl()).toBe("wss://app.test/ws")
    } finally {
      Object.defineProperty(process, "env", env)
    }
  })
})
