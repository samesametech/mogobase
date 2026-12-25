// The WebSocket protocol's routing, shared by both transports (review round 11).
import { setFlagsFromString } from "v8"
import { runInNewContext } from "vm"
import { describe, expect, it, vi } from "vitest"
import DB from "@/db"
import { defineModel } from "@/runtime/models"
import { handleMessage, type MessageTransport } from "@/server/messages"

function transport() {
  const sent: any[] = []
  const handled: any[] = []
  const t: MessageTransport = {
    id: "s",
    headers: {},
    send: (p) => void sent.push(p),
    live: { handle: (_id: string, msg: any) => (handled.push(msg), true) } as any,
    syncState: () => ({}),
    syncPolicy: undefined,
    syncHub: {} as any,
    formatError: (e: any) => e.message,
    label: "test",
  }
  return { t, sent, handled }
}

describe("handleMessage", () => {
  it("routes live-query messages to the engine", async () => {
    const { t, handled } = transport()
    for (const type of ["query", "paginated-query"]) await handleMessage(JSON.stringify({ type, name: "q" }), t)
    for (const type of ["paginated-query-load-next", "paginated-query-load-previous"]) await handleMessage(JSON.stringify({ type }), t)
    expect(handled.map((m) => m.type)).toEqual(["query", "paginated-query", "paginated-query-load-next", "paginated-query-load-previous"])
  })

  it("answers what is not a live query: bad JSON, no name, a mutation, an unknown type — rid echoed", async () => {
    const { t, sent } = transport()
    await handleMessage("{oops", t)
    await handleMessage("null", t)
    await handleMessage(JSON.stringify({ type: "query", rid: "a" }), t)
    await handleMessage(JSON.stringify({ type: "mutation", name: "m", rid: "b" }), t)
    await handleMessage(JSON.stringify({ type: "qeury", name: "q", rid: "c" }), t)
    expect(sent.map((f) => f.error ?? f.type)).toEqual([
      "Invalid JSON",
      "Invalid message",
      "Name is required",
      expect.stringMatching(/Mutations are not accepted/),
      "Unknown type: qeury",
    ])
    expect(sent.slice(2).map((f) => f.rid)).toEqual(["a", "b", "c"])
  })
})

// Without its type and model, a client's sync waited for the answer for good.
it("handleMessage answers a message nested too deep as what it is", async () => {
  const { t, sent, handled } = transport()
  const deep = `${"[".repeat(300)}${"]".repeat(300)}`
  for (const type of ["sync-push", "sync-pull"]) await handleMessage(`{"type":"${type}","model":"m","rows":${deep}}`, t)
  await handleMessage(`{"type":"sync-push","model":${deep}}`, t)
  await handleMessage(`{"type":"query","name":"q","sid":1,"rid":2,"args":${deep}}`, t)
  await handleMessage(`{"type":${deep}}`, t)
  const refused = { success: false, error: "Message nested more than 200 levels" }
  expect(sent).toEqual([
    { type: "SyncPushResult", model: "m", conflicts: [], ...refused },
    { type: "SyncPullResult", model: "m", documents: [], checkpoint: null, ...refused },
    { type: "SyncPushResult", model: undefined, conflicts: [], ...refused },
    { type: "QueryResult", sid: 1, rid: 2, ...refused },
    refused,
  ])
  expect(handled).toEqual([])
})

describe("handleMessage: a sync subscription", () => {
  it("keeps nothing of the message that asked for it, which may be long", async () => {
    defineModel("messages_synced", undefined, { sync: true })
    vi.spyOn(console, "warn").mockImplementation(() => {})
    vi.spyOn(DB, "connect").mockResolvedValue(DB as any)
    vi.spyOn(DB, "db", "get").mockReturnValue({ databaseName: "db" } as any)
    setFlagsFromString("--expose-gc")
    const gc = runInNewContext("gc")
    const { t, sent } = transport()
    const own = {}
    t.syncState = () => own
    t.syncPolicy = () => ({ allow: true })
    let changed!: (type: string) => void
    t.syncHub = { subscribe: async (_db: string, _model: string, _filter: unknown, cb: any) => ((changed = cb), async () => {}) } as any
    const parse = JSON.parse
    let asked!: WeakRef<object>
    JSON.parse = (text) => {
      const value = parse(text)
      asked = new WeakRef(value)
      return value
    }
    try {
      await handleMessage(JSON.stringify({ type: "sync-subscribe", models: ["messages_synced"] }), t)
    } finally {
      JSON.parse = parse
    }
    for (let i = 0; i < 5; i++) {
      await new Promise((res) => setTimeout(res, 5))
      gc()
    }
    expect(asked.deref()).toBeUndefined()
    changed("update")
    expect(sent).toEqual([{ type: "sync-stream", model: "messages_synced" }]) // and it is there
    vi.restoreAllMocks()
  })
})

