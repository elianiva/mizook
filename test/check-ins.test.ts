import { Memory, Store } from "@mizook/memory";
import { Effect } from "effect";
import { DatabaseSync } from "node:sqlite";
import { expect, onTestFinished, test, vi } from "vite-plus/test";
import { Bot } from "../src/bot.ts";
import { CheckIns, nextCheckIn } from "../src/check-ins.ts";
import { Commands } from "../src/commands.ts";
import type { Env } from "../src/env.ts";
import { FollowUps } from "../src/follow-ups.ts";
import { Github } from "../src/github.ts";
import { Policies } from "../src/policies.ts";
import { makeRuntime } from "../src/runtime.ts";
import { Sql } from "../src/sql.ts";
import { agentInfo, fakeAgents, fakeProfileStore } from "./fake-host.ts";

const HOUR = 3_600_000;
const AMP_THREAD = "T-01a2b350-3369-706a-8feb-47395d34f112";
const WATCHING = { GH_NOTIFICATIONS_TOKEN: "gh", AMP_TOKEN: "amp" };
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
const startAgent = async (at: string, tokens: Partial<Env> = {}) => {
  vi.useFakeTimers({ toFake: ["Date"], now: jakarta(at) });
  const posted: Array<{ chat: string; text: string }> = [];
  const plainTexts: string[] = [];
  const executorCalls: Array<{ name: string; arguments: Record<string, unknown> }> = [];
  const world = {
    model: (() => ({ text: "" })) as Model,
    telegramDown: false,
    github: [] as ReadonlyArray<object>,
    githubStatus: 200,
    ampThreads: [] as ReadonlyArray<object>,
  };
  const asked: Array<{ method: string; url: string; token: string | null; body: unknown }> = [];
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
      if (body.rich_message === undefined && !("parse_mode" in body))
        plainTexts.push(body.text ?? "");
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
    if (/^https:\/\/(api\.github|ampcode)\.com\//.test(request.url)) {
      asked.push({
        method: request.method,
        url: request.url,
        token: request.headers.get("authorization"),
        body: request.method === "POST" ? await request.json() : undefined,
      });
      const { pathname } = new URL(request.url);
      if (pathname === "/notifications")
        return Response.json(world.githubStatus === 200 ? world.github : { message: "Bad token" }, {
          status: world.githubStatus,
        });
      if (pathname === "/api/v2/user/threads") return Response.json({ threads: world.ampThreads });
      if (pathname === "/api/v2/threads")
        return Response.json({
          thread: { id: AMP_THREAD, url: `https://ampcode.com/threads/${AMP_THREAD}` },
        });
      return new Response("not found", { status: 404 });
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
        ...tokens,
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
    plainTexts,
    executorCalls,
    world,
    asked,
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
    nextWake: () => agent.runtime.runPromise(CheckIns.use((checkIns) => checkIns.nextWake)),
    pendingApproval: () =>
      agent.runtime.runPromise(
        Sql.use((sql) =>
          sql.exec<{ id: number; summary: string }>(
            "test",
            `SELECT id, summary FROM app_approvals`,
          ),
        ),
      ),
    answer: async (id: number, approved: boolean, always = false) => {
      const pending = await agent.runtime.runPromise(
        Bot.use((bot) => bot.approve(id, approved, always)),
      );
      await agent.runtime.runPromise(pending!.resume);
    },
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

test("an automation that sends nothing keeps its closing note out of the chat and memory, also after a restart", async () => {
  const t = await startAgent("2026-12-26T10:00:00");
  const event = (text: string, id: string) =>
    t.agent.runtime.runPromise(Bot.use((bot) => bot.turn("telegram:7", text, id)));
  t.world.model = () => ({ text: "Silent: the owner closed it." });
  expect(await event("[automation #4] Alert me to new issues.", "hook:4:a")).toBe(
    "Silent: the owner closed it.",
  );
  expect(t.posted).toEqual([]);
  expect(await t.log()).toEqual(["user: [automation #4] Alert me to new issues."]);

  let cutOff: Promise<unknown> = Promise.resolve();
  await new Promise<void>((asked) => {
    t.world.model = () => {
      asked();
      return new Promise<Reply>(() => {});
    };
    cutOff = event("[automation #4] Alert me again.", "hook:4:b").catch(() => {});
  });
  await t.agent.runtime.dispose();
  await cutOff;
  t.world.model = () => ({ text: "Silent: still the owner." });
  t.agent.runtime = t.boot();
  await t.agent.runtime.runPromise(Bot.use((bot) => bot.recover));
  expect(t.posted).toEqual([]);
}, 20_000);

test("an automation that writes its alert as closing text still reaches the chat and memory, once", async () => {
  const t = await startAgent("2026-12-26T10:00:00");
  const event = (id: string) =>
    t.agent.runtime.runPromise(
      Bot.use((bot) => bot.turn("telegram:7", "[automation #4] Alert me to new issues.", id)),
    );
  t.world.model = () => ({ text: "Silent failure in CI: the deploy job never ran." });
  await event("hook:4:a");
  t.world.model = (_, step) => (step === 0 ? send("new issue #9") : { text: "Alert sent." });
  await event("hook:4:b");
  expect(t.posted.map((p) => p.text)).toEqual([
    "Silent failure in CI: the deploy job never ran.",
    "new issue #9",
  ]);
  expect(await t.log()).toContain("agent: Silent failure in CI: the deploy job never ran.");
}, 20_000);

test("a user who writes during an automation's turn gets its closing text, but another automation's event does not post it", async () => {
  const t = await startAgent("2026-12-26T10:00:00");
  const event = (text: string, id: string) =>
    t.agent.runtime.runPromise(Bot.use((bot) => bot.turn("telegram:7", text, id)));
  t.world.model = async (_, step) => {
    if (step === 0) {
      await event("[automation #5] Another event.", "hook:5:a");
      return execute("return 1");
    }
    return { text: "Silent: nothing new." };
  };
  await event("[automation #4] An event.", "hook:4:a");
  expect(t.posted).toEqual([]);

  t.world.model = async (_, step) => {
    if (step === 0) {
      await t.say("what's up?");
      return execute("return 1");
    }
    return { text: "not much" };
  };
  await event("[automation #4] A later event.", "hook:4:b");
  expect(t.posted).toEqual([{ chat: "7", text: "not much" }]);
}, 20_000);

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
        urgentNewsAt: undefined,
        newsAt: undefined,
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

  expect(await next({ urgentNewsAt: noon })).toBe(noon);
  expect(await next({ newsAt: noon })).toBe(jakarta("2026-12-27T09:00:00"));
  expect(await next({ newsAt: jakarta("2026-12-26T03:00:00"), startedAt: 1 })).toBe(nine);
  const urgentAfterSilence = (unanswered: number) =>
    next({ urgentNewsAt: nine, followUpAt: nine, startedAt: nine, spokeAt: nine, unanswered });
  expect(await urgentAfterSilence(0)).toBe(nine + HOUR);
  expect(await urgentAfterSilence(2)).toBe(nine + 4 * HOUR);
  expect(await urgentAfterSilence(9)).toBe(nine + 6 * HOUR);
});

