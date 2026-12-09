// What a client is told of an error: a handler's own words, and nothing of where the database is.
import { afterEach, describe, expect, it, vi } from "vitest"
import { MongoBulkWriteError, MongoClient, MongoParseError, MongoServerError, MongoServerSelectionError } from "mongodb"
import DB from "@/db"
import { publicError } from "@/server"
import { defaultFormatError as errorText } from "@/server/requestDb"

const unreachable = () => new MongoServerSelectionError("connect ECONNREFUSED 10.2.3.4:27017", { servers: new Map() } as any)

afterEach(() => {
  vi.restoreAllMocks()
  DB.setRequestResolver(null)
})

describe("an error a client is told of", () => {
  it("a handler's error as it is", () => {
    expect(errorText(new Error("Forbidden"))).toBe("Forbidden")
    expect(errorText("plain")).toBe("plain")
    expect(errorText(Object.assign(new Error("E11000 duplicate key"), { code: 11000 }))).toMatch(/E11000/)
    // Another library's error with a number MongoDB uses for a lost host (gRPC's "permission denied" is 7).
    expect(errorText(Object.assign(new Error("No such card"), { code: 7 }))).toBe("No such card")
  })

  it.each(["MongoPoolClearedError", "PoolClearedOnNetworkError"])("a %s names a host too", (name) => {
    const err = Object.defineProperty(new Error("Connection pool for db-0.internal:27017 was cleared"), "name", { value: name })
    expect(errorText(err)).toMatch(/unavailable/)
  })

  it("a lost connection that a bulk write met", () => {
    const lost = new MongoServerSelectionError("connect ECONNREFUSED db-0.internal:27017", {} as any)
    expect(errorText(new MongoBulkWriteError(lost as any, {} as any))).toMatch(/unavailable/)
    expect(errorText(new MongoBulkWriteError({ message: "E11000 duplicate key", code: 11000, writeErrors: [] } as any, {} as any))).toMatch(/E11000/)
  })

  it("a server's own, by its code", () => {
    expect(errorText(new MongoServerError({ code: 10107, message: "not primary: db-0.internal" }))).toMatch(/unavailable/)
  })

  it("the cluster's without its hosts, on the WebSocket too, and when a DB resolver met it", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    DB.setRequestResolver(() => {
      throw unreachable()
    })
    const met = await (DB as any)._resolveActive({}).catch((e: unknown) => e)
    for (const text of [errorText(unreachable()), `${publicError(unreachable())}`, errorText(met)]) {
      expect(text).toMatch(/database/i)
      expect(text).not.toMatch(/10\.2|27017|ECONN/)
    }
  })
})

describe("a connection that cannot be opened", () => {
  it.each(["connect", "useRawDatabase"])("%s: neither the error nor the log has the URI's password", async (how) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {})
    const uri = "mongodb://app:s3cret@"
    // Faked: driver 6 quotes the whole URI in this error, driver 7 does not, and an app may run either.
    vi.spyOn(MongoClient, "connect").mockRejectedValue(new MongoParseError(`Protocol and host list are required in "${uri}"`))
    const before = process.env.MONGO_URI
    process.env.MONGO_URI = uri
    if (how !== "connect") DB.registerDatabase("errorText_raw", { uri, dbName: "x" })
    const err = await (how === "connect" ? DB.connect() : DB.useRawDatabase("errorText_raw")).catch((e: any) => e)
    process.env.MONGO_URI = before
    expect(err.message).toMatch(/cannot connect/)
    expect([err.message, err.stack, err.cause, log.mock.calls].map((x) => JSON.stringify(x) ?? "").join()).not.toMatch(/s3cret/)
    expect(log).toHaveBeenCalled()
  })

  it("nor what a password's own @ makes look like a host", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {})
    vi.spyOn(MongoClient, "connect").mockRejectedValue(new MongoServerSelectionError("getaddrinfo ENOTFOUND s3cret", {} as any))
    DB.registerDatabase("errorText_at", { uri: "mongodb://app:pass@s3cret@db.invalid/x", dbName: "x" })
    await expect(DB.useRawDatabase("errorText_at")).rejects.toThrow(/cannot connect/)
    expect(log.mock.calls.join()).toMatch(/MongoServerSelectionError/)
    expect(log.mock.calls.join()).not.toMatch(/s3cret/)
  })

  it("the error and the log still say what kind it was", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {})
    const refused = new MongoServerError({ code: 18, codeName: "AuthenticationFailed", message: "bad auth for app:s3cret" })
    vi.spyOn(MongoClient, "connect").mockRejectedValue(refused)
    DB.registerDatabase("errorText_auth", { uri: "mongodb://elsewhere.invalid", dbName: "x" })
    const err = await DB.useRawDatabase("errorText_auth").catch((e: any) => e)
    expect(err).toMatchObject({ name: "MongoServerError", code: 18, codeName: "AuthenticationFailed" })
    expect(log.mock.calls.join()).toMatch(/MongoServerError.*AuthenticationFailed/)
    expect(`${err.stack}${log.mock.calls.join()}`).not.toMatch(/s3cret/)
  })
})
