import Foundation

// MARK: - Enterprise Directory & Cross-Employee Collaboration Models (Spec 017.3)

public enum EnterpriseMemberRole: String, Codable, Equatable, Hashable, Sendable {
  case member
  case projectOwner = "project_owner"
  case guest
}

public enum EnterpriseDelegationDecisionKind: String, Codable, Equatable, Hashable, Sendable {
  case accept
  case acceptNarrowed = "accept_narrowed"
  case reject
}

public enum EnterpriseDelegationStatus: String, Codable, Equatable, Hashable, Sendable {
  case pendingAcceptance = "pending_acceptance"
  case accepted
  case inProgress = "in_progress"
  case pausedPolicy = "paused_policy"
  case delivered
  case reworkRequested = "rework_requested"
  case verifiedAccepted = "verified_accepted"
  case rejected
  case cancelled
  case revokedAborted = "revoked_aborted"
}

/// Enterprise colleague directory entry. Never exposes remote `botId` or direct Bot DM control.
public struct EnterpriseDirectoryEntry: Codable, Equatable, Identifiable, Sendable {
  public var id: String { userId }
  public let userId: String
  public let displayName: String
  public let department: String?
  public let title: String?
  public let role: EnterpriseMemberRole
  public let projectIds: [String]
  public let delegatable: Bool
  public let controllableBot: Bool

  public init(
    userId: String,
    displayName: String,
    department: String? = nil,
    title: String? = nil,
    role: EnterpriseMemberRole = .member,
    projectIds: [String] = [],
    delegatable: Bool = true,
    controllableBot: Bool = false
  ) {
    self.userId = userId
    self.displayName = displayName
    self.department = department
    self.title = title
    self.role = role
    self.projectIds = projectIds
    self.delegatable = delegatable
    self.controllableBot = controllableBot
  }

  public func sanitized() -> EnterpriseDirectoryEntry {
    EnterpriseDirectoryEntry(
      userId: userId.trimmingCharacters(in: .whitespacesAndNewlines),
      displayName: displayName.trimmingCharacters(in: .whitespacesAndNewlines),
      department: department,
      title: title,
      role: role,
      projectIds: projectIds,
      delegatable: role != .guest && delegatable,
      controllableBot: false
    )
  }
}

public struct EnterpriseDelegationScope: Codable, Equatable, Sendable {
  public let projectId: String?
  public let allowedResources: [String]
  public let prohibitedActions: [String]
  public let allowForwarding: Bool

  public init(
    projectId: String? = nil,
    allowedResources: [String],
    prohibitedActions: [String] = [],
    allowForwarding: Bool = true
  ) {
    self.projectId = projectId
    self.allowedResources = allowedResources
    self.prohibitedActions = prohibitedActions
    self.allowForwarding = allowForwarding
  }
}

public struct EnterpriseLateReceiptNotice: Codable, Equatable, Identifiable, Sendable {
  public var id: String { hubEventId }
  public let type: String
  public let hubEventId: String
  public let receivedAt: String
  public let deliveryVersion: Int?
  public let currentAcceptanceLockVersion: Int
  public let summary: String

  public init(
    type: String,
    hubEventId: String,
    receivedAt: String,
    deliveryVersion: Int? = nil,
    currentAcceptanceLockVersion: Int,
    summary: String
  ) {
    self.type = type
    self.hubEventId = hubEventId
    self.receivedAt = receivedAt
    self.deliveryVersion = deliveryVersion
    self.currentAcceptanceLockVersion = currentAcceptanceLockVersion
    self.summary = summary
  }
}

public struct EnterpriseDelegationSummary: Codable, Equatable, Identifiable, Sendable {
  public let id: String
  public let hubDelegationId: String
  public let direction: String
  public let originInitiatorUserId: String
  public let originOutcomeRef: String
  public let senderUserId: String
  public let assigneeUserId: String
  public let costCenterOrProject: String
  public let purpose: String
  public let scope: EnterpriseDelegationScope
  public let originScopeCeiling: EnterpriseDelegationScope
  public let expectedDeliverable: String
  public let status: EnterpriseDelegationStatus
  public let acceptanceLockVersion: Int
  public let reworkRound: Int
  public let latestDeliveryVersion: Int
  public let needsVerification: Bool
  public let revocationReason: String?
  public let deliverySummary: String?
  public let evidenceRestricted: Bool
  public let uncoveredGaps: [String]
  public let lateReceiptNotices: [EnterpriseLateReceiptNotice]

