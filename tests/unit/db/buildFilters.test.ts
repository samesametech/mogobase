import { describe, it, expect } from "vitest"
import buildFilters from "@/db/buildMongoFilters"
import { matches } from "@/runtime/filterMatcher"

const ROWS = [
  { _id: 1, org: "mine", owner: "me", status: "open", amount: 5, deletedAt: null },
  { _id: 2, org: "mine", owner: "you", status: "open", amount: 25, deletedAt: null },
  { _id: 3, org: "other", owner: "me", status: "done", amount: 25, deletedAt: null },
  { _id: 4, org: "other", owner: "you", status: "open", amount: 50, deletedAt: null },
]
const found = (filter: any, opts?: any) => ROWS.filter((row) => matches(row, buildFilters(filter, opts))).map((row) => row._id)

describe("buildFilters: every condition holds", () => {
  it.each([
    ["_ne", { org: "mine", org_ne: "zzz" }],
    ["_in", { org: "mine", org_in: ["mine", "other"] }],
    ["the app's key written last, the client's first", { ...{ org: "x", org_ne: "zzz" }, org: "mine" }],
    ["one operator from two keys", { org_eq: "mine", AND: [{ org_eq: "mine" }], org_in: ["other", "mine"], and: [{ org_in: ["mine"] }] }],
  ])("two conditions on one field: %s", (_what, filter) => {
    expect(found(filter)).toEqual([1, 2])
  })

  it("a list that names nothing is refused, as by MongoDB: it must not stand for every row", () => {
    expect(buildFilters({ OR: [] })).toEqual({ $or: [], deletedAt: null })
    expect(buildFilters({ OR: [{}] })).toEqual({ $or: [], deletedAt: null })
  })

  it("a key named __proto__ is a field no row has", () => {
    expect(found(JSON.parse('{ "org": "mine", "__proto__": { "x": 1 } }'))).toEqual([])
  })

  it("a range of two keys, in the shape it had", () => {
    expect(found({ amount_gte: 10, amount_lt: 50 })).toEqual([2, 3])
    expect(buildFilters({ amount_gte: 10, amount_lt: 50 })).toEqual({ amount: { $gte: 10, $lt: 50 }, deletedAt: null })
  })

  it("a list of lists is no pattern: MongoDB refuses it", () => {
    expect(buildFilters({ a_contains: [["x"]], b_regex: [["x"]], c_contains: ["x"], d_contains: [] })).toEqual({
      a: { $regex: [["x"]] },
      b: { $regex: [["x"]], $options: "i" },
      c: { $regex: ".*x.*" },
      d: { $regex: ".*.*" },
      deletedAt: null,
    })
  })

  it("a pattern keeps its own options", () => {
    expect(buildFilters({ name_contains: "# secret", name: { $options: "x" } })).toEqual({
      name: { $regex: ".*# secret.*" },
      $and: [{ name: { $options: "x" } }],
      deletedAt: null,
    })
  })

  it("an OR branch's conditions all hold in it", () => {
    expect(found({ OR: [{ owner: "me", status: "open" }] })).toEqual([1])
  })

  it("a client's or beside the app's OR", () => {
    expect(found({ OR: [{ org: "mine" }], or: [{ org: "nobody" }, { status_ne: "zzz" }] })).toEqual([1, 2])
  })

  it("AND twice, and AND beside a repeated field", () => {
    expect(found({ AND: [{ org: "mine" }], and: [{ owner: "me" }] })).toEqual([1])
    expect(found({ org: "mine", org_ne: "zzz", AND: [{ owner: "you" }] })).toEqual([2])
  })

  it("a branch reads its keys with the caller's options", () => {
    expect(buildFilters({ OR: [{ first_name: "a" }] }, { allowSnakeCase: true })).toEqual({ $or: [{ first_name: "a" }], deletedAt: null })
  })

  it("an OR branch left empty by blank values is left out, not a branch that matches every row", () => {
    expect(found({ org: "mine", OR: [{ owner: "" }, { owner: "me" }] })).toEqual([1])
    expect(found({ org: "mine", OR: [{ owner: "" }] })).toEqual([1, 2]) // nothing was asked
  })

  it("a deleted row stays out, whatever the caller asks", () => {
    expect(buildFilters({ deletedAt_ne: null })).toMatchObject({ deletedAt: null })
  })

  it("an operator is read at the end of the key only", () => {
    expect(buildFilters({ card_network: "visa" }, { allowSnakeCase: true })).toEqual({ card_network: "visa", deletedAt: null })
    expect(buildFilters({ billing_info: "x" }, { allowSnakeCase: true })).toEqual({ billing_info: "x", deletedAt: null })
  })

  it("the rest as before", () => {
    expect(buildFilters({ name: "a", empty: "", amount_between: [1, 2], mail_contains: "x", tag_regex: "^y", a_b: 1 })).toEqual({
      name: "a",
      amount: { $gte: 1, $lte: 2 },
      mail: { $regex: ".*x.*" },
      tag: { $regex: "^y", $options: "i" },
      "a.b": 1,
      deletedAt: null,
    })
    expect(buildFilters({ a_eq: 1, b_ne: 2, c_lte: 3, d_gte: 4, e_lt: 5, f_gt: 6, g_in: [7], h_all: [8], i_nin: [9] })).toEqual({
      a: { $eq: 1 }, b: { $ne: 2 }, c: { $lte: 3 }, d: { $gte: 4 }, e: { $lt: 5 }, f: { $gt: 6 }, g: { $in: [7] }, h: { $all: [8] }, i: { $nin: [9] }, deletedAt: null,
    })
    expect(buildFilters({ userId_id: "a".repeat(24) }, { coerceObjectId: false })).toEqual({ userId: "a".repeat(24), deletedAt: null })
    expect(buildFilters(undefined)).toEqual({ deletedAt: null })
  })
})
