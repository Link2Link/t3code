import type { ServerSettingsError } from "@t3tools/contracts/settings";
import { SettingsSecretValue, isSecretReference } from "@t3tools/contracts/settingsSecretValue";
import {
  CloudSpeechApiKey,
  QWEN_SPEECH_DEFAULT_REGION,
  QwenSpeechError,
  SPEECH_STREAM_MAX_CHUNK_BYTES,
  type QwenSpeechConfig,
  type QwenSpeechConfigUpdate,
  type QwenSpeechRegion,
  type QwenSpeechWorkspaceId,
  type SpeechAudioEncoding,
  type SpeechStreamText,
  type SpeechTranscriptionOptions,
} from "@t3tools/contracts/speech";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as Undici from "undici";

import { loadUndici } from "../outboundHttp.ts";
import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import * as ServerSettings from "../serverSettings.ts";
import { applySpeechAliases, speechRecognitionWords } from "./customWords.ts";
import {
  decodeStreamPcm16,
  joinUtteranceSegments,
  makeHandshakeCaptureDispatcher,
} from "./DoubaoSpeech.ts";
import { removeSpeechFillerWords } from "./fillerWords.ts";
import { SpeechInvalidAudioError, type SpeechStreamWire } from "./SpeechService.ts";

const isSpeechInvalidAudioError = Schema.is(SpeechInvalidAudioError);

export const QWEN_STREAM_MODEL = "qwen-audio-3.1-asr-flash-streaming";
export const QWEN_HTTP_MODEL = "qwen-audio-3.1-asr-flash";

// 200ms of 16kHz 16-bit mono PCM per binary WebSocket frame.
const QWEN_AUDIO_SEGMENT_BYTES = 16_000 * 2 * 0.2;
const HANDSHAKE_TIMEOUT_MS = 15_000;
const FINISH_TIMEOUT_MS = 15_000;
const MAX_HOTWORD_COUNT = 100;

const isApiKey = Schema.is(CloudSpeechApiKey);
const sameCredential = Schema.toEquivalence(SettingsSecretValue);

export const isQwenSpeechError = Schema.is(QwenSpeechError);

export interface QwenEndpoints {
  readonly streamUrl: string;
  readonly httpUrl: string;
}

export function resolveQwenEndpoints(
  region: QwenSpeechRegion,
  workspaceId: QwenSpeechWorkspaceId | null,
): QwenEndpoints {
  const host = workspaceId
    ? `${workspaceId}.${region}.maas.aliyuncs.com`
    : region === "ap-southeast-1"
      ? "dashscope-intl.aliyuncs.com"
      : "dashscope.aliyuncs.com";
  return {
    streamUrl: `wss://${host}/api-ws/v1/inference`,
    httpUrl: `https://${host}/api/v1/services/aigc/multimodal-generation/generation`,
  };
}

export interface QwenSpeechStream {
  readonly feed: (
    pcm: Uint8Array,
  ) => Effect.Effect<
    { readonly revision: number; readonly text: SpeechStreamText | null },
    QwenSpeechError | SpeechInvalidAudioError
  >;
  readonly finish: Effect.Effect<string, QwenSpeechError>;
}

function normalizeQwenLanguageHint(language: string): string | undefined {
  const trimmed = language.trim().toLowerCase();
  if (!trimmed || trimmed === "auto") return undefined;
  return trimmed.split(/[-_]/, 1)[0] || undefined;
}

function buildQwenHotwords(options: SpeechTranscriptionOptions): ReadonlyArray<string> {
  const words = speechRecognitionWords(
    options.speechHints,
    options.speechCustomWords.map(({ term }) => term),
  );
  const selected: string[] = [];
  for (const word of words) {
    const trimmed = word.trim();
    if (!trimmed) continue;
    if (selected.length >= MAX_HOTWORD_COUNT) break;
    selected.push(trimmed);
  }
  return selected;
}

function buildQwenRunTaskMessage(taskId: string, options: SpeechTranscriptionOptions) {
  const languageHint = normalizeQwenLanguageHint(options.speechLanguage);
  const hotwords = buildQwenHotwords(options);
  return {
    header: {
      action: "run-task",
      task_id: taskId,
      streaming: "duplex",
    },
    payload: {
      task_group: "audio",
      task: "asr",
      function: "recognition",
      model: QWEN_STREAM_MODEL,
      parameters: {
        format: "pcm",
        sample_rate: 16_000,
        heartbeat: true,
        max_sentence_silence: 800,
        ...(languageHint ? { language_hints: [languageHint] } : {}),
        ...(hotwords.length > 0 ? { hotwords: hotwords.map((text) => ({ text, weight: 4 })) } : {}),
      },
      input: {},
    },
  };
}

