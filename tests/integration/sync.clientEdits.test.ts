// What a person changes on a device while sync runs reaches the server: edits close together, many of them, and merged ones.
import "fake-indexeddb/auto"
import http from "http"
import type { AddressInfo } from "net"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import type { MongoClient } from "mongodb"
import { WebSocket as ServerSocket } from "ws"
import { cleanCollections, connectTestMongo, getTestMongoUri } from "../helpers/mongo"
import DB from "@/db"
import { defineModel } from "@/runtime/models"
import { attachMogobaseWebSocket } from "@/server/attachWs"
import type { SyncPolicy } from "@/server/sync"

const M = "edits_m"
const DB_NAME = "mogobase_test_integration"
let client: MongoClient
const stored = (id: string) => DB.model(M).findOne({ _id: id as any }) as Promise<any>
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const until = (check: () => Promise<void>, timeout = 5000) => vi.waitFor(check, { timeout, interval: 10 })

beforeAll(async () => {
  process.env.MONGO_URI = getTestMongoUri()
  process.env.MONGO_DB = DB_NAME
  await DB.connect()
  await defineModel(M, undefined, { sync: true })
  client = (await connectTestMongo(DB_NAME)).client
})
afterAll(() => client.close())
beforeEach(() => cleanCollections(client.db(DB_NAME), [M]))

// A pull asked for meanwhile is answered this much later, with what is stored by then.
let holdPulls = 0
// The next push alone waits this long.
let slowPush = 0
// A pull's answer, read already, is sent this much later.
let lateAnswers = 0
let late: string[] = []
let pushAnswers = 0
const pushers = new Set<ServerSocket>()
// The same for a push's answer, its rows stored by then, and for the word of a change, as on a slow line.
let latePushes = 0
beforeEach(() => void ((holdPulls = slowPush = lateAnswers = pushAnswers = latePushes = 0), (late = [])))
const send = ServerSocket.prototype.send
ServerSocket.prototype.send = function (this: ServerSocket, ...args: any) {
  const frame = String(args[0])
  const isPush = frame.includes('"SyncPushResult"')
  if (isPush) pushAnswers++, pushers.add(this)
  const isPull = frame.includes('"SyncPullResult"')
  const wait = isPush || frame.includes('"sync-stream"') ? latePushes : isPull ? lateAnswers : 0
  if (!wait) return send.apply(this, args)
  if (isPull) late.push(frame)
  setTimeout(() => this.readyState === this.OPEN && send.apply(this, args), wait)
} as typeof send
afterAll(() => void (ServerSocket.prototype.send = send))

type Setup = { conflictResolver?: unknown; policy?: SyncPolicy; batchSize?: number; before?: (m: any) => Promise<void> }
async function withDevice(name: "rxdb" | "watermelon", { conflictResolver, batchSize, before, policy = () => ({ allow: true }) }: Setup, run: (m: any) => Promise<void>) {
  const server = http.createServer()
  const wss = attachMogobaseWebSocket(server, "/ws", {
    syncPolicy: async (ctx) => {
      if (ctx.op === "pull") await sleep(holdPulls)
      if (ctx.op === "push" && slowPush) await sleep([slowPush, (slowPush = 0)][0])
      return policy(ctx)
    },
  })
  await new Promise<void>((res) => server.listen(0, "127.0.0.1", res))
  const { default: device }: any = name === "rxdb" ? await import("@/client/db/rxdb") : await import("@/client/db/watermelon")
  await device.connect(`edits_${name}_${Date.now()}`)
  try {
    await device.defineModel(M)
    await before?.(device.model(M))
    await device.startSync({ models: [M], conflictResolver, batchSize, wsUrl: `ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws` })
    await sleep(400)
    await run(device.model(M))
  } finally {
    await device.stopSync?.()
    await (device.disconnect ? device.disconnect() : device.destroy())
    await wss.stop()
    await new Promise<void>((res) => server.close(() => res()))
  }
}

