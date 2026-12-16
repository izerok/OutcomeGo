@file:OptIn(androidx.compose.material3.ExperimentalMaterial3Api::class)

package com.outcomego.features

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectHorizontalDragGestures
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
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.filled.KeyboardArrowUp
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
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
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.outcomego.android.ui.designsystem.GlassTier
import com.outcomego.android.ui.designsystem.SpatialAmbientCanvas
import com.outcomego.android.ui.designsystem.SpatialGlassTextField
import com.outcomego.android.ui.designsystem.SpatialIconOrb
import com.outcomego.android.ui.designsystem.SpatialPrimaryButton
import com.outcomego.android.ui.designsystem.SpatialRadii
import com.outcomego.android.ui.designsystem.SpatialSecondaryButton
import com.outcomego.android.ui.designsystem.SpatialSpacing
import com.outcomego.android.ui.designsystem.SpatialTheme
import com.outcomego.mobile.network.ProviderSnapshot
import com.outcomego.mobile.network.ProviderState
import com.outcomego.platform.UpdateIndicatorState
import kotlinx.coroutines.launch
import kotlinx.coroutines.CancellationException

enum class SettingsServerEntry {
    AI_MODEL,
    IMAGE_GENERATION,
    TOKEN_USAGE,
    REALTIME_VOICE,
    WEB_PROVIDERS,
}

/**
 * Pure policy mapping controlling which Server settings entries are visible in personal vs
 * enterprise spaces. Enterprise spaces strictly hide AI model and image generation settings
 * and expose the read-only personal Token usage view instead.
 */
fun visibleServerSettingsEntries(isEnterpriseSpace: Boolean): List<SettingsServerEntry> =
    if (isEnterpriseSpace) {
        listOf(
            SettingsServerEntry.TOKEN_USAGE,
            SettingsServerEntry.REALTIME_VOICE,
            SettingsServerEntry.WEB_PROVIDERS,
        )
    } else {
        listOf(
            SettingsServerEntry.AI_MODEL,
            SettingsServerEntry.IMAGE_GENERATION,
            SettingsServerEntry.REALTIME_VOICE,
            SettingsServerEntry.WEB_PROVIDERS,
        )
    }

data class EnterpriseTokenUsageDisplay(
    val totalTokensText: String,
    val inputTokensText: String,
    val outputTokensText: String,
    val windowLabelText: String,
    val updatedAtText: String,
    val statusNotice: String?,
)

/**
 * Formats a sanitized read-only enterprise token usage view for display.
 * Missing, unknown, updating, or not_applicable values strictly display "Unknown"/"未知" and never "0".
 */
fun formatEnterpriseTokenUsageDisplay(
    view: com.outcomego.mobile.core.PersonalEnterpriseTokenUsageView,
    useChinese: Boolean,
): EnterpriseTokenUsageDisplay {
    val unknown = if (useChinese) "未知" else "Unknown"
    val formatter = java.text.NumberFormat.getIntegerInstance(
        if (useChinese) java.util.Locale.SIMPLIFIED_CHINESE else java.util.Locale.US,
    )
    fun formatCount(count: Long?): String =
        if (view.status == "ready" && count != null) formatter.format(count) else unknown

    val statusNotice = when (view.status) {
        "updating" -> if (useChinese) "统计更新中，当前显示为未知。" else "Usage statistics are updating; values are currently unknown."
        "not_applicable" -> if (useChinese) "当前统计口径不适用，显示为未知。" else "Token usage is not applicable for this period."
        "unknown" -> if (useChinese) "用量统计暂不可用，显示为未知。" else "Token usage statistics are currently unavailable."
        else -> null
    }
    val windowText = when (view.windowLabel) {
        "current_period" -> if (useChinese) "当前统计周期" else "Current period"
        "current_month" -> if (useChinese) "本月" else "Current month"
        else -> view.windowLabel
    }
    return EnterpriseTokenUsageDisplay(
        totalTokensText = formatCount(view.totalTokens),
        inputTokensText = formatCount(view.inputTokens),
        outputTokensText = formatCount(view.outputTokens),
        windowLabelText = windowText,
        updatedAtText = view.updatedAt ?: unknown,
        statusNotice = statusNotice,
    )
}

@Composable
fun SettingsScreen(
    settings: AppSettings,
    streamBotReplies: suspend (Boolean?) -> Boolean?,
    accountName: String,
    server: String,
    isEnterpriseSpace: Boolean = false,
    enterpriseName: String? = null,
    networkSharing: ProviderSnapshot,
    onToggleNetworkSharing: (Boolean) -> Unit,
    onNetworkSharingDetails: () -> Unit,
    androidVersion: String,
    serverVersion: String?,
    updateIndicator: UpdateIndicatorState,
    onUpdates: () -> Unit,
    onChange: (AppSettings) -> Unit,
    onSignOut: () -> Unit,
    onBack: () -> Unit,
    onProviders: () -> Unit,
    onTokenUsage: () -> Unit = {},
    onRealtimeVoice: () -> Unit,
    onWebProviders: () -> Unit,
    onImageGeneration: () -> Unit,
    onOutbox: () -> Unit,
    onAccount: () -> Unit,
    onPlugins: () -> Unit,
    onSidebar: () -> Unit,
    /** True when this server offers calendar subscriptions; an older server keeps the entry hidden. */
    calendarSupported: suspend () -> Boolean = { false },
    onCalendar: () -> Unit = {},
) {
    val haptic = LocalAppHaptics.current
    val settingsScope = rememberCoroutineScope()
    var calendarAvailable by remember(server) { mutableStateOf(false) }
    LaunchedEffect(server) { calendarAvailable = calendarSupported() }
    var confirmSignOut by remember { mutableStateOf(false) }
    var streamEnabled by remember(server) { mutableStateOf<Boolean?>(null) }
    var streamSettingBusy by remember(server) { mutableStateOf(false) }
    var streamSettingError by remember(server) { mutableStateOf(false) }
    suspend fun updateStreamSetting(enabled: Boolean?) {
        if (streamSettingBusy) return
        streamSettingBusy = true
        try {
            streamEnabled = streamBotReplies(enabled)
            streamSettingError = false
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: Exception) {
            streamSettingError = true
        } finally {
            streamSettingBusy = false
        }
    }
    LaunchedEffect(server) { updateStreamSetting(null) }
    val language = settings.language
    val text: (String, String) -> String = { english, chinese ->
        if (language == AppSettings.Language.Chinese) chinese else english
    }

    SpatialAmbientCanvas {
        Column(Modifier.fillMaxSize()) {
            SettingsHeader(
                title = text("Settings", "设置"),
                subtitle = text("Application preferences", "应用偏好"),
                backLabel = text("Back", "返回"),
                onBack = onBack,
            )
            LazyColumn(
                Modifier
                    .weight(1f)
                    .fillMaxWidth()
                    .navigationBarsPadding()
                    .pointerInput(haptic) {
                        // Mirror the way settings opens: dragging it back to the left closes it.
                        val trigger = 72.dp.toPx()
                        var total = 0f
                        var fired = false
                        detectHorizontalDragGestures(onDragStart = { total = 0f; fired = false }) { _, delta ->
                            total += delta
                            if (!fired && total <= -trigger) {
                                fired = true
                                haptic.play(HapticEffect.Medium)
                                onBack()
                            }
                        }
                    }
                    .padding(horizontal = SpatialSpacing.md),
                verticalArrangement = Arrangement.spacedBy(16.dp),
                contentPadding = PaddingValues(top = 8.dp, bottom = 32.dp),
            ) {
                item {
                    val spaceConnectedLabel = if (isEnterpriseSpace) {
                        val org = enterpriseName?.takeIf(String::isNotBlank)
                        if (org != null) text("Enterprise · $org", "企业空间 · $org")
                        else text("Enterprise space", "企业空间")
                    } else {
                        text("Personal space · Connected", "个人空间 · 已连接")
                    }
                    SettingsGroup {
                        AccountSettingsRow(
                            accountName = accountName,
                            server = server,
                            connectedLabel = spaceConnectedLabel,
                            onClick = onAccount,
                        )
                    }
                }

                item { SettingsSectionTitle(text("Appearance", "外观")) }
                item {
                    SettingsGroup {
                        SettingsRow(
                            text("Theme", "主题"),
                            text("Choose the app theme", "选择应用主题"),
                            inline = false,
                        ) {
                            SettingsSegmented(
                                choices = AppSettings.Appearance.entries,
                                selected = settings.appearance,
                                label = { choice ->
                                    when (choice) {
                                        AppSettings.Appearance.System -> text("System", "系统")
                                        AppSettings.Appearance.Light -> text("Light", "浅色")
                                        AppSettings.Appearance.Dark -> text("Dark", "深色")
                                    }
                                },
                                onSelected = { onChange(settings.copy(appearance = it)) },
                            )
                        }
                        SettingsDivider()
                        SettingsRow(
                            text("Accent", "强调色"),
                            text("Choose the interface accent", "选择界面强调色"),
                            inline = false,
                        ) {
                            SettingsSegmented(
                                choices = AppSettings.Accent.entries,
                                selected = settings.accent,
                                label = { choice ->
                                    when (choice) {
                                        AppSettings.Accent.Black -> text("Black", "黑色")
                                        AppSettings.Accent.Blue -> text("Blue", "蓝色")
                                        AppSettings.Accent.Purple -> text("Purple", "紫色")
                                        AppSettings.Accent.Green -> text("Green", "绿色")
                                    }
                                },
                                onSelected = { onChange(settings.copy(accent = it)) },
                            )
                        }
                        SettingsDivider()
                        SettingsToggleRow(
                            text("App haptics", "应用触感反馈"),
                            text("Vibrate for important interactions", "重要交互时提供震动反馈"),
                            settings.haptics,
                        ) {
                            onChange(settings.copy(haptics = it))
                            if (it) haptic.play(HapticEffect.Selection)
                        }
                    }
                }

                item { SettingsSectionTitle(text("Language", "语言")) }
                item {
                    SettingsGroup {
                        SettingsRow(
                            text("Interface language", "界面语言"),
                            text("Choose the language used by settings", "选择设置页面使用的语言"),
                            inline = false,
                        ) {
                            SettingsSegmented(
                                choices = AppSettings.Language.entries,
                                selected = language,
                                label = { choice -> if (choice == AppSettings.Language.Chinese) "中文" else "English" },
                                onSelected = { onChange(settings.copy(language = it)) },
                            )
                        }
                    }
                }

                item { SettingsSectionTitle(text("Preferences", "偏好设置")) }
                item {
                    SettingsGroup {
                        SettingsRow(
                            text("Time zone", "时区"),
                            text("Used for routines and timestamps", "用于例行任务和时间戳"),
                            inline = false,
                        ) {
                            SearchableTimeZoneSelector(
                                selectedTimeZone = settings.timeZone,
                                overrideTimeZone = settings.overrideTimeZone,
                                detectedTimeZone = settings.detectedTimeZone,
                                includeAutoDetect = true,
                                useChinese = settings.language == AppSettings.Language.Chinese,
                                style = SelectorFieldStyle.Settings,
                                onSelectTimeZone = { zone, override ->
                                    onChange(settings.copy(timeZone = zone, overrideTimeZone = override))
                                },
                            )
                        }
                    }
                }

                item {
                    SettingsGroup {
                        SettingsActionRow(
                            text("Plugins", "插件"),
                            text("Tools and skills for OutcomeGo", "OutcomeGo 的工具和技能"),
                            onPlugins,
                        )
                    }
                }

                if (calendarAvailable) item {
                    SettingsGroup {
                        SettingsActionRow(
                            text("Calendar", "日历"),
                            text("Subscriptions and sync accounts for calendar apps", "供日历应用使用的订阅和同步账号"),
                            onCalendar,
                        )
                    }
                }

                item { SettingsSectionTitle(text("Server", "服务器")) }
                item {
                    val entries = remember(isEnterpriseSpace) {
                        visibleServerSettingsEntries(isEnterpriseSpace)
                    }
                    SettingsGroup {
                        entries.forEachIndexed { index, entry ->
                            if (index > 0) SettingsDivider()
                            when (entry) {
                                SettingsServerEntry.AI_MODEL -> SettingsActionRow(
                                    text("AI model", "AI 模型"),
                                    text("AI provider and model for all bots", "所有 Bot 使用的服务商和模型"),
                                    onProviders,
                                )
                                SettingsServerEntry.IMAGE_GENERATION -> SettingsActionRow(
                                    text("Image generation", "图片生成"),
                                    text("Manage generation and editing models", "管理生图和改图模型"),
                                    onImageGeneration,
                                )
                                SettingsServerEntry.TOKEN_USAGE -> SettingsActionRow(
                                    text("Token usage", "Token 用量"),
                                    text("Read-only personal token usage in this enterprise", "查看本人在当前企业的只读 Token 用量"),
                                    onTokenUsage,
                                )
                                SettingsServerEntry.REALTIME_VOICE -> SettingsActionRow(
                                    text("Realtime voice", "实时语音"),
                                    text("Live Bot conversations", "实时 Bot 对话"),
                                    onRealtimeVoice,
                                )
                                SettingsServerEntry.WEB_PROVIDERS -> SettingsActionRow(
                                    text("Providers", "服务商"),
                                    text("Web search and page fetching", "网络搜索和网页抓取"),
                                    onWebProviders,
                                )
                            }
                        }
                    }
                }

                item { SettingsSectionTitle(text("Updates", "更新")) }
                item {
                    SettingsGroup {
                        UpdatesSettingsEntryRow(
                            title = text("App and server updates", "应用与服务端更新"),
                            description = updateIndicator.settingsSummary(
                                currentAppVersion = androidVersion,
                                currentServerVersion = serverVersion,
                                useChinese = language == AppSettings.Language.Chinese,
                            ),
                            badgeLabel = if (updateIndicator.hasAnyUpdate) {
                                updateIndicator.badgeLabel(language == AppSettings.Language.Chinese)
                            } else {
                                null
                            },
                            isUpdating = updateIndicator.isUpdating,
                            onClick = onUpdates,
                        )
                    }
                }

                item { SettingsSectionTitle(text("Bot", "Bot")) }
                item {
                    SettingsGroup {
                        val notificationsEnabled = settings.notifications.messages ||
                            settings.notifications.mentions ||
                            settings.notifications.routineRuns
                        SettingsToggleRow(
                            text("Bot notifications", "Bot 通知"),
                            text("Notify about activity from this server", "接收此服务器的活动通知"),
                            notificationsEnabled,
                        ) {
                            onChange(settings.copy(notifications = NotificationPreferences(it, it, it)))
                        }
                        SettingsDivider()
                        SettingsRow(text("Stream bot replies", "流式显示 Bot 回复"), "") {
                            Switch(
                                checked = streamEnabled == true,
                                enabled = streamEnabled != null && !streamSettingBusy,
                                onCheckedChange = { enabled ->
                                    settingsScope.launch { updateStreamSetting(enabled) }
                                },
                            )
                        }
                        if (streamSettingError) {
                            Box(
                                Modifier
                                    .fillMaxWidth()
                                    .padding(start = 18.dp, end = 18.dp, bottom = 8.dp),
                            ) {
                                TextButton(onClick = { settingsScope.launch { updateStreamSetting(null) } }) {
                                    Text(text("Try again", "重试"))
                                }
                            }
                        }
                    }
                }

                item { SettingsSectionTitle(text("Connections", "连接")) }
                item {
                    SettingsGroup {
                        val sharing = networkSharing.state != ProviderState.STOPPED
                        val status = when (networkSharing.state) {
                            ProviderState.READY -> text("Sharing is active", "共享已开启")
                            ProviderState.CONNECTING,
                            ProviderState.ENROLLING,
                            ProviderState.RECONNECTING -> text("Connecting…", "正在连接…")
                            ProviderState.UNAVAILABLE -> text("Temporarily unavailable", "暂时不可用")
                            ProviderState.REVOKED -> text("Authorization revoked", "授权已撤销")
                            ProviderState.FAILED -> text("Needs attention", "需要处理")
                            else -> text(
                                "Allow this device to provide public network access",
                                "允许此设备提供公共网络出口",
                            )
                        }
                        SettingsToggleRow(
                            text("Network sharing", "网络共享"),
                            status,
                            sharing,
                            onToggleNetworkSharing,
                        )
                        SettingsDivider()
                        SettingsActionRow(
                            text("Cloud computer egress", "云端电脑出口"),
                            text("View route, proxy address, traffic, and speed", "查看路由、代理地址、流量和速度"),
                            onNetworkSharingDetails,
                        )
                        SettingsDivider()
                        SettingsActionRow(
                            text("Message outbox", "消息发件箱"),
                            text("Retry messages that could not be delivered", "重试无法投递的消息"),
                            onOutbox,
                        )
                        SettingsDivider()
                        SettingsActionRow(
                            text("Account and spaces", "账户与空间"),
                            text("View user info and switch spaces", "查看用户信息并切换空间"),
                            onAccount,
                        )
                        SettingsDivider()
                        SettingsActionRow(
                            text("Organize conversations", "整理会话"),
                            text("Rename sections and manage hidden conversations", "重命名分区并管理隐藏会话"),
                            onSidebar,
                        )
                    }
                }

                item {
                    SettingsGroup {
                        Box(
                            Modifier
                                .fillMaxWidth()
                                .clickable {
                                    haptic.play(HapticEffect.Light)
                                    confirmSignOut = true
                                }
                                .padding(vertical = 15.dp),
                            contentAlignment = Alignment.Center,
                        ) {
                            Text(
                                text("Sign out", "退出登录"),
                                color = SpatialTheme.colors.danger,
                                fontWeight = FontWeight.Medium,
                            )
                        }
                    }
                }
            }
        }
    }

    if (confirmSignOut) {
        AlertDialog(
            onDismissRequest = { confirmSignOut = false },
            containerColor = SpatialTheme.colors.glassOverlay,
            title = { Text(text("Sign out?", "退出登录？")) },
            text = { Text(text("You will need to sign in again to use this server.", "你需要重新登录才能使用此服务器。")) },
            confirmButton = {
                TextButton(onClick = { confirmSignOut = false; onSignOut() }) {
                    Text(text("Sign out", "退出登录"), color = SpatialTheme.colors.danger)
                }
            },
            dismissButton = {
                TextButton(onClick = { confirmSignOut = false }) { Text(text("Cancel", "取消")) }
            },
        )
    }
}

