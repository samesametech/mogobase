import { randomUUID } from "crypto"
import { ObjectId } from "mongodb"
import { decimal128Paths } from "@/runtime/decimal"
import { CLIENT_ENGINE_FIELDS, getClientFields, getModelZodSchema, latestModelDefs } from "@/runtime/models"
import { clientFieldsOf, declared, fieldOf, NO_NAME, parsedNow, storesAnother, type Field, type FieldType } from "./fields"
import { camel, typeName } from "./naming"
import { isEveryone, namesIn } from "./streams"

export type NativeIndex = { name: string; columns: { name: string; ascending: boolean }[] }
/** `newId`: what a device makes a new row's id of. None: neither satisfies the schema's _id, so the app gives it. */
export type NativeModel = { table: string; type: string; where: string; fields: Field[]; indexes: NativeIndex[]; newId?: "objectId" | "uuid" }

function newIdOf(model: string): NativeModel["newId"] {
  const schema = getModelZodSchema(model).shape._id
  const takes = (id: unknown) => parsedNow(schema, id)?.success ?? true // a check that waits: the server asks it
  const id = new ObjectId()
  if (!schema || takes(id) || takes(id.toHexString())) return "objectId"
  if (takes(randomUUID())) return "uuid"
  // JSON is a schema of no known type: it may take text.
  if (!["text", "json"].includes(fieldOf("_id", schema, { model, types: new Map() }).type.kind)) throw new Error(`Model "${model}": a native client's ids are text or an ObjectId's, and its _id is neither`)
}

function indexesOf(model: string, specs: string[], fields: Field[]): NativeIndex[] {
  const known = new Set([...fields.map((f) => f.name), "createdAt", "updatedAt"])
  const indexes: NativeIndex[] = []
  for (const spec of specs) {
    const columns = spec.split(",").map((part) => {
      const [, name, direction] = /^\s*(\S+)(?:\s+(asc|desc))?\s*$/i.exec(part) ?? []
      if (!known.has(name)) throw new Error(`Model "${model}": deviceIndexes "${spec}" is not a list of its client fields, each with an optional DESC`)
      return { name, ascending: direction?.toLowerCase() !== "desc" }
    })
    if (indexes.some((index) => JSON.stringify(index.columns) === JSON.stringify(columns))) continue
    let name = columns.map((c) => c.name.replace(/\W/g, "_") + (c.ascending ? "" : "_desc")).join("__")
    // SQLite ignores the case of an index's name too.
    while (indexes.some((index) => index.name.toLowerCase() === name.toLowerCase())) name += "_"
    indexes.push({ name, columns })
  }
  return indexes
}

/** A function's default differs from call to call: written into an app, every row would have the one of today. */
function steady(field: Field, again: Field): Field {
  const { default: value, ...rest } = field
  const type = typeSteady(field.type, again.type)
  return value === undefined || String(value) === String(again.default) ? { ...field, type } : { ...rest, type, optional: true }
}

function typeSteady(type: FieldType, again: FieldType): FieldType {
  if (type.kind === "array" && again.kind === "array") return { kind: "array", of: typeSteady(type.of, again.of) }
  if (type.kind === "object" && again.kind === "object") return { kind: "object", fields: type.fields.map((f, i) => steady(f, again.fields[i])) }
  return type
}

function steadyFieldsOf(model: string): Field[] {
  const fields = clientFieldsOf(model)
  // Another year, month, day, weekday and hour: a default of today's date is the same all day.
  const RealDate = Date
  const later = RealDate.now() + ((405 * 24 + 3) * 60 + 17) * 60_000
  globalThis.Date = new Proxy(RealDate, {
    construct: (_, args) => new RealDate(...((args.length ? args : [later]) as [number])),
    apply: () => new RealDate(later).toString(),
    get: (target, name) => (name === "now" ? () => later : Reflect.get(target, name)),
  })
  // Intl reads the clock by itself.
  const RealFormat = Intl.DateTimeFormat
  const format = (...args: any[]) => {
    const real = new RealFormat(...args)
    const [text, parts] = [real.format, real.formatToParts.bind(real)]
    return Object.defineProperties(real, { format: { value: (at: any = later) => text(at) }, formatToParts: { value: (at: any = later) => parts(at) } })
  }
  Intl.DateTimeFormat = new Proxy(RealFormat, { construct: (_, args) => format(...args), apply: (_, __, args) => format(...args) })
  try {
    // Many times: a random one of two values is the same twice in a row half the time.
    return Array.from({ length: 40 }, () => clientFieldsOf(model)).reduce((known, again) => known.map((field, i) => steady(field, again[i])), fields)
  } finally {
    globalThis.Date = RealDate
    Intl.DateTimeFormat = RealFormat
  }
}

