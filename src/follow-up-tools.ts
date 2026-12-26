import { Effect, Schema } from "effect";
import { CheckIns } from "./check-ins.ts";
import { Settings } from "./config.ts";
import { ToolError } from "./errors.ts";
import { describeFollowUp, FollowUps } from "./follow-ups.ts";
import { defineTool, described } from "./tool.ts";

const DEFAULT_KEEP_DAYS = 3;

const FollowUpArgs = Schema.Struct({
  action: described(
    Schema.Literals(["add", "list", "defer", "drop"]),
    "add: keep something to come back to. list: show the open ones. defer: move one to a later time. drop: forget one.",
  ),
  note: Schema.optionalKey(
    described(
      Schema.String,
      "add: what the user said and what to ask or look up, readable without the chat around it.",
    ),
  ),
  after: Schema.optionalKey(
    described(
      Schema.String,
      "add and defer: the earliest time to raise it, ISO 8601 with the UTC offset, e.g. 2026-11-16T15:00:00+07:00.",
    ),
  ),
  keep_days: Schema.optionalKey(
    described(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 30 })),
      `add: days after that time before it lapses unsaid. Default ${DEFAULT_KEEP_DAYS}.`,
    ),
  ),
  id: Schema.optionalKey(
    described(
      Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
      "defer and drop: the follow-up number.",
    ),
  ),
});

export const followUpTools = [
  defineTool({
    name: "follow_up_manage",
    path: "followups.manage",
    description:
      "Keep something to come back to on your own after a time, such as how an interview went. It may be raised late or lapse unsaid; use automations.create for a reminder.",
    args: FollowUpArgs,
    run: (a) =>
      Effect.gen(function* () {
        const followUps = yield* FollowUps;
        const { timezone } = yield* Settings;
        const id = a.id ?? 0;
        const after = Date.parse(a.after ?? "");
        switch (a.action) {
          case "add": {
            if ((yield* (yield* CheckIns).place) === undefined)
              return yield* new ToolError({
                reason: "check-ins are off. The user turns them on with /proactive here.",
              });
            const made = yield* followUps.add(
              a.note ?? "",
              after,
              a.keep_days ?? DEFAULT_KEEP_DAYS,
            );
            return `Kept ${describeFollowUp(made, timezone)}`;
          }
          case "list": {
            const open = yield* followUps.open;
            return open.length === 0
              ? "No open follow-ups."
              : open.map((followUp) => describeFollowUp(followUp, timezone)).join("\n");
          }
          case "defer":
            return `Moved ${describeFollowUp(yield* followUps.defer(id, after), timezone)}`;
          case "drop":
            return (yield* followUps.drop(id)) ? `Dropped #${id}.` : `No open follow-up #${id}.`;
        }
      }),
  }),
];
