import { AsyncData, Command, Subscription, Update } from "foldkit";
import { focus, scrollIntoViewAfterPaint, streamFromKeyBindings } from "foldkit/dom";
import { File as FileSchema } from "foldkit/file";
import { load, pushUrl, UrlRequest } from "foldkit/navigation";
import { toString as urlToString, type Url } from "foldkit/url";
import {
  Array,
  Data,
  Duration,
  Effect,
  Equal,
  Option,
  Predicate,
  Schedule,
  Schema,
  Stream,
} from "effect";
import {
  Dialog,
  Drawer,
  Input,
  Select,
  Textarea,
  syncUiState,
  specOf,
  Message as UiMessage,
  type UiRegistry,
} from "@mizook/ui";
import {
  Attachment,
  ClientFrame,
  MAX_ATTACHMENTS,
  MAX_ATTACHMENT_BYTES,
  ServerFrame,
  WebChat,
  applyFrame,
  emptyThreadLive,
  isBusy,
  sendLocally,
  type ChatState,
  type ThreadLive,
  type ThreadSummary,
} from "@mizook/chat-sync";
import { swipeDrawer } from "@mizook/ui/swipe";
import { Confirmation, arm, isArmed } from "@mizook/ui/confirmation";

import { ChatSync } from "./sync.ts";
import { kit } from "./kit.ts";
import { Message } from "./message.ts";
import { Model, PendingImage } from "./model.ts";
import { liveThread, sendFrame } from "./live.ts";
import { AppRoute, routeHref, routeThread, urlToAppRoute } from "./route.ts";

const NavigateInternal = Command.define("NavigateInternal", {
  args: { url: Schema.String },
  messages: [Message.CompletedNavigation],
  execute: ({ url }) => pushUrl(url).pipe(Effect.as(Message.CompletedNavigation())),
});

const LoadExternal = Command.define("LoadExternal", {
  args: { href: Schema.String },
  messages: [Message.CompletedNavigation],
  execute: ({ href }) => load(href).pipe(Effect.as(Message.CompletedNavigation())),
});

const describe = (error: unknown): string => {
  if (error instanceof Error && error.message !== "") return error.message;
  if (typeof error === "object" && error !== null) {
    if ("reason" in error && typeof error.reason === "string" && error.reason !== "")
      return error.reason;
    if ("message" in error && typeof error.message === "string" && error.message !== "")
      return error.message;
  }
  return "Something went wrong on my side.";
};

/** One frame on the open thread's socket. A send that cannot go waits in the outbox. */
const SendFrame = Command.define("SendFrame", {
  args: { threadId: Schema.String, frame: ClientFrame },
  messages: [Message.SentFrame],
  execute: ({ threadId, frame }) => sendFrame(threadId, frame).pipe(Effect.as(Message.SentFrame())),
});

const CreateThread = Command.define("CreateThread", {
  args: { id: Schema.String, agent: Schema.String },
  messages: [Message.Created, Message.FailedCreate],
  execute: ({ id, agent }) =>
    Effect.gen(function* () {
      const sync = yield* ChatSync;
      const command = yield* sync.submit(WebChat.actions.create, { id, agent });
      yield* command.awaitResult;
      return Message.Created();
    }).pipe(
      Effect.catch((error) => Effect.succeed(Message.FailedCreate({ reason: describe(error) }))),
    ),
});

const IMAGE_TYPE = /^image\/(?:png|jpe?g|webp|gif|avif)$/;

const UPLOAD_FAILED = "Could not upload that image.";

class UploadFailed extends Data.TaggedError("UploadFailed")<{ readonly reason: string }> {}

/** What the server answers when it refuses an image. */
const decodeRefusal = Schema.decodeUnknownOption(Schema.Struct({ reason: Schema.String }));

const UploadImage = Command.define("UploadImage", {
  args: { id: Schema.String, file: FileSchema },
  messages: [Message.UploadedImage, Message.FailedImage],
  execute: ({ id, file }) =>
    Effect.gen(function* () {
      const response = yield* Effect.tryPromise({
        try: () =>
          fetch("/c/upload", {
            method: "POST",
            headers: {
              "content-type": file.type || "application/octet-stream",
              "x-mizook-name": encodeURIComponent(file.name),
            },
            body: file,
          }),
        catch: () => new UploadFailed({ reason: UPLOAD_FAILED }),
      });
      const body: unknown = yield* Effect.tryPromise(() => response.json()).pipe(
        Effect.orElseSucceed(() => null),
      );
      if (!response.ok) {
        return yield* new UploadFailed({
          reason: Option.match(decodeRefusal(body), {
            onNone: () => UPLOAD_FAILED,
            onSome: ({ reason }) => reason,
          }),
        });
      }
      const attachment = yield* Schema.decodeUnknownEffect(Attachment)(body);
      return Message.UploadedImage({ id, attachment });
    }).pipe(
      Effect.catch((error) => Effect.succeed(Message.FailedImage({ id, reason: describe(error) }))),
    ),
});

