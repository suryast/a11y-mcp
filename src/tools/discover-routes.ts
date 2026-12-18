import type { Page } from 'playwright';
import type { DiscoverRoutesInput, DiscoveredRoute, RouteDiscoveryReport } from '../types.js';
import { newContext, openPage, UNSAFE_PATH_PATTERN, withBrowser } from '../utils/browser.js';
import type { ProgressCallback } from './audit-routes.js';

export const DEFAULT_MAX_PAGES = 30;
export const DEFAULT_DISCOVERY_BUDGET_MS = 120_000;

/** Links to files, not pages. The crawler does not open them. */
const FILE_EXTENSION = /\.(pdf|zip|csv|xlsx?|docx?|pptx?|png|jpe?g|gif|svg|webp|ico|mp4|mp3|json|xml|txt|js|css)$/i;

interface PageFindings {
  routerRoutes: { path: string; name?: string; redirect: boolean }[];
  links: string[];
}

/**
 * Reads the routes of a Vue 3 app (vue-router 4) from the mounted app, and the links on the page.
 * Vue sets __vue_app__ on the mount element in production builds too.
 */
const readPage = (page: Page): Promise<PageFindings> =>
  page.evaluate(() => {
    type RouteRecord = { path: string; name?: unknown; redirect?: unknown };
    type Router = { getRoutes?: () => RouteRecord[]; options?: { history?: { base?: string } } };
    type VueElement = Element & { __vue_app__?: { config?: { globalProperties?: { $router?: Router } } } };

    const findings: PageFindings = { routerRoutes: [], links: [] };
    const mounts = [...document.querySelectorAll('[data-v-app]'), document.querySelector('#app')].filter(
      (element): element is Element => element !== null
    );

    for (const mount of mounts) {
      const router = (mount as VueElement).__vue_app__?.config?.globalProperties?.$router;

      if (!router?.getRoutes) {
        continue;
      }

      const base = (router.options?.history?.base ?? '').replace(/\/+$/, '');

      for (const route of router.getRoutes()) {
        const routePath = route.path.startsWith('/') ? route.path : `/${route.path}`;
        findings.routerRoutes.push({
          path: `${base}${routePath}`.replace(/\/{2,}/g, '/'),
          name: typeof route.name === 'string' ? route.name : undefined,
          redirect: Boolean(route.redirect)
        });
      }

      break;
    }

    document.querySelectorAll('a[href]').forEach(anchor => {
      findings.links.push((anchor as HTMLAnchorElement).href);
    });

    return findings;
  });

/** A path segment that looks like a record ID: a Mongo ObjectId, a UUID or a number. */
const ID_SEGMENT = /^([0-9a-f]{24}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\d+)$/i;

/** Replaces ID segments with :id, so /items/123 and /items/456 share the template /items/:id. */
export const pathTemplate = (routePath: string) =>
  routePath
    .split('/')
    .map(segment => (ID_SEGMENT.test(segment) ? ':id' : segment))
    .join('/');

const isDynamic = (routePath: string) => /(^|\/):/.test(routePath) || routePath.includes('*') || routePath.includes('(');

