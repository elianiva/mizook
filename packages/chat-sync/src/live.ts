import { Schema } from "effect";

/**
 * One web thread, live. The browser opens a socket to the agent that owns the
 * thread; the agent stores the transcript, runs the turn, and streams it as it
 * happens. A turn is a list of parts in the order the model produced them:
 * thinking, text, and the steps of the programs it runs.
 */

/** A file the user sent with a message. The bytes live in R2 under `key`. */
export const Attachment = Schema.Struct({
  key: Schema.String,
  name: Schema.String,
  type: Schema.String,
  size: Schema.Finite,
});
export type Attachment = typeof Attachment.Type;

export const MAX_ATTACHMENTS = 4;
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const MAX_MESSAGE_CHARS = 20_000;

export const Approval = Schema.Struct({
  id: Schema.Finite,
  summary: Schema.String,
  match: Schema.String,
  created: Schema.Finite,
});
export type Approval = typeof Approval.Type;

/** What a finished turn did on the way to its answer. Thoughts themselves are never kept. */
export const Activity = Schema.Struct({
  thoughtMs: Schema.optionalKey(Schema.Finite),
  steps: Schema.Array(Schema.String),
});
export type Activity = typeof Activity.Type;

export const ChatMessage = Schema.Struct({
  id: Schema.Finite,
  role: Schema.Literals(["user", "agent"]),
  text: Schema.String,
  at: Schema.Finite,
  requestId: Schema.optionalKey(Schema.String),
  attachments: Schema.optionalKey(Schema.Array(Attachment)),
  /** The turn that wrote an agent message, so its live view becomes it in place. */
  turnId: Schema.optionalKey(Schema.String),
  activity: Schema.optionalKey(Activity),
  /** Why the turn ended before it answered: stopped, or what failed. */
  error: Schema.optionalKey(Schema.String),
});
export type ChatMessage = typeof ChatMessage.Type;

export const StepStatus = Schema.Literals(["running", "done", "failed"]);
export type StepStatus = typeof StepStatus.Type;

export const TurnPart = Schema.TaggedUnion({
  /** `ms` is set once the model moved on from this thought. */
  Thinking: { text: Schema.String, ms: Schema.optionalKey(Schema.Finite) },
  Text: { text: Schema.String },
  /** One program the model ran; `label` names what it does now, or did. */
  Step: { id: Schema.String, label: Schema.String, status: StepStatus },
});
export type TurnPart = typeof TurnPart.Type;

/** The model's request failed and waits to try again. */
export const RetryState = Schema.Struct({
  attempt: Schema.Finite,
  at: Schema.Finite,
  error: Schema.String,
});
export type RetryState = typeof RetryState.Type;

export const TurnView = Schema.Struct({
  id: Schema.String,
  startedAt: Schema.Finite,
  parts: Schema.Array(TurnPart),
  retry: Schema.optionalKey(RetryState),
});
export type TurnView = typeof TurnView.Type;

export const LiveTurn = Schema.Struct({ view: TurnView, seq: Schema.Int });
export type LiveTurn = typeof LiveTurn.Type;

export const TurnOp = Schema.TaggedUnion({
  /** Extends the text of a Thinking or Text part. */
  Append: { index: Schema.Int, text: Schema.String },
  /** Sets the part at `index`, which may be one past the end. */
  Put: { index: Schema.Int, part: TurnPart },
  Cut: { length: Schema.Int },
  Retrying: { retry: Schema.optionalKey(RetryState) },
});
export type TurnOp = typeof TurnOp.Type;

export const TurnOutcome = Schema.Literals(["done", "stopped", "failed"]);
export type TurnOutcome = typeof TurnOutcome.Type;

export const ClientFrame = Schema.TaggedUnion({
  Send: {
    requestId: Schema.String,
    text: Schema.String,
    attachments: Schema.optionalKey(Schema.Array(Attachment)),
  },
  Stop: {},
  Approve: {
    approvalId: Schema.Finite,
    action: Schema.Literals(["approve", "always", "deny"]),
  },
  /** Answer the newest user message again. */
  Again: {},
  /** The client lost track of the turn and wants the whole state. */
  Resync: {},
  Older: { before: Schema.Finite },
});
export type ClientFrame = typeof ClientFrame.Type;

