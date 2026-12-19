package com.outcomego.android.ui.screens.auth

import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.animateDpAsState
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.filled.Cancel
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.CheckCircle
import androidx.compose.material.icons.filled.Error
import androidx.compose.material.icons.outlined.Business
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material.icons.outlined.Dns
import androidx.compose.material.icons.outlined.Person
import androidx.compose.material.icons.outlined.Visibility
import androidx.compose.material.icons.outlined.VisibilityOff
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.outcomego.android.R
import com.outcomego.android.ui.designsystem.GlassTier
import com.outcomego.android.ui.designsystem.SpatialGlassSurface
import com.outcomego.android.ui.designsystem.SpatialIconOrb
import com.outcomego.android.ui.designsystem.SpatialRadii
import com.outcomego.android.ui.designsystem.SpatialSpacing
import com.outcomego.android.ui.designsystem.SpatialMotion
import com.outcomego.android.ui.designsystem.SpatialTheme
import com.outcomego.features.AccountSpaceOption
import com.outcomego.features.localizedText
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.sin

private enum class SignInStep { WELCOME, ENDPOINT, CREDENTIALS }

private val StageAccentLight = Color(0xFF2F6FEB)
private val StageAccentDark = Color(0xFF6B9BFF)
private val StageTintLight = Color(0xFFE8F0FE)
private val StageTintDark = Color(0xFF0F1B2E)
private val PageBgLight = Color(0xFFF2F2F7)
private val PageBgDark = Color(0xFF000000)
private val CardBgLight = Color(0xFFFFFFFF)
private val CardBgDark = Color(0xFF1C1C1E)
private val RobotGreen = Color(0xFF08C875)
private val RobotBlue = Color(0xFF1685ED)
private val RobotOrange = Color(0xFFFF9912)
private val RobotFaceInk = Color(0xFF1B1B1D)
private val TerminalSurface = Color(0xFF17171A)
private val TerminalReadyGreen = Color(0xFF3DDC84)

