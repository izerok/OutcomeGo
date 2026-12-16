import CryptoKit
import Foundation

// MARK: - Space & Server Identity

public enum ServerKind: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
  case personal
  case enterpriseHub = "enterprise_hub"
  case enterpriseEmployeeInstance = "enterprise_employee_instance"
}

public enum SpaceKind: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
  case personal
  case enterprise
}

public enum OutcomeGoSpaceIntent: String, Codable, Equatable, Hashable, Sendable {
  case personal
  case enterprise
  case auto
}

public enum EnterprisePolicyState: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
  case active
  case pausedUnverified = "paused_unverified"
  case revoked
  case restrictedExpired = "restricted_expired"
  case exiting
}

public enum EnterpriseConnectionState: String, Codable, Equatable, Hashable, Sendable {
  case signedOut = "signed_out"
  case probingAndGating = "probing_and_gating"
  case blocked
  case enterpriseOnline = "enterprise_online"
  case enterprisePausedOffline = "enterprise_paused_offline"
}

// MARK: - Enterprise Capabilities

/// Enterprise capability identifiers negotiated across client, employee instance, and Hub.
/// Matches `packages/contracts/src/version-compatibility.ts`.
public enum EnterpriseCapability: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
  case spaceIsolationV1 = "space_isolation_v1"
  case hideModelSettingsV1 = "hide_model_settings_v1"
  case enterpriseDisconnectFailClosedV1 = "enterprise_disconnect_fail_closed_v1"
  case botOwnershipGuardV1 = "bot_ownership_guard_v1"
  case enterpriseModelLockV1 = "enterprise_model_lock_v1"
  case enterpriseExitNoticeV1 = "enterprise_exit_notice_v1"
  case enterpriseBotHandover = "enterprise_bot_handover"
  case collabDelegationOriginChain = "collab.delegation_origin_chain"
  case collabMinimalOutboundSanitizer = "collab.minimal_outbound_sanitizer"
  case collabRevocationAbort = "collab.revocation_abort"
  case collabHandoverManifestSync = "collab.handover_manifest_sync"
  case multiComputerRouting = "multi_computer_routing"
  case isolationTierEnforcement = "isolation_tier_enforcement"
  case reclaimPreservationGate = "reclaim_preservation_gate"
  case acpEnterpriseAdmission = "acp_enterprise_admission"
  case enterpriseTemplateReauthV1 = "enterprise_template_reauth_v1"

  public static let mandatoryClientCapabilities: [EnterpriseCapability] = [
    .spaceIsolationV1,
    .hideModelSettingsV1,
    .enterpriseDisconnectFailClosedV1,
    .botOwnershipGuardV1,
  ]

  public static let mandatoryExitClientCapabilities: [EnterpriseCapability] =
    mandatoryClientCapabilities + [.enterpriseExitNoticeV1]

  public static let mandatoryInstanceCapabilities: [EnterpriseCapability] = [
    .enterpriseModelLockV1,
    .enterpriseDisconnectFailClosedV1,
    .botOwnershipGuardV1,
  ]

  /// Full capability set advertised by this iOS client build.
  /// Declares all 4 mandatory enterprise client capabilities (including `hide_model_settings_v1`)
  /// plus `enterprise_exit_notice_v1` for expired/exiting tenant notices.
  public static let iosClientCapabilities: [EnterpriseCapability] = [
    .spaceIsolationV1,
    .hideModelSettingsV1,
    .enterpriseDisconnectFailClosedV1,
    .botOwnershipGuardV1,
    .enterpriseExitNoticeV1,
  ]
}

// MARK: - Enterprise Error Codes & Client Headers

public enum EnterpriseErrorCode: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
  case spaceKindMismatch = "space_kind_mismatch"
  case enterpriseSessionRevoked = "enterprise_session_revoked"
  case employeeInstanceUnassigned = "employee_instance_unassigned"
  case enterprisePolicyUnverified = "enterprise_policy_unverified"
  case hostedSpaceUnknown = "hosted_space_unknown"
  case inviteTargetUnverified = "invite_target_unverified"
  case enterpriseCapabilityMissing = "enterprise_capability_missing"
  case enterpriseInstanceCapabilityMissing = "enterprise_instance_capability_missing"
  case enterpriseClientUpgradeRequired = "enterprise_client_upgrade_required"
  case enterpriseInstanceUpgradeRequired = "enterprise_instance_upgrade_required"
  case enterpriseMemberBlocked = "enterprise_member_blocked"
  case enterpriseRestrictedExpired = "enterprise_restricted_expired"
  case enterpriseExiting = "enterprise_exiting"
  case enterpriseModelManagedByHub = "enterprise_model_managed_by_hub"

  private static let hubCodeMap: [String: EnterpriseErrorCode] = [
    "SERVER_TYPE_MISMATCH": .spaceKindMismatch,
    "SPACE_KIND_MISMATCH": .spaceKindMismatch,
    "CLIENT_INCOMPATIBLE_MANDATORY": .enterpriseCapabilityMissing,
    "ENTERPRISE_CAPABILITY_MISSING": .enterpriseCapabilityMissing,
    "INSTANCE_INCOMPATIBLE_MANDATORY": .enterpriseInstanceCapabilityMissing,
    "ENTERPRISE_INSTANCE_CAPABILITY_MISSING": .enterpriseInstanceCapabilityMissing,
    "CLIENT_UPGRADE_REQUIRED": .enterpriseClientUpgradeRequired,
    "ENTERPRISE_CLIENT_UPGRADE_REQUIRED": .enterpriseClientUpgradeRequired,
    "INSTANCE_UPGRADE_REQUIRED": .enterpriseInstanceUpgradeRequired,
    "ENTERPRISE_INSTANCE_UPGRADE_REQUIRED": .enterpriseInstanceUpgradeRequired,
    "INSTANCE_UNASSIGNED": .employeeInstanceUnassigned,
    "EMPLOYEE_INSTANCE_UNASSIGNED": .employeeInstanceUnassigned,
    "MEMBER_ACCESS_BLOCKED": .enterpriseMemberBlocked,
    "ENTERPRISE_MEMBER_BLOCKED": .enterpriseMemberBlocked,
    "MEMBER_REVOKED": .enterpriseSessionRevoked,
    "SESSION_REVOKED": .enterpriseSessionRevoked,
    "ENTERPRISE_SESSION_REVOKED": .enterpriseSessionRevoked,
    "POLICY_UNVERIFIED": .enterprisePolicyUnverified,
    "ENTERPRISE_POLICY_UNVERIFIED": .enterprisePolicyUnverified,
    "HOSTED_SPACE_UNKNOWN": .hostedSpaceUnknown,
    "INVITE_TARGET_UNVERIFIED": .inviteTargetUnverified,
    "RESTRICTED_EXPIRED": .enterpriseRestrictedExpired,
    "TENANT_RESTRICTED": .enterpriseRestrictedExpired,
    "ENTERPRISE_RESTRICTED_EXPIRED": .enterpriseRestrictedExpired,
    "TENANT_EXITING": .enterpriseExiting,
    "ENTERPRISE_EXITING": .enterpriseExiting,
    "ENTERPRISE_MODEL_MANAGED_BY_HUB": .enterpriseModelManagedByHub,
  ]

  public static func normalize(_ raw: String?) -> EnterpriseErrorCode? {
    guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty
    else { return nil }
    if let direct = EnterpriseErrorCode(rawValue: trimmed.lowercased()) {
      return direct
    }
    return hubCodeMap[trimmed.uppercased()]
  }
}

