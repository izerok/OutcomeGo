import Foundation

/// The bot activity panel projection (contract: packages/contracts activity-panel).
/// The server derives every status and masks every text field before it leaves;
/// this module only decodes defensively and maps explicit status codes to
/// labels, ordering and elapsed text. Nothing here infers state from titles,
/// colours or row position, and there is no "stuck" state: a legacy value from
/// an older server folds into the real state its own counts describe.

public enum ActivityStatus: String, Codable, Sendable, CaseIterable {
  case waitingApproval = "waiting_approval"
  case failed
  case running
  case verifying
  case submitted
  case idle
  case done
  case queued
  case stopped

  /// Whether the owner may remove a task in this state from the panel; a live one is stopped, not removed.
  public var isDismissable: Bool {
    switch self {
    case .running, .verifying, .queued: return false
    default: return true
    }
  }

  /// Map a wire value to a reported state. Unknown values (including the
  /// legacy state an older server may still send) fold into `fallback`.
  public static func normalize(_ raw: String?, fallback: ActivityStatus = .idle) -> ActivityStatus {
    raw.flatMap(ActivityStatus.init(rawValue:)) ?? fallback
  }

  /// Lower sorts first: waiting on the owner, then failed, then live work.
  public var priority: Int {
    switch self {
    case .waitingApproval: 0
    case .failed: 1
    case .running, .verifying: 2
    case .queued, .submitted: 3
    case .idle, .done, .stopped: 4
    }
  }

  /// English source string; the app layer carries the translations.
  public var labelKey: String {
    switch self {
    case .waitingApproval: "Waiting for your approval"
    case .failed: "Failed"
    case .running: "Running"
    case .verifying: "Verifying"
    case .submitted: "Submitted · awaiting review"
    case .done: "Done"
    case .queued: "Queued"
    case .stopped: "Stopped"
    case .idle: "Idle"
    }
  }

  public var isException: Bool { self == .waitingApproval || self == .failed }
}

public enum ActivityPanelTab: String, Sendable, CaseIterable {
  case activity, approvals, goals
}

/// Where a tap on the floating card lands: the approvals queue only when
/// there is an object to decide there, never an empty page for waiting
/// tasks that have no approval object.
public func activityApprovalLandingTab(actionableApprovals: Int) -> ActivityPanelTab {
  actionableApprovals > 0 ? .approvals : .activity
}

/// Whether one product event (from the same event channel the chat consumes)
/// can change a task, approval, goal or scheduled run the panel shows.
/// Streaming text deltas are excluded: they change no panel state.
public func shouldRefreshActivity(topic: String) -> Bool {
  if topic == "snapshot.required" { return true }
  let prefixes = [
    "run.", "run_item.", "approval.", "outcome.", "goal.", "routine.",
    "automation.", "bot.", "channel.message.", "channel.group_tasks.",
    "plugin_work.",
  ]
  return prefixes.contains { topic.hasPrefix($0) }
}

public enum ActivityDate {
  public static func parse(_ value: String?) -> Date? {
    guard let value, !value.isEmpty else { return nil }
    if let date = try? Date.ISO8601FormatStyle(includingFractionalSeconds: true).parse(value) {
      return date
    }
    if let date = try? Date.ISO8601FormatStyle().parse(value) { return date }
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return formatter.date(from: value)
  }

  /// Seconds between an ISO timestamp and `now`, clamped at zero.
  public static func elapsedSeconds(since value: String?, now: Date) -> Int? {
    guard let since = parse(value) else { return nil }
    return max(0, Int(now.timeIntervalSince(since)))
  }

  /// `26:04` under an hour, `1:02:03` beyond it; tabular digits in the UI.
  public static func formatElapsedClock(_ totalSeconds: Int) -> String {
    let seconds = max(0, totalSeconds)
    let pad = { (value: Int) in value < 10 ? "0\(value)" : "\(value)" }
    let hours = seconds / 3600
    let minutes = (seconds % 3600) / 60
    let rest = seconds % 60
    return hours > 0 ? "\(hours):\(pad(minutes)):\(pad(rest))" : "\(minutes):\(pad(rest))"
  }

  /// Coarse duration for list rows: `40m`, `2h 5m`, `3d`.
  public static func formatElapsedCoarse(_ totalSeconds: Int) -> String {
    let seconds = max(0, totalSeconds)
    if seconds < 60 { return "\(seconds)s" }
    let minutes = seconds / 60
    if minutes < 60 { return "\(minutes)m" }
    let hours = minutes / 60
    if hours < 24 { return minutes % 60 > 0 ? "\(hours)h \(minutes % 60)m" : "\(hours)h" }
    return "\(hours / 24)d"
  }
}

// MARK: - Wire models (defensive decoding: a partial or older payload
// renders as an empty state instead of crashing the panel)