export const ServerFrame = Schema.TaggedUnion({
  Snapshot: {
    messages: Schema.Array(ChatMessage),
    hasOlder: Schema.Boolean,
    turn: Schema.optionalKey(LiveTurn),
    approvals: Schema.Array(Approval),
  },
  Accepted: { requestId: Schema.String, message: ChatMessage },
  Rejected: { requestId: Schema.String, reason: Schema.String },
  /** A message this client did not send: another tab's, or the agent's outside a turn. */
  Message: { message: ChatMessage },
  TurnStarted: { turn: TurnView },
  TurnChanged: { turnId: Schema.String, seq: Schema.Int, ops: Schema.Array(TurnOp) },
  TurnEnded: {
    turnId: Schema.String,
    outcome: TurnOutcome,
    message: Schema.optionalKey(ChatMessage),
  },
  Approvals: { approvals: Schema.Array(Approval) },
  Older: { messages: Schema.Array(ChatMessage), hasOlder: Schema.Boolean },
  Notice: { reason: Schema.String },
});
export type ServerFrame = typeof ServerFrame.Type;

export const ClientFrameJson = Schema.fromJsonString(ClientFrame);
export const ServerFrameJson = Schema.fromJsonString(ServerFrame);

/** The ops that turn `from` into `to`. Growing text is sent as only its new characters. */
export const diffTurn = (from: TurnView, to: TurnView): ReadonlyArray<TurnOp> => {
  const ops: TurnOp[] = [];
  const shared = Math.min(from.parts.length, to.parts.length);
  if (to.parts.length < from.parts.length) ops.push(TurnOp.cases.Cut.make({ length: shared }));
  for (let index = 0; index < to.parts.length; index++) {
    const before = index < shared ? from.parts[index] : undefined;
    const after = to.parts[index]!;
    if (before !== undefined && samePart(before, after)) continue;
    const grown = before === undefined ? undefined : grownText(before, after);
    ops.push(
      grown === undefined
        ? TurnOp.cases.Put.make({ index, part: after })
        : TurnOp.cases.Append.make({ index, text: grown }),
    );
  }
  if (!sameRetry(from.retry, to.retry))
    ops.push(TurnOp.cases.Retrying.make(to.retry === undefined ? {} : { retry: to.retry }));
  return ops;
};

const samePart = (a: TurnPart, b: TurnPart): boolean => {
  if (a._tag !== b._tag) return false;
  if (a._tag === "Step" && b._tag === "Step")
    return a.id === b.id && a.label === b.label && a.status === b.status;
  if (a._tag === "Thinking" && b._tag === "Thinking") return a.text === b.text && a.ms === b.ms;
  return a._tag === "Text" && b._tag === "Text" && a.text === b.text;
};

/** The characters `after` adds to `before`, when that is all that changed. */
const grownText = (before: TurnPart, after: TurnPart): string | undefined => {
  if (before._tag === "Text" && after._tag === "Text")
    return after.text.startsWith(before.text) ? after.text.slice(before.text.length) : undefined;
  if (before._tag === "Thinking" && after._tag === "Thinking" && before.ms === after.ms)
    return after.text.startsWith(before.text) ? after.text.slice(before.text.length) : undefined;
  return undefined;
};

const sameRetry = (a: RetryState | undefined, b: RetryState | undefined): boolean =>
  a === b ||
  (a !== undefined &&
    b !== undefined &&
    a.attempt === b.attempt &&
    a.at === b.at &&
    a.error === b.error);

/** `view` after `ops`, or nothing when an op does not fit it. */
export const applyTurnOps = (view: TurnView, ops: ReadonlyArray<TurnOp>): TurnView | undefined => {
  let parts = view.parts;
  let retry = view.retry;
  for (const op of ops) {
    switch (op._tag) {
      case "Append": {
        const part = parts[op.index];
        if (part === undefined || part._tag === "Step") return undefined;
        parts = parts.with(op.index, { ...part, text: part.text + op.text });
        break;
      }
      case "Put":
        if (op.index > parts.length) return undefined;
        parts = op.index === parts.length ? [...parts, op.part] : parts.with(op.index, op.part);
        break;
      case "Cut":
        parts = parts.slice(0, op.length);
        break;
      case "Retrying":
        retry = op.retry;
        break;
    }
  }
  const { retry: _old, ...rest } = view;
  return retry === undefined ? { ...rest, parts } : { ...rest, parts, retry };
};

/** The newest text of a turn, as its answer reads so far. */
export const turnText = (view: TurnView): string =>
  view.parts.flatMap((part) => (part._tag === "Text" ? [part.text.trim()] : [])).join("\n\n");

/** A message the user sent that the agent has not taken yet. */
export const Outgoing = Schema.Struct({
  requestId: Schema.String,
  text: Schema.String,
  at: Schema.Finite,
  attachments: Schema.optionalKey(Schema.Array(Attachment)),
});
export type Outgoing = typeof Outgoing.Type;

