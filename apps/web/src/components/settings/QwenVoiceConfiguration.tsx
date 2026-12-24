import { hasFeatureFlag } from "@t3tools/client-runtime/state/server";
import {
  configuredSecretSources,
  secretRequestReference,
} from "@t3tools/client-runtime/secret-request";
import { getQwenSpeechConfig, setQwenSpeechConfig } from "@t3tools/client-runtime/voice-input";
import {
  AuthOrchestrationOperateScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
} from "@t3tools/contracts/auth";
import type { SecretProviderId } from "@t3tools/contracts/secretReference";
import {
  isSecretReference,
  type SettingsSecretValue,
} from "@t3tools/contracts/settingsSecretValue";
import {
  CloudSpeechApiKey,
  QWEN_SPEECH_DEFAULT_REGION,
  QWEN_SPEECH_LABEL,
  QWEN_SPEECH_PROVIDER_NAME,
  QwenSpeechWorkspaceId,
  type QwenSpeechRegion,
} from "@t3tools/contracts/speech";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT, useMessages, Var } from "gt-react";
import { useId, useState } from "react";

import { runEnvironmentSpeech } from "../../speech/runEnvironmentSpeech";
import { chooseAudioDestination, pendingCloudAudioChoice } from "../../speech/voiceConsent";
import type { EnvironmentPresentation } from "../../state/environments";
import { useEnvironmentScope, usePreparedConnection } from "../../state/session";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { useCloudRead } from "./CloudVoiceConfiguration";
import { SecretInput } from "./SecretInput";
import { SecretSourceSelect } from "./SecretSourceInput";

const isApiKey = Schema.is(CloudSpeechApiKey);
const isWorkspaceId = Schema.is(QwenSpeechWorkspaceId);