private func activityText(_ value: String?) -> String? {
  guard let value, !value.isEmpty else { return nil }
  return value
}


private extension KeyedDecodingContainer {
  func decodeActivityText(forKey key: Key) throws -> String? {
    let raw = try decodeIfPresent(String.self, forKey: key)
    return activityText(raw)
  }
}

private func activityCount(_ value: Int?) -> Int { max(0, value ?? 0) }

public struct ActivityHeadlineParams: Decodable, Sendable, Equatable {
  public var pendingApprovals: Int
  public var waitingTasks: Int
  public var running: Int

  private enum CodingKeys: String, CodingKey {
    case pendingApprovals, waitingTasks, running
  }

  public init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    pendingApprovals = activityCount(try container.decodeIfPresent(Int.self, forKey: .pendingApprovals))
    waitingTasks = activityCount(try container.decodeIfPresent(Int.self, forKey: .waitingTasks))
    running = activityCount(try container.decodeIfPresent(Int.self, forKey: .running))
  }
}

public struct ActivityBotSummary: Decodable, Sendable, Identifiable, Equatable {
  public var botId: String
  public var name: String
  public var headlineStatus: ActivityStatus
  public var headlineText: String
  public var headlineParams: ActivityHeadlineParams?
  public var sinceAt: String?
  /// Approval objects that can actually be decided in the queue.
  public var pendingApprovals: Int
  /// Tasks waiting on the owner with no approval object; nil on old payloads.
  public var waitingTasks: Int?
  public var runningCount: Int
  public var id: String { botId }

  private enum CodingKeys: String, CodingKey {
    case botId, name, headlineStatus, headlineText, headlineParams, sinceAt
    case pendingApprovals, waitingTasks, runningCount
  }

  public init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    botId = try container.decodeIfPresent(String.self, forKey: .botId) ?? ""
    name = try container.decodeIfPresent(String.self, forKey: .name) ?? ""
    pendingApprovals = activityCount(
      try container.decodeIfPresent(Int.self, forKey: .pendingApprovals))
    waitingTasks = try container.decodeIfPresent(Int.self, forKey: .waitingTasks)
      .map { max(0, $0) }
    runningCount = activityCount(try container.decodeIfPresent(Int.self, forKey: .runningCount))
    headlineStatus = ActivityStatus.normalize(
      try container.decodeIfPresent(String.self, forKey: .headlineStatus),
      fallback: pendingApprovals > 0 || (waitingTasks ?? 0) > 0
        ? .waitingApproval : runningCount > 0 ? .running : .idle)
    headlineText = try container.decodeIfPresent(String.self, forKey: .headlineText) ?? ""
    headlineParams = try container.decodeIfPresent(
      ActivityHeadlineParams.self, forKey: .headlineParams)
    sinceAt = try container.decodeActivityText(forKey: .sinceAt)
  }
}

public struct ActivityPanelOverview: Decodable, Sendable {
  public struct Global: Decodable, Sendable {
    public var pendingTotal: Int
    public var pendingApprovals: Int
    public var waitingTasks: Int?

    private enum CodingKeys: String, CodingKey {
      case pendingTotal, pendingApprovals, waitingTasks
    }

    public init(from decoder: Decoder) throws {
      let container = try decoder.container(keyedBy: CodingKeys.self)
      pendingTotal = activityCount(try container.decodeIfPresent(Int.self, forKey: .pendingTotal))
      pendingApprovals = activityCount(
        try container.decodeIfPresent(Int.self, forKey: .pendingApprovals))
      waitingTasks = try container.decodeIfPresent(Int.self, forKey: .waitingTasks)
        .map { max(0, $0) }
      // Recompute from the two waiting counts so an older server's total
      // (which folded in other work) never inflates the needs-you count.
      if let waitingTasks { pendingTotal = pendingApprovals + waitingTasks }
    }
  }

  public var global: Global
  public var bots: [ActivityBotSummary]
  public var generatedAt: String?
  public var truncated: Bool

  private enum CodingKeys: String, CodingKey { case global, bots, generatedAt, truncated }

  public init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    global = try container.decodeIfPresent(Global.self, forKey: .global)
      ?? Global(pendingTotal: 0, pendingApprovals: 0, waitingTasks: nil)
    bots = (try container.decodeIfPresent([ActivityBotSummary].self, forKey: .bots) ?? [])
      .filter { !$0.botId.isEmpty }
    generatedAt = try container.decodeActivityText(forKey: .generatedAt)
    truncated = try container.decodeIfPresent(Bool.self, forKey: .truncated) ?? false
  }
}

extension ActivityPanelOverview.Global {
  init(pendingTotal: Int, pendingApprovals: Int, waitingTasks: Int?) {
    self.pendingTotal = pendingTotal
    self.pendingApprovals = pendingApprovals
    self.waitingTasks = waitingTasks
  }
}

