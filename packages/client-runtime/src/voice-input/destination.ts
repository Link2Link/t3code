import { VoiceTranscriptionDestination } from "@t3tools/contracts/settings";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";

/** Where this device's microphone audio may go: the consent grant every web client stores. */
export const VOICE_AUDIO_GRANT_STORAGE_KEY = "t3code:voice-audio-grant:v1";

/** A pending cloud choice counts once this key, for its grant id, holds `true`. */
export const voiceAudioGrantSavedKey = (id: string) =>
  `${VOICE_AUDIO_GRANT_STORAGE_KEY}:saved:${id}`;

// "device" (Apple Speech) and fork cloud providers stay out of the shared contract so upstream mobile stays compatible.
export const AudioDestination = Schema.Union([
  VoiceTranscriptionDestination,
  Schema.Struct({ kind: Schema.Literal("device") }),
  Schema.Struct({
    kind: Schema.Literal("cloud-doubao"),
    environmentId: EnvironmentId,
  }),
  Schema.Struct({
    kind: Schema.Literal("cloud-qwen"),
    environmentId: EnvironmentId,
  }),
]);
export type AudioDestination = typeof AudioDestination.Type;

export const AudioGrant = Schema.Struct({ id: Schema.String, destination: AudioDestination });
export type AudioGrant = typeof AudioGrant.Type;

/** Null until a destination is chosen; "off" once voice input was switched off. */
export const SavedAudioChoice = Schema.Union([Schema.NullOr(AudioGrant), Schema.Literal("off")]);
export type SavedAudioChoice = typeof SavedAudioChoice.Type;

/** A cloud choice waits as `pending` until its key is saved; `previous` applies meanwhile. */
export const AudioChoice = Schema.Union([
  SavedAudioChoice,
  Schema.Struct({ pending: AudioGrant, previous: SavedAudioChoice }),
]);
export type AudioChoice = typeof AudioChoice.Type;

export const pendingAudioGrant = (choice: AudioChoice): AudioGrant | null =>
  choice && choice !== "off" && "pending" in choice ? choice.pending : null;

/**
 * The choice in effect, given the pending grant's saved marker: `null` when it is confirmed
 * missing, `undefined` when it could not be read.
 */
export function activeAudioChoice(
  choice: AudioChoice,
  marker: string | null | undefined,
): SavedAudioChoice {
  if (!choice || choice === "off" || !("pending" in choice)) return choice;
  // Only a confirmed missing marker means the previous grant still applies.
  if (marker === null) return choice.previous;
  return marker === "true" ? choice.pending : "off";
}
