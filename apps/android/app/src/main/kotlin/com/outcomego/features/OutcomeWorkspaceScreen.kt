package com.outcomego.features

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.gestures.detectHorizontalDragGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.unit.dp
import com.outcomego.android.ui.designsystem.SpatialIconOrb
import com.outcomego.android.ui.designsystem.SpatialSpacing
import com.outcomego.mobile.core.OutcomeInboxItem
import com.outcomego.mobile.core.OutcomeLinkTarget
import java.time.LocalDate

data class OutcomeBotOption(
    val id: String,
    val name: String,
    val avatarPath: String? = null,
    val avatarColor: String = "",
    val botIcon: String = "",
)

private enum class WorkspaceTab { Overview, Library, Calendar }

private sealed interface WorkspaceRoute {
    data object Root : WorkspaceRoute
    data object NewOutcome : WorkspaceRoute
    data class Outcome(val id: String) : WorkspaceRoute
    data class Decision(val id: String) : WorkspaceRoute
    data class HumanAction(val id: String) : WorkspaceRoute
    data object EnterpriseCollab : WorkspaceRoute
}

@Composable
fun OutcomeWorkspaceScreen(
    gateway: FeatureGateway,
    bots: List<OutcomeBotOption>,
    initialTarget: OutcomeLinkTarget? = null,
    accountName: String = "",
    isEnterpriseSpace: Boolean = false,
    onBack: () -> Unit,
    /** Opens a conversation by id, e.g. the one a bot request is waiting in. */
    onOpenConversation: (String) -> Unit,
    onUnsupported: () -> Unit,
    onAuthenticationRequired: (OutcomeLinkTarget) -> Unit,
    /** Opens a channel conversation, optionally jumping to a specific message id. */
    onOpenChannel: ((channelId: String, messageId: String?) -> Unit) = { id, _ -> onOpenConversation(id) },
    onOpenRoutine: (() -> Unit)? = null,
) {
    var route by remember(gateway, initialTarget) {
        mutableStateOf<WorkspaceRoute>(
            initialTarget?.decisionId?.let { WorkspaceRoute.Decision(it) }
                ?: initialTarget?.outcomeId?.let { WorkspaceRoute.Outcome(it) }
                ?: WorkspaceRoute.Root,
        )
    }
    var activeTab by rememberSaveable { mutableStateOf(WorkspaceTab.Overview) }
    // Kept here, not in the overview/library/calendar tabs, which leave the screen while a goal is open.
    var overviewSection by rememberSaveable { mutableStateOf(OverviewSection.NeedsMe) }
    var libraryScope by rememberSaveable { mutableStateOf(LibraryScope.All) }
    var calendarViewMode by rememberSaveable { mutableStateOf(CalendarViewMode.Month) }
    var calendarSelectedDateIso by rememberSaveable { mutableStateOf(LocalDate.now().toString()) }
    var refreshVersion by remember { mutableIntStateOf(0) }

    // A step opens the card that settles it; a step with no card of its own opens its goal.
    fun routeForStep(item: OutcomeInboxItem): WorkspaceRoute = when (item.category) {
        "decision_pending" -> item.decisionId?.let { WorkspaceRoute.Decision(it) } ?: WorkspaceRoute.Outcome(item.outcomeId)
        "human_action_pending" -> item.workItemId?.let { WorkspaceRoute.HumanAction(it) } ?: WorkspaceRoute.Outcome(item.outcomeId)
        else -> WorkspaceRoute.Outcome(item.outcomeId)
    }

    val current = route
    if (current != WorkspaceRoute.Root) {
        BackHandler {
            refreshVersion++
            route = WorkspaceRoute.Root
        }
        when (current) {
            WorkspaceRoute.NewOutcome -> NewOutcomeScreen(
                gateway = gateway,
                bots = bots,
                onBack = {
                    refreshVersion++
                    route = WorkspaceRoute.Root
                },
                onCreated = { created ->
                    refreshVersion++
                    route = WorkspaceRoute.Outcome(created.id)
                },
                onAuthenticationRequired = onAuthenticationRequired,
            )
            is WorkspaceRoute.Outcome -> OutcomeDetailScreen(
                gateway = gateway,
                id = current.id,
                onBack = {
                    refreshVersion++
                    route = WorkspaceRoute.Root
                },
                onHumanWorkItem = { workId -> route = WorkspaceRoute.HumanAction(workId) },
                onAuthenticationRequired = onAuthenticationRequired,
            )
            is WorkspaceRoute.Decision -> OutcomeDecisionScreen(
                gateway = gateway,
                id = current.id,
                onBack = {
                    refreshVersion++
                    route = WorkspaceRoute.Root
                },
                onOutcome = { outcomeId -> route = WorkspaceRoute.Outcome(outcomeId) },
                onAuthenticationRequired = onAuthenticationRequired,
            )
            is WorkspaceRoute.HumanAction -> OutcomeHumanActionScreen(
                gateway = gateway,
                id = current.id,
                onBack = {
                    refreshVersion++
                    route = WorkspaceRoute.Root
                },
                onAuthenticationRequired = onAuthenticationRequired,
            )
            WorkspaceRoute.EnterpriseCollab -> EnterpriseCollabTemplateRouteScreen(
                gateway = gateway,
                isEnterpriseSpace = isEnterpriseSpace,
                currentUserId = accountName,
                onBack = { route = WorkspaceRoute.Root },
            )
            WorkspaceRoute.Root -> Unit
        }
        return
    }

    val haptic = LocalAppHaptics.current
    val backLabel = localizedText("Back", "返回")
    Box(
        modifier = Modifier
            .fillMaxSize()
            .pointerInput(onBack, haptic) {
                val trigger = 72.dp.toPx()
                var total = 0f
                var fired = false
                detectHorizontalDragGestures(onDragStart = { total = 0f; fired = false }) { _, delta ->
                    total += delta
                    if (!fired && total >= trigger) {
                        fired = true
                        haptic.play(HapticEffect.Medium)
                        onBack()
                    }
                }
            },
    ) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .navigationBarsPadding(),
        ) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .statusBarsPadding()
                    .padding(horizontal = SpatialSpacing.md, vertical = SpatialSpacing.xs),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(SpatialSpacing.xs),
            ) {
                SpatialIconOrb(
                    icon = Icons.AutoMirrored.Filled.ArrowBack,
                    contentDescription = backLabel,
                    onClick = onBack,
                )
                OutcomeTopSegmentBar(
                    labels = listOf(
                        localizedText("Overview", "概览"),
                        localizedText("Library", "资料库"),
                        localizedText("Calendar", "日历"),
                    ),
                    selectedIndex = activeTab.ordinal,
                    onSelect = { activeTab = WorkspaceTab.entries[it] },
                    modifier = Modifier.weight(1f),
                )
                OutcomeBrandGoButton(
                    onClick = { route = WorkspaceRoute.NewOutcome },
                )
            }
            if (visibleEnterpriseWorkspaceEntries(isEnterpriseSpace).isNotEmpty()) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = SpatialSpacing.md),
                    horizontalArrangement = Arrangement.End,
                ) {
                    TextButton(onClick = { route = WorkspaceRoute.EnterpriseCollab }) {
                        Text(localizedText("Enterprise Collaboration & Templates", "企业协作与模板"))
                    }
                }
            }
            Box(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth(),
            ) {
                when (activeTab) {
                    WorkspaceTab.Overview -> OutcomeOverviewTab(
                        gateway = gateway,
                        bots = bots,
                        refreshVersion = refreshVersion,
                        selectedSection = overviewSection,
                        onSectionChange = { overviewSection = it },
                        onOpenOutcome = { route = WorkspaceRoute.Outcome(it) },
                        onOpenStep = { route = routeForStep(it) },
                        onOpenConversation = onOpenConversation,
                        onCreateNew = { route = WorkspaceRoute.NewOutcome },
                        onUnsupported = onUnsupported,
                        onAuthenticationRequired = onAuthenticationRequired,
                    )
                    WorkspaceTab.Library -> OutcomeLibraryTab(
                        gateway = gateway,
                        bots = bots,
                        accountName = accountName,
                        refreshVersion = refreshVersion,
                        selectedScope = libraryScope,
                        onScopeChange = { libraryScope = it },
                        onOpenOutcome = { route = WorkspaceRoute.Outcome(it) },
                        onOpenChannel = onOpenChannel,
                        onAuthenticationRequired = onAuthenticationRequired,
                    )
                    WorkspaceTab.Calendar -> OutcomeCalendarTab(
                        gateway = gateway,
                        bots = bots,
                        refreshVersion = refreshVersion,
                        viewMode = calendarViewMode,
                        onViewModeChange = { calendarViewMode = it },
                        selectedDateIso = calendarSelectedDateIso,
                        onSelectedDateChange = { calendarSelectedDateIso = it },
                        onOpenOverview = { activeTab = WorkspaceTab.Overview },
                        onOpenOutcome = { route = WorkspaceRoute.Outcome(it) },
                        onOpenHumanAction = { route = WorkspaceRoute.HumanAction(it) },
                        onOpenChannel = onOpenChannel,
                        onOpenRoutine = onOpenRoutine,
                        onAuthenticationRequired = onAuthenticationRequired,
                    )
                }
            }
        }
    }
}