/** One open thread, as the browser holds it. */
export const ThreadLive = Schema.Struct({
  threadId: Schema.String,
  /** The agent has sent its snapshot since the socket opened. */
  loaded: Schema.Boolean,
  messages: Schema.Array(ChatMessage),
  hasOlder: Schema.Boolean,
  turn: Schema.optionalKey(LiveTurn),
  approvals: Schema.Array(Approval),
  outbox: Schema.Array(Outgoing),
  /** When the newest send left, until its turn starts or answers: the answer is on its way. */
  expecting: Schema.optionalKey(Schema.Finite),
});
export type ThreadLive = typeof ThreadLive.Type;

export const emptyThreadLive = (threadId: string): ThreadLive => ({
  threadId,
  loaded: false,
  messages: [],
  hasOlder: false,
  approvals: [],
  outbox: [],
});

const withMessage = (
  messages: ReadonlyArray<ChatMessage>,
  message: ChatMessage,
): ReadonlyArray<ChatMessage> =>
  messages.some((existing) => existing.id === message.id)
    ? messages
    : [...messages, message].toSorted((a, b) => a.id - b.id);

const withoutOutgoing = (live: ThreadLive, requestId: string): ReadonlyArray<Outgoing> =>
  live.outbox.filter((outgoing) => outgoing.requestId !== requestId);

const settled = (live: ThreadLive): ThreadLive => {
  const { expecting: _gone, ...rest } = live;
  return rest;
};

const withoutTurn = (live: ThreadLive): ThreadLive => {
  const { turn: _gone, ...rest } = live;
  return rest;
};

/** A send leaves at once: its bubble shows, and so does the answer it waits for. */
export const sendLocally = (live: ThreadLive, outgoing: Outgoing): ThreadLive => ({
  ...live,
  outbox: [...withoutOutgoing(live, outgoing.requestId), outgoing],
  expecting: outgoing.at,
});

/**
 * The thread after one frame from the agent. `resync` asks for a snapshot: a
 * turn change that does not follow the one before it means a frame was missed.
 */
export const applyFrame = (
  live: ThreadLive,
  frame: ServerFrame,
): { readonly live: ThreadLive; readonly resync: boolean } => {
  const keep = (next: ThreadLive) => ({ live: next, resync: false });
  switch (frame._tag) {
    case "Snapshot": {
      // Sends the agent has not answered yet still go out; the rest it already has.
      const taken = new Set(frame.messages.flatMap((message) => message.requestId ?? []));
      const outbox = live.outbox.filter((outgoing) => !taken.has(outgoing.requestId));
      const base = withoutTurn(settled(live));
      return keep({
        ...base,
        loaded: true,
        messages: frame.messages,
        hasOlder: frame.hasOlder,
        approvals: frame.approvals,
        outbox,
        ...(frame.turn !== undefined && { turn: frame.turn }),
        ...(outbox.length > 0 && frame.turn === undefined && { expecting: outbox[0]!.at }),
      });
    }
    case "Accepted":
      return keep({
        ...live,
        messages: withMessage(live.messages, frame.message),
        outbox: withoutOutgoing(live, frame.requestId),
      });
    case "Rejected":
      return keep(
        settled({
          ...live,
          outbox: withoutOutgoing(live, frame.requestId),
        }),
      );
    case "Message": {
      const next = { ...live, messages: withMessage(live.messages, frame.message) };
      return keep(frame.message.role === "agent" ? settled(next) : next);
    }
    case "TurnStarted":
      return keep(settled({ ...live, turn: { view: frame.turn, seq: 0 } }));
    case "TurnChanged": {
      const turn = live.turn;
      if (turn === undefined || turn.view.id !== frame.turnId || frame.seq !== turn.seq + 1)
        return { live, resync: true };
      const view = applyTurnOps(turn.view, frame.ops);
      if (view === undefined) return { live, resync: true };
      return keep({ ...live, turn: { view, seq: frame.seq } });
    }
    case "TurnEnded": {
      const ended =
        live.turn !== undefined && live.turn.view.id === frame.turnId ? withoutTurn(live) : live;
      return keep(
        settled(
          frame.message === undefined
            ? ended
            : { ...ended, messages: withMessage(ended.messages, frame.message) },
        ),
      );
    }
    case "Approvals":
      return keep({ ...live, approvals: frame.approvals });
    case "Older": {
      const known = new Set(live.messages.map((message) => message.id));
      const older = frame.messages.filter((message) => !known.has(message.id));
      return keep({
        ...live,
        messages: [...older, ...live.messages].toSorted((a, b) => a.id - b.id),
        hasOlder: frame.hasOlder,
      });
    }
    case "Notice":
      return keep(live);
  }
};

/** Whether the thread is waiting on its agent: a turn runs, or a send has not reached one yet. */
export const isBusy = (live: ThreadLive): boolean =>
  live.turn !== undefined || live.expecting !== undefined;
