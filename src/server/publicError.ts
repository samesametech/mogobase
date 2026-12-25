import { isClusterError, isMongoError } from "@/db/clusterError"

/** An error as a client may hear of it: a handler's own as it is (MongoDB's included, which apps match), a lost cluster without its hosts. */
export function publicError(error: any): unknown {
  return isMongoError(error) && isClusterError(error) ? new Error("The database is unavailable") : error
}
