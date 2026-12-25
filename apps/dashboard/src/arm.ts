import { Option } from "effect";
import { modifyFields } from "foldkit/struct";
import { Confirmation } from "@mizook/ui/confirmation";

import type { Model } from "./model.ts";

/** The first click of a two-click delete: the button asks, and any old notice goes. */
export const arm = (model: Model, key: string): { readonly model: Model } => ({
  model: modifyFields(model, {
    armed: () => Confirmation.Armed({ key }),
    notice: () => Option.none(),
  }),
});
