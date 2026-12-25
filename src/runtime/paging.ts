// Cursor pages with mongo-cursor-pagination's params, answer and tokens: a MongoDB collection read a page at
// a time by indexed range queries, an offline adapter (`find(filter).toArray()`) read whole and paged in JS.

import { compareDecimalStrings, getPath } from "./filterMatcher"
import { decimal128Paths, isDecimalString } from "./decimal"
import { nestsLists, parseClientJson } from "./parseClientJson"
import { getModelZodSchema } from "./models"

export type PagingParams = {
  query?: any
  paginatedField?: string
  /** On a MongoDB collection 1 to 300 rows, 50 when not a number; offline any number, 1 at least. */
  limit?: number
  sortAscending?: boolean
  sortCaseInsensitive?: boolean
  previous?: string
  next?: string
  fields?: Record<string, 0 | 1>
}

export type PagingResult<T = any> = {
  results: T[]
  previous: string | null
  next: string | null
  hasPrevious: boolean
  hasNext: boolean
}

type FindableCollection<T = any> = {
  find: (filter: any) => { toArray: () => Promise<T[]> }
  /**
   * The model's v.decimal128() fields (both offline adapters expose them): a paginatedField among
   * them is ordered and paged by value — its decimal strings as text put "9.00" above "100.00",
   * unlike the server's Decimal128 order.
   */
  decimalFields?: ReadonlySet<string>
}

function urlSafeBase64Encode(s: string): string {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(s, "utf-8").toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
  }
  // Browser path: encode UTF-8 bytes via TextEncoder so non-ASCII strings round-trip.
  const bytes = new TextEncoder().encode(s)
  let bin = ""
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i])
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

function urlSafeBase64Decode(s: string): string {
  let padded = s.replace(/-/g, "+").replace(/_/g, "/")
  while (padded.length % 4) padded += "="
  if (typeof Buffer !== "undefined") {
    return Buffer.from(padded, "base64").toString("utf-8")
  }
  const bin = atob(padded)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return new TextDecoder().decode(bytes)
}

function encodeCursor(v: any): string {
  return urlSafeBase64Encode(JSON.stringify(v))
}

function decodeCursor(s: string): any {
  return parseClientJson(urlSafeBase64Decode(s))
}

function valueOf(doc: any, path: string): any {
  if (!doc || path === "_id") return doc?._id
  if (!path.includes(".")) return (doc as any)[path]
  return path.split(".").reduce((acc: any, k: string) => (acc == null ? acc : acc[k]), doc)
}

function compareValues(a: any, b: any): number {
  if (a === b) return 0
  if (a == null && b == null) return 0
  if (a == null) return -1
  if (b == null) return 1
  if (typeof a === "number" && typeof b === "number") return a < b ? -1 : 1
  if (nestsLists(a) || nestsLists(b)) return Number(nestsLists(a)) - Number(nestsLists(b))
  const [x, y] = [String(a), String(b)]
  return x === y ? 0 : x < y ? -1 : 1
}

function makeCursor(doc: any, paginatedField: string, sortCaseInsensitive?: boolean): string {
  if (paginatedField === "_id") return encodeCursor(doc._id)
  let v = valueOf(doc, paginatedField)
  if (sortCaseInsensitive && typeof v === "string") v = v.toLowerCase()
  return encodeCursor([v, doc._id])
}

function projectFields(doc: any, fields: Record<string, 0 | 1>): any {
  const keys = Object.keys(fields)
  const includes = keys.filter((k) => fields[k] === 1)
  const excludes = keys.filter((k) => fields[k] === 0)
  if (includes.length > 0) {
    const out: any = {}
    if (fields._id !== 0) out._id = doc._id
    for (const k of includes) out[k] = doc[k]
    return out
  }
  if (excludes.length > 0) {
    const out = { ...doc }
    for (const k of excludes) delete out[k]
    return out
  }
  return doc
}

function pageOf<T>(rows: T[], limit: number, params: PagingParams, cursorOf: (row: T) => string): PagingResult<T> {
  const hasMore = rows.length > limit
  const results = rows.slice(0, limit)
  if (params.previous) results.reverse()
  return {
    results,
    previous: results.length ? cursorOf(results[0]) : null,
    hasPrevious: !!params.next || (!!params.previous && hasMore),
    next: results.length ? cursorOf(results[results.length - 1]) : null,
    hasNext: !!params.previous || hasMore,
  }
}

