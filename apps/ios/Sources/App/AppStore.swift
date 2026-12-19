import AppIntents
import CryptoKit
import Foundation
import Observation

/// A group call in progress: where it is and which bot answers when nobody is named.
struct LiveVoiceGroup: Equatable {
  let channelID: String
  let defaultSpeakerID: String
}

@MainActor @Observable
final class AppStore {
  enum Phase { case starting, signedOut, ready }
  enum AuthStep: String, Hashable { case endpoint, credentials }
  var phase: Phase = .starting
  private(set) var systemScope: String?
  private(set) var systemDiscoveryEnabled = false
  var systemDraft: SystemMessageDraft?
  let botVoiceLaunch = BotVoiceLaunch()
  private var pendingSystemItem: (id: String, draft: String?, attachments: [Asset], record: Bool, createdAt: Date, requestID: UUID)?
  private var systemOpenGeneration = UUID()
  private var systemVoiceRequestID: UUID?
  private var navigationGeneration = UUID()
  var launchComplete = false
  var authPath: [AuthStep] = []
  var authError: String?
  var validatedServer: String?
  /// Default OFF: personal space connects directly to a standalone OutcomeGo Server;
  /// checking this connects to an Enterprise Hub with endpoint validation and capability gating.
  var connectToEnterprise = false
  private(set) var validatedAuthConfig: AuthConfig?
  private(set) var validatedEnterpriseId: String?
  private(set) var validatedEnterpriseName: String?
  private(set) var pendingInviteToken: String?
  struct EnterpriseUpgradeBlock: Equatable, Sendable {
    let server: String
    let enterpriseName: String?
    let result: EnterpriseCompatibilityResult
    let message: String
  }
  private(set) var enterpriseBlock: EnterpriseUpgradeBlock?
  private(set) var enterpriseConnectionState: EnterpriseConnectionState = .signedOut
  private(set) var enterprisePauseReason: String?
  private(set) var workspaceModelPolicy: WorkspaceModelPolicyView?
  struct PendingEnterpriseInvite: Identifiable, Equatable, Sendable {
    let id = UUID()
    let target: EnterpriseInviteTarget
    let verifiedEnterpriseId: String
    let verifiedEnterpriseName: String
    let authConfig: AuthConfig
    let hubRelease: ServerRelease?
  }
  var pendingEnterpriseInvite: PendingEnterpriseInvite?
  /// "✓ Found OutcomeGo {version}" on the server screen, shown before it moves on.
  struct FoundServer: Equatable { var version: String?; var enterpriseName: String? = nil }
  private(set) var foundServer: FoundServer?
  private var authGeneration = UUID()
  private var pendingDeepLink: URL?
  private var pendingOutcomeNotificationScope: String?
  var outcomeNavigation: OutcomeLinkTarget?
  var requiresAuthentication: Bool { record?.mode == "required" || isEnterpriseSpace }
  var server = UserDefaults.standard.string(forKey: "server") ?? ""
  var userName = ""
  var accountDisplayName: String { record?.displayName ?? "OutcomeGo owner" }
  var accountServer: String { record?.server ?? server }
  /// Servers this device has signed in to, newest first, for one-tap switching.
  private(set) var savedServers: [SavedServer] = []
  var currentServerID: String? { record.map { $0.server + "\n" + $0.userID } }
  var currentServerName: String {
    savedServers.first { $0.id == currentServerID }?.name
      ?? SavedServer.defaultName(for: accountServer)
  }
  /// True while the sign-in screens are adding/reauthenticating a server on
  /// top of a live session the user can still return to.
  var canReturnToSession: Bool {
    record != nil && api != nil && disk != nil && phase == .signedOut
  }
  /// The saved-server list could not be read (Keychain/decode failure, as
  /// opposed to no list yet). While set, persisting is blocked so a broken
  /// read never overwrites the stored list with a partial one.
  private var savedServersLoadFailed = false
  var activeSpaceKind: SpaceKind {
    if let context = state.bootstrap?.spaceContext { return context.spaceKind }
    if let policy = workspaceModelPolicy { return policy.spaceMode }
    return record?.spaceKind ?? .personal
  }
  var isEnterpriseSpace: Bool { activeSpaceKind == .enterprise }
  /// 017.2 fail-safe: enterprise space always hides model/provider settings even before policy finishes loading.
  var hidesModelSettings: Bool {
    isEnterpriseSpace || workspaceModelPolicy?.hideModelSettings == true
  }
  var activeEnterpriseName: String? {
    let fromBootstrap = state.bootstrap?.spaceContext?.enterpriseName?
      .trimmingCharacters(in: .whitespacesAndNewlines)
    if let fromBootstrap, !fromBootstrap.isEmpty { return fromBootstrap }
    let fromRecord = record?.enterpriseName?.trimmingCharacters(in: .whitespacesAndNewlines)
    if let fromRecord, !fromRecord.isEmpty { return fromRecord }
    return nil
  }
  var activePolicyState: EnterprisePolicyState {
    if enterpriseConnectionState == .enterprisePausedOffline { return .pausedUnverified }
    return state.bootstrap?.spaceContext?.policyState ?? record?.policyState ?? .active
  }
  var isEnterprisePausedOffline: Bool {
    isEnterpriseSpace
      && (enterpriseConnectionState == .enterprisePausedOffline
        || activePolicyState == .pausedUnverified)
  }
  var activeSpaceBadgeText: String {
    if isEnterpriseSpace {
      if let name = activeEnterpriseName { return "企业空间 · \(name)" }
      return "企业空间"
    }
    return "个人空间"
  }
  var activePartitionHash: String {
    if let record { return record.partitionHash }
    return SpacePartitionKey.preAuthBucketHash(
      spaceKind: connectToEnterprise ? .enterprise : .personal,
      serverUrl: server,
      enterpriseId: validatedEnterpriseId
    )
  }
  var savedPartitions: [SessionRecord] {
    testing ? [] : SecureSession.allSessions()
  }
  var state = SavedState()
  private(set) var sidebarPluginsVerified = false
  @ObservationIgnored private var sidebarPluginsRefresh: (id: UUID, epoch: UUID, task: Task<Void, Never>)?
  private var drafts: [String: Draft] = [:]
  private var persistenceTask: Task<Void, Never>?
  private var writer: StateWriter?
  var error: String?
  var online = false
  private(set) var connectionUnavailable = false
  private var connectionCheck: Task<Void, Never>?
  private var connectionCheckID: UUID?
  var checkingConnection: Bool { connectionCheckID != nil }
  private var stateSyncs: Set<UUID> = []
  private var awaitingInitialSync = false
  private var syncUnavailable = false
  var syncingState: Bool { (awaitingInitialSync || !stateSyncs.isEmpty) && !syncUnavailable }
  /// Saved state may lack what happened while the app was in the background:
  /// it is not active yet, or its first sync since becoming active is running.
  var catchingUp: Bool {
    !foreground
      || ((awaitingInitialSync || catchUpSync.map { stateSyncs.contains($0) } == true)
        && !syncUnavailable)
  }
  private var catchUpSync: UUID?
  var connecting = false
  /// Saved-server entry a switch is currently verifying, for its row spinner.
  private(set) var connectingServerID: String?
  var busy: Set<String> = []
  var draftPresses: [String: DraftPress] = [:]
  var draftPressFailures: [String: String] = [:]
  var navigation: [String] = [] {
    didSet {
      navigationGeneration = UUID()
      openingNotification = nil
      if navigation.last != fetchedOpening { fetchedOpening = nil }
      botVoiceLaunch.cancelPending(unless: navigation.last)
    }
  }
  var focusedRoutine: String?
  var focusedMessage: String?
  var focusedNotification: String?
  private(set) var openingNotification: UUID?
  var activeChannel: String? {
    didSet {
      guard let activeChannel, activeChannel != oldValue else { return }
      if fetchedOpening == activeChannel {
        fetchedOpening = nil
      } else {
        catchUpPending.insert(activeChannel)
      }
    }
  }
  private var caughtUpThrough: [String: String] = [:]
  @ObservationIgnored private var catchUpPending: Set<String> = []
  @ObservationIgnored private var fetchedOpening: String?

  func arrivedLive(_ message: Message) -> Bool {
    guard let caughtUp = caughtUpThrough[message.channelId] else { return false }
    return MessageMerge.less(caughtUp, message.sequence)
  }

  private func noteCaughtUp(_ channelID: String) {
    catchUpPending.remove(channelID)
    guard let newest = messages(channelID).last?.sequence else { return }
    if let known = caughtUpThrough[channelID], !MessageMerge.less(known, newest) { return }
    caughtUpThrough[channelID] = newest
  }

  private func showConversation(_ channelID: String, fetched: Bool) {
    fetchedOpening = fetched && activeChannel != channelID && historyWindows[channelID]?.hasLater != true
      ? channelID : nil
    navigation = [channelID]
  }
  var histories: [String: History] = [:]
  private(set) var historyLoadFailures: Set<String> = []
  var historyWindows: [String: HistoryWindow] = [:]
  private var historyOpenings: [String: UUID] = [:]
  var sidebar: JSON {
    get {
      state.sidebar
        ?? .object([
          "version": .number(2), "pinnedIds": .array([]), "unreadIds": .array([]),
          "unassignedCollapsed": .bool(false), "sections": .array([]),
          "sectionByChannel": .object([:]),
          "channelOrderByGroup": .object([:]),
        ])
    }
    set {
      guard state.sidebar != newValue else { return }
      state.sidebar = newValue
      persist()
    }
  }
  private(set) var memoryVersions: [String: String] = [:]
  private(set) var unseenMemoryBots: Set<String> = []
  private(set) var memoryReconnect = 0
  /// Bumped when a product event that can change the activity panel arrives
  /// on the existing event channel (or the channel reconnects), so activity
  /// surfaces refresh from events instead of polling. While `online` is
  /// false they fall back to a 3-second poll.
  private(set) var activityRevision = 0
  private(set) var api: API?
  let mobileNetworkProvider = MobileNetworkProvider()
  private(set) var liveVoiceSession: LiveVoiceSession?
  /// The group call in progress: its channel and the bot that answers when nobody is named.
  private(set) var liveVoiceGroup: LiveVoiceGroup?
  private var disk: DiskStore?
  private var record: SessionRecord?
  private var lifecycle: Task<Void, Never>?
  private var backgroundHistories: Task<Void, Never>?
  private var backgroundHistoryQueue: [String] = []
  /// Newest message sequence each chat's notifications announced. A push can
  /// arrive, or be tapped, before the next bootstrap knows about its message.
  private var notifiedLatest: [String: String] = [:]
  private var unreadIntents: [String: UUID] = [:]
  @ObservationIgnored private var sidebarWrite: (id: UUID, task: Task<JSON?, Error>)?
  @ObservationIgnored private var sidebarVersion: SidebarLayoutVersion?
  @ObservationIgnored private var sidebarKeepsLocalDetails = false
  private var needsIdentityRefresh = false
  @ObservationIgnored private var questionReceiptCaches: [String: QuestionReceiptCache] = [:]
  @ObservationIgnored private var questionReceiptOrder: [String] = []
  private var generation = UUID() {
    didSet {
      sidebarWrite = nil
      sidebarVersion = nil
      sidebarKeepsLocalDetails = false
      questionReceiptCaches.removeAll()
      questionReceiptOrder.removeAll()
      draftPresses.removeAll()
      draftPressFailures.removeAll()
      // Signing out or switching space must not carry one space's stop
      // state (or its trace) into the next.
      stoppingTargets.removeAll()
      stoppedNotices.removeAll()
      for timeout in stoppingTimeouts.values { timeout.cancel() }
      stoppingTimeouts.removeAll()
      memoryVersions.removeAll()
      unseenMemoryBots.removeAll()
      memoryReconnect += 1
    }
  }
  private var sending = false
  private var flushRequested = false
  private(set) var activeSendID: String?
  private(set) var checkingSendID: String?
  /// Presentation-only counts; polling a still-processing send is not a failure.
  private(set) var sendRetryCounts: [String: Int] = [:]
  private var requestedSendIDs: Set<String> = []
  var sendStallTimeout: Duration = .seconds(10)
  var sendOverallTimeout: Duration = .seconds(120)
  private var foreground = true
  private var testing = false
  private let testDirectory: URL = {
    #if targetEnvironment(simulator)
      let args = ProcessInfo.processInfo.arguments
      if args.contains("--ui-testing"), let index = args.firstIndex(of: "--qa-session"),
        args.indices.contains(index + 1), let id = UUID(uuidString: args[index + 1]) {
        return FileManager.default.temporaryDirectory.appendingPathComponent("qa-" + id.uuidString)
      }
    #endif
    return FileManager.default.temporaryDirectory.appendingPathComponent("qa-" + UUID().uuidString)
  }()
  /// First-run setup: undecided until the first fresh bootstrap after connecting.
  enum OnboardingState { case undecided, showing, hidden }
  private(set) var onboarding: OnboardingState = .hidden
  /// The first bot's chat, just created by onboarding. Home shows its row arriving,
  /// then zooms into it; it clears once the greeting has arrived (W8).
  private(set) var landing: String?
  var runtime: RuntimeStatus { RuntimeStatus(state.bootstrap?.runtime ?? .null) }
  var bots: [Bot] { state.bootstrap?.bots ?? [] }
  /// External chats (`external_dm`) are desktop-only; this client never lists or notifies for them.
  var channels: [Channel] { (state.bootstrap?.channels ?? []).filter { $0.kind != "external_dm" } }
  var pins: [String] { sidebar["pinnedIds"].array.map(\.string) }
  func bot(for channel: Channel) -> Bot? { bots.first { $0.dmChannelId == channel.id } }
  func computerBot(for channel: Channel) -> Bot? {
    ConversationComputer.target(
      channel: self.channel(channel.id) ?? channel, bots: bots, messages: messages(channel.id))
  }
  func channel(_ id: String) -> Channel? { channels.first { $0.id == id } }
  func messages(_ id: String) -> [Message] { state.messages[id] ?? [] }
  func questionMessages(_ channelID: String) -> [Message] {
    let latest = state.bootstrap?.latestMessages.filter { $0.channelId == channelID } ?? []
    return QuestionLifecycle.project(questionAwareMerge(messages(channelID), latest, channel: channelID),
      pending: state.outbox.filter { $0.channelId == channelID })
  }
  private func questionAwareMerge(_ existing: [Message], _ incoming: [Message], channel: String,
    observed: [Message] = []) -> [Message] {
    questionReceiptOrder = [channel] + questionReceiptOrder.filter { $0 != channel }
    questionReceiptOrder = Array(questionReceiptOrder.prefix(4))
    questionReceiptCaches = questionReceiptCaches.filter { questionReceiptOrder.contains($0.key) }
    var receipts = questionReceiptCaches[channel] ?? QuestionReceiptCache()
    let result = receipts.merge(existing, incoming, remembering: messages(channel) + observed)
    questionReceiptCaches[channel] = receipts
    return result
  }
  /// The channel's newest known message, for previews. Bootstrap can know a
  /// newer one than a loaded transcript, which receives it with its next page.
  func latestMessage(_ id: String) -> Message? {
    let loaded = messages(id).last
    guard let latest = state.bootstrap?.latestMessages.last(where: { $0.channelId == id }) else {
      return loaded
    }
    guard let loaded else { return latest }
    return MessageMerge.less(loaded.sequence, latest.sequence) ? latest : loaded
  }
  func hasCachedHistory(_ id: String) -> Bool {
    histories[id] != nil || state.loadedHistoryChannels?.contains(id) == true
  }
  /// A saved transcript that lacks the newest message bootstrap or a push announced.
  func transcriptBehind(_ id: String) -> Bool {
    guard hasCachedHistory(id), historyWindows[id]?.hasLater != true else { return false }
    if state.incompleteHistoryChannels?.contains(id) == true { return true }
    let bootstrap = state.bootstrap?.latestMessages.last(where: { $0.channelId == id })?.sequence
    let known = [bootstrap, notifiedLatest[id]].compactMap { $0 }
      .max { MessageMerge.less($0, $1) }
    guard let known else { return false }
    guard let last = messages(id).last?.sequence else { return true }
    return MessageMerge.less(last, known)
  }
  func noteNotified(_ id: String, sequence: String?) {
    guard let sequence, !sequence.isEmpty else { return }
    if let known = notifiedLatest[id], !MessageMerge.less(known, sequence) { return }
    notifiedLatest[id] = sequence
  }
  /// A notification for a chat that is not open, possibly while the app is in
  /// the background: read its newest page now, so opening it from the
  /// notification shows the reply instead of waiting for it.
  func readNotifiedChat(_ id: String, sequence: String?) async {
    noteNotified(id, sequence: sequence)
    guard phase == .ready, let api, id != activeChannel, !busy.contains("history-" + id),
      channel(id) != nil, !hasCachedHistory(id) || transcriptBehind(id)
    else { return }
    let epoch = generation
    busy.insert("history-" + id)
    defer { busy.remove("history-" + id) }
    try? await fetchHistory(id, before: nil, api: api, epoch: epoch)
    // A background push may be followed by suspension before the debounced save.
    if epoch == generation { flushPersistence() }
  }
  func visibleMessages(_ id: String) -> [Message] {
    guard let window = historyWindows[id] else { return messages(id) }
    return messages(id).filter { window.contains($0) }
  }
  func draft(_ id: String) -> Draft { drafts[id] ?? Draft() }
  func activeRuns(_ id: String) -> [Run] {
    (state.bootstrap?.activeRuns ?? []).filter { $0.channelId == id && $0.isActive }
  }

  /// Stop requests in flight, by channel, with the runs each one targets.
  /// The composer disables Stop while a channel is in here, so a second
  /// tap cannot race the first; the entry clears once the targeted runs
  /// leave the snapshot, whatever else is queued or running by then.
  private(set) var stoppingTargets: [String: Set<String>] = [:]
  /// Local "stopped by you" trace per channel. The snapshot's runs carry no
  /// timestamps, so a cancelled run there cannot be told apart from an old
  /// one; this notice is the fallback until the data plane can date it. It
  /// expires when a run other than the stopped ones appears (or after an
  /// hour in the footer), so it never resurfaces behind a later reply.
  struct StoppedNotice {
    var backgroundWorkPending: Bool
    var at: Date
    var targetedRunIds: Set<String>
  }
  private(set) var stoppedNotices: [String: StoppedNotice] = [:]
  @ObservationIgnored private var stoppingTimeouts: [String: Task<Void, Never>] = [:]

  func isStopping(_ channelId: String) -> Bool { stoppingTargets[channelId] != nil }

  /// Stops the generating reply in a direct chat. In a group the user
  /// chose: `current` stops only the member generating now (the queue
  /// behind it relays on), `all` ends the whole round. Queued runs are
  /// left alone either way, and bot-to-bot and external chats cannot be
  /// stopped from here. Failure restores the button and says so; it never
  /// claims a stop that the server did not confirm.
  func stopGeneration(_ channel: Channel, choice: GroupStopChoice = .all) async {
    guard stoppingTargets[channel.id] == nil else { return }
    // The plan names what it stops from the runs visible now: a round
    // stop carries those ids so a newer round is reported stale instead
    // of stopped, and a current-bot stop with nobody generating any more
    // resolves to nothing instead of escalating to the whole round.
    guard
      let plan = StopGeneration.plan(
        channelKind: channel.kind, channelId: channel.id, choice: choice,
        activeRuns: activeRuns(channel.id))
    else { return }
    let targeted = plan.targetedRunIds
    let path = plan.path
    let body = plan.body
    let epoch = generation
    stoppingTargets[channel.id] = targeted
    stoppedNotices[channel.id] = nil
    // If the snapshot never drops the targeted runs, do not wedge the
    // button forever: the stop is idempotent, so re-enabling after a wait
    // is safe. The request itself times out well before this.
    stoppingTimeouts[channel.id]?.cancel()
    stoppingTimeouts[channel.id] = Task { [weak self] in
      try? await Task.sleep(for: .seconds(30))
      guard !Task.isCancelled, let self, self.stoppingTargets[channel.id] == targeted else {
        return
      }
      self.stoppingTargets[channel.id] = nil
      self.stoppingTimeouts[channel.id] = nil
    }
    do {
      // A hung request must not wedge Stop: bound it, and let the failure
      // path below restore the button.
      let response = try await request(path, method: "POST", body: body, timeout: 15)
      let landed =
        plan.isRoundStop
        ? StopGeneration.shouldRecordNotice(roundStopResponse: response)
        : StopGeneration.shouldRecordNotice(cancelResponse: response)
      // A sign-out or space switch while the request was in flight
      // cleared this stop; its result must not land in the new session.
      guard generation == epoch else { return }
      if landed {
        stoppedNotices[channel.id] = StoppedNotice(
          backgroundWorkPending: StopGeneration.backgroundWorkPending(in: response),
          at: Date(), targetedRunIds: targeted)
        reconcileStopping(channel.id)
      } else if stoppingTargets[channel.id] == targeted {
        // Nothing was stopped on the user's behalf (stale round, or the
        // run had already finished): unlock at once so a fresh tap can
        // target whatever is running now, instead of waiting for runs
        // this stop never owned to leave the snapshot.
        stoppingTargets[channel.id] = nil
        stoppingTimeouts[channel.id]?.cancel()
        stoppingTimeouts[channel.id] = nil
      }
    } catch {
      guard generation == epoch else { return }
      if stoppingTargets[channel.id] == targeted {
        stoppingTargets[channel.id] = nil
        stoppingTimeouts[channel.id]?.cancel()
        stoppingTimeouts[channel.id] = nil
      }
      if error is CancellationError { return }
      NativeHaptics.failure(error, source: "composer.stop")
      self.error = L10n.text(
        "Couldn't stop the reply. It may still be running — try again.")
    }
  }

