import {
  ChatEvent,
  ChatMessage,
  ChatState,
  ThreadSummary,
  WebChat,
  previewOf,
  titleOf,
  withThread,
  type Agent,
  type Attachment,
} from "@mizook/chat-sync";
import { Server } from "@yielded/sync/server";
import { ProtocolError } from "@yielded/sync";
import { Effect, Predicate, Schema } from "effect";
import type { Env } from "../env.ts";
import type { AgentInfo, WebThreadInfo } from "../host.ts";
import { hubObject } from "../objects.ts";

export const INTERNAL_PRINCIPAL = "internal";

/**
 * The thread list. Each thread's transcript lives in the agent that owns it;
 * `legacy` holds the transcripts kept here before that, until each agent takes its own.
 */
const ServerState = Schema.Struct({
  chat: ChatState,
  legacy: Schema.Record(Schema.String, Schema.Array(ChatMessage)),
});
type ServerState = typeof ServerState.Type;

/** The state before agents kept transcripts: each thread's newest messages lived here. */
const StateV0 = Schema.Struct({
  chat: Schema.Struct({
    agents: ChatState.fields.agents,
    threads: ChatState.fields.threads,
    defaultAgent: ChatState.fields.defaultAgent,
    transcripts: Schema.Record(
      Schema.String,
      Schema.Struct({ messages: Schema.Array(ChatMessage) }),
    ),
  }),
});

const promise = <A>(operation: string, f: () => Promise<A>) =>
  Effect.tryPromise({
    try: f,
    catch: (cause) =>
      new ProtocolError({
        reason: "Unavailable",
        message: `${operation}: ${cause instanceof Error ? cause.message : String(cause)}`,
      }),
  });

const agentView = (agent: AgentInfo, webDefault: AgentInfo): Agent => ({
  id: agent.id,
  slug: agent.slug,
  name: agent.name,
  isDefault: agent.isDefault,
  isWebDefault: agent.id === webDefault.id,
});

const threadSummary = (thread: WebThreadInfo): ThreadSummary => ({
  id: thread.id,
  title: thread.title,
  preview: thread.preview,
  created: thread.created,
  updated: thread.updated,
  agent: { id: thread.agent.id, slug: thread.agent.slug, name: thread.agent.name },
  archived: false,
});

const same = (left: unknown, right: unknown): boolean =>
  JSON.stringify(left) === JSON.stringify(right);

const threadOf = (state: ServerState, threadId: string): ThreadSummary | undefined =>
  state.chat.threads.find((thread) => thread.id === threadId);

const initialize = (env: Env) =>
  Effect.gen(function* () {
    const hub = hubObject(env);
    const [agents, webDefault, threads] = yield* promise("read the web chat", () =>
      Promise.all([hub.agents(), hub.webDefaultAgent(), hub.webThreads()]),
    );
    return {
      chat: {
        agents: agents.map((agent) => agentView(agent, webDefault)),
        threads: threads.map(threadSummary),
        defaultAgent: { slug: webDefault.slug, name: webDefault.name },
      },
      legacy: {},
    } satisfies ServerState;
  });

const migrate = ({ state }: { readonly state: Schema.Json; readonly fromVersion: number }) =>
  Effect.map(Schema.decodeUnknownEffect(StateV0)(state), (old) => {
    const { transcripts, ...chat } = old.chat;
    return {
      chat,
      legacy: Object.fromEntries(
        Object.entries(transcripts).flatMap(([threadId, transcript]) =>
          transcript.messages.length === 0 ? [] : [[threadId, transcript.messages]],
        ),
      ),
    } satisfies ServerState;
  });

const updatedThread = (
  state: ServerState,
  thread: ThreadSummary,
  result: { thread: ThreadSummary },
) =>
  Server.commit({
    state: { ...state, chat: withThread(state.chat, thread) },
    events: [ChatEvent.cases.Thread.make({ thread })],
    result,
  });

const create = (state: ServerState, payload: { readonly id: string; readonly agent?: string }) =>
  Effect.gen(function* () {
    const id = payload.id.trim();
    if (id === "") return yield* Effect.fail({ reason: "Give the chat an id." });
    const existing = threadOf(state, id);
    if (existing !== undefined)
      return Server.commit({ state, events: [], result: { thread: existing } });
    const agent =
      payload.agent === undefined
        ? (state.chat.agents.find((candidate) => candidate.slug === state.chat.defaultAgent.slug) ??
          state.chat.agents[0])
        : state.chat.agents.find((candidate) => candidate.slug === payload.agent);
    if (agent === undefined) return yield* Effect.fail({ reason: "No agent called that." });
    const at = Date.now();
    const thread: ThreadSummary = {
      id,
      title: "New chat",
      preview: "",
      created: at,
      updated: at,
      agent: { id: agent.id, slug: agent.slug, name: agent.name },
      archived: false,
    };
    return updatedThread(state, thread, { thread });
  });

const rename = (
  state: ServerState,
  payload: { readonly threadId: string; readonly title: string },
) =>
  Effect.gen(function* () {
    const thread = threadOf(state, payload.threadId);
    if (thread === undefined) return yield* Effect.fail({ reason: "That chat is gone." });
    const title = payload.title.replace(/\s+/g, " ").trim().slice(0, 120);
    if (title === "") return yield* Effect.fail({ reason: "Give the chat a name." });
    const updated: ThreadSummary = { ...thread, title, updated: Date.now() };
    return updatedThread(state, updated, { thread: updated });
  });

/**
 * Names a thread from its first turn. `from` is the title the user saw when the
 * turn began; if they renamed it meanwhile, the generated name is dropped.
 */
