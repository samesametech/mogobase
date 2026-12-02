// One retry backoff for the live-query engine, the stream hub, sync streams of their own and client sockets:
// copies had drifted (one never forgot old failures after a long healthy run).

/** The longest any of them waits between attempts. */
export const BACKOFF_MAX_MS = 30_000

/** A stream or watch that ran this long had recovered: its earlier failures stop counting. */
export const STABLE_LIFE_MS = 60_000

/** The wait before attempt `n` (1-based count of failures so far): `base`, doubling, capped at `max`. */
export function backoffDelay(n: number, base = 1_000, max = BACKOFF_MAX_MS): number {
  return Math.min(max, base * 2 ** Math.max(0, n - 1))
}

/** backoffDelay(n, 1 s, max) with its upper half random, for clients: tabs a deploy dropped together come back apart. */
export function jitteredDelay(n: number, max = BACKOFF_MAX_MS): number {
  const full = backoffDelay(n, 1_000, max)
  return Math.round(full / 2 + (Math.random() * full) / 2)
}
