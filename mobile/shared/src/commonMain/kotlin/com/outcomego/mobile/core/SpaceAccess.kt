package com.outcomego.mobile.core

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.longOrNull

const val PERSONAL_SPACE_PARTITION_ID = "__personal__"
const val LOCAL_SPACE_USER_ID = "__local__"
const val OUTCOMEGO_SHARED_API_PROTOCOL_VERSION = 2

const val HEADER_SPACE_INTENT = "X-OutcomeGo-Space-Intent"
const val HEADER_CLIENT_CAPABILITIES = "X-OutcomeGo-Client-Capabilities"
const val HEADER_CLIENT_TYPE = "X-OutcomeGo-Client-Type"
const val HEADER_CLIENT_VERSION = "X-OutcomeGo-Client-Version"

const val ENTERPRISE_MODEL_MANAGED_BY_HUB_ERROR = "enterprise_model_managed_by_hub"

enum class ServerKind(val wireValue: String) {
    PERSONAL("personal"),
    ENTERPRISE_HUB("enterprise_hub"),
    ENTERPRISE_EMPLOYEE_INSTANCE("enterprise_employee_instance");

    companion object {
        fun fromWire(raw: String?): ServerKind? {
            val normalized = raw?.trim()?.lowercase() ?: return null
            return entries.firstOrNull { it.wireValue == normalized }
        }
    }
}

enum class SpaceKind(val wireValue: String) {
    PERSONAL("personal"),
    ENTERPRISE("enterprise");

    companion object {
        fun fromWire(raw: String?): SpaceKind? {
            val normalized = raw?.trim()?.lowercase() ?: return null
            return entries.firstOrNull { it.wireValue == normalized }
        }
    }
}

enum class EnterprisePolicyState(val wireValue: String) {
    ACTIVE("active"),
    PAUSED_UNVERIFIED("paused_unverified"),
    REVOKED("revoked"),
    RESTRICTED_EXPIRED("restricted_expired"),
    EXITING("exiting");

    companion object {
        fun fromWire(raw: String?): EnterprisePolicyState? {
            val normalized = raw?.trim()?.lowercase() ?: return null
            return entries.firstOrNull { it.wireValue == normalized }
        }
    }
}

enum class EnterpriseConnectionState(val wireValue: String) {
    SIGNED_OUT("signed_out"),
    PROBING_AND_GATING("probing_and_gating"),
    BLOCKED("blocked"),
    ENTERPRISE_ONLINE("enterprise_online"),
    ENTERPRISE_PAUSED_OFFLINE("enterprise_paused_offline");

    companion object {
        fun fromWire(raw: String?): EnterpriseConnectionState? {
            val normalized = raw?.trim()?.lowercase() ?: return null
            return entries.firstOrNull { it.wireValue == normalized }
        }
    }
}

enum class EnterpriseCapability(val wireValue: String) {
    SPACE_ISOLATION_V1("space_isolation_v1"),
    HIDE_MODEL_SETTINGS_V1("hide_model_settings_v1"),
    ENTERPRISE_DISCONNECT_FAIL_CLOSED_V1("enterprise_disconnect_fail_closed_v1"),
    BOT_OWNERSHIP_GUARD_V1("bot_ownership_guard_v1"),
    ENTERPRISE_MODEL_LOCK_V1("enterprise_model_lock_v1"),
    ENTERPRISE_EXIT_NOTICE_V1("enterprise_exit_notice_v1"),
    ENTERPRISE_BOT_HANDOVER("enterprise_bot_handover"),
    COLLAB_DELEGATION_ORIGIN_CHAIN("collab.delegation_origin_chain"),
    COLLAB_MINIMAL_OUTBOUND_SANITIZER("collab.minimal_outbound_sanitizer"),
    COLLAB_REVOCATION_ABORT("collab.revocation_abort"),
    COLLAB_HANDOVER_MANIFEST_SYNC("collab.handover_manifest_sync"),
    MULTI_COMPUTER_ROUTING("multi_computer_routing"),
    ISOLATION_TIER_ENFORCEMENT("isolation_tier_enforcement"),
    RECLAIM_PRESERVATION_GATE("reclaim_preservation_gate"),
    ACP_ENTERPRISE_ADMISSION("acp_enterprise_admission"),
    ENTERPRISE_TEMPLATE_REAUTH_V1("enterprise_template_reauth_v1");

    companion object {
        fun fromWire(raw: String?): EnterpriseCapability? {
            val normalized = raw?.trim() ?: return null
            return entries.firstOrNull { it.wireValue == normalized }
        }
    }
}

val MANDATORY_ENTERPRISE_CLIENT_CAPABILITIES: List<String> = listOf(
    EnterpriseCapability.SPACE_ISOLATION_V1.wireValue,
    EnterpriseCapability.HIDE_MODEL_SETTINGS_V1.wireValue,
    EnterpriseCapability.ENTERPRISE_DISCONNECT_FAIL_CLOSED_V1.wireValue,
    EnterpriseCapability.BOT_OWNERSHIP_GUARD_V1.wireValue,
)

val MANDATORY_ENTERPRISE_EXIT_CLIENT_CAPABILITIES: List<String> =
    MANDATORY_ENTERPRISE_CLIENT_CAPABILITIES + EnterpriseCapability.ENTERPRISE_EXIT_NOTICE_V1.wireValue

val MANDATORY_ENTERPRISE_INSTANCE_CAPABILITIES: List<String> = listOf(
    EnterpriseCapability.ENTERPRISE_MODEL_LOCK_V1.wireValue,
    EnterpriseCapability.ENTERPRISE_DISCONNECT_FAIL_CLOSED_V1.wireValue,
    EnterpriseCapability.BOT_OWNERSHIP_GUARD_V1.wireValue,
)

private val CANONICAL_ENTERPRISE_ERROR_CODES: Set<String> = setOf(
    "space_kind_mismatch",
    "enterprise_session_revoked",
    "employee_instance_unassigned",
    "enterprise_policy_unverified",
    "hosted_space_unknown",
    "invite_target_unverified",
    "enterprise_capability_missing",
    "enterprise_instance_capability_missing",
    "enterprise_client_upgrade_required",
    "enterprise_instance_upgrade_required",
    "enterprise_member_blocked",
    "enterprise_restricted_expired",
    "enterprise_exiting",
)

