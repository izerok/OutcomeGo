import Foundation
import Combine

// MARK: - Spec 002.2 Voice Protocol & Settings Contracts

public enum VoiceFeatureName {
  public static let splitSpeech = "splitSpeech"
  public static let pauseOutput = "pauseOutput"
  public static let pushToTalk = "pushToTalk"
  public static let managedModels = "managedModels"
  public static let allSupported: [String] = [
    splitSpeech,
    pauseOutput,
    pushToTalk,
    managedModels,
  ]
}

public enum VoiceInputMode: String, Codable, Equatable, Sendable, CaseIterable {
  case open
  case hold
}

public enum VoiceVadMode: String, Codable, Equatable, Sendable, CaseIterable {
  case energy
  case silero
}

public enum VoiceRouteKind: String, Codable, Equatable, Sendable, CaseIterable {
  case volcengine
  case deepgram
  case gemini
  case compatible
  case managed

  public var apiKeyURL: URL? {
    switch self {
    case .volcengine: URL(string: "https://console.volcengine.com/speech/new/setting/apikeys?projectName=default")
    case .deepgram: URL(string: "https://console.deepgram.com/signup?jump=keys")
    case .gemini: URL(string: "https://aistudio.google.com/apikey")
    case .compatible, .managed: nil
    }
  }
}

public enum VoiceCompatibleTtsFormat: String, Codable, Equatable, Sendable, CaseIterable {
  case pcm
  case wav
}

public enum VoiceModelRetention: String, Codable, Equatable, Sendable, CaseIterable {
  case release
  case balanced
  case resident
}

public enum VoiceDataLocation: String, Codable, Equatable, Sendable {
  case localManaged = "local_managed"
  case customCompatible = "custom_compatible"
  case cloud
}

public enum VoiceWorkspaceScope: String, Codable, Equatable, Sendable {
  case personal
  case enterprise
}

public struct VoiceModelLoadingStatus: Equatable, Sendable {
  public let stage: String
  public let status: String
  public let modelID: String?
  public let message: String?

  public init(stage: String, status: String, modelID: String? = nil, message: String? = nil) {
    self.stage = stage
    self.status = status
    self.modelID = modelID
    self.message = message
  }
}

public enum VoiceInputPreference {
  public static let defaultsKey = "voice.preferredInputMode"

  public static func load(from defaults: UserDefaults = .standard) -> VoiceInputMode {
    guard let raw = defaults.string(forKey: defaultsKey),
      let mode = VoiceInputMode(rawValue: raw)
    else { return .open }
    return mode
  }

  public static func save(_ mode: VoiceInputMode, to defaults: UserDefaults = .standard) {
    defaults.set(mode.rawValue, forKey: defaultsKey)
  }
}

public struct VoiceCapabilities: Codable, Equatable, Sendable {
  public var splitSpeech: Bool
  public var pauseOutput: Bool
  public var pushToTalk: Bool
  public var managedModels: Bool

  public init(
    splitSpeech: Bool = false,
    pauseOutput: Bool = false,
    pushToTalk: Bool = false,
    managedModels: Bool = false
  ) {
    self.splitSpeech = splitSpeech
    self.pauseOutput = pauseOutput
    self.pushToTalk = pushToTalk
    self.managedModels = managedModels
  }
}

public struct VoiceInteractionSettings: Codable, Equatable, Sendable {
  public static let defaultEndSilenceMs = 650
  public static let minEndSilenceMs = 300
  public static let maxEndSilenceMs = 5_000
  public static let endSilencePresetValues: [Int] = [500, 650, 900, 1_500, 2_500]
  public static let defaultValue = VoiceInteractionSettings()

  public var endSilenceMs: Int
  public var vad: VoiceVadMode
  public var allowInterrupt: Bool
  public var recoverNoise: Bool

  public init(
    endSilenceMs: Int = VoiceInteractionSettings.defaultEndSilenceMs,
    vad: VoiceVadMode = .energy,
    allowInterrupt: Bool = true,
    recoverNoise: Bool = true
  ) {
    self.endSilenceMs = endSilenceMs
    self.vad = vad
    self.allowInterrupt = allowInterrupt
    self.recoverNoise = recoverNoise
  }

  public var isEndSilenceValid: Bool {
    (Self.minEndSilenceMs...Self.maxEndSilenceMs).contains(endSilenceMs)
  }
}

public struct VoiceProviderSettingsView: Codable, Equatable, Sendable {
  public var configured: Bool
  public var stt: Bool
  public var tts: Bool
  public var baseUrl: String?
  public var sttUrl: String?
  public var ttsUrl: String?
  public var sttResourceId: String?
  public var ttsResourceId: String?
  public var apiKeySuffix: String?

  public init(
    configured: Bool = false,
    stt: Bool = false,
    tts: Bool = false,
    baseUrl: String? = nil,
    sttUrl: String? = nil,
    ttsUrl: String? = nil,
    sttResourceId: String? = nil,
    ttsResourceId: String? = nil,
    apiKeySuffix: String? = nil
  ) {
    self.configured = configured
    self.stt = stt
    self.tts = tts
    self.baseUrl = baseUrl
    self.sttUrl = sttUrl
    self.ttsUrl = ttsUrl
    self.sttResourceId = sttResourceId
    self.ttsResourceId = ttsResourceId
    self.apiKeySuffix = apiKeySuffix
  }
}

public struct VoiceStageRouteView: Codable, Equatable, Sendable {
  public var kind: VoiceRouteKind
  public var baseUrl: String?
  public var model: String
  public var voice: String?
  public var language: String
  public var format: VoiceCompatibleTtsFormat?
  public var apiKeyConfigured: Bool?
  public var apiKeySuffix: String?

  public init(
    kind: VoiceRouteKind,
    baseUrl: String? = nil,
    model: String = "",
    voice: String? = nil,
    language: String = "",
    format: VoiceCompatibleTtsFormat? = nil,
    apiKeyConfigured: Bool? = nil,
    apiKeySuffix: String? = nil
  ) {
    self.kind = kind
    self.baseUrl = baseUrl
    self.model = model
    self.voice = voice
    self.language = language
    self.format = format
    self.apiKeyConfigured = apiKeyConfigured
    self.apiKeySuffix = apiKeySuffix
  }
}

public struct VoiceRoutingView: Codable, Equatable, Sendable {
  public var localOnly: Bool
  public var retention: VoiceModelRetention
  public var stt: VoiceStageRouteView
  public var tts: VoiceStageRouteView

  public init(
    localOnly: Bool = false,
    retention: VoiceModelRetention = .balanced,
    stt: VoiceStageRouteView,
    tts: VoiceStageRouteView
  ) {
    self.localOnly = localOnly
    self.retention = retention
    self.stt = stt
    self.tts = tts
  }
}

