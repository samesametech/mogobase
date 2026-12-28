// Web sync and what its wire cannot carry by itself: a decimal and a date, which JSON has not, and a write that
// MongoDB shows later than the moment it is stamped with.
import "fake-indexeddb/auto"
import http from "http"
import type { AddressInfo } from "net"
import { Decimal128, type MongoClient } from "mongodb"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanCollections, connectTestMongo, getTestMongoUri } from "../helpers/mongo"
import DB from "@/db"
import { defineModel, getModelZodSchema } from "@/runtime/models"
import { fromJson } from "@/runtime/wire"
import { attachMogobaseWebSocket } from "@/server/attachWs"
import { v } from "@/server/handlers"
import { pullChanges, pushChanges, type SyncPolicy } from "@/server/sync"

const [PRICED, LATE, STREAMED] = ["wire_priced", "wire_late", "wire_streamed"]
const priced = v.object({
  title: v.string().optional(),
  price: v.decimal128().optional(),
  due: v.date().nullable().optional(),
  lines: v.array(v.object({ cost: v.decimal128(), at: v.date().optional() })).optional(),
  note: v.any(),
  byDay: v.record(v.string(), v.date()).optional(),
  span: v.tuple([v.string(), v.date()]).optional(),
  tree: v.lazy(() => v.object({ at: v.date() })).optional(),
  both: v.intersection(v.object({ from: v.date() }), v.object({ to: v.date() })).optional(),
  checked: v.date().transform((d: Date) => d).optional(),
})
let client: MongoClient
const col = (model: string) => DB.model(model)
/** As a socket or the HTTP route carries it. */
const wire = (value: any) => JSON.parse(JSON.stringify(value))

beforeAll(async () => {
  process.env.MONGO_URI = getTestMongoUri()
  process.env.MONGO_DB = "mogobase_test_integration"
  await DB.connect()
  await defineModel(PRICED, priced, { sync: true })
  await defineModel(LATE, undefined, { sync: true })
  await defineModel(STREAMED, v.object({ text: v.string(), hidden: v.string().optional() }), { sync: true, clientFields: ["text"], streamWhere: "everyone" })
  client = (await connectTestMongo("mogobase_test_integration")).client
})
afterAll(() => client.close())
beforeEach(() => cleanCollections(client.db("mogobase_test_integration"), [PRICED, LATE, STREAMED]))

const push = (model: string, doc: any, more: object = {}) => pushChanges({ model, rows: wire([{ assumedMasterState: null, newDocumentState: { updatedAt: Date.now() + 1000, ...doc } }]), ...more })

/** A shipped client engine, syncing `model` with a server of its own. */
async function withClient(name: "rxdb" | "watermelon", model: string, batchSize: number, run: (clientDB: any, pulls: number[]) => Promise<void>, options: { also?: string[]; conflictResolver?: unknown } = {}, policy: SyncPolicy = () => ({ allow: true })) {
  const server = http.createServer()
  const wss = attachMogobaseWebSocket(server, "/ws", { syncPolicy: policy })
  await new Promise<void>((res) => server.listen(0, "127.0.0.1", res))
  const { default: clientDB }: any = name === "rxdb" ? await import("@/client/db/rxdb") : await import("@/client/db/watermelon")
  const pulls: number[] = []
  wss.on("connection", (ws) => ws.on("message", (raw) => String(raw).includes("sync-pull") && pulls.push(Date.now())))
  await clientDB.connect(`wire_${name}_${Date.now()}`)
  try {
    // Both: WatermelonDB takes no model once its database is open, which stays open between tests.
    await clientDB.defineModel(PRICED, priced)
    await clientDB.defineModel(LATE)
    await clientDB.startSync({ ...options, models: [model, ...(options.also ?? [])], batchSize, wsUrl: `ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws` })
    await run(clientDB, pulls)
  } finally {
    await clientDB.stopSync?.()
    await (clientDB.disconnect ? clientDB.disconnect() : clientDB.destroy())
    await wss.stop()
    await new Promise<void>((res) => server.close(() => res()))
  }
}

