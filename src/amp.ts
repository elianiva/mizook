import { clipToolOutput } from "@mizook/memory";
import { Context, Effect, Layer, Option, Schema } from "effect";
import { Settings } from "./config.ts";
import { ApiError } from "./errors.ts";
import type { NewsItem } from "./news.ts";
import { restApi } from "./rest.ts";

const ORIGIN = "https://ampcode.com";
const LISTED_THREADS = 50;
const MESSAGES_PER_PAGE = 100;
const MAX_MESSAGE_PAGES = 50;
const LAST_MESSAGES_SHOWN = 6;
const MAX_MESSAGE_CHARS = 6_000;
const MAX_SUMMARY_CHARS = 1_500;

const Thread = Schema.Struct({
  id: Schema.String,
  title: Schema.optionalKey(Schema.String),
  updatedAt: Schema.optionalKey(Schema.String),
  unread: Schema.optionalKey(Schema.Boolean),
  mainThreadID: Schema.optionalKey(Schema.String),
  parentThreadID: Schema.optionalKey(Schema.String),
  agentState: Schema.optionalKey(Schema.Struct({ state: Schema.String, updatedAt: Schema.String })),
  stats: Schema.optionalKey(Schema.Struct({ messageCount: Schema.Finite })),
});
type Thread = typeof Thread.Type;

const Project = Schema.Struct({
  name: Schema.String,
  namespace: Schema.String,
  archived: Schema.Boolean,
  repository: Schema.Struct({ url: Schema.NullOr(Schema.String) }),
});

const MessagePage = Schema.Struct({
  messages: Schema.Array(Schema.Unknown),
  nextCursor: Schema.optionalKey(Schema.String),
});

/** Amp calls every field but the id unstable, so a message of another shape is left out. */
const decodeMessage = Schema.decodeUnknownOption(
  Schema.Struct({ role: Schema.String, content: Schema.Array(Schema.Unknown) }),
);
const decodeTextBlock = Schema.decodeUnknownOption(
  Schema.Struct({ type: Schema.Literal("text"), text: Schema.String }),
);

const spokenLine = (message: unknown): ReadonlyArray<string> =>
  Option.match(decodeMessage(message), {
    onNone: () => [],
    onSome: ({ role, content }) => {
      const text = content
        .flatMap((block) =>
          Option.match(decodeTextBlock(block), { onNone: () => [], onSome: (b) => [b.text] }),
        )
        .join("\n")
        .trim();
      return text === "" ? [] : [`${role}: ${clipToolOutput(text, MAX_MESSAGE_CHARS)}`];
    },
  });

const urlOf = (id: string) => `${ORIGIN}/threads/${id}`;

const ENDED: Record<string, string> = {
  idle: "finished its turn",
  awaiting_approval: "waits for an approval",
  error: "stopped on an error",
};

const toNews = (thread: Thread, since: number): ReadonlyArray<NewsItem> => {
  const { agentState, mainThreadID } = thread;
  const ended = agentState && ENDED[agentState.state];
  if (!agentState || !ended || thread.unread !== true || mainThreadID !== undefined) return [];
  const at = Date.parse(agentState.updatedAt);
  if (!(at > since)) return [];
  // The agent may report one state again, so the message count tells whether anything is new.
  const version = thread.stats?.messageCount ?? agentState.updatedAt;
  // A thread that another one started usually reports to that thread, not to the user.
  const reportsToAnotherThread = thread.parentThreadID !== undefined;
  return [
    {
      key: `amp:${thread.id}:${agentState.state}:${version}`,
      at,
      urgent: agentState.state !== "idle" || !reportsToAnotherThread,
      text: `Amp thread "${thread.title ?? "untitled"}" ${ended}, ${urlOf(thread.id)}`,
    },
  ];
};

/** Work for Amp that spends the user's credits, kept as JSON while it waits for approval. */
const AmpRequest = Schema.Union([
  Schema.Struct({
    op: Schema.Literal("amp.start"),
    prompt: Schema.String,
    project: Schema.optionalKey(Schema.String),
    title: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    op: Schema.Literal("amp.send"),
    thread: Schema.String,
    message: Schema.String,
  }),
]);
export type AmpRequest = typeof AmpRequest.Type;

const AmpRequestJson = Schema.fromJsonString(AmpRequest);
export const encodeAmpRequest = Schema.encodeSync(AmpRequestJson);
export const decodeAmpRequest = Schema.decodeUnknownOption(AmpRequestJson);

export const describeAmpRequest = (request: AmpRequest): string =>
  clipToolOutput(
    request.op === "amp.start"
      ? `Start an Amp thread in ${request.project ?? "no project"}:\n${request.prompt}`
      : `Send to Amp thread ${request.thread}:\n${request.message}`,
    MAX_SUMMARY_CHARS,
  );

