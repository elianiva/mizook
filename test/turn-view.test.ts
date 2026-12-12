import type { EntryRecord, LiveState } from "@earendil-works/pi-durable";
import { expect, test } from "vite-plus/test";
import { thinkingFor } from "../src/agent.ts";
import { stepLabel, timeThoughts, turnParts } from "../src/chat/turn-view.ts";

const assistant = (content: unknown[]): EntryRecord =>
  ({ kind: "pi.assistant", model: [{ role: "assistant", content }] }) as unknown as EntryRecord;
const result = (toolCallId: string, isError: boolean): EntryRecord =>
  ({
    kind: "pi.tool-result",
    model: [{ role: "toolResult", toolCallId, toolName: "execute", isError, content: [] }],
  }) as unknown as EntryRecord;
const program = (id: string, code: string) => ({
  type: "toolCall",
  id,
  name: "execute",
  arguments: { code },
});

test("a turn reads in the order the model wrote it, with each program's outcome", () => {
  const entries = [
    assistant([
      { type: "thinking", thinking: "need the forecast" },
      { type: "text", text: "Checking the forecast." },
      program("c1", `return await tools.web.fetch({ url: "https://www.bmkg.go.id/x" })`),
      program("c2", `return await tools.memory.search({ query: "trip" })`),
    ]),
    result("c1", false),
    result("c2", true),
    assistant([{ type: "text", text: "It rains tomorrow." }]),
  ];
  expect(turnParts(entries)).toEqual([
    { _tag: "Thinking", text: "need the forecast" },
    { _tag: "Text", text: "Checking the forecast." },
    { _tag: "Step", id: "c1", label: "Reading bmkg.go.id", status: "done" },
    { _tag: "Step", id: "c2", label: "Searching memory", status: "failed" },
    { _tag: "Text", text: "It rains tomorrow." },
  ]);
});

test("a program still running shows as running, and the streaming answer joins the text", () => {
  const entries = [assistant([{ type: "text", text: "Looking." }, program("c1", "1")])];
  const live = {
    run: { taskId: 1, inputs: [], turns: 0 },
    tools: [{ callId: "c1", name: "execute", status: "running" }],
  } as unknown as LiveState;
  expect(turnParts(entries, live)[1]).toMatchObject({ status: "running", label: "Working it out" });
  const streaming = {
    ...live,
    generation: {
      attempt: 1,
      message: { role: "assistant", content: [{ type: "text", text: "More" }] },
    },
  } as unknown as LiveState;
  const joined = [assistant([{ type: "text", text: "Hello." }])];
  expect(turnParts(joined, streaming)).toEqual([{ _tag: "Text", text: "Hello.\n\nMore" }]);
});

test("a step names every other tool it calls", () => {
  expect(
    stepLabel("await tools.web.search({}); await tools.web.fetch({}); tools.web.fetch({})"),
  ).toBe("Searching the web and 1 more");
});

test("a thought is timed once something follows it, and keeps that time", () => {
  const started = new Map<number, number>();
  const timed = new Map<number, number>();
  const thinking = { _tag: "Thinking" as const, text: "hm" };
  expect(timeThoughts([thinking], started, timed, 1_000)).toEqual([thinking]);
  const after = [thinking, { _tag: "Text" as const, text: "ok" }];
  expect(timeThoughts(after, started, timed, 3_500)[0]).toEqual({ ...thinking, ms: 2_500 });
  expect(timeThoughts(after, started, timed, 9_000)[0]).toEqual({ ...thinking, ms: 2_500 });
});

test("chat gets a quick answer, and real work gets room to think", () => {
  expect(thinkingFor("hey")).toBe("low");
  expect(thinkingFor("what's the weather in Jakarta?")).toBe("low");
  expect(thinkingFor("debug this: ```ts\nconst x = 1\n```")).toBe("high");
  expect(thinkingFor("Compare these two plans")).toBe("high");
  expect(thinkingFor("a".repeat(401))).toBe("high");
});