private val HUB_ERROR_CODE_MAP: Map<String, String> = mapOf(
    "SERVER_TYPE_MISMATCH" to "space_kind_mismatch",
    "SPACE_KIND_MISMATCH" to "space_kind_mismatch",
    "CLIENT_INCOMPATIBLE_MANDATORY" to "enterprise_capability_missing",
    "ENTERPRISE_CAPABILITY_MISSING" to "enterprise_capability_missing",
    "INSTANCE_INCOMPATIBLE_MANDATORY" to "enterprise_instance_capability_missing",
    "ENTERPRISE_INSTANCE_CAPABILITY_MISSING" to "enterprise_instance_capability_missing",
    "CLIENT_UPGRADE_REQUIRED" to "enterprise_client_upgrade_required",
    "ENTERPRISE_CLIENT_UPGRADE_REQUIRED" to "enterprise_client_upgrade_required",
    "INSTANCE_UPGRADE_REQUIRED" to "enterprise_instance_upgrade_required",
    "ENTERPRISE_INSTANCE_UPGRADE_REQUIRED" to "enterprise_instance_upgrade_required",
    "INSTANCE_UNASSIGNED" to "employee_instance_unassigned",
    "EMPLOYEE_INSTANCE_UNASSIGNED" to "employee_instance_unassigned",
    "MEMBER_ACCESS_BLOCKED" to "enterprise_member_blocked",
    "ENTERPRISE_MEMBER_BLOCKED" to "enterprise_member_blocked",
    "MEMBER_REVOKED" to "enterprise_session_revoked",
    "SESSION_REVOKED" to "enterprise_session_revoked",
    "ENTERPRISE_SESSION_REVOKED" to "enterprise_session_revoked",
    "POLICY_UNVERIFIED" to "enterprise_policy_unverified",
    "ENTERPRISE_POLICY_UNVERIFIED" to "enterprise_policy_unverified",
    "HOSTED_SPACE_UNKNOWN" to "hosted_space_unknown",
    "INVITE_TARGET_UNVERIFIED" to "invite_target_unverified",
    "RESTRICTED_EXPIRED" to "enterprise_restricted_expired",
    "TENANT_RESTRICTED" to "enterprise_restricted_expired",
    "ENTERPRISE_RESTRICTED_EXPIRED" to "enterprise_restricted_expired",
    "TENANT_EXITING" to "enterprise_exiting",
    "ENTERPRISE_EXITING" to "enterprise_exiting",
)

/**
 * Normalizes both canonical lowercase snake_case error codes and Hub 002 uppercase error codes
 * into canonical enterprise error codes.
 */
fun normalizeEnterpriseErrorCode(raw: String?): String? {
    val trimmed = raw?.trim()?.takeIf(String::isNotEmpty) ?: return null
    val lower = trimmed.lowercase()
    if (lower in CANONICAL_ENTERPRISE_ERROR_CODES) return lower
    return HUB_ERROR_CODE_MAP[trimmed.uppercase()]
}

@Serializable
data class SpaceDescriptor(
    val spaceKind: String = SpaceKind.PERSONAL.wireValue,
    val enterpriseId: String? = null,
    val enterpriseName: String? = null,
    val authMethods: List<String> = emptyList(),
)

@Serializable
data class EnterpriseCompatibilityRequirement(
    val minimumClientVersion: String? = null,
    val maximumClientVersionExclusive: String? = null,
    val recommendedClientVersion: String? = null,
    val minimumInstanceVersion: String? = null,
    val mandatoryClientCapabilities: List<String> = emptyList(),
    val mandatoryInstanceCapabilities: List<String> = emptyList(),
    val optionalCapabilities: List<String>? = null,
    val policyState: String? = null,
)

@Serializable
data class SpaceContext(
    val spaceKind: String = SpaceKind.PERSONAL.wireValue,
    val enterpriseId: String? = null,
    val enterpriseName: String? = null,
    val serverDisplayUrl: String = "",
    val userDisplayName: String = "",
    val policyState: String = EnterprisePolicyState.ACTIVE.wireValue,
    val grantedCapabilities: List<String> = emptyList(),
) {
    val isEnterprise: Boolean get() = spaceKind == SpaceKind.ENTERPRISE.wireValue
}

@Serializable
data class PersonalEnterpriseTokenUsageView(
    val spaceMode: String = SpaceKind.ENTERPRISE.wireValue,
    val spaceId: String,
    val status: String,
    val totalTokens: Long? = null,
    val inputTokens: Long? = null,
    val outputTokens: Long? = null,
    val windowLabel: String = "current_period",
    val updatedAt: String? = null,
)

@Serializable
data class WorkspaceModelPolicyView(
    val spaceMode: String = SpaceKind.PERSONAL.wireValue,
    val spaceId: String = "",
    val allowModelConfiguration: Boolean = true,
    val hideModelSettings: Boolean = false,
    val modelSourceMode: String = "personal",
    val enabledCapabilities: List<String> = emptyList(),
    val acpEnabled: Boolean = false,
    val policyConfirmed: Boolean = true,
    val updatedAt: String? = null,
)

private val ALLOWED_TOKEN_USAGE_STATUSES = setOf("ready", "unknown", "updating", "not_applicable")

private fun optionalNonNegativeTokenCount(raw: JsonPrimitive?): Long? {
    if (raw == null || raw.isString) return null
    val asLong = raw.longOrNull
    if (asLong != null) return asLong.takeIf { it >= 0L }
    val asDouble = raw.doubleOrNull ?: return null
    if (!asDouble.isFinite() || asDouble < 0.0) return null
    return asDouble.toLong()
}

/**
 * Strictly allow-lists employee-facing read-only enterprise token usage fields.
 * Strips provider, model, account, cost, budget, quota, and other users' fields,
 * and guarantees unknown/updating/not_applicable statuses never coerce to 0.
 */
fun sanitizePersonalEnterpriseTokenUsageView(
    raw: JsonObject,
    fallbackSpaceId: String = "",
): PersonalEnterpriseTokenUsageView {
    val spaceId = (raw["spaceId"] as? JsonPrimitive)?.contentOrNull?.trim()?.takeIf(String::isNotEmpty)
        ?: fallbackSpaceId.trim().takeIf(String::isNotEmpty)
        ?: throw IllegalArgumentException("PersonalEnterpriseTokenUsageView requires spaceId")

    val statusCandidate = (raw["status"] as? JsonPrimitive)?.contentOrNull?.trim()
    val rawStatus = if (statusCandidate in ALLOWED_TOKEN_USAGE_STATUSES) statusCandidate!! else "unknown"

    val windowLabel = (raw["windowLabel"] as? JsonPrimitive)?.contentOrNull?.trim()?.takeIf(String::isNotEmpty)
        ?: "current_period"
    val updatedAt = (raw["updatedAt"] as? JsonPrimitive)?.contentOrNull?.trim()?.takeIf(String::isNotEmpty)

    val isReady = rawStatus == "ready"
    val totalTokens = if (isReady) optionalNonNegativeTokenCount(raw["totalTokens"] as? JsonPrimitive) else null
    val effectiveStatus = if (isReady && totalTokens == null) "unknown" else rawStatus
    val inputTokens = if (effectiveStatus == "ready" && raw.containsKey("inputTokens")) {
        optionalNonNegativeTokenCount(raw["inputTokens"] as? JsonPrimitive)
    } else {
        null
    }
    val outputTokens = if (effectiveStatus == "ready" && raw.containsKey("outputTokens")) {
        optionalNonNegativeTokenCount(raw["outputTokens"] as? JsonPrimitive)
    } else {
        null
    }

    return PersonalEnterpriseTokenUsageView(
        spaceMode = SpaceKind.ENTERPRISE.wireValue,
        spaceId = spaceId,
        status = effectiveStatus,
        totalTokens = totalTokens,
        inputTokens = inputTokens,
        outputTokens = outputTokens,
        windowLabel = windowLabel,
        updatedAt = updatedAt,
    )
}

