import {
  MAX_ATTACHMENTS,
  MAX_ATTACHMENT_BYTES,
  MAX_MESSAGE_CHARS,
  ServerFrame,
  previewOf,
  type Attachment,
  type ClientFrame,
} from "@mizook/chat-sync";
import { Context, Effect, Layer, Schedule } from "effect";
import { Agent } from "../agent.ts";
import { Approvals } from "../approvals.ts";
import { Bot } from "../bot.ts";
import { Agents } from "../host.ts";
import { WebChatClient } from "./web-chat-client.ts";
import { WebLive } from "./web-live.ts";
import { WebThreads } from "./threads.ts";

const UPLOADED_IMAGE = /^inbox\/web\/[\w-]+\.(?:png|jpe?g|webp|gif|avif)$/;

/** Why a send cannot be taken, or undefined when it can. */
export const sendRefusal = (
  text: string,
  attachments: ReadonlyArray<Attachment>,
): string | undefined => {
  if (text === "" && attachments.length === 0) return "Say something first.";
  if (text.length > MAX_MESSAGE_CHARS) return "That message is too long.";
  if (attachments.length > MAX_ATTACHMENTS) return `Up to ${MAX_ATTACHMENTS} images at a time.`;
  for (const attachment of attachments) {
    if (!UPLOADED_IMAGE.test(attachment.key)) return "That image is not one of ours.";
    if (!attachment.type.startsWith("image/")) return "Only images can be sent.";
    if (attachment.size <= 0 || attachment.size > MAX_ATTACHMENT_BYTES)
      return "That image is too large.";
  }
  return undefined;
};

/**
 * One web thread's socket protocol, on the agent that answers in it. A send is
 * saved and acknowledged before its turn starts, so the browser never waits on
 * the model to know its message landed.
 */
export class WebThread extends Context.Service<
  WebThread,
  {
    open(socket: WebSocket, place: string): Effect.Effect<void>;
    receive(socket: WebSocket, place: string, frame: ClientFrame): Effect.Effect<void>;
  }
>()("mizook/WebThread") {
  static readonly layer = Layer.effect(
    WebThread,
    Effect.gen(function* () {
      const threads = yield* WebThreads;
      const live = yield* WebLive;
      const webChat = yield* WebChatClient;
      const approvals = yield* Approvals;
      const bot = yield* Bot;
      const agent = yield* Agent;
      const agents = yield* Agents;

      const approvalsOf = (place: string) =>
        approvals
          .unposted(place)
          .pipe(
            Effect.map((pending) =>
              pending.map(({ id, summary, match, created }) => ({ id, summary, match, created })),
            ),
          );

      /** A thread from before agents kept their transcripts takes it from the source, once. */
      const adoptLegacy = (place: string) =>
        Effect.gen(function* () {
          if (yield* threads.has(place)) return;
          const legacy = yield* webChat.takeLegacy(place);
          for (const { id: _id, ...message } of legacy) yield* threads.append(place, message);
        }).pipe(
          Effect.tapError((error) => Effect.logWarning("legacy web transcript", error)),
          Effect.ignore,
        );

      const snapshot = (socket: WebSocket, place: string) =>
        live.sendFresh(
          socket,
          place,
          Effect.gen(function* () {
            const page = yield* threads.page(place);
            const turn = yield* live.turn(place);
            return ServerFrame.cases.Snapshot.make({
              messages: page.messages,
              hasOlder: page.hasOlder,
              approvals: yield* approvalsOf(place),
              ...(turn !== undefined && { turn }),
            });
          }),
        );

      const refuse = (place: string, text: string) =>
        threads
          .append(place, { role: "agent", text: "", error: text, at: Date.now() })
          .pipe(
            Effect.flatMap((message) =>
              live.broadcast(place, ServerFrame.cases.Message.make({ message })),
            ),
          );

      const start = (
        place: string,
        text: string,
        requestId: string,
        first: boolean,
        attachments: ReadonlyArray<Attachment>,
      ) =>
        Effect.gen(function* () {
          // A new thread is named from its first message, as the source names it.
          const where = first
            ? previewOf(text, attachments).slice(0, 60)
            : yield* agents.placeLabel(place);
          const result = yield* bot.beginWebTurn(place, text, requestId, where, first, attachments);
          if (!result.ok) yield* refuse(place, result.reason);
        }).pipe(
          // Every tab waits on this answer, so the failure is one, not a notice to one tab.
          Effect.catchCause((cause) =>
            Effect.logError("starting a web turn failed", cause).pipe(
              Effect.andThen(refuse(place, "Something went wrong on my side. Try again.")),
            ),
          ),
        );

      const send = (
        socket: WebSocket,
        place: string,
        frame: Extract<ClientFrame, { _tag: "Send" }>,
      ) =>
        Effect.gen(function* () {
          const text = frame.text.trim();
          const attachments = frame.attachments ?? [];
          const requestId = frame.requestId.trim();
          const refusal = requestId === "" ? "Missing message id." : sendRefusal(text, attachments);
          if (refusal !== undefined)
            return yield* live.send(
              socket,
              ServerFrame.cases.Rejected.make({ requestId, reason: refusal }),
            );
          // A send repeated after a dropped socket was taken the first time.
          const taken = yield* threads.byRequest(place, requestId);
          if (taken !== undefined)
            return yield* live.send(
              socket,
              ServerFrame.cases.Accepted.make({ requestId, message: taken }),
            );
          const first = !(yield* threads.has(place));
          const message = yield* threads.append(place, {
            role: "user",
            text,
            at: Date.now(),
            requestId,
            ...(attachments.length > 0 && { attachments }),
          });
          yield* live.broadcast(place, ServerFrame.cases.Accepted.make({ requestId, message }));
          // The source may still be creating a new thread when its first message lands.
          yield* Effect.forkDetach(
            webChat.touch(place, text, attachments).pipe(
              Effect.retry({ schedule: Schedule.spaced("1 second"), times: 5 }),
              Effect.tapError((error) => Effect.logWarning("web thread preview", error)),
              Effect.ignore,
            ),
          );
          yield* start(place, text, requestId, first, attachments);
        });

      const again = (place: string) =>
        Effect.gen(function* () {
          const last = yield* threads.lastUser(place);
          if (last === undefined) return;
          yield* start(
            place,
            last.text,
            `again:${crypto.randomUUID()}`,
            false,
            last.attachments ?? [],
          );
        });

      const receive = (socket: WebSocket, place: string, frame: ClientFrame) =>
        Effect.gen(function* () {
          switch (frame._tag) {
            case "Send":
              return yield* send(socket, place, frame);
            case "Stop":
              yield* agent.stop(place);
              return;
            case "Again":
              return yield* again(place);
            case "Resync":
              return yield* snapshot(socket, place);
            case "Older": {
              const page = yield* threads.page(place, frame.before);
              return yield* live.send(
                socket,
                ServerFrame.cases.Older.make({ messages: page.messages, hasOlder: page.hasOlder }),
              );
            }
            case "Approve":
              // The agent object answers approvals, since it audits them.
              return;
          }
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logError("web thread frame failed", cause).pipe(
              Effect.andThen(
                live.send(
                  socket,
                  ServerFrame.cases.Notice.make({ reason: "Something went wrong on my side." }),
                ),
              ),
            ),
          ),
        );

      return WebThread.of({
        open: (socket, place) =>
          adoptLegacy(place).pipe(
            Effect.andThen(snapshot(socket, place)),
            Effect.catchCause((cause) => Effect.logError("opening a web thread failed", cause)),
          ),
        receive,
      });
    }),
  );
}
