import {
  ChatEvent,
  ChatMessage,
  ChatState,
  MAX_ATTACHMENTS,
  MAX_ATTACHMENT_BYTES,
  ThreadSummary,
  ThreadTranscript,
  WebChat,
  emptyTranscript,
  fitTranscripts,
  previewOf,
  titleOf,
  withNewThread,
  withThread,
  withLive,
  withStatus,
  withTranscript,
  type Agent,
  type Approval,
  type Attachment,
} from "@mizook/chat-sync";
import { Server } from "@yielded/sync/server";
import { ProtocolError } from "@yielded/sync";
import { Effect, Predicate, Schema } from "effect";
import type { Env } from "../env.ts";
import type { AgentInfo, WebThreadInfo } from "../host.ts";
import { agentDoName, agentObject, hubObject } from "../objects.ts";
import type { WebState, WebStatus } from "./types.ts";

export const INTERNAL_PRINCIPAL = "internal";

const ServerState = Schema.Struct({
  chat: ChatState,
  nextMessageId: Schema.Int,
});
type ServerState = typeof ServerState.Type;

const agentOf = (env: Env, thread: ThreadSummary) => agentObject(env, agentDoName(thread.agent.id));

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

const transcriptOf = (state: WebState): ThreadTranscript => ({
  messages: state.messages.map((message) => ({
    id: message.id,
    role: message.role,
    text: message.text,
    at: message.at,
    ...(message.attachments !== undefined && { attachments: message.attachments }),
  })),
  running: state.running,
  approvals: state.approvals.map(({ id, summary, match, created }) => ({
    id,
    summary,
    match,
    created,
  })),
});

const approvalsOf = (status: WebStatus): ReadonlyArray<Approval> =>
  status.approvals.map(({ id, summary, match, created }) => ({ id, summary, match, created }));

/** Every commit fits the transcripts into the source's size limit. */
const commit = <Result>(plan: {
  readonly state: ServerState;
  readonly events: ReadonlyArray<ChatEvent>;
  readonly result: Result;
}) => Server.commit({ ...plan, state: { ...plan.state, chat: fitTranscripts(plan.state.chat) } });

const same = (left: unknown, right: unknown): boolean =>
  JSON.stringify(left) === JSON.stringify(right);

const threadOf = (state: ServerState, threadId: string): ThreadSummary | undefined =>
  state.chat.threads.find((thread) => thread.id === threadId);

const transcriptOfThread = (state: ServerState, threadId: string): ThreadTranscript =>
  state.chat.transcripts[threadId] ?? emptyTranscript;

const initialize = (env: Env) =>
  Effect.gen(function* () {
    const hub = hubObject(env);
    const [agents, webDefault, threads] = yield* promise("read the web chat", () =>
      Promise.all([hub.agents(), hub.webDefaultAgent(), hub.webThreads()]),
    );
    const states = yield* Effect.forEach(
      threads,
      (thread) =>
        promise("read a saved web thread", () =>
          agentObject(env, thread.agent.doName).webState(`web:${thread.id}`, 0),
        ).pipe(Effect.map((state) => ({ thread, state }))),
      { concurrency: 4 },
    );
    const nextMessageId = states.reduce(
      (next, { state }) =>
        state.messages.reduce((highest, message) => Math.max(highest, message.id + 1), next),
      1,
    );
    const chat: ChatState = {
      agents: agents.map((agent) => agentView(agent, webDefault)),
      threads: threads.map(threadSummary),
      defaultAgent: { slug: webDefault.slug, name: webDefault.name },
      transcripts: Object.fromEntries(
        states.map(({ thread, state }) => [thread.id, transcriptOf(state)]),
      ),
    };
    return { chat: fitTranscripts(chat), nextMessageId } satisfies ServerState;
  });

const create = (state: ServerState, payload: { readonly id: string; readonly agent?: string }) =>
  Effect.gen(function* () {
    const id = payload.id.trim();
    if (id === "") return yield* Effect.fail({ reason: "Give the chat an id." });
    const existing = threadOf(state, id);
    if (existing !== undefined) return commit({ state, events: [], result: { thread: existing } });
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
    const chat = withNewThread(state.chat, thread);
    return commit({
      state: { ...state, chat },
      events: [ChatEvent.cases.Thread.make({ thread })],
      result: { thread },
    });
  });

