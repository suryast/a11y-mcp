import * as z from 'zod/v4';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { auditHtml } from './tools/audit-html.js';
import { auditRoutes, type ProgressCallback } from './tools/audit-routes.js';
import { auditUrl } from './tools/audit-url.js';
import { discoverRoutes, discoveryMarkdown } from './tools/discover-routes.js';
import { getRules } from './tools/get-rules.js';
import { formatAxeResults, formatAxeResultsMarkdown } from './utils/formatter.js';

const server = new McpServer({
  name: 'axe-mcp',
  version: '0.2.0'
});

const pageLoadShape = {
  storage_state: z
    .string()
    .optional()
    .describe(
      'Path to a Playwright storage state JSON file with a signed-in session. ' +
        'Make one with: npx playwright open --save-storage=<file> <sign-in URL>'
    ),
  local_storage: z
    .record(z.string(), z.string())
    .optional()
    .describe(
      'Keys to set in localStorage for the target origin before the app loads, for example {"theme-ds": "true"}. ' +
        'Use it for feature flags that the app reads from localStorage.'
    ),
  wait_for: z.string().optional().describe('CSS selector to wait for before the scan. By default the tool waits for the app to render.'),
  wait_until: z.enum(['load', 'domcontentloaded', 'networkidle', 'commit']).optional().describe('Navigation event to wait for. Default: load.'),
  settle_ms: z
    .number()
    .int()
    .min(0)
    .max(30_000)
    .optional()
    .describe(
      'Longest wait after render for the page to settle: no requests in flight, no DOM changes for 500 ms, ' +
        'and no visible busy_selector element. Default: 5000. 0 turns the wait off.'
    ),
  busy_selector: z
    .string()
    .optional()
    .describe('CSS selector for loading indicators, such as spinners. The scan waits until none is visible. Default: [aria-busy="true"].'),
  timeout_ms: z.number().int().min(1_000).max(120_000).optional().describe('Timeout for each page. Default: 30000.'),
  login_pattern: z
    .string()
    .optional()
    .describe('Regular expression for the path of the sign-in page. A redirect to it means the session is missing. Default: (log|sign)-?in')
};

const includePassesShape = {
  include_passes: z.boolean().optional().describe('Add the list of passed rules to the output. Default: false. The output then has the pass count only.')
};

const selectorShape = {
  wcag_level: z.enum(['A', 'AA', 'AAA']).optional(),
  include_selectors: z.array(z.string()).optional(),
  exclude_selectors: z.array(z.string()).optional()
};

/** Sends MCP progress notifications when the client asked for them. */
const progressReporter = (extra: { _meta?: { progressToken?: string | number }; sendNotification: (n: any) => Promise<void> }): ProgressCallback | undefined => {
  const progressToken = extra._meta?.progressToken;

  if (progressToken === undefined) {
    return undefined;
  }

  return async (progress, total, message) => {
    await extra
      .sendNotification({ method: 'notifications/progress', params: { progressToken, progress, total, message } })
      .catch(() => undefined);
  };
};

server.registerTool(
  'audit_url',
  {
    title: 'Audit URL',
    description: 'Run axe-core accessibility checks against one live URL. Supports a signed-in session and a mobile viewport.',
    inputSchema: {
      url: z.string().url().describe('URL to audit'),
      viewport: z.enum(['desktop', 'mobile']).optional(),
      ...includePassesShape,
      ...selectorShape,
      ...pageLoadShape
    }
  },
  async input => {
    const { results, navigation } = await auditUrl(input);
    const formatted = formatAxeResults(results, { includePasses: input.include_passes });
    const notes: string[] = [];

    if (navigation.loginRedirect) {
      notes.push(`Warning: the page went to a sign-in page (${navigation.finalUrl}). The results are for the sign-in page.`);
    }

    if (!navigation.settled) {
      notes.push(
        [
          'Warning: the page did not settle within settle_ms. Content that loaded later is not in the results.',
          ...(navigation.stillLoading ?? []).map(reason => `- ${reason}`)
        ].join('\n')
      );
    }

    if (!navigation.loginRedirect && navigation.redirected) {
      notes.push(`Note: the page redirected to ${navigation.finalUrl}.`);
    }

    const text = [...notes, formatAxeResultsMarkdown(formatted, { includePasses: input.include_passes })].join('\n\n');

    return {
      content: [{ type: 'text', text }],
      structuredContent: { ...formatted, navigation } as unknown as Record<string, unknown>
    };
  }
);