for (const name of ["rxdb", "watermelon"] as const)
  describe(name, () => {
    it.each([0, 15, 40])("keeps an edit made %i ms after another of the same row was sent", (gap) =>
      withDevice(name, {}, async (m) => {
        const ids = Array.from({ length: 6 }, (_, i) => `quick ${name} ${gap} ${i}`)
        for (const id of ids) {
          await m.insertOne({ _id: id, n: 0 })
          await until(async () => expect(await stored(id)).toBeTruthy())
          await sleep(gap)
          await m.updateOne({ _id: id }, { $set: { n: 1 } })
          await sleep(gap)
          await m.updateOne({ _id: id }, { $set: { n: 2 } })
        }
        await until(async () => expect((await Promise.all(ids.map(stored))).map((row) => row.n)).toEqual(ids.map(() => 2)))
        await sleep(300)
        for (const id of ids) expect(await m.findOne({ _id: id })).toMatchObject({ n: 2 })
      }), 20_000)

    it("keeps a deletion right after an edit", () =>
      withDevice(name, {}, async (m) => {
        await m.insertOne({ _id: `gone ${name}`, n: 0 })
        await until(async () => expect(await stored(`gone ${name}`)).toBeTruthy())
        await m.deleteOne({ _id: `gone ${name}` })
        await until(async () => expect((await stored(`gone ${name}`)).deletedAt).toBeTruthy())
      }), 20_000)

    if (name === "rxdb") {
      it("keeps a removal, and a write past the adapter, of a row that has its server's stamp", () =>
        withDevice(name, {}, async (m) => {
          const ids = ["removed", "patched"]
          for (const _id of ids) await m.insertOne({ _id, n: 0 })
          await until(async () => {
            for (const _id of ids) expect((await m.findOne({ _id })).updatedAt).toBe((await stored(_id))?.updatedAt)
          })
          await sleep(300)
          await m.hardDeleteOne({ _id: "removed" })
          await (await m._rx.findOne("patched").exec()).incrementalPatch({ n: 5 })
          await until(async () => {
            expect(await stored("patched")).toMatchObject({ n: 5 })
            expect((await stored("removed")).deletedAt).toBeTruthy()
          })
          await sleep(500)
          expect(await m.findOne({ _id: "removed" })).toBeNull()
          expect(await m.findOne({ _id: "patched" })).toMatchObject({ n: 5 })
        }), 20_000)

      it("keeps an edit that has the very stamp the server gave the row before it", () =>
        withDevice(name, {}, async (m) => {
          for (const _id of ["same", "same, pulled"]) {
            latePushes = _id === "same" ? 300 : 0 // the edit is made before the row comes back, or after
            await m.insertOne({ _id, n: 0 })
            await until(async () => expect(await stored(_id)).toBeTruthy())
            const { updatedAt } = await stored(_id)
            if (!latePushes) await until(async () => expect((await m.findOne({ _id })).updatedAt).toBe(updatedAt))
            await (await m._rx.findOne(_id).exec()).incrementalPatch({ n: 1, updatedAt })
            await until(async () => expect(await stored(_id)).toMatchObject({ n: 1 }))
            await sleep(500)
            expect(await m.findOne({ _id })).toMatchObject({ n: 1 })
          }
        }), 20_000)
    }

    it("still gives way to somebody else's newer edit", () =>
      withDevice(name, {}, async (m) => {
        const id = `theirs ${name}`
        await m.insertOne({ _id: id, n: 0 })
        await until(async () => expect(await stored(id)).toBeTruthy())
        await sleep(300)
        holdPulls = 200
        await DB.model(M).updateOne({ _id: id as any }, { $set: { n: 9, updatedAt: Date.now() + 5000 } })
        await m.updateOne({ _id: id }, { $set: { n: 1 } })
        await until(async () => expect(await m.findOne({ _id: id })).toMatchObject({ n: 9 }), 8000)
        expect(await stored(id)).toMatchObject({ n: 9 })
      }), 20_000)

    it("sends more rows than one push may hold", () =>
      withDevice(name, { batchSize: 1000, before: (m) => m.insertMany(Array.from({ length: 501 }, (_, i) => ({ _id: `many ${name} ${i}`, n: i }))) }, () =>
        until(async () => expect(await DB.model(M).countDocuments({ _id: new RegExp(`^many ${name}`) as any })).toBe(501), 15_000)), 30_000)

    it.each([0, NaN, -1, 0.5])("sends rows with a batchSize of %d, which is none", (batchSize) =>
      withDevice(name, { batchSize }, async (m) => {
        await m.insertOne({ _id: `size ${name} ${batchSize}`, n: 1 })
        await until(async () => expect(await stored(`size ${name} ${batchSize}`)).toBeTruthy(), 3000)
      }), 10_000)

    it("keeps an edit made after rows went out in several pushes, whichever is answered first", () =>
      withDevice(name, { batchSize: 2 }, async (m) => {
        const ids = Array.from({ length: 5 }, (_, i) => `swap ${name} ${i}`)
        slowPush = 150 // the first of them alone
        await m.insertMany(ids.map((_id) => ({ _id, n: 0 })))
        await until(async () => expect(await DB.model(M).countDocuments({ _id: { $in: ids as any } })).toBe(5))
        holdPulls = 300
        for (const _id of ids) await m.updateOne({ _id }, { $set: { n: 1 } })
        await until(async () => expect((await Promise.all(ids.map(stored))).map((row) => row.n)).toEqual(ids.map(() => 1)))
      }), 20_000)

    if (name === "watermelon") {
      it("a row made here before the first pull gives way to the server's of its _id", async () => {
        const _id = "settings" as any
        await DB.model(M).insertOne({ _id, theme: "dark", updatedAt: Date.now() - 1000, createdAt: 1, deletedAt: null })
        await withDevice(name, { before: (m) => m.insertOne({ _id, theme: "light" }) }, async (m) => {
          await until(async () => expect(await m.findOne({ _id })).toMatchObject({ theme: "dark" }))
          await sleep(300)
          expect(await stored(_id)).toMatchObject({ theme: "dark" })
        })
      }, 20_000)

      it("sends the rows of a push that was stored once, though another of the same cycle fails", async () => {
        const seen: string[] = []
        const transform = (doc: any) => (seen.push(doc._id), doc)
        await DB.model(M).createIndex({ only: 1 }, { unique: true, sparse: true })
        try {
          await DB.model(M).insertOne({ _id: "taken" as any, only: 1, updatedAt: 1, createdAt: 1, deletedAt: null })
          const rows = [{ _id: "p1" }, { _id: "p2" }, { _id: "p3", only: 1 }, { _id: "p4" }, { _id: "p5" }]
          await withDevice(name, { batchSize: 2, policy: () => ({ allow: true, transform }), before: (m) => m.insertMany(rows) }, async () => {
            await until(async () => expect(await stored("p5")).toBeTruthy())
            await sleep(500)
            expect(seen.filter((id) => ["p1", "p5"].includes(id)).sort()).toEqual(["p1", "p5"]) // before and after the failing part
          })
        } finally {
          await DB.model(M).dropIndex("only_1")
        }
      }, 20_000)
    }

    describe("with a conflictResolver", () => {
      const merge = vi.fn((_model: string, mine: any, theirs: any) => ({ ...theirs, b: mine.b }))
      beforeEach(() => void merge.mockClear())
      /** The server's row changes in `a` while the device's change in `b` is on its way. */
      const both = async (m: any, id: string) => {
        await DB.model(M).insertOne({ _id: id as any, a: 1, b: 1, updatedAt: Date.now(), createdAt: 1, deletedAt: null })
        await until(async () => expect(await m.findOne({ _id: id })).toBeTruthy())
        await sleep(300)
        holdPulls = 200
        await DB.model(M).updateOne({ _id: id as any }, { $set: { a: 2, updatedAt: Date.now() + 1000 } })
        await m.updateOne({ _id: id }, { $set: { b: 2 } })
      }

      it("stores the merged row on both sides", () =>
        withDevice(name, { conflictResolver: merge }, async (m) => {
          await both(m, `merge ${name}`)
          await until(async () => expect(await stored(`merge ${name}`)).toMatchObject({ a: 2, b: 2 }), 8000)
          await until(async () => expect(await m.findOne({ _id: `merge ${name}` })).toMatchObject({ a: 2, b: 2 }))
        }), 20_000)

      it("is not asked about a row deleted on the server, which stays deleted", () => {
        const mine = vi.fn((_model: string, local: any) => local)
        return withDevice(name, { conflictResolver: mine }, async (m) => {
          const _id = `deleted ${name}` as any
          await DB.model(M).insertOne({ _id, a: 1, updatedAt: Date.now(), createdAt: 1, deletedAt: null })
          await until(async () => expect(await m.findOne({ _id })).toBeTruthy())
          await sleep(300)
          holdPulls = 200
          await DB.model(M).updateOne({ _id }, { $set: { deletedAt: Date.now(), updatedAt: Date.now() + 1000 } })
          await m.updateOne({ _id }, { $set: { a: 2 } })
          await until(async () => expect(await m.findOne({ _id })).toBeNull())
          await sleep(500)
          expect((await stored(_id)).deletedAt).toBeTruthy()
          expect(mine).not.toHaveBeenCalled()
        })
      }, 20_000)

      it("that throws loses no edit: it is asked again", () => {
        const once = vi.fn(merge).mockImplementationOnce(() => { throw new Error("resolver") })
        return withDevice(name, { conflictResolver: once }, async (m) => {
          await both(m, `throws ${name}`)
          // WatermelonDB's next cycle, which RxDB's own retry (5 s) needs not.
          if (name === "watermelon") await until(async () => expect(once).toHaveBeenCalled()).then(() => m.insertOne({ _id: "wake", n: 1 }))
          await until(async () => expect(await stored(`throws ${name}`)).toMatchObject({ a: 2, b: 2 }), 12_000)
        })
      }, 25_000)

      it("that changes the server's row in place and returns it is heard too", () =>
        withDevice(name, { conflictResolver: (_model: string, mine: any, theirs: any) => Object.assign(theirs, { b: mine.b }) }, async (m) => {
          await both(m, `inplace ${name}`)
          await until(async () => expect(await stored(`inplace ${name}`)).toMatchObject({ a: 2, b: 2 }), 8000)
        }), 20_000)

      it("that throws for one row costs no edit of another row of its push, nor is it asked about that one", async () => {
        const asked: string[] = []
        const mine = { _id: { $in: ["other", "thrown"] } }
        const once = vi.fn((_model: string, _mine: any, theirs: any) => (asked.push(theirs._id), theirs)).mockImplementationOnce(() => { throw new Error("resolver") })
        await withDevice(name, { conflictResolver: once }, async (m) => {
          for (const _id of ["other", "thrown"]) await DB.model(M).insertOne({ _id: _id as any, b: 1, updatedAt: Date.now(), createdAt: 1, deletedAt: null })
          await until(async () => expect(await m.find(mine).toArray()).toHaveLength(2))
          await sleep(300)
          holdPulls = 200
          await DB.model(M).updateOne({ _id: "thrown" as any }, { $set: { b: 9, updatedAt: Date.now() + 1000 } })
          await m.updateMany(mine, { $set: { b: 2 } })
          await until(async () => expect(once).toHaveBeenCalled())
          await m.updateOne({ _id: "other" }, { $set: { b: 3 } })
          await until(async () => expect(await stored("other")).toMatchObject({ b: 3 }), 14_000)
          await sleep(1000)
          expect(await stored("other")).toMatchObject({ b: 3 })
          expect(await m.findOne({ _id: "other" })).toMatchObject({ b: 3 })
          expect(asked).not.toContain("other")
        })
      }, 25_000)

      it("is asked about an edit made on an older row that a late pull brought back", async () => {
        const merge = vi.fn((_model: string, mine: any, theirs: any) => ({ ...theirs, b: mine.b }))
        await withDevice(name, { conflictResolver: merge }, async (m) => {
          const _id = `late ${name}`
          await DB.model(M).insertOne({ _id: _id as any, a: 0, b: 0, updatedAt: Date.now(), createdAt: 1, deletedAt: null })
          await until(async () => expect(await m.findOne({ _id })).toBeTruthy())
          await sleep(300)
          lateAnswers = 300
          for (const a of [1, 2]) {
            await m.updateOne({ _id }, { $set: { a } })
            await until(async () => expect(await stored(_id)).toMatchObject({ a }))
            if (a === 1) await until(async () => expect(late.some((frame) => frame.includes('"a":1'))).toBe(true))
          }
          // RxDB takes the late answer for news; WatermelonDB pulls and pushes in turn, so there the row never steps back.
          if (name === "rxdb") await until(async () => expect(await m.findOne({ _id })).toMatchObject({ a: 1 }))
          await m.updateOne({ _id }, { $set: { b: 1 } })
          await until(async () => expect(await stored(_id)).toMatchObject({ a: 2, b: 1 }))
          await sleep(1000)
          expect(await stored(_id)).toMatchObject({ a: 2, b: 1 })
          if (name === "rxdb") expect(merge).toHaveBeenCalled()
        })
      }, 20_000)

      it("sends a merged row with a stamp of its own, later than the server's", () => {
        const seen: any[] = []
        return withDevice(name, { conflictResolver: merge, policy: () => ({ allow: true, transform: (doc) => (seen.push({ ...doc }), doc) }) }, async (m) => {
          await both(m, `stamp ${name}`)
          await until(async () => expect(await stored(`stamp ${name}`)).toMatchObject({ a: 2, b: 2 }), 8000)
          expect(seen.at(-1).updatedAt).toBeGreaterThan(merge.mock.calls.at(-1)![2].updatedAt)
        })
      }, 20_000)

      it("puts back a merge that the policy refuses, and does not ask without end", () =>
        withDevice(name, { conflictResolver: merge, policy: () => ({ allow: true, transform: () => { throw new Error("no") } }) }, async (m) => {
          await both(m, `no ${name}`)
          await until(async () => expect(await m.findOne({ _id: `no ${name}` })).toMatchObject({ a: 2, b: 1 }), 8000)
          await sleep(1000)
          expect(merge.mock.calls.length).toBeLessThan(4)
          expect(await m.findOne({ _id: `no ${name}` })).toMatchObject({ a: 2, b: 1 })
        }), 20_000)
    })
  })

