import SwiftUI
import UIKit

/// Bot activity panel: the floating card over a bot chat and the full-screen
/// sheet it opens (activity / to approve / goals). Notification settings live
/// only in global settings, never in this panel. Every text field arrives
/// masked from the server; there is no reveal path. Live updates ride the
/// app's existing product-event channel (`store.activityRevision`); while
/// that channel is down the surfaces poll every 3 seconds instead.

enum ActivityPalette {
  static let waitingText = NativePalette.color("065F46", "A7F3D0")
  static let waitingAccent = NativePalette.color("059669", "34D399")
  static let failed = NativePalette.color("DC2626", "F87171")
  static let running = NativePalette.color("2563EB", "60A5FA")

  static func tone(_ status: ActivityStatus) -> Color {
    switch status {
    case .waitingApproval: waitingAccent
    case .failed: failed
    case .running, .verifying: running
    case .done: waitingAccent
    case .submitted, .queued, .stopped, .idle: NativePalette.muted
    }
  }
}

/// Frosted light-green surface for everything waiting on the owner.
struct ActivityWaitingSurface: ViewModifier {
  var radius: CGFloat = 14
  func body(content: Content) -> some View {
    content
      .background {
        RoundedRectangle(cornerRadius: radius).fill(.ultraThinMaterial)
        RoundedRectangle(cornerRadius: radius)
          .fill(ActivityPalette.waitingAccent.opacity(0.16))
      }
      .overlay {
        RoundedRectangle(cornerRadius: radius)
          .strokeBorder(ActivityPalette.waitingAccent.opacity(0.35), lineWidth: 0.5)
      }
  }
}

extension View {
  func activityWaitingSurface(radius: CGFloat = 14) -> some View {
    modifier(ActivityWaitingSurface(radius: radius))
  }
}

struct ActivityStatusIcon: View {
  let status: ActivityStatus
  var size: CGFloat = 16
  var body: some View {
    Image(systemName: symbol)
      .font(.system(size: size, weight: .medium))
      .foregroundStyle(ActivityPalette.tone(status))
      .frame(width: size + 4, height: size + 4)
      .accessibilityHidden(true)
  }
  private var symbol: String {
    switch status {
    case .waitingApproval, .submitted: "clock"
    case .failed: "xmark"
    case .running, .verifying: "arrow.triangle.2.circlepath"
    case .done: "checkmark"
    case .queued: "circle.dashed"
    case .stopped: "stop.circle"
    case .idle: "circle.fill"
    }
  }
}

struct ActivityStatusDot: View {
  let status: ActivityStatus
  var diameter: CGFloat = 11
  var body: some View {
    Circle().fill(ActivityPalette.tone(status))
      .frame(width: diameter, height: diameter)
      .overlay(Circle().stroke(NativePalette.background, lineWidth: 2))
      .accessibilityHidden(true)
  }
}

/// Translate a known server template string; free text passes through.
func activityTemplateText(_ text: String) -> String {
  activityPanelTemplateKey(text: text).map(activityLocalized) ?? text
}

/// Translate a templated approval title's prefix; the masked rest stays.
func activityApprovalTitleText(_ title: String) -> String {
  guard let parts = activityApprovalTitleParts(title: title) else { return title }
  return parts.rest.isEmpty
    ? activityLocalized(parts.key) : "\(activityLocalized(parts.key)) · \(parts.rest)"
}

/// Headline copy shared by the floating card and the panel status line.
func activityHeadlineText(
  summary: ActivityBotSummary?, now: Date, unknown: Bool = false, stale: Bool = false
) -> String {
  let headline = ActivityHeadline.resolve(summary: summary, now: now, unknown: unknown)
  var parts = [activityLocalized(headline.labelKey)]
  switch headline.rest {
  case .none:
    break
  case .toApprove(let count):
    parts.append(L10n.text("\(count) to approve"))
  case .waitingOnYou(let count):
    parts.append(L10n.text("\(count) waiting on you"))
  case .tasks(let count):
    parts.append(L10n.text("\(count) tasks"))
  case .text(let text):
    parts.append(activityTemplateText(text))
  }
  if let elapsed = headline.elapsedSeconds {
    parts.append(ActivityDate.formatElapsedClock(elapsed))
  }
  if stale { parts.append(L10n.text("may be outdated")) }
  return parts.joined(separator: " · ")
}

