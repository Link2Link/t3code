import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { it } from "@effect/vitest";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS, DoubaoSpeechError } from "@t3tools/contracts/speech";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Scope from "effect/Scope";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import type * as NetAddress from "effect/net/NetAddress";
import * as NodeZlib from "node:zlib";
import { describe, expect } from "vite-plus/test";

import * as ServerSettingsService from "../serverSettings.ts";
import * as DoubaoSpeech from "./DoubaoSpeech.ts";

function buildMockServerFullResponse(
  seq: number,
  payloadMsg: unknown,
  isLastPackage: boolean,
): Uint8Array {
  const compressed = NodeZlib.gzipSync(Buffer.from(JSON.stringify(payloadMsg), "utf8"));
  const flags = isLastPackage ? 0b0011 : 0b0001;
  const buf = Buffer.allocUnsafe(12 + compressed.byteLength);
  buf[0] = 0x11;
  buf[1] = (0b1001 << 4) | flags;
  buf[2] = 0x11;
  buf[3] = 0x00;
  buf.writeInt32BE(seq, 4);
  buf.writeUInt32BE(compressed.byteLength, 8);
  compressed.copy(buf, 12);
  return buf;
}

function buildMockServerErrorResponse(code: number, message: string): Uint8Array {
  const compressed = NodeZlib.gzipSync(Buffer.from(JSON.stringify({ message }), "utf8"));
  const buf = Buffer.allocUnsafe(12 + compressed.byteLength);
  buf[0] = 0x11;
  buf[1] = 0b1111 << 4;
  buf[2] = 0x11;
  buf[3] = 0x00;
  buf.writeInt32BE(code, 4);
  buf.writeUInt32BE(compressed.byteLength, 8);
  compressed.copy(buf, 12);
  return buf;
}

function decodeClientFrame(raw: Uint8Array) {
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const messageType = raw[1]! >> 4;
  const flags = raw[1]! & 0x0f;
  const seq = view.getInt32(4, false);
  const size = view.getUint32(8, false);
  const payload = NodeZlib.gunzipSync(raw.subarray(12, 12 + size));
  return { messageType, flags, seq, size, payload };
}

function makeSettingsLayer(
  initial: Omit<Partial<ServerSettings>, "cloudSpeechCredentials"> & {
    readonly cloudSpeechCredentials?: Partial<ServerSettings["cloudSpeechCredentials"]>;
  } = {},
) {
  return ServerSettingsService.ServerSettingsService.layerTest(initial);
}

const secretResolverLayer = Layer.succeed(
  SecretResolver.SecretResolver,
  SecretResolver.SecretResolver.of({
    read: (references) => Effect.succeed(references.map(() => undefined)),
    invalidate: () => Effect.void,
    label: (provider) => Effect.succeed(provider),
  }),
);

describe("DoubaoSpeech SAUC v3 codec", () => {
  it("encodes full client request and negative-sequence last audio packet per official protocol", () => {
    const payload = DoubaoSpeech.buildDoubaoFullClientRequestPayload(
      {
        ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
        speechLanguage: "zh-TW",
        speechHints: ["T3Code"],
        speechCustomWords: [{ term: "Seed-ASR", aliases: ["希德"] }],
      },
      "stream",
    );
    expect(payload.audio).toEqual({
      format: "pcm",
      codec: "raw",
      rate: 16_000,
      bits: 16,
      channel: 1,
    });
    expect(payload.request).toMatchObject({
      model_name: "bigmodel",
      enable_itn: true,
      enable_punc: true,
      enable_ddc: true,
      show_utterances: true,
      result_type: "full",
      enable_nonstream: true,
      output_zh_variant: "tw",
    });
    expect(JSON.parse(payload.request.corpus!.context)).toEqual({
      hotwords: [{ word: "T3Code" }, { word: "Seed-ASR" }],
    });

    const fullFrame = DoubaoSpeech.encodeDoubaoFullClientRequest(1, payload);
    const decodedFull = decodeClientFrame(fullFrame);
    expect(decodedFull.messageType).toBe(0b0001);
    expect(decodedFull.flags).toBe(0b0001);
    expect(decodedFull.seq).toBe(1);

    const lastFrame = DoubaoSpeech.encodeDoubaoAudioOnlyRequest(4, new Uint8Array(0), true);
    const decodedLast = decodeClientFrame(lastFrame);
    expect(decodedLast.messageType).toBe(0b0010);
    expect(decodedLast.flags).toBe(0b0011);
    expect(decodedLast.seq).toBe(-4);
    expect(decodedLast.payload.byteLength).toBe(0);
  });

  it("splits definite and interim utterances into committed and tentative preview", () => {
    const preview = DoubaoSpeech.extractDoubaoPreview(
      {
        result: {
          text: "今天天气真不错。明天",
          utterances: [
            { text: "今天天气真不错。", definite: true },
            { text: "明天", definite: false },
          ],
        },
      },
      false,
    );
    expect(preview).toEqual({
      committed: "今天天气真不错。",
      tentative: "明天",
      fullText: "今天天气真不错。明天",
    });
  });

  it("passes pcm16 stream chunks through without conversion and rejects odd-length pcm16", () => {
    const raw = new Uint8Array([0x01, 0x02, 0x03, 0x04]);
    expect(DoubaoSpeech.decodeStreamPcm16(raw, "pcm16")).toBe(raw);
    expect(() =>
      DoubaoSpeech.decodeStreamPcm16(new Uint8Array([0x01, 0x02, 0x03]), "pcm16"),
    ).toThrow();
    const float32 = new Float32Array([0, 0.5]);
    const converted = DoubaoSpeech.decodeStreamPcm16(
      new Uint8Array(float32.buffer, float32.byteOffset, float32.byteLength),
      "float32",
    );
    expect(converted.byteLength).toBe(4);
    expect(
      new DataView(converted.buffer, converted.byteOffset, converted.byteLength).getInt16(0, true),
    ).toBe(0);
    expect(
      new DataView(converted.buffer, converted.byteOffset, converted.byteLength).getInt16(2, true),
    ).toBe(16384);
  });
});