enum class PersonalUsagePeriod(val wireValue: String) {
    TODAY("today"),
    LAST_7_DAYS("7d"),
    LAST_30_DAYS("30d"),
    CURRENT_MONTH("current_month"),
    ALL("all"),
    ;

    companion object {
        fun fromWire(raw: String?): PersonalUsagePeriod =
            entries.firstOrNull { it.wireValue == raw?.trim() } ?: LAST_30_DAYS
    }
}

enum class UsageTaskType(val wireValue: String) {
    CHAT("chat"),
    ROUTINE("routine"),
    CLOUD_COMPUTER("cloud_computer"),
    OTHER("other"),
    ;

    companion object {
        fun fromWire(raw: String?): UsageTaskType? =
            entries.firstOrNull { it.wireValue == raw?.trim() }
    }
}

data class TokenUsageMetrics(
    val totalTokens: Long? = null,
    val inputTokens: Long? = null,
    val cachedInputTokens: Long? = null,
    val outputTokens: Long? = null,
    val reasoningTokens: Long? = null,
    val invocationCount: Int = 0,
    val knownInvocationCount: Int = 0,
    val unknownInvocationCount: Int = 0,
    val notApplicableInvocationCount: Int = 0,
)

data class PersonalUsagePeriodBucket(
    val bucketKey: String,
    val label: String,
    val startAt: String,
    val endAt: String,
    val metrics: TokenUsageMetrics,
)

data class PersonalUsageModelItem(
    val key: String,
    val providerId: String? = null,
    val providerName: String? = null,
    val modelId: String? = null,
    val modelName: String? = null,
    val sharePercent: Double = 0.0,
    val metrics: TokenUsageMetrics,
)

data class PersonalUsageBotItem(
    val key: String,
    val botId: String? = null,
    val botName: String? = null,
    val botIcon: String? = null,
    val botColor: String? = null,
    val hasAvatar: Boolean = false,
    val botUpdatedAt: String? = null,
    val deleted: Boolean = false,
    val system: Boolean = false,
    val sharePercent: Double = 0.0,
    val metrics: TokenUsageMetrics,
)

data class PersonalUsageTaskTypeItem(
    val taskType: UsageTaskType,
    val sharePercent: Double = 0.0,
    val metrics: TokenUsageMetrics,
)

data class PersonalTokenUsageDetailsView(
    val spaceMode: String = SpaceKind.PERSONAL.wireValue,
    val period: PersonalUsagePeriod = PersonalUsagePeriod.LAST_30_DAYS,
    val bucketGranularity: String = "day",
    val rangeStartAt: String? = null,
    val rangeEndAt: String = "",
    val status: String = "empty",
    val summary: TokenUsageMetrics = TokenUsageMetrics(),
    val byPeriod: List<PersonalUsagePeriodBucket> = emptyList(),
    val byModel: List<PersonalUsageModelItem> = emptyList(),
    val byBot: List<PersonalUsageBotItem> = emptyList(),
    val byTaskType: List<PersonalUsageTaskTypeItem> = emptyList(),
    val updatedAt: String? = null,
)

private val ALLOWED_PERSONAL_USAGE_DETAIL_STATUSES = setOf("ready", "partial", "empty", "unknown")

private fun nonNegativeInt(raw: JsonPrimitive?): Int =
    optionalNonNegativeTokenCount(raw)?.coerceAtMost(Int.MAX_VALUE.toLong())?.toInt() ?: 0

private fun clampPercent(raw: JsonPrimitive?): Double {
    val value = raw?.doubleOrNull ?: return 0.0
    if (!value.isFinite()) return 0.0
    val clamped = value.coerceIn(0.0, 100.0)
    return kotlin.math.round(clamped * 10.0) / 10.0
}

private fun parseTokenUsageMetrics(raw: JsonObject?): TokenUsageMetrics {
    if (raw == null) return TokenUsageMetrics()
    return TokenUsageMetrics(
        totalTokens = optionalNonNegativeTokenCount(raw["totalTokens"] as? JsonPrimitive),
        inputTokens = optionalNonNegativeTokenCount(raw["inputTokens"] as? JsonPrimitive),
        cachedInputTokens = optionalNonNegativeTokenCount(raw["cachedInputTokens"] as? JsonPrimitive),
        outputTokens = optionalNonNegativeTokenCount(raw["outputTokens"] as? JsonPrimitive),
        reasoningTokens = optionalNonNegativeTokenCount(raw["reasoningTokens"] as? JsonPrimitive),
        invocationCount = nonNegativeInt(raw["invocationCount"] as? JsonPrimitive),
        knownInvocationCount = nonNegativeInt(raw["knownInvocationCount"] as? JsonPrimitive),
        unknownInvocationCount = nonNegativeInt(raw["unknownInvocationCount"] as? JsonPrimitive),
        notApplicableInvocationCount = nonNegativeInt(raw["notApplicableInvocationCount"] as? JsonPrimitive),
    )
}

private fun trimmedStringOrNull(raw: JsonObject, key: String): String? =
    (raw[key] as? JsonPrimitive)?.contentOrNull?.trim()?.takeIf(String::isNotEmpty)