@Composable
internal fun SignInScreen(
    loading: Boolean,
    checkingServer: Boolean,
    validatedServer: String?,
    validatedConnectToEnterprise: Boolean = false,
    validatedEnterpriseName: String? = null,
    prefillServer: String? = null,
    prefillEnterprise: Boolean = false,
    prefillUsername: String? = null,
    error: String?,
    savedSpaces: List<AccountSpaceOption> = emptyList(),
    switchingSpace: Boolean = false,
    onSwitchToSavedSpace: (String) -> Unit = {},
    onCheckServer: (String, Boolean) -> Unit,
    onClearValidation: () -> Unit,
    onContinue: (String, String, String, Boolean) -> Unit,
    onPreview: (String, String, String) -> Unit,
    /** Prefill for add-server / re-authentication; a known server skips to credentials. */
    initialServer: String? = null,
    initialUsername: String? = null,
    savedServers: List<com.outcomego.android.data.SavedServer> = emptyList(),
    onSelectSavedServer: (com.outcomego.android.data.SavedServer) -> Unit = {},
    /** Non-null when adding a server on top of a live session: back keeps that session. */
    onBack: (() -> Unit)? = null,
) {
    var step by remember(initialServer, prefillServer) {
        mutableStateOf(
            when {
                !initialServer.isNullOrBlank() -> SignInStep.CREDENTIALS
                prefillServer != null -> SignInStep.ENDPOINT
                else -> SignInStep.WELCOME
            },
        )
    }
    var server by remember(initialServer, prefillServer) {
        mutableStateOf(initialServer?.takeIf(String::isNotBlank) ?: prefillServer.orEmpty())
    }
    var connectToEnterprise by remember { mutableStateOf(prefillEnterprise) }
    var username by remember(initialUsername, prefillUsername) {
        mutableStateOf(initialUsername?.takeIf(String::isNotBlank) ?: prefillUsername.orEmpty())
    }
    var credential by remember { mutableStateOf("") }
    var showingPassword by remember { mutableStateOf(false) }
    var showingInstall by remember { mutableStateOf(false) }
    var copiedInstall by remember { mutableStateOf(false) }
    var lastAutoAdvancedKey by remember { mutableStateOf<String?>(null) }

    val scrollState = rememberScrollState()
    val passwordFocusRequester = remember { FocusRequester() }
    val clipboard = LocalClipboardManager.current
    val colors = SpatialTheme.colors
    val isDark = colors.isDark
    val pageBackground = if (isDark) PageBgDark else PageBgLight
    val cardBackground = if (isDark) CardBgDark else CardBgLight
    val stageAccent = if (isDark) StageAccentDark else StageAccentLight
    val resolvedServer = validatedServer ?: server.trim()
    val serverValidated = validatedServer != null && validatedConnectToEnterprise == connectToEnterprise
    val validationKey = validatedServer?.let { "$it|$validatedConnectToEnterprise" }
    val isCleartext = resolvedServer.startsWith("http://", ignoreCase = true)

    LaunchedEffect(prefillServer, prefillEnterprise, prefillUsername, validatedServer, validatedConnectToEnterprise) {
        if (prefillServer != null) {
            server = prefillServer
            connectToEnterprise = prefillEnterprise
            if (!prefillUsername.isNullOrBlank()) username = prefillUsername
            step = if (validatedServer != null && validatedConnectToEnterprise == prefillEnterprise) {
                SignInStep.CREDENTIALS
            } else {
                SignInStep.ENDPOINT
            }
        }
    }

    // Automatically advance from Endpoint -> Credentials after a brief verified check (like iOS).
    LaunchedEffect(step, serverValidated, validationKey) {
        if (step == SignInStep.ENDPOINT && serverValidated && validationKey != null && validationKey != lastAutoAdvancedKey) {
            lastAutoAdvancedKey = validationKey
            delay(420)
            step = SignInStep.CREDENTIALS
        }
    }

    LaunchedEffect(step) {
        scrollState.animateScrollTo(0)
    }

    LaunchedEffect(copiedInstall) {
        if (copiedInstall) {
            delay(2_200)
            copiedInstall = false
        }
    }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(pageBackground)
            .imePadding(),
    ) {
        Column(
            modifier = Modifier
                .weight(1f)
                .fillMaxWidth()
                .verticalScroll(scrollState),
        ) {
            WizardBackdropHeader(
                step = step,
                serverPreview = resolvedServer.ifBlank {
                    if (connectToEnterprise) "https://hub.example.com" else "http://192.168.1.20:8787"
                },
                usernamePreview = username.ifBlank { "sam" },
                scrollOffsetPx = scrollState.value.toFloat(),
                isDark = isDark,
                stageAccent = stageAccent,
                onBack = when (step) {
                    SignInStep.WELCOME -> onBack
                    SignInStep.ENDPOINT -> ({ step = SignInStep.WELCOME })
                    SignInStep.CREDENTIALS -> ({ step = SignInStep.ENDPOINT })
                },
            )

            AnimatedContent(
                targetState = step,
                transitionSpec = {
                    val forward = targetState.ordinal > initialState.ordinal
                    val spec = tween<androidx.compose.ui.unit.IntOffset>(
                        SpatialMotion.NAV_ENTER_MILLIS,
                        easing = FastOutSlowInEasing,
                    )
                    (slideInHorizontally(spec) { if (forward) it / 3 else -it / 3 } + fadeIn(tween(220))) togetherWith
                        (slideOutHorizontally(spec) { if (forward) -it / 3 else it / 3 } + fadeOut(tween(170)))
                },
                label = "sign-in-step-body",
            ) { currentStep ->
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 20.dp, vertical = 22.dp),
                    verticalArrangement = Arrangement.spacedBy(16.dp),
                ) {
                    when (currentStep) {
                        SignInStep.WELCOME -> {
                            WizardStepHeader(
                                title = stringResource(R.string.login_welcome_title),
                                detail = stringResource(R.string.login_welcome_detail),
                                large = true,
                                titleTag = "login-welcome-title",
                            )
                            AnimatedVisibility(
                                visible = showingInstall,
                                enter = fadeIn(tween(220)) + expandVertically(tween(260)),
                                exit = fadeOut(tween(160)) + shrinkVertically(tween(200)),
                            ) {
                                val installCommand = stringResource(R.string.login_install_command)
                                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                    WizardGroupedCard(
                                        header = stringResource(R.string.login_install_server),
                                        cardBackground = cardBackground,
                                    ) {
                                        Row(
                                            modifier = Modifier
                                                .fillMaxWidth()
                                                .padding(horizontal = 16.dp, vertical = 12.dp),
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                                        ) {
                                            Text(
                                                text = installCommand,
                                                fontFamily = FontFamily.Monospace,
                                                fontSize = 13.sp,
                                                lineHeight = 18.sp,
                                                color = colors.textPrimary,
                                                modifier = Modifier
                                                    .weight(1f)
                                                    .horizontalScroll(rememberScrollState()),
                                            )
                                            Row(
                                                modifier = Modifier
                                                    .clip(RoundedCornerShape(10.dp))
                                                    .background(stageAccent.copy(alpha = if (isDark) 0.22f else 0.12f))
                                                    .clickable {
                                                        clipboard.setText(AnnotatedString(installCommand))
                                                        copiedInstall = true
                                                    }
                                                    .padding(horizontal = 10.dp, vertical = 7.dp),
                                                verticalAlignment = Alignment.CenterVertically,
                                                horizontalArrangement = Arrangement.spacedBy(4.dp),
                                            ) {
                                                Icon(
                                                    imageVector = if (copiedInstall) Icons.Default.Check else Icons.Outlined.ContentCopy,
                                                    contentDescription = null,
                                                    tint = stageAccent,
                                                    modifier = Modifier.size(14.dp),
                                                )
                                                Text(
                                                    text = if (copiedInstall) {
                                                        localizedText("Copied", "已复制")
                                                    } else {
                                                        localizedText("Copy", "复制")
                                                    },
                                                    style = MaterialTheme.typography.labelMedium,
                                                    fontWeight = FontWeight.SemiBold,
                                                    color = stageAccent,
                                                )
                                            }
                                        }
                                    }
                                    WizardFootnote(stringResource(R.string.login_install_detail))
                                }
                            }
                        if (savedServers.isNotEmpty()) {
                            Text(
                                text = localizedText("Saved servers", "已保存的服务器"),
                                style = MaterialTheme.typography.titleSmall,
                                fontWeight = FontWeight.SemiBold,
                                color = colors.textPrimary,
                            )
                            SpatialGlassSurface(
                                tier = GlassTier.Card,
                                shape = RoundedCornerShape(SpatialRadii.lg),
                                modifier = Modifier.fillMaxWidth(),
                            ) {
                                Column(Modifier.padding(SpatialSpacing.md)) {
                                    savedServers.forEach { saved ->
                                        Row(
                                            Modifier.fillMaxWidth(),
                                            verticalAlignment = Alignment.CenterVertically,
                                        ) {
                                            Column(Modifier.weight(1f)) {
                                                Text(
                                                    text = saved.server,
                                                    style = MaterialTheme.typography.bodyMedium,
                                                    color = colors.textPrimary,
                                                    maxLines = 1,
                                                    overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis,
                                                )
                                                Text(
                                                    text = when {
                                                        saved.active -> localizedText("Current server", "当前服务器")
                                                        saved.expired -> localizedText(
                                                            "Sign-in expired — sign in again",
                                                            "登录已过期 — 重新登录",
                                                        )
                                                        saved.username.isNotBlank() -> saved.username
                                                        else -> com.outcomego.android.data.serverHostLabel(saved.server)
                                                    },
                                                    style = MaterialTheme.typography.bodySmall,
                                                    color = colors.textSecondary,
                                                    maxLines = 1,
                                                    overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis,
                                                )
                                            }
                                            if (!saved.active) {
                                                TextButton(
                                                    onClick = { onSelectSavedServer(saved) },
                                                    enabled = !loading,
                                                ) {
                                                    Text(
                                                        if (saved.expired) {
                                                            localizedText("Sign in again", "重新登录")
                                                        } else {
                                                            localizedText("Switch", "切换")
                                                        },
                                                        color = colors.accent,
                                                    )
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                            if (error != null) {
                                WizardInlineError(error)
                            }
                        }

                        SignInStep.ENDPOINT -> {
                            WizardStepHeader(
                                title = if (connectToEnterprise) {
                                    localizedText("Connect to enterprise space", "连接到企业空间")
                                } else {
                                    stringResource(R.string.login_server_title)
                                },
                                detail = if (connectToEnterprise) {
                                    localizedText(
                                        "Enter your Enterprise Hub address. Internal employee instance addresses are not needed.",
                                        "请输入企业 Hub 地址（无需填写内部员工实例地址）。",
                                    )
                                } else {
                                    stringResource(R.string.login_server_detail)
                                },
                            )

                            WizardGroupedCard(cardBackground = cardBackground) {
                                WizardInlineFieldRow(
                                    value = server,
                                    onValueChange = {
                                        server = it
                                        lastAutoAdvancedKey = null
                                        if (validatedServer != null) onClearValidation()
                                    },
                                    placeholder = if (connectToEnterprise) {
                                        "https://hub.example.com"
                                    } else {
                                        stringResource(R.string.login_server_placeholder)
                                    },
                                    enabled = !checkingServer && !loading && !switchingSpace,
                                    keyboardOptions = KeyboardOptions(
                                        keyboardType = KeyboardType.Uri,
                                        imeAction = ImeAction.Go,
                                    ),
                                    keyboardActions = KeyboardActions(
                                        onGo = {
                                            if (server.isNotBlank() && !checkingServer && !loading) {
                                                onCheckServer(server, connectToEnterprise)
                                            }
                                        },
                                    ),
                                    fieldTag = "server-field",
                                    trailing = {
                                        if (server.isNotEmpty() && !checkingServer) {
                                            IconButton(
                                                onClick = {
                                                    server = ""
                                                    lastAutoAdvancedKey = null
                                                    onClearValidation()
                                                },
                                                modifier = Modifier.size(32.dp),
                                            ) {
                                                Icon(
                                                    imageVector = Icons.Filled.Cancel,
                                                    contentDescription = stringResource(R.string.login_clear_server),
                                                    tint = colors.textTertiary,
                                                    modifier = Modifier.size(18.dp),
                                                )
                                            }
                                        }
                                    },
                                )

                                WizardInsetDivider()

                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .heightIn(min = 54.dp)
                                        .padding(horizontal = 16.dp, vertical = 10.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                ) {
                                    Text(
                                        text = localizedText("Connect to enterprise", "连接到企业"),
                                        style = MaterialTheme.typography.bodyLarge,
                                        color = colors.textPrimary,
                                    )
                                    Switch(
                                        checked = connectToEnterprise,
                                        onCheckedChange = { enabled ->
                                            connectToEnterprise = enabled
                                            lastAutoAdvancedKey = null
                                            onClearValidation()
                                        },
                                        enabled = !checkingServer && !loading && !switchingSpace,
                                        modifier = Modifier.testTag("connect-to-enterprise-switch"),
                                    )
                                }

                                AnimatedVisibility(visible = checkingServer || serverValidated) {
                                    Column {
                                        WizardInsetDivider()
                                        if (checkingServer) {
                                            WizardStatusRow(
                                                text = stringResource(R.string.login_connecting) + " " + server.trim(),
                                                loading = true,
                                                accent = stageAccent,
                                            )
                                        } else if (serverValidated) {
                                            val verifiedLabel = if (connectToEnterprise && !validatedEnterpriseName.isNullOrBlank()) {
                                                localizedText(
                                                    "Enterprise Hub verified: $validatedEnterpriseName",
                                                    "已验证企业 Hub：$validatedEnterpriseName",
                                                )
                                            } else {
                                                stringResource(
                                                    R.string.login_server_found,
                                                    resolvedServer.removePrefix("https://").removePrefix("http://"),
                                                )
                                            }
                                            WizardStatusRow(
                                                text = verifiedLabel,
                                                done = true,
                                                accent = stageAccent,
                                            )
                                        }
                                    }
                                }
                            }

                            if (error != null) {
                                WizardInlineError(error)
                            } else {
                                WizardFootnote(
                                    if (connectToEnterprise) {
                                        localizedText(
                                            "Off connects to a standalone personal server; on connects only to a verified Enterprise Hub.",
                                            "未勾选默认连接独立个人服务器；勾选后仅允许连接已验证的企业 Hub。",
                                        )
                                    } else {
                                        stringResource(R.string.login_server_hint)
                                    },
                                )
                            }

                            if (isCleartext) {
                                WizardFootnote(
                                    text = stringResource(R.string.login_http_warning),
                                    color = colors.danger,
                                )
                            }

                            if (savedSpaces.isNotEmpty()) {
                                WizardGroupedCard(
                                    header = localizedText("Saved spaces", "已保存的空间"),
                                    cardBackground = cardBackground,
                                ) {
                                    savedSpaces.forEachIndexed { index, saved ->
                                        if (index > 0) WizardInsetDivider()
                                        val host = saved.server
                                            .removePrefix("https://")
                                            .removePrefix("http://")
                                            .trimEnd('/')
                                        val title = if (saved.isEnterprise) {
                                            val org = saved.enterpriseName?.takeIf(String::isNotBlank) ?: host
                                            localizedText("Enterprise · $org", "企业空间 · $org")
                                        } else {
                                            localizedText("Personal space", "个人空间")
                                        }
                                        val subtitle = listOfNotNull(
                                            saved.displayName?.takeIf(String::isNotBlank),
                                            host.takeIf(String::isNotBlank),
                                        ).joinToString(" · ")
                                        Row(
                                            modifier = Modifier
                                                .fillMaxWidth()
                                                .clickable(enabled = !checkingServer && !loading && !switchingSpace) {
                                                    onSwitchToSavedSpace(saved.partitionHash)
                                                }
                                                .padding(horizontal = 16.dp, vertical = 12.dp),
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(12.dp),
                                        ) {
                                            Box(
                                                modifier = Modifier
                                                    .size(32.dp)
                                                    .clip(CircleShape)
                                                    .background(
                                                        if (saved.isEnterprise) stageAccent.copy(alpha = 0.14f)
                                                        else colors.textPrimary.copy(alpha = 0.08f),
                                                    ),
                                                contentAlignment = Alignment.Center,
                                            ) {
                                                Icon(
                                                    imageVector = if (saved.isEnterprise) Icons.Outlined.Business else Icons.Outlined.Person,
                                                    contentDescription = null,
                                                    tint = if (saved.isEnterprise) stageAccent else colors.textPrimary,
                                                    modifier = Modifier.size(16.dp),
                                                )
                                            }
                                            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                                Text(
                                                    text = title,
                                                    style = MaterialTheme.typography.bodyMedium,
                                                    fontWeight = FontWeight.Medium,
                                                    color = colors.textPrimary,
                                                    maxLines = 1,
                                                    overflow = TextOverflow.Ellipsis,
                                                )
                                                if (subtitle.isNotBlank()) {
                                                    Text(
                                                        text = subtitle,
                                                        style = MaterialTheme.typography.bodySmall,
                                                        color = colors.textSecondary,
                                                        maxLines = 1,
                                                        overflow = TextOverflow.Ellipsis,
                                                    )
                                                }
                                            }
                                            if (switchingSpace) {
                                                CircularProgressIndicator(Modifier.size(16.dp), strokeWidth = 2.dp)
                                            } else {
                                                Icon(
                                                    imageVector = Icons.AutoMirrored.Filled.KeyboardArrowRight,
                                                    contentDescription = null,
                                                    tint = colors.textTertiary,
                                                )
                                            }
                                        }
                                    }
                                }
                            }
                        }

                        SignInStep.CREDENTIALS -> {
                            WizardStepHeader(
                                title = if (connectToEnterprise) {
                                    validatedEnterpriseName?.takeIf(String::isNotBlank)?.let {
                                        localizedText("Sign in to $it", "登录到 $it")
                                    } ?: localizedText("Sign in to enterprise space", "登录企业空间")
                                } else {
                                    stringResource(R.string.login_credentials_title)
                                },
                                detail = if (connectToEnterprise) {
                                    localizedText(
                                        "Sign in with your enterprise account. Your employee instance will be linked automatically.",
                                        "请使用企业账号独立完成认证，登录后将自动关联本人企业员工实例。",
                                    )
                                } else {
                                    stringResource(R.string.login_credentials_detail)
                                },
                            )

                            WizardServerChip(
                                server = resolvedServer,
                                isEnterprise = connectToEnterprise,
                                enterpriseName = validatedEnterpriseName,
                                accent = stageAccent,
                            )

                            WizardGroupedCard(cardBackground = cardBackground) {
                                WizardInlineFieldRow(
                                    value = username,
                                    onValueChange = { username = it },
                                    placeholder = stringResource(R.string.login_username),
                                    enabled = !loading,
                                    keyboardOptions = KeyboardOptions(
                                        keyboardType = KeyboardType.Text,
                                        imeAction = ImeAction.Next,
                                    ),
                                    keyboardActions = KeyboardActions(
                                        onNext = { passwordFocusRequester.requestFocus() },
                                    ),
                                    fieldTag = "username-field",
                                )

                                WizardInsetDivider()

                                WizardInlineFieldRow(
                                    value = credential,
                                    onValueChange = { credential = it },
                                    placeholder = stringResource(R.string.login_credential),
                                    enabled = !loading,
                                    visualTransformation = if (showingPassword) VisualTransformation.None else PasswordVisualTransformation(),
                                    keyboardOptions = KeyboardOptions(
                                        keyboardType = KeyboardType.Password,
                                        imeAction = ImeAction.Go,
                                    ),
                                    keyboardActions = KeyboardActions(
                                        onGo = {
                                            if (username.isNotBlank() && credential.isNotBlank() && !loading) {
                                                onContinue(resolvedServer, username, credential, connectToEnterprise)
                                            }
                                        },
                                    ),
                                    fieldModifier = Modifier.focusRequester(passwordFocusRequester),
                                    fieldTag = "credential-field",
                                    trailing = {
                                        IconButton(
                                            onClick = { showingPassword = !showingPassword },
                                            modifier = Modifier.size(34.dp),
                                        ) {
                                            Icon(
                                                imageVector = if (showingPassword) Icons.Outlined.VisibilityOff else Icons.Outlined.Visibility,
                                                contentDescription = stringResource(
                                                    if (showingPassword) R.string.login_hide else R.string.login_show,
                                                ),
                                                tint = colors.textSecondary,
                                                modifier = Modifier.size(20.dp),
                                            )
                                        }
                                    },
                                )
                            }

                            if (error != null) {
                                WizardInlineError(error)
                            }

                            WizardFootnote(
                                if (connectToEnterprise) {
                                    localizedText(
                                        "Forgot your enterprise password or need an employee instance? Contact your administrator.",
                                        "如忘记企业账号密码或尚未分配实例，请联系企业管理员。",
                                    )
                                } else {
                                    stringResource(R.string.login_forgot)
                                },
                            )

                            if (isCleartext) {
                                WizardFootnote(
                                    text = stringResource(R.string.login_credential_http_warning),
                                    color = colors.danger,
                                )
                            }
                        }
                    }
                }
            }
        }

        // Bottom pinned floating action bar (iOS WizardPage actions bar)
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .background(
                    Brush.verticalGradient(
                        listOf(
                            pageBackground.copy(alpha = 0f),
                            pageBackground.copy(alpha = 0.96f),
                            pageBackground,
                        ),
                    ),
                )
                .padding(horizontal = 20.dp, vertical = 12.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            when (step) {
                SignInStep.WELCOME -> {
                    WizardProminentButton(
                        label = stringResource(R.string.login_get_started),
                        onClick = { step = SignInStep.ENDPOINT },
                        enabled = !loading && !switchingSpace,
                        testTag = "get-started",
                    )
                    TextButton(
                        onClick = { showingInstall = !showingInstall },
                        modifier = Modifier.fillMaxWidth(),
                        enabled = !loading,
                        contentPadding = PaddingValues(vertical = 8.dp),
                    ) {
                        Text(
                            text = stringResource(
                                if (showingInstall) R.string.login_have_server
                                else R.string.login_install_hint,
                            ),
                            style = MaterialTheme.typography.bodyMedium,
                            fontWeight = FontWeight.Medium,
                            color = stageAccent,
                        )
                    }
                    // The sample workspace replaces the session; it is not
                    // offered while adding a server to a live one.
                    if (!connectToEnterprise && onBack == null) {
                        TextButton(
                            onClick = { onPreview("", "", "") },
                            modifier = Modifier
                                .fillMaxWidth()
                                .testTag("preview-workspace"),
                            enabled = !loading,
                            contentPadding = PaddingValues(vertical = 4.dp),
                        ) {
                            Text(
                                text = stringResource(R.string.login_sample),
                                style = MaterialTheme.typography.bodyMedium,
                                fontWeight = FontWeight.Medium,
                                color = colors.textSecondary,
                            )
                        }
                        Text(
                            text = stringResource(R.string.login_sample_detail),
                            style = MaterialTheme.typography.labelSmall,
                            color = colors.textTertiary,
                            textAlign = TextAlign.Center,
                            modifier = Modifier.fillMaxWidth().padding(bottom = 2.dp),
                        )
                    }
                }

                SignInStep.ENDPOINT -> {
                    WizardProminentButton(
                        label = when {
                            serverValidated -> stringResource(R.string.login_continue_credentials)
                            checkingServer -> stringResource(R.string.login_connecting)
                            else -> stringResource(R.string.login_connect)
                        },
                        onClick = {
                            if (serverValidated) {
                                step = SignInStep.CREDENTIALS
                            } else {
                                onCheckServer(server, connectToEnterprise)
                            }
                        },
                        enabled = (serverValidated || server.isNotBlank()) && !checkingServer && !loading && !switchingSpace,
                        loading = checkingServer,
                        testTag = "connect-button",
                    )
                    if (checkingServer) {
                        TextButton(
                            onClick = { onClearValidation() },
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            Text(stringResource(R.string.login_cancel), color = colors.textSecondary)
                        }
                    }
                }

                SignInStep.CREDENTIALS -> {
                    WizardProminentButton(
                        label = stringResource(
                            if (loading) R.string.login_signing_in
                            else R.string.login_sign_in,
                        ),
                        onClick = { onContinue(resolvedServer, username, credential, connectToEnterprise) },
                        enabled = username.isNotBlank() && credential.isNotBlank() && !loading,
                        loading = loading,
                        testTag = "sign-in-button",
                    )
                }
            }
        }
    }
}

@Composable
private fun WizardBackdropHeader(
    step: SignInStep,
    serverPreview: String,
    usernamePreview: String,
    scrollOffsetPx: Float,
    isDark: Boolean,
    stageAccent: Color,
    onBack: (() -> Unit)?,
) {
    val infinite = rememberInfiniteTransition(label = "wizard-backdrop-motion")
    val phase by infinite.animateFloat(
        initialValue = 0f,
        targetValue = (2.0 * PI).toFloat(),
        animationSpec = infiniteRepeatable(
            animation = tween(durationMillis = 12_000, easing = LinearEasing),
            repeatMode = RepeatMode.Restart,
        ),
        label = "mesh-phase",
    )
    val bobPhase by infinite.animateFloat(
        initialValue = 0f,
        targetValue = (2.0 * PI).toFloat(),
        animationSpec = infiniteRepeatable(
            animation = tween(durationMillis = 4_400, easing = LinearEasing),
            repeatMode = RepeatMode.Restart,
        ),
        label = "robot-bob-phase",
    )
    val blinkCycle by infinite.animateFloat(
        initialValue = 0f,
        targetValue = 1f,
        animationSpec = infiniteRepeatable(
            animation = tween(durationMillis = 4_200, easing = LinearEasing),
            repeatMode = RepeatMode.Restart,
        ),
        label = "robot-blink",
    )
    val eyesClosed = blinkCycle in 0.90f..0.95f

    val isWelcome = step == SignInStep.WELCOME
    val mascotSize by animateDpAsState(
        targetValue = if (isWelcome) 126.dp else 54.dp,
        animationSpec = spring(dampingRatio = 0.72f, stiffness = Spring.StiffnessLow),
        label = "mascot-size",
    )
    val mascotX by animateDpAsState(
        targetValue = if (isWelcome) 0.dp else 124.dp,
        animationSpec = spring(dampingRatio = 0.74f, stiffness = Spring.StiffnessLow),
        label = "mascot-x",
    )
    val mascotY by animateDpAsState(
        targetValue = if (isWelcome) (-4).dp else (-70).dp,
        animationSpec = spring(dampingRatio = 0.74f, stiffness = Spring.StiffnessLow),
        label = "mascot-y",
    )
    val mascotTilt by animateFloatAsState(
        targetValue = if (isWelcome) 0f else 12f,
        animationSpec = spring(dampingRatio = 0.75f, stiffness = Spring.StiffnessLow),
        label = "mascot-tilt",
    )

    val parallaxDrift = (scrollOffsetPx * 0.25f).coerceIn(0f, 80f)
    val parallaxAlpha = (1f - (scrollOffsetPx / 420f)).coerceIn(0.25f, 1f)
    val tintColor = if (isDark) StageTintDark else StageTintLight
    val headerShape = RoundedCornerShape(bottomStart = 34.dp, bottomEnd = 34.dp)

    Box(
        modifier = Modifier
            .fillMaxWidth()
            .height(272.dp)
            .clip(headerShape)
            .background(tintColor),
    ) {
        // Soft drifting iOS StageMesh gradient
        Canvas(Modifier.fillMaxSize()) {
            val w = size.width
            val h = size.height
            val glowAlpha = if (isDark) 0.30f else 0.20f
            val softAlpha = if (isDark) 0.14f else 0.10f

            val c1 = Offset(
                x = w * (0.20f + 0.12f * sin(phase)),
                y = h * (0.28f + 0.10f * cos(phase * 0.8f)),
            )
            val c2 = Offset(
                x = w * (0.82f + 0.10f * cos(phase * 0.9f)),
                y = h * (0.24f + 0.12f * sin(phase * 0.7f)),
            )
            val c3 = Offset(
                x = w * (0.52f + 0.14f * sin(phase * 0.6f + 1.4f)),
                y = h * (0.78f + 0.10f * cos(phase * 0.8f + 0.6f)),
            )

            drawRect(
                brush = Brush.radialGradient(
                    colors = listOf(stageAccent.copy(alpha = glowAlpha), Color.Transparent),
                    center = c1,
                    radius = w * 0.68f,
                ),
            )
            drawRect(
                brush = Brush.radialGradient(
                    colors = listOf(stageAccent.copy(alpha = glowAlpha * 0.95f), Color.Transparent),
                    center = c2,
                    radius = w * 0.62f,
                ),
            )
            drawRect(
                brush = Brush.radialGradient(
                    colors = listOf(
                        if (isDark) stageAccent.copy(alpha = softAlpha) else Color.White.copy(alpha = 0.68f),
                        Color.Transparent,
                    ),
                    center = c3,
                    radius = w * 0.65f,
                ),
            )
        }

        // Top bar: optional back orb + centered iOS WizardStageBar
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .align(Alignment.TopCenter)
                .padding(horizontal = 16.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Box(Modifier.size(42.dp), contentAlignment = Alignment.CenterStart) {
                if (onBack != null) {
                    SpatialIconOrb(
                        icon = Icons.AutoMirrored.Filled.ArrowBack,
                        contentDescription = localizedText("Back", "返回"),
                        onClick = onBack,
                        size = 40.dp,
                        tier = GlassTier.Subtle,
                        testTag = "wizard-back",
                    )
                }
            }
            Box(Modifier.weight(1f), contentAlignment = Alignment.Center) {
                WizardStageProgressBar(
                    stageLabel = localizedText("Server", "连接服务器"),
                    activeIndex = 0,
                )
            }
            Spacer(Modifier.size(42.dp))
        }

        // Stage art + shared travelling mascot
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .height(216.dp)
                .align(Alignment.BottomCenter)
                .padding(bottom = 10.dp)
                .graphicsLayer {
                    translationY = parallaxDrift
                    alpha = parallaxAlpha
                },
            contentAlignment = Alignment.Center,
        ) {
            AnimatedContent(
                targetState = isWelcome,
                transitionSpec = {
                    (fadeIn(tween(340)) + scaleIn(initialScale = 0.94f, animationSpec = tween(340))) togetherWith
                        (fadeOut(tween(220)) + scaleOut(targetScale = 1.04f, animationSpec = tween(220)))
                },
                label = "wizard-scene-art",
            ) { welcomeScene ->
                if (welcomeScene) {
                    WelcomeFlankingRobots(
                        bobPhase = bobPhase,
                        eyesClosed = eyesClosed,
                    )
                } else {
                    WizardTerminalArt(
                        highlightServer = step == SignInStep.ENDPOINT,
                        server = serverPreview,
                        username = usernamePreview,
                        stageAccent = stageAccent,
                    )
                }
            }

            // Shared green "chip" mascot that drops in on Welcome and hops to the Terminal corner
            MascotDropWrapper(delayMillis = 90L, initialSpin = -10f) {
                val bobY = sin(bobPhase + 1.0f) * (if (isWelcome) 5.5f else 3f)
                val bobRot = sin(bobPhase * 0.7f + 1.0f) * 2.5f
                WizardRobotGlyph(
                    kind = "chip",
                    color = RobotGreen,
                    size = mascotSize,
                    eyesClosed = eyesClosed,
                    modifier = Modifier
                        .offset(x = mascotX, y = mascotY + bobY.dp)
                        .rotate(mascotTilt + bobRot),
                )
            }
        }
    }
}

@Composable
private fun WizardStageProgressBar(
    stageLabel: String,
    activeIndex: Int,
) {
    val colors = SpatialTheme.colors
    val fill = remember { Animatable(0f) }
    LaunchedEffect(activeIndex) {
        fill.snapTo(0f)
        delay(120)
        fill.animateTo(1f, animationSpec = tween(620, easing = FastOutSlowInEasing))
    }

    Column(
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(5.dp),
    ) {
        Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
            repeat(5) { index ->
                val targetFraction = when {
                    index < activeIndex -> 1f
                    index == activeIndex -> fill.value
                    else -> 0f
                }
                Box(
                    modifier = Modifier
                        .width(26.dp)
                        .height(4.dp)
                        .clip(CircleShape)
                        .background(colors.textPrimary.copy(alpha = 0.14f)),
                ) {
                    if (targetFraction > 0f) {
                        Box(
                            modifier = Modifier
                                .fillMaxWidth(targetFraction)
                                .height(4.dp)
                                .clip(CircleShape)
                                .background(colors.textPrimary),
                        )
                    }
                }
            }
        }
        Text(
            text = stageLabel,
            style = MaterialTheme.typography.labelSmall,
            fontWeight = FontWeight.SemiBold,
            color = colors.textSecondary,
        )
    }
}

