package com.outcomego.android.ui.screens.chat

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.CheckCircle
import androidx.compose.material.icons.outlined.Circle
import androidx.compose.material.icons.outlined.ErrorOutline
import androidx.compose.material.icons.outlined.ExpandMore
import androidx.compose.material.icons.outlined.History
import androidx.compose.material.icons.outlined.HourglassEmpty
import androidx.compose.material.icons.outlined.PauseCircle
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material.icons.outlined.Schedule
import androidx.compose.material.icons.outlined.TrackChanges
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.outcomego.android.ActivityPanelUiState
import com.outcomego.android.PanelNotice
import com.outcomego.android.R
import com.outcomego.android.data.Conversation
import com.outcomego.android.data.PanelApproval
import com.outcomego.android.data.PanelApprovalGuidance
import com.outcomego.android.data.PanelApprovalKindLabel
import com.outcomego.android.data.PanelApprovedLabel
import com.outcomego.android.data.PanelBotSummary
import com.outcomego.android.data.PanelGoal
import com.outcomego.android.data.PanelGoalStatusLabel
import com.outcomego.android.data.PanelHeadlineRest
import com.outcomego.android.data.PanelScheduledTask
import com.outcomego.android.data.PanelStatus
import com.outcomego.android.data.PanelTask
import com.outcomego.android.data.PanelTaskDetail
import com.outcomego.android.data.formatPanelElapsedClock
import com.outcomego.android.data.formatPanelElapsedCoarse
import com.outcomego.android.data.panelApprovalKindLabel
import com.outcomego.android.data.panelApprovalTitleParts
import com.outcomego.android.data.panelApprovedLabel
import com.outcomego.android.data.panelElapsedSeconds
import com.outcomego.android.data.panelEpochMillis
import com.outcomego.android.data.panelGoalStatusLabel
import com.outcomego.android.data.panelHeadline
import com.outcomego.android.data.panelLastResultIsSkipped
import com.outcomego.android.data.panelLastResultStatus
import com.outcomego.android.data.panelTaskDismissable
import com.outcomego.android.data.panelTaskWaitsOnApproval
import com.outcomego.android.data.panelTemplateChinese
import com.outcomego.android.data.resolvePanelWaitingTasks
import com.outcomego.android.data.sortPanelTasks
import com.outcomego.android.ui.designsystem.GlassTier
import com.outcomego.android.ui.designsystem.SpatialGlassSurface
import com.outcomego.android.ui.designsystem.SpatialIconOrb
import com.outcomego.android.ui.designsystem.SpatialPulseOrb
import com.outcomego.android.ui.designsystem.SpatialTheme
import com.outcomego.android.ui.screens.directory.ConversationAvatar
import com.outcomego.features.AppSettings
import com.outcomego.features.LocalAppLanguage
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

internal enum class ActivityPanelTab {
    Settings,
    Activity;

    companion object {
        fun fromRouteArg(raw: String?): ActivityPanelTab = when (raw?.lowercase()) {
            "activity", "approvals", "goals" -> Activity
            else -> Settings
        }
    }
}

/* ------------------------------------------------------------------ */
/* Shared presentation helpers                                        */
/* ------------------------------------------------------------------ */

