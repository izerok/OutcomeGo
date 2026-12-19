@file:OptIn(ExperimentalLayoutApi::class, ExperimentalMaterial3Api::class)

package com.outcomego.features

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowLeft
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.outlined.CalendarMonth
import androidx.compose.material.icons.outlined.CheckBox
import androidx.compose.material.icons.outlined.Description
import androidx.compose.material.icons.outlined.ErrorOutline
import androidx.compose.material.icons.outlined.Group
import androidx.compose.material.icons.outlined.NotificationsActive
import androidx.compose.material.icons.outlined.PanTool
import androidx.compose.material.icons.outlined.Repeat
import androidx.compose.material.icons.outlined.Schedule
import androidx.compose.material.icons.outlined.SmartToy
import androidx.compose.material.icons.outlined.TrackChanges
import androidx.compose.material.icons.outlined.Tune
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.outcomego.android.ui.designsystem.GlassTier
import com.outcomego.android.ui.designsystem.SpatialGlassSurface
import com.outcomego.android.ui.designsystem.SpatialRadii
import com.outcomego.android.ui.designsystem.SpatialSecondaryButton
import com.outcomego.android.ui.designsystem.SpatialSpacing
import com.outcomego.android.ui.designsystem.SpatialTheme
import com.outcomego.mobile.core.OutcomeGoRequestException
import com.outcomego.mobile.core.OutcomeLinkTarget
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

