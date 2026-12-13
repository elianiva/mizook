import { ArchiveError, fromFiles, Store, toFiles, type StoreError } from "@mizook/memory";
import { Context, Effect, Layer, Schema } from "effect";
import { Artifacts } from "./artifacts.ts";
import { Blobs } from "./blobs.ts";
import { Settings } from "./config.ts";
import type { BlobError, StateError, ToolError } from "./errors.ts";
import { Intents } from "./intents.ts";
import { Policies } from "./policies.ts";
import { Skills } from "./skills.ts";
import { Self } from "./host.ts";
import { State } from "./state.ts";
import { packTar, unpackTar } from "./tar.ts";

export type BackupError = ArchiveError | BlobError | StateError | StoreError | ToolError;

const BACKUPS_KEPT = 14;
const HOUR_MS = 3_600_000;
const BACKUP_INTERVAL_MS = 24 * HOUR_MS;
const EXPORT_LINK_LIFETIME_MS = HOUR_MS;
/**
 * The archive is built whole in memory, several copies deep, inside the object's 128 MB. Past this
 * much memory text, building it would reset the object, so it is refused instead.
 */
export const MAX_ARCHIVED_MEMORY_BYTES = 16 * 1024 * 1024;

const SettingsFile = Schema.fromJsonString(Schema.Record(Schema.String, Schema.String));
const DataFile = Schema.fromJsonString(Schema.Record(Schema.String, Schema.String));
const ArtifactsFile = Schema.fromJsonString(
  Schema.Array(Schema.Struct({ name: Schema.String, contentType: Schema.String })),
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

const token = () => {
  const bytes = crypto.getRandomValues(new Uint8Array(18));
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
};

export class Backup extends Context.Service<
  Backup,
  {
    readonly tar: Effect.Effect<Uint8Array, BackupError>;
    readonly exportLink: Effect.Effect<string, BackupError>;
    backupIfDue(now: number): Effect.Effect<boolean, BackupError>;
    readonly nextBackupAt: Effect.Effect<number | undefined, StateError>;
    restoreTar(bytes: Uint8Array): Effect.Effect<void, BackupError | ToolError>;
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

      const tar = Effect.gen(function* () {
        const memoryBytes = yield* store.byteSize;
        if (memoryBytes > MAX_ARCHIVED_MEMORY_BYTES)
          return yield* new ArchiveError({
            reason: `memory holds ${memoryBytes} bytes, more than the ${MAX_ARCHIVED_MEMORY_BYTES} an archive built in memory can hold`,
          });
        const files: Record<string, string | Uint8Array> = { ...toFiles(yield* store.snapshot) };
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
        files["settings.json"] = yield* Schema.encodeEffect(SettingsFile)(
          yield* state.settings,
        ).pipe(Effect.orDie);
        const published = yield* artifacts.contents;
        files["artifacts.json"] = yield* Schema.encodeEffect(ArtifactsFile)(
          published.map(({ artifact }) => ({
            name: artifact.name,
            contentType: artifact.contentType,
          })),
        ).pipe(Effect.orDie);
        for (const { artifact, body, data } of published) {
          files[`artifacts/${artifact.name}`] = body;
          if (Object.keys(data).length > 0) {
            files[`artifacts-data/${artifact.name}.json`] = yield* Schema.encodeEffect(DataFile)(
              data,
            ).pipe(Effect.orDie);
          }
        }
        return yield* packTar(files);
      });

      const exportLink = Effect.gen(function* () {
        const key = token();
        yield* blobs.put(`x/${key}`, yield* tar, {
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
          // Booked before the archive is built: one that cannot be built, even one that runs the
          // object out of memory, then costs one backup a day instead of every wake.
          yield* scheduleNextBackup();
          yield* blobs.put(
            `backup/${agentDurableObjectName}/${new Date(now).toISOString()}.tar`,
            yield* tar,
            {
              contentType: "application/x-tar",
            },
          );
          const backupsOldestFirst = yield* blobs.list(`backup/${agentDurableObjectName}/`);
          const expiredCount = Math.max(0, backupsOldestFirst.length - BACKUPS_KEPT);
          for (const expired of backupsOldestFirst.slice(0, expiredCount)) {
            yield* blobs.delete(expired);
          }
          return true;
        });

      return Backup.of({
        tar,
        exportLink,
        backupIfDue,
        nextBackupAt: Effect.map(state.meta("next_backup"), (v) =>
          v === undefined ? undefined : Number(v),
        ),
        restoreTar: (bytes) =>
          Effect.gen(function* () {
            const files = yield* unpackTar(bytes);
            const text = (name: string) =>
              files[name] === undefined ? undefined : new TextDecoder().decode(files[name]);
            const memory = Object.fromEntries(
              Object.entries(files)
                .filter(
                  ([name]) =>
                    name.startsWith("main/") || name.startsWith("tree/") || name === "view.json",
                )
                .map(([name, body]) => [name, new TextDecoder().decode(body)]),
            );
            yield* store.restore(yield* fromFiles(memory));
            const settings = text("settings.json");
            if (settings) {
              const own = yield* Schema.decodeEffect(SettingsFile)(settings).pipe(Effect.orDie);
              for (const [key, value] of Object.entries(own))
                yield* state.setMeta(`setting:${key}`, value);
            }
            const skillsText = text("skills.json");
            if (skillsText) {
              const all = yield* Schema.decodeEffect(SkillsFile)(skillsText).pipe(Effect.orDie);
              for (const { name, description, body, pinned } of all) {
                yield* skills.save(name, description, body).pipe(Effect.ignore);
                if (pinned) yield* skills.pin(name).pipe(Effect.ignore);
              }
            }
            const intentsText = text("intents.json");
            if (intentsText) {
              const all = yield* Schema.decodeEffect(IntentsFile)(intentsText).pipe(Effect.orDie);
              for (const intent of all) {
                yield* intents
                  .restore({ ...intent, lastFired: intent.lastFired ?? undefined })
                  .pipe(Effect.ignore);
              }
            }
            const policiesText = text("policies.json");
            if (policiesText) {
              const all = yield* Schema.decodeEffect(PoliciesFile)(policiesText).pipe(Effect.orDie);
              for (const { match, decision } of all) {
                yield* policies.add(match, decision).pipe(Effect.ignore);
              }
            }
            const meta = text("artifacts.json");
            if (meta) {
              const all = yield* Schema.decodeEffect(ArtifactsFile)(meta).pipe(Effect.orDie);
              for (const { name, contentType } of all) {
                const body = files[`artifacts/${name}`];
                if (body) {
                  yield* artifacts.publish(
                    agentDurableObjectName,
                    name,
                    new TextDecoder().decode(body),
                    contentType,
                  );
                  const saved = text(`artifacts-data/${name}.json`);
                  if (saved) {
                    const data = yield* Schema.decodeEffect(DataFile)(saved).pipe(Effect.orDie);
                    for (const [key, json] of Object.entries(data)) {
                      yield* artifacts.data.set(name, key, json);
                    }
                  }
                }
              }
            }
          }),
      });
    }),
  );
}
