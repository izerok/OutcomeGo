package com.outcomego.features

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.Button
import androidx.compose.material3.Checkbox
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import com.outcomego.android.ui.designsystem.SpatialGlassSurface
import com.outcomego.mobile.core.EnterpriseDelegationDecisionKind
import com.outcomego.mobile.core.EnterpriseDelegationSummary
import com.outcomego.mobile.core.EnterpriseDirectoryEntry
import com.outcomego.mobile.core.EnterpriseTemplateCatalogItem
import com.outcomego.mobile.core.EnterpriseTemplateCatalogStatus
import com.outcomego.mobile.core.EnterpriseTemplateKind
import com.outcomego.mobile.core.EnterpriseTemplatePolicyStatus
import com.outcomego.mobile.core.EnterpriseWorkflowPluginGrant
import com.outcomego.mobile.core.EnterpriseWorkflowReauthDraft
import com.outcomego.mobile.core.EnterpriseWorkflowRoleAssignment
import com.outcomego.mobile.core.validateDelegationDecision
import com.outcomego.mobile.core.validateOriginPreservingForward
import com.outcomego.mobile.core.validateWorkflowReauthDraft
import kotlinx.coroutines.launch

enum class EnterpriseWorkspaceEntry {
    COLLABORATION,
    TEMPLATES,
}

/**
 * Only enterprise spaces expose cross-employee collaboration and enterprise template entries.
 */
fun visibleEnterpriseWorkspaceEntries(isEnterpriseSpace: Boolean): List<EnterpriseWorkspaceEntry> =
    if (isEnterpriseSpace) {
        listOf(EnterpriseWorkspaceEntry.COLLABORATION, EnterpriseWorkspaceEntry.TEMPLATES)
    } else {
        emptyList()
    }