public struct VoiceEffectiveStageView: Codable, Equatable, Sendable {
  public var kind: VoiceRouteKind
  public var model: String
  public var voice: String?
  public var language: String
  public var available: Bool
  public var reason: String?
  public var dataLocation: VoiceDataLocation

  public init(
    kind: VoiceRouteKind,
    model: String,
    voice: String? = nil,
    language: String,
    available: Bool,
    reason: String? = nil,
    dataLocation: VoiceDataLocation
  ) {
    self.kind = kind
    self.model = model
    self.voice = voice
    self.language = language
    self.available = available
    self.reason = reason
    self.dataLocation = dataLocation
  }
}

public struct VoiceEffectiveRouteView: Codable, Equatable, Sendable {
  public var localOnly: Bool
  public var stt: VoiceEffectiveStageView
  public var tts: VoiceEffectiveStageView

  public init(localOnly: Bool, stt: VoiceEffectiveStageView, tts: VoiceEffectiveStageView) {
    self.localOnly = localOnly
    self.stt = stt
    self.tts = tts
  }
}

public struct VoiceSettingsView: Codable, Equatable, Sendable {
  public var enabled: Bool
  public var defaultProvider: String
  public var providers: [String: VoiceProviderSettingsView]
  public var sttModel: String
  public var ttsModel: String
  public var voice: String
  public var language: String
  public var narrationModel: String
  public var capabilities: VoiceCapabilities?
  public var interaction: VoiceInteractionSettings?
  public var routing: VoiceRoutingView?
  public var effectiveRoute: VoiceEffectiveRouteView?
  public var workspaceScope: VoiceWorkspaceScope?

  public init(
    enabled: Bool = false,
    defaultProvider: String = "volcengine",
    providers: [String: VoiceProviderSettingsView] = [:],
    sttModel: String = "",
    ttsModel: String = "",
    voice: String = "",
    language: String = "",
    narrationModel: String = "",
    capabilities: VoiceCapabilities? = nil,
    interaction: VoiceInteractionSettings? = nil,
    routing: VoiceRoutingView? = nil,
    effectiveRoute: VoiceEffectiveRouteView? = nil,
    workspaceScope: VoiceWorkspaceScope? = nil
  ) {
    self.enabled = enabled
    self.defaultProvider = defaultProvider
    self.providers = providers
    self.sttModel = sttModel
    self.ttsModel = ttsModel
    self.voice = voice
    self.language = language
    self.narrationModel = narrationModel
    self.capabilities = capabilities
    self.interaction = interaction
    self.routing = routing
    self.effectiveRoute = effectiveRoute
    self.workspaceScope = workspaceScope
  }

  public var isEnterpriseWorkspace: Bool { workspaceScope == .enterprise }
  public var isLegacyServer: Bool { capabilities == nil }
  public var supportsSplitSpeech: Bool { capabilities?.splitSpeech == true && !isEnterpriseWorkspace }
  public var supportsManagedModels: Bool { capabilities?.managedModels == true && !isEnterpriseWorkspace }
  public var supportsPushToTalk: Bool { capabilities?.pushToTalk == true }
  public var shouldShowModelControls: Bool { !isEnterpriseWorkspace }

  public static func decode(from json: JSON) throws -> VoiceSettingsView {
    try json.decode(VoiceSettingsView.self)
  }
}

public struct VoiceCheckResult: Codable, Equatable, Sendable {
  public var stage: String
  public var ok: Bool
  public var latencyMs: Int
  public var code: String
  public var message: String?

  public init(stage: String, ok: Bool, latencyMs: Int, code: String, message: String? = nil) {
    self.stage = stage
    self.ok = ok
    self.latencyMs = latencyMs
    self.code = code
    self.message = message
  }
}

public struct VoiceLocalModelVoice: Codable, Equatable, Sendable, Identifiable {
  public var id: String
  public var name: String
  public var language: String
  public var gender: String?

  public init(id: String, name: String, language: String, gender: String? = nil) {
    self.id = id
    self.name = name
    self.language = language
    self.gender = gender
  }
}

public struct VoiceLocalModelView: Codable, Equatable, Sendable, Identifiable {
  public var id: String
  public var task: String
  public var name: String
  public var version: String
  public var languages: [String]
  public var voices: [VoiceLocalModelVoice]?
  public var license: String
  public var platforms: [String]
  public var verified: Bool
  public var recommended: Bool?
  public var sizeBytes: Int64
  public var downloadedBytes: Int64
  public var diskStatus: String
  public var memoryStatus: String
  public var activeLeases: Int
  public var error: String?

  public init(
    id: String,
    task: String,
    name: String,
    version: String,
    languages: [String] = [],
    voices: [VoiceLocalModelVoice]? = nil,
    license: String = "",
    platforms: [String] = [],
    verified: Bool = true,
    recommended: Bool? = nil,
    sizeBytes: Int64 = 0,
    downloadedBytes: Int64 = 0,
    diskStatus: String = "not_installed",
    memoryStatus: String = "unloaded",
    activeLeases: Int = 0,
    error: String? = nil
  ) {
    self.id = id
    self.task = task
    self.name = name
    self.version = version
    self.languages = languages
    self.voices = voices
    self.license = license
    self.platforms = platforms
    self.verified = verified
    self.recommended = recommended
    self.sizeBytes = sizeBytes
    self.downloadedBytes = downloadedBytes
    self.diskStatus = diskStatus
    self.memoryStatus = memoryStatus
    self.activeLeases = activeLeases
    self.error = error
  }

  public var downloadProgress: Double {
    guard sizeBytes > 0 else { return 0 }
    return min(1, max(0, Double(downloadedBytes) / Double(sizeBytes)))
  }
}

public struct VoiceLocalModelsResponse: Codable, Equatable, Sendable {
  public var available: Bool
  public var health: String
  public var catalogVersion: String
  public var retention: VoiceModelRetention
  public var error: String?
  public var models: [VoiceLocalModelView]

  public init(
    available: Bool,
    health: String,
    catalogVersion: String = "",
    retention: VoiceModelRetention = .balanced,
    error: String? = nil,
    models: [VoiceLocalModelView] = []
  ) {
    self.available = available
    self.health = health
    self.catalogVersion = catalogVersion
    self.retention = retention
    self.error = error
    self.models = models
  }

  public static func decode(from json: JSON) throws -> VoiceLocalModelsResponse {
    try json.decode(VoiceLocalModelsResponse.self)
  }
}

/// Editable draft for `RealtimeVoiceSettingsView` and deterministic payload construction.
public struct VoiceSettingsDraft: Equatable, Sendable {
  public var enabled: Bool
  public var defaultProvider: String
  public var volcengineApiKey: String
  public var removeVolcengineApiKey: Bool
  public var volcengineBaseUrl: String
  public var volcengineSttUrl: String
  public var volcengineTtsUrl: String
  public var volcengineSttResourceId: String
  public var volcengineTtsResourceId: String
  public var geminiApiKey = ""
  public var removeGeminiApiKey = false
  public var deepgramApiKey: String
  public var removeDeepgramApiKey: Bool
  public var deepgramBaseUrl: String
  public var sttModel: String
  public var ttsModel: String
  public var voice: String
  public var language: String
  public var narrationModel: String

