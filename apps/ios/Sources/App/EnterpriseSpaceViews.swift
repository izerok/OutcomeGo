import SwiftUI

// MARK: - Persistent Space Badge

/// Compact persistent indicator showing whether the user is currently in a personal or enterprise space.
struct SpaceIdentityBadge: View {
  let isEnterprise: Bool
  let label: String
  var compact = false

  var body: some View {
    HStack(spacing: 5) {
      Image(systemName: isEnterprise ? "building.2.fill" : "person.fill")
        .font(.system(size: compact ? 10 : 11, weight: .semibold))
      Text(label)
        .font(.system(size: compact ? 11 : 12, weight: .medium))
        .lineLimit(1)
        .truncationMode(.tail)
    }
    .foregroundStyle(isEnterprise ? NativePalette.link : NativePalette.muted)
    .padding(.horizontal, compact ? 7 : 9)
    .padding(.vertical, compact ? 3 : 4)
    .background(
      (isEnterprise ? NativePalette.link.opacity(0.12) : Color(uiColor: .tertiarySystemFill)),
      in: Capsule()
    )
    .accessibilityIdentifier("space-identity-badge")
    .accessibilityLabel(label)
  }
}

// MARK: - Enterprise Blocking Upgrade & Capability Gate

/// Non-dismissible full-screen gate shown when an enterprise Hub or employee instance blocks access
/// due to missing mandatory capabilities, outdated client/instance versions, or unassigned instance.
struct EnterpriseUpgradeGateView: View {
  @Environment(AppStore.self) private var store
  let block: AppStore.EnterpriseUpgradeBlock

  private var isClientUpgrade: Bool {
    block.result.verdict == .enterpriseBlockedClientUpgradeRequired
  }

  private var title: String {
    if block.result.errorCode == .employeeInstanceUnassigned {
      return "尚未分配企业员工实例"
    }
    return isClientUpgrade ? "需要升级客户端才能进入企业空间" : "企业员工实例需要升级"
  }

  private var symbol: String {
    if block.result.errorCode == .employeeInstanceUnassigned {
      return "person.crop.circle.badge.exclamationmark"
    }
    return isClientUpgrade ? "arrow.up.circle.fill" : "exclamationmark.shield.fill"
  }

  private var personalPartitions: [SessionRecord] {
    store.savedPartitions.filter { !$0.isEnterprise }
  }

