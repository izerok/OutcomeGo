package com.outcomego.mobile.core

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class EnterpriseCollaborationTests {
    private fun sampleDelegation(
        status: EnterpriseDelegationStatus = EnterpriseDelegationStatus.PENDING_ACCEPTANCE,
        acceptanceLockVersion: Int = 1,
    ) = EnterpriseDelegationSummary(
        id = "del-1",
        hubDelegationId = "hub-del-1",
        direction = "inbound",
        originInitiatorUserId = "user-alice",
        originOutcomeRef = "ent:e1:outcome:o1",
        senderUserId = "user-alice",
        assigneeUserId = "user-bob",
        costCenterOrProject = "proj-q4",
        purpose = "Reconcile Q4 revenue",
        scope = EnterpriseDelegationScope(
            projectId = "proj-q4",
            allowedResources = listOf("ledger:q4", "summary:q4"),
            allowForwarding = true,
        ),
        originScopeCeiling = EnterpriseDelegationScope(
            projectId = "proj-q4",
            allowedResources = listOf("ledger:q4", "summary:q4"),
            allowForwarding = true,
        ),
        expectedDeliverable = "Verified Q4 summary",
        status = status,
        acceptanceLockVersion = acceptanceLockVersion,
    )

    @Test
    fun directorySanitizationEnforcesNonControllableBotAndGuestRestriction() {
        val member = sanitizeEnterpriseDirectoryEntry(
            EnterpriseDirectoryEntry(
                userId = " user-alice ",
                displayName = " Alice ",
                role = EnterpriseMemberRole.MEMBER,
                delegatable = true,
                controllableBot = true,
            ),
        )
        assertEquals("user-alice", member.userId)
        assertFalse(member.controllableBot)
        assertTrue(member.delegatable)

        val guest = sanitizeEnterpriseDirectoryEntry(
            EnterpriseDirectoryEntry(
                userId = "user-guest",
                displayName = "External Guest",
                role = EnterpriseMemberRole.GUEST,
                delegatable = true,
                controllableBot = true,
            ),
        )
        assertFalse(guest.delegatable)
        assertFalse(guest.controllableBot)
    }

    @Test
    fun threeStateDecisionAndOriginPreservingForwardValidation() {
        val pending = sampleDelegation()
        assertTrue(validateDelegationDecision(pending, EnterpriseDelegationDecisionKind.ACCEPT).valid)
        assertTrue(
            validateDelegationDecision(
                pending,
                EnterpriseDelegationDecisionKind.ACCEPT_NARROWED,
                narrowedResources = listOf("ledger:q4"),
            ).valid,
        )
        assertEquals(
            "delegation_scope_exceeded",
            validateDelegationDecision(
                pending,
                EnterpriseDelegationDecisionKind.ACCEPT_NARROWED,
                narrowedResources = listOf("payroll:secret"),
            ).errorCode,
        )
        assertFalse(
            validateDelegationDecision(
                pending,
                EnterpriseDelegationDecisionKind.REJECT,
                rejectionReason = "",
            ).valid,
        )

        assertTrue(
            validateOriginPreservingForward(
                pending,
                forwardOriginInitiatorUserId = "user-alice",
                forwardOriginOutcomeRef = "ent:e1:outcome:o1",
                forwardResources = listOf("ledger:q4"),
            ).valid,
        )
        assertEquals(
            "delegation_origin_mismatch",
            validateOriginPreservingForward(
                pending,
                forwardOriginInitiatorUserId = "user-spoofed",
                forwardOriginOutcomeRef = "ent:e1:outcome:o1",
                forwardResources = listOf("ledger:q4"),
            ).errorCode,
        )
        assertEquals(
            "delegation_scope_exceeded",
            validateOriginPreservingForward(
                pending,
                forwardOriginInitiatorUserId = "user-alice",
                forwardOriginOutcomeRef = "ent:e1:outcome:o1",
                forwardResources = listOf("ledger:q4", "unscoped:file"),
            ).errorCode,
        )
    }

    @Test
    fun lateReceiptRemainsReadOnlyAndPreservesLockedAcceptance() {
        val locked = sampleDelegation(
            status = EnterpriseDelegationStatus.VERIFIED_ACCEPTED,
            acceptanceLockVersion = 3,
        )
        assertTrue(locked.isAcceptanceLocked)
        val notice = EnterpriseLateReceiptNotice(
            type = "late_delivery",
            hubEventId = "evt-late-1",
            receivedAt = "2026-12-15T12:00:00Z",
            deliveryVersion = 2,
            currentAcceptanceLockVersion = 3,
            summary = "Late appendix received after acceptance lock",
        )
        val updated = appendReadOnlyLateReceipt(appendReadOnlyLateReceipt(locked, notice), notice)
        assertEquals(EnterpriseDelegationStatus.VERIFIED_ACCEPTED, updated.status)
        assertEquals(3, updated.acceptanceLockVersion)
        assertEquals(1, updated.lateReceiptNotices.size)
    }

    @Test
    fun workflowReauthBlocksMissingFieldsAndStripsInvalidCapabilityHints() {
        val item = sanitizeEnterpriseTemplateItem(
            EnterpriseTemplateCatalogItem(
                templateId = "tpl-wf-1",
                templateKind = EnterpriseTemplateKind.OUTCOME_WORKFLOW,
                title = "Quarterly Close",
                summary = "Reusable enterprise workflow",
                latestVersion = "2.0.0",
                capabilityHints = listOf("reasoning", "gpt-4o", "voice"),
                roleSlots = listOf(
                    EnterpriseTemplateRoleSlot("analyst", "Analyst", "self"),
                    EnterpriseTemplateRoleSlot("reviewer", "Reviewer", "cross_employee_delegation"),
                ),
                requiredPlugins = listOf(EnterpriseTemplatePluginReq("notion", "read")),
            ),
        )
        assertEquals(listOf("reasoning", "voice"), item.capabilityHints)
        assertTrue(item.canImport)
        assertFalse(item.copy(status = EnterpriseTemplateCatalogStatus.REVOKED).canImport)

        val incomplete = validateWorkflowReauthDraft(
            EnterpriseWorkflowReauthDraft(ownerId = "user-alice"),
            requiredSlots = item.roleSlots,
            requiredPlugins = item.requiredPlugins,
        )
        assertFalse(incomplete.valid)
        assertEquals("reauthorization_incomplete", incomplete.errorCode)
        assertTrue("chargebackProjectId" in incomplete.missingFields)
        assertTrue("environmentId" in incomplete.missingFields)
        assertTrue("approvalConfirmed" in incomplete.missingFields)
        assertTrue("roleSlot:reviewer" in incomplete.missingFields)
        assertTrue("pluginGrant:notion" in incomplete.missingFields)

        val complete = validateWorkflowReauthDraft(
            EnterpriseWorkflowReauthDraft(
                ownerId = "user-alice",
                chargebackProjectId = "dept-fin",
                environmentId = "cloud-std-1",
                roleAssignments = listOf(
                    EnterpriseWorkflowRoleAssignment("analyst", "self_human", userId = "user-alice"),
                    EnterpriseWorkflowRoleAssignment("reviewer", "colleague_delegation", userId = "user-bob"),
                ),
                pluginGrants = listOf(EnterpriseWorkflowPluginGrant("notion", approved = true)),
                approvalConfirmed = true,
            ),
            requiredSlots = item.roleSlots,
            requiredPlugins = item.requiredPlugins,
        )
        assertTrue(complete.valid)
        assertTrue(complete.missingFields.isEmpty())
    }
}
