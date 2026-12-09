# Mizook

- Read `CONTEXT.md` for the vocabulary code and copy use.
- Verify with `vp check`, `pnpm guard`, `pnpm typecheck`, and `vp test`.
- Write commit subjects as plain sentences, with no `feat:` or `chore:` prefix.
- Never run `alchemy deploy` or `alchemy destroy` without explicit approval.
- Use only `tsrs` for type checks and type-aware linting, and `effect-tsrs` for Effect diagnostics. Never run `tsc` or `tsgolint`, and do not add `typescript`: Oxlint's `typeAware` and `typeCheck` run on `tsrs-lint`, which Vite+ ships.
- Alchemy and infrastructure live only in the root `alchemy.run.ts`; `src/` never imports Alchemy.
- `packages/memory` knows nothing about Cloudflare, Telegram, or any model.
- The dashboard is `apps/dashboard`: Foldkit, with styles written through Panda's `css()` and no rounded corners. It reads only `/admin/api`; the Worker's `src/admin` owns that API and the Access check.
- Failures are tagged errors (`Data.TaggedError`), never a bare `Error` in an Effect failure channel.
- `pnpm guard` runs the semguard rules in `.semguard/rules`. Change a rule and its row in `docs/guardrails.md` together. A violation is an error: fix the code instead of suppressing the rule.
- Effect diagnostics that are errors in `pnpm typecheck`: no `try/catch` in `Effect.gen`, no floating Effects, no global `Error` in failures, no `Effect.run*` inside an Effect, and no `Math.random`, `console`, or global timers inside an Effect. `globalDateInEffect`, `strictEffectProvide`, `nodeBuiltinImport`, `globalFetchInEffect`, `anyUnknownInErrorContext`, and `unsafeEffectTypeAssertion` stay at their default level until the existing violations are fixed.
- `Effect.run*` runs only at entry points. The Worker, the Durable Objects, the Hub, `src/admin`, the browser entries, and a few synchronous bridges named in `effect-run-at-entry-points` are allowed.
- `src/` and `apps/` never import Alchemy. `packages/memory` imports no host, chat, or model SDK. `apps/` imports nothing from `src/`.
- `src/` and the shared packages never call global `fetch` or `new Error`. The apps import no stylesheet except their `styles.css`.
- Read `.repos/effect/LLMS.md` before writing Effect code, and copy patterns from `.repos/effect` instead of guessing. `pnpm vendor:effect` clones it at the installed version, and `.agents/setup` runs it. Never import from it or edit it.

<!--VITE PLUS START-->

# Using Vite+, the Unified Toolchain for the Web

This project is using Vite+, a unified toolchain built on top of Vite, Rolldown, Vitest, tsdown, Oxlint, Oxfmt, and Vite Task. Vite+ wraps runtime management, package management, and frontend tooling in a single global CLI called `vp`. Vite+ is distinct from Vite, but it invokes Vite through `vp dev` and `vp build`.

## Vite+ Workflow

`vp` is a global binary that handles the full development lifecycle. Run `vp help` to print a list of commands and `vp <command> --help` for information about a specific command.

### Start

- create - Create a new project from a template
- migrate - Migrate an existing project to Vite+
- config - Configure hooks and agent integration
- staged - Run linters on staged files
- install (`i`) - Install dependencies
- env - Manage Node.js versions

### Develop

- dev - Run the development server
- check - Run format, lint, and TypeScript type checks
- lint - Lint code
- fmt - Format code
- test - Run tests

### Execute

- run - Run monorepo tasks
- exec - Execute a command from local `node_modules/.bin`
- dlx - Execute a package binary without installing it as a dependency
- cache - Manage the task cache

### Build

- build - Build for production
- pack - Build libraries
- preview - Preview production build

### Manage Dependencies

Vite+ automatically detects and wraps the underlying package manager such as pnpm, npm, or Yarn through the `packageManager` field in `package.json` or package manager-specific lockfiles.

- add - Add packages to dependencies
- remove (`rm`, `un`, `uninstall`) - Remove packages from dependencies
- update (`up`) - Update packages to latest versions
- dedupe - Deduplicate dependencies
- outdated - Check for outdated packages
- list (`ls`) - List installed packages
- why (`explain`) - Show why a package is installed
- info (`view`, `show`) - View package information from the registry
- link (`ln`) / unlink - Manage local package links
- pm - Forward a command to the package manager

### Maintain

- upgrade - Update `vp` itself to the latest version

These commands map to their corresponding tools. For example, `vp dev --port 3000` runs Vite's dev server and works the same as Vite. `vp test` runs JavaScript tests through the bundled Vitest. The version of all tools can be checked using `vp --version`. This is useful when researching documentation, features, and bugs.

## Common Pitfalls

- **Using the package manager directly:** Do not use pnpm, npm, or Yarn directly. Vite+ can handle all package manager operations.
- **Always use Vite commands to run tools:** Don't attempt to run `vp vitest` or `vp oxlint`. They do not exist. Use `vp test` and `vp lint` instead.
- **Running scripts:** Vite+ built-in commands (`vp dev`, `vp build`, `vp test`, etc.) always run the Vite+ built-in tool, not any `package.json` script of the same name. To run a custom script that shares a name with a built-in command, use `vp run <script>`. For example, if you have a custom `dev` script that runs multiple services concurrently, run it with `vp run dev`, not `vp dev` (which always starts Vite's dev server).
- **Do not install Vitest, Oxlint, Oxfmt, or tsdown directly:** Vite+ wraps these tools. They must not be installed directly. You cannot upgrade these tools by installing their latest versions. Always use Vite+ commands.
- **Use Vite+ wrappers for one-off binaries:** Use `vp dlx` instead of package-manager-specific `dlx`/`npx` commands.
- **Import JavaScript modules from `vite-plus`:** Instead of importing from `vite` or `vitest`, all modules should be imported from the project's `vite-plus` dependency. For example, `import { defineConfig } from 'vite-plus';` or `import { expect, test, vi } from 'vite-plus/test';`. You must not install `vitest` to import test utilities.
- **Type-Aware Linting:** There is no need to install `oxlint-tsgolint`, `vp lint --type-aware` works out of the box.

## CI Integration

For GitHub Actions, consider using [`voidzero-dev/setup-vp`](https://github.com/voidzero-dev/setup-vp) to replace separate `actions/setup-node`, package-manager setup, cache, and install steps with a single action.

```yaml
- uses: voidzero-dev/setup-vp@v1
  with:
    cache: true
- run: vp check
- run: vp test
```

## Review Checklist for Agents

- [ ] Run `vp install` after pulling remote changes and before getting started.
- [ ] Run `vp check` and `vp test` to validate changes.

<!--VITE PLUS END-->