@Composable
internal fun OutcomeCalendarTab(
    gateway: FeatureGateway,
    bots: List<OutcomeBotOption>,
    refreshVersion: Int,
    viewMode: CalendarViewMode,
    onViewModeChange: (CalendarViewMode) -> Unit,
    selectedDateIso: String,
    onSelectedDateChange: (String) -> Unit,
    onOpenOverview: () -> Unit,
    onOpenOutcome: (String) -> Unit,
    onOpenHumanAction: (String) -> Unit,
    onOpenChannel: ((String, String?) -> Unit)? = null,
    onOpenRoutine: (() -> Unit)? = null,
    onAuthenticationRequired: (OutcomeLinkTarget) -> Unit,
) {
    val colors = SpatialTheme.colors
    val scope = rememberCoroutineScope()
    val haptic = LocalAppHaptics.current
    val zone = remember { ZoneId.systemDefault() }

    var now by remember { mutableStateOf(Instant.now()) }
    LaunchedEffect(Unit) {
        while (true) {
            delay(60_000L)
            now = Instant.now()
        }
    }
    val today = remember(now, zone) { now.atZone(zone).toLocalDate() }
    val selectedDate = remember(selectedDateIso, today) {
        runCatching { LocalDate.parse(selectedDateIso) }.getOrElse { today }
    }

    var selectedKinds by remember { mutableStateOf(DEFAULT_CALENDAR_KINDS) }
    var selectedBotId by rememberSaveable { mutableStateOf<String?>(null) }
    var onlyMine by rememberSaveable { mutableStateOf(false) }
    var filterDialogOpen by remember { mutableStateOf(false) }

    var items by remember(gateway) { mutableStateOf<List<ScheduleTimeItem>>(emptyList()) }
    var truncated by remember(gateway) { mutableStateOf(false) }
    var loading by remember(gateway) { mutableStateOf(false) }
    var pullRefreshing by remember(gateway) { mutableStateOf(false) }
    var unavailable by remember(gateway) { mutableStateOf(false) }
    var loadError by remember(gateway) { mutableStateOf(false) }

    val days = remember(selectedDate, viewMode) { calendarDays(selectedDate, viewMode) }
    val rangeKey = remember(days) { "${days.first()}_${days.last()}" }
    val grouped = remember(items, zone) { groupScheduleItemsByDay(items, zone) }
    val botNames = remember(bots) { bots.associate { it.id to it.name } }

    suspend fun load() {
        loading = true
        loadError = false
        unavailable = false
        val (from, to) = calendarQueryRange(selectedDate, viewMode, zone)
        loadScheduleCompat(
            gateway = gateway,
            from = from,
            to = to,
            kinds = selectedKinds,
            botId = selectedBotId,
            mine = onlyMine,
        ).fold(
            onSuccess = { response ->
                if (response == null) {
                    unavailable = true
                    items = emptyList()
                    truncated = false
                } else {
                    items = response.items
                    truncated = response.truncated
                }
            },
            onFailure = { err ->
                if ((err as? OutcomeGoRequestException)?.error?.status == 401) {
                    items = emptyList()
                    onAuthenticationRequired(OutcomeLinkTarget())
                } else {
                    loadError = true
                }
            },
        )
        loading = false
    }

    LaunchedEffect(gateway, rangeKey, selectedKinds, selectedBotId, onlyMine, refreshVersion) {
        load()
    }

    fun openItem(item: ScheduleTimeItem) {
        when {
            item.kind == "todo" || (item.kind == "follow_up" && item.link.type == "outcome") -> onOpenOverview()
            item.kind == "human_task" && item.link.type == "work_item" && item.link.id.isNotBlank() ->
                onOpenHumanAction(item.link.id)
            !item.outcomeId.isNullOrBlank() -> onOpenOutcome(item.outcomeId)
            item.link.type == "outcome" && item.link.id.isNotBlank() -> onOpenOutcome(item.link.id)
            item.link.type == "channel" && item.link.id.isNotBlank() -> onOpenChannel?.invoke(item.link.id, null)
            item.link.type == "routine" -> onOpenRoutine?.invoke()
        }
    }

    val activeFilterCount =
        (if (selectedKinds.toSet() != DEFAULT_CALENDAR_KINDS.toSet()) 1 else 0) +
            (if (!selectedBotId.isNullOrBlank()) 1 else 0) +
            (if (onlyMine) 1 else 0)

    val isViewingToday = when (viewMode) {
        CalendarViewMode.Month -> selectedDate.year == today.year && selectedDate.month == today.month
        CalendarViewMode.Week, CalendarViewMode.Day -> today in days
    }
    val overdueCount = remember(items) { items.count { it.overdue && !it.isDone } }

    Column(modifier = Modifier.fillMaxSize()) {
        // Header: period navigation + Today + filter button
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = SpatialSpacing.md, vertical = 4.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                IconButton(
                    onClick = {
                        haptic.play(HapticEffect.Selection)
                        onSelectedDateChange(moveCalendarPeriod(selectedDate, viewMode, -1).toString())
                    },
                    modifier = Modifier.size(34.dp),
                ) {
                    Icon(
                        imageVector = Icons.AutoMirrored.Filled.KeyboardArrowLeft,
                        contentDescription = localizedText("Previous", "上一周期"),
                        tint = colors.textPrimary,
                    )
                }

                Text(
                    text = calendarPeriodHeading(selectedDate, days, viewMode),
                    style = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.SemiBold),
                    color = colors.textPrimary,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                    textAlign = TextAlign.Center,
                )

                IconButton(
                    onClick = {
                        haptic.play(HapticEffect.Selection)
                        onSelectedDateChange(moveCalendarPeriod(selectedDate, viewMode, 1).toString())
                    },
                    modifier = Modifier.size(34.dp),
                ) {
                    Icon(
                        imageVector = Icons.AutoMirrored.Filled.KeyboardArrowRight,
                        contentDescription = localizedText("Next", "下一周期"),
                        tint = colors.textPrimary,
                    )
                }

                if (!isViewingToday || selectedDate != today) {
                    Surface(
                        shape = RoundedCornerShape(SpatialRadii.pill),
                        color = colors.accent.copy(alpha = 0.14f),
                        border = BorderStroke(0.75.dp, colors.accent.copy(alpha = 0.35f)),
                        modifier = Modifier.clickable {
                            haptic.play(HapticEffect.Selection)
                            now = Instant.now()
                            onSelectedDateChange(now.atZone(zone).toLocalDate().toString())
                        },
                    ) {
                        Text(
                            text = localizedText("Today", "今天"),
                            style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.SemiBold),
                            color = colors.accent,
                            modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp),
                        )
                    }
                }

                Surface(
                    shape = RoundedCornerShape(SpatialRadii.pill),
                    color = if (activeFilterCount > 0) colors.accent.copy(alpha = 0.14f) else colors.glassSubtle,
                    border = BorderStroke(
                        0.75.dp,
                        if (activeFilterCount > 0) colors.accent.copy(alpha = 0.40f) else colors.hairline,
                    ),
                    modifier = Modifier.clickable { filterDialogOpen = true },
                ) {
                    Row(
                        modifier = Modifier.padding(horizontal = 9.dp, vertical = 6.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        Icon(
                            imageVector = Icons.Outlined.Tune,
                            contentDescription = localizedText("Filters", "筛选"),
                            tint = if (activeFilterCount > 0) colors.accent else colors.textSecondary,
                            modifier = Modifier.size(15.dp),
                        )
                        if (activeFilterCount > 0) {
                            Text(
                                text = activeFilterCount.toString(),
                                style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold),
                                color = colors.accent,
                            )
                        }
                    }
                }
            }

            // View switcher + status summary row
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Row(
                    modifier = Modifier
                        .clip(RoundedCornerShape(SpatialRadii.pill))
                        .background(colors.glassSubtle)
                        .border(0.75.dp, colors.hairline, RoundedCornerShape(SpatialRadii.pill))
                        .padding(2.dp),
                    horizontalArrangement = Arrangement.spacedBy(2.dp),
                ) {
                    CalendarViewMode.entries.forEach { mode ->
                        val active = viewMode == mode
                        Box(
                            modifier = Modifier
                                .clip(RoundedCornerShape(SpatialRadii.pill))
                                .background(if (active) colors.glassCard else Color.Transparent)
                                .clickable {
                                    if (!active) {
                                        haptic.play(HapticEffect.Selection)
                                        onViewModeChange(mode)
                                    }
                                }
                                .padding(horizontal = 12.dp, vertical = 5.dp),
                        ) {
                            Text(
                                text = calendarViewLabel(mode),
                                style = MaterialTheme.typography.labelMedium.copy(
                                    fontWeight = if (active) FontWeight.SemiBold else FontWeight.Medium,
                                ),
                                color = if (active) colors.textPrimary else colors.textSecondary,
                            )
                        }
                    }
                }

                Spacer(Modifier.weight(1f))

                if (loading && !pullRefreshing) {
                    CircularProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp)
                } else if (overdueCount > 0) {
                    OutcomeBadgePill(
                        text = localizedText("$overdueCount overdue", "$overdueCount 项逾期"),
                        icon = Icons.Outlined.ErrorOutline,
                        tint = colors.danger,
                    )
                }
            }
        }

        PullToRefreshBox(
            isRefreshing = pullRefreshing,
            onRefresh = {
                if (!pullRefreshing) {
                    scope.launch {
                        pullRefreshing = true
                        load()
                        pullRefreshing = false
                    }
                }
            },
            modifier = Modifier.weight(1f).fillMaxWidth(),
        ) {
            Column(modifier = Modifier.fillMaxSize()) {
                if (unavailable) {
                    Column(
                        modifier = Modifier
                            .fillMaxSize()
                            .verticalScroll(rememberScrollState())
                            .padding(SpatialSpacing.md),
                    ) {
                        CalendarMessageCard(
                            message = localizedText(
                                "Calendar is not enabled on this server.",
                                "当前服务器未启用日历功能。",
                            ),
                        )
                    }
                } else if (loadError && items.isEmpty() && !loading) {
                    Column(
                        modifier = Modifier
                            .fillMaxSize()
                            .verticalScroll(rememberScrollState())
                            .padding(SpatialSpacing.md),
                    ) {
                        CalendarMessageCard(
                            message = localizedText("Calendar could not be loaded.", "日历加载失败。"),
                            actionLabel = localizedText("Retry", "重试"),
                            onAction = { scope.launch { load() } },
                        )
                    }
                } else {
                    if (truncated) {
                        Text(
                            text = localizedText(
                                "Too many items. Narrow the date range or filters.",
                                "条目过多，请缩小日期范围或筛选条件。",
                            ),
                            style = MaterialTheme.typography.labelSmall,
                            color = colors.warning,
                            modifier = Modifier.padding(horizontal = SpatialSpacing.md, vertical = 2.dp),
                        )
                    }

                    if (loadError) {
                        TextButton(
                            onClick = { scope.launch { load() } },
                            modifier = Modifier.padding(horizontal = SpatialSpacing.sm),
                        ) {
                            Text(localizedText("Calendar could not be loaded. Retry", "日历加载失败，点击重试"), color = colors.danger)
                        }
                    }

                    when (viewMode) {
                        CalendarViewMode.Month -> {
                            MonthCalendarView(
                                days = days,
                                selectedDate = selectedDate,
                                today = today,
                                now = now,
                                zone = zone,
                                grouped = grouped,
                                botNames = botNames,
                                onSelectDate = { date ->
                                    haptic.play(HapticEffect.Selection)
                                    onSelectedDateChange(date.toString())
                                },
                                onOpenFullDay = { date ->
                                    onSelectedDateChange(date.toString())
                                    onViewModeChange(CalendarViewMode.Day)
                                },
                                onOpenItem = ::openItem,
                                modifier = Modifier.weight(1f).fillMaxWidth(),
                            )
                        }
                        CalendarViewMode.Week -> {
                            WeekCalendarView(
                                days = days,
                                selectedDate = selectedDate,
                                today = today,
                                zone = zone,
                                grouped = grouped,
                                botNames = botNames,
                                onSelectDate = { date ->
                                    haptic.play(HapticEffect.Selection)
                                    onSelectedDateChange(date.toString())
                                },
                                onOpenFullDay = { date ->
                                    onSelectedDateChange(date.toString())
                                    onViewModeChange(CalendarViewMode.Day)
                                },
                                onOpenItem = ::openItem,
                                modifier = Modifier.weight(1f).fillMaxWidth(),
                            )
                        }
                        CalendarViewMode.Day -> {
                            DayCalendarView(
                                date = selectedDate,
                                today = today,
                                now = now,
                                zone = zone,
                                dayItems = grouped[selectedDate].orEmpty(),
                                botNames = botNames,
                                onOpenItem = ::openItem,
                                modifier = Modifier.weight(1f).fillMaxWidth(),
                            )
                        }
                    }
                }
            }
        }
    }

    if (filterDialogOpen) {
        CalendarFilterDialog(
            bots = bots,
            selectedKinds = selectedKinds,
            selectedBotId = selectedBotId,
            onlyMine = onlyMine,
            hasFilters = activeFilterCount > 0,
            onToggleKind = { kind ->
                selectedKinds = if (kind in selectedKinds) selectedKinds - kind else selectedKinds + kind
            },
            onSelectBot = { selectedBotId = it },
            onSetOnlyMine = { onlyMine = it },
            onReset = {
                selectedKinds = DEFAULT_CALENDAR_KINDS
                selectedBotId = null
                onlyMine = false
            },
            onDismiss = { filterDialogOpen = false },
        )
    }
}