server.registerTool(
  'discover_routes',
  {
    title: 'Discover Routes',
    description:
      'Find the pages of a web app. Opens start pages, reads the Vue Router routes of each Vue 3 app it finds, ' +
      'and follows same-origin links. It only opens pages; it never clicks. It never opens sign-out paths. ' +
      'Use it against a local or test environment, then pass the static routes to audit_routes.',
    inputSchema: {
      base_url: z.string().url().describe('Origin of the app, for example http://localhost:8080'),
      start_paths: z.array(z.string()).optional().describe('Paths to open first. Default: ["/"]. Give one path per app in a multi-page site.'),
      follow_links: z.boolean().optional().describe('Follow same-origin links. Default: true.'),
      max_pages: z.number().int().min(1).max(500).optional().describe('Most pages to open. Default: 30.'),
      path_prefixes: z.array(z.string()).optional().describe('Keep only paths that start with one of these.'),
      exclude_patterns: z.array(z.string()).optional().describe('Regular expressions for paths not to open, added to the built-in sign-out filter.'),
      time_budget_ms: z.number().int().min(5_000).max(1_800_000).optional().describe('Stop after this time. Default: 120000.'),
      ...pageLoadShape
    }
  },
  async (input, extra) => {
    const report = await discoverRoutes(input, progressReporter(extra));

    return {
      content: [{ type: 'text', text: discoveryMarkdown(report) }],
      structuredContent: report as unknown as Record<string, unknown>
    };
  }
);

server.registerTool(
  'audit_routes',
  {
    title: 'Audit Routes',
    description:
      'Run axe-core on many routes of one site in one browser, optionally signed in and at several viewports. ' +
      'Groups each problem by rule and element selector across pages, so a shared component shows once. ' +
      'Writes the full report to JSON and Markdown files and returns a summary. ' +
      'Pages that go to a sign-in page are reported and not scanned. Routes over the limits are returned as not reached.',
    inputSchema: {
      base_url: z.string().url().describe('Origin of the site, for example http://localhost:8080'),
      routes: z.array(z.string()).min(1).max(1000).describe('Paths to scan, for example ["/", "/settings"]. Routes with :params are skipped.'),
      viewports: z.array(z.enum(['desktop', 'mobile'])).optional().describe('Default: ["desktop"].'),
      concurrency: z.number().int().min(1).max(5).optional().describe('Pages scanned at the same time. Default: 2.'),
      max_routes: z.number().int().min(1).max(1000).optional().describe('Most routes to scan in this call. Default: 50.'),
      time_budget_ms: z.number().int().min(5_000).max(1_800_000).optional().describe('Stop starting new pages after this time. Default: 240000.'),
      report_dir: z.string().optional().describe('Folder for a11y-report.json and a11y-report.md. Default: a new folder in ~/.cache/axe-mcp/reports.'),
      ...selectorShape,
      ...pageLoadShape
    }
  },
  async (input, extra) => {
    const { compact, text } = await auditRoutes(input, progressReporter(extra));

    return {
      content: [{ type: 'text', text }],
      structuredContent: compact as unknown as Record<string, unknown>
    };
  }
);

server.registerTool(
  'audit_html',
  {
    title: 'Audit HTML',
    description: 'Run axe-core accessibility checks against raw HTML.',
    inputSchema: {
      html: z.string().min(1),
      ...includePassesShape,
      wcag_level: z.enum(['A', 'AA', 'AAA']).optional(),
      include_selectors: z.array(z.string()).optional(),
      exclude_selectors: z.array(z.string()).optional()
    }
  },
  async input => {
    const results = await auditHtml(input);
    const formatted = formatAxeResults(results, { includePasses: input.include_passes });
    const text = formatAxeResultsMarkdown(formatted, { includePasses: input.include_passes });

    return {
      content: [{ type: 'text', text }],
      structuredContent: formatted as unknown as Record<string, unknown>
    };
  }
);

server.registerTool(
  'get_rules',
  {
    title: 'List Rules',
    description: 'List axe-core rules, optionally filtered by tags.',
    inputSchema: {
      tags: z.union([z.string(), z.array(z.string())]).optional()
    }
  },
  async input => {
    const rules = getRules(input);

    return {
      content: [{ type: 'text', text: JSON.stringify(rules, null, 2) }],
      structuredContent: { rules }
    };
  }
);

const transport = new StdioServerTransport();

const run = async () => {
  await server.connect(transport);
};

run().catch(error => {
  console.error('Failed to start axe-mcp server:', error);
  process.exit(1);
});
