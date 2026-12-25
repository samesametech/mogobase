// MongoPaging.find on a MongoDB collection: indexed range queries a page at a time, ordered as
// MongoDB sorts (null and missing equal, ties by _id), with mongo-cursor-pagination's answer and tokens.

import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest"
import { Decimal128, ObjectId, type Db, type MongoClient } from "mongodb"
import { connectTestMongo, getTestMongoUri } from "../helpers/mongo"
import DB from "@/db"
import { MongoPaging } from "@/runtime/paging"
import { defineModel } from "@/runtime/models"
import { mutation, query, runMutation, runQuery, v } from "@/server/handlers"

const DB_NAME = "mogobase_test_paging"
const ROWS = "paging_rows"
const PRICED = "paging_priced"
let client: MongoClient
let db: Db

beforeAll(async () => {
  process.env.MONGO_URI = getTestMongoUri()
  process.env.MONGO_DB = DB_NAME
  await DB.connect()
  ;({ client, db } = await connectTestMongo(DB_NAME))
  defineModel(PRICED, v.object({ name: v.string(), price: v.decimal128() }))
  mutation("pagingPricedAdd", {
    args: v.object({ prices: v.array(v.decimal128()) }),
    handler: ({ prices }, ctx) => ctx.db.model(PRICED).insertMany(prices.map((price) => ({ name: "long", price }))),
  })
  query("pagingPricedPage", {
    args: v.object({ limit: v.number(), next: v.string().optional() }),
    handler: (args, ctx) => MongoPaging.find(ctx.db.model(PRICED), { ...args, paginatedField: "price", sortAscending: true }),
  })
})

afterAll(async () => {
  await db.dropDatabase()
  await client.close()
  await DB.disconnect()
})

beforeEach(async () => {
  await db.collection(ROWS).deleteMany({})
  await db.collection(PRICED).deleteMany({})
})

const ids = (page: { results: any[] }) => page.results.map((r) => String(r._id))

/** Every page from the first, walking `next`, then back from the last, walking `previous`. */
async function walk(col: any, params: Record<string, unknown>) {
  const forward: string[][] = []
  let page = await MongoPaging.find(col, params as any)
  forward.push(ids(page))
  while (page.hasNext) {
    page = await MongoPaging.find(col, { ...params, next: page.next } as any)
    forward.push(ids(page))
  }
  const backward: string[][] = []
  while (page.hasPrevious) {
    page = await MongoPaging.find(col, { ...params, previous: page.previous } as any)
    backward.push(ids(page))
  }
  return { forward, backward }
}

// a..j: three ties at 3, two at 1, and null and missing values, which MongoDB sorts as one value, first.
const tied = [
  { _id: "a", n: 3 },
  { _id: "b", n: 1 },
  { _id: "c", n: null },
  { _id: "d" },
  { _id: "e", n: 3 },
  { _id: "f", n: 2 },
  { _id: "g", n: null },
  { _id: "h", n: 1 },
  { _id: "i" },
  { _id: "j", n: 3 },
]

