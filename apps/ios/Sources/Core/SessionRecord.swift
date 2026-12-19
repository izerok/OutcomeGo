import Foundation

public enum IdentityRefreshOutcome: Equatable, Sendable {
  case online(SessionRecord)
  case enterprisePausedOffline(SessionRecord, reason: String)

  public var record: SessionRecord {
    switch self {
    case .online(let record), .enterprisePausedOffline(let record, _):
      return record
    }
  }

  public var isPausedOffline: Bool {
    if case .enterprisePausedOffline = self { return true }
    return false
  }
}

public struct SessionRecord: Codable, Equatable, Sendable {
  public var server: String
  public var token: String?
  public var userID: String
  public var userName: String
  public var mode: String
  /// New connections get a fresh local epoch, including A -> B -> A with identical credentials.
  /// Optional so saved sessions from older app versions still decode.
  public var ownershipID: String? = nil
  /// Space classification. Defaults to `.personal` for backward compatibility with older records.
  public var spaceKind: SpaceKind = .personal
  public var enterpriseId: String? = nil
  public var enterpriseName: String? = nil
  public var policyState: EnterprisePolicyState = .active
  public var grantedCapabilities: [String] = []

  public init(
    server: String,
    token: String?,
    userID: String,
    userName: String,
    mode: String,
    ownershipID: String? = nil,
    spaceKind: SpaceKind = .personal,
    enterpriseId: String? = nil,
    enterpriseName: String? = nil,
    policyState: EnterprisePolicyState = .active,
    grantedCapabilities: [String] = []
  ) {
    self.server = server
    self.token = token
    self.userID = userID
    self.userName = userName
    self.mode = mode
    self.ownershipID = ownershipID
    self.spaceKind = spaceKind
    self.enterpriseId = enterpriseId
    self.enterpriseName = enterpriseName
    self.policyState = policyState
    self.grantedCapabilities = grantedCapabilities
  }

  private enum CodingKeys: String, CodingKey {
    case server, token, userID, userName, mode, ownershipID
    case spaceKind, enterpriseId, enterpriseName, policyState, grantedCapabilities
  }

