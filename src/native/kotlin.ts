import type { Field, FieldType } from "./fields"
import { declared, SQLITE_COLUMN } from "./fields"
import type { NativeModel } from "./models"
import { MOGOBASE_MEMBERS, nestedName, properties, ROW_MEMBERS, singular } from "./naming"

const KEYWORDS = new Set("as break class continue do else false for fun if in interface is null object package return super this throw true try typealias typeof val var when while".split(" "))
const quoted = (name: string) => (KEYWORDS.has(name) ? `\`${name}\`` : name)
const text = (value: string) => JSON.stringify(value).replaceAll("$", "\\$").replace(/\\(.)/g, (escape, char) => (char === "f" ? "\\u000c" : escape))

/** `in.company.app`: a word of Kotlin's own within a package's name. */
export const packagePath = (name: string) => name.split(".").map(quoted).join(".")

type Scalar = Exclude<FieldType["kind"], "array" | "object">
const SCALAR: Record<Scalar, { type: string; read: string; write?: string; zero?: string }> = {
  text: { type: "String", read: "text", zero: '""' },
  integer: { type: "Long", read: "long", zero: "0L" },
  real: { type: "Double", read: "double", write: "finite", zero: "0.0" },
  boolean: { type: "Boolean", read: "bool", zero: "false" },
  decimal: { type: "BigDecimal", read: "decimal", write: "decimalText", zero: "BigDecimal.ZERO" },
  date: { type: "Instant", read: "date", write: "dateText", zero: "Instant.fromEpochMilliseconds(0)" },
  json: { type: "String", read: "text" },
}

export function kotlinModels(models: NativeModel[], packageName: string): string {
  const accessors = properties(models.map((m) => m.table), MOGOBASE_MEMBERS)
  return `// Written by \`mogobase generate kotlin\`: do not edit. Run it again when a model changes.
package ${packagePath(packageName)}

import com.powersync.db.schema.Column
import com.powersync.db.schema.Index
import com.powersync.db.schema.IndexedColumn
import com.powersync.db.schema.Schema
import com.powersync.db.schema.Table
import java.math.BigDecimal
import kotlin.time.Instant
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

val mogobaseSchema = Schema(listOf(
${models.map((m) => `    Table(${m.type}.table, ${m.type}.columns, ${m.type}.indexes),`).join("\n")}
))

${models.map((m, i) => `val Mogobase.${quoted(accessors[i])}: MogobaseTable<${m.type}> get() = table(${m.type})`).join("\n")}

${models.map(model).join("\n")}`
}

/** The JVM loads no method of more than 255 slots, though Kotlin compiles one: a constructor has one for each value (two for
 * a Long or a Double), one for every 32 of them and one more (what reads it from JSON asks that many), and two of its own. */
function checkSlots(type: string, types: string[]): void {
  const slots = types.reduce((sum, t) => sum + (t === "Long" || t === "Double" ? 2 : 1), Math.floor(types.length / 32) + 3)
  if (slots > 255) throw new Error(`Kotlin's class ${type} would have more fields than the JVM loads (${slots} of 255 slots, two for a number): put some of them in an object of their own`)
}

