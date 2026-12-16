import SwiftUI

/// Per-bot model override screen opened from ConversationDetails.
struct BotModelSettingsView: View {
  @Environment(AppStore.self) private var store
  @Environment(\.dismiss) private var dismiss
  let botID: String

  @State private var settings: ServerSettings?
  @State private var loading = false
  @State private var loadError: String?
  @State private var saving = false
  @State private var saveError: String?
  @State private var providerId = ""
  @State private var modelId = ""
  @State private var reasoning = ""
  @State private var choosingModel = false
  @State private var initialized = false

  private var bot: Bot? { store.bots.first { $0.id == botID } }
  private var connectedProviders: [InferenceProvider] {
    (settings?.providers ?? []).filter(\.connected)
  }
  private var selectedProvider: InferenceProvider? {
    connectedProviders.first { $0.id == providerId }
  }
  private var models: [InferenceModel] {
    guard !providerId.isEmpty else { return [] }
    return (settings?.models ?? []).filter {
      $0.providerId == providerId || settings?.modelProviderId == providerId
    }
  }
  private var selectedModel: InferenceModel? {
    models.first { $0.modelId == modelId }
  }
  private var reasoningLevels: [String] {
    let base: [String]
    if let selectedModel {
      base = selectedModel.reasoningLevels
    } else {
      base = ModelSetupCatalog.reasoningLevels
    }
    guard !base.isEmpty else { return [] }
    if !reasoning.isEmpty, !base.contains(reasoning) { return [reasoning] + base }
    return base
  }
  private var effectiveReasoningValue: String {
    if !reasoning.isEmpty, reasoningLevels.contains(reasoning) { return reasoning }
    if let defaultLevel = selectedModel?.defaultReasoningLevel, reasoningLevels.contains(defaultLevel) {
      return defaultLevel
    }
    return reasoningLevels.first ?? selectedModel?.defaultReasoningLevel ?? "off"
  }
  private var configuredUnavailable: Bool {
    guard !providerId.isEmpty, settings != nil, !loading else { return false }
    if selectedProvider == nil { return true }
    if !models.isEmpty, selectedModel == nil { return true }
    return false
  }
  private var canSave: Bool {
    !saving && !loading && (providerId.isEmpty || !modelId.isEmpty)
  }
  private var hasUnsavedChange: Bool {
    guard initialized else { return false }
    let saved = bot?.model
    if providerId.isEmpty { return saved != nil }
    let targetReasoning = resolvedReasoningForSave()
    return saved?.providerId != providerId
      || saved?.modelId != modelId
      || (saved?.reasoning ?? "") != (targetReasoning ?? "")
  }

  var body: some View {
    if store.hidesModelSettings {
      EnterpriseManagedNoticeView(
        title: "模型",
        detail: "企业空间的 Bot 模型由企业 Hub 统一路由管理，不提供单 Bot 模型覆盖或底层模型信息。")
    } else {
      botModelForm
    }
  }

  private var botModelForm: some View {
    NativeForm {
      if let loadError, settings == nil {
        Section {
          Text(loadError).foregroundStyle(NativePalette.destructive)
          Button("Try again") { Task { await loadCatalog(providerId.isEmpty ? nil : providerId, autoPick: false) } }
        }
      } else {
        Section {
          Menu {
            Picker(
              "Provider",
              selection: Binding(
                get: { providerId },
                set: { next in selectProvider(next) })
            ) {
              Text("Use global model").tag("")
              if !providerId.isEmpty, selectedProvider == nil {
                Text(settings?.provider(providerId)?.displayName ?? providerId).tag(providerId)
              }
              ForEach(connectedProviders) { candidate in
                Label {
                  Text(candidate.displayName)
                } icon: {
                  ProviderRowMark(provider: candidate)
                }.tag(candidate.id)
              }
            }
          } label: {
            HStack {
              Text("Provider").foregroundStyle(NativePalette.text)
              Spacer(minLength: 8)
              Text(providerDisplayLabel).foregroundStyle(NativePalette.muted)
              Image(systemName: "chevron.up.chevron.down").font(.footnote.weight(.semibold))
                .foregroundStyle(NativePalette.muted)
            }.contentShape(Rectangle())
          }
          .disabled(settings == nil || saving)
          .accessibilityIdentifier("bot-model-provider-picker")
        } footer: {
          SettingsFooter("Choose a dedicated model suited to this bot's role, or clear to follow global settings.")
        }

        if !providerId.isEmpty {
          Section {
            if loading {
              LoadingOrbLabel(title: L10n.text("Loading…"))
            } else if !models.isEmpty {
              ModelDropdown(
                models: models,
                selected: modelId,
                recommended: settings?.recommendedModel?.modelId,
                disabled: saving,
                accessibilityID: "bot-model-picker",
                horizontalPadding: 0,
                search: { choosingModel = true },
                choose: { chooseModel($0) })
            } else {
              LabeledContent("Model") {
                Text(modelId.isEmpty ? L10n.text("No models available") : modelId)
                  .foregroundStyle(NativePalette.muted)
              }
            }

            if !reasoningLevels.isEmpty {
              Picker(
                "Reasoning effort",
                selection: Binding(
                  get: { effectiveReasoningValue },
                  set: { reasoning = $0; saveError = nil })
              ) {
                ForEach(reasoningLevels, id: \.self) { level in
                  Text(Self.localizedReasoningLabel(level)).tag(level)
                }
              }
              .pickerStyle(.menu)
              .disabled(saving || loading)
              .accessibilityIdentifier("bot-model-reasoning-picker")
            } else if selectedModel?.reasoning == true {
              LabeledContent("Reasoning effort") {
                Text("Provider default").foregroundStyle(NativePalette.muted)
              }
            }
          } footer: {
            if let message = selectedProvider?.modelMessage {
              SettingsFooter(message)
            } else if selectedModel?.reasoning == true && reasoningLevels.isEmpty {
              SettingsFooter("This model manages reasoning automatically.")
            }
          }
        }

        if let effective = bot?.effectiveModel ?? settings?.savedModel {
          Section {
            LabeledContent("Effective model") {
              Text(verbatim: Self.formatEffectiveModel(effective))
                .foregroundStyle(NativePalette.muted)
                .multilineTextAlignment(.trailing)
            }
          }
        }

        if bot?.inferenceFallback != nil || configuredUnavailable {
          Section {
            Text("Configured model is unavailable; falling back cleanly.")
              .font(.footnote)
              .foregroundStyle(NativePalette.warning)
          }
        }

        if let saveError {
          Section {
            Text(saveError).font(.footnote).foregroundStyle(NativePalette.destructive)
          }
        }

        Section {
          Button {
            Task { await save() }
          } label: {
            HStack(spacing: 8) {
              if saving { LoadingOrb(size: 16).accessibilityHidden(true) }
              Text(saving ? L10n.text("Saving…") : L10n.text("Save"))
            }
          }
          .disabled(!canSave || !hasUnsavedChange)
          .accessibilityIdentifier("bot-model-save")

          if !providerId.isEmpty {
            Button("Use global model", role: .destructive) {
              providerId = ""
              modelId = ""
              reasoning = ""
              saveError = nil
            }
            .disabled(saving)
            .accessibilityIdentifier("bot-model-reset")
          }
        }
      }
    }
    .navigationTitle("Model")
    .navigationBarTitleDisplayMode(.inline)
    .sheet(isPresented: $choosingModel) {
      ModelSearchSheet(
        models: models,
        selected: modelId,
        recommended: settings?.recommendedModel?.modelId
      ) { chooseModel($0) }
    }
    .task(id: botID) {
      if !initialized {
        initialized = true
        if let saved = bot?.model {
          providerId = saved.providerId
          modelId = saved.modelId
          reasoning = saved.reasoning ?? ""
        }
      }
      await loadCatalog(providerId.isEmpty ? nil : providerId, autoPick: false)
    }
  }

