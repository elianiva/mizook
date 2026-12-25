import { input } from "@ui-sdk/core/input";
import { Schema } from "effect";
import { type Component, makeParts, type Parts, type PartsConfig } from "./core.ts";
import { withText } from "./form-inputs.ts";
import { primitiveOf } from "./internal/render.ts";
import type { HtmlBuilder } from "foldkit/html";

export const State = Schema.Struct({ key: Schema.String, value: Schema.String });
export type State = typeof State.Type;

export const init = (state: { key: string; value?: string }): State => ({
  key: state.key,
  value: state.value ?? "",
});

type Slot = "root";

/** What `input` and `textarea` share: one text value the Model owns. */
export const textValue = {
  state: State,
  key: (state) => state.key,
  options: (state) => ({ value: state.value }),
  controlled: ["value"],
  callbacks: { onValueChange: "value" },
  fold: (state, snapshot) => ({
    ...state,
    value: typeof snapshot["value"] === "string" ? snapshot["value"] : "",
  }),
  typed: (state, text) => ({ ...state, value: text }),
  text: "root",
  tags: { root: "input" },
} satisfies Omit<Component<State, Slot>, "name" | "primitive" | "bound">;

export const component: Component<State, Slot> = {
  ...textValue,
  name: "input",
  primitive: primitiveOf(input),
  bound: ["root"],
};

const base = makeParts(component);

export const parts = <AppMessage>(
  state: State,
  h: HtmlBuilder<AppMessage>,
  config: PartsConfig<AppMessage>,
): Parts<AppMessage, Slot> =>
  withText<AppMessage, Slot>(base(state, h, config), "root", h, state.value);
