import Foundation

/// Only open-ended metadata uses JSON. Stable transport fields remain typed and validated.
public enum JSON: Codable, Sendable, Equatable, Hashable {
  case object([String: JSON])
  case array([JSON])
  case string(String)
  case number(Double)
  case bool(Bool)
  case null
  public init(from decoder: Decoder) throws {
    let c = try decoder.singleValueContainer()
    if c.decodeNil() {
      self = .null
    } else if let v = try? c.decode(Bool.self) {
      self = .bool(v)
    } else if let v = try? c.decode(String.self) {
      self = .string(v)
    } else if let v = try? c.decode(Double.self) {
      self = .number(v)
    } else if let v = try? c.decode([JSON].self) {
      self = .array(v)
    } else {
      self = .object(try c.decode([String: JSON].self))
    }
  }
  public func encode(to encoder: Encoder) throws {
    var c = encoder.singleValueContainer()
    switch self {
    case .object(let v): try c.encode(v)
    case .array(let v): try c.encode(v)
    case .string(let v): try c.encode(v)
    case .number(let v): try c.encode(v)
    case .bool(let v): try c.encode(v)
    case .null: try c.encodeNil()
    }
  }
  public subscript(_ key: String) -> JSON {
    get {
      if case .object(let o) = self { return o[key] ?? .null }
      return .null
    }
    set {
      var o = object
      o[key] = newValue
      self = .object(o)
    }
  }
  public var object: [String: JSON] {
    if case .object(let v) = self { return v }
    return [:]
  }
  public var array: [JSON] {
    if case .array(let v) = self { return v }
    return []
  }
  public var string: String {
    if case .string(let v) = self { return v }
    return ""
  }
  public var bool: Bool {
    if case .bool(let v) = self { return v }
    return false
  }
  public var int: Int {
    if case .number(let v) = self { return Int(v) }
    return 0
  }
  public func decode<T: Decodable>(_ type: T.Type) throws -> T {
    try JSONDecoder().decode(type, from: JSONEncoder().encode(self))
  }
  public static func encode<T: Encodable>(_ value: T) throws -> JSON {
    try JSONDecoder().decode(JSON.self, from: JSONEncoder().encode(value))
  }
}

public struct Bot: Codable, Identifiable, Sendable, Hashable {
  public var id: String
  public var name: String
  public var title: String
  public var description: String
  public var icon: String
  public var color: String
  public var hasAvatar: Bool
  public var notificationsEnabled: Bool
  public var imageGenerationEnabled: Bool?
  public var hiddenFromSidebar: Bool
  /// Email and Slack drafts send without a review card.
  public var draftingDisabled: Bool?
  /// Addresses this Bot may email without a review card.
  public var draftAllowedRecipients: [String]?
  public var status: String
  public var conversationId: String
  public var dmChannelId: String
  public var updatedAt: String?
  public var model: BotModelSelection? = nil
  public var effectiveModel: InferenceSelection? = nil
  public var inferenceFallback: InferenceFallbackRecord? = nil
}
public struct Channel: Codable, Identifiable, Sendable, Hashable {
  public struct Member: Codable, Sendable, Hashable {
    public var botId: String
    public var ordinal: Int
  }
  public var id: String
  public var kind: String
  public var name: String
  public var description: String
  public var hasAvatar: Bool
  public var directKey: String?
  public var hiddenFromSidebar: Bool?
  public var members: [Member]
  public var unreadCount: Int?
  public var notificationsMuted: Bool?
  public var notificationState: JSON?
  public var updatedAt: String
  public var isGroup: Bool { kind == "group" }
  /// A group chat with one bot is named after that bot by default, so without a label its
  /// row reads exactly like the bot's own chat.
  public var showsGroupLabel: Bool { isGroup && members.count == 1 }
}
public struct Asset: Codable, Sendable, Hashable, Identifiable {
  public var assetId: String
  public var fileName: String
  public var mimeType: String
  public var byteSize: Int
  public var kind: String
  public var width: Int?
  public var height: Int?
  public var alt: String?
  public var id: String { assetId }
}
public struct Message: Codable, Identifiable, Sendable, Hashable {
  public var id: String
  public var clientId: String?
  public var sequence: String
  public var channelId: String
  public var sender: String
  public var senderBotId: String?
  public var sourceRunId: String?
  public var content: String
  public var metadata: JSON
  public var createdAt: String
  public var isUser: Bool { sender == "user" && senderBotId == nil }
  /// A reply cut off by a restart; the content is the notice to show.
  public var isInterruptedNotice: Bool {
    sender == "system" && metadata["event"]["type"].string == "turn-interrupted"
  }
  public var identityChangeNotice: String? {
    guard sender == "system", metadata["event"]["type"].string == "identity-changed" else { return nil }
    return content.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "Identity updated" : content
  }
  /// The realtime voice session that produced this message, or nil for ordinary messages.
  public var voiceSessionID: String? {
    metadata["voice"] == .null ? nil : metadata["voice"]["sessionId"].string
  }
  public var replyTo: String? {
    let s = metadata["replyTo"].string
    return s.isEmpty ? nil : s
  }
  public var attachments: [Asset] {
    var seen = Set<String>()
    return (metadata["attachments"].array + [metadata["attachment"]]).compactMap { value in
      guard let asset = try? value.decode(Asset.self),
        seen.insert(asset.assetId + ":" + asset.fileName).inserted else { return nil }
      return asset
    }
  }
  public var displayContent: String {
    let assets = attachments
    if !assets.isEmpty, Self.repeatsAttachmentFileNames(content, assets: assets) {
      return ""
    }
    return content
  }

