import type { Field, FieldType } from "./fields"
import { declared, SQLITE_COLUMN } from "./fields"
import type { NativeModel } from "./models"
import { MOGOBASE_MEMBERS, nestedName, properties, ROW_MEMBERS, singular } from "./naming"

const KEYWORDS = new Set("as associatedtype await break case catch class continue default defer deinit do else enum extension fallthrough false fileprivate for func guard if import in init inout internal is let nil operator precedencegroup private protocol public repeat rethrows return self static struct subscript super switch throw throws true try typealias var where while".split(" "))
const quoted = (name: string) => (KEYWORDS.has(name) ? `\`${name}\`` : name)
// JSON's escapes, but for the three Swift spells its own way, and a DEL, which it takes only as one.
const text = (value: string) => JSON.stringify(value).replaceAll("\x7f", "\\u007f").replace(/\\(?:u([0-9a-f]{4})|(.))/g, (escape, hex, char) => (hex ? `\\u{${hex}}` : char === "b" ? "\\u{8}" : char === "f" ? "\\u{c}" : escape))

type Scalar = Exclude<FieldType["kind"], "array" | "object">
const SCALAR: Record<Scalar, { type: string; read: string; write: string; zero?: string }> = {
  text: { type: "String", read: "string", write: "text", zero: '""' },
  integer: { type: "Int", read: "int", write: "integer", zero: "0" },
  real: { type: "Double", read: "double", write: "number", zero: "0" },
  boolean: { type: "Bool", read: "bool", write: "bool", zero: "false" },
  decimal: { type: "Decimal", read: "decimal", write: "decimal", zero: "0" },
  date: { type: "Date", read: "date", write: "date", zero: "Date(timeIntervalSince1970: 0)" },
  json: { type: "String", read: "string", write: "text" },
}

export function swiftModels(models: NativeModel[]): string {
  const accessors = properties(models.map((m) => m.table), MOGOBASE_MEMBERS)
  return `// Written by \`mogobase generate swift\`: do not edit. Run it again when a model changes.
import Foundation
import PowerSync

nonisolated let mogobaseSchema = Schema(tables: [
${models.map((m) => `    Table(name: ${m.type}.table, columns: ${m.type}.columns, indexes: ${m.type}.indexes),`).join("\n")}
])

nonisolated extension Mogobase {
${models.map((m, i) => `    var ${quoted(accessors[i])}: MogobaseTable<${m.type}> { table() }`).join("\n")}
}

${models.map(model).join("\n")}`
}

function model({ table, type, fields, indexes, newId }: NativeModel): string {
  const nested: Nested = { path: type, used: new Set([type.toLowerCase()]), types: [], decoders: [] }
  const names = properties(fields.map((f) => f.name), ROW_MEMBERS)
  const props = fields.map((f, i) => prop(declared(f), quoted(names[i]), nested))
  return `nonisolated struct ${type}: MogobaseModel {
    var id: String${newId ? ` = MogobaseID.${newId === "uuid" ? "uuid" : "new"}()` : ""}
${props.map((p) => `    var ${p.name}: ${p.type}${p.initial}`).join("\n")}
    /// Set by the server.
    var createdAt: Date? = nil
    var updatedAt: Date? = nil
${nested.types.map((n) => `\n${n}`).join("")}
    static let table = ${text(table)}
    static let columns: [Column] = [
${props.map((p) => `        .${p.column}(${p.key}),`).join("\n")}
        .integer("createdAt"),
        .integer("updatedAt"),
    ]
    static let indexes: [Index] = [${indexes.map((i) => `
        Index(name: ${text(i.name)}, columns: [${i.columns.map((c) => `IndexedColumn.${c.ascending ? "ascending" : "descending"}(${text(c.name)})`).join(", ")}]),`).join("")}${indexes.length ? "\n    " : ""}]
}

nonisolated extension ${type} {
    init(row: MogobaseRow) throws {
        id = try row.string("id") ?? ""
${props.map((p) => `        ${p.name} = ${p.read}`).join("\n")}
        createdAt = try row.stamp("createdAt")
        updatedAt = try row.stamp("updatedAt")
    }

    func values() throws -> [String: SQLValue] {
        [${props.map((p) => `\n            ${p.key}: ${p.write},`).join("") || ":"}${props.length ? "\n        " : ""}]
    }
}
${nested.decoders.map((d) => `\n${d}`).join("")}`
}

