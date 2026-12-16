@file:OptIn(ExperimentalLayoutApi::class, ExperimentalMaterial3Api::class)

package com.outcomego.features

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.Orientation
import androidx.compose.foundation.gestures.draggable
import androidx.compose.foundation.gestures.rememberDraggableState
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.pager.HorizontalPager
import androidx.compose.foundation.pager.PagerState
import androidx.compose.foundation.pager.rememberPagerState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.outlined.CheckCircle
import androidx.compose.material.icons.outlined.Checklist
import androidx.compose.material.icons.outlined.Flag
import androidx.compose.material.icons.outlined.Language
import androidx.compose.material.icons.outlined.PlayCircle
import androidx.compose.material.icons.outlined.SmartToy
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.material3.TopAppBarState
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.lerp
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.input.nestedscroll.nestedScroll
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.SubcomposeLayout
import androidx.compose.ui.layout.layout
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.positionInParent
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import com.outcomego.android.R
import com.outcomego.android.ui.designsystem.GlassTier
import com.outcomego.android.ui.designsystem.SpatialGlassSurface
import com.outcomego.android.ui.designsystem.SpatialPrimaryButton
import com.outcomego.android.ui.designsystem.SpatialRadii
import com.outcomego.android.ui.designsystem.SpatialSecondaryButton
import com.outcomego.android.ui.designsystem.SpatialSpacing
import com.outcomego.android.ui.designsystem.SpatialTheme
import com.outcomego.mobile.core.OutcomeGoRequestException
import com.outcomego.mobile.core.OutcomeInboxItem
import com.outcomego.mobile.core.OutcomeLinkTarget
import com.outcomego.mobile.core.OutcomeSummary
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.launch
import java.time.Instant
import java.time.ZoneId
import kotlin.math.abs
import kotlin.math.floor
import kotlin.math.roundToInt

private val TAB_HEIGHT = 40.dp

/** Where one tab sits inside the strip, in pixels, so the sliding pill can follow the pager between two tabs. */
private data class TabBounds(val start: Int, val width: Int)

/**
 * First screen of the goals page. "Needs me", "In progress", "Upcoming" and "Completed" are four sections of
 * equal rank: one strip fixed at the top switches between them, and so does a swipe on the page. Each section
 * scrolls on its own. It reads the same sources as the desktop dashboard, one card per line instead of
 * side-by-side columns, so the page works at a phone's width.
 *
 * [selectedSection] is kept by the caller, so coming back from a goal reopens the section that was left.
 */
