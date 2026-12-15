@file:OptIn(androidx.compose.material3.ExperimentalMaterial3Api::class)

package com.outcomego.features

import android.app.Activity
import android.content.ClipData
import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.Context
import android.content.ContextWrapper
import android.content.Intent
import android.os.Build
import android.os.PersistableBundle
import android.view.WindowManager
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Checkbox
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import com.outcomego.android.ui.designsystem.SpatialAmbientCanvas
import com.outcomego.android.ui.designsystem.SpatialGlassTextField
import com.outcomego.android.ui.designsystem.SpatialPrimaryButton
import com.outcomego.android.ui.designsystem.SpatialRadii
import com.outcomego.android.ui.designsystem.SpatialSecondaryButton
import com.outcomego.android.ui.designsystem.SpatialSpacing
import com.outcomego.android.ui.designsystem.SpatialTheme
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import java.net.URI

/**
 * Items a subscription link or a sync account can carry (specs/004.13 requirement 10). Both read the same items; which of
 * them a CalDAV client may change is decided by the server. Mirrors the desktop list.
 */
internal val CALENDAR_ITEM_KINDS = listOf("goal_due", "human_task", "work_item", "todo", "follow_up", "routine_run", "scheduled_once")

internal fun calendarKindLabel(kind: String, chinese: Boolean): String = when (kind) {
    "goal_due" -> if (chinese) "目标截止日" else "Goal deadlines"
    "human_task" -> if (chinese) "人工任务" else "Human tasks"
    "work_item" -> if (chinese) "Bot 任务" else "Bot tasks"
    "todo" -> if (chinese) "待办" else "To-dos"
    "follow_up" -> if (chinese) "跟进" else "Follow-ups"
    "routine_run" -> if (chinese) "例行任务" else "Routines"
    "scheduled_once" -> if (chinese) "即将执行的工作" else "Upcoming work"
    else -> kind
}

/** The address only works on this computer, so another device cannot add the account. */
internal fun isLocalCalendarAddress(address: String): Boolean {
    val host = runCatching { URI(address).host }.getOrNull()?.trim('[', ']')?.lowercase() ?: return false
    return host == "localhost" || host == "::1" || host.startsWith("127.") || host.endsWith(".localhost")
}

internal enum class CalendarAddressNotice { Insecure, LocalOnly }

internal fun calendarAddressNotices(address: String, insecureTransport: Boolean): List<CalendarAddressNotice> = buildList {
    if (insecureTransport) add(CalendarAddressNotice.Insecure)
    if (isLocalCalendarAddress(address)) add(CalendarAddressNotice.LocalOnly)
}

/** What is placed in the system share sheet. A password is never shared: it can only be copied. */
internal fun calendarShareText(name: String, address: String, username: String? = null): String =
    listOfNotNull(name, address, username?.let { "User: $it" }).joinToString("\n")

/** How a calendar app connects: a read-only ICS link, or a CalDAV account that can write changes back. */
internal enum class CalendarConnectionMode { Subscription, Account }

/** One line of the connection list, whichever way the connection was made. */
internal sealed interface CalendarConnection {
    val id: String
    val name: String
    val kinds: List<String>
    data class Subscription(val value: CalendarSubscription) : CalendarConnection {
        override val id get() = value.id
        override val name get() = value.name
        override val kinds get() = value.kinds
    }
    data class Account(val value: CalendarSyncAccount) : CalendarConnection {
        override val id get() = value.id
        override val name get() = value.name
        override val kinds get() = value.kinds
    }
}

/** Subscription links first, then sync accounts; each group keeps the order the server returned. */
internal fun CalendarSettingsState.connections(): List<CalendarConnection> =
    subscriptions.map { CalendarConnection.Subscription(it) } + syncAccounts.orEmpty().map { CalendarConnection.Account(it) }

/** A created or rotated secret, held in memory only and cleared as soon as the sheet closes. */
internal sealed interface CalendarSecret {
    val name: String
    data class Subscription(override val name: String, val url: String) : CalendarSecret
    data class Account(
        override val name: String,
        val serverUrl: String,
        val username: String,
        val password: String,
        val insecure: Boolean,
    ) : CalendarSecret
}

internal fun CreatedCalendarSubscription.secret() = CalendarSecret.Subscription(subscription.name, url)
internal fun CreatedCalendarSyncAccount.secret() = CalendarSecret.Account(account.name, serverUrl, username, password, insecureTransport)

private tailrec fun Context.findActivity(): Activity? = when (this) {
    is Activity -> this
    is ContextWrapper -> baseContext.findActivity()
    else -> null
}

