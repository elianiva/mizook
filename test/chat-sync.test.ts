import {
  applyEvent,
  ChatEvent,
  fitTranscripts,
  TRANSCRIPT_BUDGET,
  previewOf,
  titleOf,
  type ChatMessage,
  type ChatState,
  type ThreadSummary,
} from "@mizook/chat-sync";
import { expect, test } from "vite-plus/test";

const agent = { id: "a1", slug: "web", name: "Web", isDefault: false, isWebDefault: true };
const thread: ThreadSummary = {
  id: "t1",
  title: "New chat",
  preview: "",
  created: 1,
  updated: 1,
  agent: { id: agent.id, slug: agent.slug, name: agent.name },
  archived: false,
};
const message: ChatMessage = { id: 7, role: "user", text: "hello", at: 2 };
const base: ChatState = {
  agents: [agent],
  threads: [thread],
  defaultAgent: { slug: agent.slug, name: agent.name },
  transcripts: { [thread.id]: { messages: [], running: false, approvals: [] } },
};

test("a message event appends once and leaves the other transcript fields alone", () => {
  const once = applyEvent(base, ChatEvent.cases.Message.make({ threadId: thread.id, message }));
  const twice = applyEvent(once, ChatEvent.cases.Message.make({ threadId: thread.id, message }));
  expect(once.transcripts[thread.id]?.messages).toEqual([message]);
  expect(twice.transcripts[thread.id]?.messages).toEqual([message]);
  expect(once.transcripts[thread.id]?.running).toBe(false);
});

test("the server's copy of a sent message replaces its optimistic one in place", () => {
  const optimistic: ChatMessage = { ...message, id: -9, requestId: "r1" };
  const withOptimistic: ChatState = {
    ...base,
    transcripts: {
      [thread.id]: { messages: [optimistic], running: true, approvals: [] },
    },
  };
  const settled: ChatMessage = { ...message, id: 7, requestId: "r1" };
  const next = applyEvent(
    withOptimistic,
    ChatEvent.cases.Message.make({ threadId: thread.id, message: settled }),
  );
  expect(next.transcripts[thread.id]?.messages).toEqual([settled]);
});

test("a status event replaces running and approvals together", () => {
  const approval = { id: 3, summary: "Delete the file", match: "", created: 4 };
  const next = applyEvent(
    base,
    ChatEvent.cases.Status.make({ threadId: thread.id, running: true, approvals: [approval] }),
  );
  expect(next.transcripts[thread.id]).toEqual({
    messages: [],
    running: true,
    approvals: [approval],
  });
});

test("a turn that stops drops the reply that was still arriving", () => {
  const streaming = applyEvent(
    base,
    ChatEvent.cases.Live.make({ threadId: thread.id, text: "Half an ans" }),
  );
  expect(streaming.transcripts[thread.id]?.streaming).toBe("Half an ans");
  const stopped = applyEvent(
    streaming,
    ChatEvent.cases.Status.make({ threadId: thread.id, running: false, approvals: [] }),
  );
  expect(stopped.transcripts[thread.id]).not.toHaveProperty("streaming");
  expect(stopped.transcripts[thread.id]?.running).toBe(false);
});

test("a thread event moves the updated thread to the front and keeps its transcript", () => {
  const renamed = { ...thread, title: "Renamed", updated: 5 };
  const next = applyEvent(
    { ...base, threads: [{ ...thread, id: "t2", title: "Old" }, thread] },
    ChatEvent.cases.Thread.make({ thread: renamed }),
  );
  expect(next.threads.map((entry) => entry.id)).toEqual(["t1", "t2"]);
  expect(next.threads[0]?.title).toBe("Renamed");
  expect(next.transcripts[thread.id]).toEqual(base.transcripts[thread.id]);
});

