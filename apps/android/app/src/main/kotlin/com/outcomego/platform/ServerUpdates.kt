package com.outcomego.platform

import android.content.Context
import java.net.URI
import java.security.MessageDigest
import java.util.Locale
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json

internal const val OUTCOMEGO_API_PROTOCOL_VERSION = 2

/**
 * SemVer ordering shared with packages/contracts/src/version-compatibility.ts and iOS ServerUpdates.swift.
 * Build metadata does not affect ordering; malformed versions never become update targets.
 */
data class OutcomeGoVersion(
    val major: Long,
    val minor: Long,
    val patch: Long,
    val prerelease: List<String>,
    val normalized: String,
) : Comparable<OutcomeGoVersion> {
    override fun compareTo(other: OutcomeGoVersion): Int {
        if (major != other.major) return major.compareTo(other.major)
        if (minor != other.minor) return minor.compareTo(other.minor)
        if (patch != other.patch) return patch.compareTo(other.patch)
        if (prerelease.isEmpty() || other.prerelease.isEmpty()) {
            return when {
                prerelease.isEmpty() && other.prerelease.isEmpty() -> 0
                prerelease.isEmpty() -> 1
                else -> -1
            }
        }
        val length = maxOf(prerelease.size, other.prerelease.size)
        for (index in 0 until length) {
            val left = prerelease.getOrNull(index)
            val right = other.prerelease.getOrNull(index)
            if (left == null) return -1
            if (right == null) return 1
            if (left == right) continue
            val leftNumeric = left.all(Char::isDigit)
            val rightNumeric = right.all(Char::isDigit)
            if (leftNumeric && rightNumeric) {
                return if (left.length != right.length) left.length.compareTo(right.length) else left.compareTo(right)
            }
            if (leftNumeric != rightNumeric) return if (leftNumeric) -1 else 1
            return left.compareTo(right)
        }
        return 0
    }

    override fun toString(): String = normalized

    companion object {
        private const val MAX_SAFE_INTEGER = 9_007_199_254_740_991L
        private val VERSION_PATTERN = Regex(
            "^v?(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)" +
                "(?:-((?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)" +
                "(?:\\.(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*))*))?" +
                "(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?$",
        )

        fun parse(raw: String?): OutcomeGoVersion? {
            val value = raw?.trim()?.takeIf(String::isNotEmpty) ?: return null
            val match = VERSION_PATTERN.matchEntire(value) ?: return null
            val major = match.groupValues[1].toLongOrNull() ?: return null
            val minor = match.groupValues[2].toLongOrNull() ?: return null
            val patch = match.groupValues[3].toLongOrNull() ?: return null
            if (major > MAX_SAFE_INTEGER || minor > MAX_SAFE_INTEGER || patch > MAX_SAFE_INTEGER) return null
            val preRaw = match.groupValues[4]
            val prerelease = if (preRaw.isEmpty()) emptyList() else preRaw.split('.')
            val normalized = buildString {
                append(major).append('.').append(minor).append('.').append(patch)
                if (prerelease.isNotEmpty()) append('-').append(prerelease.joinToString("."))
            }
            return OutcomeGoVersion(major, minor, patch, prerelease, normalized)
        }
    }
}

@Serializable
data class ServerRelease(
    val releaseVersion: String,
    val apiProtocolVersion: Int? = null,
    val minimumClientVersion: String? = null,
    val maximumClientVersionExclusive: String? = null,
    val recommendedClientVersion: String? = null,
    val updateChannel: String? = null,
)

@Serializable
data class ServerUpdateStatus(
    val updaterAvailable: Boolean = false,
    val status: String = "unavailable",
    val targetVersion: String? = null,
    val jobId: String? = null,
    val phase: String? = null,
    val message: String? = null,
    val safeToCloseDesktop: Boolean = false,
) {
    val updating: Boolean get() = status == "updating"
}

@Serializable
data class BusyBot(
    val botId: String,
    val name: String,
    val runIds: List<String> = emptyList(),
)

enum class ServerUpdateCompatibility {
    Unknown,
    Compatible,
    Recommended,
    ServerRequired,
    ClientRequired,
}

