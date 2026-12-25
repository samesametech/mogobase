// A model's zod schema as typed fields: what the generators write as Swift and Kotlin types and SQLite columns, and
// what the upload endpoint reads SQLite values back by. One table, so the two cannot disagree.
import { dateFromText } from "@/runtime/wire"
import { isDecimal128Schema, plainDecimal } from "@/runtime/decimal"
import { deepEqual } from "@/runtime/filterMatcher"
import { CLIENT_ENGINE_FIELDS, getClientFields, getModelZodSchema } from "@/runtime/models"
import { isPlainDocument } from "@/runtime/plainDocument"

export type FieldType =
  | { kind: "text" | "integer" | "real" | "boolean" | "decimal" | "date" | "json" }
  | { kind: "array"; of: FieldType }
  | { kind: "object"; fields: Field[] }

export type Field = {
  name: string
  type: FieldType
  /** The value may be missing or null. */
  optional: boolean
  /** What the schema itself takes for "no value": null, a missing field (it is optional or has a default), or both. */
  nullable: boolean
  omittable: boolean
  /** The schema puts a value of its own (a default) where one is missing. */
  filled: boolean
  /** The schema's own default, where a client can write it. `optional` for any other: the server fills it. */
  default?: string | number | boolean | []
}

const DEFAULTS: Partial<Record<FieldType["kind"], (value: unknown) => boolean>> = {
  // The stream's YAML makes a \r\n one \n.
  text: (value) => typeof value === "string" && !value.includes("\r"),
  decimal: (value) => typeof value === "string",
  integer: Number.isSafeInteger,
  // One that JavaScript writes as 1e+21 or 1e-7 is no literal of PowerSync's SQL.
  real: (value) => Number.isFinite(value) && !/e/.test(String(value)),
  boolean: (value) => typeof value === "boolean",
  array: (value) => Array.isArray(value) && !value.length,
}

/** The SQLite column that holds each kind. PowerSync sends nested values as JSON text. */
export const SQLITE_COLUMN = {
  text: "text",
  integer: "integer",
  real: "real",
  boolean: "integer",
  decimal: "text",
  date: "text",
  json: "text",
  array: "text",
  object: "text",
} as const satisfies Record<FieldType["kind"], "text" | "integer" | "real">

const ENGINE = new Set<string>(CLIENT_ENGINE_FIELDS)

