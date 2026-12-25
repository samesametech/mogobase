// Copied by `mogobase generate swift`: do not edit. The app reads and writes its own SQLite database; PowerSync keeps
// it in step with the server in the background, through the server's `createPowerSyncHandler`.
import CryptoKit
import Foundation
import PowerSync

nonisolated struct MogobaseConfig: Sendable {
    /// The server's PowerSync route, e.g. https://example.com/api/powersync
    var api: URL
    /// The PowerSync service, e.g. https://sync.example.com
    var powerSync: String
    /// What signs each request in, e.g. ["Authorization": "Bearer …"]. Asked before every request.
    var headers: @Sendable () async throws -> [String: String]
    /// Writes the server will never store. Their rows go back to the server's: tell the person.
    var onRejected: @Sendable ([MogobaseRejection]) -> Void = { _ in }
}

nonisolated struct MogobaseRejection: Sendable, Equatable {
    var table: String
    var id: String
    var error: String
}

nonisolated struct MogobaseHTTPError: LocalizedError {
    var status: Int
    var message: String
    var errorDescription: String? { "HTTP \(status): \(message)" }
}

nonisolated final class Mogobase: Sendable {
    /// PowerSync's own database, for SQL of your own and its sync status.
    let db: any PowerSyncDatabaseProtocol
    let userId: String
    private let server: MogobaseServer

    /// One database file per person: nobody sees, or uploads, what somebody else left on the device.
    /// `userId` is the server's name for them, the one its `authenticate` answers; `file` another name for the file.
    init(userId: String, config: MogobaseConfig, file: String? = nil) {
        let hex = Self.hex(Data(userId.utf8))
        // A file's name is at most 255 bytes.
        let name = file ?? "mogobase-\(hex.count > 200 ? Self.hex(SHA256.hash(data: Data(userId.utf8))) : hex).sqlite"
        db = PowerSyncDatabase(schema: mogobaseSchema, dbFilename: name, logger: DefaultLogger(minSeverity: .warning))
        self.userId = userId
        server = MogobaseServer(config: config, user: hex)
    }

    private static func hex(_ bytes: some Sequence<UInt8>) -> String { bytes.map { String(format: "%02x", $0) }.joined() }

    /// Starts syncing, and keeps at it: offline, it waits. Reads and writes work before, and without, it.
    func connect() async throws {
        let server = server
        let size = UploadSize()
        try await db.connect(
            endpoint: server.config.powerSync,
            authenticator: server,
            mutationUploader: { db in try await Self.upload(db, server, size) },
            options: ConnectOptions()
        )
    }

    /// Call it on sign-out. The person's data, and writes not yet sent, stay for their next sign-in.
    func close() async throws {
        try await db.close()
    }

    func table<Model: MogobaseModel>() -> MogobaseTable<Model> {
        MogobaseTable(db: db)
    }

    /// A live query in SQL of your own, such as a join: `read` makes one result of each row, and of nothing else. A query
    /// is told from another by its SQL and parameters, so what `read` needs beside the row is a parameter: `SELECT ? AS rate, …`.
    func query<Row>(_ sql: String, _ parameters: [(any Sendable)?] = [], read: @escaping @Sendable (MogobaseRow) throws -> Row) -> MogobaseQuery<Row> {
        MogobaseQuery(db: db, sql: sql, parameters: parameters) { try read(MogobaseRow($0)) }
    }

    // Halved by each failure, doubled by each answer: a server too slow for a hundred writes may have time for a few.
    private actor UploadSize {
        var limit: Int32 = 100
        func failed(_ count: Int) { limit = max(1, Int32(count / 2)) }
        func answered() { limit = min(100, limit * 2) }
    }

    // A throw keeps the writes queued, and PowerSync calls again: only an answer about them takes them off.
    private static func upload(_ db: any PowerSyncDatabaseProtocol, _ server: MogobaseServer, _ size: UploadSize) async throws {
        guard let batch = try await db.getCrudBatch(limit: await size.limit) else { return }
        let ops = batch.crud.map { Upload.Op(op: $0.op.rawValue, table: $0.table, id: $0.id, data: $0.opDataTyped) }
        let refused: [UploadRefusal]
        do {
            let answer: UploadAnswer = try await server.post("upload", Upload(ops: ops))
            refused = answer.rejected
        } catch {
            await size.failed(ops.count)
            guard (error as? MogobaseHTTPError)?.status == 413 else { throw error }
            // Too long together, or a single one that is too long ever to be sent.
            if ops.count > 1 { return try await upload(db, server, size) }
            refused = [UploadRefusal(index: 0, error: "Too long to send")]
        }
        await size.answered()
        var rejected: [MogobaseRejection] = []
        for refusal in refused {
            let op = ops[refusal.index]
            // Not of a row deleted here since. Asked before the writes leave the queue: then the row is the server's again.
            let found = op.op == "DELETE" ? nil : try? await db.getAll(sql: "SELECT 1 FROM \(quoted(op.table)) WHERE id = ?", parameters: [op.id]) { _ in true }
            if found?.isEmpty != true { rejected.append(MogobaseRejection(table: op.table, id: op.id, error: refusal.error)) }
        }
        try await batch.complete()
        if !rejected.isEmpty { server.config.onRejected(rejected) }
    }

    private struct Upload: Encodable {
        struct Op: Encodable {
            var op: String
            var table: String
            var id: String
            var data: JsonParam?
        }
        var ops: [Op]
    }

    private struct UploadRefusal: Decodable {
        var index: Int
        var error: String
    }

    private struct UploadAnswer: Decodable {
        var rejected: [UploadRefusal]
    }

    private struct MogobaseServer: Authenticator {
        struct MogobaseToken: Decodable { var token: String }
        let config: MogobaseConfig
        let user: String

        func resolveCredentials() async throws -> String {
            let answer: MogobaseToken = try await post("token", [String: String]())
            return answer.token
        }

        func post<Answer: Decodable>(_ action: String, _ body: some Encodable) async throws -> Answer {
            let body = try JSONEncoder().encode(body)
            // What the server takes. It hangs up on more, and a broken connection would be tried again for good.
            if body.count > 16 << 20 { throw MogobaseHTTPError(status: 413, message: "Body too long") }
            var request = URLRequest(url: config.api.appendingPathComponent(action))
            request.httpMethod = "POST"
            for (name, value) in try await config.headers() { request.setValue(value, forHTTPHeaderField: name) }
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            // Whose database this is: the app may be signed in as somebody else by now, and the server then answers 401.
            request.setValue(user, forHTTPHeaderField: "X-Mogobase-User")
            request.httpBody = body
            let (data, response) = try await URLSession.shared.data(for: request)
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            guard status == 200 else { throw MogobaseHTTPError(status: status, message: String(decoding: data.prefix(500), as: UTF8.self)) }
            return try JSONDecoder().decode(Answer.self, from: data)
        }
    }
}

