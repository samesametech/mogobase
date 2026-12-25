// Names of a native client's types and properties, from collection and field names.

// Composed: a letter and its accent apart are no name in Kotlin.
const words = (name: string) => name.normalize("NFC").split(/[^\p{L}\p{Nd}]+/u).filter(Boolean)
const upper = (word: string) => word[0].toUpperCase() + word.slice(1)

export function pascal(name: string): string {
  const joined = words(name).map(upper).join("")
  return /^\p{L}/u.test(joined) ? joined : `N${joined}`
}

export function camel(name: string): string {
  const joined = pascal(name)
  return joined[0].toLowerCase()[0] + joined.slice(1) // İ makes two
}

export function singular(name: string): string {
  if (/(series|species|news)$/i.test(name)) return name
  if (/(movie|cookie|calorie|zombie|selfie|hoodie|brownie|rookie|cache)s$/i.test(name)) return name.slice(0, -1)
  if (/[^aeiou]ies$/i.test(name)) return `${name.slice(0, -3)}y`
  if (/(ss|x|ch|sh|status|bonus|virus|campus|census|bus)es$/i.test(name)) return name.slice(0, -2)
  return /[^su]s$/i.test(name) ? name.slice(0, -1) : name
}

// Types the generated files use unqualified (a test holds the list to them), and those most screens do.
const TAKEN = new Set(
  `A Answer Any Argument Array AsyncThrowingStream Authenticator B BigDecimal Bool Boolean ByteArray C CancellationException Character ChoiceFormat Codable CodingKey CodingKeys Column Companion Content
  Composable CompositionLocalProvider ConnectOptions ContinuousClock CoroutineContext CoroutineScope CustomStringConvertible Data DatabaseDriverFactory
  Date Decimal Decodable Decoder DefaultLogger Deferred Dispatchers Double DynamicProperty Encodable Encoder EncodingError Environment EnvironmentKey
  EnvironmentValues Equatable Error Exception Float Flow HTTPURLResponse HttpURLConnection ID IOException Identifiable Index IndexedColumn
  Instant Int Int32 Int64 JSONDecoder JSONEncoder Json JsonArray JsonElement JsonObject JsonParam KSerializer LaunchedEffect Lifecycle List
  LocalLifecycleOwner LocalMogobase Locale LocalizedError Long MainActor Map MathContext Model Mogobase MogobaseConfig MogobaseHTTPError MogobaseHttpException
  MogobaseID MogobaseId MogobaseKey MogobaseModel MogobaseMutation MogobaseNotFinite MogobaseMutationState MogobaseProvider MogobaseProviderMissing
  MogobaseQuery MogobaseQueryState MogobaseRejection MessageDigest MogobaseRow MogobaseServer MogobaseSpec MogobaseTable MogobaseToken MogobaseUnreadable Mutation0 Mutation1
  Mutation2 Mutation3 NSDecimalNumber NSDecimalRound Never ObjectIdentifier ObservationIgnored Observable Op Optional Output PowerSyncDatabase
  PowerSyncDatabaseProtocol Protocol R Regex Result Row SQLValue Schema SecureRandom Self Sendable Sequence SerialName Serializable Set SHA SHA256 SqlCursor Stable State
  String SupervisorJob System T Table Task Throwable TimeoutCancellationException Type UInt32 UInt8 UTF8 URL URLRequest URLSession Unit Upload UploadAnswer UploadRefusal UploadSize
  UseMutation UseQuery UUID V Value View ViewBuilder Void
  Foundation Observation PowerSync Swift SwiftUI
  Alert App Badge Binding Bindable Bundle Button Calendar Card Checkbox Color Duration Font Form Grid Group Icon Image Label Link Measurement Menu Modifier Notification Operation
  Path Picker Process Scaffold Scene Section Slider Surface Switch Tab Text Timer Toggle`.split(/\s+/)
)

/** A row type's name: `todos` → `Todo`; one the generated files or a screen already use gets `Row` after it. */
export function typeName(name: string): string {
  let type = pascal(singular(name))
  // Of a script without capitals, it would be its property's own name.
  while (TAKEN.has(type) || type === camel(name)) type += "Row"
  return type
}

/** A nested type's name, which `used` then has: a second one of that name in the same model gets another. In small
 * letters, since Kotlin's class files of two that differ in case are one file on macOS and Windows. */
export function nestedName(name: string, used: Set<string>): string {
  let type = typeName(name)
  while (used.has(type.toLowerCase())) type += "Item"
  used.add(type.toLowerCase())
  return type
}

/** A property for each of `names`, no two alike and none in `taken`: a clash gets a `_`. */
export function properties(names: string[], taken: string[] = []): string[] {
  const used = new Set(taken)
  return names.map((name) => {
    let property = camel(name)
    while (used.has(property)) property += "_"
    used.add(property)
    return property
  })
}

/** What a row type has beside its own fields. */
export const ROW_MEMBERS = ["id", "createdAt", "updatedAt", "values", "row", "hashValue", "self"]
export const MOGOBASE_MEMBERS = ["db", "userId", "config", "connect", "close", "table", "query", "upload", "uploadLimit", "post", "answer", "server", "hex", "hexUserId", "self"]
