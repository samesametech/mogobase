// openClientSocket against a fake WebSocket and fake timers. Expected waits: attempt n waits between half and
// all of 1 s doubling to 30 s; failures are forgotten once a socket stayed up 10 s.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { openClientSocket, SOCKET_STABLE_MS } from "@/runtime/clientSocket"
import { FakeSocket, installFakeBrowser, latestSocket as latest } from "../../helpers/fakeWebSocket"

let win: EventTarget
let doc: EventTarget & { visibilityState: string }
let net: { onLine: boolean }

beforeEach(() => {
  vi.useFakeTimers()
  ;({ win, doc, net } = installFakeBrowser())
  vi.spyOn(console, "warn").mockImplementation(() => {})
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const open = (extra: { onDown?: () => void; onMessage?: (m: any) => void } = {}) =>
  openClientSocket({ url: () => "ws://test/ws", label: "test", onOpen: () => {}, onMessage: extra.onMessage ?? (() => {}), onDown: extra.onDown })

const expectNextAttemptAfter = (ms: number) => {
  const count = FakeSocket.all.length
  vi.advanceTimersByTime(ms - 1)
  expect(FakeSocket.all.length).toBe(count)
  vi.advanceTimersByTime(1)
  expect(FakeSocket.all.length).toBe(count + 1)
}

describe("openClientSocket: retries", () => {
  it("attempt n waits between half and all of 1 s doubling to 30 s", () => {
    const random = vi.spyOn(Math, "random").mockReturnValue(0)
    const conn = open()
    for (const full of [1000, 2000, 4000, 8000, 16000, 30000, 30000]) {
      latest().end()
      expectNextAttemptAfter(full / 2)
    }
    conn.close()

    random.mockReturnValue(0.999999)
    FakeSocket.all = []
    const again = open()
    for (const full of [1000, 2000, 4000]) {
      latest().end()
      expectNextAttemptAfter(full)
    }
    again.close()
  })

  it("a socket that drops soon after opening keeps the wait growing; one that stayed up 10 s starts over", () => {
    vi.spyOn(Math, "random").mockReturnValue(0)
    const conn = open()
    latest().end() // never opened: failure 1
    expectNextAttemptAfter(500)
    latest().accept()
    vi.advanceTimersByTime(1_000)
    latest().end() // up 1 s, then dropped: failure 2, not a recovery
    expectNextAttemptAfter(1_000)
    latest().accept()
    vi.advanceTimersByTime(SOCKET_STABLE_MS)
    latest().end() // up 10 s: recovered, so this is failure 1 again
    expectNextAttemptAfter(500)
    conn.close()
  })

  it("while offline it tries only at the longest wait, and at once when the network is back", () => {
    vi.spyOn(Math, "random").mockReturnValue(0)
    net.onLine = false
    const conn = open()
    latest().end()
    expectNextAttemptAfter(15_000) // half of 30 s: navigator.onLine can be wrong (a VPN, a WebView)
    latest().end()
    vi.advanceTimersByTime(1_000)
    net.onLine = true
    win.dispatchEvent(new Event("online"))
    expect(FakeSocket.all).toHaveLength(3)
    conn.close()
  })

  it("retryNow() skips a pending wait; on an open socket it does nothing", () => {
    vi.spyOn(Math, "random").mockReturnValue(0)
    const conn = open()
    latest().accept()
    conn.retryNow()
    expect(FakeSocket.all).toHaveLength(1)
    vi.advanceTimersByTime(1_500)
    latest().end()
    conn.retryNow()
    expect(FakeSocket.all).toHaveLength(2)
    vi.advanceTimersByTime(60_000) // the skipped wait's timer is gone
    expect(FakeSocket.all).toHaveLength(2)
    conn.close()
  })

  it("retryNow() tries at most once a second: mounts while the server is down make no handshake each", () => {
    vi.spyOn(Math, "random").mockReturnValue(0.999999) // each wait about its full length: 1 s, 2 s…
    const conn = open() // attempt at 0
    try {
      latest().end()
      conn.retryNow() // 0 ms after the last attempt
      vi.advanceTimersByTime(999)
      conn.retryNow() // 999 ms after it
      expect(FakeSocket.all).toHaveLength(1)
      vi.advanceTimersByTime(1) // the wait ends: attempt at 1 s
      expect(FakeSocket.all).toHaveLength(2)
      latest().end() // waiting 2 s
      vi.advanceTimersByTime(1_000)
      conn.retryNow() // a second after the last attempt
      expect(FakeSocket.all).toHaveLength(3)
    } finally {
      conn.close()
    }
  })

  it("a tab coming back into view skips the rest of a wait (at most once a second); an open socket is left alone", () => {
    vi.spyOn(Math, "random").mockReturnValue(0.999999) // waits about their full length: 1 s, 2 s…
    const conn = open() // attempt at 0
    latest().accept()
    doc.dispatchEvent(new Event("visibilitychange"))
    expect(FakeSocket.all).toHaveLength(1)
    vi.advanceTimersByTime(1_500)
    latest().end() // waits 1 s
    doc.visibilityState = "hidden"
    doc.dispatchEvent(new Event("visibilitychange"))
    expect(FakeSocket.all).toHaveLength(1)
    doc.visibilityState = "visible"
    doc.dispatchEvent(new Event("visibilitychange")) // 1.5 s after the last attempt
    expect(FakeSocket.all).toHaveLength(2)
    latest().end() // waits 2 s
    doc.dispatchEvent(new Event("visibilitychange")) // at once: too soon after that attempt
    expect(FakeSocket.all).toHaveLength(2)
    vi.advanceTimersByTime(1_000)
    doc.dispatchEvent(new Event("visibilitychange")) // a second after it
    expect(FakeSocket.all).toHaveLength(3)
    vi.advanceTimersByTime(60_000) // the skipped waits' timers are gone
    expect(FakeSocket.all).toHaveLength(3)
    conn.close()
  })

  it("maxWaitMs caps the waits (the sync engines', as their old fixed 3 s did)", () => {
    vi.spyOn(Math, "random").mockReturnValue(0.999999)
    const conn = openClientSocket({ url: () => "ws://test/ws", label: "test", onOpen: () => {}, onMessage: () => {}, maxWaitMs: 3_000 })
    for (const full of [1_000, 2_000, 3_000, 3_000]) {
      latest().end()
      expectNextAttemptAfter(full)
    }
    conn.close()
  })

  it("close() ends it: no attempt after, no onDown, the socket closed", () => {
    const onDown = vi.fn()
    const conn = open({ onDown })
    latest().accept()
    conn.close()
    expect(latest().readyState).toBe(FakeSocket.CLOSED)
    vi.advanceTimersByTime(120_000)
    win.dispatchEvent(new Event("online"))
    expect(FakeSocket.all).toHaveLength(1)
    expect(onDown).not.toHaveBeenCalled()
  })

  it("a socket that closes under it calls onDown with \"closed\"", () => {
    const onDown = vi.fn()
    const conn = open({ onDown })
    latest().accept()
    latest().end()
    expect(onDown).toHaveBeenCalledWith("closed")
    conn.close()
  })

  it("send() sends on an open socket only; a message that is not JSON is ignored", () => {
    const messages: any[] = []
    const conn = open({ onMessage: (m) => messages.push(m) })
    expect(conn.send({ type: "x" })).toBe(false)
    latest().accept()
    expect(conn.send({ type: "x" })).toBe(true)
    expect(latest().sent).toEqual([{ type: "x" }])
    latest().receive("not json")
    latest().receive(JSON.stringify({ type: "y" }))
    expect(messages).toEqual([{ type: "y" }])
    conn.close()
  })
})

// The session is module state: each test here gets fresh copies of both modules, so the first value it
// sets is the first one known, whatever ran before.
async function fresh() {
  vi.resetModules()
  const { openClientSocket } = await import("@/runtime/clientSocket")
  const { setLiveSession } = await import("@/runtime/liveSession")
  const open = (extra: { onDown?: (why: string) => void; onMessage?: (m: any) => void; url?: string } = {}) =>
    openClientSocket({ url: () => extra.url ?? "ws://test/ws", label: "test", onOpen: () => {}, onMessage: extra.onMessage ?? (() => {}), onDown: extra.onDown })
  return { open, openClientSocket, setLiveSession }
}

const otherTabs = () => {
  const channel = new BroadcastChannel("mogobase-session")
  const heard: unknown[] = []
  channel.onmessage = (event) => heard.push(event.data)
  return { channel, heard }
}

describe("openClientSocket: the session", () => {
  it("a session change drops the socket and reconnects at once; the first known session does not", async () => {
    const { open, setLiveSession } = await fresh()
    const onDown = vi.fn()
    const messages: any[] = []
    const conn = open({ onDown, onMessage: (m) => messages.push(m) })
    const first = latest()
    first.accept()
    setLiveSession(undefined) // not known yet
    setLiveSession("alice") // the session the socket opened with
    expect(FakeSocket.all).toHaveLength(1)

    setLiveSession("bob")
    expect(FakeSocket.all).toHaveLength(2)
    expect(first.readyState).toBe(FakeSocket.CLOSED)
    expect(onDown).toHaveBeenCalledTimes(1)
    expect(onDown).toHaveBeenCalledWith("session") // a deliberate drop, not a failure
    first.receive(JSON.stringify({ type: "late" })) // the dropped socket is not listened to
    expect(messages).toEqual([])
    vi.advanceTimersByTime(120_000) // and its close was not a failure to retry
    expect(FakeSocket.all).toHaveLength(2)

    setLiveSession("bob")
    expect(FakeSocket.all).toHaveLength(2)
    setLiveSession(null) // logged out
    expect(FakeSocket.all).toHaveLength(3)
    conn.close()
  })

  it("a closed socket stays closed when the session changes", async () => {
    const { open, setLiveSession } = await fresh()
    const conn = open()
    latest().accept()
    setLiveSession("alice")
    conn.close()
    setLiveSession("bob")
    expect(FakeSocket.all).toHaveLength(1)
  })

  it("onOpen's send reaches only the socket that opened: a socket replaced meanwhile sends nothing", async () => {
    const { openClientSocket, setLiveSession } = await fresh()
    const sends: Array<(msg: object) => boolean> = []
    const conn = openClientSocket({ url: () => "ws://test/ws", label: "test", onOpen: (send) => sends.push(send), onMessage: () => {} })
    latest().accept()
    setLiveSession("alice")
    setLiveSession("bob")
    latest().accept()
    expect(sends).toHaveLength(2)
    expect(sends[0]({ type: "late" })).toBe(false) // an async onOpen of the first socket, finishing late
    expect(sends[1]({ type: "now" })).toBe(true)
    expect(latest().sent).toEqual([{ type: "now" }])
    conn.close()
  })

  it("undefined is always \"not known\": an auth state reloading (u1, undefined, u1) reconnects nothing and tells no one", async () => {
    vi.useRealTimers()
    const { open, setLiveSession } = await fresh()
    const conn = open()
    latest().accept()
    const other = otherTabs()
    try {
      setLiveSession("u1")
      await new Promise((r) => setTimeout(r, 50))
      other.heard.length = 0
      setLiveSession(undefined) // a refetch on focus, a token refresh
      setLiveSession("u1")
      await new Promise((r) => setTimeout(r, 50))
      expect(FakeSocket.all).toHaveLength(1)
      expect(other.heard).toEqual([])
    } finally {
      other.channel.close()
      conn.close()
    }
  })

  it("a tab's first known session is told to the others (a login that loaded the page), without reconnecting it", async () => {
    vi.useRealTimers()
    const { open, setLiveSession } = await fresh()
    const conn = open()
    latest().accept()
    const other = otherTabs()
    try {
      setLiveSession("erin")
      expect(FakeSocket.all).toHaveLength(1)
      await vi.waitFor(() => expect(other.heard).toEqual([{ session: "erin" }]))
    } finally {
      other.channel.close()
      conn.close()
    }
  })

  it("a session change in another tab reconnects this tab's sockets; this tab's own change is told to the others", async () => {
    vi.useRealTimers()
    const { open, setLiveSession } = await fresh()
    const conn = open()
    latest().accept()
    const other = otherTabs()
    try {
      other.channel.postMessage({ session: "carol" })
      await vi.waitFor(() => expect(FakeSocket.all).toHaveLength(2))
      latest().accept()
      setLiveSession("dave")
      expect(FakeSocket.all).toHaveLength(3)
      await vi.waitFor(() => expect(other.heard).toEqual([{ session: "dave" }]))
    } finally {
      other.channel.close()
      conn.close()
    }
  })

  it("a tab told of another tab's session ignores the same message again; its own report of it reconnects it once more, which the other tab ignores", async () => {
    vi.useRealTimers()
    const a = await fresh()
    const b = await fresh()
    const connA = a.open({ url: "ws://a/ws" })
    const connB = b.open({ url: "ws://b/ws" })
    const sockets = (url: string) => FakeSocket.all.filter((s) => s.url === url).length
    for (const s of FakeSocket.all) s.accept()
    try {
      a.setLiveSession("alice")
      b.setLiveSession("alice")
      await new Promise((r) => setTimeout(r, 50))
      expect([sockets("ws://a/ws"), sockets("ws://b/ws")]).toEqual([1, 1]) // first values, the same: nothing
      a.setLiveSession("bob") // a login in tab A
      expect(sockets("ws://a/ws")).toBe(2)
      await vi.waitFor(() => expect(sockets("ws://b/ws")).toBe(2)) // B is told
      b.setLiveSession("bob") // B's own auth state catches up: its own report is authoritative
      expect(sockets("ws://b/ws")).toBe(3)
      await new Promise((r) => setTimeout(r, 100))
      expect(sockets("ws://a/ws")).toBe(2) // A had seen "bob": B's repeat costs it nothing
    } finally {
      connA.close()
      connB.close()
    }
  })

  it("a tab reporting its old session again after another tab changed the cookies reconnects (a silent re-login)", async () => {
    vi.useRealTimers()
    const { open, setLiveSession } = await fresh()
    const conn = open()
    latest().accept()
    const other = otherTabs()
    try {
      setLiveSession("u1")
      other.channel.postMessage({ session: null }) // another tab logged out: the cookies are gone
      await vi.waitFor(() => expect(FakeSocket.all).toHaveLength(2))
      latest().accept()
      setLiveSession(undefined) // this tab's auth state reloads…
      setLiveSession("u1") // …and settles on u1 again: a login the other tab's logout did not undo here
      expect(FakeSocket.all).toHaveLength(3)
      await vi.waitFor(() => expect(other.heard).toContainEqual({ session: "u1" }))
    } finally {
      other.channel.close()
      conn.close()
    }
  })

  it("a tab's own logout reconnects it even after another tab's stale report named the same session", async () => {
    vi.useRealTimers()
    const { open, setLiveSession } = await fresh()
    const conn = open()
    latest().accept()
    const other = otherTabs()
    try {
      setLiveSession("u2")
      other.channel.postMessage({ session: null }) // another tab, its auth state late
      await vi.waitFor(() => expect(FakeSocket.all).toHaveLength(2))
      latest().accept()
      setLiveSession(null) // this tab's own logout
      expect(FakeSocket.all).toHaveLength(3)
    } finally {
      other.channel.close()
      conn.close()
    }
  })
})
