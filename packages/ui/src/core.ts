import { Effect, Option, Queue, Schema, Stream } from "effect";
import { Command, Mount } from "foldkit";
import type { Attribute, Html, HtmlBuilder } from "foldkit/html";
import { defineMessageUnion } from "foldkit/message";
import { attach, type Binding, type Change, isDev, type Snapshot, sync } from "./internal/bind.ts";
import { findRegistry, UiRegistry, UNBOUND_ATTRIBUTE } from "./registry.ts";
import { type Attrs, type PartProps, type Primitive, renderPhase } from "./internal/render.ts";

// ── Messages ────────────────────────────────────────────────────────────────

/** `component` + `key` say whose state a Message is about. */
export const Message = defineMessageUnion({
  /**
   * An instance accepted a change. Carries every controlled option of that
   * instance, not one pair, so applying it is idempotent and order-independent.
   * `reason` says why, for logs and Foldkit DevTools, never for rebuilding state.
   */
  ChangedUiState: {
    component: Schema.String,
    key: Schema.String,
    snapshot: Schema.Record(Schema.String, Schema.Unknown),
    reason: Schema.String,
  },
  /** Text typed into an input Foldkit owns. Core never sees it. */
  TypedUiText: { component: Schema.String, key: Schema.String, value: Schema.String },
  CompletedUiSync: {},
});
export type Message = typeof Message.Type;

// ── Component description ───────────────────────────────────────────────────

export type Tag =
  | "div"
  | "nav"
  | "button"
  | "input"
  | "img"
  | "a"
  | "label"
  | "span"
  | "ul"
  | "li"
  | "p"
  | "h2"
  | "h3"
  | "section"
  | "header"
  | "footer"
  | "form"
  | "ol"
  | "h1"
  | "h4"
  | "fieldset"
  | "legend"
  | "output";

export type Component<State, Slot extends string> = Readonly<{
  /** `data-slot` prefix and registry name. */
  name: string;
  primitive: Primitive;
  /** Schema of the slice of Model this component owns. */
  state: Schema.Codec<State>;
  /** Stable identity. Comes from the Model, never from a counter. */
  key: (state: State) => string;
  /** Model state to ui-sdk options. Pure. */
  options: (state: State) => Readonly<Record<string, unknown>>;
  /** Option names the Model controls (ui-sdk's `controlled`). */
  controlled: ReadonlyArray<string>;
  /** ui-sdk callback option to the controlled option it asks to change. */
  callbacks: Readonly<Record<string, string>>;
  /** Completion callbacks to the snapshot key they set (`onOpenChangeComplete: 'mounted'`). */
  completions?: Readonly<Record<string, string>>;
  /** Internal ui-sdk state the Model owns, patched over a fresh instance in the render phase. */
  renderState?: (state: State) => Readonly<Record<string, unknown>>;
  /** State after a snapshot of controlled options lands. Pure and idempotent. */
  fold: (state: State, snapshot: Snapshot) => State;
  /** State after text is typed into the `text` slot. */
  typed?: (state: State, text: string) => State;
  /** The slot whose text entry Foldkit owns: `h.Value` and `h.OnInput`, no core `input` handler. */
  text?: Slot;
  tags: Readonly<Record<Slot, Tag>>;
  /** Slots that need a live element: handlers, focus, observers. The rest stay pure. */
  bound: ReadonlyArray<Slot>;
}>;

/** Pure and global-free: the Binding the registry holds for a component. */
export const bindingOf = <State, Slot extends string>(
  component: Component<State, Slot>,
): Binding => {
  const decode = Schema.decodeUnknownSync(component.state);
  return {
    primitive: component.primitive,
    options: (state) => component.options(decode(state)),
    controlled: component.controlled,
    callbacks: component.callbacks,
    completions: component.completions ?? {},
    fold: (state, snapshot) => component.fold(decode(state), snapshot),
    foldkitEvents: component.text === undefined ? {} : { [component.text]: ["input"] },
  };
};

