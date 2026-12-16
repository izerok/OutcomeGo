import { useEffect, useState } from "react";

type OverlaySessionState = "idle" | "active" | "stopped";
type OverlayLocale = "en-US" | "zh-CN";

interface OverlayStatePayload {
  state: OverlaySessionState;
  locale: OverlayLocale;
}

interface ScreenControlOverlayBridge {
  onState(callback: (payload: OverlayStatePayload) => void): () => void;
  ready(): void;
  stop(): void;
  resume(): void;
}

const bridge = (): ScreenControlOverlayBridge | undefined =>
  (window as unknown as { screenControlOverlay?: ScreenControlOverlayBridge }).screenControlOverlay;

const COPY = {
  "en-US": {
    activeTitle: "Bot is controlling this Mac",
    activeHint: "Esc × 2",
    stop: "Stop",
    stoppedTitle: "Screen control stopped",
    resume: "Resume",
  },
  "zh-CN": {
    activeTitle: "机器人正在控制此电脑",
    activeHint: "连按两次 Esc",
    stop: "停止",
    stoppedTitle: "已停止本机屏幕控制",
    resume: "恢复",
  },
} as const;

export function ScreenControlOverlayApp() {
  const [payload, setPayload] = useState<OverlayStatePayload>({
    state: "idle",
    locale: "en-US",
  });

  useEffect(() => {
    const api = bridge();
    if (!api) return;
    const unsubscribe = api.onState((next) => setPayload(next));
    api.ready();
    return unsubscribe;
  }, []);

  if (payload.state === "idle") return null;

  const text = COPY[payload.locale] ?? COPY["en-US"];
  const isStopped = payload.state === "stopped";

  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        width: "100vw",
        height: "100vh",
        fontFamily:
          '-apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Helvetica Neue", sans-serif',
      }}
    >
      <div
        role="status"
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: 10,
          height: 38,
          padding: "0 10px 0 14px",
          borderRadius: 999,
          background: "rgba(24, 24, 27, 0.9)",
          color: "#fafafa",
          border: "1px solid rgba(255, 255, 255, 0.14)",
          boxShadow: "0 6px 20px rgba(0, 0, 0, 0.28)",
          backdropFilter: "blur(14px)",
          WebkitBackdropFilter: "blur(14px)",
          fontSize: 13,
          lineHeight: 1,
          whiteSpace: "nowrap",
        }}
      >
        <span
          aria-hidden="true"
          style={{
            width: 8,
            height: 8,
            borderRadius: "50%",
            background: isStopped ? "#a1a1aa" : "#ef4444",
            boxShadow: isStopped ? "none" : "0 0 0 3px rgba(239, 68, 68, 0.28)",
            flexShrink: 0,
          }}
        />
        <span style={{ fontWeight: 500 }}>
          {isStopped ? text.stoppedTitle : text.activeTitle}
        </span>
        {!isStopped ? (
          <span
            style={{
              fontSize: 11,
              color: "rgba(255, 255, 255, 0.65)",
              padding: "2px 6px",
              borderRadius: 6,
              background: "rgba(255, 255, 255, 0.08)",
            }}
          >
            {text.activeHint}
          </span>
        ) : null}
        {isStopped ? (
          <button
            onClick={() => bridge()?.resume()}
            style={{
              border: "none",
              borderRadius: 999,
              padding: "5px 12px",
              background: "#2563eb",
              color: "#ffffff",
              fontSize: 12,
              fontWeight: 600,
              cursor: "pointer",
            }}
            type="button"
          >
            {text.resume}
          </button>
        ) : (
          <button
            onClick={() => bridge()?.stop()}
            style={{
              border: "none",
              borderRadius: 999,
              padding: "5px 12px",
              background: "#dc2626",
              color: "#ffffff",
              fontSize: 12,
              fontWeight: 600,
              cursor: "pointer",
            }}
            type="button"
          >
            {text.stop}
          </button>
        )}
      </div>
    </div>
  );
}
