import * as Action from "@yielded/sync/Action";
import * as Source from "@yielded/sync/Source";
import { definition } from "@yielded/sync/client/Client";
import { Schema } from "effect";

export const Agent = Schema.Struct({
  id: Schema.String,
  slug: Schema.String,
  name: Schema.String,
  isDefault: Schema.Boolean,
  isWebDefault: Schema.Boolean,
});
export type Agent = typeof Agent.Type;

export const DefaultAgent = Schema.Struct({
  slug: Schema.String,
  name: Schema.String,
});
export type DefaultAgent = typeof DefaultAgent.Type;

export const ThreadAgent = Schema.Struct({
  id: Schema.String,
  slug: Schema.String,
  name: Schema.String,
});
export type ThreadAgent = typeof ThreadAgent.Type;

export const ThreadSummary = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  preview: Schema.String,
  created: Schema.Finite,
  updated: Schema.Finite,
  agent: ThreadAgent,
  archived: Schema.Boolean,
});
export type ThreadSummary = typeof ThreadSummary.Type;

/** A file the user sent with a message. The bytes live in R2 under `key`. */
export const Attachment = Schema.Struct({
  key: Schema.String,
  name: Schema.String,
  type: Schema.String,
  size: Schema.Finite,
});
export type Attachment = typeof Attachment.Type;

export const MAX_ATTACHMENTS = 4;
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

export const ChatMessage = Schema.Struct({
  id: Schema.Finite,
  role: Schema.Literals(["user", "agent"]),
  text: Schema.String,
  at: Schema.Finite,
  requestId: Schema.optionalKey(Schema.String),
  attachments: Schema.optionalKey(Schema.Array(Attachment)),
});
export type ChatMessage = typeof ChatMessage.Type;

export const Approval = Schema.Struct({
  id: Schema.Finite,
  summary: Schema.String,
  match: Schema.String,
  created: Schema.Finite,
});
export type Approval = typeof Approval.Type;

export const ThreadTranscript = Schema.Struct({
  messages: Schema.Array(ChatMessage),
  running: Schema.Boolean,
  approvals: Schema.Array(Approval),
  /** The reply in progress, as far as it has got. Gone once the turn's message lands. */
  streaming: Schema.optionalKey(Schema.String),
  /** When the user last opened the thread, so the source keeps it over older ones. */
  viewed: Schema.optionalKey(Schema.Finite),
});
export type ThreadTranscript = typeof ThreadTranscript.Type;

export const ChatState = Schema.Struct({
  agents: Schema.Array(Agent),
  threads: Schema.Array(ThreadSummary),
  defaultAgent: DefaultAgent,
  transcripts: Schema.Record(Schema.String, ThreadTranscript),
});
export type ChatState = typeof ChatState.Type;

/** The home view of the chat. Archived threads stay out of the sidebar. */
export const Bootstrap = Schema.Struct({
  agents: Schema.Array(Agent),
  threads: Schema.Array(ThreadSummary),
  defaultAgent: DefaultAgent,
});
export type Bootstrap = typeof Bootstrap.Type;

/** One open thread, as the message view renders it. */
export const ThreadState = Schema.Struct({
  thread: ThreadSummary,
  messages: Schema.Array(ChatMessage),
  running: Schema.Boolean,
  approvals: Schema.Array(Approval),
  streaming: Schema.optionalKey(Schema.String),
});
export type ThreadState = typeof ThreadState.Type;

export const ChatEvent = Schema.TaggedUnion({
  Thread: { thread: ThreadSummary },
  Message: { threadId: Schema.String, message: ChatMessage },
  Status: { threadId: Schema.String, running: Schema.Boolean, approvals: Schema.Array(Approval) },
  /**
   * The reply in progress: `append` extends it, `text` replaces it, and an
   * event with neither clears it.
   */
  Live: {
    threadId: Schema.String,
    text: Schema.optionalKey(Schema.String),
    append: Schema.optionalKey(Schema.String),
  },
  Agents: { agents: Schema.Array(Agent), defaultAgent: DefaultAgent },
  /** A transcript the source loaded again from the agent. */
  Transcript: { threadId: Schema.String, transcript: ThreadTranscript },
});
export type ChatEvent = typeof ChatEvent.Type;

