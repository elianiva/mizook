import { Store, sqliteStore } from "@mizook/memory";
import { Arbitrary, Effect, Exit, Layer, Schema, Stream } from "effect";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vite-plus/test";
import { Sql } from "../src/sql.ts";
import { Artifacts } from "../src/artifacts.ts";
import { Backup, MAX_RESTORE_BYTES } from "../src/backup.ts";
import { BlobError } from "../src/errors.ts";
import { Blobs } from "../src/blobs.ts";
import { fakeSelf, fakeSettings } from "./fake-host.ts";
import { Intents } from "../src/intents.ts";
import { Policies } from "../src/policies.ts";
import { Skills } from "../src/skills.ts";
import { State } from "../src/state.ts";
import { tarEnd, tarEntry } from "../src/tar.ts";
import { chars, int, oneOf, property, text } from "./property.ts";
import { driverOf } from "./sqlite.ts";

const channel = (blobs: Layer.Layer<Blobs>, sql = driverOf(new DatabaseSync(":memory:"))) => {
  return Backup.layer.pipe(
    Layer.provideMerge(Artifacts.layer),
    Layer.provideMerge(Skills.layer),
    Layer.provideMerge(Intents.layer),
    Layer.provideMerge(Policies.layer),
    Layer.provideMerge(State.layer),
    Layer.provideMerge(sqliteStore(sql)),
    Layer.provide(Sql.layer(sql)),
    Layer.provideMerge(blobs),
    Layer.provide(fakeSettings),
    Layer.provide(fakeSelf),
  );
};

const storeContents = Effect.gen(function* () {
  const store = yield* Store;
  return {
    messages: yield* store.messagesFrom(0, Number.MAX_SAFE_INTEGER),
    nodes: yield* store.nodesAfter(undefined, Number.MAX_SAFE_INTEGER),
    views: yield* store.loadViews,
  };
});

const archiveBytes = Effect.flatMap(Backup, (backup) => Stream.mkUint8Array(backup.archive));

/** Restores this agent from `tar`, saved as another agent's backup. */
const restoreTar = (tar: Uint8Array) =>
  Effect.gen(function* () {
    const key = "backup/agent:other/2026-01-01T00:00:00.000Z.tar";
    yield* (yield* Blobs).put(key, tar);
    return yield* (yield* Backup).restore(key);
  });

const tarOf = (files: Record<string, string>) =>
  Effect.forEach(Object.entries(files), ([name, content]) => tarEntry(name, content, 0)).pipe(
    Effect.map((entries) => new Uint8Array(Buffer.concat([...entries.flat(), tarEnd()]))),
  );

/** Text a skill or intent accepts: not blank, nothing to trim, within every limit. */
const words = chars("abc xyz", 0, 30).pipe(Arbitrary.map((inner) => `w${inner}w`));
const distinctBy = <A>(items: ReadonlyArray<A>, key: (a: A) => string) =>
  new Set(items.map(key)).size === items.length;

const DAY = 86_400_000;
const START = Date.UTC(2026, 0, 1);

const messages = Arbitrary.array(
  Arbitrary.all({
    kind: oneOf(["user", "agent", "tool", "echo", "note"]),
    text,
    gap: int(0, 3 * DAY),
  }),
  { minLength: 1, maxLength: 6 },
).pipe(
  Arbitrary.map((drafts) => {
    let at = START;
    return drafts.map(({ kind, text, gap }, i) => {
      at += gap;
      return {
        i,
        kind,
        text,
        size: new TextEncoder().encode(text).length,
        date: new Date(at).toISOString(),
      };
    });
  }),
);