@Composable
internal fun rememberPanelNow(): Long {
    var now by remember { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(Unit) {
        while (true) {
            delay(1_000)
            now = System.currentTimeMillis()
        }
    }
    return now
}

/** Server template strings translate; free text passes through untouched. */
@Composable
internal fun panelTemplateText(text: String): String {
    if (LocalAppLanguage.current == AppSettings.Language.Chinese) {
        return panelTemplateChinese(text) ?: text
    }
    return if (text == "Stuck, needs attention") "Failed" else text
}

@Composable
internal fun panelApprovalTitleText(title: String): String {
    val (chinesePrefix, rest) = panelApprovalTitleParts(title)
    if (chinesePrefix == null) return title
    if (LocalAppLanguage.current != AppSettings.Language.Chinese) return title
    return if (rest.isEmpty()) chinesePrefix else "$chinesePrefix · $rest"
}

/** A wait with no approval object reads "Waiting for you", never "Waiting for your approval". */
@Composable
internal fun panelTaskStatusLabel(task: PanelTask): String =
    if (task.status == PanelStatus.WaitingApproval && !panelTaskWaitsOnApproval(task)) {
        stringResource(R.string.activity_waiting_for_you)
    } else {
        panelStatusLabel(task.status)
    }

@Composable
internal fun panelStatusLabel(status: PanelStatus): String = stringResource(
    when (status) {
        PanelStatus.WaitingApproval -> R.string.activity_waiting_approval
        PanelStatus.Failed -> R.string.activity_failed
        PanelStatus.Running -> R.string.activity_running
        PanelStatus.Verifying -> R.string.activity_verifying
        PanelStatus.Submitted -> R.string.activity_submitted
        PanelStatus.Done -> R.string.activity_done
        PanelStatus.Queued -> R.string.activity_queued
        PanelStatus.Stopped -> R.string.activity_stopped
        PanelStatus.Idle -> R.string.activity_idle
    },
)

@Composable
internal fun panelStatusColor(status: PanelStatus): Color {
    val colors = SpatialTheme.colors
    return when (status) {
        PanelStatus.WaitingApproval -> if (colors.isDark) Color(0xFF6EE7B7) else Color(0xFF047857)
        PanelStatus.Failed -> colors.danger
        PanelStatus.Running, PanelStatus.Verifying ->
            if (colors.isDark) Color(0xFF60A5FA) else Color(0xFF2563EB)
        PanelStatus.Done -> colors.success
        else -> colors.textSecondary
    }
}

internal fun panelStatusIcon(status: PanelStatus): ImageVector = when (status) {
    PanelStatus.WaitingApproval, PanelStatus.Submitted -> Icons.Outlined.Schedule
    PanelStatus.Failed -> Icons.Outlined.ErrorOutline
    PanelStatus.Running, PanelStatus.Verifying -> Icons.Outlined.Refresh
    PanelStatus.Done -> Icons.Outlined.CheckCircle
    PanelStatus.Stopped -> Icons.Outlined.PauseCircle
    PanelStatus.Queued -> Icons.Outlined.HourglassEmpty
    PanelStatus.Idle -> Icons.Outlined.Circle
}

@Composable
internal fun PanelStatusIcon(status: PanelStatus, modifier: Modifier = Modifier) {
    Icon(
        imageVector = panelStatusIcon(status),
        contentDescription = null,
        tint = panelStatusColor(status),
        modifier = modifier.size(16.dp),
    )
}

/** Frosted light-green surface for everything waiting on the owner's approval. */
internal data class FrostedGreen(val background: Color, val border: Color, val text: Color)

@Composable
internal fun frostedGreen(): FrostedGreen =
    if (SpatialTheme.colors.isDark) {
        FrostedGreen(
            background = Color(0xFF6EE7B7).copy(alpha = 0.15f),
            border = Color(0xFF6EE7B7).copy(alpha = 0.25f),
            text = Color(0xFFA7F3D0),
        )
    } else {
        FrostedGreen(
            background = Color(0xFF34D399).copy(alpha = 0.15f),
            border = Color(0xFF059669).copy(alpha = 0.25f),
            text = Color(0xFF065F46),
        )
    }

/**
 * Headline copy shared by the floating card and the panel status line: the
 * highest-priority status, its count, and a per-second clock from the
 * server-reported start. Unknown before the first load, never a fake idle.
 */
@Composable
internal fun panelHeadlineLine(
    summary: PanelBotSummary?,
    nowMs: Long,
    unknown: Boolean,
    stale: Boolean,
): String {
    if (summary == null) {
        return stringResource(
            if (unknown) R.string.activity_status_unknown else R.string.activity_idle,
        )
    }
    val statusLabel = panelStatusLabel(summary.headlineStatus)
    val headline = panelHeadline(summary, statusLabel)
    val label = if (headline.waitingForYou) {
        stringResource(R.string.activity_waiting_for_you)
    } else {
        statusLabel
    }
    val rest = when (headline.restKind) {
        PanelHeadlineRest.None -> ""
        PanelHeadlineRest.FreeText -> headline.restText
        PanelHeadlineRest.ToApprove ->
            stringResource(R.string.activity_to_approve_count, headline.restCount)
        PanelHeadlineRest.WaitingOnYou ->
            stringResource(R.string.activity_waiting_on_you_count, headline.restCount)
        PanelHeadlineRest.TaskCount ->
            stringResource(R.string.activity_task_count, headline.restCount)
    }
    val elapsed = if (summary.headlineStatus == PanelStatus.Idle) {
        null
    } else {
        panelElapsedSeconds(summary.sinceAt, nowMs)
    }
    val clock = elapsed?.let { " · ${formatPanelElapsedClock(it)}" }.orEmpty()
    val line = if (rest.isEmpty()) "$label$clock" else "$label · $rest$clock"
    return if (stale) {
        "$line · ${stringResource(R.string.activity_may_be_outdated)}"
    } else {
        line
    }
}

internal fun panelTimeText(iso: String?): String {
    val millis = panelEpochMillis(iso) ?: return ""
    val dateTime = Instant.ofEpochMilli(millis).atZone(ZoneId.systemDefault())
    val today = Instant.now().atZone(ZoneId.systemDefault()).toLocalDate()
    val pattern = if (dateTime.toLocalDate() == today) "HH:mm" else "MMM d HH:mm"
    return DateTimeFormatter.ofPattern(pattern, Locale.getDefault()).format(dateTime)
}

internal fun panelClockText(iso: String?): String {
    val millis = panelEpochMillis(iso) ?: return ""
    val dateTime = Instant.ofEpochMilli(millis).atZone(ZoneId.systemDefault())
    return DateTimeFormatter.ofPattern("HH:mm", Locale.getDefault()).format(dateTime)
}

/* ------------------------------------------------------------------ */
/* Floating card over the chat                                        */
/* ------------------------------------------------------------------ */

/**
 * Compact 44dp top-bar capsule matching the side icon orbs: 32dp avatar with
 * a live status indicator dot (pulsing when active or waiting), bot name, and
 * a compact count indicator when approvals are pending — no status text.
 */
@Composable
internal fun ActivityFloatingCard(
    bot: Conversation,
    accountName: String,
    panel: ActivityPanelUiState,
    onOpen: (ActivityPanelTab) -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = SpatialTheme.colors
    val summary = panel.data?.summary?.takeIf { it.botId == bot.botId }
    val status = summary?.headlineStatus ?: PanelStatus.Idle
    val pendingApprovals = summary?.pendingApprovals ?: 0
    val statusColor = panelStatusColor(status)
    val activeIndicator = status == PanelStatus.Running ||
        status == PanelStatus.Verifying ||
        status == PanelStatus.WaitingApproval
    val statusText = panelStatusLabel(status)
    val openDescription = stringResource(R.string.activity_open, bot.title, statusText)
    SpatialGlassSurface(
        tier = GlassTier.Floating,
        shape = CircleShape,
        shadowElevation = 6.dp,
        onClick = {
            onOpen(
                if (pendingApprovals > 0) {
                    ActivityPanelTab.Activity
                } else {
                    ActivityPanelTab.Settings
                },
            )
        },
        modifier = modifier
            .heightIn(min = 44.dp)
            .semantics { contentDescription = openDescription }
            .testTag("activity-floating-card"),
    ) {
        Row(
            modifier = Modifier.padding(
                start = 6.dp,
                end = if (pendingApprovals > 0) 10.dp else 14.dp,
                top = 6.dp,
                bottom = 6.dp,
            ),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Box {
                ConversationAvatar(
                    conversation = bot,
                    accountName = accountName,
                    members = emptyList(),
                    size = 32.dp,
                    showWorking = false,
                    ringColor = colors.canvasElevated,
                )
                Box(
                    modifier = Modifier
                        .align(Alignment.BottomEnd)
                        .offset(x = 1.dp, y = 1.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    if (activeIndicator) {
                        SpatialPulseOrb(
                            color = statusColor.copy(alpha = 0.45f),
                            size = 13.dp,
                        )
                    }
                    Box(
                        modifier = Modifier
                            .size(10.dp)
                            .clip(CircleShape)
                            .background(statusColor)
                            .border(1.8.dp, colors.canvasElevated, CircleShape),
                    )
                }
            }
            Text(
                text = bot.title,
                style = MaterialTheme.typography.titleMedium.copy(
                    fontWeight = FontWeight.SemiBold,
                    fontSize = 15.sp,
                ),
                color = colors.textPrimary,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f, fill = false),
            )
            if (pendingApprovals > 0) {
                Box(
                    modifier = Modifier
                        .heightIn(min = 18.dp)
                        .widthIn(min = 18.dp)
                        .clip(CircleShape)
                        .background(panelStatusColor(PanelStatus.WaitingApproval))
                        .padding(horizontal = 5.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    Text(
                        text = if (pendingApprovals > 99) "99+" else pendingApprovals.toString(),
                        style = MaterialTheme.typography.labelSmall.copy(
                            fontSize = 10.5.sp,
                            fontWeight = FontWeight.SemiBold,
                            fontFeatureSettings = "tnum",
                        ),
                        color = Color.White,
                    )
                }
            }
        }
    }
}

/* ------------------------------------------------------------------ */
/* Activity tab sections for the unified Bot Hub                      */
/* ------------------------------------------------------------------ */

internal fun panelInitialEarlierOpen(botId: String): Boolean =
    panelGroupOpenState["$botId:earlier"] ?: false

/**
 * Emits the unified Activity tab sections inside BotDetailsScreen: pending
 * approvals at the top when present, followed by today's run log, earlier
 * tasks, and goals. Routines live exclusively under the Settings tab.
 */
internal fun LazyListScope.activityPanelTabItems(
    bot: Conversation,
    panel: ActivityPanelUiState,
    nowMs: Long,
    earlierOpen: Boolean,
    onEarlierOpenChange: (Boolean) -> Unit,
    onRefresh: () -> Unit,
    onOpenTask: (PanelTask) -> Unit,
    onDismissTask: (PanelTask) -> Unit,
    onReviewApproval: (PanelApproval) -> Unit,
    onRejectApproval: (PanelApproval) -> Unit,
    onOpenGoal: (String) -> Unit,
) {
    val data = panel.data?.takeIf { panel.botId == bot.botId }
    val summary = data?.summary
    val approvals = data?.approvals.orEmpty()
    val today = sortPanelTasks(data?.today.orEmpty())
    val earlier = sortPanelTasks(data?.earlier.orEmpty())
    val goals = data?.goals.orEmpty()
    val allTasks = today + earlier
    val waitingTasks = resolvePanelWaitingTasks(
        explicit = data?.waitingTasks ?: summary?.waitingTasks,
        pendingApprovals = data?.let { it.summary?.pendingApprovals ?: approvals.size },
        approvalCount = data?.let { approvals.size },
        waitingTaskCount = allTasks.count {
            it.status == PanelStatus.WaitingApproval && it.approvalId == null
        },
    )
    val panelStale = (data != null && panel.stale) ||
        (data == null && panel.stale && panel.loaded)

    if (data != null && (panelStale || data.truncated)) {
        item(key = "panel-stale") {
            val colors = SpatialTheme.colors
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(10.dp))
                    .background(colors.warning.copy(alpha = 0.08f))
                    .padding(horizontal = 12.dp, vertical = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    text = listOfNotNull(
                        if (panelStale) {
                            stringResource(R.string.activity_refresh_failed)
                        } else {
                            null
                        },
                        if (data.truncated) {
                            stringResource(R.string.activity_list_truncated)
                        } else {
                            null
                        },
                    ).joinToString(" "),
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.textSecondary,
                    modifier = Modifier.weight(1f),
                )
                if (panelStale) {
                    TextButton(
                        onClick = onRefresh,
                        modifier = Modifier.heightIn(min = 44.dp),
                    ) {
                        Text(
                            stringResource(R.string.activity_retry),
                            color = colors.textPrimary,
                        )
                    }
                }
            }
            Spacer(Modifier.height(8.dp))
        }
    }

    when {
        panel.loadError && data == null -> {
            item(key = "panel-error") {
                val colors = SpatialTheme.colors
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(vertical = 32.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                ) {
                    Text(
                        text = stringResource(R.string.activity_load_failed, bot.title),
                        style = MaterialTheme.typography.bodyMedium,
                        color = colors.textSecondary,
                        textAlign = TextAlign.Center,
                    )
                    TextButton(
                        onClick = onRefresh,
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
        !panel.loaded && data == null -> {
            item(key = "panel-loading") {
                Text(
                    text = stringResource(R.string.activity_loading),
                    style = MaterialTheme.typography.bodyMedium,
                    color = SpatialTheme.colors.textSecondary,
                    textAlign = TextAlign.Center,
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(vertical = 32.dp),
                )
            }
        }
        else -> {
            if (approvals.isNotEmpty()) {
                item(key = "approvals-heading") {
                    Text(
                        text = "${stringResource(R.string.activity_tab_approvals)} · ${approvals.size}",
                        style = MaterialTheme.typography.titleMedium.copy(
                            fontWeight = FontWeight.SemiBold,
                            fontSize = 15.sp,
                        ),
                        color = SpatialTheme.colors.textPrimary,
                        modifier = Modifier.padding(horizontal = 4.dp, vertical = 6.dp),
                    )
                }
                items(approvals, key = { "approval-${it.id}" }) { approval ->
                    PanelApprovalCard(
                        approval = approval,
                        nowMs = nowMs,
                        busy = panel.busyApprovalId != null,
                        onReview = { onReviewApproval(approval) },
                        onReject = { onRejectApproval(approval) },
                    )
                    Spacer(Modifier.height(8.dp))
                }
                item(key = "approvals-spacer") { Spacer(Modifier.height(6.dp)) }
            }
            if (waitingTasks > 0) {
                item(key = "waiting-notice") {
                    val green = frostedGreen()
                    Text(
                        text = stringResource(
                            R.string.activity_waiting_tasks_notice,
                            waitingTasks,
                        ),
                        style = MaterialTheme.typography.bodyMedium.copy(fontSize = 13.sp),
                        color = green.text,
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(10.dp))
                            .background(green.background)
                            .border(0.65.dp, green.border, RoundedCornerShape(10.dp))
                            .padding(horizontal = 12.dp, vertical = 10.dp),
                    )
                    Spacer(Modifier.height(10.dp))
                }
            }
            item(key = "today-heading") {
                PanelGroupHeading(
                    title = stringResource(R.string.activity_today_count, today.size),
                    groupKey = "today",
                    botId = bot.botId.orEmpty(),
                    defaultOpen = true,
                ) { open ->
                    if (open && today.isEmpty()) {
                        PanelEmptyLine(R.string.activity_no_tasks_today)
                    }
                }
            }
            items(today, key = { "today-${it.id}" }) { task ->
                PanelTaskRow(
                    task = task,
                    nowMs = nowMs,
                    onDismiss = { onDismissTask(task) },
                ) { onOpenTask(task) }
            }
            if (earlier.isNotEmpty()) {
                item(key = "earlier-heading") {
                    Spacer(Modifier.height(8.dp))
                    PanelGroupHeading(
                        title = stringResource(
                            R.string.activity_earlier_count,
                            earlier.size,
                        ),
                        groupKey = "earlier",
                        botId = bot.botId.orEmpty(),
                        defaultOpen = false,
                        controlledOpen = earlierOpen,
                        onControlledToggle = onEarlierOpenChange,
                    ) { }
                }
                items(earlier, key = { "earlier-${it.id}" }) { task ->
                    if (earlierOpen) {
                        PanelTaskRow(
                            task = task,
                            nowMs = nowMs,
                            onDismiss = { onDismissTask(task) },
                        ) { onOpenTask(task) }
                    }
                }
            }
            if (goals.isNotEmpty()) {
                item(key = "goals-heading") {
                    Spacer(Modifier.height(8.dp))
                    PanelGroupHeading(
                        title = "${stringResource(R.string.activity_tab_goals)} · ${goals.size}",
                        groupKey = "goals",
                        botId = bot.botId.orEmpty(),
                        defaultOpen = true,
                    ) { }
                }
                items(goals, key = { "goal-${it.id}" }) { goal ->
                    PanelGoalRow(goal) {
                        onOpenGoal(goal.id)
                    }
                }
            }
        }
    }
}

@Composable
internal fun ActivityPanelNoticeToast(
    notice: PanelNotice,
    modifier: Modifier = Modifier,
) {
    val colors = SpatialTheme.colors
    Box(
        modifier = modifier
            .navigationBarsPadding()
            .padding(horizontal = 20.dp, vertical = 16.dp)
            .clip(RoundedCornerShape(12.dp))
            .background(colors.textPrimary)
            .padding(horizontal = 14.dp, vertical = 10.dp)
            .testTag("activity-panel-notice"),
    ) {
        Text(
            text = panelNoticeText(notice),
            style = MaterialTheme.typography.bodyMedium.copy(fontSize = 13.sp),
            color = colors.canvasBase,
            textAlign = TextAlign.Center,
        )
    }
}

@Composable
private fun panelNoticeText(notice: PanelNotice): String = when (notice) {
    is PanelNotice.Approved -> stringResource(
        when (panelApprovedLabel(notice.kind)) {
            PanelApprovedLabel.ApprovedAndSent -> R.string.activity_approved_sent
            PanelApprovedLabel.ApprovedReading -> R.string.activity_approved_reading
            PanelApprovedLabel.ApprovedRules -> R.string.activity_approved_rules
            PanelApprovedLabel.ApprovedGoal -> R.string.activity_approved_goal
            PanelApprovedLabel.ApprovedDecision -> R.string.activity_approved_decision
            PanelApprovedLabel.Approved -> R.string.activity_approved
        },
    )
    is PanelNotice.Rejected -> stringResource(R.string.activity_rejected)
    is PanelNotice.StillPending -> stringResource(
        if (notice.sending) R.string.activity_still_sending
        else R.string.activity_send_unfinished,
    )
    is PanelNotice.ServerError -> notice.message
    is PanelNotice.DecideFailed -> stringResource(
        if (notice.approve) R.string.activity_couldnt_approve else R.string.activity_couldnt_reject,
    )
    is PanelNotice.RemoveFailed -> stringResource(R.string.activity_couldnt_remove)
    is PanelNotice.Guidance -> stringResource(
        when (notice.guidance) {
            PanelApprovalGuidance.NeedsSelection -> R.string.activity_guide_needs_selection
            PanelApprovalGuidance.NeedsVerification -> R.string.activity_guide_needs_verification
            PanelApprovalGuidance.RejectUnsupported -> R.string.activity_guide_reject_unsupported
            PanelApprovalGuidance.NeedsChoice -> R.string.activity_guide_needs_choice
            PanelApprovalGuidance.NeedsReview -> R.string.activity_guide_needs_review
            PanelApprovalGuidance.NeedsHumanAction -> R.string.activity_guide_needs_human_action
            PanelApprovalGuidance.NeedsChatChoice -> R.string.activity_guide_needs_chat_choice
            PanelApprovalGuidance.NeedsChatAction -> R.string.activity_guide_needs_chat_action
            PanelApprovalGuidance.Expired -> R.string.activity_guide_expired
            PanelApprovalGuidance.AlreadyDecided -> R.string.activity_guide_already_decided
            PanelApprovalGuidance.NotPending -> R.string.activity_guide_not_pending
            PanelApprovalGuidance.NotSettled -> R.string.activity_guide_not_settled
            PanelApprovalGuidance.CardMissing -> R.string.activity_guide_card_missing
            PanelApprovalGuidance.Unsupported -> R.string.activity_guide_unsupported
            PanelApprovalGuidance.NotFound -> R.string.activity_guide_not_found
            PanelApprovalGuidance.DecisionUnavailable -> R.string.activity_guide_unavailable
        },
    )
}

@Composable
internal fun PanelSegmentedControl(
    tab: ActivityPanelTab,
    approvalCount: Int,
    onTabChange: (ActivityPanelTab) -> Unit,
) {
    val colors = SpatialTheme.colors
    val segments = listOf(
        ActivityPanelTab.Settings to R.string.activity_tab_settings,
        ActivityPanelTab.Activity to R.string.activity_tab_activity,
    )
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(12.dp))
            .background(colors.glassSubtle)
            .padding(3.dp),
        horizontalArrangement = Arrangement.spacedBy(3.dp),
    ) {
        segments.forEach { (segment, labelRes) ->
            val selected = tab == segment
            Row(
                modifier = Modifier
                    .weight(1f)
                    .heightIn(min = 36.dp)
                    .clip(RoundedCornerShape(9.dp))
                    .background(
                        when {
                            !selected -> Color.Transparent
                            colors.isDark -> Color(0xFF333333)
                            else -> colors.canvasElevated
                        },
                    )
                    .then(
                        if (selected) {
                            Modifier.border(
                                0.65.dp,
                                if (colors.isDark) {
                                    Color.White.copy(alpha = 0.14f)
                                } else {
                                    colors.hairline
                                },
                                RoundedCornerShape(9.dp),
                            )
                        } else {
                            Modifier
                        },
                    )
                    .clickable(role = Role.Tab) { onTabChange(segment) }
                    .semantics { this.selected = selected }
                    .testTag("activity-tab-${segment.name.lowercase()}"),
                horizontalArrangement = Arrangement.Center,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    text = stringResource(labelRes),
                    style = MaterialTheme.typography.labelLarge.copy(
                        fontSize = 13.sp,
                        fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                    ),
                    color = if (selected) colors.textPrimary else colors.textSecondary,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                if (segment == ActivityPanelTab.Activity && approvalCount > 0) {
                    Spacer(Modifier.width(5.dp))
                    Box(
                        modifier = Modifier
                            .heightIn(min = 16.dp)
                            .widthIn(min = 16.dp)
                            .clip(CircleShape)
                            .background(Color(0xFFEF4444))
                            .padding(horizontal = 4.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(
                            text = if (approvalCount > 99) "99+" else approvalCount.toString(),
                            style = MaterialTheme.typography.labelSmall.copy(
                                fontSize = 10.sp,
                                fontWeight = FontWeight.SemiBold,
                            ),
                            color = Color.White,
                        )
                    }
                }
            }
        }
    }
}

/** Fold state is kept per bot + group for the session. */
private val panelGroupOpenState = mutableMapOf<String, Boolean>()

@Composable
private fun PanelGroupHeading(
    title: String,
    groupKey: String,
    botId: String,
    defaultOpen: Boolean,
    controlledOpen: Boolean? = null,
    onControlledToggle: ((Boolean) -> Unit)? = null,
    content: @Composable (Boolean) -> Unit,
) {
    val colors = SpatialTheme.colors
    val key = "$botId:$groupKey"
    var localOpen by remember(key) { mutableStateOf(panelGroupOpenState[key] ?: defaultOpen) }
    val open = controlledOpen ?: localOpen
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 44.dp)
            .clip(RoundedCornerShape(8.dp))
            .clickable(role = Role.Button) {
                val next = !open
                localOpen = next
                panelGroupOpenState[key] = next
                onControlledToggle?.invoke(next)
            }
            .padding(horizontal = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            text = title,
            style = MaterialTheme.typography.titleMedium.copy(
                fontWeight = FontWeight.SemiBold,
                fontSize = 15.sp,
            ),
            color = colors.textPrimary,
            modifier = Modifier.weight(1f),
        )
        Icon(
            imageVector = Icons.Outlined.ExpandMore,
            contentDescription = null,
            tint = colors.textSecondary,
            modifier = Modifier
                .size(16.dp)
                .rotate(if (open) 0f else -90f),
        )
    }
    content(open)
}

