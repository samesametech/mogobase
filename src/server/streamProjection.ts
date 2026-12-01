// A per-model projection of the shared live-query change streams (attachMogobaseWebSocket's
// `streamFields`). A live query uses a change event only to decide whether to re-run: its filter
// reads `operationType`, `documentKey._id`, a few `fullDocument.<field>`s, and `ignoreFields`
// reads the NAMES of the fields an update changed. A model whose rows carry big values no filter
// reads (a map of cells, of sort keys) shipped them whole, with every change, to every app
// server; projected, an event carries the routing fields and nothing else.
//
// The projection is one `$project` stage, after the hub's own `$match` in server-filter mode — a
// stage a change stream takes on MongoDB 4.2+ (only $match, $project, $addFields/$set, $unset,
// $replaceRoot/$replaceWith and $redact are allowed). It keeps `_id`, the event's resume token,
// unchanged: a pipeline that drops or alters it kills the stream.
//
// A filter must never silently stop matching because the projection dropped what it reads: a
// watch reading anything else goes to the model's unprojected shared stream (projectedFields),
// with a warning once per (model, path), and the hub refuses such a subscriber outright.

import type { Document } from "mongodb"
import { isPlainDocument } from "@/runtime/plainDocument"
import { CLIENT_ENGINE_FIELDS } from "@/runtime/models"

/**
 * The change-event fields a projected stream keeps, whatever a model's list says. `_id` is the
 * resume token: dropped or altered, the server ends the stream.
 */
export const KEPT_EVENT_FIELDS: readonly string[] = ["_id", "operationType", "documentKey", "ns", "clusterTime"]

/**
 * The document fields every projected stream keeps besides the listed ones: mogobase's own
 * (`_id`, `createdAt`, `updatedAt`, `deletedAt`). Small, on every row, and `_id` above all: a
 * nested inclusion keeps `fullDocument._id` only when named, so every single-row watch
 * (`ctx.watch(model, { _id })`) fell back to the unprojected stream.
 */
export const KEPT_DOCUMENT_FIELDS: readonly string[] = CLIENT_ENGINE_FIELDS

/** Why `field` cannot be a projected field path, or undefined when it can. */
export function invalidStreamField(field: unknown): string | undefined {
  if (typeof field !== "string" || !field) return "is not a non-empty string"
  if (field.includes("\0")) return "contains a NUL character"
  for (const segment of field.split(".")) {
    if (!segment) return "has an empty path segment"
    if (segment.startsWith("$")) return `has a segment starting with $ ("${segment}")`
    // `$project` reads "items.0" as a field named "0" in each element; a filter as a position.
    if (/^\d+$/.test(segment)) return `has a numeric segment ("${segment}"), which a projection and a filter read differently`
  }
  return undefined
}

const describeField = (field: unknown) => (typeof field === "string" ? JSON.stringify(field) : `a ${typeof field}`)

/**
 * A model's field list as a projection takes it: valid names only, unique and sorted, a field
 * under another listed one left out (the outer one keeps it whole, and a `$project` naming both
 * is a path collision MongoDB refuses). Also the entries it refused, each with why.
 */
export function normalizeFieldList(list: readonly unknown[]): { fields: string[]; refused: string[] } {
  const refused: string[] = []
  const valid = new Set<string>()
  for (const field of list) {
    const why = invalidStreamField(field)
    if (why) refused.push(`${describeField(field)} ${why}`)
    else valid.add(field as string)
  }
  return { fields: outermost(valid), refused }
}

// Sorted, without a field under another one: a `$project` naming both is a path collision.
function outermost(fields: Iterable<string>): string[] {
  const sorted = [...new Set(fields)].sort()
  return sorted.filter((f) => !sorted.some((outer) => f.startsWith(`${outer}.`)))
}

/**
 * attachMogobaseWebSocket's `streamFields`, checked once at attach: model → its normalized
 * field list. What it cannot use is warned about and left out — a value that is not an object
 * projects nothing, a model whose value is not an array is not projected, a bad field name is
 * dropped from its list.
 */
export function normalizeStreamFields(option: unknown): Map<string, readonly string[]> {
  const out = new Map<string, readonly string[]>()
  if (option === undefined || option === null) return out
  // A plain object only: a Map passed instead has no own entries, and projected nothing unsaid.
  const proto = isPlainDocument(option) ? Object.getPrototypeOf(option) : undefined
  if (proto !== Object.prototype && proto !== null) {
    console.warn("[mogobase] streamFields must be a plain object of model name → field names; ignored: no stream is projected.")
    return out
  }
  for (const [model, list] of Object.entries(option)) {
    if (!Array.isArray(list)) {
      console.warn(`[mogobase] streamFields.${model} must be an array of field names; ignored: ${model}'s stream is not projected.`)
      continue
    }
    const { fields, refused } = normalizeFieldList(list)
    for (const entry of refused) console.warn(`[mogobase] streamFields.${model}: ${entry}; left out of the projection.`)
    // Nothing usable left: not projected. Projected to the engine fields alone, every watch on a
    // real field fell back while the rest did not — two streams for the model in each database.
    // An empty list given as such is kept: `_id` and unfiltered watches need nothing more.
    if (list.length > 0 && fields.length === 0) {
      console.warn(`[mogobase] streamFields.${model} names no usable field; ignored: ${model}'s stream is not projected.`)
      continue
    }
    out.set(model, fields)
  }
  return out
}

