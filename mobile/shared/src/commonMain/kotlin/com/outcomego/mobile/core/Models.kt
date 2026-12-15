package com.outcomego.mobile.core

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

@Serializable
data class Session(
    val server: String,
    val token: String,
    val userId: String,
    val createdAt: String,
    val expiresAt: String? = null,
    val spaceKind: String = SpaceKind.PERSONAL.wireValue,
    val enterpriseId: String? = null,
    val enterpriseName: String? = null,
    val ownershipId: String? = null,
    val policyState: String = EnterprisePolicyState.ACTIVE.wireValue,
    val grantedCapabilities: List<String> = emptyList(),
) {
    val isEnterprise: Boolean get() = spaceKind == SpaceKind.ENTERPRISE.wireValue

    fun partitionKey(): SpacePartitionKey = SpacePartitionKey(
        spaceKind = SpaceKind.fromWire(spaceKind) ?: SpaceKind.PERSONAL,
        serverUrl = server,
        enterpriseId = enterpriseId,
        userId = userId.takeIf { it.isNotBlank() && it != "auth-disabled" },
    )

    fun partitionHash(): String = partitionKey().sha256()

    override fun toString(): String =
        "Session(server=$server, token=<redacted>, userId=$userId, spaceKind=$spaceKind, enterpriseId=$enterpriseId, createdAt=$createdAt, expiresAt=$expiresAt)"
}

@Serializable
data class ClientCursor(
    val accountKey: String,
    val sequence: String,
    val updatedAt: String,
)

@Serializable
data class MobileAsset(
    val assetId: String,
    val fileName: String,
    val mimeType: String,
    val byteSize: Long,
    val kind: String,
    val width: Int? = null,
    val height: Int? = null,
    val alt: String? = null,
)

@Serializable
data class MobileMessage(
    val id: String,
    val clientId: String? = null,
    val sequence: String,
    val channelId: String,
    val sender: String,
    val senderBotId: String? = null,
    val content: String,
    val createdAt: String,
    val metadata: JsonObject = JsonObject(emptyMap()),
)

/**
 * UI-neutral message shape for Android and iOS feature layers.
 *
 * Feature code should render this projection and keep the original metadata
 * available for forward-compatible rich message fields.
 */
data class MobileMessageProjection(
    val id: String,
    val clientId: String?,
    val channelId: String,
    val author: String,
    val body: String,
    val isMine: Boolean,
    val sequence: String,
    val createdAt: String,
    val metadata: JsonObject,
    val attachments: List<MobileAsset>,
    val replyToMessageId: String?,
    val reactions: Map<String, List<String>>,
    val richText: JsonObject?,
)

fun MobileMessage.toProjection(): MobileMessageProjection {
    val attachmentValues = metadata["attachments"]?.jsonArrayOrEmpty().orEmpty() +
        (metadata["attachment"]?.let(::singleJsonArray).orEmpty())
    val attachments = attachmentValues.mapNotNull {
        runCatching { mobileJson.decodeFromJsonElement(MobileAsset.serializer(), it) }.getOrNull()
    }.distinctBy { it.assetId }
    val reactions = metadata["reactions"]?.jsonObjectOrEmpty()
        ?.mapValues { (_, value) ->
            value.jsonArrayOrEmpty().orEmpty().mapNotNull { it.jsonPrimitive.contentOrNull }
        }
        .orEmpty()
    return MobileMessageProjection(
        id = id,
        clientId = clientId,
        channelId = channelId,
        author = sender,
        body = content,
        isMine = sender == "user" && senderBotId == null,
        sequence = sequence,
        createdAt = createdAt,
        metadata = metadata,
        attachments = attachments,
        replyToMessageId = metadata["replyTo"]?.jsonPrimitive?.contentOrNull,
        reactions = reactions,
        richText = metadata["richText"]?.jsonObjectOrEmpty(),
    )
}

private fun kotlinx.serialization.json.JsonElement.jsonArrayOrEmpty(): JsonArray? =
    runCatching { jsonArray }.getOrNull()

private fun kotlinx.serialization.json.JsonElement.jsonObjectOrEmpty(): JsonObject? =
    runCatching { jsonObject }.getOrNull()

private fun singleJsonArray(element: kotlinx.serialization.json.JsonElement): JsonArray =
    JsonArray(listOf(element))

@Serializable
data class ProductEvent(
    val sequence: String,
    val topic: String,
    val entityId: String? = null,
    val payload: JsonObject = JsonObject(emptyMap()),
    val createdAt: String? = null,
)

@Serializable
data class EventBatch(val events: List<ProductEvent> = emptyList())

@Serializable
enum class DeliveryStatus {
    PENDING,
    ACCEPTED,
    REJECTED,
    UNKNOWN,
}

@Serializable
data class DeliveryRecord(
    val clientId: String,
    val channelId: String,
    val status: DeliveryStatus,
    val messageId: String? = null,
    val createdAt: String,
    val updatedAt: String,
)

@Serializable
data class HistoryPage(
    val channelId: String,
    val messages: List<MobileMessage> = emptyList(),
    val threadContext: List<MobileMessage> = emptyList(),
    val threadContextTruncated: Boolean = false,
    val beforeSequence: String? = null,
    val hasMore: Boolean = false,
    val revision: String = "",
)

