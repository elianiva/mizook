import type { Overview } from "@mizook/admin-api";
import { ClientFrameJson, ServerFrame } from "@mizook/chat-sync";
import { DurableObject } from "cloudflare:workers";
import { Effect, Option, Schema } from "effect";
import { Agent } from "./agent.ts";
import { Backup } from "./backup.ts";
import { Bot, RECOVER_AFTER_MS } from "./bot.ts";
import type { Env } from "./env.ts";
import { fromRefusable, StateError, ToolError } from "./errors.ts";
import {
  checkProfile,
  shortPlace,
  type AgentInfo,
  type AutomationsClient,
  type GlobalSkills,
} from "./host.ts";
import type { HubSkills } from "./hub.ts";
import { makeRuntime, type AppRuntime, type Capabilities } from "./runtime.ts";
import { agentObject, automationsObject, hubObject } from "./objects.ts";
import { Usage, type Spend } from "./usage.ts";
import { Artifacts } from "./artifacts.ts";
import { Commands } from "./commands.ts";
import { State } from "./state.ts";
import { Approvals } from "./approvals.ts";
import { WebThread } from "./chat/web-thread.ts";
import { WebLive } from "./chat/web-live.ts";
import * as read from "./admin/read.ts";
import { edit as applyEdit, type EditOutcome } from "./admin/edit.ts";

const RELOAD_DELAY_MS = 1_500;

type HubStub = ReturnType<typeof hubObject>;

const automationsClient = (
  rpc: () => ReturnType<typeof automationsObject>,
): AutomationsClient["Service"] => {
  return {
    create: (spec, action) =>
      Effect.promise(() => rpc().create(spec, action)).pipe(
        Effect.flatMap((change) =>
          change.ok
            ? Effect.succeed(change.automation)
            : Effect.fail(new ToolError({ reason: change.error })),
        ),
      ),
    list: (agent) => Effect.promise(() => rpc().list(agent)),
    cancel: (id) => Effect.promise(() => rpc().cancel(id)),
    pause: (id) => Effect.promise(() => rpc().pause(id)),
    resume: (id) =>
      Effect.promise(() => rpc().resume(id)).pipe(
        Effect.flatMap((r) =>
          r.error === undefined
            ? Effect.succeed(r.ok)
            : Effect.fail(new ToolError({ reason: r.error })),
        ),
      ),
    test: (id) => Effect.promise(() => rpc().test(id)),
    hookUrl: (id) => Effect.promise(() => rpc().hookUrl(id)),
    runs: (limit, automationId) =>
      Effect.promise(() =>
        rpc().runs(limit, automationId === undefined ? undefined : [automationId]),
      ),
  };
};

/** The Hub's global skills: one `HubSkills` stub per call, released when the call ends. */
const globalSkills = (hub: () => HubStub): GlobalSkills["Service"] => {
  const call = <A>(operation: string, f: (skills: HubSkills) => Promise<A>) =>
    Effect.tryPromise({
      try: async () => {
        const skills = await hub().globalSkills();
        try {
          return await f(skills);
        } finally {
          (skills as Partial<Disposable>)[Symbol.dispose]?.();
        }
      },
      catch: (cause) => new StateError({ operation, cause }),
    });
  return {
    list: call("global skills", (s) => s.list()),
    get: (name) => call("global skill", (s) => s.get(name)),
    save: (name, description, body) =>
      call("save global skill", (s) => s.save(name, description, body)).pipe(
        Effect.flatMap(fromRefusable),
      ),
    remove: (name) =>
      call("remove global skill", (s) => s.remove(name)).pipe(Effect.flatMap(fromRefusable)),
    touch: (name) => call("touch global skill", (s) => s.touch(name)),
    pin: (name) => call("pin global skill", (s) => s.pin(name)),
    setPinned: (name, pinned) => call("pin global skill", (s) => s.setPinned(name, pinned)),
    index: call("global skills", (s) => s.index()),
  };
};