@Composable
private fun MonthCalendarView(
    days: List<LocalDate>,
    selectedDate: LocalDate,
    today: LocalDate,
    now: Instant,
    zone: ZoneId,
    grouped: Map<LocalDate, List<ScheduleTimeItem>>,
    botNames: Map<String, String>,
    onSelectDate: (LocalDate) -> Unit,
    onOpenFullDay: (LocalDate) -> Unit,
    onOpenItem: (ScheduleTimeItem) -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = SpatialTheme.colors
    val selectedEntries = remember(grouped, selectedDate) {
        nestCalendarFollowUps(grouped[selectedDate].orEmpty())
    }
    val (allDayEntries, timedEntries) = remember(selectedEntries) {
        partitionCalendarDayEntries(selectedEntries)
    }
    val isSelectedToday = selectedDate == today
    val nowIndex = remember(timedEntries, isSelectedToday, now) {
        nowDividerIndex(timedEntries, isSelectedToday, now)
    }

    LazyColumn(
        modifier = modifier,
        contentPadding = PaddingValues(horizontal = SpatialSpacing.md, vertical = SpatialSpacing.xs),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        item("month-grid") {
            SpatialGlassSurface(
                modifier = Modifier.fillMaxWidth(),
                tier = GlassTier.Card,
                shape = RoundedCornerShape(SpatialRadii.lg),
            ) {
                Column(
                    modifier = Modifier.padding(horizontal = 8.dp, vertical = 10.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    WeekdayHeaderRow()
                    days.chunked(7).forEach { week ->
                        Row(modifier = Modifier.fillMaxWidth()) {
                            week.forEach { date ->
                                val dayItems = grouped[date].orEmpty()
                                val inMonth = date.year == selectedDate.year && date.month == selectedDate.month
                                MonthDayCell(
                                    date = date,
                                    inCurrentMonth = inMonth,
                                    isToday = date == today,
                                    isSelected = date == selectedDate,
                                    items = dayItems,
                                    onClick = { onSelectDate(date) },
                                    modifier = Modifier.weight(1f),
                                )
                            }
                        }
                    }
                }
            }
        }

        item("selected-day-header") {
            Row(
                modifier = Modifier.fillMaxWidth().padding(top = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text(
                    text = calendarDayFullHeading(selectedDate),
                    style = MaterialTheme.typography.titleSmall.copy(fontWeight = FontWeight.SemiBold),
                    color = colors.textPrimary,
                    modifier = Modifier.weight(1f),
                )
                if (isSelectedToday) {
                    OutcomeBadgePill(text = localizedText("Today", "今天"), tint = colors.accent)
                }
                Text(
                    text = localizedText("${selectedEntries.size} items", "${selectedEntries.size} 项"),
                    style = MaterialTheme.typography.labelSmall,
                    color = colors.textSecondary,
                )
                TextButton(
                    onClick = { onOpenFullDay(selectedDate) },
                    contentPadding = PaddingValues(horizontal = 8.dp, vertical = 0.dp),
                ) {
                    Text(localizedText("View full day", "查看当天"), style = MaterialTheme.typography.labelMedium)
                }
            }
        }

        if (selectedEntries.isEmpty()) {
            item("selected-day-empty") {
                CalendarMessageCard(
                    message = localizedText("Nothing scheduled for this period.", "这段时间没有安排。"),
                )
            }
        } else {
            if (allDayEntries.isNotEmpty()) {
                item("all-day-heading") {
                    SectionCaption(localizedText("All day & deadlines", "全天与截止"))
                }
                items(allDayEntries, key = { "allday:${it.item.id}" }) { entry ->
                    CalendarEntryBlock(
                        entry = entry,
                        zone = zone,
                        botNames = botNames,
                        showTimeRail = false,
                        onOpen = onOpenItem,
                    )
                }
            }
            if (timedEntries.isNotEmpty()) {
                item("timed-heading") {
                    SectionCaption(localizedText("Timed schedule", "定时安排"))
                }
                itemsIndexed(timedEntries, key = { _, e -> "timed:${e.item.id}" }) { index, entry ->
                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        if (index == nowIndex) {
                            CalendarNowDivider(now = now, zone = zone)
                        }
                        CalendarEntryBlock(
                            entry = entry,
                            zone = zone,
                            botNames = botNames,
                            showTimeRail = true,
                            onOpen = onOpenItem,
                        )
                        if (index == timedEntries.lastIndex && nowIndex == timedEntries.size) {
                            CalendarNowDivider(now = now, zone = zone)
                        }
                    }
                }
            }
        }
        item("month-bottom") { Spacer(Modifier.height(24.dp)) }
    }
}

@Composable
private fun WeekCalendarView(
    days: List<LocalDate>,
    selectedDate: LocalDate,
    today: LocalDate,
    zone: ZoneId,
    grouped: Map<LocalDate, List<ScheduleTimeItem>>,
    botNames: Map<String, String>,
    onSelectDate: (LocalDate) -> Unit,
    onOpenFullDay: (LocalDate) -> Unit,
    onOpenItem: (ScheduleTimeItem) -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = SpatialTheme.colors
    val listState = rememberLazyListState()
    val scope = rememberCoroutineScope()

    val visibleDays = remember(days, grouped, selectedDate) {
        val withItems = days.filter { grouped[it].orEmpty().isNotEmpty() || it == selectedDate }
        withItems.ifEmpty { listOf(selectedDate) }
    }

    Column(modifier = modifier) {
        SpatialGlassSurface(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = SpatialSpacing.md, vertical = 4.dp),
            tier = GlassTier.Card,
            shape = RoundedCornerShape(SpatialRadii.lg),
        ) {
            Column(
                modifier = Modifier.padding(horizontal = 8.dp, vertical = 8.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                WeekdayHeaderRow()
                Row(modifier = Modifier.fillMaxWidth()) {
                    days.forEach { date ->
                        MonthDayCell(
                            date = date,
                            inCurrentMonth = true,
                            isToday = date == today,
                            isSelected = date == selectedDate,
                            items = grouped[date].orEmpty(),
                            onClick = {
                                onSelectDate(date)
                                val targetIndex = visibleDays.indexOf(date)
                                if (targetIndex >= 0) {
                                    scope.launch { listState.animateScrollToItem(targetIndex) }
                                }
                            },
                            modifier = Modifier.weight(1f),
                        )
                    }
                }
            }
        }

        LazyColumn(
            state = listState,
            modifier = Modifier.weight(1f).fillMaxWidth(),
            contentPadding = PaddingValues(horizontal = SpatialSpacing.md, vertical = SpatialSpacing.xs),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            items(visibleDays, key = { it.toString() }) { date ->
                val dayEntries = remember(grouped, date) { nestCalendarFollowUps(grouped[date].orEmpty()) }
                val isSelected = date == selectedDate
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Text(
                            text = calendarDayFullHeading(date),
                            style = MaterialTheme.typography.titleSmall.copy(fontWeight = FontWeight.SemiBold),
                            color = if (isSelected) colors.accent else colors.textPrimary,
                            modifier = Modifier.weight(1f),
                        )
                        if (date == today) {
                            OutcomeBadgePill(text = localizedText("Today", "今天"), tint = colors.accent)
                        }
                        TextButton(
                            onClick = { onOpenFullDay(date) },
                            contentPadding = PaddingValues(horizontal = 8.dp, vertical = 0.dp),
                        ) {
                            Text(
                                localizedText("${dayEntries.size} items", "${dayEntries.size} 项"),
                                style = MaterialTheme.typography.labelMedium,
                            )
                        }
                    }
                    if (dayEntries.isEmpty()) {
                        CalendarMessageCard(
                            message = localizedText("Nothing scheduled for this period.", "这段时间没有安排。"),
                        )
                    } else {
                        dayEntries.forEach { entry ->
                            CalendarEntryBlock(
                                entry = entry,
                                zone = zone,
                                botNames = botNames,
                                showTimeRail = !entry.item.allDay,
                                onOpen = onOpenItem,
                            )
                        }
                    }
                }
            }
            item("week-bottom") { Spacer(Modifier.height(24.dp)) }
        }
    }
}