@Composable
internal fun OutcomeOverviewTab(
    gateway: FeatureGateway,
    bots: List<OutcomeBotOption>,
    refreshVersion: Int,
    selectedSection: OverviewSection,
    onSectionChange: (OverviewSection) -> Unit,
    onOpenOutcome: (String) -> Unit,
    onOpenStep: (OutcomeInboxItem) -> Unit,
    onOpenConversation: (String) -> Unit,
    onCreateNew: () -> Unit,
    onUnsupported: () -> Unit,
    onAuthenticationRequired: (OutcomeLinkTarget) -> Unit,
) {
    val colors = SpatialTheme.colors
    val chinese = LocalAppLanguage.current == AppSettings.Language.Chinese
    var overview by remember(gateway) { mutableStateOf<OutcomeOverview?>(null) }
    var loading by remember(gateway) { mutableStateOf(false) }
    var pullRefreshing by remember(gateway) { mutableStateOf(false) }
    var failure by remember(gateway) { mutableStateOf(false) }
    var message by remember(gateway) { mutableStateOf<String?>(null) }
    var actingOn by remember(gateway) { mutableStateOf<String?>(null) }
    var includeHistory by rememberSaveable { mutableStateOf(false) }
    var needsMeExpanded by rememberSaveable { mutableStateOf(false) }
    var progressExpanded by rememberSaveable { mutableStateOf(false) }
    var upcomingExpanded by rememberSaveable { mutableStateOf(false) }
    var completedExpanded by rememberSaveable { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    val botNames = remember(bots) { bots.associate { it.id to it.name } }
    val conflict = localizedText("The to-do changed. The list was refreshed.", "待办已变化，已刷新列表。")
    val updateFailed = localizedText("Could not update the to-do.", "无法更新待办。")
    val confirmFailed = localizedText("Could not confirm the session. Try again.", "无法确认该会话，请重试。")
    val retryLabel = localizedText("Could not load the overview. Retry", "无法加载概览，重试")

    suspend fun load() {
        if (loading) return
        loading = true
        failure = false
        loadOutcomeOverview(gateway, includeHistory).fold(
            onSuccess = { next -> if (next == null) onUnsupported() else overview = next },
            onFailure = {
                if ((it as? OutcomeGoRequestException)?.error?.status == 401) {
                    overview = null
                    onAuthenticationRequired(OutcomeLinkTarget())
                } else failure = true
            },
        )
        loading = false
    }

    fun act(todo: MobileTodo, action: MobileTodoAction) {
        if (actingOn != null) return
        scope.launch {
            actingOn = todo.id
            message = null
            val error = gateway.actOnTodo(todo, action).exceptionOrNull()
            when {
                error == null -> Unit
                (error as? OutcomeGoRequestException)?.error?.status == 401 -> onAuthenticationRequired(OutcomeLinkTarget())
                (error as? OutcomeGoRequestException)?.error?.status == 409 -> message = conflict
                else -> message = updateFailed
            }
            actingOn = null
            load()
        }
    }

    /** Confirms a plugin session as handled. A 409 means it changed meanwhile: nothing is confirmed, the reload shows it. */
    fun acknowledge(ask: PluginSessionAsk) {
        val id = sessionIdOfKey(ask.key) ?: return
        if (actingOn != null) return
        scope.launch {
            actingOn = ask.key
            message = null
            val error = gateway.acknowledgePluginWork(id, ask.revision).exceptionOrNull()
            when {
                error == null -> Unit
                (error as? OutcomeGoRequestException)?.error?.status == 401 -> onAuthenticationRequired(OutcomeLinkTarget())
                (error as? OutcomeGoRequestException)?.error?.status == 409 -> Unit
                else -> message = confirmFailed
            }
            actingOn = null
            load()
        }
    }

    LaunchedEffect(gateway, refreshVersion, includeHistory) { load() }

    fun triggerPullRefresh() {
        if (pullRefreshing) return
        scope.launch {
            pullRefreshing = true
            load()
            pullRefreshing = false
        }
    }

    val data = overview
    Column(Modifier.fillMaxSize()) {
        // Reserved even when idle, so the strip below does not jump when a refresh starts.
        Box(Modifier.fillMaxWidth().height(3.dp)) {
            if (loading && !pullRefreshing && data != null) LinearProgressIndicator(Modifier.fillMaxWidth())
        }
        if (data == null) {
            PullToRefreshBox(
                isRefreshing = pullRefreshing,
                onRefresh = ::triggerPullRefresh,
                modifier = Modifier.weight(1f).fillMaxWidth(),
            ) {
                Box(
                    Modifier
                        .fillMaxSize()
                        .verticalScroll(rememberScrollState())
                        .padding(SpatialSpacing.lg),
                    contentAlignment = Alignment.TopCenter,
                ) {
                    if (failure) {
                        TextButton(onClick = { scope.launch { load() } }) { Text(retryLabel) }
                    } else if (!pullRefreshing) {
                        CircularProgressIndicator()
                    }
                }
            }
        } else {
            val queue = remember(data) {
                buildAttentionQueue(data.steps, data.goals, data.todos, data.requests, data.sessionAsks)
            }
            val progress = remember(data, queue) {
                mergeInProgress(data.activity, data.goals, queue, data.digests, data.outcomeFolded)
            }
            val completed = remember(data) { completedActivity(data.activity, data.outcomeFolded) }
            val upcoming = remember(data) { sortUpcoming(data.upcoming) }
            val activeGroups = remember(data) { sessionGroups(activeSessions(data.sessions), data.activitySync) }
            val finishedGroups = remember(data) { sessionGroups(finishedSessions(data.sessions), emptyList()) }
            val activeCount = remember(activeGroups) { activeGroups.sumOf { it.sessions.size } }
            val finishedCount = remember(finishedGroups) { finishedGroups.sumOf { it.sessions.size } }
            val notices = remember(data) { sessionNotices(data.queueSync) }
            val now = remember(data) { Instant.now() }
            val zone = remember { ZoneId.systemDefault() }
            val nothingAtAll = data.goals.isEmpty() && queue.isEmpty() && upcoming.isEmpty() &&
                progress.isEmpty() && completed.isEmpty() && activeCount == 0 && finishedCount == 0
            val loadSessions: suspend (FoldTarget) -> Result<List<PluginSession>> =
                { target -> gateway.foldedPluginWork(target, includeHistory) }

            if (failure) {
                TextButton(onClick = { scope.launch { load() } }, modifier = Modifier.padding(horizontal = SpatialSpacing.sm)) {
                    Text(retryLabel)
                }
            }
            val metricsScroll = TopAppBarDefaults.exitUntilCollapsedScrollBehavior()
            val needsMeCount = overviewCount(queue.size)
            val inProgressCount = overviewCount(progress.size + activeCount, data.goalsTruncated)
            OverviewMetrics(
                state = metricsScroll.state,
                needsMe = needsMeCount,
                inProgress = inProgressCount,
                accepted = overviewCount(data.goals.count { it.status == "accepted" }, data.goalsTruncated),
                total = overviewCount(data.goals.size, data.goalsTruncated),
            )
            if (nothingAtAll) {
                PullToRefreshBox(
                    isRefreshing = pullRefreshing,
                    onRefresh = ::triggerPullRefresh,
                    modifier = Modifier.weight(1f).fillMaxWidth(),
                ) {
                    Column(
                        modifier = Modifier
                            .fillMaxSize()
                            .nestedScroll(metricsScroll.nestedScrollConnection)
                            .verticalScroll(rememberScrollState())
                            .padding(horizontal = SpatialSpacing.md, vertical = SpatialSpacing.xs),
                    ) {
                        SpatialGlassSurface(
                            modifier = Modifier.fillMaxWidth(),
                            tier = GlassTier.Subtle,
                            shape = RoundedCornerShape(SpatialRadii.lg),
                        ) {
                            Column(
                                modifier = Modifier.padding(SpatialSpacing.lg),
                                horizontalAlignment = Alignment.CenterHorizontally,
                                verticalArrangement = Arrangement.spacedBy(SpatialSpacing.sm),
                            ) {
                                Text(
                                    text = localizedText("No outcomes yet", "暂无目标"),
                                    style = MaterialTheme.typography.titleSmall,
                                    color = colors.textSecondary,
                                )
                                SpatialPrimaryButton(label = localizedText("New Outcome", "新建目标"), onClick = onCreateNew)
                            }
                        }
                    }
                }
            } else {
                val sections = remember(data.activity != null, queue.isNotEmpty()) {
                    overviewSections(hasActivity = data.activity != null, hasNeedsMe = queue.isNotEmpty())
                }
                val resolvedSection = resolveOverviewSection(selectedSection, sections)
                val initialPage = sections.indexOf(resolvedSection).coerceIn(0, sections.lastIndex)
                val currentOnSectionChange by rememberUpdatedState(onSectionChange)
                val haptic = LocalAppHaptics.current
                LaunchedEffect(resolvedSection, selectedSection) {
                    if (resolvedSection != selectedSection) {
                        currentOnSectionChange(resolvedSection)
                    }
                }
                val labels = sections.map { sectionLabel(it) }
                val counts = sections.map { section ->
                    when (section) {
                        OverviewSection.NeedsMe -> needsMeCount
                        OverviewSection.InProgress -> inProgressCount
                        OverviewSection.Upcoming -> overviewCount(upcoming.size)
                        OverviewSection.Completed -> overviewCount(completed.size + finishedCount)
                    }
                }
                // Something waiting on the owner is the one count that keeps its warm color on every tab.
                val alerts = sections.map { it == OverviewSection.NeedsMe && queue.isNotEmpty() }

                key(sections) {
                    val pagerState = rememberPagerState(
                        initialPage = initialPage,
                        pageCount = { sections.size },
                    )
                    LaunchedEffect(pagerState, sections) {
                        snapshotFlow { pagerState.settledPage }.drop(1).collect { page ->
                            sections.getOrNull(page)?.let { section ->
                                currentOnSectionChange(section)
                                haptic.play(HapticEffect.Selection)
                            }
                        }
                    }

                    OverviewTabs(
                        labels = labels,
                        counts = counts,
                        alerts = alerts,
                        pagerState = pagerState,
                        onSelect = { index -> scope.launch { pagerState.animateScrollToPage(index) } },
                        modifier = Modifier.padding(horizontal = SpatialSpacing.md, vertical = SpatialSpacing.xs),
                    )
                    PullToRefreshBox(
                        isRefreshing = pullRefreshing,
                        onRefresh = ::triggerPullRefresh,
                        modifier = Modifier.weight(1f).fillMaxWidth(),
                    ) {
                        HorizontalPager(
                            state = pagerState,
                            modifier = Modifier.fillMaxSize().nestedScroll(metricsScroll.nestedScrollConnection),
                            key = { sections[it].ordinal },
                        ) { index ->
                            SectionPage {
                                when (sections[index]) {
                                    OverviewSection.NeedsMe -> NeedsMePage(
                                        queue = queue,
                                        notices = notices,
                                        botNames = botNames,
                                        message = message,
                                        expanded = needsMeExpanded,
                                        onToggle = { needsMeExpanded = !needsMeExpanded },
                                        now = now,
                                        zone = zone,
                                        chinese = chinese,
                                        busy = actingOn != null,
                                        onOpenOutcome = onOpenOutcome,
                                        onOpenStep = onOpenStep,
                                        onOpenConversation = onOpenConversation,
                                        onAct = ::act,
                                        onAcknowledge = ::acknowledge,
                                    )
                                    OverviewSection.InProgress -> InProgressPage(
                                        rows = progress,
                                        groups = activeGroups,
                                        botNames = botNames,
                                        expanded = progressExpanded,
                                        onToggle = { progressExpanded = !progressExpanded },
                                        now = now,
                                        zone = zone,
                                        chinese = chinese,
                                        includeHistory = includeHistory,
                                        loadSessions = loadSessions,
                                        onOpenOutcome = onOpenOutcome,
                                        onOpenConversation = onOpenConversation,
                                    )
                                    OverviewSection.Upcoming -> UpcomingPage(
                                        items = upcoming,
                                        expanded = upcomingExpanded,
                                        onToggle = { upcomingExpanded = !upcomingExpanded },
                                        now = now,
                                        zone = zone,
                                        chinese = chinese,
                                        onOpenOutcome = onOpenOutcome,
                                    )
                                    OverviewSection.Completed -> CompletedPage(
                                        rows = completed,
                                        groups = finishedGroups,
                                        botNames = botNames,
                                        expanded = completedExpanded,
                                        onToggle = { completedExpanded = !completedExpanded },
                                        includeHistory = includeHistory,
                                        onToggleHistory = { includeHistory = !includeHistory },
                                        busy = loading,
                                        now = now,
                                        zone = zone,
                                        chinese = chinese,
                                        loadSessions = loadSessions,
                                        onOpenOutcome = onOpenOutcome,
                                        onOpenConversation = onOpenConversation,
                                    )
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun OverviewMetrics(
    state: TopAppBarState,
    needsMe: String,
    inProgress: String,
    accepted: String,
    total: String,
) {
    val colors = SpatialTheme.colors
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clipToBounds()
            .draggable(
                state = rememberDraggableState { delta -> state.heightOffset += delta },
                orientation = Orientation.Vertical,
            )
            .layout { measurable, constraints ->
                val grid = measurable.measure(constraints)
                state.heightOffsetLimit = -grid.height.toFloat()
                val offset = state.heightOffset.roundToInt().coerceIn(-grid.height, 0)
                layout(grid.width, grid.height + offset) { grid.placeRelative(0, offset) }
            }
            .padding(horizontal = SpatialSpacing.md, vertical = SpatialSpacing.xs),
        verticalArrangement = Arrangement.spacedBy(SpatialSpacing.xs),
    ) {
        Row(horizontalArrangement = Arrangement.spacedBy(SpatialSpacing.xs)) {
            OutcomeMetricTile(localizedText("Needs me", "需要我处理"), needsMe, Icons.Outlined.Checklist, colors.warning, Modifier.weight(1f))
            OutcomeMetricTile(localizedText("In progress", "进行中"), inProgress, Icons.Outlined.PlayCircle, colors.accent, Modifier.weight(1f))
        }
        Row(horizontalArrangement = Arrangement.spacedBy(SpatialSpacing.xs)) {
            OutcomeMetricTile(localizedText("Accepted", "已验收"), accepted, Icons.Outlined.CheckCircle, colors.success, Modifier.weight(1f))
            OutcomeMetricTile(localizedText("All goals", "全部目标"), total, Icons.Outlined.Flag, colors.textSecondary, Modifier.weight(1f))
        }
    }
}

@Composable
private fun sectionLabel(section: OverviewSection): String = when (section) {
    OverviewSection.NeedsMe -> localizedText("Needs me", "需要我处理")
    OverviewSection.InProgress -> localizedText("In progress", "进行中")
    OverviewSection.Upcoming -> localizedText("Coming up", "近期安排")
    OverviewSection.Completed -> localizedText("Completed", "最近完成")
}

private fun mix(from: Int, to: Int, fraction: Float): Int = from + ((to - from) * fraction).roundToInt()

/** Where the sliding pill is: between two neighbouring tabs while the page is dragged, on one tab when it rests. */
private fun pillSpan(pagerState: PagerState, bounds: Map<Int, TabBounds>, lastIndex: Int): TabBounds? {
    val position = (pagerState.currentPage + pagerState.currentPageOffsetFraction).coerceIn(0f, lastIndex.toFloat())
    val from = floor(position).toInt()
    val a = bounds[from] ?: return null
    val b = bounds[(from + 1).coerceAtMost(lastIndex)] ?: return null
    val fraction = position - from
    return TabBounds(mix(a.start, b.start, fraction), mix(a.width, b.width, fraction))
}

/**
 * The strip that switches sections. A pill slides under the labels as the page is dragged, not after it settles,
 * and each label fades between its resting and selected color by how close the page is, so strip and page move as
 * one. Tabs take the width of their words and spread over the strip; when the words do not fit (English, a large
 * font) the strip scrolls and keeps the selected tab in view.
 */
@Composable
private fun OverviewTabs(
    labels: List<String>,
    counts: List<String>,
    alerts: List<Boolean>,
    pagerState: PagerState,
    onSelect: (Int) -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = SpatialTheme.colors
    val pill = RoundedCornerShape(SpatialRadii.pill)
    val scroll = rememberScrollState()
    val bounds = remember(labels.size) { mutableStateMapOf<Int, TabBounds>() }
    val lastIndex = (labels.size - 1).coerceAtLeast(0)

    SpatialGlassSurface(modifier.fillMaxWidth(), tier = GlassTier.Subtle, shape = pill) {
        BoxWithConstraints(Modifier.fillMaxWidth().padding(4.dp)) {
            val viewport = maxWidth
            val viewportPx = constraints.maxWidth
            LaunchedEffect(pagerState, scroll, viewportPx) {
                snapshotFlow { Triple(pagerState.currentPage, bounds[pagerState.currentPage], scroll.maxValue) }
                    .collectLatest { (_, tab, max) ->
                        if (tab != null) scroll.animateScrollTo((tab.start + tab.width / 2 - viewportPx / 2).coerceIn(0, max))
                    }
            }
            Box(Modifier.horizontalScroll(scroll)) {
                if (bounds.size == labels.size) {
                    // Position and width are read while laying out, so a drag moves the pill without recomposing.
                    Box(
                        Modifier
                            .offset { IntOffset(pillSpan(pagerState, bounds, lastIndex)?.start ?: 0, 0) }
                            .layout { measurable, _ ->
                                val width = pillSpan(pagerState, bounds, lastIndex)?.width ?: 0
                                val placeable = measurable.measure(Constraints.fixed(width, TAB_HEIGHT.roundToPx()))
                                layout(placeable.width, placeable.height) { placeable.place(0, 0) }
                            }
                            .clip(pill)
                            .background(colors.glassCard)
                            .border(0.75.dp, colors.glassBorderMid, pill),
                    )
                }
                Row(
                    modifier = Modifier.widthIn(min = viewport),
                    horizontalArrangement = Arrangement.SpaceEvenly,
                ) {
                    labels.forEachIndexed { index, label ->
                        val position = pagerState.currentPage + pagerState.currentPageOffsetFraction
                        val closeness = (1f - abs(position - index)).coerceIn(0f, 1f)
                        Row(
                            modifier = Modifier
                                .onGloballyPositioned { coordinates ->
                                    val next = TabBounds(coordinates.positionInParent().x.roundToInt(), coordinates.size.width)
                                    if (bounds[index] != next) bounds[index] = next
                                }
                                .height(TAB_HEIGHT)
                                .clip(pill)
                                .clickable(role = Role.Tab) { onSelect(index) }
                                .semantics { selected = pagerState.currentPage == index }
                                .padding(horizontal = 10.dp),
                            horizontalArrangement = Arrangement.Center,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text(
                                text = label,
                                style = MaterialTheme.typography.labelLarge.copy(
                                    fontWeight = if (closeness > 0.5f) FontWeight.SemiBold else FontWeight.Medium,
                                ),
                                color = lerp(colors.textSecondary, colors.textPrimary, closeness),
                                maxLines = 1,
                            )
                            Text(
                                text = counts.getOrElse(index) { "" },
                                style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold),
                                color = if (alerts.getOrElse(index) { false }) colors.warning
                                else lerp(colors.textTertiary, colors.textSecondary, closeness),
                                maxLines = 1,
                                modifier = Modifier.padding(start = 4.dp),
                            )
                        }
                    }
                }
            }
        }
    }
}

/** One section's page: it scrolls by itself, so the strip above never moves. */
@Composable
private fun SectionPage(content: @Composable ColumnScope.() -> Unit) {
    Column(
        modifier = Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(start = SpatialSpacing.md, end = SpatialSpacing.md, top = SpatialSpacing.xs, bottom = SpatialSpacing.lg),
        verticalArrangement = Arrangement.spacedBy(SpatialSpacing.sm),
        content = content,
    )
}

@Composable
private fun NeedsMePage(
    queue: List<AttentionEntry>,
    notices: SessionNotices,
    botNames: Map<String, String>,
    message: String?,
    expanded: Boolean,
    onToggle: () -> Unit,
    now: Instant,
    zone: ZoneId,
    chinese: Boolean,
    busy: Boolean,
    onOpenOutcome: (String) -> Unit,
    onOpenStep: (OutcomeInboxItem) -> Unit,
    onOpenConversation: (String) -> Unit,
    onAct: (MobileTodo, MobileTodoAction) -> Unit,
    onAcknowledge: (PluginSessionAsk) -> Unit,
) {
    message?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = SpatialTheme.colors.warning) }
    SessionNoticeLines(notices)
    if (queue.isEmpty()) {
        PageEmpty(localizedText("Nothing needs you right now.", "目前没有需要你处理的事项。"))
        return
    }
    (if (expanded) queue else queue.take(OVERVIEW_ROW_LIMIT)).forEach { entry ->
        key(entry.key) {
            when (entry) {
                is AttentionEntry.Step -> StepCard(entry.item, now, chinese) { onOpenStep(entry.item) }
                is AttentionEntry.Goal -> GoalWaitingCard(entry.outcome, entry.category, now, chinese) { onOpenOutcome(entry.outcome.id) }
                is AttentionEntry.Todo -> TodoCard(
                    entry = entry.item,
                    now = now,
                    zone = zone,
                    chinese = chinese,
                    busy = busy,
                    onOpen = { onOpenOutcome(entry.item.outcome.id) },
                    onAct = { onAct(entry.item.outcome, it) },
                )
                is AttentionEntry.Request -> RequestCard(
                    item = entry.item,
                    botName = botDisplayName(entry.item.botId.ifBlank { null }, botNames),
                    now = now,
                    chinese = chinese,
                    onOpen = conversationOfLink(entry.item.link)?.let { id -> { onOpenConversation(id) } },
                )
                is AttentionEntry.Session -> SessionAskCard(
                    item = entry.item,
                    now = now,
                    zone = zone,
                    chinese = chinese,
                    busy = busy,
                    onAcknowledge = { onAcknowledge(entry.item) },
                )
            }
        }
    }
    ExpandToggle(queue.size, expanded, onToggle)
}

/** Says when a plugin's sessions may be out of date, so a missing session is not read as "nothing is going on". */
@Composable
private fun SessionNoticeLines(notices: SessionNotices) {
    val colors = SpatialTheme.colors
    notices.interrupted.forEach { source ->
        Text(
            text = localizedText("$source sync interrupted", "$source 同步中断"),
            style = MaterialTheme.typography.bodySmall,
            color = colors.warning,
            modifier = Modifier.padding(horizontal = SpatialSpacing.xs),
        )
    }
}

@Composable
private fun PageEmpty(text: String) {
    Text(
        text = text,
        style = MaterialTheme.typography.bodyMedium,
        color = SpatialTheme.colors.textSecondary,
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = SpatialSpacing.xs, vertical = SpatialSpacing.md),
    )
}

/** [collapsible] is false when nothing is hidden, e.g. two short lists that together pass the row limit. */
@Composable
private fun ExpandToggle(total: Int, expanded: Boolean, onToggle: () -> Unit, collapsible: Boolean = total > OVERVIEW_ROW_LIMIT) {
    if (!collapsible) return
    SpatialSecondaryButton(
        label = if (expanded) localizedText("Show fewer", "收起") else localizedText("Show all $total", "展开全部 $total 项"),
        onClick = onToggle,
    )
}

/** What a tap on a bot-work row opens: its goal, else the conversation it runs in, else nothing. */
private fun rowAction(row: ActivityRow, onOpenOutcome: (String) -> Unit, onOpenConversation: (String) -> Unit): (() -> Unit)? =
    row.outcomeId?.let { id -> { onOpenOutcome(id) } } ?: row.conversationId?.let { id -> { onOpenConversation(id) } }

@Composable
private fun InProgressPage(
    rows: List<ActivityRow>,
    groups: List<SessionGroup>,
    botNames: Map<String, String>,
    expanded: Boolean,
    onToggle: () -> Unit,
    now: Instant,
    zone: ZoneId,
    chinese: Boolean,
    includeHistory: Boolean,
    loadSessions: suspend (FoldTarget) -> Result<List<PluginSession>>,
    onOpenOutcome: (String) -> Unit,
    onOpenConversation: (String) -> Unit,
) {
    if (rows.isEmpty() && groups.isEmpty()) {
        PageEmpty(localizedText("Nothing is in progress.", "目前没有进行中的任务。"))
        return
    }
    val limit = if (expanded) Int.MAX_VALUE else OVERVIEW_ROW_LIMIT
    val sessionCount = groups.sumOf { it.sessions.size }
    activityLanes(rows, limit = limit).forEach { lane ->
        LaneHeader(name = botDisplayName(lane.botId, botNames), blocked = lane.blocked)
        lane.rows.forEach { row ->
            ActivityCard(
                row = row,
                now = now,
                chinese = chinese,
                onClick = rowAction(row, onOpenOutcome, onOpenConversation),
                extra = row.fold?.let { fold -> { FoldedSessionsLine(fold, includeHistory, now, zone, chinese, loadSessions) } },
            )
        }
    }
    SessionGroups(limitSessionGroups(groups, limit), now, zone, chinese)
    ExpandToggle(
        total = rows.size + sessionCount,
        expanded = expanded,
        onToggle = onToggle,
        collapsible = rows.size > OVERVIEW_ROW_LIMIT || sessionCount > OVERVIEW_ROW_LIMIT,
    )
}

@Composable
private fun UpcomingPage(
    items: List<TodoUpcomingItem>,
    expanded: Boolean,
    onToggle: () -> Unit,
    now: Instant,
    zone: ZoneId,
    chinese: Boolean,
    onOpenOutcome: (String) -> Unit,
) {
    if (items.isEmpty()) {
        PageEmpty(localizedText("Nothing is coming up.", "近期没有安排。"))
        return
    }
    (if (expanded) items else items.take(OVERVIEW_ROW_LIMIT)).forEach { item ->
        UpcomingCard(item, now, zone, chinese) { onOpenOutcome(item.outcome.id) }
    }
    ExpandToggle(items.size, expanded, onToggle)
}

@Composable
private fun CompletedPage(
    rows: List<ActivityRow>,
    groups: List<SessionGroup>,
    botNames: Map<String, String>,
    expanded: Boolean,
    onToggle: () -> Unit,
    includeHistory: Boolean,
    onToggleHistory: () -> Unit,
    busy: Boolean,
    now: Instant,
    zone: ZoneId,
    chinese: Boolean,
    loadSessions: suspend (FoldTarget) -> Result<List<PluginSession>>,
    onOpenOutcome: (String) -> Unit,
    onOpenConversation: (String) -> Unit,
) {
    if (rows.isEmpty() && groups.isEmpty()) {
        PageEmpty(
            if (includeHistory) localizedText("No completed history yet.", "还没有已完成的历史记录。")
            else localizedText("Nothing was completed recently.", "最近没有完成的事项。"),
        )
    }
    val limit = if (expanded) Int.MAX_VALUE else OVERVIEW_ROW_LIMIT
    val sessionCount = groups.sumOf { it.sessions.size }
    rows.take(limit).forEach { row ->
        ActivityCard(
            row = row,
            now = now,
            chinese = chinese,
            botName = botDisplayName(row.botId, botNames),
            onClick = rowAction(row, onOpenOutcome, onOpenConversation),
            extra = row.fold?.let { fold -> { FoldedSessionsLine(fold, includeHistory, now, zone, chinese, loadSessions) } },
        )
    }
    SessionGroups(limitSessionGroups(groups, limit), now, zone, chinese)
    ExpandToggle(
        total = rows.size + sessionCount,
        expanded = expanded,
        onToggle = onToggle,
        collapsible = rows.size > OVERVIEW_ROW_LIMIT || sessionCount > OVERVIEW_ROW_LIMIT,
    )
    SpatialSecondaryButton(
        label = if (includeHistory) localizedText("Recent only", "仅看近期") else localizedText("Include history", "包含历史"),
        onClick = onToggleHistory,
        enabled = !busy,
    )
}

@Composable
private fun botDisplayName(botId: String?, names: Map<String, String>): String =
    botId?.let { names[it] ?: it.take(8) } ?: localizedText("Unassigned", "未分配")

/** A card; without [onClick] it is plain text, e.g. a request or routine that has no goal page to open. */
@Composable
private fun OverviewCard(onClick: (() -> Unit)?, content: @Composable () -> Unit) {
    SpatialGlassSurface(
        tier = GlassTier.Card,
        shape = RoundedCornerShape(SpatialRadii.lg),
        modifier = Modifier
            .fillMaxWidth()
            .then(if (onClick != null) Modifier.clickable(onClick = onClick) else Modifier),
    ) {
        Column(
            modifier = Modifier.padding(SpatialSpacing.md),
            verticalArrangement = Arrangement.spacedBy(SpatialSpacing.xs),
        ) { content() }
    }
}

/** A short colored label such as "Overdue" or "Sub-task". Color carries the tone, the words carry the meaning. */
@Composable
private fun OverviewTag(text: String, tint: Color) {
    Surface(
        shape = RoundedCornerShape(SpatialRadii.pill),
        color = tint.copy(alpha = 0.14f),
        border = BorderStroke(0.75.dp, tint.copy(alpha = 0.30f)),
    ) {
        Text(
            text = text,
            style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold),
            color = tint,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.padding(horizontal = 9.dp, vertical = 3.dp),
        )
    }
}

/**
 * A card's one-tap action. The design system's secondary button spans the full width at 50dp, which would squeeze
 * the time beside it; this keeps to its label and still meets the 44dp touch target.
 */
@Composable
private fun OverviewActionButton(label: String, enabled: Boolean, onClick: () -> Unit) {
    val colors = SpatialTheme.colors
    Surface(
        onClick = onClick,
        enabled = enabled,
        shape = RoundedCornerShape(SpatialRadii.pill),
        color = colors.glassSubtle,
        contentColor = colors.textPrimary,
        border = BorderStroke(1.dp, colors.glassBorderStart.copy(alpha = 0.65f)),
        modifier = Modifier.alpha(if (enabled) 1f else 0.5f),
    ) {
        Box(
            modifier = Modifier
                .heightIn(min = 44.dp)
                .padding(horizontal = 22.dp),
            contentAlignment = Alignment.Center,
        ) {
            Text(label, style = MaterialTheme.typography.labelLarge.copy(fontWeight = FontWeight.SemiBold), maxLines = 1)
        }
    }
}

@Composable
private fun CardTitle(text: String) {
    Text(
        text = text,
        style = MaterialTheme.typography.titleSmall.copy(fontWeight = FontWeight.SemiBold),
        color = SpatialTheme.colors.textPrimary,
        maxLines = 2,
        overflow = TextOverflow.Ellipsis,
    )
}

@Composable
private fun CardDetail(text: String, tint: Color = SpatialTheme.colors.textSecondary) {
    if (text.isBlank()) return
    Text(
        text = text,
        style = MaterialTheme.typography.bodySmall,
        color = tint,
        maxLines = 2,
        overflow = TextOverflow.Ellipsis,
    )
}

@Composable
private fun stepVerb(category: String): String = when (category) {
    "decision_pending" -> localizedText("Decide", "去决策")
    "acceptance_pending" -> localizedText("Review", "去验收")
    "human_action_pending" -> localizedText("Take action", "去处理")
    else -> localizedText("View", "查看")
}

@Composable
private fun CardFooter(waiting: OverviewWaiting?, chinese: Boolean, verb: String?) {
    val colors = SpatialTheme.colors
    Row(modifier = Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
        if (waiting != null) {
            Text(
                text = waiting.label(chinese),
                style = MaterialTheme.typography.labelSmall,
                color = if (waiting.stale) colors.warning else colors.textTertiary,
            )
        }
        Spacer(Modifier.weight(1f))
        if (verb != null) {
            Text(text = verb, style = MaterialTheme.typography.labelLarge, color = colors.textPrimary)
            Icon(
                imageVector = Icons.AutoMirrored.Filled.KeyboardArrowRight,
                contentDescription = null,
                tint = colors.textSecondary,
                modifier = Modifier.size(16.dp),
            )
        }
    }
}

@Composable
private fun StepCard(item: OutcomeInboxItem, now: Instant, chinese: Boolean, onClick: () -> Unit) {
    OverviewCard(onClick) {
        CardTitle(item.title)
        FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            OverviewTag(outcomeCategoryLabel(item.category), SpatialTheme.colors.warning)
        }
        CardDetail(inboxFactText(item.next.ifBlank { item.completed }, chinese))
        // A fixed sentence only restates the tag above; a decision's own problem text is worth the warning color.
        if (!isTemplateInboxFact(item.problem)) CardDetail(item.problem, SpatialTheme.colors.warning)
        CardFooter(overviewWaiting(item.availableAt, now), chinese, stepVerb(item.category))
    }
}

/** A goal that waits on the owner although the server has no Inbox step for it. */
@Composable
private fun GoalWaitingCard(goal: OutcomeSummary, category: String, now: Instant, chinese: Boolean, onClick: () -> Unit) {
    OverviewCard(onClick) {
        CardTitle(goal.title)
        FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            OverviewTag(outcomeCategoryLabel(category), SpatialTheme.colors.warning)
        }
        CardFooter(overviewWaiting(goal.updatedAt, now), chinese, stepVerb(category))
    }
}

@Composable
private fun TodoTags(todo: MobileTodo, attention: String?, attentionTint: Color) {
    val colors = SpatialTheme.colors
    FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        attention?.let { OverviewTag(it, attentionTint) }
        when (todo.urgency) {
            "high" -> OverviewTag(localizedText("High urgency", "高紧急度"), colors.danger)
            "low" -> OverviewTag(localizedText("Low urgency", "低紧急度"), colors.textTertiary)
        }
        if (todo.parentOutcome != null) OverviewTag(localizedText("Sub-task", "子任务"), colors.success)
        todo.tags.take(3).forEach { OverviewTag("#$it", colors.textSecondary) }
    }
    todo.parentOutcome?.let {
        CardDetail(localizedText("Parent task: ${it.title}", "所属父任务：${it.title}"))
    }
}

@Composable
private fun TodoCard(
    entry: TodoAttentionItem,
    now: Instant,
    zone: ZoneId,
    chinese: Boolean,
    busy: Boolean,
    onOpen: () -> Unit,
    onAct: (MobileTodoAction) -> Unit,
) {
    val colors = SpatialTheme.colors
    val todo = entry.outcome
    val (label, tint) = when (entry.attention) {
        "overdue" -> localizedText("Overdue", "已逾期") to colors.danger
        "today" -> localizedText("Due today", "今天到期") to colors.warning
        "follow_up" -> localizedText("Needs follow-up", "需跟进") to colors.accent
        else -> localizedText("To-do suggestion", "待办建议") to colors.textSecondary
    }
    val time = overviewTimeLabel(
        if (entry.attention == "follow_up") todo.followUpAt else todo.dueAt ?: todo.scheduledAt,
        now, zone, chinese,
    )
    val primary = if (todo.status == "suggested") MobileTodoAction.ACCEPT else MobileTodoAction.COMPLETE
    OverviewCard(onOpen) {
        CardTitle(todo.title)
        TodoTags(todo, label, tint)
        CardDetail(todo.summary.orEmpty())
        Row(modifier = Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            if (time != null) {
                Text(
                    text = time,
                    style = MaterialTheme.typography.labelMedium,
                    color = if (entry.attention == "overdue") colors.danger else colors.textSecondary,
                )
            }
            Spacer(Modifier.weight(1f))
            if (primary in todo.actions) {
                OverviewActionButton(
                    label = if (primary == MobileTodoAction.ACCEPT) localizedText("Accept", "接受") else localizedText("Done", "完成"),
                    enabled = !busy,
                    onClick = { onAct(primary) },
                )
            }
        }
    }
}

@Composable
private fun UpcomingCard(item: TodoUpcomingItem, now: Instant, zone: ZoneId, chinese: Boolean, onClick: () -> Unit) {
    val colors = SpatialTheme.colors
    val todo = item.outcome
    val (label, tint) = when (item.reason) {
        "prepare_now" -> localizedText("Prepare now", "需提前准备") to colors.warning
        "due_soon" -> localizedText("Due soon", "即将到期") to colors.danger
        "follow_up_soon" -> localizedText("Follow up soon", "即将跟进") to colors.accent
        // A bot's one-off scheduled task: it starts by itself at the target time.
        "auto_run" -> (if (todo.status == "preparing") localizedText("Runs automatically · Preparing", "自动执行 · 准备中")
            else localizedText("Runs automatically", "自动执行")) to colors.accent
        else -> localizedText("Starting soon", "即将开始") to colors.textSecondary
    }
    val target = overviewTimeLabel(item.targetAt, now, zone, chinese)
    // A reminder to prepare points at the deadline too, so the owner sees both times.
    val due = todo.dueAt.takeIf { it != item.targetAt }?.let { overviewTimeLabel(it, now, zone, chinese) }
    OverviewCard(onClick) {
        Row(verticalAlignment = Alignment.Top) {
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(SpatialSpacing.xs)) {
                CardTitle(todo.title)
                TodoTags(todo, label, tint)
            }
            Icon(
                imageVector = Icons.AutoMirrored.Filled.KeyboardArrowRight,
                contentDescription = null,
                tint = colors.textTertiary,
                modifier = Modifier.padding(start = 8.dp, top = 2.dp).size(18.dp),
            )
        }
        Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            target?.let { Text(it, style = MaterialTheme.typography.labelMedium, color = colors.textSecondary) }
            due?.let {
                Text(
                    text = localizedText("Due $it", "截止 $it"),
                    style = MaterialTheme.typography.labelMedium,
                    color = colors.textTertiary,
                )
            }
        }
    }
}