const channelContents = Arbitrary.all({
  messages,
  nodes: Arbitrary.array(Arbitrary.all({ l: int(1, 3), i: int(0, 3), text }), {
    maxLength: 4,
  }).pipe(Arbitrary.filter((nodes) => distinctBy(nodes, (n) => `${n.l}:${n.i}`))),
  view: Arbitrary.array(Arbitrary.all([int(0, 3), int(0, 5)]), { maxLength: 4 }),
  pending: Arbitrary.schema(Schema.Boolean),
  settings: Arbitrary.array(Arbitrary.all({ key: chars("abcdef", 1, 6), value: text }), {
    maxLength: 4,
  }).pipe(Arbitrary.filter((s) => distinctBy(s, (x) => x.key))),
  skills: Arbitrary.array(
    Arbitrary.all({
      name: chars("abcdef-", 1, 8).pipe(Arbitrary.filter((name) => !name.startsWith("-"))),
      description: words,
      body: words,
      pinned: Arbitrary.schema(Schema.Boolean),
    }),
    { maxLength: 3 },
  ).pipe(Arbitrary.filter((s) => distinctBy(s, (x) => x.name))),
  intents: Arbitrary.array(
    Arbitrary.all({
      description: words,
      triggers: Arbitrary.array(chars("abcxyz", 1, 8), { minLength: 1, maxLength: 3 }),
      expiresIn: int(DAY, 30 * DAY),
      cooldown: int(0, DAY),
      maxFires: int(1, 9),
    }),
    { maxLength: 3 },
  ),
  policies: Arbitrary.array(
    Arbitrary.all({
      match: oneOf(["gmail.send", "web.*", "agents.manage", "*"]),
      decision: oneOf(["allow", "ask", "deny"]),
    }),
    { maxLength: 5 },
  ),
  artifacts: Arbitrary.array(
    Arbitrary.all({
      name: chars("abcxyz019.-", 1, 12).pipe(Arbitrary.filter((n) => /^[a-z0-9]/.test(n))),
      content: text,
      data: Arbitrary.array(Arbitrary.all({ key: chars("abK._-1", 1, 6), value: text }), {
        maxLength: 3,
      }).pipe(Arbitrary.filter((d) => distinctBy(d, (x) => x.key))),
    }),
    { maxLength: 3 },
  ).pipe(Arbitrary.filter((a) => distinctBy(a, (x) => x.name))),
});

property(
  "an archive restores any channel into an empty one: log, nodes, view, settings, skills, intents, policies, artifacts and their data; a second restore is refused",
  channelContents,
  (contents) => {
    const shared = Layer.build(Blobs.memory).pipe(Effect.map((c) => Layer.succeedContext(c)));
    return Effect.scoped(
      Effect.gen(function* () {
        const blobs = yield* shared;
        const source = yield* Layer.build(channel(blobs));
        const exported = yield* Effect.gen(function* () {
          const store = yield* Store;
          const state = yield* State;
          const skills = yield* Skills;
          const intents = yield* Intents;
          const policies = yield* Policies;
          const artifacts = yield* Artifacts;
          for (const m of contents.messages) yield* store.appendMessage(m);
          for (const n of contents.nodes)
            yield* store.putNode({ ...n, size: new TextEncoder().encode(n.text).length });
          yield* store.saveViews({
            chat: { lines: contents.view, pending: contents.pending },
            compaction: { lines: [], pending: false },
          });
          for (const { key, value } of contents.settings)
            yield* state.setMeta(`setting:${key}`, value);
          for (const s of contents.skills) {
            yield* skills.save(s.name, s.description, s.body);
            if (s.pinned) yield* skills.pin(s.name);
          }
          for (const i of contents.intents) {
            yield* intents.create({ ...i, expires: Date.now() + i.expiresIn });
          }
          for (const p of contents.policies) yield* policies.add(p.match, p.decision);
          for (const a of contents.artifacts) {
            yield* artifacts.publish("telegram:-1:5", a.name, a.content, "text/plain");
            for (const { key, value } of a.data)
              yield* artifacts.data.set(a.name, key, JSON.stringify(value));
          }
          return {
            tar: yield* archiveBytes,
            snapshot: yield* storeContents,
            intents: (yield* intents.list).map((intent) => ({ ...intent, id: 0 })),
          };
        }).pipe(Effect.provide(source));

        expect(exported.snapshot.messages).toEqual(contents.messages);

        const target = yield* Layer.build(channel(blobs));
        yield* Effect.gen(function* () {
          yield* restoreTar(exported.tar);
          expect(yield* storeContents).toEqual(exported.snapshot);
          expect(yield* (yield* State).settings).toEqual(
            Object.fromEntries(contents.settings.map(({ key, value }) => [key, value])),
          );
          const byName = <A extends { name: string }>(items: ReadonlyArray<A>) =>
            [...items].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
          expect(
            (yield* (yield* Skills).list).map(({ name, description, body, pinned }) => ({
              name,
              description,
              body,
              pinned,
            })),
          ).toEqual(byName(contents.skills));
          expect((yield* (yield* Intents).list).map((intent) => ({ ...intent, id: 0 }))).toEqual(
            exported.intents,
          );
          expect(
            exported.intents.map((i) => [i.description, i.triggers, i.maxFires, i.state]),
          ).toEqual(contents.intents.map((i) => [i.description, i.triggers, i.maxFires, "armed"]));
          const distinctPolicies = contents.policies.filter(
            (p, index) =>
              contents.policies.findIndex(
                (q) => q.match === p.match && q.decision === p.decision,
              ) === index,
          );
          expect(
            (yield* (yield* Policies).list).map(({ match, decision }) => ({ match, decision })),
          ).toEqual(distinctPolicies);
          const artifacts = yield* Artifacts;
          expect((yield* artifacts.list).map((a) => a.name)).toEqual(
            byName(contents.artifacts).map((a) => a.name),
          );
          for (const a of contents.artifacts) {
            expect((yield* artifacts.source(a.name)).text).toBe(a.content);
            expect(yield* artifacts.data.list(a.name)).toEqual(
              Object.fromEntries(a.data.map(({ key, value }) => [key, JSON.stringify(value)])),
            );
          }
          expect(Exit.isFailure(yield* Effect.exit(restoreTar(exported.tar)))).toBe(true);
        }).pipe(Effect.provide(target));
      }),
    );
  },
  { runs: 20 },
);

