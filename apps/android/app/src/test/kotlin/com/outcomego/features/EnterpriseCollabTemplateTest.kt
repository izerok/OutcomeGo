package com.outcomego.features

import com.outcomego.mobile.core.EnterpriseTemplateCatalogItem
import com.outcomego.mobile.core.EnterpriseTemplateCatalogStatus
import com.outcomego.mobile.core.EnterpriseTemplateKind
import com.outcomego.mobile.core.EnterpriseTemplatePluginReq
import com.outcomego.mobile.core.EnterpriseTemplateRoleSlot
import com.outcomego.mobile.core.EnterpriseWorkflowPluginGrant
import com.outcomego.mobile.core.EnterpriseWorkflowReauthDraft
import com.outcomego.mobile.core.EnterpriseWorkflowRoleAssignment
import com.outcomego.mobile.core.validateWorkflowReauthDraft
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class EnterpriseCollabTemplateTest {
    @Test
    fun enterpriseEntriesAreHiddenInPersonalSpaceAndShownInEnterpriseSpace() {
        assertTrue(visibleEnterpriseWorkspaceEntries(isEnterpriseSpace = false).isEmpty())
        assertEquals(
            listOf(EnterpriseWorkspaceEntry.COLLABORATION, EnterpriseWorkspaceEntry.TEMPLATES),
            visibleEnterpriseWorkspaceEntries(isEnterpriseSpace = true),
        )
    }

    @Test
    fun workflowReauthBlocksIncompleteSubmissionAndRejectsRevokedTemplate() {
        val revoked = EnterpriseTemplateCatalogItem(
            templateId = "tpl-revoked",
            templateKind = EnterpriseTemplateKind.OUTCOME_WORKFLOW,
            title = "Deprecated Flow",
            summary = "Revoked",
            latestVersion = "1.0.0",
            status = EnterpriseTemplateCatalogStatus.REVOKED,
            roleSlots = listOf(EnterpriseTemplateRoleSlot("lead", "Lead", "self")),
            requiredPlugins = listOf(EnterpriseTemplatePluginReq("slack")),
        )
        assertFalse(revoked.canImport)

        val missing = validateWorkflowReauthDraft(
            EnterpriseWorkflowReauthDraft(ownerId = "u1"),
            requiredSlots = revoked.roleSlots,
            requiredPlugins = revoked.requiredPlugins,
        )
        assertFalse(missing.valid)
        assertTrue("chargebackProjectId" in missing.missingFields)
        assertTrue("environmentId" in missing.missingFields)
        assertTrue("approvalConfirmed" in missing.missingFields)
        assertTrue("pluginGrant:slack" in missing.missingFields)

        val ok = validateWorkflowReauthDraft(
            EnterpriseWorkflowReauthDraft(
                ownerId = "u1",
                chargebackProjectId = "proj-1",
                environmentId = "env-1",
                roleAssignments = listOf(EnterpriseWorkflowRoleAssignment("lead", "self_human", userId = "u1")),
                pluginGrants = listOf(EnterpriseWorkflowPluginGrant("slack", approved = true)),
                approvalConfirmed = true,
            ),
            requiredSlots = revoked.roleSlots,
            requiredPlugins = revoked.requiredPlugins,
        )
        assertTrue(ok.valid)
    }
}
