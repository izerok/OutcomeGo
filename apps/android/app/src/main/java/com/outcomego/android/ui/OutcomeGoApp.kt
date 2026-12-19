@file:OptIn(
    androidx.compose.material3.ExperimentalMaterial3Api::class,
    androidx.compose.foundation.layout.ExperimentalLayoutApi::class,
)

package com.outcomego.android.ui

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.AnimatedContentTransitionScope
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.consumeWindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.systemBars
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.key
import com.outcomego.features.OutcomeBotOption
import com.outcomego.features.OutcomeWorkspaceScreen
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.zIndex
import androidx.core.content.ContextCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.repeatOnLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import androidx.navigation.NamedNavArgument
import androidx.navigation.NavBackStackEntry
import androidx.navigation.NavGraphBuilder
import androidx.navigation.NavType
import androidx.navigation.compose.NavHost
import androidx.navigation.compose.composable
import androidx.navigation.compose.rememberNavController
import androidx.navigation.navArgument
import com.outcomego.android.AppViewModel
import com.outcomego.android.EnterpriseInvitePromptState
import com.outcomego.android.EnterprisePausedNotice
import com.outcomego.android.EnterpriseUpgradeBlock
import com.outcomego.android.R
import com.outcomego.android.data.ChatMessage
import com.outcomego.android.ui.designsystem.GlassTier
import com.outcomego.android.ui.designsystem.SpatialAmbientCanvas
import com.outcomego.android.ui.designsystem.SpatialGlassBackdropProvider
import com.outcomego.android.ui.designsystem.SpatialGlassSurface
import com.outcomego.android.ui.designsystem.rememberSpatialGlassBackdrop
import com.outcomego.android.ui.designsystem.spatialGlassBackdropSource
import com.outcomego.android.ui.designsystem.SpatialMotion.spatialDrawerBackdropExit
import com.outcomego.android.ui.designsystem.SpatialMotion.spatialDrawerBackdropPopEnter
import com.outcomego.android.ui.designsystem.SpatialMotion.spatialDrawerEnter
import com.outcomego.android.ui.designsystem.SpatialMotion.spatialDrawerExit
import com.outcomego.android.ui.designsystem.SpatialMotion.spatialPopEnter
import com.outcomego.android.ui.designsystem.SpatialMotion.spatialPopExit
import com.outcomego.android.ui.designsystem.SpatialMotion.spatialPushEnter
import com.outcomego.android.ui.designsystem.SpatialMotion.spatialPushExit
import com.outcomego.android.ui.designsystem.SpatialPrimaryButton
import com.outcomego.android.ui.designsystem.SpatialRadii
import com.outcomego.android.ui.designsystem.SpatialSecondaryButton
import com.outcomego.android.ui.designsystem.SpatialSpacing
import com.outcomego.android.ui.designsystem.SpatialTheme
import com.outcomego.android.ui.screens.auth.SignInScreen
import com.outcomego.android.ui.screens.chat.ActivityPanelTab
import com.outcomego.android.ui.screens.chat.ChatScreen
import com.outcomego.android.ui.screens.details.BotDetailsScreen
import com.outcomego.android.data.BotMemoryApi
import com.outcomego.android.ui.screens.details.BotMemoryScreen
import com.outcomego.android.ui.screens.details.BotLibraryScreen
import com.outcomego.android.ui.screens.details.ComputerViewerScreen
import com.outcomego.android.ui.screens.details.ConversationProfileScreen
import com.outcomego.android.ui.screens.details.CreateConversationScreen
import com.outcomego.android.ui.screens.details.MarketplaceScreen
import com.outcomego.android.ui.screens.directory.DirectoryScreen
import com.outcomego.android.ui.screens.directory.MessageSearchScreen
import com.outcomego.android.ui.screens.directory.SidebarManagementScreen
import com.outcomego.android.ui.screens.system.OutboxScreen
import com.outcomego.android.ui.screens.system.ShareTargetScreen
import com.outcomego.features.AccountScreen
import com.outcomego.features.AccountSpaceOption
import com.outcomego.features.AndroidHaptics
import com.outcomego.features.AppSettings
import com.outcomego.features.EnterpriseTokenUsageScreen
import com.outcomego.features.PersonalTokenUsageDetailScreen
import com.outcomego.features.FeatureLoadState
import com.outcomego.features.FeatureOperationState
import com.outcomego.features.HapticEffect
import com.outcomego.features.HapticPolicy
import com.outcomego.features.LiveVoiceView
import com.outcomego.features.LocalAppHaptics
import com.outcomego.features.LocalAppLanguage
import com.outcomego.features.NetworkSharingDetailsScreen
import com.outcomego.features.PluginMarketplaceApi
import com.outcomego.features.PluginMarketplaceScreen
import com.outcomego.features.ProviderSettingsScreen
import com.outcomego.features.Routine
import com.outcomego.features.RoutineEditorScreen
import com.outcomego.features.RoutinesScreen
import com.outcomego.features.SettingsScreen
import com.outcomego.features.UpdatesScreen
import com.outcomego.features.VoiceSettingsScreen
import com.outcomego.features.CalendarSettingsScreen
import com.outcomego.features.WebProviderSettingsScreen
import com.outcomego.features.BotImageGenerationEntry
import com.outcomego.features.ImageGenerationSettingsScreen
import com.outcomego.features.localizedText
import com.outcomego.features.stopTargetFor
import com.outcomego.platform.AndroidLiveVoiceState
import com.outcomego.platform.AndroidNetworkProvider
import com.outcomego.platform.AndroidUpdateState
import com.outcomego.platform.computeUpdateIndicator
import com.outcomego.platform.NativeAttachmentPreview
import com.outcomego.platform.SharePayload
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive

private const val LOGIN = "login"
private const val DIRECTORY = "directory"
private const val CHAT = "chat/{conversationId}"
private const val BOT_DETAILS = "bot/{conversationId}/details?tab={tab}"
private const val BOT_MEMORY = "bot/{conversationId}/memory"
private const val BOT_LIBRARY = "bot/{conversationId}/library"
private const val PROFILE = "conversation/{conversationId}/profile"
private const val CREATE = "conversation/create"
private const val COMPUTER = "bot/{conversationId}/computer"
private const val MARKETPLACE = "marketplace"
private const val PLUGINS = "plugins"
private const val ROUTINES = "routines"
private const val ROUTINE_EDITOR = "routines/editor"
private const val OUTCOMES = "outcomes"
private const val SETTINGS = "settings"
private const val UPDATES = "updates"
private const val NETWORK_SHARING_DETAILS = "network-sharing-details"
private const val PROVIDERS = "providers"
private const val TOKEN_USAGE = "token-usage"
private const val PERSONAL_TOKEN_USAGE_DETAILS = "personal-token-usage-details"
private const val WEB_PROVIDERS = "web-providers"
private const val IMAGE_GENERATION = "image-generation"
private const val CALENDAR_SETTINGS = "calendar-settings"
private const val REALTIME_VOICE = "realtime-voice"
private const val OUTBOX = "outbox"
private const val SHARE = "share"
private const val ACCOUNT = "account"
private const val SIDEBAR = "sidebar"
private const val MESSAGE_SEARCH = "message-search"
private const val OUTCOME_BADGE_REFRESH_MILLIS = 30_000L

private fun liveVoicePermissionRequest(): Array<String> =
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        arrayOf(Manifest.permission.RECORD_AUDIO, Manifest.permission.BLUETOOTH_CONNECT)
    } else {
        arrayOf(Manifest.permission.RECORD_AUDIO)
    }

private fun AnimatedContentTransitionScope<NavBackStackEntry>.isSettingsOpening() =
    initialState.destination.route == DIRECTORY && targetState.destination.route == SETTINGS

private fun AnimatedContentTransitionScope<NavBackStackEntry>.isSettingsClosing() =
    initialState.destination.route == SETTINGS && targetState.destination.route == DIRECTORY

private fun NavGraphBuilder.spatialComposable(
    route: String,
    arguments: List<NamedNavArgument> = emptyList(),
    content: @Composable (NavBackStackEntry) -> Unit,
) {
    composable(route = route, arguments = arguments) { entry ->
        SpatialAmbientCanvas(modifier = Modifier.fillMaxSize()) {
            content(entry)
        }
    }
}

