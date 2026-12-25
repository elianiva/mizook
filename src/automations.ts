import { Context, Effect, Layer, Schema, Semaphore } from "effect";
import { ScheduleError, StateError } from "./errors.ts";
import { Sql } from "./sql.ts";
import {
  ActionJson,
  firstFire,
  nextFire,
  NEVER,
  SpecJson,
  type Action,
  type Spec,
} from "./schedule.ts";

type EpochMsOrNever = number;

export interface Automation {
  readonly id: number;
  readonly spec: Spec;
  readonly action: Action;
  readonly nextAt: EpochMsOrNever;
  readonly active: boolean;
}

const Row = Schema.Struct({
  id: Schema.Finite,
  spec: SpecJson,
  action: ActionJson,
  next_at: Schema.Finite,
  active: Schema.Finite,
});

const toAutomation = (row: typeof Row.Type): Automation => ({
  id: row.id,
  spec: row.spec,
  action: row.action,
  nextAt: row.next_at,
  active: row.active === 1,
});

const COLUMNS = `id, spec, action, next_at, active`;

const HOUR = 3_600_000;

const firesByClock = (a: Automation) => a.nextAt < NEVER;

export class Automations extends Context.Service<
  Automations,
  {
    create(
      spec: Spec,
      action: Action,
      now: Date,
    ): Effect.Effect<Automation, ScheduleError | StateError>;
    readonly all: Effect.Effect<ReadonlyArray<Automation>, StateError>;
    get(id: number): Effect.Effect<Automation | undefined, StateError>;
    cancel(id: number): Effect.Effect<boolean, StateError>;
    pause(id: number): Effect.Effect<boolean, StateError>;
    resume(id: number, now: Date): Effect.Effect<boolean, ScheduleError | StateError>;
    claim(now: Date): Effect.Effect<ReadonlyArray<Automation>, StateError>;
    watchChanged(id: number, hash: string): Effect.Effect<boolean, StateError>;
    allow(now: Date, limit: number, key: string): Effect.Effect<boolean, StateError>;
    readonly nextAt: Effect.Effect<number | undefined, StateError>;
  }
>()("mizook/Automations") {
  static readonly layer = (moveAlarmEarlierTo: (at: number) => Promise<void> = async () => {}) =>
    Layer.effect(
      Automations,
      Effect.gen(function* () {
        const sql = yield* Sql;
        yield* sql.migrate("automations", [
          `CREATE TABLE IF NOT EXISTS app_automations (
             id INTEGER PRIMARY KEY AUTOINCREMENT, spec TEXT NOT NULL, action TEXT NOT NULL,
             next_at INTEGER NOT NULL, active INTEGER NOT NULL DEFAULT 1,
             created INTEGER NOT NULL, last_hash TEXT)`,
          `CREATE TABLE IF NOT EXISTS app_fires (at INTEGER NOT NULL, key TEXT NOT NULL)`,
        ]);
        const arm = (at: number) =>
          Effect.tryPromise({
            try: () => moveAlarmEarlierTo(at),
            catch: (cause) => new StateError({ operation: "arm", cause }),
          });

        const oneWakeAtATime = (yield* Semaphore.make(1)).withPermits(1);

        const query = sql.rows(Row, toAutomation);
        const all = query("all automations", `SELECT ${COLUMNS} FROM app_automations ORDER BY id`);
        const active = query(
          "active automations",
          `SELECT ${COLUMNS} FROM app_automations WHERE active = 1 ORDER BY next_at, id`,
        );

        const get = (id: number) =>
          query("get automation", `SELECT ${COLUMNS} FROM app_automations WHERE id = ?`, id).pipe(
            Effect.map((rows) => rows[0]),
          );

        return Automations.of({
          create: (spec, action, now) =>
            Effect.gen(function* () {
              const at = (yield* firstFire(spec, now)).getTime();
              const [made] = yield* query(
                "create automation",
                `INSERT INTO app_automations (spec, action, next_at, created) VALUES (?, ?, ?, ?)
                 RETURNING ${COLUMNS}`,
                yield* Schema.encodeEffect(SpecJson)(spec).pipe(
                  Effect.mapError((cause) => new StateError({ operation: "encode spec", cause })),
                ),
                yield* Schema.encodeEffect(ActionJson)(action).pipe(
                  Effect.mapError((cause) => new StateError({ operation: "encode action", cause })),
                ),
                at,
                now.getTime(),
              );
              yield* arm(at);
              return made!;
            }),
          all,
          get,
          cancel: (id) =>
            sql
              .exec(
                "cancel automation",
                `DELETE FROM app_automations WHERE id = ? RETURNING id`,
                id,
              )
              .pipe(Effect.map((rows) => rows.length > 0)),
          pause: (id) =>
            sql
              .exec(
                "pause automation",
                `UPDATE app_automations SET active = 0 WHERE id = ? AND active = 1 RETURNING id`,
                id,
              )
              .pipe(Effect.map((rows) => rows.length > 0)),
          resume: (id, now) =>
            Effect.gen(function* () {
              const found = yield* get(id);
              if (!found) return false;
              const next = yield* nextFire(found.spec, now);
              if (!next) {
                return yield* new ScheduleError({
                  reason: `automation #${id} has no next time; create a new one`,
                });
              }
              yield* sql.exec(
                "resume automation",
                `UPDATE app_automations SET active = 1, next_at = ? WHERE id = ?`,
                next.getTime(),
                id,
              );
              yield* arm(next.getTime());
              return true;
            }),
          claim: (now) =>
            oneWakeAtATime(
              Effect.gen(function* () {
                const due = (yield* active).filter((s) => s.nextAt <= now.getTime());
                for (const s of due) {
                  const nextSlot = yield* nextFire(s.spec, now).pipe(
                    Effect.orElseSucceed(() => undefined),
                  );
                  yield* nextSlot
                    ? sql.exec(
                        "advance automation",
                        `UPDATE app_automations SET next_at = ? WHERE id = ?`,
                        nextSlot.getTime(),
                        s.id,
                      )
                    : sql.exec(
                        "advance automation",
                        `UPDATE app_automations SET active = 0 WHERE id = ?`,
                        s.id,
                      );
                }
                return due;
              }),
            ),
          watchChanged: (id, hash) =>
            Effect.gen(function* () {
              const [row] = yield* sql.exec<{ last_hash: string | null }>(
                "watch",
                `SELECT last_hash FROM app_automations WHERE id = ?`,
                id,
              );
              yield* sql.exec(
                "watch",
                `UPDATE app_automations SET last_hash = ? WHERE id = ?`,
                hash,
                id,
              );
              return row?.last_hash != null && row.last_hash !== hash;
            }),
          allow: (now, limit, key) =>
            Effect.gen(function* () {
              yield* sql.exec(
                "rate limit",
                `DELETE FROM app_fires WHERE at < ?`,
                now.getTime() - HOUR,
              );
              const [counted] = yield* sql.exec<{ n: number }>(
                "rate limit",
                `SELECT COUNT(*) AS n FROM app_fires WHERE key = ?`,
                key,
              );
              if ((counted?.n ?? 0) >= limit) return false;
              yield* sql.exec(
                "rate limit",
                `INSERT INTO app_fires (at, key) VALUES (?, ?)`,
                now.getTime(),
                key,
              );
              return true;
            }),
          nextAt: Effect.map(active, (all) => all.find(firesByClock)?.nextAt),
        });
      }),
    );
}
