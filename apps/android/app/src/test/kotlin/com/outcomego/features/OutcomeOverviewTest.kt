package com.outcomego.features

import com.outcomego.android.data.MobileFeatureApi
import com.outcomego.mobile.core.HttpMethod
import com.outcomego.mobile.core.OutcomeGoError
import com.outcomego.mobile.core.OutcomeGoRequestException
import com.outcomego.mobile.core.OutcomeInboxItem
import com.outcomego.mobile.core.OutcomeInboxPage
import com.outcomego.mobile.core.OutcomeListPage
import com.outcomego.mobile.core.OutcomeSummary
import com.outcomego.mobile.core.mobileJson
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.Instant
import java.time.ZoneOffset

class OutcomeOverviewTest {
    private val now = Instant.parse("2030-01-02T12:00:00Z")

    private fun goal(id: String, status: String, botId: String? = "bot-a", updatedAt: String = "2030-01-01T00:00:00Z") =
        OutcomeSummary(id = id, title = "Goal $id", status = status, botId = botId, currentRevision = 1, updatedAt = updatedAt)

    private fun step(id: String, outcomeId: String, category: String = "decision_pending") = OutcomeInboxItem(
        id = id, outcomeId = outcomeId, contractRevision = 1, category = category, priority = 1, title = "Step $id",
        completed = "", problem = "", next = "", requiresAction = true,
        availableAt = "2030-01-01T00:00:00Z", createdAt = "2030-01-01T00:00:00Z", read = false,
    )

    private fun todo(id: String, status: String = "open") = MobileTodo(id, "Todo $id", status, 1)

    private fun attention(id: String, kind: String, urgency: String = "normal", since: String = "2030-01-01T00:00:00Z") =
        TodoAttentionItem(key = "todo:$id", attention = kind, urgency = urgency, since = since, outcome = todo(id))

    private fun upcoming(id: String, reason: String, targetAt: String) =
        TodoUpcomingItem(key = "up:$id", reason = reason, targetAt = targetAt, outcome = todo(id))

    private fun entry(
        id: String, state: String, botId: String = "bot-a", type: String = "request", at: String = "2030-01-01T00:00:00Z",
        needsOwner: Boolean = false, link: ActivityLink = ActivityLink("conversation", "c-$id"),
        reason: String? = null, doing: String? = null, digest: ActivityCardText? = null,
    ) = ActivityEntry(
        id = id, type = type, botId = botId, title = "Work $id", state = state, reason = reason, doing = doing,
        lastActivityAt = at, needsOwner = needsOwner, link = link, digest = digest,
    )

    private fun json(source: String): JsonObject = mobileJson.parseToJsonElement(source).jsonObject

    private fun request(id: String, zone: String, since: String, state: String = "needs_owner", link: ActivityLink = ActivityLink("channel", "ch-$id")) =
        NeedsMeRequest(key = "request:$id", botId = "bot-a", title = "Request $id", state = state, zone = zone, since = since, link = link)

    private fun sessionAsk(id: String, zone: String, since: String, state: String = "waiting_owner") =
        PluginSessionAsk(key = "plugin_work:$id", zone = zone, state = state, title = "Session $id", since = since, plugin = "dsh-web", revision = 3)

    private fun session(
        id: String, display: String, needsOwner: Boolean = false, workspaceId: String = "w1", workspaceName: String? = null,
        account: String = "acc", at: String = "2030-01-01T00:00:00Z",
    ) = PluginSession(
        id = id, plugin = "dsh-web", account = account, workspaceId = workspaceId, workspaceName = workspaceName,
        title = "Session $id", display = display, lastActivityAt = at, needsOwner = needsOwner,
    )

    // --- the queue --------------------------------------------------------------------------------------------

    @Test
    fun queueIsOverdueTodosThenStepsThenWaitingGoalsThenOtherTodos() {
        val queue = buildAttentionQueue(
            steps = listOf(step("s1", "g1"), step("s2", "g2")),
            goals = listOf(
                goal("g1", "decision_pending"), // has a step: not repeated as a bare goal
                goal("g3", "review_pending", updatedAt = "2030-01-01T05:00:00Z"),
                goal("g4", "pending_approval", updatedAt = "2030-01-01T01:00:00Z"),
                goal("g5", "running"), // the bot's turn, not the owner's
            ),
            todos = listOf(
                attention("t-today", "today"),
                attention("t-suggested", "suggested"),
                attention("t-overdue", "overdue"),
                attention("t-follow", "follow_up", urgency = "high"),
            ),
        )
        assertEquals(
            listOf("todo:t-overdue", "step:s1", "step:s2", "goal:g4", "goal:g3", "todo:t-follow", "todo:t-today", "todo:t-suggested"),
            queue.map { it.key },
        )
    }

    @Test
    fun aTodoOrAStepThatRepeatsShowsOnce() {
        val queue = buildAttentionQueue(
            steps = listOf(step("s1", "g1"), step("s1", "g1")),
            goals = emptyList(),
            todos = listOf(attention("t", "today"), attention("t", "today")),
        )
        assertEquals(listOf("step:s1", "todo:t"), queue.map { it.key })
    }

    @Test
    fun aWaitingGoalReadsAsTheCategoryTheInboxWouldGiveIt() {
        val categories = listOf(
            "pending_approval" to "decision_pending",
            "decision_pending" to "decision_pending",
            "human_action_pending" to "human_action_pending",
            "review_pending" to "acceptance_pending",
        )
        for ((status, category) in categories) {
            val entry = buildAttentionQueue(emptyList(), listOf(goal("g", status)), emptyList()).single() as AttentionEntry.Goal
            assertEquals(status, category, entry.category)
        }
    }

    @Test
    fun requestsAndSessionsJoinTheQueueByZoneThenByHowLongTheyWaited() {
        val queue = buildAttentionQueue(
            steps = listOf(step("s1", "g1").copy(availableAt = "2030-01-01T00:00:00Z")),
            goals = listOf(goal("g3", "review_pending", updatedAt = "2030-01-01T05:00:00Z")),
            todos = listOf(attention("t-today", "today"), attention("t-overdue", "overdue")),
            requests = listOf(
                request("blocked", zone = "blocked", since = "2030-01-01T03:00:00Z"),
                request("quiet", zone = "exception", since = "2030-01-01T09:00:00Z", state = "no_follow_up"),
            ),
        )
        assertEquals(
            listOf("todo:t-overdue", "request:quiet", "step:s1", "request:blocked", "goal:g3", "todo:t-today"),
            queue.map { it.key },
        )
    }