data class ServerUpdatePolicy(
    val compatibility: ServerUpdateCompatibility,
    val targetVersion: String?,
) {
    companion object {
        fun evaluate(clientVersion: String, release: ServerRelease?): ServerUpdatePolicy {
            val client = OutcomeGoVersion.parse(clientVersion)
            val server = OutcomeGoVersion.parse(release?.releaseVersion)
            val protocolVersion = release?.apiProtocolVersion
            if (client == null || release == null || server == null || protocolVersion == null) {
                return ServerUpdatePolicy(ServerUpdateCompatibility.Unknown, null)
            }
            val minimum = OutcomeGoVersion.parse(
                release.minimumClientVersion ?: "${server.major}.${server.minor}.0-0",
            )
            val maximum = OutcomeGoVersion.parse(
                release.maximumClientVersionExclusive ?: "${server.major}.${server.minor + 1}.0-0",
            )
            val minimumServer = OutcomeGoVersion.parse("${client.major}.${client.minor}.0-0")
            if (minimum == null || maximum == null || minimumServer == null) {
                return ServerUpdatePolicy(ServerUpdateCompatibility.Unknown, null)
            }
            val compatibility = when {
                protocolVersion > OUTCOMEGO_API_PROTOCOL_VERSION || client < minimum ->
                    ServerUpdateCompatibility.ClientRequired
                protocolVersion < OUTCOMEGO_API_PROTOCOL_VERSION || client >= maximum || server < minimumServer ->
                    ServerUpdateCompatibility.ServerRequired
                client == server -> ServerUpdateCompatibility.Compatible
                else -> ServerUpdateCompatibility.Recommended
            }
            // Pin to the installed Android release; an older compatible server updates up to this version.
            val targetVersion = if (compatibility != ServerUpdateCompatibility.ClientRequired && client > server) {
                client.normalized
            } else {
                null
            }
            return ServerUpdatePolicy(compatibility, targetVersion)
        }

        fun manualCommand(targetVersion: String?): String {
            val normalized = OutcomeGoVersion.parse(targetVersion)?.normalized ?: return "outcomego update"
            val suffix = if ('-' in normalized) " --allow-prerelease" else ""
            return "outcomego update --version $normalized$suffix"
        }
    }
}

/** Host milestones matching packages/contracts/src/server-updates.ts. */
data class ServerUpdateProgress(
    val step: Int?,
    val titleEn: String,
    val titleZh: String,
    val rollingBack: Boolean = false,
) {
    fun title(useChinese: Boolean): String = if (useChinese) titleZh else titleEn

    companion object {
        private val cliDownloadMessage = Regex("^Downloading and verifying OutcomeGo (\\S+) command-line tools$")

        val stepsEn: List<String> = listOf("Prepare", "Download", "Back up", "Restart", "Verify")
        val stepsZh: List<String> = listOf("准备", "下载", "备份", "重启", "验证")

        fun steps(useChinese: Boolean): List<String> = if (useChinese) stepsZh else stepsEn

        fun from(phase: String?, message: String? = null): ServerUpdateProgress {
            if (phase == "updating-cli" && message != null && cliDownloadMessage.matches(message)) {
                return ServerUpdateProgress(0, "Preparing command-line tools", "正在准备命令行工具")
            }
            return when (phase) {
                "queued", "checking" -> ServerUpdateProgress(0, "Preparing update", "正在准备更新")
                "downloading" -> ServerUpdateProgress(1, "Verifying the release", "正在验证发布版本")
                "pulling" -> ServerUpdateProgress(1, "Downloading update", "正在下载更新")
                "backing-up" -> ServerUpdateProgress(2, "Protecting your data", "正在备份数据")
                "restarting" -> ServerUpdateProgress(3, "Restarting services", "正在重启服务")
                "verifying" -> ServerUpdateProgress(4, "Checking server health", "正在检查服务健康状态")
                "updating-cli" -> ServerUpdateProgress(4, "Finishing up", "即将完成")
                "complete" -> ServerUpdateProgress(5, "Update complete", "更新完成")
                "rolling-back" -> ServerUpdateProgress(
                    step = null,
                    titleEn = "Restoring the previous version",
                    titleZh = "正在恢复上一个版本",
                    rollingBack = true,
                )
                else -> ServerUpdateProgress(null, "Update in progress", "正在更新服务端")
            }
        }
    }
}

fun serverHostLabel(server: String?): String {
    val trimmed = server?.trim().orEmpty()
    if (trimmed.isEmpty()) return ""
    return runCatching {
        val uri = URI(trimmed)
        val host = uri.host?.takeIf(String::isNotBlank) ?: return@runCatching trimmed
        if (uri.port > 0) "$host:${uri.port}" else host
    }.getOrDefault(trimmed)
}

@Serializable
data class ServerUpdateSnapshot(
    val release: ServerRelease? = null,
    val update: ServerUpdateStatus,
    val observedAtMillis: Long,
    val startedAtMillis: Long? = null,
)

interface ServerUpdateSnapshotStore {
    fun load(server: String, nowMillis: Long = System.currentTimeMillis()): ServerUpdateSnapshot?
    fun save(server: String, snapshot: ServerUpdateSnapshot?)
    fun clear(server: String) = save(server, null)
}

object NoOpServerUpdateSnapshotStore : ServerUpdateSnapshotStore {
    override fun load(server: String, nowMillis: Long): ServerUpdateSnapshot? = null
    override fun save(server: String, snapshot: ServerUpdateSnapshot?) = Unit
}