const RenameThread = Command.define("RenameThread", {
  args: { threadId: Schema.String, title: Schema.String },
  messages: [Message.Renamed, Message.FailedRename],
  execute: ({ threadId, title }) =>
    Effect.gen(function* () {
      const sync = yield* ChatSync;
      const command = yield* sync.submit(WebChat.actions.rename, { threadId, title });
      const result = yield* command.awaitResult;
      return Message.Renamed({ thread: result.thread });
    }).pipe(
      Effect.catch((error) => Effect.succeed(Message.FailedRename({ reason: describe(error) }))),
    ),
});

const ArchiveThread = Command.define("ArchiveThread", {
  args: { id: Schema.String },
  messages: [Message.Archived, Message.FailedArchive],
  execute: ({ id }) =>
    Effect.gen(function* () {
      const sync = yield* ChatSync;
      const command = yield* sync.submit(WebChat.actions.archive, { threadId: id });
      yield* command.awaitResult;
      return Message.Archived({ id });
    }).pipe(
      Effect.catch((error) => Effect.succeed(Message.FailedArchive({ reason: describe(error) }))),
    ),
});

const RefreshAll = Command.define("RefreshAll", {
  messages: [Message.Refreshed, Message.FailedRefresh],
  execute: Effect.gen(function* () {
    const sync = yield* ChatSync;
    const command = yield* sync.submit(WebChat.actions.refresh, {});
    yield* command.awaitResult;
    return Message.Refreshed();
  }).pipe(
    Effect.catch((error) => Effect.succeed(Message.FailedRefresh({ reason: describe(error) }))),
  ),
});

const Recover = Command.define("Recover", {
  messages: [Message.Recovered, Message.FailedRecover],
  execute: Effect.gen(function* () {
    const sync = yield* ChatSync;
    yield* sync.recover;
    return Message.Recovered();
  }).pipe(
    Effect.catch((error) => Effect.succeed(Message.FailedRecover({ reason: describe(error) }))),
  ),
});

const ScrollToBottom = Command.define("ScrollToBottom", {
  messages: [Message.CompletedScroll],
  // The newest message sits at the bottom, like a chat, with no empty runway.
  execute: scrollIntoViewAfterPaint("#messages-end", { block: "end" }).pipe(
    Effect.as(Message.CompletedScroll()),
    Effect.catchCause(() => Effect.succeed(Message.CompletedScroll())),
  ),
});

const COMPOSER = 'textarea[aria-label="Message"]';

/**
 * Puts the caret in the composer. A touch screen would raise its keyboard for
 * focus the user did not ask for, so `always` is for the moments they did:
 * they just sent or pressed the shortcut.
 */
const FocusComposer = Command.define("FocusComposer", {
  args: { always: Schema.Boolean },
  messages: [Message.CompletedFocus],
  execute: ({ always }) =>
    Effect.suspend(() =>
      always || window.matchMedia("(hover: hover) and (pointer: fine)").matches
        ? focus(COMPOSER)
        : Effect.void,
    ).pipe(
      Effect.as(Message.CompletedFocus()),
      Effect.orElseSucceed(() => Message.CompletedFocus()),
    ),
});

const BlurComposer = Command.define("BlurComposer", {
  messages: [Message.CompletedFocus],
  execute: Effect.sync(() => {
    const composer = document.querySelector(COMPOSER);
    if (composer instanceof HTMLElement) composer.blur();
    return Message.CompletedFocus();
  }),
});

/** After a send: a touch screen drops its keyboard, a desktop keeps typing. */
const settleComposer = (model: Model) =>
  model.touch ? BlurComposer() : FocusComposer({ always: true });

const COPIED_FOR = Duration.millis(1600);
const TOAST_FOR = Duration.seconds(3);

const ExpireCopied = Command.define("ExpireCopied", {
  args: { id: Schema.Finite, count: Schema.Finite },
  messages: [Message.ExpiredCopied],
  execute: ({ id, count }) =>
    Effect.sleep(COPIED_FOR).pipe(Effect.as(Message.ExpiredCopied({ id, count }))),
});

const ExpireToast = Command.define("ExpireToast", {
  args: { text: Schema.String },
  messages: [Message.ExpiredToast],
  execute: ({ text }) => Effect.sleep(TOAST_FOR).pipe(Effect.as(Message.ExpiredToast({ text }))),
});

