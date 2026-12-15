package com.outcomego.android.ui.screens.directory

import android.os.Build
import android.window.OnBackInvokedCallback
import android.window.OnBackInvokedDispatcher
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectHorizontalDragGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.asPaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.ArrowUpward
import androidx.compose.material.icons.filled.Close
import androidx.compose.material3.Badge
import androidx.compose.material3.BadgedBox
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.outcomego.android.R
import com.outcomego.android.data.Conversation
import com.outcomego.android.data.SearchResult
import com.outcomego.android.data.SidebarPreferences
import com.outcomego.android.ui.designsystem.GlassTier
import com.outcomego.android.ui.designsystem.SpatialAmbientCanvas
import com.outcomego.android.ui.designsystem.SpatialGlassBackdropProvider
import com.outcomego.android.ui.designsystem.SpatialGlassSurface
import com.outcomego.android.ui.designsystem.SpatialIconOrb
import com.outcomego.android.ui.designsystem.SpatialRadii
import com.outcomego.android.ui.designsystem.SpatialSpacing
import com.outcomego.android.ui.designsystem.SpatialTheme
import com.outcomego.android.ui.designsystem.rememberSpatialGlassBackdrop
import com.outcomego.android.ui.designsystem.spatialGlassBackdropSource
import com.outcomego.android.ui.groupConversations
import com.outcomego.features.HapticEffect
import com.outcomego.features.LocalAppHaptics
import com.outcomego.features.localizedText
import com.outcomego.platform.UpdateIndicatorState

