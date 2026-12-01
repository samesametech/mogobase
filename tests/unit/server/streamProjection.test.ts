// attachWs `streamFields`: a per-model projection of the shared live-query streams. The stage
// itself, which filters may use it (and which go to the unprojected stream), and the hub's
// projected slots in both modes — with fake streams; tests/integration/attachWs.streamFields
// runs it against MongoDB.
import { EventEmitter } from "events"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  KEPT_DOCUMENT_FIELDS,
  KEPT_EVENT_FIELDS,
  droppedPath,
  invalidStreamField,
  normalizeFieldList,
  normalizeStreamFields,
  projectedFields,
  projectionKeeps,
  streamProjection,
} from "@/server/streamProjection"
import { createStreamHub, type HubStreamSpec } from "@/server/streamHub"
import { bareFilterToChangeEventMatch, changedPaths } from "@/server/watchInput"

afterEach(() => {
  vi.restoreAllMocks()
})

const FIELDS = ["livemode", "organizationId", "tableId"]
// What ctx.watch("app_records", { organizationId, tableId }) gives the hub.
const appFilter = bareFilterToChangeEventMatch({ organizationId: "o1", tableId: "t1" })

describe("streamProjection: the $project stage", () => {
  const stage = streamProjection(FIELDS)

  it("is one $project, a stage a change stream accepts", () => {
    const allowed = ["$match", "$project", "$addFields", "$set", "$unset", "$replaceRoot", "$replaceWith", "$redact"]
    expect(Object.keys(stage)).toEqual(["$project"])
    expect(allowed).toContain(Object.keys(stage)[0])
  })

  it("keeps the resume token (_id) unchanged, the routing fields and the listed document fields", () => {
    const project = stage.$project
    expect(project._id).toBe(1) // an inclusion, never an expression: an altered _id kills the stream
    for (const field of KEPT_EVENT_FIELDS) expect(project[field]).toBe(1)
    expect(project["fullDocument.organizationId"]).toBe(1)
    expect(project["fullDocument.tableId"]).toBe(1)
    expect(project["fullDocument.livemode"]).toBe(1)
    expect(project.fullDocument).toBeUndefined()
    expect(project["fullDocument.cells"]).toBeUndefined()
  })

  it("always keeps mogobase's own document fields — a nested inclusion drops fullDocument._id unless named", () => {
    expect(KEPT_DOCUMENT_FIELDS).toEqual(["_id", "createdAt", "updatedAt", "deletedAt"])
    for (const field of KEPT_DOCUMENT_FIELDS) expect(streamProjection([]).$project[`fullDocument.${field}`]).toBe(1)
    // Listed again, or under one of them: no duplicate, no path collision.
    const project = streamProjection(["_id.part", "updatedAt", "tableId"]).$project
    expect(Object.keys(project).filter((k) => k.startsWith("fullDocument."))).toEqual([
      "fullDocument._id",
      "fullDocument.createdAt",
      "fullDocument.deletedAt",
      "fullDocument.tableId",
      "fullDocument.updatedAt",
    ])
  })

  it("keeps the names of an update's changed fields, not their values, and adds nothing to other events", () => {
    const [isObject, description, otherwise] = stage.$project.updateDescription.$cond
    expect(isObject).toEqual({ $eq: [{ $type: "$updateDescription" }, "object"] })
    expect(otherwise).toBe("$$REMOVE") // inserts, replaces, deletes: no updateDescription
    // The names as a list: no $arrayToObject, which may refuse a dotted name before MongoDB 5.0.
    expect(description.updatedFields).toEqual({
      $map: { input: { $objectToArray: "$updateDescription.updatedFields" }, as: "f", in: "$$f.k" },
    })
    expect(JSON.stringify(stage)).not.toContain("$arrayToObject")
    expect(description.removedFields).toBe("$updateDescription.removedFields")
    expect(description.truncatedArrays).toBe("$updateDescription.truncatedArrays")
  })

  it("an update description shaped as the projection leaves it gives changedPaths the same names", () => {
    const description = { removedFields: ["sk.f1"], truncatedArrays: [{ field: "arr", newSize: 1 }] }
    const projected = { operationType: "update", updateDescription: { updatedFields: ["cells.f1", "updatedAt"], ...description } }
    const whole = { operationType: "update", updateDescription: { updatedFields: { "cells.f1": "x", updatedAt: 5 }, ...description } }
    expect(changedPaths(projected)).toEqual(["cells.f1", "updatedAt", "sk.f1", "arr"])
    expect(changedPaths(whole)).toEqual(changedPaths(projected))
  })
})