describe("a decimal and a date", () => {
  const due = new Date("2026-12-24T10:00:00.123Z")
  const stored = { price: Decimal128.fromString("12.50"), due, lines: [{ cost: Decimal128.fromString("0E-8"), at: due }] }

  it("is pulled as text, edited by a client in another field, and stored as it was", async () => {
    await col(PRICED).insertOne({ _id: "a" as any, title: "one", ...stored, updatedAt: 1000, createdAt: 1000, deletedAt: null })
    const [pulled] = wire((await pullChanges({ model: PRICED, checkpoint: null })).documents)
    expect(pulled).toMatchObject({ price: "12.50", due: due.toISOString(), lines: [{ cost: "0.00000000", at: due.toISOString() }] })
    await push(PRICED, { ...pulled, title: "two", updatedAt: Date.now() })
    expect(await col(PRICED).findOne({ _id: "a" as any })).toMatchObject({ title: "two", price: stored.price, due, lines: [{ cost: Decimal128.fromString("0.00000000"), at: due }] })
    expect(await col(PRICED).countDocuments({ price: { $gt: 12 }, due: { $lte: due } })).toBe(1)
  })

  it("costs a pull one look at the schema, not one for each row", async () => {
    const schema: any = getModelZodSchema(PRICED)
    const shape = schema.shape
    let looks = 0
    // Not a spy: zod puts a value of its own in place of the getter it finds.
    Object.defineProperty(schema, "shape", { configurable: true, get: () => (looks++, shape) })
    try {
      await col(PRICED).insertMany(Array.from({ length: 50 }, (_, i) => ({ _id: `r${i}` as any, ...stored, updatedAt: 1000 + i, createdAt: 1000, deletedAt: null })))
      expect((await pullChanges({ model: PRICED, checkpoint: null })).documents).toHaveLength(50)
      expect(looks).toBeGreaterThan(0)
      expect(looks).toBeLessThan(10)
    } finally {
      Object.defineProperty(schema, "shape", { configurable: true, writable: true, value: shape })
    }
  })

  for (const name of ["rxdb", "watermelon"] as const)
    it(`outlives a ${name} client's edit, and one made there is stored as one`, () =>
      withClient(name, PRICED, 200, async (clientDB) => {
        await col(PRICED).insertOne({ _id: "a" as any, title: "one", ...stored, updatedAt: Date.now(), createdAt: 1000, deletedAt: null })
        await vi.waitFor(async () => expect(await clientDB.model(PRICED).findOne({ _id: "a" })).toMatchObject({ price: "12.50", due: due.toISOString() }), { timeout: 8000 })
        await clientDB.model(PRICED).updateOne({ _id: "a" }, { $set: { title: "two" } })
        await clientDB.model(PRICED).insertOne({ _id: "b", price: "3.10", due })
        await vi.waitFor(async () => {
          expect(await col(PRICED).findOne({ _id: "a" as any })).toMatchObject({ title: "two", price: stored.price, due })
          expect(await col(PRICED).findOne({ _id: "b" as any })).toMatchObject({ price: Decimal128.fromString("3.10"), due })
        }, { timeout: 8000 })
        // On the device a date is its text, and a handler's filter with a Date finds it.
        const local = clientDB.model(PRICED)
        await local.insertOne({ _id: "none", due: null })
        await local.insertMany([{ _id: "c", due: new Date(+due + 1000), lines: [{ cost: "1", at: due }] }])
        await local.updateOne({ _id: "b" }, { $set: { due: new Date(+due - 1000) } })
        const found = async (filter: any) => (await local.find(filter).toArray()).map((d: any) => d._id).sort()
        expect(await found({ due })).toEqual(["a"])
        expect(await found({ due: { $gte: due } })).toEqual(["a", "c"])
        expect(await found({ $or: [{ due: { $lt: due } }, { due: { $in: [due] } }] })).toEqual(["a", "b"])
        expect(await found({ due: new Date("") })).toEqual([])
        expect(await found({ due: { $lte: new Date("") } })).toEqual([])
        expect(await found({ due: { $ne: null } })).toEqual(["a", "b", "c"])
        expect(await found({ due: { $ne: new Date("") } })).toEqual(["a", "b", "c", "none"])
        expect(await found({ due: null })).toEqual(["none"])
        expect(await found({ due: { $in: [new Date("")] } })).toEqual([])
        expect((await local.findOne({ _id: "c" })).lines).toEqual([{ cost: "1", at: due.toISOString() }])
        await vi.waitFor(async () => expect(await col(PRICED).findOne({ _id: "b" as any })).toMatchObject({ due: new Date(+due - 1000) }), { timeout: 8000 })
      }), 20_000)

  it("of any kind, anywhere in the row, outlives an edit of another field", async () => {
    const kinds = {
      byDay: { mon: due }, span: ["x", due], tree: { at: due }, both: { from: due, to: due }, checked: due,
      due: new Date(8640000000000000), price: Decimal128.fromString("1E+60"), lines: [{ cost: Decimal128.fromString("NaN") }, { cost: Decimal128.fromString("-Infinity") }],
    }
    await col(PRICED).insertOne({ _id: "a" as any, title: "one", ...kinds, updatedAt: 1000, createdAt: 1000, deletedAt: null })
    const [pulled] = wire((await pullChanges({ model: PRICED, checkpoint: null })).documents)
    await push(PRICED, { ...pulled, title: "two", updatedAt: Date.now() })
    expect(await col(PRICED).findOne({ _id: "a" as any })).toMatchObject({ title: "two", ...kinds })
  })

  it("of a schema that a getter makes anew asks the getter once, however many values there are", async () => {
    let made = 0
    const list = v.array(v.lazy(() => (made++, v.object({ at: v.date() }))))
    expect(fromJson(list, Array.from({ length: 50 }, () => ({ at: due.toJSON() })))[49]).toEqual({ at: due })
    expect(made).toBe(1)
  })

  it("is not NaN or Infinity because a client says so, which would spoil every sum", async () => {
    await push(PRICED, { _id: "a", price: "NaN", lines: [{ cost: "Infinity" }] })
    await push(PRICED, { _id: "a", price: "NaN", lines: [{ cost: "Infinity" }], updatedAt: Date.now() + 9000 })
    expect(await col(PRICED).findOne({ _id: "a" as any })).toMatchObject({ price: "NaN", lines: [{ cost: "Infinity" }] })
  })

  it("is not NaN because another field is, or because the client stored an object that looks like one", async () => {
    await col(PRICED).insertOne({ _id: "a" as any, price: Decimal128.fromString("1.5"), ratio: Decimal128.fromString("NaN"), updatedAt: 1000, createdAt: 1000, deletedAt: null })
    await push(PRICED, { _id: "a", price: "NaN" })
    expect(await col(PRICED).findOne({ _id: "a" as any })).toMatchObject({ price: "NaN" })
    await push(PRICED, { _id: "b", price: { a: { $numberDecimal: "NaN" } } })
    expect(await col(PRICED).findOne({ _id: "b" as any })).toMatchObject({ price: { a: { $numberDecimal: "NaN" } } })
    await push(PRICED, { _id: "b", price: "NaN", updatedAt: Date.now() + 9000 })
    expect(await col(PRICED).findOne({ _id: "b" as any })).toMatchObject({ price: "NaN" })
  })

  it("that is NaN in another spelling of its bytes stays a decimal, and a long run of zeros is no long decimal", async () => {
    const nan = new Decimal128(Uint8Array.from({ length: 16 }, (_, n) => (n === 15 ? 0xfc : n === 0 ? 1 : 0)))
    await col(PRICED).insertOne({ _id: "a" as any, price: nan, updatedAt: 1000, createdAt: 1000, deletedAt: null })
    await push(PRICED, { _id: "a", title: "new", price: "NaN", lines: [{ cost: `-${"0".repeat(300)}1.5` }] })
    expect(await col(PRICED).findOne({ _id: "a" as any })).toMatchObject({ title: "new", price: { _bsontype: "Decimal128" }, lines: [{ cost: Decimal128.fromString("-1.5") }] })
  })

  it("of thousands of digits is not parsed, which held the process up", async () => {
    const long = `${"1".repeat(6990)}.5`
    const began = performance.now()
    await push(PRICED, { _id: "a", price: "2.5", lines: Array.from({ length: 140 }, () => ({ cost: long })) })
    expect(performance.now() - began).toBeLessThan(1500)
    expect(await col(PRICED).findOne({ _id: "a" as any })).toMatchObject({ price: Decimal128.fromString("2.5"), lines: Array.from({ length: 140 }, () => ({ cost: long })) })
  }, 30_000)

  it("that is NaN is looked up in the stored row at once, not by a search of it for each value sent", async () => {
    await col(PRICED).insertOne({ _id: "a" as any, note: "x".repeat(8e6), price: Decimal128.fromString("NaN"), updatedAt: 1000, createdAt: 1000, deletedAt: null })
    const began = performance.now()
    await push(PRICED, { _id: "a", price: "NaN", lines: Array.from({ length: 100_000 }, () => ({ cost: "Infinity" })) })
    expect(performance.now() - began).toBeLessThan(5000)
    expect(await col(PRICED).findOne({ _id: "a" as any }, { projection: { price: 1 } })).toMatchObject({ price: Decimal128.fromString("NaN") })
  }, 60_000)

  it("sent as a number is stored as one, and what is no decimal as it was sent", async () => {
    await push(PRICED, { _id: "a", price: 1e-7, lines: [{ cost: 12.5 }, { cost: { a: 1 } }, { cost: ["1"] }, { cost: true }] })
    expect(await col(PRICED).findOne({ _id: "a" as any })).toMatchObject({
      price: Decimal128.fromString("0.0000001"), lines: [{ cost: Decimal128.fromString("12.5") }, { cost: { a: 1 } }, { cost: ["1"] }, { cost: true }],
    })
  })

  it("that a client pulled before this, as MongoDB's own JSON, is stored as a decimal", async () => {
    await push(PRICED, { _id: "a", price: { $numberDecimal: "1E+3" }, lines: [{ cost: { $numberDecimal: "2.5" } }] })
    expect(await col(PRICED).findOne({ _id: "a" as any })).toMatchObject({ price: Decimal128.fromString("1000"), lines: [{ cost: Decimal128.fromString("2.5") }] })
  })

  it("is seen by the transform as by a handler, and what it returns is stored so", async () => {
    await col(PRICED).insertOne({ _id: "a" as any, ...stored, updatedAt: 1000, createdAt: 1000 })
    const seen: any[] = []
    const transform = (doc: any, existing: any) => (seen.push(doc, existing), { ...doc, price: "7", due: "2027-01-01T00:00:00Z" })
    await push(PRICED, { _id: "a", price: "13", due: due.toISOString() }, { transform })
    expect(seen).toMatchObject([{ price: "13", due }, { price: "12.50", due, lines: [{ cost: "0.00000000" }] }])
    expect(await col(PRICED).findOne({ _id: "a" as any })).toMatchObject({ price: Decimal128.fromString("7"), due: new Date("2027-01-01T00:00:00Z") })
  })

  it("is shown as text in a conflict", async () => {
    await col(PRICED).insertOne({ _id: "a" as any, ...stored, updatedAt: Date.now() + 9e6 })
    expect((await push(PRICED, { _id: "a", price: "1" })).conflicts).toMatchObject([{ price: "12.50" }])
  })

  it("that is none stays as the client wrote it, and holds up no other row", async () => {
    const odd = { price: "9".repeat(60), due: "Room 5", note: { price: "1", due: due.toISOString() } }
    await push(PRICED, { _id: "a", ...odd })
    await push(PRICED, { _id: "b", price: "abc", due: null, lines: "none" })
    expect(await col(PRICED).findOne({ _id: "a" as any })).toMatchObject(odd)
    expect(await col(PRICED).findOne({ _id: "b" as any })).toMatchObject({ price: "abc", due: null, lines: "none" })
  })
})

