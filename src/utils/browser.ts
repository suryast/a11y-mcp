import { access } from 'node:fs/promises';
import { chromium, type Browser, type BrowserContext, type BrowserContextOptions, type Page, type Request } from 'playwright';
import type { NavigationResult, ViewportName, WaitUntil } from '../types.js';

const VIEWPORTS: Record<ViewportName, BrowserContextOptions> = {
  desktop: { viewport: { width: 1280, height: 800 } },
  mobile: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3 }
};

/**
 * Paths that end or change the session. The crawler and the route scan never open them,
 * because one visit can sign out the session that a storage state file holds.
 */
export const UNSAFE_PATH_PATTERN = /log-?out|log-?off|sign-?out|sign-?off/i;

/** Matches the path of a typical sign-in page. Callers can replace it. */
export const DEFAULT_LOGIN_PATTERN = '(log|sign)-?in';

export const DEFAULT_TIMEOUT_MS = 30_000;
export const DEFAULT_SETTLE_MS = 5_000;

/** Elements that show the page is still loading. Callers can add their own spinner selectors. */
export const DEFAULT_BUSY_SELECTOR = '[aria-busy="true"]';

/** How long the network and the DOM must stay unchanged before the page counts as settled. */
const QUIET_MS = 500;

/** Most requests or busy elements to name when a page does not settle. */
const MAX_NAMED = 5;

/** Long-lived connections never end, so they do not count as requests in flight. */
const IGNORED_RESOURCE_TYPES = new Set(['websocket', 'eventsource']);

export interface NavigationOptions {
  waitUntil?: WaitUntil;
  waitFor?: string;
  settleMs?: number;
  timeoutMs?: number;
  loginPattern?: string;
  busySelector?: string;
}

/** Launches one headless browser for one tool call and always closes it. */
export const withBrowser = async <T>(fn: (browser: Browser) => Promise<T>): Promise<T> => {
  const browser = await chromium.launch({ headless: true });

  try {
    return await fn(browser);
  } finally {
    await browser.close().catch(() => undefined);
  }
};

export const newContext = async (
  browser: Browser,
  options: { storageState?: string; viewport?: ViewportName; localStorage?: Record<string, string>; origin?: string } = {}
): Promise<BrowserContext> => {
  const { storageState, viewport = 'desktop', localStorage, origin } = options;

  if (storageState) {
    try {
      await access(storageState);
    } catch {
      throw new Error(`storage_state file not found or not readable: ${storageState}`);
    }
  }

  const context = await browser.newContext({ ...VIEWPORTS[viewport], ...(storageState ? { storageState } : {}) });

  if (localStorage && Object.keys(localStorage).length > 0 && origin) {
    // The script runs in every page and frame before the app loads. It sets the keys only on the
    // target origin, so a redirect to a sign-in host does not get them.
    await context.addInitScript(
      ({ values, origin }) => {
        if (window.location.origin !== origin) {
          return;
        }

        for (const [key, value] of Object.entries(values)) {
          window.localStorage.setItem(key, value);
        }
      },
      { values: localStorage, origin }
    );
  }

  return context;
};

/**
 * Waits until a single-page app has rendered into its mount element.
 * A page with no known mount element is ready when the load event has fired.
 */
const waitForRender = async (page: Page, timeoutMs: number) => {
  await page.waitForFunction(
    () => {
      const root =
        document.querySelector('[data-v-app]') ??
        document.querySelector('#app') ??
        document.querySelector('#root') ??
        document.querySelector('#__next') ??
        document.querySelector('#__nuxt');

      if (!root) {
        return document.readyState === 'complete';
      }

      return root.childElementCount > 0;
    },
    undefined,
    { timeout: timeoutMs }
  );
};

const shorten = (text: string) => (text.length > 120 ? `${text.slice(0, 120)}...` : text);

/** A request without its query string or fragment. A data: or blob: URL shows only its scheme. */
const requestLabel = (request: Request) => {
  const url = new URL(request.url());
  const name = /^https?:$/.test(url.protocol) ? displayUrl(url) : url.protocol;
  return shorten(`${request.method()} ${name}`);
};