/** What PowerSync's SDKs take in no name of a table or a column; a dot is a path to MongoDB too. */
export const NO_NAME = /["'%,.#\s[\]]/

/** The fields a client has of `model`: its schema's, within `clientFields`, less the engine's own. Without `defaults`
 * none is made or asked about: that runs the app's own code, and only a generated client needs them. */
export function clientFieldsOf(model: string, defaults = true): Field[] {
  const schema = getModelZodSchema(model)
  const shape = schema?.shape
  if (schema && !shape) throw new Error(`Model "${model}": a native client needs a schema that is one v.object, whose fields are its columns`)
  const names = Object.keys(shape ?? {}).filter((name) => !ENGINE.has(name))
  if (!names.length) throw new Error(`Model "${model}" has no schema: a native client needs its fields' types`)
  const allowed = getClientFields(model)
  const walked: Walked = { model, types: new Map(), defaults }
  const fields = names.filter((name) => !allowed || allowed.includes(name)).map((name) => fieldOf(name, shape[name], walked))
  // SQLite's columns, whose case it ignores: PowerSync's own for _id, the stamps every row has, and the engine's mark of a delete.
  const taken = new Set(["id", "createdat", "updatedat", "_deleted"])
  // Not the server's own either, which a transform may set: a dot is a path to MongoDB's updates, and a leading $ no field.
  const path = names.find((name) => name.startsWith("$") || name.includes("."))
  if (path) throw new Error(`Model "${model}": MongoDB's updates cannot name "${path}"; rename the field`)
  for (const { name } of fields) {
    if (NO_NAME.test(name)) throw new Error(`Model "${model}": PowerSync cannot name "${name}"; rename the field`)
    if (taken.has(name.toLowerCase())) throw new Error(`Model "${model}": a native client's row has a "${name}" already, whatever its case; rename the field`)
    taken.add(name.toLowerCase())
  }
  return fields
}

/** `types`: each object schema's type, once; JSON while it is being walked, since one that comes back to itself has no end. */
type Walked = { model: string; types: Map<any, FieldType>; defaults?: boolean }

/** What a schema makes of `value`, or undefined where its own check waits or throws. Not by `safeParse`, which drops the
 * promise of one that waits: failing later, it would end the process. (Zod itself drops the second of two that fail.) */
export function parsedNow(schema: any, value: unknown): { success: boolean; data: any } | undefined {
  try {
    const answer = schema._zod.run({ value, issues: [] }, { async: true })
    if (answer instanceof Promise) return void answer.catch(() => {})
    return { success: !answer.issues.length, data: answer.value }
  } catch {
    return undefined
  }
}

export function fieldOf(name: string, schema: any, walked: Walked): Field {
  // Zod finds the inherited one in a value that was sent without it.
  if (name in {}) throw new Error(`Model "${walked.model}": every JavaScript object has a "${name}" of its own; rename the field`)
  let inner = schema
  let nullable = false
  let omittable = false
  let around: boolean | undefined // what is around a nonoptional says whether the field may be left out, not what is within
  let fallback: { value: any } | undefined
  let type: FieldType | undefined
  for (let def = inner?._zod?.def; def; def = inner?._zod?.def) {
    if (["nullable", "null", "any", "unknown"].includes(def.type)) nullable = true
    else if (def.type === "optional" || def.type === "undefined") omittable = true
    else if (def.type === "nonoptional") around ??= omittable
    else if (def.type === "default" || def.type === "prefault") fallback ??= { value: walked.defaults ? defaultOf(def) : undefined }
    else if (def.type === "literal" || def.type === "lazy") {
      nullable ||= !!parsedNow(inner, null)?.success
      omittable ||= !!parsedNow(inner, undefined)?.success
    } else if (def.type === "union") {
      const options: Field[] = def.options.map((o: any) => fieldOf("", o, walked))
      nullable ||= options.some((o) => o.nullable)
      omittable ||= options.some((o) => o.omittable)
      type = shared(options.filter((_, i) => !isNothing(def.options[i])).map((o) => o.type))
    }
    if (!def.innerType && def.type !== "pipe") break
    // A preprocess step has no type of its own: what comes out of it does.
    inner = def.innerType ?? (def.in._zod.def.type === "transform" ? def.out : def.in)
  }
  type ??= typeOf(inner, walked)
  // `v.string().or(v.undefined())` may be undefined, which JSON has not, but zod lets no key of it be missing.
  omittable = (around ?? omittable) && !!schema._zod.optin
  const usable = fallback && DEFAULTS[type.kind]?.(fallback.value) && isStoredAs(schema, fallback.value)
  return {
    name,
    type,
    // One left out has its default, so only a null leaves it empty.
    optional: nullable || (!usable && (omittable || !!fallback)),
    nullable,
    omittable: omittable || !!fallback,
    filled: !!fallback,
    ...(usable && { default: fallback!.value }),
  }
}

/** Whether the default `value` is what is stored, sent or left out: zod neither checks nor transforms one it fills in. */
function isStoredAs(schema: any, value: unknown): boolean {
  return [value, undefined].every((sent) => {
    const parsed = parsedNow(schema, sent)
    return !!parsed?.success && deepEqual(parsed.data, value)
  })
}

// Values to try a schema with, and what a device reads as each kind of what PowerSync sends it.
const SAMPLES: Partial<Record<FieldType["kind"], unknown[]>> = { text: ["1", "a"], integer: [1], real: [1], boolean: [true], decimal: ["1"], date: [new Date(0)] }
const READS: Partial<Record<FieldType["kind"], (sent: any) => boolean>> = {
  text: (sent) => typeof sent !== "object",
  // The column's type casts a number's text.
  integer: (sent) => typeof sent !== "object" && Number.isInteger(Number(sent)),
  real: (sent) => typeof sent !== "object" && Number.isFinite(Number(sent)),
  boolean: (sent) => typeof sent !== "object" && [0, 1].includes(Number(sent)),
  decimal: (sent) => typeof sent !== "object" && Number.isFinite(Number(sent)),
  date: (sent) => /^[\d-]+T[\d:.]+Z$/.test(sent),
}

/** What PowerSync sends for a stored value: text for a date, a decimal and an id, 1 or 0 for a boolean. */
function sentFor(stored: any): unknown {
  if (stored instanceof Date) return isNaN(+stored) ? null : stored.toISOString()
  return stored?._bsontype ? String(stored) : typeof stored === "boolean" ? Number(stored) : stored
}

/** Whether `schema` stores something else than its kind (a date as a number): the device would read it as missing. */
export function storesAnother(schema: any, { kind }: FieldType): boolean {
  const parsed = (SAMPLES[kind] ?? []).map((value) => parsedNow(schema, value))
  // Sent as 1 or 0, which a text column reads, though not as the text that was written.
  if (kind === "text" && parsed.some((answer) => answer?.success && typeof answer.data === "boolean")) return true
  const sent = parsed.map((answer) => (answer?.success ? sentFor(answer.data) : null))
  return sent.some((value) => value != null && !READS[kind]!(value))
}

/** None from a function that throws here, such as one that reads the request it is called in. */
function defaultOf(def: any): any {
  try {
    return def.defaultValue
  } catch {
    return undefined
  }
}

function valuesKind(values: unknown[]): FieldType["kind"] {
  if (values.every((v) => typeof v === "string")) return "text"
  if (values.every(Number.isInteger)) return "integer"
  if (values.every((v) => typeof v === "number")) return "real"
  return values.every((v) => typeof v === "boolean") ? "boolean" : "json"
}

/** An option that is null, undefined or a literal of them: it has no type to share. */
const isNothing = ({ _zod: { def } }: any): boolean => ["null", "undefined"].includes(def.type) || (def.type === "literal" && def.values.every((v: unknown) => v == null))

function shared(options: FieldType[]): FieldType {
  if (options.length === 1) return options[0]
  const kinds = [...new Set(options.map((o) => o.kind))]
  if (kinds.length === 1 && kinds[0] !== "array" && kinds[0] !== "object") return options[0]
  return { kind: kinds.length === 2 && kinds.every((k) => k === "integer" || k === "real") ? "real" : "json" }
}

function typeOf(schema: any, walked: Walked): FieldType {
  if (isDecimal128Schema(schema)) return { kind: "decimal" }
  const def = schema?._zod?.def
  switch (def?.type) {
    case "string":
    case "template_literal":
      return { kind: "text" }
    case "enum":
    case "literal":
      return { kind: valuesKind([...schema._zod.values].filter((v) => v != null)) } as FieldType
    case "number":
      return { kind: schema.isInt ? "integer" : "real" }
    case "boolean":
      return { kind: "boolean" }
    case "date":
      return { kind: "date" }
    case "array": {
      const of = fieldOf("", def.element, walked)
      // A null among them: an undefined is stored as that, unless a default fills it.
      const hole = !of.nullable && !of.filled ? parsedNow(def.element, undefined) : undefined
      return of.nullable || (!of.filled && of.omittable) || (hole?.success && hole.data === undefined) ? { kind: "json" } : { kind: "array", of: of.type }
    }
    case "object": {
      // One that lets other keys through stays whole: a struct of the named ones would drop the rest.
      if (def.catchall && def.catchall._zod.def.type !== "never") return { kind: "json" }
      const known = walked.types.get(schema)
      if (known) return known
      walked.types.set(schema, { kind: "json" })
      const type: FieldType = { kind: "object", fields: Object.keys(schema.shape).map((name) => fieldOf(name, schema.shape[name], walked)) }
      walked.types.set(schema, type)
      return type
    }
    default:
      return { kind: "json" }
  }
}

/** `field` as a client declares it: a nested value with no type somewhere in it is its JSON text, whole. */
export function declared(field: Field): Field {
  return field.type.kind === "json" || !isTyped(field.type) ? { ...field, type: { kind: "json" }, optional: field.optional || field.filled, default: undefined } : field
}

function isTyped(type: FieldType): boolean {
  if (type.kind === "array") return isTyped(type.of)
  if (type.kind === "object") return type.fields.length > 0 && type.fields.every((f) => isTyped(f.type))
  return type.kind !== "json"
}

/**
 * A SQLite value as the schema has it. One that does not read as its kind is left for the schema to refuse.
 * `stored`: what it replaces, whose nested fields an older app does not know, and leaves out.
 */
export function fromSqlite(type: FieldType, value: any, stored?: any): any {
  if (value == null) return value
  switch (type.kind) {
    case "boolean":
      return value === 1 ? true : value === 0 ? false : value
    case "date":
      return dateFromText(value)
    case "array":
    case "object":
    case "json":
      return nested(type, typeof value === "string" ? parsed(value) : value, stored)
    case "decimal":
      return typeof value === "string" ? plainDecimal(value) : value
    default:
      return value
  }
}


function parsed(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

// Inside JSON a string is already a value, not JSON text to parse again.
function nested(type: FieldType, value: any, stored?: any): any {
  if (type.kind === "array" && Array.isArray(value)) {
    // Which stored item each of these was, nobody can say.
    const lost = Array.isArray(stored) && missingFrom(type.of, value, stored)
    if (lost) throw new Error(`This app is older than the data: its list would lose "${lost}"`)
    return value.map((item) => nested(type.of, item))
  }
  if (type.kind === "object" && isPlainDocument(value)) {
    const out = { ...value }
    const had = isPlainDocument(stored) ? stored : {}
    for (const field of type.fields) {
      // Within JSON a client writes its nulls: a field that is missing is one its app does not know.
      if (value[field.name] != null) out[field.name] = nested(field.type, value[field.name], had[field.name])
      else if (!Object.hasOwn(value, field.name) && isKept(field, had[field.name])) out[field.name] = had[field.name]
      else if (field.nullable && (!field.omittable || value[field.name] === null)) out[field.name] = null
      else delete out[field.name]
    }
    return out
  }
  return ["boolean", "date", "decimal"].includes(type.kind) ? fromSqlite(type, value) : value
}

/** A null too, where the field's default would take its place. */
const isKept = (field: Field, stored: unknown): boolean => stored != null || (stored === null && field.nullable && field.filled)

/** A field that some of `stored` has and one of `sent` was sent without. */
function missingFrom(type: FieldType, sent: any[], stored: any[]): string | undefined {
  if (type.kind === "array") return missingFrom(type.of, sent.flat(), stored.flat())
  if (type.kind !== "object") return undefined
  const items = sent.filter(isPlainDocument)
  for (const field of type.fields) {
    const { name, type: of } = field
    const had = stored.filter(isPlainDocument).map((item) => item[name]).filter((value) => isKept(field, value))
    if (!had.length) continue
    const lost = items.some((item) => !Object.hasOwn(item, name)) ? name : missingFrom(of, items.map((item) => item[name]), had)
    if (lost) return lost
  }
}
