/** The id every key made here carries, and every token signed here names unless told otherwise. */
export const KID = "k1";

export const b64 = (data: string | ArrayBuffer) =>
  btoa(
    Array.from(
      typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data),
      (b) => String.fromCharCode(b),
    ).join(""),
  )
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");

export const rsa = async () => {
  const pair = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
  return { pair, jwk: { kid: KID, kty: "RSA", n: jwk.n!, e: jwk.e! } };
};

export const sign = async (
  key: CryptoKey,
  claims: Record<string, unknown>,
  header: Record<string, unknown> = { alg: "RS256", kid: KID },
) => {
  const body = `${b64(JSON.stringify(header))}.${b64(JSON.stringify(claims))}`;
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(body));
  return `${body}.${b64(sig)}`;
};
