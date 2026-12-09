// Sync with no policy is refused (an owner's decision: an app opens it by saying so), which is said once; and the models a client names.
import { afterEach, describe, expect, it, vi } from "vitest"
import { defineModel } from "@/runtime/models"
import { evaluateSyncPolicy } from "@/server/sync"
import { syncSubscribe, type SyncSocketState } from "@/server/syncMessages"

afterEach(() => void vi.restoreAllMocks())

describe("sync with no policy", () => {
  it("is refused, and said once", async () => {
    defineModel("syncopen_model", undefined, { sync: true })
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    for (const op of ["pull", "push", "watch"] as const) expect(await evaluateSyncPolicy(undefined, op, "syncopen_model", {})).toEqual({ allow: false })
    expect(warn.mock.calls.filter(([m]) => /no syncPolicy: sync is refused/.test(String(m)))).toHaveLength(1)
  })
})

describe("the models a sync-subscribe names", () => {
  it("only those the app has: the rest cost nothing each", async () => {
    defineModel("syncopen_known", undefined, { sync: true })
    vi.spyOn(console, "warn").mockImplementation(() => {})
    const hub = { subscribe: vi.fn(async () => async () => {}) } as any
    const own: SyncSocketState = {}
    const policy = vi.fn(async () => ({ allow: false }))
    const all = vi.spyOn(Promise, "all")
    await syncSubscribe({ own, current: () => own, models: ["syncopen_known", ...Array.from({ length: 50_000 }, (_, i) => `made_up_${i}`)], headers: {}, policy, hub, notify: () => {}, label: "t" })
    expect(policy).toHaveBeenCalledTimes(1)
    const opened = all.mock.calls.map(([list]) => [...(list as any[])].length)
    expect(Math.max(...opened)).toBe(1)
  })
})
