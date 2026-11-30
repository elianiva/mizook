import type { ImageContent } from "@earendil-works/pi-ai";

/** Below Anthropic's 5 MB per image, counted as base64. */
const MAX_BASE64_BYTES = 4.5 * 1024 * 1024;
/** Anthropic refuses an image with a longer side; others scale it down. */
const MAX_SIDE = 8000;

const NOTED_IMAGE = /\[attached image: [^\n]*?, key (inbox\/[^\s\]]+)\]/g;

/** The keys of the images a message's `[attached image: …]` notes name, in order. */
export const notedImageKeys = (text: string): ReadonlyArray<string> => [
  ...new Set(Array.from(text.matchAll(NOTED_IMAGE), (match) => match[1]!)),
];

const u16be = (b: Uint8Array, i: number) => (b[i]! << 8) | b[i + 1]!;
const u16le = (b: Uint8Array, i: number) => b[i]! | (b[i + 1]! << 8);
const u24le = (b: Uint8Array, i: number) => b[i]! | (b[i + 1]! << 8) | (b[i + 2]! << 16);
const u32be = (b: Uint8Array, i: number) => u16be(b, i) * 0x10000 + u16be(b, i + 2);
const ascii = (b: Uint8Array, i: number, length: number) =>
  String.fromCharCode(...b.subarray(i, i + length));

interface Sniffed {
  readonly type: "image/png" | "image/gif" | "image/webp" | "image/jpeg";
  readonly width: number;
  readonly height: number;
}

/**
 * The format and size from the header, for the formats every provider takes
 * inline, or `undefined` for any other bytes. The bytes decide the type, since
 * a provider refuses an image whose declared type is wrong.
 */
export const sniffImage = (bytes: Uint8Array): Sniffed | undefined => {
  if (bytes.length < 30) return undefined;
  if (ascii(bytes, 1, 3) === "PNG" && ascii(bytes, 12, 4) === "IHDR")
    return { type: "image/png", width: u32be(bytes, 16), height: u32be(bytes, 20) };
  if (ascii(bytes, 0, 3) === "GIF")
    return { type: "image/gif", width: u16le(bytes, 6), height: u16le(bytes, 8) };
  if (ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "WEBP") {
    const chunk = ascii(bytes, 12, 4);
    if (chunk === "VP8 ")
      return {
        type: "image/webp",
        width: u16le(bytes, 26) & 0x3fff,
        height: u16le(bytes, 28) & 0x3fff,
      };
    if (chunk === "VP8L") {
      const bits = bytes[21]! | (bytes[22]! << 8) | (bytes[23]! << 16) | (bytes[24]! << 24);
      return {
        type: "image/webp",
        width: (bits & 0x3fff) + 1,
        height: ((bits >>> 14) & 0x3fff) + 1,
      };
    }
    if (chunk === "VP8X")
      return { type: "image/webp", width: u24le(bytes, 24) + 1, height: u24le(bytes, 27) + 1 };
    return undefined;
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    let i = 2;
    while (i + 9 < bytes.length) {
      if (bytes[i] !== 0xff) return undefined;
      const marker = bytes[i + 1]!;
      const isFrameHeader =
        marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      if (isFrameHeader)
        return { type: "image/jpeg", width: u16be(bytes, i + 7), height: u16be(bytes, i + 5) };
      i += 2 + u16be(bytes, i + 2);
    }
  }
  return undefined;
};

const toBase64 = (bytes: Uint8Array): string => {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x2000)
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x2000));
  return btoa(binary);
};

/**
 * The image as the model takes it, or `undefined` when no provider would: another
 * format, too many bytes, or a side too long. Its note still names it then.
 */
export const imageForModel = (bytes: Uint8Array): ImageContent | undefined => {
  if (Math.ceil(bytes.length / 3) * 4 > MAX_BASE64_BYTES) return undefined;
  const image = sniffImage(bytes);
  if (image === undefined || image.width === 0 || image.height === 0) return undefined;
  if (Math.max(image.width, image.height) > MAX_SIDE) return undefined;
  return { type: "image", data: toBase64(bytes), mimeType: image.type };
};
