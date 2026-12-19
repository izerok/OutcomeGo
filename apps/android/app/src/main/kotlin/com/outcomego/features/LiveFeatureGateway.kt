package com.outcomego.features

import com.outcomego.android.data.MobileFeatureApi
import com.outcomego.mobile.core.ConvertOutcomeRequest
import com.outcomego.mobile.core.CreateOutcomeRequest
import com.outcomego.mobile.core.HttpMethod
import com.outcomego.mobile.core.OutcomeActionPayload
import com.outcomego.mobile.core.OutcomeActionRequest
import com.outcomego.mobile.core.OutcomeDetail
import com.outcomego.mobile.core.OutcomeGoRequestException
import com.outcomego.mobile.core.OutcomeInboxPage
import com.outcomego.mobile.core.OutcomeListPage
import com.outcomego.mobile.core.OutcomeMutationResult
import com.outcomego.mobile.core.outcomeActionsPath
import com.outcomego.mobile.core.outcomeConvertPath
import com.outcomego.mobile.core.outcomeDetailPath
import com.outcomego.mobile.core.outcomeInboxPath
import com.outcomego.mobile.core.outcomeListPath
import com.outcomego.mobile.core.outcomesPath
import kotlinx.coroutines.CancellationException
import com.outcomego.mobile.core.mobileJson
import kotlinx.coroutines.delay
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.encodeToJsonElement
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import java.net.URI
import java.net.URLEncoder
import java.net.URLDecoder
import java.time.Instant
import java.util.UUID

/**
 * Maps the feature contracts to the existing authenticated server API. The
 * request client owns tokens, redirects, file I/O, and error translation.
 */
