// Copied by `mogobase generate kotlin`: do not edit. The app reads and writes its own SQLite database; PowerSync keeps
// it in step with the server in the background, through the server's `createPowerSyncHandler`.
package mogobase

import com.powersync.DatabaseDriverFactory
import com.powersync.PowerSyncDatabase
import com.powersync.connectors.Authenticator
import com.powersync.db.SqlCursor
import com.powersync.db.getBooleanOptional
import com.powersync.db.getDoubleOptional
import com.powersync.db.getLongOptional
import com.powersync.db.getStringOptional
import com.powersync.db.schema.Column
import com.powersync.db.schema.Index
import java.io.IOException
import java.math.BigDecimal
import java.math.MathContext
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.UUID
import kotlin.coroutines.CoroutineContext
import kotlin.time.Instant
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put

class MogobaseConfig(
    /** The server's PowerSync route, e.g. https://example.com/api/powersync */
    val api: String,
    /** The PowerSync service, e.g. https://sync.example.com */
    val powerSync: String,
    /** What signs each request in, e.g. mapOf("Authorization" to "Bearer …"). Asked before every request. */
    val headers: suspend () -> Map<String, String>,
    /** Writes the server will never store. Their rows go back to the server's: tell the person. */
    val onRejected: (List<MogobaseRejection>) -> Unit = {},
)

data class MogobaseRejection(val table: String, val id: String, val error: String)

class MogobaseHttpException(val status: Int, message: String) : IOException("$status: $message")

/**
 * One database file per person: nobody sees, or uploads, what somebody else left on the device.
 * [userId] is the server's name for them, the one its `authenticate` answers; [file] another name for the file.
 */
class Mogobase(factory: DatabaseDriverFactory, val userId: String, private val config: MogobaseConfig, file: String? = null) {
    private val hexUserId = hex(userId.toByteArray())

    /** PowerSync's own database, for SQL of your own and its sync status. */
    val db: PowerSyncDatabase = PowerSyncDatabase(
        factory = factory,
        schema = mogobaseSchema,
        // A file's name is at most 255 bytes.
        dbFilename = file ?: "mogobase-${if (hexUserId.length > 200) hex(MessageDigest.getInstance("SHA-256").digest(userId.toByteArray())) else hexUserId}.sqlite",
    )

    private fun hex(bytes: ByteArray) = bytes.joinToString("") { "%02x".format(it) }

    /** Starts syncing, and keeps at it: offline, it waits. Reads and writes work before, and without, it. */
    suspend fun connect() {
        val tokens = object : Authenticator {
            override suspend fun resolveCredentials(): String =
                post("token", buildJsonObject {}).getValue("token").jsonPrimitive.content
        }
        db.connect(endpoint = config.powerSync, authenticator = tokens, uploader = { upload(it) })
    }

    /** Call it on sign-out. The person's data, and writes not yet sent, stay for their next sign-in. */
    suspend fun close() = db.close()

    fun <T : MogobaseModel> table(spec: MogobaseSpec<T>) = MogobaseTable(db, spec)

    /**
     * A live query in SQL of your own, such as a join: [read] makes one result of each row, and of nothing else. A query is
     * told from another by its SQL and parameters, so what [read] needs beside the row is a parameter: `SELECT ? AS rate, …`.
     */
    fun <T : Any> query(sql: String, vararg parameters: Any?, read: (MogobaseRow) -> T) =
        MogobaseQuery(db, sql, parameters.toList()) { read(MogobaseRow(it)) }

    // Halved by each failure, doubled by each answer: a server too slow for a hundred writes may have time for a few.
    private var uploadLimit = 100

    // A throw keeps the writes queued, and PowerSync calls again: only an answer about them takes them off.
    private suspend fun upload(db: PowerSyncDatabase) {
        val batch = db.getCrudBatch(uploadLimit) ?: return
        val ops = buildJsonArray {
            for (entry in batch.crud) addJsonObject {
                put("op", entry.op.name)
                put("table", entry.table)
                put("id", entry.id)
                entry.opData?.let { put("data", it.jsonValues) }
            }
        }
        val refused = try {
            post("upload", buildJsonObject { put("ops", ops) }).getValue("rejected").jsonArray.map {
                val refusal = it.jsonObject
                batch.crud[refusal.getValue("index").jsonPrimitive.int] to refusal.getValue("error").jsonPrimitive.content
            }
        } catch (e: Exception) {
            uploadLimit = maxOf(1, ops.size / 2)
            if (e !is MogobaseHttpException || e.status != 413) throw e
            // Too long together, or a single one that is too long ever to be sent.
            if (ops.size > 1) return upload(db)
            batch.crud.map { it to "Too long to send" }
        }
        uploadLimit = minOf(100, uploadLimit * 2)
        val rejected = refused.filter { (write) ->
            // Not of a row deleted here since. Asked before the writes leave the queue: then the row is the server's again.
            val found = if (write.op.name == "DELETE") null else runCatching { db.getAll("SELECT 1 FROM ${quoted(write.table)} WHERE id = ?", listOf(write.id)) { true } }.getOrNull()
            found?.isEmpty() != true
        }.map { (write, error) -> MogobaseRejection(write.table, write.id, error) }
        batch.complete(null)
        if (rejected.isNotEmpty()) config.onRejected(rejected)
    }

