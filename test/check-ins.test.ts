import { Memory, Store } from "@mizook/memory";
import { Effect } from "effect";
import { DatabaseSync } from "node:sqlite";
import { expect, onTestFinished, test, vi } from "vite-plus/test";
import { Bot } from "../src/bot.ts";
import { CheckIns, nextCheckIn } from "../src/check-ins.ts";
import { Commands } from "../src/commands.ts";
import type { Env } from "../src/env.ts";
import { FollowUps } from "../src/follow-ups.ts";
import { Policies } from "../src/policies.ts";
import { makeRuntime } from "../src/runtime.ts";
import { agentInfo, fakeAgents, fakeProfileStore } from "./fake-host.ts";

const HOUR = 3_600_000;
const jakarta = (text: string) => Date.parse(`${text}+07:00`);

/** A Durable Object's storage over one SQLite database. */
const storageOf = (db: DatabaseSync) => {
  const exec = (query: string, ...params: unknown[]) => {
    const isScript = params.length === 0 && /;\s*\S/.test(query);
    if (isScript) db.exec(query);
    const bound = params.map((p) => (p instanceof ArrayBuffer ? new Uint8Array(p) : p));
    const rows = isScript ? [] : db.prepare(query).all(...(bound as never[]));
    const cursor = rows[Symbol.iterator]();
    return { toArray: () => rows, next: () => cursor.next() };
  };
  return {
    sql: { exec },
    transaction: async (f: () => Promise<unknown>) => {
      db.exec("BEGIN");
      try {
        const result = await f();
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  } as unknown as DurableObjectStorage;
};

type Reply = { readonly text: string } | { readonly tool: string; readonly args: object };
type Model = (request: string, step: number) => Reply | Promise<Reply>;

const streamed = (reply: Reply) => {
  const delta =
    "text" in reply
      ? { content: reply.text }
      : {
          tool_calls: [
            {
              index: 0,
              id: crypto.randomUUID(),
              type: "function",
              function: { name: reply.tool, arguments: JSON.stringify(reply.args) },
            },
          ],
        };
  const chunk = (choice: object) =>
    `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, ...choice }] })}\n\n`;
  return new Response(
    `${chunk({ delta: { role: "assistant", ...delta } })}${chunk({ delta: {}, finish_reason: "text" in reply ? "stop" : "tool_calls" })}data: [DONE]\n\n`,
    { headers: { "content-type": "text/event-stream" } },
  );
};

/** One agent as its Durable Object runs it, with Telegram, Executor and the model stubbed. */
const startAgent = async (at: string) => {
  vi.useFakeTimers({ toFake: ["Date"], now: jakarta(at) });
  const posted: Array<{ chat: string; text: string }> = [];
  const executorCalls: Array<{ name: string; arguments: Record<string, unknown> }> = [];
  const world = { model: (() => ({ text: "" })) as Model, telegramDown: false };
  const steps = new Map<string, number>();
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (request.url.includes("api.telegram.org")) {
      if (!/\/send(Rich)?Message$/.test(request.url))
        return Response.json({ ok: true, result: { id: 1, is_bot: true, first_name: "b" } });
      if (world.telegramDown)
        return Response.json({ ok: false, error_code: 400, description: "down" }, { status: 400 });
      const body = (await request.json()) as {
        chat_id: string;
        text?: string;
        rich_message?: { markdown: string };
      };
      posted.push({
        chat: String(body.chat_id),
        text: body.rich_message?.markdown ?? body.text ?? "",
      });
      return Response.json({
        ok: true,
        result: { message_id: 1, date: 1, chat: { id: 7, type: "private" }, text: "" },
      });
    }
    if (request.url.startsWith("https://executor.test")) {
      const body = (await request.json()) as {
        method: string;
        params: { name: string; arguments: Record<string, unknown> };
      };
      if (body.method === "tools/call") executorCalls.push(body.params);
      const text = JSON.stringify({ executionId: "e1" });
      return Response.json({ jsonrpc: "2.0", result: { content: [{ type: "text", text }] } });
    }
    const { messages } = (await request.json()) as {
      messages: ReadonlyArray<{ role: string; content: unknown }>;
    };
    const firstAsk = JSON.stringify(messages.find((m) => m.role === "user"));
    if (firstAsk.includes("Compaction:")) return streamed({ text: "a line" });
    const step = steps.get(firstAsk) ?? 0;
    steps.set(firstAsk, step + 1);
    const aborted = new Promise<never>((_, reject) =>
      request.signal.addEventListener("abort", () => reject(request.signal.reason)),
    );
    return streamed(
      await Promise.race([world.model(JSON.stringify(messages.slice(1)), step), aborted]),
    );
  });
  const db = new DatabaseSync(":memory:");
  const boot = () =>
    makeRuntime(
      storageOf(db),
      {
        BOT_TOKEN: "1:x",
        MIZOOK_WEBHOOK_SECRET: "s",
        OPENCODE_API_KEY: "k",
        TELEGRAM_ALLOWED_USER_IDS: "42",
        EXECUTOR_URL: "https://executor.test/mcp",
        EXECUTOR_TOKEN: "t",
        Files: {},
      } as unknown as Env,
      {
        self: agentInfo({ id: "a1", slug: "mizook", name: "Mizook" }),
        agents: fakeAgents(),
        profile: fakeProfileStore(),
        globalSkills: { index: Effect.succeed([]) } as never,
        automations: {} as never,
        webSockets: () => [],
      },
    );
  const agent = { runtime: boot() };
  onTestFinished(async () => {
    await agent.runtime.dispose();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });
  let updates = 0;
  return {
    posted,
    executorCalls,
    world,
    agent,
    boot,
    /** A message the user sends from Telegram, answered to the end. */
    say: async (text: string) => {
      const tasks: Promise<unknown>[] = [];
      const id = ++updates;
      await agent.runtime.runPromise(
        Bot.use((bot) =>
          bot.webhook(
            new Request("https://t.test/telegram/webhook", {
              method: "POST",
              headers: {
                "content-type": "application/json",
                "x-telegram-bot-api-secret-token": "s",
              },
              body: JSON.stringify({
                update_id: id,
                message: {
                  message_id: id,
                  date: Math.floor(Date.now() / 1000),
                  chat: { id: 7, type: "private", first_name: "E" },
                  from: { id: 42, is_bot: false, first_name: "E" },
                  text,
                },
              }),
            }),
            (task) => void tasks.push(task),
          ),
        ),
      );
      await Promise.all(tasks);
    },
    command: (text: string) =>
      agent.runtime.runPromise(Commands.use((commands) => commands.run("telegram:7", text))),
    checkIn: () => agent.runtime.runPromise(Bot.use((bot) => bot.checkIn)),
    nextAt: () => agent.runtime.runPromise(CheckIns.use((checkIns) => checkIns.nextAt)),
    last: () =>
      agent.runtime.runPromise(CheckIns.use((c) => Effect.map(c.recent, (rows) => rows[0]))),
    openFollowUps: () => agent.runtime.runPromise(FollowUps.use((f) => f.open)),
    addFollowUp: (note: string, after: string) =>
      agent.runtime.runPromise(FollowUps.use((f) => f.add(note, jakarta(after), 3))),
    log: () =>
      agent.runtime.runPromise(
        Memory.use((memory) => memory.idle).pipe(
          Effect.andThen(Store.use((store) => store.messagesFrom(0, 100))),
          Effect.map((rows) => rows.map((row) => `${row.kind}: ${row.text}`)),
        ),
      ),
  };
};