  // Spec 002.2 extensions
  public var localOnly: Bool
  public var retention: VoiceModelRetention
  public var sttKind: VoiceRouteKind
  public var sttBaseUrl: String
  public var sttRouteModel: String
  public var sttLanguage: String
  public var sttApiKey: String
  public var removeSttApiKey: Bool
  public var ttsKind: VoiceRouteKind
  public var ttsBaseUrl: String
  public var ttsRouteModel: String
  public var ttsVoice: String
  public var ttsLanguage: String
  public var ttsFormat: VoiceCompatibleTtsFormat
  public var ttsApiKey: String
  public var removeTtsApiKey: Bool
  public var interaction: VoiceInteractionSettings

  public static let knownManagedSttModels: Set<String> = [
    "sensevoice-small-int8",
    "whisper-large-v3-turbo-int8",
  ]
  public static let knownManagedTtsModels: Set<String> = [
    "kokoro-multi-lang-v1_1",
  ]
  public static let knownManagedTtsVoices: Set<String> = [
    "zf_001", "zf_002", "zf_003", "zf_004",
    "zm_001", "zm_002", "zm_003", "zm_004",
    "af_heart", "af_bella", "am_adam",
  ]

  /// Updates `sttKind` and resets incompatible model/endpoint/key values so switching
  /// between cloud, compatible, and managed services never submits stale identifiers.
  public mutating func setSttKind(_ newKind: VoiceRouteKind) {
    guard newKind != sttKind else { return }
    if sttKind == .gemini { sttRouteModel = "" }
    sttKind = newKind
    sttApiKey = ""
    removeSttApiKey = false
    switch newKind {
    case .managed:
      sttBaseUrl = ""
      if !Self.knownManagedSttModels.contains(sttRouteModel) {
        sttRouteModel = "sensevoice-small-int8"
      }
      if sttLanguage.isEmpty { sttLanguage = "zh" }
    case .compatible:
      if Self.knownManagedSttModels.contains(sttRouteModel)
        || sttRouteModel == "bigmodel"
        || sttRouteModel == "nova-3"
      {
        sttRouteModel = ""
      }
    case .volcengine:
      sttBaseUrl = ""
      sttRouteModel = ""
      if sttLanguage.isEmpty { sttLanguage = "zh-CN" }
    case .gemini:
      sttBaseUrl = ""
      sttRouteModel = ""
      sttLanguage = ""
    case .deepgram:
      sttBaseUrl = ""
      sttRouteModel = ""
      if sttLanguage.isEmpty { sttLanguage = "en-US" }
    }
  }

  /// Updates `ttsKind` and resets incompatible model/voice/endpoint/key values so switching
  /// between cloud, compatible, and managed services never submits stale identifiers.
  public mutating func setTtsKind(_ newKind: VoiceRouteKind) {
    guard newKind != ttsKind else { return }
    if ttsKind == .gemini {
      ttsRouteModel = ""
      ttsVoice = ""
    }
    ttsKind = newKind
    ttsApiKey = ""
    removeTtsApiKey = false
    switch newKind {
    case .managed:
      ttsBaseUrl = ""
      ttsFormat = .pcm
      if !Self.knownManagedTtsModels.contains(ttsRouteModel) {
        ttsRouteModel = "kokoro-multi-lang-v1_1"
      }
      if !Self.knownManagedTtsVoices.contains(ttsVoice) {
        ttsVoice = "zf_001"
      }
      if ttsLanguage.isEmpty { ttsLanguage = "zh-CN" }
    case .compatible:
      if Self.knownManagedTtsModels.contains(ttsRouteModel)
        || ttsRouteModel == "aura-2-thalia-en"
      {
        ttsRouteModel = ""
      }
      if Self.knownManagedTtsVoices.contains(ttsVoice)
        || ttsVoice == "zh_female_vv_uranus_bigtts"
        || ttsVoice == "alloy"
      {
        ttsVoice = ""
      }
      ttsFormat = .pcm
    case .volcengine:
      ttsBaseUrl = ""
      ttsRouteModel = ""
      ttsVoice = ""
      ttsFormat = .pcm
      if ttsLanguage.isEmpty { ttsLanguage = "zh-CN" }
    case .gemini:
      ttsBaseUrl = ""
      ttsRouteModel = ""
      ttsVoice = "Kore"
      ttsLanguage = ""
      ttsFormat = .pcm
    case .deepgram:
      ttsBaseUrl = ""
      ttsRouteModel = ""
      ttsVoice = ""
      ttsFormat = .pcm
      if ttsLanguage.isEmpty { ttsLanguage = "en-US" }
    }
  }

  public init(from view: VoiceSettingsView) {
    let provider = view.defaultProvider.isEmpty ? "volcengine" : view.defaultProvider
    let fallbackKind = VoiceRouteKind(rawValue: provider) ?? .volcengine
    let volc = view.providers["volcengine"]
    let deep = view.providers["deepgram"]
    let sttRoute = view.routing?.stt
    let ttsRoute = view.routing?.tts

    enabled = view.enabled
    defaultProvider = provider
    volcengineApiKey = ""
    removeVolcengineApiKey = false
    volcengineBaseUrl = volc?.baseUrl ?? ""
    volcengineSttUrl = volc?.sttUrl ?? ""
    volcengineTtsUrl = volc?.ttsUrl ?? ""
    volcengineSttResourceId = volc?.sttResourceId ?? ""
    volcengineTtsResourceId = volc?.ttsResourceId ?? ""
    deepgramApiKey = ""
    removeDeepgramApiKey = false
    deepgramBaseUrl = deep?.baseUrl ?? ""
    sttModel = view.sttModel
    ttsModel = view.ttsModel
    voice = view.voice
    language = view.language
    narrationModel = view.narrationModel

    localOnly = view.routing?.localOnly ?? false
    retention = view.routing?.retention ?? .balanced
    sttKind = sttRoute?.kind ?? fallbackKind
    sttBaseUrl = sttRoute?.baseUrl ?? ""
    sttRouteModel = sttRoute?.model ?? view.sttModel
    sttLanguage = sttRoute?.language ?? view.language
    sttApiKey = ""
    removeSttApiKey = false
    ttsKind = ttsRoute?.kind ?? fallbackKind
    ttsBaseUrl = ttsRoute?.baseUrl ?? ""
    ttsRouteModel = ttsRoute?.model ?? view.ttsModel
    ttsVoice = ttsRoute?.voice ?? view.voice
    ttsLanguage = ttsRoute?.language ?? view.language
    ttsFormat = ttsRoute?.format ?? .pcm
    ttsApiKey = ""
    removeTtsApiKey = false
    interaction = view.interaction ?? .defaultValue
  }

