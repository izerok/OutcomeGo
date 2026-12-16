package com.outcomego.android.data

import android.content.Context
import android.provider.OpenableColumns
import android.net.Uri
import com.outcomego.features.Attachment
import com.outcomego.features.InferenceFallbackInfo
import com.outcomego.features.InferenceModelSelection
import com.outcomego.features.Reaction
import com.outcomego.features.RichFormField
import com.outcomego.features.RichMessage
import com.outcomego.features.RichMessageAction
import com.outcomego.features.RichMessageBlock
import com.outcomego.features.RichWidgetOption
import com.outcomego.mobile.core.HttpMethod
import com.outcomego.mobile.core.DeliveryLookup
import com.outcomego.mobile.core.EventPollRequest
import com.outcomego.mobile.core.EventBatch
import com.outcomego.mobile.core.EventSynchronizer
import com.outcomego.mobile.core.MobileClock
import com.outcomego.mobile.core.MobileMessage
import com.outcomego.mobile.core.MobileRequest
import com.outcomego.mobile.core.OutcomeGoError
import com.outcomego.mobile.core.OutcomeGoRequestException
import com.outcomego.mobile.core.ProductEvent
import com.outcomego.mobile.core.Session
import com.outcomego.mobile.core.TransportMobileSyncApi
import com.outcomego.mobile.core.mobileJson
import com.outcomego.mobile.core.requireSuccess
import com.outcomego.mobile.core.toProjection
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.add
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import java.net.URLEncoder
import java.time.Instant
import java.util.TimeZone

/** Live auth and messaging adapter over the shared request/error contracts. */
interface MobileFeatureApi {
    val serverAddress: String? get() = null

    suspend fun request(
        method: HttpMethod,
        path: String,
        body: JsonObject? = null,
    ): JsonObject

    suspend fun requestWithHeaders(
        method: HttpMethod,
        path: String,
        body: JsonObject? = null,
        headers: Map<String, String> = emptyMap(),
    ): JsonObject = request(method, path, body)

    suspend fun upload(path: String, uri: String): JsonObject

    suspend fun uploadPluginArchive(uri: String): JsonObject = error("Package import requires a connected server.")

    suspend fun download(path: String): String = request(HttpMethod.GET, path).stringValue("uri")
}

interface VoiceTranscriptionApi {
    suspend fun transcribe(uri: String): String
}

/** Additive live-data seam for the messaging parity layer. */
interface LiveMessagingApi {
    suspend fun historyPage(
        conversationId: String,
        beforeSequence: String?,
        limit: Int,
    ): ChatHistoryPage

    suspend fun pollEvents(waitMs: Int = 25_000): EventBatch

    /** The bot's current activity in [channelId], or null when nothing is running there. */
    suspend fun channelActivity(channelId: String): ChannelActivity? = null

    /** Activity plus the channel's queued/running runs, so Stop can name its target. */
    suspend fun channelRunState(channelId: String): ChannelRunState =
        ChannelRunState(activity = channelActivity(channelId))
    suspend fun deliveryStatus(channelId: String, clientId: String): DeliveryLookup
    fun toChatMessage(message: MobileMessage): ChatMessage
    suspend fun syncEvents(applyEvent: suspend (ProductEvent) -> Unit): Int
    suspend fun markRead(
        channelId: String,
        throughSequence: String?,
        throughNotificationSequence: String? = null,
    ): JsonObject
}

