// What a device's upload queue may write, and which of its writes are refused rather than tried again.
import { createPublicKey, verify } from "crypto"
import { Collection, MongoServerError, ObjectId, UUID } from "mongodb"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { getTestMongoUri } from "../helpers/mongo"
import DB from "@/db"
import { defineModel, getModelZodSchema } from "@/runtime/models"
import { v } from "@/server/handlers"
import { applyUpload, createPowerSyncHandler, generatePowerSyncKey, type UploadOp } from "@/server/powersync"
import type { SyncPolicy } from "@/server/sync"

const MODEL = "ps_tasks"
const PLAIN = "ps_not_synced"
const raw = () => DB.db.collection<any>(MODEL)
const id = () => new ObjectId().toHexString()
const oid = (hex: string) => new ObjectId(hex)

/** A filter alone, no transform: what a policy written for reads looks like. */
const mine: SyncPolicy = ({ headers }) => ({ allow: true, filter: { userId: headers.user } })
const upload = (ops: UploadOp[], user = "ann", syncPolicy = mine) => applyUpload({ ops, syncPolicy, headers: { user } })
const put = (rowId: string, data: any): UploadOp => ({ op: "PUT", table: MODEL, id: rowId, data: { title: "t", userId: "ann", ...data } })
const patch = (rowId: string, data: any): UploadOp => ({ op: "PATCH", table: MODEL, id: rowId, data })
/** While a new model's indexes are being built, MongoDB may have a transaction run again: a test that counts runs waits. */
const built = (model: string) => vi.waitFor(async () => expect((await DB.diffIndexes(model)).missing).toEqual([]))
const del = (rowId: string): UploadOp => ({ op: "DELETE", table: MODEL, id: rowId })

beforeAll(async () => {
  process.env.MONGO_URI = getTestMongoUri()
  process.env.MONGO_DB = "mogobase_test_powersync"
  await DB.connect()
  defineModel(
    MODEL,
    v.object({
      title: v.string().min(1),
      userId: v.string(),
      done: v.boolean().default(false),
      count: v.int().optional(),
      price: v.decimal128().optional(),
      dueAt: v.date().optional(),
      note: v.string().nullable(),
      tags: v.array(v.string()).optional(),
      place: v.object({ city: v.string(), open: v.boolean() }).optional(),
      risk: v.string().optional(),
    }),
    { sync: true, clientFields: ["title", "userId", "done", "count", "price", "dueAt", "note", "tags", "place"], indexSpecs: [{ key: { title: 1 }, unique: true, partialFilterExpression: { title: "only-one" } }] }
  )
  defineModel(PLAIN, v.object({ title: v.string() }))
  await vi.waitFor(async () => expect((await raw().indexes()).some((i) => i.unique)).toBe(true))
})
beforeEach(() => raw().deleteMany({}))
afterEach(() => vi.restoreAllMocks())
afterAll(() => DB.disconnect())

describe("a stored write", () => {
  it("has the schema's types, an ObjectId and the server's timestamps", async () => {
    const a = id()
    const started = Date.now()
    const data = { done: 1, count: 3, price: "10.50", dueAt: "2026-12-22T10:00:00.000Z", tags: '["x","y"]', place: '{"city":"Hue","open":1}', createdAt: 5, updatedAt: 9e15 }
    expect(await upload([put(a, data)])).toEqual({ rejected: [] })
    const row = await raw().findOne({ _id: oid(a) })
    expect(row).toMatchObject({ title: "t", done: true, count: 3, note: null, tags: ["x", "y"], place: { city: "Hue", open: true }, deletedAt: null })
    expect(row.price._bsontype).toBe("Decimal128")
    expect(row.price.toString()).toBe("10.50")
    expect(row.dueAt).toEqual(new Date("2026-12-22T10:00:00Z"))
    for (const stamp of [row.createdAt, row.updatedAt]) expect(stamp).toBeGreaterThanOrEqual(started)
    expect(row.updatedAt).toBeLessThan(started + 60_000)
  })

  it("takes the schema's default for what the device left out, and keeps a string id", async () => {
    await upload([put("my-id", {})])
    expect(await raw().findOne({ _id: "my-id" })).toMatchObject({ done: false, note: null })
    expect(await raw().findOne({ _id: "my-id" })).not.toHaveProperty("count")
  })

  it("is checked with the row's own createdAt, and a new row with now", async () => {
    const DAY = 86_400_000
    defineModel("ps_due", v.object({ title: v.string(), dueAt: v.int() }).refine((r: any) => r.dueAt >= r.createdAt, "due before it was made"), { sync: true })
    const [a, b, now] = [id(), id(), Date.now()]
    await DB.db.collection<any>("ps_due").insertOne({ _id: oid(a), title: "a", dueAt: now + DAY, createdAt: now - 10 * DAY, updatedAt: now - 10 * DAY, deletedAt: null })
    const send = (op: "PUT" | "PATCH", rowId: string, data: any) => upload([{ op, table: "ps_due", id: rowId, data }], "ann", () => ({ allow: true }))
    expect(await send("PATCH", a, { dueAt: now - 5 * DAY })).toEqual({ rejected: [] })
    expect((await send("PATCH", a, { dueAt: now - 11 * DAY })).rejected).toMatchObject([{ error: "due before it was made" }])
    expect((await send("PUT", b, { title: "b", dueAt: now - 5 * DAY })).rejected).toMatchObject([{ error: "due before it was made" }])
    // Not the stamp a transform makes up, which is never stored.
    const backdated: SyncPolicy = () => ({ allow: true, transform: (doc) => ({ ...doc, createdAt: now - 9 * DAY }) })
    expect((await upload([{ op: "PUT", table: "ps_due", id: b, data: { title: "b", dueAt: now - 5 * DAY } }], "ann", backdated)).rejected).toMatchObject([{ error: "due before it was made" }])
    // An older app's stamps are Dates.
    await DB.db.collection<any>("ps_due").updateOne({ _id: oid(a) }, { $set: { dueAt: now + DAY, createdAt: new Date(now - 10 * DAY) } })
    expect(await send("PATCH", a, { dueAt: now - 5 * DAY })).toEqual({ rejected: [] })
  })

  it("keeps what a transform adds to a schema that lets other keys through, on an edit as on an insert", async () => {
    const TABLE = "ps_loose"
    defineModel(TABLE, v.looseObject({ title: v.string() }), { sync: true })
    const a = id()
    const row = () => DB.db.collection<any>(TABLE).findOne({ _id: oid(a) })
    const send = (op: "PUT" | "PATCH", data: any, transform: any) => upload([{ op, table: TABLE, id: a, data }], "ann", () => ({ allow: true, transform }))
    const search = (doc: any) => ({ ...doc, search: doc.title.toLowerCase() })
    expect(await send("PUT", { title: "ABC" }, search)).toEqual({ rejected: [] })
    await DB.db.collection<any>(TABLE).updateOne({ _id: oid(a) }, { $set: { other: 1 } })
    expect(await send("PATCH", { title: "XYZ" }, search)).toEqual({ rejected: [] })
    expect(await row()).toMatchObject({ title: "XYZ", search: "xyz", other: 1 })
    expect(await send("PATCH", { title: "Q" }, (doc: any) => ({ ...doc, search: undefined }))).toEqual({ rejected: [] })
    expect(await row()).not.toHaveProperty("search")
    // To an update a dot is a path: another field than the one an insert stores.
    expect(await send("PATCH", { title: "P" }, (doc: any) => ({ ...doc, "m.n": 2 }))).toEqual({ rejected: [] })
    expect(await row()).not.toHaveProperty("m")
    let deep: any = 1
    for (let level = 0; level < 30; level++) deep = { deep }
    expect((await send("PATCH", { title: "R" }, (doc: any) => ({ ...doc, deep }))).rejected).toMatchObject([{ error: expect.stringMatching(/^deep/) }])
    const dotted: SyncPolicy = () => ({ allow: true, transform: (doc) => ({ ...doc, "m.deep": deep }) })
    expect((await upload([{ op: "PUT", table: TABLE, id: id(), data: { title: "D" } }], "ann", dotted)).rejected).toMatchObject([{ error: expect.stringMatching(/^m\.deep/) }])
  })

  it("does not run a field's default for a write that leaves the field alone", async () => {
    let made = 0
    const locale = v.string().default(() => {
      if (++made) throw new Error("outside a request")
      return ""
    })
    defineModel("ps_made", v.object({ title: v.string(), locale }), { sync: true })
    const a = id()
    await DB.db.collection<any>("ps_made").insertOne({ _id: oid(a), title: "a", locale: "vi" })
    const send = (title: string) => upload([{ op: "PATCH", table: "ps_made", id: a, data: { title } }], "ann", () => ({ allow: true }))
    expect(await send("b")).toEqual({ rejected: [] })
    expect(made).toBe(0)
  })

  it("asks a field's own check nothing about a default that nobody sent", async () => {
    const asked: string[] = []
    const known = async (team: string) => {
      asked.push(team)
      return true
    }
    defineModel("ps_team", v.object({ title: v.string(), team: v.string().refine(known).default("none") }), { sync: true })
    const send = (data: any) => upload([{ op: "PUT", table: "ps_team", id: id(), data }], "ann", () => ({ allow: true }))
    expect(await send({ title: "a", team: "red" })).toEqual({ rejected: [] })
    expect(new Set(asked)).toEqual(new Set(["red"]))
  })

  it("is stored though the row holds a NaN that it does not touch", async () => {
    defineModel("ps_nan", v.object({ title: v.string(), score: v.number().optional(), place: v.object({ lat: v.number() }).optional() }), { sync: true })
    const a = id()
    await DB.db.collection<any>("ps_nan").insertOne({ _id: oid(a), title: "a", score: NaN, place: { lat: NaN } })
    const send = (data: any) => upload([{ op: "PATCH", table: "ps_nan", id: a, data }], "ann", () => ({ allow: true }))
    expect(await send({ title: "b" })).toEqual({ rejected: [] })
    expect(await DB.db.collection<any>("ps_nan").findOne({ _id: oid(a) })).toMatchObject({ title: "b", score: NaN, place: { lat: NaN } })
  })

  it.each(["readPreference=secondaryPreferred", "w=0", "w=1", "readConcernLevel=available", "readConcernLevel=linearizable"])("is stored by an app whose URI says %s, once a majority has it", async (option) => {
    const uri = process.env.MONGO_URI!
    await DB.disconnect()
    process.env.MONGO_URI = `${uri}${uri.includes("?") ? "&" : "?"}${option}`
    const committed: any[] = []
    try {
      await DB.connect()
      const start = DB.client!.startSession.bind(DB.client!)
      vi.spyOn(DB.client!, "withSession").mockImplementation(async (run: any) => {
        const session = start()
        const transaction = session.withTransaction.bind(session)
        session.withTransaction = (fn: any, options: any) => (committed.push(options?.writeConcern), transaction(fn, options))
        return run(session).finally(() => session.endSession())
      })
      const a = id()
      expect(await upload([put(a, {}), patch(a, { count: 2 })])).toEqual({ rejected: [] })
      expect(await DB.client!.db(raw().dbName).collection(raw().collectionName).findOne({ _id: oid(a) }, { readPreference: "primary", readConcern: "local" } as any)).toMatchObject({ count: 2 })
      expect(committed).toEqual([{ w: "majority" }, { w: "majority" }])
    } finally {
      await DB.disconnect()
      process.env.MONGO_URI = uri
      await DB.connect()
    }
  })

  it("quotes no more of a client's words than a line, and answers an id that is no text", async () => {
    await expect(upload([{ op: "PUT", table: "x".repeat(5000), id: id(), data: {} }])).rejects.toThrow(/^.{1,200}$/)
    const odd = { toString: 1 } as any
    expect(await upload([{ op: "PUT", table: odd, id: odd, data: {} }])).toEqual({ rejected: [{ index: 0, table: "", id: "", error: "Invalid write" }] })
  })

  it("changes only the columns it names; one cleared is removed, or null where the schema takes null", async () => {
    const a = id()
    await upload([put(a, { count: 3, note: "n", price: "1.5" })])
    await raw().updateOne({ _id: oid(a) }, { $set: { risk: "high" } })
    expect(await upload([patch(a, { title: "new", count: null, note: null })])).toEqual({ rejected: [] })
    const row = await raw().findOne({ _id: oid(a) })
    expect(row).toMatchObject({ title: "new", note: null, risk: "high" })
    expect(row).not.toHaveProperty("count")
    expect(row.price._bsontype).toBe("Decimal128")
  })

  it("sent twice is stored once, and a delete is soft", async () => {
    const a = id()
    const ops = [put(a, {}), patch(a, { title: "b" }), del(a)]
    expect(await upload(ops.slice(0, 2))).toEqual({ rejected: [] })
    expect(await upload(ops.slice(0, 2))).toEqual({ rejected: [] })
    expect(await upload([del(a)])).toEqual({ rejected: [] })
    const row = await raw().findOne({ _id: oid(a) })
    expect(row).toMatchObject({ title: "b", deletedAt: expect.any(Number) })
    expect(await upload([del(a)])).toEqual({ rejected: [] })
    expect((await raw().findOne({ _id: oid(a) })).deletedAt).toBe(row.deletedAt)
    expect(await raw().countDocuments()).toBe(1)
  })
})

