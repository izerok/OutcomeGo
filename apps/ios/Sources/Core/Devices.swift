import Foundation

/// The center server itself, as listed at the top of the devices page.
public struct DeviceCenter: Equatable, Sendable {
  public var label: String
  public var online: Bool
  public var platform: String?
  public var botsRunning: Int
  /// Server-provided capability labels (for example the task queue); shown as given.
  public var capabilities: [String]
}

/// What an execution node can do. The seven keys are fixed; a node that has not
/// reported yet carries no capabilities at all rather than seven false values.
public struct DeviceCapabilities: Equatable, Sendable {
  public var shell: Bool
  public var files: Bool
  public var browser: Bool
  public var desktopControl: Bool
  public var imessage: Bool
  public var contacts: Bool
  public var chromeImport: Bool

  /// The fixed display order, as (wire key, available) pairs.
  public var entries: [(key: String, available: Bool)] {
    [
      ("shell", shell), ("files", files), ("browser", browser),
      ("desktopControl", desktopControl), ("imessage", imessage),
      ("contacts", contacts), ("chromeImport", chromeImport),
    ]
  }
}

/// One execution node: a computer running the desktop app that bots can act through.
public struct DeviceNode: Equatable, Sendable, Identifiable {
  public var machineId: String
  public var label: String
  public var platform: String?
  public var shellKind: String?
  public var appVersion: String?
  public var online: Bool
  public var enabled: Bool
  public var revoked: Bool
  public var capabilities: DeviceCapabilities?
  public var lastSeenAt: String?
  public var currentTask: String?
  public var queuedCount: Int
  /// Messages state: ready, needs_permission, off or unavailable.
  public var messages: String
  public var id: String { machineId }
}

/// One signed-in interface client (phone, desktop window or browser tab).
public struct DeviceClient: Equatable, Sendable, Identifiable {
  public var sessionId: String
  public var label: String
  public var platform: String
  public var online: Bool
  public var lastSeenAt: String?
  public var isCurrent: Bool
  public var id: String { sessionId }
}

/// A task that was held back because the node it was sent to lacks a capability.
public struct DeviceMismatch: Equatable, Sendable, Identifiable {
  public struct Alternative: Equatable, Sendable, Identifiable {
    public var machineId: String
    public var label: String
    public var id: String { machineId }
  }
  public var id: String
  public var machineId: String
  public var machineLabel: String
  public var missingCapability: String
  public var humanLabel: String
  public var alternatives: [Alternative]
  public var redispatchable: Bool = true
  public var createdAt: String?
}

/// Everything the devices page shows, from `GET /api/v0/server-settings/devices`.
public struct DevicesState: Equatable, Sendable {
  public var center: DeviceCenter?
  public var nodes: [DeviceNode]
  public var clients: [DeviceClient]
  public var mismatches: [DeviceMismatch]
  public init(
    center: DeviceCenter? = nil, nodes: [DeviceNode] = [],
    clients: [DeviceClient] = [], mismatches: [DeviceMismatch] = []
  ) {
    self.center = center
    self.nodes = nodes
    self.clients = clients
    self.mismatches = mismatches
  }
}

public enum Devices {
  public static let path = "/api/v0/server-settings/devices"
  public static let machinesPath = "/api/v0/server-settings/machines"

  public static func machinePath(_ machineId: String) -> String {
    machinesPath + "/" + API.segment(machineId)
  }
  public static func revokePath(_ machineId: String) -> String {
    machinePath(machineId) + "/revoke"
  }
  public static func kickClientPath(_ sessionId: String) -> String {
    path + "/clients/" + API.segment(sessionId) + "/kick"
  }
  public static func redispatchPath(_ mismatchId: String) -> String {
    path + "/mismatches/" + API.segment(mismatchId) + "/redispatch"
  }
  public static func dismissPath(_ mismatchId: String) -> String {
    path + "/mismatches/" + API.segment(mismatchId) + "/dismiss"
  }

  /// Parses the devices payload tolerantly: a missing or mistyped field degrades
  /// to an empty value instead of failing the whole page, so an older or newer
  /// server still renders what it sent.
  public static func parse(_ json: JSON) -> DevicesState {
    DevicesState(
      center: center(json["center"]),
      nodes: json["nodes"].array.compactMap(node),
      clients: json["clients"].array.compactMap(client),
      mismatches: json["mismatches"].array.compactMap(mismatch))
  }

  private static func text(_ json: JSON, _ key: String) -> String? {
    let value = json[key].string.trimmingCharacters(in: .whitespacesAndNewlines)
    return value.isEmpty ? nil : value
  }

  private static func center(_ json: JSON) -> DeviceCenter? {
    guard case .object = json else { return nil }
    return DeviceCenter(
      label: text(json, "label") ?? "",
      online: json["online"].bool,
      platform: text(json, "platform"),
      botsRunning: max(0, json["botsRunning"].int),
      capabilities: json["capabilities"].array.map(\.string).filter { !$0.isEmpty })
  }

  private static func capabilities(_ json: JSON) -> DeviceCapabilities? {
    guard case .object = json else { return nil }
    return DeviceCapabilities(
      shell: json["shell"].bool, files: json["files"].bool, browser: json["browser"].bool,
      desktopControl: json["desktopControl"].bool, imessage: json["imessage"].bool,
      contacts: json["contacts"].bool, chromeImport: json["chromeImport"].bool)
  }

  private static func node(_ json: JSON) -> DeviceNode? {
    guard let machineId = text(json, "machineId") else { return nil }
    return DeviceNode(
      machineId: machineId,
      label: text(json, "label") ?? machineId,
      platform: text(json, "platform"),
      shellKind: text(json, "shellKind"),
      appVersion: text(json, "appVersion"),
      online: json["online"].bool,
      enabled: json["enabled"] == .null ? true : json["enabled"].bool,
      revoked: json["revoked"].bool,
      capabilities: capabilities(json["capabilities"]),
      lastSeenAt: text(json, "lastSeenAt"),
      currentTask: text(json, "currentTask"),
      queuedCount: max(0, json["queuedCount"].int),
      messages: text(json, "messages") ?? "unavailable")
  }

  private static func client(_ json: JSON) -> DeviceClient? {
    guard let sessionId = text(json, "sessionId") else { return nil }
    return DeviceClient(
      sessionId: sessionId,
      label: text(json, "label") ?? sessionId,
      platform: text(json, "platform") ?? "unknown",
      online: json["online"].bool,
      lastSeenAt: text(json, "lastSeenAt"),
      isCurrent: json["isCurrent"].bool)
  }

  private static func mismatch(_ json: JSON) -> DeviceMismatch? {
    guard let id = text(json, "id") else { return nil }
    return DeviceMismatch(
      id: id,
      machineId: text(json, "machineId") ?? "",
      machineLabel: text(json, "machineLabel") ?? "",
      missingCapability: text(json, "missingCapability") ?? "",
      humanLabel: text(json, "humanLabel") ?? "",
      alternatives: json["alternatives"].array.compactMap { alternative in
        text(alternative, "machineId").map {
          DeviceMismatch.Alternative(machineId: $0, label: text(alternative, "label") ?? $0)
        }
      },
      redispatchable: json["redispatchable"] == .bool(false) ? false : true,
      createdAt: text(json, "createdAt"))
  }
}
