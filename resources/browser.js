/*!
 * Indexr browser telemetry.
 *
 * Reports one trace per screen view: a `page` span with Web Vitals (LCP, INP, CLS, and FCP and TTFB
 * for the first screen of a page load), child spans for slow
 * interactions and JavaScript errors, and a `traceparent` header on same-origin requests so the
 * back end's request spans join the same trace.
 *
 * Profiling evidence (works in Chrome and Firefox unless noted):
 * - a slow interaction says whether it was a pointer or keyboard input and splits its time into input
 *   delay, processing, and presentation delay (Event Timing); one span per interaction, not per event;
 * - User Timing measures whose names start with `measurePrefix` (default `app:`) become `measure` spans,
 *   so a developer can time their own code: `performance.measure('app:grid.render', 'grid:start')`;
 * - the page span counts third-party resources and their summed load time (Resource Timing), and, in
 *   Chromium only, splits long-animation-frame script time into first- and third-party (LoAF);
 * - the page span carries a coarse device class (`mobile` for touch-first devices, else `desktop`) and,
 *   in Chromium only, the effective connection type.
 *
 * Privacy: sends a route template, timings, counts, a few fixed words (device class, connection type,
 * interaction type), measure names under the configured prefix, and error class names. It never reads
 * or sends a URL, host name, query string, element text, selector, error message, or user agent: a
 * resource or script URL is only compared with the page's origin and then discarded. Batches go to a
 * path on the page's own origin; the application's back end relays them.
 *
 * Configure before this script runs:
 *   window.__INDEXR_BROWSER__ = { endpoint: '/_indexer/browser', sampleRate: 0.1, measurePrefix: 'app:' };
 * (`measurePrefix: ''` turns measures off.)
 * Tell it which screen is showing (a route template, never a concrete path):
 *   window.indexrBrowser.setRoute('/orders/:id');
 * Inertia applications need no call: the page component name is used.
 *
 * Bundled instead of loaded by a script tag, it installs itself the same way: set the configuration in a
 * module imported before this one.
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root && root.document && !root.indexrBrowser) root.indexrBrowser = api.install(root, root.__INDEXR_BROWSER__ || {});
})(typeof window !== 'undefined' ? window : undefined, function () {
  'use strict';

  var MAX_CHILD_SPANS = 10;          // slow interactions and errors kept per screen view
  var MAX_MEASURES = 15;             // measure spans kept per screen view (page + 10 + 15 fits one batch)
  var MAX_BATCH = 30;
  var SLOW_INTERACTION_MS = 200;
  var MAX_VIEW_MS = 30 * 60 * 1000;  // a screen view's longest life; the relay accepts spans up to an hour old
  var ROUTE = /^[A-Za-z0-9_\-./:{}*\[\]@ ]{1,200}$/;
  var ERROR_TYPE = /^[A-Za-z_$][A-Za-z0-9_$]{0,79}$/;
  var IDENTIFIER = /^[A-Za-z0-9_.\-]{1,128}$/;
  var MEASURE_NAME = /^[A-Za-z0-9_.:\-]{1,64}$/;
  var CONNECTIONS = { 'slow-2g': 1, '2g': 1, '3g': 1, '4g': 1 };
  var POINTER_EVENTS = { pointerdown: 1, pointerup: 1, click: 1, mousedown: 1, mouseup: 1, touchstart: 1, touchend: 1, dblclick: 1, contextmenu: 1 };
  var KEY_EVENTS = { keydown: 1, keyup: 1, keypress: 1 };

  function hex(env, bytes) {
    var buffer = new Uint8Array(bytes);
    env.crypto.getRandomValues(buffer);
    var text = '';
    for (var i = 0; i < buffer.length; i++) text += (buffer[i] < 16 ? '0' : '') + buffer[i].toString(16);
    return text;
  }

  function install(env, options) {
    var config = {
      endpoint: typeof options.endpoint === 'string' ? options.endpoint : '/_indexer/browser',
      sampleRate: typeof options.sampleRate === 'number' ? Math.min(1, Math.max(0, options.sampleRate)) : 0.1,
      frontend: options.frontend && IDENTIFIER.test(options.frontend.projectId || '')
        ? { project_id: options.frontend.projectId, revision_id: String(options.frontend.revisionId || '') } : null,
      // Only measures named with this prefix are sent: the developer opts each one in by its name.
      measurePrefix: options.measurePrefix === undefined ? 'app:'
        : typeof options.measurePrefix === 'string' && MEASURE_NAME.test(options.measurePrefix) ? options.measurePrefix : '',
    };
    var noop = { setRoute: function () {}, flush: function () {}, traceparent: function () { return null; }, sampled: false };
    var performance = env.performance;
    if (!env.crypto || !env.crypto.getRandomValues || !performance || !env.navigator || !env.location) return noop;
    // One decision per page load, so a screen's requests are either all traced or none.
    if (!(Math.random() < config.sampleRate)) return noop;

    var origin = env.location.origin;
    var now = function () { return Math.round(performance.timeOrigin + performance.now()); };
    var queue = [];
    var view = null;
    var rollTimer = null;
    var activation = 0;           // navigation activationStart: non-zero for a prerendered page
    var responseStart = null;     // navigation responseStart, for TTFB
    var supported = (env.PerformanceObserver && env.PerformanceObserver.supportedEntryTypes) || [];
    var device = deviceClass();

    function startView(route, startMs, initial) {
      view = { trace: hex(env, 16), span: hex(env, 8), route: route, start: startMs, initial: initial,
               lcp: null, fcp: null, cls: 0, inp: 0, children: 0, measures: 0, interactions: {}, events: {}, sent: false,
               thirdPartyResources: 0, thirdPartyResourceMs: 0, firstPartyScriptMs: 0, thirdPartyScriptMs: 0 };
      if (typeof env.setTimeout !== 'function') return;
      if (rollTimer !== null && typeof env.clearTimeout === 'function') env.clearTimeout(rollTimer);
      var current = view;
      rollTimer = env.setTimeout(function () { if (view === current) expire(); }, Math.max(0, startMs + MAX_VIEW_MS - now()));
    }

    // A screen left open ends after MAX_VIEW_MS, so its page span is sent while it is still recent enough for
    // the relay to accept. The same screen continues as a new view at the next tap, measure, or error; an idle
    // tab sends nothing more. expire() runs from the timer and before anything is recorded, in case the timer
    // was late (a sleeping laptop); resume() also starts that new view.
    function expire() {
      if (!view || view.sent || now() - view.start < MAX_VIEW_MS) return;
      endView();
      flush();
      view.expired = true;
    }
    function resume() {
      expire();
      if (view && view.sent && view.expired) startView(view.route, now(), false);
    }

    // Touch-first devices count as mobile. A fixed word, never the user agent string.
    function deviceClass() {
      try {
        var hints = env.navigator.userAgentData;
        if (hints && typeof hints.mobile === 'boolean') return hints.mobile ? 'mobile' : 'desktop';
        if (env.matchMedia) return env.matchMedia('(pointer: coarse)').matches ? 'mobile' : 'desktop';
      } catch (error) { /* no hint */ }
      return null;
    }

    // Whether a resource or script URL is on another origin. The URL itself is never kept.
    function thirdParty(url) {
      if (typeof url !== 'string' || url === '') return null;
      try { return new env.URL(url, env.location.href).origin !== origin; } catch (error) { return null; }
    }

    function endView() {
      if (!view || view.sent) return;
      view.sent = true;
      var span = { type: 'page', trace_id: view.trace, span_id: view.span, route: view.route, start_ms: view.start,
                   duration_ms: Math.min(MAX_VIEW_MS, Math.max(0, now() - view.start)) };
      if (view.initial && view.lcp !== null) span.lcp_ms = Math.round(view.lcp);
      // FCP and TTFB describe the page load, so only its first screen carries them. A prerendered page counts
      // from its activation, as the Web Vitals definitions do.
      if (view.initial && view.fcp !== null) span.fcp_ms = Math.max(0, Math.round(view.fcp - activation));
      if (view.initial && responseStart !== null) span.ttfb_ms = Math.max(0, Math.round(responseStart - activation));
      if (view.inp > 0) span.inp_ms = Math.round(view.inp);
      span.cls = Math.round(view.cls * 1000) / 1000;
      if (device) span.device = device;
      var connection = env.navigator.connection && env.navigator.connection.effectiveType;
      if (CONNECTIONS[connection] === 1) span.connection = connection;
      // Sent only where the browser reports the entry type, so a missing value means "not measured", not zero.
      if (supported.indexOf('resource') >= 0) {
        span.third_party_resources = view.thirdPartyResources;
        span.third_party_resource_ms = Math.round(view.thirdPartyResourceMs);
      }
      if (supported.indexOf('long-animation-frame') >= 0) {
        span.first_party_script_ms = Math.round(view.firstPartyScriptMs);
        span.third_party_script_ms = Math.round(view.thirdPartyScriptMs);
      }
      queue.push(span);
    }

    function child(type, startMs, durationMs, extra) {
      resume();
      if (!view || view.sent) return null;
      if (type === 'measure' ? view.measures >= MAX_MEASURES : view.children >= MAX_CHILD_SPANS) return null;
      if (type === 'measure') view.measures++; else view.children++;
      var span = { type: type, trace_id: view.trace, span_id: hex(env, 8), parent_span_id: view.span, route: view.route,
                   start_ms: Math.round(startMs), duration_ms: Math.max(0, Math.round(durationMs)) };
      for (var key in extra) span[key] = extra[key];
      queue.push(span);
      return span;
    }

    // The parts of an interaction's time, from Event Timing: waiting for the main thread, running the
    // handlers, and waiting for the next paint. pointerdown, pointerup and click of one tap share an
    // interactionId and usually end at the same paint, so their durations tie; the handlers that did the
    // work may belong to any of them. The phases therefore span all events of the interaction: from the
    // earliest start to the first handler, from the first handler to the last one's end, and from there
    // to the paint (the same split as the web-vitals library's INP attribution).
    function interaction(group) {
      var extra = {};
      if (group.type) extra.interaction_type = group.type;
      if (group.processingStart < Infinity && group.processingEnd > 0) {
        extra.input_delay_ms = Math.max(0, Math.round(group.processingStart - group.start));
        extra.processing_ms = Math.max(0, Math.round(group.processingEnd - group.processingStart));
        extra.presentation_ms = Math.max(0, Math.round(group.start + group.duration - group.processingEnd));
      }
      return extra;
    }

    function flush() {
      if (!queue.length) return;
      var batch = queue.splice(0, MAX_BATCH);
      queue.length = 0;
      var body = JSON.stringify({ v: 1, frontend: config.frontend, spans: batch });
      try {
        // text/plain keeps the request "simple", so no preflight; cookies ride along because it is same-origin.
        var sent = env.navigator.sendBeacon && env.navigator.sendBeacon(config.endpoint, new env.Blob([body], { type: 'text/plain' }));
        if (!sent && env.fetch) env.fetch(config.endpoint, { method: 'POST', body: body, keepalive: true, credentials: 'same-origin',
                                                                headers: { 'Content-Type': 'text/plain' } }).catch(function () {});
      } catch (error) { /* telemetry must never break the page */ }
    }

    function setRoute(route) {
      expire();
      route = typeof route === 'string' && ROUTE.test(route) ? route : '(unknown)';
      if (view && !view.sent && view.route === route) return;
      if (view && !view.sent && view.route === '(unknown)' && view.initial && view.children === 0) {
        view.route = route;           // the first screen learned its name after load: same view
        // Measures do not block the rename; give the ones already queued the new name too.
        queue.forEach(function (span) { if (span.trace_id === view.trace) span.route = route; });
        return;
      }
      endView();
      flush();
      startView(route, now(), false);
    }

    function traceparent() {
      expire();
      return view && !view.sent ? '00-' + view.trace + '-' + view.span + '-01' : null;
    }

    function sameOrigin(url) {
      try {
        var target = new env.URL(String(url), env.location.href);
        return target.origin === origin && target.pathname !== config.endpoint;
      } catch (error) { return false; }
    }

    // Web Vitals and slow interactions.
    function observe(type, handler, extra) {
      try {
        var options = { type: type, buffered: true };
        for (var key in extra) options[key] = extra[key];
        new env.PerformanceObserver(function (list) { list.getEntries().forEach(handler); }).observe(options);
      } catch (error) { /* this browser does not report the entry type */ }
    }
    if (env.PerformanceObserver) {
      observe('largest-contentful-paint', function (entry) { if (view && view.initial && !view.sent) view.lcp = entry.startTime; });
      observe('paint', function (entry) {
        if (entry.name === 'first-contentful-paint' && view && view.initial && !view.sent) view.fcp = entry.startTime;
      });
      observe('navigation', function (entry) {
        if (typeof entry.responseStart === 'number' && entry.responseStart > 0) responseStart = entry.responseStart;
        if (typeof entry.activationStart === 'number' && entry.activationStart > 0) activation = entry.activationStart;
      });
      observe('layout-shift', function (entry) { if (view && !view.sent && !entry.hadRecentInput) view.cls += entry.value; });
      observe('event', function (entry) {
        resume();
        if (!view || view.sent || !entry.interactionId) return;
        if (entry.duration > view.inp) view.inp = entry.duration;
        // pointerdown, pointerup, and click of one tap share an interactionId: one span, the longest event's
        // duration, and phases taken across all of the interaction's events.
        var group = view.events[entry.interactionId];
        if (!group) group = view.events[entry.interactionId] = { start: Infinity, duration: 0, processingStart: Infinity, processingEnd: 0, type: null };
        group.start = Math.min(group.start, entry.startTime);
        group.duration = Math.max(group.duration, entry.duration);
        if (typeof entry.processingStart === 'number' && typeof entry.processingEnd === 'number' && entry.processingStart > 0) {
          group.processingStart = Math.min(group.processingStart, entry.processingStart);
          group.processingEnd = Math.max(group.processingEnd, entry.processingEnd);
        }
        if (!group.type) group.type = POINTER_EVENTS[entry.name] === 1 ? 'pointer' : KEY_EVENTS[entry.name] === 1 ? 'keyboard' : null;
        if (group.duration < SLOW_INTERACTION_MS) return;
        var phases = interaction(group);
        var known = view.interactions[entry.interactionId];
        if (known) {
          known.start_ms = Math.round(performance.timeOrigin + group.start);
          known.duration_ms = Math.round(group.duration);
          ['interaction_type', 'input_delay_ms', 'processing_ms', 'presentation_ms'].forEach(function (key) {
            if (key in phases) known[key] = phases[key]; else delete known[key];
          });
          return;
        }
        var span = child('interaction', performance.timeOrigin + group.start, group.duration, phases);
        if (span) view.interactions[entry.interactionId] = span;
      }, { durationThreshold: 40 });
      if (config.measurePrefix) {
        observe('measure', function (entry) {
          resume();
          if (!view || view.sent || typeof entry.name !== 'string' || entry.name.indexOf(config.measurePrefix) !== 0
              || !MEASURE_NAME.test(entry.name)) return;
          var start = performance.timeOrigin + entry.startTime;
          if (start < view.start) return;  // belongs to an earlier screen view
          child('measure', start, entry.duration, { measure_name: entry.name });
        });
      }
      observe('resource', function (entry) {
        expire();
        if (!view || view.sent || performance.timeOrigin + entry.startTime < view.start || thirdParty(entry.name) !== true) return;
        view.thirdPartyResources++;
        view.thirdPartyResourceMs += Math.max(0, entry.duration || 0);
      });
      observe('long-animation-frame', function (entry) {
        expire();
        if (!view || view.sent || performance.timeOrigin + entry.startTime < view.start) return;
        (entry.scripts || []).forEach(function (script) {
          var other = thirdParty(script.sourceURL);
          if (other === true) view.thirdPartyScriptMs += Math.max(0, script.duration || 0);
          else if (other === false) view.firstPartyScriptMs += Math.max(0, script.duration || 0);
        });
      });
    }

    // JavaScript errors: the class name only, never the message.
    function errorType(value, fallback) {
      var name = value && typeof value === 'object' && typeof value.name === 'string' ? value.name : fallback;
      return ERROR_TYPE.test(name) ? name : fallback;
    }
    env.addEventListener('error', function (event) { child('error', now(), 0, { error_type: errorType(event && event.error, 'Error') }); });
    env.addEventListener('unhandledrejection', function (event) {
      child('error', now(), 0, { error_type: errorType(event && event.reason, 'UnhandledRejection') });
    });

    // Join the back end: add the trace context to same-origin requests only.
    if (typeof env.fetch === 'function') {
      var originalFetch = env.fetch;
      env.fetch = function (input, init) {
        var header = traceparent();
        try {
          var url = typeof input === 'string' || input instanceof env.URL ? input : input && input.url;
          if (header && url && sameOrigin(url)) {
            var headers = new env.Headers((init && init.headers) || (input && typeof input === 'object' && input.headers) || undefined);
            if (!headers.has('traceparent')) headers.set('traceparent', header);
            init = Object.assign({}, init, { headers: headers });
          }
        } catch (error) { /* fall through to the untouched request */ }
        return originalFetch.call(this, input, init);
      };
    }
    if (env.XMLHttpRequest) {
      var open = env.XMLHttpRequest.prototype.open;
      var send = env.XMLHttpRequest.prototype.send;
      env.XMLHttpRequest.prototype.open = function (method, url) {
        this.__indexrSameOrigin = sameOrigin(url);
        return open.apply(this, arguments);
      };
      env.XMLHttpRequest.prototype.send = function () {
        var header = traceparent();
        try { if (header && this.__indexrSameOrigin) this.setRequestHeader('traceparent', header); } catch (error) { /* request already sent */ }
        return send.apply(this, arguments);
      };
    }

    // Inertia names each screen by its page component, which is a template, not a URL.
    if (env.document) {
      env.document.addEventListener('inertia:navigate', function (event) {
        var page = event && event.detail && event.detail.page;
        if (page && typeof page.component === 'string') setRoute(page.component);
      });
      env.document.addEventListener('visibilitychange', function () {
        if (env.document.visibilityState === 'hidden') { endView(); flush(); }
        else if (view && view.sent) startView(view.route, now(), false);
      });
    }
    env.addEventListener('pagehide', function () { endView(); flush(); });

    startView('(unknown)', Math.round(performance.timeOrigin), true);
    return { setRoute: setRoute, flush: function () { endView(); flush(); }, traceparent: traceparent, sampled: true };
  }

  return { install: install };
});
