// The server half of PowerSync: the token its service checks, and the endpoint a device's upload queue is sent to.
// Reads never pass here: PowerSync's service streams them from MongoDB (`mogobase generate streams`).
import { createPrivateKey, generateKeyPairSync, randomUUID, sign, type KeyObject, type webcrypto } from "crypto"
import { ObjectId, UUID, type ClientSession } from "mongodb"
import { z } from "zod/v4"
import DB from "@/db"
import { isClusterError, isMongoError } from "@/db/clusterError"
import { clientFieldsOf, declared, fromSqlite, type Field } from "@/native/fields"
import { deepEqual } from "@/runtime/filterMatcher"
import { CLIENT_ENGINE_FIELDS, getModelZodSchema, isSyncEnabled, latestModelDef } from "@/runtime/models"
import { isPlainDocument, MAX_LEVELS } from "@/runtime/plainDocument"
import { wrapDbWithAutoStamp } from "./autoStamp"
import { headerView, type HeaderView } from "./headers"
import { numberOption } from "./liveQuery"
import { isBytes, MAX_ROW_BYTES, sentBytes } from "./powersyncRow"
import { readJson } from "./readJson"
import { evaluateSyncPolicy, policyThrew, requireSyncEnabled, SyncRefusedError, type SyncPolicy, type SyncPolicyDecision } from "./sync"

/** One entry of a device's upload queue. `data` holds SQLite values: the whole row's, or the changed ones. */
export type UploadOp = { op: "PUT" | "PATCH" | "DELETE"; table: string; id: string; data?: Record<string, unknown> | null }

/** A write that will never be stored. The device drops it, and its row goes back to the server's. */
export type Rejection = { index: number; table: string; id: string; error: string }

export type PowerSyncUser = { userId: string; claims?: Record<string, unknown> }

export type PowerSyncOptions = {
  /** Who is asking; null answers 401, and the device keeps its queue. */
  authenticate: (headers: HeaderView) => PowerSyncUser | null | Promise<PowerSyncUser | null>
  /** Asked with op "push": `filter` is which rows this person may write, before and after the write. */
  syncPolicy: SyncPolicy
  /** A P-256 private JWK with a `kid` (generatePowerSyncKey), or its JSON. */
  key: PowerSyncKey | string
  /** One of the service's `client_auth.audience`. */
  audience: string
  /** How long a token lasts (default 300 s, at most a day: PowerSync takes no longer one). */
  tokenSeconds?: number
}

export type PowerSyncKey = webcrypto.JsonWebKey & { kid: string }

const MAX_UPLOAD_OPS = 500
// The native templates send no more than this either.
const MAX_UPLOAD_BYTES = 16 * 1024 * 1024

class Refused extends Error {}

// The app's URI may set what MongoDB takes in no transaction, or a write concern that a failover undoes: the
// device drops a write once it is answered.
const TRANSACTION = { readPreference: "primary", readConcern: { level: "local" }, writeConcern: { w: "majority" } } as const


const MAX_ID = 512

const OPS = new Set(["PUT", "PATCH", "DELETE"])

/** A new signing key. Keep it secret; the service reads its public half from the `jwks` action. */
export function generatePowerSyncKey(): PowerSyncKey {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" })
  return { ...privateKey.export({ format: "jwk" }), kid: randomUUID() }
}

