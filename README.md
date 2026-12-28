# a11y-mcp

An MCP (Model Context Protocol) server that enables AI assistants to run automated accessibility audits using [axe-core](https://github.com/dequelabs/axe-core).

## What is this?

This MCP server allows AI assistants (like Claude in Cursor) to:

- Audit live web pages for accessibility issues, signed in or not, at desktop or mobile size
- Find the pages of a web app, including the routes of Vue 3 apps
- Audit many pages of one site in one call, with each problem grouped across pages
- Audit raw HTML content for accessibility violations
- Query available axe-core rules by WCAG level

Automated checks find only part of all WCAG problems. Test with a keyboard and a screen reader as well.

Results are returned in a structured format with WCAG violation details, affected elements, and remediation guidance.

## Setup

```bash
# Install dependencies
npm install

# Install Playwright browsers (required for URL auditing)
npx playwright install chromium

# Build the TypeScript
npm run build
```

## Cursor Configuration

Add to your `~/.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "axe-mcp": {
      "command": "node",
      "args": ["/path/to/a11y-mcp/dist/index.js"]
    }
  }
}
```

Restart Cursor after updating the configuration.

## Signed-in pages

Most app pages need a signed-in user. The URL tools accept `storage_state`: the path to a
[Playwright storage state](https://playwright.dev/docs/auth) file that holds a signed-in session.

To make one, run this command, sign in in the browser window that opens, then close the window:

```bash
npx playwright open --save-storage=.auth/session.json https://localhost:8080/login
```

The file holds session cookies. Keep it out of git (`.auth/` is in `.gitignore`) and do not share it.
Use a test account on a local or test environment, not production.

Some apps change with a localStorage flag. Use `local_storage` to set keys before the app loads.
It is an object of string keys and string values. The tools set them only on the origin of the page.
For example, the Argos client dashboard shows the new design only when `theme-ds` is `"true"`:

```json
{ "storage_state": ".auth/session.json", "local_storage": { "theme-ds": "true" } }
```

When a page goes to a sign-in page, the tools report it and do not scan it.
The message shows the page address without its query string and fragment, because a sign-in address holds a one-time `state` token.
`audit_routes` stops at once if the first route goes to a sign-in page.

## Available Tools

### Page load options

`audit_url`, `discover_routes` and `audit_routes` share these options:

- `storage_state` - Path to a Playwright storage state file with a signed-in session
- `local_storage` - Object of localStorage keys to set on the target origin before the app loads,
  for example `{"theme-ds": "true"}`. Use it with `storage_state` for feature flags.
- `wait_for` - CSS selector to wait for before the scan. By default the tool waits until the app
  mount element (`[data-v-app]`, `#app`, `#root`, `#__next` or `#__nuxt`) has content.
- `wait_until` - Navigation event to wait for: `load` (default), `domcontentloaded`, `networkidle` or `commit`
- `settle_ms` - Longest wait for the page to settle after the render (default 5000, `0` turns it off).
  A page has settled when no request has been in flight for 500 ms, the DOM has not changed for
  500 ms, and no `busy_selector` element is visible. WebSocket and event-stream connections do not count.
  A page that does not settle in time is still scanned, but the result marks it as not settled,
  because content that loaded later is not in the result. The result also names what was still loading:
  unfinished requests (without their query strings), visible `busy_selector` elements, and the element that changed last.
- `busy_selector` - CSS selector for loading indicators, such as your spinner component
  (default `[aria-busy="true"]`)
- `timeout_ms` - Timeout for each page (default 30000)
- `login_pattern` - Regular expression for the path of the sign-in page (default `(log|sign)-?in`)

### `audit_url`

Audits one live URL in a headless Chromium browser.

**Parameters:**
- `url` (required) - URL to audit
- `viewport` - `desktop` (1280x800, default) or `mobile` (390x844, touch)
- `wcag_level` - WCAG conformance level: `A`, `AA` (default), or `AAA`
- `include_passes` - Add the list of passed rules to the output (default `false`: the output has the pass count only)
- `include_selectors` - CSS selectors to include in the audit
- `exclude_selectors` - CSS selectors to exclude from the audit
- The page load options above

### `discover_routes`

Finds the pages of a web app. It opens each start path, reads the Vue Router routes of a mounted
Vue 3 app, and follows same-origin links. It only opens pages: it never clicks.
It never opens sign-out paths or file links, and it drops query strings.
Routes with parameters, such as `/items/:id`, are listed apart, because they need real values.

Opening a page can still start requests that change data. Use it on a local or test environment.

**Parameters:**
- `base_url` (required) - Origin of the app, for example `http://localhost:8080`
- `start_paths` - Paths to open first (default `["/"]`). Give one path for each app in a multi-page site.
- `follow_links` - Follow same-origin links (default `true`)
- `max_pages` - Most pages to open (default 30)
- `path_prefixes` - Keep only paths that start with one of these
- `exclude_patterns` - Regular expressions for paths not to open
- `time_budget_ms` - Stop after this time (default 120000)
- The page load options above

### `audit_routes`

Audits many routes of one site in one browser. Each problem is one rule on one element selector,
so a shared component that fails on 40 pages shows once, with its 40 pages.
The full report goes to `a11y-report.json` and `a11y-report.md`. The tool returns a summary.

**Parameters:**
- `base_url` (required) - Origin of the site
- `routes` (required) - Paths to scan. Routes with parameters and sign-out paths are skipped.
- `viewports` - `["desktop"]` (default), `["mobile"]` or both
- `concurrency` - Pages scanned at the same time, 1 to 5 (default 2)
- `max_routes` - Most routes to scan in one call (default 50). The rest come back as not reached.
- `time_budget_ms` - Stop starting new pages after this time (default 240000)
- `report_dir` - Folder for the report files (default: a new folder in `~/.cache/axe-mcp/reports`, which stays after a restart)
- `wcag_level`, `include_selectors`, `exclude_selectors` - As for `audit_url`
- The page load options above

If your MCP client has a short tool timeout, lower `max_routes` and call again with the routes not reached.

### `audit_html`

Audits raw HTML content using JSDOM (no browser required).

**Parameters:**
- `html` (required) - HTML content to audit
- `wcag_level` - WCAG conformance level: `A`, `AA` (default), or `AAA`
- `include_passes` - Add the list of passed rules to the output (default `false`: the output has the pass count only)
- `include_selectors` - CSS selectors to include in the audit
- `exclude_selectors` - CSS selectors to exclude from the audit

### `get_rules`

Lists available axe-core rules.

**Parameters:**
- `tags` - Filter rules by tags (e.g., `wcag2a`, `wcag21aa`, `best-practice`)

## Example Usage

Ask your AI assistant:

> "Audit https://example.com for accessibility issues"

> "Check this HTML for WCAG AA violations: `<button><img src='icon.png'></button>`"

> "What axe-core rules check for WCAG 2.1 AA compliance?"

> "Find the routes of http://localhost:8080 with the session in .auth/session.json, then audit them at desktop and mobile size"

## License

MIT - See [LICENSE](LICENSE)

This project uses [axe-core](https://github.com/dequelabs/axe-core) which is licensed under MPL-2.0.
