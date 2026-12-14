import XCTest

@testable import OutcomeGoCore

final class SavedServerTests: XCTestCase {
  private func entry(
    server: String, userID: String = "owner", name: String? = nil, usedAt: TimeInterval
  ) -> SavedServer {
    SavedServer(
      record: SessionRecord(
        server: server, token: "token", userID: userID, userName: "Owner", mode: "required"),
      username: "sam", name: name, lastUsedAt: Date(timeIntervalSince1970: usedAt))
  }

  func testDefaultNameIsHost() {
    XCTAssertEqual(SavedServer.defaultName(for: "http://192.168.1.20:8787"), "192.168.1.20")
    XCTAssertEqual(SavedServer.defaultName(for: "https://go.example.com"), "go.example.com")
  }

  func testUpsertKeepsEditedNameAndSortsNewestFirst() {
    let home = entry(server: "http://192.168.1.20:8787", name: "家里 PVE", usedAt: 100)
    let cloud = entry(server: "https://go.example.com", usedAt: 200)
    var list = SavedServer.upserting(home, into: [])
    list = SavedServer.upserting(cloud, into: list)
    XCTAssertEqual(list.map(\.server), ["https://go.example.com", "http://192.168.1.20:8787"])

    // Re-login refreshes the token but not the name the user chose.
    let refreshed = entry(server: "http://192.168.1.20:8787", usedAt: 300)
    list = SavedServer.upserting(refreshed, into: list)
    XCTAssertEqual(list.count, 2)
    XCTAssertEqual(list.first?.name, "家里 PVE")
  }

  func testSameServerTwoAccountsCoexist() {
    var list = SavedServer.upserting(entry(server: "https://go.example.com", usedAt: 1), into: [])
    list = SavedServer.upserting(
      entry(server: "https://go.example.com", userID: "other", usedAt: 2), into: list)
    XCTAssertEqual(list.count, 2)
  }

  func testSessionRecordGetsFreshOwnershipEpoch() {
    let saved = entry(server: "https://go.example.com", usedAt: 1)
    XCTAssertNotEqual(saved.sessionRecord().ownershipID, saved.sessionRecord().ownershipID)
    XCTAssertEqual(saved.sessionRecord().server, "https://go.example.com")
  }
}
