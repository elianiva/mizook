import { css } from "../../styled-system/css";
import { Array, Order } from "effect";
import type { Html } from "foldkit/html";
import type { ScheduleRow } from "@mizook/admin-api";

import { schedulesQuery } from "../api.ts";
import { describeSpec, until, inZone } from "../format.ts";
import type { Model } from "../model.ts";
import { type H, actionButton, remote, skeletonView, emptyView } from "../view/common.ts";
import { ui as shared } from "../ui.ts";

const ui = {
  ...shared,
  cardCountdown: css({
    fontSize: "2xl",
    fontWeight: "700",
    letterSpacing: "tight",
    color: "accent",
    lineHeight: "1.1",
  }),
  clamp3: css({ lineClamp: "3", wordBreak: "break-word", lineHeight: "1.55" }),
};

/** A webhook has no next time: the server sends 0 for it, so the spec's kind decides. */
const waitsForCall = (schedule: ScheduleRow): boolean =>
  describeSpec(schedule.spec).kind === "webhook";

const soonestFirst = Order.mapInput(Order.Number, (schedule: ScheduleRow) =>
  waitsForCall(schedule) ? Infinity : schedule.nextAt,
);

const scheduleCard = (model: Model, schedule: ScheduleRow, h: H): Html => {
  const info = describeSpec(schedule.spec);
  const [next, at] = waitsForCall(schedule)
    ? ["waiting", "for a call"]
    : [
        until(schedule.nextAt),
        `${inZone(schedule.nextAt, info.timezone)} ${info.timezone === "UTC" ? "UTC" : ""}`.trim(),
      ];
  return h.keyed("div")(
    String(schedule.id),
    [h.Class(ui.card)],
    [
      h.div(
        [h.Class(ui.cardWhen)],
        [
          h.span([h.Class(ui.cardCountdown)], [next]),
          h.span([h.Class(`${ui.muted} ${ui.mono}`)], [at]),
        ],
      ),
      h.div(
        [h.Class(ui.cardBody)],
        [
          h.div(
            [h.Class(ui.cardHead)],
            [
              h.span([h.Class(ui.badge)], [info.kind]),
              h.span([h.Class(ui.strong)], [info.cadence]),
              h.span([h.Class(`${ui.muted} ${ui.mono}`)], [`#${schedule.id}`]),
            ],
          ),
          h.div([h.Class(ui.clamp3)], [schedule.prompt]),
          h.div(
            [h.Class(ui.cardFoot)],
            [
              h.span(
                [h.Class(`${ui.muted} ${ui.mono}`)],
                [info.kind === "cron" ? `${info.detail} · ${info.timezone}` : info.detail],
              ),
              actionButton(model, "cancel", schedule.id, "Cancel", h),
            ],
          ),
        ],
      ),
    ],
  );
};

export const schedulesView = (model: Model, channel: string, h: H): Html =>
  remote(schedulesQuery.read(model.schedules, { channel }), h, skeletonView(h, 1), (rows) =>
    Array.match(rows, {
      onEmpty: () => emptyView("No active schedules.", h),
      onNonEmpty: (schedules) =>
        h.div(
          [h.Class(ui.stack)],
          [
            h.p(
              [h.Class(ui.muted)],
              [
                `${schedules.length} active, soonest first. Times are in each schedule's own time zone.`,
              ],
            ),
            h.div(
              [h.Class(ui.cards)],
              Array.map(Array.sort(schedules, soonestFirst), (schedule) =>
                scheduleCard(model, schedule, h),
              ),
            ),
          ],
        ),
    }),
  );
