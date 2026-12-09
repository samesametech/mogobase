import { describe, it, expect, vi } from "vitest"
import { createStreamHub } from "@/server/streamHub"
import { makeFakeStreamFactory } from "../../helpers/fakeChangeStream"

// Slots are keyed by (database, model). These cases all live in one database; the
// two-database case is pinned at the bottom.
const DB1 = "db_one"
const DB2 = "db_two"

function setup() {
  const { factory, opened } = makeFakeStreamFactory()
  const hub = createStreamHub({ openStream: (_dbName, model) => Promise.resolve(factory(model)) })
  return { hub, factory, opened }
}

describe("streamHub: refcount lifecycle", () => {
  it("opens one stream on first subscribe", async () => {
    const { hub, opened } = setup()
    const cb = vi.fn()
    const unsub = await hub.subscribe(DB1, "orders", undefined, cb)
    expect(opened.orders).toHaveLength(1)
    await unsub()
  })

  it("does not open a second stream for additional subscribers on the same model", async () => {
    const { hub, opened } = setup()
    const u1 = await hub.subscribe(DB1, "orders", undefined, vi.fn())
    const u2 = await hub.subscribe(DB1, "orders", { "fullDocument.userId": "a" }, vi.fn())
    expect(opened.orders).toHaveLength(1)
    await u1()
    await u2()
  })

  it("closes the underlying stream after the last unsubscribe", async () => {
    const { hub, opened } = setup()
    const u1 = await hub.subscribe(DB1, "orders", undefined, vi.fn())
    const u2 = await hub.subscribe(DB1, "orders", undefined, vi.fn())
    await u1()
    expect(opened.orders[0].closed).toBe(false)
    await u2()
    expect(opened.orders[0].closed).toBe(true)
  })

  it("re-opens a stream after all subscribers leave then a new one joins", async () => {
    const { hub, opened } = setup()
    const u1 = await hub.subscribe(DB1, "orders", undefined, vi.fn())
    await u1()
    expect(opened.orders[0].closed).toBe(true)
    await hub.subscribe(DB1, "orders", undefined, vi.fn())
    expect(opened.orders).toHaveLength(2)
  })
})

describe("streamHub: fanout + filter evaluation", () => {
  it("notifies all matching subscribers on a change event", async () => {
    const { hub, opened } = setup()
    const a = vi.fn()
    const b = vi.fn()
    const c = vi.fn()
    await hub.subscribe(DB1, "orders", { "fullDocument.userId": "x" }, a)
    await hub.subscribe(DB1, "orders", { "fullDocument.userId": "y" }, b)
    await hub.subscribe(DB1, "orders", undefined, c)
    opened.orders[0].emitChange({ _id: "1", userId: "x" })
    expect(a).toHaveBeenCalledTimes(1)
    expect(b).not.toHaveBeenCalled()
    expect(c).toHaveBeenCalledTimes(1)
  })

  // Walked, one client's list of ids cost every write to the collection, whoever's it was.
  it.each(["$in", "$nin"])("looks a change up in a %s list instead of walking it", async (op) => {
    const { hub, opened } = setup()
    const ids = ["a", "b", "c"]
    Object.defineProperty(ids, "some", { value: () => { throw new Error("walked") } })
    const cb = vi.fn()
    await hub.subscribe(DB1, "orders", { $and: [{ "fullDocument.userId": { [op]: ids } }] }, cb)
    opened.orders[0].emitChange({ _id: "1", userId: op === "$in" ? "b" : "z" })
    expect(cb).toHaveBeenCalledTimes(1)
    opened.orders[0].emitChange({ _id: "2", userId: op === "$in" ? "z" : "b" })
    expect(cb).toHaveBeenCalledTimes(1)
  })

  it("does not notify on a no-match change", async () => {
    const { hub, opened } = setup()
    const cb = vi.fn()
    await hub.subscribe(DB1, "orders", { "fullDocument.userId": "x" }, cb)
    opened.orders[0].emitChange({ _id: "1", userId: "y" })
    expect(cb).not.toHaveBeenCalled()
  })

  it("filters delete events when filter only references fullDocument", async () => {
    // Strict semantics: delete events carry no fullDocument, so a
    // fullDocument.X-only filter doesn't match. Subscribers that want delete
    // notifications must OR with operationType:"delete" (the bare-filter
    // shorthand in attachWs/watchInput does this automatically).
    const { hub, opened } = setup()
    const cb = vi.fn()
    await hub.subscribe(DB1, "orders", { "fullDocument.userId": "x" }, cb)
    opened.orders[0].emitChange({ _id: "1" }, "delete")
    expect(cb).not.toHaveBeenCalled()
  })

  it("notifies on delete when filter explicitly OR's operationType", async () => {
    const { hub, opened } = setup()
    const cb = vi.fn()
    await hub.subscribe(
      DB1,
      "orders",
      { $or: [{ "fullDocument.userId": "x" }, { operationType: "delete" }] },
      cb
    )
    opened.orders[0].emitChange({ _id: "1" }, "delete")
    expect(cb).toHaveBeenCalledTimes(1)
  })

  it("matches on top-level operationType", async () => {
    const { hub, opened } = setup()
    const cb = vi.fn()
    await hub.subscribe(DB1, "orders", { operationType: "insert" }, cb)
    opened.orders[0].emitChange({ _id: "1", userId: "x" }, "insert")
    opened.orders[0].emitChange({ _id: "2", userId: "x" }, "update")
    expect(cb).toHaveBeenCalledTimes(1)
  })
})

