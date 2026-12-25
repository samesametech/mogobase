import type { Field } from "./fields"
import type { NativeModel } from "./models"

const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`

// One missing here is quoted, which the service refuses aloud; a field taken for one would match nothing in silence.
const SQL_WORDS = new Set(
  `ALL AND AS ASC BETWEEN BLOB BY CASE CAST COLLATE CROSS CURRENT_TIMESTAMP DESC DISTINCT ELSE END ESCAPE EXCEPT EXISTS FALSE FROM GLOB GROUP HAVING ILIKE IN INNER INTEGER
  INTERSECT IS ISNULL JOIN LATERAL LEFT LIKE LIMIT NOT NOTNULL NULL NUMERIC OFFSET ON OR ORDER OUTER REAL SELECT TEXT THEN TRUE UNION USING VALUES WHEN WHERE WITH`.split(/\s+/)
)

// A string, a quoted name, a comment, a number or a word.
const TOKENS = /'(?:[^']|'')*'|"(?:[^"]|"")*"|--.*|\/\*[\s\S]*?\*\/|\d[\w.]*|[\p{L}_][\p{L}\p{M}\p{N}_$]*/gu

/** A `streamWhere` that is no condition: every row, to every signed-in person. */
export const isEveryone = (where: string) => where.trim().toLowerCase() === "everyone"

/** The names of fields in a condition. `raw`: nothing there asks whether it is null. */
export function namesIn(sql: string): { name: string; raw: boolean }[] {
  const words = [...sql.matchAll(TOKENS)].map((m) => ({ token: m[0], next: sql.slice(m.index + m[0].length), last: sql.slice(0, m.index) }))
  // Another table's names are not known here.
  if (words.some(({ token }) => /^select$/i.test(token))) return []
  const names = words.filter(({ token, next, last }) => /^["\p{L}_]/u.test(token) && !SQL_WORDS.has(token.toUpperCase()) && !/^\s*[(.]/.test(next) && !/(\.\s*|\bas\s+)$/i.test(last))
  const nameOf = (token: string) => token.replace(/^"|"$/g, "")
  const asked = new Set(names.filter(({ next, last }) => /\bifnull\s*\(\s*$/i.test(last) || /^\s+(is\s+(not\s+)?null|isnull|notnull)\b/i.test(next)).map(({ token }) => nameOf(token)))
  return names.map(({ token }) => ({ name: nameOf(token), raw: !asked.has(nameOf(token)) }))
}

/** Without quotes, PowerSync lowercases a name, so `userId = …` matched nothing, and said nothing, and refuses `größe`.
 * Its comments go: one at the end would take in what follows the condition. */
function quoteNames(sql: string): string {
  return sql.replace(TOKENS, (token, at: number) => {
    if (/^(--|\/\*)/.test(token)) return " "
    const calls = /^\s*\(/.test(sql.slice(at + token.length)) // LENGTH(…)
    return /^[\p{L}_]/u.test(token) && !/^[a-z_][a-z0-9_]*$/.test(token) && !SQL_WORDS.has(token) && !/^(true|false)$/i.test(token) && !calls ? quoted(token) : token
  })
}

/** A stored row may lack a field that has a default: without this, `done = 0` does not find it on the device. */
function column({ name, type, optional, default: value }: Field): string {
  if (value === undefined || optional) return quoted(name)
  const literal = Array.isArray(value) ? "'[]'" : typeof value === "string" ? `'${value.replaceAll("'", "''")}'` : String(Number(value))
  return `ifnull(${quoted(name)}, ${type.kind === "real" && Number.isInteger(value) ? `${literal}.0` : literal}) AS ${quoted(name)}`
}

// Milliseconds, also of a stamp stored as a Date (from before mogobase, or a migration).
const stamp = (name: string) => `iif(typeof("${name}") = 'text', cast(unixepoch("${name}", 'subsec') * 1000 + 0.5 as integer), "${name}") AS "${name}"`

/** PowerSync's sync-config.yaml: one stream per model, its live rows that `streamWhere` lets this person read. */
export function streamsYaml(models: NativeModel[]): string {
  const streams = models.map(({ table, where, fields }) => {
    const columns = ["_id AS id", ...fields.map(column), stamp("createdAt"), stamp("updatedAt")]
    const mine = isEveryone(where) ? "" : `(${quoteNames(where)}) AND `
    const query = `SELECT ${columns.join(", ")}\nFROM ${quoted(table)}\nWHERE ${mine}"deletedAt" IS NULL`
    return `  ${JSON.stringify(table)}:
    auto_subscribe: true
    query: |
      ${query.replace(/\r?\n/g, "\n      ")}
`
  })
  return `# Written by \`mogobase generate streams\` from defineModel's streamWhere: do not edit.
config:
  edition: 3
  # A boolean within an object or a list stays one: PowerSync's own default is 1 or 0.
  fixed_booleans_in_json: true

streams:
${streams.join("\n")}`
}
