import type { VoiceSettingsView } from "@outcomego/contracts/voice";

export const voiceSettingsFixture: VoiceSettingsView = {
  enabled: false,
  defaultProvider: "volcengine",
  providers: {
    volcengine: { configured: false, stt: false, tts: false, baseUrl: null },
    deepgram: { configured: false, stt: false, tts: false, baseUrl: null },
    gemini: { configured: false, stt: false, tts: false, baseUrl: null },
  },
  capabilities: { splitSpeech: true, pauseOutput: true, pushToTalk: true, managedModels: true },
  sttModel: "",
  ttsModel: "",
  voice: "",
  language: "",
  narrationModel: "",
};
