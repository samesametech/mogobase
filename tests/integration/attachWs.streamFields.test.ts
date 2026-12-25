// attachWs `streamFields`: a model's shared live-query stream projected to the document fields
// its watch filters read. marvelous_e_app keeps every table's rows in one collection, each row
// carrying two big maps (`cells`, `sk`); every change shipped them whole to every app server,
// though a subscriber only decides from it whether to re-run.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import http from "http"
import { AddressInfo } from "net"
import { Collection, type ChangeStream } from "mongodb"
import { cleanCollections, connectTestMongo, getTestMongoUri } from "../helpers/mongo"
import { createWsClient } from "../helpers/wsClient"
import DB from "@/db"
import { defineModel } from "@/runtime/models"
import { query, v } from "@/server/handlers"
import { wrapDbWithAutoStamp } from "@/server/autoStamp"
import { attachMogobaseWebSocket } from "@/server/attachWs"

const MODEL = "stream_fields_records"
const FIELDS = ["organizationId", "livemode", "tableId"]

// Every change stream opened on MODEL, with what it was opened with and every event it delivered.
type Watched = { pipeline: any[]; options: any; stream: ChangeStream; events: any[] }
const watched: Watched[] = []
const isProjected = (w: Watched) => w.pipeline.some((stage) => stage.$project)
const projected = () => watched.filter(isProjected)
const unprojected = () => watched.filter((w) => !isProjected(w))

const attached: { stop(): Promise<void> }[] = []
const servers: http.Server[] = []
const ports: Record<"default" | "serverSideWatchFilters", number> = { default: 0, serverSideWatchFilters: 0 }

beforeAll(async () => {
  process.env.MONGO_URI = getTestMongoUri()
  process.env.MONGO_DB = "mogobase_test_integration"
  await DB.connect()
  // A synced model too, as app_records is: its sync streams must never be projected.
  defineModel(MODEL, undefined, { sync: true })

  query("sfRecords", {
    args: v.object({ org: v.string(), table: v.string(), ignore: v.boolean().optional() }),
    handler: async (args, ctx) => {
      ctx.watch(MODEL, { organizationId: args.org, tableId: args.table }, args.ignore ? { ignoreFields: ["sk"] } : undefined)
      return await ctx.db.model(MODEL).find({ organizationId: args.org, tableId: args.table }).sort({ _id: 1 }).toArray()
    },
  })
  // One row: `fullDocument._id`, kept on every projected stream (a nested inclusion drops it unless named).
  query("sfRecord", {
    args: v.object({ id: v.string() }),
    handler: async (args, ctx) => {
      ctx.watch(MODEL, { _id: args.id })
      return await ctx.db.model(MODEL).findOne({ _id: args.id })
    },
  })
  // Filters on `status`, which streamFields does not list.
  query("sfRecordsOpen", {
    args: v.object({ org: v.string() }),
    handler: async (args, ctx) => {
      ctx.watch(MODEL, { organizationId: args.org, status: "open" })
      return await ctx.db.model(MODEL).find({ organizationId: args.org, status: "open" }).toArray()
    },
  })

  const realWatch = Collection.prototype.watch
  vi.spyOn(Collection.prototype, "watch").mockImplementation(function (this: Collection, ...a: any[]) {
    const stream = (realWatch as any).apply(this, a) as ChangeStream
    if (this.collectionName === MODEL) {
      const w: Watched = { pipeline: a[0] ?? [], options: a[1] ?? {}, stream, events: [] }
      stream.on("change", (event) => w.events.push(event))
      watched.push(w)
    }
    return stream
  })

  for (const mode of ["default", "serverSideWatchFilters"] as const) {
    const server = http.createServer()
    attached.push(
      attachMogobaseWebSocket(server, "/ws", {
        refetchDebounceMs: 50,
        serverSideWatchFilters: mode === "serverSideWatchFilters",
        streamFields: { [MODEL]: FIELDS },
        syncPolicy: async () => ({ allow: true, filter: { organizationId: "o1" } }),
      })
    )
    await new Promise<void>((res) => server.listen(0, "127.0.0.1", res))
    ports[mode] = (server.address() as AddressInfo).port
    servers.push(server)
  }
})

