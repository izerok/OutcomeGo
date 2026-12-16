import AVFAudio
import SwiftUI

/// Realtime voice configuration mirrors the server contract used by the desktop
/// and Android clients. Voice note transcription remains a separate screen.
struct RealtimeVoiceSettingsView: View {
  @Environment(AppStore.self) private var store
  @State private var saved: VoiceSettingsView?
  @State private var draft: VoiceSettingsDraft?
  @State private var localModels: VoiceLocalModelsResponse?
  @State private var loadingModels = false
  @State private var modelActionInFlight: Set<String> = []
  @State private var loaded = false
  @State private var loadError: String?
  @State private var saving = false
  @State private var message: String?
  @State private var messageIsError = false
  @State private var sttCheckResult: VoiceCheckResult?
  @State private var ttsCheckResult: VoiceCheckResult?
  @State private var checkingStage: String?
  @State private var previewing = false
  @State private var preferredInputMode: VoiceInputMode = VoiceInputPreference.load()
  @State private var customSilenceText = ""
  @State private var usingCustomSilence = false
  @StateObject private var previewPlayer = VoicePreviewAudioPlayer()

  private var isDirty: Bool {
    guard let saved, let draft else { return false }
    return draft != VoiceSettingsDraft(from: saved)
  }

  private var hasActiveModelTransfer: Bool {
    localModels?.models.contains {
      $0.diskStatus == "downloading" || $0.diskStatus == "verifying" || $0.memoryStatus == "loading"
    } ?? false
  }

  var body: some View {
    NativeForm {
      if !loaded {
        Section {
          if let loadError {
            VStack(alignment: .leading, spacing: 8) {
              Text(loadError).foregroundStyle(NativePalette.destructive)
              Button("Try again") { Task { await load(force: true) } }
            }
          } else {
            LoadingOrbLabel(title: "Loading…")
          }
        }
      } else if let saved, saved.isEnterpriseWorkspace || store.hidesModelSettings {
        enterpriseWorkspaceSections(saved: saved)
      } else if let saved, saved.isLegacyServer {
        legacyServerSections(saved: saved)
      } else if let saved {
        personalWorkspaceSections(saved: saved)
      }
    }
    .navigationTitle("Realtime voice").navigationBarTitleDisplayMode(.inline)
    .task { await load(force: false) }
    .task(id: hasActiveModelTransfer) {
      guard hasActiveModelTransfer else { return }
      while !Task.isCancelled && hasActiveModelTransfer {
        try? await Task.sleep(for: .seconds(2))
        if Task.isCancelled { break }
        await loadLocalModels(silent: true)
      }
    }
    .onChange(of: draft) { _, _ in
      sttCheckResult = nil
      ttsCheckResult = nil
    }
    .onDisappear {
      previewPlayer.stop()
    }
  }

  // MARK: - Enterprise Workspace (Model & Provider Controls Hidden)

  @ViewBuilder
  private func enterpriseWorkspaceSections(saved: VoiceSettingsView) -> some View {
    Section {
      LabeledContent("Status") {
        Text(saved.enabled ? "Enabled" : "Unavailable")
          .foregroundStyle(saved.enabled ? NativePalette.receiptCheck : NativePalette.muted)
      }
    } header: {
      Text("Enterprise workspace")
    } footer: {
      SettingsFooter("Voice models, providers, and endpoints are managed centrally by your enterprise workspace.")
    }

    if saved.supportsPushToTalk {
      deviceInputPreferenceSection()
    }
  }

  // MARK: - Legacy Server Fallback (No Capabilities Advertised)