    @Test
    fun theLongestWaitInAZoneComesFirstAndAnUnknownZoneReadsAsBlocked() {
        val queue = buildAttentionQueue(
            steps = emptyList(), goals = emptyList(), todos = emptyList(),
            requests = listOf(
                request("late", zone = "exception", since = "2030-01-01T05:00:00Z"),
                request("early", zone = "exception", since = "2030-01-01T01:00:00Z"),
                request("newer-zone", zone = "somewhere_new", since = "2030-01-01T00:00:00Z"),
            ),
        )
        assertEquals(listOf("request:early", "request:late", "request:newer-zone"), queue.map { it.key })
    }

    @Test
    fun aSessionThatWaitsMakesEveryOwnerEntryOrderByItsWait() {
        val late = step("s-late", "g1").copy(availableAt = "2030-01-01T06:00:00Z")
        val early = step("s-early", "g2").copy(availableAt = "2030-01-01T01:00:00Z")
        // Without a session the steps keep the Inbox's own order, as the desktop does, even when a later one comes first.
        val plain = buildAttentionQueue(listOf(late, early), emptyList(), emptyList(), requests = listOf(request("r", "blocked", "2030-01-01T03:00:00Z")))
        assertEquals(listOf("request:r", "step:s-late", "step:s-early"), plain.map { it.key })
        // With one, the steps are ordered by wait too, and the session lands between them.
        val withSession = buildAttentionQueue(listOf(late, early), emptyList(), emptyList(), sessions = listOf(sessionAsk("q", "blocked", "2030-01-01T03:00:00Z")))
        assertEquals(listOf("step:s-early", "plugin_work:q", "step:s-late"), withSession.map { it.key })
    }

    @Test
    fun aFinishedSessionComesLastAndARequestCannotBeInTheReviewZone() {
        val queue = buildAttentionQueue(
            steps = listOf(step("s", "g")), goals = emptyList(), todos = listOf(attention("t", "today")),
            requests = listOf(request("odd", zone = "review", since = "2030-01-01T00:00:00Z")),
            sessions = listOf(sessionAsk("done", zone = "review", since = "2030-01-01T00:00:00Z", state = "completed")),
        )
        assertEquals(listOf("step:s", "todo:t", "plugin_work:done"), queue.map { it.key })
    }

    @Test
    fun aRequestOrSessionThatRepeatsShowsOnce() {
        val queue = buildAttentionQueue(
            emptyList(), emptyList(), emptyList(),
            requests = listOf(request("r", "blocked", "a"), request("r", "blocked", "a")),
            sessions = listOf(sessionAsk("s", "blocked", "b"), sessionAsk("s", "blocked", "b")),
        )
        assertEquals(listOf("request:r", "plugin_work:s"), queue.map { it.key })
    }

    // --- counts and lanes ------------------------------------------------------------------------------------

    @Test
    fun theFourSectionsAreEqualTabsInTheOrderTheOwnerReadsThem() {
        assertEquals(
            listOf(OverviewSection.NeedsMe, OverviewSection.InProgress, OverviewSection.Upcoming, OverviewSection.Completed),
            overviewSections(hasActivity = true),
        )
        // The saved position is the ordinal, so it still points at the same section when Completed is hidden.
        assertEquals(listOf(0, 1, 2, 3), overviewSections(hasActivity = true).map { it.ordinal })
    }

    @Test
    fun aServerWithoutTheActivityCallKeepsTheOtherThreeSections() {
        val sections = overviewSections(hasActivity = false)
        assertEquals(listOf(OverviewSection.NeedsMe, OverviewSection.InProgress, OverviewSection.Upcoming), sections)
        assertFalse(OverviewSection.Completed in sections)
    }

    @Test
    fun needsMeTabIsHiddenWhenCountIsZeroAndSelectionFallsBackCleanly() {
        val withActivity = overviewSections(hasActivity = true, hasNeedsMe = false)
        assertEquals(
            listOf(OverviewSection.InProgress, OverviewSection.Upcoming, OverviewSection.Completed),
            withActivity,
        )
        assertFalse(OverviewSection.NeedsMe in withActivity)

        val withoutActivity = overviewSections(hasActivity = false, hasNeedsMe = false)
        assertEquals(listOf(OverviewSection.InProgress, OverviewSection.Upcoming), withoutActivity)

        assertEquals(OverviewSection.InProgress, resolveOverviewSection(OverviewSection.NeedsMe, withActivity))
        assertEquals(OverviewSection.Upcoming, resolveOverviewSection(OverviewSection.Upcoming, withActivity))
        assertEquals(OverviewSection.Completed, resolveOverviewSection(OverviewSection.Completed, withActivity))
        assertEquals(OverviewSection.InProgress, resolveOverviewSection(OverviewSection.Completed, withoutActivity))
    }

    @Test
    fun theTabCountsComeFromTheSameListsTheirPagesShow() {
        val goals = listOf(goal("g1", "running"), goal("g2", "accepted"), goal("g3", "draft"))
        val queue = buildAttentionQueue(listOf(step("s", "g9")), goals, listOf(attention("t", "today")))
        val progress = mergeInProgress(listOf(entry("r1", "in_progress")), goals, queue, emptyMap())
        assertEquals(2, queue.size) // the step and the to-do
        assertEquals(setOf("r1", "outcome:g1"), progress.mapTo(HashSet()) { it.key }) // the request and the running goal
    }

    @Test
    fun inProgressDropsOwnerListedFinishedAndDuplicatedWork() {
        val goals = listOf(
            goal("on-list", "running"), // has an Inbox step: already on the owner's list
            goal("covered", "running"), // a live goal_task activity item stands for it
            goal("solo", "running", updatedAt = "2030-01-01T05:00:00Z"),
            goal("stuck", "failed", updatedAt = "2030-01-01T04:00:00Z"),
            goal("paused", "paused", updatedAt = "2030-01-01T03:00:00Z"),
            goal("done", "accepted"),
            goal("draft", "draft"),
        )
        val queue = buildAttentionQueue(listOf(step("s", "on-list")), goals, emptyList())
        val activity = listOf(
            entry("t-covered", "in_progress", type = "goal_task", link = ActivityLink("outcome", "covered"), at = "2030-01-01T09:00:00Z"),
            entry("asks-you", "needs_owner", needsOwner = true),
            entry("finished", "completed"),
            entry("accepted", "accepted"),
            entry("routine", "waiting", type = "routine", at = "2030-01-01T06:00:00Z"),
        )
        val rows = mergeInProgress(activity, goals, queue, emptyMap())
        assertEquals(listOf("t-covered", "routine", "outcome:solo", "outcome:stuck", "outcome:paused"), rows.map { it.key })
    }

