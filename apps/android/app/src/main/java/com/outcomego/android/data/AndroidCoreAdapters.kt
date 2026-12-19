package com.outcomego.android.data

import android.content.Context
import android.content.SharedPreferences
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import com.outcomego.features.IMAGE_GENERATION_SETTINGS_PATH
import com.outcomego.mobile.core.HEADER_CLIENT_CAPABILITIES
import com.outcomego.mobile.core.HEADER_CLIENT_TYPE
import com.outcomego.mobile.core.HEADER_CLIENT_VERSION
import com.outcomego.mobile.core.MANDATORY_ENTERPRISE_EXIT_CLIENT_CAPABILITIES
import com.outcomego.mobile.core.MobileRequest
import com.outcomego.mobile.core.MobileResponse
import com.outcomego.mobile.core.HttpMethod
import com.outcomego.mobile.core.OUTCOMEGO_SHARED_API_PROTOCOL_VERSION
import com.outcomego.mobile.core.OutcomeGoTransport
import com.outcomego.mobile.core.SecureSessionStore
import com.outcomego.mobile.core.Session
import com.outcomego.mobile.core.SpaceKind
import com.outcomego.mobile.core.SpacePartitionKey
import com.outcomego.mobile.core.mobileJson
import com.outcomego.mobile.core.sha256Hex
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.decodeFromString
import kotlinx.serialization.encodeToString
import java.net.HttpURLConnection
import java.net.URI
import java.net.URLEncoder
import java.util.Locale

const val HEADER_CLIENT_PROTOCOL = "X-OutcomeGo-Client-Protocol"
private const val FALLBACK_ANDROID_CLIENT_VERSION = "0.2.0"

/**
 * Mandatory enterprise capabilities declared by Android after all enterprise model settings
 * entry points are hidden, exit/restricted notices are rendered, and space isolation /
 * fail-closed guards are enforced.
 */
val ANDROID_ENTERPRISE_CLIENT_CAPABILITIES: List<String> = MANDATORY_ENTERPRISE_EXIT_CLIENT_CAPABILITIES

private val PARTITION_HASH_PATTERN = Regex("^[0-9a-f]{64}$")

internal fun isPartitionHash(value: String): Boolean = PARTITION_HASH_PATTERN.matches(value)

internal fun computeSessionPartitionHash(
    spaceKind: String,
    server: String,
    enterpriseId: String?,
    userId: String?,
): String {
    val normalizedServer = normalizeServer(server)
    val kind = SpaceKind.fromWire(spaceKind) ?: SpaceKind.PERSONAL
    return runCatching {
        SpacePartitionKey(
            spaceKind = kind,
            serverUrl = normalizedServer,
            enterpriseId = enterpriseId,
            userId = userId?.takeIf { it.isNotBlank() && it != "auth-disabled" },
        ).sha256()
    }.getOrElse {
        // Safe deterministic fallback for preview/non-standard local strings.
        sha256Hex("$spaceKind|$normalizedServer|${enterpriseId.orEmpty()}|${userId.orEmpty()}")
    }
}