export class AgentObject extends DurableObject<Env> {
  private runtime!: AppRuntime;
  private self!: AgentInfo;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const resumeInterruptedWork = () => this.alarm();
    const initialise = async () => {
      const id = this.doName.replace(/^agent:/, "");
      this.self = (await this.hub().agent(id)) ?? {
        id,
        slug: id,
        name: env.AGENT_NAME || "Mizook",
        role: "",
        persona: "",
        tools: undefined,
        doName: this.doName,
        isDefault: false,
        bound: [],
        created: 0,
        lastActive: 0,
      };
      this.runtime = makeRuntime(ctx.storage, env, this.capabilities());
      await this.runtime.runPromise(Effect.void);
    };
    void Effect.runPromise(
      Effect.promise(() => ctx.blockConcurrencyWhile(initialise)).pipe(
        Effect.andThen(Effect.promise(resumeInterruptedWork)),
      ),
    );
  }

  private get doName(): string {
    return this.ctx.id.name ?? "agent:main";
  }

  private hub(): HubStub {
    return hubObject(this.env);
  }

  private reloadRuntimeAfterReply(): void {
    const old = this.runtime;
    this.ctx.waitUntil(
      (async () => {
        await new Promise((resolve) => setTimeout(resolve, RELOAD_DELAY_MS));
        await old.dispose();
        this.self = (await this.hub().agent(this.self.id)) ?? this.self;
        this.runtime = makeRuntime(this.ctx.storage, this.env, this.capabilities());
        await this.runtime.runPromise(Effect.void);
      })(),
    );
  }

  private capabilities(): Capabilities {
    const hub = () => this.hub();
    const self = this.self;
    const reload = () => this.reloadRuntimeAfterReply();
    const peer = (doName: string) => agentObject(this.env, doName);
    return {
      self,
      agents: {
        all: Effect.promise(() => hub().agents()),
        bind: (place, slug) => Effect.promise(() => hub().bind(place, slug)),
        placeLabel: (place) =>
          Effect.tryPromise(() => hub().placeName(place)).pipe(
            Effect.map((name) => name ?? shortPlace(place)),
            Effect.orElseSucceed(() => shortPlace(place)),
          ),
        namePlace: (place, name) => Effect.promise(() => hub().setPlaceName(place, name)),
        createAgent: (spec) => Effect.promise(() => hub().createAgent(spec)),
        updateAgent: (key, patch) => Effect.promise(() => hub().updateAgent(key, patch)),
        deleteAgent: (key) => Effect.promise(() => hub().deleteAgent(key)),
        setAgentSetting: (doName, key, value) =>
          Effect.promise(() =>
            doName === self.doName
              ? this.setting(`agent:${self.slug}`, key, value)
              : peer(doName).setting(`agent:${self.slug}`, key, value),
          ).pipe(Effect.asVoid),
        reloadAgent: (doName) =>
          doName === self.doName
            ? Effect.sync(reload)
            : Effect.promise(() => peer(doName).reload()),
        ask: (agent, question) =>
          Effect.gen(function* () {
            const all = yield* Effect.promise(() => hub().agents());
            const wanted = agent.trim().replace(/^\//, "").toLowerCase();
            const found = all.find((a) => a.slug === wanted || a.name.toLowerCase() === wanted);
            if (!found) {
              return yield* new ToolError({
                reason: `no agent "${agent}". Agents: ${all.map((a) => a.slug).join(", ")}`,
              });
            }
            if (found.id === self.id) {
              return yield* new ToolError({ reason: "that is you: use your own memory" });
            }
            return yield* Effect.tryPromise({
              try: () => peer(found.doName).ask(question),
              catch: (cause) =>
                new ToolError({ reason: `asking ${found.slug} failed: ${String(cause)}` }),
            });
          }),
        spendAll: Effect.gen(function* () {
          const all = yield* Effect.promise(() => hub().agents());
          return yield* Effect.forEach(all, (a) =>
            Effect.promise(() => peer(a.doName).spend()).pipe(
              Effect.map((spend) => ({ name: a.slug, spend })),
            ),
          );
        }),
      },
      profile: {
        profile: Effect.tryPromise({
          try: () => hub().profile(),
          catch: (cause) => new StateError({ operation: "profile", cause }),
        }),
        updateProfile: (about, rules) =>
          checkProfile(about, rules).pipe(
            Effect.flatMap((change) =>
              Effect.tryPromise({
                try: () =>
                  hub().setProfile(
                    change.about,
                    change.rules === undefined ? undefined : [...change.rules],
                  ),
                catch: (cause) => new StateError({ operation: "profile", cause }),
              }),
            ),
          ),
      },
      globalSkills: globalSkills(hub),
      automations: automationsClient(() => automationsObject(this.env)),
      webSockets: (place) => this.ctx.getWebSockets(place),
    };
  }

  async reload(): Promise<void> {
    this.reloadRuntimeAfterReply();
  }

  async destroy(): Promise<void> {
    await this.runtime.dispose();
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }

  async ask(question: string): Promise<string> {
    return this.runtime.runPromise(Agent.use((agent) => agent.ask(question)));
  }

  async runTurn(place: string, text: string, requestId: string): Promise<string> {
    const reply = this.runtime.runPromise(Bot.use((bot) => bot.turn(place, text, requestId)));
    await this.rearmAlarm();
    return reply;
  }

  async postTo(place: string, text: string): Promise<void> {
    await this.runtime.runPromise(Bot.use((bot) => bot.postTo(place, text)));
  }

  async spend(): Promise<Spend> {
    return this.runtime.runPromise(Usage.use((usage) => usage.spend));
  }

  private readonly dashboardSql = {
    all: <T>(query: string, ...args: unknown[]) =>
      this.ctx.storage.sql.exec(query, ...(args as never[])).toArray() as T[],
  };

  /** The overview page, typed, for the Worker's pages that read one field of it. */
  async overview(): Promise<Overview> {
    return read.overview(this.dashboardSql, Date.now());
  }

  async dashboard(page: string, params: Record<string, string>): Promise<unknown> {
    const sql = this.dashboardSql;
    const now = Date.now();
    const num = (v: string | undefined) => (v === undefined || v === "" ? undefined : Number(v));
    switch (page) {
      case "overview":
        return this.overview();
      case "messages":
        return read.messages(sql, {
          ...(params.kind && { kind: params.kind }),
          ...(params.q && { q: params.q }),
          ...(num(params.before) !== undefined && { before: num(params.before)! }),
          limit: Math.min(Math.max(num(params.limit) ?? 50, 1), 50),
        });
      case "message":
        return read.message(sql, Number(params.i));
      case "memory":
        return read.memoryView(sql);
      case "usage":
        return read.usage(sql, Math.min(Math.max(Number(params.days) || 30, 1), 365), now);
      case "skills":
        return read.skills(sql);
      case "intents":
        return read.intents(sql);
      case "policies":
        return read.policies(sql);
      case "audit":
        return read.audit(sql);
      case "artifacts":
        return this.runtime.runPromise(Artifacts.use((artifacts) => artifacts.list));
      case "artifact":
        return this.runtime.runPromise(
          Artifacts.use((artifacts) => artifacts.source(params.name ?? "")).pipe(
            Effect.catchTag("ToolError", () => Effect.undefined),
          ),
        );
      default:
        return undefined;
    }
  }

  async edit(who: string, kind: string, input: unknown): Promise<EditOutcome> {
    const result = await this.runtime.runPromise(
      applyEdit(kind, input).pipe(
        Effect.match({
          onSuccess: (outcome) => outcome,
          onFailure: (error) => ({ ok: false as const, error: error.message }),
        }),
      ),
    );
    const data =
      input !== null && typeof input === "object" ? (input as Record<string, unknown>) : {};
    const action = typeof data.action === "string" ? data.action : "save";
    const label =
      kind === "skills" && typeof data.name === "string" && data.name !== "" ? `:${data.name}` : "";
    const target = kind === "intents" || kind === "policies" ? Number(data.id) || 0 : 0;
    await this.runtime.runPromise(
      State.use((state) =>
        state.audit(who, `agent:${kind}:${action}${label}`, target, result.ok),
      ).pipe(Effect.ignoreCause),
    );
    return result;
  }

  async act(who: string, action: string, id: number): Promise<boolean> {
    const done = await this.runtime.runPromise(
      Effect.gen(function* () {
        const bot = yield* Bot;
        if (action === "approve" || action === "deny" || action === "always") {
          const pending = yield* bot.approve(id, action !== "deny", action === "always");
          if (!pending) return { ok: false, after: undefined };
          return { ok: true, after: pending.resume };
        }
        return { ok: false, after: undefined };
      }),
    );
    await this.runtime.runPromise(State.use((state) => state.audit(who, action, id, done.ok)));
    if (done.after) {
      const resumeExecutorThenTurn = done.after;
      this.ctx.waitUntil(
        this.runtime.runPromise(
          resumeExecutorThenTurn.pipe(Effect.andThen(Effect.promise(() => this.rearmAlarm()))),
        ),
      );
    }
    return done.ok;
  }

  /** Changes or deletes an artifact; false when there is none. */
  async artifact(who: string, name: string, action: string): Promise<boolean> {
    const audit = (ok: boolean) =>
      State.use((state) => state.audit(who, `artifact:${action}:${name}`, 0, ok));
    return this.runtime.runPromise(
      Artifacts.use((artifacts) =>
        action === "delete"
          ? artifacts.remove(this.doName, name)
          : Effect.as(
              artifacts.setVisibility(name, action === "private" ? "private" : "public"),
              true,
            ),
      ).pipe(
        Effect.catchTag("ToolError", () => Effect.succeed(false)),
        Effect.tapCause(() => Effect.ignoreCause(audit(false))),
        Effect.tap(audit),
      ),
    );
  }

  async publishArtifact(
    who: string,
    name: string,
    content: string,
    contentType: string,
  ): Promise<{ ok: true; url: string } | { ok: false; error: string }> {
    const result = await this.runtime.runPromise(
      Artifacts.use((artifacts) => artifacts.publish(this.doName, name, content, contentType)).pipe(
        Effect.match({
          onSuccess: (made) => ({ ok: true as const, url: made.url }),
          onFailure: (e) => ({
            ok: false as const,
            error: "reason" in e ? e.reason : "Could not save it",
          }),
        }),
        Effect.catchCause(() => Effect.succeed({ ok: false as const, error: "Could not save it" })),
      ),
    );
    await this.runtime.runPromise(
      State.use((state) => state.audit(who, `artifact:create:${name}`, 0, result.ok)),
    );
    return result;
  }

  async stop(who: string): Promise<boolean> {
    const stopped = await this.runtime.runPromise(
      Effect.gen(function* () {
        const agent = yield* Agent;
        const turns = yield* agent.pending;
        const done = yield* Effect.forEach(turns, (turn) => agent.stop(turn.chatId));
        return done.some(Boolean);
      }),
    );
    await this.runtime.runPromise(State.use((state) => state.audit(who, "stop", 0, stopped)));
    return stopped;
  }

  async setting(who: string, key: string, value: string | undefined): Promise<string> {
    const reply = await this.runtime.runPromise(
      Effect.gen(function* () {
        const text = `/${key} ${value === undefined ? "reset" : value}`;
        return (yield* (yield* Commands).run("dashboard", text)) ?? "Unknown setting.";
      }),
    );
    await this.runtime.runPromise(State.use((state) => state.audit(who, `set:${key}`, 0, true)));
    return reply;
  }

  /**
   * A browser opening one web thread. The Worker checked who it is and passes
   * it as `x-mizook-actor`. The socket hibernates with the object between frames.
   */
  private openWebThread(request: Request): Response {
    const threadId = new URL(request.url).pathname.split("/").at(-1) ?? "";
    if (!/^[\w-]{1,64}$/.test(threadId)) return new Response("Bad thread", { status: 400 });
    const place = `web:${threadId}`;
    const pair = new WebSocketPair();
    const [browser, server] = [pair[0], pair[1]];
    // A heartbeat answers without waking the object.
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    this.ctx.acceptWebSocket(server, [place]);
    server.serializeAttachment({ place, who: request.headers.get("x-mizook-actor") ?? "web" });
    this.ctx.waitUntil(this.runtime.runPromise(WebThread.use((web) => web.open(server, place))));
    return new Response(null, { status: 101, webSocket: browser });
  }

  override async webSocketMessage(socket: WebSocket, data: string | ArrayBuffer): Promise<void> {
    const { place, who } = socket.deserializeAttachment() as { place: string; who: string };
    const text = typeof data === "string" ? data : new TextDecoder().decode(data);
    if (text === "ping") return socket.send("pong");
    const frame = Schema.decodeOption(ClientFrameJson)(text);
    if (Option.isNone(frame)) return;
    if (frame.value._tag === "Approve") {
      const { approvalId, action } = frame.value;
      const ok = await this.act(who, action, approvalId);
      await this.runtime.runPromise(
        Effect.gen(function* () {
          const live = yield* WebLive;
          const pending = yield* (yield* Approvals).unposted(place);
          yield* live.approvals(
            place,
            pending.map(({ id, summary, match, created }) => ({ id, summary, match, created })),
          );
          if (!ok)
            yield* live.send(
              socket,
              ServerFrame.cases.Notice.make({ reason: "That approval expired." }),
            );
        }).pipe(Effect.catchCause((cause) => Effect.logError("web approval failed", cause))),
      );
      return;
    }
    const received = frame.value;
    await this.runtime.runPromise(WebThread.use((web) => web.receive(socket, place, received)));
    await this.rearmAlarm();
  }

  override async webSocketClose(socket: WebSocket, code: number): Promise<void> {
    socket.close(code === 1005 ? 1000 : code);
  }

  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get("upgrade")?.toLowerCase() === "websocket")
      return this.openWebThread(request);
    const response = await this.runtime.runPromise(
      Bot.use((bot) => bot.webhook(request, (task) => this.ctx.waitUntil(task))),
    );
    await this.rearmAlarm();
    return response;
  }

  override async alarm(): Promise<void> {
    const attempt = <A, E, R>(label: string, effect: Effect.Effect<A, E, R>) =>
      this.runtime.runPromise(
        (effect as Effect.Effect<A, E, never>).pipe(
          Effect.catchCause((cause) => Effect.logError(`${label} failed`, cause)),
        ),
      );
    await attempt(
      "recovery",
      Bot.use((bot) => bot.recover),
    );
    await attempt(
      "backup",
      Backup.use((backup) => backup.backupIfDue(Date.now())),
    );
    await this.rearmAlarm();
  }

  private async rearmAlarm(): Promise<void> {
    const storage = this.ctx.storage;
    await this.runtime.runPromise(
      Effect.gen(function* () {
        const times = yield* Effect.all([
          Bot.use((bot) => bot.nextWake).pipe(
            Effect.catchCause(() => Effect.succeed(Date.now() + RECOVER_AFTER_MS)),
          ),
          Backup.use((backup) => backup.nextBackupAt).pipe(
            Effect.catchCause(() => Effect.undefined),
          ),
        ]);
        const at = times.filter((t): t is number => t !== undefined);
        if (at.length > 0) yield* Effect.promise(() => storage.setAlarm(Math.min(...at)));
      }),
    );
  }
}