const goTo = (at: string) => vi.setSystemTime(jakarta(at));
const execute = (code: string): Reply => ({ tool: "execute", args: { code } });
const send = (...messages: string[]): Reply => ({ tool: "send_to_user", args: { messages } });

test("the agent keeps a follow-up from a chat, raises it once when it is due, and remembers only what it said", async () => {
  const t = await startAgent("2026-12-26T10:00:00");
  await t.command("/proactive here");
  t.world.model = (_, step) =>
    step === 0
      ? execute(
          `return await tools.followups.manage({ action: "add", note: "Visa interview Monday 14:00. Ask how it went.", after: "2026-12-28T16:00:00+07:00" })`,
        )
      : step === 1
        ? send("good luck, i'll ask how it went")
        : { text: "" };
  await t.say("my visa interview is monday 2pm");
  expect(t.posted.map((p) => p.text)).toEqual(["good luck, i'll ask how it went"]);

  let read = "";
  t.world.model = (request, step) => {
    if (step === 0) read = request;
    return step === 0
      ? execute(`return await tools.memory.search({ query: "visa" })`)
      : step === 1
        ? send("how did the visa interview go?")
        : { text: "The interview ended two hours ago." };
  };
  goTo("2026-12-28T16:00:00");
  expect(await t.nextAt()).toBeLessThanOrEqual(Date.now());
  await t.checkIn();
  expect(read).toContain("Visa interview Monday 14:00");
  expect(t.posted.at(-1)).toEqual({ chat: "7", text: "how did the visa interview go?" });
  expect(t.posted).toHaveLength(2);
  expect(await t.last()).toMatchObject({
    status: "spoke",
    note: "The interview ended two hours ago.",
  });
  expect(await t.openFollowUps()).toEqual([]);
  expect((await t.log()).slice(-2)).toEqual([
    "agent: good luck, i'll ask how it went",
    "agent: how did the visa interview go?",
  ]);

  await t.checkIn();
  expect(t.posted).toHaveLength(2);
}, 20_000);

