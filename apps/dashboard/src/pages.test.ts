import { Option, Result } from "effect";
import { fromString } from "foldkit/url";
import { Scene } from "foldkit/test";
import { expect, test } from "vite-plus/test";
import type { ScheduleRow } from "@mizook/admin-api";

import { auditQuery, channelsQuery, schedulesQuery } from "./api.ts";
import { Message } from "./message.ts";
import type { Model } from "./model.ts";
import { init, update } from "./update.ts";
import { view } from "./view/shell.ts";

const channel = "agent:a1";

const opened = (path: string): Model =>
  init(Option.getOrThrow(fromString(`https://mzk.test${path}`))).model;

const withSchedules = (rows: ReadonlyArray<ScheduleRow>): Model =>
  update(
    opened(`/admin/schedules?channel=${channel}`),
    Message.GotSchedulesMessage({
      message: schedulesQuery.Message.CompletedFetch({
        args: { channel },
        generation: 1,
        result: Result.succeed(rows),
      }),
    }),
  ).model;

const automation = (id: number, spec: unknown, nextAt: number): ScheduleRow => ({
  id,
  spec: JSON.stringify(spec),
  prompt: `job ${id}`,
  nextAt,
});

test("Retry loads the agents again when their list failed and the URL names none", () => {
  const failed = update(
    opened("/admin/log"),
    Message.GotChannelsMessage({
      message: channelsQuery.Message.CompletedFetch({
        generation: 1,
        result: Result.fail("Request failed (500)"),
      }),
    }),
  ).model;
  const retried = update(failed, Message.ClickedRetry());
  expect(retried.commands?.map((command) => command.name)).toEqual(["FetchChannels"]);
});

test("a webhook automation waits for a call instead of showing a date", () => {
  Scene.scene(
    { update, view },
    Scene.given(withSchedules([automation(1, { kind: "webhook" }, 0)])),
    Scene.expect(Scene.text("On its webhook link")).toExist(),
    Scene.expect(Scene.text("waiting")).toExist(),
    Scene.expect(Scene.text("due")).not.toExist(),
    Scene.expect(Scene.text(/1970/)).not.toExist(),
  );
});

test("automations read soonest first, with webhooks last", () => {
  const once = { kind: "once", at: "2030-01-01T00:00:00Z" };
  const rows = [
    automation(1, { kind: "webhook" }, 0),
    automation(2, once, 3_000),
    automation(3, once, 1_000),
    automation(4, once, 2_000),
  ];
  const jobs = Scene.all.text(/^job \d$/);
  Scene.scene(
    { update, view },
    Scene.given(withSchedules(rows)),
    ...["job 3", "job 4", "job 2", "job 1"].map((job, index) =>
      Scene.expect(Scene.nth(jobs, index)).toHaveText(job),
    ),
  );
});

test("the audit page labels its local times without a zone", () => {
  const model = update(
    opened(`/admin/audit?channel=${channel}`),
    Message.GotAuditMessage({
      message: auditQuery.Message.CompletedFetch({
        args: { channel },
        generation: 1,
        result: Result.succeed([{ at: 1, who: "me", action: "cancel", target: 1, ok: true }]),
      }),
    }),
  ).model;
  Scene.scene(
    { update, view },
    Scene.given(model),
    Scene.expect(Scene.role("columnheader", { name: "When" })).toExist(),
  );
});
