import Foundation

/// A server this device has signed in to, kept so the user can switch back
/// without typing the address and password again. The whole list (tokens
/// included) lives in one Keychain item; see `SecureSession.readServers`.
struct SavedServer: Codable, Identifiable, Equatable, Sendable {
  var name: String
  var server: String
  var username: String
  var userID: String
  var userName: String
  var mode: String
  var token: String?
  var lastUsedAt: Date

  /// One entry per account on a server; the same server can hold two accounts.
  var id: String { server + "\n" + userID }

  static func defaultName(for server: String) -> String {
    URL(string: server)?.host ?? server
  }

  init(record: SessionRecord, username: String, name: String? = nil, lastUsedAt: Date = .now) {
    self.name = name ?? Self.defaultName(for: record.server)
    self.server = record.server
    self.username = username
    self.userID = record.userID
    self.userName = record.userName
    self.mode = record.mode
    self.token = record.token
    self.lastUsedAt = lastUsedAt
  }

  /// A fresh local epoch per switch, matching a fresh sign-in.
  func sessionRecord() -> SessionRecord {
    SessionRecord(
      server: server, token: token, userID: userID, userName: userName, mode: mode,
      ownershipID: UUID().uuidString)
  }

  /// Insert or refresh the entry for this account, keeping a name the user
  /// edited, newest first.
  static func upserting(_ entry: SavedServer, into list: [SavedServer]) -> [SavedServer] {
    var next = entry
    if let existing = list.first(where: { $0.id == entry.id }),
      existing.name != defaultName(for: existing.server)
    {
      next.name = existing.name
    }
    return ([next] + list.filter { $0.id != entry.id })
      .sorted { $0.lastUsedAt > $1.lastUsedAt }
  }
}
