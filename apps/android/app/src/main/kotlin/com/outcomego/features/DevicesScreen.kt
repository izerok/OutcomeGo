@file:OptIn(
    androidx.compose.material3.ExperimentalMaterial3Api::class,
    androidx.compose.foundation.layout.ExperimentalLayoutApi::class,
)

package com.outcomego.features

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Computer
import androidx.compose.material.icons.outlined.Dns
import androidx.compose.material.icons.outlined.Language
import androidx.compose.material.icons.outlined.Laptop
import androidx.compose.material.icons.outlined.PhoneAndroid
import androidx.compose.material.icons.outlined.PhoneIphone
import androidx.compose.material.icons.outlined.Terminal
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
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
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.unit.dp
import com.outcomego.android.ui.designsystem.SpatialAmbientCanvas
import com.outcomego.android.ui.designsystem.SpatialGlassTextField
import com.outcomego.android.ui.designsystem.SpatialRadii
import com.outcomego.android.ui.designsystem.SpatialSecondaryButton
import com.outcomego.android.ui.designsystem.SpatialSpacing
import com.outcomego.android.ui.designsystem.SpatialTheme
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import java.time.Duration
import java.time.Instant
import java.time.OffsetDateTime

/** A kick that still needs its confirmation; cancelling is the default. */
private sealed interface DeviceKickTarget {
    val label: String
    data class Node(val node: DeviceNode) : DeviceKickTarget {
        override val label: String get() = node.label
    }
    data class Client(val client: DeviceClient) : DeviceKickTarget {
        override val label: String get() = client.label
    }
}

/**
 * The devices page: the center, the execution nodes bots can act through, and the signed-in
 * interface clients, in three groups. Capability chips a node lacks stay visible but weakened.
 */