@Composable
fun OutcomeGoApp(
    appViewModel: AppViewModel = viewModel(),
    androidUpdateState: AndroidUpdateState = AndroidUpdateState.Idle,
    onCheckForAndroidUpdate: () -> Unit = {},
    onDownloadAndroidUpdate: () -> Unit = {},
    onInstallAndroidUpdate: () -> Unit = {},
    androidUpdateChannel: String = "stable",
    onSetAndroidUpdateChannel: (String) -> Unit = {},
) {
    val state by appViewModel.state.collectAsStateWithLifecycle()
    val serverUpdateState by appViewModel.serverUpdateState.collectAsStateWithLifecycle()
    val updateIndicator = remember(androidUpdateState, serverUpdateState) {
        computeUpdateIndicator(androidUpdateState, serverUpdateState)
    }
    val networkSharing by AndroidNetworkProvider.snapshot.collectAsStateWithLifecycle()
    val voiceState by appViewModel.voiceState.collectAsStateWithLifecycle()
    val navController = rememberNavController()
    val pluginClient = appViewModel.pluginFeatureApi
    val pluginApi = remember(pluginClient, state.session) { pluginClient?.let(::PluginMarketplaceApi) }
    val openPlugins: () -> Unit = { navController.navigate(PLUGINS) { launchSingleTop = true } }
    val context = LocalContext.current
    val microphonePermission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted) appViewModel.startVoice()
    }
    var pendingLiveVoiceConversationId by remember { mutableStateOf<String?>(null) }
    var pendingLiveVoiceMembers by remember { mutableStateOf<Pair<List<String>, String?>>(emptyList<String>() to null) }
    val liveVoicePermissions = rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { results ->
        val conversationId = pendingLiveVoiceConversationId
        val (members, speaker) = pendingLiveVoiceMembers
        pendingLiveVoiceConversationId = null
        pendingLiveVoiceMembers = emptyList<String>() to null
        if (results[Manifest.permission.RECORD_AUDIO] == true && conversationId != null) {
            appViewModel.startLiveVoice(conversationId, members, speaker)
        }
    }
    val notificationPermission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) {}
    val view = LocalView.current
    val lifecycleOwner = LocalLifecycleOwner.current
    val haptics = remember(view, context, lifecycleOwner) {
        AndroidHaptics(
            view = view,
            enabled = { HapticPolicy.isEnabled(context) },
            active = { lifecycleOwner.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED) },
        )
    }
    val failedMessages = state.messages.count { it.delivery == com.outcomego.android.data.Delivery.FAILED }
    var seenFailedMessages by remember { mutableStateOf(failedMessages) }
    LaunchedEffect(failedMessages) {
        if (failedMessages > seenFailedMessages) haptics.play(HapticEffect.Error)
        seenFailedMessages = failedMessages
    }
    var wasLoading by remember { mutableStateOf(false) }
    LaunchedEffect(state.loading) {
        if (wasLoading && !state.loading) {
            haptics.play(if (state.session != null) HapticEffect.Success else HapticEffect.Error)
        }
        wasLoading = state.loading
    }
    val operation = state.features.operation
    LaunchedEffect(operation) {
        if (operation is FeatureOperationState.Failed) haptics.play(HapticEffect.Error)
    }

    LaunchedEffect(state.session) {
        if (
            state.session != null &&
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            notificationPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
        }
    }

    LaunchedEffect(state.session?.server, serverUpdateState.updating) {
        val activeServer = state.session?.server?.takeIf(String::isNotBlank) ?: return@LaunchedEffect
        if (!serverUpdateState.updating) return@LaunchedEffect
        while (isActive && state.session?.server == activeServer) {
            delay(2_000L)
            appViewModel.refreshServerUpdate()
        }
    }

    LaunchedEffect(state.pendingExternalUrl) {
        state.pendingExternalUrl?.let { url ->
            context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
            appViewModel.consumeExternalUrl()
        }
    }

    val shareActionLabel = if (state.features.settings.language == AppSettings.Language.Chinese) "分享" else "Share"
    LaunchedEffect(state.pendingOutgoingShare) {
        state.pendingOutgoingShare?.let { share ->
            val intent = Intent(Intent.ACTION_SEND).apply {
                type = share.mimeType.ifBlank { "application/octet-stream" }
                putExtra(Intent.EXTRA_STREAM, NativeAttachmentPreview.contentUri(context, share.uri))
                putExtra(Intent.EXTRA_TEXT, share.fileName)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            context.startActivity(Intent.createChooser(intent, "$shareActionLabel ${share.fileName}"))
            appViewModel.consumeOutgoingShare()
        }
    }

    LaunchedEffect(state.session, state.enterprisePausedOffline, state.enterpriseBlockedUpgrade) {
        if (state.session == null && !state.restoringSession && navController.currentDestination?.route != LOGIN) {
            navController.navigate(LOGIN) { popUpTo(navController.graph.id) { inclusive = true } }
        }
    }
    var activePartitionHash by remember { mutableStateOf(state.session?.partitionHash) }
    LaunchedEffect(state.session?.partitionHash, state.restoringSession) {
        val nextHash = state.session?.partitionHash
        if (!state.restoringSession && activePartitionHash != null && nextHash != null && activePartitionHash != nextHash) {
            navController.navigate(DIRECTORY) { popUpTo(navController.graph.id) { inclusive = true } }
        }
        if (!state.restoringSession) {
            activePartitionHash = nextHash
        }
    }

    LaunchedEffect(state.pendingLink, state.pendingVoiceShortcut, state.session, state.enterprisePausedOffline, state.enterpriseBlockedUpgrade) {
        if (state.session == null || state.enterprisePausedOffline != null || state.enterpriseBlockedUpgrade != null) {
            return@LaunchedEffect
        }
        val target = state.pendingLink
        if (target != null) {
            navController.navigate("chat/${target.conversationId}") { launchSingleTop = true }
            appViewModel.openConversation(target.conversationId, target.messageId)
            appViewModel.consumeDeepLink()
            if (state.pendingVoiceShortcut) {
                appViewModel.consumeVoiceShortcut()
                microphonePermission.launch(Manifest.permission.RECORD_AUDIO)
            }
        } else if (navController.currentDestination?.route == LOGIN) {
            // Also covers add-server: the login page sits on top of settings,
            // and a verified sign-in lands on a fresh directory root.
            navController.navigate(DIRECTORY) { popUpTo(navController.graph.id) { inclusive = true } }
        }
    }
    LaunchedEffect(state.pendingShare != null, state.session, state.restoringSession) {
        if (state.session == null || state.restoringSession || state.pendingShare == null) return@LaunchedEffect
        if (navController.currentDestination?.route != SHARE) {
            navController.navigate(SHARE) { launchSingleTop = true }
        }
    }
    LaunchedEffect(state.pendingSystemAction, state.pendingSystemIdentifier, state.session) {
        val action = state.pendingSystemAction ?: return@LaunchedEffect
        if (state.session == null) return@LaunchedEffect
        when {
            action == "run-routine" -> {
                state.pendingSystemIdentifier?.let(appViewModel::runRoutineById)
                navController.navigate(ROUTINES)
            }
            action == "send-bot-task" -> {
                val conversation = state.conversations.firstOrNull { it.botId == state.pendingSystemIdentifier }
                if (conversation != null) {
                    appViewModel.openConversation(conversation.id)
                    state.pendingSystemPayload?.takeIf(String::isNotBlank)?.let(appViewModel::updateDraft)
                    navController.navigate("chat/${conversation.id}")
                } else {
                    navController.navigate(DIRECTORY)
                }
            }
            action == "find-messages" -> navController.navigate(MESSAGE_SEARCH)
            action == "open-bot" -> {
                val conversation = state.conversations.firstOrNull { it.botId == state.pendingSystemIdentifier }
                if (conversation != null) navController.navigate("bot/${conversation.id}/details")
                else navController.navigate(DIRECTORY)
            }
            action.contains("routine", ignoreCase = true) -> navController.navigate(ROUTINES)
            action.contains("plugin", ignoreCase = true) -> openPlugins()
            action.contains("settings", ignoreCase = true) -> navController.navigate(SETTINGS)
            else -> state.pendingSystemIdentifier?.let { identifier ->
                appViewModel.openConversation(identifier)
                navController.navigate("chat/$identifier")
            }
                ?: appViewModel.acceptShare(SharePayload(action, null, "text/plain"))
        }
        appViewModel.consumeSystemAction()
    }

    if (state.restoringSession) {
        Box(Modifier.fillMaxSize())
        return
    }

    var outcomeOpening by remember(state.session) { mutableStateOf<com.outcomego.mobile.core.OutcomeLinkTarget?>(null) }
    var outcomeOpeningGeneration by remember(state.session) { mutableStateOf(0) }
    val outcomeGateway = appViewModel.outcomeReadGateway
    var outcomesSupported by remember(state.session, outcomeGateway) { mutableStateOf(false) }
    var hasPendingOutcomes by remember(state.session, outcomeGateway, outcomesSupported) { mutableStateOf(false) }
    // True only once the server said goal management is off; until then a pending link may still open.
    var outcomesTurnedOff by remember(state.session, outcomeGateway) { mutableStateOf(false) }
    var resumeCount by remember { mutableStateOf(0) }
    // The switch lives in Desktop settings, so look again whenever the app returns to the foreground.
    LifecycleEventEffect(Lifecycle.Event.ON_RESUME) { resumeCount += 1 }
    LaunchedEffect(state.session, outcomeGateway, resumeCount) {
        if (state.session == null) return@LaunchedEffect
        // Goal management is opt-in: off (or unreadable) hides the entry. A server without the switch
        // answers 404 and keeps the older behaviour of probing the Outcome API.
        val enabled = outcomeGateway.outcomesEnabled().fold(
            onSuccess = { it },
            onFailure = { if (it is UnsupportedOperationException) null else false },
        )
        outcomesTurnedOff = enabled == false
        if (enabled == false && navController.currentDestination?.route == OUTCOMES) navController.popBackStack()
        outcomesSupported = if (enabled == false) false else outcomeGateway.listOutcomes().fold(
            onSuccess = { it != null },
            onFailure = { it !is UnsupportedOperationException },
        )
    }
    LaunchedEffect(state.pendingOutcomeLink, state.session, outcomesTurnedOff) {
        val target = state.pendingOutcomeLink ?: return@LaunchedEffect
        if (state.session == null) return@LaunchedEffect
        if (outcomesTurnedOff) {
            appViewModel.consumeOutcomeDeepLink()
            return@LaunchedEffect
        }
        outcomeOpening = target
        outcomeOpeningGeneration += 1
        navController.navigate(OUTCOMES) { launchSingleTop = true }
        appViewModel.consumeOutcomeDeepLink()
    }


    val liveVoiceActive = state.liveVoice.state != AndroidLiveVoiceState.Idle &&
        state.liveVoiceConversationId != null
    val liveVoiceBackdrop = rememberSpatialGlassBackdrop()

    CompositionLocalProvider(LocalAppLanguage provides state.features.settings.language, LocalAppHaptics provides haptics) {
        val globalEnterprisePolicyBanner = if (
            state.session?.isEnterprise == true &&
            state.enterprisePausedOffline == null &&
            state.enterpriseBlockedUpgrade == null
        ) {
            when (state.session?.policyState) {
                "restricted_expired" -> localizedText(
                    "This enterprise workspace is in a restricted state. Only approved operations are available. Contact your administrator to renew.",
                    "当前企业空间已进入到期受限状态，仅开放获准操作，请联系企业管理员续期。",
                )
                "exiting" -> localizedText(
                    "This enterprise workspace is in an exit window. Contact your administrator for data export or bot handover details.",
                    "当前企业空间正处于退出窗口期，请联系企业管理员了解数据导出或机器人交接安排。",
                )
                else -> null
            }
        } else {
            null
        }
        Box(
            Modifier
                .fillMaxSize()
                .windowInsetsPadding(WindowInsets.systemBars)
                .consumeWindowInsets(WindowInsets.systemBars),
        ) {
            Column(
                Modifier
                    .fillMaxSize()
                    .then(if (liveVoiceActive) Modifier.spatialGlassBackdropSource(liveVoiceBackdrop) else Modifier),
            ) {
                if (!globalEnterprisePolicyBanner.isNullOrBlank()) {
                    val colors = SpatialTheme.colors
                    SpatialGlassSurface(
                        tier = GlassTier.Subtle,
                        shape = RoundedCornerShape(0.dp),
                        containerColor = colors.danger.copy(alpha = 0.14f),
                        modifier = Modifier
                            .fillMaxWidth()
                            .testTag("enterprise-policy-banner"),
                    ) {
                        Text(
                            text = globalEnterprisePolicyBanner,
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.danger,
                            modifier = Modifier.padding(horizontal = 16.dp, vertical = 10.dp),
                        )
                    }
                }
                Box(Modifier.weight(1f).fillMaxWidth()) {
                NavHost(
                navController = navController,
                startDestination = if (state.session != null) DIRECTORY else LOGIN,
                enterTransition = { if (isSettingsOpening()) spatialDrawerEnter() else spatialPushEnter() },
                exitTransition = { if (isSettingsOpening()) spatialDrawerBackdropExit() else spatialPushExit() },
                popEnterTransition = { if (isSettingsClosing()) spatialDrawerBackdropPopEnter() else spatialPopEnter() },
                popExitTransition = { if (isSettingsClosing()) spatialDrawerExit() else spatialPopExit() },
            ) {
                spatialComposable(LOGIN) {
                    LaunchedEffect(Unit) { appViewModel.refreshSavedSpaces() }
                    val loginSavedSpaces = remember(state.savedSpaces) {
                        state.savedSpaces.map { saved ->
                            AccountSpaceOption(
                                partitionHash = saved.partitionHash,
                                server = saved.server,
                                userId = saved.userId,
                                isEnterprise = saved.isEnterprise,
                                enterpriseName = saved.enterpriseName,
                                isActive = false,
                            )
                        }
                    }
                    SignInScreen(
                        loading = state.loading,
                        checkingServer = state.authChecking,
                        validatedServer = state.validatedServer,
                        validatedConnectToEnterprise = state.validatedConnectToEnterprise,
                        validatedEnterpriseName = state.validatedEnterpriseName,
                        prefillServer = state.signInPrefillServer,
                        prefillEnterprise = state.signInPrefillEnterprise,
                        prefillUsername = state.signInPrefillUsername,
                        error = state.error,
                        savedSpaces = loginSavedSpaces,
                        switchingSpace = state.switchingSpace,
                        onSwitchToSavedSpace = appViewModel::switchToSavedSpace,
                        onCheckServer = appViewModel::checkServer,
                        onClearValidation = appViewModel::clearServerValidation,
                        onContinue = { srv, user, cred, isEnterprise ->
                            appViewModel.signIn(srv, user, cred, isEnterprise)
                        },
                        onPreview = appViewModel::signInPreview,
                        initialServer = state.prefillServer,
                        initialUsername = state.prefillUsername,
                        savedServers = state.savedServers,
                        onSelectSavedServer = { saved ->
                            if (saved.expired) {
                                appViewModel.beginAddServer(saved.server, saved.username)
                            } else {
                                appViewModel.switchServer(saved.accountKey)
                            }
                        },
                        onBack = if (state.session != null) {
                            {
                                appViewModel.cancelAddServer()
                                navController.popBackStack()
                            }
                        } else {
                            null
                        },
                    )
                }
                spatialComposable(DIRECTORY) { entry ->
                    LaunchedEffect(entry, state.session, outcomeGateway, outcomesSupported) {
                        if (!outcomesSupported || state.session == null) return@LaunchedEffect
                        entry.lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) {
                            while (isActive) {
                                outcomeGateway.hasPendingOutcomes().onSuccess { hasPendingOutcomes = it }
                                delay(OUTCOME_BADGE_REFRESH_MILLIS)
                            }
                        }
                    }
                    DirectoryScreen(
                        accountName = state.session?.accountName.orEmpty(),
                        enterprisePolicyBanner = null,
                        rows = state.conversations,
                        searchResults = state.searchResults,
                        searchLoading = state.searchLoading,
                        searchError = state.searchError,
                        sidebar = state.sidebar,
                        onOpen = { conversation ->
                            appViewModel.openConversation(conversation.id)
                            navController.navigate("chat/${conversation.id}")
                        },
                        onRoutines = { navController.navigate(CREATE) },
                        onOutcomes = if (outcomesSupported) ({ outcomeOpening = null; navController.navigate(OUTCOMES) { launchSingleTop = true } }) else null,
                        hasPendingOutcomes = hasPendingOutcomes,
                        updateIndicator = updateIndicator,
                        onOpenUpdates = { navController.navigate(UPDATES) { launchSingleTop = true } },
                        onSettings = { navController.navigate(SETTINGS) { launchSingleTop = true } },
                        onPlugins = openPlugins,
                        onSearch = appViewModel::search,
                        onClearSearch = appViewModel::clearSearch,
                        onOpenSearchResult = { result ->
                            result.channelId?.let { conversationId ->
                                appViewModel.openConversation(conversationId, result.messageId)
                                navController.navigate("chat/$conversationId")
                            }
                        },
                        onBotDetails = { conversation ->
                            if (conversation.isGroup) {
                                navController.navigate("conversation/${conversation.id}/profile")
                            } else {
                                navController.navigate("bot/${conversation.id}/details")
                            }
                        },
                        onTogglePin = appViewModel::togglePinned,
                        onMoveToSection = { conversationId, sectionId ->
                            appViewModel.moveToSection(conversationId, sectionId)
                        },
                        onToggleSection = appViewModel::toggleSection,
                    )
                }
                spatialComposable(
                    BOT_DETAILS,
                    arguments = listOf(
                        navArgument("conversationId") { type = NavType.StringType },
                        navArgument("tab") {
                            type = NavType.StringType
                            defaultValue = "settings"
                        },
                    ),
                ) { entry ->
                    val id = entry.arguments?.getString("conversationId").orEmpty()
                    val initialTab = ActivityPanelTab.fromRouteArg(entry.arguments?.getString("tab"))
                    val conversation = state.conversations.firstOrNull { it.id == id }
                        ?: state.hiddenConversations.firstOrNull { it.id == id }
                    val botId = conversation?.botId
                    val imageGenerationEnabled = conversation?.imageGenerationEnabled
                    var imageGenerationConfigured by remember(botId) { mutableStateOf<Boolean?>(null) }
                    val isEnterpriseSpace = state.session?.isEnterprise == true
                    LaunchedEffect(botId, imageGenerationEnabled, isEnterpriseSpace) {
                        imageGenerationConfigured = if (!isEnterpriseSpace && imageGenerationEnabled == true) {
                            appViewModel.loadImageGeneration(false).getOrNull()?.let { it.model != null }
                        } else null
                    }
                    LaunchedEffect(id, botId) {
                        appViewModel.refreshDirectory()
                        appViewModel.loadChannelLibrary(id, refresh = false)
                        if (!botId.isNullOrBlank()) {
                            appViewModel.loadRoutinesForBot(botId)
                            appViewModel.refreshActivityPanel(botId)
                        }
                    }
                    val routinesState = botId?.let { state.features.routinesByBotId[it] ?: FeatureLoadState.Loading }
                    val libraryState = state.features.libraryByChannelId[id]
                    BotDetailsScreen(
                        conversation = conversation,
                        accountName = state.session?.accountName.orEmpty(),
                        routinesState = routinesState,
                        libraryState = libraryState,
                        isEnterpriseSpace = isEnterpriseSpace,
                        activityPanel = state.activityPanel,
                        initialTab = initialTab,
                        onRefreshActivityPanel = { appViewModel.refreshActivityPanel(botId) },
                        onLoadActivityTask = appViewModel::loadActivityTaskDetail,
                        onDecideActivityApproval = appViewModel::decideActivityApproval,
                        onDismissActivityTask = appViewModel::dismissActivityTask,
                        onClearActivityPanelNotice = appViewModel::clearActivityPanelNotice,
                        onOpenGoal = { outcomeId ->
                            if (!outcomesTurnedOff) {
                                outcomeOpening = com.outcomego.mobile.core.OutcomeLinkTarget(outcomeId = outcomeId)
                                outcomeOpeningGeneration += 1
                                navController.navigate(OUTCOMES) { launchSingleTop = true }
                            }
                        },
                        onBack = { navController.popBackStack() },
                        onOpenChat = {
                            appViewModel.openConversation(id)
                            navController.navigate("chat/$id")
                        },
                        onComputer = { navController.navigate("bot/$id/computer") },
                        onRoutines = {
                            botId?.let(appViewModel::loadRoutinesForBot)
                            navController.navigate(ROUTINES)
                        },
                        onLibrary = { navController.navigate("bot/$id/library") },
                        onMemories = if (botId.isNullOrBlank() || conversation?.isGroup != false || pluginClient == null) null else {
                            { navController.navigate("bot/${android.net.Uri.encode(id)}/memory") }
                        },
                        memoryUpdated = botId in state.unseenMemoryBots,
                        onEdit = { navController.navigate("conversation/$id/profile") },
                        onHide = { appViewModel.setConversationHidden(it, true); navController.popBackStack() },
                        onDelete = {
                            appViewModel.deleteConversation(it)
                            navController.navigate(DIRECTORY) { popUpTo(DIRECTORY) { inclusive = true } }
                        },
                        onDuplicate = { appViewModel.duplicateBot(it) },
                        onNotifications = { row, enabled -> appViewModel.setBotNotifications(row, enabled) },
                        onImageGeneration = appViewModel::setBotImageGeneration,
                        imageGenerationConfigured = imageGenerationConfigured,
                        loadInferenceCatalog = appViewModel::loadServerInferenceSettings,
                        onUpdateModel = appViewModel::setBotModel,
                        onOpenImageGenerationSettings = { navController.navigate(IMAGE_GENERATION) },
                    )
                }
                spatialComposable(CREATE) {
                    CreateConversationScreen(
                        bots = state.conversations.filter { it.isBot },
                        onCreateBot = { name, description, instructions, icon, color ->
                            appViewModel.createBot(name, description, instructions, icon, color)
                            navController.popBackStack()
                        },
                        onCreateGroup = { name, botIds ->
                            appViewModel.createGroup(name, botIds)
                            navController.popBackStack()
                        },
                        onBack = { navController.popBackStack() },
                    )
                }
                spatialComposable(PROFILE, arguments = listOf(navArgument("conversationId") { type = NavType.StringType })) { entry ->
                    val id = entry.arguments?.getString("conversationId").orEmpty()
                    LaunchedEffect(id) { appViewModel.refreshDirectory() }
                    val conversation = state.conversations.firstOrNull { it.id == id }
                        ?: state.hiddenConversations.firstOrNull { it.id == id }
                    val voiceSettings = (state.features.voiceSettings as? FeatureLoadState.Ready)?.value
                    val effectiveTtsKind = voiceSettings?.effectiveRoute?.tts?.kind
                        ?: voiceSettings?.routing?.tts?.kind
                        ?: voiceSettings?.defaultProvider
                        ?: "volcengine"
                    val effectiveDefaultVoice = voiceSettings?.effectiveRoute?.tts?.voice?.takeIf { it.isNotBlank() }
                        ?: voiceSettings?.routing?.tts?.voice?.takeIf { it.isNotBlank() }
                        ?: voiceSettings?.voice?.takeIf { it.isNotBlank() }
                    val localModels = (state.features.voiceLocalModels as? FeatureLoadState.Ready)?.value
                    val effectiveTtsModel = voiceSettings?.effectiveRoute?.tts?.model
                        ?: voiceSettings?.routing?.tts?.model
                        ?: voiceSettings?.ttsModel
                    val managedVoiceOptions = localModels?.models
                        ?.firstOrNull { it.task == "tts" && (effectiveTtsModel.isNullOrBlank() || it.id == effectiveTtsModel) }
                        ?.voices
                        ?.map { it.id to "${it.name} (${it.id})" }
                        ?.takeIf { it.isNotEmpty() }
                        ?: listOf(
                            "zf_001" to "zf_001", "zf_002" to "zf_002", "zf_003" to "zf_003", "zf_004" to "zf_004",
                            "zm_001" to "zm_001", "zm_002" to "zm_002", "zm_003" to "zm_003", "zm_004" to "zm_004",
                            "af_heart" to "af_heart", "af_bella" to "af_bella", "am_adam" to "am_adam",
                        )
                    ConversationProfileScreen(
                        conversation = conversation,
                        bots = state.conversations.filter { it.isBot },
                        accountName = state.session?.accountName.orEmpty(),
                        voiceProvider = effectiveTtsKind,
                        defaultVoiceLabel = effectiveDefaultVoice,
                        managedVoiceOptions = managedVoiceOptions,
                        hideBotVoice = state.session?.isEnterprise == true || voiceSettings?.workspaceScope == "enterprise",
                        onSaveBot = { current, name, botTitle, description, instructions, voice, icon, color, resetAvatar ->
                            appViewModel.updateBot(current, name, botTitle, description, instructions, voice, icon, color, resetAvatar)
                            navController.popBackStack()
                        },
                        onSaveGroup = { current, name, description, botIds ->
                            appViewModel.updateGroup(current, name, description, botIds)
                            navController.popBackStack()
                        },
                        onGroupNotificationMute = appViewModel::setGroupNotificationMute,
                        onBack = { navController.popBackStack() },
                    )
                }
                spatialComposable(BOT_MEMORY, arguments = listOf(navArgument("conversationId") { type = NavType.StringType })) { entry ->
                    val id = entry.arguments?.getString("conversationId").orEmpty()
                    val conversation = state.conversations.firstOrNull { it.id == id }
                        ?: state.hiddenConversations.firstOrNull { it.id == id }
                    val botId = conversation?.botId?.takeIf { it.isNotBlank() }
                    val api = remember(pluginClient, botId) {
                        if (pluginClient != null && botId != null) BotMemoryApi(pluginClient, botId) else null
                    }
                    if (api != null && botId != null) {
                        BotMemoryScreen(
                            api = api,
                            botName = conversation.title,
                            eventVersion = state.memoryRefresh[botId] ?: 0,
                            reconnectVersion = state.memoryReconnect,
                            unseen = botId in state.unseenMemoryBots,
                            onAcknowledge = { appViewModel.acknowledgeMemoryChanges(botId) },
                            onBack = { navController.popBackStack() },
                        )
                    } else {
                        LaunchedEffect(Unit) { navController.popBackStack() }
                    }
                }
                spatialComposable(BOT_LIBRARY, arguments = listOf(navArgument("conversationId") { type = NavType.StringType })) { entry ->
                    val id = entry.arguments?.getString("conversationId").orEmpty()
                    val conversation = state.conversations.firstOrNull { it.id == id }
                        ?: state.hiddenConversations.firstOrNull { it.id == id }
                    LaunchedEffect(id) {
                        appViewModel.loadChannelLibrary(id, refresh = true)
                    }
                    BotLibraryScreen(
                        conversation = conversation,
                        conversations = state.conversations,
                        state = state.features.libraryByChannelId[id] ?: com.outcomego.features.ChannelLibraryState(),
                        onBack = { navController.popBackStack() },
                        onRefresh = { appViewModel.loadChannelLibrary(id, refresh = true) },
                        onLoadMore = { appViewModel.loadMoreChannelLibrary(id) },
                        onTogglePin = { item -> appViewModel.toggleLibraryPin(id, item) },
                        onDownloadAttachment = { attachment -> appViewModel.downloadLibraryAttachment(id, attachment) },
                        onSaveAttachmentToUri = appViewModel::saveLibraryAttachmentToUri,
                        onShareAttachment = appViewModel::shareChatAttachment,
                        onForwardAttachment = { attachment, targetConversationId ->
                            appViewModel.forwardChatAttachment(attachment, targetConversationId)
                        },
                    )
                }
                spatialComposable(COMPUTER, arguments = listOf(navArgument("conversationId") { type = NavType.StringType })) { entry ->
                    val id = entry.arguments?.getString("conversationId").orEmpty()
                    val conversation = state.conversations.firstOrNull { it.id == id }
                    ComputerViewerScreen(
                        title = conversation?.title ?: localizedText("Cloud computer", "云电脑"),
                        botId = conversation?.botId.orEmpty(),
                        server = state.session?.server,
                        requestGrant = appViewModel::requestComputerGrant,
                        requestStatus = appViewModel::computerStatus,
                        setTakeover = appViewModel::setComputerTakeover,
                        setPaused = appViewModel::setComputerPaused,
                        sendAction = appViewModel::sendComputerAction,
                        sendClipboard = appViewModel::sendComputerClipboard,
                        onBack = { navController.popBackStack() },
                    )
                }
                spatialComposable(CHAT, arguments = listOf(navArgument("conversationId") { type = NavType.StringType })) { entry ->
                    val id = entry.arguments?.getString("conversationId").orEmpty()
                    val conversation = state.conversations.firstOrNull { it.id == id }
                    LaunchedEffect(id, conversation?.botId) {
                        if (state.activeConversationId != id) {
                            appViewModel.openConversation(id)
                        } else {
                            conversation?.botId?.let { botId ->
                                appViewModel.loadRoutinesForBot(botId)
                                appViewModel.refreshActivityPanel(botId)
                            }
                        }
                    }
                    ChatScreen(
                        conversationId = id,
                        onOpenPlugins = openPlugins,
                        pollReplyPreview = appViewModel::pollReplyPreview,
                        accountName = state.session?.accountName.orEmpty(),
                        title = conversation?.title ?: localizedText("Conversation", "对话"),
                        messages = state.messages,
                        targetMessageId = state.activeMessageId,
                        draft = state.draft,
                        replyingTo = state.replyingTo,
                        onReply = appViewModel::startReply,
                        onCancelReply = appViewModel::cancelReply,
                        onOpenRoutine = {
                            conversation?.botId?.let(appViewModel::loadRoutinesForBot)
                            navController.navigate(ROUTINES)
                        },
                        onOpenOutcome = { outcomeId ->
                            if (!outcomesTurnedOff) {
                                outcomeOpening = com.outcomego.mobile.core.OutcomeLinkTarget(outcomeId = outcomeId)
                                outcomeOpeningGeneration += 1
                                navController.navigate(OUTCOMES) { launchSingleTop = true }
                            }
                        },
                        loadOutcomeStatus = { outcomeId -> outcomeGateway.outcomeDetail(outcomeId).getOrNull()?.status },
                        error = state.error,
                        onBack = { navController.popBackStack() },
                        onBotDetails = {
                            if (conversation?.isGroup == true) {
                                navController.navigate("conversation/$id/profile")
                            } else {
                                navController.navigate("bot/$id/details?tab=settings")
                            }
                        },
                        onOpenActivityHub = { tab ->
                            navController.navigate("bot/$id/details?tab=${tab.name.lowercase()}")
                        },
                        onDraftChange = appViewModel::updateDraft,
                        onSend = appViewModel::sendDraft,
                        onRetry = appViewModel::retryMessage,
                        voiceState = voiceState,
                        onStartVoice = { microphonePermission.launch(Manifest.permission.RECORD_AUDIO) },
                        onStopVoice = appViewModel::stopVoice,
                        onRetryVoice = appViewModel::retryVoice,
                        onCancelVoice = appViewModel::cancelVoice,
                        liveVoice = state.liveVoice,
                        onStartLiveVoice = { members, speaker ->
                            val recordGranted = ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
                            val bluetoothMissing = Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
                                ContextCompat.checkSelfPermission(context, Manifest.permission.BLUETOOTH_CONNECT) != PackageManager.PERMISSION_GRANTED
                            if (recordGranted && !bluetoothMissing) {
                                appViewModel.startLiveVoice(id, members, speaker)
                            } else {
                                pendingLiveVoiceConversationId = id
                                pendingLiveVoiceMembers = members to speaker
                                liveVoicePermissions.launch(liveVoicePermissionRequest())
                            }
                        },
                        groupMembers = if (conversation?.isGroup == true) {
                            val memberIds = conversation.memberBotIds.toSet()
                            state.conversations.filter { it.isBot && it.botId in memberIds }
                        } else {
                            emptyList()
                        },
                        onStopLiveVoice = appViewModel::stopLiveVoice,
                        onMuteLiveVoiceMicrophone = appViewModel::setLiveVoiceMicrophoneMuted,
                        onMuteLiveVoiceSpeaker = appViewModel::setLiveVoiceSpeakerMuted,
                        operation = state.features.operation,
                        pendingAttachments = state.pendingAttachments,
                        hasMoreHistory = state.hasMoreHistory,
                        historyLoading = state.historyLoading,
                        conversations = state.conversations,
                        onLoadOlder = appViewModel::loadOlderHistory,
                        onUpload = appViewModel::uploadChatAttachment,
                        onRemoveAttachment = appViewModel::removePendingAttachment,
                        onDownload = appViewModel::downloadChatAttachment,
                        onSaveAttachment = appViewModel::saveChatAttachment,
                        onShareAttachment = appViewModel::shareChatAttachment,
                        onForwardAttachment = appViewModel::forwardChatAttachment,
                        onAction = appViewModel::submitChatAction,
                        onReaction = appViewModel::reactToChatMessage,
                        onMessageAction = appViewModel::mutateChatMessage,
                        onContext = appViewModel::loadMessageContext,
                        threadContext = state.threadContext,
                        threadContextTruncated = state.threadContextTruncated,
                        activity = state.activity,
                        bot = conversation,
                        activityPanel = state.activityPanel,
                        onRefreshActivityPanel = { appViewModel.refreshActivityPanel(conversation?.botId) },
                        stopAvailable = conversation != null &&
                            state.activeConversationId == id &&
                            stopTargetFor(
                                channelId = id,
                                isGroup = conversation.isGroup,
                                isBotDm = conversation.isBot,
                                runs = state.activeRuns,
                            ) != null,
                        stopping = id in state.stoppingByChannel,
                        stopIsGroup = conversation?.isGroup == true,
                        onStop = appViewModel::stopGeneration,
                        stopWarning = if (state.activeConversationId == id) state.stopWarning else null,
                        stoppedNotice = state.stoppedNotices[id],
                    )
                }
                spatialComposable(ROUTINES) {
                    RoutinesScreen(
                        state = state.features.routines,
                        onRetry = appViewModel::loadFeatureData,
                        onAdd = { appViewModel.startRoutineEditor(); navController.navigate(ROUTINE_EDITOR) },
                        onEdit = { appViewModel.startRoutineEditor(it); navController.navigate(ROUTINE_EDITOR) },
                        onToggle = appViewModel::toggleRoutine,
                        onRun = appViewModel::runRoutine,
                        onBack = { navController.popBackStack() },
                    )
                }
                spatialComposable(ROUTINE_EDITOR) {
                    val draft = state.features.routineDraft
                    var shown by remember { mutableStateOf(draft) }
                    if (draft != null) shown = draft
                    LaunchedEffect(draft == null) {
                        if (draft == null && navController.currentDestination?.route == ROUTINE_EDITOR) {
                            navController.popBackStack()
                        }
                    }
                    shown?.let { routine ->
                        RoutineEditorScreen(
                            routine = routine,
                            onChange = appViewModel::updateRoutineDraft,
                            onSave = appViewModel::saveRoutine,
                            onBack = { navController.popBackStack() },
                            onDelete = routine.id.takeIf(String::isNotBlank)?.let { { appViewModel.deleteRoutine() } },
                            operation = state.features.operation,
                        )
                    }
                }
                spatialComposable(OUTCOMES) {
                    val outcomeBots = remember(state.conversations) {
                        state.conversations
                            .filter { !it.isGroup && (it.isBot || !it.botId.isNullOrBlank()) }
                            .map {
                                OutcomeBotOption(
                                    id = it.botId ?: it.id,
                                    name = it.title,
                                    avatarPath = it.avatarPath,
                                    avatarColor = it.avatarColor,
                                    botIcon = it.botIcon,
                                )
                            }
                            .distinctBy { it.id }
                    }
                    key(state.session, outcomeGateway, outcomeOpeningGeneration, outcomeOpening) {
                        OutcomeWorkspaceScreen(
                            gateway = outcomeGateway,
                            bots = outcomeBots,
                            initialTarget = outcomeOpening,
                            accountName = state.session?.accountName.orEmpty(),
                            isEnterpriseSpace = state.session?.isEnterprise == true,
                            onAuthenticationRequired = { target ->
                                if (appViewModel.requireOutcomeAuthentication(target, state.session, outcomeGateway)) {
                                    navController.navigate(LOGIN) { popUpTo(navController.graph.id) { inclusive = true } }
                                }
                            },
                            onBack = { navController.popBackStack() },
                            onOpenConversation = { id ->
                                appViewModel.openConversation(id)
                                navController.navigate("chat/$id") { launchSingleTop = true }
                            },
                            onOpenChannel = { channelId, messageId ->
                                appViewModel.openConversation(channelId, messageId)
                                navController.navigate("chat/$channelId") { launchSingleTop = true }
                            },
                            onOpenRoutine = { navController.navigate(ROUTINES) },
                            onUnsupported = {
                                outcomesSupported = false
                                navController.popBackStack()
                            },
                        )
                    }
                }
                spatialComposable(SETTINGS) {
                    val isEnterpriseSpace = state.session?.isEnterprise == true
                    SettingsScreen(
                        settings = state.features.settings,
                        streamBotReplies = appViewModel::streamBotReplies,
                        accountName = state.session?.accountName.orEmpty(),
                        server = state.session?.server.orEmpty(),
                        isEnterpriseSpace = isEnterpriseSpace,
                        enterpriseName = state.session?.enterpriseName,
                        networkSharing = networkSharing,
                        onToggleNetworkSharing = { enabled ->
                            if (enabled) AndroidNetworkProvider.start(context, allowSharing = true)
                            else AndroidNetworkProvider.stop(context)
                        },
                        onNetworkSharingDetails = { navController.navigate(NETWORK_SHARING_DETAILS) },
                        androidVersion = appViewModel.androidVersionName,
                        serverVersion = serverUpdateState.release?.releaseVersion,
                        updateIndicator = updateIndicator,
                        onUpdates = { navController.navigate(UPDATES) { launchSingleTop = true } },
                        onChange = appViewModel::saveSettings,
                        onSignOut = {
                            appViewModel.signOut()
                            navController.navigate(LOGIN) { popUpTo(navController.graph.id) { inclusive = true } }
                        },
                        onBack = { navController.popBackStack() },
                        onProviders = { if (!isEnterpriseSpace) navController.navigate(PROVIDERS) },
                        onTokenUsage = {
                            appViewModel.loadEnterpriseTokenUsage()
                            navController.navigate(TOKEN_USAGE) { launchSingleTop = true }
                        },
                        onRealtimeVoice = { navController.navigate(REALTIME_VOICE) },
                        onWebProviders = { navController.navigate(WEB_PROVIDERS) },
                        onImageGeneration = { if (!isEnterpriseSpace) navController.navigate(IMAGE_GENERATION) },
                        onOutbox = { navController.navigate(OUTBOX) },
                        onAccount = { navController.navigate(ACCOUNT) },
                        onPlugins = openPlugins,
                        onSidebar = { navController.navigate(SIDEBAR) },
                        calendarSupported = appViewModel::calendarSupported,
                        onCalendar = { navController.navigate(CALENDAR_SETTINGS) },
                        savedServers = state.savedServers,
                        onSwitchServer = { key ->
                            appViewModel.switchServer(key)
                            navController.popBackStack()
                        },
                        onRemoveSavedServer = appViewModel::removeSavedServer,
                        onAddServer = {
                            appViewModel.beginAddServer()
                            navController.navigate(LOGIN)
                        },
                        onReauthenticateServer = { saved ->
                            appViewModel.beginAddServer(saved.server, saved.username)
                            navController.navigate(LOGIN)
                        },
                        authBusy = state.authBusy,
                    )
                }
                spatialComposable(CALENDAR_SETTINGS) {
                    CalendarSettingsScreen(
                        load = appViewModel::loadCalendarSettings,
                        createSubscription = appViewModel::createCalendarSubscription,
                        rotateSubscription = appViewModel::rotateCalendarSubscription,
                        revokeSubscription = appViewModel::revokeCalendarSubscription,
                        createAccount = appViewModel::createCalendarSyncAccount,
                        setAccountWritable = appViewModel::setCalendarSyncAccountWritable,
                        rotateAccount = appViewModel::rotateCalendarSyncAccount,
                        revokeAccount = appViewModel::revokeCalendarSyncAccount,
                        onBack = { navController.popBackStack() },
                    )
                }
                spatialComposable(UPDATES) {
                    UpdatesScreen(
                        language = state.features.settings.language,
                        server = state.session?.server.orEmpty(),
                        androidVersion = appViewModel.androidVersionName,
                        androidUpdateState = androidUpdateState,
                        androidUpdateChannel = androidUpdateChannel,
                        serverUpdateState = serverUpdateState,
                        onCheckForAndroidUpdate = onCheckForAndroidUpdate,
                        onDownloadAndroidUpdate = onDownloadAndroidUpdate,
                        onInstallAndroidUpdate = onInstallAndroidUpdate,
                        onRefreshServerUpdate = appViewModel::refreshServerUpdate,
                        onStartServerUpdate = appViewModel::startServerUpdate,
                        onStopBusyBot = appViewModel::stopBusyBotForServerUpdate,
                        onSetUpdateChannel = onSetAndroidUpdateChannel,
                        onBack = { navController.popBackStack() },
                    )
                }
                spatialComposable(NETWORK_SHARING_DETAILS) {
                    NetworkSharingDetailsScreen(
                        provider = networkSharing,
                        language = state.features.settings.language,
                        onBack = { navController.popBackStack() },
                    )
                }
                spatialComposable(OUTBOX) {
                    OutboxScreen(
                        items = state.outbox,
                        onRetry = appViewModel::retryQueuedMessage,
                        onDiscard = appViewModel::discardQueuedMessage,
                        onBack = { navController.popBackStack() },
                    )
                }
                spatialComposable(ACCOUNT) {
                    LaunchedEffect(Unit) { appViewModel.refreshSavedSpaces() }
                    val session = state.session
                    val accountProfile = (state.features.account as? FeatureLoadState.Ready)?.value?.profile
                    val currentPartitionHash = session?.partitionHash.orEmpty()
                    val spaceOptions = remember(state.savedSpaces, currentPartitionHash, session?.accountName) {
                        state.savedSpaces.map { saved ->
                            val isActive = saved.partitionHash == currentPartitionHash
                            AccountSpaceOption(
                                partitionHash = saved.partitionHash,
                                server = saved.server,
                                userId = saved.userId,
                                displayName = if (isActive) session?.accountName else null,
                                isEnterprise = saved.isEnterprise,
                                enterpriseName = saved.enterpriseName,
                                isActive = isActive,
                            )
                        }
                    }
                    AccountScreen(
                        accountName = session?.accountName?.takeIf(String::isNotBlank)
                            ?: accountProfile?.displayName.orEmpty(),
                        userId = session?.userId.orEmpty(),
                        server = session?.server?.takeIf(String::isNotBlank)
                            ?: accountProfile?.server.orEmpty(),
                        isEnterpriseSpace = session?.isEnterprise == true,
                        enterpriseName = session?.enterpriseName,
                        connected = state.enterprisePausedOffline == null && (accountProfile?.connected ?: (session != null)),
                        pausedOffline = state.enterprisePausedOffline != null,
                        androidVersion = appViewModel.androidVersionName,
                        serverVersion = serverUpdateState.release?.releaseVersion ?: accountProfile?.version,
                        activePartitionHash = currentPartitionHash,
                        savedSpaces = spaceOptions,
                        switchingSpace = state.switchingSpace,
                        onSwitchToSavedSpace = { partitionHash ->
                            appViewModel.switchToSavedSpace(partitionHash)
                        },
                        onConnectOtherSpace = { connectToEnterprise ->
                            appViewModel.switchSpaceToSignIn(
                                prefillServer = "",
                                prefillEnterprise = connectToEnterprise,
                            )
                            navController.navigate(LOGIN) { popUpTo(navController.graph.id) { inclusive = true } }
                        },
                        onReset = appViewModel::resetLocalData,
                        onSignOut = {
                            appViewModel.signOut()
                            navController.navigate(LOGIN) { popUpTo(navController.graph.id) { inclusive = true } }
                        },
                        onBack = { navController.popBackStack() },
                    )
                }
                spatialComposable(SIDEBAR) {
                    SidebarManagementScreen(
                        sidebar = state.sidebar,
                        hidden = state.hiddenConversations,
                        onRename = appViewModel::renameSection,
                        onDeleteSection = appViewModel::deleteSection,
                        onUnhide = { appViewModel.setConversationHidden(it, false) },
                        onDeleteConversation = appViewModel::deleteConversation,
                        onBack = { navController.popBackStack() },
                    )
                }
                spatialComposable(MESSAGE_SEARCH) {
                    MessageSearchScreen(
                        results = state.searchResults,
                        loading = state.searchLoading,
                        error = state.searchError,
                        conversations = state.conversations,
                        accountName = state.session?.accountName.orEmpty(),
                        onSearch = { query -> appViewModel.search(query, "messages") },
                        onOpen = { result ->
                            result.channelId?.let { channelId ->
                                appViewModel.openConversation(channelId, result.messageId)
                                navController.navigate("chat/$channelId")
                            }
                        },
                        onBack = { navController.popBackStack() },
                    )
                }
                spatialComposable(PROVIDERS) {
                    if (state.session?.isEnterprise == true) {
                        LaunchedEffect(Unit) { navController.popBackStack() }
                    } else {
                        ProviderSettingsScreen(
                            state = state.features.providers,
                            onRetry = appViewModel::loadFeatureData,
                            onBack = { navController.popBackStack() },
                            language = state.features.settings.language,
                            loadCatalog = appViewModel::loadServerInferenceCatalog,
                            onConnectProvider = appViewModel::connectProviderDirect,
                            onApplySelection = appViewModel::applyInferenceSelection,
                            onDisconnectProvider = appViewModel::disconnectProviderDirect,
                            onRemoveProvider = appViewModel::removeProviderDirect,
                            onTestModel = appViewModel::testInferenceModel,
                            loadPresets = appViewModel::loadProviderPresets,
                            onAdd = appViewModel::addProvider,
                            usagePeriod = state.features.personalTokenUsagePeriod,
                            usageState = state.features.personalTokenUsageDetails,
                            usageUnsupported = state.features.personalTokenUsageUnsupported,
                            onUsagePeriodChange = appViewModel::loadPersonalTokenUsageDetails,
                            onUsageRefresh = { appViewModel.loadPersonalTokenUsageDetails() },
                            onOpenUsageDetails = { navController.navigate(PERSONAL_TOKEN_USAGE_DETAILS) },
                        )
                    }
                }
                spatialComposable(PERSONAL_TOKEN_USAGE_DETAILS) {
                    if (state.session?.isEnterprise == true) {
                        LaunchedEffect(Unit) { navController.popBackStack() }
                    } else {
                        LaunchedEffect(state.session?.partitionHash) {
                            if (state.features.personalTokenUsageDetails !is FeatureLoadState.Ready) {
                                appViewModel.loadPersonalTokenUsageDetails()
                            }
                        }
                        val loadedProviders = (state.features.providers as? FeatureLoadState.Ready)?.value.orEmpty()
                        PersonalTokenUsageDetailScreen(
                            period = state.features.personalTokenUsagePeriod,
                            state = state.features.personalTokenUsageDetails,
                            providers = loadedProviders,
                            conversations = state.conversations,
                            language = state.features.settings.language,
                            onPeriodChange = appViewModel::loadPersonalTokenUsageDetails,
                            onRefresh = { appViewModel.loadPersonalTokenUsageDetails() },
                            onBack = { navController.popBackStack() },
                        )
                    }
                }
                spatialComposable(TOKEN_USAGE) {
                    LaunchedEffect(state.session?.partitionHash) {
                        appViewModel.loadEnterpriseTokenUsage()
                    }
                    EnterpriseTokenUsageScreen(
                        state = state.features.enterpriseTokenUsage,
                        enterpriseName = state.session?.enterpriseName,
                        language = state.features.settings.language,
                        onRefresh = appViewModel::loadEnterpriseTokenUsage,
                        onBack = { navController.popBackStack() },
                    )
                }
                spatialComposable(WEB_PROVIDERS) {
                    WebProviderSettingsScreen(
                        state = state.features.webProviders,
                        onRetry = appViewModel::loadFeatureData,
                        onBack = { navController.popBackStack() },
                        language = state.features.settings.language,
                        onSelect = appViewModel::selectWebProvider,
                        onSaveKey = { tool, provider, key -> appViewModel.saveWebProvider(tool, provider, key) },
                        onRemoveKey = { tool, provider -> appViewModel.saveWebProvider(tool, provider, "") },
                        onCheck = appViewModel::checkWebProvider,
                    )
                }
                spatialComposable(IMAGE_GENERATION) {
                    if (state.session?.isEnterprise == true) {
                        LaunchedEffect(Unit) { navController.popBackStack() }
                    } else {
                        val supportedBots = state.conversations.filter { it.isBot && it.imageGenerationEnabled != null }
                        ImageGenerationSettingsScreen(
                            load = appViewModel::loadImageGeneration,
                            save = appViewModel::saveImageGeneration,
                            test = appViewModel::testImageGeneration,
                            bots = supportedBots.map { bot ->
                                BotImageGenerationEntry(
                                    id = bot.id,
                                    name = bot.title,
                                    enabled = bot.imageGenerationEnabled == true,
                                )
                            },
                            onToggleBot = { conversationId, enabled ->
                                supportedBots.firstOrNull { it.id == conversationId }?.let { bot ->
                                    appViewModel.setBotImageGeneration(bot, enabled)
                                }
                            },
                            onBack = { navController.popBackStack() },
                        )
                    }
                }
                spatialComposable(REALTIME_VOICE) {
                    VoiceSettingsScreen(
                        state = state.features.voiceSettings,
                        language = state.features.settings.language,
                        isEnterpriseSpace = state.session?.isEnterprise == true,
                        onRetry = appViewModel::loadFeatureData,
                        onSave = appViewModel::saveVoiceSettings,
                        onBack = { navController.popBackStack() },
                        checkBusy = state.features.voiceCheckBusy,
                        sttCheck = state.features.voiceSttCheck,
                        ttsCheck = state.features.voiceTtsCheck,
                        previewPlaying = state.features.voicePreviewPlaying,
                        previewError = state.features.voicePreviewError,
                        onCheckVoice = appViewModel::checkVoice,
                        onStopPreview = appViewModel::stopVoicePreview,
                        onClearCheckResults = appViewModel::clearVoiceCheckResults,
                        localModelsState = state.features.voiceLocalModels,
                        localModelBusyId = state.features.voiceLocalModelBusyId,
                        localModelError = state.features.voiceLocalModelError,
                        onRefreshLocalModels = { appViewModel.loadVoiceLocalModels(showLoading = true) },
                        onLocalModelAction = appViewModel::runVoiceLocalModelAction,
                        inputModePreference = state.features.voiceInputModePreference,
                        onInputModePreferenceChange = appViewModel::setVoiceInputModePreference,
                    )
                }
                spatialComposable(SHARE) {
                    val hostActivity = LocalContext.current as? androidx.activity.ComponentActivity
                    ShareTargetScreen(
                        share = state.pendingShare,
                        rows = state.conversations,
                        sidebar = state.sidebar,
                        error = state.error,
                        onSelect = appViewModel::selectShareTarget,
                        onStay = { conversation ->
                            navController.navigate("chat/${conversation.id}") { popUpTo(SHARE) { inclusive = true } }
                        },
                        onReturn = { conversation ->
                            navController.navigate("chat/${conversation.id}") { popUpTo(SHARE) { inclusive = true } }
                            hostActivity?.moveTaskToBack(true)
                        },
                        onCancel = {
                            appViewModel.cancelShare()
                            navController.popBackStack()
                        },
                    )
                }
                spatialComposable(MARKETPLACE) {
                    MarketplaceScreen(
                        state = state.features.plugins,
                        onBack = { navController.popBackStack() },
                        onOpenExtensions = openPlugins,
                    )
                }
                composable(PLUGINS) {
                    PluginMarketplaceScreen(pluginApi) { navController.popBackStack() }
                }
            }
            }
            }
            state.enterprisePausedOffline?.let { paused ->
                EnterprisePausedOfflineGate(
                    notice = paused,
                    retrying = state.loading,
                    onRetry = appViewModel::retryEnterpriseSession,
                    onSwitchSpace = {
                        appViewModel.switchSpaceToSignIn()
                        navController.navigate(LOGIN) { popUpTo(navController.graph.id) { inclusive = true } }
                    },
                    onSignOut = {
                        appViewModel.signOut()
                        navController.navigate(LOGIN) { popUpTo(navController.graph.id) { inclusive = true } }
                    },
                )
            }
            state.enterpriseBlockedUpgrade?.let { blocked ->
                EnterpriseUpgradeBlockingGate(
                    block = blocked,
                    onCheckForUpdate = onCheckForAndroidUpdate,
                    onSwitchToPersonal = {
                        appViewModel.switchSpaceToSignIn()
                        navController.navigate(LOGIN) { popUpTo(navController.graph.id) { inclusive = true } }
                    },
                )
            }
            state.enterpriseInvitePrompt?.let { prompt ->
                EnterpriseInviteConfirmationDialog(
                    prompt = prompt,
                    onConfirm = {
                        appViewModel.confirmEnterpriseInvite()
                        navController.navigate(LOGIN) { popUpTo(navController.graph.id) { inclusive = true } }
                    },
                    onDismiss = appViewModel::dismissEnterpriseInvite,
                )
            }
            if (liveVoiceActive) {
                val callConversation = state.conversations.firstOrNull { it.id == state.liveVoiceConversationId }
                SpatialGlassBackdropProvider(liveVoiceBackdrop) {
                    LiveVoiceView(
                        snapshot = state.liveVoice,
                        bot = callConversation,
                        participants = if (callConversation?.isGroup == true) {
                            val memberIds = callConversation.memberBotIds.toSet()
                            state.conversations.filter { it.isBot && it.botId in memberIds }
                        } else {
                            emptyList()
                        },
                        defaultSpeakerId = state.liveVoiceDefaultSpeakerId,
                        onStop = appViewModel::stopLiveVoice,
                        onMuteMicrophone = appViewModel::setLiveVoiceMicrophoneMuted,
                        onMuteSpeaker = appViewModel::setLiveVoiceSpeakerMuted,
                        onSetInputMode = appViewModel::setLiveVoiceInputMode,
                        onPttStart = appViewModel::pttStartLiveVoice,
                        onPttEnd = appViewModel::pttEndLiveVoice,
                        onPttCancel = appViewModel::pttCancelLiveVoice,
                        onCancelTurn = appViewModel::cancelLiveVoiceTurn,
                        modifier = Modifier
                            .fillMaxSize()
                            .zIndex(20f),
                    )
                }
            }
        }
    }
}