public struct ActivityScheduledTask: Decodable, Sendable, Identifiable, Equatable {
  public var id: String
  public var botId: String
  public var title: String
  public var scheduleText: String?
  public var nextRunAt: String?
  public var paused: Bool
  public var lastResult: String?
  public var lastRunAt: String?
  public var lastDetail: String?

  private enum CodingKeys: String, CodingKey {
    case id, botId, name, title, scheduleText, nextRunAt, paused
    case lastStatus, lastResult, lastRunAt, lastDetail
  }

  public init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    id = try container.decodeIfPresent(String.self, forKey: .id) ?? ""
    botId = try container.decodeIfPresent(String.self, forKey: .botId) ?? ""
    let decodedTitle = try container.decodeActivityText(forKey: .title)
    let decodedName = try container.decodeActivityText(forKey: .name)
    title = decodedTitle ?? decodedName ?? ""
    scheduleText = try container.decodeActivityText(forKey: .scheduleText)
    nextRunAt = try container.decodeActivityText(forKey: .nextRunAt)
    paused = try container.decodeIfPresent(Bool.self, forKey: .paused) ?? false
    let decodedLastResult = try container.decodeActivityText(forKey: .lastResult)
    let decodedLastStatus = try container.decodeActivityText(forKey: .lastStatus)
    lastResult = decodedLastResult ?? decodedLastStatus
    lastRunAt = try container.decodeActivityText(forKey: .lastRunAt)
    lastDetail = try container.decodeActivityText(forKey: .lastDetail)
  }
}

public struct ActivityTaskSummary: Decodable, Sendable, Identifiable, Equatable, Hashable {
  public var id: String
  public var botId: String
  public var title: String
  public var status: ActivityStatus
  public var startedAt: String
  public var updatedAt: String
  public var detailLine: String?
  public var approvalId: String?
  public var outcomeId: String?
  public var waitingSince: String?

  private enum CodingKeys: String, CodingKey {
    case id, botId, title, status, startedAt, updatedAt, detailLine
    case approvalId, outcomeId, waitingSince, sinceAt, waitingSinceAt
    case waitingStartedAt, blockedSince
  }

  /// A task waits for one of two reasons: an approval object is anchored to it (the owner can approve it),
  /// or the bot is blocked on the owner's input with nothing to approve. Only the first is an approval.
  public var statusLabelKey: String {
    status == .waitingApproval && approvalId == nil ? "Waiting for you" : status.labelKey
  }

  public init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    id = try container.decodeIfPresent(String.self, forKey: .id) ?? ""
    botId = try container.decodeIfPresent(String.self, forKey: .botId) ?? ""
    title = try container.decodeIfPresent(String.self, forKey: .title) ?? ""
    approvalId = try container.decodeActivityText(forKey: .approvalId)
    let rawStatus = try container.decodeIfPresent(String.self, forKey: .status)
    // A legacy status folds into waiting (approval anchored) or running.
    status = ActivityStatus.normalize(
      rawStatus,
      fallback: approvalId != nil ? .waitingApproval : rawStatus == "stuck" ? .running : .idle)
    startedAt = try container.decodeIfPresent(String.self, forKey: .startedAt) ?? ""
    updatedAt = try container.decodeActivityText(forKey: .updatedAt)
      ?? startedAt
    detailLine = try container.decodeActivityText(forKey: .detailLine)
    outcomeId = try container.decodeActivityText(forKey: .outcomeId)
    let decodedWaitingSince = try container.decodeActivityText(forKey: .waitingSince)
    let decodedSinceAt = try container.decodeActivityText(forKey: .sinceAt)
    let decodedWaitingSinceAt = try container.decodeActivityText(forKey: .waitingSinceAt)
    let decodedWaitingStartedAt = try container.decodeActivityText(forKey: .waitingStartedAt)
    let decodedBlockedSince = try container.decodeActivityText(forKey: .blockedSince)
    waitingSince = decodedWaitingSince ?? decodedSinceAt ?? decodedWaitingSinceAt
      ?? decodedWaitingStartedAt ?? decodedBlockedSince
  }
}

/// Exceptions first, then live work, newest first inside each band.
public func sortActivityTasks(_ tasks: [ActivityTaskSummary]) -> [ActivityTaskSummary] {
  tasks.sorted { left, right in
    if left.status.priority != right.status.priority {
      return left.status.priority < right.status.priority
    }
    let leftDate = ActivityDate.parse(left.updatedAt) ?? ActivityDate.parse(left.startedAt)
    let rightDate = ActivityDate.parse(right.updatedAt) ?? ActivityDate.parse(right.startedAt)
    return (rightDate ?? .distantPast) < (leftDate ?? .distantPast)
  }
}

