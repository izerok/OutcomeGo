import SwiftUI
import UIKit

/// Task detail: the step list carries only status, human action name, kind
/// and time — command text never appears there. The selected step's detail
/// below it holds the masked command, exit code and output (expanded by
/// default, fixed-length mask, never revealed).

struct ActivityTaskDetailView: View {
  @Environment(AppStore.self) private var store
  let task: ActivityTaskSummary
  let botName: String
  let approval: ActivityApproval?
  let busyApprovalID: String?
  var onApprove: (ActivityApproval) -> Void
  var onReject: (ActivityApproval) -> Void

  @State private var detail: ActivityTaskDetail?
  @State private var loadError = false
  @State private var stale = false
  @State private var selectedOpID: String?
  @State private var reloadCounter = 0

  private var refreshKey: String {
    "\(task.id)|\(store.currentServerID ?? "")|\(store.activityRevision)|\(reloadCounter)"
  }
  private var ops: [ActivityOp] { detail?.ops ?? [] }
  private var selectedOp: ActivityOp? {
    ops.first { $0.id == selectedOpID } ?? ops.first { $0.id == activityDefaultOpID(ops) }
  }

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 0) {
        header
        banners
        content
      }
      .padding(.horizontal, 20).padding(.bottom, 32)
    }
    .background(NativePalette.background)
    .navigationBarTitleDisplayMode(.inline)
    .safeAreaInset(edge: .bottom) { approvalBar }
    .task(id: refreshKey) { await load() }
    .task(id: store.online) { await pollWhileOffline() }
    .accessibilityIdentifier("activity-task-detail")
  }

  private var header: some View {
    VStack(alignment: .leading, spacing: 4) {
      Text(activityTemplateText(task.title))
        .font(.system(size: 18, weight: .semibold))
        .foregroundStyle(NativePalette.text)
      HStack(spacing: 6) {
        Text(botName)
        Text("·").accessibilityHidden(true)
        ActivityStatusIcon(status: task.status, size: 13)
        Text(activityLocalized(task.status.labelKey))
          .foregroundStyle(
            task.status.isException
              ? ActivityPalette.tone(task.status) : NativePalette.muted)
        Text("·").accessibilityHidden(true)
        Text(activityTimeText(task.startedAt)).monospacedDigit()
      }
      .font(.system(size: 12.5)).foregroundStyle(NativePalette.muted)
    }
    .padding(.top, 8)
  }

  @ViewBuilder private var banners: some View {
    if detail != nil, stale || detail?.truncated == true {
      HStack(spacing: 10) {
        VStack(alignment: .leading, spacing: 2) {
          if stale {
            Text("Refresh failed; showing the last loaded data.")
              .font(.system(size: 12.5)).foregroundStyle(NativePalette.muted)
          }
          if detail?.truncated == true {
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
    if loadError, detail == nil {
      VStack(spacing: 6) {
        Text("Couldn't load this task's steps.")
          .font(.system(size: 13)).foregroundStyle(NativePalette.muted)
        Button(L10n.text("Retry")) { reloadCounter += 1 }
          .font(.system(size: 13, weight: .medium))
          .frame(minWidth: 44, minHeight: 44)
          .foregroundStyle(NativePalette.text)
      }
      .frame(maxWidth: .infinity).padding(.vertical, 32)
    } else if detail == nil {
      ProgressView().frame(maxWidth: .infinity).padding(.vertical, 32)
        .accessibilityLabel(L10n.text("Loading activity"))
    } else if ops.isEmpty {
      Text("No steps recorded yet.")
        .font(.system(size: 13)).foregroundStyle(NativePalette.muted)
        .frame(maxWidth: .infinity).padding(.vertical, 32)
    } else {
      VStack(alignment: .leading, spacing: 0) {
        ForEach(ops) { opRow($0) }
        if let selectedOp {
          Divider().padding(.vertical, 14)
          ActivityOpDetailView(op: selectedOp, botName: botName)
            .id(selectedOp.id)
        }
      }
      .padding(.top, 14)
    }
  }

  private func opRow(_ op: ActivityOp) -> some View {
    let selected = selectedOp?.id == op.id
    let subtitle = activityOpSubtitle(op: op)
    return Button {
      selectedOpID = op.id
    } label: {
      HStack(spacing: 10) {
        ActivityStatusIcon(status: op.status)
        VStack(alignment: .leading, spacing: 1) {
          Text(activityTemplateText(op.title))
            .font(.system(size: 13.5, weight: selected ? .semibold : .medium))
            .foregroundStyle(NativePalette.text).lineLimit(1)
          if let sub = opSubline(subtitle) {
            Text(sub).font(.system(size: 11.5)).monospacedDigit()
              .foregroundStyle(NativePalette.muted).lineLimit(1)
          }
        }
        Spacer(minLength: 0)
        Text(activityTimeText(op.startedAt))
          .font(.system(size: 11)).monospacedDigit()
          .foregroundStyle(NativePalette.muted)
      }
      .padding(.horizontal, 10).padding(.vertical, 6)
      .frame(minHeight: 44)
      .background {
        if selected {
          RoundedRectangle(cornerRadius: 10).fill(NativePalette.surface)
        }
      }
      .overlay(alignment: .leading) {
        if selected {
          RoundedRectangle(cornerRadius: 1)
            .fill(ActivityPalette.tone(op.status))
            .frame(width: 2.5).padding(.vertical, 6)
        }
      }
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .accessibilityIdentifier("activity-op-\(op.id)")
    .accessibilityAddTraits(selected ? [.isSelected] : [])
  }

  private func opSubline(_ subtitle: ActivityOpSubtitle) -> String? {
    var parts: [String] = []
    if let kindKey = subtitle.kindKey { parts.append(activityLocalized(kindKey)) }
    if let repeatCount = subtitle.repeatCount {
      parts.append(L10n.text("\(repeatCount) times"))
    }
    if let duration = subtitle.durationSeconds {
      parts.append(ActivityDate.formatElapsedCoarse(duration))
    }
    return parts.isEmpty ? nil : parts.joined(separator: " · ")
  }

  @ViewBuilder private var approvalBar: some View {
    if let approval {
      VStack(alignment: .leading, spacing: 8) {
        HStack(spacing: 6) {
          Text("Waiting for your approval")
            .font(.system(size: 13, weight: .semibold))
            .foregroundStyle(ActivityPalette.waitingText)
          Text("· \(activityApprovalTitleText(approval.title))")
            .font(.system(size: 13)).foregroundStyle(NativePalette.muted)
            .lineLimit(1)
        }
        HStack(spacing: 10) {
          Button {
            onApprove(approval)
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
          .accessibilityIdentifier("activity-task-approve")
          Button(L10n.text("Reject")) { onReject(approval) }
            .font(.system(size: 13, weight: .medium))
            .frame(minWidth: 44, minHeight: 44).padding(.horizontal, 8)
            .foregroundStyle(ActivityPalette.failed)
            .disabled(busyApprovalID != nil)
            .opacity(busyApprovalID != nil ? 0.5 : 1)
            .accessibilityIdentifier("activity-task-reject")
        }
      }
      .padding(.horizontal, 16).padding(.top, 12).padding(.bottom, 8)
      .activityWaitingSurface(radius: 0)
    }
  }

  private func load() async {
    if detail != nil {
      try? await Task.sleep(for: .milliseconds(300))
      if Task.isCancelled { return }
    }
    do {
      let next = try await store.fetch(
        ActivityPanelAPI.taskPath(task.id), as: ActivityTaskDetail.self)
      if Task.isCancelled { return }
      detail = next
      loadError = false
      stale = false
      // Keep the selected step across live refreshes; only fall back to the
      // default (waiting, then failed, then running) when it disappears.
      if selectedOpID == nil || !next.ops.contains(where: { $0.id == selectedOpID }) {
        selectedOpID = activityDefaultOpID(next.ops)
      }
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
}

// MARK: - One step's detail

struct ActivityOpDetailView: View {
  let op: ActivityOp
  let botName: String
  @State private var outputOpen = true
  @State private var copied = false

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      Text(activityTemplateText(op.title))
        .font(.system(size: 16, weight: .semibold))
        .foregroundStyle(NativePalette.text)
      metaLine.padding(.top, 4)
      if let detail = op.detail {
        Text(op.kind == "approval" ? activityApprovalTitleText(detail) : detail)
          .font(.system(size: 13)).foregroundStyle(NativePalette.text)
          .textSelection(.enabled)
          .padding(.top, 14)
      }
      if let toolName = op.toolName {
        HStack(spacing: 6) {
          Text("Tool name").foregroundStyle(NativePalette.muted)
          Text(toolName).font(.system(size: 12, design: .monospaced))
            .foregroundStyle(NativePalette.text).textSelection(.enabled)
        }
        .font(.system(size: 12)).padding(.top, 14)
      }
      if op.kind == "reasoning", op.detail == nil, op.command == nil, op.output == nil {
        Text(reasoningNote)
          .font(.system(size: 13)).foregroundStyle(NativePalette.muted)
          .padding(.top, 14)
      }
      if let command = op.command {
        commandBlock(command).padding(.top, 16)
      } else if let exitCode = op.exitCode {
        exitPill(exitCode).padding(.top, 14)
      }
      if let output = op.output {
        outputBlock(output).padding(.top, 10)
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .accessibilityIdentifier("activity-op-detail")
  }

  private var reasoningNote: String {
    let note = L10n.text("Thinking is shown as time only; no separate content is stored.")
    if let repeatCount = op.repeatCount, repeatCount > 1 {
      return "\(L10n.text("\(repeatCount) times")) · \(note)"
    }
    return note
  }

  private var metaLine: some View {
    HStack(spacing: 6) {
      Text(botName)
      Text("·").accessibilityHidden(true)
      Text(activityTimeText(op.startedAt)).monospacedDigit()
      if activityLocalized(activityOpKindLabelKey(kind: op.kind))
        != activityTemplateText(op.title)
      {
        Text("·").accessibilityHidden(true)
        Text(activityLocalized(activityOpKindLabelKey(kind: op.kind)))
      }
      if let duration = op.durationSeconds {
        Text("·").accessibilityHidden(true)
        Text(ActivityDate.formatElapsedCoarse(duration)).monospacedDigit()
      }
      ActivityStatusIcon(status: op.status, size: 13)
      Text(activityLocalized(op.status.labelKey))
        .foregroundStyle(ActivityPalette.tone(op.status))
    }
    .font(.system(size: 12)).foregroundStyle(NativePalette.muted)
  }

  private func exitPill(_ exitCode: Int) -> some View {
    Text(L10n.text("Exit \(exitCode)"))
      .font(.system(size: 11, weight: .medium)).monospacedDigit()
      .foregroundStyle(exitCode == 0 ? ActivityPalette.waitingText : ActivityPalette.failed)
      .padding(.horizontal, 8).padding(.vertical, 2)
      .background(
        (exitCode == 0 ? ActivityPalette.waitingAccent : ActivityPalette.failed)
          .opacity(0.14),
        in: Capsule())
  }

  private func commandBlock(_ command: String) -> some View {
    VStack(alignment: .leading, spacing: 0) {
      HStack(spacing: 8) {
        Text("Command").font(.system(size: 11, weight: .semibold))
          .foregroundStyle(NativePalette.muted).textCase(.uppercase)
        Spacer(minLength: 0)
        if let exitCode = op.exitCode { exitPill(exitCode) }
        Button {
          UIPasteboard.general.string = command
          copied = true
        } label: {
          Image(systemName: copied ? "checkmark" : "doc.on.doc")
            .font(.system(size: 14))
            .frame(width: 44, height: 44).contentShape(Rectangle())
        }
        .buttonStyle(.plain).foregroundStyle(NativePalette.muted)
        .accessibilityLabel(L10n.text("Copy command"))
      }
      Text(command)
        .font(.system(size: 12, design: .monospaced))
        .foregroundStyle(NativePalette.text)
        .textSelection(.enabled)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 12).padding(.bottom, 12)
      if op.commandTruncated {
        Text("This command was truncated; only the first part is shown.")
          .font(.system(size: 12)).foregroundStyle(NativePalette.muted)
          .padding(.horizontal, 12).padding(.bottom, 10)
      }
    }
    .background(NativePalette.surface, in: RoundedRectangle(cornerRadius: 10))
  }

  private func outputBlock(_ output: String) -> some View {
    VStack(alignment: .leading, spacing: 6) {
      Button {
        outputOpen.toggle()
      } label: {
        HStack(spacing: 6) {
          Image(systemName: "chevron.down")
            .font(.system(size: 12, weight: .semibold))
            .rotationEffect(.degrees(outputOpen ? 180 : 0))
          Text(outputOpen ? L10n.text("Hide output") : outputShowLabel)
            .font(.system(size: 13, weight: .medium))
        }
        .frame(minHeight: 44).contentShape(Rectangle())
      }
      .buttonStyle(.plain).foregroundStyle(NativePalette.text)
      .accessibilityIdentifier("activity-output-toggle")
      if outputOpen {
        if op.outputTruncated {
          Text("This output was truncated; only the first part is shown.")
            .font(.system(size: 12)).foregroundStyle(NativePalette.muted)
        }
        Text(output)
          .font(.system(size: 12, design: .monospaced))
          .foregroundStyle(NativePalette.text)
          .textSelection(.enabled)
          .frame(maxWidth: .infinity, alignment: .leading)
          .padding(.horizontal, 12).padding(.vertical, 10)
          .background(NativePalette.surface, in: RoundedRectangle(cornerRadius: 10))
      }
    }
  }

  private var outputShowLabel: String {
    op.outputTruncated ? L10n.text("Show output (truncated)") : L10n.text("Show output")
  }
}

// MARK: - Approval confirmation layer

/// Approving is never one tap: this layer shows the full masked text first.
/// Cancel is the prominent, default-focused action; approve names the thing
/// being approved. A credential read with several matching logins cannot be
/// approved here at all — choosing is the chat card's job.
struct ActivityApprovalConfirmSheet: View {
  let approval: ActivityApproval
  let busy: Bool
  var onCancel: () -> Void
  var onConfirm: () -> Void
  @FocusState private var cancelFocused: Bool

  private var needsSelection: Bool { (approval.candidateCount ?? 0) > 1 }

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      VStack(alignment: .leading, spacing: 2) {
        Text(activityLocalized(activityApprovalKindLabelKey(kind: approval.kind)))
          .font(.system(size: 11, weight: .semibold))
          .foregroundStyle(ActivityPalette.waitingText)
          .textCase(.uppercase)
        Text(activityApprovalTitleText(approval.title))
          .font(.system(size: 16, weight: .semibold))
          .foregroundStyle(NativePalette.text)
        if let detail = approval.detail {
          Text(detail).font(.system(size: 13)).foregroundStyle(NativePalette.muted)
            .padding(.top, 2)
        }
      }
      .padding(.horizontal, 20).padding(.top, 20).padding(.bottom, 14)
      Divider()
      ScrollView {
        VStack(alignment: .leading, spacing: 14) {
          if let instanceName = approval.instanceName {
            field(L10n.text("Vault"), value: instanceName)
          }
          if let networkMode = approval.networkMode {
            field(
              L10n.text("Network mode"),
              value: activityNetworkModeLabelKey(mode: networkMode)
                .map(activityLocalized) ?? networkMode)
          }
          if let rulesSummary = approval.rulesSummary {
            blockField(L10n.text("Rules"), value: rulesSummary)
          }
          if let contractSummary = approval.contractSummary {
            blockField(L10n.text("Goal contract"), value: contractSummary)
          }
          if let recipient = approval.recipient {
            field(L10n.text("Recipient"), value: recipient)
          }
          if let subject = approval.subject {
            field(L10n.text("Subject"), value: subject)
          }
          if let body = approval.body {
            blockField(L10n.text("Full text"), value: body)
          }
          if needsSelection, let candidateCount = approval.candidateCount {
            Text(
              L10n.text(
                "\(candidateCount) saved logins match. Choose which one may be read on the approval card in chat."
              )
            )
            .font(.system(size: 12.5)).foregroundStyle(NativePalette.text)
            .padding(.horizontal, 12).padding(.vertical, 10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
              NativePalette.warning.opacity(0.1), in: RoundedRectangle(cornerRadius: 10))
          }
          Text("Credentials in this text are masked before they reach this screen.")
            .font(.system(size: 12)).foregroundStyle(NativePalette.muted)
        }
        .padding(.horizontal, 20).padding(.vertical, 16)
        .frame(maxWidth: .infinity, alignment: .leading)
      }
      Divider()
      HStack(spacing: 10) {
        Button(L10n.text("Cancel")) { onCancel() }
          .font(.system(size: 14, weight: .semibold))
          .frame(maxWidth: .infinity, minHeight: 48)
          .foregroundStyle(NativePalette.background)
          .background(NativePalette.text, in: Capsule())
          .disabled(busy)
          .opacity(busy ? 0.5 : 1)
          .focused($cancelFocused)
          .accessibilityIdentifier("activity-confirm-cancel")
        Button {
          onConfirm()
        } label: {
          if busy {
            HStack(spacing: 8) {
              ProgressView()
              Text("Approving…").font(.system(size: 14, weight: .semibold))
            }
            .frame(maxWidth: .infinity, minHeight: 48)
          } else {
            Text(activityLocalized(activityApproveLabelKey(kind: approval.kind)))
              .font(.system(size: 14, weight: .semibold))
              .frame(maxWidth: .infinity, minHeight: 48)
          }
        }
        .buttonStyle(.plain)
        .foregroundStyle(NativePalette.text)
        .overlay(Capsule().strokeBorder(NativePalette.separator, lineWidth: 1))
        .disabled(busy || needsSelection)
        .opacity(busy || needsSelection ? 0.5 : 1)
        .accessibilityIdentifier("activity-confirm-approve")
      }
      .padding(.horizontal, 20).padding(.vertical, 14)
    }
    .background(NativePalette.background)
    .presentationDetents([.large])
    .presentationDragIndicator(.visible)
    .interactiveDismissDisabled(busy)
    .onAppear { cancelFocused = true }
    .accessibilityIdentifier("activity-confirm")
    .accessibilityLabel(L10n.text("Review before approving"))
  }

  private func field(_ label: String, value: String) -> some View {
    VStack(alignment: .leading, spacing: 2) {
      Text(label).font(.system(size: 12)).foregroundStyle(NativePalette.muted)
      Text(value).font(.system(size: 13, weight: .medium))
        .foregroundStyle(NativePalette.text).textSelection(.enabled)
    }
  }

  private func blockField(_ label: String, value: String) -> some View {
    VStack(alignment: .leading, spacing: 4) {
      Text(label).font(.system(size: 12)).foregroundStyle(NativePalette.muted)
      Text(value).font(.system(size: 13)).foregroundStyle(NativePalette.text)
        .textSelection(.enabled)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 12).padding(.vertical, 10)
        .background(NativePalette.surface, in: RoundedRectangle(cornerRadius: 10))
    }
  }
}