@Composable
fun EnterpriseCollabTemplateRouteScreen(
    gateway: FeatureGateway,
    isEnterpriseSpace: Boolean,
    currentUserId: String,
    onBack: () -> Unit,
) {
    if (!isEnterpriseSpace) return

    val scope = rememberCoroutineScope()
    val msgDecisionSaved = localizedText("Delegation decision saved.", "委派裁决已提交。")
    val msgDecisionFailed = localizedText("Decision failed.", "提交委派裁决失败。")
    val msgForwardSuccess = localizedText("Forwarded with immutable origin chain.", "已按不可变原始发起人链完成转派。")
    val msgForwardFailed = localizedText("Forward failed.", "保源转派失败。")
    val msgAcceptanceSaved = localizedText("Acceptance review recorded.", "验收结论已记录。")
    val msgAcceptanceFailed = localizedText("Acceptance review failed.", "提交验收失败。")
    val msgBotImportedPrefix = localizedText("Imported independent Bot", "已导入独立机器人")
    val msgBotImportedSuffix = localizedText("Model bindings stripped.", "个人模型绑定已自动剥离。")
    val msgBotImportFailed = localizedText("Import failed.", "导入机器人模板失败。")
    val msgOutcomeCreatedPrefix = localizedText("Created reauthorized Outcome", "已完成重授权并创建新 Outcome")
    val msgOutcomeCreateFailed = localizedText("Creation failed.", "工作流模板实例化失败。")
    val msgScanPassed = localizedText("Sanitization scan passed.", "脱敏扫描通过，确认后可提交审核。")
    val msgScanBlocked = localizedText("Sanitization scan found blockers.", "脱敏扫描发现阻断项，请先处理。")
    val msgScanFailed = localizedText("Sanitization scan failed.", "脱敏导出扫描失败。")
    var directory by remember(gateway) { mutableStateOf<List<EnterpriseDirectoryEntry>>(emptyList()) }
    var delegations by remember(gateway) { mutableStateOf<List<EnterpriseDelegationSummary>>(emptyList()) }
    var templates by remember(gateway) { mutableStateOf<List<EnterpriseTemplateCatalogItem>>(emptyList()) }
    var statusNotice by remember(gateway) { mutableStateOf<String?>(null) }
    var exportPreview by remember(gateway) { mutableStateOf<EnterpriseTemplateExportPreviewSummary?>(null) }

    suspend fun reloadAll() {
        gateway.loadEnterpriseDirectory().onSuccess { directory = it }
        gateway.loadEnterpriseDelegations().onSuccess { delegations = it }
        gateway.loadEnterpriseTemplateCatalog().onSuccess { templates = it }
    }

    LaunchedEffect(gateway, isEnterpriseSpace) {
        if (isEnterpriseSpace) reloadAll()
    }

    EnterpriseCollabTemplateScreen(
        isEnterpriseSpace = isEnterpriseSpace,
        directory = directory,
        delegations = delegations,
        templates = templates,
        currentUserId = currentUserId,
        statusNotice = statusNotice,
        exportPreview = exportPreview,
        onRefresh = { scope.launch { reloadAll() } },
        onDecideDelegation = { delegationId, kind, narrowed, reason ->
            scope.launch {
                gateway.decideEnterpriseDelegation(delegationId, kind, narrowed, reason).fold(
                    onSuccess = { updated ->
                        delegations = delegations.map { if (it.id == updated.id) updated else it }
                        statusNotice = msgDecisionSaved
                    },
                    onFailure = { statusNotice = it.message ?: msgDecisionFailed },
                )
            }
        },
        onForwardDelegation = { parent, assigneeId, purpose, resources ->
            scope.launch {
                gateway.forwardEnterpriseDelegation(parent, assigneeId, purpose, resources).fold(
                    onSuccess = {
                        statusNotice = msgForwardSuccess
                        reloadAll()
                    },
                    onFailure = { statusNotice = it.message ?: msgForwardFailed },
                )
            }
        },
        onDecideAcceptance = { delegation, decision, reworkNote ->
            scope.launch {
                gateway.decideEnterpriseDelegationAcceptance(
                    delegation.hubDelegationId.ifBlank { delegation.id },
                    decision,
                    delegation.acceptanceLockVersion,
                    reworkNote,
                ).fold(
                    onSuccess = { updated ->
                        delegations = delegations.map { if (it.id == updated.id) updated else it }
                        statusNotice = msgAcceptanceSaved
                    },
                    onFailure = { statusNotice = it.message ?: msgAcceptanceFailed },
                )
            }
        },
        onImportBotTemplate = { item ->
            scope.launch {
                gateway.importEnterpriseBotTemplate(item.templateId, item.latestVersion).fold(
                    onSuccess = { botId ->
                        statusNotice = "$msgBotImportedPrefix ($botId). $msgBotImportedSuffix"
                    },
                    onFailure = { statusNotice = it.message ?: msgBotImportFailed },
                )
            }
        },
        onInstantiateWorkflow = { item, draft ->
            scope.launch {
                gateway.instantiateEnterpriseOutcomeTemplate(item.templateId, item.latestVersion, draft).fold(
                    onSuccess = { outcomeId ->
                        statusNotice = "$msgOutcomeCreatedPrefix ($outcomeId)."
                    },
                    onFailure = { statusNotice = it.message ?: msgOutcomeCreateFailed },
                )
            }
        },
        onPreviewExport = { sourceType, sourceId ->
            scope.launch {
                gateway.previewEnterpriseTemplateExport(sourceType, sourceId).fold(
                    onSuccess = { preview ->
                        exportPreview = preview
                        statusNotice = if (preview.canSubmit) msgScanPassed else msgScanBlocked
                    },
                    onFailure = { statusNotice = it.message ?: msgScanFailed },
                )
            }
        },
        onBack = onBack,
    )
}