  public init(
    id: String,
    hubDelegationId: String,
    direction: String,
    originInitiatorUserId: String,
    originOutcomeRef: String,
    senderUserId: String,
    assigneeUserId: String,
    costCenterOrProject: String,
    purpose: String,
    scope: EnterpriseDelegationScope,
    originScopeCeiling: EnterpriseDelegationScope,
    expectedDeliverable: String,
    status: EnterpriseDelegationStatus,
    acceptanceLockVersion: Int = 0,
    reworkRound: Int = 0,
    latestDeliveryVersion: Int = 0,
    needsVerification: Bool = false,
    revocationReason: String? = nil,
    deliverySummary: String? = nil,
    evidenceRestricted: Bool = false,
    uncoveredGaps: [String] = [],
    lateReceiptNotices: [EnterpriseLateReceiptNotice] = []
  ) {
    self.id = id
    self.hubDelegationId = hubDelegationId
    self.direction = direction
    self.originInitiatorUserId = originInitiatorUserId
    self.originOutcomeRef = originOutcomeRef
    self.senderUserId = senderUserId
    self.assigneeUserId = assigneeUserId
    self.costCenterOrProject = costCenterOrProject
    self.purpose = purpose
    self.scope = scope
    self.originScopeCeiling = originScopeCeiling
    self.expectedDeliverable = expectedDeliverable
    self.status = status
    self.acceptanceLockVersion = acceptanceLockVersion
    self.reworkRound = reworkRound
    self.latestDeliveryVersion = latestDeliveryVersion
    self.needsVerification = needsVerification
    self.revocationReason = revocationReason
    self.deliverySummary = deliverySummary
    self.evidenceRestricted = evidenceRestricted
    self.uncoveredGaps = uncoveredGaps
    self.lateReceiptNotices = lateReceiptNotices
  }

  public var isAcceptanceLocked: Bool {
    status == .verifiedAccepted
  }

  public var hasRestrictedEvidence: Bool {
    evidenceRestricted || !uncoveredGaps.isEmpty
  }

  public var requiresManualVerification: Bool {
    needsVerification || status == .revokedAborted
  }
}

public struct EnterpriseMinimalHandoverManifest: Codable, Equatable, Sendable {
  public let outcomeRef: String
  public let enterpriseId: String
  public let ownerUserId: String
  public let title: String
  public let goalSummary: String
  public let manifestRevision: Int
  public let syncStatus: String
  public let openWorkItemCount: Int
  public let activeDelegationCount: Int
  public let pendingVerificationCount: Int

  public init(
    outcomeRef: String,
    enterpriseId: String,
    ownerUserId: String,
    title: String,
    goalSummary: String,
    manifestRevision: Int,
    syncStatus: String,
    openWorkItemCount: Int = 0,
    activeDelegationCount: Int = 0,
    pendingVerificationCount: Int = 0
  ) {
    self.outcomeRef = outcomeRef
    self.enterpriseId = enterpriseId
    self.ownerUserId = ownerUserId
    self.title = title
    self.goalSummary = goalSummary
    self.manifestRevision = manifestRevision
    self.syncStatus = syncStatus
    self.openWorkItemCount = openWorkItemCount
    self.activeDelegationCount = activeDelegationCount
    self.pendingVerificationCount = pendingVerificationCount
  }
}

// MARK: - Enterprise Template Catalog & Workflow Reauthorization Models (Spec 017.7)

public enum EnterpriseTemplateKind: String, Codable, Equatable, Hashable, Sendable {
  case enterpriseBot = "enterprise_bot"
  case outcomeWorkflow = "outcome_workflow"
}

public enum EnterpriseTemplateCatalogStatus: String, Codable, Equatable, Hashable, Sendable {
  case published
  case revoked
  case deprecated
}

public enum EnterpriseTemplatePolicyStatus: String, Codable, Equatable, Hashable, Sendable {
  case active
  case reviewRequired = "review_required"
  case pausedByPolicy = "paused_by_policy"
  case pausedByAuth = "paused_by_auth"
}

public struct EnterpriseTemplateRoleSlot: Codable, Equatable, Identifiable, Sendable {
  public var id: String { slotKey }
  public let slotKey: String
  public let roleName: String
  public let collaborationMode: String

  public init(slotKey: String, roleName: String, collaborationMode: String = "self") {
    self.slotKey = slotKey
    self.roleName = roleName
    self.collaborationMode = collaborationMode
  }
}

public struct EnterpriseTemplatePluginReq: Codable, Equatable, Identifiable, Sendable {
  public var id: String { pluginId }
  public let pluginId: String
  public let scopeHint: String?

