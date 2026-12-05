import { expect, test } from "vite-plus/test";
import { TurnEvent, TurnState, acceptsTurn, stepTurn, turnOf } from "./turn-machine.ts";

const sendingA = stepTurn({}, "a", TurnEvent.Send({ requestId: "r1" }));

test("only the waited-on request ends a send", () => {
  expect(turnOf(sendingA, "a")).toEqual(TurnState.cases.Sending.make({ requestId: "r1" }));
  expect(stepTurn(sendingA, "a", TurnEvent.Settled({ requestId: "r0" }))).toEqual(sendingA);
  expect(stepTurn(sendingA, "a", TurnEvent.Settled({ requestId: "r1" }))).toEqual({});
});

test("a wait in one thread neither blocks nor replaces another", () => {
  expect(acceptsTurn(sendingA, "a", TurnEvent.Send({ requestId: "r2" }))).toBe(false);
  expect(acceptsTurn(sendingA, "a", TurnEvent.Stop())).toBe(false);
  expect(acceptsTurn(sendingA, "b", TurnEvent.Send({ requestId: "r2" }))).toBe(true);
  const both = stepTurn(sendingA, "b", TurnEvent.Stop());
  expect(turnOf(both, "a")).toEqual(turnOf(sendingA, "a"));
  // b's stop result leaves a's send waiting.
  expect(stepTurn(both, "b", TurnEvent.Stopped())).toEqual(sendingA);
});
