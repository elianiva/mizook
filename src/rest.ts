import { Effect, Redacted, Schema } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import { ApiError } from "./errors.ts";

const REQUEST_TIMEOUT = "20 seconds";
const MAX_ERROR_CHARS = 300;

/** One account's JSON API, reached with its token. */
export const restApi = (api: {
  readonly service: string;
  readonly origin: string;
  readonly token: Redacted.Redacted<string>;
  readonly tokenVariable: string;
  readonly headers: Record<string, string>;
}) =>
  Effect.gen(function* () {
    const http = yield* HttpClient.HttpClient;
    const { service, origin } = api;
    const token = Redacted.value(api.token);
    const enabled = token !== "";
    const fail = (reason: string) => new ApiError({ service, reason });

    const send = (method: "GET" | "POST", path: string, body?: unknown) =>
      Effect.gen(function* () {
        if (!enabled) return yield* fail(`not configured: set ${api.tokenVariable}`);
        // The token goes with the request, so a path such as //other.host must not choose the host.
        const url = URL.canParse(path, origin) ? new URL(path, origin) : undefined;
        if (!path.startsWith("/") || url?.origin !== origin)
          return yield* fail(`give a path on ${origin}, starting with /`);
        const request = HttpClientRequest.make(method)(url, {
          headers: { ...api.headers, "user-agent": "mizook", authorization: `Bearer ${token}` },
        });
        const response = yield* http.execute(
          body === undefined ? request : HttpClientRequest.bodyJsonUnsafe(request, body),
        );
        const text = yield* response.text;
        if (response.status >= 400)
          return yield* fail(`${response.status} ${text.slice(0, MAX_ERROR_CHARS)}`);
        return text;
      }).pipe(
        Effect.timeout(REQUEST_TIMEOUT),
        Effect.mapError((cause) =>
          cause instanceof ApiError ? cause : fail(String(cause.message ?? cause)),
        ),
      );

    const decode =
      <S extends Schema.Decoder<unknown>>(schema: S) =>
      (text: string) =>
        Schema.decodeEffect(Schema.fromJsonString(schema))(text).pipe(
          Effect.mapError((cause) =>
            fail(`unexpected answer: ${cause.message.slice(0, MAX_ERROR_CHARS)}`),
          ),
        );

    return {
      enabled,
      getText: (path: string) => send("GET", path),
      get: <S extends Schema.Decoder<unknown>>(path: string, schema: S) =>
        Effect.flatMap(send("GET", path), decode(schema)),
      post: <S extends Schema.Decoder<unknown>>(path: string, body: unknown, schema: S) =>
        Effect.flatMap(send("POST", path, body), decode(schema)),
    };
  });
