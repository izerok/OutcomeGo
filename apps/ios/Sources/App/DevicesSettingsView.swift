import SwiftUI

/// The devices page: the center, the execution nodes bots can act through, and
/// the signed-in interface clients, in three groups. Capability chips that a
/// node lacks stay visible but weakened, so what it cannot do reads at a glance.
struct DevicesSettingsView: View {
  @Environment(AppStore.self) private var store
  @State private var state: DevicesState?
  @State private var loadFailed = false
  @State private var failure: String?
  @State private var busy = false
  @State private var renaming: DeviceNode?
  @State private var renameDraft = ""
  @State private var kicking: KickTarget?

  /// A kick that still needs its confirmation; cancelling is the default.
  private enum KickTarget: Identifiable {
    case node(DeviceNode)
    case client(DeviceClient)
    var id: String {
      switch self {
      case .node(let node): "node-\(node.machineId)"
      case .client(let client): "client-\(client.sessionId)"
      }
    }
    var label: String {
      switch self {
      case .node(let node): node.label
      case .client(let client): client.label
      }
    }
  }

  var body: some View {
    NativeList {
      if let failure {
        Section { InlineFailure(message: failure) }
      }
      if let state {
        if let center = state.center {
          Section {
            centerRow(center)
          } header: {
            Text("Center")
          }
        }
        Section {
          if state.nodes.isEmpty {
            emptyRow(
              symbol: "laptopcomputer",
              title: "No execution nodes yet",
              detail:
                "Install OutcomeGo on a Mac or Windows PC and sign in, and that computer will appear here as the bots' hands."
            )
          }
          ForEach(state.nodes) { node in nodeRow(node) }
        } header: {
          Text("Execution nodes")
        }
        if !state.mismatches.isEmpty {
          Section {
            ForEach(state.mismatches) { mismatch in mismatchRow(mismatch) }
          }
        }
        Section {
          if state.clients.isEmpty {
            emptyRow(
              symbol: "iphone",
              title: "No interface clients yet",
              detail: "Signed-in phones, desktop windows and browser tabs appear here."
            )
          }
          ForEach(state.clients) { client in clientRow(client) }
        } header: {
          Text("Interface clients")
        }
      } else if loadFailed {
        Section {
          Text("Could not load devices.").foregroundStyle(NativePalette.destructive)
          Button("Try again") { Task { await load() } }
        }
      } else {
        Section { ProgressView("Loading…") }
      }
    }
    .navigationTitle("Devices")
    .navigationBarTitleDisplayMode(.inline)
    .task { await load() }
    .refreshable { await load() }
    .alert(
      "Rename device", isPresented: Binding(
        get: { renaming != nil }, set: { if !$0 { renaming = nil } })
    ) {
      TextField("Device name", text: $renameDraft)
        .accessibilityIdentifier("device-rename-field")
      Button("Cancel", role: .cancel) { renaming = nil }
      Button("Save") {
        if let node = renaming {
          let label = renameDraft.trimmingCharacters(in: .whitespacesAndNewlines)
          renaming = nil
          if !label.isEmpty, label != node.label {
            act(Devices.machinePath(node.machineId), method: "PATCH",
                body: .object(["label": .string(label)]))
          }
        }
      }.disabled(renameDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
    }
    .confirmationDialog(
      Text(kicking.map { L10n.text("Kick “\($0.label)” offline?") } ?? ""),
      isPresented: Binding(get: { kicking != nil }, set: { if !$0 { kicking = nil } }),
      titleVisibility: .visible
    ) {
      Button("Cancel", role: .cancel) { kicking = nil }
      Button("Kick offline", role: .destructive) {
        if let target = kicking {
          kicking = nil
          switch target {
          case .node(let node): act(Devices.revokePath(node.machineId), method: "POST")
          case .client(let client): act(Devices.kickClientPath(client.sessionId), method: "POST")
          }
        }
      }
    } message: {
      Text(kickMessage)
    }
  }

  private var kickMessage: String {
    switch kicking {
    case .node:
      L10n.text(
        "Its credential stops working right away and bots can no longer act through it. You can re-enable it here later.")
    case .client(let client) where client.isCurrent:
      L10n.text("This is the device you are using. It will be signed out right away.")
    case .client:
      L10n.text("This client will be signed out right away.")
    case nil:
      ""
    }
  }

  // MARK: - Rows

  private func centerRow(_ center: DeviceCenter) -> some View {
    row(online: center.online, symbol: "server.rack") {
      Text(verbatim: center.label.isEmpty ? L10n.text("Center") : center.label)
        .font(.body.weight(.semibold))
      Text(detailLine([
        center.online ? L10n.text("Online") : L10n.text("Offline"),
        L10n.text("\(center.botsRunning) bots running"),
      ])).font(.footnote).foregroundStyle(NativePalette.muted)
      if !center.capabilities.isEmpty {
        chips(center.capabilities.map { (label: $0, available: true) })
      }
    }
  }

  private func nodeRow(_ node: DeviceNode) -> some View {
    row(online: node.online && node.enabled && !node.revoked, symbol: nodeSymbol(node)) {
      Text(verbatim: node.label)
        .font(.body.weight(.semibold))
        .foregroundStyle(node.online ? NativePalette.text : NativePalette.muted)
      Text(detailLine(nodeDetail(node))).font(.footnote).foregroundStyle(NativePalette.muted)
      if let currentTask = node.currentTask {
        Text(verbatim: currentTask).font(.footnote).foregroundStyle(NativePalette.muted)
      }
      if let capabilities = node.capabilities {
        chips(capabilities.entries.map {
          (label: capabilityLabel($0.key, shellKind: node.shellKind), available: $0.available)
        })
      } else {
        Text("Capability not reported yet").font(.footnote).foregroundStyle(NativePalette.faint)
      }
      HStack(spacing: 16) {
        Button("Rename") {
          renameDraft = node.label
          renaming = node
        }.disabled(busy)
        if node.revoked || !node.enabled {
          Button(node.revoked ? L10n.text("Re-enable") : L10n.text("Enable")) {
            act(Devices.machinePath(node.machineId), method: "PATCH",
                body: .object(["enabled": .bool(true)]))
          }.disabled(busy)
        }
        if !node.revoked {
          Button(node.online ? L10n.text("Kick offline") : L10n.text("Revoke access"), role: .destructive) {
            kicking = .node(node)
          }.disabled(busy)
        }
      }.buttonStyle(.borderless).font(.footnote)
    }
    .accessibilityIdentifier("device-node-\(node.machineId)")
  }

  private func clientRow(_ client: DeviceClient) -> some View {
    row(online: client.online, symbol: clientSymbol(client)) {
      Text(verbatim: client.label)
        .font(.body.weight(.semibold))
        .foregroundStyle(client.online ? NativePalette.text : NativePalette.muted)
      Text(detailLine(clientDetail(client))).font(.footnote).foregroundStyle(NativePalette.muted)
      HStack(spacing: 16) {
        Button("Kick offline", role: .destructive) { kicking = .client(client) }
          .disabled(busy)
      }.buttonStyle(.borderless).font(.footnote)
    }
    .accessibilityIdentifier("device-client-\(client.sessionId)")
  }

  private func mismatchRow(_ mismatch: DeviceMismatch) -> some View {
    VStack(alignment: .leading, spacing: 8) {
      Text("Capability mismatch").font(.subheadline.weight(.semibold))
      Text(mismatchText(mismatch)).font(.footnote).foregroundStyle(NativePalette.muted)
      HStack(spacing: 12) {
        if mismatch.redispatchable && mismatch.alternatives.count == 1, let alternative = mismatch.alternatives.first {
          Button(L10n.text("Redispatch to \(alternative.label)")) {
            act(Devices.redispatchPath(mismatch.id), method: "POST",
                body: .object(["machineId": .string(alternative.machineId)]))
          }.buttonStyle(.borderedProminent).tint(NativePalette.toggle).disabled(busy)
        } else if mismatch.redispatchable && mismatch.alternatives.count > 1 {
          Menu {
            ForEach(mismatch.alternatives) { alternative in
              Button(L10n.text("Redispatch to \(alternative.label)")) {
                act(Devices.redispatchPath(mismatch.id), method: "POST",
                    body: .object(["machineId": .string(alternative.machineId)]))
              }
            }
          } label: {
            Text("Redispatch")
          }.disabled(busy)
        }
        Button("Cancel task", role: .destructive) {
          act(Devices.dismissPath(mismatch.id), method: "POST")
        }.buttonStyle(.bordered).disabled(busy)
      }.font(.footnote)
      if mismatch.alternatives.isEmpty {
        Text("No other node can do this yet.").font(.footnote).foregroundStyle(NativePalette.muted)
      }
    }.padding(12)
      .background(NativePalette.color("E7F6EC", "14301F"), in: RoundedRectangle(cornerRadius: 12))
      .accessibilityIdentifier("device-mismatch-\(mismatch.id)")
  }

  private func emptyRow(symbol: String, title: LocalizedStringKey, detail: LocalizedStringKey)
    -> some View
  {
    VStack(spacing: 6) {
      Image(systemName: symbol).font(.title3).foregroundStyle(NativePalette.faint)
      Text(title).font(.subheadline.weight(.semibold))
      Text(detail).font(.footnote).foregroundStyle(NativePalette.muted)
        .multilineTextAlignment(.center)
    }.frame(maxWidth: .infinity).padding(.vertical, 8)
  }

  /// One device: status dot, platform glyph, then its lines.
  private func row<Content: View>(
    online: Bool, symbol: String, @ViewBuilder content: () -> Content
  ) -> some View {
    HStack(alignment: .top, spacing: 12) {
      Circle()
        .fill(online ? Color.green : Color.gray.opacity(0.45))
        .frame(width: 8, height: 8)
        .padding(.top, 7)
        .accessibilityHidden(true)
      Image(systemName: symbol)
        .foregroundStyle(NativePalette.muted)
        .frame(width: 34, height: 34)
        .background(NativePalette.surface, in: RoundedRectangle(cornerRadius: 9))
        .accessibilityHidden(true)
      VStack(alignment: .leading, spacing: 4) { content() }
        .frame(maxWidth: .infinity, alignment: .leading)
    }.padding(.vertical, 2)
  }

  private func chips(_ items: [(label: String, available: Bool)]) -> some View {
    DeviceChipFlow(spacing: 6) {
      ForEach(Array(items.enumerated()), id: \.offset) { _, item in
        Text(verbatim: item.label)
          .font(.caption)
          .strikethrough(!item.available)
          .foregroundStyle(item.available ? NativePalette.text : NativePalette.faint)
          .padding(.horizontal, 8).padding(.vertical, 3)
          .background(
            item.available ? NativePalette.code : NativePalette.surface.opacity(0.6),
            in: Capsule())
      }
    }.padding(.top, 2)
  }

  // MARK: - Wording

  private func detailLine(_ parts: [String]) -> String {
    parts.filter { !$0.isEmpty }.joined(separator: " · ")
  }

  private func nodeDetail(_ node: DeviceNode) -> [String] {
    var parts: [String] = []
    if let platform = platformLabel(node.platform) { parts.append(platform) }
    if node.revoked {
      parts.append(L10n.text("Revoked"))
    } else if !node.enabled {
      parts.append(L10n.text("Disabled"))
    } else if node.online {
      parts.append(L10n.text("Online"))
    } else {
      parts.append(L10n.text("Offline"))
      parts.append(lastActive(node.lastSeenAt))
    }
    if node.queuedCount > 0 {
      parts.append(
        node.queuedCount == 1
          ? L10n.text("1 task queued") : L10n.text("\(node.queuedCount) tasks queued"))
    }
    switch node.messages {
    case "ready": parts.append(L10n.text("Messages on"))
    case "needs_permission": parts.append(L10n.text("Messages needs permission"))
    case "off": parts.append(L10n.text("Messages off"))
    default: break
    }
    if let version = node.appVersion { parts.append("v\(version)") }
    return parts
  }

  private func clientDetail(_ client: DeviceClient) -> [String] {
    var parts: [String] = []
    if let platform = platformLabel(client.platform) { parts.append(platform) }
    if client.online {
      parts.append(L10n.text("Online"))
      if client.isCurrent { parts.append(L10n.text("Viewing now")) }
    } else {
      parts.append(L10n.text("Offline"))
      parts.append(lastActive(client.lastSeenAt))
    }
    if client.isCurrent && !client.online { parts.append(L10n.text("This device")) }
    return parts
  }

  private func mismatchText(_ mismatch: DeviceMismatch) -> String {
    let capability = capabilityLabel(mismatch.missingCapability, shellKind: nil)
    if mismatch.humanLabel.isEmpty {
      return L10n.text(
        "A task was held back because “\(mismatch.machineLabel)” doesn't have \(capability).")
    }
    return L10n.text(
      "The task “\(mismatch.humanLabel)” was held back because “\(mismatch.machineLabel)” doesn't have \(capability).")
  }

  private func capabilityLabel(_ key: String, shellKind: String?) -> String {
    switch key {
    case "shell": shellKind == "powershell" ? "PowerShell" : "Shell"
    case "files": L10n.text("Files")
    case "browser": L10n.text("Browser")
    case "desktopControl": L10n.text("Desktop control")
    case "imessage": "iMessage"
    case "contacts": L10n.text("Contacts")
    case "chromeImport": L10n.text("Chrome import")
    default: key
    }
  }

  private func platformLabel(_ platform: String?) -> String? {
    switch platform {
    case "darwin", "macos": "macOS"
    case "win32", "windows": "Windows"
    case "linux": "Linux"
    case "ios": "iOS"
    case "android": "Android"
    case "web": "Web"
    case "server": nil
    case nil, "unknown": nil
    case .some(let other): other
    }
  }

  private func nodeSymbol(_ node: DeviceNode) -> String {
    switch node.platform {
    case "win32": "pc"
    case "linux": "terminal"
    default: "laptopcomputer"
    }
  }

  private func clientSymbol(_ client: DeviceClient) -> String {
    switch client.platform {
    case "ios", "android": "iphone"
    case "web": "globe"
    default: "desktopcomputer"
    }
  }

  private func lastActive(_ value: String?) -> String {
    guard let value, let date = Self.parseDate(value) else {
      return L10n.text("No activity yet")
    }
    let formatter = RelativeDateTimeFormatter()
    formatter.locale = AppLanguage.current.formattingLocale
    return L10n.text("Last active \(formatter.localizedString(for: date, relativeTo: Date()))")
  }

  private static func parseDate(_ value: String) -> Date? {
    let parser = ISO8601DateFormatter()
    parser.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return parser.date(from: value) ?? ISO8601DateFormatter().date(from: value)
  }

  // MARK: - Data

  private func load() async {
    do {
      state = Devices.parse(try await store.request(Devices.path))
      loadFailed = false
      failure = nil
    } catch is CancellationError {
    } catch {
      if state == nil { loadFailed = true } else { failure = UserFacingError.message(error) }
    }
  }

  private func act(_ path: String, method: String, body: JSON? = nil) {
    guard !busy else { return }
    busy = true
    failure = nil
    Task {
      defer { busy = false }
      do {
        _ = try await store.request(path, method: method, body: body)
        await load()
      } catch is CancellationError {
      } catch {
        failure = UserFacingError.message(error)
      }
    }
  }
}

/// Lays capability chips left to right, wrapping to the next line when full.
private struct DeviceChipFlow: Layout {
  var spacing: CGFloat = 6

  func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout Void) -> CGSize {
    let width = proposal.width ?? .infinity
    var x: CGFloat = 0
    var y: CGFloat = 0
    var lineHeight: CGFloat = 0
    for subview in subviews {
      let size = subview.sizeThatFits(.unspecified)
      if x > 0, x + size.width > width {
        x = 0
        y += lineHeight + spacing
        lineHeight = 0
      }
      x += size.width + spacing
      lineHeight = max(lineHeight, size.height)
    }
    return CGSize(
      width: width == .infinity ? x : width,
      height: subviews.isEmpty ? 0 : y + lineHeight)
  }

  func placeSubviews(
    in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout Void
  ) {
    var x = bounds.minX
    var y = bounds.minY
    var lineHeight: CGFloat = 0
    for subview in subviews {
      let size = subview.sizeThatFits(.unspecified)
      if x > bounds.minX, x + size.width > bounds.maxX {
        x = bounds.minX
        y += lineHeight + spacing
        lineHeight = 0
      }
      subview.place(at: CGPoint(x: x, y: y), proposal: ProposedViewSize(size))
      x += size.width + spacing
      lineHeight = max(lineHeight, size.height)
    }
  }
}
