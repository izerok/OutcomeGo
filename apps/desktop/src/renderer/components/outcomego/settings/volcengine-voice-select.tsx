import {
  GEMINI_VOICE_DEFAULTS,
  GEMINI_VOICE_NAMES,
  type VoiceLocalModelVoice,
  type VoiceRouteKind,
  type VoiceSettingsView,
} from "@outcomego/contracts/voice";
import { Check, ChevronDown, Search } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { VOLCENGINE_VOICE_GROUPS, VOLCENGINE_VOICES } from "../../../lib/volcengine-voices";
import { defaultVoiceLabel, voiceOptionLabel, volcengineVoiceLabel } from "../../../lib/voice-labels";
import { cn } from "../../../lib/cn";
import { Popover, PopoverContent, PopoverTrigger } from "../../ui/popover";
import { Select, SelectItem, SelectTrigger, SelectValue } from "../../ui/select";
import { SettingsSelectContent } from "./select-content";
import { settingsInput, settingsSelect } from "./ui";
import { useI18n } from "../../../lib/i18n";

export interface SimpleVoiceOption {
  id: string;
  name: string;
  language: string;
}

export const GEMINI_VOICES: readonly SimpleVoiceOption[] = GEMINI_VOICE_NAMES.map((name) => ({
  id: name, name, language: "",
}));

export const DEEPGRAM_VOICES: readonly SimpleVoiceOption[] = [
  { id: "aura-2-thalia-en", name: "Thalia", language: "en-US" },
  { id: "aura-2-andromeda-en", name: "Andromeda", language: "en-US" },
  { id: "aura-2-apollo-en", name: "Apollo", language: "en-US" },
  { id: "aura-2-arcas-en", name: "Arcas", language: "en-US" },
  { id: "aura-2-asteria-en", name: "Asteria", language: "en-US" },
  { id: "aura-2-athena-en", name: "Athena", language: "en-US" },
  { id: "aura-2-hera-en", name: "Hera", language: "en-US" },
  { id: "aura-2-luna-en", name: "Luna", language: "en-US" },
  { id: "aura-2-orion-en", name: "Orion", language: "en-US" },
  { id: "aura-2-orpheus-en", name: "Orpheus", language: "en-US" },
  { id: "aura-2-perseus-en", name: "Perseus", language: "en-US" },
  { id: "aura-2-zeus-en", name: "Zeus", language: "en-US" },
];

export const MANAGED_KOKORO_VOICES: readonly SimpleVoiceOption[] = [
  { id: "zf_001", name: "Chinese Female 001", language: "zh-CN" },
  { id: "zf_002", name: "Chinese Female 002", language: "zh-CN" },
  { id: "zf_003", name: "Chinese Female 003", language: "zh-CN" },
  { id: "zf_004", name: "Chinese Female 004", language: "zh-CN" },
  { id: "zm_001", name: "Chinese Male 001", language: "zh-CN" },
  { id: "zm_002", name: "Chinese Male 002", language: "zh-CN" },
  { id: "zm_003", name: "Chinese Male 003", language: "zh-CN" },
  { id: "zm_004", name: "Chinese Male 004", language: "zh-CN" },
  { id: "af_maple", name: "English Female (Maple)", language: "en-US" },
  { id: "af_sol", name: "English Female (Sol)", language: "en-US" },
  { id: "bf_vale", name: "British Female (Vale)", language: "en-GB" },
  { id: "af_heart", name: "English Female (Heart)", language: "en-US" },
  { id: "af_bella", name: "English Female (Bella)", language: "en-US" },
  { id: "am_adam", name: "English Male (Adam)", language: "en-US" },
];

export interface BotVoicePickerState {
  hidden: boolean;
  ttsKind: VoiceRouteKind;
  defaultVoiceId: string;
}

const DEFAULT_VOICE_BY_TTS_KIND: Record<VoiceRouteKind, string> = {
  volcengine: "zh_female_vv_uranus_bigtts",
  deepgram: "aura-2-thalia-en",
  gemini: GEMINI_VOICE_DEFAULTS.voice,
  managed: "zf_001",
  compatible: "default",
};

/**
 * Resolves which voice selector a bot profile form should render from server voice settings.
 * Enterprise workspaces hide the control completely; personal workspaces follow the active TTS route.
 */
export function resolveBotVoicePickerState(settings: VoiceSettingsView): BotVoicePickerState {
  if (settings.workspaceScope === "enterprise") {
    return {
      hidden: true,
      ttsKind: settings.defaultProvider,
      defaultVoiceId: "",
    };
  }
  const ttsKind: VoiceRouteKind =
    settings.effectiveRoute?.tts.kind ??
    settings.routing?.tts.kind ??
    settings.defaultProvider;
  const defaultVoiceId =
    settings.effectiveRoute?.tts.voice ||
    settings.routing?.tts.voice ||
    (ttsKind !== "gemini" && settings.voice) ||
    DEFAULT_VOICE_BY_TTS_KIND[ttsKind];
  return {
    hidden: false,
    ttsKind,
    defaultVoiceId,
  };
}