  public var replyQuoteText: String {
    if !content.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return content }
    return attachments.map(\.fileName).joined(separator: ", ")
  }

  private static func repeatsAttachmentFileNames(_ text: String, assets: [Asset]) -> Bool {
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty { return true }
    let names = assets
      .map { $0.fileName.trimmingCharacters(in: .whitespacesAndNewlines) }
      .filter { !$0.isEmpty }
    if names.contains(trimmed) { return true }
    return names.count > 1 && (
      trimmed == names.joined(separator: ", ") ||
      trimmed == names.joined(separator: ",") ||
      trimmed == names.joined(separator: "\n")
    )
  }
  public var date: Date? {
    MessageTimestampParser.shared.date(createdAt)
  }

  public static func replyPreview(_ preview: ReplyPreview, in channel: Channel) -> Message {
    Message(id: preview.clientId, clientId: preview.clientId, sequence: "",
      channelId: channel.id, sender: "agent", senderBotId: channel.members.first?.botId,
      sourceRunId: preview.runId, content: preview.content, metadata: .object([:]), createdAt: "")
  }
}

/// History is projected again when a message arrives. Reuse both the parsers and
/// recent timestamp results instead of constructing thousands of formatters on
/// the UI thread. A fixed-size ring bounds storage; the lock also protects the
/// Foundation formatters when background decoding and UI projection overlap.
private final class MessageTimestampParser: @unchecked Sendable {
  static let shared = MessageTimestampParser()
  private struct Result { let date: Date? }
  private let lock = NSLock()
  private let standard = ISO8601DateFormatter()
  private let fractional = ISO8601DateFormatter.fractional
  private let internet = Date.ISO8601FormatStyle()
  private let milliseconds = Date.ISO8601FormatStyle(includingFractionalSeconds: true)
  private var results: [String: Result] = [:]
  private var keys: [String] = []
  private var eviction = 0
  func date(_ value: String) -> Date? {
    lock.lock()
    defer { lock.unlock() }
    if let result = results[value] { return result.date }
    // The server emits UTC ISO timestamps. Foundation's value-style parser
    // avoids ICU formatter work on the first load too. Keep the existing parser
    // for other representations, including older higher-precision timestamps.
    let fast: Date?
    switch value.utf8.count {
    case 24 where value.hasSuffix("Z"): fast = try? milliseconds.parse(value)
    case 20 where value.hasSuffix("Z"): fast = try? internet.parse(value)
    default: fast = nil
    }
    let date = fast ?? standard.date(from: value) ?? fractional.date(from: value)
    if keys.count == 2_048 {
      results.removeValue(forKey: keys[eviction])
      keys[eviction] = value
      eviction = (eviction + 1) % keys.count
    } else { keys.append(value) }
    results[value] = Result(date: date)
    return date
  }
}
extension ISO8601DateFormatter {
  static var fractional: ISO8601DateFormatter {
    let f = ISO8601DateFormatter()
    f.formatOptions.insert(.withFractionalSeconds)
    return f
  }
}
public struct Run: Codable, Identifiable, Sendable {
  public var id: String
  public var botId: String
  public var channelId: String?
  public var status: String
  /// Run origin ("user", "group", "routine", …); nil on older snapshots.
  public var origin: String? = nil
  /// Server-marked routine chain member; group routine runs carry origin
  /// "group", so origin alone cannot tell scheduled work from a reply.
  public var routine: Bool? = nil
  public var isActive: Bool { ["queued", "running"].contains(status) }
  /// Scheduled work, never a stop target.
  public var isRoutine: Bool { routine == true || origin == "routine" }
}
public struct Bootstrap: Codable, Sendable {
  public var cursor: String
  public var bots: [Bot]
  public var channels: [Channel]
  public var latestMessages: [Message]
  public var activeRuns: [Run]
  // Older disk snapshots predate background task activity.
  public var subagents: [SubagentActivity]?
  public var runtime: JSON
  // Authoritative space context returned by 017.1+ servers; nil on older personal servers.
  public var spaceContext: SpaceContext? = nil
}
public struct History: Codable, Sendable {
  public var channelId: String
  public var messages: [Message]
  public var threadContext: [Message]
  public var threadContextTruncated: Bool?
  public var beforeSequence: String?
  public var hasMore: Bool
  public var revision: String
}
public struct MessageContext: Decodable, Sendable {
  public var channelId: String
  public var targetMessageId: String
  public var messages: [Message]
  public var threadContext: [Message]
  public var threadContextTruncated: Bool?
  public var beforeSequence: String?
  public var afterSequence: String?
  public var hasMoreBefore: Bool
  public var hasMoreAfter: Bool
  public var revision: String
}
public struct ChannelState: Decodable, Sendable {
  public var channelId: String
  public var revision: String
  public var runs: [Run]
  public var subagents: [SubagentActivity]?
}
public struct SubagentActivity: Codable, Identifiable, Sendable {
  public var id: String
  public var parentBotId: String
  public var parentChannelId: String
  public var status: String
  public var isActive: Bool { ["provisioning", "queued", "running"].contains(status) }
}
public struct ProductEvent: Decodable, Sendable {
  public var sequence: String
  public var topic: String
  public var entityId: String?
  public var payload: JSON
}
public struct EventBatch: Decodable, Sendable { public var events: [ProductEvent] }
public struct SearchResult: Decodable, Identifiable, Sendable {
  public var id: String
  public var kind: String
  public var title: String
  public var subtitle: String
  public var channelId: String?
  public var messageId: String?
  public var botId: String?
  public var url: String?
}
public struct SearchResponse: Decodable, Sendable { public var results: [SearchResult] }
public struct Routine: Codable, Identifiable, Sendable {
  public var id: String
  public var name: String
  public var prompt: String
  public var schedule: String
  public var scheduleKind: String
  public var timezone: String
  public var enabled: Bool
  public var revision: Int
  public var nextRunAt: String?
  public var latestExecution: JSON?
  public var schedules: [String]?
  public var trigger: JSON?
  public var triggerPresentation: JSON?
  public var scheduleIsEditable: Bool {
    scheduleKind != "event" && (schedules?.count ?? 0) <= 1 && trigger?["type"].string != "group"
  }
}
/// A device fix. Identity is supplied by the authenticated session, never this payload.
public struct DeviceLocation: Codable, Sendable, Equatable {
  public var latitude: Double
  public var longitude: Double
  public var accuracyMeters: Double?
  public var capturedAt: String
  public var device: String
  public init(latitude: Double, longitude: Double, accuracyMeters: Double?, capturedAt: Date) {
    self.latitude = latitude
    self.longitude = longitude
    self.accuracyMeters = accuracyMeters
    self.capturedAt = ISO8601DateFormatter().string(from: capturedAt)
    self.device = "phone"
  }
}

