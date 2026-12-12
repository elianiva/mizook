import { ClientFrame, ClientFrameJson, ServerFrame, ServerFrameJson } from "@mizook/chat-sync";
import { Effect, Option, Queue, Schema, Stream } from "effect";

/** What one thread's socket reports to the app. */
export type LiveEvent =
  | { readonly _tag: "Opened" }
  | { readonly _tag: "Frame"; readonly frame: ServerFrame }
  | { readonly _tag: "Closed" };

const HEARTBEAT_MS = 20_000;
/** A socket that hears nothing, not even a pong, for this long is dead. */
const SILENT_MS = 45_000;
const BACKOFF_MS = [250, 1_000, 2_000, 5_000, 10_000] as const;

const decodeFrame = Schema.decodeUnknownOption(ServerFrameJson);
const encodeFrame = Schema.encodeSync(ClientFrameJson);

/** The open socket of each thread, so a send can reach it from anywhere in the app. */
const open = new Map<string, WebSocket>();

/**
 * One thread's socket to the agent that answers in it. It reconnects with a
 * backoff, pings so a dead connection is noticed, and reconnects at once when
 * the page comes back to the front or the network returns.
 */
class Connection {
  private socket: WebSocket | undefined;
  private attempt = 0;
  private stopped = false;
  private retry: number | undefined;
  private heartbeat: number | undefined;
  private heard = 0;

  constructor(
    private readonly threadId: string,
    private readonly agent: string,
    private readonly emit: (event: LiveEvent) => void,
  ) {}

  start(): void {
    window.addEventListener("online", this.wake);
    document.addEventListener("visibilitychange", this.wake);
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    window.removeEventListener("online", this.wake);
    document.removeEventListener("visibilitychange", this.wake);
    window.clearTimeout(this.retry);
    window.clearInterval(this.heartbeat);
    if (open.get(this.threadId) === this.socket) open.delete(this.threadId);
    this.socket?.close(1000);
  }

  private readonly wake = () => {
    if (this.stopped || document.visibilityState !== "visible" || !navigator.onLine) return;
    const alive = this.socket?.readyState === WebSocket.OPEN && Date.now() - this.heard < SILENT_MS;
    if (alive) return;
    this.attempt = 0;
    this.reconnect(0);
  };

  private connect(): void {
    const url = new URL(`/c/live/${encodeURIComponent(this.threadId)}`, window.location.href);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.searchParams.set("agent", this.agent);
    const socket = new WebSocket(url);
    this.socket = socket;
    socket.addEventListener("open", () => {
      if (socket !== this.socket) return;
      this.attempt = 0;
      this.heard = Date.now();
      open.set(this.threadId, socket);
      this.emit({ _tag: "Opened" });
      window.clearInterval(this.heartbeat);
      this.heartbeat = window.setInterval(() => {
        if (Date.now() - this.heard > SILENT_MS) return socket.close(4000, "silent");
        socket.send("ping");
      }, HEARTBEAT_MS);
    });
    socket.addEventListener("message", (event) => {
      if (socket !== this.socket) return;
      this.heard = Date.now();
      if (event.data === "pong") return;
      const frame = decodeFrame(event.data);
      if (Option.isSome(frame)) this.emit({ _tag: "Frame", frame: frame.value });
    });
    socket.addEventListener("close", () => {
      if (socket !== this.socket) return;
      window.clearInterval(this.heartbeat);
      if (open.get(this.threadId) === socket) open.delete(this.threadId);
      this.emit({ _tag: "Closed" });
      if (!this.stopped)
        this.reconnect(BACKOFF_MS[Math.min(this.attempt++, BACKOFF_MS.length - 1)]!);
    });
  }

  private reconnect(delay: number): void {
    window.clearTimeout(this.retry);
    const old = this.socket;
    this.socket = undefined;
    if (old !== undefined && old.readyState <= WebSocket.OPEN) old.close(1000);
    this.retry = window.setTimeout(() => {
      if (!this.stopped) this.connect();
    }, delay);
  }
}

/** The thread's socket, for as long as the stream runs. */
export const liveThread = (threadId: string, agent: string): Stream.Stream<LiveEvent> =>
  Stream.callback<LiveEvent>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const connection = new Connection(threadId, agent, (event) => {
          Queue.offerUnsafe(queue, event);
        });
        connection.start();
        return connection;
      }),
      (connection) => Effect.sync(() => connection.stop()),
    ),
  );

/**
 * Sends a frame on the thread's socket. A closed socket drops it: sends wait
 * in the thread's outbox and go again once the agent's snapshot arrives.
 */
export const sendFrame = (threadId: string, frame: ClientFrame): Effect.Effect<boolean> =>
  Effect.sync(() => {
    const socket = open.get(threadId);
    if (socket === undefined || socket.readyState !== WebSocket.OPEN) return false;
    socket.send(encodeFrame(frame));
    return true;
  });