fun parsePersonalTokenUsageDetailsView(raw: JsonObject): PersonalTokenUsageDetailsView {
    val rawSpaceMode = trimmedStringOrNull(raw, "spaceMode")
    if (rawSpaceMode != null && rawSpaceMode != SpaceKind.PERSONAL.wireValue) {
        throw IllegalArgumentException("PersonalTokenUsageDetailsView requires personal spaceMode")
    }
    val period = PersonalUsagePeriod.fromWire(trimmedStringOrNull(raw, "period"))
    val bucketGranularity = trimmedStringOrNull(raw, "bucketGranularity") ?: "day"
    val rangeStartAt = trimmedStringOrNull(raw, "rangeStartAt")
    val rangeEndAt = trimmedStringOrNull(raw, "rangeEndAt").orEmpty()
    val statusCandidate = trimmedStringOrNull(raw, "status")
    val status = if (statusCandidate in ALLOWED_PERSONAL_USAGE_DETAIL_STATUSES) statusCandidate!! else "unknown"
    val summary = parseTokenUsageMetrics(raw["summary"] as? JsonObject)

    val byPeriod = (raw["byPeriod"] as? JsonArray).orEmpty().mapNotNull { el ->
        val obj = el as? JsonObject ?: return@mapNotNull null
        val key = trimmedStringOrNull(obj, "bucketKey") ?: return@mapNotNull null
        PersonalUsagePeriodBucket(
            bucketKey = key,
            label = trimmedStringOrNull(obj, "label") ?: key,
            startAt = trimmedStringOrNull(obj, "startAt") ?: rangeEndAt,
            endAt = trimmedStringOrNull(obj, "endAt") ?: rangeEndAt,
            metrics = parseTokenUsageMetrics(obj),
        )
    }

    val byModel = (raw["byModel"] as? JsonArray).orEmpty().mapNotNull { el ->
        val obj = el as? JsonObject ?: return@mapNotNull null
        PersonalUsageModelItem(
            key = trimmedStringOrNull(obj, "key") ?: "unknown::unknown",
            providerId = trimmedStringOrNull(obj, "providerId"),
            providerName = trimmedStringOrNull(obj, "providerName"),
            modelId = trimmedStringOrNull(obj, "modelId"),
            modelName = trimmedStringOrNull(obj, "modelName"),
            sharePercent = clampPercent(obj["sharePercent"] as? JsonPrimitive),
            metrics = parseTokenUsageMetrics(obj),
        )
    }

    val byBot = (raw["byBot"] as? JsonArray).orEmpty().mapNotNull { el ->
        val obj = el as? JsonObject ?: return@mapNotNull null
        PersonalUsageBotItem(
            key = trimmedStringOrNull(obj, "key") ?: "__system__",
            botId = trimmedStringOrNull(obj, "botId"),
            botName = trimmedStringOrNull(obj, "botName"),
            botIcon = trimmedStringOrNull(obj, "botIcon"),
            botColor = trimmedStringOrNull(obj, "botColor"),
            hasAvatar = (obj["hasAvatar"] as? JsonPrimitive)?.booleanOrNull == true,
            botUpdatedAt = trimmedStringOrNull(obj, "botUpdatedAt"),
            deleted = (obj["deleted"] as? JsonPrimitive)?.booleanOrNull == true,
            system = (obj["system"] as? JsonPrimitive)?.booleanOrNull == true,
            sharePercent = clampPercent(obj["sharePercent"] as? JsonPrimitive),
            metrics = parseTokenUsageMetrics(obj),
        )
    }

    val byTaskType = (raw["byTaskType"] as? JsonArray).orEmpty().mapNotNull { el ->
        val obj = el as? JsonObject ?: return@mapNotNull null
        val taskType = UsageTaskType.fromWire(trimmedStringOrNull(obj, "taskType")) ?: return@mapNotNull null
        PersonalUsageTaskTypeItem(
            taskType = taskType,
            sharePercent = clampPercent(obj["sharePercent"] as? JsonPrimitive),
            metrics = parseTokenUsageMetrics(obj),
        )
    }

    return PersonalTokenUsageDetailsView(
        spaceMode = SpaceKind.PERSONAL.wireValue,
        period = period,
        bucketGranularity = bucketGranularity,
        rangeStartAt = rangeStartAt,
        rangeEndAt = rangeEndAt,
        status = status,
        summary = summary,
        byPeriod = byPeriod,
        byModel = byModel,
        byBot = byBot,
        byTaskType = byTaskType,
        updatedAt = trimmedStringOrNull(raw, "updatedAt"),
    )
}

/**
 * Deterministic space partition key shared across Desktop, Web, Android, and iOS:
 * `<spaceKind>|<normalizedServerOrigin>|<enterpriseIdOrPersonal>|<userId>`
 */
data class SpacePartitionKey(
    val spaceKind: SpaceKind,
    val serverUrl: String,
    val enterpriseId: String? = null,
    val userId: String? = null,
) {
    fun canonical(): String {
        val origin = normalizeSpaceServerOrigin(serverUrl)
        return when (spaceKind) {
            SpaceKind.PERSONAL -> {
                val userSegment = userId?.trim()?.takeIf(String::isNotEmpty)
                    ?.let { sanitizePartitionSegment(it, "userId") }
                    ?: LOCAL_SPACE_USER_ID
                "personal|$origin|$PERSONAL_SPACE_PARTITION_ID|$userSegment"
            }
            SpaceKind.ENTERPRISE -> {
                val enterpriseRaw = enterpriseId?.trim()?.takeIf(String::isNotEmpty)
                    ?: throw IllegalArgumentException("Enterprise space partition key requires enterpriseId")
                val userRaw = userId?.trim()?.takeIf(String::isNotEmpty)
                    ?: throw IllegalArgumentException("Enterprise space partition key requires userId")
                val enterpriseSegment = sanitizePartitionSegment(enterpriseRaw, "enterpriseId")
                val userSegment = sanitizePartitionSegment(userRaw, "userId")
                "enterprise|$origin|$enterpriseSegment|$userSegment"
            }
        }
    }

    fun sha256(): String = sha256Hex(canonical())
}

private fun sanitizePartitionSegment(value: String, field: String): String {
    val trimmed = value.trim()
    if (trimmed.isEmpty() || trimmed.any { it == '|' || it == '\r' || it == '\n' || it == '\u0000' }) {
        throw IllegalArgumentException("Invalid space partition $field")
    }
    return trimmed
}

/**
 * Pure Kotlin URL origin normalizer returning lowercase `<scheme>://<host>[:non-default-port]`
 * without embedded credentials, matching `URL.origin.toLowerCase()`.
 */
