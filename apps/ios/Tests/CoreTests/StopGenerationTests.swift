import XCTest
@testable import OutcomeGoCore

final class StopGenerationTests: XCTestCase {
  private func run(_ id: String, _ status: String) -> Run {
    Run(id: id, botId: "bot", channelId: "chan", status: status)
  }

  func testTrailingActionMatrix() {
    // A draft always keeps Send, even mid-reply: sending steers the run.
    XCTAssertEqual(ComposerTrailingAction.resolve(hasContent: true, stopAvailable: true), .send)
    XCTAssertEqual(ComposerTrailingAction.resolve(hasContent: true, stopAvailable: false), .send)
    // Empty draft: Stop replaces the mic only while a reply can be stopped.
    XCTAssertEqual(ComposerTrailingAction.resolve(hasContent: false, stopAvailable: true), .stop)
    XCTAssertEqual(
      ComposerTrailingAction.resolve(hasContent: false, stopAvailable: false), .microphone)
  }

  func testStopPathsEscapeSegments() {
    XCTAssertEqual(StopGeneration.cancelRunPath("run-1"), "/api/v0/runs/run-1/cancel")
    XCTAssertEqual(
      StopGeneration.stopRoundPath("chan/1"), "/api/v0/channels/chan%2F1/round/stop")
  }

  func testDirectChatTargetIsLatestRunningRunOnly() {
    // Queued runs behind the reply are kept: only the generating run stops.
    XCTAssertEqual(
      StopGeneration.directChatTarget(
        in: [run("a", "running"), run("b", "queued"), run("c", "queued")])?.id, "a")
    // Several running runs: the latest in snapshot order wins, matching the
    // snapshot index's active-run selection.
    XCTAssertEqual(
      StopGeneration.directChatTarget(
        in: [run("a", "running"), run("b", "queued"), run("c", "running")])?.id, "c")
    // Nothing generating means nothing to stop, even with a queue.
    XCTAssertNil(StopGeneration.directChatTarget(in: [run("a", "queued")]))
    XCTAssertNil(StopGeneration.directChatTarget(in: []))
  }

  func testRoutineRunNeverBecomesTheStopTarget() {
    var routine = run("r", "running")
    routine.origin = "routine"
    XCTAssertNil(StopGeneration.directChatTarget(in: [routine]))
    XCTAssertFalse(StopGeneration.offersStop(channelKind: "group", activeRuns: [routine]))
    XCTAssertNil(
      StopGeneration.plan(
        channelKind: "group", channelId: "chan", choice: .current, activeRuns: [routine]))
    // The generating member behind the routine is still the target.
    XCTAssertEqual(
      StopGeneration.directChatTarget(in: [run("a", "running"), routine])?.id, "a")
  }

  func testOffersStopByChannelKind() {
    let running = [run("a", "running")]
    let queued = [run("a", "queued")]
    XCTAssertTrue(StopGeneration.offersStop(channelKind: "bot_dm", activeRuns: running))
    XCTAssertFalse(StopGeneration.offersStop(channelKind: "bot_dm", activeRuns: queued))
    XCTAssertFalse(StopGeneration.offersStop(channelKind: "bot_dm", activeRuns: []))
    // A group offers Stop only while a member is generating; a queued-only
    // round is preserved work with nothing to stop yet.
    XCTAssertFalse(StopGeneration.offersStop(channelKind: "group", activeRuns: queued))
    XCTAssertTrue(StopGeneration.offersStop(channelKind: "group", activeRuns: running))
    XCTAssertFalse(StopGeneration.offersStop(channelKind: "group", activeRuns: []))
    // Bot-to-bot and external chats never offer Stop.
    XCTAssertFalse(StopGeneration.offersStop(channelKind: "agent_dm", activeRuns: running))
    XCTAssertFalse(StopGeneration.offersStop(channelKind: "external_dm", activeRuns: running))
  }

  func testGroupStopCurrentCancelsOnlyTheGeneratingMember() {
    let runs = [run("a", "running"), run("b", "queued")]
    let plan = StopGeneration.plan(
      channelKind: "group", channelId: "chan", choice: .current, activeRuns: runs)
    XCTAssertEqual(plan?.path, "/api/v0/runs/a/cancel")
    XCTAssertEqual(plan?.targetedRunIds, ["a"])
    XCTAssertEqual(plan?.isRoundStop, false)
  }

  func testGroupStopAllStopsTheWholeRound() {
    let runs = [run("a", "running"), run("b", "queued")]
    let plan = StopGeneration.plan(
      channelKind: "group", channelId: "chan", choice: .all, activeRuns: runs)
    XCTAssertEqual(plan?.path, "/api/v0/channels/chan/round/stop")
    XCTAssertEqual(
      plan?.body, .object(["expectedRunIds": .array([.string("a"), .string("b")])]))
    // Only the running member settles the stop: the queued follow-up is
    // preserved by the server and must not wedge the button in
    // "Stopping…" until the timeout.
    XCTAssertEqual(plan?.targetedRunIds, ["a"])
    XCTAssertEqual(plan?.isRoundStop, true)
  }

  func testGroupStopAllExcludesRoutineRuns() {
    // A group routine's member runs carry origin "group"; the server
    // marks the chain, and that mark keeps it out of the stop entirely.
    var routineMember = run("r", "running")
    routineMember.origin = "group"
    routineMember.routine = true
    XCTAssertFalse(
      StopGeneration.offersStop(channelKind: "group", activeRuns: [routineMember]))
    XCTAssertNil(
      StopGeneration.plan(
        channelKind: "group", channelId: "chan", choice: .all, activeRuns: [routineMember]))
    XCTAssertNil(
      StopGeneration.plan(
        channelKind: "group", channelId: "chan", choice: .current,
        activeRuns: [routineMember]))
    // The reply generating alongside it is still stoppable, and stop-all
    // neither names nor waits for the routine member.
    let plan = StopGeneration.plan(
      channelKind: "group", channelId: "chan", choice: .all,
      activeRuns: [routineMember, run("a", "running"), run("b", "queued")])
    XCTAssertEqual(
      plan?.body, .object(["expectedRunIds": .array([.string("a"), .string("b")])]))
    XCTAssertEqual(plan?.targetedRunIds, ["a"])
  }