public enum OutcomeGoClientHeader {
  public static let clientType = "X-OutcomeGo-Client-Type"
  public static let clientVersion = "X-OutcomeGo-Client-Version"
  public static let clientProtocol = "X-OutcomeGo-Client-Protocol"
  public static let clientCapabilities = "X-OutcomeGo-Client-Capabilities"
  public static let spaceIntent = "X-OutcomeGo-Space-Intent"
  public static let apiProtocolVersion = 2
}

// MARK: - Auth Config & Space Context Contracts

public struct SpaceDescriptor: Codable, Equatable, Sendable {
  public let spaceKind: SpaceKind
  public let enterpriseId: String?
  public let enterpriseName: String?
  public let authMethods: [String]?

  public init(
    spaceKind: SpaceKind,
    enterpriseId: String? = nil,
    enterpriseName: String? = nil,
    authMethods: [String]? = nil
  ) {
    self.spaceKind = spaceKind
    self.enterpriseId = enterpriseId
    self.enterpriseName = enterpriseName
    self.authMethods = authMethods
  }
}

public struct EnterpriseCompatibilityRequirement: Codable, Equatable, Sendable {
  public let minimumClientVersion: String?
  public let maximumClientVersionExclusive: String?
  public let recommendedClientVersion: String?
  public let minimumInstanceVersion: String?
  public let mandatoryClientCapabilities: [String]
  public let mandatoryInstanceCapabilities: [String]?
  public let optionalCapabilities: [String]?
  public let policyState: EnterprisePolicyState?

  public init(
    minimumClientVersion: String? = nil,
    maximumClientVersionExclusive: String? = nil,
    recommendedClientVersion: String? = nil,
    minimumInstanceVersion: String? = nil,
    mandatoryClientCapabilities: [String] = [],
    mandatoryInstanceCapabilities: [String]? = nil,
    optionalCapabilities: [String]? = nil,
    policyState: EnterprisePolicyState? = nil
  ) {
    self.minimumClientVersion = minimumClientVersion
    self.maximumClientVersionExclusive = maximumClientVersionExclusive
    self.recommendedClientVersion = recommendedClientVersion
    self.minimumInstanceVersion = minimumInstanceVersion
    self.mandatoryClientCapabilities = mandatoryClientCapabilities
    self.mandatoryInstanceCapabilities = mandatoryInstanceCapabilities
    self.optionalCapabilities = optionalCapabilities
    self.policyState = policyState
  }

  private enum CodingKeys: String, CodingKey {
    case minimumClientVersion, maximumClientVersionExclusive, recommendedClientVersion
    case minimumInstanceVersion, mandatoryClientCapabilities, mandatoryInstanceCapabilities
    case optionalCapabilities, policyState
  }

  public init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    minimumClientVersion = try container.decodeIfPresent(String.self, forKey: .minimumClientVersion)
    maximumClientVersionExclusive = try container.decodeIfPresent(
      String.self, forKey: .maximumClientVersionExclusive)
    recommendedClientVersion = try container.decodeIfPresent(
      String.self, forKey: .recommendedClientVersion)
    minimumInstanceVersion = try container.decodeIfPresent(
      String.self, forKey: .minimumInstanceVersion)
    mandatoryClientCapabilities =
      try container.decodeIfPresent([String].self, forKey: .mandatoryClientCapabilities) ?? []
    mandatoryInstanceCapabilities = try container.decodeIfPresent(
      [String].self, forKey: .mandatoryInstanceCapabilities)
    optionalCapabilities = try container.decodeIfPresent([String].self, forKey: .optionalCapabilities)
    policyState = try container.decodeIfPresent(EnterprisePolicyState.self, forKey: .policyState)
  }
}

public struct AuthConfig: Codable, Equatable, Sendable {
  public let mode: String
  public let serverKind: ServerKind?
  public let space: SpaceDescriptor?
  public let compatibility: EnterpriseCompatibilityRequirement?

  public var resolvedServerKind: ServerKind {
    serverKind ?? .personal
  }

  public init(
    mode: String,
    serverKind: ServerKind? = nil,
    space: SpaceDescriptor? = nil,
    compatibility: EnterpriseCompatibilityRequirement? = nil
  ) {
    self.mode = mode
    self.serverKind = serverKind
    self.space = space
    self.compatibility = compatibility
  }
}

public struct SpaceContext: Codable, Equatable, Sendable {
  public let spaceKind: SpaceKind
  public let enterpriseId: String?
  public let enterpriseName: String?
  public let serverDisplayUrl: String
  public let userDisplayName: String
  public let policyState: EnterprisePolicyState
  public let grantedCapabilities: [String]

  public init(
    spaceKind: SpaceKind,
    enterpriseId: String? = nil,
    enterpriseName: String? = nil,
    serverDisplayUrl: String,
    userDisplayName: String,
    policyState: EnterprisePolicyState = .active,
    grantedCapabilities: [String] = []
  ) {
    self.spaceKind = spaceKind
    self.enterpriseId = enterpriseId
    self.enterpriseName = enterpriseName
    self.serverDisplayUrl = serverDisplayUrl
    self.userDisplayName = userDisplayName
    self.policyState = policyState
    self.grantedCapabilities = grantedCapabilities
  }

  private enum CodingKeys: String, CodingKey {
    case spaceKind, enterpriseId, enterpriseName, serverDisplayUrl, userDisplayName, policyState
    case grantedCapabilities
  }

  public init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    spaceKind = try container.decodeIfPresent(SpaceKind.self, forKey: .spaceKind) ?? .personal
    enterpriseId = try container.decodeIfPresent(String.self, forKey: .enterpriseId)
    enterpriseName = try container.decodeIfPresent(String.self, forKey: .enterpriseName)
    serverDisplayUrl = try container.decodeIfPresent(String.self, forKey: .serverDisplayUrl) ?? ""
    userDisplayName = try container.decodeIfPresent(String.self, forKey: .userDisplayName) ?? ""
    policyState =
      try container.decodeIfPresent(EnterprisePolicyState.self, forKey: .policyState) ?? .active
    grantedCapabilities =
      try container.decodeIfPresent([String].self, forKey: .grantedCapabilities) ?? []
  }
}