/** The fields of one object that an app would call the same, within nested objects too. */
function* twinsOf(fields: Field[], path = ""): Generator<string[]> {
  const names = fields.map(({ name }) => camel(name))
  const twins = fields.filter((_, i) => names.indexOf(names[i]) !== names.lastIndexOf(names[i]))
  if (twins.length) yield twins.map(({ name }) => path + name)
  for (const field of fields) {
    let inner = declared(field).type
    while (inner.kind === "array") inner = inner.of
    if (inner.kind === "object") yield* twinsOf(inner.fields, `${path}${field.name}.`)
  }
}

/** Where a device reads a decimal, as `decimal128Paths` has them. */
function decimalsOf(fields: Field[], path = ""): string[] {
  return fields.flatMap(({ name, type }) => {
    while (type.kind === "array") type = type.of
    return type.kind === "decimal" ? [path + name] : type.kind === "object" ? decimalsOf(type.fields, `${path}${name}.`) : []
  })
}

/** What a device would miss, and nothing else would say. */
function* doubtsOf(model: string, where: string, fields: Field[]): Generator<string> {
  const schema = getModelZodSchema(model)
  const { shape } = schema
  const list = (names: string[]) => [...new Set(names)].map((name) => `"${name}"`).join(", ")
  const named = isEveryone(where) ? [] : namesIn(where)
  const known = new Set(["_id", ...CLIENT_ENGINE_FIELDS, ...Object.keys(shape)])

  const unknown = named.filter(({ name }) => !known.has(name)).map(({ name }) => name)
  if (unknown.length) yield `its streamWhere names ${list(unknown)}, no field of its schema, which PowerSync reads as null`
  const hasDefault = (name: string) => fieldOf(name, shape[name], { model, types: new Map() }).filled && parsedNow(shape[name], undefined)?.data != null
  const unfilled = named.filter(({ name, raw }) => raw && name !== "_id" && Object.hasOwn(shape, name) && hasDefault(name)).map(({ name }) => name)
  if (unfilled.length) yield `a row stored without it is null to its streamWhere, not the default: write ifnull(field, default) for ${list(unfilled)}`
  const absent = (getClientFields(model) ?? []).filter((name) => !known.has(name))
  if (absent.length) yield `its clientFields name ${list(absent)}, no field of its schema, which a native client does not get`
  for (const twins of twinsOf(fields)) yield `${list(twins)} are one name in an app, told apart by a "_" in the schema's order: a field like them added before one renames it, so rename one`
  const stored = decimal128Paths(schema)
  const asText = decimalsOf(fields).filter((path) => !stored.includes(path))
  if (asText.length) yield `${list(asText)}: a decimal in a union, a preprocess or a transform is stored as what the schema makes of it (text, as a rule), not as a Decimal128: write v.decimal128(), with .nullable() or .optional()`
  const changed = fields.filter(({ name, type }) => storesAnother(shape[name], type)).map(({ name }) => name)
  if (changed.length) yield `its schema stores another type than it takes, which a device cannot read back: ${list(changed)}`
}

/** The models a native client has: `sync: true` with a `streamWhere`. */
export function nativeModels(log: (line: string) => void = () => {}): NativeModel[] {
  const models: NativeModel[] = []
  for (const def of latestModelDefs().sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (!def.streamWhere) {
      if (def.sync) log(`  skip    ${def.name}: no streamWhere`)
      continue
    }
    // Retired, but kept for the apps that still write to it; or forgotten, so it is said.
    if (!def.sync) {
      log(`  skip    ${def.name}: a streamWhere, but no \`sync: true\``)
      continue
    }
    if (NO_NAME.test(def.name)) throw new Error(`PowerSync takes no table of the name "${def.name}": rename the model`)
    const type = typeName(def.name)
    // SQLite ignores the case of a table's name, and macOS and Windows that of a Kotlin class's file.
    const alike = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()
    const twin = models.find((m) => alike(m.type, type) || alike(m.table, def.name))
    if (twin) throw new Error(`Models "${twin.table}" and "${def.name}" are one ${alike(twin.table, def.name) ? "table" : type} on a native client: rename one`)
    const fields = steadyFieldsOf(def.name)
    for (const doubt of doubtsOf(def.name, def.streamWhere, fields)) log(`  check   ${def.name}: ${doubt}`)
    models.push({ table: def.name, type, where: def.streamWhere, fields, indexes: indexesOf(def.name, def.deviceIndexes ?? [], fields), newId: newIdOf(def.name) })
  }
  if (!models.length) throw new Error("No model has both `sync: true` and a `streamWhere`: nothing to generate")
  return models
}

