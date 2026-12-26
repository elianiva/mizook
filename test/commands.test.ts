import { AGENT_SLUG } from "@mizook/admin-api";
import { Arbitrary, Effect, Layer, Schema } from "effect";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vite-plus/test";
import { Agent } from "../src/agent.ts";
import { Backup } from "../src/backup.ts";
import { CheckIns } from "../src/check-ins.ts";
import { COMMANDS, menuWith } from "../src/command-list.ts";
import { FollowUps } from "../src/follow-ups.ts";
import { Commands } from "../src/commands.ts";
import { InvalidInput } from "../src/errors.ts";
import { Agents, AutomationsClient, GlobalSkills, ProfileStore } from "../src/host.ts";
import { Intents } from "../src/intents.ts";
import { Policies } from "../src/policies.ts";
import { Skills } from "../src/skills.ts";
import { Sql } from "../src/sql.ts";
import { State } from "../src/state.ts";
import { Usage } from "../src/usage.ts";
import {
  agentInfo,
  fakeAgents,
  fakeProfileStore,
  fakeSelf,
  fakeSettings,
  noNews,
} from "./fake-host.ts";
import { property, text } from "./property.ts";
import { driverOf } from "./sqlite.ts";

const RESERVED = [...COMMANDS.map((c) => c.command), "start"];

const slug = Arbitrary.all({
  reserved: Arbitrary.schema(Schema.Boolean),
  taken: Arbitrary.schema(Schema.Literals(RESERVED as [string, ...string[]])),
  free: Arbitrary.schema(Schema.String.check(Schema.isPattern(AGENT_SLUG))),
}).pipe(Arbitrary.map(({ reserved, taken, free }) => (reserved ? taken : free)));

const role = Arbitrary.all({
  lines: Arbitrary.array(text, { maxLength: 3 }),
  padding: Arbitrary.schema(Schema.Literals(["", " ", "\n", " \n\t"])),
  long: Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 300 }))),
}).pipe(
  Arbitrary.map(
    ({ lines, padding, long }) => padding + "r".repeat(long) + lines.join("\n") + padding,
  ),
);

const agents = Arbitrary.array(Arbitrary.all({ slug, name: text, role }), { maxLength: 6 });

property(
  "every built-in command has a unique lowercase name up to 32 characters and a description up to 256",
  Arbitrary.schema(
    Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: COMMANDS.length - 1 })),
  ),
  (index) => {
    const { command, description } = COMMANDS[index]!;
    expect(command).toMatch(/^[a-z_]{1,32}$/);
    expect(COMMANDS.filter((c) => c.command === command)).toHaveLength(1);
    expect(description.length).toBeGreaterThan(0);
    expect(description.length).toBeLessThanOrEqual(256);
  },
);

property(
  "the menu keeps the built-in commands first and adds each agent whose slug is not reserved, in order",
  agents,
  (list) => {
    const menu = menuWith(list);
    expect(menu.slice(0, COMMANDS.length)).toEqual(COMMANDS.map((c) => ({ ...c })));
    expect(menu.slice(COMMANDS.length).map((c) => c.command)).toEqual(
      list.map((a) => a.slug).filter((s) => !RESERVED.includes(s)),
    );
  },
);

property(
  "an agent's menu description is its name and the first line of its role, cut to 256 characters with an ellipsis",
  agents,
  (list) => {
    const added = menuWith(list).slice(COMMANDS.length);
    const kept = list.filter((a) => !RESERVED.includes(a.slug));
    kept.forEach((agent, i) => {
      const firstLine = agent.role.trim().split("\n")[0]!;
      const full = firstLine === "" ? `Ask ${agent.name}` : `${agent.name}: ${firstLine}`;
      const description = added[i]!.description;
      expect(description.length).toBeLessThanOrEqual(256);
      if (full.length <= 256) {
        expect(description).toBe(full);
      } else {
        expect(description).toHaveLength(256);
        expect(description.endsWith("…")).toBe(true);
        expect(full.startsWith(description.slice(0, 255))).toBe(true);
      }
    });
  },
);

test("/restore lists backups by agent and day, and restores the newest one of the day asked for", () => {
  const restored: string[] = [];
  const reloaded: string[] = [];
  let refusal: string | undefined;
  const saved = [
    ["agent:gone1", "2026-12-01T03:00:00.000Z"],
    ["agent:x7", "2026-12-23T01:00:00.000Z"],
    ["agent:x7", "2026-12-23T23:00:00.000Z"],
    ["agent:x7", "2026-12-24T23:00:00.000Z"],
  ].map(([doName, takenAt]) => ({
    key: `${doName}/${takenAt}`,
    doName: doName!,
    takenAt: takenAt!,
  }));
  const fakes = Layer.mergeAll(
    fakeSettings,
    fakeSelf,
    Layer.succeed(ProfileStore, fakeProfileStore()),
    Layer.succeed(
      Agents,
      fakeAgents({
        all: Effect.succeed([agentInfo({ id: "x7", slug: "grok", name: "Grok" })]),
        reloadAgent: (doName) => Effect.sync(() => void reloaded.push(doName)),
      }),
    ),
    Layer.succeed(Backup, {
      saved: Effect.succeed(saved),
      restore: (key: string) =>
        refusal === undefined
          ? Effect.sync(() => {
              restored.push(key);
              return { messages: 5, skipped: ["skill x: too long"] };
            })
          : Effect.fail(new InvalidInput({ reason: refusal })),
    } as never),
    Layer.succeed(Agent, {} as never),
    Layer.succeed(GlobalSkills, {} as never),
    Layer.succeed(AutomationsClient, {} as never),
  );
  const stores = Layer.mergeAll(
    State.layer,
    CheckIns.layer.pipe(
      Layer.provideMerge(Layer.merge(FollowUps.layer, noNews)),
      Layer.provide(State.layer),
      Layer.provide(fakeSettings),
    ),
    Intents.layer,
    Policies.layer,
    Skills.layer,
    Usage.layer,
  ).pipe(Layer.provide(Sql.layer(driverOf(new DatabaseSync(":memory:")))));
  return Effect.runPromise(
    Effect.gen(function* () {
      const send = (message: string) =>
        Commands.use((commands) => commands.run("telegram:7", message));
      expect((yield* send("/restore"))!.split("\n").slice(0, 2)).toEqual([
        "- gone1 (deleted): 2026-12-01",
        "- grok: 2026-12-23, 2026-12-24",
      ]);
      expect(yield* send("/restore nobody")).toContain('No backup of "nobody"');
      expect(yield* send("/restore grok 2026")).toContain("from 2026");
      expect(restored).toEqual([]);

      expect(yield* send("/restore grok")).toContain("- skill x: too long");
      yield* send("/restore grok 2026-12-23");
      yield* send("/restore gone1");
      expect(restored).toEqual([saved[3]!.key, saved[2]!.key, saved[0]!.key]);
      expect(reloaded).toEqual(["agent:a1", "agent:a1", "agent:a1"]);

      refusal = "it has messages";
      expect(yield* send("/restore grok")).toBe("it has messages");
      expect(reloaded).toHaveLength(3);
    }).pipe(Effect.provide(Commands.layer.pipe(Layer.provide(stores), Layer.provide(fakes)))),
  );
});
