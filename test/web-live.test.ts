import { ServerFrame, type ChatMessage } from "@mizook/chat-sync";
import { Effect, Layer } from "effect";
import { expect, test } from "vite-plus/test";
import { WebLive, WebSockets } from "../src/chat/web-live.ts";

const answer: ChatMessage = { id: 2, role: "agent", text: "It rains.", at: 2, turnId: "t" };

test("a snapshot that a broadcast overtakes is read again before it goes", async () => {
  const heard: ServerFrame[] = [];
  const socket = {
    readyState: WebSocket.OPEN,
    send: (text: string) => heard.push(JSON.parse(text) as ServerFrame),
  } as unknown as WebSocket;
  const layer = WebLive.layer.pipe(Layer.provide(Layer.succeed(WebSockets, () => [socket])));

  await Effect.gen(function* () {
    const live = yield* WebLive;
    yield* live.startTurn("web:1", { id: "t", startedAt: 0, parts: [] });
    heard.length = 0;
    let reads = 0;
    yield* live.sendFresh(
      socket,
      "web:1",
      Effect.gen(function* () {
        reads++;
        const turn = yield* live.turn("web:1");
        const messages = reads === 1 ? [] : [answer];
        // The turn ends after the first read, before its snapshot goes.
        if (reads === 1) yield* live.endTurn("web:1", "t", "done", answer);
        return ServerFrame.cases.Snapshot.make({
          messages,
          hasOlder: false,
          approvals: [],
          ...(turn !== undefined && { turn }),
        });
      }),
    );
  }).pipe(Effect.provide(layer), Effect.runPromise);

  expect(heard.map((frame) => frame._tag)).toEqual(["TurnEnded", "Snapshot"]);
  const snapshot = heard[1] as Extract<ServerFrame, { _tag: "Snapshot" }>;
  expect(snapshot.turn).toBeUndefined();
  expect(snapshot.messages).toEqual([answer]);
});