  public func buildPutPayload(against saved: VoiceSettingsView) throws -> JSON {
    guard !saved.isEnterpriseWorkspace else {
      throw APIError(L10n.text("Voice settings are managed by your enterprise workspace."))
    }

    var body: [String: JSON] = [
      "enabled": .bool(enabled),
      "defaultProvider": .string(defaultProvider),
      "volcengineBaseUrl": .string(volcengineBaseUrl),
      "volcengineSttUrl": .string(volcengineSttUrl),
      "volcengineTtsUrl": .string(volcengineTtsUrl),
      "volcengineSttResourceId": .string(volcengineSttResourceId),
      "volcengineTtsResourceId": .string(volcengineTtsResourceId),
      "deepgramBaseUrl": .string(deepgramBaseUrl),
      "sttModel": .string(sttModel),
      "ttsModel": .string(ttsModel),
      "voice": .string(voice),
      "language": .string(language),
      "narrationModel": .string(narrationModel),
    ]

    let trimmedVolcKey = volcengineApiKey.trimmingCharacters(in: .whitespacesAndNewlines)
    if removeVolcengineApiKey {
      body["volcengineApiKey"] = .null
    } else if !trimmedVolcKey.isEmpty {
      body["volcengineApiKey"] = .string(trimmedVolcKey)
    }

    let trimmedDeepKey = deepgramApiKey.trimmingCharacters(in: .whitespacesAndNewlines)
    if removeDeepgramApiKey {
      body["deepgramApiKey"] = .null
    } else if !trimmedDeepKey.isEmpty {
      body["deepgramApiKey"] = .string(trimmedDeepKey)
    }

    // Legacy server compatibility: never send Spec 002.2 fields when capabilities are absent.
    guard !saved.isLegacyServer else {
      return .object(body)
    }

    if saved.providers["gemini"] != nil {
      let key = geminiApiKey.trimmingCharacters(in: .whitespacesAndNewlines)
      if removeGeminiApiKey {
        body["geminiApiKey"] = .null
      } else if !key.isEmpty {
        body["geminiApiKey"] = .string(key)
      }
    }

    guard interaction.isEndSilenceValid else {
      throw APIError(L10n.text("Pause timeout must be between 300 and 5000 ms."))
    }

    body["interaction"] = .object([
      "endSilenceMs": .number(Double(interaction.endSilenceMs)),
      "vad": .string(interaction.vad.rawValue),
      "allowInterrupt": .bool(interaction.allowInterrupt),
      "recoverNoise": .bool(interaction.recoverNoise),
    ])

    let effectiveSttKind: VoiceRouteKind = localOnly ? .managed : sttKind
    let effectiveTtsKind: VoiceRouteKind = localOnly ? .managed : ttsKind

    var sttPayload: [String: JSON] = [
      "kind": .string(effectiveSttKind.rawValue),
      "model": .string(sttRouteModel),
      "language": .string(sttLanguage),
    ]
    if effectiveSttKind == .compatible {
      let trimmedURL = sttBaseUrl.trimmingCharacters(in: .whitespacesAndNewlines)
      sttPayload["baseUrl"] = .string(trimmedURL)
      let trimmedKey = sttApiKey.trimmingCharacters(in: .whitespacesAndNewlines)
      let savedURL = (saved.routing?.stt.baseUrl ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
      let urlChanged = saved.routing?.stt.kind != .compatible || savedURL != trimmedURL
      if removeSttApiKey || (urlChanged && trimmedKey.isEmpty && saved.routing?.stt.apiKeyConfigured == true) {
        sttPayload["apiKey"] = .null
      } else if !trimmedKey.isEmpty {
        sttPayload["apiKey"] = .string(trimmedKey)
      }
    }

    var ttsPayload: [String: JSON] = [
      "kind": .string(effectiveTtsKind.rawValue),
      "model": .string(ttsRouteModel),
      "voice": .string(ttsVoice),
      "language": .string(ttsLanguage),
      "format": .string(ttsFormat.rawValue),
    ]
    if effectiveTtsKind == .compatible {
      let trimmedURL = ttsBaseUrl.trimmingCharacters(in: .whitespacesAndNewlines)
      ttsPayload["baseUrl"] = .string(trimmedURL)
      let trimmedKey = ttsApiKey.trimmingCharacters(in: .whitespacesAndNewlines)
      let savedURL = (saved.routing?.tts.baseUrl ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
      let urlChanged = saved.routing?.tts.kind != .compatible || savedURL != trimmedURL
      if removeTtsApiKey || (urlChanged && trimmedKey.isEmpty && saved.routing?.tts.apiKeyConfigured == true) {
        ttsPayload["apiKey"] = .null
      } else if !trimmedKey.isEmpty {
        ttsPayload["apiKey"] = .string(trimmedKey)
      }
    }

    body["routing"] = .object([
      "localOnly": .bool(localOnly),
      "retention": .string(retention.rawValue),
      "stt": .object(sttPayload),
      "tts": .object(ttsPayload),
    ])

    return .object(body)
  }
}

// MARK: - Live Voice State & Reducer

public enum LiveVoiceState: Equatable, Sendable {
  case disconnected
  case connecting
  case listening
  case processing
  case speaking
  case outputPaused
  case interrupted
  case reconnecting
  case failed(String)
  case ended
}

public struct LiveVoiceTranscript: Equatable, Sendable, Identifiable {
  public enum Role: Sendable { case user, assistant }
  public let id: String
  public let role: Role
  public let text: String
  /// The bot that spoke this line in a group call; nil in a one-bot call or for the user.
  public let speakerBotID: String?

  public init(id: String, role: Role, text: String, speakerBotID: String? = nil) {
    self.id = id
    self.role = role
    self.text = text
    self.speakerBotID = speakerBotID
  }
}

public struct LiveVoiceSnapshot: Equatable, Sendable {
  public var sessionID: String
  public var state: LiveVoiceState
  public var generation: UInt32
  public var partialTranscript: String
  public var transcript: [LiveVoiceTranscript]
  /// The bot whose voice is playing now, so a group call can light up the right face.
  public var speakerBotID: String?
  /// True while the user is mid-utterance.
  public var userSpeaking: Bool
  /// Spec 002.2 negotiated feature set returned by `ready`.
  public var negotiatedFeatures: Set<String>
  /// Active input mode (`open` or `hold`).
  public var inputMode: VoiceInputMode
  /// Active push-to-talk press identifier while the user is holding to speak.
  public var activePttPressId: String?
  /// Output generation currently held by `output.hold`, if any.
  public var outputHeldGeneration: UInt32?
  /// Server-reported active VAD mode (`energy` or `silero`).
  public var vadMode: VoiceVadMode?
  /// Non-nil when the server fell back from requested VAD (e.g. Silero unavailable).
  public var vadFallbackReason: String?
  /// Latest local model warming/loading status reported by `model.status`.
  public var modelLoadingStatus: VoiceModelLoadingStatus?
  /// Optional transient notice shown in the call UI (e.g. busy input mode switch or unsupported PTT).
  public var statusNotice: String?
  /// Actual voice-processing AEC state reported in `hello`.
  public var echoCancellationEnabled: Bool

  public init(
    sessionID: String,
    state: LiveVoiceState = .disconnected,
    generation: UInt32 = 0,
    partialTranscript: String = "",
    transcript: [LiveVoiceTranscript] = [],
    speakerBotID: String? = nil,
    userSpeaking: Bool = false,
    negotiatedFeatures: Set<String> = [],
    inputMode: VoiceInputMode = .open,
    activePttPressId: String? = nil,
    outputHeldGeneration: UInt32? = nil,
    vadMode: VoiceVadMode? = nil,
    vadFallbackReason: String? = nil,
    modelLoadingStatus: VoiceModelLoadingStatus? = nil,
    statusNotice: String? = nil,
    echoCancellationEnabled: Bool = true
  ) {
    self.sessionID = sessionID
    self.state = state
    self.generation = generation
    self.partialTranscript = partialTranscript
    self.transcript = transcript
    self.speakerBotID = speakerBotID
    self.userSpeaking = userSpeaking
    self.negotiatedFeatures = negotiatedFeatures
    self.inputMode = inputMode
    self.activePttPressId = activePttPressId
    self.outputHeldGeneration = outputHeldGeneration
    self.vadMode = vadMode
    self.vadFallbackReason = vadFallbackReason
    self.modelLoadingStatus = modelLoadingStatus
    self.statusNotice = statusNotice
    self.echoCancellationEnabled = echoCancellationEnabled
  }
}

public enum LiveVoiceCommand: Sendable {
  case connected
  case ready(features: [String], inputMode: VoiceInputMode?, vadMode: VoiceVadMode?, vadFallbackReason: String?)
  case inputModeAck(mode: VoiceInputMode, accepted: Bool, reason: String?)
  case partial(String)
  case final(String)
  case outputHold(generation: UInt32, turnID: String)
  case outputResume(generation: UInt32, turnID: String)
  case modelStatus(VoiceModelLoadingStatus)
  case bargeIn(UInt32)
  case stopped(UInt32)
  case failed(String)
  case ended
}

public func reduceLiveVoice(_ snapshot: LiveVoiceSnapshot, command: LiveVoiceCommand) -> LiveVoiceSnapshot {
  var next = snapshot
  switch command {
  case .connected:
    next.state = .listening
  case let .ready(features, inputMode, vadMode, vadFallbackReason):
    next.state = .listening
    let negotiated = Set(features.filter { VoiceFeatureName.allSupported.contains($0) })
    next.negotiatedFeatures = negotiated
    if negotiated.contains(VoiceFeatureName.pushToTalk), let inputMode {
      next.inputMode = inputMode
    } else {
      next.inputMode = .open
    }
    next.vadMode = vadMode
    next.vadFallbackReason = vadFallbackReason.flatMap { $0.isEmpty ? nil : $0 }
  case let .inputModeAck(mode, accepted, reason):
    if accepted {
      next.inputMode = mode
      if mode == .open {
        next.activePttPressId = nil
      }
      next.statusNotice = nil
    } else {
      next.inputMode = mode
      if let reason, !reason.isEmpty {
        next.statusNotice = reason
      }
    }
  case let .partial(text):
    if next.outputHeldGeneration == nil {
      next.state = .listening
    }
    next.partialTranscript = String(text.prefix(8_000))
    // An empty partial is how the server withdraws a turn it discarded as noise.
    next.userSpeaking = !text.isEmpty
  case .final:
    next.state = .processing
    next.partialTranscript = ""
    next.userSpeaking = false
    next.activePttPressId = nil
  case let .outputHold(generation, _):
    next.outputHeldGeneration = generation
    next.generation = max(next.generation, generation)
    next.state = .outputPaused
  case let .outputResume(generation, _):
    if next.outputHeldGeneration == generation {
      next.outputHeldGeneration = nil
      next.state = .speaking
    }
  case let .modelStatus(status):
    next.modelLoadingStatus = status
  case let .bargeIn(generation), let .stopped(generation):
    next.state = .interrupted
    next.generation = max(next.generation, generation)
    next.speakerBotID = nil
    if let held = next.outputHeldGeneration, held <= generation {
      next.outputHeldGeneration = nil
    }
  case let .failed(message):
    next.state = .failed(String(message.prefix(500)))
    next.activePttPressId = nil
    next.outputHeldGeneration = nil
  case .ended:
    next.state = .ended
    next.activePttPressId = nil
    next.outputHeldGeneration = nil
    next.speakerBotID = nil
    next.userSpeaking = false
  }
  return next
}

// MARK: - Transport Abstraction (for deterministic testing)

public protocol LiveVoiceTransport: AnyObject {
  func sendText(_ text: String)
  func sendData(_ data: Data)
  func close()
}

private final class WebSocketVoiceTransport: LiveVoiceTransport {
  private let task: URLSessionWebSocketTask

  init(task: URLSessionWebSocketTask) {
    self.task = task
  }

  func sendText(_ text: String) {
    task.send(.string(text)) { _ in }
  }

  func sendData(_ data: Data) {
    task.send(.data(data)) { _ in }
  }

  func close() {
    task.cancel(with: .normalClosure, reason: "Voice session stopped".data(using: .utf8))
  }
}

// MARK: - LiveVoiceSession

@MainActor
public final class LiveVoiceSession: NSObject, ObservableObject {
  @Published public private(set) var snapshot: LiveVoiceSnapshot
  @Published public private(set) var microphoneMuted = false
  @Published public private(set) var speakerMuted = false

  private static let recoverableErrorCodes: Set<String> = [
    "voice_stop_required",
    "voice_turn_busy",
    "voice_turn_limit",
    "voice_stt_failed",
    "voice_tts_failed",
    "voice_format_unsupported",
  ]
  private static let pttClearingErrorCodes: Set<String> = [
    "voice_stop_required",
    "voice_turn_busy",
    "voice_turn_limit",
  ]

  private var socket: URLSessionWebSocketTask?
  private var transport: LiveVoiceTransport?
  private let audio: LiveVoiceAudioControlling
  private var api: API?
  private var sequence: UInt32 = 0
  private var inputSequence: UInt32 = 0
  private var stoppedGeneration: UInt32?
  private var serverReady = false
  private var serverSupportsCapabilities = false
  private var preferredInputMode: VoiceInputMode = .open
  private var echoCancellation = true
  private var mutedHeldAcks: [(generation: UInt32, frameSequence: UInt32)] = []

  public init(sessionID: String) {
    self.audio = LiveVoiceAudio()
    self.snapshot = LiveVoiceSnapshot(sessionID: sessionID)
    super.init()
  }

  internal init(
    sessionID: String,
    audio: LiveVoiceAudioControlling,
    transport: LiveVoiceTransport? = nil,
    preferredInputMode: VoiceInputMode = .open,
    serverSupportsCapabilities: Bool = true,
    echoCancellation: Bool? = nil
  ) {
    self.audio = audio
    self.transport = transport
    self.preferredInputMode = preferredInputMode
    self.serverSupportsCapabilities = serverSupportsCapabilities
    let resolvedAEC = echoCancellation ?? audio.echoCancellationEnabled
    self.echoCancellation = resolvedAEC
    self.snapshot = LiveVoiceSnapshot(sessionID: sessionID, echoCancellationEnabled: resolvedAEC)
    super.init()
  }

  public var supportsPushToTalk: Bool {
    snapshot.negotiatedFeatures.contains(VoiceFeatureName.pushToTalk)
  }

  public var canSwitchInputMode: Bool {
    guard serverReady, supportsPushToTalk else { return false }
    guard snapshot.activePttPressId == nil, !snapshot.userSpeaking else { return false }
    switch snapshot.state {
    case .listening, .interrupted:
      return true
    default:
      return false
    }
  }

  /// Creates the short-lived server ticket before opening the media socket. The
  /// bearer token is used only by this authenticated HTTP request and never by
  /// the WebSocket URL or payload. `participantBotIDs` is set for a group call:
  /// the bots that may answer, with `botID` as the one who answers when nobody is named.
  public func start(
    api: API,
    botID: String,
    channelID: String,
    participantBotIDs: [String] = [],
    preferredInputMode: VoiceInputMode? = nil,
    supportsCapabilities: Bool? = nil
  ) {
    self.api = api
    self.preferredInputMode = preferredInputMode ?? VoiceInputPreference.load()
    snapshot = LiveVoiceSnapshot(sessionID: snapshot.sessionID)
    sequence = 0
    inputSequence = 0
    stoppedGeneration = nil
    microphoneMuted = false
    speakerMuted = false
    serverReady = false
    mutedHeldAcks.removeAll(keepingCapacity: false)
    Task { @MainActor [weak self] in
      guard let self else { return }
      var createdSessionID: String?
      do {
        var request: [String: JSON] = [
          "botId": .string(botID), "channelId": .string(channelID),
          "clientPlatform": .string("ios"),
          "clientInstanceId": .string("ios:" + UUID().uuidString),
        ]
        if !participantBotIDs.isEmpty { request["participantBotIds"] = .array(participantBotIDs.map { .string($0) }) }
        let ticket = try await api.request("/api/voice/sessions", method: "POST", body: .object(request))
        let id = ticket["id"].string
        let path = ticket["path"].string
        let protocols = ticket["protocols"].array.map(\.string)
        guard !id.isEmpty, !path.isEmpty, protocols.count == 2 else { throw APIError(L10n.text("The server returned an invalid voice ticket.")) }
        createdSessionID = id
        self.snapshot.sessionID = id
        self.serverSupportsCapabilities = supportsCapabilities ?? (ticket["routeSummary"] != .null)
        let base = api.baseURL
        var components = URLComponents(url: base, resolvingAgainstBaseURL: false)!
        components.scheme = base.scheme == "https" ? "wss" : "ws"
        components.percentEncodedPath = components.percentEncodedPath.trimmingCharacters(in: CharacterSet(charactersIn: "/")) + path
        guard let url = components.url else { throw APIError(L10n.text("The voice socket URL is invalid.")) }
        // Start audio before connecting/sending `hello` so `hello.echoCancellation` reflects
        // the real voice-processing state and audio setup failures never leak an open socket.
        try self.audio.start(
          onInput: { [weak self] opus in
            guard self != nil else { return }
            Task { @MainActor [weak self] in self?.sendInputOpus(opus) }
          },
          onPlaybackAck: { [weak self] generation, frameSequence in
            guard self != nil else { return }
            Task { @MainActor [weak self] in
              self?.sendPlaybackAck(generation: generation, frameSequence: frameSequence)
            }
          },
          onInterruption: { [weak self] in
            guard self != nil else { return }
            Task { @MainActor [weak self] in
              self?.handleLifecycleInterruption()
            }
          }
        )
        self.echoCancellation = self.audio.echoCancellationEnabled
        self.snapshot.echoCancellationEnabled = self.echoCancellation
        self.connect(url: url, protocols: protocols)
      } catch {
        self.transport?.close()
        self.transport = nil
        self.socket = nil
        self.serverReady = false
        self.audio.stop()
        if let createdSessionID {
          Task { _ = try? await api.request("/api/voice/sessions/\(API.segment(createdSessionID))", method: "DELETE") }
        }
        snapshot = reduceLiveVoice(snapshot, command: .failed(error.localizedDescription))
      }
    }
  }

  public func connect(url: URL, protocols: [String]) {
    snapshot.state = .connecting
    let configuration = URLSessionConfiguration.ephemeral
    let session = URLSession(configuration: configuration)
    let task = session.webSocketTask(with: url, protocols: protocols)
    socket = task
    transport = WebSocketVoiceTransport(task: task)
    task.resume()
    sendHello()
    receive()
  }

  internal func sendHello() {
    var fields: [String: Any] = ["echoCancellation": echoCancellation]
    if serverSupportsCapabilities {
      fields["features"] = VoiceFeatureName.allSupported
      fields["inputMode"] = preferredInputMode.rawValue
    }
    sendControl(type: "hello", fields: fields)
  }

  public func stop() {
    let endedID = snapshot.sessionID
    if snapshot.activePttPressId != nil {
      cancelPushToTalk()
    }
    sendControl(type: "stop")
    transport?.close()
    transport = nil
    socket = nil
    serverReady = false
    mutedHeldAcks.removeAll(keepingCapacity: false)
    audio.stop()
    snapshot = reduceLiveVoice(snapshot, command: .ended)
    if let api, !endedID.isEmpty {
      Task { _ = try? await api.request("/api/voice/sessions/\(API.segment(endedID))", method: "DELETE") }
    }
  }

  public func setMicrophoneMuted(_ muted: Bool) {
    microphoneMuted = muted
    if muted, snapshot.activePttPressId != nil {
      cancelPushToTalk()
    }
  }

  public func setSpeakerMuted(_ muted: Bool) {
    speakerMuted = muted
  }

  public func setInputMode(_ mode: VoiceInputMode) {
    guard serverReady, supportsPushToTalk else { return }
    guard mode != snapshot.inputMode else { return }
    guard canSwitchInputMode else {
      snapshot.statusNotice = L10n.text("Wait for the current turn to finish before switching input mode.")
      return
    }
    snapshot.statusNotice = nil
    sendControl(type: "input.mode", fields: ["mode": mode.rawValue])
  }

  @discardableResult
  public func startPushToTalk(pressID: String = UUID().uuidString) -> String? {
    guard serverReady, supportsPushToTalk, snapshot.inputMode == .hold, !microphoneMuted else {
      return nil
    }
    // Deduplicate: ignore duplicate presses while a press is already active.
    guard snapshot.activePttPressId == nil else { return nil }
    snapshot.activePttPressId = pressID
    snapshot.userSpeaking = true
    snapshot.statusNotice = nil
    sendControl(type: "ptt.start", fields: ["pressId": pressID])
    return pressID
  }

  public func endPushToTalk(pressID: String? = nil) {
    guard let active = snapshot.activePttPressId else { return }
    if let pressID, pressID != active { return }
    snapshot.activePttPressId = nil
    snapshot.userSpeaking = false
    sendControl(type: "ptt.end", fields: ["pressId": active])
  }

  public func cancelPushToTalk(pressID: String? = nil) {
    guard let active = snapshot.activePttPressId else { return }
    if let pressID, pressID != active { return }
    snapshot.activePttPressId = nil
    snapshot.userSpeaking = false
    sendControl(type: "ptt.cancel", fields: ["pressId": active])
  }

  /// Auto-cancels any active Push-to-Talk press when the app backgrounds, loses focus,
  /// or encounters an audio session interruption.
  public func handleLifecycleInterruption() {
    if snapshot.activePttPressId != nil {
      cancelPushToTalk()
    }
  }

  public func clearStatusNotice() {
    snapshot.statusNotice = nil
  }

  /// Explicitly stops current bot playback and cancels the active turn (Req 3.3).
  /// Always available even when hardware echo cancellation is unavailable.
  public func cancelTurn() {
    guard serverReady else { return }
    let currentGen = max(snapshot.generation, snapshot.outputHeldGeneration ?? 0)
    if currentGen > 0 {
      stoppedGeneration = max(stoppedGeneration ?? 0, currentGen)
      mutedHeldAcks.removeAll { $0.generation <= currentGen }
      audio.stopPlayback(through: currentGen)
    } else {
      mutedHeldAcks.removeAll(keepingCapacity: false)
      audio.stopPlayback(through: nil)
    }
    snapshot.outputHeldGeneration = nil
    snapshot.speakerBotID = nil
    if snapshot.state == .speaking || snapshot.state == .outputPaused {
      snapshot.state = .listening
    }
    snapshot.statusNotice = nil
    sendControl(type: "cancel_turn")
  }

  private func receive() {
    socket?.receive { [weak self] result in
      Task { @MainActor in
        guard let self else { return }
        switch result {
        case .success(.string(let text)):
          self.handle(text)
          self.receive()
        case .success(.data(let data)):
          self.handleOutput(data)
          self.receive()
        case .failure(let error): self.snapshot = reduceLiveVoice(self.snapshot, command: .failed(error.localizedDescription))
        @unknown default: break
        }
      }
    }
  }

  internal func handle(_ text: String) {
    guard let data = text.data(using: .utf8),
      let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
      let type = object["type"] as? String
    else { return }
    switch type {
    case "ready":
      serverReady = true
      let features = (object["features"] as? [String]) ?? []
      let mode = (object["inputMode"] as? String).flatMap(VoiceInputMode.init(rawValue:))
      let vadMode = (object["vadMode"] as? String).flatMap(VoiceVadMode.init(rawValue:))
      let vadFallbackReason = object["vadFallbackReason"] as? String
      snapshot = reduceLiveVoice(
        snapshot,
        command: .ready(
          features: features,
          inputMode: mode,
          vadMode: vadMode,
          vadFallbackReason: vadFallbackReason
        )
      )
      // Spec 002.2 §4.2: when device prefers Push-to-Talk but the server does not negotiate it,
      // never silently open the microphone—keep it muted and notify the user.
      if preferredInputMode == .hold, !supportsPushToTalk {
        microphoneMuted = true
        snapshot.statusNotice = L10n.text("Push-to-talk is not supported by this server. Microphone was kept muted.")
      }
      sendControl(type: "client_ready")
    case "input.mode_ack":
      if let modeRaw = object["mode"] as? String, let mode = VoiceInputMode(rawValue: modeRaw) {
        let accepted = (object["accepted"] as? Bool) ?? false
        let reason = object["reason"] as? String
        snapshot = reduceLiveVoice(
          snapshot,
          command: .inputModeAck(mode: mode, accepted: accepted, reason: reason)
        )
        if accepted {
          preferredInputMode = mode
        }
      }
    case "output.hold":
      if let value = generation(from: object) {
        if let stoppedGeneration, value <= stoppedGeneration { return }
        let turnID = (object["turnId"] as? String) ?? ""
        audio.holdPlayback(generation: value)
        snapshot = reduceLiveVoice(snapshot, command: .outputHold(generation: value, turnID: turnID))
      }
    case "output.resume":
      if let value = generation(from: object) {
        if let stoppedGeneration, value <= stoppedGeneration { return }
        guard snapshot.outputHeldGeneration == value else { return }
        let turnID = (object["turnId"] as? String) ?? ""
        audio.resumePlayback(generation: value)
        let flushed = mutedHeldAcks.filter { $0.generation == value }
        mutedHeldAcks.removeAll(keepingCapacity: false)
        for item in flushed {
          sendPlaybackAck(generation: item.generation, frameSequence: item.frameSequence)
        }
        snapshot = reduceLiveVoice(snapshot, command: .outputResume(generation: value, turnID: turnID))
      }
    case "model.status":
      if let stage = object["stage"] as? String, let status = object["status"] as? String {
        let modelID = (object["modelId"] as? String).flatMap { $0.isEmpty ? nil : $0 }
        let message = (object["message"] as? String).flatMap { $0.isEmpty ? nil : $0 }
        snapshot = reduceLiveVoice(
          snapshot,
          command: .modelStatus(VoiceModelLoadingStatus(stage: stage, status: status, modelID: modelID, message: message))
        )
      }
    case "turn.started":
      if snapshot.outputHeldGeneration == nil {
        snapshot.state = .listening
      }
      snapshot.userSpeaking = true
    case "transcript.partial":
      if let value = object["text"] as? String {
        snapshot = reduceLiveVoice(snapshot, command: .partial(value))
      }
    case "transcript.final":
      if let value = object["text"] as? String {
        snapshot = reduceLiveVoice(snapshot, command: .final(value))
        snapshot.transcript.append(.init(
          id: "\(object["turnId"] as? String ?? UUID().uuidString):user",
          role: .user,
          text: value
        ))
      }
    case "barge_in":
      if let value = generation(from: object) {
        stoppedGeneration = max(stoppedGeneration ?? 0, value)
        mutedHeldAcks.removeAll { $0.generation <= value }
        audio.stopPlayback(through: value)
        snapshot = reduceLiveVoice(snapshot, command: .bargeIn(value))
      }
    case "audio.stopped":
      if let value = generation(from: object) {
        stoppedGeneration = max(stoppedGeneration ?? 0, value)
        mutedHeldAcks.removeAll { $0.generation <= value }
        audio.stopPlayback(through: value)
        snapshot = reduceLiveVoice(snapshot, command: .stopped(value))
      }
    case "reply.message":
      if let value = generation(from: object) {
        if let stoppedGeneration, value <= stoppedGeneration { return }
        snapshot.generation = max(snapshot.generation, value)
        if let held = snapshot.outputHeldGeneration, value > held {
          snapshot.outputHeldGeneration = nil
        }
      }
      if snapshot.outputHeldGeneration == nil {
        snapshot.state = .speaking
      }
      if let value = object["text"] as? String, !value.isEmpty {
        let entry = LiveVoiceTranscript(
          id: object["messageId"] as? String ?? UUID().uuidString,
          role: .assistant,
          text: value,
          speakerBotID: (object["speakerBotId"] as? String).flatMap { $0.isEmpty ? nil : $0 }
        )
        // A reply spoken while it was still being written shows the sentences so far first; the
        // saved message replaces that line instead of adding a second one.
        if let replaced = object["replaces"] as? String,
          let index = snapshot.transcript.firstIndex(where: { $0.id == replaced })
        {
          snapshot.transcript[index] = entry
        } else {
          snapshot.transcript.append(entry)
        }
      }
    case "audio.started":
      if let value = generation(from: object) {
        if let stoppedGeneration, value <= stoppedGeneration { return }
        snapshot.generation = max(snapshot.generation, value)
        if let held = snapshot.outputHeldGeneration, value > held {
          snapshot.outputHeldGeneration = nil
        }
      }
      if snapshot.outputHeldGeneration == nil {
        snapshot.state = .speaking
      }
      snapshot.speakerBotID = (object["speakerBotId"] as? String).flatMap { $0.isEmpty ? nil : $0 }
    case "ended":
      if snapshot.activePttPressId != nil {
        snapshot.activePttPressId = nil
      }
      snapshot = reduceLiveVoice(snapshot, command: .ended)
    case "error":
      let code = (object["code"] as? String) ?? ""
      let message = (object["message"] as? String) ?? L10n.text("Voice session failed")
      let retryable = (object["retryable"] as? Bool) ?? false
      if retryable || Self.recoverableErrorCodes.contains(code) {
        snapshot.statusNotice = String(message.prefix(500))
        if Self.pttClearingErrorCodes.contains(code) {
          snapshot.activePttPressId = nil
          snapshot.userSpeaking = false
        }
        if code == "voice_stt_failed" {
          snapshot.partialTranscript = ""
          snapshot.userSpeaking = false
          if snapshot.state == .processing {
            snapshot.state = .listening
          }
        }
      } else {
        snapshot = reduceLiveVoice(snapshot, command: .failed(message))
      }
    default:
      // Cleanly ignore unknown optional server events without breaking state.
      break
    }
  }

  internal func handleOutput(_ data: Data) {
    guard data.count >= 18 else { return }
    let magic = UInt16(data[data.startIndex]) << 8 | UInt16(data[data.startIndex + 1])
    guard magic == 0x4f56, data[data.startIndex + 2] == 1, data[data.startIndex + 3] == 2 else { return }
    let generation = readUInt32(data, at: 4)
    let frameSequence = readUInt32(data, at: 8)
    let payloadLength = Int(readUInt16(data, at: 16))
    guard payloadLength <= 1_275, payloadLength + 18 == data.count else { return }
    if let stoppedGeneration, generation <= stoppedGeneration { return }
    if speakerMuted {
      if snapshot.outputHeldGeneration == generation {
        mutedHeldAcks.append((generation, frameSequence))
      } else {
        sendPlaybackAck(generation: generation, frameSequence: frameSequence)
      }
      return
    }
    audio.playOutputPacket(
      data.subdata(in: 18..<(18 + payloadLength)),
      generation: generation,
      sequence: frameSequence
    )
  }

  internal func sendInputOpus(_ opus: Data) {
    guard let transport, serverReady, !microphoneMuted else { return }
    if snapshot.state == .ended || snapshot.state == .disconnected { return }
    if snapshot.inputMode == .hold, snapshot.activePttPressId == nil {
      return
    }
    let milliseconds = Int64(Date().timeIntervalSince1970 * 1_000)
    let frame = encodeFrame(
      kind: 1, generation: 0, sequence: inputSequence,
      timestamp: UInt32(truncatingIfNeeded: milliseconds), payload: opus
    )
    transport.sendData(frame)
    inputSequence &+= 1
  }

  private func sendPlaybackAck(generation: UInt32, frameSequence: UInt32) {
    if let stoppedGeneration, generation <= stoppedGeneration { return }
    if snapshot.outputHeldGeneration == generation { return }
    sendControl(type: "playback.ack", fields: [
      "generation": Int(generation),
      "frameSequence": Int(frameSequence),
    ])
  }

  private func sendControl(type: String, fields: [String: Any] = [:]) {
    guard let transport else { return }
    var object: [String: Any] = ["type": type, "version": 1, "sessionId": snapshot.sessionID, "sequence": sequence]
    sequence &+= 1
    fields.forEach { object[$0.key] = $0.value }
    guard let data = try? JSONSerialization.data(withJSONObject: object), let text = String(data: data, encoding: .utf8) else { return }
    transport.sendText(text)
  }

  internal func encodeFrame(kind: UInt8, generation: UInt32, sequence: UInt32, timestamp: UInt32, payload: Data) -> Data {
    var data = Data([0x4f, 0x56, 1, kind])
    [generation, sequence, timestamp].forEach { value in
      data.append(UInt8((value >> 24) & 0xff)); data.append(UInt8((value >> 16) & 0xff))
      data.append(UInt8((value >> 8) & 0xff)); data.append(UInt8(value & 0xff))
    }
    let length = UInt16(min(payload.count, 1275))
    data.append(UInt8(length >> 8)); data.append(UInt8(length & 0xff))
    data.append(payload.prefix(Int(length)))
    return data
  }

  private func generation(from object: [String: Any]) -> UInt32? {
    if let value = object["generation"] as? UInt32 { return value }
    if let value = object["generation"] as? NSNumber { return value.uint32Value }
    return nil
  }

  private func readUInt16(_ data: Data, at offset: Int) -> UInt16 {
    UInt16(data[offset]) << 8 | UInt16(data[offset + 1])
  }

  private func readUInt32(_ data: Data, at offset: Int) -> UInt32 {
    UInt32(data[offset]) << 24
      | UInt32(data[offset + 1]) << 16
      | UInt32(data[offset + 2]) << 8
      | UInt32(data[offset + 3])
  }
}
