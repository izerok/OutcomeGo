import SwiftUI

/// Enterprise-only cross-employee collaboration & template reuse center (Specs 017.3 & 017.7).
/// Strictly hidden in personal spaces; contains zero model selectors, providers, prices, or budgets.
struct EnterpriseCollabTemplateView: View {
  @Environment(AppStore.self) private var store
  @State private var selectedTab: Tab = .delegations
  @State private var directory: [EnterpriseDirectoryEntry] = []
  @State private var delegations: [EnterpriseDelegationSummary] = []
  @State private var templates: [EnterpriseTemplateCatalogItem] = []
  @State private var reauthTemplate: EnterpriseTemplateCatalogItem?
  @State private var reauthDraft = EnterpriseWorkflowReauthDraft()
  @State private var narrowedScopeText: [String: String] = [:]
  @State private var rejectReasonText: [String: String] = [:]
  @State private var forwardAssigneeText: [String: String] = [:]
  @State private var forwardPurposeText: [String: String] = [:]
  @State private var reworkNoteText: [String: String] = [:]
  @State private var exportSourceType = "bot"
  @State private var exportSourceId = ""
  @State private var exportPreview: EnterpriseTemplateExportPreviewSummary?
  @State private var loading = false
  @State private var feedbackMessage: String?

  enum Tab: String, CaseIterable {
    case directory = "企业目录"
    case delegations = "委派裁决"
    case templates = "企业模板"
  }

  var body: some View {
    if !store.isEnterpriseSpace {
      EmptyView()
    } else {
      NativeList {
        Section {
          Picker("分区", selection: $selectedTab) {
            ForEach(Tab.allCases, id: \.self) { tab in
              Text(tab.rawValue).tag(tab)
            }
          }
          .pickerStyle(.segmented)
        } header: {
          SpaceIdentityBadge(isEnterprise: true, label: store.activeSpaceBadgeText)
        }

        if let feedbackMessage {
          Section {
            Text(feedbackMessage)
              .font(.footnote)
              .foregroundStyle(NativePalette.muted)
          }
        }

        switch selectedTab {
        case .directory:
          directorySection
        case .delegations:
          delegationsSection
        case .templates:
          templatesSection
        }
      }
      .navigationTitle("企业协作与模板")
      .navigationBarTitleDisplayMode(.inline)
      .accessibilityIdentifier("enterprise-collab-template-view")
      .task { await reloadAll() }
      .refreshable { await reloadAll() }
      .sheet(item: $reauthTemplate) { template in
        EnterpriseWorkflowReauthSheet(
          template: template,
          draft: $reauthDraft,
          onCancel: { reauthTemplate = nil },
          onConfirm: {
            let selected = template
            let draft = reauthDraft
            reauthTemplate = nil
            Task { await instantiateWorkflow(template: selected, draft: draft) }
          }
        )
      }
    }
  }

  private func reloadAll() async {
    guard store.isEnterpriseSpace, !loading else { return }
    loading = true
    defer { loading = false }
    if let loadedDir = try? await store.fetchEnterpriseDirectory() {
      directory = loadedDir
    }
    if let loadedDel = try? await store.fetchEnterpriseDelegations() {
      delegations = loadedDel
    }
    if let loadedTpl = try? await store.fetchEnterpriseTemplateCatalog() {
      templates = loadedTpl
    }
  }

  private func submitDecision(
    delegation: EnterpriseDelegationSummary,
    decision: EnterpriseDelegationDecisionKind,
    narrowedResources: [String] = [],
    reason: String = ""
  ) async {
    let targetId = delegation.hubDelegationId.isEmpty ? delegation.id : delegation.hubDelegationId
    do {
      let updated = try await store.decideEnterpriseDelegation(
        delegationId: targetId,
        decision: decision,
        narrowedResources: narrowedResources,
        reason: reason
      )
      delegations = delegations.map { $0.id == updated.id ? updated : $0 }
      feedbackMessage = "已提交委派裁决：\(delegation.purpose)"
    } catch {
      feedbackMessage = UserFacingError.message(error)
    }
  }