test("a quiet check-in posts nothing and leaves memory alone, and /proactive says why", async () => {
  const t = await startAgent("2026-12-26T10:00:00");
  await t.command("/proactive here");
  await t.checkIn();
  expect(await t.last()).toBeUndefined();

  t.world.model = () => ({ text: "Nothing is open." });
  goTo("2026-12-27T09:00:00");
  await t.checkIn();
  expect(t.posted).toEqual([]);
  expect(await t.log()).toEqual([]);
  expect(await t.command("/proactive")).toContain("quiet. Nothing is open.");
  expect(await t.nextAt()).toBeUndefined();
});

test("a message from the user takes the floor from a running check-in, and the follow-up stays open", async () => {
  const t = await startAgent("2026-12-26T10:00:00");
  await t.command("/proactive here");
  await t.addFollowUp("Ask about the parcel.", "2026-12-26T15:00:00");
  goTo("2026-12-26T15:00:00");
  let refusal = "";
  t.world.model = async (request, step) => {
    if (!request.includes("[check-in]")) return step === 0 ? send("yes?") : { text: "" };
    if (step === 0) {
      await t.say("hey");
      return send("did the parcel come?");
    }
    refusal = request;
    return { text: "They wrote first." };
  };
  await t.checkIn();
  expect(t.posted.map((p) => p.text)).toEqual(["yes?"]);
  expect(refusal).toContain("the user just wrote");
  expect(await t.openFollowUps()).toHaveLength(1);
  expect(await t.nextAt()).toBe(jakarta("2026-12-26T16:00:00"));
}, 20_000);

test("a check-in cannot change anything: no writes to the profile, and an app action is declined even when a policy allows it", async () => {
  const t = await startAgent("2026-12-26T10:00:00");
  await t.command("/proactive here");
  await t.agent.runtime.runPromise(Policies.use((p) => p.add("gmail.send", "allow")));
  goTo("2026-12-27T09:00:00");
  const results: string[] = [];
  t.world.model = (request, step) => {
    results.push(request);
    return step === 0
      ? execute(`return await tools.profile.manage({ action: "update", about: "x" })`)
      : step === 1
        ? execute(
            `return await tools.executor.call({ calls: [{ path: "gmail.send", input: {} }] })`,
          )
        : { text: "Nothing to say." };
  };
  await t.checkIn();
  expect(results[1]).toMatch(/Error/);
  expect(results[2]).toContain("a check-in runs without them");
  expect(t.executorCalls).toEqual([
    { name: "call", arguments: { calls: [{ path: "gmail.send", input: {} }] } },
    { name: "resume", arguments: { executionId: "e1", action: "decline" } },
  ]);
  expect(t.posted).toEqual([]);
});