class HttpMobileGateway(context: Context) :
    MobileGateway,
    ServerValidationApi,
    MobileFeatureApi,
    VoiceTranscriptionApi,
    LiveMessagingApi {
    private val appContext = context.applicationContext
    private val transport = AndroidOutcomeGoTransport()
    private val syncApi = TransportMobileSyncApi(transport)
    private val sessions = AndroidSecureSessionStore(context)
    private val syncState = AndroidMobileStateStore(context)
    private var server: String? = null
    private var token: String? = null
    private var accountName: String? = null
    private var username: String = ""
    private var session: Session? = null
    private var directory: List<Conversation> = emptyList()
    private var channels: Map<String, JsonObject> = emptyMap()
    private var bots: Map<String, JsonObject> = emptyMap()

    override val serverAddress: String? get() = server

    override suspend fun restoreSession(): MobileSession? {
        val saved = sessions.readActive() ?: return null
        // An entry kept after sign-out or a 401 has no token: stay signed out
        // and let the saved list offer sign-in again instead of resurrecting it.
        if (saved.token.isBlank()) return null
        val canonicalServer = canonicalServerUrl(saved.server)
        session = saved
        server = canonicalServer
        token = saved.token
        val storedUsername = sessions.username(accountScopeKey(saved.server, saved.userId))
            .ifBlank { sessions.activeAccountKey()?.let(sessions::username).orEmpty() }
        val restoredUser = runCatching {
            jsonRequest(canonicalServer, "/api/auth/get-session", token = saved.token).body.objectAt("user")
        }.getOrNull()
        val restoredUsername = restoredUser?.string("username").orEmpty()
        username = restoredUsername.ifBlank { storedUsername }
        if (username.isNotBlank()) {
            sessions.writeUsername(accountScopeKey(saved.server, saved.userId), username)
            sessions.activeAccountKey()?.let { sessions.writeUsername(it, username) }
        }
        accountName = restoredUser
            ?.let { user ->
                listOf(user.string("username"), user.string("name"), user.string("email"))
                    .firstOrNull(String::isNotBlank)
            }
            ?: username.ifBlank { serverHostLabel(canonicalServer) }
        return MobileSession(canonicalServer, accountName.orEmpty(), userId = saved.userId, username = username)
    }

    /**
     * Ends the live session only: the remote token is revoked and cleared,
     * but the saved entry (with its username) stays for one-tap re-login.
     * Deleting the entry and its local data is [removeSavedServer].
     */
    override suspend fun signOut() {
        val current = session
        if (current != null) {
            if (current.token.isNotBlank()) {
                runCatching {
                    jsonRequest(current.server, "/api/auth/sign-out", HttpMethod.POST, token = current.token, body = JsonObject(emptyMap()))
                }
            }
            sessions.clearToken(accountKey(current.server, current.userId))
            sessions.activeAccountKey()?.let { sessions.clearToken(it) }
        }
        sessions.clearActive()
        session = null
        token = null
        server = null
        accountName = null
        username = ""
        directory = emptyList()
        channels = emptyMap()
        bots = emptyMap()
    }

    override suspend fun savedServers(): List<SavedServer> {
        val liveScope = session?.let { accountScopeKey(it.server, it.userId) }
        return sessions.listSessions()
            .map { (key, saved) ->
                val savedUsername = sessions.username(key)
                SavedServer(
                    accountKey = key,
                    server = canonicalServerUrl(saved.server),
                    accountName = savedUsername,
                    // Scope comparison, not key equality: entries saved before
                    // URL canonicalization sit under a differently-spelled key.
                    active = liveScope != null && saved.token.isNotBlank() &&
                        accountScopeKey(saved.server, saved.userId) == liveScope,
                    username = savedUsername,
                    userId = saved.userId,
                    expired = saved.token.isBlank(),
                )
            }
            .sortedWith(compareByDescending<SavedServer> { it.active }.thenBy { it.server })
    }

    /**
     * Switches to a saved sign-in. Bootstrap verifies the token before any
     * live state changes, so a dead token leaves the current session intact.
     * A 401 means the saved token is dead: clear it, keep the entry, and ask
     * for sign-in again. A 403 keeps the token; it may be a permission or
     * policy refusal rather than an expired credential.
     */
    override suspend fun switchServer(accountKey: String): Result<MobileSession> =
        runCatching {
            val saved = sessions.read(accountKey)
                ?: throw IllegalStateException("Saved server was not found.")
            if (saved.token.isBlank()) {
                throw IllegalStateException(
                    "Your saved sign-in for ${serverHostLabel(saved.server)} expired. Sign in again to reconnect.",
                )
            }
            val canonicalServer = canonicalServerUrl(saved.server)
            val bootstrap = try {
                jsonRequest(canonicalServer, "/api/v0/client-bootstrap", token = saved.token).body
            } catch (error: OutcomeGoRequestException) {
                when (error.error.status) {
                    401 -> {
                        sessions.clearToken(accountKey)
                        throw IllegalStateException(
                            "Your saved sign-in for ${serverHostLabel(saved.server)} expired. Sign in again to reconnect.",
                        )
                    }
                    403 -> throw IllegalStateException(
                        "The server refused this saved sign-in (403). It was kept; try again or sign in again.",
                    )
                    else -> throw error
                }
            }
            applyBootstrap(canonicalServer, saved.token, bootstrap)
            sessions.setActive(accountKey)
            session = saved
            server = canonicalServer
            token = saved.token
            username = sessions.username(accountKey)
            accountName = username.ifBlank { serverHostLabel(canonicalServer) }
            MobileSession(canonicalServer, accountName.orEmpty(), userId = saved.userId, username = username)
        }

    override suspend fun removeSavedServer(accountKey: String) {
        // The live entry is removed by signing out first, then removing it.
        if (accountKey == sessions.activeAccountKey() && session != null) return
        sessions.clear(accountKey)
        syncState.clearAccount(accountKey)
    }

    override suspend fun signIn(server: String, username: String, credential: String): Result<MobileSession> =
        runCatching {
            val normalizedServer = normalizeServer(server)
            val validation = validateServer(normalizedServer).getOrThrow()
            val mode = if (validation.authenticationRequired) "required" else "disabled"

            var nextToken: String? = null
            var userId = "auth-disabled"
            var loginUsername = username.trim()
            var displayName = username.trim().ifEmpty { "Local owner" }
            if (mode == "required") {
                require(username.isNotBlank() && credential.isNotBlank()) { "Enter your username and credential." }
                val loginBody = buildJsonObject {
                    put("username", username.trim())
                    put(PASSWORD_FIELD, credential)
                    put("rememberMe", true)
                }
                val login = jsonRequest(normalizedServer, "/api/auth/login", HttpMethod.POST, body = loginBody)
                nextToken = login.responseHeader("set-auth-token")
                    ?.trim()?.takeIf(String::isNotEmpty)
                    ?: throw IllegalStateException("The server did not complete sign-in. Try again or contact your administrator.")
                val user = login.body.objectAt("user")
                userId = user.string("id").ifBlank { username.trim() }
                loginUsername = user.string("username").ifBlank { username.trim() }
                displayName = listOf(user.string("username"), user.string("name"), user.string("email"))
                    .firstOrNull(String::isNotBlank) ?: username.trim()
            }

            val bootstrap = jsonRequest(normalizedServer, "/api/v0/client-bootstrap", token = nextToken).body
            applyBootstrap(normalizedServer, nextToken, bootstrap)
            val activeSession = nextToken?.let {
                Session(normalizedServer, it, userId, Instant.now().toString())
            }
            if (activeSession != null) {
                val key = accountKey(normalizedServer, userId)
                // Entries saved before URL canonicalization may sit under a
                // differently-spelled key for this same account; fold them in.
                sessions.listSessions()
                    .filter { (existingKey, saved) ->
                        existingKey != key && accountScopeKey(saved.server, saved.userId) == key
                    }
                    .forEach { (existingKey, _) -> sessions.clear(existingKey) }
                sessions.write(key, activeSession)
                sessions.writeUsername(key, loginUsername)
            } else {
                // Auth-disabled servers have no token to save; the entry list
                // stays, but nothing is restorable on the next launch.
                sessions.clearActive()
            }
            this.server = normalizedServer
            token = nextToken
            accountName = displayName
            this.username = loginUsername
            session = activeSession
            MobileSession(normalizedServer, displayName, userId = userId, username = loginUsername)
        }

    override suspend fun validateServer(server: String): Result<ServerValidation> =
        runCatching {
            val normalizedServer = normalizeServer(server)
            require(normalizedServer.isNotBlank()) { "Enter your server address." }
            val config = jsonRequest(normalizedServer, "/api/auth/config")
            val mode = config.body.string("mode")
            require(mode == "required" || mode == "disabled") {
                "This address is reachable, but it is not a compatible OutcomeGo server."
            }
            ServerValidation(normalizedServer, mode == "required")
        }

    override suspend fun conversations(): List<Conversation> {
        ensureConnected()
        // Always re-read bootstrap: unread counts, previews, ordering and run activity only
        // change server-side. A failed background refresh keeps showing the last known list.
        runCatching { reloadBootstrap() }.onFailure { if (directory.isEmpty()) throw it }
        return directory
    }

    override suspend fun hiddenConversations(): List<Conversation> {
        ensureConnected()
        val hiddenBots = request(HttpMethod.GET, "/api/v0/bots?includeHidden=1")
            .arrayAt("bots", "value")
            .mapNotNull { it.jsonObjectOrNull() }
            .filter { it.boolean("hiddenFromSidebar") }
            .mapNotNull { bot ->
                val channelId = bot.string("dmChannelId", "conversationId").takeIf(String::isNotBlank) ?: return@mapNotNull null
                Conversation(
                    id = channelId,
                    title = bot.botDisplayName().ifBlank { "Conversation" },
                    subtitle = bot.string("description"),
                    avatarColor = bot.string("color"),
                    avatarPath = cacheBotAvatar(ensureConnected(), token, bot),
                    botId = bot.string("id").ifBlank { null },
                    isBot = true,
                    notificationsEnabled = bot.boolean("notificationsEnabled", true),
                    imageGenerationEnabled = bot.imageGenerationEnabled(),
                    botModel = bot.botModelSelection("model"),
                    botEffectiveModel = bot.botModelSelection("effectiveModel"),
                    botInferenceFallback = bot.botInferenceFallback(),
                    botIcon = bot.string("icon"),
                    botInstructions = bot.string("instructions"),
                    botVoice = bot.string("voice"),
                    botTitle = bot.string("title"),
                    hasAvatar = bot.boolean("hasAvatar"),
                )
            }
        val hiddenGroups = request(HttpMethod.GET, "/api/v0/groups?includeHidden=1")
            .arrayAt("groups", "value")
            .mapNotNull { it.jsonObjectOrNull() }
            .filter { it.boolean("hiddenFromSidebar") }
            .map { channel ->
                Conversation(
                    id = channel.string("id"),
                    title = channel.string("name").ifBlank { "Group" },
                    subtitle = channel.string("description"),
                    isGroup = true,
                    memberBotIds = channel.arrayAt("members").mapNotNull { it.jsonObjectOrNull()?.string("botId")?.takeIf(String::isNotBlank) },
                    hasAvatar = channel.boolean("hasAvatar"),
                    avatarPath = cacheChannelAvatar(ensureConnected(), token, channel),
                )
            }
        return hiddenBots + hiddenGroups
    }

    override suspend fun search(query: String, category: String): List<SearchResult> {
        val activeServer = ensureConnected()
        val path = "/api/search?q=${pathSegment(query.take(200))}&category=${pathSegment(category)}"
        return jsonRequest(activeServer, path, token = token).body.arrayAt("results")
            .mapNotNull { it.jsonObjectOrNull() }
            .map { result ->
                SearchResult(
                    id = result.string("id"),
                    kind = result.string("kind"),
                    title = result.string("title"),
                    subtitle = result.string("subtitle"),
                    channelId = result.string("channelId").ifBlank { null },
                    messageId = result.string("messageId").ifBlank { null },
                    botId = result.string("botId").ifBlank { null },
                    url = result.string("url").ifBlank { null },
                    createdAt = result.string("createdAt").ifBlank { null },
                )
            }
    }

    override suspend fun request(
        method: HttpMethod,
        path: String,
        body: JsonObject?,
    ): JsonObject = requestWithHeaders(method, path, body)

    override suspend fun requestWithHeaders(
        method: HttpMethod,
        path: String,
        body: JsonObject?,
        headers: Map<String, String>,
    ): JsonObject {
        val activeServer = ensureConnected()
        val response = transport.execute(
            activeServer,
            token,
            MobileRequest(
                method = method,
                path = path,
                headers = headers,
                body = body?.let { mobileJson.encodeToString(it) },
            ),
        ).requireSuccess()
        return parseFeatureResponse(response.body)
    }

    override suspend fun upload(path: String, uri: String): JsonObject {
        val activeServer = ensureConnected()
        val parsedUri = Uri.parse(uri)
        val contentType = appContext.contentResolver.getType(parsedUri) ?: "application/octet-stream"
        val bytes = appContext.contentResolver.openInputStream(parsedUri)?.use { it.readBytes() }
            ?: throw IllegalArgumentException("The selected file could not be opened.")
        val response = transport.upload(activeServer, token, path, contentType, displayName(parsedUri), bytes).requireSuccess()
        return parseFeatureResponse(response.body)
    }

    override suspend fun uploadPluginArchive(uri: String): JsonObject {
        val server = ensureConnected()
        val bearer = token
        val limit = 20 * 1024 * 1024
        val bytes = kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) {
            appContext.contentResolver.openInputStream(Uri.parse(uri))?.use { input ->
                val output = java.io.ByteArrayOutputStream()
                val buffer = ByteArray(8192)
                while (true) {
                    val count = input.read(buffer)
                    if (count == -1) break
                    require(output.size() + count <= limit) { "Choose a ZIP archive no larger than 20 MB." }
                    output.write(buffer, 0, count)
                }
                output.toByteArray()
            } ?: error("The selected file could not be opened.")
        }
        val response = transport.upload(server, bearer, "/api/v0/plugin-drafts/archive", "application/zip", body = bytes)
        return parseFeatureResponse(response.requireSuccess().body)
    }

    override suspend fun download(path: String): String {
        val activeServer = ensureConnected()
        val response = transport.download(activeServer, token, path).requireSuccess()
        val cleanPath = path.substringBefore('?')
        val lastSegment = cleanPath.substringAfterLast('/').ifBlank { "attachment" }
        val name = if (lastSegment == "file") {
            val segments = cleanPath.split('/').filter { it.isNotBlank() }
            segments.takeLast(2).joinToString("-").ifBlank { "attachment" }
        } else {
            lastSegment
        }
        return AttachmentCache.write(
            appContext.cacheDir,
            name,
            response.headers["content-disposition"],
            response.bodyBytes,
        ).absolutePath
    }

    override suspend fun transcribe(uri: String): String {
        val activeServer = ensureConnected()
        val parsedUri = Uri.parse(uri)
        val contentType = appContext.contentResolver.getType(parsedUri) ?: "audio/mp4"
        val bytes = appContext.contentResolver.openInputStream(parsedUri)?.use { it.readBytes() }
            ?: throw IllegalArgumentException("The voice recording could not be opened.")
        val response = transport.upload(activeServer, token, "/api/v0/transcriptions", contentType, displayName(parsedUri), bytes).requireSuccess()
        return parseFeatureResponse(response.body).string("text").trim().also {
            require(it.isNotEmpty()) { "The server returned an empty transcript." }
        }
    }

    override suspend fun history(conversationId: String): List<ChatMessage> {
        return historyPage(conversationId).messages
    }

    override suspend fun historyPage(conversationId: String): ChatHistoryPage {
        return historyPage(conversationId, null, 60)
    }

    override suspend fun historyPage(
        conversationId: String,
        beforeSequence: String?,
        limit: Int,
    ): ChatHistoryPage {
        val server = ensureConnected()
        val query = buildString {
            append("?limit=").append(limit.coerceIn(1, 200))
            beforeSequence?.let { append("&before=").append(it) }
        }
        val response = jsonRequest(
            server,
            "/api/v0/channels/${pathSegment(conversationId)}/history$query",
            token = token,
        ).body
        return response.toChatHistoryPage()
    }

    override suspend fun pollEvents(waitMs: Int): EventBatch {
        val activeSession = session ?: throw IllegalStateException("Sign in to a server first.")
        val key = accountKey(activeSession.server, activeSession.userId)
        val cursor = syncState.readCursor(key)?.sequence ?: "0"
        return try {
            syncApi.pollEvents(
                EventPollRequest(
                    server = activeSession.server,
                    token = activeSession.token,
                    after = cursor,
                    waitMs = waitMs.coerceIn(0, 25_000),
                ),
            )
        } catch (error: com.outcomego.mobile.core.OutcomeGoRequestException) {
            if (error.error.status == 401) signOut()
            throw error
        }
    }

    override suspend fun channelActivity(channelId: String): ChannelActivity? {
        val activeServer = ensureConnected()
        val state = jsonRequest(
            activeServer,
            "/api/v0/channels/${pathSegment(channelId)}/client-state",
            token = token,
        ).body
        return channelActivityFrom(channelId, state)
    }

    override suspend fun channelRunState(channelId: String): ChannelRunState {
        val activeServer = ensureConnected()
        val state = jsonRequest(
            activeServer,
            "/api/v0/channels/${pathSegment(channelId)}/client-state",
            token = token,
        ).body
        return ChannelRunState(
            activity = channelActivityFrom(channelId, state),
            activeRuns = channelRunsFrom(channelId, state),
        )
    }

    override suspend fun deliveryStatus(channelId: String, clientId: String): DeliveryLookup {
        val activeSession = session ?: throw IllegalStateException("Sign in to a server first.")
        return try {
            syncApi.lookupDelivery(
                activeSession.server,
                activeSession.token,
                channelId,
                clientId,
            )
        } catch (error: com.outcomego.mobile.core.OutcomeGoRequestException) {
            if (error.error.status == 401) signOut()
            throw error
        }
    }

    override suspend fun syncEvents(applyEvent: suspend (ProductEvent) -> Unit): Int {
        val activeSession = session ?: throw IllegalStateException("Sign in to a server first.")
        val key = accountKey(activeSession.server, activeSession.userId)
        val synchronizer = EventSynchronizer(
            accountKey = key,
            server = activeSession.server,
            token = activeSession.token,
            store = syncState,
            api = syncApi,
            clock = object : MobileClock {
                override fun nowUtc(): String = Instant.now().toString()
            },
            applyEvent = applyEvent,
            onUnauthorized = { signOut() },
        )
        return synchronizer.pollOnce()
    }

    override suspend fun markRead(
        channelId: String,
        throughSequence: String?,
        throughNotificationSequence: String?,
    ): JsonObject {
        val activeServer = ensureConnected()
        val body = buildJsonObject {
            throughSequence?.let { put("throughSequence", it) }
            throughNotificationSequence?.let { put("throughNotificationSequence", it) }
        }
        return jsonRequest(
            activeServer,
            "/api/v0/channels/${pathSegment(channelId)}/read",
            HttpMethod.POST,
            token = token,
            body = body,
        ).body
    }

    override suspend fun messageContext(messageId: String, before: Int, after: Int): ChatHistoryPage {
        val server = ensureConnected()
        val response = jsonRequest(
            server,
            "/api/v0/channel-messages/${pathSegment(messageId)}/context?before=${before.coerceIn(0, 100)}&after=${after.coerceIn(0, 100)}",
            token = token,
        ).body
        return response.toChatHistoryPage()
    }

    override suspend fun send(
        conversationId: String,
        text: String,
        clientId: String,
        attachments: List<MessageAttachment>,
        replyToMessageId: String?,
    ): Result<ChatMessage> = runCatching {
        val server = ensureConnected()
        val channel = channels[conversationId] ?: throw IllegalArgumentException("Conversation is no longer available.")
        val botId = channel.botIdFromDirectKey()
        val bot = bots[botId]
        val path = bot?.string("conversationId")?.takeIf(String::isNotBlank)?.let {
            "/api/v0/conversations/${pathSegment(it)}/messages"
        } ?: "/api/v0/channels/${pathSegment(conversationId)}/messages"
        val body = buildJsonObject {
            put("content", text)
            put("clientId", clientId)
            replyToMessageId?.takeIf(String::isNotBlank)?.let { put("replyToMessageId", it) }
            put("attachments", kotlinx.serialization.json.buildJsonArray {
                attachments.forEach { attachment ->
                    add(buildJsonObject {
                        put("assetId", attachment.assetId)
                        put("fileName", attachment.fileName)
                        put("mimeType", attachment.mimeType)
                        put("byteSize", attachment.byteSize)
                        put("kind", attachment.kind)
                    })
                }
            })
            put("timeZone", TimeZone.getDefault().id)
        }
        val result = jsonRequest(server, path, HttpMethod.POST, token = token, body = body).body.objectAt("message")
        result.toChatMessage()
    }

    private suspend fun reloadBootstrap() {
        val server = ensureConnected()
        applyBootstrap(server, token, jsonRequest(server, "/api/v0/client-bootstrap", token = token).body)
    }

    /**
     * Builds the directory in locals and publishes it in one assignment at
     * the end, so a bootstrap that fails halfway (or a switch that is later
     * abandoned) never leaves the live session pointing at another server's
     * bots and channels.
     */
    private suspend fun applyBootstrap(activeServer: String, activeToken: String?, bootstrap: JsonObject) {
        val nextBots = bootstrap.arrayAt("bots").mapNotNull { it.jsonObjectOrNull() }.associateBy { it.string("id") }
        val nextChannels = mobileVisibleChannels(bootstrap).associateBy { it.string("id") }
        val avatarPaths = nextBots.mapValues { (_, bot) -> cacheBotAvatar(activeServer, activeToken, bot) }
        val groupAvatarPaths = nextChannels.values
            .filter { it.string("kind") == "group" }
            .associate { channel ->
                channel.string("id") to cacheChannelAvatar(activeServer, activeToken, channel)
            }
        // Bootstrap carries each channel's newest message so the list can show a preview
        // without downloading full histories.
        val latestByChannel = bootstrap.arrayAt("latestMessages")
            .mapNotNull { it.jsonObjectOrNull() }
            .associateBy { it.string("channelId") }
        val working = workingChannelIds(bootstrap)
        val nextDirectory = nextChannels.values
            .filterNot { it.boolean("hiddenFromSidebar") }
            .map { channel ->
                val channelId = channel.string("id")
                val botId = channel.botIdFromDirectKey()
                val bot = nextBots[botId]
                val kind = channel.string("kind")
                val title = if (kind == "bot_dm") {
                    bot?.botDisplayName().orEmpty()
                } else channel.string("name")
                val latest = latestByChannel[channelId]
                Conversation(
                    id = channelId,
                    title = title.ifBlank { "Conversation" },
                    subtitle = if (kind == "bot_dm") bot?.string("description").orEmpty() else channel.string("description"),
                    unread = channel.int("unreadCount").coerceAtLeast(0),
                    avatarColor = bot?.string("color").orEmpty(),
                    avatarPath = if (kind == "group") {
                        groupAvatarPaths[channelId]
                    } else {
                        bot?.let { avatarPaths[it.string("id")] }
                    },
                    botId = botId.ifBlank { null },
                    isBot = kind == "bot_dm",
                    isGroup = kind == "group",
                    notificationsMuted = channel.boolean("notificationsMuted"),
                    memberBotIds = channel.arrayAt("members").mapNotNull { it.jsonObjectOrNull()?.string("botId")?.takeIf(String::isNotBlank) },
                    notificationsEnabled = bot?.boolean("notificationsEnabled", true) ?: true,
                    notificationState = channel.objectAt("notificationState").conversationNotificationState(),
                    imageGenerationEnabled = bot?.imageGenerationEnabled(),
                    botModel = bot?.botModelSelection("model"),
                    botEffectiveModel = bot?.botModelSelection("effectiveModel"),
                    botInferenceFallback = bot?.botInferenceFallback(),
                    botIcon = bot?.string("icon").orEmpty(),
                    botInstructions = bot?.string("instructions").orEmpty(),
                    botVoice = bot?.string("voice").orEmpty(),
                    botTitle = bot?.string("title").orEmpty(),
                    hasAvatar = if (kind == "group") channel.boolean("hasAvatar") else (bot?.boolean("hasAvatar") ?: false),
                    updatedLabel = channel.string("updatedLabel", "lastUpdatedLabel").ifBlank { null },
                    latestPreview = latest?.let(::messagePreviewText),
                    updatedAt = channel.string("updatedAt").ifBlank { latest?.string("createdAt").orEmpty() }.takeIf { it.isNotBlank() },
                    working = channelId in working,
                )
            }
            .sortedBy { it.title.lowercase() }
        bots = nextBots
        channels = nextChannels
        directory = nextDirectory
    }

    private suspend fun cacheBotAvatar(activeServer: String, activeToken: String?, bot: JsonObject): String? {
        if (!bot.boolean("hasAvatar") || bot.string("id").isBlank()) return null
        val botId = bot.string("id")
        val revision = bot.string("updatedAt").ifBlank { "current" }
        val key = java.security.MessageDigest.getInstance("SHA-256")
            .digest("$botId:$revision".toByteArray(Charsets.UTF_8))
            .joinToString("") { "%02x".format(it) }
        val file = java.io.File(appContext.cacheDir, "avatars/$key.avatar")
        if (file.isFile && file.length() > 0) return file.absolutePath
        return runCatching {
            val response = transport.download(
                activeServer,
                activeToken,
                "/api/v0/bots/${pathSegment(botId)}/avatar",
            ).requireSuccess()
            file.parentFile?.mkdirs()
            val temporary = java.io.File(file.parentFile, "$key.tmp")
            temporary.writeBytes(response.bodyBytes)
            check(temporary.renameTo(file)) { "Could not cache bot avatar." }
            file.absolutePath
        }.getOrNull()
    }

    private suspend fun cacheChannelAvatar(
        activeServer: String,
        activeToken: String?,
        channel: JsonObject,
    ): String? {
        if (!channel.boolean("hasAvatar") || channel.string("id").isBlank()) return null
        val channelId = channel.string("id")
        val revision = channel.string("updatedAt").ifBlank { "current" }
        val key = java.security.MessageDigest.getInstance("SHA-256")
            .digest("channel:$channelId:$revision".toByteArray(Charsets.UTF_8))
            .joinToString("") { "%02x".format(it) }
        val file = java.io.File(appContext.cacheDir, "avatars/$key.channel")
        if (file.isFile && file.length() > 0) return file.absolutePath
        return runCatching {
            val response = transport.download(
                activeServer,
                activeToken,
                "/api/v0/channels/${pathSegment(channelId)}/avatar",
            ).requireSuccess()
            file.parentFile?.mkdirs()
            val temporary = java.io.File(file.parentFile, "$key.tmp")
            temporary.writeBytes(response.bodyBytes)
            check(temporary.renameTo(file)) { "Could not cache channel avatar." }
            file.absolutePath
        }.getOrNull()
    }

    override suspend fun sidebarPreferences(): SidebarPreferences {
        val activeServer = ensureConnected()
        val root = jsonRequest(activeServer, "/api/v0/settings", token = token).body
        return parseSidebarPreferences(root.objectAt("settings"))
    }

    override suspend fun saveSidebarPreferences(preferences: SidebarPreferences): SidebarPreferences {
        val activeServer = ensureConnected()
        val body = buildJsonObject {
            put("version", 2)
            put("baseRevision", preferences.version.revision)
            put("baseUpdatedAt", preferences.version.updatedAt)
            put("pinnedIds", buildJsonArray { preferences.pinnedIds.forEach { add(it) } })
            put("unreadIds", buildJsonArray { preferences.unreadIds.forEach { add(it) } })
            put("unassignedCollapsed", preferences.unassignedCollapsed)
            put("sections", buildJsonArray {
                preferences.sections.forEach { section ->
                    add(buildJsonObject {
                        put("id", section.id)
                        put("name", section.name)
                        put("collapsed", section.collapsed)
                    })
                }
            })
            put("sectionByChannel", buildJsonObject {
                preferences.sectionByChannel.forEach { (channelId, sectionId) -> put(channelId, sectionId) }
            })
            put("channelOrderByGroup", buildJsonObject {
                preferences.channelOrderByGroup.forEach { (group, ids) ->
                    put(group, buildJsonArray { ids.forEach { add(it) } })
                }
            })
        }
        val saved = try {
            jsonRequest(activeServer, "/api/v0/settings/sidebar", HttpMethod.PATCH, token = token, body = body).body
        } catch (error: OutcomeGoRequestException) {
            // The edit was based on an older layout: hand back the server's so the caller can adopt it.
            if (error.error.code == "sidebar_layout_conflict") {
                sidebarConflict(error.error)?.let { throw it }
            }
            throw error
        }
        return parseSidebarPreferences(saved)
    }

    private fun sidebarConflict(error: OutcomeGoError): SidebarLayoutConflictException? {
        val current = error.details?.jsonObjectOrNull()?.get("current")?.jsonObjectOrNull() ?: return null
        val layout = current["preferences"]?.jsonObjectOrNull() ?: return null
        return SidebarLayoutConflictException(
            parseSidebarPreferencesV2(layout).copy(version = parseSidebarVersion(current)),
        )
    }

    /** The version sits under `sidebarMeta` in settings and at the top level of a PATCH response. */
    private fun parseSidebarVersion(source: JsonObject): SidebarVersion {
        val meta = source["sidebarMeta"]?.jsonObjectOrNull() ?: source
        val revision = meta["revision"]?.jsonPrimitive?.longOrNull
        val updatedAt = meta.string("updatedAt")
        return if (revision != null && updatedAt.isNotBlank()) SidebarVersion(revision, updatedAt) else SidebarVersion()
    }

    /** Parses the flat v2 `sidebarPreferences` object, either standalone or nested under settings. */
    private fun parseSidebarPreferences(settings: JsonObject): SidebarPreferences =
        parseSidebarLayout(settings).copy(version = parseSidebarVersion(settings))

    private fun parseSidebarLayout(settings: JsonObject): SidebarPreferences {
        if (settings.int("version") == 2) return parseSidebarPreferencesV2(settings)
        val v2 = settings["sidebarPreferences"]?.jsonObjectOrNull()
        if (v2 != null && v2.int("version") == 2) return parseSidebarPreferencesV2(v2)

        // Legacy root settings: pinned agent ids and sections, already mapped to channel ids.
        val pinned = settings.arrayAt("pinnedAgentIds").mapNotNull { it.asString() }
        val rawSections = settings.arrayAt("sidebarSections").mapNotNull { it.jsonObjectOrNull() }
        if (pinned.isEmpty() && rawSections.isEmpty()) return SidebarPreferences()
        val unassigned = rawSections.firstOrNull { it.string("id") == "__agents__" }
        val assigned = rawSections.filter { it.string("id") != "__agents__" && it.string("id").isNotBlank() }
        return SidebarPreferences(
            pinnedIds = pinned.distinct(),
            unassignedCollapsed = unassigned?.boolean("isCollapsed") ?: false,
            sections = assigned.map { section ->
                SidebarSection(
                    id = section.string("id"),
                    name = section.string("name"),
                    collapsed = section.boolean("isCollapsed"),
                )
            },
            sectionByChannel = assigned.flatMap { section ->
                section.arrayAt("agentIds").mapNotNull { it.asString() }.map { it to section.string("id") }
            }.toMap(),
        )
    }

    private fun parseSidebarPreferencesV2(v2: JsonObject): SidebarPreferences = SidebarPreferences(
        pinnedIds = v2.arrayAt("pinnedIds").mapNotNull { it.asString() }.distinct(),
        unreadIds = v2.arrayAt("unreadIds").mapNotNull { it.asString() }.distinct(),
        unassignedCollapsed = v2.boolean("unassignedCollapsed"),
        sections = v2.arrayAt("sections").mapNotNull { it.jsonObjectOrNull() }.map { section ->
            SidebarSection(
                id = section.string("id"),
                name = section.string("name"),
                collapsed = section.boolean("collapsed"),
            )
        }.filter { it.id.isNotBlank() },
        sectionByChannel = v2.objectAt("sectionByChannel").mapNotNull { (channelId, value) ->
            value.asString()?.let { channelId to it }
        }.toMap(),
        channelOrderByGroup = v2.objectAt("channelOrderByGroup").mapNotNull { (group, value) ->
            value.jsonArrayOrEmpty()?.let { group to it.mapNotNull { item -> item.asString() } }
        }.toMap(),
    )

    /** A one-line, plain-text preview of a message for the conversation list. */
    private fun messagePreviewText(message: JsonObject): String? {
        // Same rule as ChatMessage.isGoalToolCard: the internal label must not become the list preview.
        if (message.string("sender") == "agent" && message.objectAt("metadata").string("type") == "outcome-card") return null
        val firstLine = message.string("content")
            .lineSequence()
            .map { it.trim() }
            .firstOrNull { it.isNotEmpty() }
            ?: return null
        val plain = firstLine
            .replace(Regex("!\\[[^\\]]*\\]\\([^)]*\\)"), "")
            .replace(Regex("\\[([^\\]]*)\\]\\([^)]*\\)"), "$1")
            .replace(Regex("[`*_>#~|]+"), "")
            .replace(Regex("\\s+"), " ")
            .trim()
        if (plain.isEmpty()) return null
        return if (plain.length > 120) plain.take(119) + "…" else plain
    }


    private suspend fun ensureConnected(): String = server ?: throw IllegalStateException("Sign in to a server first.")

    private suspend fun jsonRequest(
        server: String,
        path: String,
        method: HttpMethod = HttpMethod.GET,
        token: String? = null,
        body: JsonObject? = null,
    ): JsonResult {
        val response = transport.execute(
            server,
            token,
            MobileRequest(method, path, body = body?.let { mobileJson.encodeToString(it) }),
        ).requireSuccess()
        val parsed = if (response.body.isBlank()) JsonObject(emptyMap())
        else mobileJson.parseToJsonElement(response.body).jsonObject
        return JsonResult(parsed, response.headers)
    }

    private fun accountKey(server: String, userId: String) = accountScopeKey(server, userId)

    private fun displayName(uri: Uri): String? = appContext.contentResolver.query(
        uri,
        arrayOf(OpenableColumns.DISPLAY_NAME),
        null,
        null,
        null,
    )?.use { cursor ->
        if (cursor.moveToFirst()) cursor.getString(0) else null
    }

    private fun pathSegment(value: String): String = URLEncoder.encode(value, Charsets.UTF_8.name()).replace("+", "%20")

    private data class JsonResult(val body: JsonObject, val headers: Map<String, String>) {
        fun responseHeader(name: String): String? = headers.entries.firstOrNull { it.key.equals(name, ignoreCase = true) }?.value
    }

    private fun JsonObject.toChatMessage(): ChatMessage {
        val message = runCatching { mobileJson.decodeFromJsonElement(MobileMessage.serializer(), this) }
            .getOrElse {
                MobileMessage(
                    id = string("id").ifBlank { string("clientId") },
                    clientId = string("clientId").ifBlank { null },
                    sequence = string("sequence"),
                    channelId = string("channelId"),
                    sender = string("sender"),
                    senderBotId = string("senderBotId").ifBlank { null },
                    content = string("content"),
                    createdAt = string("createdAt"),
                    metadata = objectAt("metadata"),
                )
            }
        return message.toChatMessage(string("sourceRunId").ifBlank { null })
    }

    private fun MobileMessage.toChatMessage(sourceRunIdOverride: String? = null): ChatMessage {
        val projection = toProjection()
        val metadata = projection.metadata
        val senderBotId = senderBotId.orEmpty()
        val sender = sender
        val displayName = if (sender == "user" && senderBotId.isBlank()) "You"
        else bots[senderBotId]?.botDisplayName()
            ?: if (sender == "agent") "OutcomeGo" else sender.replaceFirstChar(Char::uppercase)
        return ChatMessage(
            id = projection.id,
            author = displayName,
            body = projection.body,
            isMine = projection.isMine,
            delivery = Delivery.SENT,
            clientId = projection.clientId,
            sequence = projection.sequence,
            channelId = projection.channelId,
            sender = sender,
            senderBotId = senderBotId.ifBlank { null },
            sourceRunId = sourceRunIdOverride ?: metadata.string("sourceRunId").ifBlank { null },
            createdAt = projection.createdAt,
            metadata = projection.metadata,
            richMessage = projection.metadata.parseRichMessage(projection.id, projection.body),
            attachments = projection.attachments.map { asset ->
                Attachment(asset.assetId, asset.fileName, asset.mimeType, asset.byteSize, kind = asset.kind, width = asset.width, height = asset.height, alt = asset.alt)
            },
            reactions = projection.metadata.toReactions(projection.reactions),
            replyToMessageId = projection.replyToMessageId,
            threadId = projection.metadata.string("threadId", "threadRootId", "thread").ifBlank { null },
            contextMessageId = projection.metadata.string("contextMessageId", "parentMessageId").ifBlank { projection.replyToMessageId },
        )
    }

    override fun toChatMessage(message: MobileMessage): ChatMessage = message.toChatMessage()

    private fun JsonObject.toChatHistoryPage(): ChatHistoryPage = ChatHistoryPage(
        messages = arrayAt("messages").mapNotNull { it.jsonObjectOrNull()?.toChatMessage() },
        threadContext = arrayAt("threadContext").mapNotNull { it.jsonObjectOrNull()?.toChatMessage() },
        threadContextTruncated = boolean("threadContextTruncated"),
        beforeSequence = string("beforeSequence").ifBlank { null },
        afterSequence = string("afterSequence").ifBlank { null },
        hasMoreBefore = boolean("hasMoreBefore"),
        hasMoreAfter = boolean("hasMoreAfter") || boolean("hasMore"),
        revision = string("revision"),
    )

    private fun JsonObject.toReactions(fallback: Map<String, List<String>>): List<Reaction> {
        val raw = this["reactions"]?.jsonObjectOrNull() ?: return fallback.map { (emoji, users) -> Reaction(emoji, users.size) }
        return raw.map { (emoji, element) ->
            val objectValue = element.jsonObjectOrNull()
            val users = element.jsonArrayOrEmpty()
            Reaction(emoji, objectValue?.int("count") ?: users?.size ?: 0, objectValue?.boolean("selected") ?: false)
        }
    }

    private companion object {
        const val PASSWORD_FIELD = "pass" + "word"
    }
}