/** Turns labels into lines such as "unfinished request: GET /a (x2)", with a limit on their number. */
const nameSome = (labels: string[], kind: string) => {
  const counts = new Map<string, number>();
  labels.forEach(label => counts.set(label, (counts.get(label) ?? 0) + 1));

  const lines = [...counts].slice(0, MAX_NAMED).map(([label, count]) => `${kind}: ${label}${count > 1 ? ` (x${count})` : ''}`);
  const more = counts.size - lines.length;
  return more > 0 ? [...lines, `${kind}: ${more} more`] : lines;
};

/**
 * Records the requests of a page from before navigation starts. A request that started
 * before the settle wait (for example, a form's data request during page load) still counts.
 */
export const trackRequests = (page: Page) => {
  const open = new Set<Request>();
  let lastChange = Date.now();
  let lastRequest: Request | undefined;

  const onStart = (request: Request) => {
    if (IGNORED_RESOURCE_TYPES.has(request.resourceType())) {
      return;
    }

    open.add(request);
    lastRequest = request;
    lastChange = Date.now();
  };
  const onEnd = (request: Request) => {
    if (open.delete(request)) {
      lastRequest = request;
      lastChange = Date.now();
    }
  };

  page.on('request', onStart);
  page.on('requestfinished', onEnd);
  page.on('requestfailed', onEnd);

  return {
    /** Names what keeps the network busy. The list is empty when the network is quiet. */
    pending: (): string[] => {
      if (open.size > 0) {
        return nameSome([...open].map(requestLabel), 'unfinished request');
      }

      return lastRequest && Date.now() - lastChange < QUIET_MS
        ? [`requests still active, last: ${requestLabel(lastRequest)}`]
        : [];
    },
    dispose: () => {
      page.off('request', onStart);
      page.off('requestfinished', onEnd);
      page.off('requestfailed', onEnd);
    }
  };
};

interface DomState {
  quietMs: number;
  /** Labels of the visible elements that match the busy selector, such as "div#list.loading". */
  busy: string[];
  /** Label of the element that changed last. */
  lastChanged?: string;
  invalidSelector?: boolean;
}

/** Starts to record DOM changes in the page. It is safe to call again after a navigation. */
const watchDom = (page: Page) =>
  page.evaluate(() => {
    const win = window as unknown as { __axeMcpLastMutation?: number; __axeMcpLastTarget?: Node };

    if (win.__axeMcpLastMutation !== undefined) {
      return;
    }

    win.__axeMcpLastMutation = performance.now();
    new MutationObserver(records => {
      win.__axeMcpLastMutation = performance.now();
      win.__axeMcpLastTarget = records[records.length - 1]?.target;
    }).observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  });

const readDomState = (page: Page, busySelector: string) =>
  page.evaluate((selector): DomState => {
    const win = window as unknown as { __axeMcpLastMutation?: number; __axeMcpLastTarget?: Node };
    const quietMs = win.__axeMcpLastMutation === undefined ? 0 : performance.now() - win.__axeMcpLastMutation;
    let elements: Element[];

    const label = (element: Element) => {
      // Read the attribute, because a form field named "id" replaces form.id.
      const idValue = element.getAttribute('id');
      const id = idValue ? `#${idValue}` : '';
      const classes = [...element.classList].slice(0, 2).map(name => `.${name}`).join('');
      return `${element.tagName.toLowerCase()}${id}${classes}`;
    };

    try {
      elements = [...document.querySelectorAll(selector)];
    } catch {
      return { quietMs, busy: [], invalidSelector: true };
    }

    const visible = elements.filter(element => {
      const style = getComputedStyle(element);
      return element.getClientRects().length > 0 && style.visibility !== 'hidden' && style.display !== 'none';
    });

    const target = win.__axeMcpLastTarget;
    const changed = target instanceof Element ? target : target?.parentElement;

    return { quietMs, busy: visible.map(label), lastChanged: changed ? label(changed) : undefined };
  }, busySelector);

