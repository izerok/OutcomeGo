import {
  AudioLines,
  BrainCircuit,
  CloudDownload,
  Cpu,
  Globe,
  Keyboard,
  Server,
  Settings,
  Target,
} from "lucide-react";
import type { SettingsView } from "../../../lib/app-deep-links";
import { isEnterpriseSpace } from "../../../client/auth";
import { isHostedWebMode } from "../../../client/runtime-url";

export const SETTINGS_NAVIGATION: ReadonlyArray<{ id: SettingsView; label: string; icon: typeof Settings }> = [
  { id: "general", label: "General", icon: Settings },
  { id: "keyboard", label: "Keyboard", icon: Keyboard },
  { id: "model", label: "Model", icon: BrainCircuit },
  { id: "voice", label: "Voice", icon: AudioLines },
  { id: "cloud-computers", label: "Cloud computers", icon: Cpu },
  { id: "goals", label: "Goal management", icon: Target },
  { id: "server", label: "Server", icon: Server },
  { id: "providers", label: "Providers", icon: Globe },
  { id: "updates", label: "Updates", icon: CloudDownload },
];

const ELECTRON_ONLY_SETTINGS_VIEWS = new Set<SettingsView>(["keyboard"]);

export function visibleSettingsNavigation(
  hostedWeb: boolean = isHostedWebMode(),
  enterprise: boolean = isEnterpriseSpace()
) {
  const base = hostedWeb
    ? SETTINGS_NAVIGATION.filter((item) => !ELECTRON_ONLY_SETTINGS_VIEWS.has(item.id))
    : SETTINGS_NAVIGATION;
  if (!enterprise) return base;
  return base
    .filter((item) => item.id !== "providers")
    .map((item) => (item.id === "model" ? { ...item, label: "Token usage" } : item));
}