/// Same-day times read as a clock; older ones carry their date.
func activityTimeText(_ iso: String?) -> String {
  guard let date = ActivityDate.parse(iso) else { return "" }
  let formatter = DateFormatter()
  formatter.locale = AppLanguage.current.formattingLocale
  if Calendar.current.isDateInToday(date) {
    formatter.timeStyle = .short
    formatter.dateStyle = .none
  } else {
    formatter.timeStyle = .short
    formatter.dateStyle = .medium
  }
  return formatter.string(from: date)
}

struct ActivityToast: Equatable {
  let id = UUID()
  var text: String
  var isError: Bool
}

// MARK: - Floating card over the chat

struct ActivityFloatingCard: View {
  @Environment(AppStore.self) private var store
  let channel: Channel
  let bot: Bot
  var onOpen: (ActivityPanelTab) -> Void
  @State private var summary: ActivityBotSummary?
  @State private var loaded = false
  @State private var stale = false
  @State private var reloadCounter = 0

  private var refreshKey: String {
    "\(bot.id)|\(store.currentServerID ?? "")|\(store.activityRevision)|\(reloadCounter)"
  }

  var body: some View {
    TimelineView(.periodic(from: .now, by: 1)) { context in
      let status = summary?.headlineStatus ?? .idle
      let line = activityHeadlineText(
        summary: summary, now: context.date, unknown: !loaded, stale: stale && loaded)
      return Button {
        onOpen(activityApprovalLandingTab(actionableApprovals: summary?.pendingApprovals ?? 0))
      } label: {
        HStack(spacing: 10) {
          ChannelAvatar(channel: channel, size: 40, showsActivity: false)
            .overlay(alignment: .bottomTrailing) {
              ActivityStatusDot(status: status).offset(x: 1, y: 1)
            }
          VStack(alignment: .leading, spacing: 2) {
            Text(bot.name).font(.system(size: 15, weight: .semibold))
              .foregroundStyle(NativePalette.text).lineLimit(1)
            if status == .waitingApproval {
              Text(line).font(.system(size: 11.5, weight: .semibold))
                .monospacedDigit().foregroundStyle(ActivityPalette.waitingText)
                .lineLimit(1).padding(.horizontal, 6).padding(.vertical, 2)
                .activityWaitingSurface(radius: 99)
            } else {
              Text(line).font(.system(size: 12))
                .monospacedDigit()
                .foregroundStyle(
                  status.isException ? ActivityPalette.tone(status) : NativePalette.muted)
                .lineLimit(1)
            }
          }
        }
        .padding(.leading, 8).padding(.trailing, 12).padding(.vertical, 7)
        .frame(minWidth: 168, minHeight: 56)
        .nativeChatGlass(radius: 24)
        .contentShape(RoundedRectangle(cornerRadius: 24))
      }
      .buttonStyle(.plain)
      .accessibilityIdentifier("activity-floating-card")
      .accessibilityLabel(L10n.text("Open \(bot.name)'s activity: \(line)"))
    }
    .task(id: refreshKey) { await load() }
    .task(id: store.online) { await pollWhileOffline() }
  }

  private func load() async {
    // Coalesce event bursts; the first load goes out at once.
    if loaded {
      try? await Task.sleep(for: .milliseconds(300))
      if Task.isCancelled { return }
    }
    do {
      let overview = try await store.fetch(
        ActivityPanelAPI.overviewPath, as: ActivityPanelOverview.self)
      if Task.isCancelled { return }
      summary = overview.bots.first { $0.botId == bot.id }
      loaded = true
      stale = false
    } catch {
      if Task.isCancelled { return }
      // Keep the last good summary; a failed refresh must not blank the card.
      stale = true
      loaded = true
    }
  }

  /// The event channel is the live path; polling is only its fallback.
  private func pollWhileOffline() async {
    guard !store.online else { return }
    while !Task.isCancelled {
      try? await Task.sleep(for: .seconds(3))
      if Task.isCancelled { return }
      reloadCounter += 1
    }
  }
}

// MARK: - Full-screen panel sheet

struct ActivityPanelSheet: View {
  @Environment(AppStore.self) private var store
  @Environment(\.dismiss) private var dismiss
  let channel: Channel
  let bot: Bot
  @Binding var tab: ActivityPanelTab
  var onEditProfile: () -> Void
  var onOpenGoal: (String) -> Void

  @State private var data: ActivityBotPanel?
  @State private var loadError = false
  @State private var stale = false
  @State private var reloadCounter = 0
  @State private var openGroups: [String: Bool] = [:]
  @State private var confirming: ActivityApproval?
  @State private var busyApprovalID: String?
  @State private var toast: ActivityToast?