describe("streamHub: error handling", () => {
  it("rejects subscribe with unsupported filter operator", async () => {
    const { hub } = setup()
    await expect(
      hub.subscribe(DB1, "orders", { $expr: { $eq: ["$a", "$b"] } } as any, vi.fn())
    ).rejects.toThrow(/unsupported filter/i)
  })

  it("on stream error, retries once after a delay", async () => {
    vi.useFakeTimers()
    const { factory, opened } = makeFakeStreamFactory()
    const hub = createStreamHub({
      openStream: (_dbName, model) => Promise.resolve(factory(model)),
      reconnectDelayMs: 1000,
    })
    const cb = vi.fn()
    await hub.subscribe(DB1, "orders", undefined, cb)
    opened.orders[0].emitError(new Error("boom"))
    await vi.advanceTimersByTimeAsync(1100)
    expect(opened.orders.length).toBe(2)
    vi.useRealTimers()
  })
})

describe("streamHub: one stream per (database, model)", () => {
  it("opens a SEPARATE stream for the same model in another database", async () => {
    // A model-only key is the bug this guards: with a per-request resolver two sockets can
    // be bound to different databases, and sharing a slot would tell the second one about
    // writes it is not watching — while its own database changed in silence.
    const { factory, opened } = makeFakeStreamFactory()
    const seen: string[] = []
    const hub = createStreamHub({
      openStream: (dbName, model) => {
        seen.push(`${dbName}::${model}`)
        return Promise.resolve(factory(`${dbName}::${model}`))
      },
    })
    const u1 = await hub.subscribe(DB1, "orders", undefined, vi.fn())
    const u2 = await hub.subscribe(DB2, "orders", undefined, vi.fn())
    expect(seen).toEqual(["db_one::orders", "db_two::orders"])
    expect(hub.size()).toBe(2)
    await u1()
    await u2()
    expect(opened).toBeTruthy()
  })

  it("still shares ONE stream for the same model in the same database", async () => {
    const { factory } = makeFakeStreamFactory()
    let opens = 0
    const hub = createStreamHub({
      openStream: (dbName, model) => {
        opens++
        return Promise.resolve(factory(`${dbName}::${model}`))
      },
    })
    const u1 = await hub.subscribe(DB1, "orders", undefined, vi.fn())
    const u2 = await hub.subscribe(DB1, "orders", { "fullDocument.userId": "a" }, vi.fn())
    expect(opens).toBe(1)
    expect(hub.size()).toBe(1)
    await u1()
    await u2()
  })

  it("closing one database's slot leaves the other's open", async () => {
    const { factory } = makeFakeStreamFactory()
    const hub = createStreamHub({ openStream: (dbName, model) => Promise.resolve(factory(`${dbName}::${model}`)) })
    const u1 = await hub.subscribe(DB1, "orders", undefined, vi.fn())
    const u2 = await hub.subscribe(DB2, "orders", undefined, vi.fn())
    await u1()
    expect(hub.size()).toBe(1)
    await u2()
    expect(hub.size()).toBe(0)
  })
})