const notification = (id: string, reason: string, title: string, at: string) => ({
  id,
  reason,
  updated_at: new Date(jakarta(at)).toISOString(),
  subject: { title, type: "PullRequest", url: "https://api.github.com/repos/o/r/pulls/12" },
  repository: { full_name: "o/r" },
});

test("news that waits on the user wakes the agent within a look, is told once, and comes back only when it changes", async () => {
  const t = await startAgent("2026-12-26T10:00:00", WATCHING);
  await t.command("/proactive here");
  const prompts: string[] = [];
  t.world.model = (request, step) => {
    if (step > 0) return { text: "A review waits." };
    prompts.push(request);
    return send("sam wants your review on o/r#12");
  };
  goTo("2026-12-26T11:00:00");
  await t.checkIn();
  expect(prompts).toEqual([]);
  expect(await t.nextWake()).toBe(jakarta("2026-12-26T11:10:00"));

  t.world.github = [notification("1", "review_requested", "Fix login", "2026-12-26T11:05:00")];
  goTo("2026-12-26T11:10:00");
  await t.checkIn();
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toContain("Fix login");
  expect(prompts[0]).toContain("/repos/o/r/pulls/12");
  expect(t.posted.map((p) => p.text)).toEqual(["sam wants your review on o/r#12"]);

  goTo("2026-12-26T18:00:00");
  await t.checkIn();
  expect(prompts).toHaveLength(1);

  t.world.github = [notification("1", "review_requested", "Fix login", "2026-12-26T18:05:00")];
  goTo("2026-12-26T18:10:00");
  await t.checkIn();
  expect(prompts).toHaveLength(2);
  expect(
    t.asked.filter((a) => a.url.includes("github")).every((a) => a.token === "Bearer gh"),
  ).toBe(true);
}, 20_000);

test("news the user reads before the agent may speak is dropped without a model call", async () => {
  const t = await startAgent("2026-12-26T10:00:00", WATCHING);
  await t.command("/proactive here");
  let calls = 0;
  t.world.model = () => {
    calls++;
    return { text: "" };
  };
  t.world.github = [notification("1", "mention", "Fix login", "2026-12-26T10:05:00")];
  goTo("2026-12-26T10:10:00");
  await t.checkIn();
  expect(await t.nextAt()).toBe(jakarta("2026-12-26T10:30:00"));

  t.world.github = [];
  goTo("2026-12-26T10:30:00");
  await t.checkIn();
  expect(calls).toBe(0);
  expect(await t.nextAt()).toBe(jakarta("2026-12-27T09:00:00"));
});

