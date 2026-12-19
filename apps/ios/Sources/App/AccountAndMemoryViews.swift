import SwiftUI

struct AccountConnectionView: View {
  @Environment(AppStore.self) private var store
  @Environment(\.dismiss) private var dismiss
  @State private var renaming: SavedServer?
  @State private var renameText = ""
  @State private var removing: SavedServer?
  var body: some View {
    NativeForm {
      Section("Account") {
        LabeledContent("Name", value: store.accountDisplayName)
          .accessibilityIdentifier("account-name")
      }
      Section("Connection") {
        LabeledContent("Space", value: store.activeSpaceBadgeText)
          .accessibilityIdentifier("account-space")
        LabeledContent("Server", value: store.accountServer)
          .textSelection(.enabled).accessibilityIdentifier("account-server")
        let connectionText =
          store.isEnterprisePausedOffline
          ? "已安全暂停"
          : (store.online ? L10n.text("Connected") : L10n.text("Offline"))
        LabeledContent("Connection", value: connectionText)
          .accessibilityElement(children: .ignore).accessibilityLabel("Connection")
          .accessibilityValue(connectionText).accessibilityIdentifier(
            "account-connection-status")
      }
      Section("切换空间") {
        let others = store.savedPartitions.filter { $0.partitionHash != store.activePartitionHash }
        ForEach(others, id: \.partitionHash) { saved in
          Button {
            store.switchToPartition(saved)
          } label: {
            VStack(alignment: .leading, spacing: 2) {
              Text(saved.spaceDisplayLabel).foregroundStyle(NativePalette.text)
              Text("\(saved.displayName) · \(ServerAddressText.authority(saved.server))")
                .font(.caption)
                .foregroundStyle(NativePalette.muted)
            }
          }
          .disabled(store.switchingSpace)
        }
        Button(store.isEnterpriseSpace ? "切换到个人服务器" : "连接到企业空间") {
          store.switchToAnotherSpace(connectToEnterprise: !store.isEnterpriseSpace)
        }
        .accessibilityIdentifier("switch-space-button")
      }
      Section {
        ForEach(store.savedServers) { entry in
          serverRow(entry)
        }
        Button {
          NativeHaptics.play(.light, source: "settings.add-server")
          dismiss()
          store.beginAddServer()
        } label: {
          Label("Add server", systemImage: "plus")
        }.disabled(store.connecting).accessibilityIdentifier("add-server")
      } header: {
        Text("Servers")
      } footer: {
        Text("Tap a saved server to switch. Your sign-in is kept on this iPhone for each server.")
      }
      Section {
        Button("Re-auth", role: .destructive) {
          NativeHaptics.play(.light, source: "settings.re-auth")
          store.beginReauthentication()
        }.disabled(store.connecting)
          .foregroundStyle(NativePalette.destructive).accessibilityIdentifier("re-auth")
      } footer: {
        Text("Clear all local data, then sign in again or change your server.")
      }
      Section("About") {
        LabeledContent(
          "Version",
          value: Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "")
        LabeledContent("System", value: "iOS " + UIDevice.current.systemVersion)
        Button("Copy version info", systemImage: "doc.on.doc") {
          UIPasteboard.general.string =
            "OutcomeGo \(Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "")\niOS \(UIDevice.current.systemVersion)"
        }
      }
    }.navigationTitle("Account").navigationBarTitleDisplayMode(.inline)
      .alert(
        "Rename server", isPresented: Binding(
          get: { renaming != nil }, set: { if !$0 { renaming = nil } })
      ) {
        TextField("Name", text: $renameText)
        Button("Cancel", role: .cancel) { renaming = nil }
        Button("Save") {
          if let renaming { store.renameServer(renaming, name: renameText) }
          renaming = nil
        }
      }
      .confirmationDialog(
        "Remove this saved server?",
        isPresented: Binding(
          get: { removing != nil }, set: { if !$0 { removing = nil } }),
        titleVisibility: .visible
      ) {
        Button("Remove server", role: .destructive) {
          if let removing { store.removeServer(removing) }
          removing = nil
        }
        Button("Cancel", role: .cancel) { removing = nil }
      } message: {
        Text("Its saved sign-in and cached data will be removed from this iPhone.")
      }
  }