describe("streamHub: one open per slot", () => {
  it("concurrent subscribes on a cold slot open exactly ONE stream, closed by the last unsubscribe", async () => {
    // Without the shared in-flight open, each caller opened its own stream and the last
    // assignment won: the rest stayed open forever, listeners attached, unreachable by unsubscribe.
    const { hub, opened } = setup()
    const unsubs = await Promise.all([1, 2, 3].map(() => hub.subscribe(DB1, "orders", undefined, vi.fn())))
    expect(opened.orders).toHaveLength(1)
    for (const u of unsubs) await u()
    expect(opened.orders[0].closed).toBe(true)
  })

  it("closes a stream that lands after its last subscriber left", async () => {
    const { factory, opened } = makeFakeStreamFactory()
    let release: (() => void) | undefined
    let opens = 0
    const hub = createStreamHub({
      reconnectDelayMs: 0,
      openStream: (_dbName, model) =>
        opens++ === 0
          ? Promise.resolve(factory(model))
          : new Promise((res) => (release = () => res(factory(model)))),
    })
    const unsub = await hub.subscribe(DB1, "orders", undefined, vi.fn())
    opened.orders[0].emitError(new Error("boom")) // reconnect starts a second, slow open
    await vi.waitFor(() => expect(release).toBeDefined())
    await unsub()
    release!()
    await vi.waitFor(() => expect(opened.orders[1]?.closed).toBe(true))
  })
})

describe("streamHub: ignoreFields", () => {
  it("skips, for that subscriber only, an update that changed only ignored fields", async () => {
    const { hub, opened } = setup()
    const ignoring = vi.fn()
    const plain = vi.fn()
    await hub.subscribe(DB1, "orders", { "fullDocument.org": "a" }, ignoring, { ignoreFields: ["reconciledAt", "updatedAt"] })
    await hub.subscribe(DB1, "orders", { "fullDocument.org": "a" }, plain)
    const stamp = {
      operationType: "update",
      fullDocument: { _id: 1, org: "a" },
      documentKey: { _id: 1 },
      updateDescription: { updatedFields: { reconciledAt: 5, updatedAt: 5 }, removedFields: [] },
    }
    opened.orders[0].emit("change", stamp)
    expect(ignoring).not.toHaveBeenCalled()
    expect(plain).toHaveBeenCalledTimes(1)

    opened.orders[0].emit("change", { ...stamp, updateDescription: { updatedFields: { status: "paid" }, removedFields: [] } })
    expect(ignoring).toHaveBeenCalledTimes(1)
    expect(plain).toHaveBeenCalledTimes(2)
  })
})

describe("streamHub: ignoreFields cost (review round 10)", () => {
  it("an update's changed paths are worked out once per change, not once per subscriber", async () => {
    const { hub, opened } = setup()
    for (let i = 0; i < 5; i++) await hub.subscribe(DB1, "orders", undefined, vi.fn(), { ignoreFields: ["reconciledAt"] })
    let reads = 0
    const change: any = { operationType: "update", fullDocument: { _id: 1 }, documentKey: { _id: 1 } }
    Object.defineProperty(change, "updateDescription", {
      get: () => (reads++, { updatedFields: { reconciledAt: 1 }, removedFields: [] }),
    })
    opened.orders[0].emit("change", change)
    expect(reads).toBe(1)
  })
})

describe("streamHub: review round 14", () => {
  // matches() ran outside the try in the change listener: a filter that threw (a regex MongoDB
  // accepts and JavaScript does not) skipped every later subscriber and threw back into the
  // driver's emit — every live query and sync stream on the collection stopped updating.
  it("a subscriber whose filter throws does not keep the others from hearing a change", async () => {
    const { hub, opened } = setup()
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const before = vi.fn()
    const after = vi.fn()
    await hub.subscribe(DB1, "orders", undefined, before)
    // A filter whose evaluation throws (what a regex only MongoDB compiles did before round 14).
    const throwing = { "fullDocument.x": { get $eq(): never { throw new SyntaxError("Invalid regular expression") } } }
    await hub.subscribe(DB1, "orders", throwing as any, vi.fn())
    await hub.subscribe(DB1, "orders", undefined, after)
    expect(() => opened.orders[0].emitChange({ _id: "1" })).not.toThrow()
    expect(before).toHaveBeenCalledTimes(1)
    expect(after).toHaveBeenCalledTimes(1)
    warn.mockRestore()
  })

  it("a $regex only MongoDB can run is refused at subscribe, so it never reaches the listener", async () => {
    const { hub } = setup()
    await expect(hub.subscribe(DB1, "orders", { "fullDocument.name": { $regex: "a b", $options: "x" } }, vi.fn())).rejects.toThrow(/unsupported/)
  })
})

describe("streamHub: review round 19", () => {
  it("refuses a filter it cannot run with that reason, even one holding a BigInt", async () => {
    const { hub } = setup()
    await expect(hub.subscribe(DB1, "orders", { "fullDocument.n": { $mod: [5n, 0] } } as any, vi.fn())).rejects.toThrow(/unsupported filter operator/)
  })
})
