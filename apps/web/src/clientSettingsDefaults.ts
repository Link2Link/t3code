import {
  ClientSettingsSchema,
  DEFAULT_CLIENT_SETTINGS,
  type ClientSettings,
} from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/** Personal fork defaults: enable LaTeX math rendering and persistent composer context strip. */
export const WebClientSettingsSchema = Schema.Struct({
  ...ClientSettingsSchema.fields,
  mathRenderingEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  persistComposerContextStrip: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(true)),
  ),
});

export const DEFAULT_WEB_CLIENT_SETTINGS: ClientSettings = {
  ...DEFAULT_CLIENT_SETTINGS,
  mathRenderingEnabled: true,
  persistComposerContextStrip: true,
};
