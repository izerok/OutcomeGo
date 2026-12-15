import Foundation

/// What the composer's trailing slot offers. Send wins whenever there is a
/// draft, so steering a running reply by sending another message keeps its
/// meaning; Stop only replaces the microphone on an empty draft.
public enum ComposerTrailingAction: Equatable, Sendable {
  case send, stop, microphone

  public static func resolve(hasContent: Bool, stopAvailable: Bool) -> Self {
    if hasContent { return .send }
    return stopAvailable ? .stop : .microphone
  }
}

/// Wire shape and decisions of the stop endpoints, kept pure so they are
/// unit-testable without a server. A direct chat cancels the one run that
/// is generating; a group stops the whole round so the next member does
/// not simply take over.
public enum StopGeneration {
  public static func cancelRunPath(_ runId: String) -> String {
    "/api/v0/runs/\(API.segment(runId))/cancel"
  }

  public static func stopRoundPath(_ channelId: String) -> String {
    "/api/v0/channels/\(API.segment(channelId))/round/stop"
  }

  /// The single run a direct chat's Stop cancels: the latest running one
  /// in snapshot order. Ranking running above queued and letting a later
  /// run of equal rank replace an earlier one is the same selection the
  /// snapshot index uses for a channel's active run, narrowed to running
  /// runs only: a queued run is a message (or routine) that has not
  /// started generating, and stopping the current reply must not discard
  /// it, so queued runs are never the target and survive the stop.
  public static func directChatTarget(in runs: [Run]) -> Run? {
    runs.last { $0.status == "running" }
  }

  /// Whether Stop is offered at all. Only a bot direct chat with a
  /// generating run and a group with an active round can be stopped;
  /// bot-to-bot and external chats never show the button, and a direct
  /// chat whose runs are all queued has nothing generating to stop.
  public static func offersStop(channelKind: String, activeRuns: [Run]) -> Bool {
    switch channelKind {
    case "group": return activeRuns.contains { $0.isActive }
    case "bot_dm": return directChatTarget(in: activeRuns) != nil
    default: return false
    }
  }

  /// Body of a group round stop: the runs that were active when Stop was
  /// tapped, so the server stops that round and can report the request as
  /// stale instead of stopping a newer round that started meanwhile.
  public static func stopRoundBody(expectedRunIds: [String]) -> JSON {
    var seen: Set<String> = []
    let ids = expectedRunIds.filter { !$0.isEmpty && seen.insert($0).inserted }
    return .object(["expectedRunIds": .array(ids.map(JSON.string))])
  }

  /// The server reports whether detached background work may outlive the
  /// stop; older servers omit the field, which reads as no warning.
  public static func backgroundWorkPending(in response: JSON) -> Bool {
    response["backgroundWorkPending"].bool
  }

  public static func stoppedRunIds(in response: JSON) -> [String] {
    response["stoppedRunIds"].array.map(\.string).filter { !$0.isEmpty }
  }

  /// A round stop is stale when the round it named is no longer the
  /// channel's current round; nothing was stopped by this request.
  public static func isStale(_ response: JSON) -> Bool {
    response["stale"].bool
  }

  /// Whether a direct chat cancel actually stopped the run. A run that
  /// finished on its own in the race reports its own terminal status, and
  /// a response without a status proves nothing, so neither leaves a
  /// "stopped by you" trace.
  public static func shouldRecordNotice(cancelResponse response: JSON) -> Bool {
    response["status"].string == "cancelled"
  }

  /// Whether a group round stop actually stopped anything. An empty
  /// stopped list or a stale round means the tap stopped nothing, so no
  /// trace is recorded for it.
  public static func shouldRecordNotice(roundStopResponse response: JSON) -> Bool {
    !isStale(response) && !stoppedRunIds(in: response).isEmpty
  }

  /// Whether a stop has settled: every run it targeted has left the
  /// active set. Runs queued behind the stop, or a fresh round, do not
  /// keep the button locked once the targeted runs are gone.
  public static func stopSettled(targetedRunIds: Set<String>, activeRunIds: Set<String>) -> Bool {
    targetedRunIds.isDisjoint(with: activeRunIds)
  }

  /// Whether a recorded stop trace has been superseded: a run other than
  /// the ones the stop targeted is active, so the conversation has moved
  /// on and the trace must not resurface after that run ends.
  public static func noticeSuperseded(
    targetedRunIds: Set<String>, activeRunIds: Set<String>
  ) -> Bool {
    !activeRunIds.subtracting(targetedRunIds).isEmpty
  }
}
