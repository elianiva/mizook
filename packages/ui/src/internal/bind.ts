// Bind phase. The only file that attaches a live ui-sdk instance to an element.
// Instances live in a `Registry`, outside the Model, keyed by the key the Model
// carries. An entry is created by the first part that mounts and destroyed when
// the last one unmounts. A Registry is a value: the app provides one as a
// Foldkit Resource (see `registry.ts`), and a test makes its own. This module
// holds no mutable state of its own.
import type { PrimitiveInstance } from "@ui-sdk/core";
import { bind } from "@ui-sdk/core/renderer";
import type { PartProps, Primitive } from "./render.ts";

/** The controlled options of one instance, by ui-sdk option name. */
export type Snapshot = Readonly<Record<string, unknown>>;
export type Change = Readonly<{ snapshot: Snapshot; reason: string }>;

export type Binding = Readonly<{
  primitive: Primitive;
  /** Model state in, ui-sdk options out. Pure. */
  options: (state: unknown) => Readonly<Record<string, unknown>>;
  /** Option names the Model controls. */
  controlled: ReadonlyArray<string>;
  /** ui-sdk callback option to the controlled option it asks to change. */
  callbacks: Readonly<Record<string, string>>;
  /** Completion callbacks (`onOpenChangeComplete`): callback option to the snapshot key it sets. */
  completions: Readonly<Record<string, string>>;
  /** State after a snapshot lands. Pure and idempotent. */
  fold: (state: unknown, snapshot: Snapshot) => unknown;
  /** DOM events Foldkit owns on a slot, so core does not attach them. */
  foldkitEvents: Readonly<Record<string, ReadonlyArray<string>>>;
}>;

type Entry = {
  instance: PrimitiveInstance;
  readonly key: string;
  readonly binding: Binding;
  readonly sinks: Set<(change: Change) => void>;
  /** What the instance currently believes: the Model's state, plus changes it acked itself. */
  state: unknown;
  leases: number;
  /** One binding per element. Attaching the same element again replaces the old one. */
  readonly bound: WeakMap<Element, () => void>;
};

/** Everything the bind phase owns. One per app, and one per test. */
export type Registry = Readonly<{
  /** Component name to Binding. Built from the components the app declares. */
  bindings: ReadonlyMap<string, Binding>;
  entries: Map<string, Entry>;
}>;

export const makeRegistry = (bindings: ReadonlyMap<string, Binding>): Registry => ({
  bindings,
  entries: new Map(),
});

export const isDev = () => import.meta.env?.DEV === true;

const registryKey = (component: string, key: string) => `${component}:${key}`;

const snapshotOf = (binding: Binding, state: unknown): Snapshot => {
  const options = binding.options(state);
  return Object.fromEntries(binding.controlled.map((name) => [name, options[name]]));
};

const optionsOf = (entry: Entry) => {
  const { binding } = entry;
  // Ack first, then tell the app: a second interaction in the same tick reads
  // the acked value, and the Message carries everything `update` needs.
  const callback = (option: string) => (value: unknown, details?: { reason?: string }) => {
    const reason = details?.reason ?? "unknown";
    const next = { ...snapshotOf(binding, entry.state), [option]: value };
    const [sink] = entry.sinks;
    entry.state = binding.fold(entry.state, next);
    entry.instance.setOptions(optionsOf(entry));
    sink?.({ snapshot: snapshotOf(binding, entry.state), reason });
  };
  const callbacks = Object.fromEntries(
    Object.entries(binding.callbacks).map(([name, option]) => [name, callback(option)]),
  );
  // A completion is not a request: the instance already finished, and the Model learns of it.
  const completion = (key: string) => (value: unknown, details?: { reason?: string }) => {
    const next = { ...snapshotOf(binding, entry.state), [key]: value };
    const reason = details?.reason ?? "complete";
    entry.state = binding.fold(entry.state, next);
    const [sink] = entry.sinks;
    sink?.({ snapshot: next, reason });
  };
  const completions = Object.fromEntries(
    Object.entries(binding.completions).map(([name, key]) => [name, completion(key)]),
  );
  return { ...binding.options(entry.state), ...callbacks, ...completions, id: entry.key };
};

export const attach = (
  registry: Registry,
  component: string,
  binding: Binding,
  key: string,
  state: unknown,
  slot: string,
  props: PartProps,
  element: HTMLElement,
  sink: (change: Change) => void,
): (() => void) => {
  const id = registryKey(component, key);
  let entry = registry.entries.get(id);
  if (entry === undefined) {
    const created: Entry = {
      // Assigned on the next line: the options it is built from close over `created`.
      instance: undefined as unknown as PrimitiveInstance,
      key,
      binding,
      sinks: new Set(),
      state,
      leases: 0,
      bound: new WeakMap(),
    };
    created.instance = binding.primitive(optionsOf(created));
    registry.entries.set(id, created);
    entry = created;
  }
  const held = entry;
  held.leases++;
  held.sinks.add(sink);
  // Lease first, so replacing a binding never takes the count to zero.
  held.bound.get(element)?.();
  const events = binding.foldkitEvents[slot];
  const unbind = bind(
    held.instance.part(slot, props),
    element,
    events === undefined ? undefined : { by: "framework", attaches: events },
  );
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    unbind();
    if (held.bound.get(element) === release) held.bound.delete(element);
    held.sinks.delete(sink);
    if (--held.leases === 0) {
      held.instance.destroy();
      if (registry.entries.get(id) === held) registry.entries.delete(id);
    }
  };
  held.bound.set(element, release);
  return release;
};

/** The live instance for a key, if any part of it is mounted. */
export const liveInstance = (registry: Registry, component: string, key: string) =>
  registry.entries.get(registryKey(component, key))?.instance;

/** Destroys every instance. Runs when the app's scope closes. */
export const closeRegistry = (registry: Registry) => {
  for (const entry of registry.entries.values()) entry.instance.destroy();
  registry.entries.clear();
};

/** Model to instance. Confirms what the instance acked, or reverts it when `update` refused. */
export const sync = (registry: Registry, component: string, key: string, state: unknown) => {
  const entry = registry.entries.get(registryKey(component, key));
  if (entry === undefined) return;
  entry.state = state;
  entry.instance.setOptions(optionsOf(entry));
};