// MARK: - 017.2 Workspace Model Policy & Read-Only Personal Enterprise Token Usage

public struct WorkspaceModelPolicyView: Codable, Equatable, Sendable {
  public let spaceMode: SpaceKind
  public let spaceId: String
  public let allowModelConfiguration: Bool
  public let hideModelSettings: Bool
  public let modelSourceMode: String
  public let enabledCapabilities: [String]
  public let acpEnabled: Bool
  public let policyConfirmed: Bool
  public let updatedAt: String?

  public init(
    spaceMode: SpaceKind,
    spaceId: String,
    allowModelConfiguration: Bool,
    hideModelSettings: Bool,
    modelSourceMode: String,
    enabledCapabilities: [String] = [],
    acpEnabled: Bool = false,
    policyConfirmed: Bool = true,
    updatedAt: String? = nil
  ) {
    self.spaceMode = spaceMode
    self.spaceId = spaceId
    self.allowModelConfiguration = allowModelConfiguration
    self.hideModelSettings = hideModelSettings
    self.modelSourceMode = modelSourceMode
    self.enabledCapabilities = enabledCapabilities
    self.acpEnabled = acpEnabled
    self.policyConfirmed = policyConfirmed
    self.updatedAt = updatedAt
  }

  private enum CodingKeys: String, CodingKey {
    case spaceMode, spaceId, allowModelConfiguration, hideModelSettings, modelSourceMode
    case enabledCapabilities, acpEnabled, policyConfirmed, updatedAt
  }

  public init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    spaceMode = try container.decodeIfPresent(SpaceKind.self, forKey: .spaceMode) ?? .personal
    spaceId = try container.decodeIfPresent(String.self, forKey: .spaceId) ?? ""
    allowModelConfiguration =
      try container.decodeIfPresent(Bool.self, forKey: .allowModelConfiguration)
      ?? (spaceMode == .personal)
    hideModelSettings =
      try container.decodeIfPresent(Bool.self, forKey: .hideModelSettings)
      ?? (spaceMode == .enterprise)
    modelSourceMode =
      try container.decodeIfPresent(String.self, forKey: .modelSourceMode)
      ?? (spaceMode == .enterprise ? "hub_managed" : "personal")
    enabledCapabilities =
      try container.decodeIfPresent([String].self, forKey: .enabledCapabilities) ?? []
    acpEnabled = try container.decodeIfPresent(Bool.self, forKey: .acpEnabled) ?? false
    policyConfirmed = try container.decodeIfPresent(Bool.self, forKey: .policyConfirmed) ?? false
    updatedAt = try container.decodeIfPresent(String.self, forKey: .updatedAt)
  }
}

public enum PersonalEnterpriseTokenUsageStatus: String, Codable, Equatable, Hashable, Sendable {
  case ready
  case unknown
  case updating
  case notApplicable = "not_applicable"
}

/// Strictly allow-listed employee-facing read-only enterprise Token usage view.
/// Structurally forbids provider, model, account, cost, budget, quota, and other users' fields,
/// and guarantees missing or non-ready counts never coerce to `0`.
public struct PersonalEnterpriseTokenUsageView: Codable, Equatable, Sendable {
  public static let allowedKeys: Set<String> = [
    "spaceMode",
    "spaceId",
    "status",
    "totalTokens",
    "inputTokens",
    "outputTokens",
    "windowLabel",
    "updatedAt",
  ]

  public let spaceMode: SpaceKind
  public let spaceId: String
  public let status: PersonalEnterpriseTokenUsageStatus
  public let totalTokens: Int64?
  public let inputTokens: Int64?
  public let outputTokens: Int64?
  public let windowLabel: String
  public let updatedAt: String?

  public init(
    spaceId: String,
    status: PersonalEnterpriseTokenUsageStatus,
    totalTokens: Int64? = nil,
    inputTokens: Int64? = nil,
    outputTokens: Int64? = nil,
    windowLabel: String = "current_period",
    updatedAt: String? = nil
  ) {
    self.spaceMode = .enterprise
    self.spaceId = spaceId
    let normalizedTotal = status == .ready ? totalTokens.flatMap { $0 >= 0 ? $0 : nil } : nil
    let effectiveStatus: PersonalEnterpriseTokenUsageStatus =
      (status == .ready && normalizedTotal == nil) ? .unknown : status
    self.status = effectiveStatus
    self.totalTokens = effectiveStatus == .ready ? normalizedTotal : nil
    self.inputTokens =
      effectiveStatus == .ready ? inputTokens.flatMap { $0 >= 0 ? $0 : nil } : nil
    self.outputTokens =
      effectiveStatus == .ready ? outputTokens.flatMap { $0 >= 0 ? $0 : nil } : nil
    let trimmedWindow = windowLabel.trimmingCharacters(in: .whitespacesAndNewlines)
    self.windowLabel = trimmedWindow.isEmpty ? "current_period" : trimmedWindow
    let trimmedUpdated = updatedAt?.trimmingCharacters(in: .whitespacesAndNewlines)
    self.updatedAt = (trimmedUpdated?.isEmpty == false) ? trimmedUpdated : nil
  }