@Composable
private fun PanelEmptyLine(textRes: Int) {
    Text(
        text = stringResource(textRes),
        style = MaterialTheme.typography.bodyMedium.copy(fontSize = 13.sp),
        color = SpatialTheme.colors.textSecondary,
        modifier = Modifier.padding(start = 4.dp, bottom = 8.dp),
    )
}

@Composable
internal fun PanelPill(text: String, background: Color, textColor: Color, border: Color? = null) {
    Text(
        text = text,
        style = MaterialTheme.typography.labelSmall.copy(
            fontSize = 11.sp,
            fontWeight = FontWeight.Medium,
        ),
        color = textColor,
        maxLines = 1,
        modifier = Modifier
            .clip(CircleShape)
            .background(background)
            .then(
                if (border != null) Modifier.border(0.65.dp, border, CircleShape) else Modifier,
            )
            .padding(horizontal = 6.dp, vertical = 1.dp),
    )
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun PanelTaskRow(
    task: PanelTask,
    nowMs: Long,
    onDismiss: () -> Unit,
    onOpen: () -> Unit,
) {
    val colors = SpatialTheme.colors
    var menuOpen by remember { mutableStateOf(false) }
    val canDismiss = panelTaskDismissable(task.status)
    val waiting = task.status == PanelStatus.WaitingApproval
    // Only a server-reported wait start may be called waiting time.
    val waited = if (waiting) panelElapsedSeconds(task.waitingSince, nowMs) else null
    val ranFor = if (waiting && waited == null) {
        panelElapsedSeconds(task.startedAt, nowMs)
    } else {
        null
    }
    val elapsed = waited ?: ranFor
    val statusText = panelTaskStatusLabel(task)
    val detailText = task.detailLine
        ?.let { panelTemplateText(it) }
        ?.takeIf { it != statusText }
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 57.dp)
            .clip(RoundedCornerShape(10.dp))
            .combinedClickable(
                role = Role.Button,
                onClick = onOpen,
                onLongClick = if (canDismiss) ({ menuOpen = true }) else null,
            )
            .padding(horizontal = 8.dp, vertical = 8.dp)
            .testTag("activity-task-${task.id}"),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        PanelStatusIcon(task.status)
        Column(modifier = Modifier.weight(1f)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(
                    text = panelTemplateText(task.title),
                    style = MaterialTheme.typography.bodyMedium.copy(
                        fontWeight = FontWeight.Medium,
                        fontSize = 14.sp,
                    ),
                    color = colors.textPrimary,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f, fill = false),
                )
                Spacer(Modifier.width(8.dp))
                when {
                    waiting -> {
                        val green = frostedGreen()
                        PanelPill(statusText, green.background, green.text, green.border)
                    }
                    task.status == PanelStatus.Failed -> PanelPill(
                        statusText,
                        colors.danger.copy(alpha = 0.12f),
                        colors.danger,
                    )
                    else -> PanelPill(statusText, colors.glassSubtle, colors.textSecondary)
                }
            }
            if (detailText != null || elapsed != null) {
                val elapsedText = elapsed?.let {
                    stringResource(
                        if (waited != null) {
                            R.string.activity_waiting_duration
                        } else {
                            R.string.activity_running_duration
                        },
                        formatPanelElapsedCoarse(it),
                    )
                }
                Text(
                    text = listOfNotNull(detailText, elapsedText).joinToString(" · "),
                    style = MaterialTheme.typography.bodySmall.copy(fontSize = 12.5.sp),
                    color = colors.textSecondary,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
        Text(
            text = panelTimeText(task.startedAt),
            style = MaterialTheme.typography.bodySmall.copy(fontSize = 12.sp),
            color = colors.textSecondary,
        )
        // Long-press menu: removing a finished task from the list.
        DropdownMenu(expanded = menuOpen, onDismissRequest = { menuOpen = false }) {
            DropdownMenuItem(
                text = { Text(stringResource(R.string.activity_remove_from_list)) },
                onClick = {
                    menuOpen = false
                    onDismiss()
                },
                modifier = Modifier.testTag("activity-dismiss-${task.id}"),
            )
        }
    }
}