test("an agents event replaces the list and default without touching threads", () => {
  const other = { ...agent, id: "a2", slug: "other", name: "Other", isWebDefault: false };
  const next = applyEvent(
    base,
    ChatEvent.cases.Agents.make({
      agents: [agent, other],
      defaultAgent: { slug: other.slug, name: other.name },
    }),
  );
  expect(next.agents.map((entry) => entry.slug)).toEqual(["web", "other"]);
  expect(next.defaultAgent.slug).toBe("other");
  expect(next.threads).toEqual(base.threads);
});

test("live events extend, replace and clear the reply in progress, and the reply's message ends it", () => {
  const live = (fields: { text?: string; append?: string }) =>
    ChatEvent.cases.Live.make({ threadId: thread.id, ...fields });
  const started = applyEvent(base, live({ text: "Hel" }));
  const grown = applyEvent(started, live({ append: "lo, wor" }));
  expect(grown.transcripts[thread.id]?.streaming).toBe("Hello, wor");
  expect(applyEvent(grown, live({ text: "Retry" })).transcripts[thread.id]?.streaming).toBe(
    "Retry",
  );
  expect(applyEvent(grown, live({})).transcripts[thread.id]).not.toHaveProperty("streaming");
  const reply: ChatMessage = { id: 8, role: "agent", text: "Hello, world", at: 3 };
  const done = applyEvent(
    grown,
    ChatEvent.cases.Message.make({ threadId: thread.id, message: reply }),
  );
  expect(done.transcripts[thread.id]).not.toHaveProperty("streaming");
  expect(done.transcripts[thread.id]?.messages).toEqual([reply]);
});

test("an image-only message gets a preview and a name", () => {
  const image = {
    key: "inbox/web/one.png",
    name: "one.png",
    type: "image/png",
    size: 1200,
  };
  expect(previewOf("", [image])).toBe("Image");
  expect(previewOf("", [image, { ...image, key: "inbox/web/two.png" }])).toBe("2 images");
  expect(previewOf("look at this", [image])).toBe("look at this");
  expect(titleOf(thread, "", [image])).toBe("Image");
  expect(titleOf({ ...thread, title: "Kept" }, "", [image])).toBe("Kept");
});

test("the source keeps the newest messages of the threads used last, within its budget", () => {
  const big = (id: number): ChatMessage => ({ id, role: "agent", text: "x".repeat(9_000), at: id });
  const threadOf = (id: string, updated: number, archived = false): ThreadSummary => ({
    ...thread,
    id,
    updated,
    archived,
  });
  const messages = Array.from({ length: 12 }, (_, index) => big(index + 1));
  const state: ChatState = {
    ...base,
    threads: [
      threadOf("old", 1),
      threadOf("new", 3),
      threadOf("viewed", 2),
      threadOf("gone", 4, true),
    ],
    transcripts: {
      old: { messages, running: false, approvals: [] },
      new: { messages, running: false, approvals: [] },
      viewed: { messages, running: true, approvals: [], viewed: 5 },
      gone: { messages: [big(1)], running: false, approvals: [] },
    },
  };
  const fitted = fitTranscripts(state);
  // The thread opened last and the thread written last each get half the budget.
  expect(fitted.transcripts.viewed?.messages.map((m) => m.id)).toEqual([9, 10, 11, 12]);
  expect(fitted.transcripts.viewed?.running).toBe(true);
  expect(fitted.transcripts.new?.messages.map((m) => m.id)).toEqual([9, 10, 11, 12]);
  expect(fitted.transcripts).not.toHaveProperty("old");
  expect(fitted.transcripts).not.toHaveProperty("gone");
  expect(JSON.stringify(fitted.transcripts).length).toBeLessThanOrEqual(TRANSCRIPT_BUDGET);
  // A state within the budget comes back whole.
  const small: ChatState = {
    ...base,
    transcripts: { [thread.id]: { messages: [message], running: false, approvals: [] } },
  };
  expect(fitTranscripts(small)).toEqual(small);
});
