import type { ConversationId } from "@earendil-works/pi-durable";
import { Memory } from "@mizook/memory";
import { ConfigProvider, Effect, Layer, Logger } from "effect";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vite-plus/test";
import { Agent } from "../src/agent.ts";
import { WebThreads } from "../src/chat/threads.ts";
import { WebChatClient } from "../src/chat/web-chat-client.ts";
import { WebLive } from "../src/chat/web-live.ts";
import { Settings } from "../src/config.ts";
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
import { fakeProfileStore } from "./fake-host.ts";

const settings = Settings.layer.pipe(
  Layer.provide(
    ConfigProvider.layer(
      ConfigProvider.fromUnknown({
        BOT_TOKEN: "x",
        MIZOOK_WEBHOOK_SECRET: "x",
        OPENCODE_API_KEY: "x",
      }),
    ),
  ),
);

/** What the model reads when one message starts a turn, and what the turn logged. */
const startTurn = async (
  globalSkills: Pick<GlobalSkills["Service"], "index">,
  profile: ProfileStore["Service"] = fakeProfileStore(),
) => {
  const db = new DatabaseSync(":memory:");
  const sql = {
    all: <T>(query: string, ...params: unknown[]) =>
      db.prepare(query).all(...(params as never[])) as T[],
  };
  const conversation = { id: 1 as ConversationId, submit: async () => ({ id: 1 }) };
  const turnInputs = new Map<ConversationId, string>();
  const logged: string[] = [];
  const fakes = Layer.mergeAll(
    settings,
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
  const stores = Layer.mergeAll(Skills.layer, Intents.layer, Usage.layer, WebThreads.layer);
  await Effect.runPromise(
    Agent.use((agent) =>
      agent.begin({ chatId: "telegram:1", threadId: "telegram:1", text: "hi", requestId: "r1" }),
    ).pipe(
      Effect.provide(
        Agent.layer.pipe(
          Layer.provide(Outbox.layer),
          Layer.provide(State.layer),
          Layer.provide(stores),
          Layer.provide(Sql.layer(sql)),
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