// RxDB sends from the leading tab and from the visible one, out of the one store they share.
describe("rxdb in two tabs", () => {
  it.each([
    ["no conflictResolver", undefined],
    ["one that merges", (_model: string, mine: any, theirs: any) => ({ ...theirs, n: mine.n })],
    ["one that keeps the device's row", (_model: string, mine: any) => mine],
  ])("comes to rest after two quick edits, with %s", async (_with, conflictResolver) => {
    const { addRxPlugin, createRxDatabase, overwritable } = await import("rxdb")
    addRxPlugin((await import("rxdb/plugins/leader-election")).RxDBLeaderElectionPlugin)
    const { getRxStorageDexie } = await import("rxdb/plugins/storage-dexie")
    const { startRxSync } = await import("@/client/db/rxdb/sync")
    const server = http.createServer()
    const wss = attachMogobaseWebSocket(server, "/ws", { syncPolicy: () => ({ allow: true }) })
    await new Promise<void>((res) => server.listen(0, "127.0.0.1", res))
    const page = Object.assign(new EventTarget(), { visibilityState: "visible" })
    vi.stubGlobal("document", page)
    const num = { type: "number" }
    const schema = { version: 0, primaryKey: "_id", type: "object", properties: { _id: { type: "string", maxLength: 50 }, n: num, updatedAt: num, createdAt: num, deletedAt: { type: ["number", "null"] } } }
    const name = `tabs_${Date.now()}`
    const open = async () => {
      const dev = overwritable.isDevMode
      overwritable.isDevMode = () => true // ignoreDuplicate, one store opened twice in one process, is allowed there alone
      const db: any = await createRxDatabase({ name, storage: getRxStorageDexie(), multiInstance: true, ignoreDuplicate: true })
      overwritable.isDevMode = dev
      await db.addCollections({ [M]: { schema } })
      return db
    }
    const leader = await open()
    await leader.waitForLeadership()
    const visible = await open()
    const syncs: any[] = []
    try {
      const gaps = [10, 30, 50, 80, 120]
      await DB.model(M).insertMany(gaps.map((gap) => ({ _id: `tabs ${gap}` as any, n: 0, updatedAt: Date.now(), createdAt: 1, deletedAt: null })))
      const wsUrl = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws`
      for (const db of [leader, visible]) syncs.push(await startRxSync(db, { models: [M], conflictResolver: conflictResolver as any, wsUrl }))
      page.dispatchEvent(new Event("visibilitychange"))
      const row = (gap: number) => visible[M].findOne(`tabs ${gap}`).exec()
      await until(async () => expect(await visible[M].count().exec()).toBe(gaps.length))
      await sleep(500)
      pushAnswers = 0
      pushers.clear()
      latePushes = 200
      for (const gap of gaps)
        for (const n of [1, 2]) {
          await (await row(gap)).incrementalPatch({ n, updatedAt: Date.now() })
          await sleep(gap)
        }
      await sleep(3000)
      expect(pushers.size).toBe(2) // both tabs did send
      const sofar = pushAnswers
      await sleep(1500)
      expect(pushAnswers).toBe(sofar)
      // Read afresh: a tab's own view may lag behind the store.
      const fresh = await open()
      try {
        for (const gap of gaps) {
          const { n } = await stored(`tabs ${gap}`)
          expect((await fresh[M].findOne(`tabs ${gap}`).exec()).n).toBe(n)
          if (conflictResolver) expect(n).toBe(2) // without one, the other tab may lose the second edit: a known limit
        }
      } finally {
        await fresh.close()
      }
    } finally {
      for (const sync of syncs) await sync.cancel()
      await visible.close()
      await leader.close()
      await wss.stop()
      await new Promise<void>((res) => server.close(() => res()))
      vi.unstubAllGlobals() // RxDB takes its listener off the page as it stops
    }
  }, 20_000)
})
