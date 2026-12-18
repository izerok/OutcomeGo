import { describe, expect, test } from "bun:test";
import { Schema } from "effect";
import { ComputerTurnRequest } from "../src/index";
import { COMPUTER_API_PATHS, parseComputerStreamInferenceRequest } from "../src/service-protocol";
import {
  decodeVoiceFrame,
  encodeVoiceFrame,
  VOICE_DEFAULT_REALTIME_MODE,
  VOICE_FRAME_HEADER_BYTES,
  VoiceBackgroundTaskSchema,
  type VoiceControlMessage,
  VoiceFeature,
  VoiceScreenControlSetSchema,
  VoiceScreenControlStateSchema,
  type VoiceServerMessage,
  VoiceSessionCreateInput,
  VoiceSettingsInput,
} from "../src/voice";

describe("realtime voice contracts", () => {
  test("distinguishes silent digest turns from voice calls and keeps the source optional", () => {
    const decode = Schema.decodeUnknownSync(ComputerTurnRequest.pick("requestSource"));
    expect(decode({})).toEqual({});
    for (const requestSource of ["voice-call", "voice-digest-silent"] as const) {
      expect(decode({ requestSource })).toEqual({ requestSource });
    }
    expect(() => decode({ requestSource: "voice-digest" })).toThrow();
  });

  test("keeps legacy settings unchanged and accepts only supported realtime modes", () => {
    const settings = { enabled: true, defaultProvider: "deepgram" } as const;
    const decode = Schema.decodeUnknownSync(VoiceSettingsInput);
    expect(decode(settings)).toEqual(settings);
    expect(decode(settings).realtimeMode ?? VOICE_DEFAULT_REALTIME_MODE).toBe("auto");
    for (const realtimeMode of ["auto", "live", "cascaded", "classic"] as const) {
      expect(decode({ ...settings, realtimeMode }).realtimeMode).toBe(realtimeMode);
    }
    expect(() => decode({ ...settings, realtimeMode: "unsupported" })).toThrow();
  });

  test("negotiates screen control and validates client and server payloads", () => {
    for (const feature of ["splitSpeech", "pauseOutput", "pushToTalk", "managedModels", "screenControl"] as const) {
      expect(Schema.is(VoiceFeature)(feature)).toBe(true);
    }
    const envelope = { version: 1, sessionId: "session", sequence: 1 } as const;
    const set = { type: "screen_control.set", enabled: true, machineId: "mac", instantCommands: false } as const;
    const request: VoiceControlMessage = { ...envelope, ...Schema.decodeUnknownSync(VoiceScreenControlSetSchema)(set) };
    expect(request).toEqual({ ...envelope, ...set });
    expect(Schema.is(VoiceScreenControlSetSchema)({ type: set.type, enabled: false })).toBe(true);
    expect(Schema.is(VoiceScreenControlSetSchema)({ ...set, instantCommands: 1 })).toBe(false);

    const update = { type: "screen_control.state", enabled: false, machineId: "mac", reasonCode: "screen_off" } as const;
    for (const state of ["off", "active", "stopped", "degraded"] as const) {
      const response: VoiceServerMessage = {
        ...envelope, ...Schema.decodeUnknownSync(VoiceScreenControlStateSchema)({ ...update, state }),
      };
      expect(response).toEqual({ ...envelope, ...update, state });
    }
    expect(Schema.is(VoiceScreenControlStateSchema)({ ...update, state: "unknown" })).toBe(false);
  });

  test("accepts only known background task states", () => {
    const task = { type: "voice.background_task", taskId: "task", summary: "Summary" } as const;
    for (const status of ["running", "completed", "failed"] as const) {
      const payload = Schema.decodeUnknownSync(VoiceBackgroundTaskSchema)({ ...task, status });
      const message: VoiceServerMessage = { version: 1, sessionId: "session", sequence: 2, ...payload };
      expect(message).toMatchObject({ ...task, status });
    }
    expect(Schema.is(VoiceBackgroundTaskSchema)({ ...task, status: "unknown" })).toBe(false);
    expect(Schema.is(VoiceBackgroundTaskSchema)({ type: task.type, status: "running" })).toBe(false);
  });

  test("validates streaming multimodal inference request contracts", () => {
    expect(COMPUTER_API_PATHS.inferenceStream).toBe("/v1/infer/stream");
    const parsed = parseComputerStreamInferenceRequest({
      instructions: "Control Mac screen",
      messages: [
        {
          role: "user",
          text: "Click submit",
          images: [{ mimeType: "image/jpeg", data: "ZmFrZQ==" }],
        },
      ],
    });
    expect(parsed.reasoning).toBe("off");
    expect(parsed.timeoutMs).toBe(30_000);
    expect(parsed.messages).toHaveLength(1);
    expect(parsed.messages[0]!.images).toEqual([{ mimeType: "image/jpeg", data: "ZmFrZQ==" }]);

    expect(() =>
      parseComputerStreamInferenceRequest({
        instructions: "System",
        messages: [
          {
            role: "assistant",
            text: "hi",
            images: [{ mimeType: "image/jpeg", data: "ZmFrZQ==" }],
          },
        ],
      })
    ).toThrow();
    expect(() =>
      parseComputerStreamInferenceRequest({
        instructions: "System",
        messages: [
          {
            role: "user",
            text: "too many images",
            images: [
              { mimeType: "image/jpeg", data: "a" },
              { mimeType: "image/jpeg", data: "b" },
              { mimeType: "image/jpeg", data: "c" },
            ],
          },
        ],
      })
    ).toThrow();
    expect(() =>
      parseComputerStreamInferenceRequest({
        instructions: "System",
        messages: [{ role: "user", text: "bad mime", images: [{ mimeType: "image/gif", data: "a" }] }],
      })
    ).toThrow();
  });
});

describe("voice binary protocol", () => {
  test("round trips an input Opus frame", () => {
    const bytes = encodeVoiceFrame({ kind: "input", version: 1, generation: 0, sequence: 7, timestampMs: 1234, payload: new Uint8Array([1, 2, 3]) });
    expect(bytes.byteLength).toBe(VOICE_FRAME_HEADER_BYTES + 3);
    expect(decodeVoiceFrame(bytes, "input")).toEqual({ kind: "input", version: 1, generation: 0, sequence: 7, timestampMs: 1234, payload: new Uint8Array([1, 2, 3]) });
  });

  test("rejects trailing bytes and a wrong direction", () => {
    const bytes = encodeVoiceFrame({ kind: "output", version: 1, generation: 2, sequence: 1, timestampMs: 0, payload: new Uint8Array([4]) });
    expect(() => decodeVoiceFrame(new Uint8Array([...bytes, 5]))).toThrow();
    expect(() => decodeVoiceFrame(bytes, "input")).toThrow();
  });

  test("accepts an optional participant list with at most six bots", () => {
    const input = {
      botId: "default",
      channelId: "group",
      clientPlatform: "macos" as const,
      clientInstanceId: "desktop-instance",
      participantBotIds: ["one", "two"],
    };
    expect(VoiceSessionCreateInput.make(input)).toEqual(input);
    expect(() =>
      VoiceSessionCreateInput.make({
        ...input,
        participantBotIds: ["one", "two", "three", "four", "five", "six", "seven"],
      })
    ).toThrow();
  });
});