internal fun formatRoutineStatus(
    state: FeatureLoadState<List<Routine>>?,
    isChinese: Boolean,
): String? = when (state) {
    is FeatureLoadState.Ready -> {
        val total = state.value.size
        val enabled = state.value.count { it.enabled }
        if (isChinese) "共 $total 个，已开启 $enabled 个" else "$total total, $enabled enabled"
    }
    is FeatureLoadState.Empty -> if (isChinese) "共 0 个，已开启 0 个" else "0 total, 0 enabled"
    is FeatureLoadState.Loading -> if (isChinese) "加载中…" else "Loading…"
    is FeatureLoadState.Failure, null -> null
}

@Composable
fun ChatContextSummary(messages: List<ChatMessage>, truncated: Boolean) {
    val colors = SpatialTheme.colors
    SpatialGlassSurface(
        tier = GlassTier.Subtle,
        shape = RoundedCornerShape(SpatialRadii.md),
        modifier = Modifier
            .fillMaxWidth()
            .testTag("thread-context"),
    ) {
        Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(
                    stringResource(R.string.chat_thread_context),
                    Modifier
                        .weight(1f)
                        .testTag("thread-context-title"),
                    fontWeight = FontWeight.SemiBold,
                    color = colors.textPrimary,
                )
                if (truncated) {
                    Text(
                        stringResource(R.string.chat_older_context),
                        modifier = Modifier.testTag("thread-context-truncated"),
                        style = MaterialTheme.typography.labelSmall,
                        color = colors.textTertiary,
                    )
                }
            }
            messages.forEach { message ->
                Column(Modifier.fillMaxWidth().padding(vertical = 2.dp)) {
                    Text(message.author, style = MaterialTheme.typography.labelSmall, color = colors.accent)
                    Text(
                        message.displayBody ?: "Rich content",
                        maxLines = 3,
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.textSecondary,
                    )
                }
            }
        }
    }
}