/** Keystore-backed, space-partitioned session persistence for the shared repository boundary. */
class AndroidSecureSessionStore internal constructor(
    private val preferences: SharedPreferences,
) : SecureSessionStore {
    constructor(context: Context) : this(encryptedPreferences(context, "mobile-sessions"))

    override suspend fun read(accountKey: String): Session? =
        preferences.getString(accountKey, null)?.let { runCatching { mobileJson.decodeFromString<Session>(it) }.getOrNull() }

    override suspend fun write(accountKey: String, session: Session) {
        preferences.edit()
            .putString(accountKey, mobileJson.encodeToString(session))
            .putString(ACTIVE_ACCOUNT_KEY, accountKey)
            .apply()
    }

    override suspend fun clear(accountKey: String) {
        preferences.edit().also { edit ->
            edit.remove(accountKey)
            edit.remove(usernameKey(accountKey))
            if (preferences.getString(ACTIVE_ACCOUNT_KEY, null) == accountKey) edit.remove(ACTIVE_ACCOUNT_KEY)
        }.apply()
    }

    /**
     * Drops the saved token but keeps the entry (server/account/space metadata) so the
     * space stays listed for prefilled re-login. The active pointer is left as-is: when
     * it names this partition, restore reports the expired entry for prefill instead of
     * silently landing on a blank sign-in.
     */
    suspend fun expire(accountKey: String) {
        val saved = read(accountKey) ?: return
        if (saved.token.isBlank()) return
        preferences.edit()
            .putString(accountKey, mobileJson.encodeToString(saved.copy(token = "")))
            .apply()
    }

    suspend fun setActivePartition(partitionHash: String?) {
        preferences.edit().also { edit ->
            if (partitionHash.isNullOrBlank()) edit.remove(ACTIVE_ACCOUNT_KEY)
            else edit.putString(ACTIVE_ACCOUNT_KEY, partitionHash)
        }.apply()
    }

    suspend fun readActive(): Session? {
        val activeKey = preferences.getString(ACTIVE_ACCOUNT_KEY, null) ?: return null
        val saved = read(activeKey) ?: return null
        if (!isPartitionHash(activeKey)) {
            val migratedSession = saved.copy(
                server = normalizeServer(saved.server),
                spaceKind = SpaceKind.fromWire(saved.spaceKind)?.wireValue ?: SpaceKind.PERSONAL.wireValue,
            )
            val partitionHash = computeSessionPartitionHash(
                spaceKind = migratedSession.spaceKind,
                server = migratedSession.server,
                enterpriseId = migratedSession.enterpriseId,
                userId = migratedSession.userId,
            )
            preferences.edit()
                .putString(partitionHash, mobileJson.encodeToString(migratedSession))
                .putString(ACTIVE_ACCOUNT_KEY, partitionHash)
                .remove(activeKey)
                .apply()
            return migratedSession
        }
        return saved
    }

    suspend fun listSavedPartitions(): Map<String, Session> = buildMap {
        for ((key, raw) in preferences.all) {
            if (key == ACTIVE_ACCOUNT_KEY || raw !is String) continue
            runCatching { mobileJson.decodeFromString<Session>(raw) }.getOrNull()?.let { put(key, it) }
        }
    }

    fun activeAccountKey(): String? = preferences.getString(ACTIVE_ACCOUNT_KEY, null)

    /** Every saved sign-in, for the server switcher. Tokens stay in the store. */
    fun listSessions(): List<Pair<String, Session>> =
        preferences.all.entries
            .filter { it.key != ACTIVE_ACCOUNT_KEY && !it.key.startsWith(USERNAME_KEY_PREFIX) }
            .mapNotNull { (key, value) ->
                (value as? String)?.let {
                    runCatching { mobileJson.decodeFromString<Session>(it) }.getOrNull()
                }?.let { key to it }
            }

    fun setActive(accountKey: String) {
        preferences.edit().putString(ACTIVE_ACCOUNT_KEY, accountKey).apply()
    }

    /**
     * Drops the token but keeps the entry (and its username) so the server
     * list can offer sign-in again. Used by sign-out and by a 401 on switch;
     * removing the entry entirely is [clear].
     */
    suspend fun clearToken(accountKey: String) {
        val saved = read(accountKey) ?: return
        if (saved.token.isBlank()) return
        preferences.edit()
            .putString(accountKey, mobileJson.encodeToString(saved.copy(token = "")))
            .apply()
    }

    /** Forgets which entry is live without touching the entries themselves. */
    fun clearActive() {
        preferences.edit().remove(ACTIVE_ACCOUNT_KEY).apply()
    }

    /**
     * The shared [Session] record has no username field, so the login name
     * lives beside it under a prefixed key in the same encrypted store.
     */
    fun writeUsername(accountKey: String, username: String) {
        if (username.isBlank()) return
        preferences.edit().putString(usernameKey(accountKey), username).apply()
    }

    fun username(accountKey: String): String =
        preferences.getString(usernameKey(accountKey), null).orEmpty()

    private fun usernameKey(accountKey: String) = "$USERNAME_KEY_PREFIX$accountKey"

    companion object {
        internal const val ACTIVE_ACCOUNT_KEY = "__active_account_key__"
        private const val USERNAME_KEY_PREFIX = "__username__:"
    }
}

