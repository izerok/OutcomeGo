import XCTest
@testable import OutcomeGoCore

final class ActivityPanelTests: XCTestCase {
  private func decode<T: Decodable>(_ type: T.Type, _ json: String) throws -> T {
    try JSONDecoder().decode(type, from: Data(json.utf8))
  }

  // MARK: Status normalization (no "stuck" state ever reaches the screen)

  func testNormalizeFoldsLegacyAndUnknownIntoFallback() {
    XCTAssertEqual(ActivityStatus.normalize("waiting_approval"), .waitingApproval)
    XCTAssertEqual(ActivityStatus.normalize("stuck", fallback: .running), .running)
    XCTAssertEqual(ActivityStatus.normalize("stuck", fallback: .failed), .failed)
    XCTAssertEqual(ActivityStatus.normalize("nonsense"), .idle)
    XCTAssertEqual(ActivityStatus.normalize(nil, fallback: .queued), .queued)
    XCTAssertFalse(ActivityStatus.allCases.contains { $0.rawValue == "stuck" })
  }

  func testStatusPriorityOrdersExceptionsFirst() {
    XCTAssertLessThan(
      ActivityStatus.waitingApproval.priority, ActivityStatus.failed.priority)
    XCTAssertLessThan(ActivityStatus.failed.priority, ActivityStatus.running.priority)
    XCTAssertLessThan(ActivityStatus.running.priority, ActivityStatus.queued.priority)
    XCTAssertLessThan(ActivityStatus.submitted.priority, ActivityStatus.done.priority)
  }

  // MARK: Defensive decoding

  func testOverviewDecodingRecomputesPendingTotal() throws {
    let overview = try decode(
      ActivityPanelOverview.self,
      """
      {"global":{"pendingTotal":99,"pendingApprovals":2,"waitingTasks":3},
       "bots":[{"botId":"b1","name":"A","headlineStatus":"waiting_approval",
                "headlineText":"Waiting for your approval","sinceAt":"2026-12-16T00:00:00Z",
                "pendingApprovals":2,"waitingTasks":3,"runningCount":1,
                "headlineParams":{"pendingApprovals":2,"waitingTasks":3,"running":1}},
               {"botId":"","name":"ghost"}],
       "generatedAt":"2026-12-16T00:01:00Z","truncated":true}
      """)
    XCTAssertEqual(overview.global.pendingTotal, 5)
    XCTAssertEqual(overview.bots.count, 1)
    XCTAssertEqual(overview.bots[0].headlineStatus, .waitingApproval)
    XCTAssertEqual(overview.bots[0].headlineParams?.waitingTasks, 3)
    XCTAssertTrue(overview.truncated)
  }

