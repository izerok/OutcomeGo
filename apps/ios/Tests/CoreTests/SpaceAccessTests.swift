import Foundation
import XCTest

@testable import OutcomeGoCore

final class SpaceAccessTests: XCTestCase {

  // MARK: - 1. Cross-Platform SHA-256 Partition Key Vectors

  private struct PartitionVectorFixture: Decodable {
    struct Entry: Decodable {
      struct Input: Decodable {
        let spaceKind: SpaceKind
        let serverUrl: String
        let enterpriseId: String?
        let userId: String?
      }
      let name: String
      let input: Input
      let canonical: String
      let sha256: String
    }
    let schemaVersion: Int
    let vectors: [Entry]
  }

  func testSpacePartitionKeyMatchesAllFourCrossPlatformVectorsByteForByte() throws {
    let expectedVectors: [(name: String, spaceKind: SpaceKind, serverUrl: String, enterpriseId: String?, userId: String?, canonical: String, sha256: String)] = [
      (
        "personal_default_port_stripped",
        .personal,
        "HTTPS://Home.Example.com:443/app",
        nil,
        "user-1",
        "personal|https://home.example.com|__personal__|user-1",
        "5cda870fe166e548ebc37cb86ddd78109d63fa5272138386f3b5b99b9fc45da1"
      ),
      (
        "personal_custom_port_local_no_auth",
        .personal,
        "http://127.0.0.1:8787/",
        nil,
        nil,
        "personal|http://127.0.0.1:8787|__personal__|__local__",
        "f9b24d4b505b57f5b17d5d3bb1ac4693d6523133b9c09819226363196ec21a83"
      ),
      (
        "enterprise_standard_https",
        .enterprise,
        "https://hub.corp-a.example",
        "ent_001",
        "emp_alice",
        "enterprise|https://hub.corp-a.example|ent_001|emp_alice",
        "329e12fa90e9018cd60fcaddf8f25cf21ed2e60f7620a48a25c149bee11aa5b4"
      ),
      (
        "enterprise_non_default_port_and_unicode_user",
        .enterprise,
        "https://HUB.Corp-B.Example:8443/v1/login",
        "ent-b",
        "员工-007",
        "enterprise|https://hub.corp-b.example:8443|ent-b|员工-007",
        "e0801533e74ab6d590fd63350ed3909603e5d7e157503294f5946de0fc5e9852"
      ),
    ]

    for vector in expectedVectors {
      let canonical = try SpacePartitionKey.canonicalPartitionKey(
        spaceKind: vector.spaceKind,
        serverUrl: vector.serverUrl,
        enterpriseId: vector.enterpriseId,
        userId: vector.userId
      )
      let digest = try SpacePartitionKey.partitionHash(
        spaceKind: vector.spaceKind,
        serverUrl: vector.serverUrl,
        enterpriseId: vector.enterpriseId,
        userId: vector.userId
      )
      XCTAssertEqual(canonical, vector.canonical, "canonical mismatch for \(vector.name)")
      XCTAssertEqual(digest, vector.sha256, "sha256 mismatch for \(vector.name)")
    }

    // Also verify directly against the monorepo fixture file when running inside the workspace.
    let fixtureURL = URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent()  // CoreTests
      .deletingLastPathComponent()  // Tests
      .deletingLastPathComponent()  // ios
      .deletingLastPathComponent()  // apps
      .deletingLastPathComponent()  // repo root
      .appendingPathComponent("packages/contracts/test/fixtures/space-partition-vectors.json")
    if FileManager.default.fileExists(atPath: fixtureURL.path) {
      let data = try Data(contentsOf: fixtureURL)
      let fixture = try JSONDecoder().decode(PartitionVectorFixture.self, from: data)
      XCTAssertEqual(fixture.vectors.count, 4)
      for entry in fixture.vectors {
        let canonical = try SpacePartitionKey.canonicalPartitionKey(
          spaceKind: entry.input.spaceKind,
          serverUrl: entry.input.serverUrl,
          enterpriseId: entry.input.enterpriseId,
          userId: entry.input.userId
        )
        let digest = try SpacePartitionKey.partitionHash(
          spaceKind: entry.input.spaceKind,
          serverUrl: entry.input.serverUrl,
          enterpriseId: entry.input.enterpriseId,
          userId: entry.input.userId
        )
        XCTAssertEqual(canonical, entry.canonical, "fixture canonical mismatch: \(entry.name)")
        XCTAssertEqual(digest, entry.sha256, "fixture sha256 mismatch: \(entry.name)")
      }
    }
  }

