import { Context, Effect, Layer, Schema } from "effect";
import { StateError } from "./errors.ts";
import { Sql } from "./sql.ts";

const DAY_MS = 86_400_000;
const RUN_RETENTION_MS = 90 * DAY_MS;

export type RunStatus = "running" | "succeeded" | "failed" | "skipped";

export interface Run {
  readonly id: number;
  readonly automationId: number;
  readonly started: number;
  readonly finished: number | undefined;
  readonly status: RunStatus;
  readonly output: string;
  readonly error: string | undefined;
}

const Row = Schema.Struct({
  id: Schema.Finite,
  automation_id: Schema.Finite,
  started: Schema.Finite,
  finished: Schema.NullOr(Schema.Finite),
  status: Schema.Literals(["running", "succeeded", "failed", "skipped"]),
  output: Schema.String,
  error: Schema.NullOr(Schema.String),
});

const toRun = (row: typeof Row.Type): Run => ({
  id: row.id,
  automationId: row.automation_id,
  started: row.started,
  finished: row.finished ?? undefined,
  status: row.status,
  output: row.output,
  error: row.error ?? undefined,
});

const SELECT = `SELECT id, automation_id, started, finished, status, output, error FROM app_runs`;

export class Runs extends Context.Service<
  Runs,
  {
    start(automationId: number): Effect.Effect<number, StateError>;
    finish(
      id: number,
      status: Exclude<RunStatus, "running">,
      output?: string,
      error?: string,
    ): Effect.Effect<void, StateError>;
    list(options: {
      readonly limit: number;
      /** Only the runs of these automations; of every one when left out. */
      readonly automationIds?: ReadonlyArray<number>;
    }): Effect.Effect<ReadonlyArray<Run>, StateError>;
  }
>()("mizook/Runs") {
  static readonly layer = Layer.effect(
    Runs,
    Effect.gen(function* () {
      const sql = yield* Sql;
      yield* sql.migrate("runs", [
        `CREATE TABLE IF NOT EXISTS app_runs (
             id INTEGER PRIMARY KEY AUTOINCREMENT, automation_id INTEGER NOT NULL,
             started INTEGER NOT NULL, finished INTEGER, status TEXT NOT NULL,
             output TEXT NOT NULL DEFAULT '', error TEXT)`,
      ]);
      yield* sql.exec(
        "forget old runs",
        `DELETE FROM app_runs WHERE started < ?`,
        Date.now() - RUN_RETENTION_MS,
      );

      const selectRows = sql.rows(Row);
      const query = (operation: string, text: string, ...params: unknown[]) =>
        selectRows(operation, text, ...params).pipe(Effect.map((found) => found.map(toRun)));

      return Runs.of({
        start: (automationId) =>
          query(
            "start run",
            `INSERT INTO app_runs (automation_id, started, status) VALUES (?, ?, 'running')
               RETURNING id, automation_id, started, finished, status, output, error`,
            automationId,
            Date.now(),
          ).pipe(Effect.map((rows) => rows[0]!.id)),
        finish: (id, status, output, error) =>
          sql
            .exec(
              "finish run",
              `UPDATE app_runs SET finished = ?, status = ?, output = ?, error = ? WHERE id = ?`,
              Date.now(),
              status,
              output ?? "",
              error ?? null,
              id,
            )
            .pipe(Effect.asVoid),
        list: ({ limit, automationIds }) =>
          automationIds === undefined
            ? query("list runs", `${SELECT} ORDER BY id DESC LIMIT ?`, limit)
            : query(
                "list runs",
                // One JSON parameter, since a Durable Object binds at most 100.
                `${SELECT} WHERE automation_id IN (SELECT value FROM json_each(?))
                 ORDER BY id DESC LIMIT ?`,
                JSON.stringify(automationIds),
                limit,
              ),
      });
    }),
  );
}
