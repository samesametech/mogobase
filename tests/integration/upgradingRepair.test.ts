// The commands of the upgrading guide that repair synced decimals and dates, run as an app's agent copies them.
import { readFileSync } from "fs"
import { Decimal128, type MongoClient } from "mongodb"
import { afterAll, beforeAll, expect, it } from "vitest"
import { cleanCollections, connectTestMongo } from "../helpers/mongo"

const guide = readFileSync(new URL("../../src/mcp/guides/upgrading.md", import.meta.url), "utf8")
const script = /```js\n(const stamp = [\s\S]*?)```/.exec(guide)![1].replace(/^db\./gm, "await db.")
const run = (db: any) => new (Object.getPrototypeOf(async () => {}).constructor)("db", script)(db)

let client: MongoClient
beforeAll(async () => void (client = (await connectTestMongo("mogobase_test_integration")).client))
afterAll(() => client.close())

it("converts what is a decimal or a date, alone and in lists, and leaves the rest as it is", async () => {
  const db = client.db("mogobase_test_integration")
  await cleanCollections(db, ["orders"])
  const decimals = ["12.50", "-0.10", "0", "0.00", "1.5E+10", "0." + "3".repeat(34), "-0.000" + "1".repeat(34), "9".repeat(34), "0".repeat(3000) + "7"]
  const others = ["NaN", "Infinity", "", "-", ".5", "1.2.3", "12 ", "abc", "9".repeat(35), "0".repeat(3000) + "x", "0".repeat(3000) + "1".repeat(35), "1".repeat(3000) + "x"]
  const D = Decimal128.fromString
  const kept = [{ price: { amount: "5" } }, { price: {} }, { price: null }, { due: "Room 5" }, { prices: "none", lines: "none" }, { prices: { a: 1 }, lines: { cost: "1" } }, { prices: [["1"]], lines: ["odd", { n: 1 }] }]
  const cases: [object, object][] = [
    ...others.map((price): [object, object] => [{ price }, { price }]),
    ...decimals.flatMap((t): [object, object][] => [[{ price: t }, { price: D(t) }], [{ price: { $numberDecimal: t } }, { price: D(t) }]]),
    ...kept.map((row): [object, object] => [row, row]),
    [{ due: "2026-12-24T10:00:00.123Z" }, { due: new Date("2026-12-24T10:00:00.123Z") }],
    [{ prices: ["1.5", { $numberDecimal: "2" }, "NaN", null] }, { prices: [D("1.5"), D("2"), "NaN", null] }],
    [{ lines: [{ cost: "1.50", n: 1 }, { cost: { $numberDecimal: "2.5" } }, { n: 3 }] }, { lines: [{ cost: D("1.50"), n: 1 }, { cost: D("2.5") }, { n: 3 }] }],
  ]
  await db.collection<any>("orders").insertMany(cases.map(([row], _id) => ({ _id, ...row })))
  const began = Date.now()
  await run({ orders: db.collection("orders") })
  // Clients pull a repaired row by its new stamp.
  const stamps = await db.collection("orders").find({ $or: [{ price: { $type: "decimal" } }, { due: { $type: "date" } }, { "prices.0": { $type: "decimal" } }, { "lines.0.cost": { $type: "decimal" } }] }).toArray()
  expect(stamps).toHaveLength(decimals.length * 2 + 3)
  for (const { updatedAt } of stamps) expect(Math.abs(updatedAt - began)).toBeLessThan(60_000)
  const rows = await db.collection("orders").find({}, { sort: { _id: 1 }, projection: { updatedAt: 0 } }).toArray()
  expect(rows).toEqual(cases.map(([, row], _id) => ({ _id, ...row })))
})
