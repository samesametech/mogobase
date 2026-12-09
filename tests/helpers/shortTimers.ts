import { vi } from "vitest"

/** Real timers, but those set for one of `waits` (ms) fire after its short one instead. */
export function shortTimers(waits: Record<number, number>) {
  const real = globalThis.setTimeout
  return vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: any, ms?: number, ...args: any[]) => real(fn, waits[ms ?? 0] ?? ms, ...args)) as any)
}