    @Test
    fun aStuckGoalShowsEvenWhenAnActivityItemCoversIt() {
        val goals = listOf(goal("g", "failed"))
        val activity = listOf(entry("t", "in_progress", type = "goal_task", link = ActivityLink("outcome", "g")))
        assertEquals(setOf("t", "outcome:g"), mergeInProgress(activity, goals, emptyList(), emptyMap()).mapTo(HashSet()) { it.key })
    }

    @Test
    fun aRowOpensOnlyAGoalAndPrefersTheShortWording() {
        val rows = mergeInProgress(
            activity = listOf(
                entry("goal-task", "in_progress", type = "goal_task", link = ActivityLink("outcome", "g1"),
                    digest = ActivityCardText(title = "Short title", brief = "Short brief"), reason = "long reason"),
                entry("request", "waiting", reason = "Waiting for a reply", doing = "Reading"),
                entry("doing-only", "in_progress", doing = "Reading the file"),
            ),
            goals = listOf(goal("g2", "running")),
            queue = emptyList(),
            digests = mapOf("g2" to ActivityCardText(brief = "Goal brief")),
        ).associateBy { it.key }
        assertEquals("g1", rows.getValue("goal-task").outcomeId)
        assertEquals("Short title", rows.getValue("goal-task").title)
        assertEquals("Short brief", rows.getValue("goal-task").brief)
        assertNull(rows.getValue("request").outcomeId)
        assertEquals("Waiting for a reply", rows.getValue("request").brief)
        assertEquals("Reading the file", rows.getValue("doing-only").brief)
        assertEquals("g2", rows.getValue("outcome:g2").outcomeId)
        assertEquals("Goal brief", rows.getValue("outcome:g2").brief)
    }

    @Test
    fun completedIsFinishedWorkNotOnTheOwnersListNewestFirst() {
        val rows = completedActivity(
            listOf(
                entry("old", "completed", at = "2030-01-01T00:00:00Z"),
                entry("new", "accepted", at = "2030-01-02T00:00:00Z"),
                entry("running", "in_progress"),
                entry("on-list", "completed", needsOwner = true),
                entry("tie-b", "completed", at = "2030-01-01T12:00:00Z"),
                entry("tie-a", "completed", at = "2030-01-01T12:00:00Z"),
            ),
        )
        assertEquals(listOf("new", "tie-a", "tie-b", "old"), rows.map { it.key })
        assertTrue(completedActivity(null).isEmpty())
    }

    @Test
    fun lanesGroupByBotWithTheMostRecentLaneFirstAndCountBlockedRows() {
        val rows = mergeInProgress(
            listOf(
                entry("a-old", "in_progress", botId = "bot-a", at = "2030-01-01T00:00:00Z"),
                entry("b-new", "in_progress", botId = "bot-b", at = "2030-01-02T00:00:00Z"),
                entry("a-blocked", "blocked", botId = "bot-a", at = "2030-01-01T10:00:00Z"),
                entry("a-failed", "failed", botId = "bot-a", at = "2030-01-01T09:00:00Z"),
                entry("a-waiting", "waiting", botId = "bot-a", at = "2030-01-01T08:00:00Z"), // held up by time, not blocked
            ),
            emptyList(), emptyList(), emptyMap(),
        )
        val lanes = activityLanes(rows)
        assertEquals(listOf<String?>("bot-b", "bot-a"), lanes.map { it.botId })
        assertEquals(listOf("a-blocked", "a-failed", "a-waiting", "a-old"), lanes[1].rows.map { it.key })
        assertEquals(0, lanes[0].blocked)
        assertEquals(2, lanes[1].blocked)
    }

    @Test
    fun lanesStopAtTheRowLimitButBlockedCountsStayTruthful() {
        val rows = (1..8).map {
            ActivityRow("k$it", "bot-a", "T$it", if (it == 1) "blocked" else "in_progress", "", "2030-01-01T0$it:00:00Z", null)
        }.sortedByDescending { it.lastActivityAt }
        val lanes = activityLanes(rows, limit = 5)
        assertEquals(listOf("k8", "k7", "k6", "k5", "k4"), lanes.single().rows.map { it.key })
        assertEquals(1, lanes.single().blocked) // k1 is past the limit but still counted
    }

    @Test
    fun aWorkWithNoBotFormsItsOwnLane() {
        val lanes = activityLanes(listOf(ActivityRow("k", null, "T", "waiting", "", "2030-01-01T00:00:00Z", null)))
        assertNull(lanes.single().botId)
    }

    @Test
    fun upcomingPutsPreparationFirstThenTheEarliestTarget() {
        val sorted = sortUpcoming(
            listOf(
                upcoming("due-late", "due_soon", "2030-01-05T00:00:00Z"),
                upcoming("prep-late", "prepare_now", "2030-01-04T00:00:00Z"),
                upcoming("due-early", "due_soon", "2030-01-03T00:00:00Z"),
                upcoming("prep-early", "prepare_now", "2030-01-03T00:00:00Z"),
            ),
        )
        assertEquals(listOf("prep-early", "prep-late", "due-early", "due-late"), sorted.map { it.outcome.id })
    }

    // --- wording ---------------------------------------------------------------------------------------------

    @Test
    fun timesReadAsTodayTomorrowOrADate() {
        val cases = listOf(
            "2030-01-02T09:00:00Z" to ("今天 09:00" to "Today 09:00"),
            "2030-01-03T10:30:00+00:00" to ("明天 10:30" to "Tomorrow 10:30"),
            "2030-01-09T17:00:00Z" to ("1月09日 17:00" to "Jan 9 17:00"),
            "2029-12-05T18:00:00Z" to ("2029年12月05日 18:00" to "Dec 5, 2029 18:00"),
        )
        for ((iso, expected) in cases) {
            assertEquals(iso, expected.first, overviewTimeLabel(iso, now, ZoneOffset.UTC, chinese = true))
            assertEquals(iso, expected.second, overviewTimeLabel(iso, now, ZoneOffset.UTC, chinese = false))
        }
        assertNull(overviewTimeLabel(null, now, ZoneOffset.UTC, chinese = true))
        assertNull(overviewTimeLabel("soon", now, ZoneOffset.UTC, chinese = true))
    }