nonisolated protocol MogobaseModel: Identifiable, Equatable, Sendable {
    static var table: String { get }
    static var columns: [Column] { get }
    static var indexes: [Index] { get }
    var id: String { get }
    func values() throws -> [String: SQLValue]
    init(row: MogobaseRow) throws
}

/// What to read, not yet read: a handler returns one, and `@UseQuery` shows it.
nonisolated struct MogobaseQuery<Row: Sendable>: Sendable {
    let db: any PowerSyncDatabaseProtocol
    let sql: String
    let parameters: [(any Sendable)?]
    let read: @Sendable (SqlCursor) throws -> Row

    /// The same for the same question of the same database. Data prints as its length alone.
    var key: String {
        "\(ObjectIdentifier(db as AnyObject)) \(sql) \(parameters.map { ($0 as? Data)?.base64EncodedString() ?? "\([$0])" })"
    }

    /// The rows now, and again after every change, whoever made it.
    func watch() throws -> AsyncThrowingStream<[Row], any Error> {
        try db.watch(sql: sql, parameters: parameters, mapper: read)
    }

    /// The rows now, once.
    func get() async throws -> [Row] {
        try await db.getAll(sql: sql, parameters: parameters, mapper: read)
    }
}

/// A model's rows on this device. Every call answers from SQLite, online or not.
nonisolated struct MogobaseTable<Model: MogobaseModel>: Sendable {
    let db: any PowerSyncDatabaseProtocol

    /// `filter` and `orderBy` are SQL; put values in `parameters`, as `?`, never in the text.
    func query(where filter: String = "1", _ parameters: [(any Sendable)?] = [], orderBy: String = "createdAt, id", limit: Int = -1) -> MogobaseQuery<Model> {
        MogobaseQuery(db: db, sql: Self.select(filter, orderBy, limit), parameters: parameters) { try Model(row: MogobaseRow($0)) }
    }

    func find(_ id: String) async throws -> Model? {
        try await db.getOptional(sql: Self.select("id = ?", "id", 1), parameters: [id]) { try Model(row: MogobaseRow($0)) }
    }

    func insert(_ model: Model) async throws {
        let now = Int64(Date().timeIntervalSince1970 * 1000)
        // The server sets its own; until then the list needs something to sort by.
        let row = try model.values().merging(["id": .text(model.id), "createdAt": .int(now), "updatedAt": .int(now)]) { _, new in new }
        let names = row.keys.sorted()
        let sql = "INSERT INTO \(quoted(Model.table)) (\(names.map(quoted).joined(separator: ", "))) VALUES (\(names.map { _ in "?" }.joined(separator: ", ")))"
        _ = try await db.execute(sql: sql, parameters: names.map { row[$0]!.parameter })
    }

    /// Changes the row as it is now, and sends only the fields that `change` changed. False: there is no such row.
    @discardableResult
    func update(_ id: String, _ change: @escaping @Sendable (inout Model) -> Void) async throws -> Bool {
        try await db.writeTransaction { tx in
            let found = try tx.getOptional(sql: Self.select("id = ?", "id", 1), parameters: [id]) { cursor in
                let row = MogobaseRow(cursor)
                return (model: try Model(row: row), unreadable: row.unreadable)
            }
            guard let (before, unreadable) = found else { return false }
            var after = before
            change(&after)
            let old = try before.values()
            let changed = try after.values().filter { old[$0.key] != $0.value }.sorted { $0.key < $1.key }
            if changed.isEmpty { return true }
            if let lost = changed.first(where: { unreadable.contains($0.key) }) { throw MogobaseUnreadable(field: lost.key) }
            // The server sets its own; until then a list of the latest edited needs it, also where this clock is behind.
            let sql = "UPDATE \(quoted(Model.table)) SET \(changed.map { "\(quoted($0.key)) = ?, " }.joined())updatedAt = max(?, ifnull(updatedAt, 0) + 1) WHERE id = ?"
            _ = try tx.execute(sql: sql, parameters: changed.map(\.value.parameter) + [Int64(Date().timeIntervalSince1970 * 1000), id])
            return true
        }
    }

    func delete(_ id: String) async throws {
        _ = try await db.execute(sql: "DELETE FROM \(quoted(Model.table)) WHERE id = ?", parameters: [id])
    }

    private static func select(_ filter: String, _ orderBy: String, _ limit: Int) -> String {
        "SELECT * FROM \(quoted(Model.table)) WHERE \(filter) ORDER BY \(orderBy) LIMIT \(limit)"
    }
}