describe("a refused write", () => {
  it.each([
    ["edits", (row: string) => patch(row, { title: "stolen" })],
    ["replaces", (row: string) => put(row, { title: "stolen" })],
    ["deletes", (row: string) => del(row)],
  ])("%s somebody else's row", async (_what, op) => {
    const theirs = id()
    await upload([put(theirs, { userId: "bob" })], "bob")
    const before = await raw().findOne({ _id: oid(theirs) })
    expect((await upload([op(theirs)])).rejected).toMatchObject([{ index: 0, id: theirs, error: "Forbidden" }])
    expect(await raw().findOne({ _id: oid(theirs) })).toEqual(before)
  })

  it("makes a row somebody else's, by insert or by update", async () => {
    const [a, b] = [id(), id()]
    const { rejected } = await upload([put(a, { userId: "bob" }), put(b, {}), patch(b, { userId: "bob" })])
    expect(rejected.map((r) => [r.index, r.error])).toEqual([[0, "Forbidden"], [2, "Forbidden"]])
    expect(await raw().find().toArray()).toMatchObject([{ _id: oid(b), userId: "ann" }])
  })

  it("refuses a decimal that no Decimal128 holds, however long, and goes on", async () => {
    const [a, b, c] = [id(), id(), id()]
    const { rejected } = await upload([put(a, { price: "1".repeat(40) }), put(b, { price: "1".repeat(250) }), put(c, { price: "1.5" })])
    expect(rejected.map((r) => r.index)).toEqual([0, 1])
  })

  it("does not hold back the writes behind it, and says why", async () => {
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {})
    const [a, b, c] = [id(), id(), id()]
    const { rejected } = await upload([
      put(a, { title: "" }),
      put(b, { count: "many" }),
      put(id(), { title: "only-one" }),
      put(id(), { title: "only-one" }),
      patch(id(), { title: "x" }),
      { op: "PUT", table: PLAIN, id: id(), data: { title: "x" } },
      put(c, { title: "good" }),
    ])
    await upload([{ op: "PUT", table: PLAIN, id: id(), data: { title: "x" } }])
    expect(warned.mock.calls.flat().filter((line) => /not configured for sync/.test(line))).toHaveLength(1)
    expect(rejected.map((r) => r.index)).toEqual([0, 1, 3, 4, 5])
    expect(rejected[0].error).toMatch(/^title: /)
    expect(rejected[1].error).toMatch(/^count: /)
    expect(rejected[2].error).toBe("Already taken: title")
    expect(rejected[4].error).toBe("This is no longer synced") // for the person: what to do about it is in the log
    expect(await raw().findOne({ _id: oid(c) })).toMatchObject({ title: "good" })
  })

  it("is not reported for a delete whose answer was lost, though the filter takes live rows only", async () => {
    const live: SyncPolicy = () => ({ allow: true, filter: { userId: "ann", deletedAt: null } })
    const [a, b, theirs] = [id(), id(), id()]
    await upload([put(b, {})])
    await upload([put(theirs, { userId: "bob" })], "bob")
    for (const ops of [[put(a, {}), del(a)], [del(a)], [del(b)], [del(b)]]) expect(await upload(ops, "ann", live)).toEqual({ rejected: [] })
    expect((await upload([del(theirs)], "ann", live)).rejected).toMatchObject([{ error: "Forbidden" }])
  })

  it("leaves a deleted row deleted when its writes come again, their answer lost", async () => {
    const [a, theirs] = [id(), id()]
    const ops = [put(a, {}), patch(a, { title: "b" }), del(a)]
    expect(await upload(ops)).toEqual({ rejected: [] })
    // The device, which knows that it deleted the row, reports neither.
    expect((await upload(ops)).rejected.map((r) => r.index)).toEqual([0, 1])
    expect((await raw().findOne({ _id: oid(a) })).deletedAt).toEqual(expect.any(Number))
    await upload([put(theirs, { userId: "bob" })], "bob")
    expect((await upload([patch(theirs, { title: "b" }), del(theirs)])).rejected).toHaveLength(2)
  })

  it("is of no kind the queue has", async () => {
    const a = id()
    await upload([put(a, {})])
    expect((await upload([{ ...del(a), op: "delete" as any }, { ...put(id(), {}), op: "FOO" as any }])).rejected.map((r) => r.error)).toEqual(["Invalid write", "Invalid write"])
    expect(await raw().countDocuments()).toBe(1)
  })

  it("brings back no deleted row, and says so: an undo would else be lost without a word", async () => {
    const a = id()
    await upload([put(a, {}), del(a)])
    expect((await upload([put(a, {}), patch(a, { title: "back" })])).rejected).toMatchObject([{ index: 0, error: "The row was deleted" }, { index: 1, error: "The row was deleted" }])
    expect((await raw().findOne({ _id: oid(a) })).deletedAt).toEqual(expect.any(Number))
  })

  it("never writes a server-only field or a path into one", async () => {
    const a = id()
    await upload([put(a, { risk: "none", "place.city": "x", $where: "1" })])
    await upload([patch(a, { risk: "none", title: "z" })])
    const row = await raw().findOne({ _id: oid(a) })
    expect(row.title).toBe("z")
    for (const key of ["risk", "place", "place.city", "$where"]) expect(row).not.toHaveProperty([key])
  })
})

describe("an insert sent again", () => {
  it("undoes nothing that was written since", async () => {
    const a = id()
    await upload([put(a, { title: "first" })])
    await raw().updateOne({ _id: oid(a) }, { $set: { title: "renamed", count: 7 } })
    expect(await upload([put(a, { title: "first" })])).toEqual({ rejected: [] })
    expect(await raw().findOne({ _id: oid(a) })).toMatchObject({ title: "renamed", count: 7 })
  })
})