/** A group's title: a bot, or a plugin workspace. [note] says something about the whole group, e.g. a stale sync. */
@Composable
private fun LaneHeader(name: String, blocked: Int, icon: ImageVector = Icons.Outlined.SmartToy, note: String? = null) {
    val colors = SpatialTheme.colors
    Column(modifier = Modifier.padding(horizontal = SpatialSpacing.xs)) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Icon(icon, contentDescription = null, tint = colors.textSecondary, modifier = Modifier.size(16.dp))
            Text(
                text = name,
                style = MaterialTheme.typography.labelLarge.copy(fontWeight = FontWeight.SemiBold),
                color = colors.textPrimary,
                modifier = Modifier.weight(1f, fill = false),
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            if (blocked > 0) {
                Text(
                    text = localizedText("$blocked blocked", "$blocked 个受阻"),
                    style = MaterialTheme.typography.labelSmall,
                    color = colors.warning,
                )
            }
        }
        if (note != null) {
            Text(text = note, style = MaterialTheme.typography.labelSmall, color = colors.warning)
        }
    }
}

/**
 * One line of bot work. [botName] is set where the card is not already under that bot's header (the completed
 * page is a flat list), and without [onClick] the card is plain text. [extra] is drawn under the text, e.g. the
 * plugin sessions this work started.
 */
