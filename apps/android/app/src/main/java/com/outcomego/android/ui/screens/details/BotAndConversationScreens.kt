package com.outcomego.android.ui.screens.details

import androidx.compose.animation.animateContentSize
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.filled.AccessTime
import androidx.compose.material.icons.filled.Computer
import androidx.compose.material.icons.filled.Edit
import androidx.compose.material.icons.filled.FolderOpen
import androidx.compose.material.icons.filled.Image
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.filled.KeyboardArrowUp
import androidx.compose.material.icons.filled.Psychology
import androidx.compose.material.icons.filled.MoreHoriz
import androidx.compose.material.icons.filled.Notifications
import androidx.compose.material.icons.filled.Tune
import androidx.compose.material3.Checkbox
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Switch
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.outcomego.android.ActivityPanelUiState
import com.outcomego.android.R
import com.outcomego.android.data.Conversation
import com.outcomego.android.data.PanelApproval
import com.outcomego.android.data.PanelStatus
import com.outcomego.android.data.PanelTask
import com.outcomego.android.data.PanelTaskDetail
import com.outcomego.android.data.sortPanelTasks
import com.outcomego.android.ui.designsystem.GlassTier
import com.outcomego.android.ui.designsystem.SpatialFloatingTopBar
import com.outcomego.android.ui.designsystem.SpatialGlassSurface
import com.outcomego.android.ui.designsystem.SpatialGlassTextField
import com.outcomego.android.ui.designsystem.SpatialGroupedSection
import com.outcomego.android.ui.designsystem.SpatialHairlineDivider
import com.outcomego.android.ui.designsystem.SpatialIconOrb
import com.outcomego.android.ui.designsystem.SpatialPrimaryButton
import com.outcomego.android.ui.designsystem.SpatialRadii
import com.outcomego.android.ui.designsystem.SpatialSecondaryButton
import com.outcomego.android.ui.designsystem.SpatialSpacing
import com.outcomego.android.ui.designsystem.SpatialTheme
import com.outcomego.android.ui.formatRoutineStatus
import com.outcomego.android.ui.screens.chat.ActivityApprovalConfirmSheet
import com.outcomego.android.ui.screens.chat.ActivityPanelNoticeToast
import com.outcomego.android.ui.screens.chat.ActivityPanelTab
import com.outcomego.android.ui.screens.chat.ActivityTaskDetailSheet
import com.outcomego.android.ui.screens.chat.PanelSegmentedControl
import com.outcomego.android.ui.screens.chat.activityPanelTabItems
import com.outcomego.android.ui.screens.chat.frostedGreen
import com.outcomego.android.ui.screens.chat.panelHeadlineLine
import com.outcomego.android.ui.screens.chat.panelInitialEarlierOpen
import com.outcomego.android.ui.screens.chat.panelStatusColor
import com.outcomego.android.ui.screens.chat.rememberPanelNow
import com.outcomego.android.ui.screens.directory.BotAvatar
import com.outcomego.android.ui.screens.directory.ConversationAvatar
import com.outcomego.android.ui.screens.directory.ServerBotAvatar
import com.outcomego.android.ui.screens.directory.toComposeColor
import com.outcomego.features.AppSettings
import com.outcomego.features.BotAvatarColorOption
import com.outcomego.features.BotAvatarShapeOption
import com.outcomego.features.DropdownSelectorField
import com.outcomego.features.ChannelLibraryState
import com.outcomego.features.DropdownSelectorField
import com.outcomego.features.FeatureLoadState
import com.outcomego.features.HapticEffect
import com.outcomego.features.InferenceModelOption
import com.outcomego.features.InferenceModelSelection
import com.outcomego.features.LocalAppHaptics
import com.outcomego.features.LocalAppLanguage
import com.outcomego.features.PI_REASONING_LEVELS
import com.outcomego.features.PickerCatalogs
import com.outcomego.features.Routine
import com.outcomego.features.SelectorFieldStyle
import com.outcomego.features.ServerInferenceCatalog
import com.outcomego.features.VolcengineVoiceSelector
import com.outcomego.features.localizedText

