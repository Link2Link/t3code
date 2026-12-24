import type { ServerSettingsError } from "@t3tools/contracts/settings";
import { SettingsSecretValue, isSecretReference } from "@t3tools/contracts/settingsSecretValue";
import {
  CloudSpeechApiKey,
  DOUBAO_SPEECH_DEFAULT_RESOURCE_ID,
  DoubaoSpeechError,
  SPEECH_STREAM_MAX_CHUNK_BYTES,
  type DoubaoSpeechConfig,
  type DoubaoSpeechConfigUpdate,
  type DoubaoSpeechResourceId,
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
import * as NodeZlib from "node:zlib";
import type * as Undici from "undici";

import { loadUndici } from "../outboundHttp.ts";
import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import * as ServerSettings from "../serverSettings.ts";
import { applySpeechAliases, speechRecognitionWords } from "./customWords.ts";
import { removeSpeechFillerWords } from "./fillerWords.ts";
import {
  decodeSpeechPcm,
  SpeechInvalidAudioError,
  type SpeechStreamWire,
} from "./SpeechService.ts";

const DOUBAO_STREAM_ENDPOINT = "wss://openspeech.bytedance.com/api/v3/sauc/bigmodel_async";
const DOUBAO_NOSTREAM_ENDPOINT = "wss://openspeech.bytedance.com/api/v3/sauc/bigmodel_nostream";

const PROTOCOL_VERSION_V1 = 0b0001;
const HEADER_SIZE_WORDS = 0b0001;
const MESSAGE_TYPE_CLIENT_FULL_REQUEST = 0b0001;
const MESSAGE_TYPE_CLIENT_AUDIO_ONLY = 0b0010;
const MESSAGE_TYPE_SERVER_FULL_RESPONSE = 0b1001;
const MESSAGE_TYPE_SERVER_ERROR_RESPONSE = 0b1111;
const FLAG_POS_SEQUENCE = 0b0001;
const FLAG_NEG_WITH_SEQUENCE = 0b0011;
const SERIALIZATION_JSON = 0b0001;
const COMPRESSION_GZIP = 0b0001;

// 200ms of 16kHz 16-bit mono PCM (official recommended packet size for SAUC v3).
const DOUBAO_AUDIO_SEGMENT_BYTES = 16_000 * 2 * 0.2;
const MAX_GUNZIP_BYTES = 4 * 1024 * 1024;
const HANDSHAKE_TIMEOUT_MS = 15_000;
const FINISH_TIMEOUT_MS = 15_000;
const NOSTREAM_TIMEOUT_MS = 120_000;
const MAX_HOTWORD_CHARS = 160;
const MAX_HOTWORD_COUNT = 32;
const EMPTY_BYTES = new Uint8Array(0);

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
const isApiKey = Schema.is(CloudSpeechApiKey);
const sameCredential = Schema.toEquivalence(SettingsSecretValue);

export const isDoubaoSpeechError = Schema.is(DoubaoSpeechError);

export interface DoubaoEndpoints {
  readonly streamUrl: string;
  readonly noStreamUrl: string;
}

const DEFAULT_ENDPOINTS: DoubaoEndpoints = {
  streamUrl: DOUBAO_STREAM_ENDPOINT,
  noStreamUrl: DOUBAO_NOSTREAM_ENDPOINT,
};

export interface DoubaoServerResponse {
  readonly code: number;
  readonly event: number;
  readonly isLastPackage: boolean;
  readonly payloadSequence: number;
  readonly payloadSize: number;
  readonly payloadMsg: unknown;
}

export interface DoubaoSpeechStream {
  readonly feed: (
    pcm: Uint8Array,
  ) => Effect.Effect<
    { readonly revision: number; readonly text: SpeechStreamText | null },
    DoubaoSpeechError | SpeechInvalidAudioError
  >;
  readonly finish: Effect.Effect<string, DoubaoSpeechError>;
}

/** Converts 16kHz mono Float32 PCM (`[-1, 1]`) to signed 16-bit little-endian PCM. */
function float32ToInt16Pcm(samples: Float32Array): Uint8Array {
  const out = Buffer.allocUnsafe(samples.length * 2);
  for (let i = 0; i < samples.length; i++) {
    const sample = Math.max(-1, Math.min(1, samples[i]!));
    out.writeInt16LE(Math.round(sample * (sample < 0 ? 32768 : 32767)), i * 2);
  }
  return out;
}

const isSpeechInvalidAudioError = Schema.is(SpeechInvalidAudioError);

/** Validates a stream audio chunk and returns signed 16-bit little-endian PCM. */
export function decodeStreamPcm16(
  bytes: Uint8Array,
  audioEncoding: SpeechAudioEncoding = "float32",
): Uint8Array {
  if (audioEncoding === "pcm16") {
    if (bytes.byteLength === 0 || bytes.byteLength % Int16Array.BYTES_PER_ELEMENT !== 0) {
      throw new SpeechInvalidAudioError({
        byteLength: bytes.byteLength,
        message: "audio must be 16 kHz mono PCM16",
      });
    }
    return bytes;
  }
  return float32ToInt16Pcm(decodeSpeechPcm(bytes));
}

function buildDoubaoFrame(
  messageType: number,
  flags: number,
  seq: number,
  rawPayload: Uint8Array,
): Uint8Array {
  const compressed = NodeZlib.gzipSync(rawPayload);
  const frame = Buffer.allocUnsafe(12 + compressed.byteLength);
  frame[0] = (PROTOCOL_VERSION_V1 << 4) | HEADER_SIZE_WORDS;
  frame[1] = (messageType << 4) | flags;
  frame[2] = (SERIALIZATION_JSON << 4) | COMPRESSION_GZIP;
  frame[3] = 0x00;
  frame.writeInt32BE(seq, 4);
  frame.writeUInt32BE(compressed.byteLength, 8);
  compressed.copy(frame, 12);
  return frame;
}

export function encodeDoubaoFullClientRequest(seq: number, payload: unknown): Uint8Array {
  return buildDoubaoFrame(
    MESSAGE_TYPE_CLIENT_FULL_REQUEST,
    FLAG_POS_SEQUENCE,
    seq,
    textEncoder.encode(JSON.stringify(payload)),
  );
}

export function encodeDoubaoAudioOnlyRequest(
  seq: number,
  pcmSegment: Uint8Array,
  isLast: boolean,
): Uint8Array {
  return buildDoubaoFrame(
    MESSAGE_TYPE_CLIENT_AUDIO_ONLY,
    isLast ? FLAG_NEG_WITH_SEQUENCE : FLAG_POS_SEQUENCE,
    isLast ? -seq : seq,
    pcmSegment,
  );
}

function parseDoubaoServerResponse(raw: Uint8Array): DoubaoServerResponse {
  if (raw.byteLength < 4) throw new Error("Doubao response frame is truncated.");
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const headerBytes = (raw[0]! & 0x0f) * 4;
  if (headerBytes < 4 || headerBytes > raw.byteLength) {
    throw new Error("Doubao response header length is invalid.");
  }
  const messageType = raw[1]! >> 4;
  const flags = raw[1]! & 0x0f;
  const serialization = raw[2]! >> 4;
  const compression = raw[2]! & 0x0f;

  let offset = headerBytes;
  let payloadSequence = 0;
  let event = 0;
  let code = 0;
  let payloadSize = 0;

  if (flags & 0x01) {
    if (offset + 4 > raw.byteLength) throw new Error("Missing sequence in Doubao response.");
    payloadSequence = view.getInt32(offset, false);
    offset += 4;
  }
  const isLastPackage = (flags & 0x02) !== 0;
  if (flags & 0x04) {
    if (offset + 4 > raw.byteLength) throw new Error("Missing event in Doubao response.");
    event = view.getInt32(offset, false);
    offset += 4;
  }

  if (messageType === MESSAGE_TYPE_SERVER_FULL_RESPONSE) {
    if (offset + 4 > raw.byteLength) throw new Error("Missing payload size in Doubao response.");
    payloadSize = view.getUint32(offset, false);
    offset += 4;
  } else if (messageType === MESSAGE_TYPE_SERVER_ERROR_RESPONSE) {
    if (offset + 8 > raw.byteLength) throw new Error("Missing error header in Doubao response.");
    code = view.getInt32(offset, false);
    payloadSize = view.getUint32(offset + 4, false);
    offset += 8;
  }

  const end = Math.min(raw.byteLength, offset + payloadSize);
  let body = raw.subarray(offset, end);
  let payloadMsg: unknown = null;

  if (body.byteLength > 0) {
    if (compression === COMPRESSION_GZIP) {
      body = NodeZlib.gunzipSync(body, { maxOutputLength: MAX_GUNZIP_BYTES });
    }
    const decoded = textDecoder.decode(body);
    if (serialization === SERIALIZATION_JSON) {
      payloadMsg = JSON.parse(decoded);
    } else if (messageType === MESSAGE_TYPE_SERVER_ERROR_RESPONSE) {
      payloadMsg = decoded;
    }
  }

  return {
    code,
    event,
    isLastPackage,
    payloadSequence,
    payloadSize,
    payloadMsg,
  };
}

function resolveDoubaoZhVariant(language: string): "traditional" | "tw" | "hk" | undefined {
  const normalized = language.trim().toLowerCase();
  if (normalized === "zh-tw" || normalized === "zh-hant-tw") return "tw";
  if (normalized === "zh-hk" || normalized === "zh-hant-hk") return "hk";
  if (normalized === "zh-hant") return "traditional";
  return undefined;
}

function buildDoubaoHotwords(options: SpeechTranscriptionOptions): ReadonlyArray<string> {
  const words = speechRecognitionWords(
    options.speechHints,
    options.speechCustomWords.map(({ term }) => term),
  );
  // Volcengine caps corpus.context + hotwords at 100 tokens; keep a conservative budget so priority hints stay intact.
  const selected: string[] = [];
  let chars = 0;
  for (const word of words) {
    const trimmed = word.trim();
    if (!trimmed) continue;
    if (selected.length >= MAX_HOTWORD_COUNT || chars + trimmed.length > MAX_HOTWORD_CHARS) break;
    selected.push(trimmed);
    chars += trimmed.length;
  }
  return selected;
}

export function buildDoubaoFullClientRequestPayload(
  options: SpeechTranscriptionOptions,
  mode: "stream" | "nostream",
) {
  const hotwords = buildDoubaoHotwords(options);
  const zhVariant = resolveDoubaoZhVariant(options.speechLanguage);
  return {
    user: { uid: "t3code" },
    audio: {
      format: "pcm",
      codec: "raw",
      rate: 16_000,
      bits: 16,
      channel: 1,
    },
    request: {
      model_name: "bigmodel",
      enable_itn: true,
      enable_punc: true,
      enable_ddc: options.speechRemoveFillerWords && !options.speechCorrectionWord,
      show_utterances: true,
      result_type: "full",
      ...(mode === "stream"
        ? {
            enable_nonstream: true,
            end_window_size: 800,
            force_to_speech_time: 1_000,
          }
        : {}),
      ...(zhVariant ? { output_zh_variant: zhVariant } : {}),
      ...(hotwords.length > 0
        ? {
            corpus: {
              context: JSON.stringify({
                hotwords: hotwords.map((word) => ({ word })),
              }),
            },
          }
        : {}),
    },
  };
}

export function joinUtteranceSegments(segments: ReadonlyArray<string>): string {
  let result = "";
  for (const part of segments) {
    if (!part) continue;
    if (result && /[A-Za-z0-9.,!?;:]$/.test(result) && /^[A-Za-z0-9]/.test(part)) {
      result += ` ${part}`;
    } else {
      result += part;
    }
  }
  return result;
}

interface ExtractedDoubaoTranscript {
  readonly committed: string;
  readonly tentative: string;
  readonly fullText: string;
}

export function extractDoubaoPreview(
  payloadMsg: unknown,
  isLastPackage: boolean,
): ExtractedDoubaoTranscript | null {
  if (!payloadMsg || typeof payloadMsg !== "object") return null;
  const result = (payloadMsg as { readonly result?: unknown }).result;
  if (!result || typeof result !== "object") return null;
  const { text, utterances } = result as {
    readonly text?: unknown;
    readonly utterances?: unknown;
  };
  const fallbackText = typeof text === "string" ? text : "";
  if (Array.isArray(utterances) && utterances.length > 0) {
    const committedParts: string[] = [];
    const tentativeParts: string[] = [];
    for (const item of utterances) {
      if (!item || typeof item !== "object") continue;
      const utterance = item as { readonly text?: unknown; readonly definite?: unknown };
      if (typeof utterance.text !== "string" || !utterance.text) continue;
      if (utterance.definite === true || isLastPackage) {
        committedParts.push(utterance.text);
      } else {
        tentativeParts.push(utterance.text);
      }
    }
    const committed = joinUtteranceSegments(committedParts);
    const tentative = joinUtteranceSegments(tentativeParts);
    const fullText = fallbackText || joinUtteranceSegments([committed, tentative]);
    return { committed, tentative, fullText };
  }
  if (typeof text === "string") {
    return isLastPackage
      ? { committed: text, tentative: "", fullText: text }
      : { committed: "", tentative: text, fullText: text };
  }
  return null;
}

function handshakeErrorReason(status: number | null): DoubaoSpeechError["reason"] {
  if (status === 401 || status === 402 || status === 403) return "rejected-key";
  if (status === 429) return "rate-limit";
  return "unavailable";
}

function serverCodeErrorReason(code: number): DoubaoSpeechError["reason"] {
  if (code === 45000010 || code === 45000011 || code === 45000029 || code === 45000030) {
    return "rejected-key";
  }
  if (code === 45000292 || code === 55000031) {
    return "rate-limit";
  }
  return "unavailable";
}

function isEmptyAudioCode(code: number): boolean {
  return code === 20000003 || code === 45000002;
}

function finalizeDoubaoText(text: string, options: SpeechTranscriptionOptions): string {
  const corrected = applySpeechAliases(text, options.speechCustomWords);
  return (
    options.speechRemoveFillerWords
      ? removeSpeechFillerWords(corrected, options.speechLanguage, options.speechCorrectionWord)
      : corrected
  ).trim();
}

function formatDoubaoPreviewText(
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

function toUint8Array(data: unknown): Uint8Array | null {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return null;
}

/** Wraps undici's global dispatcher to record non-101 handshake HTTP status codes for auth diagnostics. */
export function makeHandshakeCaptureDispatcher(
  undici: typeof Undici,
  onStatus: (status: number) => void,
): Undici.Dispatcher {
  const base = undici.getGlobalDispatcher();
  return base.compose((dispatch) => (opts, handler) => {
    const raw = handler as unknown as Record<string, unknown>;
    const wrapped = Object.create(handler) as Record<string, unknown>;
    if (typeof raw.onResponseStart === "function") {
      const original = raw.onResponseStart as (...args: unknown[]) => unknown;
      wrapped.onResponseStart = function (
        controller: unknown,
        status: number,
        headers: unknown,
        statusText: unknown,
      ) {
        onStatus(status);
        return original.call(handler, controller, status, headers, statusText);
      };
    }
    if (typeof raw.onHeaders === "function") {
      const original = raw.onHeaders as (...args: unknown[]) => unknown;
      wrapped.onHeaders = function (
        status: number,
        headers: unknown,
        resume: unknown,
        statusText: unknown,
      ) {
        onStatus(status);
        return original.call(handler, status, headers, resume, statusText);
      };
    }
    return dispatch(opts, wrapped as unknown as Undici.Dispatcher.DispatchHandler);
  });
}

function openDoubaoWebSocket(
  url: string,
  apiKey: string,
  resourceId: DoubaoSpeechResourceId,
  requestId: string,
): Promise<{ readonly ws: Undici.WebSocket; readonly requestId: string }> {
  const undici = loadUndici();
  let handshakeStatus: number | null = null;
  const dispatcher = makeHandshakeCaptureDispatcher(undici, (status) => {
    handshakeStatus = status;
  });
  return new Promise((resolve, reject) => {
    const ws = new undici.WebSocket(url, {
      headers: {
        "X-Api-Key": apiKey,
        "X-Api-Resource-Id": resourceId,
        "X-Api-Request-Id": requestId,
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
      reject(new DoubaoSpeechError({ reason: "unavailable" }));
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
      resolve({ ws, requestId });
    };
    const onError = (event: Event) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(
        new DoubaoSpeechError({
          reason: handshakeErrorReason(handshakeStatus),
          cause: (event as { readonly error?: unknown }).error ?? event,
        }),
      );
    };
    const onClose = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new DoubaoSpeechError({ reason: handshakeErrorReason(handshakeStatus) }));
    };
    ws.addEventListener("open", onOpen);
    ws.addEventListener("error", onError);
    ws.addEventListener("close", onClose);
  });
}

async function waitForInitAck(ws: Undici.WebSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    // oxlint-disable-next-line effecttsgo/global-timers -- imperative WebSocket init-ack deadline is cleared on settle.
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new DoubaoSpeechError({ reason: "unavailable" }));
    }, HANDSHAKE_TIMEOUT_MS);
    const cleanup = () => {
      clearTimeout(timer);
      ws.removeEventListener("message", onMessage);
      ws.removeEventListener("error", onError);
      ws.removeEventListener("close", onClose);
    };
    const onMessage = (event: Event) => {
      if (settled) return;
      const bytes = toUint8Array((event as { readonly data?: unknown }).data);
      if (!bytes) return;
      settled = true;
      cleanup();
      try {
        const response = parseDoubaoServerResponse(bytes);
        if (response.code !== 0) {
          reject(
            new DoubaoSpeechError({
              reason: serverCodeErrorReason(response.code),
              cause: response,
            }),
          );
          return;
        }
        resolve();
      } catch (cause) {
        reject(new DoubaoSpeechError({ reason: "unavailable", cause }));
      }
    };
    const onError = (event: Event) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(
        new DoubaoSpeechError({
          reason: "unavailable",
          cause: (event as { readonly error?: unknown }).error ?? event,
        }),
      );
    };
    const onClose = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new DoubaoSpeechError({ reason: "unavailable" }));
    };
    ws.addEventListener("message", onMessage);
    ws.addEventListener("error", onError);
    ws.addEventListener("close", onClose);
  });
}