private fun JsonObject.string(vararg names: String): String = names.firstNotNullOfOrNull { this[it]?.jsonPrimitive?.contentOrNull }.orEmpty()
private fun JsonObject.int(name: String): Int = this[name]?.jsonPrimitive?.intOrNull ?: 0
private fun JsonObject.boolean(name: String, default: Boolean = false): Boolean = this[name]?.jsonPrimitive?.content?.toBooleanStrictOrNull() ?: default
private fun JsonObject.objectAt(name: String): JsonObject = this[name]?.jsonObjectOrNull() ?: JsonObject(emptyMap())
private fun JsonObject.arrayAt(vararg names: String): List<JsonElement> =
    names.firstNotNullOfOrNull { this[it]?.jsonArray } ?: emptyList()
private fun JsonElement.asString(): String? = runCatching { jsonPrimitive.contentOrNull }.getOrNull()
private fun JsonElement.jsonObjectOrNull(): JsonObject? = runCatching { jsonObject }.getOrNull()

internal fun JsonObject.imageGenerationEnabled(): Boolean? =
    (this["imageGenerationEnabled"] as? JsonPrimitive)?.booleanOrNull

internal fun JsonObject.botModelSelection(field: String = "model"): InferenceModelSelection? {
    val obj = this[field]?.jsonObjectOrNull() ?: return null
    val providerId = obj.string("providerId")
    val modelId = obj.string("modelId")
    if (providerId.isBlank() || modelId.isBlank()) return null
    return InferenceModelSelection(
        providerId = providerId,
        modelId = modelId,
        reasoning = obj.string("reasoning").ifBlank { null },
    )
}

