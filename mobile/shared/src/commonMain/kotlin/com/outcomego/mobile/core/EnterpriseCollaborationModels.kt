package com.outcomego.mobile.core

import kotlinx.serialization.Serializable

@Serializable
enum class EnterpriseMemberRole(val wireValue: String) {
    MEMBER("member"),
    PROJECT_OWNER("project_owner"),
    GUEST("guest");

    companion object {
        fun fromWire(raw: String?): EnterpriseMemberRole =
            entries.firstOrNull { it.wireValue == raw?.trim()?.lowercase() } ?: MEMBER
    }
}

@Serializable
enum class EnterpriseDelegationDecisionKind(val wireValue: String) {
    ACCEPT("accept"),
    ACCEPT_NARROWED("accept_narrowed"),
    REJECT("reject");
}

@Serializable
enum class EnterpriseDelegationStatus(val wireValue: String) {
    PENDING_ACCEPTANCE("pending_acceptance"),
    ACCEPTED("accepted"),
    IN_PROGRESS("in_progress"),
    PAUSED_POLICY("paused_policy"),
    DELIVERED("delivered"),
    REWORK_REQUESTED("rework_requested"),
    VERIFIED_ACCEPTED("verified_accepted"),
    REJECTED("rejected"),
    CANCELLED("cancelled"),
    REVOKED_ABORTED("revoked_aborted");

    companion object {
        fun fromWire(raw: String?): EnterpriseDelegationStatus =
            entries.firstOrNull { it.wireValue == raw?.trim()?.lowercase() } ?: PENDING_ACCEPTANCE
    }
}

/**
 * Enterprise colleague directory entry. Never carries remote `botId` or direct-control fields.
 */
@Serializable
data class EnterpriseDirectoryEntry(
    val userId: String,
    val displayName: String,
    val department: String? = null,
    val title: String? = null,
    val role: EnterpriseMemberRole = EnterpriseMemberRole.MEMBER,
    val projectIds: List<String> = emptyList(),
    val delegatable: Boolean = true,
    val controllableBot: Boolean = false,
)

@Serializable
data class EnterpriseDelegationScope(
    val projectId: String? = null,
    val allowedResources: List<String>,
    val prohibitedActions: List<String> = emptyList(),
    val allowForwarding: Boolean = true,
    val maxForwardDepth: Int? = null,
)

@Serializable
data class EnterpriseAuthorizedEvidenceRef(
    val evidenceId: String,
    val title: String,
    val summary: String,
    val contentHash: String,
    val sourceType: String,
)

@Serializable
data class EnterpriseLateReceiptNotice(
    val type: String,
    val hubEventId: String,
    val receivedAt: String,
    val deliveryVersion: Int? = null,
    val currentAcceptanceLockVersion: Int,
    val summary: String,
)

@Serializable
data class EnterpriseDelegationSummary(
    val id: String,
    val hubDelegationId: String,
    val direction: String,
    val originInitiatorUserId: String,
    val originOutcomeRef: String,
    val senderUserId: String,
    val assigneeUserId: String,
    val costCenterOrProject: String,
    val purpose: String,
    val scope: EnterpriseDelegationScope,
    val originScopeCeiling: EnterpriseDelegationScope,
    val expectedDeliverable: String,
    val status: EnterpriseDelegationStatus,
    val acceptanceLockVersion: Int = 0,
    val reworkRound: Int = 0,
    val latestDeliveryVersion: Int = 0,
    val needsVerification: Boolean = false,
    val revocationReason: String? = null,
    val deliverySummary: String? = null,
    val evidenceRestricted: Boolean = false,
    val uncoveredGaps: List<String> = emptyList(),
    val authorizedEvidenceRefs: List<EnterpriseAuthorizedEvidenceRef> = emptyList(),
    val lateReceiptNotices: List<EnterpriseLateReceiptNotice> = emptyList(),
) {
    val isAcceptanceLocked: Boolean
        get() = status == EnterpriseDelegationStatus.VERIFIED_ACCEPTED

    val hasRestrictedOrMissingEvidence: Boolean
        get() = evidenceRestricted || uncoveredGaps.isNotEmpty()

    val requiresManualVerification: Boolean
        get() = needsVerification || status == EnterpriseDelegationStatus.REVOKED_ABORTED
}

