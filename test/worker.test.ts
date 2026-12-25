import { expect, test, vi } from "vite-plus/test";
import type { Env } from "../src/env.ts";

vi.mock("cloudflare:workers", () => ({ DurableObject: class {}, RpcTarget: class {} }));

const { default: worker } = await import("../src/worker.ts");

const TOKEN = "abcdefghijklmnopqrstuvwx";

/** An R2 object, whose body can be read once. */
const stored = (contentType: string, bytes: BodyInit) => {
  const once = new Response(bytes);
  return {
    httpMetadata: { contentType },
    customMetadata: { name: "file" },
    body: once.body,
    text: () => once.text(),
  };
};

const open = (contentType: string, bytes: BodyInit) =>
  worker.fetch(new Request(`https://mzk.test/a/${TOKEN}/file`), {
    Files: { get: async () => stored(contentType, bytes) },
  } as unknown as Env);

test.each([
  ["image/png", new Uint8Array([137, 80, 78, 71, 0, 255, 254, 13, 10])],
  ["image/svg+xml", new TextEncoder().encode("<svg/>")],
  ["text/csv", new TextEncoder().encode("a,b\n1,2\n")],
])("a published %s file comes back byte for byte", async (contentType, bytes) => {
  const response = await open(contentType, bytes);
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe(contentType);
  expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
});

test("a published markdown document comes back as a page", async () => {
  const response = await open(
    "text/markdown; charset=utf-8",
    new TextEncoder().encode("# Hello\n\nworld"),
  );
  expect(response.status).toBe(200);
  expect(await response.text()).toContain("<title>Hello</title>");
});
