import type { CSSProperties } from "react";
import { useI18n } from "../../../lib/i18n";
import { BotAvatarGlyph } from "../avatar-picker-icons";

// The pictures for welcome and sign-in. They live apart from the setup screens' pictures
// (visuals.tsx), so the sign-in chunk doesn't carry the provider artwork it never shows.

// Per-item index for staggered CSS entrances (see --i in setup.css).
const nth = (index: number) => ({ "--i": index }) as CSSProperties;

// The model marks the welcome picture shows, globbed by name so the sign-in chunk doesn't
// pull in the whole provider icon set (provider-icon.tsx). Marks are logos only.
const MODEL_ICONS = import.meta.glob<string>(
  "../../../assets/provider-icons/{openai,claude-color,gemini-color,deepseek-color,qwen-color,kimi,zhipu-color,minimax-color,xai,mistral-color,stepfun-color,volcengine-color}.svg",
  { eager: true, query: "?url", import: "default" }
);
const modelIcon = (name: string) =>
  Object.entries(MODEL_ICONS).find(([path]) => path.endsWith(`/${name}.svg`))?.[1];

// A name for screen readers only; the picture shows the logo alone.
const WELCOME_MODELS = [
  { icon: "openai", label: "ChatGPT" },
  { icon: "claude-color", label: "Claude" },
  { icon: "gemini-color", label: "Gemini" },
  { icon: "deepseek-color", label: "DeepSeek" },
  { icon: "qwen-color", label: "Qwen" },
  { icon: "kimi", label: "Kimi", tint: "#1783ff" },
  { icon: "zhipu-color", label: "Zhipu GLM" },
  { icon: "minimax-color", label: "MiniMax" },
  { icon: "xai", label: "Grok" },
  { icon: "mistral-color", label: "Mistral" },
  { icon: "stepfun-color", label: "StepFun" },
  { icon: "volcengine-color", label: "Volcengine" },
] as const;

function ModelMark({ name, tint }: { name: string; tint?: string }) {
  const url = modelIcon(name);
  if (!url) return null;
  // Colour marks keep their own colours; single-colour ones follow the text (or their tint).
  return name.endsWith("-color") ? (
    <img alt="" aria-hidden="true" draggable={false} height={20} src={url} width={20} />
  ) : (
    <span
      aria-hidden="true"
      style={{
        display: "inline-block",
        width: 20,
        height: 20,
        backgroundColor: tint ?? "currentColor",
        mask: `url("${url}") center / contain no-repeat`,
        WebkitMask: `url("${url}") center / contain no-repeat`,
      }}
    />
  );
}

/**
 * The three OutcomeGo robots. They drop in one after another and land with a bounce, then
 * the first one says hello; afterwards they float out of phase and blink now and then.
 */
export function RobotsVisual() {
  const { t } = useI18n();
  return (
    <div className="setup-robots">
      <div className="setup-hello">{t("Hi! I'm your AI teammate. Let's get you set up.")}</div>
      <span style={{ ...nth(0), "--tilt": "-9deg" } as CSSProperties}>
        <BotAvatarGlyph color="#08c875" eyeColor="#111111" mode="idle" shape="chip" />
      </span>
      <span style={{ ...nth(1), "--tilt": "5deg" } as CSSProperties}>
        <BotAvatarGlyph color="#1685ed" eyeColor="#111111" mode="idle" shape="tv-head" />
      </span>
      <span style={{ ...nth(2), "--tilt": "10deg" } as CSSProperties}>
        <BotAvatarGlyph color="#ff9912" eyeColor="#111111" mode="idle" shape="helmet" />
      </span>
      <ul className="setup-models" style={nth(3)}>
        {WELCOME_MODELS.map((model) => (
          <li key={model.icon} role="img" aria-label={model.label} title={model.label}>
            <ModelMark name={model.icon} tint={"tint" in model ? model.tint : undefined} />
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * The end of `outcomego setup`, pointing at the line this screen asks for. The address and
 * sign-in screens share it, so the card stays and only the highlight glides between lines.
 * The username is an example: the terminal asks people to choose their own.
 */
export function TerminalVisual({ highlight }: { highlight: "server" | "username" }) {
  return (
    <div className="setup-terminal">
      <div className="setup-terminal-bar">
        <i />
        <i />
        <i />
      </div>
      {/* Lines type in one after another; then the highlight settles on the asked-for line. */}
      <pre>
        <span aria-hidden="true" className="setup-terminal-mark" data-line={highlight} />
        <span className="setup-line dim" style={nth(0)}>
          $ outcomego setup
        </span>
        <span className="setup-line dim" style={nth(1)}>
          {" …"}
        </span>
        <span className="setup-line" style={nth(2)} />
        <span className="setup-line" style={nth(3)}>
          <span className="ok">✓</span> OutcomeGo is ready
        </span>
        <span className="setup-line" data-lit={highlight === "server"} style={nth(4)}>
          {"  Server    http://192.168.1.20:8787"}
        </span>
        <span className="setup-line" data-lit={highlight === "username"} style={nth(5)}>
          {"  Username  sam"}
        </span>
        <span className="setup-line" style={nth(6)} />
        <span className="setup-line dim" style={nth(7)}>
          Next: open the OutcomeGo app and sign in.
        </span>
      </pre>
    </div>
  );
}
