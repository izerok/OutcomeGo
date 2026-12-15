package com.outcomego.android

import android.content.Intent
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.viewModels
import androidx.core.splashscreen.SplashScreen.Companion.installSplashScreen
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.repeatOnLifecycle
import com.outcomego.android.ui.LaunchSplash
import com.outcomego.android.ui.OutcomeGoApp
import com.outcomego.android.ui.OutcomeGoTheme
import com.outcomego.android.data.AndroidSecureSessionStore
import com.outcomego.android.data.canonicalServerUrl
import com.outcomego.platform.AndroidPlatformRuntime
import java.security.MessageDigest
import kotlinx.coroutines.launch
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.withContext
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.compose.runtime.getValue

class MainActivity : ComponentActivity() {
    private val viewModel: AppViewModel by viewModels()
    private lateinit var platform: AndroidPlatformRuntime
    private var lastReadMarker: String? = null
    private var localNotificationCursors: Map<String, Long>? = null
    private var localNotificationSessionKey: String? = null
    private val sessionStore by lazy { AndroidSecureSessionStore(this) }

    override fun onCreate(savedInstanceState: Bundle?) {
        // The system splash only shows the glyph; LaunchSplash draws the same glyph at the same spot,
        // so drop the system exit animation and let the Compose layer take over.
        installSplashScreen().setOnExitAnimationListener { it.remove() }
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        platform = AndroidPlatformRuntime(
            this,
            MainActivity::class.java,
            viewModel::acceptDeepLink,
            viewModel::acceptShare,
            viewModel::acceptVoiceShortcut,
        )
        lifecycle.addObserver(platform)
        platform.handle(intent)
        lifecycleScope.launch {
            repeatOnLifecycle(androidx.lifecycle.Lifecycle.State.STARTED) {
                viewModel.onForeground()
                launch {
                    viewModel.state.collect { state ->
                        platform.setActiveChannel(state.activeConversationId)
                        state.activeConversationId?.let { channelId ->
                            state.messages.lastOrNull()?.sequence?.takeIf(String::isNotBlank)?.let { sequence ->
                                val marker = "${state.session?.server}|$channelId|$sequence"
                                if (marker != lastReadMarker) {
                                    lastReadMarker = marker
                                    platform.markRead(channelId, sequence, null)
                                }
                            }
                        }
                    }
                }
                // Reading the Keystore-backed store is slow, so only rebind when the session
                // itself changes and keep the read off the main thread. Running it on every
                // state emission blocked frames during scrolling and navigation.
                viewModel.state.map { it.session }.distinctUntilChanged().collect { session ->
                    val saved = session?.let { withContext(Dispatchers.IO) { sessionStore.readActive() } }
                    if (session == null || saved == null) {
                        platform.clearSession()
                    } else {
                        platform.bindSession(saved.server, saved.token, notificationScope(saved.server, saved.userId))
                    }
                }
            }
        }
        lifecycleScope.launch {
            viewModel.state.collect { state ->
                if (state.session == null) {
                    platform.setBackgroundSyncWanted(false)
                    localNotificationCursors = null
                    localNotificationSessionKey = null
                    return@collect
                }
                val sessionKey = "${state.session.server}|${state.session.userId}"
                if (localNotificationSessionKey != sessionKey) {
                    localNotificationSessionKey = sessionKey
                    localNotificationCursors = null
                }
                val previous = localNotificationCursors
                localNotificationCursors = state.conversations.mapNotNull { conversation ->
                    conversation.notificationState?.let { conversation.id to it.cursor }
                }.toMap()
                val notificationsEnabled = state.features.settings.notifications.messages ||
                    state.features.settings.notifications.mentions ||
                    state.features.settings.notifications.routineRuns
                platform.setBackgroundSyncWanted(notificationsEnabled)
                if (previous != null && notificationsEnabled) {
                    state.conversations.forEach { conversation ->
                        val alert = conversation.notificationState?.latestAlert ?: return@forEach
                        if (conversation.id != state.activeConversationId &&
                            alert.sequence > (previous[conversation.id] ?: 0L)
                        ) {
                            platform.showLocalNotification(conversation.id, alert.title, alert.body)
                        }
                    }
                }
            }
        }
        setContent {
            val state by viewModel.state.collectAsStateWithLifecycle()
            val updateState by viewModel.androidUpdateState.collectAsStateWithLifecycle()
            val updateChannel by viewModel.androidUpdateChannel.collectAsStateWithLifecycle()
            OutcomeGoTheme(state.features.settings.appearance, state.features.settings.accent) {
                LaunchSplash(restoring = state.restoringSession) {
                    OutcomeGoApp(
                        appViewModel = viewModel,
                        androidUpdateState = updateState,
                        onCheckForAndroidUpdate = viewModel::checkForAndroidUpdate,
                        onDownloadAndroidUpdate = viewModel::downloadAndroidUpdate,
                        onInstallAndroidUpdate = viewModel::installAndroidUpdate,
                        androidUpdateChannel = updateChannel,
                        onSetAndroidUpdateChannel = viewModel::setAndroidUpdateChannel,
                    )
                }
            }
        }
    }

    override fun onStart() {
        super.onStart()
        viewModel.checkForAndroidUpdateIfDue()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        platform.handle(intent)
    }

    override fun onDestroy() {
        platform.close()
        super.onDestroy()
    }

    private fun notificationScope(server: String, userId: String): String =
        MessageDigest.getInstance("SHA-256")
            .digest((canonicalServerUrl(server) + "\n" + userId).toByteArray())
            .joinToString("") { "%02x".format(it) }
}