  /// Sanitizes an untrusted JSON payload from `/api/workspace/token-usage` using a strict allow-list.
  /// Any leaked provider/model/account/cost/budget/other-user fields are dropped, and missing or
  /// non-ready values remain `nil` (never coerced to `0`).
  public static func sanitize(from json: JSON) throws -> PersonalEnterpriseTokenUsageView {
    guard case .object(let dict) = json else {
      throw APIError.invalidResponse
    }
    let spaceId = (dict["spaceId"]?.string ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    guard !spaceId.isEmpty else {
      throw APIError("PersonalEnterpriseTokenUsageView requires spaceId")
    }
    let rawStatus = dict["status"]?.string ?? ""
    let parsedStatus = PersonalEnterpriseTokenUsageStatus(rawValue: rawStatus) ?? .unknown
    let windowLabel = dict["windowLabel"]?.string ?? "current_period"
    let updatedAt = dict["updatedAt"].flatMap { value -> String? in
      guard case .string(let s) = value else { return nil }
      return s
    }

    func nonNegativeCount(_ value: JSON?) -> Int64? {
      guard case .number(let n) = value, n.isFinite, n >= 0, n <= Double(Int64.max) else {
        return nil
      }
      return Int64(n.rounded(.towardZero))
    }

    return PersonalEnterpriseTokenUsageView(
      spaceId: spaceId,
      status: parsedStatus,
      totalTokens: nonNegativeCount(dict["totalTokens"]),
      inputTokens: nonNegativeCount(dict["inputTokens"]),
      outputTokens: nonNegativeCount(dict["outputTokens"]),
      windowLabel: windowLabel,
      updatedAt: updatedAt
    )
  }

  /// User-facing display text for a token count. Missing or non-ready states always render
  /// an explicit unknown/updating/not-applicable label and never fall back to `"0"`.
  public func formattedCount(_ count: Int64?) -> String {
    switch status {
    case .updating:
      return "统计更新中"
    case .notApplicable:
      return "不适用"
    case .unknown:
      return "未知"
    case .ready:
      guard let count else { return "未知" }
      return NumberFormatter.localizedString(from: NSNumber(value: count), number: .decimal)
    }
  }

  public var formattedTotalTokens: String {
    formattedCount(totalTokens)
  }
}

// MARK: - Personal Space Detailed Model Token Usage (Spec 018)

public enum PersonalUsagePeriod: String, CaseIterable, Codable, Equatable, Hashable, Sendable {
  case today = "today"
  case last7Days = "7d"
  case last30Days = "30d"
  case currentMonth = "current_month"
  case all = "all"
}

public enum UsageTaskType: String, CaseIterable, Codable, Equatable, Hashable, Sendable {
  case chat = "chat"
  case routine = "routine"
  case cloudComputer = "cloud_computer"
  case other = "other"
}

public enum PersonalUsageSummaryStatus: String, Codable, Equatable, Hashable, Sendable {
  case ready
  case partial
  case empty
  case unknown
}

public struct TokenUsageMetrics: Codable, Equatable, Sendable {
  public let totalTokens: Int64?
  public let inputTokens: Int64?
  public let cachedInputTokens: Int64?
  public let outputTokens: Int64?
  public let reasoningTokens: Int64?
  public let invocationCount: Int
  public let knownInvocationCount: Int
  public let unknownInvocationCount: Int
  public let notApplicableInvocationCount: Int

  public init(
    totalTokens: Int64?,
    inputTokens: Int64?,
    cachedInputTokens: Int64?,
    outputTokens: Int64?,
    reasoningTokens: Int64?,
    invocationCount: Int,
    knownInvocationCount: Int,
    unknownInvocationCount: Int,
    notApplicableInvocationCount: Int
  ) {
    self.totalTokens = totalTokens
    self.inputTokens = inputTokens
    self.cachedInputTokens = cachedInputTokens
    self.outputTokens = outputTokens
    self.reasoningTokens = reasoningTokens
    self.invocationCount = invocationCount
    self.knownInvocationCount = knownInvocationCount
    self.unknownInvocationCount = unknownInvocationCount
    self.notApplicableInvocationCount = notApplicableInvocationCount
  }

  static func parse(from dict: [String: JSON]) -> TokenUsageMetrics {
    func optInt64(_ value: JSON?) -> Int64? {
      guard case .number(let n) = value, n.isFinite, n >= 0, n <= Double(Int64.max) else {
        return nil
      }
      return Int64(n.rounded(.towardZero))
    }
    func nonNegInt(_ value: JSON?) -> Int {
      guard case .number(let n) = value, n.isFinite, n >= 0 else { return 0 }
      return Int(n.rounded(.towardZero))
    }
    return TokenUsageMetrics(
      totalTokens: optInt64(dict["totalTokens"]),
      inputTokens: optInt64(dict["inputTokens"]),
      cachedInputTokens: optInt64(dict["cachedInputTokens"]),
      outputTokens: optInt64(dict["outputTokens"]),
      reasoningTokens: optInt64(dict["reasoningTokens"]),
      invocationCount: nonNegInt(dict["invocationCount"]),
      knownInvocationCount: nonNegInt(dict["knownInvocationCount"]),
      unknownInvocationCount: nonNegInt(dict["unknownInvocationCount"]),
      notApplicableInvocationCount: nonNegInt(dict["notApplicableInvocationCount"])
    )
  }
}

public struct PersonalUsagePeriodBucket: Codable, Equatable, Identifiable, Sendable {
  public var id: String { bucketKey }
  public let bucketKey: String
  public let label: String
  public let startAt: String
  public let endAt: String
  public let metrics: TokenUsageMetrics
}

public struct PersonalUsageModelItem: Codable, Equatable, Identifiable, Sendable {
  public var id: String { key }
  public let key: String
  public let providerId: String?
  public let providerName: String?
  public let modelId: String?
  public let modelName: String?
  public let sharePercent: Double
  public let metrics: TokenUsageMetrics
}

public struct PersonalUsageBotItem: Codable, Equatable, Identifiable, Sendable {
  public var id: String { key }
  public let key: String
  public let botId: String?
  public let botName: String?
  public let botIcon: String?
  public let botColor: String?
  public let hasAvatar: Bool
  public let botUpdatedAt: String?
  public let deleted: Bool
  public let system: Bool
  public let sharePercent: Double
  public let metrics: TokenUsageMetrics
}

public struct PersonalUsageTaskTypeItem: Codable, Equatable, Identifiable, Sendable {
  public var id: String { taskType.rawValue }
  public let taskType: UsageTaskType
  public let sharePercent: Double
  public let metrics: TokenUsageMetrics
}

public struct PersonalTokenUsageDetailsView: Codable, Equatable, Sendable {
  public let spaceMode: SpaceKind
  public let period: PersonalUsagePeriod
  public let bucketGranularity: String
  public let rangeStartAt: String?
  public let rangeEndAt: String
  public let status: PersonalUsageSummaryStatus
  public let summary: TokenUsageMetrics
  public let byPeriod: [PersonalUsagePeriodBucket]
  public let byModel: [PersonalUsageModelItem]
  public let byBot: [PersonalUsageBotItem]
  public let byTaskType: [PersonalUsageTaskTypeItem]
  public let updatedAt: String?