fun normalizeSpaceServerOrigin(serverUrl: String): String {
    val trimmed = serverUrl.trim()
    if (trimmed.isEmpty()) throw IllegalArgumentException("Server URL is required")
    val schemeSep = trimmed.indexOf("://")
    if (schemeSep <= 0) throw IllegalArgumentException("Invalid server URL: $serverUrl")

    val scheme = trimmed.substring(0, schemeSep).lowercase()
    if (scheme != "http" && scheme != "https") {
        throw IllegalArgumentException("Unsupported server URL scheme: $scheme:")
    }

    val afterScheme = trimmed.substring(schemeSep + 3)
    val authorityEnd = afterScheme.indexOfFirst { it == '/' || it == '?' || it == '#' }
        .let { if (it < 0) afterScheme.length else it }
    val authority = afterScheme.substring(0, authorityEnd)
    if (authority.isEmpty()) throw IllegalArgumentException("Invalid server URL: $serverUrl")
    if ('@' in authority) {
        throw IllegalArgumentException("Server URL must not contain embedded credentials")
    }

    val host: String
    val portRaw: String?
    if (authority.startsWith("[")) {
        val closeBracket = authority.indexOf(']')
        if (closeBracket <= 1) throw IllegalArgumentException("Invalid server URL: $serverUrl")
        host = authority.substring(0, closeBracket + 1).lowercase()
        val remainder = authority.substring(closeBracket + 1)
        portRaw = when {
            remainder.isEmpty() -> null
            remainder.startsWith(":") -> remainder.substring(1)
            else -> throw IllegalArgumentException("Invalid server URL: $serverUrl")
        }
    } else {
        val colonIndex = authority.indexOf(':')
        if (colonIndex >= 0) {
            if (authority.indexOf(':', colonIndex + 1) >= 0) {
                throw IllegalArgumentException("Invalid server URL: $serverUrl")
            }
            host = authority.substring(0, colonIndex).lowercase()
            portRaw = authority.substring(colonIndex + 1)
        } else {
            host = authority.lowercase()
            portRaw = null
        }
    }

    if (host.isEmpty() || host.any { it.isWhitespace() || it < ' ' }) {
        throw IllegalArgumentException("Invalid server URL: $serverUrl")
    }

    val port = if (portRaw.isNullOrEmpty()) {
        null
    } else {
        if (!portRaw.all { it in '0'..'9' }) {
            throw IllegalArgumentException("Invalid server URL: $serverUrl")
        }
        val parsedPort = portRaw.toIntOrNull()
        if (parsedPort == null || parsedPort !in 1..65535) {
            throw IllegalArgumentException("Invalid server URL: $serverUrl")
        }
        parsedPort
    }

    val isDefaultPort = (scheme == "http" && port == 80) || (scheme == "https" && port == 443)
    return if (port == null || isDefaultPort) {
        "$scheme://$host"
    } else {
        "$scheme://$host:$port"
    }
}

private val SHA256_K = intArrayOf(
    0x428a2f98.toInt(), 0x71374491.toInt(), 0xb5c0fbcf.toInt(), 0xe9b5dba5.toInt(),
    0x3956c25b.toInt(), 0x59f111f1.toInt(), 0x923f82a4.toInt(), 0xab1c5ed5.toInt(),
    0xd807aa98.toInt(), 0x12835b01.toInt(), 0x243185be.toInt(), 0x550c7dc3.toInt(),
    0x72be5d74.toInt(), 0x80deb1fe.toInt(), 0x9bdc06a7.toInt(), 0xc19bf174.toInt(),
    0xe49b69c1.toInt(), 0xefbe4786.toInt(), 0x0fc19dc6.toInt(), 0x240ca1cc.toInt(),
    0x2de92c6f.toInt(), 0x4a7484aa.toInt(), 0x5cb0a9dc.toInt(), 0x76f988da.toInt(),
    0x983e5152.toInt(), 0xa831c66d.toInt(), 0xb00327c8.toInt(), 0xbf597fc7.toInt(),
    0xc6e00bf3.toInt(), 0xd5a79147.toInt(), 0x06ca6351.toInt(), 0x14292967.toInt(),
    0x27b70a85.toInt(), 0x2e1b2138.toInt(), 0x4d2c6dfc.toInt(), 0x53380d13.toInt(),
    0x650a7354.toInt(), 0x766a0abb.toInt(), 0x81c2c92e.toInt(), 0x92722c85.toInt(),
    0xa2bfe8a1.toInt(), 0xa81a664b.toInt(), 0xc24b8b70.toInt(), 0xc76c51a3.toInt(),
    0xd192e819.toInt(), 0xd6990624.toInt(), 0xf40e3585.toInt(), 0x106aa070.toInt(),
    0x19a4c116.toInt(), 0x1e376c08.toInt(), 0x2748774c.toInt(), 0x34b0bcb5.toInt(),
    0x391c0cb3.toInt(), 0x4ed8aa4a.toInt(), 0x5b9cca4f.toInt(), 0x682e6ff3.toInt(),
    0x748f82ee.toInt(), 0x78a5636f.toInt(), 0x84c87814.toInt(), 0x8cc70208.toInt(),
    0x90befffa.toInt(), 0xa4506ceb.toInt(), 0xbef9a3f7.toInt(), 0xc67178f2.toInt(),
)

private fun rotr32(value: Int, bits: Int): Int = (value ushr bits) or (value shl (32 - bits))

/** Pure Kotlin FIPS 180-4 SHA-256 returning a 64-character lowercase hex digest over UTF-8 bytes. */
fun sha256Hex(input: String): String {
    val bytes = input.encodeToByteArray()
    val bitLength = bytes.size.toLong() * 8L
    val paddedLength = ((bytes.size + 9 + 63) / 64) * 64
    val padded = ByteArray(paddedLength)
    bytes.copyInto(padded)
    padded[bytes.size] = 0x80.toByte()

    for (i in 0 until 8) {
        padded[paddedLength - 8 + i] = ((bitLength ushr (56 - i * 8)) and 0xFFL).toByte()
    }

    var h0 = 0x6a09e667.toInt()
    var h1 = 0xbb67ae85.toInt()
    var h2 = 0x3c6ef372.toInt()
    var h3 = 0xa54ff53a.toInt()
    var h4 = 0x510e527f.toInt()
    var h5 = 0x9b05688c.toInt()
    var h6 = 0x1f83d9ab.toInt()
    var h7 = 0x5be0cd19.toInt()

    val w = IntArray(64)
    var offset = 0
    while (offset < paddedLength) {
        for (i in 0 until 16) {
            val base = offset + i * 4
            w[i] = ((padded[base].toInt() and 0xFF) shl 24) or
                ((padded[base + 1].toInt() and 0xFF) shl 16) or
                ((padded[base + 2].toInt() and 0xFF) shl 8) or
                (padded[base + 3].toInt() and 0xFF)
        }
        for (i in 16 until 64) {
            val s0 = rotr32(w[i - 15], 7) xor rotr32(w[i - 15], 18) xor (w[i - 15] ushr 3)
            val s1 = rotr32(w[i - 2], 17) xor rotr32(w[i - 2], 19) xor (w[i - 2] ushr 10)
            w[i] = w[i - 16] + s0 + w[i - 7] + s1
        }

        var a = h0
        var b = h1
        var c = h2
        var d = h3
        var e = h4
        var f = h5
        var g = h6
        var h = h7

        for (i in 0 until 64) {
            val s1 = rotr32(e, 6) xor rotr32(e, 11) xor rotr32(e, 25)
            val ch = (e and f) xor (e.inv() and g)
            val temp1 = h + s1 + ch + SHA256_K[i] + w[i]
            val s0 = rotr32(a, 2) xor rotr32(a, 13) xor rotr32(a, 22)
            val maj = (a and b) xor (a and c) xor (b and c)
            val temp2 = s0 + maj

            h = g
            g = f
            f = e
            e = d + temp1
            d = c
            c = b
            b = a
            a = temp1 + temp2
        }

        h0 += a
        h1 += b
        h2 += c
        h3 += d
        h4 += e
        h5 += f
        h6 += g
        h7 += h

        offset += 64
    }

    val hexChars = "0123456789abcdef"
    val words = intArrayOf(h0, h1, h2, h3, h4, h5, h6, h7)
    val output = CharArray(64)
    for (wIdx in words.indices) {
        val word = words[wIdx]
        for (nibble in 0 until 8) {
            output[wIdx * 8 + nibble] = hexChars[(word ushr (28 - nibble * 4)) and 0xF]
        }
    }
    return output.concatToString()
}

