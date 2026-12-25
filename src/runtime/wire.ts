// What JSON makes of a decimal and a date, back to what a model's schema has there.
import { z } from "zod/v4"
import { arrayElement, isDecimal128Schema, objectShape, plainDecimal, unwrap } from "./decimal"
import { isPlainDocument } from "./plainDocument"

// `new Date` alone makes a date of "Room 5", and reads one without a zone in the server's.
// Java's OffsetDateTime leaves out seconds that are zero.
const ISO = z.union([z.iso.datetime({ offset: true }), z.iso.datetime({ offset: true, precision: -1 })])

/** The date that ISO text with its zone names, or that JSON made of one past the year 9999; any other value as it is. */
export function dateFromText(value: any): any {
  if (typeof value !== "string") return value
  const date = new Date(value)
  return ISO.safeParse(value).success || date.toJSON() === value ? date : value
}

/** `value` with its dates as the text JSON has for them: a browser's store keeps no Date (RxDB made one `{}`), and a pull brings none. */
export function datesAsText(value: any, invalid: any = null): any {
  if (value instanceof Date) return value.toJSON() ?? invalid
  if (Array.isArray(value)) return value.map((v) => datesAsText(v, invalid))
  return isPlainDocument(value) ? Object.fromEntries(Object.entries(value).map(([key, v]) => [key, datesAsText(v, invalid)])) : value
}

/** A filter for rows whose dates are text. An invalid Date finds none, as `invalid`: null would find the rows without a date. */
export const filterByText = (filter: any, invalid: any = NaN): any => datesAsText(filter, invalid)

/** `value` with a Date for each `v.date()`, and text for a decimal in MongoDB's own JSON. What does not read as one stays. */
export function fromJson(schema: any, value: any): any {
  if (value == null || !schema) return value
  if (isDecimal128Schema(schema)) return typeof value.$numberDecimal === "string" ? plainDecimal(value.$numberDecimal) : value
  const def = unwrap(schema)?._zod?.def
  if (def?.type === "date") return dateFromText(value)
  // Not `def.getter()`: it makes the schema anew, for each value of a long list.
  if (def?.type === "lazy") return fromJson(unwrap(schema)._zod.innerType, value)
  if (def?.type === "intersection") return fromJson(def.right, fromJson(def.left, value))
  // What is stored is what goes in; a preprocess has no schema there.
  if (def?.type === "pipe") return fromJson(def.in._zod.def.type === "transform" ? def.out : def.in, value)
  const shape = objectShape(schema)
  if ((shape || def?.type === "record") && isPlainDocument(value)) {
    const of = (key: string) => (!shape ? def.valueType : Object.hasOwn(shape, key) ? shape[key] : def?.catchall)
    return Object.fromEntries(Object.entries(value).map(([key, v]) => [key, fromJson(of(key), v)]))
  }
  if (!Array.isArray(value)) return value
  if (def?.type === "tuple") return value.map((v, i) => fromJson(def.items[i] ?? def.rest, v))
  const item = arrayElement(schema)
  return item ? value.map((v) => fromJson(item, v)) : value
}