private nonisolated func quoted(_ name: String) -> String {
    "\"\(name.replacingOccurrences(of: "\"", with: "\"\""))\""
}

nonisolated enum MogobaseID {
    /// A MongoDB ObjectId, made on the device.
    static func new() -> String {
        let seconds = String(format: "%08x", UInt32(truncatingIfNeeded: Int(Date().timeIntervalSince1970)))
        return seconds + (0..<8).map { _ in String(format: "%02x", UInt8.random(in: 0...255)) }.joined()
    }

    static func uuid() -> String { UUID().uuidString.lowercased() }
}

/// A field as SQLite holds it.
nonisolated enum SQLValue: Equatable, Sendable {
    case text(String?)
    case int(Int64?)
    case real(Double?)

    static func integer(_ value: Int?) -> SQLValue { .int(value.map(Int64.init)) }
    static func bool(_ value: Bool?) -> SQLValue { .int(value.map { $0 ? 1 : 0 }) }
    /// Throws for a NaN, which SQLite stores as nothing, and for infinity, which would hold the upload queue for good.
    static func number(_ value: Double?) throws -> SQLValue {
        if let value, !value.isFinite { throw MogobaseNotFinite() }
        return .real(value)
    }
    static func decimal(_ value: Decimal?) throws -> SQLValue {
        if let value, value.isNaN { throw MogobaseNotFinite() } // what a division by zero makes
        return .text(value.map {
            // MongoDB's decimals have 34 digits, Swift's up to 38: a third of something would be refused.
            var (exact, rounded) = ($0, $0)
            let digits = "\(exact.significand)".count
            if digits > 34 { NSDecimalRound(&rounded, &exact, 34 - digits - exact.exponent, .bankers) }
            return NSDecimalNumber(decimal: rounded).description(withLocale: Locale(identifier: "en_US_POSIX"))
        })
    }
    static func date(_ value: Date?) -> SQLValue {
        // The style cuts off what is under a millisecond, and most are a hair under their own: a little over, they stay.
        .text(value.map { dateStyle.format(Date(timeIntervalSince1970: ($0.timeIntervalSince1970 * 1000).rounded() / 1000 + 0.0002)) })
    }
    /// Throws for what JSON cannot hold (a NaN): written as nothing, it would clear the field.
    static func json(_ value: (some Encodable)?) throws -> SQLValue {
        let encoder = JSONEncoder()
        encoder.outputFormatting = .sortedKeys // the same value is always the same text
        do {
            return .text(try value.map { String(decoding: try encoder.encode($0), as: UTF8.self) })
        } catch EncodingError.invalidValue {
            throw MogobaseNotFinite()
        }
    }

    var parameter: (any Sendable)? {
        switch self {
        case .text(let value): value
        case .int(let value): value
        case .real(let value): value
        }
    }
}

