import { Effect, Layer } from "effect";
import { DatabaseSync } from "node:sqlite";
import { expect, onTestFinished, test, vi } from "vite-plus/test";
import { Agent } from "../src/agent.ts";
import { Amp } from "../src/amp.ts";
import { Approvals } from "../src/approvals.ts";
import { Blobs } from "../src/blobs.ts";
import { Bot } from "../src/bot.ts";
import { WebThreads } from "../src/chat/threads.ts";
import { CheckIns } from "../src/check-ins.ts";
import { FollowUps } from "../src/follow-ups.ts";
import { WebChatClient } from "../src/chat/web-chat-client.ts";
import { WebLive } from "../src/chat/web-live.ts";
import { Commands } from "../src/commands.ts";
import { Executor } from "../src/executor.ts";
import { Agents, Self } from "../src/host.ts";
import { Media } from "../src/media.ts";
import { Outbox } from "../src/outbox.ts";
import { Policies } from "../src/policies.ts";
import { routeOf } from "../src/route.ts";
import { Sql } from "../src/sql.ts";
import { State } from "../src/state.ts";
import { Usage } from "../src/usage.ts";
import { agentInfo, fakeAgents, fakeSettings, noNews } from "./fake-host.ts";
import { driverOf } from "./sqlite.ts";

const PLACE = "telegram:7";
/** As long as the Hub makes them. */
const AGENT_ID = "a1b2c3d4";

interface SentMessage {
  readonly reply_markup?: {
    readonly inline_keyboard: ReadonlyArray<ReadonlyArray<{ readonly callback_data: string }>>;
  };
}

/** Answers for Telegram and keeps the body of every message sent to it. */
const stubTelegram = () => {
  const sent: SentMessage[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (!request.url.endsWith("/sendMessage"))
      return Response.json({
        ok: true,
        result: { id: 1, is_bot: true, first_name: "b", username: "mizook" },
      });
    sent.push(await request.json());
    return Response.json({
      ok: true,
      result: { message_id: 1, date: 1, chat: { id: 7, type: "private" }, text: "" },
    });
  });
  onTestFinished(() => void vi.unstubAllGlobals());
  return sent;
};

test("the buttons of an approval card fit Telegram's 64 bytes and name their agent", async () => {
  const sent = stubTelegram();
  const db = new DatabaseSync(":memory:");
  const stores = Layer.mergeAll(
    Approvals.layer,
    CheckIns.layer.pipe(
      Layer.provideMerge(Layer.merge(FollowUps.layer, noNews)),
      Layer.provide(State.layer),
      Layer.provide(fakeSettings),
    ),
    Outbox.layer.pipe(Layer.provide(State.layer)),
    Policies.layer,
    State.layer,
    Usage.layer,
    WebThreads.layer,
  ).pipe(Layer.provide(Sql.layer(driverOf(db))));
  const fakes = Layer.mergeAll(
    fakeSettings,
    Layer.succeed(Self, agentInfo({ id: AGENT_ID, slug: "mizook", name: "Mizook" })),
    Layer.succeed(Agents, fakeAgents()),
    Layer.succeed(Amp, {} as never),
    Layer.succeed(Agent, {
      begin: () => Effect.succeed("started"),
      finish: () => Effect.succeed({ text: "", post: false }),
    } as never),
    Layer.succeed(Commands, {} as never),
    Layer.succeed(Executor, {} as never),
    Layer.succeed(WebChatClient, {} as never),
    Layer.succeed(WebLive, {} as never),
    Media.layer(undefined),
    Blobs.memory,
  );
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* (yield* Approvals).add("exec", "Send the mail", "gmail.send", PLACE);
      db.exec(`UPDATE app_approvals SET id = 9999999999`);
      yield* (yield* Bot).turn(PLACE, "hi", "r1");
    }).pipe(Effect.provide(Bot.layer.pipe(Layer.provideMerge(stores), Layer.provide(fakes)))),
  );
  const buttons = sent
    .flatMap((message) => message.reply_markup?.inline_keyboard ?? [])
    .flat()
    .map((button) => button.callback_data);
  expect(buttons).toHaveLength(3);
  for (const data of buttons) {
    expect(new TextEncoder().encode(data).length).toBeLessThanOrEqual(64);
    const routed = await Effect.runPromise(routeOf(JSON.stringify({ callback_query: { data } })));
    expect(routed.agentId).toBe(AGENT_ID);
  }
});
