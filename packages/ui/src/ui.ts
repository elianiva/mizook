// The aggregate. A facade over the same pieces an app can wire by hand: each
// component's `State`, `init` and `component`, with `makeUpdate`, `specOf` and
// `syncUiState`. `define` only does the wiring that was identical in every app:
// one Model slice, one update that folds a ui Message through every component,
// one sync Command, and one registry layer.
import { Predicate, Schema } from "effect";
import { bindingOf, type Component, makeUpdate, Message, specOf, syncUiState } from "./core.ts";
import { UiRegistry } from "./registry.ts";

// `Component` is invariant in its State, so no other type admits every component.
/* oxlint-disable typescript/no-explicit-any */
type AnyComponent = Component<any, any>;
type StateOf<C> = C extends Component<infer State, any> ? State : never;
/* oxlint-enable typescript/no-explicit-any */
export type Entries = Readonly<Record<string, AnyComponent>>;
export type ModelOf<E extends Entries> = { readonly [K in keyof E]: StateOf<E[K]> };

/** The registry layer for a set of components. Hand-wired apps use it directly. */
export const layerOf = (components: ReadonlyArray<AnyComponent>, container: Element) =>
  UiRegistry.layer(
    new Map(components.map((component) => [component.name, bindingOf(component)])),
    container,
  );

export const define = <const E extends Entries>(entries: E) => {
  const names = Object.keys(entries) as Array<keyof E & string>;
  const updates = Object.fromEntries(names.map((name) => [name, makeUpdate(entries[name]!)]));

  // The one place the compiler is told what a runtime-built record holds: each
  // field is its component's own State schema.
  const Model = Schema.Struct(
    Object.fromEntries(names.map((name) => [name, entries[name]!.state])),
  ) as unknown as Schema.Codec<ModelOf<E>>;

  /**
   * Folds a ui Message through every component and returns the sync Command that
   * confirms the result into mounted instances. Compare `model` before and after
   * to react to a change, as the demo does for validation.
   */
  const update = (model: ModelOf<E>, message: Message) => {
    if (Predicate.isTagged(message, "CompletedUiSync")) {
      return { model, commands: [] as ReadonlyArray<ReturnType<typeof syncUiState>> };
    }
    const next = Object.fromEntries(
      names.map((name) => [name, updates[name]!(model[name], message)]),
    ) as ModelOf<E>;
    return {
      model: next,
      commands: [syncUiState({ specs: names.map((name) => specOf(entries[name]!, next[name])) })],
    };
  };

  return {
    Model,
    update,
    /** `container` is the element the app renders into. Returns `{ layer, anchorId }`. */
    layer: (container: Element) => layerOf(Object.values(entries), container),
  };
};