/// OutcomeGo's revision fence is required whenever an optional fix is submitted.
public struct LocationSubmission: Codable, Sendable, Equatable {
  public var fix: DeviceLocation
  public var sharingRevision: String
}
public struct LocationSharingState: Decodable, Sendable {
  public struct Sharing: Decodable, Sendable {
    public var enabled: Bool
    public var revision: String
  }
  public var sharing: Sharing
  public var location: JSON
}

public struct SendInput: Codable, Sendable, Equatable {
  public var content: String
  public var clientId: String
  public var attachments: [Asset]
  public var replyToMessageId: String?
  public var isFork: Bool?
  public var timeZone: String
  /// Prepared immediately before dispatch; never saved into an outbox entry.
  public var location: LocationSubmission?
  public init(
    content: String, clientId: String = UUID().uuidString, attachments: [Asset] = [],
    replyToMessageId: String? = nil, isFork: Bool? = nil
  ) {
    self.content = content
    self.clientId = clientId
    self.attachments = attachments
    self.replyToMessageId = replyToMessageId
    self.isFork = isFork
    self.timeZone = TimeZone.current.identifier
  }
}
public struct DeliveryStatus: Decodable, Sendable {
  public var status: String
  public var message: Message?
  public var messageText: String?
}
public struct MessageResponse: Decodable, Sendable { public var message: Message }

