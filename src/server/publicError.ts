import { isClusterError } from "@/db/clusterError"

/** An error as a client may hear of it: a handler's own as it is (MongoDB's included, which apps match), a lost cluster without its hosts. */
export function publicError(error: any): unknown {
  // By name too: another library's error may have one of MongoDB's codes.
  const mongos = /^(Mongo|PoolCleared)/.test(error?.name)
  return mongos && isClusterError(error) ? new Error("The database is unavailable") : error
}