@Composable
private fun ActivityCard(
    row: ActivityRow,
    now: Instant,
    chinese: Boolean,
    botName: String? = null,
    onClick: (() -> Unit)?,
    extra: (@Composable () -> Unit)? = null,
) {
    val colors = SpatialTheme.colors
    OverviewCard(onClick) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(SpatialSpacing.xs)) {
            OutcomeStatusPill(row.state, label = activityStateLabel(row.state))
            botName?.let { OutcomeBadgePill(text = it, icon = Icons.Outlined.SmartToy) }
            Spacer(Modifier.weight(1f))
            overviewWaiting(row.lastActivityAt, now)?.let {
                Text(
                    text = relativeAge(it, chinese),
                    style = MaterialTheme.typography.labelSmall,
                    color = colors.textTertiary,
                )
            }
        }
        CardTitle(row.title)
        CardDetail(row.brief)
        extra?.invoke()
    }
}

/** A bot request that waits on the owner. Its reason was written by the bot, and the card says so. */
@Composable
private fun RequestCard(item: NeedsMeRequest, botName: String, now: Instant, chinese: Boolean, onOpen: (() -> Unit)?) {
    val colors = SpatialTheme.colors
    OverviewCard(onOpen) {
        CardTitle(item.title.ifBlank { localizedText("Request", "请求") })
        FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            // Nobody following the work up is worse than the work waiting for an answer, and reads that way.
            OverviewTag(activityStateLabel(item.state), if (item.zone == "exception") colors.danger else colors.warning)
            OutcomeBadgePill(text = botName, icon = Icons.Outlined.SmartToy)
        }
        item.reason?.takeIf { it.isNotBlank() }?.let { CardDetail(localizedText("Written by the bot: $it", "由 bot 填写：$it")) }
        CardFooter(
            waiting = overviewWaiting(item.since, now),
            chinese = chinese,
            verb = if (onOpen != null) localizedText("Open conversation", "打开对话") else null,
        )
    }
}

