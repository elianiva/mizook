import { clipToolOutput } from "@mizook/memory";
import { Context, Effect, Layer } from "effect";
import { MediaError } from "./errors.ts";

export interface ExtractInput {
  readonly bytes: Uint8Array;
  readonly contentType: string;
  readonly name: string;
}

export interface Extracted {
  readonly kind: "transcript" | "description" | "document";
  readonly text: string;
}

const MEDIA_LABEL = {
  transcript: "Transcript",
  description: "Image",
  document: "Document",
} as const;

const MAX_AUDIO_BYTES = 25 * 1024 * 1024;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_DOCUMENT_BYTES = 20 * 1024 * 1024;

const AUDIO_EXTENSION = /\.(ogg|oga|mp3|m4a|wav|flac)$/i;
const IMAGE_EXTENSION = /\.(png|jpe?g|webp|gif|heic)$/i;

const isAudio = (input: ExtractInput) =>
  input.contentType.startsWith("audio/") || AUDIO_EXTENSION.test(input.name);
const isImage = (input: ExtractInput) =>
  input.contentType.startsWith("image/") || IMAGE_EXTENSION.test(input.name);
const isDocument = (input: ExtractInput) =>
  input.contentType === "application/pdf" ||
  input.contentType === "application/msword" ||
  input.contentType.includes("wordprocessingml") ||
  input.contentType.includes("presentationml") ||
  input.contentType.includes("spreadsheetml");

export class Media extends Context.Service<
  Media,
  {
    extract(input: ExtractInput): Effect.Effect<Extracted | undefined, MediaError>;
  }
>()("mizook/Media") {
  static readonly layer = (ai: Ai | undefined) =>
    Layer.succeed(
      Media,
      Media.of({
        extract: (input) => {
          if (!ai || input.bytes.length === 0) return Effect.undefined;
          const attempt = <A>(operation: string, maxBytes: number, f: () => Promise<A>) =>
            input.bytes.length > maxBytes
              ? Effect.fail(new MediaError({ operation, cause: "file is too large" }))
              : Effect.tryPromise({
                  try: f,
                  catch: (cause) => new MediaError({ operation, cause }),
                });

          if (isAudio(input)) {
            return attempt("transcribe", MAX_AUDIO_BYTES, async () => {
              const result = await ai.run("@cf/openai/whisper", {
                audio: Array.from(input.bytes),
              });
              const text = result.text.trim();
              return text === "" ? undefined : ({ kind: "transcript", text } satisfies Extracted);
            });
          }

          if (isImage(input)) {
            return attempt("describe", MAX_IMAGE_BYTES, async () => {
              const result = await ai.run("@cf/meta/llama-3.2-11b-vision-instruct", {
                prompt:
                  "Describe this image for someone who cannot see it. Transcribe any text. Be concrete and short.",
                image: Array.from(input.bytes),
                max_tokens: 600,
              });
              const text = (result.response ?? "").trim();
              return text === "" ? undefined : ({ kind: "description", text } satisfies Extracted);
            });
          }

          if (isDocument(input)) {
            return attempt("convert", MAX_DOCUMENT_BYTES, () =>
              ai.toMarkdown({
                name: input.name || "attachment",
                blob: new Blob([new Uint8Array(input.bytes)], { type: input.contentType }),
              }),
            ).pipe(
              Effect.flatMap((result) => {
                if (result.format === "error") {
                  return Effect.fail(new MediaError({ operation: "convert", cause: result.error }));
                }
                const text = result.data.trim();
                return Effect.succeed(
                  text === "" ? undefined : ({ kind: "document", text } satisfies Extracted),
                );
              }),
            );
          }

          return Effect.undefined;
        },
      }),
    );
}

/** What the file kept at `key` says, labelled, or undefined for nothing. A failure only logs. */
export const mediaText = (
  media: Media["Service"],
  key: string,
  input: ExtractInput,
  maxChars: number,
): Effect.Effect<string | undefined> =>
  media.extract(input).pipe(
    Effect.map(
      (found) => found && `${MEDIA_LABEL[found.kind]}:\n${clipToolOutput(found.text, maxChars)}`,
    ),
    Effect.catch((error) =>
      Effect.logWarning(`media ${key} failed: ${error.message}`).pipe(Effect.as(undefined)),
    ),
  );