@Composable
internal fun BotDetailsScreen(
    conversation: Conversation?,
    accountName: String = "",
    routinesState: FeatureLoadState<List<Routine>>? = null,
    libraryState: ChannelLibraryState? = null,
    isEnterpriseSpace: Boolean = false,
    activityPanel: ActivityPanelUiState = ActivityPanelUiState(),
    initialTab: ActivityPanelTab = ActivityPanelTab.Settings,
    onRefreshActivityPanel: () -> Unit = {},
    onLoadActivityTask: suspend (String) -> Result<PanelTaskDetail> = {
        Result.failure(UnsupportedOperationException("Activity detail unavailable."))
    },
    onDecideActivityApproval: suspend (PanelApproval, Boolean) -> Boolean = { _, _ -> false },
    onDismissActivityTask: (PanelTask) -> Unit = {},
    onClearActivityPanelNotice: (Long) -> Unit = {},
    onOpenGoal: (String) -> Unit = {},
    onBack: () -> Unit,
    onOpenChat: () -> Unit,
    onComputer: () -> Unit,
    onRoutines: () -> Unit,
    onLibrary: () -> Unit = onOpenChat,
    onMemories: (() -> Unit)? = null,
    memoryUpdated: Boolean = false,
    onEdit: () -> Unit,
    onHide: (Conversation) -> Unit,
    onDelete: (Conversation) -> Unit,
    onDuplicate: (Conversation) -> Unit,
    onNotifications: (Conversation, Boolean) -> Unit,
    onImageGeneration: (Conversation, Boolean) -> Unit,
    imageGenerationConfigured: Boolean?,
    loadInferenceCatalog: suspend (String?) -> Result<ServerInferenceCatalog> = {
        Result.failure(UnsupportedOperationException("Inference settings are unavailable."))
    },
    onUpdateModel: suspend (Conversation, InferenceModelSelection?) -> Result<Unit> = { _, _ ->
        Result.failure(UnsupportedOperationException("Bot model update is unavailable."))
    },
    onOpenImageGenerationSettings: () -> Unit = {},
) {
    var moreMenuVisible by remember { mutableStateOf(false) }
    var modelSheetVisible by remember { mutableStateOf(false) }
    var notificationsEnabled by remember(conversation?.id, conversation?.notificationsEnabled) {
        mutableStateOf(conversation?.notificationsEnabled ?: true)
    }
    val hasActivity = conversation?.isBot == true && !conversation.botId.isNullOrBlank()
    var tab by remember(conversation?.id, initialTab) {
        mutableStateOf(if (hasActivity) initialTab else ActivityPanelTab.Settings)
    }
    var openTask by remember(conversation?.botId) { mutableStateOf<PanelTask?>(null) }
    var confirming by remember(conversation?.botId) { mutableStateOf<PanelApproval?>(null) }
    var earlierOpen by remember(conversation?.botId) {
        mutableStateOf(panelInitialEarlierOpen(conversation?.botId.orEmpty()))
    }
    val scope = rememberCoroutineScope()
    val now = rememberPanelNow()
    val data = if (hasActivity) {
        activityPanel.data?.takeIf { activityPanel.botId == conversation?.botId }
    } else {
        null
    }
    val summary = data?.summary
    val status = summary?.headlineStatus ?: PanelStatus.Idle
    val approvals = data?.approvals.orEmpty()
    val allTasks = remember(data) {
        sortPanelTasks(data?.today.orEmpty()) + sortPanelTasks(data?.earlier.orEmpty())
    }
    val panelStale = (data != null && activityPanel.stale) ||
        (data == null && activityPanel.stale && activityPanel.loaded)
    val headlineUnknown = summary == null && (!activityPanel.loaded || activityPanel.loadError)

    LaunchedEffect(conversation?.botId) {
        if (hasActivity) onRefreshActivityPanel()
    }
    LaunchedEffect(approvals) {
        val current = confirming
        if (current != null && activityPanel.busyApprovalId == null &&
            approvals.none { it.id == current.id } && data != null
        ) {
            confirming = null
        }
    }
    activityPanel.notice?.let { notice ->
        LaunchedEffect(notice.id) {
            delay(4_000)
            onClearActivityPanelNotice(notice.id)
        }
    }

    val listState = rememberLazyListState()
    val titleRevealThresholdPx = with(LocalDensity.current) { 92.dp.roundToPx() }
    val showScrolledTitle by remember(conversation?.title, titleRevealThresholdPx) {
        derivedStateOf {
            !conversation?.title.isNullOrBlank() &&
                (listState.firstVisibleItemIndex > 0 || listState.firstVisibleItemScrollOffset > titleRevealThresholdPx)
        }
    }
    val colors = SpatialTheme.colors

    Box(Modifier.fillMaxSize().testTag("bot-hub-screen")) {
        LazyColumn(
            state = listState,
            modifier = Modifier
                .fillMaxSize()
                .statusBarsPadding()
                .navigationBarsPadding(),
            contentPadding = PaddingValues(
                top = 8.dp,
                bottom = 24.dp,
                start = SpatialSpacing.md,
                end = SpatialSpacing.md,
            ),
        ) {
            item(key = "bot-header") {
                conversation?.let { bot ->
                    Column(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalAlignment = Alignment.CenterHorizontally,
                    ) {
                        Box {
                            SpatialGlassSurface(
                                tier = GlassTier.Card,
                                shape = CircleShape,
                                shadowElevation = 6.dp,
                                modifier = Modifier.size(68.dp),
                            ) {
                                Box(Modifier.fillMaxSize().padding(3.dp), contentAlignment = Alignment.Center) {
                                    BotAvatar(bot, 62.dp)
                                }
                            }
                            if (hasActivity) {
                                Box(
                                    modifier = Modifier
                                        .align(Alignment.BottomEnd)
                                        .size(14.dp)
                                        .clip(CircleShape)
                                        .background(panelStatusColor(status))
                                        .border(2.dp, colors.canvasBase, CircleShape),
                                )
                            }
                        }
                        Spacer(Modifier.height(6.dp))
                        Text(
                            bot.title,
                            style = MaterialTheme.typography.titleLarge,
                            fontWeight = FontWeight.SemiBold,
                            color = colors.textPrimary,
                            textAlign = TextAlign.Center,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                        )
                        if (bot.botTitle.isNotBlank()) {
                            Spacer(Modifier.height(2.dp))
                            Text(
                                bot.botTitle.trim(),
                                style = MaterialTheme.typography.bodySmall,
                                color = colors.textSecondary,
                                textAlign = TextAlign.Center,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                        if (hasActivity && (status == PanelStatus.WaitingApproval || status == PanelStatus.Failed)) {
                            Spacer(Modifier.height(6.dp))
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
                                    style = MaterialTheme.typography.bodySmall.copy(
                                        fontWeight = FontWeight.Medium,
                                        fontSize = 12.sp,
                                        fontFeatureSettings = "tnum",
                                    ),
                                    color = green.text,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier
                                        .clip(CircleShape)
                                        .background(green.background)
                                        .border(0.65.dp, green.border, CircleShape)
                                        .padding(horizontal = 10.dp, vertical = 3.dp),
                                )
                            } else {
                                Text(
                                    text = line,
                                    style = MaterialTheme.typography.bodySmall.copy(
                                        fontWeight = FontWeight.Medium,
                                        fontSize = 12.sp,
                                        fontFeatureSettings = "tnum",
                                    ),
                                    color = panelStatusColor(status),
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                        }
                        if (hasActivity) {
                            Spacer(Modifier.height(12.dp))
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
                        } else {
                            Spacer(Modifier.height(10.dp))
                        }
                    }
                } ?: Spacer(Modifier.height(56.dp))
            }

            if (hasActivity && conversation != null && tab == ActivityPanelTab.Activity) {
                activityPanelTabItems(
                    bot = conversation,
                    panel = activityPanel,
                    nowMs = now,
                    earlierOpen = earlierOpen,
                    onEarlierOpenChange = { earlierOpen = it },
                    onRefresh = onRefreshActivityPanel,
                    onOpenTask = { openTask = it },
                    onDismissTask = onDismissActivityTask,
                    onReviewApproval = { confirming = it },
                    onRejectApproval = { approval ->
                        scope.launch { onDecideActivityApproval(approval, false) }
                    },
                    onOpenGoal = onOpenGoal,
                )
            } else {
                item(key = "bot-settings") {
                    Column(modifier = Modifier.fillMaxWidth()) {
                        conversation?.let { it ->
                            if (it.subtitle.isNotBlank()) {
                                val trimmedSubtitle = remember(it.subtitle) { it.subtitle.trim() }
                                val collapsedSubtitle = remember(trimmedSubtitle) {
                                    trimmedSubtitle.replace(Regex("\\s*\\n+\\s*"), " ")
                                }
                                var descriptionExpanded by remember(it.id, trimmedSubtitle) { mutableStateOf(false) }
                                var descriptionOverflow by remember(it.id, trimmedSubtitle) { mutableStateOf(false) }
                                val descriptionExpandable = descriptionOverflow || collapsedSubtitle != trimmedSubtitle

                                SpatialGlassSurface(
                                    tier = GlassTier.Card,
                                    shape = RoundedCornerShape(SpatialRadii.lg),
                                    modifier = Modifier.fillMaxWidth(),
                                ) {
                                    Column(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .then(
                                                if (descriptionExpandable || descriptionExpanded) {
                                                    Modifier.clickable(
                                                        onClickLabel = if (descriptionExpanded) {
                                                            localizedText("Collapse description", "收起描述")
                                                        } else {
                                                            localizedText("Expand description", "展开描述")
                                                        },
                                                    ) {
                                                        descriptionExpanded = !descriptionExpanded
                                                    }
                                                } else {
                                                    Modifier
                                                },
                                            )
                                            .animateContentSize()
                                            .padding(horizontal = 16.dp, vertical = 10.dp),
                                    ) {
                                        Row(
                                            modifier = Modifier.fillMaxWidth(),
                                            verticalAlignment = Alignment.Bottom,
                                        ) {
                                            Text(
                                                text = if (descriptionExpanded) trimmedSubtitle else collapsedSubtitle,
                                                style = MaterialTheme.typography.bodyMedium,
                                                color = colors.textSecondary,
                                                maxLines = if (descriptionExpanded) Int.MAX_VALUE else 2,
                                                overflow = TextOverflow.Ellipsis,
                                                modifier = Modifier.weight(1f),
                                                onTextLayout = { layoutResult ->
                                                    if (!descriptionExpanded) {
                                                        descriptionOverflow = layoutResult.hasVisualOverflow
                                                    }
                                                },
                                            )
                                            if (!descriptionExpanded && descriptionExpandable) {
                                                Spacer(Modifier.width(6.dp))
                                                Icon(
                                                    imageVector = Icons.Default.KeyboardArrowDown,
                                                    contentDescription = null,
                                                    tint = colors.textTertiary,
                                                    modifier = Modifier.size(18.dp),
                                                )
                                            }
                                        }
                                        if (descriptionExpanded) {
                                            Spacer(Modifier.height(6.dp))
                                            Row(
                                                modifier = Modifier.fillMaxWidth(),
                                                horizontalArrangement = Arrangement.End,
                                                verticalAlignment = Alignment.CenterVertically,
                                            ) {
                                                Text(
                                                    localizedText("Show less", "收起"),
                                                    style = MaterialTheme.typography.labelMedium,
                                                    color = colors.accent,
                                                )
                                                Icon(
                                                    imageVector = Icons.Default.KeyboardArrowUp,
                                                    contentDescription = null,
                                                    tint = colors.accent,
                                                    modifier = Modifier.size(16.dp),
                                                )
                                            }
                                        }
                                    }
                                }
                                Spacer(Modifier.height(12.dp))
                            }
                        }
                        val routinesStatus = formatRoutineStatus(
                            state = routinesState,
                            isChinese = LocalAppLanguage.current == AppSettings.Language.Chinese,
                        )
                        val libraryStatus = libraryState?.takeIf { it.hasLoaded }?.let { lib ->
                            val count = lib.items.size
                            when {
                                count == 0 -> null
                                lib.nextCursor != null -> localizedText("${count}+ items", "${count}+ 项")
                                else -> localizedText("$count items", "$count 项")
                            }
                        }
                        SpatialGroupedSection(tier = GlassTier.Card) {
                            CapabilityRow(
                                icon = Icons.Default.AccessTime,
                                title = localizedText("Scheduled routines", "定时任务"),
                                status = routinesStatus,
                                onClick = onRoutines,
                            )
                            SpatialHairlineDivider(insetStart = 54.dp)
                            CapabilityRow(
                                icon = Icons.Default.FolderOpen,
                                title = localizedText("Library", "资料库"),
                                status = libraryStatus,
                                onClick = onLibrary,
                            )
                            if (onMemories != null) {
                                SpatialHairlineDivider(insetStart = 54.dp)
                                CapabilityRow(
                                    icon = Icons.Default.Psychology,
                                    title = localizedText("Memories", "记忆"),
                                    status = if (memoryUpdated) localizedText("Updated", "有更新") else null,
                                    onClick = onMemories,
                                )
                            }
                            SpatialHairlineDivider(insetStart = 54.dp)
                            CapabilityRow(
                                icon = Icons.Default.Computer,
                                title = localizedText("Cloud computer", "云电脑"),
                                status = localizedText("Idle", "空闲"),
                                onClick = onComputer,
                            )
                        }

                        Spacer(Modifier.height(14.dp))
                        SpatialGroupedSection(
                            tier = GlassTier.Card,
                            footer = localizedText(
                                "The bot will notify you when work is ready for your attention.",
                                "机器人完成任务或需要你处理时通知你。",
                            ),
                        ) {
                            Row(
                                Modifier
                                    .fillMaxWidth()
                                    .padding(horizontal = 16.dp, vertical = 14.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                Icon(Icons.Default.Notifications, contentDescription = null, tint = colors.textSecondary)
                                Spacer(Modifier.width(14.dp))
                                Text(
                                    localizedText("Notifications", "通知"),
                                    style = MaterialTheme.typography.bodyLarge,
                                    fontWeight = FontWeight.Medium,
                                    color = colors.textPrimary,
                                    modifier = Modifier.weight(1f),
                                )
                                Switch(
                                    checked = notificationsEnabled,
                                    onCheckedChange = {
                                        notificationsEnabled = it
                                        conversation?.let { row -> onNotifications(row, it) }
                                    },
                                )
                            }
                        }
                        if (!isEnterpriseSpace && conversation != null) {
                            val isChinese = LocalAppLanguage.current == AppSettings.Language.Chinese
                            val modelSummary = conversation.botModel?.let { selection ->
                                val reasoningSuffix = selection.reasoning?.takeIf { it.isNotBlank() }?.let { " · ${reasoningDisplayLabel(it, isChinese)}" }.orEmpty()
                                "${selection.providerId} / ${selection.modelId}$reasoningSuffix"
                            } ?: localizedText("Use global model", "跟随全局模型")
                            val effectiveSummary = conversation.botEffectiveModel?.let { eff ->
                                val reasoningSuffix = eff.reasoning?.takeIf { it.isNotBlank() }?.let { " · ${reasoningDisplayLabel(it, isChinese)}" }.orEmpty()
                                localizedText(
                                    "Effective model: ${eff.providerId} / ${eff.modelId}$reasoningSuffix",
                                    "当前生效模型：${eff.providerId} / ${eff.modelId}$reasoningSuffix",
                                )
                            }
                            Spacer(Modifier.height(12.dp))
                            SpatialGroupedSection(
                                tier = GlassTier.Card,
                                footer = conversation.botInferenceFallback?.let {
                                    localizedText(
                                        "Configured model is unavailable; falling back cleanly.",
                                        "已配置的模型当前不可用，已自动回退。",
                                    )
                                } ?: effectiveSummary ?: localizedText(
                                    "Choose a dedicated model suited to this bot's role, or clear to follow global settings.",
                                    "为该机器人选择专属模型，或清除以跟随全局设置。",
                                ),
                            ) {
                                Row(
                                    Modifier
                                        .fillMaxWidth()
                                        .clickable { modelSheetVisible = true }
                                        .padding(horizontal = 16.dp, vertical = 14.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    Icon(Icons.Default.Tune, contentDescription = null, tint = colors.textSecondary, modifier = Modifier.size(22.dp))
                                    Spacer(Modifier.width(14.dp))
                                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                        Text(
                                            localizedText("Model", "模型"),
                                            style = MaterialTheme.typography.bodyLarge,
                                            fontWeight = FontWeight.Medium,
                                            color = colors.textPrimary,
                                        )
                                        Text(
                                            modelSummary,
                                            style = MaterialTheme.typography.bodySmall,
                                            color = if (conversation.botInferenceFallback != null) colors.danger else colors.textSecondary,
                                        )
                                    }
                                    Spacer(Modifier.width(8.dp))
                                    Icon(
                                        Icons.AutoMirrored.Filled.KeyboardArrowRight,
                                        contentDescription = null,
                                        tint = colors.textTertiary,
                                    )
                                }
                            }
                        }
                        if (conversation != null && conversation.imageGenerationEnabled != null) {
                            val enabled = conversation.imageGenerationEnabled
                            Spacer(Modifier.height(12.dp))
                            SpatialGroupedSection(
                                tier = GlassTier.Card,
                                footer = if (!isEnterpriseSpace && enabled && imageGenerationConfigured == false)
                                    localizedText("Configure a generation model in Settings → Image generation first.", "请先在「设置 → 图片生成」配置生图模型。")
                                else null,
                            ) {
                                Row(
                                    Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 14.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    Icon(Icons.Default.Image, contentDescription = null, tint = colors.textSecondary, modifier = Modifier.size(22.dp))
                                    Spacer(Modifier.width(14.dp))
                                    Text(
                                        localizedText("Image generation", "图片生成"),
                                        style = MaterialTheme.typography.bodyLarge,
                                        fontWeight = FontWeight.Medium,
                                        color = colors.textPrimary,
                                        modifier = Modifier.weight(1f),
                                    )
                                    Switch(checked = enabled, onCheckedChange = { onImageGeneration(conversation, it) })
                                }
                                if (!isEnterpriseSpace && enabled && imageGenerationConfigured == false) {
                                    SpatialHairlineDivider(insetStart = 52.dp)
                                    Row(
                                        Modifier
                                            .fillMaxWidth()
                                            .clickable(onClick = onOpenImageGenerationSettings)
                                            .padding(horizontal = 16.dp, vertical = 12.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                    ) {
                                        Spacer(Modifier.width(36.dp))
                                        Text(
                                            localizedText("Configure generation model", "前往配置生图模型"),
                                            style = MaterialTheme.typography.bodyMedium,
                                            fontWeight = FontWeight.Medium,
                                            color = colors.accent,
                                            modifier = Modifier.weight(1f),
                                        )
                                        Icon(
                                            Icons.AutoMirrored.Filled.KeyboardArrowRight,
                                            contentDescription = null,
                                            tint = colors.textTertiary,
                                        )
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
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
                contentDescription = localizedText("Back to conversations", "返回对话列表"),
                onClick = onBack,
            )
            Box(
                modifier = Modifier.weight(1f),
                contentAlignment = Alignment.Center,
            ) {
                androidx.compose.animation.AnimatedVisibility(
                    visible = showScrolledTitle,
                    enter = fadeIn(),
                    exit = fadeOut(),
                ) {
                    SpatialGlassSurface(
                        tier = GlassTier.Floating,
                        shape = RoundedCornerShape(SpatialRadii.pill),
                        shadowElevation = 6.dp,
                    ) {
                        Box(
                            modifier = Modifier
                                .heightIn(min = 44.dp)
                                .padding(horizontal = SpatialSpacing.md),
                            contentAlignment = Alignment.Center,
                        ) {
                            Text(
                                text = conversation?.title.orEmpty(),
                                style = MaterialTheme.typography.titleMedium.copy(
                                    fontWeight = FontWeight.SemiBold,
                                    letterSpacing = (-0.2).sp,
                                ),
                                color = colors.textPrimary,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }
                }
            }
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(SpatialSpacing.xs),
            ) {
                SpatialIconOrb(
                    icon = Icons.Default.Edit,
                    contentDescription = localizedText("Edit profile", "编辑资料"),
                    onClick = onEdit,
                )
                Box {
                    SpatialIconOrb(
                        icon = Icons.Default.MoreHoriz,
                        contentDescription = localizedText("More settings", "更多设置"),
                        onClick = { moreMenuVisible = true },
                    )
                    DropdownMenu(
                        expanded = moreMenuVisible,
                        onDismissRequest = { moreMenuVisible = false },
                    ) {
                        DropdownMenuItem(
                            text = { Text(localizedText("Open conversation", "打开对话")) },
                            onClick = { moreMenuVisible = false; onOpenChat() },
                        )
                        DropdownMenuItem(
                            text = { Text(localizedText("Edit profile", "编辑资料")) },
                            onClick = { moreMenuVisible = false; onEdit() },
                        )
                        conversation?.let { row ->
                            DropdownMenuItem(
                                text = { Text(localizedText("Duplicate bot", "复制机器人")) },
                                onClick = { moreMenuVisible = false; onDuplicate(row) },
                            )
                            DropdownMenuItem(
                                text = { Text(localizedText("Hide from sidebar", "从侧边栏隐藏")) },
                                onClick = { moreMenuVisible = false; onHide(row) },
                            )
                            DropdownMenuItem(
                                text = { Text(localizedText("Delete", "删除"), color = colors.danger) },
                                onClick = { moreMenuVisible = false; onDelete(row) },
                            )
                        }
                    }
                }
            }
        }
        activityPanel.notice?.let { notice ->
            ActivityPanelNoticeToast(
                notice = notice,
                modifier = Modifier.align(Alignment.BottomCenter),
            )
        }
        val liveTask = openTask?.let { task ->
            allTasks.firstOrNull { it.id == task.id } ?: task
        }
        if (liveTask != null && conversation != null) {
            val approvalForTask = liveTask.approvalId?.let { approvalId ->
                approvals.firstOrNull { it.id == approvalId }
            }
            ActivityTaskDetailSheet(
                botName = conversation.title,
                task = liveTask,
                approval = approvalForTask,
                busyApprovalId = activityPanel.busyApprovalId,
                refreshKey = data?.generatedAt,
                onClose = { openTask = null },
                onLoadTask = onLoadActivityTask,
                onApprove = { confirming = it },
                onReject = { approval -> scope.launch { onDecideActivityApproval(approval, false) } },
            )
        }
        confirming?.let { approval ->
            ActivityApprovalConfirmSheet(
                approval = approval,
                busy = activityPanel.busyApprovalId == approval.id,
                anyBusy = activityPanel.busyApprovalId != null,
                onCancel = { confirming = null },
                onDecide = onDecideActivityApproval,
                onSettled = { confirming = null },
            )
        }
        if (!isEnterpriseSpace && modelSheetVisible && conversation != null) {
            BotModelOverrideSheet(
                conversation = conversation,
                loadInferenceCatalog = loadInferenceCatalog,
                onSave = { selection -> onUpdateModel(conversation, selection) },
                onDismiss = { modelSheetVisible = false },
            )
        }
    }
}

private fun reasoningDisplayLabel(level: String, isChinese: Boolean): String = when (level) {
    "off" -> if (isChinese) "关闭" else "Off"
    "minimal" -> if (isChinese) "极低" else "Minimal"
    "low" -> if (isChinese) "低" else "Low"
    "medium" -> if (isChinese) "中" else "Medium"
    "high" -> if (isChinese) "高" else "High"
    "xhigh" -> if (isChinese) "极高" else "Extra high"
    "max" -> if (isChinese) "最高" else "Max"
    else -> level.replaceFirstChar { it.uppercase() }
}

private const val GLOBAL_MODEL_SENTINEL = "__global__"

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun BotModelOverrideSheet(
    conversation: Conversation,
    loadInferenceCatalog: suspend (String?) -> Result<ServerInferenceCatalog>,
    onSave: suspend (InferenceModelSelection?) -> Result<Unit>,
    onDismiss: () -> Unit,
) {
    val scope = rememberCoroutineScope()
    val colors = SpatialTheme.colors
    val isChinese = LocalAppLanguage.current == AppSettings.Language.Chinese
    val saved = conversation.botModel
    val globalModelLabel = localizedText("Use global model", "跟随全局模型")
    val recommendedLabel = localizedText("Recommended", "推荐")
    var catalog by remember(conversation.id) { mutableStateOf<ServerInferenceCatalog?>(null) }
    var loading by remember(conversation.id) { mutableStateOf(true) }
    var loadError by remember(conversation.id) { mutableStateOf<String?>(null) }
    var saving by remember(conversation.id) { mutableStateOf(false) }
    var saveError by remember(conversation.id) { mutableStateOf<String?>(null) }
    var selectedProviderId by remember(conversation.id, saved) { mutableStateOf(saved?.providerId.orEmpty()) }
    var selectedModelId by remember(conversation.id, saved) { mutableStateOf(saved?.modelId.orEmpty()) }
    var selectedReasoning by remember(conversation.id, saved) { mutableStateOf(saved?.reasoning.orEmpty()) }
    var modelQuery by remember(conversation.id) { mutableStateOf("") }
    var reloadAttempt by remember(conversation.id) { mutableStateOf(0) }
    val loadErrorFallback = localizedText("Could not load available models.", "无法加载可用模型列表。")
    val saveErrorFallback = localizedText("Could not update bot model.", "无法更新机器人模型。")

    fun loadForProvider(providerId: String?, autoPickModel: Boolean) {
        loading = true
        loadError = null
        saveError = null
        scope.launch {
            loadInferenceCatalog(providerId?.takeIf { it.isNotBlank() })
                .onSuccess { next ->
                    catalog = next
                    if (autoPickModel && !providerId.isNullOrBlank()) {
                        val existingMatches = next.models.firstOrNull { it.modelId == selectedModelId }
                        val picked = existingMatches ?: next.recommendedModel
                        selectedModelId = picked?.modelId.orEmpty()
                        selectedReasoning = picked?.defaultReasoningLevel ?: next.inference.reasoning.orEmpty()
                    } else if (!providerId.isNullOrBlank() && selectedReasoning.isBlank()) {
                        val matched = next.models.firstOrNull { it.modelId == selectedModelId }
                        selectedReasoning = matched?.defaultReasoningLevel ?: next.inference.reasoning.orEmpty()
                    }
                }
                .onFailure { loadError = it.message ?: loadErrorFallback }
            loading = false
        }
    }

    LaunchedEffect(conversation.id, reloadAttempt) {
        loadForProvider(selectedProviderId.takeIf { it.isNotBlank() }, autoPickModel = false)
    }

    val connectedProviders = remember(catalog) {
        catalog?.providers?.filter { it.connected }.orEmpty()
    }
    val selectedProvider = connectedProviders.firstOrNull { it.id == selectedProviderId }
    val models: List<InferenceModelOption> = remember(catalog, selectedProviderId) {
        if (selectedProviderId.isBlank()) emptyList()
        else catalog?.models?.filter { it.providerId == selectedProviderId || catalog?.modelProviderId == selectedProviderId }.orEmpty()
    }
    val selectedModelOption = models.firstOrNull { it.modelId == selectedModelId }
    val configuredUnavailable = selectedProviderId.isNotBlank() && catalog != null && !loading && (
        selectedProvider == null || (models.isNotEmpty() && selectedModelOption == null)
    )
    val providerOptions = remember(connectedProviders, selectedProviderId) {
        buildList {
            add(GLOBAL_MODEL_SENTINEL)
            if (selectedProviderId.isNotBlank() && connectedProviders.none { it.id == selectedProviderId }) {
                add(selectedProviderId)
            }
            connectedProviders.forEach { add(it.id) }
        }
    }
    val filteredModels = remember(models, modelQuery) {
        val terms = modelQuery.trim().lowercase().split(" ").filter { it.isNotBlank() }
        if (terms.isEmpty()) models
        else models.filter { option ->
            val haystack = "${option.name} ${option.modelId}".lowercase()
            terms.all { haystack.contains(it) }
        }
    }
    val reasoningOptions = remember(selectedModelOption, selectedReasoning) {
        val base = when {
            selectedModelOption == null -> PI_REASONING_LEVELS
            selectedModelOption.reasoningLevels.isNotEmpty() -> selectedModelOption.reasoningLevels
            else -> emptyList()
        }
        if (base.isEmpty()) emptyList()
        else if (selectedReasoning.isNotBlank() && selectedReasoning !in base) listOf(selectedReasoning) + base
        else base
    }
    val canSave = !saving && !loading && (selectedProviderId.isBlank() || selectedModelId.isNotBlank())

    ModalBottomSheet(
        onDismissRequest = { if (!saving) onDismiss() },
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        containerColor = colors.glassOverlay,
        shape = RoundedCornerShape(topStart = SpatialRadii.xl, topEnd = SpatialRadii.xl),
    ) {
        Column(
            Modifier
                .fillMaxWidth()
                .padding(horizontal = 20.dp)
                .padding(bottom = 24.dp)
                .imePadding()
                .navigationBarsPadding()
                .verticalScroll(rememberScrollState()),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Text(
                localizedText("Bot model", "机器人模型"),
                style = MaterialTheme.typography.titleLarge,
                fontWeight = FontWeight.SemiBold,
                color = colors.textPrimary,
            )
            Text(
                localizedText(
                    "Choose a dedicated model suited to this bot's role, or use global settings.",
                    "为该机器人选择专属模型，或跟随服务器全局模型设置。",
                ),
                style = MaterialTheme.typography.bodySmall,
                color = colors.textSecondary,
            )
            if (loading || saving) {
                LinearProgressIndicator(Modifier.fillMaxWidth())
            }
            loadError?.let { err ->
                Text(err, color = colors.danger, style = MaterialTheme.typography.bodySmall)
                TextButton(onClick = { reloadAttempt++ }) {
                    Text(localizedText("Try again", "重试"))
                }
            }
            DropdownSelectorField(
                selectedValue = selectedProviderId.ifBlank { GLOBAL_MODEL_SENTINEL },
                options = providerOptions,
                optionLabel = { id ->
                    when (id) {
                        GLOBAL_MODEL_SENTINEL -> globalModelLabel
                        else -> connectedProviders.firstOrNull { it.id == id }?.name
                            ?: catalog?.providers?.firstOrNull { it.id == id }?.name
                            ?: id
                    }
                },
                onSelect = { next ->
                    saveError = null
                    modelQuery = ""
                    if (next == GLOBAL_MODEL_SENTINEL) {
                        selectedProviderId = ""
                        selectedModelId = ""
                        selectedReasoning = ""
                    } else if (next != selectedProviderId) {
                        selectedProviderId = next
                        selectedModelId = ""
                        selectedReasoning = ""
                        loadForProvider(next, autoPickModel = true)
                    }
                },
                label = localizedText("Provider", "服务商"),
                enabled = !saving && catalog != null,
                style = SelectorFieldStyle.Settings,
            )
            if (selectedProviderId.isNotBlank()) {
                if (models.size > 12) {
                    SpatialGlassTextField(
                        value = modelQuery,
                        onValueChange = { modelQuery = it },
                        label = localizedText("Search models", "搜索模型"),
                        placeholder = localizedText("Filter ${models.size} models", "筛选 ${models.size} 个模型"),
                        singleLine = true,
                    )
                }
                val modelOptionIds = remember(filteredModels, selectedModelId) {
                    buildList {
                        if (selectedModelId.isNotBlank() && filteredModels.none { it.modelId == selectedModelId }) {
                            add(selectedModelId)
                        }
                        filteredModels.forEach { add(it.modelId) }
                    }
                }
                if (modelOptionIds.isNotEmpty()) {
                    DropdownSelectorField(
                        selectedValue = selectedModelId,
                        options = modelOptionIds,
                        optionLabel = { id ->
                            val entry = models.firstOrNull { it.modelId == id }
                            when {
                                entry == null -> id
                                entry.recommended -> "${entry.name} ($recommendedLabel)"
                                else -> entry.name
                            }
                        },
                        onSelect = { nextModelId ->
                            selectedModelId = nextModelId
                            saveError = null
                            val details = models.firstOrNull { it.modelId == nextModelId }
                            if (details != null) {
                                selectedReasoning = when {
                                    details.reasoningLevels.isEmpty() -> details.defaultReasoningLevel
                                    selectedReasoning in details.reasoningLevels -> selectedReasoning
                                    else -> details.defaultReasoningLevel
                                }
                            }
                        },
                        label = localizedText("Model", "模型"),
                        enabled = !saving && !loading,
                        style = SelectorFieldStyle.Settings,
                    )
                } else if (!loading) {
                    Text(
                        localizedText("No configured models available for this provider.", "该服务商下暂无可用模型。"),
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.textSecondary,
                    )
                }
                if (reasoningOptions.isNotEmpty()) {
                    val currentReasoning = selectedReasoning.takeIf { it in reasoningOptions }
                        ?: selectedModelOption?.defaultReasoningLevel?.takeIf { it in reasoningOptions }
                        ?: reasoningOptions.first()
                    DropdownSelectorField(
                        selectedValue = currentReasoning,
                        options = reasoningOptions,
                        optionLabel = { level -> reasoningDisplayLabel(level, isChinese) },
                        onSelect = { selectedReasoning = it; saveError = null },
                        label = localizedText("Reasoning effort", "推理强度"),
                        enabled = !saving && !loading,
                        style = SelectorFieldStyle.Settings,
                    )
                } else if (selectedModelOption?.reasoning == true) {
                    Text(
                        localizedText("This model manages reasoning automatically.", "此模型自动管理推理强度。"),
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.textSecondary,
                    )
                }
            }
            val effective = conversation.botEffectiveModel ?: catalog?.inference?.takeIf { it.modelId.isNotBlank() }
            effective?.let { eff ->
                val reasoningSuffix = eff.reasoning?.takeIf { it.isNotBlank() }?.let { " · ${reasoningDisplayLabel(it, isChinese)}" }.orEmpty()
                Text(
                    localizedText(
                        "Effective model: ${eff.providerId} / ${eff.modelId}$reasoningSuffix",
                        "当前生效模型：${eff.providerId} / ${eff.modelId}$reasoningSuffix",
                    ),
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.textSecondary,
                )
            }
            if (conversation.botInferenceFallback != null || configuredUnavailable) {
                Text(
                    localizedText(
                        "Configured model is unavailable on this server; choose another or switch to global model.",
                        "已配置的模型在此服务器上不可用，请重新选择或切换为跟随全局模型。",
                    ),
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.danger,
                )
            }
            saveError?.let { err ->
                Text(err, style = MaterialTheme.typography.bodySmall, color = colors.danger)
            }
            Row(
                Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                if (selectedProviderId.isNotBlank()) {
                    TextButton(
                        enabled = !saving,
                        onClick = {
                            selectedProviderId = ""
                            selectedModelId = ""
                            selectedReasoning = ""
                            saveError = null
                        },
                    ) {
                        Text(localizedText("Reset to global", "恢复全局"))
                    }
                }
                Spacer(Modifier.weight(1f))
                TextButton(enabled = !saving, onClick = onDismiss) {
                    Text(localizedText("Cancel", "取消"))
                }
                SpatialPrimaryButton(
                    label = localizedText("Save", "保存"),
                    enabled = canSave,
                    onClick = {
                        saving = true
                        saveError = null
                        val nextSelection = if (selectedProviderId.isBlank()) {
                            null
                        } else {
                            val reasoningToSend = when {
                                selectedModelOption != null && selectedModelOption.reasoningLevels.isEmpty() ->
                                    selectedModelOption.defaultReasoningLevel
                                selectedReasoning.isNotBlank() -> selectedReasoning
                                else -> selectedModelOption?.defaultReasoningLevel
                            }
                            InferenceModelSelection(
                                providerId = selectedProviderId,
                                modelId = selectedModelId,
                                reasoning = reasoningToSend,
                            )
                        }
                        scope.launch {
                            onSave(nextSelection)
                                .onSuccess { onDismiss() }
                                .onFailure { saveError = it.message ?: saveErrorFallback }
                            saving = false
                        }
                    },
                )
            }
        }
    }
}

@Composable
private fun CapabilityRow(
    icon: ImageVector,
    title: String,
    status: String?,
    onClick: () -> Unit,
) {
    val colors = SpatialTheme.colors
    Row(
        Modifier
            .fillMaxWidth()
            .clickable(onClick = onClick)
            .padding(horizontal = 16.dp, vertical = 15.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(icon, contentDescription = null, tint = colors.textSecondary, modifier = Modifier.size(22.dp))
        Spacer(Modifier.width(16.dp))
        Text(
            title,
            style = MaterialTheme.typography.bodyLarge,
            color = colors.textPrimary,
            modifier = Modifier.weight(1f),
        )
        if (!status.isNullOrBlank()) {
            Text(status, style = MaterialTheme.typography.bodyMedium, color = colors.textSecondary)
            Spacer(Modifier.width(8.dp))
        }
        Icon(
            Icons.AutoMirrored.Filled.KeyboardArrowRight,
            contentDescription = null,
            tint = colors.textTertiary,
        )
    }
}

@Composable
internal fun CreateConversationScreen(
    bots: List<Conversation>,
    onCreateBot: (String, String, String, String, String) -> Unit,
    onCreateGroup: (String, List<String>) -> Unit,
    onBack: () -> Unit,
) {
    val haptic = LocalAppHaptics.current
    val colors = SpatialTheme.colors
    var group by remember { mutableStateOf(false) }
    var name by remember { mutableStateOf("") }
    var description by remember { mutableStateOf("") }
    var instructions by remember { mutableStateOf("") }
    var icon by remember { mutableStateOf("chip") }
    var color by remember { mutableStateOf("#A47952") }
    val selected = remember { mutableStateOf(emptySet<String>()) }

    Box(Modifier.fillMaxSize()) {
        Column(
            Modifier
                .fillMaxSize()
                .verticalScroll(rememberScrollState())
                .statusBarsPadding()
                .navigationBarsPadding()
                .padding(top = 74.dp, bottom = 32.dp, start = SpatialSpacing.md, end = SpatialSpacing.md),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                listOf(false to localizedText("Bot", "机器人"), true to localizedText("Group", "群聊")).forEach { (isGroup, label) ->
                    val active = group == isGroup
                    SpatialGlassSurface(
                        tier = if (active) GlassTier.Floating else GlassTier.Subtle,
                        shape = CircleShape,
                        containerColor = if (active) colors.accent else colors.glassSubtle,
                        onClick = { group = isGroup },
                    ) {
                        Text(
                            label,
                            color = if (active) colors.onAccent else colors.textPrimary,
                            style = MaterialTheme.typography.labelLarge,
                            modifier = Modifier.padding(horizontal = 18.dp, vertical = 10.dp),
                        )
                    }
                }
            }
            SpatialGroupedSection(tier = GlassTier.Card) {
                Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    SpatialGlassTextField(name, { name = it }, label = localizedText("Name", "名称"), singleLine = true)
                    SpatialGlassTextField(description, { description = it }, label = localizedText("Description", "描述"), singleLine = false)
                    if (group) {
                        Text(
                            localizedText("Members", "成员"),
                            style = MaterialTheme.typography.titleSmall,
                            fontWeight = FontWeight.SemiBold,
                            color = colors.textPrimary,
                        )
                        bots.forEach { bot ->
                            Row(verticalAlignment = Alignment.CenterVertically) {
                                Checkbox(
                                    checked = bot.botId?.let(selected.value::contains) == true,
                                    onCheckedChange = { checked ->
                                        selected.value = if (checked) selected.value + bot.botId.orEmpty() else selected.value - bot.botId.orEmpty()
                                    },
                                )
                                Text(bot.title, color = colors.textPrimary)
                            }
                        }
                    } else {
                        SpatialGlassTextField(
                            instructions,
                            { instructions = it },
                            label = localizedText("Instructions", "说明"),
                            singleLine = false,
                            minLines = 5,
                        )
                        BotAvatarFields(
                            icon = icon,
                            onIconChange = { icon = it },
                            color = color,
                            onColorChange = { color = it },
                        )
                    }
                }
            }
            SpatialPrimaryButton(
                label = localizedText("Create", "创建"),
                onClick = {
                    haptic.play(HapticEffect.Light)
                    if (group) onCreateGroup(name, selected.value.filter(String::isNotBlank))
                    else onCreateBot(name, description, instructions, icon, color)
                },
                enabled = name.isNotBlank() && (!group || selected.value.isNotEmpty()),
            )
        }
        SpatialFloatingTopBar(
            title = if (group) localizedText("Create group", "创建群聊") else localizedText("Create bot", "创建机器人"),
            navigationIcon = {
                SpatialIconOrb(
                    icon = Icons.AutoMirrored.Filled.ArrowBack,
                    contentDescription = localizedText("Back", "返回"),
                    onClick = onBack,
                )
            },
        )
    }
}

@Composable
internal fun ConversationProfileScreen(
    conversation: Conversation?,
    bots: List<Conversation>,
    accountName: String = "",
    voiceProvider: String = "volcengine",
    defaultVoiceLabel: String? = null,
    managedVoiceOptions: List<Pair<String, String>> = emptyList(),
    hideBotVoice: Boolean = false,
    onSaveBot: (Conversation, String, String, String, String, String, String?, String?, Boolean) -> Unit,
    onSaveGroup: (Conversation, String, String, List<String>) -> Unit,
    onGroupNotificationMute: (Conversation, Boolean) -> Unit,
    onBack: () -> Unit,
) {
    val haptic = LocalAppHaptics.current
    val colors = SpatialTheme.colors
    if (conversation == null) {
        Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
            Text(localizedText("Conversation is unavailable.", "对话不可用。"), color = colors.textSecondary)
        }
        return
    }
    var synced by remember(conversation.id) { mutableStateOf(conversation) }
    var name by remember(conversation.id) { mutableStateOf(conversation.title) }
    var botTitle by remember(conversation.id) { mutableStateOf(conversation.botTitle) }
    var description by remember(conversation.id) { mutableStateOf(conversation.subtitle) }
    var instructions by remember(conversation.id) { mutableStateOf(conversation.botInstructions) }
    var voice by remember(conversation.id) { mutableStateOf(conversation.botVoice) }
    var icon by remember(conversation.id) { mutableStateOf(conversation.botIcon.ifBlank { "chip" }) }
    var color by remember(conversation.id) { mutableStateOf(conversation.avatarColor.ifBlank { "#A47952" }) }
    var resetAvatar by remember(conversation.id) { mutableStateOf(false) }
    val selected = remember(conversation.id) { mutableStateOf(conversation.memberBotIds.toSet()) }

    LaunchedEffect(conversation) {
        val previous = synced
        if (conversation == previous) return@LaunchedEffect
        if (name == previous.title) name = conversation.title
        if (botTitle == previous.botTitle) botTitle = conversation.botTitle
        if (description == previous.subtitle) description = conversation.subtitle
        if (instructions == previous.botInstructions) instructions = conversation.botInstructions
        if (voice == previous.botVoice) voice = conversation.botVoice
        val previousIcon = previous.botIcon.ifBlank { "chip" }
        val previousColor = previous.avatarColor.ifBlank { "#A47952" }
        if (!resetAvatar && icon.trim().equals(previousIcon.trim(), ignoreCase = true)) {
            icon = conversation.botIcon.ifBlank { "chip" }
        }
        if (!resetAvatar && color.trim().equals(previousColor.trim(), ignoreCase = true)) {
            color = conversation.avatarColor.ifBlank { "#A47952" }
        }
        if (selected.value == previous.memberBotIds.toSet()) {
            selected.value = conversation.memberBotIds.toSet()
        }
        synced = conversation
    }

    val initialIcon = conversation.botIcon.ifBlank { "chip" }
    val initialColor = conversation.avatarColor.ifBlank { "#A47952" }
    val hasCustomAvatar = conversation.hasCustomAvatar
    val avatarChanged = !icon.trim().equals(initialIcon.trim(), ignoreCase = true) ||
        !color.trim().equals(initialColor.trim(), ignoreCase = true)
    val showingCustomAvatar = hasCustomAvatar && !resetAvatar && !avatarChanged

    Box(Modifier.fillMaxSize()) {
        Column(
            Modifier
                .fillMaxSize()
                .verticalScroll(rememberScrollState())
                .statusBarsPadding()
                .navigationBarsPadding()
                .padding(top = 78.dp, bottom = 32.dp, start = SpatialSpacing.md, end = SpatialSpacing.md),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) {
                SpatialGlassSurface(
                    tier = GlassTier.Card,
                    shape = CircleShape,
                    shadowElevation = 8.dp,
                    modifier = Modifier.size(92.dp),
                ) {
                    Box(Modifier.fillMaxSize().padding(4.dp), contentAlignment = Alignment.Center) {
                        if (conversation.isGroup) {
                            val members = conversation.memberBotIds.mapNotNull { memberId ->
                                bots.firstOrNull { it.botId == memberId }
                            }
                            ConversationAvatar(conversation, accountName, members, size = 80.dp)
                        } else if (showingCustomAvatar) {
                            BotAvatar(conversation, size = 80.dp)
                        } else {
                            ServerBotAvatar(icon, color.toComposeColor() ?: Color(0xFFA47952), 80.dp)
                        }
                    }
                }
            }
            SpatialGroupedSection(tier = GlassTier.Card) {
                Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    SpatialGlassTextField(name, { name = it }, label = localizedText("Name", "名称"), singleLine = true)
                    if (!conversation.isGroup) {
                        SpatialGlassTextField(
                            botTitle,
                            { botTitle = it },
                            label = localizedText("Label (optional)", "标签（可选）"),
                            singleLine = true,
                        )
                    }
                    SpatialGlassTextField(description, { description = it }, label = localizedText("Description", "描述"), singleLine = false)
                    if (conversation.isGroup) {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            val label = localizedText("Do Not Disturb", "消息免打扰")
                            Text(label, modifier = Modifier.weight(1f), color = colors.textPrimary)
                            Switch(
                                checked = conversation.notificationsMuted,
                                onCheckedChange = { onGroupNotificationMute(conversation, it) },
                                modifier = Modifier.semantics { contentDescription = label },
                            )
                        }
                        Text(
                            localizedText("Members", "成员"),
                            fontWeight = FontWeight.SemiBold,
                            color = colors.textPrimary,
                        )
                        bots.forEach { bot ->
                            Row(verticalAlignment = Alignment.CenterVertically) {
                                Checkbox(
                                    checked = bot.botId?.let(selected.value::contains) == true,
                                    onCheckedChange = { checked ->
                                        selected.value = if (checked) selected.value + bot.botId.orEmpty() else selected.value - bot.botId.orEmpty()
                                    },
                                )
                                Text(bot.title, color = colors.textPrimary)
                            }
                        }
                    } else {
                        Text(
                            localizedText(
                                "Describe what this bot specializes in so the Outcome planner assigns matching work.",
                                "描述该机器人擅长的领域，以便目标规划者分配匹配的任务。",
                            ),
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.textSecondary,
                        )
                        SpatialGlassTextField(
                            instructions,
                            { instructions = it },
                            label = localizedText("Identity recognition", "身份认知"),
                            singleLine = false,
                            minLines = 5,
                        )
                        Text(
                            localizedText(
                                "The bot’s role and standing instructions for how it works.",
                                "机器人扮演的角色及长期遵守的工作指令。",
                            ),
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.textSecondary,
                        )
                        if (!hideBotVoice) {
                            val serverDefaultLabel = defaultVoiceLabel?.takeIf { it.isNotBlank() }?.let { def ->
                                localizedText("Server default ($def)", "服务器默认 ($def)")
                            } ?: localizedText("Server default", "服务器默认")
                            when (voiceProvider) {
                                "volcengine" -> {
                                    VolcengineVoiceSelector(
                                        selectedVoiceId = voice,
                                        automaticLabel = serverDefaultLabel,
                                        onSelectVoice = { voice = it },
                                        label = localizedText("Realtime voice", "实时语音"),
                                        supportingText = localizedText(
                                            "Speaker voice for realtime calls. Leave as Server default to follow global voice settings.",
                                            "实时通话音色。保持“服务器默认”以跟随全局语音设置。",
                                        ),
                                        style = SelectorFieldStyle.Outlined,
                                        modifier = Modifier.fillMaxWidth(),
                                    )
                                }
                                "managed" -> {
                                    val optionLabels = buildMap {
                                        put("", serverDefaultLabel)
                                        managedVoiceOptions.forEach { (id, label) -> put(id, label) }
                                        if (voice.isNotBlank() && !containsKey(voice)) put(voice, voice)
                                    }
                                    DropdownSelectorField(
                                        selectedValue = voice,
                                        options = optionLabels.keys.toList(),
                                        optionLabel = { id -> optionLabels[id] ?: id },
                                        onSelect = { voice = it },
                                        label = localizedText("Realtime voice (local)", "实时语音（本地模型）"),
                                        supportingText = localizedText(
                                            "Local managed TTS voice. Leave as Server default to follow global voice settings.",
                                            "本地托管语音合成音色。保持“服务器默认”以跟随全局语音设置。",
                                        ),
                                        style = SelectorFieldStyle.Outlined,
                                        modifier = Modifier.fillMaxWidth(),
                                    )
                                }
                                "compatible" -> {
                                    SpatialGlassTextField(
                                        voice,
                                        { voice = it },
                                        label = localizedText("Realtime voice (compatible)", "实时语音（兼容接口）"),
                                        placeholder = defaultVoiceLabel?.takeIf { it.isNotBlank() }
                                            ?: localizedText("Compatible TTS voice ID (leave empty for default)", "兼容语音合成音色 ID（留空使用默认）"),
                                        singleLine = true,
                                    )
                                }
                                else -> {
                                    SpatialGlassTextField(
                                        voice,
                                        { voice = it },
                                        label = localizedText("Realtime voice", "实时语音"),
                                        placeholder = defaultVoiceLabel?.takeIf { it.isNotBlank() }
                                            ?: localizedText("Provider-specific voice or speaker ID.", "服务商专用的声音或说话人 ID。"),
                                        singleLine = true,
                                    )
                                }
                            }
                        }
                        BotAvatarFields(
                            icon = icon,
                            onIconChange = { icon = it },
                            color = color,
                            onColorChange = { color = it },
                        )
                        if (hasCustomAvatar) {
                            if (showingCustomAvatar) {
                                Text(
                                    localizedText(
                                        "Using custom avatar. Changing Icon or Color will replace it with the robot avatar.",
                                        "当前使用自定义头像。修改图标或颜色将替换为默认机器人头像。",
                                    ),
                                    style = MaterialTheme.typography.bodySmall,
                                    color = colors.textSecondary,
                                )
                                SpatialSecondaryButton(
                                    label = localizedText("Reset to default avatar", "恢复默认机器人头像"),
                                    onClick = {
                                        icon = "chip"
                                        color = "#A47952"
                                        resetAvatar = true
                                    },
                                )
                            } else {
                                Text(
                                    localizedText(
                                        "Saving will replace the current custom avatar with this robot avatar.",
                                        "保存后将使用此机器人头像替换当前自定义头像。",
                                    ),
                                    style = MaterialTheme.typography.bodySmall,
                                    color = colors.textSecondary,
                                )
                                TextButton(
                                    onClick = {
                                        icon = initialIcon
                                        color = initialColor
                                        resetAvatar = false
                                    },
                                    modifier = Modifier.fillMaxWidth(),
                                ) {
                                    Text(localizedText("Keep custom avatar", "保留自定义头像"), color = colors.accent)
                                }
                            }
                        }
                    }
                }
            }
            SpatialPrimaryButton(
                label = localizedText("Save", "保存"),
                onClick = {
                    haptic.play(HapticEffect.Light)
                    if (conversation.isGroup) onSaveGroup(conversation, name, description, selected.value.toList())
                    else {
                        val sendAvatar = resetAvatar || avatarChanged
                        onSaveBot(
                            conversation,
                            name,
                            botTitle,
                            description,
                            instructions,
                            voice,
                            if (sendAvatar) icon else null,
                            if (sendAvatar) color else null,
                            resetAvatar,
                        )
                    }
                },
                enabled = name.isNotBlank(),
            )
        }
        SpatialFloatingTopBar(
            title = localizedText("Edit profile", "编辑资料"),
            navigationIcon = {
                SpatialIconOrb(
                    icon = Icons.AutoMirrored.Filled.ArrowBack,
                    contentDescription = localizedText("Back", "返回"),
                    onClick = onBack,
                )
            },
        )
    }
}

@Composable
private fun BotAvatarFields(
    icon: String,
    onIconChange: (String) -> Unit,
    color: String,
    onColorChange: (String) -> Unit,
) {
    val useChinese = localizedText("en", "zh") == "zh"
    val previewFill = color.toComposeColor() ?: Color(0xFFA47952)
    val shapeOptions = remember(icon) {
        val trimmed = icon.trim()
        if (trimmed.isNotEmpty() && PickerCatalogs.robotAvatarShapes.none { it.id.equals(trimmed, ignoreCase = true) }) {
            listOf(BotAvatarShapeOption(trimmed, trimmed, trimmed)) + PickerCatalogs.robotAvatarShapes
        } else {
            PickerCatalogs.robotAvatarShapes
        }
    }
    val selectedShape = shapeOptions.firstOrNull { it.id.equals(icon.trim(), ignoreCase = true) }
        ?: shapeOptions.first()

    val colorOptions = remember(color) {
        val trimmed = color.trim()
        if (trimmed.isNotEmpty() && PickerCatalogs.botAvatarColors.none { it.hex.equals(trimmed, ignoreCase = true) }) {
            listOf(BotAvatarColorOption(trimmed, trimmed, trimmed)) + PickerCatalogs.botAvatarColors
        } else {
            PickerCatalogs.botAvatarColors
        }
    }
    val selectedColor = colorOptions.firstOrNull { it.hex.equals(color.trim(), ignoreCase = true) }
        ?: colorOptions.first()

    DropdownSelectorField(
        selectedValue = selectedShape,
        options = shapeOptions,
        optionLabel = { if (useChinese) it.labelZh else it.labelEn },
        onSelect = { onIconChange(it.id) },
        label = localizedText("Icon", "图标"),
        isSameValue = { a, b -> a.id.equals(b.id, ignoreCase = true) },
        leadingContent = { option -> ServerBotAvatar(option.id, previewFill, 22.dp) },
        modifier = Modifier.fillMaxWidth(),
    )

    DropdownSelectorField(
        selectedValue = selectedColor,
        options = colorOptions,
        optionLabel = { option ->
            val name = if (useChinese) option.labelZh else option.labelEn
            if (name.equals(option.hex, ignoreCase = true)) option.hex else "$name (${option.hex})"
        },
        onSelect = { onColorChange(it.hex) },
        label = localizedText("Color", "颜色"),
        isSameValue = { a, b -> a.hex.equals(b.hex, ignoreCase = true) },
        leadingContent = { option ->
            Box(
                Modifier
                    .size(18.dp)
                    .clip(CircleShape)
                    .background(option.hex.toComposeColor() ?: previewFill),
            )
        },
        modifier = Modifier.fillMaxWidth(),
    )
}