@Composable
internal fun SettingsHeader(
    title: String,
    subtitle: String,
    backLabel: String,
    onBack: () -> Unit,
    trailing: (@Composable () -> Unit)? = null,
) {
    Row(
        Modifier
            .fillMaxWidth()
            .statusBarsPadding()
            .padding(horizontal = SpatialSpacing.md, vertical = SpatialSpacing.sm),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(SpatialSpacing.sm),
    ) {
        SpatialIconOrb(
            icon = Icons.AutoMirrored.Filled.ArrowBack,
            contentDescription = backLabel,
            onClick = onBack,
            size = 42.dp,
            tier = GlassTier.Subtle,
        )
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(
                title,
                style = MaterialTheme.typography.headlineSmall,
                color = SpatialTheme.colors.textPrimary,
            )
            Text(
                subtitle,
                style = MaterialTheme.typography.bodySmall,
                color = SpatialTheme.colors.textSecondary,
            )
        }
        trailing?.invoke()
    }
}

@Composable
private fun AccountSettingsRow(
    accountName: String,
    server: String,
    connectedLabel: String,
    onClick: () -> Unit,
) {
    val haptic = LocalAppHaptics.current
    Row(
        Modifier
            .fillMaxWidth()
            .clickable {
                haptic.play(HapticEffect.Light)
                onClick()
            }
            .padding(horizontal = 18.dp, vertical = 16.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        Box(
            Modifier
                .size(44.dp)
                .clip(CircleShape)
                .background(MaterialTheme.colorScheme.primary),
            contentAlignment = Alignment.Center,
        ) {
            Text(
                accountName.take(1).uppercase().ifBlank { "O" },
                color = MaterialTheme.colorScheme.onPrimary,
                style = MaterialTheme.typography.titleMedium,
                fontWeight = FontWeight.SemiBold,
            )
        }
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(
                accountName.ifBlank { "OutcomeGo" },
                style = MaterialTheme.typography.titleMedium,
                fontWeight = FontWeight.SemiBold,
                color = SpatialTheme.colors.textPrimary,
            )
            Text(
                server,
                fontSize = 13.sp,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                color = SpatialTheme.colors.textSecondary,
            )
            Text(
                connectedLabel,
                fontSize = 12.sp,
                color = MaterialTheme.colorScheme.tertiary,
                fontWeight = FontWeight.Medium,
            )
        }
        Icon(
            Icons.AutoMirrored.Filled.KeyboardArrowRight,
            contentDescription = null,
            tint = SpatialTheme.colors.textTertiary,
        )
    }
}

