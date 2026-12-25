// A failure about the cluster rather than the request — no primary, a lost connection, a
// shutdown, no privilege. Index builds retry such a failure later instead of reporting each spec;
// the stream hub keeps a projected stream's projection through one (it was not the pipeline that
// MongoDB refused).

const CLUSTER_ERROR_CODES = new Set([6, 7, 13, 89, 91, 189, 262, 9001, 10107, 11600, 11602, 13435, 13436])
const CLUSTER_ERROR_NAMES = new Set([
  "MongoNetworkError",
  "MongoNetworkTimeoutError",
  "MongoServerSelectionError",
  "MongoNotConnectedError",
  "MongoTopologyClosedError",
  "MongoPoolClearedError",
  "PoolClearedOnNetworkError",
])

/** By name: another library's error may have one of MongoDB's codes. */
export const isMongoError = (err: any): boolean => /^(Mongo|PoolCleared)/.test(err?.name)

export function isClusterError(err: any): boolean {
  if (!err) return false
  if (CLUSTER_ERROR_NAMES.has(err.name)) return true
  if (typeof err.hasErrorLabel === "function" && err.hasErrorLabel("RetryableWriteError")) return true
  // A bulk write's error has the one it met as its errorResponse.
  return CLUSTER_ERROR_CODES.has(err.code) || isClusterError(err.errorResponse)
}
