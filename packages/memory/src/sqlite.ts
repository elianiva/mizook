import { Effect, Layer, Schema } from "effect";
import { StoreError } from "./errors.ts";
import { Store } from "./store.ts";
import type { Kind, Message, Node, PersistedViews } from "./types.ts";

const SearchRow = Schema.Struct({
  i: Schema.Finite,
  kind: Schema.Literals(["user", "agent", "tool", "echo", "note"]),
  date: Schema.String,
  snippet: Schema.String,
});
const decodeSearch = Schema.decodeUnknownEffect(Schema.Array(SearchRow));

interface SqlExecutor {
  all<T = Record<string, unknown>>(sql: string, ...params: unknown[]): T[] | Promise<T[]>;
}

export interface SqlDriver extends SqlExecutor {
  /** Commits what `f` ran on its own executor when `f` resolves, and rolls it back when it rejects. */
  transaction<A>(f: (sql: SqlExecutor) => Promise<A>): Promise<A>;
}

const countMessages = async (sql: SqlExecutor) =>
  (await sql.all<{ n: number }>(`SELECT COUNT(*) AS n FROM mem_messages`))[0]?.n ?? 0;

const insertMessage = async (sql: SqlExecutor, m: Message) => {
  await sql.all(
    `INSERT INTO mem_messages (i, kind, text, size, date) VALUES (?, ?, ?, ?, ?)`,
    m.i,
    m.kind,
    m.text,
    m.size,
    m.date,
  );
};

const insertNode = async (sql: SqlExecutor, n: Node) => {
  await sql.all(
    `INSERT OR IGNORE INTO mem_nodes (l, i, text, size) VALUES (?, ?, ?, ?)`,
    n.l,
    n.i,
    n.text,
    n.size,
  );
};

const writeViews = async (sql: SqlExecutor, views: PersistedViews) => {
  await sql.all(
    `INSERT INTO mem_views (id, json) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET json = excluded.json`,
    JSON.stringify(views),
  );
};

export const sqliteStore = (sql: SqlDriver): Layer.Layer<Store, StoreError> =>
  Layer.effect(
    Store,
    Effect.gen(function* () {
      const run = <A>(operation: string, f: () => A | Promise<A>) =>
        Effect.tryPromise({
          try: async () => f(),
          catch: (cause) => new StoreError({ operation, cause }),
        });

      yield* run("migrate", async () => {
        await sql.all(
          `CREATE TABLE IF NOT EXISTS mem_messages (
             i INTEGER PRIMARY KEY, kind TEXT NOT NULL, text TEXT NOT NULL,
             size INTEGER NOT NULL, date TEXT NOT NULL)`,
        );
        await sql.all(
          `CREATE TABLE IF NOT EXISTS mem_nodes (
             l INTEGER NOT NULL, i INTEGER NOT NULL, text TEXT NOT NULL,
             size INTEGER NOT NULL, PRIMARY KEY (l, i))`,
        );
        await sql.all(
          `CREATE TABLE IF NOT EXISTS mem_views (id INTEGER PRIMARY KEY CHECK (id = 1), json TEXT NOT NULL)`,
        );
        await sql.all(
          `CREATE VIRTUAL TABLE IF NOT EXISTS mem_messages_fts USING fts5(
             text, content='mem_messages', content_rowid='i', tokenize='trigram')`,
        );
        await sql.all(
          `CREATE TRIGGER IF NOT EXISTS mem_messages_ai AFTER INSERT ON mem_messages BEGIN
             INSERT INTO mem_messages_fts(rowid, text) VALUES (new.i, new.text);
           END`,
        );
      });

      const scanForTermsTooShortForTrigrams = (text: string, limit: number) =>
        sql.all(
          `SELECT i, kind, date, substr(text, 1, 400) AS snippet
           FROM mem_messages WHERE lower(text) LIKE lower(?)
           ORDER BY i LIMIT ?`,
          `%${text}%`,
          limit,
        );

      const search = (query: string, limit: number) =>
        run("search", async () => {
          const text = query.trim();
          if (text === "") return [];
          const quotedFtsTerms = text.split(/\s+/).map((term) => `"${term.replaceAll('"', '""')}"`);
          const hits = await sql.all(
            `SELECT m.i, m.kind, m.date,
               snippet(mem_messages_fts, 0, '[', ']', '...', 16) AS snippet
             FROM mem_messages_fts
             JOIN mem_messages m ON m.i = mem_messages_fts.rowid
             WHERE mem_messages_fts MATCH ?
             ORDER BY rank
             LIMIT ?`,
            quotedFtsTerms.join(" AND "),
            limit,
          );
          if (hits.length > 0) return hits;
          return scanForTermsTooShortForTrigrams(text, limit);
        }).pipe(
          Effect.flatMap(decodeSearch),
          Effect.mapError((cause) =>
            cause instanceof StoreError ? cause : new StoreError({ operation: "search", cause }),
          ),
        );

      return Store.of({
        messageCount: run("messageCount", () => countMessages(sql)),
        appendMessage: (message) => run("appendMessage", () => insertMessage(sql, message)),
        putNode: (node) => run("putNode", () => insertNode(sql, node)),
        saveViews: (views) => run("saveViews", () => writeViews(sql, views)),
        getMessage: (i) =>
          run("getMessage", async () => {
            const row = (
              await sql.all<Omit<Message, "kind"> & { kind: string }>(
                `SELECT i, kind, text, size, date FROM mem_messages WHERE i = ?`,
                i,
              )
            )[0];
            return row && ({ ...row, kind: row.kind as Kind } satisfies Message);
          }),
        search,
        getNode: (l, i) =>
          run(
            "getNode",
            async () =>
              (
                await sql.all<Node>(
                  `SELECT l, i, text, size FROM mem_nodes WHERE l = ? AND i = ?`,
                  l,
                  i,
                )
              )[0],
          ),
        nodeSizes: run("nodeSizes", () =>
          sql.all<{ l: number; i: number; size: number }>(`SELECT l, i, size FROM mem_nodes`),
        ),
        loadViews: run("loadViews", async () => {
          const row = (
            await sql.all<{ json: string }>(`SELECT json FROM mem_views WHERE id = 1`)
          )[0];
          return row && (JSON.parse(row.json) as PersistedViews);
        }),
        messagesFrom: (from, limit) =>
          run("messagesFrom", async () =>
            (
              await sql.all<Omit<Message, "kind"> & { kind: string }>(
                `SELECT i, kind, text, size, date FROM mem_messages WHERE i >= ? ORDER BY i LIMIT ?`,
                from,
                limit,
              )
            ).map((row) => ({ ...row, kind: row.kind as Kind }) satisfies Message),
          ),
        nodesAfter: (after, limit) =>
          run("nodesAfter", () =>
            sql.all<Node>(
              `SELECT l, i, text, size FROM mem_nodes WHERE (l, i) > (?, ?) ORDER BY l, i LIMIT ?`,
              after?.l ?? -1,
              after?.i ?? -1,
              limit,
            ),
          ),
        restore: (snapshot) =>
          run("restore", () =>
            sql.transaction(async (tx) => {
              if ((await countMessages(tx)) > 0) return false;
              for (const message of snapshot.messages) await insertMessage(tx, message);
              for (const node of snapshot.nodes) await insertNode(tx, node);
              if (snapshot.views) await writeViews(tx, snapshot.views);
              return true;
            }),
          ).pipe(
            Effect.filterOrFail(
              (restored) => restored,
              () => new StoreError({ operation: "restore", cause: "the store is not empty" }),
            ),
            Effect.asVoid,
          ),
      });
    }),
  );