private nonisolated let dateStyle = Date.ISO8601FormatStyle(includingFractionalSeconds: true)

/// A write of a number that is none: a NaN or an infinity.
nonisolated struct MogobaseNotFinite: LocalizedError {
    var errorDescription: String? { "Not a number that can be stored" }
}

/// An edit of a field whose stored value this app cannot read, and would have written over: the app is older than the data.
nonisolated struct MogobaseUnreadable: LocalizedError {
    var field: String
    var errorDescription: String? { "The stored \(field) is not of the shape this app knows" }
}

/// A row's fields as the models have them.
nonisolated final class MogobaseRow {
    let cursor: any SqlCursor
    /// Fields whose text (JSON, a date, a decimal) is not of the model's shape: they read as missing.
    private(set) var unreadable: Set<String> = []

    init(_ cursor: any SqlCursor) { self.cursor = cursor }

    func string(_ name: String) throws -> String? { try cursor.getStringOptional(name: name) }
    func int(_ name: String) throws -> Int? { try cursor.getInt64Optional(name: name).map(Int.init) }
    func double(_ name: String) throws -> Double? { try cursor.getDoubleOptional(name: name) }
    func bool(_ name: String) throws -> Bool? { try cursor.getBooleanOptional(name: name) }
    func decimal(_ name: String) throws -> Decimal? {
        try parsed(name, whole: #"-?[0-9]+(\.[0-9]+)?([eE][+-]?[0-9]+)?"#) { Decimal(string: $0, locale: Locale(identifier: "en_US_POSIX")) }
    }
    func date(_ name: String) throws -> Date? { try parsed(name, whole: "[0-9-]+T[0-9:.]+Z") { try? dateStyle.parse($0) } }
    func stamp(_ name: String) throws -> Date? { try cursor.getInt64Optional(name: name).map { Date(timeIntervalSince1970: Double($0) / 1000) } }
    func json<Value: Decodable>(_ name: String) throws -> Value? { try parsed(name) { try? JSONDecoder().decode(Value.self, from: Data($0.utf8)) } }

    /// `whole`: what all of the text must be. Of "12 USD", Swift by itself reads 12.
    private func parsed<Value>(_ name: String, whole: String? = nil, _ parse: (String) -> Value?) throws -> Value? {
        guard let text = try string(name) else { return nil }
        let odd = whole.map { text.range(of: "\\A(\($0))\\z", options: .regularExpression) == nil } ?? false
        let value = odd ? nil : parse(text)
        if value == nil { unreadable.insert(name) }
        return value
    }
}
