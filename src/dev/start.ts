import { serve } from "@hono/node-server"
import app, { setHonoSyncPolicy } from "@/server/hono"
import path from "path"
import fs from "fs"
import ws from "@/server/ws"
import { devHost } from "@/server/devHost"
import { config } from "dotenv"

const cwd = process.cwd()
const mogobaseFolder = path.resolve(cwd, "./mogobase")

config({ path: [path.join(cwd, ".env"), path.join(cwd, ".env.local")] })

let server: any

const port = Number(process.env.MOGOBASE_PORT) || 4000

const files = fs.readdirSync(mogobaseFolder)
const policies: unknown[] = []
for (const file of files) {
  if (!file.endsWith(".ts")) continue
  const filePath = path.join(mogobaseFolder, file)
  const module = (await import(filePath)) as any
  if (typeof module.syncPolicy === "function") policies.push(module.syncPolicy)
  if (typeof module.default === "function") {
    await module.default(app)
  }
}
// The sync guide's layout: one file exports `syncPolicy`. With two, which one decided would hang on file order.
const distinct = [...new Set(policies)]
if (distinct.length > 1) console.warn("[mogobase dev] more than one file in ./mogobase exports a syncPolicy: none of them is used")
else if (distinct.length === 1) setHonoSyncPolicy(distinct[0] as any) // the /ws door's too

server = serve({
  fetch: app.fetch,
  port,
  hostname: devHost(),
})
console.log(`Mogobase dev server running on ${devHost()}:${port}`)

ws.injectWebSocket(server)

// graceful shutdown
process.on("SIGINT", () => {
  server.close()
  process.exit(0)
})
process.on("SIGTERM", () => {
  if (!server) return
  server.close((err: any) => {
    if (err) {
      console.error(err)
      process.exit(1)
    }
    process.exit(0)
  })
})
