import { Schema } from "effect";
import { File as FileSchema } from "foldkit/file";
import { defineMessageUnion } from "foldkit/message";
import { UrlRequest } from "foldkit/navigation";
import { Url } from "foldkit/url";
import { Message as UiMessage } from "@mizook/ui";
import { Attachment, ServerFrame, ThreadSummary } from "@mizook/chat-sync";

import { SyncView } from "./sync.ts";

export const Message = defineMessageUnion({
  ClickedLink: { request: UrlRequest },
  ChangedUrl: { url: Url },
  CompletedNavigation: {},
  CompletedScroll: {},
  CompletedFocus: {},
  ScrolledThread: { threadId: Schema.String, atBottom: Schema.Boolean },

  Synced: { view: SyncView },
  Refreshed: {},
  FailedRefresh: { reason: Schema.String },
  Recovered: {},
  FailedRecover: { reason: Schema.String },

  AddedImages: { files: Schema.Array(FileSchema) },
  RemovedImage: { id: Schema.String },
  UploadedImage: { id: Schema.String, attachment: Attachment },
  FailedImage: { id: Schema.String, reason: Schema.String },
  DraggedImagesOver: {},
  DraggedImagesAway: {},

  LiveOpened: { threadId: Schema.String },
  LiveFrame: { threadId: Schema.String, frame: ServerFrame },
  LiveClosed: { threadId: Schema.String },
  SentFrame: {},
  Ticked: { now: Schema.Finite },
  Created: {},
  FailedCreate: { reason: Schema.String },
  Renamed: { thread: ThreadSummary },
  FailedRename: { reason: Schema.String },
  Archived: { id: Schema.String },
  FailedArchive: { reason: Schema.String },

  WentOffline: {},
  WentOnline: {},

  ClickedThread: { id: Schema.String },
  SwipedRight: {},
  SwipedLeft: {},
  ClickedNewChat: {},
  ClickedSend: {},
  ClickedStop: {},
  ClickedRetry: {},
  /** Answer the newest message again, after a turn that failed or stopped. */
  ClickedAgain: {},
  ClickedOlder: {},
  ClickedRename: {},
  ClickedCloseRename: {},
  ClickedSaveRename: {},
  ClickedArchive: {},
  ClickedApprove: {
    approvalId: Schema.Finite,
    action: Schema.Literals(["approve", "always", "deny"]),
  },
  ClickedChoice: { text: Schema.String },
  ClickedDismissNotice: {},
  ClickedLatest: {},
  ClickedCopy: { id: Schema.Finite, text: Schema.String },
  Copied: { id: Schema.Finite },
  FailedCopy: {},
  ExpiredCopied: { id: Schema.Finite, count: Schema.Finite },
  ExpiredToast: { text: Schema.String },
  ExpiredArmed: { key: Schema.String },
  PressedSlash: {},
  GotUiMessage: { message: UiMessage },
});

export type Message = typeof Message.Type;