function encodeQwenJsonFrame(message: unknown): string {
  return JSON.stringify(message);
}

function buildQwenFinishTaskMessage(taskId: string) {
  return {
    header: {
      action: "finish-task",
      task_id: taskId,
      streaming: "duplex",
    },
    payload: {
      input: {},
    },
  };
}

interface QwenSentenceEntry {
  readonly text: string;
  readonly finalized: boolean;
}

export function applyQwenSentenceEvent(
  sentences: Map<number, QwenSentenceEntry>,
  payload: unknown,
): { readonly committed: string; readonly tentative: string; readonly fullText: string } | null {
  if (!payload || typeof payload !== "object") return null;
  const output = (payload as { readonly output?: unknown }).output;
  if (!output || typeof output !== "object") return null;
  const sentence = (output as { readonly sentence?: unknown }).sentence;
  if (!sentence || typeof sentence !== "object") return null;
  const {
    sentence_id: sentenceId,
    text,
    sentence_end: sentenceEnd,
    heartbeat,
  } = sentence as {
    readonly sentence_id?: unknown;
    readonly text?: unknown;
    readonly sentence_end?: unknown;
    readonly heartbeat?: unknown;
  };
  if (heartbeat === true || sentenceId === 0) return null;
  if (typeof text !== "string") return null;

  const key =
    typeof sentenceId === "number" && Number.isFinite(sentenceId) ? sentenceId : sentences.size + 1;
  sentences.set(key, { text, finalized: sentenceEnd === true });

  const committedParts: string[] = [];
  const tentativeParts: string[] = [];
  for (const entry of sentences.values()) {
    if (!entry.text) continue;
    if (entry.finalized) committedParts.push(entry.text);
    else tentativeParts.push(entry.text);
  }
  const committed = joinUtteranceSegments(committedParts);
  const tentative = joinUtteranceSegments(tentativeParts);
  const fullText = joinUtteranceSegments([committed, tentative]);
  return { committed, tentative, fullText };
}

function encodeWav16kMono(pcm16: Uint8Array): Uint8Array {
  const out = Buffer.allocUnsafe(44 + pcm16.byteLength);
  out.write("RIFF", 0, "ascii");
  out.writeUInt32LE(36 + pcm16.byteLength, 4);
  out.write("WAVE", 8, "ascii");
  out.write("fmt ", 12, "ascii");
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20);
  out.writeUInt16LE(1, 22);
  out.writeUInt32LE(16_000, 24);
  out.writeUInt32LE(32_000, 28);
  out.writeUInt16LE(2, 32);
  out.writeUInt16LE(16, 34);
  out.write("data", 36, "ascii");
  out.writeUInt32LE(pcm16.byteLength, 40);
  out.set(pcm16, 44);
  return out;
}

function extractQwenHttpTranscript(body: unknown): string | null {
  if (!body || typeof body !== "object") return null;
  const output = (body as { readonly output?: unknown }).output;
  if (!output || typeof output !== "object") return null;
  const choices = (output as { readonly choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) return null;
  const message = (choices[0] as { readonly message?: unknown })?.message;
  if (!message || typeof message !== "object") return null;
  const content = (message as { readonly content?: unknown }).content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts = content.flatMap((item) =>
      item &&
      typeof item === "object" &&
      typeof (item as { readonly text?: unknown }).text === "string"
        ? [(item as { readonly text: string }).text]
        : [],
    );
    return parts.join("");
  }
  return null;
}

function handshakeErrorReason(status: number | null): QwenSpeechError["reason"] {
  if (status === 401 || status === 402 || status === 403) return "rejected-key";
  if (status === 429) return "rate-limit";
  return "unavailable";
}

function dashScopeEventErrorReason(errorCode: unknown): QwenSpeechError["reason"] {
  if (typeof errorCode !== "string") return "unavailable";
  const code = errorCode.toLowerCase();
  if (
    code.includes("invalidapikey") ||
    code.includes("accessdenied") ||
    code.includes("unauthorized") ||
    code.includes("arrearage") ||
    code.includes("forbidden")
  ) {
    return "rejected-key";
  }
  if (code.includes("throttl") || code.includes("limit") || code.includes("quota")) {
    return "rate-limit";
  }
  return "unavailable";
}