@Composable
private fun DayCalendarView(
    date: LocalDate,
    today: LocalDate,
    now: Instant,
    zone: ZoneId,
    dayItems: List<ScheduleTimeItem>,
    botNames: Map<String, String>,
    onOpenItem: (ScheduleTimeItem) -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = SpatialTheme.colors
    val entries = remember(dayItems) { nestCalendarFollowUps(dayItems) }
    val (allDayEntries, timedEntries) = remember(entries) { partitionCalendarDayEntries(entries) }
    val isToday = date == today
    val nowIndex = remember(timedEntries, isToday, now) { nowDividerIndex(timedEntries, isToday, now) }

    LazyColumn(
        modifier = modifier,
        contentPadding = PaddingValues(horizontal = SpatialSpacing.md, vertical = SpatialSpacing.xs),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        item("day-head") {
            Row(
                modifier = Modifier.fillMaxWidth().padding(vertical = 2.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text(
                    text = calendarDayFullHeading(date),
                    style = MaterialTheme.typography.titleSmall.copy(fontWeight = FontWeight.SemiBold),
                    color = colors.textPrimary,
                    modifier = Modifier.weight(1f),
                )
                if (isToday) {
                    OutcomeBadgePill(
                        text = "${localizedText("Today", "今天")} · ${formatClock(now, zone)}",
                        tint = colors.accent,
                    )
                }
                Text(
                    text = localizedText("${entries.size} items", "${entries.size} 项"),
                    style = MaterialTheme.typography.labelSmall,
                    color = colors.textSecondary,
                )
            }
        }

        if (entries.isEmpty()) {
            item("day-empty") {
                CalendarMessageCard(
                    message = localizedText("Nothing scheduled for this period.", "这段时间没有安排。"),
                )
            }
        } else {
            if (allDayEntries.isNotEmpty()) {
                item("day-allday-title") { SectionCaption(localizedText("All day & deadlines", "全天与截止")) }
                items(allDayEntries, key = { "day-allday:${it.item.id}" }) { entry ->
                    CalendarEntryBlock(
                        entry = entry,
                        zone = zone,
                        botNames = botNames,
                        showTimeRail = false,
                        onOpen = onOpenItem,
                    )
                }
            }
            if (timedEntries.isNotEmpty()) {
                item("day-timed-title") { SectionCaption(localizedText("Timed schedule", "定时安排")) }
                itemsIndexed(timedEntries, key = { _, e -> "day-timed:${e.item.id}" }) { index, entry ->
                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        if (index == nowIndex) {
                            CalendarNowDivider(now = now, zone = zone)
                        }
                        CalendarEntryBlock(
                            entry = entry,
                            zone = zone,
                            botNames = botNames,
                            showTimeRail = true,
                            onOpen = onOpenItem,
                        )
                        if (index == timedEntries.lastIndex && nowIndex == timedEntries.size) {
                            CalendarNowDivider(now = now, zone = zone)
                        }
                    }
                }
            }
        }
        item("day-bottom") { Spacer(Modifier.height(24.dp)) }
    }
}