@Composable
private fun WelcomeFlankingRobots(
    bobPhase: Float,
    eyesClosed: Boolean,
) {
    Box(
        modifier = Modifier
            .width(330.dp)
            .height(200.dp),
        contentAlignment = Alignment.Center,
    ) {
        MascotDropWrapper(delayMillis = 220L, initialSpin = 16f) {
            val bobY = sin(bobPhase) * 5.5f
            val bobRot = sin(bobPhase * 0.7f) * 3f
            WizardRobotGlyph(
                kind = "tv-head",
                color = RobotBlue,
                size = 94.dp,
                eyesClosed = eyesClosed,
                modifier = Modifier
                    .offset(x = (-104).dp, y = (22 + bobY).dp)
                    .rotate(-8f + bobRot),
            )
        }
        MascotDropWrapper(delayMillis = 340L, initialSpin = -18f) {
            val bobY = sin(bobPhase + 2.1f) * 5.5f
            val bobRot = sin(bobPhase * 0.7f + 2.1f) * 3f
            WizardRobotGlyph(
                kind = "helmet",
                color = RobotOrange,
                size = 94.dp,
                eyesClosed = eyesClosed,
                modifier = Modifier
                    .offset(x = 106.dp, y = (26 + bobY).dp)
                    .rotate(9f + bobRot),
            )
        }
    }
}