  func testSpacePartitionKeyRejectsInvalidInputs() {
    XCTAssertThrowsError(
      try SpacePartitionKey.canonicalPartitionKey(
        spaceKind: .personal, serverUrl: "https://user:pass@home.example.com", userId: "u1")
    )
    XCTAssertThrowsError(
      try SpacePartitionKey.canonicalPartitionKey(
        spaceKind: .personal, serverUrl: "ftp://home.example.com", userId: "u1")
    )
    XCTAssertThrowsError(
      try SpacePartitionKey.canonicalPartitionKey(
        spaceKind: .enterprise, serverUrl: "https://hub.corp.example", enterpriseId: nil, userId: "u1")
    )
    XCTAssertThrowsError(
      try SpacePartitionKey.canonicalPartitionKey(
        spaceKind: .enterprise, serverUrl: "https://hub.corp.example", enterpriseId: "ent_1", userId: "")
    )
    XCTAssertThrowsError(
      try SpacePartitionKey.canonicalPartitionKey(
        spaceKind: .enterprise, serverUrl: "https://hub.corp.example", enterpriseId: "ent|bad", userId: "u1")
    )
  }

  // MARK: - 2. Anti-Misselection Endpoint Validation

  func testAntiMisselectionBlocksAllThreeMismatchCategoriesAndAllowsValidIntents() throws {
    let personalConfig = AuthConfig(mode: "required", serverKind: .personal)
    let legacyPersonalConfig = AuthConfig(mode: "disabled", serverKind: nil)
    let hubConfig = AuthConfig(
      mode: "required",
      serverKind: .enterpriseHub,
      space: SpaceDescriptor(spaceKind: .enterprise, enterpriseId: "ent_001", enterpriseName: "Acme Corp")
    )
    let employeeInstanceConfig = AuthConfig(
      mode: "required",
      serverKind: .enterpriseEmployeeInstance,
      space: SpaceDescriptor(spaceKind: .enterprise, enterpriseId: "ent_001", enterpriseName: "Acme Corp")
    )

    // Valid personal & legacy personal (toggle OFF)
    XCTAssertNoThrow(try validateEnterpriseEndpointIntent(connectToEnterprise: false, authConfig: personalConfig))
    XCTAssertNoThrow(try validateEnterpriseEndpointIntent(connectToEnterprise: false, authConfig: legacyPersonalConfig))

    // Valid enterprise hub (toggle ON)
    XCTAssertNoThrow(try validateEnterpriseEndpointIntent(connectToEnterprise: true, authConfig: hubConfig))

    // Mismatch 1: toggle OFF + Enterprise Hub -> blocked
    XCTAssertThrowsError(
      try validateEnterpriseEndpointIntent(connectToEnterprise: false, authConfig: hubConfig)
    ) { error in
      let failure = error as? EndpointValidationFailure
      XCTAssertEqual(failure?.reason, .enterpriseHubRequiresToggle)
      XCTAssertEqual(failure?.code, .spaceKindMismatch)
    }

    // Mismatch 2: toggle ON + Personal / Legacy Server -> blocked
    for personal in [personalConfig, legacyPersonalConfig] {
      XCTAssertThrowsError(
        try validateEnterpriseEndpointIntent(connectToEnterprise: true, authConfig: personal)
      ) { error in
        let failure = error as? EndpointValidationFailure
        XCTAssertEqual(failure?.reason, .personalServerRejectsEnterpriseToggle)
        XCTAssertEqual(failure?.code, .spaceKindMismatch)
      }
    }

    // Mismatch 3: Enterprise Employee Instance -> blocked regardless of toggle state
    for toggle in [false, true] {
      XCTAssertThrowsError(
        try validateEnterpriseEndpointIntent(connectToEnterprise: toggle, authConfig: employeeInstanceConfig)
      ) { error in
        let failure = error as? EndpointValidationFailure
        XCTAssertEqual(failure?.reason, .directEmployeeInstanceForbidden)
        XCTAssertEqual(failure?.code, .spaceKindMismatch)
      }
    }

    // Enterprise Hub without enterpriseId -> blocked fail-closed
    let incompleteHub = AuthConfig(mode: "required", serverKind: .enterpriseHub, space: nil)
    XCTAssertThrowsError(
      try validateEnterpriseEndpointIntent(connectToEnterprise: true, authConfig: incompleteHub)
    ) { error in
      let failure = error as? EndpointValidationFailure
      XCTAssertEqual(failure?.reason, .enterpriseDescriptorIncomplete)
      XCTAssertEqual(failure?.code, .enterprisePolicyUnverified)
    }
  }

  // MARK: - 3. SessionRecord Backward Compatibility & Enterprise Fail-Closed Refresh

