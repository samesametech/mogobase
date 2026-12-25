import { describe, expect, it } from "vitest"
import { clientFieldsOf, fromSqlite } from "@/native/fields"
import { defineModel } from "@/runtime/models"
import { v } from "@/server/handlers"

describe("clientFieldsOf", () => {
  it("reads each zod type, through its wrappers", () => {
    defineModel("fields_all", {
      name: v.string(),
      status: v.enum(["open", "shut"]).default("open"),
      size: v.int(),
      whole: v.number().int(),
      rate: v.number().nullable(),
      on: v.boolean().optional().default(true),
      cost: v.decimal128().nullish(),
      at: v.date(),
      tags: v.array(v.string()),
      lines: v.array(v.object({ sku: v.string(), qty: v.int().optional() })).optional(),
      any: v.any(),
    })
    const fields = clientFieldsOf("fields_all")
    expect(Object.fromEntries(fields.map((f) => [f.name, f.type.kind]))).toEqual({
      name: "text", status: "text", size: "integer", whole: "integer", rate: "real", on: "boolean", cost: "decimal", at: "date", tags: "array", lines: "array", any: "json",
    })
    expect(fields.filter((f) => f.optional).map((f) => f.name)).toEqual(["rate", "cost", "lines", "any"]) // `on` has its default whenever it is missing
    expect(fields.filter((f) => f.default !== undefined).map((f) => [f.name, f.default])).toEqual([["status", "open"], ["on", true]])
    expect(fields.find((f) => f.name === "lines")!.type).toEqual({
      kind: "array",
      of: { kind: "object", fields: [{ name: "sku", type: { kind: "text" }, optional: false, nullable: false, omittable: false, filled: false }, { name: "qty", type: { kind: "integer" }, optional: true, nullable: false, omittable: true, filled: false }] },
    })
  })

  it("types what a client could not write back otherwise: number enums, open objects, defaults of another kind", () => {
    enum Level { Low, High }
    defineModel("fields_odd", {
      level: v.enum(Level),
      size: v.union([v.literal(1), v.literal(2)]).default(1),
      either: v.union([v.string(), v.int()]).default(1),
      open: v.looseObject({ a: v.string() }),
      shut: v.strictObject({ a: v.string().nullable() }),
      tags: v.array(v.string()).default([]),
      some: v.array(v.string()).default(["a"]),
      at: v.date().default(() => new Date()),
    })
    const byName = Object.fromEntries(clientFieldsOf("fields_odd").map((f) => [f.name, f]))
    expect(Object.fromEntries(Object.entries(byName).map(([k, f]) => [k, f.type.kind]))).toEqual({ level: "integer", size: "integer", either: "json", open: "json", shut: "object", tags: "array", some: "array", at: "date" })
    expect([byName.size.default, byName.tags.default, byName.tags.optional]).toEqual([1, [], false])
    for (const name of ["either", "some", "at"]) expect(byName[name]).toMatchObject({ optional: true }), expect(byName[name].default).toBeUndefined()
    expect((byName.shut.type as any).fields[0]).toMatchObject({ nullable: true, omittable: false })
  })

  it("types a union by what its options share, and a preprocessed field by what comes out", () => {
    defineModel("fields_union", {
      zip: v.union([v.string().length(5), v.literal("")]),
      size: v.union([v.int(), v.number()]),
      maybe: v.union([v.string(), v.null()]),
      trimmed: v.preprocess((x) => x, v.string()),
      odd: v.union([v.object({ a: v.string() }), v.object({ b: v.string() })]),
      huge: v.number().default(1e21),
    })
    expect(clientFieldsOf("fields_union").map((f) => [f.name, f.type.kind, f.optional])).toEqual([
      ["zip", "text", false], ["size", "real", false], ["maybe", "text", true], ["trimmed", "text", false], ["odd", "json", false], ["huge", "real", true],
    ])
  })

  it("asks for a field that may be undefined but not left out, as zod does", () => {
    defineModel("fields_undefined", { a: v.union([v.string(), v.undefined()]), b: v.literal(["x", undefined]), c: v.string().optional().or(v.literal("")) })
    expect(clientFieldsOf("fields_undefined").map((f) => [f.name, f.optional])).toEqual([["a", false], ["b", false], ["c", true]])
    // In a list it is stored as null, which no list of text reads.
    defineModel("fields_holes", { a: v.array(v.union([v.string(), v.undefined()])), b: v.array(v.coerce.string()) })
    expect(clientFieldsOf("fields_holes").map((f) => f.type.kind)).toEqual(["json", "array"])
    let made = 0
    defineModel("fields_made", { a: v.array(v.string().default(() => String(++made))) })
    clientFieldsOf("fields_made", false)
    expect(made).toBe(0) // the server never runs the app's code just to know a type
  })

  it("takes an option's own optional or nullable for the union's", () => {
    defineModel("fields_options", {
      email: v.email().optional().or(v.literal("")),
      list: v.array(v.union([v.string().nullable(), v.literal("z")])),
    })
    const [email, list] = clientFieldsOf("fields_options")
    expect(email).toMatchObject({ type: { kind: "text" }, optional: true, omittable: true, nullable: false })
    expect(list.type.kind).toBe("json")
  })

  it("finds a null behind a literal or a lazy schema, and that an `any` may not be missing", () => {
    defineModel("fields_hidden", { a: v.union([v.string(), v.literal(null)]), b: v.lazy(() => v.string().optional()), c: v.any() })
    expect(clientFieldsOf("fields_hidden").map((f) => [f.type.kind, f.optional, f.nullable, f.omittable])).toEqual([
      ["text", true, true, false], ["json", true, false, true], ["json", true, true, false],
    ])
  })

  it("walks each of many schemas that hold one another once", () => {
    const kinds: any[] = Array.from({ length: 14 }, (_, i) => v.object({ kind: v.literal(`k${i}`), get children() { return v.array(v.union(kinds as any)) } }))
    defineModel("fields_blocks", { doc: v.array(v.union(kinds as any)), first: kinds[0], again: kinds[0] })
    const started = performance.now()
    const [doc, first, again] = clientFieldsOf("fields_blocks")
    expect(performance.now() - started).toBeLessThan(500)
    expect((doc.type as any).of.kind).toBe("json")
    expect(again.type).toEqual(first.type)
  })

  it("types a schema that holds itself up to where it does", () => {
    const Node: any = v.object({ name: v.string(), get next() { return v.union([Node, v.null()]) }, get all() { return v.array(Node) } })
    defineModel("fields_recursive", { root: Node })
    const [root] = clientFieldsOf("fields_recursive")
    expect((root.type as any).fields.map((f: any) => [f.name, f.type.of?.kind ?? f.type.kind])).toEqual([["name", "text"], ["next", "json"], ["all", "json"]])
  })

  it("asks for a field that nonoptional requires again, whatever is within it", () => {
    defineModel("fields_nonoptional", v.object({ a: v.string().optional().nonoptional(), b: v.string().optional().nonoptional().optional(), c: v.string().default("x").nonoptional() }))
    expect(clientFieldsOf("fields_nonoptional").map((f) => [f.name, f.optional, f.omittable])).toEqual([["a", false, false], ["b", true, true], ["c", false, true]])
  })
  it("has a default only where sending it stores what leaving the field out does", () => {
    const usable = (schema: any) => {
      defineModel("fields_defaults", v.object({ a: schema }))
      const [{ default: value, optional }] = clientFieldsOf("fields_defaults")
      return optional ? undefined : value
    }
    // Made by the transform already: sent, it would be transformed again.
    expect(usable(v.int().transform((n) => n * 100).default(500))).toBeUndefined()
    // Nor what no stored row holds: the stream fills it in for a row that lacks the field.
    expect(usable(v.int().prefault(5).transform((n) => n * 100))).toBeUndefined()
    expect(usable(v.string().default("usd").transform((s) => s.toUpperCase()))).toBeUndefined()
    expect(usable(v.string().prefault("x"))).toBe("x")
    // Zod asks its own default nothing.
    expect(usable(v.email().default(""))).toBeUndefined()
    expect(usable(v.array(v.string()).min(1).default([]))).toBeUndefined()
    expect(usable(v.string().trim().default("x"))).toBe("x")
    expect(usable(v.boolean().default(false))).toBe(false)
    expect(usable(v.decimal128().default("0.00"))).toBe("0.00")
    expect(usable(v.array(v.string()).default([]))).toEqual([])
  })
  it("leaves no promise of a schema's own check behind: one that failed would end the process", async () => {
    const dropped: unknown[] = []
    const note = (err: unknown) => dropped.push(err)
    process.on("unhandledRejection", note)
    try {
      const absent = async (value: unknown) => {
        throw new Error(`no such team ${value}`)
      }
      defineModel("fields_waiting", v.object({ team: v.string().refine(absent).default("none"), late: v.lazy(() => v.string().refine(absent)), either: v.lazy(() => v.any().refine(absent)) }))
      expect(clientFieldsOf("fields_waiting")[0]).toMatchObject({ name: "team", optional: true })
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(dropped).toEqual([])
    } finally {
      process.off("unhandledRejection", note)
    }
  })
  it("types a list the same for a client and for the upload, whatever default its elements have", () => {
    const Day = v.object({ at: v.date(), n: v.number().optional() })
    defineModel("fields_lists", v.object({
      weeks: v.array(v.array(Day).default([])),
      prices: v.array(v.decimal128().default("0")),
      dates: v.array(v.date().default(() => new Date())),
      holes: v.array(v.number().optional()),
      nulls: v.array(v.number().nullable().default(1)),
    }))
    const types = clientFieldsOf("fields_lists").map((f) => f.type)
    expect(types.map((type: any) => type.of?.kind ?? type.kind)).toEqual(["array", "decimal", "date", "json", "json"])
    expect(clientFieldsOf("fields_lists", false).map((f) => f.type)).toEqual(types)
  })
  it("keeps to clientFields, and refuses a model it cannot type", () => {
    defineModel("fields_union", v.union([v.object({ a: v.string() }), v.object({ b: v.string() })]) as any)
    expect(() => clientFieldsOf("fields_union")).toThrow(/"fields_union".*v\.object/)
    defineModel("fields_some", { a: v.string(), secret: v.string() }, { clientFields: ["a"] })
    expect(clientFieldsOf("fields_some").map((f) => f.name)).toEqual(["a"])
    defineModel("fields_none")
    expect(() => clientFieldsOf("fields_none")).toThrow(/no schema/)
    defineModel("fields_id", { id: v.string() })
    expect(() => clientFieldsOf("fields_id")).toThrow(/rename the field/)
    // MongoDB's $set would take it for a path.
    defineModel("fields_dotted", { "b.c": v.string() })
    expect(() => clientFieldsOf("fields_dotted")).toThrow(/"b.c".*rename the field/)
    // The server's own too: a transform may set it.
    defineModel("fields_dotted_own", v.object({ t: v.string(), "b.c": v.string().optional() }), { clientFields: ["t"] })
    expect(() => clientFieldsOf("fields_dotted_own")).toThrow(/"b.c".*rename the field/)
    defineModel("fields_deleted", v.object({ title: v.string(), _deleted: v.boolean() }))
    expect(() => clientFieldsOf("fields_deleted")).toThrow(/"_deleted".*rename the field/)
    const thrown = v.string().default(() => { throw new Error("outside a request") })
    // Past Swift's Int and Kotlin's Long.
    defineModel("fields_big", v.object({ big: v.number().multipleOf(1).default(1e19), step: v.number().multipleOf(1).default(5) }))
    expect(clientFieldsOf("fields_big").map((f) => f.default)).toEqual([undefined, 5])
    defineModel("fields_thrown", v.object({ thrown, lines: v.string().default("a\r\nb"), line: v.string().default("a\nb") }))
    expect(clientFieldsOf("fields_thrown").map((f) => [f.name, f.optional, f.default])).toEqual([["thrown", true, undefined], ["lines", true, undefined], ["line", false, "a\nb"]])
    defineModel("fields_template", v.object({ code: v.templateLiteral([v.number()]) }))
    expect(clientFieldsOf("fields_template")).toMatchObject([{ type: { kind: "text" }, optional: false }])
    defineModel("fields_race", v.object({ race: v.array(v.object({ constructor: v.string().optional() })) }))
    expect(() => clientFieldsOf("fields_race")).toThrow(/"fields_race".*"constructor".*rename the field/)
    // SQLite's columns, and PowerSync's names for them.
    for (const [i, names] of [["due", "Due"], ["CreatedAt"], ["due date"], ['a"b'], ["a%"], ["ID"], ["constructor"], ["valueOf"]].entries()) {
      defineModel(`fields_name${i}`, Object.fromEntries(names.map((name) => [name, v.string()])))
      expect(() => clientFieldsOf(`fields_name${i}`), names.join()).toThrow(/rename the field/)
    }
  })
})

describe("fromSqlite", () => {
  it("leaves what does not read as its kind for the schema to refuse", () => {
    expect(fromSqlite({ kind: "boolean" }, 2)).toBe(2)
    // JavaScript makes a date of most of these: another day, or one that hangs on the server's time zone.
    for (const text of ["soon", "Room 5", "10", "03/04/2026", "2026-12-22T10:00:00", "2026-02-30T00:00:00Z"]) expect(fromSqlite({ kind: "date" }, text)).toBe(text)
    for (const text of ["2026-12-22T10:00:00.000Z", "2026-12-22T10:00:00Z", "2026-12-22T10:00Z", "2026-12-22T17:00:00+07:00"]) expect(fromSqlite({ kind: "date" }, text)).toEqual(new Date(Date.UTC(2026, 11, 22, 10)))
    expect(fromSqlite({ kind: "array", of: { kind: "text" } }, "[broken")).toBe("[broken")
  })
  it("parses JSON once: a string inside it stays one", () => {
    expect(fromSqlite({ kind: "array", of: { kind: "json" } }, '["[1]","2"]')).toEqual(["[1]", "2"])
  })
})
