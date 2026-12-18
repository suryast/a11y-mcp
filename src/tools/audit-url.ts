import { AxeBuilder } from '@axe-core/playwright';
import type { Page } from 'playwright';
import type { AxeResults } from 'axe-core';
import type { AuditBaseInput, AuditUrlInput, NavigationResult } from '../types.js';
import { newContext, openPage, withBrowser } from '../utils/browser.js';
import { normalizeSelectors, resolveWcagTags } from '../utils/config.js';

/** Runs axe on a page that is already open. */
export const runAxe = async (page: Page, input: AuditBaseInput): Promise<AxeResults> => {
  let builder = new AxeBuilder({ page }).withTags(resolveWcagTags(input.wcag_level));

  normalizeSelectors(input.include_selectors).forEach(selector => {
    builder = builder.include(selector);
  });

  normalizeSelectors(input.exclude_selectors).forEach(selector => {
    builder = builder.exclude(selector);
  });

  return builder.analyze();
};

export interface AuditUrlResult {
  results: AxeResults;
  navigation: NavigationResult;
}

export const auditUrl = async (input: AuditUrlInput): Promise<AuditUrlResult> =>
  withBrowser(async browser => {
    const context = await newContext(browser, {
      storageState: input.storage_state,
      viewport: input.viewport,
      localStorage: input.local_storage,
      origin: new URL(input.url).origin
    });
    const page = await context.newPage();

    const navigation = await openPage(page, input.url, {
      waitFor: input.wait_for,
      waitUntil: input.wait_until,
      settleMs: input.settle_ms,
      timeoutMs: input.timeout_ms,
      loginPattern: input.login_pattern,
      busySelector: input.busy_selector
    });

    const results = await runAxe(page, input);
    return { results, navigation };
  });