const AUTOMATIC_VALUE = "__automatic__";

/**
 * Simple select dropdown for Gemini, Deepgram and managed Kokoro voice presets.
 * Keeps any previously saved custom voice selectable instead of silently resetting.
 */
export function ProviderVoiceSelect({
  value,
  defaultVoiceId,
  voices,
  allowAutomatic = true,
  automaticLabel = "Automatic",
  triggerClassName,
  onChange,
}: {
  value: string;
  defaultVoiceId: string;
  voices: readonly (SimpleVoiceOption | VoiceLocalModelVoice)[];
  allowAutomatic?: boolean;
  automaticLabel?: string;
  triggerClassName?: string;
  onChange: (value: string) => void;
}) {
  const { locale, t } = useI18n();
  const options = useMemo(() => {
    const list = voices.map((voice) => ({
      id: voice.id,
      label: voiceOptionLabel(voice, locale),
    }));
    if (value && !list.some((item) => item.id === value)) {
      list.unshift({ id: value, label: value });
    }
    return list;
  }, [locale, value, voices]);

  const effectiveValue = value || (allowAutomatic ? AUTOMATIC_VALUE : defaultVoiceId);
  const defaultVoice = voices.find((item) => item.id === defaultVoiceId);

  return (
    <Select
      value={effectiveValue}
      onValueChange={(next) => onChange(next === AUTOMATIC_VALUE ? "" : next)}
    >
      <SelectTrigger
        aria-label={t("TTS voice")}
        title={value || defaultVoiceId}
        className={triggerClassName ?? `${settingsSelect} w-[330px] max-w-full`}
      >
        <span className="truncate">
          <SelectValue />
        </span>
      </SelectTrigger>
      <SettingsSelectContent>
        {allowAutomatic ? (
          <SelectItem value={AUTOMATIC_VALUE}>
            {defaultVoiceLabel(t(automaticLabel), defaultVoice, locale)}
          </SelectItem>
        ) : null}
        {options.map((option) => (
          <SelectItem key={option.id} value={option.id} title={option.id}>
            {option.label}
          </SelectItem>
        ))}
      </SettingsSelectContent>
    </Select>
  );
}

/**
 * Unified lazy-loadable bot voice picker for Volcengine, Deepgram, Gemini, and Managed Kokoro TTS routes.
 */
export function BotProviderVoiceSelect({
  ttsKind,
  value,
  defaultVoiceId,
  automaticLabel = "Server default",
  triggerClassName,
  onChange,
}: {
  ttsKind: "volcengine" | "deepgram" | "gemini" | "managed";
  value: string;
  defaultVoiceId: string;
  automaticLabel?: string;
  triggerClassName?: string;
  onChange: (value: string) => void;
}) {
  if (ttsKind === "volcengine") {
    return (
      <VolcengineVoiceSelect
        automaticLabel={automaticLabel}
        defaultVoiceId={defaultVoiceId}
        onChange={onChange}
        triggerClassName={triggerClassName}
        value={value}
      />
    );
  }
  return (
    <ProviderVoiceSelect
      automaticLabel={automaticLabel}
      defaultVoiceId={defaultVoiceId}
      onChange={onChange}
      triggerClassName={triggerClassName}
      value={value}
      voices={ttsKind === "managed" ? MANAGED_KOKORO_VOICES : ttsKind === "gemini" ? GEMINI_VOICES : DEEPGRAM_VOICES}
    />
  );
}

const AUTOMATIC = "";

interface Option {
  value: string;
  label: string;
  group: string;
  haystack: string;
}

/**
 * Searchable voice picker. Radix Select cannot host a search field because its
 * type-ahead consumes keystrokes, so this is a Popover with a listbox.
 */