/** The types declared inside a row's struct: `path` is where they stand, `used` the names taken. */
type Nested = { path: string; used: Set<string>; types: string[]; decoders: string[] }

function prop(field: Field, name: string, nested: Nested) {
  const key = text(field.name)
  const column = SQLITE_COLUMN[field.type.kind]
  const scalar = field.type.kind === "array" || field.type.kind === "object" ? undefined : SCALAR[field.type.kind]
  const type = scalar ? scalar.type : jsonType(field.type, field.name, nested, "    ")
  const zero = field.default !== undefined ? literal(field) : scalar ? scalar.zero : field.type.kind === "array" ? "[]" : undefined
  // A stored row may lack a field its schema requires: read as its zero, or one old row would end the whole list.
  const optional = field.optional || zero === undefined
  const read = scalar ? `try row.${scalar.read}(${key})` : `try row.json(${key})`
  return {
    name,
    key,
    column,
    // Of a new row the schema requires it: `T?` would be nil unasked, `Optional<T>` is asked for.
    type: field.optional ? `${type}?` : optional ? `Optional<${type}>` : type,
    initial: field.default !== undefined ? ` = ${literal(field)}` : field.optional ? " = nil" : "",
    read: optional ? read : `${read} ?? ${zero}`,
    write: scalar ? `${["number", "decimal"].includes(scalar.write) ? "try " : ""}.${scalar.write}(${name})` : `try .json(${name})`,
  }
}

function literal({ type, default: value }: Field): string {
  if (Array.isArray(value)) return "[]"
  if (type.kind === "decimal") return `Decimal(string: ${text(String(value))})!`
  return typeof value === "string" ? text(value) : String(value)
}

// Within JSON a decimal and a date are strings.
function jsonType(type: FieldType, name: string, nested: Nested, indent: string): string {
  if (type.kind === "array") return `[${jsonType(type.of, singular(name), nested, indent)}]`
  if (type.kind !== "object") return type.kind === "decimal" || type.kind === "date" ? "String" : SCALAR[type.kind].type
  const struct = nestedName(name, nested.used)
  const inner: Nested = { ...nested, path: `${nested.path}.${struct}`, types: [] }
  const names = properties(type.fields.map((f) => f.name), ["self"])
  const members = type.fields.map((f, i) => {
    const t = jsonType(f.type, f.name, inner, `${indent}    `)
    const zero = f.default !== undefined ? (typeof f.default === "string" ? text(f.default) : literal(f)) : f.type.kind === "array" ? "[]" : f.type.kind === "decimal" ? '"0"' : f.type.kind === "object" || f.type.kind === "date" ? undefined : SCALAR[f.type.kind].zero
    const optional = f.optional || zero === undefined
    return {
      line: `${indent}    var ${quoted(names[i])}: ${t}${optional ? "?" : ""}${f.default !== undefined ? ` = ${zero}` : optional ? " = nil" : ""}`,
      key: `${indent}        case ${quoted(names[i])}${names[i] === f.name ? "" : ` = ${text(f.name)}`}`,
      write: `        try json.encode(self.${quoted(names[i])}, forKey: .${quoted(names[i])})`,
      // An optional field with a default: a null stays one, and only a missing field is the default.
      read: `        self.${quoted(names[i])} = ${optional && f.default !== undefined ? `try !json.contains(.${quoted(names[i])}) ? ${zero} : ` : "try "}json.decodeIfPresent(${t}.self, forKey: .${quoted(names[i])})${optional ? "" : ` ?? ${zero}`}`,
    }
  })
  nested.types.push(`${indent}nonisolated struct ${struct}: Codable, Sendable, Equatable {
${members.map((m) => m.line).join("\n")}

${indent}    enum CodingKeys: String, CodingKey {
${members.map((m) => m.key).join("\n")}
${indent}    }
${inner.types.map((n) => `\n${n}`).join("")}${indent}}
`)
  // Beside the struct, not in it: there it would take the memberwise init away.
  nested.decoders.push(`nonisolated extension ${inner.path} {
    init(from decoder: any Decoder) throws {
        let json = try decoder.container(keyedBy: CodingKeys.self)
${members.map((m) => m.read).join("\n")}
    }

    // A null is written out, where Swift's own would leave it out: read again, a missing field is its default.
    func encode(to encoder: any Encoder) throws {
        var json = encoder.container(keyedBy: CodingKeys.self)
${members.map((m) => m.write).join("\n")}
    }
}
`)
  return struct
}