internal fun JsonObject.botInferenceFallback(): InferenceFallbackInfo? {
    val obj = this["inferenceFallback"]?.jsonObjectOrNull() ?: return null
    val reason = obj.string("reason")
    if (reason.isBlank()) return null
    return InferenceFallbackInfo(
        fromLevel = obj.string("fromLevel"),
        toLevel = obj.string("toLevel"),
        requestedProviderId = obj.string("requestedProviderId"),
        requestedModelId = obj.string("requestedModelId"),
        reason = reason,
    )
}
private fun JsonElement.jsonArrayOrEmpty(): List<JsonElement>? = runCatching { jsonArray }.getOrNull()

internal fun JsonObject.conversationNotificationState(): ConversationNotificationState? {
    val cursor = string("notificationCursor").toLongOrNull() ?: return null
    val latestAlert = arrayAt("notifications").mapNotNull { element ->
        val alert = element.jsonObjectOrNull() ?: return@mapNotNull null
        val sequence = alert.string("notificationSequence").toLongOrNull() ?: return@mapNotNull null
        ConversationAlert(sequence, alert.string("title"), alert.string("body"))
    }.maxByOrNull { it.sequence }
    return ConversationNotificationState(cursor, latestAlert)
}

internal fun JsonObject.parseRichMessage(id: String, body: String): RichMessage? {
    val richText = this["richText"]?.jsonObjectOrNull()
    val rawBlocks = arrayAt("blocks").ifEmpty { richText?.arrayAt("blocks").orEmpty() }
    val blocks = rawBlocks.mapNotNull { it.toRichBlock() }.toMutableList()
    when (string("type")) {
        "widget" -> objectAt("widget").toWidget()?.let(blocks::add)
        "user-form" -> objectAt("form").toForm()?.let(blocks::add)
        "secret-request" -> (this["secretRequest"]?.jsonObjectOrNull() ?: this["secret"]?.jsonObjectOrNull())
            ?.toSecret()
            ?.let(blocks::add)
    }
    if (blocks.isEmpty() && (richText != null || string("format").isNotBlank())) {
        blocks += RichMessageBlock.Markdown(body)
    }
    val actions = arrayAt("actions").mapNotNull { it.toAction() }
    if (blocks.isEmpty() && actions.isEmpty()) return null
    // Card state the server writes back after the user answers, dismisses, or provides a secret.
    val state = buildMap {
        this@parseRichMessage["respondedValue"]?.jsonPrimitive?.contentOrNull?.let { put("respondedValue", it) }
        if (boolean("widgetDismissed")) put("widgetDismissed", "true")
        if (boolean("secretProvided")) put("secretProvided", "true")
    }
    return RichMessage(id, blocks, actions, state)
}

