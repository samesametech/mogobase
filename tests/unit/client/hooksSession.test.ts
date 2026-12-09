// Another person signs in on the same page: what the last one saw is taken off the screen at once.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { installFakeBrowser, latestSocket } from "../../helpers/fakeWebSocket"

// Just enough of React to run one hook once.
const react = vi.hoisted(() => ({ states: [] as any[] }))
vi.mock("react", () => ({
  useState: (initial: any) => {
    const i = react.states.push(initial) - 1
    return [initial, (next: any) => (react.states[i] = typeof next === "function" ? next(react.states[i]) : next)]
  },
  useEffect: (effect: () => void) => void effect(),
  useRef: (current: any) => ({ current }),
  useCallback: (fn: any) => fn,
}))
vi.mock("@/client/provider", () => ({ useMogobase: () => ({ online: true, sync: false, ready: true }) }))

beforeEach(() => {
  react.states.length = 0
  vi.resetModules()
  installFakeBrowser()
  vi.stubGlobal("BroadcastChannel", undefined)
  process.env.MOGOBASE_URL = "http://test"
})
afterEach(() => {
  delete process.env.MOGOBASE_URL
  vi.unstubAllGlobals()
})

describe("a session change", () => {
  it.each([
    ["useQuery", "QueryResult", { secret: "ann's" }],
    ["usePaginatedQuery", "PaginatedQueryResult", { results: [{ _id: 1, secret: "ann's" }], hasNext: true, hasPrevious: true }],
  ])("%s: the rows go, and the new person's come", async (hook, type, data) => {
    const { setLiveSession } = await import("@/runtime")
    const { default: use } = await import(`../../../src/client/hooks/${hook}.ts`)
    setLiveSession("ann")
    use("mine")
    const first = JSON.stringify(react.states)
    latestSocket().accept()
    latestSocket().receive({ type, success: true, data })
    expect(JSON.stringify(react.states)).toMatch(/ann's/)
    const anns = latestSocket()
    setLiveSession("bob")
    expect(JSON.stringify(react.states)).toBe(first)
    anns.receive({ type, success: true, data })
    expect(JSON.stringify(react.states)).not.toMatch(/ann's/)
    await vi.waitFor(() => expect(latestSocket()).not.toBe(anns))
    latestSocket().accept()
    latestSocket().receive({ type, success: true, data: JSON.parse(JSON.stringify(data).replace("ann", "bob")) })
    expect(JSON.stringify(react.states)).toMatch(/bob's/)
  })
})