/**
 * Waits until the page has settled, or until maxMs passes. A page has settled when no HTTP request
 * has been in flight for 500 ms, the DOM has not changed for 500 ms, and no visible element matches
 * busySelector. Returns an empty list when the page settled. When maxMs passed first, it returns
 * what was still loading, so the caller can report that the scan may have missed content.
 */
export const waitForSettle = async (
  page: Page,
  network: ReturnType<typeof trackRequests>,
  maxMs: number,
  busySelector: string
): Promise<string[]> => {
  if (maxMs <= 0) {
    return [];
  }

  const deadline = Date.now() + maxMs;
  let reasons: string[] = [];

  while (Date.now() < deadline) {
    let dom: DomState;

    try {
      await watchDom(page);
      dom = await readDomState(page, busySelector);
    } catch {
      // The page navigated during the check (for example, a client-side redirect). Check again.
      reasons = ['the page was still navigating'];
      await page.waitForTimeout(100);
      continue;
    }

    if (dom.invalidSelector) {
      throw new Error(`busy_selector is not a valid CSS selector: ${busySelector}`);
    }

    reasons = [
      ...network.pending(),
      ...nameSome(dom.busy.map(shorten), 'busy element visible'),
      ...(dom.quietMs < QUIET_MS ? [`page content still changing${dom.lastChanged ? `, last in ${shorten(dom.lastChanged)}` : ''}`] : [])
    ];

    if (reasons.length === 0) {
      return [];
    }

    await page.waitForTimeout(100);
  }

  return reasons;
};

/** The URL without its query string and fragment. Sign-in redirects carry one-time tokens there. */
export const displayUrl = (url: URL) => `${url.origin}${url.pathname}`;

const normalisePath = (url: URL) => {
  const path = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, '') : url.pathname;
  return `${path}${url.search}`;
};

/**
 * Opens a URL, waits for the app to render and settle, and reports where the browser ended up.
 * It throws when the page does not load or render within the timeout.
 */
export const openPage = async (page: Page, url: string, options: NavigationOptions = {}): Promise<NavigationResult> => {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const loginRegex = new RegExp(options.loginPattern ?? DEFAULT_LOGIN_PATTERN, 'i');

  const network = trackRequests(page);

  try {
    return await navigate(page, url, network, options, timeoutMs, loginRegex);
  } finally {
    network.dispose();
  }
};

const navigate = async (
  page: Page,
  url: string,
  network: ReturnType<typeof trackRequests>,
  options: NavigationOptions,
  timeoutMs: number,
  loginRegex: RegExp
): Promise<NavigationResult> => {
  const response = await page.goto(url, { waitUntil: options.waitUntil ?? 'load', timeout: timeoutMs });

  if (options.waitFor) {
    await page.waitForSelector(options.waitFor, { state: 'attached', timeout: timeoutMs });
  } else {
    try {
      await waitForRender(page, timeoutMs);
    } catch {
      throw new Error(
        `The page did not render content within ${timeoutMs} ms. Set wait_for to a selector that shows the page is ready.`
      );
    }
  }

  const stillLoading = await waitForSettle(
    page,
    network,
    options.settleMs ?? DEFAULT_SETTLE_MS,
    options.busySelector ?? DEFAULT_BUSY_SELECTOR
  );

  const requested = new URL(url);
  const final = new URL(page.url());
  const redirected = requested.origin !== final.origin || normalisePath(requested) !== normalisePath(final);
  const loginRedirect = redirected && loginRegex.test(final.pathname) && !loginRegex.test(requested.pathname);

  return {
    requestedUrl: url,
    finalUrl: displayUrl(final),
    httpStatus: response?.status() ?? null,
    redirected,
    loginRedirect,
    settled: stillLoading.length === 0,
    ...(stillLoading.length > 0 ? { stillLoading } : {})
  };
};