@Composable
private fun MascotDropWrapper(
    delayMillis: Long,
    initialSpin: Float,
    content: @Composable () -> Unit,
) {
    val dropY = remember { Animatable(-120f) }
    val spin = remember { Animatable(initialSpin) }
    val scaleX = remember { Animatable(0.92f) }
    val scaleY = remember { Animatable(1.08f) }
    val alpha = remember { Animatable(0f) }

    LaunchedEffect(Unit) {
        delay(delayMillis)
        launch { alpha.animateTo(1f, tween(180)) }
        launch {
            dropY.animateTo(
                0f,
                spring(dampingRatio = 0.56f, stiffness = Spring.StiffnessMediumLow),
            )
        }
        launch {
            spin.animateTo(
                0f,
                spring(dampingRatio = 0.62f, stiffness = Spring.StiffnessLow),
            )
        }
        launch {
            scaleY.animateTo(0.88f, tween(200))
            scaleY.animateTo(1f, spring(dampingRatio = 0.48f, stiffness = Spring.StiffnessMedium))
        }
        launch {
            scaleX.animateTo(1.12f, tween(200))
            scaleX.animateTo(1f, spring(dampingRatio = 0.48f, stiffness = Spring.StiffnessMedium))
        }
    }

    Box(
        modifier = Modifier.graphicsLayer {
            translationY = dropY.value
            rotationZ = spin.value
            this.scaleX = scaleX.value
            this.scaleY = scaleY.value
            this.alpha = alpha.value
        },
        contentAlignment = Alignment.Center,
    ) {
        content()
    }
}