    @Test
    fun theDayIsJudgedInTheDevicesZone() {
        // 23:30 UTC on Jan 2 is already Jan 3 in Shanghai, so it reads as tomorrow there.
        val zone = ZoneOffset.ofHours(8)
        assertEquals("明天 07:30", overviewTimeLabel("2030-01-02T23:30:00Z", now, zone, chinese = true))
    }

    @Test
    fun waitingReadsInTheLargestWholeUnitAndTurnsStaleAfterADay() {
        val cases = listOf(
            "2030-01-02T12:00:00Z" to ("刚刚到达" to "Just arrived"),
            "2030-01-02T11:55:00Z" to ("已等待 5 分钟" to "Waiting 5m"),
            "2030-01-02T07:00:00Z" to ("已等待 5 小时" to "Waiting 5h"),
            "2029-12-26T12:00:00Z" to ("已等待 7 天" to "Waiting 7d"),
            "2030-01-03T12:00:00Z" to ("刚刚到达" to "Just arrived"), // a clock a little ahead never reads as negative
        )
        for ((iso, expected) in cases) {
            val waiting = checkNotNull(overviewWaiting(iso, now))
            assertEquals(iso, expected.first, waiting.label(chinese = true))
            assertEquals(iso, expected.second, waiting.label(chinese = false))
        }
        assertFalse(checkNotNull(overviewWaiting("2030-01-01T12:01:00Z", now)).stale)
        assertTrue(checkNotNull(overviewWaiting("2030-01-01T12:00:00Z", now)).stale)
        assertNull(overviewWaiting("never", now))
    }

    @Test
    fun fixedServerSentencesAreTranslatedAndEverythingElseIsLeftAlone() {
        assertEquals("请在桌面端核对验收条款。", inboxFactText("Review the criteria on Desktop.", chinese = true))
        assertEquals("Review the criteria on Desktop.", inboxFactText("Review the criteria on Desktop.", chinese = false))
        // A decision's own wording is written for that decision; it is never rewritten.
        assertEquals("Pick a vendor before Friday", inboxFactText("Pick a vendor before Friday", chinese = true))
        assertTrue(isTemplateInboxFact("Acceptance needs your review."))
        assertFalse(isTemplateInboxFact("The budget is not approved"))
        assertFalse(isTemplateInboxFact(""))
    }

    @Test
    fun countsStopAt99AndMarkPartialReads() {
        assertEquals("7", overviewCount(7))
        assertEquals("99", overviewCount(99))
        assertEquals("99+", overviewCount(100))
        assertEquals("12+", overviewCount(12, lowerBound = true))
        assertEquals("99+", overviewCount(150, lowerBound = true))
    }

    // --- rows that open a conversation, and folded sessions -------------------------------------------------

    @Test
    fun aRowOpensItsGoalOrItsConversationAndOtherLinksOpenNothing() {
        val rows = mergeInProgress(
            listOf(
                entry("channel", "in_progress", link = ActivityLink("channel", "ch1")),
                entry("conversation", "in_progress", link = ActivityLink("conversation", "cv1")),
                entry("goal", "in_progress", type = "goal_task", link = ActivityLink("outcome", "g1")),
                entry("routine", "in_progress", type = "routine", link = ActivityLink("routine", "rt1")),
                entry("blank", "in_progress", link = ActivityLink("channel", "")),
            ),
            emptyList(), emptyList(), emptyMap(),
        ).associateBy { it.key }
        assertEquals("ch1", rows.getValue("channel").conversationId)
        assertEquals("cv1", rows.getValue("conversation").conversationId)
        assertNull(rows.getValue("goal").conversationId)
        assertEquals("g1", rows.getValue("goal").outcomeId)
        assertNull(rows.getValue("routine").conversationId)
        assertNull(rows.getValue("blank").conversationId)
        assertEquals("ch1", conversationOfLink(ActivityLink("channel", "ch1")))
        assertNull(conversationOfLink(ActivityLink("outcome", "g1")))
    }

    @Test
    fun aRequestCarriesItsSessionsAndAGoalGetsItsSessionsOnOneRowOnly() {
        val activity = listOf(
            entry("request:run-1", "in_progress").copy(foldedWork = FoldedSessions(total = 2, working = 1, completed = 1)),
            entry("request:run-2", "in_progress").copy(foldedWork = FoldedSessions(total = 0)),
            entry("goal_task:a", "in_progress", type = "goal_task", at = "2030-01-01T05:00:00Z", link = ActivityLink("outcome", "g1")),
            entry("goal_task:b", "in_progress", type = "goal_task", at = "2030-01-01T01:00:00Z", link = ActivityLink("outcome", "g1")),
        )
        val rows = mergeInProgress(
            activity, listOf(goal("g2", "running")), emptyList(), emptyMap(),
            goalFolds = mapOf("g1" to FoldedSessions(total = 1, working = 1), "g2" to FoldedSessions(total = 3, completed = 3)),
        ).associateBy { it.key }
        assertEquals(SessionFold(FoldTarget.Request("run-1"), FoldedSessions(2, 1, 0, 0, 1)), rows.getValue("request:run-1").fold)
        assertNull(rows.getValue("request:run-2").fold) // nothing started
        // Two rows stand for goal g1; the newer one shows the sessions, the other does not repeat them.
        assertEquals(FoldTarget.Goal("g1"), rows.getValue("goal_task:a").fold?.target)
        assertNull(rows.getValue("goal_task:b").fold)
        // A goal that only the goal list stands for gets its sessions too.
        assertEquals(FoldTarget.Goal("g2"), rows.getValue("outcome:g2").fold?.target)
    }

    @Test
    fun completedWorkCarriesItsSessionsToo() {
        val rows = completedActivity(
            listOf(entry("goal_task:a", "completed", type = "goal_task", link = ActivityLink("outcome", "g1"))),
            goalFolds = mapOf("g1" to FoldedSessions(total = 2, completed = 2)),
        )
        assertEquals(FoldTarget.Goal("g1"), rows.single().fold?.target)
    }

