// The standalone server (`mogobase dev`, and the package's own `npm start`) listens on this machine only, unless
// MOGOBASE_HOST names another address: on every interface, any device on the network reached its handlers.
import fs from "fs"
import os from "os"
import path from "path"
import type { AddressInfo } from "net"
import { afterEach, describe, expect, it, vi } from "vitest"

const started: { close(cb?: () => void): unknown; address(): AddressInfo | string | null }[] = []

vi.mock("@hono/node-server", async (importOriginal) => {
  const real: any = await importOriginal()
  return {
    ...real,
    // The real server, on a free port.
    serve: (options: any, ...rest: any[]) => {
      const server = real.serve({ ...options, port: 0 }, ...rest)
      started.push(server)
      return server
    },
  }
})

const signals = () => ({ SIGINT: process.listeners("SIGINT"), SIGTERM: process.listeners("SIGTERM") })
let before = signals()

afterEach(async () => {
  for (const server of started.splice(0)) await new Promise<void>((res) => server.close(() => res()))
  for (const [name, kept] of Object.entries(before)) for (const l of process.listeners(name as any)) if (!kept.includes(l)) process.off(name as any, l)
  delete process.env.MOGOBASE_HOST
  vi.restoreAllMocks()
  vi.resetModules()
})

const listening = async (entry: () => Promise<unknown>) => {
  before = signals()
  vi.spyOn(console, "log").mockImplementation(() => {})
  await entry()
  await new Promise<void>((res) => setTimeout(res, 50))
  return (started.at(-1)!.address() as AddressInfo).address
}

// `mogobase dev` reads handler files from the folder it is started in.
const devEntry = (files: Record<string, string> = {}) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mogobase-devhost-"))
  fs.mkdirSync(path.join(dir, "mogobase"))
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, "mogobase", name), text)
  vi.spyOn(process, "cwd").mockReturnValue(dir)
  return import("@/dev/start").finally(() => fs.rmSync(dir, { recursive: true, force: true }))
}

it("`.env.local` wins over `.env`, as in Next.js, and the environment over both; the server.ts template reads them so too", async () => {
  process.env.LOAD_ENV_SET = "environment"
  try {
    const env = (from: string) => `LOAD_ENV_BOTH=${from}\nLOAD_ENV_SET=${from}\n`
    await listening(() => devEntry({ "../.env": `${env("env")}LOAD_ENV_ONE=env\n`, "../.env.local": env("local") }))
    expect([process.env.LOAD_ENV_BOTH, process.env.LOAD_ENV_ONE, process.env.LOAD_ENV_SET]).toEqual(["local", "env", "environment"])
  } finally {
    for (const name of ["LOAD_ENV_BOTH", "LOAD_ENV_ONE", "LOAD_ENV_SET"]) delete process.env[name]
  }
  expect(fs.readFileSync("src/client/server.ts", "utf8")).toMatch(/loadDotenv\(\{ path: \[.*"\.env\.local"\).*"\.env"\)\]/)
})

describe("the standalone server's address", () => {
  for (const [label, entry] of [
    ["mogobase dev", devEntry],
    ["npm start", () => import("@/server/start")],
  ] as const) {
    it(`${label}: this machine only by default`, async () => {
      expect(["127.0.0.1", "::1"]).toContain(await listening(entry))
    })

    it(`${label}: MOGOBASE_HOST opens it`, async () => {
      process.env.MOGOBASE_HOST = "0.0.0.0"
      expect(await listening(entry)).toBe("0.0.0.0")
    })
  }
})

// The sync guide's layout: the policy is exported from a file in ./mogobase. With no policy sync is refused, and
// mogobase dev hands its files only the app: they had no way to give it one.
describe("mogobase dev: the sync policy", () => {
  const policyFile = (tag: string) =>
    `export const syncPolicy = (ctx) => { globalThis.__devPolicyAsked = "${tag} " + ctx.op + " " + ctx.model; return { allow: false } }\n`
  const pull = async () => {
    const { default: app } = await import("@/server/hono")
    return app.request("http://localhost:4000/api/sync?action=pull", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "devstart_model" }),
    })
  }
  afterEach(() => void delete (globalThis as any).__devPolicyAsked)

  it("is the one a file in ./mogobase exports, on both doors", async () => {
    await listening(() => devEntry({ "syncPolicy.ts": policyFile("mine") }))
    expect((await pull()).status).toBe(403)
    expect((globalThis as any).__devPolicyAsked).toBe("mine pull devstart_model")
    const { default: ws } = await import("@/server/ws")
    expect(typeof (ws as any)._syncPolicy).toBe("function")
  })

  it("one policy that a second file passes on counts once", async () => {
    await listening(() => devEntry({ "a.ts": policyFile("one"), "b.ts": `export { syncPolicy } from "./a.ts"\n` }))
    expect((await pull()).status).toBe(403)
    expect((globalThis as any).__devPolicyAsked).toBe("one pull devstart_model")
  })

  it("two of them: neither decides, and sync stays refused", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    await listening(() => devEntry({ "a.ts": policyFile("a"), "b.ts": policyFile("b") }))
    expect((await pull()).status).toBe(403)
    expect((globalThis as any).__devPolicyAsked).toBeUndefined()
    expect(warn.mock.calls.some(([m]) => /more than one/.test(String(m)))).toBe(true)
  })
})

