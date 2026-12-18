import type { VoiceBackgroundTask, VoiceInputMode, VoiceScreenControlState, VoiceVadMode } from "@outcomego/contracts/voice";
import { useCallback, useEffect, useRef, useState } from "react";
import { isEnterpriseSpace } from "../client/auth";
import { api } from "../client/outcomego-api";
import {
  assessMicrophoneCapability,
  formatVoiceMicrophoneError,
  LiveVoiceAudio,
  type MicrophoneCapabilityAssessment,
} from "../lib/live-voice-audio";
import { translateCurrent } from "../lib/i18n-catalog";
import {
  canOfferVoiceScreen,
  LiveVoiceTransport,
  parseReadyNegotiation,
  PttController,
  readVoiceInputModePreference,
  subscribeVoiceInputModePreference,
  writeVoiceInputModePreference,
} from "../lib/live-voice-transport";

export type LiveVoiceUiState =
  | "idle"
  | "connecting"
  | "listening"
  | "processing"
  | "speaking"
  | "interrupted"
  | "error";

export interface LiveVoiceTranscriptEntry {
  id: string;
  role: "user" | "assistant";
  text: string;
  speakerBotId?: string;
}

export interface LiveVoiceModelStatus {
  stage: "stt" | "tts";
  status: "loading" | "ready" | "failed";
  modelId?: string;
  message?: string;
}

const RECOVERABLE_VOICE_ERROR_CODES = new Set([
  "voice_stop_required",
  "voice_turn_busy",
  "voice_turn_limit",
  "voice_stt_failed",
  "voice_tts_failed",
  "voice_format_unsupported",
  "screen_off",
  "screen_space_unsupported",
  "permission_missing",
  "user_stopped",
  "user_took_over",
]);

const PTT_RESET_ERROR_CODES = new Set([
  "voice_stop_required",
  "voice_turn_busy",
  "voice_turn_limit",
]);

export function classifyVoiceServerError(message: {
  code: string;
  retryable: boolean;
}): { recoverable: boolean; resetPtt: boolean } {
  const resetPtt = PTT_RESET_ERROR_CODES.has(message.code);
  const recoverable =
    message.retryable === true || RECOVERABLE_VOICE_ERROR_CODES.has(message.code);
  return { recoverable, resetPtt };
}

export function formatVoiceScreenErrorNotice(reasonCode?: string): string | null {
  if (!reasonCode || reasonCode === "user_stopped" || reasonCode === "user_took_over") return null;
  switch (reasonCode) {
    case "input_monitor_unavailable":
      return translateCurrent(
        "Could not enable screen control: grant Accessibility and Input Monitoring permissions in System Settings ({code}).",
        { code: reasonCode }
      );
    case "permission_missing":
      return translateCurrent(
        "Could not enable screen control: Screen Recording and Accessibility permissions are required."
      );
    case "screen_off":
      return translateCurrent(
        "Screen control is turned off in Settings → Computer."
      );
    case "screen_space_unsupported":
      return translateCurrent(
        "Screen control is only available in a personal space."
      );
    case "live_brain_unavailable":
      return translateCurrent(
        "Realtime screen control stopped because Gemini Live became unavailable."
      );
    default:
      return translateCurrent("Could not enable screen control ({code}).", { code: reasonCode });
  }
}

export function isStaleVoiceGeneration(
  generation: number,
  stoppedGeneration: number
): boolean {
  return generation <= stoppedGeneration;
}

