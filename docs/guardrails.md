# Guardrails

Each rule below has a check. Change a rule and its check in the same commit.

| Concern             | Rule                                                                                                                                                                                 | Check                                                                 |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------- |
| Infrastructure      | Alchemy is imported only by the root `alchemy.run.ts`, never by `src/`, `apps/`, or `packages/`.                                                                                     | `src-no-alchemy` (semguard)                                           |
| Memory isolation    | `packages/memory` imports no Cloudflare, Alchemy, chat, model, `apps/`, or `src/` module.                                                                                            | `memory-no-host` (semguard)                                           |
| App boundary        | `apps/` talks to the Worker over HTTP and imports nothing from `src/`.                                                                                                               | `apps-no-worker` (semguard)                                           |
| Declared errors     | `src/` and the shared packages fail with a tagged error, never a bare `Error`.                                                                                                       | `no-bare-error` (semguard)                                            |
| Network access      | `src/` and the shared packages do not call global `fetch`.                                                                                                                           | `no-raw-fetch` (semguard)                                             |
| Effect entry points | `Effect.run*` runs only in entries, Durable Objects, the Hub, `src/admin`, tests, scripts, or `alchemy.run.ts`.                                                                      | `effect-run-at-entry-points` (semguard)                               |
| Effect code         | No `try/catch` or floating Effect in `Effect.gen`, no global `Error` in failures, no `Effect.run*` inside an Effect, no `Math.random`, `console`, or global timers inside an Effect. | `diagnosticSeverity` in `tsconfig.base.json`, run by `pnpm typecheck` |
| Styling             | The apps import no stylesheet but their `styles.css`.                                                                                                                                | `web-css-only-panda` (semguard)                                       |
| Console             | No `console.*` in source.                                                                                                                                                            | `typescript/no-console` (semguard)                                    |

Not ported, because mizook has no matching structure: `contexts-no-host-adapter`, `browser-no-backend`, `rpc-no-app-imports`, `effect-ui-only-in-web`, and `components-use-query` (there is no `contexts` or `packages/rpc` layout, and the apps use Foldkit, not Effect UI).

Left at default severity, with violations to fix first: `globalDateInEffect` (39 in `src/`), `strictEffectProvide`, `nodeBuiltinImport`, `globalFetchInEffect`, `anyUnknownInErrorContext`, `unsafeEffectTypeAssertion`, and `globalConsoleInEffect`. The other `typescript` pack rules report warnings only, so `typescript/no-as-cast` and the like are not denied.
