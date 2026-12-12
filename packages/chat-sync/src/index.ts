import * as Action from "@yielded/sync/Action";
import * as Source from "@yielded/sync/Source";
import { definition } from "@yielded/sync/client/Client";
import { Schema } from "effect";
import { Attachment, ChatMessage } from "./live.ts";

export * from "./live.ts";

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

export const ChatState = Schema.Struct({
  agents: Schema.Array(Agent),
  threads: Schema.Array(ThreadSummary),
  defaultAgent: DefaultAgent,
});
export type ChatState = typeof ChatState.Type;

/** The home view of the chat. Archived threads stay out of the sidebar. */
export const Bootstrap = Schema.Struct({
  agents: Schema.Array(Agent),
  threads: Schema.Array(ThreadSummary),
  defaultAgent: DefaultAgent,
});
export type Bootstrap = typeof Bootstrap.Type;

export const ChatEvent = Schema.TaggedUnion({
  Thread: { thread: ThreadSummary },
  Agents: { agents: Schema.Array(Agent), defaultAgent: DefaultAgent },
});
export type ChatEvent = typeof ChatEvent.Type;

const ActionError = Schema.Struct({ reason: Schema.String });
export type ActionError = typeof ActionError.Type;

const CreateThread = Action.make("create", {
  payload: Schema.Struct({ id: Schema.String, agent: Schema.optionalKey(Schema.String) }),
  success: Schema.Struct({ thread: ThreadSummary }),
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

/** Reads the agent list again from the Hub. */
const Refresh = Action.make("refresh", {
  payload: Schema.Struct({}),
  success: Schema.Void,
  error: ActionError,
});

/** The agent took a message in the thread: it becomes the preview, and names a new thread. */
const TouchThread = Action.make("touch", {
  payload: Schema.Struct({
    threadId: Schema.String,
    text: Schema.String,
    attachments: Schema.optionalKey(Schema.Array(Attachment)),
  }),
  success: Schema.Void,
  error: ActionError,
});

/**
 * Hands the agent a thread's transcript from before the agents stored their
 * own, once; the source keeps nothing after.
 */
const TakeLegacyTranscript = Action.make("takeLegacy", {
  payload: Schema.Struct({ threadId: Schema.String }),
  success: Schema.Struct({ messages: Schema.Array(ChatMessage) }),
  error: ActionError,
});

export const WebChat = Source.make({
  kind: "web-chat",
  path: "/c/sync/web-chat",
  schemaVersion: 2,
  snapshot: ChatState,
  event: ChatEvent,
  actions: [
    CreateThread,
    RenameThread,
    AutoTitleThread,
    ArchiveThread,
    Refresh,
    TouchThread,
    TakeLegacyTranscript,
  ],
});

export const WebChatSource = "main";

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

export const applyEvent = (state: ChatState, event: ChatEvent): ChatState =>
  ChatEvent.match(event, {
    Thread: ({ thread }) => withThread(state, thread),
    Agents: ({ agents, defaultAgent }) => ({ ...state, agents, defaultAgent }),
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
    return withThread(state, {
      id: payload.id,
      title: "New chat",
      preview: "",
      created: at,
      updated: at,
      agent: { id: agent.id, slug: agent.slug, name: agent.name },
      archived: false,
    });
  },
  rename: (state: ChatState, payload: { readonly threadId: string; readonly title: string }) => {
    const thread = state.threads.find((candidate) => candidate.id === payload.threadId);
    if (thread === undefined) return state;
    return withThread(state, asThread(thread, { title: payload.title, updated: Date.now() }));
  },
  archive: (state: ChatState, payload: { readonly threadId: string }) => {
    const thread = state.threads.find((candidate) => candidate.id === payload.threadId);
    if (thread === undefined) return state;
    return withThread(state, asThread(thread, { archived: true, updated: Date.now() }));
  },
} as const;

export const WebChatClient = definition(WebChat, { applyEvent, optimistic });