async function inMemory<T = any>(col: FindableCollection<T>, params: PagingParams): Promise<PagingResult<T>> {
  const limit = Math.max(1, (params.limit ?? 0) | 0)
  const paginatedField = params.paginatedField || "_id"
  const sortAscending = !!params.sortAscending
  const reverse = !!params.previous
  // Going to "previous" reverses the natural sort.
  const dir = sortAscending !== reverse ? 1 : -1
  const sortCI = !!params.sortCaseInsensitive

  const all: any[] = (await col.find(params.query || {}).toArray()) as any[]
  const byValue = col.decimalFields?.has(paginatedField) === true
  const compareField = (a: any, b: any): number => (byValue ? compareDecimalStrings(a, b) : undefined) ?? compareValues(a, b)

  all.sort((a, b) => {
    if (paginatedField === "_id") {
      return compareValues(a._id, b._id) * dir
    }
    let av = valueOf(a, paginatedField)
    let bv = valueOf(b, paginatedField)
    if (sortCI) {
      if (typeof av === "string") av = av.toLowerCase()
      if (typeof bv === "string") bv = bv.toLowerCase()
    }
    const primary = compareField(av, bv)
    if (primary !== 0) return primary * dir
    return compareValues(a._id, b._id) * dir
  })

  const cursorRaw = params.next ?? params.previous ?? null
  let docs = all
  if (cursorRaw) {
    try {
      const decoded = decodeCursor(cursorRaw)
      docs = all.filter((doc: any) => {
        if (paginatedField === "_id") {
          return compareValues(doc._id, decoded) * dir > 0
        }
        const [fieldValue, idValue] = Array.isArray(decoded) ? decoded : [decoded, undefined]
        let dv = valueOf(doc, paginatedField)
        if (sortCI && typeof dv === "string") dv = dv.toLowerCase()
        const primary = compareField(dv, fieldValue) * dir
        if (primary !== 0) return primary > 0
        if (idValue === undefined) return false
        return compareValues(doc._id, idValue) * dir > 0
      })
    } catch {
      // Bad cursor — fall back to first page.
    }
  }

  const page = pageOf(docs.slice(0, limit + 1), limit, params, (doc) => makeCursor(doc, paginatedField, sortCI))
  return params.fields ? { ...page, results: page.results.map((d) => projectFields(d, params.fields!)) } : page
}

const MAX_LIMIT = 300
const DEFAULT_LIMIT = 50
const LOWERED = "__lc"
const PAGED = "__pf"
// mongo-cursor-pagination's token for a missing value, read as null: MongoDB sorts the two as one.
const UNDEFINED_MARK = "__mixmax__undefined__"

type Ejson = { stringify(value: unknown): string; parse(text: string): any }
type MongoCollection = {
  collectionName: string
  find(filter: any, options: any): { toArray(): Promise<any[]> }
  aggregate(pipeline: any[]): { toArray(): Promise<any[]> }
}

const serverGlobal = (): { EJSON?: Ejson; makeDecimal?: (s: string) => unknown } | undefined =>
  (globalThis as any).__mogobase_db__

/** A driver collection, or ctx.db's wrapper of one. */
const isMongoCollection = (col: any): col is MongoCollection =>
  typeof col?.collectionName === "string" && typeof col.aggregate === "function"

const pageLimit = (limit: unknown): number =>
  typeof limit === "number" && !Number.isNaN(limit) ? Math.min(MAX_LIMIT, Math.max(1, Math.floor(limit))) : DEFAULT_LIMIT

const unreadable = () => new Error("[mogobase] MongoPaging.find: unreadable cursor")

// The driver's parser takes time by the square of a decimal's length, and MongoDB spells none longer than this.
const MAX_DECIMAL_TEXT = 50
/** Refuses what EJSON.parse would work long on: a long decimal, and a list within a `$…` value, which it makes into text. */
function refuseSlow(value: any, within = false): void {
  if (!value || typeof value !== "object") return
  if (within && Array.isArray(value)) throw unreadable()
  for (const key of Object.keys(value)) {
    if (key === "$numberDecimal" && value[key]?.length > MAX_DECIMAL_TEXT) throw unreadable()
    refuseSlow(value[key], within || key.startsWith("$"))
  }
}

function readToken(token: unknown, field: string, ejson: Ejson): any {
  if (typeof token !== "string") throw unreadable()
  let value: any
  try {
    const text = urlSafeBase64Decode(token)
    refuseSlow(parseClientJson(text))
    value = ejson.parse(text)
  } catch {
    throw unreadable()
  }
  if (field === "_id") return value
  if (!Array.isArray(value) || value.length !== 2) throw unreadable()
  return [value[0] === UNDEFINED_MARK ? null : value[0], value[1]]
}

/** Rows after `cursor` in the sort, null and missing values being one value, lowest. */
function after(field: string, cursor: any, ascending: boolean): Record<string, unknown> {
  const beyond = ascending ? "$gt" : "$lt"
  if (field === "_id") return { _id: { [beyond]: cursor } }
  const [value, id] = cursor
  const tie = { [field]: value == null ? null : { $eq: value }, _id: { [beyond]: id } }
  if (value == null) return ascending ? { $or: [{ [field]: { $ne: null } }, tie] } : tie
  return { $or: [{ [field]: { [beyond]: value } }, ...(ascending ? [] : [{ [field]: null }]), tie] }
}

