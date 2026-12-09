import { setFlagsFromString } from "v8"
import { runInNewContext } from "vm"

/** How much of what JSON.parse makes of texts holding `mark`, while `during` runs, is in memory after it. */
export async function keptInMemory(mark: string, during: () => unknown): Promise<{ made: number; kept: number }> {
  setFlagsFromString("--expose-gc")
  const gc = runInNewContext("gc")
  const parse = JSON.parse
  const made: WeakRef<object>[] = []
  const note = (value: unknown) => {
    if (!value || typeof value !== "object") return
    made.push(new WeakRef(value))
    Object.values(value).forEach(note)
  }
  JSON.parse = (text: string, ...rest: any[]) => {
    const value = parse(text, ...rest)
    if (String(text).includes(mark)) note(value)
    return value
  }
  try {
    await during()
  } finally {
    JSON.parse = parse
  }
  for (let i = 0; i < 5; i++) {
    await new Promise((res) => setTimeout(res, 5))
    gc()
  }
  return { made: made.length, kept: made.filter((ref) => ref.deref()).length }
}