/**
 * Draws the exact OutcomeGo robot silhouettes from iOS `RobotArtwork.json` (`chip`, `tv-head`, `helmet`)
 * on a 100x100 coordinate grid with a soft ambient drop shadow.
 */
@Composable
private fun WizardRobotGlyph(
    kind: String,
    color: Color,
    size: Dp,
    eyesClosed: Boolean,
    modifier: Modifier = Modifier,
) {
    Box(modifier = modifier.size(size), contentAlignment = Alignment.Center) {
        Canvas(Modifier.fillMaxSize()) {
            val s = this.size.minDimension / 100f
            // Soft ground shadow behind the robot
            drawOval(
                color = Color.Black.copy(alpha = 0.12f),
                topLeft = Offset(18f * s, 86f * s),
                size = Size(64f * s, 12f * s),
            )
            when (kind) {
                "chip" -> {
                    // 12 outer IC pins
                    listOf(30f, 46.5f, 63f).forEach { x ->
                        drawRoundRect(color, Offset(x * s, 8f * s), Size(7f * s, 14f * s), CornerRadius(3f * s))
                        drawRoundRect(color, Offset(x * s, 78f * s), Size(7f * s, 14f * s), CornerRadius(3f * s))
                    }
                    listOf(30f, 46.5f, 63f).forEach { y ->
                        drawRoundRect(color, Offset(8f * s, y * s), Size(14f * s, 7f * s), CornerRadius(3f * s))
                        drawRoundRect(color, Offset(78f * s, y * s), Size(14f * s, 7f * s), CornerRadius(3f * s))
                    }
                    // Square chip body
                    drawRoundRect(color, Offset(22f * s, 22f * s), Size(56f * s, 56f * s), CornerRadius(10f * s))
                    // Eyes
                    val eyeH = if (eyesClosed) 2.6f else 9f
                    val eyeY = if (eyesClosed) 42.2f else 39f
                    drawRoundRect(RobotFaceInk, Offset(36f * s, eyeY * s), Size(9f * s, eyeH * s), CornerRadius(2f * s))
                    drawRoundRect(RobotFaceInk, Offset(59f * s, eyeY * s), Size(9f * s, eyeH * s), CornerRadius(2f * s))
                    // Mouth
                    drawRoundRect(RobotFaceInk, Offset(41f * s, 58f * s), Size(18f * s, 5f * s), CornerRadius(2.5f * s))
                }
                "tv-head" -> {
                    // Rabbit-ear antennas
                    drawLine(color, Offset(34f * s, 24f * s), Offset(22f * s, 8f * s), strokeWidth = 6f * s, cap = StrokeCap.Round)
                    drawLine(color, Offset(66f * s, 24f * s), Offset(78f * s, 8f * s), strokeWidth = 6f * s, cap = StrokeCap.Round)
                    // TV body
                    drawRoundRect(color, Offset(12f * s, 24f * s), Size(76f * s, 58f * s), CornerRadius(12f * s))
                    // Dark screen
                    drawRoundRect(RobotFaceInk, Offset(22f * s, 34f * s), Size(56f * s, 38f * s), CornerRadius(7f * s))
                    // Glowing capsule eyes
                    val eyeH = if (eyesClosed) 3f else 14f
                    val eyeY = if (eyesClosed) 51.5f else 46f
                    drawRoundRect(color, Offset(40f * s, eyeY * s), Size(6f * s, eyeH * s), CornerRadius(3f * s))
                    drawRoundRect(color, Offset(58f * s, eyeY * s), Size(6f * s, eyeH * s), CornerRadius(3f * s))
                }
                "helmet" -> {
                    // Circular helmet body
                    drawCircle(color, radius = 40f * s, center = Offset(50f * s, 50f * s))
                    // Dark pill visor
                    drawRoundRect(RobotFaceInk, Offset(18f * s, 30f * s), Size(64f * s, 36f * s), CornerRadius(18f * s))
                    // Eyes
                    if (eyesClosed) {
                        drawRoundRect(color, Offset(37f * s, 46.8f * s), Size(8f * s, 2.5f * s), CornerRadius(1.25f * s))
                        drawRoundRect(color, Offset(59f * s, 46.8f * s), Size(8f * s, 2.5f * s), CornerRadius(1.25f * s))
                    } else {
                        drawCircle(color, radius = 4f * s, center = Offset(41f * s, 48f * s))
                        drawCircle(color, radius = 4f * s, center = Offset(63f * s, 48f * s))
                    }
                    // Mouth
                    drawRoundRect(RobotFaceInk, Offset(41f * s, 74f * s), Size(18f * s, 5f * s), CornerRadius(2.5f * s))
                }
            }
        }
    }
}