// ctx.db reads a v.decimal128() field back as text, which a range query must compare as the stored Decimal128.
function storedValue(col: MongoCollection, field: string, value: unknown): unknown {
  const make = serverGlobal()?.makeDecimal
  if (!make || !isDecimalString(value)) return value
  const schema = getModelZodSchema(col.collectionName)
  if (!schema || !decimal128Paths(schema).includes(field)) return value
  try {
    return make(value)
  } catch {
    throw unreadable()
  }
}

/** The projection to ask for, which keeps what a cursor reads; the paths to take off again; where the value is. */
function projectionFor(fields: PagingParams["fields"], field: string, lowered: boolean) {
  const keys = Object.keys(fields ?? {})
  if (!fields || keys.length === 0) return { projection: undefined, added: [] as string[], valueAt: field }
  const projection: Record<string, unknown> = { ...fields }
  const added: string[] = []
  let valueAt = field
  const holds = (key: string) => key === field || field.startsWith(`${key}.`)
  const under = (key: string) => key.startsWith(`${field}.`)
  const others = keys.filter((k) => k !== "_id")
  if ("_id" in fields && !fields._id) {
    delete projection._id
    added.push("_id")
  }
  if (others.length ? others.some((k) => fields[k]) : !!fields._id) {
    if (lowered) projection[LOWERED] = 1
    else if (field !== "_id" && !keys.some((k) => fields[k] && holds(k))) {
      // Asked beside a path under it, the field is a path collision: read it whole under another name (MongoDB 4.4+).
      valueAt = others.some(under) ? PAGED : field
      projection[valueAt] = valueAt === PAGED ? `$${field}` : 1
      added.push(valueAt)
    }
  } else {
    for (const k of others) {
      if (holds(k) || under(k)) {
        delete projection[k]
        added.push(k)
      }
    }
  }
  return { projection: Object.keys(projection).length ? projection : undefined, added, valueAt }
}

// Own properties only: a path through `__proto__` would delete from a shared prototype.
function unset(doc: any, path: string): void {
  const keys = path.split(".")
  const last = keys.pop()!
  const parent = keys.reduce((o, k) => (o != null && typeof o === "object" && Object.hasOwn(o, k) ? o[k] : undefined), doc)
  if (parent && typeof parent === "object" && Object.hasOwn(parent, last)) delete parent[last]
}

async function inMongo(col: MongoCollection, params: PagingParams): Promise<PagingResult> {
  const ejson = serverGlobal()?.EJSON
  if (!ejson) throw new Error("[mogobase] MongoPaging.find reads a MongoDB collection only where mogobase/db is loaded")
  const limit = pageLimit(params.limit)
  const field = params.paginatedField || "_id"
  const lowered = !!params.sortCaseInsensitive && field !== "_id"
  const sortBy = lowered ? LOWERED : field
  const ascending = !!params.sortAscending !== !!params.previous
  const dir = ascending ? 1 : -1
  const sort = sortBy === "_id" ? { _id: dir } : { [sortBy]: dir, _id: dir }
  const token = params.next || params.previous
  let range: Record<string, unknown> | undefined
  if (token) {
    const cursor = readToken(token, field, ejson)
    range = after(sortBy, lowered || field === "_id" ? cursor : [storedValue(col, field, cursor[0]), cursor[1]], ascending)
  }
  const query = params.query ?? {}
  const { projection, added, valueAt } = projectionFor(params.fields, field, lowered)
  const rows = lowered
    ? await col
        .aggregate([
          { $match: query },
          { $addFields: { [LOWERED]: { $toLower: `$${field}` } } },
          ...(range ? [{ $match: range }] : []),
          { $sort: sort },
          { $limit: limit + 1 },
          ...(projection ? [{ $project: projection }] : []),
        ])
        .toArray()
    : await col.find(range ? { $and: [range, query] } : query, { sort, limit: limit + 1, projection }).toArray()
  const tokenOf = (row: any) =>
    urlSafeBase64Encode(ejson.stringify(field === "_id" ? row._id : [lowered ? row[LOWERED] : getPath(row, valueAt), row._id]))
  const page = pageOf(rows, limit, params, tokenOf)
  for (const row of page.results) {
    if (lowered) delete row[LOWERED]
    for (const path of added) unset(row, path)
  }
  return page
}

async function find<T = any>(col: FindableCollection<T>, params: PagingParams): Promise<PagingResult<T>> {
  return isMongoCollection(col) ? inMongo(col, params) : inMemory(col, params)
}

export const MongoPaging = { find }
export default MongoPaging