  @ViewBuilder
  private func legacyServerSections(saved: VoiceSettingsView) -> some View {
    if let draftBinding = Binding($draft) {
      Section {
        Toggle("Realtime voice", isOn: draftBinding.enabled).tint(NativePalette.toggle)
      } footer: {
        SettingsFooter("Allow authenticated clients to open live voice conversations with a Bot.")
      }
      Section("Provider") {
        Picker("Default provider", selection: draftBinding.defaultProvider) {
          Text("Volcengine").tag("volcengine")
          Text("Deepgram").tag("deepgram")
        }
        if draftBinding.wrappedValue.defaultProvider == "volcengine" {
          SecureField("API key", text: draftBinding.volcengineApiKey)
            .textInputAutocapitalization(.never).autocorrectionDisabled()
            .accessibilityIdentifier("realtime-voice-api-key")
        } else {
          SecureField("API key", text: draftBinding.deepgramApiKey)
            .textInputAutocapitalization(.never).autocorrectionDisabled()
            .accessibilityIdentifier("realtime-voice-api-key")
        }
        if let url = VoiceRouteKind(rawValue: draftBinding.wrappedValue.defaultProvider)?.apiKeyURL {
          Link("Get a key", destination: url)
        }
      }
      Section("Provider connection") {
        if draftBinding.wrappedValue.defaultProvider == "volcengine" {
          TextField("Base URL", text: draftBinding.volcengineBaseUrl).textInputAutocapitalization(.never).autocorrectionDisabled()
          TextField("STT WebSocket URL", text: draftBinding.volcengineSttUrl).textInputAutocapitalization(.never).autocorrectionDisabled()
          TextField("TTS WebSocket URL", text: draftBinding.volcengineTtsUrl).textInputAutocapitalization(.never).autocorrectionDisabled()
          TextField("STT resource ID", text: draftBinding.volcengineSttResourceId).textInputAutocapitalization(.never).autocorrectionDisabled()
          TextField("TTS resource ID", text: draftBinding.volcengineTtsResourceId).textInputAutocapitalization(.never).autocorrectionDisabled()
        } else {
          TextField("Base URL", text: draftBinding.deepgramBaseUrl).textInputAutocapitalization(.never).autocorrectionDisabled()
        }
      }
      Section {
        TextField("STT model", text: draftBinding.sttModel).textInputAutocapitalization(.never).autocorrectionDisabled()
        TextField("TTS model", text: draftBinding.ttsModel).textInputAutocapitalization(.never).autocorrectionDisabled()
        TextField("TTS voice", text: draftBinding.voice).textInputAutocapitalization(.never).autocorrectionDisabled()
        TextField("Language", text: draftBinding.language).textInputAutocapitalization(.never).autocorrectionDisabled()
        TextField("Narration model", text: draftBinding.narrationModel).textInputAutocapitalization(.never).autocorrectionDisabled()
      } header: {
        Text("Speech defaults")
      } footer: {
        SettingsFooter("Narration speaks short progress updates while the Bot works. Leave fields blank to use server defaults.")
      }
      saveSection()
    }
  }

  // MARK: - Personal Workspace (Spec 002.2 Full Controls)

  @ViewBuilder
  private func personalWorkspaceSections(saved: VoiceSettingsView) -> some View {
    if let draftBinding = Binding($draft) {
      let current = draftBinding.wrappedValue

      // 1. Master toggle & data location / privacy notice
      Section {
        Toggle("Realtime voice", isOn: draftBinding.enabled).tint(NativePalette.toggle)
        if let effective = saved.effectiveRoute {
          dataLocationRow(title: "Speech recognition", stage: effective.stt)
          dataLocationRow(title: "Speech synthesis", stage: effective.tts)
        }
      } header: {
        Text("General")
      } footer: {
        SettingsFooter("Audio is sent to your self-hosted OutcomeGo server and processed by the active speech services above. Local voice does not make LLM chat or narration offline; transcripts and messages follow existing chat history rules.")
      }

      // 2. Local-only mode
      if saved.supportsManagedModels {
        Section {
          Toggle("Local voice only", isOn: Binding(
            get: { draftBinding.wrappedValue.localOnly },
            set: { newValue in
              draftBinding.wrappedValue.localOnly = newValue
              if newValue {
                draftBinding.wrappedValue.setSttKind(.managed)
                draftBinding.wrappedValue.setTtsKind(.managed)
              }
            }
          ))
          .tint(NativePalette.toggle)
          .accessibilityIdentifier("realtime-voice-local-only")
        } footer: {
          SettingsFooter(
            current.localOnly
              ? "Both recognition and synthesis are locked to the server's managed local inference service. Cloud voice requests are blocked, and saving will end active calls on non-local routes."
              : "Restrict both speech recognition and synthesis to your server's managed local model service."
          )
        }
      }

      // 3. Independent Speech Recognition (STT)
      sttSection(saved: saved, draft: draftBinding)

      // 4. Independent Speech Synthesis (TTS)
      ttsSection(saved: saved, draft: draftBinding)

      // 5. Local Model Management
      if saved.supportsManagedModels {
        localModelsSection(draft: draftBinding)
      }

      // 6. Voice Interaction & Device Input Preference
      interactionSection(draft: draftBinding, supportsPushToTalk: saved.supportsPushToTalk)

      // 7. Save & Status
      saveSection()
    }
  }

  @ViewBuilder
  private func dataLocationRow(title: String, stage: VoiceEffectiveStageView) -> some View {
    VStack(alignment: .leading, spacing: 3) {
      HStack {
        Text(title)
        Spacer()
        Text(dataLocationLabel(stage.dataLocation))
          .font(.subheadline.weight(.medium))
          .foregroundStyle(dataLocationColor(stage.dataLocation))
      }
      HStack(spacing: 6) {
        Text(routeKindLabel(stage.kind))
        if !stage.model.isEmpty {
          Text("· \(stage.model)")
        }
        Spacer()
        Text(stage.available ? "Ready" : (stage.reason ?? "Not configured"))
          .foregroundStyle(stage.available ? NativePalette.receiptCheck : NativePalette.warning)
      }
      .font(.caption)
      .foregroundStyle(NativePalette.muted)
    }
    .padding(.vertical, 2)
  }