/** Encrypted, partition-scoped cursor and delivery persistence for shared sync. */
class AndroidMobileStateStore internal constructor(
    private val preferences: SharedPreferences,
) : com.outcomego.mobile.core.MobileStateStore {
    constructor(context: Context) : this(encryptedPreferences(context, "mobile-sync-state"))

    override suspend fun readCursor(accountKey: String): com.outcomego.mobile.core.ClientCursor? =
        preferences.getString(cursorKey(accountKey), null)
            ?.let { runCatching { mobileJson.decodeFromString<com.outcomego.mobile.core.ClientCursor>(it) }.getOrNull() }

    override suspend fun writeCursor(cursor: com.outcomego.mobile.core.ClientCursor) {
        preferences.edit()
            .putString(cursorKey(cursor.accountKey), mobileJson.encodeToString(cursor))
            .apply()
    }

    override suspend fun readDelivery(
        accountKey: String,
        clientId: String,
    ): com.outcomego.mobile.core.DeliveryRecord? =
        preferences.getString(deliveryKey(accountKey, clientId), null)
            ?.let { runCatching { mobileJson.decodeFromString<com.outcomego.mobile.core.DeliveryRecord>(it) }.getOrNull() }

    override suspend fun writeDelivery(
        accountKey: String,
        record: com.outcomego.mobile.core.DeliveryRecord,
    ) {
        preferences.edit()
            .putString(deliveryKey(accountKey, record.clientId), mobileJson.encodeToString(record))
            .apply()
    }

    /**
     * Drops the sync cursor for a removed account. Delivery records are keyed
     * by a digest of account + client id, so they cannot be enumerated by
     * account; they stay behind as inert rows no live session will read.
     */
    fun clearAccount(accountKey: String) {
        preferences.edit().remove(cursorKey(accountKey)).apply()
    }

    /** Idempotently migrates legacy personal cursor entries into the canonical personal partition. */
    fun migrateLegacyPersonalCursor(legacyKeys: List<String>, targetPartitionHash: String) {
        val targetStorageKey = cursorKey(targetPartitionHash)
        val hasTarget = preferences.contains(targetStorageKey)
        val edit = preferences.edit()
        var changed = false
        for (legacy in legacyKeys.distinct()) {
            if (legacy == targetPartitionHash) continue
            val oldStorageKey = cursorKey(legacy)
            val raw = preferences.getString(oldStorageKey, null) ?: continue
            if (!hasTarget) {
                val parsed = runCatching { mobileJson.decodeFromString<com.outcomego.mobile.core.ClientCursor>(raw) }.getOrNull()
                if (parsed != null) {
                    edit.putString(targetStorageKey, mobileJson.encodeToString(parsed.copy(accountKey = targetPartitionHash)))
                }
            }
            edit.remove(oldStorageKey)
            changed = true
        }
        if (changed) edit.apply()
    }

    fun clearPartition(partitionHash: String) {
        preferences.edit().remove(cursorKey(partitionHash)).apply()
    }

    private fun cursorKey(accountKey: String) =
        "cursor:${if (isPartitionHash(accountKey)) accountKey else sha256Hex(accountKey)}"

    private fun deliveryKey(accountKey: String, clientId: String) =
        "delivery:${sha256Hex("$accountKey|$clientId")}"
}

internal fun readTimeoutMillis(path: String): Int = when (path.substringBefore('?')) {
    "$IMAGE_GENERATION_SETTINGS_PATH/test" -> 135_000
    "/api/v0/system/version", "/api/v0/system/update", "/api/v0/system/busy-bots" -> 8_000
    else -> 35_000
}

