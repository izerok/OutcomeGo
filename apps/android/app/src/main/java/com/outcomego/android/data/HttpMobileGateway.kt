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
import com.outcomego.mobile.core.EndpointSpaceIntentDecision
import com.outcomego.mobile.core.EnterpriseClientCompatibilitySubject
import com.outcomego.mobile.core.EnterpriseCompatibilityRequirement
import com.outcomego.mobile.core.EnterpriseCompatibilityResult
import com.outcomego.mobile.core.EnterpriseConnectionState
import com.outcomego.mobile.core.EnterpriseHubCompatibilityPolicy
import com.outcomego.mobile.core.EnterprisePolicyState
import com.outcomego.mobile.core.HEADER_CLIENT_CAPABILITIES
import com.outcomego.mobile.core.HEADER_CLIENT_TYPE
import com.outcomego.mobile.core.HEADER_CLIENT_VERSION
import com.outcomego.mobile.core.HEADER_SPACE_INTENT
import com.outcomego.mobile.core.HttpMethod
import com.outcomego.mobile.core.DeliveryLookup
import com.outcomego.mobile.core.EventPollRequest
import com.outcomego.mobile.core.EventBatch
import com.outcomego.mobile.core.EventSynchronizer
import com.outcomego.mobile.core.MobileClock
import com.outcomego.mobile.core.MobileMessage
import com.outcomego.mobile.core.MobileRequest
import com.outcomego.mobile.core.OUTCOMEGO_SHARED_API_PROTOCOL_VERSION
import com.outcomego.mobile.core.OutcomeGoError
import com.outcomego.mobile.core.OutcomeGoRequestException
import com.outcomego.mobile.core.OutcomeGoTransport
import com.outcomego.mobile.core.ProductEvent
import com.outcomego.mobile.core.ServerKind
import com.outcomego.mobile.core.Session
import com.outcomego.mobile.core.SpaceDescriptor
import com.outcomego.mobile.core.SpaceKind
import com.outcomego.mobile.core.TransportMobileSyncApi
import com.outcomego.mobile.core.evaluateEndpointSpaceIntent
import com.outcomego.mobile.core.evaluateEnterpriseCompatibility
import com.outcomego.mobile.core.mobileJson
import com.outcomego.mobile.core.normalizeEnterpriseErrorCode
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

data class MobileBinaryResponse(
    val status: Int,
    val contentType: String?,
    val bodyBytes: ByteArray,
)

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

    suspend fun requestBinary(
        method: HttpMethod,
        path: String,
        body: JsonObject? = null,
        headers: Map<String, String> = emptyMap(),
    ): MobileBinaryResponse = throw UnsupportedOperationException("Binary requests are not available for this session.")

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

