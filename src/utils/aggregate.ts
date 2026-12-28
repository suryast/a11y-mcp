import type { AxeResults } from 'axe-core';
import type { AggregatedRule, Impact, PageScanSummary, RouteScanReport, ViewportName } from '../types.js';
import { formatTarget, getNodeSummary, truncateHtml } from './formatter.js';

export interface ScannedPage {
  label: string;
  results: AxeResults;
}

const IMPACT_ORDER: Impact[] = ['critical', 'serious', 'moderate', 'minor'];

const impactRank = (impact?: Impact) => {
  const rank = impact ? IMPACT_ORDER.indexOf(impact) : -1;
  return rank === -1 ? IMPACT_ORDER.length : rank;
};

export const pageLabel = (route: string, viewport: ViewportName, viewportCount: number) =>
  viewportCount > 1 ? `${route} [${viewport}]` : route;

/**
 * Merges the axe results of many pages. One issue is one rule on one selector.
 * A shared component that fails on 40 pages is one issue with 40 pages, not 40 issues.
 */
export const aggregateViolations = (pages: ScannedPage[]) => {
  const rules = new Map<
    string,
    {
      meta: Omit<AggregatedRule, 'page_count' | 'element_count' | 'nodes'>;
      pages: Set<string>;
      nodes: Map<string, { html: string; failure_summary?: string; pages: Set<string> }>;
    }
  >();
  const review = new Map<string, { help: string; help_url: string; pages: Set<string> }>();

  for (const { label, results } of pages) {
    for (const violation of results.violations) {
      let rule = rules.get(violation.id);

      if (!rule) {
        rule = {
          meta: {
            id: violation.id,
            impact: violation.impact ?? undefined,
            help: violation.help,
            help_url: violation.helpUrl,
            wcag: violation.tags.filter(tag => tag.startsWith('wcag'))
          },
          pages: new Set(),
          nodes: new Map()
        };
        rules.set(violation.id, rule);
      }

      rule.pages.add(label);

      for (const node of violation.nodes) {
        const key = formatTarget(node.target).join(' >>> ');
        const existing = rule.nodes.get(key);

        if (existing) {
          existing.pages.add(label);
        } else {
          rule.nodes.set(key, {
            html: truncateHtml(node.html),
            failure_summary: getNodeSummary(node),
            pages: new Set([label])
          });
        }
      }
    }

    for (const incomplete of results.incomplete) {
      const entry = review.get(incomplete.id) ?? { help: incomplete.help, help_url: incomplete.helpUrl, pages: new Set() };
      entry.pages.add(label);
      review.set(incomplete.id, entry);
    }
  }

  const aggregatedRules: AggregatedRule[] = [...rules.values()]
    .map(rule => ({
      ...rule.meta,
      page_count: rule.pages.size,
      element_count: rule.nodes.size,
      nodes: [...rule.nodes.entries()]
        .map(([target, node]) => ({ target, html: node.html, failure_summary: node.failure_summary, pages: [...node.pages] }))
        .sort((a, b) => b.pages.length - a.pages.length)
    }))
    .sort(
      (a, b) =>
        impactRank(a.impact) - impactRank(b.impact) || b.page_count - a.page_count || b.element_count - a.element_count
    );

  const needsReview = [...review.entries()]
    .map(([id, entry]) => ({ id, help: entry.help, help_url: entry.help_url, page_count: entry.pages.size }))
    .sort((a, b) => b.page_count - a.page_count);

  const issuesByImpact: Record<Impact, number> = { critical: 0, serious: 0, moderate: 0, minor: 0 };

  for (const rule of aggregatedRules) {
    if (rule.impact) {
      issuesByImpact[rule.impact] += rule.element_count;
    }
  }

  return { rules: aggregatedRules, needsReview, issuesByImpact };
};

/** Returns a copy of the report with fewer elements and pages per rule, for a tool reply. */
export const compactReport = (report: RouteScanReport, maxNodes = 5, maxPages = 10): RouteScanReport => ({
  ...report,
  rules: report.rules.map(rule => ({
    ...rule,
    nodes: rule.nodes.slice(0, maxNodes).map(node => ({
      ...node,
      pages: node.pages.length > maxPages ? [...node.pages.slice(0, maxPages), `... ${node.pages.length - maxPages} more`] : node.pages
    }))
  })),
  pages: report.pages.filter(page => page.status !== 'scanned' || page.settled === false)
});

const statusLabel = (page: PageScanSummary) =>
  page.status === 'scanned' && page.settled === false ? 'scanned (not settled)' : page.status;

const escapeCell = (text: string) => text.replace(/\|/g, '\\|').replace(/\n/g, ' ');

