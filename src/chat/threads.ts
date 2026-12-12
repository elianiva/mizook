import { Activity, Attachment, type ChatMessage } from "@mizook/chat-sync";
import { Context, Effect, Layer, Schema } from "effect";
import type { StateError } from "../errors.ts";
import { Sql } from "../sql.ts";

const Row = Schema.Struct({
  id: Schema.Finite,
  role: Schema.String,
  text: Schema.String,
  at: Schema.Finite,
  request_id: Schema.NullOr(Schema.String),
  attachments: Schema.NullOr(Schema.fromJsonString(Schema.Array(Attachment))),
  turn_id: Schema.NullOr(Schema.String),
  activity: Schema.NullOr(Schema.fromJsonString(Activity)),
  error: Schema.NullOr(Schema.String),
});

const toMessage = (row: typeof Row.Type): ChatMessage => ({
  id: row.id,
  role: row.role === "agent" ? "agent" : "user",
  text: row.text,
  at: row.at,
  ...(row.request_id !== null && { requestId: row.request_id }),
  ...(row.attachments !== null && row.attachments.length > 0 && { attachments: row.attachments }),
  ...(row.turn_id !== null && { turnId: row.turn_id }),
  ...(row.activity !== null && { activity: row.activity }),
  ...(row.error !== null && { error: row.error }),
});

/** How many messages a thread opens with; older ones load as the reader scrolls up. */
export const PAGE = 60;
const COLUMNS = `id, role, text, at, request_id, attachments, turn_id, activity, error`;

export type NewMessage = Omit<ChatMessage, "id">;

/** Each web thread's transcript, kept by the agent that answers in it. */
export class WebThreads extends Context.Service<
  WebThreads,
  {
    /** The newest messages before `before` (all, when undefined), oldest first. */
    page(
      place: string,
      before?: number,
    ): Effect.Effect<{ messages: ReadonlyArray<ChatMessage>; hasOlder: boolean }, StateError>;
    append(place: string, message: NewMessage): Effect.Effect<ChatMessage, StateError>;
    byRequest(place: string, requestId: string): Effect.Effect<ChatMessage | undefined, StateError>;
    /** The newest message the user sent, to answer again. */
    lastUser(place: string): Effect.Effect<ChatMessage | undefined, StateError>;
    has(place: string): Effect.Effect<boolean, StateError>;
  }
>()("mizook/WebThreads") {
  static readonly layer = Layer.effect(
    WebThreads,
    Effect.gen(function* () {
      const sql = yield* Sql;
      const rows = sql.rows(Row);
      yield* sql.migrate("web_messages", [
        `CREATE TABLE IF NOT EXISTS web_messages (
             id INTEGER PRIMARY KEY AUTOINCREMENT,
             place TEXT NOT NULL,
             role TEXT NOT NULL,
             text TEXT NOT NULL,
             at INTEGER NOT NULL)`,
        `CREATE INDEX IF NOT EXISTS web_messages_place ON web_messages (place, id)`,
        `ALTER TABLE web_messages ADD COLUMN request_id TEXT`,
        `ALTER TABLE web_messages ADD COLUMN attachments TEXT`,
        `ALTER TABLE web_messages ADD COLUMN turn_id TEXT`,
        `ALTER TABLE web_messages ADD COLUMN activity TEXT`,
        `ALTER TABLE web_messages ADD COLUMN error TEXT`,
        `CREATE UNIQUE INDEX IF NOT EXISTS web_messages_request
           ON web_messages (place, request_id) WHERE request_id IS NOT NULL`,
      ]);

      const one = (operation: string, query: string, ...params: unknown[]) =>
        rows(operation, query, ...params).pipe(
          Effect.map((found) => (found[0] === undefined ? undefined : toMessage(found[0]))),
        );

      return WebThreads.of({
        page: (place, before) =>
          rows(
            "web page",
            `SELECT ${COLUMNS} FROM web_messages
             WHERE place = ? AND id < ? ORDER BY id DESC LIMIT ?`,
            place,
            before ?? Number.MAX_SAFE_INTEGER,
            PAGE + 1,
          ).pipe(
            Effect.map((found) => ({
              messages: found.slice(0, PAGE).map(toMessage).toReversed(),
              hasOlder: found.length > PAGE,
            })),
          ),
        append: (place, message) =>
          one(
            "web append",
            `INSERT INTO web_messages (place, role, text, at, request_id, attachments, turn_id, activity, error)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING ${COLUMNS}`,
            place,
            message.role,
            message.text,
            message.at,
            message.requestId ?? null,
            message.attachments === undefined ? null : JSON.stringify(message.attachments),
            message.turnId ?? null,
            message.activity === undefined ? null : JSON.stringify(message.activity),
            message.error ?? null,
          ).pipe(Effect.map((stored) => stored!)),
        byRequest: (place, requestId) =>
          one(
            "web by request",
            `SELECT ${COLUMNS} FROM web_messages WHERE place = ? AND request_id = ?`,
            place,
            requestId,
          ),
        lastUser: (place) =>
          one(
            "web last user",
            `SELECT ${COLUMNS} FROM web_messages WHERE place = ? AND role = 'user'
             ORDER BY id DESC LIMIT 1`,
            place,
          ),
        has: (place) =>
          sql
            .exec<{ n: number }>(
              "web has",
              `SELECT COUNT(*) AS n FROM (SELECT 1 FROM web_messages WHERE place = ? LIMIT 1)`,
              place,
            )
            .pipe(Effect.map((found) => (found[0]?.n ?? 0) > 0)),
      });
    }),
  );
}
