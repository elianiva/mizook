import { Context, Effect, Exit, Layer, Stream } from "effect";
import { BlobError } from "./errors.ts";

/**
 * Every part of a streamed upload but the last has this size: R2 takes at least 5 MiB a part and
 * the same size for all but the last.
 */
const UPLOAD_PART_BYTES = 8 * 1024 * 1024;

export interface Blob {
  readonly body: Uint8Array;
  readonly contentType: string;
  readonly meta: Readonly<Record<string, string>>;
}

interface PutOptions {
  readonly contentType?: string;
  readonly meta?: Record<string, string>;
}

export class Blobs extends Context.Service<
  Blobs,
  {
    put(
      key: string,
      body: string | Uint8Array,
      options?: PutOptions,
    ): Effect.Effect<void, BlobError>;
    /** Uploads `body` as it comes, holding one part of it at a time instead of the whole. */
    putStream<E>(
      key: string,
      body: Stream.Stream<Uint8Array, E>,
      options?: PutOptions,
    ): Effect.Effect<void, BlobError | E>;
    get(key: string): Effect.Effect<Blob | undefined, BlobError>;
    /** How many bytes a blob holds, without reading it; undefined when there is none. */
    size(key: string): Effect.Effect<number | undefined, BlobError>;
    delete(key: string): Effect.Effect<void, BlobError>;
    list(prefix: string): Effect.Effect<ReadonlyArray<string>, BlobError>;
  }
>()("mizook/Blobs") {
  static readonly r2 = (bucket: R2Bucket) =>
    Layer.succeed(
      Blobs,
      (() => {
        const run = <A>(operation: string, f: () => Promise<A>) =>
          Effect.tryPromise({ try: f, catch: (cause) => new BlobError({ operation, cause }) });
        return Blobs.of({
          put: (key, body, options) =>
            run("put", () =>
              bucket.put(key, body, {
                httpMetadata: { contentType: options?.contentType ?? "application/octet-stream" },
                customMetadata: options?.meta ?? {},
              }),
            ).pipe(Effect.asVoid),
          putStream: (key, body, options) =>
            run("start upload", () =>
              bucket.createMultipartUpload(key, {
                httpMetadata: { contentType: options?.contentType ?? "application/octet-stream" },
                customMetadata: options?.meta ?? {},
              }),
            ).pipe(
              Effect.flatMap((upload) => {
                const uploaded: R2UploadedPart[] = [];
                let part = new Uint8Array(UPLOAD_PART_BYTES);
                let filled = 0;
                const send = (bytes: Uint8Array) =>
                  run("upload part", () => upload.uploadPart(uploaded.length + 1, bytes)).pipe(
                    Effect.map((sent) => void uploaded.push(sent)),
                  );
                const take = (chunk: Uint8Array) =>
                  Effect.gen(function* () {
                    for (let at = 0; at < chunk.length;) {
                      const n = Math.min(chunk.length - at, UPLOAD_PART_BYTES - filled);
                      part.set(chunk.subarray(at, at + n), filled);
                      filled += n;
                      at += n;
                      if (filled < UPLOAD_PART_BYTES) continue;
                      yield* send(part);
                      part = new Uint8Array(UPLOAD_PART_BYTES);
                      filled = 0;
                    }
                  });
                return Stream.runForEach(body, take).pipe(
                  Effect.andThen(
                    Effect.suspend(() =>
                      filled > 0 || uploaded.length === 0
                        ? send(part.slice(0, filled))
                        : Effect.void,
                    ),
                  ),
                  Effect.andThen(run("finish upload", () => upload.complete(uploaded))),
                  Effect.onExit((exit) =>
                    Exit.isSuccess(exit)
                      ? Effect.void
                      : run("abort upload", () => upload.abort()).pipe(Effect.ignore),
                  ),
                  Effect.asVoid,
                );
              }),
            ),
          get: (key) =>
            run("get", async () => {
              const object = await bucket.get(key);
              if (!object) return undefined;
              return {
                body: new Uint8Array(await object.arrayBuffer()),
                contentType: object.httpMetadata?.contentType ?? "application/octet-stream",
                meta: object.customMetadata ?? {},
              } satisfies Blob;
            }),
          size: (key) => run("size", async () => (await bucket.head(key))?.size),
          delete: (key) => run("delete", () => bucket.delete(key)),
          list: (prefix) =>
            run("list", async () => {
              const keys: string[] = [];
              let cursor: string | undefined;
              do {
                const page = await bucket.list({ prefix, ...(cursor ? { cursor } : {}) });
                keys.push(...page.objects.map((o) => o.key));
                cursor = page.truncated ? page.cursor : undefined;
              } while (cursor);
              return keys.sort();
            }),
        });
      })(),
    );

  static readonly memory = Layer.sync(Blobs, () => {
    const store = new Map<string, Blob>();
    const bytes = (body: string | Uint8Array) =>
      typeof body === "string" ? new TextEncoder().encode(body) : body;
    return Blobs.of({
      put: (key, body, options) =>
        Effect.sync(() => {
          store.set(key, {
            body: bytes(body),
            contentType: options?.contentType ?? "application/octet-stream",
            meta: options?.meta ?? {},
          });
        }),
      putStream: (key, body, options) =>
        Stream.runCollect(body).pipe(
          Effect.map((chunks) => {
            const whole = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
            let at = 0;
            for (const chunk of chunks) {
              whole.set(chunk, at);
              at += chunk.length;
            }
            store.set(key, {
              body: whole,
              contentType: options?.contentType ?? "application/octet-stream",
              meta: options?.meta ?? {},
            });
          }),
        ),
      get: (key) => Effect.sync(() => store.get(key)),
      size: (key) => Effect.sync(() => store.get(key)?.body.length),
      delete: (key) => Effect.sync(() => void store.delete(key)),
      list: (prefix) =>
        Effect.sync(() => [...store.keys()].filter((k) => k.startsWith(prefix)).sort()),
    });
  });
}
