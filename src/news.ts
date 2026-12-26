import { Context, Effect, Layer, Schema } from "effect";
import { Amp } from "./amp.ts";
import type { ApiError, StateError } from "./errors.ts";
import { Github } from "./github.ts";
import { Self } from "./host.ts";
import { Sql } from "./sql.ts";
import { State } from "./state.ts";
import { allows } from "./tool.ts";

const DAY_MS = 86_400_000;
const LONGEST_LOOK_BACK_MS = 7 * DAY_MS;
/** Longer than a look back, so a told item cannot come back as new. */
const TOLD_KEPT_MS = LONGEST_LOOK_BACK_MS + DAY_MS;

const SINCE_META_KEY = "news_since";
const LOOKED_META_KEY = "news_looked";
const PROBLEMS_META_KEY = "news_problems";

/** Something that happened in an account the user has not looked at yet. */
export interface NewsItem {
  /** Names the event: a later event on the same subject has another key. */
  readonly key: string;
  readonly at: number;
  /** Whether it waits on the user, rather than only informing them. */
  readonly urgent: boolean;
  readonly text: string;
}

interface Source {
  readonly name: string;
  readonly enabled: boolean;
  unread(since: number): Effect.Effect<ReadonlyArray<NewsItem>, ApiError>;
}

const Row = Schema.Struct({
  key: Schema.String,
  at: Schema.Finite,
  urgent: Schema.Finite,
  text: Schema.String,
});

/** What GitHub and Amp hold unread for the user, looked up by code and told by a check-in. */
export class News extends Context.Service<
  News,
  {
    /** The accounts looked at: those with a token whose tools this agent may use. */
    readonly watching: ReadonlyArray<string>;
    /** Counts events from now on; does nothing when already started. */
    readonly start: Effect.Effect<void, StateError>;
    readonly stop: Effect.Effect<void, StateError>;
    /** When it last looked, 0 for never. */
    readonly lookedAt: Effect.Effect<number, StateError>;
    /** Looks at every account. Drops what the user has read there since. */
    readonly look: Effect.Effect<void, StateError>;
    /** Accounts the last look could not read, one line each, or "". */
    readonly problems: Effect.Effect<string, StateError>;
    /** What no check-in has dealt with, urgent first, then oldest first. */
    readonly untold: Effect.Effect<ReadonlyArray<NewsItem>, StateError>;
    /** Marks everything noticed by `at` as dealt with. */
    tell(at: number): Effect.Effect<void, StateError>;
  }
>()("mizook/News") {
  static readonly layer = Layer.effect(
    News,
    Effect.gen(function* () {
      const sql = yield* Sql;
      const state = yield* State;
      const { tools } = yield* Self;
      const github = yield* Github;
      const amp = yield* Amp;
      yield* sql.migrate("news", [
        `CREATE TABLE IF NOT EXISTS app_news (
           key TEXT PRIMARY KEY, source TEXT NOT NULL, at INTEGER NOT NULL,
           urgent INTEGER NOT NULL, text TEXT NOT NULL, noticed INTEGER NOT NULL,
           told INTEGER NOT NULL DEFAULT 0)`,
      ]);
      const sources: ReadonlyArray<Source> = [
        {
          name: "GitHub",
          enabled: github.enabled && allows(tools, "github.inbox"),
          unread: (since: number) => github.unread(since),
        },
        {
          name: "Amp",
          enabled: amp.enabled && allows(tools, "amp.read"),
          unread: (since: number) => amp.unread(since),
        },
      ].filter((source) => source.enabled);

      const start = Effect.gen(function* () {
        if ((yield* state.meta(SINCE_META_KEY)) === undefined)
          yield* state.setMeta(SINCE_META_KEY, String(Date.now()));
      });

      const save = (source: string, items: ReadonlyArray<NewsItem>) =>
        Effect.gen(function* () {
          const now = Date.now();
          for (const item of items)
            yield* sql.exec(
              "add news",
              `INSERT INTO app_news (key, source, at, urgent, text, noticed) VALUES (?, ?, ?, ?, ?, ?)
               ON CONFLICT (key) DO NOTHING`,
              item.key,
              source,
              item.at,
              item.urgent ? 1 : 0,
              item.text,
              now,
            );
          yield* sql.exec(
            "drop read news",
            `DELETE FROM app_news WHERE source = ? AND
               (told = 0 AND key NOT IN (SELECT value FROM json_each(?)) OR at < ?)`,
            source,
            JSON.stringify(items.map((item) => item.key)),
            now - TOLD_KEPT_MS,
          );
        });

      return News.of({
        watching: sources.map((source) => source.name),
        start,
        stop: Effect.gen(function* () {
          yield* state.deleteMeta(SINCE_META_KEY);
          yield* state.deleteMeta(LOOKED_META_KEY);
          yield* state.deleteMeta(PROBLEMS_META_KEY);
          yield* sql.exec("clear news", `DELETE FROM app_news`);
        }),
        lookedAt: Effect.map(state.meta(LOOKED_META_KEY), (at) => Number(at ?? "0")),
        look: Effect.gen(function* () {
          yield* start;
          const now = Date.now();
          const since = Math.max(
            Number(yield* state.meta(SINCE_META_KEY)),
            now - LONGEST_LOOK_BACK_MS,
          );
          yield* state.setMeta(LOOKED_META_KEY, String(now));
          const problems = yield* Effect.forEach(
            sources,
            (source) =>
              source.unread(since).pipe(
                Effect.flatMap((items) => save(source.name, items)),
                Effect.as(""),
                Effect.catchTag("ApiError", (error) => Effect.succeed(error.message)),
              ),
            { concurrency: "unbounded" },
          );
          yield* state.setMeta(PROBLEMS_META_KEY, problems.filter((p) => p !== "").join("\n"));
        }),
        problems: Effect.map(state.meta(PROBLEMS_META_KEY), (found) => found ?? ""),
        untold: sql.rows(Row, (row): NewsItem => ({ ...row, urgent: row.urgent === 1 }))(
          "untold news",
          `SELECT key, at, urgent, text FROM app_news WHERE told = 0 ORDER BY urgent DESC, at, key`,
        ),
        tell: (at) =>
          sql
            .exec("tell news", `UPDATE app_news SET told = 1 WHERE noticed <= ?`, at)
            .pipe(Effect.asVoid),
      });
    }),
  );
}