@Composable
fun DevicesScreen(
    load: suspend () -> Result<DevicesState>,
    renameNode: suspend (String, String) -> Result<Unit>,
    setNodeEnabled: suspend (String, Boolean) -> Result<Unit>,
    revokeNode: suspend (String) -> Result<Unit>,
    kickClient: suspend (String) -> Result<Unit>,
    redispatchMismatch: suspend (String, String) -> Result<Unit>,
    dismissMismatch: suspend (String) -> Result<Unit>,
    onBack: () -> Unit,
) {
    val chinese = LocalAppLanguage.current == AppSettings.Language.Chinese
    val text: (String, String) -> String = { english, chineseText -> if (chinese) chineseText else english }
    val scope = rememberCoroutineScope()
    var state by remember { mutableStateOf<DevicesState?>(null) }
    var loadFailed by remember { mutableStateOf(false) }
    var attempt by remember { mutableStateOf(0) }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var renaming by remember { mutableStateOf<DeviceNode?>(null) }
    var renameDraft by remember { mutableStateOf("") }
    var kicking by remember { mutableStateOf<DeviceKickTarget?>(null) }
    val failureText = text("The request failed. Try again.", "请求失败，请重试。")

    LaunchedEffect(attempt) {
        loadFailed = false
        load().onSuccess { state = it }
            .onFailure { if (it is CancellationException) throw it; loadFailed = true }
    }

    fun refresh() { scope.launch { load().onSuccess { state = it } } }
    fun run(action: suspend () -> Result<Unit>) {
        if (busy) return
        busy = true
        error = null
        scope.launch {
            try {
                action().onSuccess { refresh() }
                    .onFailure {
                        if (it is CancellationException) throw it
                        error = it.message?.takeIf(String::isNotBlank) ?: failureText
                    }
            } finally {
                busy = false
            }
        }
    }

    SpatialAmbientCanvas {
        FeaturePage(text("Devices", "设备"), onBack = onBack, settingsStyle = true) {
            val current = state
            if (current == null) {
                Column(
                    Modifier.fillMaxSize().padding(SpatialSpacing.md),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Text(
                        if (loadFailed) text("Could not load devices.", "无法加载设备。")
                        else text("Loading…", "加载中…"),
                        color = SpatialTheme.colors.textSecondary,
                    )
                    if (loadFailed) SpatialSecondaryButton(text("Retry", "重试"), onClick = { attempt++ })
                }
            } else LazyColumn(
                Modifier.fillMaxSize().padding(horizontal = SpatialSpacing.md).testTag("devices-page"),
                verticalArrangement = Arrangement.spacedBy(8.dp),
                contentPadding = PaddingValues(top = 12.dp, bottom = 28.dp),
            ) {
                error?.let { message ->
                    item {
                        Text(message, color = SpatialTheme.colors.danger, modifier = Modifier.padding(horizontal = 8.dp))
                    }
                }
                current.center?.let { center ->
                    item { SettingsSectionTitle(text("Center", "中心")) }
                    item {
                        SettingsGroup {
                            DeviceRow(
                                online = center.online,
                                icon = Icons.Outlined.Dns,
                                title = center.label.ifBlank { text("Center", "中心") },
                                detail = listOf(
                                    if (center.online) text("Online", "在线") else text("Offline", "离线"),
                                    text("${center.botsRunning} bots running", "${center.botsRunning} 个 bot 正在运行"),
                                ).joinToString(" · "),
                                chips = center.capabilities.map { it to true },
                                dimmed = !center.online,
                            )
                        }
                    }
                }
                item { SettingsSectionTitle(text("Execution nodes", "执行节点")) }
                item {
                    SettingsGroup {
                        if (current.nodes.isEmpty()) {
                            DeviceEmptyRow(
                                icon = Icons.Outlined.Laptop,
                                title = text("No execution nodes yet", "还没有执行节点"),
                                detail = text(
                                    "Install OutcomeGo on a Mac or Windows PC and sign in, and that computer will appear here as the bots' hands.",
                                    "在 Mac 或 Windows 电脑上装好 OutcomeGo 并登录，这台电脑就会作为 bot 的手脚出现在这里。",
                                ),
                            )
                        }
                        current.nodes.forEachIndexed { index, node ->
                            if (index > 0) SettingsDivider()
                            DeviceRow(
                                online = node.online && node.enabled && !node.revoked,
                                icon = nodeIcon(node),
                                title = node.label,
                                detail = nodeDetail(node, chinese, text),
                                currentTask = node.currentTask,
                                chips = node.capabilities?.entries?.map { (key, available) ->
                                    capabilityLabel(key, node.shellKind, chinese) to available
                                },
                                capabilityNote = if (node.capabilities == null) {
                                    text("Capability not reported yet", "尚未上报能力")
                                } else null,
                                dimmed = !node.online,
                                testTag = "device-node-${node.machineId}",
                            ) {
                                TextButton(
                                    onClick = { renameDraft = node.label; renaming = node },
                                    enabled = !busy,
                                ) { Text(text("Rename", "重命名")) }
                                if (node.revoked || !node.enabled) {
                                    TextButton(
                                        onClick = { run { setNodeEnabled(node.machineId, true) } },
                                        enabled = !busy,
                                    ) {
                                        Text(if (node.revoked) text("Re-enable", "重新启用") else text("Enable", "启用"))
                                    }
                                }
                                if (!node.revoked) {
                                    TextButton(
                                        onClick = { kicking = DeviceKickTarget.Node(node) },
                                        enabled = !busy,
                                    ) {
                                        Text(
                                            if (node.online) text("Kick offline", "踢下线") else text("Revoke", "吊销"),
                                            color = SpatialTheme.colors.danger,
                                        )
                                    }
                                }
                            }
                        }
                    }
                }
                current.mismatches.forEach { mismatch ->
                    item {
                        DeviceMismatchStrip(
                            mismatch = mismatch,
                            chinese = chinese,
                            text = text,
                            busy = busy,
                            onRedispatch = { machineId -> run { redispatchMismatch(mismatch.id, machineId) } },
                            onDismiss = { run { dismissMismatch(mismatch.id) } },
                        )
                    }
                }
                item { SettingsSectionTitle(text("Interface clients", "界面客户端")) }
                item {
                    SettingsGroup {
                        if (current.clients.isEmpty()) {
                            DeviceEmptyRow(
                                icon = Icons.Outlined.PhoneAndroid,
                                title = text("No interface clients yet", "还没有界面客户端"),
                                detail = text(
                                    "Signed-in phones, desktop windows and browser tabs appear here.",
                                    "已登录的手机、桌面窗口和浏览器标签页会出现在这里。",
                                ),
                            )
                        }
                        current.clients.forEachIndexed { index, client ->
                            if (index > 0) SettingsDivider()
                            DeviceRow(
                                online = client.online,
                                icon = clientIcon(client),
                                title = client.label,
                                detail = clientDetail(client, chinese, text),
                                dimmed = !client.online,
                                testTag = "device-client-${client.sessionId}",
                            ) {
                                TextButton(
                                    onClick = { kicking = DeviceKickTarget.Client(client) },
                                    enabled = !busy,
                                ) { Text(text("Kick offline", "踢下线"), color = SpatialTheme.colors.danger) }
                            }
                        }
                    }
                }
            }
        }
    }

    renaming?.let { node ->
        AlertDialog(
            onDismissRequest = { renaming = null },
            containerColor = SpatialTheme.colors.glassOverlay,
            title = { Text(text("Rename device", "重命名设备")) },
            text = {
                SpatialGlassTextField(
                    value = renameDraft,
                    onValueChange = { renameDraft = it },
                    label = text("Device name", "设备名称"),
                    modifier = Modifier.fillMaxWidth().testTag("device-rename-field"),
                )
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        val label = renameDraft.trim()
                        renaming = null
                        if (label.isNotEmpty() && label != node.label) {
                            run { renameNode(node.machineId, label) }
                        }
                    },
                    enabled = renameDraft.isNotBlank(),
                ) { Text(text("Save", "保存")) }
            },
            dismissButton = {
                TextButton(onClick = { renaming = null }) { Text(text("Cancel", "取消")) }
            },
        )
    }
    kicking?.let { target ->
        AlertDialog(
            onDismissRequest = { kicking = null },
            containerColor = SpatialTheme.colors.glassOverlay,
            title = {
                Text(
                    text(
                        "Kick “${target.label}” offline?",
                        "要把「${target.label}」踢下线吗？",
                    ),
                )
            },
            text = {
                Text(
                    when (target) {
                        is DeviceKickTarget.Node -> text(
                            "Its credential stops working right away and bots can no longer act through it. You can re-enable it here later.",
                            "它的凭据会立即失效，bot 不能再通过它操作。之后可以在这里重新启用。",
                        )
                        is DeviceKickTarget.Client -> if (target.client.isCurrent) text(
                            "This is the device you are using. It will be signed out right away.",
                            "这就是你正在用的设备，会被立即退出登录。",
                        ) else text(
                            "This client will be signed out right away.",
                            "这个客户端会被立即退出登录。",
                        )
                    },
                )
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        kicking = null
                        when (target) {
                            is DeviceKickTarget.Node -> run { revokeNode(target.node.machineId) }
                            is DeviceKickTarget.Client -> run { kickClient(target.client.sessionId) }
                        }
                    },
                ) { Text(text("Kick offline", "踢下线"), color = SpatialTheme.colors.danger) }
            },
            dismissButton = {
                TextButton(onClick = { kicking = null }) { Text(text("Cancel", "取消")) }
            },
        )
    }
}

