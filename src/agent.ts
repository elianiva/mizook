import type { AssistantMessage, Message, ToolResultMessage } from "@earendil-works/pi-ai";
import type {
  Conversation,
  EntryRecord,
  LiveState,
  SubmissionId,
} from "@earendil-works/pi-durable";
import { clipToolOutput, Memory, type StoreError } from "@mizook/memory";
import { Context, DateTime, Effect, Layer } from "effect";
import { CheckIns } from "./check-ins.ts";
import { Settings } from "./config.ts";
import type { Activity, ChatMessage, TurnOutcome, TurnView } from "@mizook/chat-sync";
import { WebChatClient } from "./chat/web-chat-client.ts";
import { WebLive } from "./chat/web-live.ts";
import { WebThreads } from "./chat/threads.ts";
import { retryOf, timeThoughts, turnParts } from "./chat/turn-view.ts";
import { Durable } from "./durable.ts";
import { DurableError, type StateError } from "./errors.ts";
import { describeFollowUp, FollowUps } from "./follow-ups.ts";
import { formatDate } from "./format.ts";
import { Handlers, isFailureText } from "./handlers.ts";
import {
  AUTOMATION_MESSAGE_PREFIX,
  describeProfile,
  EMPTY_PROFILE,
  GlobalSkills,
  isCheckInPlace,
  isWebPlace,
  ProfileStore,
} from "./host.ts";
import { Intents, type Intent } from "./intents.ts";
import { replyText } from "./reply-text.ts";
import { Models } from "./models.ts";
import { Skills } from "./skills.ts";
import { askTools } from "./tools.ts";
import { Outbox } from "./outbox.ts";
import { Usage } from "./usage.ts";
import { State, type PendingTurn, type ThreadLine } from "./state.ts";

export type AgentError = DurableError | StoreError | StateError;

interface Incoming {
  readonly chatId: string;
  readonly text: string;
  readonly where?: string;
  readonly requestId: string;
  readonly source?: "user" | "scheduled" | "approval";
}

const textOf = (message: AssistantMessage | ToolResultMessage): string =>
  message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");

/** Whether only automations wrote to a turn. A user's message that joins one makes it theirs. */
const onlyAutomationsWrote = (entries: ReadonlyArray<EntryRecord>): boolean => {
  const received = entries.flatMap((entry) => {
    const message = entry.model?.[0];
    if (entry.kind !== "pi.user" || message?.role !== "user") return [];
    const { content } = message;
    return typeof content === "string"
      ? [content]
      : [content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("")];
  });
  return (
    received.length > 0 && received.every((text) => text.startsWith(AUTOMATION_MESSAGE_PREFIX))
  );
};

/** Whether an automation's text says why it stayed quiet. Any other text is an alert to deliver. */
const isSilentNote = (text: string): boolean => /^silent(?: per rule)?:/i.test(text.trim());

const taggedWithPlace = (incoming: Incoming): string =>
  incoming.where === undefined ? incoming.text : `[in ${incoming.where}] ${incoming.text}`;

const THREAD_BYTES = 32_000;

const threadText = (lines: ReadonlyArray<ThreadLine>): string => {
  const encoder = new TextEncoder();
  const kept: string[] = [];
  let bytes = 0;
  for (const line of lines.toReversed()) {
    const entry = `${line.role}: ${line.text}`;
    bytes += encoder.encode(entry).length;
    if (bytes > THREAD_BYTES && kept.length > 0) break;
    kept.push(entry);
  }
  return kept.length === 0 ? "" : `<thread>\n${kept.toReversed().join("\n\n")}\n</thread>`;
};

const WEB_THREAD_NOTE =
  "This is a web thread. The <thread> above is everything said here; your memory of the rest of the chat is not shown. Search it with tools.memory.search only when the user refers to something outside this thread. You have no send_to_user here: write your answer as Markdown text, which the user sees as you write it. The user watches your thinking and a one-line name of each program you run while the turn lasts.";