/**
 * The `$project` stage of a stream projected to `fields`: the event's routing fields
 * (KEPT_EVENT_FIELDS), `fullDocument.<field>` for each listed field and mogobase's own
 * (KEPT_DOCUMENT_FIELDS), and of an update's description the names of the fields it changed
 * (`updatedFields` as the LIST of their names, which `changedPaths` and so `ignoreFields` read),
 * `removedFields` and `truncatedArrays` — never the updated values. An event with no
 * description (insert, replace, delete) gets none. A list, not `{ name: true }`: `$arrayToObject`
 * may refuse a dotted name ("cells.f1", any nested update) before MongoDB 5.0, which would end
 * the stream on such an event — after it started, so with no fallback.
 */
export function streamProjection(fields: readonly string[]): Document {
  const project: Record<string, unknown> = {}
  for (const field of KEPT_EVENT_FIELDS) project[field] = 1
  for (const field of outermost([...KEPT_DOCUMENT_FIELDS, ...fields])) project[`fullDocument.${field}`] = 1
  project.updateDescription = {
    $cond: [
      { $eq: [{ $type: "$updateDescription" }, "object"] },
      {
        updatedFields: { $map: { input: { $objectToArray: "$updateDescription.updatedFields" }, as: "f", in: "$$f.k" } },
        removedFields: "$updateDescription.removedFields",
        truncatedArrays: "$updateDescription.truncatedArrays",
      },
      "$$REMOVE",
    ],
  }
  return { $project: project }
}

/**
 * Whether a stream projected to `fields` carries the change-event `path` as MongoDB sent it: a
 * kept event field or under one, or `fullDocument.<listed or engine field>` or under one. Not the whole
 * `fullDocument`, not a path above a listed field (`meta` when `meta.a` is listed: only part of
 * it is there), not `updateDescription.*` (its values are gone).
 */
export function projectionKeeps(path: string, fields: readonly string[]): boolean {
  const top = path.split(".", 1)[0]
  if (KEPT_EVENT_FIELDS.includes(top)) return true
  if (!path.startsWith("fullDocument.")) return false
  const inDocument = path.slice("fullDocument.".length)
  const under = (f: string) => inDocument === f || inDocument.startsWith(`${f}.`)
  return KEPT_DOCUMENT_FIELDS.some(under) || fields.some(under)
}

/**
 * The first path a hub filter (a change-event filter: `$and`/`$or`/`$nor`/`$not` over field
 * conditions) reads that a stream projected to `fields` does not carry — or undefined when the
 * filter reads only what it keeps. Any other operator counts as reading what it likes.
 */
export function droppedPath(filter: unknown, fields: readonly string[]): string | undefined {
  if (filter === undefined || filter === null) return undefined
  if (!isPlainDocument(filter)) return "(a filter that is not a document)"
  for (const [key, value] of Object.entries(filter)) {
    if (key === "$and" || key === "$or" || key === "$nor") {
      if (!Array.isArray(value)) return key
      for (const sub of value) {
        const found = droppedPath(sub, fields)
        if (found !== undefined) return found
      }
      continue
    }
    if (key === "$not") {
      const found = droppedPath(value, fields)
      if (found !== undefined) return found
      continue
    }
    if (key.startsWith("$") || !projectionKeeps(key, fields)) return key
  }
  return undefined
}

const warned = new Set<string>()

/**
 * The fields to project a live-query hub watch on `model` to: the model's `streamFields` list
 * when its filter reads only what that projection keeps, else undefined — the model's
 * unprojected shared stream, with a warning once per (model, path). Refusing the watch would
 * break a live query over a configuration slip; sending it the projected stream would leave it
 * matching nothing.
 */
export function projectedFields(
  streamFields: ReadonlyMap<string, readonly string[]>,
  dbName: string,
  model: string,
  filter: unknown
): readonly string[] | undefined {
  const fields = streamFields.get(model)
  if (!fields) return undefined
  const dropped = droppedPath(filter, fields)
  if (dropped === undefined) return fields
  // Keyed without the database: per-tenant databases would repeat it once per tenant.
  const key = `${model}\u0000${dropped}`
  if (!warned.has(key)) {
    warned.add(key)
    // The field to list: the path in the document, up to an array position (not a valid name).
    const segments = dropped.startsWith("fullDocument.") ? dropped.slice("fullDocument.".length).split(".") : []
    const position = segments.findIndex((s) => /^\d+$/.test(s))
    const field = (position === -1 ? segments : segments.slice(0, position)).join(".")
    const fix = field
      ? `Add "${field}" to streamFields.${model} to keep it on the projected stream.`
      : `A projected stream never carries it (only ${KEPT_EVENT_FIELDS.join(", ")} and the listed fullDocument fields).`
    console.warn(
      `[mogobase] a live-query watch on ${dbName}.${model} filters on ${dropped}, which streamFields.${model} ` +
        `does not keep: it watches ${model}'s unprojected shared stream instead — a second stream for ${model} ` +
        `in every database it is watched in (a pooled connection each), carrying whole documents. ${fix} ` +
        `(Logged once per model and path.)`
    )
  }
  return undefined
}
