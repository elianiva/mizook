// @vitest-environment happy-dom
// Cross-cutting behaviours: render swap, controllers, change reasons, uncontrolled
// entries, and the page-level modules (agent, shortcuts, overlays, preferences).
import { Scene } from "foldkit/test";
import { afterEach, expect, test } from "vite-plus/test";
import { Dialog, Message, Select, Ui } from "./index.ts";
import { bindingOf, defineComponent, makeUpdate } from "./core.ts";
import { resolveBinds } from "./testing.ts";
import { attach, type Change, liveInstance, makeRegistry, type Registry } from "./internal/bind.ts";

afterEach(() => {
  document.body.replaceChildren();
});

// ── render swap ─────────────────────────────────────────────────────────────

type SwapModel = { readonly help: Dialog.State };
const swapView = (model: SwapModel, h: Parameters<typeof Dialog.parts<unknown>>[1]) => {
  const dialog = Dialog.parts(model.help, h, { toMessage: (message: unknown) => message });
  return {
    title: "swap",
    body: h.div(
      [],
      [
        dialog.trigger({}, [], ["plain"]),
        dialog.trigger({}, [h.Href("/b")], ["link"], { render: "a" }),
      ],
    ),
  };
};

test("a part renders as another element with the same attributes and the same Mount", () => {
  Scene.scene(
    { update: (model: SwapModel) => ({ model, commands: [] }), view: swapView as never },
    Scene.given({ help: Dialog.init({ key: "help" }) }),
    Scene.tap((sim) => expect(sim.mounts).toHaveLength(2)),
    resolveBinds((message) => message),
    Scene.expect(Scene.selector('button[data-slot="dialog-trigger"]')).toExist(),
    Scene.expect(Scene.selector('a[data-slot="dialog-trigger"]')).toHaveAttr("href", "/b"),
    Scene.expect(Scene.selector('a[data-slot="dialog-trigger"]')).toHaveAttr(
      "aria-haspopup",
      "dialog",
    ),
    Scene.expect(Scene.selector("a[type]")).not.toExist(),
  );
});

const mounted = (
  registry: Registry,
  component: typeof Dialog.component,
  changes: Array<Change>,
) => {
  const el = document.body.appendChild(document.createElement("button"));
  return attach(
    registry,
    component.name,
    bindingOf(component),
    "help",
    Dialog.init({ key: "help" }),
    "trigger",
    {},
    el,
    (change) => changes.push(change),
  );
};

// ── change reasons ──────────────────────────────────────────────────────────

test("the reason reaches the guard, and a veto is details.cancel()", () => {
  const seen: Array<string> = [];
  const guarded = defineComponent({
    ...Dialog.component,
    guard: (_state, _snapshot, reason) => {
      seen.push(reason);
      return reason !== "escape-key";
    },
  });
  const registry = makeRegistry(new Map());
  const changes: Array<Change> = [];
  mounted(registry, guarded, changes);
  const api = liveInstance(registry, "dialog", "help")!.api as {
    setOpen: (open: boolean, details: { reason: string }) => void;
  };
  api.setOpen(true, { reason: "escape-key" });
  api.setOpen(true, { reason: "item-press" });
  expect(seen).toEqual(["escape-key", "item-press"]);
  expect(changes.map((c) => [c.reason, c.refused])).toEqual([
    ["escape-key", true],
    ["item-press", false],
  ]);
});

test("the reason reaches fold through update", () => {
  const seen: Array<string | undefined> = [];
  const logged = defineComponent({
    ...Dialog.component,
    fold: (state, snapshot, reason) => {
      seen.push(reason);
      return Dialog.component.fold(state, snapshot);
    },
  });
  const state = Dialog.init({ key: "help" });
  makeUpdate(logged)(
    state,
    Message.ChangedUiState({
      component: "dialog",
      key: "help",
      snapshot: { open: true },
      reason: "item-press",
    }),
  );
  expect(seen).toEqual(["item-press"]);
});

// ── uncontrolled entries ────────────────────────────────────────────────────

test("an uncontrolled entry folds its own state and is never synced back", () => {
  const change = Message.ChangedUiState({
    component: "dialog",
    key: "faq",
    snapshot: { open: true },
    reason: "item-press",
  });
  const entries = { faq: Dialog.component, help: Select.component };
  const start = { faq: Dialog.init({ key: "faq" }), help: Select.init({ key: "help", items: [] }) };
  const own = Ui.define(entries, { uncontrolled: ["faq"] }).update(start, change);
  expect(own.model.faq.open).toBe(true);
  expect(own.commands).toHaveLength(1);
  const both = Ui.define(entries, { uncontrolled: ["faq", "help"] }).update(start, change);
  expect(both.model.faq.open).toBe(true);
  expect(both.commands).toEqual([]);
});