@Serializable
data class EnterpriseMinimalHandoverManifest(
    val outcomeRef: String,
    val enterpriseId: String,
    val ownerUserId: String,
    val title: String,
    val goalSummary: String,
    val manifestRevision: Int,
    val syncStatus: String,
    val openWorkItemCount: Int = 0,
    val activeDelegationCount: Int = 0,
    val pendingVerificationCount: Int = 0,
)

@Serializable
enum class EnterpriseTemplateKind(val wireValue: String) {
    ENTERPRISE_BOT("enterprise_bot"),
    OUTCOME_WORKFLOW("outcome_workflow");
}

@Serializable
enum class EnterpriseTemplateCatalogStatus(val wireValue: String) {
    PUBLISHED("published"),
    REVOKED("revoked"),
    DEPRECATED("deprecated");
}

@Serializable
enum class EnterpriseTemplatePolicyStatus(val wireValue: String) {
    ACTIVE("active"),
    REVIEW_REQUIRED("review_required"),
    PAUSED_BY_POLICY("paused_by_policy"),
    PAUSED_BY_AUTH("paused_by_auth");
}

@Serializable
data class EnterpriseTemplateRoleSlot(
    val slotKey: String,
    val roleName: String,
    val collaborationMode: String = "self",
)

@Serializable
data class EnterpriseTemplatePluginReq(
    val pluginId: String,
    val scopeHint: String? = null,
)

/**
 * Enterprise template catalog card model. Contains abstract capability hints only —
 * never model names, providers, prices, or budgets.
 */
@Serializable
data class EnterpriseTemplateCatalogItem(
    val templateId: String,
    val templateKind: EnterpriseTemplateKind,
    val title: String,
    val summary: String,
    val latestVersion: String,
    val status: EnterpriseTemplateCatalogStatus = EnterpriseTemplateCatalogStatus.PUBLISHED,
    val audienceLabel: String? = null,
    val capabilityHints: List<String> = emptyList(),
    val roleSlots: List<EnterpriseTemplateRoleSlot> = emptyList(),
    val requiredPlugins: List<EnterpriseTemplatePluginReq> = emptyList(),
    val hasNewerVersion: Boolean = false,
    val revokedReason: String? = null,
    val policyStatus: EnterpriseTemplatePolicyStatus = EnterpriseTemplatePolicyStatus.ACTIVE,
) {
    val canImport: Boolean
        get() = status != EnterpriseTemplateCatalogStatus.REVOKED &&
            policyStatus != EnterpriseTemplatePolicyStatus.PAUSED_BY_POLICY
}

@Serializable
data class EnterpriseWorkflowRoleAssignment(
    val slotKey: String,
    val assigneeType: String, // "self_human" | "self_bot" | "colleague_delegation"
    val botId: String? = null,
    val userId: String? = null,
)

@Serializable
data class EnterpriseWorkflowPluginGrant(
    val pluginId: String,
    val approved: Boolean = false,
)

@Serializable
data class EnterpriseWorkflowReauthDraft(
    val ownerId: String = "",
    val chargebackProjectId: String = "",
    val environmentId: String = "",
    val roleAssignments: List<EnterpriseWorkflowRoleAssignment> = emptyList(),
    val pluginGrants: List<EnterpriseWorkflowPluginGrant> = emptyList(),
    val approvalConfirmed: Boolean = false,
)

data class EnterpriseValidationResult(
    val valid: Boolean,
    val errorCode: String? = null,
    val missingFields: List<String> = emptyList(),
)

private val ALLOWED_CAPABILITY_HINTS = setOf("reasoning", "image", "voice", "browser")

fun sanitizeEnterpriseDirectoryEntry(entry: EnterpriseDirectoryEntry): EnterpriseDirectoryEntry =
    entry.copy(
        userId = entry.userId.trim(),
        displayName = entry.displayName.trim(),
        delegatable = entry.role != EnterpriseMemberRole.GUEST && entry.delegatable,
        controllableBot = false,
    )

fun sanitizeEnterpriseTemplateItem(item: EnterpriseTemplateCatalogItem): EnterpriseTemplateCatalogItem =
    item.copy(
        capabilityHints = item.capabilityHints.map { it.trim().lowercase() }.filter { it in ALLOWED_CAPABILITY_HINTS },
    )