@Composable
private fun PanelApprovalCard(
    approval: PanelApproval,
    nowMs: Long,
    busy: Boolean,
    onReview: () -> Unit,
    onReject: () -> Unit,
) {
    val colors = SpatialTheme.colors
    val green = frostedGreen()
    val waited = panelElapsedSeconds(approval.createdAt, nowMs)
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(14.dp))
            .background(green.background)
            .border(0.65.dp, green.border, RoundedCornerShape(14.dp))
            .padding(horizontal = 14.dp, vertical = 12.dp)
            .testTag("activity-approval-${approval.id}"),
    ) {
        Text(
            text = stringResource(
                when (panelApprovalKindLabel(approval.kind)) {
                    PanelApprovalKindLabel.ExternalSend -> R.string.activity_kind_external_send
                    PanelApprovalKindLabel.CredentialRead -> R.string.activity_kind_credential_read
                    PanelApprovalKindLabel.NetworkPolicy -> R.string.activity_kind_network_policy
                    PanelApprovalKindLabel.GoalApproval -> R.string.activity_kind_goal_approval
                    PanelApprovalKindLabel.GoalDecision -> R.string.activity_kind_goal_decision
                    PanelApprovalKindLabel.GoalReview -> R.string.activity_kind_goal_review
                    PanelApprovalKindLabel.NeedsYou -> R.string.activity_kind_needs_you
                    PanelApprovalKindLabel.NeedsChoice -> R.string.activity_kind_needs_choice
                    PanelApprovalKindLabel.SecretNeeded -> R.string.activity_kind_secret_needed
                    PanelApprovalKindLabel.FormToFill -> R.string.activity_kind_form_to_fill
                    PanelApprovalKindLabel.ComputerHandoff -> R.string.activity_kind_computer_handoff
                    PanelApprovalKindLabel.Request -> R.string.activity_kind_request
                },
            ).uppercase(),
            style = MaterialTheme.typography.labelSmall.copy(
                fontSize = 11.sp,
                fontWeight = FontWeight.Medium,
                letterSpacing = 0.6.sp,
            ),
            color = green.text,
        )
        Text(
            text = panelApprovalTitleText(approval.title),
            style = MaterialTheme.typography.bodyMedium.copy(
                fontWeight = FontWeight.Medium,
                fontSize = 14.sp,
            ),
            color = colors.textPrimary,
            modifier = Modifier.padding(top = 2.dp),
        )
        approval.detail?.let { detail ->
            Text(
                text = detail,
                style = MaterialTheme.typography.bodySmall.copy(fontSize = 12.5.sp),
                color = colors.textSecondary,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.padding(top = 4.dp),
            )
        }
        Text(
            text = listOfNotNull(
                panelTimeText(approval.createdAt).takeIf(String::isNotEmpty),
                waited?.let {
                    stringResource(
                        R.string.activity_waiting_duration,
                        formatPanelElapsedCoarse(it),
                    )
                },
                approval.expiresAt?.let {
                    stringResource(R.string.activity_expires_at, panelTimeText(it))
                },
            ).joinToString(" · "),
            style = MaterialTheme.typography.bodySmall.copy(fontSize = 12.sp),
            color = colors.textSecondary,
            modifier = Modifier.padding(top = 6.dp),
        )
        Row(
            modifier = Modifier.padding(top = 8.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Box(
                modifier = Modifier
                    .weight(1f)
                    .heightIn(min = 44.dp)
                    .clip(CircleShape)
                    .background(colors.textPrimary)
                    .clickable(role = Role.Button, enabled = !busy, onClick = onReview)
                    .padding(horizontal = 12.dp, vertical = 10.dp),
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
            TextButton(
                onClick = onReject,
                enabled = !busy,
                modifier = Modifier.heightIn(min = 44.dp),
            ) {
                Text(stringResource(R.string.activity_reject), color = colors.danger)
            }
        }
    }
}

@Composable
private fun PanelGoalRow(goal: PanelGoal, onOpen: () -> Unit) {
    val colors = SpatialTheme.colors
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 44.dp)
            .clip(RoundedCornerShape(10.dp))
            .clickable(role = Role.Button, onClick = onOpen)
            .padding(horizontal = 8.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Icon(
            imageVector = Icons.Outlined.TrackChanges,
            contentDescription = null,
            tint = colors.textSecondary,
            modifier = Modifier.size(16.dp),
        )
        Column(modifier = Modifier.weight(1f)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(
                    text = goal.title,
                    style = MaterialTheme.typography.bodyMedium.copy(
                        fontWeight = FontWeight.Medium,
                        fontSize = 14.sp,
                    ),
                    color = colors.textPrimary,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f, fill = false),
                )
                panelGoalStatusLabel(goal.status)?.let { label ->
                    Spacer(Modifier.width(8.dp))
                    PanelPill(
                        text = stringResource(
                            when (label) {
                                PanelGoalStatusLabel.Planning -> R.string.activity_goal_planning
                                PanelGoalStatusLabel.WaitingApproval ->
                                    R.string.activity_waiting_approval
                                PanelGoalStatusLabel.Approved -> R.string.activity_goal_approved
                                PanelGoalStatusLabel.Running -> R.string.activity_running
                                PanelGoalStatusLabel.Submitted -> R.string.activity_submitted
                                PanelGoalStatusLabel.WaitingDecision ->
                                    R.string.activity_goal_waiting_decision
                                PanelGoalStatusLabel.WaitingAction ->
                                    R.string.activity_goal_waiting_action
                                PanelGoalStatusLabel.Paused -> R.string.activity_paused
                                PanelGoalStatusLabel.Failed -> R.string.activity_failed
                                PanelGoalStatusLabel.Done -> R.string.activity_done
                                PanelGoalStatusLabel.Stopped -> R.string.activity_stopped
                            },
                        ),
                        background = colors.glassSubtle,
                        textColor = colors.textSecondary,
                    )
                }
                if (goal.shared) {
                    Spacer(Modifier.width(6.dp))
                    PanelPill(
                        text = stringResource(R.string.activity_shared),
                        background = colors.glassSubtle,
                        textColor = colors.textSecondary,
                    )
                }
            }
            (goal.detailLine ?: goal.nextStep)?.let { detail ->
                Text(
                    text = detail,
                    style = MaterialTheme.typography.bodySmall.copy(fontSize = 12.5.sp),
                    color = colors.textSecondary,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
        goal.updatedAt?.let { updatedAt ->
            Text(
                text = panelTimeText(updatedAt),
                style = MaterialTheme.typography.bodySmall.copy(fontSize = 12.sp),
                color = colors.textSecondary,
            )
        }
    }
}