describe("DoubaoSpeech live WebSocket integration", () => {
  it.live(
    "streams PCM chunks with live committed/tentative preview and two-pass final result",
    () =>
      Effect.gen(function* () {
        const headersSeen = yield* Deferred.make<{
          readonly apiKey: string | undefined;
          readonly resourceId: string | undefined;
          readonly requestId: string | undefined;
        }>();
        const firstAudioSeen = yield* Deferred.make<number>();
        const lastPacketSeen = yield* Deferred.make<number>();

        const routes = HttpRouter.add(
          "GET",
          "/api/v3/sauc/bigmodel_async",
          Effect.gen(function* () {
            const request = yield* HttpServerRequest.HttpServerRequest;
            yield* Deferred.succeed(headersSeen, {
              apiKey: request.headers["x-api-key"],
              resourceId: request.headers["x-api-resource-id"],
              requestId: request.headers["x-api-request-id"],
            });
            const socket = yield* request.upgrade;
            const writer = yield* socket.writer;
            const reader = yield* socket.reader;
            let initialized = false;
            while (true) {
              const frames = yield* reader.pull;
              for (const frame of frames) {
                if (typeof frame === "string") continue;
                const decoded = decodeClientFrame(frame);
                if (!initialized) {
                  initialized = true;
                  yield* writer.write(
                    buildMockServerFullResponse(1, { result: { text: "", utterances: [] } }, false),
                  );
                } else if ((decoded.flags & 0b0010) !== 0) {
                  yield* Deferred.succeed(lastPacketSeen, decoded.seq);
                  yield* writer.write(
                    buildMockServerFullResponse(
                      decoded.seq,
                      {
                        result: {
                          text: "你好希德，今天天气不错。",
                          utterances: [{ text: "你好希德，今天天气不错。", definite: true }],
                        },
                      },
                      true,
                    ),
                  );
                  return HttpServerResponse.empty();
                } else {
                  yield* Deferred.succeed(firstAudioSeen, decoded.seq);
                  yield* writer.write(
                    buildMockServerFullResponse(
                      decoded.seq,
                      {
                        result: {
                          text: "你好希德，今天",
                          utterances: [
                            { text: "你好希德，", definite: true },
                            { text: "今天", definite: false },
                          ],
                        },
                      },
                      false,
                    ),
                  );
                }
              }
            }
          }),
        );

        yield* Layer.build(
          HttpRouter.serve(routes, { disableLogger: true, disableListenLog: true }),
        );
        const server = yield* HttpServer.HttpServer;
        const address = server.address as NetAddress.InetAddress;
        const host = address._tag === "InetAddressV6" ? "[::1]" : "127.0.0.1";
        const base = `ws://${host}:${address.port}`;

        const serviceLayer = DoubaoSpeech.makeDoubaoSpeechLayer({
          streamUrl: `${base}/api/v3/sauc/bigmodel_async`,
          noStreamUrl: `${base}/api/v3/sauc/bigmodel_nostream`,
        }).pipe(
          Layer.provide(
            makeSettingsLayer({
              cloudSpeechCredentials: { doubao: "volc-test-key" },
              doubaoSpeechResourceId: "volc.seedasr.sauc.concurrent",
            }),
          ),
          Layer.provide(secretResolverLayer),
          Layer.provide(SecureRandom.layerWebCrypto),
        );

        yield* Effect.gen(function* () {
          const doubao = yield* DoubaoSpeech.DoubaoSpeech;
          const cfg = yield* doubao.config;
          expect(cfg).toEqual({
            configured: true,
            resourceId: "volc.seedasr.sauc.concurrent",
          });

          const streamScope = yield* Scope.make();
          const stream = yield* doubao
            .startStream({
              ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
              speechCustomWords: [{ term: "Seed-ASR", aliases: ["希德"] }],
            })
            .pipe(Scope.provide(streamScope));

          const headers = yield* Deferred.await(headersSeen);
          expect(headers.apiKey).toBe("volc-test-key");
          expect(headers.resourceId).toBe("volc.seedasr.sauc.concurrent");
          expect(headers.requestId).toBeTruthy();

          const samples = new Float32Array(3_200).fill(0.1);
          const bytes = new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
          yield* stream.feed(bytes);
          expect(yield* Deferred.await(firstAudioSeen)).toBe(2);

          // Next chunk picks up the server's async interim update.
          let update = yield* stream.feed(bytes);
          while (!update.text) {
            update = yield* stream.feed(bytes);
          }
          expect(update.text).toEqual({
            committed: "你好Seed-ASR，",
            tentative: "今天",
          });

          const finalText = yield* stream.finish;
          expect(yield* Deferred.await(lastPacketSeen)).toBeLessThan(0);
          expect(finalText).toBe("你好Seed-ASR，今天天气不错。");
          yield* Scope.close(streamScope, Exit.void);
        }).pipe(Effect.provide(serviceLayer));
      }).pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest)),
  );

  it.live(
    "maps HTTP 403 handshake failure to rejected-key and server rate-limit frame to rate-limit",
    () =>
      Effect.gen(function* () {
        const routes = Layer.mergeAll(
          HttpRouter.add("GET", "/reject", () =>
            Effect.succeed(HttpServerResponse.empty({ status: 403 })),
          ),
          HttpRouter.add(
            "GET",
            "/ratelimit",
            Effect.gen(function* () {
              const request = yield* HttpServerRequest.HttpServerRequest;
              const socket = yield* request.upgrade;
              const writer = yield* socket.writer;
              const reader = yield* socket.reader;
              yield* reader.pull;
              yield* writer.write(buildMockServerErrorResponse(45000292, "quota exceeded"));
              return HttpServerResponse.empty();
            }),
          ),
        );
        yield* Layer.build(
          HttpRouter.serve(routes, { disableLogger: true, disableListenLog: true }),
        );
        const server = yield* HttpServer.HttpServer;
        const address = server.address as NetAddress.InetAddress;
        const host = address._tag === "InetAddressV6" ? "[::1]" : "127.0.0.1";
        const base = `ws://${host}:${address.port}`;

        const settingsLayer = makeSettingsLayer({
          cloudSpeechCredentials: { doubao: "volc-test-key" },
        });

        const rejected = yield* Effect.gen(function* () {
          const doubao = yield* DoubaoSpeech.DoubaoSpeech;
          return yield* doubao.startStream(DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS).pipe(Effect.flip);
        }).pipe(
          Effect.scoped,
          Effect.provide(
            DoubaoSpeech.makeDoubaoSpeechLayer({
              streamUrl: `${base}/reject`,
              noStreamUrl: `${base}/reject`,
            }).pipe(
              Layer.provide(settingsLayer),
              Layer.provide(secretResolverLayer),
              Layer.provide(SecureRandom.layerWebCrypto),
            ),
          ),
        );
        expect(rejected).toBeInstanceOf(DoubaoSpeechError);
        if (rejected._tag === "DoubaoSpeechError") {
          expect(rejected.reason).toBe("rejected-key");
        }

        const rateLimited = yield* Effect.gen(function* () {
          const doubao = yield* DoubaoSpeech.DoubaoSpeech;
          const pcm = new Uint8Array(new Float32Array(3_200).buffer);
          return yield* doubao
            .transcribe(pcm, DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS)
            .pipe(Effect.flip);
        }).pipe(
          Effect.provide(
            DoubaoSpeech.makeDoubaoSpeechLayer({
              streamUrl: `${base}/ratelimit`,
              noStreamUrl: `${base}/ratelimit`,
            }).pipe(
              Layer.provide(settingsLayer),
              Layer.provide(secretResolverLayer),
              Layer.provide(SecureRandom.layerWebCrypto),
            ),
          ),
        );
        expect(rateLimited).toBeInstanceOf(DoubaoSpeechError);
        if (rateLimited._tag === "DoubaoSpeechError") {
          expect(rateLimited.reason).toBe("rate-limit");
        }
      }).pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("updates and clears key and resourceId via setConfig", () =>
    Effect.gen(function* () {
      const doubao = yield* DoubaoSpeech.DoubaoSpeech;
      expect(yield* doubao.config).toEqual({
        configured: false,
        resourceId: "volc.seedasr.sauc.duration",
      });
      yield* doubao.setConfig({
        key: Redacted.make("new-api-key"),
        resourceId: "volc.seedasr.sauc.concurrent",
      });
      expect(yield* doubao.config).toEqual({
        configured: true,
        resourceId: "volc.seedasr.sauc.concurrent",
      });
      yield* doubao.setConfig({ key: null });
      expect(yield* doubao.config).toEqual({
        configured: false,
        resourceId: "volc.seedasr.sauc.concurrent",
      });
    }).pipe(
      Effect.provide(
        DoubaoSpeech.layer.pipe(
          Layer.provide(makeSettingsLayer()),
          Layer.provide(secretResolverLayer),
          Layer.provide(SecureRandom.layerWebCrypto),
        ),
      ),
    ),
  );
});