    @Test
    fun theFoldedLineSaysHowManySessionsAndWhatTheyAreDoing() {
        val summary = FoldedSessions(total = 4, working = 1, waitingOwner = 1, failed = 1, completed = 1)
        assertEquals(
            "Includes 4 DSH-WEB sessions: 1 working · 1 waiting for an answer · 1 failed · 1 completed",
            foldedSummaryText(summary, chinese = false),
        )
        assertEquals(
            "含 4 个 DSH-WEB 会话：1 个进行中 · 1 个等待回答 · 1 个出错 · 1 项已完成",
            foldedSummaryText(summary, chinese = true),
        )
        // States with nothing in them are left out; a plain total has no colon.
        assertEquals("Includes 2 DSH-WEB sessions: 2 completed", foldedSummaryText(FoldedSessions(total = 2, completed = 2), false))
        assertEquals("Includes 1 DSH-WEB sessions", foldedSummaryText(FoldedSessions(total = 1), false))
    }

    // --- plugin sessions -------------------------------------------------------------------------------------

    @Test
    fun sessionsAreInProgressUntilTheyEndAndNeverShowTwice() {
        val sessions = listOf(
            session("working", "working"),
            session("asking", "waiting_owner"),
            session("stale", "unknown"),
            session("done", "completed"),
            session("cut", "interrupted"),
            session("over", "ended"),
            session("listed", "waiting_owner", needsOwner = true), // already on the owner's list
            session("listed-done", "completed", needsOwner = true),
        )
        assertEquals(listOf("working", "asking", "stale"), activeSessions(sessions).map { it.id })
        assertEquals(listOf("done", "cut", "over"), finishedSessions(sessions).map { it.id })
    }

    @Test
    fun sessionsGroupByWorkspaceInArrivalOrderAndAStaleAccountWithoutSessionsKeepsAGroup() {
        val groups = sessionGroups(
            listOf(
                session("a", "working", workspaceId = "w1", workspaceName = "  Docs "),
                session("b", "working", workspaceId = "w2"),
                session("c", "working", workspaceId = "w1", workspaceName = "Docs"),
                session("hidden", "working", workspaceId = "w3", needsOwner = true),
            ),
            listOf(
                PluginSyncStatus("dsh-web", "acc", syncedAt = "2030-01-01T00:00:00Z", stale = true),
                PluginSyncStatus("dsh-web", "other", syncedAt = null, stale = true),
                PluginSyncStatus("dsh-web", "fine", stale = false),
            ),
        )
        assertEquals(listOf("Docs", "w2", null), groups.map { it.workspace })
        assertEquals(listOf("a", "c"), groups.first().sessions.map { it.id })
        // The account with sessions marks its groups; the stale account with none gets a group of its own.
        assertTrue(groups[0].stale != null && groups[1].stale != null)
        assertEquals("other", groups[2].account)
        assertTrue(groups[2].sessions.isEmpty())
    }

    @Test
    fun theDisplayLimitCutsSessionsButKeepsAStaleGroup() {
        val groups = sessionGroups(
            listOf(session("a", "working", workspaceId = "w1"), session("b", "working", workspaceId = "w1"), session("c", "working", workspaceId = "w2")),
            listOf(PluginSyncStatus("dsh-web", "gone", stale = true)),
        )
        val limited = limitSessionGroups(groups, limit = 1)
        assertEquals(listOf("a"), limited.flatMap { it.sessions }.map { it.id })
        assertEquals(listOf("w1", null), limited.map { it.workspace }) // w2 is cut whole; the stale group stays
        assertEquals(3, limitSessionGroups(groups, Int.MAX_VALUE).sumOf { it.sessions.size })
    }

    @Test
    fun theNoticesNameEachStalePluginOnce() {
        val notices = sessionNotices(
            listOf(
                PluginSyncStatus("dsh-web", "a", stale = true, webhook = false),
                PluginSyncStatus("dsh-web", "b", stale = true, webhook = false),
                PluginSyncStatus("other-tool", "c", stale = false, webhook = true),
            ),
        )
        assertEquals(listOf("DSH-WEB"), notices.interrupted)
        assertEquals(SessionNotices(emptyList()), sessionNotices(emptyList()))
    }

    @Test
    fun pluginAndWorkspaceNamesFallBackToWhatTheServerSent() {
        assertEquals("DSH-WEB", pluginSourceName("dsh-web"))
        assertEquals("some-tool", pluginSourceName("some-tool"))
        assertEquals("Docs", sessionWorkspace(" Docs ", "w1"))
        assertEquals("w1", sessionWorkspace("  ", "w1"))
        assertEquals("w1", sessionWorkspace(null, "w1"))
    }

    @Test
    fun onlyASessionKeyYieldsAnAcknowledgeId() {
        assertEquals("1b9d", sessionIdOfKey("plugin_work:1b9d"))
        assertNull(sessionIdOfKey("request:1b9d"))
        assertNull(sessionIdOfKey("plugin_work:"))
    }

    // --- the gateway -----------------------------------------------------------------------------------------

    private class Recorder(val replies: (String) -> JsonObject) : MobileFeatureApi {
        val calls = mutableListOf<Pair<HttpMethod, String>>()
        val bodies = mutableListOf<JsonObject?>()
        override suspend fun request(method: HttpMethod, path: String, body: JsonObject?): JsonObject {
            calls += method to path
            bodies += body
            return replies(path)
        }
        override suspend fun upload(path: String, uri: String): JsonObject = error("Unexpected upload")
    }

    @Test
    fun needsMeReadsTheQueueAndUpcomingNoticesAndIgnoresWhatItDoesNotShow() = runBlocking {
        val api = Recorder {
            json(
                """{"items":[],"todoDigest":{"date":"2030-01-02","counts":{},"titles":[]},
                "todos":[{"key":"todo:a","attention":"overdue","urgency":"high","since":"2030-01-01T00:00:00.000Z",
                  "outcome":{"id":"a","kind":"todo","title":"Confirm figures","status":"open","revision":4,"botId":null,
                    "urgency":"high","tags":["audit","q4"],"dueAt":"2030-01-01T10:00:00.000Z","followUpAt":null,
                    "parentOutcome":{"id":"p","title":"Annual acceptance","kind":"standard"},
                    "kindMeta":{"summary":"Check the opening balance","createdVia":"agent_turn"},"attachments":[]}}],
                "upcomingTodos":[{"key":"up:b","reason":"prepare_now","targetAt":"2030-01-03T09:00:00.000Z","urgency":"normal",
                  "outcome":{"id":"b","kind":"todo","title":"Prepare the pricing","status":"open","revision":2,"botId":null}}]}""",
            )
        }
        val overview = checkNotNull(LiveFeatureGateway(api).needsMeOverview().getOrThrow())
        assertEquals(listOf(HttpMethod.GET to "/api/needs-me"), api.calls)
        val first = overview.todos.single()
        assertEquals("overdue", first.attention)
        assertEquals("high", first.outcome.urgency)
        assertEquals(listOf("audit", "q4"), first.outcome.tags)
        assertEquals("Annual acceptance", first.outcome.parentOutcome?.title)
        assertEquals("Check the opening balance", first.outcome.summary)
        assertEquals("prepare_now", overview.upcomingTodos.single().reason)
        assertNull(overview.upcomingTodos.single().outcome.parentOutcome)
    }

