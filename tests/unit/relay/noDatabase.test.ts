// The relay runs in an app that has no database: importing it neither loads the MongoDB driver nor connects.
import http from "http"
import { describe, expect, it, vi } from "vitest"

vi.mock("mongodb", () => {
  throw new Error("mongodb was loaded")
})

describe("mogobase/relay without MongoDB", () => {
  it("imports and attaches", async () => {
    const { attachMogobaseRelay } = await import("@/relay")
    const wss = attachMogobaseRelay(http.createServer(), "/ws", { accept: () => null })
    await wss.stop()
  })

  it("which mogobase/server does not", async () => {
    await expect(import("@/server")).rejects.toThrow()
  })
})