  var body: some View {
    NavigationStack {
      ScrollView {
        VStack(alignment: .leading, spacing: 20) {
          VStack(alignment: .leading, spacing: 10) {
            Image(systemName: symbol)
              .font(.system(size: 40))
              .foregroundStyle(NativePalette.warning)
              .accessibilityHidden(true)
            Text(title)
              .font(.title2.weight(.bold))
              .fixedSize(horizontal: false, vertical: true)
            if let name = block.enterpriseName, !name.isEmpty {
              SpaceIdentityBadge(isEnterprise: true, label: "企业空间 · \(name)")
            }
            Text(block.message)
              .font(.subheadline)
              .foregroundStyle(NativePalette.muted)
              .fixedSize(horizontal: false, vertical: true)
          }

          VStack(alignment: .leading, spacing: 10) {
            LabeledContent("企业 Hub", value: ServerAddressText.authority(block.server))
            if let recommended = block.result.recommendedClientVersion, !recommended.isEmpty {
              LabeledContent("建议客户端版本", value: recommended)
            }
            if !block.result.missingClientCapabilities.isEmpty {
              VStack(alignment: .leading, spacing: 4) {
                Text("缺失的客户端强制能力")
                  .font(.footnote.weight(.semibold))
                  .foregroundStyle(NativePalette.muted)
                Text(block.result.missingClientCapabilities.joined(separator: ", "))
                  .font(.system(.caption, design: .monospaced))
                  .foregroundStyle(NativePalette.text)
                  .fixedSize(horizontal: false, vertical: true)
              }
            }
            if !block.result.missingInstanceCapabilities.isEmpty {
              VStack(alignment: .leading, spacing: 4) {
                Text("缺失的员工实例强制能力")
                  .font(.footnote.weight(.semibold))
                  .foregroundStyle(NativePalette.muted)
                Text(block.result.missingInstanceCapabilities.joined(separator: ", "))
                  .font(.system(.caption, design: .monospaced))
                  .foregroundStyle(NativePalette.text)
                  .fixedSize(horizontal: false, vertical: true)
              }
            }
          }
          .padding(16)
          .frame(maxWidth: .infinity, alignment: .leading)
          .background(NativePalette.assistant, in: RoundedRectangle(cornerRadius: 16))

          VStack(spacing: 12) {
            if isClientUpgrade, let downloadURL = MobileRelease.downloadURL {
              Link(destination: downloadURL) {
                Text("升级 iOS 客户端")
                  .font(.body.weight(.semibold))
                  .frame(maxWidth: .infinity)
                  .padding(.vertical, 12)
              }
              .buttonStyle(.borderedProminent)
              .accessibilityIdentifier("enterprise-gate-upgrade")
            }

            Button {
              Task { await store.retryEnterpriseGate() }
            } label: {
              Text("重新检查")
                .frame(maxWidth: .infinity)
                .padding(.vertical, 10)
            }
            .buttonStyle(.bordered)
            .accessibilityIdentifier("enterprise-gate-retry")

            if let personal = personalPartitions.first {
              Button {
                store.switchToPartition(personal)
              } label: {
                Text("切换到个人空间（\(ServerAddressText.authority(personal.server))）")
                  .frame(maxWidth: .infinity)
                  .padding(.vertical, 10)
              }
              .buttonStyle(.bordered)
              .accessibilityIdentifier("enterprise-gate-switch-personal")
            }

            Button(role: .destructive) {
              store.leaveEnterpriseBlock()
            } label: {
              Text("返回服务器地址页")
                .frame(maxWidth: .infinity)
                .padding(.vertical, 10)
            }
            .buttonStyle(.borderless)
            .accessibilityIdentifier("enterprise-gate-back")
          }

          Text("个人空间独立运行，不受企业版本或能力门禁影响。")
            .font(.footnote)
            .foregroundStyle(NativePalette.muted)
            .frame(maxWidth: .infinity, alignment: .center)
        }
        .padding(24)
      }
      .nativeCanvas()
      .navigationTitle("企业空间准入")
      .navigationBarTitleDisplayMode(.inline)
    }
    .interactiveDismissDisabled(true)
    .accessibilityIdentifier("enterprise-upgrade-gate")
  }
}

// MARK: - Enterprise Invite Confirmation Sheet

/// Shown when the user opens an `outcomego://app/v1/enterprise/join?hub=...&invite=...` deep link.
/// Displays the real enterprise identity verified live from the Hub and requires independent auth.
struct EnterpriseInviteConfirmationSheet: View {
  @Environment(AppStore.self) private var store
  let invite: AppStore.PendingEnterpriseInvite

  var body: some View {
    NavigationStack {
      VStack(alignment: .leading, spacing: 20) {
        VStack(alignment: .leading, spacing: 8) {
          SpaceIdentityBadge(isEnterprise: true, label: "企业空间邀请")
          Text("加入 \(invite.verifiedEnterpriseName)")
            .font(.title2.weight(.bold))
          Text("已实时核验目标企业 Hub 身份。继续后将切换至该企业空间的独立认证流程，不会复用其他空间的登录凭据。")
            .font(.subheadline)
            .foregroundStyle(NativePalette.muted)
            .fixedSize(horizontal: false, vertical: true)
        }

        VStack(alignment: .leading, spacing: 10) {
          LabeledContent("企业名称", value: invite.verifiedEnterpriseName)
          LabeledContent("企业标识", value: invite.verifiedEnterpriseId)
          LabeledContent("企业 Hub", value: ServerAddressText.authority(invite.target.hubUrl))
          if let expected = invite.target.expectedEnterpriseName,
            !expected.isEmpty,
            expected != invite.verifiedEnterpriseName
          {
            Text("链接展示名（\(expected)）与 Hub 实时返回的企业名不一致，请以 Hub 核验结果为准。")
              .font(.footnote)
              .foregroundStyle(NativePalette.warning)
          }
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(NativePalette.assistant, in: RoundedRectangle(cornerRadius: 16))

        Spacer(minLength: 8)

        VStack(spacing: 12) {
          Button {
            store.confirmEnterpriseInvite(invite)
          } label: {
            Text("确认并前往企业登录")
              .font(.body.weight(.semibold))
              .frame(maxWidth: .infinity)
              .padding(.vertical, 12)
          }
          .buttonStyle(.borderedProminent)
          .accessibilityIdentifier("enterprise-invite-confirm")

          Button("取消", role: .cancel) {
            store.dismissEnterpriseInvite()
          }
          .frame(maxWidth: .infinity)
          .accessibilityIdentifier("enterprise-invite-cancel")
        }
      }
      .padding(24)
      .nativeCanvas()
      .navigationTitle("确认企业邀请")
      .navigationBarTitleDisplayMode(.inline)
    }
    .accessibilityIdentifier("enterprise-invite-sheet")
  }
}

// MARK: - Enterprise Fail-Closed Offline & Policy Notice Banners

struct EnterprisePausedOfflineBanner: View {
  @Environment(AppStore.self) private var store