public enum MessageMerge {
  /// Server sequences are decimal strings, potentially larger than a machine integer.
  public static func less(_ lhs: String, _ rhs: String) -> Bool {
    let l = String(lhs.drop(while: { $0 == "0" }))
    let r = String(rhs.drop(while: { $0 == "0" }))
    return l.count == r.count ? l < r : l.count < r.count
  }
  public static func merge(_ existing: [Message], _ incoming: [Message]) -> [Message] {
    var byID = Dictionary(existing.map { ($0.id, $0) }, uniquingKeysWith: { _, new in new })
    for message in incoming {
      if let nonce = message.clientId {
        byID = byID.filter { $0.value.clientId != nonce || $0.key == message.id }
      }
      var next = message
      if let previous = byID[message.id], previous.metadata["type"].string == "widget",
        previous.metadata["respondedValue"] != .null || previous.metadata["widgetDismissed"].bool {
        // A question ID settles once. Later page loads may be stale; retain only
        // its receipt, leaving incoming reactions and other metadata current.
        for key in ["respondedValue", "respondedLabel", "widgetDismissed", "widgetDismissalReason",
          "widgetDismissClientId", "widgetResponseClientId"] {
          next.metadata[key] = previous.metadata[key]
        }
      }
      byID[message.id] = next
    }
    return byID.values.sorted {
      $0.sequence == $1.sequence ? $0.id < $1.id : less($0.sequence, $1.sequence)
    }
  }
}

// Open kind and status strings preserve compatibility with newer Outcome servers.
public struct OutcomeSummary: Decodable, Sendable, Identifiable, Equatable {
  public let id: String
  public let title: String
  public let status: String
  public let kind: String?
  /// To-dos, ideas and notes may have no bot.
  public let botId: String?
  public let currentRevision: Int?
  public let updatedAt: String
}

public struct OutcomeListPage: Decodable, Sendable {
  public let items: [OutcomeSummary]
  public let nextCursor: String?
}

public struct OutcomePlanTask: Decodable, Sendable {
  public let key: String
  public let title: String
  public let instructions: String
  public let botId: String
  public let dependsOn: [String]?
  public let covers: [String]
  public let nature: String
}