  public init(pluginId: String, scopeHint: String? = nil) {
    self.pluginId = pluginId
    self.scopeHint = scopeHint
  }
}

/// Enterprise template catalog entry. Contains abstract capability hints only —
/// never model names, provider identifiers, prices, or budgets.
public struct EnterpriseTemplateCatalogItem: Codable, Equatable, Identifiable, Sendable {
  public var id: String { templateId }
  public let templateId: String
  public let templateKind: EnterpriseTemplateKind
  public let title: String
  public let summary: String
  public let latestVersion: String
  public let status: EnterpriseTemplateCatalogStatus
  public let audienceLabel: String?
  public let capabilityHints: [String]
  public let roleSlots: [EnterpriseTemplateRoleSlot]
  public let requiredPlugins: [EnterpriseTemplatePluginReq]
  public let hasNewerVersion: Bool
  public let revokedReason: String?
  public let policyStatus: EnterpriseTemplatePolicyStatus

  private static let allowedHints: Set<String> = ["reasoning", "image", "voice", "browser"]

  public init(
    templateId: String,
    templateKind: EnterpriseTemplateKind,
    title: String,
    summary: String,
    latestVersion: String,
    status: EnterpriseTemplateCatalogStatus = .published,
    audienceLabel: String? = nil,
    capabilityHints: [String] = [],
    roleSlots: [EnterpriseTemplateRoleSlot] = [],
    requiredPlugins: [EnterpriseTemplatePluginReq] = [],
    hasNewerVersion: Bool = false,
    revokedReason: String? = nil,
    policyStatus: EnterpriseTemplatePolicyStatus = .active
  ) {
    self.templateId = templateId
    self.templateKind = templateKind
    self.title = title
    self.summary = summary
    self.latestVersion = latestVersion
    self.status = status
    self.audienceLabel = audienceLabel
    self.capabilityHints = capabilityHints
    self.roleSlots = roleSlots
    self.requiredPlugins = requiredPlugins
    self.hasNewerVersion = hasNewerVersion
    self.revokedReason = revokedReason
    self.policyStatus = policyStatus
  }

  public var canImport: Bool {
    status != .revoked && policyStatus != .pausedByPolicy
  }

  public func sanitized() -> EnterpriseTemplateCatalogItem {
    EnterpriseTemplateCatalogItem(
      templateId: templateId,
      templateKind: templateKind,
      title: title,
      summary: summary,
      latestVersion: latestVersion,
      status: status,
      audienceLabel: audienceLabel,
      capabilityHints: capabilityHints
        .map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
        .filter { Self.allowedHints.contains($0) },
      roleSlots: roleSlots,
      requiredPlugins: requiredPlugins,
      hasNewerVersion: hasNewerVersion,
      revokedReason: revokedReason,
      policyStatus: policyStatus
    )
  }
}

public struct EnterpriseWorkflowRoleAssignment: Codable, Equatable, Sendable {
  public let slotKey: String
  public let assigneeType: String
  public let botId: String?
  public let userId: String?

  public init(slotKey: String, assigneeType: String, botId: String? = nil, userId: String? = nil) {
    self.slotKey = slotKey
    self.assigneeType = assigneeType
    self.botId = botId
    self.userId = userId
  }
}

public struct EnterpriseWorkflowPluginGrant: Codable, Equatable, Sendable {
  public let pluginId: String
  public let approved: Bool

  public init(pluginId: String, approved: Bool) {
    self.pluginId = pluginId
    self.approved = approved
  }
}

public struct EnterpriseWorkflowReauthDraft: Codable, Equatable, Sendable {
  public var ownerId: String
  public var chargebackProjectId: String
  public var environmentId: String
  public var roleAssignments: [EnterpriseWorkflowRoleAssignment]
  public var pluginGrants: [EnterpriseWorkflowPluginGrant]
  public var approvalConfirmed: Bool

  public init(
    ownerId: String = "",
    chargebackProjectId: String = "",
    environmentId: String = "",
    roleAssignments: [EnterpriseWorkflowRoleAssignment] = [],
    pluginGrants: [EnterpriseWorkflowPluginGrant] = [],
    approvalConfirmed: Bool = false
  ) {
    self.ownerId = ownerId
    self.chargebackProjectId = chargebackProjectId
    self.environmentId = environmentId
    self.roleAssignments = roleAssignments
    self.pluginGrants = pluginGrants
    self.approvalConfirmed = approvalConfirmed
  }
}

public struct EnterpriseValidationResult: Equatable, Sendable {
  public let valid: Bool
  public let errorCode: String?
  public let missingFields: [String]

