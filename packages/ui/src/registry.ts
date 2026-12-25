// The registry is a Foldkit Resource, not a ManagedResource: its lifetime is the
// app's, not a Model condition. Commands `yield*` it, and the layer's finalizer
// closes it with the app's scope.
//
// Mounts cannot reach a Resource, for two reasons seen in foldkit 0.167:
//   - `Mount.define` types its requirement as Scope only, and at runtime the
//     context a Mount runs in holds Foldkit's own services (Dispatch,
//     MountTracker, Scope, ...) and none of the app's Resources.
//   - Resource layers are built lazily, on the first Command that needs one,
//     and the first render's Mounts run before that.
// So `layer(...)` creates the registry eagerly, when it is called, and records it
// on an element under a symbol. A Mount finds it by walking up from its own
// element. Foldkit replaces the container node with the view's root while the
// app runs, so the anchor is the container's parent, which stays.
//
// A Mount that finds no registry is loud (see `core.ts`), never silently inert.
//
// The walk stops at `body`. A bound element outside the anchor's subtree, for
// example one portaled out of it, finds nothing: see `portal.test.ts`.
import { Context, Effect, Layer, Option } from "effect";
import { type Binding, closeRegistry, makeRegistry, type Registry } from "./internal/bind.ts";

const REGISTRY = Symbol.for("foldlab.ui.registry");

/** Set on an element whose Mount found no registry. Visible in a DOM dump. */
export const UNBOUND_ATTRIBUTE = "data-foldlab-unbound";

const registryOn = (anchor: Element): Registry | undefined => Reflect.get(anchor, REGISTRY);

export class UiRegistry extends Context.Service<UiRegistry, Registry>()("foldlab/ui/Registry") {
  /** The Resource layer. `container` is the element the app renders into. */
  static readonly layer = (bindings: ReadonlyMap<string, Binding>, container: Element) => {
    // `body` is the walk's ceiling, so an app rendering into `body` anchors on it.
    const anchor =
      container === container.ownerDocument.body
        ? container
        : (container.parentElement ?? container);
    const registry = makeRegistry(bindings);
    Reflect.set(anchor, REGISTRY, registry);
    return Layer.effect(
      UiRegistry,
      Effect.acquireRelease(Effect.succeed(registry), () =>
        Effect.sync(() => {
          if (registryOn(anchor) === registry) Reflect.deleteProperty(anchor, REGISTRY);
          closeRegistry(registry);
        }),
      ),
    );
  };
}

/** The registry of the app that owns `element`. The walk stops at `body`. */
export const findRegistry = (element: Element): Option.Option<Registry> => {
  for (let node: Element | null = element; node !== null; node = node.parentElement) {
    const registry = registryOn(node);
    if (registry !== undefined) return Option.some(registry);
    if (node === node.ownerDocument.body) break;
  }
  return Option.none();
};