  @ViewBuilder
  private func sttSection(saved: VoiceSettingsView, draft: Binding<VoiceSettingsDraft>) -> some View {
    let current = draft.wrappedValue
    let effectiveKind: VoiceRouteKind = current.localOnly ? .managed : current.sttKind

    Section {
      Picker("STT service", selection: Binding(
        get: { draft.wrappedValue.sttKind },
        set: { kind in
          if kind == .gemini && current.sttKind == current.ttsKind {
            draft.wrappedValue.setTtsKind(.gemini)
          }
          draft.wrappedValue.setSttKind(kind)
        }
      )) {
        ForEach(availableRouteKinds(saved: saved), id: \.self) { kind in
          Text(routeKindLabel(kind)).tag(kind)
        }
      }
      .disabled(current.localOnly)

      switch effectiveKind {
      case .volcengine:
        cloudKeyFields(
          kind: effectiveKind,
          savedProvider: saved.providers["volcengine"],
          keyText: draft.volcengineApiKey,
          removeKey: draft.removeVolcengineApiKey
        )
        TextField("Base URL", text: draft.volcengineBaseUrl).textInputAutocapitalization(.never).autocorrectionDisabled()
        TextField("STT WebSocket URL", text: draft.volcengineSttUrl).textInputAutocapitalization(.never).autocorrectionDisabled()
        TextField("STT resource ID", text: draft.volcengineSttResourceId).textInputAutocapitalization(.never).autocorrectionDisabled()
        TextField("STT model", text: draft.sttRouteModel).textInputAutocapitalization(.never).autocorrectionDisabled()
        TextField("Language", text: draft.sttLanguage).textInputAutocapitalization(.never).autocorrectionDisabled()
      case .gemini:
        cloudKeyFields(
          kind: effectiveKind,
          savedProvider: saved.providers["gemini"],
          keyText: draft.geminiApiKey,
          removeKey: draft.removeGeminiApiKey
        )
      case .deepgram:
        cloudKeyFields(
          kind: effectiveKind,
          savedProvider: saved.providers["deepgram"],
          keyText: draft.deepgramApiKey,
          removeKey: draft.removeDeepgramApiKey
        )
        TextField("Base URL", text: draft.deepgramBaseUrl).textInputAutocapitalization(.never).autocorrectionDisabled()
        TextField("STT model", text: draft.sttRouteModel).textInputAutocapitalization(.never).autocorrectionDisabled()
        TextField("Language", text: draft.sttLanguage).textInputAutocapitalization(.never).autocorrectionDisabled()
      case .compatible:
        TextField("Compatible Base URL", text: draft.sttBaseUrl).textInputAutocapitalization(.never).autocorrectionDisabled()
        if isRemotePlainHTTP(current.sttBaseUrl) {
          Text("Using plain HTTP over an external network is discouraged; prefer HTTPS.")
            .font(.caption)
            .foregroundStyle(NativePalette.warning)
        }
        compatibleKeyFields(
          configured: saved.routing?.stt.apiKeyConfigured == true,
          suffix: saved.routing?.stt.apiKeySuffix,
          keyText: draft.sttApiKey,
          removeKey: draft.removeSttApiKey
        )
        TextField("STT model", text: draft.sttRouteModel).textInputAutocapitalization(.never).autocorrectionDisabled()
        TextField("Language", text: draft.sttLanguage).textInputAutocapitalization(.never).autocorrectionDisabled()
      case .managed:
        managedModelPicker(
          title: "Local STT model",
          task: "stt",
          selection: draft.sttRouteModel,
          fallbackIDs: ["sensevoice-small-int8", "whisper-large-v3-turbo-int8"]
        )
        TextField("Language", text: draft.sttLanguage).textInputAutocapitalization(.never).autocorrectionDisabled()
      }

      HStack {
        Button {
          Task { await runCheck(stage: "stt", preview: false) }
        } label: {
          if checkingStage == "stt" {
            LoadingOrbLabel(title: "Testing STT…")
          } else {
            Label("Test STT", systemImage: "waveform")
          }
        }
        .disabled(isDirty || saving || checkingStage != nil || previewing)
        Spacer()
        checkResultBadge(result: sttCheckResult, isDirty: isDirty)
      }
    } header: {
      Text("Speech recognition (STT)")
    } footer: {
      SettingsFooter(
        isDirty
          ? "Save your changes before testing speech recognition."
          : "Tests the saved STT service with a fixed silent audio sample. No user recording or chat message is created."
      )
    }
  }