const send = (
  env: Env,
  state: ServerState,
  payload: {
    readonly threadId: string;
    readonly text: string;
    readonly requestId: string;
    readonly attachments?: ReadonlyArray<Attachment>;
  },
) =>
  Effect.gen(function* () {
    const thread = threadOf(state, payload.threadId);
    if (thread === undefined) return yield* Effect.fail({ reason: "That chat is gone." });
    const text = payload.text.trim();
    const attachments = payload.attachments ?? [];
    if (text === "" && attachments.length === 0)
      return yield* Effect.fail({ reason: "Say something first." });
    if (text.length > 20_000) return yield* Effect.fail({ reason: "That message is too long." });
    if (attachments.length > MAX_ATTACHMENTS)
      return yield* Effect.fail({ reason: `Up to ${MAX_ATTACHMENTS} images at a time.` });
    for (const attachment of attachments) {
      if (!/^inbox\/web\/[\w-]+\.(?:png|jpe?g|webp|gif|avif)$/.test(attachment.key))
        return yield* Effect.fail({ reason: "That image is not one of ours." });
      if (!attachment.type.startsWith("image/"))
        return yield* Effect.fail({ reason: "Only images can be sent." });
      if (attachment.size <= 0 || attachment.size > MAX_ATTACHMENT_BYTES)
        return yield* Effect.fail({ reason: "That image is too large." });
      // A key the upload route did not issue would leave a broken image in the chat.
      const stored = yield* promise("read an uploaded image", () => env.Files.head(attachment.key));
      if (stored === null)
        return yield* Effect.fail({ reason: "That image is gone. Add it again." });
    }
    const requestId = payload.requestId.trim();
    if (requestId === "") return yield* Effect.fail({ reason: "Missing message id." });
    const transcript = transcriptOfThread(state, thread.id);
    const alreadySent = transcript.messages.find((message) => message.requestId === requestId);
    if (alreadySent !== undefined)
      return commit({ state, events: [], result: { message: alreadySent } });
    const at = Date.now();
    const message: ChatMessage = {
      id: state.nextMessageId,
      role: "user",
      text,
      at,
      requestId,
      ...(attachments.length > 0 && { attachments }),
    };
    const first = thread.title === "New chat";
    const title = titleOf(thread, text, attachments);
    const preview = previewOf(text, attachments);
    const updated: ThreadSummary = { ...thread, title, preview, updated: at };
    const result = yield* promise("start a web turn", () =>
      agentOf(env, thread).webTurn(`web:${thread.id}`, text, requestId, title, first, attachments),
    );
    if (!result.ok) return yield* Effect.fail({ reason: result.reason });
    // A send this source rolled back may reach the agent again after its turn ended.
    const chat = withTranscript(
      withThread(state.chat, updated),
      thread.id,
      withStatus(
        { ...transcript, messages: [...transcript.messages, message] },
        result.running,
        transcript.approvals,
      ),
    );
    return commit({
      state: { chat, nextMessageId: state.nextMessageId + 1 },
      events: [
        ChatEvent.cases.Thread.make({ thread: updated }),
        ChatEvent.cases.Message.make({ threadId: thread.id, message }),
        ChatEvent.cases.Status.make({
          threadId: thread.id,
          running: result.running,
          approvals: transcript.approvals,
        }),
      ],
      result: { message },
    });
  });

const stop = (env: Env, state: ServerState, payload: { readonly threadId: string }) =>
  Effect.gen(function* () {
    const thread = threadOf(state, payload.threadId);
    if (thread === undefined) return yield* Effect.fail({ reason: "That chat is gone." });
    const ok = yield* promise("stop a web turn", () =>
      agentOf(env, thread).webStop(`web:${thread.id}`),
    );
    const transcript = transcriptOfThread(state, thread.id);
    if (!transcript.running) return commit({ state, events: [], result: { ok } });
    return commit({
      state: {
        ...state,
        chat: withTranscript(
          state.chat,
          thread.id,
          withStatus(transcript, false, transcript.approvals),
        ),
      },
      events: [
        ChatEvent.cases.Status.make({
          threadId: thread.id,
          running: false,
          approvals: transcript.approvals,
        }),
      ],
      result: { ok },
    });
  });

