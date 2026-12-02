// Browser-safe handler runtime. No mongodb, no ws, no hono imports reachable.
// Consumer handler files (./mogobase/*.ts) should import from here so they
// can run on both server and browser (offline mode).

import {
  query,
  mutation,
  internalQuery,
  internalMutation,
  runQuery,
  runMutation,
  v,
} from "@/server/handlers"
import {
  defineModel,
  getModels,
  getClientFields,
  isSyncEnabled,
  filterClientFields,
  CLIENT_ENGINE_FIELDS,
  onModel,
  type ModelDef,
  type ModelOptions,
} from "./models"
import { isServer, isClient } from "./env"
import { MongoPaging, type PagingParams, type PagingResult } from "./paging"
import { matches, matchesValue, isSupportedFilter, getPath, deepEqual } from "./filterMatcher"
import { jitteredDelay } from "./backoff"
import { openClientSocket, type ClientSocket, type ClientSocketOptions } from "./clientSocket"
import { setLiveSession } from "./liveSession"
import type { MongoFilter } from "./filterMatcher"

const PaginationQueryArgs = v.object({
  limit: v.number(),
  paginatedField: v.string().optional(),
  sortAscending: v.boolean().optional(),
  sortCaseInsensitive: v.boolean().optional(),
  previous: v.string().optional(),
  next: v.string().optional(),
})

export {
  query,
  mutation,
  internalQuery,
  internalMutation,
  runQuery,
  runMutation,
  v,
  PaginationQueryArgs,
  defineModel,
  getModels,
  getClientFields,
  isSyncEnabled,
  filterClientFields,
  CLIENT_ENGINE_FIELDS,
  onModel,
  isServer,
  isClient,
  MongoPaging,
  matches,
  matchesValue,
  isSupportedFilter,
  getPath,
  deepEqual,
  jitteredDelay,
  openClientSocket,
  setLiveSession,
}
export type { ModelDef, ModelOptions, PagingParams, PagingResult, MongoFilter, ClientSocket, ClientSocketOptions }
export type { ArgsIssue, InvalidArgsError } from "@/server/handlers"