function model({ table, type, fields, indexes, newId }: NativeModel): string {
  const nested: Nested = { used: new Set([type.toLowerCase()]), types: [] }
  const names = properties(fields.map((f) => f.name), ROW_MEMBERS)
  const props = fields.map((f, i) => prop(declared(f), quoted(names[i]), nested))
  checkSlots(type, [...props.map((p) => p.type), "String", "Instant?", "Instant?"])
  return `data class ${type}(
${props.filter((p) => !p.initial).map((p) => `    val ${p.name}: ${p.type},`).join("\n")}
${props.filter((p) => p.initial).map((p) => `    val ${p.name}: ${p.type}${p.initial},`).join("\n")}
    override val id: String${newId ? ` = MogobaseId.${newId === "uuid" ? "uuid" : "new"}()` : ""},
    /** Set by the server. */
    val createdAt: Instant? = null,
    val updatedAt: Instant? = null,
) : MogobaseModel {
${nested.types.map((n) => `${n}\n`).join("")}    companion object : MogobaseSpec<${type}> {
        override val table = ${text(table)}
        override val columns = listOf(
${props.map((p) => `            Column.${p.column}(${p.key}),`).join("\n")}
            Column.integer("createdAt"),
            Column.integer("updatedAt"),
        )
        override val indexes = listOf<Index>(${indexes.map((i) => `
            Index(${text(i.name)}, listOf(${i.columns.map((c) => `IndexedColumn.${c.ascending ? "ascending" : "descending"}(${text(c.name)})`).join(", ")})),`).join("")}${indexes.length ? "\n        " : ""})

        override fun read(row: MogobaseRow) = ${type}(
${props.map((p) => `            ${p.name} = ${p.read},`).join("\n")}
            id = row.text("id")!!,
            createdAt = row.stamp("createdAt"),
            updatedAt = row.stamp("updatedAt"),
        )

        override fun values(model: ${type}): Map<String, Any?> = mapOf(
${props.map((p) => `            ${p.key} to ${p.write},`).join("\n")}
        )
    }
}
`.replace(/\(\n\n/, "(\n")
}

/** The types declared inside a row's class, and the names they have taken. */
type Nested = { used: Set<string>; types: string[] }

function prop(field: Field, name: string, nested: Nested) {
  const key = text(field.name)
  const scalar = field.type.kind === "array" || field.type.kind === "object" ? undefined : SCALAR[field.type.kind]
  const type = scalar ? scalar.type : jsonType(field.type, field.name, nested, "    ")
  const zero = field.default !== undefined ? literal(field) : scalar ? scalar.zero : field.type.kind === "array" ? "emptyList()" : undefined
  // A stored row may lack a field its schema requires: read as its zero, or one old row would end the whole list.
  const optional = field.optional || zero === undefined
  const read = scalar ? `row.${scalar.read}(${key})` : `row.json(${key})`
  const value = `model.${name}`
  return {
    name,
    key,
    column: SQLITE_COLUMN[field.type.kind],
    type: optional ? `${type}?` : type,
    // None where the schema requires it of a new row.
    initial: field.default !== undefined ? ` = ${literal(field)}` : field.optional ? " = null" : "",
    read: optional ? read : `${read} ?: ${zero}`,
    write: scalar ? (scalar.write ? `${scalar.write}(${value})` : value) : `jsonText(${value})`,
  }
}

function literal({ type, default: value }: Field): string {
  if (Array.isArray(value)) return "emptyList()"
  if (type.kind === "decimal") return `BigDecimal(${text(String(value))})`
  if (type.kind === "integer") return `${value}L`
  if (type.kind === "real") return Number.isInteger(value) ? `${value}.0` : String(value)
  return typeof value === "string" ? text(value) : String(value)
}

// Within JSON a decimal and a date are strings.
function jsonType(type: FieldType, name: string, nested: Nested, indent: string): string {
  if (type.kind === "array") return `List<${jsonType(type.of, singular(name), nested, indent)}>`
  if (type.kind !== "object") return type.kind === "decimal" || type.kind === "date" ? "String" : SCALAR[type.kind].type
  const dataClass = nestedName(name, nested.used)
  const inner: Nested = { ...nested, types: [] }
  const names = properties(type.fields.map((f) => f.name))
  // Each has a default, since a stored value may lack it: without one, the whole list it is in would not read.
  const types: string[] = []
  const lines = type.fields.map((f, i) => {
    const t = jsonType(f.type, f.name, inner, `${indent}    `)
    const zero = f.default !== undefined ? (typeof f.default === "string" ? text(f.default) : literal(f)) : f.type.kind === "array" ? "emptyList()" : f.type.kind === "decimal" ? '"0"' : f.type.kind === "object" || f.type.kind === "date" ? undefined : SCALAR[f.type.kind].zero
    const serial = names[i] === f.name ? "" : `@SerialName(${text(f.name)}) `
    types.push(f.optional || zero === undefined ? `${t}?` : t)
    return `${indent}    ${serial}val ${quoted(names[i])}: ${types[i]} = ${f.default === undefined && (f.optional || zero === undefined) ? "null" : zero},`
  })
  checkSlots(dataClass, types)
  nested.types.push(`${indent}@Serializable\n${indent}data class ${dataClass}(\n${lines.join("\n")}\n${indent})${inner.types.length ? ` {\n${inner.types.join("\n")}${indent}}` : ""}\n`)
  return dataClass
}