class HttpMobileGateway internal constructor(
    private val appContext: Context?,
    private val transport: OutcomeGoTransport,
    private val sessions: AndroidSecureSessionStore,
    private val syncState: AndroidMobileStateStore,
    private val clientVersionProvider: () -> String,
    private val clientCapabilitiesProvider: () -> List<String> = { ANDROID_ENTERPRISE_CLIENT_CAPABILITIES },
    private val binaryTransport: AndroidOutcomeGoTransport? = transport as? AndroidOutcomeGoTransport,
) : MobileGateway,
    ServerValidationApi,
    MobileFeatureApi,
    VoiceTranscriptionApi,
    LiveMessagingApi {

    constructor(context: Context) : this(
        appContext = context.applicationContext,
        transport = AndroidOutcomeGoTransport(
            clientVersionProvider = { resolveAndroidClientVersion(context.applicationContext) },
        ),
        sessions = AndroidSecureSessionStore(context),
        syncState = AndroidMobileStateStore(context),
        clientVersionProvider = { resolveAndroidClientVersion(context.applicationContext) },
    )

    private val syncApi = TransportMobileSyncApi(transport)
    private var server: String? = null
    private var token: String? = null
    private var accountName: String? = null
    private var username: String = ""
    private var session: Session? = null
    private var activePartitionHash: String? = null

    /**
     * Bumped whenever the active session identity changes (switch, sign-in/out, expiry).
     * In-flight work captures it so a late response or 401 from the previous space can
     * neither apply to nor expire the new space's session.
     */
    @Volatile
    private var sessionGeneration: Long = 0
    private var enterprisePausedOffline: Boolean = false
    private var directory: List<Conversation> = emptyList()
    private var channels: Map<String, JsonObject> = emptyMap()
    private var bots: Map<String, JsonObject> = emptyMap()

    override val serverAddress: String? get() = server

    override suspend fun restoreSession(): MobileSession? =
        (restoreSessionState() as? SessionRestoreResult.Restored)?.session

    override suspend fun restoreSessionState(): SessionRestoreResult {
        val saved = sessions.readActive() ?: return SessionRestoreResult.NoSession
        val partitionHash = computeSessionPartitionHash(
            spaceKind = saved.spaceKind,
            server = saved.server,
            enterpriseId = saved.enterpriseId,
            userId = saved.userId,
        )
        if (saved.token.isBlank()) {
            // Retained entry whose sign-in already expired: prefill re-login for this space.
            clearInMemorySession()
            return SessionRestoreResult.SessionExpired(
                server = saved.server,
                userId = saved.userId,
                spaceKind = saved.spaceKind,
                enterpriseName = saved.enterpriseName,
                message = "Your saved sign-in expired. Sign in again to continue.",
            )
        }
        if (!saved.isEnterprise) {
            session = saved
            server = saved.server
            token = saved.token
            accountName = saved.userId
            activePartitionHash = partitionHash
            enterprisePausedOffline = false
            syncState.migrateLegacyPersonalCursor(
                legacyKeys = listOf(legacyAccountKey(saved.server, saved.userId)),
                targetPartitionHash = partitionHash,
            )
            // Personal space remains offline-tolerant during session restore: only a
            // definitive rejection (401/403 or an empty session) expires the entry;
            // unreachable/5xx keeps the saved sign-in usable offline.
            val sessionCheck = runCatching {
                jsonRequest(
                    saved.server,
                    "/api/auth/get-session",
                    token = saved.token,
                    headers = spaceHeaders(SpaceKind.PERSONAL.wireValue),
                ).body
            }
            val definitiveRejection = sessionCheck.fold(
                onSuccess = { body ->
                    val user = body.objectAt("user")
                    listOf(user.string("id"), user.string("username"), user.string("name"))
                        .none(String::isNotBlank)
                },
                onFailure = { error ->
                    error is OutcomeGoRequestException && error.error.status in listOf(401, 403)
                },
            )
            if (definitiveRejection) {
                sessions.expire(partitionHash)
                clearInMemorySession()
                return SessionRestoreResult.SessionExpired(
                    server = saved.server,
                    userId = saved.userId,
                    spaceKind = saved.spaceKind,
                    enterpriseName = null,
                    message = "Your saved sign-in expired. Sign in again to continue.",
                )
            }
            val storedUsername = sessions.username(partitionHash)
                .ifBlank { sessions.username(accountKey(saved.server, saved.userId)) }
            username = sessionCheck.getOrNull()?.objectAt("user")?.string("username")
                .orEmpty().ifBlank { storedUsername }
            if (username.isNotBlank()) sessions.writeUsername(partitionHash, username)
            val restoredDisplayName = sessionCheck.getOrNull()
                ?.objectAt("user")
                ?.let { user ->
                    listOf(user.string("username"), user.string("name"), user.string("email"))
                        .firstOrNull(String::isNotBlank)
                }
            accountName = restoredDisplayName
                ?: username.ifBlank { serverHostLabel(saved.server) }
            return SessionRestoreResult.Restored(
                MobileSession(
                    server = saved.server,
                    accountName = accountName.orEmpty(),
                    userId = saved.userId,
                    username = username,
                    spaceKind = SpaceKind.PERSONAL.wireValue,
                    enterpriseId = null,
                    enterpriseName = null,
                    ownershipId = saved.ownershipId,
                    policyState = EnterprisePolicyState.ACTIVE.wireValue,
                    grantedCapabilities = saved.grantedCapabilities,
                    partitionHash = partitionHash,
                    connectionState = EnterpriseConnectionState.SIGNED_OUT,
                ),
            )
        }

        // Enterprise space MUST fail closed: verify Hub config, capabilities, and session authority.
        val enterpriseHeaders = spaceHeaders(SpaceKind.ENTERPRISE.wireValue)
        val probe = runCatching {
            jsonRequest(saved.server, "/api/auth/config", headers = enterpriseHeaders)
        }
        val configResult = probe.getOrElse { error ->
            return handleEnterpriseRestoreError(saved, partitionHash, error)
        }
        val serverKind = ServerKind.fromWire(configResult.body.string("serverKind")) ?: ServerKind.PERSONAL
        val descriptor = configResult.body.parseSpaceDescriptor()
        val requirement = configResult.body.parseCompatibilityRequirement()
        val effectiveEnterpriseName = descriptor?.enterpriseName?.takeIf(String::isNotBlank) ?: saved.enterpriseName
        val effectiveEnterpriseId = descriptor?.enterpriseId?.takeIf(String::isNotBlank) ?: saved.enterpriseId

        if (serverKind != ServerKind.ENTERPRISE_HUB) {
            return enterEnterprisePausedOffline(
                saved = saved,
                partitionHash = partitionHash,
                enterpriseName = effectiveEnterpriseName,
                message = "Could not verify the Enterprise Hub endpoint. Enterprise operations are paused.",
                errorCode = "enterprise_policy_unverified",
            )
        }

        val compat = evaluateEnterpriseCompatibility(
            client = EnterpriseClientCompatibilitySubject(
                version = clientVersionProvider(),
                apiProtocolVersion = OUTCOMEGO_SHARED_API_PROTOCOL_VERSION,
                capabilities = clientCapabilitiesProvider(),
            ),
            employeeInstance = null,
            hub = requirement.toHubPolicy(),
        )
        if (!compat.allowed) {
            clearInMemorySession()
            return SessionRestoreResult.EnterpriseBlockedUpgrade(
                server = saved.server,
                enterpriseName = effectiveEnterpriseName,
                compatibility = compat,
                message = upgradeBlockedMessage(compat),
            )
        }

        val sessionCheck = runCatching {
            jsonRequest(
                saved.server,
                "/api/auth/get-session",
                token = saved.token,
                headers = enterpriseHeaders,
            )
        }
        val sessionResponse = sessionCheck.getOrElse { error ->
            return handleEnterpriseRestoreError(saved, partitionHash, error, effectiveEnterpriseName)
        }

        val user = sessionResponse.body.objectAt("user")
        username = user.string("username").ifBlank { sessions.username(partitionHash) }
        if (username.isNotBlank()) sessions.writeUsername(partitionHash, username)
        val displayName = listOf(user.string("username"), user.string("name"), user.string("email"))
            .firstOrNull(String::isNotBlank) ?: saved.userId
        val remoteSpace = sessionResponse.body["spaceContext"]?.jsonObjectOrNull()
        val policyState = remoteSpace?.string("policyState")?.takeIf(String::isNotBlank)
            ?: requirement?.policyState?.takeIf(String::isNotBlank)
            ?: saved.policyState

        if (policyState == EnterprisePolicyState.REVOKED.wireValue) {
            expireEnterprisePartition(partitionHash)
            return SessionRestoreResult.EnterpriseRevoked(
                server = saved.server,
                enterpriseName = effectiveEnterpriseName,
                message = "Your enterprise session has been revoked. Sign in again to continue.",
                errorCode = "enterprise_session_revoked",
                userId = saved.userId,
            )
        }
        if (policyState == EnterprisePolicyState.PAUSED_UNVERIFIED.wireValue) {
            return enterEnterprisePausedOffline(
                saved = saved,
                partitionHash = partitionHash,
                enterpriseName = effectiveEnterpriseName,
                message = "Enterprise policy could not be verified. Enterprise operations are paused.",
                errorCode = "enterprise_policy_unverified",
            )
        }

        val resolvedOwnershipId = remoteSpace?.string("ownershipId")?.takeIf(String::isNotBlank)
            ?: sessionResponse.body.string("ownershipId").takeIf(String::isNotBlank)
            ?: saved.ownershipId
        val grantedCapabilities = remoteSpace?.arrayAt("grantedCapabilities")
            ?.mapNotNull { it.asString() }
            ?.takeIf { it.isNotEmpty() }
            ?: compat.effectiveCapabilities.ifEmpty { saved.grantedCapabilities }

        val updatedSession = saved.copy(
            enterpriseId = effectiveEnterpriseId,
            enterpriseName = effectiveEnterpriseName,
            ownershipId = resolvedOwnershipId,
            policyState = policyState,
            grantedCapabilities = grantedCapabilities,
        )
        sessions.write(partitionHash, updatedSession)
        session = updatedSession
        server = updatedSession.server
        token = updatedSession.token
        accountName = displayName
        activePartitionHash = partitionHash
        enterprisePausedOffline = false

        return SessionRestoreResult.Restored(
            MobileSession(
                server = updatedSession.server,
                accountName = displayName,
                userId = updatedSession.userId,
                username = username,
                spaceKind = SpaceKind.ENTERPRISE.wireValue,
                enterpriseId = updatedSession.enterpriseId,
                enterpriseName = updatedSession.enterpriseName,
                ownershipId = updatedSession.ownershipId,
                policyState = updatedSession.policyState,
                grantedCapabilities = updatedSession.grantedCapabilities,
                partitionHash = partitionHash,
                connectionState = EnterpriseConnectionState.ENTERPRISE_ONLINE,
            ),
        )
    }

    override suspend fun retryEnterpriseSession(): SessionRestoreResult = restoreSessionState()

    override suspend fun switchSpaceToSignIn() {
        sessions.setActivePartition(null)
        clearInMemorySession()
    }

    override suspend fun listSavedSpaces(): List<SavedSpacePartition> =
        sessions.listSavedPartitions()
            .entries
            .map { (key, saved) ->
                SavedSpacePartition(
                    partitionHash = key,
                    server = saved.server,
                    userId = saved.userId,
                    spaceKind = saved.spaceKind,
                    enterpriseId = saved.enterpriseId,
                    enterpriseName = saved.enterpriseName,
                    needsSignIn = saved.token.isBlank(),
                )
            }
            .sortedWith(
                compareBy<SavedSpacePartition>(
                    { it.partitionHash != activePartitionHash },
                    { it.isEnterprise },
                    { it.enterpriseName.orEmpty().lowercase() },
                    { it.server.lowercase() },
                ),
            )

    /**
     * Verifies the target space's saved sign-in before any switch state changes, so a
     * dead or unreachable enterprise target leaves the current session untouched.
     * Personal spaces keep restore's offline tolerance: only a definitive rejection
     * (401/403 or an empty session) blocks the switch and expires the target entry.
     */
    override suspend fun validatePartition(partitionHash: String): SpaceSwitchValidation {
        val target = sessions.read(partitionHash)
            ?: return SpaceSwitchValidation.Rejected("That saved space is no longer available.")
        if (target.token.isBlank()) {
            return SpaceSwitchValidation.Rejected(
                message = "Your saved sign-in for that space expired. Sign in again to continue.",
                needsSignIn = true,
            )
        }
        if (!target.isEnterprise) {
            val check = runCatching {
                jsonRequest(
                    target.server,
                    "/api/auth/get-session",
                    token = target.token,
                    headers = spaceHeaders(SpaceKind.PERSONAL.wireValue),
                ).body
            }
            val rejected = check.fold(
                onSuccess = { body ->
                    val user = body.objectAt("user")
                    listOf(user.string("id"), user.string("username"), user.string("name"))
                        .none(String::isNotBlank)
                },
                onFailure = { error ->
                    error is OutcomeGoRequestException && error.error.status in listOf(401, 403)
                },
            )
            if (rejected) {
                sessions.expire(partitionHash)
                return SpaceSwitchValidation.Rejected(
                    message = "Your saved sign-in for that space expired. Sign in again to continue.",
                    needsSignIn = true,
                )
            }
            return SpaceSwitchValidation.Allowed
        }

        // Enterprise targets fail closed, mirroring restore: config, compatibility,
        // and session authority must all verify before the current session is dropped.
        val enterpriseHeaders = spaceHeaders(SpaceKind.ENTERPRISE.wireValue)
        val config = runCatching {
            jsonRequest(target.server, "/api/auth/config", headers = enterpriseHeaders)
        }.getOrElse { error ->
            return enterpriseValidationRejection(partitionHash, target, error)
        }
        val serverKind = ServerKind.fromWire(config.body.string("serverKind")) ?: ServerKind.PERSONAL
        if (serverKind != ServerKind.ENTERPRISE_HUB) {
            return SpaceSwitchValidation.Rejected(
                "Could not verify the Enterprise Hub endpoint. Enterprise operations are paused.",
            )
        }
        val requirement = config.body.parseCompatibilityRequirement()
        val compat = evaluateEnterpriseCompatibility(
            client = EnterpriseClientCompatibilitySubject(
                version = clientVersionProvider(),
                apiProtocolVersion = OUTCOMEGO_SHARED_API_PROTOCOL_VERSION,
                capabilities = clientCapabilitiesProvider(),
            ),
            employeeInstance = null,
            hub = requirement.toHubPolicy(),
        )
        if (!compat.allowed) {
            return SpaceSwitchValidation.Rejected(upgradeBlockedMessage(compat))
        }
        val sessionResponse = runCatching {
            jsonRequest(
                target.server,
                "/api/auth/get-session",
                token = target.token,
                headers = enterpriseHeaders,
            )
        }.getOrElse { error ->
            return enterpriseValidationRejection(partitionHash, target, error)
        }
        val sessionUser = sessionResponse.body.objectAt("user")
        val hasUserIdentity = listOf(
            sessionUser.string("id"),
            sessionUser.string("username"),
            sessionUser.string("name"),
        ).any(String::isNotBlank)
        if (!hasUserIdentity) {
            sessions.expire(partitionHash)
            return SpaceSwitchValidation.Rejected(
                message = "Your saved sign-in for that space expired. Sign in again to continue.",
                needsSignIn = true,
            )
        }
        val policyState = sessionResponse.body["spaceContext"]?.jsonObjectOrNull()
            ?.string("policyState")?.takeIf(String::isNotBlank)
            ?: requirement?.policyState?.takeIf(String::isNotBlank)
            ?: target.policyState
        return when (policyState) {
            EnterprisePolicyState.REVOKED.wireValue -> {
                sessions.expire(partitionHash)
                SpaceSwitchValidation.Rejected(
                    message = "Your enterprise session has been revoked. Sign in again to continue.",
                    needsSignIn = true,
                )
            }
            EnterprisePolicyState.PAUSED_UNVERIFIED.wireValue -> SpaceSwitchValidation.Rejected(
                "Enterprise policy could not be verified. Enterprise operations are paused.",
            )
            else -> SpaceSwitchValidation.Allowed
        }
    }

    private suspend fun enterpriseValidationRejection(
        partitionHash: String,
        target: Session,
        error: Throwable,
    ): SpaceSwitchValidation {
        if (error is OutcomeGoRequestException) {
            val normalizedCode = extractNormalizedErrorCode(error.error)
            if (isEnterpriseCapabilityUpgradeError(error.error.status, normalizedCode)) {
                return SpaceSwitchValidation.Rejected(
                    upgradeBlockedMessage(buildCapabilityUpgradeResult(error.error, normalizedCode)),
                )
            }
            if (error.error.status == 401 || isEnterpriseRevocationCode(normalizedCode)) {
                sessions.expire(partitionHash)
                return SpaceSwitchValidation.Rejected(
                    message = error.error.message.ifBlank {
                        "Your enterprise session is no longer valid. Sign in again."
                    },
                    needsSignIn = true,
                )
            }
        }
        return SpaceSwitchValidation.Rejected(
            error.message?.takeIf(String::isNotBlank)
                ?: "Unable to reach the Enterprise Hub. Enterprise operations are paused.",
        )
    }

    override suspend fun switchToPartition(partitionHash: String): SessionRestoreResult {
        val target = sessions.read(partitionHash) ?: return SessionRestoreResult.NoSession
        when (val validation = validatePartition(partitionHash)) {
            is SpaceSwitchValidation.Rejected -> return SessionRestoreResult.SwitchRejected(
                server = target.server,
                userId = target.userId,
                spaceKind = target.spaceKind,
                enterpriseName = target.enterpriseName,
                message = validation.message,
                needsSignIn = validation.needsSignIn,
            )
            SpaceSwitchValidation.Allowed -> Unit
        }
        clearInMemorySession()
        sessions.setActivePartition(partitionHash)
        return restoreSessionState()
    }

    /**
     * Ends the live session only: the remote token is revoked and cleared,
     * but the saved entry (with its username) stays for one-tap re-login.
     * Deleting the entry and its local data is [removeSavedServer].
     */
    override suspend fun signOut() {
        val current = session
        val partitionHash = activePartitionHash ?: current?.let {
            computeSessionPartitionHash(it.spaceKind, it.server, it.enterpriseId, it.userId)
        }
        if (current != null) {
            if (current.token.isNotBlank()) {
                runCatching {
                    jsonRequest(
                        current.server,
                        "/api/auth/sign-out",
                        HttpMethod.POST,
                        token = current.token,
                        body = JsonObject(emptyMap()),
                        headers = spaceHeaders(current.spaceKind),
                    )
                }
            }
            if (current.isEnterprise) {
                // Enterprise sign-out removes the partition outright.
                if (partitionHash != null) {
                    sessions.clear(partitionHash)
                    clearPartitionCacheFiles(partitionHash)
                }
            } else {
                // Keep the saved entry (token cleared) for one-tap re-login.
                if (partitionHash != null) sessions.clearToken(partitionHash)
                sessions.clearToken(accountKey(current.server, current.userId))
            }
        }
        sessions.clearActive()
        clearInMemorySession()
    }

    override suspend fun savedServers(): List<SavedServer> {
        val liveScope = session?.let { accountScopeKey(it.server, it.userId) }
        return sessions.listSessions()
            .filter { (_, saved) -> !saved.isEnterprise }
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
                jsonRequest(canonicalServer, "/api/v0/client-bootstrap", token = saved.token, headers = spaceHeaders(saved.spaceKind)).body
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
            // Identity changes here: in-flight work from the previous server
            // must neither apply to nor expire this session.
            sessionGeneration += 1
            sessions.setActive(accountKey)
            activePartitionHash = computeSessionPartitionHash(
                saved.spaceKind, canonicalServer, saved.enterpriseId, saved.userId,
            )
            enterprisePausedOffline = false
            session = saved
            server = canonicalServer
            token = saved.token
            username = sessions.username(accountKey)
            accountName = username.ifBlank { serverHostLabel(canonicalServer) }
            MobileSession(
                server = canonicalServer,
                accountName = accountName.orEmpty(),
                userId = saved.userId,
                username = username,
                spaceKind = saved.spaceKind,
                enterpriseId = saved.enterpriseId,
                enterpriseName = saved.enterpriseName,
                ownershipId = saved.ownershipId,
                policyState = saved.policyState,
                grantedCapabilities = saved.grantedCapabilities,
                partitionHash = activePartitionHash
                    ?: computeSessionPartitionHash(saved.spaceKind, canonicalServer, saved.enterpriseId, saved.userId),
            )
        }

    override suspend fun removeSavedServer(accountKey: String) {
        // The live entry is removed by signing out first, then removing it.
        if (accountKey == sessions.activeAccountKey() && session != null) return
        sessions.clear(accountKey)
        syncState.clearAccount(accountKey)
    }

    override suspend fun signIn(server: String, username: String, credential: String): Result<MobileSession> =
        signIn(server, username, credential, connectToEnterprise = false, inviteToken = null)

    override suspend fun signIn(
        server: String,
        username: String,
        credential: String,
        connectToEnterprise: Boolean,
        inviteToken: String?,
    ): Result<MobileSession> =
        runCatching {
            val normalizedServer = normalizeServer(server)
            val validation = validateServer(normalizedServer, connectToEnterprise).getOrThrow()
            val mode = if (validation.authenticationRequired) "required" else "disabled"
            val spaceIntent = if (connectToEnterprise) SpaceKind.ENTERPRISE.wireValue else SpaceKind.PERSONAL.wireValue
            val headers = spaceHeaders(spaceIntent)

            var nextToken: String? = null
            var userId = "auth-disabled"
            var loginUsername = username.trim()
            var displayName = username.trim().ifEmpty { "Local owner" }
            var loginSpaceContext: JsonObject? = null
            if (mode == "required") {
                require(username.isNotBlank() && credential.isNotBlank()) { "Enter your username and credential." }
                val loginBody = buildJsonObject {
                    put("username", username.trim())
                    put(PASSWORD_FIELD, credential)
                    put("rememberMe", true)
                    inviteToken?.trim()?.takeIf(String::isNotEmpty)?.let { put("inviteToken", it) }
                }
                val login = try {
                    jsonRequest(
                        normalizedServer,
                        "/api/auth/login",
                        HttpMethod.POST,
                        body = loginBody,
                        headers = headers,
                    )
                } catch (error: OutcomeGoRequestException) {
                    throw mapEnterpriseAuthException(normalizedServer, validation.space?.enterpriseName, error)
                }
                nextToken = login.responseHeader("set-auth-token")
                    ?.trim()?.takeIf(String::isNotEmpty)
                    ?: throw IllegalStateException("The server did not complete sign-in. Try again or contact your administrator.")
                val user = login.body.objectAt("user")
                userId = user.string("id").ifBlank { username.trim() }
                loginUsername = user.string("username").ifBlank { username.trim() }
                displayName = listOf(user.string("username"), user.string("name"), user.string("email"))
                    .firstOrNull(String::isNotBlank) ?: username.trim()
                loginSpaceContext = login.body["spaceContext"]?.jsonObjectOrNull()
            }

            val bootstrap = try {
                jsonRequest(
                    normalizedServer,
                    "/api/v0/client-bootstrap",
                    token = nextToken,
                    headers = headers,
                ).body
            } catch (error: OutcomeGoRequestException) {
                throw mapEnterpriseAuthException(normalizedServer, validation.space?.enterpriseName, error)
            }

            val bootstrapSpace = bootstrap["spaceContext"]?.jsonObjectOrNull() ?: loginSpaceContext
            val resolvedSpaceKind = if (connectToEnterprise) {
                SpaceKind.ENTERPRISE.wireValue
            } else {
                SpaceKind.PERSONAL.wireValue
            }
            if (connectToEnterprise) {
                val reportedKind = bootstrapSpace?.string("spaceKind")?.takeIf(String::isNotBlank)
                if (reportedKind != null && reportedKind != SpaceKind.ENTERPRISE.wireValue) {
                    throw EnterpriseSpaceMismatchException(
                        errorCode = "space_kind_mismatch",
                        message = "This server did not confirm an enterprise workspace session.",
                    )
                }
                val reportedPolicy = bootstrapSpace?.string("policyState")?.takeIf(String::isNotBlank)
                if (reportedPolicy == EnterprisePolicyState.REVOKED.wireValue) {
                    throw EnterpriseSessionRevokedException(
                        server = normalizedServer,
                        enterpriseName = validation.space?.enterpriseName,
                        message = "Your enterprise account access has been revoked.",
                    )
                }
            }

            val enterpriseId = if (connectToEnterprise) {
                bootstrapSpace?.string("enterpriseId")?.takeIf(String::isNotBlank)
                    ?: validation.space?.enterpriseId
            } else null
            val enterpriseName = if (connectToEnterprise) {
                bootstrapSpace?.string("enterpriseName")?.takeIf(String::isNotBlank)
                    ?: validation.space?.enterpriseName
            } else null
            val ownershipId = bootstrapSpace?.string("ownershipId")?.takeIf(String::isNotBlank)
                ?: bootstrap.string("ownershipId").takeIf(String::isNotBlank)
            val policyState = bootstrapSpace?.string("policyState")?.takeIf(String::isNotBlank)
                ?: validation.compatibility?.policyState?.takeIf(String::isNotBlank)
                ?: EnterprisePolicyState.ACTIVE.wireValue
            val grantedCapabilities = bootstrapSpace?.arrayAt("grantedCapabilities")
                ?.mapNotNull { it.asString() }
                ?.takeIf { it.isNotEmpty() }
                ?: validation.compatibilityResult?.effectiveCapabilities
                ?: if (connectToEnterprise) clientCapabilitiesProvider() else emptyList()
            val resolvedDisplayName = bootstrapSpace?.string("userDisplayName")?.takeIf(String::isNotBlank)
                ?: displayName

            val partitionHash = computeSessionPartitionHash(
                spaceKind = resolvedSpaceKind,
                server = normalizedServer,
                enterpriseId = enterpriseId,
                userId = userId,
            )
            this.activePartitionHash = partitionHash
            applyBootstrap(normalizedServer, nextToken, bootstrap)

            val activeSession = nextToken?.let {
                Session(
                    server = normalizedServer,
                    token = it,
                    userId = userId,
                    createdAt = Instant.now().toString(),
                    spaceKind = resolvedSpaceKind,
                    enterpriseId = enterpriseId,
                    enterpriseName = enterpriseName,
                    ownershipId = ownershipId,
                    policyState = policyState,
                    grantedCapabilities = grantedCapabilities,
                )
            }
            if (activeSession != null) {
                // Entries saved before URL canonicalization may sit under a
                // differently-spelled key for this same account; fold them in.
                val scopeKey = accountKey(normalizedServer, userId)
                sessions.listSessions()
                    .filter { (existingKey, saved) ->
                        existingKey != partitionHash &&
                            accountScopeKey(saved.server, saved.userId) == scopeKey
                    }
                    .forEach { (existingKey, _) -> sessions.clear(existingKey) }
                sessions.write(partitionHash, activeSession)
                sessions.writeUsername(partitionHash, loginUsername)
            } else {
                // Auth-disabled servers have no token to save; the entry list
                // stays, but nothing is restorable on the next launch.
                sessions.clearActive()
            }
            if (!connectToEnterprise) {
                syncState.migrateLegacyPersonalCursor(
                    legacyKeys = listOf(legacyAccountKey(normalizedServer, userId)),
                    targetPartitionHash = partitionHash,
                )
            }
            this.server = normalizedServer
            token = nextToken
            accountName = resolvedDisplayName
            this.username = loginUsername
            sessionGeneration += 1
            session = activeSession
            enterprisePausedOffline = false
            MobileSession(
                server = normalizedServer,
                accountName = resolvedDisplayName,
                userId = userId,
                username = loginUsername,
                spaceKind = resolvedSpaceKind,
                enterpriseId = enterpriseId,
                enterpriseName = enterpriseName,
                ownershipId = ownershipId,
                policyState = policyState,
                grantedCapabilities = grantedCapabilities,
                partitionHash = partitionHash,
                connectionState = if (connectToEnterprise) {
                    EnterpriseConnectionState.ENTERPRISE_ONLINE
                } else {
                    EnterpriseConnectionState.SIGNED_OUT
                },
            )
        }

    override suspend fun validateServer(server: String): Result<ServerValidation> =
        validateServer(server, connectToEnterprise = false)

    override suspend fun validateServer(server: String, connectToEnterprise: Boolean): Result<ServerValidation> =
        runCatching {
            val normalizedServer = normalizeServer(server)
            require(normalizedServer.isNotBlank()) { "Enter your server address." }
            val spaceIntent = if (connectToEnterprise) SpaceKind.ENTERPRISE.wireValue else SpaceKind.PERSONAL.wireValue
            val config = try {
                jsonRequest(normalizedServer, "/api/auth/config", headers = spaceHeaders(spaceIntent))
            } catch (error: OutcomeGoRequestException) {
                throw mapEnterpriseAuthException(normalizedServer, null, error)
            }
            val mode = config.body.string("mode")
            require(mode == "required" || mode == "disabled") {
                "This address is reachable, but it is not a compatible OutcomeGo server."
            }
            val rawServerKind = config.body.string("serverKind").takeIf(String::isNotBlank)
            val parsedServerKind = if (rawServerKind == null) {
                ServerKind.PERSONAL
            } else {
                ServerKind.fromWire(rawServerKind)
                    ?: throw EnterpriseSpaceMismatchException(
                        errorCode = "hosted_space_unknown",
                        message = "Unrecognized server kind: $rawServerKind",
                    )
            }
            val descriptor = config.body.parseSpaceDescriptor()
            val requirement = config.body.parseCompatibilityRequirement()

            when (val decision = evaluateEndpointSpaceIntent(connectToEnterprise, parsedServerKind, descriptor?.enterpriseId)) {
                EndpointSpaceIntentDecision.Allowed -> Unit
                is EndpointSpaceIntentDecision.Blocked -> {
                    val isChinese = java.util.Locale.getDefault().language == "zh"
                    throw EnterpriseSpaceMismatchException(
                        errorCode = decision.code,
                        message = if (isChinese) decision.chineseMessage else decision.englishMessage,
                    )
                }
            }

            val compatResult = if (connectToEnterprise) {
                val result = evaluateEnterpriseCompatibility(
                    client = EnterpriseClientCompatibilitySubject(
                        version = clientVersionProvider(),
                        apiProtocolVersion = OUTCOMEGO_SHARED_API_PROTOCOL_VERSION,
                        capabilities = clientCapabilitiesProvider(),
                    ),
                    employeeInstance = null,
                    hub = requirement.toHubPolicy(),
                )
                if (!result.allowed) {
                    throw EnterpriseUpgradeBlockedException(
                        server = normalizedServer,
                        enterpriseName = descriptor?.enterpriseName,
                        compatibility = result,
                        message = upgradeBlockedMessage(result),
                    )
                }
                result
            } else {
                null
            }

            ServerValidation(
                server = normalizedServer,
                authenticationRequired = mode == "required",
                serverKind = parsedServerKind,
                space = descriptor,
                compatibility = requirement,
                compatibilityResult = compatResult,
                connectToEnterprise = connectToEnterprise,
            )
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
        if (method != HttpMethod.GET) ensureWriteAllowed()
        val activeServer = ensureConnected()
        val mergedHeaders = spaceHeaders(session?.spaceKind ?: SpaceKind.PERSONAL.wireValue) + headers
        val response = try {
            transport.execute(
                activeServer,
                token,
                MobileRequest(
                    method = method,
                    path = path,
                    headers = mergedHeaders,
                    body = body?.let { mobileJson.encodeToString(it) },
                ),
            ).requireSuccess()
        } catch (error: OutcomeGoRequestException) {
            handleEnterpriseRuntimeError(error)
            throw error
        }
        return parseFeatureResponse(response.body)
    }

    override suspend fun requestBinary(
        method: HttpMethod,
        path: String,
        body: JsonObject?,
        headers: Map<String, String>,
    ): MobileBinaryResponse {
        if (method != HttpMethod.GET) ensureWriteAllowed()
        val activeServer = ensureConnected()
        val bin = binaryTransport ?: throw UnsupportedOperationException("Binary transport is not available.")
        val response = bin.executeBinary(
            activeServer,
            token,
            MobileRequest(
                method = method,
                path = path,
                headers = spaceHeaders(session?.spaceKind ?: SpaceKind.PERSONAL.wireValue) + headers,
                body = body?.let { mobileJson.encodeToString(it) },
            ),
        )
        return MobileBinaryResponse(
            status = response.status,
            contentType = response.headers["content-type"],
            bodyBytes = response.bodyBytes,
        )
    }

    override suspend fun upload(path: String, uri: String): JsonObject {
        ensureWriteAllowed()
        val activeServer = ensureConnected()
        val ctx = appContext ?: error("Android context is required for uploads.")
        val bin = binaryTransport ?: error("Binary transport is required for uploads.")
        val parsedUri = Uri.parse(uri)
        val contentType = ctx.contentResolver.getType(parsedUri) ?: "application/octet-stream"
        val bytes = ctx.contentResolver.openInputStream(parsedUri)?.use { it.readBytes() }
            ?: throw IllegalArgumentException("The selected file could not be opened.")
        val response = bin.upload(activeServer, token, path, contentType, displayName(parsedUri), bytes).requireSuccess()
        return parseFeatureResponse(response.body)
    }

    override suspend fun uploadPluginArchive(uri: String): JsonObject {
        ensureWriteAllowed()
        val server = ensureConnected()
        val ctx = appContext ?: error("Android context is required for uploads.")
        val bin = binaryTransport ?: error("Binary transport is required for uploads.")
        val bearer = token
        val limit = 20 * 1024 * 1024
        val bytes = kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) {
            ctx.contentResolver.openInputStream(Uri.parse(uri))?.use { input ->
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
        val response = bin.upload(server, bearer, "/api/v0/plugin-drafts/archive", "application/zip", body = bytes)
        return parseFeatureResponse(response.requireSuccess().body)
    }

    override suspend fun download(path: String): String {
        val activeServer = ensureConnected()
        val ctx = appContext ?: error("Android context is required for downloads.")
        val bin = binaryTransport ?: error("Binary transport is required for downloads.")
        val response = bin.download(activeServer, token, path).requireSuccess()
        val cleanPath = path.substringBefore('?')
        val lastSegment = cleanPath.substringAfterLast('/').ifBlank { "attachment" }
        val name = if (lastSegment == "file") {
            val segments = cleanPath.split('/').filter { it.isNotBlank() }
            segments.takeLast(2).joinToString("-").ifBlank { "attachment" }
        } else {
            lastSegment
        }
        val partitionHash = activePartitionHash
        return if (partitionHash != null) {
            AttachmentCache.write(
                ctx.cacheDir,
                partitionHash,
                name,
                response.headers["content-disposition"],
                response.bodyBytes,
            ).absolutePath
        } else {
            AttachmentCache.write(
                ctx.cacheDir,
                name,
                response.headers["content-disposition"],
                response.bodyBytes,
            ).absolutePath
        }
    }

    override suspend fun transcribe(uri: String): String {
        ensureWriteAllowed()
        val activeServer = ensureConnected()
        val ctx = appContext ?: error("Android context is required for voice transcription.")
        val bin = binaryTransport ?: error("Binary transport is required for voice transcription.")
        val parsedUri = Uri.parse(uri)
        val contentType = ctx.contentResolver.getType(parsedUri) ?: "audio/mp4"
        val bytes = ctx.contentResolver.openInputStream(parsedUri)?.use { it.readBytes() }
            ?: throw IllegalArgumentException("The voice recording could not be opened.")
        val response = bin.upload(activeServer, token, "/api/v0/transcriptions", contentType, displayName(parsedUri), bytes).requireSuccess()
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
        ensureWriteAllowed()
        val generation = sessionGeneration
        val activeSession = session ?: throw IllegalStateException("Sign in to a server first.")
        val key = activePartitionHash ?: computeSessionPartitionHash(
            activeSession.spaceKind,
            activeSession.server,
            activeSession.enterpriseId,
            activeSession.userId,
        )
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
            handleEnterpriseSyncError(activeSession, error, generation)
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
        ensureWriteAllowed()
        val generation = sessionGeneration
        val activeSession = session ?: throw IllegalStateException("Sign in to a server first.")
        return try {
            syncApi.lookupDelivery(
                activeSession.server,
                activeSession.token,
                channelId,
                clientId,
            )
        } catch (error: com.outcomego.mobile.core.OutcomeGoRequestException) {
            handleEnterpriseSyncError(activeSession, error, generation)
        }
    }

    override suspend fun syncEvents(applyEvent: suspend (ProductEvent) -> Unit): Int {
        ensureWriteAllowed()
        val generation = sessionGeneration
        val activeSession = session ?: throw IllegalStateException("Sign in to a server first.")
        val key = activePartitionHash ?: computeSessionPartitionHash(
            activeSession.spaceKind,
            activeSession.server,
            activeSession.enterpriseId,
            activeSession.userId,
        )
        val synchronizer = EventSynchronizer(
            accountKey = key,
            server = activeSession.server,
            token = activeSession.token,
            store = syncState,
            api = syncApi,
            clock = object : MobileClock {
                override fun nowUtc(): String = Instant.now().toString()
            },
            applyEvent = { event ->
                // Drop events that arrive after a space switch superseded this session.
                if (generation == sessionGeneration) applyEvent(event)
            },
            // pollOnce rethrows the 401; handleEnterpriseSyncError expires the entry
            // under the generation guard so the typed error reaches the UI.
            onUnauthorized = {},
        )
        return try {
            synchronizer.pollOnce()
        } catch (error: com.outcomego.mobile.core.OutcomeGoRequestException) {
            handleEnterpriseSyncError(activeSession, error, generation)
        }
    }

    override suspend fun markRead(
        channelId: String,
        throughSequence: String?,
        throughNotificationSequence: String?,
    ): JsonObject {
        ensureWriteAllowed()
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
        ensureWriteAllowed()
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
        val ctx = appContext ?: return null
        val bin = binaryTransport ?: return null
        if (!bot.boolean("hasAvatar") || bot.string("id").isBlank()) return null
        val botId = bot.string("id")
        val revision = bot.string("updatedAt").ifBlank { "current" }
        val key = java.security.MessageDigest.getInstance("SHA-256")
            .digest("$botId:$revision".toByteArray(Charsets.UTF_8))
            .joinToString("") { "%02x".format(it) }
        val partitionPrefix = activePartitionHash?.let { "avatars/$it" } ?: "avatars"
        val file = java.io.File(ctx.cacheDir, "$partitionPrefix/$key.avatar")
        if (file.isFile && file.length() > 0) return file.absolutePath
        return runCatching {
            val response = bin.download(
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
        val ctx = appContext ?: return null
        val bin = binaryTransport ?: return null
        if (!channel.boolean("hasAvatar") || channel.string("id").isBlank()) return null
        val channelId = channel.string("id")
        val revision = channel.string("updatedAt").ifBlank { "current" }
        val key = java.security.MessageDigest.getInstance("SHA-256")
            .digest("channel:$channelId:$revision".toByteArray(Charsets.UTF_8))
            .joinToString("") { "%02x".format(it) }
        val partitionPrefix = activePartitionHash?.let { "avatars/$it" } ?: "avatars"
        val file = java.io.File(ctx.cacheDir, "$partitionPrefix/$key.channel")
        if (file.isFile && file.length() > 0) return file.absolutePath
        return runCatching {
            val response = bin.download(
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
        ensureWriteAllowed()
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

    private fun ensureWriteAllowed() {
        if (enterprisePausedOffline) {
            throw EnterprisePausedOfflineException(
                errorCode = "enterprise_policy_unverified",
                message = "Enterprise workspace is paused offline. Reconnect to the Enterprise Hub before making changes.",
            )
        }
    }

    private fun spaceHeaders(spaceIntent: String): Map<String, String> = mapOf(
        HEADER_SPACE_INTENT to spaceIntent,
        HEADER_CLIENT_CAPABILITIES to clientCapabilitiesProvider().joinToString(","),
        HEADER_CLIENT_TYPE to "android",
        HEADER_CLIENT_VERSION to clientVersionProvider(),
        HEADER_CLIENT_PROTOCOL to OUTCOMEGO_SHARED_API_PROTOCOL_VERSION.toString(),
    )

    private fun clearInMemorySession() {
        sessionGeneration += 1
        session = null
        token = null
        server = null
        accountName = null
        username = ""
        activePartitionHash = null
        enterprisePausedOffline = false
        directory = emptyList()
        channels = emptyMap()
        bots = emptyMap()
    }

    private fun clearPartitionCacheFiles(partitionHash: String) {
        val cacheDir = appContext?.cacheDir ?: return
        AttachmentCache.clearPartition(cacheDir, partitionHash)
        val avatarDir = java.io.File(cacheDir, "avatars/$partitionHash")
        if (avatarDir.exists()) avatarDir.deleteRecursively()
    }

    /**
     * Enterprise revocation: drop the token, sync cursor, and partition caches, but keep
     * the saved entry (without credentials) so re-login can be prefilled for this space.
     */
    private suspend fun expireEnterprisePartition(partitionHash: String) {
        sessions.expire(partitionHash)
        syncState.clearPartition(partitionHash)
        clearPartitionCacheFiles(partitionHash)
        clearInMemorySession()
    }

    /**
     * A runtime 401 for the active space: expire the saved entry instead of deleting it,
     * and surface a typed error so the UI routes to prefilled re-login.
     */
    private suspend fun expireActiveSession(message: String): SessionExpiredException {
        val current = session
        val partitionHash = activePartitionHash ?: current?.let {
            computeSessionPartitionHash(it.spaceKind, it.server, it.enterpriseId, it.userId)
        }
        if (partitionHash != null) {
            if (current?.isEnterprise == true) {
                syncState.clearPartition(partitionHash)
                clearPartitionCacheFiles(partitionHash)
            }
            sessions.expire(partitionHash)
        }
        val expired = SessionExpiredException(
            server = current?.server ?: server.orEmpty(),
            userId = current?.userId.orEmpty(),
            spaceKind = current?.spaceKind ?: SpaceKind.PERSONAL.wireValue,
            enterpriseName = current?.enterpriseName,
            message = message,
        )
        clearInMemorySession()
        return expired
    }

    private fun enterEnterprisePausedOffline(
        saved: Session,
        partitionHash: String,
        enterpriseName: String?,
        message: String,
        errorCode: String,
    ): SessionRestoreResult.EnterprisePausedOffline {
        session = saved
        server = saved.server
        token = saved.token
        accountName = saved.userId
        activePartitionHash = partitionHash
        enterprisePausedOffline = true
        directory = emptyList()
        channels = emptyMap()
        bots = emptyMap()
        return SessionRestoreResult.EnterprisePausedOffline(
            session = MobileSession(
                server = saved.server,
                accountName = saved.userId,
                userId = saved.userId,
                spaceKind = SpaceKind.ENTERPRISE.wireValue,
                enterpriseId = saved.enterpriseId,
                enterpriseName = enterpriseName ?: saved.enterpriseName,
                ownershipId = saved.ownershipId,
                policyState = EnterprisePolicyState.PAUSED_UNVERIFIED.wireValue,
                grantedCapabilities = saved.grantedCapabilities,
                partitionHash = partitionHash,
                connectionState = EnterpriseConnectionState.ENTERPRISE_PAUSED_OFFLINE,
            ),
            message = message,
            errorCode = errorCode,
        )
    }

    private fun isEnterpriseRevocationCode(normalizedCode: String?): Boolean =
        normalizedCode == "enterprise_session_revoked" ||
            normalizedCode == "enterprise_member_blocked"

    private fun isEnterpriseCapabilityUpgradeError(status: Int, normalizedCode: String?): Boolean =
        status == 426 ||
            normalizedCode == "enterprise_capability_missing" ||
            normalizedCode == "enterprise_client_upgrade_required" ||
            normalizedCode == "enterprise_instance_capability_missing" ||
            normalizedCode == "enterprise_instance_upgrade_required"

    private fun buildCapabilityUpgradeResult(
        error: OutcomeGoError,
        normalizedCode: String?,
    ): EnterpriseCompatibilityResult {
        val missing = error.details?.jsonObjectOrNull()
            ?.arrayAt("missingCapabilities")
            ?.mapNotNull { it.asString() }
            .orEmpty()
        val isInstance = normalizedCode == "enterprise_instance_capability_missing" ||
            normalizedCode == "enterprise_instance_upgrade_required"
        return EnterpriseCompatibilityResult(
            verdict = if (isInstance) {
                com.outcomego.mobile.core.EnterpriseCompatibilityVerdict.ENTERPRISE_BLOCKED_INSTANCE_UPGRADE_REQUIRED
            } else {
                com.outcomego.mobile.core.EnterpriseCompatibilityVerdict.ENTERPRISE_BLOCKED_CLIENT_UPGRADE_REQUIRED
            },
            allowed = false,
            missingClientCapabilities = if (isInstance) emptyList() else missing,
            missingInstanceCapabilities = if (isInstance) missing else emptyList(),
            effectiveCapabilities = emptyList(),
            errorCode = normalizedCode ?: "enterprise_client_upgrade_required",
            recommendedClientVersion = null,
        )
    }

    private suspend fun handleEnterpriseSyncError(
        activeSession: Session,
        error: OutcomeGoRequestException,
        generation: Long,
    ): Nothing {
        // A late failure from a superseded space must not touch the new session.
        if (generation != sessionGeneration) throw error
        val normalizedCode = extractNormalizedErrorCode(error.error)
        if (activeSession.isEnterprise && isEnterpriseCapabilityUpgradeError(error.error.status, normalizedCode)) {
            val compat = buildCapabilityUpgradeResult(error.error, normalizedCode)
            clearInMemorySession()
            throw EnterpriseUpgradeBlockedException(
                server = activeSession.server,
                enterpriseName = activeSession.enterpriseName,
                compatibility = compat,
                message = error.error.message.ifBlank { upgradeBlockedMessage(compat) },
            )
        }
        if (error.error.status == 401 || (activeSession.isEnterprise && isEnterpriseRevocationCode(normalizedCode))) {
            throw expireActiveSession(
                error.error.message.ifBlank { "Your saved sign-in expired. Sign in again to continue." },
            )
        }
        throw error
    }

    private suspend fun handleEnterpriseRestoreError(
        saved: Session,
        partitionHash: String,
        error: Throwable,
        enterpriseName: String? = saved.enterpriseName,
    ): SessionRestoreResult {
        if (error is OutcomeGoRequestException) {
            val normalizedCode = extractNormalizedErrorCode(error.error)
            if (isEnterpriseCapabilityUpgradeError(error.error.status, normalizedCode)) {
                clearInMemorySession()
                val compat = buildCapabilityUpgradeResult(error.error, normalizedCode)
                return SessionRestoreResult.EnterpriseBlockedUpgrade(
                    server = saved.server,
                    enterpriseName = enterpriseName,
                    compatibility = compat,
                    message = error.error.message.ifBlank { upgradeBlockedMessage(compat) },
                )
            }
            if (error.error.status == 401 || isEnterpriseRevocationCode(normalizedCode)) {
                expireEnterprisePartition(partitionHash)
                return SessionRestoreResult.EnterpriseRevoked(
                    server = saved.server,
                    enterpriseName = enterpriseName,
                    message = error.error.message.ifBlank {
                        "Your enterprise session is no longer valid. Sign in again."
                    },
                    errorCode = normalizedCode ?: "enterprise_session_revoked",
                    userId = saved.userId,
                )
            }
        }
        return enterEnterprisePausedOffline(
            saved = saved,
            partitionHash = partitionHash,
            enterpriseName = enterpriseName,
            message = error.message?.takeIf(String::isNotBlank)
                ?: "Unable to reach the Enterprise Hub. Enterprise operations are paused.",
            errorCode = "enterprise_policy_unverified",
        )
    }

    private suspend fun handleEnterpriseRuntimeError(error: OutcomeGoRequestException) {
        val current = session ?: return
        if (!current.isEnterprise) return
        val normalizedCode = extractNormalizedErrorCode(error.error)
        if (isEnterpriseCapabilityUpgradeError(error.error.status, normalizedCode)) {
            val compat = buildCapabilityUpgradeResult(error.error, normalizedCode)
            clearInMemorySession()
            throw EnterpriseUpgradeBlockedException(
                server = current.server,
                enterpriseName = current.enterpriseName,
                compatibility = compat,
                message = error.error.message.ifBlank { upgradeBlockedMessage(compat) },
            )
        }
        if (error.error.status == 401 || isEnterpriseRevocationCode(normalizedCode)) {
            val partitionHash = activePartitionHash
                ?: computeSessionPartitionHash(current.spaceKind, current.server, current.enterpriseId, current.userId)
            expireEnterprisePartition(partitionHash)
        }
    }

    private fun mapEnterpriseAuthException(
        server: String,
        enterpriseName: String?,
        error: OutcomeGoRequestException,
    ): Exception {
        val normalizedCode = extractNormalizedErrorCode(error.error)
        return when (normalizedCode) {
            "space_kind_mismatch" -> EnterpriseSpaceMismatchException(
                errorCode = normalizedCode,
                message = error.error.message,
            )
            "enterprise_capability_missing", "enterprise_client_upgrade_required" -> {
                val missing = error.error.details?.jsonObjectOrNull()
                    ?.arrayAt("missingCapabilities")
                    ?.mapNotNull { it.asString() }
                    .orEmpty()
                val compat = EnterpriseCompatibilityResult(
                    verdict = com.outcomego.mobile.core.EnterpriseCompatibilityVerdict.ENTERPRISE_BLOCKED_CLIENT_UPGRADE_REQUIRED,
                    allowed = false,
                    missingClientCapabilities = missing,
                    missingInstanceCapabilities = emptyList(),
                    effectiveCapabilities = emptyList(),
                    errorCode = normalizedCode,
                    recommendedClientVersion = null,
                )
                EnterpriseUpgradeBlockedException(
                    server = server,
                    enterpriseName = enterpriseName,
                    compatibility = compat,
                    message = error.error.message.ifBlank { upgradeBlockedMessage(compat) },
                )
            }
            "enterprise_session_revoked", "enterprise_member_blocked" -> EnterpriseSessionRevokedException(
                server = server,
                enterpriseName = enterpriseName,
                errorCode = normalizedCode,
                message = error.error.message,
            )
            else -> error
        }
    }

    private fun extractNormalizedErrorCode(error: OutcomeGoError): String? {
        val hubCode = error.details?.jsonObjectOrNull()?.string("hubErrorCode")?.takeIf(String::isNotBlank)
        return normalizeEnterpriseErrorCode(error.code) ?: normalizeEnterpriseErrorCode(hubCode)
    }

    private fun upgradeBlockedMessage(compat: EnterpriseCompatibilityResult): String =
        if (compat.missingClientCapabilities.isNotEmpty()) {
            "This app version is missing required enterprise capabilities (${compat.missingClientCapabilities.joinToString(", ")}). Please upgrade OutcomeGo to enter this enterprise workspace."
        } else {
            "Please upgrade OutcomeGo to meet this enterprise workspace's minimum version requirements."
        }

    private suspend fun jsonRequest(
        server: String,
        path: String,
        method: HttpMethod = HttpMethod.GET,
        token: String? = null,
        body: JsonObject? = null,
        headers: Map<String, String> = emptyMap(),
    ): JsonResult {
        val response = transport.execute(
            server,
            token,
            MobileRequest(method, path, headers = headers, body = body?.let { mobileJson.encodeToString(it) }),
        ).requireSuccess()
        val parsed = if (response.body.isBlank()) JsonObject(emptyMap())
        else mobileJson.parseToJsonElement(response.body).jsonObject
        return JsonResult(parsed, response.headers)
    }

    private fun accountKey(server: String, userId: String) = accountScopeKey(server, userId)
    private fun legacyAccountKey(server: String, userId: String) = "${server.trimEnd('/')}|$userId"

    private fun displayName(uri: Uri): String? = appContext?.contentResolver?.query(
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
                routine = it["routine"]?.jsonPrimitive?.booleanOrNull == true,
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

private fun JsonObject.parseSpaceDescriptor(): SpaceDescriptor? {
    val space = this["space"]?.jsonObjectOrNull() ?: return null
    val spaceKind = space.string("spaceKind").ifBlank { SpaceKind.PERSONAL.wireValue }
    val enterpriseId = space.string("enterpriseId").ifBlank { null }
    val enterpriseName = space.string("enterpriseName").ifBlank { null }
    val authMethods = space.arrayAt("authMethods").mapNotNull { it.asString() }
    return SpaceDescriptor(
        spaceKind = spaceKind,
        enterpriseId = enterpriseId,
        enterpriseName = enterpriseName,
        authMethods = authMethods,
    )
}

private fun JsonObject.parseCompatibilityRequirement(): EnterpriseCompatibilityRequirement? {
    val compat = this["compatibility"]?.jsonObjectOrNull() ?: return null
    return EnterpriseCompatibilityRequirement(
        minimumClientVersion = compat.string("minimumClientVersion").ifBlank { null },
        maximumClientVersionExclusive = compat.string("maximumClientVersionExclusive").ifBlank { null },
        recommendedClientVersion = compat.string("recommendedClientVersion").ifBlank { null },
        minimumInstanceVersion = compat.string("minimumInstanceVersion").ifBlank { null },
        mandatoryClientCapabilities = compat.arrayAt("mandatoryClientCapabilities").mapNotNull { it.asString() },
        mandatoryInstanceCapabilities = compat.arrayAt("mandatoryInstanceCapabilities").mapNotNull { it.asString() },
        optionalCapabilities = compat["optionalCapabilities"]?.jsonArrayOrEmpty()?.mapNotNull { it.asString() },
        policyState = compat.string("policyState").ifBlank { null },
    )
}

private fun EnterpriseCompatibilityRequirement?.toHubPolicy(): EnterpriseHubCompatibilityPolicy =
    EnterpriseHubCompatibilityPolicy(
        minimumClientVersion = this?.minimumClientVersion,
        maximumClientVersionExclusive = this?.maximumClientVersionExclusive,
        recommendedClientVersion = this?.recommendedClientVersion,
        minimumInstanceVersion = this?.minimumInstanceVersion,
        mandatoryClientCapabilities = this?.mandatoryClientCapabilities.orEmpty(),
        mandatoryInstanceCapabilities = this?.mandatoryInstanceCapabilities.orEmpty(),
        optionalCapabilities = this?.optionalCapabilities,
        policyState = EnterprisePolicyState.fromWire(this?.policyState),
    )

private fun resolveAndroidClientVersion(context: Context): String = runCatching {
    val pkgInfo = context.packageManager.getPackageInfo(context.packageName, 0)
    pkgInfo.versionName?.takeIf(String::isNotBlank) ?: "0.0.0"
}.getOrDefault("0.0.0")