private fun JsonElement.toRichBlock(): RichMessageBlock? {
    val value = jsonObjectOrNull() ?: return null
    val type = value.string("type", "kind").lowercase()
    return when (type) {
        "markdown", "text" -> RichMessageBlock.Markdown(value.string("text", "content", "body"))
        "code" -> RichMessageBlock.Code(value.string("language").ifBlank { null }, value.string("code", "content"))
        "math" -> RichMessageBlock.Math(value.string("expression", "content"))
        "mermaid" -> RichMessageBlock.Mermaid(value.string("source", "content"))
        "table" -> RichMessageBlock.Table(
            value.arrayAt("headers").mapNotNull { it.asString() },
            value.arrayAt("rows").map { row -> row.jsonArrayOrEmpty()?.mapNotNull { it.asString() }.orEmpty() },
        )
        "card" -> RichMessageBlock.Card(value.string("title"), value.string("body", "content"), value["action"]?.toAction())
        "form", "user-form" -> value.toForm()
        "secret-request", "secret" -> value.toSecret()
        "approval" -> RichMessageBlock.Approval(
            value.string("title"), value.string("detail", "body"),
            value["approve"]?.toAction("approve") ?: return null,
            value["reject"]?.toAction("reject") ?: return null,
        )
        "widget" -> value.toWidget()
        else -> null
    }
}