  /// Called as snapshots land (and when a chat opens): the stop unlocks
  /// once its targeted runs are gone, even if a queued or fresh run is
  /// already active, and any such other run supersedes the stop's trace.
  func reconcileStopping(_ channelId: String) {
    let activeRunIds = Set(activeRuns(channelId).map(\.id))
    if let targeted = stoppingTargets[channelId],
      StopGeneration.stopSettled(targetedRunIds: targeted, activeRunIds: activeRunIds)
    {
      stoppingTargets[channelId] = nil
      stoppingTimeouts[channelId]?.cancel()
      stoppingTimeouts[channelId] = nil
    }
    if let notice = stoppedNotices[channelId],
      StopGeneration.noticeSuperseded(
        targetedRunIds: notice.targetedRunIds, activeRunIds: activeRunIds)
    {
      stoppedNotices[channelId] = nil
    }
  }
  func start() async {
    SystemDiscovery.shared.clear()
    #if DEBUG
      let args = ProcessInfo.processInfo.arguments
      #if targetEnvironment(simulator)
        // SpringBoard cold launches do not preserve XCTest launch arguments.
        // Restore only a one-use, credential-free loopback fixture session.
        let qaSession = UserDefaults.standard.data(forKey: "qa-native-push-cold-session")
        UserDefaults.standard.removeObject(forKey: "qa-native-push-cold-session")
        if !args.contains("--ui-testing"), let qaSession,
          let saved = try? JSONDecoder().decode(SessionRecord.self, from: qaSession),
          saved.token == nil, saved.mode == "disabled",
          ["127.0.0.1", "localhost"].contains(URL(string: saved.server)?.host ?? "")
        {
          testing = true
          do {
            try activate(saved)
            await refresh()
            startEvents()
            await routePendingDeepLink()
          } catch {
            phase = .signedOut
            authError = UserFacingError.message(error)
          }
          return
        }
      #endif
      testing = args.contains("--ui-testing")
      #if targetEnvironment(simulator)
        if testing, args.contains("--qa-interrupted-reset") {
          UserDefaults.standard.set(true, forKey: LocalDataReset.pendingKey)
        }
      #endif
      if let index = args.firstIndex(of: "--server"), args.indices.contains(index + 1) {
        server = args[index + 1]
      }
      if let index = args.firstIndex(of: "--appearance"), args.indices.contains(index + 1), testing
      {
        UserDefaults.standard.set(args[index + 1], forKey: "appearance")
      }
      if testing, args.contains("--haptic-audit"), let index = args.firstIndex(of: "--haptics"),
        args.indices.contains(index + 1)
      {
        UserDefaults.standard.set(args[index + 1] == "on", forKey: "haptics")
      }
      if testing {
        phase = .signedOut
        if !args.contains("--show-login"), !server.isEmpty {
          await connect(username: "", password: "")
        }
        if let index = args.firstIndex(of: "--open-channel"), args.indices.contains(index + 1) {
          let channelID = args[index + 1]
          if let draftIndex = args.firstIndex(of: "--visual-draft"),
            args.indices.contains(draftIndex + 1)
          {
            var value = Draft()
            value.text = args[draftIndex + 1]
            saveDraft(value, channel: channelID)
          }
          // XCTest's launch transport can truncate literal newline arguments.
          if let draftIndex = args.firstIndex(of: "--visual-draft-base64"),
            args.indices.contains(draftIndex + 1),
            let data = Data(base64Encoded: args[draftIndex + 1]),
            let text = String(data: data, encoding: .utf8)
          {
            var value = Draft()
            value.text = text
            saveDraft(value, channel: channelID)
          }
          navigation = [channelID]
        }
        return
      }
    #endif
    do {
      if UserDefaults.standard.bool(forKey: LocalDataReset.pendingKey) {
        beginReauthentication()
        return
      }
      server = UserDefaults.standard.string(forKey: "server") ?? server
      loadSavedServers()
      guard let saved = try SecureSession.read() else {
        phase = .signedOut
        return
      }
      migrateSavedServer(for: saved)
      if saved.needsSignIn {
        // Retained entry whose sign-in expired: prefill re-login for that space.
        routeToPrefilledSignIn(
          saved,
          message: L10n.text(
            "Your saved sign-in for that space expired. Sign in again to continue.")
        )
        return
      }
      // Restore the established account and its disk cache before doing any
      // networking. Slow identity/bootstrap/settings requests and outbox retries
      // must not trap the user behind the launch robot or hide Re-auth.
      try activate(saved)
      needsIdentityRefresh = true
      startEvents()
      await routePendingDeepLink()
    } catch {
      phase = .signedOut
      authError = UserFacingError.message(error)
    }
  }
  func cancelAuthentication() {
    authGeneration = UUID()
    connecting = false
    connectingServerID = nil
    foundServer = nil
    clearAuthenticationError()
  }
  /// The username that last signed in to this space partition on this iPhone, to prefill sign-in.
  func lastUsername(for server: String) -> String {
    guard !testing else { return "" }
    let bucket = SpacePartitionKey.preAuthBucketHash(
      spaceKind: connectToEnterprise ? .enterprise : .personal,
      serverUrl: server,
      enterpriseId: validatedEnterpriseId
    )
    if let value = UserDefaults.standard.string(forKey: "last-username:" + bucket), !value.isEmpty {
      return value
    }
    // Personal space keeps read-only fallback for legacy installs before partition bucketing.
    if !connectToEnterprise {
      return UserDefaults.standard.string(forKey: "last-username:" + server) ?? ""
    }
    return ""
  }
  func clearAuthenticationError() {
    authError = UserDefaults.standard.bool(forKey: LocalDataReset.pendingKey)
      ? "Couldn't finish clearing local data. Tap Connect to retry, or restart the app." : nil
  }
  private func loadSavedServers() {
    guard !testing else { return }
    do {
      // nil means no list was ever saved; that is not an error.
      savedServers = try SecureSession.readServers() ?? []
      savedServersLoadFailed = false
    } catch {
      // A Keychain or decode failure must not look like an empty list:
      // keep the stored list untouched (persisting stays blocked) and say so.
      savedServers = []
      savedServersLoadFailed = true
      self.error = UserFacingError.message(error)
    }
  }

  /// Returns whether the list reached Keychain. Failures go to the global
  /// error presenter, not only the sign-in screen, so remove/sign-out/rename
  /// from Settings cannot fail silently.
  @discardableResult
  private func persistSavedServers() -> Bool {
    guard !testing else { return true }
    guard !savedServersLoadFailed else {
      self.error = L10n.text(
        "Your saved servers could not be read, so this change was not saved. Restart the app and try again.")
      return false
    }
    do {
      try SecureSession.saveServers(savedServers)
      return true
    } catch {
      self.error = UserFacingError.message(error)
      return false
    }
  }

  /// A pending Re-auth wipe outranks every saved entry: finish it before any
  /// switch/add/re-authenticate path can resurrect an erased server. Returns
  /// true when a wipe was pending (the caller must not proceed with the
  /// entry it captured); the outcome is surfaced either way.
  private func finishPendingResetBeforeSavedServerAction() -> Bool {
    guard UserDefaults.standard.bool(forKey: LocalDataReset.pendingKey) else { return false }
    do {
      try finishPendingLocalReset()
      authError = nil
    } catch {
      authError = UserFacingError.message(error)
      self.error = authError
    }
    server = ""
    validatedServer = nil
    authPath = [.endpoint]
    phase = .signedOut
    return true
  }

  /// Upgrade path: the pre-multi-server single session becomes list entry one.
  private func migrateSavedServer(for saved: SessionRecord) {
    guard !saved.isEnterprise else { return }
    let id = saved.server + "\n" + saved.userID
    guard !savedServers.contains(where: { $0.id == id }) else { return }
    savedServers = SavedServer.upserting(
      SavedServer(record: saved, username: lastUsername(for: saved.server)),
      into: savedServers)
    persistSavedServers()
  }

  private func rememberServer(_ record: SessionRecord, username: String) {
    guard !testing else { return }
    let known = savedServers.first { $0.id == record.server + "\n" + record.userID }
    savedServers = SavedServer.upserting(
      SavedServer(
        record: record,
        username: username.isEmpty ? (known?.username ?? "") : username),
      into: savedServers)
    persistSavedServers()
  }

  func renameServer(_ entry: SavedServer, name: String) {
    let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty,
      let index = savedServers.firstIndex(where: { $0.id == entry.id })
    else { return }
    savedServers[index].name = trimmed
    persistSavedServers()
  }

  /// Removes the saved entry and its token. The server's scoped disk cache is
  /// erased too, unless it is the live session (sign out first for that).
  func removeServer(_ entry: SavedServer) {
    guard entry.id != currentServerID else { return }
    // Deleting the entry a switch is verifying must not let it land and
    // rememberServer resurrect it.
    if entry.id == connectingServerID { cancelAuthentication() }
    savedServers.removeAll { $0.id == entry.id }
    persistSavedServers()
    guard !testing else { return }
    let scope = SHA256.hash(data: Data((entry.server + "\n" + entry.userID).utf8)).map {
      String(format: "%02x", $0)
    }.joined()
    let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
      .appendingPathComponent("OutcomeGo", isDirectory: true)
    if let store = try? DiskStore(directory: base, scope: scope) {
      try? store.clear()
    }
  }

  /// One-tap switch: verify the saved token against bootstrap before touching
  /// the live session, so a dead token or unreachable server changes nothing.
  func switchServer(_ entry: SavedServer) async {
    // A tap on another server supersedes an in-flight switch: the auth epoch
    // fences the stale attempt, so one unreachable entry can never lock the
    // list while its verification times out.
    guard entry.id != currentServerID else { return }
    if finishPendingResetBeforeSavedServerAction() { return }
    guard entry.mode != "required" || entry.token != nil else {
      beginServerReauthentication(entry)
      return
    }
    connecting = true
    connectingServerID = entry.id
    let epoch = UUID()
    authGeneration = epoch
    defer {
      if authGeneration == epoch {
        connecting = false
        connectingServerID = nil
      }
    }
    do {
      let next = entry.sessionRecord()
      // Short verification budget: an unreachable target fails in seconds,
      // not after the default 35s request timeout twice over.
      let candidate = try API(server: next.server, token: next.token, timeout: 8)
      // Identity check and bootstrap run together; neither waits on the other.
      async let bootstrapFetch = candidate.get(
        "/api/v0/client-bootstrap", as: Bootstrap.self, timeout: 8)
      if entry.mode == "required" {
        // The token must still belong to the account this entry names; a
        // token now issued to someone else must not silently switch identity.
        let session = try await candidate.request("/api/auth/get-session", timeout: 8)
        guard authGeneration == epoch, !Task.isCancelled else { throw CancellationError() }
        if session["session"] == .null {
          throw APIError(L10n.text("Your session expired. Sign in again."), status: 401)
        }
        guard !entry.userID.isEmpty, session["user"]["id"].string == entry.userID else {
          // Not an expiry: keep the token and the live session untouched.
          throw APIError(
            L10n.text(
              "The saved sign-in for \(entry.name) belongs to a different account. Remove it and sign in again."))
        }
      }
      let bootstrap = try await bootstrapFetch
      guard authGeneration == epoch, !Task.isCancelled else { throw CancellationError() }
      try await activateVerified(next, bootstrap: bootstrap, epoch: epoch)
      // Only a switch that actually landed refreshes the entry.
      guard currentServerID == entry.id else { throw CancellationError() }
      rememberServer(next, username: entry.username)
    } catch {
      guard authGeneration == epoch, !UserFacingError.isCancelled(error) else { return }
      if let failure = error as? APIError, [401, 403].contains(failure.status) {
        // The saved token is dead; keep the entry, drop the token, and let
        // the list offer sign-in again with address and username prefilled.
        // A server that turned auth on since this entry was saved (mode
        // "disabled", no token) must become re-authenticatable here, not
        // loop on a dead one-tap switch.
        var persisted = true
        if let index = savedServers.firstIndex(where: { $0.id == entry.id }) {
          savedServers[index].token = nil
          savedServers[index].mode = "required"
          persisted = persistSavedServers()
        }
        let expired = L10n.text(
          "Your saved sign-in for \(entry.name) expired. Sign in again to reconnect.")
        self.error = persisted ? expired : expired + "\n" + (self.error ?? "")
      } else {
        self.error = UserFacingError.message(error)
      }
    }
  }

  /// Opens the existing sign-in flow to add another server. The live session
  /// stays intact until the new connection verifies; the user can go back.
  func beginAddServer() {
    // Bump the auth epoch so an in-flight switch cannot land after this.
    cancelAuthentication()
    if finishPendingResetBeforeSavedServerAction() { return }
    authError = nil
    validatedServer = nil
    server = ""
    authPath = [.endpoint]
    phase = .signedOut
  }

  /// Sign-in again for a saved server whose token expired, prefilled.
  func beginServerReauthentication(_ entry: SavedServer) {
    cancelAuthentication()
    // Never prefill from an entry a pending wipe was meant to erase.
    if finishPendingResetBeforeSavedServerAction() { return }
    authError = nil
    server = entry.server
    validatedServer = entry.server
    if !entry.username.isEmpty, !testing {
      UserDefaults.standard.set(entry.username, forKey: "last-username:" + entry.server)
    }
    authPath = [.endpoint, .credentials]
    phase = .signedOut
  }

  func returnToSession() {
    guard canReturnToSession, let record else { return }
    cancelAuthentication()
    server = record.server
    authPath = []
    authError = nil
    phase = .ready
    // The events loop exits while phase is signedOut; restart it.
    startEvents()
  }

  private func buildEnterpriseBlock(
    server: String,
    enterpriseName: String?,
    result: EnterpriseCompatibilityResult,
    overrideMessage: String? = nil
  ) -> EnterpriseUpgradeBlock {
    let message: String
    if let overrideMessage, !overrideMessage.isEmpty {
      message = overrideMessage
    } else if result.errorCode == .employeeInstanceUnassigned {
      message = "当前企业账号尚未分配专属员工实例，请联系企业管理员分配实例后重试。"
    } else if result.verdict == .enterpriseBlockedClientUpgradeRequired {
      if !result.missingClientCapabilities.isEmpty {
        message = "当前 iOS 客户端缺少企业空间要求的强制安全治理能力，请升级客户端后再连接企业空间。"
      } else {
        message = "当前 iOS 客户端版本低于企业 Hub 要求的最低版本，请升级客户端后再进入企业空间。"
      }
    } else {
      if !result.missingInstanceCapabilities.isEmpty {
        message = "当前企业员工实例缺少强制治理能力，已暂停接入。请联系企业管理员升级员工实例。"
      } else {
        message = "当前企业员工实例版本不满足企业 Hub 兼容要求，请联系企业管理员维护后再试。"
      }
    }
    return EnterpriseUpgradeBlock(
      server: server,
      enterpriseName: enterpriseName,
      result: result,
      message: message
    )
  }

  func leaveEnterpriseBlock() {
    enterpriseBlock = nil
    enterpriseConnectionState = .signedOut
    authError = nil
    if phase == .ready {
      teardownActiveSpace(preserveCredentials: true, targetEnterprise: connectToEnterprise)
    } else {
      authPath = [.endpoint]
    }
  }

  func retryEnterpriseGate() async {
    let targetServer = enterpriseBlock?.server ?? server
    enterpriseBlock = nil
    server = targetServer
    connectToEnterprise = true
    if phase == .ready {
      await retryEnterpriseConnection()
    } else {
      await checkServer(feedback: true)
    }
  }

