import { elevenLabsIcon, openRouterIcon, xaiIcon } from "@t3tools/client-runtime/provider-clients";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ReadAloudSettings } from "@t3tools/contracts/readAloud";
import { CLOUD_SPEECH_LABELS } from "@t3tools/contracts/speech";
import { CpuIcon, Volume2Icon, VolumeXIcon } from "lucide-react";
import type { WebCloudSpeechProvider } from "../../speech/voiceConsent";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { ProviderPackageIcon } from "../chat/ProviderPackageIcon";

export function SpeechProviderIcon({
  provider,
}: {
  provider: WebCloudSpeechProvider | ReadAloudSettings["provider"];
}) {
  if (provider === "off") return <VolumeXIcon aria-hidden className="size-4 shrink-0" />;
  if (provider === "system") return <Volume2Icon aria-hidden className="size-4 shrink-0" />;
  if (provider === "local") return <CpuIcon aria-hidden className="size-4 shrink-0" />;
  if (provider === "openrouter")
    return <ProviderPackageIcon icon={openRouterIcon} aria-hidden className="size-4 shrink-0" />;
  if (provider === "elevenlabs")
    return <ProviderPackageIcon icon={elevenLabsIcon} aria-hidden className="size-4 shrink-0" />;
  if (provider === "xai")
    return <ProviderPackageIcon icon={xaiIcon} aria-hidden className="size-4 shrink-0" />;
  if (provider === "doubao")
    return (
      <svg
        aria-hidden
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.9"
        strokeLinecap="round"
        strokeLinejoin="round"
        className="size-4 shrink-0"
      >
        <path d="M4 17.5 9.8 6.5a1.2 1.2 0 0 1 2.1 0l2.7 5.2 2-3.2a1.1 1.1 0 0 1 1.9.1L20 17.5Z" />
        <path d="M9.5 14.2c1.1-.8 2.2-.8 3.3 0s2.2.8 3.3 0" />
      </svg>
    );
  if (provider === "qwen")
    return (
      <svg
        aria-hidden
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.9"
        strokeLinecap="round"
        strokeLinejoin="round"
        className="size-4 shrink-0"
      >
        <path d="M12 3.5 19.2 7.7v8.6L12 20.5l-7.2-4.2V7.7L12 3.5Z" />
        <path d="M9 12a3 3 0 1 0 6 0 3 3 0 1 0-6 0" />
        <path d="m14.2 14.2 2.4 2.4" />
      </svg>
    );
  return (
    <ProviderInstanceIcon
      driverKind={ProviderDriverKind.make("codex")}
      displayName={CLOUD_SPEECH_LABELS.openai}
      iconClassName="size-4"
    />
  );
}
