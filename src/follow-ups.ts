import { Context, Effect, Layer, Schema } from "effect";
import { InvalidInput, type StateError } from "./errors.ts";
import { formatDate } from "./format.ts";
import { Sql } from "./sql.ts";

const DAY_MS = 86_400_000;
const MAX_NOTE_CHARS = 500;
const MAX_OPEN = 20;
const MAX_DAYS_AHEAD = 365;

/** Something the agent chose to come back to, once `after` has passed and before it `expires`. */
export interface FollowUp {
  readonly id: number;
  readonly note: string;
  readonly after: number;
  readonly expires: number;
}

const Row = Schema.Struct({
  id: Schema.Finite,
  note: Schema.String,
  after: Schema.Finite,
  expires: Schema.Finite,
});

const COLUMNS = `id, note, after, expires`;

export const describeFollowUp = (followUp: FollowUp, timezone: string): string =>
  `#${followUp.id} after ${formatDate(new Date(followUp.after), timezone)}: ${followUp.note}`;

const refuse = (reason: string) => Effect.fail(new InvalidInput({ reason }));

export class FollowUps extends Context.Service<
  FollowUps,
  {
    /** Keeps a follow-up that lapses `keepDays` after its time. */
    add(
      note: string,
      after: number,
      keepDays: number,
    ): Effect.Effect<FollowUp, StateError | InvalidInput>;
    /** The ones that have not lapsed, soonest first. */
    readonly open: Effect.Effect<ReadonlyArray<FollowUp>, StateError>;
    /** Moves one to a later time, but never past the day it lapses. */
    defer(id: number, after: number): Effect.Effect<FollowUp, StateError | InvalidInput>;
    drop(id: number): Effect.Effect<boolean, StateError>;
    /** Closes every one whose time had come by `at`. */
    closeDue(at: number): Effect.Effect<void, StateError>;
  }
>()("mizook/FollowUps") {
  static readonly layer = Layer.effect(
    FollowUps,
    Effect.gen(function* () {
      const sql = yield* Sql;
      yield* sql.migrate("follow-ups", [
        `CREATE TABLE IF NOT EXISTS app_follow_ups (
           id INTEGER PRIMARY KEY AUTOINCREMENT, note TEXT NOT NULL,
           after INTEGER NOT NULL, expires INTEGER NOT NULL, created INTEGER NOT NULL)`,
      ]);
      const query = sql.rows(Row);

      const open = Effect.suspend(() =>
        query(
          "open follow-ups",
          `SELECT ${COLUMNS} FROM app_follow_ups WHERE expires > ? ORDER BY after, id`,
          Date.now(),
        ),
      );

      const checkTime = (after: number) =>
        !Number.isFinite(after)
          ? refuse("Give `after` as an ISO 8601 time.")
          : after <= Date.now()
            ? refuse("Choose a time in the future.")
            : Effect.void;

      return FollowUps.of({
        add: (given, after, keepDays) =>
          Effect.gen(function* () {
            const note = given.trim();
            if (note === "") return yield* refuse("Say what to come back to.");
            if (note.length > MAX_NOTE_CHARS)
              return yield* refuse(`Keep the note under ${MAX_NOTE_CHARS} characters.`);
            yield* checkTime(after);
            if (after > Date.now() + MAX_DAYS_AHEAD * DAY_MS)
              return yield* refuse("Choose a time within a year.");
            if ((yield* open).length >= MAX_OPEN)
              return yield* refuse(`${MAX_OPEN} follow-ups are open already. Drop one first.`);
            const [made] = yield* query(
              "add follow-up",
              `INSERT INTO app_follow_ups (note, after, expires, created) VALUES (?, ?, ?, ?)
               RETURNING ${COLUMNS}`,
              note,
              after,
              after + keepDays * DAY_MS,
              Date.now(),
            );
            return made!;
          }),
        open,
        defer: (id, after) =>
          Effect.gen(function* () {
            yield* checkTime(after);
            const found = (yield* open).find((followUp) => followUp.id === id);
            if (!found) return yield* refuse(`No open follow-up #${id}.`);
            if (after >= found.expires)
              return yield* refuse(`#${id} lapses before then. Drop it, or add a new one.`);
            yield* sql.exec(
              "defer follow-up",
              `UPDATE app_follow_ups SET after = ? WHERE id = ?`,
              after,
              id,
            );
            return { ...found, after };
          }),
        drop: (id) =>
          sql
            .exec("drop follow-up", `DELETE FROM app_follow_ups WHERE id = ? RETURNING id`, id)
            .pipe(Effect.map((rows) => rows.length > 0)),
        closeDue: (at) =>
          sql
            .exec(
              "close follow-ups",
              `DELETE FROM app_follow_ups WHERE after <= ? OR expires <= ?`,
              at,
              at,
            )
            .pipe(Effect.asVoid),
      });
    }),
  );
}
