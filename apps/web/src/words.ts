import { createHighlightsPlugin } from "@pierre/words/highlights";
import dark from "@pierre/highlights/themes/pierre-dark";
import light from "@pierre/highlights/themes/pierre-light";
import { safeHref } from "./markdown.ts";

const plugins = {
  code: createHighlightsPlugin({ themes: { light, dark }, defaultColor: "light-dark()" }),
};

// An answer can quote untrusted web content, so nothing in it may run. Words itself omits
// raw HTML. Links keep http, https and mailto; images keep https.
const urlTransform = (url: string, key: "href" | "src"): string | undefined =>
  safeHref(url, key === "src");

/** Options for the Words DOM renderer that draws replies. */
export const domOptions = { plugins, lineNumbers: false, urlTransform };