/**
 * A plugin session that asks something of the owner, or that finished and awaits a look. The card has no "open"
 * action: the session lives in the plugin. The owner confirms it as handled, which takes it off the list.
 */
@Composable
private fun SessionAskCard(
    item: PluginSessionAsk,
    now: Instant,
    zone: ZoneId,
    chinese: Boolean,
    busy: Boolean,
    onAcknowledge: () -> Unit,
) {
    val colors = SpatialTheme.colors
    val source = pluginSourceName(item.plugin)
    val (label, tint) = when {
        item.state == "interrupted" -> localizedText("Session was interrupted", "会话已被中断") to colors.warning
        item.state == "failed" -> localizedText("Session error", "会话出错") to colors.danger
        item.state == "completed" -> localizedText("Completed", "已完成") to colors.success
        item.attention == "permission" -> localizedText("Waiting for permission", "等待批准权限") to colors.warning
        item.attention == "question" -> localizedText("Waiting for an answer", "等待回答") to colors.warning
        else -> localizedText("Needs you", "需要你") to colors.warning
    }
    val since = overviewTimeLabel(item.since, now, zone, chinese)
    val title = item.digest?.title?.takeIf { it.isNotBlank() } ?: item.title
    val detail = item.reason?.takeIf { it.isNotBlank() } ?: item.digest?.brief?.takeIf { it.isNotBlank() }
    OverviewCard(onClick = null) {
        CardTitle(title.ifBlank { source })
        FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            if (item.zone == "review") OverviewTag(localizedText("To review", "待查看"), colors.accent)
            OverviewTag(label, tint)
            item.agentType?.takeIf { it.isNotBlank() }?.let { ResponsiveAgentTag(it, colors.accent) }
            OverviewTag("$source · ${sessionWorkspace(item.workspaceName, item.workspaceId)}", colors.textSecondary)
            OverviewTag(
                if (item.origin == "bot") localizedText("Started by a bot", "由 Bot 发起")
                else localizedText("Started outside OutcomeGo", "由外部发起"),
                colors.textTertiary,
            )
        }
        // An interruption's own text only repeats the label above.
        if (item.state != "interrupted") {
            detail?.let { CardDetail(localizedText("$it (From $source)", "$it（来自 $source）")) }
        }
        Row(modifier = Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            since?.let {
                Text(
                    text = localizedText("State since $it", "状态开始于 $it"),
                    style = MaterialTheme.typography.labelSmall,
                    color = colors.textTertiary,
                    modifier = Modifier.weight(1f),
                )
            } ?: Spacer(Modifier.weight(1f))
            OverviewActionButton(
                label = localizedText("Confirm as handled", "确认已处理"),
                enabled = !busy,
                onClick = onAcknowledge,
            )
        }
    }
}

