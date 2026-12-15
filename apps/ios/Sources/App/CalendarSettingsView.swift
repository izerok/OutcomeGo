import SwiftUI

/// A created or rotated secret, kept in memory only and cleared as soon as its sheet closes.
private enum CalendarSecret: Identifiable {
  case subscription(CreatedCalendarSubscription)
  case account(CreatedCalendarSyncAccount)
  var id: String {
    switch self {
    case .subscription(let value): "subscription-\(value.id)"
    case .account(let value): "account-\(value.id)"
    }
  }
}

/// How a calendar app connects: a read-only ICS link, or a CalDAV account that can write changes back.
private enum CalendarCreation: Hashable {
  case subscription, account
}

private struct CalendarDraft {
  var mode: CalendarCreation
  var name: String
  var kinds: [String]
  var includeLinks: Bool
  var includeTasks: Bool
  var writable: Bool
}

/// Subscription links and CalDAV sync accounts in one list (specs/004.13 design §3.6). Reached only when the server offers calendars.
struct CalendarSettingsView: View {
  @Environment(AppStore.self) private var store
  @State private var state: CalendarSettingsState?
  @State private var loadFailed = false
  @State private var creating = false
  @State private var secret: CalendarSecret?
  @State private var busy = false
  @State private var error: String?
  @State private var confirmation: Confirmation?

  private struct Confirmation: Identifiable {
    let id = UUID()
    let message: LocalizedStringKey
    let action: () async -> Void
  }

  var body: some View {
    NativeList {
      if let state {
        Section {
          ForEach(state.connections) { connection in entry(connection) }
          Button("New connection") { error = nil; creating = true }
            .accessibilityIdentifier("calendar-new-connection")
        } header: {
          Text("Calendar connections")
        } footer: {
          if state.syncAccounts != nil {
            Text("Add a read-only link or a CalDAV account to a calendar app. Google Calendar cannot add CalDAV accounts.")
          } else {
            Text("Subscribe from Apple Calendar, Google Calendar or Outlook. Changes made there do not come back.")
          }
        }
        if let error {
          Section { Text(error).foregroundStyle(NativePalette.destructive) }
        }
      } else if loadFailed {
        Section {
          Text("Could not load calendar settings.").foregroundStyle(NativePalette.destructive)
          Button("Try again") { Task { await load() } }
        }
      } else {
        Section { ProgressView("Loading…") }
      }
    }
    .navigationTitle("Calendar")
    .navigationBarTitleDisplayMode(.inline)
    .task { await load() }
    .sheet(isPresented: $creating) {
      CalendarCreateSheet(canSync: state?.syncAccounts != nil, busy: busy, error: error) { draft in
        await create(draft)
      }
    }
    .sheet(item: $secret) { shown in
      CalendarSecretSheet(secret: shown) { secret = nil }
    }
    .confirmationDialog(
      Text(confirmation?.message ?? ""), isPresented: Binding(
        get: { confirmation != nil }, set: { if !$0 { confirmation = nil } }),
      titleVisibility: .visible
    ) {
      Button("Confirm", role: .destructive) {
        let action = confirmation?.action
        confirmation = nil
        if let action { Task { await action() } }
      }
    }
  }

  private func entry(_ connection: CalendarConnection) -> some View {
    VStack(alignment: .leading, spacing: 4) {
      HStack(spacing: 8) {
        Text(connection.name).font(.body)
        Text(verbatim: Self.typeLabel(connection)).font(.caption2).foregroundStyle(NativePalette.muted)
      }
      Text(connection.kinds.map(Self.kindLabel).joined(separator: ", ")).font(.footnote).foregroundStyle(NativePalette.muted)
      HStack(spacing: 16) {
        Button("Rotate") { ask(Self.rotateMessage(connection)) { await rotate(connection) } }.disabled(busy)
        Button("Revoke", role: .destructive) { ask(Self.revokeMessage(connection)) { await revoke(connection) } }.disabled(busy)
      }.buttonStyle(.borderless).font(.footnote)
      if case .account(let account) = connection {
        Toggle("Allow changes from the calendar app", isOn: Binding(
          get: { account.writable },
          set: { writable in Task { await setWritable(account, writable) } }))
          .tint(NativePalette.toggle).disabled(busy)
      }
    }
  }

  private static func typeLabel(_ connection: CalendarConnection) -> String {
    switch connection {
    case .subscription: "ICS"
    case .account: "CalDAV"
    }
  }

  private static func rotateMessage(_ connection: CalendarConnection) -> LocalizedStringKey {
    switch connection {
    case .subscription: "Rotate this subscription? The old address will stop working."
    case .account: "Rotate this account? The old password will stop working."
    }
  }

  private static func revokeMessage(_ connection: CalendarConnection) -> LocalizedStringKey {
    switch connection {
    case .subscription: "Revoke this subscription?"
    case .account: "Revoke this account? Calendar apps using it will stop syncing."
    }
  }

