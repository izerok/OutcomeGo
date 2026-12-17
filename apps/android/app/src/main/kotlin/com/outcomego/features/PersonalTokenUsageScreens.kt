@file:OptIn(androidx.compose.material3.ExperimentalMaterial3Api::class)

package com.outcomego.features

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.outcomego.android.ui.designsystem.SpatialSecondaryButton
import com.outcomego.android.ui.designsystem.SpatialSpacing
import com.outcomego.android.ui.designsystem.SpatialTheme
import com.outcomego.android.ui.screens.directory.BotAvatar
import com.outcomego.android.ui.screens.directory.ServerBotAvatar
import com.outcomego.android.data.Conversation
import com.outcomego.mobile.core.PersonalTokenUsageDetailsView
import com.outcomego.mobile.core.PersonalUsageBotItem
import com.outcomego.mobile.core.PersonalUsageModelItem
import com.outcomego.mobile.core.PersonalUsagePeriod
import com.outcomego.mobile.core.PersonalUsagePeriodBucket
import com.outcomego.mobile.core.PersonalUsageTaskTypeItem
import com.outcomego.mobile.core.TokenUsageMetrics
import com.outcomego.mobile.core.UsageTaskType
import java.text.NumberFormat
import java.util.Locale

enum class PersonalUsageDetailDimension {
    PERIOD,
    MODEL,
    BOT,
    TASK_TYPE,
}

private fun formatPeriodLabel(period: PersonalUsagePeriod, isChinese: Boolean): String = when (period) {
    PersonalUsagePeriod.TODAY -> if (isChinese) "今日" else "Today"
    PersonalUsagePeriod.LAST_7_DAYS -> if (isChinese) "近 7 天" else "Last 7 days"
    PersonalUsagePeriod.LAST_30_DAYS -> if (isChinese) "近 30 天" else "Last 30 days"
    PersonalUsagePeriod.CURRENT_MONTH -> if (isChinese) "本月" else "This month"
    PersonalUsagePeriod.ALL -> if (isChinese) "全部" else "All time"
}

private fun formatTaskTypeLabel(type: UsageTaskType, isChinese: Boolean): String = when (type) {
    UsageTaskType.CHAT -> if (isChinese) "对话" else "Chat"
    UsageTaskType.ROUTINE -> if (isChinese) "定时任务" else "Routine"
    UsageTaskType.CLOUD_COMPUTER -> if (isChinese) "云电脑" else "Cloud computer"
    UsageTaskType.OTHER -> if (isChinese) "其他 / 后台" else "Other / Background"
}

private fun trimTrailingZeros(raw: String): String {
    if (!raw.contains('.')) return raw
    return raw.trimEnd('0').trimEnd('.')
}

private fun formatTokenCount(
    value: Long?,
    status: String?,
    isChinese: Boolean,
): String {
    if (status == "empty") return "0"
    if (value == null) return if (isChinese) "未知" else "Unknown"
    val absVal = kotlin.math.abs(value.toDouble())
    if (absVal >= 1_000_000_000.0) {
        return "${trimTrailingZeros(String.format(Locale.US, "%.2f", value / 1_000_000_000.0))}B"
    }
    if (absVal >= 1_000_000.0) {
        return "${trimTrailingZeros(String.format(Locale.US, "%.2f", value / 1_000_000.0))}M"
    }
    if (absVal >= 10_000.0) {
        return "${trimTrailingZeros(String.format(Locale.US, "%.1f", value / 1_000.0))}K"
    }
    val locale = if (isChinese) Locale.CHINA else Locale.US
    return NumberFormat.getIntegerInstance(locale).format(value)
}

private fun formatRatioPercent(part: Long?, whole: Long?): String? {
    if (part == null || whole == null || whole <= 0L || part < 0L) return null
    val pct = (kotlin.math.round((part.toDouble() / whole.toDouble()) * 1000.0) / 10.0).coerceIn(0.0, 100.0)
    return trimTrailingZeros(String.format(Locale.US, "%.1f", pct))
}

private fun formatInteger(value: Int, isChinese: Boolean): String =
    formatTokenCount(value.toLong(), null, isChinese)

