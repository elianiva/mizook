import { Effect } from "effect";
import { DatabaseSync } from "node:sqlite";
import { expect, test, vi } from "vite-plus/test";
import type { Env } from "../src/env.ts";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(
      readonly ctx: unknown,
      readonly env: unknown,
    ) {}
  },
  RpcTarget: class {},
}));
vi.mock("../src/admin/access.ts", () => ({
  verifierFor: () => ({ verify: () => Effect.succeed("me@example.com") }),
  accessWho: async () => "me@example.com",
}));

const { handleAdmin } = await import("../src/admin/handler.ts");
const { AutomationsObject } = await import("../src/automations-object.ts");
const { Hub } = await import("../src/hub.ts");

/** A Durable Object's state over SQLite. Building an object on the same one again restarts it. */
const durableState = (name: string) => {
  const db = new DatabaseSync(":memory:");
  const exec = (query: string, ...params: unknown[]) => {
    const rows = db.prepare(query).all(...(params as never[]));
    return { toArray: () => rows, one: () => rows[0], next: () => ({ done: true }) };
  };
  return {
    id: { name },
    storage: {
      sql: { exec },
      getAlarm: async () => null,
      setAlarm: async () => {},
      deleteAlarm: async () => {},
    },
    waitUntil: () => {},
  } as unknown as DurableObjectState;
};

const env = (bindings: object = {}) => bindings as Env;

const startHub = (state = durableState("hub")) => {
  const agentObject = { destroy: async () => {} };
  const start = () => new Hub(state, env({ AgentObject: { getByName: () => agentObject } }));
  const hub = start();
  const restart = async () => {
    // The first Hub migrates its skills in the background, and one process runs at a time.
    await hub.globalSkills().list();
    return start();
  };
  return { hub, restart, sql: state.storage.sql };
};

test("a fresh install gets the default agent and the web agent, and a restart adds none", async () => {
  const { hub, restart } = startHub();
  expect(hub.agents().map((a) => a.slug)).toEqual(["mizook", "web"]);
  expect(hub.webDefaultAgent().slug).toBe("web");
  expect((await restart()).agents()).toEqual(hub.agents());
});

test("a deleted web agent stays deleted after a restart, and the default agent takes the web chat", async () => {
  const { hub, restart } = startHub();
  expect(await hub.deleteAgent("web")).toMatchObject({ ok: true });
  const restarted = await restart();
  expect(restarted.agents().map((a) => a.slug)).toEqual(["mizook"]);
  expect(restarted.webDefaultAgent().slug).toBe("mizook");
});

test("a renamed web agent keeps the web chat after a restart, with no second one beside it", async () => {
  const { hub, restart } = startHub();
  expect(await hub.updateAgent("web", { slug: "browser" })).toMatchObject({ ok: true });
  const restarted = await restart();
  expect(restarted.agents().map((a) => a.slug)).toEqual(["mizook", "browser"]);
  expect(restarted.webDefaultAgent().slug).toBe("browser");
});

test("an install from before the web chat gets its web agent once, or keeps the agent it calls web", async () => {
  for (const callsOneWeb of [false, true]) {
    const { hub, restart, sql } = startHub();
    await hub.deleteAgent("web");
    sql.exec(`DELETE FROM hub_meta WHERE key = 'default_web'`);
    if (callsOneWeb) await hub.createAgent({ slug: "web", name: "My web", role: "", persona: "" });
    const upgraded = await restart();
    expect(upgraded.agents().map((a) => a.slug)).toEqual(["mizook", "web"]);
    expect(upgraded.webDefaultAgent().name).toBe(callsOneWeb ? "My web" : "Mizook Web");
  }
});

const startAutomations = (hubStub: object) => {
  const state = durableState("automations");
  const automations = new AutomationsObject(
    state,
    env({
      BOT_TOKEN: "x",
      MIZOOK_WEBHOOK_SECRET: "x",
      OPENCODE_API_KEY: "x",
      Hub: { getByName: () => hubStub },
    }),
  );
  return { automations, sql: state.storage.sql };
};

test("the runs page shows a quiet agent's runs behind any number of another agent's", async () => {
  const agents = ["quiet", "busy"].map((id) => ({ id, slug: id, doName: `agent:${id}` }));
  const hub = { agent: async () => agents[0], agents: async () => agents };
  const { automations, sql } = startAutomations(hub);
  const automationOf = async (agent: string) => {
    const made = await automations.create(
      { kind: "webhook" },
      { kind: "turn", agent, place: "", prompt: "check" },
    );
    return made.ok ? made.automation.id : 0;
  };
  const [quiet, busy] = [await automationOf("quiet"), await automationOf("busy")];
  for (const id of [quiet, ...Array.from({ length: 60 }, () => busy)])
    sql.exec(
      `INSERT INTO app_runs (automation_id, started, status) VALUES (?, ?, 'succeeded')`,
      id,
      Date.now(),
    );
  const page = await handleAdmin(
    new Request("https://x.test/admin/api/runs?c=agent%3Aquiet"),
    env({ Hub: { getByName: () => hub }, Automations: { getByName: () => automations } }),
  );
  expect(await page.json()).toMatchObject([{ scheduleId: quiet }]);
});
