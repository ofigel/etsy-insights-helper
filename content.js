(function () {
  'use strict';

  const STORAGE_KEY = 'emi-settings-v300';
  const BATCH_KEY   = 'emi-batch-v300';
  const MAX_PAGES_TO_SCRAPE = 20;

  const state = loadState();
  let observerStarted   = false;
  let reinitTimer       = null;
  let lastInitSignature = '';
  let lastHref          = '';
  let panelVisible      = true;
  let panelInitialized  = false;
  let lastNoDataReason  = '';

  // ── MUTEX: prevents checkAndResumeBatch from running more than once per load ──
  let batchResumeStarted = false;

  if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
    chrome.runtime.onMessage.addListener((msg) => {
      if (msg && msg.action === 'togglePanel') togglePanel();
    });
  }

  // ─────────────────────────────────────────────────────────────
  // Collector bridge (MAIN-world collector.js → here)
  //
  // The content script lives in an isolated JS world and CANNOT read
  // window.Etsy.Context, nor see Etsy's async XHR/fetch responses. collector.js
  // runs in the page's MAIN world and posts that data to us. We just store it
  // raw here — this is the discovery layer the new data model is built on.
  // ─────────────────────────────────────────────────────────────

  const collectorStore = {
    initial: null,        // latest marketplace_insights_search object
    initialReason: '',
    apiByUrl: new Map(),  // url → { url, markers, nonJson, body, ts }
    ready: false,
    lastMsgAt: 0
  };

  window.addEventListener('message', (ev) => {
    if (ev.source !== window) return;
    const m = ev.data;
    if (!m || m.source !== 'EMI_COLLECTOR') return;
    collectorStore.lastMsgAt = Date.now();
    if (m.kind === 'ready') { collectorStore.ready = true; return; }
    if (m.kind === 'initial' && m.payload && m.payload.data) {
      collectorStore.initial = m.payload.data;
      collectorStore.initialReason = m.payload.reason || '';
    } else if (m.kind === 'api' && m.payload && m.payload.url) {
      // keep latest response per URL, cap total to avoid unbounded growth.
      // Store the page href so we can reject responses captured for a DIFFERENT
      // keyword (SPA navigation leaves stale data under the same URL key).
      collectorStore.apiByUrl.set(m.payload.url, { ...m.payload, href: m.href, ts: m.ts });
      if (collectorStore.apiByUrl.size > 40) {
        const firstKey = collectorStore.apiByUrl.keys().next().value;
        collectorStore.apiByUrl.delete(firstKey);
      }
    }
  });

  function requestCollectorDump() {
    try { window.postMessage({ source: 'EMI_PAGE', kind: 'requestDump' }, '*'); } catch (_) {}
  }

  // ─────────────────────────────────────────────────────────────
  // Debug dump — readable JSON of the real Etsy data, for field discovery
  // ─────────────────────────────────────────────────────────────

  // Best available marketplace_insights_search object: prefer live collector
  // data, fall back to the script-tag parse the old code already does.
  function getInitialForDebug() {
    if (collectorStore.initial) return { source: 'collector (MAIN world)', data: collectorStore.initial };
    const fromScripts = getMarketplaceData();
    if (fromScripts) return { source: 'script-tag parse', data: fromScripts };
    return { source: 'none', data: null };
  }

  // Read the selected period straight from the UI dropdown.
  function detectSelectedPeriod() {
    const re = /\bLast\s+(30\s+days|90\s+days|12\s+months)\b/i;
    const candidates = qsa('button, [role="button"], [aria-haspopup], select, span, div')
      .filter(isVisible)
      .map(el => text(el))
      .filter(t => t && t.length <= 40 && re.test(t));
    // Shortest matching label is most likely the control itself, not a wrapper.
    candidates.sort((a, b) => a.length - b.length);
    const label = candidates[0] || null;
    let periodType = 'unknown';
    if (label) {
      const l = label.toLowerCase();
      if (l.includes('30 days')) periodType = 'DAYS_30';
      else if (l.includes('90 days')) periodType = 'DAYS_90';
      else if (l.includes('12 months')) periodType = 'MONTHS_12';
    }
    return { selectedPeriodLabel: label, periodType };
  }

  // Recursively collect every field whose key mentions cvr/conversion.
  function findCvrFields(obj, path = '$', depth = 0, out = {}) {
    if (depth > 6 || obj == null || typeof obj !== 'object') return out;
    for (const [k, v] of Object.entries(obj)) {
      const p = `${path}.${k}`;
      if (/cvr|conversion/i.test(k) && (v == null || typeof v !== 'object')) out[p] = v;
      if (v && typeof v === 'object') findCvrFields(v, p, depth + 1, out);
    }
    return out;
  }

  function buildDebugDump() {
    const { source, data } = getInitialForDebug();
    const stats = data && data.stats ? data.stats : null;
    const period = detectSelectedPeriod();

    const dailyTrend = (data && data.dailyStats && Array.isArray(data.dailyStats.stats))
      ? data.dailyStats.stats.map(s => ({ date: s.date, searches: s.searchVolume, rollingAvg: s.wowRollingAverage }))
      : [];

    const apiList = Array.from(collectorStore.apiByUrl.values())
      .sort((a, b) => (b.ts || 0) - (a.ts || 0));

    // Recognize the 3 known marketplace-insights endpoints discovered via the
    // collector, and lift their useful payloads to the top of the dump.
    function findApi(substr) {
      return apiList.find(a => String(a.url).toLowerCase().includes(substr));
    }
    const chartApi = findApi('chart-series-data');
    const exploratoryApi = findApi('exploratory-keywords');
    const savedApi = findApi('saved-search-terms');

    const exploratoryResults =
      (exploratoryApi && exploratoryApi.body && exploratoryApi.body.cachedData &&
        Array.isArray(exploratoryApi.body.cachedData.results))
        ? exploratoryApi.body.cachedData.results : null;

    const chartBody = chartApi && chartApi.body && typeof chartApi.body === 'object' ? chartApi.body : null;
    const chartSummary = chartBody ? {
      days: chartBody.days,
      granularity: chartBody.granularity,
      seriesTerms: Array.isArray(chartBody.series)
        ? [...new Set(chartBody.series.map(s => s.searchTerm))] : [],
      seriesTypes: Array.isArray(chartBody.series)
        ? [...new Set(chartBody.series.map(s => s.seriesType))] : [],
      termSummaries: chartBody.termSummaries || null
    } : null;

    const recognized = {
      similarTerms_via_llmExploratory: exploratoryResults ? {
        endpoint: exploratoryApi.url,
        note: 'Etsy "Similar search terms" are now LLM-generated and loaded async. cvr is a rating BUCKET 0-4 (0=Very low … 4=Very high), NOT a percentage.',
        totalResultsCount: exploratoryApi.body.cachedData.totalResultsCount,
        count: exploratoryResults.length,
        cvrBucketsSeen: [...new Set(exploratoryResults.map(r => r.cvr))].sort(),
        sample: exploratoryResults.slice(0, 5)
      } : null,
      chartSeries: chartSummary ? { endpoint: chartApi.url, ...chartSummary } : null,
      savedSearches: (savedApi && savedApi.body) ? { endpoint: savedApi.url, body: savedApi.body } : null
    };

    return {
      collectedAt: new Date().toISOString(),
      sourceUrl: location.href,
      uiVersion: 'etsy-insights 3.1.0-debug',
      initialDataSource: source,
      collectorReady: collectorStore.ready,
      selectedPeriod: period,
      searchTerm: stats ? stats.searchTerm : null,
      featureFlags: data ? {
        isExtendedDataRangeEnabled: data.isExtendedDataRangeEnabled,
        isCompetitiveMetricsEnabled: data.isCompetitiveMetricsEnabled,
        isCompetitiveMetricsCvrEnabled: data.isCompetitiveMetricsCvrEnabled,
        isConcurrentDataVizEnabled: data.isConcurrentDataVizEnabled,
        maxComparisonTerms: data.maxComparisonTerms
      } : null,
      rawTopLevelKeys: data ? Object.keys(data) : [],
      stats,
      recognizedEndpoints: recognized,
      cvrFieldsFound: data ? findCvrFields(data) : {},
      similarSearchTerms: data ? data.similarSearchTerms : null,
      dailyStatsTrend: dailyTrend,
      competitiveResearchListingCards: data ? data.competitiveResearchListingCards : null,
      apiResponsesSummary: apiList.map(a => ({
        url: a.url,
        markers: a.markers,
        nonJson: a.nonJson,
        topKeys: (a.body && typeof a.body === 'object' && !a.nonJson) ? Object.keys(a.body).slice(0, 30) : null
      })),
      apiResponsesFull: apiList
    };
  }

  function debugDumpJson() { return JSON.stringify(buildDebugDump(), null, 2); }

  // ─────────────────────────────────────────────────────────────
  // Settings state
  // ─────────────────────────────────────────────────────────────

  function loadState() {
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
      return {
        enabled:        saved.enabled        ?? true,
        scrapeAllPages: saved.scrapeAllPages  ?? true,
        exportOnlyGood: saved.exportOnlyGood  ?? false,
        panelVisible:   saved.panelVisible    ?? true,
        thresholds:     saved.thresholds      || { good: 20, warn: 80 },
        minSearches:    saved.minSearches     ?? 10,
        busy: false
      };
    } catch {
      return {
        enabled: true, scrapeAllPages: true, exportOnlyGood: false,
        panelVisible: true, thresholds: { good: 20, warn: 80 },
        minSearches: 10, busy: false
      };
    }
  }

  function saveState() {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      enabled:        state.enabled,
      scrapeAllPages: state.scrapeAllPages,
      exportOnlyGood: state.exportOnlyGood,
      panelVisible,
      thresholds:     state.thresholds,
      minSearches:    state.minSearches
    }));
  }

  // ─────────────────────────────────────────────────────────────
  // Batch persistent state (survives location.href navigation)
  // ─────────────────────────────────────────────────────────────

  function loadBatchState() {
    try { return JSON.parse(localStorage.getItem(BATCH_KEY) || 'null'); }
    catch { return null; }
  }

  function saveBatchState(bs) {
    if (bs === null) { localStorage.removeItem(BATCH_KEY); return; }
    const safe = {
      ...bs,
      results: (bs.results || []).map(r => ({ ...r, row: null, anchor: null }))
    };
    localStorage.setItem(BATCH_KEY, JSON.stringify(safe));
  }

  function clearBatchState() { localStorage.removeItem(BATCH_KEY); }

  // ─────────────────────────────────────────────────────────────
  // DOM helpers
  // ─────────────────────────────────────────────────────────────

  function qs(sel, root = document) { return root.querySelector(sel); }
  function qsa(sel, root = document) { return Array.from(root.querySelectorAll(sel)); }
  function text(el) { return (el?.textContent || '').replace(/\s+/g, ' ').trim(); }

  function cleanText(el) {
    if (!el) return '';
    const clone = el.cloneNode(true);
    clone.querySelectorAll('.emi-badge').forEach(n => n.remove());
    return text(clone);
  }

  function lower(v) { return String(v || '').toLowerCase().replace(/\s+/g, ' ').trim(); }

  function isVisible(el) {
    if (!el || !(el instanceof Element)) return false;
    const s = window.getComputedStyle(el);
    if (s.display === 'none' || s.visibility === 'hidden' || s.opacity === '0') return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  function isInsightsPage() { return location.href.includes('/marketplace-insights'); }
  function closestBlock(el) { return el?.closest('section, article, main, div, table') || document.body; }

  // ─────────────────────────────────────────────────────────────
  // Number parsing
  // ─────────────────────────────────────────────────────────────

  function parseAbbrev(value) {
    if (value == null || value === '') return null;
    if (typeof value === 'number') return Number.isFinite(value) ? Math.round(value) : null;
    const cleaned = String(value).trim().toLowerCase().replace(/,/g, '').replace(/\s+/g, '');
    const m = cleaned.match(/([0-9]*\.?[0-9]+)([kmb])?/i);
    if (!m) return null;
    const n = parseFloat(m[1]);
    if (!Number.isFinite(n)) return null;
    const mult = { k: 1e3, m: 1e6, b: 1e9 };
    return Math.round(n * (mult[m[2]] || 1));
  }

  function extractMetric(value) {
    if (typeof value === 'number') return parseAbbrev(value);
    const m = String(value || '').match(/([0-9]+(?:[.,][0-9]+)?\s*[kmb]?)/i);
    return m ? parseAbbrev(m[1]) : null;
  }

  function ratio(listings, searches) {
    if (!Number.isFinite(listings) || !Number.isFinite(searches) || searches <= 0) return null;
    return listings / searches;
  }

  function opportunityScore(searches, listings) {
    if (!Number.isFinite(searches) || searches <= 0) return null;
    const l = Number.isFinite(listings) && listings > 0 ? listings : 1;
    return Math.round((searches / Math.sqrt(l)) * 10) / 10;
  }

  // Combined score = demand/competition (Opportunity) × conversion weight.
  // CVR is a 0-4 bucket where ~93% of terms are 0; multiplying by the bucket
  // would zero almost everything, so we use a weight that keeps a baseline at
  // cvr=0 and lifts the rare high-CVR terms. Tuned on real data so high-CVR
  // gems surface into the top tier without floating trivial-demand terms.
  const CVR_WEIGHT = { 0: 1, 1: 2, 2: 3.5, 3: 5, 4: 7 };
  function comboScore(searches, listings, cvrB) {
    const os = opportunityScore(searches, listings);
    if (os == null) return null;
    const w = (cvrB != null && CVR_WEIGHT[cvrB] != null) ? CVR_WEIGHT[cvrB] : 1;
    return Math.round(os * w * 10) / 10;
  }

  function cleanTerm(value) {
    return String(value || '')
      .replace(/\bCR\s*[\d,.]+\b/gi, '')
      .replace(/\bCR\s*[—–-]\b/gi, '')
      .replace(/\s+/g, ' ').trim();
  }

  function crLabel(cr) {
    if (!Number.isFinite(cr)) return 'Bad';
    if (cr <= state.thresholds.good) return 'Good';
    if (cr <= state.thresholds.warn) return 'Warn';
    return 'Bad';
  }

  // ── Etsy CVR (conversion) — a rating BUCKET 0-4, not a percent. Taken as-is. ──
  const CVR_LABELS = ['Very low', 'Low', 'Typical', 'High', 'Very high'];
  const HIGH_CVR_MIN = 3;   // High or Very high counts as "buyers convert"

  function cvrBucket(v) {
    if (v == null || v === '') return null;
    const n = Math.round(Number(v));
    if (!Number.isFinite(n)) return null;
    return Math.max(0, Math.min(4, n));
  }
  function cvrLabel(b) { return b == null ? '' : (CVR_LABELS[b] || String(b)); }

  // Map Etsy's on-page conversion text ("Very low" … "Very high") to a bucket,
  // so DOM-scraped rows (batch / fallback) carry CVR too. Order matters:
  // "very low/high" must be tested before bare "low/high".
  function textToCvrBucket(s) {
    const t = lower(s);
    if (!t) return null;
    if (/very\s*high/.test(t)) return 4;
    if (/very\s*low/.test(t))  return 0;
    if (/\bhigh\b/.test(t))    return 3;
    if (/\blow\b/.test(t))     return 1;
    if (/typical|medium|average|moderate/.test(t)) return 2;
    return null;
  }

  // ── Combined signal ──
  // SR (Search Results per search = competition) and CVR (conversion) are weak
  // alone. Low SR + high CVR together is the real opportunity (e.g. "cat dad
  // shirt" SR 10 / Very high). Tier encodes that combination.
  function signalTier(sr, cvrB) {
    const lowComp = Number.isFinite(sr) && sr <= state.thresholds.good;
    const okComp  = Number.isFinite(sr) && sr <= state.thresholds.warn;
    const highCvr = cvrB != null && cvrB >= HIGH_CVR_MIN;
    const lowCvr  = cvrB != null && cvrB <= 1;
    if (lowComp && highCvr) return 'Strong';
    if (!okComp && lowCvr)  return 'Skip';
    return 'Test';
  }
  const TIER_RANK  = { Strong: 0, Test: 1, Skip: 2 };
  function tierClass(t) { return t === 'Strong' ? 'emi-good' : t === 'Skip' ? 'emi-bad' : 'emi-warn'; }

  // ─────────────────────────────────────────────────────────────
  // Etsy initial-data parser
  // ─────────────────────────────────────────────────────────────

  function extractBalancedObject(source, startIndex) {
    const start = source.indexOf('{', startIndex);
    if (start < 0) return null;
    let depth = 0, inString = false, quote = '', escaped = false;
    for (let i = start; i < source.length; i++) {
      const ch = source[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === quote) { inString = false; quote = ''; }
        continue;
      }
      if (ch === '"' || ch === "'") { inString = true; quote = ch; continue; }
      if (ch === '{') depth++;
      if (ch === '}') { depth--; if (depth === 0) return source.slice(start, i + 1); }
    }
    return null;
  }

  function getEtsyContextFromScripts() {
    for (const script of qsa('script')) {
      const src = script.textContent || '';
      const idx = src.indexOf('Etsy.Context=');
      if (idx < 0) continue;
      const json = extractBalancedObject(src, idx);
      if (!json) continue;
      try { return JSON.parse(json); } catch {}
    }
    return null;
  }

  function getMarketplaceData() {
    try {
      const w = window.Etsy?.Context?.data?.initial_data?.marketplace_insights_search;
      if (w) return w;
    } catch {}
    const ctx = getEtsyContextFromScripts();
    return ctx?.data?.initial_data?.marketplace_insights_search || null;
  }

  function getLooseValue(obj, keys) {
    if (!obj || typeof obj !== 'object') return null;
    for (const k of keys) if (obj[k] != null) return obj[k];
    const norm = new Map();
    for (const [k, v] of Object.entries(obj)) norm.set(k.toLowerCase().replace(/[_\-\s]/g, ''), v);
    for (const k of keys) {
      const v = norm.get(k.toLowerCase().replace(/[_\-\s]/g, ''));
      if (v != null) return v;
    }
    return null;
  }

  function normalizeApiRow(row, indexOnPage, page = 1, type = 'similar') {
    if (!row || typeof row !== 'object') return null;
    const base = row.stats && typeof row.stats === 'object' ? { ...row, ...row.stats } : row;
    const term = String(getLooseValue(base, ['searchTerm','search_term','term','keyword','query','phrase','name','label']) || '').trim();
    const searches = extractMetric(getLooseValue(base, ['searchVolume','search_volume','avgSearchVolume','averageSearchVolume','monthlySearches','searches','volume','avg_searches']));
    const listings = extractMetric(getLooseValue(base, ['avgTotalListings','avg_total_listings','averageTotalListings','totalListings','total_listings','listingCount','listing_count','resultsCount','resultCount','competitionListings','competition']));
    if (!term) return null;
    const cr = ratio(listings, searches);
    const cvrB = cvrBucket(getLooseValue(base, ['cvr']));
    return { type, page, index_on_page: indexOnPage, term, searches, listings, competition_ratio: cr, cvr: cvrB, tier: signalTier(cr, cvrB), opportunity_score: opportunityScore(searches, listings), source: 'Etsy initial data', row: null, anchor: null };
  }

  function getMainTermData() {
    const data = getMarketplaceData();
    const stats = data?.stats;
    if (!stats) return [];
    const item = normalizeApiRow(stats, 1, 1, 'main');
    return item ? [item] : [];
  }

  function getSimilarTermsFromInitialData() {
    const data = getMarketplaceData();
    const results = data?.similarSearchTerms?.results;
    if (!Array.isArray(results) || !results.length) return [];
    return results.map((row, i) => normalizeApiRow(row, i + 1, 1, 'similar')).filter(Boolean);
  }

  // PRIMARY source for similar terms on the new Etsy page: the LLM-exploratory
  // endpoint, captured by collector.js. Returns ALL terms (often 100+) in one
  // read, each with a cvr rating bucket — no pagination scraping needed.
  function currentQueryKey() {
    return (new URLSearchParams(location.search).get('query') || '').toLowerCase().trim();
  }

  // Reject captured responses whose page href belongs to a different keyword.
  function apiHrefMatchesTerm(a) {
    if (!a || !a.href) return false;
    try { return (new URL(a.href).searchParams.get('query') || '').toLowerCase().trim() === currentQueryKey(); }
    catch { return false; }
  }

  function getExploratoryApi() {
    for (const a of collectorStore.apiByUrl.values()) {
      const url = String(a.url || '').toLowerCase();
      if (url.includes('exploratory-keywords') && apiHrefMatchesTerm(a) &&
          a.body && a.body.cachedData && Array.isArray(a.body.cachedData.results)) return a;
    }
    return null;
  }

  function getSimilarTermsFromExploratory() {
    const a = getExploratoryApi();
    if (!a) return [];
    return a.body.cachedData.results.map((r, i) => {
      const term = String(r.searchTerm || '').trim();
      if (!term) return null;
      const searches = extractMetric(r.searchVolume);
      const listings = extractMetric(r.avgTotalListings);
      const sr = ratio(listings, searches);
      const cvrB = cvrBucket(r.cvr);
      return {
        type: 'similar', page: 1, index_on_page: i + 1, term,
        searches, listings, competition_ratio: sr, cvr: cvrB,
        tier: signalTier(sr, cvrB),
        opportunity_score: opportunityScore(searches, listings),
        source: 'Etsy exploratory API', row: null, anchor: null
      };
    }).filter(Boolean);
  }

  function getDataSignature() {
    const data = getMarketplaceData();
    if (!data) return 'no-initial-data';
    const stats = data.stats || {};
    const similar = data.similarSearchTerms || {};
    return JSON.stringify({ term: stats.searchTerm, volume: stats.searchVolume, listings: stats.avgTotalListings, similarCount: Array.isArray(similar.results) ? similar.results.length : 0 });
  }

  // ─────────────────────────────────────────────────────────────
  // Keyword detection
  // ─────────────────────────────────────────────────────────────

  function getKeyword() {
    const fromApi = getMainTermData()[0]?.term;
    if (fromApi) return fromApi;
    const p = new URLSearchParams(location.search);
    return p.get('query') || p.get('search_query') || p.get('keyword') || 'etsy-marketplace-insights';
  }

  // ─────────────────────────────────────────────────────────────
  // DOM table parsers
  // ─────────────────────────────────────────────────────────────

  function getHeaderInfo(table) {
    let headerEls = qsa('thead th, thead td, [role="columnheader"]', table);
    if (!headerEls.length) {
      const firstRow = qs('tr', table);
      if (firstRow) headerEls = qsa(':scope > th, :scope > td', firstRow);
    }
    const headers = headerEls.map(h => lower(cleanText(h)));
    function idx(pred) { for (let i = 0; i < headers.length; i++) if (pred(headers[i])) return i; return -1; }
    return {
      headers,
      termIndex:       idx(h => /^similar search terms?$|^search terms?$|^keyword$|^term$/.test(h)),
      searchesIndex:   idx(h => !/similar|term|keyword|result|listing|competition|conversion/.test(h) && (/^searches?$|search volume|monthly searches|^volume$/.test(h))),
      listingsIndex:   idx(h => !/similar|term|keyword|searches|volume|conversion/.test(h) && (/^search results?$|^results?$|listing|competition|avg.*total/.test(h))),
      conversionIndex: idx(h => /conversion|^cvr$/.test(h))
    };
  }

  function scoreTable(table) {
    if (!isVisible(table)) return -100;
    const info = getHeaderInfo(table);
    const headers = info.headers.join(' | ');
    const raw = lower(cleanText(table)).slice(0, 3000);
    const rows = qsa('tbody tr, tr', table).filter(r => isVisible(r) && qsa('th,td', r).length >= 2);
    let score = 0;
    if (info.termIndex >= 0) score += 20;
    if (info.searchesIndex >= 0) score += 10;
    if (info.listingsIndex >= 0) score += 10;
    if (/similar search terms?/.test(headers) || /similar search terms?/.test(raw.slice(0, 500))) score += 15;
    if (rows.length > 0) score += 2;
    if (/^date\b|\bdate\b/.test(headers) || /rolling average|daily stats|apr \d+|may \d+/.test(raw.slice(0, 800))) score -= 50;
    return score;
  }

  function getCandidateTables() {
    return qsa('table')
      .map(t => ({ t, score: scoreTable(t) }))
      .filter(x => x.score >= 25)
      .sort((a, b) => b.score - a.score)
      .map(x => x.t);
  }

  function parseDomTableRow(row, table, page, idx) {
    if (!isVisible(row)) return null;
    const cells = qsa(':scope > th, :scope > td', row);
    if (cells.length < 2) return null;
    const info = getHeaderInfo(table);
    const ti = info.termIndex >= 0 ? info.termIndex : 0;
    const termCell = cells[ti] || qs('th[scope="row"]', row) || cells[0];
    const term = cleanTerm(cleanText(termCell));
    if (!term || /^similar search terms$|^search term$|^keyword$|^term$/i.test(term)) return null;
    if (/^(previous|next|page \d+|searches|search results)$/i.test(term)) return null;
    const nums = cells.map((c, i) => ({ i, v: extractMetric(cleanText(c)) })).filter(x => x.i !== ti && Number.isFinite(x.v));
    let searches = null, listings = null;
    if (info.searchesIndex >= 0 && cells[info.searchesIndex] && info.searchesIndex !== ti) searches = extractMetric(cleanText(cells[info.searchesIndex]));
    if (info.listingsIndex >= 0 && cells[info.listingsIndex] && info.listingsIndex !== ti) listings = extractMetric(cleanText(cells[info.listingsIndex]));
    if (!Number.isFinite(searches) && nums.length >= 1) searches = nums[0].v;
    if (!Number.isFinite(listings) && nums.length >= 2) listings = nums[1].v;
    if (!Number.isFinite(searches) || !Number.isFinite(listings)) return null;
    let cvrB = null;
    if (info.conversionIndex >= 0 && cells[info.conversionIndex] && info.conversionIndex !== ti) {
      cvrB = textToCvrBucket(cleanText(cells[info.conversionIndex]));
    }
    const cr = ratio(listings, searches);
    return { type: 'similar', page, index_on_page: idx, term, searches, listings, competition_ratio: cr, cvr: cvrB, tier: signalTier(cr, cvrB), opportunity_score: opportunityScore(searches, listings), source: 'DOM table', row, anchor: termCell };
  }

  function parseOldKrRow(row, page, idx) {
    if (!isVisible(row)) return null;
    const th = qs('th[scope="row"]', row) || qs('th', row);
    const cells = qsa('td', row);
    const termCell = th || qsa('th,td', row)[0];
    const term = cleanTerm(cleanText(termCell));
    if (!term || cells.length < 2) return null;
    const searches = extractMetric(cleanText(cells[0]));
    const listings = extractMetric(cleanText(cells[1]));
    if (!Number.isFinite(searches) || !Number.isFinite(listings)) return null;
    const cr = ratio(listings, searches);
    return { type: 'similar', page, index_on_page: idx, term, searches, listings, competition_ratio: cr, opportunity_score: opportunityScore(searches, listings), source: 'DOM old row', row, anchor: termCell };
  }

  function getAriaRoots() {
    return qsa('[role="table"], [role="grid"]').filter(isVisible).map(root => {
      const raw = lower(cleanText(root)).slice(0, 2000);
      let score = 0;
      if (/similar search terms?/.test(raw)) score += 20;
      if (/\bsearches\b/.test(raw)) score += 10;
      if (/search results|results|listings/.test(raw)) score += 10;
      if (/apr \d+|may \d+|rolling average|daily stats/.test(raw)) score -= 50;
      return { root, score };
    }).filter(x => x.score >= 25).sort((a, b) => b.score - a.score).map(x => x.root);
  }

  function parseAriaRow(row, page, idx) {
    if (!isVisible(row)) return null;
    const cells = qsa('[role="rowheader"], [role="cell"], th, td', row).filter(isVisible);
    if (cells.length < 3) return null;
    if (/similar search terms|search term|keyword|searches|search results/.test(lower(cleanText(row))) && idx === 1) return null;
    const termCell = cells[0];
    const term = cleanTerm(cleanText(termCell));
    if (!term || term.length > 100) return null;
    const nums = cells.slice(1).map(c => extractMetric(cleanText(c))).filter(Number.isFinite);
    if (nums.length < 2) return null;
    const cr = ratio(nums[1], nums[0]);
    return { type: 'similar', page, index_on_page: idx, term, searches: nums[0], listings: nums[1], competition_ratio: cr, opportunity_score: opportunityScore(nums[0], nums[1]), source: 'DOM ARIA row', row, anchor: termCell };
  }

  function mergeUnique(rows) {
    const seen = new Set(), out = [];
    for (const r of rows) {
      if (!r?.term) continue;
      const key = `${r.type}:${r.term.toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(r);
    }
    return out;
  }

  function getCurrentPageDomData(page = null) {
    const pageNum = page ?? getPageInfo().current;
    const rows = [];
    const oldRows = qsa('tbody .kr-similar-term-row, tr.kr-similar-term-row').filter(isVisible);
    oldRows.forEach((r, i) => { const p = parseOldKrRow(r, pageNum, i + 1); if (p) rows.push(p); });
    if (rows.length) return mergeUnique(rows).filter(r => r.type === 'similar');
    for (const table of getCandidateTables().slice(0, 1)) {
      const tableRows = qsa('tbody tr', table).length ? qsa('tbody tr', table) : qsa('tr', table).slice(1);
      tableRows.filter(isVisible).forEach((r, i) => { const p = parseDomTableRow(r, table, pageNum, i + 1); if (p) rows.push(p); });
    }
    if (rows.length) return mergeUnique(rows).filter(r => r.type === 'similar');
    for (const root of getAriaRoots().slice(0, 1)) {
      qsa('[role="row"]', root).filter(isVisible).forEach((r, i) => { const p = parseAriaRow(r, pageNum, i + 1); if (p) rows.push(p); });
    }
    return mergeUnique(rows).filter(r => r.type === 'similar');
  }

  // ─────────────────────────────────────────────────────────────
  // Pagination
  // ─────────────────────────────────────────────────────────────

  function findSimilarTermsNav() {
    for (const source of [getCandidateTables()[0], getAriaRoots()[0]]) {
      if (!source) continue;
      const block = closestBlock(source);
      const nav = qs('nav', block) || qs('nav[aria-label*="Similar" i]') || qs('nav[aria-label*="Pagination" i]');
      if (nav && isVisible(nav)) return nav;
    }
    return qsa('nav').find(n => isVisible(n) && /similar search terms|pagination/i.test(n.getAttribute('aria-label') || '')) || null;
  }

  function getPageInfo() {
    const nav = findSimilarTermsNav();
    if (!nav) return { current: 1, total: 1, key: '1/1' };
    const btns = qsa('button, a', nav).filter(isVisible);
    const pageBtns = btns.filter(b => /^\d+$/.test(cleanText(b)));
    const nums = pageBtns.map(b => parseInt(cleanText(b), 10)).filter(Number.isFinite);
    const total = nums.length ? Math.max(...nums) : 1;
    let current = 1;
    const active = pageBtns.find(b => b.getAttribute('aria-current') === 'page' || b.getAttribute('aria-pressed') === 'true' || b.classList.contains('wt-btn--active') || b.classList.contains('active') || b.disabled);
    if (active) current = parseInt(cleanText(active), 10) || 1;
    else {
      const urlPage = parseInt(new URLSearchParams(location.search).get('page') || '1', 10);
      if (urlPage > 1) current = urlPage;
    }
    return { current, total, key: `${current}/${total}` };
  }

  function getNavButton(dir) {
    const nav = findSimilarTermsNav();
    if (!nav) return null;
    const btns = qsa('button, a', nav).filter(isVisible);
    const needle = dir === 'previous' ? /previous|prev|back/i : /next|forward/i;
    const byAria = btns.find(b => needle.test(b.getAttribute('aria-label') || ''));
    if (byAria) return byAria;
    const bySr = btns.find(b => { const sr = qs('.wt-screen-reader-only, [class*="screen-reader"]', b); return sr && needle.test(cleanText(sr)); });
    if (bySr) return bySr;
    if (btns.length >= 2) return dir === 'previous' ? btns[0] : btns[btns.length - 1];
    return null;
  }

  function canClick(btn) {
    if (!btn || btn.disabled) return false;
    if (btn.getAttribute('aria-disabled') === 'true') return false;
    if (btn.classList.contains('wt-is-disabled')) return false;
    return true;
  }

  function clickNext() { const b = getNavButton('next'); if (!canClick(b)) return false; b.click(); scheduleHardRefresh(); return true; }
  function clickPrev() { const b = getNavButton('previous'); if (!canClick(b)) return false; b.click(); scheduleHardRefresh(); return true; }

  // ─────────────────────────────────────────────────────────────
  // Wait utilities
  // ─────────────────────────────────────────────────────────────

  function wait(ms) { return new Promise(r => setTimeout(r, ms)); }
  function jitter(min = 650, max = 1300) { return Math.floor(min + Math.random() * (max - min)); }

  function getRowsSignature() {
    const rows = getCurrentPageDomData();
    if (!rows.length) return 'empty';
    return rows.map(r => `${r.term}:${r.searches}:${r.listings}`).join('|');
  }

  function waitForPageChange(oldSig, timeout = 14000) {
    const deadline = Date.now() + timeout;
    return new Promise((resolve, reject) => {
      let stableSig = null, stableCount = 0;
      (function tick() {
        if (Date.now() > deadline) return reject(new Error('Timeout'));
        const sig = getRowsSignature();
        if (sig !== oldSig && sig !== 'empty') {
          if (sig === stableSig) { stableCount++; if (stableCount >= 3) return resolve(); }
          else { stableSig = sig; stableCount = 1; }
        }
        requestAnimationFrame(tick);
      })();
    });
  }

  // Wait until Similar terms table is visible AND has rows that match expected keyword.
  // Polls every 400ms. Works after a real location.href page load.
  function waitForSimilarTable(expectedKeyword, timeout = 30000) {
    const deadline = Date.now() + timeout;
    const expected = expectedKeyword.toLowerCase().trim();
    return new Promise((resolve, reject) => {
      (function tick() {
        if (Date.now() > deadline) return reject(new Error('Timeout: ' + expectedKeyword));

        // 1. URL must match
        const urlQuery = (new URLSearchParams(location.search).get('query') || '').toLowerCase().trim();
        if (urlQuery !== expected) { setTimeout(tick, 400); return; }

        // 2. Etsy initial data must match
        const data = getMarketplaceData();
        const dataTerm = (data?.stats?.searchTerm || '').toLowerCase().trim();
        if (dataTerm && dataTerm !== expected) { setTimeout(tick, 400); return; }

        // 3. Similar terms table must have at least one row in the DOM
        const rows = getCurrentPageDomData();
        if (rows.length > 0) return resolve();

        // 4. Fallback: even without DOM rows, if initial data has similar terms, OK
        const apiRows = getSimilarTermsFromInitialData();
        if (apiRows.length > 0) return resolve();

        setTimeout(tick, 400);
      })();
    });
  }

  // ─────────────────────────────────────────────────────────────
  // Export / filter / CSV
  // ─────────────────────────────────────────────────────────────

  function pageIsBelowMinSearches(rows) {
    if (!rows.length) return false;
    return rows.every(r => Number.isFinite(r.searches) && r.searches < state.minSearches);
  }

  function filterRows(rows) {
    const minF = rows.filter(r => !Number.isFinite(r.searches) || r.searches >= state.minSearches);
    if (!state.exportOnlyGood) return minF;
    // "Strong/Test only" — drop Skip-tier similar terms (keep the main term).
    const filtered = minF.filter(r => r.type !== 'similar' ||
      (r.tier || signalTier(r.competition_ratio, r.cvr)) !== 'Skip');
    if (minF.length && !filtered.length) lastNoDataReason = 'No Strong/Test rows';
    return filtered;
  }

  // Short tag for the period currently selected in the Etsy UI.
  function periodTag() {
    const p = detectSelectedPeriod();
    return ({ DAYS_30: '30d', DAYS_90: '90d', MONTHS_12: '12m' })[p.periodType] || (p.selectedPeriodLabel || '');
  }

  function rowComboScore(r) {
    return Number.isFinite(r.combo_score) ? r.combo_score : comboScore(r.searches, r.listings, r.cvr);
  }

  function buildCsv(rows, includeSourceKwColumn = false, period = '') {
    const esc = s => `"${String(s ?? '').replace(/"/g, '""')}"`;
    // Rank by the combined SR×CVR×demand score (high CVR lifts rare gems up).
    const sorted = [...rows].sort((a, b) => {
      const d = (rowComboScore(b) ?? -1) - (rowComboScore(a) ?? -1);
      return d !== 0 ? d : (b.searches ?? 0) - (a.searches ?? 0);
    });
    const cols = 'Type,Term,Period,Searches,Results,SR,CVR,Tier,Score,Opportunity Score,Source';
    const header = includeSourceKwColumn ? 'Source Keyword,' + cols : cols;
    const lines = [header];
    for (const r of sorted) {
      const sr = Number.isFinite(r.competition_ratio) ? Math.round(r.competition_ratio) : '';
      const os = Number.isFinite(r.opportunity_score) ? r.opportunity_score : '';
      const combo = rowComboScore(r);
      const tier = r.tier || signalTier(r.competition_ratio, r.cvr);
      const base = [
        esc(r.type || ''), esc(cleanTerm(r.term)), esc(period),
        Number.isFinite(r.searches) ? r.searches : '',
        Number.isFinite(r.listings) ? r.listings : '',
        sr, esc(cvrLabel(r.cvr)), esc(tier),
        Number.isFinite(combo) ? combo : '', os, esc(r.source || '')
      ];
      if (includeSourceKwColumn) lines.push([esc(r.source_keyword || ''), ...base].join(','));
      else lines.push(base.join(','));
    }
    return lines.join('\n');
  }

  async function scrapeAllPages() {
    // Wait until table is visible (important for batch mode where we just navigated)
    const initialRows = getCurrentPageDomData();
    if (!initialRows.length) return [];
    if (pageIsBelowMinSearches(initialRows)) return initialRows;

    const startInfo = getPageInfo();
    const startPage = startInfo.current;
    const totalPages = Math.min(startInfo.total, MAX_PAGES_TO_SCRAPE);
    const collected = [];
    const seen = new Set();

    function collectPage(pageNum) {
      const rows = getCurrentPageDomData(pageNum);
      for (const row of rows) {
        const key = row.term.toLowerCase();
        if (!seen.has(key)) { seen.add(key); collected.push({ ...row, page: pageNum }); }
      }
      return rows;
    }

    // Go to page 1
    let attempts = 0;
    while (attempts < 25) {
      const prevBtn = getNavButton('previous');
      if (!prevBtn || !canClick(prevBtn)) break;
      const sig = getRowsSignature();
      if (!clickPrev()) break;
      try { await waitForPageChange(sig, 10000); await wait(jitter(300, 600)); } catch { break; }
      attempts++;
    }

    await wait(jitter(200, 500));
    collectPage(1);
    setStatus(`Page 1 / ${totalPages}`);

    let cur = 1, guard = 0;
    while (cur < totalPages && guard < 30) {
      guard++;
      const sig = getRowsSignature();
      await wait(jitter());
      if (!clickNext()) break;
      try {
        await waitForPageChange(sig, 14000);
        cur++;
        await wait(jitter());
        const pageRows = collectPage(cur);
        setStatus(`Page ${cur} / ${totalPages}`);
        if (pageIsBelowMinSearches(pageRows)) { setStatus(`Stopped at p.${cur} — below min ${state.minSearches}`); break; }
      } catch { break; }
    }

    // Return to original page
    let back = Math.max(0, cur - startPage), g2 = 0;
    while (back > 0 && g2 < 30) {
      g2++;
      const sig = getRowsSignature();
      await wait(jitter(300, 600));
      if (!clickPrev()) break;
      try { await waitForPageChange(sig, 9000); await wait(jitter(200, 500)); back--; } catch { break; }
    }

    return collected;
  }

  // Completeness of the captured exploratory payload. Etsy's enqueue streams:
  // an early read returns a PARTIAL cachedData with a pending job (runId/
  // threadId set); once the LLM finishes, runId/threadId are null and
  // results.length === totalResultsCount.
  function exploratoryStatus() {
    const a = getExploratoryApi();
    if (!a) return { api: null, count: 0, ready: false };
    const cd = a.body.cachedData;
    const count = Array.isArray(cd.results) ? cd.results.length : 0;
    const total = Number.isFinite(cd.totalResultsCount) ? cd.totalResultsCount : count;
    const jobPending = a.body.runId != null || a.body.threadId != null;
    return { api: a, count, ready: count > 0 && !jobPending && count >= total };
  }

  // Wait for collector.js to relay a COMPLETE exploratory payload. Normal Export
  // usually resolves instantly; Batch (just navigated) waits for the streaming
  // LLM job to finish. Falls back on stabilization (count stopped growing) or
  // timeout so we never hang.
  function waitForExploratory(timeout = 12000) {
    const start = Date.now();
    let lastCount = -1, stableSince = 0;
    return new Promise(resolve => {
      (function tick() {
        const st = exploratoryStatus();
        if (st.ready) return resolve(true);
        if (st.count > 0) {
          if (st.count === lastCount) { if (Date.now() - stableSince > 1500) return resolve(true); }
          else { lastCount = st.count; stableSince = Date.now(); }
        }
        if (Date.now() - start > timeout) return resolve(st.count > 0);
        setTimeout(tick, 300);
      })();
    });
  }

  async function getRowsForExport() {
    lastNoDataReason = '';
    await waitForExploratory();
    const expRows = getSimilarTermsFromExploratory();
    // Only fall back to DOM scraping (slow, paginated) when the exploratory
    // endpoint never arrived.
    const domRows = expRows.length ? [] : (state.scrapeAllPages ? await scrapeAllPages() : getCurrentPageDomData());
    const apiRows = getSimilarTermsFromInitialData();
    let rows = mergeUnique([...getMainTermData(), ...expRows, ...apiRows, ...domRows]);
    if (!rows.length) {
      lastNoDataReason = 'No data detected';
    }
    return filterRows(rows);
  }

  // ─────────────────────────────────────────────────────────────
  // Download
  // ─────────────────────────────────────────────────────────────

  function triggerDownload(csv, filename, mime) {
    const blob = new Blob([csv], { type: mime || 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function downloadCsv() {
    if (state.busy) return;
    state.busy = true; setStatus('Scraping…');
    try {
      const rows = await getRowsForExport();
      if (!rows.length) { setStatus(lastNoDataReason || 'No data'); return; }
      const tag = periodTag();
      triggerDownload(buildCsv(rows, false, tag), `${getKeyword().replace(/[^\w\-]+/g, '_')}_${tag || '30d'}.csv`);
      setStatus(`✓ ${rows.length} rows saved`);
    } catch (e) { console.error('[EMI]', e); setStatus('Export error'); }
    finally { state.busy = false; scheduleHardRefresh(); }
  }

  async function copyCsv() {
    if (state.busy) return;
    state.busy = true; setStatus('Scraping…');
    try {
      const rows = await getRowsForExport();
      if (!rows.length) { setStatus(lastNoDataReason || 'No data'); return; }
      await navigator.clipboard.writeText(buildCsv(rows, false, periodTag()));
      setStatus(`✓ ${rows.length} rows copied`);
    } catch (e) { console.error('[EMI]', e); setStatus('Copy failed'); }
    finally { state.busy = false; scheduleHardRefresh(); }
  }

  // ─────────────────────────────────────────────────────────────
  // BATCH — persistent across real page navigations
  //
  // State machine stored in localStorage:
  //   { running, keywords[], currentIndex, exportMode, results[] }
  //
  // On each page load:
  //   checkAndResumeBatch() fires ONCE (mutex: batchResumeStarted)
  //   → waits for Similar table to be ready
  //   → scrapes all pages
  //   → appends rows to bs.results with source_keyword set
  //   → if separate mode: downloads CSV for this keyword immediately
  //   → advances currentIndex, saves state
  //   → navigates to next keyword OR calls finalizeBatch()
  // ─────────────────────────────────────────────────────────────

  function buildInsightsUrl(kw) {
    const shopMatch = location.pathname.match(/\/your\/shops\/([^/]+)\//);
    const shop = shopMatch ? shopMatch[1] : 'me';
    return `https://www.etsy.com/your/shops/${shop}/marketplace-insights/search?search_trigger=landing_search_bar&query=${encodeURIComponent(kw.trim())}`;
  }

  async function checkAndResumeBatch() {
    // ── MUTEX: only run once per page load ──
    if (batchResumeStarted) return;
    batchResumeStarted = true;

    // Re-read state from localStorage (fresh page load)
    const bs = loadBatchState();
    if (!bs || !bs.running) return;

    const currentKw = bs.keywords[bs.currentIndex];
    if (!currentKw) { finalizeBatch(bs); return; }

    setBatchStatus(`[${bs.currentIndex + 1}/${bs.keywords.length}] Waiting for table: ${currentKw}`);

    // ── Wait until Similar terms table is populated for this keyword ──
    try {
      await waitForSimilarTable(currentKw, 30000);
    } catch (e) {
      console.warn('[EMI] Batch waitForSimilarTable timeout:', currentKw, e);
      setBatchStatus(`[${bs.currentIndex + 1}/${bs.keywords.length}] Timeout — skipping: ${currentKw}`);
      // Still advance to next keyword
      bs.currentIndex += 1;
      if (bs.currentIndex < bs.keywords.length) {
        saveBatchState(bs);
        await wait(1500);
        location.href = buildInsightsUrl(bs.keywords[bs.currentIndex]);
      } else {
        finalizeBatch(bs);
      }
      return;
    }

    // Extra stabilization wait after table appears
    await wait(jitter(800, 1400));
    setBatchStatus(`[${bs.currentIndex + 1}/${bs.keywords.length}] Scraping: ${currentKw}`);

    // ── Scrape ──
    const rows = await getRowsForExport();

    // Tag each row with the source keyword
    const tagged = rows.map(r => ({ ...r, source_keyword: currentKw, row: null, anchor: null }));
    bs.results = [...(bs.results || []), ...tagged];
    bs.currentIndex += 1;

    // Separate mode: download immediately
    if (bs.exportMode === 'separate') {
      if (rows.length) {
        triggerDownload(buildCsv(rows, false, periodTag()), `${currentKw.replace(/[^\w\-]+/g, '_')}_${periodTag() || '30d'}.csv`);
        await wait(600);
      }
      setBatchStatus(`[${bs.currentIndex}/${bs.keywords.length}] ✓ ${rows.length} rows — ${currentKw}`);
    } else {
      setBatchStatus(`[${bs.currentIndex}/${bs.keywords.length}] ✓ ${rows.length} rows collected — ${currentKw}`);
    }

    if (bs.currentIndex < bs.keywords.length) {
      saveBatchState(bs);
      await wait(jitter(1200, 2000));
      location.href = buildInsightsUrl(bs.keywords[bs.currentIndex]);
    } else {
      finalizeBatch(bs);
    }
  }

  function finalizeBatch(bs) {
    if (bs.exportMode === 'combined') {
      const all = bs.results || [];
      // Deduplicate: keep row with best opportunity score per term
      const byTerm = new Map();
      for (const r of all) {
        const key = r.term.toLowerCase();
        const ex = byTerm.get(key);
        if (!ex || (r.opportunity_score ?? -1) > (ex.opportunity_score ?? -1)) byTerm.set(key, r);
      }
      const deduped = Array.from(byTerm.values());
      if (deduped.length) {
        // Pass true so "Source Keyword" column is written from r.source_keyword
        triggerDownload(buildCsv(deduped, true, periodTag()), `batch_export_${Date.now()}.csv`);
      }
      setBatchStatus(`✓ Done — ${deduped.length} unique rows from ${bs.keywords.length} keywords`);
    } else {
      setBatchStatus(`✓ Done — ${bs.keywords.length} files downloaded`);
    }
    clearBatchState();
    updateBatchRunBtn(false);
    setStatus('✓ Batch complete');
  }

  function startBatch(keywords, exportMode) {
    const kws = keywords.map(k => k.trim()).filter(Boolean);
    if (!kws.length) { setBatchStatus('Enter at least one keyword'); return; }
    const bs = { running: true, keywords: kws, currentIndex: 0, exportMode, results: [] };
    saveBatchState(bs);
    setBatchStatus(`Starting — ${kws.length} keywords…`);
    updateBatchRunBtn(true);
    location.href = buildInsightsUrl(kws[0]);
  }

  function cancelBatch() {
    clearBatchState();
    batchResumeStarted = false;
    updateBatchRunBtn(false);
    setBatchStatus('Cancelled.');
  }

  function setBatchStatus(msg) {
    const el = qs('#emi-batch-status');
    if (el) el.textContent = msg;
    setStatus(msg.length > 44 ? msg.slice(0, 44) + '…' : msg);
  }

  function updateBatchRunBtn(running) {
    const btn = qs('#emi-batch-run');
    if (btn) { btn.disabled = running; btn.textContent = running ? '⏳ Running…' : '▶ Run Batch'; }
    const cancel = qs('#emi-batch-cancel');
    if (cancel) cancel.style.display = running ? 'block' : 'none';
  }

  // ─────────────────────────────────────────────────────────────
  // UI — Status bar
  // ─────────────────────────────────────────────────────────────

  function setStatus(msg) {
    const el = qs('#emi-status');
    if (!el) return;
    el.textContent = msg;
    clearTimeout(setStatus._timer);
    setStatus._timer = setTimeout(() => { el.textContent = ''; }, 7000);
  }

  // ─────────────────────────────────────────────────────────────
  // UI — SR Badges (colored by combined SR×CVR signal tier)
  // ─────────────────────────────────────────────────────────────

  function removeBadges() {
    qsa('.emi-badge').forEach(el => el.remove());
    qsa('.emi-inline-anchor').forEach(el => el.classList.remove('emi-inline-anchor'));
  }

  function badgeClass(cr) {
    if (!Number.isFinite(cr)) return 'emi-bad';
    if (cr <= state.thresholds.good) return 'emi-good';
    if (cr <= state.thresholds.warn) return 'emi-warn';
    return 'emi-bad';
  }

  function findBadgeTarget(anchor, term) {
    if (!anchor) return null;
    const wanted = cleanTerm(term).toLowerCase();
    const cands = qsa('span, a, p, div, strong, em', anchor).filter(isVisible)
      .map(el => ({ el, t: cleanTerm(cleanText(el)).toLowerCase() }))
      .filter(x => x.t === wanted || (x.t.startsWith(wanted) && x.t.length <= wanted.length + 8))
      .sort((a, b) => a.t.length - b.t.length);
    return cands[0]?.el || anchor;
  }

  function applyHighlights() {
    removeBadges();
    if (!state.enabled) return;
    // Enrich visible DOM rows with the cvr bucket from the exploratory payload
    // (matched by term) so the badge can encode the combined SR×CVR signal.
    const expByTerm = new Map(getSimilarTermsFromExploratory().map(r => [r.term.toLowerCase(), r]));
    for (const item of getCurrentPageDomData()) {
      if (Number.isFinite(item.searches) && item.searches < state.minSearches) continue;
      const anchor = item.anchor || qs('th[scope="row"], th, td, [role="rowheader"], [role="cell"]', item.row) || item.row;
      if (!anchor) continue;
      const ex = expByTerm.get((item.term || '').toLowerCase());
      const cvrB = ex && ex.cvr != null ? ex.cvr : (item.cvr ?? null);
      const sr = Number.isFinite(item.competition_ratio) ? Math.round(item.competition_ratio) : '–';
      const tier = cvrB != null ? signalTier(item.competition_ratio, cvrB) : null;
      const cls = tier ? tierClass(tier) : badgeClass(item.competition_ratio);
      const target = findBadgeTarget(anchor, item.term) || anchor;
      target.classList.add('emi-inline-anchor');
      const badge = document.createElement('span');
      badge.className = `emi-badge ${cls}`;
      badge.textContent = `SR ${sr}`;
      const cvrTxt = cvrB != null ? cvrLabel(cvrB) : 'n/a';
      const combo = comboScore(item.searches, item.listings, cvrB);
      badge.title =
        `SR ${sr} — Search Results per search (lower = less competition)\n` +
        `CVR: ${cvrTxt} (Etsy conversion, last 30 days)` +
        (Number.isFinite(combo) ? `\nScore: ${combo} (SR×CVR×demand — higher is better)` : '') +
        (tier ? `\nSignal: ${tier}` : '');
      target.appendChild(badge);
    }
  }

  // ─────────────────────────────────────────────────────────────
  // UI — Tabs
  // ─────────────────────────────────────────────────────────────

  function switchTab(name) {
    qsa('.emi-tab-btn').forEach(b => b.classList.toggle('emi-tab-active', b.dataset.tab === name));
    qsa('.emi-tab-pane').forEach(p => { p.style.display = p.dataset.tab === name ? 'flex' : 'none'; });
  }

  // ─────────────────────────────────────────────────────────────
  // UI — Panel
  // ─────────────────────────────────────────────────────────────

  function togglePanel() {
    panelVisible = !panelVisible; saveState();
    const panel = qs('#emi-helper-panel');
    const fab   = qs('#emi-helper-fab');
    if (panel) panel.style.display = panelVisible ? 'flex' : 'none';
    if (fab)   fab.style.display   = panelVisible ? 'none' : 'flex';
  }

  function ensureUI() {
    if (qs('#emi-helper-panel')) return;

    const fab = document.createElement('button');
    fab.id = 'emi-helper-fab'; fab.title = 'Insights Helper';
    fab.innerHTML = getIconSvg('#ffffff');
    fab.style.display = panelVisible ? 'none' : 'flex';
    fab.addEventListener('click', togglePanel);
    document.body.appendChild(fab);

    const bs = loadBatchState();
    const batchRunning = !!(bs && bs.running);
    const savedKws  = batchRunning ? bs.keywords.join('\n') : '';
    const savedMode = batchRunning ? bs.exportMode : 'separate';
    const batchProgress = batchRunning ? `[${bs.currentIndex}/${bs.keywords.length}] ${bs.keywords[bs.currentIndex] || '…'}` : '';
    const defaultTab = batchRunning ? 'batch' : 'main';

    const panel = document.createElement('div');
    panel.id = 'emi-helper-panel';
    panel.style.display = panelVisible ? 'flex' : 'none';
    panel.innerHTML = `
      <div class="emi-header">
        <span class="emi-title">${getIconSvg('#ff6a2b')} Insights Helper</span>
        <button class="emi-close" title="Hide panel">×</button>
      </div>
      <div class="emi-tabs">
        <button class="emi-tab-btn${defaultTab==='main'?' emi-tab-active':''}" data-tab="main">Export</button>
        <button class="emi-tab-btn${defaultTab==='batch'?' emi-tab-active':''}" data-tab="batch">Batch</button>
        <button class="emi-tab-btn" data-tab="settings">Settings</button>
        <button class="emi-tab-btn" data-tab="debug">Debug</button>
      </div>

      <!-- EXPORT -->
      <div class="emi-tab-pane emi-body" data-tab="main" style="display:${defaultTab==='main'?'flex':'none'}">
        <label class="emi-row"><input type="checkbox" id="emi-toggle" ${state.enabled?'checked':''}><span>Highlight SR badges</span></label>
        <label class="emi-row"><input type="checkbox" id="emi-scrape-all" ${state.scrapeAllPages?'checked':''}><span>Scrape all pages (DOM fallback)</span></label>
        <label class="emi-row"><input type="checkbox" id="emi-only-good" ${state.exportOnlyGood?'checked':''}><span>Export Strong/Test only</span></label>
        <button id="emi-download" class="emi-btn emi-btn-primary">⬇ Download CSV</button>
        <button id="emi-copy" class="emi-btn emi-btn-secondary">⇩ Copy CSV</button>
      </div>

      <!-- BATCH -->
      <div class="emi-tab-pane emi-body" data-tab="batch" style="display:${defaultTab==='batch'?'flex':'none'}">
        <p class="emi-hint">One keyword per line. Extension opens each page, scrapes all tabs, downloads.</p>
        <textarea id="emi-batch-input" class="emi-textarea" placeholder="funny cat shirt&#10;dog mom gift&#10;plant lover mug" rows="5">${savedKws}</textarea>
        <div class="emi-th-item" style="margin:6px 0 4px">
          <label for="emi-batch-mode" style="font-size:11px;color:#666;font-weight:600">Export mode</label>
          <select id="emi-batch-mode" class="emi-select">
            <option value="separate"${savedMode==='separate'?' selected':''}>Separate CSV per keyword</option>
            <option value="combined"${savedMode==='combined'?' selected':''}>One combined CSV (deduplicated)</option>
          </select>
        </div>
        <button id="emi-batch-run" class="emi-btn emi-btn-primary" ${batchRunning?'disabled':''}>
          ${batchRunning?'⏳ Running…':'▶ Run Batch'}
        </button>
        <button id="emi-batch-cancel" class="emi-btn emi-btn-secondary" style="display:${batchRunning?'block':'none'}">✕ Cancel</button>
        <div id="emi-batch-status" class="emi-batch-status">${batchProgress}</div>
      </div>

      <!-- SETTINGS -->
      <div class="emi-tab-pane emi-body" data-tab="settings" style="display:none">
        <div class="emi-thresholds">
          <div class="emi-th-item"><label for="emi-good">🟢 Good SR ≤</label><input type="number" id="emi-good" min="1" value="${state.thresholds.good}"></div>
          <div class="emi-th-item"><label for="emi-warn">🟡 Warn SR ≤</label><input type="number" id="emi-warn" min="1" value="${state.thresholds.warn}"></div>
        </div>
        <div class="emi-th-item" style="margin-top:8px">
          <label for="emi-min-searches">Min searches (skip below)</label>
          <input type="number" id="emi-min-searches" min="1" value="${state.minSearches}" style="width:100%;padding:5px 6px;border-radius:6px;border:1px solid #ddd;background:#fafafa;text-align:center;font-size:13px;box-sizing:border-box">
        </div>
        <p class="emi-hint">Badges hidden and pagination stops when rows fall below Min searches.</p>
      </div>

      <!-- DEBUG -->
      <div class="emi-tab-pane emi-body" data-tab="debug" style="display:none">
        <p class="emi-hint">Dumps the real Etsy <code>marketplace_insights_search</code> data (initial + captured XHR) as JSON for field discovery. Open a keyword, switch periods / add comparison terms, then refresh.</p>
        <div class="emi-th-item" style="font-size:11px;color:#666">
          <span>Collector: <b id="emi-dbg-collector">…</b></span>
          <span>Captured API: <b id="emi-dbg-apicount">0</b></span>
        </div>
        <button id="emi-dbg-refresh" class="emi-btn emi-btn-secondary">↻ Refresh dump</button>
        <button id="emi-dbg-copy" class="emi-btn emi-btn-primary">⧉ Copy JSON</button>
        <button id="emi-dbg-download" class="emi-btn emi-btn-secondary">⬇ Download JSON</button>
        <pre id="emi-dbg-pre" style="max-height:240px;overflow:auto;background:#0f1115;color:#cdd6f4;font-size:10px;line-height:1.35;padding:8px;border-radius:6px;margin:6px 0 0;white-space:pre-wrap;word-break:break-word"></pre>
      </div>

      <div class="emi-footer"><span id="emi-status"></span></div>
    `;
    document.body.appendChild(panel);

    qs('.emi-close', panel).addEventListener('click', togglePanel);
    qsa('.emi-tab-btn', panel).forEach(b => b.addEventListener('click', () => switchTab(b.dataset.tab)));

    qs('#emi-toggle',    panel).addEventListener('change', e => { state.enabled = e.target.checked; saveState(); applyHighlights(); });
    qs('#emi-scrape-all',panel).addEventListener('change', e => { state.scrapeAllPages = e.target.checked; saveState(); });
    qs('#emi-only-good', panel).addEventListener('change', e => { state.exportOnlyGood = e.target.checked; saveState(); });
    qs('#emi-download',  panel).addEventListener('click', downloadCsv);
    qs('#emi-copy',      panel).addEventListener('click', copyCsv);
    qs('#emi-good',      panel).addEventListener('change', e => { state.thresholds.good = Number(e.target.value) || 20; saveState(); applyHighlights(); });
    qs('#emi-warn',      panel).addEventListener('change', e => { state.thresholds.warn = Number(e.target.value) || 80; saveState(); applyHighlights(); });
    qs('#emi-min-searches',panel).addEventListener('change', e => { state.minSearches = Number(e.target.value) || 10; saveState(); applyHighlights(); });

    qs('#emi-batch-run', panel).addEventListener('click', () => {
      const kws  = (qs('#emi-batch-input', panel)?.value || '').split('\n').map(l => l.trim()).filter(Boolean);
      const mode = qs('#emi-batch-mode', panel)?.value || 'separate';
      startBatch(kws, mode);
    });
    qs('#emi-batch-cancel', panel).addEventListener('click', cancelBatch);

    // ── Debug tab wiring ──
    function refreshDebugView() {
      requestCollectorDump();
      // give the MAIN-world collector a moment to answer, then render
      setTimeout(() => {
        const pre = qs('#emi-dbg-pre', panel);
        const col = qs('#emi-dbg-collector', panel);
        const cnt = qs('#emi-dbg-apicount', panel);
        if (col) col.textContent = collectorStore.ready ? 'connected' : (collectorStore.initial ? 'data only' : 'not detected');
        if (cnt) cnt.textContent = String(collectorStore.apiByUrl.size);
        if (pre) {
          const json = debugDumpJson();
          pre.textContent = json.length > 12000 ? json.slice(0, 12000) + '\n… (truncated — use Copy/Download for full)' : json;
        }
      }, 250);
    }
    qs('#emi-dbg-refresh', panel).addEventListener('click', refreshDebugView);
    qs('#emi-dbg-copy', panel).addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(debugDumpJson()); setStatus('✓ Debug JSON copied'); }
      catch { setStatus('Copy failed'); }
    });
    qs('#emi-dbg-download', panel).addEventListener('click', () => {
      const kw = (getKeyword() || 'insights').replace(/[^\w\-]+/g, '_');
      triggerDownload(debugDumpJson(), `etsy_debug_${kw}_${Date.now()}.json`, 'application/json;charset=utf-8');
      setStatus('✓ Debug JSON saved');
    });
    // auto-render when the Debug tab is opened
    qsa('.emi-tab-btn', panel).forEach(b => {
      if (b.dataset.tab === 'debug') b.addEventListener('click', refreshDebugView);
    });

    makeDraggable(panel);
  }

  function getIconSvg(fill) {
    return `<svg width="18" height="18" viewBox="0 0 128 128" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <rect x="33" y="68.43" width="15.5" height="31" rx="2.21" fill="${fill}"/>
      <rect x="57.36" y="46.29" width="15.5" height="53.14" rx="2.21" fill="${fill}"/>
      <rect x="81.71" y="24.14" width="15.5" height="75.29" rx="2.21" fill="${fill}"/>
    </svg>`;
  }

  function makeDraggable(panel) {
    const header = qs('.emi-header', panel);
    let drag = null;
    const onMove = e => {
      if (!drag) return;
      panel.style.left = `${drag.rect.left + e.clientX - drag.x}px`;
      panel.style.top  = `${drag.rect.top  + e.clientY - drag.y}px`;
      panel.style.right = 'auto'; panel.style.bottom = 'auto';
    };
    const onUp = () => {
      if (!drag) return; drag = null;
      document.body.classList.remove('emi-noselect');
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    header.addEventListener('mousedown', e => {
      if (e.target.classList.contains('emi-close')) return;
      drag = { x: e.clientX, y: e.clientY, rect: panel.getBoundingClientRect() };
      document.body.classList.add('emi-noselect');
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    });
  }

  // ─────────────────────────────────────────────────────────────
  // Init & observer
  // ─────────────────────────────────────────────────────────────

  function getInitSignature() {
    return [location.href, getPageInfo().key, getRowsSignature(), getDataSignature()].join('|');
  }

  function init() {
    if (!isInsightsPage()) return;
    if (!panelInitialized) { panelVisible = state.panelVisible; panelInitialized = true; }
    ensureUI();
    applyHighlights();

    // Resume batch — guarded by batchResumeStarted mutex so it fires only once per page load
    const bs = loadBatchState();
    if (bs && bs.running && !batchResumeStarted) {
      setTimeout(() => switchTab('batch'), 200);
      checkAndResumeBatch();   // sets batchResumeStarted = true immediately
    }
  }

  function scheduleInit(force = false) {
    clearTimeout(reinitTimer);
    reinitTimer = setTimeout(() => {
      const href = location.href;
      const urlChanged = href !== lastHref;
      if (urlChanged) { lastHref = href; lastInitSignature = ''; }
      const sig = getInitSignature();
      if (!force && !urlChanged && sig === lastInitSignature) return;
      lastInitSignature = sig;
      init();
    }, 250);
  }

  function scheduleHardRefresh() {
    lastInitSignature = '';
    setTimeout(() => scheduleInit(true), 250);
    setTimeout(() => scheduleInit(true), 800);
    setTimeout(() => scheduleInit(true), 1600);
  }

  function startObserver() {
    if (observerStarted) return;
    observerStarted = true;
    new MutationObserver(() => scheduleInit(false))
      .observe(document.documentElement, { childList: true, subtree: true });
  }

  ['pushState', 'replaceState'].forEach(method => {
    const orig = history[method];
    history[method] = function () { const r = orig.apply(this, arguments); scheduleHardRefresh(); return r; };
  });

  document.addEventListener('click', e => {
    const t = e.target instanceof Element ? e.target.closest('button, a') : null;
    if (!t || t.closest('#emi-helper-panel, #emi-helper-fab')) return;
    scheduleHardRefresh();
  }, true);

  window.addEventListener('popstate', scheduleHardRefresh);
  window.addEventListener('load',     scheduleHardRefresh);

  startObserver();
  scheduleInit(true);
})();