class AndroidServerUpdateCache internal constructor(
    private val preferences: android.content.SharedPreferences,
) : ServerUpdateSnapshotStore {
    constructor(context: Context) : this(
        context.applicationContext.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE),
    )

    override fun load(server: String, nowMillis: Long): ServerUpdateSnapshot? {
        val raw = preferences.getString(key(server), null) ?: return null
        val snapshot = runCatching { json.decodeFromString<ServerUpdateSnapshot>(raw) }.getOrNull() ?: return null
        if (!snapshot.update.updating) return null
        if (OutcomeGoVersion.parse(snapshot.update.targetVersion) == null) return null
        if (snapshot.observedAtMillis > nowMillis) return null
        if (nowMillis - snapshot.observedAtMillis > MAX_AGE_MILLIS) return null
        if (snapshot.startedAtMillis != null && snapshot.startedAtMillis > nowMillis) return null
        return snapshot
    }

    override fun save(server: String, snapshot: ServerUpdateSnapshot?) {
        val storageKey = key(server)
        if (snapshot == null || !snapshot.update.updating) {
            preferences.edit().remove(storageKey).apply()
            return
        }
        val encoded = runCatching { json.encodeToString(snapshot) }.getOrNull() ?: return
        preferences.edit().putString(storageKey, encoded).apply()
    }

    override fun clear(server: String) {
        preferences.edit().remove(key(server)).apply()
    }

    private fun key(scope: String): String {
        val normalized = scope.trim()
        val digest = if (PARTITION_HASH_REGEX.matches(normalized)) {
            normalized
        } else {
            MessageDigest.getInstance("SHA-256")
                .digest(normalized.toByteArray(Charsets.UTF_8))
                .joinToString("") { "%02x".format(Locale.US, it) }
        }
        return "server-update:$digest"
    }

    companion object {
        private const val PREFERENCES = "outcomego-server-update"
        private const val MAX_AGE_MILLIS = 24L * 60L * 60L * 1000L
        private val PARTITION_HASH_REGEX = Regex("^[0-9a-f]{64}$")
        private val json = Json { ignoreUnknownKeys = true }
    }
}

data class ServerUpdateUiState(
    val server: String = "",
    val clientVersion: String = "0.0.0",
    val release: ServerRelease? = null,
    val update: ServerUpdateStatus? = null,
    val busyBots: List<BusyBot> = emptyList(),
    val busyCheckFailed: Boolean = true,
    val loading: Boolean = false,
    val checking: Boolean = false,
    val starting: Boolean = false,
    val stoppingBotId: String? = null,
    val reconnecting: Boolean = false,
    val failure: String? = null,
    val actionFailure: String? = null,
    val startedAtMillis: Long? = null,
    val observedAtMillis: Long? = null,
    val channelSaving: Boolean = false,
) {
    val policy: ServerUpdatePolicy
        get() = ServerUpdatePolicy.evaluate(clientVersion, release)

    val updating: Boolean
        get() = starting || update?.updating == true

    val updateChannel: String?
        get() = release?.updateChannel?.takeIf { it == "stable" || it == "beta" }

    val targetVersion: String?
        get() = update?.targetVersion?.takeIf { updating } ?: policy.targetVersion

    val canUpdate: Boolean
        get() = !checking &&
            !updating &&
            !busyCheckFailed &&
            busyBots.isEmpty() &&
            policy.targetVersion != null &&
            update?.updaterAvailable == true

    val hasUpdate: Boolean
        get() = server.isNotBlank() && (
            updating ||
                policy.targetVersion != null ||
                policy.compatibility == ServerUpdateCompatibility.ServerRequired
            )

    val healthy: Boolean
        get() = !loading &&
            !updating &&
            policy.compatibility == ServerUpdateCompatibility.Compatible &&
            update?.status != "error" &&
            failure == null

    val host: String
        get() = serverHostLabel(server)

    val errorMessage: String?
        get() = if (updating) {
            null
        } else {
            actionFailure ?: failure ?: update?.message?.takeIf { update.status == "error" && it.isNotBlank() }
        }
}