const ActionError = Schema.Struct({ reason: Schema.String });
export type ActionError = typeof ActionError.Type;

const CreateThread = Action.make("create", {
  payload: Schema.Struct({ id: Schema.String, agent: Schema.optionalKey(Schema.String) }),
  success: Schema.Struct({ thread: ThreadSummary }),
  error: ActionError,
});

const SendMessage = Action.make("send", {
  payload: Schema.Struct({
    threadId: Schema.String,
    text: Schema.String,
    requestId: Schema.String,
    attachments: Schema.optionalKey(Schema.Array(Attachment)),
  }),
  success: Schema.Struct({ message: ChatMessage }),
  error: ActionError,
});

const StopTurn = Action.make("stop", {
  payload: Schema.Struct({ threadId: Schema.String }),
  success: Schema.Struct({ ok: Schema.Boolean }),
  error: ActionError,
});

const Approve = Action.make("approve", {
  payload: Schema.Struct({
    threadId: Schema.String,
    approvalId: Schema.Finite,
    action: Schema.Literals(["approve", "always", "deny"]),
  }),
  success: Schema.Struct({ ok: Schema.Boolean }),
  error: ActionError,
});

const RenameThread = Action.make("rename", {
  payload: Schema.Struct({ threadId: Schema.String, title: Schema.String }),
  success: Schema.Struct({ thread: ThreadSummary }),
  error: ActionError,
});

/** A generated title, applied only while the thread still wears the old one. */
const AutoTitleThread = Action.make("autoTitle", {
  payload: Schema.Struct({
    threadId: Schema.String,
    title: Schema.String,
    from: Schema.String,
  }),
  success: Schema.Struct({ thread: ThreadSummary }),
  error: ActionError,
});

const ArchiveThread = Action.make("archive", {
  payload: Schema.Struct({ threadId: Schema.String }),
  success: Schema.Void,
  error: ActionError,
});

/** `load` sends the thread's transcript back, as a replica that lacks it asks. */
const Refresh = Action.make("refresh", {
  payload: Schema.Struct({
    threadId: Schema.optionalKey(Schema.String),
    load: Schema.optionalKey(Schema.Boolean),
  }),
  success: Schema.Void,
  error: ActionError,
});

const AppendAgentMessage = Action.make("appendAgent", {
  payload: Schema.Struct({
    threadId: Schema.String,
    text: Schema.String,
  }),
  success: Schema.Struct({ message: ChatMessage }),
  error: ActionError,
});

/** The reply in progress. An empty text clears it. */
const SetLive = Action.make("setLive", {
  payload: Schema.Struct({ threadId: Schema.String, text: Schema.String }),
  success: Schema.Void,
  error: ActionError,
});

const SetStatus = Action.make("setStatus", {
  payload: Schema.Struct({
    threadId: Schema.String,
    running: Schema.Boolean,
    approvals: Schema.Array(Approval),
  }),
  success: Schema.Void,
  error: ActionError,
});

export const WebChat = Source.make({
  kind: "web-chat",
  path: "/c/sync/web-chat",
  schemaVersion: 1,
  snapshot: ChatState,
  event: ChatEvent,
  actions: [
    CreateThread,
    SendMessage,
    StopTurn,
    Approve,
    RenameThread,
    AutoTitleThread,
    ArchiveThread,
    Refresh,
    AppendAgentMessage,
    SetStatus,
    SetLive,
  ],
});

export const WebChatSource = "main";

export const emptyTranscript: ThreadTranscript = { messages: [], running: false, approvals: [] };