  public init(valid: Bool, errorCode: String? = nil, missingFields: [String] = []) {
    self.valid = valid
    self.errorCode = errorCode
    self.missingFields = missingFields
  }
}

public struct EnterpriseTemplateExportPreviewSummary: Equatable, Sendable {
  public let canSubmit: Bool
  public let strippedFields: [String]
  public let blockers: [String]
  public let warnings: [String]

  public init(
    canSubmit: Bool,
    strippedFields: [String] = [],
    blockers: [String] = [],
    warnings: [String] = []
  ) {
    self.canSubmit = canSubmit
    self.strippedFields = strippedFields
    self.blockers = blockers
    self.warnings = warnings
  }
}

// MARK: - Pure Validation & Read-Only Guard Helpers

public enum EnterpriseCollaborationValidator {
  public static func visibleWorkspaceEntries(isEnterpriseSpace: Bool) -> [String] {
    isEnterpriseSpace ? ["enterprise_collaboration", "enterprise_templates"] : []
  }

  public static func validateDecision(
    delegation: EnterpriseDelegationSummary,
    decision: EnterpriseDelegationDecisionKind,
    narrowedResources: [String] = [],
    rejectionReason: String = ""
  ) -> EnterpriseValidationResult {
    guard delegation.status == .pendingAcceptance else {
      return EnterpriseValidationResult(valid: false, errorCode: "delegation_invalid_transition")
    }
    if decision == .acceptNarrowed {
      let cleaned = narrowedResources
        .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
        .filter { !$0.isEmpty }
      let allowed = Set(delegation.scope.allowedResources)
      if cleaned.isEmpty || cleaned.contains(where: { !allowed.contains($0) }) {
        return EnterpriseValidationResult(
          valid: false,
          errorCode: "delegation_scope_exceeded",
          missingFields: cleaned.isEmpty ? ["narrowedResources"] : []
        )
      }
    }
    if decision == .reject, rejectionReason.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      return EnterpriseValidationResult(
        valid: false,
        errorCode: "invalid_request",
        missingFields: ["reason"]
      )
    }
    return EnterpriseValidationResult(valid: true)
  }

  public static func validateOriginPreservingForward(
    parent: EnterpriseDelegationSummary,
    forwardOriginInitiatorUserId: String,
    forwardOriginOutcomeRef: String,
    forwardResources: [String]
  ) -> EnterpriseValidationResult {
    guard parent.scope.allowForwarding else {
      return EnterpriseValidationResult(valid: false, errorCode: "delegation_scope_exceeded")
    }
    guard
      forwardOriginInitiatorUserId == parent.originInitiatorUserId,
      forwardOriginOutcomeRef == parent.originOutcomeRef
    else {
      return EnterpriseValidationResult(valid: false, errorCode: "delegation_origin_mismatch")
    }
    let cleaned = forwardResources
      .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
      .filter { !$0.isEmpty }
    let ceiling = Set(parent.originScopeCeiling.allowedResources)
    if cleaned.isEmpty || cleaned.contains(where: { !ceiling.contains($0) }) {
      return EnterpriseValidationResult(valid: false, errorCode: "delegation_scope_exceeded")
    }
    return EnterpriseValidationResult(valid: true)
  }

  /// Appends a late receipt notice as strictly read-only without changing locked acceptance status.
  public static func appendReadOnlyLateReceipt(
    delegation: EnterpriseDelegationSummary,
    notice: EnterpriseLateReceiptNotice
  ) -> EnterpriseDelegationSummary {
    if delegation.lateReceiptNotices.contains(where: { $0.hubEventId == notice.hubEventId }) {
      return delegation
    }
    return EnterpriseDelegationSummary(
      id: delegation.id,
      hubDelegationId: delegation.hubDelegationId,
      direction: delegation.direction,
      originInitiatorUserId: delegation.originInitiatorUserId,
      originOutcomeRef: delegation.originOutcomeRef,
      senderUserId: delegation.senderUserId,
      assigneeUserId: delegation.assigneeUserId,
      costCenterOrProject: delegation.costCenterOrProject,
      purpose: delegation.purpose,
      scope: delegation.scope,
      originScopeCeiling: delegation.originScopeCeiling,
      expectedDeliverable: delegation.expectedDeliverable,
      status: delegation.status,
      acceptanceLockVersion: delegation.acceptanceLockVersion,
      reworkRound: delegation.reworkRound,
      latestDeliveryVersion: delegation.latestDeliveryVersion,
      needsVerification: delegation.needsVerification,
      revocationReason: delegation.revocationReason,
      deliverySummary: delegation.deliverySummary,
      evidenceRestricted: delegation.evidenceRestricted,
      uncoveredGaps: delegation.uncoveredGaps,
      lateReceiptNotices: delegation.lateReceiptNotices + [notice]
    )
  }

  public static func validateWorkflowReauth(
    draft: EnterpriseWorkflowReauthDraft,
    requiredSlots: [EnterpriseTemplateRoleSlot] = [],
    requiredPlugins: [EnterpriseTemplatePluginReq] = []
  ) -> EnterpriseValidationResult {
    var missing: [String] = []
    if draft.ownerId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      missing.append("ownerId")
    }
    if draft.chargebackProjectId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      missing.append("chargebackProjectId")
    }
    if draft.environmentId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      missing.append("environmentId")
    }
    if !draft.approvalConfirmed {
      missing.append("approvalConfirmed")
    }

    let slotsByKey = Dictionary(uniqueKeysWithValues: draft.roleAssignments.map { ($0.slotKey, $0) })
    for slot in requiredSlots {
      guard let assigned = slotsByKey[slot.slotKey] else {
        missing.append("roleSlot:\(slot.slotKey)")
        continue
      }
      if assigned.assigneeType == "self_bot",
        (assigned.botId ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
      {
        missing.append("roleSlot:\(slot.slotKey):botId")
      } else if assigned.assigneeType == "colleague_delegation",
        (assigned.userId ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
      {
        missing.append("roleSlot:\(slot.slotKey):userId")
      }
    }

    let grantsByPlugin = Dictionary(uniqueKeysWithValues: draft.pluginGrants.map { ($0.pluginId, $0) })
    for plugin in requiredPlugins where grantsByPlugin[plugin.pluginId]?.approved != true {
      missing.append("pluginGrant:\(plugin.pluginId)")
    }

    return EnterpriseValidationResult(
      valid: missing.isEmpty,
      errorCode: missing.isEmpty ? nil : "reauthorization_incomplete",
      missingFields: missing
    )
  }
}

