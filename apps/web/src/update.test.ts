// @vitest-environment happy-dom
import { Option } from "effect";
import { fromString } from "foldkit/url";
import { expect, test } from "vite-plus/test";
import type { ChatState, ThreadSummary } from "@mizook/chat-sync";
import { Message as UiMessage } from "@mizook/ui";

import { Message } from "./message.ts";
import type { Model } from "./model.ts";
import type { SyncView } from "./sync.ts";
import { turnOf } from "./turn-machine.ts";
import { init, update } from "./update.ts";

const agent = { id: "a1", slug: "web", name: "Web" };
const thread = (id: string): ThreadSummary => ({
  id,
  title: id,
  preview: "",
  created: 1,
  updated: 1,
  agent,
  archived: false,
});
const idle = { messages: [], running: false, approvals: [] };
const chat: ChatState = {
  agents: [{ ...agent, isDefault: false, isWebDefault: true }],
  threads: [thread("a"), thread("b")],
  defaultAgent: { slug: agent.slug, name: agent.name },
  transcripts: { a: idle, b: idle },
};

const run = (model: Model, ...messages: ReadonlyArray<Message>): Model =>
  messages.reduce((current, message) => update(current, message).model, model);

const type = (value: string) =>
  Message.GotUiMessage({
    message: UiMessage.ChangedUiState({
      component: "textarea",
      key: "composer",
      snapshot: { value },
      reason: "app",
    }),
  });

const sentFrom = (threadId: string): Model => {
  const url = Option.getOrThrow(fromString("https://mzk.test/c"));
  const view: SyncView = {
    state: Option.some(chat),
    connection: "live",
    saved: false,
    error: Option.none(),
  };
  return run(
    init({ anchorId: "app" }, url).model,
    Message.Synced({ view }),
    Message.ClickedThread({ id: threadId }),
    type("hello"),
    Message.ClickedSend(),
  );
};

const requestOf = (model: Model, threadId: string): string => {
  const turn = turnOf(model.turns, threadId);
  return turn._tag === "Sending" ? turn.requestId : "";
};

test("a send's result frees the composer after the user opens another thread", () => {
  const sending = sentFrom("a");
  const elsewhere = run(sending, Message.ClickedThread({ id: "b" }));
  const settled = run(
    elsewhere,
    Message.SentMessage({ threadId: "a", requestId: requestOf(sending, "a") }),
  );
  expect(settled.turns).toEqual({});
  const back = run(
    settled,
    Message.ClickedThread({ id: "a" }),
    type("again"),
    Message.ClickedSend(),
  );
  expect(turnOf(back.turns, "a")._tag).toBe("Sending");
  expect(back.ui.composer.value).toBe("");
});

test("a send in another thread leaves the first thread waiting", () => {
  const sending = sentFrom("a");
  const both = run(
    sending,
    Message.ClickedThread({ id: "b" }),
    type("in b"),
    Message.ClickedSend(),
  );
  expect(turnOf(both.turns, "a")).toEqual(turnOf(sending.turns, "a"));
  const back = run(both, Message.ClickedThread({ id: "a" }), type("twice"), Message.ClickedSend());
  expect(back.ui.composer.value).toBe("twice");
});

test("a failed copy leaves a send in flight alone", () => {
  const sending = sentFrom("a");
  const copied = run(sending, Message.FailedCopy());
  expect(copied.turns).toEqual(sending.turns);
  expect(run(copied, type("again"), Message.ClickedSend()).ui.composer.value).toBe("again");
});

test("a queued send frees the composer, and its late result does not take the caret", () => {
  const sending = sentFrom("a");
  const requestId = requestOf(sending, "a");
  const queued = update(
    sending,
    Message.SendQueued({ threadId: "a", requestId, commandId: "c1", text: "hello" }),
  );
  expect(queued.model.turns).toEqual({});
  expect(queued.commands?.map((command) => command.name)).toEqual(["AwaitSend"]);
  const late = update(queued.model, Message.SentMessage({ threadId: "a", requestId }));
  expect(late.commands ?? []).toEqual([]);
});