describe("a write that shows later than its stamp", () => {
  const insert = (_id: string, updatedAt: number) => col(LATE).insertOne({ _id: _id as any, updatedAt, createdAt: updatedAt, deletedAt: null })
  const pull = (checkpoint: number | null, batchSize?: number) => pullChanges({ model: LATE, checkpoint, batchSize })
  const ids = (r: { documents: any[] }) => r.documents.map((d) => d._id)

  it("comes with the next pull, though a later stamp was pulled before it", async () => {
    const now = Date.now()
    await insert("first", now)
    const one = await pull(null)
    expect(ids(one)).toEqual(["first"])
    await insert("late", now - 2000)
    expect(ids(await pull(one.checkpoint))).toEqual(["late", "first"])
  })

  it("after a full batch too: a client pages through, and only the end of it holds back", async () => {
    const now = Date.now()
    for (const n of [4, 3, 2, 1]) await insert(`r${n}`, now - n)
    const one = await pull(null, 2)
    const two = await pull(one.checkpoint, 2)
    const end = await pull(two.checkpoint, 2)
    expect([ids(one), ids(two), ids(end)]).toEqual([["r4", "r3"], ["r2", "r1"], []])
    await insert("late", now - 2000)
    expect(ids(await pull(end.checkpoint, 200))).toContain("late")
  })

  it("rows older than that are pulled once", async () => {
    await insert("old", Date.now() - 60_000)
    const one = await pull(null)
    expect(ids(one)).toEqual(["old"])
    const two = await pull(one.checkpoint)
    expect(two).toEqual({ documents: [], checkpoint: one.checkpoint })
  })

  it("a row stamped ahead of the clock hides none that come after it", async () => {
    await insert("ahead", Date.now() + 60_000)
    const { checkpoint } = await pull(null)
    await insert("now", Date.now())
    expect(ids(await pull(checkpoint))).toContain("now")
  })

  for (const [name, batchSize] of [["rxdb", 1], ["rxdb", 200], ["watermelon", 1], ["watermelon", 200]] as const)
    it(`reaches a ${name} client that pulls ${batchSize} at a time, and it comes to rest`, () =>
      withClient(name, LATE, batchSize, async (clientDB, pulls) => {
        const arrives = (id: string) => vi.waitFor(async () => expect(await clientDB.model(LATE).findOne({ _id: id })).toBeTruthy(), { timeout: 8000, interval: 50 })
        const now = Date.now()
        await insert(`one ${batchSize}`, now)
        await insert(`two ${batchSize}`, now + 1)
        await arrives(`two ${batchSize}`)
        await insert(`late ${batchSize}`, now - 1500)
        await arrives(`late ${batchSize}`)
        await new Promise((r) => setTimeout(r, 500))
        const count = pulls.length
        await new Promise((r) => setTimeout(r, 1000))
        expect(pulls.length).toBe(count)
        expect(count).toBeLessThan(30)
      }), 20_000)
})

