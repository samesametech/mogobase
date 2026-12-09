import { Context, Hono } from "hono"
import { cors } from "hono/cors"
import ws from "@/server/ws"
import handlers from "@/server/handlers"
import DB from "@/db"
import path from "path"
import { config } from "dotenv"
import { publicError } from "@/server/publicError"
import { devHost } from "@/server/devHost"
import { readJson } from "@/server/readJson"
import { evaluateSyncPolicy, pullableFilter, pullChanges, pushChanges, type SyncPolicy } from "@/server/sync"

let syncPolicy: SyncPolicy | undefined

export function setHonoSyncPolicy(policy: SyncPolicy | undefined) {
  syncPolicy = policy
  ws.setSyncPolicy(policy)
}

const cwd = process.cwd()

config({ path: [path.join(cwd, ".env"), path.join(cwd, ".env.local")] })

const app = new Hono()

ws.createNodeWebSocket(app)

app.get("/", (c: Context) => {
  return c.json({
    apiVersion: "1.0.0",
  })
})

console.log("HOST", process.env.NEXT_PUBLIC_HOST || process.env.HOST)

const appOrigin = process.env.NEXT_PUBLIC_HOST || process.env.HOST || "http://localhost:3000"
const isLocal = (origin: string) => /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(origin)
const hostnameOf = (url: string) => {
  try {
    return new URL(url).hostname
  } catch {
    return undefined
  }
}
const LOOPBACK = new Set(["localhost", "127.0.0.1", "::1", "[::1]"])
const ownHosts = new Set([...LOOPBACK, hostnameOf(appOrigin)].filter(Boolean))
// What was asked for: the upgrade's request is built with a URL that always names localhost.
const hostAsked = (c: Context) => {
  const host = c.req.header("host")
  return host === undefined ? hostnameOf(c.req.url) : hostnameOf(`http://${host}`)
}
let warnedHost = false
// Any page open in a developer's browser reaches this server: only the app's own, and local ones, are answered.
app.use("*", async (c, next) => {
  // On this machine only, a request naming another host comes from a page whose domain was pointed here (DNS
  // rebinding), whose own GETs carry no Origin. `*.localhost` never leaves the browser.
  const host = hostAsked(c)
  if (LOOPBACK.has(devHost()) && !(host && (ownHosts.has(host) || host.endsWith(".localhost")))) {
    if (!warnedHost) {
      warnedHost = true
      console.warn(`[mogobase dev] refused a request for host ${JSON.stringify(host)?.slice(0, 80)}: set NEXT_PUBLIC_HOST to the app's URL, or MOGOBASE_HOST to an address beyond this machine. (Logged once.)`)
    }
    return c.text("Forbidden", 403)
  }
  const origin = c.req.header("origin")
  if (origin !== undefined && origin !== appOrigin && !isLocal(origin)) return c.text("Forbidden", 403)
  // Another site's <script> or <img>: whether a query answers is itself something to learn about its visitor.
  if (origin === undefined && c.req.header("sec-fetch-site") === "cross-site") return c.text("Forbidden", 403)
  await next()
})
app.get("/ws", ws.upgradeWebSocket())
app.use(
  "/api/handlers",
  cors({
    origin: appOrigin,
    allowHeaders: ["Content-Type", "Authorization"],
    allowMethods: ["POST", "GET", "OPTIONS"],
    exposeHeaders: ["Content-Length"],
    maxAge: 600,
    credentials: true,
  })
)
app.get("/api/handlers", async (c: Context) => {
  c.header("Cache-Control", "private, no-store") // one person's answers: no cache between here and them keeps one
  const body = c.req.query()
  const { name, args } = body
  if (!name) {
    return c.text("Name is required", 400)
  }
  try {
    await DB.connect()
    const rs = await handlers._runQuery(name, JSON.parse(args), {
      db: DB,
      headers: c.req.raw.headers || null,
    })
    // await DB.disconnect();
    return c.json(rs)
  } catch (error) {
    return c.text(`${publicError(error)}`, 400)
  }
})

app.post("/api/handlers", async (c: Context) => {
  const { body, refused } = await readJson(c.req.raw)
  if (refused) return refused
  const { name, args } = body
  if (!name) {
    return c.text("Name is required", 400)
  }
  try {
    await DB.connect()
    const rs = await handlers._runMutation(name, args, {
      db: DB,
      headers: c.req.raw.headers || null,
    })
    // await DB.disconnect();
    return c.json(rs)
  } catch (error) {
    return c.text(`${publicError(error)}`, 400)
  }
})

app.use(
  "/api/sync",
  cors({
    origin: appOrigin,
    allowHeaders: ["Content-Type", "Authorization"],
    allowMethods: ["POST", "OPTIONS"],
    exposeHeaders: ["Content-Length"],
    maxAge: 600,
    credentials: true,
  })
)

app.post("/api/sync", async (c: Context) => {
  const action = c.req.query("action")
  // As the route template: 500 rows a push, or all of a model's changes.
  const { body, refused } = await readJson(c.req.raw, 16 * 1024 * 1024)
  if (refused) return refused
  // Asked as the WebSocket transports ask it (evaluateSyncPolicy): headers as a headerView, a
  // throwing policy a logged 403.
  const headers = c.req.raw.headers
  try {
    if (action === "pull") {
      const decision = await evaluateSyncPolicy(syncPolicy, "pull", body.model, headers)
      if (!decision.allow) return c.text("Forbidden", 403)
      const rs = await pullChanges({
        model: body.model,
        checkpoint: body.checkpoint ?? null,
        batchSize: body.batchSize,
        extraFilter: decision.filter,
      })
      return c.json(rs)
    }
    if (action === "push") {
      const decision = await evaluateSyncPolicy(syncPolicy, "push", body.model, headers)
      if (!decision.allow) return c.text("Forbidden", 403)
      const transform = decision.transform
      const rs = await pushChanges({
        model: body.model,
        rows: body.rows || [],
        transform,
        pullFilter: () => pullableFilter(syncPolicy, body.model, headers),
      })
      return c.json(rs)
    }
    return c.text("Unknown action", 400)
  } catch (error) {
    return c.text(`${publicError(error)}`, 400)
  }
})

export default app