@Composable
private fun WeekdayHeaderRow() {
    val colors = SpatialTheme.colors
    val labels = if (isChineseLocale()) {
        listOf("一", "二", "三", "四", "五", "六", "日")
    } else {
        listOf("Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun")
    }
    Row(modifier = Modifier.fillMaxWidth()) {
        labels.forEachIndexed { index, label ->
            val weekend = index >= 5
            Text(
                text = label,
                style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.Medium),
                color = if (weekend) colors.textTertiary else colors.textSecondary,
                textAlign = TextAlign.Center,
                modifier = Modifier.weight(1f),
            )
        }
    }
}

@Composable
private fun MonthDayCell(
    date: LocalDate,
    inCurrentMonth: Boolean,
    isToday: Boolean,
    isSelected: Boolean,
    items: List<ScheduleTimeItem>,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = SpatialTheme.colors
    val hasOverdue = items.any { it.overdue && !it.isDone }
    val dotColors = remember(items, colors.danger, colors.accent, colors.warning, colors.success) {
        items.take(3).map { item ->
            when {
                item.overdue && !item.isDone -> colors.danger
                item.isDone -> colors.success.copy(alpha = 0.65f)
                item.kind == "human_task" || item.kind == "follow_up" -> colors.warning
                else -> colors.accent
            }
        }
    }

    Column(
        modifier = modifier
            .clip(RoundedCornerShape(10.dp))
            .background(
                when {
                    isSelected -> colors.accent.copy(alpha = 0.16f)
                    isToday -> colors.glassSubtle
                    else -> Color.Transparent
                },
            )
            .border(
                width = if (isSelected || isToday) 1.dp else 0.dp,
                color = when {
                    isSelected -> colors.accent.copy(alpha = 0.55f)
                    isToday -> colors.accent.copy(alpha = 0.28f)
                    else -> Color.Transparent
                },
                shape = RoundedCornerShape(10.dp),
            )
            .clickable(onClick = onClick)
            .padding(vertical = 6.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(3.dp),
    ) {
        Text(
            text = date.dayOfMonth.toString(),
            style = MaterialTheme.typography.bodySmall.copy(
                fontWeight = if (isSelected || isToday) FontWeight.Bold else FontWeight.Medium,
            ),
            color = when {
                isSelected -> colors.accent
                isToday -> colors.accent
                !inCurrentMonth -> colors.textTertiary.copy(alpha = 0.55f)
                hasOverdue -> colors.danger
                else -> colors.textPrimary
            },
        )
        Row(
            modifier = Modifier.height(5.dp),
            horizontalArrangement = Arrangement.spacedBy(2.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            dotColors.forEach { dot ->
                Box(
                    modifier = Modifier
                        .size(4.dp)
                        .clip(CircleShape)
                        .background(dot),
                )
            }
        }
    }
}

@Composable
private fun CalendarEntryBlock(
    entry: CalendarDayEntry,
    zone: ZoneId,
    botNames: Map<String, String>,
    showTimeRail: Boolean,
    onOpen: (ScheduleTimeItem) -> Unit,
) {
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        CalendarItemRow(
            item = entry.item,
            zone = zone,
            botName = entry.item.botId?.let { botNames[it] },
            showTimeRail = showTimeRail,
            nested = false,
            onOpen = { onOpen(entry.item) },
        )
        entry.followUps.forEach { followUp ->
            CalendarItemRow(
                item = followUp,
                zone = zone,
                botName = followUp.botId?.let { botNames[it] },
                showTimeRail = false,
                nested = true,
                onOpen = { onOpen(followUp) },
            )
        }
    }
}

@Composable
private fun CalendarItemRow(
    item: ScheduleTimeItem,
    zone: ZoneId,
    botName: String?,
    showTimeRail: Boolean,
    nested: Boolean,
    onOpen: () -> Unit,
) {
    val colors = SpatialTheme.colors
    val timeText = formatScheduleItemTime(item, zone)
    val tint = calendarKindTint(item)
    val icon = if (item.overdue && !item.isDone) Icons.Outlined.ErrorOutline else calendarKindIcon(item.kind)

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(start = if (nested) 18.dp else 0.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        if (showTimeRail) {
            Text(
                text = timeText,
                style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.Medium),
                color = if (item.overdue && !item.isDone) colors.danger else colors.textSecondary,
                modifier = Modifier.width(44.dp),
                maxLines = 1,
            )
        }

        SpatialGlassSurface(
            modifier = Modifier
                .weight(1f)
                .alpha(if (item.isDone) 0.65f else 1f),
            tier = if (nested) GlassTier.Subtle else GlassTier.Card,
            shape = RoundedCornerShape(SpatialRadii.md),
            onClick = onOpen,
        ) {
            Row(
                modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Box(
                    modifier = Modifier
                        .size(width = 3.dp, height = 32.dp)
                        .clip(RoundedCornerShape(2.dp))
                        .background(tint),
                )
                Column(
                    modifier = Modifier.weight(1f),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Text(
                            text = item.title.ifBlank { localizedText("Untitled", "未命名") },
                            style = MaterialTheme.typography.bodyMedium.copy(
                                fontWeight = FontWeight.Medium,
                                textDecoration = if (item.isDone) TextDecoration.LineThrough else TextDecoration.None,
                            ),
                            color = colors.textPrimary,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f, fill = false),
                        )
                        if (item.overdue && !item.isDone) {
                            Surface(
                                shape = RoundedCornerShape(SpatialRadii.pill),
                                color = colors.danger.copy(alpha = 0.14f),
                            ) {
                                Text(
                                    text = localizedText("Overdue", "已逾期"),
                                    style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold),
                                    color = colors.danger,
                                    modifier = Modifier.padding(horizontal = 7.dp, vertical = 2.dp),
                                )
                            }
                        }
                    }

                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Icon(
                            imageVector = icon,
                            contentDescription = null,
                            tint = tint,
                            modifier = Modifier.size(13.dp),
                        )
                        val meta = buildList {
                            add(calendarKindLabel(item.kind))
                            if (!showTimeRail) add(timeText)
                            if (!botName.isNullOrBlank()) add(botName)
                            if (item.kind == "scheduled_once" || item.kind == "group_task") {
                                val stateLabel = outcomeStatusLabel(item.state)
                                if (stateLabel.isNotBlank()) add(stateLabel)
                            }
                        }
                        Text(
                            text = meta.joinToString(" · "),
                            style = MaterialTheme.typography.labelSmall,
                            color = colors.textSecondary,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun CalendarNowDivider(now: Instant, zone: ZoneId) {
    val colors = SpatialTheme.colors
    Row(
        modifier = Modifier.fillMaxWidth().padding(vertical = 2.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Surface(
            shape = RoundedCornerShape(SpatialRadii.pill),
            color = colors.danger,
        ) {
            Text(
                text = "${localizedText("Now", "现在")} · ${formatClock(now, zone)}",
                style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold),
                color = Color.White,
                modifier = Modifier.padding(horizontal = 8.dp, vertical = 2.dp),
            )
        }
        HorizontalDivider(modifier = Modifier.weight(1f), color = colors.danger.copy(alpha = 0.65f))
    }
}

@Composable
private fun SectionCaption(text: String) {
    Text(
        text = text,
        style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.SemiBold),
        color = SpatialTheme.colors.textSecondary,
        modifier = Modifier.padding(top = 2.dp),
    )
}

@Composable
private fun CalendarMessageCard(
    message: String,
    actionLabel: String? = null,
    onAction: (() -> Unit)? = null,
) {
    val colors = SpatialTheme.colors
    SpatialGlassSurface(
        modifier = Modifier.fillMaxWidth(),
        tier = GlassTier.Subtle,
        shape = RoundedCornerShape(SpatialRadii.lg),
    ) {
        Column(
            modifier = Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 24.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Icon(
                imageVector = Icons.Outlined.CalendarMonth,
                contentDescription = null,
                tint = colors.textTertiary,
                modifier = Modifier.size(26.dp),
            )
            Text(
                text = message,
                style = MaterialTheme.typography.bodyMedium,
                color = colors.textSecondary,
                textAlign = TextAlign.Center,
            )
            if (actionLabel != null && onAction != null) {
                SpatialSecondaryButton(label = actionLabel, onClick = onAction)
            }
        }
    }
}

@Composable
private fun CalendarFilterDialog(
    bots: List<OutcomeBotOption>,
    selectedKinds: List<String>,
    selectedBotId: String?,
    onlyMine: Boolean,
    hasFilters: Boolean,
    onToggleKind: (String) -> Unit,
    onSelectBot: (String?) -> Unit,
    onSetOnlyMine: (Boolean) -> Unit,
    onReset: () -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = SpatialTheme.colors
    AlertDialog(
        onDismissRequest = onDismiss,
        title = {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(localizedText("Item types", "日程类型"), modifier = Modifier.weight(1f))
                if (hasFilters) {
                    TextButton(onClick = onReset) {
                        Text(localizedText("Reset filters", "重置筛选"))
                    }
                }
            }
        },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    FILTERABLE_CALENDAR_KINDS.forEach { kind ->
                        FilterChip(
                            selected = kind in selectedKinds,
                            onClick = { onToggleKind(kind) },
                            label = { Text(calendarKindLabel(kind), maxLines = 1) },
                        )
                    }
                }

                if (bots.isNotEmpty()) {
                    HorizontalDivider(color = colors.hairline)
                    Text(
                        localizedText("Bot", "机器人"),
                        style = MaterialTheme.typography.labelMedium,
                        color = colors.textSecondary,
                    )
                    FlowRow(
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        FilterChip(
                            selected = selectedBotId == null,
                            onClick = { onSelectBot(null) },
                            label = { Text(localizedText("All bots", "全部机器人")) },
                        )
                        bots.forEach { bot ->
                            FilterChip(
                                selected = selectedBotId == bot.id,
                                onClick = { onSelectBot(if (selectedBotId == bot.id) null else bot.id) },
                                label = { Text(bot.name, maxLines = 1) },
                            )
                        }
                    }
                }

                HorizontalDivider(color = colors.hairline)
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        text = localizedText("Only mine", "只看我的"),
                        style = MaterialTheme.typography.bodyMedium,
                        color = colors.textPrimary,
                        modifier = Modifier.weight(1f),
                    )
                    Switch(checked = onlyMine, onCheckedChange = onSetOnlyMine)
                }
            }
        },
        confirmButton = {
            TextButton(onClick = onDismiss) {
                Text(localizedText("Done", "完成"))
            }
        },
    )
}