private fun Context.copySecret(label: String, value: String, sensitive: Boolean) {
    val manager = getSystemService(ClipboardManager::class.java) ?: return
    val clip = ClipData.newPlainText(label, value)
    if (sensitive && Build.VERSION.SDK_INT >= 33) {
        clip.description.extras = PersistableBundle().apply { putBoolean(ClipDescription.EXTRA_IS_SENSITIVE, true) }
    }
    manager.setPrimaryClip(clip)
}

private fun Context.shareText(title: String, text: String) {
    val intent = Intent(Intent.ACTION_SEND).apply {
        type = "text/plain"
        putExtra(Intent.EXTRA_TEXT, text)
    }
    startActivity(Intent.createChooser(intent, title))
}

/**
 * Subscription links and CalDAV sync accounts in one list (specs/004.13 design §3.5). The page is only reachable when
 * [load] finds a server that supports calendars; what [load] returns and the one-time secrets stay in memory.
 */
@Composable
fun CalendarSettingsScreen(
    load: suspend () -> Result<CalendarSettingsState?>,
    createSubscription: suspend (NewCalendarSubscription) -> Result<CreatedCalendarSubscription>,
    rotateSubscription: suspend (String) -> Result<CreatedCalendarSubscription>,
    revokeSubscription: suspend (String) -> Result<Unit>,
    createAccount: suspend (NewCalendarSyncAccount) -> Result<CreatedCalendarSyncAccount>,
    setAccountWritable: suspend (String, Boolean) -> Result<CalendarSyncAccount>,
    rotateAccount: suspend (String) -> Result<CreatedCalendarSyncAccount>,
    revokeAccount: suspend (String) -> Result<Unit>,
    onBack: () -> Unit,
) {
    val chinese = LocalAppLanguage.current == AppSettings.Language.Chinese
    val text: (String, String) -> String = { english, chineseText -> if (chinese) chineseText else english }
    val scope = rememberCoroutineScope()
    var state by remember { mutableStateOf<CalendarSettingsState?>(null) }
    var loadFailed by remember { mutableStateOf(false) }
    var attempt by remember { mutableStateOf(0) }
    var secret by remember { mutableStateOf<CalendarSecret?>(null) }
    var creating by remember { mutableStateOf(false) }
    var confirm by remember { mutableStateOf<Pair<String, () -> Unit>?>(null) }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    val failureText = text("The request failed. Try again.", "请求失败，请重试。")

    LaunchedEffect(attempt) {
        loadFailed = false
        load().onSuccess { state = it; if (it == null) onBack() }.onFailure { if (it is CancellationException) throw it; loadFailed = true }
    }

    /** Runs one change and keeps the sheet and what was typed when it fails. */
    fun refresh() { scope.launch { load().onSuccess { state = it } } }
    fun <T> run(action: suspend () -> Result<T>, onDone: (T) -> Unit = { refresh() }) {
        if (busy) return
        busy = true
        error = null
        scope.launch {
            try {
                action().onSuccess { onDone(it) }.onFailure { if (it is CancellationException) throw it; error = it.message?.takeIf(String::isNotBlank) ?: failureText }
            } finally {
                busy = false
            }
        }
    }

    SpatialAmbientCanvas {
        FeaturePage(text("Calendar", "日历"), onBack = onBack, settingsStyle = true) {
            val current = state
            if (current == null) {
                Column(Modifier.fillMaxSize().padding(SpatialSpacing.md), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Text(if (loadFailed) text("Could not load calendar settings.", "无法加载日历设置。") else text("Loading…", "加载中…"), color = SpatialTheme.colors.textSecondary)
                    if (loadFailed) SpatialSecondaryButton(text("Retry", "重试"), onClick = { attempt++ })
                }
            } else LazyColumn(
                Modifier.fillMaxSize().padding(horizontal = SpatialSpacing.md),
                verticalArrangement = Arrangement.spacedBy(8.dp),
                contentPadding = PaddingValues(top = 12.dp, bottom = 28.dp),
            ) {
                item { SettingsSectionTitle(text("Calendar connections", "日历连接")) }
                item {
                    Text(
                        if (current.syncAccounts != null) text("Add a read-only link or a CalDAV account to a calendar app. Google Calendar cannot add CalDAV accounts.", "把只读链接或 CalDAV 账号添加到日历应用。Google 日历无法添加 CalDAV 账号。")
                        else text("Subscribe from Apple Calendar, Google Calendar or Outlook. Changes made there do not come back.", "可在 Apple 日历、Google 日历或 Outlook 中订阅。在那里所做的修改不会回到 OutcomeGo。"),
                        style = MaterialTheme.typography.bodySmall, color = SpatialTheme.colors.textSecondary, modifier = Modifier.padding(horizontal = 8.dp),
                    )
                }
                item {
                    val connections = current.connections()
                    SettingsGroup {
                        connections.forEachIndexed { index, connection ->
                            if (index > 0) SettingsDivider()
                            Column {
                                CalendarConnectionRow(
                                    connection, connection.kinds.joinToString(", ") { calendarKindLabel(it, chinese) }, busy,
                                    onRotate = {
                                        when (connection) {
                                            is CalendarConnection.Subscription -> confirm = text("Rotate this subscription? The old address will stop working.", "要轮换此订阅吗？旧地址将停止工作。") to { run({ rotateSubscription(connection.id) }) { secret = it.secret(); refresh() } }
                                            is CalendarConnection.Account -> confirm = text("Rotate this account? The old password will stop working.", "要轮换此账号吗？旧密码将停止工作。") to { run({ rotateAccount(connection.id) }) { secret = it.secret(); refresh() } }
                                        }
                                    },
                                    onRevoke = {
                                        when (connection) {
                                            is CalendarConnection.Subscription -> confirm = text("Revoke this subscription?", "要撤销此订阅吗？") to { run({ revokeSubscription(connection.id) }) }
                                            is CalendarConnection.Account -> confirm = text("Revoke this account? Calendar apps using it will stop syncing.", "要撤销此账号吗？使用它的日历应用将停止同步。") to { run({ revokeAccount(connection.id) }) }
                                        }
                                    },
                                    text = text,
                                )
                                if (connection is CalendarConnection.Account) {
                                    SettingsToggleRow(text("Allow changes from the calendar app", "允许日历应用修改"), "", connection.value.writable) { writable ->
                                        run({ setAccountWritable(connection.id, writable) })
                                    }
                                }
                            }
                        }
                        if (connections.isNotEmpty()) SettingsDivider()
                        SettingsActionRow(text("New connection", "新建连接"), text("The address or password is shown once", "地址或密码只显示一次")) { error = null; creating = true }
                    }
                }
                error?.let { item { Text(it, color = SpatialTheme.colors.danger, style = MaterialTheme.typography.bodySmall, modifier = Modifier.padding(horizontal = 8.dp)) } }
            }
        }
    }

    if (creating) {
        CalendarCreateSheet(
            canSync = state?.syncAccounts != null, busy = busy, error = error, text = text, chinese = chinese,
            onDismiss = { if (!busy) { creating = false; error = null } },
            onCreateSubscription = { input -> run({ createSubscription(input) }) { secret = it.secret(); creating = false; refresh() } },
            onCreateAccount = { input -> run({ createAccount(input) }) { secret = it.secret(); creating = false; refresh() } },
        )
    }
    secret?.let { shown -> CalendarSecretSheet(shown, text) { secret = null } }
    confirm?.let { (message, action) ->
        AlertDialog(
            onDismissRequest = { confirm = null },
            containerColor = SpatialTheme.colors.glassOverlay,
            text = { Text(message) },
            confirmButton = { TextButton(onClick = { confirm = null; action() }) { Text(text("Confirm", "确认"), color = SpatialTheme.colors.danger) } },
            dismissButton = { TextButton(onClick = { confirm = null }) { Text(text("Cancel", "取消")) } },
        )
    }
}