const autoTitle = (
  state: ServerState,
  payload: { readonly threadId: string; readonly title: string; readonly from: string },
) =>
  Effect.gen(function* () {
    const thread = threadOf(state, payload.threadId);
    if (thread === undefined) return yield* Effect.fail({ reason: "That chat is gone." });
    if (thread.title !== payload.from)
      return Server.commit({ state, events: [], result: { thread } });
    const title = payload.title.replace(/\s+/g, " ").trim().slice(0, 120);
    if (title === "") return yield* Effect.fail({ reason: "The name came back empty." });
    const updated: ThreadSummary = { ...thread, title, updated: Date.now() };
    return updatedThread(state, updated, { thread: updated });
  });

const archive = (state: ServerState, payload: { readonly threadId: string }) =>
  Effect.gen(function* () {
    const thread = threadOf(state, payload.threadId);
    if (thread === undefined) return yield* Effect.fail({ reason: "That chat is gone." });
    const updated: ThreadSummary = { ...thread, archived: true, updated: Date.now() };
    const { [thread.id]: _gone, ...legacy } = state.legacy;
    return Server.commit({
      state: { chat: withThread(state.chat, updated), legacy },
      events: [ChatEvent.cases.Thread.make({ thread: updated })],
      result: undefined,
    });
  });

const touch = (
  state: ServerState,
  payload: {
    readonly threadId: string;
    readonly text: string;
    readonly attachments?: ReadonlyArray<Attachment>;
  },
) =>
  Effect.gen(function* () {
    const thread = threadOf(state, payload.threadId);
    if (thread === undefined) return yield* Effect.fail({ reason: "That chat is gone." });
    const attachments = payload.attachments ?? [];
    const preview = previewOf(payload.text, attachments);
    if (preview === "") return Server.commit({ state, events: [], result: undefined });
    const updated: ThreadSummary = {
      ...thread,
      title: titleOf(thread, payload.text, attachments),
      preview,
      updated: Date.now(),
    };
    return Server.commit({
      state: { ...state, chat: withThread(state.chat, updated) },
      events: [ChatEvent.cases.Thread.make({ thread: updated })],
      result: undefined,
    });
  });

const takeLegacy = (state: ServerState, payload: { readonly threadId: string }) =>
  Effect.sync(() => {
    const messages = state.legacy[payload.threadId] ?? [];
    if (messages.length === 0) return Server.commit({ state, events: [], result: { messages } });
    const { [payload.threadId]: _taken, ...legacy } = state.legacy;
    return Server.commit({ state: { ...state, legacy }, events: [], result: { messages } });
  });

const refresh = (env: Env, state: ServerState) =>
  Effect.gen(function* () {
    const hub = hubObject(env);
    const [agents, webDefault] = yield* promise("refresh the agent list", () =>
      Promise.all([hub.agents(), hub.webDefaultAgent()]),
    );
    const nextAgents = agents.map((agent) => agentView(agent, webDefault));
    const nextDefault = { slug: webDefault.slug, name: webDefault.name };
    let events: ReadonlyArray<ChatEvent> = [];
    if (!same(nextAgents, state.chat.agents) || !same(nextDefault, state.chat.defaultAgent))
      events = [
        ...events,
        ChatEvent.cases.Agents.make({ agents: nextAgents, defaultAgent: nextDefault }),
      ];
    const nextThreads = state.chat.threads.map((thread) => {
      const agent = nextAgents.find((candidate) => candidate.id === thread.agent.id);
      const nextThread: ThreadSummary = {
        ...thread,
        agent:
          agent === undefined ? thread.agent : { id: agent.id, slug: agent.slug, name: agent.name },
        archived: thread.archived || agent === undefined,
      };
      if (!same(nextThread, thread))
        events = [...events, ChatEvent.cases.Thread.make({ thread: nextThread })];
      return nextThread;
    });
    return Server.commit({
      state: {
        ...state,
        chat: { agents: nextAgents, defaultAgent: nextDefault, threads: nextThreads },
      },
      events,
      result: undefined,
    });
  });

const INTERNAL_ACTIONS: ReadonlySet<string> = new Set(["autoTitle", "touch", "takeLegacy"]);

export const makeWebChatServer = (env: Env): Server.Definition<typeof WebChat.spec, never> =>
  Server.make(WebChat, {
    // The agent writes without a known source authority; `authorize` limits those
    // internal actions to its own principal. The browser client keeps this off.
    allowUnboundCommands: true,
    principal: Schema.String,
    state: ServerState,
    stateVersion: 1,
    migrate,
    initialize: initialize(env),
    snapshot: (state) => state.chat,
    authorize: ({ principal, operation }) =>
      Effect.suspend(() => {
        if (!Predicate.isTagged(operation, "action") && !Predicate.isTagged(operation, "result"))
          return Effect.void;
        const internalOnly = INTERNAL_ACTIONS.has(operation.action);
        if (internalOnly && principal !== INTERNAL_PRINCIPAL)
          return Effect.fail(
            new ProtocolError({ reason: "Forbidden", message: "That action is internal." }),
          );
        return Effect.void;
      }),
    actions: {
      create: ({ state, payload }) => create(state, payload),
      rename: ({ state, payload }) => rename(state, payload),
      autoTitle: ({ state, payload }) => autoTitle(state, payload),
      archive: ({ state, payload }) => archive(state, payload),
      refresh: ({ state }) => refresh(env, state),
      touch: ({ state, payload }) => touch(state, payload),
      takeLegacy: ({ state, payload }) => takeLegacy(state, payload),
    },
  });