private val clockFormatter: DateTimeFormatter = DateTimeFormatter.ofPattern("HH:mm")

private fun formatClock(instant: Instant, zone: ZoneId): String =
    clockFormatter.format(instant.atZone(zone))

@Composable
private fun formatScheduleItemTime(item: ScheduleTimeItem, zone: ZoneId): String {
    if (item.allDay) return localizedText("All day", "全天")
    val raw = item.start ?: item.end ?: return ""
    return runCatching { formatClock(Instant.parse(raw), zone) }.getOrElse { raw.take(5) }
}

@Composable
private fun calendarPeriodHeading(anchor: LocalDate, days: List<LocalDate>, viewMode: CalendarViewMode): String {
    val chinese = isChineseLocale()
    val locale = if (chinese) Locale.SIMPLIFIED_CHINESE else Locale.ENGLISH
    return when (viewMode) {
        CalendarViewMode.Month -> {
            val pattern = if (chinese) "yyyy年M月" else "MMMM yyyy"
            anchor.format(DateTimeFormatter.ofPattern(pattern, locale))
        }
        CalendarViewMode.Week -> {
            val first = days.first()
            val last = days.last()
            val pattern = if (chinese) "M月d日" else "MMM d"
            val fmt = DateTimeFormatter.ofPattern(pattern, locale)
            "${first.format(fmt)} – ${last.format(fmt)}"
        }
        CalendarViewMode.Day -> calendarDayFullHeading(anchor)
    }
}

