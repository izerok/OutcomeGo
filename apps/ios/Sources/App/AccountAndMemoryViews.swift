import SwiftUI

struct AccountConnectionView: View {
  @Environment(AppStore.self) private var store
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
        Button("Re-auth", role: .destructive) {
          NativeHaptics.play(.light, source: "settings.re-auth")
          store.beginReauthentication()
        }.foregroundStyle(NativePalette.destructive).accessibilityIdentifier("re-auth")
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