const CopyText = Command.define("CopyText", {
  args: { id: Schema.Finite, text: Schema.String },
  messages: [Message.Copied, Message.FailedCopy],
  execute: ({ id, text }) =>
    Effect.tryPromise(() => navigator.clipboard.writeText(text)).pipe(
      Effect.as(Message.Copied({ id })),
      Effect.orElseSucceed(() => Message.FailedCopy()),
    ),
});

const uiCommands = (commands: ReadonlyArray<ReturnType<typeof syncUiState>>) =>
  Command.mapMessages(commands, (message) => Message.GotUiMessage({ message }));

const uiChange = (
  model: Model,
  component: string,
  key: string,
  snapshot: Record<string, unknown>,
) => {
  const result = kit.update(
    model.ui,
    UiMessage.ChangedUiState({ component, key, snapshot, reason: "app" }),
  );
  return { ui: result.model, commands: uiCommands(result.commands) };
};

const clearComposer = (model: Model) => uiChange(model, "textarea", "composer", { value: "" });

const forgetImage = (image: PendingImage): void => {
  if (image.preview.startsWith("blob:")) URL.revokeObjectURL(image.preview);
};

/** Drops the composer's images and the preview URLs only they hold. */
const clearAttachments = (model: Model): Model => {
  for (const image of model.attachments) forgetImage(image);
  return { ...model, attachments: [], dragging: false };
};

/**
 * Queues images the user pasted, dropped or picked. Each upload starts at once,
 * so Send only has to wait for the last one to land.
 */
const addImages = (model: Model, files: ReadonlyArray<File>) => {
  const images = files.filter((file) => IMAGE_TYPE.test(file.type));
  const sized = images.filter((file) => file.size > 0 && file.size <= MAX_ATTACHMENT_BYTES);
  const room = Math.max(MAX_ATTACHMENTS - model.attachments.length, 0);
  const taken = sized.slice(0, room).map((file) => ({
    file,
    image: {
      id: crypto.randomUUID(),
      name: file.name === "" ? "image" : file.name,
      preview: URL.createObjectURL(file),
      file: Option.some(file),
      uploaded: Option.none(),
    } satisfies PendingImage,
  }));
  const notice =
    images.length < files.length
      ? "Only PNG, JPEG, WebP, GIF or AVIF images work."
      : sized.length < images.length
        ? "Images must be under 10 MB."
        : sized.length > taken.length
          ? `Up to ${MAX_ATTACHMENTS} images at a time.`
          : undefined;
  return {
    model: {
      ...model,
      attachments: [...model.attachments, ...taken.map(({ image }) => image)],
      dragging: false,
      ...(notice === undefined ? {} : { notice: Option.some(notice) }),
    },
    commands: taken.map(({ file, image }) => UploadImage({ id: image.id, file })),
  };
};

/** Images on the clipboard. A paste of text stays with the browser. */
const pastedImages = (event: ClipboardEvent): ReadonlyArray<File> => {
  const items = Array.fromIterable(event.clipboardData?.items ?? []);
  const fromItems = items.flatMap((item) => {
    if (item.kind !== "file") return [];
    const file = item.getAsFile();
    return file === null ? [] : [file];
  });
  const files =
    fromItems.length > 0 ? fromItems : Array.fromIterable(event.clipboardData?.files ?? []);
  return files.filter((file) => IMAGE_TYPE.test(file.type));
};

const setAgent = (
  model: Model,
  items: ReadonlyArray<{ value: string; label: string }>,
  value: string,
) => {
  const next = Select.init({ key: "agent", items, value });
  const command = syncUiState({ specs: [specOf(Select.component, next)] });
  return {
    ui: { ...model.ui, agent: next },
    commands: uiCommands([command]),
  };
};

const setDrawer = (model: Model, open: boolean) => uiChange(model, "drawer", "drawer", { open });

const openRename = (model: Model, threadId: string, title: string) => {
  const opened = kit.update(
    model.ui,
    UiMessage.ChangedUiState({
      component: "dialog",
      key: "rename",
      snapshot: { open: true },
      reason: "open",
    }),
  );
  const filled = kit.update(
    opened.model,
    UiMessage.ChangedUiState({
      component: "input",
      key: "rename-input",
      snapshot: { value: title },
      reason: "open",
    }),
  );
  return {
    ui: filled.model,
    renameThreadId: Option.some(threadId),
    commands: [...uiCommands(opened.commands), ...uiCommands(filled.commands)],
  };
};

const closeRename = (model: Model) => {
  const closed = uiChange(model, "dialog", "rename", { open: false });
  return {
    ui: closed.ui,
    renameThreadId: Option.none<string>(),
    commands: closed.commands,
  };
};