// MARK: - Allow-List JSON Decoding & Enterprise Collaboration/Template API

private extension JSON {
  var objectValue: [String: JSON] {
    if case .object(let dict) = self { return dict }
    return [:]
  }

  var arrayValue: [JSON] {
    if case .array(let list) = self { return list }
    return []
  }

  var stringArray: [String] {
    arrayValue.compactMap { elem in
      if case .string(let s) = elem { return s }
      return nil
    }
  }

  var boolValue: Bool? {
    if case .bool(let b) = self { return b }
    return nil
  }

  var intValue: Int? {
    if case .number(let n) = self, n.isFinite { return Int(n.rounded(.towardZero)) }
    return nil
  }
}

private func parseEnterpriseDirectoryEntry(_ raw: JSON) -> EnterpriseDirectoryEntry? {
  let obj = raw.objectValue
  guard let userId = obj["userId"]?.string, !userId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
    return nil
  }
  let displayName = obj["displayName"]?.string ?? userId
  let role = EnterpriseMemberRole(rawValue: (obj["role"]?.string ?? "member").lowercased()) ?? .member
  return EnterpriseDirectoryEntry(
    userId: userId,
    displayName: displayName,
    department: obj["department"]?.string,
    title: obj["title"]?.string,
    role: role,
    projectIds: obj["projectIds"]?.stringArray ?? [],
    delegatable: obj["delegatable"]?.boolValue ?? true,
    controllableBot: false
  ).sanitized()
}

private func parseDelegationScope(_ raw: JSON?) -> EnterpriseDelegationScope {
  let obj = raw?.objectValue ?? [:]
  return EnterpriseDelegationScope(
    projectId: obj["projectId"]?.string,
    allowedResources: obj["allowedResources"]?.stringArray ?? [],
    prohibitedActions: obj["prohibitedActions"]?.stringArray ?? [],
    allowForwarding: obj["allowForwarding"]?.boolValue ?? true
  )
}