  private var providerDisplayLabel: String {
    if providerId.isEmpty { return L10n.text("Use global model") }
    return settings?.provider(providerId)?.displayName ?? providerId
  }

  private func selectProvider(_ next: String) {
    saveError = nil
    if next.isEmpty {
      providerId = ""
      modelId = ""
      reasoning = ""
      return
    }
    guard next != providerId else { return }
    providerId = next
    modelId = ""
    reasoning = ""
    Task { await loadCatalog(next, autoPick: true) }
  }

  private func chooseModel(_ nextModelId: String) {
    modelId = nextModelId
    saveError = nil
    if let details = models.first(where: { $0.modelId == nextModelId }) {
      if details.reasoningLevels.isEmpty {
        reasoning = details.defaultReasoningLevel
      } else if !details.reasoningLevels.contains(reasoning) {
        reasoning = details.defaultReasoningLevel
      }
    }
  }

  private func loadCatalog(_ requestedProvider: String?, autoPick: Bool) async {
    loading = true
    loadError = nil
    defer { loading = false }
    do {
      let query = requestedProvider.map { ["provider": $0] } ?? [:]
      let next = try await store.request(InferenceRequest.settingsPath, query: query)
        .decode(ServerSettings.self)
      settings = next
      if autoPick, let requestedProvider, !requestedProvider.isEmpty {
        let candidate = next.models.first { $0.modelId == modelId } ?? next.recommendedModel
        modelId = candidate?.modelId ?? ""
        reasoning = candidate?.defaultReasoningLevel ?? next.inference.reasoning
      } else if !providerId.isEmpty, reasoning.isEmpty {
        let matched = next.models.first { $0.modelId == modelId }
        reasoning = matched?.defaultReasoningLevel ?? next.inference.reasoning
      }
    } catch {
      if !Task.isCancelled { loadError = UserFacingError.message(error) }
    }
  }

  private func resolvedReasoningForSave() -> String? {
    if let selectedModel {
      if selectedModel.reasoningLevels.isEmpty { return selectedModel.defaultReasoningLevel }
      return effectiveReasoningValue
    }
    return reasoning.isEmpty ? nil : reasoning
  }

  private func save() async {
    guard canSave else { return }
    saving = true
    saveError = nil
    defer { saving = false }
    let selection: BotModelSelection? = providerId.isEmpty
      ? nil
      : BotModelSelection(
          providerId: providerId,
          modelId: modelId,
          reasoning: resolvedReasoningForSave())
    do {
      let path = "/api/v0/bots/\(API.segment(botID))"
      _ = try await store.request(path, method: "PATCH", body: BotModelSelection.patchBody(selection))
      await store.refresh()
      NativeHaptics.play(.success, source: "bot.model.save")
      dismiss()
    } catch {
      if !Task.isCancelled { saveError = UserFacingError.message(error) }
    }
  }

  static func localizedReasoningLabel(_ value: String) -> String {
    switch value {
    case "off": return L10n.text("Off")
    case "minimal": return L10n.text("Minimal")
    case "low": return L10n.text("Low")
    case "medium": return L10n.text("Medium")
    case "high": return L10n.text("High")
    case "xhigh": return L10n.text("Extra high")
    case "max": return L10n.text("Max")
    default: return ModelSetupCatalog.reasoningLabel(value)
    }
  }

  static func formatEffectiveModel(_ selection: InferenceSelection) -> String {
    let base = "\(selection.providerId) / \(selection.modelId)"
    guard !selection.reasoning.isEmpty else { return base }
    return "\(base) · \(localizedReasoningLabel(selection.reasoning))"
  }
}