@Composable
private fun EnterprisePausedOfflineGate(
    notice: EnterprisePausedNotice,
    retrying: Boolean,
    onRetry: () -> Unit,
    onSwitchSpace: () -> Unit,
    onSignOut: () -> Unit,
) {
    val colors = SpatialTheme.colors
    Box(
        modifier = Modifier
            .fillMaxSize()
            .zIndex(30f)
            .background(MaterialTheme.colorScheme.background.copy(alpha = 0.96f))
            .padding(SpatialSpacing.lg),
        contentAlignment = Alignment.Center,
    ) {
        SpatialGlassSurface(
            tier = GlassTier.Overlay,
            shape = RoundedCornerShape(SpatialRadii.xl),
            modifier = Modifier
                .fillMaxWidth()
                .testTag("enterprise-paused-offline-gate"),
        ) {
            Column(
                modifier = Modifier.padding(SpatialSpacing.lg),
                verticalArrangement = Arrangement.spacedBy(SpatialSpacing.md),
            ) {
                Text(
                    text = localizedText("Enterprise workspace paused", "企业空间已暂停（离线保护）"),
                    style = MaterialTheme.typography.headlineSmall,
                    fontWeight = FontWeight.SemiBold,
                    color = colors.textPrimary,
                )
                notice.enterpriseName?.takeIf(String::isNotBlank)?.let { org ->
                    Text(
                        text = "$org · ${notice.server.removePrefix("https://").removePrefix("http://")}",
                        style = MaterialTheme.typography.labelMedium,
                        color = colors.accent,
                    )
                }
                Text(
                    text = notice.message,
                    style = MaterialTheme.typography.bodyMedium,
                    color = colors.textSecondary,
                )
                Text(
                    text = localizedText(
                        "Enterprise operations are paused until Hub policy verification succeeds. The app will never fall back to a personal server automatically.",
                        "在重新验证企业 Hub 策略前，所有企业写操作均已暂停，应用绝不会自动回退至个人服务器。",
                    ),
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.textTertiary,
                )
                SpatialPrimaryButton(
                    label = localizedText("Retry connection", "重试连接"),
                    onClick = onRetry,
                    enabled = !retrying,
                    loading = retrying,
                )
                SpatialSecondaryButton(
                    label = localizedText("Switch space / personal server", "切换空间 / 个人服务器"),
                    onClick = onSwitchSpace,
                    enabled = !retrying,
                )
                TextButton(
                    onClick = onSignOut,
                    modifier = Modifier.fillMaxWidth(),
                    enabled = !retrying,
                ) {
                    Text(
                        localizedText("Sign out of this enterprise", "退出当前企业登录"),
                        color = colors.danger,
                    )
                }
            }
        }
    }
}