@Composable
private fun CalendarConnectionRow(
    connection: CalendarConnection,
    detail: String,
    busy: Boolean,
    onRotate: () -> Unit,
    onRevoke: () -> Unit,
    text: (String, String) -> String,
) {
    Column(Modifier.fillMaxWidth().padding(horizontal = 18.dp, vertical = 12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Text(connection.name, style = MaterialTheme.typography.bodyLarge, color = SpatialTheme.colors.textPrimary)
            Text(if (connection is CalendarConnection.Account) "CalDAV" else "ICS", style = MaterialTheme.typography.labelSmall, color = SpatialTheme.colors.textTertiary)
        }
        if (detail.isNotBlank()) Text(detail, style = MaterialTheme.typography.bodySmall, color = SpatialTheme.colors.textSecondary)
        Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
            TextButton(onClick = onRotate, enabled = !busy) { Text(text("Rotate", "轮换")) }
            TextButton(onClick = onRevoke, enabled = !busy) { Text(text("Revoke", "撤销"), color = SpatialTheme.colors.danger) }
        }
    }
}

@Composable
private fun CalendarCreateSheet(
    /** Sync accounts exist only on a server that supports them; without them the sheet creates a subscription link. */
    canSync: Boolean,
    busy: Boolean,
    error: String?,
    text: (String, String) -> String,
    chinese: Boolean,
    onDismiss: () -> Unit,
    onCreateSubscription: (NewCalendarSubscription) -> Unit,
    onCreateAccount: (NewCalendarSyncAccount) -> Unit,
) {
    var mode by remember { mutableStateOf(CalendarConnectionMode.Subscription) }
    var name by remember { mutableStateOf("") }
    var kinds by remember { mutableStateOf(CALENDAR_ITEM_KINDS.toSet()) }
    var includeLinks by remember { mutableStateOf(false) }
    var includeTasks by remember { mutableStateOf(false) }
    var writable by remember { mutableStateOf(false) }
    val account = canSync && mode == CalendarConnectionMode.Account
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        containerColor = SpatialTheme.colors.glassOverlay,
        shape = RoundedCornerShape(topStart = SpatialRadii.xl, topEnd = SpatialRadii.xl),
    ) {
        Column(
            Modifier.fillMaxWidth().padding(horizontal = 20.dp).padding(bottom = 20.dp).imePadding().navigationBarsPadding().verticalScroll(rememberScrollState()),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Text(text("New connection", "新建连接"), style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold)
            SpatialGlassTextField(value = name, onValueChange = { name = it }, label = text("Name, for example iPhone", "名称，例如 iPhone"), modifier = Modifier.fillMaxWidth())
            if (canSync) {
                Text(text("Connection type", "连接方式"), style = MaterialTheme.typography.labelMedium, color = SpatialTheme.colors.textSecondary)
                ConnectionModeOption(
                    selected = mode == CalendarConnectionMode.Subscription, onSelect = { mode = CalendarConnectionMode.Subscription },
                    title = text("Subscription link (ICS)", "订阅链接（ICS）"),
                    hint = text("Read-only. Works with Apple Calendar, Google Calendar and Outlook.", "只读。适用于 Apple 日历、Google 日历和 Outlook。"),
                )
                ConnectionModeOption(
                    selected = mode == CalendarConnectionMode.Account, onSelect = { mode = CalendarConnectionMode.Account },
                    title = text("Sync account (CalDAV)", "同步账号（CalDAV）"),
                    hint = text("Changes can be written back. Works with Apple Calendar, Thunderbird and DAVx5. Google Calendar cannot add it.", "可回写修改。适用于 Apple 日历、Thunderbird 和 DAVx5，Google 日历无法添加。"),
                )
            }
            CALENDAR_ITEM_KINDS.forEach { kind ->
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                    Checkbox(checked = kind in kinds, onCheckedChange = { kinds = if (it) kinds + kind else kinds - kind })
                    Text(calendarKindLabel(kind, chinese))
                }
            }
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween) {
                Text(text("Include OutcomeGo links", "包含 OutcomeGo 链接"), Modifier.weight(1f))
                Switch(checked = includeLinks, onCheckedChange = { includeLinks = it })
            }
            if (account) {
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween) {
                    Text(text("Also publish a task list", "同时发布任务列表"), Modifier.weight(1f))
                    Switch(checked = includeTasks, onCheckedChange = { includeTasks = it })
                }
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween) {
                    Text(text("Allow changes from the calendar app", "允许日历应用修改"), Modifier.weight(1f))
                    Switch(checked = writable, onCheckedChange = { writable = it })
                }
                if (writable) Text(
                    text(
                        "The calendar app can move and rename your to-dos and upcoming work, move deadlines, create new to-dos, and delete or complete them. Bot tasks only move before they start. Repeating events and invitations are refused.",
                        "日历应用可以移动和重命名你的待办与即将执行的工作、调整截止日期、新建待办，以及删除或完成它们。机器人任务只能在开始前移动。重复事件和邀请会被拒绝。",
                    ),
                    style = MaterialTheme.typography.bodySmall, color = SpatialTheme.colors.textSecondary,
                )
            }
            error?.let { Text(it, color = SpatialTheme.colors.danger, style = MaterialTheme.typography.bodySmall) }
            SpatialPrimaryButton(
                label = text("Create", "创建"), loading = busy, enabled = !busy && name.isNotBlank() && kinds.isNotEmpty(),
                onClick = {
                    val chosen = CALENDAR_ITEM_KINDS.filter { it in kinds }
                    if (account) onCreateAccount(NewCalendarSyncAccount(name.trim(), chosen, includeTasks, writable, includeLinks))
                    else onCreateSubscription(NewCalendarSubscription(name.trim(), chosen, includeLinks))
                },
            )
        }
    }
}

