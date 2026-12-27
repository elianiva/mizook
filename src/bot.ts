import { createMemoryState } from "@chat-adapter/state-memory";
import { createTelegramAdapter } from "@chat-adapter/telegram";
import {
  Actions,
  Button,
  Card,
  CardText,
  Chat,
  type Message,
  type SlashCommandEvent,
  type Thread,
} from "chat";
import { clipToolOutput } from "@mizook/memory";
import { Cause, Context, Duration, Effect, Layer, Option, Redacted, Schedule } from "effect";
import { Agent, type AgentError } from "./agent.ts";
import { applyAgentAction } from "./agent-manage.ts";
import { Amp, decodeAmpRequest } from "./amp.ts";
import { chunk } from "./chunk.ts";
import { CheckIns } from "./check-ins.ts";
import { Settings } from "./config.ts";
import { TelegramError, type StateError } from "./errors.ts";
import { Outbox } from "./outbox.ts";
import { Approvals } from "./approvals.ts";
import { Media, mediaText } from "./media.ts";
import { Policies } from "./policies.ts";
import { Executor } from "./executor.ts";
import { Blobs } from "./blobs.ts";
import { Commands } from "./commands.ts";
import { COMMANDS } from "./command-list.ts";
import { WebChatClient } from "./chat/web-chat-client.ts";
import { WebLive } from "./chat/web-live.ts";
import { WebThreads } from "./chat/threads.ts";
import { ServerFrame } from "@mizook/chat-sync";
import type { WebTurnResult } from "./chat/types.ts";
import type { Attachment } from "@mizook/chat-sync";
import {
  Agents,
  checkInPlace,
  isCheckInPlace,
  isPlaceId,
  isWebPlace,
  postingPlace,
  Self,
  shortPlace,
} from "./host.ts";
import { Usage } from "./usage.ts";
import { State } from "./state.ts";

export const RECOVER_AFTER_MS = 30_000;
const BURST_QUIET_BEFORE_ANSWER_MS = 1_500;
const BURST_LONGEST_WAIT_MS = 8_000;
const DAY_MS = 24 * 3_600_000;
const TYPING_REFRESH = Duration.seconds(4);
const RECEIPT_REACTION = "👀";
const MAX_EXTRACTED_MEDIA_CHARS = 12_000;
const MAX_QUOTED_CHARS = 2_000;
const LAST_TALKED_PLACE_META_KEY = "place";

const COMMAND_NAMES: ReadonlySet<string> = new Set([...COMMANDS.map((c) => c.command), "start"]);

const GREETING = (name: string) =>
  `hey, ${name} here. I remember everything said to me, so no resets. what are we doing?`;

export class Bot extends Context.Service<
  Bot,
  {
    webhook(
      request: Request,
      waitUntil: (task: Promise<unknown>) => void,
    ): Effect.Effect<Response, TelegramError>;
    readonly recover: Effect.Effect<void, AgentError | TelegramError>;
    /** Lets the agent wake up on its own, when a check-in may start now. */
    readonly checkIn: Effect.Effect<void, StateError>;
    turn(
      place: string,
      text: string,
      requestId: string,
    ): Effect.Effect<string, AgentError | StateError | TelegramError>;
    beginWebTurn(
      place: string,
      text: string,
      requestId: string,
      where: string,
      first: boolean,
      attachments: ReadonlyArray<Attachment>,
    ): Effect.Effect<WebTurnResult, AgentError | StateError | TelegramError>;
    postTo(place: string, text: string): Effect.Effect<void, StateError | TelegramError>;
    approve(
      id: number,
      approved: boolean,
      always?: boolean,
    ): Effect.Effect<{ readonly resume: Effect.Effect<void> } | undefined, StateError>;
    readonly nextWake: Effect.Effect<number | undefined, AgentError | StateError>;
  }
