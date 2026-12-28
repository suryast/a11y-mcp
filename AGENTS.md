# AGENTS.md

MCP server for axe-core accessibility audits. It runs over stdio. Entry point: `src/index.ts`.

## Commands

- `npm run build` compiles `src/` to `dist/` with `tsc`.
- `npm test` builds, then runs `test/settle.test.mjs` and `test/smoke.mjs`. The settle test uses a fake Playwright page with a jsdom document, so it needs no browser. The smoke test starts `dist/index.js` over stdio with the MCP SDK client. It needs no web server.
- `npm start` runs the built server.
- Use Node 24 or later. The package is ESM (`"type": "module"`), so local imports end in `.js`.

## Layout

- `src/index.ts`: registers the 5 tools (`audit_url`, `discover_routes`, `audit_routes`, `audit_html`, `get_rules`) and their zod input schemas.
- `src/tools/`: one file per tool.
- `src/utils/browser.ts`: Playwright helpers. They open a page, wait for render and settle, and set up the context (`storage_state`, `local_storage`, viewport).
- `src/utils/formatter.ts`: turns axe results into Markdown and structured output.
- `src/utils/aggregate.ts`: groups `audit_routes` results by rule and element.
- `src/types.ts`: shared input and result types.

## Rules for changes

- A new tool input needs three edits: the zod schema in `src/index.ts`, the type in `src/types.ts`, and the README.
- Keep tool output short. `audit_url` and `audit_html` return the pass count only, unless `include_passes` is true. `audit_routes` returns a summary and writes the full report to files.
- Never print a sign-in URL with its query string or fragment. It holds a one-time `state` token. Use `displayUrl` in `src/utils/browser.ts`.
- Never read, print or commit a Playwright storage state file. It holds session cookies. Pass its path to the tool and nothing else. `.auth/` is in `.gitignore`.
- The crawler and the route scan must never open sign-out paths (`UNSAFE_PATH_PATTERN`). One visit can end the saved session.
- Reports go to `~/.cache/axe-mcp/reports` by default. Do not write to the system temp folder, because macOS can clear it.
- Add a check to `test/smoke.mjs` when you add a tool or change its default output.
- `dist/` is a build output. Do not edit it by hand.
