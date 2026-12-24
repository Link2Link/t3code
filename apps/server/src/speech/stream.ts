import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import {
  SPEECH_STREAM_PATH,
  SPEECH_STREAM_MAX_CHUNK_BYTES,
  SpeechStreamCommand,
  SPEECH_MAX_OPTIONS_BYTES,
  type DoubaoSpeechError,
  type QwenSpeechError,
  type SpeechStreamEvent,
  type SpeechStreamText,
  type SpeechTranscriptionOptions,
} from "@t3tools/contracts/speech";
import type { ServerSettingsError } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Socket from "effect/socket/Socket";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as DoubaoSpeech from "./DoubaoSpeech.ts";
import * as QwenSpeech from "./QwenSpeech.ts";
import * as SpeechService from "./SpeechService.ts";

// A recording client streams audio continuously; behind a proxy a vanished
// client never closes the server side, so silence is the only sign it is gone.
const SPEECH_SOCKET_IDLE_TIMEOUT = "15 seconds";
// A frame left unanswered this many idle periods (two minutes) means the engine is stuck;
// the client gives up after the same time.
const SPEECH_SOCKET_STALLED_PERIODS = 8;

const decodeCommand = Schema.decodeUnknownEffect(Schema.fromJsonString(SpeechStreamCommand));

type SpeechStreamError =
  | SpeechService.SpeechError
  | DoubaoSpeechError
  | QwenSpeechError
  | ServerSettingsError;

export type SpeechStreamHandle = {
  readonly feed: (
    pcm: Uint8Array,
  ) => Effect.Effect<
    { readonly revision: number; readonly text: SpeechStreamText | null },
    SpeechStreamError
  >;
  readonly finish: Effect.Effect<string, SpeechStreamError>;
};

export type SpeechStreamProvider = {
  readonly startStream: (
    options: SpeechTranscriptionOptions,
    wire?: SpeechService.SpeechStreamWire,
  ) => Effect.Effect<SpeechStreamHandle, SpeechStreamError, Scope.Scope>;
};

/** One socket owns one stream. Audio is processed and acknowledged in arrival order. */
export const runSpeechSocket = Effect.fn("speech.runSocket")(function* (
  socket: Socket.Socket,
  speech: SpeechStreamProvider,
) {
  const scope = yield* Scope.Scope;
  const writer = yield* socket.writer;
  const send = (event: SpeechStreamEvent) => writer.write(JSON.stringify(event));
  let stream: SpeechStreamHandle | undefined;
  let ended = false;
  const fail = Effect.fn("speech.failSocket")(function* (message: string) {
    if (ended) return;
    ended = true;
    yield* send({ type: "error", message });
    yield* writer.write(new Socket.CloseEvent(1008, "Speech stream ended"));
  });
  const receive = (data: string | Uint8Array) => {
    if (ended) return Effect.void;
    return Effect.gen(function* () {
      if (typeof data === "string") {
        if (Buffer.byteLength(data, "utf8") > SPEECH_MAX_OPTIONS_BYTES)
          return yield* fail("Invalid speech stream command.");
        const command = yield* decodeCommand(data);
        if (command.type === "start") {
          if (stream) return yield* fail("Speech stream already started.");
          stream = yield* speech
            .startStream(command.options, {
              audioEncoding: command.audioEncoding,
              partialText: command.partialText,
            })
            .pipe(Scope.provide(scope));
          yield* send({ type: "ready" });
          return;
        }
        if (!stream) return yield* fail("Start speech transcription before finishing.");
        const text = yield* stream.finish;
        ended = true;
        yield* send({ type: "finished", text });
        yield* writer.write(new Socket.CloseEvent(1000));
      } else {
        if (data.byteLength > SPEECH_STREAM_MAX_CHUNK_BYTES)
          return yield* fail("Speech audio chunk is too large.");
        if (!stream) return yield* fail("Start speech transcription before sending audio.");
        const update = yield* stream.feed(data);
        yield* send({ type: "update", ...update });
      }
    }).pipe(
      Effect.catch((cause) =>
        Effect.logError("live transcription operation failed", { cause }).pipe(
          Effect.andThen(
            fail(
              DoubaoSpeech.isDoubaoSpeechError(cause) || QwenSpeech.isQwenSpeechError(cause)
                ? cause.message
                : "Live transcription failed. Please try recording again.",
            ),
          ),
        ),
      ),
    );
  };
  const reader = yield* socket.reader;
  // Silence only counts while every received frame has been answered.
  let unanswered = 0;
  const activity = yield* Queue.sliding<void>(1);
  const idle = Effect.gen(function* () {
    let silentPeriods = 0;
    while (true) {
      const heard = yield* Queue.take(activity).pipe(
        Effect.timeoutOption(SPEECH_SOCKET_IDLE_TIMEOUT),
      );
      if (Option.isSome(heard)) silentPeriods = 0;
      else if (unanswered === 0 || ++silentPeriods >= SPEECH_SOCKET_STALLED_PERIODS) return;
    }
  });
  const read = Effect.gen(function* () {
    const pending = yield* Queue.bounded<string | Uint8Array>(2);
    yield* Effect.forever(
      Queue.take(pending).pipe(
        Effect.flatMap(receive),
        Effect.andThen(() => {
          unanswered--;
          return Queue.offer(activity, undefined);
        }),
      ),
    ).pipe(Effect.forkScoped);
    while (true) {
      const frames = yield* reader.pull;
      unanswered += frames.length;
      yield* Queue.offer(activity, undefined);
      yield* Effect.forEach(frames, (frame) => Queue.offer(pending, frame), {
        discard: true,
      });
    }
  });
  yield* Effect.raceFirst(read, idle).pipe(Effect.ignore);
});

export const speechStreamRouteLayer = Layer.unwrap(
  Effect.gen(function* () {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const speech = yield* SpeechService.SpeechService;
    const doubao = yield* DoubaoSpeech.DoubaoSpeech;
    const qwen = yield* QwenSpeech.QwenSpeech;
    return HttpRouter.add(
      "GET",
      SPEECH_STREAM_PATH,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const session = yield* auth
          .authenticateWebSocketUpgrade(request, "media")
          .pipe(Effect.result);
        if (session._tag === "Failure") return HttpServerResponse.empty({ status: 401 });
        if (!session.success.scopes.includes(AuthOrchestrationOperateScope))
          return HttpServerResponse.empty({ status: 403 });
        const provider = new URL(request.url, "http://localhost").searchParams.get("provider");
        if (provider !== null && provider !== "doubao" && provider !== "qwen") {
          return HttpServerResponse.empty({ status: 400 });
        }
        const socket = yield* request.upgrade;
        const streamProvider = provider === "doubao" ? doubao : provider === "qwen" ? qwen : speech;
        yield* runSpeechSocket(socket, streamProvider).pipe(Effect.scoped);
        return HttpServerResponse.empty();
      }),
    );
  }),
);
