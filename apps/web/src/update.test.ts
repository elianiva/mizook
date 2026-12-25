// @vitest-environment happy-dom
import { Effect, Option } from "effect";
import { fromString } from "foldkit/url";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { isBusy, ServerFrame, type ChatState, type ThreadSummary } from "@mizook/chat-sync";
import { Message as UiMessage } from "@mizook/ui";

import { Message } from "./message.ts";
import type { Model } from "./model.ts";
import type { SyncView } from "./sync.ts";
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
const chat: ChatState = {
  agents: [{ ...agent, isDefault: false, isWebDefault: true }],
  threads: [thread("a"), thread("b")],
  defaultAgent: { slug: agent.slug, name: agent.name },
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

const opened = (threadId: string): Model => {
  const url = Option.getOrThrow(fromString("https://mzk.test/c"));
  const view: SyncView = {
    state: Option.some(chat),
    connection: "live",
    saved: false,
    error: Option.none(),
  };
  return run(
    init(url).model,
    Message.Synced({ view }),
    Message.ClickedThread({ id: threadId }),
    Message.LiveOpened({ threadId }),
    Message.LiveFrame({
      threadId,
      frame: ServerFrame.cases.Snapshot.make({ messages: [], hasOlder: false, approvals: [] }),
    }),
  );
};

afterEach(() => vi.unstubAllGlobals());

const live = (model: Model) => Option.getOrThrow(model.live);

test("a send shows its bubble and the answer's place before the agent hears it", () => {
  const sent = run(opened("a"), type("hello"), Message.ClickedSend());
  expect(live(sent).outbox.map((outgoing) => outgoing.text)).toEqual(["hello"]);
  expect(isBusy(live(sent))).toBe(true);
  expect(sent.ui.composer.value).toBe("");
});

test("another thread opens empty and its own send does not touch the first", () => {
  const sentInA = run(opened("a"), type("in a"), Message.ClickedSend());
  const inB = run(sentInA, Message.ClickedThread({ id: "b" }));
  expect(live(inB).threadId).toBe("b");
  expect(isBusy(live(inB))).toBe(false);
  // Frames for a thread that is no longer open change nothing.
  const stray = run(
    inB,
    Message.LiveFrame({
      threadId: "a",
      frame: ServerFrame.cases.Message.make({
        message: { id: 9, role: "agent", text: "late", at: 9 },
      }),
    }),
  );
  expect(live(stray).messages).toEqual([]);
});

test("a send made while the socket was down goes again once the agent's snapshot arrives", () => {
  const sent = run(
    opened("a"),
    type("hello"),
    Message.ClickedSend(),
    Message.LiveClosed({ threadId: "a" }),
  );
  const requestId = live(sent).outbox[0]!.requestId;
  const back = update(
    run(sent, Message.LiveOpened({ threadId: "a" })),
    Message.LiveFrame({
      threadId: "a",
      frame: ServerFrame.cases.Snapshot.make({ messages: [], hasOlder: false, approvals: [] }),
    }),
  );
  expect(back.commands?.map((command) => command.name)).toEqual(["SendFrame"]);
  expect(live(back.model).outbox.map((outgoing) => outgoing.requestId)).toEqual([requestId]);
});

test("a missed turn change asks the agent for the whole thread", () => {
  const started = run(
    opened("a"),
    Message.LiveFrame({
      threadId: "a",
      frame: ServerFrame.cases.TurnStarted.make({ turn: { id: "t", startedAt: 0, parts: [] } }),
    }),
  );
  const gap = update(
    started,
    Message.LiveFrame({
      threadId: "a",
      frame: ServerFrame.cases.TurnChanged.make({ turnId: "t", seq: 3, ops: [] }),
    }),
  );
  expect(gap.commands?.map((command) => command.name)).toEqual(["SendFrame"]);
});

/** The notice left after the user adds an image and the upload answers with `respond`. */
const uploadNotice = async (respond: () => Promise<Response>) => {
  vi.stubGlobal("fetch", respond);
  const file = new File(["x"], "a.png", { type: "image/png" });
  const added = update(opened("a"), Message.AddedImages({ files: [file] }));
  expect(added.model.attachments).toHaveLength(1);
  const upload = added.commands![0]!.effect as Effect.Effect<Message>;
  const failed = run(added.model, await Effect.runPromise(upload));
  expect(failed.attachments).toEqual([]);
  return Option.getOrThrow(failed.notice);
};

test("a refused image upload shows the server's reason", async () => {
  const refused = async () =>
    Response.json({ reason: "That image is too large." }, { status: 413 });
  expect(await uploadNotice(refused)).toBe("That image is too large.");
});

test("an upload that gives no reason still says what failed", async () => {
  const plain = async () => new Response("bad gateway", { status: 502 });
  expect(await uploadNotice(plain)).toBe("Could not upload that image.");
  const unreachable = () => Promise.reject(new TypeError("Failed to fetch"));
  expect(await uploadNotice(unreachable)).toBe("Could not upload that image.");
});