/** Archives what `fill` puts into one agent and restores it into another, which `check` reads. */
const backedUp = <A, E, B, F>(
  fill: Effect.Effect<A, E, Artifacts>,
  check: Effect.Effect<B, F, Artifacts | Blobs>,
) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const source = yield* Layer.build(channel(Blobs.memory));
        const tar = yield* Effect.andThen(fill, archiveBytes).pipe(Effect.provide(source));
        const target = yield* Layer.build(channel(Blobs.memory));
        yield* restoreTar(tar).pipe(Effect.andThen(check), Effect.provide(target));
      }),
    ),
  );

test("an image comes back from a backup byte for byte", () => {
  const image = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10, 255, 254, 0, 128);
  return backedUp(
    Artifacts.use((artifacts) => artifacts.publishBytes("c", "shot", image, "image/png")),
    Effect.gen(function* () {
      const [shot] = yield* (yield* Artifacts).list;
      expect((yield* (yield* Blobs).get(`a/${shot!.token}`))!.body).toEqual(image);
    }),
  );
});

test("a restored artifact keeps its visibility, on its row and on its public copy", () =>
  backedUp(
    Effect.gen(function* () {
      const artifacts = yield* Artifacts;
      yield* artifacts.publish("c", "open", "x", "text/plain");
      yield* artifacts.publish("c", "secret", "x", "text/plain");
      yield* artifacts.setVisibility("secret", "private");
    }),
    Effect.gen(function* () {
      const blobs = yield* Blobs;
      const found = yield* (yield* Artifacts).list;
      expect(found.map((a) => [a.name, a.visibility])).toEqual([
        ["open", "public"],
        ["secret", "private"],
      ]);
      for (const a of found)
        expect((yield* blobs.get(`a/${a.token}`))!.meta.visibility).toBe(a.visibility);
    }),
  ));