/**
 * Non-dismissible full-screen blocking gate shown whenever mandatory enterprise capabilities
 * or minimum client version requirements are not satisfied.
 */
@Composable
private fun EnterpriseUpgradeBlockingGate(
    block: EnterpriseUpgradeBlock,
    onCheckForUpdate: () -> Unit,
    onSwitchToPersonal: () -> Unit,
) {
    val colors = SpatialTheme.colors
    Box(
        modifier = Modifier
            .fillMaxSize()
            .zIndex(40f)
            .background(MaterialTheme.colorScheme.background)
            .padding(SpatialSpacing.lg),
        contentAlignment = Alignment.Center,
    ) {
        SpatialGlassSurface(
            tier = GlassTier.Overlay,
            shape = RoundedCornerShape(SpatialRadii.xl),
            modifier = Modifier
                .fillMaxWidth()
                .testTag("enterprise-upgrade-blocking-gate"),
        ) {
            Column(
                modifier = Modifier.padding(SpatialSpacing.lg),
                verticalArrangement = Arrangement.spacedBy(SpatialSpacing.md),
            ) {
                Text(
                    text = localizedText("Upgrade required for enterprise workspace", "需升级应用后方可进入企业空间"),
                    style = MaterialTheme.typography.headlineSmall,
                    fontWeight = FontWeight.SemiBold,
                    color = colors.danger,
                )
                block.enterpriseName?.takeIf(String::isNotBlank)?.let { org ->
                    Text(
                        text = "$org · ${block.server.removePrefix("https://").removePrefix("http://")}",
                        style = MaterialTheme.typography.labelMedium,
                        color = colors.textSecondary,
                    )
                }
                Text(
                    text = block.message,
                    style = MaterialTheme.typography.bodyMedium,
                    color = colors.textPrimary,
                )
                if (block.compatibility.missingClientCapabilities.isNotEmpty()) {
                    Text(
                        text = localizedText(
                            "Missing capabilities: ${block.compatibility.missingClientCapabilities.joinToString(", ")}",
                            "缺失强制能力：${block.compatibility.missingClientCapabilities.joinToString("、")}",
                        ),
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.textSecondary,
                    )
                }
                block.compatibility.recommendedClientVersion?.let { recommended ->
                    Text(
                        text = localizedText(
                            "Recommended client version: v$recommended",
                            "推荐客户端版本：v$recommended",
                        ),
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.accent,
                    )
                }
                SpatialPrimaryButton(
                    label = localizedText("Check for app update", "检查并升级应用"),
                    onClick = onCheckForUpdate,
                )
                SpatialSecondaryButton(
                    label = localizedText("Return to sign-in (Personal server unaffected)", "返回登录页（个人服务器不受影响）"),
                    onClick = onSwitchToPersonal,
                )
            }
        }
    }
}