  @MainActor
  func testSessionRecordLegacyDecodeDefaultsToPersonalAndPartitionSeparatesSpaces() throws {
    let legacyJSON = Data(
      #"{"server":"https://home.example.com:443/app","token":"tok","userID":"user-1","userName":"Owner","mode":"required"}"#
        .utf8)
    let decoded = try JSONDecoder().decode(SessionRecord.self, from: legacyJSON)
    XCTAssertEqual(decoded.spaceKind, .personal)
    XCTAssertFalse(decoded.isEnterprise)
    XCTAssertNil(decoded.enterpriseId)
    XCTAssertEqual(decoded.policyState, .active)
    XCTAssertEqual(
      decoded.partitionHash,
      "5cda870fe166e548ebc37cb86ddd78109d63fa5272138386f3b5b99b9fc45da1")

    let enterprise = SessionRecord(
      server: "https://hub.corp-a.example",
      token: "ent-tok",
      userID: "emp_alice",
      userName: "Alice",
      mode: "required",
      ownershipID: "epoch-1",
      spaceKind: .enterprise,
      enterpriseId: "ent_001",
      enterpriseName: "Corp A"
    )
    XCTAssertEqual(
      enterprise.partitionHash,
      "329e12fa90e9018cd60fcaddf8f25cf21ed2e60f7620a48a25c149bee11aa5b4")
    XCTAssertFalse(decoded.sameCredentials(as: enterprise))
  }

  @MainActor
  func testEnterpriseRefreshIdentityFailClosedOnOutageAndRevokesImmediatelyOn401Or403() async throws {
    let enterprise = SessionRecord(
      server: "https://hub.corp-a.example",
      token: "ent-tok",
      userID: "emp_alice",
      userName: "Alice",
      mode: "required",
      ownershipID: "epoch-1",
      spaceKind: .enterprise,
      enterpriseId: "ent_001",
      enterpriseName: "Corp A"
    )

    // Network error / timeout / 5xx -> transitions to enterprisePausedOffline (Fail-Closed), never personal
    for outage: Error in [
      URLError(.notConnectedToInternet),
      URLError(.timedOut),
      APIError("Upstream unavailable", status: 503),
    ] {
      let outcome = try await enterprise.refreshIdentityOutcome(
        fetch: { throw outage },
        save: { _ in XCTFail("Outage must not overwrite persisted credentials") }
      )
      XCTAssertTrue(outcome.isPausedOffline)
      XCTAssertEqual(outcome.record.spaceKind, .enterprise)
      XCTAssertEqual(outcome.record.policyState, .pausedUnverified)
      XCTAssertEqual(outcome.record.connectionState, .enterprisePausedOffline)
      XCTAssertEqual(outcome.record.server, enterprise.server)
    }

    // 401 or 403 -> throws immediately so caller revokes only the active enterprise partition
    for status in [401, 403] {
      do {
        _ = try await enterprise.refreshIdentity(
          fetch: { throw APIError("Revoked", status: status) },
          save: { _ in XCTFail("Revoked session must not be saved") }
        )
        XCTFail("Expected status \(status) to throw")
      } catch {
        XCTAssertEqual((error as? APIError)?.status, status)
      }
    }

    // Explicit `policyState: "revoked"` in payload also throws 403 immediately
    do {
      _ = try await enterprise.refreshIdentity(
        fetch: {
          .object([
            "session": .object(["id": .string("s1")]),
            "user": .object(["id": .string("emp_alice"), "name": .string("Alice")]),
            "policyState": .string("revoked"),
          ])
        },
        save: { _ in XCTFail("Revoked enterprise policy must not be saved") }
      )
      XCTFail("Expected revoked policyState to throw 403")
    } catch {
      let apiError = error as? APIError
      XCTAssertEqual(apiError?.status, 403)
      XCTAssertEqual(apiError?.enterpriseCode, .enterpriseSessionRevoked)
    }

    // Recovery after offline pause -> back to online/active and updates persisted name
    var persisted: SessionRecord?
    let recovered = try await enterprise.refreshIdentityOutcome(
      fetch: {
        .object([
          "session": .object(["id": .string("s1")]),
          "user": .object(["id": .string("emp_alice"), "name": .string("Alice Wang")]),
          "policyState": .string("active"),
        ])
      },
      save: { persisted = $0 }
    )
    XCTAssertFalse(recovered.isPausedOffline)
    XCTAssertEqual(recovered.record.policyState, .active)
    XCTAssertEqual(recovered.record.connectionState, .enterpriseOnline)
    XCTAssertEqual(persisted?.displayName, "Alice Wang")
  }

  @MainActor
  func testPersonalSpaceRefreshIdentityRetainsZeroRegressionBehavior() async throws {
    let personal = SessionRecord(
      server: "https://home.example.com",
      token: "personal-tok",
      userID: "user-1",
      userName: "Home Owner",
      mode: "required"
    )
    let outcome = try await personal.refreshIdentityOutcome(
      fetch: { throw URLError(.notConnectedToInternet) },
      save: { _ in XCTFail("Must not overwrite saved personal session on network error") }
    )
    XCTAssertFalse(outcome.isPausedOffline)
    XCTAssertEqual(outcome.record.spaceKind, .personal)
    XCTAssertEqual(outcome.record.policyState, .active)
    XCTAssertEqual(outcome.record.displayName, "Home Owner")
  }

  // MARK: - 4. Three-Party Enterprise Compatibility Gate & Client Capabilities