  func checkServer(feedback: Bool = false) async {
    guard !connecting else { return }
    #if canImport(UIKit)
      if feedback { NativeHaptics.play(.light, source: "auth.submit") }
    #endif
    let epoch = UUID()
    authGeneration = epoch
    connecting = true
    authError = nil
    foundServer = nil
    enterpriseBlock = nil
    enterpriseConnectionState = .probingAndGating
    defer {
      if authGeneration == epoch {
        connecting = false
        foundServer = nil
        if enterpriseBlock == nil && phase == .signedOut {
          enterpriseConnectionState = .signedOut
        }
      }
    }
    do {
      try finishPendingLocalReset()
      let intent: OutcomeGoSpaceIntent = connectToEnterprise ? .enterprise : .personal
      let candidate = try API(server: server, timeout: 10, spaceIntent: intent)
      let config = try await candidate.probeAuthConfig(timeout: 10)
      guard authGeneration == epoch, !Task.isCancelled else { return }
      try validateEnterpriseEndpointIntent(connectToEnterprise: connectToEnterprise, authConfig: config)
      // Show what was found for a moment, then move on. The version is a nicety for personal
      // servers and supplies Hub policy metadata for enterprise hubs.
      let release = try? await candidate.fetchSystemVersion(timeout: 4)
      guard authGeneration == epoch, !Task.isCancelled else { return }
      if connectToEnterprise {
        let compatibility = ServerUpdatePolicy.evaluateEnterprise(
          clientVersion: API.defaultClientVersion,
          employeeInstance: nil,
          hubRequirement: config.compatibility,
          hubRelease: release
        )
        if !compatibility.allowed {
          enterpriseConnectionState = .blocked
          enterpriseBlock = buildEnterpriseBlock(
            server: candidate.baseURL.absoluteString,
            enterpriseName: config.space?.enterpriseName,
            result: compatibility
          )
          return
        }
      }
      foundServer = FoundServer(
        version: release?.releaseVersion,
        enterpriseName: connectToEnterprise ? config.space?.enterpriseName : nil)
      #if canImport(UIKit)
        if feedback { NativeHaptics.play(.success, source: "auth.result") }
      #endif
      try? await Task.sleep(for: .milliseconds(800))
      guard authGeneration == epoch, !Task.isCancelled else { return }
      server = candidate.baseURL.absoluteString
      validatedServer = server
      validatedAuthConfig = config
      validatedEnterpriseId = connectToEnterprise ? config.space?.enterpriseId : nil
      validatedEnterpriseName = connectToEnterprise ? config.space?.enterpriseName : nil
      if config.mode == "required" || connectToEnterprise {
        authPath = [.endpoint, .credentials]
      } else {
        try await completeConnection(
          candidate, authConfig: config, hubRelease: release, username: "", password: "",
          epoch: epoch)
      }
    } catch {
      if authGeneration == epoch, !UserFacingError.isCancelled(error) {
        if let mismatch = error as? EndpointValidationFailure {
          enterpriseConnectionState = .blocked
          authError = mismatch.message
        } else {
          authError = UserFacingError.message(error)
        }
        #if canImport(UIKit)
          if feedback { NativeHaptics.failure(error, source: "auth.result") }
        #endif
      }
    }
  }
  func connect(username: String, password: String, feedback: Bool = false) async {
    guard !connecting else { return }
    #if canImport(UIKit)
      if feedback { NativeHaptics.play(.light, source: "auth.submit") }
    #endif
    connecting = true
    authError = nil
    enterpriseBlock = nil
    let epoch = UUID()
    authGeneration = epoch
    defer { if authGeneration == epoch { connecting = false } }
    do {
      try finishPendingLocalReset()
      let intent: OutcomeGoSpaceIntent = connectToEnterprise ? .enterprise : .personal
      let candidate = try API(server: server, timeout: 10, spaceIntent: intent)
      let config = try await candidate.probeAuthConfig(timeout: 10)
      guard authGeneration == epoch, !Task.isCancelled else { return }
      try validateEnterpriseEndpointIntent(connectToEnterprise: connectToEnterprise, authConfig: config)
      let release = try? await candidate.fetchSystemVersion(timeout: 4)
      guard authGeneration == epoch, !Task.isCancelled else { return }
      if connectToEnterprise {
        let compatibility = ServerUpdatePolicy.evaluateEnterprise(
          clientVersion: API.defaultClientVersion,
          employeeInstance: nil,
          hubRequirement: config.compatibility,
          hubRelease: release
        )
        if !compatibility.allowed {
          enterpriseConnectionState = .blocked
          enterpriseBlock = buildEnterpriseBlock(
            server: candidate.baseURL.absoluteString,
            enterpriseName: config.space?.enterpriseName,
            result: compatibility
          )
          return
        }
      }
      validatedServer = candidate.baseURL.absoluteString
      validatedAuthConfig = config
      validatedEnterpriseId = connectToEnterprise ? config.space?.enterpriseId : nil
      validatedEnterpriseName = connectToEnterprise ? config.space?.enterpriseName : nil
      if (config.mode == "required" || connectToEnterprise),
        username.isEmpty || password.isEmpty
      {
        authPath = [.endpoint, .credentials]
        throw APIError(L10n.text("Enter your OutcomeGo username and password."))
      }
      try await completeConnection(
        candidate, authConfig: config, hubRelease: release, username: username, password: password,
        epoch: epoch)
      #if canImport(UIKit)
        if feedback, authGeneration == epoch, !Task.isCancelled {
          NativeHaptics.play(.success, source: "auth.result")
        }
      #endif
    } catch {
      if authGeneration == epoch, !UserFacingError.isCancelled(error) {
        if let mismatch = error as? EndpointValidationFailure {
          enterpriseConnectionState = .blocked
          authError = mismatch.message
        } else if let apiError = error as? APIError,
          let block = enterpriseBlockFrom(
            apiError,
            server: validatedServer ?? server,
            enterpriseName: validatedEnterpriseName
          )
        {
          enterpriseConnectionState = .blocked
          enterpriseBlock = block
        } else {
          authError = UserFacingError.message(error)
        }
        #if canImport(UIKit)
          if feedback { NativeHaptics.failure(error, source: "auth.result") }
        #endif
      }
    }
  }
  private func enterpriseBlockFrom(
    _ error: APIError, server: String, enterpriseName: String?
  ) -> EnterpriseUpgradeBlock? {
    guard let code = error.enterpriseCode else { return nil }
    let missing = error.details?["missingCapabilities"].array.map(\.string).filter { !$0.isEmpty } ?? []
    switch code {
    case .enterpriseCapabilityMissing, .enterpriseClientUpgradeRequired:
      return buildEnterpriseBlock(
        server: server,
        enterpriseName: enterpriseName,
        result: EnterpriseCompatibilityResult(
          verdict: .enterpriseBlockedClientUpgradeRequired,
          allowed: false,
          missingClientCapabilities: missing,
          errorCode: code
        ),
        overrideMessage: error.message
      )
    case .enterpriseInstanceCapabilityMissing, .enterpriseInstanceUpgradeRequired,
      .employeeInstanceUnassigned:
      return buildEnterpriseBlock(
        server: server,
        enterpriseName: enterpriseName,
        result: EnterpriseCompatibilityResult(
          verdict: .enterpriseBlockedInstanceUpgradeRequired,
          allowed: false,
          missingInstanceCapabilities: missing,
          errorCode: code
        ),
        overrideMessage: error.message
      )
    default:
      return nil
    }
  }
  private func completeConnection(
    _ candidate: API,
    authConfig: AuthConfig,
    hubRelease: ServerRelease?,
    username: String,
    password: String,
    epoch: UUID
  ) async throws {
    let isEnterprise = connectToEnterprise && authConfig.resolvedServerKind == .enterpriseHub
    let mode = isEnterprise ? "required" : authConfig.mode
    let login: (token: String?, userID: String, name: String)
    if mode == "required" {
      guard !username.trimmingCharacters(in: .whitespaces).isEmpty, !password.isEmpty else {
        throw APIError(L10n.text("Enter your OutcomeGo username and password."))
      }
      let response = try await candidate.signIn(username: username, password: password, timeout: 10)
      guard !response.user["id"].string.isEmpty else {
        throw APIError(L10n.text("The server did not identify your account."))
      }
      login = (
        response.token, response.user["id"].string,
        [
          response.user["name"].string, response.user["username"].string,
          response.user["email"].string,
        ].first { !$0.isEmpty } ?? username
      )
    } else {
      login = (nil, "auth-disabled", "Local owner")
    }
    var next = SessionRecord(
      server: candidate.baseURL.absoluteString,
      token: login.token,
      userID: login.userID,
      userName: login.name,
      mode: mode,
      ownershipID: UUID().uuidString,
      spaceKind: isEnterprise ? .enterprise : .personal,
      enterpriseId: isEnterprise ? authConfig.space?.enterpriseId : nil,
      enterpriseName: isEnterprise ? authConfig.space?.enterpriseName : nil,
      policyState: isEnterprise ? (authConfig.compatibility?.policyState ?? .active) : .active,
      grantedCapabilities: isEnterprise ? EnterpriseCapability.iosClientCapabilities.map(\.rawValue) : []
    )
    // Verify a product response before saving or replacing a working account.
    let sessionAPI = try API(
      server: next.server,
      token: next.token,
      timeout: 10,
      spaceIntent: isEnterprise ? .enterprise : .personal
    )
    let bootstrap = try await sessionAPI.get(
      "/api/v0/client-bootstrap", as: Bootstrap.self, timeout: 10)
    guard authGeneration == epoch, !Task.isCancelled else { throw CancellationError() }
    if let ctx = bootstrap.spaceContext {
      if isEnterprise {
        if ctx.policyState == .revoked {
          throw APIError(
            "企业账号访问权限已被撤销，请联系企业管理员。",
            status: 403,
            code: EnterpriseErrorCode.enterpriseSessionRevoked.rawValue
          )
        }
        if let enterpriseId = ctx.enterpriseId, !enterpriseId.isEmpty {
          next.enterpriseId = enterpriseId
        }
        if let enterpriseName = ctx.enterpriseName, !enterpriseName.isEmpty {
          next.enterpriseName = enterpriseName
        }
        next.policyState = ctx.policyState
        if !ctx.grantedCapabilities.isEmpty {
          next.grantedCapabilities = ctx.grantedCapabilities
        }
      }
    }
    if isEnterprise {
      let instanceRelease = try? await sessionAPI.fetchSystemVersion(timeout: 4)
      let instanceSubject: EnterpriseInstanceCompatibilitySubject? =
        instanceRelease.map { rel in
          EnterpriseInstanceCompatibilitySubject(
            version: rel.releaseVersion,
            apiProtocolVersion: rel.apiProtocolVersion,
            capabilities: rel.instanceCapabilities ?? []
          )
        }
      let effectiveRequirement = authConfig.compatibility.map { req in
        EnterpriseCompatibilityRequirement(
          minimumClientVersion: req.minimumClientVersion,
          maximumClientVersionExclusive: req.maximumClientVersionExclusive,
          recommendedClientVersion: req.recommendedClientVersion,
          minimumInstanceVersion: req.minimumInstanceVersion,
          mandatoryClientCapabilities: req.mandatoryClientCapabilities,
          mandatoryInstanceCapabilities: req.mandatoryInstanceCapabilities,
          optionalCapabilities: req.optionalCapabilities,
          policyState: next.policyState
        )
      }
      let compatibility = ServerUpdatePolicy.evaluateEnterprise(
        clientVersion: API.defaultClientVersion,
        employeeInstance: instanceSubject,
        hubRequirement: effectiveRequirement,
        hubRelease: hubRelease
      )
      if !compatibility.allowed {
        enterpriseConnectionState = .blocked
        enterpriseBlock = buildEnterpriseBlock(
          server: next.server,
          enterpriseName: next.enterpriseName,
          result: compatibility
        )
        return
      }
    }
    if mode == "required", !testing {
      let trimmedUsername = username.trimmingCharacters(in: .whitespacesAndNewlines)
      let preAuthBucket = SpacePartitionKey.preAuthBucketHash(
        spaceKind: next.spaceKind,
        serverUrl: next.server,
        enterpriseId: next.enterpriseId
      )
      UserDefaults.standard.set(trimmedUsername, forKey: "last-username:" + next.partitionHash)
      UserDefaults.standard.set(trimmedUsername, forKey: "last-username:" + preAuthBucket)
    }
    try await activateVerified(next, bootstrap: bootstrap, epoch: epoch)
    // Saved servers are personal-space entries; enterprise sessions live in
    // their space partition only.
    if !isEnterprise { rememberServer(next, username: username) }
  }

  /// Shared tail of sign-in and server switching: retire the old account's
  /// push registration, activate the verified session, resume events.
  private func activateVerified(
    _ next: SessionRecord, bootstrap: Bootstrap, epoch: UUID
  ) async throws {
    guard authGeneration == epoch, !Task.isCancelled else { throw CancellationError() }
    #if canImport(UIKit)
      var previous: SessionRecord?
      if let current = record, current.partitionHash != next.partitionHash {
        previous = current
      }
      // Capture the old registration now, retire it in the background only
      // after the new session lands: awaiting the old server here made an
      // unreachable entry block switching for the full retire timeout, even
      // though its failure was already swallowed.
      let pendingRetire = previous.map { _ in NativeNotifications.shared.prepareRetire() }
    #endif
    do {
      // The notification prompt waits until first-run setup is finished.
      try activate(next, persistSession: !testing, requestPushPermission: false)
      apply(bootstrap)
      #if canImport(UIKit)
        if let pendingRetire { NativeNotifications.shared.commitRetire(pendingRetire) }
      #endif
    } catch {
      #if canImport(UIKit)
        // The prepared retire was never committed; if the old session is
        // still the live one, put its push binding back before rethrowing.
        if let previous, record?.server == previous.server, record?.userID == previous.userID {
          NativeNotifications.shared.bind(previous)
          Task { await NativeNotifications.shared.resume() }
        }
      #endif
      throw error
    }
    #if canImport(UIKit)
      if launchComplete, onboarding != .showing {
        Task { await NativeNotifications.shared.resume(requestPermission: true) }
      }
    #endif
    online = true
    enterpriseConnectionState = next.isEnterprise ? .enterpriseOnline : .enterpriseOnline
    pendingInviteToken = nil
    persist()
    UserDefaults.standard.set(server, forKey: "server")
    startEvents()
    authError = nil
    authPath = []
    // Deep-link context loads must not hold the connecting window (and its
    // row spinner) hostage to a slow server.
    Task { await routePendingDeepLink() }
  }
  private func activate(
    _ next: SessionRecord, persistSession: Bool = false, requestPushPermission: Bool = true
  ) throws {
    let epoch = UUID()
    let nextAPI = try API(
      server: next.server,
      token: next.token,
      spaceIntent: next.isEnterprise ? .enterprise : .personal,
      onReachable: { [weak self] in
        await self?.recordReachable(epoch: epoch)
      }
    )
    let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
      .appendingPathComponent("OutcomeGo", isDirectory: true)
    let scope = next.partitionHash
    let nextDisk = try DiskStore(
      directory: testing
        ? testDirectory
        : base, scope: scope)
    flushPersistence()
    let nextState = try nextDisk.load()
    if persistSession { try SecureSession.save(next) }
    stopLiveVoice()
    lifecycle?.cancel()
    lifecycle = nil
    stopBackgroundHistories()
    notifiedLatest = [:]
    unreadIntents = [:]
    focusedNotification = nil
    openingNotification = nil
    needsIdentityRefresh = false
    stateSyncs.removeAll()
    awaitingInitialSync = !launchComplete
    syncUnavailable = false
    cancelConnectionCheck()
    connectionUnavailable = false
    workspaceModelPolicy = nil
    enterpriseBlock = nil
    enterprisePauseReason = nil
    enterpriseConnectionState = next.isEnterprise ? next.connectionState : .enterpriseOnline
    generation = epoch
    stoppingTargets.removeAll()
    for timeout in stoppingTimeouts.values { timeout.cancel() }
    stoppingTimeouts.removeAll()
    activeSendID = nil
    checkingSendID = nil
    sending = false
    flushRequested = false
    requestedSendIDs.removeAll()
    navigation = []
    landing = nil
    activeChannel = nil
    histories = [:]
    historyLoadFailures.removeAll()
    historyWindows = [:]
    historyOpenings = [:]
    caughtUpThrough = [:]
    catchUpPending = []
    if let systemScope, systemScope != scope {
      systemDraft = nil
      pendingSystemItem = nil
      botVoiceLaunch.reset()
      SystemDiscovery.shared.clear(removeTransfers: true, transferScope: systemScope)
    }
    record = next
    connectToEnterprise = next.isEnterprise
    #if canImport(UIKit)
      LocationSharing.shared.bind(next)
    #endif
    systemScope = scope
    systemDiscoveryEnabled = !testing && SystemDiscovery.enabled(scope: scope)
    SystemDiscovery.shared.clear()
    server = next.server
    userName = next.displayName
    api = nextAPI
    disk = nextDisk
    writer = StateWriter(disk: nextDisk)
    state = nextState
    sidebarPluginsVerified = false
    drafts = nextState.drafts
    let onboardingDone =
      UserDefaults.standard.bool(forKey: OnboardingDecision.key(partitionHash: scope))
      || (!next.isEnterprise
        && UserDefaults.standard.bool(forKey: OnboardingDecision.key(server: next.server)))
    onboarding = onboardingDone && !onboardingForcedForQA ? .hidden : .undecided
    phase = .ready
    if systemDiscoveryEnabled { SystemDiscovery.shared.update(session: next, state: nextState) }
    Task { await self.refreshWorkspaceModelPolicy(epoch: epoch) }
    if let pending = pendingSystemItem {
      pendingSystemItem = nil
      if pending.record, pending.requestID == systemOpenGeneration {
        systemVoiceRequestID = pending.requestID
      }
      Task {
        do {
          guard pending.requestID == systemOpenGeneration else { return }
          guard !pending.record || Date.now.timeIntervalSince(pending.createdAt) < 30 else {
            throw APIError(L10n.text("Run the voice-note shortcut again to start recording."))
          }
          try await openSystemItem(pending.id, draft: pending.draft,
            attachments: pending.attachments, recordVoiceNote: pending.record)
        } catch {
          if !UserFacingError.isCancelled(error) { self.error = UserFacingError.message(error) }
        }
      }
    }
    #if canImport(UIKit)
      NativeNotifications.shared.bind(next)
      if launchComplete, requestPushPermission {
        Task { await NativeNotifications.shared.resume(requestPermission: true) }
      }
    #endif
  }
  private func apply(_ bootstrap: Bootstrap) {
    let previous = state.bootstrap
    let directoryChanged = previous?.bots != bootstrap.bots
      || previous?.channels.map { "\($0.id):\($0.name):\($0.hiddenFromSidebar == true)" }
        != bootstrap.channels.map { "\($0.id):\($0.name):\($0.hiddenFromSidebar == true)" }
    state.bootstrap = bootstrap
    if let ctx = bootstrap.spaceContext, var current = record, current.isEnterprise {
      if ctx.policyState == .revoked {
        handle(
          APIError(
            "企业账号访问权限已被撤销，已清理当前企业会话。",
            status: 403,
            code: EnterpriseErrorCode.enterpriseSessionRevoked.rawValue
          )
        )
        return
      }
      if let name = ctx.enterpriseName, !name.isEmpty { current.enterpriseName = name }
      current.policyState = ctx.policyState
      if !ctx.grantedCapabilities.isEmpty { current.grantedCapabilities = ctx.grantedCapabilities }
      record = current
      if ctx.policyState == .pausedUnverified {
        enterpriseConnectionState = .enterprisePausedOffline
        enterprisePauseReason = "无法确认企业策略状态，企业操作已安全暂停。"
      } else if enterpriseConnectionState == .enterprisePausedOffline && online {
        enterpriseConnectionState = .enterpriseOnline
        enterprisePauseReason = nil
      }
    }
    let pendingNonces = Set(state.outbox.map(\.id))
    decideOnboarding()
    if !testing, directoryChanged { TeamAppShortcuts.updateAppShortcutParameters() }
    for (channel, messages) in Dictionary(grouping: bootstrap.latestMessages, by: \.channelId) {
      if var receipts = questionReceiptCaches[channel] {
        receipts.observe(messages)
        questionReceiptCaches[channel] = receipts
      }
      // Bootstrap carries only each channel's newest message. A loaded
      // transcript takes new messages from its next history page instead, so
      // earlier ones never appear above a newer one already on screen.
      // Previews read it through latestMessage(_:).
      if hasCachedHistory(channel) {
        let known = Set(self.messages(channel).map(\.id))
        let updates = messages.filter {
          known.contains($0.id) || $0.clientId.map { pendingNonces.contains($0) } == true
        }
        // A locally queued message must have its confirmed replacement installed
        // before bootstrap acceptance cancels the outstanding acknowledgement.
        if !updates.isEmpty {
          if updates.contains(where: { !known.contains($0.id) }) {
            state.incompleteHistoryChannels = (state.incompleteHistoryChannels ?? []).union([channel])
          }
          state.messages[channel] = questionAwareMerge(self.messages(channel), updates, channel: channel)
        }
      } else {
        merge(messages, channel: channel)
      }
    }
    confirmDelivery(bootstrap.latestMessages)
    #if canImport(UIKit)
      NativeNotifications.shared.apply(channels: bootstrap.channels.filter { $0.kind != "external_dm" })
    #endif
  }
  private var savedSnapshot: SavedState {
    var snapshot = state
    snapshot.drafts = drafts
    return snapshot
  }
  func persist() {
    guard phase == .ready else { return }
    if !testing, let record { SystemDiscovery.shared.update(session: record, state: savedSnapshot) }
    persistenceTask?.cancel()
    let epoch = generation
    persistenceTask = Task { [weak self] in
      do { try await Task.sleep(for: .milliseconds(200)) } catch { return }
      guard let self, self.phase == .ready, self.generation == epoch, let writer = self.writer else { return }
      writer.save(self.savedSnapshot) { [weak self] result in
        if case .failure(let error) = result {
          Task { @MainActor [weak self] in
            guard let self, self.generation == epoch else { return }
            self.error = L10n.text("Could not save data on this iPhone: \(error.localizedDescription)")
          }
        }
      }
    }
  }
  func flushPersistence() {
    persistenceTask?.cancel()
    persistenceTask = nil
    guard phase == .ready else { return }
    do { try writer?.saveNow(savedSnapshot) }
    catch { self.error = L10n.text("Could not save data on this iPhone: \(error.localizedDescription)") }
  }
  private func commit(_ next: SavedState) throws {
    guard let writer else { throw APIError(L10n.text("Connect before saving a message.")) }
    persistenceTask?.cancel()
    persistenceTask = nil
    try writer.saveNow(next)
    state = next
    drafts = next.drafts
  }
  private func stopPersistence() {
    #if canImport(UIKit)
      MessageDocuments.clear()
    #endif
    persistenceTask?.cancel()
    persistenceTask = nil
    writer?.drain()
    writer = nil
    drafts = [:]
  }
  func saveDraft(_ value: Draft, channel: String) {
    guard phase == .ready, drafts[channel] != value else { return }
    drafts[channel] = value
    persist()
  }
  func stage(_ data: Data, name: String, mime: String, channel: String) throws {
    try stage(channel: channel) { try $0.stage(data, fileName: name, mimeType: mime) }
  }
  func stage(fileAt url: URL, name: String, mime: String, channel: String) throws {
    try stage(channel: channel) { try $0.stage(fileAt: url, fileName: name, mimeType: mime) }
  }
  private func stage(channel: String, write: (DiskStore) throws -> StagedFile) throws {
    guard let disk else { throw APIError(L10n.text("Connect to a server before attaching a file.")) }
    var draft = draft(channel)
    guard draft.attachments.count + (draft.stagedFiles?.count ?? 0) < Draft.maxAttachments else {
      throw APIError(L10n.text("A message can contain up to \(Draft.maxAttachments) attachments."))
    }
    let file = try write(disk)
    draft.stagedFiles = (draft.stagedFiles ?? []) + [file]
    var next = savedSnapshot
    next.drafts[channel] = draft
    do {
      try commit(next)
    } catch {
      try? disk.removeFile(file)
      throw error
    }
  }
  func stagedFileURL(_ file: StagedFile) -> URL? { try? disk?.fileURL(file) }
  func removeStagedFile(_ file: StagedFile, channel: String) {
    var next = savedSnapshot
    next.drafts[channel]?.stagedFiles?.removeAll { $0.id == file.id }
    do {
      try commit(next)
      try disk?.removeFile(file)
    } catch { self.error = error.localizedDescription }
  }
  private func beginStateSync() -> UUID {
    if stateSyncs.isEmpty { syncUnavailable = false }
    let id = UUID()
    stateSyncs.insert(id)
    return id
  }
  @discardableResult
  func refresh(quiet: Bool = false, flushPending: Bool = true) async -> Bool {
    guard let api, phase == .ready else { return false }
    let epoch = generation
    // Independent of bootstrap/settings latency; keep saved icons on screen.
    Task { if epoch == generation { await refreshSidebarPlugins() } }
    let sync = beginStateSync()
    defer { stateSyncs.remove(sync) }
    do {
      let bootstrap = try await api.get("/api/v0/client-bootstrap", as: Bootstrap.self)
      guard epoch == generation, !Task.isCancelled else { return false }
      apply(bootstrap)
      online = true
      syncUnavailable = false
      persist()
      try await refreshSidebar(api: api, epoch: epoch)
      // Pending sends are separate from loading the main screen's state.
      stateSyncs.remove(sync)
      if flushPending { await flush() }
      return epoch == generation && !Task.isCancelled
    } catch {
      if epoch == generation { handle(error, quiet: quiet) }
      return false
    }
  }
  /// Shared by every footer instance. A recreated view reads SavedState
  /// synchronously and joins an in-flight refresh instead of resetting its icons.
  func refreshSidebarPlugins() async {
    guard phase == .ready else { return }
    let epoch = generation
    if let pending = sidebarPluginsRefresh, pending.epoch == epoch {
      await pending.task.value
      return
    }
    let id = UUID()
    sidebarPluginsVerified = false
    let task = Task { [weak self] in
      guard let self, generation == epoch else { return }
      guard let response = try? await request("/api/v0/plugins"),
        generation == epoch, phase == .ready, !Task.isCancelled,
        let plugins = SidebarPlugin.snapshot(response)
      else { return }
      state.sidebarPlugins = plugins
      sidebarPluginsVerified = true
      persist()
    }
    sidebarPluginsRefresh = (id, epoch, task)
    await task.value
    if sidebarPluginsRefresh?.id == id { sidebarPluginsRefresh = nil }
  }
  /// UI tests and QA opt in with `--qa-onboarding`; other UI-test fixtures never see it.
  private var onboardingForcedForQA: Bool {
    #if DEBUG
      return testing && ProcessInfo.processInfo.arguments.contains("--qa-onboarding")
    #else
      return false
    #endif
  }
  /// Decided once per connection from a fresh bootstrap. A server that already has
  /// bots and a model is remembered as set up, so established users never see it.
  private func decideOnboarding() {
    guard onboarding == .undecided, let bootstrap = state.bootstrap, let record else { return }
    if testing && !onboardingForcedForQA {
      onboarding = .hidden
    } else if OnboardingDecision.needed(
      bots: bootstrap.bots.count, runtime: runtime, spaceKind: activeSpaceKind)
    {
      onboarding = .showing
    } else {
      onboarding = .hidden
      if !testing {
        UserDefaults.standard.set(
          true, forKey: OnboardingDecision.key(partitionHash: record.partitionHash))
      }
    }
  }
  /// Skip, finish or create the first bot. With the new bot's chat (`landing`), Home
  /// opens it and asks for notifications once its greeting has arrived; otherwise the
  /// question waits until Home has settled, so it never lands on top of a transition.
  func finishOnboarding(landing channel: String? = nil) {
    guard onboarding == .showing, let record else { return }
    if !testing {
      UserDefaults.standard.set(
        true, forKey: OnboardingDecision.key(partitionHash: record.partitionHash))
    }
    landing = channel.flatMap { self.channel($0) == nil ? nil : $0 }
    onboarding = .hidden
    if landing == nil { askForNotifications(after: .milliseconds(1200)) }
  }
  /// Home has zoomed into the first bot's chat and its greeting has arrived.
  func finishLanding() {
    guard landing != nil else { return }
    landing = nil
    askForNotifications(after: .zero)
  }
  private func askForNotifications(after delay: Duration) {
    #if canImport(UIKit)
      guard launchComplete else { return }
      Task {
        if delay > .zero { try? await Task.sleep(for: delay) }
        await NativeNotifications.shared.resume(requestPermission: true)
      }
    #endif
  }
  /// Reads only the server's readiness, after model or voice settings change.
  func refreshRuntime() async {
    guard let value = try? await request("/api/v0/client-runtime"), state.bootstrap != nil
    else { return }
    state.bootstrap?.runtime = value["runtime"]
    persist()
  }