export const routeReportMarkdown = (report: RouteScanReport, options: { full: boolean }) => {
  const { summary } = report;
  const maxNodes = options.full ? Infinity : 3;
  const maxPages = options.full ? Infinity : 5;
  const lines: string[] = [];

  lines.push('# Accessibility route scan');
  lines.push('');
  lines.push(`Base URL: ${report.base_url}`);
  lines.push(`WCAG level: ${report.wcag_level}. Viewports: ${report.viewports.join(', ')}.`);
  lines.push('');

  if (report.stopped_reason) {
    lines.push(`**Scan stopped early:** ${report.stopped_reason}`);
    lines.push('');
  }

  lines.push('## Coverage');
  lines.push(`- Pages scanned: ${summary.pages_scanned} of ${summary.pages_planned} planned (${summary.routes_requested} routes requested)`);

  if (summary.pages_not_settled > 0) {
    lines.push(`- Pages still loading when settle_ms passed: ${summary.pages_not_settled}. Their results can be incomplete.`);
  }
  lines.push(`- Redirected to a sign-in page (not scanned): ${summary.login_redirects}`);
  lines.push(`- Failed to load (not scanned): ${summary.errors}`);
  lines.push(`- Routes skipped: ${summary.routes_skipped}`);
  lines.push(`- Routes not reached: ${summary.routes_not_reached}`);
  lines.push('');
  lines.push('## Issues');
  lines.push(
    `- ${summary.unique_issues} unique issues in ${summary.rules_failed} rules ` +
      `(critical ${summary.issues_by_impact.critical}, serious ${summary.issues_by_impact.serious}, ` +
      `moderate ${summary.issues_by_impact.moderate}, minor ${summary.issues_by_impact.minor})`
  );
  lines.push('- One issue is one rule on one element selector, counted once however many pages show it.');
  lines.push('- Automated checks find only part of all WCAG problems. Test keyboard use and a screen reader as well.');
  lines.push('');

  if (report.rules.length > 0) {
    lines.push('| Impact | Rule | Pages | Elements | Help |');
    lines.push('| --- | --- | --- | --- | --- |');
    report.rules.forEach(rule => {
      lines.push(
        `| ${rule.impact ?? 'n/a'} | ${rule.id} | ${rule.page_count} | ${rule.element_count} | [${escapeCell(rule.help)}](${rule.help_url}) |`
      );
    });
    lines.push('');

    report.rules.forEach(rule => {
      lines.push(`### ${rule.id} (${rule.impact ?? 'n/a'})`);
      lines.push(`${rule.help}. WCAG: ${rule.wcag.join(', ') || 'none (best practice)'}`);

      rule.nodes.slice(0, maxNodes).forEach(node => {
        const pages = node.pages.slice(0, maxPages);
        const more = node.pages.length - pages.length;
        lines.push(`- \`${node.target}\` on ${node.pages.length} page(s): ${pages.join(', ')}${more > 0 ? `, and ${more} more` : ''}`);
        lines.push(`  - HTML: \`${escapeCell(node.html)}\``);

        if (node.failure_summary) {
          lines.push(`  - Fix: ${escapeCell(node.failure_summary)}`);
        }
      });

      if (rule.nodes.length > maxNodes) {
        lines.push(`- ... ${rule.nodes.length - maxNodes} more elements in the full report`);
      }

      lines.push('');
    });
  }

  if (report.needs_review.length > 0) {
    lines.push('## Needs manual review');
    lines.push('axe could not decide these checks. A person must check them.');
    report.needs_review.forEach(item => {
      lines.push(`- ${item.id} on ${item.page_count} page(s): ${item.help}`);
    });
    lines.push('');
  }

  const problemPages = report.pages.filter(page => page.status !== 'scanned');

  if (problemPages.length > 0) {
    lines.push('## Pages not scanned');
    problemPages.forEach(page => {
      const detail = page.status === 'login_redirect' ? `went to ${page.final_url}` : page.error;
      lines.push(`- ${page.route} [${page.viewport}]: ${page.status}${detail ? ` (${detail})` : ''}`);
    });
    lines.push('');
  }

  const unsettledPages = report.pages.filter(page => page.status === 'scanned' && page.settled === false);

  if (unsettledPages.length > 0) {
    lines.push('## Pages that did not settle');
    lines.push('These pages still had requests, DOM changes or a busy element when settle_ms passed. Scan them again with a larger settle_ms.');
    unsettledPages.forEach(page => {
      lines.push(`- ${page.route} [${page.viewport}]`);
      page.still_loading?.forEach(reason => lines.push(`  - ${reason}`));
    });
    lines.push('');
  }

  if (report.skipped_routes.length > 0) {
    lines.push('## Routes skipped');
    report.skipped_routes.forEach(item => lines.push(`- ${item.route}: ${item.reason}`));
    lines.push('');
  }

  if (report.not_reached_routes.length > 0) {
    lines.push('## Routes not reached');
    lines.push('Call audit_routes again with these routes to continue.');
    lines.push(report.not_reached_routes.join(', '));
    lines.push('');
  }

  if (options.full) {
    lines.push('## All pages');
    lines.push('| Route | Viewport | Status | Violations | Final URL |');
    lines.push('| --- | --- | --- | --- | --- |');
    report.pages.forEach(page => {
      lines.push(`| ${page.route} | ${page.viewport} | ${statusLabel(page)} | ${page.violations ?? ''} | ${page.final_url ?? ''} |`);
    });
    lines.push('');
  } else if (report.report_files) {
    lines.push(`Full report: ${report.report_files.markdown} (JSON: ${report.report_files.json})`);
  }

  return lines.join('\n');
};