  func testIOSClientCapabilitiesDeclareAllFourMandatoryCapabilitiesIncludingHideModelSettings() {
    let advertised = Set(EnterpriseCapability.iosClientCapabilities)
    for mandatory in EnterpriseCapability.mandatoryClientCapabilities {
      XCTAssertTrue(advertised.contains(mandatory), "Missing mandatory capability: \(mandatory.rawValue)")
    }
    XCTAssertTrue(advertised.contains(.hideModelSettingsV1))
    XCTAssertTrue(advertised.contains(.spaceIsolationV1))
    XCTAssertTrue(advertised.contains(.enterpriseDisconnectFailClosedV1))
    XCTAssertTrue(advertised.contains(.botOwnershipGuardV1))
  }

  func testThreePartyEnterpriseCompatibilityBlocksMissingMandatoryCapabilities() {
    let hubPolicy = EnterpriseHubCompatibilityPolicy(
      version: "1.2.0",
      apiProtocolVersion: 2,
      minimumClientVersion: "1.0.0",
      recommendedClientVersion: "1.2.0",
      mandatoryClientCapabilities: EnterpriseCapability.mandatoryClientCapabilities.map(\.rawValue),
      mandatoryInstanceCapabilities: EnterpriseCapability.mandatoryInstanceCapabilities.map(\.rawValue)
    )
    let validInstance = EnterpriseInstanceCompatibilitySubject(
      version: "1.2.0",
      apiProtocolVersion: 2,
      capabilities: EnterpriseCapability.mandatoryInstanceCapabilities.map(\.rawValue)
    )

    // 1. Old client missing `hide_model_settings_v1` -> hard blocked
    let oldClient = EnterpriseClientCompatibilitySubject(
      version: "1.2.0",
      capabilities: [
        EnterpriseCapability.spaceIsolationV1.rawValue,
        EnterpriseCapability.enterpriseDisconnectFailClosedV1.rawValue,
        EnterpriseCapability.botOwnershipGuardV1.rawValue,
      ]
    )
    let blockedClient = evaluateEnterpriseCompatibility(
      client: oldClient, employeeInstance: validInstance, hub: hubPolicy)
    XCTAssertFalse(blockedClient.allowed)
    XCTAssertEqual(blockedClient.verdict, .enterpriseBlockedClientUpgradeRequired)
    XCTAssertEqual(blockedClient.errorCode, .enterpriseCapabilityMissing)
    XCTAssertEqual(blockedClient.missingClientCapabilities, ["hide_model_settings_v1"])

    // 2. Old employee instance missing `enterprise_model_lock_v1` -> hard blocked
    let compliantClient = EnterpriseClientCompatibilitySubject(
      version: "1.2.0",
      capabilities: EnterpriseCapability.iosClientCapabilities.map(\.rawValue)
    )
    let oldInstance = EnterpriseInstanceCompatibilitySubject(
      version: "1.2.0",
      capabilities: [
        EnterpriseCapability.enterpriseDisconnectFailClosedV1.rawValue,
        EnterpriseCapability.botOwnershipGuardV1.rawValue,
      ]
    )
    let blockedInstance = evaluateEnterpriseCompatibility(
      client: compliantClient, employeeInstance: oldInstance, hub: hubPolicy)
    XCTAssertFalse(blockedInstance.allowed)
    XCTAssertEqual(blockedInstance.verdict, .enterpriseBlockedInstanceUpgradeRequired)
    XCTAssertEqual(blockedInstance.errorCode, .enterpriseInstanceCapabilityMissing)
    XCTAssertEqual(blockedInstance.missingInstanceCapabilities, ["enterprise_model_lock_v1"])

    // 3. Exiting policy requires `enterprise_exit_notice_v1`
    let exitingHub = EnterpriseHubCompatibilityPolicy(
      version: "1.2.0",
      apiProtocolVersion: 2,
      minimumClientVersion: "1.0.0",
      policyState: .exiting
    )
    let clientWithoutExitNotice = EnterpriseClientCompatibilitySubject(
      version: "1.2.0",
      capabilities: EnterpriseCapability.mandatoryClientCapabilities.map(\.rawValue)
    )
    let blockedExit = evaluateEnterpriseCompatibility(
      client: clientWithoutExitNotice, employeeInstance: validInstance, hub: exitingHub)
    XCTAssertFalse(blockedExit.allowed)
    XCTAssertEqual(blockedExit.missingClientCapabilities, ["enterprise_exit_notice_v1"])

    // 4. Current iOS client with full capabilities passes both active and exiting hubs
    let passedActive = evaluateEnterpriseCompatibility(
      client: compliantClient, employeeInstance: validInstance, hub: hubPolicy)
    XCTAssertTrue(passedActive.allowed)
    XCTAssertEqual(passedActive.verdict, .compatible)

    let passedExiting = evaluateEnterpriseCompatibility(
      client: compliantClient, employeeInstance: validInstance, hub: exitingHub)
    XCTAssertTrue(passedExiting.allowed)

    // 5. Lower version than recommended -> allowed with `update-recommended`
    let olderCompliantClient = EnterpriseClientCompatibilitySubject(
      version: "1.1.0",
      capabilities: EnterpriseCapability.iosClientCapabilities.map(\.rawValue)
    )
    let recommended = evaluateEnterpriseCompatibility(
      client: olderCompliantClient, employeeInstance: validInstance, hub: hubPolicy)
    XCTAssertTrue(recommended.allowed)
    XCTAssertEqual(recommended.verdict, .updateRecommended)
    XCTAssertEqual(recommended.recommendedClientVersion, "1.2.0")
  }

