import { BSON, Decimal128 } from "mongodb"

// Decimal128 holds 34 digits; the driver's parser takes time by the square of the length, so that a list of long texts held the process up.
const MAX_LENGTH = 200

/** The text as MongoDB's decimal. Throws on what is none, as the driver does: an upload tells a value it can never store by that. */
export function toDecimal128(text: string): Decimal128 {
  const digits = text.replace(/^(-?)0+(?=\d)/, "$1")
  if (digits.length > MAX_LENGTH) throw new BSON.BSONError(`Not a decimal: ${digits.length} characters`)
  return Decimal128.fromString(digits)
}