@Composable
private fun calendarDayFullHeading(date: LocalDate): String {
    val chinese = isChineseLocale()
    val locale = if (chinese) Locale.SIMPLIFIED_CHINESE else Locale.ENGLISH
    val pattern = if (chinese) "M月d日 E" else "EEE, MMM d"
    return date.format(DateTimeFormatter.ofPattern(pattern, locale))
}

@Composable
private fun calendarViewLabel(mode: CalendarViewMode): String = when (mode) {
    CalendarViewMode.Month -> localizedText("Month", "月")
    CalendarViewMode.Week -> localizedText("Week", "周")
    CalendarViewMode.Day -> localizedText("Day", "日")
}

@Composable
private fun calendarKindLabel(kind: String): String = when (kind) {
    "goal_due" -> localizedText("Goal deadlines", "目标截止日")
    "human_task" -> localizedText("Human tasks", "人工任务")
    "work_item" -> localizedText("Bot tasks", "机器人任务")
    "group_task" -> localizedText("Group tasks", "群任务")
    "todo" -> localizedText("To-dos", "待办")
    "follow_up" -> localizedText("Follow-ups", "跟进时间")
    "routine_run" -> localizedText("Routines", "定时任务")
    "scheduled_once" -> localizedText("Upcoming work", "即将执行")
    "note" -> localizedText("Notes", "笔记")
    "external_event" -> localizedText("External calendar", "外部日历")
    else -> kind
}

private fun calendarKindIcon(kind: String): ImageVector = when (kind) {
    "goal_due" -> Icons.Outlined.TrackChanges
    "human_task" -> Icons.Outlined.PanTool
    "work_item" -> Icons.Outlined.SmartToy
    "group_task" -> Icons.Outlined.Group
    "todo" -> Icons.Outlined.CheckBox
    "follow_up" -> Icons.Outlined.NotificationsActive
    "routine_run" -> Icons.Outlined.Repeat
    "scheduled_once" -> Icons.Outlined.Schedule
    "note" -> Icons.Outlined.Description
    else -> Icons.Outlined.CalendarMonth
}

@Composable
private fun calendarKindTint(item: ScheduleTimeItem): Color {
    val colors = SpatialTheme.colors
    if (item.overdue && !item.isDone) return colors.danger
    if (item.isDone) return colors.success
    return when (item.kind) {
        "goal_due", "todo", "scheduled_once" -> colors.accent
        "human_task", "follow_up" -> colors.warning
        "work_item", "group_task" -> colors.accent.copy(alpha = 0.85f)
        else -> colors.textSecondary
    }
}

@Composable
private fun isChineseLocale(): Boolean = localizedText("en", "zh") == "zh"