  @ViewBuilder
  private func ttsSection(saved: VoiceSettingsView, draft: Binding<VoiceSettingsDraft>) -> some View {
    let current = draft.wrappedValue
    let effectiveKind: VoiceRouteKind = current.localOnly ? .managed : current.ttsKind

    Section {
      Picker("TTS service", selection: Binding(
        get: { draft.wrappedValue.ttsKind },
        set: { draft.wrappedValue.setTtsKind($0) }
      )) {
        ForEach(availableRouteKinds(saved: saved), id: \.self) { kind in
          Text(routeKindLabel(kind)).tag(kind)
        }
      }
      .disabled(current.localOnly)

      switch effectiveKind {
      case .volcengine:
        cloudKeyFields(
          kind: effectiveKind,
          savedProvider: saved.providers["volcengine"],
          keyText: draft.volcengineApiKey,
          removeKey: draft.removeVolcengineApiKey
        )
        TextField("Base URL", text: draft.volcengineBaseUrl).textInputAutocapitalization(.never).autocorrectionDisabled()
        TextField("TTS WebSocket URL", text: draft.volcengineTtsUrl).textInputAutocapitalization(.never).autocorrectionDisabled()
        TextField("TTS resource ID", text: draft.volcengineTtsResourceId).textInputAutocapitalization(.never).autocorrectionDisabled()
        TextField("TTS model", text: draft.ttsRouteModel).textInputAutocapitalization(.never).autocorrectionDisabled()
        TextField("Voice", text: draft.ttsVoice).textInputAutocapitalization(.never).autocorrectionDisabled()
        TextField("Language", text: draft.ttsLanguage).textInputAutocapitalization(.never).autocorrectionDisabled()
      case .gemini:
        if current.sttKind != .gemini {
          cloudKeyFields(
            kind: effectiveKind,
            savedProvider: saved.providers["gemini"],
            keyText: draft.geminiApiKey,
            removeKey: draft.removeGeminiApiKey
          )
        }
        TextField("Voice", text: draft.ttsVoice).textInputAutocapitalization(.never).autocorrectionDisabled()
      case .deepgram:
        cloudKeyFields(
          kind: effectiveKind,
          savedProvider: saved.providers["deepgram"],
          keyText: draft.deepgramApiKey,
          removeKey: draft.removeDeepgramApiKey
        )
        TextField("Base URL", text: draft.deepgramBaseUrl).textInputAutocapitalization(.never).autocorrectionDisabled()
        TextField("TTS model", text: draft.ttsRouteModel).textInputAutocapitalization(.never).autocorrectionDisabled()
        TextField("Voice", text: draft.ttsVoice).textInputAutocapitalization(.never).autocorrectionDisabled()
        TextField("Language", text: draft.ttsLanguage).textInputAutocapitalization(.never).autocorrectionDisabled()
      case .compatible:
        TextField("Compatible Base URL", text: draft.ttsBaseUrl).textInputAutocapitalization(.never).autocorrectionDisabled()
        if isRemotePlainHTTP(current.ttsBaseUrl) {
          Text("Using plain HTTP over an external network is discouraged; prefer HTTPS.")
            .font(.caption)
            .foregroundStyle(NativePalette.warning)
        }
        compatibleKeyFields(
          configured: saved.routing?.tts.apiKeyConfigured == true,
          suffix: saved.routing?.tts.apiKeySuffix,
          keyText: draft.ttsApiKey,
          removeKey: draft.removeTtsApiKey
        )
        TextField("TTS model", text: draft.ttsRouteModel).textInputAutocapitalization(.never).autocorrectionDisabled()
        TextField("Voice", text: draft.ttsVoice).textInputAutocapitalization(.never).autocorrectionDisabled()
        TextField("Language", text: draft.ttsLanguage).textInputAutocapitalization(.never).autocorrectionDisabled()
        Picker("Audio format", selection: draft.ttsFormat) {
          Text("PCM (24 kHz)").tag(VoiceCompatibleTtsFormat.pcm)
          Text("WAV").tag(VoiceCompatibleTtsFormat.wav)
        }
      case .managed:
        managedModelPicker(
          title: "Local TTS model",
          task: "tts",
          selection: draft.ttsRouteModel,
          fallbackIDs: ["kokoro-multi-lang-v1_1"]
        )
        managedVoicePicker(modelID: current.ttsRouteModel, selection: draft.ttsVoice)
        TextField("Language", text: draft.ttsLanguage).textInputAutocapitalization(.never).autocorrectionDisabled()
      }

      TextField("Narration model", text: draft.narrationModel)
        .textInputAutocapitalization(.never).autocorrectionDisabled()

      HStack {
        Button {
          Task { await runCheck(stage: "tts", preview: false) }
        } label: {
          if checkingStage == "tts" {
            LoadingOrbLabel(title: "Testing TTS…")
          } else {
            Label("Test TTS", systemImage: "speaker.wave.2")
          }
        }
        .disabled(isDirty || saving || checkingStage != nil || previewing)
        Spacer()
        checkResultBadge(result: ttsCheckResult, isDirty: isDirty)
      }

      Button {
        if previewPlayer.isPlaying {
          previewPlayer.stop()
        } else {
          Task { await runPreviewVoice() }
        }
      } label: {
        if previewing {
          LoadingOrbLabel(title: "Generating preview…")
        } else if previewPlayer.isPlaying {
          Label("Stop preview", systemImage: "stop.circle.fill")
        } else {
          Label("Preview voice", systemImage: "play.circle")
        }
      }
      .disabled(isDirty || saving || checkingStage != nil || (previewing && !previewPlayer.isPlaying))
    } header: {
      Text("Speech synthesis (TTS)")
    } footer: {
      SettingsFooter(
        isDirty
          ? "Save your changes before testing or previewing speech synthesis."
          : "Narration speaks short progress updates while the Bot works. Preview plays a fixed sample from the saved TTS route."
      )
    }
  }