  private var personalPartition: SessionRecord? {
    store.savedPartitions.first { !$0.isEnterprise }
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack(spacing: 8) {
        Image(systemName: "wifi.exclamationmark")
          .foregroundStyle(NativePalette.warning)
        Text("企业连接已安全暂停")
          .font(.subheadline.weight(.semibold))
          .foregroundStyle(NativePalette.text)
      }
      Text(
        store.enterprisePauseReason
          ?? "当前无法连接企业 Hub 或确认企业策略，已暂停新的受控企业操作，不会自动回退到个人服务器。"
      )
      .font(.footnote)
      .foregroundStyle(NativePalette.muted)
      .fixedSize(horizontal: false, vertical: true)

      HStack(spacing: 10) {
        Button("重新验证连接") {
          Task { await store.retryEnterpriseConnection() }
        }
        .buttonStyle(.borderedProminent)
        .controlSize(.small)
        .accessibilityIdentifier("enterprise-paused-retry")

        Button(personalPartition != nil ? "切换到个人空间" : "切换服务器") {
          if let personal = personalPartition {
            store.switchToPartition(personal)
          } else {
            store.switchToAnotherSpace(connectToEnterprise: false)
          }
        }
        .buttonStyle(.bordered)
        .controlSize(.small)
        .accessibilityIdentifier("enterprise-paused-switch-personal")
      }
    }
    .padding(14)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(NativePalette.warning.opacity(0.12), in: RoundedRectangle(cornerRadius: 14))
    .padding(.horizontal, 16)
    .accessibilityIdentifier("enterprise-paused-banner")
  }
}

struct EnterprisePolicyNoticeBanner: View {
  let state: EnterprisePolicyState
  let enterpriseName: String?

  private var title: String {
    switch state {
    case .restrictedExpired: return "企业空间已进入到期受限状态"
    case .exiting: return "企业空间正在退出流程中"
    default: return "企业策略提示"
    }
  }

  private var detail: String {
    let prefix = enterpriseName.map { "当前企业（\($0)）" } ?? "当前企业空间"
    switch state {
    case .restrictedExpired:
      return "\(prefix)商业授权已到期，仅开放获准的只读或受限操作，请联系企业管理员处理。"
    case .exiting:
      return "\(prefix)正处于整体退出窗口，受控功能将按企业策略逐步收口，请联系企业管理员。"
    default:
      return ""
    }
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      HStack(spacing: 8) {
        Image(systemName: "exclamationmark.triangle.fill")
          .foregroundStyle(NativePalette.warning)
        Text(title)
          .font(.subheadline.weight(.semibold))
          .foregroundStyle(NativePalette.text)
      }
      Text(detail)
        .font(.footnote)
        .foregroundStyle(NativePalette.muted)
        .fixedSize(horizontal: false, vertical: true)
    }
    .padding(14)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(NativePalette.warning.opacity(0.10), in: RoundedRectangle(cornerRadius: 14))
    .padding(.horizontal, 16)
    .accessibilityIdentifier("enterprise-policy-notice-banner")
  }
}

// MARK: - 017.2 Read-Only Personal Enterprise Token Usage View

/// Replaces the Model settings entry in enterprise space.
/// Displays ONLY the signed-in employee's read-only Token usage for the current enterprise.
/// Never displays model names, providers, accounts, costs, budgets, quotas, or other users' data,
/// and never coerces missing/unknown counts to `0`.
struct EnterpriseTokenUsageView: View {
  @Environment(AppStore.self) private var store
  @State private var usage: PersonalEnterpriseTokenUsageView?
  @State private var loading = true
  @State private var loadFailed = false