fun validateDelegationDecision(
    delegation: EnterpriseDelegationSummary,
    decision: EnterpriseDelegationDecisionKind,
    narrowedResources: List<String> = emptyList(),
    rejectionReason: String = "",
): EnterpriseValidationResult {
    if (delegation.status != EnterpriseDelegationStatus.PENDING_ACCEPTANCE) {
        return EnterpriseValidationResult(false, errorCode = "delegation_invalid_transition")
    }
    if (decision == EnterpriseDelegationDecisionKind.ACCEPT_NARROWED) {
        val cleaned = narrowedResources.map { it.trim() }.filter { it.isNotEmpty() }
        if (cleaned.isEmpty()) {
            return EnterpriseValidationResult(false, errorCode = "delegation_scope_exceeded", missingFields = listOf("narrowedResources"))
        }
        val allowedSet = delegation.scope.allowedResources.toSet()
        if (cleaned.any { it !in allowedSet }) {
            return EnterpriseValidationResult(false, errorCode = "delegation_scope_exceeded")
        }
    }
    if (decision == EnterpriseDelegationDecisionKind.REJECT && rejectionReason.isBlank()) {
        return EnterpriseValidationResult(false, errorCode = "invalid_request", missingFields = listOf("reason"))
    }
    return EnterpriseValidationResult(true)
}

fun validateOriginPreservingForward(
    parent: EnterpriseDelegationSummary,
    forwardOriginInitiatorUserId: String,
    forwardOriginOutcomeRef: String,
    forwardResources: List<String>,
): EnterpriseValidationResult {
    if (parent.scope.allowForwarding.not()) {
        return EnterpriseValidationResult(false, errorCode = "delegation_scope_exceeded")
    }
    if (
        forwardOriginInitiatorUserId != parent.originInitiatorUserId ||
        forwardOriginOutcomeRef != parent.originOutcomeRef
    ) {
        return EnterpriseValidationResult(false, errorCode = "delegation_origin_mismatch")
    }
    val cleaned = forwardResources.map { it.trim() }.filter { it.isNotEmpty() }
    val ceiling = parent.originScopeCeiling.allowedResources.toSet()
    if (cleaned.isEmpty() || cleaned.any { it !in ceiling }) {
        return EnterpriseValidationResult(false, errorCode = "delegation_scope_exceeded")
    }
    return EnterpriseValidationResult(true)
}

/**
 * Appends a late receipt as a strictly read-only notice without mutating locked acceptance state.
 */
fun appendReadOnlyLateReceipt(
    delegation: EnterpriseDelegationSummary,
    notice: EnterpriseLateReceiptNotice,
): EnterpriseDelegationSummary {
    if (delegation.lateReceiptNotices.any { it.hubEventId == notice.hubEventId }) {
        return delegation
    }
    return delegation.copy(
        lateReceiptNotices = delegation.lateReceiptNotices + notice,
    )
}

/**
 * Validates all mandatory reauthorization fields for instantiating an enterprise Outcome workflow.
 * Never accepts or validates model/provider/price/budget selections.
 */
fun validateWorkflowReauthDraft(
    draft: EnterpriseWorkflowReauthDraft,
    requiredSlots: List<EnterpriseTemplateRoleSlot> = emptyList(),
    requiredPlugins: List<EnterpriseTemplatePluginReq> = emptyList(),
): EnterpriseValidationResult {
    val missing = mutableListOf<String>()
    if (draft.ownerId.isBlank()) missing += "ownerId"
    if (draft.chargebackProjectId.isBlank()) missing += "chargebackProjectId"
    if (draft.environmentId.isBlank()) missing += "environmentId"
    if (!draft.approvalConfirmed) missing += "approvalConfirmed"

    val bySlot = draft.roleAssignments.associateBy { it.slotKey }
    for (slot in requiredSlots) {
        val assigned = bySlot[slot.slotKey]
        if (assigned == null) {
            missing += "roleSlot:${slot.slotKey}"
            continue
        }
        when (assigned.assigneeType) {
            "self_bot" -> if (assigned.botId.isNullOrBlank()) missing += "roleSlot:${slot.slotKey}:botId"
            "colleague_delegation" -> if (assigned.userId.isNullOrBlank()) missing += "roleSlot:${slot.slotKey}:userId"
        }
    }

    val grantsByPlugin = draft.pluginGrants.associateBy { it.pluginId }
    for (plugin in requiredPlugins) {
        if (grantsByPlugin[plugin.pluginId]?.approved != true) {
            missing += "pluginGrant:${plugin.pluginId}"
        }
    }

    return EnterpriseValidationResult(
        valid = missing.isEmpty(),
        errorCode = if (missing.isEmpty()) null else "reauthorization_incomplete",
        missingFields = missing,
    )
}
