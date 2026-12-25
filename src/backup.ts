import { ArchiveError, fromFiles, pageFiles, Store, type StoreError } from "@mizook/memory";
import { Context, Effect, Layer, Option, Schema, Semaphore, Stream } from "effect";
import { Artifacts } from "./artifacts.ts";
import { Blobs } from "./blobs.ts";
import { Settings } from "./config.ts";
import { InvalidInput, type BlobError, type StateError, type ToolError } from "./errors.ts";
import { unguessableToken } from "./hooks.ts";
import { Intents } from "./intents.ts";
import { Policies } from "./policies.ts";
import { Skills } from "./skills.ts";
import { Self } from "./host.ts";
import { State } from "./state.ts";
import { tarEnd, tarEntry, unpackTar } from "./tar.ts";

type BackupError = ArchiveError | BlobError | StateError | StoreError | ToolError;

const BACKUPS_KEPT = 14;
const HOUR_MS = 3_600_000;
const BACKUP_INTERVAL_MS = 24 * HOUR_MS;
const EXPORT_LINK_LIFETIME_MS = HOUR_MS;
/** Memory rows read at once while writing an archive. */
const MEMORY_PAGE = 200;
/**
 * The largest archive a restore reads. It holds the archive and its decoded messages at once, and
 * a Durable Object that passes 128 MB is reset.
 */
export const MAX_RESTORE_BYTES = 20_000_000;

const BACKUPS_PREFIX = "backup/";

/** One nightly archive. */
export interface SavedBackup {
  readonly key: string;
  /** The object name of the agent it was taken of, which may be deleted since. */
  readonly doName: string;
  readonly takenAt: string;
}

export interface Restored {
  readonly messages: number;
  /** What the archive holds that this agent refused, each with the reason. */
  readonly skipped: ReadonlyArray<string>;
}

const StringsFile = Schema.fromJsonString(Schema.Record(Schema.String, Schema.String));
const ArtifactsFile = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      name: Schema.String,
      contentType: Schema.String,
      // Archives from before 2026-12-25 lack it.
      visibility: Schema.optionalKey(Schema.Literals(["public", "private"])),
    }),
  ),
);
const SkillsFile = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      name: Schema.String,
      description: Schema.String,
      body: Schema.String,
      pinned: Schema.Boolean,
    }),
  ),
);
const IntentsFile = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      description: Schema.String,
      triggers: Schema.Array(Schema.String),
      created: Schema.Finite,
      expires: Schema.Finite,
      cooldown: Schema.Finite,
      maxFires: Schema.Finite,
      fireCount: Schema.Finite,
      lastFired: Schema.NullOr(Schema.Finite),
      state: Schema.Literals(["armed", "done", "cancelled", "expired"]),
    }),
  ),
);
const PoliciesFile = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      match: Schema.String,
      decision: Schema.Literals(["allow", "ask", "deny"]),
    }),
  ),
);

export class Backup extends Context.Service<
  Backup,
  {
    readonly archive: Stream.Stream<Uint8Array, BackupError>;
    readonly exportLink: Effect.Effect<string, BackupError>;
    backupIfDue(now: number): Effect.Effect<boolean, BackupError>;
    readonly nextBackupAt: Effect.Effect<number | undefined, StateError>;
    /** Every agent's nightly archives, oldest first for each agent. */
    readonly saved: Effect.Effect<ReadonlyArray<SavedBackup>, BlobError>;
    /**
     * Fills this agent from an archive. Refuses an agent that has messages, and reads the whole
     * archive before it writes. The messages go in last and at once, so a restore that fails
     * leaves the agent without any and can run again.
     */
    restore(key: string): Effect.Effect<Restored, BackupError | InvalidInput>;
  }
