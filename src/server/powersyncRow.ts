/** PowerSync's service takes a row over 15 MiB from every device, and says so in its own log only. Less its id and stamps. */
export const MAX_ROW_BYTES = 15 * 1024 * 1024 - 4096

/** What PowerSync leaves out of a row, wherever it stands; a UUID (subtype 4) is sent as its text. */
export const isBytes = (value: any): boolean => ArrayBuffer.isView(value) || (value?._bsontype === "Binary" && value.sub_type !== 4)

/** A row's length as PowerSync sends it: JSON, in which an object or a list is JSON text of its own. */
export function sentBytes(fields: string[], row: Record<string, any>): number {
  // `this[key]`: a Buffer is its toJSON's answer by the time it is `value`.
  const json = (value: unknown) =>
    JSON.stringify(value, function (this: any, key, v) {
      return isBytes(this[key]) ? undefined : typeof v === "bigint" ? String(v) : v
    })
  return Buffer.byteLength(json(Object.fromEntries(fields.map((name) => [name, row[name] && typeof row[name] === "object" ? json(row[name]) : row[name]]))))
}