public struct ActivityApproval: Decodable, Sendable, Identifiable, Equatable {
  public var id: String
  public var botId: String?
  /// credential_read | network_policy | outcome_approval | outcome_decision |
  /// human_action | external_draft (and older external-send spellings).
  public var kind: String
  public var title: String
  public var detail: String?
  public var createdAt: String
  public var expiresAt: String?
  public var taskId: String?
  public var instanceName: String?
  /// credential_read: matching saved logins; more than one needs the chat card.
  public var candidateCount: Int?
  public var networkMode: String?
  public var rulesSummary: String?
  public var contractSummary: String?
  public var recipient: String?
  public var subject: String?
  /// Masked draft body preview (the confirmation layer's full text).
  public var body: String?

  private enum CodingKeys: String, CodingKey {
    case id, botId, kind, title, detail, createdAt, expiresAt, taskId
    case instanceName, candidateCount, networkMode, rulesSummary
    case contractSummary, recipient, subject, body, bodyPreview
  }

  public init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    id = try container.decodeIfPresent(String.self, forKey: .id) ?? ""
    botId = try container.decodeActivityText(forKey: .botId)
    kind = try container.decodeIfPresent(String.self, forKey: .kind) ?? ""
    title = try container.decodeIfPresent(String.self, forKey: .title) ?? ""
    detail = try container.decodeActivityText(forKey: .detail)
    createdAt = try container.decodeIfPresent(String.self, forKey: .createdAt) ?? ""
    expiresAt = try container.decodeActivityText(forKey: .expiresAt)
    taskId = try container.decodeActivityText(forKey: .taskId)
    instanceName = try container.decodeActivityText(forKey: .instanceName)
    candidateCount = try container.decodeIfPresent(Int.self, forKey: .candidateCount)
      .map { max(0, $0) }
    networkMode = try container.decodeActivityText(forKey: .networkMode)
    rulesSummary = try container.decodeActivityText(forKey: .rulesSummary)
    contractSummary = try container.decodeActivityText(forKey: .contractSummary)
    recipient = try container.decodeActivityText(forKey: .recipient)
    subject = try container.decodeActivityText(forKey: .subject)
    let decodedBody = try container.decodeActivityText(forKey: .body)
    let decodedBodyPreview = try container.decodeActivityText(forKey: .bodyPreview)
    body = decodedBody ?? decodedBodyPreview
  }
}

public struct ActivityGoal: Decodable, Sendable, Identifiable, Equatable {
  public var id: String
  public var botId: String
  public var title: String
  public var status: String?
  public var detailLine: String?
  public var updatedAt: String?
  public var shared: Bool
  public var nextStep: String?

  private enum CodingKeys: String, CodingKey {
    case id, botId, title, status, detailLine, updatedAt, shared, nextStep
  }

  public init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    id = try container.decodeIfPresent(String.self, forKey: .id) ?? ""
    botId = try container.decodeIfPresent(String.self, forKey: .botId) ?? ""
    title = try container.decodeIfPresent(String.self, forKey: .title) ?? ""
    status = try container.decodeActivityText(forKey: .status)
    detailLine = try container.decodeActivityText(forKey: .detailLine)
    updatedAt = try container.decodeActivityText(forKey: .updatedAt)
    shared = try container.decodeIfPresent(Bool.self, forKey: .shared) ?? false
    nextStep = try container.decodeActivityText(forKey: .nextStep)
  }
}

public struct ActivityBotPanel: Decodable, Sendable {
  public var summary: ActivityBotSummary?
  public var scheduled: [ActivityScheduledTask]
  public var today: [ActivityTaskSummary]
  public var earlier: [ActivityTaskSummary]
  public var approvals: [ActivityApproval]
  public var goals: [ActivityGoal]
  /// Waiting tasks with no approval object; nil on old payloads.
  public var waitingTasks: Int?
  public var generatedAt: String?
  public var truncated: Bool

  private enum CodingKeys: String, CodingKey {
    case summary, scheduled, today, earlier, approvals, goals
    case waitingTasks, generatedAt, truncated
  }

  public init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    summary = try container.decodeIfPresent(ActivityBotSummary.self, forKey: .summary)
    scheduled = (try container.decodeIfPresent(
      [ActivityScheduledTask].self, forKey: .scheduled) ?? []).filter { !$0.id.isEmpty }
    today = (try container.decodeIfPresent([ActivityTaskSummary].self, forKey: .today) ?? [])
      .filter { !$0.id.isEmpty }
    earlier = (try container.decodeIfPresent([ActivityTaskSummary].self, forKey: .earlier) ?? [])
      .filter { !$0.id.isEmpty }
    approvals = (try container.decodeIfPresent([ActivityApproval].self, forKey: .approvals) ?? [])
      .filter { !$0.id.isEmpty }
    goals = (try container.decodeIfPresent([ActivityGoal].self, forKey: .goals) ?? [])
      .filter { !$0.id.isEmpty }
    waitingTasks = try container.decodeIfPresent(Int.self, forKey: .waitingTasks)
      .map { max(0, $0) } ?? summary?.waitingTasks
    generatedAt = try container.decodeActivityText(forKey: .generatedAt)
    truncated = try container.decodeIfPresent(Bool.self, forKey: .truncated) ?? false
  }
}