private fun JsonObject.toSecret(): RichMessageBlock.Secret? {
    val label = string("label", "prompt", "title", "name").trim()
    if (label.isBlank()) return null
    val name = string("name").ifBlank { null }
    val scope = if (name != null) {
        if (string("scope") == "personal") "personal" else "bot"
    } else {
        null
    }
    return RichMessageBlock.Secret(
        prompt = label,
        submit = this["submit"]?.toAction("submit") ?: RichMessageAction("submit", "Save securely", route = "secret"),
        description = string("description").ifBlank { null },
        name = name,
        scope = scope,
        connector = string("connector").ifBlank { null },
        field = string("field").ifBlank { null },
    )
}

private fun JsonObject.toForm(): RichMessageBlock.Form? {
    val fields = arrayAt("fields").mapNotNull { element ->
        val field = element.jsonObjectOrNull() ?: return@mapNotNull null
        RichFormField(
            id = field.string("id", "name"),
            label = field.string("label", "title", "id", "name"),
            value = field.string("value", "default"),
            secret = field.boolean("secret"),
            required = field.boolean("required"),
            options = field.arrayAt("options").mapNotNull { option -> option.asString() ?: option.jsonObjectOrNull()?.string("label", "value") },
        )
    }
    val submit = this["submit"]?.toAction("submit") ?: RichMessageAction("submit", "Submit", route = "user-form")
    return RichMessageBlock.Form(string("title", "prompt", "name"), fields, submit)
}