  func testSummaryLegacyHeadlineFoldsIntoCounts() throws {
    let waiting = try decode(
      ActivityBotSummary.self,
      #"{"botId":"b","headlineStatus":"stuck","pendingApprovals":1,"runningCount":2}"#)
    XCTAssertEqual(waiting.headlineStatus, .waitingApproval)
    let running = try decode(
      ActivityBotSummary.self,
      #"{"botId":"b","headlineStatus":"stuck","pendingApprovals":0,"runningCount":2}"#)
    XCTAssertEqual(running.headlineStatus, .running)
    let idle = try decode(ActivityBotSummary.self, #"{"botId":"b"}"#)
    XCTAssertEqual(idle.headlineStatus, .idle)
    XCTAssertNil(idle.waitingTasks)
  }

  func testBotPanelDecodingFallbacks() throws {
    let panel = try decode(
      ActivityBotPanel.self,
      """
      {"summary":{"botId":"b","pendingApprovals":1,"waitingTasks":2},
       "scheduled":[{"id":"r1","name":"Daily","paused":true,"lastStatus":"stuck",
                     "nextRunAt":null,"lastRunAt":null,"lastDetail":null}],
       "today":[{"id":"t1","botId":"b","title":"Chat task","status":"stuck",
                 "startedAt":"2026-12-16T01:00:00Z","approvalId":"a1"}],
       "earlier":[],
       "approvals":[{"id":"a1","kind":"external_draft","title":"Review message draft · x",
                     "createdAt":"2026-12-16T01:00:00Z","expiresAt":null,
                     "bodyPreview":"masked ******** body"}],
       "goals":[{"id":"g1","title":"Ship","status":"running"}],
       "generatedAt":"2026-12-16T02:00:00Z","truncated":false}
      """)
    XCTAssertEqual(panel.scheduled[0].title, "Daily")
    XCTAssertEqual(panel.scheduled[0].lastResult, "stuck")
    XCTAssertNil(panel.scheduled[0].nextRunAt)
    // Legacy task status with an anchored approval reads as waiting.
    XCTAssertEqual(panel.today[0].status, .waitingApproval)
    XCTAssertEqual(panel.today[0].updatedAt, panel.today[0].startedAt)
    XCTAssertEqual(panel.approvals[0].body, "masked ******** body")
    XCTAssertEqual(panel.waitingTasks, 2)
    XCTAssertEqual(panel.goals[0].status, "running")
  }

  func testTaskDetailDecodingAndDefaultOp() throws {
    let detail = try decode(
      ActivityTaskDetail.self,
      """
      {"task":{"id":"t1","title":"Task","status":"running","startedAt":"2026-12-16T01:00:00Z"},
       "ops":[{"id":"o1","kind":"reasoning","title":"Thinking","status":"done",
               "repeatCount":4,"startedAt":"2026-12-16T01:00:00Z",
               "endedAt":"2026-12-16T01:00:30Z"},
              {"id":"o2","kind":"command","title":"Run command","status":"failed",
               "command":"curl -H 'Authorization: ********'","exitCode":3,
               "output":"boom","startedAt":"2026-12-16T01:01:00Z"},
              {"id":"o3","kind":"approval","title":"Waiting for approval",
               "status":"waiting_approval","approvalId":"a1",
               "startedAt":"2026-12-16T01:02:00Z"}],
       "truncated":false}
      """)
    XCTAssertEqual(detail.ops.count, 3)
    XCTAssertEqual(detail.ops[1].exitCode, 3)
    XCTAssertEqual(detail.ops[0].durationSeconds, 30)
    // Waiting beats failed for the default selection.
    XCTAssertEqual(activityDefaultOpID(detail.ops), "o3")
    XCTAssertNil(activityDefaultOpID([]))
  }

  func testDefaultOpFallsBackToLastNonQueued() throws {
    let detail = try decode(
      ActivityTaskDetail.self,
      """
      {"ops":[{"id":"o1","kind":"tool","title":"Call tool","status":"done","startedAt":""},
              {"id":"o2","kind":"tool","title":"Call tool","status":"queued","startedAt":""}]}
      """)
    XCTAssertEqual(activityDefaultOpID(detail.ops), "o1")
  }

  func testApprovalDecisionDecoding() throws {
    let decision = try decode(
      ActivityApprovalDecision.self,
      #"{"id":"a1","kind":"external_draft","action":"approve","status":"approved","pending":false,"idempotent":true}"#)
    XCTAssertEqual(decision.status, "approved")
    XCTAssertTrue(decision.idempotent)
    XCTAssertFalse(decision.pending)
  }

  // MARK: Sorting and waiting-task resolution

  func testSortTasksExceptionsFirstNewestInsideBand() throws {
    let panel = try decode(
      ActivityBotPanel.self,
      """
      {"today":[
        {"id":"done","status":"done","startedAt":"2026-12-16T03:00:00Z","updatedAt":"2026-12-16T03:00:00Z"},
        {"id":"run-old","status":"running","startedAt":"2026-12-16T01:00:00Z","updatedAt":"2026-12-16T01:00:00Z"},
        {"id":"wait","status":"waiting_approval","startedAt":"2026-12-16T00:00:00Z","updatedAt":"2026-12-16T00:00:00Z"},
        {"id":"run-new","status":"running","startedAt":"2026-12-16T02:00:00Z","updatedAt":"2026-12-16T02:00:00Z"},
        {"id":"fail","status":"failed","startedAt":"2026-12-16T00:30:00Z","updatedAt":"2026-12-16T00:30:00Z"}]}
      """)
    XCTAssertEqual(
      sortActivityTasks(panel.today).map(\.id),
      ["wait", "fail", "run-new", "run-old", "done"])
  }

  func testResolveWaitingTasks() {
    XCTAssertEqual(
      resolveActivityWaitingTasks(
        explicit: 4, pendingApprovals: 9, approvalCount: 1, waitingTaskCount: 0), 4)
    XCTAssertEqual(
      resolveActivityWaitingTasks(
        explicit: nil, pendingApprovals: 5, approvalCount: 2, waitingTaskCount: 1), 3)
    XCTAssertEqual(
      resolveActivityWaitingTasks(
        explicit: nil, pendingApprovals: nil, approvalCount: nil, waitingTaskCount: 2), 2)
    XCTAssertEqual(
      resolveActivityWaitingTasks(
        explicit: nil, pendingApprovals: 1, approvalCount: 3, waitingTaskCount: 0), 0)
  }

  func testApprovalLandingTab() {
    XCTAssertEqual(activityApprovalLandingTab(actionableApprovals: 1), .approvals)
    XCTAssertEqual(activityApprovalLandingTab(actionableApprovals: 0), .activity)
  }

  // MARK: Headline derivation

  func testHeadlineWaitingWithApprovals() throws {
    let summary = try decode(
      ActivityBotSummary.self,
      """
      {"botId":"b","headlineStatus":"waiting_approval",
       "headlineText":"Waiting for your approval · 2 项待批",
       "sinceAt":"2026-12-16T00:00:00Z","pendingApprovals":2,"waitingTasks":0,
       "headlineParams":{"pendingApprovals":2,"waitingTasks":0,"running":1}}
      """)
    let now = ActivityDate.parse("2026-12-16T00:26:04Z")!
    let headline = ActivityHeadline.resolve(summary: summary, now: now)
    XCTAssertEqual(headline.labelKey, "Waiting for your approval")
    XCTAssertEqual(headline.rest, .toApprove(2))
    XCTAssertEqual(headline.elapsedSeconds, 26 * 60 + 4)
  }

  func testHeadlineWaitingWithoutApprovalObject() throws {
    let summary = try decode(
      ActivityBotSummary.self,
      """
      {"botId":"b","headlineStatus":"waiting_approval","headlineText":"等你批准",
       "pendingApprovals":0,"waitingTasks":1,
       "headlineParams":{"pendingApprovals":0,"waitingTasks":1,"running":0}}
      """)
    let headline = ActivityHeadline.resolve(summary: summary, now: .now)
    XCTAssertEqual(headline.labelKey, "Waiting for you")
    XCTAssertEqual(headline.rest, .waitingOnYou(1))
  }

  func testHeadlineRunningAndIdleAndUnknown() throws {
    let running = try decode(
      ActivityBotSummary.self,
      """
      {"botId":"b","headlineStatus":"running","headlineText":"Running",
       "sinceAt":"2026-12-16T00:00:00Z","runningCount":3,
       "headlineParams":{"pendingApprovals":0,"waitingTasks":0,"running":3}}
      """)
    XCTAssertEqual(
      ActivityHeadline.resolve(summary: running, now: .now).rest, .tasks(3))
    let idle = try decode(ActivityBotSummary.self, #"{"botId":"b"}"#)
    let idleHeadline = ActivityHeadline.resolve(summary: idle, now: .now)
    XCTAssertEqual(idleHeadline.labelKey, "Idle")
    XCTAssertNil(idleHeadline.elapsedSeconds)
    XCTAssertEqual(
      ActivityHeadline.resolve(summary: nil, now: .now, unknown: true).labelKey,
      "Status unknown")
  }

  func testHeadlineRestStripsStatusWords() {
    XCTAssertEqual(
      activityHeadlineRest("等你批准 · 发送邮件", label: "Waiting for your approval"),
      "发送邮件")
    XCTAssertEqual(activityHeadlineRest("卡住 · 等外部条件", label: "Failed"), "等外部条件")
    XCTAssertEqual(activityHeadlineRest("Running · Running", label: "Running"), "")
    XCTAssertEqual(activityHeadlineRest("", label: "Idle"), "")
  }

  // MARK: Elapsed formatting

  func testElapsedFormatting() {
    XCTAssertEqual(ActivityDate.formatElapsedClock(0), "0:00")
    XCTAssertEqual(ActivityDate.formatElapsedClock(26 * 60 + 4), "26:04")
    XCTAssertEqual(ActivityDate.formatElapsedClock(3723), "1:02:03")
    XCTAssertEqual(ActivityDate.formatElapsedClock(-5), "0:00")
    XCTAssertEqual(ActivityDate.formatElapsedCoarse(45), "45s")
    XCTAssertEqual(ActivityDate.formatElapsedCoarse(40 * 60), "40m")
    XCTAssertEqual(ActivityDate.formatElapsedCoarse(2 * 3600 + 5 * 60), "2h 5m")
    XCTAssertEqual(ActivityDate.formatElapsedCoarse(3 * 24 * 3600), "3d")
    let now = ActivityDate.parse("2026-12-16T01:00:00.500Z")!
    XCTAssertEqual(
      ActivityDate.elapsedSeconds(since: "2026-12-16T00:00:00Z", now: now), 3600)
    XCTAssertNil(ActivityDate.elapsedSeconds(since: "not-a-date", now: now))
    XCTAssertNil(ActivityDate.elapsedSeconds(since: nil, now: now))
  }

  // MARK: Approval naming and guidance

  func testApproveLabelsNameTheThing() {
    XCTAssertEqual(activityApproveLabelKey(kind: "external_draft"), "Approve and send")
    XCTAssertEqual(activityApproveLabelKey(kind: "credential_read"), "Approve reading")
    XCTAssertEqual(activityApproveLabelKey(kind: "network_policy"), "Approve rules")
    XCTAssertEqual(activityApproveLabelKey(kind: "outcome_approval"), "Approve goal")
    XCTAssertEqual(activityApproveLabelKey(kind: "human_action"), "Approve")
    XCTAssertEqual(activityApproveLabelKey(kind: nil), "Approve")
    XCTAssertTrue(isExternalApprovalKind("external_send"))
    XCTAssertFalse(isExternalApprovalKind("credential_read"))
  }

  func testApprovalGuidanceByCode() {
    XCTAssertEqual(
      activityApprovalGuidanceKey(code: "approval_needs_selection"),
      "Choose which saved login may be read on the approval card in chat.")
    XCTAssertEqual(
      activityApprovalGuidanceKey(code: "approval_expired"),
      "This approval has expired. Ask the bot to request it again.")
    XCTAssertNil(activityApprovalGuidanceKey(code: "internal_error"))
    XCTAssertNil(activityApprovalGuidanceKey(code: nil))
  }

  // MARK: Enum and template labels

  func testEnumLabels() {
    XCTAssertEqual(activityOpKindLabelKey(kind: "command"), "Command")
    XCTAssertEqual(activityOpKindLabelKey(kind: "reasoning"), "Thinking")
    XCTAssertEqual(activityOpKindLabelKey(kind: "mystery"), "Step")
    XCTAssertEqual(activityGoalStatusLabelKey(status: "review_pending"),
      "Submitted · awaiting review")
    XCTAssertNil(activityGoalStatusLabelKey(status: "mystery"))
    XCTAssertEqual(activityLastResultLabelKey(result: "success"), "Done")
    XCTAssertEqual(activityLastResultLabelKey(result: "stuck"), "Failed")
    XCTAssertNil(activityLastResultLabelKey(result: nil))
    XCTAssertEqual(activityNetworkModeLabelKey(mode: "lan"), "Local network only")
    XCTAssertNil(activityNetworkModeLabelKey(mode: "mystery"))
  }

  func testTemplateKeys() {
    XCTAssertEqual(activityPanelTemplateKey(text: "Run command"), "Run command")
    XCTAssertEqual(activityPanelTemplateKey(text: "Stuck, needs attention"), "Failed")
    XCTAssertNil(activityPanelTemplateKey(text: "Some free-form task title"))
    let parts = activityApprovalTitleParts(title: "Approve goal · ********")
    XCTAssertEqual(parts?.key, "Approve goal")
    XCTAssertEqual(parts?.rest, "********")
    XCTAssertNil(activityApprovalTitleParts(title: "Free text title"))
  }

  func testOpSubtitleNeverLeaksCommand() throws {
    let detail = try decode(
      ActivityTaskDetail.self,
      """
      {"ops":[{"id":"o1","kind":"command","title":"Run command",
               "command":"rm -rf ********","status":"done",
               "startedAt":"2026-12-16T01:00:00Z","endedAt":"2026-12-16T01:00:05Z"},
              {"id":"o2","kind":"reasoning","title":"Thinking","status":"done",
               "repeatCount":3,"startedAt":"2026-12-16T01:00:00Z",
               "endedAt":"2026-12-16T01:00:09Z"},
              {"id":"o3","kind":"tool","title":"Search the web","status":"done",
               "startedAt":"2026-12-16T01:00:00Z","endedAt":"2026-12-16T01:00:07Z"}]}
      """)
    // "Run command" already contains the kind word; duration shows instead.
    let command = activityOpSubtitle(op: detail.ops[0])
    XCTAssertNil(command.kindKey)
    XCTAssertEqual(command.durationSeconds, 5)
    let thinking = activityOpSubtitle(op: detail.ops[1])
    XCTAssertNil(thinking.kindKey)
    XCTAssertEqual(thinking.repeatCount, 3)
    let tool = activityOpSubtitle(op: detail.ops[2])
    XCTAssertNil(tool.kindKey)
    XCTAssertEqual(tool.durationSeconds, 7)
  }

  // MARK: Live-refresh topics and endpoints

  func testShouldRefreshActivityTopics() {
    XCTAssertTrue(shouldRefreshActivity(topic: "run.updated"))
    XCTAssertTrue(shouldRefreshActivity(topic: "approval.created"))
    XCTAssertTrue(shouldRefreshActivity(topic: "outcome.updated"))
    XCTAssertTrue(shouldRefreshActivity(topic: "snapshot.required"))
    XCTAssertFalse(shouldRefreshActivity(topic: "notification.presence.changed"))
    XCTAssertFalse(shouldRefreshActivity(topic: "memory.changed"))
  }

  func testEndpointPaths() {
    XCTAssertEqual(ActivityPanelAPI.overviewPath, "/api/activity/panel")
    XCTAssertEqual(ActivityPanelAPI.botPath("b 1"), "/api/activity/panel/bots/b%201")
    XCTAssertEqual(ActivityPanelAPI.taskPath("t/1"), "/api/activity/panel/tasks/t%2F1")
    XCTAssertEqual(
      ActivityPanelAPI.decisionPath("a1", approve: true),
      "/api/activity/panel/approvals/a1/approve")
    XCTAssertEqual(
      ActivityPanelAPI.decisionPath("a1", approve: false),
      "/api/activity/panel/approvals/a1/reject")
    XCTAssertEqual(
      ActivityPanelAPI.dismissPath("t/1"), "/api/activity/panel/tasks/t%2F1/dismiss")
  }

  func testWaitWithoutApprovalIsNotCalledAnApproval() throws {
    func task(_ approval: String?) throws -> ActivityTaskSummary {
      let extra = approval.map { ",\"approvalId\":\"\($0)\"" } ?? ""
      let json = "{\"id\":\"t1\",\"botId\":\"b\",\"title\":\"x\",\"status\":\"waiting_approval\","
        + "\"startedAt\":\"2026-12-17T00:00:00Z\",\"updatedAt\":\"2026-12-17T00:00:00Z\"\(extra)}"
      return try JSONDecoder().decode(ActivityTaskSummary.self, from: Data(json.utf8))
    }
    XCTAssertEqual(try task(nil).statusLabelKey, "Waiting for you")
    XCTAssertEqual(try task("a1").statusLabelKey, "Waiting for your approval")
  }

  func testOnlyFinishedStatesAreDismissable() {
    for status in [ActivityStatus.running, .verifying, .queued] {
      XCTAssertFalse(status.isDismissable, "\(status) is live")
    }
    for status in [ActivityStatus.failed, .done, .stopped, .submitted, .waitingApproval, .idle] {
      XCTAssertTrue(status.isDismissable, "\(status) is finished")
    }
  }
}
