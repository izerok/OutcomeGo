import Foundation

/// A read-only ICS subscription (`/api/calendar/feeds`). The address is only returned when one is created or rotated.
public struct CalendarSubscription: Decodable, Identifiable, Equatable, Sendable {
  public let id: String
  public let name: String
  public let kinds: [String]
  public let includeLinks: Bool
  public let lastUsedAt: String?
}

/// A CalDAV sync account (`/api/calendar/sync-accounts`, specs/004.13).
public struct CalendarSyncAccount: Decodable, Identifiable, Equatable, Sendable {
  public let id: String
  public let name: String
  public let kinds: [String]
  public let includeTasks: Bool
  public let writable: Bool
  public let includeLinks: Bool
  public let lastUsedAt: String?
}

/// Returned once. Hold it in memory only: the address and password are never shown again.
public struct CreatedCalendarSubscription: Decodable, Sendable {
  public let id: String
  public let name: String
  public let url: String
}

public struct CreatedCalendarSyncAccount: Decodable, Sendable {
  public let id: String
  public let name: String
  public let serverUrl: String
  public let username: String
  public let password: String
  /// Plain http to a public address: the password would cross the network readable.
  public let insecureTransport: Bool
}

public struct NewCalendarSubscription: Encodable, Sendable {
  public var name: String
  public var kinds: [String]
  public var includeLinks: Bool
  public init(name: String, kinds: [String], includeLinks: Bool) {
    self.name = name
    self.kinds = kinds
    self.includeLinks = includeLinks
  }
}

public struct NewCalendarSyncAccount: Encodable, Sendable {
  public var name: String
  public var kinds: [String]
  public var includeTasks: Bool
  public var writable: Bool
  public var includeLinks: Bool
  public init(name: String, kinds: [String], includeTasks: Bool, writable: Bool, includeLinks: Bool) {
    self.name = name
    self.kinds = kinds
    self.includeTasks = includeTasks
    self.writable = writable
    self.includeLinks = includeLinks
  }
}

/// One line of the connection list, whichever way the connection was made.
public enum CalendarConnection: Identifiable, Equatable, Sendable {
  case subscription(CalendarSubscription)
  case account(CalendarSyncAccount)

  public var id: String {
    switch self {
    case .subscription(let value): "subscription-\(value.id)"
    case .account(let value): "account-\(value.id)"
    }
  }

  public var name: String {
    switch self {
    case .subscription(let value): value.name
    case .account(let value): value.name
    }
  }

  public var kinds: [String] {
    switch self {
    case .subscription(let value): value.kinds
    case .account(let value): value.kinds
    }
  }
}

/// What a server offers for external calendars. `syncAccounts` is nil on a server that has no CalDAV support.
public struct CalendarSettingsState: Equatable, Sendable {
  public var subscriptions: [CalendarSubscription]
  public var syncAccounts: [CalendarSyncAccount]?
  public init(subscriptions: [CalendarSubscription], syncAccounts: [CalendarSyncAccount]?) {
    self.subscriptions = subscriptions
    self.syncAccounts = syncAccounts
  }

  /// Subscription links first, then sync accounts; each group keeps the order the server returned.
  public var connections: [CalendarConnection] {
    subscriptions.map(CalendarConnection.subscription) + (syncAccounts ?? []).map(CalendarConnection.account)
  }
}

public enum CalendarSettings {
  public static let capabilitiesPath = "/api/calendar/capabilities"
  public static let feedsPath = "/api/calendar/feeds"
  public static let syncAccountsPath = "/api/calendar/sync-accounts"

  /// Items a subscription link or a sync account can carry. Both read the same items; which of them a CalDAV client
  /// may change is decided by the server. Mirrors the desktop and Android lists.
  public static let itemKinds = [
    "goal_due", "human_task", "work_item", "todo", "follow_up", "routine_run", "scheduled_once",
  ]

  public static func path(_ base: String, _ id: String, _ suffix: String = "") -> String {
    base + "/" + API.segment(id) + suffix
  }

  /// Loads what the server offers, or nil when it has no calendar subscriptions at all (an older server), so the
  /// settings entry stays hidden. Capabilities are asked first; a server that predates them is probed through the
  /// feed list. Any failure other than "not found" is a real failure and is thrown.
  public static func load(
    // A @MainActor closure is Sendable, so the caller's store-backed closure can
    // cross into this nonisolated helper; Swift 6.2 rejects a bare function type.
    request: @MainActor (String) async throws -> JSON
  ) async throws -> CalendarSettingsState? {
    func missing(_ error: Error) -> Bool { (error as? APIError)?.status == 404 }
    var capabilities: JSON?
    do { capabilities = try await request(capabilitiesPath) } catch where missing(error) {}
    let syncSupported = capabilities?["syncAccounts"].bool == true
    if let capabilities, case .bool(false) = capabilities["feeds"], !syncSupported { return nil }
    var subscriptions: [CalendarSubscription] = []
    do {
      subscriptions = try await request(feedsPath)["items"].array.map { try $0.decode(CalendarSubscription.self) }
    } catch where missing(error) {
      if !syncSupported { return nil }
    }
    let accounts = syncSupported
      ? try await request(syncAccountsPath)["items"].array.map { try $0.decode(CalendarSyncAccount.self) }
      : nil
    return CalendarSettingsState(subscriptions: subscriptions, syncAccounts: accounts)
  }

  /// The system calendar subscribes through `webcal://`; the server hands out `https://` (or `http://`) addresses.
  public static func webcalURL(_ address: String) -> URL? {
    guard var parts = URLComponents(string: address), let scheme = parts.scheme?.lowercased(),
      scheme == "https" || scheme == "http", parts.host?.isEmpty == false
    else { return nil }
    parts.scheme = "webcal"
    return parts.url
  }

  /// The address only works on this device, so another device cannot add the account.
  public static func isLocalAddress(_ address: String) -> Bool {
    guard let host = URLComponents(string: address)?.host?.lowercased() else { return false }
    return host == "localhost" || host == "::1" || host.hasPrefix("127.") || host.hasSuffix(".localhost")
  }

  public enum AddressNotice: Equatable, Sendable { case insecure, localOnly }

  public static func addressNotices(address: String, insecureTransport: Bool) -> [AddressNotice] {
    (insecureTransport ? [.insecure] : []) + (isLocalAddress(address) ? [.localOnly] : [])
  }

  /// What goes into the system share sheet. A password is never shared: it can only be copied.
  public static func shareText(name: String, address: String, username: String? = nil) -> String {
    ([name, address] + (username.map { ["User: \($0)"] } ?? [])).joined(separator: "\n")
  }
}