@Composable
private fun WizardTerminalArt(
    highlightServer: Boolean,
    server: String,
    username: String,
    stageAccent: Color,
) {
    val cardShape = RoundedCornerShape(16.dp)
    Column(
        modifier = Modifier
            .width(296.dp)
            .rotate(-2f)
            .shadow(
                elevation = 20.dp,
                shape = cardShape,
                ambientColor = Color(0xFF1B3B7A),
                spotColor = Color(0xFF1B3B7A),
            )
            .clip(cardShape)
            .background(TerminalSurface)
            .border(1.dp, Color.White.copy(alpha = 0.08f), cardShape)
            .padding(bottom = 14.dp),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 12.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                Box(Modifier.size(9.dp).clip(CircleShape).background(Color(0xFFFF5F57)))
                Box(Modifier.size(9.dp).clip(CircleShape).background(Color(0xFFFEBC2E)))
                Box(Modifier.size(9.dp).clip(CircleShape).background(Color(0xFF28C840)))
            }
            Spacer(Modifier.weight(1f))
            Text(
                text = localizedText("Terminal", "终端"),
                fontSize = 10.sp,
                fontWeight = FontWeight.Medium,
                color = Color.White.copy(alpha = 0.42f),
            )
            Spacer(Modifier.weight(1f))
            Spacer(Modifier.width(39.dp))
        }

        Column(
            modifier = Modifier.padding(horizontal = 14.dp),
            verticalArrangement = Arrangement.spacedBy(5.dp),
        ) {
            Text(
                text = "$ outcomego setup",
                fontFamily = FontFamily.Monospace,
                fontSize = 12.sp,
                color = Color.White.copy(alpha = 0.45f),
            )
            Text(
                text = "…",
                fontFamily = FontFamily.Monospace,
                fontSize = 12.sp,
                color = Color.White.copy(alpha = 0.30f),
            )
            Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(
                    text = "✓",
                    fontFamily = FontFamily.Monospace,
                    fontSize = 12.sp,
                    color = TerminalReadyGreen,
                    fontWeight = FontWeight.Bold,
                )
                Text(
                    text = localizedText("OutcomeGo is ready", "OutcomeGo 已就绪"),
                    fontFamily = FontFamily.Monospace,
                    fontSize = 12.sp,
                    color = Color.White.copy(alpha = 0.90f),
                )
            }
            TerminalFieldLine(
                label = "Server",
                value = server,
                lit = highlightServer,
                accent = stageAccent,
            )
            TerminalFieldLine(
                label = "Username",
                value = username,
                lit = !highlightServer,
                accent = stageAccent,
            )
        }
    }
}

