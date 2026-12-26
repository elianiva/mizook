import { Effect, Schema } from "effect";
import { Amp, type AmpRequest, describeAmpRequest, encodeAmpRequest } from "./amp.ts";
import { Approvals } from "./approvals.ts";
import { ToolError } from "./errors.ts";
import { Github } from "./github.ts";
import { Policies } from "./policies.ts";
import { defineTool, described } from "./tool.ts";

const INBOX_LOOK_BACK_MS = 14 * 86_400_000;

const NoArgs = Schema.Struct({});

const GithubReadArgs = Schema.Struct({
  path: described(
    Schema.String,
    "A GET path of GitHub's REST API with its query, such as /repos/o/r/pulls/12, /repos/o/r/pulls/12/reviews, /repos/o/r/actions/runs/9/jobs, /repos/o/r/actions/jobs/7/logs, or /search/issues?q=is:open+is:pr+review-requested:@me.",
  ),
});

const AmpReadArgs = Schema.Struct({
  thread: described(Schema.String, "The thread's id or link."),
});

const AmpStartArgs = Schema.Struct({
  prompt: described(
    Schema.String,
    "The task, readable without this chat: the goal, what the user asked for, and links to the issue, run or pull request.",
  ),
  project: Schema.optionalKey(
    described(
      Schema.String,
      "Where the code is, as namespace/name from amp.projects. Leave out for work without a repository.",
    ),
  ),
  title: Schema.optionalKey(described(Schema.String, "A short title. Amp writes one without it.")),
});

const AmpSendArgs = Schema.Struct({
  thread: described(Schema.String, "The thread's id or link."),
  message: described(Schema.String, "What to tell its agent."),
});

/** Runs a request that spends credits when a policy allows it, and asks the user otherwise. */
const runOrAsk = (request: AmpRequest, place: string | undefined) =>
  Effect.gen(function* () {
    const amp = yield* Amp;
    if (!amp.enabled)
      return yield* new ToolError({ reason: "Amp is not configured: set AMP_TOKEN" });
    const decision = yield* (yield* Policies).decide(request.op);
    if (decision === "deny")
      return yield* new ToolError({ reason: `a policy denies ${request.op}` });
    if (decision === "allow") return yield* amp.run(request);
    yield* (yield* Approvals).add(
      "",
      describeAmpRequest(request),
      request.op,
      place ?? "",
      encodeAmpRequest(request),
    );
    return "Waiting for the user's approval. They have been shown Approve, Always allow and Deny buttons.";
  });

export const githubTools = [
  defineTool({
    name: "github_inbox",
    path: "github.inbox",
    description: "The user's unread GitHub notifications from the last two weeks.",
    args: NoArgs,
    run: () =>
      Effect.gen(function* () {
        const items = yield* (yield* Github).unread(Date.now() - INBOX_LOOK_BACK_MS);
        return items.length === 0
          ? "No unread notifications."
          : items.map((item) => `- ${item.text}`).join("\n");
      }),
  }),
  defineTool({
    name: "github_read",
    path: "github.read",
    description:
      "Read anything the user can see on GitHub: pull requests, reviews, issues, workflow runs, job logs, files, search. It cannot change anything.",
    args: GithubReadArgs,
    run: ({ path }) => Github.use((github) => github.read(path)),
  }),
];

export const ampTools = [
  defineTool({
    name: "amp_threads",
    path: "amp.threads",
    description: "The user's latest Amp threads, with the state of each one's agent.",
    args: NoArgs,
    run: () => Amp.use((amp) => amp.threads),
  }),
  defineTool({
    name: "amp_read",
    path: "amp.read",
    description: "Read an Amp thread's state and the last things said in it.",
    args: AmpReadArgs,
    run: ({ thread }) => Amp.use((amp) => amp.read(thread)),
  }),
  defineTool({
    name: "amp_projects",
    path: "amp.projects",
    description: "The Amp projects a thread can start in, with their repositories.",
    args: NoArgs,
    run: () => Amp.use((amp) => amp.projects),
  }),
  defineTool({
    name: "amp_start",
    path: "amp.start",
    description:
      "Give coding work to Amp, a coding agent with its own machine and checkout. Spends the user's credits, so it asks them first.",
    args: AmpStartArgs,
    run: (a, place) => runOrAsk({ op: "amp.start", ...a }, place),
  }),
  defineTool({
    name: "amp_send",
    path: "amp.send",
    description:
      "Send a follow-up to one of the user's Amp threads. Its agent answers after its current turn. Asks the user first.",
    args: AmpSendArgs,
    run: (a, place) => runOrAsk({ op: "amp.send", ...a }, place),
  }),
];