const approve = (
  env: Env,
  principal: string,
  state: ServerState,
  payload: {
    readonly threadId: string;
    readonly approvalId: number;
    readonly action: "approve" | "always" | "deny";
  },
) =>
  Effect.gen(function* () {
    const thread = threadOf(state, payload.threadId);
    if (thread === undefined) return yield* Effect.fail({ reason: "That chat is gone." });
    const acted = yield* promise("answer an approval", () =>
      agentOf(env, thread).act(principal, payload.action, payload.approvalId),
    );
    if (!acted) return yield* Effect.fail({ reason: "That approval expired." });
    const transcript = transcriptOfThread(state, thread.id);
    const approvals = transcript.approvals.filter((approval) => approval.id !== payload.approvalId);
    return commit({
      state: {
        ...state,
        chat: withTranscript(state.chat, thread.id, withStatus(transcript, true, approvals)),
      },
      events: [ChatEvent.cases.Status.make({ threadId: thread.id, running: true, approvals })],
      result: { ok: true },
    });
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
    return commit({
      state: { ...state, chat: withThread(state.chat, updated) },
      events: [ChatEvent.cases.Thread.make({ thread: updated })],
      result: { thread: updated },
    });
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
    if (thread.title !== payload.from) return commit({ state, events: [], result: { thread } });
    const title = payload.title.replace(/\s+/g, " ").trim().slice(0, 120);
    if (title === "") return yield* Effect.fail({ reason: "The name came back empty." });
    const updated: ThreadSummary = { ...thread, title, updated: Date.now() };
    return commit({
      state: { ...state, chat: withThread(state.chat, updated) },
      events: [ChatEvent.cases.Thread.make({ thread: updated })],
      result: { thread: updated },
    });
  });

const archive = (state: ServerState, payload: { readonly threadId: string }) =>
  Effect.gen(function* () {
    const thread = threadOf(state, payload.threadId);
    if (thread === undefined) return yield* Effect.fail({ reason: "That chat is gone." });
    const updated: ThreadSummary = { ...thread, archived: true, updated: Date.now() };
    return commit({
      state: { ...state, chat: withThread(state.chat, updated) },
      events: [ChatEvent.cases.Thread.make({ thread: updated })],
      result: undefined,
    });
  });

const refresh = (
  env: Env,
  state: ServerState,
  payload: { readonly threadId?: string; readonly load?: boolean },
) =>
  Effect.gen(function* () {
    if (payload.threadId !== undefined) {
      const thread = threadOf(state, payload.threadId);
      if (thread === undefined) return yield* Effect.fail({ reason: "That chat is gone." });
      if (payload.load === true) {
        // The kept transcript may be only its newest messages, so the agent's copy wins.
        const saved = transcriptOf(
          yield* promise("load a web thread", () =>
            agentOf(env, thread).webState(`web:${thread.id}`, 0),
          ),
        );
        const kept = transcriptOfThread(state, thread.id);
        const transcript: ThreadTranscript = {
          ...saved,
          ...(kept.streaming !== undefined && { streaming: kept.streaming }),
          viewed: Date.now(),
        };
        const chat = fitTranscripts(withTranscript(state.chat, thread.id, transcript));
        const nextMessageId = saved.messages.reduce(
          (next, message) => Math.max(next, message.id + 1),
          state.nextMessageId,
        );
        return commit({
          state: { chat, nextMessageId },
          events: [
            ChatEvent.cases.Transcript.make({
              threadId: thread.id,
              transcript: chat.transcripts[thread.id] ?? emptyTranscript,
            }),
          ],
          result: undefined,
        });
      }
      const status = yield* promise("refresh a web thread", () =>
        agentOf(env, thread).webStatus(`web:${thread.id}`),
      );
      const transcript = transcriptOfThread(state, thread.id);
      const approvals = approvalsOf(status);
      if (transcript.running === status.running && same(transcript.approvals, approvals))
        return commit({ state, events: [], result: undefined });
      return commit({
        state: {
          ...state,
          chat: withTranscript(
            state.chat,
            thread.id,
            withStatus(transcript, status.running, approvals),
          ),
        },
        events: [
          ChatEvent.cases.Status.make({ threadId: thread.id, running: status.running, approvals }),
        ],
        result: undefined,
      });
    }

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
    return commit({
      state: {
        ...state,
        chat: {
          ...state.chat,
          agents: nextAgents,
          defaultAgent: nextDefault,
          threads: nextThreads,
        },
      },
      events,
      result: undefined,
    });
  });

