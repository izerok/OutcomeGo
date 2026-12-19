import Foundation
import Security

enum SecureSession {
  static let service = "dev.outcomego.mobile.swift.session"
  private static let legacyAccount = "current"
  private static let serversAccount = "servers"
  private static let activePartitionAccount = "active-partition"
  private static let partitionPrefix = "partition:"

  private static func partitionAccount(_ partitionHash: String) -> String {
    partitionPrefix + partitionHash
  }

  private static func readRaw(account: String) throws -> Data? {
    let query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: service,
      kSecAttrAccount as String: account,
      kSecReturnData as String: true,
    ]
    var result: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &result)
    if status == errSecItemNotFound { return nil }
    guard status == errSecSuccess, let data = result as? Data else {
      throw APIError(L10n.text("Could not read your saved session from Keychain."))
    }
    return data
  }

  private static func writeRaw(_ data: Data, account: String) throws {
    let query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: service,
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
      else {
        throw APIError(L10n.text("Could not save your session securely."))
      }
    } else if status != errSecSuccess {
      throw APIError(L10n.text("Could not update your saved session."))
    }
  }

  private static func deleteRaw(account: String) throws {
    let query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: service,
      kSecAttrAccount as String: account,
    ]
    let status = SecItemDelete(query as CFDictionary)
    guard status == errSecSuccess || status == errSecItemNotFound else {
      throw APIError(L10n.text("Could not clear your saved session."))
    }
  }

  static func activePartitionHash() throws -> String? {
    guard let data = try readRaw(account: activePartitionAccount),
      let hash = String(data: data, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines),
      !hash.isEmpty
    else { return nil }
    return hash
  }

  static func setActivePartition(_ partitionHash: String?) throws {
    guard let hash = partitionHash?.trimmingCharacters(in: .whitespacesAndNewlines), !hash.isEmpty
    else {
      try deleteRaw(account: activePartitionAccount)
      return
    }
    try writeRaw(Data(hash.utf8), account: activePartitionAccount)
  }

  /// Reads a specific partition's session record without affecting other partitions.
  static func read(partitionHash: String) throws -> SessionRecord? {
    guard let data = try readRaw(account: partitionAccount(partitionHash)) else { return nil }
    return try JSONDecoder().decode(SessionRecord.self, from: data)
  }

  /// Reads the active partition session. If a legacy `"current"` entry exists from an older
  /// release, migrates it smoothly and idempotently into its personal space partition.
  static func read() throws -> SessionRecord? {
    if let activeHash = try activePartitionHash(),
      let record = try read(partitionHash: activeHash)
    {
      return record
    }
    guard let legacyData = try readRaw(account: legacyAccount) else { return nil }
    var migrated = try JSONDecoder().decode(SessionRecord.self, from: legacyData)
    // Legacy single-slot credentials always belong to personal space; never migrate into enterprise.
    migrated.spaceKind = .personal
    migrated.enterpriseId = nil
    migrated.enterpriseName = nil
    try save(migrated, setActive: true)
    try? deleteRaw(account: legacyAccount)
    return migrated
  }

  /// Lists all persisted space partitions stored in Keychain so users can explicitly switch spaces.
  static func allSessions() -> [SessionRecord] {
    let query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: service,
      kSecReturnAttributes as String: true,
      kSecReturnData as String: true,
      kSecMatchLimit as String: kSecMatchLimitAll,
    ]
    var result: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &result)
    guard status == errSecSuccess, let items = result as? [[String: Any]] else { return [] }
    let decoder = JSONDecoder()
    return items.compactMap { item in
      guard let account = item[kSecAttrAccount as String] as? String,
        account.hasPrefix(partitionPrefix),
        let data = item[kSecValueData as String] as? Data
      else { return nil }
      return try? decoder.decode(SessionRecord.self, from: data)
    }
  }

  static func save(_ record: SessionRecord, setActive: Bool = true) throws {
    let data = try JSONEncoder().encode(record)
    let hash = record.partitionHash
    try writeRaw(data, account: partitionAccount(hash))
    if setActive {
      try setActivePartition(hash)
    }
  }

  /// Drops the target partition's token but keeps the entry (server/account/space
  /// metadata) so the space stays listed for prefilled re-login. The active pointer
  /// is left as-is so a restart can prefill from the retained entry.
  static func expire(partitionHash: String) throws {
    guard var record = try read(partitionHash: partitionHash), !record.needsSignIn else { return }
    record.token = nil
    try save(record, setActive: false)
  }

  /// Removes only the target space partition, preserving all other saved space sessions.
  static func clear(partitionHash: String) throws {
    try deleteRaw(account: partitionAccount(partitionHash))
    if try activePartitionHash() == partitionHash {
      try setActivePartition(nil)
    }
  }

  /// Removes only the currently active partition (and any leftover legacy entry).
  static func clearActive() throws {
    if let activeHash = try activePartitionHash() {
      try clear(partitionHash: activeHash)
    }
    try? deleteRaw(account: legacyAccount)
  }

  /// Removes every saved partition in this app's Keychain service (used for full local data reset).
  static func clearAll() throws {
    let status = SecItemDelete(
      [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service]
        as CFDictionary)
    guard status == errSecSuccess || status == errSecItemNotFound else {
      throw APIError(L10n.text("Could not clear your saved session."))
    }
  }

  /// Clears only the active session. What happens to the saved-server list
  /// is the caller's call: sign-out removes its entry, expiry keeps it for
  /// prefill, and `clearAll` is the full wipe.
  static func clear() throws {
    try clearActive()
  }

  // The share extension compiles this file for the current session only;
  // the saved-server list is main-app state.
  #if !SHARE_EXTENSION
  /// nil when no list was ever saved (not an error); throws on a Keychain
  /// or decode failure so callers never mistake that for an empty list and
  /// overwrite the stored one.
  static func readServers() throws -> [SavedServer]? {
    guard let data = try readRaw(account: serversAccount) else { return nil }
    return try JSONDecoder().decode([SavedServer].self, from: data)
  }

  static func saveServers(_ servers: [SavedServer]) throws {
    if servers.isEmpty {
      try deleteRaw(account: serversAccount)
    } else {
      try writeRaw(try JSONEncoder().encode(servers), account: serversAccount)
    }
  }
  #endif
}