  /// The bots a group call can include: the active members of the group.
  func voiceParticipants(of channel: Channel) -> [Bot] {
    let ordered = channel.members.sorted { $0.ordinal < $1.ordinal }.map(\.botId)
    return ordered.compactMap { id in bots.first { $0.id == id && $0.status == "active" } }
  }

  /// Starts a realtime call. A direct chat talks to its bot. A group takes the members chosen for the
  /// call, with `defaultSpeakerID` answering when nobody is named.
  func startLiveVoice(for channel: Channel, participantIDs: [String] = [], defaultSpeakerID: String? = nil) {
    if isEnterprisePausedOffline {
      error = "企业连接已安全暂停，请先恢复企业连接后再发起语音对话。"
      return
    }
    let group = channel.isGroup
    let members = group ? participantIDs : []
    let botID = group ? (defaultSpeakerID.flatMap { members.contains($0) ? $0 : nil } ?? members.first) : bot(for: channel)?.id
    guard let api, let botID else {
      error = L10n.text("Realtime voice needs a Bot conversation, or a group with at least one member selected.")
      return
    }
    liveVoiceSession?.stop()
    let session = LiveVoiceSession(sessionID: UUID().uuidString)
    liveVoiceSession = session
    liveVoiceGroup = group ? LiveVoiceGroup(channelID: channel.id, defaultSpeakerID: botID) : nil
    session.start(api: api, botID: botID, channelID: channel.id, participantBotIDs: members)
  }

  func stopLiveVoice() {
    liveVoiceSession?.stop()
    liveVoiceSession = nil
    liveVoiceGroup = nil
  }

  func setLiveVoiceMicrophoneMuted(_ muted: Bool) {
    liveVoiceSession?.setMicrophoneMuted(muted)
  }

  func setLiveVoiceSpeakerMuted(_ muted: Bool) {
    liveVoiceSession?.setSpeakerMuted(muted)
  }

  /// Executes an authenticated voice settings request that may return binary audio (e.g. WAV preview)
  /// or JSON status payloads while preserving session-generation and 401 handling.
  func rawVoiceRequest(
    _ path: String, method: String = "GET", body: JSON? = nil, timeout: TimeInterval? = nil
  ) async throws -> (Data, HTTPURLResponse) {
    guard let api else { throw APIError(L10n.text("Sign in to continue."), status: 401) }
    let epoch = generation
    do {
      let encoded = try body.map { try JSONEncoder().encode($0) }
      let result = try await api.raw(
        path,
        method: method,
        data: encoded,
        headers: ["Accept": "application/json, audio/wav"],
        timeout: timeout
      )
      guard epoch == generation, !Task.isCancelled else { throw CancellationError() }
      return result
    } catch {
      guard epoch == generation else { throw CancellationError() }
      if (error as? APIError)?.unauthorized == true { handle(error) }
      throw error
    }
  }

  func finishLaunch() {
    launchComplete = true
    startEvents()
    #if canImport(UIKit)
      // Start WebKit before the first chat with a table or diagram opens; the
      // chat otherwise waits on a cold renderer behind its loading indicator.
      MessageDocuments.prewarm()
    #endif
  }
  func setForeground(_ active: Bool) {
    foreground = active
    mobileNetworkProvider.setForeground(active)
    #if canImport(UIKit)
      NativeNotifications.shared.setForeground(active)
    #endif
    if active {
      if let activeChannel { catchUpPending.insert(activeChannel) }
      #if canImport(UIKit)
        if launchComplete { Task { await NativeNotifications.shared.resume() } }
      #endif
      startEvents()
    } else {
      liveVoiceSession?.handleLifecycleInterruption()
      lifecycle?.cancel()
      lifecycle = nil
      cancelConnectionCheck()
      stopBackgroundHistories()
      stateSyncs.removeAll()
      flushPersistence()
    }
  }
  /// Routines and the bot's computer follow the user's zone; report the one this iPhone detects
  /// each time the app comes forward, so travel moves them too. The server ignores repeats.
  private func reportTimeZone() {
    guard let api else { return }
    let zone = TimeZone.current.identifier
    Task {
      _ = try? await api.request(
        "/api/v0/time-zone", method: "PATCH", body: .object(["detectedTimeZone": .string(zone)]))
    }
  }
  private func startEvents() {
    lifecycle?.cancel()
    guard phase == .ready, foreground, launchComplete || testing else { return }
    let epoch = generation
    syncUnavailable = false
    let sync = beginStateSync()
    catchUpSync = sync
    awaitingInitialSync = false
    reportTimeZone()
    lifecycle = Task { [weak self] in
      guard let self else { return }
      // Retain incomplete startup work independently of reachability and of
      // other requests changing the loading indicator while startup is running.
      var needsReconciliation = !(await refreshSession(epoch: epoch, sync: sync))
      guard epoch == generation, !Task.isCancelled, phase == .ready else { return }
      // Sending may include a progressing upload. Keep consuming acceptance
      // events while it runs so acknowledgement reconciliation stays responsive.
      Task { if epoch == generation { await flush() } }
      guard epoch == generation, !Task.isCancelled, phase == .ready else { return }
      if let activeChannel { await loadHistory(activeChannel) }
      syncBackgroundHistories(epoch: epoch)
      var cursor = state.bootstrap?.cursor ?? "0"
      var delay: UInt64 = 1
      var nextSidebarRefresh = ContinuousClock.now + .seconds(25)
      while !Task.isCancelled, epoch == generation, phase == .ready, let api {
        do {
          let wasOnline = online
          let batch = try await api.get(
            "/api/v0/events/poll", as: EventBatch.self, query: ["after": cursor, "waitMs": "25000"])
          try Task.checkCancellation()
          guard epoch == generation else { return }
          // Reachability can recover through another request before this poll.
          // Retain failed reconciliation work independently of connection state.
          let reconnectSync = !wasOnline || needsReconciliation ? beginStateSync() : nil
          defer { if let reconnectSync { stateSyncs.remove(reconnectSync) } }
          online = true
          for event in batch.events where event.topic == "memory.changed" || event.topic == "memory.curation.changed" {
            guard let botID = event.entityId else { continue }
            if let previous = memoryVersions[botID], !MessageMerge.less(previous, event.sequence) { continue }
            memoryVersions[botID] = event.sequence
            if event.topic == "memory.changed" { unseenMemoryBots.insert(botID) }
          }
          if reconnectSync != nil || batch.events.contains(where: { $0.topic == "snapshot.required" }) {
            memoryReconnect += 1
          }
          if reconnectSync != nil
            || batch.events.contains(where: { shouldRefreshActivity(topic: $0.topic) })
          {
            activityRevision += 1
          }
          if reconnectSync != nil || !batch.events.isEmpty
            || activeChannel.map({ historyLoadFailures.contains($0) }) == true
          {
            // Reconcile authoritative bounded projections. Advance the cursor only after reconciliation succeeds.
            let bootstrap = try await api.get("/api/v0/client-bootstrap", as: Bootstrap.self)
            try Task.checkCancellation()
            guard epoch == generation else { return }
            apply(bootstrap)
            if reconnectSync != nil {
              Task { if epoch == generation { await refreshSidebarPlugins() } }
              try await refreshSidebar(api: api, epoch: epoch)
              nextSidebarRefresh = .now + .seconds(25)
            }
            if let activeChannel {
              try await fetchHistory(activeChannel, before: nil, api: api, epoch: epoch,
                live: reconnectSync == nil && !batch.events.isEmpty)
            }
            syncBackgroundHistories(epoch: epoch)
            if let lastEvent = batch.events.last, MessageMerge.less(lastEvent.sequence, bootstrap.cursor) {
              memoryReconnect += 1
            }
            cursor = bootstrap.cursor
            persist()
          }
          if ContinuousClock.now >= nextSidebarRefresh, sidebarWrite == nil {
            nextSidebarRefresh = .now + .seconds(25)
            do {
              try await refreshSidebar(api: api, epoch: epoch, timeout: 5)
            } catch let error as APIError where error.unauthorized {
              throw error
            } catch {
              guard epoch == generation, !Task.isCancelled else { return }
            }
          }
          syncUnavailable = false
          needsReconciliation = false
          delay = 1
          if let reconnectSync { stateSyncs.remove(reconnectSync) }
          Task { if epoch == generation { await flush() } }
        } catch {
          if Task.isCancelled || epoch != generation { return }
          needsReconciliation = true
          handle(error, quiet: true)
          try? await Task.sleep(nanoseconds: delay * 1_000_000_000)
          delay = min(delay * 2, 30)
        }
      }
    }
  }
  private func refreshSession(epoch: UUID, sync: UUID) async -> Bool {
    defer { stateSyncs.remove(sync) }
    if needsIdentityRefresh, let saved = record {
      do {
        let outcome = try await saved.refreshIdentityOutcome(
          fetch: {
            do {
              return try await API(
                server: saved.server,
                token: saved.token,
                timeout: 15,
                spaceIntent: saved.isEnterprise ? .enterprise : .personal
              ).request("/api/auth/get-session")
            } catch {
              if epoch == generation, !Task.isCancelled, !saved.isEnterprise {
                handle(error, quiet: true)
              }
              throw error
            }
          },
          save: { updated in
            // A response from before Re-auth must never recreate the old
            // Keychain entry or overwrite a newly connected account.
            try Task.checkCancellation()
            guard epoch == self.generation else { throw CancellationError() }
            try SecureSession.save(updated)
          }
        )
        guard epoch == generation, !Task.isCancelled else { return false }
        switch outcome {
        case .online(let updated):
          record = updated
          userName = updated.displayName
          needsIdentityRefresh = false
          if let index = savedServers.firstIndex(where: { $0.id == currentServerID }),
            savedServers[index].userName != updated.userName
          {
            savedServers[index].userName = updated.userName
            persistSavedServers()
          }
          if updated.isEnterprise {
            enterpriseConnectionState = .enterpriseOnline
            enterprisePauseReason = nil
          }
        case .enterprisePausedOffline(let paused, let reason):
          // Fail-Closed: retain credentials in this partition but pause controlled enterprise operations.
          record = paused
          userName = paused.displayName
          enterpriseConnectionState = .enterprisePausedOffline
          enterprisePauseReason = reason
          online = false
          connectionUnavailable = true
          syncUnavailable = true
          return false
        }
      } catch {
        guard epoch == generation, !Task.isCancelled else { return false }
        let status = (error as? APIError)?.status ?? 401
        handle(
          APIError(
            UserFacingError.message(error),
            status: status,
            code: (error as? APIError)?.code
          )
        )
        return false
      }
    }
    let ok = await refresh(quiet: true, flushPending: false)
    if ok && epoch == generation {
      await refreshWorkspaceModelPolicy(epoch: epoch)
    }
    return ok
  }

  func refreshWorkspaceModelPolicy(epoch: UUID? = nil) async {
    guard let api, phase == .ready else { return }
    let targetEpoch = epoch ?? generation
    do {
      let policy = try await api.fetchWorkspaceModelPolicy(timeout: 10)
      guard targetEpoch == generation, !Task.isCancelled else { return }
      workspaceModelPolicy = policy
      if isEnterpriseSpace && !policy.policyConfirmed {
        enterpriseConnectionState = .enterprisePausedOffline
        enterprisePauseReason = "无法确认企业模型与访问策略，已安全暂停企业操作。"
      }
    } catch let failure as APIError where failure.status == 404 {
      // Legacy personal servers predate `/api/workspace/model-policy`.
      if targetEpoch == generation, !isEnterpriseSpace { workspaceModelPolicy = nil }
    } catch {
      if targetEpoch == generation, isEnterpriseSpace,
        let failure = error as? APIError,
        [401, 403].contains(failure.status)
      {
        handle(failure)
      }
    }
  }

  /// Fetches the strictly allow-listed read-only personal enterprise Token usage summary.
  func fetchEnterpriseTokenUsage() async throws -> PersonalEnterpriseTokenUsageView {
    guard let api else { throw APIError(L10n.text("Sign in to continue."), status: 401) }
    guard !isEnterprisePausedOffline else {
      throw APIError("企业连接已安全暂停，暂时无法获取 Token 用量。", status: 503)
    }
    let epoch = generation
    do {
      let view = try await api.fetchPersonalEnterpriseTokenUsage(timeout: 15)
      guard epoch == generation, !Task.isCancelled else { throw CancellationError() }
      return view
    } catch {
      guard epoch == generation else { throw CancellationError() }
      if (error as? APIError)?.unauthorized == true { handle(error) }
      throw error
    }
  }

  /// Fetches detailed personal-space Token usage breakdown (blocked in enterprise spaces).
  func fetchPersonalTokenUsageDetails(
    period: PersonalUsagePeriod = .last30Days
  ) async throws -> PersonalTokenUsageDetailsView {
    guard !isEnterpriseSpace else {
      throw APIError("企业空间不支持查看模型明细统计。", status: 403)
    }
    guard let api else { throw APIError(L10n.text("Sign in to continue."), status: 401) }
    let epoch = generation
    let tzOffsetMinutes = -(TimeZone.current.secondsFromGMT() / 60)
    do {
      let view = try await api.fetchPersonalTokenUsageDetails(
        period: period,
        tzOffsetMinutes: tzOffsetMinutes,
        timeout: 15
      )
      guard epoch == generation, !Task.isCancelled else { throw CancellationError() }
      return view
    } catch {
      guard epoch == generation else { throw CancellationError() }
      if (error as? APIError)?.unauthorized == true { handle(error) }
      throw error
    }
  }

  private func requireEnterpriseCollabAPI() throws -> API {
    guard isEnterpriseSpace else {
      throw APIError("当前非企业空间。", status: 403)
    }
    guard let api else { throw APIError(L10n.text("Sign in to continue."), status: 401) }
    guard !isEnterprisePausedOffline else {
      throw APIError("企业连接已安全暂停，暂时无法执行企业协作操作。", status: 503)
    }
    return api
  }

  func fetchEnterpriseDirectory(query: String? = nil) async throws -> [EnterpriseDirectoryEntry] {
    try await requireEnterpriseCollabAPI().fetchEnterpriseDirectory(query: query, timeout: 15)
  }

  func fetchEnterpriseDelegations() async throws -> [EnterpriseDelegationSummary] {
    try await requireEnterpriseCollabAPI().fetchEnterpriseDelegations(timeout: 15)
  }

  func decideEnterpriseDelegation(
    delegationId: String,
    decision: EnterpriseDelegationDecisionKind,
    narrowedResources: [String] = [],
    reason: String = ""
  ) async throws -> EnterpriseDelegationSummary {
    try await requireEnterpriseCollabAPI().decideEnterpriseDelegation(
      delegationId: delegationId,
      decision: decision,
      narrowedResources: narrowedResources,
      reason: reason,
      timeout: 15
    )
  }

  func forwardEnterpriseDelegation(
    parent: EnterpriseDelegationSummary,
    assigneeUserId: String,
    purpose: String,
    resources: [String]
  ) async throws -> EnterpriseDelegationSummary {
    try await requireEnterpriseCollabAPI().forwardEnterpriseDelegation(
      parent: parent,
      assigneeUserId: assigneeUserId,
      purpose: purpose,
      resources: resources,
      timeout: 15
    )
  }

  func decideEnterpriseDelegationAcceptance(
    delegationId: String,
    decision: String,
    expectedAcceptanceLockVersion: Int,
    reworkInstructions: String = ""
  ) async throws -> EnterpriseDelegationSummary {
    try await requireEnterpriseCollabAPI().decideEnterpriseDelegationAcceptance(
      delegationId: delegationId,
      decision: decision,
      expectedAcceptanceLockVersion: expectedAcceptanceLockVersion,
      reworkInstructions: reworkInstructions,
      timeout: 15
    )
  }

