---
description: Use Bun instead of Node.js, npm, pnpm, or vite.
globs: "*.ts, *.tsx, *.html, *.css, *.js, *.jsx, package.json"
alwaysApply: false
---

Default to using Bun instead of Node.js.

- Use `bun <file>` instead of `node <file>` or `ts-node <file>`
- Use `bun test` instead of `jest` or `vitest`
- Use `bun build <file.html|file.ts|file.css>` instead of `webpack` or `esbuild`
- Use `bun install` instead of `npm install` or `yarn install` or `pnpm install`
- Use `bun run <script>` instead of `npm run <script>` or `yarn run <script>` or `pnpm run <script>`
- Use `bunx <package> <command>` instead of `npx <package> <command>`
- Bun automatically loads .env, so don't use dotenv.

## APIs

- `Bun.serve()` supports WebSockets, HTTPS, and routes. Don't use `express`.
- `bun:sqlite` for SQLite. Don't use `better-sqlite3`.
- `Bun.redis` for Redis. Don't use `ioredis`.
- `Bun.sql` for Postgres. Don't use `pg` or `postgres.js`.
- `WebSocket` is built-in. Don't use `ws`.
- Prefer `Bun.file` over `node:fs`'s readFile/writeFile
- Bun.$`ls` instead of execa.

## Testing

Use `bun test` to run tests.

End-to-end check of operating a run from outside (the real CLI and the real MCP server driving a background run, with a stub `claude` on PATH): `bun test tests/control.e2e.test.ts` (needs git and python). It covers the setup checklist, `approve`, `start`, `hint`, the pause on a changed eval file and `contract relock`, `stop`, `results`, `report` and the MCP tools, resources and prompts, through the v2 SDK client as both a 2026-07-28 and a 2025-era client.

End-to-end check of `--agent` with ACP agents (a stub ACP agent, `tests/fixtures/stub-acp.ts`): `bun test tests/acp.e2e.test.ts` (needs git).

End-to-end check of `--workers 2` with a stub `claude` on PATH: `bun test tests/workers.e2e.test.ts` (needs git and python).

End-to-end check of eval/git behaviour with the real CLI: `bun test tests/eval-git.e2e.test.ts` (needs git and python). It runs `bun src/index.tsx eval` in temp projects and covers the recorded SHA, the dirty-tree refusal, the non-git warning, and `ralph/best` tagging / `tag_failed` through the promotion gate (verifier stubbed; git is real).

```ts#index.test.ts
import { test, expect } from "bun:test";

test("hello world", () => {
  expect(1).toBe(1);
});
```

## Frontend

Use HTML imports with `Bun.serve()`. Don't use `vite`. HTML imports fully support React, CSS, Tailwind.

Server:

```ts#index.ts
import index from "./index.html"

Bun.serve({
  routes: {
    "/": index,
    "/api/users/:id": {
      GET: (req) => {
        return new Response(JSON.stringify({ id: req.params.id }));
      },
    },
  },
  // optional websocket support
  websocket: {
    open: (ws) => {
      ws.send("Hello, world!");
    },
    message: (ws, message) => {
      ws.send(message);
    },
    close: (ws) => {
      // handle close
    }
  },
  development: {
    hmr: true,
    console: true,
  }
})
```

HTML files can import .tsx, .jsx or .js files directly and Bun's bundler will transpile & bundle automatically. `<link>` tags can point to stylesheets and Bun's CSS bundler will bundle.

```html#index.html
<html>
  <body>
    <h1>Hello, world!</h1>
    <script type="module" src="./frontend.tsx"></script>
  </body>
</html>
```

With the following `frontend.tsx`:

```tsx#frontend.tsx
import React from "react";
import { createRoot } from "react-dom/client";

// import .css files directly and it works
import './index.css';

const root = createRoot(document.body);

export default function Frontend() {
  return <h1>Hello, world!</h1>;
}

root.render(<Frontend />);
```

Then, run index.ts

```sh
bun --hot ./index.ts
```

For more information, read the Bun API docs in `node_modules/bun-types/docs/**.mdx`.

## Quality gates

