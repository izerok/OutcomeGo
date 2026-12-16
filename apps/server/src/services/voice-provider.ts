import type { VoiceCompatibleTtsFormat, VoiceProviderId, VoiceRouteKind } from "@outcomego/contracts";

export interface SttResult { text: string; language?: string; providerMetadata?: Record<string, string | number | boolean> }
export interface SttEvent { text: string; isFinal: boolean; language?: string }
export interface StreamingStt {
  /** Verify provider acceptance without sending a silent sample when the protocol supports it. */
  checkConnection?(): Promise<void>;
  pushPcm(pcm: Int16Array): Promise<void>;
  /** Uploaded recordings arrive faster than live speech and need a longer finalization window. */
  finish(options?: { recording: boolean }): Promise<SttResult | null>;
  cancel(): Promise<void>;
  onResult(listener: (event: SttEvent) => void): void;
}
export interface StreamingTts {
  writeText(text: string): Promise<void>;
  end(): Promise<void>;
  cancel(): Promise<void>;
  readonly audio: AsyncIterable<Uint8Array>;
}

export interface VoiceSttCapabilities {
  partial: boolean;
}

export interface VoiceTtsCapabilities {
  warmable: boolean;
  format: VoiceCompatibleTtsFormat;
}

export interface VoiceSttFactory {
  readonly kind: VoiceRouteKind;
  readonly capabilities: VoiceSttCapabilities;
  open(input: { language: string; signal?: AbortSignal }): Promise<StreamingStt>;
}

export interface VoiceTtsFactory {
  readonly kind: VoiceRouteKind;
  readonly capabilities: VoiceTtsCapabilities;
  open(input: { language: string; voice: string; signal?: AbortSignal }): Promise<StreamingTts>;
}

export interface VoiceProvider {
  id: VoiceProviderId;
  stt(input: { language: string }): Promise<StreamingStt>;
  tts(input: { language: string; voice: string }): Promise<StreamingTts>;
}

export const redactProviderError = (error: unknown): Error =>
  new Error(error instanceof Error ? `Voice provider request failed: ${error.name}` : "Voice provider request failed");
