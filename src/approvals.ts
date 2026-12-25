import type { Approval as ShownApproval } from "@mizook/chat-sync";
import { Context, Effect, Layer, Schema } from "effect";
import type { StateError } from "./errors.ts";
import { Sql } from "./sql.ts";

export interface Approval {
  readonly id: number;
  readonly executionId: string;
  readonly summary: string;
  readonly match: string;
  readonly created: number;
  readonly place: string;
  readonly action: string;
}

const Row = Schema.Struct({
  id: Schema.Finite,
  execution_id: Schema.String,
  summary: Schema.String,
  match: Schema.String,
  created: Schema.Finite,
  place: Schema.String,
  action: Schema.String,
});

const toApproval = (r: typeof Row.Type): Approval => ({
  id: r.id,
  executionId: r.execution_id,
  summary: r.summary,
  match: r.match,
  created: r.created,
  place: r.place,
  action: r.action,
});

export const APPROVAL_TTL_MS = 30 * 60_000;

export class Approvals extends Context.Service<
  Approvals,
  {
    add(
      executionId: string,
      summary: string,
      match: string,
      place: string,
      action?: string,
    ): Effect.Effect<Approval, StateError>;
    unposted(place: string): Effect.Effect<ReadonlyArray<Approval>, StateError>;
    /** The unposted approvals as a browser gets them: never their execution or action. */
    shown(place: string): Effect.Effect<ReadonlyArray<ShownApproval>, StateError>;
    markPosted(id: number): Effect.Effect<void, StateError>;
    take(id: number): Effect.Effect<Approval | undefined, StateError>;
  }
>()("mizook/Approvals") {
  static readonly layer = Layer.effect(
    Approvals,
    Effect.gen(function* () {
      const sql = yield* Sql;
      yield* sql.migrate("approvals", [
        `CREATE TABLE IF NOT EXISTS app_approvals (
             id INTEGER PRIMARY KEY AUTOINCREMENT, execution_id TEXT NOT NULL,
             summary TEXT NOT NULL, posted INTEGER NOT NULL DEFAULT 0,
             match TEXT NOT NULL DEFAULT '', created INTEGER NOT NULL,
             place TEXT NOT NULL DEFAULT '', action TEXT NOT NULL DEFAULT '')`,
      ]);
      const selectRows = sql.rows(Row);
      const query = (operation: string, text: string, ...params: unknown[]) =>
        selectRows(operation, text, ...params).pipe(Effect.map((found) => found.map(toApproval)));
      const unposted = (place: string) =>
        Effect.suspend(() =>
          query(
            "unposted approvals",
            `SELECT id, execution_id, summary, match, created, place, action FROM app_approvals
               WHERE posted = 0 AND place = ? AND created > ? ORDER BY id`,
            place,
            Date.now() - APPROVAL_TTL_MS,
          ),
        );
      return Approvals.of({
        add: (executionId, summary, match, place, action) =>
          query(
            "add approval",
            `INSERT INTO app_approvals (execution_id, summary, match, created, place, action)
               VALUES (?, ?, ?, ?, ?, ?)
               RETURNING id, execution_id, summary, match, created, place, action`,
            executionId,
            summary,
            match,
            Date.now(),
            place,
            action ?? "",
          ).pipe(Effect.map((rows) => rows[0]!)),
        unposted,
        shown: (place) =>
          Effect.map(unposted(place), (pending) =>
            pending.map(({ id, summary, match, created }) => ({ id, summary, match, created })),
          ),
        markPosted: (id) =>
          sql
            .exec("mark approval posted", `UPDATE app_approvals SET posted = 1 WHERE id = ?`, id)
            .pipe(Effect.asVoid),
        take: (id) =>
          query(
            "take approval",
            `DELETE FROM app_approvals WHERE id = ?
               RETURNING id, execution_id, summary, match, created, place, action`,
            id,
          ).pipe(
            Effect.map((rows) => {
              const found = rows[0];
              if (!found) return undefined;
              return found.created < Date.now() - APPROVAL_TTL_MS ? undefined : found;
            }),
          ),
      });
    }),
  );
}