const activeThread = (model: Model): Option.Option<string> => routeThread(model.route);

const defaultAgent = (model: Model): string =>
  Option.match(AsyncData.getData(model.bootstrap), {
    onNone: () => "",
    onSome: (data) => model.ui.agent.value || data.defaultAgent.slug,
  });

/** The home view of the chat. Archived threads stay out of the sidebar. */
const bootstrapOf = (chat: ChatState): ChatState => ({
  agents: chat.agents,
  threads: chat.threads.filter((thread) => !thread.archived),
  defaultAgent: chat.defaultAgent,
});

export const activeSummary = (model: Model): Option.Option<ThreadSummary> =>
  Option.flatMap(activeThread(model), (threadId) =>
    Option.flatMap(model.chat, (chat) =>
      Option.fromNullishOr(chat.threads.find((thread) => thread.id === threadId)),
    ),
  );

/**
 * Points `live` at the open thread. A thread keeps its live state while it
 * stays open; another starts empty and fills from its agent's snapshot.
 */
const ensureLive = (model: Model): Model => {
  const active = activeThread(model);
  if (Option.isNone(active)) return { ...model, live: Option.none(), liveAgent: "" };
  const threadId = active.value;
  const same = Option.exists(model.live, (live) => live.threadId === threadId);
  const agent = Option.match(activeSummary(model), {
    onNone: () => (same ? model.liveAgent : ""),
    onSome: (thread) => thread.agent.slug,
  });
  if (same && agent === model.liveAgent) return model;
  return {
    ...model,
    live: same ? model.live : agent === "" ? Option.none() : Option.some(emptyThreadLive(threadId)),
    liveAgent: agent,
    connected: same ? model.connected : false,
  };
};

const withLive = (model: Model, live: ThreadLive): Model => ({ ...model, live: Option.some(live) });

const applyBootstrap = (model: Model, data: ChatState) => {
  const current = Option.match(activeSummary(model), {
    onNone: () => model.ui.agent.value,
    onSome: (thread) => thread.agent.slug,
  });
  const wanted = current === "" ? data.defaultAgent.slug : current;
  const value = data.agents.some((agent) => agent.slug === wanted)
    ? wanted
    : data.defaultAgent.slug;
  const items = data.agents.map((agent) => ({ value: agent.slug, label: agent.name }));
  const sameItems =
    model.ui.agent.items.length === items.length &&
    model.ui.agent.items.every(
      (item, index) => item.value === items[index]?.value && item.label === items[index]?.label,
    );
  const next: Model = { ...model, bootstrap: AsyncData.Success({ data }) };
  if (sameItems && model.ui.agent.value === value) return { model: next, commands: [] };
  const agent = setAgent(next, items, value);
  return {
    model: { ...next, ui: agent.ui, bootstrap: AsyncData.Success({ data }) },
    commands: agent.commands,
  };
};

export const init = (url: Url) => {
  const route = urlToAppRoute(url);
  const model = Model.make({
    route,
    bootstrap: AsyncData.Idle(),
    chat: Option.none(),
    live: Option.none(),
    liveAgent: "",
    connected: false,
    now: Date.now(),
    ui: {
      composer: Textarea.init({ key: "composer" }),
      agent: Select.init({ key: "agent", items: [], value: "" }),
      drawer: Drawer.init({ key: "drawer", side: "left" }),
      rename: Dialog.init({ key: "rename" }),
      renameInput: Input.init({ key: "rename-input" }),
    },
    attachments: [],
    dragging: false,
    notice: Option.none(),
    syncError: Option.none(),
    offline: typeof navigator !== "undefined" && !navigator.onLine,
    atBottom: true,
    touch: typeof window !== "undefined" && window.matchMedia("(pointer: coarse)").matches,
    saved: false,
    armedArchive: Confirmation.Resting(),
    renameThreadId: Option.none(),
    copied: Option.none(),
    toast: Option.none(),
  });
  return { model, commands: [FocusComposer({ always: false })] };
};

type UpdateReturn = Update.Return<Model, Message, UiRegistry | ChatSync>;

const withNotice = (model: Model, notice: string): Model => ({
  ...model,
  notice: Option.some(notice),
  armedArchive: Confirmation.Resting(),
});

/** A confirmation that is not an error: it shows for a moment and leaves by itself. */
const withToast = (model: Model, text: string) => ({
  model: { ...model, toast: Option.some(text) },
  commands: [ExpireToast({ text })],
});