export function VolcengineVoiceSelect({
  value,
  defaultVoiceId,
  automaticLabel = "Automatic",
  triggerClassName,
  onChange,
  onClose,
}: {
  value: string;
  defaultVoiceId: string;
  /** Wording for the blank option, e.g. "Server default" where the blank value inherits a global setting. */
  automaticLabel?: string;
  /** Replaces the settings-page trigger styling. */
  triggerClassName?: string;
  onChange: (value: string) => void;
  onClose?: () => void;
}) {
  const { locale, t } = useI18n();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const list = useRef<HTMLDivElement>(null);

  const options = useMemo<Option[]>(() => {
    const defaultVoice = VOLCENGINE_VOICES.find((voice) => voice.id === defaultVoiceId);
    const automaticText = defaultVoiceLabel(t(automaticLabel), defaultVoice, locale);
    const result: Option[] = [
      {
        value: AUTOMATIC,
        label: automaticText,
        group: "",
        haystack: `automatic default ${automaticText}`.toLowerCase(),
      },
    ];
    // A voice saved by hand that is not in the catalog stays selectable instead of silently resetting.
    if (value && !VOLCENGINE_VOICES.some((voice) => voice.id === value)) {
      result.push({ value, label: value, group: "Current", haystack: value.toLowerCase() });
    }
    for (const voice of VOLCENGINE_VOICES) {
      const label = volcengineVoiceLabel(voice, locale);
      result.push({
        value: voice.id,
        label,
        group: voice.group,
        haystack: `${label} ${voice.name} ${voice.id} ${voice.group} ${t(voice.group)} ${voice.gender}`.toLowerCase(),
      });
    }
    return result;
  }, [automaticLabel, defaultVoiceId, locale, t, value]);

  const filtered = useMemo(() => {
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
    return terms.length === 0
      ? options
      : options.filter((option) => terms.every((term) => option.haystack.includes(term)));
  }, [options, query]);

  const groups = useMemo(() => {
    const names = ["", "Current", ...VOLCENGINE_VOICE_GROUPS];
    return names
      .map((name) => ({ name, items: filtered.filter((option) => option.group === name) }))
      .filter((group) => group.items.length > 0);
  }, [filtered]);

  const selected = options.find((option) => option.value === value);

  useEffect(() => {
    setActive(0);
  }, [query, open]);

  useEffect(() => {
    list.current
      ?.querySelector<HTMLElement>('[data-active="true"]')
      ?.scrollIntoView({ block: "nearest" });
  }, [active, filtered]);

  const choose = (option: Option) => {
    onChange(option.value);
    setOpen(false);
    setQuery("");
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActive((index) => Math.min(filtered.length - 1, index + 1));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActive((index) => Math.max(0, index - 1));
    } else if (event.key === "Enter") {
      event.preventDefault();
      const option = filtered[active];
      if (option) choose(option);
    }
  };

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) {
          setQuery("");
          onClose?.();
        }
      }}
    >
      <PopoverTrigger asChild>
        <button
          aria-expanded={open}
          aria-haspopup="listbox"
          aria-label={t("TTS voice")}
          className={cn(
            "flex items-center justify-between gap-2 text-left outline-none",
            triggerClassName ?? `${settingsSelect} w-[330px] max-w-full border`
          )}
          type="button"
        >
          <span className="truncate">{selected?.label ?? value}</span>
          <ChevronDown className="size-4 shrink-0 opacity-50" />
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        className="w-[var(--radix-popover-trigger-width)] min-w-[260px] rounded-[12px] border-border/50 p-1 shadow-[0_8px_24px_rgba(0,0,0,0.12)]"
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          (event.currentTarget as HTMLElement).querySelector("input")?.focus();
        }}
      >
        <div className="relative px-1 pb-1 pt-1">
          <Search className="pointer-events-none absolute left-3.5 top-1/2 size-3.5 -translate-y-[40%] text-muted-foreground" />
          <input
            aria-label={t("Search voices")}
            className={`${settingsInput} w-full pl-7`}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={onKeyDown}
            placeholder={t("Search by name, ID or scene")}
            value={query}
          />
        </div>
        <div className="max-h-[300px] overflow-y-auto overscroll-contain" ref={list} role="listbox">
          {filtered.length === 0 ? (
            <div className="px-2 py-6 text-center text-[12px] text-muted-foreground">
              {t("No matching voices")}
            </div>
          ) : (
            groups.map((group) => (
              <div key={group.name || "automatic"} role="group">
                {group.name ? (
                  <div className="px-2 py-1.5 text-[11px] font-medium text-muted-foreground">
                    {t(group.name)}
                  </div>
                ) : null}
                {group.items.map((option) => {
                  const index = filtered.indexOf(option);
                  return (
                    <div
                      aria-selected={option.value === value}
                      className={cn(
                        "relative flex w-full cursor-default select-none items-center rounded-[6px] py-1.5 pl-2 pr-8 text-[13px] leading-5",
                        index === active && "bg-accent text-accent-foreground"
                      )}
                      data-active={index === active}
                      key={option.value || "automatic"}
                      onClick={() => choose(option)}
                      onMouseMove={() => setActive(index)}
                      role="option"
                    >
                      <span className="truncate">{option.label}</span>
                      {option.value === value ? (
                        <Check className="absolute right-2 size-4" />
                      ) : null}
                    </div>
                  );
                })}
              </div>
            ))
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
