import type { ConversationId } from "@earendil-works/pi-durable";
import { Memory } from "@mizook/memory";
import { Effect, Layer, Logger } from "effect";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vite-plus/test";
import { Agent } from "../src/agent.ts";
import { WebThreads } from "../src/chat/threads.ts";
import { CheckIns } from "../src/check-ins.ts";
import { FollowUps } from "../src/follow-ups.ts";
import { WebChatClient } from "../src/chat/web-chat-client.ts";
import { WebLive } from "../src/chat/web-live.ts";
import { Durable } from "../src/durable.ts";
import { Handlers } from "../src/handlers.ts";
import { StateError } from "../src/errors.ts";
import { GlobalSkills, ProfileStore } from "../src/host.ts";
import { Intents } from "../src/intents.ts";
import { Models } from "../src/models.ts";
import { Outbox } from "../src/outbox.ts";
import { Skills } from "../src/skills.ts";
import { Sql } from "../src/sql.ts";
import { State } from "../src/state.ts";
import { toolPaths } from "../src/tools.ts";
import { Usage } from "../src/usage.ts";
import { fakeProfileStore, fakeSettings, noNews } from "./fake-host.ts";
import { driverOf } from "./sqlite.ts";

/** What the model reads when one message starts a turn, and what the turn logged. */
const startTurn = async (
  globalSkills: Pick<GlobalSkills["Service"], "index">,
  profile: ProfileStore["Service"] = fakeProfileStore(),
) => {
  const db = new DatabaseSync(":memory:");
  const conversation = { id: 1 as ConversationId, submit: async () => ({ id: 1 }) };
  const turnInputs = new Map<ConversationId, string>();
  const logged: string[] = [];
  const fakes = Layer.mergeAll(
    fakeSettings,
    Layer.succeed(Memory, {
      beginTurn: (said: string, { context }: { context: string }) =>
        Effect.succeed({ text: `${context}\n\n${said}` }),
    } as never),
    Layer.succeed(Durable, {
      harness: { createConversation: async () => conversation },
      turnInputs,
    } as never),
    Layer.succeed(Models, { main: { provider: "p", id: "m" } } as never),
    Layer.succeed(Handlers, {} as never),
    Layer.succeed(WebChatClient, {} as never),
    Layer.succeed(WebLive, {} as never),
    Layer.succeed(GlobalSkills, globalSkills as never),
    Layer.succeed(ProfileStore, profile),
    Logger.layer([Logger.make(({ message }) => void logged.push(String(message)))]),
  );
  const stores = Layer.mergeAll(
    Skills.layer,
    Intents.layer,
    Usage.layer,
    WebThreads.layer,
    CheckIns.layer.pipe(
      Layer.provideMerge(Layer.merge(FollowUps.layer, noNews)),
      Layer.provide(State.layer),
      Layer.provide(fakeSettings),
    ),
  );
  await Effect.runPromise(
    Agent.use((agent) => agent.begin({ chatId: "telegram:1", text: "hi", requestId: "r1" })).pipe(
      Effect.provide(
        Agent.layer.pipe(
          Layer.provide(Outbox.layer),
          Layer.provide(State.layer),
          Layer.provide(stores),
          Layer.provide(Sql.layer(driverOf(db))),
          Layer.provideMerge(fakes),
        ),
      ),
    ),
  );
  return { prompt: turnInputs.get(conversation.id)!, logged };
};

test("the skill index names the tool as a program calls it", async () => {
  const { prompt } = await startTurn({
    index: Effect.succeed([{ name: "weekly", description: "The weekly report." }]),
  });
  const named = /Skills you can read with tools\.([\w.]+):/.exec(prompt)?.[1];
  expect(toolPaths).toContain(named);
  expect(prompt).toContain("- weekly (global): The weekly report.");
});

test("a turn goes on without the shared skills and the profile when the Hub is away, and logs why", async () => {
  const away = Effect.fail(new StateError({ operation: "hub", cause: "away" }));
  const { prompt, logged } = await startTurn({ index: away }, fakeProfileStore({ profile: away }));
  expect(prompt).toMatch(/^Now: .*\n\nhi$/);
  expect(logged.filter((line) => line.includes("hub failed: away"))).toHaveLength(2);
});

test("memory keeps why a message did not reach the user, and no echo of one that did", async () => {
  const remembered: string[] = [];
  const call = (id: string, messages: string[]) => ({
    kind: "pi.assistant",
    model: [
      {
        role: "assistant",
        content: [{ type: "toolCall", id, name: "send_to_user", arguments: { messages } }],
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      },
    ],
  });
  const result = (toolCallId: string, text: string) => ({
    kind: "pi.tool-result",
    model: [
      {
        role: "toolResult",
        toolCallId,
        toolName: "send_to_user",
        isError: false,
        content: [{ type: "text", text }],
      },
    ],
  });
  const failure = "Error: 1 of 2 messages arrived, then: telegram post failed";
  const entries = [
    call("a", ["first"]),
    result("a", "Sent 1."),
    call("b", ["second", "third"]),
    result("b", failure),
  ];
  const conversation = {
    id: 1,
    submit: async () => ({ id: 1 }),
    entries: async () => ({ items: entries }),
  };
  const fakes = Layer.mergeAll(
    fakeSettings,
    Layer.succeed(Memory, {
      append: (kind: string, text: string) =>
        Effect.sync(() => void remembered.push(`${kind}: ${text}`)),
    } as never),
    Layer.succeed(Durable, {
      harness: {
        conversation: async () => conversation,
        submission: async () => ({ wait: async () => ({ status: "done" }) }),
      },
      turnInputs: new Map(),
      turnImages: new Map(),
    } as never),
    Layer.succeed(Models, { main: { provider: "p", id: "m" } } as never),
    Layer.succeed(Handlers, {} as never),
    Layer.succeed(WebChatClient, {} as never),
    Layer.succeed(WebLive, {} as never),
    Layer.succeed(GlobalSkills, { index: Effect.succeed([]) } as never),
    Layer.succeed(ProfileStore, fakeProfileStore()),
  );
  const stores = Layer.mergeAll(
    Skills.layer,
    Intents.layer,
    Usage.layer,
    WebThreads.layer,
    CheckIns.layer.pipe(
      Layer.provideMerge(Layer.merge(FollowUps.layer, noNews)),
      Layer.provide(State.layer),
      Layer.provide(fakeSettings),
    ),
  );
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* (yield* State).putTurn({
        chatId: "telegram:1",
        conversationId: 1 as ConversationId,
        requestId: "r1",
        text: "hi",
        submissions: [],
        logged: false,
      });
      yield* (yield* Agent).finish("telegram:1");
    }).pipe(
      Effect.provide(
        Agent.layer.pipe(
          Layer.provide(Outbox.layer),
          Layer.provideMerge(State.layer),
          Layer.provide(stores),
          Layer.provide(Sql.layer(driverOf(new DatabaseSync(":memory:")))),
          Layer.provide(fakes),
        ),
      ),
    ),
  );
  expect(remembered).toEqual(["agent: first", "agent: second", "agent: third", `echo: ${failure}`]);
});