describe("MongoPaging.find on a MongoDB collection", () => {
  it("pages by _id, newest first by default, with ObjectIds of the driver in use", async () => {
    const rows = Array.from({ length: 7 }, (_, i) => ({ _id: new ObjectId(), i }))
    await db.collection(ROWS).insertMany(rows)
    const newestFirst = rows.map((r) => String(r._id)).reverse()

    const { forward, backward } = await walk(db.collection(ROWS), { limit: 3 })

    expect(forward).toEqual([newestFirst.slice(0, 3), newestFirst.slice(3, 6), newestFirst.slice(6)])
    expect(backward).toEqual([newestFirst.slice(3, 6), newestFirst.slice(0, 3)])
  })

  it("answers hasNext and hasPrevious as mongo-cursor-pagination does", async () => {
    await db.collection(ROWS).insertMany(tied)
    const col = db.collection(ROWS)
    const params = { limit: 4, paginatedField: "n", sortAscending: true }

    const first = await MongoPaging.find(col, params)
    expect([first.hasPrevious, first.hasNext]).toEqual([false, true])
    const second = await MongoPaging.find(col, { ...params, next: first.next! })
    expect([second.hasPrevious, second.hasNext]).toEqual([true, true])
    const last = await MongoPaging.find(col, { ...params, next: second.next! })
    expect(ids(last)).toEqual(["e", "j"])
    expect([last.hasPrevious, last.hasNext]).toEqual([true, false])
    const back = await MongoPaging.find(col, { ...params, previous: last.previous! })
    expect(ids(back)).toEqual(["b", "h", "f", "a"])
    expect([back.hasPrevious, back.hasNext]).toEqual([true, true])
    const top = await MongoPaging.find(col, { ...params, previous: back.previous! })
    expect(ids(top)).toEqual(["c", "d", "g", "i"])
    expect([top.hasPrevious, top.hasNext]).toEqual([false, true])
  })

  it("pages a field with ties, nulls and missing values in MongoDB's order, each row once, both ways", async () => {
    await db.collection(ROWS).insertMany(tied)
    const col = db.collection(ROWS)

    const up = await walk(col, { limit: 3, paginatedField: "n", sortAscending: true })
    expect(up.forward).toEqual([["c", "d", "g"], ["i", "b", "h"], ["f", "a", "e"], ["j"]])
    expect(up.backward).toEqual([["f", "a", "e"], ["i", "b", "h"], ["c", "d", "g"]])

    const down = await walk(col, { limit: 3, paginatedField: "n" })
    expect(down.forward).toEqual([["j", "e", "a"], ["f", "h", "b"], ["i", "g", "d"], ["c"]])
    expect(down.backward).toEqual([["i", "g", "d"], ["f", "h", "b"], ["j", "e", "a"]])
  })

  it("sorts case-insensitively when asked", async () => {
    await db.collection(ROWS).insertMany([
      { _id: "1", s: "b" },
      { _id: "2", s: "A" },
      { _id: "3", s: "c" },
      { _id: "4", s: "B" },
      { _id: "5", s: "a" },
    ])
    const { forward, backward } = await walk(db.collection(ROWS), {
      limit: 2,
      paginatedField: "s",
      sortAscending: true,
      sortCaseInsensitive: true,
    })
    expect(forward).toEqual([["2", "5"], ["1", "4"], ["3"]])
    expect(backward).toEqual([["1", "4"], ["2", "5"]])
  })

  it("continues from mongo-cursor-pagination's own tokens", async () => {
    const id = (last: string) => new ObjectId(`65a1b2c3d4e5f60718293a${last}`)
    await db.collection(ROWS).insertMany([
      { _id: id("4a"), n: 42 },
      { _id: id("4b"), n: 42 },
      { _id: id("4c"), n: 42 },
      { _id: id("4d"), n: 41 },
      { _id: id("4e") },
      { _id: id("49") },
      { _id: id("48") },
    ])
    const col = db.collection(ROWS)
    // Made by mongo-cursor-pagination 9.1.1 for _id 65a1b2c3d4e5f60718293a4b: the _id alone, [42, _id], [undefined, _id].
    const byId = "eyIkb2lkIjoiNjVhMWIyYzNkNGU1ZjYwNzE4MjkzYTRiIn0"
    const pair = "WzQyLHsiJG9pZCI6IjY1YTFiMmMzZDRlNWY2MDcxODI5M2E0YiJ9XQ"
    const missing = "WyJfX21peG1heF9fdW5kZWZpbmVkX18iLHsiJG9pZCI6IjY1YTFiMmMzZDRlNWY2MDcxODI5M2E0YiJ9XQ"

    expect(ids(await MongoPaging.find(col, { limit: 10, next: byId }))).toEqual(["4a", "49", "48"].map((x) => String(id(x))))
    expect(ids(await MongoPaging.find(col, { limit: 10, paginatedField: "n", next: pair }))).toEqual(
      ["4a", "4d", "4e", "49", "48"].map((x) => String(id(x)))
    )
    expect(ids(await MongoPaging.find(col, { limit: 10, paginatedField: "n", next: missing }))).toEqual(
      ["49", "48"].map((x) => String(id(x)))
    )
  })

  it("reads a page by an index, not the whole collection", async () => {
    await db.collection(ROWS).insertMany(Array.from({ length: 200 }, (_, i) => ({ _id: `r${String(i).padStart(3, "0")}`, n: i % 7 })))
    await db.collection(ROWS).createIndex({ n: 1, _id: 1 })
    const col = db.collection(ROWS)
    const byField = { limit: 5, paginatedField: "n", sortAscending: true }
    const fieldPage = await MongoPaging.find(col, { ...byField, next: (await MongoPaging.find(col, byField)).next! })
    const idPage = await MongoPaging.find(col, { limit: 5 })

    await db.command({ profile: 2 })
    try {
      await MongoPaging.find(col, { ...byField, next: fieldPage.next! })
      await MongoPaging.find(col, { limit: 5, next: idPage.next! })
    } finally {
      await db.command({ profile: 0 })
    }
    const finds = await db.collection("system.profile").find({ ns: `${DB_NAME}.${ROWS}`, "command.find": ROWS }).toArray()
    await db.collection("system.profile").drop()
    expect(finds.map((f) => f.docsExamined)).toEqual([6, 6])
  })

  it("keeps a page's limit between 1 and 300, 50 when none is given", async () => {
    await db.collection(ROWS).insertMany(Array.from({ length: 320 }, (_, i) => ({ _id: `r${String(i).padStart(3, "0")}` })))
    const col = db.collection(ROWS)
    const count = async (limit: any) => (await MongoPaging.find(col, { limit })).results.length
    expect(await count(1000)).toBe(300)
    expect(await count(undefined)).toBe(50)
    expect(await count(Number.NaN)).toBe(50)
    expect(await count(0)).toBe(1)
    expect(await count(2.7)).toBe(2)
  })

  it("projects fields as MongoDB does, keeping what the cursor needs", async () => {
    await db.collection(ROWS).insertMany([
      { _id: "x", n: 1, title: "one", secret: "s1" },
      { _id: "y", n: 2, title: "two", secret: "s2" },
      { _id: "z", n: 3, title: "three", secret: "s3" },
    ])
    const col = db.collection(ROWS)
    const params = { limit: 2, paginatedField: "n", sortAscending: true }

    const included = await MongoPaging.find(col, { ...params, fields: { title: 1 } })
    expect(included.results).toEqual([{ _id: "x", title: "one" }, { _id: "y", title: "two" }])
    const rest = await MongoPaging.find(col, { ...params, fields: { title: 1 }, next: included.next! })
    expect(rest.results).toEqual([{ _id: "z", title: "three" }])

    const noId = await MongoPaging.find(col, { ...params, fields: { title: 1, _id: 0 } })
    expect(noId.results).toEqual([{ title: "one" }, { title: "two" }])
    expect(ids(await MongoPaging.find(col, { ...params, next: noId.next! }))).toEqual(["z"])

    const excluded = await MongoPaging.find(col, { ...params, fields: { secret: 0, n: 0 } })
    expect(excluded.results).toEqual([{ _id: "x", title: "one" }, { _id: "y", title: "two" }])
    expect(ids(await MongoPaging.find(col, { ...params, next: excluded.next! }))).toEqual(["z"])
  })

  it("projects a path under the paginated field, and still pages by the whole value", async () => {
    await db.collection(ROWS).insertMany([
      { _id: "x", author: { name: "a", secret: 1 } },
      { _id: "y", author: { name: "b", secret: 2 } },
      { _id: "z", author: { name: "c", secret: 3 } },
    ])
    const col = db.collection(ROWS)
    const params = { limit: 2, paginatedField: "author", sortAscending: true }

    const named = await MongoPaging.find(col, { ...params, fields: { "author.name": 1 } })
    expect(named.results).toEqual([{ _id: "x", author: { name: "a" } }, { _id: "y", author: { name: "b" } }])
    expect((await MongoPaging.find(col, { ...params, fields: { "author.name": 1 }, next: named.next! })).results).toEqual([
      { _id: "z", author: { name: "c" } },
    ])

    // Out of the rows only: a token carries the paged value whole (the handlers guide says so).
    const withoutSecret = await MongoPaging.find(col, { ...params, fields: { "author.secret": 0 } })
    expect(withoutSecret.results).toEqual([{ _id: "x", author: { name: "a" } }, { _id: "y", author: { name: "b" } }])
    expect((await MongoPaging.find(col, { ...params, fields: { "author.secret": 0 }, next: withoutSecret.next! })).results).toEqual([
      { _id: "z", author: { name: "c" } },
    ])
  })

  it("pages a v.decimal128() field by value through ctx.db, which reads it back as text", async () => {
    const prices = ["9.50", "100.00", "12.25", "0.75", "55.00"]
    await db.collection(PRICED).insertMany(prices.map((p, i) => ({ _id: `p${i}` as any, name: p, price: Decimal128.fromString(p) })))

    const pages: string[][] = []
    let page: any = await runQuery("pagingPricedPage", { limit: 2 }, { db: DB })
    pages.push(page.results.map((r: any) => r.price))
    while (page.hasNext) {
      page = await runQuery("pagingPricedPage", { limit: 2, next: page.next }, { db: DB })
      pages.push(page.results.map((r: any) => r.price))
    }
    expect(pages).toEqual([["0.75", "9.50"], ["12.25", "55.00"], ["100.00"]])
  })

  it("refuses a cursor of long decimals at once, which held the process up", async () => {
    const long = JSON.stringify([Array.from({ length: 100 }, () => ({ $numberDecimal: `${"0".repeat(6990)}.5` })), "x"]).replaceAll("$", "\\u0024")
    const began = performance.now()
    await expect(MongoPaging.find(db.collection(ROWS), { limit: 2, paginatedField: "n", next: Buffer.from(long).toString("base64url") })).rejects.toThrow(/cursor/)
    expect(performance.now() - began).toBeLessThan(1000)
  }, 30_000)

  // Made into text by EJSON.parse, a nest of lists held the process up. Unlike a time, that it was taken for its number shows it.
  it.each([{ $numberInt: [["5"]] }, { $numberDouble: ["5"] }, { $numberDecimal: ["5"] }, { $binary: { base64: "", subType: ["0"] } }, { $binary: { base64: { length: 1, 0: ["5"] }, subType: "0" } }])(
    "refuses a cursor with a list where a value belongs: %j",
    async (value) => {
      const next = Buffer.from(JSON.stringify([value, "x"])).toString("base64url")
      await expect(MongoPaging.find(db.collection(ROWS), { limit: 2, paginatedField: "n", next })).rejects.toThrow(/unreadable cursor/)
    }
  )

  it("goes on from a cursor whose value holds a list", async () => {
    await db.collection(ROWS).insertMany([1, 2, 3].map((k) => ({ _id: new ObjectId(), n: { tags: ["a", k] } })))
    const first: any = await MongoPaging.find(db.collection(ROWS), { limit: 1, paginatedField: "n" })
    const second: any = await MongoPaging.find(db.collection(ROWS), { limit: 1, paginatedField: "n", next: first.next })
    expect([first, second].map((page) => page.results[0].n.tags[1])).toEqual([3, 2])
  })

  it("refuses a list as a decimal in a handler's write, which was stored as its number", async () => {
    mutation("pagingPricedAny", { args: v.object({ price: v.any() }), handler: ({ price }, ctx) => ctx.db.model(PRICED).insertOne({ name: "any", price }) })
    await expect(runMutation("pagingPricedAny", { price: [["1"]] }, { db: DB })).rejects.toThrow(/Not a decimal/)
    await runMutation("pagingPricedAny", { price: 2.5 }, { db: DB })
    expect(await db.collection(PRICED).findOne({ name: "any" })).toMatchObject({ price: Decimal128.fromString("2.5") })
  })

  it("goes on from a cursor of any Decimal128, the longest spelling too", async () => {
    const values = [`-${"9".repeat(34)}E+6111`, "-1.5", "0", `1.${"2".repeat(33)}E-6000`, "7.25"].map((text) => Decimal128.fromString(text))
    await db.collection(ROWS).insertMany(values.map((n) => ({ _id: new ObjectId(), n })))
    const seen: string[] = []
    for (let next: any; ; ) {
      const page: any = await MongoPaging.find(db.collection(ROWS), { limit: 1, paginatedField: "n", next })
      seen.push(...page.results.map((row: any) => String(row.n)))
      if (!page.hasNext) break
      next = page.next
    }
    expect(seen.sort()).toEqual(values.map(String).sort())
  })

  it("calls a long decimal in a v.decimal128() field's cursor unreadable too", async () => {
    const next = Buffer.from(JSON.stringify(["1".repeat(250), "x"])).toString("base64url")
    await expect(runQuery("pagingPricedPage", { limit: 2, next }, { db: DB })).rejects.toThrow(/unreadable cursor/)
  })

  it("parses a handler's long decimals without holding the process up", async () => {
    const add = (prices: string[]) => runMutation("pagingPricedAdd", { prices }, { db: DB })
    const began = performance.now()
    await add(Array.from({ length: 100 }, () => `${"0".repeat(6900)}1.5`))
    expect(performance.now() - began).toBeLessThan(1000)
    expect(await db.collection(PRICED).countDocuments({ price: Decimal128.fromString("1.5") })).toBe(100)
    await expect(add(["1".repeat(250)])).rejects.toThrow(/Not a decimal/)
  }, 30_000)

  it("refuses a cursor it cannot read", async () => {
    await db.collection(ROWS).insertMany(tied)
    const col = db.collection(ROWS)
    await expect(MongoPaging.find(col, { limit: 2, next: "%%%" })).rejects.toThrow(/cursor/)
    const notAPair = Buffer.from(JSON.stringify(3)).toString("base64url")
    await expect(MongoPaging.find(col, { limit: 2, paginatedField: "n", next: notAPair })).rejects.toThrow(/cursor/)
  })

  // Last: a failure here takes ObjectId's methods from every later test in the file.
  it("takes off only the row's own fields, never a prototype's", async () => {
    await db.collection(ROWS).insertMany([{ _id: new ObjectId(), n: 1 }])
    const page = await MongoPaging.find(db.collection(ROWS), { limit: 2, fields: { "_id.__proto__.toHexString": 0 } as any })
    expect(page.results).toHaveLength(1)
    expect(typeof new ObjectId().toHexString).toBe("function")
  })
})
