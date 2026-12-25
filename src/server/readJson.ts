import { parseClientJson } from "@/runtime/parseClientJson"

const refuse = (status: number, why: string) => ({ refused: new Response(why, { status }) })

/** A POST's JSON, or the answer that refuses it: for the routes a browser's cookies reach. */
export async function readJson(request: Request, maxBytes = 1024 * 1024): Promise<{ body: any; refused?: undefined; empty?: undefined } | { refused: Response; body?: undefined; empty?: boolean }> {
  // The one type another site's page cannot send with its visitor's cookies unless the server grants it (a preflight).
  if (!/^application\/json\s*(;|$)/i.test(request.headers.get("content-type") ?? "")) return refuse(415, "Content-Type must be application/json")
  if (Number(request.headers.get("content-length")) > maxBytes) return refuse(413, "Body too long")

  const parts: Uint8Array[] = []
  let size = 0
  const reader = request.body?.getReader()
  for (let part = await reader?.read(); part && !part.done; part = await reader!.read()) {
    size += part.value.byteLength
    if (size > maxBytes) {
      reader!.cancel().catch(() => {})
      return refuse(413, "Body too long")
    }
    parts.push(part.value)
  }
  try {
    const body = parseClientJson(new TextDecoder().decode(Buffer.concat(parts)))
    if (body && typeof body === "object") return { body }
  } catch {}
  return { ...refuse(400, "Invalid JSON"), empty: !size }
}