@Composable
private fun UpdatesSettingsEntryRow(
    title: String,
    description: String,
    badgeLabel: String?,
    isUpdating: Boolean,
    onClick: () -> Unit,
) {
    val haptic = LocalAppHaptics.current
    val colors = SpatialTheme.colors
    Row(
        Modifier
            .fillMaxWidth()
            .clickable {
                haptic.play(HapticEffect.Light)
                onClick()
            }
            .padding(horizontal = 18.dp, vertical = 14.dp),
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        SettingsRowText(title, description, Modifier.weight(1f))
        if (badgeLabel != null) {
            val badgeTint = if (isUpdating) colors.accent else colors.danger
            Row(
                Modifier
                    .clip(RoundedCornerShape(SpatialRadii.pill))
                    .background(badgeTint.copy(alpha = 0.14f))
                    .padding(horizontal = 8.dp, vertical = 3.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(5.dp),
            ) {
                Box(
                    Modifier
                        .size(6.dp)
                        .clip(CircleShape)
                        .background(badgeTint),
                )
                Text(
                    text = badgeLabel,
                    fontSize = 11.sp,
                    fontWeight = FontWeight.SemiBold,
                    color = badgeTint,
                )
            }
        }
        Icon(
            Icons.AutoMirrored.Filled.KeyboardArrowRight,
            contentDescription = null,
            tint = colors.textTertiary,
        )
    }
}

@Composable
fun ProviderSettingsScreen(
    state: FeatureLoadState<List<ProviderConnection>>,
    onRetry: () -> Unit,
    onBack: () -> Unit,
    language: AppSettings.Language,
    onConnect: (ProviderConnection, String?) -> Unit,
    onDisconnect: (ProviderConnection) -> Unit,
    onRemove: (ProviderConnection) -> Unit,
    loadPresets: suspend () -> Result<List<ProviderPreset>>,
    onAdd: suspend (ProviderPreset?, String, String, ProviderProtocol, String?) -> Result<String>,
    onModelChange: (ProviderConnection, String) -> Unit,
    onReasoningChange: (ProviderConnection, String) -> Unit,
    usagePeriod: com.outcomego.mobile.core.PersonalUsagePeriod = com.outcomego.mobile.core.PersonalUsagePeriod.LAST_30_DAYS,
    usageState: FeatureLoadState<com.outcomego.mobile.core.PersonalTokenUsageDetailsView>? = null,
    usageUnsupported: Boolean = false,
    onUsagePeriodChange: (com.outcomego.mobile.core.PersonalUsagePeriod) -> Unit = {},
    onUsageRefresh: () -> Unit = {},
    onOpenUsageDetails: () -> Unit = {},
) {
    var pendingDisconnect by remember { mutableStateOf<ProviderConnection?>(null) }
    var pendingRemove by remember { mutableStateOf<ProviderConnection?>(null) }
    var adding by remember { mutableStateOf(false) }
    val text: (String, String) -> String = { english, chinese -> if (language == AppSettings.Language.Chinese) chinese else english }
    FeaturePage(text("AI model", "AI 模型"), onBack = onBack, settingsStyle = true) {
        LoadStateContent(state, onRetry) { providers ->
            LazyColumn(
                Modifier.fillMaxSize().padding(horizontal = SpatialSpacing.md),
                verticalArrangement = Arrangement.spacedBy(12.dp),
                contentPadding = PaddingValues(top = 12.dp, bottom = 28.dp),
            ) {
                item { SettingsSectionTitle(text("Choose the provider and model used by bots.", "选择 Bot 使用的服务商和模型。")) }
                if (usageState != null) {
                    item {
                        PersonalTokenUsageCard(
                            period = usagePeriod,
                            state = usageState,
                            unsupported = usageUnsupported,
                            language = language,
                            onPeriodChange = onUsagePeriodChange,
                            onRefresh = onUsageRefresh,
                            onViewDetails = onOpenUsageDetails,
                        )
                    }
                }
                items(providers, key = { it.id }) { provider ->
                    SettingsGroup {
                        Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                            Row(verticalAlignment = Alignment.CenterVertically) {
                                ProviderIcon(provider.icon)
                                Spacer(Modifier.width(10.dp))
                                Text(
                                    if (provider.isPoweredByPi) "${provider.name} · Pi Agent" else provider.name,
                                    Modifier.weight(1f),
                                    fontWeight = FontWeight.SemiBold,
                                    color = SpatialTheme.colors.textPrimary,
                                )
                                Text(
                                    if (provider.connected) text("Connected", "已连接") else text("Disconnected", "未连接"),
                                    style = MaterialTheme.typography.labelMedium,
                                    color = if (provider.connected) MaterialTheme.colorScheme.tertiary else SpatialTheme.colors.textSecondary,
                                )
                            }
                            if (provider.isPoweredByPi) {
                                Text(
                                    text(
                                        "Provided by the built-in Pi Agent, not OutcomeGo.",
                                        "此订阅登录与调用能力由内置 Pi Agent 提供，并非 OutcomeGo 官方服务。",
                                    ),
                                    style = MaterialTheme.typography.bodySmall,
                                    color = SpatialTheme.colors.textSecondary,
                                )
                            }
                            provider.authNotices.forEach { notice ->
                                val linkSuffix = notice.links.joinToString(" ") { "${it.label}: ${it.url}" }
                                Text(
                                    if (linkSuffix.isBlank()) notice.message else "${notice.message} $linkSuffix",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = SpatialTheme.colors.textSecondary,
                                )
                            }
                            provider.error?.let { Text(it, color = SpatialTheme.colors.danger, style = MaterialTheme.typography.bodySmall) }
                            if (!provider.connected) {
                                if (provider.authMode == AuthMode.ApiKey) {
                                    var apiKey by remember(provider.id) { mutableStateOf("") }
                                    SpatialGlassTextField(
                                        value = apiKey,
                                        onValueChange = { apiKey = it },
                                        label = if (provider.apiKeySaved) text("Replace API key", "替换 API 密钥") else text("API key", "API 密钥"),
                                        visualTransformation = PasswordVisualTransformation(),
                                        modifier = Modifier.fillMaxWidth(),
                                        singleLine = true,
                                    )
                                    SpatialPrimaryButton(
                                        label = text("Save and connect", "保存并连接"),
                                        onClick = {
                                            onConnect(provider.copy(apiKeySaved = true), apiKey.takeIf { it.isNotBlank() })
                                            apiKey = ""
                                        },
                                        enabled = apiKey.isNotBlank() || provider.apiKeySaved,
                                    )
                                } else {
                                    SpatialPrimaryButton(
                                        label = if (provider.authMode == AuthMode.OAuth) text("Connect with OAuth", "使用 OAuth 连接") else text("Connect", "连接"),
                                        onClick = { onConnect(provider, null) },
                                    )
                                }
                            } else {
                                SettingsRow(text("Model", "模型"), text("Used by this provider", "此服务商使用的模型"), inline = false) {
                                    ChoiceChips(provider.models, provider.selectedModel ?: provider.models.firstOrNull().orEmpty(), { it }) {
                                        onModelChange(provider, it)
                                    }
                                }
                                SettingsRow(text("Reasoning", "推理强度"), text("How much effort the model uses", "模型使用的推理强度"), inline = false) {
                                    ChoiceChips(provider.reasoningLevels, provider.selectedReasoning ?: provider.reasoningLevels.firstOrNull().orEmpty(), { it }) {
                                        onReasoningChange(provider, it)
                                    }
                                }
                                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                    if (provider.custom) {
                                        TextButton(onClick = { pendingRemove = provider }) {
                                            Text(text("Remove", "移除"), color = SpatialTheme.colors.danger)
                                        }
                                    }
                                    TextButton(onClick = { pendingDisconnect = provider }) {
                                        Text(text("Disconnect", "断开连接"), color = SpatialTheme.colors.danger)
                                    }
                                }
                            }
                        }
                    }
                }
                item {
                    SpatialSecondaryButton(
                        label = text("Add provider", "添加服务商"),
                        onClick = { adding = true },
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
            }
        }
        pendingDisconnect?.let { provider ->
            AlertDialog(
                onDismissRequest = { pendingDisconnect = null },
                containerColor = SpatialTheme.colors.glassOverlay,
                title = { Text(text("Disconnect ${provider.name}?", "断开 ${provider.name}？")) },
                text = { Text(text("The server will remove this provider connection and its selected model.", "服务器将移除此服务商连接及其已选模型。")) },
                confirmButton = {
                    TextButton(onClick = { pendingDisconnect = null; onDisconnect(provider) }) {
                        Text(text("Disconnect", "断开连接"), color = SpatialTheme.colors.danger)
                    }
                },
                dismissButton = {
                    TextButton(onClick = { pendingDisconnect = null }) { Text(text("Cancel", "取消")) }
                },
            )
        }
        pendingRemove?.let { provider ->
            AlertDialog(
                onDismissRequest = { pendingRemove = null },
                containerColor = SpatialTheme.colors.glassOverlay,
                title = { Text(text("Remove ${provider.name}?", "移除 ${provider.name}？")) },
                text = { Text(text("Its address and key are deleted from your server.", "它的地址和密钥会从你的服务器上删除。")) },
                confirmButton = {
                    TextButton(onClick = { pendingRemove = null; onRemove(provider) }) {
                        Text(text("Remove", "移除"), color = SpatialTheme.colors.danger)
                    }
                },
                dismissButton = {
                    TextButton(onClick = { pendingRemove = null }) { Text(text("Cancel", "取消")) }
                },
            )
        }
        if (adding) AddProviderSheet(text = text, loadPresets = loadPresets, onAdd = onAdd, onDismiss = { adding = false })
    }
}

private val providerGroups = listOf(
    "vendor" to ("Model makers" to "模型厂商"),
    "cloud" to ("Cloud platforms" to "云平台"),
    "relay" to ("Hosts and gateways" to "托管与网关"),
    "local" to ("On this server" to "在此服务器上"),
)

/** Adds a provider over a standard protocol. The server keeps the key and removes the provider again if the key is refused. */
@Composable
private fun AddProviderSheet(
    text: (String, String) -> String,
    loadPresets: suspend () -> Result<List<ProviderPreset>>,
    onAdd: suspend (ProviderPreset?, String, String, ProviderProtocol, String?) -> Result<String>,
    onDismiss: () -> Unit,
) {
    val scope = rememberCoroutineScope()
    val uriHandler = LocalUriHandler.current
    var presets by remember { mutableStateOf<List<ProviderPreset>>(emptyList()) }
    var loadError by remember { mutableStateOf<String?>(null) }
    var preset by remember { mutableStateOf<ProviderPreset?>(null) }
    var protocol by remember { mutableStateOf(ProviderProtocol.OpenAiChat) }
    var name by remember { mutableStateOf("") }
    var baseUrl by remember { mutableStateOf("") }
    var apiKey by remember { mutableStateOf("") }
    var failure by remember { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf(false) }
    var serviceMenu by remember { mutableStateOf(false) }
    var protocolMenu by remember { mutableStateOf(false) }
    LaunchedEffect(Unit) {
        loadPresets().onSuccess { presets = it }.onFailure { loadError = it.message ?: text("Could not load the provider list", "无法加载服务商列表") }
    }
    // The key field is shown unless the server never takes one; an optional key may stay empty.
    val showsKey = preset?.noKey != true
    val withoutKey = !showsKey || (preset?.keyOptional == true && apiKey.isBlank())
    val protocols = preset?.protocols ?: ProviderProtocol.values().toList()
    val ready = name.isNotBlank() && baseUrl.isNotBlank() && (withoutKey || apiKey.isNotBlank())
    fun pick(next: ProviderPreset?) {
        preset = next
        failure = null
        if (next != null) {
            protocol = next.defaultProtocol
            name = next.name
            baseUrl = next.baseUrl(protocol)
        }
    }
    ModalBottomSheet(
        onDismissRequest = { if (!busy) onDismiss() },
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        containerColor = SpatialTheme.colors.glassOverlay,
        shape = RoundedCornerShape(topStart = SpatialRadii.xl, topEnd = SpatialRadii.xl),
    ) {
        Column(
            Modifier
                .fillMaxWidth()
                .padding(horizontal = 20.dp)
                .padding(bottom = 20.dp)
                .imePadding()
                .navigationBarsPadding()
                .verticalScroll(rememberScrollState()),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Text(text("Add provider", "添加服务商"), style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.SemiBold, color = SpatialTheme.colors.textPrimary)
            Text(
                text("Connect any service that speaks OpenAI Chat, OpenAI Responses or Anthropic Messages. The key stays on your server.", "连接任何支持 OpenAI Chat、OpenAI Responses 或 Anthropic Messages 的服务。密钥只保存在你的服务器上。"),
                fontSize = 13.sp,
                color = SpatialTheme.colors.textSecondary,
            )
            Box {
                SelectorTriggerField(
                    value = preset?.name ?: text("Custom endpoint", "自定义地址"),
                    onClick = { if (!busy) serviceMenu = true },
                    enabled = !busy,
                    style = SelectorFieldStyle.Settings,
                    leadingContent = { ProviderIcon(preset?.icon ?: protocol.genericIcon, 18.dp) },
                )
                DropdownMenu(
                    expanded = serviceMenu,
                    onDismissRequest = { serviceMenu = false },
                    containerColor = SpatialTheme.colors.glassOverlay,
                    modifier = Modifier.heightIn(max = 420.dp),
                ) {
                    DropdownMenuItem(
                        leadingIcon = { ProviderIcon(protocol.genericIcon, 18.dp) },
                        text = { Text(text("Custom endpoint", "自定义地址")) },
                        onClick = { serviceMenu = false; pick(null) },
                    )
                    providerGroups.forEach { (group, titles) ->
                        val members = presets.filter { it.group == group }
                        if (members.isNotEmpty()) {
                            Text(
                                text(titles.first, titles.second),
                                Modifier.padding(horizontal = 16.dp, vertical = 6.dp),
                                fontSize = 12.sp,
                                color = SpatialTheme.colors.textSecondary,
                            )
                            members.forEach { member ->
                                DropdownMenuItem(
                                    leadingIcon = { ProviderIcon(member.icon, 18.dp) },
                                    text = { Text(member.name) },
                                    onClick = { serviceMenu = false; pick(member) },
                                )
                            }
                        }
                    }
                }
            }
            loadError?.let { Text(it, color = SpatialTheme.colors.danger, fontSize = 13.sp) }
            Box {
                SelectorTriggerField(
                    value = protocol.label,
                    onClick = { if (!busy && protocols.size > 1) protocolMenu = true },
                    enabled = !busy && protocols.size > 1,
                    style = SelectorFieldStyle.Settings,
                )
                DropdownMenu(
                    expanded = protocolMenu,
                    onDismissRequest = { protocolMenu = false },
                    containerColor = SpatialTheme.colors.glassOverlay,
                ) {
                    protocols.forEach { option ->
                        DropdownMenuItem(
                            text = { Text(option.label) },
                            onClick = {
                                protocolMenu = false
                                protocol = option
                                // A vendor documents an address per protocol; a typed address stays as it is.
                                preset?.takeIf { it.endpoints.containsKey(option.wire) }?.let { baseUrl = it.baseUrl(option) }
                            },
                        )
                    }
                }
            }
            SpatialGlassTextField(
                value = name,
                onValueChange = { name = it },
                label = text("Name", "名称"),
                enabled = !busy,
                singleLine = true,
                modifier = Modifier.fillMaxWidth(),
            )
            SpatialGlassTextField(
                value = baseUrl,
                onValueChange = { baseUrl = it },
                label = text("API base URL", "API 基础地址"),
                enabled = !busy,
                singleLine = true,
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri),
                modifier = Modifier.fillMaxWidth(),
            )
            if (showsKey) {
                SpatialGlassTextField(
                    value = apiKey,
                    onValueChange = { apiKey = it },
                    label = if (preset?.keyOptional == true) text("API key (optional)", "API 密钥（可选）") else text("API key", "API 密钥"),
                    enabled = !busy,
                    singleLine = true,
                    visualTransformation = PasswordVisualTransformation(),
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password),
                    modifier = Modifier.fillMaxWidth(),
                )
                preset?.keysUrl?.let { url ->
                    TextButton(onClick = { uriHandler.openUri(url) }) { Text(text("Get a key", "获取密钥")) }
                }
            }
            if (preset?.noKey == true || preset?.keyOptional == true) {
                preset?.note?.let { Text(it, fontSize = 13.sp, color = SpatialTheme.colors.textSecondary) }
            }
            failure?.let { Text(it, color = SpatialTheme.colors.danger, fontSize = 13.sp) }
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp, Alignment.End), verticalAlignment = Alignment.CenterVertically) {
                TextButton(onClick = onDismiss, enabled = !busy) { Text(text("Cancel", "取消")) }
                SpatialPrimaryButton(
                    label = if (busy) text("Checking the key…", "正在检查密钥…") else text("Add", "添加"),
                    enabled = ready && !busy,
                    loading = busy,
                    modifier = Modifier.weight(1f),
                    onClick = {
                        busy = true
                        failure = null
                        scope.launch {
                            onAdd(preset, name.trim(), baseUrl.trim(), protocol, if (withoutKey) null else apiKey.trim())
                                .onSuccess { onDismiss() }
                                .onFailure { failure = it.message ?: text("Could not add this provider", "无法添加此服务商") }
                            busy = false
                        }
                    },
                )
            }
        }
    }
}

/** Display-only mirror of the server's per-provider defaults, shown as placeholders for blank fields. */
private data class VoiceDefaults(val sttModel: String, val ttsModel: String, val voice: String, val language: String)

private val volcengineDefaults = VoiceDefaults("bigmodel", "", "zh_female_vv_uranus_bigtts", "zh-CN")
private val deepgramDefaults = VoiceDefaults("nova-3", "aura-2-thalia-en", "alloy", "en-US")
private val defaultManagedSttModels = listOf("sensevoice-small-int8", "whisper-large-v3-turbo-int8")
private val defaultManagedTtsModels = listOf("kokoro-multi-lang-v1_1")
private val defaultManagedTtsVoices = listOf(
    "zf_001", "zf_002", "zf_003", "zf_004",
    "zm_001", "zm_002", "zm_003", "zm_004",
    "af_heart", "af_bella", "am_adam",
)
private val voiceRouteKinds = listOf("volcengine", "deepgram", "compatible", "managed")
private val voiceSilencePresetOptions = listOf(500, 650, 900, 1500, 2500)

@Composable
fun EnterpriseTokenUsageScreen(
    state: FeatureLoadState<com.outcomego.mobile.core.PersonalEnterpriseTokenUsageView>,
    enterpriseName: String?,
    language: AppSettings.Language,
    onRefresh: () -> Unit,
    onBack: () -> Unit,
) {
    val isChinese = language == AppSettings.Language.Chinese
    val text: (String, String) -> String = { en, zh -> if (isChinese) zh else en }
    FeaturePage(
        title = text("Token usage", "Token 用量"),
        onBack = onBack,
        settingsStyle = true,
    ) {
        LoadStateContent(state, onRefresh) { loaded ->
            val display = remember(loaded, isChinese) {
                formatEnterpriseTokenUsageDisplay(loaded, isChinese)
            }
            LazyColumn(
                modifier = Modifier
                    .fillMaxSize()
                    .padding(horizontal = SpatialSpacing.md),
                verticalArrangement = Arrangement.spacedBy(12.dp),
                contentPadding = PaddingValues(top = 12.dp, bottom = 32.dp),
            ) {
                item {
                    SettingsGroup {
                        Column(
                            Modifier.padding(horizontal = 18.dp, vertical = 14.dp),
                            verticalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            Text(
                                text = enterpriseName?.takeIf(String::isNotBlank)?.let {
                                    text("Your usage in $it", "你在 $it 的个人用量")
                                } ?: text("Your enterprise token usage", "你在当前企业的个人 Token 用量"),
                                style = MaterialTheme.typography.titleMedium,
                                fontWeight = FontWeight.SemiBold,
                                color = SpatialTheme.colors.textPrimary,
                            )
                            Text(
                                text = text(
                                    "Models are managed centrally by your enterprise. Only your own read-only token totals in this enterprise are shown.",
                                    "模型由企业统一配置与管理，此处仅展示你本人在当前企业的只读 Token 用量。",
                                ),
                                style = MaterialTheme.typography.bodySmall,
                                color = SpatialTheme.colors.textSecondary,
                            )
                            display.statusNotice?.let { notice ->
                                Text(
                                    text = notice,
                                    style = MaterialTheme.typography.bodySmall,
                                    color = SpatialTheme.colors.accent,
                                )
                            }
                        }
                    }
                }
                item {
                    SettingsGroup {
                        SettingsRow(text("Total tokens", "Token 总量"), "") {
                            Text(
                                display.totalTokensText,
                                style = MaterialTheme.typography.titleMedium,
                                fontWeight = FontWeight.SemiBold,
                                color = SpatialTheme.colors.textPrimary,
                            )
                        }
                        SettingsDivider()
                        SettingsRow(text("Input tokens", "输入 Token"), "") {
                            Text(
                                display.inputTokensText,
                                style = MaterialTheme.typography.bodyLarge,
                                color = SpatialTheme.colors.textPrimary,
                            )
                        }
                        SettingsDivider()
                        SettingsRow(text("Output tokens", "输出 Token"), "") {
                            Text(
                                display.outputTokensText,
                                style = MaterialTheme.typography.bodyLarge,
                                color = SpatialTheme.colors.textPrimary,
                            )
                        }
                    }
                }
                item {
                    SettingsGroup {
                        SettingsRow(text("Time window", "统计口径"), "") {
                            Text(
                                display.windowLabelText,
                                style = MaterialTheme.typography.bodyMedium,
                                color = SpatialTheme.colors.textSecondary,
                            )
                        }
                        SettingsDivider()
                        SettingsRow(text("Last updated", "更新时间"), "") {
                            Text(
                                display.updatedAtText,
                                style = MaterialTheme.typography.bodySmall,
                                color = SpatialTheme.colors.textSecondary,
                            )
                        }
                    }
                }
                item {
                    SpatialSecondaryButton(
                        label = text("Refresh", "刷新"),
                        onClick = onRefresh,
                    )
                }
            }
        }
    }
}