export function useLiveVoice(botId: string, channelId: string, participantBotIds?: readonly string[]) {
  const [state, setState] = useState<LiveVoiceUiState>("idle");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [transcript, setTranscript] = useState<LiveVoiceTranscriptEntry[]>([]);
  const [partialText, setPartialText] = useState("");
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [microphoneMuted, setMicrophoneMuted] = useState(false);
  const [speakerMuted, setSpeakerMuted] = useState(false);
  const [speakerBotId, setSpeakerBotId] = useState<string | undefined>(undefined);
  // The user is mid-utterance: from the first sound of a turn until its transcript is final.
  const [userSpeaking, setUserSpeaking] = useState(false);
  const [available, setAvailable] = useState(false);
  const [inputMode, setInputMode] = useState<VoiceInputMode>(() => readVoiceInputModePreference());
  const localScreenStopped = useRef(false);
  const resumeScreenAfterStop = useRef(false);
  const [screenMachine, setScreenMachine] = useState<string | null>(null);
  const [screenControlState, setScreenControlState] = useState<VoiceScreenControlState["state"]>("off");
  const [backgroundTasks, setBackgroundTasks] = useState<VoiceBackgroundTask[]>([]);
  const screenControlAvailable = canOfferVoiceScreen(
    typeof window === "undefined" ? undefined : window.outcomego?.platform, isEnterpriseSpace(), screenMachine
  );
  const [pttSupported, setPttSupported] = useState(false);
  const [pttActive, setPttActive] = useState(false);
  const [pttCancelling, setPttCancelling] = useState(false);
  const [outputHeld, setOutputHeld] = useState(false);
  const [vadMode, setVadMode] = useState<VoiceVadMode | null>(null);
  const [vadFallbackReason, setVadFallbackReason] = useState<string | null>(null);
  const [modelStatus, setModelStatus] = useState<LiveVoiceModelStatus | null>(null);
  const [echoCancellation, setEchoCancellation] = useState(true);
  const [micCapability] = useState<MicrophoneCapabilityAssessment>(() =>
    assessMicrophoneCapability()
  );

  const transport = useRef<LiveVoiceTransport | null>(null);
  const audio = useRef<LiveVoiceAudio | null>(null);
  const sessionId = useRef<string | null>(null);
  const stateRef = useRef<LiveVoiceUiState>("idle");
  const micMutedRef = useRef(false);
  const stoppedGenerationRef = useRef(-1);
  const pttRef = useRef(new PttController());

  const refreshAvailability = useCallback(async () => {
    try {
      const settings = await api.voice.settings();
      setAvailable(settings.enabled);
      return settings;
    } catch {
      setAvailable(false);
      return null;
    }
  }, []);

  useEffect(() => {
    void refreshAvailability();
  }, [refreshAvailability]);

  useEffect(() => {
    return subscribeVoiceInputModePreference(() => {
      if (stateRef.current === "idle") {
        setInputMode(readVoiceInputModePreference());
      }
    });
  }, []);

  const updateState = useCallback((next: LiveVoiceUiState) => {
    stateRef.current = next;
    setState(next);
  }, []);

  const cancelPtt = useCallback(() => {
    const cancelledId = pttRef.current.cancelPress();
    if (!cancelledId) {
      setPttCancelling(false);
      return;
    }
    audio.current?.setCaptureStreaming(false);
    transport.current?.pttCancel(cancelledId);
    setPttActive(false);
    setPttCancelling(false);
    setUserSpeaking(false);
    setPartialText("");
  }, []);

  const startPtt = useCallback(() => {
    const pressId = pttRef.current.startPress();
    if (!pressId) return;
    setNotice(null);
    setPttActive(true);
    setPttCancelling(false);
    setUserSpeaking(true);
    transport.current?.pttStart(pressId);
    audio.current?.setCaptureStreaming(true);
  }, []);

  const endPtt = useCallback(() => {
    const endedId = pttRef.current.endPress();
    if (!endedId) {
      setPttCancelling(false);
      return;
    }
    audio.current?.setCaptureStreaming(false);
    transport.current?.pttEnd(endedId);
    setPttActive(false);
    setPttCancelling(false);
  }, []);

  const switchInputMode = useCallback((nextMode: VoiceInputMode) => {
    if (!pttRef.current.getSnapshot().negotiated) return;
    if (pttRef.current.getSnapshot().inputMode === nextMode) return;
    if (pttRef.current.getSnapshot().pressing) {
      cancelPtt();
    }
    setNotice(null);
    transport.current?.setInputMode(nextMode);
  }, [cancelPtt]);

  const stopPlaybackNow = useCallback(() => {
    audio.current?.stopPlayback();
    setOutputHeld(false);
    setSpeakerBotId(undefined);
    transport.current?.cancelTurn();
    if (stateRef.current === "speaking") {
      updateState("listening");
    }
  }, [updateState]);

  const releaseScreen = useCallback((id: string) => {
    void window.outcomego?.computer.stopVoiceScreen?.(id).catch(() => undefined);
    localScreenStopped.current = false;
    resumeScreenAfterStop.current = false;
    setScreenControlState("off");
    setScreenMachine(null);
  }, []);

  const toggleScreenControl = useCallback(() => {
    if (!screenControlAvailable || !screenMachine) return;
    if (screenControlState === "stopped") {
      localScreenStopped.current = false;
      resumeScreenAfterStop.current = true;
      void (async () => {
        await window.outcomego?.computer.resumeScreenControl?.().catch(() => undefined);
        transport.current?.setScreenControl(true, screenMachine);
      })();
      return;
    }
    const enabled = screenControlState === "off";
    resumeScreenAfterStop.current = enabled;
    transport.current?.setScreenControl(enabled, screenMachine);
    if (!enabled && sessionId.current) {
      void window.outcomego?.computer.stopVoiceScreen?.(sessionId.current).catch(() => undefined);
    }
  }, [screenControlAvailable, screenMachine, screenControlState]);

  useEffect(() => {
    if (!screenControlAvailable || !screenMachine) return;
    return window.outcomego?.computer.onScreenStateChanged?.((local, reason) => {
      const wasStopped = localScreenStopped.current;
      localScreenStopped.current = local === "stopped";
      if (local === "stopped") {
        setScreenControlState("stopped");
        audio.current?.stopPlayback();
        transport.current?.setScreenControl(false, screenMachine);
      } else if (local === "idle") {
        if (reason === "ended") {
          resumeScreenAfterStop.current = false;
          setScreenControlState("off");
          audio.current?.stopPlayback();
          transport.current?.setScreenControl(false, screenMachine);
        } else if (wasStopped && resumeScreenAfterStop.current && transport.current) {
          // User clicked "Resume" on the top macOS overlay banner during an active voice screen session:
          // immediately re-enable voice screen control so the banner transitions straight back to "active".
          transport.current.setScreenControl(true, screenMachine);
        } else {
          setScreenControlState("off");
        }
      }
    });
  }, [screenControlAvailable, screenMachine]);

  const stop = useCallback(async () => {
    if (sessionId.current) releaseScreen(sessionId.current);
    setBackgroundTasks([]);
    const cancelledId = pttRef.current.cancelPress();
    if (cancelledId) {
      transport.current?.pttCancel(cancelledId);
    }
    pttRef.current.reset();
    transport.current?.stop();
    transport.current = null;
    await audio.current?.close().catch(() => undefined);
    audio.current = null;
    if (sessionId.current) await api.voice.endSession(sessionId.current).catch(() => undefined);
    sessionId.current = null;
    stateRef.current = "idle";
    micMutedRef.current = false;
    stoppedGenerationRef.current = -1;
    setState("idle");
    setNotice(null);
    setPartialText("");
    setStartedAt(null);
    setMicrophoneMuted(false);
    setSpeakerMuted(false);
    setSpeakerBotId(undefined);
    setUserSpeaking(false);
    setPttSupported(false);
    setPttActive(false);
    setPttCancelling(false);
    setOutputHeld(false);
    setVadMode(null);
    setVadFallbackReason(null);
    setModelStatus(null);
    setEchoCancellation(true);
    setInputMode(readVoiceInputModePreference());
  }, [releaseScreen]);

  const start = useCallback(async () => {
    if (stateRef.current !== "idle") return;
    updateState("connecting");
    setError(null);
    setNotice(null);
    setTranscript([]);
    setPartialText("");
    setModelStatus(null);
    setOutputHeld(false);
    setVadMode(null);
    setVadFallbackReason(null);
    stoppedGenerationRef.current = -1;
    setStartedAt(Date.now());
    try {
      const capability = assessMicrophoneCapability();
      if (!capability.canCapture) {
        throw new Error(formatVoiceMicrophoneError(null, capability));
      }
      const settings = await refreshAvailability();
      if (!settings?.enabled) {
        throw new Error(
          translateCurrent("Realtime voice is disabled or not configured on the server.")
        );
      }
      const preferredInputMode = readVoiceInputModePreference();
      const serverHasCapabilities = Boolean(settings.capabilities);
      const nextAudio = new LiveVoiceAudio({
        onFrame: (frame) => {
          if (pttRef.current.shouldSendUplinkFrame(micMutedRef.current)) {
            transport.current?.sendFrame(frame);
          }
        },
        onPlaybackAck: (generation, sequence) =>
          transport.current?.acknowledge(generation, sequence),
        onPlaybackIdle: () => {
          setSpeakerBotId(undefined);
          if (stateRef.current === "speaking") updateState("listening");
        },
      });
      if (serverHasCapabilities && preferredInputMode === "hold") {
        nextAudio.setCaptureStreaming(false);
      }
      audio.current = nextAudio;
      // Hosted Web intentionally reuses the existing "macos" platform enum for server compatibility.
      const clientPlatform = window.outcomego?.platform === "win32" ? "windows" : "macos";
      const ticket = await api.voice.createSession({
        botId,
        channelId,
        clientPlatform,
        clientInstanceId: `desktop:${clientPlatform}:${crypto.randomUUID()}`,
        ...(participantBotIds?.length ? { participantBotIds: [...participantBotIds] } : {}),
      });
      if (audio.current !== nextAudio) {
        await api.voice.endSession(ticket.id).catch(() => undefined);
        return;
      }
      sessionId.current = ticket.id;
      const machineId = serverHasCapabilities && settings.capabilities?.screenControl !== false &&
          window.outcomego?.platform === "darwin" && !isEnterpriseSpace()
        ? await window.outcomego.computer.voiceScreenMachine?.().catch(() => null) ?? null
        : null;
      if (sessionId.current !== ticket.id || audio.current !== nextAudio) return;
      const next = new LiveVoiceTransport(ticket, {
        onControl: (message) => {
          if (transport.current !== next || message.sessionId !== ticket.id) return;
          if (message.type === "screen_control.state") {
            if (machineId && (!message.machineId || message.machineId === machineId)) {
              const failureNotice =
                message.state === "off" ? formatVoiceScreenErrorNotice(message.reasonCode) : null;
              if (failureNotice) setNotice(failureNotice);
              if (message.reasonCode === "live_brain_unavailable" || message.reasonCode === "screen_off" ||
                  message.reasonCode === "screen_space_unsupported" || message.reasonCode === "permission_missing") {
                releaseScreen(ticket.id);
                return;
              }
              if (message.state === "active" || message.state === "degraded") {
                resumeScreenAfterStop.current = true;
              } else if (message.state === "off" && !localScreenStopped.current) {
                resumeScreenAfterStop.current = false;
              }
              if (!localScreenStopped.current) setScreenControlState(message.state);
              if (message.state === "stopped") nextAudio.stopPlayback();
            }
          } else if (message.type === "voice.background_task") {
            setBackgroundTasks(current => [
              ...current.filter(task => task.taskId !== message.taskId), message,
            ]);
          } else if (message.type === "ready") {
            const negotiated = parseReadyNegotiation(message);
            setScreenMachine(negotiated.features.includes("screenControl") ? machineId : null);
            const supportsPtt = negotiated.features.includes("pushToTalk");
            setPttSupported(supportsPtt);
            setVadMode(negotiated.vadMode);
            setVadFallbackReason(negotiated.vadFallbackReason);
            if (supportsPtt) {
              pttRef.current.configure({
                negotiated: true,
                inputMode: negotiated.inputMode,
              });
              setInputMode(negotiated.inputMode);
              nextAudio.setCaptureStreaming(negotiated.inputMode === "open");
            } else {
              pttRef.current.configure({ negotiated: false, inputMode: "open" });
              setInputMode("open");
              nextAudio.setCaptureStreaming(true);
              if (preferredInputMode === "hold") {
                // Do not auto-open a microphone unexpectedly when the user preferred Push-to-Talk.
                nextAudio.setMicrophoneMuted(true);
                micMutedRef.current = true;
                setMicrophoneMuted(true);
                setNotice(
                  translateCurrent(
                    "This server does not support Push-to-Talk. Microphone started muted in Open Mic mode."
                  )
                );
              }
            }
            updateState("listening");
            next.ready();
          } else if (message.type === "input.mode_ack") {
            if (message.accepted) {
              pttRef.current.setInputMode(message.mode);
              setInputMode(message.mode);
              setPttActive(false);
              setPttCancelling(false);
              writeVoiceInputModePreference(message.mode);
              nextAudio.setCaptureStreaming(message.mode === "open");
              setNotice(null);
            } else {
              pttRef.current.setInputMode(message.mode);
              setInputMode(message.mode);
              setNotice(
                message.reason === "busy"
                  ? translateCurrent("Finish the current turn before switching input mode.")
                  : translateCurrent("Could not switch voice input mode right now.")
              );
            }
          } else if (message.type === "output.hold") {
            if (nextAudio.holdPlayback(message.generation)) {
              setOutputHeld(true);
            }
          } else if (message.type === "output.resume") {
            if (nextAudio.resumePlayback(message.generation)) {
              setOutputHeld(false);
            }
          } else if (message.type === "model.status") {
            setModelStatus(
              message.status === "ready"
                ? null
                : {
                    stage: message.stage,
                    status: message.status,
                    modelId: message.modelId,
                    message: message.message,
                  }
            );
          } else if (message.type === "turn.started") {
            setPartialText("");
            setUserSpeaking(true);
            updateState("listening");
          } else if (message.type === "transcript.partial") {
            // An empty partial is how the server withdraws a turn it discarded as noise.
            setUserSpeaking(message.text.length > 0);
            setPartialText(message.text);
            updateState("listening");
          } else if (message.type === "transcript.final") {
            if (message.text.trim()) {
              setTranscript((current) => [
                ...current,
                { id: `${message.turnId}:user`, role: "user", text: message.text },
              ]);
            }
            setPartialText("");
            setUserSpeaking(false);
            updateState("processing");
          } else if (message.type === "reply.message") {
            const stoppedGen = Math.max(
              stoppedGenerationRef.current,
              next.lastStoppedGeneration,
              nextAudio.stoppedGeneration
            );
            if (isStaleVoiceGeneration(message.generation, stoppedGen)) {
              return;
            }
            // A reply spoken while it was still being written first shows what had been said so far;
            // the saved message replaces that caption with the whole text instead of adding a second one.
            const entry = {
              id: message.messageId,
              role: "assistant" as const,
              text: message.text,
              speakerBotId: message.speakerBotId,
            };
            setTranscript((current) => {
              const index = message.replaces
                ? current.findIndex((item) => item.id === message.replaces)
                : -1;
              return index < 0
                ? [...current, entry]
                : current.map((item, at) => (at === index ? entry : item));
            });
            updateState("speaking");
          } else if (message.type === "audio.started") {
            const stoppedGen = Math.max(
              stoppedGenerationRef.current,
              next.lastStoppedGeneration,
              nextAudio.stoppedGeneration
            );
            if (isStaleVoiceGeneration(message.generation, stoppedGen)) {
              return;
            }
            setOutputHeld(false);
            setSpeakerBotId(message.speakerBotId);
            updateState("speaking");
          } else if (message.type === "barge_in" || message.type === "audio.stopped") {
            stoppedGenerationRef.current = Math.max(
              stoppedGenerationRef.current,
              message.generation
            );
            nextAudio.stopPlayback(message.generation);
            setOutputHeld(false);
            setSpeakerBotId(undefined);
            updateState(
              message.type === "audio.stopped" && message.reason === "completed"
                ? "listening"
                : "interrupted"
            );
          } else if (message.type === "ended") {
            void stop();
          } else if (message.type === "error") {
            const { recoverable, resetPtt } = classifyVoiceServerError(message);
            if (resetPtt) {
              const cancelledId = pttRef.current.cancelPress();
              if (cancelledId || pttRef.current.getSnapshot().inputMode === "hold") {
                nextAudio.setCaptureStreaming(false);
              }
              setPttActive(false);
              setPttCancelling(false);
              setUserSpeaking(false);
            }
            if (recoverable) {
              setNotice(message.message);
              if (message.code === "voice_stt_failed" && stateRef.current === "processing") {
                updateState("listening");
              }
            } else {
              updateState("error");
              setError(message.message);
            }
          }
        },
        onError: (cause) => {
          updateState("error");
          setError(
            cause instanceof Error ? cause.message : translateCurrent("Voice connection failed")
          );
        },
        onAudio: (frame) => nextAudio.handleOutputFrame(frame),
        onClose: (event) => {
          void nextAudio.close();
          if (transport.current !== next) return;
          if (event.code === 1000) {
            releaseScreen(ticket.id);
            transport.current = null;
            sessionId.current = null;
            void stop();
            return;
          }
          releaseScreen(ticket.id);
          setBackgroundTasks([]);
          if (stateRef.current !== "idle") {
            updateState("error");
            setError(
              (current) =>
                current ??
                translateCurrent("Voice connection closed ({code})", { code: event.code })
            );
          }
        },
      });
      transport.current = next;
      await next.connect();
      if (transport.current !== next) return;
      const audioCaps = await nextAudio.start();
      if (transport.current !== next) {
        await nextAudio.close();
        return;
      }
      setEchoCancellation(audioCaps.echoCancellation);
      if (serverHasCapabilities) {
        next.hello(audioCaps.echoCancellation, {
          capabilities: settings.capabilities,
          screenControl: canOfferVoiceScreen(window.outcomego?.platform, isEnterpriseSpace(), machineId),
          inputMode: preferredInputMode,
        });
      } else {
        next.hello(audioCaps.echoCancellation);
      }
    } catch (cause) {
      await stop();
      updateState("error");
      setError(
        cause instanceof Error ? cause.message : translateCurrent("Realtime voice is unavailable")
      );
    }
  }, [botId, channelId, participantBotIds, refreshAvailability, releaseScreen, stop, updateState]);

  const restart = useCallback(async () => {
    await stop();
    await start();
  }, [start, stop]);

  const setMicrophoneMutedState = useCallback((muted: boolean) => {
    micMutedRef.current = muted;
    audio.current?.setMicrophoneMuted(muted);
    setMicrophoneMuted(muted);
  }, []);

  const setSpeakerMutedState = useCallback((muted: boolean) => {
    audio.current?.setSpeakerMuted(muted);
    setSpeakerMuted(muted);
  }, []);

  useEffect(() => {
    if (state === "idle") return undefined;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [state]);

  // Auto-cancel active Push-to-Talk presses on window blur or tab switch so the mic never sticks.
  useEffect(() => {
    if (state === "idle") return undefined;
    const onBlur = () => cancelPtt();
    const onVisibilityChange = () => {
      if (document.hidden) cancelPtt();
    };
    window.addEventListener("blur", onBlur);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener("blur", onBlur);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [cancelPtt, state]);

  useEffect(
    () => () => {
      void stop();
    },
    [stop]
  );

  return {
    state,
    available,
    screenControlAvailable,
    screenControlState,
    toggleScreenControl,
    backgroundTasks,
    error,
    notice,
    transcript,
    partialText,
    startedAt,
    elapsedMs: startedAt === null ? 0 : Math.max(0, now - startedAt),
    microphoneMuted,
    speakerMuted,
    speakerBotId,
    userSpeaking,
    inputMode,
    pttSupported,
    pttActive,
    pttCancelling,
    outputHeld,
    vadMode,
    vadFallbackReason,
    modelStatus,
    echoCancellation,
    micCapability,
    setMicrophoneMuted: setMicrophoneMutedState,
    setSpeakerMuted: setSpeakerMutedState,
    switchInputMode,
    startPtt,
    endPtt,
    cancelPtt,
    setPttCancelling,
    stopPlaybackNow,
    start,
    restart,
    stop,
  };
}
