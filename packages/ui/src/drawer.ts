import { drawer } from "@ui-sdk/core/drawer";
import { Schema } from "effect";
import { type Component, makeParts } from "./core.ts";
import { primitiveOf } from "./internal/render.ts";
import { popupCompletions, popupFields, popupFold, popupInit } from "./popup.ts";

export const State = Schema.Struct({
  ...popupFields,
  /** The edge it opens from. */
  side: Schema.Literals(["top", "right", "bottom", "left"]),
});
export type State = typeof State.Type;

export const init = (state: { key: string; open?: boolean; side?: State["side"] }): State => ({
  ...popupInit(state),
  side: state.side ?? "right",
});

type Slot = "trigger" | "backdrop" | "viewport" | "content" | "title" | "close";

export const component: Component<State, Slot> = {
  name: "drawer",
  primitive: primitiveOf(drawer),
  state: State,
  key: (state) => state.key,
  options: (state) => ({ open: state.open, side: state.side }),
  controlled: ["open"],
  callbacks: { onOpenChange: "open" },
  completions: popupCompletions,
  renderState: (state) => ({ mounted: state.mounted }),
  fold: popupFold,
  tags: {
    trigger: "button",
    backdrop: "div",
    viewport: "div",
    content: "div",
    title: "h2",
    close: "button",
  },
  bound: ["trigger", "backdrop", "viewport", "content", "title", "close"],
};

export const parts = makeParts(component);
