import { Context, Effect, Layer, Schema, Semaphore } from "effect";
import { Settings } from "./config.ts";
import { type ScheduleError, type StateError, ToolError } from "./errors.ts";
import { describeFollowUp, type FollowUp, FollowUps } from "./follow-ups.ts";
import { nextFire } from "./schedule.ts";
import { Sql } from "./sql.ts";
import { State } from "./state.ts";

const HOUR_MS = 3_600_000;

export const DAY_STARTS_AT_HOUR = 9;
export const DAY_ENDS_AT_HOUR = 21;
const QUIET_AFTER_USER_MS = HOUR_MS / 2;
const BETWEEN_CHECK_INS_MS = HOUR_MS;
/** Doubles for each check-in in a row the user did not write after. */
const BETWEEN_MESSAGES_MS = 6 * HOUR_MS;
const LONGEST_BETWEEN_MESSAGES_MS = 7 * 24 * HOUR_MS;
const MAX_NOTE_CHARS = 500;
const RECENT_SHOWN = 5;

const PLACE_META_KEY = "check_in_place";
const HEARD_META_KEY = "last_heard";

const CheckInStatus = Schema.Literals(["running", "spoke", "quiet", "failed"]);

const Row = Schema.Struct({
  id: Schema.Finite,
  started: Schema.Finite,
  status: CheckInStatus,
  note: Schema.String,
});
export type CheckIn = typeof Row.Type;

interface Facts {
  /** When the soonest open follow-up may be raised. */
  readonly followUpAt: number | undefined;
  readonly heardAt: number;
  readonly startedAt: number;
  readonly spokeAt: number;
  /** Check-ins in a row that spoke and got no message after. */
  readonly unanswered: number;
  readonly timezone: string;
}

/**
 * When the agent may next check in, or undefined when it has no reason to. A reason is a follow-up
 * that comes due, or, on the morning after the user last wrote, a look over what they said.
 */
export const nextCheckIn = (facts: Facts): Effect.Effect<number | undefined, ScheduleError> =>
  Effect.gen(function* () {
    const { followUpAt, heardAt, startedAt, spokeAt, unanswered, timezone } = facts;
    const morningAfter = (at: number) =>
      nextFire(
        { kind: "cron", expr: `0 ${DAY_STARTS_AT_HOUR} * * *`, timezone },
        new Date(at),
      ).pipe(Effect.map((date) => date?.getTime()));
    const reviewAt = heardAt > startedAt ? yield* morningAfter(heardAt) : undefined;
    const reasons = [followUpAt, reviewAt].filter((at) => at !== undefined);
    if (reasons.length === 0) return undefined;
    const silence = Math.min(BETWEEN_MESSAGES_MS * 2 ** unanswered, LONGEST_BETWEEN_MESSAGES_MS);
    const at = Math.max(
      Math.min(...reasons),
      heardAt + QUIET_AFTER_USER_MS,
      startedAt + BETWEEN_CHECK_INS_MS,
      spokeAt + silence,
    );
    const hour = Number(
      new Intl.DateTimeFormat("en-GB", {
        timeZone: timezone,
        hour: "2-digit",
        hourCycle: "h23",
      }).format(at),
    );
    return hour >= DAY_STARTS_AT_HOUR && hour < DAY_ENDS_AT_HOUR ? at : yield* morningAfter(at);
  });

const checkInPrompt = (due: ReadonlyArray<FollowUp>, timezone: string): string =>
  `[check-in] The user did not write this. You woke up on your own to see whether something deserves a message now.

${due.length === 0 ? "No follow-up is due." : `Follow-ups that are due:\n${due.map((f) => `- ${describeFollowUp(f, timezone)}`).join("\n")}`}

Find the latest word on each due follow-up in the view, and look for anything else left open. Then do one of these:
- Call send_to_user once, with up to 3 bubbles, when the user would be glad to hear it now: a due follow-up that is still open, or a deadline, outcome or change they have not seen. Look facts up before you state them. Say what it goes back to, such as "you said the visa interview was today".
- When a better moment comes later, defer the follow-up to it. Add a follow-up for an open matter that has none.
- Otherwise send nothing, which is how most check-ins end. Send nothing for a greeting, a recap, or a matter they settled or let go.

A due follow-up closes when this turn ends, unless you defer it. Here you can only read: the memory, files, web, executor and followups tools work, and so do agents.ask and automations.list. When something needs doing, offer it and let the user answer. End with one sentence on why you wrote or stayed quiet; it goes to a log that the user can open, not to the chat.`;

export class CheckIns extends Context.Service<
  CheckIns,
  {
    /** Where the agent may write first; undefined while check-ins are off. */
    readonly place: Effect.Effect<string | undefined, StateError>;
    turnOn(place: string): Effect.Effect<void, StateError>;
    readonly turnOff: Effect.Effect<void, StateError>;
    /** Notes that the user wrote: it answers earlier check-ins and silences a running one. */
    readonly heard: Effect.Effect<void, StateError>;
    readonly nextAt: Effect.Effect<number | undefined, StateError>;
    /** Starts a check-in when one may start now, and gives its place and prompt. */
    readonly begin: Effect.Effect<
      { readonly id: number; readonly place: string; readonly prompt: string } | undefined,
      StateError
    >;
    /** Sends the running check-in's one message, or refuses when it may not speak. */
    speak<E>(send: Effect.Effect<void, E>): Effect.Effect<void, E | StateError | ToolError>;
    /** Ends the running check-in and closes the follow-ups it dealt with. */
    end(status: "quiet" | "failed", note: string): Effect.Effect<void, StateError>;
    readonly recent: Effect.Effect<ReadonlyArray<CheckIn>, StateError>;
  }