  // MARK: - 5. Enterprise Invite Deep Link Parsing

  func testParseEnterpriseInviteUrlAcceptsValidLinksAndRejectsUnsafeLinks() {
    let deepLink = parseEnterpriseInviteUrl(
      "outcomego://app/v1/enterprise/join?hub=https%3A%2F%2FHUB.Corp-A.Example%3A443%2Flogin&invite=inv_123&enterpriseName=Corp%20A"
    )
    XCTAssertEqual(
      deepLink,
      EnterpriseInviteTarget(
        hubUrl: "https://hub.corp-a.example",
        inviteToken: "inv_123",
        expectedEnterpriseName: "Corp A",
        source: .deepLink
      )
    )

    let webLink = parseEnterpriseInviteUrl(
      "https://hub.corp-b.example:8443/enterprise/join?invite=tok_xyz"
    )
    XCTAssertEqual(
      webLink,
      EnterpriseInviteTarget(
        hubUrl: "https://hub.corp-b.example:8443",
        inviteToken: "tok_xyz",
        expectedEnterpriseName: nil,
        source: .webLink
      )
    )

    // Unsafe / malformed links must all return nil
    XCTAssertNil(parseEnterpriseInviteUrl("outcomego://app/v1/enterprise/join?hub=https://user:pass@hub.example"))
    XCTAssertNil(parseEnterpriseInviteUrl("outcomego://app/v1/enterprise/join?hub=https://hub.example&extra=1"))
    XCTAssertNil(parseEnterpriseInviteUrl("outcomego://app/v1/enterprise/join?invite=only"))
    XCTAssertNil(parseEnterpriseInviteUrl("outcomego://app/v1/enterprise/join?hub=https://hub.example&invite="))
    XCTAssertNil(parseEnterpriseInviteUrl("outcomego://app/v1/enterprise/join?hub=javascript:alert(1)"))
    XCTAssertNil(parseEnterpriseInviteUrl("https://user:pass@hub.example/enterprise/join?invite=abc"))
    XCTAssertNil(parseEnterpriseInviteUrl("https://hub.example/other/path?invite=abc"))
  }

  // MARK: - 6. 017.2 Read-Only Personal Enterprise Token Usage Allow-List & No Zero Coercion

  func testPersonalEnterpriseTokenUsageSanitizesForbiddenFieldsAndNeverCoercesNullToZero() throws {
    // 1. Payload with leaked provider/model/account/cost/budget/other-user fields
    let leakyReadyPayload: JSON = .object([
      "spaceMode": .string("enterprise"),
      "spaceId": .string("ent_001"),
      "status": .string("ready"),
      "totalTokens": .number(12450),
      "inputTokens": .number(9000),
      "outputTokens": .number(3450),
      "windowLabel": .string("current_month"),
      "updatedAt": .string("2026-12-15T10:00:00Z"),
      // Forbidden fields that MUST be stripped:
      "providerId": .string("openai"),
      "modelId": .string("gpt-5.4"),
      "accountId": .string("acct-secret-1"),
      "cost": .number(42.5),
      "budget": .number(500),
      "quotaLimit": .number(100000),
      "otherUsers": .array([.object(["userId": .string("emp_bob"), "totalTokens": .number(999)])]),
    ])

    let sanitized = try PersonalEnterpriseTokenUsageView.sanitize(from: leakyReadyPayload)
    XCTAssertEqual(sanitized.spaceMode, .enterprise)
    XCTAssertEqual(sanitized.spaceId, "ent_001")
    XCTAssertEqual(sanitized.status, .ready)
    XCTAssertEqual(sanitized.totalTokens, 12450)
    XCTAssertEqual(sanitized.inputTokens, 9000)
    XCTAssertEqual(sanitized.outputTokens, 3450)

    let encoded = try JSONEncoder().encode(sanitized)
    let encodedJSON = try JSONDecoder().decode(JSON.self, from: encoded)
    guard case .object(let keysDict) = encodedJSON else {
      return XCTFail("Expected encoded object")
    }
    for key in keysDict.keys {
      XCTAssertTrue(
        PersonalEnterpriseTokenUsageView.allowedKeys.contains(key),
        "Unexpected leaked key: \(key)"
      )
    }
    XCTAssertNil(keysDict["providerId"])
    XCTAssertNil(keysDict["modelId"])
    XCTAssertNil(keysDict["accountId"])
    XCTAssertNil(keysDict["cost"])
    XCTAssertNil(keysDict["budget"])
    XCTAssertNil(keysDict["quotaLimit"])
    XCTAssertNil(keysDict["otherUsers"])

    // 2. `status: "ready"` with `totalTokens: null` -> downgrades to `.unknown`, NEVER `0`
    let missingTotalPayload: JSON = .object([
      "spaceMode": .string("enterprise"),
      "spaceId": .string("ent_001"),
      "status": .string("ready"),
      "totalTokens": .null,
      "windowLabel": .string("current_month"),
    ])
    let missingView = try PersonalEnterpriseTokenUsageView.sanitize(from: missingTotalPayload)
    XCTAssertEqual(missingView.status, .unknown)
    XCTAssertNil(missingView.totalTokens)
    XCTAssertEqual(missingView.formattedTotalTokens, "未知")
    XCTAssertNotEqual(missingView.formattedTotalTokens, "0")

    // 3. `status: "unknown"` / `"updating"` / `"not_applicable"` -> `nil`, never `"0"`
    let updatingPayload: JSON = .object([
      "spaceId": .string("ent_001"),
      "status": .string("updating"),
      "totalTokens": .number(0),
      "windowLabel": .string("current_month"),
    ])
    let updatingView = try PersonalEnterpriseTokenUsageView.sanitize(from: updatingPayload)
    XCTAssertEqual(updatingView.status, .updating)
    XCTAssertNil(updatingView.totalTokens)
    XCTAssertEqual(updatingView.formattedTotalTokens, "统计更新中")
    XCTAssertNotEqual(updatingView.formattedTotalTokens, "0")

    let unknownPayload: JSON = .object([
      "spaceId": .string("ent_001"),
      "status": .string("unknown"),
      "totalTokens": .number(-10),
    ])
    let unknownView = try PersonalEnterpriseTokenUsageView.sanitize(from: unknownPayload)
    XCTAssertEqual(unknownView.status, .unknown)
    XCTAssertNil(unknownView.totalTokens)
    XCTAssertEqual(unknownView.formattedTotalTokens, "未知")
  }