describe("field lists", () => {
  it("refuses what a projection cannot name", () => {
    expect(invalidStreamField("organizationId")).toBeUndefined()
    expect(invalidStreamField("meta.org")).toBeUndefined()
    for (const bad of ["", "a..b", ".a", "$x", "a.$b", "items.0", "a\0b", 5, null, undefined]) {
      expect(invalidStreamField(bad), String(bad)).toBeDefined()
    }
  })

  it("sorts, dedupes and drops a field under another listed one (a $project path collision)", () => {
    expect(normalizeFieldList(["tableId", "organizationId", "tableId", "meta.a", "meta", "metadata"])).toEqual({
      fields: ["meta", "metadata", "organizationId", "tableId"],
      refused: [],
    })
    const { fields, refused } = normalizeFieldList(["ok", "$bad", 7])
    expect(fields).toEqual(["ok"])
    expect(refused).toHaveLength(2)
  })

  it("normalizeStreamFields warns about what it cannot use and keeps the rest", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    expect(normalizeStreamFields(undefined).size).toBe(0)
    expect(normalizeStreamFields(["app_records"]).size).toBe(0)
    expect(normalizeStreamFields(new Map([["app_records", ["tableId"]]])).size).toBe(0) // warned, not silently empty
    const parsed = normalizeStreamFields({
      app_records: ["tableId", "organizationId", "$x"],
      other: "tableId",
      broken: ["items.0"],
      ids_only: [],
    })
    expect([...parsed]).toEqual([
      ["app_records", ["organizationId", "tableId"]],
      ["ids_only", []], // an empty list given as such: _id and the stamps only
    ])
    expect(warn.mock.calls.map((c) => c[0])).toEqual([
      expect.stringContaining("streamFields must be a plain object"),
      expect.stringContaining("streamFields must be a plain object"),
      expect.stringContaining('streamFields.app_records: "$x"'),
      expect.stringContaining("streamFields.other must be an array"),
      expect.stringContaining('streamFields.broken: "items.0"'),
      expect.stringContaining("streamFields.broken names no usable field; ignored"),
    ])
  })
})

describe("droppedPath: which filters a projected stream can serve", () => {
  it("a bare filter on listed fields (with its delete branch) reads only what it keeps", () => {
    expect(droppedPath(appFilter, FIELDS)).toBeUndefined()
    expect(droppedPath(undefined, FIELDS)).toBeUndefined() // ctx.watch(model): no filter
    // A single-row watch, and the engine stamps, even with nothing listed.
    expect(droppedPath(bareFilterToChangeEventMatch({ _id: "r1" }), [])).toBeUndefined()
    expect(droppedPath({ "fullDocument.deletedAt": null, "fullDocument.updatedAt": { $gt: 5 } }, [])).toBeUndefined()
    expect(droppedPath({ operationType: { $in: ["insert", "delete"] }, "documentKey._id": "a", "ns.coll": "x" }, [])).toBeUndefined()
  })

  it("names the first path it drops, inside $and/$or/$nor/$not too", () => {
    const withStatus = bareFilterToChangeEventMatch({ organizationId: "o1", status: "open" })
    expect(droppedPath(withStatus, FIELDS)).toBe("fullDocument.status")
    expect(droppedPath({ $and: [{ "fullDocument.tableId": "t" }, { $nor: [{ "fullDocument.cells.f1": 1 }] }] }, FIELDS)).toBe(
      "fullDocument.cells.f1"
    )
    expect(droppedPath({ $not: { "fullDocument.sk": { $exists: true } } }, FIELDS)).toBe("fullDocument.sk")
  })

  it("drops the whole document, a path above a listed field, the update's values and every other event field", () => {
    expect(projectionKeeps("fullDocument.organizationId", FIELDS)).toBe(true)
    expect(projectionKeeps("fullDocument.organizationId.deep", FIELDS)).toBe(true)
    expect(projectionKeeps("fullDocument.organizationIdX", FIELDS)).toBe(false)
    expect(projectionKeeps("fullDocument", FIELDS)).toBe(false)
    expect(projectionKeeps("fullDocument.meta", ["meta.a"])).toBe(false)
    expect(projectionKeeps("updateDescription.updatedFields.status", FIELDS)).toBe(false)
    expect(projectionKeeps("updateDescription", FIELDS)).toBe(false)
    expect(projectionKeeps("wallTime", FIELDS)).toBe(false)
    expect(projectionKeeps("fullDocumentBeforeChange.organizationId", FIELDS)).toBe(false)
  })

  it("counts an operator it does not know, or a malformed logical one, as reading what it likes", () => {
    expect(droppedPath({ $expr: { $eq: ["$fullDocument.tableId", "t"] } }, FIELDS)).toBe("$expr")
    expect(droppedPath({ $or: { "fullDocument.tableId": "t" } }, FIELDS)).toBe("$or")
  })
})