const HARD_WORK =
  /```|\[attached |\b(plan|debug|compare|analy[sz]e|design|research|prove|calculate|review|refactor|step by step|think (it )?through|trade-?offs?)\b/i;
const LONG_MESSAGE_CHARS = 400;

/**
 * How hard the model thinks before it answers. Chat gets a quick first token;
 * a long or demanding message, or one with images, gets room to reason.
 */
export const thinkingFor = (text: string): "low" | "high" =>
  text.length > LONG_MESSAGE_CHARS || HARD_WORK.test(text) ? "high" : "low";

const LIVE_WINDOW_ENTRIES = 500;

const JOIN_RUNNING_TURN = "steer";
const MAX_ASK_STEPS = 8;

type IndexEntry = { readonly name: string; readonly description: string };

const MAX_SKILLS_LISTED = 40;

const skillCatalogue = (
  own: ReadonlyArray<IndexEntry>,
  global: ReadonlyArray<IndexEntry>,
): string => {
  const ownNames = new Set(own.map((skill) => skill.name));
  const skills = [
    ...own.map((skill) => ({ ...skill, label: skill.name })),
    ...global
      .filter((skill) => !ownNames.has(skill.name))
      .map((skill) => ({ ...skill, label: `${skill.name} (global)` })),
  ];
  if (skills.length === 0) return "";
  const shown = skills.slice(0, MAX_SKILLS_LISTED);
  return [
    "Skills you can read with tools.skills.manage:",
    ...shown.map((skill) => `- ${skill.label}: ${skill.description}`),
    ...(skills.length > shown.length ? [`... and ${skills.length - shown.length} more`] : []),
  ].join("\n");
};

const intentText = (intents: ReadonlyArray<Intent>): string =>
  intents.length === 0
    ? ""
    : [
        "Standing intent the user set for a moment like this:",
        ...intents.map((intent) => `- ${intent.description}`),
        "If one applies now, act on it in your reply.",
      ].join("\n");

export class Agent extends Context.Service<
  Agent,
  {
    begin(incoming: Incoming): Effect.Effect<"started" | "folded", AgentError>;
    /**
     * Waits for the turn and gives its closing text, if any, and whether to post it. The closing
     * text of a check-in is a note on why it wrote or not, never a post, and so is an automation's
     * when it starts with "Silent:". A check-in that breaks off fails.
     */
    finish(
      chatId: string,
    ): Effect.Effect<{ readonly text: string; readonly post: boolean }, AgentError>;
    stop(chatId: string): Effect.Effect<boolean, AgentError>;
    ask(question: string): Effect.Effect<string, AgentError>;
    /** A short name for a web thread, from its opening exchange. */
    title(chatId: string): Effect.Effect<string, AgentError>;
    readonly pending: Effect.Effect<ReadonlyArray<PendingTurn>, AgentError>;
  }
>()("mizook/Agent") {
  static readonly layer = Layer.effect(
    Agent,
    Effect.gen(function* () {
      const memory = yield* Memory;
      const state = yield* State;
      const settings = yield* Settings;
      const durable = yield* Durable;
      const handlers = yield* Handlers;
      const usage = yield* Usage;
      const outbox = yield* Outbox;
      const globalSkills = yield* GlobalSkills;
      const profileStore = yield* ProfileStore;
      const skills = yield* Skills;
      const intents = yield* Intents;
      const checkIns = yield* CheckIns;
      const followUps = yield* FollowUps;
      const webChat = yield* WebChatClient;
      const webLive = yield* WebLive;
      const webThreads = yield* WebThreads;
      const { main, summary } = yield* Models;
      const { harness, context, turnInputs } = durable;
      const services = yield* Effect.context<never>();
      const run = Effect.runPromiseWith(services);

      const call = <A>(operation: string, f: () => Promise<A>) =>
        Effect.tryPromise({ try: f, catch: (cause) => new DurableError({ operation, cause }) });

      const conversationOf = Effect.fnUntraced(function* (turn: PendingTurn) {
        const conversation = yield* call("conversation", () =>
          harness.conversation(turn.conversationId, context),
        );
        if (!conversation)
          return yield* new DurableError({
            operation: "conversation",
            cause: `conversation ${turn.conversationId} is gone`,
          });
        return conversation;
      });

      // With the Hub away, a turn goes on without the shared skills and the profile.
      const globalSkillsOrNone = globalSkills.index.pipe(
        Effect.tapError((error) => Effect.logWarning("reading the global skills failed", error)),
        Effect.orElseSucceed(() => []),
      );
      const profileOrEmpty = profileStore.profile.pipe(
        Effect.tapError((error) => Effect.logWarning("reading the profile failed", error)),
        Effect.orElseSucceed(() => EMPTY_PROFILE),
      );

      const now = Effect.map(DateTime.nowAsDate, (date) => formatDate(date, settings.timezone));

      const ENTRIES_PAGE_SIZE = 200;

      const allEntriesOf = (conversation: Conversation) =>
        call("entries", async () => {
          const entries: EntryRecord[] = [];
          let cursor;
          do {
            const page = await conversation.entries(
              { order: "ascending" },
              ENTRIES_PAGE_SIZE,
              cursor,
              context,
            );
            entries.push(...page.items);
            cursor = page.next;
          } while (cursor);
          return entries;
        });

      /**
       * Shows a web turn as it happens: each commit of the conversation becomes
       * the turn's parts, and the hub sends sockets only what changed. Thoughts
       * are timed here, as they stop growing. `latest` is the newest view.
       */
      const streamToWeb = (place: string, conversation: Conversation, turnId: string) =>
        Effect.gen(function* () {
          const started = new Map<number, number>();
          const timed = new Map<number, number>();
          const startedAt = Date.now();
          let latest: TurnView = { id: turnId, startedAt, parts: [] };
          yield* webLive.startTurn(place, latest);
          const watch = yield* call("watch", () =>
            conversation.watch(context, { min: LIVE_WINDOW_ENTRIES, max: 2 * LIVE_WINDOW_ENTRIES }),
          );
          watch.start(async (change) => {
            if (change.kind !== "value") return;
            const live = change.value.docs["pi.live"] as unknown as LiveState | undefined;
            const parts = timeThoughts(
              turnParts(change.value.entries, live),
              started,
              timed,
              Date.now(),
            );
            const retry = retryOf(live);
            latest = { id: turnId, startedAt, parts, ...(retry !== undefined && { retry }) };
            await run(webLive.updateTurn(place, latest));
          });
          return {
            latest: () => latest,
            /** Stops watching and closes every thought still open. */
            stop: call("stop watching", () => watch.stop()).pipe(
              Effect.map(() => timeThoughts(latest.parts, started, timed, Date.now())),
            ),
          };
        });

      const activityOf = (parts: TurnView["parts"]): Activity => {
        const thoughtMs = parts.reduce(
          (sum, part) => sum + (part._tag === "Thinking" ? (part.ms ?? 0) : 0),
          0,
        );
        return {
          steps: parts.flatMap((part) => (part._tag === "Step" ? [part.label] : [])),
          ...(thoughtMs > 0 && { thoughtMs }),
        };
      };

      const followUpText = Effect.gen(function* () {
        if ((yield* checkIns.place) === undefined) return "";
        const open = yield* followUps.open;
        return [
          "Check-ins are on.",
          open.length === 0 ? "No follow-up is open." : "Open follow-ups:",
          ...open.map((followUp) => `- ${describeFollowUp(followUp, settings.timezone)}`),
        ].join("\n");
      });

      const logTranscript = Effect.fnUntraced(function* (
        place: string,
        entries: readonly EntryRecord[],
      ) {
        // The user never saw what a check-in read, so memory keeps only what it told them.
        const unattended = isCheckInPlace(place);
        const hidesSilentNotes = !isWebPlace(place) && onlyAutomationsWrote(entries);
        const told = unattended && (yield* outbox.take(place)) > 0;
        const said = (text: string) =>
          unattended && !told
            ? Effect.void
            : isWebPlace(place)
              ? state.say(place, "agent", text).pipe(Effect.andThen(memory.append("agent", text)))
              : memory.append("agent", text);
        for (const entry of entries) {
          const message = entry.model?.[0];
          if (entry.kind === "pi.assistant" && message?.role === "assistant") {
            yield* usage.record(unattended ? "check-in" : "turn", main.id, message.usage);
            let reply = "";
            const flush = Effect.suspend(() => {
              const text = reply.trim();
              reply = "";
              return text === "" || (hidesSilentNotes && isSilentNote(text))
                ? Effect.void
                : said(text);
            });
            for (const block of message.content) {
              if (block.type === "text") reply += unattended ? "" : block.text;
              else if (block.type === "toolCall" && block.name === "send_to_user") {
                yield* flush;
                const sentToUserCountsAsReply = Array.isArray(block.arguments.messages)
                  ? block.arguments.messages.filter((m): m is string => typeof m === "string")
                  : [];
                for (const text of sentToUserCountsAsReply) {
                  yield* said(text.trim());
                }
              } else if (block.type === "toolCall" && !unattended) {
                yield* flush;
                yield* memory.append("tool", `${block.name} ${JSON.stringify(block.arguments)}`);
              }
            }
            yield* flush;
          } else if (
            entry.kind === "pi.tool-result" &&
            message?.role === "toolResult" &&
            (!unattended || (told && message.toolName === "send_to_user")) &&
            // What it said is logged from the call; its result matters only when some did not arrive.
            (message.toolName !== "send_to_user" ||
              message.isError ||
              isFailureText(textOf(message)))
          ) {
            yield* memory.append("echo", clipToolOutput(textOf(message)));
          }
        }
      });

      const begin = Effect.fn("Agent.begin")(function* (incoming: Incoming) {
        const said = taggedWithPlace(incoming);
        const running = yield* state.turn(incoming.chatId);
        if (running) {
          const conversation = yield* conversationOf(running);
          yield* memory.append("user", said);
          if (isWebPlace(incoming.chatId)) yield* state.say(incoming.chatId, "user", incoming.text);
          const submission = yield* call("submit", () =>
            conversation.submit(
              {
                type: "input",
                content: said,
                whenBusy: JOIN_RUNNING_TURN,
                requestId: incoming.requestId,
              },
              context,
            ),
          );
          yield* state.putTurn({
            ...running,
            submissions: [...running.submissions, submission.id],
          });
          return "folded" as const;
        }

        const matchesIntents = (incoming.source ?? "user") === "user";
        const woke = matchesIntents
          ? yield* intents.match(incoming.text, yield* DateTime.nowAsDate)
          : [];
        // A web thread's turn sees only that thread, and memory only when it searches.
        const isolated = isWebPlace(incoming.chatId);
        const unattended = isCheckInPlace(incoming.chatId);
        // What changes each turn goes last, so the provider caches the stable prefix.
        const turnContext = [
          describeProfile(yield* profileOrEmpty),
          unattended ? "" : skillCatalogue(yield* skills.index, yield* globalSkillsOrNone),
          yield* followUpText,
          isolated ? WEB_THREAD_NOTE : "",
          intentText(woke),
          `Now: ${yield* now}`,
        ]
          .filter((part) => part !== "")
          .join("\n\n");
        let turnText: string;
        if (isolated) {
          const earlier = threadText(yield* state.thread(incoming.chatId));
          yield* state.say(incoming.chatId, "user", incoming.text);
          yield* memory.append("user", said);
          turnText = [earlier, turnContext, said].filter((part) => part !== "").join("\n\n");
        } else if (unattended) {
          turnText = [(yield* memory.renderView).text, turnContext, said].join("\n\n");
        } else {
          turnText = (yield* memory.beginTurn(said, { context: turnContext })).text;
        }
        const conversation = yield* call("createConversation", () =>
          harness.createConversation(
            {
              ownership: { kind: "ownerless" },
              agent: {
                model: { provider: main.provider, modelId: main.id },
                thinkingLevel: thinkingFor(incoming.text),
                ...(isolated && { modelTools: durable.webModelTools }),
              },
            },
            context,
          ),
        );
        turnInputs.set(conversation.id, turnText);
        const pendingTurn: PendingTurn = {
          chatId: incoming.chatId,
          conversationId: conversation.id,
          requestId: incoming.requestId,
          text: said,
          submissions: [],
          logged: false,
        };
        yield* state.putTurn(pendingTurn);
        const submission = yield* call("submit", () =>
          conversation.submit(
            { type: "input", content: said, requestId: incoming.requestId },
            context,
          ),
        );
        yield* state.putTurn({
          ...pendingTurn,
          submissions: [submission.id],
        });
        return "started" as const;
      });

      const finish = Effect.fn("Agent.finish")(function* (chatId: string) {
        const first = yield* state.turn(chatId);
        if (!first)
          return yield* new DurableError({ operation: "finish", cause: `no turn for ${chatId}` });
        const conversation = yield* conversationOf(first);

        const primary = yield* call("submit", () =>
          conversation.submit(
            { type: "input", content: first.text, requestId: first.requestId },
            context,
          ),
        );
        if (!first.submissions.includes(primary.id)) {
          yield* state.putTurn({
            ...first,
            submissions: [primary.id, ...first.submissions],
          });
        }

        const turnId = String(first.conversationId);
        const live = isWebPlace(chatId)
          ? yield* streamToWeb(chatId, conversation, turnId)
          : undefined;

        let waited = 0;
        let last:
          | Awaited<ReturnType<NonNullable<Awaited<ReturnType<typeof harness.submission>>>["wait"]>>
          | undefined;
        for (;;) {
          const turn = (yield* state.turn(chatId)) ?? first;
          const ids: readonly SubmissionId[] = turn.submissions;
          if (waited >= ids.length) break;
          for (const id of ids.slice(waited)) {
            const submission = yield* call("submission", () => harness.submission(id, context));
            if (submission) last = yield* call("wait", () => submission.wait(context));
          }
          waited = ids.length;
        }

        const shown = live === undefined ? undefined : yield* live.stop;

        const entries = yield* allEntriesOf(conversation);
        const turn = (yield* state.turn(chatId)) ?? first;

        let fallbackReply: string;
        if (last?.status === "done") {
          const answer = entries.find((entry) => entry.id === last.answer)?.model?.[0];
          fallbackReply = answer?.role === "assistant" ? textOf(answer).trim() : "";
        } else {
          fallbackReply = `I couldn't answer that (${last?.reason ?? "no answer"}).`;
        }

        const outcome: TurnOutcome =
          last?.status === "done" ? "done" : last?.reason === "aborted" ? "stopped" : "failed";
        let message: ChatMessage | undefined;
        if (!turn.logged) {
          if (shown !== undefined) {
            // The web showed the reply as it was written, so its one message is that text.
            const text = replyText(entries);
            const error =
              outcome === "done"
                ? undefined
                : outcome === "stopped"
                  ? "Stopped."
                  : `I couldn't finish that (${last?.reason ?? "no answer"}).`;
            if (text !== "" || error !== undefined)
              message = yield* webThreads.append(chatId, {
                role: "agent",
                text,
                at: Date.now(),
                turnId,
                activity: activityOf(shown),
                ...(error !== undefined && { error }),
              });
            if (text !== "")
              yield* webChat.touch(chatId, text).pipe(
                Effect.tapError((error) => Effect.logWarning("web thread preview", error)),
                Effect.ignore,
              );
          }
          yield* state.putTurn({ ...turn, logged: true });
          // Marked first: a recovery that runs `finish` again must not log the transcript again.
          // A log that fails halfway loses the rest of this turn from memory instead.
          yield* logTranscript(chatId, entries).pipe(
            Effect.catchCause((cause) =>
              Effect.logError("logging a turn's transcript failed", cause),
            ),
          );
        }
        if (shown !== undefined) yield* webLive.endTurn(chatId, turnId, outcome, message);
        turnInputs.delete(conversation.id);
        durable.turnImages.delete(conversation.id);
        yield* state.deleteTurn(chatId);
        if (isCheckInPlace(chatId) && outcome !== "done")
          return yield* new DurableError({
            operation: "check-in",
            cause: last?.reason ?? "no answer",
          });
        const sentToUser = (yield* outbox.take(chatId)) > 0;
        if (sentToUser || live !== undefined) return { text: "", post: false };
        const isNote =
          isCheckInPlace(chatId) || (isSilentNote(fallbackReply) && onlyAutomationsWrote(entries));
        return { text: fallbackReply, post: !isNote };
      });

      const stop = Effect.fn("Agent.stop")(function* (chatId: string) {
        const running = yield* state.turn(chatId);
        if (!running) return false;
        const conversation = yield* conversationOf(running);
        yield* call("abort", () => conversation.abort(context));
        return true;
      });

      const ask = Effect.fn("Agent.ask")(function* (question: string) {
        const view = yield* memory.renderView;
        const turnContext = [`Now: ${yield* now}`, describeProfile(yield* profileOrEmpty)]
          .filter((part) => part !== "")
          .join("\n\n");
        const messages: Message[] = [
          {
            role: "user",
            content: [
              {
                type: "text",
                text: `${view.text}\n\n${turnContext}\n\nAnother of the user's agents asks you a question. Answer from your memory only, and say so if you do not know.\n\n${question}`,
              },
            ],
            timestamp: Date.now(),
          },
        ];
        for (let step = 0; step < MAX_ASK_STEPS; step++) {
          const reply = yield* call("ask", () =>
            durable.models.completeSimple(
              main,
              { systemPrompt: memory.systemPrompt, messages, tools: askTools },
              { sessionId: "ask" },
            ),
          );
          yield* usage.record("ask", main.id, reply.usage);
          messages.push(reply);
          const calls = reply.content.flatMap((b) => (b.type === "toolCall" ? [b] : []));
          if (calls.length === 0) return textOf(reply).trim() || "(no answer)";
          for (const toolCall of calls) {
            const output =
              toolCall.name === "zoom" || toolCall.name === "date"
                ? yield* handlers.call(toolCall.name, toolCall.arguments, undefined)
                : `No tool ${toolCall.name} here.`;
            messages.push({
              role: "toolResult",
              toolCallId: toolCall.id,
              toolName: toolCall.name,
              content: [{ type: "text", text: output }],
              isError: false,
              timestamp: Date.now(),
            });
          }
        }
        return "(I could not settle on an answer in time.)";
      });

      const title = Effect.fn("Agent.title")(function* (chatId: string) {
        const lines = yield* state
          .thread(chatId)
          .pipe(Effect.orElseSucceed((): ReadonlyArray<ThreadLine> => []));
        const opening = lines
          .slice(0, 6)
          .map((line) => `${line.role}: ${line.text}`)
          .join("\n\n")
          .slice(0, 4_000);
        if (opening.trim() === "") return "";
        const reply = yield* call("title", () =>
          durable.models.completeSimple(
            summary,
            {
              systemPrompt:
                "You name conversations. Read the opening exchange and reply with a title only: short, 2 to 5 words in the conversation's language, no quotes, no ending punctuation.",
              messages: [
                {
                  role: "user",
                  content: [{ type: "text", text: opening }],
                  timestamp: Date.now(),
                },
              ],
              tools: [],
            },
            { sessionId: "title" },
          ),
        );
        yield* usage.record("title", summary.id, reply.usage).pipe(Effect.ignore);
        return textOf(reply)
          .replace(/\s+/g, " ")
          .replace(/^title:\s*/i, "")
          .replace(/^["'“”‘’`\s]+|["'“”‘’`\s]+$/g, "")
          .replace(/[.!?]+$/, "")
          .trim()
          .slice(0, 60);
      });

      return Agent.of({ begin, finish, stop, ask, title, pending: state.turns });
    }),
  );
}
