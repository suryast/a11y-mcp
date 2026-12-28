// Tests what waitForSettle reports. It uses a fake Playwright page with a jsdom document, not a browser.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';
import { routeReportMarkdown } from '../dist/utils/aggregate.js';
import { trackRequests, waitForSettle } from '../dist/utils/browser.js';

const BUSY = '[aria-busy="true"]';

const setUp = (t, body = '<main></main>') => {
  const { window } = new JSDOM(`<!DOCTYPE html><body>${body}</body>`, { runScripts: 'outside-only' });
  // jsdom has no layout, so every element that is in the document counts as drawn.
  window.Element.prototype.getClientRects = () => [{}];

  const page = new EventEmitter();
  page.evaluate = async (fn, arg) => window.eval(`(${fn})(${JSON.stringify(arg)})`);
  page.waitForTimeout = ms => new Promise(resolve => setTimeout(resolve, ms));

  const network = trackRequests(page);
  t.after(() => {
    network.dispose();
    window.close();
  });

  const start = (url, { method = 'GET', type = 'fetch' } = {}) => {
    const request = { url: () => url, method: () => method, resourceType: () => type };
    page.emit('request', request);
    return () => page.emit('requestfinished', request);
  };

  return { page, network, document: window.document, start, settle: (ms = 900) => waitForSettle(page, network, ms, BUSY) };
};

test('a quiet page settles with no reasons', async t => {
  const { settle } = setUp(t);
  assert.deepEqual(await settle(3000), []);
});

test('a request that finishes in time does not count', async t => {
  const { start, settle } = setUp(t);
  setTimeout(start('http://app.test/api/items'), 100);
  assert.deepEqual(await settle(3000), []);
});

test('an unfinished request is named without its query string or fragment', async t => {
  const { start, settle } = setUp(t);
  start('http://user:pass@app.test/api/slow?state=secret#token', { method: 'POST' });
  assert.deepEqual(await settle(), ['unfinished request: POST http://app.test/api/slow']);
});

test('equal requests are counted and long lists are cut', async t => {
  const { start, settle } = setUp(t);
  start('http://app.test/0?page=1');
  start('http://app.test/0?page=2');
  for (let i = 1; i < 8; i += 1) start(`http://app.test/${i}`);
  const reasons = await settle();
  assert.equal(reasons.length, 6);
  assert.equal(reasons[0], 'unfinished request: GET http://app.test/0 (x2)');
  assert.equal(reasons[5], 'unfinished request: 3 more');
});

test('a data URL shows only its scheme', async t => {
  const { start, settle } = setUp(t);
  start('data:text/plain,secret');
  assert.deepEqual(await settle(), ['unfinished request: GET data:']);
});

test('polling is named when no request is open', async t => {
  const { start, settle } = setUp(t);
  const timer = setInterval(() => start('http://app.test/poll')(), 50);
  t.after(() => clearInterval(timer));
  assert.deepEqual(await settle(), ['requests still active, last: GET http://app.test/poll']);
});

test('a WebSocket does not count', async t => {
  const { start, settle } = setUp(t);
  start('http://app.test/live', { type: 'websocket' });
  assert.deepEqual(await settle(3000), []);
});

test('a visible busy element is named', async t => {
  const { settle } = setUp(t, '<div id="list" class="table loading wide" aria-busy="true"></div><p hidden style="display:none" aria-busy="true"></p>');
  assert.deepEqual(await settle(), ['busy element visible: div#list.table.loading']);
});

test('the element that keeps changing is named', async t => {
  const { document, settle } = setUp(t, '<span id="clock">0</span>');
  const text = document.querySelector('#clock').firstChild;
  const timer = setInterval(() => (text.data = String(Date.now())), 50);
  t.after(() => clearInterval(timer));
  assert.deepEqual(await settle(), ['page content still changing, last in span#clock']);
});

test('a page that keeps navigating is named', async t => {
  const { page, settle } = setUp(t);
  page.evaluate = async () => {
    throw new Error('Execution context was destroyed');
  };
  assert.deepEqual(await settle(), ['the page was still navigating']);
});

test('settle_ms 0 turns the wait off', async t => {
  const { start, settle } = setUp(t);
  start('http://app.test/api/slow');
  assert.deepEqual(await settle(0), []);
});

test('a form with a field named "id" keeps its own label', async t => {
  const { settle } = setUp(t, '<form id="search" aria-busy="true"><input name="id"></form>');
  assert.deepEqual(await settle(), ['busy element visible: form#search']);
});

test('the route report lists the reasons under the page', () => {
  const report = {
    base_url: 'http://app.test',
    wcag_level: 'AA',
    viewports: ['desktop'],
    summary: { pages_not_settled: 1, issues_by_impact: {} },
    rules: [],
    needs_review: [],
    pages: [
      { route: '/', viewport: 'desktop', status: 'scanned', settled: true },
      { route: '/items', viewport: 'desktop', status: 'scanned', settled: false, still_loading: ['unfinished request: GET http://app.test/api/slow'] }
    ],
    skipped_routes: [],
    not_reached_routes: []
  };
  const text = routeReportMarkdown(report, { full: false });
  assert.match(text, /- \/items \[desktop\]\n  - unfinished request: GET http:\/\/app\.test\/api\/slow\n/);
});