class LiveFeatureGateway(private val client: MobileFeatureApi) : FeatureGateway {
    override suspend fun needsMeTodos(cursor: String?): Result<MobileTodoPage?> = runCatching {
        val path = outcomeListPath(cursor, kinds = listOf("todo"), view = "needs_me", limit = 100)
        try {
            mobileJson.decodeFromJsonElement(MobileTodoPage.serializer(), client.request(HttpMethod.GET, path))
        } catch (error: OutcomeGoRequestException) {
            if (error.error.status == 404) null else throw error
        }
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun actOnTodo(item: MobileTodo, action: MobileTodoAction, snoozeUntil: Instant?): Result<Unit> = runCatching {
        val payload = if (action == MobileTodoAction.SNOOZE) {
            OutcomeActionPayload(snoozeUntil = requireNotNull(snoozeUntil).toString())
        } else null
        postOutcomeAction(item.id, OutcomeActionRequest(action.wireName, item.revision, payload, UUID.randomUUID().toString()))
        Unit
    }.onFailure { if (it is CancellationException) throw it }

    // These two routes sit under /api like the search the app already calls, not under /api/v0.
    override suspend fun needsMeOverview(): Result<NeedsMeOverview?> = runCatching {
        try {
            mobileJson.decodeFromJsonElement(NeedsMeOverview.serializer(), client.request(HttpMethod.GET, "/api/needs-me"))
        } catch (error: OutcomeGoRequestException) {
            if (error.error.status == 404) null else throw error
        }
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun outcomeActivity(includeHistory: Boolean): Result<ActivityOverview?> = runCatching {
        try {
            val path = if (includeHistory) "/api/activity?includeAll=true" else "/api/activity"
            mobileJson.decodeFromJsonElement(ActivityOverview.serializer(), client.request(HttpMethod.GET, path))
        } catch (error: OutcomeGoRequestException) {
            if (error.error.status == 404) null else throw error
        }
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun listLibraryEntries(
        scope: LibraryScope,
        query: String?,
        tags: List<String>,
        botId: String?,
        sort: LibrarySort,
        cursor: String?,
        limit: Int,
    ): Result<LibraryListPage?> = runCatching {
        try {
            val path = libraryEntriesPath(scope, query, tags, botId, sort, cursor, limit)
            mobileJson.decodeFromJsonElement(LibraryListPage.serializer(), client.request(HttpMethod.GET, path))
        } catch (error: OutcomeGoRequestException) {
            if (error.error.status == 404) null else throw error
        }
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun recentLibraryEntries(limit: Int): Result<LibraryRecentPage?> = runCatching {
        try {
            val path = "/api/library/entries/recent?limit=${limit.coerceIn(1, 50)}"
            mobileJson.decodeFromJsonElement(LibraryRecentPage.serializer(), client.request(HttpMethod.GET, path))
        } catch (error: OutcomeGoRequestException) {
            if (error.error.status == 404) null else throw error
        }
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun getLibraryPreferences(): Result<LibraryPreferences?> = runCatching {
        try {
            mobileJson.decodeFromJsonElement(
                LibraryPreferences.serializer(),
                client.request(HttpMethod.GET, "/api/library/preferences"),
            )
        } catch (error: OutcomeGoRequestException) {
            if (error.error.status == 404) null else throw error
        }
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun updateLibraryPreferences(hiddenBotIds: List<String>): Result<LibraryPreferences> = runCatching {
        val body = buildJsonObject {
            put("hiddenBotIds", JsonArray(hiddenBotIds.distinct().map { JsonPrimitive(it) }))
        }
        mobileJson.decodeFromJsonElement(
            LibraryPreferences.serializer(),
            client.request(HttpMethod.PUT, "/api/library/preferences", body),
        )
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun materializeLibraryEntry(entryId: String): Result<LibraryEntry> = runCatching {
        mobileJson.decodeFromJsonElement(
            LibraryEntry.serializer(),
            client.request(HttpMethod.POST, "/api/library/entries/${segment(entryId)}/materialize"),
        )
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun markLibraryEntryOpened(entryId: String): Result<Unit> = runCatching {
        client.request(HttpMethod.POST, "/api/library/entries/${segment(entryId)}/open")
        Unit
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun setLibraryEntryPinned(entryId: String, pinned: Boolean): Result<LibraryEntry> = runCatching {
        val body = buildJsonObject { put("pinned", pinned) }
        mobileJson.decodeFromJsonElement(
            LibraryEntry.serializer(),
            client.request(HttpMethod.POST, "/api/library/entries/${segment(entryId)}/pin", body),
        )
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun updateLibraryEntryTags(
        entryId: String,
        tags: List<String>,
        expectedRevision: Int?,
    ): Result<LibraryEntry> = runCatching {
        val body = buildJsonObject {
            put("tags", JsonArray(tags.map { JsonPrimitive(it) }))
            if (expectedRevision != null) put("expectedRevision", expectedRevision)
            put("clientRequestId", UUID.randomUUID().toString())
        }
        mobileJson.decodeFromJsonElement(
            LibraryEntry.serializer(),
            client.request(HttpMethod.PATCH, "/api/library/entries/${segment(entryId)}", body),
        )
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun trashLibraryEntry(entryId: String, expectedRevision: Int?): Result<LibraryEntry> = runCatching {
        val body = buildJsonObject {
            if (expectedRevision != null) put("expectedRevision", expectedRevision)
            put("clientRequestId", UUID.randomUUID().toString())
        }
        mobileJson.decodeFromJsonElement(
            LibraryEntry.serializer(),
            client.request(HttpMethod.POST, "/api/library/entries/${segment(entryId)}/trash", body),
        )
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun restoreLibraryEntry(entryId: String, expectedRevision: Int?): Result<LibraryEntry> = runCatching {
        val body = buildJsonObject {
            if (expectedRevision != null) put("expectedRevision", expectedRevision)
            put("clientRequestId", UUID.randomUUID().toString())
        }
        mobileJson.decodeFromJsonElement(
            LibraryEntry.serializer(),
            client.request(HttpMethod.POST, "/api/library/entries/${segment(entryId)}/restore", body),
        )
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun deleteLibraryEntryPermanently(entryId: String): Result<Unit> = runCatching {
        client.request(HttpMethod.DELETE, "/api/library/entries/${segment(entryId)}")
        Unit
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun addLibraryEntryLink(entryId: String, outcomeId: String): Result<LibraryEntry> = runCatching {
        val body = buildJsonObject { put("outcomeId", outcomeId) }
        mobileJson.decodeFromJsonElement(
            LibraryEntry.serializer(),
            client.request(HttpMethod.POST, "/api/library/entries/${segment(entryId)}/links", body),
        )
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun removeLibraryEntryLink(entryId: String, outcomeId: String): Result<LibraryRemoveLinkResult> = runCatching {
        mobileJson.decodeFromJsonElement(
            LibraryRemoveLinkResult.serializer(),
            client.request(HttpMethod.DELETE, "/api/library/entries/${segment(entryId)}/links/${segment(outcomeId)}"),
        )
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun downloadServerFile(path: String): Result<String> = runCatching {
        client.download(path)
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun listSchedule(
        from: Instant,
        to: Instant,
        kinds: List<String>,
        botId: String?,
        mine: Boolean,
    ): Result<ScheduleResponse?> = runCatching {
        try {
            val path = scheduleQueryPath(from = from, to = to, kinds = kinds, botId = botId, mine = mine)
            mobileJson.decodeFromJsonElement(ScheduleResponse.serializer(), client.request(HttpMethod.GET, path))
        } catch (error: OutcomeGoRequestException) {
            if (error.error.status == 404) null else throw error
        }
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun acknowledgePluginWork(id: String, revision: Int): Result<Unit> = runCatching {
        client.request(
            HttpMethod.POST,
            "/api/plugin-work/${URLEncoder.encode(id, "UTF-8")}/acknowledge",
            buildJsonObject { put("revision", revision) },
        )
        Unit
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun foldedPluginWork(target: FoldTarget, includeHistory: Boolean): Result<List<PluginSession>> = runCatching {
        // The server takes exactly one of the two ids.
        val query = when (target) {
            is FoldTarget.Request -> "requestRunId=" + URLEncoder.encode(target.runId, "UTF-8")
            is FoldTarget.Goal -> "outcomeId=" + URLEncoder.encode(target.outcomeId, "UTF-8")
        }
        val path = "/api/plugin-work?$query" + if (includeHistory) "&includeAll=true" else ""
        try {
            mobileJson.decodeFromJsonElement(FoldedSessionList.serializer(), client.request(HttpMethod.GET, path)).items
        } catch (error: OutcomeGoRequestException) {
            if (error.error.status == 404) emptyList() else throw error
        }
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun pendingOutcomeSteps(): Result<OutcomeInboxPage?> =
        loadOutcomeInbox("/api/v0/outcome-inbox?status=pending&limit=30")

    override suspend fun outcomeInbox(category: String?, cursor: String?): Result<OutcomeInboxPage?> =
        loadOutcomeInbox(outcomeInboxPath(category, cursor))

    override suspend fun hasPendingOutcomes(): Result<Boolean> =
        loadOutcomeInbox("/api/v0/outcome-inbox?status=pending&limit=1").map { page ->
            page?.items?.any { it.requiresAction } == true
        }

    private suspend fun loadOutcomeInbox(path: String): Result<OutcomeInboxPage?> = runCatching {
        try {
            mobileJson.decodeFromJsonElement(OutcomeInboxPage.serializer(), client.request(HttpMethod.GET, path))
        } catch (error: OutcomeGoRequestException) {
            if (error.error.status == 404) null else throw error
        }
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun outcomeDecision(id: String): Result<com.outcomego.mobile.core.OutcomeDecision> = runCatching {
        mobileJson.decodeFromJsonElement(com.outcomego.mobile.core.OutcomeDecision.serializer(),
            client.request(HttpMethod.GET, com.outcomego.mobile.core.outcomeDecisionPath(id)))
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun resolveOutcomeDecision(id: String, input: com.outcomego.mobile.core.ResolveOutcomeDecision): Result<com.outcomego.mobile.core.OutcomeDecisionResolution> = runCatching {
        mobileJson.decodeFromJsonElement(com.outcomego.mobile.core.OutcomeDecisionResolution.serializer(),
            client.request(HttpMethod.POST, com.outcomego.mobile.core.outcomeDecisionPath(id) + "/resolve",
                mobileJson.encodeToJsonElement(com.outcomego.mobile.core.ResolveOutcomeDecision.serializer(), input).jsonObject))
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun outcomeHumanWorkItem(id: String): Result<com.outcomego.mobile.core.OutcomeHumanWorkItem> = runCatching {
        mobileJson.decodeFromJsonElement(com.outcomego.mobile.core.OutcomeHumanWorkItem.serializer(),
            client.request(HttpMethod.GET, com.outcomego.mobile.core.outcomeHumanWorkItemPath(id)))
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun outcomesEnabled(): Result<Boolean?> = runCatching {
        try {
            client.request(HttpMethod.GET, "/api/v0/feature-settings").boolean("outcomesEnabled", false)
        } catch (error: OutcomeGoRequestException) {
            if (error.error.status == 404) null else throw error
        }
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun listOutcomes(cursor: String?, status: String?, query: String?, kinds: List<String>): Result<OutcomeListPage?> = runCatching {
        try {
            mobileJson.decodeFromJsonElement(OutcomeListPage.serializer(),
                client.request(HttpMethod.GET, outcomeListPath(cursor, status, query, kinds)))
        } catch (error: OutcomeGoRequestException) {
            if (error.error.status == 404) null else throw error
        }
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun outcomeDetail(id: String): Result<OutcomeDetail> = runCatching {
        mobileJson.decodeFromJsonElement(OutcomeDetail.serializer(),
            client.request(HttpMethod.GET, outcomeDetailPath(id)))
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun outcomeBrief(id: String): Result<com.outcomego.mobile.core.OutcomeBrief?> = runCatching {
        try {
            mobileJson.decodeFromJsonElement(com.outcomego.mobile.core.OutcomeBrief.serializer(),
                client.request(HttpMethod.GET, com.outcomego.mobile.core.outcomeBriefPath(id)))
        } catch (error: OutcomeGoRequestException) {
            if (error.error.status == 404) null else throw error
        }
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun createOutcome(input: CreateOutcomeRequest): Result<OutcomeMutationResult> = runCatching {
        mobileJson.decodeFromJsonElement(
            OutcomeMutationResult.serializer(),
            client.request(
                HttpMethod.POST,
                outcomesPath(),
                mobileJson.encodeToJsonElement(CreateOutcomeRequest.serializer(), input).jsonObject,
            ),
        )
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun convertOutcome(id: String, input: ConvertOutcomeRequest): Result<OutcomeMutationResult> = runCatching {
        mobileJson.decodeFromJsonElement(
            OutcomeMutationResult.serializer(),
            client.request(
                HttpMethod.POST,
                outcomeConvertPath(id),
                mobileJson.encodeToJsonElement(ConvertOutcomeRequest.serializer(), input).jsonObject,
            ),
        )
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun actOnOutcome(id: String, input: OutcomeActionRequest): Result<OutcomeDetail> = runCatching {
        mobileJson.decodeFromJsonElement(OutcomeDetail.serializer(), postOutcomeAction(id, input))
    }.onFailure { if (it is CancellationException) throw it }

    private suspend fun postOutcomeAction(id: String, input: OutcomeActionRequest): JsonObject =
        client.request(
            HttpMethod.POST,
            outcomeActionsPath(id),
            mobileJson.encodeToJsonElement(OutcomeActionRequest.serializer(), input).jsonObject,
        )

    override suspend fun outcomeThread(id: String): Result<com.outcomego.mobile.core.OutcomeThreadView> = runCatching {
        mobileJson.decodeFromJsonElement(
            com.outcomego.mobile.core.OutcomeThreadView.serializer(),
            client.request(HttpMethod.GET, com.outcomego.mobile.core.outcomeThreadPath(id)),
        )
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun sendOutcomeThreadMessage(id: String, input: com.outcomego.mobile.core.SendOutcomeThreadMessageRequest): Result<com.outcomego.mobile.core.OutcomeThreadTurn> = runCatching {
        mobileJson.decodeFromJsonElement(
            com.outcomego.mobile.core.OutcomeThreadTurn.serializer(),
            client.request(
                HttpMethod.POST,
                "${com.outcomego.mobile.core.outcomeThreadPath(id)}/messages",
                mobileJson.encodeToJsonElement(com.outcomego.mobile.core.SendOutcomeThreadMessageRequest.serializer(), input).jsonObject,
            ),
        )
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun reviseOutcome(id: String, input: com.outcomego.mobile.core.CreateContractRevisionRequest): Result<OutcomeDetail> = runCatching {
        mobileJson.decodeFromJsonElement(
            OutcomeDetail.serializer(),
            client.request(
                HttpMethod.POST,
                "${outcomeDetailPath(id)}/revisions",
                mobileJson.encodeToJsonElement(com.outcomego.mobile.core.CreateContractRevisionRequest.serializer(), input).jsonObject,
            ),
        )
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun approveOutcomeRevision(id: String, revision: Int, input: com.outcomego.mobile.core.ApproveContractRevisionRequest): Result<OutcomeDetail> = runCatching {
        mobileJson.decodeFromJsonElement(
            OutcomeDetail.serializer(),
            client.request(
                HttpMethod.POST,
                "${outcomeDetailPath(id)}/revisions/$revision/approve",
                mobileJson.encodeToJsonElement(com.outcomego.mobile.core.ApproveContractRevisionRequest.serializer(), input).jsonObject,
            ),
        )
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun startOutcomeRun(id: String, input: com.outcomego.mobile.core.StartOutcomeRunRequest): Result<OutcomeDetail> = runCatching {
        mobileJson.decodeFromJsonElement(
            OutcomeDetail.serializer(),
            client.request(
                HttpMethod.POST,
                "${outcomeDetailPath(id)}/runs",
                mobileJson.encodeToJsonElement(com.outcomego.mobile.core.StartOutcomeRunRequest.serializer(), input).jsonObject,
            ),
        )
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun cancelOutcome(id: String, input: com.outcomego.mobile.core.CancelOutcomeRequest): Result<OutcomeDetail> = runCatching {
        mobileJson.decodeFromJsonElement(
            OutcomeDetail.serializer(),
            client.request(
                HttpMethod.POST,
                "${outcomeDetailPath(id)}/cancel",
                mobileJson.encodeToJsonElement(com.outcomego.mobile.core.CancelOutcomeRequest.serializer(), input).jsonObject,
            ),
        )
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun submitOutcomeReview(id: String, input: com.outcomego.mobile.core.SubmitOutcomeReviewRequest): Result<OutcomeDetail> = runCatching {
        mobileJson.decodeFromJsonElement(
            OutcomeDetail.serializer(),
            client.request(
                HttpMethod.POST,
                "${outcomeDetailPath(id)}/reviews",
                mobileJson.encodeToJsonElement(com.outcomego.mobile.core.SubmitOutcomeReviewRequest.serializer(), input).jsonObject,
            ),
        )
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun adoptOutcomePrereview(id: String, input: com.outcomego.mobile.core.AdoptPrereviewRequest): Result<OutcomeDetail> = runCatching {
        mobileJson.decodeFromJsonElement(
            OutcomeDetail.serializer(),
            client.request(
                HttpMethod.POST,
                "${outcomeDetailPath(id)}/reviews/adopt-prereview",
                mobileJson.encodeToJsonElement(com.outcomego.mobile.core.AdoptPrereviewRequest.serializer(), input).jsonObject,
            ),
        )
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun reworkOutcome(id: String, input: com.outcomego.mobile.core.OutcomeReworkRequest): Result<OutcomeDetail> = runCatching {
        mobileJson.decodeFromJsonElement(
            OutcomeDetail.serializer(),
            client.request(
                HttpMethod.POST,
                "${outcomeDetailPath(id)}/rework",
                mobileJson.encodeToJsonElement(com.outcomego.mobile.core.OutcomeReworkRequest.serializer(), input).jsonObject,
            ),
        )
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun outcomeWorkItemTranscript(outcomeId: String, workItemId: String, before: Int?): Result<JsonElement> = runCatching {
        client.request(HttpMethod.GET, com.outcomego.mobile.core.outcomeTranscriptPath(outcomeId, workItemId, before))
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun startHumanWorkItem(id: String, input: com.outcomego.mobile.core.HumanWorkMutationRequest): Result<com.outcomego.mobile.core.OutcomeHumanWorkItem> = runCatching {
        mobileJson.decodeFromJsonElement(
            com.outcomego.mobile.core.OutcomeHumanWorkItem.serializer(),
            client.request(
                HttpMethod.POST,
                com.outcomego.mobile.core.outcomeHumanWorkItemPath(id) + "/start",
                mobileJson.encodeToJsonElement(com.outcomego.mobile.core.HumanWorkMutationRequest.serializer(), input).jsonObject,
            ),
        )
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun pauseHumanWorkItem(id: String, input: com.outcomego.mobile.core.HumanWorkPauseRequest): Result<com.outcomego.mobile.core.OutcomeHumanWorkItem> = runCatching {
        mobileJson.decodeFromJsonElement(
            com.outcomego.mobile.core.OutcomeHumanWorkItem.serializer(),
            client.request(
                HttpMethod.POST,
                com.outcomego.mobile.core.outcomeHumanWorkItemPath(id) + "/pause",
                mobileJson.encodeToJsonElement(com.outcomego.mobile.core.HumanWorkPauseRequest.serializer(), input).jsonObject,
            ),
        )
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun submitHumanReceipt(id: String, input: com.outcomego.mobile.core.HumanReceiptRequest): Result<com.outcomego.mobile.core.OutcomeHumanReceipt> = runCatching {
        mobileJson.decodeFromJsonElement(
            com.outcomego.mobile.core.OutcomeHumanReceipt.serializer(),
            client.request(
                HttpMethod.POST,
                com.outcomego.mobile.core.outcomeHumanWorkItemPath(id) + "/receipts",
                mobileJson.encodeToJsonElement(com.outcomego.mobile.core.HumanReceiptRequest.serializer(), input).jsonObject,
            ),
        )
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun searchOutcomeKnowledge(outcomeId: String, text: String): Result<List<com.outcomego.mobile.core.OutcomeKnowledgeReference>> = runCatching {
        val array = client.request(
            HttpMethod.POST,
            "${outcomeDetailPath(outcomeId)}/knowledge/search",
            mobileJson.encodeToJsonElement(
                com.outcomego.mobile.core.HumanKnowledgeSearchRequest.serializer(),
                com.outcomego.mobile.core.HumanKnowledgeSearchRequest(text),
            ).jsonObject,
        ).jsonArray
        array.map { mobileJson.decodeFromJsonElement(com.outcomego.mobile.core.OutcomeKnowledgeReference.serializer(), it) }
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun readOutcomeKnowledge(outcomeId: String, reference: com.outcomego.mobile.core.OutcomeKnowledgeReference): Result<com.outcomego.mobile.core.OutcomeKnowledgeDocument> = runCatching {
        mobileJson.decodeFromJsonElement(
            com.outcomego.mobile.core.OutcomeKnowledgeDocument.serializer(),
            client.request(
                HttpMethod.POST,
                "${outcomeDetailPath(outcomeId)}/knowledge/read",
                mobileJson.encodeToJsonElement(
                    com.outcomego.mobile.core.HumanKnowledgeReadRequest.serializer(),
                    com.outcomego.mobile.core.HumanKnowledgeReadRequest(reference),
                ).jsonObject,
            ),
        )
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun submitRichAction(messageId: String, actionId: String, values: Map<String, String>): Result<Unit> =
        runCatching {
            val route = values["_richType"] ?: actionId
            val cleanValues = values - "_richType"
            val (path, body) = when (route.lowercase()) {
                "user-form", "submit" -> "user-form" to buildJsonObject {
                    put("action", "submit")
                    put("values", cleanValues.toJson())
                    put("saveToVault", false)
                }
                "secret", "secret-request" -> "secret" to buildJsonObject { put("value", cleanValues["value"] ?: ""); put("clientId", clientId()) }
                "computer-handoff" -> "computer-handoff" to buildJsonObject { put("action", actionId); put("clientId", clientId()) }
                "external-draft" -> "external-draft" to buildJsonObject { put("action", actionId); put("edits", cleanValues.toJson()) }
                "imessage-send" -> "imessage-send" to buildJsonObject { put("action", actionId) }
                "bot-template" -> "bot-template" to buildJsonObject { put("action", actionId); put("clientId", clientId()) }
                "widget-dismiss" -> "widget-dismiss" to buildJsonObject { put("clientId", clientId()) }
                else -> "widget-response" to buildJsonObject {
                    put("value", cleanValues["value"] ?: if (cleanValues.isEmpty()) actionId else cleanValues.toJson().toString())
                    put("clientId", clientId())
                }
            }
            val response = client.request(HttpMethod.POST, "/api/v0/channel-messages/${segment(messageId)}/$path", body)
            if (path == "secret" && response.containsKey("accepted")) {
                val accepted = response["accepted"]?.jsonPrimitive?.contentOrNull?.toBooleanStrictOrNull() == true
                val provided = (response["message"] as? JsonObject)
                    ?.get("metadata")
                    ?.let { it as? JsonObject }
                    ?.get("secretProvided")
                    ?.jsonPrimitive
                    ?.contentOrNull
                    ?.toBooleanStrictOrNull() == true
                if (!accepted && !provided) {
                    error("This value could not be saved. Enter it again to retry.")
                }
            }
        }.map { Unit }

    override suspend fun uploadAttachment(uri: String): Result<Attachment> = runCatching {
        client.upload("/api/v0/assets", uri).toAttachment()
    }

    override suspend fun downloadAttachment(attachmentId: String): Result<String> = runCatching {
        client.download("/api/v0/assets/${segment(attachmentId)}")
    }

    override suspend fun saveAttachment(attachmentId: String): Result<String> = runCatching {
        client.request(HttpMethod.POST, "/api/v0/assets/${segment(attachmentId)}/save").string("uri")
    }

    override suspend fun forwardAttachment(attachmentId: String, destinationId: String): Result<Unit> = runCatching {
        client.request(
            HttpMethod.POST,
            "/api/v0/assets/${segment(attachmentId)}/forward",
            buildJsonObject { put("destinationId", destinationId) },
        )
        Unit
    }

    override suspend fun mutateReaction(messageId: String, emoji: String): Result<List<Reaction>> = runCatching {
        val response = client.request(
            HttpMethod.POST,
            "/api/v0/channel-messages/${segment(messageId)}/reaction",
            buildJsonObject { put("emoji", emoji); put("clientId", clientId()) },
        )
        response.reactions()
    }

    override suspend fun mutateMessageAction(messageId: String, action: MessageAction): Result<Unit> = runCatching {
        submitRichAction(messageId, action.name.lowercase()).getOrThrow()
        Unit
    }

    override suspend fun listRoutines(ownerId: String): Result<List<Routine>> = runCatching {
        val owner = ownerId.ifBlank { firstBotId() }
        client.request(HttpMethod.GET, "/api/v0/bots/${segment(owner)}/routines").routineList()
    }

    override suspend fun saveRoutine(ownerId: String, routine: Routine): Result<Routine> = runCatching {
        val body = buildJsonObject {
            put("name", routine.name)
            put("prompt", routine.prompt)
            // Event and composite triggers are preserved server-side by leaving the schedule out.
            if (routine.scheduleEditable) put("schedule", routine.schedule.serverSchedule())
            put("enabled", routine.enabled)
            put("expectedRevision", routine.revision)
            put("clientId", clientId())
        }
        val owner = ownerId.ifBlank { firstBotId() }
        val path = if (routine.id.isBlank()) "/api/v0/bots/${segment(owner)}/routines" else "/api/v0/routines/${segment(routine.id)}"
        client.request(if (routine.id.isBlank()) HttpMethod.POST else HttpMethod.PATCH, path, body).routineValue()
    }

    override suspend fun setRoutineEnabled(routineId: String, enabled: Boolean, expectedRevision: Int): Result<Routine> = runCatching {
        client.request(
            HttpMethod.POST,
            "/api/v0/routines/${segment(routineId)}/${if (enabled) "resume" else "pause"}",
            buildJsonObject { put("expectedRevision", expectedRevision); put("clientId", clientId()) },
        ).routineValue()
    }

    override suspend fun runRoutine(routineId: String): Result<Unit> = runCatching {
        client.request(HttpMethod.POST, "/api/v0/routines/${segment(routineId)}/test", buildJsonObject { put("clientId", clientId()) })
        Unit
    }

    override suspend fun deleteRoutine(routineId: String, expectedRevision: Int): Result<Unit> = runCatching {
        client.request(
            HttpMethod.DELETE,
            "/api/v0/routines/${segment(routineId)}",
            buildJsonObject { put("expectedRevision", expectedRevision); put("clientId", clientId()) },
        )
        Unit
    }

    override suspend fun loadAccountMemory(): Result<AccountMemoryState> = runCatching {
        val bootstrap = client.request(HttpMethod.GET, "/api/v0/client-bootstrap")
        val sessionUser = runCatching { client.request(HttpMethod.GET, "/api/auth/get-session").objectAt("user") }.getOrDefault(JsonObject(emptyMap()))
        AccountMemoryState(
            profile = AccountProfile(
                displayName = sessionUser.string("name", "username", "email").ifBlank { "Account" },
                server = client.serverAddress ?: "Unavailable",
                connected = true,
                version = bootstrap.string("version", "serverVersion").ifBlank { "Unavailable" },
            ),
            memories = emptyList(),
        )
    }

    override suspend fun clearMemory(): Result<Unit> = runCatching {
        val botId = firstBotId()
        client.request(HttpMethod.DELETE, "/api/v0/bots/${segment(botId)}/memories")
        Unit
    }

    override suspend fun resetLocalData(): Result<Unit> = Result.success(Unit)

    override suspend fun signOut(): Result<Unit> = Result.success(Unit)

    override suspend fun loadSettings(): Result<AppSettings> = runCatching {
        val tzResponse = client.request(HttpMethod.GET, "/api/v0/time-zone")
        val detectedTimeZone = (tzResponse["detectedTimeZone"] as? JsonPrimitive)
            ?.takeUnless { it is JsonNull }?.contentOrNull?.takeIf { it.isNotBlank() }
        val overrideTimeZone = (tzResponse["overrideTimeZone"] as? JsonPrimitive)
            ?.takeUnless { it is JsonNull }?.contentOrNull?.takeIf { it.isNotBlank() }
        val timeZone = tzResponse.string("timeZone", "timezone")
            .ifBlank { overrideTimeZone ?: detectedTimeZone ?: java.util.TimeZone.getDefault().id.ifBlank { "UTC" } }
        val smartEnabled = client.request(HttpMethod.GET, "/api/v0/notification-preferences").boolean("smartEnabled", true)
        AppSettings(
            timeZone = timeZone,
            notifications = NotificationPreferences(smartEnabled, smartEnabled, smartEnabled),
            detectedTimeZone = detectedTimeZone,
            overrideTimeZone = overrideTimeZone,
        )
    }

    override suspend fun saveSettings(settings: AppSettings): Result<AppSettings> = runCatching {
        val detected = settings.detectedTimeZone?.takeIf { it.isNotBlank() }
            ?: java.util.TimeZone.getDefault().id.takeIf { it.isNotBlank() }
        val tzResponse = client.request(
            HttpMethod.PATCH,
            "/api/v0/time-zone",
            buildJsonObject {
                if (detected != null) put("detectedTimeZone", detected)
                put("overrideTimeZone", settings.overrideTimeZone?.takeIf { it.isNotBlank() }?.let(::JsonPrimitive) ?: JsonNull)
            },
        )
        client.request(HttpMethod.PATCH, "/api/v0/notification-preferences", buildJsonObject { put("smartEnabled", settings.notifications.messages || settings.notifications.mentions || settings.notifications.routineRuns) })
        val returnedTimeZone = tzResponse.string("timeZone", "timezone").ifBlank { settings.timeZone }
        val returnedDetected = (tzResponse["detectedTimeZone"] as? JsonPrimitive)
            ?.takeUnless { it is JsonNull }?.contentOrNull?.takeIf { it.isNotBlank() } ?: detected
        val hasOverrideKey = tzResponse.containsKey("overrideTimeZone")
        val returnedOverride = if (hasOverrideKey) {
            (tzResponse["overrideTimeZone"] as? JsonPrimitive)
                ?.takeUnless { it is JsonNull }?.contentOrNull?.takeIf { it.isNotBlank() }
        } else {
            settings.overrideTimeZone
        }
        settings.copy(
            timeZone = returnedTimeZone,
            detectedTimeZone = returnedDetected,
            overrideTimeZone = returnedOverride,
        )
    }

    override suspend fun listProviderConnections(): Result<List<ProviderConnection>> = runCatching {
        client.request(HttpMethod.GET, SERVER_SETTINGS_PATH).serverInferenceCatalog().providers
    }

    override suspend fun loadServerInferenceSettings(providerId: String?): Result<ServerInferenceCatalog> = runCatching {
        val path = if (providerId.isNullOrBlank()) SERVER_SETTINGS_PATH else "$SERVER_SETTINGS_PATH?provider=${segment(providerId)}"
        client.request(HttpMethod.GET, path).serverInferenceCatalog()
    }

    override suspend fun saveProvider(provider: ProviderConnection, apiKey: String?): Result<ProviderConnection> = runCatching {
        if (provider.authMode == AuthMode.OAuth && !provider.connected) {
            val started = client.request(HttpMethod.POST, "/api/v0/inference-providers/${segment(provider.id)}/auth-sessions", buildJsonObject { put("authType", "oauth") })
            provider.copy(
                authorizationUrl = started.string("authorizationUrl").ifBlank { null },
                authNotices = started.providerAuthNotices(),
            )
        } else if (!apiKey.isNullOrBlank()) {
            connectApiKey(provider.id, apiKey)
            provider
        } else {
            client.request(HttpMethod.PATCH, "/api/v0/server-settings/inference", provider.toJson())
            provider
        }
    }

    override suspend fun disconnectProvider(providerId: String): Result<Unit> = runCatching {
        client.request(HttpMethod.DELETE, "/api/v0/inference-providers/${segment(providerId)}")
        Unit
    }

    override suspend fun loadProviderPresets(): Result<List<ProviderPreset>> = runCatching {
        client.request(HttpMethod.GET, "/api/v0/inference-provider-presets").array("value").mapNotNull { it.jsonObjectOrNull()?.providerPreset() }
    }

    override suspend fun addProvider(preset: ProviderPreset?, name: String, baseUrl: String, protocol: ProviderProtocol, apiKey: String?): Result<String> = runCatching {
        val created = client.request(HttpMethod.POST, "/api/v0/inference-providers", buildJsonObject {
            preset?.let { put("presetId", it.id) }
            put("name", name)
            put("baseUrl", baseUrl)
            put("api", protocol.wire)
            if (apiKey == null) put("noAuth", true)
        })
        val id = created.string("providerId")
        require(id.isNotBlank()) { "The server did not return the new provider." }
        try {
            if (apiKey != null) connectApiKey(id, apiKey)
            id
        } catch (error: Throwable) {
            runCatching { client.request(HttpMethod.DELETE, "/api/v0/inference-custom-providers/${segment(id)}") }
            throw error
        }
    }

    override suspend fun removeProvider(providerId: String): Result<Unit> = runCatching {
        client.request(HttpMethod.DELETE, "/api/v0/inference-custom-providers/${segment(providerId)}")
        Unit
    }

    override suspend fun testInferenceModel(): Result<InferenceTestResult> = runCatching {
        val response = client.request(
            HttpMethod.POST,
            "/api/v0/server-settings/inference/test",
            JsonObject(emptyMap()),
        )
        if (response.boolean("ok")) {
            val latencyMs = (response["latencyMs"] as? JsonPrimitive)?.doubleOrNull ?: 0.0
            InferenceTestResult.Passed(latencyMs)
        } else {
            val err = response.string("error").ifBlank { "Model test failed." }
            InferenceTestResult.Failed(err)
        }
    }

    /** Starts an API-key sign-in, answers its key prompt and waits for the provider to accept or refuse the key. */
    private suspend fun connectApiKey(providerId: String, apiKey: String) {
        var session = client.request(HttpMethod.POST, "/api/v0/inference-providers/${segment(providerId)}/auth-sessions", buildJsonObject { put("authType", "api_key") })
        var waits = 0
        while (session.objectAt("prompt").string("id").isBlank() && !session.authFinished() && waits < 40) {
            delay(100)
            session = client.request(HttpMethod.GET, "/api/v0/inference-provider-auth-sessions/${segment(session.string("id"))}")
            waits++
        }
        val promptId = session.objectAt("prompt").string("id")
        require(promptId.isNotBlank()) { session.string("error").ifBlank { "The provider did not ask for a key." } }
        session = client.request(HttpMethod.POST, "/api/v0/inference-provider-auth-sessions/${segment(session.string("id"))}/respond", buildJsonObject { put("promptId", promptId); put("value", apiKey) })
        waits = 0
        while (!session.authFinished() && waits < 150) {
            delay(200)
            session = client.request(HttpMethod.GET, "/api/v0/inference-provider-auth-sessions/${segment(session.string("id"))}")
            waits++
        }
        require(session.string("status") == "connected") { session.string("error").ifBlank { "The provider didn't accept that key." } }
    }

    override suspend fun loadWebProviders(): Result<WebProvidersState> = runCatching {
        client.request(HttpMethod.GET, "/api/v0/server-settings/web-providers").webProviders()
    }

    override suspend fun saveWebProvider(tool: String, providerId: String, apiKey: String?, selected: Boolean): Result<WebProvidersState> = runCatching {
        val provider = buildJsonObject {
            if (selected) put("selected", providerId) else put("selected", JsonNull)
            if (apiKey != null) {
                if (apiKey.isEmpty()) put("apiKey", JsonNull) else put("apiKey", apiKey)
            }
        }
        client.request(HttpMethod.PATCH, "/api/v0/server-settings/web-providers", buildJsonObject { put(tool, buildJsonObject { put("selected", provider["selected"]!!); put("providers", buildJsonObject { put(providerId, provider) }) }) }).webProviders()
    }

    override suspend fun checkWebProvider(tool: String, providerId: String): Result<WebProviderCheck> = runCatching {
        client.request(HttpMethod.POST, "/api/v0/server-settings/web-providers/check", buildJsonObject { put("tool", tool); put("provider", providerId) }).webCheck()
    }

    override suspend fun loadImageGeneration(catalog: Boolean): Result<ImageGenerationSettings?> = runCatching {
        val path = if (catalog) IMAGE_GENERATION_SETTINGS_PATH else "$IMAGE_GENERATION_SETTINGS_PATH?catalog=false"
        try {
            client.request(HttpMethod.GET, path).imageGenerationSettings()
        } catch (error: OutcomeGoRequestException) {
            if (error.error.status == 404) null else throw error
        }
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun loadCalendarSettings(): Result<CalendarSettingsState?> = runCatching {
        // Newer servers say what they offer; an older one has no such route, and then only the feed list can tell.
        val capabilities = try {
            client.request(HttpMethod.GET, CALENDAR_CAPABILITIES_PATH)
        } catch (error: OutcomeGoRequestException) {
            if (error.error.status == 404) null else throw error
        }
        val syncAccounts = capabilities?.boolean("syncAccounts") == true
        if (capabilities != null && !capabilities.boolean("feeds", true) && !syncAccounts) return@runCatching null
        val subscriptions = try {
            client.request(HttpMethod.GET, CALENDAR_FEEDS_PATH).array("items").mapNotNull { it.jsonObjectOrNull()?.calendarSubscription() }
        } catch (error: OutcomeGoRequestException) {
            if (error.error.status == 404 && !syncAccounts) return@runCatching null
            if (error.error.status == 404) emptyList() else throw error
        }
        CalendarSettingsState(
            subscriptions,
            if (syncAccounts) client.request(HttpMethod.GET, CALENDAR_SYNC_ACCOUNTS_PATH).array("items").mapNotNull { it.jsonObjectOrNull()?.calendarSyncAccount() } else null,
        )
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun createCalendarSubscription(input: NewCalendarSubscription): Result<CreatedCalendarSubscription> = runCatching {
        val body = buildJsonObject {
            put("name", input.name)
            put("kinds", JsonArray(input.kinds.map(::JsonPrimitive)))
            put("includeLinks", input.includeLinks)
        }
        client.request(HttpMethod.POST, CALENDAR_FEEDS_PATH, body).createdCalendarSubscription()
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun rotateCalendarSubscription(id: String): Result<CreatedCalendarSubscription> = runCatching {
        client.request(HttpMethod.POST, "$CALENDAR_FEEDS_PATH/${segment(id)}/rotate").createdCalendarSubscription()
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun revokeCalendarSubscription(id: String): Result<Unit> = runCatching {
        client.request(HttpMethod.DELETE, "$CALENDAR_FEEDS_PATH/${segment(id)}")
        Unit
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun createCalendarSyncAccount(input: NewCalendarSyncAccount): Result<CreatedCalendarSyncAccount> = runCatching {
        val body = buildJsonObject {
            put("name", input.name)
            put("kinds", JsonArray(input.kinds.map(::JsonPrimitive)))
            put("includeTasks", input.includeTasks)
            put("writable", input.writable)
            put("includeLinks", input.includeLinks)
        }
        client.request(HttpMethod.POST, CALENDAR_SYNC_ACCOUNTS_PATH, body).createdCalendarSyncAccount()
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun setCalendarSyncAccountWritable(id: String, writable: Boolean): Result<CalendarSyncAccount> = runCatching {
        val body = buildJsonObject { put("writable", writable) }
        requireNotNull(client.request(HttpMethod.PATCH, "$CALENDAR_SYNC_ACCOUNTS_PATH/${segment(id)}", body).calendarSyncAccount())
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun rotateCalendarSyncAccount(id: String): Result<CreatedCalendarSyncAccount> = runCatching {
        client.request(HttpMethod.POST, "$CALENDAR_SYNC_ACCOUNTS_PATH/${segment(id)}/rotate").createdCalendarSyncAccount()
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun revokeCalendarSyncAccount(id: String): Result<Unit> = runCatching {
        client.request(HttpMethod.DELETE, "$CALENDAR_SYNC_ACCOUNTS_PATH/${segment(id)}")
        Unit
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun loadServerRelease(): Result<com.outcomego.platform.ServerRelease> = runCatching {
        client.request(HttpMethod.GET, "/api/v0/system/version").serverRelease()
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun loadServerUpdateStatus(): Result<com.outcomego.platform.ServerUpdateStatus> = runCatching {
        client.request(HttpMethod.GET, "/api/v0/system/update").serverUpdateStatus()
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun loadBusyBots(): Result<List<com.outcomego.platform.BusyBot>> = runCatching {
        client.request(HttpMethod.GET, "/api/v0/system/busy-bots").busyBots()
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun startServerUpdate(targetVersion: String): Result<com.outcomego.platform.ServerUpdateStatus> =
        runCatching {
            val body = buildJsonObject { put("targetVersion", targetVersion) }
            client.request(HttpMethod.POST, "/api/v0/system/update", body).serverUpdateStatus()
        }.onFailure { if (it is CancellationException) throw it }

    override suspend fun setServerUpdateChannel(channel: String): Result<String> = runCatching {
        val body = buildJsonObject { put("channel", channel) }
        val response = client.request(HttpMethod.PUT, "/api/v0/system/update-channel", body)
        response.nullableString("updateChannel")?.takeIf { it == "stable" || it == "beta" } ?: channel
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun stopBot(botId: String): Result<Unit> = runCatching {
        client.request(HttpMethod.POST, "/api/v0/bots/${segment(botId)}/stop")
        Unit
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun cancelRun(runId: String): Result<StopOutcome> = runCatching {
        stopOutcomeFrom(client.request(HttpMethod.POST, "/api/v0/runs/${segment(runId)}/cancel"))
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun stopChannelRound(
        channelId: String,
        expectedRunIds: List<String>,
    ): Result<StopOutcome> = runCatching {
        stopOutcomeFrom(
            client.request(
                HttpMethod.POST,
                "/api/v0/channels/${segment(channelId)}/round/stop",
                stopRoundBody(expectedRunIds),
            ),
        )
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun loadEnterpriseTokenUsage(
        fallbackSpaceId: String,
    ): Result<com.outcomego.mobile.core.PersonalEnterpriseTokenUsageView> = runCatching {
        val raw = client.request(HttpMethod.GET, "/api/workspace/token-usage")
        com.outcomego.mobile.core.sanitizePersonalEnterpriseTokenUsageView(raw, fallbackSpaceId)
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun loadPersonalTokenUsageDetails(
        period: com.outcomego.mobile.core.PersonalUsagePeriod,
        tzOffsetMinutes: Int,
    ): Result<com.outcomego.mobile.core.PersonalTokenUsageDetailsView> = runCatching {
        val path = "/api/workspace/token-usage/details?period=${period.wireValue}&tzOffsetMinutes=$tzOffsetMinutes"
        val raw = client.request(HttpMethod.GET, path)
        com.outcomego.mobile.core.parsePersonalTokenUsageDetailsView(raw)
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun loadEnterpriseDirectory(
        query: String?,
    ): Result<List<com.outcomego.mobile.core.EnterpriseDirectoryEntry>> = runCatching {
        val q = query?.trim()?.takeIf { it.isNotEmpty() }?.let { "?q=${URLEncoder.encode(it, "UTF-8")}" }.orEmpty()
        val raw = client.request(HttpMethod.GET, "/api/enterprise/collab/directory$q")
        raw.array("entries").mapNotNull { element ->
            val obj = element.jsonObjectOrNull() ?: return@mapNotNull null
            val userId = obj.string("userId")
            if (userId.isBlank()) return@mapNotNull null
            com.outcomego.mobile.core.sanitizeEnterpriseDirectoryEntry(
                com.outcomego.mobile.core.EnterpriseDirectoryEntry(
                    userId = userId,
                    displayName = obj.string("displayName").ifBlank { userId },
                    department = obj.nullableString("department"),
                    title = obj.nullableString("title"),
                    role = com.outcomego.mobile.core.EnterpriseMemberRole.fromWire(obj.nullableString("role")),
                    projectIds = obj.array("projectIds").mapNotNull { it.jsonPrimitive.contentOrNull },
                    delegatable = obj.boolean("delegatable", true),
                    controllableBot = false,
                ),
            )
        }
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun loadEnterpriseDelegations(): Result<List<com.outcomego.mobile.core.EnterpriseDelegationSummary>> = runCatching {
        val raw = client.request(HttpMethod.GET, "/api/enterprise/collab/delegations")
        raw.array("delegations").mapNotNull { it.jsonObjectOrNull()?.enterpriseDelegationSummary() }
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun decideEnterpriseDelegation(
        delegationId: String,
        decision: com.outcomego.mobile.core.EnterpriseDelegationDecisionKind,
        narrowedResources: List<String>,
        reason: String,
    ): Result<com.outcomego.mobile.core.EnterpriseDelegationSummary> = runCatching {
        val body = buildJsonObject {
            put("decision", decision.wireValue)
            if (decision == com.outcomego.mobile.core.EnterpriseDelegationDecisionKind.ACCEPT_NARROWED) {
                put("narrowedScope", buildJsonObject {
                    put("allowedResources", JsonArray(narrowedResources.map { JsonPrimitive(it) }))
                })
            }
            if (decision == com.outcomego.mobile.core.EnterpriseDelegationDecisionKind.REJECT && reason.isNotBlank()) {
                put("reason", reason.trim())
            }
        }
        client.request(HttpMethod.POST, "/api/enterprise/collab/delegations/${segment(delegationId)}/decision", body)
            .enterpriseDelegationSummary()
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun forwardEnterpriseDelegation(
        parent: com.outcomego.mobile.core.EnterpriseDelegationSummary,
        assigneeUserId: String,
        purpose: String,
        resources: List<String>,
    ): Result<com.outcomego.mobile.core.EnterpriseDelegationSummary> = runCatching {
        val targetId = parent.hubDelegationId.ifBlank { parent.id }
        val body = buildJsonObject {
            put("idempotencyKey", UUID.randomUUID().toString())
            put("parentDelegationId", targetId)
            put("originChain", buildJsonObject {
                put("originInitiatorUserId", parent.originInitiatorUserId)
                put("originOutcomeRef", parent.originOutcomeRef)
                put("parentDelegationId", targetId)
                put("originScopeCeiling", buildJsonObject {
                    parent.originScopeCeiling.projectId?.let { put("projectId", it) }
                    put("allowedResources", JsonArray(parent.originScopeCeiling.allowedResources.map { JsonPrimitive(it) }))
                })
            })
            put("assigneeUserId", assigneeUserId.trim())
            put("costCenterOrProject", parent.costCenterOrProject)
            put("purpose", purpose.trim())
            put("scope", buildJsonObject {
                parent.scope.projectId?.let { put("projectId", it) }
                put("allowedResources", JsonArray(resources.map { JsonPrimitive(it) }))
            })
            put("expectedDeliverable", parent.expectedDeliverable)
            put("acceptanceCriteria", JsonArray(listOf(buildJsonObject {
                put("statement", "Deliver within authorized origin scope")
                put("required", true)
            })))
            put("dueAt", Instant.now().plusSeconds(86_400L * 3).toString())
        }
        client.request(HttpMethod.POST, "/api/enterprise/collab/delegations/${segment(targetId)}/forward", body)
            .enterpriseDelegationSummary()
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun decideEnterpriseDelegationAcceptance(
        delegationId: String,
        decision: String,
        expectedAcceptanceLockVersion: Int,
        reworkInstructions: String,
    ): Result<com.outcomego.mobile.core.EnterpriseDelegationSummary> = runCatching {
        val body = buildJsonObject {
            put("decision", decision)
            put("expectedAcceptanceLockVersion", expectedAcceptanceLockVersion)
            if (decision == "request_rework" && reworkInstructions.isNotBlank()) {
                put("reworkInstructions", reworkInstructions.trim())
            }
        }
        client.request(HttpMethod.POST, "/api/enterprise/collab/delegations/${segment(delegationId)}/acceptance", body)
            .enterpriseDelegationSummary()
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun loadEnterpriseTemplateCatalog(): Result<List<com.outcomego.mobile.core.EnterpriseTemplateCatalogItem>> = runCatching {
        val raw = client.request(HttpMethod.GET, "/api/enterprise/templates/catalog")
        val list = raw.array("items").ifEmpty { raw.array("templates") }
        list.mapNotNull { it.jsonObjectOrNull()?.enterpriseTemplateCatalogItem() }
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun importEnterpriseBotTemplate(
        templateId: String,
        templateVersion: String,
    ): Result<String> = runCatching {
        val body = buildJsonObject {
            put("clientRequestId", UUID.randomUUID().toString())
            put("templateVersion", templateVersion)
        }
        val res = client.request(HttpMethod.POST, "/api/enterprise/templates/${segment(templateId)}/import-bot", body)
        res.string("botId")
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun instantiateEnterpriseOutcomeTemplate(
        templateId: String,
        templateVersion: String,
        draft: com.outcomego.mobile.core.EnterpriseWorkflowReauthDraft,
    ): Result<String> = runCatching {
        val body = buildJsonObject {
            put("clientRequestId", UUID.randomUUID().toString())
            put("templateVersion", templateVersion)
            put("reauthorization", buildJsonObject {
                put("ownerId", draft.ownerId)
                put("chargebackProjectId", draft.chargebackProjectId)
                put("environmentId", draft.environmentId)
                put("approvalConfirmed", draft.approvalConfirmed)
                put("roleAssignments", JsonArray(draft.roleAssignments.map { slot ->
                    buildJsonObject {
                        put("slotKey", slot.slotKey)
                        put("assigneeType", slot.assigneeType)
                        slot.botId?.let { put("botId", it) }
                        slot.userId?.let { put("userId", it) }
                    }
                }))
                put("pluginGrants", JsonArray(draft.pluginGrants.map { grant ->
                    buildJsonObject {
                        put("pluginId", grant.pluginId)
                        put("approved", grant.approved)
                    }
                }))
            })
        }
        val res = client.request(HttpMethod.POST, "/api/enterprise/templates/${segment(templateId)}/instantiate-outcome", body)
        res.string("outcomeId")
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun previewEnterpriseTemplateExport(
        sourceType: String,
        sourceId: String,
    ): Result<EnterpriseTemplateExportPreviewSummary> = runCatching {
        val body = buildJsonObject {
            put("sourceType", sourceType)
            put("sourceId", sourceId.trim())
        }
        val res = client.request(HttpMethod.POST, "/api/enterprise/templates/export-preview", body)
        val report = res.objectAt("sanitizationReport")
        EnterpriseTemplateExportPreviewSummary(
            canSubmit = res.boolean("canSubmit"),
            strippedFields = report.array("strippedFields").mapNotNull { it.jsonPrimitive.contentOrNull },
            blockers = report.array("blockers").mapNotNull { elem ->
                val obj = elem.jsonObjectOrNull() ?: return@mapNotNull null
                "${obj.string("fieldPath")}: ${obj.string("message")}".trim(':', ' ')
            },
            warnings = report.array("warnings").mapNotNull { elem ->
                val obj = elem.jsonObjectOrNull() ?: return@mapNotNull null
                "${obj.string("fieldPath")}: ${obj.string("message")}".trim(':', ' ')
            },
        )
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun cancelRun(runId: String): Result<StopOutcome> = runCatching {
        stopOutcomeFrom(client.request(HttpMethod.POST, "/api/v0/runs/${segment(runId)}/cancel"))
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun stopChannelRound(
        channelId: String,
        expectedRunIds: List<String>,
    ): Result<StopOutcome> = runCatching {
        stopOutcomeFrom(
            client.request(
                HttpMethod.POST,
                "/api/v0/channels/${segment(channelId)}/round/stop",
                stopRoundBody(expectedRunIds),
            ),
        )
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun saveImageGeneration(settings: ImageGenerationSettings): Result<ImageGenerationSettings> = runCatching {
        val body = buildJsonObject {
            put("model", settings.model?.json() ?: JsonNull)
            put("editModel", settings.editModel?.json() ?: JsonNull)
            put("maxCallsPerTurn", settings.maxCallsPerTurn?.let { JsonPrimitive(it) } ?: JsonNull)
        }
        client.request(HttpMethod.PUT, IMAGE_GENERATION_SETTINGS_PATH, body).imageGenerationSettings()
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun testImageGeneration(model: ImageModelRef, mode: ImageTestMode): Result<ImageTestResult> = runCatching {
        val body = buildJsonObject {
            put("providerId", model.providerId)
            put("modelId", model.modelId)
            put("mode", mode.wireValue)
        }
        val result = client.request(HttpMethod.POST, "$IMAGE_GENERATION_SETTINGS_PATH/test", body)
        ImageTestResult(result.boolean("ok"), result.string("message"), result.int("durationMs"))
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun loadVoiceSettings(): Result<VoiceSettings> = runCatching {
        client.request(HttpMethod.GET, "/api/v0/server-settings/voice").voiceSettings()
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun saveVoiceSettings(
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
        geminiApiKey: String?,
        removeGeminiKey: Boolean,
    ): Result<VoiceSettings> = runCatching {
        val body = buildJsonObject {
            put("enabled", settings.enabled)
            put("defaultProvider", settings.defaultProvider)
            put("volcengineBaseUrl", settings.volcengine.baseUrl.orEmpty())
            put("volcengineSttUrl", settings.volcengine.sttUrl.orEmpty())
            put("volcengineTtsUrl", settings.volcengine.ttsUrl.orEmpty())
            put("volcengineSttResourceId", settings.volcengine.sttResourceId.orEmpty())
            put("volcengineTtsResourceId", settings.volcengine.ttsResourceId.orEmpty())
            put("deepgramBaseUrl", settings.deepgram.baseUrl.orEmpty())
            put("sttModel", settings.sttModel)
            put("ttsModel", settings.ttsModel)
            put("voice", settings.voice)
            put("language", settings.language)
            put("narrationModel", settings.narrationModel)
            if (removeVolcengineKey) put("volcengineApiKey", JsonNull)
            else if (!volcengineApiKey.isNullOrBlank()) put("volcengineApiKey", volcengineApiKey)
            if (removeDeepgramKey) put("deepgramApiKey", JsonNull)
            else if (!deepgramApiKey.isNullOrBlank()) put("deepgramApiKey", deepgramApiKey)
            if (settings.capabilities != null) {
                if (settings.gemini != null) {
                    if (removeGeminiKey) put("geminiApiKey", JsonNull)
                    else if (!geminiApiKey.isNullOrBlank()) put("geminiApiKey", geminiApiKey.trim())
                }
                settings.interaction?.let { interaction ->
                    put("interaction", buildJsonObject {
                        put("endSilenceMs", interaction.endSilenceMs)
                        put("vad", interaction.vad)
                        put("allowInterrupt", interaction.allowInterrupt)
                        put("recoverNoise", interaction.recoverNoise)
                    })
                }
                if (clearRouting) {
                    put("routing", JsonNull)
                } else {
                    settings.routing?.let { routing ->
                        put("routing", buildJsonObject {
                            put("localOnly", routing.localOnly)
                            put("retention", routing.retention)
                            put("stt", buildStageRouteJson(
                                stage = routing.stt,
                                isTts = false,
                                apiKey = compatibleSttApiKey,
                                removeKey = removeCompatibleSttKey,
                            ))
                            put("tts", buildStageRouteJson(
                                stage = routing.tts,
                                isTts = true,
                                apiKey = compatibleTtsApiKey,
                                removeKey = removeCompatibleTtsKey,
                            ))
                        })
                    }
                }
            }
        }
        client.request(HttpMethod.PUT, "/api/v0/server-settings/voice", body).voiceSettings()
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun checkVoice(stage: String, preview: Boolean): Result<VoiceCheckOutcome> = runCatching {
        val body = buildJsonObject {
            put("stage", stage)
            if (preview) put("preview", true)
        }
        if (!preview) {
            val response = client.request(HttpMethod.POST, "/api/v0/server-settings/voice/check", body)
            VoiceCheckOutcome.Status(mobileJson.decodeFromJsonElement(com.outcomego.mobile.core.VoiceCheckResult.serializer(), response))
        } else {
            val response = client.requestBinary(HttpMethod.POST, "/api/v0/server-settings/voice/check", body)
            val contentType = response.contentType.orEmpty()
            if (response.status in 200..299 && contentType.contains("audio/", ignoreCase = true)) {
                VoiceCheckOutcome.PreviewAudio(
                    wavBytes = response.bodyBytes,
                    result = com.outcomego.mobile.core.VoiceCheckResult(
                        stage = stage,
                        ok = true,
                        latencyMs = 0,
                        code = "ok",
                    ),
                )
            } else {
                val text = response.bodyBytes.toString(Charsets.UTF_8)
                val parsed = runCatching { mobileJson.parseToJsonElement(text).jsonObject }.getOrNull()
                if (response.status in 200..299 && parsed != null) {
                    VoiceCheckOutcome.Status(
                        mobileJson.decodeFromJsonElement(com.outcomego.mobile.core.VoiceCheckResult.serializer(), parsed),
                    )
                } else {
                    val message = parsed?.string("message", "error")?.takeIf(String::isNotBlank)
                        ?: "Voice check failed (${response.status})"
                    error(message)
                }
            }
        }
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun getVoiceLocalModels(): Result<com.outcomego.mobile.core.VoiceLocalModelsView?> = runCatching {
        try {
            mobileJson.decodeFromJsonElement(
                com.outcomego.mobile.core.VoiceLocalModelsView.serializer(),
                client.request(HttpMethod.GET, "/api/v0/server-settings/voice/models"),
            )
        } catch (error: OutcomeGoRequestException) {
            if (error.error.status == 404) null else throw error
        }
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun voiceLocalModelAction(modelId: String, action: String): Result<JsonObject> = runCatching {
        client.request(
            HttpMethod.POST,
            "/api/v0/server-settings/voice/models/actions",
            buildJsonObject {
                put("modelId", modelId)
                put("action", action)
            },
        )
    }.onFailure { if (it is CancellationException) throw it }

    override suspend fun listPlugins(): Result<List<Plugin>> = runCatching {
        client.request(HttpMethod.GET, "/api/v0/plugins").pluginList()
    }

    override suspend fun installPlugin(pluginId: String): Result<Plugin> = runCatching {
        client.request(HttpMethod.POST, "/api/v0/plugins/install", buildJsonObject { put("pluginKey", pluginId) })
        listPlugins().getOrThrow().first { it.id == pluginId }
    }

    override suspend fun updatePlugin(pluginId: String): Result<Plugin> = runCatching {
        val packageView = client.request(HttpMethod.GET, "/api/v0/plugins/${segment(pluginId)}/package")
        val digest = packageView.string("digest", "packageDigest")
        require(digest.isNotBlank()) { "The server did not provide a plugin package digest" }
        client.request(HttpMethod.POST, "/api/v0/plugins/${segment(pluginId)}/update", buildJsonObject { put("digest", digest) })
        listPlugins().getOrThrow().first { it.id == pluginId }
    }

    override suspend fun rollbackPlugin(pluginId: String): Result<Plugin> = runCatching {
        client.request(HttpMethod.POST, "/api/v0/plugins/${segment(pluginId)}/rollback")
        listPlugins().getOrThrow().first { it.id == pluginId }
    }

    override suspend fun authorizePlugin(pluginId: String): Result<Plugin> = runCatching {
        val started = client.request(HttpMethod.POST, "/api/v0/plugin-connections/${segment(pluginId)}/authenticate", buildJsonObject { put("force", false) })
        val authorizationUrl = started.string("authorizationUrl")
        listPlugins().getOrThrow().firstOrNull { it.connectionId == pluginId }?.copy(
            authorizationUrl = authorizationUrl.ifBlank { null },
            authorizationState = authorizationUrl.takeIf(String::isNotBlank)?.let(::oauthState),
        ) ?: error("The server did not return the OAuth connection")
    }

    override suspend fun cancelPluginAuthorization(pluginId: String, state: String, redirectUrl: String?): Result<Unit> = runCatching {
        client.request(
            HttpMethod.POST,
            "/api/v0/plugin-connections/${segment(pluginId)}/authenticate/cancel",
            buildJsonObject {
                put("state", state)
                if (!redirectUrl.isNullOrBlank()) put("redirectUrl", redirectUrl)
            },
        )
        Unit
    }

    override suspend fun completePluginAuthorization(pluginId: String, callbackUrl: String): Result<Unit> = runCatching {
        client.request(HttpMethod.POST, "/api/v0/plugin-connections/${segment(pluginId)}/authenticate/manual", buildJsonObject { put("callbackUrl", callbackUrl) })
        Unit
    }

    override suspend fun testPluginTool(pluginId: String, toolName: String, input: String): Result<String> = runCatching {
        client.request(HttpMethod.POST, "/api/v0/plugin-connections/${segment(pluginId)}/test", buildJsonObject { put("toolName", toolName); put("arguments", runCatching { mobileJson.parseToJsonElement(input) }.getOrDefault(JsonPrimitive(input))) }).string("result")
    }

    override suspend fun configurePlugin(pluginId: String, configuration: JsonObject): Result<Plugin> = runCatching {
        client.request(HttpMethod.PUT, "/api/v0/plugin-connections/${segment(pluginId)}/configuration", configuration)
        listPlugins().getOrThrow().first { (it.connectionId ?: it.id) == pluginId }
    }

    override suspend fun loadChannelLibrary(channelId: String, before: String?): Result<ChannelLibraryPage> = runCatching {
        val cursor = before?.takeIf { it.isNotBlank() }?.let {
            "?before=${URLEncoder.encode(it, Charsets.UTF_8.name())}"
        }.orEmpty()
        client.request(
            HttpMethod.GET,
            "/api/v0/channels/${segment(channelId)}/library$cursor",
        ).toChannelLibraryPage()
    }

    private fun clientId() = "android-${System.currentTimeMillis()}"

    private suspend fun firstBotId(): String = client.request(HttpMethod.GET, "/api/v0/client-bootstrap")
        .array("bots").firstOrNull()?.jsonObjectOrNull()?.string("id")
        ?.takeIf(String::isNotBlank) ?: error("No bot is available for this operation")

    private companion object {
        fun segment(value: String) = URLEncoder.encode(value, Charsets.UTF_8.name()).replace("+", "%20")
    }
}

private fun Map<String, String>.toJson() = buildJsonObject { forEach { (key, value) -> put(key, value) } }

private fun ProviderConnection.toJson() = buildJsonObject {
    put("providerId", id)
    put("modelId", selectedModel.orEmpty())
    put("reasoning", selectedReasoning?.takeIf { it.isNotBlank() } ?: "medium")
}

private fun AppSettings.toJson() = buildJsonObject {
    put("appearance", appearance.name.lowercase())
    put("accent", accent.name.lowercase())
    put("language", language.localeTag)
    put("timeZone", timeZone)
    put("haptics", haptics)
    put("notifications", buildJsonObject {
        put("messages", notifications.messages)
        put("mentions", notifications.mentions)
        put("routineRuns", notifications.routineRuns)
    })
}

private fun JsonObject.routineList(): List<Routine> = array("routines").ifEmpty { array("value") }.mapNotNull { it.jsonObjectOrNull()?.toRoutine() }
private fun JsonObject.routineValue(): Routine = (this["routine"]?.jsonObjectOrNull() ?: this).toRoutine()
private fun JsonObject.pluginList(): List<Plugin> = array("installs").flatMap { element ->
    val install = element.jsonObjectOrNull() ?: return@flatMap emptyList()
    val connections = install.array("connections").mapNotNull { it.jsonObjectOrNull() }
    if (connections.isEmpty()) listOf(install.toPlugin()) else connections.map { install.toPlugin(it) }
}.ifEmpty { array("plugins").mapNotNull { it.jsonObjectOrNull()?.toPlugin() } }
private fun JsonObject.pluginValue(): Plugin = (this["plugin"]?.jsonObjectOrNull() ?: this).toPlugin()

private fun JsonObject.toRoutine(): Routine {
    val timeZone = string("timezone", "timeZone").ifBlank { "UTC" }
    val execution = objectAt("latestExecution")
    val trigger = this["trigger"]?.jsonObjectOrNull()
    val eventTriggers = trigger.eventTriggers()
    val schedules = (this["schedules"] as? JsonArray).orEmpty().mapNotNull { it.jsonPrimitive.contentOrNull }
    val isEventKind = string("scheduleKind") == "event"
    // Only a single cron/interval schedule round-trips through the simple editor.
    val editable = !isEventKind && schedules.size <= 1 && trigger?.string("type") != "group"
    val primary = string("schedule")
    val cronSchedules = if (isEventKind) emptyList() else schedules.ifEmpty { listOf(primary) }.map { parseSchedule(it, timeZone) }
    return Routine(
        id = string("id"),
        name = string("name"),
        prompt = string("prompt"),
        schedule = cronSchedules.firstOrNull() ?: RoutineSchedule(timeZone = timeZone),
        enabled = boolean("enabled", true),
        revision = int("revision"),
        nextRunAt = string("nextRunAt").ifBlank { null },
        executions = if (execution.isEmpty()) emptyList() else listOf(RoutineExecution(execution.string("id"), execution.string("status"), execution.string("createdAt"))),
        schedules = cronSchedules,
        eventTriggers = eventTriggers,
        scheduleEditable = editable,
    )
}

/** Non-cron listeners of a trigger, with groups flattened. */
private fun JsonObject?.eventTriggers(): List<RoutineEventTrigger> {
    val trigger = this ?: return emptyList()
    return when (val type = trigger.string("type")) {
        "", "cron" -> emptyList()
        "group" -> (trigger["listeners"] as? JsonArray).orEmpty().flatMap { it.jsonObjectOrNull().eventTriggers() }
        "email" -> listOf(RoutineEventTrigger(type, trigger.string("inbox"), (trigger["from"] as? JsonArray).orEmpty().mapNotNull { it.jsonPrimitive.contentOrNull }.joinToString(", ")))
        "slack" -> {
            val match = trigger.objectAt("match")
            listOf(RoutineEventTrigger(type, match.string("kind"), match.string("keyword")))
        }
        "github", "origin" -> listOf(RoutineEventTrigger(type, trigger.string("repo")))
        else -> listOf(RoutineEventTrigger(type))
    }
}

private fun RoutineSchedule.serverSchedule(): String {
    val minutes = timeMinutes.coerceIn(0, 23 * 60 + 59)
    val minute = minutes % 60
    val hour = minutes / 60
    return when (frequency) {
        RoutineSchedule.Frequency.Hourly -> "%d * * * *".format(minute)
        RoutineSchedule.Frequency.Daily -> "%d %d * * *".format(minute, hour)
        RoutineSchedule.Frequency.Weekdays -> "%d %d * * 1-5".format(minute, hour)
        RoutineSchedule.Frequency.Weekly -> "%d %d * * %d".format(minute, hour, dayOfWeek.coerceIn(1, 7))
        RoutineSchedule.Frequency.Monthly -> "%d %d %d * *".format(minute, hour, dayOfMonth.coerceIn(1, 31))
        RoutineSchedule.Frequency.Interval -> "@every ${intervalAmount.coerceAtLeast(1)}${intervalUnit.name.first().lowercaseChar()}"
    }
}

private fun parseSchedule(value: String, timeZone: String): RoutineSchedule {
    var expr = value.trim()
    var resolvedZone = timeZone
    val tzMatch = Regex("^(?:CRON_TZ|TZ)=(\\S+)\\s+(.+)$").find(expr)
    if (tzMatch != null) {
        if (tzMatch.groupValues[1].isNotBlank()) resolvedZone = tzMatch.groupValues[1]
        expr = tzMatch.groupValues[2].trim()
    }
    if (expr.startsWith("@every")) {
        val match = Regex("@every\\s+(\\d+)\\s*([mhdw])").find(expr)
        if (match != null) {
            val unit = when (match.groupValues[2]) {
                "m" -> RoutineSchedule.IntervalUnit.Minutes
                "h" -> RoutineSchedule.IntervalUnit.Hours
                "w" -> RoutineSchedule.IntervalUnit.Weeks
                else -> RoutineSchedule.IntervalUnit.Days
            }
            return RoutineSchedule(RoutineSchedule.Frequency.Interval, intervalAmount = match.groupValues[1].toInt(), intervalUnit = unit, timeZone = resolvedZone)
        }
    }
    val fields = expr.split(Regex("\\s+"))
    val minute = fields.getOrNull(0)?.toIntOrNull()
    val hour = fields.getOrNull(1)?.toIntOrNull()
    if (fields.size == 5 && minute != null && fields[1] == "*") {
        return RoutineSchedule(RoutineSchedule.Frequency.Hourly, timeMinutes = minute, timeZone = resolvedZone)
    }
    if (fields.size == 5 && minute != null && hour != null) {
        val frequency = when {
            fields[4] == "1-5" -> RoutineSchedule.Frequency.Weekdays
            fields[4] != "*" -> RoutineSchedule.Frequency.Weekly
            fields[2] != "*" -> RoutineSchedule.Frequency.Monthly
            else -> RoutineSchedule.Frequency.Daily
        }
        return RoutineSchedule(frequency, hour * 60 + minute, resolvedZone, fields[4].toIntOrNull() ?: 1, fields[2].toIntOrNull() ?: 1)
    }
    return RoutineSchedule(timeZone = resolvedZone)
}

private fun JsonObject.toMemory() = MemoryItem(string("id"), string("title", "name"), string("content", "text"), string("updatedAt"))
private fun JsonObject.toPlugin(connection: JsonObject? = null): Plugin {
    val source = connection ?: this
    val pluginKey = string("pluginKey").ifBlank { string("key", "id") }
    val authorizationUrl = source.string("authorizationUrl").ifBlank { null }
    return Plugin(
        id = pluginKey,
        name = source.string("name").ifBlank { string("name") },
        description = string("description"),
        installedVersion = string("installedVersion", "version").ifBlank { null },
        latestVersion = string("latestVersion").ifBlank { null },
        requiresOAuth = source.string("auth") == "oauth" || boolean("requiresOAuth"),
        configured = source.boolean("configured") || boolean("configured"),
        busy = source.boolean("busy"),
        error = source.string("error").ifBlank { null },
        pluginKey = pluginKey,
        connectionId = source.string("id").ifBlank { null },
        authorizationUrl = authorizationUrl,
        authorizationState = authorizationUrl?.let(::oauthState),
        authorizationRedirectUrl = source.string("oauthRedirectUrl").ifBlank { null },
        oauthCallbackMode = source.string("oauthCallbackMode").ifBlank { null },
        setupPhase = source.string("setupPhase").ifBlank { null },
    )
}
private fun JsonObject.toAttachment() = Attachment(
    id = string("id", "assetId"),
    name = string("name", "fileName"),
    mimeType = string("mimeType"),
    sizeBytes = long("sizeBytes", "byteSize"),
    localUri = string("uri").ifBlank { null },
    kind = string("kind").ifBlank { "file" },
    width = nullableInt("width")?.takeIf { it > 0 },
    height = nullableInt("height")?.takeIf { it > 0 },
    alt = string("alt").ifBlank { null },
)

private fun JsonObject.toChannelLibraryItem(): ChannelLibraryItem? {
    val itemId = string("id").takeIf { it.isNotBlank() } ?: return null
    val attachmentObj = this["attachment"]?.jsonObjectOrNull() ?: return null
    val attachment = attachmentObj.toAttachment()
    if (attachment.id.isBlank()) return null
    return ChannelLibraryItem(
        id = itemId,
        messageId = string("messageId"),
        attachment = attachment,
        createdAt = string("createdAt"),
    )
}

private fun JsonObject.toChannelLibraryPage() = ChannelLibraryPage(
    items = array("items").mapNotNull { it.jsonObjectOrNull()?.toChannelLibraryItem() },
    nextCursor = nullableString("nextCursor"),
)

private fun oauthState(url: String): String? = runCatching {
    URI(url).rawQuery.orEmpty()
        .split('&')
        .asSequence()
        .map { it.split('=', limit = 2) }
        .firstOrNull { it.firstOrNull() == "state" }
        ?.getOrNull(1)
        ?.let { URLDecoder.decode(it, "UTF-8") }
}.getOrNull()

private fun JsonObject.serverInferenceCatalog(): ServerInferenceCatalog {
    val inferenceObj = objectAt("inference")
    val inference = InferenceModelSelection(
        providerId = inferenceObj.string("providerId"),
        modelId = inferenceObj.string("modelId"),
        reasoning = inferenceObj.string("reasoning").ifBlank { null },
    )
    val modelProviderId = string("modelProviderId").ifBlank { inference.providerId }
    val topModels = array("models").mapNotNull { element ->
        val entry = element.jsonObjectOrNull() ?: return@mapNotNull null
        val id = entry.string("modelId", "id")
        if (id.isBlank()) return@mapNotNull null
        InferenceModelOption(
            providerId = entry.string("providerId").ifBlank { modelProviderId },
            modelId = id,
            name = entry.string("name").ifBlank { id },
            reasoning = entry.boolean("reasoning"),
            reasoningLevels = entry.array("reasoningLevels").mapNotNull { level ->
                level.jsonObjectOrNull()?.string("id", "name") ?: level.jsonPrimitive.contentOrNull
            },
            defaultReasoningLevel = entry.string("defaultReasoningLevel").ifBlank { "off" },
            recommended = entry.boolean("recommended"),
        )
    }
    val providers = array("providers").mapNotNull { element ->
        val row = element.jsonObjectOrNull() ?: return@mapNotNull null
        val id = row.string("id", "providerId")
        val rowModels = row.array("models").mapNotNull { model ->
            model.jsonObjectOrNull()?.string("modelId", "id", "name") ?: model.jsonPrimitive.contentOrNull
        }
        val providerTopModels = topModels.filter { it.providerId == id }
        val models = if (rowModels.isNotEmpty()) rowModels else providerTopModels.map { it.modelId }
        val selectedModel = row.string("modelId", "model", "selectedModel").ifBlank {
            if (inference.providerId == id) inference.modelId.ifBlank { null } else null
        }
        val matchedModel = providerTopModels.firstOrNull { it.modelId == selectedModel } ?: providerTopModels.firstOrNull()
        val rowReasoning = row.array("reasoningLevels").mapNotNull { level ->
            level.jsonObjectOrNull()?.string("id", "name") ?: level.jsonPrimitive.contentOrNull
        }
        val reasoning = if (rowReasoning.isNotEmpty()) rowReasoning else matchedModel?.reasoningLevels.orEmpty()
        val selectedReasoning = row.string("reasoning", "selectedReasoning").ifBlank {
            if (inference.providerId == id) inference.reasoning else matchedModel?.defaultReasoningLevel
        }
        val authType = row.string("authType").ifBlank {
            row.array("authMethods").firstOrNull()?.jsonObjectOrNull()?.string("type").orEmpty()
        }
        ProviderConnection(
            id = id,
            name = row.string("name"),
            connected = row.boolean("connected"),
            authMode = if (authType == "oauth") AuthMode.OAuth else AuthMode.ApiKey,
            apiKeySaved = row.boolean("apiKeySaved") || (row.boolean("connected") && authType == "api_key"),
            models = models,
            selectedModel = selectedModel,
            reasoningLevels = reasoning,
            selectedReasoning = selectedReasoning,
            error = row.string("error").ifBlank { null },
            authorizationUrl = row.string("authorizationUrl").ifBlank { null },
            custom = row.boolean("custom"),
            icon = row.string("icon").ifBlank { null },
            poweredBy = row.string("poweredBy").ifBlank { null },
            authSource = row.string("authSource").ifBlank { null },
            modelStatus = row.string("modelStatus").ifBlank { null },
            modelMessage = row.string("modelMessage").ifBlank { null },
        )
    }
    return ServerInferenceCatalog(
        inference = inference,
        providers = providers,
        models = topModels,
        modelProviderId = modelProviderId,
    )
}

private fun JsonObject.authFinished(): Boolean = string("status") in setOf("connected", "failed", "cancelled")

private fun JsonObject.providerAuthNotices(): List<ProviderAuthNotice> =
    array("notices").mapNotNull { element ->
        val entry = element.jsonObjectOrNull() ?: return@mapNotNull null
        val message = entry.string("message").trim()
        if (message.isBlank()) return@mapNotNull null
        val links = entry.array("links").mapNotNull { linkEl ->
            val link = linkEl.jsonObjectOrNull() ?: return@mapNotNull null
            val url = link.string("url").trim()
            if (!url.startsWith("https://")) return@mapNotNull null
            ProviderAuthLink(label = link.string("label").ifBlank { url }, url = url)
        }
        ProviderAuthNotice(message = message, links = links)
    }

private fun JsonObject.providerPreset(): ProviderPreset? {
    val id = string("id")
    if (id.isBlank()) return null
    val endpoints = objectAt("endpoints").mapNotNull { (api, url) -> url.jsonPrimitive.contentOrNull?.let { api to it } }.toMap()
    return ProviderPreset(id, string("name").ifBlank { id }, string("group"), endpoints, string("keysUrl").ifBlank { null }, boolean("noKey"), boolean("keyOptional"), string("note").ifBlank { null }, string("icon").ifBlank { null })
}

private const val CALENDAR_CAPABILITIES_PATH = "/api/calendar/capabilities"
private const val CALENDAR_FEEDS_PATH = "/api/calendar/feeds"
private const val CALENDAR_SYNC_ACCOUNTS_PATH = "/api/calendar/sync-accounts"

private fun JsonObject.stringList(name: String): List<String> = array(name).mapNotNull { (it as? JsonPrimitive)?.contentOrNull }

private fun JsonObject.calendarSubscription() = CalendarSubscription(
    id = string("id"), name = string("name"), kinds = stringList("kinds"),
    includeLinks = boolean("includeLinks"), lastUsedAt = nullableString("lastUsedAt"),
)

private fun JsonObject.calendarSyncAccount() = CalendarSyncAccount(
    id = string("id"), name = string("name"), kinds = stringList("kinds"), includeTasks = boolean("includeTasks"),
    writable = boolean("writable"), includeLinks = boolean("includeLinks"), lastUsedAt = nullableString("lastUsedAt"),
)

private fun JsonObject.createdCalendarSubscription() = CreatedCalendarSubscription(calendarSubscription(), string("url"))

private fun JsonObject.createdCalendarSyncAccount() = CreatedCalendarSyncAccount(
    calendarSyncAccount(), string("serverUrl"), string("username"), string("password"), boolean("insecureTransport"),
)

private fun JsonObject.webProviders(): WebProvidersState = WebProvidersState(webTool("search"), webTool("fetch"))
private fun JsonObject.webTool(name: String): List<WebProvider> {
    val tool = this[name]?.jsonObjectOrNull() ?: return emptyList()
    val selected = tool.string("selected")
    return tool["providers"]?.jsonObjectOrNull()?.map { (id, element) ->
        val state = element.jsonObjectOrNull() ?: JsonObject(emptyMap())
        WebProvider(id, id, state.string("description"), state.boolean("needsKey"), state.boolean("secretSaved"), state.boolean("ready"), id == selected, state["check"]?.jsonObjectOrNull()?.let { it.webCheck() })
    } ?: emptyList()
}

private fun JsonObject.webCheck() = WebProviderCheck(boolean("passed"), string("message"), string("checkedAt").ifBlank { null })

private fun ImageModelRef.json() = buildJsonObject {
    put("providerId", providerId)
    put("modelId", modelId)
}

private fun JsonObject.imageGenerationSettings(): ImageGenerationSettings {
    fun model(name: String) = this[name]?.jsonObjectOrNull()?.let {
        ImageModelRef(it.string("providerId"), it.string("modelId"))
    }
    return ImageGenerationSettings(
        model = model("model"),
        editModel = model("editModel"),
        effectiveEditModel = model("effectiveEditModel"),
        maxCallsPerTurn = nullableInt("maxCallsPerTurn"),
        providers = array("providers").mapNotNull { value ->
            val provider = value.jsonObjectOrNull() ?: return@mapNotNull null
            ImageProvider(
                provider.string("providerId"),
                provider.string("name"),
                provider.array("models").mapNotNull models@{ candidate ->
                    val entry = candidate.jsonObjectOrNull() ?: return@models null
                    ImageModel(
                        entry.string("modelId"), entry.string("name"),
                        entry.nullableString("textToImage")?.toBooleanStrictOrNull(),
                        entry.nullableString("editing")?.toBooleanStrictOrNull(),
                        entry.nullableInt("maxInputImages"),
                    )
                },
                provider.nullableString("message"),
            )
        },
        catalogError = nullableString("catalogError"),
    )
}

private fun buildStageRouteJson(
    stage: com.outcomego.mobile.core.VoiceStageRouteView,
    isTts: Boolean,
    apiKey: String?,
    removeKey: Boolean,
): JsonObject = buildJsonObject {
    put("kind", stage.kind)
    if (stage.kind == "compatible") {
        put("baseUrl", stage.baseUrl.orEmpty())
        if (removeKey) put("apiKey", JsonNull)
        else if (!apiKey.isNullOrBlank()) put("apiKey", apiKey)
    }
    put("model", stage.model)
    if (isTts) {
        stage.voice?.let { put("voice", it) }
        if (stage.kind == "compatible") {
            put("format", stage.format?.takeIf { it == "pcm" || it == "wav" } ?: "pcm")
        }
    }
    put("language", stage.language)
}

private fun JsonObject.voiceSettings(): VoiceSettings {
    val providersObj = this["providers"]?.jsonObjectOrNull()
    fun provider(name: String): VoiceProviderSettings {
        val raw = providersObj?.get(name)?.jsonObjectOrNull() ?: objectAt(name)
        return VoiceProviderSettings(
            configured = raw.boolean("configured"),
            stt = raw.boolean("stt"),
            tts = raw.boolean("tts"),
            baseUrl = raw.string("baseUrl").ifBlank { null },
            sttUrl = raw.string("sttUrl").ifBlank { null },
            ttsUrl = raw.string("ttsUrl").ifBlank { null },
            sttResourceId = raw.string("sttResourceId").ifBlank { null },
            ttsResourceId = raw.string("ttsResourceId").ifBlank { null },
            apiKeySuffix = raw.string("apiKeySuffix").ifBlank { null },
        )
    }
    val capabilities = this["capabilities"]?.jsonObjectOrNull()?.let {
        runCatching { mobileJson.decodeFromJsonElement(com.outcomego.mobile.core.VoiceCapabilitiesView.serializer(), it) }.getOrNull()
    }
    val interaction = this["interaction"]?.jsonObjectOrNull()?.let {
        runCatching { mobileJson.decodeFromJsonElement(com.outcomego.mobile.core.VoiceInteractionSettings.serializer(), it) }.getOrNull()
    }
    val routing = this["routing"]?.jsonObjectOrNull()?.let {
        runCatching { mobileJson.decodeFromJsonElement(com.outcomego.mobile.core.VoiceRoutingView.serializer(), it) }.getOrNull()
    }
    val effectiveRoute = this["effectiveRoute"]?.jsonObjectOrNull()?.let {
        runCatching { mobileJson.decodeFromJsonElement(com.outcomego.mobile.core.VoiceEffectiveRouteView.serializer(), it) }.getOrNull()
    }
    val workspaceScope = nullableString("workspaceScope")
    return VoiceSettings(
        enabled = boolean("enabled"),
        defaultProvider = string("defaultProvider").ifBlank { "volcengine" },
        volcengine = provider("volcengine"),
        deepgram = provider("deepgram"),
        gemini = providersObj?.get("gemini")?.jsonObjectOrNull()?.let { provider("gemini") },
        sttModel = string("sttModel"),
        ttsModel = string("ttsModel"),
        voice = string("voice"),
        language = string("language"),
        narrationModel = string("narrationModel"),
        capabilities = capabilities,
        interaction = interaction,
        routing = routing,
        effectiveRoute = effectiveRoute,
        workspaceScope = workspaceScope,
    )
}
private fun JsonObject.serverRelease() = com.outcomego.platform.ServerRelease(
    releaseVersion = string("releaseVersion"),
    apiProtocolVersion = nullableInt("apiProtocolVersion"),
    minimumClientVersion = nullableString("minimumClientVersion"),
    maximumClientVersionExclusive = nullableString("maximumClientVersionExclusive"),
    recommendedClientVersion = nullableString("recommendedClientVersion"),
    updateChannel = nullableString("updateChannel"),
)

private fun JsonObject.serverUpdateStatus() = com.outcomego.platform.ServerUpdateStatus(
    updaterAvailable = boolean("updaterAvailable"),
    status = string("status").ifBlank { "unavailable" },
    targetVersion = nullableString("targetVersion"),
    jobId = nullableString("jobId"),
    phase = nullableString("phase"),
    message = nullableString("message"),
    safeToCloseDesktop = boolean("safeToCloseDesktop"),
)

private fun JsonObject.busyBots(): List<com.outcomego.platform.BusyBot> =
    array("bots").mapNotNull { element ->
        val obj = element.jsonObjectOrNull() ?: return@mapNotNull null
        val botId = obj.string("botId")
        val name = obj.string("name")
        if (botId.isBlank() && name.isBlank()) return@mapNotNull null
        com.outcomego.platform.BusyBot(
            botId = botId,
            name = name.ifBlank { botId },
            runIds = obj.array("runIds").mapNotNull { it.jsonPrimitive.contentOrNull },
        )
    }

private fun JsonObject.reactions() = array("reactions").mapNotNull { element -> element.jsonObjectOrNull()?.let { Reaction(it.string("emoji"), it.int("count"), it.boolean("selected")) } }

private fun JsonObject.enterpriseDelegationScope(): com.outcomego.mobile.core.EnterpriseDelegationScope =
    com.outcomego.mobile.core.EnterpriseDelegationScope(
        projectId = nullableString("projectId"),
        allowedResources = array("allowedResources").mapNotNull { it.jsonPrimitive.contentOrNull },
        prohibitedActions = array("prohibitedActions").mapNotNull { it.jsonPrimitive.contentOrNull },
        allowForwarding = boolean("allowForwarding", true),
        maxForwardDepth = nullableInt("maxForwardDepth"),
    )

private fun JsonObject.enterpriseDelegationSummary(): com.outcomego.mobile.core.EnterpriseDelegationSummary {
    val scopeObj = objectAt("scope").enterpriseDelegationScope()
    val ceilingObj = this["originScopeCeiling"]?.jsonObjectOrNull()?.enterpriseDelegationScope() ?: scopeObj
    val evidenceRefs = array("authorizedEvidenceRefs").mapNotNull { elem ->
        val obj = elem.jsonObjectOrNull() ?: return@mapNotNull null
        com.outcomego.mobile.core.EnterpriseAuthorizedEvidenceRef(
            evidenceId = obj.string("evidenceId"),
            title = obj.string("title"),
            summary = obj.string("summary"),
            contentHash = obj.string("contentHash"),
            sourceType = obj.string("sourceType"),
        )
    }
    val lateReceipts = array("lateReceiptNotices").mapNotNull { elem ->
        val obj = elem.jsonObjectOrNull() ?: return@mapNotNull null
        com.outcomego.mobile.core.EnterpriseLateReceiptNotice(
            type = obj.string("type"),
            hubEventId = obj.string("hubEventId"),
            receivedAt = obj.string("receivedAt"),
            deliveryVersion = obj.nullableInt("deliveryVersion"),
            currentAcceptanceLockVersion = obj.int("currentAcceptanceLockVersion"),
            summary = obj.string("summary"),
        )
    }
    return com.outcomego.mobile.core.EnterpriseDelegationSummary(
        id = string("id"),
        hubDelegationId = string("hubDelegationId").ifBlank { string("id") },
        direction = string("direction").ifBlank { "inbound" },
        originInitiatorUserId = string("originInitiatorUserId"),
        originOutcomeRef = string("originOutcomeRef"),
        senderUserId = string("senderUserId"),
        assigneeUserId = string("assigneeUserId"),
        costCenterOrProject = string("costCenterOrProject"),
        purpose = string("purpose"),
        scope = scopeObj,
        originScopeCeiling = ceilingObj,
        expectedDeliverable = string("expectedDeliverable"),
        status = com.outcomego.mobile.core.EnterpriseDelegationStatus.fromWire(nullableString("status")),
        acceptanceLockVersion = int("acceptanceLockVersion"),
        reworkRound = int("reworkRound"),
        latestDeliveryVersion = int("latestDeliveryVersion"),
        needsVerification = boolean("needsVerification"),
        revocationReason = nullableString("revocationReason"),
        deliverySummary = nullableString("deliverySummary"),
        evidenceRestricted = boolean("evidenceRestricted"),
        uncoveredGaps = array("uncoveredGaps").mapNotNull { it.jsonPrimitive.contentOrNull },
        authorizedEvidenceRefs = evidenceRefs,
        lateReceiptNotices = lateReceipts,
    )
}

private fun JsonObject.enterpriseTemplateCatalogItem(): com.outcomego.mobile.core.EnterpriseTemplateCatalogItem {
    val kind = if (string("templateKind") == "outcome_workflow") {
        com.outcomego.mobile.core.EnterpriseTemplateKind.OUTCOME_WORKFLOW
    } else {
        com.outcomego.mobile.core.EnterpriseTemplateKind.ENTERPRISE_BOT
    }
    val status = when (string("status").lowercase()) {
        "revoked" -> com.outcomego.mobile.core.EnterpriseTemplateCatalogStatus.REVOKED
        "deprecated" -> com.outcomego.mobile.core.EnterpriseTemplateCatalogStatus.DEPRECATED
        else -> com.outcomego.mobile.core.EnterpriseTemplateCatalogStatus.PUBLISHED
    }
    val policyStatus = when (string("policyStatus").lowercase()) {
        "review_required" -> com.outcomego.mobile.core.EnterpriseTemplatePolicyStatus.REVIEW_REQUIRED
        "paused_by_policy" -> com.outcomego.mobile.core.EnterpriseTemplatePolicyStatus.PAUSED_BY_POLICY
        "paused_by_auth" -> com.outcomego.mobile.core.EnterpriseTemplatePolicyStatus.PAUSED_BY_AUTH
        else -> com.outcomego.mobile.core.EnterpriseTemplatePolicyStatus.ACTIVE
    }
    val slots = array("roleSlots").mapNotNull { elem ->
        val obj = elem.jsonObjectOrNull() ?: return@mapNotNull null
        com.outcomego.mobile.core.EnterpriseTemplateRoleSlot(
            slotKey = obj.string("slotKey"),
            roleName = obj.string("roleName"),
            collaborationMode = obj.string("collaborationMode").ifBlank { "self" },
        )
    }
    val plugins = array("requiredPlugins").mapNotNull { elem ->
        val obj = elem.jsonObjectOrNull()
        if (obj != null) {
            val pid = obj.string("pluginId")
            if (pid.isBlank()) null else com.outcomego.mobile.core.EnterpriseTemplatePluginReq(pid, obj.nullableString("scopeHint"))
        } else {
            elem.jsonPrimitive.contentOrNull?.takeIf { it.isNotBlank() }?.let {
                com.outcomego.mobile.core.EnterpriseTemplatePluginReq(it)
            }
        }
    }
    return com.outcomego.mobile.core.sanitizeEnterpriseTemplateItem(
        com.outcomego.mobile.core.EnterpriseTemplateCatalogItem(
            templateId = string("templateId"),
            templateKind = kind,
            title = string("title"),
            summary = string("summary"),
            latestVersion = string("latestVersion").ifBlank { "1.0.0" },
            status = status,
            audienceLabel = nullableString("audienceLabel") ?: nullableString("audienceScope"),
            capabilityHints = array("capabilityHints").mapNotNull { it.jsonPrimitive.contentOrNull },
            roleSlots = slots,
            requiredPlugins = plugins,
            hasNewerVersion = boolean("hasNewerVersion"),
            revokedReason = nullableString("revokedReason"),
            policyStatus = policyStatus,
        ),
    )
}

private fun JsonObject.array(name: String): List<JsonElement> = this[name]?.jsonArray ?: emptyList()
private fun JsonObject.objectAt(name: String): JsonObject = this[name]?.jsonObjectOrNull() ?: JsonObject(emptyMap())
private fun JsonObject.string(vararg names: String): String = names.firstNotNullOfOrNull { this[it]?.jsonPrimitive?.contentOrNull }.orEmpty()
private fun JsonObject.nullableString(name: String): String? =
    (this[name] as? JsonPrimitive)?.takeUnless { it is JsonNull }?.contentOrNull?.takeIf { it.isNotBlank() }
private fun JsonObject.boolean(name: String, default: Boolean = false): Boolean = this[name]?.jsonPrimitive?.contentOrNull?.toBooleanStrictOrNull() ?: default
private fun JsonObject.int(vararg names: String): Int = names.firstNotNullOfOrNull { this[it]?.jsonPrimitive?.intOrNull } ?: 0
private fun JsonObject.nullableInt(name: String): Int? =
    (this[name] as? JsonPrimitive)?.takeUnless { it is JsonNull }?.intOrNull
private fun JsonObject.long(vararg names: String): Long = names.firstNotNullOfOrNull { this[it]?.jsonPrimitive?.contentOrNull?.toLongOrNull() } ?: 0
private fun JsonElement.jsonObjectOrNull(): JsonObject? = runCatching { jsonObject }.getOrNull()