/// Tasks waiting on the owner with no approval object to decide. Older
/// payloads fold them into `pendingApprovals`, so fall back to the gap
/// between that count and the queue actually shown, then to the waiting
/// tasks in the list itself.
public func resolveActivityWaitingTasks(
  explicit: Int?, pendingApprovals: Int?, approvalCount: Int?, waitingTaskCount: Int?
) -> Int {
  if let explicit { return max(0, explicit) }
  let fromTasks = max(0, waitingTaskCount ?? 0)
  if let pendingApprovals, let approvalCount {
    return max(0, pendingApprovals - approvalCount, fromTasks)
  }
  return fromTasks
}

public struct ActivityOp: Decodable, Sendable, Identifiable, Equatable {
  public var id: String
  public var kind: String
  /// Server-templated action name; never command text.
  public var title: String
  public var detail: String?
  /// Masked command skeleton; detail area only, never the list row.
  public var command: String?
  public var commandTruncated: Bool
  public var output: String?
  public var outputTruncated: Bool
  public var exitCode: Int?
  public var status: ActivityStatus
  /// Original internal tool name; detail area only.
  public var toolName: String?
  /// Consecutive thinking steps merged into this one row, when > 1.
  public var repeatCount: Int?
  public var startedAt: String
  public var endedAt: String?
  public var approvalId: String?

  private enum CodingKeys: String, CodingKey {
    case id, kind, title, detail, command, commandTruncated, output
    case outputTruncated, exitCode, status, toolName, repeatCount
    case startedAt, endedAt, approvalId
  }

  public init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    id = try container.decodeIfPresent(String.self, forKey: .id) ?? ""
    kind = try container.decodeIfPresent(String.self, forKey: .kind) ?? ""
    title = try container.decodeIfPresent(String.self, forKey: .title) ?? ""
    detail = try container.decodeActivityText(forKey: .detail)
    command = try container.decodeActivityText(forKey: .command)
    commandTruncated = try container.decodeIfPresent(Bool.self, forKey: .commandTruncated) ?? false
    output = try container.decodeActivityText(forKey: .output)
    outputTruncated = try container.decodeIfPresent(Bool.self, forKey: .outputTruncated) ?? false
    exitCode = try container.decodeIfPresent(Int.self, forKey: .exitCode)
    let rawStatus = try container.decodeIfPresent(String.self, forKey: .status)
    status = ActivityStatus.normalize(rawStatus, fallback: rawStatus == "stuck" ? .failed : .idle)
    toolName = try container.decodeActivityText(forKey: .toolName)
    repeatCount = try container.decodeIfPresent(Int.self, forKey: .repeatCount)
      .map { max(0, $0) }
    startedAt = try container.decodeIfPresent(String.self, forKey: .startedAt) ?? ""
    endedAt = try container.decodeActivityText(forKey: .endedAt)
    approvalId = try container.decodeActivityText(forKey: .approvalId)
  }

  public var durationSeconds: Int? {
    guard let start = ActivityDate.parse(startedAt), let end = ActivityDate.parse(endedAt)
    else { return nil }
    return max(0, Int(end.timeIntervalSince(start)))
  }
}

/// The op a task detail should open on: waiting, then failed, then running,
/// then the last op that is not merely queued. Nil for an empty log.
public func activityDefaultOpID(_ ops: [ActivityOp]) -> String? {
  if ops.isEmpty { return nil }
  for band in [[ActivityStatus.waitingApproval], [.failed], [.running, .verifying]] {
    if let op = ops.first(where: { band.contains($0.status) }) { return op.id }
  }
  if let op = ops.last(where: { $0.status != .queued }) { return op.id }
  return ops.last?.id
}

public struct ActivityTaskDetail: Decodable, Sendable {
  public var task: ActivityTaskSummary?
  public var ops: [ActivityOp]
  public var generatedAt: String?
  public var truncated: Bool

  private enum CodingKeys: String, CodingKey { case task, ops, generatedAt, truncated }

  public init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    task = try container.decodeIfPresent(ActivityTaskSummary.self, forKey: .task)
    ops = (try container.decodeIfPresent([ActivityOp].self, forKey: .ops) ?? [])
      .filter { !$0.id.isEmpty }
    generatedAt = try container.decodeActivityText(forKey: .generatedAt)
    truncated = try container.decodeIfPresent(Bool.self, forKey: .truncated) ?? false
  }
}

