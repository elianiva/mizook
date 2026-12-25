// @vitest-environment happy-dom
import { Context, Effect, Layer, Option, Predicate } from "effect";
import { Command, given, message, model, story } from "foldkit/story";
import { expect, test } from "vite-plus/test";
import { Dialog, Select, Message, specOf, syncUiState, Ui, UiRegistry } from "./index.ts";
import { attach, LOCK_MARKER } from "./internal/bind.ts";
import { findRegistry } from "./registry.ts";
import { bindingOf } from "./core.ts";

const change = (component: string, key: string, snapshot: Record<string, unknown>) =>
  Message.ChangedUiState({ component, key, snapshot, reason: "test" });

test("the facade folds a Message into the one component it names, and returns one sync Command", () => {
  const ui = Ui.define({
    people: Select.component,
    help: Dialog.component,
    faq: Dialog.component,
  });
  const start = {
    people: Select.init({ key: "people", items: [{ value: "a", label: "Ada" }] }),
    help: Dialog.init({ key: "help" }),
    faq: Dialog.init({ key: "faq" }),
  };
  const result = ui.update(start, change("dialog", "faq", { open: true }));
  expect(result.model.faq.open).toBe(true);
  expect(result.model.help).toBe(start.help);
  expect(result.model.people).toBe(start.people);
  expect(result.commands).toHaveLength(1);
  expect(ui.update(result.model, Message.CompletedUiSync()).commands).toEqual([]);
});

test("an app can step out of the facade: one component, wired by hand", () => {
  type Model = { readonly help: Dialog.State };
  const update = (m: Model, msg: Message) => {
    // A sync's own completion must not start another one.
    if (Predicate.isTagged(msg, "CompletedUiSync")) return { model: m, commands: [] };
    const help = Dialog.update(m.help, msg);
    return {
      model: { help },
      commands: [syncUiState({ specs: [specOf(Dialog.component, help)] })],
    };
  };
  story(
    update,
    given<Model>({ help: Dialog.init({ key: "help" }) }),
    message(change("dialog", "help", { open: true })),
    Command.resolveAll([syncUiState, Message.CompletedUiSync()]),
    model((m) => expect(m.help.open).toBe(true)),
  );
});

test("the registry is a Resource: Commands reach it, and closing the scope releases it", async () => {
  const state = Dialog.init({ key: "help", open: true });
  const parent = document.body.appendChild(document.createElement("div"));
  const container = parent.appendChild(document.createElement("div"));
  const registry = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const context = yield* Layer.build(Ui.layerOf([Dialog.component], container).layer);
        const found = Context.get(context, UiRegistry);
        // A Mount reaches the same registry through the container.
        expect(findRegistry(container)).toEqual(Option.some(found));
        const el = document.createElement("button");
        document.body.append(el);
        attach(
          found,
          "dialog",
          bindingOf(Dialog.component),
          "help",
          state,
          "trigger",
          {},
          el,
          () => {},
        );
        const sync = syncUiState({ specs: [specOf(Dialog.component, { ...state, open: false })] });
        yield* sync.effect.pipe(Effect.provideContext(context));
        expect(found.entries.get("dialog:help")?.instance.get()).toMatchObject({ open: false });
        return found;
      }),
    ),
  );
  expect(registry.entries.size).toBe(0);
  expect(Option.isNone(findRegistry(container))).toBe(true);
  expect(document.documentElement.hasAttribute(LOCK_MARKER)).toBe(false);
});