    @Test
    fun activityKeepsWhatTheListsShowAndIgnoresTheRest() = runBlocking {
        val api = Recorder {
            json(
                """{"truncated":false,"upcoming":[],"pluginWork":[],
                "items":[{"id":"goal_task:1","type":"goal_task","botId":"bot-a","title":"Archive","state":"blocked",
                  "reason":"Needs a credential","doing":null,"progress":{"done":1,"total":3},"lastActivityAt":"2030-01-01T00:00:00.000Z",
                  "nextCheckAt":null,"needsOwner":false,"link":{"type":"outcome","id":"g1"},"workerCount":2,
                  "digest":{"title":"Archive","brief":"Waiting for the credential"}},
                  {"id":"request:2","state":"a_state_from_a_newer_server"}],
                "outcomeDigests":{"g1":{"title":"Archive","brief":"Waiting for the credential"}}}""",
            )
        }
        val activity = checkNotNull(LiveFeatureGateway(api).outcomeActivity().getOrThrow())
        assertEquals(listOf(HttpMethod.GET to "/api/activity"), api.calls)
        assertEquals("Waiting for the credential", activity.outcomeDigests.getValue("g1").brief)
        val first = activity.items.first()
        assertEquals("blocked", first.state)
        assertEquals(ActivityLink("outcome", "g1"), first.link)
        assertEquals("Waiting for the credential", first.digest?.brief)
        // A newer server's state, and an item with little else, still read instead of failing the list.
        assertEquals("a_state_from_a_newer_server", activity.items[1].state)
        assertEquals("", activity.items[1].botId)
        assertFalse(activity.items[1].needsOwner)
    }

    @Test
    fun historyAsksForAllFinishedWork() = runBlocking {
        val api = Recorder { json("""{"items":[]}""") }
        LiveFeatureGateway(api).outcomeActivity(includeHistory = true).getOrThrow()
        assertEquals(listOf(HttpMethod.GET to "/api/activity?includeAll=true"), api.calls)
    }

    @Test
    fun pendingStepsAskTheServerForPendingOnly() = runBlocking {
        val api = Recorder { json("""{"items":[],"nextCursor":null}""") }
        LiveFeatureGateway(api).pendingOutcomeSteps().getOrThrow()
        assertEquals(listOf(HttpMethod.GET to "/api/v0/outcome-inbox?status=pending&limit=30"), api.calls)
    }

    @Test
    fun aServerWithoutTheRoutesReadsAsNullInsteadOfFailing() = runBlocking {
        val api = object : MobileFeatureApi {
            override suspend fun request(method: HttpMethod, path: String, body: JsonObject?): JsonObject =
                throw OutcomeGoRequestException(OutcomeGoError(status = 404, code = "not_found", message = "Not found"))
            override suspend fun upload(path: String, uri: String): JsonObject = error("Unexpected upload")
        }
        val gateway = LiveFeatureGateway(api)
        assertNull(gateway.needsMeOverview().getOrThrow())
        assertNull(gateway.outcomeActivity().getOrThrow())
        assertNull(gateway.pendingOutcomeSteps().getOrThrow())
    }

    @Test
    fun needsMeAlsoReadsRequestsSessionsAndTheSyncStatus() = runBlocking {
        val api = Recorder {
            json(
                """{"items":[{"key":"request:r1","source":"request","botId":"bot-a","title":"Send the contract","state":"no_follow_up",
                  "zone":"exception","reason":"Nobody picked this up","since":"2030-01-01T00:00:00.000Z",
                  "link":{"type":"channel","id":"ch1"}}],
                "pluginWork":[{"key":"plugin_work:w1","source":"plugin_work","zone":"blocked","state":"waiting_owner",
                  "attention":"question","title":"Fix the build","reason":"Which branch?","since":"2030-01-01T01:00:00.000Z",
                  "plugin":"dsh-web","account":"acc","workspaceId":"ws1","workspaceName":"Docs","origin":"bot","botId":"bot-a","revision":7}],
                "pluginWorkSync":[{"plugin":"dsh-web","account":"acc","syncedAt":"2030-01-01T00:30:00.000Z","stale":false,"webhook":false}],
                "todos":[],"todoDigest":null}""",
            )
        }
        val overview = checkNotNull(LiveFeatureGateway(api).needsMeOverview().getOrThrow())
        val request = overview.items.single()
        assertEquals("exception", request.zone)
        assertEquals("no_follow_up", request.state)
        assertEquals("Nobody picked this up", request.reason)
        assertEquals(ActivityLink("channel", "ch1"), request.link)
        val ask = overview.pluginWork.single()
        assertEquals("question", ask.attention)
        assertEquals("Docs", ask.workspaceName)
        assertEquals("bot", ask.origin)
        assertEquals(7, ask.revision)
        assertFalse(overview.pluginWorkSync!!.single().webhook)
    }

    @Test
    fun anOlderServerWithoutRequestsOrSessionsStillParses() = runBlocking {
        val api = Recorder { json("""{"items":[],"todos":[]}""") }
        val overview = checkNotNull(LiveFeatureGateway(api).needsMeOverview().getOrThrow())
        assertTrue(overview.items.isEmpty() && overview.pluginWork.isEmpty())
        assertNull(overview.pluginWorkSync) // absent, so the activity call's statuses can stand in
    }