// Bound to this machine, it is still reached by a page whose domain has been pointed here (DNS rebinding): that
// page's own GETs carry no Origin, so only the host they name tells it apart.
describe("mogobase dev: the host a request names", () => {
  const get = async (url: string, headers: Record<string, string> = {}) =>
    (await (await import("@/server/hono")).default.request(url, { headers })).status

  it("only this machine's names, and the app's own, unless MOGOBASE_HOST opens it", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {})
    expect(await get("http://rebound.example:4000/api/handlers?name=nothing")).toBe(403)
    for (const url of ["http://localhost:4000/api/handlers?name=nothing", "http://127.0.0.1:4000/api/handlers?name=nothing", "http://[::1]:4000/api/handlers?name=nothing"])
      expect(await get(url)).not.toBe(403)
    expect(await get("http://app.localhost:4000/api/handlers?name=nothing")).not.toBe(403)
    process.env.MOGOBASE_HOST = "0.0.0.0"
    expect(await get("http://rebound.example:4000/api/handlers?name=nothing")).not.toBe(403)
  })

  it("a loopback MOGOBASE_HOST keeps it: the server is still on this machine only", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {})
    vi.spyOn(console, "warn").mockImplementation(() => {})
    for (const host of ["127.0.0.1", "localhost", "::1"]) {
      process.env.MOGOBASE_HOST = host
      expect(await get("http://rebound.example:4000/api/handlers?name=nothing")).toBe(403)
    }
  })

  // The WebSocket upgrade's request is built with a URL that always names localhost: the Host header is what was asked.
  it("is the Host header's, where it and the URL differ", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {})
    vi.spyOn(console, "warn").mockImplementation(() => {})
    expect(await get("http://localhost:4000/api/handlers?name=nothing", { host: "rebound.example:4000" })).toBe(403)
    expect(await get("http://localhost:4000/api/handlers?name=nothing", { host: "[::1]:4000" })).not.toBe(403)
  })

  it("a GET from another site's page that names no Origin is refused: a <script> or <img> sends none", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {})
    vi.spyOn(console, "warn").mockImplementation(() => {})
    const url = "http://localhost:4000/api/handlers?name=nothing"
    expect(await get(url, { "sec-fetch-site": "cross-site" })).toBe(403)
    expect(await get(url, { "sec-fetch-site": "cross-site", origin: "http://localhost:3000" })).not.toBe(403) // the app's own fetch
    expect(await get(url, { "sec-fetch-site": "same-site" })).not.toBe(403) // the app on another port of this machine
    const answer = await (await import("@/server/hono")).default.request(url)
    expect(answer.headers.get("cache-control")).toBe("private, no-store")
  })

  it("a POST's body is JSON, and of a bounded length", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {})
    vi.spyOn(console, "warn").mockImplementation(() => {})
    const app = (await import("@/server/hono")).default
    const post = async (path: string, type: string, body: string) =>
      (await app.request(`http://localhost:4000${path}`, { method: "POST", headers: { "content-type": type }, body })).status
    expect(await post("/api/handlers", "text/plain", '{"name":"nothing"}')).toBe(415)
    expect(await post("/api/sync?action=pull", "text/plain", '{"model":"x"}')).toBe(415)
    expect(await post("/api/handlers", "application/json", JSON.stringify({ name: "nothing", pad: "x".repeat(1024 * 1024) }))).toBe(413)
    expect(await post("/api/handlers", "application/json", '{"name":"nothing"}')).toBe(400) // unknown: answered
  })

  it("the app's own host, on any port", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {})
    process.env.NEXT_PUBLIC_HOST = "http://myapp.test:3000"
    try {
      expect(await get("http://myapp.test:4000/api/handlers?name=nothing")).not.toBe(403)
    } finally {
      delete process.env.NEXT_PUBLIC_HOST
    }
  })
})
