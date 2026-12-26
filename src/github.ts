import { clipToolOutput } from "@mizook/memory";
import { Context, Effect, Layer, Option, Schema } from "effect";
import { Settings } from "./config.ts";
import type { ApiError } from "./errors.ts";
import type { NewsItem } from "./news.ts";
import { restApi } from "./rest.ts";

const ORIGIN = "https://api.github.com";

/** Why GitHub told the user, when the reason means that something waits on them. */
const URGENT_REASONS: ReadonlySet<string> = new Set([
  "approval_requested",
  "assign",
  "author",
  "ci_activity",
  "mention",
  "review_requested",
  "security_alert",
]);

const Notification = Schema.Struct({
  id: Schema.String,
  reason: Schema.String,
  updated_at: Schema.String,
  subject: Schema.Struct({
    title: Schema.String,
    type: Schema.String,
    url: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }),
  repository: Schema.Struct({ full_name: Schema.String }),
});

const toNews = (n: typeof Notification.Type): NewsItem => {
  const repo = n.repository.full_name;
  // A failed workflow comes without a URL, so point at the runs it belongs to.
  const path = n.subject.url?.startsWith(`${ORIGIN}/`)
    ? n.subject.url.slice(ORIGIN.length)
    : n.reason === "ci_activity"
      ? `/repos/${repo}/actions/runs?per_page=5`
      : `/repos/${repo}`;
  return {
    key: `github:${n.id}:${n.updated_at}`,
    at: Date.parse(n.updated_at),
    urgent: URGENT_REASONS.has(n.reason),
    text: `GitHub, ${n.reason}: ${n.subject.type} "${n.subject.title}" in ${repo}, read ${path}`,
  };
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** GitHub's JSON without its API links, node ids, empty fields and full user or repository records. */
const compact = (value: unknown, nested = false): unknown => {
  if (Array.isArray(value)) return value.map((item) => compact(item, nested));
  if (!isRecord(value)) return value;
  if (nested && typeof value.login === "string") return value.login;
  if (nested && typeof value.full_name === "string") return value.full_name;
  return Object.fromEntries(
    Object.entries(value)
      .filter(
        ([key, field]) =>
          field !== null &&
          !key.endsWith("node_id") &&
          key !== "_links" &&
          (key === "html_url" || !/(^|_)url$/.test(key)),
      )
      .map(([key, field]) => [key, compact(field, true)]),
  );
};

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

export class Github extends Context.Service<
  Github,
  {
    readonly enabled: boolean;
    /** The unread notifications updated after `since`, newest first, at most 50. */
    unread(since: number): Effect.Effect<ReadonlyArray<NewsItem>, ApiError>;
    /** Reads one REST path, as short JSON, or as text for a log or a diff. */
    read(path: string): Effect.Effect<string, ApiError>;
  }
>()("mizook/Github") {
  static readonly layer = Layer.effect(
    Github,
    Effect.gen(function* () {
      const api = yield* restApi({
        service: "GitHub",
        origin: ORIGIN,
        token: (yield* Settings).githubToken,
        tokenVariable: "GH_NOTIFICATIONS_TOKEN",
        headers: { accept: "application/vnd.github+json", "x-github-api-version": "2026-03-10" },
      });
      return Github.of({
        enabled: api.enabled,
        unread: (since) =>
          api
            .get(
              `/notifications?per_page=50&since=${new Date(since).toISOString()}`,
              Schema.Array(Notification),
            )
            .pipe(Effect.map((all) => all.map(toNews))),
        read: (path) =>
          Effect.map(api.getText(path), (text) =>
            clipToolOutput(
              Option.match(decodeJson(text), {
                onNone: () => text,
                onSome: (json) => JSON.stringify(compact(json)),
              }),
            ),
          ),
      });
    }),
  );
}