>()("mizook/CheckIns") {
  static readonly layer = Layer.effect(
    CheckIns,
    Effect.gen(function* () {
      const sql = yield* Sql;
      const state = yield* State;
      const followUps = yield* FollowUps;
      const { timezone } = yield* Settings;
      yield* sql.migrate("check-ins", [
        `CREATE TABLE IF NOT EXISTS app_check_ins (
           id INTEGER PRIMARY KEY AUTOINCREMENT, started INTEGER NOT NULL,
           status TEXT NOT NULL, note TEXT NOT NULL DEFAULT '')`,
      ]);
      const query = sql.rows(Row);
      const oneStartAtATime = (yield* Semaphore.make(1)).withPermits(1);

      const recent = query(
        "recent check-ins",
        `SELECT id, started, status, note FROM app_check_ins ORDER BY id DESC LIMIT ?`,
        RECENT_SHOWN,
      );
      const latest = Effect.map(recent, (rows) => rows[0]);
      const place = state.meta(PLACE_META_KEY);
      const heardAt = Effect.map(state.meta(HEARD_META_KEY), (at) => Number(at ?? "0"));
      const heard = Effect.suspend(() => state.setMeta(HEARD_META_KEY, String(Date.now())));

      const setStatus = (id: number, status: CheckIn["status"], note: string) =>
        sql.exec(
          "set check-in status",
          `UPDATE app_check_ins SET status = ?, note = ? WHERE id = ?`,
          status,
          note.trim().slice(0, MAX_NOTE_CHARS),
          id,
        );

      const nextAt = Effect.gen(function* () {
        if ((yield* place) === undefined) return undefined;
        const heardLast = yield* heardAt;
        const [spoken] = yield* sql.exec<{ last: number | null; unanswered: number }>(
          "spoken check-ins",
          `SELECT MAX(started) AS last, COUNT(CASE WHEN started > ? THEN 1 END) AS unanswered
           FROM app_check_ins WHERE status = 'spoke'`,
          heardLast,
        );
        return yield* nextCheckIn({
          followUpAt: (yield* followUps.open)[0]?.after,
          heardAt: heardLast,
          startedAt: (yield* latest)?.started ?? 0,
          spokeAt: spoken?.last ?? 0,
          unanswered: spoken?.unanswered ?? 0,
          timezone,
        }).pipe(Effect.orDie);
      });

      return CheckIns.of({
        place,
        turnOn: (where) => Effect.andThen(state.setMeta(PLACE_META_KEY, where), heard),
        turnOff: state.deleteMeta(PLACE_META_KEY),
        heard,
        nextAt,
        begin: oneStartAtATime(
          Effect.gen(function* () {
            const now = Date.now();
            const where = yield* place;
            const at = yield* nextAt;
            if (where === undefined || at === undefined || at > now) return undefined;
            yield* sql.exec(
              "fail lost check-ins",
              `UPDATE app_check_ins SET status = 'failed', note = 'A restart cut it off.'
               WHERE status = 'running'`,
            );
            const [made] = yield* query(
              "begin check-in",
              `INSERT INTO app_check_ins (started, status) VALUES (?, 'running')
               RETURNING id, started, status, note`,
              now,
            );
            const due = (yield* followUps.open).filter((followUp) => followUp.after <= now);
            return { id: made!.id, place: where, prompt: checkInPrompt(due, timezone) };
          }),
        ),
        speak: (send) =>
          Effect.gen(function* () {
            const current = yield* latest;
            if (current?.status !== "running")
              return yield* new ToolError({ reason: "this check-in already sent its message" });
            if ((yield* place) === undefined)
              return yield* new ToolError({
                reason: "the user turned check-ins off; send nothing",
              });
            if ((yield* heardAt) >= current.started)
              return yield* new ToolError({
                reason: "the user just wrote, so another turn is answering them; send nothing",
              });
            yield* setStatus(current.id, "spoke", "");
            yield* send.pipe(
              Effect.tapError(() => setStatus(current.id, "failed", "The message did not arrive.")),
            );
          }),
        end: (status, note) =>
          Effect.gen(function* () {
            const current = yield* latest;
            if (current === undefined) return;
            const spoke = current.status === "spoke";
            if (spoke || current.status === "running")
              yield* setStatus(current.id, spoke ? "spoke" : status, note);
            const cutShortByUser = (yield* heardAt) >= current.started;
            if (spoke || (current.status === "running" && status === "quiet" && !cutShortByUser))
              yield* followUps.closeDue(current.started);
          }),
        recent,
      });
    }),
  );
}
