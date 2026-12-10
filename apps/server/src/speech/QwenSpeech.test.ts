import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
  QwenSpeechError,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Scope from "effect/Scope";
import {
  FetchHttpClient,
  HttpRouter,
  HttpServer,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import type * as NetAddress from "effect/net/NetAddress";
import { describe, expect } from "vite-plus/test";

import * as ServerSettingsService from "../serverSettings.ts";
import * as QwenSpeech from "./QwenSpeech.ts";

function makeSettingsLayer(
  initial: Omit<Partial<ServerSettings>, "cloudSpeechCredentials"> & {
    readonly cloudSpeechCredentials?: Partial<ServerSettings["cloudSpeechCredentials"]>;
  } = {},
) {
  let current: ServerSettings = {
    ...DEFAULT_SERVER_SETTINGS,
    ...initial,
    cloudSpeechCredentials: {
      ...DEFAULT_SERVER_SETTINGS.cloudSpeechCredentials,
      ...initial.cloudSpeechCredentials,
    },
  };
  return Layer.mock(ServerSettingsService.ServerSettingsService)({
    getSettings: Effect.sync(() => current),
    updateSettings: (patch: ServerSettingsPatch) =>
      Effect.sync(() => {
        current = {
          ...current,
          ...(patch.qwenSpeechRegion !== undefined
            ? { qwenSpeechRegion: patch.qwenSpeechRegion }
            : {}),
          ...(patch.qwenSpeechWorkspaceId !== undefined
            ? { qwenSpeechWorkspaceId: patch.qwenSpeechWorkspaceId }
            : {}),
          cloudSpeechCredentials: {
            ...current.cloudSpeechCredentials,
            ...patch.cloudSpeechCredentials,
          },
        };
        return current;
      }),
  });
}

const secretResolverLayer = Layer.mock(SecretResolver.SecretResolver)({
  invalidate: () => Effect.void,
});

describe("QwenSpeech endpoints and protocol helpers", () => {
  it("resolves default and workspace-scoped regional DashScope endpoints", () => {
    expect(QwenSpeech.resolveQwenEndpoints("cn-beijing", null)).toEqual({
      streamUrl: "wss://dashscope.aliyuncs.com/api-ws/v1/inference",
      httpUrl:
        "https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation",
    });
    expect(QwenSpeech.resolveQwenEndpoints("ap-southeast-1", null)).toEqual({
      streamUrl: "wss://dashscope-intl.aliyuncs.com/api-ws/v1/inference",
      httpUrl:
        "https://dashscope-intl.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation",
    });
    expect(QwenSpeech.resolveQwenEndpoints("cn-beijing", "llm-ws123")).toEqual({
      streamUrl: "wss://llm-ws123.cn-beijing.maas.aliyuncs.com/api-ws/v1/inference",
      httpUrl:
        "https://llm-ws123.cn-beijing.maas.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation",
    });
  });

  it("accumulates finalized sentences into committed and active sentences into tentative while skipping heartbeats", () => {
    const sentences = new Map<number, { readonly text: string; readonly finalized: boolean }>();
    expect(
      QwenSpeech.applyQwenSentenceEvent(sentences, {
        output: { sentence: { sentence_id: 0, text: "", heartbeat: true } },
      }),
    ).toBeNull();
    expect(
      QwenSpeech.applyQwenSentenceEvent(sentences, {
        output: { sentence: { sentence_id: 1, text: "第一句", sentence_end: false } },
      }),
    ).toEqual({ committed: "", tentative: "第一句", fullText: "第一句" });
    expect(
      QwenSpeech.applyQwenSentenceEvent(sentences, {
        output: { sentence: { sentence_id: 1, text: "第一句。", sentence_end: true } },
      }),
    ).toEqual({ committed: "第一句。", tentative: "", fullText: "第一句。" });
    expect(
      QwenSpeech.applyQwenSentenceEvent(sentences, {
        output: { sentence: { sentence_id: 2, text: "第二句", sentence_end: false } },
      }),
    ).toEqual({ committed: "第一句。", tentative: "第二句", fullText: "第一句。第二句" });
  });
});

describe("QwenSpeech live WebSocket and HTTP integration", () => {
  it.live(
    "streams PCM binary frames over DashScope inference WS and handles live preview + finish-task",
    () =>
      Effect.gen(function* () {
        const authHeader = yield* Deferred.make<string | undefined>();
        const runTaskSeen = yield* Deferred.make<unknown>();
        const binaryBytesSeen = yield* Deferred.make<number>();
        const finishTaskSeen = yield* Deferred.make<string>();

        const routes = HttpRouter.add(
          "GET",
          "/api-ws/v1/inference",
          Effect.gen(function* () {
            const request = yield* HttpServerRequest.HttpServerRequest;
            yield* Deferred.succeed(authHeader, request.headers.authorization);
            const socket = yield* request.upgrade;
            const writer = yield* socket.writer;
            const reader = yield* socket.reader;
            let taskId = "";
            while (true) {
              const frames = yield* reader.pull;
              for (const frame of frames) {
                if (typeof frame === "string") {
                  const msg = JSON.parse(frame) as {
                    header: { action: string; task_id: string };
                    payload: unknown;
                  };
                  if (msg.header.action === "run-task") {
                    taskId = msg.header.task_id;
                    yield* Deferred.succeed(runTaskSeen, msg);
                    yield* writer.write(
                      JSON.stringify({
                        header: { task_id: taskId, event: "task-started" },
                        payload: {},
                      }),
                    );
                  } else if (msg.header.action === "finish-task") {
                    yield* Deferred.succeed(finishTaskSeen, msg.header.task_id);
                    yield* writer.write(
                      JSON.stringify({
                        header: { task_id: taskId, event: "result-generated" },
                        payload: {
                          output: {
                            sentence: {
                              sentence_id: 2,
                              text: "千问识别完成。",
                              sentence_end: true,
                            },
                          },
                        },
                      }),
                    );
                    yield* writer.write(
                      JSON.stringify({
                        header: { task_id: taskId, event: "task-finished" },
                        payload: {},
                      }),
                    );
                    return HttpServerResponse.empty();
                  }
                } else {
                  yield* Deferred.succeed(binaryBytesSeen, frame.byteLength);
                  yield* writer.write(
                    JSON.stringify({
                      header: { task_id: taskId, event: "result-generated" },
                      payload: {
                        output: {
                          sentence: { sentence_id: 0, text: "", heartbeat: true },
                        },
                      },
                    }),
                  );
                  yield* writer.write(
                    JSON.stringify({
                      header: { task_id: taskId, event: "result-generated" },
                      payload: {
                        output: {
                          sentence: { sentence_id: 1, text: "你好，", sentence_end: true },
                        },
                      },
                    }),
                  );
                  yield* writer.write(
                    JSON.stringify({
                      header: { task_id: taskId, event: "result-generated" },
                      payload: {
                        output: {
                          sentence: { sentence_id: 2, text: "千问识", sentence_end: false },
                        },
                      },
                    }),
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
        const wsBase = `ws://${host}:${address.port}`;
        const httpBase = `http://${host}:${address.port}`;

        const serviceLayer = QwenSpeech.makeQwenSpeechLayer({
          streamUrl: `${wsBase}/api-ws/v1/inference`,
          httpUrl: `${httpBase}/generation`,
        }).pipe(
          Layer.provide(makeSettingsLayer({ cloudSpeechCredentials: { qwen: "sk-qwen-test" } })),
          Layer.provide(secretResolverLayer),
          Layer.provide(SecureRandom.layerWebCrypto),
          Layer.provide(FetchHttpClient.layer),
        );

        yield* Effect.gen(function* () {
          const qwen = yield* QwenSpeech.QwenSpeech;
          const streamScope = yield* Scope.make();
          const stream = yield* qwen
            .startStream({
              ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
              speechLanguage: "zh-CN",
              speechHints: ["T3Code"],
            })
            .pipe(Scope.provide(streamScope));

          expect(yield* Deferred.await(authHeader)).toBe("Bearer sk-qwen-test");
          const runTask = (yield* Deferred.await(runTaskSeen)) as {
            header: { task_id: string };
            payload: {
              model: string;
              parameters: { language_hints: string[]; hotwords: unknown[] };
            };
          };
          expect(runTask.payload.model).toBe(QwenSpeech.QWEN_STREAM_MODEL);
          expect(runTask.payload.parameters.language_hints).toEqual(["zh"]);
          expect(runTask.payload.parameters.hotwords).toEqual([{ text: "T3Code", weight: 4 }]);

          const samples = new Float32Array(3_200).fill(0.1);
          const bytes = new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
          yield* stream.feed(bytes);
          expect(yield* Deferred.await(binaryBytesSeen)).toBe(6_400);

          let update = yield* stream.feed(bytes);
          while (!update.text) {
            update = yield* stream.feed(bytes);
          }
          expect(update.text).toEqual({
            committed: "你好，",
            tentative: "千问识",
          });

          const finalText = yield* stream.finish;
          expect(yield* Deferred.await(finishTaskSeen)).toBe(runTask.header.task_id);
          expect(finalText).toBe("你好，千问识别完成。");
          yield* Scope.close(streamScope, Exit.void);
        }).pipe(Effect.provide(serviceLayer));
      }).pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest)),
  );

  it.live(
    "falls back to qwen-audio-3.1-asr-flash HTTP multimodal generation and maps auth/rate-limit errors",
    () =>
      Effect.gen(function* () {
        let seenBody: unknown = null;
        const routes = Layer.mergeAll(
          HttpRouter.add(
            "POST",
            "/generation",
            Effect.gen(function* () {
              const request = yield* HttpServerRequest.HttpServerRequest;
              expect(request.headers.authorization).toBe("Bearer sk-qwen-test");
              seenBody = yield* request.json;
              return HttpServerResponse.jsonUnsafe({
                output: {
                  choices: [
                    {
                      finish_reason: "stop",
                      message: {
                        role: "assistant",
                        content: [{ text: "离线千问转写结果。" }],
                      },
                    },
                  ],
                },
              });
            }),
          ),
          HttpRouter.add("GET", "/reject", () =>
            Effect.succeed(HttpServerResponse.empty({ status: 401 })),
          ),
          HttpRouter.add(
            "GET",
            "/throttled",
            Effect.gen(function* () {
              const request = yield* HttpServerRequest.HttpServerRequest;
              const socket = yield* request.upgrade;
              const writer = yield* socket.writer;
              const reader = yield* socket.reader;
              yield* reader.pull;
              yield* writer.write(
                JSON.stringify({
                  header: { event: "task-failed", error_code: "Throttling.RateQuota" },
                  payload: {},
                }),
              );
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
        const wsBase = `ws://${host}:${address.port}`;
        const httpBase = `http://${host}:${address.port}`;
        const settingsLayer = makeSettingsLayer({
          cloudSpeechCredentials: { qwen: "sk-qwen-test" },
        });

        const text = yield* Effect.gen(function* () {
          const qwen = yield* QwenSpeech.QwenSpeech;
          const pcm = new Uint8Array(new Float32Array(1_600).buffer);
          return yield* qwen.transcribe(pcm, {
            ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
            speechLanguage: "zh",
            speechHints: ["Bailian"],
          });
        }).pipe(
          Effect.provide(
            QwenSpeech.makeQwenSpeechLayer({
              streamUrl: `${wsBase}/reject`,
              httpUrl: `${httpBase}/generation`,
            }).pipe(
              Layer.provide(settingsLayer),
              Layer.provide(secretResolverLayer),
              Layer.provide(SecureRandom.layerWebCrypto),
              Layer.provide(FetchHttpClient.layer),
            ),
          ),
        );
        expect(text).toBe("离线千问转写结果。");
        expect(seenBody).toMatchObject({
          model: QwenSpeech.QWEN_HTTP_MODEL,
          parameters: { asr_options: { enable_itn: true, language: "zh" } },
        });

        const rejected = yield* Effect.gen(function* () {
          const qwen = yield* QwenSpeech.QwenSpeech;
          return yield* qwen.startStream(DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS).pipe(Effect.flip);
        }).pipe(
          Effect.scoped,
          Effect.provide(
            QwenSpeech.makeQwenSpeechLayer({
              streamUrl: `${wsBase}/reject`,
              httpUrl: `${httpBase}/generation`,
            }).pipe(
              Layer.provide(settingsLayer),
              Layer.provide(secretResolverLayer),
              Layer.provide(SecureRandom.layerWebCrypto),
              Layer.provide(FetchHttpClient.layer),
            ),
          ),
        );
        expect(rejected).toBeInstanceOf(QwenSpeechError);
        if (rejected._tag === "QwenSpeechError") {
          expect(rejected.reason).toBe("rejected-key");
        }

        const throttled = yield* Effect.gen(function* () {
          const qwen = yield* QwenSpeech.QwenSpeech;
          return yield* qwen.startStream(DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS).pipe(Effect.flip);
        }).pipe(
          Effect.scoped,
          Effect.provide(
            QwenSpeech.makeQwenSpeechLayer({
              streamUrl: `${wsBase}/throttled`,
              httpUrl: `${httpBase}/generation`,
            }).pipe(
              Layer.provide(settingsLayer),
              Layer.provide(secretResolverLayer),
              Layer.provide(SecureRandom.layerWebCrypto),
              Layer.provide(FetchHttpClient.layer),
            ),
          ),
        );
        expect(throttled).toBeInstanceOf(QwenSpeechError);
        if (throttled._tag === "QwenSpeechError") {
          expect(throttled.reason).toBe("rate-limit");
        }
      }).pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("persists api key, region, and optional workspaceId via setConfig", () =>
    Effect.gen(function* () {
      const qwen = yield* QwenSpeech.QwenSpeech;
      expect(yield* qwen.config).toEqual({
        configured: false,
        region: "cn-beijing",
        workspaceId: null,
      });
      yield* qwen.setConfig({
        key: Redacted.make("sk-qwen-123"),
        region: "ap-southeast-1",
        workspaceId: "llm-prod",
      });
      expect(yield* qwen.config).toEqual({
        configured: true,
        region: "ap-southeast-1",
        workspaceId: "llm-prod",
      });
      yield* qwen.setConfig({ key: null, workspaceId: null });
      expect(yield* qwen.config).toEqual({
        configured: false,
        region: "ap-southeast-1",
        workspaceId: null,
      });
    }).pipe(
      Effect.provide(
        QwenSpeech.layer.pipe(
          Layer.provide(makeSettingsLayer()),
          Layer.provide(secretResolverLayer),
          Layer.provide(SecureRandom.layerWebCrypto),
          Layer.provide(FetchHttpClient.layer),
        ),
      ),
    ),
  );
});