@Composable
fun VoiceSettingsScreen(
    state: FeatureLoadState<VoiceSettings>,
    language: AppSettings.Language,
    isEnterpriseSpace: Boolean = false,
    onRetry: () -> Unit,
    onSave: (
        settings: VoiceSettings,
        volcengineApiKey: String?,
        deepgramApiKey: String?,
        removeVolcengineKey: Boolean,
        removeDeepgramKey: Boolean,
        compatibleSttApiKey: String?,
        compatibleTtsApiKey: String?,
        removeCompatibleSttKey: Boolean,
        removeCompatibleTtsKey: Boolean,
        clearRouting: Boolean,
    ) -> Unit,
    onBack: () -> Unit,
    checkBusy: String? = null,
    sttCheck: com.outcomego.mobile.core.VoiceCheckResult? = null,
    ttsCheck: com.outcomego.mobile.core.VoiceCheckResult? = null,
    previewPlaying: Boolean = false,
    previewError: String? = null,
    onCheckVoice: (stage: String, preview: Boolean) -> Unit = { _, _ -> },
    onStopPreview: () -> Unit = {},
    onClearCheckResults: () -> Unit = {},
    localModelsState: FeatureLoadState<com.outcomego.mobile.core.VoiceLocalModelsView?> = FeatureLoadState.Ready(null),
    localModelBusyId: String? = null,
    localModelError: String? = null,
    onRefreshLocalModels: () -> Unit = {},
    onLocalModelAction: (modelId: String, action: String) -> Unit = { _, _ -> },
    inputModePreference: String = com.outcomego.mobile.core.VOICE_INPUT_MODE_OPEN,
    onInputModePreferenceChange: (String) -> Unit = {},
) {
    val text: (String, String) -> String = { english, chinese -> if (language == AppSettings.Language.Chinese) chinese else english }
    FeaturePage(text("Realtime voice", "实时语音"), onBack = onBack, settingsStyle = true) {
        LoadStateContent(state, onRetry) { loaded ->
            when {
                isEnterpriseSpace || loaded.workspaceScope == "enterprise" -> EnterpriseVoiceSettingsContent(
                    loaded = loaded,
                    text = text,
                    inputModePreference = inputModePreference,
                    onInputModePreferenceChange = onInputModePreferenceChange,
                )
                loaded.capabilities == null -> LegacyVoiceSettingsContent(
                    loaded = loaded,
                    language = language,
                    text = text,
                    onSave = { settings, volcKey, dgKey, rmVolc, rmDg ->
                        onSave(settings, volcKey, dgKey, rmVolc, rmDg, null, null, false, false, false)
                    },
                )
                else -> ModernVoiceSettingsContent(
                    loaded = loaded,
                    language = language,
                    text = text,
                    onSave = onSave,
                    checkBusy = checkBusy,
                    sttCheck = sttCheck,
                    ttsCheck = ttsCheck,
                    previewPlaying = previewPlaying,
                    previewError = previewError,
                    onCheckVoice = onCheckVoice,
                    onStopPreview = onStopPreview,
                    onClearCheckResults = onClearCheckResults,
                    localModelsState = localModelsState,
                    localModelBusyId = localModelBusyId,
                    localModelError = localModelError,
                    onRefreshLocalModels = onRefreshLocalModels,
                    onLocalModelAction = onLocalModelAction,
                    inputModePreference = inputModePreference,
                    onInputModePreferenceChange = onInputModePreferenceChange,
                )
            }
        }
    }
}