  private var refreshKey: String {
    "\(bot.id)|\(store.currentServerID ?? "")|\(store.activityRevision)|\(reloadCounter)"
  }
  private var summary: ActivityBotSummary? { data?.summary }
  private var approvals: [ActivityApproval] { data?.approvals ?? [] }
  private var today: [ActivityTaskSummary] { sortActivityTasks(data?.today ?? []) }
  private var earlier: [ActivityTaskSummary] { sortActivityTasks(data?.earlier ?? []) }
  private var waitingTasks: Int {
    let all = today + earlier
    return resolveActivityWaitingTasks(
      explicit: data?.waitingTasks ?? summary?.waitingTasks,
      pendingApprovals: data.map { $0.summary?.pendingApprovals ?? approvals.count },
      approvalCount: data.map { _ in approvals.count },
      waitingTaskCount: all.filter { $0.status == .waitingApproval && $0.approvalId == nil }
        .count)
  }

  var body: some View {
    NavigationStack {
      ScrollView {
        VStack(spacing: 0) {
          topBar
          header
          segmented.padding(.top, 18)
          banners
          content.padding(.top, 14)
        }
        .padding(.horizontal, 20).padding(.bottom, 32)
      }
      .background(NativePalette.background)
      .toolbar(.hidden, for: .navigationBar)
      .navigationDestination(for: ActivityTaskSummary.self) { task in
        ActivityTaskDetailView(
          task: liveTask(task), botName: bot.name,
          approval: approval(for: task), busyApprovalID: busyApprovalID,
          onApprove: { confirming = $0 },
          onReject: { approval in Task { await decide(approval, approve: false) } })
      }
    }
    .overlay(alignment: .bottom) { toastView }
    .task(id: refreshKey) { await load() }
    .task(id: store.online) { await pollWhileOffline() }
    .task(id: toast?.id) {
      guard toast != nil else { return }
      try? await Task.sleep(for: .seconds(4))
      if !Task.isCancelled { toast = nil }
    }
    .sheet(item: $confirming) { approval in
      ActivityApprovalConfirmSheet(
        approval: approval, busy: busyApprovalID == approval.id,
        onCancel: { confirming = nil },
        onConfirm: { Task { await decide(approval, approve: true) } })
    }
    .accessibilityIdentifier("activity-panel")
  }

  /// The detail header follows the live task row, not the tap-time snapshot.
  private func liveTask(_ task: ActivityTaskSummary) -> ActivityTaskSummary {
    (today + earlier).first { $0.id == task.id } ?? task
  }

  /// Only the approval anchored to this exact task rides in its detail.
  private func approval(for task: ActivityTaskSummary) -> ActivityApproval? {
    guard let approvalID = liveTask(task).approvalId else { return nil }
    return approvals.first { $0.id == approvalID }
  }

  private var topBar: some View {
    HStack {
      Spacer()
      Button {
        dismiss()
        onEditProfile()
      } label: {
        Image(systemName: "pencil").font(.system(size: 16, weight: .medium))
          .frame(width: 44, height: 44).contentShape(Rectangle())
      }
      .buttonStyle(.plain).foregroundStyle(NativePalette.muted)
      .accessibilityLabel(L10n.text("Edit profile"))
      .accessibilityIdentifier("activity-edit-profile")
      Button {
        dismiss()
      } label: {
        Image(systemName: "xmark").font(.system(size: 16, weight: .semibold))
          .frame(width: 44, height: 44).contentShape(Rectangle())
      }
      .buttonStyle(.plain).foregroundStyle(NativePalette.text)
      .accessibilityLabel(L10n.text("Close"))
      .accessibilityIdentifier("activity-close")
    }
    .padding(.top, 6)
  }

  private var header: some View {
    TimelineView(.periodic(from: .now, by: 1)) { context in
      let status = summary?.headlineStatus ?? .idle
      let line = activityHeadlineText(
        summary: summary, now: context.date,
        unknown: summary == nil && (data == nil || loadError),
        stale: stale && data != nil)
      return VStack(spacing: 0) {
        ChannelAvatar(channel: channel, size: 96, showsActivity: false)
          .overlay(alignment: .bottomTrailing) {
            ActivityStatusDot(status: status, diameter: 18).offset(x: -2, y: -2)
          }
        Text(bot.name).font(.system(size: 24, weight: .semibold))
          .foregroundStyle(NativePalette.text).lineLimit(1)
          .padding(.top, 12)
        if status == .waitingApproval {
          Text(line).font(.system(size: 14, weight: .medium)).monospacedDigit()
            .foregroundStyle(ActivityPalette.waitingText).lineLimit(1)
            .padding(.horizontal, 12).padding(.vertical, 4)
            .activityWaitingSurface(radius: 99)
            .padding(.top, 6)
        } else {
          Text(line).font(.system(size: 14)).monospacedDigit()
            .foregroundStyle(
              status.isException ? ActivityPalette.tone(status) : NativePalette.muted)
            .lineLimit(1).padding(.top, 4)
        }
        if let generatedAt = data?.generatedAt {
          Text(L10n.text("Updated \(activityTimeText(generatedAt))"))
            .font(.system(size: 11)).monospacedDigit()
            .foregroundStyle(NativePalette.muted).padding(.top, 2)
        }
      }
      .frame(maxWidth: .infinity)
    }
  }