afterAll(async () => {
  for (const a of attached) await a.stop()
  for (const server of servers) await new Promise<void>((res) => server.close(() => res()))
  vi.restoreAllMocks()
})

beforeEach(async () => {
  await vi.waitFor(() => expect(watched.filter((w) => !w.stream.closed)).toHaveLength(0), { timeout: 5000 })
  watched.length = 0
  const { db, client } = await connectTestMongo("mogobase_test_integration")
  await cleanCollections(db, [MODEL])
  await client.close()
  await records().insertOne({
    _id: "r1",
    organizationId: "o1",
    tableId: "t1",
    livemode: false,
    status: "open",
    cells: { f1: "x".repeat(1000) },
    sk: { f1: "k1" },
  })
})

afterEach(async () => {
  // Closed here too, so a failed test leaves no socket (and no stream) to the next.
  for (const client of clients.splice(0)) if (client.ws.readyState === client.ws.OPEN) await client.close()
})

const settle = (ms = 400) => new Promise((r) => setTimeout(r, ms))
// What a projected event's document holds: the listed fields and mogobase's own.
const PROJECTED_KEYS = ["_id", "createdAt", "deletedAt", "livemode", "organizationId", "tableId", "updatedAt"]
const keysOf = (doc: any) => Object.keys(doc).sort()
// Through the db proxy, as a handler writes: stamps updatedAt (and soft-deletes on this synced model).
const records = () => wrapDbWithAutoStamp(DB).model(MODEL)
const clients: ReturnType<typeof createWsClient>[] = []
const results = (client: ReturnType<typeof createWsClient>) => client.inbox.filter((m) => m.type === "QueryResult")

async function subscribe(port: number, msg: any) {
  const client = createWsClient(`ws://127.0.0.1:${port}/ws`)
  clients.push(client)
  await client.open()
  client.send(msg)
  await client.waitFor((m) => m.type === "QueryResult" && m.success)
  await settle()
  return client
}

// The answer the write re-ran the query for.
async function rerunAfter(client: ReturnType<typeof createWsClient>, write: () => Promise<unknown>) {
  const before = results(client).length
  await write()
  await vi.waitFor(() => expect(results(client).length).toBeGreaterThan(before), { timeout: 5000 })
  return results(client).at(-1)
}

describe.each(["default", "serverSideWatchFilters"] as const)("attachWs streamFields (%s hub)", (mode) => {
  it("a projected stream re-runs the query on insert, update and delete, and carries no cells", async () => {
    const client = await subscribe(ports[mode], { type: "query", name: "sfRecords", args: { org: "o1", table: "t1" } })
    expect(unprojected()).toHaveLength(0)
    expect(projected()).toHaveLength(1)
    const [stream] = projected()
    expect(stream.options.fullDocument).toBe("updateLookup")

    const big = { f1: "y".repeat(1000) }
    let rerun = await rerunAfter(client, () =>
      records().insertOne({ _id: "r2", organizationId: "o1", tableId: "t1", livemode: true, cells: big, sk: { f1: "k" } })
    )
    expect(rerun.data.map((r: any) => r._id)).toEqual(["r1", "r2"])
    rerun = await rerunAfter(client, () => records().updateOne({ _id: "r2" }, { $set: { "cells.f1": "changed" } }))
    expect(rerun.data[1].cells.f1).toBe("changed") // the handler reads the whole row; only the event is projected
    rerun = await rerunAfter(client, () => DB.model(MODEL).deleteOne({ _id: "r2" })) // a hard delete, past the proxy
    expect(rerun.data.map((r: any) => r._id)).toEqual(["r1"])

    await vi.waitFor(() => expect(stream.events.map((e) => e.operationType)).toEqual(["insert", "update", "delete"]))
    const [insert, update, del] = stream.events
    expect(keysOf(insert.fullDocument)).toEqual(PROJECTED_KEYS) // no cells, no sk
    expect(insert.fullDocument).toMatchObject({ _id: "r2", organizationId: "o1", tableId: "t1", livemode: true, deletedAt: null })
    expect(insert.updateDescription).toBeUndefined()
    expect(keysOf(update.fullDocument)).toEqual(PROJECTED_KEYS)
    expect([...update.updateDescription.updatedFields].sort()).toEqual(["cells.f1", "updatedAt"]) // names, no values
    expect(del.fullDocument).toBeUndefined()
    expect(del.documentKey).toEqual({ _id: "r2" })
    for (const event of stream.events) {
      expect(event._id).toBeDefined() // the resume token
      expect(event.ns).toEqual({ db: "mogobase_test_integration", coll: MODEL })
      expect(event.clusterTime).toBeDefined()
    }
    await client.close()
  })

  it("ignoreFields still skips an update that changed only ignored fields", async () => {
    const client = await subscribe(ports[mode], { type: "query", name: "sfRecords", args: { org: "o1", table: "t1", ignore: true } })
    await records().updateOne({ _id: "r1" }, { $set: { "sk.f1": "k2" } })
    await settle()
    expect(results(client)).toHaveLength(1)
    const rerun = await rerunAfter(client, () => records().updateOne({ _id: "r1" }, { $set: { "cells.f1": "v2" } }))
    expect(rerun.data[0].cells.f1).toBe("v2")
    // The skipped update reached the stream: it was skipped by its field names, as before.
    const changed = projected()[0].events.map((e) => [...e.updateDescription.updatedFields].sort())
    expect(changed).toEqual([
      ["sk.f1", "updatedAt"],
      ["cells.f1", "updatedAt"],
    ])
    await client.close()
  })
})

