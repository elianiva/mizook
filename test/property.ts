import { Arbitrary, Schema } from "effect";

export { property } from "../packages/memory/test/property.ts";

export const int = (minimum: number, maximum: number) =>
  Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum, maximum })));

export const oneOf = <const A extends ReadonlyArray<string | number>>(values: A) =>
  Arbitrary.schema(Schema.Literals(values));

export const chars = (alphabet: string, minLength: number, maxLength: number) =>
  Arbitrary.array(oneOf(alphabet.split("")), { minLength, maxLength }).pipe(
    Arbitrary.map((cs) => cs.join("")),
  );

const survivesUtf8 = (s: string) => new TextDecoder().decode(new TextEncoder().encode(s)) === s;

/** Any text that UTF-8 keeps whole: no lone surrogate, and no leading mark a decoder drops. */
export const text = Arbitrary.schema(Schema.String).pipe(Arbitrary.filter(survivesUtf8));
