import XCTest

@testable import OutcomeGoCore

@MainActor
final class SessionRecordTests: XCTestCase {
  private let migrated = SessionRecord(
    server: "https://team.example", token: "synthetic-token", userID: "owner",
    userName: "", mode: "required")

  private func response(name: String, id: String = "owner") -> JSON {
    .object([
      "session": .object(["id": .string("session")]),
      "user": .object(["id": .string(id), "name": .string(name)]),
    ])
  }

  func testLegacySessionDecodesAndReconnectEpochFencesIdenticalCredentials() throws {
    let legacy = Data(#"{"server":"https://team.example","token":null,"userID":"owner","userName":"Owner","mode":"disabled"}"#.utf8)
    let first = try JSONDecoder().decode(SessionRecord.self, from: legacy)
    XCTAssertNil(first.ownershipID)
    var reconnected = first
    reconnected.ownershipID = UUID().uuidString
    XCTAssertFalse(first.sameCredentials(as: reconnected))
    let roundTrip = try JSONDecoder().decode(SessionRecord.self, from: JSONEncoder().encode(reconnected))
    XCTAssertTrue(reconnected.sameCredentials(as: roundTrip))
  }

  func testRefreshedNameSurvivesPersistedOfflineRelaunch() async throws {
    var disk = try JSONEncoder().encode(migrated)
    let connected = try await migrated.refreshIdentity(
      fetch: { self.response(name: "Stored Owner") },
      save: { disk = try JSONEncoder().encode($0) })
    XCTAssertEqual(connected.displayName, "Stored Owner")
    let relaunched = try JSONDecoder().decode(SessionRecord.self, from: disk)
    let offline = try await relaunched.refreshIdentity(
      fetch: { throw URLError(.notConnectedToInternet) },
      save: { _ in XCTFail("An outage must not overwrite the stored session") })
    XCTAssertEqual(offline.displayName, "Stored Owner")
    XCTAssertEqual(offline.server, migrated.server)
    XCTAssertEqual(offline.token, migrated.token)
  }

  func testEmptyResponseDoesNotEraseSavedName() async throws {
    var saved = migrated
    saved.userName = "Known Owner"
    let refreshed = try await saved.refreshIdentity(
      fetch: { self.response(name: "  \n") },
      save: { XCTAssertEqual($0.userName, "Known Owner") })
    XCTAssertEqual(refreshed.displayName, "Known Owner")
    XCTAssertEqual(migrated.displayName, "OutcomeGo owner")
  }

  func testNeedsSignInOnlyForRetainedExpiredEntries() {
    var expired = migrated
    expired.token = nil
    XCTAssertTrue(expired.needsSignIn)
    expired.token = "  "
    XCTAssertTrue(expired.needsSignIn)
    XCTAssertFalse(migrated.needsSignIn)
    // Auth-disabled spaces legitimately have no token and must stay switchable.
    var disabled = migrated
    disabled.mode = "disabled"
    disabled.token = nil
    XCTAssertFalse(disabled.needsSignIn)
    // The retained entry keeps its identity for prefilled re-login.
    XCTAssertEqual(expired.partitionHash, migrated.partitionHash)
    XCTAssertEqual(expired.server, migrated.server)
    XCTAssertEqual(expired.userID, migrated.userID)
  }

  func testExpiredOrMismatchedAccountCannotRestoreCachedIdentity() async throws {
    for value in [JSON.null, response(name: "Another person", id: "other-account")] {
      do {
        _ = try await migrated.refreshIdentity(
          fetch: { value }, save: { _ in XCTFail("Must not save an invalid identity") })
        XCTFail("Expected session expiry")
      } catch { XCTAssertEqual((error as? APIError)?.status, 401) }
    }
    do {
      _ = try await migrated.refreshIdentity(
        fetch: { throw APIError("Revoked", status: 403) }, save: { _ in XCTFail() })
      XCTFail("Expected revoked session")
    } catch { XCTAssertEqual((error as? APIError)?.status, 403) }
  }
}