public struct ActivityApprovalDecision: Decodable, Sendable, Equatable {
  public var id: String
  public var kind: String
  public var action: String
  public var status: String
  public var pending: Bool
  public var idempotent: Bool

  private enum CodingKeys: String, CodingKey {
    case id, kind, action, status, pending, idempotent
  }

  public init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    id = try container.decodeIfPresent(String.self, forKey: .id) ?? ""
    kind = try container.decodeIfPresent(String.self, forKey: .kind) ?? ""
    action = try container.decodeIfPresent(String.self, forKey: .action) ?? ""
    status = try container.decodeIfPresent(String.self, forKey: .status) ?? ""
    pending = try container.decodeIfPresent(Bool.self, forKey: .pending) ?? false
    idempotent = try container.decodeIfPresent(Bool.self, forKey: .idempotent) ?? false
  }
}

// MARK: - Headline copy

/// The server headline already starts with its own status word; the client
/// label must not repeat it. Strip leading segments that merely restate the
/// status, in either language, and collapse consecutive repeats. Includes
/// the legacy status word an older server may still prefix, so it is
/// stripped here and never reaches the screen.
public func activityHeadlineRest(_ headlineText: String, label: String) -> String {
  let statusWords: Set<String> = [
    "等你批准", "卡住", "失败", "运行中", "排队中", "已提交", "已提交 · 等 review", "空闲",
    "Waiting for your approval", "Stuck", "Failed", "Running", "Queued",
    "Submitted", "Submitted · awaiting review", "Idle",
  ]
  var parts = headlineText.split(separator: "·")
    .map { $0.trimmingCharacters(in: .whitespaces) }
    .filter { !$0.isEmpty }
  while let first = parts.first, first == label || statusWords.contains(first) {
    parts.removeFirst()
  }
  var deduped: [String] = []
  for part in parts where deduped.last != part { deduped.append(part) }
  return deduped.joined(separator: " · ")
}

/// Structured headline for the floating card and the panel status line; the
/// app layer translates `labelKey` and the count phrases.
public struct ActivityHeadline: Equatable, Sendable {
  public enum Rest: Equatable, Sendable {
    case none
    case toApprove(Int)
    case waitingOnYou(Int)
    case tasks(Int)
    case text(String)
  }

  public var labelKey: String
  public var rest: Rest
  public var elapsedSeconds: Int?

  public static func resolve(
    summary: ActivityBotSummary?, now: Date, unknown: Bool = false
  ) -> ActivityHeadline {
    guard let summary else {
      return ActivityHeadline(
        labelKey: unknown ? "Status unknown" : "Idle", rest: .none, elapsedSeconds: nil)
    }
    let params = summary.headlineParams
    // Waiting with nothing to approve is "waiting for you", not "approve".
    let labelKey =
      summary.headlineStatus == .waitingApproval && params != nil
        && params!.pendingApprovals == 0 && params!.waitingTasks > 0
      ? "Waiting for you" : summary.headlineStatus.labelKey
    var rest: Rest
    if let params, summary.headlineStatus == .waitingApproval {
      rest = params.pendingApprovals > 0
        ? .toApprove(params.pendingApprovals)
        : params.waitingTasks > 0 ? .waitingOnYou(params.waitingTasks) : .none
    } else if let params, summary.headlineStatus == .running, params.running > 1 {
      rest = .tasks(params.running)
    } else {
      let text = activityHeadlineRest(summary.headlineText, label: labelKey)
      rest = text.isEmpty ? .none : .text(text)
    }
    let elapsed = summary.headlineStatus == .idle
      ? nil : ActivityDate.elapsedSeconds(since: summary.sinceAt, now: now)
    return ActivityHeadline(labelKey: labelKey, rest: rest, elapsedSeconds: elapsed)
  }
}

// MARK: - Approval kinds and refused-decision guidance

private let externalApprovalKinds: Set<String> = [
  "external_send", "external_message", "external_draft", "imessage_send",
  "message_send", "send_message", "draft_send",
]

public func isExternalApprovalKind(_ kind: String?) -> Bool {
  kind.map(externalApprovalKinds.contains) ?? false
}

/// The confirm button must name the thing actually being approved; only an
/// external send may say send.
public func activityApproveLabelKey(kind: String?) -> String {
  if isExternalApprovalKind(kind) { return "Approve and send" }
  switch kind {
  case "credential_read": return "Approve reading"
  case "network_policy": return "Approve rules"
  case "outcome_approval": return "Approve goal"
  case "outcome_decision": return "Approve decision"
  default: return "Approve"
  }
}

public func activityApprovedToastKey(kind: String?) -> String {
  if isExternalApprovalKind(kind) { return "Approved and sent" }
  switch kind {
  case "credential_read": return "Approved reading"
  case "network_policy": return "Approved rules"
  case "outcome_approval": return "Approved goal"
  case "outcome_decision": return "Approved decision"
  default: return "Approved"
  }
}

