import type { ViewBudget } from "./types.ts";

export const MAX_NODE_UTF8_BYTES = 512;
export const CHAT_BUDGET: ViewBudget = { hi: 128_000, lo: 64_000 };
export const COMPACTION_BUDGET: ViewBudget = { hi: 32_000, lo: 16_000 };
export const MAX_MESSAGE_BYTES = 30_000;
export const TOOL_OUTPUT_MAX_CHARS = 30_000;
export const MAX_PARALLEL_COMPACTION_CALLS = 8;
export const MAX_UNBUILT_LEAVES_BEFORE_NEXT_LEAF = 8;
export const ATTEMPTS_TO_FIT_LINE_IN_NODE = 5;
export const VIEW_LINES_PER_CACHE_BLOCK = 4;
export const PLACEHOLDER = "(not summarized yet: zoom it)";