  public static func parse(from json: JSON) throws -> PersonalTokenUsageDetailsView {
    guard case .object(let dict) = json else {
      throw APIError.invalidResponse
    }
    if let rawMode = dict["spaceMode"]?.string, rawMode != "personal" {
      throw APIError("PersonalTokenUsageDetailsView requires personal spaceMode")
    }
    func optString(_ value: JSON?) -> String? {
      guard case .string(let s) = value else { return nil }
      let trimmed = s.trimmingCharacters(in: .whitespacesAndNewlines)
      return trimmed.isEmpty ? nil : trimmed
    }
    func clampPercent(_ value: JSON?) -> Double {
      guard case .number(let n) = value, n.isFinite else { return 0 }
      return min(100, max(0, (n * 10).rounded() / 10))
    }

    let period = PersonalUsagePeriod(rawValue: dict["period"]?.string ?? "") ?? .last30Days
    let granularity = optString(dict["bucketGranularity"]) ?? "day"
    let rangeStartAt = optString(dict["rangeStartAt"])
    let rangeEndAt = optString(dict["rangeEndAt"]) ?? ""
    let status = PersonalUsageSummaryStatus(rawValue: dict["status"]?.string ?? "") ?? .unknown
    let summaryDict: [String: JSON] = {
      if case .object(let s) = dict["summary"] { return s }
      return [:]
    }()
    let summary = TokenUsageMetrics.parse(from: summaryDict)

    var byPeriod: [PersonalUsagePeriodBucket] = []
    if case .array(let items) = dict["byPeriod"] {
      for item in items {
        guard case .object(let rec) = item, let key = optString(rec["bucketKey"]) else { continue }
        byPeriod.append(
          PersonalUsagePeriodBucket(
            bucketKey: key,
            label: optString(rec["label"]) ?? key,
            startAt: optString(rec["startAt"]) ?? rangeEndAt,
            endAt: optString(rec["endAt"]) ?? rangeEndAt,
            metrics: TokenUsageMetrics.parse(from: rec)
          )
        )
      }
    }

    var byModel: [PersonalUsageModelItem] = []
    if case .array(let items) = dict["byModel"] {
      for item in items {
        guard case .object(let rec) = item else { continue }
        byModel.append(
          PersonalUsageModelItem(
            key: optString(rec["key"]) ?? "unknown::unknown",
            providerId: optString(rec["providerId"]),
            providerName: optString(rec["providerName"]),
            modelId: optString(rec["modelId"]),
            modelName: optString(rec["modelName"]),
            sharePercent: clampPercent(rec["sharePercent"]),
            metrics: TokenUsageMetrics.parse(from: rec)
          )
        )
      }
    }

    var byBot: [PersonalUsageBotItem] = []
    if case .array(let items) = dict["byBot"] {
      for item in items {
        guard case .object(let rec) = item else { continue }
        byBot.append(
          PersonalUsageBotItem(
            key: optString(rec["key"]) ?? "__system__",
            botId: optString(rec["botId"]),
            botName: optString(rec["botName"]),
            botIcon: optString(rec["botIcon"]),
            botColor: optString(rec["botColor"]),
            hasAvatar: rec["hasAvatar"]?.bool == true,
            botUpdatedAt: optString(rec["botUpdatedAt"]),
            deleted: rec["deleted"]?.bool == true,
            system: rec["system"]?.bool == true,
            sharePercent: clampPercent(rec["sharePercent"]),
            metrics: TokenUsageMetrics.parse(from: rec)
          )
        )
      }
    }

    var byTaskType: [PersonalUsageTaskTypeItem] = []
    if case .array(let items) = dict["byTaskType"] {
      for item in items {
        guard case .object(let rec) = item,
          let taskType = UsageTaskType(rawValue: rec["taskType"]?.string ?? "")
        else { continue }
        byTaskType.append(
          PersonalUsageTaskTypeItem(
            taskType: taskType,
            sharePercent: clampPercent(rec["sharePercent"]),
            metrics: TokenUsageMetrics.parse(from: rec)
          )
        )
      }
    }

    return PersonalTokenUsageDetailsView(
      spaceMode: .personal,
      period: period,
      bucketGranularity: granularity,
      rangeStartAt: rangeStartAt,
      rangeEndAt: rangeEndAt,
      status: status,
      summary: summary,
      byPeriod: byPeriod,
      byModel: byModel,
      byBot: byBot,
      byTaskType: byTaskType,
      updatedAt: optString(dict["updatedAt"])
    )
  }
}

// MARK: - Deterministic Cross-Platform Space Partition Key

public enum SpacePartitionKeyError: Error, LocalizedError, Equatable, Sendable {
  case missingServerURL
  case invalidServerURL(String)
  case unsupportedScheme(String)
  case embeddedCredentialsNotAllowed
  case missingEnterpriseID
  case missingUserID
  case invalidSegment(String)

  public var errorDescription: String? {
    switch self {
    case .missingServerURL: return "Server URL is required"
    case .invalidServerURL(let url): return "Invalid server URL: \(url)"
    case .unsupportedScheme(let scheme): return "Unsupported server URL scheme: \(scheme)"
    case .embeddedCredentialsNotAllowed: return "Server URL must not contain embedded credentials"
    case .missingEnterpriseID: return "Enterprise space partition key requires enterpriseId"
    case .missingUserID: return "Enterprise space partition key requires userId"
    case .invalidSegment(let field): return "Invalid space partition \(field)"
    }
  }
}

/// Deterministic space partition key matching `packages/contracts/src/space-access.ts`
/// and `packages/contracts/test/fixtures/space-partition-vectors.json`.
public enum SpacePartitionKey {
  public static let personalPartitionID = "__personal__"
  public static let localUserID = "__local__"

  private static func sanitizeSegment(_ value: String, field: String) throws -> String {
    let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty,
      !trimmed.contains("|"),
      !trimmed.contains("\r"),
      !trimmed.contains("\n"),
      !trimmed.contains("\0")
    else {
      throw SpacePartitionKeyError.invalidSegment(field)
    }
    return trimmed
  }

  /// Normalizes a server URL to lowercase `<scheme>://<host>[:non-default-port]` without credentials,
  /// matching WHATWG URL `parsed.origin.toLowerCase()`.
  public static func normalizeServerOrigin(_ serverUrl: String) throws -> String {
    let trimmed = serverUrl.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { throw SpacePartitionKeyError.missingServerURL }
    guard let components = URLComponents(string: trimmed) else {
      throw SpacePartitionKeyError.invalidServerURL(serverUrl)
    }
    guard let rawScheme = components.scheme?.lowercased(), !rawScheme.isEmpty else {
      throw SpacePartitionKeyError.invalidServerURL(serverUrl)
    }
    guard rawScheme == "http" || rawScheme == "https" else {
      throw SpacePartitionKeyError.unsupportedScheme("\(rawScheme):")
    }
    if components.user != nil || components.password != nil {
      throw SpacePartitionKeyError.embeddedCredentialsNotAllowed
    }
    guard let rawHost = components.host, !rawHost.isEmpty else {
      throw SpacePartitionKeyError.invalidServerURL(serverUrl)
    }
    let loweredHost = rawHost.lowercased()
    let formattedHost =
      (loweredHost.contains(":") && !loweredHost.hasPrefix("[")) ? "[\(loweredHost)]" : loweredHost
    let defaultPort = rawScheme == "https" ? 443 : 80
    if let port = components.port, port != defaultPort {
      return "\(rawScheme)://\(formattedHost):\(port)"
    }
    return "\(rawScheme)://\(formattedHost)"
  }