describe("projectedFields: the routing rule attachWs applies", () => {
  const streamFields = new Map([["app_records", FIELDS]])

  it("projects a listed model's watch whose filter reads only kept paths", () => {
    expect(projectedFields(streamFields, "db", "app_records", appFilter)).toEqual(FIELDS)
    expect(projectedFields(streamFields, "db", "app_records", undefined)).toEqual(FIELDS)
  })

  it("leaves a model not listed alone", () => {
    expect(projectedFields(streamFields, "db", "orders", appFilter)).toBeUndefined()
  })

  it("sends a watch reading an unlisted field to the unprojected stream, warning once per model and path", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const filter = bareFilterToChangeEventMatch({ organizationId: "o1", "items.0.sku": "x" })
    expect(projectedFields(streamFields, "db_a", "app_records", filter)).toBeUndefined()
    expect(projectedFields(streamFields, "db_b", "app_records", filter)).toBeUndefined()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][0]).toContain("filters on fullDocument.items.0.sku")
    expect(warn.mock.calls[0][0]).toContain('Add "items" to streamFields.app_records') // never a numeric segment
    projectedFields(streamFields, "db_a", "app_records", { "updateDescription.updatedFields.status": { $exists: true } })
    expect(warn).toHaveBeenCalledTimes(2)
    expect(warn.mock.calls[1][0]).toContain("A projected stream never carries it")
  })
})

// ——— the hub's projected slots, with fake streams that record what they were opened with.

class Stream extends EventEmitter {
  closed = false
  resumeToken: unknown = undefined
  constructor(public model: string, public spec?: HubStreamSpec) {
    super()
  }
  async close() {
    this.closed = true
  }
}

function setup(serverSideFilters = false) {
  const opened: Stream[] = []
  const hub = createStreamHub({
    serverSideFilters,
    reopenDelayMs: 0,
    reconnectDelayMs: 0,
    openStream: async (_db, model, spec) => {
      const s = new Stream(model, spec)
      opened.push(s)
      return s
    },
  })
  const settle = () => new Promise((r) => setTimeout(r, 10))
  return { hub, opened, settle }
}

// `updatedFields` as a projected stream sends it: the list of names.
const event = (operationType: string, fullDocument?: any, updatedFields?: string[]) => ({
  operationType,
  documentKey: { _id: "r1" },
  ...(fullDocument ? { fullDocument } : {}),
  ...(updatedFields ? { updateDescription: { updatedFields, removedFields: [], truncatedArrays: [] } } : {}),
})