    @Test
    fun activityAlsoReadsSessionsTheirSyncAndWhatIsFoldedUnderRequestsAndGoals() = runBlocking {
        val api = Recorder {
            json(
                """{"truncated":false,
                "items":[{"id":"request:run-1","type":"request","botId":"bot-a","title":"Ship it","state":"in_progress",
                  "lastActivityAt":"2030-01-01T00:00:00.000Z","needsOwner":false,"link":{"type":"channel","id":"ch1"},
                  "foldedWork":{"total":2,"working":1,"waitingOwner":0,"failed":0,"completed":1}}],
                "pluginWork":[{"id":"w1","plugin":"dsh-web","account":"acc","workspaceId":"ws1","workspaceName":"Docs",
                  "title":"Fix the build","summary":"Running tests","display":"working","attention":null,"origin":"external",
                  "lastActivityAt":"2030-01-01T02:00:00.000Z","syncedAt":"2030-01-01T02:01:00.000Z","needsOwner":false}],
                "pluginWorkSync":[{"plugin":"dsh-web","account":"acc","syncedAt":null,"stale":true,"webhook":true}],
                "outcomeFoldedWork":{"g1":{"total":3,"working":0,"waitingOwner":1,"failed":0,"completed":2}}}""",
            )
        }
        val activity = checkNotNull(LiveFeatureGateway(api).outcomeActivity().getOrThrow())
        assertEquals(2, activity.items.single().foldedWork?.total)
        val session = activity.pluginWork.single()
        assertEquals("working", session.display)
        assertEquals("Running tests", session.summary)
        assertTrue(activity.pluginWorkSync!!.single().stale)
        assertNull(activity.pluginWorkSync!!.single().syncedAt)
        assertEquals(1, activity.outcomeFoldedWork.getValue("g1").waitingOwner)
    }

    @Test
    fun confirmingASessionPostsItsRevisionToItsOwnPath() = runBlocking {
        val api = Recorder { json("""{"acknowledged":true,"revision":7}""") }
        LiveFeatureGateway(api).acknowledgePluginWork("1b9d-77", 7).getOrThrow()
        assertEquals(listOf(HttpMethod.POST to "/api/plugin-work/1b9d-77/acknowledge"), api.calls)
        assertEquals(7, api.bodies.single()?.get("revision")?.toString()?.toInt())
    }

    @Test
    fun aSessionThatChangedMeanwhileFailsWith409SoTheScreenCanReloadIt() = runBlocking {
        val api = object : MobileFeatureApi {
            override suspend fun request(method: HttpMethod, path: String, body: JsonObject?): JsonObject =
                throw OutcomeGoRequestException(OutcomeGoError(status = 409, code = "conflict", message = "changed"))
            override suspend fun upload(path: String, uri: String): JsonObject = error("Unexpected upload")
        }
        val failure = LiveFeatureGateway(api).acknowledgePluginWork("w", 1).exceptionOrNull()
        assertEquals(409, (failure as OutcomeGoRequestException).error.status)
    }

    @Test
    fun foldedSessionsAskForExactlyOneOwnerAndTheHistoryWhenWanted() = runBlocking {
        val api = Recorder {
            json(
                """{"items":[{"id":"w1","plugin":"dsh-web","account":"acc","workspaceId":"ws1","title":"Fix","display":"completed",
                "lastActivityAt":"2030-01-01T00:00:00.000Z","needsOwner":false}]}""",
            )
        }
        val gateway = LiveFeatureGateway(api)
        val sessions = gateway.foldedPluginWork(FoldTarget.Request("run-1")).getOrThrow()
        gateway.foldedPluginWork(FoldTarget.Goal("g 1"), includeHistory = true).getOrThrow()
        assertEquals(
            listOf(
                HttpMethod.GET to "/api/plugin-work?requestRunId=run-1",
                HttpMethod.GET to "/api/plugin-work?outcomeId=g+1&includeAll=true",
            ),
            api.calls,
        )
        assertEquals("completed", sessions.single().display)
    }

    @Test
    fun aServerWithoutFoldedSessionsShowsNoneInsteadOfFailing() = runBlocking {
        val api = object : MobileFeatureApi {
            override suspend fun request(method: HttpMethod, path: String, body: JsonObject?): JsonObject =
                throw OutcomeGoRequestException(OutcomeGoError(status = 404, code = "not_found", message = "Not found"))
            override suspend fun upload(path: String, uri: String): JsonObject = error("Unexpected upload")
        }
        assertEquals(emptyList<PluginSession>(), LiveFeatureGateway(api).foldedPluginWork(FoldTarget.Goal("g")).getOrThrow())
    }

    @Test
    fun pluginSessionsDecodeAgentTypeAndDigest() = runBlocking {
        val api = object : MobileFeatureApi {
            override suspend fun request(method: HttpMethod, path: String, body: JsonObject?): JsonObject =
                mobileJson.parseToJsonElement(
                    """
                    {
                      "items": [
                        {
                          "id": "plugin_work:1",
                          "plugin": "dsh-web",
                          "account": "local",
                          "workspaceId": "ws-1",
                          "title": "目前本项目的bot",
                          "agentType": "Codex",
                          "digest": { "title": "优化 DSH 会话标题", "brief": "正在同步历史记录" },
                          "display": "working"
                        }
                      ]
                    }
                    """.trimIndent(),
                ).jsonObject
            override suspend fun upload(path: String, uri: String): JsonObject = error("Unexpected upload")
        }
        val session = LiveFeatureGateway(api).foldedPluginWork(FoldTarget.Goal("g")).getOrThrow().single()
        assertEquals("Codex", session.agentType)
        assertEquals(ActivityCardText(title = "优化 DSH 会话标题", brief = "正在同步历史记录"), session.digest)
    }

    // --- the loader ------------------------------------------------------------------------------------------

    private class FakeGateway : FeatureGateway by UnsupportedFeatureGateway {
        var goalPages: List<OutcomeListPage?> = listOf(OutcomeListPage(emptyList()))
        var goalFailure: Throwable? = null
        var needsMe: Result<NeedsMeOverview?> = Result.success(null)
        var steps: Result<OutcomeInboxPage?> = Result.success(null)
        var activity: Result<ActivityOverview?> = Result.success(null)
        var historyAsked = false
        val cursors = mutableListOf<String?>()

        override suspend fun listOutcomes(cursor: String?, status: String?, query: String?, kinds: List<String>): Result<OutcomeListPage?> {
            cursors += cursor
            goalFailure?.let { return Result.failure(it) }
            return Result.success(goalPages[cursors.size - 1])
        }
        override suspend fun needsMeOverview() = needsMe
        override suspend fun pendingOutcomeSteps() = steps
        override suspend fun outcomeActivity(includeHistory: Boolean): Result<ActivityOverview?> {
            historyAsked = includeHistory
            return activity
        }
    }