@Composable
private fun EnterpriseVoiceSettingsContent(
    loaded: VoiceSettings,
    text: (String, String) -> String,
    inputModePreference: String,
    onInputModePreferenceChange: (String) -> Unit,
) {
    LazyColumn(
        Modifier.fillMaxSize().padding(horizontal = SpatialSpacing.md),
        verticalArrangement = Arrangement.spacedBy(12.dp),
        contentPadding = PaddingValues(top = 12.dp, bottom = 32.dp),
    ) {
        item {
            SettingsGroup {
                Column(Modifier.padding(horizontal = 18.dp, vertical = 14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(
                        text("Enterprise managed voice", "企业统一托管语音"),
                        fontWeight = FontWeight.SemiBold,
                        color = SpatialTheme.colors.textPrimary,
                    )
                    VoiceStatus(
                        ok = loaded.enabled,
                        label = if (loaded.enabled) {
                            text("Realtime voice is enabled by your enterprise workspace.", "企业空间已为你启用实时语音。")
                        } else {
                            text("Realtime voice is currently unavailable in your enterprise workspace.", "当前企业空间暂未开放实时语音。")
                        },
                    )
                    Text(
                        text(
                            "Voice models, endpoints, credentials, and voices are managed centrally by your enterprise administrator.",
                            "语音模型、服务地址、密钥与音色均由企业管理员统一管理，员工端不可自定义。",
                        ),
                        style = MaterialTheme.typography.bodySmall,
                        color = SpatialTheme.colors.textSecondary,
                    )
                }
            }
        }
        item { SettingsSectionTitle(text("This device", "当前设备")) }
        item {
            SettingsGroup {
                SettingsRow(
                    text("Default call input mode", "默认通话收音模式"),
                    text("Saved on this device only", "仅保存在当前设备"),
                    inline = false,
                ) {
                    SettingsSegmented(
                        choices = listOf(com.outcomego.mobile.core.VOICE_INPUT_MODE_OPEN, com.outcomego.mobile.core.VOICE_INPUT_MODE_HOLD),
                        selected = inputModePreference,
                        label = { mode ->
                            if (mode == com.outcomego.mobile.core.VOICE_INPUT_MODE_HOLD) {
                                text("Push-to-Talk", "按住说话")
                            } else {
                                text("Open Mic", "开放麦克风")
                            }
                        },
                        onSelected = onInputModePreferenceChange,
                    )
                }
            }
        }
    }
}

@Composable
private fun LegacyVoiceSettingsContent(
    loaded: VoiceSettings,
    language: AppSettings.Language,
    text: (String, String) -> String,
    onSave: (VoiceSettings, String?, String?, Boolean, Boolean) -> Unit,
) {
    var draft by remember(loaded) { mutableStateOf(loaded) }
    var apiKey by remember(loaded) { mutableStateOf("") }
    var removeKey by remember(loaded) { mutableStateOf(false) }
    var advancedOpen by remember { mutableStateOf(false) }
    val value = draft
    val volcengine = value.defaultProvider == "volcengine"
    val provider = if (volcengine) value.volcengine else value.deepgram
    val providerName = if (volcengine) "Volcengine" else "Deepgram"
    val defaults = if (volcengine) volcengineDefaults else deepgramDefaults
    val changed = value != loaded || apiKey.isNotBlank() || removeKey
    fun update(next: VoiceSettings) { draft = next }
    fun updateProvider(change: (VoiceProviderSettings) -> VoiceProviderSettings) {
        update(if (volcengine) value.copy(volcengine = change(value.volcengine)) else value.copy(deepgram = change(value.deepgram)))
    }
    LazyColumn(
        Modifier.fillMaxSize().padding(horizontal = SpatialSpacing.md),
        verticalArrangement = Arrangement.spacedBy(10.dp),
        contentPadding = PaddingValues(top = 10.dp, bottom = 32.dp),
    ) {
        item {
            SettingsGroup {
                SettingsToggleRow(
                    text("Enable realtime voice", "启用实时语音"),
                    text("Allow authenticated speech sessions from macOS and Android", "允许 macOS 和 Android 建立认证语音会话"),
                    value.enabled,
                ) { update(value.copy(enabled = it)) }
            }
        }
        item { SettingsSectionTitle(text("Provider", "服务商")) }
        item {
            SettingsGroup {
                Column(Modifier.padding(horizontal = 18.dp, vertical = 14.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    SettingsSegmented(listOf("volcengine", "deepgram"), value.defaultProvider, { if (it == "volcengine") "Volcengine" else "Deepgram" }) {
                        update(value.copy(defaultProvider = it))
                        apiKey = ""
                        removeKey = false
                    }
                    VoiceStatus(
                        ok = provider.configured,
                        label = if (provider.configured) text("$providerName is configured.", "$providerName 已配置。") else text("$providerName needs an API key.", "$providerName 需要 API 密钥。"),
                    )
                }
                SettingsDivider()
                Column(Modifier.padding(horizontal = 18.dp, vertical = 14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(text("$providerName API key", "$providerName API 密钥"), fontWeight = FontWeight.Medium, color = SpatialTheme.colors.textPrimary)
                    Text(
                        when {
                            removeKey -> text("The saved key will be deleted when you save.", "保存时将删除已保存的密钥。")
                            provider.configured -> text("Enter a new key to replace the saved key.", "输入新密钥以替换已保存的密钥。")
                            else -> text("The key is stored encrypted on the server.", "密钥将加密存储在服务器上。")
                        },
                        style = MaterialTheme.typography.bodySmall,
                        color = SpatialTheme.colors.textSecondary,
                    )
                    SettingsTextField(
                        value = apiKey,
                        onChange = { apiKey = it; if (it.isNotBlank()) removeKey = false },
                        placeholder = if (provider.configured) "••••${provider.apiKeySuffix.orEmpty()}" else text("API key", "API 密钥"),
                        secret = true,
                    )
                    if (provider.configured) {
                        TextButton(
                            onClick = { removeKey = !removeKey; if (removeKey) apiKey = "" },
                            contentPadding = PaddingValues(horizontal = 4.dp),
                        ) {
                            Text(
                                if (removeKey) text("Undo deletion", "撤销删除") else text("Delete key", "删除密钥"),
                                color = if (removeKey) SpatialTheme.colors.textSecondary else SpatialTheme.colors.danger,
                            )
                        }
                    }
                }
            }
        }
        item {
            SettingsGroup {
                Row(
                    Modifier.fillMaxWidth().clickable { advancedOpen = !advancedOpen }.padding(horizontal = 18.dp, vertical = 14.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Column(Modifier.weight(1f)) {
                        Text(text("Advanced settings", "高级设置"), fontWeight = FontWeight.Medium, color = SpatialTheme.colors.textPrimary)
                        Text(
                            text("Provider endpoints, resource IDs, models, and speech defaults", "服务商端点、资源 ID、模型和语音默认值"),
                            style = MaterialTheme.typography.bodySmall,
                            color = SpatialTheme.colors.textSecondary,
                        )
                    }
                    Icon(
                        if (advancedOpen) Icons.Filled.KeyboardArrowUp else Icons.Filled.KeyboardArrowDown,
                        contentDescription = null,
                        tint = SpatialTheme.colors.textSecondary,
                    )
                }
            }
        }
        if (advancedOpen) {
            item { SettingsSectionTitle(text("$providerName connection", "$providerName 连接")) }
            item {
                SettingsGroup {
                    if (volcengine) {
                        VoiceField(text("Base URL", "基础 URL"), provider.baseUrl.orEmpty(), "https://openspeech.bytedance.com") { v -> updateProvider { it.copy(baseUrl = v) } }
                        SettingsDivider()
                        VoiceField(text("STT WebSocket URL", "STT WebSocket URL"), provider.sttUrl.orEmpty(), text("Optional provider-specific URL", "可选，服务商专用 URL")) { v -> updateProvider { it.copy(sttUrl = v) } }
                        SettingsDivider()
                        VoiceField(text("TTS WebSocket URL", "TTS WebSocket URL"), provider.ttsUrl.orEmpty(), text("Optional provider-specific URL", "可选，服务商专用 URL")) { v -> updateProvider { it.copy(ttsUrl = v) } }
                        SettingsDivider()
                        VoiceField(text("STT resource ID", "STT 资源 ID"), provider.sttResourceId.orEmpty(), "volc.seedasr.sauc.duration") { v -> updateProvider { it.copy(sttResourceId = v) } }
                        SettingsDivider()
                        VoiceField(text("TTS resource ID", "TTS 资源 ID"), provider.ttsResourceId.orEmpty(), "seed-tts-2.0") { v -> updateProvider { it.copy(ttsResourceId = v) } }
                    } else {
                        VoiceField(text("Base URL", "基础 URL"), provider.baseUrl.orEmpty(), "https://api.deepgram.com") { v -> updateProvider { it.copy(baseUrl = v) } }
                    }
                }
            }
            item { SettingsSectionTitle(text("Speech defaults", "语音默认值")) }
            item {
                SettingsGroup {
                    val automatic = text("Automatic", "自动")
                    VoiceField(text("STT model", "语音识别模型"), value.sttModel, defaults.sttModel.ifBlank { automatic }) { update(value.copy(sttModel = it)) }
                    SettingsDivider()
                    VoiceField(text("TTS model", "语音合成模型"), value.ttsModel, defaults.ttsModel.ifBlank { automatic }) { update(value.copy(ttsModel = it)) }
                    SettingsDivider()
                    if (volcengine) {
                        SettingsRow(text("TTS voice", "语音"), "", inline = false) {
                            VolcengineVoiceSelector(
                                selectedVoiceId = value.voice,
                                automaticLabel = defaults.voice.ifBlank { automatic },
                                useChinese = language == AppSettings.Language.Chinese,
                                style = SelectorFieldStyle.Settings,
                                onSelectVoice = { update(value.copy(voice = it)) },
                            )
                        }
                    } else {
                        VoiceField(text("TTS voice", "语音"), value.voice, defaults.voice.ifBlank { automatic }) { update(value.copy(voice = it)) }
                    }
                    SettingsDivider()
                    VoiceField(text("Language", "语言"), value.language, defaults.language.ifBlank { automatic }) { update(value.copy(language = it)) }
                    SettingsDivider()
                    VoiceField(
                        text("Narration model", "旁白模型"),
                        value.narrationModel,
                        text("Same as the bot", "与 Bot 相同"),
                        hint = text("Speaks short progress updates while the agent works. Use a fast model as provider/model. Leave empty to use the bot's own model.", "Agent 工作时朗读简短的进度更新。请使用 provider/model 格式的快速模型，留空则使用 Bot 自己的模型。"),
                    ) { update(value.copy(narrationModel = it)) }
                }
            }
            item {
                Text(
                    text("Leave fields empty to use the recommended values.", "字段留空将使用推荐值。"),
                    style = MaterialTheme.typography.bodySmall,
                    color = SpatialTheme.colors.textSecondary,
                    modifier = Modifier.padding(horizontal = 6.dp),
                )
            }
        }
        item {
            SpatialPrimaryButton(
                label = text("Save settings", "保存设置"),
                onClick = {
                    onSave(
                        value,
                        if (volcengine) apiKey.takeIf { it.isNotBlank() } else null,
                        if (volcengine) null else apiKey.takeIf { it.isNotBlank() },
                        volcengine && removeKey,
                        !volcengine && removeKey,
                    )
                },
                enabled = changed,
                modifier = Modifier.fillMaxWidth(),
            )
        }
    }
}

private fun deriveInitialRouting(loaded: VoiceSettings): com.outcomego.mobile.core.VoiceRoutingView {
    loaded.routing?.let { return it }
    val provider = loaded.defaultProvider
    return com.outcomego.mobile.core.VoiceRoutingView(
        localOnly = false,
        retention = "balanced",
        stt = com.outcomego.mobile.core.VoiceStageRouteView(
            kind = provider,
            model = loaded.sttModel,
            language = loaded.language,
        ),
        tts = com.outcomego.mobile.core.VoiceStageRouteView(
            kind = provider,
            model = loaded.ttsModel,
            voice = loaded.voice,
            language = loaded.language,
            format = "pcm",
        ),
    )
}

@Composable
private fun ModernVoiceSettingsContent(
    loaded: VoiceSettings,
    language: AppSettings.Language,
    text: (String, String) -> String,
    onSave: (
        settings: VoiceSettings,
        volcengineApiKey: String?,
        deepgramApiKey: String?,
        removeVolcengineKey: Boolean,
        removeDeepgramKey: Boolean,
        compatibleSttApiKey: String?,
        compatibleTtsApiKey: String?,
        removeCompatibleSttKey: Boolean,
        removeCompatibleTtsKey: Boolean,
        clearRouting: Boolean,
    ) -> Unit,
    checkBusy: String?,
    sttCheck: com.outcomego.mobile.core.VoiceCheckResult?,
    ttsCheck: com.outcomego.mobile.core.VoiceCheckResult?,
    previewPlaying: Boolean,
    previewError: String?,
    onCheckVoice: (stage: String, preview: Boolean) -> Unit,
    onStopPreview: () -> Unit,
    onClearCheckResults: () -> Unit,
    localModelsState: FeatureLoadState<com.outcomego.mobile.core.VoiceLocalModelsView?>,
    localModelBusyId: String?,
    localModelError: String?,
    onRefreshLocalModels: () -> Unit,
    onLocalModelAction: (modelId: String, action: String) -> Unit,
    inputModePreference: String,
    onInputModePreferenceChange: (String) -> Unit,
) {
    val initialRouting = remember(loaded) { deriveInitialRouting(loaded) }
    val initialInteraction = remember(loaded) {
        loaded.interaction ?: com.outcomego.mobile.core.VoiceInteractionSettings()
    }
    var draft by remember(loaded) {
        mutableStateOf(loaded.copy(routing = initialRouting, interaction = initialInteraction))
    }
    var volcengineApiKey by remember(loaded) { mutableStateOf("") }
    var removeVolcengineKey by remember(loaded) { mutableStateOf(false) }
    var deepgramApiKey by remember(loaded) { mutableStateOf("") }
    var removeDeepgramKey by remember(loaded) { mutableStateOf(false) }
    var compatibleSttApiKey by remember(loaded) { mutableStateOf("") }
    var removeCompatibleSttKey by remember(loaded) { mutableStateOf(false) }
    var compatibleTtsApiKey by remember(loaded) { mutableStateOf("") }
    var removeCompatibleTtsKey by remember(loaded) { mutableStateOf(false) }
    var endSilenceText by remember(loaded) { mutableStateOf(initialInteraction.endSilenceMs.toString()) }
    var cloudAdvancedOpen by remember { mutableStateOf(false) }
    var localOnlyNotice by remember(loaded) { mutableStateOf(false) }

    val value = draft
    val routing = value.routing ?: initialRouting
    val interaction = value.interaction ?: initialInteraction
    val localModels = (localModelsState as? FeatureLoadState.Ready)?.value
    val managedSttModels = localModels?.models?.filter { it.task == "stt" }?.map { it.id }?.takeIf { it.isNotEmpty() }
        ?: defaultManagedSttModels
    val managedTtsModels = localModels?.models?.filter { it.task == "tts" }?.map { it.id }?.takeIf { it.isNotEmpty() }
        ?: defaultManagedTtsModels
    val managedTtsVoices = localModels?.models?.firstOrNull { it.id == routing.tts.model }?.voices?.map { it.id }
        ?.takeIf { it.isNotEmpty() } ?: defaultManagedTtsVoices

    fun routeKindLabel(kind: String): String = when (kind) {
        "volcengine" -> "Volcengine"
        "deepgram" -> "Deepgram"
        "compatible" -> text("Compatible endpoint", "自建兼容服务")
        "managed" -> text("Local managed", "内置本地模型")
        else -> kind
    }

    fun dataLocationLabel(location: String): String = when (location) {
        "local_managed" -> text("Local managed service", "本机托管语音服务")
        "custom_compatible" -> text("Custom compatible endpoint", "自定义兼容接口")
        else -> text("Cloud provider", "云端服务商")
    }

    fun updateDraft(next: VoiceSettings) {
        draft = next
        onClearCheckResults()
    }

    fun updateRouting(change: (com.outcomego.mobile.core.VoiceRoutingView) -> com.outcomego.mobile.core.VoiceRoutingView) {
        updateDraft(value.copy(routing = change(routing)))
    }

    fun updateInteraction(change: (com.outcomego.mobile.core.VoiceInteractionSettings) -> com.outcomego.mobile.core.VoiceInteractionSettings) {
        updateDraft(value.copy(interaction = change(interaction)))
    }

    val baseline = loaded.copy(routing = initialRouting, interaction = initialInteraction)
    val parsedEndSilence = endSilenceText.trim().toIntOrNull()
    val endSilenceValid = parsedEndSilence != null &&
        parsedEndSilence in com.outcomego.mobile.core.VOICE_MIN_END_SILENCE_MS..com.outcomego.mobile.core.VOICE_MAX_END_SILENCE_MS
    val sttCompatibleValid = routing.stt.kind != "compatible" ||
        (!routing.stt.baseUrl.isNullOrBlank() && routing.stt.model.isNotBlank())
    val ttsCompatibleValid = routing.tts.kind != "compatible" ||
        (!routing.tts.baseUrl.isNullOrBlank() && routing.tts.model.isNotBlank())
    val changed = value != baseline ||
        volcengineApiKey.isNotBlank() || removeVolcengineKey ||
        deepgramApiKey.isNotBlank() || removeDeepgramKey ||
        compatibleSttApiKey.isNotBlank() || removeCompatibleSttKey ||
        compatibleTtsApiKey.isNotBlank() || removeCompatibleTtsKey
    val canSave = changed && endSilenceValid && sttCompatibleValid && ttsCompatibleValid
    val usesVolcengine = routing.stt.kind == "volcengine" || routing.tts.kind == "volcengine"
    val usesDeepgram = routing.stt.kind == "deepgram" || routing.tts.kind == "deepgram"
    val canTest = !changed && checkBusy == null

    LazyColumn(
        Modifier.fillMaxSize().padding(horizontal = SpatialSpacing.md).imePadding(),
        verticalArrangement = Arrangement.spacedBy(12.dp),
        contentPadding = PaddingValues(top = 10.dp, bottom = 36.dp),
    ) {
        item {
            SettingsGroup {
                SettingsToggleRow(
                    text("Enable realtime voice", "启用实时语音"),
                    text("Allow authenticated live voice calls from your devices", "允许你的设备建立实时语音通话"),
                    value.enabled,
                ) { updateDraft(value.copy(enabled = it)) }
            }
        }

        item { SettingsSectionTitle(text("Data location & privacy", "数据去向与隐私")) }
        item {
            SettingsGroup {
                Column(Modifier.padding(horizontal = 18.dp, vertical = 14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    val effective = loaded.effectiveRoute
                    if (effective != null) {
                        VoiceStatus(
                            ok = effective.stt.available,
                            label = "${text("STT", "识别")}: ${dataLocationLabel(effective.stt.dataLocation)} (${routeKindLabel(effective.stt.kind)})",
                        )
                        VoiceStatus(
                            ok = effective.tts.available,
                            label = "${text("TTS", "合成")}: ${dataLocationLabel(effective.tts.dataLocation)} (${routeKindLabel(effective.tts.kind)})",
                        )
                    }
                    Text(
                        text(
                            "Local voice only processes speech recognition and synthesis on your server. Bot reasoning still uses your configured AI model.",
                            "本地语音仅在你的服务器上处理语音识别与语音合成，Bot 的思考与推理仍使用你配置的 AI 模型。",
                        ),
                        style = MaterialTheme.typography.bodySmall,
                        color = SpatialTheme.colors.textSecondary,
                    )
                }
                SettingsDivider()
                SettingsToggleRow(
                    text("Local voice only", "仅使用本地语音"),
                    text("Restrict both STT and TTS to managed local models and block cloud voice", "强制语音识别与合成都走本机托管模型，禁止云端语音"),
                    routing.localOnly,
                ) { enabled ->
                    localOnlyNotice = enabled && !loaded.routing?.localOnly.orFalse()
                    updateRouting { current ->
                        if (enabled) {
                            current.copy(
                                localOnly = true,
                                stt = current.stt.copy(
                                    kind = "managed",
                                    baseUrl = null,
                                    model = current.stt.model.takeIf { it in managedSttModels } ?: managedSttModels.first(),
                                ),
                                tts = current.tts.copy(
                                    kind = "managed",
                                    baseUrl = null,
                                    model = current.tts.model.takeIf { it in managedTtsModels } ?: managedTtsModels.first(),
                                    voice = current.tts.voice?.takeIf { it in managedTtsVoices } ?: managedTtsVoices.first(),
                                ),
                            )
                        } else {
                            current.copy(localOnly = false)
                        }
                    }
                }
                if (localOnlyNotice) {
                    Text(
                        text(
                            "Saving local-only mode will immediately end active voice calls using non-local routes.",
                            "保存“仅使用本地语音”后，将立即结束使用非本地路由的活动语音通话。",
                        ),
                        style = MaterialTheme.typography.bodySmall,
                        color = SpatialTheme.colors.danger,
                        modifier = Modifier.padding(start = 18.dp, end = 18.dp, bottom = 12.dp),
                    )
                }
            }
        }

        item { SettingsSectionTitle(text("Speech recognition (STT)", "语音识别 (STT)")) }
        item {
            SettingsGroup {
                Column(Modifier.padding(horizontal = 18.dp, vertical = 14.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    DropdownSelectorField(
                        selectedValue = routing.stt.kind,
                        options = if (routing.localOnly) listOf("managed") else voiceRouteKinds,
                        optionLabel = ::routeKindLabel,
                        onSelect = { nextKind ->
                            if (nextKind != routing.stt.kind) {
                                compatibleSttApiKey = ""
                                removeCompatibleSttKey = false
                                updateRouting { current ->
                                    val nextModel = when (nextKind) {
                                        "managed" -> managedSttModels.first()
                                        "compatible" -> ""
                                        else -> ""
                                    }
                                    current.copy(
                                        stt = current.stt.copy(
                                            kind = nextKind,
                                            baseUrl = if (nextKind == "compatible") current.stt.baseUrl.orEmpty() else null,
                                            model = nextModel,
                                            apiKeyConfigured = if (nextKind == "compatible") false else current.stt.apiKeyConfigured,
                                            apiKeySuffix = if (nextKind == "compatible") null else current.stt.apiKeySuffix,
                                        ),
                                    )
                                }
                            }
                        },
                        label = text("STT engine", "识别引擎"),
                        enabled = !routing.localOnly,
                        style = SelectorFieldStyle.Settings,
                    )
                }
                SettingsDivider()
                when (routing.stt.kind) {
                    "compatible" -> {
                        VoiceField(
                            text("STT base URL", "识别接口地址"),
                            routing.stt.baseUrl.orEmpty(),
                            "http://127.0.0.1:8000/v1",
                        ) { next ->
                            updateRouting { it.copy(stt = it.stt.copy(baseUrl = next)) }
                        }
                        SettingsDivider()
                        VoiceField(
                            text("STT model", "识别模型"),
                            routing.stt.model,
                            "whisper-1",
                        ) { next ->
                            updateRouting { it.copy(stt = it.stt.copy(model = next)) }
                        }
                        SettingsDivider()
                        VoiceField(
                            text("Language", "语言"),
                            routing.stt.language,
                            "zh-CN",
                        ) { next ->
                            updateRouting { it.copy(stt = it.stt.copy(language = next)) }
                        }
                        SettingsDivider()
                        CompatibleKeySection(
                            title = text("STT API key (optional)", "识别 API 密钥（可选）"),
                            configured = routing.stt.apiKeyConfigured,
                            suffix = routing.stt.apiKeySuffix,
                            value = compatibleSttApiKey,
                            removeKey = removeCompatibleSttKey,
                            text = text,
                            onValueChange = {
                                compatibleSttApiKey = it
                                if (it.isNotBlank()) removeCompatibleSttKey = false
                                onClearCheckResults()
                            },
                            onToggleRemove = {
                                removeCompatibleSttKey = !removeCompatibleSttKey
                                if (removeCompatibleSttKey) compatibleSttApiKey = ""
                                onClearCheckResults()
                            },
                        )
                    }
                    "managed" -> {
                        Column(Modifier.padding(horizontal = 18.dp, vertical = 14.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                            DropdownSelectorField(
                                selectedValue = routing.stt.model.ifBlank { managedSttModels.first() },
                                options = (managedSttModels + routing.stt.model).filter { it.isNotBlank() }.distinct(),
                                optionLabel = { id -> localModels?.models?.firstOrNull { it.id == id }?.name ?: id },
                                onSelect = { modelId ->
                                    updateRouting { it.copy(stt = it.stt.copy(model = modelId)) }
                                },
                                label = text("Local STT model", "本地识别模型"),
                                style = SelectorFieldStyle.Settings,
                            )
                        }
                        SettingsDivider()
                        VoiceField(text("Language", "语言"), routing.stt.language, "zh-CN") { next ->
                            updateRouting { it.copy(stt = it.stt.copy(language = next)) }
                        }
                    }
                    else -> {
                        val def = if (routing.stt.kind == "volcengine") volcengineDefaults else deepgramDefaults
                        VoiceField(
                            text("STT model", "识别模型"),
                            routing.stt.model,
                            def.sttModel.ifBlank { text("Automatic", "自动") },
                        ) { next ->
                            updateRouting { it.copy(stt = it.stt.copy(model = next)) }
                        }
                        SettingsDivider()
                        VoiceField(
                            text("Language", "语言"),
                            routing.stt.language,
                            def.language,
                        ) { next ->
                            updateRouting { it.copy(stt = it.stt.copy(language = next)) }
                        }
                    }
                }
                SettingsDivider()
                VoiceStageCheckRow(
                    stageLabel = text("Test STT", "测试识别"),
                    busy = checkBusy == "stt",
                    enabled = canTest,
                    dirty = changed,
                    result = sttCheck,
                    text = text,
                    onTest = { onCheckVoice("stt", false) },
                )
            }
        }

        item { SettingsSectionTitle(text("Speech synthesis (TTS)", "语音合成 (TTS)")) }
        item {
            SettingsGroup {
                Column(Modifier.padding(horizontal = 18.dp, vertical = 14.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    DropdownSelectorField(
                        selectedValue = routing.tts.kind,
                        options = if (routing.localOnly) listOf("managed") else voiceRouteKinds,
                        optionLabel = ::routeKindLabel,
                        onSelect = { nextKind ->
                            if (nextKind != routing.tts.kind) {
                                compatibleTtsApiKey = ""
                                removeCompatibleTtsKey = false
                                updateRouting { current ->
                                    val nextModel = when (nextKind) {
                                        "managed" -> managedTtsModels.first()
                                        else -> ""
                                    }
                                    val nextVoice = when (nextKind) {
                                        "managed" -> managedTtsVoices.first()
                                        else -> ""
                                    }
                                    current.copy(
                                        tts = current.tts.copy(
                                            kind = nextKind,
                                            baseUrl = if (nextKind == "compatible") current.tts.baseUrl.orEmpty() else null,
                                            model = nextModel,
                                            voice = nextVoice,
                                            format = if (nextKind == "compatible") (current.tts.format ?: "pcm") else "pcm",
                                            apiKeyConfigured = if (nextKind == "compatible") false else current.tts.apiKeyConfigured,
                                            apiKeySuffix = if (nextKind == "compatible") null else current.tts.apiKeySuffix,
                                        ),
                                    )
                                }
                            }
                        },
                        label = text("TTS engine", "合成引擎"),
                        enabled = !routing.localOnly,
                        style = SelectorFieldStyle.Settings,
                    )
                }
                SettingsDivider()
                when (routing.tts.kind) {
                    "compatible" -> {
                        VoiceField(
                            text("TTS base URL", "合成接口地址"),
                            routing.tts.baseUrl.orEmpty(),
                            "http://127.0.0.1:8000/v1",
                        ) { next ->
                            updateRouting { it.copy(tts = it.tts.copy(baseUrl = next)) }
                        }
                        SettingsDivider()
                        VoiceField(
                            text("TTS model", "合成模型"),
                            routing.tts.model,
                            "tts-1",
                        ) { next ->
                            updateRouting { it.copy(tts = it.tts.copy(model = next)) }
                        }
                        SettingsDivider()
                        VoiceField(
                            text("Voice", "音色"),
                            routing.tts.voice.orEmpty(),
                            "alloy",
                        ) { next ->
                            updateRouting { it.copy(tts = it.tts.copy(voice = next)) }
                        }
                        SettingsDivider()
                        SettingsRow(text("Audio format", "音频格式"), "", inline = false) {
                            SettingsSegmented(
                                choices = listOf("pcm", "wav"),
                                selected = routing.tts.format?.takeIf { it == "wav" } ?: "pcm",
                                label = { it.uppercase() },
                                onSelected = { fmt -> updateRouting { it.copy(tts = it.tts.copy(format = fmt)) } },
                            )
                        }
                        SettingsDivider()
                        VoiceField(
                            text("Language", "语言"),
                            routing.tts.language,
                            "zh-CN",
                        ) { next ->
                            updateRouting { it.copy(tts = it.tts.copy(language = next)) }
                        }
                        SettingsDivider()
                        CompatibleKeySection(
                            title = text("TTS API key (optional)", "合成 API 密钥（可选）"),
                            configured = routing.tts.apiKeyConfigured,
                            suffix = routing.tts.apiKeySuffix,
                            value = compatibleTtsApiKey,
                            removeKey = removeCompatibleTtsKey,
                            text = text,
                            onValueChange = {
                                compatibleTtsApiKey = it
                                if (it.isNotBlank()) removeCompatibleTtsKey = false
                                onClearCheckResults()
                            },
                            onToggleRemove = {
                                removeCompatibleTtsKey = !removeCompatibleTtsKey
                                if (removeCompatibleTtsKey) compatibleTtsApiKey = ""
                                onClearCheckResults()
                            },
                        )
                    }
                    "managed" -> {
                        Column(Modifier.padding(horizontal = 18.dp, vertical = 14.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                            DropdownSelectorField(
                                selectedValue = routing.tts.model.ifBlank { managedTtsModels.first() },
                                options = (managedTtsModels + routing.tts.model).filter { it.isNotBlank() }.distinct(),
                                optionLabel = { id -> localModels?.models?.firstOrNull { it.id == id }?.name ?: id },
                                onSelect = { modelId ->
                                    updateRouting { it.copy(tts = it.tts.copy(model = modelId)) }
                                },
                                label = text("Local TTS model", "本地合成模型"),
                                style = SelectorFieldStyle.Settings,
                            )
                            DropdownSelectorField(
                                selectedValue = routing.tts.voice.orEmpty().ifBlank { managedTtsVoices.first() },
                                options = (managedTtsVoices + routing.tts.voice.orEmpty()).filter { it.isNotBlank() }.distinct(),
                                optionLabel = { voiceId ->
                                    localModels?.models?.firstOrNull { it.id == routing.tts.model }?.voices
                                        ?.firstOrNull { it.id == voiceId }
                                        ?.let { "${it.name} (${it.id})" } ?: voiceId
                                },
                                onSelect = { voiceId ->
                                    updateRouting { it.copy(tts = it.tts.copy(voice = voiceId)) }
                                },
                                label = text("Local voice", "本地音色"),
                                style = SelectorFieldStyle.Settings,
                            )
                        }
                        SettingsDivider()
                        VoiceField(text("Language", "语言"), routing.tts.language, "zh-CN") { next ->
                            updateRouting { it.copy(tts = it.tts.copy(language = next)) }
                        }
                    }
                    else -> {
                        val isVolc = routing.tts.kind == "volcengine"
                        val def = if (isVolc) volcengineDefaults else deepgramDefaults
                        VoiceField(
                            text("TTS model", "合成模型"),
                            routing.tts.model,
                            def.ttsModel.ifBlank { text("Automatic", "自动") },
                        ) { next ->
                            updateRouting { it.copy(tts = it.tts.copy(model = next)) }
                        }
                        SettingsDivider()
                        if (isVolc) {
                            SettingsRow(text("TTS voice", "音色"), "", inline = false) {
                                VolcengineVoiceSelector(
                                    selectedVoiceId = routing.tts.voice.orEmpty(),
                                    automaticLabel = def.voice,
                                    useChinese = language == AppSettings.Language.Chinese,
                                    style = SelectorFieldStyle.Settings,
                                    onSelectVoice = { next ->
                                        updateRouting { it.copy(tts = it.tts.copy(voice = next)) }
                                    },
                                )
                            }
                        } else {
                            VoiceField(
                                text("TTS voice", "音色"),
                                routing.tts.voice.orEmpty(),
                                def.voice,
                            ) { next ->
                                updateRouting { it.copy(tts = it.tts.copy(voice = next)) }
                            }
                        }
                        SettingsDivider()
                        VoiceField(text("Language", "语言"), routing.tts.language, def.language) { next ->
                            updateRouting { it.copy(tts = it.tts.copy(language = next)) }
                        }
                    }
                }
                SettingsDivider()
                VoiceStageCheckRow(
                    stageLabel = text("Test TTS", "测试合成"),
                    busy = checkBusy == "tts",
                    enabled = canTest,
                    dirty = changed,
                    result = ttsCheck,
                    text = text,
                    onTest = { onCheckVoice("tts", false) },
                    previewAction = {
                        if (previewPlaying) {
                            TextButton(onClick = onStopPreview) {
                                Text(text("Stop preview", "停止试听"))
                            }
                        } else {
                            TextButton(
                                onClick = { onCheckVoice("tts", true) },
                                enabled = canTest,
                            ) {
                                Text(
                                    if (checkBusy == "preview") text("Loading…", "生成中…")
                                    else text("Preview", "试听"),
                                )
                            }
                        }
                    },
                    extraError = previewError,
                )
            }
        }

        if (loaded.capabilities?.managedModels == true) {
            item { SettingsSectionTitle(text("Local voice models", "本地语音模型")) }
            item {
                LocalVoiceModelsCard(
                    localModelsState = localModelsState,
                    retention = routing.retention,
                    busyModelId = localModelBusyId,
                    actionError = localModelError,
                    text = text,
                    onRetentionChange = { next -> updateRouting { it.copy(retention = next) } },
                    onRefresh = onRefreshLocalModels,
                    onAction = onLocalModelAction,
                )
            }
        }

        item { SettingsSectionTitle(text("Voice interaction", "语音交互")) }
        item {
            SettingsGroup {
                Column(Modifier.padding(horizontal = 18.dp, vertical = 14.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Text(
                        text("End-of-speech pause (ms)", "停顿断句时长 (ms)"),
                        fontWeight = FontWeight.Medium,
                        color = SpatialTheme.colors.textPrimary,
                    )
                    Text(
                        text("How long to wait in silence before submitting your turn (300–5000 ms, default 650 ms).", "静音多久后结束本轮收音（300–5000 ms，默认 650 ms）。"),
                        style = MaterialTheme.typography.bodySmall,
                        color = SpatialTheme.colors.textSecondary,
                    )
                    Row(
                        Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        voiceSilencePresetOptions.forEach { preset ->
                            val selected = interaction.endSilenceMs == preset
                            Box(
                                Modifier
                                    .weight(1f)
                                    .clip(RoundedCornerShape(SpatialRadii.sm))
                                    .background(
                                        if (selected) MaterialTheme.colorScheme.primary
                                        else SpatialTheme.colors.glassSubtle,
                                    )
                                    .clickable {
                                        endSilenceText = preset.toString()
                                        updateInteraction { it.copy(endSilenceMs = preset) }
                                    }
                                    .padding(vertical = 8.dp),
                                contentAlignment = Alignment.Center,
                            ) {
                                Text(
                                    "$preset",
                                    style = MaterialTheme.typography.labelSmall,
                                    color = if (selected) MaterialTheme.colorScheme.onPrimary else SpatialTheme.colors.textPrimary,
                                    fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
                                )
                            }
                        }
                    }
                    SpatialGlassTextField(
                        value = endSilenceText,
                        onValueChange = { raw ->
                            val digits = raw.filter { it.isDigit() }.take(4)
                            endSilenceText = digits
                            digits.toIntOrNull()?.let { parsed ->
                                if (parsed in com.outcomego.mobile.core.VOICE_MIN_END_SILENCE_MS..com.outcomego.mobile.core.VOICE_MAX_END_SILENCE_MS) {
                                    updateInteraction { it.copy(endSilenceMs = parsed) }
                                } else {
                                    onClearCheckResults()
                                }
                            }
                        },
                        label = text("Custom pause (ms)", "自定义停顿 (ms)"),
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    if (!endSilenceValid) {
                        Text(
                            text("Enter a value between 300 and 5000 ms.", "请输入 300 至 5000 ms 之间的数值。"),
                            style = MaterialTheme.typography.bodySmall,
                            color = SpatialTheme.colors.danger,
                        )
                    }
                }
                SettingsDivider()
                SettingsRow(
                    text("Voice activity detection", "语音活动检测 (VAD)"),
                    text("Silero falls back to Energy automatically if unavailable", "Silero 不可用时自动回退能量检测"),
                    inline = false,
                ) {
                    SettingsSegmented(
                        choices = listOf("energy", "silero"),
                        selected = interaction.vad,
                        label = { mode ->
                            if (mode == "silero") text("Silero VAD", "Silero 检测") else text("Energy", "能量检测")
                        },
                        onSelected = { mode -> updateInteraction { it.copy(vad = mode) } },
                    )
                }
                SettingsDivider()
                SettingsToggleRow(
                    text("Allow interrupt", "允许打断播报"),
                    text("Stop assistant playback when you speak over it", "你开口说话时自动打断助手播报"),
                    interaction.allowInterrupt,
                ) { enabled -> updateInteraction { it.copy(allowInterrupt = enabled) } }
                SettingsDivider()
                SettingsToggleRow(
                    text("Recover from noise", "误触发恢复播报"),
                    text("Pause briefly and resume playback if background noise is discarded", "疑似噪声时先暂缓播报，确认非有效语音后自动恢复"),
                    interaction.recoverNoise,
                ) { enabled -> updateInteraction { it.copy(recoverNoise = enabled) } }
                SettingsDivider()
                SettingsRow(
                    text("Default input mode (this device)", "默认收音模式（当前设备）"),
                    text("Push-to-Talk sends audio only while held", "按住说话仅在按住期间上传音频"),
                    inline = false,
                ) {
                    SettingsSegmented(
                        choices = listOf(com.outcomego.mobile.core.VOICE_INPUT_MODE_OPEN, com.outcomego.mobile.core.VOICE_INPUT_MODE_HOLD),
                        selected = inputModePreference,
                        label = { mode ->
                            if (mode == com.outcomego.mobile.core.VOICE_INPUT_MODE_HOLD) {
                                text("Push-to-Talk", "按住说话")
                            } else {
                                text("Open Mic", "开放麦克风")
                            }
                        },
                        onSelected = onInputModePreferenceChange,
                    )
                }
            }
        }

        item {
            SettingsGroup {
                Row(
                    Modifier.fillMaxWidth().clickable { cloudAdvancedOpen = !cloudAdvancedOpen }.padding(horizontal = 18.dp, vertical = 14.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Column(Modifier.weight(1f)) {
                        Text(
                            text("Cloud credentials & narration", "云端密钥与旁白设置"),
                            fontWeight = FontWeight.Medium,
                            color = SpatialTheme.colors.textPrimary,
                        )
                        Text(
                            text("Volcengine / Deepgram keys, endpoints, and narration model", "火山引擎 / Deepgram 密钥、端点与旁白模型"),
                            style = MaterialTheme.typography.bodySmall,
                            color = SpatialTheme.colors.textSecondary,
                        )
                    }
                    Icon(
                        if (cloudAdvancedOpen || usesVolcengine || usesDeepgram) Icons.Filled.KeyboardArrowUp else Icons.Filled.KeyboardArrowDown,
                        contentDescription = null,
                        tint = SpatialTheme.colors.textSecondary,
                    )
                }
                if (cloudAdvancedOpen || usesVolcengine || usesDeepgram) {
                    if (usesVolcengine || cloudAdvancedOpen) {
                        SettingsDivider()
                        CompatibleKeySection(
                            title = text("Volcengine API key", "Volcengine API 密钥"),
                            configured = value.volcengine.configured,
                            suffix = value.volcengine.apiKeySuffix,
                            value = volcengineApiKey,
                            removeKey = removeVolcengineKey,
                            text = text,
                            onValueChange = {
                                volcengineApiKey = it
                                if (it.isNotBlank()) removeVolcengineKey = false
                                onClearCheckResults()
                            },
                            onToggleRemove = {
                                removeVolcengineKey = !removeVolcengineKey
                                if (removeVolcengineKey) volcengineApiKey = ""
                                onClearCheckResults()
                            },
                        )
                    }
                    if (usesDeepgram || cloudAdvancedOpen) {
                        SettingsDivider()
                        CompatibleKeySection(
                            title = text("Deepgram API key", "Deepgram API 密钥"),
                            configured = value.deepgram.configured,
                            suffix = value.deepgram.apiKeySuffix,
                            value = deepgramApiKey,
                            removeKey = removeDeepgramKey,
                            text = text,
                            onValueChange = {
                                deepgramApiKey = it
                                if (it.isNotBlank()) removeDeepgramKey = false
                                onClearCheckResults()
                            },
                            onToggleRemove = {
                                removeDeepgramKey = !removeDeepgramKey
                                if (removeDeepgramKey) deepgramApiKey = ""
                                onClearCheckResults()
                            },
                        )
                    }
                    if (cloudAdvancedOpen) {
                        SettingsDivider()
                        VoiceField(
                            text("Volcengine Base URL", "Volcengine 基础 URL"),
                            value.volcengine.baseUrl.orEmpty(),
                            "https://openspeech.bytedance.com",
                        ) { v -> updateDraft(value.copy(volcengine = value.volcengine.copy(baseUrl = v))) }
                        SettingsDivider()
                        VoiceField(
                            text("Deepgram Base URL", "Deepgram 基础 URL"),
                            value.deepgram.baseUrl.orEmpty(),
                            "https://api.deepgram.com",
                        ) { v -> updateDraft(value.copy(deepgram = value.deepgram.copy(baseUrl = v))) }
                        SettingsDivider()
                        VoiceField(
                            text("Narration model", "旁白模型"),
                            value.narrationModel,
                            text("Same as the bot", "与 Bot 相同"),
                            hint = text(
                                "Speaks short progress updates while the agent works (provider/model). Leave empty to use the bot's own model.",
                                "Agent 工作时朗读简短进度更新（provider/model 格式），留空则使用 Bot 自己的模型。",
                            ),
                        ) { updateDraft(value.copy(narrationModel = it)) }
                    }
                }
            }
        }

        item {
            SpatialPrimaryButton(
                label = text("Save settings", "保存设置"),
                onClick = {
                    val normalizedDefault = when {
                        routing.stt.kind == "deepgram" || routing.tts.kind == "deepgram" -> "deepgram"
                        else -> "volcengine"
                    }
                    val toSave = value.copy(
                        defaultProvider = normalizedDefault,
                        routing = routing,
                        interaction = interaction.copy(endSilenceMs = parsedEndSilence ?: interaction.endSilenceMs),
                    )
                    onSave(
                        toSave,
                        volcengineApiKey.takeIf { it.isNotBlank() },
                        deepgramApiKey.takeIf { it.isNotBlank() },
                        removeVolcengineKey,
                        removeDeepgramKey,
                        compatibleSttApiKey.takeIf { it.isNotBlank() },
                        compatibleTtsApiKey.takeIf { it.isNotBlank() },
                        removeCompatibleSttKey,
                        removeCompatibleTtsKey,
                        false,
                    )
                },
                enabled = canSave,
                modifier = Modifier.fillMaxWidth(),
            )
        }
    }
}

@Composable
private fun CompatibleKeySection(
    title: String,
    configured: Boolean,
    suffix: String?,
    value: String,
    removeKey: Boolean,
    text: (String, String) -> String,
    onValueChange: (String) -> Unit,
    onToggleRemove: () -> Unit,
) {
    Column(Modifier.padding(horizontal = 18.dp, vertical = 14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Text(title, fontWeight = FontWeight.Medium, color = SpatialTheme.colors.textPrimary)
        Text(
            when {
                removeKey -> text("The saved key will be deleted when you save.", "保存时将删除已保存的密钥。")
                configured -> text("Enter a new key to replace the saved key.", "输入新密钥以替换已保存的密钥。")
                else -> text("Stored encrypted on the server.", "将加密存储在服务器上。")
            },
            style = MaterialTheme.typography.bodySmall,
            color = SpatialTheme.colors.textSecondary,
        )
        SettingsTextField(
            value = value,
            onChange = onValueChange,
            placeholder = if (configured) "••••${suffix.orEmpty()}" else text("API key", "API 密钥"),
            secret = true,
        )
        if (configured) {
            TextButton(onClick = onToggleRemove, contentPadding = PaddingValues(horizontal = 4.dp)) {
                Text(
                    if (removeKey) text("Undo deletion", "撤销删除") else text("Delete key", "删除密钥"),
                    color = if (removeKey) SpatialTheme.colors.textSecondary else SpatialTheme.colors.danger,
                )
            }
        }
    }
}

@Composable
private fun VoiceStageCheckRow(
    stageLabel: String,
    busy: Boolean,
    enabled: Boolean,
    dirty: Boolean,
    result: com.outcomego.mobile.core.VoiceCheckResult?,
    text: (String, String) -> String,
    onTest: () -> Unit,
    previewAction: (@Composable () -> Unit)? = null,
    extraError: String? = null,
) {
    Column(Modifier.padding(horizontal = 18.dp, vertical = 12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Row(
            Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            TextButton(onClick = onTest, enabled = enabled) {
                Text(if (busy) text("Testing…", "测试中…") else stageLabel)
            }
            previewAction?.invoke()
            Spacer(Modifier.weight(1f))
            if (dirty) {
                Text(
                    text("Save to test", "保存后测试"),
                    style = MaterialTheme.typography.labelSmall,
                    color = SpatialTheme.colors.textSecondary,
                )
            }
        }
        result?.let { check ->
            val summary = buildString {
                append(if (check.ok) text("Passed", "通过") else text("Failed", "失败"))
                if (check.latencyMs > 0) append(" · ${check.latencyMs} ms")
                val detail = check.message?.takeIf { it.isNotBlank() } ?: check.code.takeIf { it.isNotBlank() && it != "ok" }
                if (detail != null) append(" · $detail")
            }
            VoiceStatus(ok = check.ok, label = summary)
        }
        extraError?.takeIf { it.isNotBlank() }?.let { err ->
            Text(err, style = MaterialTheme.typography.bodySmall, color = SpatialTheme.colors.danger)
        }
    }
}

@Composable
private fun LocalVoiceModelsCard(
    localModelsState: FeatureLoadState<com.outcomego.mobile.core.VoiceLocalModelsView?>,
    retention: String,
    busyModelId: String?,
    actionError: String?,
    text: (String, String) -> String,
    onRetentionChange: (String) -> Unit,
    onRefresh: () -> Unit,
    onAction: (modelId: String, action: String) -> Unit,
) {
    SettingsGroup {
        Column(Modifier.padding(horizontal = 18.dp, vertical = 14.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                val view = (localModelsState as? FeatureLoadState.Ready)?.value
                val healthLabel = when (view?.health) {
                    "ready" -> text("Local voice service ready", "本地语音服务就绪")
                    "degraded" -> text("Local voice service degraded", "本地语音服务降级")
                    else -> text("Local voice service unavailable", "本地语音服务不可用")
                }
                Box(Modifier.weight(1f)) {
                    VoiceStatus(ok = view?.health == "ready", label = healthLabel)
                }
                TextButton(onClick = onRefresh) {
                    Text(text("Refresh", "刷新"))
                }
            }
            SettingsRow(
                text("Memory retention", "内存驻留策略"),
                text("Applies to managed local models", "仅对托管本地模型生效"),
                inline = false,
            ) {
                SettingsSegmented(
                    choices = listOf("release", "balanced", "resident"),
                    selected = retention,
                    label = { policy ->
                        when (policy) {
                            "release" -> text("Release", "立即释放")
                            "resident" -> text("Resident", "常驻")
                            else -> text("Balanced", "平衡")
                        }
                    },
                    onSelected = onRetentionChange,
                )
            }
            actionError?.let { err ->
                Text(err, style = MaterialTheme.typography.bodySmall, color = SpatialTheme.colors.danger)
            }
            when (localModelsState) {
                is FeatureLoadState.Loading -> LinearProgressIndicator(Modifier.fillMaxWidth())
                is FeatureLoadState.Failure -> Text(
                    localModelsState.message,
                    style = MaterialTheme.typography.bodySmall,
                    color = SpatialTheme.colors.danger,
                )
                is FeatureLoadState.Empty -> Text(
                    text("No managed local models available.", "暂无可用的本地语音模型。"),
                    style = MaterialTheme.typography.bodySmall,
                    color = SpatialTheme.colors.textSecondary,
                )
                is FeatureLoadState.Ready -> {
                    val catalog = localModelsState.value
                    if (catalog == null || catalog.models.isEmpty()) {
                        Text(
                            catalog?.error ?: text(
                                "Enable the voice-local service on your server to download and run local models.",
                                "请在服务端启用 voice-local 服务以下载并运行本地模型。",
                            ),
                            style = MaterialTheme.typography.bodySmall,
                            color = SpatialTheme.colors.textSecondary,
                        )
                    } else {
                        catalog.models.forEachIndexed { index, model ->
                            if (index > 0) SettingsDivider()
                            LocalVoiceModelRow(
                                model = model,
                                busy = busyModelId == model.id,
                                text = text,
                                onAction = { action -> onAction(model.id, action) },
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun LocalVoiceModelRow(
    model: com.outcomego.mobile.core.VoiceLocalModelView,
    busy: Boolean,
    text: (String, String) -> String,
    onAction: (String) -> Unit,
) {
    Column(Modifier.fillMaxWidth().padding(vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(
                    "${model.name} · ${model.task.uppercase()}",
                    fontWeight = FontWeight.Medium,
                    color = SpatialTheme.colors.textPrimary,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                val sizeLabel = formatModelBytes(model.sizeBytes)
                val statusLabel = "${model.diskStatus} / ${model.memoryStatus}" +
                    if (model.activeLeases > 0) " · ${text("${model.activeLeases} in use", "${model.activeLeases} 个会话使用中")}" else ""
                Text(
                    "$sizeLabel · $statusLabel",
                    style = MaterialTheme.typography.bodySmall,
                    color = SpatialTheme.colors.textSecondary,
                )
            }
            when (model.diskStatus) {
                "not_installed", "failed" -> TextButton(onClick = { onAction("download") }, enabled = !busy) {
                    Text(text("Download", "下载"))
                }
                "downloading", "verifying" -> TextButton(onClick = { onAction("cancel") }, enabled = !busy) {
                    Text(text("Cancel", "取消"), color = SpatialTheme.colors.danger)
                }
                "installed" -> {
                    if (model.memoryStatus == "ready") {
                        TextButton(onClick = { onAction("unload") }, enabled = !busy && model.activeLeases == 0) {
                            Text(text("Unload", "卸载"))
                        }
                    } else {
                        TextButton(onClick = { onAction("warm") }, enabled = !busy && model.memoryStatus != "loading") {
                            Text(if (model.memoryStatus == "loading") text("Loading…", "加载中…") else text("Load", "预热"))
                        }
                    }
                }
            }
        }
        if ((model.diskStatus == "downloading" || model.diskStatus == "verifying") && model.sizeBytes > 0) {
            val progress = (model.downloadedBytes.toFloat() / model.sizeBytes.toFloat()).coerceIn(0f, 1f)
            LinearProgressIndicator(progress = { progress }, modifier = Modifier.fillMaxWidth())
        }
        model.error?.takeIf { it.isNotBlank() }?.let { err ->
            Text(err, style = MaterialTheme.typography.bodySmall, color = SpatialTheme.colors.danger)
        }
    }
}

private fun Boolean?.orFalse(): Boolean = this == true

private fun formatModelBytes(bytes: Long): String {
    if (bytes <= 0L) return "0 MB"
    val mb = bytes / (1024.0 * 1024.0)
    return if (mb >= 1024.0) String.format("%.2f GB", mb / 1024.0) else String.format("%.0f MB", mb)
}

@Composable
private fun VoiceStatus(ok: Boolean, label: String) {
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Box(
            Modifier
                .size(8.dp)
                .clip(CircleShape)
                .background(if (ok) MaterialTheme.colorScheme.tertiary else SpatialTheme.colors.danger),
        )
        Text(label, style = MaterialTheme.typography.bodySmall, color = SpatialTheme.colors.textSecondary)
    }
}

@Composable
private fun VoiceField(title: String, value: String, placeholder: String, hint: String? = null, onChange: (String) -> Unit) {
    Column(Modifier.padding(horizontal = 18.dp, vertical = 14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Text(title, fontWeight = FontWeight.Medium, color = SpatialTheme.colors.textPrimary)
        hint?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = SpatialTheme.colors.textSecondary) }
        SettingsTextField(value, onChange, placeholder)
    }
}

data class BotImageGenerationEntry(
    val id: String,
    val name: String,
    val enabled: Boolean,
)

@Composable
fun ImageGenerationSettingsScreen(
    load: suspend (Boolean) -> Result<ImageGenerationSettings?>,
    save: suspend (ImageGenerationSettings) -> Result<ImageGenerationSettings>,
    test: suspend (ImageModelRef, ImageTestMode) -> Result<ImageTestResult>,
    bots: List<BotImageGenerationEntry> = emptyList(),
    onToggleBot: (String, Boolean) -> Unit = { _, _ -> },
    onBack: () -> Unit,
) {
    val scope = rememberCoroutineScope()
    var view by remember { mutableStateOf<ImageGenerationSettings?>(null) }
    var unsupported by remember { mutableStateOf(false) }
    var loadFailure by remember { mutableStateOf<String?>(null) }
    var attempt by remember { mutableStateOf(0) }
    var model by remember { mutableStateOf<ImageModelRef?>(null) }
    var editModel by remember { mutableStateOf<ImageModelRef?>(null) }
    var limit by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var feedback by remember { mutableStateOf<Pair<Boolean, String>?>(null) }
    val loadErrorText = localizedText("Could not load image generation settings.", "无法加载图片生成设置。")
    val saveErrorText = localizedText("Could not save image generation settings.", "无法保存图片生成设置。")
    val testErrorText = localizedText("Could not test the image model.", "无法测试图片模型。")
    val savedText = localizedText("Image generation settings saved.", "已保存图片生成设置。")
    val validImageText = localizedText("The provider returned a valid image.", "供应商返回了有效的图片。")
    fun applySettings(settings: ImageGenerationSettings) {
        model = settings.model
        editModel = settings.editModel
        limit = settings.maxCallsPerTurn?.toString().orEmpty()
    }
    LaunchedEffect(attempt) {
        loadFailure = null
        load(true).onSuccess { settings ->
            if (settings == null) unsupported = true
            else {
                view = settings
                applySettings(settings)
            }
        }.onFailure { loadFailure = it.message ?: loadErrorText }
    }
    val maximum = limit.trim().toIntOrNull()
    val validLimit = limit.isBlank() || maximum != null && maximum in 1..100
    val generationReady = model?.modelId?.isNotBlank() == true
    val effectiveEdit = editModel ?: model
    val canSave = validLimit && (model == null || generationReady) && (editModel == null || editModel?.modelId?.isNotBlank() == true)
    fun clearModel() {
        model = null
        editModel = null
    }
    fun testModel(ref: ImageModelRef, mode: ImageTestMode) {
        busy = true
        feedback = null
        scope.launch {
            try {
                test(ref.copy(modelId = ref.modelId.trim()), mode).onSuccess {
                    val message = if (it.message == "The provider returned a valid image.") validImageText else it.message
                    feedback = it.ok to message
                }.onFailure { feedback = false to (it.message ?: testErrorText) }
            } finally {
                busy = false
            }
        }
    }
    FeaturePage(localizedText("Image generation", "图片生成"), onBack = onBack, settingsStyle = true) {
        val current = view
        Column(
            Modifier.fillMaxSize().verticalScroll(rememberScrollState()).imePadding()
                .padding(horizontal = SpatialSpacing.md, vertical = 12.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            when {
                unsupported -> Text(localizedText(
                    "Update the server to use image generation.",
                    "请升级服务器以使用图片生成。",
                ))
                loadFailure != null -> {
                    Text(loadFailure.orEmpty(), color = SpatialTheme.colors.danger)
                    TextButton(onClick = { attempt++ }) { Text(localizedText("Try again", "重试")) }
                }
                current == null -> LinearProgressIndicator(Modifier.fillMaxWidth())
                else -> {
                    current.catalogError?.let { reason ->
                        val message = when (reason) {
                            "Could not reach the computer for image generation." -> localizedText(reason, "暂时无法连接电脑以加载图片供应商。")
                            "This computer version does not support image generation." -> localizedText(reason, "当前电脑版本不支持图片生成。")
                            else -> reason
                        }
                        Text(message, color = SpatialTheme.colors.danger)
                    }
                    SettingsGroup {
                        Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                            ImageModelSettingsFields(
                                title = localizedText("Generation model", "生图模型"),
                                selection = model,
                                providers = current.providers,
                                enabled = !busy,
                                onChange = { selected -> if (selected == null) clearModel() else model = selected },
                            )
                            SettingsDivider()
                            Row(verticalAlignment = Alignment.CenterVertically) {
                                Column(Modifier.weight(1f)) {
                                    Text(localizedText("Use a separate edit model", "使用独立改图模型"))
                                    if (editModel == null) Text(
                                        localizedText("Follow generation model", "继承生图模型"),
                                        style = MaterialTheme.typography.bodySmall,
                                        color = SpatialTheme.colors.textSecondary,
                                    )
                                }
                                Switch(
                                    checked = editModel != null,
                                    enabled = generationReady && !busy,
                                    onCheckedChange = { editModel = if (it) model else null },
                                )
                            }
                            if (editModel != null) ImageModelSettingsFields(
                                title = localizedText("Edit model", "改图模型"),
                                selection = editModel,
                                providers = current.providers,
                                enabled = generationReady && !busy,
                                onChange = { editModel = it },
                            )
                            SettingsDivider()
                            SpatialGlassTextField(
                                value = limit,
                                onValueChange = { limit = it },
                                label = localizedText("Image calls per turn", "单回合图片调用上限"),
                                enabled = !busy,
                                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                            )
                            Text(
                                localizedText("Leave blank for unlimited calls. Enter a whole number from 1 to 100.", "留空表示不限。请输入 1 至 100 的整数。"),
                                style = MaterialTheme.typography.bodySmall,
                                color = if (validLimit) SpatialTheme.colors.textSecondary else SpatialTheme.colors.danger,
                            )
                        }
                    }
                    Text(
                        localizedText("Images selected for editing are uploaded to the chosen provider.", "改图时选中的图片会上传给所选供应商。"),
                        style = MaterialTheme.typography.bodySmall,
                    )
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                        SpatialPrimaryButton(
                            label = localizedText("Save", "保存"),
                            enabled = canSave && !busy,
                            onClick = {
                                busy = true
                                feedback = null
                                scope.launch {
                                    try {
                                        val generation = model?.let { it.copy(modelId = it.modelId.trim()) }
                                        val editing = editModel?.let { it.copy(modelId = it.modelId.trim()) }
                                        save(current.copy(model = generation, editModel = editing, maxCallsPerTurn = maximum))
                                            .onSuccess { saved ->
                                                view = saved.copy(providers = current.providers, catalogError = current.catalogError)
                                                applySettings(saved)
                                                feedback = true to savedText
                                            }
                                            .onFailure { feedback = false to (it.message ?: saveErrorText) }
                                    } finally {
                                        busy = false
                                    }
                                }
                            },
                            modifier = Modifier.weight(1f),
                        )
                        TextButton(onClick = ::clearModel, enabled = model != null && !busy) {
                            Text(localizedText("Clear generation model", "清除生图模型"))
                        }
                    }
                    Text(
                        localizedText("Tests make a real request and may incur a charge.", "测试会发起真实请求，可能产生费用。"),
                        style = MaterialTheme.typography.bodySmall,
                    )
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        TextButton(enabled = generationReady && !busy, onClick = { model?.let { testModel(it, ImageTestMode.Generate) } }) {
                            Text(localizedText("Test generation", "测试生成"))
                        }
                        TextButton(
                            enabled = generationReady && effectiveEdit?.modelId?.isNotBlank() == true && !busy,
                            onClick = { effectiveEdit?.let { testModel(it, ImageTestMode.Edit) } },
                        ) {
                            Text(localizedText("Test editing", "测试改图"))
                        }
                    }
                    if (busy) LinearProgressIndicator(Modifier.fillMaxWidth())
                    feedback?.let { (ok, message) ->
                        Text(message, color = if (ok) SpatialTheme.colors.textSecondary else SpatialTheme.colors.danger)
                    }
                    if (bots.isNotEmpty()) {
                        SettingsSectionTitle(localizedText("Bot image generation", "机器人生图开关"))
                        SettingsGroup {
                            Column(Modifier.padding(horizontal = 14.dp, vertical = 4.dp)) {
                                bots.forEachIndexed { index, bot ->
                                    if (index > 0) SettingsDivider()
                                    Row(
                                        Modifier
                                            .fillMaxWidth()
                                            .padding(vertical = 8.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                    ) {
                                        Text(
                                            bot.name,
                                            style = MaterialTheme.typography.bodyLarge,
                                            color = SpatialTheme.colors.textPrimary,
                                            modifier = Modifier.weight(1f),
                                        )
                                        Switch(
                                            checked = bot.enabled,
                                            onCheckedChange = { onToggleBot(bot.id, it) },
                                        )
                                    }
                                }
                            }
                        }
                        if (current.model == null && bots.any { it.enabled }) {
                            Text(
                                localizedText(
                                    "Configure a generation model before using this feature.",
                                    "使用生图能力前，请先配置一个生图模型。",
                                ),
                                style = MaterialTheme.typography.bodySmall,
                                color = SpatialTheme.colors.textSecondary,
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun ImageModelSettingsFields(
    title: String,
    selection: ImageModelRef?,
    providers: List<ImageProvider>,
    enabled: Boolean,
    onChange: (ImageModelRef?) -> Unit,
) {
    val providerId = selection?.providerId.orEmpty()
    val provider = providers.firstOrNull { it.providerId == providerId }
    val providerOptions = (listOf("") + providers.map { it.providerId } + providerId).distinct()
    val manual = localizedText("Enter a model ID", "手动输入模型 ID")
    val supported = localizedText("Supports image editing", "支持改图")
    val editOnly = localizedText("Editing only", "仅支持改图")
    val unsupported = localizedText("Image editing unavailable", "不支持改图")
    val unknown = localizedText("Image editing capability unknown", "改图能力未知")
    val choose = localizedText("Choose a provider", "选择供应商")
    fun capability(model: ImageModel?) = when (model?.editing) {
        true -> if (model.textToImage == false) editOnly else supported
        false -> unsupported
        null -> unknown
    }
    Text(title, style = MaterialTheme.typography.titleSmall)
    DropdownSelectorField(
        selectedValue = providerId,
        options = providerOptions,
        optionLabel = { id -> providers.firstOrNull { it.providerId == id }?.name ?: id.ifBlank { choose } },
        onSelect = { id ->
            if (id != providerId) onChange(id.takeIf(String::isNotBlank)?.let { ImageModelRef(it, "") })
        },
        label = localizedText("Provider", "供应商"),
        enabled = enabled,
        style = SelectorFieldStyle.Settings,
    )
    val candidates = provider?.models.orEmpty()
    val candidate = candidates.firstOrNull { it.modelId == selection?.modelId?.trim() }
    if (candidates.isNotEmpty()) DropdownSelectorField(
        selectedValue = candidate?.modelId.orEmpty(),
        options = listOf("") + candidates.map { it.modelId },
        optionLabel = { id -> candidates.firstOrNull { it.modelId == id }?.let { "${it.name} · ${capability(it)}" } ?: manual },
        onSelect = { id -> onChange(ImageModelRef(providerId, id)) },
        label = localizedText("Model", "模型"),
        enabled = enabled,
        style = SelectorFieldStyle.Settings,
    )
    SpatialGlassTextField(
        value = selection?.modelId.orEmpty(),
        onValueChange = { id -> selection?.let { onChange(it.copy(modelId = id)) } },
        label = localizedText("Model ID", "模型 ID"),
        enabled = enabled && providerId.isNotBlank(),
    )
    if (selection?.modelId?.isNotBlank() == true) {
        Text(capability(candidate), style = MaterialTheme.typography.bodySmall, color = SpatialTheme.colors.textSecondary)
    }
    provider?.message?.let { message ->
        val text = if (message == "No image models were listed. Enter a model ID manually.")
            localizedText(message, "未列出图片模型，请手动输入模型 ID。") else message
        Text(text, style = MaterialTheme.typography.bodySmall, color = SpatialTheme.colors.textSecondary)
    }
}

@Composable
fun WebProviderSettingsScreen(
    state: FeatureLoadState<WebProvidersState>,
    onRetry: () -> Unit,
    onBack: () -> Unit,
    language: AppSettings.Language,
    onSelect: (tool: String, provider: WebProvider) -> Unit,
    onSaveKey: (tool: String, provider: WebProvider, key: String) -> Unit,
    onRemoveKey: (tool: String, provider: WebProvider) -> Unit,
    onCheck: (tool: String, provider: WebProvider) -> Unit,
) {
    val text: (String, String) -> String = { english, chinese -> if (language == AppSettings.Language.Chinese) chinese else english }
    FeaturePage(text("Web providers", "网络服务商"), onBack = onBack, settingsStyle = true) {
        LoadStateContent(state, onRetry) { providers ->
            LazyColumn(
                Modifier.fillMaxSize().padding(horizontal = SpatialSpacing.md),
                verticalArrangement = Arrangement.spacedBy(14.dp),
                contentPadding = PaddingValues(top = 12.dp, bottom = 28.dp),
            ) {
                item {
                    WebProviderTool(
                        text("Search", "搜索"),
                        text("The service bots use to find information on the web.", "Bot 用于在网络上查找信息的服务。"),
                        "search",
                        providers.search,
                        language,
                        onSelect,
                        onSaveKey,
                        onRemoveKey,
                        onCheck,
                    )
                }
                item {
                    WebProviderTool(
                        text("Fetch", "抓取"),
                        text("How bots read a web page without opening their browser.", "Bot 不打开浏览器时读取网页的方式。"),
                        "fetch",
                        providers.fetch,
                        language,
                        onSelect,
                        onSaveKey,
                        onRemoveKey,
                        onCheck,
                    )
                }
            }
        }
    }
}

@Composable
private fun WebProviderTool(
    title: String,
    description: String,
    tool: String,
    providers: List<WebProvider>,
    language: AppSettings.Language,
    onSelect: (String, WebProvider) -> Unit,
    onSaveKey: (String, WebProvider, String) -> Unit,
    onRemoveKey: (String, WebProvider) -> Unit,
    onCheck: (String, WebProvider) -> Unit,
) {
    val text: (String, String) -> String = { english, chinese -> if (language == AppSettings.Language.Chinese) chinese else english }
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        SettingsSectionTitle(title)
        Text(description, style = MaterialTheme.typography.bodySmall, color = SpatialTheme.colors.textSecondary, modifier = Modifier.padding(horizontal = 8.dp))
        providers.forEach { provider ->
            var key by remember(provider.id) { mutableStateOf("") }
            var confirmRemove by remember(provider.id) { mutableStateOf(false) }
            SettingsGroup {
                Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        RadioButton(selected = provider.selected, onClick = { if (provider.ready || !provider.requiresApiKey) onSelect(tool, provider) })
                        Column(Modifier.weight(1f)) {
                            Text(provider.name, fontWeight = FontWeight.SemiBold, color = SpatialTheme.colors.textPrimary)
                            Text(provider.description, style = MaterialTheme.typography.bodySmall, color = SpatialTheme.colors.textSecondary)
                        }
                        Text(
                            if (provider.check?.passed == true) text("Checked", "已检查")
                            else if (provider.requiresApiKey && !provider.ready) text("Add API key", "添加 API 密钥")
                            else text("Not checked", "未检查"),
                            style = MaterialTheme.typography.labelSmall,
                            color = SpatialTheme.colors.textTertiary,
                        )
                    }
                    if (provider.requiresApiKey) {
                        SpatialGlassTextField(
                            value = key,
                            onValueChange = { key = it },
                            label = if (provider.secretSaved) text("Replace API key", "替换 API 密钥") else text("API key", "API 密钥"),
                            visualTransformation = PasswordVisualTransformation(),
                            modifier = Modifier.fillMaxWidth(),
                            singleLine = true,
                        )
                        Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                            SpatialPrimaryButton(
                                label = text("Save", "保存"),
                                onClick = { onSaveKey(tool, provider, key); key = "" },
                                enabled = key.isNotBlank(),
                                modifier = Modifier.weight(1f),
                            )
                            if (provider.secretSaved && !provider.selected) {
                                TextButton(onClick = { confirmRemove = true }) {
                                    Text(text("Remove key", "删除密钥"), color = SpatialTheme.colors.danger)
                                }
                            }
                            TextButton(onClick = { onCheck(tool, provider) }, enabled = provider.ready || key.isNotBlank()) {
                                Text(text("Check", "检查"))
                            }
                        }
                    }
                    provider.check?.let { check ->
                        Text(
                            check.message,
                            color = if (check.passed) MaterialTheme.colorScheme.tertiary else SpatialTheme.colors.danger,
                            style = MaterialTheme.typography.bodySmall,
                        )
                    }
                    if (confirmRemove) {
                        AlertDialog(
                            onDismissRequest = { confirmRemove = false },
                            containerColor = SpatialTheme.colors.glassOverlay,
                            title = { Text(text("Remove API key?", "删除 API 密钥？")) },
                            text = { Text(text("The saved key for ${provider.name} will be removed from the server.", "服务器将删除 ${provider.name} 的已保存密钥。")) },
                            confirmButton = {
                                TextButton(onClick = { confirmRemove = false; onRemoveKey(tool, provider) }) {
                                    Text(text("Remove", "删除"), color = SpatialTheme.colors.danger)
                                }
                            },
                            dismissButton = {
                                TextButton(onClick = { confirmRemove = false }) { Text(text("Cancel", "取消")) }
                            },
                        )
                    }
                }
            }
        }
    }
}