/** One device: status dot, platform glyph, its lines, capability chips and actions. */
@Composable
private fun DeviceRow(
    online: Boolean,
    icon: ImageVector,
    title: String,
    detail: String,
    currentTask: String? = null,
    chips: List<Pair<String, Boolean>>? = null,
    capabilityNote: String? = null,
    dimmed: Boolean = false,
    testTag: String? = null,
    actions: (@Composable () -> Unit)? = null,
) {
    val colors = SpatialTheme.colors
    Row(
        Modifier.fillMaxWidth().padding(horizontal = 18.dp, vertical = 14.dp)
            .then(if (testTag != null) Modifier.testTag(testTag) else Modifier),
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Box(
            Modifier.padding(top = 7.dp).size(8.dp).clip(CircleShape)
                .background(if (online) colors.success else colors.textTertiary.copy(alpha = 0.45f)),
        )
        Box(
            Modifier.size(34.dp).clip(RoundedCornerShape(9.dp)).background(colors.glassSubtle),
            contentAlignment = Alignment.Center,
        ) {
            Icon(icon, contentDescription = null, tint = colors.textSecondary, modifier = Modifier.size(19.dp))
        }
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text(
                title,
                style = MaterialTheme.typography.bodyLarge,
                fontWeight = FontWeight.SemiBold,
                color = if (dimmed) colors.textSecondary else colors.textPrimary,
            )
            if (detail.isNotBlank()) {
                Text(detail, style = MaterialTheme.typography.bodySmall, color = colors.textSecondary)
            }
            currentTask?.let {
                Text(it, style = MaterialTheme.typography.bodySmall, color = colors.textSecondary)
            }
            if (!chips.isNullOrEmpty()) {
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                    modifier = Modifier.padding(top = 2.dp),
                ) {
                    chips.forEach { (label, available) -> DeviceChip(label, available) }
                }
            }
            capabilityNote?.let {
                Text(it, style = MaterialTheme.typography.bodySmall, color = colors.textTertiary)
            }
            actions?.let {
                Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) { it() }
            }
        }
    }
}

