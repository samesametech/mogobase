// Copy this file to the ROOT of your Next.js project as `server.ts`.
// Run with: npx tsx server.ts (dev) or build & tsx server.ts (prod).
//
// Update package.json scripts:
//   "dev":   "tsx server.ts",
//   "build": "next build",
//   "start": "NODE_ENV=production tsx server.ts"
//
// Your mogobase handler files live in ./mogobase/*.ts — this server loads
// each of them on boot so they register on the singleton.

import { createServer } from "http"
import { parse } from "url"
import { readdirSync, readFileSync } from "fs"
import { pathToFileURL } from "url"
import path from "path"
import { config as loadDotenv } from "dotenv"

const cwd = process.cwd()
// The first one wins, as in Next.js.
loadDotenv({ path: [path.join(cwd, ".env.local"), path.join(cwd, ".env")] })

// In production (next build --output=standalone), Next strips
// next/dist/compiled/webpack/ from the traced node_modules. Loading next
// then triggers loadWebpackHook() which throws — unless
// __NEXT_PRIVATE_STANDALONE_CONFIG is set, in which case the throw is
// suppressed and the parsed value is used as the resolved config. The
// auto-generated standalone server.js sets this env var; we mirror that
// by extracting the config from it before importing next.
try {
  const autoServer = readFileSync(path.join(cwd, "server.js"), "utf8")
  const m = autoServer.match(/^const nextConfig = (.+)$/m)
  if (m) process.env.__NEXT_PRIVATE_STANDALONE_CONFIG = m[1]
} catch {}

const dev = process.env.NODE_ENV !== "production"
const hostname = process.env.HOST || "localhost"
const port = Number(process.env.PORT) || 3000

async function loadHandlers() {
  const dir = path.join(cwd, "mogobase")
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    console.warn(`[mogobase] No ./mogobase/ folder at ${dir}; skipping handler registration`)
    return
  }
  for (const file of entries) {
    if (!file.endsWith(".ts") && !file.endsWith(".js")) continue
    const full = path.join(dir, file)
    await import(pathToFileURL(full).href)
  }
}

async function main() {
  await loadHandlers()

  const { default: next } = await import("next")
  const { attachMogobaseWebSocket } = await import("mogobase/server")

  const app = next({ dev, hostname, port })
  const handle = app.getRequestHandler()
  await app.prepare()

  const server = createServer(async (req, res) => {
    // A URL that does not parse, or a handler that fails, ends its own request and not the server.
    try {
      await handle(req, res, parse(req.url!, true))
    } catch (err) {
      console.error(err)
      if (!res.headersSent) res.statusCode = 500
      res.end()
    }
  })

  // Other sites' pages must not open a socket with your visitors' cookies. Behind a proxy that changes the Host header,
  // list your pages' origins instead: ["https://app.example.com"].
  attachMogobaseWebSocket(server, "/ws", { allowedOrigins: "same-origin" })

  server.listen(port, () => {
    console.log(`> Mogobase + Next.js ready on http://${hostname}:${port}`)
  })
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