@Composable
private fun TerminalFieldLine(
    label: String,
    value: String,
    lit: Boolean,
    accent: Color,
) {
    val paddedLabel = label.padEnd(10, ' ')
    val shape = RoundedCornerShape(6.dp)
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clip(shape)
            .then(
                if (lit) {
                    Modifier
                        .background(accent.copy(alpha = 0.38f))
                        .border(1.dp, accent, shape)
                } else {
                    Modifier
                },
            )
            .padding(horizontal = 6.dp, vertical = 3.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            text = paddedLabel,
            fontFamily = FontFamily.Monospace,
            fontSize = 11.5.sp,
            color = Color.White.copy(alpha = if (lit) 0.80f else 0.36f),
            maxLines = 1,
        )
        Text(
            text = value,
            fontFamily = FontFamily.Monospace,
            fontSize = 11.5.sp,
            fontWeight = if (lit) FontWeight.SemiBold else FontWeight.Normal,
            color = if (lit) Color.White else Color.White.copy(alpha = 0.36f),
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

@Composable
private fun WizardStepHeader(
    title: String,
    detail: String,
    large: Boolean = false,
    titleTag: String? = null,
) {
    val colors = SpatialTheme.colors
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Text(
            text = title,
            modifier = if (titleTag != null) Modifier.testTag(titleTag) else Modifier,
            style = if (large) {
                MaterialTheme.typography.headlineLarge.copy(
                    fontSize = 31.sp,
                    lineHeight = 37.sp,
                    fontWeight = FontWeight.Bold,
                    letterSpacing = (-0.4).sp,
                )
            } else {
                MaterialTheme.typography.headlineMedium.copy(
                    fontSize = 27.sp,
                    lineHeight = 33.sp,
                    fontWeight = FontWeight.Bold,
                    letterSpacing = (-0.3).sp,
                )
            },
            color = colors.textPrimary,
        )
        Text(
            text = detail,
            style = MaterialTheme.typography.bodyLarge.copy(
                fontSize = 15.5.sp,
                lineHeight = 22.sp,
            ),
            color = colors.textSecondary,
        )
    }
}

@Composable
private fun WizardGroupedCard(
    cardBackground: Color,
    header: String? = null,
    content: @Composable ColumnScope.() -> Unit,
) {
    val colors = SpatialTheme.colors
    Column(verticalArrangement = Arrangement.spacedBy(7.dp)) {
        if (!header.isNullOrBlank()) {
            Text(
                text = header,
                style = MaterialTheme.typography.labelMedium,
                color = colors.textSecondary,
                modifier = Modifier.padding(horizontal = 16.dp),
            )
        }
        val shape = RoundedCornerShape(22.dp)
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .clip(shape)
                .background(cardBackground)
                .border(0.5.dp, colors.hairline.copy(alpha = 0.65f), shape),
            content = content,
        )
    }
}