    private suspend fun post(action: String, body: JsonObject): JsonObject {
        val bytes = body.toString().toByteArray()
        // What the server takes. It hangs up on more, and a broken connection would be tried again for good.
        if (bytes.size > 16 shl 20) throw MogobaseHttpException(413, "Body too long")
        val headers = config.headers()
        return withContext(Dispatchers.IO) {
            val connection = URL("${config.api.trimEnd('/')}/$action").openConnection() as HttpURLConnection
            // Its calls block, and a cancelled coroutine would wait for them: close() took until the timeout.
            suspendCancellableCoroutine { call ->
                call.invokeOnCancellation { connection.disconnect() }
                call.resumeWith(runCatching { connection.answer(headers, bytes, call.context) })
            }
        }
    }

    private fun HttpURLConnection.answer(headers: Map<String, String>, bytes: ByteArray, caller: CoroutineContext): JsonObject = try {
        requestMethod = "POST"
        connectTimeout = 15_000
        readTimeout = 60_000
        doOutput = true
        for ((name, value) in headers) setRequestProperty(name, value)
        setRequestProperty("Content-Type", "application/json")
        // Whose database this is: the app may be signed in as somebody else by now, and the server then answers 401.
        setRequestProperty("X-Mogobase-User", hexUserId)
        // A cancel's `disconnect()` does nothing to a connection that is not there yet.
        caller.ensureActive()
        connect()
        caller.ensureActive()
        outputStream.use { it.write(bytes) }
        val status = responseCode
        val text = (if (status < 400) inputStream else errorStream)?.use { it.readBytes().decodeToString() }.orEmpty()
        if (status != 200) throw MogobaseHttpException(status, text.take(500))
        Json.parseToJsonElement(text).jsonObject
    } finally {
        disconnect()
    }
}

interface MogobaseModel {
    val id: String
}

/** How a model's rows are read and written; its companion object. */
interface MogobaseSpec<T : MogobaseModel> {
    val table: String
    val columns: List<Column>
    val indexes: List<Index>
    fun read(row: MogobaseRow): T
    fun values(model: T): Map<String, Any?>
}

/** What to read, not yet read: a handler returns one, and [useQuery] shows it. */
class MogobaseQuery<T : Any>(private val db: PowerSyncDatabase, private val sql: String, private val parameters: List<Any?>, private val read: (SqlCursor) -> T) {
    /** The rows now, and again after every change, whoever made it. */
    fun watch(): Flow<List<T>> = db.watch(sql, parameters, mapper = read)

    /** The rows now, once. */
    suspend fun get(): List<T> = db.getAll(sql, parameters, read)

    // The same question of the same database is the same query: useQuery goes on with it. An array equals only itself.
    private val asked = parameters.map { (it as? ByteArray)?.toList() ?: it }
    override fun equals(other: Any?) = other is MogobaseQuery<*> && db === other.db && sql == other.sql && asked == other.asked
    override fun hashCode() = 31 * sql.hashCode() + asked.hashCode()
}

/** A model's rows on this device. Every call answers from SQLite, online or not. */
class MogobaseTable<T : MogobaseModel>(private val db: PowerSyncDatabase, private val spec: MogobaseSpec<T>) {
    private val table = quoted(spec.table)
    private val read = { cursor: SqlCursor -> spec.read(MogobaseRow(cursor)) }

    /** [where] and [orderBy] are SQL; put values in [parameters], as `?`, never in the text. */
    fun query(where: String = "1", vararg parameters: Any?, orderBy: String = "createdAt, id", limit: Int = -1) =
        MogobaseQuery(db, select(where, orderBy, limit), parameters.toList(), read)

    suspend fun find(id: String): T? = db.getOptional(select("id = ?", "id", 1), listOf(id), read)