private fun personalUsageStatusNotice(
    view: PersonalTokenUsageDetailsView,
    isChinese: Boolean,
): String? = when (view.status) {
    "empty" -> if (isChinese) "该周期内暂无模型调用记录。" else "No model calls recorded in this period."
    "partial" -> if (isChinese) {
        "另有 ${view.summary.unknownInvocationCount} 次调用上游未返回 Token 数据，未计入合计。"
    } else {
        "Some calls (${view.summary.unknownInvocationCount}) did not report token counts and are excluded from totals."
    }
    "unknown" -> if (isChinese) {
        "该周期内的调用均未收到上游返回的 Token 数据。"
    } else {
        "Upstream providers did not return token counts for calls in this period."
    }
    else -> null
}

@Composable
fun PersonalTokenUsageCard(
    period: PersonalUsagePeriod,
    state: FeatureLoadState<PersonalTokenUsageDetailsView>,
    unsupported: Boolean,
    language: AppSettings.Language,
    onPeriodChange: (PersonalUsagePeriod) -> Unit,
    onRefresh: () -> Unit,
    onViewDetails: () -> Unit,
) {
    val isChinese = language == AppSettings.Language.Chinese
    val text: (String, String) -> String = { en, zh -> if (isChinese) zh else en }
    var periodMenuExpanded by remember { mutableStateOf(false) }

    SettingsGroup {
        Column(
            modifier = Modifier.padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = text("Token usage", "Token 用量"),
                        style = MaterialTheme.typography.titleSmall,
                        fontWeight = FontWeight.SemiBold,
                        color = SpatialTheme.colors.textPrimary,
                    )
                    Text(
                        text = text(
                            "Local statistics across models, bots, and task types.",
                            "按模型、机器人与任务类型统计本机消耗。",
                        ),
                        style = MaterialTheme.typography.bodySmall,
                        color = SpatialTheme.colors.textSecondary,
                    )
                }
                Box {
                    TextButton(onClick = { periodMenuExpanded = true }) {
                        Text(formatPeriodLabel(period, isChinese))
                    }
                    DropdownMenu(
                        expanded = periodMenuExpanded,
                        onDismissRequest = { periodMenuExpanded = false },
                    ) {
                        PersonalUsagePeriod.entries.forEach { candidate ->
                            DropdownMenuItem(
                                text = { Text(formatPeriodLabel(candidate, isChinese)) },
                                onClick = {
                                    periodMenuExpanded = false
                                    onPeriodChange(candidate)
                                },
                            )
                        }
                    }
                }
            }

            when {
                unsupported -> {
                    Text(
                        text = text(
                            "This server version does not support detailed token usage statistics yet.",
                            "当前服务端版本暂不支持详细用量统计，升级服务端后即可查看。",
                        ),
                        style = MaterialTheme.typography.bodySmall,
                        color = SpatialTheme.colors.textSecondary,
                    )
                }
                state is FeatureLoadState.Loading -> {
                    Text(
                        text = text("Loading token usage…", "正在加载用量…"),
                        style = MaterialTheme.typography.bodySmall,
                        color = SpatialTheme.colors.textSecondary,
                    )
                }
                state is FeatureLoadState.Failure -> {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Text(
                            text = state.message,
                            modifier = Modifier.weight(1f),
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.error,
                        )
                        SpatialSecondaryButton(
                            label = text("Try again", "重试"),
                            onClick = onRefresh,
                        )
                    }
                }
                state is FeatureLoadState.Ready -> {
                    val data = state.value
                    PersonalUsageMetricsGrid(data = data, isChinese = isChinese)
                    personalUsageStatusNotice(data, isChinese)?.let { notice ->
                        Text(
                            text = notice,
                            style = MaterialTheme.typography.bodySmall,
                            color = if (data.status == "empty") SpatialTheme.colors.textSecondary else SpatialTheme.colors.accent,
                        )
                    }
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        SpatialSecondaryButton(
                            label = text("Refresh", "刷新"),
                            onClick = onRefresh,
                            modifier = Modifier.weight(1f),
                        )
                        SpatialSecondaryButton(
                            label = text("View details", "查看详细统计"),
                            onClick = onViewDetails,
                            modifier = Modifier.weight(1.4f),
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun PersonalUsageMetricsGrid(
    data: PersonalTokenUsageDetailsView,
    isChinese: Boolean,
) {
    val text: (String, String) -> String = { en, zh -> if (isChinese) zh else en }
    val cachedTokens = data.summary.cachedInputTokens
    val cacheRate = formatRatioPercent(cachedTokens, data.summary.inputTokens)
    val cacheBadge = cacheRate?.let { "$it%" }
    val cachedNote = cachedTokens?.takeIf { it > 0L }?.let {
        val count = formatTokenCount(it, null, isChinese)
        if (isChinese) "缓存 $count" else "Cached $count"
    }
    val reasoningTokens = data.summary.reasoningTokens
    val reasoningRate = reasoningTokens?.takeIf { it > 0L }?.let {
        formatRatioPercent(it, data.summary.outputTokens)
    }
    val reasoningBadge = reasoningRate?.let { "$it%" }
    val reasoningNote = reasoningTokens?.takeIf { it > 0L }?.let {
        val count = formatTokenCount(it, null, isChinese)
        if (isChinese) "推理 $count" else "Reasoning $count"
    }
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            PersonalMetricTile(
                label = text("Total tokens", "总 Token 数"),
                value = formatTokenCount(data.summary.totalTokens, data.status, isChinese),
                subtitle = null,
                modifier = Modifier.weight(1f),
            )
            PersonalMetricTile(
                label = text("Invocations", "调用次数"),
                value = formatInteger(data.summary.invocationCount, isChinese),
                subtitle = null,
                modifier = Modifier.weight(1f),
            )
        }
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            PersonalMetricTile(
                label = text("Input tokens", "输入 Token"),
                value = formatTokenCount(data.summary.inputTokens, data.status, isChinese),
                badge = cacheBadge,
                subtitle = cachedNote,
                modifier = Modifier.weight(1f),
            )
            PersonalMetricTile(
                label = text("Output tokens", "输出 Token"),
                value = formatTokenCount(data.summary.outputTokens, data.status, isChinese),
                badge = reasoningBadge,
                subtitle = reasoningNote,
                modifier = Modifier.weight(1f),
            )
        }
    }
}