/** Answers `POST …/token`, `POST …/upload` and `GET …/jwks`, by the last part of the path. */
export function createPowerSyncHandler(options: PowerSyncOptions): (request: Request) => Promise<Response> {
  const { authenticate, syncPolicy, audience } = options
  const tokenSeconds = Math.min(numberOption("tokenSeconds", options.tokenSeconds, 300, 1), 86_400)

  // Read on the first request: a build loads the route's file without the server's secrets.
  let loaded: { privateKey: KeyObject; jwk: PowerSyncKey } | undefined
  const load = () => {
    if (loaded) return loaded
    try {
      const jwk: PowerSyncKey = typeof options.key === "string" ? JSON.parse(options.key) : options.key
      if (jwk?.crv === "P-256" && jwk.d && jwk.kid) return (loaded = { jwk, privateKey: createPrivateKey({ key: jwk, format: "jwk" }) })
    } catch {} // JSON.parse quotes the text it stopped at: the key's own, which would be logged
    throw new Error("[mogobase/powersync] key must be a P-256 private JWK with a kid: see generatePowerSyncKey")
  }

  const token = ({ userId, claims }: PowerSyncUser): string => {
    const { privateKey, jwk } = load()
    const now = Math.floor(Date.now() / 1000)
    const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url")
    const body = `${part({ alg: "ES256", typ: "JWT", kid: jwk.kid })}.${part({ ...claims, sub: userId, aud: audience, iat: now, exp: now + tokenSeconds })}`
    return `${body}.${sign("sha256", Buffer.from(body), { key: privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url")}`
  }

  return async (request) => {
    const action = new URL(request.url).pathname.split("/").filter(Boolean).pop()
    if (action !== "jwks" && action !== "token" && action !== "upload") return new Response("Not found", { status: 404 })
    if (request.method !== (action === "jwks" ? "GET" : "POST")) return new Response("Not found", { status: 404 })
    try {
      if (action === "jwks") {
        const { kty, crv, x, y, kid } = load().jwk
        return Response.json({ keys: [{ kty, crv, x, y, kid, alg: "ES256", use: "sig" }] })
      }
      const user = await authenticate(headerView(request.headers, true))
      if (!user?.userId) return new Response("Unauthorized", { status: 401 })
      // Whose database this is, by the generated client: another's while the app was switching accounts.
      const device = request.headers.get("x-mogobase-user")
      if (device !== null && device !== Buffer.from(user.userId).toString("hex")) return new Response("Another person's device database", { status: 401 })
      if (action === "token") return Response.json({ token: token(user) }, { headers: { "Cache-Control": "private, no-store" } })
      const { body, refused, empty } = await readJson(request, MAX_UPLOAD_BYTES)
      if (empty) throw new Error("the request came without its body: something before this route drops it")
      // The clients send valid JSON, so this one was cut: Next.js, with a proxy.ts, hands on 10 MB of a longer body. A 413
      // has the client split it; any other answer would be tried again for good.
      if (refused?.status === 400) return new Response("Body cut short on its way", { status: 413 })
      if (refused) return refused
      if (!Array.isArray(body.ops) || body.ops.length > MAX_UPLOAD_OPS) return new Response(`ops must be a list of at most ${MAX_UPLOAD_OPS}`, { status: 400 })
      return Response.json(await applyUpload({ ops: body.ops, syncPolicy, headers: request.headers }))
    } catch (err) {
      // Not an answer about the writes: the device keeps them and tries again.
      console.error(`[mogobase/powersync] ${action} failed:`, err)
      return new Response("Unavailable", { status: 503 })
    }
  }
}

/**
 * Stores a device's writes in order, each in a transaction of its own. A write that can never be stored is answered in
 * `rejected`; anything a retry may fix throws, since PowerSync's queue is ordered and drops what was answered.
 */
export async function applyUpload(args: { ops: UploadOp[]; syncPolicy: SyncPolicy; headers: unknown }): Promise<{ rejected: Rejection[] }> {
  // Not a refusal: a process that has yet to load it, or a deploy under way, will know it later. Asked before any write,
  // since each retry would store those ahead of it again, over what others wrote since.
  const unknown = args.ops.find((op) => typeof op?.table === "string" && !latestModelDef(op.table))
  if (unknown) throw new Error(`No model "${unknown.table.slice(0, 64)}" in this process: load ./mogobase/*.ts before the first request`)
  await DB.connect()
  const rejected: Rejection[] = []
  // No policy, or one with no answer for this model, is a mistake of the server's: the devices keep their writes until it is mended.
  const syncPolicy: SyncPolicy = async (asked) => {
    const decision = await args.syncPolicy(asked)
    if (!decision || typeof decision !== "object") throw new Error(`the policy returned ${String(decision)} for ${asked.op} ${asked.model}`)
    return decision
  }
  const decide = async (table: string): Promise<SyncPolicyDecision> => {
    const decision = await evaluateSyncPolicy(syncPolicy, "push", table, args.headers)
    if (policyThrew(decision)) throw new Error("the sync policy threw")
    return decision
  }
  // Before any write too: that there is an answer. The one that counts is asked for at each write, since a
  // policy that reads the person's rows must see those this upload has just stored.
  const tables = new Set(args.ops.map((op) => op?.table).filter((table) => typeof table === "string" && isSyncEnabled(table)))
  for (const table of tables) {
    if (args.ops.some((op) => op?.table === table && op.op !== "DELETE")) fieldsOf(table)
    await decide(table)
  }
  for (const [index, op] of args.ops.entries()) {
    try {
      if (!OPS.has(op?.op) || typeof op.table !== "string" || typeof op.id !== "string" || !op.id || op.id.length > MAX_ID || !isPlainDocument(op.data ?? {})) throw new Refused("Invalid write")
      requireSyncEnabled(op.table)
      const { allow, filter, transform } = await decide(op.table)
      if (!allow) throw new Refused("Forbidden")
      await DB.client!.withSession((session) => session.withTransaction(() => applyOne(op, { filter, transform }, session), TRANSACTION))
    } catch (err) {
      if (!(err instanceof Refused || err instanceof SyncRefusedError)) throw err
      // For the app's developer: the person is only told that it was not saved.
      const retired = err instanceof SyncRefusedError
      if (retired && !unsynced.has(op.table)) console.warn(`[mogobase/powersync] refused a write: ${err.message}`)
      if (retired) unsynced.add(op.table)
      const [table, id] = [op?.table, op?.id].map((name) => (typeof name === "string" ? name : ""))
      rejected.push({ index, table, id, error: retired ? "This is no longer synced" : err.message })
    }
  }
  return { rejected }
}

