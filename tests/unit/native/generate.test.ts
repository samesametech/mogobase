import fs from "fs"
import os from "os"
import path from "path"
import { Decimal128 } from "mongodb"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { defineModel } from "@/runtime/models"
import { v } from "@/server/handlers"
import { generate } from "@/native/generate"
import { nativeModels } from "@/native/models"
import { MOGOBASE_MEMBERS, nestedName, properties, typeName } from "@/native/naming"

const out = fs.mkdtempSync(path.join(os.tmpdir(), "mogobase-generate-"))
const logged: string[] = []
const run = (target: "swift" | "kotlin" | "streams", file: string, packageName?: string) => {
  generate(target, { out, packageName, logger: (line) => logged.push(line) })
  return fs.readFileSync(path.join(out, file), "utf8")
}

beforeAll(() => {
  defineModel(
    "gen_invoices",
    v.object({
      class: v.string(),
      await: v.string(),
      ratio: v.number().optional(),
      total: v.decimal128(),
      paid: v.boolean().default(false),
      lines: v.array(v.object({ sku: v.string(), taxed: v.boolean(), gift: v.boolean().optional() })),
      flags: v.array(v.boolean()),
      orgId: v.string(),
      secret: v.string().optional(),
    }),
    { sync: true, deviceIndexes: ["paid, createdAt DESC", "class"], clientFields: ["class", "await", "ratio", "total", "paid", "lines", "flags", "orgId"], streamWhere: `orgId IN (SELECT orgId FROM orgMembers WHERE "userId" = auth.user_id() AND role != 'NotGuest'\n  AND deletedAt IS NULL)` }
  )
  defineModel("gen_news", v.object({ text: v.string() }), { sync: true, streamWhere: "everyone" })
  defineModel("gen_private", v.object({ text: v.string() }), { sync: true })
  defineModel(
    "gen_odd",
    v.object({
      values: v.string(),
      due_at: v.string().default(`it's $x \\(1) "q"\n\f\b`),
      dueAt: v.string(),
      madeAt: v.string().default(() => String(performance.now())),
      labels: v.array(v.string()).default([]),
      rate: v.number().default(1),
      today: v.string().default(() => new Date().toISOString().slice(0, 10)),
      year: v.int().default(() => new Date().getFullYear()),
      spelled: v.string().default(() => Date()),
      companion: v.object({ init: v.string(), kept: v.string().nullable().default("kd") }).optional(),
      protocol: v.object({ a: v.string() }).optional(),
      list: v.object({ "zip-code": v.string(), class: v.int().default(2), list: v.object({ on: v.boolean() }), at: v.date() }).optional(),
      loose: v.looseObject({ a: v.string() }),
    }),
    { sync: true, streamWhere: "everyone" }
  )
})
afterAll(() => fs.rmSync(out, { recursive: true }))