describe("rows pulled a second time", () => {
  const stored = (_id: string) => col(LATE).findOne({ _id: _id as any })
  const until = (check: () => Promise<void>) => vi.waitFor(check, { timeout: 8000, interval: 50 })

  for (const name of ["rxdb", "watermelon"] as const) {
    it(`do not take from a ${name} client the row it deleted and made again`, () =>
      withClient(name, LATE, 200, async (clientDB) => {
        const local = clientDB.model(LATE)
        await new Promise((r) => setTimeout(r, 500)) // the client's first pull is over
        await local.insertOne({ _id: "like", n: 1 })
        await until(async () => expect(await stored("like")).toMatchObject({ n: 1 }))
        await new Promise((r) => setTimeout(r, 500))
        await local.deleteOne({ _id: "like" })
        await until(async () => expect((await stored("like"))!.deletedAt).toBeTypeOf("number"))
        await new Promise((r) => setTimeout(r, 1000)) // the tombstone has come back, and the client rests
        await local.insertOne({ _id: "like", n: 2 })
        await until(async () => expect(await stored("like")).toMatchObject({ n: 2, deletedAt: null }))
        expect(await local.findOne({ _id: "like" })).toMatchObject({ n: 2 })
      }), 25_000)

    it(`do not undo an edit of a ${name} client whose conflicts the server wins`, () =>
      withClient(name, LATE, 200, async (clientDB) => {
        await col(LATE).insertOne({ _id: `r ${name}` as any, n: 1, updatedAt: Date.now(), createdAt: 1, deletedAt: null })
        const local = clientDB.model(LATE)
        await until(async () => expect(await local.findOne({ _id: `r ${name}` })).toMatchObject({ n: 1 }))
        await new Promise((r) => setTimeout(r, 500))
        await local.updateOne({ _id: `r ${name}` }, { $set: { n: 2 } })
        await until(async () => expect(await stored(`r ${name}`)).toMatchObject({ n: 2 }))
      }, { conflictResolver: (_model: string, _local: any, remote: any) => remote }), 25_000)

    it(`a ${name} client gets a late write even when its next page is asked for late`, () => {
      let pulls = 0
      const id = `slow ${name}`
      return withClient(name, LATE, 1, async (clientDB) => {
        await until(async () => expect(pulls).toBeGreaterThan(0))
        const now = Date.now()
        await col(LATE).insertOne({ _id: `${id} first` as any, updatedAt: now, createdAt: now, deletedAt: null })
        await until(async () => expect(await clientDB.model(LATE).findOne({ _id: `${id} first` })).toBeTruthy())
        await new Promise((r) => setTimeout(r, 2500))
        await col(LATE).insertOne({ _id: `${id} late` as any, updatedAt: now - 1000, createdAt: now - 1000, deletedAt: null })
        await vi.waitFor(async () => expect(await clientDB.model(LATE).findOne({ _id: `${id} late` })).toBeTruthy(), { timeout: 12_000, interval: 50 })
      }, {}, async ({ op, model }) => {
        // The page after the first full one reaches the database 6 s later, as on a slow line.
        if (op === "pull" && ++pulls && (await col(model).countDocuments({ _id: `${id} first` as any })) && !slowed.has(id) && slowed.add(id).size) {
          return { allow: true }
        }
        if (op === "pull" && slowed.has(id) && !slowed.has(`${id} done`)) {
          slowed.add(`${id} done`)
          await new Promise((r) => setTimeout(r, 6000))
        }
        return { allow: true }
      })
    }, 40_000)

    it(`a ${name} client that asks for more than the server gives at a time gets them all`, async () => {
      await col(LATE).insertMany(Array.from({ length: 3100 }, (_, n) => ({ _id: `${name} ${n}` as any, many: name, updatedAt: 1000 + n, createdAt: 1, deletedAt: null })))
      await withClient(name, LATE, 5000, (clientDB) => until(async () => expect(await clientDB.model(LATE).countDocuments({ many: name })).toBe(3100)))
    }, 25_000)
  }
  const slowed = new Set<string>()

  it("put back what a watermelon client changed or deleted and the server refused, a row pulled long ago too", async () => {
    const now = Date.now()
    await col(LATE).insertMany(["new", "old", "gone"].map((id) => ({ _id: `refused ${id}` as any, n: 1, updatedAt: id === "old" ? now - 60_000 : now, createdAt: 1, deletedAt: null })))
    await withClient("watermelon", LATE, 200, async (clientDB, pulls) => {
      const local = clientDB.model(LATE)
      const ns = async () => (await local.find({ _id: { $in: ["refused new", "refused old", "refused gone"] } }).toArray()).map((d: any) => d.n)
      await until(async () => expect(await ns()).toEqual([1, 1, 1]))
      await new Promise((r) => setTimeout(r, 300))
      for (const id of ["new", "old"]) await local.updateOne({ _id: `refused ${id}` }, { $set: { n: 2 } })
      await local.deleteOne({ _id: "refused gone" })
      await new Promise((r) => setTimeout(r, 300))
      await until(async () => expect(await ns()).toEqual([1, 1, 1]))
      const count = pulls.length
      await new Promise((r) => setTimeout(r, 1000))
      expect(pulls.length).toBe(count)
    }, {}, () => ({ allow: true, transform: () => { throw new Error("no") } }))
  }, 25_000)

  it("do not keep a watermelon client from the end of a burst longer than its hundred pages", async () => {
    const now = Date.now()
    await col(LATE).insertMany(Array.from({ length: 250 }, (_, n) => ({ _id: `burst ${n}` as any, burst: 1, updatedAt: now + n, createdAt: 1, deletedAt: null })))
    await withClient("watermelon", LATE, 1, (clientDB) => until(async () => expect(await clientDB.model(LATE).countDocuments({ burst: 1 })).toBe(250)))
  }, 25_000)

  it("a watermelon client's conflictResolver is asked about conflicts alone, in rows as handlers see them, and its answer stands on both sides", async () => {
    const asked: any[] = []
    let pushes = 0
    await withClient("watermelon", LATE, 200, async (clientDB) => {
      const local = clientDB.model(LATE)
      const server = (_id: string, set: object) => col(LATE).updateOne({ _id: _id as any }, { $set: { ...set, updatedAt: Date.now() + 1500 } }, { upsert: true })
      await server("res plain", { a: 1 })
      await server("res merge", { a: 1, b: 1 })
      await until(async () => expect(await local.countDocuments({ a: 1 })).toBe(2))
      await new Promise((r) => setTimeout(r, 300))
      await server("res plain", { a: 2 })
      await until(async () => expect(await local.findOne({ _id: "res plain" })).toMatchObject({ a: 2 }))
      await new Promise((r) => setTimeout(r, 700))
      expect([asked, pushes]).toEqual([[], 0])

      // Both at once: the pull that goes before the push meets the edit.
      await Promise.all([server("res merge", { a: 2 }), local.updateOne({ _id: "res merge" }, { $set: { b: 2 } })])
      await until(async () => expect(await stored("res merge")).toMatchObject({ a: 2, b: 2 }))
      await until(async () => expect(await local.findOne({ _id: "res merge" })).toMatchObject({ a: 2, b: 2 }))
      expect(asked[0]).toMatchObject([{ _id: "res merge", a: 1, b: 2 }, { _id: "res merge", a: 2, b: 1 }])
      await new Promise((r) => setTimeout(r, 700))
      expect(pushes).toBeLessThan(4)
    }, { conflictResolver: (_model: string, local: any, remote: any) => (asked.push([local, remote]), { ...remote, b: local.b }) }, ({ op }) => {
      if (op === "push") pushes++
      return { allow: true }
    })
  }, 25_000)

  it("a watermelon client's conflictResolver is asked about an edit refused for its age, but not without end", async () => {
    const asked: any[] = []
    let refuse = false
    await withClient("watermelon", LATE, 200, async (clientDB, pulls) => {
      const local = clientDB.model(LATE)
      const future = Date.now() + 20_000 // the device's clock is behind the row's stamp
      await col(LATE).insertMany(["aged merge", "aged refused", "aged gone"].map((_id) => ({ _id: _id as any, a: 1, b: 1, updatedAt: future, createdAt: 1, deletedAt: null })))
      await until(async () => expect(await local.countDocuments({ a: 1 })).toBe(3))
      await new Promise((r) => setTimeout(r, 300))
      await local.updateOne({ _id: "aged merge" }, { $set: { b: 2 } })
      await until(async () => expect(await stored("aged merge")).toMatchObject({ a: 1, b: 2 }))
      await local.deleteOne({ _id: "aged gone" })
      await until(async () => expect((await stored("aged gone"))!.deletedAt).toBeTypeOf("number"))
      expect(asked.at(-1)[0]).toMatchObject({ _id: "aged gone", _deleted: true })
      refuse = true
      await local.updateOne({ _id: "aged refused" }, { $set: { b: 2 } })
      await new Promise((r) => setTimeout(r, 500))
      await until(async () => expect(await local.findOne({ _id: "aged refused" })).toMatchObject({ b: 1 }))
      const count = pulls.length
      await new Promise((r) => setTimeout(r, 700))
      expect(pulls.length).toBe(count)
    }, { conflictResolver: (_model: string, local: any, remote: any) => (asked.push([local, remote]), local._deleted ? local : { ...remote, b: local.b }) }, () => ({
      allow: true, transform: (doc: any) => { if (refuse) throw new Error("no"); return doc },
    }))
  }, 25_000)

  it("a watermelon client whose cycle fails after a refused edit waits for the next trigger", async () => {
    await col(PRICED).insertOne({ _id: "tight" as any, title: "one", updatedAt: Date.now(), createdAt: 1, deletedAt: null })
    await withClient("watermelon", PRICED, 200, async (clientDB, pulls) => {
      await until(async () => expect(await clientDB.model(PRICED).findOne({ _id: "tight" })).toBeTruthy())
      await new Promise((r) => setTimeout(r, 300))
      await clientDB.model(LATE).insertOne({ _id: "tight b" })
      await clientDB.model(PRICED).updateOne({ _id: "tight" }, { $set: { title: "two" } })
      const count = pulls.length
      await new Promise((r) => setTimeout(r, 1500))
      expect(pulls.length - count).toBeLessThan(12)
    }, { also: [LATE] }, ({ op, model }) => ({ allow: !(op === "push" && model === LATE), transform: () => { throw new Error("no") } }))
  }, 25_000)

  for (const name of ["rxdb", "watermelon"] as const)
    it(`a ${name} client sends what was written while it was offline, once it is back`, async () => {
      const { default: clientDB }: any = name === "rxdb" ? await import("@/client/db/rxdb") : await import("@/client/db/watermelon")
      let pulls = 0
      const serve = async (port: number) => {
        const server = http.createServer()
        const wss = attachMogobaseWebSocket(server, "/ws", { syncPolicy: ({ op }) => (op === "pull" && pulls++, { allow: true }) })
        await new Promise<void>((res) => server.listen(port, "127.0.0.1", res))
        const stop = async () => (await wss.stop(), await new Promise<void>((res) => server.close(() => res())))
        return { stop, port: (server.address() as AddressInfo).port }
      }
      const first = await serve(0)
      await clientDB.connect(`offline_${name}_${Date.now()}`)
      await clientDB.defineModel(PRICED, priced)
      await clientDB.defineModel(LATE)
      await clientDB.startSync({ models: [LATE], wsUrl: `ws://127.0.0.1:${first.port}/ws` })
      let second: typeof first | undefined
      try {
        await until(async () => expect(pulls).toBeGreaterThan(0))
        await new Promise((r) => setTimeout(r, 300))
        await first.stop()
        // The client tries again after half a second at the soonest. Node's WebSocket tells of no refused connection.
        for (const n of [1, 2]) {
          await clientDB.model(LATE).insertOne({ _id: `offline ${name} ${n}` })
          await new Promise((r) => setTimeout(r, 100))
        }
        second = await serve(first.port)
        await vi.waitFor(async () => expect(await col(LATE).countDocuments({ _id: { $in: [1, 2].map((n) => `offline ${name} ${n}`) as any[] } })).toBe(2), { timeout: 12_000, interval: 50 })
      } finally {
        await clientDB.stopSync()
        await (clientDB.disconnect ? clientDB.disconnect() : clientDB.destroy())
        await second?.stop()
      }
    }, 25_000)

  it("a watermelon client pulls a long list to its end though its own edits cannot be sent", async () => {
    let refuse = false
    await withClient("watermelon", LATE, 1, async (clientDB) => {
      refuse = true
      await clientDB.model(LATE).insertOne({ _id: "unsent", long: 1 })
      await new Promise((r) => setTimeout(r, 500))
      // One change on the server is the only trigger.
      const now = Date.now() - 60_000
      await col(LATE).insertMany(Array.from({ length: 250 }, (_, n) => ({ _id: `long ${n}` as any, long: 2, updatedAt: now + n, createdAt: 1, deletedAt: null })))
      await until(async () => expect(await clientDB.model(LATE).countDocuments({ long: 2 })).toBe(250))
    }, {}, async ({ op }) => {
      if (op === "pull" && refuse) await new Promise((r) => setTimeout(r, 5)) // the burst's own frames come during the first cycle
      return { allow: op !== "push" }
    })
  }, 25_000)

  it("do not undo a watermelon client's edit after a server whose clock is behind answered", () =>
    withClient("watermelon", LATE, 200, async (clientDB) => {
      const local = clientDB.model(LATE)
      const real = Date.now
      let ahead = 0
      const clock = vi.spyOn(Date, "now").mockImplementation(() => real() + ahead)
      const writes = async (id: string) => {
        await col(LATE).insertOne({ _id: `clock ${id}` as any, n: 1, updatedAt: Date.now(), createdAt: 1, deletedAt: null })
        await until(async () => expect(await local.findOne({ _id: `clock ${id}` })).toBeTruthy())
        await new Promise((r) => setTimeout(r, 300))
      }
      try {
        await writes("y")
        ahead = 7000
        await writes("z")
        ahead = 0
        await col(LATE).updateOne({ _id: "clock z" as any }, { $set: { n: 5, updatedAt: Date.now() + 8000 } })
        await until(async () => expect(await local.findOne({ _id: "clock z" })).toMatchObject({ n: 5 }))
        await new Promise((r) => setTimeout(r, 300))
        await local.updateOne({ _id: "clock y" }, { $set: { n: 2 } })
        await until(async () => expect(await stored("clock y")).toMatchObject({ n: 2 }))

        // Nor does it stay deaf to what is stamped before the checkpoint of a server whose clock was ahead.
        ahead = 60_000
        await writes("far")
        ahead = 0
        for (const id of ["then", "next"]) {
          await col(LATE).insertOne({ _id: `clock ${id}` as any, n: 1, updatedAt: Date.now(), createdAt: 1, deletedAt: null })
          await new Promise((r) => setTimeout(r, 500))
        }
        await until(async () => expect(await local.findOne({ _id: "clock then" })).toBeTruthy())
      } finally {
        clock.mockRestore()
      }
    }, { conflictResolver: (_model: string, _local: any, remote: any) => remote }), 25_000)
})

describe("a row longer than PowerSync sends, in a model that it streams", () => {
  const long = "x".repeat(15 * 1024 * 1024)

  it("is refused, and what is stored stays; the server's own fields do not count, and a delete goes through", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {})
    await col(STREAMED).insertOne({ _id: "a" as any, text: "short", hidden: long.slice(-1024 * 1024), updatedAt: 1000 })
    expect((await push(STREAMED, { _id: "a", text: long })).conflicts).toMatchObject([{ _id: "a", text: "short" }])
    expect((await push(STREAMED, { _id: "b", text: long })).conflicts).toEqual([])
    expect(await col(STREAMED).findOne({ _id: "b" as any })).toBeNull()
    await push(STREAMED, { _id: "a", text: long.slice(8192) })
    expect((await col(STREAMED).findOne({ _id: "a" as any }))!.text).toHaveLength(long.length - 8192)
    await push(STREAMED, { _id: "a", _deleted: true })
    expect((await col(STREAMED).findOne({ _id: "a" as any }, { projection: { deletedAt: 1 } }))!.deletedAt).toBeTypeOf("number")
    vi.restoreAllMocks()
  })
})