describe("what a schema can ask", () => {
  const open: SyncPolicy = () => ({ allow: true })
  const send = (table: string, op: UploadOp["op"], rowId: string, data?: any) => applyUpload({ ops: [{ op, table, id: rowId, data }], syncPolicy: open, headers: {} })

  it("a string _id stays one, though it reads as an ObjectId", async () => {
    defineModel("ps_string_id", v.object({ _id: v.string(), a: v.string() }), { sync: true })
    const a = id()
    expect(await send("ps_string_id", "PUT", a, { a: "x" })).toEqual({ rejected: [] })
    expect(await send("ps_string_id", "PATCH", a, { a: "y" })).toEqual({ rejected: [] })
    expect(await DB.db.collection<any>("ps_string_id").find().toArray()).toMatchObject([{ _id: a, a: "y" }])
  })

  it("a string _id, of a row a handler stored with an ObjectId", async () => {
    const a = id()
    const rows = DB.db.collection<any>("ps_string_id")
    await rows.insertOne({ _id: oid(a), a: "x", deletedAt: null })
    expect(await send("ps_string_id", "PATCH", a, { a: "y" })).toEqual({ rejected: [] })
    expect(await rows.findOne({ _id: oid(a) })).toMatchObject({ a: "y" })
    expect(await send("ps_string_id", "DELETE", a)).toEqual({ rejected: [] })
    expect((await rows.findOne({ _id: oid(a) })).deletedAt).toEqual(expect.any(Number))
    expect(await rows.countDocuments({ _id: a })).toBe(0)
  })

  it("a string _id, though the transform leaves it out", async () => {
    const only: SyncPolicy = () => ({ allow: true, transform: (doc) => ({ a: doc.a }) })
    expect(await applyUpload({ ops: [{ op: "PUT", table: "ps_string_id", id: id(), data: { a: "x" } }], syncPolicy: only, headers: {} })).toEqual({ rejected: [] })
  })

  it.each([false, true])("no other keys: the engine's own are not the device's (dbValidation %s)", async (dbValidation) => {
    const table = `ps_strict_${dbValidation}`
    defineModel(table, v.strictObject({ a: v.string() }), { sync: true, dbValidation })
    const a = id()
    expect(await send(table, "PUT", a, { a: "x" })).toEqual({ rejected: [] })
    expect(await send(table, "PATCH", a, { a: "y" })).toEqual({ rejected: [] })
  })

  it("a check that waits, or throws", async () => {
    const check = async (row: any) => {
      if (row.a === "throws") throw new TypeError("a bug")
      return row.a !== "no"
    }
    defineModel("ps_async", v.object({ a: v.string() }).refine(check, "not that one"), { sync: true })
    const a = id()
    expect(await send("ps_async", "PUT", a, { a: "x" })).toEqual({ rejected: [] })
    expect((await send("ps_async", "PATCH", a, { a: "no" })).rejected).toMatchObject([{ error: "not that one" }])
    expect((await send("ps_async", "PUT", id(), { a: "throws" })).rejected).toMatchObject([{ error: "a bug" }])
  })

  it("null or a default: an edit that clears the field means null", async () => {
    defineModel("ps_cleared", v.object({ n: v.string().nullable().default("d"), o: v.object({ k: v.string().nullable().default("kd"), x: v.string().optional() }).optional() }), { sync: true })
    const a = id()
    const row = () => DB.db.collection<any>("ps_cleared").findOne({ _id: oid(a) })
    await send("ps_cleared", "PUT", a, { o: '{"k":null,"x":"1"}' })
    expect(await row()).toMatchObject({ n: "d", o: { k: null, x: "1" } })
    await send("ps_cleared", "PATCH", a, { o: '{"x":null}' }) // from an app older than k
    expect((await row()).o).toEqual({ k: null }) // kept, as every field that app does not know
    await send("ps_cleared", "PATCH", a, { n: null })
    expect((await row()).n).toBeNull()
  })

  it("text that reads as a number, where every option is text", async () => {
    defineModel("ps_zip", v.object({ zip: v.union([v.string().length(5), v.literal("")]) }), { sync: true })
    expect(await send("ps_zip", "PUT", id(), { zip: "12345" })).toEqual({ rejected: [] })
  })

  it("an object inside itself", async () => {
    const Node: any = v.object({ name: v.string(), cost: v.decimal128().optional(), get kids() { return v.array(Node) } })
    defineModel("ps_tree", v.object({ title: v.string(), root: Node.optional() }), { sync: true })
    const a = id()
    expect(await send("ps_tree", "PUT", a, { title: "x", root: '{"name":"a","kids":[{"name":"b","cost":"1.5","kids":[]}]}' })).toEqual({ rejected: [] })
    const { root } = await DB.db.collection<any>("ps_tree").findOne({ _id: oid(a) })
    expect(root.kids[0].cost._bsontype).toBe("Decimal128")
  })

  it("an older app's edit keeps the nested fields it does not know, and is refused where it cannot", async () => {
    const line = v.object({ sku: v.string(), cost: v.decimal128().optional() })
    defineModel("ps_older", v.object({ place: v.object({ city: v.string(), zip: v.string().optional(), note: v.string().optional() }).optional(), lines: v.array(line).optional(), free: v.object({ a: v.any(), b: v.string().optional() }).optional() }), { sync: true })
    const [a, rows] = [id(), DB.db.collection<any>("ps_older")]
    await send("ps_older", "PUT", a, { place: '{"city":"a","zip":"1","note":"n"}', lines: '[{"sku":"a","cost":"1.5"}]', free: '{"a":1,"b":"x"}' })
    // A field that is there as null was cleared; one that is not there is one this app has never heard of.
    expect(await send("ps_older", "PATCH", a, { place: '{"city":"b","note":null}', free: '{"a":2}' })).toEqual({ rejected: [] })
    expect(await rows.findOne({ _id: oid(a) })).toMatchObject({ place: { city: "b", zip: "1" }, free: { a: 2 } })
    expect((await rows.findOne({ _id: oid(a) })).place).not.toHaveProperty("note")
    expect((await rows.findOne({ _id: oid(a) })).free).not.toHaveProperty("b") // its JSON is the app's own, whole
    expect((await send("ps_older", "PATCH", a, { lines: '[{"sku":"b"}]' })).rejected).toMatchObject([{ error: expect.stringMatching(/older than the data.*cost/) }])
    expect(await send("ps_older", "PATCH", a, { lines: '[{"sku":"b","cost":null}]' })).toEqual({ rejected: [] })
    expect(await send("ps_older", "PATCH", a, { lines: '[{"sku":"c"}]' })).toEqual({ rejected: [] })
  })

  it("an edit of a whole JSON value is refused where it would erase bytes, which no device is sent", async () => {
    defineModel("ps_hidden_bytes", v.object({ meta: v.looseObject({ name: v.string() }) }), { sync: true })
    const [a, b, rows] = [id(), id(), DB.db.collection<any>("ps_hidden_bytes")]
    await DB.connect()
    const stamps = { createdAt: 1, updatedAt: 1, deletedAt: null }
    await rows.insertMany([{ _id: oid(a), meta: { name: "x", files: [{ hash: Buffer.from("ab") }] }, ...stamps }, { _id: oid(b), meta: { name: "x", more: 1 }, ...stamps }])
    expect((await send("ps_hidden_bytes", "PATCH", a, { meta: '{"name":"y","files":[{}]}' })).rejected).toMatchObject([{ error: expect.stringMatching(/^meta: .*bytes/) }])
    expect((await rows.findOne({ _id: oid(a) })).meta.name).toBe("x")
    expect(await send("ps_hidden_bytes", "PATCH", b, { meta: '{"name":"y"}' })).toEqual({ rejected: [] })
    expect((await rows.findOne({ _id: oid(b) })).meta).toEqual({ name: "y" })
  })

  it("an older app's edit keeps a null that a default would replace", async () => {
    const limit = v.int().nullable().default(10)
    defineModel("ps_older_null", v.object({ p: v.object({ city: v.string(), limit }), l: v.array(v.object({ a: v.string(), limit })), m: v.array(v.object({ a: v.string(), note: v.string().nullable().optional() })) }), { sync: true })
    const [a, rows] = [id(), DB.db.collection<any>("ps_older_null")]
    await send("ps_older_null", "PUT", a, { p: '{"city":"H","limit":null}', l: '[{"a":"x","limit":null}]', m: '[{"a":"x"}]' })
    await rows.updateOne({ _id: oid(a) }, { $set: { m: [{ a: "x", note: null }] } })
    expect(await send("ps_older_null", "PATCH", a, { p: '{"city":"K"}' })).toEqual({ rejected: [] })
    expect((await rows.findOne({ _id: oid(a) })).p).toEqual({ city: "K", limit: null })
    expect((await send("ps_older_null", "PATCH", a, { l: '[{"a":"y"}]' })).rejected).toMatchObject([{ error: expect.stringMatching(/older than the data.*limit/) }])
    expect(await send("ps_older_null", "PATCH", a, { m: '[{"a":"y"}]' })).toEqual({ rejected: [] }) // null or missing, it says the same
  })

  it("a small decimal as MongoDB spells it, and a row that holds one keeps its rules", async () => {
    const lines = v.array(v.object({ sku: v.string(), cost: v.decimal128() }))
    defineModel("ps_small", v.object({ total: v.decimal128(), from: v.int(), to: v.int(), lines }).refine((r: any) => r.from <= r.to, "from after to"), { sync: true })
    const a = id()
    await send("ps_small", "PUT", a, { total: "0.00000000", from: 1, to: 2, lines: '[{"sku":"a","cost":"0.00000012"}]' })
    expect(await send("ps_small", "PATCH", a, { total: "0E-8", lines: '[{"sku":"b","cost":"1.2E-7"}]' })).toEqual({ rejected: [] })
    const row = await DB.db.collection<any>("ps_small").findOne({ _id: oid(a) })
    expect([row.lines[0].sku, row.lines[0].cost.toString()]).toEqual(["b", "1.2E-7"])
    expect((await send("ps_small", "PATCH", a, { from: 9 })).rejected).toMatchObject([{ error: "from after to" }])
  })

  it("an update of a field whose schema changes its type", async () => {
    defineModel("ps_changed", v.object({ t: v.string(), n: v.string().transform(Number).optional() }), { sync: true })
    const a = id()
    await send("ps_changed", "PUT", a, { t: "x" })
    expect(await send("ps_changed", "PATCH", a, { n: "5" })).toEqual({ rejected: [] })
    expect(await DB.db.collection<any>("ps_changed").findOne({ _id: oid(a) })).toMatchObject({ n: 5 })
  })

  it("an `any` within an object, from an app that does not know it", async () => {
    defineModel("ps_any", v.object({ n: v.object({ a: v.any(), b: v.string() }) }), { sync: true })
    expect(await send("ps_any", "PUT", id(), { n: '{"b":"x"}' })).toEqual({ rejected: [] })
  })

  it("a value its index cannot take is refused, and holds nothing back", async () => {
    const list = v.array(v.number()).optional()
    defineModel("ps_indexed", v.object({ at: list, a: list, b: list, flat: v.any(), hashed: v.any(), text: v.string().optional(), language: v.any().optional() }), { sync: true })
    const rows = DB.db.collection("ps_indexed")
    await rows.createIndex({ at: "2dsphere" })
    await rows.createIndex({ a: 1, b: 1 })
    await rows.createIndex({ text: "text" })
    await rows.createIndex({ flat: "2d" })
    await rows.createIndex({ hashed: "hashed" })
    const onIndexes = [[13027, { flat: "[999,999]" }], [13068, { flat: "[1]" }], [16804, { flat: '["a","b"]' }], [16766, { hashed: "[1]" }]] as const
    for (const [code, data] of [...onIndexes, [16755, { at: "[999,999]" }], [171, { a: "[1,2]", b: "[1,2]" }], [17262, { text: "t", language: "vietnamese" }], [17261, { text: "t", language: "5" }]] as const) {
      expect((await send("ps_indexed", "PUT", id(), data)).rejected).toMatchObject([{ error: `Refused by the database (${code})` }])
    }
  })

  it("a rule across fields, on an edit of one too; a row that broke it already may be edited", async () => {
    defineModel("ps_span", v.object({ start: v.int(), end: v.int(), name: v.string().optional() }).refine((b: any) => b.start < b.end, "start before end"), { sync: true })
    const [a, old] = [id(), id()]
    await send("ps_span", "PUT", a, { start: 1, end: 5 })
    expect((await send("ps_span", "PATCH", a, { end: 0 })).rejected).toMatchObject([{ error: "start before end" }])
    expect(await send("ps_span", "PATCH", a, { end: 3 })).toEqual({ rejected: [] })
    await DB.db.collection<any>("ps_span").insertOne({ _id: oid(old), start: 9, end: 1 })
    expect(await send("ps_span", "PATCH", old, { name: "n" })).toEqual({ rejected: [] })
  })

  it("a rule across fields, though another field of the stored row is wrong already, or changes type", async () => {
    const region = v.string().refine((r) => r.length > 1)
    const schema = v.object({ start: v.int(), end: v.int(), region, n: v.string().transform(Number).optional() }).refine((b: any) => b.start < b.end && b.region !== "none", "start before end")
    defineModel("ps_aged", schema, { sync: true })
    const [a, b] = [id(), id()]
    await DB.db.collection<any>("ps_aged").insertMany([{ _id: oid(a), start: 5, end: 9 }, { _id: oid(b), start: 5, end: 9, region: "eu", n: 5 }])
    for (const row of [a, b]) {
      expect((await send("ps_aged", "PATCH", row, { end: 0 })).rejected).toMatchObject([{ error: "start before end" }])
      expect(await send("ps_aged", "PATCH", row, { end: 7 })).toEqual({ rejected: [] })
      expect((await send("ps_aged", "PATCH", row, { region: "none" })).rejected).toMatchObject([{ error: "start before end" }])
      expect(await send("ps_aged", "PATCH", row, { region: "us", n: "6" })).toEqual({ rejected: [] })
    }
  })

  it("a rule across fields, though the row holds a field the schema has no more, another kind of _id, or broke another rule", async () => {
    const span = (o: any) => o.refine((b: any) => b.start < b.end, "start before end").refine((b: any) => b.t !== "admin", "no admin")
    defineModel("ps_strict", span(v.strictObject({ start: v.int(), end: v.int(), t: v.string().optional() })), { sync: true })
    defineModel("ps_uuid", span(v.object({ _id: v.uuid(), start: v.int(), end: v.int(), t: v.string().optional() })), { sync: true })
    for (const [model, stored] of [["ps_strict", { old: 1 }], ["ps_uuid", {}]] as const) {
      const [a, b] = [id(), id()]
      await DB.db.collection<any>(model).insertMany([{ _id: oid(a), start: 5, end: 9, ...stored }, { _id: oid(b), start: 9, end: 5, ...stored }])
      expect((await send(model, "PATCH", a, { end: 0 })).rejected).toMatchObject([{ error: "start before end" }])
      expect(await send(model, "PATCH", a, { t: "x" })).toEqual({ rejected: [] })
      expect((await send(model, "PATCH", b, { t: "admin" })).rejected).toMatchObject([{ error: "no admin" }])
      expect(await send(model, "PATCH", b, { t: "x" })).toEqual({ rejected: [] })
    }
  })

  it("no rule the stored row broke already, though it speaks of the new value, or another hid it", async () => {
    const rules = v.object({ used: v.int(), start: v.int().default(1), end: v.int().default(2), region: v.string().optional(), lines: v.array(v.int()).default([]) })
      .superRefine((b: any, ctx: any) => {
        if (b.used > 10) ctx.addIssue({ code: "custom", path: ["used"], message: `over by ${b.used - 10}` })
        b.lines.forEach((q: number, i: number) => q > 5 && ctx.addIssue({ code: "custom", path: ["lines", i], message: "too many" }))
      })
      .refine((b: any) => b.region.length > 1)
      .refine((b: any) => b.start < b.end, "start before end")
    defineModel("ps_mended", rules, { sync: true })
    const cases = [
      [{ used: 20, region: "eu" }, { used: 15 }],
      [{ used: 1, region: "eu", lines: [1, 9] }, { lines: "[9]" }],
      [{ used: 1, start: 9, end: 5 }, { region: "us" }],
    ]
    for (const [stored, change] of cases) {
      const a = id()
      await DB.db.collection<any>("ps_mended").insertOne({ _id: oid(a), start: 1, end: 2, lines: [], ...stored })
      expect(await send("ps_mended", "PATCH", a, change)).toEqual({ rejected: [] })
    }
  })

  it("a required field the device has none of, though its schema would make a value of null", async () => {
    defineModel("ps_coerced", v.object({ t: v.string(), dueAt: v.coerce.date(), n: v.coerce.number() }), { sync: true })
    expect((await send("ps_coerced", "PUT", id(), { t: "a", n: 1 })).rejected).toMatchObject([{ error: expect.stringMatching(/^dueAt: /) }])
    expect((await send("ps_coerced", "PUT", id(), { t: "a", dueAt: "2026-12-23T00:00:00.000Z" })).rejected).toMatchObject([{ error: expect.stringMatching(/^n: /) }])
    expect(await send("ps_coerced", "PUT", id(), { t: "a", n: 1, dueAt: "2026-12-23T00:00:00.000Z" })).toEqual({ rejected: [] })
    // Of undefined itself these make "undefined" and false.
    for (const [model, type, value] of [["ps_text", v.coerce.string(), "x"], ["ps_flag", v.coerce.boolean(), 1]] as const) {
      defineModel(model, v.object({ a: type, start: v.int().default(1), end: v.int().default(2) }).refine((b: any) => b.start < b.end, "start before end"), { sync: true })
      const [a, old] = [id(), id()]
      expect((await send(model, "PUT", id(), {})).rejected).toMatchObject([{ error: expect.stringMatching(/^a: /) }])
      expect(await send(model, "PUT", a, { a: value })).toEqual({ rejected: [] })
      expect((await send(model, "PATCH", a, { a: null })).rejected).toMatchObject([{ error: expect.stringMatching(/^a: /) }])
      await DB.db.collection<any>(model).insertOne({ _id: oid(old), start: 1, end: 5 })
      expect((await send(model, "PATCH", old, { end: 0 })).rejected).toMatchObject([{ error: "start before end" }])
      expect(await send(model, "PATCH", old, { end: 3 })).toEqual({ rejected: [] })
      const syncPolicy: SyncPolicy = () => ({ allow: true, transform: (doc) => ({ a: value, ...doc }) })
      const b = id()
      expect(await applyUpload({ ops: [{ op: "PUT", table: model, id: b, data: {} }], syncPolicy, headers: {} })).toEqual({ rejected: [] })
      expect(await DB.db.collection<any>(model).findOne({ _id: oid(b) })).toMatchObject({ a: model === "ps_flag" ? true : value })
      const c = id()
      await DB.db.collection<any>(model).insertOne({ _id: oid(c), a: model === "ps_flag" ? false : "y", start: 1, end: 2 })
      expect((await send(model, "PATCH", c, { a: null })).rejected).toMatchObject([{ error: expect.stringMatching(/^a: /) }])
      const mending: SyncPolicy = () => ({ allow: true, transform: (doc) => ({ ...doc, a: doc.a ?? value }) })
      expect(await applyUpload({ ops: [{ op: "PATCH", table: model, id: c, data: { a: null } }], syncPolicy: mending, headers: {} })).toEqual({ rejected: [] })
      expect(await DB.db.collection<any>(model).findOne({ _id: oid(c) })).toMatchObject({ a: model === "ps_flag" ? true : value })
      // Stored before `start` was a field: it reads as its default, and the row breaks no rule.
      const older = id()
      await DB.db.collection<any>(model).insertOne({ _id: oid(older), a: value, end: 5 })
      expect((await send(model, "PATCH", older, { end: 0 })).rejected).toMatchObject([{ error: "start before end" }])
    }
  })

  it("null for a nested field the device left out", async () => {
    defineModel("ps_nested", v.object({ lines: v.array(v.object({ sku: v.string(), note: v.string().nullable(), extra: v.string().optional() })) }), { sync: true })
    const a = id()
    expect(await send("ps_nested", "PUT", a, { lines: '[{"sku":"a"},{"sku":"b","note":"n","extra":null}]' })).toEqual({ rejected: [] })
    expect((await DB.db.collection<any>("ps_nested").findOne({ _id: oid(a) })).lines).toEqual([{ sku: "a", note: null }, { sku: "b", note: "n" }])
  })
})