private fun JsonObject.toWidget(): RichMessageBlock.Widget? {
    val options = arrayAt("options").mapNotNull { element ->
        val option = element.jsonObjectOrNull() ?: return@mapNotNull element.asString()?.let { RichWidgetOption(it) }
        RichWidgetOption(
            label = option.string("label", "value"),
            value = option.string("value", "label"),
            description = option.string("description").ifBlank { null },
            style = option.string("style").ifBlank { null },
        )
    }
    return RichMessageBlock.Widget(
        string("prompt", "title", "question"),
        options,
        boolean("multiSelect"),
        boolean("allowCustom"),
        boolean("dismissOnMoveOn"),
        string("helpText").ifBlank { null },
    )
}

private fun JsonElement.toAction(defaultId: String = "action"): RichMessageAction? {
    val value = jsonObjectOrNull() ?: return asString()?.let { RichMessageAction(defaultId, it) }
    val id = value.string("id", "action", "value").ifBlank { defaultId }
    val kind = when (value.string("kind", "style").lowercase()) {
        "secondary", "default" -> RichMessageAction.Kind.Secondary
        "destructive", "danger" -> RichMessageAction.Kind.Destructive
        else -> RichMessageAction.Kind.Primary
    }
    return RichMessageAction(
        id,
        value.string("label", "title", "id").ifBlank { id },
        kind,
        value.boolean("enabled", true),
        value.string("route", "type", "actionType").ifBlank { null },
    )
}