function finalizeQwenText(text: string, options: SpeechTranscriptionOptions): string {
  const corrected = applySpeechAliases(text, options.speechCustomWords);
  return (
    options.speechRemoveFillerWords
      ? removeSpeechFillerWords(corrected, options.speechLanguage, options.speechCorrectionWord)
      : corrected
  ).trim();
}

function formatQwenPreviewText(
  preview: { readonly committed: string; readonly tentative: string },
  options: SpeechTranscriptionOptions,
): SpeechStreamText {
  const committed = applySpeechAliases(preview.committed, options.speechCustomWords);
  const tentative = applySpeechAliases(preview.tentative, options.speechCustomWords);
  if (
    committed &&
    tentative &&
    /[A-Za-z0-9.,!?;:]$/.test(committed) &&
    /^[A-Za-z0-9]/.test(tentative)
  ) {
    return { committed, tentative: ` ${tentative}` };
  }
  return { committed, tentative };
}

function parseJsonTextMessage(data: unknown): {
  readonly header?: { readonly event?: unknown; readonly error_code?: unknown };
  readonly payload?: unknown;
} | null {
  if (typeof data !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(data);
    if (!parsed || typeof parsed !== "object") return null;
    return parsed as {
      readonly header?: { readonly event?: unknown; readonly error_code?: unknown };
      readonly payload?: unknown;
    };
  } catch {
    return null;
  }
}

function openQwenWebSocket(url: string, apiKey: string): Promise<Undici.WebSocket> {
  const undici = loadUndici();
  let handshakeStatus: number | null = null;
  const dispatcher = makeHandshakeCaptureDispatcher(undici, (status) => {
    handshakeStatus = status;
  });
  return new Promise((resolve, reject) => {
    const ws = new undici.WebSocket(url, {
      headers: {
        Authorization: `Bearer ${apiKey}`,
      },
      dispatcher,
    });
    ws.binaryType = "arraybuffer";
    let settled = false;
    // oxlint-disable-next-line effecttsgo/global-timers -- imperative WebSocket handshake deadline is cleared on settle.
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      ws.close();
      reject(new QwenSpeechError({ reason: "unavailable" }));
    }, HANDSHAKE_TIMEOUT_MS);
    const cleanup = () => {
      clearTimeout(timer);
      ws.removeEventListener("open", onOpen);
      ws.removeEventListener("error", onError);
      ws.removeEventListener("close", onClose);
    };
    const onOpen = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(ws);
    };
    const onError = (event: Event) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(
        new QwenSpeechError({
          reason: handshakeErrorReason(handshakeStatus),
          cause: (event as { readonly error?: unknown }).error ?? event,
        }),
      );
    };
    const onClose = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new QwenSpeechError({ reason: handshakeErrorReason(handshakeStatus) }));
    };
    ws.addEventListener("open", onOpen);
    ws.addEventListener("error", onError);
    ws.addEventListener("close", onClose);
  });
}

function waitForTaskStarted(ws: Undici.WebSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    // oxlint-disable-next-line effecttsgo/global-timers -- imperative task-started deadline is cleared on settle.
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new QwenSpeechError({ reason: "unavailable" }));
    }, HANDSHAKE_TIMEOUT_MS);
    const cleanup = () => {
      clearTimeout(timer);
      ws.removeEventListener("message", onMessage);
      ws.removeEventListener("error", onError);
      ws.removeEventListener("close", onClose);
    };
    const onMessage = (event: Event) => {
      if (settled) return;
      const message = parseJsonTextMessage((event as { readonly data?: unknown }).data);
      if (!message) return;
      const kind = message.header?.event;
      if (kind === "task-started") {
        settled = true;
        cleanup();
        resolve();
      } else if (kind === "task-failed") {
        settled = true;
        cleanup();
        reject(
          new QwenSpeechError({
            reason: dashScopeEventErrorReason(message.header?.error_code),
            cause: message,
          }),
        );
      }
    };
    const onError = (event: Event) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(
        new QwenSpeechError({
          reason: "unavailable",
          cause: (event as { readonly error?: unknown }).error ?? event,
        }),
      );
    };
    const onClose = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new QwenSpeechError({ reason: "unavailable" }));
    };
    ws.addEventListener("message", onMessage);
    ws.addEventListener("error", onError);
    ws.addEventListener("close", onClose);
  });
}

