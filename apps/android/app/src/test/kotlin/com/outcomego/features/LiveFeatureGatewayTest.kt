package com.outcomego.features

import com.outcomego.mobile.core.HttpMethod
import com.outcomego.mobile.core.VoiceCapabilitiesView
import com.outcomego.mobile.core.VoiceInteractionSettings
import com.outcomego.mobile.core.VoiceRoutingView
import com.outcomego.mobile.core.VoiceStageRouteView
import com.outcomego.android.data.MobileBinaryResponse
import com.outcomego.android.data.MobileFeatureApi
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class LiveFeatureGatewayTest {
    @Test
    fun richActionsUseTheServerWidgetContract() = runBlocking {
        val client = RecordingFeatureClient()
        val gateway = LiveFeatureGateway(client)

        gateway.submitRichAction("message-1", "approve", mapOf("name" to "Ada")).getOrThrow()

        assertEquals(HttpMethod.POST, client.lastMethod)
        assertEquals("/api/v0/channel-messages/message-1/widget-response", client.lastPath)
        assertTrue(client.lastBody?.get("value")?.jsonPrimitive?.content?.contains("Ada") == true)
        assertTrue(client.lastBody?.get("clientId")?.jsonPrimitive?.content?.isNotBlank() == true)
    }

    @Test
    fun routineListAndTogglePreserveRevisionAndUseScopedRoutes() = runBlocking {
        val client = RecordingFeatureClient(
            buildJsonObject {
                put("value", buildJsonArray {
                    add(buildJsonObject {
                        put("id", "routine-1")
                        put("name", "Morning")
                        put("prompt", "Plan the day")
                        put("schedule", "0 9 * * *")
                        put("timezone", "UTC")
                        put("enabled", true)
                        put("revision", 7)
                    })
                })
            },
        )
        val gateway = LiveFeatureGateway(client)
        val routine = gateway.listRoutines("bot-1").getOrThrow().single()
        assertEquals("routine-1", routine.id)
        assertEquals(7, routine.revision)

        gateway.setRoutineEnabled(routine.id, false, routine.revision).getOrThrow()

        assertEquals("/api/v0/routines/routine-1/pause", client.lastPath)
        assertEquals(7, client.lastBody?.get("expectedRevision")?.jsonPrimitive?.int)
    }

    @Test
    fun webProviderSavePassesSecretRemovalAsNull() = runBlocking {
        val client = RecordingFeatureClient(buildJsonObject {
            put("search", buildJsonObject {
                put("selected", "exa")
                put("providers", buildJsonObject {
                    put("exa", buildJsonObject {
                        put("secretSaved", false)
                        put("ready", false)
                    })
                })
            })
            put("fetch", buildJsonObject { put("selected", JsonNull); put("providers", buildJsonObject { }) })
        })
        val gateway = LiveFeatureGateway(client)

        gateway.saveWebProvider("search", "exa", "", selected = false).getOrThrow()

        assertEquals("/api/v0/server-settings/web-providers", client.lastPath)
        val fields = client.lastBody?.get("search")?.jsonObject?.get("providers")?.jsonObject?.get("exa")?.jsonObject
        assertTrue(fields?.containsKey("apiKey") == true)
        assertTrue(fields?.get("apiKey")?.toString() == "null")
    }

    @Test
    fun attachmentDownloadUsesAuthenticatedBinaryTransport() = runBlocking {
        val client = RecordingFeatureClient()
        val gateway = LiveFeatureGateway(client)

        assertEquals("/api/v0/assets/asset-1", gateway.downloadAttachment("asset-1").getOrThrow())
        assertEquals(HttpMethod.GET, client.lastMethod)
        assertEquals("/api/v0/assets/asset-1", client.lastPath)
        assertTrue(client.downloaded)
    }

    @Test
    fun oauthStartExposesBrowserUrlAndCancellationUsesTheReturnedState() = runBlocking {
        val client = RecordingFeatureClient(
            responsesByPath = mapOf(
                "/api/v0/plugin-connections/connection-1/authenticate" to buildJsonObject {
                    put("authorizationUrl", "https://provider.example/authorize?state=oauth-state")
                },
                "/api/v0/plugins" to buildJsonObject {
                    put("installs", buildJsonArray {
                        add(buildJsonObject {
                            put("pluginKey", "calendar")
                            put("name", "Calendar")
                            put("description", "Calendar provider")
                            put("version", "1.0.0")
                            put("connections", buildJsonArray {
                                add(buildJsonObject {
                                    put("id", "connection-1")
                                    put("name", "Calendar account")
                                    put("auth", "oauth")
                                    put("configured", false)
                                    put("setupPhase", "authorization_pending")
                                })
                            })
                        })
                    })
                },
            ),
        )
        val gateway = LiveFeatureGateway(client)

        val started = gateway.authorizePlugin("connection-1").getOrThrow()

        assertEquals("https://provider.example/authorize?state=oauth-state", started.authorizationUrl)
        assertEquals("oauth-state", started.authorizationState)
        assertEquals("connection-1", started.connectionId)

        gateway.cancelPluginAuthorization("connection-1", started.authorizationState!!).getOrThrow()

        assertEquals("/api/v0/plugin-connections/connection-1/authenticate/cancel", client.lastPath)
        assertEquals("oauth-state", client.lastBody?.get("state")?.jsonPrimitive?.content)
    }

    @Test
    fun assetUploadMapsTheServerAssetRefForMessageDelivery() = runBlocking {
        val client = RecordingFeatureClient(buildJsonObject {
            put("assetId", "a".repeat(64))
            put("fileName", "notes.txt")
            put("mimeType", "text/plain")
            put("byteSize", 42)
            put("kind", "text")
        })

        val attachment = LiveFeatureGateway(client).uploadAttachment("content://share/notes").getOrThrow()

        assertEquals("a".repeat(64), attachment.id)
        assertEquals("notes.txt", attachment.name)
        assertEquals("text", attachment.kind)
        assertEquals(42, attachment.sizeBytes)
    }

    @Test
    fun routineEditorSendsAStableCronSchedule() = runBlocking {
        val client = RecordingFeatureClient()
        val routine = Routine(
            id = "routine-1",
            name = "Weekdays",
            prompt = "Plan the day",
            schedule = RoutineSchedule(
                frequency = RoutineSchedule.Frequency.Weekdays,
                timeMinutes = 9 * 60 + 30,
                timeZone = "Asia/Singapore",
            ),
            revision = 4,
        )

        LiveFeatureGateway(client).saveRoutine("bot-1", routine).getOrThrow()

        assertEquals("/api/v0/routines/routine-1", client.lastPath)
        assertEquals("30 9 * * 1-5", client.lastBody?.get("schedule")?.jsonPrimitive?.content)
        assertEquals(4, client.lastBody?.get("expectedRevision")?.jsonPrimitive?.int)
    }

    @Test
    fun eventRoutinesListTheirTriggersAndKeepTheServerScheduleOnSave() = runBlocking {
        val client = RecordingFeatureClient(
            response = buildJsonObject {
                put("routines", buildJsonArray {
                    add(buildJsonObject {
                        put("id", "mail")
                        put("name", "Release mail")
                        put("prompt", "Summarize it")
                        put("schedule", "Event: email")
                        put("scheduleKind", "event")
                        put("schedules", buildJsonArray { })
                        put("revision", 3)
                        put("trigger", buildJsonObject {
                            put("type", "email")
                            put("inbox", "me@example.com")
                            put("from", buildJsonArray { add(JsonPrimitive("notifications@github.com")) })
                        })
                    })
                    add(buildJsonObject {
                        put("id", "daily")
                        put("name", "Daily")
                        put("prompt", "Plan")
                        put("schedule", "0 9 * * *")
                        put("scheduleKind", "cron")
                        put("schedules", buildJsonArray { add(JsonPrimitive("0 9 * * *")) })
                        put("revision", 1)
                    })
                })
            },
        )
        val gateway = LiveFeatureGateway(client)

        val (mail, daily) = gateway.listRoutines("bot-1").getOrThrow()

        assertEquals(false, mail.scheduleEditable)
        assertEquals(
            listOf("When email arrives at me@example.com from notifications@github.com"),
            mail.eventTriggers.map { it.summary() },
        )
        assertTrue(mail.schedules.isEmpty())
        assertEquals(true, daily.scheduleEditable)
        assertTrue(daily.eventTriggers.isEmpty())

        gateway.saveRoutine("bot-1", mail.copy(name = "Renamed")).getOrThrow()

        assertEquals("/api/v0/routines/mail", client.lastPath)
        assertEquals("Renamed", client.lastBody?.get("name")?.jsonPrimitive?.content)
        assertEquals(null, client.lastBody?.get("schedule"))
    }

    @Test
    fun groupedTriggersFlattenIntoSchedulesAndEvents() = runBlocking {
        val client = RecordingFeatureClient(
            response = buildJsonObject {
                put("routines", buildJsonArray {
                    add(buildJsonObject {
                        put("id", "mixed")
                        put("name", "Mixed")
                        put("prompt", "Go")
                        put("schedule", "0 9 * * *")
                        put("scheduleKind", "cron")
                        put("schedules", buildJsonArray { add(JsonPrimitive("0 9 * * *")) })
                        put("trigger", buildJsonObject {
                            put("type", "group")
                            put("listeners", buildJsonArray {
                                add(buildJsonObject { put("type", "cron"); put("schedule", "0 9 * * *") })
                                add(buildJsonObject { put("type", "webhook") })
                            })
                        })
                    })
                })
            },
        )

        val mixed = LiveFeatureGateway(client).listRoutines("bot-1").getOrThrow().single()

        assertEquals(false, mixed.scheduleEditable)
        assertEquals(1, mixed.schedules.size)
        assertEquals(listOf("webhook"), mixed.eventTriggers.map { it.type })
    }

    @Test
    fun settingsLoadAndProviderDisconnectUseDedicatedServerOperations() = runBlocking {
        val client = RecordingFeatureClient(
            responsesByPath = mapOf(
                "/api/v0/time-zone" to buildJsonObject { put("timeZone", "Asia/Singapore") },
                "/api/v0/notification-preferences" to buildJsonObject { put("smartEnabled", false) },
            ),
        )
        val gateway = LiveFeatureGateway(client)

        val settings = gateway.loadSettings().getOrThrow()
        assertEquals("Asia/Singapore", settings.timeZone)
        assertTrue(!settings.notifications.messages)
        gateway.disconnectProvider("openai").getOrThrow()
        assertEquals("/api/v0/inference-providers/openai", client.lastPath)
        assertEquals(HttpMethod.DELETE, client.lastMethod)
    }

    @Test
    fun settingsLoadAndSaveUseServerTimeZoneOverrideAndDetectedContract() = runBlocking {
        val client = RecordingFeatureClient(
            responsesByPath = mapOf(
                "/api/v0/time-zone" to buildJsonObject {
                    put("detectedTimeZone", "America/Los_Angeles")
                    put("overrideTimeZone", JsonNull)
                    put("timeZone", "America/Los_Angeles")
                },
                "/api/v0/notification-preferences" to buildJsonObject { put("smartEnabled", true) },
            ),
        )
        val gateway = LiveFeatureGateway(client)

        val loaded = gateway.loadSettings().getOrThrow()
        assertEquals("America/Los_Angeles", loaded.timeZone)
        assertEquals("America/Los_Angeles", loaded.detectedTimeZone)
        assertEquals(null, loaded.overrideTimeZone)

        gateway.saveSettings(loaded.copy(timeZone = "Asia/Tokyo", overrideTimeZone = "Asia/Tokyo")).getOrThrow()
        val patchBody = client.bodiesByPath["/api/v0/time-zone"]
        assertEquals("Asia/Tokyo", patchBody?.get("overrideTimeZone")?.jsonPrimitive?.contentOrNull)
        assertEquals("America/Los_Angeles", patchBody?.get("detectedTimeZone")?.jsonPrimitive?.contentOrNull)

        gateway.saveSettings(loaded.copy(timeZone = "America/Los_Angeles", overrideTimeZone = null)).getOrThrow()
        val autoPatchBody = client.bodiesByPath["/api/v0/time-zone"]
        assertTrue(autoPatchBody?.get("overrideTimeZone") is JsonNull)
    }

    @Test
    fun loadRoutinesParsesCronTzPrefixFromServerSchedule() = runBlocking {
        val client = RecordingFeatureClient(
            response = buildJsonObject {
                put(
                    "routines",
                    buildJsonArray {
                        add(
                            buildJsonObject {
                                put("id", "r1")
                                put("title", "Standup")
                                put("prompt", "Summarize")
                                put("schedule", "CRON_TZ=Asia/Tokyo 30 9 * * 1-5")
                                put("timeZone", "UTC")
                            },
                        )
                    },
                )
            },
        )
        val gateway = LiveFeatureGateway(client)

        val routines = gateway.listRoutines("bot-1").getOrThrow()
        assertEquals(1, routines.size)
        assertEquals("Asia/Tokyo", routines.first().schedule.timeZone)
        assertEquals(RoutineSchedule.Frequency.Weekdays, routines.first().schedule.frequency)
        assertEquals(9 * 60 + 30, routines.first().schedule.timeMinutes)
    }

    @Test
    fun oauthCallbackUsesTheManualServerCompletionContract() = runBlocking {
        val client = RecordingFeatureClient()

        LiveFeatureGateway(client).completePluginAuthorization(
            "connection-1",
            "outcomego://oauth/callback?code=abc&state=oauth-state",
        ).getOrThrow()

        assertEquals("/api/v0/plugin-connections/connection-1/authenticate/manual", client.lastPath)
        assertEquals("outcomego://oauth/callback?code=abc&state=oauth-state", client.lastBody?.get("callbackUrl")?.jsonPrimitive?.content)
    }

    private fun providerSession(status: String, promptId: String? = null, error: String? = null) = buildJsonObject {
        put("id", "session-1")
        put("status", status)
        if (promptId != null) put("prompt", buildJsonObject { put("id", promptId); put("type", "secret") })
        if (error != null) put("error", error)
    }

    private val providerFlow = mapOf(
        "/api/v0/inference-providers" to buildJsonObject { put("providerId", "deepseek-api") },
        "/api/v0/inference-providers/deepseek-api/auth-sessions" to providerSession("waiting", "prompt-1"),
    )

    @Test
    fun providerPresetsAreReadFromTheWrappedArray() = runBlocking {
        val client = RecordingFeatureClient(
            responsesByPath = mapOf("/api/v0/inference-provider-presets" to buildJsonObject {
                put("value", buildJsonArray {
                    add(buildJsonObject {
                        put("id", "deepseek-api")
                        put("name", "DeepSeek")
                        put("group", "vendor")
                        put("endpoints", buildJsonObject {
                            put("openai-completions", "https://api.deepseek.com/v1")
                            put("anthropic-messages", "https://api.deepseek.com/anthropic")
                        })
                        put("keysUrl", "https://platform.deepseek.com/api_keys")
                    })
                    add(buildJsonObject {
                        put("id", "ollama-local"); put("name", "Ollama"); put("group", "local"); put("noKey", true); put("keyOptional", false)
                        put("endpoints", buildJsonObject { put("openai-completions", "http://localhost:11434/v1") })
                    })
                })
            }),
        )

        val presets = LiveFeatureGateway(client).loadProviderPresets().getOrThrow()

        assertEquals(listOf("deepseek-api", "ollama-local"), presets.map { it.id })
        assertEquals(listOf(ProviderProtocol.OpenAiChat, ProviderProtocol.AnthropicMessages), presets[0].protocols)
        assertEquals("https://api.deepseek.com/anthropic", presets[0].baseUrl(ProviderProtocol.AnthropicMessages))
        assertTrue(presets[1].noKey)
        assertEquals(false, presets[1].keyOptional)
    }

    @Test
    fun aRemoteMagpieIsAddedWithItsKeyAndALocalOneWithout() = runBlocking {
        val withKey = RecordingFeatureClient(responsesByPath = providerFlow + mapOf("/api/v0/inference-provider-auth-sessions/session-1/respond" to providerSession("connected")))
        val remote = ProviderPreset("deepseek-api", "magpie", "local", mapOf("openai-completions" to "http://127.0.0.1:3425/v1"), keyOptional = true)
        LiveFeatureGateway(withKey).addProvider(remote, "magpie", "http://10.0.0.8:3425/v1", ProviderProtocol.OpenAiChat, "sk-magpie-key-1").getOrThrow()
        assertEquals("sk-magpie-key-1", withKey.lastBody?.get("value")?.jsonPrimitive?.content)

        val keyless = RecordingFeatureClient(responsesByPath = providerFlow)
        LiveFeatureGateway(keyless).addProvider(remote, "magpie", "http://127.0.0.1:3425/v1", ProviderProtocol.OpenAiChat, null).getOrThrow()
        assertTrue(keyless.requests.none { it.second.contains("auth-sessions") })
    }

    @Test
    fun addingAProviderSendsTheEndpointThenTheKeyAndKeepsItWhenAccepted() = runBlocking {
        val client = RecordingFeatureClient(
            responsesByPath = providerFlow + mapOf(
                "/api/v0/inference-provider-auth-sessions/session-1/respond" to providerSession("connected"),
            ),
        )
        val preset = ProviderPreset("deepseek-api", "DeepSeek", "vendor", mapOf("openai-completions" to "https://api.deepseek.com/v1"))

        val id = LiveFeatureGateway(client).addProvider(preset, "DeepSeek", "https://api.deepseek.com/v1", ProviderProtocol.OpenAiChat, "sk-good").getOrThrow()

        assertEquals("deepseek-api", id)
        assertEquals(HttpMethod.POST to "/api/v0/inference-providers", client.requests.first())
        assertTrue(client.requests.none { it.first == HttpMethod.DELETE })
        assertEquals("sk-good", client.lastBody?.get("value")?.jsonPrimitive?.content)
    }

    @Test
    fun aRefusedKeyRemovesTheProviderAgain() = runBlocking {
        val client = RecordingFeatureClient(
            responsesByPath = providerFlow + mapOf(
                "/api/v0/inference-provider-auth-sessions/session-1/respond" to providerSession("failed", error = "That key was refused."),
            ),
        )

        val result = LiveFeatureGateway(client).addProvider(null, "Mine", "https://x.test/v1", ProviderProtocol.OpenAiChat, "sk-bad")

        assertTrue(result.isFailure)
        assertEquals("That key was refused.", result.exceptionOrNull()?.message)
        assertEquals(HttpMethod.DELETE to "/api/v0/inference-custom-providers/deepseek-api", client.requests.last())
    }

    @Test
    fun loadChannelLibraryRequestsChannelEndpointAndParsesItemsAndCursor() = runBlocking {
        val page1 = buildJsonObject {
            put(
                "items",
                buildJsonArray {
                    add(
                        buildJsonObject {
                            put("id", "lib-1")
                            put("messageId", "msg-1")
                            put("createdAt", "2026-11-15T10:00:00Z")
                            put(
                                "attachment",
                                buildJsonObject {
                                    put("assetId", "asset-1")
                                    put("kind", "image")
                                    put("fileName", "chart.png")
                                    put("mimeType", "image/png")
                                    put("byteSize", 2048)
                                    put("width", 640)
                                    put("height", 480)
                                    put("alt", "Revenue chart")
                                },
                            )
                        },
                    )
                },
            )
            put("nextCursor", "12.0")
        }
        val page2 = buildJsonObject {
            put("items", buildJsonArray {})
            put("nextCursor", JsonNull)
        }
        val client = RecordingFeatureClient(
            responsesByPath = mapOf(
                "/api/v0/channels/channel%2F1/library" to page1,
                "/api/v0/channels/channel-1/library?before=12.0" to page2,
            ),
        )
        val gateway = LiveFeatureGateway(client)

        val first = gateway.loadChannelLibrary("channel/1").getOrThrow()
        assertEquals("12.0", first.nextCursor)
        assertEquals(1, first.items.size)
        val item = first.items.single()
        assertEquals("lib-1", item.id)
        assertEquals("msg-1", item.messageId)
        assertEquals("asset-1", item.attachment.id)
        assertEquals("chart.png", item.attachment.name)
        assertEquals("image/png", item.attachment.mimeType)
        assertEquals(2048L, item.attachment.sizeBytes)
        assertEquals(640, item.attachment.width)
        assertEquals(480, item.attachment.height)
        assertEquals("Revenue chart", item.attachment.alt)

        val second = gateway.loadChannelLibrary("channel-1", before = "12.0").getOrThrow()
        assertEquals(null, second.nextCursor)
        assertTrue(second.items.isEmpty())
    }

    @Test
    fun channelLibraryHelpersMergeDeduplicatePinAndGroupByDate() {
        val zone = java.time.ZoneId.of("UTC")
        val nowMillis = java.time.Instant.parse("2026-11-15T12:00:00Z").toEpochMilli()
        fun item(id: String, createdAt: String) = ChannelLibraryItem(
            id = id,
            messageId = "m-$id",
            attachment = Attachment(
                id = "a-$id",
                name = "$id.pdf",
                mimeType = "application/pdf",
                sizeBytes = 100L,
            ),
            createdAt = createdAt,
        )

        val today = item("today", "2026-11-15T08:00:00Z")
        val yesterday = item("yesterday", "2026-11-14T15:00:00Z")
        val week = item("week", "2026-11-10T12:00:00Z")
        val older = item("older", "2026-10-01T12:00:00Z")

        val merged = mergeChannelLibraryItems(
            existing = listOf(today, yesterday),
            incoming = listOf(yesterday, week, older),
            reset = false,
        )
        assertEquals(listOf("today", "yesterday", "week", "older"), merged.map { it.id })

        val pinned = togglePinnedLibraryItem(emptyList(), week)
        assertEquals(listOf("week"), pinned.map { it.id })
        assertTrue(togglePinnedLibraryItem(pinned, week).isEmpty())

        val hydrated = updateLibraryItemAttachment(
            merged,
            today.attachment.copy(localUri = "/cache/a-today"),
        )
        val grouped = groupChannelLibraryItems(
            state = ChannelLibraryState(items = hydrated, pinnedItems = pinned, hasLoaded = true),
            nowMillis = nowMillis,
            zoneId = zone,
        )
        assertEquals(listOf("week"), grouped[ChannelLibrarySection.Pinned]?.map { it.id })
        assertEquals(listOf("today"), grouped[ChannelLibrarySection.Today]?.map { it.id })
        assertEquals("/cache/a-today", grouped[ChannelLibrarySection.Today]?.single()?.attachment?.localUri)
        assertEquals(listOf("yesterday"), grouped[ChannelLibrarySection.Yesterday]?.map { it.id })
        assertEquals(listOf("older"), grouped[ChannelLibrarySection.Older]?.map { it.id })
        assertEquals(null, grouped[ChannelLibrarySection.Last7Days])
    }

    @Test
    fun secretSubmissionPostsValueAndClientIdAndRejectsUnacceptedResponse() = runBlocking {
        val acceptedClient = RecordingFeatureClient(
            buildJsonObject {
                put("accepted", true)
                put("message", buildJsonObject { put("metadata", buildJsonObject { put("secretProvided", true) }) })
            },
        )
        val acceptedGateway = LiveFeatureGateway(acceptedClient)

        acceptedGateway.submitRichAction("msg-secret", "submit", mapOf("value" to "s3cr3t", "_richType" to "secret")).getOrThrow()

        assertEquals(HttpMethod.POST, acceptedClient.lastMethod)
        assertEquals("/api/v0/channel-messages/msg-secret/secret", acceptedClient.lastPath)
        assertEquals("s3cr3t", acceptedClient.lastBody?.get("value")?.jsonPrimitive?.content)
        assertTrue(acceptedClient.lastBody?.get("clientId")?.jsonPrimitive?.content?.isNotBlank() == true)

        val rejectedClient = RecordingFeatureClient(
            buildJsonObject {
                put("accepted", false)
                put("message", buildJsonObject { put("metadata", buildJsonObject { put("secretProvided", false) }) })
            },
        )
        val rejected = LiveFeatureGateway(rejectedClient)
            .submitRichAction("msg-secret", "submit", mapOf("value" to "s3cr3t", "_richType" to "secret"))
        assertTrue(rejected.isFailure)
    }

    @Test
    fun serverUpdateRoutesParseReleaseStatusBusyBotsChannelAndStopBot() = runBlocking {
        val client = RecordingFeatureClient(
            responsesByPath = mapOf(
                "/api/v0/system/version" to buildJsonObject {
                    put("releaseVersion", "0.2.4")
                    put("apiProtocolVersion", 2)
                    put("minimumClientVersion", "0.2.0-0")
                    put("maximumClientVersionExclusive", "0.3.0-0")
                    put("recommendedClientVersion", "0.2.4")
                    put("updateChannel", "beta")
                },
                "/api/v0/system/update" to buildJsonObject {
                    put("updaterAvailable", true)
                    put("status", "updating")
                    put("targetVersion", "0.2.5")
                    put("jobId", "job-42")
                    put("phase", "pulling")
                    put("message", "Downloading update")
                    put("safeToCloseDesktop", true)
                },
                "/api/v0/system/busy-bots" to buildJsonObject {
                    put(
                        "bots",
                        buildJsonArray {
                            add(
                                buildJsonObject {
                                    put("botId", "bot-1")
                                    put("name", "Assistant")
                                    put("runIds", buildJsonArray { add(JsonPrimitive("run-1")) })
                                },
                            )
                        },
                    )
                },
                "/api/v0/system/update-channel" to buildJsonObject {
                    put("updateChannel", "stable")
                },
            ),
        )
        val gateway = LiveFeatureGateway(client)

        val release = gateway.loadServerRelease().getOrThrow()
        assertEquals("0.2.4", release.releaseVersion)
        assertEquals(2, release.apiProtocolVersion)
        assertEquals("beta", release.updateChannel)

        val status = gateway.loadServerUpdateStatus().getOrThrow()
        assertTrue(status.updaterAvailable)
        assertTrue(status.updating)
        assertEquals("0.2.5", status.targetVersion)
        assertEquals("pulling", status.phase)
        assertTrue(status.safeToCloseDesktop)

        val busy = gateway.loadBusyBots().getOrThrow()
        assertEquals(1, busy.size)
        assertEquals("bot-1", busy.single().botId)
        assertEquals("Assistant", busy.single().name)
        assertEquals(listOf("run-1"), busy.single().runIds)

        val started = gateway.startServerUpdate("0.2.5").getOrThrow()
        assertEquals("0.2.5", started.targetVersion)
        assertEquals("0.2.5", client.bodiesByPath["/api/v0/system/update"]?.get("targetVersion")?.jsonPrimitive?.content)

        val channel = gateway.setServerUpdateChannel("stable").getOrThrow()
        assertEquals("stable", channel)
        assertEquals("stable", client.bodiesByPath["/api/v0/system/update-channel"]?.get("channel")?.jsonPrimitive?.content)

        gateway.stopBot("bot-1").getOrThrow()
        assertEquals(HttpMethod.POST, client.lastMethod)
        assertEquals("/api/v0/bots/bot-1/stop", client.lastPath)
    }

    @Test
    fun stopAfterSendUsesCancelAndRoundStopRoutes() = runBlocking {
        val client = RecordingFeatureClient(
            responsesByPath = mapOf(
                "/api/v0/runs/run-1/cancel" to buildJsonObject {
                    put("status", "cancelled")
                    put("backgroundWorkPending", true)
                },
                "/api/v0/channels/group-1/round/stop" to buildJsonObject {
                    put("stoppedRunIds", buildJsonArray { add(JsonPrimitive("run-2")) })
                    put("stale", false)
                },
            ),
        )
        val gateway = LiveFeatureGateway(client)

        val cancelled = gateway.cancelRun("run-1").getOrThrow()
        assertEquals(HttpMethod.POST, client.lastMethod)
        assertEquals("/api/v0/runs/run-1/cancel", client.lastPath)
        assertEquals("cancelled", cancelled.status)
        assertTrue(cancelled.backgroundWorkPending)

        val stopped = gateway.stopChannelRound("group-1", listOf("run-2", "run-3")).getOrThrow()
        assertEquals(HttpMethod.POST, client.lastMethod)
        assertEquals("/api/v0/channels/group-1/round/stop", client.lastPath)
        assertEquals(
            listOf("run-2", "run-3"),
            client.lastBody?.get("expectedRunIds")?.let { ids ->
                (ids as kotlinx.serialization.json.JsonArray).map { it.jsonPrimitive.content }
            },
        )
        assertEquals(listOf("run-2"), stopped.stoppedRunIds)
        assertEquals(false, stopped.stale)
    }

    @Test
    fun voiceSettingsParsesExtendedFieldsAndPreservesLegacyPayloadWhenCapabilitiesAbsent() = runBlocking {
        val legacyResponse = buildJsonObject {
            put("enabled", true)
            put("defaultProvider", "volcengine")
            put("providers", buildJsonObject {
                put("volcengine", buildJsonObject {
                    put("configured", true)
                    put("stt", true)
                    put("tts", true)
                    put("baseUrl", "https://openspeech.bytedance.com")
                    put("apiKeySuffix", "9999")
                })
                put("deepgram", buildJsonObject {
                    put("configured", false)
                    put("stt", false)
                    put("tts", false)
                })
            })
            put("sttModel", "bigmodel")
            put("ttsModel", "")
            put("voice", "zh_female_vv_uranus_bigtts")
            put("language", "zh-CN")
            put("narrationModel", "")
        }
        val legacyClient = RecordingFeatureClient(legacyResponse)
        val legacyGateway = LiveFeatureGateway(legacyClient)

        val legacy = legacyGateway.loadVoiceSettings().getOrThrow()
        assertTrue(legacy.volcengine.configured)
        assertEquals("9999", legacy.volcengine.apiKeySuffix)
        assertNull(legacy.capabilities)
        assertNull(legacy.routing)

        legacyGateway.saveVoiceSettings(legacy.copy(language = "en-US")).getOrThrow()
        assertNull(legacyClient.lastBody?.get("interaction"))
        assertNull(legacyClient.lastBody?.get("routing"))

        val modernResponse = buildJsonObject {
            put("enabled", true)
            put("defaultProvider", "volcengine")
            put("providers", buildJsonObject {
                put("volcengine", buildJsonObject { put("configured", true); put("stt", true); put("tts", true) })
                put("gemini", buildJsonObject { put("configured", false); put("stt", false); put("tts", false) })
                put("deepgram", buildJsonObject { put("configured", false); put("stt", false); put("tts", false) })
            })
            put("capabilities", buildJsonObject {
                put("splitSpeech", true)
                put("pauseOutput", true)
                put("pushToTalk", true)
                put("managedModels", true)
            })
            put("interaction", buildJsonObject {
                put("endSilenceMs", 900)
                put("vad", "silero")
                put("allowInterrupt", true)
                put("recoverNoise", false)
            })
            put("routing", buildJsonObject {
                put("localOnly", false)
                put("retention", "balanced")
                put("stt", buildJsonObject {
                    put("kind", "compatible")
                    put("baseUrl", "http://asr:8000/v1")
                    put("model", "whisper")
                    put("language", "zh-CN")
                    put("apiKeyConfigured", true)
                    put("apiKeySuffix", "1234")
                })
                put("tts", buildJsonObject {
                    put("kind", "managed")
                    put("model", "kokoro-multi-lang-v1_1")
                    put("voice", "zf_001")
                    put("language", "zh-CN")
                })
            })
            put("workspaceScope", "personal")
        }
        val modernClient = RecordingFeatureClient(modernResponse)
        val modernGateway = LiveFeatureGateway(modernClient)

        val modern = modernGateway.loadVoiceSettings().getOrThrow()
        assertEquals("personal", modern.workspaceScope)
        assertTrue(modern.capabilities?.pushToTalk == true)
        assertEquals(900, modern.interaction?.endSilenceMs)
        assertEquals("silero", modern.interaction?.vad)
        assertEquals("compatible", modern.routing?.stt?.kind)
        assertEquals("1234", modern.routing?.stt?.apiKeySuffix)

        modernGateway.saveVoiceSettings(
            settings = modern.copy(
                capabilities = VoiceCapabilitiesView(true, true, true, true),
                interaction = VoiceInteractionSettings(1500, "energy", allowInterrupt = true, recoverNoise = true),
                routing = VoiceRoutingView(
                    localOnly = false,
                    retention = "resident",
                    stt = VoiceStageRouteView(kind = "compatible", baseUrl = "http://asr:8000/v1", model = "whisper", language = "zh"),
                    tts = VoiceStageRouteView(kind = "managed", model = "kokoro-multi-lang-v1_1", voice = "zf_001", language = "zh-CN"),
                ),
            ),
            compatibleSttApiKey = "secret-stt-key",
        ).getOrThrow()

        val savedBody = modernClient.lastBody!!
        assertEquals(1500, savedBody["interaction"]?.jsonObject?.get("endSilenceMs")?.jsonPrimitive?.int)
        val savedRouting = savedBody["routing"]?.jsonObject!!
        assertEquals("resident", savedRouting["retention"]?.jsonPrimitive?.content)
        assertEquals("secret-stt-key", savedRouting["stt"]?.jsonObject?.get("apiKey")?.jsonPrimitive?.content)
        assertNull(savedRouting["tts"]?.jsonObject?.get("baseUrl"))

        modernGateway.saveVoiceSettings(
            modern.copy(routing = VoiceRoutingView(
                stt = VoiceStageRouteView(kind = "gemini"),
                tts = VoiceStageRouteView(kind = "gemini", voice = "Kore"),
            )),
            geminiApiKey = " example-key ",
        ).getOrThrow()
        val geminiBody = modernClient.lastBody!!
        assertEquals("example-key", geminiBody["geminiApiKey"]?.jsonPrimitive?.content)
        assertEquals("gemini", geminiBody["routing"]?.jsonObject?.get("stt")?.jsonObject?.get("kind")?.jsonPrimitive?.content)
    }

    @Test
    fun voiceCheckPreviewAndLocalModelsUseSpecRoutes() = runBlocking {
        val wavBytes = byteArrayOf(0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00)
        val client = RecordingFeatureClient(
            responsesByPath = mapOf(
                "/api/v0/server-settings/voice/check" to buildJsonObject {
                    put("stage", "stt")
                    put("ok", true)
                    put("latencyMs", 42)
                    put("code", "ok")
                },
                "/api/v0/server-settings/voice/models" to buildJsonObject {
                    put("available", true)
                    put("health", "ready")
                    put("catalogVersion", "1")
                    put("retention", "balanced")
                    put("models", buildJsonArray {
                        add(buildJsonObject {
                            put("id", "sensevoice-small-int8")
                            put("task", "stt")
                            put("name", "SenseVoice Small")
                            put("version", "1.0")
                            put("sizeBytes", 240_000_000)
                            put("downloadedBytes", 240_000_000)
                            put("diskStatus", "installed")
                            put("memoryStatus", "ready")
                            put("activeLeases", 0)
                        })
                    })
                },
                "/api/v0/server-settings/voice/models/actions" to buildJsonObject {
                    put("accepted", true)
                },
            ),
            binaryResponse = MobileBinaryResponse(200, "audio/wav", wavBytes),
        )
        val gateway = LiveFeatureGateway(client)

        val check = gateway.checkVoice("stt", preview = false).getOrThrow() as VoiceCheckOutcome.Status
        assertTrue(check.result.ok)
        assertEquals(42L, check.result.latencyMs)

        val preview = gateway.checkVoice("tts", preview = true).getOrThrow() as VoiceCheckOutcome.PreviewAudio
        assertArrayEquals(wavBytes, preview.wavBytes)
        assertTrue(preview.result.ok)

        val models = gateway.getVoiceLocalModels().getOrThrow()!!
        assertEquals("ready", models.health)
        assertEquals(1, models.models.size)
        assertEquals("sensevoice-small-int8", models.models.single().id)

        gateway.voiceLocalModelAction("sensevoice-small-int8", "warm").getOrThrow()
        assertEquals("/api/v0/server-settings/voice/models/actions", client.lastPath)
        assertEquals("warm", client.lastBody?.get("action")?.jsonPrimitive?.content)
        assertFalse(models.models.single().diskStatus == "failed")
    }

    @Test
    fun stopAfterSendUsesCancelAndRoundStopRoutes() = runBlocking {
        val client = RecordingFeatureClient(
            responsesByPath = mapOf(
                "/api/v0/runs/run-1/cancel" to buildJsonObject {
                    put("status", "cancelled")
                    put("backgroundWorkPending", true)
                },
                "/api/v0/channels/group-1/round/stop" to buildJsonObject {
                    put("stoppedRunIds", buildJsonArray { add(JsonPrimitive("run-2")) })
                    put("stale", false)
                },
            ),
        )
        val gateway = LiveFeatureGateway(client)

        val cancelled = gateway.cancelRun("run-1").getOrThrow()
        assertEquals(HttpMethod.POST, client.lastMethod)
        assertEquals("/api/v0/runs/run-1/cancel", client.lastPath)
        assertEquals("cancelled", cancelled.status)
        assertTrue(cancelled.backgroundWorkPending)

        val stopped = gateway.stopChannelRound("group-1", listOf("run-2", "run-3")).getOrThrow()
        assertEquals(HttpMethod.POST, client.lastMethod)
        assertEquals("/api/v0/channels/group-1/round/stop", client.lastPath)
        assertEquals(
            listOf("run-2", "run-3"),
            client.lastBody?.get("expectedRunIds")?.let { ids ->
                (ids as kotlinx.serialization.json.JsonArray).map { it.jsonPrimitive.content }
            },
        )
        assertEquals(listOf("run-2"), stopped.stoppedRunIds)
        assertEquals(false, stopped.stale)
    }

    private class RecordingFeatureClient(
        private val response: JsonObject = JsonObject(emptyMap()),
        private val responsesByPath: Map<String, JsonObject> = emptyMap(),
        private val binaryResponse: MobileBinaryResponse = MobileBinaryResponse(200, "application/json", "{}".toByteArray()),
    ) : MobileFeatureApi {
        var lastMethod: HttpMethod? = null
        var lastPath: String? = null
        var lastBody: JsonObject? = null
        var downloaded = false
        val requests = mutableListOf<Pair<HttpMethod, String>>()
        val bodiesByPath = mutableMapOf<String, JsonObject?>()

        override suspend fun request(method: HttpMethod, path: String, body: JsonObject?): JsonObject {
            requests += method to path
            bodiesByPath[path] = body
            lastMethod = method
            lastPath = path
            lastBody = body
            return responsesByPath[path] ?: response
        }

        override suspend fun requestBinary(
            method: HttpMethod,
            path: String,
            body: JsonObject?,
            headers: Map<String, String>,
        ): MobileBinaryResponse {
            requests += method to path
            bodiesByPath[path] = body
            lastMethod = method
            lastPath = path
            lastBody = body
            return binaryResponse
        }

        override suspend fun upload(path: String, localUri: String): JsonObject = response

        override suspend fun download(path: String): String {
            downloaded = true
            lastMethod = HttpMethod.GET
            lastPath = path
            return path
        }
    }
}