describe("the policy's transform", () => {
  it("leaves as they are the fields it does not return, and may change a nested value in place", async () => {
    const a = id()
    await upload([put(a, { count: 1, price: "2", tags: '["x"]' })])
    await raw().updateOne({ _id: oid(a) }, { $set: { risk: "high" } })
    const some: SyncPolicy = () => ({ allow: true, transform: ({ title, done }) => ({ title, done }) })
    expect(await upload([patch(a, { done: 1 })], "ann", some)).toEqual({ rejected: [] })
    expect(await raw().findOne({ _id: oid(a) })).toMatchObject({ done: true, count: 1, tags: ["x"], risk: "high" })
    const tagging: SyncPolicy = () => ({ allow: true, transform: (doc) => (doc.tags.push("seen"), doc) })
    await upload([patch(a, { title: "new" })], "ann", tagging)
    expect(await raw().findOne({ _id: oid(a) })).toMatchObject({ title: "new", tags: ["x", "seen"] })
  })

  it("sees what the schema makes of a value, its defaults too, and that is what is stored", async () => {
    let made = 0
    defineModel("ps_shown", v.object({ slug: v.string().trim().toLowerCase(), n: v.string().transform(Number).optional(), code: v.string().default(() => `c${++made}`), owner: v.string() }), { sync: true })
    await built("ps_shown")
    const seen: any[] = []
    const syncPolicy: SyncPolicy = () => ({
      allow: true,
      transform: (doc) => {
        seen.push([doc.slug, doc.n, doc.code])
        if (doc.slug === "admin") throw new Error("reserved")
        return { ...doc, owner: "ann" }
      },
    })
    const [a, rows] = [id(), DB.db.collection<any>("ps_shown")]
    const sent = (op: "PUT" | "PATCH", data: any) => applyUpload({ ops: [{ op, table: "ps_shown", id: a, data }], syncPolicy, headers: {} })
    expect((await sent("PUT", { slug: " ADMIN " })).rejected).toMatchObject([{ error: "reserved" }])
    expect(await sent("PUT", { slug: " Ann ", n: "5" })).toEqual({ rejected: [] })
    expect(await rows.findOne({ _id: oid(a) })).toMatchObject({ slug: "ann", n: 5, code: seen[1][2], owner: "ann" })
    expect((await sent("PATCH", { slug: "Admin" })).rejected).toMatchObject([{ error: "reserved" }])
    expect(await sent("PATCH", { n: "6" })).toEqual({ rejected: [] })
    expect(await rows.findOne({ _id: oid(a) })).toMatchObject({ slug: "ann", n: 6, code: seen[1][2] })
    expect(seen.map(([slug, n]) => [slug, n])).toEqual([["admin", undefined], ["ann", 5], ["admin", 5], ["ann", 6]])
  })

  it("takes a schema of the app's own zod, which has no safeExtend before 4.1", async () => {
    defineModel("ps_old_zod", v.object({ a: v.int(), b: v.int() }).refine((r) => r.a < r.b, "a before b"), { sync: true })
    Object.assign(getModelZodSchema("ps_old_zod")!, { safeExtend: undefined })
    const write = (op: "PUT" | "PATCH", row: string, data: any) => upload([{ op, table: "ps_old_zod", id: row, data }], "ann", () => ({ allow: true }))
    const a = id()
    expect(await write("PUT", a, { a: 1, b: 2 })).toEqual({ rejected: [] })
    expect(await write("PATCH", a, { b: 3 })).toEqual({ rejected: [] })
    for (const refused of [write("PUT", id(), { a: 2, b: 1 }), write("PATCH", a, { a: 5 })]) expect((await refused).rejected).toMatchObject([{ error: "a before b" }])
  })

  it("asks the rules across fields about the default that is stored, not one made anew", async () => {
    let made = 0
    const shape = { code: v.string().default(() => `c${++made}`), money: v.string().default("usd").transform((s) => s.toUpperCase()), ref: v.string().optional(), n: v.number().optional() }
    defineModel("ps_made", v.object(shape).refine((r) => r.ref === undefined || r.ref === `${r.code}${r.money}`, "not its own"), { sync: true })
    await built("ps_made")
    const policy: SyncPolicy = () => ({ allow: true, transform: (doc) => ({ ...doc, ref: `${doc.code}${doc.money}` }) })
    const a = id()
    expect(await upload([{ op: "PUT", table: "ps_made", id: a, data: { n: 1 } }], "ann", policy)).toEqual({ rejected: [] })
    expect(await DB.db.collection("ps_made").findOne({ _id: oid(a) })).toMatchObject({ code: "c1", money: "USD", ref: "c1USD" })
    expect(made).toBe(1)
    expect(await upload([{ op: "PATCH", table: "ps_made", id: a, data: { code: null } }], "ann", policy)).toEqual({ rejected: [] })
    expect(await DB.db.collection("ps_made").findOne({ _id: oid(a) })).toMatchObject({ code: "c2", ref: "c2USD" })
    const wrong: SyncPolicy = () => ({ allow: true, transform: (doc) => ({ ...doc, ref: "x" }) })
    expect(await upload([{ op: "PUT", table: "ps_made", id: id(), data: { n: 1 } }], "ann", wrong)).toMatchObject({ rejected: [{ error: "not its own" }] })
  })

  it("asks the rules across fields about each value as it is stored: a default in a list, a transform that differs", async () => {
    let made = 0
    const line = v.object({ name: v.string(), key: v.string().default(() => `k${++made}`) })
    const shape = { lines: v.array(line), slug: v.string().transform((s) => `${s}-${++made}`), main: v.string().optional(), url: v.string().optional() }
    defineModel("ps_as_stored", v.object(shape).refine((r) => r.lines.some((l) => l.key === r.main), "main is no line").refine((r) => r.url === `/${r.slug}`, "not its url"), { sync: true })
    const policy: SyncPolicy = () => ({ allow: true, transform: (doc) => ({ ...doc, main: doc.lines[0].key, url: `/${doc.slug}` }) })
    const a = id()
    expect(await upload([{ op: "PUT", table: "ps_as_stored", id: a, data: { lines: '[{"name":"a"}]', slug: "s" } }], "ann", policy)).toEqual({ rejected: [] })
    const stored = await DB.db.collection("ps_as_stored").findOne({ _id: oid(a) })
    expect([stored!.main, stored!.url]).toEqual([stored!.lines[0].key, `/${stored!.slug}`])
    const plain = { url: "/wrong" }
    expect(await upload([{ op: "PATCH", table: "ps_as_stored", id: a, data: plain }], "ann", () => ({ allow: true }))).toMatchObject({ rejected: [{ error: "not its url" }] })
  })

  it("asks the rules across fields about a field the edit leaves alone as it is stored, not transformed again", async () => {
    defineModel("ps_cents", v.object({ price: v.number().transform((n) => n * 100), budget: v.number() }).refine((r) => r.price <= r.budget, "over budget"), { sync: true })
    const [a, b] = [id(), id()]
    const send = (op: "PUT" | "PATCH", row: string, data: any) => upload([{ op, table: "ps_cents", id: row, data }], "ann", () => ({ allow: true }))
    expect(await send("PUT", a, { price: 5, budget: 60000 })).toEqual({ rejected: [] })
    expect(await send("PATCH", a, { budget: 1000 })).toEqual({ rejected: [] })
    expect(await send("PUT", b, { price: 5, budget: 1000 })).toEqual({ rejected: [] })
    expect(await send("PATCH", b, { budget: 100 })).toMatchObject({ rejected: [{ error: "over budget" }] })
  })

  it("fills in for those rules the default that a stored object lacks", async () => {
    const shape = { status: v.string(), n: v.number(), opts: v.object({ max: v.int().default(10) }), list: v.array(v.object({ k: v.int().default(1) })) }
    defineModel("ps_nested_default", v.object(shape).refine((r) => r.status !== "open" || r.opts.max > 0, "needs max").refine((r) => r.n <= r.opts.max && r.list[0].k === 1, "over max"), { sync: true })
    const a = id()
    await DB.connect()
    await DB.db.collection("ps_nested_default").insertOne({ _id: oid(a), status: "closed", n: 1, opts: {}, list: [{}], createdAt: 1, updatedAt: 1, deletedAt: null })
    const send = (data: any) => upload([{ op: "PATCH", table: "ps_nested_default", id: a, data }], "ann", () => ({ allow: true }))
    expect(await send({ status: "open" })).toEqual({ rejected: [] })
    expect(await send({ n: 20 })).toMatchObject({ rejected: [{ error: "over max" }] })
    expect((await DB.db.collection("ps_nested_default").findOne({ _id: oid(a) }))!.opts).toEqual({})
    // The field that is edited too: with its default, the row did not break the rule before.
    expect(await send({ opts: '{"max":0}' })).toMatchObject({ rejected: [{ error: expect.stringMatching(/needs max|over max/) }] })
  })

  it("stores what a transform changes on a delete, together with the delete", async () => {
    defineModel("ps_deleted_by", v.object({ t: v.string(), deletedBy: v.string().max(5).optional() }), { sync: true, clientFields: ["t"] })
    const a = id()
    const send = (op: "PUT" | "DELETE", by: string) => upload([{ op, table: "ps_deleted_by", id: a, data: op === "PUT" ? { t: "a" } : undefined }], "ann", () => ({ allow: true, filter: { deletedAt: null }, transform: (r) => (r._deleted ? { ...r, deletedBy: by } : r) }))
    expect(await send("PUT", "ann")).toEqual({ rejected: [] })
    expect(await send("DELETE", "far too long")).toMatchObject({ rejected: [{ error: expect.stringMatching(/deletedBy/) }] })
    expect(await DB.db.collection("ps_deleted_by").findOne({ _id: oid(a) })).toMatchObject({ deletedAt: null })
    expect(await send("DELETE", "ann")).toEqual({ rejected: [] })
    const row = (await DB.db.collection("ps_deleted_by").findOne({ _id: oid(a) }))!
    expect(row).toMatchObject({ t: "a", deletedBy: "ann", deletedAt: expect.any(Number) })
    expect(row).not.toHaveProperty("_deleted")
  })

  it("does not ask a field's own check about a stored value that the edit leaves alone", async () => {
    const asked: string[] = []
    const free = async (value: unknown) => !!asked.push(String(value))
    defineModel("ps_left_alone", v.object({ title: v.string(), email: v.string().refine(free), at: v.date().default(new Date(0)).refine(free) }), { sync: true })
    const a = id()
    const send = (op: "PUT" | "PATCH", data: any) => upload([{ op, table: "ps_left_alone", id: a, data }], "ann", () => ({ allow: true }))
    expect(await send("PUT", { title: "a", email: "e" })).toEqual({ rejected: [] })
    const before = asked.length
    expect(await send("PATCH", { title: "b" })).toEqual({ rejected: [] })
    expect(asked.length).toBe(before)
    expect(await send("PATCH", { email: "f" })).toEqual({ rejected: [] })
    expect(asked.at(-1)).toBe("f")
  })

  it("refuses a write whose transform returns no row, a delete too", async () => {
    defineModel("ps_no_row", v.object({ t: v.string() }), { sync: true })
    const a = id()
    const send = (op: UploadOp["op"], answer: any, t = "a") => upload([{ op, table: "ps_no_row", id: a, data: { t } }], "ann", () => ({ allow: true, transform: () => answer }))
    expect(await send("PUT", undefined)).toEqual({ rejected: [] })
    for (const [op, answer] of [["PATCH", true], ["PATCH", [1]], ["DELETE", false]] as const) expect((await send(op, answer, "b")).rejected).toMatchObject([{ error: expect.stringMatching(/transform must return the row/) }])
    expect(await DB.db.collection("ps_no_row").findOne({ _id: oid(a) })).toMatchObject({ t: "a", deletedAt: null })
  })

  it("refuses a row longer than PowerSync sends, which it would take from every device", async () => {
    defineModel("ps_longer", v.object({ t: v.string(), l: v.array(v.string()).default([]), own: v.string().optional() }), { sync: true, clientFields: ["t", "l"] })
    const [a, rows] = [id(), DB.db.collection<any>("ps_longer")]
    const send = (op: UploadOp["op"], data: any, own?: string) => upload([{ op, table: "ps_longer", id: a, data }], "ann", () => ({ allow: true, transform: (r) => ({ ...r, ...(own && { own }) }) }))
    const MB = 1024 * 1024
    expect((await send("PUT", { t: "x".repeat(15.5 * MB) })).rejected).toMatchObject([{ error: "Too long to sync" }])
    expect(await send("PUT", { t: "x".repeat(9 * MB) }, "y".repeat(5 * MB))).toEqual({ rejected: [] })
    expect((await send("PATCH", { l: JSON.stringify(["x".repeat(6.5 * MB)]) })).rejected).toMatchObject([{ error: "Too long to sync" }])
    expect((await rows.findOne({ _id: oid(a) })).l).toEqual([])
    expect(await send("PATCH", { t: "short" })).toEqual({ rejected: [] })
    // Bytes are not in what it sends.
    defineModel("ps_long_bytes", v.object({ t: v.string(), b: v.any(), o: v.any() }), { sync: true })
    const bytes = Buffer.alloc(5 * MB, 200)
    const b = id()
    const withBytes = (op: UploadOp["op"], data: any) => upload([{ op, table: "ps_long_bytes", id: b, data }], "ann", () => ({ allow: true, transform: (r) => (op === "PUT" ? { ...r, b: bytes, o: { in: [bytes] } } : r) }))
    expect(await withBytes("PUT", { t: "a" })).toEqual({ rejected: [] })
    expect(await withBytes("PATCH", { t: "b" })).toEqual({ rejected: [] })
    expect((await withBytes("PATCH", { b: "{}" })).rejected).toMatchObject([{ error: expect.stringMatching(/^b: .*bytes/) }])
  })

  it("stores bytes that a schema or a transform makes as bytes", async () => {
    defineModel("ps_bytes", v.object({ b: v.string().transform((s) => Buffer.from(s, "base64")), h: v.instanceof(Uint8Array).optional(), m: v.any() }), { sync: true, clientFields: ["b"] })
    const a = id()
    let shown: unknown
    const policy: SyncPolicy = () => ({ allow: true, transform: (doc) => ((shown = doc.b), { ...doc, h: Buffer.from("abc"), m: new Map([["k", 1]]) }) })
    expect(await upload([{ op: "PUT", table: "ps_bytes", id: a, data: { b: "AQID" } }], "ann", policy)).toEqual({ rejected: [] })
    expect(Buffer.isBuffer(shown)).toBe(true)
    const row = (await DB.db.collection("ps_bytes").findOne({ _id: oid(a) }))!
    expect([row.b.toString("base64"), row.h.toString("base64"), row.m]).toEqual(["AQID", "YWJj", { k: 1 }])
  })

  it("refuses JSON that poses as one of the driver's own values, which would hold the queue", async () => {
    defineModel("ps_posing", v.object({ any: v.any() }), { sync: true })
    const a = id()
    const write = (op: "PUT" | "PATCH", any: unknown): UploadOp => ({ op, table: "ps_posing", id: a, data: { any: JSON.stringify(any) } })
    expect(await upload([write("PUT", { x: 1 })], "ann", () => ({ allow: true }))).toEqual({ rejected: [] })
    for (const posing of [{ _bsontype: "Binary", sub_type: 0 }, { _bsontype: "Decimal128", toString: 1 }, { in: [{ _bsontype: "Double", valueOf: 1 }] }])
      expect((await upload([write("PATCH", posing)], "ann", () => ({ allow: true }))).rejected).toMatchObject([{ error: "any: not a value MongoDB can store" }])
  })

  it("finds a row whose _id is a UUID, which PowerSync sends as its text", async () => {
    defineModel("ps_stored_uuid", v.object({ t: v.string() }), { sync: true })
    const rows = DB.db.collection<any>("ps_stored_uuid")
    const _id = new UUID()
    await rows.insertOne({ _id, t: "stored", createdAt: 1, updatedAt: 1, deletedAt: null })
    const write = (op: UploadOp["op"], data?: any): UploadOp => ({ op, table: "ps_stored_uuid", id: String(_id), data })
    expect(await upload([write("PATCH", { t: "edited" }), write("DELETE")], "ann", () => ({ allow: true }))).toEqual({ rejected: [] })
    expect(await rows.find().toArray()).toMatchObject([{ t: "edited", deletedAt: expect.any(Number) }])
  })

  it("refuses what a schema makes a Set, which the driver stores as an empty object", async () => {
    defineModel("ps_set", v.object({ s: v.preprocess((x) => (Array.isArray(x) ? new Set(x) : x), v.set(v.string())) }), { sync: true })
    const { rejected } = await upload([{ op: "PUT", table: "ps_set", id: id(), data: { s: '["x"]' } }], "ann", () => ({ allow: true }))
    expect(rejected).toMatchObject([{ error: "s: not a value MongoDB can store" }])
  })

  it("measures what a schema makes a Map as the object it is stored as", async () => {
    defineModel("ps_map", v.object({ any: v.any().transform((o) => new Map(Object.entries(o))) }), { sync: true })
    const write = (value: unknown): UploadOp => ({ op: "PUT", table: "ps_map", id: id(), data: { any: JSON.stringify(value) } })
    expect(await upload([write({ s: "short" })], "ann", () => ({ allow: true }))).toEqual({ rejected: [] })
    expect((await upload([write({ s: "x".repeat(15.5 * 1024 * 1024) })], "ann", () => ({ allow: true }))).rejected).toMatchObject([{ error: "Too long to sync" }])
  })

  it("stores a new row of a strict schema without the field that a transform adds and it does not name", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {})
    defineModel("ps_strict", v.strictObject({ t: v.string() }), { sync: true })
    const a = id()
    expect(await upload([{ op: "PUT", table: "ps_strict", id: a, data: { t: "a" } }], "ann", () => ({ allow: true, transform: (doc) => ({ ...doc, ownerId: "ann" }) }))).toEqual({ rejected: [] })
    expect(await DB.db.collection("ps_strict").findOne({ _id: oid(a) })).toEqual({ _id: oid(a), t: "a", createdAt: expect.any(Number), updatedAt: expect.any(Number), deletedAt: null })
  })

  it("says so when a transform adds a field that the schema does not name, and so does not store", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    defineModel("ps_unnamed", v.object({ t: v.string() }), { sync: true })
    const a = id()
    const policy: SyncPolicy = () => ({ allow: true, transform: (doc) => ({ ...doc, ownerId: "ann" }) })
    for (const t of ["a", "b"]) await upload([{ op: "PUT", table: "ps_unnamed", id: a, data: { t } }, { op: "PATCH", table: "ps_unnamed", id: a, data: { t } }], "ann", policy)
    const said = warn.mock.calls.filter(([line]) => String(line).includes("ps_unnamed"))
    expect(said).toHaveLength(1)
    expect(said[0][0]).toMatch(/"ownerId"/)
    // One that another door stored is no news.
    await DB.db.collection("ps_unnamed").updateOne({ _id: oid(a) }, { $set: { old: 1 } })
    await upload([{ op: "PATCH", table: "ps_unnamed", id: a, data: { t: "c" } }], "ann", () => ({ allow: true, transform: (doc) => ({ ...doc }) }))
    expect(warn.mock.calls.filter(([line]) => String(line).includes("ps_unnamed"))).toHaveLength(1)
  })

  it("refuses the write for another library's error, whose code is one that MongoDB has too", async () => {
    const denied: SyncPolicy = () => ({ allow: true, transform: () => { throw Object.assign(new Error("PERMISSION_DENIED"), { code: 7 }) } })
    expect(await upload([put(id(), {})], "ann", denied)).toMatchObject({ rejected: [{ error: "PERMISSION_DENIED" }] })
    const down: SyncPolicy = () => ({ allow: true, transform: () => { throw new MongoServerError({ message: "no primary", code: 10107 }) } })
    await expect(upload([put(id(), {})], "ann", down)).rejects.toThrow("no primary")
  })

  it("may supply what the device did not send: a default under the row, or a value the schema throws without", async () => {
    defineModel("ps_supplied", v.object({ title: v.string(), role: v.string().optional(), level: v.string().optional(), rank: v.string(), exact: v.string().exactOptional(), owner: v.preprocess((o: any) => o.trim(), v.string()) }), { sync: true, clientFields: ["title", "level", "rank", "exact"] })
    const syncPolicy: SyncPolicy = () => ({ allow: true, transform: (doc) => ({ role: "user", level: "low", rank: "new", ...doc, owner: "ann" }) })
    const a = id()
    const sent = (rowId: string, policy: SyncPolicy) => applyUpload({ ops: [{ op: "PUT", table: "ps_supplied", id: rowId, data: { title: "t" } }], syncPolicy: policy, headers: {} })
    expect(await sent(a, syncPolicy)).toEqual({ rejected: [] })
    expect(await DB.db.collection<any>("ps_supplied").findOne({ _id: oid(a) })).toMatchObject({ title: "t", role: "user", level: "low", rank: "new", owner: "ann" })
    expect((await sent(id(), () => ({ allow: true }))).rejected).toHaveLength(1)
    await DB.db.collection<any>("ps_supplied").updateOne({ _id: oid(a) }, { $set: { exact: "e" } })
    expect(await applyUpload({ ops: [{ op: "PATCH", table: "ps_supplied", id: a, data: { exact: null } }], syncPolicy, headers: {} })).toEqual({ rejected: [] })
    expect(await DB.db.collection<any>("ps_supplied").findOne({ _id: oid(a) })).not.toHaveProperty("exact")
    expect((await applyUpload({ ops: [{ op: "PATCH", table: "ps_supplied", id: a, data: { rank: null } }], syncPolicy: () => ({ allow: true }), headers: {} })).rejected).toHaveLength(1)
  })

  it("sees what the schema makes of a field left out, though it refuses a null", async () => {
    defineModel("ps_made", v.object({ level: v.preprocess((x) => (x === undefined ? "admin" : x), v.string()), any: v.union([v.string(), v.number()]).default("admin") }), { sync: true })
    for (const [data, veto] of [[{ any: "1" }, "level"], [{ level: "a", any: "null" }, "any"]] as const) {
      const syncPolicy: SyncPolicy = () => ({ allow: true, transform: (doc) => { if (doc[veto] === "admin") throw new Error("vetoed") } })
      expect((await applyUpload({ ops: [{ op: "PUT", table: "ps_made", id: id(), data }], syncPolicy, headers: {} })).rejected).toMatchObject([{ error: "vetoed" }])
    }
  })

  it("may leave a key undefined, and what the device cleared beside it is cleared", async () => {
    defineModel("ps_tidied", v.object({ place: v.object({ city: v.string(), zip: v.string().optional(), note: v.string().optional() }) }), { sync: true })
    const syncPolicy: SyncPolicy = () => ({ allow: true, transform: (doc) => ({ ...doc, place: { ...doc.place, note: doc.place.note?.trim() } }) })
    const [a, rows] = [id(), DB.db.collection<any>("ps_tidied")]
    for (const [op, place] of [["PUT", '{"city":"a","zip":"1","note":null}'], ["PATCH", '{"city":"a","zip":null,"note":null}']] as const) {
      expect(await applyUpload({ ops: [{ op, table: "ps_tidied", id: a, data: { place } }], syncPolicy, headers: {} })).toEqual({ rejected: [] })
    }
    expect((await rows.findOne({ _id: oid(a) })).place).toEqual({ city: "a" })
  })

  it("sees the row as it will be stored, on a partial update and a delete too, and may refuse or change it", async () => {
    const a = id()
    const seen: any[] = []
    const policy: SyncPolicy = () => ({
      allow: true,
      transform: (doc, existing) => {
        seen.push([doc.title, doc._deleted, existing?.title])
        if (doc.title === "no") throw new Error("not that title")
        return { ...doc, risk: "checked" }
      },
    })
    const stamps: number[][] = []
    const dated: SyncPolicy = () => ({ allow: true, transform: (doc) => void stamps.push([doc.createdAt, doc.updatedAt]) })
    const [b, start] = [id(), Date.now()]
    await upload([put(b, { title: "dated" }), patch(b, { count: 2 })], "ann", dated)
    const { createdAt } = await raw().findOne({ _id: oid(b) })
    expect(stamps[0].every((stamp) => stamp >= start && stamp <= Date.now())).toBe(true)
    expect(stamps[1][0]).toBe(createdAt)
    expect(stamps[1][1]).toBeGreaterThanOrEqual(createdAt)
    // As a web client's push takes it: one that returns nothing has changed the row it was given.
    const inPlace: SyncPolicy = () => ({ allow: true, transform: (doc) => void (doc.userId = "ann") })
    const c = id()
    expect(await upload([put(c, { userId: "mallory" })], "ann", inPlace)).toEqual({ rejected: [] })
    expect(await raw().findOne({ _id: oid(c) })).toMatchObject({ title: "t", userId: "ann" })
    expect(await upload([patch(c, { userId: "mallory", count: 4 })], "ann", inPlace)).toEqual({ rejected: [] })
    expect(await raw().findOne({ _id: oid(c) })).toMatchObject({ userId: "ann", count: 4 })
    const { rejected } = await upload([put(a, { title: "one" }), patch(a, { count: 2 }), patch(a, { title: "no" }), del(a)], "ann", policy)
    expect(seen).toEqual([["one", false, undefined], ["one", false, "one"], ["no", false, "one"], ["one", true, "one"]])
    expect(rejected).toMatchObject([{ index: 2, error: "not that title" }])
    expect(await raw().findOne({ _id: oid(a) })).toMatchObject({ title: "one", count: 2, risk: "checked" })
  })
})