export class DoubaoSpeech extends Context.Service<
  DoubaoSpeech,
  {
    readonly config: Effect.Effect<DoubaoSpeechConfig, ServerSettingsError>;
    readonly setConfig: (
      update: DoubaoSpeechConfigUpdate,
    ) => Effect.Effect<void, ServerSettingsError>;
    readonly startStream: (
      options: SpeechTranscriptionOptions,
      wire?: SpeechStreamWire,
    ) => Effect.Effect<DoubaoSpeechStream, DoubaoSpeechError | ServerSettingsError, Scope.Scope>;
    readonly transcribe: (
      pcm: Uint8Array,
      options: SpeechTranscriptionOptions,
      encoding?: SpeechAudioEncoding,
    ) => Effect.Effect<string, DoubaoSpeechError | SpeechInvalidAudioError | ServerSettingsError>;
  }
>()("t3/speech/DoubaoSpeech") {}

export const makeDoubaoSpeechLayer = (endpoints: DoubaoEndpoints = DEFAULT_ENDPOINTS) =>
  Layer.effect(
    DoubaoSpeech,
    Effect.gen(function* () {
      const settings = yield* ServerSettings.ServerSettingsService;
      const resolver = yield* SecretResolver.SecretResolver;
      const secureRandom = yield* SecureRandom.SecureRandom;
      const nextRequestId = secureRandom
        .uuidV4()
        .pipe(Effect.mapError((cause) => new DoubaoSpeechError({ reason: "unavailable", cause })));

      const readConfig = settings.getSettings.pipe(
        Effect.map((current): DoubaoSpeechConfig => ({
          configured: Boolean(current.cloudSpeechCredentials.doubao),
          resourceId: current.doubaoSpeechResourceId ?? DOUBAO_SPEECH_DEFAULT_RESOURCE_ID,
        })),
      );

      const resolveCredential = Effect.fn("DoubaoSpeech.resolveCredential")(function* () {
        const current = yield* settings.getSettings;
        const source = current.cloudSpeechCredentials.doubao;
        const resourceId = current.doubaoSpeechResourceId ?? DOUBAO_SPEECH_DEFAULT_RESOURCE_ID;
        if (!source) return yield* new DoubaoSpeechError({ reason: "missing-key" });
        if (isSecretReference(source)) yield* resolver.invalidate([source]);
        const key = yield* requireSettingsSecret(resolver, source).pipe(
          Effect.mapError((cause) => new DoubaoSpeechError({ reason: "unreadable-key", cause })),
        );
        if (!isApiKey(key)) return yield* new DoubaoSpeechError({ reason: "unreadable-key" });
        const latest = yield* settings.getSettings;
        const latestSource = latest.cloudSpeechCredentials.doubao;
        if (!latestSource || !sameCredential(source, latestSource)) {
          return yield* new DoubaoSpeechError({
            reason: latestSource ? "key-changed" : "missing-key",
          });
        }
        return { key, resourceId };
      });

      const setConfig = Effect.fn("DoubaoSpeech.setConfig")(function* (
        update: DoubaoSpeechConfigUpdate,
      ) {
        const patch: {
          cloudSpeechCredentials?: { doubao: SettingsSecretValue };
          doubaoSpeechResourceId?: DoubaoSpeechResourceId;
        } = {};
        if (update.key !== undefined) {
          patch.cloudSpeechCredentials = {
            doubao:
              update.key === null
                ? ""
                : Redacted.isRedacted(update.key)
                  ? Redacted.value(update.key)
                  : update.key,
          };
        }
        if (update.resourceId !== undefined) {
          patch.doubaoSpeechResourceId = update.resourceId;
        }
        if (
          patch.cloudSpeechCredentials === undefined &&
          patch.doubaoSpeechResourceId === undefined
        ) {
          return;
        }
        yield* settings.updateSettings(patch);
      });

      const startStream = Effect.fn("DoubaoSpeech.startStream")(function* (
        options: SpeechTranscriptionOptions,
        wire?: SpeechStreamWire,
      ) {
        const audioEncoding = wire?.audioEncoding ?? "float32";
        const partialText = wire?.partialText ?? true;
        const { key, resourceId } = yield* resolveCredential();
        const requestId = yield* nextRequestId;
        const { ws } = yield* Effect.tryPromise({
          try: () => openDoubaoWebSocket(endpoints.streamUrl, key, resourceId, requestId),
          catch: (cause) =>
            isDoubaoSpeechError(cause)
              ? cause
              : new DoubaoSpeechError({ reason: "unavailable", cause }),
        });

        let seq = 1;
        let lastPacketSent = false;
        let closed = false;
        let finished = false;
        let revision = 0;
        let dirty = false;
        let latestPreview: SpeechStreamText = { committed: "", tentative: "" };
        let lastFullText = "";
        let terminalError: DoubaoSpeechError | null = null;
        const finalResult = Promise.withResolvers<string>();
        void finalResult.promise.catch(() => undefined);

        const sendLastPacket = () => {
          if (lastPacketSent || ws.readyState !== ws.OPEN) return;
          lastPacketSent = true;
          try {
            ws.send(encodeDoubaoAudioOnlyRequest(seq, EMPTY_BYTES, true));
          } catch {
            // Best-effort end-of-stream marker on teardown.
          }
        };

        let detachListeners = () => {};
        const closeSocket = () => {
          closed = true;
          detachListeners();
          sendLastPacket();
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
            const ack = waitForInitAck(ws);
            ws.send(
              encodeDoubaoFullClientRequest(
                seq++,
                buildDoubaoFullClientRequestPayload(options, "stream"),
              ),
            );
            await ack;
          },
          catch: (cause) =>
            isDoubaoSpeechError(cause)
              ? cause
              : new DoubaoSpeechError({ reason: "unavailable", cause }),
        });

        const failStream = (error: DoubaoSpeechError) => {
          if (!terminalError) terminalError = error;
          finalResult.reject(error);
        };

        const onMessage = (event: Event) => {
          const bytes = toUint8Array((event as { readonly data?: unknown }).data);
          if (!bytes) return;
          try {
            const response = parseDoubaoServerResponse(bytes);
            if (response.code !== 0) {
              if (isEmptyAudioCode(response.code)) {
                finalResult.resolve(finalizeDoubaoText(lastFullText, options));
                return;
              }
              failStream(
                new DoubaoSpeechError({
                  reason: serverCodeErrorReason(response.code),
                  cause: response,
                }),
              );
              return;
            }
            const extracted = extractDoubaoPreview(response.payloadMsg, response.isLastPackage);
            if (extracted) {
              const formatted = formatDoubaoPreviewText(extracted, options);
              if (
                formatted.committed !== latestPreview.committed ||
                formatted.tentative !== latestPreview.tentative
              ) {
                latestPreview = formatted;
                revision += 1;
                dirty = true;
              }
              if (extracted.fullText) {
                lastFullText = extracted.fullText;
              }
            }
            if (response.isLastPackage) {
              const text = extracted?.fullText ?? lastFullText;
              finalResult.resolve(finalizeDoubaoText(text, options));
            }
          } catch (cause) {
            failStream(new DoubaoSpeechError({ reason: "unavailable", cause }));
          }
        };

        const onError = (event: Event) => {
          failStream(
            new DoubaoSpeechError({
              reason: "unavailable",
              cause: (event as { readonly error?: unknown }).error ?? event,
            }),
          );
        };

        const onClose = (event: Event) => {
          const code = (event as { readonly code?: number }).code;
          if (lastPacketSent && code === 1000) {
            finalResult.resolve(finalizeDoubaoText(lastFullText, options));
            return;
          }
          if (!closed) {
            failStream(new DoubaoSpeechError({ reason: "unavailable" }));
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
              return yield* new DoubaoSpeechError({ reason: "unavailable" });
            }
            yield* Effect.try({
              try: () => {
                for (
                  let offset = 0;
                  offset < pcm16.byteLength;
                  offset += DOUBAO_AUDIO_SEGMENT_BYTES
                ) {
                  const segment = pcm16.subarray(
                    offset,
                    Math.min(pcm16.byteLength, offset + DOUBAO_AUDIO_SEGMENT_BYTES),
                  );
                  ws.send(encodeDoubaoAudioOnlyRequest(seq++, segment, false));
                }
              },
              catch: (cause) => new DoubaoSpeechError({ reason: "unavailable", cause }),
            });
            const text = partialText && dirty ? latestPreview : null;
            dirty = false;
            return { revision, text };
          }),
          finish: Effect.gen(function* () {
            if (terminalError) return yield* terminalError;
            if (finished) return finalizeDoubaoText(lastFullText, options);
            finished = true;
            sendLastPacket();
            return yield* Effect.tryPromise({
              try: () =>
                new Promise<string>((resolve, reject) => {
                  // oxlint-disable-next-line effecttsgo/global-timers -- imperative finalize deadline is cleared on settle.
                  const timer = setTimeout(() => {
                    reject(new DoubaoSpeechError({ reason: "unavailable" }));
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
                isDoubaoSpeechError(cause)
                  ? cause
                  : new DoubaoSpeechError({ reason: "unavailable", cause }),
            }).pipe(Effect.ensuring(Effect.sync(closeSocket)));
          }).pipe(Effect.withSpan("DoubaoSpeech.finishStream")),
        } satisfies DoubaoSpeechStream;
      });

      const transcribe = Effect.fn("DoubaoSpeech.transcribe")(function* (
        pcm: Uint8Array,
        options: SpeechTranscriptionOptions,
        encoding: SpeechAudioEncoding = "float32",
      ) {
        const { key, resourceId } = yield* resolveCredential();
        const pcm16 = yield* Effect.try({
          try: () => decodeStreamPcm16(pcm, encoding),
          catch: () =>
            new SpeechInvalidAudioError({
              byteLength: pcm.byteLength,
              message: "Invalid PCM audio.",
            }),
        });
        const requestId = yield* nextRequestId;
        const { ws } = yield* Effect.tryPromise({
          try: () => openDoubaoWebSocket(endpoints.noStreamUrl, key, resourceId, requestId),
          catch: (cause) =>
            isDoubaoSpeechError(cause)
              ? cause
              : new DoubaoSpeechError({ reason: "unavailable", cause }),
        });

        let seq = 1;
        let lastPacketSent = false;
        const sendLastPacket = () => {
          if (lastPacketSent || ws.readyState !== ws.OPEN) return;
          lastPacketSent = true;
          try {
            ws.send(encodeDoubaoAudioOnlyRequest(seq, EMPTY_BYTES, true));
          } catch {
            // Best-effort end-of-stream marker on teardown.
          }
        };
        const closeSocket = () => {
          sendLastPacket();
          if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) {
            try {
              ws.close(1000);
            } catch {
              // Socket may already be closing.
            }
          }
        };

        return yield* Effect.tryPromise({
          try: async () => {
            const ack = waitForInitAck(ws);
            ws.send(
              encodeDoubaoFullClientRequest(
                seq++,
                buildDoubaoFullClientRequestPayload(options, "nostream"),
              ),
            );
            await ack;

            const result = new Promise<string>((resolve, reject) => {
              let lastFullText = "";
              let settled = false;
              // oxlint-disable-next-line effecttsgo/global-timers -- imperative batch-transcription deadline is cleared on settle.
              const timer = setTimeout(() => {
                if (settled) return;
                settled = true;
                reject(new DoubaoSpeechError({ reason: "unavailable" }));
              }, NOSTREAM_TIMEOUT_MS);
              const done = (fn: () => void) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                fn();
              };
              ws.addEventListener("message", (event: Event) => {
                const bytes = toUint8Array((event as { readonly data?: unknown }).data);
                if (!bytes) return;
                try {
                  const response = parseDoubaoServerResponse(bytes);
                  if (response.code !== 0) {
                    if (isEmptyAudioCode(response.code)) {
                      done(() => resolve(finalizeDoubaoText(lastFullText, options)));
                      return;
                    }
                    done(() =>
                      reject(
                        new DoubaoSpeechError({
                          reason: serverCodeErrorReason(response.code),
                          cause: response,
                        }),
                      ),
                    );
                    return;
                  }
                  const extracted = extractDoubaoPreview(
                    response.payloadMsg,
                    response.isLastPackage,
                  );
                  if (extracted?.fullText) lastFullText = extracted.fullText;
                  if (response.isLastPackage) {
                    done(() =>
                      resolve(finalizeDoubaoText(extracted?.fullText ?? lastFullText, options)),
                    );
                  }
                } catch (cause) {
                  done(() => reject(new DoubaoSpeechError({ reason: "unavailable", cause })));
                }
              });
              ws.addEventListener("error", (event: Event) => {
                done(() =>
                  reject(
                    new DoubaoSpeechError({
                      reason: "unavailable",
                      cause: (event as { readonly error?: unknown }).error ?? event,
                    }),
                  ),
                );
              });
              ws.addEventListener("close", (event: Event) => {
                const code = (event as { readonly code?: number }).code;
                if (lastPacketSent && code === 1000) {
                  done(() => resolve(finalizeDoubaoText(lastFullText, options)));
                } else {
                  done(() => reject(new DoubaoSpeechError({ reason: "unavailable" })));
                }
              });
            });

            if (pcm16.byteLength === 0) {
              lastPacketSent = true;
              ws.send(encodeDoubaoAudioOnlyRequest(seq, EMPTY_BYTES, true));
            } else {
              const totalSegments = Math.ceil(pcm16.byteLength / DOUBAO_AUDIO_SEGMENT_BYTES);
              for (let i = 0; i < totalSegments; i++) {
                const start = i * DOUBAO_AUDIO_SEGMENT_BYTES;
                const end = Math.min(pcm16.byteLength, start + DOUBAO_AUDIO_SEGMENT_BYTES);
                const isLast = i === totalSegments - 1;
                if (isLast) lastPacketSent = true;
                ws.send(encodeDoubaoAudioOnlyRequest(seq, pcm16.subarray(start, end), isLast));
                if (!isLast) seq += 1;
              }
            }
            return await result;
          },
          catch: (cause) =>
            isDoubaoSpeechError(cause)
              ? cause
              : new DoubaoSpeechError({ reason: "unavailable", cause }),
        }).pipe(Effect.ensuring(Effect.sync(closeSocket)));
      });

      return DoubaoSpeech.of({
        config: readConfig,
        setConfig,
        startStream,
        transcribe,
      });
    }),
  );

export const layer = makeDoubaoSpeechLayer();
