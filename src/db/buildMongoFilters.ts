import { ObjectId } from "mongodb"
import { nestsLists } from "@/runtime/parseClientJson"
import { isPlainDocument } from "@/runtime/plainDocument"

const processValue = (value: any) => {
  if (value && typeof value.getMonth === "function") {
    return new Date(value).valueOf()
  }

  return value
}

const processKey = (key: string, opts: any) => {
  if (key === "_id") {
    return key
  }

  const { allowSnakeCase } = opts || {}

  if (!allowSnakeCase) {
    return key.replace(/_/g, ".")
  }

  return key
}

// What a key's ending asks of its field: { amount_gte: 20 } is { amount: { $gte: 20 } }.
const OPERATORS = new Map<string, (value: any) => any>([
  ["eq", (v) => ({ $eq: processValue(v) })],
  ["ne", (v) => ({ $ne: processValue(v) })],
  ["lte", (v) => ({ $lte: processValue(v) })],
  ["gte", (v) => ({ $gte: processValue(v) })],
  ["lt", (v) => ({ $lt: processValue(v) })],
  ["gt", (v) => ({ $gt: processValue(v) })],
  ["between", (v) => ({ $gte: processValue(v[0]), $lte: processValue(v[1]) })],
  ["in", (v) => ({ $in: processValue(v) })],
  ["nin", (v) => ({ $nin: processValue(v) })],
  ["all", (v) => ({ $all: v })],
  // A list of lists stays one, for MongoDB to refuse: a client's takes long to spell out.
  ["contains", (v) => ({ $regex: nestsLists(v) ? v : `.*${v}.*` })],
  ["regex", (v) => ({ $regex: nestsLists(v) ? v : `${v}`, $options: "i" })],
])

const isEmpty = (o: any) => Object.keys(o ?? {}).length === 0

// { OR: [{ email: "a", org: "b" }, { email: "c" }] }: each branch is a filter, all of whose conditions hold.
const processBranches = (operator: "$or" | "$and", branches: any, opts: any): [string, any] | undefined => {
  const given = Object.values(branches ?? {})
  const built = given.map((branch) => processFilter(branch, opts)).filter((branch) => !isEmpty(branch))
  // Every condition was left blank: none is asked. An empty list is MongoDB's to refuse.
  if (!built.length && given.some((branch) => !isEmpty(branch))) return undefined
  return [operator, built]
}

const processEntry = (key: string, value: any, opts: any): [string, any] | undefined => {
  if (value === "") return undefined // a search form's blank field
  if (key === "OR" || key === "or") return processBranches("$or", value, opts)
  if (key === "AND" || key === "and") return processBranches("$and", value, opts)
  if (key.endsWith("_id") && key.includes("Id")) {
    // { userId_id: "5f8d..." } is { userId: ObjectId(...) }; a string with coerceObjectId: false (e.g. RxDB)
    return [key.slice(0, -"_id".length), opts?.coerceObjectId === false ? value : new ObjectId(value)]
  }
  const at = key.lastIndexOf("_")
  const operator = at > 0 ? OPERATORS.get(key.slice(at + 1)) : undefined
  return operator ? [processKey(key.slice(0, at), opts), operator(value)] : [processKey(key, opts), processValue(value)]
}

const isOperators = (condition: any) =>
  isPlainDocument(condition) && !isEmpty(condition) && Object.keys(condition).every((k) => k.startsWith("$"))

const PATTERN_OPS = new Set(["$regex", "$options"]) // one's $options would change the other's $regex

// Every condition holds. A second one on a field goes into $and: in the first one's place, a key a
// client sent replaced the app's own.
const processFilter = (filter: any, opts?: any): any => {
  const fields = new Map<string, any>()
  const and: any[] = []

  for (const key in filter) {
    const entry = processEntry(key, filter[key], opts)
    if (!entry) continue
    const [field, condition] = entry
    const first = fields.get(field)
    if (field === "$and" && Array.isArray(condition) && Array.isArray(first)) fields.set(field, [...first, ...condition])
    else if (!fields.has(field)) fields.set(field, condition)
    else if (isOperators(first) && isOperators(condition) && !Object.keys(condition).some((op) => op in first || PATTERN_OPS.has(op))) {
      fields.set(field, { ...first, ...condition }) // a range: { $gte, $lt }
    } else and.push({ [field]: condition })
  }

  if (and.length) fields.set("$and", [...(fields.get("$and") ?? []), ...and])
  // fromEntries, not assignment: a key named __proto__ is a field like any other.
  return Object.fromEntries(fields)
}

export default (filter: any, opts?: any): any => {
  const newFilters = processFilter(filter, opts)
  return { ...newFilters, deletedAt: null }
}
