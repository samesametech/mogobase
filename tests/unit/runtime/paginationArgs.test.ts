// The page options a client may set, from either of the two places a handler imports them.
import { describe, expect, it } from "vitest"
import { PaginationQueryArgs as onServer } from "@/server"
import { PaginationQueryArgs, v } from "@/runtime"

describe("PaginationQueryArgs", () => {
  const asked = { limit: 5, next: "c", sortAscending: false, sortCaseInsensitive: true, paginatedField: "riskScore", fields: { secret: 1 }, query: {} }

  // Not which field orders the rows (a cursor holds its value), nor case-insensitive order (a sort of every row).
  it("not which field orders the rows, nor case-insensitive order", () => {
    for (const args of [PaginationQueryArgs, onServer]) {
      expect(args.parse(asked)).toEqual({ limit: 5, next: "c", sortAscending: false })
    }
  })

  it("unless the handler names the ones it may be", () => {
    const own = PaginationQueryArgs.extend({ paginatedField: v.enum(["createdAt", "name"]).optional() })
    expect(own.parse({ limit: 5, paginatedField: "name" })).toEqual({ limit: 5, paginatedField: "name" })
    expect(own.safeParse(asked).success).toBe(false)
    const folded = PaginationQueryArgs.extend({ sortCaseInsensitive: v.boolean().optional() })
    expect(folded.parse({ limit: 5, sortCaseInsensitive: true })).toEqual({ limit: 5, sortCaseInsensitive: true })
  })
})