  func fetchEnterpriseTemplateCatalog() async throws -> [EnterpriseTemplateCatalogItem] {
    try await requireEnterpriseCollabAPI().fetchEnterpriseTemplateCatalog(timeout: 15)
  }

  func importEnterpriseBotTemplate(templateId: String, templateVersion: String) async throws -> String {
    try await requireEnterpriseCollabAPI().importEnterpriseBotTemplate(
      templateId: templateId,
      templateVersion: templateVersion,
      timeout: 20
    )
  }

  func instantiateEnterpriseOutcomeTemplate(
    templateId: String,
    templateVersion: String,
    draft: EnterpriseWorkflowReauthDraft
  ) async throws -> String {
    try await requireEnterpriseCollabAPI().instantiateEnterpriseOutcomeTemplate(
      templateId: templateId,
      templateVersion: templateVersion,
      draft: draft,
      timeout: 20
    )
  }

  func previewEnterpriseTemplateExport(
    sourceType: String,
    sourceId: String
  ) async throws -> EnterpriseTemplateExportPreviewSummary {
    try await requireEnterpriseCollabAPI().previewEnterpriseTemplateExport(
      sourceType: sourceType,
      sourceId: sourceId,
      timeout: 20
    )
  }

  func retryEnterpriseConnection() async {
    guard phase == .ready, let saved = record, saved.isEnterprise else {
      retryConnection()
      return
    }
    let epoch = generation
    needsIdentityRefresh = true
    let sync = beginStateSync()
    let recovered = await refreshSession(epoch: epoch, sync: sync)
    if recovered, epoch == generation {
      enterpriseConnectionState = .enterpriseOnline
      enterprisePauseReason = nil
      online = true
      connectionUnavailable = false
      startEvents()
    }
  }

  /// True while a saved-space switch is being verified, so switch buttons can disable.
  var switchingSpace = false

  /// Switches explicitly to another saved space partition. The target's saved sign-in
  /// is verified first (same identity semantics as restore: personal offline tolerance,
  /// enterprise fail-closed); a definitively dead sign-in expires the target entry's
  /// token but keeps the entry, and the current session is left untouched. Only after
  /// verification does it clear in-memory state and activate the target partition.
  func switchToPartition(_ target: SessionRecord) {
    guard !testing, !switchingSpace else { return }
    if target.partitionHash == record?.partitionHash { return }
    if target.needsSignIn {
      let expiredMessage = L10n.text(
        "Your saved sign-in for that space expired. Sign in again to continue.")
      if phase == .ready, record != nil {
        // Keep the current active session intact; only route straight to
        // prefilled re-login when there is no live session to preserve.
        error = expiredMessage
      } else {
        routeToPrefilledSignIn(target, message: expiredMessage)
      }
      return
    }
    switchingSpace = true
    let epoch = generation
    Task { [weak self] in
      guard let self else { return }
      defer { switchingSpace = false }
      let surfaceRejection: (String) -> Void = { message in
        if self.phase == .ready, self.record != nil {
          self.error = message
        } else {
          self.authError = message
        }
      }
      do {
        if target.isEnterprise {
          let probe = try API(server: target.server, timeout: 15, spaceIntent: .enterprise)
          let config = try await probe.probeAuthConfig(timeout: 15)
          guard epoch == generation, !Task.isCancelled else { return }
          try validateEnterpriseEndpointIntent(connectToEnterprise: true, authConfig: config)
          let compatibility = ServerUpdatePolicy.evaluateEnterprise(
            clientVersion: API.defaultClientVersion,
            employeeInstance: nil,
            hubRequirement: config.compatibility,
            hubRelease: nil
          )
          if !compatibility.allowed {
            let block = buildEnterpriseBlock(
              server: probe.baseURL.absoluteString,
              enterpriseName: config.space?.enterpriseName ?? target.enterpriseName,
              result: compatibility
            )
            surfaceRejection(block.message)
            return
          }
        }
        let outcome = try await target.refreshIdentityOutcome(
          fetch: {
            try await API(
              server: target.server,
              token: target.token,
              timeout: 15,
              spaceIntent: target.isEnterprise ? .enterprise : .personal
            ).request("/api/auth/get-session")
          },
          // Verification must not persist anything before the switch commits;
          // activate() saves the verified record.
          save: { _ in }
        )
        guard epoch == generation, !Task.isCancelled else { return }
        switch outcome {
        case .online(let verified):
          commitSpaceSwitch(verified)
        case .enterprisePausedOffline(_, let reason):
          // Fail-closed target: stay in the current session and say why.
          surfaceRejection(reason)
        }
      } catch {
        guard epoch == generation, !Task.isCancelled else { return }
        if let mismatch = error as? EndpointValidationFailure {
          surfaceRejection(mismatch.message)
          return
        }
        let apiError = error as? APIError
        if let apiError, target.isEnterprise,
          let block = enterpriseBlockFrom(
            apiError,
            server: target.server,
            enterpriseName: target.enterpriseName
          )
        {
          // Capability/upgrade blocks keep the target token intact.
          surfaceRejection(block.message)
          return
        }
        let isEnterpriseRevocation =
          target.isEnterprise && apiError?.status == 403
          && (apiError?.enterpriseCode == nil
            || apiError?.enterpriseCode == .enterpriseSessionRevoked
            || apiError?.enterpriseCode == .enterpriseMemberBlocked)
        let isDefinitiveExpiry =
          apiError?.unauthorized == true
          || isEnterpriseRevocation
          || (!target.isEnterprise && apiError?.status == 403)
        if isDefinitiveExpiry {
          try? SecureSession.expire(partitionHash: target.partitionHash)
          let expiredMessage = L10n.text(
            "Your saved sign-in for that space expired. Sign in again to continue.")
          if phase == .ready, record != nil {
            self.error = expiredMessage
          } else {
            routeToPrefilledSignIn(target, message: expiredMessage)
          }
        } else {
          surfaceRejection(UserFacingError.message(error))
        }
      }
    }
  }

  private func commitSpaceSwitch(_ target: SessionRecord) {
    let previous = record
    teardownActiveSpace(preserveCredentials: true, targetEnterprise: target.isEnterprise)
    #if canImport(UIKit)
      if let previous, previous.partitionHash != target.partitionHash {
        Task { try? await NativeNotifications.shared.retire() }
      }
    #endif
    do {
      try activate(target, persistSession: true, requestPushPermission: false)
      needsIdentityRefresh = true
      startEvents()
    } catch {
      phase = .signedOut
      authError = UserFacingError.message(error)
    }
  }