@Composable
private fun PersonalMetricTile(
    label: String,
    value: String,
    subtitle: String?,
    modifier: Modifier = Modifier,
    badge: String? = null,
) {
    Column(
        modifier = modifier
            .clip(RoundedCornerShape(12.dp))
            .background(SpatialTheme.colors.textPrimary.copy(alpha = 0.04f))
            .padding(horizontal = 12.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Text(
                text = label,
                modifier = Modifier.weight(1f),
                style = MaterialTheme.typography.labelSmall,
                color = SpatialTheme.colors.textSecondary,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            if (badge != null) {
                Text(
                    text = badge,
                    modifier = Modifier
                        .clip(RoundedCornerShape(6.dp))
                        .background(SpatialTheme.colors.textPrimary.copy(alpha = 0.07f))
                        .padding(horizontal = 5.dp, vertical = 2.dp),
                    style = MaterialTheme.typography.labelSmall,
                    fontWeight = FontWeight.Medium,
                    color = SpatialTheme.colors.textSecondary,
                    maxLines = 1,
                )
            }
        }
        Text(
            text = value,
            style = MaterialTheme.typography.titleMedium,
            fontWeight = FontWeight.SemiBold,
            color = SpatialTheme.colors.textPrimary,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
        if (subtitle != null) {
            Text(
                text = subtitle,
                style = MaterialTheme.typography.labelSmall,
                color = SpatialTheme.colors.textSecondary,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

@Composable
fun PersonalTokenUsageDetailScreen(
    period: PersonalUsagePeriod,
    state: FeatureLoadState<PersonalTokenUsageDetailsView>,
    providers: List<ProviderConnection>,
    conversations: List<Conversation> = emptyList(),
    language: AppSettings.Language,
    onPeriodChange: (PersonalUsagePeriod) -> Unit,
    onRefresh: () -> Unit,
    onBack: () -> Unit,
) {
    val isChinese = language == AppSettings.Language.Chinese
    val text: (String, String) -> String = { en, zh -> if (isChinese) zh else en }
    var activeDimension by remember { mutableStateOf(PersonalUsageDetailDimension.PERIOD) }
    var periodMenuExpanded by remember { mutableStateOf(false) }

    FeaturePage(
        title = text("Token usage details", "Token 用量详情"),
        onBack = onBack,
        settingsStyle = true,
    ) {
        LoadStateContent(state, onRefresh) { data ->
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
                            modifier = Modifier.padding(16.dp),
                            verticalArrangement = Arrangement.spacedBy(12.dp),
                        ) {
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.SpaceBetween,
                            ) {
                                Text(
                                    text = text("Reporting window", "统计周期"),
                                    style = MaterialTheme.typography.bodyMedium,
                                    color = SpatialTheme.colors.textPrimary,
                                )
                                Box {
                                    TextButton(onClick = { periodMenuExpanded = true }) {
                                        Text(formatPeriodLabel(period, isChinese))
                                    }
                                    DropdownMenu(
                                        expanded = periodMenuExpanded,
                                        onDismissRequest = { periodMenuExpanded = false },
                                    ) {
                                        PersonalUsagePeriod.entries.forEach { candidate ->
                                            DropdownMenuItem(
                                                text = { Text(formatPeriodLabel(candidate, isChinese)) },
                                                onClick = {
                                                    periodMenuExpanded = false
                                                    onPeriodChange(candidate)
                                                },
                                            )
                                        }
                                    }
                                }
                            }
                            PersonalUsageMetricsGrid(data = data, isChinese = isChinese)
                            personalUsageStatusNotice(data, isChinese)?.let { notice ->
                                Text(
                                    text = notice,
                                    style = MaterialTheme.typography.bodySmall,
                                    color = if (data.status == "empty") SpatialTheme.colors.textSecondary else SpatialTheme.colors.accent,
                                )
                            }
                            SettingsSegmented(
                                choices = PersonalUsageDetailDimension.entries,
                                selected = activeDimension,
                                label = { dim ->
                                    when (dim) {
                                        PersonalUsageDetailDimension.PERIOD -> text("Period", "按周期")
                                        PersonalUsageDetailDimension.MODEL -> text("Model", "按模型")
                                        PersonalUsageDetailDimension.BOT -> text("Bot", "按 Bot")
                                        PersonalUsageDetailDimension.TASK_TYPE -> text("Tasks", "任务类型")
                                    }
                                },
                                onSelected = { activeDimension = it },
                            )
                        }
                    }
                }

                if (data.status == "empty") {
                    item {
                        SettingsGroup {
                            Box(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(24.dp),
                                contentAlignment = Alignment.Center,
                            ) {
                                Text(
                                    text = text("No model calls recorded in this period.", "该周期内暂无模型调用记录。"),
                                    style = MaterialTheme.typography.bodyMedium,
                                    color = SpatialTheme.colors.textSecondary,
                                )
                            }
                        }
                    }
                } else {
                    when (activeDimension) {
                        PersonalUsageDetailDimension.PERIOD -> {
                            item {
                                PeriodTrendCard(buckets = data.byPeriod, isChinese = isChinese)
                            }
                            val activeBuckets = data.byPeriod.filter { it.metrics.invocationCount > 0 }.reversed()
                            items(activeBuckets, key = { it.bucketKey }) { bucket ->
                                SettingsGroup {
                                    Row(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .padding(horizontal = 16.dp, vertical = 12.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                    ) {
                                        Column(modifier = Modifier.weight(1f)) {
                                            Text(
                                                text = bucket.bucketKey,
                                                style = MaterialTheme.typography.bodyMedium,
                                                fontWeight = FontWeight.Medium,
                                                color = SpatialTheme.colors.textPrimary,
                                            )
                                            Text(
                                                text = if (isChinese) {
                                                    "输入 ${formatTokenCount(bucket.metrics.inputTokens, null, true)} · 输出 ${formatTokenCount(bucket.metrics.outputTokens, null, true)} · ${bucket.metrics.invocationCount} 次"
                                                } else {
                                                    "In ${formatTokenCount(bucket.metrics.inputTokens, null, false)} · Out ${formatTokenCount(bucket.metrics.outputTokens, null, false)} · ${bucket.metrics.invocationCount} calls"
                                                },
                                                style = MaterialTheme.typography.bodySmall,
                                                color = SpatialTheme.colors.textSecondary,
                                            )
                                        }
                                        Text(
                                            text = formatTokenCount(bucket.metrics.totalTokens, null, isChinese),
                                            style = MaterialTheme.typography.bodyMedium,
                                            fontWeight = FontWeight.SemiBold,
                                            color = SpatialTheme.colors.textPrimary,
                                        )
                                    }
                                }
                            }
                        }
                        PersonalUsageDetailDimension.MODEL -> {
                            items(data.byModel, key = { it.key }) { item ->
                                val resolved = resolveAndroidModelDisplay(item, providers, isChinese)
                                BreakdownMetricCard(
                                    primary = resolved.first,
                                    secondary = resolved.second,
                                    metrics = item.metrics,
                                    sharePercent = item.sharePercent,
                                    isChinese = isChinese,
                                )
                            }
                        }
                        PersonalUsageDetailDimension.BOT -> {
                            items(data.byBot, key = { it.key }) { item ->
                                val matchedConversation = remember(item.botId, conversations) {
                                    item.botId?.let { id ->
                                        conversations.firstOrNull { it.isBot && it.botId == id }
                                    }
                                }
                                BreakdownMetricCard(
                                    primary = resolveAndroidBotDisplay(item, isChinese),
                                    secondary = null,
                                    metrics = item.metrics,
                                    sharePercent = item.sharePercent,
                                    isChinese = isChinese,
                                    leading = if (!item.system && !item.deleted && item.botId != null) {
                                        {
                                            if (matchedConversation != null) {
                                                BotAvatar(conversation = matchedConversation, size = 26.dp)
                                            } else {
                                                val parsedColor = remember(item.botColor) {
                                                    runCatching {
                                                        androidx.compose.ui.graphics.Color(
                                                            android.graphics.Color.parseColor(
                                                                item.botColor?.takeIf(String::isNotBlank) ?: "#4f7cff",
                                                            ),
                                                        )
                                                    }.getOrElse { androidx.compose.ui.graphics.Color(0xFF4F7CFF) }
                                                }
                                                ServerBotAvatar(
                                                    icon = item.botIcon?.takeIf(String::isNotBlank) ?: "chip",
                                                    fill = parsedColor,
                                                    size = 26.dp,
                                                )
                                            }
                                        }
                                    } else {
                                        null
                                    },
                                )
                            }
                        }
                        PersonalUsageDetailDimension.TASK_TYPE -> {
                            items(data.byTaskType, key = { it.taskType.wireValue }) { item ->
                                BreakdownMetricCard(
                                    primary = formatTaskTypeLabel(item.taskType, isChinese),
                                    secondary = null,
                                    metrics = item.metrics,
                                    sharePercent = item.sharePercent,
                                    isChinese = isChinese,
                                )
                            }
                        }
                    }
                }

                item {
                    SpatialSecondaryButton(
                        label = text("Refresh", "刷新"),
                        onClick = onRefresh,
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
            }
        }
    }
}

@Composable
private fun PeriodTrendCard(
    buckets: List<PersonalUsagePeriodBucket>,
    isChinese: Boolean,
) {
    val maxTokens = (buckets.mapNotNull { it.metrics.totalTokens }.maxOrNull() ?: 1L).coerceAtLeast(1L)
    SettingsGroup {
        Column(
            modifier = Modifier.padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text(
                text = if (isChinese) "周期趋势" else "Usage trend",
                style = MaterialTheme.typography.labelMedium,
                color = SpatialTheme.colors.textSecondary,
            )
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(96.dp),
                verticalAlignment = Alignment.Bottom,
                horizontalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                buckets.forEach { bucket ->
                    val tokens = bucket.metrics.totalTokens ?: 0L
                    val fraction = if (tokens > 0L) {
                        (tokens.toFloat() / maxTokens.toFloat()).coerceIn(0.06f, 1f)
                    } else {
                        0.03f
                    }
                    Box(
                        modifier = Modifier
                            .weight(1f)
                            .fillMaxHeight(fraction)
                            .clip(RoundedCornerShape(topStart = 3.dp, topEnd = 3.dp))
                            .background(
                                if (tokens > 0L) SpatialTheme.colors.textPrimary.copy(alpha = 0.75f)
                                else SpatialTheme.colors.textPrimary.copy(alpha = 0.1f),
                            ),
                    )
                }
            }
            if (buckets.isNotEmpty()) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Text(
                        text = buckets.first().label,
                        style = MaterialTheme.typography.labelSmall,
                        color = SpatialTheme.colors.textSecondary,
                    )
                    Text(
                        text = buckets.last().label,
                        style = MaterialTheme.typography.labelSmall,
                        color = SpatialTheme.colors.textSecondary,
                    )
                }
            }
        }
    }
}

@Composable
private fun BreakdownMetricCard(
    primary: String,
    secondary: String?,
    metrics: TokenUsageMetrics,
    sharePercent: Double,
    isChinese: Boolean,
    leading: (@Composable () -> Unit)? = null,
) {
    SettingsGroup {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 16.dp, vertical = 12.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                if (leading != null) {
                    leading()
                    Spacer(Modifier.width(10.dp))
                }
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = primary,
                        style = MaterialTheme.typography.bodyMedium,
                        fontWeight = FontWeight.SemiBold,
                        color = SpatialTheme.colors.textPrimary,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    if (!secondary.isNullOrBlank()) {
                        Text(
                            text = secondary,
                            style = MaterialTheme.typography.labelSmall,
                            color = SpatialTheme.colors.textSecondary,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
                Spacer(Modifier.width(8.dp))
                Column(horizontalAlignment = Alignment.End) {
                    Text(
                        text = formatTokenCount(metrics.totalTokens, null, isChinese),
                        style = MaterialTheme.typography.bodyMedium,
                        fontWeight = FontWeight.SemiBold,
                        color = SpatialTheme.colors.textPrimary,
                    )
                    Text(
                        text = String.format(Locale.US, "%.1f%%", sharePercent),
                        style = MaterialTheme.typography.labelSmall,
                        color = SpatialTheme.colors.textSecondary,
                    )
                }
            }
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(6.dp)
                    .clip(RoundedCornerShape(999.dp))
                    .background(SpatialTheme.colors.textPrimary.copy(alpha = 0.08f)),
            ) {
                val fillFraction = if (sharePercent > 0.0) {
                    (sharePercent.toFloat() / 100f).coerceIn(0.02f, 1f)
                } else {
                    0f
                }
                if (fillFraction > 0f) {
                    Box(
                        modifier = Modifier
                            .fillMaxHeight()
                            .fillMaxWidth(fillFraction)
                            .clip(RoundedCornerShape(999.dp))
                            .background(SpatialTheme.colors.textPrimary.copy(alpha = 0.75f)),
                    )
                }
            }
            val cacheRate = metrics.cachedInputTokens?.takeIf { it > 0L }?.let {
                formatRatioPercent(it, metrics.inputTokens)
            }
            val cachePart = if (cacheRate != null) {
                if (isChinese) " · 缓存命中 $cacheRate%" else " · $cacheRate% cached"
            } else {
                ""
            }
            Text(
                text = if (isChinese) {
                    "输入 ${formatTokenCount(metrics.inputTokens, null, true)}$cachePart · 输出 ${formatTokenCount(metrics.outputTokens, null, true)} · ${metrics.invocationCount} 次调用"
                } else {
                    "In ${formatTokenCount(metrics.inputTokens, null, false)}$cachePart · Out ${formatTokenCount(metrics.outputTokens, null, false)} · ${metrics.invocationCount} calls"
                },
                style = MaterialTheme.typography.labelSmall,
                color = SpatialTheme.colors.textSecondary,
            )
        }
    }
}

private fun resolveAndroidModelDisplay(
    item: PersonalUsageModelItem,
    providers: List<ProviderConnection>,
    isChinese: Boolean,
): Pair<String, String?> {
    val matchedProvider = item.providerId?.let { id -> providers.firstOrNull { it.id == id } }
    val providerLabel = matchedProvider?.name ?: item.providerName ?: item.providerId
    val modelLabel = item.modelName ?: item.modelId
    return if (modelLabel != null) {
        modelLabel to providerLabel
    } else {
        (if (isChinese) "未知模型" else "Unknown model") to providerLabel
    }
}

private fun resolveAndroidBotDisplay(
    item: PersonalUsageBotItem,
    isChinese: Boolean,
): String = when {
    item.system -> if (isChinese) "系统 / 后台任务" else "System / Background"
    item.deleted || item.botName.isNullOrBlank() -> if (isChinese) "已删除的机器人" else "Deleted bot"
    else -> item.botName.orEmpty()
}