describe("attachWs streamFields: a single-row watch", () => {
  it("watches { _id } on the projected stream", async () => {
    const client = await subscribe(ports.default, { type: "query", name: "sfRecord", args: { id: "r1" } })
    expect(projected()).toHaveLength(1)
    expect(unprojected()).toHaveLength(0)
    const rerun = await rerunAfter(client, () => records().updateOne({ _id: "r1" }, { $set: { "cells.f1": "one" } }))
    expect(rerun.data.cells.f1).toBe("one")
    expect(projected()[0].events[0].fullDocument._id).toBe("r1")
    await client.close()
  })
})

describe("attachWs streamFields: what is not projected", () => {
  it("a filter on a field not listed watches the unprojected stream, warned once, and still re-runs", async () => {
    const warn = vi.spyOn(console, "warn")
    const client = await subscribe(ports.default, { type: "query", name: "sfRecordsOpen", args: { org: "o1" } })
    expect(warn.mock.calls.filter((c) => String(c[0]).includes("filters on fullDocument.status"))).toHaveLength(1)
    expect(String(warn.mock.calls.find((c) => String(c[0]).includes("fullDocument.status"))![0])).toContain(
      `Add "status" to streamFields.${MODEL}`
    )
    expect(projected()).toHaveLength(0)
    expect(unprojected()).toHaveLength(1)
    expect(unprojected()[0].pipeline).toEqual([])

    // A write the filter matches (not a row leaving it: its looked-up document no longer matches).
    const rerun = await rerunAfter(client, () => records().updateOne({ _id: "r1" }, { $set: { "cells.f1": "v4" } }))
    expect(rerun.data[0].cells.f1).toBe("v4")
    expect(unprojected()[0].events[0].fullDocument.cells.f1).toBe("v4") // whole documents, as before
    await client.close()
    warn.mockRestore()
  })

  it("a sync stream on a projected model gets the unprojected stream, beside the projected live query", async () => {
    const client = await subscribe(ports.default, { type: "query", name: "sfRecords", args: { org: "o1", table: "t1" } })
    client.send({ type: "sync-subscribe", models: [MODEL] })
    await settle()
    expect(projected()).toHaveLength(1)
    expect(unprojected()).toHaveLength(1)

    await records().updateOne({ _id: "r1" }, { $set: { "cells.f1": "v3" } })
    await client.waitFor((m) => m.type === "sync-stream" && m.model === MODEL)
    await vi.waitFor(() => expect(unprojected()[0].events).toHaveLength(1))
    expect(unprojected()[0].events[0].fullDocument.cells.f1).toBe("v3")
    expect(unprojected()[0].events[0].updateDescription.updatedFields["cells.f1"]).toBe("v3")
    await vi.waitFor(() => expect(projected()[0].events).toHaveLength(1))
    expect(keysOf(projected()[0].events[0].fullDocument)).toEqual(PROJECTED_KEYS)
    await client.close()
  })
})