enum class EnterpriseCompatibilityVerdict(val wireValue: String) {
    COMPATIBLE("compatible"),
    UPDATE_RECOMMENDED("update-recommended"),
    COMPATIBLE_DEGRADED("compatible-degraded"),
    ENTERPRISE_BLOCKED_CLIENT_UPGRADE_REQUIRED("enterprise-blocked-client-upgrade-required"),
    ENTERPRISE_BLOCKED_INSTANCE_UPGRADE_REQUIRED("enterprise-blocked-instance-upgrade-required"),
}

data class EnterpriseClientCompatibilitySubject(
    val version: String,
    val apiProtocolVersion: Int? = OUTCOMEGO_SHARED_API_PROTOCOL_VERSION,
    val capabilities: List<String>,
)

data class EnterpriseInstanceCompatibilitySubject(
    val version: String?,
    val apiProtocolVersion: Int? = null,
    val capabilities: List<String> = emptyList(),
)

data class EnterpriseHubCompatibilityPolicy(
    val version: String? = null,
    val apiProtocolVersion: Int? = null,
    val minimumClientVersion: String? = null,
    val maximumClientVersionExclusive: String? = null,
    val recommendedClientVersion: String? = null,
    val minimumInstanceVersion: String? = null,
    val mandatoryClientCapabilities: List<String> = emptyList(),
    val mandatoryInstanceCapabilities: List<String> = emptyList(),
    val optionalCapabilities: List<String>? = null,
    val policyState: EnterprisePolicyState? = null,
)

data class EnterpriseCompatibilityResult(
    val verdict: EnterpriseCompatibilityVerdict,
    val allowed: Boolean,
    val missingClientCapabilities: List<String>,
    val missingInstanceCapabilities: List<String>,
    val effectiveCapabilities: List<String>,
    val errorCode: String?,
    val recommendedClientVersion: String?,
)

private data class ParsedSemVer(
    val major: Long,
    val minor: Long,
    val patch: Long,
    val prerelease: List<String>,
    val normalized: String,
) : Comparable<ParsedSemVer> {
    override fun compareTo(other: ParsedSemVer): Int {
        if (major != other.major) return major.compareTo(other.major)
        if (minor != other.minor) return minor.compareTo(other.minor)
        if (patch != other.patch) return patch.compareTo(other.patch)
        if (prerelease.isEmpty() || other.prerelease.isEmpty()) {
            return when {
                prerelease.isEmpty() && other.prerelease.isEmpty() -> 0
                prerelease.isEmpty() -> 1
                else -> -1
            }
        }
        val length = maxOf(prerelease.size, other.prerelease.size)
        for (i in 0 until length) {
            val left = prerelease.getOrNull(i)
            val right = other.prerelease.getOrNull(i)
            if (left == null) return -1
            if (right == null) return 1
            if (left == right) continue
            val leftNumeric = left.all { it in '0'..'9' }
            val rightNumeric = right.all { it in '0'..'9' }
            if (leftNumeric && rightNumeric) {
                return if (left.length != right.length) left.length.compareTo(right.length) else left.compareTo(right)
            }
            if (leftNumeric != rightNumeric) return if (leftNumeric) -1 else 1
            return left.compareTo(right)
        }
        return 0
    }
}

private val SEMVER_PATTERN = Regex(
    "^v?(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)" +
        "(?:-((?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)" +
        "(?:\\.(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*))*))?" +
        "(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?$",
)

private const val MAX_SAFE_SEMVER_INT = 9_007_199_254_740_991L

private fun parseSemVer(raw: String?): ParsedSemVer? {
    val trimmed = raw?.trim()?.takeIf(String::isNotEmpty) ?: return null
    val match = SEMVER_PATTERN.matchEntire(trimmed) ?: return null
    val major = match.groupValues[1].toLongOrNull() ?: return null
    val minor = match.groupValues[2].toLongOrNull() ?: return null
    val patch = match.groupValues[3].toLongOrNull() ?: return null
    if (major > MAX_SAFE_SEMVER_INT || minor > MAX_SAFE_SEMVER_INT || patch > MAX_SAFE_SEMVER_INT) return null
    val preRaw = match.groupValues[4]
    val prerelease = if (preRaw.isEmpty()) emptyList() else preRaw.split('.')
    val normalized = buildString {
        append(major).append('.').append(minor).append('.').append(patch)
        if (prerelease.isNotEmpty()) append('-').append(prerelease.joinToString("."))
    }
    return ParsedSemVer(major, minor, patch, prerelease, normalized)
}

/**
 * Evaluates three-party enterprise compatibility across client, employee instance, and Hub.
 * Matches `packages/contracts/src/version-compatibility.ts#evaluateEnterpriseCompatibility`.
 */
