import Foundation
import Security

enum SecureSession {
  static let service = "dev.outcomego.mobile.swift.session"
  private static let currentAccount = "current"
  private static let serversAccount = "servers"

  private static func readData(account: String) throws -> Data? {
    let query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service,
      kSecAttrAccount as String: account, kSecReturnData as String: true,
    ]
    var result: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &result)
    if status == errSecItemNotFound { return nil }
    guard status == errSecSuccess, let data = result as? Data else {
      throw APIError(L10n.text("Could not read your saved session from Keychain."))
    }
    return data
  }

  private static func writeData(_ data: Data, account: String) throws {
    let query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service,
      kSecAttrAccount as String: account,
    ]
    let attributes: [String: Any] = [
      kSecValueData as String: data,
      kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
    ]
    let status = SecItemUpdate(query as CFDictionary, attributes as CFDictionary)
    if status == errSecItemNotFound {
      guard
        SecItemAdd(query.merging(attributes) { _, new in new } as CFDictionary, nil)
          == errSecSuccess
      else { throw APIError(L10n.text("Could not save your session securely.")) }
    } else if status != errSecSuccess {
      throw APIError(L10n.text("Could not update your saved session."))
    }
  }

  private static func delete(account: String?) throws {
    var query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service,
    ]
    if let account { query[kSecAttrAccount as String] = account }
    let status = SecItemDelete(query as CFDictionary)
    guard status == errSecSuccess || status == errSecItemNotFound else {
      throw APIError(L10n.text("Could not clear your saved session."))
    }
  }

  static func read() throws -> SessionRecord? {
    guard let data = try readData(account: currentAccount) else { return nil }
    return try JSONDecoder().decode(SessionRecord.self, from: data)
  }

  static func save(_ record: SessionRecord) throws {
    try writeData(try JSONEncoder().encode(record), account: currentAccount)
  }

  /// Clears only the current-session item. What happens to the saved-server
  /// list is the caller's call: sign-out removes its entry, expiry keeps it
  /// for prefill, and `clearAll` is the full wipe.
  static func clear() throws {
    try delete(account: currentAccount)
  }

  /// Full local wipe (Re-auth): current session and every saved server.
  static func clearAll() throws {
    try delete(account: nil)
  }

  // The share extension compiles this file for the current session only;
  // the saved-server list is main-app state.
  #if !SHARE_EXTENSION
  /// nil when no list was ever saved (not an error); throws on a Keychain
  /// or decode failure so callers never mistake that for an empty list and
  /// overwrite the stored one.
  static func readServers() throws -> [SavedServer]? {
    guard let data = try readData(account: serversAccount) else { return nil }
    return try JSONDecoder().decode([SavedServer].self, from: data)
  }

  static func saveServers(_ servers: [SavedServer]) throws {
    if servers.isEmpty {
      try delete(account: serversAccount)
    } else {
      try writeData(try JSONEncoder().encode(servers), account: serversAccount)
    }
  }
  #endif
}
