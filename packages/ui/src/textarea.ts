import { textarea } from "@ui-sdk/core/input";
import { Predicate } from "effect";
import type { Attribute, Html, HtmlBuilder, TextareaAttribute } from "foldkit/html";
import { type Component, makeParts, Message, type PartsConfig } from "./core.ts";
import { init, State, textValue } from "./input.ts";
import type { PartProps } from "./internal/render.ts";
import { primitiveOf } from "./internal/render.ts";

export { init, State };

type Slot = "root";

// `h.textarea` takes no children and no InnerHTML, so the core part is not built here. The
// element is made in `parts` from the part's attributes, and nothing binds: growing with the text
// is CSS (`field-sizing: content`), and the text is Foldkit's, through `typed`.
export const component: Component<State, Slot> = {
  ...textValue,
  name: "textarea",
  primitive: primitiveOf(textarea),
  bound: [],
};

const base = makeParts(component);

export const parts = <AppMessage>(
  state: State,
  h: HtmlBuilder<AppMessage>,
  config: PartsConfig<AppMessage>,
) => {
  const core = base(state, h, config);
  return {
    root: (props: PartProps = {}, attributes: ReadonlyArray<Attribute<AppMessage>> = []): Html =>
      h.textarea(
        [
          ...core.attributes("root", props),
          h.Key(`textarea:${state.key}`),
          h.Value(state.value),
          h.OnInput((value: string) =>
            config.toMessage(
              Message.TypedUiText({ component: component.name, key: state.key, value }),
            ),
          ),
          ...attributes,
        ].filter(
          (attribute): attribute is TextareaAttribute<AppMessage> =>
            !Predicate.isTagged(attribute, "InnerHTML"),
        ),
      ),
    attributes: core.attributes,
  };
};