const ThreadLink = Schema.Struct({
  thread: Schema.Struct({ id: Schema.String, url: Schema.String }),
});

export class Amp extends Context.Service<
  Amp,
  {
    readonly enabled: boolean;
    /** The user's unread threads whose agent stopped after `since`. */
    unread(since: number): Effect.Effect<ReadonlyArray<NewsItem>, ApiError>;
    /** The user's latest threads, one line each. */
    readonly threads: Effect.Effect<string, ApiError>;
    readonly projects: Effect.Effect<string, ApiError>;
    /** A thread's state and the last things said in it. Takes an id or a link. */
    read(thread: string): Effect.Effect<string, ApiError>;
    run(request: AmpRequest): Effect.Effect<string, ApiError>;
  }
>()("mizook/Amp") {
  static readonly layer = Layer.effect(
    Amp,
    Effect.gen(function* () {
      const api = yield* restApi({
        service: "Amp",
        origin: ORIGIN,
        token: (yield* Settings).ampToken,
        tokenVariable: "AMP_TOKEN",
        headers: { accept: "application/json" },
      });

      const latest = api
        .get(
          `/api/v2/user/threads?limit=${LISTED_THREADS}`,
          Schema.Struct({ threads: Schema.Array(Thread) }),
        )
        .pipe(Effect.map(({ threads }) => threads));

      const idOf = (thread: string) => {
        const id = /T-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/i.exec(thread)?.[0];
        return id === undefined
          ? Effect.fail(new ApiError({ service: "Amp", reason: `"${thread}" names no thread` }))
          : Effect.succeed(id);
      };

      /** The API lists messages oldest first, so the last ones sit on the last page. */
      const lastSpoken = (id: string) =>
        Effect.gen(function* () {
          let spoken: ReadonlyArray<string> = [];
          let cursor = "";
          for (let page = 0; page < MAX_MESSAGE_PAGES; page++) {
            const { messages, nextCursor } = yield* api.get(
              `/api/v2/threads/${id}/messages?limit=${MESSAGES_PER_PAGE}${cursor}`,
              MessagePage,
            );
            spoken = [...spoken, ...messages.flatMap(spokenLine)].slice(-LAST_MESSAGES_SHOWN);
            if (nextCursor === undefined) return spoken;
            cursor = `&cursor=${encodeURIComponent(nextCursor)}`;
          }
          return [
            ...spoken,
            `(The thread goes on past ${MAX_MESSAGE_PAGES * MESSAGES_PER_PAGE} messages.)`,
          ];
        });

      return Amp.of({
        enabled: api.enabled,
        unread: (since) =>
          Effect.map(latest, (threads) => threads.flatMap((thread) => toNews(thread, since))),
        threads: Effect.map(latest, (threads) =>
          threads.length === 0
            ? "No threads."
            : threads
                .map(
                  (t) =>
                    `${t.title ?? "untitled"} (${t.agentState?.state ?? "no state yet"}${t.unread === true ? ", unread" : ""}, updated ${t.updatedAt ?? "at an unknown time"}) ${urlOf(t.id)}`,
                )
                .join("\n"),
        ),
        projects: api
          .get(
            "/api/v2/user/projects?limit=100",
            Schema.Struct({ projects: Schema.Array(Project) }),
          )
          .pipe(
            Effect.map(({ projects }) => {
              const open = projects.filter((project) => !project.archived);
              return open.length === 0
                ? "No projects."
                : open
                    .map((p) => `${p.namespace}/${p.name} ${p.repository.url ?? ""}`.trim())
                    .join("\n");
            }),
          ),
        read: (given) =>
          Effect.gen(function* () {
            const id = yield* idOf(given);
            const thread = yield* api.get(`/api/v2/threads/${id}/metadata`, Thread);
            return [
              `${thread.title ?? "untitled"} (${thread.agentState?.state ?? "no state yet"}) ${urlOf(id)}`,
              ...(yield* lastSpoken(id)),
            ].join("\n\n");
          }),
        run: (request) =>
          Effect.gen(function* () {
            if (request.op === "amp.start") {
              const { prompt, project, title } = request;
              const { thread } = yield* api.post(
                "/api/v2/threads",
                {
                  message: prompt,
                  ...(project !== undefined && { project }),
                  ...(title !== undefined && { title }),
                },
                ThreadLink,
              );
              return `Started ${thread.url}`;
            }
            const id = yield* idOf(request.thread);
            const { thread } = yield* api.post(
              `/api/v2/threads/${id}/messages`,
              { message: request.message },
              ThreadLink,
            );
            return `Sent to ${thread.url}`;
          }),
      });
    }),
  );
}