public struct OutcomePlan: Decodable, Sendable {
  public let notes: String?
  public let tasks: [OutcomePlanTask]
}

public struct OutcomeTaskReviewBoundary: Decodable, Sendable {
  public let side: String
  public let index: Int
}

public struct OutcomeTaskReviewBasis: Decodable, Sendable {
  public let criterionId: String?
  public let boundary: OutcomeTaskReviewBoundary?
}

public struct OutcomeTaskReviewFinding: Decodable, Sendable {
  public let kind: String
  public let basis: OutcomeTaskReviewBasis
  public let reason: String
}

public struct OutcomeWorkItemReview: Decodable, Sendable {
  public let state: String
  public let findings: [OutcomeTaskReviewFinding]
  public let reworkWorkItemId: String?
}

public struct OutcomePrereviewAttention: Decodable, Sendable {
  public let criterionId: String?
  public let question: String
}

public struct OutcomePrereviewResult: Decodable, Sendable {
  public let criterionId: String
  public let suggestion: String
  public let reason: String
  public let evidenceIds: [String]?
}

public struct OutcomePrereview: Decodable, Sendable {
  public let turnId: String
  public let revision: Int
  public let summary: String
  public let attention: [OutcomePrereviewAttention]
  public let results: [OutcomePrereviewResult]
  public let createdAt: String
}

public struct AdoptPrereviewRequest: Encodable, Sendable, Equatable {
  public let expectedRevision: Int
  public let turnId: String
  public let clientRequestId: String

  public init(expectedRevision: Int, turnId: String, clientRequestId: String) {
    self.expectedRevision = expectedRevision
    self.turnId = turnId
    self.clientRequestId = clientRequestId
  }
}

public struct OutcomeDetail: Decodable, Sendable, Identifiable {
  public let id: String
  public let title: String
  public let status: String
  public let kind: String?
  public let botId: String?
  public let currentRevision: Int?
  public let updatedAt: String
  public let description: String
  public let currentRevisionView: OutcomeContractRevision?
  public let workItems: [OutcomeWorkItem]
  public let outputs: [OutcomeOutput]
  public let evidence: [OutcomeEvidence]
  public let reviews: [OutcomeReview]
  public let plan: OutcomePlan?
  public let prereview: OutcomePrereview?
}

public struct OutcomeContractRevision: Decodable, Sendable, Identifiable {
  public let id: String
  public let revision: Int
  public let status: String
  public let goal: [String]
  public let criteria: [OutcomeCriterion]
}

public struct OutcomeCriterion: Decodable, Sendable, Identifiable {
  public let id: String
  public let ordinal: Int
  public let statement: String
  public let required: Bool
  public let verificationMethod: String
  public let latestResult: String?
}

public struct OutcomeWorkItem: Decodable, Sendable, Identifiable {
  public let id: String
  public let contractRevision: Int
  public let botId: String?
  public let executorType: String
  public let kind: String
  public let title: String
  public let status: String
  public let statusReason: String?
  public let ordinal: Int
  public let planKey: String?
  public let nature: String?
  public let review: OutcomeWorkItemReview?
  public let dependsOn: [String]?
}

public struct OutcomeOutput: Decodable, Sendable, Identifiable {
  public let id: String
  public let workItemId: String
  public let kind: String
  public let title: String
  public let content: String?
  public let contentRef: String?
  public let createdAt: String
}

public struct OutcomeEvidence: Decodable, Sendable, Identifiable {
  public let id: String
  public let criterionId: String?
  public let contractRevision: Int
  public let sourceType: String
  public let sourceRef: String
  public let contentSummary: String
  public let credibility: String
}

public struct OutcomeReview: Decodable, Sendable, Identifiable {
  public let id: String
  public let criterionId: String
  public let contractRevision: Int
  public let sequence: Int
  public let result: String
  public let evidenceIds: [String]
  public let comment: String
  public let reviewedBy: String
  public let reviewedAt: String
}
