/** A client's value, for a message: in a template, an object it sent may throw (no `toString`, nested too deep). */
export const asText = (value: unknown): string => (value && typeof value === "object" ? "[object Object]" : String(value))
