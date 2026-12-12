import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai";
import type { EntryRecord, LiveState } from "@earendil-works/pi-durable";
import type { RetryState, StepStatus, TurnPart } from "@mizook/chat-sync";

/** What each tool reads as while it runs, by its `tools.<namespace>.<name>` path. */
const STEP_LABELS: Readonly<Record<string, string>> = {
  "web.search": "Searching the web",
  "web.fetch": "Reading a page",
  "web.render": "Opening a page",
  "files.read": "Looking at a file",
  "memory.search": "Searching memory",
  "memory.zoom": "Recalling",
  "memory.date": "Checking the date",
  "skills.manage": "Reading a skill",
  "intents.manage": "Updating intents",
  "policies.manage": "Checking permissions",
  "artifacts.publish": "Publishing a page",
  "artifacts.data": "Saving page data",
  "artifacts.history": "Reading page history",
  "artifacts.restore": "Restoring a page",
  "artifacts.list": "Listing pages",
  "artifacts.delete": "Deleting a page",
  "agents.ask": "Asking another agent",
  "agents.manage": "Changing agents",
  "profile.manage": "Updating your profile",
  "automations.create": "Scheduling",
  "automations.list": "Checking automations",
  "automations.cancel": "Cancelling an automation",
  "automations.pause": "Pausing an automation",
  "automations.resume": "Resuming an automation",
  "automations.test": "Testing an automation",
};

const TOOL_CALL = /tools\.(\w+)\.(\w+)\s*\(/g;
const FIRST_URL = /https?:\/\/([^/\s"'`]+)/;

/**
 * A short name for what a program does, from the tools it calls: the first
 * call names it, and a page read names its site.
 */
export const stepLabel = (code: string): string => {
  const paths = [...code.matchAll(TOOL_CALL)].map((match) => `${match[1]}.${match[2]}`);
  const first = paths[0];
  if (first === undefined) return "Working it out";
  if (first === "web.fetch" || first === "web.render") {
    const host = FIRST_URL.exec(code)?.[1]?.replace(/^www\./, "");
    if (host !== undefined) return `Reading ${host}`;
  }
  const label =
    STEP_LABELS[first] ?? (first.startsWith("executor.") ? "Using a connected app" : "Working");
  const others = new Set(paths.slice(1).filter((path) => path !== first)).size;
  return others === 0 ? label : `${label} and ${others} more`;
};

const codeOf = (args: unknown): string =>
  typeof args === "object" && args !== null && "code" in args && typeof args.code === "string"
    ? args.code
    : "";

const resultsOf = (entries: ReadonlyArray<EntryRecord>): ReadonlyMap<string, boolean> => {
  const results = new Map<string, boolean>();
  for (const entry of entries) {
    const message = entry.model?.[0] as ToolResultMessage | undefined;
    if (entry.kind === "pi.tool-result" && message?.role === "toolResult")
      results.set(message.toolCallId, message.isError);
  }
  return results;
};

const partsOf = (
  message: AssistantMessage,
  status: (callId: string) => StepStatus,
): ReadonlyArray<TurnPart> =>
  message.content.flatMap((block): ReadonlyArray<TurnPart> => {
    if (block.type === "thinking")
      return block.redacted === true || block.thinking.trim() === ""
        ? []
        : [{ _tag: "Thinking", text: block.thinking }];
    if (block.type === "text")
      return block.text.trim() === "" ? [] : [{ _tag: "Text", text: block.text }];
    if (block.type === "toolCall" && block.name === "execute")
      return [
        {
          _tag: "Step",
          id: block.id,
          label: stepLabel(codeOf(block.arguments)),
          status: status(block.id),
        },
      ];
    return [];
  });

/**
 * A turn as the user watches it: thinking, text, and a step for each program,
 * in the order the model produced them, committed entries first and then the
 * response still streaming. Adjacent parts of one kind join, so text written
 * across two responses reads as one answer.
 */
export const turnParts = (
  entries: ReadonlyArray<EntryRecord>,
  live?: LiveState,
): ReadonlyArray<TurnPart> => {
  const results = resultsOf(entries);
  const running = new Set(
    (live?.tools ?? []).filter((slot) => slot.status !== "done").map((slot) => slot.callId),
  );
  const status = (callId: string): StepStatus => {
    const failed = results.get(callId);
    if (failed !== undefined) return failed ? "failed" : "done";
    return running.has(callId) || live?.run !== undefined ? "running" : "failed";
  };
  const parts: TurnPart[] = [];
  const add = (part: TurnPart) => {
    const last = parts.at(-1);
    if (last?._tag === "Text" && part._tag === "Text")
      parts[parts.length - 1] = {
        _tag: "Text",
        text: `${last.text.trimEnd()}\n\n${part.text.trimStart()}`,
      };
    else parts.push(part);
  };
  for (const entry of entries) {
    const message = entry.model?.[0];
    if (entry.kind === "pi.assistant" && message?.role === "assistant")
      for (const part of partsOf(message, status)) add(part);
  }
  const streaming = live?.generation?.message as unknown as AssistantMessage | undefined;
  if (streaming !== undefined) for (const part of partsOf(streaming, status)) add(part);
  return parts;
};

export const retryOf = (live?: LiveState): RetryState | undefined => {
  const generation = live?.generation;
  return generation?.retry === undefined
    ? undefined
    : { attempt: generation.attempt, at: generation.retry.at, error: generation.retry.error };
};

/**
 * Stamps how long each thought took. A thought is done once any part follows
 * it; `started` keeps when each thought by index first appeared.
 */
export const timeThoughts = (
  parts: ReadonlyArray<TurnPart>,
  started: Map<number, number>,
  timed: Map<number, number>,
  now: number,
): ReadonlyArray<TurnPart> =>
  parts.map((part, index) => {
    if (part._tag !== "Thinking") return part;
    if (!started.has(index)) started.set(index, now);
    if (index < parts.length - 1 && !timed.has(index)) timed.set(index, now - started.get(index)!);
    const ms = timed.get(index);
    return ms === undefined ? part : { ...part, ms };
  });
