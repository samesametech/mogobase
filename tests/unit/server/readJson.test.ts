import { describe, expect, it } from "vitest"
import { readJson } from "@/server/readJson"

const post = (body: any, headers: Record<string, string> = {}) =>
  new Request("http://x/api/handlers", { method: "POST", body, headers, ...({ duplex: "half" } as any) })
const JSON_TYPE = { "content-type": "application/json" }

describe("readJson: a POST's body, or the answer that refuses it", () => {
  it("application/json, with or without a charset", async () => {
    for (const type of ["application/json", "application/json; charset=utf-8", "Application/JSON"]) {
      expect(await readJson(post('{"name":"a","x":"é"}', { "content-type": type }))).toEqual({ body: { name: "a", x: "é" } })
    }
  })

  it("any type a page of another site may send unasked is 415, and its body is not read", async () => {
    for (const type of ["text/plain", "text/plain; charset=application/json", "application/x-www-form-urlencoded", "multipart/form-data; boundary=application/json", "application/jsonp", ""]) {
      const request = post('{"name":"a"}', { "content-type": type })
      const { refused } = await readJson(request)
      expect(refused?.status, type).toBe(415)
      expect(request.bodyUsed).toBe(false)
    }
    const { refused } = await readJson(post(new Blob(['{"name":"a"}']))) // no type at all
    expect(refused?.status).toBe(415)
  })

  it("too long is 413: by its Content-Length, and without one once it has passed the limit", async () => {
    const long = JSON.stringify({ x: "x".repeat(200) })
    expect((await readJson(post(long, { ...JSON_TYPE, "content-length": "999" }), 100)).refused?.status).toBe(413)
    let sent = 0
    const endless = new ReadableStream({
      pull: (c) => void (sent++, c.enqueue(new Uint8Array(50))),
    })
    expect((await readJson(post(endless, JSON_TYPE), 100)).refused?.status).toBe(413)
    expect(sent).toBeLessThan(10)
    expect(await readJson(post(JSON.stringify({ x: "y" }), JSON_TYPE), 100)).toEqual({ body: { x: "y" } })
  })

  it("a nest far deeper than MongoDB stores is 400, and brackets within a text are none", async () => {
    const nest = (depth: number) => `{"x":${"[".repeat(depth)}${"]".repeat(depth)}}`
    expect((await readJson(post(nest(300), JSON_TYPE))).refused?.status).toBe(400)
    expect((await readJson(post(nest(180), JSON_TYPE))).refused).toBeUndefined()
    const text = { x: `"\\${"[".repeat(300)}`, y: [[1], [2]] }
    expect(await readJson(post(JSON.stringify(text), JSON_TYPE))).toEqual({ body: text })
  })

  it("no JSON, or JSON that is not an object, is 400", async () => {
    for (const body of ["", "{", "null", "1", '"a"']) expect((await readJson(post(body, JSON_TYPE))).refused?.status, body).toBe(400)
  })
})