    @Test
    fun theLoaderFollowsGoalPagesAndFillsEveryArea() = runBlocking {
        val gateway = FakeGateway().apply {
            goalPages = listOf(
                OutcomeListPage(listOf(goal("g1", "running"), goal("g2", "accepted")), nextCursor = "c1"),
                OutcomeListPage(listOf(goal("g2", "accepted"), goal("g3", "failed")), nextCursor = null),
            )
            needsMe = Result.success(NeedsMeOverview(listOf(attention("t", "today")), listOf(upcoming("u", "due_soon", "2030-01-03T00:00:00Z"))))
            steps = Result.success(OutcomeInboxPage(listOf(step("s", "g1"))))
            activity = Result.success(
                ActivityOverview(
                    items = listOf(entry("r1", "completed")),
                    outcomeDigests = mapOf("g3" to ActivityCardText(brief = "Blocked on a credential")),
                ),
            )
        }
        val overview = checkNotNull(loadOutcomeOverview(gateway).getOrThrow())
        assertEquals(listOf<String?>(null, "c1"), gateway.cursors)
        assertEquals(listOf("g1", "g2", "g3"), overview.goals.map { it.id })
        assertFalse(overview.goalsTruncated)
        assertEquals(1, overview.steps.size)
        assertEquals(1, overview.todos.size)
        assertEquals(1, overview.upcoming.size)
        assertEquals("Blocked on a credential", overview.digests.getValue("g3").brief)
        assertEquals(listOf("r1"), overview.activity?.map { it.id })
    }

    @Test
    fun theLoaderPassesTheHistoryChoiceOnAndKeepsAnUnsupportedActivityCallApart() = runBlocking {
        val gateway = FakeGateway()
        val overview = checkNotNull(loadOutcomeOverview(gateway, includeHistory = true).getOrThrow())
        assertTrue(gateway.historyAsked)
        // null means this server has no activity call, which differs from a call that returned nothing.
        assertNull(overview.activity)
        val empty = FakeGateway().apply { activity = Result.success(ActivityOverview()) }
        assertEquals(emptyList<ActivityEntry>(), checkNotNull(loadOutcomeOverview(empty).getOrThrow()).activity)
    }

    @Test
    fun theLoaderStopsAfterFivePagesAndSaysTheNumbersAreAFloor() = runBlocking {
        val gateway = FakeGateway().apply {
            goalPages = (1..5).map { OutcomeListPage(listOf(goal("g$it", "running")), nextCursor = "c$it") }
        }
        val overview = checkNotNull(loadOutcomeOverview(gateway).getOrThrow())
        assertEquals(5, gateway.cursors.size)
        assertTrue(overview.goalsTruncated)
    }

    @Test
    fun aMissingOptionalCallOnlyEmptiesItsOwnArea() = runBlocking {
        val gateway = FakeGateway().apply {
            goalPages = listOf(OutcomeListPage(listOf(goal("g1", "running"))))
            needsMe = Result.failure(IllegalStateException("boom"))
            steps = Result.failure(UnsupportedOperationException("no inbox"))
            activity = Result.failure(IllegalStateException("boom"))
        }
        val overview = checkNotNull(loadOutcomeOverview(gateway).getOrThrow())
        assertEquals(1, overview.goals.size)
        assertTrue(overview.steps.isEmpty() && overview.todos.isEmpty() && overview.upcoming.isEmpty() && overview.digests.isEmpty())
        assertNull(overview.activity)
    }

    @Test
    fun aFailedGoalListFailsTheOverviewAndNoOutcomeApiReadsAsNull() = runBlocking {
        val failing = FakeGateway().apply { goalFailure = IllegalStateException("offline") }
        assertEquals("offline", loadOutcomeOverview(failing).exceptionOrNull()?.message)

        val unsupported = FakeGateway().apply { goalPages = listOf(null) }
        assertNull(loadOutcomeOverview(unsupported).getOrThrow())
    }

    @Test
    fun theLoaderCarriesRequestsSessionsAndFoldsAndPrefersTheQueuesOwnSyncStatus() = runBlocking {
        val queueSync = PluginSyncStatus("dsh-web", "acc", stale = true)
        val activitySync = PluginSyncStatus("dsh-web", "acc", stale = false)
        val gateway = FakeGateway().apply {
            needsMe = Result.success(
                NeedsMeOverview(
                    items = listOf(request("r", "blocked", "2030-01-01T00:00:00Z")),
                    pluginWork = listOf(sessionAsk("q", "blocked", "2030-01-01T00:00:00Z")),
                    pluginWorkSync = listOf(queueSync),
                ),
            )
            activity = Result.success(
                ActivityOverview(
                    pluginWork = listOf(session("w", "working")),
                    pluginWorkSync = listOf(activitySync),
                    outcomeFoldedWork = mapOf("g1" to FoldedSessions(total = 1, working = 1)),
                ),
            )
        }
        val overview = checkNotNull(loadOutcomeOverview(gateway).getOrThrow())
        assertEquals(listOf("request:r"), overview.requests.map { it.key })
        assertEquals(listOf("plugin_work:q"), overview.sessionAsks.map { it.key })
        assertEquals(listOf("w"), overview.sessions.map { it.id })
        assertEquals(listOf(queueSync), overview.queueSync)
        assertEquals(listOf(activitySync), overview.activitySync)
        assertEquals(1, overview.outcomeFolded.getValue("g1").total)
    }

    @Test
    fun aQueueWithoutItsOwnSyncStatusUsesTheActivityCallsForTheNotices() = runBlocking {
        val activitySync = PluginSyncStatus("dsh-web", "acc", stale = true)
        val gateway = FakeGateway().apply {
            needsMe = Result.success(NeedsMeOverview())
            activity = Result.success(ActivityOverview(pluginWorkSync = listOf(activitySync)))
        }
        assertEquals(listOf(activitySync), checkNotNull(loadOutcomeOverview(gateway).getOrThrow()).queueSync)
    }

    @Test
    fun theLoaderLeavesTheNewAreasEmptyOnAServerThatHasNone() = runBlocking {
        val overview = checkNotNull(loadOutcomeOverview(FakeGateway()).getOrThrow())
        assertTrue(overview.requests.isEmpty() && overview.sessionAsks.isEmpty() && overview.sessions.isEmpty())
        assertTrue(overview.queueSync.isEmpty() && overview.activitySync.isEmpty() && overview.outcomeFolded.isEmpty())
    }
}
