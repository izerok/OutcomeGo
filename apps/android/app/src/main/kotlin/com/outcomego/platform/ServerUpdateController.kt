package com.outcomego.platform

import com.outcomego.features.FeatureGateway
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update

/**
 * Coordinates connected-server version checks, busy-bot inspection, update execution,
 * and active progress persistence across restarts.
 */
class ServerUpdateController(
    private val clientVersionProvider: () -> String,
    private val cache: ServerUpdateSnapshotStore,
    private val clock: () -> Long = System::currentTimeMillis,
) {
    private val _state = MutableStateFlow(ServerUpdateUiState(clientVersion = clientVersionProvider()))
    val state: StateFlow<ServerUpdateUiState> = _state.asStateFlow()

    private var boundServer: String? = null
    private var boundCacheKey: String? = null

    fun reset() {
        boundServer = null
        boundCacheKey = null
        _state.value = ServerUpdateUiState(clientVersion = clientVersionProvider())
    }

    fun bindServer(server: String?, partitionKey: String? = null) {
        val normalized = server?.trim().orEmpty()
        if (normalized.isEmpty()) {
            reset()
            return
        }
        val cacheKey = partitionKey?.trim()?.takeIf(String::isNotEmpty) ?: normalized
        if (boundServer == normalized && boundCacheKey == cacheKey) return
        boundServer = normalized
        boundCacheKey = cacheKey
        val clientVersion = clientVersionProvider()
        val cached = cache.load(cacheKey, clock())
        _state.value = if (cached != null) {
            ServerUpdateUiState(
                server = normalized,
                clientVersion = clientVersion,
                release = cached.release,
                update = cached.update,
                loading = false,
                reconnecting = true,
                startedAtMillis = cached.startedAtMillis,
                observedAtMillis = cached.observedAtMillis,
            )
        } else {
            ServerUpdateUiState(
                server = normalized,
                clientVersion = clientVersion,
                loading = true,
            )
        }
    }

    suspend fun refresh(gateway: FeatureGateway, server: String, partitionKey: String? = null) {
        val normalized = server.trim()
        if (normalized.isEmpty()) {
            reset()
            return
        }
        val cacheKey = partitionKey?.trim()?.takeIf(String::isNotEmpty) ?: normalized
        bindServer(normalized, cacheKey)
        val snapshot = _state.value
        if (snapshot.checking || snapshot.starting) return
        _state.update { it.copy(checking = true, clientVersion = clientVersionProvider()) }
        var releaseRead = false
        try {
            gateway.loadServerRelease().fold(
                onSuccess = { release ->
                    if (boundServer != normalized || boundCacheKey != cacheKey) return
                    releaseRead = true
                    _state.update { it.copy(release = release, failure = null) }
                },
                onFailure = { error ->
                    if (error is CancellationException) throw error
                    if (boundServer != normalized || boundCacheKey != cacheKey) return
                    _state.update { current ->
                        val active = current.update?.updating == true
                        current.copy(
                            release = if (active) current.release else null,
                            reconnecting = active,
                            failure = if (active) null else error.message ?: "Could not check the server version.",
                        )
                    }
                },
            )

            gateway.loadServerUpdateStatus().fold(
                onSuccess = { next ->
                    if (boundServer != normalized || boundCacheKey != cacheKey) return
                    _state.update { current ->
                        // Keep active progress until /system/version confirms the restarted server.
                        if (next.status == "updated" && !releaseRead && current.update?.updating == true) {
                            current.copy(reconnecting = true)
                        } else {
                            val previous = current.update
                            val sameJob = next.targetVersion == previous?.targetVersion &&
                                (next.jobId == previous?.jobId || previous?.phase in setOf("checking", "queued"))
                            current.copy(
                                update = next,
                                startedAtMillis = if (sameJob) current.startedAtMillis else null,
                                observedAtMillis = clock(),
                                reconnecting = if (releaseRead) false else current.reconnecting,
                            )
                        }
                    }
                },
                onFailure = { error ->
                    if (error is CancellationException) throw error
                    if (boundServer != normalized || boundCacheKey != cacheKey) return
                    _state.update { current ->
                        if (current.update?.updating == true) {
                            current.copy(reconnecting = true)
                        } else {
                            current.copy(update = null)
                        }
                    }
                },
            )

            val afterStatus = _state.value
            if (afterStatus.policy.targetVersion != null && !afterStatus.updating) {
                refreshBusyBotsInternal(gateway, normalized, cacheKey)
            } else {
                _state.update { it.copy(busyBots = emptyList(), busyCheckFailed = false) }
            }
        } finally {
            if (boundServer == normalized && boundCacheKey == cacheKey) {
                _state.update { it.copy(checking = false, loading = false) }
                persist(cacheKey)
            }
        }
    }

    suspend fun startUpdate(gateway: FeatureGateway, server: String, partitionKey: String? = null) {
        val normalized = server.trim()
        if (normalized.isEmpty()) return
        val cacheKey = partitionKey?.trim()?.takeIf(String::isNotEmpty) ?: normalized
        bindServer(normalized, cacheKey)
        val initial = _state.value
        if (initial.starting || initial.update?.updating == true) return
        _state.update { it.copy(starting = true, actionFailure = null) }
        try {
            // Wait briefly if an in-flight refresh is settling so we act on fresh version and updater state.
            while (_state.value.checking) {
                delay(40)
            }
            if (boundServer != normalized || boundCacheKey != cacheKey) return
            val current = _state.value
            val target = current.policy.targetVersion
            if (target == null || current.update?.updaterAvailable != true) return
            // Re-check busy bots right before starting; the host also enforces this.
            val busy = refreshBusyBotsInternal(gateway, normalized, cacheKey)
            if (busy == null || busy.isNotEmpty() || boundServer != normalized || boundCacheKey != cacheKey) return
            val startedAt = clock()
            gateway.startServerUpdate(target).fold(
                onSuccess = { next ->
                    if (boundServer != normalized || boundCacheKey != cacheKey) return
                    _state.update {
                        it.copy(
                            update = next,
                            startedAtMillis = startedAt,
                            observedAtMillis = clock(),
                            reconnecting = false,
                            actionFailure = null,
                        )
                    }
                },
                onFailure = { error ->
                    if (error is CancellationException) throw error
                    if (boundServer != normalized || boundCacheKey != cacheKey) return
                    _state.update {
                        it.copy(actionFailure = error.message ?: "Could not start the server update.")
                    }
                },
            )
        } finally {
            if (boundServer == normalized && boundCacheKey == cacheKey) {
                _state.update { it.copy(starting = false) }
                persist(cacheKey)
            }
        }
    }

    suspend fun stopBusyBot(gateway: FeatureGateway, server: String, botId: String, partitionKey: String? = null) {
        val normalized = server.trim()
        if (normalized.isEmpty() || botId.isBlank()) return
        val cacheKey = partitionKey?.trim()?.takeIf(String::isNotEmpty) ?: boundCacheKey ?: normalized
        if (_state.value.stoppingBotId != null) return
        _state.update { it.copy(stoppingBotId = botId, actionFailure = null) }
        try {
            gateway.stopBot(botId).onFailure { error ->
                if (error is CancellationException) throw error
                if (boundServer == normalized && boundCacheKey == cacheKey) {
                    _state.update { it.copy(actionFailure = error.message ?: "Could not stop the busy bot.") }
                }
            }
            if (boundServer == normalized && boundCacheKey == cacheKey) {
                refreshBusyBotsInternal(gateway, normalized, cacheKey)
            }
        } finally {
            if (boundServer == normalized && boundCacheKey == cacheKey) {
                _state.update { it.copy(stoppingBotId = null) }
            }
        }
    }

    suspend fun setChannel(gateway: FeatureGateway, server: String, channel: String, partitionKey: String? = null) {
        require(channel == "stable" || channel == "beta") { "channel must be \"stable\" or \"beta\"" }
        val normalized = server.trim()
        if (normalized.isEmpty()) return
        val cacheKey = partitionKey?.trim()?.takeIf(String::isNotEmpty) ?: normalized
        bindServer(normalized, cacheKey)
        if (_state.value.channelSaving) return
        _state.update { it.copy(channelSaving = true, actionFailure = null) }
        try {
            gateway.setServerUpdateChannel(channel).fold(
                onSuccess = { savedChannel ->
                    if (boundServer != normalized || boundCacheKey != cacheKey) return
                    _state.update { current ->
                        current.copy(
                            release = current.release?.copy(updateChannel = savedChannel),
                            actionFailure = null,
                        )
                    }
                },
                onFailure = { error ->
                    if (error is CancellationException) throw error
                    if (boundServer != normalized || boundCacheKey != cacheKey) return
                    _state.update {
                        it.copy(actionFailure = error.message ?: "Could not change the server update channel.")
                    }
                },
            )
        } finally {
            if (boundServer == normalized && boundCacheKey == cacheKey) {
                _state.update { it.copy(channelSaving = false) }
            }
        }
    }

    private suspend fun refreshBusyBotsInternal(
        gateway: FeatureGateway,
        server: String,
        cacheKey: String,
    ): List<BusyBot>? =
        gateway.loadBusyBots().fold(
            onSuccess = { bots ->
                if (boundServer == server && boundCacheKey == cacheKey) {
                    _state.update { it.copy(busyBots = bots, busyCheckFailed = false) }
                }
                bots
            },
            onFailure = { error ->
                if (error is CancellationException) throw error
                if (boundServer == server && boundCacheKey == cacheKey) {
                    _state.update { it.copy(busyCheckFailed = true) }
                }
                null
            },
        )

    private fun persist(cacheKey: String) {
        val current = _state.value
        val update = current.update
        val observed = current.observedAtMillis
        val snapshot = if (update != null && update.updating && observed != null) {
            ServerUpdateSnapshot(
                release = current.release,
                update = update,
                observedAtMillis = observed,
                startedAtMillis = current.startedAtMillis,
            )
        } else {
            null
        }
        cache.save(cacheKey, snapshot)
    }
}