  var body: some View {
    NativeForm {
      Section {
        LabeledContent("当前空间", value: store.activeSpaceBadgeText)
          .accessibilityIdentifier("token-usage-space")
        LabeledContent("统计对象", value: store.accountDisplayName)
          .accessibilityIdentifier("token-usage-user")
      } header: {
        Text("企业空间")
      } footer: {
        SettingsFooter("企业空间统一由企业 Hub 提供模型服务，员工端不提供自定义模型或供应商配置。")
      }

      Section {
        if loading && usage == nil {
          LoadingOrbLabel(title: L10n.text("Loading…"))
        } else if let usage {
          LabeledContent("统计周期", value: localizedWindowLabel(usage.windowLabel))
            .accessibilityIdentifier("token-usage-window")
          LabeledContent("总 Token 用量", value: usage.formattedTotalTokens)
            .monospacedDigit()
            .accessibilityIdentifier("token-usage-total")
          if usage.inputTokens != nil || usage.status != .ready {
            LabeledContent("输入 Token", value: usage.formattedCount(usage.inputTokens))
              .monospacedDigit()
              .accessibilityIdentifier("token-usage-input")
          }
          if usage.outputTokens != nil || usage.status != .ready {
            LabeledContent("输出 Token", value: usage.formattedCount(usage.outputTokens))
              .monospacedDigit()
              .accessibilityIdentifier("token-usage-output")
          }
          if let updatedAt = usage.updatedAt {
            LabeledContent("最近更新", value: formattedTimestamp(updatedAt))
              .accessibilityIdentifier("token-usage-updated-at")
          }
        } else {
          LabeledContent("总 Token 用量", value: "未知")
            .accessibilityIdentifier("token-usage-total")
          if loadFailed {
            Text("暂时无法获取本人 Token 用量统计，显示为“未知”且不会以 0 替代。")
              .font(.footnote)
              .foregroundStyle(NativePalette.muted)
          }
        }
      } header: {
        Text("本人只读 Token 用量")
      } footer: {
        SettingsFooter("仅展示本人在当前企业空间内的只读 Token 汇总；统计同步中或缺失时显示“未知”。")
      }

      Section {
        Button {
          Task { await load() }
        } label: {
          HStack(spacing: 8) {
            if loading { LoadingOrb(size: 16).accessibilityHidden(true) }
            Text("刷新用量")
          }
        }
        .disabled(loading || store.isEnterprisePausedOffline)
        .accessibilityIdentifier("token-usage-refresh")
      }
    }
    .navigationTitle("Token 用量")
    .navigationBarTitleDisplayMode(.inline)
    .task { await load() }
    .refreshable { await load() }
  }

  private func load() async {
    loading = true
    loadFailed = false
    defer { loading = false }
    guard !store.isEnterprisePausedOffline else {
      usage = nil
      loadFailed = true
      return
    }
    do {
      usage = try await store.fetchEnterpriseTokenUsage()
    } catch {
      if !UserFacingError.isCancelled(error) {
        usage = nil
        loadFailed = true
      }
    }
  }

  private func localizedWindowLabel(_ raw: String) -> String {
    switch raw {
    case "current_month": return "本月"
    case "today": return "今日"
    case "current_period": return "当前统计周期"
    default: return raw
    }
  }

  private func formattedTimestamp(_ iso: String) -> String {
    let parser = ISO8601DateFormatter()
    parser.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    guard let date = parser.date(from: iso) ?? ISO8601DateFormatter().date(from: iso) else {
      return iso
    }
    let formatter = DateFormatter()
    formatter.dateStyle = .short
    formatter.timeStyle = .short
    return formatter.string(from: date)
  }
}

/// Defense-in-depth read-only notice rendered if any hidden model/image/transcription settings view
/// is navigated to programmatically while inside an enterprise space.
struct EnterpriseManagedNoticeView: View {
  let title: String
  let detail: String

  var body: some View {
    NativeForm {
      Section {
        Text(detail)
          .font(.subheadline)
          .foregroundStyle(NativePalette.muted)
      } header: {
        Text("企业空间统一托管")
      }
    }
    .navigationTitle(title)
    .navigationBarTitleDisplayMode(.inline)
    .accessibilityIdentifier("enterprise-managed-notice")
  }
}