@Composable
private fun DeviceChip(label: String, available: Boolean) {
    val colors = SpatialTheme.colors
    Box(
        Modifier.clip(CircleShape)
            .background(if (available) colors.codeSurface else colors.glassSubtle.copy(alpha = 0.6f))
            .padding(horizontal = 8.dp, vertical = 3.dp),
    ) {
        Text(
            label,
            style = MaterialTheme.typography.labelSmall,
            color = if (available) colors.textPrimary else colors.textTertiary,
            textDecoration = if (available) null else TextDecoration.LineThrough,
        )
    }
}

@Composable
private fun DeviceEmptyRow(icon: ImageVector, title: String, detail: String) {
    val colors = SpatialTheme.colors
    Column(
        Modifier.fillMaxWidth().padding(horizontal = 18.dp, vertical = 18.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Icon(icon, contentDescription = null, tint = colors.textTertiary, modifier = Modifier.size(24.dp))
        Text(title, style = MaterialTheme.typography.titleSmall, color = colors.textPrimary)
        Text(detail, style = MaterialTheme.typography.bodySmall, color = colors.textSecondary)
    }
}

/** The light-green strip for a task held back by a missing capability: redispatch or cancel. */
@Composable
private fun DeviceMismatchStrip(
    mismatch: DeviceMismatch,
    chinese: Boolean,
    text: (String, String) -> String,
    busy: Boolean,
    onRedispatch: (String) -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = SpatialTheme.colors
    var menuOpen by remember { mutableStateOf(false) }
    Column(
        Modifier.fillMaxWidth()
            .clip(RoundedCornerShape(SpatialRadii.lg))
            .background(colors.success.copy(alpha = if (colors.isDark) 0.16f else 0.12f))
            .border(0.75.dp, colors.success.copy(alpha = 0.35f), RoundedCornerShape(SpatialRadii.lg))
            .padding(horizontal = 18.dp, vertical = 14.dp)
            .testTag("device-mismatch-${mismatch.id}"),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text(
            text("Capability mismatch", "能力不匹配"),
            style = MaterialTheme.typography.titleSmall,
            fontWeight = FontWeight.SemiBold,
            color = colors.textPrimary,
        )
        Text(
            mismatchText(mismatch, chinese, text),
            style = MaterialTheme.typography.bodySmall,
            color = colors.textSecondary,
        )
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
            when {
                mismatch.redispatchable && mismatch.alternatives.size == 1 -> {
                    val alternative = mismatch.alternatives.first()
                    TextButton(onClick = { onRedispatch(alternative.machineId) }, enabled = !busy) {
                        Text(
                            text("Redispatch to ${alternative.label}", "改派到 ${alternative.label}"),
                            color = colors.success,
                            fontWeight = FontWeight.SemiBold,
                        )
                    }
                }
                mismatch.redispatchable && mismatch.alternatives.size > 1 -> {
                    Box {
                        TextButton(onClick = { menuOpen = true }, enabled = !busy) {
                            Text(text("Redispatch", "改派"), color = colors.success, fontWeight = FontWeight.SemiBold)
                        }
                        DropdownMenu(expanded = menuOpen, onDismissRequest = { menuOpen = false }) {
                            mismatch.alternatives.forEach { alternative ->
                                DropdownMenuItem(
                                    text = { Text(text("Redispatch to ${alternative.label}", "改派到 ${alternative.label}")) },
                                    onClick = {
                                        menuOpen = false
                                        onRedispatch(alternative.machineId)
                                    },
                                )
                            }
                        }
                    }
                }
            }
            TextButton(onClick = onDismiss, enabled = !busy) {
                Text(text("Cancel task", "取消任务"), color = colors.danger)
            }
        }
        if (mismatch.alternatives.isEmpty()) {
            Text(
                text("No other node can do this yet.", "还没有其他节点能做这件事。"),
                style = MaterialTheme.typography.bodySmall,
                color = colors.textSecondary,
            )
        }
    }
}