  public init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    server = try container.decode(String.self, forKey: .server)
    token = try container.decodeIfPresent(String.self, forKey: .token)
    userID = try container.decode(String.self, forKey: .userID)
    userName = try container.decode(String.self, forKey: .userName)
    mode = try container.decode(String.self, forKey: .mode)
    ownershipID = try container.decodeIfPresent(String.self, forKey: .ownershipID)
    spaceKind = try container.decodeIfPresent(SpaceKind.self, forKey: .spaceKind) ?? .personal
    enterpriseId = try container.decodeIfPresent(String.self, forKey: .enterpriseId)
    enterpriseName = try container.decodeIfPresent(String.self, forKey: .enterpriseName)
    policyState =
      try container.decodeIfPresent(EnterprisePolicyState.self, forKey: .policyState) ?? .active
    grantedCapabilities =
      try container.decodeIfPresent([String].self, forKey: .grantedCapabilities) ?? []
  }

  public var isEnterprise: Bool { spaceKind == .enterprise }

  /// A retained entry whose saved sign-in expired: kept for prefilled re-login,
  /// without a token. Auth-disabled spaces legitimately have no token.
  public var needsSignIn: Bool {
    mode == "required" && (token?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
  }

  public var connectionState: EnterpriseConnectionState {
    guard isEnterprise else { return .enterpriseOnline }
    switch policyState {
    case .pausedUnverified: return .enterprisePausedOffline
    case .revoked: return .signedOut
    case .active, .restrictedExpired, .exiting: return .enterpriseOnline
    }
  }

  /// Deterministic canonical partition key shared across Desktop, Web, Android, and iOS.
  public var partitionKey: String {
    let effectiveUserID: String? = {
      let trimmed = userID.trimmingCharacters(in: .whitespacesAndNewlines)
      if spaceKind == .personal, mode == "disabled", trimmed.isEmpty || trimmed == "auth-disabled" {
        return nil
      }
      return trimmed.isEmpty ? nil : trimmed
    }()
    if let canonical = try? SpacePartitionKey.canonicalPartitionKey(
      spaceKind: spaceKind,
      serverUrl: server,
      enterpriseId: enterpriseId,
      userId: effectiveUserID
    ) {
      return canonical
    }
    let scope =
      spaceKind == .enterprise
      ? (enterpriseId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "__enterprise__")
      : SpacePartitionKey.personalPartitionID
    let user = effectiveUserID ?? SpacePartitionKey.localUserID
    return "\(spaceKind.rawValue)|\(server.lowercased())|\(scope)|\(user)"
  }

  /// 64-character lowercase SHA-256 hex digest of `partitionKey`.
  public var partitionHash: String {
    SpacePartitionKey.sha256Hex(partitionKey)
  }

  public func sameCredentials(as other: SessionRecord) -> Bool {
    server == other.server
      && userID == other.userID
      && token == other.token
      && ownershipID == other.ownershipID
      && spaceKind == other.spaceKind
      && enterpriseId == other.enterpriseId
  }

  public var displayName: String {
    let name = userName.trimmingCharacters(in: .whitespacesAndNewlines)
    return name.isEmpty ? "OutcomeGo owner" : name
  }

  public var spaceDisplayLabel: String {
    if isEnterprise {
      let name = enterpriseName?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      return name.isEmpty ? "企业空间" : "企业空间 · \(name)"
    }
    return "个人空间"
  }

  /// Persist identity changes while connected so a later offline launch has the same name.
  /// - Personal space: an outage retains the established account; a revoked session throws 401/403.
  /// - Enterprise space (Fail-Closed): 401/403 or revoked policy throws immediately to revoke the
  ///   current partition; network errors, timeouts, or 5xx responses transition `policyState` to
  ///   `.pausedUnverified` (`enterprisePausedOffline`) without falling back to personal mode.
  @MainActor public func refreshIdentityOutcome(
    fetch: () async throws -> JSON,
    save: (SessionRecord) throws -> Void
  ) async throws -> IdentityRefreshOutcome {
    guard mode == "required" || isEnterprise else { return .online(self) }
    var saved = self
    let session: JSON
    do {
      session = try await fetch()
    } catch {
      if error is CancellationError { throw error }
      if let failure = error as? APIError, [401, 403].contains(failure.status) {
        throw failure
      }
      if isEnterprise {
        saved.policyState = .pausedUnverified
        return .enterprisePausedOffline(saved, reason: UserFacingError.message(error))
      }
      // Personal space: network outages retain the established identity in memory.
      return .online(saved)
    }

    guard session["session"] != .null, session["user"]["id"].string == userID, !userID.isEmpty
    else {
      throw APIError(
        L10n.text("Your session expired. Sign in again."),
        status: 401,
        code: isEnterprise ? EnterpriseErrorCode.enterpriseSessionRevoked.rawValue : nil
      )
    }

    if isEnterprise {
      let rawPolicy = [
        session["policyState"].string,
        session["spaceContext"]["policyState"].string,
      ].first { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

      if let rawPolicy {
        if rawPolicy == EnterprisePolicyState.revoked.rawValue {
          throw APIError(
            "企业账号访问权限已被撤销，请重新登录或联系企业管理员。",
            status: 403,
            code: EnterpriseErrorCode.enterpriseSessionRevoked.rawValue
          )
        }
        if let parsedState = EnterprisePolicyState(rawValue: rawPolicy) {
          saved.policyState = parsedState
        } else {
          saved.policyState = .pausedUnverified
          return .enterprisePausedOffline(
            saved,
            reason: "无法确认企业策略状态，企业操作已安全暂停。"
          )
        }
      } else {
        saved.policyState = .active
      }

      let refreshedEnterpriseName = [
        session["spaceContext"]["enterpriseName"].string,
        session["space"]["enterpriseName"].string,
      ].map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.first { !$0.isEmpty }
      if let refreshedEnterpriseName {
        saved.enterpriseName = refreshedEnterpriseName
      }
    }

    saved.userName =
      ["name", "username", "email"]
      .map { session["user"][$0].string.trimmingCharacters(in: .whitespacesAndNewlines) }
      .first { !$0.isEmpty } ?? saved.userName

    do {
      try save(saved)
    } catch {
      if error is CancellationError { throw error }
      // Keychain write outages retain the verified identity in memory.
    }
    if isEnterprise && saved.policyState == .pausedUnverified {
      return .enterprisePausedOffline(saved, reason: "企业策略待确认，企业操作已安全暂停。")
    }
    return .online(saved)
  }

  /// Backward-compatible wrapper returning the updated `SessionRecord`.
  /// In enterprise mode, network/timeout/5xx outages return `saved` with
  /// `policyState == .pausedUnverified` (`connectionState == .enterprisePausedOffline`).
  @MainActor public func refreshIdentity(
    fetch: () async throws -> JSON, save: (SessionRecord) throws -> Void
  ) async throws -> SessionRecord {
    try await refreshIdentityOutcome(fetch: fetch, save: save).record
  }
}