@Serializable
data class DeliveryLookup(
    val clientId: String,
    val status: String,
    val acceptedAtMs: Long? = null,
    val message: MobileMessage? = null,
    val code: String? = null,
    val messageText: String? = null,
)

@Serializable
data class VoiceProviderSettingsView(
    val configured: Boolean = false,
    val stt: Boolean = false,
    val tts: Boolean = false,
    val baseUrl: String? = null,
    val sttUrl: String? = null,
    val ttsUrl: String? = null,
    val sttResourceId: String? = null,
    val ttsResourceId: String? = null,
    val apiKeySuffix: String? = null,
)

@Serializable
data class VoiceCapabilitiesView(
    val splitSpeech: Boolean = false,
    val pauseOutput: Boolean = false,
    val pushToTalk: Boolean = false,
    val managedModels: Boolean = false,
)

@Serializable
data class VoiceInteractionSettings(
    val endSilenceMs: Int = VOICE_DEFAULT_END_SILENCE_MS,
    val vad: String = "energy",
    val allowInterrupt: Boolean = true,
    val recoverNoise: Boolean = true,
)

@Serializable
data class VoiceStageRouteView(
    val kind: String,
    val baseUrl: String? = null,
    val model: String = "",
    val voice: String? = null,
    val language: String = "",
    val format: String? = null,
    val apiKeyConfigured: Boolean = false,
    val apiKeySuffix: String? = null,
)

@Serializable
data class VoiceRoutingView(
    val localOnly: Boolean = false,
    val retention: String = "balanced",
    val stt: VoiceStageRouteView,
    val tts: VoiceStageRouteView,
)

@Serializable
data class VoiceEffectiveStageView(
    val kind: String,
    val model: String = "",
    val voice: String? = null,
    val language: String = "",
    val available: Boolean = false,
    val reason: String? = null,
    val dataLocation: String = "cloud",
)

@Serializable
data class VoiceEffectiveRouteView(
    val localOnly: Boolean = false,
    val stt: VoiceEffectiveStageView,
    val tts: VoiceEffectiveStageView,
)

@Serializable
data class VoiceSettingsView(
    val enabled: Boolean = false,
    val defaultProvider: String = "volcengine",
    val providers: Map<String, VoiceProviderSettingsView> = emptyMap(),
    val sttModel: String = "",
    val ttsModel: String = "",
    val voice: String = "",
    val language: String = "",
    val narrationModel: String = "",
    val capabilities: VoiceCapabilitiesView? = null,
    val interaction: VoiceInteractionSettings? = null,
    val routing: VoiceRoutingView? = null,
    val effectiveRoute: VoiceEffectiveRouteView? = null,
    val workspaceScope: String? = null,
)

@Serializable
data class VoiceStageRouteInput(
    val kind: String,
    val baseUrl: String? = null,
    val model: String? = null,
    val voice: String? = null,
    val language: String? = null,
    val format: String? = null,
    val apiKey: String? = null,
)

@Serializable
data class VoiceRoutingInput(
    val localOnly: Boolean? = null,
    val retention: String? = null,
    val stt: VoiceStageRouteInput,
    val tts: VoiceStageRouteInput,
)

@Serializable
data class VoiceSettingsInput(
    val enabled: Boolean,
    val defaultProvider: String,
    val volcengineApiKey: String? = null,
    val volcengineBaseUrl: String? = null,
    val volcengineSttUrl: String? = null,
    val volcengineTtsUrl: String? = null,
    val volcengineSttResourceId: String? = null,
    val volcengineTtsResourceId: String? = null,
    val deepgramApiKey: String? = null,
    val deepgramBaseUrl: String? = null,
    val sttModel: String? = null,
    val ttsModel: String? = null,
    val voice: String? = null,
    val language: String? = null,
    val narrationModel: String? = null,
    val interaction: VoiceInteractionSettings? = null,
    val routing: VoiceRoutingInput? = null,
)

@Serializable
data class VoiceCheckResult(
    val stage: String,
    val ok: Boolean,
    val latencyMs: Long = 0,
    val code: String = "",
    val message: String? = null,
)

@Serializable
data class VoiceLocalModelVoice(
    val id: String,
    val name: String,
    val language: String,
    val gender: String? = null,
)

@Serializable
data class VoiceLocalModelView(
    val id: String,
    val task: String,
    val name: String,
    val version: String = "",
    val languages: List<String> = emptyList(),
    val voices: List<VoiceLocalModelVoice> = emptyList(),
    val license: String = "",
    val platforms: List<String> = emptyList(),
    val verified: Boolean = true,
    val recommended: Boolean = false,
    val sizeBytes: Long = 0,
    val downloadedBytes: Long = 0,
    val diskStatus: String = "not_installed",
    val memoryStatus: String = "unloaded",
    val activeLeases: Int = 0,
    val error: String? = null,
)

@Serializable
data class VoiceLocalModelsView(
    val available: Boolean = false,
    val health: String = "unavailable",
    val catalogVersion: String = "",
    val retention: String = "balanced",
    val error: String? = null,
    val models: List<VoiceLocalModelView> = emptyList(),
)

@Serializable
data class VoiceLocalModelActionInput(
    val modelId: String,
    val action: String,
)