describe("streamHub: projected slots, default mode", () => {
  it("opens a projected slot with the projection (document looked up); an unprojected one exactly as before", async () => {
    const { hub, opened } = setup()
    await hub.subscribe("db", "app_records", appFilter, vi.fn(), { fields: FIELDS })
    await hub.subscribe("db", "app_records", appFilter, vi.fn())
    expect(opened).toHaveLength(2)
    expect(opened[0].spec).toEqual({ pipeline: [streamProjection(FIELDS)], fullDocument: true })
    expect(opened[1].spec).toBeUndefined() // openStream(dbName, model): unfiltered, updateLookup
    await hub.shutdown()
  })

  it("one slot per field set, however it is listed; another set is another slot", async () => {
    const { hub, opened } = setup()
    await hub.subscribe("db", "app_records", undefined, vi.fn(), { fields: ["tableId", "organizationId"] })
    await hub.subscribe("db", "app_records", undefined, vi.fn(), { fields: ["organizationId", "tableId", "tableId"] })
    expect(opened).toHaveLength(1)
    await hub.subscribe("db", "app_records", undefined, vi.fn(), { fields: ["tableId"] })
    expect(opened).toHaveLength(2)
    expect(hub.size()).toBe(2)
    await hub.shutdown()
  })

  it("an empty list keeps mogobase's own fields: a single-row watch is served projected", async () => {
    const { hub, opened } = setup()
    const cb = vi.fn()
    await hub.subscribe("db", "app_records", bareFilterToChangeEventMatch({ _id: "r1" }), cb, { fields: [] })
    expect(opened[0].spec).toEqual({ pipeline: [streamProjection([])], fullDocument: true })
    opened[0].emit("change", event("update", { _id: "r1", updatedAt: 2 }, ["cells.f1"]))
    expect(cb).toHaveBeenCalledTimes(1)
    await hub.shutdown()
  })

  it("each slot's events reach its own subscribers only", async () => {
    const { hub, opened } = setup()
    const projected = vi.fn()
    const full = vi.fn()
    await hub.subscribe("db", "app_records", appFilter, projected, { fields: FIELDS })
    await hub.subscribe("db", "app_records", appFilter, full)
    opened[0].emit("change", event("insert", { organizationId: "o1", tableId: "t1" }))
    expect(projected).toHaveBeenCalledWith({ organizationId: "o1", tableId: "t1" }, "insert")
    expect(full).not.toHaveBeenCalled()
    opened[1].emit("change", event("delete"))
    expect(full).toHaveBeenCalledWith(null, "delete")
    expect(projected).toHaveBeenCalledTimes(1)
    await hub.shutdown()
  })

  it("matches and honours ignoreFields on projected events (update names as { name: true })", async () => {
    const { hub, opened } = setup()
    const cb = vi.fn()
    await hub.subscribe("db", "app_records", appFilter, cb, { fields: FIELDS, ignoreFields: ["sk", "updatedAt"] })
    const doc = { organizationId: "o1", tableId: "t1" }
    opened[0].emit("change", event("update", doc, ["sk.f1", "updatedAt"]))
    expect(cb).not.toHaveBeenCalled()
    opened[0].emit("change", event("update", doc, ["cells.f1", "updatedAt"]))
    expect(cb).toHaveBeenCalledTimes(1)
    opened[0].emit("change", event("update", { organizationId: "o2", tableId: "t1" }, ["cells.f1"]))
    expect(cb).toHaveBeenCalledTimes(1) // another org
    await hub.shutdown()
  })

  it("refuses a subscriber whose filter reads what the projection drops, or an unusable field", async () => {
    const { hub, opened } = setup()
    const filter = bareFilterToChangeEventMatch({ organizationId: "o1", status: "open" })
    await expect(hub.subscribe("db", "app_records", filter, vi.fn(), { fields: FIELDS })).rejects.toThrow(
      /filter on fullDocument\.status cannot use app_records's stream projected/
    )
    await expect(hub.subscribe("db", "app_records", undefined, vi.fn(), { fields: ["$bad"] })).rejects.toThrow(/cannot project/)
    expect(opened).toHaveLength(0)
    expect(hub.size()).toBe(0)
  })

  // A deployment whose streams fail: `failure(n)` says how the n-th projected open fails (an
  // error, after a first resume token when `started`), or undefined for one that runs (it gets
  // its first resume token). Unprojected streams run, unless `plainFailure` says how they fail.
  // "hang": a stream that neither starts nor fails.
  function failing(
    failure: (n: number) => { error: Error; started?: boolean } | "hang" | undefined,
    plainFailure?: () => Error | "hang",
    probeStartTimeoutMs?: number
  ) {
    const opened: Stream[] = []
    let projectedOpens = 0
    const hub = createStreamHub({
      reconnectDelayMs: 0,
      probeStartTimeoutMs,
      openStream: async (_db, model, spec) => {
        const s = new Stream(model, spec)
        opened.push(s)
        const projected = spec?.pipeline.some((stage) => stage.$project)
        const plain = plainFailure?.()
        const fails = projected ? failure(++projectedOpens) : plain === "hang" ? "hang" : plain ? { error: plain } : undefined
        if (fails === "hang") return s
        setTimeout(() => {
          if (!fails || fails.started) s.emit("resumeTokenChanged")
          if (fails) s.emit("error", fails.error)
        }, 0)
        return s
      },
    })
    const projectedStreams = () => opened.filter((s) => s.spec?.pipeline.some((stage) => stage.$project))
    const plainStreams = () => opened.filter((s) => !s.spec)
    const openPlain = () => plainStreams().filter((s) => !s.closed)
    return { hub, opened, projectedStreams, plainStreams, openPlain }
  }
  const refusal = () => Object.assign(new Error("$project is not allowed"), { name: "MongoServerError", code: 40324 })
  const noPrimary = () => Object.assign(new Error("no primary"), { name: "MongoServerSelectionError" })
  const killed = () => Object.assign(new Error("cursor killed"), { name: "MongoServerError", code: 237 })
  const authFailed = () => Object.assign(new Error("auth failed"), { name: "MongoServerError", code: 18 })
  const refusedWarning = (warn: ReturnType<typeof vi.spyOn>) =>
    warn.mock.calls.filter((c) => String(c[0]).includes("MongoDB refuses the projected stream"))

  it("refused before it starts, three times, and the probe agrees: the subscribers move to the unprojected stream", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const { hub, projectedStreams, openPlain } = failing(() => ({ error: refusal() }))
    const cb = vi.fn()
    const unsubscribe = await hub.subscribe("db", "refused_model", appFilter, cb, { fields: FIELDS })
    await vi.waitFor(() => expect(refusedWarning(warn)).toHaveLength(1))
    expect(String(refusedWarning(warn)[0][0])).toContain("db.refused_model")
    await vi.waitFor(() => expect(cb).toHaveBeenCalledWith(null, "resync"))
    expect(hub.size()).toBe(1) // the projected slot is gone
    expect(openPlain()).toHaveLength(1) // the probe's streams are closed
    openPlain()[0].emit("change", event("insert", { organizationId: "o1", tableId: "t1", cells: {} }))
    expect(cb).toHaveBeenCalledWith(expect.objectContaining({ cells: {} }), "insert")
    // A later subscribe with those fields joins the same unprojected stream.
    const projectedSoFar = projectedStreams().length
    await hub.subscribe("db", "refused_model", undefined, vi.fn(), { fields: [...FIELDS].reverse() })
    expect(openPlain()).toHaveLength(1)
    expect(projectedStreams()).toHaveLength(projectedSoFar)
    // The moved subscriber leaves from where it is now.
    await unsubscribe()
    expect(openPlain()[0].closed).toBe(false)
    await hub.shutdown()
  })

  it("moved subscribers join an unprojected stream already open — no second one of whole documents", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {})
    const { hub, openPlain } = failing(() => ({ error: refusal() }))
    const syncLike = vi.fn()
    await hub.subscribe("db", "shared_model", { "fullDocument.organizationId": "o1" }, syncLike)
    const moved = vi.fn()
    const unsubscribe = await hub.subscribe("db", "shared_model", appFilter, moved, { fields: FIELDS })
    await vi.waitFor(() => expect(moved).toHaveBeenCalledWith(null, "resync"))
    expect(openPlain()).toHaveLength(1)
    expect(syncLike).not.toHaveBeenCalledWith(null, "resync") // the subscriber already there re-reads nothing
    await unsubscribe()
    expect(openPlain()[0].closed).toBe(false) // still the other subscriber's
    await hub.shutdown()
  })

  it("the cluster's failures neither count nor reset: refusals after an election still move it", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const { hub, openPlain } = failing((n) => ({ error: n <= 3 ? noPrimary() : refusal() }))
    await hub.subscribe("db", "election_model", undefined, vi.fn(), { fields: FIELDS })
    await vi.waitFor(() => expect(refusedWarning(warn)).toHaveLength(1))
    await vi.waitFor(() => expect(openPlain()).toHaveLength(1))
    await hub.shutdown()
  })

  it("not when the stream without the projection fails too (authentication, a $match MongoDB refuses, …)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const { hub, projectedStreams, plainStreams } = failing(() => ({ error: authFailed() }), authFailed)
    await hub.subscribe("db", "auth_model", undefined, vi.fn(), { fields: FIELDS })
    await vi.waitFor(() => expect(plainStreams().length).toBeGreaterThanOrEqual(1)) // the probe ran
    await vi.waitFor(() => expect(projectedStreams().length).toBeGreaterThanOrEqual(8))
    expect(refusedWarning(warn)).toHaveLength(0)
    await hub.shutdown()
    // Every probe closes both its streams (one may have been running at shutdown).
    await vi.waitFor(() => expect(plainStreams().every((s) => s.closed)).toBe(true))
  })

  it("not when the stream with the projection starts in the probe (the failures were passing)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const { hub, plainStreams, projectedStreams } = failing((n) => (n <= 3 ? { error: refusal() } : undefined))
    await hub.subscribe("db", "passing_model", undefined, vi.fn(), { fields: FIELDS })
    await vi.waitFor(() => expect(plainStreams()).toHaveLength(1)) // the probe's
    await new Promise((r) => setTimeout(r, 20))
    expect(refusedWarning(warn)).toHaveLength(0)
    expect(projectedStreams().filter((s) => !s.closed)).toHaveLength(1) // the slot's own, running
    await hub.shutdown()
  })

  it("not when the stream with the projection is only slow to start in the probe (a timeout decides nothing)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const { hub, plainStreams } = failing((n) => (n <= 3 ? { error: refusal() } : "hang"), undefined, 30)
    await hub.subscribe("db", "slow_model", undefined, vi.fn(), { fields: FIELDS })
    await vi.waitFor(() => expect(plainStreams()).toHaveLength(1)) // the probe's, which started
    await new Promise((r) => setTimeout(r, 100)) // past the probe's 30 ms: the projected one timed out
    expect(refusedWarning(warn)).toHaveLength(0)
    expect(hub.size()).toBe(1)
    await hub.shutdown()
  })

  it("not when the probe's projected stream fails for another reason (a full pool, a lost connection)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const poolTimeout = () => Object.assign(new Error("timed out waiting for a connection"), { name: "MongoWaitQueueTimeoutError" })
    const { hub, plainStreams } = failing((n) => ({ error: n <= 3 ? refusal() : poolTimeout() }))
    await hub.subscribe("db", "pool_model", undefined, vi.fn(), { fields: FIELDS })
    await vi.waitFor(() => expect(plainStreams()).toHaveLength(1)) // the probe's, which started
    await new Promise((r) => setTimeout(r, 50))
    expect(refusedWarning(warn)).toHaveLength(0)
    await hub.shutdown()
  })

  it("a probe whose open hangs ends at its timeout, so a later probe can still decide", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    let projectedOpens = 0
    const hub = createStreamHub({
      reconnectDelayMs: 0,
      probeStartTimeoutMs: 30,
      openStream: async (_db, model, spec) => {
        const s = new Stream(model, spec)
        if (spec?.pipeline.some((stage) => stage.$project)) {
          // The 4th projected open is the first probe's (started before the slot's next reconnect): it never answers.
          if (++projectedOpens === 4) return new Promise<Stream>(() => {})
          setTimeout(() => s.emit("error", refusal()), 0)
        } else setTimeout(() => s.emit("resumeTokenChanged"), 0)
        return s
      },
    })
    await hub.subscribe("db", "hung_model", undefined, vi.fn(), { fields: FIELDS })
    await vi.waitFor(() => expect(refusedWarning(warn)).toHaveLength(1)) // by a second probe
    await hub.shutdown()
  })

  it("a shutdown ends a probe still waiting: its streams close, and it decides nothing", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const { hub, opened, plainStreams } = failing((n) => (n <= 3 ? { error: refusal() } : "hang"), () => "hang")
    await hub.subscribe("db", "stopping_model", undefined, vi.fn(), { fields: FIELDS })
    await vi.waitFor(() => expect(plainStreams()).toHaveLength(1)) // the probe is waiting (10 s timeout)
    await hub.shutdown()
    await vi.waitFor(() => expect(opened.every((s) => s.closed)).toBe(true))
    expect(refusedWarning(warn)).toHaveLength(0)
  })

  it("a subscriber moved as its open fails is served by the unprojected stream, not refused", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    let failOpenInC: ((err: Error) => void) | undefined
    const opened: Stream[] = []
    const hub = createStreamHub({
      reconnectDelayMs: 0,
      openStream: async (db, model, spec) => {
        if (spec?.pipeline.some((stage) => stage.$project)) {
          if (db === "tenant_c") await new Promise((_, reject) => (failOpenInC = reject)) // pending until failed
          throw refusal()
        }
        const s = new Stream(model, spec)
        opened.push(s)
        setTimeout(() => s.emit("resumeTokenChanged"), 0)
        return s
      },
    })
    const cb = vi.fn()
    const subscribing = hub.subscribe("tenant_c", "orders", undefined, cb, { fields: FIELDS }) // its open hangs
    for (let i = 0; i < 3; i++) {
      await expect(hub.subscribe("tenant_a", "orders", undefined, vi.fn(), { fields: FIELDS })).rejects.toThrow()
    }
    await vi.waitFor(() => expect(refusedWarning(warn)).toHaveLength(1)) // tenant_c's slot moved: no stream running
    failOpenInC!(noPrimary())
    const unsubscribe = await subscribing // served, not thrown
    await vi.waitFor(() => expect(cb).toHaveBeenCalledWith(null, "resync"))
    const inC = opened.filter((s) => !s.closed && !s.spec)
    expect(inC).toHaveLength(1)
    await unsubscribe()
    expect(inC[0].closed).toBe(true)
    await hub.shutdown()
  })

  it("a probe takes an openStream that throws at once as a failed open (no unhandled rejection)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const hub = createStreamHub({
      reconnectDelayMs: 0,
      openStream: ((_db: string, model: string, spec?: HubStreamSpec) => {
        if (spec?.pipeline.some((stage) => stage.$project)) throw refusal() // synchronously
        const s = new Stream(model, spec)
        setTimeout(() => s.emit("resumeTokenChanged"), 0)
        return Promise.resolve(s)
      }) as any,
    })
    for (let i = 0; i < 3; i++) {
      await expect(hub.subscribe("db", "sync_throw_model", undefined, vi.fn(), { fields: FIELDS })).rejects.toThrow()
    }
    await vi.waitFor(() => expect(refusedWarning(warn)).toHaveLength(1))
    await hub.shutdown()
  })

  it("a subscriber moved as its open fails still fails when the unprojected stream's open fails too", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    let failOpenInC: ((err: Error) => void) | undefined
    let failTargetOpen: ((err: Error) => void) | undefined
    let plainOpens = 0
    const hub = createStreamHub({
      reconnectDelayMs: 0,
      openStream: async (db, model, spec) => {
        if (spec?.pipeline.some((stage) => stage.$project)) {
          if (db === "tenant_c") await new Promise((_, reject) => (failOpenInC = reject))
          throw refusal()
        }
        // The probe's (first) runs; the next — the unprojected slot the subscriber moves to — waits to be failed.
        if (++plainOpens > 1) await new Promise((_, reject) => (failTargetOpen = reject))
        const s = new Stream(model, spec)
        setTimeout(() => s.emit("resumeTokenChanged"), 0)
        return s
      },
    })
    const subscribing = hub.subscribe("tenant_c", "orders", undefined, vi.fn(), { fields: FIELDS })
    subscribing.catch(() => {})
    for (let i = 0; i < 3; i++) {
      await expect(hub.subscribe("tenant_a", "orders", undefined, vi.fn(), { fields: FIELDS })).rejects.toThrow()
    }
    await vi.waitFor(() => expect(refusedWarning(warn)).toHaveLength(1))
    await vi.waitFor(() => expect(failTargetOpen).toBeDefined())
    failOpenInC!(noPrimary())
    await new Promise((r) => setTimeout(r, 10)) // the subscribe now waits on the unprojected slot's open
    failTargetOpen!(Object.assign(new Error("connection reset"), { name: "MongoNetworkError" }))
    await expect(subscribing).rejects.toThrow("connection reset") // not resolved as if a stream watched
    await hub.shutdown()
  })

  it("keeps the projection through the cluster's failures and through failures of a stream that ran", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {})
    for (const failure of [() => ({ error: noPrimary() }), () => ({ error: refusal(), started: true }), () => ({ error: killed() })]) {
      const { hub, opened, plainStreams } = failing(failure)
      await hub.subscribe("db", "flaky_model", undefined, vi.fn(), { fields: FIELDS })
      await vi.waitFor(() => expect(opened.length).toBeGreaterThanOrEqual(6))
      await hub.shutdown()
      expect(plainStreams()).toHaveLength(0) // never even probed
    }
  })

  it("one failed open counts once, however many subscribers wait on it", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {})
    let opens = 0
    const hub = createStreamHub({
      reconnectDelayMs: 0,
      openStream: async (_db, model, spec) => {
        opens++
        if (opens === 1) throw refusal()
        return new Stream(model, spec)
      },
    })
    const subscribing = [1, 2, 3].map(() => hub.subscribe("db", "busy_model", undefined, vi.fn(), { fields: FIELDS }))
    for (const s of subscribing) await expect(s).rejects.toThrow()
    await new Promise((r) => setTimeout(r, 20))
    expect(opens).toBe(1) // counted three times, it would have run the probe: two more opens
    await hub.shutdown()
  })

  it("a refusal holds for the model in every database; a refusing open() counts across retries", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const opened: Stream[] = []
    const hub = createStreamHub({
      reconnectDelayMs: 0,
      openStream: async (_db, model, spec) => {
        if (spec?.pipeline.some((stage) => stage.$project)) throw refusal() // refused as it is opened
        const s = new Stream(model, spec)
        opened.push(s)
        setTimeout(() => s.emit("resumeTokenChanged"), 0)
        return s
      },
    })
    // As the live-query engine retries a watch whose subscribe threw: a fresh slot each time.
    for (let i = 0; i < 3; i++) {
      await expect(hub.subscribe(`tenant_${i}`, "orders", undefined, vi.fn(), { fields: FIELDS })).rejects.toThrow()
    }
    await vi.waitFor(() => expect(refusedWarning(warn)).toHaveLength(1))
    expect(hub.size()).toBe(0)
    await hub.subscribe("tenant_0", "orders", undefined, vi.fn(), { fields: FIELDS })
    await hub.subscribe("tenant_9", "orders", undefined, vi.fn(), { fields: FIELDS })
    const open = opened.filter((s) => !s.closed) // not the probe's
    expect(open.map((s) => s.spec)).toEqual([undefined, undefined]) // unprojected, in every database
    expect(refusedWarning(warn)).toHaveLength(1)
    await hub.shutdown()
  })

  it("after a refusal, a new watch joins a projected stream that runs in its database instead of opening another", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const opened: (Stream & { db?: string })[] = []
    const hub = createStreamHub({
      reconnectDelayMs: 0,
      openStream: async (db, model, spec) => {
        const s = Object.assign(new Stream(model, spec), { db })
        opened.push(s)
        const refuse = db === "tenant_a" && spec?.pipeline.some((stage) => stage.$project)
        setTimeout(() => (refuse ? s.emit("error", refusal()) : s.emit("resumeTokenChanged")), 0)
        return s
      },
    })
    await hub.subscribe("tenant_b", "orders", undefined, vi.fn(), { fields: FIELDS })
    await hub.subscribe("tenant_a", "orders", undefined, vi.fn(), { fields: FIELDS })
    await vi.waitFor(() => expect(refusedWarning(warn)).toHaveLength(1))
    const inB = () => opened.filter((s) => s.db === "tenant_b")
    expect(inB()).toHaveLength(1)
    await hub.subscribe("tenant_b", "orders", undefined, vi.fn(), { fields: FIELDS })
    expect(inB()).toHaveLength(1) // joined tenant_b's projected stream: still one stream there
    await hub.shutdown()
  })

  it("a refusal followed by a stream that runs starts the count again", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {})
    // Refused, refused, runs a while then dies, refused, refused, runs: never three in a row.
    const { hub, projectedStreams, plainStreams } = failing((n) =>
      n === 3 ? { error: noPrimary(), started: true } : n <= 5 ? { error: refusal() } : undefined
    )
    await hub.subscribe("db", "recovering_model", undefined, vi.fn(), { fields: FIELDS })
    await vi.waitFor(() => expect(projectedStreams()).toHaveLength(6))
    await new Promise((r) => setTimeout(r, 20))
    expect(plainStreams()).toHaveLength(0) // never probed
    await hub.shutdown()
  })

  it("a projected slot reconnects with its projection", async () => {
    const { hub, opened, settle } = setup()
    const cb = vi.fn()
    await hub.subscribe("db", "app_records", undefined, cb, { fields: FIELDS })
    opened[0].emit("error", new Error("boom"))
    await vi.waitFor(() => expect(opened).toHaveLength(2))
    await settle()
    expect(opened[1].spec).toEqual({ pipeline: [streamProjection(FIELDS)], fullDocument: true })
    expect(cb).toHaveBeenCalledWith(null, "resync")
    await hub.shutdown()
  })
})