  @ViewBuilder
  private func localModelsSection(draft: Binding<VoiceSettingsDraft>) -> some View {
    Section {
      Picker("Memory retention", selection: draft.retention) {
        Text("Release after call").tag(VoiceModelRetention.release)
        Text("Balanced (unload after 5 min)").tag(VoiceModelRetention.balanced)
        Text("Keep resident").tag(VoiceModelRetention.resident)
      }

      HStack {
        Text("Local service")
        Spacer()
        if loadingModels {
          ProgressView().controlSize(.small)
        } else if let models = localModels {
          Text(localHealthLabel(models.health))
            .font(.subheadline.weight(.medium))
            .foregroundStyle(models.health == "ready" ? NativePalette.receiptCheck : NativePalette.warning)
        } else {
          Text("Unavailable").foregroundStyle(NativePalette.muted)
        }
      }

      if let error = localModels?.error, !error.isEmpty {
        Text(error)
          .font(.caption)
          .foregroundStyle(NativePalette.destructive)
      }

      if let models = localModels?.models, !models.isEmpty {
        ForEach(models) { model in
          localModelRow(model)
        }
      } else if !loadingModels {
        Text("No local voice models available.")
          .font(.footnote)
          .foregroundStyle(NativePalette.muted)
      }

      Button {
        Task { await loadLocalModels(silent: false) }
      } label: {
        Label("Refresh model status", systemImage: "arrow.clockwise")
      }
      .disabled(loadingModels)
    } header: {
      Text("Local models")
    } footer: {
      SettingsFooter("Models run on your self-hosted server and are shared across all connected clients. Retention policy takes effect after saving.")
    }
  }

