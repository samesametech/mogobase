import { v } from "@/server/handlers"

/**
 * A page's options, as a client may set them. Not `paginatedField`: a cursor holds that field's value, of a field the
 * client may not see too. A handler that lets the client pick adds the fields it may be, as an enum.
 */
export const PaginationQueryArgs = v.object({
  limit: v.number(),
  sortAscending: v.boolean().optional(),
  sortCaseInsensitive: v.boolean().optional(),
  previous: v.string().optional(),
  next: v.string().optional(),
})
