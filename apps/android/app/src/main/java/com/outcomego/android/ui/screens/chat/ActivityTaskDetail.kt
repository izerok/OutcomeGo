package com.outcomego.android.ui.screens.chat

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.ScrollState
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.ExpandMore
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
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
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import com.outcomego.android.R
import com.outcomego.android.data.PanelApproval
import com.outcomego.android.data.PanelApprovalKindLabel
import com.outcomego.android.data.PanelApprovalActionLabel
import com.outcomego.android.data.PanelNetworkModeLabel
import com.outcomego.android.data.PanelOp
import com.outcomego.android.data.PanelOpKindLabel
import com.outcomego.android.data.PanelTask
import com.outcomego.android.data.PanelTaskDetail
import com.outcomego.android.data.formatPanelElapsedCoarse
import com.outcomego.android.data.panelApprovalKindLabel
import com.outcomego.android.data.panelApproveActionLabel
import com.outcomego.android.data.panelDefaultOpIndex
import com.outcomego.android.data.panelNetworkModeLabel
import com.outcomego.android.data.panelOpKindLabel
import com.outcomego.android.data.panelOpSubtitle
import com.outcomego.android.ui.designsystem.SpatialIconOrb
import com.outcomego.android.ui.designsystem.SpatialTheme
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/**
 * One task's step log, stacked for a phone: the action list on top (status,
 * human action name, kind, time — never command text), the selected step's
 * detail below (masked command, exit code, output expanded by default).
 * Live panel refreshes reload the log without stealing the selected step.
 */
