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
const { AgentObject } = await import("../src/agent-object.ts");
const { AutomationsObject } = await import("../src/automations-object.ts");
const { Hub } = await import("../src/hub.ts");

/** A Durable Object's state over SQLite. Building an object on the same one again restarts it. */
const durableState = (name: string) => {
  const db = new DatabaseSync(":memory:");
  const exec = (query: string, ...params: unknown[]) => {
    const rows = db.prepare(query).all(...(params as never[]));
    return {
      toArray: () => rows,
      one: () => rows[0],
      next: () => ({ done: rows.length === 0, value: rows[0] }),
    };
  };
  let ready: Promise<unknown> = Promise.resolve();
  return {
    /** Settles once the object has built its runtime. */
    ready: () => ready,
    id: { name },
    storage: {
      sql: { exec },
      getAlarm: async () => null,
      setAlarm: async () => {},
      deleteAlarm: async () => {},
      transaction: async (work: () => Promise<unknown>) => {
        db.exec("BEGIN");
        try {
          const result = await work();
          db.exec("COMMIT");
          return result;
        } catch (cause) {
          db.exec("ROLLBACK");
          throw cause;
        }
      },
    },
    blockConcurrencyWhile: (work: () => Promise<unknown>) => (ready = work()),
    getWebSockets: () => [],
    waitUntil: () => {},
  } as unknown as DurableObjectState & { ready(): Promise<unknown> };
};

const env = (bindings: object = {}) => bindings as Env;

const SECRETS = { BOT_TOKEN: "1:x", MIZOOK_WEBHOOK_SECRET: "x", OPENCODE_API_KEY: "x" };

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
    env({ ...SECRETS, Hub: { getByName: () => hubStub } }),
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

test("an automation made while the Hub is away fails with that reason, not a missing agent", async () => {
  const { automations } = startAutomations({
    agent: async () => Promise.reject(new TypeError("the Hub is away")),
  });
  expect(
    await automations.create(
      { kind: "webhook" },
      { kind: "post", agent: "a1", place: "", text: "x" },
    ),
  ).toEqual({ ok: false, error: "looking up the agent failed: the Hub is away" });
});

/** An agent's object over a bucket that answers until `down`. */
const startAgent = async () => {
  const state = durableState("agent:a1");
  const bucket = { down: false };
  const store = new Map<string, Uint8Array<ArrayBuffer>>();
  const answer = <A>(value: () => A) =>
    bucket.down ? Promise.reject(new TypeError("R2 is down")) : Promise.resolve(value());
  const agent = new AgentObject(
    state,
    env({
      ...SECRETS,
      TELEGRAM_ALLOWED_USER_IDS: "7",
      Hub: {
        getByName: () => ({ agent: async () => undefined, placeName: async () => undefined }),
      },
      Files: {
        put: (key: string, body: Uint8Array<ArrayBuffer>) =>
          answer(() => void store.set(key, body)),
        get: (key: string) => answer(() => (store.has(key) ? new Response(store.get(key)) : null)),
        delete: (key: string) => answer(() => void store.delete(key)),
        list: () => answer(() => ({ objects: [], truncated: false })),
      },
    }),
  );
  await state.ready();
  return { agent, bucket, sql: state.storage.sql };
};

test("an artifact that is not there reads as absent, and a storage failure fails and is audited", async () => {
  const { agent, bucket } = await startAgent();
  expect(await agent.dashboard("artifact", { name: "page" })).toBeUndefined();
  expect(await agent.artifact("me", "page", "private")).toBe(false);
  await agent.publishArtifact("me", "page", "hi", "text/plain");
  bucket.down = true;
  await expect(agent.dashboard("artifact", { name: "page" })).rejects.toThrow("R2 is down");
  await expect(agent.artifact("me", "page", "private")).rejects.toThrow("R2 is down");
  const audit = (await agent.dashboard("audit", {})) as ReadonlyArray<{
    action: string;
    ok: boolean;
  }>;
  expect(audit.filter((row) => row.action === "artifact:private:page")).toMatchObject([
    { ok: false },
    { ok: false },
  ]);
});

test("a Telegram file that cannot be downloaded reaches the agent as a missing file", async () => {
  const telegram = (method: string) =>
    method === "getFile"
      ? { ok: false, error_code: 400, description: "file is too big" }
      : { ok: true, result: { id: 1, is_bot: true, first_name: "b", username: "mizook" } };
  // Only Telegram answers. The turn then waits on the model, after it logged the message.
  vi.stubGlobal("fetch", (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : input);
    return url.hostname === "api.telegram.org"
      ? Promise.resolve(Response.json(telegram(url.pathname.split("/").at(-1)!)))
      : new Promise(() => {});
  });
  const { agent, sql } = await startAgent();
  const response = await agent.fetch(
    new Request("https://mzk.test/telegram/webhook", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-telegram-bot-api-secret-token": SECRETS.MIZOOK_WEBHOOK_SECRET,
      },
      body: JSON.stringify({
        update_id: 1,
        message: {
          message_id: 5,
          date: 1,
          chat: { id: 7, type: "private", first_name: "Me" },
          from: { id: 7, is_bot: false, first_name: "Me" },
          document: {
            file_id: "f",
            file_unique_id: "u",
            file_name: "notes.pdf",
            mime_type: "application/pdf",
            file_size: 9,
          },
        },
      }),
    }),
  );
  expect(response.status).toBe(200);
  const said = () =>
    sql.exec<{ text: string }>(`SELECT text FROM mem_messages WHERE kind = 'user'`).toArray();
  await vi.waitFor(() => expect(said()).toHaveLength(1), { timeout: 5_000 });
  expect(said()[0]!.text).toBe(
    "[in DM] [attached file: notes.pdf, application/pdf, 9 bytes, key inbox/telegram:7/7:5-notes.pdf] (missing)",
  );
}, 10_000);