  /// Builds the canonical partition key:
  /// `<spaceKind>|<normalizedServerOrigin>|<enterpriseIdOrPersonal>|<userId>`
  public static func canonicalPartitionKey(
    spaceKind: SpaceKind,
    serverUrl: String,
    enterpriseId: String? = nil,
    userId: String? = nil
  ) throws -> String {
    let origin = try normalizeServerOrigin(serverUrl)
    switch spaceKind {
    case .personal:
      let trimmedUser = userId?.trimmingCharacters(in: .whitespacesAndNewlines)
      let userSegment =
        (trimmedUser?.isEmpty == false)
        ? try sanitizeSegment(trimmedUser!, field: "userId")
        : localUserID
      return "personal|\(origin)|\(personalPartitionID)|\(userSegment)"
    case .enterprise:
      guard let rawEnterprise = enterpriseId,
        !rawEnterprise.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
      else {
        throw SpacePartitionKeyError.missingEnterpriseID
      }
      guard let rawUser = userId,
        !rawUser.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
      else {
        throw SpacePartitionKeyError.missingUserID
      }
      let enterpriseSegment = try sanitizeSegment(rawEnterprise, field: "enterpriseId")
      let userSegment = try sanitizeSegment(rawUser, field: "userId")
      return "enterprise|\(origin)|\(enterpriseSegment)|\(userSegment)"
    }
  }

  /// Computes the 64-character lowercase SHA-256 hex digest of a canonical partition key string.
  public static func sha256Hex(_ canonicalKey: String) -> String {
    SHA256.hash(data: Data(canonicalKey.utf8))
      .map { String(format: "%02x", $0) }
      .joined()
  }

  /// Computes the deterministic SHA-256 partition hash from space components.
  public static func partitionHash(
    spaceKind: SpaceKind,
    serverUrl: String,
    enterpriseId: String? = nil,
    userId: String? = nil
  ) throws -> String {
    let canonical = try canonicalPartitionKey(
      spaceKind: spaceKind,
      serverUrl: serverUrl,
      enterpriseId: enterpriseId,
      userId: userId
    )
    return sha256Hex(canonical)
  }

  /// Computes a pre-authentication bucket hash (e.g. for `last-username` before a `userId` is known)
  /// that still strictly separates personal vs enterprise spaces on the same or different origins.
  public static func preAuthBucketHash(
    spaceKind: SpaceKind,
    serverUrl: String,
    enterpriseId: String? = nil
  ) -> String {
    let origin =
      (try? normalizeServerOrigin(API.withDefaultScheme(serverUrl)))
      ?? serverUrl.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let scope =
      spaceKind == .enterprise
      ? (enterpriseId?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty ?? "__enterprise__")
      : personalPartitionID
    return sha256Hex("\(spaceKind.rawValue)|\(origin)|\(scope)|__preauth__")
  }
}

private extension String {
  var nilIfEmpty: String? { isEmpty ? nil : self }
}

// MARK: - Endpoint Intent Validation (Anti-Misselection)

public enum EndpointMismatchReason: Equatable, Sendable {
  /// User left "Connect to Enterprise" off, but entered an Enterprise Hub address.
  case enterpriseHubRequiresToggle
  /// User enabled "Connect to Enterprise", but entered a personal/legacy server address.
  case personalServerRejectsEnterpriseToggle
  /// User entered an internal enterprise employee instance URL directly.
  case directEmployeeInstanceForbidden
  /// Enterprise Hub did not return a valid enterprise identifier.
  case enterpriseDescriptorIncomplete
}

public struct EndpointValidationFailure: Error, LocalizedError, Equatable, Sendable {
  public let reason: EndpointMismatchReason
  public let code: EnterpriseErrorCode
  public let message: String

  public var errorDescription: String? { message }

  public init(reason: EndpointMismatchReason, code: EnterpriseErrorCode = .spaceKindMismatch, message: String) {
    self.reason = reason
    self.code = code
    self.message = message
  }
}

/// Validates that the probed endpoint's `serverKind` matches the user's explicit space intent.
/// Never auto-switches toggles or silently downgrades to personal mode.
public func validateEnterpriseEndpointIntent(
  connectToEnterprise: Bool,
  authConfig: AuthConfig
) throws {
  let kind = authConfig.resolvedServerKind
  switch (connectToEnterprise, kind) {
  case (false, .personal):
    return
  case (false, .enterpriseHub):
    throw EndpointValidationFailure(
      reason: .enterpriseHubRequiresToggle,
      message: "该地址是企业 Hub，请先勾选“连接到企业”后再继续，系统不会自动切换连接模式。"
    )
  case (true, .personal):
    throw EndpointValidationFailure(
      reason: .personalServerRejectsEnterpriseToggle,
      message: "该地址是个人服务器，请核对企业 Hub 地址或取消勾选“连接到企业”。"
    )
  case (_, .enterpriseEmployeeInstance):
    throw EndpointValidationFailure(
      reason: .directEmployeeInstanceForbidden,
      message: "该地址是企业内部员工实例，请改为填写企业 Hub 地址并勾选“连接到企业”接入。"
    )
  case (true, .enterpriseHub):
    let enterpriseId = authConfig.space?.enterpriseId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    guard !enterpriseId.isEmpty else {
      throw EndpointValidationFailure(
        reason: .enterpriseDescriptorIncomplete,
        code: .enterprisePolicyUnverified,
        message: "企业 Hub 未返回有效的企业标识，请核对地址或联系企业管理员。"
      )
    }
  }
}

// MARK: - Three-Party Enterprise Compatibility Evaluation

public enum EnterpriseCompatibilityVerdict: String, Codable, Equatable, Sendable {
  case compatible
  case updateRecommended = "update-recommended"
  case compatibleDegraded = "compatible-degraded"
  case enterpriseBlockedClientUpgradeRequired = "enterprise-blocked-client-upgrade-required"
  case enterpriseBlockedInstanceUpgradeRequired = "enterprise-blocked-instance-upgrade-required"
}

public struct EnterpriseClientCompatibilitySubject: Equatable, Sendable {
  public let version: String
  public let apiProtocolVersion: Int?
  public let capabilities: [String]

  public init(
    version: String,
    apiProtocolVersion: Int? = OutcomeGoClientHeader.apiProtocolVersion,
    capabilities: [String]
  ) {
    self.version = version
    self.apiProtocolVersion = apiProtocolVersion
    self.capabilities = capabilities
  }
}

public struct EnterpriseInstanceCompatibilitySubject: Equatable, Sendable {
  public let version: String?
  public let apiProtocolVersion: Int?
  public let capabilities: [String]

  public init(
    version: String?,
    apiProtocolVersion: Int? = OutcomeGoClientHeader.apiProtocolVersion,
    capabilities: [String] = []
  ) {
    self.version = version
    self.apiProtocolVersion = apiProtocolVersion
    self.capabilities = capabilities
  }
}

public struct EnterpriseHubCompatibilityPolicy: Equatable, Sendable {
  public let version: String?
  public let apiProtocolVersion: Int?
  public let minimumClientVersion: String?
  public let maximumClientVersionExclusive: String?
  public let recommendedClientVersion: String?
  public let minimumInstanceVersion: String?
  public let mandatoryClientCapabilities: [String]
  public let mandatoryInstanceCapabilities: [String]
  public let optionalCapabilities: [String]?
  public let policyState: EnterprisePolicyState?