@Composable
internal fun ActivityTaskDetailSheet(
    botName: String,
    task: PanelTask,
    approval: PanelApproval?,
    busyApprovalId: String?,
    refreshKey: String?,
    onClose: () -> Unit,
    onLoadTask: suspend (String) -> Result<PanelTaskDetail>,
    onApprove: (PanelApproval) -> Unit,
    onReject: (PanelApproval) -> Unit,
) {
    val colors = SpatialTheme.colors
    var detail by remember(task.id) { mutableStateOf<PanelTaskDetail?>(null) }
    var loadError by remember(task.id) { mutableStateOf(false) }
    var stale by remember(task.id) { mutableStateOf(false) }
    var selectedOpId by remember(task.id) { mutableStateOf<String?>(null) }
    var reloadTick by remember(task.id) { mutableStateOf(0) }
    val listState = rememberLazyListState()

    LaunchedEffect(task.id, refreshKey, reloadTick) {
        val initial = detail == null
        onLoadTask(task.id)
            .onSuccess { next ->
                detail = next
                loadError = false
                stale = false
                val keep = selectedOpId
                if (keep == null || next.ops.none { it.id == keep }) {
                    val index = panelDefaultOpIndex(next.ops)
                    selectedOpId = if (index >= 0) next.ops[index].id else null
                }
            }
            .onFailure {
                if (initial) {
                    detail = PanelTaskDetail(task = task, ops = emptyList(), null, false)
                    loadError = true
                } else {
                    stale = true
                }
            }
    }
    val ops = detail?.ops.orEmpty()
    val selectedOp = ops.firstOrNull { it.id == selectedOpId }
    LaunchedEffect(selectedOpId, ops.size) {
        val index = ops.indexOfFirst { it.id == selectedOpId }
        if (index >= 0) listState.animateScrollToItem(index)
    }
    BackHandler { onClose() }

    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(colors.canvasBase)
            .testTag("activity-task-detail"),
    ) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .statusBarsPadding()
                .navigationBarsPadding(),
        ) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 12.dp, vertical = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                SpatialIconOrb(
                    icon = Icons.AutoMirrored.Filled.ArrowBack,
                    contentDescription = stringResource(R.string.activity_back_to_panel),
                    onClick = onClose,
                    testTag = "activity-task-back",
                )
                Spacer(Modifier.weight(1f))
                SpatialIconOrb(
                    icon = Icons.Outlined.Close,
                    contentDescription = stringResource(R.string.activity_close),
                    onClick = onClose,
                    testTag = "activity-task-close",
                )
            }
            Column(modifier = Modifier.padding(horizontal = 20.dp)) {
                Text(
                    text = panelTemplateText(task.title),
                    style = MaterialTheme.typography.titleLarge.copy(
                        fontWeight = FontWeight.SemiBold,
                        fontSize = 17.sp,
                    ),
                    color = colors.textPrimary,
                )
                Row(
                    modifier = Modifier.padding(top = 2.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Text(
                        text = botName,
                        style = MaterialTheme.typography.bodySmall.copy(fontSize = 12.sp),
                        color = colors.textSecondary,
                    )
                    Text("·", color = colors.textSecondary, fontSize = 12.sp)
                    PanelStatusIcon(task.status, Modifier.size(14.dp))
                    Text(
                        text = panelTaskStatusLabel(task),
                        style = MaterialTheme.typography.bodySmall.copy(
                            fontSize = 12.sp,
                            fontWeight = FontWeight.Medium,
                        ),
                        color = panelStatusColor(task.status),
                    )
                    Text("·", color = colors.textSecondary, fontSize = 12.sp)
                    Text(
                        text = panelTimeText(task.startedAt),
                        style = MaterialTheme.typography.bodySmall.copy(fontSize = 12.sp),
                        color = colors.textSecondary,
                    )
                }
                val detailLine = task.detailLine?.let { panelTemplateText(it) }
                if (detailLine != null && detailLine != panelTaskStatusLabel(task)) {
                    Text(
                        text = detailLine,
                        style = MaterialTheme.typography.bodySmall.copy(fontSize = 12.5.sp),
                        color = colors.textSecondary,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.padding(top = 2.dp),
                    )
                }
            }
            Spacer(Modifier.height(8.dp))
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(0.65.dp)
                    .background(colors.hairline),
            )
            if (detail != null && ops.isNotEmpty() && (stale || detail?.truncated == true)) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(colors.warning.copy(alpha = 0.08f))
                        .padding(horizontal = 20.dp, vertical = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        text = listOfNotNull(
                            if (stale) {
                                stringResource(R.string.activity_steps_refresh_failed)
                            } else {
                                null
                            },
                            if (detail?.truncated == true) {
                                stringResource(R.string.activity_steps_truncated)
                            } else {
                                null
                            },
                        ).joinToString(" "),
                        style = MaterialTheme.typography.bodySmall.copy(fontSize = 12.5.sp),
                        color = colors.textSecondary,
                        modifier = Modifier.weight(1f),
                    )
                    if (stale) {
                        TextButton(
                            onClick = { reloadTick += 1 },
                            modifier = Modifier.heightIn(min = 44.dp),
                        ) {
                            Text(
                                stringResource(R.string.activity_retry),
                                color = colors.textPrimary,
                            )
                        }
                    }
                }
            }
            when {
                detail == null -> {
                    Box(
                        modifier = Modifier
                            .weight(1f)
                            .fillMaxWidth(),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(
                            text = stringResource(R.string.activity_loading),
                            style = MaterialTheme.typography.bodyMedium.copy(fontSize = 13.sp),
                            color = colors.textSecondary,
                        )
                    }
                }
                ops.isEmpty() -> {
                    Column(
                        modifier = Modifier
                            .weight(1f)
                            .fillMaxWidth()
                            .padding(horizontal = 20.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.Center,
                    ) {
                        Text(
                            text = stringResource(
                                if (loadError) {
                                    R.string.activity_task_load_failed
                                } else {
                                    R.string.activity_no_steps
                                },
                            ),
                            style = MaterialTheme.typography.bodyMedium.copy(fontSize = 13.sp),
                            color = colors.textSecondary,
                            textAlign = TextAlign.Center,
                        )
                        if (loadError) {
                            TextButton(
                                onClick = { reloadTick += 1 },
                                modifier = Modifier.heightIn(min = 44.dp),
                            ) {
                                Text(
                                    stringResource(R.string.activity_retry),
                                    color = colors.accent,
                                )
                            }
                        }
                    }
                }
                else -> {
                    LazyColumn(
                        state = listState,
                        modifier = Modifier
                            .weight(1f)
                            .fillMaxWidth()
                            .padding(horizontal = 12.dp, vertical = 8.dp)
                            .testTag("activity-op-list"),
                    ) {
                        items(ops, key = { it.id }) { op ->
                            PanelOpRow(
                                op = op,
                                selected = op.id == selectedOpId,
                                onSelect = { selectedOpId = op.id },
                            )
                        }
                    }
                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(0.65.dp)
                            .background(colors.hairline),
                    )
                    Box(
                        modifier = Modifier
                            .weight(1.2f)
                            .fillMaxWidth(),
                    ) {
                        if (selectedOp != null) {
                            PanelOpDetail(op = selectedOp, botName = botName)
                        } else {
                            Text(
                                text = stringResource(R.string.activity_pick_step),
                                style = MaterialTheme.typography.bodyMedium.copy(fontSize = 13.sp),
                                color = colors.textSecondary,
                                modifier = Modifier.padding(horizontal = 20.dp, vertical = 16.dp),
                            )
                        }
                    }
                }
            }
            if (approval != null) {
                val green = frostedGreen()
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(green.background)
                        .border(0.65.dp, green.border)
                        .padding(horizontal = 16.dp, vertical = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Text(
                        text = "${stringResource(R.string.activity_waiting_approval)} · " +
                            panelApprovalTitleText(approval.title),
                        style = MaterialTheme.typography.bodyMedium.copy(fontSize = 13.sp),
                        color = green.text,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f),
                    )
                    TextButton(
                        onClick = { onReject(approval) },
                        enabled = busyApprovalId == null,
                        modifier = Modifier.heightIn(min = 44.dp),
                    ) {
                        Text(stringResource(R.string.activity_reject), color = colors.danger)
                    }
                    Box(
                        modifier = Modifier
                            .heightIn(min = 44.dp)
                            .clip(CircleShape)
                            .background(colors.textPrimary)
                            .clickable(
                                role = Role.Button,
                                enabled = busyApprovalId == null,
                                onClick = { onApprove(approval) },
                            )
                            .padding(horizontal = 14.dp, vertical = 10.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(
                            text = stringResource(R.string.activity_review_approve),
                            style = MaterialTheme.typography.bodyMedium.copy(
                                fontSize = 13.sp,
                                fontWeight = FontWeight.SemiBold,
                            ),
                            color = colors.canvasBase,
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun PanelOpRow(op: PanelOp, selected: Boolean, onSelect: () -> Unit) {
    val colors = SpatialTheme.colors
    val subtitle = panelOpSubtitle(op)
    val subtitleParts = listOfNotNull(
        subtitle.kindLabel?.let { panelOpKindText(it) },
        subtitle.repeatCount?.let { stringResource(R.string.activity_times_count, it) },
        subtitle.durationSeconds?.let { formatPanelElapsedCoarse(it) },
    )
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 44.dp)
            .clip(RoundedCornerShape(8.dp))
            .background(if (selected) colors.glassSubtle else Color.Transparent)
            .clickable(role = Role.Button, onClick = onSelect)
            .semantics { this.selected = selected }
            .padding(horizontal = 12.dp, vertical = 6.dp)
            .testTag("activity-op-${op.id}"),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        if (selected) {
            Box(
                modifier = Modifier
                    .width(2.dp)
                    .height(28.dp)
                    .clip(CircleShape)
                    .background(colors.textPrimary),
            )
        }
        PanelStatusIcon(op.status)
        Column(modifier = Modifier.weight(1f)) {
            Text(
                text = panelTemplateText(op.title),
                style = MaterialTheme.typography.bodyMedium.copy(
                    fontSize = 13.5.sp,
                    fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                ),
                color = colors.textPrimary,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            if (subtitleParts.isNotEmpty()) {
                Text(
                    text = subtitleParts.joinToString(" · "),
                    style = MaterialTheme.typography.bodySmall.copy(fontSize = 11.sp),
                    color = colors.textSecondary,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
        Text(
            text = panelClockText(op.startedAt),
            style = MaterialTheme.typography.bodySmall.copy(fontSize = 11.sp),
            color = colors.textSecondary,
        )
    }
}

@Composable
internal fun panelOpKindText(label: PanelOpKindLabel): String = stringResource(
    when (label) {
        PanelOpKindLabel.Command -> R.string.activity_op_command
        PanelOpKindLabel.ToolCall -> R.string.activity_op_tool
        PanelOpKindLabel.FileChange -> R.string.activity_op_file
        PanelOpKindLabel.Message -> R.string.activity_op_message
        PanelOpKindLabel.Thinking -> R.string.activity_op_thinking
        PanelOpKindLabel.Compaction -> R.string.activity_op_compaction
        PanelOpKindLabel.Error -> R.string.activity_op_error
        PanelOpKindLabel.Approval -> R.string.activity_op_approval
        PanelOpKindLabel.Waiting -> R.string.activity_op_waiting
        PanelOpKindLabel.Browser -> R.string.activity_op_browser
        PanelOpKindLabel.Search -> R.string.activity_op_search
        PanelOpKindLabel.Step -> R.string.activity_op_step
    },
)

@Composable
private fun PanelOpDetail(op: PanelOp, botName: String) {
    val colors = SpatialTheme.colors
    val clipboard = LocalClipboardManager.current
    var outputOpen by remember(op.id) { mutableStateOf(true) }
    var copied by remember(op.id) { mutableStateOf(false) }
    LaunchedEffect(copied) {
        if (copied) {
            delay(2_000)
            copied = false
        }
    }
    val subtitle = panelOpSubtitle(op)
    Column(
        modifier = Modifier
            .fillMaxSize()
            .verticalScroll(remember(op.id) { ScrollState(0) })
            .padding(horizontal = 20.dp, vertical = 16.dp)
            .testTag("activity-op-detail"),
    ) {
        Text(
            text = panelTemplateText(op.title),
            style = MaterialTheme.typography.titleMedium.copy(
                fontWeight = FontWeight.SemiBold,
                fontSize = 16.sp,
            ),
            color = colors.textPrimary,
        )
        Row(
            modifier = Modifier.padding(top = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Text(botName, fontSize = 12.sp, color = colors.textSecondary)
            Text("·", fontSize = 12.sp, color = colors.textSecondary)
            Text(panelTimeText(op.startedAt), fontSize = 12.sp, color = colors.textSecondary)
            val kindText = panelOpKindText(panelOpKindLabel(op.kind))
            if (kindText != panelTemplateText(op.title)) {
                Text("·", fontSize = 12.sp, color = colors.textSecondary)
                Text(kindText, fontSize = 12.sp, color = colors.textSecondary)
            }
            subtitle.durationSeconds?.let { duration ->
                Text("·", fontSize = 12.sp, color = colors.textSecondary)
                Text(
                    formatPanelElapsedCoarse(duration),
                    fontSize = 12.sp,
                    color = colors.textSecondary,
                )
            }
            PanelStatusIcon(op.status, Modifier.size(14.dp))
            Text(
                text = panelStatusLabel(op.status),
                fontSize = 12.sp,
                fontWeight = FontWeight.Medium,
                color = panelStatusColor(op.status),
            )
        }
        op.detail?.let { detail ->
            Text(
                text = if (op.kind == "approval") {
                    panelApprovalTitleText(detail)
                } else {
                    detail
                },
                style = MaterialTheme.typography.bodyMedium.copy(fontSize = 13.sp),
                color = colors.textPrimary,
                modifier = Modifier.padding(top = 16.dp),
            )
        }
        op.toolName?.let { toolName ->
            Row(modifier = Modifier.padding(top = 16.dp)) {
                Text(
                    text = "${stringResource(R.string.activity_tool_name)} ",
                    fontSize = 12.sp,
                    color = colors.textSecondary,
                )
                Text(
                    text = toolName,
                    fontSize = 12.sp,
                    fontFamily = FontFamily.Monospace,
                    color = colors.textPrimary,
                )
            }
        }
        if (op.kind == "reasoning" && op.detail == null &&
            op.command == null && op.output == null
        ) {
            val repeat = op.repeatCount?.takeIf { it > 1 }
            Text(
                text = listOfNotNull(
                    repeat?.let { stringResource(R.string.activity_times_count, it) },
                    stringResource(R.string.activity_thinking_note),
                ).joinToString(" · "),
                style = MaterialTheme.typography.bodyMedium.copy(fontSize = 13.sp),
                color = colors.textSecondary,
                modifier = Modifier.padding(top = 16.dp),
            )
        }
        op.command?.let { command ->
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(top = 16.dp)
                    .clip(RoundedCornerShape(10.dp))
                    .background(colors.codeSurface),
            ) {
                Row(
                    modifier = Modifier.padding(start = 12.dp, end = 4.dp, top = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        text = stringResource(R.string.activity_command).uppercase(),
                        style = MaterialTheme.typography.labelSmall.copy(
                            fontSize = 11.sp,
                            fontWeight = FontWeight.Medium,
                            letterSpacing = 0.6.sp,
                        ),
                        color = colors.textSecondary,
                    )
                    Spacer(Modifier.weight(1f))
                    op.exitCode?.let { exitCode -> PanelExitPill(exitCode) }
                    TextButton(
                        onClick = {
                            // Copies the masked command exactly as shown; the
                            // original never reaches this screen.
                            clipboard.setText(AnnotatedString(command))
                            copied = true
                        },
                        modifier = Modifier.heightIn(min = 44.dp),
                    ) {
                        Text(
                            text = stringResource(
                                if (copied) R.string.activity_copied
                                else R.string.activity_copy_command,
                            ),
                            fontSize = 12.sp,
                            color = colors.accent,
                        )
                    }
                }
                Text(
                    text = command,
                    style = MaterialTheme.typography.bodySmall.copy(
                        fontSize = 12.sp,
                        lineHeight = 20.sp,
                    ),
                    fontFamily = FontFamily.Monospace,
                    color = colors.textPrimary,
                    modifier = Modifier.padding(start = 12.dp, end = 12.dp, bottom = 12.dp),
                )
                if (op.commandTruncated) {
                    Text(
                        text = stringResource(R.string.activity_command_truncated),
                        fontSize = 12.sp,
                        color = colors.textSecondary,
                        modifier = Modifier.padding(start = 12.dp, end = 12.dp, bottom = 10.dp),
                    )
                }
            }
        }
        if (op.command == null) {
            op.exitCode?.let { exitCode ->
                Box(modifier = Modifier.padding(top = 16.dp)) { PanelExitPill(exitCode) }
            }
        }
        op.output?.let { output ->
            Column(modifier = Modifier.padding(top = 12.dp)) {
                Row(
                    modifier = Modifier
                        .heightIn(min = 44.dp)
                        .clip(CircleShape)
                        .clickable(role = Role.Button) { outputOpen = !outputOpen }
                        .padding(horizontal = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Icon(
                        imageVector = Icons.Outlined.ExpandMore,
                        contentDescription = null,
                        tint = colors.textPrimary,
                        modifier = Modifier
                            .size(16.dp)
                            .rotate(if (outputOpen) 180f else 0f),
                    )
                    Text(
                        text = stringResource(
                            when {
                                outputOpen -> R.string.activity_hide_output
                                op.outputTruncated -> R.string.activity_show_output_truncated
                                else -> R.string.activity_show_output
                            },
                        ),
                        style = MaterialTheme.typography.bodyMedium.copy(
                            fontSize = 13.sp,
                            fontWeight = FontWeight.Medium,
                        ),
                        color = colors.textPrimary,
                    )
                }
                if (outputOpen && op.outputTruncated) {
                    Text(
                        text = stringResource(R.string.activity_output_truncated),
                        fontSize = 12.sp,
                        color = colors.textSecondary,
                        modifier = Modifier.padding(start = 8.dp, bottom = 6.dp),
                    )
                }
                if (outputOpen) {
                    Text(
                        text = output,
                        style = MaterialTheme.typography.bodySmall.copy(
                            fontSize = 12.sp,
                            lineHeight = 20.sp,
                        ),
                        fontFamily = FontFamily.Monospace,
                        color = colors.textPrimary,
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(10.dp))
                            .background(colors.codeSurface)
                            .padding(horizontal = 12.dp, vertical = 10.dp),
                    )
                }
            }
        }
        Spacer(Modifier.height(16.dp))
    }
}

@Composable
private fun PanelExitPill(exitCode: Int) {
    val colors = SpatialTheme.colors
    PanelPill(
        text = stringResource(R.string.activity_exit_code, exitCode),
        background = if (exitCode == 0) {
            colors.success.copy(alpha = 0.15f)
        } else {
            colors.danger.copy(alpha = 0.15f)
        },
        textColor = if (exitCode == 0) colors.success else colors.danger,
    )
}

/* ------------------------------------------------------------------ */
/* Approval confirmation layer                                        */
/* ------------------------------------------------------------------ */

/**
 * Review-before-approving sheet: the full masked text, cancel as the
 * default prominent action, approve and reject beside it. Approving is
 * never one tap from the list, and a settled or refused (409) decision
 * closes the sheet with guidance instead of blind-retrying.
 */
@Composable
internal fun ActivityApprovalConfirmSheet(
    approval: PanelApproval,
    busy: Boolean,
    anyBusy: Boolean,
    onCancel: () -> Unit,
    onDecide: suspend (PanelApproval, Boolean) -> Boolean,
    onSettled: () -> Unit,
) {
    val colors = SpatialTheme.colors
    val scope = rememberCoroutineScope()
    val cancelFocus = remember { FocusRequester() }
    var decidingApprove by remember(approval.id) { mutableStateOf<Boolean?>(null) }
    LaunchedEffect(approval.id) {
        // The safe action takes focus first.
        runCatching { cancelFocus.requestFocus() }
    }
    fun decide(approve: Boolean) {
        if (anyBusy) return
        decidingApprove = approve
        scope.launch {
            val settled = onDecide(approval, approve)
            decidingApprove = null
            if (settled) onSettled()
        }
    }
    Dialog(
        onDismissRequest = { if (!busy) onCancel() },
        properties = DialogProperties(
            usePlatformDefaultWidth = false,
            decorFitsSystemWindows = false,
        ),
    ) {
        Box(
            modifier = Modifier
                .fillMaxSize()
                .testTag("activity-approval-confirm"),
        ) {
            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .background(colors.scrim)
                    .clickable(role = Role.Button, enabled = !busy, onClick = onCancel),
            )
            val reviewDescription = stringResource(R.string.activity_review_before_approving)
            Column(
                modifier = Modifier
                    .align(Alignment.BottomCenter)
                    .semantics { contentDescription = reviewDescription }
                    .fillMaxWidth()
                    .heightIn(max = 720.dp)
                    .clip(RoundedCornerShape(topStart = 24.dp, topEnd = 24.dp))
                    .background(colors.canvasElevated)
                    .navigationBarsPadding(),
            ) {
                Column(
                    modifier = Modifier
                        .weight(1f, fill = false)
                        .verticalScroll(rememberScrollState())
                        .padding(horizontal = 20.dp, vertical = 16.dp),
                ) {
                    Text(
                        text = stringResource(
                            when (panelApprovalKindLabel(approval.kind)) {
                                PanelApprovalKindLabel.ExternalSend ->
                                    R.string.activity_kind_external_send
                                PanelApprovalKindLabel.CredentialRead ->
                                    R.string.activity_kind_credential_read
                                PanelApprovalKindLabel.NetworkPolicy ->
                                    R.string.activity_kind_network_policy
                                PanelApprovalKindLabel.GoalApproval ->
                                    R.string.activity_kind_goal_approval
                                PanelApprovalKindLabel.GoalDecision ->
                                    R.string.activity_kind_goal_decision
                                PanelApprovalKindLabel.GoalReview ->
                                    R.string.activity_kind_goal_review
                                PanelApprovalKindLabel.NeedsYou ->
                                    R.string.activity_kind_needs_you
                                PanelApprovalKindLabel.NeedsChoice ->
                                    R.string.activity_kind_needs_choice
                                PanelApprovalKindLabel.SecretNeeded ->
                                    R.string.activity_kind_secret_needed
                                PanelApprovalKindLabel.FormToFill ->
                                    R.string.activity_kind_form_to_fill
                                PanelApprovalKindLabel.ComputerHandoff ->
                                    R.string.activity_kind_computer_handoff
                                PanelApprovalKindLabel.Request ->
                                    R.string.activity_kind_request
                            },
                        ).uppercase(),
                        style = MaterialTheme.typography.labelSmall.copy(
                            fontSize = 11.sp,
                            fontWeight = FontWeight.Medium,
                            letterSpacing = 0.6.sp,
                        ),
                        color = frostedGreen().text,
                    )
                    Text(
                        text = panelApprovalTitleText(approval.title),
                        style = MaterialTheme.typography.titleMedium.copy(
                            fontWeight = FontWeight.SemiBold,
                            fontSize = 16.sp,
                        ),
                        color = colors.textPrimary,
                        modifier = Modifier.padding(top = 2.dp),
                    )
                    approval.detail?.let { detail ->
                        Text(
                            text = detail,
                            style = MaterialTheme.typography.bodyMedium.copy(fontSize = 13.sp),
                            color = colors.textSecondary,
                            modifier = Modifier.padding(top = 4.dp),
                        )
                    }
                    Spacer(Modifier.height(8.dp))
                    approval.instanceName?.let {
                        ConfirmField(R.string.activity_vault, it, mono = false)
                    }
                    approval.networkMode?.let { mode ->
                        ConfirmField(
                            R.string.activity_network_mode,
                            panelNetworkModeLabel(mode)?.let { label ->
                                stringResource(
                                    when (label) {
                                        PanelNetworkModeLabel.LocalOnly ->
                                            R.string.activity_network_lan
                                        PanelNetworkModeLabel.AllowlistOnly ->
                                            R.string.activity_network_allowlist
                                        PanelNetworkModeLabel.OpenAccess ->
                                            R.string.activity_network_open
                                        PanelNetworkModeLabel.NoAccess ->
                                            R.string.activity_network_none
                                    },
                                )
                            } ?: mode,
                            mono = false,
                        )
                    }
                    approval.rulesSummary?.let {
                        ConfirmField(R.string.activity_rules, it, mono = true)
                    }
                    approval.contractSummary?.let {
                        ConfirmField(R.string.activity_goal_contract, it, mono = true)
                    }
                    approval.recipient?.let {
                        ConfirmField(R.string.activity_recipient, it, mono = false)
                    }
                    approval.subject?.let {
                        ConfirmField(R.string.activity_subject, it, mono = false)
                    }
                    approval.body?.let {
                        ConfirmField(R.string.activity_full_text, it, mono = true)
                    }
                    val candidates = approval.candidateCount ?: 0
                    if (candidates > 1) {
                        Text(
                            text = stringResource(R.string.activity_candidate_logins, candidates),
                            style = MaterialTheme.typography.bodySmall.copy(fontSize = 12.5.sp),
                            color = colors.textPrimary,
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(top = 12.dp)
                                .clip(RoundedCornerShape(10.dp))
                                .background(colors.warning.copy(alpha = 0.10f))
                                .padding(horizontal = 12.dp, vertical = 10.dp),
                        )
                    }
                    Text(
                        text = stringResource(R.string.activity_masked_note),
                        fontSize = 12.sp,
                        color = colors.textSecondary,
                        modifier = Modifier.padding(top = 12.dp),
                    )
                }
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(0.65.dp)
                        .background(colors.hairline),
                )
                Column(
                    modifier = Modifier.padding(horizontal = 20.dp, vertical = 12.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        // Cancel is the default, prominent action.
                        Box(
                            modifier = Modifier
                                .weight(1f)
                                .heightIn(min = 48.dp)
                                .clip(CircleShape)
                                .background(colors.textPrimary)
                                .focusRequester(cancelFocus)
                                .clickable(
                                    role = Role.Button,
                                    enabled = !busy,
                                    onClick = onCancel,
                                )
                                .padding(horizontal = 16.dp, vertical = 12.dp)
                                .testTag("activity-confirm-cancel"),
                            contentAlignment = Alignment.Center,
                        ) {
                            Text(
                                text = stringResource(R.string.login_cancel),
                                style = MaterialTheme.typography.bodyMedium.copy(
                                    fontSize = 14.sp,
                                    fontWeight = FontWeight.SemiBold,
                                ),
                                color = colors.canvasBase,
                            )
                        }
                        Box(
                            modifier = Modifier
                                .weight(1f)
                                .heightIn(min = 48.dp)
                                .clip(CircleShape)
                                .border(1.dp, colors.textPrimary, CircleShape)
                                .clickable(
                                    role = Role.Button,
                                    enabled = !anyBusy && (approval.candidateCount ?: 0) <= 1,
                                    onClick = { decide(true) },
                                )
                                .padding(horizontal = 16.dp, vertical = 12.dp)
                                .testTag("activity-confirm-approve"),
                            contentAlignment = Alignment.Center,
                        ) {
                            Text(
                                text = if (busy && decidingApprove == true) {
                                    stringResource(R.string.activity_approving)
                                } else {
                                    stringResource(
                                        when (panelApproveActionLabel(approval.kind)) {
                                            PanelApprovalActionLabel.ApproveAndSend ->
                                                R.string.activity_approve_send
                                            PanelApprovalActionLabel.ApproveReading ->
                                                R.string.activity_approve_reading
                                            PanelApprovalActionLabel.ApproveRules ->
                                                R.string.activity_approve_rules
                                            PanelApprovalActionLabel.ApproveGoal ->
                                                R.string.activity_approve_goal
                                            PanelApprovalActionLabel.ApproveDecision ->
                                                R.string.activity_approve_decision
                                            PanelApprovalActionLabel.Approve ->
                                                R.string.activity_approve
                                        },
                                    )
                                },
                                style = MaterialTheme.typography.bodyMedium.copy(
                                    fontSize = 14.sp,
                                    fontWeight = FontWeight.SemiBold,
                                ),
                                color = colors.textPrimary,
                                textAlign = TextAlign.Center,
                            )
                        }
                    }
                    TextButton(
                        onClick = { decide(false) },
                        enabled = !anyBusy,
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(min = 44.dp)
                            .testTag("activity-confirm-reject"),
                    ) {
                        Text(
                            text = stringResource(R.string.activity_reject),
                            color = colors.danger,
                            fontWeight = FontWeight.Medium,
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun ConfirmField(labelRes: Int, value: String, mono: Boolean) {
    val colors = SpatialTheme.colors
    Column(modifier = Modifier.padding(top = 12.dp)) {
        Text(
            text = stringResource(labelRes),
            fontSize = 12.sp,
            color = colors.textSecondary,
        )
        if (mono) {
            Text(
                text = value,
                style = MaterialTheme.typography.bodyMedium.copy(fontSize = 13.sp),
                color = colors.textPrimary,
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(top = 4.dp)
                    .clip(RoundedCornerShape(10.dp))
                    .background(colors.codeSurface)
                    .padding(horizontal = 12.dp, vertical = 10.dp),
            )
        } else {
            Text(
                text = value,
                style = MaterialTheme.typography.bodyMedium.copy(
                    fontSize = 13.sp,
                    fontWeight = FontWeight.Medium,
                ),
                color = colors.textPrimary,
                modifier = Modifier.padding(top = 2.dp),
            )
        }
    }
}