  private var segmented: some View {
    HStack(spacing: 2) {
      segmentButton(.activity, label: L10n.text("Activity"), symbol: "list.bullet.rectangle")
      segmentButton(.approvals, label: L10n.text("To approve"), symbol: "clock")
      segmentButton(.goals, label: L10n.text("Goals"), symbol: "target")
    }
    .padding(4)
    .background(NativePalette.surface, in: Capsule())
    .accessibilityElement(children: .contain)
  }

  private func segmentButton(_ value: ActivityPanelTab, label: String, symbol: String)
    -> some View
  {
    let selected = tab == value
    let badge = value == .approvals
      ? (data != nil ? approvals.count : (summary?.pendingApprovals ?? 0)) : 0
    return Button {
      tab = value
    } label: {
      HStack(spacing: 6) {
        ZStack(alignment: .topTrailing) {
          Image(systemName: symbol).font(.system(size: 16, weight: .medium))
          if badge > 0 {
            Text(badge > 99 ? "99+" : "\(badge)")
              .font(.system(size: 10, weight: .semibold)).foregroundStyle(.white)
              .padding(.horizontal, 4).frame(minWidth: 16, minHeight: 16)
              .background(Color.red, in: Capsule())
              .offset(x: 12, y: -8)
          }
        }
        Text(label).font(.system(size: 13, weight: selected ? .semibold : .medium))
          .lineLimit(1)
      }
      .foregroundStyle(selected ? NativePalette.text : NativePalette.muted)
      .frame(maxWidth: .infinity, minHeight: 44)
      .background {
        if selected {
          Capsule().fill(NativePalette.background)
            .shadow(color: .black.opacity(0.08), radius: 4, y: 1)
        }
      }
      .contentShape(Capsule())
    }
    .buttonStyle(.plain)
    .accessibilityIdentifier("activity-tab-\(value.rawValue)")
    .accessibilityAddTraits(selected ? [.isSelected] : [])
  }

  @ViewBuilder private var banners: some View {
    if data != nil, stale || data?.truncated == true {
      HStack(spacing: 10) {
        VStack(alignment: .leading, spacing: 2) {
          if stale {
            Text("Refresh failed; showing the last loaded data.")
              .font(.system(size: 12.5)).foregroundStyle(NativePalette.muted)
          }
          if data?.truncated == true {
            Text("This list was truncated; only part of it is shown.")
              .font(.system(size: 12.5)).foregroundStyle(NativePalette.muted)
          }
        }
        Spacer(minLength: 0)
        if stale {
          Button(L10n.text("Retry")) { reloadCounter += 1 }
            .font(.system(size: 13, weight: .medium))
            .frame(minWidth: 44, minHeight: 44)
            .foregroundStyle(NativePalette.text)
        }
      }
      .padding(.horizontal, 12).padding(.vertical, 4)
      .background(NativePalette.warning.opacity(0.08), in: RoundedRectangle(cornerRadius: 10))
      .padding(.top, 12)
    }
  }

  @ViewBuilder private var content: some View {
    if loadError, data == nil {
      VStack(spacing: 6) {
        Text(L10n.text("Couldn't load \(bot.name)'s activity."))
          .font(.system(size: 13)).foregroundStyle(NativePalette.muted)
          .multilineTextAlignment(.center)
        Button(L10n.text("Retry")) { reloadCounter += 1 }
          .font(.system(size: 13, weight: .medium))
          .frame(minWidth: 44, minHeight: 44)
          .foregroundStyle(NativePalette.text)
      }
      .frame(maxWidth: .infinity).padding(.vertical, 32)
    } else if data == nil {
      ProgressView().frame(maxWidth: .infinity).padding(.vertical, 32)
        .accessibilityLabel(L10n.text("Loading activity"))
    } else {
      switch tab {
      case .activity: activityTab
      case .approvals: approvalsTab
      case .goals: goalsTab
      }
    }
  }