test("an artifact from an archive that never recorded visibility comes back private", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const tar = yield* tarOf({
        "artifacts.json": JSON.stringify([{ name: "old", contentType: "text/plain" }]),
        "artifacts/old": "x",
      });
      yield* restoreTar(tar);
      expect((yield* (yield* Artifacts).list).map((a) => a.visibility)).toEqual(["private"]);
    }).pipe(Effect.provide(channel(Blobs.memory))),
  ));

property(
  "a backup is taken the first time a day has passed since the last one, and only the newest fourteen are kept",
  Arbitrary.all({
    start: int(START, START + 365 * DAY),
    gaps: Arbitrary.array(
      int(0, 4).pipe(
        Arbitrary.flatMap((pick) =>
          pick === 4 ? int(0, 3 * DAY) : Arbitrary.Constant([0, 1, DAY - 1, DAY][pick]!),
        ),
      ),
      { maxLength: 24 },
    ),
  }),
  ({ start, gaps }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const ctx = yield* Layer.build(channel(Blobs.memory));
        yield* Effect.gen(function* () {
          const backup = yield* Backup;
          const blobs = yield* Blobs;
          let now = start;
          expect(yield* backup.backupIfDue(now)).toBe(false);
          let due = now + DAY;
          const taken: Array<number> = [];
          for (const gap of gaps) {
            now += gap;
            const expected = now >= due;
            expect(yield* backup.backupIfDue(now)).toBe(expected);
            if (expected) {
              taken.push(now);
              due = now + DAY;
            }
          }
          expect(yield* blobs.list("backup/")).toEqual(
            taken.slice(-14).map((at) => `backup/agent:a1/${new Date(at).toISOString()}.tar`),
          );
          expect(yield* backup.nextBackupAt).toBe(due);
        }).pipe(Effect.provide(ctx));
      }),
    ),
  { runs: 30 },
);

test("a memory larger than a page backs up a page at a time and restores whole", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const blobs = yield* Layer.build(Blobs.memory).pipe(
          Effect.map((c) => Layer.succeedContext(c)),
        );
        const source = yield* Layer.build(channel(blobs));
        const original = yield* Effect.gen(function* () {
          const store = yield* Store;
          const backup = yield* Backup;
          for (let i = 0; i < 451; i++)
            yield* store.appendMessage({
              i,
              kind: i % 2 === 0 ? "user" : "agent",
              text: `message ${i} ${"é".repeat(i % 7)}`,
              size: 0,
              date: new Date(START + i * 60_000).toISOString(),
            });
          for (let l = 0; l < 3; l++)
            for (let i = 0; i < 150; i++)
              yield* store.putNode({ l, i, text: `node ${l}:${i}`, size: 0 });
          yield* backup.backupIfDue(START);
          expect(yield* backup.backupIfDue(START + DAY)).toBe(true);
          return yield* storeContents;
        }).pipe(Effect.provide(source));

        const target = yield* Layer.build(channel(blobs));
        yield* Effect.gen(function* () {
          const [key] = yield* (yield* Blobs).list("backup/");
          yield* (yield* Backup).restore(key!);
          const restored = yield* storeContents;
          expect(restored.messages).toEqual(original.messages);
          expect(restored.nodes).toEqual(original.nodes);
        }).pipe(Effect.provide(target));
      }),
    ),
  ));

test("a backup that cannot be uploaded waits a day before the next try", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const failingUploads = Layer.effect(
          Blobs,
          Effect.map(Blobs, (blobs) =>
            Blobs.of({
              ...blobs,
              putStream: () => Effect.fail(new BlobError({ operation: "put", cause: "down" })),
            }),
          ),
        ).pipe(Layer.provide(Blobs.memory));
        const ctx = yield* Layer.build(channel(failingUploads));
        yield* Effect.gen(function* () {
          const backup = yield* Backup;
          yield* backup.backupIfDue(START);
          const failed = yield* Effect.exit(backup.backupIfDue(START + DAY));
          expect(Exit.isFailure(failed)).toBe(true);
          expect(yield* backup.nextBackupAt).toBe(START + 2 * DAY);
          expect(yield* backup.backupIfDue(START + DAY + 1)).toBe(false);
        }).pipe(Effect.provide(ctx));
      }),
    ),
  ));

