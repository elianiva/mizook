import { expect, test } from "vite-plus/test";
import { imageForModel, notedImageKeys } from "../src/vision.ts";

/** A PNG header of the given size, padded past the length a header check needs. */
const png = (width: number, height: number) => {
  const bytes = new Uint8Array(64);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13], 0);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  new DataView(bytes.buffer).setUint32(16, width);
  new DataView(bytes.buffer).setUint32(20, height);
  return bytes;
};

/** A JPEG with an APP0 segment before its frame header, as cameras write them. */
const jpeg = (width: number, height: number) => {
  const bytes = new Uint8Array(64);
  bytes.set([0xff, 0xd8, 0xff, 0xe0, 0, 16], 0);
  const frame = 2 + 2 + 16;
  bytes.set([0xff, 0xc0, 0, 17, 8, height >> 8, height & 0xff, width >> 8, width & 0xff], frame);
  return bytes;
};

test("the notes in a message name the images the model sees, each once", () => {
  const said = [
    "[in Telegram DM] what is this?",
    "[attached image: photo.jpg, image/jpeg, 2048 bytes, key inbox/telegram_1/9-photo.jpg]",
    "Image:\nA red square.",
    "[attached file: notes.pdf, application/pdf, 900 bytes, key inbox/telegram_1/9-notes.pdf]",
    "[attached image: a.png, image/png, 10 bytes, key inbox/web/0b1c.png] (missing)",
    "[attached image: photo.jpg, image/jpeg, 2048 bytes, key inbox/telegram_1/9-photo.jpg]",
  ].join("\n");
  expect(notedImageKeys(said)).toEqual(["inbox/telegram_1/9-photo.jpg", "inbox/web/0b1c.png"]);
});

test("the bytes, not the declared type, decide what the model is told the image is", () => {
  const image = imageForModel(jpeg(640, 480));
  expect(image?.mimeType).toBe("image/jpeg");
  expect(imageForModel(png(640, 480))?.mimeType).toBe("image/png");
});

test("an image no provider takes stays a note only", () => {
  expect(imageForModel(png(8001, 10))).toBeUndefined();
  expect(imageForModel(png(10, 8000))).toBeDefined();
  expect(
    imageForModel(new TextEncoder().encode("<svg xmlns='…'></svg>".repeat(4))),
  ).toBeUndefined();
  const heavy = new Uint8Array(3.5 * 1024 * 1024);
  heavy.set(png(640, 480));
  expect(imageForModel(heavy)).toBeUndefined();
  expect(imageForModel(heavy.subarray(0, 3 * 1024 * 1024))).toBeDefined();
});
