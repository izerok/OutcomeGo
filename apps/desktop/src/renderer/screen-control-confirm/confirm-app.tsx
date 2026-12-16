import { useEffect, useState } from "react";

type RiskCategory = "send" | "delete" | "payment" | "credentials";
type ConfirmLocale = "en-US" | "zh-CN";

interface ConfirmRequestPayload {
  requestId: string;
  category: RiskCategory;
  action: string;
  targetSummary: string;
  timeoutMs: number;
  deadlineAt: number;
  locale: ConfirmLocale;
}

interface ScreenControlConfirmBridge {
  onRequest(callback: (payload: ConfirmRequestPayload | null) => void): () => void;
  ready(): void;
  respond(requestId: string, decision: "confirm" | "cancel"): void;
}

const bridge = (): ScreenControlConfirmBridge | undefined =>
  (window as unknown as { screenControlConfirm?: ScreenControlConfirmBridge }).screenControlConfirm;

const COPY = {
  "en-US": {
    title: "Confirm high-risk action",
    subtitle: "A bot wants to perform a sensitive action on this Mac. If you do not confirm, it will be cancelled automatically.",
    categories: {
      send: "Send message / submit",
      delete: "Delete content",
      payment: "Payment / purchase",
      credentials: "Enter credentials",
    },
    targetLabel: "Target",
    countdown: (seconds: number) => `Auto-cancels in ${seconds}s`,
    cancel: "Cancel",
    confirm: "Run now",
  },
  "zh-CN": {
    title: "确认高风险操作",
    subtitle: "机器人准备在这台 Mac 上执行敏感操作。倒计时结束未确认将自动取消。",
    categories: {
      send: "发送消息 / 提交",
      delete: "删除内容",
      payment: "付款 / 购买",
      credentials: "输入凭据",
    },
    targetLabel: "目标控件",
    countdown: (seconds: number) => `${seconds} 秒后自动取消`,
    cancel: "取消",
    confirm: "立即执行",
  },
} as const;

export function ScreenControlConfirmApp() {
  const [request, setRequest] = useState<ConfirmRequestPayload | null>(null);
  const [remainingSeconds, setRemainingSeconds] = useState(0);

  useEffect(() => {
    const api = bridge();
    if (!api) return;
    const unsubscribe = api.onRequest((next) => {
      setRequest(next);
      if (next) {
        setRemainingSeconds(Math.max(1, Math.ceil((next.deadlineAt - Date.now()) / 1000)));
      }
    });
    api.ready();
    return unsubscribe;
  }, []);

  useEffect(() => {
    if (!request) return;
    const update = () => {
      const left = Math.max(0, Math.ceil((request.deadlineAt - Date.now()) / 1000));
      setRemainingSeconds(left);
    };
    update();
    const timer = setInterval(update, 250);
    return () => clearInterval(timer);
  }, [request]);

  useEffect(() => {
    if (!request) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        bridge()?.respond(request.requestId, "cancel");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [request]);

  if (!request) return null;

  const text = COPY[request.locale] ?? COPY["en-US"];
  const categoryLabel = text.categories[request.category];

  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        width: "100vw",
        height: "100vh",
        padding: 12,
        boxSizing: "border-box",
        fontFamily:
          '-apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Helvetica Neue", sans-serif',
      }}
    >
      <div
        role="alertdialog"
        aria-modal="true"
        style={{
          width: "100%",
          borderRadius: 16,
          background: "rgba(24, 24, 27, 0.96)",
          color: "#fafafa",
          border: "1px solid rgba(255, 255, 255, 0.14)",
          boxShadow: "0 18px 40px rgba(0, 0, 0, 0.42)",
          padding: 18,
          boxSizing: "border-box",
          display: "flex",
          flexDirection: "column",
          gap: 12,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <span style={{ fontSize: 15, fontWeight: 600 }}>{text.title}</span>
          <span
            style={{
              fontSize: 11,
              fontWeight: 600,
              padding: "3px 8px",
              borderRadius: 999,
              background: "rgba(245, 158, 11, 0.2)",
              color: "#fbbf24",
              whiteSpace: "nowrap",
            }}
          >
            {categoryLabel}
          </span>
        </div>

        <p style={{ margin: 0, fontSize: 12, lineHeight: 1.5, color: "rgba(255, 255, 255, 0.72)" }}>
          {text.subtitle}
        </p>

        <div
          style={{
            borderRadius: 10,
            background: "rgba(255, 255, 255, 0.06)",
            padding: "8px 10px",
            fontSize: 12,
            display: "flex",
            justifyContent: "space-between",
            gap: 8,
            overflow: "hidden",
          }}
        >
          <span style={{ color: "rgba(255, 255, 255, 0.56)", flexShrink: 0 }}>
            {text.targetLabel}
          </span>
          <span
            style={{
              fontWeight: 500,
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
          >
            {request.targetSummary}
          </span>
        </div>

        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            marginTop: 4,
            gap: 10,
          }}
        >
          <span style={{ fontSize: 12, color: "rgba(255, 255, 255, 0.65)" }}>
            {text.countdown(remainingSeconds)}
          </span>
          <div style={{ display: "flex", gap: 8 }}>
            <button
              onClick={() => bridge()?.respond(request.requestId, "cancel")}
              style={{
                border: "1px solid rgba(255, 255, 255, 0.18)",
                borderRadius: 8,
                padding: "7px 14px",
                background: "transparent",
                color: "#fafafa",
                fontSize: 12,
                fontWeight: 500,
                cursor: "pointer",
              }}
              type="button"
            >
              {text.cancel}
            </button>
            <button
              onClick={() => bridge()?.respond(request.requestId, "confirm")}
              style={{
                border: "none",
                borderRadius: 8,
                padding: "7px 14px",
                background: "#dc2626",
                color: "#ffffff",
                fontSize: 12,
                fontWeight: 600,
                cursor: "pointer",
              }}
              type="button"
            >
              {text.confirm}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
