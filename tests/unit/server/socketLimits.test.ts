import { afterEach, expect, it } from "vitest"
import { WebSocketServer } from "ws"
import { limitPayload } from "../../../src/server/socketLimits"

let wss: WebSocketServer
afterEach(() => void wss.close())

it("an app that sets the limit on the server it is given, as before there was an option, still sets it", () => {
  wss = new WebSocketServer({ noServer: true })
  limitPayload(wss)
  expect(wss.options.maxPayload).toBe(1024 * 1024)
  wss.options.maxPayload = 5 * 1024 * 1024
  expect(wss.options.maxPayload).toBe(5 * 1024 * 1024)
})