private data class AgentIconSpec(val resId: Int, val circular: Boolean = false)

private fun agentIconSpec(agentType: String): AgentIconSpec? = when (agentType.trim().lowercase()) {
    "dsh", "deepseek harness", "deepseek-harness", "codingns4dsh" -> AgentIconSpec(R.drawable.agent_dsh)
    "claude-code", "claude code", "claude" -> AgentIconSpec(R.drawable.agent_claude_code)
    "codex", "openai" -> AgentIconSpec(R.drawable.agent_codex)
    "gemini", "gemini cli", "gemini-cli", "google gemini" -> AgentIconSpec(R.drawable.agent_gemini, circular = true)
    "antigravity", "agy" -> AgentIconSpec(R.drawable.agent_antigravity)
    "opencode" -> AgentIconSpec(R.drawable.agent_opencode)
    "pi", "pi agent", "pi-agent" -> AgentIconSpec(R.drawable.agent_pi)
    "grok", "grok build", "grok-build", "supergrok" -> AgentIconSpec(R.drawable.agent_grok, circular = true)
    "doubao", "doubao app", "豆包 app", "豆包" -> AgentIconSpec(R.drawable.agent_doubao)
    "mcode", "minimax code", "minimax-code", "minimax" -> AgentIconSpec(R.drawable.agent_minimax_code)
    "zcode" -> AgentIconSpec(R.drawable.agent_zcode)
    "qoder", "qoder cn", "qoder-cn" -> AgentIconSpec(R.drawable.agent_qoder)
    "codebuddy", "codebuddy-cn" -> AgentIconSpec(R.drawable.agent_codebuddy)
    "workbuddy", "workbuddy-ai" -> AgentIconSpec(R.drawable.agent_workbuddy)
    "command-code", "command code", "commandcode" -> AgentIconSpec(R.drawable.agent_command_code)
    "cursor-cli", "cursor cli", "cursor" -> AgentIconSpec(R.drawable.agent_cursor_cli)
    "kiro-cli", "kiro cli", "kiro" -> AgentIconSpec(R.drawable.agent_kiro_cli)
    "kimi", "kimi cli", "kimi-cli" -> AgentIconSpec(R.drawable.agent_kimi)
    else -> null
}

