// What a push may read and write, beyond what its client says.
import http from "http"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import type { AddressInfo } from "net"
import { getTestMongoUri } from "../helpers/mongo"
import { createWsClient } from "../helpers/wsClient"
import DB from "@/db"
import { defineModel } from "@/runtime/models"
import { attachMogobaseWebSocket } from "@/server/attachWs"
import { v } from "@/server/handlers"
import app, { setHonoSyncPolicy } from "@/server/hono"
import { pullChanges, pushChanges, type SyncPolicy } from "@/server/sync"

const LISTED = "pushrules_listed" // with clientFields
const WHOLE = "pushrules_whole" // without
const col = (model: string) => DB.model(model)
const push = (model: string, doc: any, rest: any = {}) =>
  pushChanges({ model, rows: [{ newDocumentState: doc, assumedMasterState: rest.assumed }], ...rest } as any)

/** The guide's policy: my rows only, and an edit of somebody else's is refused. */
const mine: SyncPolicy = ({ headers }) => ({
  allow: true,
  filter: { userId: headers.user },
  transform: (doc, existing) => {
    if (existing && existing.userId !== headers.user) throw new Error("not yours")
    return { ...doc, userId: headers.user }
  },
})

beforeAll(async () => {
  process.env.MONGO_URI = getTestMongoUri()
  process.env.MONGO_DB = "mogobase_test_integration"
  await DB.connect()
  defineModel(LISTED, undefined, { sync: true, clientFields: ["title", "userId"] })
  defineModel(WHOLE, undefined, { sync: true })
})
beforeEach(async () => {
  for (const model of [LISTED, WHOLE]) await col(model).deleteMany({})
})
afterEach(() => {
  setHonoSyncPolicy(undefined)
  vi.restoreAllMocks()
})
afterAll(() => DB.disconnect())

