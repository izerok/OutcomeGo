import { ExternalLink } from "lucide-react";
import { useI18n } from "../../../lib/i18n";

// Key management always opens the official console, independent of editable API endpoints.
const keyPages = {
  volcengine: "https://console.volcengine.com/speech/new/setting/apikeys?projectName=default",
  deepgram: "https://console.deepgram.com/signup?jump=keys",
  gemini: "https://aistudio.google.com/apikey",
  openai: "https://platform.openai.com/api-keys",
};

export function VoiceKeyLink({ provider, label }: { provider: keyof typeof keyPages; label: string }) {
  const { t } = useI18n();
  return (
    <a
      aria-label={t("Get a key from {provider}", { provider: label })}
      className="inline-flex items-center gap-1 text-blue-600 underline-offset-2 hover:underline focus-visible:underline dark:text-blue-400"
      href={keyPages[provider]}
      rel="noopener noreferrer"
      target="_blank"
    >
      {t("Get a key")} <ExternalLink aria-hidden className="size-3" />
    </a>
  );
}