  static func kindLabel(_ kind: String) -> String {
    switch kind {
    case "goal_due": L10n.text("Goal deadlines")
    case "human_task": L10n.text("Human tasks")
    case "work_item": L10n.text("Bot tasks")
    case "todo": L10n.text("To-dos")
    case "follow_up": L10n.text("Follow-ups")
    case "routine_run": L10n.text("Routines")
    case "scheduled_once": L10n.text("Upcoming work")
    default: kind
    }
  }

  private func ask(_ message: LocalizedStringKey, _ action: @escaping () async -> Void) {
    confirmation = Confirmation(message: message, action: action)
  }

  /// Runs one change; on failure the message is kept for the open sheet or the page.
  private func perform(_ work: () async throws -> Void) async {
    guard !busy else { return }
    busy = true
    error = nil
    defer { busy = false }
    do { try await work() } catch {
      if !Task.isCancelled { self.error = error.localizedDescription }
    }
  }

  private func load() async {
    loadFailed = false
    do {
      let loaded = try await CalendarSettings.load { try await store.request($0) }
      state = loaded
    } catch {
      if !Task.isCancelled { loadFailed = true }
    }
  }

  private func create(_ draft: CalendarDraft) async {
    await perform {
      switch draft.mode {
      case .subscription:
        let body = try JSON.encode(NewCalendarSubscription(name: draft.name, kinds: draft.kinds, includeLinks: draft.includeLinks))
        secret = .subscription(try await store.request(CalendarSettings.feedsPath, method: "POST", body: body).decode(CreatedCalendarSubscription.self))
      case .account:
        let body = try JSON.encode(
          NewCalendarSyncAccount(
            name: draft.name, kinds: draft.kinds, includeTasks: draft.includeTasks, writable: draft.writable,
            includeLinks: draft.includeLinks))
        secret = .account(try await store.request(CalendarSettings.syncAccountsPath, method: "POST", body: body).decode(CreatedCalendarSyncAccount.self))
      }
      creating = false
      await load()
    }
  }

  private func rotate(_ connection: CalendarConnection) async {
    await perform {
      switch connection {
      case .subscription(let subscription):
        let path = CalendarSettings.path(CalendarSettings.feedsPath, subscription.id, "/rotate")
        secret = .subscription(try await store.request(path, method: "POST").decode(CreatedCalendarSubscription.self))
      case .account(let account):
        let path = CalendarSettings.path(CalendarSettings.syncAccountsPath, account.id, "/rotate")
        secret = .account(try await store.request(path, method: "POST").decode(CreatedCalendarSyncAccount.self))
      }
      await load()
    }
  }

  private func revoke(_ connection: CalendarConnection) async {
    await perform {
      let path: String
      switch connection {
      case .subscription(let subscription): path = CalendarSettings.path(CalendarSettings.feedsPath, subscription.id)
      case .account(let account): path = CalendarSettings.path(CalendarSettings.syncAccountsPath, account.id)
      }
      _ = try await store.request(path, method: "DELETE")
      await load()
    }
  }

  private func setWritable(_ account: CalendarSyncAccount, _ writable: Bool) async {
    await perform {
      _ = try await store.request(
        CalendarSettings.path(CalendarSettings.syncAccountsPath, account.id), method: "PATCH",
        body: .object(["writable": .bool(writable)]))
      await load()
    }
  }
}

private struct CalendarCreateSheet: View {
  /// Sync accounts exist only on a server that supports them; without them the sheet creates a subscription link.
  let canSync: Bool
  let busy: Bool
  let error: String?
  let onCreate: (CalendarDraft) async -> Void
  @Environment(\.dismiss) private var dismiss
  @State private var mode = CalendarCreation.subscription
  @State private var name = ""
  @State private var kinds = Set(CalendarSettings.itemKinds)
  @State private var includeLinks = false
  @State private var includeTasks = false
  @State private var writable = false

  private var trimmedName: String { name.trimmingCharacters(in: .whitespacesAndNewlines) }