// What MongoDB says of the document itself: a bad value, a type, a field's name, a validator, a size, or a value its
// geo, text, hashed or array index cannot take. Any other code (a full disk, a quota, a login being rotated) may pass.
const DOCUMENT_REFUSED = new Set([2, 14, 15, 52, 56, 57, 66, 121, 171, 10334, 13026, 13027, 13068, 16755, 16766, 16804, 17261, 17262, 17280, 17419, 17420])

const mayPass = (err: any): boolean => isClusterError(err) || !!err?.hasErrorLabel?.("TransientTransactionError")

/** Why MongoDB or its driver will never store this document, or undefined when a retry may store it. */
function documentRefusal(err: any): string | undefined {
  if (mayPass(err)) return undefined
  if (err?.code === 11000) return ["Already taken", ...(err.keyPattern ? [Object.keys(err.keyPattern).join(", ")] : [])].join(": ")
  if (DOCUMENT_REFUSED.has(err?.code)) return `Refused by the database (${err.code})`
  // ERR_OUT_OF_RANGE: longer than the driver's buffer, so it never reached MongoDB to be too long there.
  return /^BSON|^MongoInvalidArgumentError$/.test(err?.name) || err?.code === "ERR_OUT_OF_RANGE" ? `Not a value MongoDB can store: ${err.message}` : undefined
}

/** Runs the write itself. Not the reads: there the same codes speak of the policy's filter, which is no fault of the write. */
async function storing(write: () => Promise<unknown>): Promise<void> {
  try {
    await write()
  } catch (err) {
    const error = documentRefusal(err)
    throw error ? new Refused(error) : err
  }
}

/** Runs the app's own code on a row (a transform, a schema's refinement): its throw refuses the write. */
async function asking<T>(answer: () => T | Promise<T>): Promise<T> {
  try {
    return await answer()
  } catch (err: any) {
    // The app's own reads fail as MongoDB does, and may not the next time.
    const refusal = isMongoError(err) ? documentRefusal(err) : err?.message || "Refused"
    throw refusal ? new Refused(refusal) : err
  }
}

/** What a schema says of a value; a throw of its own code is one more way to refuse it. */
const attempt = async (parse: () => Promise<any>): Promise<{ success: boolean; data?: any; error?: any }> => {
  try {
    return await asking(parse)
  } catch (err) {
    if (!(err instanceof Refused)) throw err
    return { success: false, error: { issues: [{ path: [], message: err.message }] } }
  }
}

/** The models of which it was said that a transform adds a field their schema lacks. */
const unnamedFields = new Set<string>()
/** Those of which it was said that they are not synced. */
const unsynced = new Set<string>()