Every commit runs the gates below through husky (`.husky/pre-commit`); CI
(`.github/workflows/verify.yml`) runs `bun run verify` on every pull request and every push to
`main`, and `release.yml` publishes only after it passes. Run `bun run verify` before you say a
change is done.

| Gate | Command | Fails when |
| --- | --- | --- |
| Format, lint, import order | `bun run lint` (Biome; `bun run lint:fix` writes fixes) | any Biome error |
| Types | `bun run typecheck` | any `tsc` error (`src`, `tests`, `scripts`) |
| Tests and coverage | `bun run test` (`bun test --coverage`, then `scripts/coverage-check.ts`) | a test fails, or total line or function coverage of the gated files drops below `FLOORS` in `scripts/coverage-check.ts` |
| File maintainability | `bun run metrics:fta` (`fta.json`) | a file's FTA score is above `score_cap` |
| Duplication | `bun run metrics:jscpd` (`.jscpd.json`) | duplication is above `threshold` % |
| Function complexity | `bun run metrics:cccc` (`cccc.toml`); Biome cognitive complexity and function length | a function is above a limit |
| Import boundaries | `bun run metrics:deps` (dependency-cruiser, `.dependency-cruiser.cjs`) | a circular import, or an import from a layer above (`LAYERS`: `src/index.tsx` → `src/ui` → `src/infrastructure/{control,mcp}` → rest of `src/infrastructure` → `src/domain`) |
| Dead code and dependencies | `bun run lint:unused` (knip) | an unused file, export or dependency |

Coverage counts `src/` except the TUI (`src/ui`, `src/index.tsx`), and only files the tests
load. Bun's own `coverageThreshold` is not used because it applies to each file, not the total.
Tests that span layers (for example runner → UI formatter) live in `tests/`, outside the
layer check.

Thresholds loosened to what the code measured when the gates landed. Lower each toward its
target as the offenders are split; never raise one. `bun run test && bun run metrics:ratchet`
tightens FTA, cccc and the coverage floors to the measured values.

| Threshold | Where | Set to | Target | Worst offender when set |
| --- | --- | --- | --- | --- |
| Cognitive complexity per function | `biome.json` `maxAllowedComplexity` | 105 | 15 | 101, `formatContent` in `src/ui/widgets/log-event-formatter.ts` (42 functions above 15) |
| Lines per function | `biome.json` `maxLines` | 200 | 120 | 198, `src/ui/app.tsx` (8 functions above 120) |
| Lines per function, test files | `biome.json` override `maxLines` | 370 | 120 | 370, a `describe` block in `src/infrastructure/ralph/runner.test.ts` (11 above 120) |
| FTA score per file | `fta.json` `score_cap` | 100 | 60 | 98.6, `src/infrastructure/ralph/runner.ts` (21 files above 60) |
| cccc cognitive / cyclomatic | `cccc.toml` | 105 / 110 | 40 / 40 | 101 / 106, `formatContent` (8 functions above 40) |

When a gate fails, fix the code, not the gate (the quality-gates skill's
`references/calibration.md`, "Fixing a failing gate", has the fix per gate; the skill is not
committed, `bun run skills:install` restores it from `skills-lock.json` into `.agents/skills`):

- Complexity, FTA or function length: split the function or file along its responsibilities;
  extract named helpers and replace branch ladders with lookup tables or early returns.
- Duplication: extract the shared logic once, or accept the copy only when the two copies are
  expected to diverge.
- knip: delete the unused export, file or dependency; add an entry or `ignore` to `knip.json`
  only for a real entry point knip cannot see.
- Import boundaries: break the cycle by moving the shared code into a lower module; invert or
  move the import that points up a layer. Do not add a rule exception to pass.
- Coverage: add tests for the code you changed; add a path to `coveragePathIgnorePatterns`
  in `bunfig.toml` only when it does nothing but drive an external service.
- An empty block needs a comment saying why it is empty; narrow a possibly-undefined value
  with a check instead of `!`.

A threshold changes only on purpose, in its own commit that says why. Never bypass a hook with
`--no-verify` to land a change; it is for emergencies, and CI still runs.