    suspend fun insert(model: T) {
        val now = System.currentTimeMillis()
        // The server sets its own; until then the list needs something to sort by.
        val row = spec.values(model) + mapOf("id" to model.id, "createdAt" to now, "updatedAt" to now)
        db.execute("INSERT INTO $table (${row.keys.joinToString { quoted(it) }}) VALUES (${row.keys.joinToString { "?" }})", row.values.toList())
    }

    /** Changes the row as it is now, and sends only the fields that [change] changed. False: there is no such row. */
    suspend fun update(id: String, change: (T) -> T): Boolean {
        var lost: String? = null // thrown in the transaction, PowerSync would wrap it in an exception of its own
        val found = db.writeTransactionAsync { tx ->
            val (before, unreadable) = tx.getOptionalAsync(select("id = ?", "id", 1), listOf(id)) {
                val row = MogobaseRow(it)
                spec.read(row) to row.unreadable
            } ?: return@writeTransactionAsync false
            val old = spec.values(before)
            val changed = spec.values(change(before)).filter { (name, value) -> old[name] != value }
            lost = changed.keys.firstOrNull { it in unreadable }
            if (lost == null && changed.isNotEmpty()) {
                // The server sets its own; until then a list of the latest edited needs it, also where this clock is behind.
                val columns = changed.keys.joinToString("") { "${quoted(it)} = ?, " }
                tx.executeAsync("UPDATE $table SET ${columns}updatedAt = max(?, ifnull(updatedAt, 0) + 1) WHERE id = ?", changed.values + System.currentTimeMillis() + id)
            }
            true
        }
        lost?.let { throw MogobaseUnreadable(it) }
        return found
    }

    suspend fun delete(id: String) {
        db.execute("DELETE FROM $table WHERE id = ?", listOf(id))
    }

    private fun select(where: String, orderBy: String, limit: Int) = "SELECT * FROM $table WHERE $where ORDER BY $orderBy LIMIT $limit"
}

private fun quoted(name: String) = "\"${name.replace("\"", "\"\"")}\""

object MogobaseId {
    private val random = SecureRandom()

    /** A MongoDB ObjectId, made on the device. */
    fun new(): String {
        val tail = ByteArray(8).also(random::nextBytes)
        return "%08x".format((System.currentTimeMillis() / 1000).toInt()) + tail.joinToString("") { "%02x".format(it) }
    }

    fun uuid(): String = UUID.randomUUID().toString()
}

/** An edit of a field whose stored value this app cannot read, and would have written over: the app is older than the data. */
class MogobaseUnreadable(val field: String) : Exception("The stored $field is not of the shape this app knows")

/** A row's fields as the models have them. */
class MogobaseRow(val cursor: SqlCursor) {
    /** Fields whose text (JSON, a date, a decimal) is not of the model's shape: they read as missing. */
    val unreadable = mutableSetOf<String>()

    fun text(name: String): String? = cursor.getStringOptional(name)
    fun long(name: String): Long? = cursor.getLongOptional(name)
    fun double(name: String): Double? = cursor.getDoubleOptional(name)
    fun bool(name: String): Boolean? = cursor.getBooleanOptional(name)
    fun decimal(name: String): BigDecimal? = parsed(name) { it.toBigDecimalOrNull() }
    fun date(name: String): Instant? = parsed(name) { Instant.parseOrNull(it) }
    fun stamp(name: String): Instant? = long(name)?.let(Instant::fromEpochMilliseconds)
    inline fun <reified V> json(name: String): V? = parsed(name) { runCatching { mogobaseJson.decodeFromString<V>(it) }.getOrNull() }

    inline fun <V> parsed(name: String, parse: (String) -> V?): V? = text(name)?.let { text -> parse(text).also { if (it == null) unreadable += name } }
}

// A default and a null are written out: read again, a missing field is its default, and the server's may be another.
val mogobaseJson = Json { ignoreUnknownKeys = true; coerceInputValues = true; encodeDefaults = true }

internal inline fun <reified V> jsonText(value: V?): String? = value?.let { mogobaseJson.encodeToString(it) }

// MongoDB's decimals have 34 digits: a longer one would be refused.
internal fun decimalText(value: BigDecimal?): String? = value?.round(MathContext.DECIMAL128)?.toPlainString()

// SQLite stores a NaN as nothing, and an infinity as JSON that no reader takes.
internal fun finite(value: Double?): Double? = value.also { require(it == null || it.isFinite()) { "Not a finite number: $it" } }

// PowerSync's own form of a date, so that the two sort together: 2026-12-22T10:00:00.000Z
internal fun dateText(value: Instant?): String? {
    val text = Instant.fromEpochMilliseconds(value?.toEpochMilliseconds() ?: return null).toString()
    return if ('.' in text) text else text.replace("Z", ".000Z")
}