const appendAgent = (
  state: ServerState,
  payload: {
    readonly threadId: string;
    readonly text: string;
  },
) =>
  Effect.gen(function* () {
    const thread = threadOf(state, payload.threadId);
    if (thread === undefined) return yield* Effect.fail({ reason: "That chat is gone." });
    const text = payload.text.trim();
    if (text === "") return yield* Effect.fail({ reason: "Nothing to add." });
    const at = Date.now();
    const message: ChatMessage = {
      id: state.nextMessageId,
      role: "agent",
      text,
      at,
    };
    const transcript = withLive(transcriptOfThread(state, thread.id), "");
    const updated: ThreadSummary = {
      ...thread,
      title: titleOf(thread, text),
      preview: previewOf(text),
      updated: at,
    };
    return commit({
      state: {
        chat: withTranscript(withThread(state.chat, updated), thread.id, {
          ...transcript,
          messages: [...transcript.messages, message],
        }),
        nextMessageId: state.nextMessageId + 1,
      },
      events: [
        ChatEvent.cases.Thread.make({ thread: updated }),
        ChatEvent.cases.Message.make({ threadId: thread.id, message }),
      ],
      result: { message },
    });
  });

const setStatus = (
  state: ServerState,
  payload: {
    readonly threadId: string;
    readonly running: boolean;
    readonly approvals: ReadonlyArray<Approval>;
  },
) =>
  Effect.gen(function* () {
    const thread = threadOf(state, payload.threadId);
    if (thread === undefined) return yield* Effect.fail({ reason: "That chat is gone." });
    const transcript = transcriptOfThread(state, thread.id);
    if (transcript.running === payload.running && same(transcript.approvals, payload.approvals))
      return commit({ state, events: [], result: undefined });
    return commit({
      state: {
        ...state,
        chat: withTranscript(
          state.chat,
          thread.id,
          withStatus(transcript, payload.running, payload.approvals),
        ),
      },
      events: [
        ChatEvent.cases.Status.make({
          threadId: thread.id,
          running: payload.running,
          approvals: payload.approvals,
        }),
      ],
      result: undefined,
    });
  });

const setLive = (
  state: ServerState,
  payload: { readonly threadId: string; readonly text: string },
) =>
  Effect.gen(function* () {
    const thread = threadOf(state, payload.threadId);
    if (thread === undefined) return yield* Effect.fail({ reason: "That chat is gone." });
    const transcript = transcriptOfThread(state, thread.id);
    const shown = transcript.streaming ?? "";
    if (shown === payload.text) return commit({ state, events: [], result: undefined });
    // A reply grows a token at a time, so most events carry only the new tokens.
    const change =
      shown !== "" && payload.text.startsWith(shown)
        ? { append: payload.text.slice(shown.length) }
        : { text: payload.text };
    return commit({
      state: {
        ...state,
        chat: withTranscript(state.chat, thread.id, withLive(transcript, payload.text)),
      },
      events: [ChatEvent.cases.Live.make({ threadId: thread.id, ...change })],
      result: undefined,
    });
  });

const INTERNAL_ACTIONS: ReadonlySet<string> = new Set([
  "appendAgent",
  "setStatus",
  "setLive",
  "autoTitle",
]);

export const makeWebChatServer = (env: Env): Server.Definition<typeof WebChat.spec, never> =>
  Server.make(WebChat, {
    // The agent writes without a known source authority; `authorize` limits those
    // internal actions to its own principal. The browser client keeps this off.
    allowUnboundCommands: true,
    principal: Schema.String,
    state: ServerState,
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
      send: ({ state, payload }) => send(env, state, payload),
      stop: ({ state, payload }) => stop(env, state, payload),
      approve: ({ state, payload, principal }) => approve(env, principal, state, payload),
      rename: ({ state, payload }) => rename(state, payload),
      autoTitle: ({ state, payload }) => autoTitle(state, payload),
      archive: ({ state, payload }) => archive(state, payload),
      refresh: ({ state, payload }) => refresh(env, state, payload),
      appendAgent: ({ state, payload }) => appendAgent(state, payload),
      setStatus: ({ state, payload }) => setStatus(state, payload),
      setLive: ({ state, payload }) => setLive(state, payload),
    },
  });