/**
 * Applies a Message to one component's state. It returns the same object when
 * the Message is about another instance. Skip calling it to refuse a change;
 * `syncUiState` then reverts the instance.
 */
export const makeUpdate =
  <State, Slot extends string>(component: Component<State, Slot>) =>
  (state: State, message: Message): State => {
    const aboutThis = (target: { readonly component: string; readonly key: string }) =>
      target.component === component.name && target.key === component.key(state);
    return Message.match<State>(message, {
      CompletedUiSync: () => state,
      TypedUiText: (typed) =>
        aboutThis(typed) ? (component.typed?.(state, typed.value) ?? state) : state,
      ChangedUiState: (changed) =>
        aboutThis(changed) ? component.fold(state, changed.snapshot) : state,
    });
  };

// ── Bind phase: Mount ───────────────────────────────────────────────────────

// Args are frozen when the element is inserted. They say which part this is
// and seed the instance; later Model changes arrive through `syncUiState`.
export const BindPart = Mount.defineStream("BindUiPart", {
  args: {
    component: Schema.String,
    key: Schema.String,
    slot: Schema.String,
    props: Schema.Record(Schema.String, Schema.Unknown),
    state: Schema.Unknown,
    /** The app id the part was rendered with (`PartsConfig.anchor`). Empty: the lone registry. */
    anchor: Schema.String,
  },
  messages: [Message],
  // The registry check runs before the Stream exists, so a failure in dev is the
  // Mount's own failure (Foldkit logs it as an unhandled Mount failure). Inside
  // `Stream.callback` it would die in a forked fiber and the Stream would hang.
  execute: ({ element, component, key, slot, props, state, anchor }) =>
    Stream.unwrap(
      Effect.gen(function* () {
        // A Mount cannot `yield*` the Resource: its static requirement is only
        // Scope, and the context it runs in holds Foldkit's own services, not the
        // app's Resources. The layer leaves the same registry on an element above
        // the app, and the Mount finds it from its own element.
        const registry = findRegistry(element, anchor);
        const binding = Option.flatMap(registry, (r) =>
          Option.fromNullishOr(r.bindings.get(component)),
        );
        if (
          Option.isNone(registry) ||
          Option.isNone(binding) ||
          !(element instanceof HTMLElement)
        ) {
          // A control that binds nothing looks like a hung app. Say so in the DOM,
          // where a dump shows it, and fail loudly in dev.
          const unbound = `${component}:${slot}`;
          element.setAttribute(UNBOUND_ATTRIBUTE, unbound);
          const reason = Option.isNone(registry)
            ? "no registry above this element for its anchor (is kit.layer(container) provided, and is the part inside the anchor's subtree?)"
            : Option.isNone(binding)
              ? `the registry has no binding for "${component}"`
              : "the element is not an HTMLElement";
          const message = `[foldlab] ${unbound} is unbound: ${reason}.`;
          if (isDev()) return yield* Effect.die(new Error(message));
          console.error(message);
          return Stream.empty;
        }
        return Stream.callback<Message>((queue) =>
          Effect.gen(function* () {
            yield* Effect.acquireRelease(
              Effect.sync(() =>
                attach(
                  registry.value,
                  component,
                  binding.value,
                  key,
                  state,
                  slot,
                  props,
                  element,
                  (change: Change) => {
                    Queue.offerUnsafe(
                      queue,
                      Message.ChangedUiState({
                        component,
                        key,
                        snapshot: change.snapshot,
                        reason: change.reason,
                      }),
                    );
                  },
                ),
              ),
              (release) => Effect.sync(release),
            );
            return yield* Effect.never;
          }),
        );
      }),
    ),
});

// ── Bind phase: Model -> instance ───────────────────────────────────────────

const Spec = Schema.Struct({ component: Schema.String, key: Schema.String, state: Schema.Unknown });
type Spec = typeof Spec.Type;

/** Describes one component's Model slice for `syncUiState`. */
export const specOf = <State, Slot extends string>(
  component: Component<State, Slot>,
  state: State,
): Spec => ({ component: component.name, key: component.key(state), state });