  var body: some View {
    NavigationStack {
      NativeForm {
        Section {
          TextField("Name, for example iPhone", text: $name).accessibilityIdentifier("calendar-name")
        }
        if canSync {
          Section {
            Picker("Connection type", selection: $mode) {
              Text("Subscription link (ICS)").tag(CalendarCreation.subscription)
              Text("Sync account (CalDAV)").tag(CalendarCreation.account)
            }
            .pickerStyle(.inline).labelsHidden()
            .accessibilityIdentifier("calendar-connection-type")
          } header: {
            Text("Connection type")
          } footer: {
            if mode == .account {
              Text("Changes can be written back. Works with Apple Calendar, Thunderbird and DAVx5. Google Calendar cannot add it.")
            } else {
              Text("Read-only. Works with Apple Calendar, Google Calendar and Outlook.")
            }
          }
        }
        Section {
          ForEach(CalendarSettings.itemKinds, id: \.self) { kind in
            Toggle(CalendarSettingsView.kindLabel(kind), isOn: Binding(
              get: { kinds.contains(kind) },
              set: { if $0 { kinds.insert(kind) } else { kinds.remove(kind) } })).tint(NativePalette.toggle)
          }
        }
        Section {
          Toggle("Include OutcomeGo links", isOn: $includeLinks).tint(NativePalette.toggle)
          if mode == .account {
            Toggle("Also publish a task list", isOn: $includeTasks).tint(NativePalette.toggle)
            Toggle("Allow changes from the calendar app", isOn: $writable).tint(NativePalette.toggle)
          }
        } footer: {
          if mode == .account && writable {
            Text("The calendar app can move and rename your to-dos and upcoming work, move deadlines, create new to-dos, and delete or complete them. Bot tasks only move before they start. Repeating events and invitations are refused.")
          }
        }
        if let error {
          Section { Text(error).foregroundStyle(NativePalette.destructive) }
        }
        Section {
          Button("Create") {
            let draft = CalendarDraft(
              mode: canSync ? mode : .subscription, name: trimmedName,
              kinds: CalendarSettings.itemKinds.filter { kinds.contains($0) },
              includeLinks: includeLinks, includeTasks: includeTasks, writable: writable)
            Task { await onCreate(draft) }
          }
          .disabled(busy || trimmedName.isEmpty || kinds.isEmpty)
          .accessibilityIdentifier("calendar-create")
        }
      }
      .navigationTitle("New connection")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() }.disabled(busy) }
      }
    }
  }
}

private struct CalendarSecretSheet: View {
  let secret: CalendarSecret
  let onDone: () -> Void
  @Environment(\.openURL) private var openURL
  @Environment(\.scenePhase) private var scenePhase

  var body: some View {
    NavigationStack {
      NativeForm {
        switch secret {
        case .subscription(let created):
          Section {
            field("Address", created.url, sensitive: true)
          } header: {
            Text(created.name)
          } footer: {
            Text("Save this address now. It will not be shown again.")
          }
          Section {
            if let webcal = CalendarSettings.webcalURL(created.url) {
              Button("Add to Calendar") { openURL(webcal) }.accessibilityIdentifier("calendar-add-subscription")
            }
            ShareLink(item: CalendarSettings.shareText(name: created.name, address: created.url)) {
              Text("Share address")
            }
          }
        case .account(let created):
          Section {
            field("Address", created.serverUrl, sensitive: false)
            field("User", created.username, sensitive: false)
            field("Password", created.password, sensitive: true)
          } header: {
            Text(created.name)
          } footer: {
            Text("Save these now. The password will not be shown again.")
          }
          ForEach(CalendarSettings.addressNotices(address: created.serverUrl, insecureTransport: created.insecureTransport), id: \.self) { notice in
            Section {
              switch notice {
              case .insecure:
                Text("This address uses plain http, so the password can be read on the network. Use https before adding it to a calendar app.")
              case .localOnly:
                Text("This address only works on this device. Set the public address of the server to use it from a calendar app.")
              }
            }.foregroundStyle(NativePalette.destructive)
          }
          Section {
            Text("Open Settings, then Calendar, then Accounts, then Add Account, then Other, then Add CalDAV Account. Enter the address, user and password above.")
            ShareLink(item: CalendarSettings.shareText(name: created.name, address: created.serverUrl, username: created.username)) {
              Text("Share address")
            }
          } header: {
            Text("Add to Apple Calendar")
          }
        }
        Section { Button("Done", action: onDone).accessibilityIdentifier("calendar-secret-done") }
      }
      .navigationTitle("Calendar")
      .navigationBarTitleDisplayMode(.inline)
      // A secret never stays on screen once the app is no longer in front.
      .onChange(of: scenePhase) { _, phase in if phase != .active { onDone() } }
    }
    .interactiveDismissDisabled()
  }

  private func field(_ title: LocalizedStringKey, _ value: String, sensitive: Bool) -> some View {
    HStack {
      VStack(alignment: .leading, spacing: 2) {
        Text(title).font(.footnote).foregroundStyle(NativePalette.muted)
        Text(verbatim: value).textSelection(.enabled)
      }
      Spacer()
      Button("Copy") {
        // A secret is copied for this device only and expires, so it does not linger in Universal Clipboard.
        UIPasteboard.general.setItems(
          [[UIPasteboard.typeAutomatic: value]],
          options: sensitive ? [.localOnly: true, .expirationDate: Date().addingTimeInterval(120)] : [:])
      }.buttonStyle(.borderless)
    }
  }
}
