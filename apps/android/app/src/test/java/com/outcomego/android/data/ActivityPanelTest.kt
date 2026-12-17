package com.outcomego.android.data

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ActivityPanelTest {
    private fun json(text: String) = Json.parseToJsonElement(text).jsonObject

    @Test
    fun parsesBotPanelContract() {
        val data = parsePanelBotData(
            json(
                """
                {
                  "summary": {
                    "botId": "bot-1", "name": "Research", "headlineStatus": "waiting_approval",
                    "headlineText": "等你批准 · 2 项待批",
                    "headlineParams": {"pendingApprovals": 2, "waitingTasks": 1, "running": 3},
                    "sinceAt": "2026-12-16T00:00:00Z",
                    "pendingApprovals": 2, "waitingTasks": 1, "runningCount": 3
                  },
                  "scheduled": [{
                    "id": "r1", "botId": "bot-1", "name": "Daily", "title": "Daily",
                    "scheduleText": "Every day 09:00", "nextRunAt": "2026-12-17T01:00:00Z",
                    "paused": false, "lastStatus": "failed", "lastResult": "failed",
                    "lastRunAt": "2026-12-16T01:00:00Z", "lastDetail": "boom ********"
                  }],
                  "today": [{
                    "id": "t1", "botId": "bot-1", "title": "Chat task", "status": "waiting_approval",
                    "startedAt": "2026-12-16T00:10:00Z", "updatedAt": "2026-12-16T00:20:00Z",
                    "detailLine": "Waiting for your approval", "approvalId": "a1"
                  }],
                  "earlier": [],
                  "approvals": [{
                    "id": "a1", "botId": "bot-1", "kind": "external_draft",
                    "title": "Review message draft · Weekly", "detail": "ctx",
                    "createdAt": "2026-12-16T00:15:00Z", "expiresAt": null, "taskId": "t1",
                    "recipient": "team@********", "subject": "Weekly",
                    "bodyPreview": "Hello ********"
                  }, {
                    "id": "a2", "botId": "bot-1", "kind": "credential_read",
                    "title": "Approve credential read", "createdAt": "2026-12-16T00:16:00Z",
                    "expiresAt": null, "instanceName": "vault", "candidateCount": 2
                  }],
                  "goals": [{
                    "id": "g1", "botId": "bot-1", "title": "Ship", "status": "review_pending",
                    "detailLine": "Submitted", "updatedAt": "2026-12-16T00:30:00Z"
                  }],
                  "generatedAt": "2026-12-16T00:40:00Z", "truncated": true
                }
                """.trimIndent(),
            ),
        )
        assertEquals(PanelStatus.WaitingApproval, data.summary?.headlineStatus)
        assertEquals(2, data.summary?.headlineParams?.pendingApprovals)
        assertEquals(1, data.waitingTasks)
        assertEquals("failed", data.scheduled.single().lastResult)
        assertEquals("a1", data.today.single().approvalId)
        assertEquals("Hello ********", data.approvals[0].body)
        assertEquals(2, data.approvals[1].candidateCount)
        assertEquals("review_pending", data.goals.single().status)
        assertTrue(data.truncated)
    }

    @Test
    fun partialPayloadRendersAsEmptyState() {
        val data = parsePanelBotData(json("""{"summary": {"name": "x"}, "today": "nope"}"""))
        assertNull(data.summary)
        assertTrue(data.today.isEmpty())
        assertTrue(data.approvals.isEmpty())
        assertFalse(data.truncated)
    }

    @Test
    fun legacyStatusNeverSurfacesAsItsOwnState() {
        val data = parsePanelBotData(
            json(
                """
                {"summary": {"botId": "b", "headlineStatus": "stuck", "pendingApprovals": 0,
                  "waitingTasks": 0, "runningCount": 2},
                 "today": [
                   {"id": "t1", "status": "stuck", "startedAt": "2026-12-16T00:00:00Z"},
                   {"id": "t2", "status": "stuck", "approvalId": "a1",
                    "startedAt": "2026-12-16T00:00:00Z"}
                 ]}
                """.trimIndent(),
            ),
        )
        assertEquals(PanelStatus.Running, data.summary?.headlineStatus)
        assertEquals(PanelStatus.Running, data.today[0].status)
        assertEquals(PanelStatus.WaitingApproval, data.today[1].status)

        val detail = parsePanelTaskDetail(
            json(
                """
                {"task": {"id": "t1", "status": "failed", "startedAt": "2026-12-16T00:00:00Z"},
                 "ops": [{"id": "o1", "kind": "command", "title": "Run command",
                          "command": "curl -H 'Authorization: ********'",
                          "output": "done", "exitCode": 0, "status": "stuck",
                          "toolName": "exec", "startedAt": "2026-12-16T00:01:00Z"}],
                 "truncated": false}
                """.trimIndent(),
            ),
        )
        assertEquals(PanelStatus.Failed, detail.ops.single().status)
        assertEquals(0, detail.ops.single().exitCode)
        assertEquals("exec", detail.ops.single().toolName)
    }

    @Test
    fun sortsExceptionsFirstThenNewest() {
        fun task(id: String, status: PanelStatus, updated: String) = PanelTask(
            id = id, botId = "b", title = id, status = status,
            startedAt = updated, updatedAt = updated,
            detailLine = null, approvalId = null, outcomeId = null, waitingSince = null,
        )
        val sorted = sortPanelTasks(
            listOf(
                task("done-new", PanelStatus.Done, "2026-12-16T03:00:00Z"),
                task("run-old", PanelStatus.Running, "2026-12-16T01:00:00Z"),
                task("wait", PanelStatus.WaitingApproval, "2026-12-16T00:00:00Z"),
                task("fail", PanelStatus.Failed, "2026-12-16T02:00:00Z"),
                task("run-new", PanelStatus.Running, "2026-12-16T04:00:00Z"),
            ),
        )
        assertEquals(
            listOf("wait", "fail", "run-new", "run-old", "done-new"),
            sorted.map { it.id },
        )
    }

    @Test
    fun defaultOpPrefersWaitingThenFailedThenRunning() {
        fun op(id: String, status: PanelStatus) = PanelOp(
            id = id, kind = "tool", title = id, detail = null, command = null,
            commandTruncated = false, output = null, outputTruncated = false,
            exitCode = null, status = status, toolName = null, repeatCount = null,
            startedAt = "2026-12-16T00:00:00Z", endedAt = null, approvalId = null,
        )
        assertEquals(-1, panelDefaultOpIndex(emptyList()))
        assertEquals(
            1,
            panelDefaultOpIndex(
                listOf(op("a", PanelStatus.Failed), op("b", PanelStatus.WaitingApproval)),
            ),
        )
        assertEquals(
            0,
            panelDefaultOpIndex(
                listOf(op("a", PanelStatus.Failed), op("b", PanelStatus.Running)),
            ),
        )
        assertEquals(
            1,
            panelDefaultOpIndex(
                listOf(op("a", PanelStatus.Done), op("b", PanelStatus.Done), op("c", PanelStatus.Queued)),
            ),
        )
    }

    @Test
    fun elapsedAndClockFormatting() {
        val since = "2026-12-16T00:00:00Z"
        val base = panelEpochMillis(since)!!
        assertEquals(0L, panelElapsedSeconds(since, base - 5_000))
        assertEquals(26L * 60 + 4, panelElapsedSeconds(since, base + (26 * 60 + 4) * 1000L))
        assertNull(panelElapsedSeconds("not-a-date", base))
        assertNull(panelElapsedSeconds(null, base))
        assertEquals("0:00", formatPanelElapsedClock(0))
        assertEquals("26:04", formatPanelElapsedClock(26 * 60 + 4))
        assertEquals("1:02:03", formatPanelElapsedClock(3723))
        assertEquals("40s", formatPanelElapsedCoarse(40))
        assertEquals("40m", formatPanelElapsedCoarse(40 * 60))
        assertEquals("2h 5m", formatPanelElapsedCoarse(2 * 3600 + 5 * 60))
        assertEquals("3d", formatPanelElapsedCoarse(3 * 24 * 3600))
    }

    @Test
    fun headlineCountsAndWaitingForYou() {
        fun summary(
            status: PanelStatus,
            text: String,
            params: PanelHeadlineParams?,
        ) = PanelBotSummary(
            botId = "b", name = "B", headlineStatus = status, headlineText = text,
            headlineParams = params, sinceAt = null,
            pendingApprovals = params?.pendingApprovals ?: 0,
            waitingTasks = params?.waitingTasks,
            runningCount = params?.running ?: 0,
        )
        val waitingOnly = panelHeadline(
            summary(PanelStatus.WaitingApproval, "等你批准", PanelHeadlineParams(0, 2, 0)),
            "等你批准",
        )
        assertTrue(waitingOnly.waitingForYou)
        assertEquals(PanelHeadlineRest.WaitingOnYou, waitingOnly.restKind)
        assertEquals(2, waitingOnly.restCount)

        val approvable = panelHeadline(
            summary(PanelStatus.WaitingApproval, "等你批准 · 3 项待批", PanelHeadlineParams(3, 1, 0)),
            "等你批准",
        )
        assertFalse(approvable.waitingForYou)
        assertEquals(PanelHeadlineRest.ToApprove, approvable.restKind)
        assertEquals(3, approvable.restCount)

        val running = panelHeadline(
            summary(PanelStatus.Running, "运行中", PanelHeadlineParams(0, 0, 4)),
            "运行中",
        )
        assertEquals(PanelHeadlineRest.TaskCount, running.restKind)

        // Legacy status word is stripped, never shown.
        assertEquals("2 项待批", panelHeadlineRest("卡住 · 2 项待批", "失败"))
        assertEquals("", panelHeadlineRest("运行中 · 运行中", "运行中"))
        assertEquals("核对限流", panelHeadlineRest("Running · 核对限流 · 核对限流", "Running"))
    }

    @Test
    fun waitingTasksResolutionAndLanding() {
        assertEquals(2, resolvePanelWaitingTasks(2, 5, 1, 0))
        assertEquals(3, resolvePanelWaitingTasks(null, 4, 1, 0))
        assertEquals(2, resolvePanelWaitingTasks(null, 1, 1, 2))
        assertEquals(1, resolvePanelWaitingTasks(null, null, null, 1))
        assertTrue(panelLandingIsApprovals(1))
        assertFalse(panelLandingIsApprovals(0))
    }

    @Test
    fun approvalKindLabelsAndGuidance() {
        assertEquals(
            PanelApprovalActionLabel.ApproveAndSend,
            panelApproveActionLabel("external_draft"),
        )
        assertEquals(
            PanelApprovalActionLabel.ApproveReading,
            panelApproveActionLabel("credential_read"),
        )
        assertEquals(PanelApprovalActionLabel.Approve, panelApproveActionLabel("human_action"))
        assertEquals(
            PanelApprovedLabel.ApprovedAndSent,
            panelApprovedLabel("external_draft"),
        )
        assertEquals(
            PanelApprovalKindLabel.NetworkPolicy,
            panelApprovalKindLabel("network_policy"),
        )
        assertEquals(
            PanelApprovalGuidance.NeedsSelection,
            panelApprovalGuidance("approval_needs_selection"),
        )
        assertEquals(
            PanelApprovalGuidance.AlreadyDecided,
            panelApprovalGuidance("already_decided"),
        )
        assertNull(panelApprovalGuidance("something_else"))
        assertNull(panelApprovalGuidance(null))
    }

    @Test
    fun templateNamingAndApprovalTitleParts() {
        assertEquals("执行命令", panelTemplateChinese("Run command"))
        assertEquals("思考", panelTemplateChinese("Thinking"))
        assertEquals("失败", panelTemplateChinese("Stuck, needs attention"))
        assertNull(panelTemplateChinese("A free-form task title"))
        assertTrue(isPanelTemplateText("Send message"))
        assertFalse(isPanelTemplateText("Send message to Alice"))

        val (prefix, rest) = panelApprovalTitleParts("Approve goal · Ship v2")
        assertEquals("批准目标", prefix)
        assertEquals("Ship v2", rest)
        val (freePrefix, freeRest) = panelApprovalTitleParts("Custom approval")
        assertNull(freePrefix)
        assertEquals("Custom approval", freeRest)
    }

    @Test
    fun opSubtitleNeverNeedsCommandText() {
        fun op(kind: String, title: String, repeat: Int? = null) = PanelOp(
            id = "o", kind = kind, title = title, detail = null,
            command = "secret-command-text", commandTruncated = false,
            output = null, outputTruncated = false, exitCode = null,
            status = PanelStatus.Done, toolName = "exec", repeatCount = repeat,
            startedAt = "2026-12-16T00:00:00Z", endedAt = "2026-12-16T00:02:00Z",
            approvalId = null,
        )
        // Tool calls: purpose title already says it; duration instead of kind.
        val tool = panelOpSubtitle(op("tool", "Run command"))
        assertNull(tool.kindLabel)
        assertEquals(120L, tool.durationSeconds)
        // Merged thinking shows count and span.
        val thinking = panelOpSubtitle(op("reasoning", "Thinking", repeat = 5))
        assertNull(thinking.kindLabel)
        assertEquals(5, thinking.repeatCount)
        assertEquals(120L, thinking.durationSeconds)
        // Kind that repeats the title is dropped.
        assertNull(panelOpSubtitle(op("agent_message", "Send message")).kindLabel)
        // Distinct kind stays.
        assertEquals(
            PanelOpKindLabel.Browser,
            panelOpSubtitle(op("browser", "Open a web page")).kindLabel,
        )
    }

    @Test
    fun enumLabelsStayGenericForUnknownValues() {
        assertEquals(PanelOpKindLabel.Step, panelOpKindLabel("mystery"))
        assertEquals(PanelGoalStatusLabel.Submitted, panelGoalStatusLabel("review_pending"))
        assertNull(panelGoalStatusLabel("mystery"))
        assertEquals(PanelStatus.Done, panelLastResultStatus("succeeded"))
        assertEquals(PanelStatus.Failed, panelLastResultStatus("stuck"))
        assertNull(panelLastResultStatus("mystery"))
        assertTrue(panelLastResultIsSkipped("skipped"))
        assertEquals(PanelNetworkModeLabel.LocalOnly, panelNetworkModeLabel("lan"))
        assertNull(panelNetworkModeLabel("mystery"))
    }

    @Test
    fun refreshTopicsMatchPanelSurfaces() {
        for (topic in listOf(
            "run.started", "run_item.completed", "approval.created", "outcome.updated",
            "goal.updated", "routine.updated", "automation.fired", "bot.updated",
            "channel.message.created", "channel.group_tasks.updated", "plugin_work.done",
            "snapshot.required",
        )) {
            assertTrue(topic, shouldRefreshPanelForTopic(topic))
        }
        for (topic in listOf("message.delta", "memory.changed", "notification.created")) {
            assertFalse(topic, shouldRefreshPanelForTopic(topic))
        }
    }

    @Test
    fun parsesApprovalDecision() {
        val decision = parsePanelApprovalDecision(
            json("""{"id":"a1","kind":"external_draft","status":"approved","pending":false,"idempotent":true}"""),
            "a1",
        )
        assertEquals("approved", decision.status)
        assertFalse(decision.pending)
        assertTrue(decision.idempotent)
    }

    @Test
    fun waitWithoutApprovalIsNotAnApproval() {
        fun task(approvalId: String?) = PanelTask(
            id = "t1", botId = "b", title = "x", status = PanelStatus.WaitingApproval,
            startedAt = "2026-12-17T00:00:00Z", updatedAt = "2026-12-17T00:00:00Z",
            detailLine = null, approvalId = approvalId, outcomeId = null, waitingSince = null,
        )
        assertFalse(panelTaskWaitsOnApproval(task(null)))
        assertTrue(panelTaskWaitsOnApproval(task("a1")))
    }

    @Test
    fun onlyFinishedStatesAreDismissable() {
        listOf(PanelStatus.Running, PanelStatus.Verifying, PanelStatus.Queued).forEach {
            assertFalse("$it is live", panelTaskDismissable(it))
        }
        listOf(
            PanelStatus.Failed, PanelStatus.Done, PanelStatus.Stopped,
            PanelStatus.Submitted, PanelStatus.WaitingApproval, PanelStatus.Idle,
        ).forEach { assertTrue("$it is finished", panelTaskDismissable(it)) }
    }
}