/**
 * Confirms the Model's ui state into the mounted instances. Return it from
 * `update` after every Message that can change ui state. It is a confirmation
 * when the instance already acked the change, and a revert when `update`
 * refused it. A part that is not mounted ignores it.
 */
export const syncUiState = Command.define("SyncUiState", {
  args: { specs: Schema.Array(Spec) },
  messages: [Message.CompletedUiSync],
  execute: ({ specs }) =>
    Effect.gen(function* () {
      const registry = yield* UiRegistry;
      for (const spec of specs) sync(registry, spec.component, spec.key, spec.state);
      return Message.CompletedUiSync();
    }),
});

// ── Render phase: parts ─────────────────────────────────────────────────────

export type PartsConfig<AppMessage> = Readonly<{
  /** Wraps ui-sdk's Message into the app's. */
  toMessage: (message: Message) => AppMessage;
  /** The container id of the app, when several apps share one parent. See `registry.ts`. */
  anchor?: string;
}>;

export type Part<AppMessage> = (
  props: PartProps,
  attributes?: ReadonlyArray<Attribute<AppMessage>>,
  children?: ReadonlyArray<Html | string>,
) => Html;

export type Parts<AppMessage, Slot extends string> = Readonly<Record<Slot, Part<AppMessage>>> &
  Readonly<{
    /**
     * One part's computed attributes, for wiring it onto an element you render
     * yourself.
     */
    attributes: (slot: Slot, props?: PartProps) => ReadonlyArray<Attribute<AppMessage>>;
  }>;

const toAttributes = <AppMessage>(
  h: HtmlBuilder<AppMessage>,
  attrs: Attrs,
): ReadonlyArray<Attribute<AppMessage>> => {
  const result: Array<Attribute<AppMessage>> = [];
  for (const [name, value] of Object.entries(attrs)) {
    if (value === undefined) continue;
    result.push(name === "value" ? h.Value(value) : h.Attribute(name, value));
  }
  return result;
};

export const makeParts =
  <State, Slot extends string>(component: Component<State, Slot>) =>
  <AppMessage>(
    state: State,
    h: HtmlBuilder<AppMessage>,
    config: PartsConfig<AppMessage>,
  ): Parts<AppMessage, Slot> => {
    const key = component.key(state);
    const rendered = renderPhase(
      component.primitive,
      { ...component.options(state), id: key },
      component.renderState?.(state),
    );
    const part =
      (slot: Slot): Part<AppMessage> =>
      (props, attributes = [], children = []) => {
        const tag = component.tags[slot];
        if (!rendered.present(slot, props)) return h.empty;
        const mount = component.bound.includes(slot)
          ? [
              h.OnMount(
                Mount.mapMessage(
                  BindPart({
                    component: component.name,
                    key,
                    slot,
                    props,
                    state,
                    anchor: config.anchor ?? "",
                  }),
                  config.toMessage,
                ),
              ),
            ]
          : [];
        const typed =
          slot === component.text
            ? [
                h.OnInput((value: string) =>
                  config.toMessage(Message.TypedUiText({ component: component.name, key, value })),
                ),
              ]
            : [];
        const all = [
          ...toAttributes(h, rendered.attrs(slot, props)),
          ...typed,
          // Always keyed. A Mount runs once, when its element is inserted, and Foldkit
          // patches a same-tag sibling in place. Without a key, a part from another
          // component (after a page change) reuses this element and keeps the old binding.
          h.Key(`${component.name}:${key}:${slot}:${tag}:${JSON.stringify(props)}`),
          ...attributes,
          ...mount,
        ];
        return tag === "input" ? h.input(all) : tag === "img" ? h.img(all) : h[tag](all, children);
      };
    const attributes = (slot: Slot, props: PartProps = {}) =>
      toAttributes(h, rendered.attrs(slot, props));
    const built = Object.fromEntries(
      (Object.keys(component.tags) as Array<Slot>).map((slot) => [slot, part(slot)]),
    );
    return { ...(built as Record<Slot, Part<AppMessage>>), attributes };
  };
