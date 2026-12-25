// @vitest-environment happy-dom
// The Mount's side of the registry: finding it, and failing loudly when it cannot.
import { Effect, Exit, Fiber, Option, Stream } from "effect";
import { liveViewStateChanges } from "foldkit/mount";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { Dialog, BindPart, Ui } from "./index.ts";
import { findRegistry, UNBOUND_ATTRIBUTE } from "./registry.ts";

const part = (element: HTMLElement) =>
  Stream.runDrain(
    BindPart({
      component: "dialog",
      key: "help",
      slot: "trigger",
      props: {},
      state: Dialog.init({ key: "help" }),
    }).f(element, liveViewStateChanges),
  );

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/** A parent in the document, with a container and the root the app "rendered" beside it. */
const mountApp = () => {
  const parent = document.body.appendChild(document.createElement("div"));
  const container = parent.appendChild(document.createElement("div"));
  Ui.layerOf([Dialog.component], container);
  const root = parent.appendChild(document.createElement("main"));
  return { trigger: root.appendChild(document.createElement("button")) };
};

afterEach(() => {
  vi.unstubAllEnvs();
  document.body.replaceChildren();
});

test("a Mount with no registry marks its element and fails in dev", async () => {
  const el = document.body.appendChild(document.createElement("button"));
  const exit = await Effect.runPromiseExit(part(el));
  expect(Exit.isFailure(exit)).toBe(true);
  expect(el.getAttribute(UNBOUND_ATTRIBUTE)).toBe("dialog:trigger");
});

test("outside dev it marks the element and logs, and does not throw", async () => {
  vi.stubEnv("DEV", false);
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const el = document.body.appendChild(document.createElement("button"));
  const exit = await Effect.runPromiseExit(part(el));
  expect(Exit.isSuccess(exit)).toBe(true);
  expect(el.getAttribute(UNBOUND_ATTRIBUTE)).toBe("dialog:trigger");
  expect(error).toHaveBeenCalledTimes(1);
  error.mockRestore();
});

test("a part under the app's container binds to its registry", async () => {
  const app = mountApp();
  const fiber = Effect.runFork(part(app.trigger));
  await tick();
  expect(app.trigger.hasAttribute(UNBOUND_ATTRIBUTE)).toBe(false);
  const registry = findRegistry(app.trigger);
  expect(Option.isSome(registry)).toBe(true);
  await Effect.runPromise(Fiber.interrupt(fiber));
});

test("an app rendering into body anchors on body, the ceiling of the walk", async () => {
  Ui.layerOf([Dialog.component], document.body);
  const root = document.body.appendChild(document.createElement("main"));
  const trigger = root.appendChild(document.createElement("button"));
  const fiber = Effect.runFork(part(trigger));
  await tick();
  expect(trigger.hasAttribute(UNBOUND_ATTRIBUTE)).toBe(false);
  await Effect.runPromise(Fiber.interrupt(fiber));
  Reflect.deleteProperty(document.body, Symbol.for("foldlab.ui.registry"));
});
