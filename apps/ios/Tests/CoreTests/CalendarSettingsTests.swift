import XCTest

@testable import OutcomeGoCore

final class CalendarSettingsTests: XCTestCase {
  private let feeds = """
    {"items":[{"id":"f1","name":"Phone","kinds":["todo","goal_due"],"includeLinks":false,"createdAt":"x","lastUsedAt":null}]}
    """
  private let accounts = """
    {"items":[{"id":"a1","name":"Mac","kinds":["todo"],"includeTasks":true,"writable":true,"includeLinks":false,"createdAt":"x","lastUsedAt":"2026-12-10T01:00:00Z"}]}
    """

  private func json(_ source: String) throws -> JSON {
    try JSONDecoder().decode(JSON.self, from: Data(source.utf8))
  }

  func testServerThatKnowsNeitherRouteHidesTheEntry() async throws {
    let calls = Calls()
    let state = try await CalendarSettings.load { path in
      await calls.add(path)
      throw APIError("Not found", status: 404)
    }
    XCTAssertNil(state)
    let seen = await calls.paths
    XCTAssertEqual(seen, ["/api/calendar/capabilities", "/api/calendar/feeds"])
  }

  func testOlderServerWithOnlyFeedsOffersSubscriptionsButNoSyncAccounts() async throws {
    let feeds = try json(feeds)
    let state = try await CalendarSettings.load { path in
      guard path == "/api/calendar/feeds" else { throw APIError("Not found", status: 404) }
      return feeds
    }
    XCTAssertEqual(state?.subscriptions.map(\.name), ["Phone"])
    XCTAssertEqual(state?.subscriptions.first?.kinds, ["todo", "goal_due"])
    XCTAssertNil(state?.syncAccounts)
  }

  func testNewServerOffersBoth() async throws {
    let feeds = try json(feeds)
    let accounts = try json(accounts)
    let capabilities = try json(#"{"feeds":true,"syncAccounts":true,"writeBackKinds":["todo"]}"#)
    let state = try await CalendarSettings.load { path in
      switch path {
      case "/api/calendar/capabilities": return capabilities
      case "/api/calendar/feeds": return feeds
      case "/api/calendar/sync-accounts": return accounts
      default: throw APIError("Not found", status: 404)
      }
    }
    let account = try XCTUnwrap(state?.syncAccounts?.first)
    XCTAssertEqual([account.id, account.name], ["a1", "Mac"])
    XCTAssertTrue(account.writable)
    XCTAssertTrue(account.includeTasks)
    XCTAssertEqual(account.lastUsedAt, "2026-12-10T01:00:00Z")
  }

  func testRealFailureIsNotMistakenForAnOldServer() async {
    do {
      _ = try await CalendarSettings.load { _ in throw APIError("Boom", status: 500) }
      XCTFail("Expected the failure to be thrown")
    } catch {
      XCTAssertEqual((error as? APIError)?.status, 500)
    }
  }

  func testRequestBodiesCarryTheChosenSettings() throws {
    let account = try JSON.encode(
      NewCalendarSyncAccount(name: "Mac", kinds: ["todo"], includeTasks: false, writable: true, includeLinks: true))
    XCTAssertEqual(
      account,
      .object([
        "name": .string("Mac"), "kinds": .array([.string("todo")]), "includeTasks": .bool(false),
        "writable": .bool(true), "includeLinks": .bool(true),
      ]))
    let feed = try JSON.encode(NewCalendarSubscription(name: "Phone", kinds: ["todo"], includeLinks: true))
    XCTAssertEqual(feed["includeLinks"], .bool(true))
    XCTAssertEqual(CalendarSettings.path("/api/calendar/feeds", "a/b", "/rotate"), "/api/calendar/feeds/a%2Fb/rotate")
  }

  func testCreatedSecretsDecode() throws {
    let created = try json(
      #"{"id":"a2","name":"Tablet","serverUrl":"https://calendar.example.test/caldav/","username":"u","password":"p","insecureTransport":false}"#
    ).decode(CreatedCalendarSyncAccount.self)
    XCTAssertEqual([created.username, created.password], ["u", "p"])
    let feed = try json(#"{"id":"f2","name":"Phone","url":"https://calendar.example.test/feed/x.ics"}"#)
      .decode(CreatedCalendarSubscription.self)
    XCTAssertEqual(CalendarSettings.webcalURL(feed.url)?.absoluteString, "webcal://calendar.example.test/feed/x.ics")
  }

  func testWebcalKeepsTheHostPathAndRefusesOtherSchemes() {
    XCTAssertEqual(
      CalendarSettings.webcalURL("http://192.168.1.5:8787/api/calendar/feed/abc.ics")?.absoluteString,
      "webcal://192.168.1.5:8787/api/calendar/feed/abc.ics")
    XCTAssertNil(CalendarSettings.webcalURL("ftp://calendar.example.test/x.ics"))
    XCTAssertNil(CalendarSettings.webcalURL("not a url"))
  }

  func testNoticesWarnAboutPlainHttpAndAddressesOtherDevicesCannotReach() {
    XCTAssertEqual(CalendarSettings.addressNotices(address: "https://calendar.example.test/caldav/", insecureTransport: false), [])
    XCTAssertEqual(CalendarSettings.addressNotices(address: "http://calendar.example.test/caldav/", insecureTransport: true), [.insecure])
    XCTAssertEqual(CalendarSettings.addressNotices(address: "http://localhost:8787/caldav/", insecureTransport: false), [.localOnly])
    XCTAssertTrue(CalendarSettings.isLocalAddress("http://127.0.0.1:8787/"))
    XCTAssertFalse(CalendarSettings.isLocalAddress("https://calendar.example.test/"))
  }

  func testSharingNeverIncludesThePassword() {
    let text = CalendarSettings.shareText(name: "Mac", address: "https://calendar.example.test/caldav/", username: "user-1")
    XCTAssertTrue(text.contains("user-1"))
    XCTAssertFalse(text.contains("secret"))
  }

  func testOneItemListServesBothConnectionTypes() {
    // A sync account reads the same items as a subscription; what it may change is decided by the server.
    XCTAssertTrue(CalendarSettings.itemKinds.contains("follow_up"))
    XCTAssertTrue(CalendarSettings.itemKinds.contains("routine_run"))
    XCTAssertEqual(Set(CalendarSettings.itemKinds).count, CalendarSettings.itemKinds.count)
  }

  func testConnectionsListSubscriptionLinksThenSyncAccounts() async throws {
    let feeds = try json(feeds)
    let accounts = try json(accounts)
    let capabilities = try json(#"{"feeds":true,"syncAccounts":true,"writeBackKinds":["todo"]}"#)
    let state = try await CalendarSettings.load { path in
      switch path {
      case "/api/calendar/capabilities": return capabilities
      case "/api/calendar/feeds": return feeds
      case "/api/calendar/sync-accounts": return accounts
      default: throw APIError("Not found", status: 404)
      }
    }
    let connections = try XCTUnwrap(state?.connections)
    XCTAssertEqual(connections.map(\.id), ["subscription-f1", "account-a1"])
    XCTAssertEqual(connections.map(\.name), ["Phone", "Mac"])
    XCTAssertEqual(connections.map(\.kinds), [["todo", "goal_due"], ["todo"]])
    // An older server has no sync accounts: the list is only its subscription links.
    let older = CalendarSettingsState(subscriptions: state?.subscriptions ?? [], syncAccounts: nil)
    XCTAssertEqual(older.connections.map(\.id), ["subscription-f1"])
  }
}

private actor Calls {
  private(set) var paths: [String] = []
  func add(_ path: String) { paths.append(path) }
}
