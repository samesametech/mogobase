// MongoDB stores up to 180 levels (its documentation says 100); the rest is for what is around a row in a message.
export const MAX_DEPTH = 200

export function tooDeep(text: string): boolean {
  let depth = 0
  let quoted = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (quoted) {
      if (c === "\\") i++
      else if (c === '"') quoted = false
    } else if (c === '"') quoted = true
    else if (c === "[" || c === "{") {
      if (++depth > MAX_DEPTH) return true
    } else if (c === "]" || c === "}") depth--
  }
  return false
}

/**
 * JSON.parse for what a client sends. Refuses a deep nest: made into text anywhere (a date, a number, an id, a message),
 * each of its levels is spelled out again by the one around it.
 */
export function parseClientJson(text: string): any {
  if (tooDeep(text)) throw new SyntaxError(`JSON nested more than ${MAX_DEPTH} levels`)
  return JSON.parse(text)
}

/** A list with a list in it: never to be made into text for a date, a number or a pattern, since even within the limit it takes seconds. */
export const nestsLists = (value: unknown): boolean => Array.isArray(value) && value.some(Array.isArray)
