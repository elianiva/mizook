import { Effect } from "effect";
import { Base64Url } from "effect/encoding";
import { HookSecretMissing } from "./errors.ts";

const encoder = new TextEncoder();

/** The secret part of a public link: 18 random bytes as 24 characters. */
export const unguessableToken = (): string =>
  Base64Url.encode(crypto.getRandomValues(new Uint8Array(18)));

export const hookToken = (secret: string, channel: string) =>
  Effect.gen(function* () {
    if (secret === "") return yield* new HookSecretMissing();
    const key = yield* Effect.promise(() =>
      crypto.subtle.importKey(
        "raw",
        encoder.encode(secret),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"],
      ),
    );
    const hmacOfChannelName = new Uint8Array(
      yield* Effect.promise(() =>
        crypto.subtle.sign("HMAC", key, encoder.encode(`hook:${channel}`)),
      ),
    );
    return Base64Url.encode(hmacOfChannelName);
  });

const sameLengthBytesEqualInConstantTime = (left: Uint8Array, right: Uint8Array): boolean =>
  left.reduce((diff, byte, i) => diff | (byte ^ right[i]!), 0) === 0;

/** Compares digests, which share one length, so the time taken tells nothing about a secret. */
export const secretsEqual = (a: string, b: string) =>
  Effect.promise(() =>
    Promise.all([a, b].map((s) => crypto.subtle.digest("SHA-256", encoder.encode(s)))),
  ).pipe(
    Effect.map(([x, y]) =>
      sameLengthBytesEqualInConstantTime(new Uint8Array(x!), new Uint8Array(y!)),
    ),
  );

export const hookTokenValid = (secret: string, channel: string, token: string) =>
  hookToken(secret, channel).pipe(
    Effect.flatMap((expected) => secretsEqual(expected, token)),
    Effect.catchTag("HookSecretMissing", () => Effect.succeed(false)),
  );
