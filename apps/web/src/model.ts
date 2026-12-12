import { Schema } from "effect";
import { AsyncData } from "foldkit";
import { File as FileSchema } from "foldkit/file";
import { Attachment, Bootstrap, ChatState, ThreadLive } from "@mizook/chat-sync";
import { Confirmation } from "@mizook/ui/confirmation";

import { kit } from "./kit.ts";
import { AppRoute } from "./route.ts";

const BootstrapData = AsyncData.Schema(Bootstrap, Schema.String);

/**
 * One image in the composer. `file` is there until the upload lands; an image
 * restored after a failed send has only the uploaded copy to show.
 */
export const PendingImage = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  preview: Schema.String,
  file: Schema.Option(FileSchema),
  uploaded: Schema.Option(Attachment),
});
export type PendingImage = typeof PendingImage.Type;

export const Model = Schema.Struct({
  anchorId: Schema.String,
  route: AppRoute,
  bootstrap: BootstrapData.schema,
  chat: Schema.Option(ChatState),
  /** The open thread, live from the agent that answers in it. */
  live: Schema.Option(ThreadLive),
  /** The slug of the agent `live` talks to. */
  liveAgent: Schema.String,
  /** The open thread's socket is up. */
  connected: Schema.Boolean,
  /** The clock a running turn counts its seconds by. */
  now: Schema.Finite,
  ui: kit.Model,
  attachments: Schema.Array(PendingImage),
  dragging: Schema.Boolean,
  notice: Schema.Option(Schema.String),
  /** The sync client's error, while it lasts. Unlike `notice`, it leaves when the sync recovers. */
  syncError: Schema.Option(Schema.String),
  offline: Schema.Boolean,
  /** The reader is at the bottom of the open thread, following its newest message. */
  atBottom: Schema.Boolean,
  /** A touch screen: Enter adds a line, and only the Send button sends. */
  touch: Schema.Boolean,
  saved: Schema.Boolean,
  armedArchive: Confirmation,
  renameThreadId: Schema.Option(Schema.String),
  // `count` tells one press of Copy from the next, so a second press restarts the reset timer.
  copied: Schema.Option(Schema.Struct({ id: Schema.Finite, count: Schema.Finite })),
  toast: Schema.Option(Schema.String),
});

export type Model = typeof Model.Type;