async function applyOne(op: UploadOp, { filter, transform }: Pick<SyncPolicyDecision, "filter" | "transform">, session: ClientSession): Promise<void> {
  const collection = wrapDbWithAutoStamp(DB, { checked: true }).model(op.table)
  const schema = getModelZodSchema(op.table)
  const shape = schema.shape
  // The schema says what a new row's _id is; a stored one may be the other, as a handler's insert without an _id is.
  const stringId = !!shape._id && (await asking(() => shape._id.safeParseAsync(op.id))).success
  const ids: any[] = /^[0-9a-f]{24}$/.test(op.id) ? (stringId ? [op.id, new ObjectId(op.id)] : [new ObjectId(op.id), op.id]) : [op.id]
  if (/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(op.id)) ids.push(new UUID(op.id))
  let existing: any = null
  for (const id of ids) existing ??= await collection.findOne({ _id: id }, { session })
  const _id = existing?._id ?? ids[0]
  const mine = filter && Object.keys(filter).length ? { $and: [{ _id }, filter] } : { _id }

  // Before the filter: one that takes live rows only would refuse the retry of a delete.
  if (!existing || existing.deletedAt != null) {
    // A retry of a delete already stored, or somebody else's: either way the row is gone.
    if (op.op === "DELETE") return
    if (existing) throw new Refused("The row was deleted")
    if (op.op === "PATCH") throw new Refused("The row does not exist")
  }
  if (existing && mine.$and && !(await collection.findOne(mine, { session, projection: { _id: 1 } }))) throw new Refused("Forbidden")
  if (existing && op.op === "PUT") return // a retry whose first answer was lost: the row may have been changed since

  // The schema's _id is a string where it takes one, whatever the row was stored with.
  // `aside`: fields taken as they are. Zod asks no rule across fields while one of them is wrong.
  const check = (row: Record<string, any>, aside: string[] = []) => {
    // Not the schema's own method: it may be of the app's zod, which has none before 4.1.
    const asked = aside.length ? z.core.util.safeExtend(schema, Object.fromEntries(aside.map((name) => [name, z.any().optional()]))) : schema
    return attempt(() => asked.safeParseAsync(asStored({ ...row, _id: stringId ? op.id : _id, createdAt: existing?.createdAt }, shape)))
  }
  const gone = op.op === "DELETE"
  const fields = gone ? [] : fieldsOf(op.table) // it throws for a model no client can have: a deploy mends that
  const given = await asking(() => written(fields, op, existing))
  const names = Object.keys(shape).filter((name) => !ENGINE_OWNED.has(name))
  // What a loose schema asks of a key it does not name: only a transform can add one.
  const rest = schema._zod.def.catchall && schema._zod.def.catchall._zod.def.type !== "never" ? schema._zod.def.catchall.optional() : undefined
  const parse = async (name: string, value: unknown) => {
    const field = Object.hasOwn(shape, name) ? shape[name] : rest
    const parsed = await attempt(() => field.safeParseAsync(value))
    // Zod's own test of a required field. A coercing schema makes "undefined" or false of one that is missing.
    const missing = value === undefined && field._zod.optin === undefined
    return parsed.success && missing ? { success: false, error: { issues: [{ path: [], message: "Required" }] } } : parsed
  }
  // The transform judges what will be stored, as the schema makes it. A value it refuses may yet be put right there.
  const shown: Record<string, any> = {}
  const valid = new Set<string>()
  for (const name of gone ? [] : names) {
    if (existing && !Object.hasOwn(given, name)) continue
    let parsed = await parse(name, given[name])
    // On an insert a null is a field the device left empty: one that takes none is missing.
    if (!existing && given[name] === null && !parsed.success) {
      delete given[name]
      parsed = await parse(name, undefined)
    }
    // Not as an undefined key: it would hide a transform's own default, spread under the row.
    if (!Object.hasOwn(given, name) && (!parsed.success || parsed.data === undefined)) continue
    shown[name] = parsed.success ? parsed.data : given[name]
    if (parsed.success) valid.add(name)
  }
  const now = Date.now()
  const doc: any = copyOf({ createdAt: now, ...existing, ...shown, _id, updatedAt: now, deletedAt: gone ? now : null, _deleted: gone })
  // One that returns nothing has changed the row it was given, as in a web client's push.
  const after: any = (transform && (await asking(() => transform(doc, copyOf(existing))))) ?? doc
  if (!isPlainDocument(after)) throw new Refused("The policy's transform must return the row, or throw to refuse it")

  const unnamed = rest ? undefined : Object.keys(after).find((name) => !ENGINE_OWNED.has(name) && !Object.hasOwn(shape, name) && !deepEqual(after[name], existing?.[name]))
  if (unnamed && !unnamedFields.has(op.table)) {
    unnamedFields.add(op.table)
    console.warn(`[mogobase/powersync] ${op.table}: the policy's transform adds "${unnamed}", which the schema does not name, so it is not stored`)
  }
  // Each written value as it is stored: parsed again, a function's default or a transform's answer may be another.
  const values: Record<string, any> = {}
  // Not a name with a dot: to an update that is a path to another field.
  const added = rest ? Object.keys(after).filter((name) => !ENGINE_OWNED.has(name) && !Object.hasOwn(shape, name) && !(existing && name.includes("."))) : []
  for (const name of [...names, ...added]) {
    // A field the transform left out stays as it is, as in a web client's push.
    if (existing && (!Object.hasOwn(after, name) || deepEqual(after[name], existing[name]))) continue
    const asShown = Object.hasOwn(shown, name) && deepEqual(after[name], shown[name])
    // As given: a schema that changes a value's type takes it once.
    const value = asShown ? given[name] : after[name]
    const parsed = asShown && valid.has(name) ? { success: true, data: shown[name] } : await parse(name, value)
    // An exactOptional field may be missing, though its own schema refuses undefined.
    if (!parsed.success && value === undefined && shape[name]._zod.optout === "optional") {
      values[name] = undefined
      continue
    }
    if (!parsed.success) throw new Refused(issuesOf(parsed.error, name))
    values[name] = storable(name, parsed.data)
  }
  const changed = Object.keys(values)
  if (sentBytes(fields.map(({ name }) => name), { ...existing, ...values }) > MAX_ROW_BYTES) throw new Refused("Too long to sync")
  if (existing) {
    const $set = Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined))
    const $unset = Object.fromEntries(Object.keys(values).filter((name) => values[name] === undefined && Object.hasOwn(existing, name)).map((name) => [name, 1 as const]))
    if (!Object.keys($set).length && !Object.keys($unset).length) {
      if (gone) await storing(() => collection.deleteOne({ _id }, { session }))
      return
    }
    // The row as it was stored, with the defaults that its lists and objects lack.
    const seen: Record<string, any> = { ...existing }
    for (const name of names) if (Array.isArray(existing[name]) || isPlainDocument(existing[name])) seen[name] = filledIn(existing[name], (await parse(name, existing[name])).data)
    const row = { ...seen, ...values }
    const wrong = ["_id", ...Object.keys(existing).filter((name) => !ENGINE_OWNED.has(name))]
    if (!(await check(row, [...new Set([...changed, ...wrong])])).success) {
      // The rules across fields. A row that broke one before this write may still be edited, field by field.
      for (const name of names) if (!wrong.includes(name) && !(await parse(name, undefined)).success) wrong.push(name)
      const broken = async (r: Record<string, any>, aside: string[]): Promise<string[]> =>
        ((await check(r, aside)).error?.issues ?? []).map((issue: any) => issuesOf({ issues: [issue] }))
      const before = await broken(seen, wrong)
      const after = await broken(row, [...new Set([...changed, ...wrong])])
      // Counted, not matched: one rule's words change with the values, and a rule that throws hides those behind it.
      if (after.length > before.length) throw new Refused(after.filter((issue) => !before.includes(issue)).slice(0, 5).join("; ") || after[0])
    }
    if (gone) $set.deletedAt = now
    await storing(() => collection.updateOne({ _id }, { ...(Object.keys($set).length && { $set }), ...(Object.keys($unset).length && { $unset }) }, { session }))
    if (gone) return // a filter may take live rows only
  } else {
    const whole = await check(values, changed)
    if (!whole.success) throw new Refused(issuesOf(whole.error))
    const stored = Object.entries({ ...(whole.data as object), ...values }).filter(([name, value]) => value !== undefined && !ENGINE_OWNED.has(name))
    await storing(() => collection.insertOne({ ...Object.fromEntries(stored), _id }, { session }))
  }
  // Read back, so that MongoDB says what the filter means: a write must not hand its row to somebody else.
  if (mine.$and && !(await collection.findOne(mine, { session, projection: { _id: 1 } }))) throw new Refused("Forbidden")
}