>()("mizook/Bot") {
  static readonly layer = Layer.effect(
    Bot,
    Effect.gen(function* () {
      const settings = yield* Settings;
      const agent = yield* Agent;
      const state = yield* State;
      const commands = yield* Commands;
      const outbox = yield* Outbox;
      const approvals = yield* Approvals;
      const policies = yield* Policies;
      const executor = yield* Executor;
      const amp = yield* Amp;
      const media = yield* Media;
      const blobs = yield* Blobs;
      const usage = yield* Usage;
      const checkIns = yield* CheckIns;
      const self = yield* Self;
      const agents = yield* Agents;
      const webChat = yield* WebChatClient;
      const webLive = yield* WebLive;
      const webThreads = yield* WebThreads;
      const services = yield* Effect.context<never>();
      const run = Effect.runPromiseWith(services);

      const heldChats = new Map<string, number>();
      const isOrphanOfRestart = (chatId: string) => !heldChats.has(chatId);
      const holdChat = (chatId: string) =>
        Effect.acquireRelease(
          Effect.sync(() => void heldChats.set(chatId, (heldChats.get(chatId) ?? 0) + 1)),
          () =>
            Effect.sync(() => {
              const left = (heldChats.get(chatId) ?? 1) - 1;
              if (left > 0) heldChats.set(chatId, left);
              else heldChats.delete(chatId);
            }),
        );

      const burstsByChat = new Map<string, string[]>();

      const anyUserReachesHandler: string[] = [];
      const processState = createMemoryState();
      const foldIntoRunningTurn = "concurrent";
      const telegram = createTelegramAdapter({
        botToken: Redacted.value(settings.botToken),
        secretToken: Redacted.value(settings.webhookSecret),
        userName: settings.botUsername,
        mode: "webhook",
        allowedUserIds: anyUserReachesHandler,
      });
      const chat = new Chat({
        userName: settings.botUsername,
        adapters: { telegram },
        state: processState,
        concurrency: foldIntoRunningTurn,
        logger: "warn",
      });

      const connectAdapters = () => chat.initialize();

      const post = (threadId: string, text: string, format: "markdown" | "plain" = "markdown") =>
        Effect.tryPromise({
          try: async () => {
            await connectAdapters();
            const thread = chat.thread(threadId);
            for (const part of chunk(text))
              await thread.post(format === "plain" ? { raw: part } : { markdown: part });
          },
          catch: (cause) => new TelegramError({ operation: "post", cause }),
        });

      // An attachment is a note in the turn's text, so the agent sees what it
      // is and can open the stored file again later. Images are described and
      // audio is transcribed when Workers AI is available.
      const plainAttachmentNote = (file: {
        key: string;
        name: string;
        contentType: string;
        kind: string;
        size: number;
      }) =>
        `[attached ${file.kind}: ${file.name}, ${file.contentType}, ${file.size} bytes, key ${file.key}]`;

      const attachmentNote = (file: {
        key: string;
        name: string;
        contentType: string;
        kind: string;
        bytes: Uint8Array;
      }) =>
        Effect.gen(function* () {
          const note = plainAttachmentNote({ ...file, size: file.bytes.length });
          const text = yield* mediaText(media, file.key, file, MAX_EXTRACTED_MEDIA_CHARS);
          return text === undefined ? note : `${note}\n${text}`;
        });

      const plainStoredNote = ({ key, name, type, size }: Attachment) =>
        plainAttachmentNote({ key, name, contentType: type, kind: "image", size });

      const storedAttachmentNote = (attachment: Attachment) =>
        Effect.gen(function* () {
          const blob = yield* blobs
            .get(attachment.key)
            .pipe(
              Effect.catch((error) =>
                Effect.logWarning(`reading ${attachment.key} failed: ${error.message}`).pipe(
                  Effect.as(undefined),
                ),
              ),
            );
          if (blob === undefined) return `${plainStoredNote(attachment)} (missing)`;
          return yield* attachmentNote({
            key: attachment.key,
            name: attachment.name,
            contentType: attachment.type,
            kind: "image",
            bytes: blob.body,
          });
        });

      /** A message outside a turn's answer, such as an error, saved and shown at once. */
      const postToWeb = (place: string, text: string) =>
        webThreads.append(place, { role: "agent", text, at: Date.now() }).pipe(
          Effect.flatMap((message) =>
            webLive.broadcast(place, ServerFrame.cases.Message.make({ message })),
          ),
          Effect.tapError((error) => Effect.logError("web message failed", error)),
          Effect.ignore,
        );

      const deliver = (threadId: string, text: string): Effect.Effect<void, TelegramError> =>
        isWebPlace(threadId) ? postToWeb(threadId, text) : post(postingPlace(threadId), text);

      yield* outbox.attach(deliver);

      const keepTyping = (threadId: string) =>
        isWebPlace(threadId)
          ? Effect.void
          : Effect.tryPromise({
              try: async () => {
                await connectAdapters();
                await chat.thread(threadId).startTyping();
              },
              catch: (cause) => new TelegramError({ operation: "typing", cause }),
            }).pipe(
              Effect.ignore,
              Effect.repeat(Schedule.spaced(TYPING_REFRESH)),
              Effect.forkScoped,
            );

      const buttonIdNamingThisAgent = (verb: string, id: number) => `${verb}:${self.id}:${id}`;
      const postApprovalCards = (threadId: string) =>
        Effect.gen(function* () {
          if (isWebPlace(threadId))
            return yield* webLive.approvals(threadId, yield* approvals.shown(threadId));
          for (const a of yield* approvals.unposted(threadId)) {
            yield* Effect.tryPromise({
              try: async () => {
                await connectAdapters();
                await chat.thread(threadId).post({
                  card: Card({
                    title: "Approval needed",
                    children: [
                      CardText(a.summary),
                      Actions([
                        Button({
                          id: buttonIdNamingThisAgent("approve", a.id),
                          label: "Approve",
                          style: "primary",
                        }),
                        ...(a.match === ""
                          ? []
                          : [
                              Button({
                                id: buttonIdNamingThisAgent("always", a.id),
                                label: "Always allow",
                                style: "primary",
                              }),
                            ]),
                        Button({
                          id: buttonIdNamingThisAgent("deny", a.id),
                          label: "Deny",
                          style: "danger",
                        }),
                      ]),
                    ],
                  }),
                });
              },
              catch: (cause) => new TelegramError({ operation: "approval card", cause }),
            });
            yield* approvals.markPosted(a.id);
          }
        });

      const waitForAnswerAndPost = (place: string, typingStarted = false, renameFrom?: string) =>
        Effect.gen(function* () {
          if (!typingStarted) yield* keepTyping(place);
          const { text: reply, post: shouldPost } = yield* agent.finish(place);
          if (shouldPost && reply.trim() !== "") yield* deliver(place, reply);
          yield* postApprovalCards(place);
          if (isWebPlace(place)) {
            if (renameFrom !== undefined) {
              yield* agent.title(place).pipe(
                Effect.flatMap((title) =>
                  title === "" ? Effect.void : webChat.autoTitle(place, title, renameFrom),
                ),
                Effect.catchCause((cause) =>
                  Effect.logWarning("naming a web thread failed", cause),
                ),
              );
            }
          }
          return reply;
        }).pipe(Effect.scoped);

      const tellStrangerTheirId = (threadId: string, isDM: boolean, userId: string) =>
        isDM
          ? post(threadId, `You're not allowed to use this bot. Your Telegram id is ${userId}.`)
          : Effect.void;

      const reactWithReceipt = (threadId: string, messageId: string) =>
        Effect.tryPromise({
          try: () => telegram.addReaction(threadId, messageId, RECEIPT_REACTION),
          catch: (cause) => new TelegramError({ operation: "reaction", cause }),
        }).pipe(Effect.ignore);

      const joinBurst = (place: string, first: string) => {
        const messagesInRun = [first];
        burstsByChat.set(place, messagesInRun);
        const began = Date.now();
        let countAtLastCheck = 0;
        return Effect.whileLoop({
          while: () =>
            messagesInRun.length !== countAtLastCheck && Date.now() - began < BURST_LONGEST_WAIT_MS,
          body: () => {
            countAtLastCheck = messagesInRun.length;
            return Effect.sleep(Duration.millis(BURST_QUIET_BEFORE_ANSWER_MS));
          },
          step: () => {},
        }).pipe(
          Effect.ensuring(Effect.sync(() => void burstsByChat.delete(place))),
          Effect.map(() => messagesInRun.join("\n")),
        );
      };

      const quoteOf = (name: string | undefined, text: string) =>
        `[replying to ${name || "an earlier message"}: ${clipToolOutput(text, MAX_QUOTED_CHARS)}]`;

      const handleMessage = Effect.fn("Bot.message")(function* (thread: Thread, message: Message) {
        const userId = String(message.author.userId);
        if (message.author.isMe) return;
        if (!settings.allowedUserIds.has(userId)) {
          yield* tellStrangerTheirId(thread.id, thread.isDM, userId);
          return;
        }
        yield* reactWithReceipt(thread.id, message.id);
        const typed = message.text.trim();
        const notesOfFiles: string[] = [];
        for (const file of message.attachments) {
          const name = (file.name ?? `${file.type}-${message.id}`).replaceAll(/[^\w.-]/g, "_");
          const key = `inbox/${thread.id.replaceAll(/[^\w:-]/g, "_")}/${message.id}-${name}`;
          const contentType = file.mimeType ?? "application/octet-stream";
          // The model can also see a photo sent as an uncompressed file.
          const kind = contentType.startsWith("image/") ? "image" : file.type;
          const bytes = yield* Effect.tryPromise(async () => {
            const data = file.data ?? (await file.fetchData?.());
            if (data === undefined) return undefined;
            return new Uint8Array(data instanceof Blob ? await data.arrayBuffer() : data);
          }).pipe(
            Effect.tap((bytes) =>
              bytes === undefined ? Effect.void : blobs.put(key, bytes, { contentType }),
            ),
            Effect.catch((error) =>
              Effect.logWarning(`keeping ${key} failed`, error).pipe(Effect.as(undefined)),
            ),
          );
          notesOfFiles.push(
            bytes === undefined
              ? `${plainAttachmentNote({ key, name, contentType, kind, size: file.size ?? 0 })} (missing)`
              : yield* attachmentNote({ key, name, contentType, kind, bytes }),
          );
        }
        const replied = message.replyTo;
        const quotedSoAgentSeesWhatIsAnswered = replied
          ? quoteOf(
              replied.author.userName,
              replied.text.trim() || `${replied.attachments.length} attachment(s)`,
            )
          : "";
        const joined = [quotedSoAgentSeesWhatIsAnswered, typed, ...notesOfFiles]
          .filter((part) => part !== "")
          .join("\n");
        if (joined === "") return;
        if (joined === "/start") {
          yield* post(thread.id, GREETING(self.name));
          return;
        }
        const commandReplyWithoutModel = yield* commands.run(thread.id, joined);
        if (commandReplyWithoutModel !== undefined) {
          // As Markdown, a line that starts with "#1" would turn into a heading.
          yield* post(thread.id, commandReplyWithoutModel, "plain");
          return;
        }
        yield* converse(thread.id, joined, message.id);
      }, Effect.scoped);

      /** Why no turn may start now, or undefined while the last day's spend stays under the budget. */
      const budgetRefusal = Effect.gen(function* () {
        if (!(settings.budgetDaily > 0)) return undefined;
        const spent = yield* usage.spentSince(Date.now() - DAY_MS);
        return spent >= settings.budgetDaily
          ? `Daily budget reached (${spent.toFixed(2)} of ${settings.budgetDaily}). Raise it with /budget.`
          : undefined;
      });

      const converse = Effect.fn("Bot.converse")(function* (
        place: string,
        said: string,
        messageId: string,
      ) {
        const isTelegramRedelivery = !(yield* state.firstSeen(`${place}:${messageId}`));
        if (isTelegramRedelivery) return;
        yield* state.setMeta(LAST_TALKED_PLACE_META_KEY, place);
        yield* checkIns.heard;
        let text = said;
        const runStillBeingTyped = burstsByChat.get(place);
        if (runStillBeingTyped) {
          runStillBeingTyped.push(text);
          return;
        }
        const turnIsRunningSoMessageFoldsIntoIt = yield* state.turn(place);
        if (!turnIsRunningSoMessageFoldsIntoIt) {
          text = yield* joinBurst(place, text);
        }
        const overBudget = yield* budgetRefusal;
        if (overBudget !== undefined) {
          yield* post(place, overBudget);
          return;
        }
        yield* holdChat(place);
        yield* keepTyping(place);
        const started = yield* agent.begin({
          chatId: place,
          text,
          where: yield* agents.placeLabel(place),
          requestId: `${place}:${messageId}`,
        });
        if (started === "folded") return;
        yield* waitForAnswerAndPost(place, true);
      }, Effect.scoped);

      const resolvePlace = (place: string) =>
        Effect.gen(function* () {
          if (isPlaceId(place)) return place;
          const last = yield* state.meta(LAST_TALKED_PLACE_META_KEY);
          if (place === "") {
            if (last) return last;
            return yield* new TelegramError({
              operation: "place",
              cause: "nobody has talked to this agent yet",
            });
          }
          // Automations made before the tool checked places may hold a label, such as "group".
          for (const known of [yield* checkIns.place, last]) {
            if (known === undefined) continue;
            if (place === shortPlace(known) || place === (yield* agents.placeLabel(known)))
              return known;
          }
          return yield* new TelegramError({
            operation: "place",
            cause: `"${place}" names no place this agent knows`,
          });
        });

      const startTurn = (
        text: string,
        requestId: string,
        source: "scheduled" | "approval",
        place: string,
      ) =>
        Effect.gen(function* () {
          const chatId = yield* resolvePlace(place);
          return yield* Effect.scoped(
            Effect.gen(function* () {
              yield* holdChat(chatId);
              const started = yield* agent.begin({ chatId, text, requestId, source });
              if (started === "folded") return "(folded into the turn already running there)";
              return yield* waitForAnswerAndPost(chatId);
            }),
          );
        });

      const beginWebTurn = (
        place: string,
        text: string,
        requestId: string,
        where: string,
        first: boolean,
        attachments: ReadonlyArray<Attachment>,
      ): Effect.Effect<WebTurnResult, AgentError | StateError | TelegramError> =>
        Effect.gen(function* () {
          const overBudget = yield* budgetRefusal;
          if (overBudget !== undefined) return { ok: false as const, reason: overBudget };
          // Describing four images can take a few seconds. The note keeps the
          // key either way, so `files.read` can describe one later.
          const attachmentNotes = yield* Effect.forEach(attachments, storedAttachmentNote, {
            concurrency: 2,
          }).pipe(
            Effect.timeoutOrElse({
              duration: Duration.seconds(10),
              orElse: () => Effect.succeed(attachments.map(plainStoredNote)),
            }),
          );
          const said = [...attachmentNotes, text.trim()].filter((part) => part !== "").join("\n");
          // The source rolls back a send that outlasts its turn, but not this call, and the
          // browser then sends the same request again. The first copy already reached the agent.
          if (!(yield* state.firstSeen(`${place}:${requestId}`))) {
            const pending = yield* agent.pending;
            return {
              ok: true as const,
              folded: true,
              running: pending.some((turn) => turn.chatId === place),
            };
          }
          yield* checkIns.heard;
          const started = yield* agent.begin({
            chatId: place,
            text: said,
            where,
            requestId: `${place}:${requestId}`,
          });
          if (started === "folded") return { ok: true as const, folded: true, running: true };
          yield* Effect.forkDetach(
            Effect.scoped(
              Effect.andThen(
                holdChat(place),
                waitForAnswerAndPost(place, false, first ? where : undefined),
              ),
            ).pipe(
              Effect.catchCause((cause) =>
                Effect.logError("web turn failed", cause).pipe(
                  Effect.andThen(
                    deliver(
                      place,
                      "Something went wrong on my side. I'll try to finish that.",
                    ).pipe(Effect.ignore),
                  ),
                  Effect.andThen(
                    Effect.flatMap(webLive.turn(place), (live) =>
                      live === undefined
                        ? Effect.void
                        : webLive.endTurn(place, live.view.id, "failed", undefined),
                    ),
                  ),
                ),
              ),
            ),
          );
          return { ok: true as const, folded: false, running: true };
        });

      const nextWake = Effect.flatMap(agent.pending, (pending) =>
        pending.length > 0 ? Effect.sync(() => Date.now() + RECOVER_AFTER_MS) : checkIns.nextWake,
      );

      const failCheckIn = (cause: Cause.Cause<unknown>) =>
        Effect.logError("check-in failed", cause).pipe(
          Effect.andThen(checkIns.end("failed", String(Cause.squash(cause)))),
        );

      /** Waits for a check-in's turn. Its text is a note for the log, so nothing is posted here. */
      const endCheckIn = (place: string) =>
        agent.finish(place).pipe(
          Effect.flatMap(({ text }) => checkIns.end("quiet", text)),
          Effect.catchCause(failCheckIn),
        );

      const checkIn = Effect.gen(function* () {
        const started = yield* checkIns.begin;
        if (started === undefined) return;
        const place = checkInPlace(started.place);
        yield* Effect.gen(function* () {
          yield* holdChat(place);
          const overBudget = yield* budgetRefusal;
          if (overBudget !== undefined) return yield* checkIns.end("failed", overBudget);
          yield* agent.begin({
            chatId: place,
            text: started.prompt,
            requestId: `check-in:${started.id}`,
            source: "scheduled",
          });
          yield* endCheckIn(place);
        }).pipe(Effect.scoped, Effect.catchCause(failCheckIn));
      });

      const runApproved = (action: string) =>
        Option.match(decodeAmpRequest(action), {
          onNone: () => applyAgentAction(agents, action),
          onSome: (request) =>
            amp
              .run(request)
              .pipe(Effect.catch((error) => Effect.succeed(`It failed: ${error.message}`))),
        });

      const approve = (id: number, approved: boolean, always = false) =>
        Effect.gen(function* () {
          const taken = yield* approvals.take(id);
          if (!taken) return undefined;
          if (always && taken.match !== "")
            yield* policies
              .add(taken.match, "allow")
              .pipe(
                Effect.catchTag("InvalidInput", (refused) =>
                  Effect.logWarning(`no standing policy for this approval: ${refused.reason}`),
                ),
              );
          const resume = Effect.gen(function* () {
            const weRunItOurselves = taken.action !== "";
            if (weRunItOurselves) {
              const result = approved ? yield* runApproved(taken.action) : "Nothing was changed.";
              yield* startTurn(
                approved
                  ? `[approval] The user approved. ${result}`
                  : `[approval] The user denied it. Do not try again or work around it. ${result}`,
                `approval:${id}`,
                "approval",
                taken.place,
              );
              return;
            }
            const result = yield* executor
              .call("resume", {
                executionId: taken.executionId,
                action: approved ? "accept" : "decline",
              })
              .pipe(Effect.catch((error) => Effect.succeed(`Error: ${error.message}`)));
            yield* startTurn(
              approved
                ? `[approval] The user approved. Executor's result:\n${clipToolOutput(result)}`
                : `[approval] The user denied it. Do not try again or work around it. Executor said:\n${clipToolOutput(result, MAX_QUOTED_CHARS)}`,
              `approval:${id}`,
              "approval",
              taken.place,
            );
          }).pipe(
            Effect.asVoid,
            Effect.catchCause((cause) => Effect.logError("approval failed", cause)),
          );
          return { resume };
        });

      const answer = (actionId: string, userId: string, threadId: string) =>
        Effect.gen(function* () {
          if (!settings.allowedUserIds.has(userId)) return;
          const [verb, agentId, rawId] = actionId.split(":");
          const approved = verb === "approve" || verb === "always";
          const always = verb === "always";
          if ((!approved && verb !== "deny") || rawId === undefined) return;
          const strayPressForAnotherAgent = agentId !== self.id;
          if (strayPressForAnotherAgent) return;
          const pending = yield* approve(Number(rawId), approved, always);
          if (!pending) {
            yield* post(threadId, "That question expired or was already answered.");
            return;
          }
          yield* pending.resume;
        });

      chat.onAction((event) =>
        run(
          answer(event.actionId, String(event.user.userId), event.threadId).pipe(
            Effect.catchCause((cause) => Effect.logError("approval failed", cause)),
          ),
        ),
      );

      const onSlashCommand = (event: SlashCommandEvent) =>
        run(
          Effect.gen(function* () {
            const threadId = event.channel.id;
            const userId = String(event.user.userId);
            if (!settings.allowedUserIds.has(userId)) {
              yield* tellStrangerTheirId(threadId, event.channel.isDM, userId);
              return;
            }
            const name = event.command.replace(/^\//, "").replace(/@.*$/, "").toLowerCase();
            const talksToThisAgentForOneMessage = name === self.slug && !COMMAND_NAMES.has(name);
            if (talksToThisAgentForOneMessage) {
              yield* invokeBySlug(threadId, event);
              return;
            }
            const reply =
              name === "start"
                ? GREETING(self.name)
                : yield* commands.run(threadId, `/${name} ${event.text}`.trim());
            yield* post(threadId, reply ?? "That is not a command. Try /help.", "plain");
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.logError("command failed", cause).pipe(
                Effect.andThen(
                  post(event.channel.id, "That command failed on my side.").pipe(Effect.ignore),
                ),
              ),
            ),
          ),
        );
      chat.onSlashCommand(onSlashCommand);

      const invokeBySlug = (place: string, event: SlashCommandEvent) =>
        Effect.gen(function* () {
          const raw = event.raw as {
            message_id?: number;
            reply_to_message?: { text?: string; caption?: string; from?: { username?: string } };
          };
          const messageId = String(raw.message_id ?? Date.now());
          yield* reactWithReceipt(place, messageId);
          const replied = raw.reply_to_message;
          const repliedText = (replied?.text ?? replied?.caption ?? "").trim();
          const quoted = repliedText === "" ? "" : quoteOf(replied?.from?.username, repliedText);
          const said = [quoted, event.text.trim()].filter((part) => part !== "").join("\n");
          if (said === "") {
            yield* post(place, `Say something after /${self.slug}, or use it as a reply.`);
            return;
          }
          yield* converse(place, said, messageId);
        });

      const onMessage = (thread: Thread, message: Message) =>
        run(
          handleMessage(thread, message).pipe(
            Effect.catchCause((cause) =>
              Effect.logError("message handling failed", cause).pipe(
                Effect.andThen(
                  post(thread.id, "Something went wrong on my side. I'll try to finish that.").pipe(
                    Effect.ignore,
                  ),
                ),
              ),
            ),
          ),
        );

      chat.onDirectMessage(onMessage);
      chat.onNewMention(onMessage);
      const onPlainGroupTopicMessage = onMessage;
      chat.onNewMessage(onPlainGroupTopicMessage);

      return Bot.of({
        approve,
        nextWake,
        turn: (place, text, requestId) => startTurn(text, requestId, "scheduled", place),
        beginWebTurn,
        checkIn,
        postTo: (place, text) =>
          Effect.flatMap(resolvePlace(place), (target) => deliver(target, text)),
        webhook: (request, waitUntil) =>
          Effect.tryPromise({
            try: () => chat.webhooks.telegram(request, { waitUntil }),
            catch: (cause) => new TelegramError({ operation: "webhook", cause }),
          }),

        recover: Effect.gen(function* () {
          const turns = yield* agent.pending;
          for (const turn of turns) {
            if (!isOrphanOfRestart(turn.chatId)) continue;
            yield* Effect.scoped(
              Effect.andThen(
                holdChat(turn.chatId),
                isCheckInPlace(turn.chatId)
                  ? endCheckIn(turn.chatId)
                  : waitForAnswerAndPost(turn.chatId),
              ),
            ).pipe(
              Effect.catchCause((cause) =>
                Effect.logError(`recovering the turn of ${turn.chatId} failed`, cause),
              ),
            );
          }
        }),
      });
    }),
  );
}
