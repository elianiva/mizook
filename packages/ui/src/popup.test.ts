import { expect, test } from "vite-plus/test";
import { Select } from "./index.ts";

// The lifecycle rule, once, for every popup: closing does not unmount; the completion does.
test("closing keeps the content mounted until the exit completes", () => {
  const open = { ...Select.init({ key: "s", items: [] }), open: true, mounted: true };
  const closing = Select.component.fold(open, { open: false });
  expect(closing).toMatchObject({ open: false, mounted: true });
  const done = Select.component.fold(closing, { open: false, mounted: false });
  expect(done).toMatchObject({ open: false, mounted: false });
});

test("a select records the value chosen", () => {
  const items = [{ value: "a", label: "A" }];
  const chosen = Select.component.fold(Select.init({ key: "s", items }), {
    value: "a",
    open: false,
  });
  expect(chosen.value).toBe("a");
  expect(Select.labelOf(chosen, "a")).toBe("A");
});
