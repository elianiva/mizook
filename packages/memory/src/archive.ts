import { Effect, Schema } from "effect";
import { ArchiveError } from "./errors.ts";
import type { Message, Node, PersistedViews, Snapshot } from "./types.ts";

const MessageLine = Schema.Struct({
  i: Schema.Finite,
  kind: Schema.Literals(["user", "agent", "tool", "echo", "note"]),
  text: Schema.String,
  size: Schema.Finite,
  date: Schema.String,
});
const NodeLine = Schema.Struct({
  l: Schema.Finite,
  i: Schema.Finite,
  text: Schema.String,
  size: Schema.Finite,
});
const ViewState = Schema.Struct({
  lines: Schema.Array(Schema.Tuple([Schema.Finite, Schema.Finite])),
  pending: Schema.Boolean,
});
const Views = Schema.Struct({ chat: ViewState, compaction: ViewState });

const decodeMessage = Schema.decodeUnknownEffect(Schema.fromJsonString(MessageLine));
const decodeNode = Schema.decodeUnknownEffect(Schema.fromJsonString(NodeLine));
const decodeViews = Schema.decodeUnknownEffect(Schema.fromJsonString(Views));

export type Files = Readonly<Record<string, string>>;

const MESSAGES_DIR = "main/";
const NODES_DIR = "tree/";
const VIEWS_FILE = "view.json";

const jsonLines = (items: ReadonlyArray<unknown>) =>
  items.map((item) => `${JSON.stringify(item)}\n`).join("");
const pageName = (n: number) => String(n).padStart(10, "0");

/**
 * The archive files of a log, tree, and views read a page at a time, so no one holds them whole.
 * `fromFiles` reads every file under the log's and the tree's directory, whatever its name.
 */
export const pageFiles = {
  messages: (page: ReadonlyArray<Message>): [string, string] => [
    `${MESSAGES_DIR}${pageName(page[0]?.i ?? 0)}.jsonl`,
    jsonLines(page),
  ],
  nodes: (pageIndex: number, page: ReadonlyArray<Node>): [string, string] => [
    `${NODES_DIR}${pageName(pageIndex)}.jsonl`,
    jsonLines(page),
  ],
  views: (views: PersistedViews): [string, string] => [VIEWS_FILE, JSON.stringify(views)],
};

const nonEmptyLines = (text: string) => text.split("\n").filter((line) => line !== "");

export const fromFiles = (files: Files) =>
  Effect.gen(function* () {
    const paths = Object.keys(files).sort();
    const linesUnder = (dir: string) =>
      paths.filter((p) => p.startsWith(dir)).flatMap((p) => nonEmptyLines(files[p]!));
    const messages = yield* Effect.forEach(linesUnder(MESSAGES_DIR), (line) => decodeMessage(line));
    const nodes = yield* Effect.forEach(linesUnder(NODES_DIR), (line) => decodeNode(line));
    messages.sort((a, b) => a.i - b.i);
    const firstMissingMessage = messages.findIndex((m, position) => m.i !== position);
    if (firstMissingMessage >= 0) {
      return yield* new ArchiveError({
        reason: `message ${firstMissingMessage} is missing from the log`,
      });
    }
    const view = files[VIEWS_FILE];
    const views = view === undefined ? undefined : yield* decodeViews(view);
    return {
      messages,
      nodes,
      views,
    } satisfies Snapshot;
  }).pipe(
    Effect.mapError((cause) =>
      cause instanceof ArchiveError ? cause : new ArchiveError({ reason: String(cause) }),
    ),
  );
