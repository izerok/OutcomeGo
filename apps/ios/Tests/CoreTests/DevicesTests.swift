import XCTest

@testable import OutcomeGoCore

final class DevicesTests: XCTestCase {
  private func json(_ source: String) throws -> JSON {
    try JSONDecoder().decode(JSON.self, from: Data(source.utf8))
  }

  func testParsesTheWholeDevicesPayload() throws {
    let state = Devices.parse(try json("""
      {"center":{"label":"家庭中心","online":true,"platform":"server","botsRunning":3,
        "capabilities":["任务队列","记忆","虚拟桌面"]},
       "nodes":[{"machineId":"m1","label":"客厅 Windows","platform":"win32",
        "shellKind":"powershell","appVersion":"0.1.9","online":true,"enabled":true,
        "revoked":false,"capabilities":{"shell":true,"files":true,"browser":true,
        "desktopControl":false,"imessage":false,"contacts":false,"chromeImport":false},
        "lastSeenAt":"2026-12-16T04:00:00Z","currentTask":"删除下载目录旧文件",
        "queuedCount":2,"messages":"unavailable"}],
       "clients":[{"sessionId":"s1","label":"iPhone","platform":"ios","online":true,
        "lastSeenAt":null,"isCurrent":true}],
       "mismatches":[{"id":"x1","machineId":"m1","machineLabel":"客厅 Windows",
        "missingCapability":"imessage","humanLabel":"发送 iMessage",
        "alternatives":[{"machineId":"m2","label":"书房 Mac"}],
        "createdAt":"2026-12-16T04:01:00Z"}]}
      """))
    XCTAssertEqual(state.center?.label, "家庭中心")
    XCTAssertEqual(state.center?.botsRunning, 3)
    XCTAssertEqual(state.center?.capabilities, ["任务队列", "记忆", "虚拟桌面"])
    let node = try XCTUnwrap(state.nodes.first)
    XCTAssertEqual(node.platform, "win32")
    XCTAssertEqual(node.shellKind, "powershell")
    XCTAssertEqual(node.capabilities?.shell, true)
    XCTAssertEqual(node.capabilities?.imessage, false)
    XCTAssertEqual(
      node.capabilities?.entries.map(\.key),
      ["shell", "files", "browser", "desktopControl", "imessage", "contacts", "chromeImport"])
    XCTAssertEqual(node.currentTask, "删除下载目录旧文件")
    XCTAssertEqual(node.queuedCount, 2)
    XCTAssertEqual(state.clients.first?.isCurrent, true)
    XCTAssertEqual(state.mismatches.first?.alternatives.first?.label, "书房 Mac")
  }

  func testMissingAndMistypedFieldsDegradeInsteadOfFailing() throws {
    let state = Devices.parse(try json("""
      {"center":null,
       "nodes":[{"machineId":"m1"},{"label":"no id"},{"machineId":"m2","capabilities":null,
        "enabled":null,"queuedCount":-3,"messages":null}],
       "clients":[{"sessionId":"s1"}],
       "mismatches":[{"id":"x1","alternatives":[{"label":"no id"}]}]}
      """))
    XCTAssertNil(state.center)
    XCTAssertEqual(state.nodes.map(\.machineId), ["m1", "m2"])
    XCTAssertEqual(state.nodes.first?.label, "m1")
    XCTAssertNil(state.nodes.first?.capabilities)
    XCTAssertEqual(state.nodes.last?.enabled, true)
    XCTAssertEqual(state.nodes.last?.queuedCount, 0)
    XCTAssertEqual(state.nodes.last?.messages, "unavailable")
    XCTAssertEqual(state.clients.first?.platform, "unknown")
    XCTAssertEqual(state.mismatches.first?.alternatives.count, 0)
    XCTAssertEqual(Devices.parse(try json("{}")), DevicesState())
  }

  func testActionPathsEncodeIds() {
    XCTAssertEqual(Devices.path, "/api/v0/server-settings/devices")
    XCTAssertEqual(Devices.machinePath("a/b"), "/api/v0/server-settings/machines/a%2Fb")
    XCTAssertEqual(Devices.revokePath("m1"), "/api/v0/server-settings/machines/m1/revoke")
    XCTAssertEqual(
      Devices.kickClientPath("s 1"), "/api/v0/server-settings/devices/clients/s%201/kick")
    XCTAssertEqual(
      Devices.redispatchPath("x1"), "/api/v0/server-settings/devices/mismatches/x1/redispatch")
    XCTAssertEqual(
      Devices.dismissPath("x1"), "/api/v0/server-settings/devices/mismatches/x1/dismiss")
  }
}