export const previewOf = (text: string, attachments: ReadonlyArray<Attachment> = []): string => {
  const preview = text
    .replace(/(```|~~~)openui-lang\b[\s\S]*?(\1|$)/g, (block) => {
      const names = [...block.matchAll(/^\s*\w+\s*=\s*([A-Z]\w*)\(/gm)].map((match) => match[1]);
      return ` ${names.find((name) => name !== "Stack") ?? ""} `;
    })
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 160);
  if (preview !== "") return preview;
  if (attachments.length === 0) return "";
  return attachments.length === 1 ? "Image" : `${attachments.length} images`;
};

export const titleOf = (
  thread: ThreadSummary,
  text: string,
  attachments: ReadonlyArray<Attachment> = [],
): string => {
  const preview = previewOf(text, attachments);
  return thread.title === "New chat" && preview !== "" ? preview.slice(0, 60) : thread.title;
};

const asThread = (thread: ThreadSummary, changes: Partial<ThreadSummary>): ThreadSummary => ({
  ...thread,
  ...changes,
});

export const withThread = (state: ChatState, thread: ThreadSummary): ChatState => ({
  ...state,
  threads: [thread, ...state.threads.filter((existing) => existing.id !== thread.id)],
});

/** A new thread, with an empty transcript. */
export const withNewThread = (state: ChatState, thread: ThreadSummary): ChatState =>
  withTranscript(withThread(state, thread), thread.id, emptyTranscript);

/**
 * The most JSON characters of transcripts the source keeps. A commit holds the
 * whole state plus its events and receipt, and the source refuses one over
 * 200,000 characters, so this leaves room for a 10,000-character reply (three
 * copies, escaped) and the thread list. See `fitTranscripts`.
 */
export const TRANSCRIPT_BUDGET = 80_000;
/** One thread's share, so the thread in use always fits beside the newest one. */
const THREAD_BUDGET = TRANSCRIPT_BUDGET / 2;

const jsonLength = (value: unknown): number => JSON.stringify(value).length;

/**
 * Every commit carries the whole state, and the source refuses one over its
 * size limit, so the state keeps only the newest messages of the threads used
 * last. The agent keeps every message; opening a thread loads it again.
 * Archived threads keep no transcript.
 */
export const fitTranscripts = (state: ChatState): ChatState => {
  const recency = (thread: ThreadSummary) =>
    Math.max(thread.updated, state.transcripts[thread.id]?.viewed ?? 0);
  const ranked = state.threads
    .filter((thread) => !thread.archived && state.transcripts[thread.id] !== undefined)
    .toSorted((a, b) => recency(b) - recency(a));
  const transcripts: Record<string, ThreadTranscript> = {};
  let left = TRANSCRIPT_BUDGET;
  for (const thread of ranked) {
    const transcript = state.transcripts[thread.id]!;
    const room = Math.min(left, THREAD_BUDGET);
    let used = jsonLength({ ...transcript, messages: [] });
    let from = transcript.messages.length;
    while (from > 0) {
      const next = jsonLength(transcript.messages[from - 1]) + 1;
      if (used + next > room) break;
      used += next;
      from -= 1;
    }
    // A thread with no message that fits is dropped whole, and loaded again when opened.
    if (from > 0 && from === transcript.messages.length) continue;
    transcripts[thread.id] =
      from === 0 ? transcript : { ...transcript, messages: transcript.messages.slice(from) };
    left -= used;
  }
  return { ...state, transcripts };
};

export const withTranscript = (
  state: ChatState,
  threadId: string,
  transcript: ThreadTranscript,
): ChatState => ({
  ...state,
  transcripts: { ...state.transcripts, [threadId]: transcript },
});

export const withLive = (transcript: ThreadTranscript, text: string): ThreadTranscript => {
  const { streaming: _gone, ...rest } = transcript;
  return text === "" ? rest : { ...rest, streaming: text };
};

/**
 * A turn's status. A turn that is not running cannot still be writing a reply,
 * so the source and every replica drop the reply in progress together.
 */
export const withStatus = (
  transcript: ThreadTranscript,
  running: boolean,
  approvals: ReadonlyArray<Approval>,
): ThreadTranscript => {
  const next = { ...transcript, running, approvals };
  return running ? next : withLive(next, "");
};

export const applyEvent = (state: ChatState, event: ChatEvent): ChatState =>
  ChatEvent.match(event, {
    Thread: ({ thread }) => withThread(state, thread),
    Message: ({ threadId, message }) => {
      const transcript = state.transcripts[threadId] ?? emptyTranscript;
      if (transcript.messages.some((existing) => existing.id === message.id)) return state;
      // The server's copy of a sent message replaces the local one in its own
      // place, so the bubble keeps its identity and does not enter again.
      const settled =
        message.requestId === undefined
          ? undefined
          : transcript.messages.find((existing) => existing.requestId === message.requestId);
      if (settled !== undefined) {
        const messages = transcript.messages.map((existing) =>
          existing === settled ? message : existing,
        );
        return withTranscript(state, threadId, { ...transcript, messages });
      }
      // An agent's message is the turn's result, so the live view of it is done.
      const next = { ...transcript, messages: [...transcript.messages, message] };
      return withTranscript(state, threadId, message.role === "agent" ? withLive(next, "") : next);
    },
    Live: ({ threadId, text, append }) => {
      const transcript = state.transcripts[threadId] ?? emptyTranscript;
      const next = append === undefined ? (text ?? "") : (transcript.streaming ?? "") + append;
      return withTranscript(state, threadId, withLive(transcript, next));
    },
    Status: ({ threadId, running, approvals }) =>
      withTranscript(
        state,
        threadId,
        withStatus(state.transcripts[threadId] ?? emptyTranscript, running, approvals),
      ),
    Agents: ({ agents, defaultAgent }) => ({ ...state, agents, defaultAgent }),
    Transcript: ({ threadId, transcript }) => withTranscript(state, threadId, transcript),
  });

const optimistic = {
  create: (state: ChatState, payload: { readonly id: string; readonly agent?: string }) => {
    if (state.threads.some((thread) => thread.id === payload.id)) return state;
    const agent =
      state.agents.find((candidate) => candidate.slug === payload.agent) ??
      state.agents.find((candidate) => candidate.slug === state.defaultAgent.slug) ??
      state.agents[0];
    if (agent === undefined) return state;
    const at = Date.now();
    return withNewThread(state, {
      id: payload.id,
      title: "New chat",
      preview: "",
      created: at,
      updated: at,
      agent: { id: agent.id, slug: agent.slug, name: agent.name },
      archived: false,
    });
  },
  send: (
    state: ChatState,
    payload: {
      readonly threadId: string;
      readonly text: string;
      readonly requestId: string;
      readonly attachments?: ReadonlyArray<Attachment>;
    },
  ) => {
    const thread = state.threads.find((candidate) => candidate.id === payload.threadId);
    if (thread === undefined) return state;
    const transcript = state.transcripts[thread.id] ?? emptyTranscript;
    const at = Date.now();
    const attachments = payload.attachments ?? [];
    const message: ChatMessage = {
      id: -at,
      role: "user",
      text: payload.text,
      at,
      requestId: payload.requestId,
      ...(attachments.length > 0 && { attachments }),
    };
    const updated = asThread(thread, {
      title: titleOf(thread, payload.text, attachments),
      preview: previewOf(payload.text, attachments),
      updated: at,
    });
    return withTranscript(withThread(state, updated), thread.id, {
      ...transcript,
      messages: [...transcript.messages, message],
      running: true,
    });
  },
  stop: (state: ChatState, payload: { readonly threadId: string }) => {
    const transcript = state.transcripts[payload.threadId];
    if (transcript === undefined || !transcript.running) return state;
    return withTranscript(
      state,
      payload.threadId,
      withStatus(transcript, false, transcript.approvals),
    );
  },
  approve: (
    state: ChatState,
    payload: { readonly threadId: string; readonly approvalId: number },
  ) => {
    const transcript = state.transcripts[payload.threadId];
    if (transcript === undefined) return state;
    return withTranscript(state, payload.threadId, {
      ...transcript,
      approvals: transcript.approvals.filter((approval) => approval.id !== payload.approvalId),
    });
  },
  rename: (state: ChatState, payload: { readonly threadId: string; readonly title: string }) => {
    const thread = state.threads.find((candidate) => candidate.id === payload.threadId);
    if (thread === undefined) return state;
    return withThread(state, asThread(thread, { title: payload.title, updated: Date.now() }));
  },
  autoTitle: (
    state: ChatState,
    payload: { readonly threadId: string; readonly title: string; readonly from: string },
  ) => {
    const thread = state.threads.find((candidate) => candidate.id === payload.threadId);
    if (thread === undefined || thread.title !== payload.from) return state;
    return withThread(state, asThread(thread, { title: payload.title, updated: Date.now() }));
  },
  archive: (state: ChatState, payload: { readonly threadId: string }) => {
    const thread = state.threads.find((candidate) => candidate.id === payload.threadId);
    if (thread === undefined) return state;
    return withThread(state, asThread(thread, { archived: true, updated: Date.now() }));
  },
} as const;

export const WebChatClient = definition(WebChat, { applyEvent, optimistic });
