import { Marked } from "marked";

export const safeHref = (href: string, image: boolean): string | undefined => {
  if (!URL.canParse(href)) return undefined;
  const { protocol } = new URL(href);
  if (image) return protocol === "https:" ? href : undefined;
  return protocol === "https:" || protocol === "http:" || protocol === "mailto:" ? href : undefined;
};

export const marked = new Marked({ gfm: true, breaks: true });