fun evaluateEnterpriseCompatibility(
    client: EnterpriseClientCompatibilitySubject,
    employeeInstance: EnterpriseInstanceCompatibilitySubject?,
    hub: EnterpriseHubCompatibilityPolicy,
): EnterpriseCompatibilityResult {
    val clientCaps = client.capabilities.toSet()
    val requiredClientCaps = buildList {
        addAll(MANDATORY_ENTERPRISE_CLIENT_CAPABILITIES)
        if (hub.policyState == EnterprisePolicyState.RESTRICTED_EXPIRED ||
            hub.policyState == EnterprisePolicyState.EXITING
        ) {
            add(EnterpriseCapability.ENTERPRISE_EXIT_NOTICE_V1.wireValue)
        }
        addAll(hub.mandatoryClientCapabilities)
    }.distinct()

    val missingClientCapabilities = requiredClientCaps.filter { it !in clientCaps }
    if (missingClientCapabilities.isNotEmpty()) {
        return EnterpriseCompatibilityResult(
            verdict = EnterpriseCompatibilityVerdict.ENTERPRISE_BLOCKED_CLIENT_UPGRADE_REQUIRED,
            allowed = false,
            missingClientCapabilities = missingClientCapabilities,
            missingInstanceCapabilities = emptyList(),
            effectiveCapabilities = emptyList(),
            errorCode = "enterprise_capability_missing",
            recommendedClientVersion = hub.recommendedClientVersion,
        )
    }

    val parsedClient = parseSemVer(client.version)
    val clientProtocol = client.apiProtocolVersion ?: OUTCOMEGO_SHARED_API_PROTOCOL_VERSION
    if (parsedClient == null || (hub.apiProtocolVersion != null && clientProtocol < hub.apiProtocolVersion)) {
        return EnterpriseCompatibilityResult(
            verdict = EnterpriseCompatibilityVerdict.ENTERPRISE_BLOCKED_CLIENT_UPGRADE_REQUIRED,
            allowed = false,
            missingClientCapabilities = emptyList(),
            missingInstanceCapabilities = emptyList(),
            effectiveCapabilities = emptyList(),
            errorCode = "enterprise_client_upgrade_required",
            recommendedClientVersion = hub.recommendedClientVersion,
        )
    }

    if (!hub.minimumClientVersion.isNullOrBlank()) {
        val minClient = parseSemVer(hub.minimumClientVersion)
        if (minClient == null || parsedClient < minClient) {
            return EnterpriseCompatibilityResult(
                verdict = EnterpriseCompatibilityVerdict.ENTERPRISE_BLOCKED_CLIENT_UPGRADE_REQUIRED,
                allowed = false,
                missingClientCapabilities = emptyList(),
                missingInstanceCapabilities = emptyList(),
                effectiveCapabilities = emptyList(),
                errorCode = "enterprise_client_upgrade_required",
                recommendedClientVersion = hub.recommendedClientVersion,
            )
        }
    }

    if (!hub.maximumClientVersionExclusive.isNullOrBlank()) {
        val maxClient = parseSemVer(hub.maximumClientVersionExclusive)
        if (maxClient != null && parsedClient >= maxClient) {
            return EnterpriseCompatibilityResult(
                verdict = EnterpriseCompatibilityVerdict.ENTERPRISE_BLOCKED_INSTANCE_UPGRADE_REQUIRED,
                allowed = false,
                missingClientCapabilities = emptyList(),
                missingInstanceCapabilities = emptyList(),
                effectiveCapabilities = emptyList(),
                errorCode = "enterprise_instance_upgrade_required",
                recommendedClientVersion = hub.recommendedClientVersion,
            )
        }
    }

    val requiredInstanceCaps = (MANDATORY_ENTERPRISE_INSTANCE_CAPABILITIES + hub.mandatoryInstanceCapabilities).distinct()
    var instanceCaps: Set<String>? = null
    if (employeeInstance != null) {
        instanceCaps = employeeInstance.capabilities.toSet()
        val missingInstanceCapabilities = requiredInstanceCaps.filter { it !in instanceCaps }
        if (missingInstanceCapabilities.isNotEmpty()) {
            return EnterpriseCompatibilityResult(
                verdict = EnterpriseCompatibilityVerdict.ENTERPRISE_BLOCKED_INSTANCE_UPGRADE_REQUIRED,
                allowed = false,
                missingClientCapabilities = emptyList(),
                missingInstanceCapabilities = missingInstanceCapabilities,
                effectiveCapabilities = emptyList(),
                errorCode = "enterprise_instance_capability_missing",
                recommendedClientVersion = hub.recommendedClientVersion,
            )
        }

        if (!hub.minimumInstanceVersion.isNullOrBlank()) {
            val parsedInstance = parseSemVer(employeeInstance.version)
            val minInstance = parseSemVer(hub.minimumInstanceVersion)
            if (parsedInstance == null || minInstance == null || parsedInstance < minInstance) {
                return EnterpriseCompatibilityResult(
                    verdict = EnterpriseCompatibilityVerdict.ENTERPRISE_BLOCKED_INSTANCE_UPGRADE_REQUIRED,
                    allowed = false,
                    missingClientCapabilities = emptyList(),
                    missingInstanceCapabilities = emptyList(),
                    effectiveCapabilities = emptyList(),
                    errorCode = "enterprise_instance_upgrade_required",
                    recommendedClientVersion = hub.recommendedClientVersion,
                )
            }
        }
    }

    val hubAdvertised = hub.optionalCapabilities?.let { opt ->
        (requiredClientCaps + requiredInstanceCaps + opt).toSet()
    }

    val effectiveCapabilities = client.capabilities.filter { cap ->
        if (instanceCaps != null && cap !in instanceCaps && cap !in requiredClientCaps) {
            return@filter false
        }
        if (hubAdvertised != null && cap !in hubAdvertised) {
            return@filter false
        }
        true
    }.distinct()

    val degraded = (hubAdvertised != null && client.capabilities.any { it !in hubAdvertised }) ||
        (hub.optionalCapabilities != null && hub.optionalCapabilities.any { cap ->
            cap !in clientCaps || (instanceCaps != null && cap !in instanceCaps)
        })

    val recommended = parseSemVer(hub.recommendedClientVersion)
    if (recommended != null && parsedClient < recommended) {
        return EnterpriseCompatibilityResult(
            verdict = EnterpriseCompatibilityVerdict.UPDATE_RECOMMENDED,
            allowed = true,
            missingClientCapabilities = emptyList(),
            missingInstanceCapabilities = emptyList(),
            effectiveCapabilities = effectiveCapabilities,
            errorCode = null,
            recommendedClientVersion = recommended.normalized,
        )
    }

    return EnterpriseCompatibilityResult(
        verdict = if (degraded) {
            EnterpriseCompatibilityVerdict.COMPATIBLE_DEGRADED
        } else {
            EnterpriseCompatibilityVerdict.COMPATIBLE
        },
        allowed = true,
        missingClientCapabilities = emptyList(),
        missingInstanceCapabilities = emptyList(),
        effectiveCapabilities = effectiveCapabilities,
        errorCode = null,
        recommendedClientVersion = recommended?.normalized,
    )
}

sealed interface EndpointSpaceIntentDecision {
    data object Allowed : EndpointSpaceIntentDecision
    data class Blocked(
        val code: String,
        val englishMessage: String,
        val chineseMessage: String,
    ) : EndpointSpaceIntentDecision
}

/**
 * Evaluates whether the probed endpoint's [serverKind] matches the user's explicit
 * [connectToEnterprise] checkbox state. Never auto-toggles the user's choice.
 */