/** A model's client fields, made once. */
function fieldsOf(model: string): Field[] {
  const def = latestModelDef(model)!
  const fields = known.get(def) ?? clientFieldsOf(model, false)
  known.set(def, fields)
  return fields
}
const known = new WeakMap<object, Field[]>()

const ENGINE_OWNED = new Set<string>([...CLIENT_ENGINE_FIELDS, "_deleted"])

/** A row for its whole schema to check: stamps it will have, none of the engine's fields the schema has no name for, no undefined key. */
function asStored(row: Record<string, any>, shape: Record<string, any>): Record<string, any> {
  const now = Date.now()
  const stamped = { ...row, createdAt: Number(row.createdAt) || now, updatedAt: now, deletedAt: null }
  return Object.fromEntries(Object.entries(stamped).filter(([name, value]) => value !== undefined && (!ENGINE_OWNED.has(name) || Object.hasOwn(shape, name))))
}

/** `stored` with what only `parsed` has: the defaults of fields that came after it. */
function filledIn(stored: any, parsed: any): any {
  if (Array.isArray(stored) && Array.isArray(parsed) && stored.length === parsed.length) return stored.map((item, i) => filledIn(item, parsed[i]))
  if (!isPlainDocument(stored) || !isPlainDocument(parsed)) return stored
  return { ...parsed, ...Object.fromEntries(Object.entries(stored).map(([key, value]) => [key, filledIn(value, parsed[key])])) }
}