private fun mismatchText(
    mismatch: DeviceMismatch,
    chinese: Boolean,
    text: (String, String) -> String,
): String {
    val capability = capabilityLabel(mismatch.missingCapability, null, chinese)
    return if (mismatch.humanLabel.isBlank()) {
        text(
            "A task was held back because “${mismatch.machineLabel}” doesn't have $capability.",
            "一个任务没有下发，因为「${mismatch.machineLabel}」没有${capability}能力。",
        )
    } else {
        text(
            "The task “${mismatch.humanLabel}” was held back because “${mismatch.machineLabel}” doesn't have $capability.",
            "任务「${mismatch.humanLabel}」没有下发，因为「${mismatch.machineLabel}」没有${capability}能力。",
        )
    }
}

internal fun capabilityLabel(key: String, shellKind: String?, chinese: Boolean): String = when (key) {
    "shell" -> if (shellKind == "powershell") "PowerShell" else "Shell"
    "files" -> if (chinese) "文件" else "Files"
    "browser" -> if (chinese) "浏览器" else "Browser"
    "desktopControl" -> if (chinese) "桌面控制" else "Desktop control"
    "imessage" -> "iMessage"
    "contacts" -> if (chinese) "通讯录" else "Contacts"
    "chromeImport" -> if (chinese) "Chrome 导入" else "Chrome import"
    else -> key
}

private fun platformLabel(platform: String?): String? = when (platform) {
    "darwin", "macos" -> "macOS"
    "win32", "windows" -> "Windows"
    "linux" -> "Linux"
    "ios" -> "iOS"
    "android" -> "Android"
    "web" -> "Web"
    "server", "unknown", null -> null
    else -> platform
}

private fun nodeIcon(node: DeviceNode): ImageVector = when (node.platform) {
    "win32" -> Icons.Outlined.Computer
    "linux" -> Icons.Outlined.Terminal
    else -> Icons.Outlined.Laptop
}

private fun clientIcon(client: DeviceClient): ImageVector = when (client.platform) {
    "ios" -> Icons.Outlined.PhoneIphone
    "android" -> Icons.Outlined.PhoneAndroid
    "web" -> Icons.Outlined.Language
    else -> Icons.Outlined.Computer
}

private fun nodeDetail(
    node: DeviceNode,
    chinese: Boolean,
    text: (String, String) -> String,
): String {
    val parts = mutableListOf<String>()
    platformLabel(node.platform)?.let(parts::add)
    when {
        node.revoked -> parts += text("Revoked", "已吊销")
        !node.enabled -> parts += text("Disabled", "已停用")
        node.online -> parts += text("Online", "在线")
        else -> {
            parts += text("Offline", "离线")
            parts += lastActive(node.lastSeenAt, chinese, text)
        }
    }
    if (node.queuedCount > 0) {
        parts += text("${node.queuedCount} tasks queued", "${node.queuedCount} 个任务排队等待")
    }
    when (node.messages) {
        "ready" -> parts += text("Messages on", "信息已开启")
        "needs_permission" -> parts += text("Messages needs permission", "信息需要授权")
        "off" -> parts += text("Messages off", "信息已关闭")
    }
    node.appVersion?.let { parts += "v$it" }
    return parts.joinToString(" · ")
}

private fun clientDetail(
    client: DeviceClient,
    chinese: Boolean,
    text: (String, String) -> String,
): String {
    val parts = mutableListOf<String>()
    platformLabel(client.platform)?.let(parts::add)
    if (client.online) {
        parts += text("Online", "在线")
        if (client.isCurrent) parts += text("Viewing now", "正在查看")
    } else {
        parts += text("Offline", "离线")
        parts += lastActive(client.lastSeenAt, chinese, text)
        if (client.isCurrent) parts += text("This device", "此设备")
    }
    return parts.joinToString(" · ")
}

internal fun lastActive(
    value: String?,
    chinese: Boolean,
    text: (String, String) -> String,
    now: Instant = Instant.now(),
): String {
    val instant = value?.let { parseInstant(it) } ?: return text("No activity yet", "还没有活跃记录")
    val minutes = Duration.between(instant, now).toMinutes()
    val relative = when {
        minutes < 1 -> text("just now", "刚刚")
        minutes < 60 -> text("$minutes minutes ago", "$minutes 分钟前")
        minutes < 60 * 24 -> text("${minutes / 60} hours ago", "${minutes / 60} 小时前")
        else -> text("${minutes / (60 * 24)} days ago", "${minutes / (60 * 24)} 天前")
    }
    return text("Last active $relative", "最后活跃 $relative")
}

private fun parseInstant(value: String): Instant? =
    runCatching { Instant.parse(value) }.getOrNull()
        ?: runCatching { OffsetDateTime.parse(value).toInstant() }.getOrNull()