test("only an unread Amp thread whose agent stopped after check-ins began counts as news", async () => {
  const t = await startAgent("2026-12-26T10:00:00", WATCHING);
  await t.command("/proactive here");
  let read = "";
  t.world.model = (request) => {
    read = request;
    return { text: "" };
  };
  const thread = (title: string, state: string, at: string, unread = true) => ({
    id: AMP_THREAD.replace(/.{12}$/, title.padStart(12, "0")),
    title: `thread ${title}`,
    creatorUserID: "u",
    unread,
    agentState: { state, updatedAt: new Date(jakarta(at)).toISOString() },
    stats: { messageCount: 4, userMessageCount: 1 },
  });
  t.world.ampThreads = [
    thread("a1", "idle", "2026-12-26T11:00:00"),
    thread("b2", "working", "2026-12-26T11:00:00"),
    thread("c3", "idle", "2026-12-26T11:00:00", false),
    thread("d4", "idle", "2026-12-26T09:00:00"),
    thread("e5", "awaiting_approval", "2026-12-26T11:00:00"),
  ];
  goTo("2026-12-26T11:10:00");
  await t.checkIn();
  expect(["a1", "b2", "c3", "d4", "e5"].filter((id) => read.includes(`thread ${id}`))).toEqual([
    "a1",
    "e5",
  ]);
});

test("a token GitHub refuses shows in /proactive and leaves Amp's news working", async () => {
  const t = await startAgent("2026-12-26T10:00:00", WATCHING);
  await t.command("/proactive here");
  t.world.githubStatus = 401;
  goTo("2026-12-26T11:00:00");
  await t.checkIn();
  const shown = await t.command("/proactive");
  expect(shown).toContain("Watching GitHub and Amp.");
  expect(shown).toContain("GitHub: 401");
  expect(shown).not.toContain("Amp: ");
});

test("an Amp thread starts only after the user approves, and a check-in cannot start one", async () => {
  const t = await startAgent("2026-12-26T10:00:00", WATCHING);
  await t.command("/proactive here");
  const start = `return await tools.amp.start({ prompt: "Fix the failed run", project: "eli/mizook" })`;
  const started = () => t.asked.filter((a) => a.method === "POST");
  t.world.model = (_, step) => (step === 0 ? execute(start) : { text: "" });
  await t.say("let amp fix it");
  expect(started()).toEqual([]);
  const [pending] = await t.pendingApproval();
  expect(pending!.summary).toContain("eli/mizook");
  expect(pending!.summary).toContain("Fix the failed run");

  let told = "";
  t.world.model = (request) => {
    told = request;
    return { text: "" };
  };
  await t.answer(pending!.id, true, true);
  expect(started()).toMatchObject([
    {
      url: "https://ampcode.com/api/v2/threads",
      token: "Bearer amp",
      body: { message: "Fix the failed run", project: "eli/mizook" },
    },
  ]);
  expect(told).toContain(`Started https://ampcode.com/threads/${AMP_THREAD}`);

  goTo("2026-12-27T09:00:00");
  let result = "";
  t.world.model = (request, step) => {
    result = request;
    return step === 0 ? execute(start) : { text: "" };
  };
  await t.checkIn();
  expect(result).toContain("Error");
  expect(started()).toHaveLength(1);

  t.world.model = (_, step) => (step === 0 ? execute(start) : { text: "" });
  await t.say("again");
  expect(started()).toHaveLength(2);
}, 20_000);

test("a GitHub path cannot send the token to another host", async () => {
  const t = await startAgent("2026-12-26T10:00:00", WATCHING);
  const answers: string[] = [];
  for (const path of ["//evil.test/x", "https://evil.test/x", "/\\evil.test/x", "user"])
    answers.push(
      await t.agent.runtime.runPromise(
        Github.use((github) => github.read(path)).pipe(
          Effect.catch((e) => Effect.succeed(e.message)),
        ),
      ),
    );
  expect(answers).toEqual(Array(4).fill(expect.stringContaining("give a path on")));
  expect(t.asked).toEqual([]);
});

test("a command's reply reaches Telegram as plain text, with its lines and # numbers intact", async () => {
  const t = await startAgent("2026-12-26T10:00:00");
  await t.command("/proactive here");
  await t.addFollowUp("Ask about the parcel.", "2026-12-26T15:00:00");
  await t.say("/proactive");
  expect(t.plainTexts).toHaveLength(1);
  expect(t.plainTexts[0]).toMatch(/\nFollow-ups:\n#1 after .*Ask about the parcel\.$/);
});

test("an automation that stored a label talks in the check-in place or the last place with that label, and nowhere else", async () => {
  const t = await startAgent("2026-12-26T10:00:00");
  await t.agent.runtime.runPromise(
    Commands.use((commands) => commands.run("telegram:-100", "/proactive here")),
  );
  await t.say("hi");
  t.posted.length = 0;
  const postTo = (place: string) =>
    t.agent.runtime.runPromise(Bot.use((bot) => bot.postTo(place, "an alert")));
  await postTo("group");
  await postTo("DM");
  await expect(postTo("topic 9")).rejects.toThrow("names no place");
  t.world.model = (_, step) => (step === 0 ? send("the brief") : { text: "" });
  await t.agent.runtime.runPromise(Bot.use((bot) => bot.turn("group", "brief me", "auto:6")));
  expect(t.posted).toEqual([
    { chat: "-100", text: "an alert" },
    { chat: "7", text: "an alert" },
    { chat: "-100", text: "the brief" },
  ]);
}, 20_000);
