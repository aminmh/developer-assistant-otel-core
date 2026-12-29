// Checks for resources/browser.js in a fake browser. No dependencies: `node --test tests/`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const { install } = createRequire(import.meta.url)('../resources/browser.js');
const ORIGIN = 'https://shop.test';

function fakeBrowser({ supported = ['event', 'measure', 'resource', 'long-animation-frame'], mobile = true, connection = '3g', timers = false } = {}) {
  const observers = {};
  const pending = [];
  const listeners = {};
  const beacons = [];
  let clock = 100;
  let draws = 0;
  class PerformanceObserver {
    static supportedEntryTypes = supported;
    constructor(callback) { this.callback = callback; }
    observe(options) {
      if (!supported.includes(options.type)) throw new TypeError('unsupported');
      observers[options.type] = this.callback;
    }
  }
  const env = {
    crypto: { getRandomValues: (buffer) => { for (let i = 0; i < buffer.length; i++) buffer[i] = (i * 37 + 11 + draws * 101) % 256; draws++; return buffer; } },
    performance: { timeOrigin: 1_766_000_000_000, now: () => clock },
    navigator: { sendBeacon: (url, blob) => { beacons.push(blob); return true; }, userAgentData: { mobile }, connection: { effectiveType: connection } },
    location: { origin: ORIGIN, href: `${ORIGIN}/orders/1` },
    URL, Blob, PerformanceObserver,
    addEventListener: (type, handler) => { listeners[type] = handler; },
    document: { visibilityState: 'visible', addEventListener: (type, handler) => { listeners[type] = handler; } },
  };
  if (timers) {
    env.setTimeout = (fn, ms) => { const timer = { fn, at: clock + ms }; pending.push(timer); return timer; };
    env.clearTimeout = (timer) => { const i = pending.indexOf(timer); if (i >= 0) pending.splice(i, 1); };
  }
  return {
    env,
    emit: (type, ...entries) => observers[type]?.({ getEntries: () => entries }),
    advance: (ms) => {
      clock += ms;
      for (let due = pending.find((t) => t.at <= clock); due; due = pending.find((t) => t.at <= clock)) {
        pending.splice(pending.indexOf(due), 1);
        due.fn();
      }
    },
    hide: () => { env.document.visibilityState = 'hidden'; listeners.visibilitychange(); },
    sent: async () => (await Promise.all(beacons.map((blob) => blob.text()))).flatMap((text) => JSON.parse(text).spans),
  };
}

test('a slow tap becomes one interaction span with its phases', async () => {
  const browser = fakeBrowser();
  const api = install(browser.env, { sampleRate: 1 });
  api.setRoute('/orders/:id');
  // pointerdown, pointerup, and click of one tap share an interactionId; click is the longest. The phases
  // span all three events: start 200, first handler 230, last handler end 480, paint at 200 + 320.
  browser.emit('event',
    { name: 'pointerdown', interactionId: 7, startTime: 200, duration: 240, processingStart: 230, processingEnd: 300 },
    { name: 'click', interactionId: 7, startTime: 210, duration: 320, processingStart: 250, processingEnd: 480 },
    { name: 'pointerup', interactionId: 7, startTime: 205, duration: 250, processingStart: 240, processingEnd: 260 },
    { name: 'keydown', interactionId: 8, startTime: 900, duration: 210, processingStart: 905, processingEnd: 1000 });
  browser.advance(2000);
  browser.hide();
  const spans = await browser.sent();
  const interactions = spans.filter((span) => span.type === 'interaction');
  assert.equal(interactions.length, 2);
  assert.deepEqual(
    (({ duration_ms, interaction_type, input_delay_ms, processing_ms, presentation_ms }) => ({ duration_ms, interaction_type, input_delay_ms, processing_ms, presentation_ms }))(interactions[0]),
    { duration_ms: 320, interaction_type: 'pointer', input_delay_ms: 30, processing_ms: 250, presentation_ms: 40 });
  assert.equal(interactions[1].interaction_type, 'keyboard');
  assert.equal(spans.find((span) => span.type === 'page').inp_ms, 320);
});

test('a slow click handler is processing time even when pointerdown reports the same duration', async () => {
  // Seen in Chromium: the three events of a tap end at the same paint, so their durations tie and
  // pointerdown, which arrives first and ran no handler, used to supply the phases (processing 0 ms).
  const browser = fakeBrowser();
  const api = install(browser.env, { sampleRate: 1 });
  api.setRoute('/orders/:id');
  browser.emit('event',
    { name: 'pointerdown', interactionId: 9, startTime: 100, duration: 376, processingStart: 102, processingEnd: 102 },
    { name: 'pointerup', interactionId: 9, startTime: 110, duration: 368, processingStart: 112, processingEnd: 112 },
    { name: 'click', interactionId: 9, startTime: 111, duration: 368, processingStart: 113, processingEnd: 463 });
  browser.advance(2000);
  browser.hide();
  const [span] = (await browser.sent()).filter((item) => item.type === 'interaction');
  assert.deepEqual(
    (({ duration_ms, input_delay_ms, processing_ms, presentation_ms }) => ({ duration_ms, input_delay_ms, processing_ms, presentation_ms }))(span),
    { duration_ms: 376, input_delay_ms: 2, processing_ms: 361, presentation_ms: 13 });
});

