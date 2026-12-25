// Watches the shared stream cannot narrow take a change stream, and so a pooled connection, each: how many is bounded.
import http from "http"
import type { AddressInfo } from "net"
import type { MongoClient } from "mongodb"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { changeStreamsOn, connectTestMongo, getTestMongoUri } from "../helpers/mongo"
import { createWsClient } from "../helpers/wsClient"
import DB from "@/db"
import { defineModel } from "@/runtime/models"
import { attachMogobaseWebSocket } from "@/server/attachWs"
import { query, v } from "@/server/handlers"
import { subscribeSyncStream, syncHub } from "@/server/sync"

const MODEL = "own_streams_rows"
const SYNCED = "own_streams_synced"
let server: http.Server
let wss: ReturnType<typeof attachMogobaseWebSocket>
let client: MongoClient
let tab: ReturnType<typeof createWsClient>

beforeAll(async () => {
  process.env.MONGO_URI = getTestMongoUri()
  process.env.MONGO_DB = "mogobase_test_integration"
  vi.spyOn(console, "warn").mockImplementation(() => {})
  await DB.connect()
  defineModel(MODEL)
  defineModel(SYNCED, undefined, { sync: true })
  await DB.model(MODEL).deleteMany({})
  query("ownStreams.tagged", {
    args: v.object({ tag: v.string() }),
    handler: async ({ tag }, ctx) => {
      ctx.watch(MODEL, { tags: { $elemMatch: { $eq: tag } } })
      return (await ctx.db.model(MODEL).find({ tags: tag }).toArray()).map((r: any) => r._id)
    },
  })
  client = (await connectTestMongo()).client
  server = http.createServer()
  wss = attachMogobaseWebSocket(server, "/ws", { refetchDebounceMs: 10, maxOwnStreams: 2 })
  await new Promise<void>((res) => server.listen(0, "127.0.0.1", res))
  tab = createWsClient(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws`)
  await tab.open()
})

afterAll(async () => {
  tab.close()
  await wss.stop()
  server.close()
  await client.close()
  vi.restoreAllMocks()
})

const ask = async (tag: string) => {
  tab.send({ type: "query", name: "ownStreams.tagged", sid: tag, args: { tag } })
  await tab.waitFor((m: any) => m.sid === tag && m.success)
}

describe("maxOwnStreams", () => {
  it("past it, a watch joins the collection's shared stream and still updates; a place freed is taken again", async () => {
    for (const tag of ["a", "b"]) await ask(tag)
    expect(await changeStreamsOn(client, MODEL)).toBe(2)
    for (const tag of ["c", "d", "e"]) await ask(tag)
    expect(await changeStreamsOn(client, MODEL)).toBe(3) // the shared one, for all three
    for (const tag of ["a", "e"]) {
      await DB.model(MODEL).insertOne({ _id: `row-${tag}` as any, tags: [tag] })
      await tab.waitFor((m: any) => m.sid === tag && m.data?.includes(`row-${tag}`))
    }
    for (const sid of ["a", "c", "d", "e"]) tab.send({ type: "unsubscribe", sid })
    await vi.waitFor(async () => expect(await changeStreamsOn(client, MODEL)).toBe(1), { timeout: 5_000 }) // four closes, under a loaded suite
    await ask("f")
    expect(await changeStreamsOn(client, MODEL)).toBe(2)
    await DB.model(MODEL).insertOne({ _id: "row-f" as any, tags: ["f"] })
    await tab.waitFor((m: any) => m.sid === "f" && m.data?.includes("row-f"))
  })

  it("sync streams count too, and past it hear of every write", async () => {
    const events: string[] = []
    const narrow = { match: { "fullDocument.tags": { $elemMatch: { $eq: "x" } } } }
    const open = (name: string) => subscribeSyncStream(syncHub(), "mogobase_test_integration", SYNCED, () => events.push(name), narrow)
    const stop = await open("past") // b and f hold the two places
    await DB.model(SYNCED).insertOne({ _id: "1" as any, tags: ["y"] })
    await vi.waitFor(() => expect(events).toEqual(["past"]))
    await stop()
    tab.send({ type: "unsubscribe", sid: "b" })
    await vi.waitFor(async () => expect(await changeStreamsOn(client, MODEL)).toBe(1))
    await new Promise((res) => setTimeout(res, 50)) // and its close has been answered
    const stops = [await open("own")]
    events.length = 0
    await DB.model(SYNCED).insertMany([{ _id: "2" as any, tags: ["y"] }, { _id: "3" as any, tags: ["x"] }])
    await vi.waitFor(() => expect(events).toEqual(["own"])) // narrowed: one of the two
    for (const s of stops) await s()
  })
})