private func parseDelegationSummary(_ raw: JSON) -> EnterpriseDelegationSummary? {
  let obj = raw.objectValue
  guard let id = obj["id"]?.string, !id.isEmpty else { return nil }
  let scope = parseDelegationScope(obj["scope"])
  let ceiling = obj["originScopeCeiling"] != nil ? parseDelegationScope(obj["originScopeCeiling"]) : scope
  let notices = (obj["lateReceiptNotices"]?.arrayValue ?? []).compactMap { item -> EnterpriseLateReceiptNotice? in
    let d = item.objectValue
    guard let eventId = d["hubEventId"]?.string, !eventId.isEmpty else { return nil }
    return EnterpriseLateReceiptNotice(
      type: d["type"]?.string ?? "late_delivery",
      hubEventId: eventId,
      receivedAt: d["receivedAt"]?.string ?? "",
      deliveryVersion: d["deliveryVersion"]?.intValue,
      currentAcceptanceLockVersion: d["currentAcceptanceLockVersion"]?.intValue ?? 0,
      summary: d["summary"]?.string ?? ""
    )
  }
  return EnterpriseDelegationSummary(
    id: id,
    hubDelegationId: obj["hubDelegationId"]?.string ?? id,
    direction: obj["direction"]?.string ?? "inbound",
    originInitiatorUserId: obj["originInitiatorUserId"]?.string ?? "",
    originOutcomeRef: obj["originOutcomeRef"]?.string ?? "",
    senderUserId: obj["senderUserId"]?.string ?? "",
    assigneeUserId: obj["assigneeUserId"]?.string ?? "",
    costCenterOrProject: obj["costCenterOrProject"]?.string ?? "",
    purpose: obj["purpose"]?.string ?? "",
    scope: scope,
    originScopeCeiling: ceiling,
    expectedDeliverable: obj["expectedDeliverable"]?.string ?? "",
    status: EnterpriseDelegationStatus(rawValue: (obj["status"]?.string ?? "pending_acceptance").lowercased())
      ?? .pendingAcceptance,
    acceptanceLockVersion: obj["acceptanceLockVersion"]?.intValue ?? 0,
    reworkRound: obj["reworkRound"]?.intValue ?? 0,
    latestDeliveryVersion: obj["latestDeliveryVersion"]?.intValue ?? 0,
    needsVerification: obj["needsVerification"]?.boolValue ?? false,
    revocationReason: obj["revocationReason"]?.string,
    deliverySummary: obj["deliverySummary"]?.string,
    evidenceRestricted: obj["evidenceRestricted"]?.boolValue ?? false,
    uncoveredGaps: obj["uncoveredGaps"]?.stringArray ?? [],
    lateReceiptNotices: notices
  )
}

private func parseTemplateCatalogItem(_ raw: JSON) -> EnterpriseTemplateCatalogItem? {
  let obj = raw.objectValue
  guard let templateId = obj["templateId"]?.string, !templateId.isEmpty else { return nil }
  let kind: EnterpriseTemplateKind =
    obj["templateKind"]?.string == "outcome_workflow" ? .outcomeWorkflow : .enterpriseBot
  let status =
    EnterpriseTemplateCatalogStatus(rawValue: (obj["status"]?.string ?? "published").lowercased())
    ?? .published
  let policyStatus =
    EnterpriseTemplatePolicyStatus(rawValue: (obj["policyStatus"]?.string ?? "active").lowercased())
    ?? .active
  let roleSlots = (obj["roleSlots"]?.arrayValue ?? []).compactMap { elem -> EnterpriseTemplateRoleSlot? in
    let d = elem.objectValue
    guard let key = d["slotKey"]?.string, !key.isEmpty else { return nil }
    return EnterpriseTemplateRoleSlot(
      slotKey: key,
      roleName: d["roleName"]?.string ?? key,
      collaborationMode: d["collaborationMode"]?.string ?? "self"
    )
  }
  let requiredPlugins = (obj["requiredPlugins"]?.arrayValue ?? []).compactMap { elem -> EnterpriseTemplatePluginReq? in
    if case .string(let s) = elem, !s.isEmpty {
      return EnterpriseTemplatePluginReq(pluginId: s)
    }
    let d = elem.objectValue
    guard let pid = d["pluginId"]?.string, !pid.isEmpty else { return nil }
    return EnterpriseTemplatePluginReq(pluginId: pid, scopeHint: d["scopeHint"]?.string)
  }
  return EnterpriseTemplateCatalogItem(
    templateId: templateId,
    templateKind: kind,
    title: obj["title"]?.string ?? templateId,
    summary: obj["summary"]?.string ?? "",
    latestVersion: obj["latestVersion"]?.string ?? "1.0.0",
    status: status,
    audienceLabel: obj["audienceLabel"]?.string ?? obj["audienceScope"]?.string,
    capabilityHints: obj["capabilityHints"]?.stringArray ?? [],
    roleSlots: roleSlots,
    requiredPlugins: requiredPlugins,
    hasNewerVersion: obj["hasNewerVersion"]?.boolValue ?? false,
    revokedReason: obj["revokedReason"]?.string,
    policyStatus: policyStatus
  ).sanitized()
}