@Composable
private fun AgentTypePill(agentType: String, tint: Color, iconOnly: Boolean) {
    val label = agentType.trim()
    val spec = remember(label) { agentIconSpec(label) }
    Surface(
        shape = RoundedCornerShape(SpatialRadii.pill),
        color = tint.copy(alpha = 0.14f),
        border = BorderStroke(0.75.dp, tint.copy(alpha = 0.30f)),
        modifier = Modifier.semantics { contentDescription = label },
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
            modifier = Modifier.padding(horizontal = if (iconOnly) 6.dp else 8.dp, vertical = 3.dp),
        ) {
            if (spec != null) {
                Image(
                    painter = painterResource(spec.resId),
                    contentDescription = null,
                    contentScale = ContentScale.Fit,
                    modifier = Modifier
                        .size(13.dp)
                        .let { if (spec.circular) it.clip(CircleShape) else it },
                )
            } else {
                Icon(
                    imageVector = Icons.Outlined.SmartToy,
                    contentDescription = null,
                    tint = tint,
                    modifier = Modifier.size(12.dp),
                )
            }
            if (!iconOnly) {
                Text(
                    text = label,
                    style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold),
                    color = tint,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
    }
}

/** Shows the agent icon + label when space allows, falling back to icon-only when constrained. */
@Composable
private fun ResponsiveAgentTag(agentType: String, tint: Color) {
    SubcomposeLayout { constraints ->
        val full = subcompose("full") { AgentTypePill(agentType, tint, iconOnly = false) }
            .first()
            .measure(Constraints(maxWidth = Constraints.Infinity))
        val placeable = if (full.width <= constraints.maxWidth) {
            full
        } else {
            subcompose("compact") { AgentTypePill(agentType, tint, iconOnly = true) }
                .first()
                .measure(constraints.copy(minWidth = 0))
        }
        layout(placeable.width, placeable.height) {
            placeable.placeRelative(0, 0)
        }
    }
}

/** The text of one plugin session: its state, title, the plugin's own summary, where it ran and when it last synced. */
@Composable
private fun SessionBody(session: PluginSession, now: Instant, zone: ZoneId, chinese: Boolean, showWorkspace: Boolean) {
    val colors = SpatialTheme.colors
    val source = pluginSourceName(session.plugin)
    // The plugin says "working"; the rest of the page says "in progress".
    val state = if (session.display == "working") "in_progress" else session.display
    val title = session.digest?.title?.takeIf { it.isNotBlank() } ?: session.title
    val detail = session.digest?.brief?.takeIf { it.isNotBlank() } ?: session.summary.orEmpty()
    val age = overviewWaiting(session.lastActivityAt, now)?.let { relativeAge(it, chinese) }
    val agentType = session.agentType?.takeIf { it.isNotBlank() }
    SubcomposeLayout(modifier = Modifier.fillMaxWidth()) { constraints ->
        val gapPx = SpatialSpacing.xs.roundToPx()
        val statusPlaceable = subcompose("status") { OutcomeStatusPill(state, label = activityStateLabel(state)) }
            .first()
            .measure(constraints.copy(minWidth = 0))
        val agePlaceable = age?.let { label ->
            subcompose("age") {
                Text(text = label, style = MaterialTheme.typography.labelSmall, color = colors.textTertiary)
            }.first().measure(constraints.copy(minWidth = 0))
        }
        val agentPlaceable = agentType?.let { type ->
            val reserved = statusPlaceable.width + gapPx + (agePlaceable?.let { it.width + gapPx } ?: 0)
            val available = (constraints.maxWidth - reserved).coerceAtLeast(0)
            val full = subcompose("agentFull") { AgentTypePill(type, colors.textSecondary, iconOnly = false) }
                .first()
                .measure(Constraints(maxWidth = Constraints.Infinity))
            if (full.width <= available) {
                full
            } else {
                subcompose("agentIcon") { AgentTypePill(type, colors.textSecondary, iconOnly = true) }
                    .first()
                    .measure(constraints.copy(minWidth = 0))
            }
        }
        val height = listOfNotNull(statusPlaceable, agentPlaceable, agePlaceable).maxOfOrNull { it.height } ?: 0
        layout(constraints.maxWidth, height) {
            statusPlaceable.placeRelative(0, (height - statusPlaceable.height) / 2)
            agentPlaceable?.placeRelative(statusPlaceable.width + gapPx, (height - agentPlaceable.height) / 2)
            agePlaceable?.placeRelative(constraints.maxWidth - agePlaceable.width, (height - agePlaceable.height) / 2)
        }
    }
    CardTitle(title.ifBlank { source })
    if (session.display != "interrupted") CardDetail(detail)
    val place = if (showWorkspace) " · ${sessionWorkspace(session.workspaceName, session.workspaceId)}" else ""
    val synced = overviewTimeLabel(session.syncedAt, now, zone, chinese)
    Text(
        text = localizedText("From $source$place", "来自 $source$place") + " · " +
            (synced?.let { localizedText("Last synced: $it", "最后同步：$it") } ?: localizedText("Never synced", "尚未同步")),
        style = MaterialTheme.typography.labelSmall,
        color = colors.textTertiary,
    )
}

@Composable
private fun SessionCard(session: PluginSession, now: Instant, zone: ZoneId, chinese: Boolean, showWorkspace: Boolean) {
    OverviewCard(onClick = null) { SessionBody(session, now, zone, chinese, showWorkspace) }
}

/** Plugin sessions grouped by workspace, each group under its own header. */
@Composable
private fun SessionGroups(groups: List<SessionGroup>, now: Instant, zone: ZoneId, chinese: Boolean) {
    groups.forEach { group ->
        val synced = group.stale?.syncedAt?.let { overviewWaiting(it, now) }
        LaneHeader(
            name = "${pluginSourceName(group.plugin)} · ${group.workspace ?: group.account}",
            blocked = 0,
            icon = Icons.Outlined.Language,
            note = group.stale?.let {
                if (synced != null) localizedText(
                    "Status unknown, last synced ${synced.minutes} minutes ago",
                    "状态未知，最后同步于 ${synced.minutes} 分钟前",
                ) else localizedText("Status unknown, never synced", "状态未知，尚未同步")
            },
        )
        group.sessions.forEach { SessionCard(it, now, zone, chinese, showWorkspace = false) }
    }
}

/**
 * "Includes 3 DSH-WEB sessions: 1 working · 2 completed", under the request or goal that started them. The sessions
 * load when the owner opens the line, so a long list costs nothing until it is wanted.
 */
@Composable
private fun FoldedSessionsLine(
    fold: SessionFold,
    includeHistory: Boolean,
    now: Instant,
    zone: ZoneId,
    chinese: Boolean,
    load: suspend (FoldTarget) -> Result<List<PluginSession>>,
) {
    val colors = SpatialTheme.colors
    var expanded by rememberSaveable(fold.target.toString()) { mutableStateOf(false) }
    var sessions by remember(fold, includeHistory) { mutableStateOf<List<PluginSession>?>(null) }
    var failed by remember(fold, includeHistory) { mutableStateOf(false) }
    var attempt by remember(fold, includeHistory) { mutableIntStateOf(0) }
    val currentLoad by rememberUpdatedState(load)
    // The line's counts change when a session starts or ends, which reloads what is open.
    LaunchedEffect(expanded, fold, includeHistory, attempt) {
        if (!expanded) return@LaunchedEffect
        failed = false
        currentLoad(fold.target).fold(
            onSuccess = { list -> sessions = list.filter { !it.needsOwner } },
            onFailure = {
                sessions = null
                failed = true
            },
        )
    }
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 44.dp)
            .clickable(role = Role.Button) { expanded = !expanded },
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Icon(
            imageVector = if (expanded) Icons.Filled.KeyboardArrowDown else Icons.AutoMirrored.Filled.KeyboardArrowRight,
            contentDescription = null,
            tint = colors.textSecondary,
            modifier = Modifier.size(16.dp),
        )
        Text(
            text = foldedSummaryText(fold.summary, chinese),
            style = MaterialTheme.typography.labelMedium,
            color = colors.textSecondary,
        )
    }
    if (!expanded) return
    val list = sessions
    when {
        failed -> Row(verticalAlignment = Alignment.CenterVertically) {
            Text(
                text = localizedText("Could not load activity. Try again.", "无法加载活动，请重试。"),
                style = MaterialTheme.typography.bodySmall,
                color = colors.warning,
                modifier = Modifier.weight(1f, fill = false),
            )
            TextButton(onClick = { attempt += 1 }) { Text(localizedText("Retry", "重试")) }
        }
        list == null -> Text(
            text = localizedText("Loading…", "正在加载…"),
            style = MaterialTheme.typography.bodySmall,
            color = colors.textSecondary,
        )
        list.isEmpty() -> Text(
            text = localizedText("No sessions to show.", "没有可显示的会话。"),
            style = MaterialTheme.typography.bodySmall,
            color = colors.textSecondary,
        )
        else -> list.forEach { session ->
            Box(Modifier.fillMaxWidth().height(0.5.dp).background(colors.hairline))
            SessionBody(session, now, zone, chinese, showWorkspace = true)
        }
    }
}