  private func submitForward(
    parent: EnterpriseDelegationSummary,
    assigneeUserId: String,
    purpose: String,
    resources: [String]
  ) async {
    do {
      _ = try await store.forwardEnterpriseDelegation(
        parent: parent,
        assigneeUserId: assigneeUserId,
        purpose: purpose,
        resources: resources
      )
      feedbackMessage = "已按不可变原始发起人链完成保源转派。"
      await reloadAll()
    } catch {
      feedbackMessage = UserFacingError.message(error)
    }
  }

  private func submitAcceptance(
    delegation: EnterpriseDelegationSummary,
    decision: String,
    reworkInstructions: String = ""
  ) async {
    let targetId = delegation.hubDelegationId.isEmpty ? delegation.id : delegation.hubDelegationId
    do {
      let updated = try await store.decideEnterpriseDelegationAcceptance(
        delegationId: targetId,
        decision: decision,
        expectedAcceptanceLockVersion: delegation.acceptanceLockVersion,
        reworkInstructions: reworkInstructions
      )
      delegations = delegations.map { $0.id == updated.id ? updated : $0 }
      feedbackMessage = decision == "accept" ? "已验收并锁定版本。" : "已退回返工。"
    } catch {
      feedbackMessage = UserFacingError.message(error)
    }
  }

  private func importBot(_ item: EnterpriseTemplateCatalogItem) async {
    do {
      let botId = try await store.importEnterpriseBotTemplate(
        templateId: item.templateId,
        templateVersion: item.latestVersion
      )
      feedbackMessage = "已导入独立机器人（\(botId)），原有个人模型绑定已剥离。"
    } catch {
      feedbackMessage = UserFacingError.message(error)
    }
  }

  private func instantiateWorkflow(
    template: EnterpriseTemplateCatalogItem,
    draft: EnterpriseWorkflowReauthDraft
  ) async {
    do {
      let outcomeId = try await store.instantiateEnterpriseOutcomeTemplate(
        templateId: template.templateId,
        templateVersion: template.latestVersion,
        draft: draft
      )
      feedbackMessage = "已完成重授权并创建 Outcome（\(outcomeId)）。"
    } catch {
      feedbackMessage = UserFacingError.message(error)
    }
  }

  private func runExportScan() async {
    do {
      let result = try await store.previewEnterpriseTemplateExport(
        sourceType: exportSourceType,
        sourceId: exportSourceId
      )
      exportPreview = result
      feedbackMessage = result.canSubmit ? "脱敏扫描通过，可确认后提交审核。" : "脱敏扫描发现阻断项，请先处理。"
    } catch {
      feedbackMessage = UserFacingError.message(error)
    }
  }

  @ViewBuilder
  private var directorySection: some View {
    Section {
      if directory.isEmpty {
        Text("企业目录仅展示同事信息，不暴露他人机器人控制入口。")
          .font(.subheadline)
          .foregroundStyle(NativePalette.muted)
      } else {
        ForEach(directory.map { $0.sanitized() }) { entry in
          VStack(alignment: .leading, spacing: 4) {
            HStack {
              Text(entry.displayName).font(.headline)
              Spacer()
              Text(entry.role.rawValue)
                .font(.caption)
                .foregroundStyle(NativePalette.muted)
            }
            if let dept = entry.department {
              Text(dept).font(.footnote).foregroundStyle(NativePalette.muted)
            }
          }
        }
      }
    } header: {
      Text("企业同事目录")
    }
  }