describe("streams", () => {
  it("quotes mixed-case names, which PowerSync lowercases, and nothing else", () => {
    expect(run("streams", "sync-config.yaml")).toContain(
      `WHERE ("orgId" IN (SELECT "orgId" FROM "orgMembers" WHERE "userId" = auth.user_id() AND role != 'NotGuest'\n        AND "deletedAt" IS NULL)) AND "deletedAt" IS NULL`
    )
  })
  it("quotes a name all in capitals too, and none of SQL's own words", () => {
    defineModel("gen_caps", v.object({ VIP: v.boolean(), "größeX": v.int() }), { sync: true, streamWhere: "NOT (VIP IS NULL OR VIP IN (1, 2)) AND LENGTH(OWNER) > 0 AND n1 < 1E5 AND n1 != 0xFF AND größeX = CAST('1' AS INTEGER)" })
    expect(run("streams", "sync-config.yaml")).toContain(`WHERE (NOT ("VIP" IS NULL OR "VIP" IN (1, 2)) AND LENGTH("OWNER") > 0 AND n1 < 1E5 AND n1 != 0xFF AND "größeX" = CAST('1' AS INTEGER)) AND`)
  })
  it("says what a client would miss without a word: an unknown client field, a raw default, a type its schema changes", () => {
    const said = (streamWhere: string, clientFields?: string[]) => {
      const shape = {
        title: v.string(),
        archived: v.boolean().default(false),
        made: v.string().default(() => String(Math.random())),
        when: v.date().transform((d) => +d).optional(),
        tags: v.string().transform((s) => s.split(",")),
        upper: v.string().transform((s) => s.toUpperCase()),
        yes: v.stringbool(),
        count: v.string().transform(Number),
        iso: v.date().transform((d) => d.toISOString()),
        day: v.date().transform((d) => d.toISOString().slice(0, 10)),
        parsed: v.string().transform((s) => new Date(s)),
        exact: v.string().transform((s) => Decimal128.fromString(s === "a" ? "0" : s)),
        fixed: v.number().transform((n) => n.toFixed(2)),
        flag: v.boolean().transform((b) => (b ? "1" : "0")),
        cost: v.decimal128().transform((s) => `$${s}`),
        price: v.coerce.number(),
        due: v.coerce.date(),
        on: v.coerce.boolean(),
        _id: v.string().default(() => "x"),
      }
      const all = Object.keys(shape)
      defineModel("gen_said", v.object(shape), { sync: true, streamWhere, clientFields: clientFields ?? all })
      const from = logged.length
      run("streams", "sync-config.yaml")
      return logged.slice(from).filter((line) => line.includes("gen_said"))
    }
    expect(said("everyone", ["title", "place.city", "_id"])).toEqual([expect.stringMatching(/clientFields.*"place\.city"/)])
    expect(said("archived = false", ["title"])).toEqual([expect.stringMatching(/ifnull.*"archived"/)])
    expect(said("archived IS NOT FALSE", ["title"])).toEqual([expect.stringMatching(/ifnull.*"archived"/)])
    expect(said("made = 'x'", ["title"])).toEqual([expect.stringMatching(/"made"/)])
    expect(said("title = 'x' AND IFNULL( archived, 0) = 0", ["title"])).toEqual([])
    for (const asked of ["archived ISNULL OR archived = 0", "archived is not null and archived = 0"]) expect(said(asked, ["title"])).toEqual([])
    expect(said("(archived IS NULL OR archived = 0) AND _id = 'x' AND price > 1 AND due > '' AND \"on\" = 1", ["title"])).toEqual([])
    expect(said("everyone")).toEqual([expect.stringMatching(/"cost": a decimal in/), expect.stringMatching(/"when", "tags", "yes", "day", "cost"$/)])
    defineModel("gen_said", undefined, { sync: false, streamWhere: "" })
  })

  it("says which fields are one name in an app, whose `_` goes by the schema's order", () => {
    defineModel("gen_twins", v.object({ due_at: v.string(), dueAt: v.string(), other: v.string(), gen_spots: v.array(v.object({ a_b: v.int(), aB: v.int(), c: v.int() })), raw: v.object({ x_y: v.int(), xY: v.int(), any: v.any() }) }), { sync: true, streamWhere: "everyone" })
    const from = logged.length
    run("swift", "Models.swift")
    expect(logged.slice(from).filter((line) => line.includes("gen_twins"))).toEqual([expect.stringMatching(/"due_at", "dueAt" are/), expect.stringMatching(/"gen_spots.a_b", "gen_spots.aB" are/)])
    defineModel("gen_twins", undefined, { sync: false, streamWhere: "" })
  })

  it("fills in the default of a field that is optional too, and lets a null be one", () => {
    defineModel("gen_filled", v.object({ done: v.boolean().default(false).optional(), kept: v.boolean().nullable().default(false) }), { sync: true, streamWhere: "everyone" })
    const yaml = run("streams", "sync-config.yaml").split(`"gen_filled":`)[1].split("WHERE")[0]
    expect(yaml).toContain(`ifnull("done", 0) AS "done", "kept"`)
    expect(run("swift", "Models.swift").split("struct GenFilled")[1]).toMatch(/var done: Bool = false\n    var kept: Bool\? = false\n[\s\S]*done = try row.bool\("done"\) \?\? false\n/)
    defineModel("gen_filled", undefined, { sync: false, streamWhere: "" })
  })

  it("asks an app for a required field that has no zero, though an old row may lack it", () => {
    defineModel("gen_required", v.object({ spot: v.object({ city: v.string() }), rec: v.record(v.string(), v.string()), filled: v.record(v.string(), v.string()).default({}), at: v.date(), maybe: v.date().optional() }), { sync: true, streamWhere: "everyone" })
    const swift = run("swift", "Models.swift").split("struct GenRequired")[1].split("\n}")[0]
    expect(swift).toMatch(/var spot: Optional<Spot>\n/) // `Spot?` would be nil unasked
    expect(swift).toMatch(/var rec: Optional<String>\n[\s\S]*var filled: String\? = nil\n[\s\S]*var at: Date\n[\s\S]*var maybe: Date\? = nil\n/)
    const kotlin = run("kotlin", "Models.kt").split("data class GenRequired")[1].split("\n)")[0]
    expect(kotlin).toMatch(/val spot: Spot\?,\n[\s\S]*val rec: String\?,\n[\s\S]*val at: Instant,\n[\s\S]*val maybe: Instant\? = null,\n/)
    defineModel("gen_required", undefined, { sync: false, streamWhere: "" })
  })

  it("says which decimals are stored as text, and takes a cast's type for no field", () => {
    const kept = { a: v.decimal128().nullable(), b: v.array(v.object({ c: v.decimal128().optional() })) }
    defineModel("gen_costs", v.object({ ...kept, price: v.decimal128().or(v.null()), lines: v.array(v.object({ cost: v.preprocess((x) => x, v.decimal128()) })) }), { sync: true, streamWhere: "cast(a as int) = 1" })
    const from = logged.length
    run("swift", "Models.swift")
    expect(logged.slice(from).filter((line) => line.includes("gen_costs"))).toEqual([expect.stringMatching(/"price", "lines.cost".*not as a Decimal128/)])
    defineModel("gen_costs", undefined, { sync: false, streamWhere: "" })
  })

  it("keeps a condition of several lines within its YAML block", () => {
    const query = run("streams", "sync-config.yaml").split(`"gen_invoices":`)[1].split(`"gen_news":`)[0].split("query: |\n")[1].trimEnd()
    for (const line of query.split("\n")) expect(line).toMatch(/^ {6}/)
  })
  it("drops a comment, which would take in what follows it", () => {
    defineModel("gen_comment", v.object({ a: v.string() }), { sync: true, streamWhere: "a = '--x' -- don't\n AND a != 'y' /* it's */ -- end" })
    expect(run("streams", "sync-config.yaml")).toMatch(/WHERE \(a = '--x' +\n +AND a != 'y' +\) AND "deletedAt" IS NULL/)
  })
  it("says which names of a streamWhere are no field: PowerSync reads one as null, and says nothing", () => {
    const said = (streamWhere: string) => {
      const from = logged.length
      defineModel("gen_named", v.object({ userId: v.string(), private: v.boolean(), place: v.object({ city: v.string() }) }), { sync: true, clientFields: ["place"], streamWhere })
      run("streams", "sync-config.yaml")
      return logged.slice(from).filter((line) => line.includes("gen_named")).join()
    }
    expect(said("userid = auth.user_id()")).toMatch(/"userid"/)
    expect(said(`"isPrivate" = 0 AND userId = 'x'`)).toMatch(/"isPrivate"/)
    expect(said("userId = auth.user_id() AND ifnull(private, 0) = 0 and place ->> 'town' is not null AND _id != '' AND createdAt > 1e3 -- owner")).toBe("")
    // Another model's names, which nothing here knows.
    expect(said("userId IN (SELECT member FROM teams)")).toBe("")
    defineModel("gen_named", v.object({ userId: v.string() }), { sync: false, streamWhere: "" })
  })
  it("fills in a default a stored row may lack, so that a device's own filter finds it", () => {
    const yaml = run("streams", "sync-config.yaml")
    for (const column of [`ifnull("paid", 0) AS "paid"`, `ifnull("labels", '[]') AS "labels"`, `ifnull("rate", 1.0) AS "rate"`, `ifnull("due_at", 'it''s`]) expect(yaml).toContain(column)
    expect(yaml).toContain("fixed_booleans_in_json: true")
  })
  it("sends clientFields only, live rows only, and no model without a streamWhere", () => {
    const yaml = run("streams", "sync-config.yaml")
    expect(yaml).toContain(`SELECT _id AS id, "class", "await", "ratio", "total", ifnull("paid", 0) AS "paid", "lines", "flags", "orgId", iif(`)
    expect(yaml).toMatch(/FROM "gen_news"\n\s+WHERE "deletedAt" IS NULL/)
    expect(yaml).not.toMatch(/secret|gen_private/)
    expect(logged.join()).toContain("gen_private: no streamWhere")
    // Retired as the guide says, its streamWhere left where it was.
    defineModel("gen_retired", v.object({ a: v.string() }), { sync: false, streamWhere: "everyone" })
    expect(run("streams", "sync-config.yaml")).toBe(yaml)
    expect(logged.join()).toContain("gen_retired: a streamWhere, but no `sync: true`")
  })
})

