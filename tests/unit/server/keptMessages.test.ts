// A client's message in memory can be twenty times its length: only its text is kept, to run a query again or wait.
import { beforeEach, describe, expect, it, vi } from "vitest"
import DB from "@/db"
import { defineModel } from "@/runtime/models"
import handlers, { query, v } from "@/server/handlers"
import { createLiveQueries } from "@/server/liveQuery"
import { handleMessage, type MessageTransport } from "@/server/messages"
import * as sync from "@/server/sync"
import { keptInMemory } from "../../helpers/keptInMemory"

const MARK = "kept-mark"
let seen: string[]
let backedUp: boolean

function socket(extra: Partial<MessageTransport> = {}) {
  const sent: any[] = []
  let change = () => {}
  const live = createLiveQueries({
    debounceMs: 0,
    formatError: (e: any) => e.message,
    resolveActive: async () => ({ model: () => ({}) }),
    watchSpec: (model) => ({ key: model, model }),
    openWatch: async (_spec, onEvent) => ((change = onEvent), { close: async () => {} }),
  })
  const send = (payload: any) => void sent.push(payload)
  live.open("s", { headers: {}, isOpen: () => true, send, isBackedUp: () => backedUp })
  const own = {}
  const t: MessageTransport = {
    id: "s", headers: {}, send, live, syncState: () => own, syncPolicy: undefined, syncHub: {} as any,
    formatError: (e: any) => e.message, label: "test", ...extra,
  }
  return { sent, change: () => change(), ask: (msg: object) => handleMessage(JSON.stringify(msg), t) }
}

beforeEach(() => {
  handlers.queries.clear()
  seen = []
  backedUp = false
  query("kept.list", {
    args: v.object({ list: v.any() }),
    handler: async ({ list }, ctx) => {
      ctx.watch("rows")
      seen.push(JSON.stringify(list))
      list.push("the handler's own")
      return 1
    },
  })
  query("kept.page", {
    args: v.object({ list: v.any(), paginationOpts: v.any() }),
    handler: async ({ list, paginationOpts }, ctx) => {
      ctx.watch("rows")
      seen.push(JSON.stringify([list, paginationOpts]))
      const from = Number(paginationOpts.next ?? 0)
      return { results: [from], hasNext: from < 5, next: String(from + 1), hasPrevious: false }
    },
  })
})

describe("a live query keeps its message as text", () => {
  it("between runs, each of which gets what the client sent", async () => {
    const { ask, change, sent } = socket()
    const memory = await keptInMemory(MARK, async () => {
      await ask({ type: "query", name: "kept.list", args: { list: [MARK] }, junk: [{}] })
      await vi.waitFor(() => expect(sent).toHaveLength(1))
      change()
      await vi.waitFor(() => expect(sent).toHaveLength(2))
    })
    expect(memory).toEqual({ made: expect.any(Number), kept: 0 })
    expect(memory.made).toBeGreaterThan(1)
    expect(seen).toEqual([`["${MARK}"]`, `["${MARK}"]`])
  })

  it("while it waits", async () => {
    backedUp = true
    const { ask, sent } = socket()
    const asks = [
      { type: "query", sid: 1, name: "kept.list", args: { list: [MARK] } },
      { type: "paginated-query", sid: 2, name: "kept.page", args: { list: [MARK] } },
      { type: "query", sid: 3, name: [MARK] },
    ]
    expect((await keptInMemory(MARK, async () => void (await Promise.all(asks.map(ask))))).kept).toBe(0)
    expect(sent).toEqual([])
    backedUp = false
    await vi.waitFor(() => expect(Object.fromEntries(sent.map((f) => [f.sid, f.success]))).toEqual({ 1: true, 2: true, 3: false }))
    expect(seen).toEqual([`["${MARK}"]`, `[["${MARK}"],{}]`])
  })

  it("a list's pages, loads and re-runs get its arguments and page options", async () => {
    const { ask, change, sent } = socket()
    const paginationOpts = { limit: 1, sort: ["a"] }
    const memory = await keptInMemory(MARK, async () => {
      await ask({ type: "paginated-query", name: "kept.page", args: { list: [MARK], paginationOpts } })
      await vi.waitFor(() => expect(sent).toHaveLength(1))
      await ask({ type: "paginated-query-load-next" })
      await vi.waitFor(() => expect(sent).toHaveLength(2))
      change()
      await vi.waitFor(() => expect(sent).toHaveLength(3))
    })
    expect(memory.kept).toBe(0)
    expect(seen.map((s) => JSON.parse(s))).toEqual([
      [[MARK], { limit: 1, sort: ["a"] }],
      [[MARK], { sort: ["a"], limit: 1, next: "1" }],
      [[MARK], { sort: ["a"], limit: 2 }],
      [[MARK], { sort: ["a"], limit: 1, next: "1" }],
    ])
  })
})

describe("a sync request keeps its message as text", () => {
  it.each([
    ["sync-push", "pushChanges", { rows: [{ _id: MARK }] }],
    ["sync-pull", "pullChanges", { checkpoint: 5, batchSize: 7, junk: [MARK] }],
    ["sync-push", "pushChanges", { rows: [], model: [MARK] }],
    ["sync-subscribe", undefined, { models: ["kept_synced", [MARK]] }],
  ] as const)("%s, until its policy has answered", async (type, call, body) => {
    defineModel("kept_synced", undefined, { sync: true })
    vi.spyOn(DB, "connect").mockResolvedValue(DB as any)
    const run = call && vi.spyOn(sync, call).mockResolvedValue({ documents: [], checkpoint: 0, conflicts: [] } as any)
    let answer!: (decision: any) => void
    const { ask, sent } = socket({ syncPolicy: () => new Promise((res) => (answer = res)) })
    expect((await keptInMemory(MARK, () => void ask({ type, model: "kept_synced", ...body }))).kept).toBe(0)
    answer({ allow: !!call })
    if (!run) return
    await vi.waitFor(() => expect(sent).toHaveLength(1))
    const { junk: _junk, model, ...used } = { model: "kept_synced", ...(body as any) }
    if (typeof model === "string") expect(run.mock.calls[0]?.[0]).toMatchObject({ model, ...used })
    vi.restoreAllMocks()
  })
})
