import {
  applyEvent,
  applyFrame,
  applyTurnOps,
  ChatEvent,
  diffTurn,
  emptyThreadLive,
  isBusy,
  previewOf,
  sendLocally,
  ServerFrame,
  titleOf,
  type ChatMessage,
  type ChatState,
  type ThreadSummary,
  type TurnView,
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
const base: ChatState = {
  agents: [agent],
  threads: [thread],
  defaultAgent: { slug: agent.slug, name: agent.name },
};

test("a thread event moves the updated thread to the front", () => {
  const renamed = { ...thread, title: "Renamed", updated: 5 };
  const next = applyEvent(
    { ...base, threads: [{ ...thread, id: "t2", title: "Old" }, thread] },
    ChatEvent.cases.Thread.make({ thread: renamed }),
  );
  expect(next.threads.map((entry) => entry.id)).toEqual(["t1", "t2"]);
  expect(next.threads[0]?.title).toBe("Renamed");
});

test("an image-only message gets a preview and a name", () => {
  const image = { key: "inbox/web/one.png", name: "one.png", type: "image/png", size: 1200 };
  expect(previewOf("", [image])).toBe("Image");
  expect(previewOf("", [image, { ...image, key: "inbox/web/two.png" }])).toBe("2 images");
  expect(titleOf(thread, "", [image])).toBe("Image");
  expect(titleOf({ ...thread, title: "Kept" }, "", [image])).toBe("Kept");
});

const view = (parts: TurnView["parts"], retry?: TurnView["retry"]): TurnView => ({
  id: "turn",
  startedAt: 0,
  parts,
  ...(retry !== undefined && { retry }),
});

test("a growing answer travels as only its new characters", () => {
  const from = view([
    { _tag: "Thinking", text: "the user" },
    { _tag: "Text", text: "Hel" },
  ]);
  const to = view([
    { _tag: "Thinking", text: "the user", ms: 900 },
    { _tag: "Text", text: "Hello, world" },
  ]);
  const ops = diffTurn(from, to);
  expect(ops).toContainEqual({ _tag: "Append", index: 1, text: "lo, world" });
  // A thought that ends changes its time, so it is put whole, not appended to.
  expect(ops).toContainEqual({ _tag: "Put", index: 0, part: to.parts[0] });
  expect(applyTurnOps(from, ops)).toEqual(to);
});

test("ops rebuild a turn that shrank, rewrote its text, finished a step and stopped retrying", () => {
  const from = view(
    [
      { _tag: "Text", text: "Checking the weather" },
      { _tag: "Step", id: "c1", label: "Searching the web", status: "running" },
      { _tag: "Text", text: "Draft" },
    ],
    { attempt: 1, at: 50, error: "overloaded" },
  );
  const to = view([
    { _tag: "Text", text: "Checking the forecast" },
    { _tag: "Step", id: "c1", label: "Searching the web", status: "done" },
  ]);
  expect(applyTurnOps(from, diffTurn(from, to))).toEqual(to);
  expect(diffTurn(to, to)).toEqual([]);
});

test("an op that does not fit the turn is refused", () => {
  const from = view([{ _tag: "Step", id: "c1", label: "Working", status: "running" }]);
  expect(applyTurnOps(from, [{ _tag: "Append", index: 0, text: "x" }])).toBeUndefined();
  expect(
    applyTurnOps(from, [{ _tag: "Put", index: 2, part: { _tag: "Text", text: "x" } }]),
  ).toBeUndefined();
});

const message = (id: number, fields: Partial<ChatMessage> = {}): ChatMessage => ({
  id,
  role: "user",
  text: `m${id}`,
  at: id,
  ...fields,
});

test("a skipped turn change asks for the whole thread instead of guessing", () => {
  const started = applyFrame(
    emptyThreadLive("t1"),
    ServerFrame.cases.TurnStarted.make({ turn: view([]) }),
  ).live;
  const skipped = applyFrame(
    started,
    ServerFrame.cases.TurnChanged.make({
      turnId: "turn",
      seq: 2,
      ops: [{ _tag: "Put", index: 0, part: { _tag: "Text", text: "hi" } }],
    }),
  );
  expect(skipped.resync).toBe(true);
  expect(skipped.live).toBe(started);
  const next = applyFrame(
    started,
    ServerFrame.cases.TurnChanged.make({
      turnId: "turn",
      seq: 1,
      ops: [{ _tag: "Put", index: 0, part: { _tag: "Text", text: "hi" } }],
    }),
  );
  expect(next.resync).toBe(false);
  expect(next.live.turn?.view.parts).toEqual([{ _tag: "Text", text: "hi" }]);
});

test("a snapshot keeps a send the agent has not taken and drops the one it has", () => {
  const sent = sendLocally(
    sendLocally(emptyThreadLive("t1"), { requestId: "r1", text: "one", at: 10 }),
    { requestId: "r2", text: "two", at: 20 },
  );
  expect(isBusy(sent)).toBe(true);
  const { live } = applyFrame(
    sent,
    ServerFrame.cases.Snapshot.make({
      messages: [message(1, { requestId: "r1" })],
      hasOlder: false,
      approvals: [],
    }),
  );
  expect(live.outbox.map((outgoing) => outgoing.requestId)).toEqual(["r2"]);
  // No turn runs yet, but r2 still waits for its answer.
  expect(isBusy(live)).toBe(true);
});

test("a send's message and the turn's answer each land once, in order, and end the wait", () => {
  const sent = sendLocally(emptyThreadLive("t1"), { requestId: "r1", text: "hey", at: 10 });
  const accepted = applyFrame(
    sent,
    ServerFrame.cases.Accepted.make({ requestId: "r1", message: message(4, { requestId: "r1" }) }),
  ).live;
  expect(accepted.outbox).toEqual([]);
  expect(isBusy(accepted)).toBe(true);
  const answer = message(5, { role: "agent", text: "hi", turnId: "turn" });
  const started = applyFrame(accepted, ServerFrame.cases.TurnStarted.make({ turn: view([]) })).live;
  const ended = applyFrame(
    started,
    ServerFrame.cases.TurnEnded.make({ turnId: "turn", outcome: "done", message: answer }),
  ).live;
  const again = applyFrame(ended, ServerFrame.cases.Message.make({ message: answer })).live;
  expect(again.messages.map((entry) => entry.id)).toEqual([4, 5]);
  expect(isBusy(again)).toBe(false);
});