describe("swift and kotlin", () => {
  it("types each field and escapes the language's words", () => {
    const swift = run("swift", "Models.swift")
    for (const line of ["struct GenInvoice: MogobaseModel", "var `await`: String", `"ratio": try .number(ratio)`, "var `class`: String", "var total: Decimal", "var paid: Bool = false", "var lines: [Line]", "var taxed: Bool", "var gift: Bool? = nil", "var flags: [Bool]", "var genInvoices: MogobaseTable<GenInvoice>"]) expect(swift).toContain(line)
    const kotlin = run("kotlin", "Models.kt", "a.b")
    for (const line of ["package a.b", `"ratio" to finite(model.ratio)`, "data class GenInvoice(", "val `class`: String", "val total: BigDecimal", "val paid: Boolean = false", "val lines: List<Line>", "val taxed: Boolean = false", "val gift: Boolean? = null", "val flags: List<Boolean>"]) expect(kotlin).toContain(line)
    expect(fs.readFileSync(path.join(out, "Mogobase.kt"), "utf8")).toMatch(/^package a\.b$/m)
    expect(swift + kotlin).not.toContain("secret")
  })
  it("gives no model a type of the client's own files", () => {
    for (const name of ["mogobase", "mogobases", "mogobaseRow"]) expect(typeName(name)).toBe("MogobaseRowRow")
  })
  it("gives each property a name of its own, and a nested one the stored key", () => {
    expect(properties(["due_at", "dueAt", "values", "9lives"], ["values"])).toEqual(["dueAt", "dueAt_", "values_", "n9lives"])
    expect(properties(["giá", "giả", "gia\u0300", "số_lượng"])).toEqual(["giá", "giả", "già", "sốLượng"])
    expect(typeName("observations")).toBe("ObservationRow") // the module that @Observable's code names
    expect(nestedName("IDs", new Set())).toBe("IDRow") // Identifiable's own, within a row's struct
    expect(properties(["self"], MOGOBASE_MEMBERS)).toEqual(["self_"])
    expect([typeName("メモ"), nestedName("名前", new Set())]).toEqual(["メモRow", "名前Row"]) // no letter case tells it from its property
    expect(["calendars", "notifications", "timers", "cards", "tabs"].map(typeName)).toEqual(["CalendarRow", "NotificationRow", "TimerRow", "CardRow", "TabRow"]) // Apple's and Material's
    expect(typeName("đơn_hàng")).toBe("ĐơnHàng")
    expect(properties(["İl"])).toEqual(["il"]) // its small letter is an i and a dot apart, no name in Kotlin
    expect(properties(["dueAt", "DueAt"])).toEqual(["dueAt", "dueAt_"]) // one getter's name on the JVM
    const swift = run("swift", "Models.swift")
    for (const line of ["var values_: String", "var dueAt_: String", `case zipCode = "zip-code"`, "case `class`", "try json.encode(self.zipCode, forKey: .zipCode)", "struct ListRow: Codable", "struct ListRowItem: Codable", "extension GenOdd.ListRow.ListRowItem {", "var at: String? = nil"]) expect(swift).toContain(line)
    const kotlin = run("kotlin", "Models.kt")
    for (const line of [`@SerialName("zip-code") val zipCode: String = ""`, "val `class`: Long = 2L", "data class ListRowItem("]) expect(kotlin).toContain(line)
  })
  it("reads a nested object that lacks a field, rather than lose the list it is in", () => {
    expect(run("swift", "Models.swift")).toContain(`self.taxed = try json.decodeIfPresent(Bool.self, forKey: .taxed) ?? false`)
  })
  it("writes a default as the language spells it, and none that a function makes", () => {
    const swift = run("swift", "Models.swift")
    expect(swift).toContain(String.raw`var dueAt: String = "it's $x \\(1) \"q\"\n\u{c}\u{8}"`)
    const kotlin = run("kotlin", "Models.kt")
    expect(kotlin).toContain(String.raw`val dueAt: String = "it's \$x \\(1) \"q\"\n\u000c\b"`)
    for (const line of ["var madeAt: String? = nil", "var today: String? = nil", "var year: Int? = nil", "var spelled: String? = nil", "var labels: [String] = []", "var loose: Optional<String>\n"]) expect(swift).toContain(line)
    for (const line of ["val madeAt: String? = null", "val labels: List<String> = emptyList()", "val rate: Double = 1.0"]) expect(kotlin).toContain(line)
  })
  it("escapes a word wherever it is used, and takes no name either language keeps for itself", () => {
    const swift = run("swift", "Models.swift")
    for (const line of ["self.`init` = try json.decodeIfPresent(String.self, forKey: .`init`)", `var kept: String? = "kd"`, `self.kept = try !json.contains(.kept) ? "kd" : json.decodeIfPresent`, "struct ProtocolRow"]) expect(swift).toContain(line)
    const kotlin = run("kotlin", "Models.kt")
    for (const line of ["data class CompanionRow(", `val kept: String? = "kd"`]) expect(kotlin).toContain(line)
  })
  it("takes no type name that its own files use", () => {
    run("swift", "Models.swift"), run("kotlin", "Models.kt")
    const own = /^(Gen\w+|Line|ListRow\w*|CompanionRow|ProtocolRow)$/
    for (const file of ["Mogobase.swift", "Hooks.swift", "Models.swift", "Mogobase.kt", "Hooks.kt", "Models.kt"]) {
      const code = fs.readFileSync(path.join(out, file), "utf8").replace(/^import .*|\/\*[\s\S]*?\*\/|\/\/.*|"(?:\\.|[^"\\\n])*"/gm, "")
      const names = new Set([...code.matchAll(/(?<![\w.])[A-Z]\w*/g)].map(([name]) => name))
      expect([file, [...names].filter((name) => !own.test(name) && typeName(name) === name)]).toEqual([file, []])
    }
  })
  it("declares the device's indexes, and refuses one on a field no device has", () => {
    expect(run("swift", "Models.swift")).toContain(`Index(name: "paid__createdAt_desc", columns: [IndexedColumn.ascending("paid"), IndexedColumn.descending("createdAt")]),`)
    expect(run("kotlin", "Models.kt")).toContain(`Index("paid__createdAt_desc", listOf(IndexedColumn.ascending("paid"), IndexedColumn.descending("createdAt"))),`)
    defineModel("gen_bad", v.object({ text: v.string(), secret: v.string() }), { sync: true, clientFields: ["text"], streamWhere: "everyone", deviceIndexes: ["text, secret"] })
    expect(() => run("swift", "Models.swift")).toThrow(/gen_bad.*deviceIndexes "text, secret"/)
    defineModel("gen_bad", v.object({ text: v.string(), secret: v.string() }), { sync: true, clientFields: ["text"], streamWhere: "everyone", deviceIndexes: [] })
  })
  it("makes a new row's id one its schema takes, and leaves it to the app where it can make none", () => {
    defineModel("gen_uuids", v.object({ _id: v.uuid(), t: v.string() }), { sync: true, streamWhere: "everyone" })
    defineModel("gen_slugs", v.object({ _id: v.string().regex(/^s_/), t: v.string() }), { sync: true, streamWhere: "everyone" })
    const type = (code: string, name: string) => code.slice(code.search(new RegExp(`(struct|data class) ${name}\\b`))).slice(0, 200)
    const [swift, kotlin] = [run("swift", "Models.swift"), run("kotlin", "Models.kt")]
    expect(type(swift, "GenInvoice")).toContain("var id: String = MogobaseID.new()")
    expect(type(swift, "GenUuid")).toContain("var id: String = MogobaseID.uuid()")
    expect(type(swift, "GenSlug")).toMatch(/var id: String$/m)
    expect(type(kotlin, "GenUuid")).toContain("override val id: String = MogobaseId.uuid(),")
    expect(type(kotlin, "GenSlug")).toContain("override val id: String,")
  })
  it("does not bring back the hooks an app deleted", () => {
    const own = fs.mkdtempSync(path.join(out, "views-"))
    const files = () => (generate("kotlin", { out: own, logger: () => {} }), fs.readdirSync(own).sort())
    expect(files()).toEqual(["Hooks.kt", "Models.kt", "Mogobase.kt"])
    fs.rmSync(path.join(own, "Hooks.kt"))
    expect(files()).toEqual(["Models.kt", "Mogobase.kt"])
  })
  it("writes the hooks beside the models, in the app's package", () => {
    expect(run("swift", "Hooks.swift")).toContain("struct UseQuery")
    expect(run("kotlin", "Hooks.kt", "a.b")).toMatch(/^package a\.b$/m)
    for (const file of ["Mogobase.kt", "Hooks.kt", "Models.kt"]) expect(run("kotlin", file, "in.company.app")).toMatch(/^package `in`\.company\.app$/m)
  })
  it("names a type no word of the language's own", () => {
    expect(["todos", "categories", "boxes", "addresses", "status", "tasks", "order_items"].map(typeName)).toEqual(["Todo", "Category", "Box", "Address", "Status", "TaskRow", "OrderItem"])
    expect(["movies", "cookies", "series", "statuses", "bonuses", "houses", "home_movies", "news", "caches"].map(typeName)).toEqual(["Movie", "Cookie", "Series", "Status", "Bonus", "House", "HomeMovie", "News", "Cache"])
  })
  it("writes no default that a function makes, by whatever clock, or of few values", () => {
    const day = v.string().default(() => new Intl.DateTimeFormat("en-CA").format())
    const parts = v.string().default(() => Intl.DateTimeFormat("en").formatToParts().map((p) => p.value).join(""))
    defineModel("gen_made", v.object({ day, parts, coin: v.boolean().default(() => Math.random() < 0.5), kept: v.string().default("yes") }), { sync: true, streamWhere: "everyone" })
    const swift = run("swift", "Models.swift")
    for (const field of ["day: String?", "parts: String?", "coin: Bool?"]) expect(swift).toContain(`var ${field}`)
    expect(swift).toContain('var kept: String = "yes"')
    expect(new Intl.DateTimeFormat("en-CA").format()).toBe(new Intl.DateTimeFormat("en-CA").format(new Date()))
    defineModel("gen_made", v.object({ day }), { sync: false, streamWhere: "" })
  })
  it("refuses a model whose _id is no text: a device's ids are, and no write would find its row", () => {
    defineModel("gen_numbered", v.object({ _id: v.int(), t: v.string() }), { sync: true, streamWhere: "everyone" })
    expect(() => run("swift", "Models.swift")).toThrow(/"gen_numbered".*_id/)
    const own = v.custom<`s_${string}`>((x) => typeof x === "string" && x.startsWith("s_"))
    for (const _id of [v.templateLiteral(["n-", v.int()]), own, v.string().startsWith("s_").and(v.string().max(9))]) {
      defineModel("gen_numbered", v.object({ _id, t: v.string() }), { sync: true, streamWhere: "everyone" })
      expect(run("swift", "Models.swift")).toContain("struct GenNumbered")
    }
    defineModel("gen_numbered", v.object({ t: v.string() }), { sync: false, streamWhere: "" })
  })
  it("writes a dictionary for a model that shows its apps no field", () => {
    defineModel("gen_bare", v.object({ secret: v.string() }), { sync: true, streamWhere: "everyone", clientFields: [] })
    expect(run("swift", "Models.swift")).toMatch(/func values\(\) throws -> \[String: SQLValue\] \{\s*\[:\]\s*\}/)
    defineModel("gen_bare", v.object({ secret: v.string() }), { sync: false, streamWhere: "" })
  })
  it("gives each index a name of its own, and an index asked for twice once", () => {
    defineModel("gen_indexed", v.object({ größe: v.string(), grüße: v.string() }), { sync: true, streamWhere: "Everyone", deviceIndexes: ["größe", "größe ASC", "grüße"] })
    const names = [...run("swift", "Models.swift").matchAll(/Index\(name: "(gr\w+)"/g)].map(([, name]) => name)
    expect(names).toEqual(["gr__e", "gr__e_"])
    expect(run("streams", "sync-config.yaml")).not.toMatch(/everyone/i)
    defineModel("gen_indexed", v.object({ größe: v.string(), grüße: v.string() }), { sync: true, streamWhere: "größe = True OR grüße = false", deviceIndexes: [] })
    expect(run("streams", "sync-config.yaml")).toContain('"größe" = True OR "grüße" = false')
    defineModel("gen_indexed", v.object({ größe: v.string() }), { sync: false, streamWhere: "" })
  })
  it("gives a model no accessor that Mogobase's own members have", () => {
    const own = fs.readFileSync("src/native/templates/Mogobase.swift", "utf8").split("final class Mogobase:")[1].split("\n}\n")[0]
    const members = [...own.matchAll(/^    (?:private )?(?:let|var|func) (\w+)/gm)].map(([, name]) => name)
    const kotlin = fs.readFileSync("src/native/templates/Mogobase.kt", "utf8").split("\nclass Mogobase(")[1].split("\n}\n")[0]
    members.push(...[...kotlin.matchAll(/^    (?:private )?(?:suspend )?(?:val|var|fun) (?:<.*?> )?(?:\w+\.)?(\w+)/gm)].map(([, name]) => name))
    for (const name of ["db", "hex", "table", "answer"]) expect(members).toContain(name)
    expect(members.filter((name) => !MOGOBASE_MEMBERS.includes(name))).toEqual([])
  })
  it("tells classes apart by more than their case: on macOS and Windows they are one file", () => {
    const used = new Set<string>()
    expect([nestedName("backup", used), nestedName("back_up", used)]).toEqual(["Backup", "BackUpItem"])
    defineModel("gen_playlist", v.object({ a: v.string() }), { sync: true, streamWhere: "everyone" })
    defineModel("gen_playLists", v.object({ a: v.string() }), { sync: true, streamWhere: "everyone" })
    expect(() => nativeModels()).toThrow(/"gen_playLists" and "gen_playlist" are one GenPlaylist/i)
    defineModel("gen_playLists", v.object({ a: v.string() }), { sync: false, streamWhere: "" })
  })
  it("quotes a name that is not plain small letters, whole", () => {
    defineModel("gen_dollar", v.object({ aB$c: v.int(), a$b: v.int(), "tên": v.int(), "ชื่อ": v.int(), n_1: v.string().default("\x7f") }), { sync: true, streamWhere: "aB$c = 1 AND a$b = 2 and tên = 3 AND ชื่อ = 4 AND n_1 = 'ê'" })
    expect(run("streams", "sync-config.yaml")).toContain(`WHERE ("aB$c" = 1 AND "a$b" = 2 and "tên" = 3 AND "ชื่อ" = 4 AND n_1 = 'ê') AND`)
    expect(run("swift", "Models.swift")).toContain(String.raw`var n1: String = "\u{007f}"`)
  })
  it("names no two indexes alike but for their case: they are one to SQLite", () => {
    defineModel("gen_cased", v.object({ "a-b": v.int(), A_b: v.int() }), { sync: true, streamWhere: "everyone", deviceIndexes: ["a-b", "A_b"] })
    expect(nativeModels().find((m) => m.table === "gen_cased")!.indexes.map((i) => i.name)).toEqual(["a_b", "A_b_"])
  })
  it("refuses a Kotlin class of more fields than the JVM loads, a nested one too, and no Swift one", () => {
    const shape = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`m${i}`, v.number()]))
    const wide = (schema: any) => defineModel("gen_wide", schema, { sync: true, streamWhere: "everyone" })
    wide(v.object(shape(123))) // both limits as a JVM has them
    expect(run("kotlin", "Models.kt")).toContain("data class GenWide(")
    wide(v.object({ all: v.object(shape(124)) }))
    expect(run("kotlin", "Models.kt")).toContain("data class All(")
    // The last: 128 fields, a count that takes one slot more to read from JSON.
    const text = Object.fromEntries([..."abcdefg"].map((name) => [name, v.string()]))
    for (const schema of [v.object(shape(124)), v.object({ all: v.object(shape(125)) }), v.object({ all: v.object({ ...shape(121), ...text }) })]) {
      wide(schema)
      expect(() => run("kotlin", "Models.kt")).toThrow(/(GenWide|All).*255/)
      expect(run("swift", "Models.swift")).toContain("struct GenWide")
    }
    defineModel("gen_wide", v.object({ t: v.string() }), { sync: false, streamWhere: "" })
  })
  it("refuses two models whose names differ in case alone: they are one table to SQLite", () => {
    for (const name of ["gen_userStats", "gen_userstats"]) defineModel(name, v.object({ t: v.string() }), { sync: true, streamWhere: "everyone" })
    expect(() => run("swift", "Models.swift")).toThrow(/"gen_userStats" and "gen_userstats".*rename one/)
    for (const name of ["gen_userStats", "gen_userstats"]) defineModel(name, v.object({ t: v.string() }), { sync: false, streamWhere: "" })
  })
  it("refuses a model whose name PowerSync does not take", () => {
    defineModel("gen_audit.logs", v.object({ t: v.string() }), { sync: true, streamWhere: "everyone" })
    expect(() => run("swift", "Models.swift")).toThrow(/"gen_audit.logs".*rename/)
    defineModel("gen_audit.logs", v.object({ t: v.string() }), { sync: false, streamWhere: "" })
  })
  it("refuses a package name that is not one", () => {
    expect(() => run("kotlin", "Models.kt", "a; import evil")).toThrow(/package name/)
  })
})