>()("mizook/Backup") {
  static readonly layer = Layer.effect(
    Backup,
    Effect.gen(function* () {
      const store = yield* Store;
      const state = yield* State;
      const skills = yield* Skills;
      const intents = yield* Intents;
      const policies = yield* Policies;
      const artifacts = yield* Artifacts;
      const blobs = yield* Blobs;
      const { publicUrl } = yield* Settings;
      const self = yield* Self;
      const agentDurableObjectName = self.doName;
      const oneRestoreAtATime = (yield* Semaphore.make(1)).withPermits(1);

      /** Everything but memory, which is small enough to read whole: settings, skills, and the rest. */
      const smallFiles = Effect.gen(function* () {
        const files: Record<string, string | Uint8Array> = {};
        files["skills.json"] = yield* Schema.encodeEffect(SkillsFile)(
          (yield* skills.list).map(({ name, description, body, pinned }) => ({
            name,
            description,
            body,
            pinned,
          })),
        ).pipe(Effect.orDie);
        files["intents.json"] = yield* Schema.encodeEffect(IntentsFile)(
          (yield* intents.list).map((intent) => ({
            description: intent.description,
            triggers: intent.triggers,
            created: intent.created,
            expires: intent.expires,
            cooldown: intent.cooldown,
            maxFires: intent.maxFires,
            fireCount: intent.fireCount,
            lastFired: intent.lastFired ?? null,
            state: intent.state,
          })),
        ).pipe(Effect.orDie);
        files["policies.json"] = yield* Schema.encodeEffect(PoliciesFile)(
          (yield* policies.list).map(({ match, decision }) => ({ match, decision })),
        ).pipe(Effect.orDie);
        files["settings.json"] = yield* Schema.encodeEffect(StringsFile)(
          yield* state.settings,
        ).pipe(Effect.orDie);
        const published = yield* artifacts.contents;
        files["artifacts.json"] = yield* Schema.encodeEffect(ArtifactsFile)(
          published.map(({ artifact }) => ({
            name: artifact.name,
            contentType: artifact.contentType,
            visibility: artifact.visibility,
          })),
        ).pipe(Effect.orDie);
        for (const { artifact, body, data } of published) {
          files[`artifacts/${artifact.name}`] = body;
          if (Object.keys(data).length > 0) {
            files[`artifacts-data/${artifact.name}.json`] = yield* Schema.encodeEffect(StringsFile)(
              data,
            ).pipe(Effect.orDie);
          }
        }
        return Object.entries(files);
      });

      /**
       * The archive as it is written: memory a page at a time, then the small files. The object
       * holds one page and one upload part at a time, however large its memory grows.
       */
      const archive: Stream.Stream<Uint8Array, BackupError> = Stream.suspend(() => {
        const mtime = Math.floor(Date.now() / 1000);
        const messages = Stream.paginate(0, (from: number) =>
          store
            .messagesFrom(from, MEMORY_PAGE)
            .pipe(
              Effect.map(
                (page) =>
                  [
                    page.length === 0 ? [] : [pageFiles.messages(page)],
                    page.length < MEMORY_PAGE ? Option.none() : Option.some(from + page.length),
                  ] as const,
              ),
            ),
        );
        const firstNodes: { after: { l: number; i: number } | undefined; index: number } = {
          after: undefined,
          index: 0,
        };
        const nodes = Stream.paginate(firstNodes, ({ after, index }) =>
          store.nodesAfter(after, MEMORY_PAGE).pipe(
            Effect.map((page) => {
              const lastNode = page.at(-1);
              return [
                lastNode === undefined ? [] : [pageFiles.nodes(index, page)],
                lastNode === undefined || page.length < MEMORY_PAGE
                  ? Option.none()
                  : Option.some({ after: { l: lastNode.l, i: lastNode.i }, index: index + 1 }),
              ] as const;
            }),
          ),
        );
        const views = Stream.fromEffect(store.loadViews).pipe(
          Stream.flatMap((saved) =>
            saved === undefined ? Stream.empty : Stream.make(pageFiles.views(saved)),
          ),
        );
        const small = Stream.fromEffect(smallFiles).pipe(Stream.flattenIterable);
        return messages.pipe(
          Stream.concat(nodes),
          Stream.concat(views),
          Stream.concat(small),
          Stream.mapEffect(([name, content]) => tarEntry(name, content, mtime)),
          Stream.flattenIterable,
          Stream.concat(Stream.make(tarEnd())),
        );
      });

      const exportLink = Effect.gen(function* () {
        const key = unguessableToken();
        yield* blobs.putStream(`x/${key}`, archive, {
          contentType: "application/x-tar",
          meta: {
            expires: String(Date.now() + EXPORT_LINK_LIFETIME_MS),
            filename: `${self.slug}.tar`,
          },
        });
        return `${publicUrl}/x/${key}`;
      });

      const backupIfDue = (now: number) =>
        Effect.gen(function* () {
          const scheduledAt = Number((yield* state.meta("next_backup")) ?? "NaN");
          const scheduleNextBackup = () =>
            state.setMeta("next_backup", String(now + BACKUP_INTERVAL_MS));
          const neverScheduled = !Number.isFinite(scheduledAt);
          if (neverScheduled) {
            yield* scheduleNextBackup();
            return false;
          }
          if (now < scheduledAt) return false;
          // Booked before the archive is written: one that cannot be written then costs one backup
          // a day instead of every wake.
          yield* scheduleNextBackup();
          yield* blobs.putStream(
            `${BACKUPS_PREFIX}${agentDurableObjectName}/${new Date(now).toISOString()}.tar`,
            archive,
            { contentType: "application/x-tar" },
          );
          const backupsOldestFirst = yield* blobs.list(
            `${BACKUPS_PREFIX}${agentDurableObjectName}/`,
          );
          const expiredCount = Math.max(0, backupsOldestFirst.length - BACKUPS_KEPT);
          for (const expired of backupsOldestFirst.slice(0, expiredCount)) {
            yield* blobs.delete(expired);
          }
          return true;
        });

      return Backup.of({
        archive,
        exportLink,
        backupIfDue,
        nextBackupAt: Effect.map(state.meta("next_backup"), (v) =>
          v === undefined ? undefined : Number(v),
        ),
        saved: Effect.map(blobs.list(BACKUPS_PREFIX), (keys) =>
          keys.map((key) => {
            const nameEnd = key.lastIndexOf("/");
            return {
              key,
              doName: key.slice(BACKUPS_PREFIX.length, nameEnd),
              takenAt: key.slice(nameEnd + 1).replace(/\.tar$/, ""),
            };
          }),
        ),
        restore: (key) =>
          oneRestoreAtATime(
            Effect.gen(function* () {
              if ((yield* store.messageCount) > 0)
                return yield* new InvalidInput({
                  reason: `${self.slug} already has messages, and a restore never overwrites them. Create a new agent, send /agent <its slug>, then run /restore again before you say anything else to it.`,
                });
              const size = yield* blobs.size(key);
              if (size !== undefined && size > MAX_RESTORE_BYTES)
                return yield* new InvalidInput({
                  reason: `That backup holds ${Math.ceil(size / 1_000_000)} MB, and an agent can restore at most ${MAX_RESTORE_BYTES / 1_000_000} MB.`,
                });
              const blob = yield* blobs.get(key);
              if (!blob)
                return yield* new InvalidInput({ reason: "I could not find that backup." });

              const files = yield* unpackTar(blob.body);
              const decoder = new TextDecoder();
              const read = <A>(name: string, schema: Schema.Codec<A, string>, missing: A) => {
                const body = files[name];
                return body === undefined
                  ? Effect.succeed(missing)
                  : Schema.decodeEffect(schema)(decoder.decode(body)).pipe(
                      Effect.mapError(
                        (cause) => new ArchiveError({ reason: `${name}: ${cause.message}` }),
                      ),
                    );
              };
              const snapshot = yield* fromFiles(
                Object.fromEntries(
                  Object.entries(files)
                    .filter(
                      ([name]) =>
                        name.startsWith("main/") ||
                        name.startsWith("tree/") ||
                        name === "view.json",
                    )
                    .map(([name, body]) => [name, decoder.decode(body)]),
                ),
              );
              const ownSettings = yield* read("settings.json", StringsFile, {});
              const savedSkills = yield* read("skills.json", SkillsFile, []);
              const savedIntents = yield* read("intents.json", IntentsFile, []);
              const savedPolicies = yield* read("policies.json", PoliciesFile, []);
              const savedArtifacts = yield* Effect.forEach(
                yield* read("artifacts.json", ArtifactsFile, []),
                (artifact) =>
                  Effect.map(
                    read(`artifacts-data/${artifact.name}.json`, StringsFile, {}),
                    (data) => ({ ...artifact, data }),
                  ),
              );

              const skipped: string[] = [];
              const skip = (what: string) => (error: { readonly reason: string }) =>
                Effect.sync(() => void skipped.push(`${what}: ${error.reason}`));

              for (const [name, value] of Object.entries(ownSettings))
                yield* state.setMeta(`setting:${name}`, value);
              for (const { name, description, body, pinned } of savedSkills)
                yield* skills
                  .save(name, description, body)
                  .pipe(
                    Effect.andThen(pinned ? skills.pin(name) : Effect.void),
                    Effect.catchTag("InvalidInput", skip(`skill ${name}`)),
                  );
              for (const { match, decision } of savedPolicies)
                yield* policies
                  .add(match, decision)
                  .pipe(Effect.catchTag("InvalidInput", skip(`policy ${decision} ${match}`)));
              for (const { name, contentType, visibility = "private", data } of savedArtifacts) {
                const body = files[`artifacts/${name}`];
                if (body === undefined) {
                  skipped.push(`artifact ${name}: the backup lacks its file`);
                  continue;
                }
                yield* Effect.gen(function* () {
                  yield* artifacts.publish(agentDurableObjectName, name, body, contentType);
                  yield* artifacts.setVisibility(name, visibility);
                  for (const [dataKey, json] of Object.entries(data))
                    yield* artifacts.data.set(name, dataKey, json);
                }).pipe(Effect.catchTag("ToolError", skip(`artifact ${name}`)));
              }
              // Inserting has no key to replace by, so a second try leaves out what the first added.
              const identity = (intent: { created: number; description: string }) =>
                `${intent.created} ${intent.description}`;
              const present = new Set((yield* intents.list).map(identity));
              for (const intent of savedIntents)
                if (!present.has(identity(intent)))
                  yield* intents.restore({ ...intent, lastFired: intent.lastFired ?? undefined });

              yield* store.restore(snapshot);
              return { messages: snapshot.messages.length, skipped };
            }),
          ),
      });
    }),
  );
}
