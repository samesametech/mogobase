// Both sync engines reconnect within the old fixed 3 s (4.1 retried every 3 s): openClientSocket's longer waits are
// for the hooks' sockets. The engines are started for real; only their socket factory is watched.
import "fake-indexeddb/auto"
import { afterEach, describe, expect, it, vi } from "vitest"

const opened: any[] = []
vi.mock("@/runtime/clientSocket", async (load) => {
  const real: any = await load()
  return { ...real, openClientSocket: (opts: any) => (opened.push(opts), real.openClientSocket(opts)) }
})

afterEach(() => {
  opened.length = 0
  vi.unstubAllGlobals()
})

describe("sync engines: reconnect waits", () => {
  it("RxDB and WatermelonDB open their socket with maxWaitMs 3 s", async () => {
    vi.stubGlobal("BroadcastChannel", undefined)
    const rx = (await import("@/client/db/rxdb")).default
    await rx.connect(`cap_rx_${Date.now()}`)
    await rx.defineModel("cap_rx_rows")
    await rx.startSync({ wsUrl: "ws://127.0.0.1:1/ws" })
    const wm = (await import("@/client/db/watermelon")).default
    await wm.connect(`cap_wm_${Date.now()}`)
    await wm.defineModel("cap_wm_rows")
    await wm.startSync({ wsUrl: "ws://127.0.0.1:1/ws" })
    try {
      expect(opened.map((o) => [o.label, o.maxWaitMs])).toEqual([
        ["sync", 3_000],
        ["sync", 3_000],
      ])
    } finally {
      await rx.stopSync()
      await rx.disconnect()
      await wm.destroy?.()
    }
  })
})