@Composable
private fun WizardInsetDivider() {
    val colors = SpatialTheme.colors
    Box(
        modifier = Modifier
            .fillMaxWidth()
            .padding(start = 16.dp)
            .height(0.6.dp)
            .background(colors.hairline),
    )
}

@Composable
private fun WizardInlineFieldRow(
    value: String,
    onValueChange: (String) -> Unit,
    placeholder: String,
    enabled: Boolean,
    keyboardOptions: KeyboardOptions = KeyboardOptions.Default,
    keyboardActions: KeyboardActions = KeyboardActions.Default,
    visualTransformation: VisualTransformation = VisualTransformation.None,
    fieldModifier: Modifier = Modifier,
    fieldTag: String,
    trailing: (@Composable () -> Unit)? = null,
) {
    val colors = SpatialTheme.colors
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 54.dp)
            .padding(start = 16.dp, end = if (trailing != null) 8.dp else 16.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(
            modifier = Modifier.weight(1f),
            contentAlignment = Alignment.CenterStart,
        ) {
            if (value.isEmpty()) {
                Text(
                    text = placeholder,
                    style = MaterialTheme.typography.bodyLarge,
                    color = colors.textTertiary,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            BasicTextField(
                value = value,
                onValueChange = onValueChange,
                enabled = enabled,
                singleLine = true,
                textStyle = TextStyle(
                    color = colors.textPrimary,
                    fontSize = 16.sp,
                    lineHeight = 22.sp,
                ),
                cursorBrush = SolidColor(colors.accent),
                visualTransformation = visualTransformation,
                keyboardOptions = keyboardOptions,
                keyboardActions = keyboardActions,
                modifier = fieldModifier
                    .fillMaxWidth()
                    .testTag(fieldTag),
            )
        }
        trailing?.invoke()
    }
}

@Composable
private fun WizardStatusRow(
    text: String,
    loading: Boolean = false,
    done: Boolean = false,
    accent: Color,
) {
    val colors = SpatialTheme.colors
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 13.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        when {
            loading -> CircularProgressIndicator(
                modifier = Modifier.size(18.dp),
                strokeWidth = 2.dp,
                color = accent,
            )
            done -> Icon(
                imageVector = Icons.Default.CheckCircle,
                contentDescription = null,
                tint = colors.success,
                modifier = Modifier.size(20.dp),
            )
        }
        Text(
            text = text,
            style = MaterialTheme.typography.bodyMedium,
            fontWeight = if (done) FontWeight.Medium else FontWeight.Normal,
            color = if (done) colors.textPrimary else colors.textSecondary,
        )
    }
}

@Composable
private fun WizardFootnote(
    text: String,
    color: Color = SpatialTheme.colors.textSecondary,
) {
    Text(
        text = text,
        style = MaterialTheme.typography.bodySmall.copy(
            fontSize = 13.sp,
            lineHeight = 18.sp,
        ),
        color = color,
        modifier = Modifier.padding(horizontal = 16.dp),
    )
}

@Composable
private fun WizardInlineError(message: String) {
    val colors = SpatialTheme.colors
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 6.dp),
        verticalAlignment = Alignment.Top,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Icon(
            imageVector = Icons.Filled.Error,
            contentDescription = null,
            tint = colors.danger,
            modifier = Modifier.padding(top = 1.dp).size(18.dp),
        )
        Text(
            text = message,
            style = MaterialTheme.typography.bodySmall.copy(fontSize = 14.sp, lineHeight = 20.sp),
            color = colors.danger,
        )
    }
}

@Composable
private fun WizardServerChip(
    server: String,
    isEnterprise: Boolean,
    enterpriseName: String?,
    accent: Color,
) {
    val colors = SpatialTheme.colors
    val host = server.removePrefix("https://").removePrefix("http://").trimEnd('/')
    val label = if (isEnterprise) {
        val namePart = enterpriseName?.takeIf(String::isNotBlank)?.let {
            localizedText("Enterprise · $it · ", "企业 · $it · ")
        } ?: localizedText("Enterprise Hub · ", "企业 Hub · ")
        "$namePart$host"
    } else {
        host
    }
    Row(
        modifier = Modifier
            .clip(CircleShape)
            .background(colors.textPrimary.copy(alpha = if (colors.isDark) 0.12f else 0.06f))
            .padding(horizontal = 12.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Icon(
            imageVector = if (isEnterprise) Icons.Outlined.Business else Icons.Outlined.Dns,
            contentDescription = null,
            tint = accent,
            modifier = Modifier.size(14.dp),
        )
        Text(
            text = label,
            fontFamily = FontFamily.Monospace,
            fontSize = 12.5.sp,
            color = colors.textSecondary,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

@Composable
private fun WizardProminentButton(
    label: String,
    onClick: () -> Unit,
    enabled: Boolean,
    loading: Boolean = false,
    testTag: String? = null,
) {
    val colors = SpatialTheme.colors
    val container = if (colors.isDark) Color.White else Color(0xFF141416)
    val content = if (colors.isDark) Color(0xFF141416) else Color.White

    Button(
        onClick = onClick,
        enabled = enabled && !loading,
        shape = CircleShape,
        colors = ButtonDefaults.buttonColors(
            containerColor = container,
            contentColor = content,
            disabledContainerColor = container.copy(alpha = 0.28f),
            disabledContentColor = content.copy(alpha = 0.65f),
        ),
        elevation = ButtonDefaults.buttonElevation(
            defaultElevation = 2.dp,
            pressedElevation = 0.dp,
            disabledElevation = 0.dp,
        ),
        modifier = Modifier
            .fillMaxWidth()
            .height(54.dp)
            .then(if (testTag != null) Modifier.testTag(testTag) else Modifier),
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(9.dp),
        ) {
            if (loading) {
                CircularProgressIndicator(
                    modifier = Modifier.size(18.dp),
                    strokeWidth = 2.dp,
                    color = content,
                )
            }
            Text(
                text = label,
                style = MaterialTheme.typography.titleMedium,
                fontWeight = FontWeight.SemiBold,
            )
        }
    }
}