describe("a push's conflicts show what a pull would", () => {
  const theirs = { _id: "theirs" as any, title: "private", userId: "bob", risk: "high", createdAt: 1, updatedAt: 5000, deletedAt: null }
  const own = { _id: "own" as any, title: "server", userId: "ann", risk: "low", createdAt: 1, updatedAt: 5000, deletedAt: null }
  const stale = (_id: string) => ({ newDocumentState: { _id, title: "x", updatedAt: 0 } }) // loses: the stored row is newer
  const forged = (_id: string) => ({ newDocumentState: { _id, title: "x", updatedAt: 9e15 } }) // wins, and the transform refuses it

  beforeEach(async () => {
    await col(LISTED).insertMany([theirs, own])
  })

  it.each([
    ["over the WebSocket", async (rows: any[], user: string) => {
      const server = http.createServer()
      const wss = attachMogobaseWebSocket(server, "/ws", { syncPolicy: mine })
      await new Promise<void>((res) => server.listen(0, "127.0.0.1", res))
      const client = createWsClient(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws`, { user })
      await client.open()
      client.send({ type: "sync-push", model: LISTED, rows })
      const answer: any = await client.waitFor((m: any) => m.type === "SyncPushResult")
      client.close()
      await wss.stop()
      server.close()
      return answer.conflicts
    }],
    ["over HTTP", async (rows: any[], user: string) => {
      setHonoSyncPolicy(mine)
      const res = await app.request("/api/sync?action=push", { method: "POST", body: JSON.stringify({ model: LISTED, rows }), headers: { user, "content-type": "application/json" } })
      return (await res.json()).conflicts
    }],
  ])("%s", async (_how, conflictsOf) => {
    expect(await conflictsOf([stale("theirs"), forged("theirs")], "ann")).toEqual([])
    const [mineBack, ...more] = await conflictsOf([stale("own")], "ann")
    expect(more).toEqual([])
    expect(mineBack).toMatchObject({ _id: "own", title: "server", updatedAt: 5000 })
    expect(mineBack).not.toHaveProperty("risk")
    expect(await col(LISTED).findOne({ _id: "theirs" as any })).toMatchObject(theirs)
  })

  it("someone who may push and not pull is shown none", async () => {
    setHonoSyncPolicy(({ op }) => ({ allow: op === "push" }))
    const res = await app.request("/api/sync?action=push", { method: "POST", body: JSON.stringify({ model: LISTED, rows: [stale("own")] }), headers: { "content-type": "application/json" } })
    expect(await res.json()).toEqual({ conflicts: [], stored: [] })
  })

  it("a pull policy that throws fails the push, rather than answer as if there were no conflict", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {})
    setHonoSyncPolicy(({ op }) => {
      if (op === "pull") throw new Error("session store down")
      return { allow: true }
    })
    const res = await app.request("/api/sync?action=push", { method: "POST", body: JSON.stringify({ model: LISTED, rows: [stale("own")] }), headers: { "content-type": "application/json" } })
    expect(res.status).toBe(400)
    expect(await res.text()).not.toMatch(/session store/)
  })

  it("stores nothing that PowerSync's service throws on, in a model that native apps read", async () => {
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {})
    const nested = (levels: number): any => (levels ? [nested(levels - 1)] : "end")
    defineModel("push_streamed", v.object({ _id: v.string(), any: v.any() }), { sync: true, streamWhere: "everyone" })
    defineModel("push_unstreamed", v.object({ _id: v.string(), any: v.any() }), { sync: true })
    const stored = async (model: string, levels: number) => {
      const _id = `${model}-${levels}`
      await push(model, { _id, any: nested(levels), updatedAt: Date.now() })
      return !!(await DB.db.collection<any>(model).findOne({ _id }))
    }
    expect([await stored("push_streamed", 20), await stored("push_streamed", 21), await stored("push_unstreamed", 21)]).toEqual([true, false, true])
    await stored("push_streamed", 22)
    // A delete is stored all the same, without the value.
    const rows = DB.db.collection<any>("push_streamed")
    await rows.insertOne({ _id: "deep", any: nested(25), updatedAt: 1, deletedAt: null })
    for (const _id of ["deep", "never-stored"]) {
      expect(await push("push_streamed", { _id, any: nested(21), _deleted: true, updatedAt: Date.now() })).toMatchObject({ conflicts: [], stored: [{ _id }] })
      expect((await rows.findOne({ _id })).deletedAt).toBeTypeOf("number")
    }
    expect((await rows.findOne({ _id: "deep" })).any).toEqual(nested(25))
    expect(await rows.findOne({ _id: "never-stored" })).not.toHaveProperty("any")
    expect(warned.mock.calls.flat()).toEqual([expect.stringMatching(/push_streamed.*20 levels/)]) // once, however many a client sends
  })

  it("a caller of pushChanges with no filter gets the client's fields alone", async () => {
    const { conflicts } = await pushChanges({ model: LISTED, rows: [stale("own")] as any })
    expect(Object.keys(conflicts[0]).sort()).toEqual(["_deleted", "_id", "createdAt", "deletedAt", "title", "updatedAt", "userId"])
  })
})

it("a row deleted by a mark that is no time is still deleted", async () => {
  await col(WHOLE).insertOne({ _id: "gone" as any, createdAt: 1, updatedAt: 2, deletedAt: true } as any)
  expect((await pullChanges({ model: WHOLE, checkpoint: null })).documents).toMatchObject([{ _id: "gone", _deleted: true }])
})

it("a model that is no name is refused, and the policy not asked", async () => {
  const policy = vi.fn(() => ({ allow: true }))
  setHonoSyncPolicy(policy)
  for (const action of ["pull", "push"]) {
    const res = await app.request(`/api/sync?action=${action}`, { method: "POST", body: JSON.stringify({ model: [WHOLE], rows: [] }), headers: { "content-type": "application/json" } })
    expect(res.status).toBe(403)
  }
  expect(policy).not.toHaveBeenCalled()
  await expect(pullChanges({ model: [WHOLE] as any, checkpoint: null })).rejects.toThrow("A model's name is a string")
})

// Made into text for a date or a number, a nest of lists held the process up. Unlike a time, that it was read shows it.
describe("a list of lists is no time and no number", () => {
  it.each(["updatedAt", "createdAt"])("as the %s of a push", async (stamp) => {
    await col(WHOLE).insertOne({ _id: "r" as any, title: "server", createdAt: 1, updatedAt: 5000, deletedAt: null })
    const later = { _id: "r", title: "x", [stamp]: [["2999-01-01"]] }
    for (const args of [[later], [{ _id: "r", title: "x" }, { assumed: later }]] as const) expect((await push(WHOLE, ...args)).conflicts).toHaveLength(1)
    expect((await push(WHOLE, { ...later, [stamp]: "2999-01-01" })).conflicts).toHaveLength(0)
  })

  it("as the batchSize of a pull", async () => {
    await col(WHOLE).insertMany([1, 2, 3].map((n) => ({ _id: `r${n}` as any, createdAt: 1, updatedAt: n, deletedAt: null })))
    const pulled = async (batchSize: any) => (await pullChanges({ model: WHOLE, checkpoint: null, batchSize })).documents.length
    expect([await pulled([["1"]]), await pulled("1"), await pulled(1)]).toEqual([3, 1, 1])
  })
})

describe("a row that changes while a push is checked", () => {
  it("an owner given meanwhile is not overwritten: the push is a conflict", async () => {
    await col(LISTED).insertOne({ _id: "r" as any, title: "a", userId: "ann", createdAt: 1, updatedAt: 1000, deletedAt: null })
    const { conflicts } = await push(LISTED, { _id: "r", title: "ann's", updatedAt: 2000 }, {
      transform: async (doc: any) => {
        await col(LISTED).updateOne({ _id: "r" as any }, { $set: { userId: "bob", title: "bob's", updatedAt: 1500 } })
        return { ...doc, userId: "ann" }
      },
    })
    expect(await col(LISTED).findOne({ _id: "r" as any })).toMatchObject({ userId: "bob", title: "bob's" })
    expect(conflicts).toMatchObject([{ _id: "r", title: "bob's" }])
  })

  it.each([
    ["a number", 1000],
    ["a Date", new Date(1000)],
    ["missing", undefined],
    ["null", null],
  ])("updatedAt %s: an edit of a row nobody else touched is written", async (_what, updatedAt) => {
    await col(LISTED).insertOne({ _id: "r" as any, title: "a", ...(updatedAt === undefined ? {} : { updatedAt }) } as any)
    const { conflicts } = await push(LISTED, { _id: "r", title: "b", updatedAt: 2000 })
    expect(conflicts).toEqual([])
    expect(await col(LISTED).findOne({ _id: "r" as any })).toMatchObject({ title: "b" })
  })

  it("two first pushes of one _id: the second is a conflict, and the rest of its batch is written", async () => {
    const { conflicts } = await pushChanges({
      model: LISTED,
      rows: [{ newDocumentState: { _id: "new", title: "second" } }, { newDocumentState: { _id: "next", title: "next" } }] as any,
      transform: async (doc) => {
        if (doc._id === "new") await col(LISTED).insertOne({ _id: "new" as any, title: "first", updatedAt: Date.now() })
        return doc
      },
    })
    expect(conflicts).toMatchObject([{ _id: "new", title: "first" }])
    expect(await col(LISTED).findOne({ _id: "next" as any })).toMatchObject({ title: "next" })
  })
})

describe("what the transform sees is what is stored", () => {
  it('a key that is a path ("billing.plan") is no field: neither seen nor stored', async () => {
    await col(WHOLE).insertOne({ _id: "r" as any, billing: { plan: "free" }, tags: ["a"], n: 1, updatedAt: 1000 })
    const row = JSON.parse('{"_id":"r","updatedAt":2000,"n":2,"billing.plan":"paid","_id.x":1,"tags.0":"x","__proto__":{"a":1},"__proto__.a":1,"a..b":1,".a":1,"a.":1,"$x.y":1}')
    const seen: any[] = []
    await push(WHOLE, row, { transform: (doc: any) => (seen.push({ ...doc }), doc) })
    expect(seen).toEqual([{ _id: "r", n: 2, updatedAt: 2000, createdAt: expect.any(Number), deletedAt: null, _deleted: false }])
    const { updatedAt: _u, createdAt: _c, ...stored } = (await col(WHOLE).findOne({ _id: "r" as any })) as any
    expect(stored).toEqual({ _id: "r", billing: { plan: "free" }, tags: ["a"], n: 2, deletedAt: null })
    expect(({} as any).a).toBeUndefined()
  })

  it("when a stored row was made, not the client's word for it; the client's clock is seen, and never stored", async () => {
    await col(WHOLE).insertOne({ _id: "r" as any, createdAt: 1000, updatedAt: 1000 })
    const [started, ahead] = [Date.now(), Date.now() + 9e9]
    const seen: any[] = []
    const transform = (doc: any) => (seen.push([doc.createdAt, doc.updatedAt]), doc)
    await push(WHOLE, { _id: "r", createdAt: ahead, updatedAt: ahead }, { transform })
    await push(WHOLE, { _id: "fresh", createdAt: 5, updatedAt: 6 }, { transform })
    expect(seen).toEqual([[1000, ahead], [5, 6]])
    for (const _id of ["r", "fresh"]) expect((await col(WHOLE).findOne({ _id: _id as any }))!.updatedAt).toBeLessThan(started + 60_000)
    expect((await col(WHOLE).findOne({ _id: "fresh" as any }))!.createdAt).toBeGreaterThanOrEqual(started)
  })

  it("however many or long the paths, they cost nothing", async () => {
    const row: any = { _id: "r", updatedAt: 2000, ["a.".repeat(100_000) + "a"]: 1 }
    for (let i = 0; i < 20_000; i++) row[`b.k${i}`] = 1
    const start = performance.now()
    await push(WHOLE, row)
    expect(performance.now() - start).toBeLessThan(1000)
  })

  it("the transform's own paths are the app's, and stored", async () => {
    await col(WHOLE).insertOne({ _id: "r" as any, stats: { edits: 1, by: "ann" }, updatedAt: 1000 })
    await push(WHOLE, { _id: "r", updatedAt: 2000 }, { transform: (doc: any) => ({ ...doc, "stats.edits": 2 }) })
    expect(await col(WHOLE).findOne({ _id: "r" as any })).toMatchObject({ stats: { edits: 2, by: "ann" } })
  })

  it.each([
    ["deletedAt: 0", { deletedAt: 0 }],
    ["_deleted alone", { _deleted: true }],
    ["deletedAt alone", { deletedAt: 5 }],
    ["both, at odds", { _deleted: true, deletedAt: null }],
    ["at odds the other way", { _deleted: false, deletedAt: 5 }],
  ])("a deletion, however the client marks it: %s", async (_how, mark) => {
    await col(LISTED).insertOne({ _id: "r" as any, title: "a", updatedAt: 1000, deletedAt: null })
    for (const check of [(d: any) => d.deletedAt, (d: any) => d._deleted]) {
      const keep = (doc: any) => {
        if (check(doc)) throw new Error("no deleting")
        return doc
      }
      const { conflicts } = await push(LISTED, { _id: "r", updatedAt: 2000, ...mark }, { transform: keep })
      expect(conflicts).toHaveLength(1)
      expect(await col(LISTED).findOne({ _id: "r" as any })).toMatchObject({ deletedAt: null })
    }
    await push(LISTED, { _id: "r", updatedAt: 2000, ...mark }, { transform: (doc: any) => doc })
    expect((await col(LISTED).findOne({ _id: "r" as any }))!.deletedAt).toBeTypeOf("number")
  })

  it("a live row reads as one", async () => {
    const seen: any[] = []
    await push(LISTED, { _id: "n", title: "a" }, { transform: (doc: any) => (seen.push({ ...doc }), doc) })
    expect(seen[0]).toMatchObject({ _id: "n", title: "a", deletedAt: null, _deleted: false })
  })
})