export const discoverRoutes = async (
  input: DiscoverRoutesInput,
  onProgress?: ProgressCallback
): Promise<RouteDiscoveryReport> => {
  const started = Date.now();
  const baseUrl = new URL(input.base_url);
  const maxPages = input.max_pages ?? DEFAULT_MAX_PAGES;
  const timeBudget = input.time_budget_ms ?? DEFAULT_DISCOVERY_BUDGET_MS;
  const followLinks = input.follow_links ?? true;
  const prefixes = (input.path_prefixes ?? []).filter(Boolean);
  const userExcludes = (input.exclude_patterns ?? []).map(pattern => new RegExp(pattern, 'i'));

  const routes = new Map<string, DiscoveredRoute>();
  const dynamicRoutes = new Map<string, string | undefined>();
  const redirectRoutes = new Set<string>();
  const excluded = new Set<string>();
  const templateExamples = new Map<string, string>();
  const similarSeen = new Set<string>();
  const visited: RouteDiscoveryReport['visited'] = [];
  const queued = new Set<string>();
  const queue: string[] = [];
  let stoppedReason: string | undefined;

  const inScope = (routePath: string) => prefixes.length === 0 || prefixes.some(prefix => routePath.startsWith(prefix));

  const isExcluded = (routePath: string) =>
    UNSAFE_PATH_PATTERN.test(routePath) || FILE_EXTENSION.test(routePath) || userExcludes.some(regex => regex.test(routePath));

  const addRoute = (rawPath: string, source: DiscoveredRoute['sources'][number], name?: string) => {
    const routePath = rawPath.length > 1 ? rawPath.replace(/\/+$/, '') : rawPath;

    if (!inScope(routePath)) {
      return;
    }

    if (isExcluded(routePath)) {
      excluded.add(routePath);
      return;
    }

    // Keep one real example for each template. The others are counted, not opened.
    const template = pathTemplate(routePath);

    if (template !== routePath) {
      const example = templateExamples.get(template);

      if (example && example !== routePath) {
        const exampleRoute = routes.get(example);

        if (exampleRoute && !similarSeen.has(routePath)) {
          similarSeen.add(routePath);
          exampleRoute.similar_count = (exampleRoute.similar_count ?? 0) + 1;
        }

        return;
      }

      templateExamples.set(template, routePath);
    }

    const existing = routes.get(routePath);

    if (existing) {
      if (!existing.sources.includes(source)) {
        existing.sources.push(source);
      }

      existing.router_name ??= name;
    } else {
      routes.set(routePath, {
        path: routePath,
        sources: [source],
        ...(template !== routePath ? { template } : {}),
        ...(name ? { router_name: name } : {})
      });
    }

    // Visit each path once. Query strings are dropped, because they can hold one-time tokens.
    if (!queued.has(routePath)) {
      queued.add(routePath);
      queue.push(routePath);
    }
  };

  /** Turns a link into a same-origin path, or returns null. */
  const toPath = (href: string) => {
    try {
      const url = new URL(href, baseUrl);

      if (url.origin !== baseUrl.origin) {
        return null;
      }

      return url.pathname.length > 1 ? url.pathname.replace(/\/+$/, '') : url.pathname;
    } catch {
      return null;
    }
  };

  for (const start of input.start_paths?.length ? input.start_paths : ['/']) {
    const startPath = toPath(start);

    if (startPath) {
      addRoute(startPath, 'start');
    }
  }

  await withBrowser(async browser => {
    const context = await newContext(browser, {
      storageState: input.storage_state,
      localStorage: input.local_storage,
      origin: baseUrl.origin
    });

    while (queue.length > 0) {
      if (visited.length >= maxPages) {
        stoppedReason = `The crawler opened max_pages (${maxPages}) pages.`;
        break;
      }

      if (Date.now() - started > timeBudget) {
        stoppedReason = `The time budget of ${timeBudget} ms ran out.`;
        break;
      }

      const routePath = queue.shift() as string;
      const page = await context.newPage();

      try {
        const navigation = await openPage(page, new URL(routePath, baseUrl).href, {
          waitFor: input.wait_for,
          waitUntil: input.wait_until,
          settleMs: input.settle_ms,
          timeoutMs: input.timeout_ms,
          loginPattern: input.login_pattern,
          busySelector: input.busy_selector
        });

        visited.push({ path: routePath, final_url: navigation.finalUrl, login_redirect: navigation.loginRedirect });

        if (navigation.loginRedirect) {
          if (visited.length === 1) {
            stoppedReason =
              `The first page went to a sign-in page (${navigation.finalUrl}). ` +
              'Give a storage_state file with a signed-in session, or make a new one if it has expired.';
            break;
          }

          continue;
        }

        const findings = await readPage(page);

        for (const route of findings.routerRoutes) {
          if (route.redirect) {
            redirectRoutes.add(route.path);
          } else if (isDynamic(route.path)) {
            dynamicRoutes.set(route.path, route.name);
          } else {
            addRoute(route.path, 'router', route.name);
          }
        }

        if (followLinks) {
          for (const link of findings.links) {
            const linkPath = toPath(link);

            if (linkPath) {
              addRoute(linkPath, 'link');
            }
          }
        }
      } catch (error) {
        const message = error instanceof Error ? (error.message.split('\n')[0] ?? error.message) : String(error);
        visited.push({ path: routePath, error: message });
      } finally {
        await page.close().catch(() => undefined);
        await onProgress?.(visited.length, Math.min(maxPages, queued.size), routePath);
      }
    }
  });

  const visitedPaths = new Set(visited.map(entry => entry.path));

  return {
    base_url: baseUrl.origin,
    ...(stoppedReason ? { stopped_reason: stoppedReason } : {}),
    routes: [...routes.values()].sort((a, b) => a.path.localeCompare(b.path)),
    dynamic_routes: [...dynamicRoutes.entries()]
      .map(([routePath, name]) => ({ path: routePath, ...(name ? { router_name: name } : {}) }))
      .sort((a, b) => a.path.localeCompare(b.path)),
    redirect_routes: [...redirectRoutes].sort(),
    visited,
    excluded_paths: [...excluded].sort(),
    not_visited: [...queued].filter(routePath => !visitedPaths.has(routePath))
  };
};

export const discoveryMarkdown = (report: RouteDiscoveryReport) => {
  const lines: string[] = [];
  const signedOut = report.visited.filter(entry => entry.login_redirect).length;
  const failed = report.visited.filter(entry => entry.error).length;

  lines.push('# Route discovery');
  lines.push('');

  if (report.stopped_reason) {
    lines.push(`**Stopped:** ${report.stopped_reason}`);
    lines.push('');
  }

  lines.push(`- Static routes found: ${report.routes.length} (paths that differ only by a record ID count once)`);
  lines.push(`- Routes with parameters (need real values before a scan): ${report.dynamic_routes.length}`);
  lines.push(`- Pages opened: ${report.visited.length} (sign-in redirects: ${signedOut}, failed: ${failed})`);
  lines.push(`- Paths excluded (sign-out, files or exclude_patterns): ${report.excluded_paths.length}`);
  lines.push(`- Paths found but not opened: ${report.not_visited.length}`);
  lines.push('');
  lines.push('## Static routes');
  report.routes.forEach(route => {
    const similar = route.similar_count ? `, ${route.similar_count} more like ${route.template}` : '';
    lines.push(`- ${route.path} (${route.sources.join(', ')}${similar})`);
  });

  if (report.dynamic_routes.length > 0) {
    lines.push('');
    lines.push('## Routes with parameters');
    report.dynamic_routes.forEach(route => lines.push(`- ${route.path}${route.router_name ? ` (${route.router_name})` : ''}`));
  }

  return lines.join('\n');
};