/** Leaves an archived chat at once; the server's answer only matters if it refuses. */
const archivedNow = (model: Model, id: string) => {
  const active = activeThread(model);
  const wasActive = Option.contains(active, id);
  const route = AppRoute.Home();
  const toast = withToast(
    {
      ...model,
      route: wasActive ? route : model.route,
      live: wasActive ? Option.none() : model.live,
      armedArchive: Confirmation.Resting(),
      notice: Option.none(),
    },
    "Chat archived.",
  );
  return {
    model: toast.model,
    commands: [
      ...toast.commands,
      ...(wasActive
        ? [NavigateInternal({ url: routeHref(route) }), FocusComposer({ always: false })]
        : []),
    ],
  };
};

export const update = (model: Model, message: Message): UpdateReturn =>
  Message.match<UpdateReturn>(message, {
    ClickedLink: ({ request }) =>
      UrlRequest.match<UpdateReturn>(request, {
        Internal: ({ url }) => {
          const href = urlToString(url);
          return href.startsWith("/admin")
            ? { model, commands: [LoadExternal({ href })] }
            : { model, commands: [NavigateInternal({ url: href })] };
        },
        External: ({ href }) => ({ model, commands: [LoadExternal({ href })] }),
      }),

    ChangedUrl: ({ url }) => {
      const route = urlToAppRoute(url);
      if (Equal.equals(model.route, route)) return { model };
      const next: Model = ensureLive({
        ...model,
        route,
        notice: Option.none(),
        atBottom: true,
        armedArchive: Confirmation.Resting(),
      });
      const drawer = setDrawer(next, false);
      return { model: { ...next, ui: drawer.ui }, commands: drawer.commands };
    },

    CompletedNavigation: () => ({ model }),
    CompletedScroll: () => ({ model }),
    ScrolledThread: ({ threadId, atBottom }) =>
      Option.contains(activeThread(model), threadId)
        ? { model: { ...model, atBottom } }
        : { model },

    Synced: ({ view }) => {
      if (Option.isNone(view.state)) {
        return { model: { ...model, saved: false, syncError: view.error } };
      }
      const chat = view.state.value;
      const withChat = ensureLive({ ...model, chat: view.state });
      const applied = applyBootstrap(withChat, bootstrapOf(chat));
      return {
        model: {
          ...applied.model,
          chat: view.state,
          saved: view.saved,
          syncError: view.error,
        },
        commands: applied.commands ?? [],
      };
    },

    Refreshed: () => ({ model }),
    FailedRefresh: () => ({ model }),
    Recovered: () => ({ model: { ...model, notice: Option.none() } }),
    FailedRecover: ({ reason }) => ({ model: withNotice(model, reason) }),

    AddedImages: ({ files }) => {
      const added = addImages(model, files);
      return { model: added.model, commands: added.commands };
    },
    RemovedImage: ({ id }) => {
      const found = model.attachments.find((image) => image.id === id);
      if (found !== undefined) forgetImage(found);
      return {
        model: {
          ...model,
          attachments: model.attachments.filter((image) => image.id !== id),
        },
      };
    },
    UploadedImage: ({ id, attachment }) => ({
      model: {
        ...model,
        attachments: model.attachments.map((image) =>
          image.id === id ? { ...image, uploaded: Option.some(attachment) } : image,
        ),
      },
    }),
    FailedImage: ({ id, reason }) => {
      const found = model.attachments.find((image) => image.id === id);
      if (found !== undefined) forgetImage(found);
      return {
        model: withNotice(
          {
            ...model,
            attachments: model.attachments.filter((image) => image.id !== id),
          },
          reason,
        ),
      };
    },
    DraggedImagesOver: () => ({ model: { ...model, dragging: true } }),
    DraggedImagesAway: () => ({ model: { ...model, dragging: false } }),

    WentOffline: () => ({ model: { ...model, offline: true } }),
    WentOnline: () => ({
      model: { ...model, offline: false },
      commands: [Recover(), RefreshAll()],
    }),

    LiveOpened: ({ threadId }) =>
      Option.exists(model.live, (live) => live.threadId === threadId)
        ? { model: { ...model, connected: true } }
        : { model },
    LiveClosed: ({ threadId }) =>
      Option.exists(model.live, (live) => live.threadId === threadId)
        ? { model: { ...model, connected: false } }
        : { model },
    LiveFrame: ({ threadId, frame }) => {
      if (!Option.exists(model.live, (live) => live.threadId === threadId)) return { model };
      const current = Option.getOrThrow(model.live);
      const { live, resync } = applyFrame(current, frame);
      const next = withLive(model, live);
      if (resync)
        return {
          model: next,
          commands: [SendFrame({ threadId, frame: ClientFrame.cases.Resync.make({}) })],
        };
      return ServerFrame.match(frame, {
        // Sends the agent had not taken when the socket dropped go again; it drops repeats.
        Snapshot: () => ({
          model: next,
          commands: live.outbox.map((outgoing) =>
            SendFrame({
              threadId,
              frame: ClientFrame.cases.Send.make({
                requestId: outgoing.requestId,
                text: outgoing.text,
                ...(outgoing.attachments !== undefined && { attachments: outgoing.attachments }),
              }),
            }),
          ),
        }),
        Rejected: ({ reason }) => ({ model: withNotice(next, reason) }),
        Notice: ({ reason }) => ({ model: withNotice(next, reason) }),
        Accepted: () => ({ model: next }),
        Message: () => ({ model: next }),
        TurnStarted: () => ({ model: { ...next, now: Date.now() } }),
        TurnChanged: () => ({ model: next }),
        TurnEnded: () => ({ model: next }),
        Approvals: () => ({ model: next }),
        Older: () => ({ model: next }),
      });
    },
    SentFrame: () => ({ model }),
    Ticked: ({ now }) => ({ model: { ...model, now } }),
    Created: () => ({ model }),
    FailedCreate: ({ reason }) => ({ model: withNotice(model, reason) }),

    Renamed: () => ({ model }),
    FailedRename: ({ reason }) => ({ model: withNotice(model, reason) }),

    Archived: () => ({ model }),
    FailedArchive: ({ reason }) => ({ model: withNotice(model, reason) }),

    ClickedThread: ({ id }) => {
      const route = AppRoute.Thread({ threadId: id });
      const next: Model = ensureLive({
        ...model,
        route,
        notice: Option.none(),
        atBottom: true,
        armedArchive: Confirmation.Resting(),
      });
      const drawer = setDrawer(next, false);
      return {
        model: { ...next, ui: drawer.ui },
        commands: [
          NavigateInternal({ url: routeHref(route) }),
          ...drawer.commands,
          ScrollToBottom(),
          FocusComposer({ always: false }),
        ],
      };
    },
    SwipedRight: () => {
      const drawer = setDrawer(model, true);
      return { model: { ...model, ui: drawer.ui }, commands: drawer.commands };
    },
    SwipedLeft: () => {
      const drawer = setDrawer(model, false);
      return { model: { ...model, ui: drawer.ui }, commands: drawer.commands };
    },

    ClickedNewChat: () => {
      const route = AppRoute.Home();
      const next: Model = {
        ...model,
        route,
        live: Option.none(),
        liveAgent: "",
        notice: Option.none(),
        atBottom: true,
        armedArchive: Confirmation.Resting(),
        renameThreadId: Option.none(),
      };
      const cleared = clearComposer(next);
      const emptied = clearAttachments({ ...next, ui: cleared.ui });
      const drawer = setDrawer(emptied, false);
      return {
        model: { ...emptied, ui: drawer.ui },
        commands: [
          NavigateInternal({ url: routeHref(route) }),
          ...cleared.commands,
          ...drawer.commands,
          FocusComposer({ always: false }),
        ],
      };
    },

    ClickedSend: () => {
      const text = model.ui.composer.value.trim();
      const ready = model.attachments.flatMap((image) =>
        Option.isSome(image.uploaded) ? [image.uploaded.value] : [],
      );
      const uploading = model.attachments.some((image) => Option.isNone(image.uploaded));
      if (uploading) return { model: withNotice(model, "Wait for the image to finish uploading.") };
      if (text === "" && ready.length === 0) return { model };
      const active = activeThread(model);
      if (Option.isNone(active) && !Predicate.isTagged(model.route, "Home"))
        return { model: withNotice(model, "That page is not a chat.") };
      const agent = Option.isNone(active) ? defaultAgent(model) : undefined;
      if (agent === "") return { model: withNotice(model, "Choose an agent first.") };
      const threadId = Option.getOrElse(active, () => crypto.randomUUID());
      const requestId = crypto.randomUUID();
      const attachments = ready.length > 0 ? { attachments: ready } : {};
      const current = Option.match(model.live, {
        onNone: () => emptyThreadLive(threadId),
        onSome: (live) => (live.threadId === threadId ? live : emptyThreadLive(threadId)),
      });
      // The bubble and the answer's place show at once; the socket catches up.
      const live = sendLocally(current, { requestId, text, at: Date.now(), ...attachments });
      const cleared = clearComposer({ ...model, notice: Option.none() });
      const writing = clearAttachments({
        ...model,
        ui: cleared.ui,
        live: Option.some(live),
        liveAgent: agent ?? model.liveAgent,
        now: Date.now(),
        atBottom: true,
        notice: Option.none(),
      });
      const send = SendFrame({
        threadId,
        frame: ClientFrame.cases.Send.make({ requestId, text, ...attachments }),
      });
      if (agent === undefined)
        return {
          model: writing,
          commands: [...cleared.commands, send, ScrollToBottom(), settleComposer(model)],
        };
      // A new thread's socket opens once the route changes; its snapshot sends the outbox.
      const route = AppRoute.Thread({ threadId });
      return {
        model: { ...writing, route, connected: false, armedArchive: Confirmation.Resting() },
        commands: [
          ...cleared.commands,
          NavigateInternal({ url: routeHref(route) }),
          CreateThread({ id: threadId, agent }),
          settleComposer(model),
        ],
      };
    },

    ClickedStop: () =>
      Option.match(model.live, {
        onNone: () => ({ model }),
        onSome: (live) =>
          isBusy(live)
            ? {
                model: { ...model, notice: Option.none() },
                commands: [
                  SendFrame({ threadId: live.threadId, frame: ClientFrame.cases.Stop.make({}) }),
                ],
              }
            : { model },
      }),

    ClickedAgain: () =>
      Option.match(model.live, {
        onNone: () => ({ model }),
        onSome: (live) => ({
          model: withLive({ ...model, now: Date.now() }, { ...live, expecting: Date.now() }),
          commands: [
            SendFrame({ threadId: live.threadId, frame: ClientFrame.cases.Again.make({}) }),
          ],
        }),
      }),

    ClickedOlder: () =>
      Option.match(
        Option.flatMap(model.live, (live) =>
          Option.map(Option.fromNullishOr(live.messages[0]), (first) => ({ live, first })),
        ),
        {
          onNone: () => ({ model }),
          onSome: ({ live, first }) => ({
            model,
            commands: [
              SendFrame({
                threadId: live.threadId,
                frame: ClientFrame.cases.Older.make({ before: first.id }),
              }),
            ],
          }),
        },
      ),

    ClickedRetry: () => ({
      model: { ...model, notice: Option.none() },
      commands: [Recover()],
    }),

    ClickedRename: () =>
      Option.match(activeSummary(model), {
        onNone: () => ({ model }),
        onSome: (thread) => {
          const opened = openRename(model, thread.id, thread.title);
          return {
            model: { ...model, ui: opened.ui, renameThreadId: opened.renameThreadId },
            commands: opened.commands,
          };
        },
      }),
    ClickedCloseRename: () => {
      const closed = closeRename(model);
      return {
        model: { ...model, ui: closed.ui, renameThreadId: Option.none() },
        commands: closed.commands,
      };
    },
    ClickedSaveRename: () => {
      const title = model.ui.renameInput.value.trim();
      if (Option.isNone(model.renameThreadId) || title === "")
        return { model: withNotice(model, "Give the chat a name.") };
      const closed = closeRename(model);
      return {
        model: { ...model, ui: closed.ui, renameThreadId: Option.none(), notice: Option.none() },
        commands: [
          ...closed.commands,
          RenameThread({ threadId: model.renameThreadId.value, title }),
        ],
      };
    },

    ClickedArchive: () => {
      const active = activeThread(model);
      if (Option.isNone(active)) return { model };
      if (isArmed(model.armedArchive, active.value)) {
        const gone = archivedNow(model, active.value);
        return {
          model: gone.model,
          commands: [...gone.commands, ArchiveThread({ id: active.value })],
        };
      }
      // The menu stays open and its item asks "sure?"; the question lapses by itself.
      const armed = arm(active.value);
      return {
        model: { ...model, armedArchive: armed.confirmation },
        commands: [armed.command],
      };
    },

    ClickedApprove: ({ approvalId, action }) =>
      Option.match(model.live, {
        onNone: () => ({ model }),
        onSome: (live) => ({
          // The card leaves at once; the agent's next approvals frame is the truth.
          model: withLive(
            { ...model, notice: Option.none() },
            { ...live, approvals: live.approvals.filter((approval) => approval.id !== approvalId) },
          ),
          commands: [
            SendFrame({
              threadId: live.threadId,
              frame: ClientFrame.cases.Approve.make({ approvalId, action }),
            }),
          ],
        }),
      }),

    ClickedChoice: ({ text }) => {
      const filled = uiChange(model, "textarea", "composer", { value: text });
      const sent = update({ ...model, ui: filled.ui }, Message.ClickedSend());
      return { model: sent.model, commands: [...filled.commands, ...(sent.commands ?? [])] };
    },

    ClickedLatest: () => ({
      model: { ...model, atBottom: true },
      commands: [ScrollToBottom()],
    }),

    ClickedCopy: ({ id, text }) => ({ model, commands: [CopyText({ id, text })] }),

    Copied: ({ id }) => {
      // Pressing Copy again restarts the timer: only the newest press may end the state.
      const count = Option.match(model.copied, {
        onNone: () => 1,
        onSome: (copied) => (copied.id === id ? copied.count + 1 : 1),
      });
      return {
        model: { ...model, copied: Option.some({ id, count }) },
        commands: [ExpireCopied({ id, count })],
      };
    },
    FailedCopy: () => ({ model: withNotice(model, "Could not copy.") }),
    ExpiredCopied: ({ id, count }) => ({
      model: Option.exists(model.copied, (copied) => copied.id === id && copied.count === count)
        ? { ...model, copied: Option.none() }
        : model,
    }),
    ExpiredToast: ({ text }) => ({
      model: Option.contains(model.toast, text) ? { ...model, toast: Option.none() } : model,
    }),
    ExpiredArmed: ({ key }) => ({
      model: isArmed(model.armedArchive, key)
        ? { ...model, armedArchive: Confirmation.Resting() }
        : model,
    }),
    PressedSlash: () => ({ model, commands: [FocusComposer({ always: true })] }),
    CompletedFocus: () => ({ model }),

    ClickedDismissNotice: () => ({
      model: {
        ...model,
        notice: Option.none(),
        syncError: Option.none(),
        armedArchive: Confirmation.Resting(),
      },
    }),

    GotUiMessage: ({ message: child }) => {
      const result = kit.update(model.ui, child);
      const renameClosed = model.ui.rename.open && !result.model.rename.open;
      return {
        model: {
          ...model,
          ui: result.model,
          ...(renameClosed ? { renameThreadId: Option.none() } : {}),
        },
        commands: uiCommands(result.commands),
      };
    },
  });

