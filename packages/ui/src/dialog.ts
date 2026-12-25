import { dialog } from "@ui-sdk/core/dialog";
import { Schema } from "effect";
import { type Component, makeParts } from "./core.ts";
import { primitiveOf } from "./internal/render.ts";
import { popupCompletions, popupFields, popupFold, popupInit } from "./popup.ts";

export const State = Schema.Struct(popupFields);
export type State = typeof State.Type;
export const init = popupInit;

type Slot = "backdrop" | "content" | "title";

export const component: Component<State, Slot> = {
  name: "dialog",
  primitive: primitiveOf(dialog),
  state: State,
  key: (state) => state.key,
  options: (state) => ({ open: state.open }),
  controlled: ["open"],
  callbacks: { onOpenChange: "open" },
  completions: popupCompletions,
  renderState: (state) => ({ mounted: state.mounted }),
  fold: popupFold,
  tags: { backdrop: "div", content: "div", title: "h2" },
  bound: ["backdrop", "content", "title"],
};

export const parts = makeParts(component);
