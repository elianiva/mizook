import { Machine } from "@typeonce/effect-machine";
import { Effect, Schema } from "effect";

/**
 * What one thread's composer waits on. A send names its request, so only that
 * request's result ends it. Each thread has its own machine, so a wait in one
 * thread never blocks or replaces another. specs/web-chat-composer.spock checks
 * this design.
 */
export const TurnState = Schema.TaggedUnion({
  Idle: {},
  Sending: { requestId: Schema.String },
  Stopping: {},
});
export type TurnState = typeof TurnState.Type;

export const TurnEvent = Machine.events({
  Send: { requestId: Schema.String },
  Stop: {},
  /** The send's result, either way, or the composer giving up waiting on it. */
  Settled: { requestId: Schema.String },
  /** The stop's result, either way: Stopped or FailedStop. */
  Stopped: {},
});

const TurnStates = Machine.state({
  states: {
    Idle: TurnState.cases.Idle,
    Sending: TurnState.cases.Sending,
    Stopping: TurnState.cases.Stopping,
  },
});

export const turnMachine = Machine.make({
  id: "Turn",
  root: TurnStates,
  events: TurnEvent,
}).handle({
  initial: { target: "Idle" },
  states: {
    Idle: {
      on: {
        Send: { target: "Sending", data: ({ event }) => ({ requestId: event.requestId }) },
        Stop: { target: "Stopping" },
      },
    },
    Sending: {
      on: {
        Settled: {
          target: "Idle",
          guard: ({ state, event }) => state.requestId === event.requestId,
        },
      },
    },
    Stopping: { on: { Stopped: { target: "Idle" } } },
  },
});

type Snapshot = Machine.Snapshot<typeof TurnStates>;
type TurnEvent = Machine.Machine.EventInputOf<Machine.Machine.InputEvents<typeof turnMachine>>;

/** Every thread's composer wait. A thread with no entry is Idle. */
export const Turns = Schema.Record(Schema.String, TurnState);
export type Turns = typeof Turns.Type;

const snapshotOf = (turn: TurnState): Snapshot =>
  TurnState.match(turn, {
    Idle: (value): Snapshot => ({ path: "", value: undefined, state: { path: "Idle", value } }),
    Sending: (value): Snapshot => ({
      path: "",
      value: undefined,
      state: { path: "Sending", value },
    }),
    Stopping: (value): Snapshot => ({
      path: "",
      value: undefined,
      state: { path: "Stopping", value },
    }),
  });

export const turnOf = (turns: Turns, threadId: string): TurnState =>
  turns[threadId] ?? TurnState.cases.Idle.make({});

/** The thread's next wait. An event its state does not accept changes nothing. */
export const stepTurn = (turns: Turns, threadId: string, event: TurnEvent): Turns => {
  const next = Effect.runSync(
    Machine.plan(turnMachine, snapshotOf(turnOf(turns, threadId)), event).pipe(
      Effect.map((planned) => planned.next.state.value),
    ),
  );
  const { [threadId]: _gone, ...rest } = turns;
  return next._tag === "Idle" ? rest : { ...rest, [threadId]: next };
};

/** Whether the thread's machine accepts the event: Send and Stop are disabled otherwise. */
export const acceptsTurn = (turns: Turns, threadId: string, event: TurnEvent): boolean =>
  Effect.runSync(Machine.can(turnMachine, snapshotOf(turnOf(turns, threadId)), event));