describe("the handler", () => {
  const key = generatePowerSyncKey()
  const handler = (syncPolicy: SyncPolicy = mine) =>
    createPowerSyncHandler({
      authenticate: (headers) => (headers.user ? { userId: String(headers.user), claims: { org: "o1", sub: "forged" } } : null),
      syncPolicy,
      key: JSON.stringify(key),
      audience: "powersync",
    })
  const post = (action: string, body: any = {}, headers: any = { user: "ann" }) =>
    new Request(`http://x/api/powersync/${action}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) })

  it("answers only the person whose device it is, whoever the app is signed in as by then", async () => {
    const a = id()
    const sent = (action: string, device: string) => handler()(post(action, { ops: [put(a, {})] }, { user: "ann", "x-mogobase-user": Buffer.from(device).toString("hex") }))
    for (const action of ["token", "upload"]) expect((await sent(action, "bob")).status).toBe(401)
    expect(await raw().findOne({ _id: oid(a) })).toBeNull()
    for (const action of ["token", "upload"]) expect((await sent(action, "ann")).status).toBe(200)
  })

  it("holds the queue for a model this process has not loaded, and for a database that was busy", async () => {
    const a = id()
    const ops = [put(a, {}), { op: "PUT", table: "ps_not_loaded", id: id(), data: {} }]
    expect((await handler()(post("upload", { ops }))).status).toBe(503)
    // Nor the writes before it: each retry would store them again, over what others wrote since.
    expect(await raw().findOne({ _id: oid(a) })).toBeNull()
    const busy: SyncPolicy = () => ({ allow: true, transform: () => { throw Object.assign(new Error("Timed out while checking out a connection"), { name: "MongoWaitQueueTimeoutError" }) } })
    expect((await handler(busy)(post("upload", { ops: [put(id(), {})] }))).status).toBe(503)
    const refused: SyncPolicy = () => ({ allow: true, transform: async () => { await raw().insertOne({ _id: "taken" as any }); await raw().insertOne({ _id: "taken" as any }) } })
    expect(await (await handler(refused)(post("upload", { ops: [put(id(), {})] }))).json()).toMatchObject({ rejected: [{ index: 0 }] })
  })

  it("signs a token its public key verifies, for who is asking, and publishes no private part", async () => {
    const { token } = await (await handler()(post("token"))).json()
    const { keys } = await (await handler()(new Request("http://x/api/powersync/jwks"))).json()
    expect(Object.keys(keys[0]).sort()).toEqual(["alg", "crv", "kid", "kty", "use", "x", "y"])
    const [head, body, signature] = token.split(".")
    const ok = verify("sha256", Buffer.from(`${head}.${body}`), { key: createPublicKey({ key: keys[0], format: "jwk" }), dsaEncoding: "ieee-p1363" }, Buffer.from(signature, "base64url"))
    expect(ok).toBe(true)
    expect(JSON.parse(Buffer.from(head, "base64url").toString())).toMatchObject({ alg: "ES256", kid: key.kid })
    const claims = JSON.parse(Buffer.from(body, "base64url").toString())
    expect(claims).toMatchObject({ sub: "ann", org: "o1", aud: "powersync" })
    expect(claims.exp - claims.iat).toBe(300)
  })

  it("answers 401 to nobody, and stores nothing", async () => {
    const op = put(id(), {})
    for (const [action, body] of [["token", {}], ["upload", { ops: [op] }]] as const) expect((await handler()(post(action, body, {}))).status).toBe(401)
    expect(await raw().countDocuments()).toBe(0)
    expect(await (await handler()(post("upload", { ops: [op] }))).json()).toEqual({ rejected: [] })
    expect(await raw().countDocuments()).toBe(1)
  })

  it("answers 503, not a rejection, when a retry may store the write", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {})
    vi.spyOn(console, "error").mockImplementation(() => {})
    const down: SyncPolicy = () => {
      throw new Error("session store down")
    }
    expect((await handler(down)(post("upload", { ops: [put(id(), {})] }))).status).toBe(503)
    const lost: SyncPolicy = () => ({
      allow: true,
      transform: () => {
        throw Object.assign(new Error("no primary"), { name: "MongoServerSelectionError" })
      },
    })
    expect((await handler(lost)(post("upload", { ops: [put(id(), {})] }))).status).toBe(503)
  })

  it("answers 503 to a model no client can have: the server's mistake drops nobody's write", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    defineModel("ps_mistake", v.object({ t: v.string(), "a.b": v.string().optional() }), { sync: true })
    const op = { op: "PUT", table: "ps_mistake", id: id(), data: { t: "x" } }
    expect((await handler(() => ({ allow: true }))(post("upload", { ops: [op] }))).status).toBe(503)
  })

  it("answers 413 to a body that was cut on its way: the client splits it, where any other answer has it sent again for good", async () => {
    const cut = new Request("http://x/api/powersync/upload", { method: "POST", headers: { "content-type": "application/json", user: "ann" }, body: '{"ops":[{"op":"PUT","ta' })
    expect((await handler()(cut)).status).toBe(413)
    expect((await handler()(post("upload", { ops: "none" }))).status).toBe(400)
  })

  it("refuses a value too long once it is BSON, though short as JSON", async () => {
    defineModel("ps_long", v.object({ any: v.any() }), { sync: true })
    const any = JSON.stringify(Array(2_000_000).fill(1))
    const answer = await handler(() => ({ allow: true }))(post("upload", { ops: [{ op: "PUT", table: "ps_long", id: id(), data: { any } }] }))
    expect((await answer.json()).rejected).toMatchObject([{ error: expect.stringMatching(/^Not a value MongoDB can store/) }])
  })

  it("answers 503 where there is no policy, or it forgot the model: the server is at fault, not the write", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    vi.spyOn(console, "warn").mockImplementation(() => {})
    for (const policy of [null, () => undefined] as any[]) expect((await handler(policy)(post("upload", { ops: [put(id(), {})] }))).status).toBe(503)
    const refused = await handler(() => ({ allow: false }))(post("upload", { ops: [put(id(), {})] }))
    expect(await refused.json()).toMatchObject({ rejected: [{ error: "Forbidden" }] })
  })

  it("asks the policy of every model before it stores a write: a retry would store the first ones over what others wrote since", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {})
    defineModel("ps_forgotten", v.object({ t: v.string() }), { sync: true })
    const a = id()
    await upload([put(a, { title: "first" })])
    const forgetful: SyncPolicy = ({ model }) => (model === "ps_forgotten" ? (undefined as any) : { allow: true })
    await expect(upload([patch(a, { title: "device" }), { op: "PUT", table: "ps_forgotten", id: id(), data: { t: "x" } }], "ann", forgetful)).rejects.toThrow(/policy/)
    expect(await raw().findOne({ _id: oid(a) })).toMatchObject({ title: "first" })
  })

  it("asks the policy with what the upload's earlier writes stored: a new list, and then its items", async () => {
    defineModel("ps_items", v.object({ listId: v.string() }), { sync: true })
    // The usual policy of a shared list: the rows of the lists this person has.
    const ofMyLists: SyncPolicy = async ({ model, headers }) => {
      if (model !== "ps_items") return { allow: true }
      const mine = await raw().find({ userId: headers.get("user") }).toArray()
      return { allow: true, filter: { listId: { $in: mine.map((list) => String(list._id)) } } }
    }
    const [a, b] = [id(), id()]
    const item = (listId: string): UploadOp => ({ op: "PUT", table: "ps_items", id: id(), data: { listId } })
    expect(await upload([put(a, {}), item(a), put(b, {}), item(b)], "ann", ofMyLists)).toEqual({ rejected: [] })
    expect((await upload([item(id())], "ann", ofMyLists)).rejected).toMatchObject([{ error: "Forbidden" }])
  })

  it("stores nothing of an upload with a model no client can have", async () => {
    defineModel("ps_unusable", v.object({ "a b": v.string() }), { sync: true })
    const a = id()
    await upload([put(a, { title: "first" })])
    await expect(upload([patch(a, { title: "device" }), { op: "PUT", table: "ps_unusable", id: id(), data: {} }], "ann", () => ({ allow: true }))).rejects.toThrow()
    expect(await raw().findOne({ _id: oid(a) })).toMatchObject({ title: "first" })
  })

  it("names no other collection where the app's own write in a transform is refused", async () => {
    const audit = DB.db.collection<any>("ps_audit")
    await audit.insertOne({ _id: "taken" })
    const { rejected } = await upload([put(id(), {})], "ann", () => ({ allow: true, transform: () => audit.insertOne({ _id: "taken" }) }))
    expect(rejected).toMatchObject([{ error: "Already taken: _id" }])
    // A bulk write's error does not say which key.
    const many = await upload([put(id(), {})], "ann", () => ({ allow: true, transform: () => audit.insertMany([{ _id: "taken" }]) }))
    expect(many.rejected).toMatchObject([{ error: "Already taken" }])
  })

  it("refuses a write whose data is no object, which would be answered as stored", async () => {
    const a = id()
    await upload([put(a, {})])
    for (const data of ["abc", [1], 5] as any[]) expect((await upload([patch(a, data)])).rejected).toMatchObject([{ error: "Invalid write" }])
    expect((await upload([patch(a, null), { op: "DELETE", table: MODEL, id: a }])).rejected).toEqual([])
  })

  it("refuses an id of any length a row's own has no need of", async () => {
    expect((await upload([put("x".repeat(513), {})])).rejected).toMatchObject([{ error: "Invalid write" }])
  })

  it("answers 503 to a policy whose filter MongoDB does not take: the write is not at fault", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    const a = id()
    await upload([put(a, {})])
    const broken = handler(() => ({ allow: true, filter: { userId: { $in: undefined } } }))
    for (const op of [patch(a, { title: "x" }), put(id(), {})]) expect((await broken(post("upload", { ops: [op] }))).status).toBe(503)
  })

  it("refuses a value nested deeper than PowerSync's service reads: it would stop there, for everybody", async () => {
    defineModel("ps_deep", v.object({ any: v.any(), t: v.string().optional() }), { sync: true })
    const deep = (levels: number) => '{"a":'.repeat(levels - 1) + "[]" + "}".repeat(levels - 1)
    const [a, sent] = [id(), (op: string, rowId: string, any: string) => handler(() => ({ allow: true }))(post("upload", { ops: [{ op, table: "ps_deep", id: rowId, data: { any } }] })).then((r) => r.json())]
    expect(await sent("PUT", a, deep(20))).toEqual({ rejected: [] })
    for (const [op, rowId] of [["PUT", id()], ["PATCH", a]]) expect((await sent(op, rowId, deep(21))).rejected).toMatchObject([{ error: "any: nested more than 20 levels deep" }])
  })

  it("refuses a value the driver cannot write down, rather than hold the queue with it", async () => {
    const { rejected } = await (await handler()(post("upload", { ops: [put(id(), { price: "0." + "3".repeat(38) })] }))).json()
    expect(rejected).toMatchObject([{ error: expect.stringMatching(/^Not a value MongoDB can store/) }])
  })

  it("answers 503 to an upload that lost its body on the way: a 413 would have the device drop its writes", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    const headers = { "content-type": "application/json", user: "ann" }
    for (const body of [undefined, ""]) expect((await handler()(new Request("http://x/api/powersync/upload", { method: "POST", headers, body }))).status).toBe(503)
    expect((await handler()(new Request("http://x/api/powersync/upload", { method: "POST", headers, body: `{"ops":[{"op"` }))).status).toBe(413)
  })

  it("logs nothing of a key it cannot read", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {})
    for (const broken of [`{"crv":"P-256","kid":"k","d":SECRET}`, JSON.stringify({ kty: "EC", crv: "P-256", kid: "k", d: "SECRET", x: "a", y: "b" })]) {
      logged.mockClear()
      const handle = createPowerSyncHandler({ authenticate: () => null, syncPolicy: mine, audience: "powersync", key: broken })
      expect((await handle(new Request("http://x/api/powersync/jwks"))).status).toBe(503)
      const lines = logged.mock.calls.flat().map((part) => (part instanceof Error ? String(part.stack) + String(part.cause) : String(part))).join()
      expect(lines).toContain("generatePowerSyncKey")
      expect(lines).not.toContain("SECR")
    }
  })

  it("reads its key on the first request, and keeps a token within what PowerSync takes", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    vi.spyOn(console, "warn").mockImplementation(() => {})
    const options = { authenticate: () => ({ userId: "ann" }), syncPolicy: mine, audience: "powersync" }
    const keyless = createPowerSyncHandler({ ...options, key: undefined as any })
    expect((await keyless(new Request("http://x/api/powersync/jwks"))).status).toBe(503)
    for (const [tokenSeconds, lasts] of [[NaN, 300], [90_000, 86_400]]) {
      const { token } = await (await createPowerSyncHandler({ ...options, key, tokenSeconds })(post("token"))).json()
      const claims = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString())
      expect(claims.exp - claims.iat).toBe(lasts)
    }
  })

  it("answers 503 when the database fails over during the write, and refuses one it will never take", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    const op = put(id(), {})
    const failing = (code: number) => vi.spyOn(Collection.prototype, "insertOne").mockRejectedValueOnce(new MongoServerError({ message: "refused", code }))
    failing(10107) // NotWritablePrimary
    expect((await handler()(post("upload", { ops: [op] }))).status).toBe(503)
    failing(8000) // Atlas: over its quota
    expect((await handler()(post("upload", { ops: [op] }))).status).toBe(503)
    failing(121) // DocumentValidationFailure
    expect(await (await handler()(post("upload", { ops: [op] }))).json()).toMatchObject({ rejected: [{ id: op.id, error: "Refused by the database (121)" }] })
    expect(await (await handler()(post("upload", { ops: [op] }))).json()).toEqual({ rejected: [] })
    expect(await raw().countDocuments()).toBe(1)
  })
})