  // MARK: - 7. Partition-Scoped Caches & OnboardingDecision

  func testServerUpdateCacheAndOnboardingDecisionIsolateByPartitionHash() throws {
    let suite = "space-access-partition-tests-" + UUID().uuidString
    let defaults = UserDefaults(suiteName: suite)!
    defer { defaults.removePersistentDomain(forName: suite) }

    let personalHash = try SpacePartitionKey.partitionHash(
      spaceKind: .personal, serverUrl: "https://same.example.com", userId: "user-1")
    let enterpriseHash = try SpacePartitionKey.partitionHash(
      spaceKind: .enterprise, serverUrl: "https://same.example.com", enterpriseId: "ent_001", userId: "user-1")
    XCTAssertNotEqual(personalHash, enterpriseHash)

    let now = Date(timeIntervalSince1970: 20_000)
    let update = try JSON.object([
      "status": .string("updating"),
      "phase": .string("downloading"),
      "jobId": .string("job-1"),
      "targetVersion": .string("1.0.2"),
      "updaterAvailable": .bool(true),
      "safeToCloseDesktop": .bool(true),
    ]).decode(ServerUpdateStatus.self)
    let snapshot = ServerUpdateSnapshot(release: nil, update: update, observedAt: now, startedAt: now)

    ServerUpdateCache.save(snapshot, partitionHash: personalHash, defaults: defaults)
    XCTAssertNotNil(ServerUpdateCache.load(partitionHash: personalHash, defaults: defaults, now: now))
    XCTAssertNil(ServerUpdateCache.load(partitionHash: enterpriseHash, defaults: defaults, now: now))

    // Enterprise onboarding skips model-missing trigger when bots already exist.
    let missingModelRuntime = RuntimeStatus(.object(["inference": .string("missing")]))
    XCTAssertTrue(OnboardingDecision.needed(bots: 1, runtime: missingModelRuntime, spaceKind: .personal))
    XCTAssertFalse(OnboardingDecision.needed(bots: 1, runtime: missingModelRuntime, spaceKind: .enterprise))
    XCTAssertTrue(OnboardingDecision.needed(bots: 0, runtime: missingModelRuntime, spaceKind: .enterprise))
  }

  // MARK: - 8. API Client Headers & Endpoint Parsing