public func activityApprovalKindLabelKey(kind: String?) -> String {
  if isExternalApprovalKind(kind) { return "External send" }
  switch kind {
  case "credential_read": return "Credential read"
  case "network_policy": return "Network policy"
  case "outcome_approval": return "Goal approval"
  case "outcome_decision": return "Goal decision"
  case "outcome_review": return "Goal review"
  case "human_action": return "Needs you"
  case "user_question": return "Needs your choice"
  case "secret_request": return "Secret needed"
  case "user_form": return "Form to fill"
  case "computer_handoff": return "Computer handoff"
  default: return "Approval request"
  }
}

/// Guidance copy for a refused decision. The server answers 409 with a
/// stable code when the panel cannot safely decide; each code maps to the
/// next step instead of a generic failure, and the panel never blind-approves
/// past it. Nil for anything else so the caller can pass the server's own
/// message through.
public func activityApprovalGuidanceKey(code: String?) -> String? {
  var code = code ?? ""
  if code.hasPrefix("approval_") { code = String(code.dropFirst("approval_".count)) }
  switch code {
  case "needs_selection":
    return "Choose which saved login may be read on the approval card in chat."
  case "needs_verification":
    return "Verify the exact rules on the approval card in chat first, then approve here."
  case "reject_unsupported":
    return "This can't be rejected here. Edit or cancel it on the goal page."
  case "needs_choice":
    return "This goal needs a choice between options. Decide it on the goal page."
  case "needs_review":
    return "This goal is waiting for your review. Inspect and accept it on the goal page."
  case "needs_human_action":
    return "This goal is waiting on an action only you can do. Complete it on the goal page."
  case "needs_chat_choice":
    return "Choose an option on the card in chat."
  case "needs_chat_action":
    return "Handle this request on the card in chat."
  case "expired":
    return "This approval has expired. Ask the bot to request it again."
  case "already_decided":
    return "This approval was already decided."
  case "not_pending":
    return "This goal is no longer waiting for approval."
  case "not_settled":
    return "The approval didn't settle. Try again in a moment."
  case "card_missing":
    return "The approval card is no longer available. Ask the bot to request approval again."
  case "unsupported":
    return "This can't be approved here. Open it on the goal page."
  case "not_found":
    return "This approval no longer exists."
  case "decision_unavailable":
    return "Approval decisions aren't available right now. Try again later."
  default:
    return nil
  }
}

// MARK: - Enum labels: raw server enums never reach the screen untranslated

public func activityOpKindLabelKey(kind: String) -> String {
  switch kind {
  case "command", "shell": "Command"
  case "tool": "Tool call"
  case "file_change", "file": "File change"
  case "agent_message", "message": "Message"
  case "reasoning": "Thinking"
  case "compaction": "Context compaction"
  case "error": "Error"
  case "approval": "Approval"
  case "wait": "Waiting"
  case "browser": "Browser"
  case "search": "Search"
  default: "Step"
  }
}

public func activityGoalStatusLabelKey(status: String?) -> String? {
  switch status {
  case "planning": "Planning"
  case "pending_approval": "Waiting for your approval"
  case "approved": "Approved"
  case "running": "Running"
  case "review_pending": "Submitted · awaiting review"
  case "decision_pending": "Waiting for your decision"
  case "human_action_pending": "Waiting for your action"
  case "paused": "Paused"
  case "failed": "Failed"
  case "completed", "done": "Done"
  case "cancelled": "Stopped"
  default: nil
  }
}

/// A scheduled task's last-result enum; nil when it is not a known one.
public func activityLastResultLabelKey(result: String?) -> String? {
  switch result {
  case "completed", "success", "succeeded": return "Done"
  case "skipped": return "Skipped"
  // Legacy stored result only; shown as the failure it was.
  case "stuck": return "Failed"
  default:
    return result.flatMap(ActivityStatus.init(rawValue:))?.labelKey
  }
}

public func activityNetworkModeLabelKey(mode: String?) -> String? {
  switch mode {
  case "lan": "Local network only"
  case "allowlist": "Allowlist only"
  case "open": "Open access"
  case "off", "none": "No network access"
  default: nil
  }
}

/// List-row subtitle for one op: the kind label, unless it merely repeats
/// the title; merged thinking shows its count instead. The command itself
/// never appears in the list.
public struct ActivityOpSubtitle: Equatable, Sendable {
  public var kindKey: String?
  public var repeatCount: Int?
  public var durationSeconds: Int?
}