extension API {
  public func fetchEnterpriseDirectory(query: String? = nil, timeout: TimeInterval? = nil) async throws
    -> [EnterpriseDirectoryEntry]
  {
    var params: [String: String] = [:]
    if let q = query?.trimmingCharacters(in: .whitespacesAndNewlines), !q.isEmpty {
      params["q"] = q
    }
    let raw = try await request("/api/enterprise/collab/directory", query: params, timeout: timeout)
    return (raw.objectValue["entries"]?.arrayValue ?? []).compactMap(parseEnterpriseDirectoryEntry)
  }

  public func fetchEnterpriseDelegations(timeout: TimeInterval? = nil) async throws
    -> [EnterpriseDelegationSummary]
  {
    let raw = try await request("/api/enterprise/collab/delegations", timeout: timeout)
    return (raw.objectValue["delegations"]?.arrayValue ?? []).compactMap(parseDelegationSummary)
  }

  public func decideEnterpriseDelegation(
    delegationId: String,
    decision: EnterpriseDelegationDecisionKind,
    narrowedResources: [String] = [],
    reason: String = "",
    timeout: TimeInterval? = nil
  ) async throws -> EnterpriseDelegationSummary {
    var payload: [String: JSON] = ["decision": .string(decision.rawValue)]
    if decision == .acceptNarrowed {
      payload["narrowedScope"] = .object([
        "allowedResources": .array(narrowedResources.map { .string($0) })
      ])
    }
    if decision == .reject && !reason.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      payload["reason"] = .string(reason.trimmingCharacters(in: .whitespacesAndNewlines))
    }
    let encodedId = delegationId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? delegationId
    let raw = try await request(
      "/api/enterprise/collab/delegations/\(encodedId)/decision",
      method: "POST",
      body: .object(payload),
      timeout: timeout
    )
    guard let parsed = parseDelegationSummary(raw) else { throw APIError.invalidResponse }
    return parsed
  }

  public func forwardEnterpriseDelegation(
    parent: EnterpriseDelegationSummary,
    assigneeUserId: String,
    purpose: String,
    resources: [String],
    timeout: TimeInterval? = nil
  ) async throws -> EnterpriseDelegationSummary {
    let targetId = parent.hubDelegationId.isEmpty ? parent.id : parent.hubDelegationId
    let dueDate = ISO8601DateFormatter().string(from: Date().addingTimeInterval(86_400 * 3))
    let payload: [String: JSON] = [
      "idempotencyKey": .string(UUID().uuidString),
      "parentDelegationId": .string(targetId),
      "originChain": .object([
        "originInitiatorUserId": .string(parent.originInitiatorUserId),
        "originOutcomeRef": .string(parent.originOutcomeRef),
        "parentDelegationId": .string(targetId),
        "originScopeCeiling": .object([
          "allowedResources": .array(parent.originScopeCeiling.allowedResources.map { .string($0) })
        ]),
      ]),
      "assigneeUserId": .string(assigneeUserId.trimmingCharacters(in: .whitespacesAndNewlines)),
      "costCenterOrProject": .string(parent.costCenterOrProject),
      "purpose": .string(purpose.trimmingCharacters(in: .whitespacesAndNewlines)),
      "scope": .object([
        "allowedResources": .array(resources.map { .string($0) })
      ]),
      "expectedDeliverable": .string(parent.expectedDeliverable),
      "acceptanceCriteria": .array([
        .object(["statement": .string("Deliver within authorized origin scope"), "required": .bool(true)])
      ]),
      "dueAt": .string(dueDate),
    ]
    let encodedId = targetId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? targetId
    let raw = try await request(
      "/api/enterprise/collab/delegations/\(encodedId)/forward",
      method: "POST",
      body: .object(payload),
      timeout: timeout
    )
    guard let parsed = parseDelegationSummary(raw) else { throw APIError.invalidResponse }
    return parsed
  }

  public func decideEnterpriseDelegationAcceptance(
    delegationId: String,
    decision: String,
    expectedAcceptanceLockVersion: Int,
    reworkInstructions: String = "",
    timeout: TimeInterval? = nil
  ) async throws -> EnterpriseDelegationSummary {
    var payload: [String: JSON] = [
      "decision": .string(decision),
      "expectedAcceptanceLockVersion": .number(Double(expectedAcceptanceLockVersion)),
    ]
    let trimmed = reworkInstructions.trimmingCharacters(in: .whitespacesAndNewlines)
    if decision == "request_rework" && !trimmed.isEmpty {
      payload["reworkInstructions"] = .string(trimmed)
    }
    let encodedId = delegationId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? delegationId
    let raw = try await request(
      "/api/enterprise/collab/delegations/\(encodedId)/acceptance",
      method: "POST",
      body: .object(payload),
      timeout: timeout
    )
    guard let parsed = parseDelegationSummary(raw) else { throw APIError.invalidResponse }
    return parsed
  }

  public func fetchEnterpriseTemplateCatalog(timeout: TimeInterval? = nil) async throws
    -> [EnterpriseTemplateCatalogItem]
  {
    let raw = try await request("/api/enterprise/templates/catalog", timeout: timeout)
    let dict = raw.objectValue
    let list = dict["items"]?.arrayValue ?? dict["templates"]?.arrayValue ?? []
    return list.compactMap(parseTemplateCatalogItem)
  }

  public func importEnterpriseBotTemplate(
    templateId: String,
    templateVersion: String,
    timeout: TimeInterval? = nil
  ) async throws -> String {
    let encodedId = templateId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? templateId
    let raw = try await request(
      "/api/enterprise/templates/\(encodedId)/import-bot",
      method: "POST",
      body: .object([
        "clientRequestId": .string(UUID().uuidString),
        "templateVersion": .string(templateVersion),
      ]),
      timeout: timeout
    )
    return raw.objectValue["botId"]?.string ?? ""
  }

  public func instantiateEnterpriseOutcomeTemplate(
    templateId: String,
    templateVersion: String,
    draft: EnterpriseWorkflowReauthDraft,
    timeout: TimeInterval? = nil
  ) async throws -> String {
    let encodedId = templateId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? templateId
    let roleAssignments: [JSON] = draft.roleAssignments.map { slot in
      var entry: [String: JSON] = [
        "slotKey": .string(slot.slotKey),
        "assigneeType": .string(slot.assigneeType),
      ]
      if let botId = slot.botId { entry["botId"] = .string(botId) }
      if let userId = slot.userId { entry["userId"] = .string(userId) }
      return .object(entry)
    }
    let pluginGrants: [JSON] = draft.pluginGrants.map { grant in
      .object(["pluginId": .string(grant.pluginId), "approved": .bool(grant.approved)])
    }
    let raw = try await request(
      "/api/enterprise/templates/\(encodedId)/instantiate-outcome",
      method: "POST",
      body: .object([
        "clientRequestId": .string(UUID().uuidString),
        "templateVersion": .string(templateVersion),
        "reauthorization": .object([
          "ownerId": .string(draft.ownerId),
          "chargebackProjectId": .string(draft.chargebackProjectId),
          "environmentId": .string(draft.environmentId),
          "approvalConfirmed": .bool(draft.approvalConfirmed),
          "roleAssignments": .array(roleAssignments),
          "pluginGrants": .array(pluginGrants),
        ]),
      ]),
      timeout: timeout
    )
    return raw.objectValue["outcomeId"]?.string ?? ""
  }

  public func previewEnterpriseTemplateExport(
    sourceType: String,
    sourceId: String,
    timeout: TimeInterval? = nil
  ) async throws -> EnterpriseTemplateExportPreviewSummary {
    let raw = try await request(
      "/api/enterprise/templates/export-preview",
      method: "POST",
      body: .object([
        "sourceType": .string(sourceType),
        "sourceId": .string(sourceId.trimmingCharacters(in: .whitespacesAndNewlines)),
      ]),
      timeout: timeout
    )
    let dict = raw.objectValue
    let report = dict["sanitizationReport"]?.objectValue ?? [:]
    let blockers = (report["blockers"]?.arrayValue ?? []).compactMap { elem -> String? in
      let d = elem.objectValue
      let path = d["fieldPath"]?.string ?? ""
      let msg = d["message"]?.string ?? ""
      let combined = [path, msg].filter { !$0.isEmpty }.joined(separator: ": ")
      return combined.isEmpty ? nil : combined
    }
    let warnings = (report["warnings"]?.arrayValue ?? []).compactMap { elem -> String? in
      let d = elem.objectValue
      let path = d["fieldPath"]?.string ?? ""
      let msg = d["message"]?.string ?? ""
      let combined = [path, msg].filter { !$0.isEmpty }.joined(separator: ": ")
      return combined.isEmpty ? nil : combined
    }
    return EnterpriseTemplateExportPreviewSummary(
      canSubmit: dict["canSubmit"]?.boolValue ?? false,
      strippedFields: report["strippedFields"]?.stringArray ?? [],
      blockers: blockers,
      warnings: warnings
    )
  }
}