/** Aggregated update indicator used by the main screen settings orb tip and settings Updates entry. */
data class UpdateIndicatorState(
    val hasAppUpdate: Boolean = false,
    val hasServerUpdate: Boolean = false,
    val clientUpdateRequired: Boolean = false,
    val serverUpdateRequired: Boolean = false,
    val appTargetVersion: String? = null,
    val serverTargetVersion: String? = null,
    val isAppReadyToInstall: Boolean = false,
    val isAppInProgress: Boolean = false,
    val isServerUpdating: Boolean = false,
) {
    val hasAnyUpdate: Boolean get() = hasAppUpdate || hasServerUpdate
    val isUpdating: Boolean get() = isAppInProgress || isServerUpdating

    val tipKey: String
        get() = listOf(
            hasAppUpdate,
            hasServerUpdate,
            clientUpdateRequired,
            serverUpdateRequired,
            appTargetVersion.orEmpty(),
            serverTargetVersion.orEmpty(),
            isAppReadyToInstall,
            isAppInProgress,
            isServerUpdating,
        ).joinToString("|")

    fun tipLabel(useChinese: Boolean): String = when {
        hasAppUpdate && hasServerUpdate -> if (useChinese) "应用与服务端有更新" else "Updates available"
        isAppReadyToInstall -> if (useChinese) "应用更新待安装" else "Install update"
        isAppInProgress -> if (useChinese) "正在更新应用" else "Updating app"
        hasAppUpdate -> if (useChinese) "应用有新版本" else "App update"
        isServerUpdating -> if (useChinese) "服务端更新中" else "Updating server"
        serverUpdateRequired -> if (useChinese) "需更新服务端" else "Server update required"
        hasServerUpdate -> if (useChinese) "服务端可更新" else "Server update"
        else -> ""
    }

    fun badgeLabel(useChinese: Boolean): String = when {
        isUpdating -> if (useChinese) "更新中" else "Updating"
        else -> if (useChinese) "有更新" else "Update"
    }

    fun settingsSummary(
        currentAppVersion: String,
        currentServerVersion: String?,
        useChinese: Boolean,
    ): String = when {
        hasAppUpdate && hasServerUpdate -> {
            val appText = appTargetVersion?.let { "v$it" } ?: if (useChinese) "新版本" else "new version"
            val serverText = serverTargetVersion?.let { "v$it" } ?: if (useChinese) "可更新" else "update"
            if (useChinese) "Android $appText · 服务端 $serverText" else "Android $appText · Server $serverText"
        }
        isAppReadyToInstall -> {
            val ver = appTargetVersion?.let { " v$it" }.orEmpty()
            if (useChinese) "Android$ver 已下载，待安装" else "Android$ver ready to install"
        }
        isAppInProgress -> if (useChinese) "正在更新 Android 应用…" else "Updating Android app…"
        hasAppUpdate -> {
            val ver = appTargetVersion?.let { " v$it" }.orEmpty()
            if (useChinese) "发现新版本 Android$ver" else "Android$ver available"
        }
        isServerUpdating -> {
            val ver = serverTargetVersion?.let { " v$it" }.orEmpty()
            if (useChinese) "正在更新服务端$ver…" else "Updating server$ver…"
        }
        hasServerUpdate -> {
            val ver = serverTargetVersion?.let { " v$it" }.orEmpty()
            if (useChinese) "服务端可更新至$ver" else "Server update$ver available"
        }
        else -> {
            val app = currentAppVersion.takeIf(String::isNotBlank)?.let { "v$it" }
            val srv = currentServerVersion?.takeIf(String::isNotBlank)?.let { "v$it" }
            when {
                app != null && srv != null -> if (useChinese) "应用 $app · 服务端 $srv" else "App $app · Server $srv"
                app != null -> if (useChinese) "当前版本 $app" else "Current version $app"
                else -> if (useChinese) "检查应用与服务端版本" else "Check app and server versions"
            }
        }
    }
}

fun computeUpdateIndicator(
    androidState: AndroidUpdateState,
    serverState: ServerUpdateUiState,
): UpdateIndicatorState {
    val appTargetVersion = when (androidState) {
        is AndroidUpdateState.Available -> androidState.manifest.version
        is AndroidUpdateState.Downloading -> androidState.manifest.version
        is AndroidUpdateState.Ready -> androidState.manifest.version
        is AndroidUpdateState.NeedsInstallPermission -> androidState.manifest.version
        is AndroidUpdateState.Installing -> androidState.manifest.version
        else -> null
    }
    val clientRequired = serverState.policy.compatibility == ServerUpdateCompatibility.ClientRequired
    val serverRequired = serverState.policy.compatibility == ServerUpdateCompatibility.ServerRequired
    val hasAppUpdate = appTargetVersion != null || clientRequired
    val hasServerUpdate = serverState.hasUpdate
    return UpdateIndicatorState(
        hasAppUpdate = hasAppUpdate,
        hasServerUpdate = hasServerUpdate,
        clientUpdateRequired = clientRequired,
        serverUpdateRequired = serverRequired,
        appTargetVersion = appTargetVersion,
        serverTargetVersion = serverState.targetVersion,
        isAppReadyToInstall = androidState is AndroidUpdateState.Ready ||
            androidState is AndroidUpdateState.NeedsInstallPermission,
        isAppInProgress = androidState is AndroidUpdateState.Downloading ||
            androidState is AndroidUpdateState.Installing,
        isServerUpdating = serverState.updating,
    )
}