@Composable
internal fun DirectoryScreen(
    accountName: String,
    serverDisplay: String = "",
    isEnterpriseSpace: Boolean = false,
    enterpriseName: String? = null,
    enterprisePolicyBanner: String? = null,
    rows: List<Conversation>,
    searchResults: List<SearchResult>,
    searchLoading: Boolean,
    searchError: String?,
    sidebar: SidebarPreferences,
    onOpen: (Conversation) -> Unit,
    onRoutines: () -> Unit,
    onSettings: () -> Unit,
    onPlugins: () -> Unit,
    onSearch: (String, String) -> Unit,
    onClearSearch: () -> Unit,
    onOpenSearchResult: (SearchResult) -> Unit,
    onBotDetails: (Conversation) -> Unit,
    onTogglePin: (String) -> Unit,
    onMoveToSection: (String, String?) -> Unit,
    onToggleSection: (String?) -> Unit,
    onOutcomes: (() -> Unit)? = null,
    hasPendingOutcomes: Boolean = false,
    updateIndicator: UpdateIndicatorState = UpdateIndicatorState(),
    onOpenUpdates: () -> Unit = {},
) {
    var searchVisible by remember { mutableStateOf(false) }
    var dismissedTipKey by rememberSaveable { mutableStateOf<String?>(null) }
    var query by remember { mutableStateOf("") }
    var searchFilter by remember { mutableStateOf(SearchFilter.All) }
    var rowMenuId by remember { mutableStateOf<String?>(null) }
    val searchFocusRequester = remember { FocusRequester() }
    val keyboardController = LocalSoftwareKeyboardController.current
    val activity = LocalContext.current as? ComponentActivity
    val colors = SpatialTheme.colors
    val haptic = LocalAppHaptics.current
    val openOutcomes by rememberUpdatedState(onOutcomes)

    // Only manually pinned chats appear in the top row, and they are removed from the
    // grouped list below so each chat is shown in exactly one place.
    val grouped = remember(rows, sidebar) { groupConversations(rows, sidebar) }
    val pinnedRows = grouped.pinned
    val unassignedRows = grouped.unassigned
    val showSectionHeadings = grouped.showUnassignedHeading
    val settingsLabel = if (updateIndicator.hasAnyUpdate) {
        localizedText(
            "Settings, ${updateIndicator.tipLabel(false)}",
            "设置，${updateIndicator.tipLabel(true)}",
        )
    } else {
        localizedText("Settings", "设置")
    }
    val updateTipText = localizedText(
        updateIndicator.tipLabel(false),
        updateIndicator.tipLabel(true),
    )
    val dismissTipLabel = localizedText("Dismiss update tip", "关闭更新提示")
    val showUpdateTipBubble = updateIndicator.hasAnyUpdate && dismissedTipKey != updateIndicator.tipKey
    val closeSearch = {
        keyboardController?.hide()
        searchVisible = false
        query = ""
        searchFilter = SearchFilter.All
        onClearSearch()
    }
    BackHandler(enabled = searchVisible) {
        closeSearch()
    }
    DisposableEffect(activity, searchVisible) {
        if (activity == null || !searchVisible || Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            onDispose { }
        } else {
            val callback = OnBackInvokedCallback { closeSearch() }
            activity.onBackInvokedDispatcher.registerOnBackInvokedCallback(
                OnBackInvokedDispatcher.PRIORITY_OVERLAY,
                callback,
            )
            onDispose {
                activity.onBackInvokedDispatcher.unregisterOnBackInvokedCallback(callback)
            }
        }
    }
    LaunchedEffect(searchVisible, query, searchFilter) {
        if (searchVisible) onSearch(query, searchFilter.apiValue) else onClearSearch()
    }
    LaunchedEffect(searchVisible) {
        if (searchVisible) searchFocusRequester.requestFocus()
    }

    val backdrop = rememberSpatialGlassBackdrop()

    Box(
        modifier = Modifier
            .fillMaxSize()
            .pointerInput(searchVisible, haptic) {
                if (searchVisible) return@pointerInput
                // Settings lives off the left edge (drag right); Outcomes lives off the right edge (drag left).
                val trigger = 72.dp.toPx()
                var total = 0f
                var fired = false
                detectHorizontalDragGestures(onDragStart = { total = 0f; fired = false }) { _, delta ->
                    total += delta
                    if (!fired && total >= trigger) {
                        fired = true
                        haptic.play(HapticEffect.Medium)
                        onSettings()
                    } else if (!fired && total <= -trigger) {
                        openOutcomes?.let { open ->
                            fired = true
                            haptic.play(HapticEffect.Medium)
                            open()
                        }
                    }
                }
            },
    ) {
        Box(
            modifier = Modifier
                .fillMaxSize()
                .spatialGlassBackdropSource(backdrop),
        ) {
            SpatialAmbientCanvas(modifier = Modifier.fillMaxSize()) {
                if (searchVisible) {
            Column(
                Modifier
                    .fillMaxSize()
                    .statusBarsPadding()
                    .padding(top = 68.dp, start = SpatialSpacing.md, end = SpatialSpacing.md),
            ) {
                SearchFilterRow(selected = searchFilter, onSelected = { searchFilter = it })
                Box(Modifier.fillMaxWidth().weight(1f)) {
                    if (query.isNotBlank()) {
                        SearchResultsList(
                            results = searchResults,
                            loading = searchLoading,
                            error = searchError,
                            conversations = rows,
                            accountName = accountName,
                            onSelect = onOpenSearchResult,
                        )
                    }
                }
            }
        } else {
            val statusBarTop = WindowInsets.statusBars.asPaddingValues().calculateTopPadding()
            BoxWithConstraints(modifier = Modifier.fillMaxSize()) {
                val innerWidth = (maxWidth - SpatialSpacing.md * 2).coerceAtLeast(0.dp)
                val topBarStartClearance = 52.dp // 44dp create orb + 8dp breathing room
                val topBarEndClearance = if (onOutcomes != null) 52.dp else 0.dp // 44dp outcomes orb + 8dp breathing room
                val pinnedStripWidth = if (pinnedRows.isEmpty()) {
                    0.dp
                } else {
                    PINNED_BOT_CARD_WIDTH * pinnedRows.size +
                        PINNED_BOT_STRIP_SPACING * (pinnedRows.size - 1)
                }
                val symmetricClearance = maxOf(topBarStartClearance, topBarEndClearance)
                val pinnedFitsTrueCenter = pinnedRows.isNotEmpty() &&
                    pinnedStripWidth <= innerWidth - symmetricClearance * 2
                val pinnedFitsBetweenOrbs = pinnedRows.isNotEmpty() &&
                    pinnedStripWidth <= innerWidth - topBarStartClearance - topBarEndClearance
                val pinnedInTopBand = pinnedFitsTrueCenter || pinnedFitsBetweenOrbs

                LazyColumn(
                    modifier = Modifier
                        .fillMaxSize()
                        .testTag("directory-title"),
                    contentPadding = PaddingValues(
                        top = statusBarTop + when {
                            pinnedInTopBand -> 8.dp
                            pinnedRows.isNotEmpty() -> 56.dp
                            else -> 60.dp
                        },
                        bottom = 108.dp,
                        start = SpatialSpacing.md,
                        end = SpatialSpacing.md,
                    ),
                ) {
                    if (!enterprisePolicyBanner.isNullOrBlank()) {
                        item(key = "enterprise-policy-banner") {
                            SpatialGlassSurface(
                                tier = GlassTier.Subtle,
                                shape = RoundedCornerShape(SpatialRadii.md),
                                containerColor = colors.danger.copy(alpha = 0.12f),
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(bottom = 10.dp),
                            ) {
                                Text(
                                    text = enterprisePolicyBanner,
                                    style = MaterialTheme.typography.bodySmall,
                                    color = colors.danger,
                                    modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp),
                                )
                            }
                        }
                    }
                    if (pinnedRows.isNotEmpty()) {
                        item(key = "pinned-strip") {
                            val stripModifier = if (pinnedInTopBand && !pinnedFitsTrueCenter) {
                                Modifier
                                    .fillMaxWidth()
                                    .padding(start = topBarStartClearance, end = topBarEndClearance)
                            } else {
                                Modifier.fillMaxWidth()
                            }
                            LazyRow(
                                modifier = stripModifier,
                                horizontalArrangement = Arrangement.spacedBy(
                                    PINNED_BOT_STRIP_SPACING,
                                    Alignment.CenterHorizontally,
                                ),
                                contentPadding = PaddingValues(top = 0.dp, bottom = 10.dp),
                            ) {
                                items(pinnedRows, key = { "pinned-${it.id}" }) { row ->
                                    PinnedBotCard(
                                        conversation = row,
                                        accountName = accountName,
                                        members = groupMembers(row, rows),
                                        unread = row.unread > 0 || sidebar.isUnread(row.id),
                                        onClick = { onOpen(row) },
                                        onLongClick = { onTogglePin(row.id) },
                                    )
                                }
                            }
                        }
                    }
                    grouped.sections.forEach { group ->
                        val section = group.section
                        val members = group.conversations
                        item(key = "section-${section.id}") {
                            DirectorySectionHeader(
                                name = section.name,
                                collapsed = section.collapsed,
                                count = members.size,
                                onClick = { onToggleSection(section.id) },
                            )
                        }
                        if (!section.collapsed) {
                            items(members, key = Conversation::id) { row ->
                                DirectoryConversationRow(
                                    row = row,
                                    accountName = accountName,
                                    members = groupMembers(row, rows),
                                    unread = row.unread > 0 || sidebar.isUnread(row.id),
                                    pinned = false,
                                    sections = sidebar.sections,
                                    menuExpanded = rowMenuId == row.id,
                                    onOpen = { onOpen(row) },
                                    onBotDetails = { onBotDetails(row) },
                                    onTogglePin = { onTogglePin(row.id) },
                                    onMoveToSection = { sectionId -> onMoveToSection(row.id, sectionId) },
                                    onOpenMenu = { rowMenuId = row.id },
                                    onDismissMenu = { rowMenuId = null },
                                )
                            }
                        }
                    }
                    if (showSectionHeadings) {
                        item(key = "section-unassigned") {
                            DirectorySectionHeader(
                                name = localizedText("Unassigned", "未分组"),
                                collapsed = sidebar.unassignedCollapsed,
                                count = unassignedRows.size,
                                onClick = { onToggleSection(null) },
                            )
                        }
                    }
                    if (!showSectionHeadings || !sidebar.unassignedCollapsed) {
                        items(unassignedRows, key = Conversation::id) { row ->
                            DirectoryConversationRow(
                                row = row,
                                accountName = accountName,
                                members = groupMembers(row, rows),
                                unread = row.unread > 0 || sidebar.isUnread(row.id),
                                pinned = false,
                                sections = sidebar.sections,
                                menuExpanded = rowMenuId == row.id,
                                onOpen = { onOpen(row) },
                                onBotDetails = { onBotDetails(row) },
                                onTogglePin = { onTogglePin(row.id) },
                                onMoveToSection = { sectionId -> onMoveToSection(row.id, sectionId) },
                                onOpenMenu = { rowMenuId = row.id },
                                onDismissMenu = { rowMenuId = null },
                            )
                        }
                    }
                    item { Spacer(Modifier.height(8.dp)) }
                }
            }
        }
            }
        }

        // Top & bottom floating Liquid Glass chrome over the live-blurred scroll backdrop
        SpatialGlassBackdropProvider(backdrop) {
            Box(Modifier.fillMaxSize()) {
                Row(
                    modifier = Modifier
                        .align(Alignment.TopCenter)
                        .fillMaxWidth()
                        .statusBarsPadding()
                        .padding(horizontal = SpatialSpacing.md, vertical = SpatialSpacing.xs),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    if (searchVisible) {
                        SpatialGlassSurface(
                            tier = GlassTier.Floating,
                            shape = CircleShape,
                            shadowElevation = 6.dp,
                            modifier = Modifier.weight(1f),
                        ) {
                            Text(
                                localizedText("Search Content", "搜索内容"),
                                style = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.SemiBold),
                                color = colors.textPrimary,
                                modifier = Modifier.padding(horizontal = 18.dp, vertical = 12.dp),
                            )
                        }
                    } else {
                        SpatialIconOrb(
                            icon = Icons.Default.Add,
                            contentDescription = localizedText("Create conversation", "创建对话"),
                            onClick = onRoutines,
                        )
                        val spaceBadgeTitle = if (isEnterpriseSpace) {
                            val org = enterpriseName?.takeIf(String::isNotBlank) ?: localizedText("Enterprise", "企业空间")
                            "${localizedText("Enterprise", "企业")} · $org"
                        } else {
                            localizedText("Personal", "个人空间")
                        }
                        val hostText = serverDisplay.removePrefix("https://").removePrefix("http://").trimEnd('/')
                        val identitySubtitle = listOfNotNull(
                            accountName.takeIf(String::isNotBlank),
                            hostText.takeIf(String::isNotBlank),
                        ).joinToString(" · ")
                        SpatialGlassSurface(
                            tier = GlassTier.Floating,
                            shape = RoundedCornerShape(SpatialRadii.pill),
                            shadowElevation = 4.dp,
                            modifier = Modifier
                                .weight(1f)
                                .clickable(onClick = onSettings)
                                .testTag("active-space-badge"),
                        ) {
                            Column(
                                modifier = Modifier.padding(horizontal = 14.dp, vertical = 6.dp),
                                horizontalAlignment = Alignment.CenterHorizontally,
                            ) {
                                Text(
                                    text = spaceBadgeTitle,
                                    style = MaterialTheme.typography.labelMedium,
                                    fontWeight = FontWeight.SemiBold,
                                    color = if (isEnterpriseSpace) colors.accent else colors.textPrimary,
                                    maxLines = 1,
                                    overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis,
                                )
                                if (identitySubtitle.isNotBlank()) {
                                    Text(
                                        text = identitySubtitle,
                                        style = MaterialTheme.typography.labelSmall,
                                        color = colors.textTertiary,
                                        maxLines = 1,
                                        overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis,
                                    )
                                }
                            }
                        }
                        onOutcomes?.let { open ->
                            BadgedBox(badge = { if (hasPendingOutcomes) Badge() }) {
                                SpatialIconOrb(
                                    icon = ImageVector.vectorResource(R.drawable.ic_outcomes_target),
                                    contentDescription = if (hasPendingOutcomes) {
                                        localizedText("Outcomes, actions pending", "成果，有待处理事项")
                                    } else {
                                        localizedText("Outcomes", "成果")
                                    },
                                    iconSize = 24.dp,
                                    onClick = open,
                                )
                            }
                        }
                    }
                }

                AnimatedContent(
                    targetState = searchVisible,
                    transitionSpec = { fadeIn() togetherWith fadeOut() },
                    modifier = Modifier.align(Alignment.BottomCenter),
                    label = "directorySearchBar",
                ) { expanded ->
                    if (expanded) {
                        ExpandedSearchBar(
                            query = query,
                            onQueryChange = { query = it },
                            focusRequester = searchFocusRequester,
                            onClear = { query = "" },
                            onClose = closeSearch,
                        )
                    } else {
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .navigationBarsPadding(),
                        ) {
                            AnimatedVisibility(
                                visible = showUpdateTipBubble,
                                enter = fadeIn() + scaleIn(initialScale = 0.92f),
                                exit = fadeOut() + scaleOut(targetScale = 0.92f),
                                modifier = Modifier.padding(start = SpatialSpacing.md, end = SpatialSpacing.md),
                            ) {
                                SettingsUpdateTipBubble(
                                    label = updateTipText,
                                    isUpdating = updateIndicator.isUpdating,
                                    dismissLabel = dismissTipLabel,
                                    onClick = {
                                        haptic.play(HapticEffect.Selection)
                                        onOpenUpdates()
                                    },
                                    onDismiss = {
                                        haptic.play(HapticEffect.Light)
                                        dismissedTipKey = updateIndicator.tipKey
                                    },
                                )
                            }
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(horizontal = SpatialSpacing.md, vertical = SpatialSpacing.sm),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(10.dp),
                            ) {
                                Box(modifier = Modifier.size(44.dp)) {
                                    SpatialGlassSurface(
                                        tier = GlassTier.Floating,
                                        shape = CircleShape,
                                        shadowElevation = 6.dp,
                                        onClick = onSettings,
                                        hapticEffect = HapticEffect.Selection,
                                        modifier = Modifier
                                            .size(44.dp)
                                            .semantics { contentDescription = settingsLabel },
                                    ) {
                                        Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                                            Text(
                                                accountName.take(1).uppercase().ifBlank { "O" },
                                                color = colors.textPrimary,
                                                fontWeight = FontWeight.SemiBold,
                                                style = MaterialTheme.typography.titleMedium,
                                            )
                                        }
                                    }
                                    if (updateIndicator.hasAnyUpdate) {
                                        Box(
                                            modifier = Modifier
                                                .align(Alignment.TopEnd)
                                                .size(11.dp)
                                                .clip(CircleShape)
                                                .background(if (updateIndicator.isUpdating) colors.accent else colors.danger)
                                                .border(1.5.dp, colors.canvasBase, CircleShape)
                                                .testTag("settings-update-badge"),
                                        )
                                    }
                                }
                                FloatingSearchBar(
                                    onClick = { searchVisible = true },
                                    modifier = Modifier.weight(1f),
                                )
                                SpatialIconOrb(
                                    icon = ImageVector.vectorResource(R.drawable.ic_plugins),
                                    contentDescription = localizedText("Plugins", "插件"),
                                    onClick = onPlugins,
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun SettingsUpdateTipBubble(
    label: String,
    isUpdating: Boolean,
    dismissLabel: String,
    onClick: () -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = SpatialTheme.colors
    val containerColor = colors.glassOverlay
    val borderColor = colors.glassBorderStart
    val accentColor = if (isUpdating) colors.accent else colors.danger

    Column(
        horizontalAlignment = Alignment.Start,
        modifier = Modifier.testTag("settings-update-tip-bubble"),
    ) {
        Row(
            modifier = Modifier
                .shadow(elevation = 8.dp, shape = RoundedCornerShape(SpatialRadii.pill), clip = false)
                .clip(RoundedCornerShape(SpatialRadii.pill))
                .background(containerColor)
                .border(0.75.dp, borderColor, RoundedCornerShape(SpatialRadii.pill))
                .clickable(onClick = onClick)
                .padding(start = 10.dp, end = 6.dp, top = 6.dp, bottom = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Box(
                modifier = Modifier
                    .size(18.dp)
                    .clip(CircleShape)
                    .background(accentColor.copy(alpha = 0.16f)),
                contentAlignment = Alignment.Center,
            ) {
                Icon(
                    imageVector = Icons.Default.ArrowUpward,
                    contentDescription = null,
                    tint = accentColor,
                    modifier = Modifier.size(12.dp),
                )
            }
            Text(
                text = label,
                style = MaterialTheme.typography.labelMedium,
                fontSize = 12.sp,
                fontWeight = FontWeight.SemiBold,
                color = colors.textPrimary,
                maxLines = 1,
            )
            Box(
                modifier = Modifier
                    .size(22.dp)
                    .clip(CircleShape)
                    .clickable(onClick = onDismiss)
                    .semantics { contentDescription = dismissLabel },
                contentAlignment = Alignment.Center,
            ) {
                Icon(
                    imageVector = Icons.Default.Close,
                    contentDescription = null,
                    tint = colors.textTertiary,
                    modifier = Modifier.size(13.dp),
                )
            }
        }
        // Center the 10.dp pointer directly over the 44.dp settings orb (17.dp + 5.dp = 22.dp).
        Canvas(
            modifier = Modifier
                .padding(start = 17.dp)
                .size(width = 10.dp, height = 6.dp),
        ) {
            val pointer = Path().apply {
                moveTo(0f, 0f)
                lineTo(size.width, 0f)
                lineTo(size.width / 2f, size.height)
                close()
            }
            drawPath(path = pointer, color = containerColor)
        }
    }
}
