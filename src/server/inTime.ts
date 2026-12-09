const ANSWER_TIMEOUT_MS = 10_000

/**
 * What one of the app's callbacks answers; a throw after 10 s without, since a socket waits on it. `onTimer` gets the
 * timer, for a caller that may stop waiting.
 */
export async function inTime<T>(what: string, ask: () => T | Promise<T>, onTimer?: (timer: ReturnType<typeof setTimeout>) => void): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not answer within ${ANSWER_TIMEOUT_MS / 1000} s`)), ANSWER_TIMEOUT_MS)
    onTimer?.(timer)
  })
  try {
    return await Promise.race([ask(), late])
  } finally {
    clearTimeout(timer)
  }
}