/** Every state the server can report; one a newer server adds still shows, as the server named it. */
@Composable
private fun activityStateLabel(state: String): String = when (state) {
    "in_progress", "running" -> localizedText("Running", "执行中")
    "verifying" -> localizedText("Verifying", "验证中")
    "waiting" -> localizedText("Waiting", "等待中")
    "check_not_fired" -> localizedText("Check missed", "检查未触发")
    "needs_owner", "waiting_owner" -> localizedText("Needs you", "需要你")
    "blocked" -> localizedText("Blocked", "已阻止")
    "no_follow_up" -> localizedText("No follow-up", "无人跟进")
    "completed" -> localizedText("Completed", "已完成")
    "accepted" -> localizedText("Accepted", "已验收")
    "queued" -> localizedText("Queued", "排队中")
    "cancelled" -> localizedText("Cancelled", "已取消")
    "planning" -> localizedText("Planning", "规划中")
    "approved" -> localizedText("Starting", "启动中")
    "failed" -> localizedText("Failed", "失败")
    "skipped" -> localizedText("Skipped", "已跳过")
    "paused" -> localizedText("Paused", "已暂停")
    "idle" -> localizedText("Idle", "空闲")
    "scheduled" -> localizedText("Scheduled", "已排期")
    "preparing" -> localizedText("Preparing", "准备中")
    "deferred" -> localizedText("Deferred", "已推迟")
    "interrupted" -> localizedText("Interrupted", "已中断")
    "ended" -> localizedText("Ended", "已结束")
    "unknown" -> localizedText("Status unknown", "状态未知")
    else -> state
}

/** "7d ago" for the time since something last changed; the waiting label would wrongly say the owner is waiting. */
private fun relativeAge(age: OverviewWaiting, chinese: Boolean): String {
    val minutes = age.minutes
    return when {
        minutes < 1 -> if (chinese) "刚刚" else "just now"
        minutes < 60 -> if (chinese) "${minutes}分钟前" else "${minutes}m ago"
        minutes < 24 * 60 -> if (chinese) "${minutes / 60}小时前" else "${minutes / 60}h ago"
        else -> if (chinese) "${minutes / (24 * 60)}天前" else "${minutes / (24 * 60)}d ago"
    }
}