/** Android owns socket, redirect, and timeout policy; the shared core owns request semantics. */
class AndroidOutcomeGoTransport(
    private val clientVersionProvider: () -> String = { FALLBACK_ANDROID_CLIENT_VERSION },
    private val clientCapabilitiesProvider: () -> List<String> = { ANDROID_ENTERPRISE_CLIENT_CAPABILITIES },
) : OutcomeGoTransport {
    internal fun defaultClientHeaders(): Map<String, String> = mapOf(
        HEADER_CLIENT_CAPABILITIES to clientCapabilitiesProvider().joinToString(","),
        HEADER_CLIENT_TYPE to "android",
        HEADER_CLIENT_VERSION to clientVersionProvider().trim().ifEmpty { FALLBACK_ANDROID_CLIENT_VERSION },
        HEADER_CLIENT_PROTOCOL to OUTCOMEGO_SHARED_API_PROTOCOL_VERSION.toString(),
    )

    private fun applyDefaultClientHeaders(
        connection: HttpURLConnection,
        explicitHeaders: Map<String, String> = emptyMap(),
    ) {
        val explicitLower = explicitHeaders.keys.map { it.lowercase(Locale.ROOT) }.toSet()
        defaultClientHeaders().forEach { (name, value) ->
            if (name.lowercase(Locale.ROOT) !in explicitLower) {
                connection.setRequestProperty(name, value)
            }
        }
    }

    override suspend fun execute(server: String, token: String?, request: MobileRequest): MobileResponse =
        withContext(Dispatchers.IO) {
            val normalizedServer = normalizeServer(server)
            val base = URI(normalizedServer)
            require(
                base.scheme in setOf("http", "https") && !base.host.isNullOrBlank() &&
                    base.rawUserInfo == null && base.rawQuery == null && base.rawFragment == null
            ) {
                "Use a server address with HTTP or HTTPS only; remove credentials, query, or fragment."
            }
            val connection = URI(normalizedServer.trimEnd('/') + request.path).toURL().openConnection() as HttpURLConnection
            try {
                connection.instanceFollowRedirects = false
                connection.connectTimeout = 15_000
                connection.readTimeout = readTimeoutMillis(request.path)
                connection.requestMethod = request.method.name
                connection.setRequestProperty("Accept", "application/json")
                applyDefaultClientHeaders(connection, request.headers)
                token?.takeIf(String::isNotBlank)?.let { connection.setRequestProperty("Authorization", "Bearer $it") }
                request.headers.forEach(connection::setRequestProperty)
                request.body?.let { body ->
                    connection.doOutput = true
                    if (request.headers.keys.none { it.equals("Content-Type", ignoreCase = true) }) {
                        connection.setRequestProperty("Content-Type", "application/json")
                    }
                    connection.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
                }
                val status = connection.responseCode
                val input = if (status in 200..299) connection.inputStream else connection.errorStream
                val body = input?.bufferedReader(Charsets.UTF_8)?.use { it.readText() }.orEmpty()
                val headers = connection.headerFields
                    .filterKeys { it != null }
                    .mapKeys { it.key.lowercase() }
                    .mapValues { it.value.joinToString(",") }
                MobileResponse(status, headers, body)
            } finally {
                connection.disconnect()
            }
        }

    suspend fun upload(
        server: String,
        token: String?,
        path: String,
        contentType: String,
        fileName: String? = null,
        body: ByteArray,
    ): MobileResponse = withContext(Dispatchers.IO) {
        val normalizedServer = normalizeServer(server)
        val base = URI(normalizedServer)
        require(
            base.scheme in setOf("http", "https") && !base.host.isNullOrBlank() &&
                base.rawUserInfo == null && base.rawQuery == null && base.rawFragment == null
        ) {
            "Use a server address with HTTP or HTTPS only; remove credentials, query, or fragment."
        }
        val connection = URI(normalizedServer.trimEnd('/') + path).toURL()
            .openConnection() as HttpURLConnection
        try {
            connection.instanceFollowRedirects = false
            connection.connectTimeout = 15_000
            connection.readTimeout = 35_000
            connection.requestMethod = HttpMethod.POST.name
            connection.doOutput = true
            connection.setRequestProperty("Accept", "application/json")
            connection.setRequestProperty("Content-Type", contentType)
            applyDefaultClientHeaders(connection)
            fileName?.takeIf(String::isNotBlank)?.let {
                connection.setRequestProperty("X-File-Name", URLEncoder.encode(it, Charsets.UTF_8.name()))
            }
            token?.takeIf(String::isNotBlank)
                ?.let { connection.setRequestProperty("Authorization", "Bearer $it") }
            connection.outputStream.use { it.write(body) }
            val status = connection.responseCode
            val input = if (status in 200..299) connection.inputStream else connection.errorStream
            val responseBody = input?.bufferedReader(Charsets.UTF_8)?.use { it.readText() }.orEmpty()
            val headers = connection.headerFields
                .filterKeys { it != null }
                .mapKeys { it.key.lowercase() }
                .mapValues { it.value.joinToString(",") }
            MobileResponse(status, headers, responseBody)
        } finally {
            connection.disconnect()
        }
    }

    suspend fun download(
        server: String,
        token: String?,
        path: String,
    ): DownloadResponse = executeBinary(server, token, MobileRequest(HttpMethod.GET, path))

    suspend fun executeBinary(
        server: String,
        token: String?,
        request: MobileRequest,
    ): DownloadResponse = withContext(Dispatchers.IO) {
        val normalizedServer = normalizeServer(server)
        val base = URI(normalizedServer)
        require(
            base.scheme in setOf("http", "https") && !base.host.isNullOrBlank() &&
                base.rawUserInfo == null && base.rawQuery == null && base.rawFragment == null
        ) { "Use a server address with HTTP or HTTPS only; remove credentials, query, or fragment." }
        val connection = URI(normalizedServer.trimEnd('/') + request.path).toURL().openConnection() as HttpURLConnection
        try {
            connection.instanceFollowRedirects = false
            connection.connectTimeout = 15_000
            connection.readTimeout = readTimeoutMillis(request.path)
            connection.requestMethod = request.method.name
            connection.setRequestProperty("Accept", "*/*")
            applyDefaultClientHeaders(connection, request.headers)
            token?.takeIf(String::isNotBlank)?.let { connection.setRequestProperty("Authorization", "Bearer $it") }
            request.headers.forEach(connection::setRequestProperty)
            request.body?.let { body ->
                connection.doOutput = true
                if (request.headers.keys.none { it.equals("Content-Type", ignoreCase = true) }) {
                    connection.setRequestProperty("Content-Type", "application/json")
                }
                connection.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
            }
            val status = connection.responseCode
            val input = if (status in 200..299) connection.inputStream else connection.errorStream
            val bytes = input?.use { it.readBytes() } ?: byteArrayOf()
            val headers = connection.headerFields
                .filterKeys { it != null }
                .mapKeys { it.key.lowercase() }
                .mapValues { it.value.joinToString(",") }
            DownloadResponse(status, headers, bytes)
        } finally {
            connection.disconnect()
        }
    }

    data class DownloadResponse(
        val status: Int,
        val headers: Map<String, String> = emptyMap(),
        val bodyBytes: ByteArray = byteArrayOf(),
    ) {
        fun requireSuccess(): DownloadResponse {
            require(status in 200..299) { "Attachment download failed ($status)" }
            return this
        }
    }
}

internal fun normalizeServer(raw: String): String {
    val value = raw.trim()
    if (value.isEmpty()) return value
    if (Regex("^[A-Za-z][A-Za-z0-9+.-]*://").containsMatchIn(value)) return canonicalServerUrl(value)
    val authority = value.substringBefore('/').substringBefore('?').substringBefore('#')
    val host = authority.substringBefore(':').lowercase(Locale.ROOT)
    val localHost = host == "localhost" || host.endsWith(".local") || !host.contains('.') ||
        host.matches(Regex("^\\d{1,3}(?:\\.\\d{1,3}){3}$"))
    val hasNonTlsPort = authority.substringAfter(':', "").takeIf { ':' in authority }
        ?.toIntOrNull()?.let { it != 443 } == true
    return canonicalServerUrl((if (localHost || hasNonTlsPort) "http://" else "https://") + value)
}

private fun encryptedPreferences(context: Context, name: String) = EncryptedSharedPreferences.create(
    context,
    name,
    MasterKey.Builder(context).setKeyScheme(MasterKey.KeyScheme.AES256_GCM).build(),
    EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
    EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM,
)