describe("streamHub: projected slots, server-filter mode", () => {
  it("projects after the subscribers' $match, and reopens with both", async () => {
    const { hub, opened, settle } = setup(true)
    const orgA = { "fullDocument.organizationId": "a" }
    const orgB = { "fullDocument.organizationId": "b" }
    await hub.subscribe("db", "app_records", orgA, vi.fn(), { fields: FIELDS })
    expect(opened[0].spec).toMatchObject({ pipeline: [{ $match: orgA }, streamProjection(FIELDS)], fullDocument: true })
    await hub.subscribe("db", "app_records", orgB, vi.fn(), { fields: FIELDS })
    await settle()
    expect(opened.at(-1)!.spec!.pipeline).toEqual([{ $match: { $or: [orgA, orgB] } }, streamProjection(FIELDS)])
    await hub.shutdown()
  })

  it("an unfiltered projected slot is the projection alone; the unprojected slot is as before", async () => {
    const { hub, opened } = setup(true)
    await hub.subscribe("db", "app_records", undefined, vi.fn(), { fields: FIELDS })
    await hub.subscribe("db", "app_records", { "fullDocument.organizationId": "a" }, vi.fn())
    expect(opened[0].spec).toMatchObject({ pipeline: [streamProjection(FIELDS)], fullDocument: false })
    expect(opened[1].spec!.pipeline).toEqual([{ $match: { "fullDocument.organizationId": "a" } }])
    await hub.shutdown()
  })
})
