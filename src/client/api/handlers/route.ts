// Copy this file into your Next.js App Router project at:
//   app/api/handlers/route.ts          (or)
//   src/app/api/handlers/route.ts
//
// This runs mogobase handlers in-process. Handlers are registered by the
// custom server on boot (see ./server.ts at project root) — do not import
// handler files here.

import { publicError, readJson, runQuery, runMutation } from "mogobase/server"
import DB from "mogobase/db"

export const dynamic = "force-dynamic"

// Answers are one person's: no cache between here and them keeps one.
const PRIVATE = { headers: { "Cache-Control": "private, no-store" } }

export async function GET(request: Request) {
  // Not for other sites' pages: whether a query answers or refuses is itself something to learn about a visitor.
  const site = request.headers.get("sec-fetch-site")
  if (site === "cross-site" || site === "same-site") return new Response("Forbidden", { status: 403 })
  const url = new URL(request.url)
  const name = url.searchParams.get("name")
  const argsRaw = url.searchParams.get("args")
  if (!name) return new Response("Name is required", { status: 400 })
  try {
    await DB.connect()
    const rs = await runQuery(name, argsRaw ? JSON.parse(argsRaw) : undefined, {
      db: DB,
      headers: request.headers,
    })
    return Response.json(rs ?? null, PRIVATE)
  } catch (error) {
    return new Response(`${publicError(error)}`, { status: 400 })
  }
}

export async function POST(request: Request) {
  // JSON only (another site's page cannot send it with your visitor's cookies), and at most 1 MiB: a second argument
  // to readJson raises that.
  const { body, refused } = await readJson(request)
  if (refused) return refused
  const { name, args } = body
  if (!name) return new Response("Name is required", { status: 400 })
  try {
    await DB.connect()
    const rs = await runMutation(name, args, {
      db: DB,
      headers: request.headers,
    })
    return Response.json(rs ?? null)
  } catch (error) {
    return new Response(`${publicError(error)}`, { status: 400 })
  }
}