  @ViewBuilder private func serverRow(_ entry: SavedServer) -> some View {
    let isCurrent = entry.id == store.currentServerID
    let expired = entry.mode == "required" && entry.token == nil
    Button {
      guard !isCurrent else { return }
      NativeHaptics.play(.light, source: "settings.switch-server")
      if expired {
        dismiss()
        store.beginServerReauthentication(entry)
      } else {
        Task { await store.switchServer(entry) }
      }
    } label: {
      HStack(spacing: 10) {
        Image(systemName: isCurrent ? "checkmark.circle.fill" : "server.rack")
          .foregroundStyle(isCurrent ? NativePalette.toggle : NativePalette.muted)
        VStack(alignment: .leading, spacing: 2) {
          Text(entry.name).font(.body).foregroundStyle(NativePalette.text)
          Text(entry.server).font(.system(size: 13)).foregroundStyle(NativePalette.muted)
            .lineLimit(1).truncationMode(.middle)
          if isCurrent {
            Text("Current server").font(.system(size: 13)).foregroundStyle(NativePalette.muted)
          } else if expired {
            Text("Sign-in expired — tap to sign in again")
              .font(.system(size: 13)).foregroundStyle(NativePalette.destructive)
          } else if !entry.username.isEmpty {
            Text(entry.username).font(.system(size: 13)).foregroundStyle(NativePalette.muted)
          }
        }
        Spacer()
        if store.connecting && !isCurrent {
          ProgressView()
        }
      }.contentShape(Rectangle())
    }.buttonStyle(.plain)
      .disabled(store.connecting)
      .accessibilityIdentifier("saved-server-" + entry.server + "-" + entry.userID)
      .contextMenu {
        Button {
          renameText = entry.name
          renaming = entry
        } label: {
          Label("Rename", systemImage: "pencil")
        }
        if !isCurrent {
          Button(role: .destructive) {
            removing = entry
          } label: {
            Label("Remove server", systemImage: "trash")
          }
        }
      }
  }
}

struct NativePreferencesView: View {
  @Environment(\.openURL) private var openURL
  var body: some View {
    NativeForm {
      Section { NavigationLink("Organize conversations") { SidebarSettingsView() } }
      Section("System preferences") {
        LabeledContent(
          "Language",
          value: Locale.current.localizedString(
            forLanguageCode: Locale.current.language.languageCode?.identifier ?? "en") ?? "System")
        NavigationLink("Timezone") { TimeZoneSettingsView() }
        Button("Open iOS Settings", systemImage: "arrow.up.right") {
          openURL(URL(string: UIApplication.openSettingsURLString)!)
        }
        Text("OutcomeGo follows your iPhone’s language and text size. Your bots use your timezone for routines and their computer’s clock.").font(.footnote)
          .foregroundStyle(NativePalette.muted)
      }
    }.navigationTitle("More preferences").navigationBarTitleDisplayMode(.inline)
  }
}

struct RobotIdentityPicker: View {
  @Binding var icon: String
  @Binding var color: String
  var showsPreview = true
  private let columns = Array(repeating: GridItem(.fixed(44), spacing: 9), count: 6)
  var body: some View {
    VStack(spacing: 20) {
      if showsPreview {
        BotGlyph(color: Color(hex: color), kind: icon, size: 100, mode: .idle).frame(
          maxWidth: .infinity)
      }
      LazyVGrid(columns: columns, spacing: 12) {
        ForEach(RobotShape.allCases, id: \.rawValue) { shape in
          Button {
            if icon != shape.rawValue { NativeHaptics.play(.selection, source: "bot.shape") }
            icon = shape.rawValue
          } label: {
            BotGlyph(color: Color(hex: color), kind: shape.rawValue, size: 38, mode: .idle)
              .padding(3).background(
                icon == shape.rawValue ? NativePalette.selection : .clear,
                in: RoundedRectangle(cornerRadius: 12)
              ).contentShape(Rectangle())
          }.buttonStyle(.plain).accessibilityLabel(shape.rawValue)
            .accessibilityIdentifier("profile-robot-" + shape.rawValue)
            .accessibilityValue(icon == shape.rawValue ? L10n.text("Selected") : "")
            .accessibilityAddTraits(icon == shape.rawValue ? .isSelected : [])
        }
      }
      VStack(spacing: 13) {
        colorRow(Array(RobotArtwork.shared.colors.prefix(6)))
        colorRow(Array(RobotArtwork.shared.colors.suffix(5)))
      }
    }.padding(.vertical, 8)
  }
  private func colorRow(_ values: [String]) -> some View {
    HStack(spacing: 22) {
      ForEach(values, id: \.self) { value in
        Button {
          if color != value { NativeHaptics.play(.selection, source: "bot.color") }
          color = value
        } label: {
          Circle().fill(Color(hex: value)).frame(width: 25, height: 25).padding(3)
            .overlay(
              Circle().stroke(
                color.lowercased() == value.lowercased() ? NativePalette.muted : .clear,
                lineWidth: 2))
        }.buttonStyle(.plain).accessibilityLabel("Color " + value)
      }
    }.frame(maxWidth: .infinity)
  }

}
