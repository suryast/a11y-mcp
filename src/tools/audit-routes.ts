import { mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import type { BrowserContext } from 'playwright';
import type { AuditRoutesInput, PageScanSummary, RouteScanReport, ViewportName } from '../types.js';
import { aggregateViolations, compactReport, pageLabel, routeReportMarkdown, type ScannedPage } from '../utils/aggregate.js';
import { newContext, openPage, UNSAFE_PATH_PATTERN, withBrowser } from '../utils/browser.js';
import { runAxe } from './audit-url.js';

export type ProgressCallback = (done: number, total: number, message: string) => Promise<void> | void;

export const DEFAULT_MAX_ROUTES = 50;
export const DEFAULT_TIME_BUDGET_MS = 240_000;
const MAX_CONSECUTIVE_LOGIN_REDIRECTS = 3;

interface Task {
  route: string;
  url: string;
  viewport: ViewportName;
}

const firstLine = (error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  const line = message.split('\n')[0] ?? message;
  return line.length > 300 ? `${line.slice(0, 300)}...` : line;
};

/** Splits the requested routes into routes to scan and routes that must be skipped. */
const planRoutes = (baseUrl: URL, routes: string[]) => {
  const planned: { route: string; url: string }[] = [];
  const skipped: { route: string; reason: string }[] = [];
  const seen = new Set<string>();

  for (const raw of routes) {
    const route = raw.trim();

    if (!route) {
      continue;
    }

    if (/(^|\/):/.test(route) || route.includes('*')) {
      skipped.push({ route, reason: 'The route has parameters. Give a real value, for example /items/123.' });
      continue;
    }

    if (UNSAFE_PATH_PATTERN.test(route)) {
      skipped.push({ route, reason: 'The route looks like a sign-out page. Opening it would end the session.' });
      continue;
    }

    let url: URL;

    try {
      url = new URL(route, baseUrl);
    } catch {
      skipped.push({ route, reason: 'The route is not a valid path or URL.' });
      continue;
    }

    if (url.origin !== baseUrl.origin) {
      skipped.push({ route, reason: `The route is not on ${baseUrl.origin}.` });
      continue;
    }

    url.hash = '';

    if (!seen.has(url.href)) {
      seen.add(url.href);
      planned.push({ route, url: url.href });
    }
  }

  return { planned, skipped };
};

const writeReportFiles = async (report: RouteScanReport, reportDir?: string) => {
  const stamp = report.generated_at.replace(/[:.]/g, '-');
  const dir = reportDir ? path.resolve(reportDir) : path.join(homedir(), '.cache', 'axe-mcp', 'reports', stamp);
  await mkdir(dir, { recursive: true });

  const json = path.join(dir, 'a11y-report.json');
  const markdown = path.join(dir, 'a11y-report.md');
  const withFiles = { ...report, report_files: { json, markdown } };

  await writeFile(json, JSON.stringify(withFiles, null, 2));
  await writeFile(markdown, routeReportMarkdown(withFiles, { full: true }));

  return withFiles;
};

export const auditRoutes = async (
  input: AuditRoutesInput,
  onProgress?: ProgressCallback
): Promise<{ report: RouteScanReport; compact: RouteScanReport; text: string }> => {
  const started = Date.now();
  const baseUrl = new URL(input.base_url);
  const viewports: ViewportName[] = [...new Set(input.viewports?.length ? input.viewports : (['desktop'] as ViewportName[]))];
  const maxRoutes = input.max_routes ?? DEFAULT_MAX_ROUTES;
  const timeBudget = input.time_budget_ms ?? DEFAULT_TIME_BUDGET_MS;
  const concurrency = Math.min(Math.max(input.concurrency ?? 2, 1), 5);

  const { planned, skipped } = planRoutes(baseUrl, input.routes);
  const inScope = planned.slice(0, maxRoutes);
  const notReached = new Set(planned.slice(maxRoutes).map(item => item.route));
  const queue: Task[] = inScope.flatMap(item => viewports.map(viewport => ({ ...item, viewport })));
  const total = queue.length;

  const summaries: PageScanSummary[] = [];
  const scanned: ScannedPage[] = [];
  let stoppedReason: string | undefined;
  let consecutiveLoginRedirects = 0;

  await withBrowser(async browser => {
    const contexts = new Map<ViewportName, BrowserContext>();

    for (const viewport of viewports) {
      contexts.set(viewport, await newContext(browser, {
          storageState: input.storage_state,
          viewport,
          localStorage: input.local_storage,
          origin: baseUrl.origin
        }));
    }

    const runTask = async (task: Task) => {
      const context = contexts.get(task.viewport) as BrowserContext;
      const page = await context.newPage();

      try {
        const navigation = await openPage(page, task.url, {
          waitFor: input.wait_for,
          waitUntil: input.wait_until,
          settleMs: input.settle_ms,
          timeoutMs: input.timeout_ms,
          loginPattern: input.login_pattern,
          busySelector: input.busy_selector
        });

        if (navigation.loginRedirect) {
          consecutiveLoginRedirects += 1;
          summaries.push({
            route: task.route,
            viewport: task.viewport,
            status: 'login_redirect',
            final_url: navigation.finalUrl,
            http_status: navigation.httpStatus
          });
          return;
        }

        consecutiveLoginRedirects = 0;
        const results = await runAxe(page, input);
        scanned.push({ label: pageLabel(task.route, task.viewport, viewports.length), results });
        summaries.push({
          route: task.route,
          viewport: task.viewport,
          status: 'scanned',
          final_url: navigation.finalUrl,
          redirected: navigation.redirected,
          http_status: navigation.httpStatus,
          violations: results.violations.reduce((count, rule) => count + rule.nodes.length, 0),
          settled: navigation.settled,
          ...(navigation.stillLoading ? { still_loading: navigation.stillLoading } : {})
        });
      } catch (error) {
        summaries.push({ route: task.route, viewport: task.viewport, status: 'error', error: firstLine(error) });
      } finally {
        await page.close().catch(() => undefined);
        await onProgress?.(summaries.length, total, `${task.route} [${task.viewport}]`);
      }
    };

    // Open the first page alone. If it goes to a sign-in page, the session is missing or expired,
    // and every other page would do the same.
    const first = queue.shift();

    if (first) {
      await runTask(first);

      if (summaries[0]?.status === 'login_redirect') {
        stoppedReason =
          `The first route went to a sign-in page (${summaries[0].final_url}). ` +
          'Give a storage_state file with a signed-in session, or make a new one if it has expired.';
      }
    }

    const worker = async () => {
      while (!stoppedReason && queue.length > 0) {
        if (Date.now() - started > timeBudget) {
          stoppedReason = `The time budget of ${timeBudget} ms ran out. Call again with the routes not reached.`;
          return;
        }

        if (consecutiveLoginRedirects >= MAX_CONSECUTIVE_LOGIN_REDIRECTS) {
          stoppedReason = `${consecutiveLoginRedirects} routes in a row went to a sign-in page. The session has probably expired.`;
          return;
        }

        const task = queue.shift() as Task;
        await runTask(task);
      }
    };

    await Promise.all(Array.from({ length: concurrency }, worker));

    queue.forEach(task => notReached.add(task.route));
  });

  const { rules, needsReview, issuesByImpact } = aggregateViolations(scanned);
  const count = (status: PageScanSummary['status']) => summaries.filter(page => page.status === status).length;

  const report: RouteScanReport = {
    base_url: baseUrl.origin,
    generated_at: new Date().toISOString(),
    wcag_level: input.wcag_level ?? 'AA',
    viewports,
    ...(stoppedReason ? { stopped_reason: stoppedReason } : {}),
    summary: {
      routes_requested: input.routes.length,
      pages_planned: total,
      pages_scanned: count('scanned'),
      pages_not_settled: summaries.filter(page => page.status === 'scanned' && page.settled === false).length,
      login_redirects: count('login_redirect'),
      errors: count('error'),
      routes_skipped: skipped.length,
      routes_not_reached: notReached.size,
      rules_failed: rules.length,
      unique_issues: rules.reduce((sum, rule) => sum + rule.element_count, 0),
      issues_by_impact: issuesByImpact
    },
    rules,
    needs_review: needsReview,
    pages: summaries,
    skipped_routes: skipped,
    not_reached_routes: [...notReached]
  };

  const withFiles = await writeReportFiles(report, input.report_dir);
  const compact = compactReport(withFiles);

  return { report: withFiles, compact, text: routeReportMarkdown(withFiles, { full: false }) };
};