@Composable
private fun EnterpriseInviteConfirmationDialog(
    prompt: EnterpriseInvitePromptState,
    onConfirm: () -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = SpatialTheme.colors
    when (prompt) {
        is EnterpriseInvitePromptState.Probing -> {
            AlertDialog(
                onDismissRequest = onDismiss,
                containerColor = colors.glassOverlay,
                title = { Text(localizedText("Verifying enterprise invite", "正在验证企业邀请")) },
                text = {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp)
                        Text(prompt.target.hubUrl, style = MaterialTheme.typography.bodyMedium)
                    }
                },
                confirmButton = {},
                dismissButton = {
                    TextButton(onClick = onDismiss) {
                        Text(localizedText("Cancel", "取消"))
                    }
                },
            )
        }
        is EnterpriseInvitePromptState.Confirm -> {
            AlertDialog(
                onDismissRequest = onDismiss,
                containerColor = colors.glassOverlay,
                title = { Text(localizedText("Join enterprise workspace?", "确认加入企业空间？")) },
                text = {
                    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        Text(
                            localizedText(
                                "Verified enterprise: ${prompt.verifiedEnterpriseName}",
                                "已验证目标企业：${prompt.verifiedEnterpriseName}",
                            ),
                            fontWeight = FontWeight.SemiBold,
                            color = colors.textPrimary,
                        )
                        Text(
                            localizedText(
                                "Hub address: ${prompt.verifiedHubUrl}",
                                "企业 Hub 地址：${prompt.verifiedHubUrl}",
                            ),
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.textSecondary,
                        )
                        Text(
                            localizedText(
                                "You will sign in independently to this enterprise workspace. No credentials from any other space will be sent.",
                                "确认后将进入该企业独立认证流程，绝不会携带其他空间的登录凭据。",
                            ),
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.textTertiary,
                        )
                    }
                },
                confirmButton = {
                    TextButton(onClick = onConfirm) {
                        Text(localizedText("Continue to sign in", "确认并前往登录"), color = colors.accent)
                    }
                },
                dismissButton = {
                    TextButton(onClick = onDismiss) {
                        Text(localizedText("Cancel", "取消"))
                    }
                },
            )
        }
        is EnterpriseInvitePromptState.Error -> {
            AlertDialog(
                onDismissRequest = onDismiss,
                containerColor = colors.glassOverlay,
                title = { Text(localizedText("Enterprise invite rejected", "企业邀请链接不可用")) },
                text = { Text(prompt.message) },
                confirmButton = {
                    TextButton(onClick = onDismiss) {
                        Text(localizedText("OK", "知道了"))
                    }
                },
            )
        }
    }
}
