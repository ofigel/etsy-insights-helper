// ─────────────────────────────────────────────────────────────────────────
// EMI Collector — runs in the PAGE's MAIN world (not the isolated content
// script world). Its only job for now is DATA DISCOVERY:
//   1. Read window.Etsy.Context.data.initial_data.marketplace_insights_search
//      (the content script cannot see window.Etsy — different JS world).
//   2. Hook fetch + XMLHttpRequest so we capture the ASYNC responses Etsy
//      loads after user interaction (12-month chart, similar terms, comparison
//      terms, cvr ratings) — none of which exist in the initial page HTML.
//   3. postMessage everything back to the content script.
//
// This file intentionally does NOT mutate the page or render anything.
// It is the foundation of the new data model; the content script consumes it.
// ─────────────────────────────────────────────────────────────────────────
(function () {
  'use strict';

  const OUT = 'EMI_COLLECTOR';   // page → content script
  const IN  = 'EMI_PAGE';        // content script → page

  function post(kind, payload) {
    try {
      window.postMessage({ source: OUT, kind, payload, href: location.href, ts: Date.now() }, '*');
    } catch (_) { /* non-serializable; ignore */ }
  }

  function safeClone(obj) {
    try { return JSON.parse(JSON.stringify(obj)); }
    catch (e) { return { __cloneError: String(e) }; }
  }

  // ── 1. initial_data snapshot ───────────────────────────────────────────
  function readInitial() {
    try {
      const ctx = window.Etsy && window.Etsy.Context;
      const mis = ctx && ctx.data && ctx.data.initial_data &&
                  ctx.data.initial_data.marketplace_insights_search;
      return mis || null;
    } catch (_) { return null; }
  }

  function snapshotInitial(reason) {
    const d = readInitial();
    if (d) post('initial', { reason: reason || 'auto', data: safeClone(d) });
  }

  // ── 2. network capture ─────────────────────────────────────────────────
  // Discovery showed the only endpoints that matter all live under
  // /marketplace-insights/ (chart-series-data, llm-exploratory-keywords,
  // saved-search-terms). We capture ONLY those — this drops ad/analytics
  // tracking noise AND avoids ever recording unrelated endpoints that may
  // carry auth tokens (e.g. the support-chatbot JWT).
  const BODY_HINTS = [
    'queryCvr', 'similarSearchTerms', 'searchVolume', 'avgTotalListings',
    'cvr', 'termSummaries', 'wowData', 'exploratory', 'chart-series'
  ];

  function urlLooksRelevant(url) {
    const raw = String(url || '');
    const u = raw.toLowerCase();
    if (!u.includes('marketplace-insights') && !u.includes('marketplace_insights')) return false;
    // Relative URL (e.g. "/api/v3/...") is same-origin Etsy → keep.
    if (raw.startsWith('/')) return true;
    // Absolute URL: the HOST must be Etsy. Tracking pixels embed the Etsy page
    // URL in a query param, so a substring check on "etsy.com" is fooled —
    // parse the real host instead.
    try { return new URL(raw, location.href).host.toLowerCase().endsWith('etsy.com'); }
    catch { return false; }
  }

  function emitApi(url, text) {
    let body = null, nonJson = false;
    try { body = JSON.parse(text); }
    catch (_) { nonJson = true; body = String(text).slice(0, 2000); }
    const markers = BODY_HINTS.filter(h => typeof text === 'string' && text.includes(h));
    post('api', { url: String(url), nonJson, markers, body });
  }

  function maybeCapture(url, getText) {
    try {
      if (!urlLooksRelevant(url)) return;
      Promise.resolve(getText()).then(text => emitApi(url, text)).catch(() => {});
    } catch (_) {}
  }

  // fetch hook
  const origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = function (...args) {
      const req = args[0];
      const url = (req && typeof req === 'object' && 'url' in req) ? req.url : req;
      return origFetch.apply(this, args).then(res => {
        try {
          const clone = res.clone();
          maybeCapture(url, () => clone.text());
        } catch (_) {}
        return res;
      });
    };
  }

  // XHR hook
  const XO = XMLHttpRequest.prototype.open;
  const XS = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url) {
    this.__emiUrl = url;
    return XO.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function () {
    this.addEventListener('load', () => {
      try {
        const ct = this.getResponseHeader && this.getResponseHeader('content-type') || '';
        if (this.responseType === '' || this.responseType === 'text' || /json|text/i.test(ct)) {
          maybeCapture(this.__emiUrl, () => this.responseText);
        }
      } catch (_) {}
    });
    return XS.apply(this, arguments);
  };

  // ── 3. respond to dump requests + announce readiness ───────────────────
  window.addEventListener('message', (ev) => {
    if (ev.source !== window) return;
    const m = ev.data;
    if (!m || m.source !== IN) return;
    if (m.kind === 'requestDump') snapshotInitial('requested');
  });

  // initial_data may not be attached at document_start — retry a few times.
  snapshotInitial('document_start');
  [200, 600, 1500, 3500, 7000].forEach(ms => setTimeout(() => snapshotInitial('retry'), ms));
  post('ready', { collector: '0.1' });
})();
