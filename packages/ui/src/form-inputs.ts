import type { Attribute, Html, HtmlBuilder } from "foldkit/html";
import type { Parts } from "./core.ts";

/**
 * Makes one slot of a text control show `text`. Core writes no `value`, so the
 * Model's text goes in as an attribute after the slot's own.
 */
export const withText = <AppMessage, Slot extends string>(
  parts: Parts<AppMessage, Slot>,
  slot: Slot,
  h: HtmlBuilder<AppMessage>,
  text: string,
): Parts<AppMessage, Slot> => ({
  ...parts,
  [slot]: (
    props: Parameters<Parts<AppMessage, Slot>[Slot]>[0],
    attributes: ReadonlyArray<Attribute<AppMessage>> = [],
    children: ReadonlyArray<Html | string> = [],
  ) => parts[slot](props, [...attributes, h.Value(text)], children),
});