  // MARK: Activity tab

  private var activityTab: some View {
    VStack(alignment: .leading, spacing: 0) {
      if waitingTasks > 0 {
        Text(
          L10n.text(
            "\(waitingTasks) task(s) are waiting on you, with nothing to approve directly. They are listed below."
          )
        )
        .font(.system(size: 13)).foregroundStyle(ActivityPalette.waitingText)
        .padding(.horizontal, 12).padding(.vertical, 10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .activityWaitingSurface(radius: 10)
        .padding(.bottom, 8)
      }
      groupHeading(
        key: "scheduled", fallback: true,
        title: L10n.text("\(data?.scheduled.count ?? 0) scheduled"))
      if groupOpen("scheduled", fallback: true) {
        if (data?.scheduled ?? []).isEmpty {
          emptyLine(L10n.text("Nothing scheduled."))
        } else {
          ForEach(data?.scheduled ?? []) { scheduledRow($0) }
        }
      }
      groupHeading(
        key: "today", fallback: true,
        title: "\(L10n.text("Today")) · \(today.count)"
      )
      .padding(.top, 10)
      if groupOpen("today", fallback: true) {
        if today.isEmpty {
          emptyLine(L10n.text("No tasks today yet."))
        } else {
          ForEach(today) { taskRow($0) }
        }
      }
      if !earlier.isEmpty {
        groupHeading(
          key: "earlier", fallback: false,
          title: "\(L10n.text("Earlier")) · \(earlier.count)"
        )
        .padding(.top, 10)
        if groupOpen("earlier", fallback: false) {
          ForEach(earlier) { taskRow($0) }
        }
      }
    }
  }

  private func groupOpen(_ key: String, fallback: Bool) -> Bool {
    openGroups["\(bot.id):\(key)"] ?? fallback
  }

  private func groupHeading(key: String, fallback: Bool, title: String) -> some View {
    Button {
      openGroups["\(bot.id):\(key)"] = !groupOpen(key, fallback: fallback)
    } label: {
      HStack(spacing: 6) {
        Text(title).font(.system(size: 18, weight: .semibold))
          .foregroundStyle(NativePalette.text).lineLimit(1)
        Spacer(minLength: 0)
        Image(systemName: "chevron.down")
          .font(.system(size: 13, weight: .semibold))
          .foregroundStyle(NativePalette.muted)
          .rotationEffect(.degrees(groupOpen(key, fallback: fallback) ? 0 : -90))
      }
      .frame(minHeight: 44).contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .accessibilityIdentifier("activity-group-\(key)")
  }

  private func emptyLine(_ text: String) -> some View {
    Text(text).font(.system(size: 13)).foregroundStyle(NativePalette.muted)
      .padding(.horizontal, 4).padding(.bottom, 8)
  }

  private func scheduledRow(_ entry: ActivityScheduledTask) -> some View {
    HStack(spacing: 10) {
      Image(systemName: "clock.arrow.circlepath")
        .font(.system(size: 15)).foregroundStyle(NativePalette.muted)
        .frame(width: 20)
      VStack(alignment: .leading, spacing: 2) {
        HStack(spacing: 6) {
          Text(entry.title).font(.system(size: 14, weight: .medium))
            .foregroundStyle(NativePalette.text).lineLimit(1)
          if entry.paused { tagPill(L10n.text("Paused"), status: .idle) }
        }
        let meta = scheduledMeta(entry)
        if !meta.isEmpty {
          Text(meta).font(.system(size: 12.5)).foregroundStyle(NativePalette.muted)
            .lineLimit(1)
        }
        if let lastDetail = entry.lastDetail {
          Text(lastDetail).font(.system(size: 12.5)).foregroundStyle(NativePalette.muted)
            .lineLimit(1)
        }
      }
      Spacer(minLength: 0)
      if !entry.paused, let nextRunAt = entry.nextRunAt {
        Text(L10n.text("Next \(activityTimeText(nextRunAt))"))
          .font(.system(size: 12)).monospacedDigit()
          .foregroundStyle(NativePalette.muted)
      }
    }
    .padding(.horizontal, 8).padding(.vertical, 8)
    .frame(minHeight: 44)
  }

  private func scheduledMeta(_ entry: ActivityScheduledTask) -> String {
    var parts: [String] = []
    if let scheduleText = entry.scheduleText { parts.append(scheduleText) }
    if let label = activityLastResultLabelKey(result: entry.lastResult) {
      parts.append(L10n.text("Last run: \(activityLocalized(label))"))
    }
    return parts.joined(separator: " · ")
  }

  private func taskRow(_ task: ActivityTaskSummary) -> some View {
    NavigationLink(value: task) {
      HStack(spacing: 10) {
        ActivityStatusIcon(status: task.status)
        VStack(alignment: .leading, spacing: 2) {
          HStack(spacing: 6) {
            Text(activityTemplateText(task.title))
              .font(.system(size: 14, weight: .medium))
              .foregroundStyle(NativePalette.text).lineLimit(1)
            tagPill(activityLocalized(task.statusLabelKey), status: task.status)
          }
          if let sub = taskSubline(task) {
            Text(sub).font(.system(size: 12.5)).monospacedDigit()
              .foregroundStyle(NativePalette.muted).lineLimit(1)
          }
        }
        Spacer(minLength: 0)
        Text(activityTimeText(task.startedAt))
          .font(.system(size: 12)).monospacedDigit()
          .foregroundStyle(NativePalette.muted)
      }
      .padding(.horizontal, 8).padding(.vertical, 8)
      .frame(minHeight: 57)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .contextMenu {
      if task.status.isDismissable {
        Button(role: .destructive) {
          Task { await dismissTask(task) }
        } label: {
          Label(L10n.text("Remove from list"), systemImage: "trash")
        }
      }
    }
    .accessibilityIdentifier("activity-task-\(task.id)")
  }

  private func taskSubline(_ task: ActivityTaskSummary) -> String? {
    // Only a server-reported wait start may be called waiting time; without
    // one the honest label is how long the task has been running.
    let waited = task.status == .waitingApproval
      ? ActivityDate.elapsedSeconds(since: task.waitingSince, now: .now) : nil
    let ranFor = task.status == .waitingApproval && waited == nil
      ? ActivityDate.elapsedSeconds(since: task.startedAt, now: .now) : nil
    var parts: [String] = []
    // A detail line that only repeats the status pill adds nothing.
    if let detailLine = task.detailLine {
      let detail = activityTemplateText(detailLine)
      if detail != activityLocalized(task.statusLabelKey) { parts.append(detail) }
    }
    if let waited {
      parts.append(
        L10n.text("waiting \(ActivityDate.formatElapsedCoarse(waited))"))
    } else if let ranFor {
      parts.append(
        L10n.text("running for \(ActivityDate.formatElapsedCoarse(ranFor))"))
    }
    return parts.isEmpty ? nil : parts.joined(separator: " · ")
  }

  private func tagPill(_ text: String, status: ActivityStatus) -> some View {
    Text(text).font(.system(size: 11, weight: .medium)).lineLimit(1)
      .foregroundStyle(
        status == .waitingApproval
          ? ActivityPalette.waitingText
          : status == .failed ? ActivityPalette.failed : NativePalette.muted)
      .padding(.horizontal, 6).padding(.vertical, 1)
      .background {
        if status == .waitingApproval {
          Capsule().fill(.ultraThinMaterial)
          Capsule().fill(ActivityPalette.waitingAccent.opacity(0.16))
        } else if status == .failed {
          Capsule().fill(ActivityPalette.failed.opacity(0.12))
        } else {
          Capsule().fill(NativePalette.surface)
        }
      }
      .overlay {
        if status == .waitingApproval {
          Capsule().strokeBorder(
            ActivityPalette.waitingAccent.opacity(0.35), lineWidth: 0.5)
        }
      }
      .fixedSize()
  }

  // MARK: Approvals tab

  private var approvalsTab: some View {
    VStack(alignment: .leading, spacing: 10) {
      if approvals.isEmpty {
        VStack(spacing: 6) {
          Text("Nothing waiting for your approval.")
            .font(.system(size: 13)).foregroundStyle(NativePalette.muted)
          if waitingTasks > 0 {
            Text(
              L10n.text(
                "\(waitingTasks) task(s) are waiting on you, with nothing to approve directly.")
            )
            .font(.system(size: 13)).foregroundStyle(NativePalette.muted)
            .multilineTextAlignment(.center)
            Button(L10n.text("View waiting tasks")) { tab = .activity }
              .font(.system(size: 13, weight: .medium))
              .frame(minWidth: 44, minHeight: 44)
              .foregroundStyle(NativePalette.text)
          }
        }
        .frame(maxWidth: .infinity).padding(.vertical, 24)
      } else {
        ForEach(approvals) { approvalRow($0) }
      }
    }
  }

  private func approvalRow(_ approval: ActivityApproval) -> some View {
    VStack(alignment: .leading, spacing: 0) {
      Text(activityLocalized(activityApprovalKindLabelKey(kind: approval.kind)))
        .font(.system(size: 11, weight: .semibold))
        .foregroundStyle(ActivityPalette.waitingText)
        .textCase(.uppercase)
      Text(activityApprovalTitleText(approval.title))
        .font(.system(size: 14, weight: .medium))
        .foregroundStyle(NativePalette.text)
        .padding(.top, 2)
      if let detail = approval.detail {
        Text(detail).font(.system(size: 12.5)).foregroundStyle(NativePalette.muted)
          .lineLimit(2).padding(.top, 3)
      }
      Text(approvalMeta(approval))
        .font(.system(size: 12)).monospacedDigit()
        .foregroundStyle(NativePalette.muted).padding(.top, 6)
      HStack(spacing: 10) {
        Button {
          confirming = approval
        } label: {
          if busyApprovalID == approval.id {
            ProgressView().frame(maxWidth: .infinity, minHeight: 44)
          } else {
            Text("Review and approve…")
              .font(.system(size: 13, weight: .semibold))
              .frame(maxWidth: .infinity, minHeight: 44)
          }
        }
        .buttonStyle(.plain)
        .foregroundStyle(NativePalette.background)
        .background(NativePalette.text, in: Capsule())
        .disabled(busyApprovalID != nil)
        .opacity(busyApprovalID != nil && busyApprovalID != approval.id ? 0.5 : 1)
        .accessibilityIdentifier("activity-approve-\(approval.id)")
        Button(L10n.text("Reject")) {
          Task { await decide(approval, approve: false) }
        }
        .font(.system(size: 13, weight: .medium))
        .frame(minWidth: 44, minHeight: 44).padding(.horizontal, 8)
        .foregroundStyle(ActivityPalette.failed)
        .disabled(busyApprovalID != nil)
        .opacity(busyApprovalID != nil ? 0.5 : 1)
        .accessibilityIdentifier("activity-reject-\(approval.id)")
      }
      .padding(.top, 10)
    }
    .padding(.horizontal, 14).padding(.vertical, 12)
    .frame(maxWidth: .infinity, alignment: .leading)
    .activityWaitingSurface(radius: 14)
  }

  private func approvalMeta(_ approval: ActivityApproval) -> String {
    var parts = [activityTimeText(approval.createdAt)]
    if let waited = ActivityDate.elapsedSeconds(since: approval.createdAt, now: .now) {
      parts.append(L10n.text("waiting \(ActivityDate.formatElapsedCoarse(waited))"))
    }
    if let expiresAt = approval.expiresAt {
      parts.append(L10n.text("Expires \(activityTimeText(expiresAt))"))
    }
    return parts.filter { !$0.isEmpty }.joined(separator: " · ")
  }

  // MARK: Goals tab

  private var goalsTab: some View {
    VStack(alignment: .leading, spacing: 0) {
      Text(L10n.text("\(bot.name)'s goals"))
        .font(.system(size: 18, weight: .semibold))
        .foregroundStyle(NativePalette.text)
        .padding(.bottom, 6)
      if (data?.goals ?? []).isEmpty {
        Text("No goals for this bot yet.")
          .font(.system(size: 13)).foregroundStyle(NativePalette.muted)
          .frame(maxWidth: .infinity).padding(.vertical, 24)
      } else {
        ForEach(data?.goals ?? []) { goalRow($0) }
      }
    }
  }

  private func goalRow(_ goal: ActivityGoal) -> some View {
    Button {
      dismiss()
      onOpenGoal(goal.id)
    } label: {
      HStack(spacing: 10) {
        Image(systemName: "target").font(.system(size: 15))
          .foregroundStyle(NativePalette.muted).frame(width: 20)
        VStack(alignment: .leading, spacing: 2) {
          HStack(spacing: 6) {
            Text(goal.title).font(.system(size: 14, weight: .medium))
              .foregroundStyle(NativePalette.text).lineLimit(1)
            if let label = activityGoalStatusLabelKey(status: goal.status) {
              tagPill(activityLocalized(label), status: .idle)
            }
            if goal.shared { tagPill(L10n.text("Shared"), status: .idle) }
          }
          if let detail = goal.detailLine ?? goal.nextStep {
            Text(detail).font(.system(size: 12.5)).foregroundStyle(NativePalette.muted)
              .lineLimit(1)
          }
        }
        Spacer(minLength: 0)
        if let updatedAt = goal.updatedAt {
          Text(activityTimeText(updatedAt))
            .font(.system(size: 12)).monospacedDigit()
            .foregroundStyle(NativePalette.muted)
        }
      }
      .padding(.horizontal, 8).padding(.vertical, 8)
      .frame(minHeight: 44)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .accessibilityIdentifier("activity-goal-\(goal.id)")
  }

  // MARK: Toast, loading, deciding

  @ViewBuilder private var toastView: some View {
    if let toast {
      HStack(spacing: 8) {
        Image(systemName: toast.isError ? "exclamationmark.circle.fill" : "checkmark.circle.fill")
          .foregroundStyle(toast.isError ? ActivityPalette.failed : ActivityPalette.waitingAccent)
        Text(toast.text).font(.system(size: 13, weight: .medium))
          .foregroundStyle(NativePalette.text)
      }
      .padding(.horizontal, 14).padding(.vertical, 10)
      .background(.ultraThinMaterial, in: Capsule())
      .overlay(Capsule().strokeBorder(NativePalette.separator, lineWidth: 0.5))
      .padding(.horizontal, 20).padding(.bottom, 16)
      .transition(.move(edge: .bottom).combined(with: .opacity))
      .accessibilityIdentifier("activity-toast")
    }
  }

  private func load() async {
    if data != nil {
      try? await Task.sleep(for: .milliseconds(300))
      if Task.isCancelled { return }
    }
    do {
      let next = try await store.fetch(
        ActivityPanelAPI.botPath(bot.id), as: ActivityBotPanel.self)
      if Task.isCancelled { return }
      data = next
      loadError = false
      stale = false
    } catch {
      if Task.isCancelled { return }
      loadError = true
      stale = true
    }
  }

  private func pollWhileOffline() async {
    guard !store.online else { return }
    while !Task.isCancelled {
      try? await Task.sleep(for: .seconds(3))
      if Task.isCancelled { return }
      reloadCounter += 1
    }
  }

  /// Removes a finished task from the panel. It leaves the list at once; if the
  /// server refuses (still running, not yours) the row comes back with a notice.
  private func dismissTask(_ task: ActivityTaskSummary) async {
    let before = data
    data?.today.removeAll { $0.id == task.id }
    data?.earlier.removeAll { $0.id == task.id }
    do {
      _ = try await store.request(
        ActivityPanelAPI.dismissPath(task.id), method: "POST", body: .object([:]))
      reloadCounter += 1
    } catch let error as APIError {
      data = before
      toast = ActivityToast(
        text: error.message.isEmpty ? L10n.text("Couldn't remove. Try again.") : error.message,
        isError: true)
      reloadCounter += 1
    } catch {
      data = before
      toast = ActivityToast(text: L10n.text("Couldn't remove. Try again."), isError: true)
    }
  }

  /// One approval object, decided once. A 409 closes the confirm layer and
  /// resyncs the queue with the server instead of blind-approving past it.
  private func decide(_ approval: ActivityApproval, approve: Bool) async {
    guard busyApprovalID == nil else { return }
    busyApprovalID = approval.id
    defer { busyApprovalID = nil }
    do {
      let result = try await store.request(
        ActivityPanelAPI.decisionPath(approval.id, approve: approve),
        method: "POST", body: .object([:])
      ).decode(ActivityApprovalDecision.self)
      confirming = nil
      if result.pending {
        // Still in the queue afterwards (draft mid-send, or reopened after
        // a failed send): say so instead of reporting a send that has not
        // landed. The reload below keeps the entry visible.
        toast = ActivityToast(
          text: result.status == "sending"
            ? L10n.text("Sending…")
            : L10n.text("Send didn't finish. It's still waiting."),
          isError: false)
      } else {
        toast = ActivityToast(
          text: approve
            ? activityLocalized(
              activityApprovedToastKey(kind: result.kind.isEmpty ? approval.kind : result.kind))
            : L10n.text("Rejected"),
          isError: false)
      }
      reloadCounter += 1
    } catch let error as APIError {
      if let guidance = activityApprovalGuidanceKey(code: error.code) {
        toast = ActivityToast(text: activityLocalized(guidance), isError: true)
      } else if error.status >= 400, !error.message.isEmpty {
        toast = ActivityToast(text: error.message, isError: true)
      } else {
        toast = ActivityToast(
          text: approve
            ? L10n.text("Couldn't approve. It's still waiting.")
            : L10n.text("Couldn't reject. It's still waiting."),
          isError: true)
      }
      if error.status == 409 {
        confirming = nil
        reloadCounter += 1
      }
    } catch {
      toast = ActivityToast(
        text: approve
          ? L10n.text("Couldn't approve. It's still waiting.")
          : L10n.text("Couldn't reject. It's still waiting."),
        isError: true)
    }
  }
}

