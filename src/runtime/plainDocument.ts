// What counts as a document to walk into — as opposed to a value to keep whole — for every part
// of mogobase that walks filters and expressions: watchInput's rewrites, filterKey, the matcher's
// embedded-document equality. A plain object: not an array, a Date, a RegExp, bytes, a Map, a Set, or a BSON value
// (ObjectId, Decimal128, Long, Binary, …, all marked by `_bsontype`). Three copies of this had
// drifted, and the one without the RegExp / BSON exclusions walked an ObjectId in a sync policy's
// $expr into { buffer: {…} } — a filter that never matched. Browser-safe: no imports.

/** PowerSync's service throws on a row nested deeper, and then streams nothing to anybody until it is mended. */
export const MAX_LEVELS = 20

export function tooDeep(value: unknown, levels = MAX_LEVELS): boolean {
  if (!Array.isArray(value) && !isPlainDocument(value)) return false
  return !levels || Object.values(value).some((item) => tooDeep(item, levels - 1))
}

export function isPlainDocument(value: unknown): value is Record<string, any> {
  return (
    !!value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    !(value instanceof Date) &&
    !(value instanceof RegExp) &&
    !(value instanceof Map || value instanceof Set) &&
    !ArrayBuffer.isView(value) &&
    typeof (value as any)._bsontype !== "string"
  )
}