test('only measures under the prefix are sent, capped per view', async () => {
  const browser = fakeBrowser();
  const api = install(browser.env, { sampleRate: 1 });
  api.setRoute('/orders');
  const entries = [{ name: 'app:grid.render', startTime: 300, duration: 180 }, { name: 'Next.js-hydration', startTime: 310, duration: 50 },
    { name: 'app:bad name!', startTime: 320, duration: 5 }];
  for (let i = 0; i < 20; i++) entries.push({ name: `app:step${i}`, startTime: 400 + i, duration: 1 });
  browser.emit('measure', ...entries);
  browser.hide();
  const measures = (await browser.sent()).filter((span) => span.type === 'measure');
  assert.equal(measures.length, 15);
  assert.deepEqual([measures[0].measure_name, measures[0].duration_ms, measures[0].route], ['app:grid.render', 180, '/orders']);
  assert.ok(measures.every((span) => span.measure_name.startsWith('app:')));
});

test('measures can be turned off or given another prefix', async () => {
  for (const [options, expected] of [[{ measurePrefix: '' }, 0], [{ measurePrefix: 'perf.' }, 1]]) {
    const browser = fakeBrowser();
    install(browser.env, { sampleRate: 1, ...options });
    browser.emit('measure', { name: 'app:grid.render', startTime: 300, duration: 9 }, { name: 'perf.list', startTime: 301, duration: 9 });
    browser.hide();
    assert.equal((await browser.sent()).filter((span) => span.type === 'measure').length, expected);
  }
});

test('the page span counts third-party resources and splits script time, without any URL', async () => {
  const browser = fakeBrowser();
  install(browser.env, { sampleRate: 1 });
  browser.emit('resource', { name: `${ORIGIN}/build/app.js`, startTime: 10, duration: 100 },
    { name: 'https://cdn.analytics.example/tag.js?id=42', startTime: 20, duration: 300 },
    { name: 'https://widgets.example/chat.js', startTime: 30, duration: 150 });
  browser.emit('long-animation-frame', { startTime: 500, scripts: [
    { sourceURL: `${ORIGIN}/build/app.js`, duration: 70 }, { sourceURL: 'https://cdn.analytics.example/tag.js', duration: 120 },
    { sourceURL: '', duration: 40 }] });
  browser.hide();
  const page = (await browser.sent()).find((span) => span.type === 'page');
  assert.deepEqual([page.third_party_resources, page.third_party_resource_ms, page.first_party_script_ms, page.third_party_script_ms],
    [2, 450, 70, 120]);
  assert.deepEqual([page.device, page.connection], ['mobile', '3g']);
  assert.ok(!JSON.stringify(page).includes('example'), 'no host name or URL leaves the page');
});

test('values a browser cannot measure are left out, not sent as zero', async () => {
  const browser = fakeBrowser({ supported: ['event', 'measure', 'resource'], mobile: false, connection: null });
  install(browser.env, { sampleRate: 1 });
  browser.hide();
  const page = (await browser.sent()).find((span) => span.type === 'page');
  assert.equal(page.third_party_resources, 0);
  assert.ok(!('first_party_script_ms' in page) && !('third_party_script_ms' in page) && !('connection' in page));
  assert.equal(page.device, 'desktop');
});

test('a screen left open is sent after 30 minutes and continues as a new view', async () => {
  // The relay drops spans that started over an hour ago, so a page span must not wait for the tab to close.
  const MINUTE = 60_000;
  for (const timers of [true, false]) {  // false: the timer never ran (a sleeping laptop); the next event rolls over
    const browser = fakeBrowser({ timers });
    const api = install(browser.env, { sampleRate: 1 });
    api.setRoute('/orders/:id');
    browser.emit('event', { name: 'click', interactionId: 1, startTime: 200, duration: 300, processingStart: 210, processingEnd: 480 });
    browser.advance(31 * MINUTE);
    if (timers) assert.equal((await browser.sent()).filter((span) => span.type === 'page').length, 1, 'sent by the timer');
    browser.advance(150 * MINUTE);
    const later = 181 * MINUTE + 100;
    browser.emit('event', { name: 'click', interactionId: 2, startTime: later, duration: 260, processingStart: later + 5, processingEnd: later + 240 });
    browser.advance(1000);
    browser.hide();
    const spans = await browser.sent();
    const pages = spans.filter((span) => span.type === 'page');
    assert.equal(pages.length, 2, `two views (timers: ${timers})`);
    assert.equal(pages[0].duration_ms, 30 * MINUTE);
    assert.equal(pages[0].inp_ms, 300);
    assert.equal(pages[1].route, '/orders/:id');
    assert.ok(pages[1].start_ms > 1_766_000_000_000 + 30 * MINUTE, 'the new view starts when the old one ended');
    assert.equal(pages[1].lcp_ms, undefined, 'only the first view describes the page load');
    assert.equal(pages[1].inp_ms, 260);
    const second = spans.find((span) => span.type === 'interaction' && span.duration_ms === 260);
    assert.equal(second.parent_span_id, pages[1].span_id);
    assert.notEqual(pages[1].trace_id, pages[0].trace_id);
  }
});