@Composable
private fun ConnectionModeOption(selected: Boolean, onSelect: () -> Unit, title: String, hint: String) {
    Row(
        Modifier.fillMaxWidth().selectable(selected = selected, role = Role.RadioButton, onClick = onSelect),
        verticalAlignment = Alignment.Top,
        horizontalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        RadioButton(selected = selected, onClick = null, modifier = Modifier.padding(top = 2.dp, end = 4.dp))
        Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(title, style = MaterialTheme.typography.bodyLarge, color = SpatialTheme.colors.textPrimary)
            Text(hint, style = MaterialTheme.typography.bodySmall, color = SpatialTheme.colors.textSecondary)
        }
    }
}

@Composable
private fun CalendarSecretSheet(secret: CalendarSecret, text: (String, String) -> String, onDone: () -> Unit) {
    val context = LocalContext.current
    // The secret is on screen only here: keep it out of screenshots and the recents thumbnail until it is closed.
    DisposableEffect(Unit) {
        val window = context.findActivity()?.window
        window?.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        onDispose { window?.clearFlags(WindowManager.LayoutParams.FLAG_SECURE) }
    }
    val address = when (secret) {
        is CalendarSecret.Subscription -> secret.url
        is CalendarSecret.Account -> secret.serverUrl
    }
    val notices = (secret as? CalendarSecret.Account)?.let { calendarAddressNotices(it.serverUrl, it.insecure) }.orEmpty()
    ModalBottomSheet(
        onDismissRequest = onDone,
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        containerColor = SpatialTheme.colors.glassOverlay,
        shape = RoundedCornerShape(topStart = SpatialRadii.xl, topEnd = SpatialRadii.xl),
    ) {
        Column(
            Modifier.fillMaxWidth().padding(horizontal = 20.dp).padding(bottom = 20.dp).navigationBarsPadding().verticalScroll(rememberScrollState()),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Text(secret.name, style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold)
            Text(
                if (secret is CalendarSecret.Account) text("Save these now. The password will not be shown again.", "请现在保存这些信息，密码之后不会再次显示。")
                else text("Save this address now. It will not be shown again.", "请现在保存此地址，之后不会再次显示。"),
                style = MaterialTheme.typography.bodySmall, color = SpatialTheme.colors.textSecondary,
            )
            SecretField(text("Address", "地址"), address, sensitive = secret is CalendarSecret.Subscription, text = text)
            if (secret is CalendarSecret.Account) {
                SecretField(text("User", "用户名"), secret.username, sensitive = false, text = text)
                SecretField(text("Password", "密码"), secret.password, sensitive = true, text = text)
            }
            notices.forEach { notice ->
                Text(
                    when (notice) {
                        CalendarAddressNotice.Insecure -> text("This address uses plain http, so the password can be read on the network. Use https before adding it to a calendar app.", "此地址使用明文 http，密码可能在网络上被读取。添加到日历应用前请先改用 https。")
                        CalendarAddressNotice.LocalOnly -> text("This address only works on this device. Set the public address of the server to use it from a calendar app.", "此地址只能在本机使用。若要在日历应用中使用，请先设置服务器的公开地址。")
                    },
                    style = MaterialTheme.typography.bodySmall, color = SpatialTheme.colors.danger,
                )
            }
            SpatialSecondaryButton(
                text("Share address", "分享地址"),
                onClick = { context.shareText(secret.name, calendarShareText(secret.name, address, (secret as? CalendarSecret.Account)?.username)) },
            )
            SpatialPrimaryButton(text("Done", "完成"), onClick = onDone)
        }
    }
}

@Composable
private fun SecretField(label: String, value: String, sensitive: Boolean, text: (String, String) -> String) {
    val context = LocalContext.current
    var copied by remember(value) { mutableStateOf(false) }
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Column(Modifier.weight(1f)) {
            Text(label, style = MaterialTheme.typography.labelSmall, color = SpatialTheme.colors.textTertiary)
            Text(value, style = MaterialTheme.typography.bodyMedium, color = SpatialTheme.colors.textPrimary)
        }
        TextButton(onClick = { context.copySecret(label, value, sensitive); copied = true }) { Text(if (copied) text("Copied", "已复制") else text("Copy", "复制")) }
    }
}