test("a message Telegram refuses leaves the follow-up open for a later check-in", async () => {
  const t = await startAgent("2026-12-26T10:00:00");
  await t.command("/proactive here");
  await t.addFollowUp("Ask about the parcel.", "2026-12-26T15:00:00");
  goTo("2026-12-26T15:00:00");
  t.world.telegramDown = true;
  t.world.model = (_, step) => (step === 0 ? send("did it come?") : { text: "Could not send." });
  await t.checkIn();
  expect(await t.last()).toMatchObject({ status: "failed" });
  expect(await t.openFollowUps()).toHaveLength(1);
  expect(await t.log()).toEqual([]);

  t.world.telegramDown = false;
  goTo("2026-12-26T16:00:00");
  await t.checkIn();
  expect(t.posted.map((p) => p.text)).toEqual(["did it come?"]);
  expect(await t.openFollowUps()).toEqual([]);
});

test("a check-in cut off by a restart ends without posting its note", async () => {
  const t = await startAgent("2026-12-26T10:00:00");
  await t.command("/proactive here");
  goTo("2026-12-27T09:00:00");
  let cutOff: Promise<unknown> = Promise.resolve();
  await new Promise<void>((asked) => {
    t.world.model = () => {
      asked();
      return new Promise<Reply>(() => {});
    };
    cutOff = t.checkIn().catch(() => {});
  });
  await t.agent.runtime.dispose();
  await cutOff;

  t.world.model = () => ({ text: "Nothing is open." });
  t.agent.runtime = t.boot();
  await t.agent.runtime.runPromise(Bot.use((bot) => bot.recover));
  expect(t.posted).toEqual([]);
  expect(await t.last()).toMatchObject({ status: "quiet", note: "Nothing is open." });
});

test("after /proactive off the agent never wakes on its own", async () => {
  const t = await startAgent("2026-12-26T10:00:00");
  await t.command("/proactive here");
  await t.addFollowUp("Ask about the parcel.", "2026-12-26T15:00:00");
  await t.command("/proactive off");
  t.world.model = () => send("did it come?");
  goTo("2026-12-26T15:00:00");
  expect(await t.nextAt()).toBeUndefined();
  await t.checkIn();
  expect(t.posted).toEqual([]);
});

test("the next check-in waits for a reason, the day, the user's quiet, and longer after each unanswered message", async () => {
  const next = (facts: Partial<Parameters<typeof nextCheckIn>[0]>) =>
    Effect.runPromise(
      nextCheckIn({
        followUpAt: undefined,
        heardAt: 0,
        startedAt: 0,
        spokeAt: 0,
        unanswered: 0,
        timezone: "Asia/Jakarta",
        ...facts,
      }),
    );
  const noon = jakarta("2026-12-26T12:00:00");
  expect(await next({})).toBeUndefined();
  expect(await next({ heardAt: noon, startedAt: noon + 1 })).toBeUndefined();
  expect(await next({ heardAt: noon })).toBe(jakarta("2026-12-27T09:00:00"));
  expect(await next({ heardAt: noon, followUpAt: noon })).toBe(noon + HOUR / 2);
  expect(await next({ startedAt: noon, followUpAt: noon })).toBe(noon + HOUR);

  const evening = (hour: string) => next({ followUpAt: jakarta(`2026-12-26T${hour}`) });
  expect(await evening("20:59:00")).toBe(jakarta("2026-12-26T20:59:00"));
  expect(await evening("21:00:00")).toBe(jakarta("2026-12-27T09:00:00"));
  expect(await evening("03:00:00")).toBe(jakarta("2026-12-26T09:00:00"));

  const nine = jakarta("2026-12-26T09:00:00");
  const afterSilence = (unanswered: number) =>
    next({ followUpAt: nine, startedAt: nine, spokeAt: nine, unanswered });
  expect(await afterSilence(0)).toBe(nine + 6 * HOUR);
  expect(await afterSilence(1)).toBe(jakarta("2026-12-27T09:00:00"));
  expect(await afterSilence(2)).toBe(nine + 24 * HOUR);
  expect(await afterSilence(3)).toBe(nine + 48 * HOUR);
  expect(await afterSilence(9)).toBe(nine + 7 * 24 * HOUR);
});