export function QwenVoiceConfiguration({
  environment,
  active,
  close,
}: {
  environment: Pick<EnvironmentPresentation, "environmentId" | "label" | "serverConfig">;
  active: boolean;
  close: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const id = environment.environmentId;
  const name = QWEN_SPEECH_LABEL;
  const company = QWEN_SPEECH_PROVIDER_NAME;
  const formId = useId();
  const prepared = Option.getOrNull(usePreparedConnection(id));
  const canUse = useEnvironmentScope(id, AuthOrchestrationOperateScope);
  const canManage = useEnvironmentScope(id, AuthSettingsWriteScope);
  const canUseReferences = useEnvironmentScope(id, AuthProvidersManageScope);
  const [configResult, refresh] = useCloudRead(canUse ? prepared : null, getQwenSpeechConfig);

  const [remove, setRemove] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const loaded = AsyncResult.isSuccess(configResult) ? configResult.value : null;
  const saved = loaded?.configured;
  const savedRegion: QwenSpeechRegion =
    loaded?.region ??
    environment.serverConfig?.settings?.qwenSpeechRegion ??
    QWEN_SPEECH_DEFAULT_REGION;
  const savedWorkspaceId: string | null =
    loaded !== null
      ? loaded.workspaceId
      : (environment.serverConfig?.settings?.qwenSpeechWorkspaceId ?? null);

  const [regionOverride, setRegionOverride] = useState<QwenSpeechRegion | null>(null);
  const [workspaceDraft, setWorkspaceDraft] = useState<string | null>(null);
  const region = regionOverride ?? savedRegion;
  const workspaceText = workspaceDraft ?? savedWorkspaceId ?? "";
  const trimmedWorkspace = workspaceText.trim();
  const workspaceValid = trimmedWorkspace === "" || isWorkspaceId(trimmedWorkspace);
  const normalizedWorkspace: QwenSpeechWorkspaceId | null =
    trimmedWorkspace === "" ? null : isWorkspaceId(trimmedWorkspace) ? trimmedWorkspace : null;
  const regionChanged = region !== savedRegion;
  const workspaceChanged = workspaceValid && normalizedWorkspace !== savedWorkspaceId;

  const existing = environment.serverConfig?.settings?.cloudSpeechCredentials?.qwen;
  const sources =
    canUseReferences &&
    hasFeatureFlag(environment.serverConfig, "secretProviders") &&
    environment.serverConfig?.secretReferences
      ? configuredSecretSources(environment.serverConfig.settings?.secretProviders ?? {}, messages)
      : [];
  const reference =
    isSecretReference(existing) && sources.some((s) => s.id === existing.provider)
      ? existing
      : null;
  const [sourceId, setSourceId] = useState<SecretProviderId | null>(reference?.provider ?? null);
  const [draft, setDraft] = useState(reference?.reference ?? "");
  const source = sources.find((s) => s.id === sourceId);
  const credential =
    sourceId !== null
      ? source && secretRequestReference(source, draft)
      : isApiKey(draft.trim())
        ? draft.trim()
        : undefined;
  const keyChanged =
    credential !== undefined &&
    !(
      isSecretReference(credential) &&
      reference?.provider === credential.provider &&
      reference.reference === credential.reference
    );
  const connected = canUse && prepared !== null;
  const editing = canManage && saved !== undefined && (active || !saved);
  const keyReady = draft.trim() ? credential !== undefined : Boolean(saved);
  const hasServerUpdate = keyChanged || regionChanged || workspaceChanged;
  const canSubmit = keyReady && workspaceValid && (!active || hasServerUpdate);

  const destination = () => ({ kind: "cloud-qwen" as const, environmentId: id });
  const enable = () => chooseAudioDestination(destination());

  const saveConfig = async (
    update: {
      readonly key?: SettingsSecretValue | null;
      readonly region?: QwenSpeechRegion;
      readonly workspaceId?: QwenSpeechWorkspaceId | null;
    },
    thenEnable: boolean,
  ) => {
    if (!connected || !canManage || busy) return;
    setError("");
    setBusy(true);
    try {
      const commit = thenEnable ? pendingCloudAudioChoice(destination()) : null;
      await runEnvironmentSpeech(setQwenSpeechConfig(prepared, update));
      refresh();
      commit?.();
      close();
    } catch {
      setError(gt`Couldn’t save this change. Check your connection and try again.`);
    }
    setBusy(false);
  };

  const submit = () => {
    if (!canSubmit || busy) return;
    if (hasServerUpdate) {
      return void saveConfig(
        {
          ...(keyChanged && credential !== undefined ? { key: credential } : {}),
          ...(regionChanged ? { region } : {}),
          ...(workspaceChanged ? { workspaceId: normalizedWorkspace } : {}),
        },
        !active,
      );
    }
    if (!active) enable();
    close();
  };

  const regionLabel = (value: QwenSpeechRegion) =>
    value === "ap-southeast-1" ? gt`Singapore (ap-southeast-1)` : gt`China (Beijing · cn-beijing)`;

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
    >
      <DialogPopup className="max-w-md" showCloseButton={!busy}>
        <DialogHeader>
          <DialogTitle>
            {remove
              ? gt`Remove the ${{ company }} key?`
              : active
                ? gt`Manage ${{ name }}`
                : gt`Use ${{ name }} for dictation?`}
          </DialogTitle>
          <DialogDescription>
            {remove
              ? gt`Everyone using ${{ name }} for dictation on ${{ environment: environment.label }} will lose access.`
              : active
                ? gt`Anyone with dictation access to ${{ environment: environment.label }} can use this API key.`
                : gt`While recording, ${{ environment: environment.label }} streams your audio and vocabulary hints, including project names, to ${{ name }} on ${{ company }} for live preview.`}
          </DialogDescription>
        </DialogHeader>
        {!remove && (
          <DialogPanel>
            {!connected ? (
              <p>
                <T>
                  Connect to <Var>{environment.label}</Var> with dictation access to continue.
                </T>
              </p>
            ) : AsyncResult.isFailure(configResult) && saved === undefined ? (
              <Button size="sm" variant="outline" onClick={refresh}>
                <T>Retry loading API key</T>
              </Button>
            ) : saved === undefined ? (
              <p role="status">
                <T>Checking for an API key…</T>
              </p>
            ) : editing ? (
              <form
                id={formId}
                className="grid gap-3"
                onSubmit={(event) => {
                  event.preventDefault();
                  submit();
                }}
              >
                <div className="grid gap-2">
                  <Label htmlFor="voice-qwen-key">{gt`API key`}</Label>
                  <div className="flex min-w-0 items-start gap-2">
                    {sources.length > 0 && (
                      <SecretSourceSelect
                        value={sourceId}
                        sources={sources}
                        label={gt`${{ company }} API key`}
                        disabled={busy}
                        onValueChange={(next) => {
                          setSourceId(next);
                          setDraft("");
                          setError("");
                        }}
                      />
                    )}
                    <div className="min-w-0 flex-1">
                      {sourceId !== null ? (
                        <Input
                          key={sourceId}
                          id="voice-qwen-key"
                          name="reference"
                          aria-label={gt`${{ company }} API key reference`}
                          autoFocus
                          placeholder={source?.referencePlaceholder}
                          value={draft}
                          disabled={busy}
                          autoComplete="off"
                          spellCheck={false}
                          onChange={(event) => setDraft(event.target.value)}
                        />
                      ) : (
                        <SecretInput
                          id="voice-qwen-key"
                          name="key"
                          aria-label={gt`${{ company }} API key`}
                          autoFocus
                          placeholder={gt`Enter DashScope API key`}
                          value={draft}
                          configured={saved === true}
                          disabled={busy}
                          maxLength={4096}
                          onChange={(event) => setDraft(event.target.value)}
                        />
                      )}
                    </div>
                  </div>
                  {draft.trim() && !credential ? (
                    <p className="text-sm text-muted-foreground">
                      {source?.invalidReferenceMessage ??
                        gt`Enter an API key, not a URL or secret reference.`}
                    </p>
                  ) : saved ? (
                    <p className="text-sm text-muted-foreground">
                      {gt`Leave blank to keep the saved key.`}
                    </p>
                  ) : (
                    <p className="text-xs text-muted-foreground">
                      <T>
                        Create a DashScope API key in Alibaba Cloud Model Studio (Bailian) with
                        access to Qwen Audio 3.1 ASR Flash.
                      </T>
                    </p>
                  )}
                </div>
                <div className="grid gap-2">
                  <Label htmlFor="voice-qwen-region">{gt`Region`}</Label>
                  <Select
                    value={region}
                    disabled={busy}
                    onValueChange={(value) => {
                      if (value === "cn-beijing" || value === "ap-southeast-1") {
                        setRegionOverride(value);
                      }
                    }}
                  >
                    <SelectTrigger id="voice-qwen-region" size="sm" aria-label={gt`Region`}>
                      <SelectValue>{regionLabel(region)}</SelectValue>
                    </SelectTrigger>
                    <SelectPopup align="start" alignItemWithTrigger={false}>
                      <SelectItem value="cn-beijing">{regionLabel("cn-beijing")}</SelectItem>
                      <SelectItem value="ap-southeast-1">
                        {regionLabel("ap-southeast-1")}
                      </SelectItem>
                    </SelectPopup>
                  </Select>
                </div>
                <div className="grid gap-2">
                  <Label htmlFor="voice-qwen-workspace">{gt`Workspace ID (optional)`}</Label>
                  <Input
                    id="voice-qwen-workspace"
                    name="workspaceId"
                    aria-label={gt`Workspace ID`}
                    placeholder={gt`Leave blank to use default DashScope endpoint`}
                    value={workspaceText}
                    disabled={busy}
                    autoComplete="off"
                    spellCheck={false}
                    maxLength={128}
                    onChange={(event) => setWorkspaceDraft(event.target.value)}
                  />
                  {!workspaceValid ? (
                    <p className="text-sm text-destructive">
                      {gt`Workspace ID may only contain letters, digits, and hyphens.`}
                    </p>
                  ) : (
                    <p className="text-xs text-muted-foreground">
                      <T>
                        Optional dedicated Model Studio workspace domain (uses{" "}
                        <code>dashscope.aliyuncs.com</code> when blank).
                      </T>
                    </p>
                  )}
                </div>
              </form>
            ) : !saved ? (
              <p>
                <T>
                  Ask an administrator on <Var>{environment.label}</Var> to add an API key.
                </T>
              </p>
            ) : (
              <p className="text-sm text-muted-foreground">
                <T>This choice applies only to this device. Choose Off to stop sharing.</T>
              </p>
            )}
          </DialogPanel>
        )}
        {error && (
          <p className="px-6 text-sm text-destructive" role="alert">
            {error}
          </p>
        )}
        <DialogFooter>
          {connected && canManage && saved && active && !remove && (
            <div className="sm:mr-auto">
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() => setRemove(true)}
              >
                <T>Remove key…</T>
              </Button>
            </div>
          )}
          <Button type="button" size="sm" variant="outline" disabled={busy} onClick={close}>
            <T>Cancel</T>
          </Button>
          {connected &&
            (remove ? (
              <Button
                type="button"
                size="sm"
                variant="destructive"
                disabled={busy}
                onClick={() => void saveConfig({ key: null }, false)}
              >
                <T>Remove key</T>
              </Button>
            ) : editing ? (
              <Button type="submit" form={formId} size="sm" disabled={busy || !canSubmit}>
                {active ? gt({ context: "verb" })`Save` : gt`Save and enable`}
              </Button>
            ) : saved && !active ? (
              <Button
                type="button"
                size="sm"
                onClick={() => {
                  enable();
                  close();
                }}
              >
                <T>
                  Use <Var>{name}</Var>
                </T>
              </Button>
            ) : null)}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
