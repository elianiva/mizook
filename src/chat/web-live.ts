import {
  diffTurn,
  ServerFrame,
  type Approval,
  type ChatMessage,
  type LiveTurn,
  type TurnOutcome,
  type TurnView,
} from "@mizook/chat-sync";
import { Context, Effect, Layer } from "effect";

/** The sockets open on one web thread, by its `web:<id>` place. */
export type SocketsOf = (place: string) => ReadonlyArray<WebSocket>;

export class WebSockets extends Context.Service<WebSockets, SocketsOf>()("mizook/WebSockets") {}

const encode = (frame: ServerFrame): string => JSON.stringify(frame);

/** One broken socket must not keep the others from hearing the turn. */
const sendText = (socket: WebSocket, text: string): void => {
  if (socket.readyState !== WebSocket.OPEN) return;
  try {
    socket.send(text);
  } catch {
    // It closed as this ran; it has nothing left to receive.
  }
};

/**
 * The live side of the web threads this agent answers in. Each turn is kept in
 * memory while it runs, so a socket that opens mid-turn gets it whole, and
 * every other socket gets only what changed, numbered so a gap is noticed.
 */
export class WebLive extends Context.Service<
  WebLive,
  {
    send(socket: WebSocket, frame: ServerFrame): Effect.Effect<void>;
    /**
     * Sends what `read` builds, read again until no broadcast lands while it
     * reads: a frame broadcast in between would reach the socket first, and
     * the older state would then replace it.
     */
    sendFresh<E>(
      socket: WebSocket,
      place: string,
      read: Effect.Effect<ServerFrame, E>,
    ): Effect.Effect<void, E>;
    broadcast(place: string, frame: ServerFrame): Effect.Effect<void>;
    turn(place: string): Effect.Effect<LiveTurn | undefined>;
    /** Starts showing a turn; a turn the place already shows starts over. */
    startTurn(place: string, view: TurnView): Effect.Effect<void>;
    updateTurn(place: string, view: TurnView): Effect.Effect<void>;
    endTurn(
      place: string,
      turnId: string,
      outcome: TurnOutcome,
      message: ChatMessage | undefined,
    ): Effect.Effect<void>;
    approvals(place: string, approvals: ReadonlyArray<Approval>): Effect.Effect<void>;
  }
>()("mizook/WebLive") {
  static readonly layer = Layer.effect(
    WebLive,
    Effect.gen(function* () {
      const socketsOf = yield* WebSockets;
      const turns = new Map<string, LiveTurn>();
      /** How many frames each place broadcast, so a snapshot knows it read a still state. */
      const broadcasts = new Map<string, number>();

      const send = (socket: WebSocket, frame: ServerFrame) =>
        Effect.sync(() => sendText(socket, encode(frame)));

      const sendFresh = <E>(
        socket: WebSocket,
        place: string,
        read: Effect.Effect<ServerFrame, E>,
      ): Effect.Effect<void, E> =>
        Effect.gen(function* () {
          for (;;) {
            const before = broadcasts.get(place) ?? 0;
            const frame = yield* read;
            // The check and the send run with nothing between them.
            if ((broadcasts.get(place) ?? 0) === before) return sendText(socket, encode(frame));
          }
        });

      const broadcast = (place: string, frame: ServerFrame) =>
        Effect.sync(() => {
          broadcasts.set(place, (broadcasts.get(place) ?? 0) + 1);
          const text = encode(frame);
          for (const socket of socketsOf(place)) sendText(socket, text);
        });

      return WebLive.of({
        send,
        sendFresh,
        broadcast,
        turn: (place) => Effect.sync(() => turns.get(place)),
        startTurn: (place, view) =>
          Effect.suspend(() => {
            turns.set(place, { view, seq: 0 });
            return broadcast(place, ServerFrame.cases.TurnStarted.make({ turn: view }));
          }),
        updateTurn: (place, view) =>
          Effect.suspend(() => {
            const current = turns.get(place);
            if (current === undefined || current.view.id !== view.id) return Effect.void;
            const ops = diffTurn(current.view, view);
            if (ops.length === 0) return Effect.void;
            const seq = current.seq + 1;
            turns.set(place, { view, seq });
            return broadcast(
              place,
              ServerFrame.cases.TurnChanged.make({ turnId: view.id, seq, ops }),
            );
          }),
        endTurn: (place, turnId, outcome, message) =>
          Effect.suspend(() => {
            if (turns.get(place)?.view.id === turnId) turns.delete(place);
            return broadcast(
              place,
              ServerFrame.cases.TurnEnded.make({
                turnId,
                outcome,
                ...(message !== undefined && { message }),
              }),
            );
          }),
        approvals: (place, approvals) =>
          broadcast(place, ServerFrame.cases.Approvals.make({ approvals })),
      });
    }),
  );
}