public func activityOpSubtitle(op: ActivityOp) -> ActivityOpSubtitle {
  let duration = op.durationSeconds.flatMap { $0 > 0 ? $0 : nil }
  if op.kind == "reasoning" {
    return ActivityOpSubtitle(
      kindKey: nil,
      repeatCount: (op.repeatCount ?? 1) > 1 ? op.repeatCount : nil,
      durationSeconds: duration)
  }
  let kindKey = activityOpKindLabelKey(kind: op.kind)
  // The purpose title already says it for tool calls, and a kind word the
  // title contains ("Send message" / "Message") adds nothing.
  let redundant = op.kind == "tool"
    || op.title.lowercased().contains(kindKey.lowercased())
  return ActivityOpSubtitle(
    kindKey: redundant ? nil : kindKey,
    repeatCount: nil,
    durationSeconds: redundant ? duration : nil)
}

// MARK: - Server template copy

/// Exact known server template strings translate; free text (task titles,
/// error text) passes through untouched.
public let activityPanelTemplateTexts: Set<String> = [
  "Queued", "Running", "Waiting for your approval", "Failed",
  "Submitted · waiting for review", "Done", "Stopped", "Task failed",
  "Chat task", "Background task", "Group task", "Scheduled run",
  "Event task", "Connector task", "Resumed task", "Broadcast task",
  "Goal task", "Goal discussion", "Task",
  "Add an MCP server", "Ask for computer help", "Ask you to fill a form",
  "Check MCP status", "Check a subagent", "Check credential status",
  "Check message activity", "Check message permissions", "Choose an option",
  "Click on a page", "Copy a file from the computer",
  "Copy a file to the computer", "Create a channel", "Create a teammate",
  "Delegate a task", "Disconnect a channel", "Download a file",
  "Draft a message", "Drag on a page", "Fetch a message attachment",
  "Fetch a web page", "Fill a form", "Find contacts", "Find message chats",
  "Find on the page", "Find tools", "Go back a page", "Handle a dialog",
  "Hover on a page", "Install a plugin", "List computers",
  "List credentials", "List sections", "Manage browser tabs",
  "Message a subagent", "Message a teammate", "Open a web page",
  "Prepare context", "Press a key", "React to a message", "Read a file",
  "Read a transcript", "Read agent activity", "Read browser logs",
  "Read chat items", "Read the page", "Recall memory",
  "Remove an MCP account", "Rename an MCP account", "Report progress",
  "Report to the main task", "Request credential approval",
  "Restart MCP servers", "Run command", "Run page code", "Search messages",
  "Search plugins", "Search the web", "Send an iMessage", "Send message",
  "Set MCP instructions", "Share a bot", "Sign in to an MCP server",
  "Stop a subagent", "Take a screenshot", "Type on a page",
  "Uninstall a plugin", "Update a channel", "Update a routine",
  "Update a skill", "Update a teammate", "Update avatar",
  "Update form targets", "Update memory", "Update network policy",
  "Update profile", "Update the task list", "Upload a file",
  "Use a connector tool", "Use the computer", "View a plugin",
  "Wait for a command", "Wait for the page", "Edit files", "Thinking",
  "Compact context", "Run error", "Waiting for approval", "Call tool",
  "Run step",
]

/// The translation key for a known server template string, or nil for free text.
public func activityPanelTemplateKey(text: String) -> String? {
  // Legacy detail line from an older server; shown as the failure it was.
  if text == "Stuck, needs attention" { return "Failed" }
  return activityPanelTemplateTexts.contains(text) ? text : nil
}

private let activityApprovalTitlePrefixes: Set<String> = [
  "Approve credential read", "Approve network policy change", "Approve goal",
  "Goal needs a decision", "Goal needs your review", "Goal needs your action",
  "Review message draft", "Review text message", "Choose an option",
  "Provide secret", "Fill out form", "Take over computer",
]

/// Split a templated approval title ("Approve goal · <masked name>") into
/// the translatable prefix key and the masked remainder, or nil for free text.
public func activityApprovalTitleParts(title: String) -> (key: String, rest: String)? {
  let parts = title.components(separatedBy: " · ")
  guard let head = parts.first, activityApprovalTitlePrefixes.contains(head) else { return nil }
  return (head, parts.dropFirst().joined(separator: " · "))
}

// MARK: - Endpoints

public enum ActivityPanelAPI {
  public static let overviewPath = "/api/activity/panel"
  public static func botPath(_ botID: String) -> String {
    "\(overviewPath)/bots/\(API.segment(botID))"
  }
  public static func taskPath(_ taskID: String) -> String {
    "\(overviewPath)/tasks/\(API.segment(taskID))"
  }
  /// Removes a finished task from the panel (POST). The server refuses a task that is still running.
  public static func dismissPath(_ taskID: String) -> String {
    "\(overviewPath)/tasks/\(API.segment(taskID))/dismiss"
  }
  public static func decisionPath(_ approvalID: String, approve: Bool) -> String {
    "\(overviewPath)/approvals/\(API.segment(approvalID))/\(approve ? "approve" : "reject")"
  }
}