@Composable
fun EnterpriseCollabTemplateScreen(
    isEnterpriseSpace: Boolean,
    delegations: List<EnterpriseDelegationSummary>,
    templates: List<EnterpriseTemplateCatalogItem>,
    currentUserId: String,
    onDecideDelegation: (String, EnterpriseDelegationDecisionKind, List<String>, String) -> Unit,
    onImportBotTemplate: (EnterpriseTemplateCatalogItem) -> Unit,
    onInstantiateWorkflow: (EnterpriseTemplateCatalogItem, EnterpriseWorkflowReauthDraft) -> Unit,
    onBack: () -> Unit,
    directory: List<EnterpriseDirectoryEntry> = emptyList(),
    statusNotice: String? = null,
    exportPreview: EnterpriseTemplateExportPreviewSummary? = null,
    onRefresh: (() -> Unit)? = null,
    onForwardDelegation: ((EnterpriseDelegationSummary, String, String, List<String>) -> Unit)? = null,
    onDecideAcceptance: ((EnterpriseDelegationSummary, String, String) -> Unit)? = null,
    onPreviewExport: ((String, String) -> Unit)? = null,
) {
    if (!isEnterpriseSpace) return

    var activeSection by remember { mutableStateOf(EnterpriseWorkspaceEntry.COLLABORATION) }
    var selectedWorkflow by remember { mutableStateOf<EnterpriseTemplateCatalogItem?>(null) }
    var exportSourceType by remember { mutableStateOf("bot") }
    var exportSourceId by remember { mutableStateOf("") }

    FeaturePage(
        title = localizedText("Enterprise Collaboration & Templates", "企业协作与模板"),
        onBack = onBack,
    ) {
        LazyColumn(
            contentPadding = PaddingValues(16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            item {
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    TextButton(onClick = { activeSection = EnterpriseWorkspaceEntry.COLLABORATION }) {
                        Text(
                            (if (activeSection == EnterpriseWorkspaceEntry.COLLABORATION) "✓ " else "") +
                                localizedText("Delegations", "跨员工委派"),
                        )
                    }
                    TextButton(onClick = { activeSection = EnterpriseWorkspaceEntry.TEMPLATES }) {
                        Text(
                            (if (activeSection == EnterpriseWorkspaceEntry.TEMPLATES) "✓ " else "") +
                                localizedText("Enterprise Templates", "企业模板"),
                        )
                    }
                    if (onRefresh != null) {
                        TextButton(onClick = onRefresh) {
                            Text(localizedText("Refresh", "刷新"))
                        }
                    }
                }
            }

            if (!statusNotice.isNullOrBlank()) {
                item {
                    Text(statusNotice, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.primary)
                }
            }

            if (activeSection == EnterpriseWorkspaceEntry.COLLABORATION) {
                if (directory.isNotEmpty()) {
                    item {
                        Text(
                            localizedText("Enterprise Directory (colleagues only, no remote Bot control)", "企业同事目录（仅展示同事，不提供他人机器人控制）"),
                            style = MaterialTheme.typography.labelMedium,
                        )
                    }
                    items(directory, key = { "dir-${it.userId}" }) { entry ->
                        SpatialGlassSurface(modifier = Modifier.fillMaxWidth()) {
                            Column(modifier = Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                Text("${entry.displayName} · ${entry.role.wireValue}", style = MaterialTheme.typography.titleSmall)
                                Text(
                                    listOfNotNull(entry.department, entry.title).joinToString(" · ").ifBlank { entry.userId },
                                    style = MaterialTheme.typography.bodySmall,
                                )
                            }
                        }
                    }
                }
                if (delegations.isEmpty()) {
                    item {
                        Text(
                            localizedText(
                                "No active cross-employee delegations.",
                                "暂无进行中的跨员工委派。",
                            ),
                            style = MaterialTheme.typography.bodyMedium,
                        )
                    }
                } else {
                    items(delegations, key = { it.id }) { delegation ->
                        EnterpriseDelegationCard(
                            delegation = delegation,
                            onDecide = { kind, narrowed, reason ->
                                onDecideDelegation(delegation.hubDelegationId.ifBlank { delegation.id }, kind, narrowed, reason)
                            },
                            onForward = onForwardDelegation,
                            onDecideAcceptance = onDecideAcceptance,
                        )
                    }
                }
            } else {
                if (selectedWorkflow != null) {
                    item {
                        EnterpriseWorkflowReauthCard(
                            template = selectedWorkflow!!,
                            currentUserId = currentUserId,
                            onCancel = { selectedWorkflow = null },
                            onConfirm = { draft ->
                                onInstantiateWorkflow(selectedWorkflow!!, draft)
                                selectedWorkflow = null
                            },
                        )
                    }
                }
                if (onPreviewExport != null) {
                    item {
                        SpatialGlassSurface(modifier = Modifier.fillMaxWidth()) {
                            Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                Text(localizedText("Sanitized Template Export Scan", "角色/工作流模板脱敏扫描"), style = MaterialTheme.typography.titleSmall)
                                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                    TextButton(onClick = { exportSourceType = "bot" }) {
                                        Text((if (exportSourceType == "bot") "✓ " else "") + localizedText("Bot", "机器人"))
                                    }
                                    TextButton(onClick = { exportSourceType = "outcome" }) {
                                        Text((if (exportSourceType == "outcome") "✓ " else "") + localizedText("Accepted Outcome", "已验收 Outcome"))
                                    }
                                }
                                OutlinedTextField(
                                    value = exportSourceId,
                                    onValueChange = { exportSourceId = it },
                                    modifier = Modifier.fillMaxWidth(),
                                    label = { Text(localizedText("Source Bot or Outcome ID", "来源机器人或已验收 Outcome ID")) },
                                    singleLine = true,
                                )
                                Button(
                                    onClick = { onPreviewExport(exportSourceType, exportSourceId.trim()) },
                                    enabled = exportSourceId.isNotBlank(),
                                ) {
                                    Text(localizedText("Run Sanitization Scan", "执行脱敏扫描"))
                                }
                                exportPreview?.let { preview ->
                                    if (preview.strippedFields.isNotEmpty()) {
                                        Text(
                                            localizedText("Stripped: ${preview.strippedFields.joinToString(", ")}", "已自动剥离：${preview.strippedFields.joinToString(", ")}"),
                                            style = MaterialTheme.typography.bodySmall,
                                        )
                                    }
                                    if (preview.blockers.isNotEmpty()) {
                                        Text(
                                            localizedText("Blockers: ${preview.blockers.joinToString("; ")}", "阻断项：${preview.blockers.joinToString("；")}"),
                                            color = MaterialTheme.colorScheme.error,
                                            style = MaterialTheme.typography.bodySmall,
                                        )
                                    }
                                }
                            }
                        }
                    }
                }
                if (templates.isEmpty()) {
                    item {
                        Text(
                            localizedText(
                                "No approved enterprise templates available.",
                                "暂无已批准的企业模板。",
                            ),
                            style = MaterialTheme.typography.bodyMedium,
                        )
                    }
                } else {
                    items(templates, key = { it.templateId }) { item ->
                        EnterpriseTemplateCatalogCard(
                            item = item,
                            onImportBot = { onImportBotTemplate(item) },
                            onStartWorkflowReauth = { selectedWorkflow = item },
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun EnterpriseDelegationCard(
    delegation: EnterpriseDelegationSummary,
    onDecide: (EnterpriseDelegationDecisionKind, List<String>, String) -> Unit,
    onForward: ((EnterpriseDelegationSummary, String, String, List<String>) -> Unit)? = null,
    onDecideAcceptance: ((EnterpriseDelegationSummary, String, String) -> Unit)? = null,
) {
    var narrowedInput by remember(delegation.id) {
        mutableStateOf(delegation.scope.allowedResources.joinToString(", "))
    }
    var rejectReason by remember(delegation.id) { mutableStateOf("") }
    var forwardAssignee by remember(delegation.id) { mutableStateOf("") }
    var forwardPurpose by remember(delegation.id) { mutableStateOf("") }
    var reworkInstructions by remember(delegation.id) { mutableStateOf("") }
    var showForward by remember(delegation.id) { mutableStateOf(false) }
    var validationError by remember(delegation.id) { mutableStateOf<String?>(null) }
    val errNarrowScope = localizedText(
        "Narrowed resources must stay inside the original scope.",
        "缩窄范围必须位于原始授权资源范围内。",
    )
    val errRejectReason = localizedText(
        "Enter a reason before rejecting.",
        "拒绝委派前请填写原因。",
    )
    val errForwardScope = localizedText(
        "Forward scope must stay inside origin ceiling with recipient and purpose filled.",
        "请填写转派同事与用途，且范围不得超出原始授权上限。",
    )
    val errReworkNote = localizedText("Enter rework instructions.", "请填写返工理由。")

    SpatialGlassSurface(modifier = Modifier.fillMaxWidth()) {
        Column(
            modifier = Modifier.padding(14.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text(delegation.purpose, style = MaterialTheme.typography.titleMedium)
            Text(
                localizedText(
                    "Project: ${delegation.costCenterOrProject} · Origin: ${delegation.originInitiatorUserId}",
                    "承担项目：${delegation.costCenterOrProject} · 原始发起人：${delegation.originInitiatorUserId}",
                ),
                style = MaterialTheme.typography.bodySmall,
            )

            if (delegation.requiresManualVerification) {
                Text(
                    localizedText(
                        "Interrupted with unknown external side effects. Verify manually before retrying.",
                        "任务已中断且外部副作用不明，请人工核实后再决定是否继续。",
                    ),
                    color = MaterialTheme.colorScheme.error,
                    style = MaterialTheme.typography.bodySmall,
                )
            }

            if (delegation.hasRestrictedOrMissingEvidence) {
                Text(
                    localizedText(
                        "Evidence restricted or supplementary proof required.",
                        "证据受限或需要补充授权证明材料。",
                    ),
                    color = MaterialTheme.colorScheme.tertiary,
                    style = MaterialTheme.typography.bodySmall,
                )
            }

            if (delegation.isAcceptanceLocked) {
                Text(
                    localizedText(
                        "Acceptance locked (v${delegation.acceptanceLockVersion}).",
                        "验收已锁定（v${delegation.acceptanceLockVersion}）。",
                    ),
                    style = MaterialTheme.typography.labelMedium,
                )
            }

            if (delegation.lateReceiptNotices.isNotEmpty()) {
                Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Text(
                        localizedText(
                            "Late receipt notices (read-only; locked acceptance is preserved):",
                            "迟到回执提示（只读，不覆盖已锁定的验收结论）：",
                        ),
                        style = MaterialTheme.typography.labelSmall,
                    )
                    delegation.lateReceiptNotices.forEach { notice ->
                        Text(
                            "• ${notice.summary}",
                            style = MaterialTheme.typography.bodySmall,
                        )
                    }
                }
            }

            if (delegation.status.wireValue == "pending_acceptance" && delegation.direction == "inbound") {
                OutlinedTextField(
                    value = narrowedInput,
                    onValueChange = { narrowedInput = it },
                    modifier = Modifier.fillMaxWidth(),
                    label = { Text(localizedText("Narrowed scope resources", "缩窄范围资源（逗号分隔）")) },
                    singleLine = true,
                )
                OutlinedTextField(
                    value = rejectReason,
                    onValueChange = { rejectReason = it },
                    modifier = Modifier.fillMaxWidth(),
                    label = { Text(localizedText("Rejection reason (if rejecting)", "拒绝原因（拒绝时填写）")) },
                    singleLine = true,
                )
                validationError?.let { msg ->
                    Text(msg, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall)
                }
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Button(onClick = {
                        validationError = null
                        onDecide(EnterpriseDelegationDecisionKind.ACCEPT, emptyList(), "")
                    }) {
                        Text(localizedText("Accept", "承接"))
                    }
                    OutlinedButton(onClick = {
                        val resources = narrowedInput.split(",").map { it.trim() }.filter { it.isNotEmpty() }
                        val check = validateDelegationDecision(
                            delegation,
                            EnterpriseDelegationDecisionKind.ACCEPT_NARROWED,
                            narrowedResources = resources,
                        )
                        if (check.valid) {
                            validationError = null
                            onDecide(EnterpriseDelegationDecisionKind.ACCEPT_NARROWED, resources, "")
                        } else {
                            validationError = errNarrowScope
                        }
                    }) {
                        Text(localizedText("Narrow", "缩窄承接"))
                    }
                    OutlinedButton(onClick = {
                        val check = validateDelegationDecision(
                            delegation,
                            EnterpriseDelegationDecisionKind.REJECT,
                            rejectionReason = rejectReason,
                        )
                        if (check.valid) {
                            validationError = null
                            onDecide(EnterpriseDelegationDecisionKind.REJECT, emptyList(), rejectReason.trim())
                        } else {
                            validationError = errRejectReason
                        }
                    }) {
                        Text(localizedText("Reject", "拒绝"))
                    }
                }
            }

            if (
                onForward != null &&
                delegation.direction == "inbound" &&
                delegation.scope.allowForwarding &&
                delegation.status.wireValue in setOf("accepted", "in_progress")
            ) {
                TextButton(onClick = { showForward = !showForward }) {
                    Text(localizedText("Forward with immutable origin", "保源转派"))
                }
                if (showForward) {
                    OutlinedTextField(
                        value = forwardAssignee,
                        onValueChange = { forwardAssignee = it },
                        modifier = Modifier.fillMaxWidth(),
                        label = { Text(localizedText("Forward colleague user ID", "转派同事用户 ID")) },
                        singleLine = true,
                    )
                    OutlinedTextField(
                        value = forwardPurpose,
                        onValueChange = { forwardPurpose = it },
                        modifier = Modifier.fillMaxWidth(),
                        label = { Text(localizedText("Sub-delegation purpose", "子委派用途")) },
                        singleLine = true,
                    )
                    Button(onClick = {
                        val resources = narrowedInput.split(",").map { it.trim() }.filter { it.isNotEmpty() }
                        val check = validateOriginPreservingForward(
                            parent = delegation,
                            forwardOriginInitiatorUserId = delegation.originInitiatorUserId,
                            forwardOriginOutcomeRef = delegation.originOutcomeRef,
                            forwardResources = resources,
                        )
                        if (check.valid && forwardAssignee.isNotBlank() && forwardPurpose.isNotBlank()) {
                            validationError = null
                            onForward(delegation, forwardAssignee.trim(), forwardPurpose.trim(), resources)
                            showForward = false
                        } else {
                            validationError = errForwardScope
                        }
                    }) {
                        Text(localizedText("Submit Forward", "提交保源转派"))
                    }
                }
            }

            if (
                onDecideAcceptance != null &&
                delegation.direction == "outbound" &&
                delegation.status.wireValue == "delivered" &&
                !delegation.isAcceptanceLocked
            ) {
                OutlinedTextField(
                    value = reworkInstructions,
                    onValueChange = { reworkInstructions = it },
                    modifier = Modifier.fillMaxWidth(),
                    label = { Text(localizedText("Rework instructions (if requesting rework)", "返工说明（退回返工时必填）")) },
                    singleLine = true,
                )
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Button(onClick = { onDecideAcceptance(delegation, "accept", "") }) {
                        Text(localizedText("Verify & Lock", "验收通过并锁定"))
                    }
                    OutlinedButton(onClick = {
                        if (reworkInstructions.isNotBlank()) {
                            validationError = null
                            onDecideAcceptance(delegation, "request_rework", reworkInstructions.trim())
                        } else {
                            validationError = errReworkNote
                        }
                    }) {
                        Text(localizedText("Request Rework", "退回返工"))
                    }
                }
            }
        }
    }
}

@Composable
private fun EnterpriseTemplateCatalogCard(
    item: EnterpriseTemplateCatalogItem,
    onImportBot: () -> Unit,
    onStartWorkflowReauth: () -> Unit,
) {
    SpatialGlassSurface(modifier = Modifier.fillMaxWidth()) {
        Column(
            modifier = Modifier.padding(14.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Text("${item.title} · v${item.latestVersion}", style = MaterialTheme.typography.titleMedium)
            Text(item.summary, style = MaterialTheme.typography.bodySmall)
            if (item.hasNewerVersion && item.status != EnterpriseTemplateCatalogStatus.REVOKED) {
                Text(
                    localizedText(
                        "New version available for new creations only.",
                        "有新版本可用（仅用于新建，不修改在途计划与个人记忆）。",
                    ),
                    style = MaterialTheme.typography.labelSmall,
                )
            }
            if (item.status == EnterpriseTemplateCatalogStatus.REVOKED) {
                Text(
                    localizedText(
                        "Revoked by enterprise policy — new imports blocked.",
                        "该模板已被企业策略撤回，禁止新导入。",
                    ),
                    color = MaterialTheme.colorScheme.error,
                    style = MaterialTheme.typography.bodySmall,
                )
            }
            if (item.policyStatus == EnterpriseTemplatePolicyStatus.PAUSED_BY_POLICY) {
                Text(
                    localizedText(
                        "Paused due to mandatory enterprise policy update.",
                        "受企业强制策略变更影响已暂停，待复核重授权。",
                    ),
                    color = MaterialTheme.colorScheme.error,
                    style = MaterialTheme.typography.bodySmall,
                )
            }
            if (item.templateKind == EnterpriseTemplateKind.ENTERPRISE_BOT) {
                Button(onClick = onImportBot, enabled = item.canImport) {
                    Text(localizedText("Import Independent Bot", "导入为独立机器人"))
                }
            } else {
                Button(onClick = onStartWorkflowReauth, enabled = item.canImport) {
                    Text(localizedText("Reauthorize & Create Outcome", "重授权并创建 Outcome"))
                }
            }
        }
    }
}

@Composable
private fun EnterpriseWorkflowReauthCard(
    template: EnterpriseTemplateCatalogItem,
    currentUserId: String,
    onCancel: () -> Unit,
    onConfirm: (EnterpriseWorkflowReauthDraft) -> Unit,
) {
    var ownerId by remember(template.templateId) { mutableStateOf(currentUserId) }
    var chargebackProjectId by remember(template.templateId) { mutableStateOf("") }
    var environmentId by remember(template.templateId) { mutableStateOf("") }
    var approvalConfirmed by remember(template.templateId) { mutableStateOf(false) }
    var pluginApproved by remember(template.templateId) {
        mutableStateOf(template.requiredPlugins.associate { it.pluginId to false })
    }
    var slotAssigneeIds by remember(template.templateId) {
        mutableStateOf(
            template.roleSlots.associate {
                it.slotKey to if (it.collaborationMode == "cross_employee_delegation") "" else currentUserId
            },
        )
    }

    val draft = EnterpriseWorkflowReauthDraft(
        ownerId = ownerId.trim(),
        chargebackProjectId = chargebackProjectId.trim(),
        environmentId = environmentId.trim(),
        roleAssignments = template.roleSlots.map { slot ->
            val targetId = slotAssigneeIds[slot.slotKey].orEmpty().trim()
            EnterpriseWorkflowRoleAssignment(
                slotKey = slot.slotKey,
                assigneeType = if (slot.collaborationMode == "cross_employee_delegation") {
                    "colleague_delegation"
                } else {
                    "self_human"
                },
                userId = targetId.ifBlank { null },
            )
        },
        pluginGrants = template.requiredPlugins.map { plugin ->
            EnterpriseWorkflowPluginGrant(
                pluginId = plugin.pluginId,
                approved = pluginApproved[plugin.pluginId] == true,
            )
        },
        approvalConfirmed = approvalConfirmed,
    )
    val validation = validateWorkflowReauthDraft(draft, template.roleSlots, template.requiredPlugins)

    SpatialGlassSurface(modifier = Modifier.fillMaxWidth()) {
        Column(
            modifier = Modifier.padding(14.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text(
                localizedText("Workflow Reauthorization", "工作流重授权确认") + ": ${template.title}",
                style = MaterialTheme.typography.titleMedium,
            )
            Text(
                localizedText(
                    "Models are managed centrally by enterprise Hub. Confirm owner, project, environment, grants, and approvals.",
                    "企业模型由 Hub 统一提供。请确认负责人、承担项目、执行环境、插件授权与审批重确认。",
                ),
                style = MaterialTheme.typography.bodySmall,
            )
            OutlinedTextField(
                value = ownerId,
                onValueChange = { ownerId = it },
                modifier = Modifier.fillMaxWidth(),
                label = { Text(localizedText("Outcome owner ID", "负责人 ID")) },
                singleLine = true,
            )
            OutlinedTextField(
                value = chargebackProjectId,
                onValueChange = { chargebackProjectId = it },
                modifier = Modifier.fillMaxWidth(),
                label = { Text(localizedText("Chargeback project or department", "承担项目或部门")) },
                singleLine = true,
            )
            OutlinedTextField(
                value = environmentId,
                onValueChange = { environmentId = it },
                modifier = Modifier.fillMaxWidth(),
                label = { Text(localizedText("Approved execution environment", "获准执行环境 ID")) },
                singleLine = true,
            )
            template.roleSlots.forEach { slot ->
                OutlinedTextField(
                    value = slotAssigneeIds[slot.slotKey].orEmpty(),
                    onValueChange = { value -> slotAssigneeIds = slotAssigneeIds + (slot.slotKey to value) },
                    modifier = Modifier.fillMaxWidth(),
                    label = { Text("${slot.roleName} (${slot.slotKey})") },
                    singleLine = true,
                )
            }
            template.requiredPlugins.forEach { plugin ->
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Checkbox(
                        checked = pluginApproved[plugin.pluginId] == true,
                        onCheckedChange = { checked ->
                            pluginApproved = pluginApproved + (plugin.pluginId to checked)
                        },
                    )
                    Text(plugin.pluginId, style = MaterialTheme.typography.bodySmall)
                }
            }
            Row(verticalAlignment = Alignment.CenterVertically) {
                Checkbox(checked = approvalConfirmed, onCheckedChange = { approvalConfirmed = it })
                Text(
                    localizedText(
                        "Re-evaluate all approval gates without inheriting past approvals",
                        "重新确认全部审批节点（不继承历史审批）",
                    ),
                    style = MaterialTheme.typography.bodySmall,
                )
            }
            if (!validation.valid) {
                Text(
                    localizedText(
                        "Missing required items: ${validation.missingFields.joinToString(", ")}",
                        "缺少必填重授权项：${validation.missingFields.joinToString(", ")}",
                    ),
                    color = MaterialTheme.colorScheme.error,
                    style = MaterialTheme.typography.bodySmall,
                )
            }
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedButton(onClick = onCancel) {
                    Text(localizedText("Cancel", "取消"))
                }
                Button(onClick = { onConfirm(draft) }, enabled = validation.valid) {
                    Text(localizedText("Confirm & Create", "确认并创建"))
                }
            }
        }
    }
}