  public init(
    version: String? = nil,
    apiProtocolVersion: Int? = nil,
    minimumClientVersion: String? = nil,
    maximumClientVersionExclusive: String? = nil,
    recommendedClientVersion: String? = nil,
    minimumInstanceVersion: String? = nil,
    mandatoryClientCapabilities: [String] = [],
    mandatoryInstanceCapabilities: [String] = [],
    optionalCapabilities: [String]? = nil,
    policyState: EnterprisePolicyState? = nil
  ) {
    self.version = version
    self.apiProtocolVersion = apiProtocolVersion
    self.minimumClientVersion = minimumClientVersion
    self.maximumClientVersionExclusive = maximumClientVersionExclusive
    self.recommendedClientVersion = recommendedClientVersion
    self.minimumInstanceVersion = minimumInstanceVersion
    self.mandatoryClientCapabilities = mandatoryClientCapabilities
    self.mandatoryInstanceCapabilities = mandatoryInstanceCapabilities
    self.optionalCapabilities = optionalCapabilities
    self.policyState = policyState
  }

  public init(requirement: EnterpriseCompatibilityRequirement, hubRelease: ServerRelease? = nil) {
    self.init(
      version: hubRelease?.releaseVersion,
      apiProtocolVersion: hubRelease?.apiProtocolVersion,
      minimumClientVersion: requirement.minimumClientVersion ?? hubRelease?.minimumClientVersion,
      maximumClientVersionExclusive:
        requirement.maximumClientVersionExclusive ?? hubRelease?.maximumClientVersionExclusive,
      recommendedClientVersion:
        requirement.recommendedClientVersion ?? hubRelease?.recommendedClientVersion,
      minimumInstanceVersion: requirement.minimumInstanceVersion,
      mandatoryClientCapabilities: requirement.mandatoryClientCapabilities,
      mandatoryInstanceCapabilities: requirement.mandatoryInstanceCapabilities ?? [],
      optionalCapabilities: requirement.optionalCapabilities,
      policyState: requirement.policyState
    )
  }
}

public struct EnterpriseCompatibilityResult: Equatable, Sendable {
  public let verdict: EnterpriseCompatibilityVerdict
  public let allowed: Bool
  public let missingClientCapabilities: [String]
  public let missingInstanceCapabilities: [String]
  public let effectiveCapabilities: [String]
  public let errorCode: EnterpriseErrorCode?
  public let recommendedClientVersion: String?

  public init(
    verdict: EnterpriseCompatibilityVerdict,
    allowed: Bool,
    missingClientCapabilities: [String] = [],
    missingInstanceCapabilities: [String] = [],
    effectiveCapabilities: [String] = [],
    errorCode: EnterpriseErrorCode? = nil,
    recommendedClientVersion: String? = nil
  ) {
    self.verdict = verdict
    self.allowed = allowed
    self.missingClientCapabilities = missingClientCapabilities
    self.missingInstanceCapabilities = missingInstanceCapabilities
    self.effectiveCapabilities = effectiveCapabilities
    self.errorCode = errorCode
    self.recommendedClientVersion = recommendedClientVersion
  }
}

private func uniqueOrdered(_ values: [String]) -> [String] {
  var seen = Set<String>()
  var result: [String] = []
  for value in values where seen.insert(value).inserted {
    result.append(value)
  }
  return result
}

/// Evaluates three-party enterprise compatibility across client, employee instance, and Hub.
/// Mirrors `evaluateEnterpriseCompatibility` in `packages/contracts/src/version-compatibility.ts`.
public func evaluateEnterpriseCompatibility(
  client: EnterpriseClientCompatibilitySubject,
  employeeInstance: EnterpriseInstanceCompatibilitySubject?,
  hub: EnterpriseHubCompatibilityPolicy
) -> EnterpriseCompatibilityResult {
  let clientCaps = Set(client.capabilities)
  var requiredClientRaw = EnterpriseCapability.mandatoryClientCapabilities.map(\.rawValue)
  if hub.policyState == .restrictedExpired || hub.policyState == .exiting {
    requiredClientRaw.append(EnterpriseCapability.enterpriseExitNoticeV1.rawValue)
  }
  requiredClientRaw.append(contentsOf: hub.mandatoryClientCapabilities)
  let requiredClientCaps = uniqueOrdered(requiredClientRaw)

  let missingClientCapabilities = requiredClientCaps.filter { !clientCaps.contains($0) }
  if !missingClientCapabilities.isEmpty {
    return EnterpriseCompatibilityResult(
      verdict: .enterpriseBlockedClientUpgradeRequired,
      allowed: false,
      missingClientCapabilities: missingClientCapabilities,
      errorCode: .enterpriseCapabilityMissing,
      recommendedClientVersion: hub.recommendedClientVersion
    )
  }

  let parsedClient = OutcomeGoVersion(client.version)
  let clientProtocol = client.apiProtocolVersion ?? OutcomeGoClientHeader.apiProtocolVersion
  if parsedClient == nil
    || (hub.apiProtocolVersion != nil && clientProtocol < hub.apiProtocolVersion!)
  {
    return EnterpriseCompatibilityResult(
      verdict: .enterpriseBlockedClientUpgradeRequired,
      allowed: false,
      errorCode: .enterpriseClientUpgradeRequired,
      recommendedClientVersion: hub.recommendedClientVersion
    )
  }
  let validClient = parsedClient!

  if let minClientRaw = hub.minimumClientVersion, !minClientRaw.isEmpty {
    guard let minClient = OutcomeGoVersion(minClientRaw), validClient >= minClient else {
      return EnterpriseCompatibilityResult(
        verdict: .enterpriseBlockedClientUpgradeRequired,
        allowed: false,
        errorCode: .enterpriseClientUpgradeRequired,
        recommendedClientVersion: hub.recommendedClientVersion
      )
    }
  }

  if let maxClientRaw = hub.maximumClientVersionExclusive, !maxClientRaw.isEmpty,
    let maxClient = OutcomeGoVersion(maxClientRaw), validClient >= maxClient
  {
    return EnterpriseCompatibilityResult(
      verdict: .enterpriseBlockedInstanceUpgradeRequired,
      allowed: false,
      errorCode: .enterpriseInstanceUpgradeRequired,
      recommendedClientVersion: hub.recommendedClientVersion
    )
  }

  let requiredInstanceCaps = uniqueOrdered(
    EnterpriseCapability.mandatoryInstanceCapabilities.map(\.rawValue)
      + hub.mandatoryInstanceCapabilities
  )

  var instanceCaps: Set<String>? = nil
  if let employeeInstance {
    let caps = Set(employeeInstance.capabilities)
    instanceCaps = caps
    let missingInstanceCapabilities = requiredInstanceCaps.filter { !caps.contains($0) }
    if !missingInstanceCapabilities.isEmpty {
      return EnterpriseCompatibilityResult(
        verdict: .enterpriseBlockedInstanceUpgradeRequired,
        allowed: false,
        missingInstanceCapabilities: missingInstanceCapabilities,
        errorCode: .enterpriseInstanceCapabilityMissing,
        recommendedClientVersion: hub.recommendedClientVersion
      )
    }

    if let minInstanceRaw = hub.minimumInstanceVersion, !minInstanceRaw.isEmpty {
      guard let parsedInstance = employeeInstance.version.flatMap(OutcomeGoVersion.init),
        let minInstance = OutcomeGoVersion(minInstanceRaw),
        parsedInstance >= minInstance
      else {
        return EnterpriseCompatibilityResult(
          verdict: .enterpriseBlockedInstanceUpgradeRequired,
          allowed: false,
          errorCode: .enterpriseInstanceUpgradeRequired,
          recommendedClientVersion: hub.recommendedClientVersion
        )
      }
    }
  }

  let hubAdvertised: Set<String>? = hub.optionalCapabilities.map { optional in
    Set(requiredClientCaps + requiredInstanceCaps + optional)
  }

  let effectiveCapabilities = uniqueOrdered(
    client.capabilities.filter { cap in
      if let instanceCaps, !instanceCaps.contains(cap), !requiredClientCaps.contains(cap) {
        return false
      }
      if let hubAdvertised, !hubAdvertised.contains(cap) {
        return false
      }
      return true
    }
  )

  let degraded: Bool = {
    let clientExtraUnsupported =
      hubAdvertised.map { advertised in client.capabilities.contains { !advertised.contains($0) } }
      ?? false
    let hubOptionalMissing =
      hub.optionalCapabilities?.contains { cap in
        !clientCaps.contains(cap) || (instanceCaps != nil && !instanceCaps!.contains(cap))
      } ?? false
    return clientExtraUnsupported || hubOptionalMissing
  }()

  let recommended = hub.recommendedClientVersion.flatMap(OutcomeGoVersion.init)
  if let recommended, validClient < recommended {
    return EnterpriseCompatibilityResult(
      verdict: .updateRecommended,
      allowed: true,
      effectiveCapabilities: effectiveCapabilities,
      recommendedClientVersion: recommended.normalized
    )
  }

  return EnterpriseCompatibilityResult(
    verdict: degraded ? .compatibleDegraded : .compatible,
    allowed: true,
    effectiveCapabilities: effectiveCapabilities,
    recommendedClientVersion: recommended?.normalized
  )
}

// MARK: - Enterprise Invite URL Parsing

public struct EnterpriseInviteTarget: Equatable, Sendable {
  public enum Source: String, Codable, Equatable, Sendable {
    case deepLink = "deep_link"
    case webLink = "web_link"
  }

