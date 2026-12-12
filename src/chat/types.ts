export type WebTurnResult =
  /** `running` is whether a turn runs in the place now: false for a repeat that already finished. */
  | { readonly ok: true; readonly folded: boolean; readonly running: boolean }
  | { readonly ok: false; readonly reason: string };
