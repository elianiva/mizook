import { createHtmlRenderer } from "@pierre/words/html";
import { expect, test } from "vite-plus/test";
import { domOptions } from "./words.ts";

/** A finished answer as HTML, with the options the app gives its DOM renderer. */
const render = (source: string): string => {
  const renderer = createHtmlRenderer(domOptions);
  try {
    return renderer.render(source, false, false).html as string;
  } finally {
    renderer.dispose();
  }
};

test("raw HTML from an answer is dropped", () => {
  const rendered = render("<img src=x onerror=alert(1)> and <script>alert(1)</script>");
  expect(rendered).not.toContain("<img src=x");
  expect(rendered).not.toContain("<script>");
  expect(rendered).not.toContain("onerror");
});

test("links keep http, https and mailto, and drop every other scheme", () => {
  const rendered = render(
    [
      "[http](http://example.com/a)",
      "[https](https://example.com/b)",
      "[mail](mailto:me@example.com)",
      "[script](javascript:alert(1))",
      "[data](data:text/html,hello)",
    ].join(" "),
  );
  expect(rendered).toContain('href="http://example.com/a"');
  expect(rendered).toContain('href="https://example.com/b"');
  expect(rendered).toContain('href="mailto:me@example.com"');
  expect(rendered).not.toContain("javascript:");
  expect(rendered).not.toContain("data:text/html");
});

test("an image needs https, and its alt and title text are escaped", () => {
  const rendered = render(
    '![a"b<c](https://example.com/a.png "a \\"title\\"") ![](http://example.com/b.png)',
  );
  expect(rendered).toContain('src="https://example.com/a.png"');
  expect(rendered).toContain('alt="a&quot;b&lt;c"');
  expect(rendered).toContain('title="a &quot;title&quot;"');
  expect(rendered).not.toContain("http://example.com/b.png");
});