  func testGroupStopCurrentWithNobodyGeneratingNeverEscalatesToStopAll() {
    XCTAssertNil(
      StopGeneration.plan(
        channelKind: "group", channelId: "chan", choice: .current,
        activeRuns: [run("b", "queued")]))
    XCTAssertNil(
      StopGeneration.plan(
        channelKind: "group", channelId: "chan", choice: .all, activeRuns: []))
    XCTAssertNil(
      StopGeneration.plan(
        channelKind: "agent_dm", channelId: "chan", choice: .all,
        activeRuns: [run("a", "running")]))
  }

  func testDirectChatPlanIgnoresTheGroupChoice() {
    let plan = StopGeneration.plan(
      channelKind: "bot_dm", channelId: "chan", choice: .current,
      activeRuns: [run("a", "running"), run("b", "queued")])
    XCTAssertEqual(plan?.path, "/api/v0/runs/a/cancel")
    XCTAssertEqual(plan?.isRoundStop, false)
  }

  func testStopRoundBodyCarriesExpectedRunIds() {
    XCTAssertEqual(
      StopGeneration.stopRoundBody(expectedRunIds: ["a", "b"]),
      .object(["expectedRunIds": .array([.string("a"), .string("b")])]))
    // Duplicates and blanks never reach the wire.
    XCTAssertEqual(
      StopGeneration.stopRoundBody(expectedRunIds: ["a", "", "a", "b"]),
      .object(["expectedRunIds": .array([.string("a"), .string("b")])]))
    XCTAssertEqual(
      StopGeneration.stopRoundBody(expectedRunIds: []),
      .object(["expectedRunIds": .array([])]))
  }

  func testStopResponseParsing() {
    XCTAssertTrue(
      StopGeneration.backgroundWorkPending(in: .object(["backgroundWorkPending": .bool(true)])))
    XCTAssertFalse(
      StopGeneration.backgroundWorkPending(in: .object(["backgroundWorkPending": .bool(false)])))
    // Older servers omit the field; absence must not warn.
    XCTAssertFalse(StopGeneration.backgroundWorkPending(in: .object(["ok": .bool(true)])))
    XCTAssertEqual(
      StopGeneration.stoppedRunIds(
        in: .object(["stoppedRunIds": .array([.string("a"), .string(""), .string("b")])])),
      ["a", "b"])
    XCTAssertEqual(StopGeneration.stoppedRunIds(in: .object([:])), [])
    XCTAssertTrue(StopGeneration.isStale(.object(["stale": .bool(true)])))
    XCTAssertFalse(StopGeneration.isStale(.object(["stale": .bool(false)])))
    XCTAssertFalse(StopGeneration.isStale(.object([:])))
  }

  func testNoticeOnlyForAStopThatLanded() {
    // Direct chat: only a cancelled status is a stop by the user; a run
    // that finished on its own, or an unreported status, leaves no trace.
    XCTAssertTrue(
      StopGeneration.shouldRecordNotice(
        cancelResponse: .object(["ok": .bool(true), "status": .string("cancelled")])))
    XCTAssertFalse(
      StopGeneration.shouldRecordNotice(
        cancelResponse: .object(["ok": .bool(true), "status": .string("completed")])))
    XCTAssertFalse(
      StopGeneration.shouldRecordNotice(cancelResponse: .object(["ok": .bool(true)])))
    // Group: the stopped list decides; an empty or stale stop is no trace.
    XCTAssertTrue(
      StopGeneration.shouldRecordNotice(
        roundStopResponse: .object(["stoppedRunIds": .array([.string("a")])])))
    XCTAssertFalse(
      StopGeneration.shouldRecordNotice(
        roundStopResponse: .object(["stoppedRunIds": .array([])])))
    XCTAssertFalse(StopGeneration.shouldRecordNotice(roundStopResponse: .object([:])))
    XCTAssertFalse(
      StopGeneration.shouldRecordNotice(
        roundStopResponse: .object([
          "stale": .bool(true), "stoppedRunIds": .array([.string("a")]),
        ])))
  }

  func testStoppingSettlesWhenTargetedRunsLeave() {
    // A queued run behind the stop does not keep the button locked.
    XCTAssertTrue(
      StopGeneration.stopSettled(targetedRunIds: ["a"], activeRunIds: ["b"]))
    XCTAssertTrue(StopGeneration.stopSettled(targetedRunIds: ["a", "b"], activeRunIds: []))
    XCTAssertFalse(
      StopGeneration.stopSettled(targetedRunIds: ["a", "b"], activeRunIds: ["b", "c"]))
  }

  func testNoticeSupersededByAnyOtherRun() {
    // The targeted runs still draining do not clear their own trace.
    XCTAssertFalse(
      StopGeneration.noticeSuperseded(targetedRunIds: ["a"], activeRunIds: ["a"]))
    XCTAssertFalse(StopGeneration.noticeSuperseded(targetedRunIds: ["a"], activeRunIds: []))
    // A queued or fresh run means the conversation moved on.
    XCTAssertTrue(
      StopGeneration.noticeSuperseded(targetedRunIds: ["a"], activeRunIds: ["a", "b"]))
    XCTAssertTrue(StopGeneration.noticeSuperseded(targetedRunIds: ["a"], activeRunIds: ["b"]))
  }
}