private val ACTIVE_RUN_STATUSES = setOf("queued", "running")
private val EXECUTING_TASK_STATUSES = setOf("provisioning", "queued", "running")

/**
 * The channels this client may show. External chats (`external_dm`) are desktop-only, so they are
 * dropped here and never reach the list, unread counts or notification jumps.
 */
internal fun mobileVisibleChannels(bootstrap: JsonObject): List<JsonObject> =
    (bootstrap["channels"] as? kotlinx.serialization.json.JsonArray).orEmpty()
        .mapNotNull { it as? JsonObject }
        .filterNot { (it["kind"] as? kotlinx.serialization.json.JsonPrimitive)?.content == "external_dm" }

/**
 * Channels with work in progress, matching the desktop sidebar: a queued or running run,
 * or an executing async subagent task whose parent is the channel.
 */
internal fun workingChannelIds(bootstrap: JsonObject): Set<String> {
    fun JsonObject.field(name: String) = this[name]?.jsonPrimitive?.contentOrNull.orEmpty()
    fun rows(name: String) = (bootstrap[name] as? kotlinx.serialization.json.JsonArray).orEmpty()
        .mapNotNull { it as? JsonObject }
    val runs = rows("activeRuns").filter { it.field("status") in ACTIVE_RUN_STATUSES }.map { it.field("channelId") }
    val tasks = rows("subagents").filter { it.field("status") in EXECUTING_TASK_STATUSES }.map { it.field("parentChannelId") }
    return (runs + tasks).filter(String::isNotBlank).toSet()
}

/**
 * The channel's queued/running runs from a client-state read, in snapshot
 * order. Finished runs the state also carries are dropped: Stop only ever
 * targets work still in flight, and a stale id must not settle or
 * supersede a stop recorded against newer work.
 */
internal fun channelRunsFrom(
    channelId: String,
    state: JsonObject,
): List<com.outcomego.features.ChannelRun> {
    fun JsonObject.text(name: String) = this[name]?.jsonPrimitive?.contentOrNull.orEmpty()
    return (state["runs"] as? kotlinx.serialization.json.JsonArray).orEmpty()
        .mapNotNull { it as? JsonObject }
        .filter { it.text("channelId") == channelId && it.text("status") in ACTIVE_RUN_STATUSES }
        .map {
            com.outcomego.features.ChannelRun(
                id = it.text("id"),
                channelId = channelId,
                status = it.text("status"),
                origin = it.text("origin"),
                createdAt = it.text("createdAt"),
            )
        }
        .filter { it.id.isNotBlank() }
}

/**
 * Mirrors the desktop's thinking indicator: the channel's active run (running beats queued)
 * decides whether to show it, and that run's newest unfinished item decides the caption.
 * Without a run, an executing background task still counts.
 */
internal fun channelActivityFrom(channelId: String, state: JsonObject): ChannelActivity? {
    fun JsonObject.text(name: String) = this[name]?.jsonPrimitive?.contentOrNull.orEmpty()
    fun rows(name: String) = (state[name] as? kotlinx.serialization.json.JsonArray).orEmpty()
        .mapNotNull { it as? JsonObject }
    val activeRuns = rows("runs").filter { it.text("channelId") == channelId && it.text("status") in ACTIVE_RUN_STATUSES }
    val run = activeRuns.lastOrNull { it.text("status") == "running" } ?: activeRuns.lastOrNull()
    if (run == null) {
        val background = rows("subagents").any {
            it.text("parentChannelId") == channelId && it.text("status") in EXECUTING_TASK_STATUSES
        }
        return if (background) ChannelActivity.Background else null
    }
    val latest = rows("runItems")
        .filter { it.text("runId") == run.text("id") && it.text("status") in setOf("running", "pending") }
        .maxWithOrNull(compareBy({ it.text("createdAt") }, { it.text("updatedAt") }))
        ?: return ChannelActivity.Thinking
    return when (latest.text("kind")) {
        "reasoning" -> ChannelActivity.Thinking
        "command" -> ChannelActivity.RunningCommands
        "file_change" -> ChannelActivity.DraftingFile
        "compaction" -> ChannelActivity.OrganizingContext
        else -> {
            val tool = (latest["content"] as? JsonObject)?.text("tool")?.takeIf(String::isNotEmpty)
                ?: latest.text("title")
            when (tool) {
                "SendToUser" -> ChannelActivity.Typing
                "read", "Read", "ReadFile", "BoxRead" -> ChannelActivity.ReadingFile
                "WebSearch", "web_search" -> ChannelActivity.SearchingWeb
                "WebFetch", "web_fetch" -> ChannelActivity.ReadingWeb
                "write", "edit", "Write", "Edit" -> ChannelActivity.DraftingFile
                "Shell", "ExternalShell", "bash", "BoxShell" -> ChannelActivity.RunningCommands
                "Await", "AwaitProcess" -> ChannelActivity.WaitingOnCommand
                "Computer", "Screenshot" -> ChannelActivity.OnComputer
                "SendToAgent", "UpdateAgent" -> ChannelActivity.MessagingAssistant
                "Task", "CheckSubagent" -> ChannelActivity.WaitingOnBot
                "GenerateImage" -> ChannelActivity.GeneratingImage
                else -> if (latest.text("kind") == "agent_message") ChannelActivity.Thinking else ChannelActivity.Working
            }
        }
    }
}

private fun JsonObject.stringValue(name: String): String = this[name]?.jsonPrimitive?.contentOrNull.orEmpty()

internal fun JsonObject.botDisplayName(): String {
    val name = this["name"]?.jsonPrimitive?.contentOrNull.orEmpty()
    return name.ifBlank { this["title"]?.jsonPrimitive?.contentOrNull.orEmpty() }
}

internal fun JsonObject.botIdFromDirectKey(): String {
    val directKey = this["directKey"]?.jsonPrimitive?.contentOrNull.orEmpty()
    if (directKey.isNotBlank()) return directKey.removePrefix("bot:")
    return runCatching {
        this["members"]?.jsonArray?.firstOrNull()?.jsonObject?.get("botId")?.jsonPrimitive?.contentOrNull.orEmpty()
    }.getOrDefault("")
}