export const subscriptions = Subscription.make<Model, Message, ChatSync>()((entry) => ({
  connection: Subscription.persistentEntry(
    Stream.merge(
      Stream.merge(
        Stream.fromEventListener(window, "online").pipe(Stream.map(() => Message.WentOnline())),
        Stream.fromEventListener(window, "offline").pipe(Stream.map(() => Message.WentOffline())),
      ),
      // Reopening the app fires no `online` event, yet the socket died while it was closed.
      Stream.fromEventListener(document, "visibilitychange").pipe(
        Stream.filter(() => document.visibilityState === "visible" && navigator.onLine),
        Stream.map(() => Message.WentOnline()),
      ),
    ),
  ),
  sync: entry(
    {},
    {
      modelToDependencies: () => ({}),
      dependenciesToStream: () =>
        Stream.unwrap(
          Effect.map(ChatSync, (sync) =>
            sync.changes.pipe(Stream.map((view) => Message.Synced({ view }))),
          ),
        ),
    },
  ),
  keys: Subscription.persistentEntry(
    streamFromKeyBindings<Message>({
      bindings: [{ keys: "/", preventDefault: true, mapEvent: () => Message.PressedSlash() }],
    }),
  ),
  paste: Subscription.persistentEntry(
    Stream.fromEventListener<ClipboardEvent>(document, "paste").pipe(
      Stream.map((event) => ({ event, files: pastedImages(event) })),
      Stream.filter(({ files }) => files.length > 0),
      Stream.tap(({ event }) => Effect.sync(() => event.preventDefault())),
      Stream.map(({ files }) => Message.AddedImages({ files })),
    ),
  ),
  swipe: Subscription.persistentEntry(
    swipeDrawer<Message>({
      maxWidth: 767,
      width: (viewport) => Math.min(340, viewport * 0.9),
      open: () => Message.SwipedRight(),
      close: () => Message.SwipedLeft(),
    }),
  ),
  live: entry(
    { threadId: Schema.String, agent: Schema.String },
    {
      modelToDependencies: (model) => ({
        threadId: Option.match(model.live, { onNone: () => "", onSome: (live) => live.threadId }),
        agent: model.liveAgent,
      }),
      dependenciesToStream: ({ threadId, agent }) =>
        threadId === "" || agent === ""
          ? Stream.empty
          : liveThread(threadId, agent).pipe(
              Stream.map((event) => {
                switch (event._tag) {
                  case "Opened":
                    return Message.LiveOpened({ threadId });
                  case "Closed":
                    return Message.LiveClosed({ threadId });
                  case "Frame":
                    return Message.LiveFrame({ threadId, frame: event.frame });
                }
              }),
            ),
    },
  ),
  // A running turn counts its seconds; an idle thread needs no clock.
  clock: entry(
    { busy: Schema.Boolean },
    {
      modelToDependencies: (model) => ({ busy: Option.exists(model.live, isBusy) }),
      dependenciesToStream: ({ busy }) =>
        busy
          ? Stream.fromEffectSchedule(
              Effect.sync(() => Message.Ticked({ now: Date.now() })),
              Schedule.spaced("1 second"),
            )
          : Stream.empty,
    },
  ),
}));