  private final class MockURLProtocol: URLProtocol, @unchecked Sendable {
    nonisolated(unsafe) static var handler: ((URLRequest) throws -> (HTTPURLResponse, Data))?

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
      guard let handler = Self.handler else {
        client?.urlProtocol(self, didFailWithError: URLError(.unknown))
        return
      }
      do {
        let (response, data) = try handler(request)
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: data)
        client?.urlProtocolDidFinishLoading(self)
      } catch {
        client?.urlProtocol(self, didFailWithError: error)
      }
    }

    override func stopLoading() {}
  }

  func testAPISendsSpaceIntentAndCapabilityHeadersAndParsesEnterpriseEndpoints() async throws {
    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [MockURLProtocol.self]
    let session = URLSession(configuration: config)
    defer {
      MockURLProtocol.handler = nil
      session.invalidateAndCancel()
    }

    let api = try API(
      server: "https://hub.corp-a.example",
      token: "ent-tok",
      session: session,
      spaceIntent: .enterprise,
      clientVersion: "1.2.3",
      clientCapabilities: EnterpriseCapability.iosClientCapabilities
    )

    nonisolated(unsafe) var capturedRequests: [URLRequest] = []
    MockURLProtocol.handler = { request in
      capturedRequests.append(request)
      let url = request.url!
      let body: String
      switch url.path {
      case "/api/auth/config":
        body = """
        {
          "mode": "required",
          "serverKind": "enterprise_hub",
          "space": { "spaceKind": "enterprise", "enterpriseId": "ent_001", "enterpriseName": "Corp A" },
          "compatibility": {
            "minimumClientVersion": "1.0.0",
            "mandatoryClientCapabilities": ["space_isolation_v1", "hide_model_settings_v1"]
          }
        }
        """
      case "/api/workspace/model-policy":
        body = """
        {
          "spaceMode": "enterprise",
          "spaceId": "ent_001",
          "allowModelConfiguration": false,
          "hideModelSettings": true,
          "modelSourceMode": "hub_managed",
          "enabledCapabilities": ["chat", "image_generate"],
          "acpEnabled": false,
          "policyConfirmed": true,
          "updatedAt": "2026-12-15T10:00:00Z"
        }
        """
      case "/api/workspace/token-usage":
        body = """
        {
          "spaceMode": "enterprise",
          "spaceId": "ent_001",
          "status": "unknown",
          "totalTokens": null,
          "windowLabel": "current_month",
          "updatedAt": null,
          "providerId": "leaked-provider",
          "cost": 999
        }
        """
      default:
        let errorResp = HTTPURLResponse(url: url, statusCode: 403, httpVersion: nil, headerFields: nil)!
        let errorBody = #"{"error":{"code":"CLIENT_INCOMPATIBLE_MANDATORY","message":"Upgrade required","details":{"missingCapabilities":["hide_model_settings_v1"]}}}"#
        return (errorResp, Data(errorBody.utf8))
      }
      let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!
      return (response, Data(body.utf8))
    }

    let authConfig = try await api.probeAuthConfig()
    XCTAssertEqual(authConfig.resolvedServerKind, .enterpriseHub)
    XCTAssertEqual(authConfig.space?.enterpriseId, "ent_001")
    XCTAssertEqual(authConfig.compatibility?.mandatoryClientCapabilities, ["space_isolation_v1", "hide_model_settings_v1"])

    let policy = try await api.fetchWorkspaceModelPolicy()
    XCTAssertEqual(policy.spaceMode, .enterprise)
    XCTAssertFalse(policy.allowModelConfiguration)
    XCTAssertTrue(policy.hideModelSettings)

    let usage = try await api.fetchPersonalEnterpriseTokenUsage()
    XCTAssertEqual(usage.status, .unknown)
    XCTAssertNil(usage.totalTokens)
    XCTAssertEqual(usage.formattedTotalTokens, "未知")

    // Verify Hub uppercase error code normalization
    do {
      _ = try await api.request("/api/v0/blocked")
      XCTFail("Expected 403 error")
    } catch {
      let apiError = error as? APIError
      XCTAssertEqual(apiError?.status, 403)
      XCTAssertEqual(apiError?.enterpriseCode, .enterpriseCapabilityMissing)
    }

    // Verify all required headers were sent on requests
    let firstHeaders = capturedRequests.first?.allHTTPHeaderFields ?? [:]
    XCTAssertEqual(firstHeaders[OutcomeGoClientHeader.clientType], "ios")
    XCTAssertEqual(firstHeaders[OutcomeGoClientHeader.clientVersion], "1.2.3")
    XCTAssertEqual(firstHeaders[OutcomeGoClientHeader.clientProtocol], "2")
    XCTAssertEqual(firstHeaders[OutcomeGoClientHeader.spaceIntent], "enterprise")
    let sentCaps = Set((firstHeaders[OutcomeGoClientHeader.clientCapabilities] ?? "").split(separator: ",").map(String.init))
    XCTAssertTrue(sentCaps.contains("hide_model_settings_v1"))
    XCTAssertTrue(sentCaps.contains("space_isolation_v1"))
    XCTAssertTrue(sentCaps.contains("enterprise_disconnect_fail_closed_v1"))
    XCTAssertTrue(sentCaps.contains("bot_ownership_guard_v1"))
  }

  func testSystemEntityScopeAndSavedBotDirectoryAlignWithSessionPartitionHash() throws {
    let personal = SessionRecord(
      server: "https://hub.corp.example",
      token: "tok-p",
      userID: "user-1",
      userName: "Alice",
      mode: "required",
      spaceKind: .personal
    )
    let enterprise = SessionRecord(
      server: "https://hub.corp.example",
      token: "tok-e",
      userID: "user-1",
      userName: "Alice",
      mode: "required",
      spaceKind: .enterprise,
      enterpriseId: "ent-001",
      enterpriseName: "Acme"
    )

    XCTAssertEqual(SystemEntityID.scope(for: personal), personal.partitionHash)
    XCTAssertEqual(SystemEntityID.scope(for: enterprise), enterprise.partitionHash)
    XCTAssertNotEqual(SystemEntityID.scope(for: personal), SystemEntityID.scope(for: enterprise))

    let savedBotDirectoryURL = URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent()  // CoreTests
      .deletingLastPathComponent()  // Tests
      .deletingLastPathComponent()  // ios
      .appendingPathComponent("Sources/App/SavedBotDirectory.swift")
    if FileManager.default.fileExists(atPath: savedBotDirectoryURL.path) {
      let source = try String(contentsOf: savedBotDirectoryURL, encoding: .utf8)
      XCTAssertTrue(source.contains("SystemEntityID.scope(for: session)"))
      XCTAssertTrue(source.contains("session.partitionHash"))
      XCTAssertFalse(source.contains("SystemEntityID.scope(server:"))
    }
  }

  func testPersonalTokenUsageDetailsParsesFourDimensionsAndRejectsEnterpriseMode() throws {
    let payload: JSON = .object([
      "spaceMode": .string("personal"),
      "period": .string("7d"),
      "bucketGranularity": .string("day"),
      "rangeStartAt": .string("2026-12-10T00:00:00Z"),
      "rangeEndAt": .string("2026-12-16T23:59:59Z"),
      "status": .string("partial"),
      "summary": .object([
        "totalTokens": .number(2500),
        "inputTokens": .number(2000),
        "cachedInputTokens": .number(300),
        "outputTokens": .number(500),
        "reasoningTokens": .number(100),
        "invocationCount": .number(3),
        "knownInvocationCount": .number(2),
        "unknownInvocationCount": .number(1),
        "notApplicableInvocationCount": .number(0),
      ]),
      "byPeriod": .array([
        .object([
          "bucketKey": .string("2026-12-16"),
          "label": .string("12-16"),
          "startAt": .string("2026-12-16T00:00:00Z"),
          "endAt": .string("2026-12-16T23:59:59Z"),
          "totalTokens": .number(2500),
          "inputTokens": .number(2000),
          "cachedInputTokens": .number(300),
          "outputTokens": .number(500),
          "reasoningTokens": .number(100),
          "invocationCount": .number(3),
          "knownInvocationCount": .number(2),
          "unknownInvocationCount": .number(1),
          "notApplicableInvocationCount": .number(0),
        ])
      ]),
      "byModel": .array([
        .object([
          "key": .string("magpie01::deepseek-v4.1-flash"),
          "providerId": .string("magpie01"),
          "providerName": .string("magpie01"),
          "modelId": .string("deepseek-v4.1-flash"),
          "modelName": .string("DeepSeek V4.1 Flash"),
          "sharePercent": .number(100),
          "totalTokens": .number(2500),
          "inputTokens": .number(2000),
          "outputTokens": .number(500),
          "invocationCount": .number(3),
          "knownInvocationCount": .number(2),
          "unknownInvocationCount": .number(1),
          "notApplicableInvocationCount": .number(0),
        ])
      ]),
      "byBot": .array([
        .object([
          "key": .string("__system__"),
          "system": .bool(true),
          "deleted": .bool(false),
          "sharePercent": .number(100),
          "totalTokens": .number(2500),
          "invocationCount": .number(3),
          "knownInvocationCount": .number(2),
          "unknownInvocationCount": .number(1),
          "notApplicableInvocationCount": .number(0),
        ])
      ]),
      "byTaskType": .array([
        .object([
          "taskType": .string("cloud_computer"),
          "sharePercent": .number(100),
          "totalTokens": .number(2500),
          "invocationCount": .number(3),
          "knownInvocationCount": .number(2),
          "unknownInvocationCount": .number(1),
          "notApplicableInvocationCount": .number(0),
        ])
      ]),
      "updatedAt": .string("2026-12-16T01:00:00Z"),
    ])

    let parsed = try PersonalTokenUsageDetailsView.parse(from: payload)
    XCTAssertEqual(parsed.period, .last7Days)
    XCTAssertEqual(parsed.status, .partial)
    XCTAssertEqual(parsed.summary.totalTokens, 2500)
    XCTAssertEqual(parsed.summary.unknownInvocationCount, 1)
    XCTAssertEqual(parsed.byPeriod.count, 1)
    XCTAssertEqual(parsed.byModel.first?.modelName, "DeepSeek V4.1 Flash")
    XCTAssertEqual(parsed.byBot.first?.system, true)
    XCTAssertEqual(parsed.byTaskType.first?.taskType, .cloudComputer)

    XCTAssertThrowsError(
      try PersonalTokenUsageDetailsView.parse(from: .object(["spaceMode": .string("enterprise")]))
    )
  }
}