  @ViewBuilder
  private func localModelRow(_ model: VoiceLocalModelView) -> some View {
    let busy = modelActionInFlight.contains(model.id)
    VStack(alignment: .leading, spacing: 6) {
      HStack(alignment: .firstTextBaseline) {
        Text(model.name).font(.subheadline.weight(.semibold))
        Spacer()
        Text(model.task.uppercased())
          .font(.caption2.weight(.semibold))
          .padding(.horizontal, 6)
          .padding(.vertical, 2)
          .background(NativePalette.surface, in: Capsule())
      }

      HStack(spacing: 8) {
        Text(diskStatusLabel(model.diskStatus))
        Text("·")
        Text(memoryStatusLabel(model.memoryStatus))
        if model.sizeBytes > 0 {
          Text("· \(ByteCountFormatter.string(fromByteCount: model.sizeBytes, countStyle: .file))")
        }
        if model.activeLeases > 0 {
          Text("· \(model.activeLeases) active")
        }
      }
      .font(.caption)
      .foregroundStyle(NativePalette.muted)

      if model.diskStatus == "downloading" || model.diskStatus == "verifying" {
        ProgressView(value: model.downloadProgress)
          .tint(NativePalette.link)
      }

      if let error = model.error, !error.isEmpty {
        Text(error)
          .font(.caption)
          .foregroundStyle(NativePalette.destructive)
      }

      HStack(spacing: 12) {
        if model.diskStatus == "not_installed" || model.diskStatus == "failed" {
          Button("Download") {
            Task { await performModelAction(modelID: model.id, action: "download") }
          }
          .buttonStyle(.bordered)
          .controlSize(.small)
          .disabled(busy)
        } else if model.diskStatus == "downloading" || model.diskStatus == "verifying" {
          Button("Cancel", role: .destructive) {
            Task { await performModelAction(modelID: model.id, action: "cancel") }
          }
          .buttonStyle(.bordered)
          .controlSize(.small)
          .disabled(busy)
        } else if model.diskStatus == "installed" {
          if model.memoryStatus == "unloaded" || model.memoryStatus == "failed" {
            Button("Warm") {
              Task { await performModelAction(modelID: model.id, action: "warm") }
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
            .disabled(busy)
          }
          if model.memoryStatus == "ready" {
            Button("Unload") {
              Task { await performModelAction(modelID: model.id, action: "unload") }
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
            .disabled(busy || model.activeLeases > 0)
          }
        }
        if busy {
          ProgressView().controlSize(.small)
        }
      }
    }
    .padding(.vertical, 4)
  }

  @ViewBuilder
  private func interactionSection(draft: Binding<VoiceSettingsDraft>, supportsPushToTalk: Bool) -> some View {
    let current = draft.wrappedValue
    let presetSelection = Binding<Int>(
      get: {
        usingCustomSilence ? -1 : (VoiceInteractionSettings.endSilencePresetValues.contains(current.interaction.endSilenceMs) ? current.interaction.endSilenceMs : -1)
      },
      set: { value in
        if value == -1 {
          usingCustomSilence = true
          customSilenceText = String(draft.wrappedValue.interaction.endSilenceMs)
        } else {
          usingCustomSilence = false
          draft.wrappedValue.interaction.endSilenceMs = value
          customSilenceText = String(value)
        }
      }
    )

    Section {
      Picker("Pause before sending", selection: presetSelection) {
        Text("Fast (500 ms)").tag(500)
        Text("Default (650 ms)").tag(650)
        Text("Natural (900 ms)").tag(900)
        Text("Relaxed (1500 ms)").tag(1_500)
        Text("Deep (2500 ms)").tag(2_500)
        Text("Custom").tag(-1)
      }

      if presetSelection.wrappedValue == -1 {
        HStack {
          Text("Custom pause (ms)")
          Spacer()
          TextField("300–5000", text: $customSilenceText)
            .keyboardType(.numberPad)
            .multilineTextAlignment(.trailing)
            .frame(maxWidth: 120)
            .onChange(of: customSilenceText) { _, newValue in
              if let parsed = Int(newValue.trimmingCharacters(in: .whitespacesAndNewlines)) {
                draft.wrappedValue.interaction.endSilenceMs = parsed
              }
            }
        }
        if !current.interaction.isEndSilenceValid {
          Text("Enter an integer between 300 and 5000 ms.")
            .font(.caption)
            .foregroundStyle(NativePalette.destructive)
        }
      }

      Picker("Voice activity detection", selection: draft.interaction.vad) {
        Text("Energy (default)").tag(VoiceVadMode.energy)
        Text("Silero neural VAD").tag(VoiceVadMode.silero)
      }

      Toggle("Allow barge-in interrupt", isOn: draft.interaction.allowInterrupt)
        .tint(NativePalette.toggle)

      Toggle("Recover from brief noise", isOn: draft.interaction.recoverNoise)
        .tint(NativePalette.toggle)
        .disabled(!current.interaction.allowInterrupt)
    } header: {
      Text("Voice interaction")
    } footer: {
      SettingsFooter("Longer pauses let you think mid-sentence before sending. Brief noise recovery pauses playback briefly and resumes if no speech follows.")
    }

    if supportsPushToTalk {
      deviceInputPreferenceSection()
    }
  }

  @ViewBuilder
  private func deviceInputPreferenceSection() -> some View {
    Section {
      Picker("Default call input", selection: $preferredInputMode) {
        Text("Open mic").tag(VoiceInputMode.open)
        Text("Push-to-talk").tag(VoiceInputMode.hold)
      }
      .onChange(of: preferredInputMode) { _, newValue in
        VoiceInputPreference.save(newValue)
      }
    } header: {
      Text("This device")
    } footer: {
      SettingsFooter("Saved locally on this iPhone. Push-to-talk transmits audio only while you hold the speak button.")
    }
  }

  @ViewBuilder
  private func saveSection() -> some View {
    Section {
      if let message {
        Text(message)
          .foregroundStyle(messageIsError ? NativePalette.destructive : NativePalette.muted)
      }
      Button(saving ? L10n.text("Saving…") : L10n.text("Save settings")) {
        Task { await save() }
      }
      .disabled(saving || (draft?.interaction.isEndSilenceValid == false && saved?.isLegacyServer == false))
      .accessibilityIdentifier("realtime-voice-save")
    }
  }

  // MARK: - Field Helpers

  @ViewBuilder
  private func cloudKeyFields(
    kind: VoiceRouteKind,
    savedProvider: VoiceProviderSettingsView?,
    keyText: Binding<String>,
    removeKey: Binding<Bool>
  ) -> some View {
    let providerName = routeKindLabel(kind)
    if savedProvider?.configured == true {
      HStack {
        Text("\(providerName) key")
        Spacer()
        Text(savedProvider?.apiKeySuffix.map { "••••\($0)" } ?? "Configured")
          .font(.caption)
          .foregroundStyle(NativePalette.muted)
      }
    }
    SecureField(savedProvider?.configured == true ? "Replace API key" : "API key", text: keyText)
      .textInputAutocapitalization(.never).autocorrectionDisabled()
      .accessibilityIdentifier("realtime-voice-api-key")
    if let url = kind.apiKeyURL {
      Link("Get a key", destination: url)
    }
    if savedProvider?.configured == true {
      Toggle("Remove saved \(providerName) key", isOn: removeKey).tint(NativePalette.destructive)
    }
  }

  @ViewBuilder
  private func compatibleKeyFields(
    configured: Bool,
    suffix: String?,
    keyText: Binding<String>,
    removeKey: Binding<Bool>
  ) -> some View {
    if configured {
      HStack {
        Text("Endpoint API key")
        Spacer()
        Text(suffix.map { "••••\($0)" } ?? "Configured")
          .font(.caption)
          .foregroundStyle(NativePalette.muted)
      }
    }
    SecureField(configured ? "Replace API key (optional)" : "API key (optional)", text: keyText)
      .textInputAutocapitalization(.never).autocorrectionDisabled()
    if configured {
      Toggle("Remove saved key", isOn: removeKey).tint(NativePalette.destructive)
    }
  }

  @ViewBuilder
  private func managedModelPicker(
    title: String,
    task: String,
    selection: Binding<String>,
    fallbackIDs: [String]
  ) -> some View {
    let catalog = (localModels?.models ?? []).filter { $0.task == task }
    let options: [(id: String, label: String)] = catalog.isEmpty
      ? fallbackIDs.map { ($0, $0) }
      : catalog.map { ($0.id, $0.recommended == true ? "\($0.name) (Recommended)" : $0.name) }
    Picker(title, selection: selection) {
      if !selection.wrappedValue.isEmpty, !options.contains(where: { $0.id == selection.wrappedValue }) {
        Text(selection.wrappedValue).tag(selection.wrappedValue)
      }
      ForEach(options, id: \.id) { option in
        Text(option.label).tag(option.id)
      }
    }
  }

  @ViewBuilder
  private func managedVoicePicker(modelID: String, selection: Binding<String>) -> some View {
    let model = localModels?.models.first { $0.id == modelID }
    let fallbackVoices = ["zf_001", "zf_002", "zf_003", "zf_004", "zm_001", "zm_002", "af_heart", "af_bella", "am_adam"]
    let options: [(id: String, label: String)] = (model?.voices?.isEmpty == false)
      ? model!.voices!.map { ($0.id, "\($0.name) (\($0.language))") }
      : fallbackVoices.map { ($0, $0) }
    Picker("Voice", selection: selection) {
      if !selection.wrappedValue.isEmpty, !options.contains(where: { $0.id == selection.wrappedValue }) {
        Text(selection.wrappedValue).tag(selection.wrappedValue)
      }
      ForEach(options, id: \.id) { option in
        Text(option.label).tag(option.id)
      }
    }
  }

  @ViewBuilder
  private func checkResultBadge(result: VoiceCheckResult?, isDirty: Bool) -> some View {
    if isDirty {
      Text("Unsaved")
        .font(.caption)
        .foregroundStyle(NativePalette.warning)
    } else if let result {
      if result.ok {
        Text("OK · \(result.latencyMs) ms")
          .font(.caption.weight(.medium))
          .foregroundStyle(NativePalette.receiptCheck)
      } else {
        Text(result.message ?? result.code)
          .font(.caption)
          .foregroundStyle(NativePalette.destructive)
          .lineLimit(2)
          .multilineTextAlignment(.trailing)
      }
    } else {
      Text("Not tested")
        .font(.caption)
        .foregroundStyle(NativePalette.muted)
    }
  }

  // MARK: - Networking & Actions

  private func load(force: Bool) async {
    guard force || !loaded else { return }
    loadError = nil
    do {
      let value = try await store.request("/api/server-settings/voice")
      let view = try VoiceSettingsView.decode(from: value)
      saved = view
      let nextDraft = VoiceSettingsDraft(from: view)
      draft = nextDraft
      customSilenceText = String(nextDraft.interaction.endSilenceMs)
      usingCustomSilence = !VoiceInteractionSettings.endSilencePresetValues.contains(nextDraft.interaction.endSilenceMs)
      loaded = true
      if view.supportsManagedModels && !store.hidesModelSettings {
        await loadLocalModels(silent: true)
      }
    } catch {
      loadError = error.localizedDescription
    }
  }

  private func save() async {
    guard let saved, let draft else { return }
    saving = true
    message = nil
    messageIsError = false
    defer { saving = false }
    do {
      let payload = try draft.buildPutPayload(against: saved)
      let response = try await store.request("/api/server-settings/voice", method: "PUT", body: payload)
      let updated = try VoiceSettingsView.decode(from: response)
      self.saved = updated
      let refreshedDraft = VoiceSettingsDraft(from: updated)
      self.draft = refreshedDraft
      customSilenceText = String(refreshedDraft.interaction.endSilenceMs)
      usingCustomSilence = !VoiceInteractionSettings.endSilencePresetValues.contains(refreshedDraft.interaction.endSilenceMs)
      sttCheckResult = nil
      ttsCheckResult = nil
      message = updated.enabled ? L10n.text("Realtime voice settings saved.") : L10n.text("Realtime voice is disabled.")
      messageIsError = false
      if updated.supportsManagedModels {
        await loadLocalModels(silent: true)
      }
    } catch {
      message = error.localizedDescription
      messageIsError = true
    }
  }

  private func runCheck(stage: String, preview: Bool) async {
    checkingStage = stage
    defer { checkingStage = nil }
    do {
      let body: JSON = .object(["stage": .string(stage), "preview": .bool(preview)])
      let response = try await store.request("/api/server-settings/voice/check", method: "POST", body: body, timeout: 15)
      let result = try response.decode(VoiceCheckResult.self)
      if stage == "stt" {
        sttCheckResult = result
      } else {
        ttsCheckResult = result
      }
    } catch {
      let failed = VoiceCheckResult(stage: stage, ok: false, latencyMs: 0, code: "request_failed", message: error.localizedDescription)
      if stage == "stt" {
        sttCheckResult = failed
      } else {
        ttsCheckResult = failed
      }
    }
  }

  private func runPreviewVoice() async {
    previewing = true
    defer { previewing = false }
    do {
      let body: JSON = .object(["stage": .string("tts"), "preview": .bool(true)])
      let (data, response) = try await store.rawVoiceRequest(
        "/api/server-settings/voice/check",
        method: "POST",
        body: body,
        timeout: 15
      )
      let contentType = (response.value(forHTTPHeaderField: "Content-Type") ?? "").lowercased()
      if contentType.contains("audio/wav") || contentType.contains("audio/") {
        try previewPlayer.play(wavData: data)
        ttsCheckResult = VoiceCheckResult(stage: "tts", ok: true, latencyMs: 0, code: "ok")
      } else {
        let json = try JSONDecoder().decode(JSON.self, from: data)
        ttsCheckResult = try json.decode(VoiceCheckResult.self)
      }
    } catch {
      ttsCheckResult = VoiceCheckResult(stage: "tts", ok: false, latencyMs: 0, code: "preview_failed", message: error.localizedDescription)
    }
  }

  private func loadLocalModels(silent: Bool) async {
    if !silent { loadingModels = true }
    defer { if !silent { loadingModels = false } }
    do {
      let json = try await store.request("/api/server-settings/voice/models")
      localModels = try VoiceLocalModelsResponse.decode(from: json)
    } catch {
      if !silent {
        localModels = VoiceLocalModelsResponse(
          available: false,
          health: "unavailable",
          error: error.localizedDescription
        )
      }
    }
  }

  private func performModelAction(modelID: String, action: String) async {
    modelActionInFlight.insert(modelID)
    defer { modelActionInFlight.remove(modelID) }
    do {
      _ = try await store.request(
        "/api/server-settings/voice/models/actions",
        method: "POST",
        body: .object(["modelId": .string(modelID), "action": .string(action)])
      )
      await loadLocalModels(silent: true)
    } catch {
      message = error.localizedDescription
      messageIsError = true
    }
  }

  // MARK: - Formatting Helpers

  private func availableRouteKinds(saved: VoiceSettingsView) -> [VoiceRouteKind] {
    var kinds: [VoiceRouteKind] = [.volcengine, .deepgram, .compatible]
    if saved.providers["gemini"] != nil { kinds.insert(.gemini, at: 2) }
    if saved.supportsManagedModels {
      kinds.append(.managed)
    }
    return kinds
  }

  private func routeKindLabel(_ kind: VoiceRouteKind) -> String {
    switch kind {
    case .volcengine: "Volcengine"
    case .deepgram: "Deepgram"
    case .gemini: "Gemini Live Voice"
    case .compatible: "Custom compatible"
    case .managed: "Local managed"
    }
  }

  private func dataLocationLabel(_ location: VoiceDataLocation) -> String {
    switch location {
    case .localManaged: "Local managed"
    case .customCompatible: "Custom endpoint"
    case .cloud: "Cloud provider"
    }
  }

  private func dataLocationColor(_ location: VoiceDataLocation) -> Color {
    switch location {
    case .localManaged: NativePalette.receiptCheck
    case .customCompatible: NativePalette.link
    case .cloud: NativePalette.warning
    }
  }

  private func localHealthLabel(_ health: String) -> String {
    switch health {
    case "ready": "Ready"
    case "degraded": "Degraded"
    default: "Unavailable"
    }
  }

  private func diskStatusLabel(_ status: String) -> String {
    switch status {
    case "installed": "Installed"
    case "downloading": "Downloading"
    case "verifying": "Verifying"
    case "failed": "Failed"
    default: "Not installed"
    }
  }

  private func memoryStatusLabel(_ status: String) -> String {
    switch status {
    case "ready": "Loaded"
    case "loading": "Warming"
    case "failed": "Load failed"
    default: "Unloaded"
    }
  }

  private func isRemotePlainHTTP(_ raw: String) -> Bool {
    guard let url = URL(string: raw.trimmingCharacters(in: .whitespacesAndNewlines)),
      url.scheme?.lowercased() == "http",
      let host = url.host?.lowercased()
    else { return false }
    let localHosts = ["localhost", "127.0.0.1", "::1"]
    return !localHosts.contains(host) && !host.hasSuffix(".local")
  }
}

/// Lightweight WAV player for voice synthesis previews returned by `/api/server-settings/voice/check`.
@MainActor
private final class VoicePreviewAudioPlayer: NSObject, ObservableObject, AVAudioPlayerDelegate {
  @Published private(set) var isPlaying = false
  private var player: AVAudioPlayer?

  func play(wavData: Data) throws {
    stop()
    #if os(iOS)
      let audioSession = AVAudioSession.sharedInstance()
      try? audioSession.setCategory(.playback, mode: .default)
      try? audioSession.setActive(true)
    #endif
    let newPlayer = try AVAudioPlayer(data: wavData)
    newPlayer.delegate = self
    newPlayer.prepareToPlay()
    guard newPlayer.play() else {
      throw APIError(L10n.text("Could not play preview audio."))
    }
    player = newPlayer
    isPlaying = true
  }

  func stop() {
    player?.stop()
    player = nil
    isPlaying = false
  }

  nonisolated func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) {
    Task { @MainActor [weak self] in
      self?.stop()
    }
  }

  nonisolated func audioPlayerDecodeErrorDidOccur(_ player: AVAudioPlayer, error: Error?) {
    Task { @MainActor [weak self] in
      self?.stop()
    }
  }
}