fun evaluateEndpointSpaceIntent(
    connectToEnterprise: Boolean,
    serverKind: ServerKind?,
    enterpriseId: String? = null,
): EndpointSpaceIntentDecision {
    val resolvedKind = serverKind ?: ServerKind.PERSONAL
    return when {
        resolvedKind == ServerKind.ENTERPRISE_EMPLOYEE_INSTANCE -> EndpointSpaceIntentDecision.Blocked(
            code = "space_kind_mismatch",
            englishMessage = "This address is an internal enterprise employee instance. Enter your Enterprise Hub address instead.",
            chineseMessage = "该地址是企业员工内部实例，请改用企业 Hub 地址并勾选“连接到企业”接入。",
        )
        !connectToEnterprise && resolvedKind == ServerKind.ENTERPRISE_HUB -> EndpointSpaceIntentDecision.Blocked(
            code = "space_kind_mismatch",
            englishMessage = "This address is an Enterprise Hub. Enable \"Connect to enterprise\" to continue.",
            chineseMessage = "该地址是企业 Hub，请勾选“连接到企业”后再继续。",
        )
        connectToEnterprise && resolvedKind == ServerKind.PERSONAL -> EndpointSpaceIntentDecision.Blocked(
            code = "space_kind_mismatch",
            englishMessage = "This address is a personal server. Verify your Enterprise Hub address or turn off \"Connect to enterprise\".",
            chineseMessage = "该地址是个人服务器，请核对企业 Hub 地址或取消勾选“连接到企业”。",
        )
        connectToEnterprise && enterpriseId.isNullOrBlank() -> EndpointSpaceIntentDecision.Blocked(
            code = "hosted_space_unknown",
            englishMessage = "This Enterprise Hub did not return a valid enterprise identifier.",
            chineseMessage = "无法确认该企业 Hub 的企业标识，请稍后重试或联系管理员。",
        )
        else -> EndpointSpaceIntentDecision.Allowed
    }
}

data class EnterpriseInviteTarget(
    val hubUrl: String,
    val inviteToken: String? = null,
    val expectedEnterpriseName: String? = null,
    val source: String,
)

private val ALLOWED_INVITE_DEEP_LINK_PARAMS = setOf("hub", "invite", "enterpriseName")

/**
 * Parses an enterprise invite link from either `outcomego://app/v1/enterprise/join?hub=...&invite=...`
 * or an `https://.../enterprise/join?invite=...` (or `/v1/enterprise/join`) URL.
 * Rejects embedded credentials, fragments, duplicate parameters, and invalid schemes.
 */
fun parseEnterpriseInviteUrl(value: String?): EnterpriseInviteTarget? {
    val trimmed = value?.trim()?.takeIf(String::isNotEmpty) ?: return null
    if ('#' in trimmed) return null
    val schemeSep = trimmed.indexOf("://")
    if (schemeSep <= 0) return null

    val scheme = trimmed.substring(0, schemeSep).lowercase()
    val rest = trimmed.substring(schemeSep + 3)
    val queryIdx = rest.indexOf('?')
    val authorityAndPath = if (queryIdx >= 0) rest.substring(0, queryIdx) else rest
    val rawQuery = if (queryIdx >= 0) rest.substring(queryIdx + 1) else ""

    val pathIdx = authorityAndPath.indexOf('/')
    val authority = if (pathIdx >= 0) authorityAndPath.substring(0, pathIdx) else authorityAndPath
    val path = if (pathIdx >= 0) authorityAndPath.substring(pathIdx) else ""

    if (authority.isEmpty() || '@' in authority) return null
    val queryPairs = parseUrlQueryParams(rawQuery) ?: return null

    if (scheme == "outcomego") {
        if (authority.lowercase() != "app" || ':' in authority || path != "/v1/enterprise/join") {
            return null
        }
        if (queryPairs.any { (key, _) -> key !in ALLOWED_INVITE_DEEP_LINK_PARAMS }) return null
        val hubs = queryPairs.filter { it.first == "hub" }.map { it.second }
        if (hubs.size != 1) return null
        val rawHub = hubs.first()
        if (rawHub.isEmpty() || '#' in rawHub) return null
        val hubUrl = runCatching { normalizeSpaceServerOrigin(rawHub) }.getOrNull() ?: return null

        val invites = queryPairs.filter { it.first == "invite" }.map { it.second }
        if (invites.size > 1) return null
        val inviteToken = invites.firstOrNull()?.trim()
        if (invites.size == 1 && inviteToken.isNullOrEmpty()) return null

        val names = queryPairs.filter { it.first == "enterpriseName" }.map { it.second }
        if (names.size > 1) return null
        val expectedName = names.firstOrNull()?.trim()?.takeIf(String::isNotEmpty)

        return EnterpriseInviteTarget(
            hubUrl = hubUrl,
            inviteToken = inviteToken,
            expectedEnterpriseName = expectedName,
            source = "deep_link",
        )
    }

    if (scheme == "https" || scheme == "http") {
        if (path != "/enterprise/join" && path != "/v1/enterprise/join") return null
        val hubUrl = runCatching { normalizeSpaceServerOrigin("$scheme://$authority") }.getOrNull() ?: return null

        val invites = queryPairs.filter { it.first == "invite" }.map { it.second }
        if (invites.size > 1) return null
        val inviteToken = invites.firstOrNull()?.trim()
        if (invites.size == 1 && inviteToken.isNullOrEmpty()) return null

        val names = queryPairs.filter { it.first == "enterpriseName" }.map { it.second }
        if (names.size > 1) return null
        val expectedName = names.firstOrNull()?.trim()?.takeIf(String::isNotEmpty)

        return EnterpriseInviteTarget(
            hubUrl = hubUrl,
            inviteToken = inviteToken,
            expectedEnterpriseName = expectedName,
            source = "web_link",
        )
    }

    return null
}

private fun parseUrlQueryParams(rawQuery: String): List<Pair<String, String>>? {
    if (rawQuery.isEmpty()) return emptyList()
    val result = mutableListOf<Pair<String, String>>()
    for (segment in rawQuery.split('&')) {
        if (segment.isEmpty()) continue
        val eq = segment.indexOf('=')
        val rawKey = if (eq >= 0) segment.substring(0, eq) else segment
        val rawVal = if (eq >= 0) segment.substring(eq + 1) else ""
        val key = percentDecodeUtf8(rawKey) ?: return null
        val value = percentDecodeUtf8(rawVal) ?: return null
        result += key to value
    }
    return result
}

private fun percentDecodeUtf8(input: String): String? {
    val bytes = ByteArray(input.length * 3)
    var outIdx = 0
    var i = 0
    while (i < input.length) {
        val ch = input[i]
        when {
            ch == '+' -> {
                bytes[outIdx++] = ' '.code.toByte()
                i += 1
            }
            ch == '%' -> {
                if (i + 2 >= input.length) return null
                val hi = hexDigit(input[i + 1])
                val lo = hexDigit(input[i + 2])
                if (hi < 0 || lo < 0) return null
                bytes[outIdx++] = ((hi shl 4) or lo).toByte()
                i += 3
            }
            else -> {
                val encoded = ch.toString().encodeToByteArray()
                encoded.copyInto(bytes, outIdx)
                outIdx += encoded.size
                i += 1
            }
        }
    }
    return bytes.decodeToString(0, outIdx)
}

private fun hexDigit(ch: Char): Int = when (ch) {
    in '0'..'9' -> ch - '0'
    in 'a'..'f' -> ch - 'a' + 10
    in 'A'..'F' -> ch - 'A' + 10
    else -> -1
}