  /// Lands on the sign-in flow prefilled for a retained expired entry, without
  /// deleting any saved partition.
  private func routeToPrefilledSignIn(_ target: SessionRecord, message: String) {
    teardownActiveSpace(preserveCredentials: true, targetEnterprise: target.isEnterprise)
    // Keep the retained entry active so a restart prefills the same space.
    try? SecureSession.setActivePartition(target.partitionHash)
    server = target.server
    connectToEnterprise = target.isEnterprise
    validatedServer = target.server
    validatedAuthConfig = nil
    validatedEnterpriseId = target.enterpriseId
    validatedEnterpriseName = target.enterpriseName
    if !target.userName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      let bucket = SpacePartitionKey.preAuthBucketHash(
        spaceKind: target.isEnterprise ? .enterprise : .personal,
        serverUrl: target.server,
        enterpriseId: target.enterpriseId
      )
      UserDefaults.standard.set(target.userName, forKey: "last-username:" + bucket)
    }
    authPath = [.endpoint, .credentials]
    authError = message
  }

  /// Leaves the currently active space for the sign-in flow without deleting saved partitions.
  func switchToAnotherSpace(connectToEnterprise: Bool) {
    teardownActiveSpace(preserveCredentials: true, targetEnterprise: connectToEnterprise)
    server = ""
    validatedServer = nil
    validatedAuthConfig = nil
    validatedEnterpriseId = nil
    validatedEnterpriseName = nil
    authPath = [.endpoint]
  }

  private func teardownActiveSpace(preserveCredentials: Bool, targetEnterprise: Bool) {
    let exitingHash = record?.partitionHash
    stopLiveVoice()
    clearSystemContent()
    #if canImport(UIKit)
      NativeNotifications.shared.reset()
    #endif
    lifecycle?.cancel()
    lifecycle = nil
    stopBackgroundHistories()
    cancelConnectionCheck()
    connectionUnavailable = false
    generation = UUID()
    activeSendID = nil
    checkingSendID = nil
    flushPersistence()
    stopPersistence()
    api = nil
    outcomeNavigation = nil
    state = SavedState()
    disk = nil
    record = nil
    workspaceModelPolicy = nil
    enterpriseBlock = nil
    enterprisePauseReason = nil
    enterpriseConnectionState = .signedOut
    phase = .signedOut
    stateSyncs.removeAll()
    awaitingInitialSync = false
    navigation = []
    landing = nil
    activeChannel = nil
    histories = [:]
    historyLoadFailures.removeAll()
    historyWindows = [:]
    historyOpenings = [:]
    caughtUpThrough = [:]
    catchUpPending = []
    online = false
    connectToEnterprise = targetEnterprise
    if !preserveCredentials, !testing, let exitingHash {
      try? SecureSession.clear(partitionHash: exitingHash)
    } else if preserveCredentials, !testing {
      try? SecureSession.setActivePartition(nil)
    }
  }
  /// Replies keep landing in chats that are not open, usually with a notification.
  /// Read the newest page of those chats in the background, one at a time, so
  /// opening one shows the reply instead of waiting for it.
  private func syncBackgroundHistories(epoch: UUID) {
    for channel in channels
    where !backgroundHistoryQueue.contains(channel.id) && backgroundHistoryNeeded(channel.id) {
      backgroundHistoryQueue.append(channel.id)
    }
    guard backgroundHistories == nil, !backgroundHistoryQueue.isEmpty else { return }
    backgroundHistories = Task { [weak self] in
      while let self, epoch == self.generation, !Task.isCancelled, let api = self.api,
        !self.backgroundHistoryQueue.isEmpty
      {
        let id = self.backgroundHistoryQueue.removeFirst()
        guard self.backgroundHistoryNeeded(id) else { continue }
        // Opening this chat meanwhile waits for this read instead of starting another.
        self.busy.insert("history-" + id)
        try? await self.fetchHistory(id, before: nil, api: api, epoch: epoch)
        self.busy.remove("history-" + id)
      }
      guard let self, epoch == self.generation, !Task.isCancelled else { return }
      self.backgroundHistories = nil
    }
  }
  private func stopBackgroundHistories() {
    backgroundHistories?.cancel()
    backgroundHistories = nil
    backgroundHistoryQueue.removeAll()
  }
  /// A saved transcript that lacks the chat's newest message, or an unread chat
  /// that was never loaded. The open chat already reads its own history.
  private func backgroundHistoryNeeded(_ id: String) -> Bool {
    guard id != activeChannel, !busy.contains("history-" + id),
      let channel = channel(id), channel.kind != "agent_dm"
    else { return false }
    guard hasCachedHistory(id) else {
      return (channel.unreadCount ?? 0) > 0
        && state.bootstrap?.latestMessages.contains(where: { $0.channelId == id }) == true
    }
    return transcriptBehind(id)
  }
  func loadHistory(_ id: String, older: Bool = false) async {
    guard let api, !busy.contains("history-" + id),
      older || historyWindows[id]?.hasLater != true else { return }
    let epoch = generation
    busy.insert("history-" + id)
    defer { busy.remove("history-" + id) }
    do {
      try await fetchHistory(
        id, before: older ? histories[id]?.beforeSequence : nil, api: api, epoch: epoch)
    } catch {
      if epoch == generation, !Task.isCancelled,
        !(error is CancellationError), (error as? URLError)?.code != .cancelled
      {
        if !older, historyWindows[id]?.hasLater != true { historyLoadFailures.insert(id) }
        // Loading errors belong to the transcript; cached messages stay readable.
        handle(error, quiet: true)
      }
    }
  }
  private func fetchHistory(_ id: String, before: String?, api: API, epoch: UUID, live: Bool = false) async throws {
    // Poll reconciliation also comes here. A search context already has its
    // own contiguous page; only explicit pagination should extend that window.
    guard before != nil || historyWindows[id]?.hasLater != true else { return }
    let windowID = historyWindows[id]?.id
    let opening = historyOpenings[id]
    var query = ["limit": "60"]
    if let before { query["before"] = before }
    let page: History
    do {
      page = try await api.get(
        "/api/v0/channels/\(API.segment(id))/history", as: History.self, query: query)
    } catch {
      // Superseded reads must not reach the caller's error handling either.
      guard epoch == generation, !Task.isCancelled,
        historyWindows[id]?.id == windowID, historyOpenings[id] == opening else { return }
      // Pagination failures keep their cursor for an explicit retry; they must
      // not make event polling repeatedly fetch a disconnected latest page.
      if before == nil, historyWindows[id]?.hasLater != true,
        epoch == generation, !UserFacingError.isCancelled(error) {
        historyLoadFailures.insert(id)
      }
      throw error
    }
    guard epoch == generation, !Task.isCancelled,
      historyWindows[id]?.id == windowID, historyOpenings[id] == opening else { return }
    historyLoadFailures.remove(id)
    confirmDelivery(page.threadContext + page.messages)
    // A page can have been captured before a newer notification arrived.
    if before == nil {
      if let announced = notifiedLatest[id],
        let newest = page.messages.last?.sequence, !MessageMerge.less(newest, announced) {
        notifiedLatest[id] = nil
      }
      state.incompleteHistoryChannels?.remove(id)
    }
    if before != nil {
      state.messages[id] = questionAwareMerge(messages(id), page.threadContext + page.messages, channel: id)
      historyWindows[id]?.extend(page.messages, earlier: true, hasMore: page.hasMore)
      histories[id] = page
    } else if histories[id] == nil {
      install(page)
    } else {
      // A search result is a continuous older window, not an invitation to append
      // a disconnected latest page. Polling may still update rows in that window.
      merge(page.threadContext + page.messages, channel: id)
    }
    if before == nil, !live || catchUpPending.contains(id) { noteCaughtUp(id) }
    persist()
  }
  func merge(_ incoming: [Message], channel: String) {
    let existing = messages(channel)
    let ids = Set(existing.map(\.id))
    let visible = incoming.filter {
      ids.contains($0.id) || historyWindows[channel]?.contains($0) != false
    }
    state.messages[channel] = questionAwareMerge(existing, visible, channel: channel, observed: incoming)
    confirmDelivery(incoming)
  }
  private func confirmDelivery(_ incoming: [Message]) {
    let accepted = Set(incoming.compactMap(\.clientId))
    let files = state.outbox.filter { accepted.contains($0.id) }.flatMap { $0.stagedFiles ?? [] }
    state.outbox.removeAll { accepted.contains($0.id) }
    for file in files { try? disk?.removeFile(file) }
  }
  private func install(_ page: History) {
    state.incompleteHistoryChannels?.remove(page.channelId)
    confirmDelivery(page.threadContext + page.messages)
    state.loadedHistoryChannels = (state.loadedHistoryChannels ?? []).union([page.channelId])
    histories[page.channelId] = page
    historyWindows[page.channelId] = HistoryWindow(
      messages: page.messages, hasEarlier: page.hasMore, hasLater: false)
    state.messages[page.channelId] = questionAwareMerge(page.threadContext, page.messages, channel: page.channelId)
    noteCaughtUp(page.channelId)
  }
  @discardableResult
  func loadContext(_ channelID: String, messageID: String, preservingTimeline: Bool = false,
    opening: UUID? = nil, historyOpening: UUID? = nil) async -> Bool {
    guard let api,
      historyOpening == nil || historyOpenings[channelID] == historyOpening else { return false }
    let epoch = generation
    let navigation = opening ?? navigationGeneration
    let windowID = historyWindows[channelID]?.id
    // Replacements supersede pending page/replacement reads as soon as they start.
    // Importing a reply's thread context keeps the current timeline's ownership.
    let request = historyOpening ?? (preservingTimeline ? historyOpenings[channelID] : UUID())
    if !preservingTimeline { historyOpenings[channelID] = request }
    do {
      let page = try await api.get(
        "/api/v0/channel-messages/\(API.segment(messageID))/context", as: MessageContext.self)
      guard epoch == generation, !Task.isCancelled,
        navigationGeneration == navigation, historyOpenings[channelID] == request,
        !preservingTimeline || historyWindows[channelID]?.id == windowID else { return false }
      guard page.channelId == channelID else {
        throw APIError(L10n.text("This message belongs to another conversation."))
      }
      confirmDelivery(page.threadContext + page.messages)
      if preservingTimeline {
        state.messages[channelID] = questionAwareMerge(messages(channelID), page.threadContext + page.messages, channel: channelID)
        persist()
        return true
      }
      historyLoadFailures.remove(channelID)
      state.messages[channelID] = questionAwareMerge(page.threadContext, page.messages, channel: channelID)
      historyWindows[channelID] = HistoryWindow(
        messages: page.messages, hasEarlier: page.hasMoreBefore, hasLater: page.hasMoreAfter)
      histories[channelID] = History(
        channelId: channelID, messages: [], threadContext: [], beforeSequence: page.beforeSequence,
        hasMore: page.hasMoreBefore, revision: page.revision)
      noteCaughtUp(channelID)
      persist()
      return true
    } catch {
      if epoch == generation, !Task.isCancelled, navigationGeneration == navigation,
        historyOpenings[channelID] == request,
        !preservingTimeline || historyWindows[channelID]?.id == windowID { handle(error) }
      return false
    }
  }
  func loadLater(_ channelID: String) async {
    let key = "later-" + channelID
    guard let api, !busy.contains(key), historyWindows[channelID]?.hasLater == true,
      let last = visibleMessages(channelID).last else { return }
    busy.insert(key)
    defer { busy.remove(key) }
    let epoch = generation
    let windowID = historyWindows[channelID]?.id
    let opening = historyOpenings[channelID]
    do {
      let page = try await api.get(
        "/api/v0/channel-messages/\(API.segment(last.id))/context", as: MessageContext.self,
        query: ["direction": "after", "limit": "60"])
      guard epoch == generation, !Task.isCancelled,
        historyWindows[channelID]?.id == windowID,
        historyOpenings[channelID] == opening else { return }
      guard page.channelId == channelID else { throw APIError(L10n.text("The conversation changed.")) }
      confirmDelivery(page.threadContext + page.messages)
      state.messages[channelID] = questionAwareMerge(messages(channelID), page.threadContext + page.messages, channel: channelID)
      historyWindows[channelID]?.extend(page.messages, earlier: false, hasMore: page.hasMoreAfter)
      noteCaughtUp(channelID)
      persist()
    } catch {
      if epoch == generation, !Task.isCancelled, historyWindows[channelID]?.id == windowID,
        historyOpenings[channelID] == opening {
        handle(error)
      }
    }
  }
  @discardableResult
  func loadLatest(_ channelID: String, opening: UUID? = nil, historyOpening: UUID? = nil) async -> Bool {
    guard let api,
      historyOpening == nil || historyOpenings[channelID] == historyOpening else { return false }
    let epoch = generation
    let navigation = opening ?? navigationGeneration
    let request = historyOpening ?? UUID()
    historyOpenings[channelID] = request
    do {
      let page = try await api.get(
        "/api/v0/channels/\(API.segment(channelID))/history", as: History.self, query: ["limit": "60"])
      guard epoch == generation, !Task.isCancelled,
        navigationGeneration == navigation, historyOpenings[channelID] == request else { return false }
      install(page)
      persist()
      return true
    } catch {
      if epoch == generation, !Task.isCancelled, navigationGeneration == navigation,
        historyOpenings[channelID] == request { handle(error) }
      return false
    }
  }
  @discardableResult
  func markRead(_ id: String, through sequence: String? = nil,
    throughNotificationSequence: String? = nil, fromInbox: Bool = false) async -> Bool {
    guard !Task.isCancelled, foreground, (fromInbox || activeChannel == id), let api,
      channel(id) != nil
    else { return false }
    let through =
      sequence ?? messages(id).last(where: { !$0.metadata["branched"].bool })?.sequence ?? "0"
    let notificationCursor =
      NotificationReads.sequence(throughNotificationSequence
        ?? channel(id)?.notificationState?["notificationCursor"].string ?? "")
      ?? "0"
    let previousActivity =
      NotificationReads.sequence(
        channel(id)?.notificationState?["lastReadNotificationSequence"].string ?? "") ?? "0"
    let previous = channel(id)?.notificationState?["lastReadSequence"].string ?? ""
    if !previous.isEmpty, !MessageMerge.less(previous, through),
      !MessageMerge.less(previousActivity, notificationCursor), channel(id)?.unreadCount == 0,
      !sidebar["unreadIds"].array.contains(.string(id))
    {
      return true
    }
    let epoch = generation
    let messageFrontier = unreadMessageFrontier(id)
    let activityFrontier = channel(id)?.notificationState?["notificationCursor"].string ?? "0"
    let unreadIntent = unreadIntents[id]
    do {
      let value = try await api.request(
        "/api/v0/channels/\(API.segment(id))/read", method: "POST",
        body: .object([
          "throughSequence": .string(through),
          "throughNotificationSequence": .string(notificationCursor),
        ]))
      guard epoch == generation, !Task.isCancelled,
        let index = state.bootstrap?.channels.firstIndex(where: { $0.id == id })
      else { return false }
      var notification = state.bootstrap?.channels[index].notificationState ?? .object([:])
      let acknowledgedMessage = value["lastReadSequence"] == .null
        ? through : value["lastReadSequence"].string
      let acknowledgedActivity = value["lastReadNotificationSequence"] == .null
        ? notificationCursor : value["lastReadNotificationSequence"].string
      let currentMessage = notification["lastReadSequence"].string
      let currentActivity = notification["lastReadNotificationSequence"].string
      // Counts describe the message/activity frontier observed by this request.
      // Read cursors alone do not change when a newer unread item arrives.
      if !MessageMerge.less(acknowledgedMessage, currentMessage),
        !MessageMerge.less(acknowledgedActivity, currentActivity),
        !MessageMerge.less(messageFrontier, unreadMessageFrontier(id)),
        !MessageMerge.less(activityFrontier, notification["notificationCursor"].string) {
        state.bootstrap?.channels[index].unreadCount = value["unreadCount"].int
      }
      notification["lastReadSequence"] = .string(
        MessageMerge.less(currentMessage, acknowledgedMessage) ? acknowledgedMessage : currentMessage)
      notification["lastReadNotificationSequence"] = .string(
        MessageMerge.less(currentActivity, acknowledgedActivity) ? acknowledgedActivity : currentActivity)
      state.bootstrap?.channels[index].notificationState = notification
      #if canImport(UIKit)
        NativeNotifications.shared.apply(channels: channels)
      #endif
      persist()
      do {
        _ = try await writeSidebar(api: api, epoch: epoch,
          accepting: { self.unreadIntents[id] == unreadIntent }) {
          guard self.sidebar["unreadIds"].array.contains(.string(id)) else { return nil }
          var next = self.sidebar
          next["unreadIds"] = .array(next["unreadIds"].array.filter { $0 != .string(id) })
          return next
        }
      } catch {
        if epoch == generation { handle(error, quiet: true) }
      }
      return epoch == generation && !Task.isCancelled
    } catch {
      if epoch == generation { handle(error, quiet: true) }
      return false
    }
  }
  private func unreadMessageFrontier(_ id: String) -> String {
    [latestMessage(id)?.sequence, notifiedLatest[id]].compactMap { $0 }
      .max { MessageMerge.less($0, $1) } ?? "0"
  }
  private func refreshSidebar(api: API, epoch: UUID, timeout: TimeInterval? = nil) async throws {
    let root = try await api.request("/api/v0/settings", timeout: timeout)
    guard epoch == generation, !Task.isCancelled else { throw CancellationError() }
    guard let snapshot = SidebarSettings(root, keeping: sidebar) else { return }
    if let known = sidebarVersion {
      guard let incoming = snapshot.version, known.accepts(incoming) else { return }
    }
    sidebarVersion = snapshot.version
    sidebarKeepsLocalDetails = snapshot.keepsLocalDetails
    applySidebarSnapshot(snapshot.layout)
  }

  private func applySidebarSnapshot(_ snapshot: JSON) {
    let previous = Set(sidebar["unreadIds"].array)
    for id in snapshot["unreadIds"].array where !previous.contains(id) {
      unreadIntents[id.string] = UUID()
    }
    sidebar = snapshot
  }
  /// Apply the caller's changes to the sidebar present when its queued PATCH
  /// starts. Unchanged fields and independently added IDs retain newer values.
  private func rebaseSidebar(_ desired: JSON, from base: JSON, onto current: JSON) -> JSON {
    guard desired != base else { return current }
    if case .object(let fields) = desired, case .object(var result) = current {
      for key in Set(base.object.keys).union(fields.keys) where base.object[key] != fields[key] {
        result[key] = fields[key].map {
          rebaseSidebar($0, from: base[key], onto: current[key])
        }
      }
      return .object(result)
    }
    guard case .array(let items) = desired, case .array(let latest) = current else { return desired }
    let baseIDs = base.array.map(sidebarItemID)
    let desiredIDs = items.map(sidebarItemID)
    let currentIDs = latest.map(sidebarItemID)
    guard [baseIDs, desiredIDs, currentIDs].allSatisfy({
      !$0.contains("") && Set($0).count == $0.count
    }) else { return desired }
    let originals = Dictionary(uniqueKeysWithValues: zip(baseIDs, base.array))
    var values = Dictionary(uniqueKeysWithValues: zip(currentIDs, latest))
    for (id, item) in zip(desiredIDs, items) {
      values[id] = rebaseSidebar(item, from: originals[id] ?? .null, onto: values[id] ?? .null)
    }
    var order = currentIDs
    for change in desiredIDs.difference(from: baseIDs) {
      switch change {
      case .remove(_, let id, _):
        order.removeAll { $0 == id }
      case .insert(let offset, let id, _):
        order.removeAll { $0 == id }
        if let previous = desiredIDs[..<offset].last(where: { order.contains($0) }),
          let index = order.firstIndex(of: previous) {
          order.insert(id, at: index + 1)
        } else if let next = desiredIDs.dropFirst(offset + 1).first(where: { order.contains($0) }),
          let index = order.firstIndex(of: next) {
          order.insert(id, at: index)
        } else {
          order.append(id)
        }
      }
    }
    return .array(order.compactMap { values[$0] })
  }
  private func sidebarItemID(_ item: JSON) -> String {
    item["id"].string.isEmpty ? item.string : item["id"].string
  }
  /// Read clears and UI sidebar mutations share request ordering. A clear must
  /// finish before a newer explicit Mark unread PATCH reaches the server.
  private func writeSidebar(api: API, epoch: UUID,
    refreshAfterWrite: Bool = false,
    accepting: @escaping @MainActor () -> Bool = { true },
    body: @escaping @MainActor () -> JSON?) async throws -> JSON? {
    guard epoch == generation, !Task.isCancelled, accepting() else { return nil }
    let pending = sidebarWrite?.task
    let id = UUID()
    // Finish a submitted write even if its caller is cancelled. Cancelling its
    // transport could release the queue before the server applies the PATCH.
    let task = Task<JSON?, Error> { @MainActor in
      _ = await pending?.result
      guard epoch == generation, accepting(), let next = body() else { return nil }
      if sidebarKeepsLocalDetails, !SidebarSettings.sharedLayoutChanged(sidebar, next) {
        sidebar = next
        return next
      }
      let request = sidebarVersion?.writeBody(next) ?? next
      let saved: JSON
      do {
        saved = try await api.request("/api/v0/settings/sidebar", method: "PATCH", body: request)
      } catch let error as APIError where error.status == 409 {
        guard epoch == generation else { return nil }
        try await refreshSidebar(api: api, epoch: epoch)
        throw error
      }
      guard epoch == generation else { return nil }
      if let version = SidebarLayoutVersion(saved) {
        if let known = sidebarVersion, !known.accepts(version) { return nil }
        sidebarVersion = version
      }
      guard accepting() else { return nil }
      sidebar = sidebarKeepsLocalDetails ? SidebarSettings.mergeSharedLayout(saved, into: next) : saved
      if refreshAfterWrite { await refresh() }
      return epoch == generation ? sidebar : nil
    }
    sidebarWrite = (id, task)
    let result = await task.result
    // Existing view callers assign the returned sidebar. Only the last queued
    // writer may return a value, so an earlier caller cannot reinstall its copy.
    let last = sidebarWrite?.id == id
    if last { sidebarWrite = nil }
    guard epoch == generation, !Task.isCancelled else { return nil }
    let saved = try result.get()
    return last && saved != nil ? sidebar : nil
  }
  func enqueue(_ channel: Channel, draftKey: String? = nil, threadRootID: String? = nil,
    replyRootID: String? = nil) async {
    let key = draftKey ?? channel.id
    let current = draft(key)
    guard
      !current.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        || !current.attachments.isEmpty || !(current.stagedFiles ?? []).isEmpty
    else { return }
    #if canImport(UIKit)
      NativeHaptics.play(.light, source: "message.send")
    #endif
    let input = SendInput(
      content: current.text, attachments: current.attachments,
      replyToMessageId: current.replyTo ?? threadRootID ?? replyRootID,
      isFork: (current.isFork || threadRootID != nil) ? true : nil)
    var next = savedSnapshot
    next.outbox.append(
      PendingSend(
        channelId: channel.id, input: input, stagedFiles: current.stagedFiles ?? [], draftKey: key))
    var emptyDraft = Draft()
    emptyDraft.replyTo = threadRootID ?? replyRootID
    emptyDraft.isFork = threadRootID != nil
    next.drafts[key] = emptyDraft
    do {
      try commit(next)
      // Sending while a stop is still settling moves the conversation on:
      // drop the stop's trace now so it cannot resurface behind this
      // message's reply once that reply ends.
      if isStopping(channel.id) { stoppedNotices[channel.id] = nil }
      await flush()
    } catch {
      #if canImport(UIKit)
        NativeHaptics.failure(error, source: "message.send")
      #endif
      self.error =
        L10n.text("Your message was not queued because it could not be saved. \(error.localizedDescription)")
    }
  }
  /// Forward independently of the recipient's draft, using the durable send queue.
  func forwardAttachment(_ asset: Asset, to channel: Channel) async throws {
    guard phase == .ready, let disk else {
      throw APIError(L10n.text("Connect to your server before forwarding."))
    }
    var next = savedSnapshot
    next.outbox.append(
      PendingSend(channelId: channel.id, input: SendInput(content: "", attachments: [asset])))
    try commit(next)
    #if canImport(UIKit)
      NativeHaptics.play(.light, source: "attachment.forward-send")
    #endif
    await flush()
  }
  func retry(_ id: String) async {
    if let i = state.outbox.firstIndex(where: { $0.id == id }) {
      #if canImport(UIKit)
        NativeHaptics.play(.light, source: "message.retry")
      #endif
      state.outbox[i].failure = nil
      requestedSendIDs.insert(id)
      persist()
    }
    await flush()
  }
  func discard(_ id: String) {
    let files = state.outbox.first(where: { $0.id == id })?.stagedFiles ?? []
    var next = savedSnapshot
    next.outbox.removeAll { $0.id == id }
    do {
      try commit(next)
      for file in files { try? disk?.removeFile(file) }
    } catch {
      #if canImport(UIKit)
        NativeHaptics.failure(error, source: "message.discard")
      #endif
      handle(error)
    }
  }
  /// Recover into an existing draft without sending or losing that draft's content.
  @discardableResult func recoverPending(_ id: String, to channelID: String) -> Bool {
    guard channel(channelID) != nil,
      let pending = state.outbox.first(where: { $0.id == id }),
      channel(pending.channelId) == nil, let disk
    else { return false }
    var next = savedSnapshot
    var draft = next.drafts[channelID] ?? Draft()
    guard
      draft.attachments.count + (draft.stagedFiles?.count ?? 0) + pending.input.attachments.count
        + (pending.stagedFiles?.count ?? 0) <= Draft.maxAttachments
    else {
      error =
        L10n.text("This draft would have more than \(Draft.maxAttachments) attachments. Choose another conversation or remove an attachment from its draft first.")
      return false
    }
    if !pending.input.content.isEmpty {
      draft.text = [draft.text, pending.input.content].filter { !$0.isEmpty }.joined(
        separator: "\n\n")
    }
    draft.attachments += pending.input.attachments
    draft.stagedFiles = (draft.stagedFiles ?? []) + (pending.stagedFiles ?? [])
    next.drafts[channelID] = draft
    next.outbox.removeAll { $0.id == id }
    do {
      try commit(next)
      return true
    } catch {
      handle(error)
      return false
    }
  }
  /// Whether a flush sends this message now: it hasn't failed, and after a timeout it waits
  /// for a requested retry before the same nonce is submitted again.
  private func willSend(_ pending: PendingSend) -> Bool {
    pending.failure == nil && (pending.deliveryUnconfirmed != true || requestedSendIDs.contains(pending.id))
  }
  func flush() async {
    guard let api, !isEnterprisePausedOffline else { return }
    guard !sending else {
      flushRequested = true
      return
    }
    sending = true
    let epoch = generation
    #if canImport(UIKit)
      // Messages already sent from the composer still go out if the user switches apps.
      let endBackgroundTime = state.outbox.contains(where: willSend)
        ? BackgroundTime.begin("Send messages") : nil
      defer { endBackgroundTime?() }
    #endif
    defer {
      if epoch == generation {
        sending = false
        activeSendID = nil
        checkingSendID = nil
        sendRetryCounts = [:]
        if flushRequested {
          flushRequested = false
          Task { await flush() }
        }
      }
    }
    // One request per nonce at a time; after a timeout, reconcile before resubmitting that same nonce.
    for pending in state.outbox where willSend(pending) {
      requestedSendIDs.remove(pending.id)
      activeSendID = pending.id
      sendRetryCounts[pending.id] = 0
      checkingSendID = pending.deliveryUnconfirmed == true ? pending.id : nil
      guard epoch == generation, !Task.isCancelled else { return }
      guard let channel = channel(pending.channelId) else {
        if let index = state.outbox.firstIndex(where: { $0.id == pending.id }) {
          state.outbox[index].failure =
            "This conversation is no longer available. Your unsent message remains saved on this iPhone."
          persist()
        }
        continue
      }
      // Progress extends the stall window, but never the overall cap. Repeated polls,
      // response bytes and re-uploading the same prefix do not count as progress.
      let budget = SendProgressBudget(stall: sendStallTimeout, overall: sendOverallTimeout)
      var backoff: Duration = .milliseconds(500)
      var lastDeliveryStatus: String?
      var submitting = false
      var uncertainBeforeSubmission = false
      sendAttempt: while true {
        guard epoch == generation, !Task.isCancelled else { return }
        guard let current = state.outbox.first(where: { $0.id == pending.id }) else { break }
        do {
          let delivery = try await sendOperation(id: pending.id, epoch: epoch, budget: budget) {
            try await api.get(
              "/api/v0/channels/\(API.segment(channel.id))/message-deliveries/\(API.segment(pending.id))",
              as: DeliveryStatus.self, timeout: budget.overallRemaining())
          }
          guard epoch == generation else { return }
          if let message = delivery.message {
            merge([message], channel: channel.id)
            persist()
            break sendAttempt
          }
          if delivery.status != lastDeliveryStatus {
            if lastDeliveryStatus != nil || delivery.status != "not_found" { budget.progress() }
            lastDeliveryStatus = delivery.status
          }
          if ["pending", "unknown_durability", "accepted"].contains(delivery.status) {
            checkingSendID = pending.id
            if let index = state.outbox.firstIndex(where: { $0.id == pending.id }) {
              state.outbox[index].deliveryUnconfirmed = true
              persist()
            }
            // The server contract returns the durable message for accepted delivery.
            // An accepted-only malformed reply cannot erase the saved local content;
            // keep checking without resubmitting until history or a valid lookup arrives.
            throw SendPollingError.awaitingDelivery
          }
          if delivery.status == "rejected" {
            if let index = state.outbox.firstIndex(where: { $0.id == pending.id }) {
              state.outbox[index].deliveryUnconfirmed = false
            }
            throw APIError(delivery.messageText ?? "The server rejected this message.", status: 422)
          }
          guard delivery.status == "not_found" else {
            throw APIError(L10n.text("The server returned an invalid delivery status."))
          }
          for file in current.stagedFiles ?? [] {
            guard let disk else { throw APIError(L10n.text("The saved attachment is unavailable.")) }
            let bytes = try Data(contentsOf: disk.fileURL(file))
            let (data, _) = try await sendOperation(id: pending.id, epoch: epoch, budget: budget) {
              try await api.raw(
                "/api/v0/assets", method: "POST", data: bytes, contentType: file.mimeType,
                headers: [
                  "x-file-name": file.fileName.addingPercentEncoding(
                    withAllowedCharacters: .alphanumerics) ?? "File"
                ], timeout: budget.overallRemaining(),
                uploadProgress: { budget.uploadProgress(file: file.id, bytes: $0) })
            }
            guard epoch == generation,
              let index = state.outbox.firstIndex(where: { $0.id == pending.id })
            else { return }
            let asset = try JSONDecoder().decode(Asset.self, from: data)
            var next = savedSnapshot
            next.outbox[index].input.attachments.append(asset)
            next.outbox[index].uploadedFileIDs = next.outbox[index].uploadedFileIDs ?? [:]
            next.outbox[index].uploadedFileIDs?[asset.assetId + ":" + asset.fileName] = file.id
            next.outbox[index].stagedFiles?.removeAll { $0.id == file.id }
            try commit(next)
            try? disk.removeFile(file)
            budget.progress()
          }
          guard let committed = state.outbox.first(where: { $0.id == pending.id }) else {
            break sendAttempt
          }
          try budget.check()
          var locatedInput = committed.input
          #if canImport(UIKit)
            let locationOwner = record
            var locationSubmission: LocationSharing.Submission?
            if let locationOwner {
              locationSubmission = try await LocationSharing.shared.prepare(session: locationOwner)
              locatedInput.location = locationSubmission?.location
            }
            let preparedLocation = locationSubmission
          #endif
          guard epoch == generation, !Task.isCancelled else { return }
          try budget.check()
          let input = locatedInput
          guard let index = state.outbox.firstIndex(where: { $0.id == pending.id }) else {
            break sendAttempt
          }
          // Commit uncertainty BEFORE the side effect, including across process termination.
          uncertainBeforeSubmission = committed.deliveryUnconfirmed == true
          var next = savedSnapshot
          next.outbox[index].deliveryUnconfirmed = true
          try commit(next)
          submitting = true
          let targetBot = bot(for: channel)
          let message = try await sendOperation(id: pending.id, epoch: epoch, budget: budget) {
            #if canImport(UIKit)
              if let locationOwner {
                return try await LocationSharing.shared.perform(preparedLocation, session: locationOwner) {
                  try await api.send(channel: channel, bot: targetBot, input: input,
                    timeout: budget.overallRemaining())
                }
              }
            #endif
            return try await api.send(channel: channel, bot: targetBot, input: input,
              timeout: budget.overallRemaining())
          }
          submitting = false
          #if canImport(UIKit)
            let donatedBot = bot(for: channel)
            Task {
              let image = await ConversationDonation.avatar(
                channel: channel, bot: donatedBot, api: api)
              ConversationDonation.donateSent(channel: channel, bot: donatedBot, image: image)
            }
          #endif
          guard epoch == generation else { return }
          merge([message], channel: channel.id)
          persist()
          break sendAttempt
        } catch {
          guard epoch == generation, !Task.isCancelled else { return }
          guard state.outbox.contains(where: { $0.id == pending.id }) else { break sendAttempt }
          if submitting {
            // Explicit validation/auth responses and failures to establish a connection
            // prove this submission failed. Timeouts, connection loss and 5xx do not.
            if Self.definitelyDidNotSubmit(error), !uncertainBeforeSubmission,
              let index = state.outbox.firstIndex(where: { $0.id == pending.id })
            {
              state.outbox[index].deliveryUnconfirmed = false
              persist()
            }
            submitting = false
            if state.outbox.first(where: { $0.id == pending.id })?.deliveryUnconfirmed == true {
              checkingSendID = pending.id
            }
          }
          if Self.canRetrySend(error), !(error is SendPollingError) {
            sendRetryCounts[pending.id, default: 0] += 1
          }
          if Self.canRetrySend(error), budget.remaining > .zero {
            let pause = min(backoff, budget.remaining)
            do { try await Task.sleep(for: pause) } catch { return }
            backoff = min(backoff * 2, .seconds(2))
            continue sendAttempt
          }
          guard !UserFacingError.isCancelled(error) else { return }
          if (error as? APIError)?.unauthorized == true {
            handle(error, quiet: true)
            return
          }
          if let i = state.outbox.firstIndex(where: { $0.id == pending.id }) {
            // A potentially accepted message is not a delivery failure. Leave it parked
            // for explicit Retry (same nonce) or removal by incoming acceptance/history.
            if state.outbox[i].deliveryUnconfirmed != true {
              #if canImport(UIKit)
                NativeHaptics.failure(error, source: "message.send")
              #endif
              state.outbox[i].failure = UserFacingError.message(
                error is SendPollingError ? URLError(.timedOut) : error)
            }
            persist()
          }
          if !(error is SendPollingError) { handle(error, quiet: true) }
        }
        break sendAttempt
      }
    }
  }
  /// Cancellation also stops a hung request when history/events accepted the nonce,
  /// the user discarded it, or the authenticated account changed.
  private func sendOperation<T: Sendable>(
    id: String, epoch: UUID, budget: SendProgressBudget,
    operation: @escaping @Sendable () async throws -> T
  ) async throws -> T {
    try budget.check()
    guard epoch == generation, state.outbox.contains(where: { $0.id == id }) else {
      throw CancellationError()
    }
    let request = Task { try await operation() }
    let watchdog = Task { @MainActor in
      while !Task.isCancelled {
        if epoch != generation || !state.outbox.contains(where: { $0.id == id })
          || budget.remaining <= .zero
        {
          request.cancel()
          return
        }
        do { try await Task.sleep(for: .milliseconds(50)) } catch { return }
      }
    }
    defer { watchdog.cancel(); request.cancel() }
    return try await withTaskCancellationHandler {
      do {
        let result = try await request.value
        try Task.checkCancellation()
        guard epoch == generation, state.outbox.contains(where: { $0.id == id }) else {
          throw CancellationError()
        }
        // A completed acknowledgement is authoritative, including when the
        // deadline passes during its completion. The watchdog bounds requests
        // still in flight; it must not discard a successful response we have.
        return result
      } catch {
        if epoch == generation, state.outbox.contains(where: { $0.id == id }),
          !Task.isCancelled, budget.remaining <= .zero
        {
          throw SendPollingError.deadlineReached
        }
        throw error
      }
    } onCancel: {
      request.cancel()
      watchdog.cancel()
    }
  }
  private static func definitelyDidNotSubmit(_ error: Error) -> Bool {
    if let error = error as? APIError {
      return (400..<500).contains(error.status) && error.status != 408
    }
    guard let error = error as? URLError else { return false }
    switch error.code {
    case .cannotFindHost, .cannotConnectToHost, .dnsLookupFailed, .notConnectedToInternet,
      .internationalRoamingOff, .callIsActive, .dataNotAllowed:
      return true
    default: return false
    }
  }
  private static func canRetrySend(_ error: Error) -> Bool {
    if error is SendPollingError { return true }
    if let error = error as? APIError {
      return error.status == 408 || error.status == 429 || error.status >= 500
    }
    guard let error = error as? URLError else { return false }
    switch error.code {
    case .timedOut, .cannotFindHost, .cannotConnectToHost, .networkConnectionLost,
      .dnsLookupFailed, .notConnectedToInternet, .internationalRoamingOff,
      .callIsActive, .dataNotAllowed, .resourceUnavailable:
      return true
    default: return false
    }
  }
  @discardableResult
  func mutate(
    _ path: String, method: String = "POST", body: JSON? = nil,
    successFeedback: HapticEffect? = nil, feedbackSource: String = "mutation"
  ) async -> JSON? {
    if isEnterprisePausedOffline {
      error = "企业连接已安全暂停，请先恢复企业连接后再继续操作。"
      return nil
    }
    if path == "/api/v0/settings/sidebar", method == "PATCH", let body {
      let epoch = generation
      do {
        let saved = try await saveSidebar(body, from: sidebar)
        #if canImport(UIKit)
          if saved != nil, let successFeedback {
            NativeHaptics.play(successFeedback, source: feedbackSource)
          }
        #endif
        return saved
      } catch {
        if epoch == generation { handle(error) }
        return nil
      }
    }
    guard let api, !busy.contains(path) else { return nil }
    let epoch = generation
    busy.insert(path)
    defer { busy.remove(path) }
    do {
      let result = try await api.request(path, method: method, body: body)
      guard epoch == generation else { return nil }
      if let message = try? result["message"].decode(Message.self) {
        merge([message], channel: message.channelId)
      }
      await refresh()
      guard epoch == generation else { return nil }
      #if canImport(UIKit)
        if let successFeedback { NativeHaptics.play(successFeedback, source: feedbackSource) }
      #endif
      return result
    } catch {
      if epoch == generation {
        handle(error)
        #if canImport(UIKit)
          NativeHaptics.failure(error, source: feedbackSource)
        #endif
      }
      return nil
    }
  }
  func acknowledgeMemoryChanges(_ botID: String) {
    unseenMemoryBots.remove(botID)
  }

  /// Reads and native form writes share account-generation and session-expiry handling.
  func request(
    _ path: String, method: String = "GET", body: JSON? = nil, query: [String: String] = [:],
    timeout: TimeInterval? = nil
  ) async throws -> JSON {
    guard let api else { throw APIError(L10n.text("Sign in to continue."), status: 401) }
    let epoch = generation
    do {
      let result = try await api.request(
        path, method: method, body: body, query: query, timeout: timeout)
      guard epoch == generation, !Task.isCancelled else { throw CancellationError() }
      return result
    } catch {
      guard epoch == generation else { throw CancellationError() }
      if (error as? APIError)?.unauthorized == true { handle(error) }
      throw error
    }
  }

  func outcomeInbox(category: String? = nil, cursor: String? = nil) async throws -> OutcomeInboxPage? {
    try await fetchOutcomeInbox(query: API.outcomeInboxQuery(category: category, cursor: cursor))
  }
  func needsMeTodos(cursor: String? = nil) async throws -> MobileTodoPage? {
    try await withTodoAPI { try await $0.needsMeTodos(cursor: cursor) }
  }
  func actOnTodo(_ item: MobileTodo, action: MobileTodoAction, snoozeUntil: Date? = nil) async throws {
    try await withTodoAPI { try await $0.actOnTodo(item, action: action, snoozeUntil: snoozeUntil) }
  }
  /// The to-do's body, which the collection leaves out.
  func todoNote(_ id: String) async throws -> String {
    try await withTodoAPI { try await $0.outcomeDetail(id: id).description }
  }
  private func withTodoAPI<Value>(_ operation: (API) async throws -> Value) async throws -> Value {
    guard let api else { throw APIError(L10n.text("Sign in to continue."), status: 401) }
    let epoch = generation
    do {
      let value = try await operation(api)
      guard epoch == generation, !Task.isCancelled else { throw CancellationError() }
      return value
    } catch {
      guard epoch == generation else { throw CancellationError() }
      if (error as? APIError)?.unauthorized == true { handle(error) }
      throw error
    }
  }

  func hasPendingOutcomes() async throws -> Bool {
    try await fetchOutcomeInbox(query: ["status": "pending", "limit": "1"])?.hasPendingActions ?? false
  }
  private func fetchOutcomeInbox(query: [String: String]) async throws -> OutcomeInboxPage? {
    do { return try await fetch("/api/v0/outcome-inbox", as: OutcomeInboxPage.self, query: query) }
    catch let error as APIError where error.status == 404 { return nil }
  }
  func readOutcomeDetail(_ id: String) async throws -> OutcomeDetail {
    do { return try await fetch("/api/v0/outcomes/\(API.segment(id))", as: OutcomeDetail.self) }
    catch {
      if (error as? APIError)?.unauthorized == true,
        let url = URL(string: "outcomego://app/v1/outcomes?id=\(id)") { pendingDeepLink = url }
      throw error
    }
  }
  func outcomeDecision(_ id: String) async throws -> OutcomeDecision {
    do { return try await fetch("/api/v0/decisions/\(API.segment(id))", as: OutcomeDecision.self) }
    catch {
      if (error as? APIError)?.unauthorized == true,
        let url = URL(string: "outcomego://app/v1/outcomes/decision?id=\(id)") { pendingDeepLink = url }
      throw error
    }
  }
  func resolveOutcomeDecision(_ id: String, input: ResolveOutcomeDecision) async throws -> OutcomeDecisionResolution {
    do { return try await request("/api/v0/decisions/\(API.segment(id))/resolve", method: "POST", body: .encode(input))
      .decode(OutcomeDecisionResolution.self) }
    catch {
      if (error as? APIError)?.unauthorized == true,
        let url = URL(string: "outcomego://app/v1/outcomes/decision?id=\(id)") { pendingDeepLink = url }
      throw error
    }
  }

  /// Whether the owner switched goal management on; nil when the server predates the switch.
  func outcomesEnabled() async throws -> Bool? {
    do { return try await fetch("/api/v0/feature-settings", as: FeatureSettings.self).outcomesEnabled ?? false }
    catch let error as APIError where error.status == 404 { return nil }
  }

  func listOutcomes(cursor: String? = nil) async throws -> OutcomeListPage? {
    do {
      return try await fetch(
        API.outcomesPath, as: OutcomeListPage.self, query: API.outcomeGoalsQuery(cursor: cursor))
    }
    catch let error as APIError where error.status == 404 { return nil }
  }

  func outcomeThread(_ id: String) async throws -> OutcomeThreadView {
    try await fetch(API.outcomeThreadPath(id), as: OutcomeThreadView.self)
  }

  func adoptOutcomePrereview(_ id: String, input: AdoptPrereviewRequest) async throws -> OutcomeDetail {
    try await request(API.outcomeAdoptPrereviewPath(id), method: "POST", body: .encode(input))
      .decode(OutcomeDetail.self)
  }

  /// The owner's words go to the goal's bot unchanged; the call returns once the turn is queued.
  func sendOutcomeThreadMessage(_ id: String, input: SendOutcomeThreadMessage) async throws -> OutcomeThreadTurn {
    try await request("\(API.outcomeThreadPath(id))/messages", method: "POST", body: .encode(input))
      .decode(OutcomeThreadTurn.self)
  }

  /// Hands a new goal to the chosen bot; the bot decides whether to ask or to write a contract.
  func createOutcome(_ input: CreateOutcome) async throws -> CreatedOutcome {
    try await request(API.outcomesPath, method: "POST", body: .encode(input))
      .decode(CreatedOutcome.self)
  }

  func fetch<T: Decodable>(_ path: String, as type: T.Type, query: [String: String] = [:])
    async throws -> T
  {
    try await request(path, query: query).decode(type)
  }
  @discardableResult
  func saveSidebar(_ desired: JSON, from base: JSON) async throws -> JSON? {
    guard let api else { throw APIError(L10n.text("Sign in to continue."), status: 401) }
    try Task.checkCancellation()
    let previousUnread = Set(base["unreadIds"].array)
    for id in desired["unreadIds"].array where !previousUnread.contains(id) {
      unreadIntents[id.string] = UUID()
    }
    let epoch = generation
    do {
      return try await writeSidebar(api: api, epoch: epoch, refreshAfterWrite: true) {
        self.rebaseSidebar(desired, from: base, onto: self.sidebar)
      }
    } catch {
      if epoch == generation, (error as? APIError)?.unauthorized == true { handle(error) }
      throw error
    }
  }

  func markUnread(_ id: String) async {
    guard let api, !Task.isCancelled else { return }
    // Record the targeted action even if this chat is already marked unread.
    unreadIntents[id] = UUID()
    let epoch = generation
    do {
      _ = try await writeSidebar(api: api, epoch: epoch, refreshAfterWrite: true) {
        var next = self.sidebar
        var ids = next["unreadIds"].array
        if !ids.contains(.string(id)) { ids.append(.string(id)) }
        next["unreadIds"] = .array(ids)
        return next
      }
    } catch {
      if epoch == generation { handle(error) }
    }
  }
  func togglePin(_ id: String) async {
    var next = sidebar
    var values = pins
    if values.contains(id) { values.removeAll { $0 == id } } else { values.append(id) }
    next["pinnedIds"] = .array(values.map(JSON.string))
    if let result = await mutate("/api/v0/settings/sidebar", method: "PATCH", body: next) {
      sidebar = result
    }
  }
  func open(_ channelID: String, messageID: String? = nil) async {
    focusedNotification = nil
    let epoch = generation
    let opening = UUID()
    navigationGeneration = opening
    if let messageID {
      guard await loadContext(channelID, messageID: messageID, opening: opening) else { return }
    }
    guard epoch == generation, navigationGeneration == opening, !Task.isCancelled else { return }
    focusedMessage = messageID
    showConversation(channelID, fetched: messageID != nil)
  }
  /// A notification opens its message even when this chat is already showing
  /// an older search window. Cached visible messages need no network round trip.
  func openNotification(_ channelID: String, messageID: String?, sequence: String?) async {
    let epoch = generation
    let opening = UUID()
    navigationGeneration = opening
    openingNotification = opening
    defer { if openingNotification == opening { openingNotification = nil } }
    noteNotified(channelID, sequence: sequence)
    let cached = messages(channelID).first {
      messageID == nil ? $0.sequence == sequence : $0.id == messageID
    }
    let cachedVisible = cached.map {
      hasCachedHistory(channelID) && historyWindows[channelID]?.contains($0) == true
        && !$0.metadata["branched"].bool
    } == true
    var resolvedID = messageID ?? cached?.id
    if resolvedID == nil, let preview = latestMessage(channelID), preview.sequence == sequence {
      resolvedID = preview.id
    }
    // Own the whole opening, including a legacy lookup and its follow-on fetch.
    // Cached targets keep the current ownership so its adjacent pages can finish.
    let request = cachedVisible ? historyOpenings[channelID] : UUID()
    if !cachedVisible {
      historyOpenings[channelID] = request
      if resolvedID == nil, let value = NotificationReads.sequence(sequence ?? ""),
        let number = UInt64(value), number < UInt64.max, let api {
        do {
          // Legacy pushes carry a sequence instead of an ID. Resolve that row
          // directly, even when hundreds of newer messages now follow it.
          let page = try await api.get(
            "/api/v0/channels/\(API.segment(channelID))/history", as: History.self,
            query: ["before": String(number + 1), "limit": "1"])
          guard epoch == generation, navigationGeneration == opening, !Task.isCancelled,
            historyOpenings[channelID] == request else { return }
          guard page.channelId == channelID,
            let target = page.messages.first(where: { $0.sequence == value }) else {
            throw APIError(L10n.text("This message is no longer available."), status: 404)
          }
          resolvedID = target.id
        } catch {
          if epoch == generation, navigationGeneration == opening, !Task.isCancelled,
            historyOpenings[channelID] == request { handle(error) }
          return
        }
      }
      if let resolvedID {
        guard await loadContext(channelID, messageID: resolvedID, opening: opening,
          historyOpening: request) else { return }
      } else {
        // An alert without a usable message identity still opens the chat.
        guard await loadLatest(channelID, opening: opening, historyOpening: request) else { return }
      }
    }
    guard epoch == generation, navigationGeneration == opening, !Task.isCancelled,
      historyOpenings[channelID] == request else { return }
    let target = messages(channelID).first {
      resolvedID == nil ? $0.sequence == sequence : $0.id == resolvedID
    }
    focusedNotification = target?.id
    focusedMessage = target?.id
    showConversation(channelID, fetched: !cachedVisible)
  }
  func deepLink(_ url: URL) async {
    if let invite = parseEnterpriseInviteUrl(url.absoluteString) {
      await handleEnterpriseInvite(invite)
      return
    }
    if OutcomeLinkTarget.parse(url) != nil {
      pendingDeepLink = url
      pendingOutcomeNotificationScope = nil
      await routePendingDeepLink()
      return
    }
    let parts = url.pathComponents.filter { $0 != "/" }
    guard ["outcomego", "outcomego-swift"].contains(url.scheme ?? ""), url.host == "chat",
      parts.count == 1, let id = parts.first else { return }
    pendingOutcomeNotificationScope = nil
    outcomeNavigation = nil
    guard phase == .ready else {
      pendingDeepLink = url
      return
    }
    let message = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first {
      $0.name == "messageId"
    }?.value
    await open(id, messageID: message)
  }

  /// Probes an enterprise invite link's target Hub WITHOUT attaching any bearer token from any
  /// existing space, verifies `serverKind == .enterpriseHub`, and shows an explicit confirmation sheet.
  private func handleEnterpriseInvite(_ target: EnterpriseInviteTarget) async {
    do {
      let probe = try API(server: target.hubUrl, token: nil, timeout: 15, spaceIntent: .enterprise)
      let config = try await probe.probeAuthConfig(timeout: 15)
      try validateEnterpriseEndpointIntent(connectToEnterprise: true, authConfig: config)
      let release = try? await probe.fetchSystemVersion(timeout: 4)
      let compatibility = ServerUpdatePolicy.evaluateEnterprise(
        clientVersion: API.defaultClientVersion,
        employeeInstance: nil,
        hubRequirement: config.compatibility,
        hubRelease: release
      )
      guard compatibility.allowed else {
        enterpriseConnectionState = .blocked
        enterpriseBlock = buildEnterpriseBlock(
          server: target.hubUrl,
          enterpriseName: config.space?.enterpriseName ?? target.expectedEnterpriseName,
          result: compatibility
        )
        return
      }
      let enterpriseId = config.space?.enterpriseId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      let verifiedName =
        config.space?.enterpriseName?.trimmingCharacters(in: .whitespacesAndNewlines)
        ?? target.expectedEnterpriseName
        ?? ServerAddressText.authority(target.hubUrl)
      pendingEnterpriseInvite = PendingEnterpriseInvite(
        target: target,
        verifiedEnterpriseId: enterpriseId,
        verifiedEnterpriseName: verifiedName,
        authConfig: config,
        hubRelease: release
      )
    } catch {
      let message =
        (error as? EndpointValidationFailure)?.message
        ?? "无法验证企业邀请链接目标，请向企业管理员核对链接来源。"
      if phase == .ready {
        self.error = message
      } else {
        self.authError = message
      }
    }
  }

  func dismissEnterpriseInvite() {
    pendingEnterpriseInvite = nil
  }

  /// Confirmed by the user from `EnterpriseInviteConfirmationSheet`: clears active in-memory space
  /// state and enters independent authentication for the verified enterprise Hub.
  func confirmEnterpriseInvite(_ invite: PendingEnterpriseInvite) {
    pendingEnterpriseInvite = nil
    if phase == .ready {
      teardownActiveSpace(preserveCredentials: true, targetEnterprise: true)
    } else {
      cancelAuthentication()
      connectToEnterprise = true
    }
    server = invite.target.hubUrl
    validatedServer = invite.target.hubUrl
    validatedAuthConfig = invite.authConfig
    validatedEnterpriseId = invite.verifiedEnterpriseId
    validatedEnterpriseName = invite.verifiedEnterpriseName
    pendingInviteToken = invite.target.inviteToken
    authError = nil
    authPath = [.endpoint, .credentials]
  }
  private func routePendingDeepLink() async {
    guard phase == .ready, let url = pendingDeepLink else { return }
    pendingDeepLink = nil
    if let target = OutcomeLinkTarget.parse(url) {
      let notificationScope = pendingOutcomeNotificationScope
      pendingOutcomeNotificationScope = nil
      if let notificationScope {
        guard let record, NativeNotifications.scope(record) == notificationScope else { return }
      }
      outcomeNavigation = target
    } else { await deepLink(url) }
  }
  func openOutcomeNotification(_ target: OutcomeLinkTarget, scope: String) async {
    pendingDeepLink = target.url
    pendingOutcomeNotificationScope = scope
    await routePendingDeepLink()
  }
  func consumeOutcomeNavigation() { outcomeNavigation = nil }
  func setSystemDiscoveryEnabled(_ enabled: Bool) {
    guard let record, !testing else { return }
    systemDiscoveryEnabled = enabled
    SystemDiscovery.shared.setEnabled(enabled, session: record, state: savedSnapshot)
  }

  /// Called by OpenIntent and the Siri draft flow. Validate saved identifiers
  /// against the live account before touching navigation or the existing draft.
  func openSystemItem(_ value: String, draft text: String? = nil, attachments: [Asset] = [],
    recordVoiceNote: Bool = false) async throws {
    let opening = UUID()
    systemOpenGeneration = opening
    systemVoiceRequestID = recordVoiceNote ? opening : nil
    defer { if systemVoiceRequestID == opening { systemVoiceRequestID = nil } }
    // A saved Bot already identifies a locally known destination. Bring up its
    // cached chat without waiting for bootstrap; normal foreground sync updates
    // it independently. Drafting and message lookup keep their live validation.
    if text == nil, attachments.isEmpty,
      try await openCachedBot(value, recordVoiceNote: recordVoiceNote, requestID: opening) { return }
    let client = try await SystemIntentClient.connect()
    guard opening == systemOpenGeneration else { throw CancellationError() }
    guard let id = SystemEntityID(value), id.scope == client.scope,
      [.bot, .conversation, .message].contains(id.kind) else {
      throw APIError(L10n.text("This item belongs to a different OutcomeGo account. Choose it again."))
    }
    let target = try client.destination(value, kind: id.kind)
    if recordVoiceNote {
      guard id.kind == .bot else { throw APIError(L10n.text("Choose a Bot to record a voice note.")) }
      guard client.bootstrap.runtime["transcription"].string == "configured" else {
        throw APIError(L10n.text("Configure voice notes in OutcomeGo Settings before recording."))
      }
    }
    if phase == .starting {
      pendingSystemItem = (value, text, attachments, recordVoiceNote, .now, opening)
      return
    }
    guard phase == .ready, systemScope == client.scope else {
      throw APIError(L10n.text("Connect to this OutcomeGo account before opening its content."))
    }
    if id.kind == .bot, text == nil {
      guard try botVoiceLaunch.canOpen(target.id) else { return }
    }
    // Refresh the directory so a newly created Bot can be opened immediately.
    apply(client.bootstrap)
    if let text {
      var existing = draft(target.id)
      guard existing.attachments.count + (existing.stagedFiles?.count ?? 0) + attachments.count <= Draft.maxAttachments else {
        throw APIError(L10n.text("This conversation’s draft already has attachments. Send or clear it first."))
      }
      if !text.isEmpty { existing.text += (existing.text.isEmpty ? "" : "\n") + text }
      existing.attachments += attachments
      saveDraft(existing, channel: target.id)
    }
    await open(target.id, messageID: id.kind == .message ? id.localID : nil)
    guard opening == systemOpenGeneration else { throw CancellationError() }
    if id.kind == .bot, text == nil {
      botVoiceLaunch.open(scope: client.scope, channelID: target.id, record: recordVoiceNote)
    }
    if id.kind == .message, focusedMessage != id.localID {
      throw APIError(L10n.text("This message could not be opened. It may have been removed."))
    }
  }

  private func openCachedBot(_ value: String, recordVoiceNote: Bool, requestID: UUID) async throws -> Bool {
    guard let id = SystemEntityID(value), id.kind == .bot else { return false }
    let session = try SystemIntentClient.savedSession()
    let scope = SystemEntityID.scope(for: session)
    guard id.scope == scope else {
      throw APIError(L10n.text("This item belongs to a different OutcomeGo account. Choose it again."))
    }
    if phase == .starting {
      pendingSystemItem = (value, nil, [], recordVoiceNote, .now, requestID)
      return true
    }
    guard phase == .ready, systemScope == scope,
      record?.server == session.server, record?.userID == session.userID,
      record?.token == session.token else {
      throw APIError(L10n.text("Connect to this OutcomeGo account before opening its content."))
    }
    guard let bootstrap = state.bootstrap,
      let target = ShareDirectory.destinations(bootstrap).first(where: {
        $0.id == id.channelID && $0.bot?.id == id.localID && $0.bot?.status != "archived"
      }) else { return false }
    // If configuration is not cached yet, a fresh response may enable voice
    // notes. An already configured composer can begin recording immediately.
    if recordVoiceNote, bootstrap.runtime["transcription"].string != "configured" { return false }
    guard try botVoiceLaunch.canOpen(target.id) else { return true }
    await open(target.id)
    guard requestID == systemOpenGeneration else { throw CancellationError() }
    botVoiceLaunch.open(scope: scope, channelID: target.id, record: recordVoiceNote)
    return true
  }

  /// Leaving the app cancels an unconsumed request, including a live lookup or
  /// a queued cold-start replay. Returning later must not open the microphone.
  func cancelPendingVoiceRecording() {
    if systemVoiceRequestID == systemOpenGeneration { systemOpenGeneration = UUID() }
    if let pending = pendingSystemItem, pending.record {
      if pending.requestID == systemOpenGeneration { systemOpenGeneration = UUID() }
      pendingSystemItem = nil
    }
    botVoiceLaunch.cancelPending()
  }

  func takeBotRecording(for memo: VoiceMemoController, channelID: String,
    key: String, visible: Bool) -> Bool {
    guard visible, botVoiceLaunch.pending != nil else { return false }
    do {
      guard let record else { throw APIError(L10n.text("Connect before recording to a Bot.")) }
      try SystemIntentClient.validateSession(record)
    } catch {
      cancelPendingVoiceRecording()
      self.error = UserFacingError.message(error)
      return false
    }
    return botVoiceLaunch.takeRecording(for: memo, scope: systemScope,
      channelID: channelID, key: key, visible: visible)
  }

  #if canImport(UIKit)
    func refreshLocationSharing() async throws {
      guard let record else { return }
      try await LocationSharing.shared.refreshAvailability(session: record)
    }
    func setLocationSharing(_ enabled: Bool) async throws {
      guard let record else { throw CancellationError() }
      try await LocationSharing.shared.setEnabled(enabled, session: record)
    }
  #endif

  private func clearSystemContent() {
    #if canImport(UIKit)
      LocationSharing.shared.bind(nil)
      VoiceMemoSessions.reset()
    #endif
    systemOpenGeneration = UUID()
    systemVoiceRequestID = nil
    botVoiceLaunch.reset()
    SystemDiscovery.shared.clear(removeTransfers: true, transferScope: systemScope)
    systemScope = nil
    systemDiscoveryEnabled = false
    systemDraft = nil
    pendingSystemItem = nil
  }
  func signOut() async {
    guard let api, !busy.contains("sign-out") else { return }
    // Fence any in-flight switch/add: it must not land after sign-out and
    // resurrect a session the user just left.
    cancelAuthentication()
    busy.insert("sign-out")
    #if canImport(UIKit)
      // Fence delayed fixes before notification retirement or remote sign-out awaits.
      LocationSharing.shared.bind(nil)
    #endif
    defer { busy.remove("sign-out") }
    do {
      let exitingHash = record?.partitionHash
      let wasEnterprise = record?.isEnterprise == true
      stopLiveVoice()
      mobileNetworkProvider.stop(revokeConsent: false)
      // Capture remote cleanup now, commit it only after the local clear
      // succeeds; it then runs in the background so an unreachable server
      // cannot trap the user in a signed-in session.
      #if canImport(UIKit)
        let pendingRetire = NativeNotifications.shared.prepareRetire()
      #endif
      if !testing { try SecureSession.clear() }
      if !testing, let exitingHash { try SecureSession.clear(partitionHash: exitingHash) }
      #if canImport(UIKit)
        NativeNotifications.shared.commitRetire(pendingRetire)
      #endif
      if api.token != nil {
        let remote = api
        Task { try? await remote.signOut() }
      }
      // Sign-out removes this server's saved entry too, unlike expiry which
      // keeps it for prefill; clearing the session alone would leave the
      // entry and its token behind.
      if let currentServerID {
        savedServers.removeAll { $0.id == currentServerID }
        persistSavedServers()
      }
      clearSystemContent()
      #if canImport(UIKit)
        NativeNotifications.shared.reset()
        ConversationDonation.forgetAll()
      #endif
      lifecycle?.cancel()
      lifecycle = nil
      stopBackgroundHistories()
      generation = UUID()
      activeSendID = nil
      checkingSendID = nil
      stopPersistence()
      var cleanupFailure: String?
      do { try disk?.clear() } catch {
        cleanupFailure =
          "You are signed out, but some cached files could not be removed. Restart the app and try again."
      }
      state = SavedState()
      record = nil
      workspaceModelPolicy = nil
      enterpriseBlock = nil
      enterprisePauseReason = nil
      enterpriseConnectionState = .signedOut
      stateSyncs.removeAll()
      awaitingInitialSync = false
      self.api = nil
      disk = nil
      phase = .signedOut
      navigation = []
      landing = nil
      activeChannel = nil
      online = false
      cancelConnectionCheck()
      connectionUnavailable = false
      connectToEnterprise = wasEnterprise
      authPath = []
      authError = cleanupFailure
      validatedServer = nil
    } catch {
      self.error = UserFacingError.message(error)
      #if canImport(UIKit)
        if let record {
          LocationSharing.shared.bind(record)
          NativeNotifications.shared.bind(record)
          await NativeNotifications.shared.resume()
        }
      #endif
    }
  }
  func beginReauthentication() {
    let defaults = UserDefaults.standard
    defaults.set(true, forKey: LocalDataReset.pendingKey)
    // The saved list goes first: even if the wipe below throws, the sign-in
    // screen must not still offer the servers being erased.
    savedServers = []
    stopLiveVoice()
    clearSystemContent()
    lifecycle?.cancel()
    lifecycle = nil
    stopBackgroundHistories()
    generation = UUID()
    activeSendID = nil
    checkingSendID = nil
    cancelAuthentication()
    #if canImport(UIKit)
      NativeNotifications.shared.forgetLocally()
    #endif
    stopPersistence()
    phase = .signedOut
    record = nil
    workspaceModelPolicy = nil
    enterpriseBlock = nil
    enterprisePauseReason = nil
    enterpriseConnectionState = .signedOut
    connectToEnterprise = false
    stateSyncs.removeAll()
    awaitingInitialSync = false
    api = nil
    disk = nil
    state = SavedState()
    histories = [:]
    historyLoadFailures.removeAll()
    historyWindows = [:]
    historyOpenings = [:]
    caughtUpThrough = [:]
    catchUpPending = []
    navigation = []
    landing = nil
    activeChannel = nil
    focusedMessage = nil
    focusedRoutine = nil
    pendingDeepLink = nil
    pendingOutcomeNotificationScope = nil
    outcomeNavigation = nil
    busy = []
    sending = false
    online = false
    cancelConnectionCheck()
    connectionUnavailable = false
    server = ""
    userName = ""
    validatedServer = nil
    error = nil
    authPath = [.endpoint]
    do {
      try finishPendingLocalReset()
      authError = nil
    } catch {
      // A failed wipe never restores the old session, including after a relaunch.
      authError = UserFacingError.message(error)
    }
  }
  private func finishPendingLocalReset() throws {
    let defaults = UserDefaults.standard
    guard defaults.bool(forKey: LocalDataReset.pendingKey) else { return }
    do {
      // Clear the in-memory list before the Keychain wipe: if clearAll
      // throws, no erased server may remain tappable in memory.
      savedServers = []
      if !testing { try SecureSession.clearAll() }
      savedServersLoadFailed = false
      var directories = [testDirectory]
      #if canImport(UIKit)
        if !testing {
          // Clear every account's sandbox data.
          directories = [.applicationSupportDirectory, .cachesDirectory, .documentDirectory]
            .flatMap { FileManager.default.urls(for: $0, in: .userDomainMask) }
          directories.append(FileManager.default.temporaryDirectory)
        }
      #endif
      try LocalDataReset.erase(directories: directories)
      #if canImport(UIKit)
        ConversationDonation.forgetAll()
      #endif
      URLCache.shared.removeAllCachedResponses()
      HTTPCookieStorage.shared.cookies?.forEach { HTTPCookieStorage.shared.deleteCookie($0) }
      if let domain = Bundle.main.bundleIdentifier {
        defaults.removePersistentDomain(forName: domain)
      }
      defaults.removeObject(forKey: LocalDataReset.pendingKey)
    } catch {
      // Keep the marker until every step succeeds; a new connection must not
      // reuse any account's data after a partially completed Re-auth.
      throw APIError(L10n.text("Couldn't finish clearing local data. Tap Connect to retry, or restart the app."))
    }
  }
  func handle(_ error: Error, quiet: Bool = false) {
    if error is CancellationError || (error as? URLError)?.code == .cancelled { return }
    // While the add/reauthenticate flow is up (phase signedOut on top of a
    // live session), a late 401 from the old server must not tear down that
    // session or hijack the form; the auth flow owns its own errors.
    if phase != .ready, (error as? APIError)?.unauthorized == true { return }
    let apiError = error as? APIError
    let isEnterpriseRevocation =
      isEnterpriseSpace && apiError?.status == 403
      && (apiError?.enterpriseCode == nil
        || apiError?.enterpriseCode == .enterpriseSessionRevoked
        || apiError?.enterpriseCode == .enterpriseMemberBlocked)
    if let apiError, isEnterpriseSpace,
      let block = enterpriseBlockFrom(
        apiError,
        server: record?.server ?? server,
        enterpriseName: activeEnterpriseName
      )
    {
      enterpriseConnectionState = .blocked
      enterpriseBlock = block
      return
    }
    if apiError?.unauthorized == true || isEnterpriseRevocation {
      let revokedPartition = record?.partitionHash
      let wasEnterprise = record?.isEnterprise == true
      let revokedEnterpriseName = activeEnterpriseName
      stopLiveVoice()
      clearSystemContent()
      #if canImport(UIKit)
        NativeNotifications.shared.reset()
      #endif
      lifecycle?.cancel()
      lifecycle = nil
      stopBackgroundHistories()
      cancelConnectionCheck()
      connectionUnavailable = false
      generation = UUID()
      connecting = false
      connectingServerID = nil
      activeSendID = nil
      checkingSendID = nil
      flushPersistence()
      stopPersistence()
      api = nil
      outcomeNavigation = nil
      state = SavedState()
      disk = nil
      record = nil
      workspaceModelPolicy = nil
      enterpriseBlock = nil
      enterprisePauseReason = nil
      enterpriseConnectionState = .signedOut
      phase = .signedOut
      stateSyncs.removeAll()
      awaitingInitialSync = false
      navigation = []
      landing = nil
      // Keep the saved entry for prefill, but its token is dead. A server
      // that turned auth on since saving must offer sign-in, not loop.
      var persisted = true
      if let index = savedServers.firstIndex(where: { $0.id == currentServerID }) {
        savedServers[index].token = nil
        savedServers[index].mode = "required"
        persisted = persistSavedServers()
      }
      // The session is dead: drop the record so "Back to ..." cannot
      // resurrect it, and clear its space partition.
      record = nil
      userName = ""
      if !testing, let revokedPartition {
        // Keep the entry (without its token) for prefilled re-login; it stays the
        // active pointer so a restart prefills the same space.
        try? SecureSession.expire(partitionHash: revokedPartition)
        try? SecureSession.setActivePartition(revokedPartition)
      }
      connectToEnterprise = wasEnterprise
      validatedServer = server
      validatedEnterpriseName = revokedEnterpriseName
      authPath = [.endpoint, .credentials]
      // Mid-setup there are no drafts yet; signing in again resumes setup where it was.
      if wasEnterprise {
        authError =
          apiError?.status == 403
          ? "企业账号访问权限已停权或被撤销，已清理当前企业会话，请重新登录或联系企业管理员。"
          : "企业会话已失效，已清理当前企业分区凭据，请重新登录。"
      } else {
        authError =
          onboarding == .showing
          ? "You were signed out. Sign in again to continue."
          : "Your session expired. Sign in again. Your drafts are saved on this iPhone."
      }
      // A persist failure above already set the global error; keep it visible.
      if persisted { self.error = nil }
    } else {
      if error is URLError || ((error as? APIError)?.status ?? 0) >= 500 {
        if isEnterpriseSpace {
          // Fail-Closed: enterprise network/5xx outage immediately pauses controlled actions
          // without ever falling back to a personal server.
          enterpriseConnectionState = .enterprisePausedOffline
          enterprisePauseReason = UserFacingError.message(error)
          online = false
          connectionUnavailable = true
          syncUnavailable = true
        } else {
          // A timed-out long poll or a failing endpoint does not establish an
          // outage. Confirm it independently before showing a connection warning.
          confirmConnectionFailure()
          syncUnavailable = true
        }
      } else if error is DecodingError {
        // A reachable server can return data this client cannot decode.
        syncUnavailable = true
      }
      if !quiet { self.error = UserFacingError.message(error) }
    }
  }

  private func cancelConnectionCheck() {
    connectionCheck?.cancel()
    connectionCheck = nil
    connectionCheckID = nil
  }

  private func recordReachable(epoch: UUID) {
    guard epoch == generation, phase == .ready, !Task.isCancelled else { return }
    cancelConnectionCheck()
    online = true
    connectionUnavailable = false
  }

  func retryConnection() {
    confirmConnectionFailure(immediately: true)
  }

  private func confirmConnectionFailure(immediately: Bool = false) {
    if immediately { cancelConnectionCheck() }
    guard connectionCheck == nil, phase == .ready, foreground, let api else { return }
    let epoch = generation
    let checkID = UUID()
    // A new warning requires sustained failure. Once an outage is already
    // visible, a user retry only needs one bounded check to recover promptly.
    let attempts = connectionUnavailable ? 1 : 3
    connectionCheckID = checkID
    connectionCheck = Task { [weak self] in
      defer {
        if let self, self.connectionCheckID == checkID {
          self.connectionCheck = nil
          self.connectionCheckID = nil
        }
      }
      // Let short transitions recover without flashing a warning. Successful
      // requests cancel this check, including an in-flight probe's stale result.
      if !immediately {
        do { try await Task.sleep(for: .seconds(1)) } catch { return }
      }
      var reachable = false
      for attempt in 0..<attempts {
        if attempt > 0 {
          do { try await Task.sleep(for: .seconds(1)) } catch { return }
        }
        guard !Task.isCancelled, self?.generation == epoch,
          self?.connectionCheckID == checkID, self?.foreground == true
        else { return }
        do {
          // An ordinary API observer would cancel this task on its own success.
          let probe = try API(server: api.baseURL.absoluteString, token: api.token)
          _ = try await probe.raw("/api/auth/config", timeout: 5)
          reachable = true
        } catch {
          guard !UserFacingError.isCancelled(error) else { return }
          if let response = error as? APIError, (100..<500).contains(response.status) {
            reachable = true
          } else if !(error is URLError) && ((error as? APIError)?.status ?? 0) < 500 {
            return
          }
        }
        if reachable { break }
      }
      guard let self, !Task.isCancelled, self.generation == epoch,
        self.connectionCheckID == checkID, self.phase == .ready, self.foreground
      else { return }
      self.connectionCheck = nil
      self.connectionCheckID = nil
      if reachable {
        self.recordReachable(epoch: epoch)
        // A user retry bypasses the poll's backoff and reconciles fresh state.
        if immediately { self.startEvents() }
      } else {
        self.online = false
        self.connectionUnavailable = true
        self.syncUnavailable = true
      }
    }
  }
}

