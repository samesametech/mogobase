import { vi } from "vitest"

// A WebSocket the test drives: accept() opens it, end() closes it from the server's side, receive() delivers a frame.
export class FakeSocket extends EventTarget {
  static CONNECTING = 0
  static OPEN = 1
  static CLOSED = 3
  static all: FakeSocket[] = []
  readyState = 0
  sent: any[] = []
  constructor(public url: string) {
    super()
    FakeSocket.all.push(this)
  }
  send(data: string) {
    this.sent.push(JSON.parse(data))
  }
  close() {
    this.end(1000)
  }
  accept() {
    this.readyState = 1
    this.dispatchEvent(new Event("open"))
  }
  end(code = 1006) {
    if (this.readyState === 3) return
    this.readyState = 3
    this.dispatchEvent(Object.assign(new Event("close"), { code }))
  }
  receive(frame: unknown) {
    const data = typeof frame === "string" ? frame : JSON.stringify(frame)
    this.dispatchEvent(Object.assign(new Event("message"), { data }))
  }
}

export const latestSocket = () => FakeSocket.all[FakeSocket.all.length - 1]

/** Stubs WebSocket, window, document and navigator; undo with vi.unstubAllGlobals(). */
export function installFakeBrowser() {
  FakeSocket.all = []
  const win = new EventTarget()
  const doc = Object.assign(new EventTarget(), { visibilityState: "visible" })
  const net = { onLine: true }
  vi.stubGlobal("WebSocket", FakeSocket)
  vi.stubGlobal("window", win)
  vi.stubGlobal("document", doc)
  vi.stubGlobal("navigator", net)
  return { win, doc, net }
}