export class QwenSpeech extends Context.Service<
  QwenSpeech,
  {
    readonly config: Effect.Effect<QwenSpeechConfig, ServerSettingsError>;
    readonly setConfig: (
      update: QwenSpeechConfigUpdate,
    ) => Effect.Effect<void, ServerSettingsError>;
    readonly startStream: (
      options: SpeechTranscriptionOptions,
      wire?: SpeechStreamWire,
    ) => Effect.Effect<QwenSpeechStream, QwenSpeechError | ServerSettingsError, Scope.Scope>;
    readonly transcribe: (
      pcm: Uint8Array,
      options: SpeechTranscriptionOptions,
      encoding?: SpeechAudioEncoding,
    ) => Effect.Effect<string, QwenSpeechError | SpeechInvalidAudioError | ServerSettingsError>;
  }
>()("t3/speech/QwenSpeech") {}

export const makeQwenSpeechLayer = (overrideEndpoints?: QwenEndpoints) =>
  Layer.effect(
    QwenSpeech,
    Effect.gen(function* () {
      const settings = yield* ServerSettings.ServerSettingsService;
      const resolver = yield* SecretResolver.SecretResolver;
      const http = yield* HttpClient.HttpClient;
      const secureRandom = yield* SecureRandom.SecureRandom;
      const nextTaskId = secureRandom
        .uuidV4()
        .pipe(Effect.mapError((cause) => new QwenSpeechError({ reason: "unavailable", cause })));

      const readConfig = settings.getSettings.pipe(
        Effect.map((current): QwenSpeechConfig => ({
          configured: Boolean(current.cloudSpeechCredentials.qwen),
          region: current.qwenSpeechRegion ?? QWEN_SPEECH_DEFAULT_REGION,
          workspaceId: current.qwenSpeechWorkspaceId ?? null,
        })),
      );

      const resolveCredential = Effect.fn("QwenSpeech.resolveCredential")(function* () {
        const current = yield* settings.getSettings;
        const source = current.cloudSpeechCredentials.qwen;
        const region = current.qwenSpeechRegion ?? QWEN_SPEECH_DEFAULT_REGION;
        const workspaceId = current.qwenSpeechWorkspaceId ?? null;
        if (!source) return yield* new QwenSpeechError({ reason: "missing-key" });
        if (isSecretReference(source)) yield* resolver.invalidate([source]);
        const key = yield* requireSettingsSecret(resolver, source).pipe(
          Effect.mapError((cause) => new QwenSpeechError({ reason: "unreadable-key", cause })),
        );
        if (!isApiKey(key)) return yield* new QwenSpeechError({ reason: "unreadable-key" });
        const latest = yield* settings.getSettings;
        const latestSource = latest.cloudSpeechCredentials.qwen;
        if (!latestSource || !sameCredential(source, latestSource)) {
          return yield* new QwenSpeechError({
            reason: latestSource ? "key-changed" : "missing-key",
          });
        }
        return {
          key,
          endpoints: overrideEndpoints ?? resolveQwenEndpoints(region, workspaceId),
        };
      });

      const setConfig = Effect.fn("QwenSpeech.setConfig")(function* (
        update: QwenSpeechConfigUpdate,
      ) {
        const patch: {
          cloudSpeechCredentials?: { qwen: SettingsSecretValue };
          qwenSpeechRegion?: QwenSpeechRegion;
          qwenSpeechWorkspaceId?: QwenSpeechWorkspaceId | null;
        } = {};
        if (update.key !== undefined) {
          patch.cloudSpeechCredentials = {
            qwen:
              update.key === null
                ? ""
                : Redacted.isRedacted(update.key)
                  ? Redacted.value(update.key)
                  : update.key,
          };
        }
        if (update.region !== undefined) patch.qwenSpeechRegion = update.region;
        if (update.workspaceId !== undefined) patch.qwenSpeechWorkspaceId = update.workspaceId;
        if (
          patch.cloudSpeechCredentials === undefined &&
          patch.qwenSpeechRegion === undefined &&
          patch.qwenSpeechWorkspaceId === undefined
        ) {
          return;
        }
        yield* settings.updateSettings(patch);
      });

      const startStream = Effect.fn("QwenSpeech.startStream")(function* (
        options: SpeechTranscriptionOptions,
        wire?: SpeechStreamWire,
      ) {
        const audioEncoding = wire?.audioEncoding ?? "float32";
        const partialText = wire?.partialText ?? true;
        const { key, endpoints } = yield* resolveCredential();
        const taskId = yield* nextTaskId;
        const ws = yield* Effect.tryPromise({
          try: () => openQwenWebSocket(endpoints.streamUrl, key),
          catch: (cause) =>
            isQwenSpeechError(cause)
              ? cause
              : new QwenSpeechError({ reason: "unavailable", cause }),
        });

        let finishSent = false;
        let closed = false;
        let finished = false;
        let revision = 0;
        let dirty = false;
        const sentences = new Map<number, QwenSentenceEntry>();
        let latestPreview: SpeechStreamText = { committed: "", tentative: "" };
        let lastFullText = "";
        let terminalError: QwenSpeechError | null = null;
        const finalResult = Promise.withResolvers<string>();
        void finalResult.promise.catch(() => undefined);

        const sendFinishTask = () => {
          if (finishSent || ws.readyState !== ws.OPEN) return;
          finishSent = true;
          try {
            ws.send(encodeQwenJsonFrame(buildQwenFinishTaskMessage(taskId)));
          } catch {
            // Best-effort finish-task on teardown.
          }
        };

        let detachListeners = () => {};
        const closeSocket = () => {
          closed = true;
          detachListeners();
          sendFinishTask();
          if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) {
            try {
              ws.close(1000);
            } catch {
              // Socket may already be closing.
            }
          }
        };

        yield* Effect.addFinalizer(() => Effect.sync(closeSocket));

        yield* Effect.tryPromise({
          try: async () => {
            const started = waitForTaskStarted(ws);
            ws.send(encodeQwenJsonFrame(buildQwenRunTaskMessage(taskId, options)));
            await started;
          },
          catch: (cause) =>
            isQwenSpeechError(cause)
              ? cause
              : new QwenSpeechError({ reason: "unavailable", cause }),
        });

        const failStream = (error: QwenSpeechError) => {
          if (!terminalError) terminalError = error;
          finalResult.reject(error);
        };

        const onMessage = (event: Event) => {
          const message = parseJsonTextMessage((event as { readonly data?: unknown }).data);
          if (!message) return;
          const kind = message.header?.event;
          if (kind === "result-generated") {
            const updated = applyQwenSentenceEvent(sentences, message.payload);
            if (updated) {
              const formatted = formatQwenPreviewText(updated, options);
              if (
                formatted.committed !== latestPreview.committed ||
                formatted.tentative !== latestPreview.tentative
              ) {
                latestPreview = formatted;
                revision += 1;
                dirty = true;
              }
              if (updated.fullText) lastFullText = updated.fullText;
            }
            return;
          }
          if (kind === "task-finished") {
            finalResult.resolve(finalizeQwenText(lastFullText, options));
            return;
          }
          if (kind === "task-failed") {
            failStream(
              new QwenSpeechError({
                reason: dashScopeEventErrorReason(message.header?.error_code),
                cause: message,
              }),
            );
          }
        };

        const onError = (event: Event) => {
          failStream(
            new QwenSpeechError({
              reason: "unavailable",
              cause: (event as { readonly error?: unknown }).error ?? event,
            }),
          );
        };

        const onClose = (event: Event) => {
          const code = (event as { readonly code?: number }).code;
          if (finishSent && code === 1000) {
            finalResult.resolve(finalizeQwenText(lastFullText, options));
            return;
          }
          if (!closed) {
            failStream(new QwenSpeechError({ reason: "unavailable" }));
          }
        };

        ws.addEventListener("message", onMessage);
        ws.addEventListener("error", onError);
        ws.addEventListener("close", onClose);
        detachListeners = () => {
          ws.removeEventListener("message", onMessage);
          ws.removeEventListener("error", onError);
          ws.removeEventListener("close", onClose);
        };

        return {
          // Untraced: runs per audio chunk inside the streaming session span.
          feed: Effect.fnUntraced(function* (bytes: Uint8Array) {
            if (bytes.byteLength > SPEECH_STREAM_MAX_CHUNK_BYTES) {
              return yield* new SpeechInvalidAudioError({
                byteLength: bytes.byteLength,
                message: "Speech stream audio limit exceeded.",
              });
            }
            const pcm16 = yield* Effect.try({
              try: () => decodeStreamPcm16(bytes, audioEncoding),
              catch: (cause) =>
                isSpeechInvalidAudioError(cause)
                  ? cause
                  : new SpeechInvalidAudioError({
                      byteLength: bytes.byteLength,
                      message: "Invalid PCM audio.",
                    }),
            });
            if (terminalError) return yield* terminalError;
            if (finished || closed || ws.readyState !== ws.OPEN) {
              return yield* new QwenSpeechError({ reason: "unavailable" });
            }
            yield* Effect.try({
              try: () => {
                for (
                  let offset = 0;
                  offset < pcm16.byteLength;
                  offset += QWEN_AUDIO_SEGMENT_BYTES
                ) {
                  ws.send(
                    pcm16.subarray(
                      offset,
                      Math.min(pcm16.byteLength, offset + QWEN_AUDIO_SEGMENT_BYTES),
                    ),
                  );
                }
              },
              catch: (cause) => new QwenSpeechError({ reason: "unavailable", cause }),
            });
            const text = partialText && dirty ? latestPreview : null;
            dirty = false;
            return { revision, text };
          }),
          finish: Effect.gen(function* () {
            if (terminalError) return yield* terminalError;
            if (finished) return finalizeQwenText(lastFullText, options);
            finished = true;
            sendFinishTask();
            return yield* Effect.tryPromise({
              try: () =>
                new Promise<string>((resolve, reject) => {
                  // oxlint-disable-next-line effecttsgo/global-timers -- imperative finalize deadline is cleared on settle.
                  const timer = setTimeout(() => {
                    reject(new QwenSpeechError({ reason: "unavailable" }));
                  }, FINISH_TIMEOUT_MS);
                  void finalResult.promise.then(
                    (value) => {
                      clearTimeout(timer);
                      resolve(value);
                    },
                    (error) => {
                      clearTimeout(timer);
                      reject(error);
                    },
                  );
                }),
              catch: (cause) =>
                isQwenSpeechError(cause)
                  ? cause
                  : new QwenSpeechError({ reason: "unavailable", cause }),
            }).pipe(Effect.ensuring(Effect.sync(closeSocket)));
          }).pipe(Effect.withSpan("QwenSpeech.finishStream")),
        } satisfies QwenSpeechStream;
      });

      const transcribe = Effect.fn("QwenSpeech.transcribe")(
        function* (
          pcm: Uint8Array,
          options: SpeechTranscriptionOptions,
          encoding: SpeechAudioEncoding = "float32",
        ) {
          const { key, endpoints } = yield* resolveCredential();
          const pcm16 = yield* Effect.try({
            try: () => decodeStreamPcm16(pcm, encoding),
            catch: () =>
              new SpeechInvalidAudioError({
                byteLength: pcm.byteLength,
                message: "Invalid PCM audio.",
              }),
          });
          if (pcm16.byteLength === 0) return "";
          const wav = encodeWav16kMono(pcm16);
          const dataUri = `data:audio/wav;base64,${Buffer.from(wav).toString("base64")}`;
          const hotwords = buildQwenHotwords(options);
          const language = normalizeQwenLanguageHint(options.speechLanguage);
          const messages = [
            ...(hotwords.length > 0
              ? [{ role: "system", content: [{ text: hotwords.join(", ") }] }]
              : []),
            {
              role: "user",
              content: [{ audio: dataUri }],
            },
          ];
          const request = HttpClientRequest.post(endpoints.httpUrl).pipe(
            HttpClientRequest.bearerToken(Redacted.make(key)),
            HttpClientRequest.setHeader("X-DashScope-SSE", "disable"),
            HttpClientRequest.bodyJsonUnsafe({
              model: QWEN_HTTP_MODEL,
              input: { messages },
              parameters: {
                asr_options: {
                  enable_itn: true,
                  ...(language ? { language } : {}),
                },
              },
            }),
          );
          const unavailable = (cause?: unknown) =>
            new QwenSpeechError({ reason: "unavailable", cause });
          const response = yield* http
            .execute(request)
            .pipe(
              Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
              Effect.provideService(HttpClient.TracerPropagationEnabled, false),
              Effect.mapError(unavailable),
            );
          if (response.status < 200 || response.status >= 300) {
            return yield* new QwenSpeechError({
              reason: handshakeErrorReason(response.status),
            });
          }
          const body = yield* response.json.pipe(Effect.mapError(unavailable));
          const text = extractQwenHttpTranscript(body);
          if (text === null) return yield* unavailable(body);
          return finalizeQwenText(text, options);
        },
        (effect) =>
          effect.pipe(
            Effect.timeoutOrElse({
              duration: "2 minutes",
              orElse: () => Effect.fail(new QwenSpeechError({ reason: "unavailable" })),
            }),
          ),
      );

      return QwenSpeech.of({
        config: readConfig,
        setConfig,
        startStream,
        transcribe,
      });
    }),
  );

export const layer = makeQwenSpeechLayer();
