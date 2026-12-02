// A session change reconnects the sync socket on purpose: neither engine reports "error" for it, even with a
// sync cycle in flight, whose requests go down with the old socket.
import "fake-indexeddb/auto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { setLiveSession } from "@/runtime/liveSession"
import { FakeSocket, latestSocket } from "../../helpers/fakeWebSocket"

const wsUrl = "ws://test/ws"

beforeEach(() => {
  FakeSocket.all = []
  vi.stubGlobal("WebSocket", FakeSocket)
  vi.stubGlobal("BroadcastChannel", undefined) // Node's crosses the test threads: no other file's sessions here
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("sync engines: a session change is not a failure", () => {
  it("WatermelonDB: a login during a pull leaves the status clear of \"error\"", async () => {
    setLiveSession("wm-a")
    const { default: clientDB } = await import("@/client/db/watermelon")
    await clientDB.connect(`session_wm_${Date.now()}`)
    await clientDB.defineModel("session_wm_rows")
    const handle = await clientDB.startSync({ wsUrl })
    const statuses: string[] = []
    handle.onStatusChange((s) => statuses.push(s))
    try {
      latestSocket().accept()
      await vi.waitFor(() => expect(latestSocket().sent.some((m) => m.type === "sync-pull")).toBe(true))
      setLiveSession("wm-b") // the pull waiting on the old socket is dropped
      await new Promise((r) => setTimeout(r, 100))
      expect(FakeSocket.all).toHaveLength(2)
      expect(statuses).not.toContain("error")
      expect(statuses.at(-1)).toBe("idle") // not a pull that looks under way while the new socket connects
    } finally {
      await clientDB.destroy?.()
    }
  })

  it("RxDB: a local write pushed while the session reconnect connects leaves the status clear of \"error\"", async () => {
    setLiveSession("rx-a")
    const { default: clientDB } = await import("@/client/db/rxdb")
    await clientDB.connect(`session_rx_${Date.now()}`)
    await clientDB.defineModel("session_rx_rows")
    const handle = await clientDB.startSync({ wsUrl })
    const statuses: string[] = []
    handle.onStatusChange((s) => statuses.push(s))
    try {
      latestSocket().accept()
      await vi.waitFor(() => expect(latestSocket().sent.some((m) => m.type === "sync-pull")).toBe(true))
      setLiveSession("rx-b") // the new socket stays connecting
      expect(statuses.at(-1)).toBe("idle") // the pull it cut short is not left looking under way
      await clientDB.model("session_rx_rows").insertOne({ text: "local" })
      await vi.waitFor(() => expect(statuses).toContain("pushing"), { timeout: 3_000 })
      await new Promise((r) => setTimeout(r, 100))
      expect(statuses).not.toContain("error")
      expect(statuses.at(-1)).toBe("idle") // not a push that looks under way while the new socket connects
    } finally {
      await clientDB.stopSync()
      await clientDB.disconnect()
    }
  })
})
