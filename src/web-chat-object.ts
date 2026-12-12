import { DurableObject } from "cloudflare:workers";
import { ProtocolError } from "@yielded/sync";
import { Cloudflare } from "@yielded/sync-platform-cloudflare";
import { Deferred, Effect } from "effect";
import { makeWebChatServer } from "./chat/web-chat-source.ts";
import type { Env } from "./env.ts";

/**
 * Schema version 2 dropped the transcripts from the snapshot and their events,
 * and the sync host refuses to open a source stored at another version. This
 * stamps the stored head with version 2 under a new authority generation, so
 * every replica takes a fresh snapshot instead of replaying version 1 events;
 * the private-state migration in `web-chat-source.ts` then keeps the old
 * transcripts for the agents to take.
 */
const startSchemaVersion2 = (sql: SqlStorage): void => {
  const table = sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sync_head'");
  if (table.toArray().length === 0) return;
  const row = sql
    .exec<{ value: string }>("SELECT value FROM sync_head WHERE singleton = 1")
    .toArray()[0];
  if (row === undefined) return;
  const head = JSON.parse(row.value) as {
    schemaVersion: number;
    position: { sourceAuthorityGeneration: string; cursor: number };
  };
  if (head.schemaVersion !== 1) return;
  const generation = crypto.randomUUID();
  const next = {
    ...head,
    schemaVersion: 2,
    position: { ...head.position, sourceAuthorityGeneration: generation },
  };
  sql.exec(
    "UPDATE sync_head SET generation = ?, value = ? WHERE singleton = 1",
    generation,
    JSON.stringify(next),
  );
  sql.exec("DELETE FROM sync_events");
};

/**
 * The web chat source. Its Durable Object storage, replay log, receipts, and
 * Effect RPC WebSocket all belong to this one object, so the browser replica
 * and the agent append through the same writer.
 */
export class WebChatObject extends DurableObject<Env> {
  private readonly ready: Promise<Cloudflare.Handlers>;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.transactionSync(() => startSchemaVersion2(ctx.storage.sql));
    const ready = Deferred.makeUnsafe<Cloudflare.Handlers, string>();
    this.ready = Effect.runPromise(Deferred.await(ready));
    const start = Effect.gen(function* () {
      const handlers = yield* Cloudflare.make(makeWebChatServer(env), ctx, {
        turnTimeoutMillis: 15_000,
      });
      yield* Deferred.succeed(ready, handlers);
      return yield* Effect.never;
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.gen(function* () {
          yield* Effect.logError("the web chat source could not start", cause);
          yield* Deferred.fail(ready, "The web chat source could not start.");
        }),
      ),
    );
    void Effect.runPromise(Effect.scoped(start).pipe(Effect.ignoreCause));
    void ctx.blockConcurrencyWhile(() =>
      Effect.runPromise(Effect.ignoreCause(Effect.promise(() => this.ready))),
    );
  }

  private awake: ReturnType<typeof setInterval> | undefined;

  /**
   * The sync host closes every socket when the object starts again after
   * hibernating, and a background tab pings only once a minute, so an idle
   * object would drop the browser on each ping. A pending timer stops the
   * object from hibernating while a socket is open; the pings keep it in memory.
   */
  private stayAwake(): void {
    if (this.awake !== undefined) return;
    this.awake = setInterval(() => {
      if (this.ctx.getWebSockets().length > 0) return;
      clearInterval(this.awake);
      this.awake = undefined;
    }, 30_000);
  }

  override async fetch(request: Request): Promise<Response> {
    const handlers = await this.ready;
    if (request.headers.get("upgrade")?.toLowerCase() === "websocket") this.stayAwake();
    return Effect.runPromise(
      handlers.fetch(request).pipe(
        Effect.catchIf(
          (error): error is ProtocolError => error instanceof ProtocolError,
          (error) => Effect.succeed(Cloudflare.errorResponse(error)),
        ),
      ),
    );
  }

  override async webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const handlers = await this.ready;
    await Effect.runPromise(handlers.webSocketMessage(socket, message));
  }

  override async webSocketClose(socket: WebSocket): Promise<void> {
    const handlers = await this.ready;
    await Effect.runPromise(handlers.webSocketClose(socket));
  }

  override async webSocketError(socket: WebSocket): Promise<void> {
    const handlers = await this.ready;
    await Effect.runPromise(handlers.webSocketError(socket));
  }
}
