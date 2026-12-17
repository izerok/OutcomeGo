import type { LiveSeedContext } from "./live-voice-context";

export interface LiveToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}
export interface LiveTool {
  name: string;
  description: string;
  parameters: object;
  behavior?: "NON_BLOCKING";
}
export type Scheduling = "SILENT" | "WHEN_IDLE";

export interface RealtimeVoiceEvents {
  audio(pcm24k: Int16Array): void;
  input(text: string, interim: boolean, finished: boolean): void;
  output(text: string): void;
  turnComplete(): void;
  interrupted(): void;
  tool(call: LiveToolCall): void;
  cancel(ids: string[]): void;
  unavailable(): void;
  resumed(count: number): void;
}

export interface RealtimeVoiceBrain {
  connect(seed: LiveSeedContext, tools: LiveTool[], events: RealtimeVoiceEvents): Promise<void>;
  pushInputPcm(pcm16k: Int16Array): void;
  endInput(): void;
  pushScreenFrame(jpegBase64: string): void;
  clearScreen?(): void;
  injectSilentContext(text: string, kind?: "status" | "controls"): void;
  announceWhenIdle?(text: string): void;
  sendToolResponse(callId: string, name: string, response: object, scheduling?: Scheduling): void;
  remindConfirmation?(): void;
  interrupt(): void;
  close(): void;
}