private enum SendPollingError: Error { case awaitingDelivery, deadlineReached }

/// Shared with URLSession's delegate queue. Only increasing bytes per staged file
/// refresh the stall deadline, so retrying the same upload prefix cannot keep it alive.
private final class SendProgressBudget: @unchecked Sendable {
  private let lock = NSLock()
  private let clock = ContinuousClock()
  private let stall: Duration
  private let overallDeadline: ContinuousClock.Instant
  private var lastProgress: ContinuousClock.Instant
  private var uploaded: [String: Int64] = [:]
  init(stall: Duration, overall: Duration) {
    self.stall = stall
    self.lastProgress = clock.now
    self.overallDeadline = clock.now.advanced(by: overall)
  }
  var remaining: Duration {
    lock.withLock {
      clock.now.duration(to: min(overallDeadline, lastProgress.advanced(by: stall)))
    }
  }
  func check() throws {
    guard remaining > .zero else { throw SendPollingError.deadlineReached }
  }
  func overallRemaining() throws -> TimeInterval {
    try check()
    let parts = clock.now.duration(to: overallDeadline).components
    return max(0.001, Double(parts.seconds) + Double(parts.attoseconds) / 1e18)
  }
  func progress() {
    lock.withLock {
      // A late callback cannot resurrect an already stalled attempt.
      if clock.now < lastProgress.advanced(by: stall) { lastProgress = clock.now }
    }
  }
  func uploadProgress(file: String, bytes: Int64) {
    lock.withLock {
      guard bytes > (uploaded[file] ?? 0) else { return }
      uploaded[file] = bytes
      if clock.now < lastProgress.advanced(by: stall) { lastProgress = clock.now }
    }
  }
}