describe("handleMessage: many subscriptions on one socket (4.0.0)", () => {
  it("routes unsubscribe to the engine (it has no name)", async () => {
    const { t, handled, sent } = transport()
    await handleMessage(JSON.stringify({ type: "unsubscribe", sid: "A" }), t)
    expect(handled.map((m) => m.type)).toEqual(["unsubscribe"])
    expect(sent).toEqual([])
  })

  it("a refusal before the engine echoes the sid as well as the rid", async () => {
    const { t, sent } = transport()
    await handleMessage(JSON.stringify({ type: "query", sid: "A", rid: 1 }), t)
    await handleMessage(JSON.stringify({ type: "qeury", name: "q", sid: 7 }), t)
    expect(sent[0]).toMatchObject({ error: "Name is required", sid: "A", rid: 1 })
    expect(sent[1]).toMatchObject({ sid: 7 })
  })
})

describe("handleMessage: review round F6", () => {
  it("a query with a sid and no name is refused on the frame type its request would get", async () => {
    const { t, sent } = transport()
    await handleMessage(JSON.stringify({ type: "paginated-query", sid: "x", rid: 5 }), t)
    await handleMessage(JSON.stringify({ type: "query", rid: 6 }), t) // no sid: as before 4.0.0
    expect(sent[0]).toMatchObject({ type: "PaginatedQueryResult", success: false, error: "Name is required", sid: "x", rid: 5 })
    expect(sent[1]).toEqual({ success: false, error: "Name is required", rid: 6 })
  })
})

describe("handleMessage: review round F13", () => {
  // The name check ran before the mutation and unknown-type branches: a mutation sent without a
  // name got "Name is required", not the refusal naming the fix (POST /api/handlers), and a
  // mistyped type without a name was told to add a name.
  it("a mutation or an unknown type without a name gets its own answer, not \"Name is required\"", async () => {
    const { t, sent } = transport()
    await handleMessage(JSON.stringify({ type: "mutation", args: {}, rid: 1 }), t)
    await handleMessage(JSON.stringify({ type: "qeury", rid: 2 }), t)
    expect(sent[0]).toMatchObject({ type: "MutationResult", success: false, error: expect.stringMatching(/Mutations are not accepted/), rid: 1 })
    expect(sent[1]).toMatchObject({ error: "Unknown type: qeury", rid: 2 })
  })
})

describe("handleMessage: a type that makes no text", () => {
  it("is an unknown one too", async () => {
    const { t, sent } = transport()
    for (const type of ['"x"', "5", "null", '{"toString":1}']) await handleMessage(`{"type":${type}}`, t)
    expect(sent.map((m) => m.error)).toEqual(["x", "5", "null", "[object Object]"].map((text) => `Unknown type: ${text}`))
  })
})

describe("handleMessage: a socket's sync requests", () => {
  // A policy that answers when it is told to, and refuses: no database is reached.
  const syncing = (extra: Partial<MessageTransport> = {}) => {
    const { t, sent } = transport()
    const state = {}
    const asked: (() => void)[] = []
    Object.assign(t, { syncState: () => state, syncPolicy: () => new Promise((r) => asked.push(() => r({ allow: false }))) }, extra)
    const pull = (n: number) => Promise.all(Array.from({ length: n }, (_, i) => handleMessage(JSON.stringify({ type: i % 2 ? "sync-pull" : "sync-push", model: `m${i}` }), t)))
    return { sent, asked, pull }
  }
  const tick = () => new Promise((r) => setTimeout(r, 20))

  it("run four at a time, in order, and all are answered", async () => {
    const { sent, asked, pull } = syncing()
    const all = pull(20)
    await tick()
    expect(asked).toHaveLength(4)
    asked.splice(0, 1)[0]()
    await tick()
    expect(asked).toHaveLength(4)
    while (sent.length < 20) {
      for (const answer of asked.splice(0)) answer()
      await tick()
    }
    await all
    expect(sent.map((f) => f.model)).toEqual(Array.from({ length: 20 }, (_, i) => `m${i}`))
  })

  it("wait while the socket holds too much unsent", async () => {
    let backedUp = true
    const { asked, pull } = syncing({ isBackedUp: () => backedUp })
    void pull(2)
    await tick()
    expect(asked).toHaveLength(0)
    backedUp = false
    await vi.waitFor(() => expect(asked).toHaveLength(2))
  })

  it("are not run for a socket that closed as they waited", async () => {
    let open: object | undefined = {}
    const { asked, pull } = syncing({ syncState: () => open })
    const all = pull(6)
    await tick()
    open = undefined
    for (const answer of asked.splice(0)) answer()
    await all
    expect(asked).toHaveLength(0)
  })

  it("do not wait for good on four that never end", async () => {
    vi.useFakeTimers()
    try {
      const { asked, pull } = syncing()
      void pull(6)
      await vi.advanceTimersByTimeAsync(9_000)
      expect(asked).toHaveLength(4)
      await vi.advanceTimersByTimeAsync(2_000)
      expect(asked).toHaveLength(6)
    } finally {
      vi.useRealTimers()
    }
  })
})