/** `value` without its undefined keys, which the driver stores as null and the schema of an optional field refuses. */
function storable(name: string, value: any, levels = MAX_LEVELS): any {
  // The driver's own classes have it on their prototype: this is JSON that poses as one.
  const posing = value && typeof value === "object" && Object.hasOwn(value, "_bsontype")
  // It stores a Set as {}.
  if (posing || value instanceof Set) throw new Refused(`${name}: not a value MongoDB can store`)
  if (value instanceof Map) value = Object.fromEntries(value) // as the driver stores it
  const list = Array.isArray(value)
  if (!list && !isPlainDocument(value)) return value
  if (!levels) throw new Refused(`${name}: nested more than ${MAX_LEVELS} levels deep`)
  if (list) return value.map((item: any) => storable(name, item, levels - 1))
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined).map(([k, v]) => [k, storable(name, v, levels - 1)]))
}

/** For a transform that changes what it is given: what it changed must still show against the row as read. */
function copyOf(value: any): any {
  if (Array.isArray(value)) return value.map(copyOf)
  if (value instanceof Date) return new Date(value)
  return isPlainDocument(value) ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, copyOf(v)])) : value
}


function holdsBytes(value: any): boolean {
  return isBytes(value) || (Array.isArray(value) ? value : isPlainDocument(value) ? Object.values(value) : []).some(holdsBytes)
}

/** The model's own fields of a write, as the schema has them; anything else a client sends is dropped. */
function written(fields: Field[], op: UploadOp, existing: any): Record<string, any> {
  const data = op.data ?? {}
  const out: Record<string, any> = {}
  for (const field of fields) {
    const { name, type, nullable, omittable } = field
    // An insert leaves its nulls out of `data`, so there a null and an older app's missing field are one: the schema's
    // default, if any. An update names each column it cleared, so there it is null where the schema takes null.
    if (op.op === "PATCH" && !Object.hasOwn(data, name)) continue
    // A field that is JSON on the device is the app's own text, whole: what is not in it was taken out.
    const whole = declared(field).type.kind === "json"
    // But bytes were never in it: PowerSync leaves them out of the JSON it sends.
    if (whole && data[name] != null && holdsBytes(existing?.[name])) throw new Refused(`${name}: it holds bytes, which a device cannot see and would erase`)
    if (data[name] != null) out[name] = storable(name, fromSqlite(type, data[name], whole ? undefined : existing?.[name]))
    else if (op.op === "PATCH") out[name] = nullable ? null : undefined
    else if (nullable && !omittable) out[name] = null
  }
  return out
}

const issuesOf = (error: any, under?: string): string =>
  error.issues
    .slice(0, 5)
    .map((i: any) => [[under, ...i.path].filter((p) => p !== undefined).join("."), i.message].filter(Boolean).join(": "))
    .join("; ")