  @ViewBuilder
  private var delegationsSection: some View {
    Section {
      if delegations.isEmpty {
        Text("暂无待处理的跨员工委派任务。")
          .font(.subheadline)
          .foregroundStyle(NativePalette.muted)
      } else {
        ForEach(delegations) { delegation in
          VStack(alignment: .leading, spacing: 8) {
            Text(delegation.purpose).font(.headline)
            Text("项目：\(delegation.costCenterOrProject) · 原始发起人：\(delegation.originInitiatorUserId)")
              .font(.footnote)
              .foregroundStyle(NativePalette.muted)

            if delegation.requiresManualVerification {
              Text("委派已中断且外部副作用不明，人工核实前禁止自动重放。")
                .font(.footnote)
                .foregroundStyle(NativePalette.warning)
            }

            if delegation.hasRestrictedEvidence {
              Text("证据受限或需要补充授权证明材料。")
                .font(.footnote)
                .foregroundStyle(NativePalette.warning)
            }

            if delegation.isAcceptanceLocked {
              Label("已锁定验收 v\(delegation.acceptanceLockVersion)", systemImage: "lock.fill")
                .font(.caption.weight(.semibold))
            }

            if !delegation.lateReceiptNotices.isEmpty {
              VStack(alignment: .leading, spacing: 4) {
                Text("迟到回执（只读，不覆盖已锁定验收结论）")
                  .font(.caption.weight(.semibold))
                  .foregroundStyle(NativePalette.link)
                ForEach(delegation.lateReceiptNotices) { notice in
                  Text("• \(notice.summary)")
                    .font(.caption)
                    .foregroundStyle(NativePalette.muted)
                }
              }
              .accessibilityIdentifier("late-receipt-readonly-\(delegation.id)")
            }

            if delegation.status == .pendingAcceptance && delegation.direction == "inbound" {
              TextField(
                "缩窄范围资源（逗号分隔）",
                text: Binding(
                  get: {
                    narrowedScopeText[delegation.id]
                      ?? delegation.scope.allowedResources.joined(separator: ", ")
                  },
                  set: { narrowedScopeText[delegation.id] = $0 }
                )
              )
              TextField(
                "拒绝原因（拒绝时填写）",
                text: Binding(
                  get: { rejectReasonText[delegation.id] ?? "" },
                  set: { rejectReasonText[delegation.id] = $0 }
                )
              )
              HStack(spacing: 8) {
                Button("承接") {
                  Task { await submitDecision(delegation: delegation, decision: .accept) }
                }
                .buttonStyle(.borderedProminent)
                Button("缩窄承接") {
                  let resources = (narrowedScopeText[delegation.id] ?? delegation.scope.allowedResources.joined(separator: ", "))
                    .split(separator: ",")
                    .map { String($0).trimmingCharacters(in: .whitespacesAndNewlines) }
                    .filter { !$0.isEmpty }
                  let result = EnterpriseCollaborationValidator.validateDecision(
                    delegation: delegation,
                    decision: .acceptNarrowed,
                    narrowedResources: resources
                  )
                  if result.valid {
                    Task {
                      await submitDecision(
                        delegation: delegation,
                        decision: .acceptNarrowed,
                        narrowedResources: resources
                      )
                    }
                  } else {
                    feedbackMessage = "缩窄范围超出原始授权边界。"
                  }
                }
                .buttonStyle(.bordered)
                Button("拒绝", role: .destructive) {
                  let reason = rejectReasonText[delegation.id] ?? ""
                  let result = EnterpriseCollaborationValidator.validateDecision(
                    delegation: delegation,
                    decision: .reject,
                    rejectionReason: reason
                  )
                  if result.valid {
                    Task {
                      await submitDecision(
                        delegation: delegation,
                        decision: .reject,
                        reason: reason
                      )
                    }
                  } else {
                    feedbackMessage = "请先填写拒绝原因。"
                  }
                }
                .buttonStyle(.bordered)
              }
            }

            if delegation.direction == "inbound",
              delegation.scope.allowForwarding,
              delegation.status == .accepted || delegation.status == .inProgress
            {
              TextField(
                "保源转派同事用户 ID",
                text: Binding(
                  get: { forwardAssigneeText[delegation.id] ?? "" },
                  set: { forwardAssigneeText[delegation.id] = $0 }
                )
              )
              TextField(
                "子委派用途",
                text: Binding(
                  get: { forwardPurposeText[delegation.id] ?? "" },
                  set: { forwardPurposeText[delegation.id] = $0 }
                )
              )
              Button("提交保源转派") {
                let resources = (narrowedScopeText[delegation.id] ?? delegation.scope.allowedResources.joined(separator: ", "))
                  .split(separator: ",")
                  .map { String($0).trimmingCharacters(in: .whitespacesAndNewlines) }
                  .filter { !$0.isEmpty }
                let assignee = (forwardAssigneeText[delegation.id] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                let purpose = (forwardPurposeText[delegation.id] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                let check = EnterpriseCollaborationValidator.validateOriginPreservingForward(
                  parent: delegation,
                  forwardOriginInitiatorUserId: delegation.originInitiatorUserId,
                  forwardOriginOutcomeRef: delegation.originOutcomeRef,
                  forwardResources: resources
                )
                if check.valid && !assignee.isEmpty && !purpose.isEmpty {
                  Task {
                    await submitForward(
                      parent: delegation,
                      assigneeUserId: assignee,
                      purpose: purpose,
                      resources: resources
                    )
                  }
                } else {
                  feedbackMessage = "请填写转派同事与用途，且范围不得超过原始授权上限。"
                }
              }
              .buttonStyle(.bordered)
            }

            if delegation.direction == "outbound",
              delegation.status == .delivered,
              !delegation.isAcceptanceLocked
            {
              TextField(
                "返工说明（退回返工时必填）",
                text: Binding(
                  get: { reworkNoteText[delegation.id] ?? "" },
                  set: { reworkNoteText[delegation.id] = $0 }
                )
              )
              HStack(spacing: 8) {
                Button("验收通过并锁定") {
                  Task { await submitAcceptance(delegation: delegation, decision: "accept") }
                }
                .buttonStyle(.borderedProminent)
                Button("退回返工") {
                  let note = (reworkNoteText[delegation.id] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                  if note.isEmpty {
                    feedbackMessage = "退回返工前请填写返工说明。"
                  } else {
                    Task {
                      await submitAcceptance(
                        delegation: delegation,
                        decision: "request_rework",
                        reworkInstructions: note
                      )
                    }
                  }
                }
                .buttonStyle(.bordered)
              }
            }
          }
          .padding(.vertical, 4)
        }
      }
    } header: {
      Text("跨员工委派与验收")
    }
  }

  @ViewBuilder
  private var templatesSection: some View {
    Section {
      if templates.isEmpty {
        Text("暂无已批准的企业模板。模型由企业 Hub 统一管理，员工端不提供模型与预算配置。")
          .font(.subheadline)
          .foregroundStyle(NativePalette.muted)
      } else {
        ForEach(templates.map { $0.sanitized() }) { item in
          VStack(alignment: .leading, spacing: 6) {
            HStack {
              Text(item.title).font(.headline)
              Spacer()
              Text("v\(item.latestVersion)").font(.caption).foregroundStyle(NativePalette.muted)
            }
            Text(item.summary).font(.footnote).foregroundStyle(NativePalette.muted)
            if item.hasNewerVersion && item.status != .revoked {
              Text("有新版本可用（仅用于新建，不修改在途计划与个人记忆）。")
                .font(.caption)
                .foregroundStyle(NativePalette.link)
            }
            if item.status == .revoked {
              Text("已被企业策略撤回，禁止新导入。")
                .font(.caption)
                .foregroundStyle(NativePalette.warning)
            }
            if item.policyStatus == .pausedByPolicy {
              Text("受企业强制策略变更影响已暂停，待复核重授权。")
                .font(.caption)
                .foregroundStyle(NativePalette.warning)
            }
            if item.templateKind == .enterpriseBot {
              Button("导入为独立机器人") {
                Task { await importBot(item) }
              }
              .disabled(!item.canImport)
            } else {
              Button("配置重授权并创建 Outcome") {
                reauthDraft = EnterpriseWorkflowReauthDraft(
                  ownerId: store.accountDisplayName,
                  roleAssignments: item.roleSlots.map {
                    EnterpriseWorkflowRoleAssignment(
                      slotKey: $0.slotKey,
                      assigneeType: $0.collaborationMode == "cross_employee_delegation"
                        ? "colleague_delegation"
                        : "self_human",
                      userId: $0.collaborationMode == "cross_employee_delegation"
                        ? ""
                        : store.accountDisplayName
                    )
                  },
                  pluginGrants: item.requiredPlugins.map {
                    EnterpriseWorkflowPluginGrant(pluginId: $0.pluginId, approved: false)
                  }
                )
                reauthTemplate = item
              }
              .disabled(!item.canImport)
            }
          }
          .padding(.vertical, 4)
        }
      }
    } header: {
      Text("企业模板目录")
    } footer: {
      Text("企业模板导入严格忽略个人模型绑定与历史审批，不展示任何模型价格或企业预算。")
    }

    Section("模板脱敏导出扫描") {
      Picker("导出类型", selection: $exportSourceType) {
        Text("企业机器人").tag("bot")
        Text("已验收 Outcome").tag("outcome")
      }
      .pickerStyle(.segmented)
      TextField("来源机器人或已验收 Outcome ID", text: $exportSourceId)
      Button("执行脱敏扫描") {
        Task { await runExportScan() }
      }
      .disabled(exportSourceId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
      if let preview = exportPreview {
        if !preview.strippedFields.isEmpty {
          Text("已自动剥离：\(preview.strippedFields.joined(separator: ", "))")
            .font(.caption)
            .foregroundStyle(NativePalette.muted)
        }
        if !preview.blockers.isEmpty {
          Text("阻断项：\(preview.blockers.joined(separator: "；"))")
            .font(.caption)
            .foregroundStyle(NativePalette.warning)
        }
      }
    }
  }
}

private struct EnterpriseWorkflowReauthSheet: View {
  let template: EnterpriseTemplateCatalogItem
  @Binding var draft: EnterpriseWorkflowReauthDraft
  let onCancel: () -> Void
  let onConfirm: () -> Void

  private var validation: EnterpriseValidationResult {
    EnterpriseCollaborationValidator.validateWorkflowReauth(
      draft: draft,
      requiredSlots: template.roleSlots,
      requiredPlugins: template.requiredPlugins
    )
  }

  var body: some View {
    NavigationStack {
      NativeForm {
        Section {
          TextField("负责人 ID", text: $draft.ownerId)
          TextField("承担项目或部门", text: $draft.chargebackProjectId)
          TextField("获准执行环境 ID", text: $draft.environmentId)
        } header: {
          Text("重授权基础信息")
        } footer: {
          Text("企业模型由 Hub 统一分配，此处不提供模型选择或预算配置。")
        }

        if !template.roleSlots.isEmpty {
          Section("角色槽位分配（跨员工槽位需发起全新委派确认）") {
            ForEach(template.roleSlots) { slot in
              TextField(
                "\(slot.roleName)（\(slot.slotKey)）参与人 ID",
                text: Binding(
                  get: {
                    draft.roleAssignments.first(where: { $0.slotKey == slot.slotKey })?.userId ?? ""
                  },
                  set: { newValue in
                    let trimmed = newValue.trimmingCharacters(in: .whitespacesAndNewlines)
                    let updated = EnterpriseWorkflowRoleAssignment(
                      slotKey: slot.slotKey,
                      assigneeType: slot.collaborationMode == "cross_employee_delegation"
                        ? "colleague_delegation"
                        : "self_human",
                      userId: trimmed.isEmpty ? nil : trimmed
                    )
                    if let idx = draft.roleAssignments.firstIndex(where: { $0.slotKey == slot.slotKey }) {
                      draft.roleAssignments[idx] = updated
                    } else {
                      draft.roleAssignments.append(updated)
                    }
                  }
                )
              )
            }
          }
        }

        if !template.requiredPlugins.isEmpty {
          Section("数据与插件授权（不继承历史授权）") {
            ForEach(template.requiredPlugins) { plugin in
              Toggle(
                plugin.pluginId,
                isOn: Binding(
                  get: {
                    draft.pluginGrants.first(where: { $0.pluginId == plugin.pluginId })?.approved
                      ?? false
                  },
                  set: { approved in
                    draft.pluginGrants = template.requiredPlugins.map { candidate in
                      if candidate.pluginId == plugin.pluginId {
                        return EnterpriseWorkflowPluginGrant(pluginId: candidate.pluginId, approved: approved)
                      }
                      let existing =
                        draft.pluginGrants.first(where: { $0.pluginId == candidate.pluginId })?.approved
                        ?? false
                      return EnterpriseWorkflowPluginGrant(pluginId: candidate.pluginId, approved: existing)
                    }
                  }
                )
              )
            }
          }
        }

        Section("审批重确认") {
          Toggle("重新评估全部审批节点（不继承历史审批证明）", isOn: $draft.approvalConfirmed)
        }

        if !validation.valid {
          Section {
            Text("缺少必填重授权项：\(validation.missingFields.joined(separator: ", "))")
              .font(.footnote)
              .foregroundStyle(NativePalette.warning)
          }
        }
      }
      .navigationTitle("重授权向导")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button("取消", action: onCancel)
        }
        ToolbarItem(placement: .confirmationAction) {
          Button("确认创建", action: onConfirm)
            .disabled(!validation.valid)
        }
      }
    }
    .accessibilityIdentifier("enterprise-workflow-reauth-sheet")
  }
}
