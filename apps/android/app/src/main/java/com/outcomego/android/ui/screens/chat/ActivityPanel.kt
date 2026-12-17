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
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Assignment
import androidx.compose.material.icons.outlined.CheckCircle
import androidx.compose.material.icons.outlined.Circle
import androidx.compose.material.icons.outlined.Close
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

internal enum class ActivityPanelTab { Activity, Approvals, Goals }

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
 * Centred floating card: avatar half-overlapping the top edge, name, and the
 * live status line with its clock. Tapping opens the panel on the approvals
 * queue when there is something to decide there, else on activity.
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
    val now = rememberPanelNow()
    val summary = panel.data?.summary?.takeIf { it.botId == bot.botId }
    val status = summary?.headlineStatus ?: PanelStatus.Idle
    val line = panelHeadlineLine(
        summary = summary,
        nowMs = now,
        unknown = !panel.loaded || panel.loadError,
        stale = panel.stale && panel.loaded,
    )
    val openDescription = stringResource(R.string.activity_open, bot.title, line)
    Box(
        modifier = modifier
            .widthIn(min = 148.dp, max = 320.dp)
            .padding(top = 25.dp)
            .semantics { contentDescription = openDescription }
            .testTag("activity-floating-card"),
    ) {
        SpatialGlassSurface(
            tier = GlassTier.Floating,
            shape = RoundedCornerShape(24.dp),
            shadowElevation = 8.dp,
            onClick = {
                onOpen(
                    if ((summary?.pendingApprovals ?: 0) > 0) {
                        ActivityPanelTab.Approvals
                    } else {
                        ActivityPanelTab.Activity
                    },
                )
            },
            modifier = Modifier.fillMaxWidth(),
        ) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(start = 18.dp, end = 18.dp, top = 30.dp, bottom = 11.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                Text(
                    text = bot.title,
                    style = MaterialTheme.typography.titleMedium.copy(
                        fontWeight = FontWeight.SemiBold,
                        fontSize = 16.sp,
                    ),
                    color = colors.textPrimary,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    textAlign = TextAlign.Center,
                )
                Spacer(Modifier.height(3.dp))
                if (status == PanelStatus.WaitingApproval) {
                    val green = frostedGreen()
                    Text(
                        text = line,
                        style = MaterialTheme.typography.bodySmall.copy(
                            fontWeight = FontWeight.SemiBold,
                            fontSize = 12.sp,
                        ),
                        color = green.text,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier
                            .clip(CircleShape)
                            .background(green.background)
                            .border(0.65.dp, green.border, CircleShape)
                            .padding(horizontal = 10.dp, vertical = 2.dp),
                    )
                } else {
                    Text(
                        text = line,
                        style = MaterialTheme.typography.bodySmall.copy(fontSize = 12.sp),
                        color = if (status == PanelStatus.Failed) {
                            panelStatusColor(status)
                        } else {
                            colors.textSecondary
                        },
                        fontWeight = if (status == PanelStatus.Failed) {
                            FontWeight.SemiBold
                        } else {
                            FontWeight.Normal
                        },
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
        }
        Box(
            modifier = Modifier
                .align(Alignment.TopCenter)
                .offset(y = (-25).dp),
        ) {
            Box(
                modifier = Modifier
                    .size(55.dp)
                    .clip(CircleShape)
                    .background(colors.canvasBase),
                contentAlignment = Alignment.Center,
            ) {
                ConversationAvatar(
                    conversation = bot,
                    accountName = accountName,
                    members = emptyList(),
                    size = 50.dp,
                    showWorking = false,
                    ringColor = colors.canvasBase,
                )
            }
            Box(
                modifier = Modifier
                    .align(Alignment.BottomEnd)
                    .size(12.dp)
                    .clip(CircleShape)
                    .background(panelStatusColor(status))
                    .border(2.dp, colors.canvasBase, CircleShape),
            )
        }
    }
}

/* ------------------------------------------------------------------ */
/* Full-screen panel sheet                                            */
/* ------------------------------------------------------------------ */

/**
 * The current bot's panel: large avatar, name, status line, and the three
 * segments (activity / to approve / goals). Notification settings live in
 * global settings only, so there is no notification segment here.
 */
@Composable
internal fun ActivityPanelSheet(
    bot: Conversation,
    accountName: String,
    panel: ActivityPanelUiState,
    initialTab: ActivityPanelTab,
    onClose: () -> Unit,
    onRefresh: () -> Unit,
    onLoadTask: suspend (String) -> Result<PanelTaskDetail>,
    onDecide: suspend (PanelApproval, Boolean) -> Boolean,
    onDismissTask: (PanelTask) -> Unit,
    onClearNotice: (Long) -> Unit,
    onOpenGoal: (String) -> Unit,
) {
    val colors = SpatialTheme.colors
    val now = rememberPanelNow()
    var tab by remember(bot.botId) { mutableStateOf(initialTab) }
    var openTask by remember(bot.botId) { mutableStateOf<PanelTask?>(null) }
    var confirming by remember(bot.botId) { mutableStateOf<PanelApproval?>(null) }
    val scope = rememberCoroutineScope()
    var earlierOpen by remember(bot.botId) {
        mutableStateOf(panelGroupOpenState["${bot.botId}:earlier"] ?: false)
    }
    val data = panel.data?.takeIf { panel.botId == bot.botId }
    val summary = data?.summary
    val status = summary?.headlineStatus ?: PanelStatus.Idle
    val approvals = data?.approvals.orEmpty()
    val today = remember(data) { sortPanelTasks(data?.today.orEmpty()) }
    val earlier = remember(data) { sortPanelTasks(data?.earlier.orEmpty()) }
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
    val headlineUnknown = summary == null && (!panel.loaded || panel.loadError)

    LaunchedEffect(bot.botId) { onRefresh() }
    // A decided approval leaves the queue; never keep its confirm layer open.
    LaunchedEffect(approvals) {
        val current = confirming
        if (current != null && panel.busyApprovalId == null &&
            approvals.none { it.id == current.id } && data != null
        ) {
            confirming = null
        }
    }
    panel.notice?.let { notice ->
        LaunchedEffect(notice.id) {
            delay(4_000)
            onClearNotice(notice.id)
        }
    }
    BackHandler(enabled = confirming == null && openTask == null) { onClose() }

    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(colors.canvasBase)
            .testTag("activity-panel-sheet"),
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
                Spacer(Modifier.weight(1f))
                SpatialIconOrb(
                    icon = Icons.Outlined.Close,
                    contentDescription = stringResource(R.string.activity_close),
                    onClick = onClose,
                    testTag = "activity-panel-close",
                )
            }
            LazyColumn(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth()
                    .padding(horizontal = 22.dp),
            ) {
                item(key = "panel-header") {
                    Column(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalAlignment = Alignment.CenterHorizontally,
                    ) {
                        Box {
                            ConversationAvatar(
                                conversation = bot,
                                accountName = accountName,
                                members = emptyList(),
                                size = 96.dp,
                                showWorking = false,
                                ringColor = colors.canvasBase,
                            )
                            Box(
                                modifier = Modifier
                                    .align(Alignment.BottomEnd)
                                    .size(16.dp)
                                    .clip(CircleShape)
                                    .background(panelStatusColor(status))
                                    .border(2.5.dp, colors.canvasBase, CircleShape),
                            )
                        }
                        Spacer(Modifier.height(12.dp))
                        Text(
                            text = bot.title,
                            style = MaterialTheme.typography.headlineMedium.copy(
                                fontWeight = FontWeight.SemiBold,
                                fontSize = 26.sp,
                            ),
                            color = colors.textPrimary,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            textAlign = TextAlign.Center,
                        )
                        Spacer(Modifier.height(4.dp))
                        val line = panelHeadlineLine(
                            summary = summary,
                            nowMs = now,
                            unknown = headlineUnknown,
                            stale = panelStale,
                        )
                        if (status == PanelStatus.WaitingApproval) {
                            val green = frostedGreen()
                            Text(
                                text = line,
                                style = MaterialTheme.typography.bodyMedium.copy(
                                    fontWeight = FontWeight.Medium,
                                    fontSize = 14.sp,
                                ),
                                color = green.text,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier
                                    .clip(CircleShape)
                                    .background(green.background)
                                    .border(0.65.dp, green.border, CircleShape)
                                    .padding(horizontal = 12.dp, vertical = 4.dp),
                            )
                        } else {
                            Text(
                                text = line,
                                style = MaterialTheme.typography.bodyMedium.copy(fontSize = 14.sp),
                                color = if (status == PanelStatus.Failed) {
                                    panelStatusColor(status)
                                } else {
                                    colors.textSecondary
                                },
                                fontWeight = if (status == PanelStatus.Failed) {
                                    FontWeight.Medium
                                } else {
                                    FontWeight.Normal
                                },
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                        data?.generatedAt?.let { generatedAt ->
                            Text(
                                text = stringResource(
                                    R.string.activity_updated_at,
                                    panelTimeText(generatedAt),
                                ),
                                style = MaterialTheme.typography.bodySmall.copy(fontSize = 11.sp),
                                color = colors.textTertiary,
                            )
                        }
                        Spacer(Modifier.height(20.dp))
                        PanelSegmentedControl(
                            tab = tab,
                            approvalCount = if (data != null) {
                                approvals.size
                            } else {
                                summary?.pendingApprovals ?: 0
                            },
                            onTabChange = { tab = it },
                        )
                        Spacer(Modifier.height(12.dp))
                    }
                }
                if (data != null && (panelStale || data.truncated)) {
                    item(key = "panel-stale") {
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
                                color = colors.textSecondary,
                                textAlign = TextAlign.Center,
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(vertical = 32.dp),
                            )
                        }
                    }
                    tab == ActivityPanelTab.Activity -> {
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
                                Spacer(Modifier.height(8.dp))
                            }
                        }
                        item(key = "scheduled-heading") {
                            PanelGroupHeading(
                                title = stringResource(
                                    R.string.activity_scheduled_count,
                                    data?.scheduled?.size ?: 0,
                                ),
                                groupKey = "scheduled",
                                botId = bot.botId.orEmpty(),
                                defaultOpen = true,
                            ) { open ->
                                if (open) {
                                    if (data?.scheduled.isNullOrEmpty()) {
                                        PanelEmptyLine(R.string.activity_nothing_scheduled)
                                    } else {
                                        data?.scheduled?.forEach { entry ->
                                            PanelScheduledRow(entry)
                                        }
                                    }
                                }
                            }
                        }
                        item(key = "today-heading") {
                            Spacer(Modifier.height(12.dp))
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
                                nowMs = now,
                                onDismiss = { onDismissTask(task) },
                            ) { openTask = task }
                        }
                        if (earlier.isNotEmpty()) {
                            item(key = "earlier-heading") {
                                Spacer(Modifier.height(12.dp))
                                PanelGroupHeading(
                                    title = stringResource(
                                        R.string.activity_earlier_count,
                                        earlier.size,
                                    ),
                                    groupKey = "earlier",
                                    botId = bot.botId.orEmpty(),
                                    defaultOpen = false,
                                    controlledOpen = earlierOpen,
                                    onControlledToggle = { earlierOpen = it },
                                ) { }
                            }
                            items(earlier, key = { "earlier-${it.id}" }) { task ->
                                // Earlier stays folded until its heading opens it; the
                                // heading owns the fold state through composition.
                                if (earlierOpen) {
                                    PanelTaskRow(
                                        task = task,
                                        nowMs = now,
                                        onDismiss = { onDismissTask(task) },
                                    ) { openTask = task }
                                }
                            }
                        }
                    }
                    tab == ActivityPanelTab.Approvals -> {
                        if (approvals.isEmpty()) {
                            item(key = "approvals-empty") {
                                Column(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .padding(vertical = 24.dp),
                                    horizontalAlignment = Alignment.CenterHorizontally,
                                ) {
                                    Text(
                                        text = stringResource(R.string.activity_nothing_to_approve),
                                        style = MaterialTheme.typography.bodyMedium,
                                        color = colors.textSecondary,
                                        textAlign = TextAlign.Center,
                                    )
                                    if (waitingTasks > 0) {
                                        Spacer(Modifier.height(8.dp))
                                        Text(
                                            text = stringResource(
                                                R.string.activity_waiting_tasks_short,
                                                waitingTasks,
                                            ),
                                            style = MaterialTheme.typography.bodyMedium,
                                            color = colors.textSecondary,
                                            textAlign = TextAlign.Center,
                                        )
                                        TextButton(
                                            onClick = { tab = ActivityPanelTab.Activity },
                                            modifier = Modifier.heightIn(min = 44.dp),
                                        ) {
                                            Text(
                                                stringResource(R.string.activity_view_waiting_tasks),
                                                color = colors.accent,
                                            )
                                        }
                                    }
                                }
                            }
                        } else {
                            items(approvals, key = { "approval-${it.id}" }) { approval ->
                                PanelApprovalCard(
                                    approval = approval,
                                    nowMs = now,
                                    busy = panel.busyApprovalId != null,
                                    onReview = { confirming = approval },
                                    onReject = { scope.launch { onDecide(approval, false) } },
                                )
                                Spacer(Modifier.height(8.dp))
                            }
                        }
                    }
                    else -> {
                        item(key = "goals-heading") {
                            Text(
                                text = stringResource(R.string.activity_goals_of, bot.title),
                                style = MaterialTheme.typography.titleLarge.copy(
                                    fontWeight = FontWeight.SemiBold,
                                    fontSize = 18.sp,
                                ),
                                color = colors.textPrimary,
                                modifier = Modifier.padding(horizontal = 4.dp),
                            )
                            Spacer(Modifier.height(4.dp))
                        }
                        if (data?.goals.isNullOrEmpty()) {
                            item(key = "goals-empty") {
                                Text(
                                    text = stringResource(R.string.activity_no_goals),
                                    style = MaterialTheme.typography.bodyMedium,
                                    color = colors.textSecondary,
                                    textAlign = TextAlign.Center,
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .padding(vertical = 24.dp),
                                )
                            }
                        } else {
                            items(data?.goals.orEmpty(), key = { "goal-${it.id}" }) { goal ->
                                PanelGoalRow(goal) {
                                    onClose()
                                    onOpenGoal(goal.id)
                                }
                            }
                        }
                    }
                }
                item(key = "panel-bottom") { Spacer(Modifier.height(24.dp)) }
            }
        }

        panel.notice?.let { notice ->
            Box(
                modifier = Modifier
                    .align(Alignment.BottomCenter)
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

        val liveTask = openTask?.let { task ->
            allTasks.firstOrNull { it.id == task.id } ?: task
        }
        if (liveTask != null) {
            val approvalForTask = liveTask.approvalId?.let { approvalId ->
                approvals.firstOrNull { it.id == approvalId }
            }
            ActivityTaskDetailSheet(
                botName = bot.title,
                task = liveTask,
                approval = approvalForTask,
                busyApprovalId = panel.busyApprovalId,
                refreshKey = data?.generatedAt,
                onClose = { openTask = null },
                onLoadTask = onLoadTask,
                onApprove = { confirming = it },
                onReject = { approval -> scope.launch { onDecide(approval, false) } },
            )
        }
        confirming?.let { approval ->
            ActivityApprovalConfirmSheet(
                approval = approval,
                busy = panel.busyApprovalId == approval.id,
                anyBusy = panel.busyApprovalId != null,
                onCancel = { confirming = null },
                onDecide = onDecide,
                onSettled = { confirming = null },
            )
        }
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
private fun PanelSegmentedControl(
    tab: ActivityPanelTab,
    approvalCount: Int,
    onTabChange: (ActivityPanelTab) -> Unit,
) {
    val colors = SpatialTheme.colors
    val segments = listOf(
        Triple(ActivityPanelTab.Activity, R.string.activity_tab_activity, Icons.Outlined.Assignment),
        Triple(ActivityPanelTab.Approvals, R.string.activity_tab_approvals, Icons.Outlined.Schedule),
        Triple(ActivityPanelTab.Goals, R.string.activity_tab_goals, Icons.Outlined.TrackChanges),
    )
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clip(CircleShape)
            .background(colors.glassSubtle)
            .padding(4.dp),
    ) {
        segments.forEach { (segment, labelRes, icon) ->
            val selected = tab == segment
            Column(
                modifier = Modifier
                    .weight(1f)
                    .heightIn(min = 52.dp)
                    .clip(CircleShape)
                    .background(
                        when {
                            !selected -> Color.Transparent
                            // Dark selected segment needs a clearly lifted fill.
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
                                CircleShape,
                            )
                        } else {
                            Modifier
                        },
                    )
                    .clickable(role = Role.Tab) { onTabChange(segment) }
                    .semantics { this.selected = selected }
                    .testTag("activity-tab-${segment.name.lowercase()}"),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.Center,
            ) {
                Box {
                    Icon(
                        imageVector = icon,
                        contentDescription = null,
                        tint = if (selected) colors.textPrimary else colors.textSecondary,
                        modifier = Modifier.size(20.dp),
                    )
                    if (segment == ActivityPanelTab.Approvals && approvalCount > 0) {
                        Box(
                            modifier = Modifier
                                .align(Alignment.TopEnd)
                                .offset(x = 12.dp, y = (-6).dp)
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
                Text(
                    text = stringResource(labelRes),
                    style = MaterialTheme.typography.labelSmall.copy(
                        fontSize = 11.sp,
                        fontWeight = FontWeight.Medium,
                    ),
                    color = if (selected) colors.textPrimary else colors.textSecondary,
                )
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
            style = MaterialTheme.typography.titleLarge.copy(
                fontWeight = FontWeight.SemiBold,
                fontSize = 18.sp,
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
private fun PanelScheduledRow(entry: PanelScheduledTask) {
    val colors = SpatialTheme.colors
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 44.dp)
            .padding(horizontal = 8.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Icon(
            imageVector = Icons.Outlined.History,
            contentDescription = null,
            tint = colors.textSecondary,
            modifier = Modifier.size(16.dp),
        )
        Column(modifier = Modifier.weight(1f)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(
                    text = entry.title,
                    style = MaterialTheme.typography.bodyMedium.copy(
                        fontWeight = FontWeight.Medium,
                        fontSize = 14.sp,
                    ),
                    color = colors.textPrimary,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f, fill = false),
                )
                if (entry.paused) {
                    Spacer(Modifier.width(8.dp))
                    PanelPill(
                        text = stringResource(R.string.activity_paused),
                        background = colors.glassSubtle,
                        textColor = colors.textSecondary,
                    )
                }
            }
            val lastLabel = when {
                panelLastResultIsSkipped(entry.lastResult) ->
                    stringResource(R.string.activity_skipped)
                else -> panelLastResultStatus(entry.lastResult)?.let { panelStatusLabel(it) }
            }
            val meta = listOfNotNull(
                entry.scheduleText,
                lastLabel?.let { stringResource(R.string.activity_last_run, it) },
            ).joinToString(" · ")
            if (meta.isNotEmpty()) {
                Text(
                    text = meta,
                    style = MaterialTheme.typography.bodySmall.copy(fontSize = 12.5.sp),
                    color = colors.textSecondary,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            entry.lastDetail?.let { detail ->
                Text(
                    text = detail,
                    style = MaterialTheme.typography.bodySmall.copy(fontSize = 12.5.sp),
                    color = colors.textSecondary,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
        if (!entry.paused && entry.nextRunAt != null) {
            Text(
                text = stringResource(R.string.activity_next_run, panelTimeText(entry.nextRunAt)),
                style = MaterialTheme.typography.bodySmall.copy(fontSize = 12.sp),
                color = colors.textSecondary,
                textAlign = TextAlign.End,
            )
        }
    }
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