const line = (i: number) =>
  `${JSON.stringify({ i, kind: "user", text: `m${i}`, size: 2, date: "2026-01-01T00:00:00Z" })}\n`;
const smallAgent = {
  "main/0.jsonl": line(0) + line(1) + line(2),
  "settings.json": JSON.stringify({ timezone: "Asia/Jakarta" }),
  "intents.json": JSON.stringify([
    {
      description: "remind",
      triggers: ["launch"],
      created: 1,
      expires: 2,
      cooldown: 0,
      maxFires: 1,
      fireCount: 0,
      lastFired: null,
      state: "armed",
    },
  ]),
};

test("a restore that stops halfway through the messages leaves none, and works when run again", () => {
  const driver = driverOf(new DatabaseSync(":memory:"));
  let insertsBeforeFailure = 2;
  const failsOnce: typeof driver = {
    all: (query, ...params) => driver.all(query, ...params),
    transaction: (f) =>
      driver.transaction((tx) =>
        f({
          all: (query, ...params) => {
            if (query.includes("INTO mem_messages") && insertsBeforeFailure-- === 0)
              throw new BlobError({ operation: "disk", cause: "full" });
            return tx.all(query, ...params);
          },
        }),
      ),
  };
  return Effect.runPromise(
    Effect.gen(function* () {
      const tar = yield* tarOf(smallAgent);
      expect(Exit.isFailure(yield* Effect.exit(restoreTar(tar)))).toBe(true);
      expect((yield* storeContents).messages).toEqual([]);

      expect(yield* restoreTar(tar)).toEqual({ messages: 3, skipped: [] });
      expect((yield* storeContents).messages.map((m) => m.text)).toEqual(["m0", "m1", "m2"]);
      expect(yield* (yield* Intents).list).toHaveLength(1);
    }).pipe(Effect.provide(channel(Blobs.memory, failsOnce))),
  );
});

test("a refused restore writes nothing: the agent has messages, or the archive is damaged or too large", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const refused = (tar: Uint8Array) =>
        Effect.gen(function* () {
          const error = yield* Effect.flip(restoreTar(tar));
          expect(yield* (yield* State).settings).toEqual({});
          expect(yield* (yield* Intents).list).toEqual([]);
          return error._tag;
        });
      expect(yield* refused(yield* tarOf({ ...smallAgent, "skills.json": "{" }))).toBe(
        "ArchiveError",
      );
      expect(yield* refused(yield* tarOf({ ...smallAgent, "main/0.jsonl": line(1) }))).toBe(
        "ArchiveError",
      );
      expect(yield* refused(new Uint8Array(MAX_RESTORE_BYTES + 1))).toBe("InvalidInput");
      yield* (yield* Store).appendMessage({
        i: 0,
        kind: "user",
        text: "mine",
        size: 4,
        date: "2026-01-01T00:00:00Z",
      });
      expect(yield* refused(yield* tarOf(smallAgent))).toBe("InvalidInput");
      expect((yield* storeContents).messages.map((m) => m.text)).toEqual(["mine"]);
    }).pipe(Effect.provide(channel(Blobs.memory))),
  ));

test("a restore names what the agent refused and keeps the rest", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const skill = { description: "d", body: "b", pinned: false };
      const { messages, skipped } = yield* restoreTar(
        yield* tarOf({
          ...smallAgent,
          "skills.json": JSON.stringify([
            { ...skill, name: "Bad Name" },
            { ...skill, name: "good" },
          ]),
          "artifacts.json": JSON.stringify([{ name: "lost", contentType: "text/plain" }]),
        }),
      );
      expect(messages).toBe(3);
      expect(skipped).toEqual([
        expect.stringContaining("skill Bad Name"),
        expect.stringContaining("artifact lost"),
      ]);
      expect((yield* (yield* Skills).list).map((s) => s.name)).toEqual(["good"]);
    }).pipe(Effect.provide(channel(Blobs.memory))),
  ));