  public let hubUrl: String
  public let inviteToken: String?
  public let expectedEnterpriseName: String?
  public let source: Source

  public init(
    hubUrl: String,
    inviteToken: String? = nil,
    expectedEnterpriseName: String? = nil,
    source: Source
  ) {
    self.hubUrl = hubUrl
    self.inviteToken = inviteToken
    self.expectedEnterpriseName = expectedEnterpriseName
    self.source = source
  }
}

private func normalizeEnterpriseInviteHubUrl(_ raw: String) -> String? {
  let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
  guard let components = URLComponents(string: trimmed),
    components.fragment == nil,
    components.user == nil,
    components.password == nil,
    let origin = try? SpacePartitionKey.normalizeServerOrigin(trimmed)
  else {
    return nil
  }
  return origin
}

/// Parses an enterprise invite link from either `outcomego://app/v1/enterprise/join?hub=...&invite=...`
/// (or debug scheme `outcomego-swift://...`) or `https://.../enterprise/join?invite=...`.
/// Rejects embedded credentials, fragments, duplicate or unknown query parameters, and invalid schemes.
public func parseEnterpriseInviteUrl(_ value: String) -> EnterpriseInviteTarget? {
  let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
  guard !trimmed.isEmpty,
    let components = URLComponents(string: trimmed),
    components.user == nil,
    components.password == nil,
    components.fragment == nil,
    let scheme = components.scheme?.lowercased()
  else {
    return nil
  }

  let queryItems = components.queryItems ?? []

  if scheme == "outcomego" || scheme == "outcomego-swift" {
    guard components.host?.lowercased() == "app",
      components.port == nil,
      components.path == "/v1/enterprise/join"
    else {
      return nil
    }
    let allowedParams: Set<String> = ["hub", "invite", "enterpriseName"]
    guard queryItems.allSatisfy({ allowedParams.contains($0.name) }) else { return nil }

    let hubs = queryItems.filter { $0.name == "hub" }
    guard hubs.count == 1, let rawHub = hubs.first?.value, !rawHub.isEmpty,
      let hubUrl = normalizeEnterpriseInviteHubUrl(rawHub)
    else {
      return nil
    }

    let invites = queryItems.filter { $0.name == "invite" }
    guard invites.count <= 1 else { return nil }
    let inviteToken: String?
    if let firstInvite = invites.first {
      let token = firstInvite.value?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      guard !token.isEmpty else { return nil }
      inviteToken = token
    } else {
      inviteToken = nil
    }

    let names = queryItems.filter { $0.name == "enterpriseName" }
    guard names.count <= 1 else { return nil }
    let expectedName = names.first?.value?.trimmingCharacters(in: .whitespacesAndNewlines)
      .nilIfEmpty

    return EnterpriseInviteTarget(
      hubUrl: hubUrl,
      inviteToken: inviteToken,
      expectedEnterpriseName: expectedName,
      source: .deepLink
    )
  }

  if scheme == "https" || scheme == "http" {
    guard components.path == "/enterprise/join" || components.path == "/v1/enterprise/join",
      let hubUrl = normalizeEnterpriseInviteHubUrl(trimmed)
    else {
      return nil
    }

    let invites = queryItems.filter { $0.name == "invite" }
    guard invites.count <= 1 else { return nil }
    let inviteToken: String?
    if let firstInvite = invites.first {
      let token = firstInvite.value?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      guard !token.isEmpty else { return nil }
      inviteToken = token
    } else {
      inviteToken = nil
    }

    let names = queryItems.filter { $0.name == "enterpriseName" }
    guard names.count <= 1 else { return nil }
    let expectedName = names.first?.value?.trimmingCharacters(in: .whitespacesAndNewlines)
      .nilIfEmpty

    return EnterpriseInviteTarget(
      hubUrl: hubUrl,
      inviteToken: inviteToken,
      expectedEnterpriseName: expectedName,
      source: .webLink
    )
  }

  return nil
}
