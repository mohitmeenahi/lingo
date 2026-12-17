import {
  base64ToBytes,
  bytesToBase64,
  DEFAULT_SETTINGS,
  GROQ_AUDIO_CONSENT_VERSION,
  GROQ_VOICE_MODEL,
  LANGUAGES,
  LIVE_VOICE_MODELS,
  normalizeSettings,
  normalizeSourceLanguage,
  ORPHEUS_TO_GEMINI_VOICE,
  outputMix,
  pcm24kFromWav,
  speechRequest,
  subtitlesEnabled
} from './core.mjs';
import {createUpdateNotice} from './update-notice.mjs';
import {SNIFF_URL_PATTERNS, SniffStore, mergeCandidates} from './media-sniff.mjs';
import {
  PlayerConfigStore, mergePlayerCandidates, normalizePlayerPayload
} from './player-config.mjs';
import {detectProvider} from './exact-providers.js';
import {
  DRIVE_ALARM_NAME,
  loadDriveState,
  saveDriveState,
  uploadZipToGoogleDrive
} from './drive-backup.mjs';
import {exportLibraryToZipBytes} from './zip-codec.mjs';

const OFFSCREEN_PATH = 'offscreen.html';
const updates = createUpdateNotice();
const defaultState = {
  active: false,
  status: 'idle',
  error: '',
  sourceText: '',
  translatedText: '',
  sourceLanguage: '',
  sourceSeq: 0,
  translatedSeq: 0,
  recordingReady: false,
  captureTabId: null,
  sourceTitle: '',
  completionReason: '',
  hostAccessStatus: 'unknown',
  config: null
};
let stateQueue = Promise.resolve();
let lifecycleQueue = Promise.resolve();
let credentialQueue = Promise.resolve();
const credentialFields = {gemini: 'apiKey', groq: 'groqApiKey'};
const credentialAccessReady = Promise.all([
  chrome.storage.local.setAccessLevel({accessLevel: 'TRUSTED_CONTEXTS'}),
  chrome.storage.session.setAccessLevel({accessLevel: 'TRUSTED_CONTEXTS'})
]);
// Handle initialization rejection even before the first message; key access still fails closed.
credentialAccessReady.catch(() => {});

// ---- Media sniffing (webRequest, observational only) ----------------------
// Records candidate media/subtitle URLs per tab (media-sniff.mjs bounds and
// ranks them) so exact prep still has a source when the DOM probe sees only
// a blob:/MSE player or an iframe embed. Sniffing never downloads anything
// and never blocks a request; fetching stays gated by assertAudioOnly() and
// the HLS/direct builders in offscreen. Listeners fire for origins covered by
// the extension's upfront host_permissions (<all_urls> in manifest.json);
// entries mirror to chrome.storage.session (trusted contexts only) so a
// service-worker restart between page load and Start does not lose them.
// Signed URLs are never written to local storage and expire with the store TTL.
const sniffStore = new SniffStore();
// Initiator origin per sniffed URL (tabId -> Map<url, origin>): the frame
// that actually requested the media (top page or cross-origin embed), so
// the DNR lease below can replay its Referer/Origin when offscreen
// re-fetches the URL. Kept beside SniffStore (media-sniff.mjs drops
// unknown fields) and mirrored to session storage with it.
const sniffInitiators = new Map();
let sniffRestored = false;
let sniffPersistTimer = null;
const sniffRestoreReady = (async () => {
  try {
    const {sniffedMedia, sniffedInitiators} =
      await chrome.storage.session.get(['sniffedMedia', 'sniffedInitiators']);
    if (sniffedMedia) sniffStore.restore(sniffedMedia);
    for (const [tabId, entries] of Object.entries(sniffedInitiators || {})) {
      const id = Number(tabId);
      if (!Number.isInteger(id) || id < 0 || !entries || typeof entries !== 'object') continue;
      const map = new Map(Object.entries(entries)
        .filter(([url, origin]) => typeof origin === 'string' && /^https?:\/\//i.test(url))
        .slice(-64));
      if (map.size) sniffInitiators.set(id, map);
    }
  } catch { /* sniffing is best-effort */ }
  sniffRestored = true;
})();

function persistSniffed() {
  if (!sniffRestored || sniffPersistTimer) return;
  sniffPersistTimer = setTimeout(() => {
    sniffPersistTimer = null;
    const initiators = {};
    for (const [tabId, map] of sniffInitiators) {
      if (map.size) initiators[tabId] = Object.fromEntries(map);
    }
    chrome.storage.session.set({
      sniffedMedia: sniffStore.serialize(), sniffedInitiators: initiators
    }).catch(() => {});
  }, 1000);
}

function recordSniffed(details, contentType = '') {
  const result = sniffStore.record(details.tabId, {
    url: details.url,
    contentType,
    frameId: details.frameId,
    timeStamp: details.timeStamp
  });
  if (!result) return;
  // details.initiator is the requesting frame's origin (Chrome); some
  // engines expose documentUrl instead. Origin only — never a full URL
  // with query — because it becomes an Origin header value.
  let initiator = '';
  try {
    const raw = details.initiator || details.documentUrl || '';
    const parsed = new URL(raw);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      initiator = parsed.origin;
    }
  } catch { /* no usable initiator; lease falls back to the page */ }
  let isNewInitiator = false;
  if (initiator) {
    let map = sniffInitiators.get(details.tabId);
    if (!map) sniffInitiators.set(details.tabId, map = new Map());
    isNewInitiator = map.get(details.url) !== initiator;
    map.delete(details.url);
    map.set(details.url, initiator);
    while (map.size > 64) map.delete(map.keys().next().value);
    if (isNewInitiator) persistSniffed();
  }
  if (result.added) persistSniffed();
  if (result.added || isNewInitiator) scheduleLateCandidates(details.tabId);
}

const EARLY_SCRIPT_IDS = ['lingo-early-isolated', 'lingo-early-main'];
async function resolveEarlyScriptMatches() {
  try {
    const allGranted = await chrome.permissions.contains({origins: ['<all_urls>']}).catch(() => false);
    if (allGranted) return ['http://*/*', 'https://*/*'];
    const allPerms = await chrome.permissions.getAll().catch(() => null);
    const origins = Array.isArray(allPerms?.origins) ? allPerms.origins : [];
    const matches = [];
    for (const origin of origins) {
      if (origin === '<all_urls>' || origin === '*://*/*') return ['http://*/*', 'https://*/*'];
      if (/^https?:\/\//i.test(origin) && !/^https:\/\/(?:api\.groq\.com|generativelanguage\.googleapis\.com)\//i.test(origin)) {
        matches.push(origin);
      }
    }
    return [...new Set(matches)];
  } catch {
    return [];
  }
}

async function syncEarlyScripts() {
  if (!chrome.scripting?.registerContentScripts) return;
  try {
    const matches = await resolveEarlyScriptMatches();
    const existing = await chrome.scripting.getRegisteredContentScripts({ids: EARLY_SCRIPT_IDS}).catch(() => []);
    if (!matches.length) {
      if (existing.length) {
        await chrome.scripting.unregisterContentScripts({ids: EARLY_SCRIPT_IDS}).catch(() => {});
      }
      return;
    }
    const desiredJson = JSON.stringify(matches);
    const needReset = existing.some((s) => JSON.stringify(s.matches || []) !== desiredJson);
    if (needReset && existing.length) {
      await chrome.scripting.unregisterContentScripts({ids: EARLY_SCRIPT_IDS}).catch(() => {});
    }
    const afterExisting = needReset
      ? []
      : existing;
    const have = new Set(afterExisting.map((s) => s.id));
    const toAdd = [];
    if (!have.has('lingo-early-isolated')) {
      toAdd.push({
        id: 'lingo-early-isolated',
        matches,
        allFrames: true,
        runAt: 'document_start',
        js: ['player-probe-bridge.js'],
        persistAcrossSessions: true
      });
    }
    if (!have.has('lingo-early-main')) {
      toAdd.push({
        id: 'lingo-early-main',
        matches,
        allFrames: true,
        runAt: 'document_start',
        world: 'MAIN',
        js: ['mse-dormant.js', 'page-player-probe.js', 'mse-capture.js'],
        persistAcrossSessions: true
      });
    }
    if (toAdd.length) await chrome.scripting.registerContentScripts(toAdd);
  } catch { /* host permission / scripting may be unavailable */ }
}
void syncEarlyScripts();
chrome.permissions?.onAdded?.addListener(() => { void syncEarlyScripts(); });
chrome.permissions?.onRemoved?.addListener(() => { void syncEarlyScripts(); });

async function inspectHostAccess(tabUrl = '') {
  const allGranted = await chrome.permissions.contains({origins: ['<all_urls>']}).catch(() => false);
  if (allGranted) return {allGranted: true, siteGranted: true, hostAccessStatus: 'granted_all'};
  let sitePattern = '';
  try {
    const u = new URL(String(tabUrl || ''));
    if (u.protocol === 'http:' || u.protocol === 'https:') sitePattern = `${u.origin}/*`;
  } catch {}
  if (sitePattern) {
    const siteGranted = await chrome.permissions.contains({origins: [sitePattern]}).catch(() => false);
    return {
      allGranted: false,
      siteGranted,
      hostAccessStatus: siteGranted ? 'granted_site' : 'revoked_for_site'
    };
  }
  return {allGranted: false, siteGranted: false, hostAccessStatus: 'revoked_all'};
}

// Registered synchronously at worker start (MV3 requirement for the events
// that wake the worker). Guarded: without the webRequest permission the
// namespace is absent and sniffing silently stays off.
chrome.webRequest?.onBeforeRequest?.addListener(
  (details) => recordSniffed(details),
  {urls: [...SNIFF_URL_PATTERNS], types: ['media', 'xmlhttprequest', 'other']}
);
// Extensionless CDN URLs classify by content-type. Status-filtered and the
// classifier bails on anything that is not media/subtitle, so ordinary XHR
// traffic costs one header scan and is never recorded.
chrome.webRequest?.onHeadersReceived?.addListener(
  (details) => {
    if (details.statusCode !== 200 && details.statusCode !== 206 && details.statusCode !== 304) return;
    const header = (details.responseHeaders || [])
      .find((item) => item.name.toLowerCase() === 'content-type');
    if (header) recordSniffed(details, header.value || '');
  },
  {urls: ['<all_urls>'], types: ['media', 'xmlhttprequest', 'other']},
  ['responseHeaders']
);
// A top-level navigation invalidates the previous video's candidates.
// tabs.onUpdated covers SPA route changes (no main_frame request) and
// origins where the webRequest listener cannot fire.
chrome.webRequest?.onBeforeRequest?.addListener(
  (details) => {
    if (sniffStore.setPage(details.tabId, details.url)) {
      sniffInitiators.delete(details.tabId);
      persistSniffed();
    }
    playerStore.setPage(details.tabId, details.url);
  },
  {urls: ['<all_urls>'], types: ['main_frame']}
);
chrome.tabs?.onUpdated?.addListener((tabId, changeInfo) => {
  if (!changeInfo.url) return;
  if (sniffStore.setPage(tabId, changeInfo.url)) {
    sniffInitiators.delete(tabId);
    persistSniffed();
  }
  playerStore.setPage(tabId, changeInfo.url);
});
chrome.tabs?.onRemoved?.addListener((tabId) => {
  sniffInitiators.delete(tabId);
  if (sniffStore.clear(tabId)) persistSniffed();
  playerStore.clear(tabId);
});

// ---- DNR Referer/Origin lease (exact fetches) -----------------------------
// Offscreen fetches media/subtitle URLs from a chrome-extension:// origin,
// so Referer/Origin-gated CDNs 403 them even with host permission +
// credentials:'include' (fetch() cannot set those headers). A lease is a
// set of declarativeNetRequest SESSION rules that rewrite Referer/Origin
// to the page/embed that originally requested the media, scoped three
// ways so nothing else is touched: requestDomains = the leased media
// host only, initiatorDomains = this extension's id only (page requests
// to the same host keep their own headers), resourceTypes =
// xmlhttprequest (fetch/XHR only, never navigations/media elements).
// declarativeNetRequestWithHostAccess needs host permission for the
// target (declared upfront in manifest.json); without it the rule
// silently does not apply and the fetch proceeds unleased. Offscreen
// acquires a lease per media host BEFORE fetching it (segment/key hosts
// are leased as the builders discover them) and releases it when the
// rung settles; stopExactSession() clears any stragglers and a TTL
// backstops a crashed offscreen. The registry mirrors to
// chrome.storage.session because session rules outlive this worker —
// a restart must still be able to release them and must not reuse ids.
const DNR_LEASE_TTL_MS = 60 * 60 * 1000;
const DNR_LEASE_EXCLUDED_HOSTS = new Set([
  'api.groq.com', 'generativelanguage.googleapis.com'
]);
const dnrLeases = new Map(); // leaseId -> {ruleIds, hosts, referer, expiresAt}
let dnrNextRuleId = 900001;
let dnrNextLeaseId = 1;
const dnrLeaseReady = (async () => {
  try {
    const {dnrLeaseRegistry} = await chrome.storage.session.get('dnrLeaseRegistry');
    if (dnrLeaseRegistry && typeof dnrLeaseRegistry === 'object') {
      dnrNextRuleId = Math.max(dnrNextRuleId, Number(dnrLeaseRegistry.nextRuleId) || 0);
      dnrNextLeaseId = Math.max(dnrNextLeaseId, Number(dnrLeaseRegistry.nextLeaseId) || 0);
      const now = Date.now();
      for (const [leaseId, lease] of Object.entries(dnrLeaseRegistry.leases || {})) {
        if (lease?.expiresAt && lease.expiresAt < now) continue;
        if (Array.isArray(lease?.ruleIds) && lease.ruleIds.length) {
          dnrLeases.set(leaseId, lease);
        }
      }
    }
  } catch { /* lease bookkeeping is best-effort */ }
})();

function persistDnrLeases() {
  chrome.storage.session.set({dnrLeaseRegistry: {
    nextRuleId: dnrNextRuleId, nextLeaseId: dnrNextLeaseId,
    leases: Object.fromEntries(dnrLeases)
  }}).catch(() => {});
}

async function releaseDnrLease(leaseId) {
  await dnrLeaseReady;
  const lease = dnrLeases.get(String(leaseId));
  if (!lease) return false;
  dnrLeases.delete(String(leaseId));
  persistDnrLeases();
  try {
    await chrome.declarativeNetRequest?.updateSessionRules({
      removeRuleIds: lease.ruleIds
    });
  } catch { /* rule may already be gone with the browser session */ }
  return true;
}

async function clearDnrLeases() {
  await dnrLeaseReady;
  const ruleIds = [...dnrLeases.values()].flatMap((lease) => lease.ruleIds);
  if (!ruleIds.length) return;
  dnrLeases.clear();
  persistDnrLeases();
  try {
    await chrome.declarativeNetRequest?.updateSessionRules({removeRuleIds: ruleIds});
  } catch {}
}

// acquire({urls, referer}) -> {leaseId, hosts} | {leaseId: null}
// One rule per distinct media host in urls. Referer is validated and
// Origin is derived from it (never trusted separately), so a lease can
// only ever replay the referer's own origin.
async function acquireDnrLease({urls, referer, mode = 'both', userAgent = ''} = {}) {
  await dnrLeaseReady;
  if (!chrome.declarativeNetRequest?.updateSessionRules) return {leaseId: null};
  let refererUrl;
  try { refererUrl = new URL(String(referer || '')); } catch { return {leaseId: null}; }
  if (refererUrl.protocol !== 'http:' && refererUrl.protocol !== 'https:') {
    return {leaseId: null};
  }
  refererUrl.username = '';
  refererUrl.password = '';
  refererUrl.hash = '';
  const refererValue = refererUrl.href.slice(0, 2048);
  const hosts = [...new Set((Array.isArray(urls) ? urls : []).slice(0, 16)
    .map((raw) => {
      try {
        const parsed = new URL(String(raw));
        return (parsed.protocol === 'http:' || parsed.protocol === 'https:')
          ? parsed.hostname.toLowerCase() : '';
      } catch { return ''; }
    })
    .filter((host) => host && !DNR_LEASE_EXCLUDED_HOSTS.has(host)))];
  if (!hosts.length) return {leaseId: null};
  // Sweep expired leases opportunistically (no timer: the worker may
  // sleep, and session rules die with the browser session anyway).
  const now = Date.now();
  for (const [leaseId, lease] of dnrLeases) {
    if (lease.expiresAt && lease.expiresAt < now) void releaseDnrLease(leaseId);
  }
  const leaseId = String(dnrNextLeaseId);
  const ALLOWED_YOUTUBE_UAS = new Set([
    'com.google.android.youtube/20.10.38 (Linux; U; Android 11) gzip',
    'com.google.ios.youtube/19.29.1 (iPhone16,2; U; CPU iOS 17_5_1 like Mac OS X;)'
  ]);
  const requestHeaders = [];
  if (mode !== 'origin-only') {
    requestHeaders.push({header: 'Referer', operation: 'set', value: refererValue});
  }
  if (mode !== 'referer-only') {
    requestHeaders.push({header: 'Origin', operation: 'set', value: refererUrl.origin});
  }
  if (userAgent && ALLOWED_YOUTUBE_UAS.has(String(userAgent))) {
    requestHeaders.push({header: 'User-Agent', operation: 'set', value: String(userAgent)});
  }
  if (!requestHeaders.length) return {leaseId: null};
  const baseRuleId = dnrNextRuleId;
  const rules = hosts.map((host, idx) => ({
    id: baseRuleId + idx,
    priority: 1,
    action: {
      type: 'modifyHeaders',
      requestHeaders
    },
    condition: {
      requestDomains: [host],
      initiatorDomains: [chrome.runtime.id],
      resourceTypes: ['xmlhttprequest', 'other']
    }
  }));
  await chrome.declarativeNetRequest.updateSessionRules({addRules: rules});
  dnrNextLeaseId = Number(leaseId) + 1;
  dnrNextRuleId = baseRuleId + hosts.length;
  dnrLeases.set(leaseId, {
    ruleIds: rules.map((rule) => rule.id), hosts,
    referer: refererValue, expiresAt: now + DNR_LEASE_TTL_MS
  });
  persistDnrLeases();
  return {leaseId, hosts};
}

// ---- Page-world player config (MAIN-world probe) --------------------------
// page-player-probe.js reads JWPlayer/Video.js/hls.js/Dash.js configs,
// iframe embed srcs and fetch/XHR-observed manifest URLs in the page's
// own JS world (where blob:/MSE players hide the real manifest from the
// DOM probe); player-probe-bridge.js relays its postMessages here.
// Payloads are untrusted page data — normalizePlayerPayload() is the
// trust boundary (caps, http(s) only, media-sniff classification).
// Injected at Start in all frames (cross-origin embeds report their own
// configs); hooks catch players created/re-sourced after injection, the
// initial scan covers already-playing ones. Disposed on Stop.
const playerStore = new PlayerConfigStore();
// Tab whose MSE audio segments may be forwarded to offscreen. Set when
// exact prep starts for a tab (capture is injected with the probe),
// cleared on stop — a page can forge bridge messages, so segments from
// any other tab are dropped here and never reach the assembler.
let mseForwardTabId = null;
let activeExactSession = null;
let lastBridgePlayhead = null;
let lateCandidateTimer = null;
const playerWaiters = new Map(); // tabId -> Set<resolve>

function enrichExactCandidates(tabId, sourceUrl, candidates, embeds = []) {
  const initiators = sniffInitiators.get(tabId);
  const embedByOrigin = new Map();
  for (const embed of embeds || []) {
    try { embedByOrigin.set(new URL(embed.src).origin, embed.src); } catch {}
  }
  let pageOrigin = '';
  try { pageOrigin = new URL(sourceUrl).origin; } catch {}
  return candidates.map((candidate) => {
    const initiator = initiators?.get(candidate.url) || '';
    if (initiator) {
      const referer = initiator === pageOrigin ? sourceUrl
        : (embedByOrigin.get(initiator) || candidate.framePageUrl || `${initiator}/`);
      return {...candidate, initiator, referer};
    }
    if (candidate.framePageUrl && !candidate.referer) {
      return {...candidate, referer: candidate.framePageUrl};
    }
    return candidate;
  });
}

function scheduleLateCandidates(tabId) {
  if (!activeExactSession || activeExactSession.tabId !== tabId) return;
  if (lateCandidateTimer) return;
  lateCandidateTimer = setTimeout(async () => {
    lateCandidateTimer = null;
    if (!activeExactSession || activeExactSession.tabId !== tabId) return;
    if (activeExactSession.lateSent >= 48) return;
    if (!await hasOffscreenDocument()) return;
    const sniffed = sniffStore.list(tabId, 24);
    const player = playerStore.get(tabId);
    const merged = mergePlayerCandidates(
      mergeCandidates([], sniffed, 6), player?.candidates || [], 6);
    const enriched = enrichExactCandidates(
      tabId, activeExactSession.url, merged, player?.embeds || []);
    const manifests = Array.isArray(player?.manifests) ? player.manifests : [];
    const byUrl = new Map(manifests.map((m) => [m.url, m]));
    const fresh = [];
    for (const candidate of enriched) {
      if (activeExactSession.pushedUrls.has(candidate.url)) continue;
      activeExactSession.pushedUrls.add(candidate.url);
      const manifest = byUrl.get(candidate.url);
      fresh.push(manifest ? {...candidate, manifestBody: manifest.body} : candidate);
    }
    for (const manifest of manifests) {
      if (activeExactSession.pushedUrls.has(manifest.url)) continue;
      if (fresh.some((c) => c.url === manifest.url)) continue;
      activeExactSession.pushedUrls.add(manifest.url);
      fresh.push({
        url: manifest.url, kind: manifest.kind, origin: 'player',
        manifestBody: manifest.body, referer: activeExactSession.url
      });
    }
    const segmentObservations = sniffStore.listSegments(tabId);
    if (!fresh.length && !segmentObservations.length) return;
    activeExactSession.lateSent += fresh.length;
    const lateRes = await chrome.runtime.sendMessage({
      target: 'offscreen', type: 'exact-late-candidate', tabId,
      candidates: fresh.slice(0, 12),
      manifests,
      cueTracks: player?.cueTracks || [],
      segmentObservations
    }).catch(() => null);
    if (lateRes?.needsRestart && activeExactSession?.tabId === tabId
        && (activeExactSession.autoRestarts || 0) < 6) {
      const now = Date.now();
      if (now - (activeExactSession.lastRestartAt || 0) >= 3500) {
        activeExactSession.autoRestarts = (activeExactSession.autoRestarts || 0) + 1;
        activeExactSession.lastRestartAt = now;
        const [st, tabObj, credRes] = await Promise.all([
          getState(),
          chrome.tabs.get(tabId).catch(() => null),
          runCredentials(readCredentials).catch(() => ({keys: {}}))
        ]);
        if (st.active && st.captureTabId === tabId && st.config?.exactPrepEnabled && tabObj) {
          void startExactSession(tabObj, normalizeSettings(st.config), {
            apiKey: credRes?.keys?.apiKey || '',
            groqApiKey: credRes?.keys?.groqApiKey || ''
          });
        }
      }
    }
  }, 280);
}

const nativePorts = new Map();
function releaseNativePort(reqId) {
  const port = nativePorts.get(reqId);
  if (!port) return;
  nativePorts.delete(reqId);
  try { port.disconnect(); } catch {}
}

function notifyPlayerWaiters(tabId) {
  const waiters = playerWaiters.get(tabId);
  if (!waiters) return;
  playerWaiters.delete(tabId);
  for (const resolve of waiters) resolve();
}

async function injectPlayerProbe(tabId) {
  if (!tabId || !chrome.scripting?.executeScript) return;
  // Bridge first (isolated world) so the probe's first postMessage is
  // heard; probe second (MAIN world). allFrames needs host permission
  // per frame origin (declared upfront in manifest.json); fall
  // back to the top frame alone if a subframe rejects the injection.
  const inject = async (allFrames) => {
    await chrome.scripting.executeScript({
      target: {tabId, allFrames}, files: ['player-probe-bridge.js']
    });
    // Probe + MSE audio capture in the MAIN world. Capture is
    // prospective only (appends before injection are gone), so it goes
    // in with the probe at Start, before exact prep begins; segments
    // relay bridge -> here -> offscreen assembler, which buffers them
    // speculatively and transcribes only if the race yields no winner.
    await chrome.scripting.executeScript({
      target: {tabId, allFrames}, world: 'MAIN',
      files: ['page-player-probe.js', 'mse-capture.js']
    });
  };
  try { await inject(true); }
  catch { try { await inject(false); } catch { /* probe is best-effort */ } }
}

async function disconnectPlayerProbe(tabId) {
  if (!tabId || !chrome.scripting?.executeScript) return;
  try {
    await chrome.scripting.executeScript({
      target: {tabId, allFrames: true}, world: 'MAIN',
      func: () => {
        window.__lingoPlayerProbe?.dispose?.();
        window.__lingoMseCapture?.dispose?.();
      }
    });
  } catch {}
  try {
    await chrome.scripting.executeScript({
      target: {tabId, allFrames: true},
      func: () => window.__lingoPlayerProbeBridge?.dispose?.()
    });
  } catch {}
}

// Inject the probe and collect its first payload(s). Exact prep runs
// async alongside live captions, so a short wait is affordable; a fresh
// stored payload (same page, <10s) skips the wait entirely. The grace
// period after the first arrival lets subframe embeds report too.
async function collectPlayerConfig(tabId) {
  await injectPlayerProbe(tabId);
  let stored = playerStore.get(tabId);
  if (!stored || Date.now() - stored.at > 10000) {
    let waiter;
    await Promise.race([
      new Promise((resolve) => {
        waiter = resolve;
        if (!playerWaiters.has(tabId)) playerWaiters.set(tabId, new Set());
        playerWaiters.get(tabId).add(waiter);
      }),
      new Promise((resolve) => setTimeout(resolve, 900))
    ]);
    playerWaiters.get(tabId)?.delete(waiter);
    await new Promise((resolve) => setTimeout(resolve, 150));
    stored = playerStore.get(tabId);
  }
  return stored || {
    candidates: [], embeds: [], players: [], tracks: [], cueTracks: [], manifests: [],
    signals: null, at: 0
  };
}

function serialize(queue, operation, updateQueue) {
  const pending = queue.then(operation, operation);
  updateQueue(pending.then(() => undefined, () => undefined));
  return pending;
}

function runLifecycle(operation) {
  return serialize(lifecycleQueue, operation, (next) => { lifecycleQueue = next; });
}

function runCredentials(operation) {
  return serialize(credentialQueue, async () => {
    await credentialAccessReady;
    return operation();
  }, (next) => { credentialQueue = next; });
}

async function readCredentials() {
  const [{credentials = {}}, session] = await Promise.all([
    chrome.storage.local.get('credentials'),
    chrome.storage.session.get(['apiKey', 'groqApiKey'])
  ]);
  const keys = {};
  const records = {};
  for (const [provider, field] of Object.entries(credentialFields)) {
    const record = credentials?.[provider];
    const remember = record?.remember === true;
    const key = remember && typeof record.key === 'string' ? record.key : session[field];
    keys[field] = typeof key === 'string' ? key : '';
    records[provider] = remember ? {remember, key: keys[field]} : {remember};
  }
  return {keys, records};
}

function credentialStatus({keys, records}) {
  return {
    api_key_set: Boolean(keys.apiKey),
    groq_api_key_set: Boolean(keys.groqApiKey),
    remember_gemini_key: records.gemini.remember,
    remember_groq_key: records.groq.remember
  };
}

function changeCredential(provider, {key, remember, clear = false} = {}) {
  return runCredentials(async () => {
    const field = credentialFields[provider];
    if (!Object.hasOwn(credentialFields, provider)) throw new Error('credential_provider_invalid');
    if (remember !== undefined && typeof remember !== 'boolean') throw new Error('credential_preference_invalid');
    // Header values must be printable ASCII: a key pasted from a masked field (abc····xyz) would otherwise fail later with an opaque error.
    if (key !== undefined && (typeof key !== 'string' || key.trim().length < 10 || !/^[!-~]+$/u.test(key.trim()))) {
      throw new Error('api_key_invalid');
    }
    const snapshot = await readCredentials();
    const nextKey = clear ? '' : key?.trim() ?? snapshot.keys[field];
    const nextRemember = !clear && (remember ?? snapshot.records[provider].remember);
    if (nextKey) await chrome.storage.session.set({[field]: nextKey});
    else await chrome.storage.session.remove(field);
    snapshot.records[provider] = nextRemember ? {remember: true, key: nextKey} : {remember: false};
    await chrome.storage.local.set({credentials: snapshot.records});
    snapshot.keys[field] = nextKey;
    return credentialStatus(snapshot);
  });
}

function clearCredential(provider) {
  return runLifecycle(async () => {
    if ((await getState()).active) await performStop();
    return changeCredential(provider, {clear: true});
  });
}

async function injectOverlay(tabId) {
  if (!chrome.scripting?.executeScript) return;
  try {
    await chrome.scripting.executeScript({target: {tabId}, files: ['caption-track.js', 'exact-engine.js', 'content.js']});
  } catch {
    throw new Error('subtitle_overlay_unavailable');
  }
}

async function broadcastOverlay(state) {
  if (!state.captureTabId || !chrome.tabs?.sendMessage) return;
  try {
    await chrome.tabs.sendMessage(state.captureTabId, {
      type: 'lingo-overlay',
      active: state.active,
      sourceText: state.sourceText,
      translatedText: state.translatedText,
      sourceSeq: state.sourceSeq,
      translatedSeq: state.translatedSeq,
      settings: state.config || DEFAULT_SETTINGS,
      output: outputMix(state.config || DEFAULT_SETTINGS)
    });
  } catch {}
}

let settingsQueue = Promise.resolve();
function runSettings(operation) {
  return serialize(settingsQueue, operation, (next) => { settingsQueue = next; });
}

function shouldInjectOverlay(config) {
  return Boolean(subtitlesEnabled(config) || config?.exactPrepEnabled || config?.captionStyle?.autoSync);
}

async function applySettingsLive(settings) {
  const normalized = normalizeSettings(settings);
  await chrome.storage.local.set({settings: normalized});
  const state = await getState();
  if (state.active) {
    const config = normalizeSettings({...state.config, ...normalized});
    if (shouldInjectOverlay(config) && state.captureTabId) {
      await injectOverlay(state.captureTabId).catch(() => {});
    }
    const next = await setState({config});
    await broadcastOverlay(next);
  }
  await broadcastManualLibrarySettings(normalized);
  return normalized;
}

async function readStoredSettings() {
  const {settings} = await chrome.storage.local.get('settings');
  const state = await getState();
  // While a session runs, state.config is the freshest copy (it carries live
  // caption-style patches); fall back to stored settings when idle.
  return normalizeSettings(state.active && state.config ? state.config : settings);
}

function patchCaptionStyle(patch) {
  return runSettings(async () => {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('caption_style_invalid');
    const clean = Object.fromEntries(Object.entries(patch).filter(([key]) => !['__proto__','constructor','prototype'].includes(key)));
    const current = await readStoredSettings();
    const settings = await applySettingsLive({...current, captionStyle: {...(current.captionStyle || {}), ...clean}});
    return {captionStyle: settings.captionStyle};
  });
}

function toggleTranslatedSubtitles() {
  return runSettings(async () => {
    const current = await readStoredSettings();
    const mix = outputMix(current);
    const enabled = !mix.translatedSubtitlesEnabled;
    const settings = await applySettingsLive({
      ...current,
      onPageOutput: {...current.onPageOutput, translatedSubtitlesEnabled: enabled}
    });
    return {enabled, settings};
  });
}

// Any settings write (popup, options page) while a session is live must reach
// the overlay immediately, not only on the next transcript update.
chrome.storage?.onChanged?.addListener((changes, area) => {
  if (area !== 'local' || !changes.settings?.newValue) return;
  runSettings(async () => {
    const incoming = normalizeSettings(changes.settings.newValue);
    await broadcastManualLibrarySettings(incoming);
    const state = await getState();
    if (!state.active) return;
    const prevConfig = normalizeSettings(state.config || {});
    const config = normalizeSettings({...state.config, ...incoming});
    if (JSON.stringify(config) === JSON.stringify(prevConfig)) return;
    if (shouldInjectOverlay(config) && state.captureTabId) {
      await injectOverlay(state.captureTabId).catch(() => {});
    }
    const sourceChanged = normalizeSourceLanguage(prevConfig.sourceLanguage) !== normalizeSourceLanguage(config.sourceLanguage);
    const targetChanged = prevConfig.targetLanguage !== config.targetLanguage;
    const nextState = await setState({config});
    await broadcastOverlay(nextState);
    if (await hasOffscreenDocument()) {
      await chrome.runtime.sendMessage({
        target: 'offscreen',
        type: 'audio',
        config,
        reconnectLive: Boolean(sourceChanged || targetChanged)
      }).catch(() => {});
    }
    if ((sourceChanged || targetChanged) && subtitlesEnabled(config) && state.captureTabId) {
      const [tabObj, creds] = await Promise.all([
        chrome.tabs.get(state.captureTabId).catch(() => null),
        runCredentials(readCredentials).catch(() => ({keys: {}}))
      ]);
      if (tabObj) {
        void startExactSession(tabObj, config, {
          apiKey: creds?.keys?.apiKey || '',
          groqApiKey: creds?.keys?.groqApiKey || ''
        });
      }
    }
    const audioProcChanged = (prevConfig.audioProcessingEnabled !== false) !== (config.audioProcessingEnabled !== false);
    const sourceModeChanged = prevConfig.sourceSelectionMode !== config.sourceSelectionMode;
    if ((audioProcChanged || sourceModeChanged) && await hasOffscreenDocument()) {
      await chrome.runtime.sendMessage({
        target: 'offscreen',
        type: 'exact-mode-update',
        precisionMode: Boolean(config.exactPrepEnabled),
        audioProcessingEnabled: config.audioProcessingEnabled !== false,
        sourceSelectionMode: config.sourceSelectionMode || 'smart-auto',
        sourceAdvanced: config.sourceAdvanced || null
      }).catch(() => {});
    }
  }).catch(() => {});
});

async function readState() {
  const stored = await chrome.storage.session.get('state');
  return {...defaultState, ...stored.state};
}

async function getState() {
  await stateQueue;
  return readState();
}

function setState(update) {
  return serialize(stateQueue, async () => {
    const current = await readState();
    const state = {...current, ...(typeof update === 'function' ? update(current) : update)};
    await chrome.storage.session.set({state});
    return state;
  }, (next) => { stateQueue = next; });
}

async function hasOffscreenDocument() {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
    documentUrls: [chrome.runtime.getURL(OFFSCREEN_PATH)]
  });
  return contexts.length > 0;
}

async function ensureOffscreenDocument() {
  if (await hasOffscreenDocument()) return;
  await chrome.offscreen.createDocument({
    url: OFFSCREEN_PATH,
    reasons: ['USER_MEDIA'],
    justification: 'Capture and reroute user-selected tab audio for live translation.'
  });
}

async function controlSourceMedia(tabId, action) {
  const [{result} = {}] = await chrome.scripting.executeScript({
    target: {tabId},
    func: async (nextAction) => {
      const media = [...document.querySelectorAll('video,audio')]
        .filter((element) => element.duration > 0 || !element.paused)
        .sort((left, right) => (right.clientWidth * right.clientHeight) - (left.clientWidth * left.clientHeight))[0];
      if (!media) return {ok: false};
      const wasPaused = media.paused;
      if (nextAction === 'pause') media.pause();
      else {
        try { await media.play(); }
        catch (error) { return {ok: false, wasPaused, paused: media.paused, error: error?.name || 'play_failed'}; }
      }
      return {ok: true, wasPaused, paused: media.paused, currentTime: media.currentTime};
    },
    args: [action]
  });
  return result || {ok: false};
}

async function disconnectSourceBridge(tabId) {
  if (!tabId || !chrome.scripting?.executeScript) return;
  try {
    await chrome.scripting.executeScript({
      target: {tabId, allFrames: true},
      func: () => window.__lingoSourceBridge?.disconnect?.()
    });
  } catch {
    try {
      await chrome.scripting.executeScript({
        target: {tabId},
        func: () => window.__lingoSourceBridge?.disconnect?.()
      });
    } catch {}
  }
}

async function bootstrap() {
  const [{settings}, credentials, groqPermissionGranted] = await Promise.all([
    chrome.storage.local.get('settings'),
    runCredentials(readCredentials),
    chrome.permissions.contains({origins: ['https://api.groq.com/*']})
  ]);
  const normalizedSettings = normalizeSettings(settings);
  const groqAudioConsentGranted = normalizedSettings.groqAudioConsentVersion === GROQ_AUDIO_CONSENT_VERSION;
  return {
    languages: LANGUAGES,
    settings: normalizedSettings,
    ...credentialStatus(credentials),
    groq_permission_granted: groqPermissionGranted,
    groq_audio_consent_granted: groqAudioConsentGranted,
    groq_ready: Boolean(credentials.keys.groqApiKey) && groqPermissionGranted && groqAudioConsentGranted
  };
}

async function verifyGroqAccess(apiKey) {
  let response;
  try {
    response = await fetch('https://api.groq.com/openai/v1/models', {
      headers: {Authorization: `Bearer ${apiKey}`}
    });
  } catch (error) {
    throw new Error('groq_connection_failed', {cause: error});
  }
  if (response.ok) return;
  if (response.status === 401) throw new Error('groq_auth_failed');
  if (response.status === 403) throw new Error('groq_access_forbidden');
  if (response.status === 429) throw new Error('groq_quota_exceeded');
  throw new Error('groq_connection_failed');
}

let sessionProbeCache = null;
async function probeExactSource(tabId) {
  const probeFrame = () => {
    const mediaList = [...document.querySelectorAll('video,audio')];
    const media = mediaList.sort((a, b) => {
      const aPlaying = !a.paused && !a.ended ? 1 : 0;
      const bPlaying = !b.paused && !b.ended ? 1 : 0;
      const aScore = (aPlaying ? 10 : 1) * ((a.clientWidth * a.clientHeight) + (Number(a.duration) > 0 ? 1000 : 0));
      const bScore = (bPlaying ? 10 : 1) * ((b.clientWidth * b.clientHeight) + (Number(b.duration) > 0 ? 1000 : 0));
      return bScore - aScore;
    })[0] || null;
    const candidates = [];
    const seen = new Set();
    const frameUrl = location.href;
    const addCandidate = (url, origin) => {
      if (!/^https?:\/\//i.test(url) || seen.has(url)) return;
      const kind = /\.m3u8(\?|#|$)/i.test(url) ? 'hls'
        : /\.mpd(\?|#|$)/i.test(url) ? 'dash'
        : /\.(?:vtt|srt|ttml|dfxp|ass|ssa)(\?|#|$)/i.test(url) ? 'subtitle'
        : /\.(?:m4a|mp3|aac|ogg|oga|opus|wav|flac)(?=$|\?|#)/i.test(url) ? 'audio'
        : /\.(mp4|webm|mov|m4v|flv)(\?|#|$)/i.test(url) ? 'direct' : '';
      if (!kind) return;
      seen.add(url);
      candidates.push({url, kind, origin, referer: frameUrl});
    };
    const mediaSrc = String(media?.currentSrc || media?.src || '');
    addCandidate(mediaSrc, 'media');
    for (const srcEl of media?.querySelectorAll?.('source[src]') || []) {
      addCandidate(String(srcEl.src || ''), 'media');
    }
    const names = performance.getEntriesByType('resource').map((e) => e.name);
    for (const name of [...names].reverse()) addCandidate(name, 'sniffed');
    const bounded = [
      ...candidates.filter((c) => c.kind === 'subtitle').slice(0, 6),
      ...candidates.filter((c) => c.kind === 'hls').slice(0, 6),
      ...candidates.filter((c) => c.kind === 'dash').slice(0, 6),
      ...candidates.filter((c) => c.kind === 'audio').slice(0, 6),
      ...candidates.filter((c) => c.kind === 'direct').slice(0, 6)
    ];
    const playing = Boolean(media && !media.paused && !media.ended);
    const score = media
      ? (playing ? 10 : 1) * ((media.clientWidth * media.clientHeight) + (Number(media.duration) > 0 ? 1000 : 0))
      : 0;
    return {
      url: frameUrl,
      title: document.title || '',
      src: /^https?:\/\//i.test(mediaSrc) ? mediaSrc : (bounded[0]?.url || ''),
      candidates: bounded,
      hasMedia: Boolean(media),
      score,
      currentTime: Number.isFinite(media?.currentTime) ? media.currentTime : 0,
      duration: Number.isFinite(media?.duration) ? media.duration : 0
    };
  };
  try {
    let frames;
    try {
      frames = await chrome.scripting.executeScript({
        target: {tabId, allFrames: true}, func: probeFrame
      });
    } catch {
      frames = await chrome.scripting.executeScript({
        target: {tabId}, func: probeFrame
      });
    }
    const results = (frames || []).filter((f) => f?.result);
    if (!results.length) return null;
    const top = results.find((f) => f.frameId === 0)?.result || results[0].result;
    const bestMedia = [...results]
      .filter((f) => f.result.hasMedia)
      .sort((a, b) => (b.result.score || 0) - (a.result.score || 0)
        || (b.result.duration || 0) - (a.result.duration || 0))[0]?.result || top;
    const seenUrls = new Set();
    const allCandidates = [];
    // Prefer candidates from frames with media first, then other frames.
    const ordered = [
      ...results.filter((f) => f.result.hasMedia),
      ...results.filter((f) => !f.result.hasMedia)
    ];
    for (const frame of ordered) {
      for (const candidate of frame.result.candidates || []) {
        const key = `${candidate.kind}:${candidate.url}`;
        if (seenUrls.has(key)) continue;
        seenUrls.add(key);
        allCandidates.push({...candidate, frameId: frame.frameId ?? 0});
      }
    }
    const mediaFramesCount = results.filter((f) => f.result.hasMedia).length;
    return {
      url: top.url,
      title: top.title || bestMedia.title || '',
      src: bestMedia.src || allCandidates[0]?.url || '',
      candidates: [
        ...allCandidates.filter((c) => c.kind === 'subtitle').slice(0, 6),
        ...allCandidates.filter((c) => c.kind === 'hls').slice(0, 6),
        ...allCandidates.filter((c) => c.kind === 'dash').slice(0, 6),
        ...allCandidates.filter((c) => c.kind === 'audio').slice(0, 6),
        ...allCandidates.filter((c) => c.kind === 'direct').slice(0, 6)
      ],
      currentTime: bestMedia.currentTime || 0,
      duration: bestMedia.duration || 0,
      mediaFramesCount
    };
  } catch {
    return null;
  }
}

async function startExactSession(tab, config, {apiKey, groqApiKey}) {
  try {
    if (!subtitlesEnabled(config) && !config?.exactPrepEnabled) return;
    mseForwardTabId = tab.id;
    await sniffRestoreReady;
    const probed = await probeExactSource(tab.id);
    // DOM probe failed entirely (scripting blocked / no media element):
    // webRequest-sniffed candidates can still drive exact prep.
    const source = probed || {
      url: tab.url || '', title: tab.title || '', src: '', candidates: [],
      currentTime: 0, duration: 0
    };
    // Page-world player configs (JWPlayer/Video.js/hls.js/Dash.js,
    // iframe embeds, fetch-observed manifests): the source list behind
    // blob:/MSE players, including caption tracks the DOM cannot see.
    let player = await collectPlayerConfig(tab.id);
    const stateAfterProbe = await getState();
    if (!stateAfterProbe.active || stateAfterProbe.captureTabId !== tab.id) return;
    let sniffed = sniffStore.list(tab.id);
    const isYouTube = /(?:^|\.)(?:youtube\.com|youtu\.be)$/i.test(
      (() => { try { return new URL(source.url).hostname; } catch { return ''; } })());
    // A YouTube iframe embed on a non-YouTube page still has a timedtext
    // track: hand its embed URL to the YouTube rung (message.url stays
    // the page URL for cache/title/dashboard).
    const youtubeEmbed = !isYouTube
      ? player.embeds.find((embed) => embed.platform === 'youtube') : null;
    let segmentObservations = sniffStore.listSegments(tab.id);
    if (!source.candidates?.length && !player.candidates.length
        && !(player.manifests || []).length
        && !youtubeEmbed && !isYouTube && !sniffed.length
        && !(player.cueTracks || []).length
        && segmentObservations.length < 3) {
      // No source yet: the player may still be initializing or fetching its
      // manifest/audio. Exact prep runs async alongside live captions, so wait
      // briefly for a sniffed or player-probed candidate instead of giving up.
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline
          && !sniffed.length && !player.candidates.length
          && !(player.manifests || []).length && segmentObservations.length < 3) {
        await new Promise((resolve) => setTimeout(resolve, 400));
        const state = await getState();
        if (!state.active || state.captureTabId !== tab.id) return; // stopped meanwhile
        sniffed = sniffStore.list(tab.id);
        player = playerStore.get(tab.id) || player;
        segmentObservations = sniffStore.listSegments(tab.id);
      }
    }
    // One candidate list for the offscreen ladder: DOM-probe candidates
    // merged with network-sniffed ones (subtitle/HLS/DASH/audio/direct),
    // then player-config candidates ranked after the element's own src
    // and before sniffed URLs within each kind.
    source.candidates = mergePlayerCandidates(
      mergeCandidates(source.candidates || [], sniffed, 6), player.candidates, 6);
    source.candidates = enrichExactCandidates(
      tab.id, source.url, source.candidates, player.embeds || []);
    // Manifest-body clone (#10): bodies the page itself fetched
    // (fetch/XHR hook in the probe) ride along on the matching
    // candidate, so offscreen can parse a signed/one-shot manifest
    // without re-fetching it. Manifests with no candidate yet become
    // candidates of their own (origin 'player').
    {
      const manifests = Array.isArray(player.manifests) ? player.manifests : [];
      const byUrl = new Map(manifests.map((m) => [m.url, m]));
      source.candidates = source.candidates.map((candidate) => {
        const manifest = byUrl.get(candidate.url);
        return manifest ? {...candidate, manifestBody: manifest.body} : candidate;
      });
      for (const manifest of manifests) {
        if (!source.candidates.some((c) => c.url === manifest.url)) {
          source.candidates.push({
            url: manifest.url, kind: manifest.kind, origin: 'player',
            manifestBody: manifest.body, referer: source.url
          });
        }
      }
    }
    source.embedUrl = youtubeEmbed?.src || '';
    const rawEmbeds = (player.embeds || [])
      .map((embed) => (typeof embed === 'string' ? embed : embed?.src || ''))
      .filter((u) => /^https?:\/\//i.test(u));
    source.embedUrls = [...new Set([
      ...rawEmbeds,
      ...(source.url && /^https?:\/\//i.test(source.url) ? [source.url] : [])
    ])].slice(0, 10);
    source.imdbId = /tt\d{6,9}/i.exec(String(source.url || ''))?.[0]?.toLowerCase() || '';
    if (!source.src) {
      source.src = source.candidates.find(
        (c) => c.kind === 'hls' || c.kind === 'dash' || c.kind === 'direct')?.url || '';
    }
    // Provider-adapter references (JW/Vimeo/Cloudflare/Brightcove/Mux/Bunny):
    // the page URL, iframe embed srcs, and candidate URLs that name a
    // provider media id. detectProvider is the filter; offscreen
    // resolves each ref in the race (one GET, captions first). Deduped
    // by provider+id and capped — a page full of JW embeds must not
    // fan out into unbounded resolution fetches.
    const providerRefs = [];
    {
      const seenRefs = new Set();
      const refInputs = [
        {url: source.url, referer: source.url},
        ...(player.embeds || []).map((embed) => ({
          url: embed.src, referer: source.url
        })),
        ...source.candidates.map((candidate) => ({
          url: candidate.url, referer: candidate.referer || source.url
        }))
      ];
      for (const input of refInputs) {
        if (providerRefs.length >= 3) break;
        if (!input.url) continue;
        let ref = null;
        try { ref = detectProvider(input.url); } catch { ref = null; }
        if (!ref) continue;
        const key = `${ref.provider}:${ref.id || ref.host || ''}`;
        if (seenRefs.has(key)) continue;
        seenRefs.add(key);
        providerRefs.push({
          url: input.url, provider: ref.provider, referer: input.referer || ''
        });
      }
    }
    const [groqPermissionGranted, nativeReady] = await Promise.all([
      chrome.permissions.contains({origins: ['https://api.groq.com/*']}).catch(() => false),
      chrome.permissions.contains({permissions: ['nativeMessaging']}).catch(() => false)
    ]);
    const groqReady = Boolean(groqApiKey)
      && config.groqAudioConsentVersion === GROQ_AUDIO_CONSENT_VERSION
      && groqPermissionGranted;
    // Fresh session, fresh leases: a previous session's rules (old
    // referer, same host) must not compete with this one's.
    await clearDnrLeases().catch(() => {});
    const stateBeforeExact = await getState();
    if (!stateBeforeExact.active || stateBeforeExact.captureTabId !== tab.id) return;
    activeExactSession = {
      tabId: tab.id,
      url: source.url || tab.url || '',
      startedAt: Date.now(),
      pushedUrls: new Set(source.candidates.map((c) => c.url)),
      lateSent: 0,
      mediaFramesCount: source.mediaFramesCount || 0
    };
    await chrome.runtime.sendMessage({
      target: 'offscreen', type: 'exact-start', tabId: tab.id,
      ...source, title: source.title || tab.title || '',
      signals: player.signals || null,
      pcmFallback: true,
      nativeReady,
      // Harvested textTracks cues, segment observations for template
      // inference, and provider references — the newer race rungs.
      cueTracks: player.cueTracks || [],
      segmentObservations,
      providerRefs,
      precisionMode: Boolean(config?.exactPrepEnabled),
      audioProcessingEnabled: config?.audioProcessingEnabled !== false,
      sourceSelectionMode: config?.sourceSelectionMode || 'smart-auto',
      sourceAdvanced: config?.sourceAdvanced || null,
      sourceLanguage: normalizeSourceLanguage(config.sourceLanguage),
      targetLanguage: config.targetLanguage, apiKey: apiKey || '',
      groqApiKey: groqReady ? groqApiKey : '', groqReady
    });
  } catch { /* exact is best-effort; live session already running */ }
}

async function stopExactSession() {
  mseForwardTabId = null;
  activeExactSession = null;
  lastBridgePlayhead = null;
  sessionProbeCache = null;
  if (lateCandidateTimer) {
    clearTimeout(lateCandidateTimer);
    lateCandidateTimer = null;
  }
  for (const reqId of [...nativePorts.keys()]) releaseNativePort(reqId);
  try {
    if (await hasOffscreenDocument()) {
      await chrome.runtime.sendMessage({target: 'offscreen', type: 'exact-stop'});
    }
  } catch {}
  // No exact fetch may outlive the session; drop every DNR lease rule
  // (rungs also release their own, this clears stragglers).
  await clearDnrLeases().catch(() => {});
}

async function toastTab(tabId, text) {
  if (!tabId) return;
  try {
    await injectOverlay(tabId);
    await chrome.tabs.sendMessage(tabId, {type: 'lingo-toast', text});
  } catch {}
}

async function performStart(config) {
  const current = await getState();
  if (current.active) return current;
  const nextConfig = normalizeSettings(config);
  if (nextConfig.consentVersion !== 1) throw new Error('consent_required');
  const {keys: {apiKey, groqApiKey}} = await runCredentials(readCredentials);
  // Never block or delay Live Start on Groq readiness, Groq key, <all_urls> host access,
  // or background exact prep. Check saved Vault tracks first so offline / cached replay works
  // even when no API key is present or the browser is offline.
  await ensureOffscreenDocument();
  const [tab] = await chrome.tabs.query({active: true, currentWindow: true});
  if (!tab?.id) throw new Error('active_tab_missing');
  const offlineHit = await chrome.runtime.sendMessage({
    target: 'offscreen',
    type: 'offline-cache-lookup',
    url: tab.url || '',
    title: tab.title || '',
    sourceLanguage: nextConfig.sourceLanguage,
    targetLanguage: nextConfig.targetLanguage
  }).catch(() => null);
  const canOfflineFallback = Boolean(offlineHit?.found);
  const isOfflineEnv = globalThis.navigator?.onLine === false;
  const audioDisabled = nextConfig.audioProcessingEnabled === false;
  const offlinePlayback = Boolean(canOfflineFallback && (!apiKey || isOfflineEnv));
  if (!apiKey && !offlinePlayback) throw new Error('api_key_missing');
  const access = await inspectHostAccess(tab.url || '').catch(() => ({hostAccessStatus: 'unknown'}));
  if (shouldInjectOverlay(nextConfig)) {
    await injectOverlay(tab.id).catch(() => {});
  }
  const streamId = (offlinePlayback || audioDisabled)
    ? ''
    : await chrome.tabCapture.getMediaStreamId({targetTabId: tab.id});
  // Best-effort source bridge injection: a page/domain with revoked host access
  // must still start live captions / cached playback without blocking.
  try {
    await chrome.scripting.executeScript({target: {tabId: tab.id, allFrames: true}, files: ['source-bridge.js']});
  } catch {
    try {
      await chrome.scripting.executeScript({target: {tabId: tab.id}, files: ['source-bridge.js']});
    } catch {}
  }
  await setState({
    active: true,
    status: offlinePlayback ? 'offline-cached' : (audioDisabled ? 'connected' : 'connecting'),
    error: '',
    sourceText: '',
    translatedText: '',
    sourceLanguage: '',
    recordingReady: false,
    completionReason: '',
    hostAccessStatus: access.hostAccessStatus || 'unknown',
    captureTabId: tab.id,
    sourceTitle: tab.title || '',
    config: nextConfig
  });
  await broadcastOverlay(await getState());
  let response;
  try {
    response = await chrome.runtime.sendMessage({
      target: 'offscreen', type: 'start', streamId, config: nextConfig,
      apiKey: apiKey || '', groqApiKey: groqApiKey || '',
      tabId: tab.id, url: tab.url || '', title: tab.title || '',
      offlinePlayback,
      offlineHit: offlinePlayback ? offlineHit : null
    });
  } catch (error) {
    response = {ok: false, error: error.message || 'capture_failed'};
  }
  if (!response?.ok) {
    if (await hasOffscreenDocument()) await chrome.offscreen.closeDocument();
    const failed = await setState({active: false, status: 'error', error: response?.error || 'capture_failed'});
    await broadcastOverlay(failed);
    await setState({captureTabId: null, config: null});
    throw new Error(response?.error || 'capture_failed');
  }
  // Subtitle / Vault discovery & Precision prep run asynchronously alongside playback
  // (skipped when replaying strictly offline with no network).
  if (!offlinePlayback) {
    void startExactSession(tab, nextConfig, {apiKey: apiKey || '', groqApiKey: groqApiKey || ''});
  }
  return getState();
}

async function cleanupFailedStart(error) {
  const current = await getState();
  await disconnectSourceBridge(current.captureTabId);
  await disconnectPlayerProbe(current.captureTabId);
  if (await hasOffscreenDocument()) {
    await chrome.offscreen.closeDocument().catch(() => {});
  }
  const failed = await setState({
    active: false,
    status: 'error',
    error: error.message || 'capture_failed',
    captureTabId: null,
    config: null
  });
  await broadcastOverlay({...current, ...failed, active: false});
}

function start(config) {
  return runLifecycle(async () => {
    try {
      return await performStart(config);
    } catch (error) {
      await cleanupFailedStart(error);
      throw error;
    }
  });
}

async function performStop(completionReason = 'manual') {
  const current = await getState();
  sessionProbeCache = null;
  if (!current.active && !await hasOffscreenDocument()) return current;
  await setState({status: 'finalizing', completionReason});
  await stopExactSession();
  await disconnectSourceBridge(current.captureTabId);
  await disconnectPlayerProbe(current.captureTabId);
  let failure = null;
  if (await hasOffscreenDocument()) {
    try {
      const response = await chrome.runtime.sendMessage({target: 'offscreen', type: 'stop'});
      if (!response?.ok) failure = new Error(response?.error || 'stop_failed');
    } catch (error) {
      failure = error;
    }
    try {
      await chrome.offscreen.closeDocument();
    } catch (error) {
      failure ||= error;
    }
  }
  await setState({
    active: false,
    status: failure ? 'error' : 'idle',
    error: failure ? failure.message || 'stop_failed' : ''
  });
  await broadcastOverlay({...current, active: false});
  const stopped = await setState({captureTabId: null, config: null});
  if (failure) throw failure;
  return stopped;
}

function stop(completionReason = 'manual') {
  return runLifecycle(() => performStop(completionReason));
}

chrome.runtime.onInstalled.addListener(async (details) => {
  await credentialAccessReady;
  await chrome.storage.session.set({state: defaultState});
  const {settings} = await chrome.storage.local.get('settings');
  if (!settings) await chrome.storage.local.set({settings: normalizeSettings(DEFAULT_SETTINGS)});
  else await chrome.storage.local.set({settings: normalizeSettings(settings)});
  await syncEarlyScripts();
  await updates.onInstalled(details).catch(() => {});
});

// Chrome downloads updates by itself; surface a ready one so the user can apply it
// at a moment that does not interrupt a session.
chrome.runtime.onUpdateAvailable?.addListener((details) => { updates.onUpdateAvailable(details).catch(() => {}); });
chrome.runtime.onStartup?.addListener(() => {
  void syncEarlyScripts();
  updates.paintBadge().catch(() => {});
});

async function updateBlocker() {
  if ((await getState()).active) return 'update_blocked_active';
  return '';
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.target === 'offscreen') return false;
  (async () => {
    if (['set-key', 'set-groq-key', 'clear-key', 'clear-groq-key', 'set-key-persistence'].includes(message.type) &&
        !sender.url?.startsWith(chrome.runtime.getURL(''))) {
      throw new Error('credential_access_denied');
    }
    if (['apply-update', 'dismiss-update'].includes(message.type) && !sender.url?.startsWith(chrome.runtime.getURL(''))) {
      throw new Error('update_access_denied');
    }
    if (message.target === 'background') {
      if (message.type === 'bridge-state') {
        // Each transcript update gets a sequence number so the overlay can tell a
        // repeated sentence from a re-broadcast of the one already on screen.
        const state = await setState((current) => ({
          ...message.update,
          ...('sourceText' in message.update ? {sourceSeq: (current.sourceSeq || 0) + 1} : {}),
          ...('translatedText' in message.update ? {translatedSeq: (current.translatedSeq || 0) + 1} : {})
        }));
        await broadcastOverlay(state);
      }
      else if (message.type === 'exact-autosync') {
        if (!sender.url?.startsWith(chrome.runtime.getURL(''))) throw new Error('exact_relay_denied');
        const state = await getState();
        if (state.active && message.tabId === state.captureTabId) {
          const drift = Number(message.driftSec ?? message.offsetSec) || 0;
          await chrome.tabs.sendMessage(state.captureTabId, {
            type: 'lingo-exact-autosync',
            driftSec: drift,
            offsetSec: drift
          }).catch(() => {});
        }
      }
      else if (message.type === 'exact-cues' || message.type === 'exact-pill') {
        // Offscreen -> content overlay relay (extension pages only).
        if (!sender.url?.startsWith(chrome.runtime.getURL(''))) {
          throw new Error('exact_relay_denied');
        }
        const state = await getState();
        if (state.active && message.tabId === state.captureTabId) {
          const relay = {
            type: message.type === 'exact-cues' ? 'lingo-exact-cues' : 'lingo-exact-pill',
            cues: message.cues || [],
            phase: message.phase || '',
            frontier: message.frontier || 0,
            coverageStart: message.coverageStart || 0,
            duration: message.duration || 0,
            complete: Boolean(message.complete),
            source: message.source || '',
            autoSyncActive: Boolean(message.autoSyncActive),
            timingLocked: Boolean(message.timingLocked),
            provenance: message.provenance || ''
          };
          if (Array.isArray(message.coveredRanges)) relay.coveredRanges = message.coveredRanges;
          if (Array.isArray(message.replaceRange)) relay.replaceRange = message.replaceRange;
          if (Number.isFinite(Number(message.etaSeconds))) relay.etaSeconds = Number(message.etaSeconds);
          await chrome.tabs.sendMessage(state.captureTabId, relay).catch(() => {});
        }
      }
      else if (message.type === 'exact-origin-permission') {
        if (!sender.url?.startsWith(chrome.runtime.getURL(''))) {
          throw new Error('permission_check_denied');
        }
        const originPattern = String(message.originPattern || '');
        const granted = originPattern
          ? await chrome.permissions.contains({origins: [originPattern]}).catch(() => false)
          : false;
        sendResponse({ok: true, granted});
        return;
      }
      else if (message.type === 'dnr-lease-acquire' || message.type === 'dnr-lease-release') {
        // DNR Referer/Origin lease for exact fetches (extension pages
        // only — a web page must never mint header-rewrite rules).
        if (!sender.url?.startsWith(chrome.runtime.getURL(''))) {
          throw new Error('dnr_lease_denied');
        }
        if (message.type === 'dnr-lease-acquire') {
          sendResponse({ok: true, ...await acquireDnrLease(message)});
        } else {
          sendResponse({ok: true, released: await releaseDnrLease(message.leaseId)});
        }
        return;
      }
      else if (message.type === 'native-ytdlp-extract') {
        if (!sender.url?.startsWith(chrome.runtime.getURL('offscreen.html'))) {
          throw new Error('native_access_denied');
        }
        const permitted = await chrome.permissions
          .contains({permissions: ['nativeMessaging']}).catch(() => false);
        if (!permitted || !chrome.runtime?.connectNative) {
          sendResponse({ok: false, error: 'native_not_configured'});
          return;
        }
        const reqId = String(message.reqId || Date.now());
        releaseNativePort(reqId);
        let port;
        try {
          port = chrome.runtime.connectNative('com.lingo.exact_helper');
        } catch (err) {
          sendResponse({ok: false, error: 'native_host_missing', detail: err?.message || ''});
          return;
        }
        nativePorts.set(reqId, port);
        port.onMessage.addListener((msg) => {
          chrome.runtime.sendMessage({
            target: 'offscreen', type: 'exact-native-event', reqId, event: msg
          }).catch(() => {});
          if (msg?.type === 'done' || msg?.type === 'error' || msg?.type === 'pong') {
            releaseNativePort(reqId);
          }
        });
        port.onDisconnect.addListener(() => {
          const lastErr = chrome.runtime.lastError?.message || '';
          const wasOpen = nativePorts.has(reqId);
          nativePorts.delete(reqId);
          if (wasOpen) {
            chrome.runtime.sendMessage({
              target: 'offscreen', type: 'exact-native-event', reqId,
              event: {
                type: 'error',
                code: /not found|not installed|specified native messaging host/i.test(lastErr)
                  ? 'native_host_missing' : 'native_unavailable',
                detail: lastErr
              }
            }).catch(() => {});
          }
        });
        try {
          port.postMessage({
            action: 'extract',
            url: message.url,
            urls: Array.isArray(message.urls) ? message.urls.slice(0, 5) : undefined,
            referer: message.referer || '',
            startTimeSec: Number(message.startTimeSec) || 0
          });
          sendResponse({ok: true, reqId});
        } catch (err) {
          releaseNativePort(reqId);
          sendResponse({ok: false, error: 'native_unavailable', detail: err?.message || ''});
        }
        return;
      }
      else if (message.type === 'native-ytdlp-abort') {
        if (!sender.url?.startsWith(chrome.runtime.getURL('offscreen.html'))) {
          throw new Error('native_access_denied');
        }
        releaseNativePort(String(message.reqId || ''));
        sendResponse({ok: true});
        return;
      }
      else if (message.type === 'native-ytdlp-test') {
        if (!sender.url?.startsWith(chrome.runtime.getURL(''))) {
          throw new Error('native_access_denied');
        }
        const permitted = await chrome.permissions
          .contains({permissions: ['nativeMessaging']}).catch(() => false);
        if (!permitted || !chrome.runtime?.connectNative) {
          sendResponse({ok: false, error: 'native_not_configured'});
          return;
        }
        const reply = await new Promise((resolve) => {
          let settled = false;
          let port;
          const finish = (val) => {
            if (settled) return;
            settled = true;
            try { port?.disconnect(); } catch {}
            resolve(val);
          };
          const timer = setTimeout(() => finish({ok: false, error: 'native_timeout'}), 4000);
          try {
            port = chrome.runtime.connectNative('com.lingo.exact_helper');
          } catch (err) {
            clearTimeout(timer);
            finish({ok: false, error: 'native_host_missing', detail: err?.message || ''});
            return;
          }
          port.onMessage.addListener((msg) => {
            clearTimeout(timer);
            finish({ok: true, ...msg});
          });
          port.onDisconnect.addListener(() => {
            clearTimeout(timer);
            finish({ok: false, error: 'native_host_missing', detail: chrome.runtime.lastError?.message || ''});
          });
          try { port.postMessage({action: 'ping'}); } catch { clearTimeout(timer); finish({ok: false, error: 'native_unavailable'}); }
        });
        sendResponse(reply);
        return;
      }
      else if (message.type === 'page-fetch') {
        if (!sender.url?.startsWith(chrome.runtime.getURL('offscreen.html'))) {
          throw new Error('page_fetch_denied');
        }
        let targetUrl;
        try { targetUrl = new URL(String(message.url || '')); } catch { targetUrl = null; }
        if (!targetUrl || (targetUrl.protocol !== 'http:' && targetUrl.protocol !== 'https:')
            || DNR_LEASE_EXCLUDED_HOSTS.has(targetUrl.hostname.toLowerCase())) {
          sendResponse({ok: false, status: 0, error: 'page_fetch_invalid_url'});
          return;
        }
        const state = await getState();
        const tabId = Number.isInteger(message.tabId) ? message.tabId : state.captureTabId;
        if (!tabId) {
          sendResponse({ok: false, status: 0, error: 'active_tab_missing'});
          return;
        }
        const payload = {
          type: 'lingo-page-fetch',
          url: targetUrl.href,
          targetFrameUrl: String(message.frameUrl || ''),
          range: String(message.range || ''),
          allowAnyOrigin: false
        };
        let result = null;
        if (Number.isInteger(message.frameId) && message.frameId >= 0) {
          result = await chrome.tabs.sendMessage(tabId, payload, {frameId: message.frameId}).catch(() => null);
        }
        if (!result) {
          result = await chrome.tabs.sendMessage(tabId, payload).catch(() => null);
        }
        if (!result) {
          const allowedOrigins = new Set();
          try { if (message.frameUrl) allowedOrigins.add(new URL(String(message.frameUrl)).origin); } catch {}
          try { if (activeExactSession?.url) allowedOrigins.add(new URL(activeExactSession.url).origin); } catch {}
          for (const item of sniffStore.list(tabId, 48)) {
            try { allowedOrigins.add(new URL(item.url).origin); } catch {}
          }
          const initiators = sniffInitiators.get(tabId);
          if (initiators) {
            for (const orig of initiators.values()) allowedOrigins.add(orig);
          }
          for (const item of playerStore.get(tabId)?.candidates || []) {
            try { allowedOrigins.add(new URL(item.url).origin); } catch {}
          }
          if (allowedOrigins.has(targetUrl.origin)) {
            result = await chrome.tabs.sendMessage(tabId, {
              ...payload,
              targetFrameUrl: '',
              allowAnyOrigin: true
            }, {frameId: 0}).catch((err) => ({ok: false, status: 0, error: err?.message || 'page_fetch_failed'}));
          }
        }
        sendResponse(result || {ok: false, status: 0, error: 'page_fetch_failed'});
        return;
      }
      else if (message.type === 'download') {
        // Only our own extension pages may trigger a download, and only of
        // blob URLs they created (recordings/subtitles) — never arbitrary URLs.
        const extOrigin = new URL(chrome.runtime.getURL('')).origin;
        if (!sender.url?.startsWith(chrome.runtime.getURL('')) ||
            typeof message.url !== 'string' || !message.url.startsWith(`blob:${extOrigin}/`)) {
          throw new Error('download_access_denied');
        }
        const id = await chrome.downloads.download({url: message.url, filename: message.filename, saveAs: false});
        sendResponse({ok: true, id});
        return;
      }
      sendResponse({ok: true});
      return;
    }
    if (message.type === 'lingo-exact-pill-click') {
      // Pill click = export the exact SRT. Check manual library mode first, then offscreen.
      const manualEntry = sender.tab?.id ? await getManualPlaybackForTab(sender.tab.id) : null;
      if (manualEntry && sender.tab?.id) {
        await chrome.tabs.sendMessage(sender.tab.id, {type: 'lingo-library-export-srt'}).catch(() => {});
        sendResponse({ok: true});
        return;
      }
      const state = await getState();
      if (sender.tab?.id !== state.captureTabId || !state.active
          || !await hasOffscreenDocument()) {
        sendResponse({ok: false, error: 'exact_unavailable'});
        return;
      }
      const result = await chrome.runtime.sendMessage({
        target: 'offscreen', type: 'exact-export-srt', tabId: state.captureTabId
      }).catch((error) => ({ok: false, error: error.message}));
      if (result?.ok && result.srt) {
        await chrome.tabs.sendMessage(state.captureTabId, {
          type: 'lingo-exact-srt', srt: result.srt, filename: result.filename
        }).catch(() => {});
      } else {
        await toastTab(state.captureTabId, 'Precision captions are not ready to export yet.');
      }
      sendResponse({ok: Boolean(result?.ok)});
    }
    else if (message.type === 'exact-refresh') {
      // Signed-URL refresh (offscreen only): a rung got 401/403 on a
      // candidate URL. Re-probe the tab (DOM + player + sniff store)
      // and return a fresh candidate of the same kind — same host and
      // path preferred (only the signature changed), else any new URL
      // of that kind. URLs go only to the offscreen document.
      if (!sender.url?.startsWith(chrome.runtime.getURL('offscreen.html'))) {
        throw new Error('exact_refresh_denied');
      }
      const tabId = Number.isInteger(message.tabId) ? message.tabId : null;
      const kind = String(message.kind || '');
      const staleUrl = String(message.url || '');
      let fresh = null;
      if (tabId && kind) {
        const [probed, player] = await Promise.all([
          probeExactSource(tabId).catch(() => null),
          collectPlayerConfig(tabId).catch(() => null)
        ]);
        const manifests = Array.isArray(player?.manifests) ? player.manifests : [];
        const byManifestUrl = new Map(manifests.map((m) => [m.url, m]));
        const allPool = [
          ...(probed?.candidates || []),
          ...(player?.candidates || []),
          ...sniffStore.list(tabId)
        ].filter((c) => c && c.kind === kind && c.url);
        const diffPool = allPool.filter((c) => c.url !== staleUrl);
        let stale = null;
        try { stale = new URL(staleUrl); } catch {}
        fresh = diffPool.find((c) => {
          try {
            const u = new URL(c.url);
            return stale && u.host === stale.host && u.pathname === stale.pathname;
          } catch { return false; }
        }) || diffPool.find((c) => {
          try { return stale && new URL(c.url).host === stale.host; }
          catch { return false; }
        }) || diffPool[0] || null;
        if (!fresh) {
          const sameUrlManifest = byManifestUrl.get(staleUrl);
          const sameUrlCandidate = allPool.find((c) => c.url === staleUrl);
          if (sameUrlManifest?.body && sameUrlManifest.body !== message.staleManifestBody) {
            fresh = {...(sameUrlCandidate || {url: staleUrl, kind, origin: 'player'}), manifestBody: sameUrlManifest.body};
          }
        }
        if (fresh && !fresh.manifestBody) {
          const manifest = byManifestUrl.get(fresh.url);
          if (manifest?.body) fresh = {...fresh, manifestBody: manifest.body};
        }
      }
      sendResponse({ok: Boolean(fresh), candidate: fresh});
    }
    else if (message.type === 'mse-audio-segment'
        || message.type === 'mse-audio-status') {
      // Relayed by player-probe-bridge.js from mse-capture.js (MAIN
      // world). Untrusted page data: only the exact-prep tab's bridge
      // may feed the offscreen assembler, which re-validates the bytes
      // (audio-only/DRM gates) before anything is transcribed. The
      // bridge already shape-checks and byte-budgets segments.
      if (sender.tab?.id && sender.tab.id === mseForwardTabId) {
        await chrome.runtime.sendMessage({
          target: 'offscreen',
          type: message.type === 'mse-audio-segment'
            ? 'exact-mse-segment' : 'exact-mse-status',
          tabId: sender.tab.id,
          payload: message.payload
        }).catch(() => {});
      }
      sendResponse({ok: true});
    }
    else if (message.type === 'player-config') {
      // Relayed by player-probe-bridge.js from the MAIN-world probe.
      // Untrusted page data: normalizePlayerPayload caps/validates/
      // classifies before anything is stored or reaches the ladder.
      // Only tabs we injected into have a bridge; sender.tab is required
      // so extension pages cannot inject candidates.
      if (sender.tab?.id) {
        const normalized = normalizePlayerPayload(message.payload, {
          pageUrl: sender.url || ''
        });
        if (normalized && playerStore.record(sender.tab.id, sender.frameId || 0, normalized)) {
          notifyPlayerWaiters(sender.tab.id);
          scheduleLateCandidates(sender.tab.id);
        }
      }
      sendResponse({ok: true});
    }
    else if (message.type === 'sniffed-media') {
      // Sniffed candidates for a tab (extension pages only; URLs can be
      // signed, so never answer content scripts / web pages).
      if (!sender.url?.startsWith(chrome.runtime.getURL(''))) {
        throw new Error('sniffed_access_denied');
      }
      await sniffRestoreReady;
      const state = await getState();
      const tabId = Number.isInteger(message.tabId) ? message.tabId : state.captureTabId;
      sendResponse({ok: true, tabId, sniffed: tabId ? sniffStore.list(tabId, 24) : []});
    }
    else if (message.type === 'session-status') {
      // Session dashboard (extension pages only): live state + exact prep
      // snapshot from offscreen + fresh playhead probe for honest lead.
      if (!sender.url?.startsWith(chrome.runtime.getURL(''))) {
        throw new Error('session_access_denied');
      }
      const state = await getState();
      let exact = null;
      if (await hasOffscreenDocument()) {
        const result = await chrome.runtime.sendMessage({
          target: 'offscreen', type: 'exact-status'
        }).catch(() => null);
        exact = result?.exact || null;
      }
      let playhead = null;
      if (state.active && state.captureTabId) {
        // Dashboard polls ~1.5s; probe the tab at most every 3s.
        const now = Date.now();
        if (!sessionProbeCache || sessionProbeCache.tabId !== state.captureTabId
            || now - sessionProbeCache.at > 3000) {
          sessionProbeCache = {tabId: state.captureTabId, at: now,
            probe: await probeExactSource(state.captureTabId).catch(() => null)};
        }
        const probe = sessionProbeCache.probe;
        const bridge = lastBridgePlayhead?.tabId === state.captureTabId ? lastBridgePlayhead : null;
        if (probe || bridge) {
          const useBridge = Boolean(bridge && (!probe?.duration && !probe?.currentTime));
          playhead = {
            currentTime: useBridge ? bridge.currentTime : (probe?.currentTime || 0),
            duration: (probe?.duration || 0) || (bridge?.duration || 0),
            title: probe?.title || state.sourceTitle || '',
            url: probe?.url || ''
          };
        }
      }
      if (exact && playhead) {
        exact.playhead = playhead.currentTime;
        exact.leadSeconds = Math.max(0, (exact.frontier || 0) - playhead.currentTime);
        if (!exact.duration && playhead.duration) exact.duration = playhead.duration;
        if (!exact.title && playhead.title) exact.title = playhead.title;
        if (!exact.url && playhead.url) exact.url = playhead.url;
      }
      const tabIdForDiag = state.captureTabId;
      const sniffedList = tabIdForDiag ? sniffStore.list(tabIdForDiag, 24) : [];
      const playerSnap = tabIdForDiag ? playerStore.get(tabIdForDiag) : null;
      const activeTabObj = tabIdForDiag ? await chrome.tabs.get(tabIdForDiag).catch(() => null) : null;
      const [access, groqPermissionGranted, nativeReady, creds, storedCfg] = await Promise.all([
        inspectHostAccess(activeTabObj?.url || playhead?.url || '').catch(() => ({
          allGranted: false, siteGranted: false, hostAccessStatus: state.hostAccessStatus || 'unknown'
        })),
        chrome.permissions.contains({origins: ['https://api.groq.com/*']}).catch(() => false),
        chrome.permissions.contains({permissions: ['nativeMessaging']}).catch(() => false),
        runCredentials(readCredentials).catch(() => ({keys: {}})),
        chrome.storage.local.get('settings').catch(() => ({}))
      ]);
      const hostPermission = access.allGranted;
      const curCfg = normalizeSettings(storedCfg?.settings || state.config);
      const hasGroqKey = Boolean(creds?.keys?.groqApiKey);
      const hasGroqConsent = curCfg.groqAudioConsentVersion === GROQ_AUDIO_CONSENT_VERSION;
      const diagnostics = {
        hostPermission,
        siteHostPermission: access.siteGranted,
        hostAccessStatus: access.hostAccessStatus,
        groqPermissionGranted,
        hasGroqConsent,
        groqReady: hasGroqKey && hasGroqConsent && groqPermissionGranted,
        exactPrepEnabled: Boolean(curCfg.exactPrepEnabled),
        audioProcessingEnabled: curCfg.audioProcessingEnabled !== false,
        sourceSelectionMode: curCfg.sourceSelectionMode || 'smart-auto',
        nativeReady,
        hasGeminiKey: Boolean(creds?.keys?.apiKey),
        hasGroqKey,
        sniffedTotal: sniffedList.length,
        sniffedHls: sniffedList.filter((c) => c.kind === 'hls').length,
        sniffedDash: sniffedList.filter((c) => c.kind === 'dash').length,
        sniffedAudio: sniffedList.filter((c) => c.kind === 'audio').length,
        playerFrames: playerSnap ? (playerStore.tabs.get(tabIdForDiag)?.frames?.size || 0) : 0,
        tabMediaFrames: (sessionProbeCache?.probe?.mediaFramesCount ?? activeExactSession?.mediaFramesCount) || 0,
        lateCandidatesSent: activeExactSession?.lateSent || 0
      };
      sendResponse({ok: true, live: {
        active: Boolean(state.active), status: state.status || 'idle',
        error: state.error || '', sourceTitle: state.sourceTitle || '',
        sourceLanguage: state.sourceLanguage || '',
        targetLanguage: state.config?.targetLanguage || '',
        hostAccessStatus: access.hostAccessStatus,
        exactPrepEnabled: Boolean(curCfg.exactPrepEnabled)
      }, exact, playhead, diagnostics});
    }
    else if (message.type === 'toggle-exact-prep') {
      if (!sender.url?.startsWith(chrome.runtime.getURL(''))) {
        throw new Error('exact_toggle_denied');
      }
      const enabled = Boolean(message.enabled);
      const [state, storedCfg, creds] = await Promise.all([
        getState(),
        chrome.storage.local.get('settings').catch(() => ({})),
        runCredentials(readCredentials).catch(() => ({keys: {}}))
      ]);
      const nextCfg = normalizeSettings({...(storedCfg?.settings || state.config || {}), exactPrepEnabled: enabled});
      await chrome.storage.local.set({settings: nextCfg});
      if (state.config) await setState({config: {...state.config, exactPrepEnabled: enabled}});
      if (state.active && state.captureTabId) {
        let hasExactRunning = false;
        if (await hasOffscreenDocument()) {
          const upd = await chrome.runtime.sendMessage({
            target: 'offscreen',
            type: 'exact-mode-update',
            precisionMode: enabled,
            audioProcessingEnabled: nextCfg.audioProcessingEnabled !== false,
            sourceSelectionMode: nextCfg.sourceSelectionMode || 'smart-auto',
            sourceAdvanced: nextCfg.sourceAdvanced || null
          }).catch(() => null);
          hasExactRunning = Boolean(upd?.hasSession);
        }
        if (enabled && !hasExactRunning) {
          const tabObj = await chrome.tabs.get(state.captureTabId).catch(() => null);
          if (tabObj) {
            void startExactSession(tabObj, nextCfg, {
              apiKey: creds?.keys?.apiKey || '',
              groqApiKey: creds?.keys?.groqApiKey || ''
            });
          }
        }
        if (!enabled && !hasExactRunning) {
          await chrome.tabs.sendMessage(state.captureTabId, {
            type: 'lingo-exact-pill',
            phase: 'live-only',
            autoSyncActive: Boolean(nextCfg.captionStyle?.autoSync)
          }).catch(() => {});
        }
      }
      sendResponse({ok: true, exactPrepEnabled: enabled, started: Boolean(enabled && state.active)});
      return;
    }
    else if (message.type === 'set-audio-processing') {
      if (!sender.url?.startsWith(chrome.runtime.getURL(''))) {
        throw new Error('audio_processing_denied');
      }
      const enabled = message.enabled !== false;
      const [state, storedCfg] = await Promise.all([
        getState(),
        chrome.storage.local.get('settings').catch(() => ({}))
      ]);
      const nextCfg = normalizeSettings({...(storedCfg?.settings || state.config || {}), audioProcessingEnabled: enabled});
      await applySettingsLive(nextCfg);
      if (state.active && await hasOffscreenDocument()) {
        await chrome.runtime.sendMessage({
          target: 'offscreen',
          type: 'exact-audio-processing',
          enabled,
          config: nextCfg
        }).catch(() => {});
      }
      sendResponse({ok: true, audioProcessingEnabled: enabled});
      return;
    }
    else if (message.type === 'preview-voice') {
      if (!sender.url?.startsWith(chrome.runtime.getURL(''))) {
        throw new Error('voice_preview_denied');
      }
      const creds = await runCredentials(readCredentials).catch(() => ({keys: {}}));
      const model = String(message.voiceModel || 'gemini-2.5-flash-preview-tts');
      const voice = String(message.voiceName || 'Sulafat');
      const sampleScript = String(message.sampleText ||
        `Hello! I'm ${voice} on CaptionFlow. When you watch anime, movies, interviews, or online courses, I deliver clear translated dialogue right on time so you never miss a moment. You can switch voices anytime right here to find the tone you enjoy most.`
      ).slice(0, 340);
      const apiKey = creds?.keys?.apiKey || '';
      const groqKey = creds?.keys?.groqApiKey || '';
      const orphEn = new Set(['hannah', 'diana', 'autumn', 'daniel', 'austin', 'troy']);
      const orphAr = new Set(['noura', 'lulwa', 'aisha', 'fahad', 'sultan']);
      const lowerVoice = voice.toLowerCase();
      const wantsOrpheus = model === GROQ_VOICE_MODEL || orphEn.has(lowerVoice) || orphAr.has(lowerVoice);
      if (wantsOrpheus && groqKey) {
        const isAr = orphAr.has(lowerVoice);
        const orphModel = isAr ? 'canopylabs/orpheus-arabic-saudi' : 'canopylabs/orpheus-v1-english';
        const chosen = (isAr ? orphAr : orphEn).has(lowerVoice) ? lowerVoice : 'hannah';
        const partsText = isAr
          ? ['مرحبا! أنا صوتك المساعد على CaptionFlow لترجمة الفيديوهات بشكل طبيعي وواضح.', 'يمكنك التبديل بين الأصوات في أي وقت لاختيار النبرة التي تفضلها أثناء المشاهدة.']
          : [
              `Hello! I'm ${voice} on CaptionFlow. When you watch anime, movies, or podcasts, I read translated lines cleanly and naturally.`,
              `Switch between voices anytime right from this menu to pick the warm storytelling tone that fits your video best.`
            ];
        const fetched = await Promise.all(partsText.map(async (part) => {
          const res = await fetch('https://api.groq.com/openai/v1/audio/speech', {
            method: 'POST',
            headers: {Authorization: `Bearer ${groqKey}`, 'Content-Type': 'application/json'},
            body: JSON.stringify({model: orphModel, voice: chosen, input: part.slice(0, 190), response_format: 'wav'})
          });
          if (!res.ok) throw new Error(`groq_tts_${res.status}`);
          return pcm24kFromWav(new Uint8Array(await res.arrayBuffer()));
        })).catch((err) => err);
        if (Array.isArray(fetched)) {
          const total = fetched.reduce((n, b) => n + b.byteLength, 0);
          const merged = new Uint8Array(total);
          let off = 0;
          for (const b of fetched) { merged.set(b, off); off += b.byteLength; }
          if (merged.byteLength > 0) {
            sendResponse({ok: true, pcmBase64: bytesToBase64(merged), sampleRate: 24000, engine: orphModel});
            return;
          }
        }
        if (model === GROQ_VOICE_MODEL && !apiKey) {
          throw fetched instanceof Error ? fetched : new Error('groq_tts_failed');
        }
      } else if (model === GROQ_VOICE_MODEL && !apiKey) {
        throw new Error('groq_key_missing');
      }
      if (!apiKey) throw new Error('api_key_missing');
      // Use production Gemini 2.5 Flash TTS directly to avoid 404 retry latency on experimental 3.8 ids.
      const geminiModel = model === 'gemini-2.5-pro-preview-tts' ? 'gemini-2.5-pro-preview-tts' : 'gemini-2.5-flash-preview-tts';
      const geminiVoice = ORPHEUS_TO_GEMINI_VOICE[voice] || ORPHEUS_TO_GEMINI_VOICE[lowerVoice] || voice || 'Sulafat';
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(geminiModel)}:generateContent`,
        {
          method: 'POST',
          headers: {'Content-Type': 'application/json', 'x-goog-api-key': apiKey},
          body: JSON.stringify(speechRequest(sampleScript, geminiVoice))
        }
      );
      if (!res.ok) throw new Error(`gemini_tts_${res.status}`);
      const json = await res.json();
      const parts = [];
      for (const c of json?.candidates || []) {
        for (const p of c.content?.parts || []) {
          const inline = p.inlineData || p.inline_data;
          if (inline?.data) parts.push(pcm24kFromWav(base64ToBytes(inline.data)));
        }
      }
      const total = parts.reduce((n, b) => n + b.byteLength, 0);
      const merged = new Uint8Array(total);
      let off = 0;
      for (const p of parts) { merged.set(p, off); off += p.byteLength; }
      if (!merged.byteLength) throw new Error('empty_audio');
      sendResponse({ok: true, pcmBase64: bytesToBase64(merged), sampleRate: 24000, engine: geminiModel});
      return;
    }
    else if (message.type === 'retry-exact') {
      if (!sender.url?.startsWith(chrome.runtime.getURL(''))) {
        throw new Error('retry_access_denied');
      }
      const [state, storedCfg, creds] = await Promise.all([
        getState(),
        chrome.storage.local.get('settings').catch(() => ({})),
        runCredentials(readCredentials).catch(() => ({keys: {}}))
      ]);
      const cfg = normalizeSettings({...(storedCfg?.settings || state.config), exactPrepEnabled: true});
      await chrome.storage.local.set({settings: cfg});
      if (state.config) await setState({config: {...state.config, exactPrepEnabled: true}});
      if (state.active && state.captureTabId) {
        const tabObj = await chrome.tabs.get(state.captureTabId).catch(() => null);
        if (tabObj) {
          void startExactSession(tabObj, cfg, {
            apiKey: creds?.keys?.apiKey || '',
            groqApiKey: creds?.keys?.groqApiKey || ''
          });
          sendResponse({ok: true, restarted: true});
          return;
        }
      }
      sendResponse({ok: true, restarted: false});
    }
    else if (message.type === 'caption-style') sendResponse({ok: true, data: await patchCaptionStyle(message.patch)});
    else if (message.type === 'caption-toggle') sendResponse({ok: true, data: await toggleTranslatedSubtitles()});
    else if (message.type === 'state') sendResponse({ok: true, state: await getState()});
    else if (message.type === 'bootstrap') sendResponse({ok: true, data: await bootstrap()});
    else if (message.type === 'set-key') {
      const data = await changeCredential('gemini', {key: message.apiKey ?? '', remember: message.remember});
      sendResponse({ok: true, data});
    } else if (message.type === 'clear-key') {
      sendResponse({ok: true, data: await clearCredential('gemini')});
    } else if (message.type === 'set-groq-key') {
      const data = await changeCredential('groq', {key: message.apiKey ?? '', remember: message.remember});
      sendResponse({ok: true, data});
    } else if (message.type === 'clear-groq-key') {
      sendResponse({ok: true, data: await clearCredential('groq')});
    } else if (message.type === 'set-key-persistence') {
      if (typeof message.remember !== 'boolean') throw new Error('credential_preference_invalid');
      sendResponse({ok: true, data: await changeCredential(message.provider, {remember: message.remember})});
    } else if (message.type === 'start') sendResponse({ok: true, state: await start(message.config)});
    else if (message.type === 'stop') sendResponse({ok: true, state: await stop()});
    else if (message.type === 'source-seek') {
      // Forward unconditionally for the active capture tab so offscreen
      // resets live trackers, updates playhead, checkpoints partial captions,
      // and calls pcmRecorder.noteSeek().
      const state = await getState();
      if (sender.tab?.id === state.captureTabId && state.active && await hasOffscreenDocument()) {
        await chrome.runtime.sendMessage({
          target: 'offscreen',
          type: 'source-seek',
          from: Number.isFinite(Number(message.from)) ? Number(message.from) : null,
          to: Number.isFinite(Number(message.to)) ? Number(message.to) : null,
          state: message.state || null
        }).catch(() => {});
      }
      sendResponse({ok: true});
    }
    else if (message.type === 'exact-pcm-anchor') {
      const state = await getState();
      if (sender.tab?.id === state.captureTabId && state.active) {
        const dur = Number(message.duration) || 0;
        const t = Number(message.mainTime ?? message.mediaTime) || 0;
        if (!lastBridgePlayhead || lastBridgePlayhead.tabId !== sender.tab.id
            || dur > 0 || t > 0 || (sender.frameId || 0) === lastBridgePlayhead.frameId) {
          lastBridgePlayhead = {
            tabId: sender.tab.id, frameId: sender.frameId || 0,
            currentTime: t, duration: dur || lastBridgePlayhead?.duration || 0,
            paused: Boolean(message.paused), rate: Number(message.rate) || 1,
            at: Date.now()
          };
        }
        chrome.tabs.sendMessage(state.captureTabId, {
          type: 'lingo-exact-playhead',
          currentTime: t,
          duration: dur || lastBridgePlayhead?.duration || 0,
          paused: Boolean(message.paused),
          rate: Number(message.rate) || 1,
          frameUrl: message.frameUrl || sender.url || ''
        }, {frameId: 0}).catch(() => {});
        if (await hasOffscreenDocument()) {
          await chrome.runtime.sendMessage({
            target: 'offscreen', type: 'exact-pcm-anchor',
            mediaTime: t, mainTime: t,
            duration: dur || lastBridgePlayhead?.duration || 0,
            paused: Boolean(message.paused), rate: Number(message.rate) || 1,
            ended: Boolean(message.ended)
          }).catch(() => {});
        }
      }
      sendResponse({ok: true});
    }
    else if (message.type === 'source-media-state') {
      const state = await getState();
      if (sender.tab?.id === state.captureTabId && state.active) {
        if (message.state?.ended || message.state?.completed) {
          sendResponse({ok: true, state: await stop(message.state?.completionReason || 'ended')});
          return;
        }
        if (await hasOffscreenDocument()) {
          await chrome.runtime.sendMessage({
            target: 'offscreen', type: 'source-media-state',
            event: message.event || 'state', state: message.state || null
          }).catch(() => {});
        }
      }
      sendResponse({ok: true});
    }
    else if (message.type === 'audio') {
      await runSettings(async () => {
        let state = await getState();
        const nextConfig = normalizeSettings({...(state.config || {}), ...(message.config || {})});
        if (state.active) {
          if (shouldInjectOverlay(nextConfig) && state.captureTabId) {
            await injectOverlay(state.captureTabId).catch(() => {});
          }
          state = await setState({config: nextConfig});
          await broadcastOverlay(state);
        }
        if (await hasOffscreenDocument()) {
          await chrome.runtime.sendMessage({target: 'offscreen', type: 'audio', config: nextConfig}).catch(() => {});
        }
      });
      sendResponse({ok: true});
    } else if (message.type === 'update-status') {
      sendResponse({ok: true, ...await updates.status(), blocked: await updateBlocker()});
    } else if (message.type === 'check-update') {
      sendResponse({ok: true, ...await updates.check(), ...await updates.status()});
    } else if (message.type === 'dismiss-update') {
      await updates.dismiss();
      sendResponse({ok: true});
    } else if (message.type === 'apply-update') {
      const blocked = await updateBlocker();
      if (blocked) throw new Error(blocked);
      if (!(await updates.status()).pending) throw new Error('update_not_ready');
      sendResponse({ok: true});
      // Applies the downloaded version; answer first so the popup is not left waiting.
      setTimeout(() => chrome.runtime.reload(), 150);
    } else if (message.type === 'media-control') {
      const state = await getState();
      if (!state.captureTabId) throw new Error('active_tab_missing');
      const result = await controlSourceMedia(state.captureTabId, message.action);
      sendResponse({ok: Boolean(result?.ok), result});
    } else if (message.type === 'library-probe-tab') {
      if (!sender.url?.startsWith(chrome.runtime.getURL(''))) {
        throw new Error('library_access_denied');
      }
      const tab = await resolveTargetWebTab();
      if (!tab?.id) {
        sendResponse({ok: true, tabId: null, url: '', title: '', videos: []});
        return;
      }
      const videos = await probeTabVideos(tab.id);
      sendResponse({
        ok: true,
        tabId: tab.id,
        url: tab.url || '',
        title: tab.title || '',
        videos
      });
    } else if (message.type === 'library-play-track') {
      if (!sender.url?.startsWith(chrome.runtime.getURL(''))) {
        throw new Error('library_access_denied');
      }
      const result = await startManualLibraryPlayback(message);
      sendResponse({ok: true, ...result});
    } else if (message.type === 'library-stop-track') {
      if (!sender.url?.startsWith(chrome.runtime.getURL(''))) {
        throw new Error('library_access_denied');
      }
      await stopManualLibraryPlayback(message.tabId ?? null);
      sendResponse({ok: true});
    } else if (message.type === 'library-playback-state') {
      const targetTab = await resolveTargetWebTab(Number.isInteger(message.tabId) ? message.tabId : null);
      const tabId = targetTab?.id || null;
      const entry = tabId ? await getManualPlaybackForTab(tabId) : null;
      sendResponse({ok: true, active: Boolean(entry), entry: entry || null, tabId});
    } else if (message.type === 'library-check-route') {
      const tabId = sender.tab?.id;
      const entry = tabId ? await getManualPlaybackForTab(tabId) : null;
      if (!entry) {
        sendResponse({ok: true, keep: false});
        return;
      }
      const matches = sameVideoRoute(entry.url, message.url || sender.tab?.url || '');
      if (!matches) {
        await clearManualPlaybackForTab(tabId);
        sendResponse({ok: true, keep: false});
        return;
      }
      await updateManualPlaybackUrl(tabId, message.url || entry.url);
      sendResponse({ok: true, keep: true});
    }
  })().catch(async (error) => {
    sendResponse({ok: false, error: error.message});
  });
  return true;
});

/* ---------- Manual Caption Library Playback State (Zero AI Calls) ---------- */
const MANUAL_PLAYBACK_STORAGE_KEY = 'manualLibraryTracks';
let manualPlaybackCache = null;

async function readManualPlaybackMap() {
  if (manualPlaybackCache) return manualPlaybackCache;
  const stored = await chrome.storage.session.get(MANUAL_PLAYBACK_STORAGE_KEY).catch(() => ({}));
  manualPlaybackCache = stored?.[MANUAL_PLAYBACK_STORAGE_KEY] && typeof stored[MANUAL_PLAYBACK_STORAGE_KEY] === 'object'
    ? {...stored[MANUAL_PLAYBACK_STORAGE_KEY]}
    : {};
  return manualPlaybackCache;
}

async function writeManualPlaybackMap(map) {
  manualPlaybackCache = map;
  await chrome.storage.session.set({[MANUAL_PLAYBACK_STORAGE_KEY]: map}).catch(() => {});
}

async function getManualPlaybackForTab(tabId) {
  const map = await readManualPlaybackMap();
  return map[String(tabId)] || null;
}

async function clearManualPlaybackForTab(tabId) {
  const map = await readManualPlaybackMap();
  if (!(String(tabId) in map)) return;
  delete map[String(tabId)];
  await writeManualPlaybackMap(map);
}

async function updateManualPlaybackUrl(tabId, nextUrl) {
  const map = await readManualPlaybackMap();
  const entry = map[String(tabId)];
  if (!entry || !nextUrl) return;
  map[String(tabId)] = {...entry, url: nextUrl};
  await writeManualPlaybackMap(map);
}

function sameVideoRoute(urlA, urlB) {
  if (!urlA || !urlB) return true;
  const extractId = (raw) => {
    try {
      const u = new URL(raw);
      const h = u.hostname.replace(/^(www\.|m\.|music\.)/, '');
      if (h === 'youtube.com' || h === 'youtube-nocookie.com') {
        const v = u.searchParams.get('v');
        if (v) return `yt:${v}`;
        const m = u.pathname.match(/^\/(?:shorts|embed|live|v)\/([\w-]{6,})/);
        if (m) return `yt:${m[1]}`;
      }
      if (h === 'youtu.be') return `yt:${u.pathname.split('/').filter(Boolean)[0] || ''}`;
      if (h === 'vimeo.com' || h === 'player.vimeo.com') {
        const m = u.pathname.match(/(\d{6,})/);
        if (m) return `vimeo:${m[1]}`;
      }
      return `${u.origin}${u.pathname.replace(/\/+$/, '')}`;
    } catch {
      return String(raw).split(/[?#]/)[0];
    }
  };
  return extractId(urlA) === extractId(urlB);
}

async function readLibraryTrackFromIdb(key) {
  if (!key || typeof indexedDB === 'undefined') return null;
  const db = await new Promise((resolve, reject) => {
    const req = indexedDB.open('lingo-exact-v1', 2);
    req.onupgradeneeded = () => {
      const d = req.result;
      for (const s of ['meta', 'payload', 'ledger', 'partial']) {
        if (!d.objectStoreNames.contains(s)) d.createObjectStore(s);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('idb_open_failed'));
  }).catch(() => null);
  if (!db) return null;
  try {
    const getStoreVal = (storeName) => new Promise((resolve) => {
      try {
        const req = db.transaction(storeName, 'readonly').objectStore(storeName).get(key);
        req.onsuccess = () => resolve(req.result ?? null);
        req.onerror = () => resolve(null);
      } catch { resolve(null); }
    });
    const meta = await getStoreVal('meta');
    if (meta) {
      const payload = await getStoreVal('payload');
      const cues = Array.isArray(payload?.cues) ? payload.cues : [];
      if (cues.length) return {meta, cues};
    }
    const partial = await getStoreVal('partial');
    if (partial && Array.isArray(partial.cues) && partial.cues.length) {
      return {meta: {...partial, cues: undefined}, cues: partial.cues};
    }
    return null;
  } finally {
    try { db.close(); } catch {}
  }
}

async function probeTabVideos(tabId) {
  if (!chrome.scripting?.executeScript) return [];
  try {
    const results = await chrome.scripting.executeScript({
      target: {tabId, allFrames: true},
      func: () => {
        const list = [...document.querySelectorAll('video')];
        return list.map((v, idx) => {
          const r = v.getBoundingClientRect();
          const dur = Number.isFinite(v.duration) ? Math.round(v.duration) : 0;
          return {
            index: idx,
            frameUrl: location.href,
            src: String(v.currentSrc || v.src || '').slice(0, 140),
            width: Math.round(r.width),
            height: Math.round(r.height),
            duration: dur,
            currentTime: Math.round(Number(v.currentTime) || 0),
            paused: Boolean(v.paused),
            label: `${Math.round(r.width)}×${Math.round(r.height)}${dur ? ` · ${Math.floor(dur / 60)}:${String(dur % 60).padStart(2, '0')}` : ''}${!v.paused ? ' · Playing' : ''}`
          };
        }).filter((v) => v.width >= 100 && v.height >= 60);
      }
    });
    const out = [];
    for (const frame of results || []) {
      for (const item of frame?.result || []) out.push(item);
    }
    return out;
  } catch {
    return [];
  }
}

async function broadcastManualLibrarySettings(settings) {
  const map = await readManualPlaybackMap();
  const entries = Object.entries(map);
  if (!entries.length) return;
  for (const [tabIdStr] of entries) {
    const tabId = Number(tabIdStr);
    if (!Number.isInteger(tabId)) continue;
    await chrome.tabs.sendMessage(tabId, {
      type: 'lingo-library-settings',
      settings,
      output: outputMix(settings)
    }).catch(() => {});
  }
}

async function resolveTargetWebTab(explicitTabId = null) {
  if (Number.isInteger(explicitTabId)) {
    return chrome.tabs.get(explicitTabId).catch(() => null);
  }
  const activeList = await chrome.tabs.query({active: true, lastFocusedWindow: true}).catch(() => []);
  const active = activeList[0] || null;
  if (active && /^https?:\/\//i.test(active.url || '')) return active;
  const allTabs = await chrome.tabs.query({}).catch(() => []);
  const webTabs = allTabs
    .filter((t) => /^https?:\/\//i.test(t.url || ''))
    .sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0));
  return webTabs[0] || active;
}

async function startManualLibraryPlayback({key, tabId = null, frameUrl = '', videoIndex = null, track = null} = {}) {
  const resolvedTab = await resolveTargetWebTab(tabId);
  if (!resolvedTab?.id) throw new Error('active_tab_missing');
  const loaded = track?.cues?.length ? track : await readLibraryTrackFromIdb(key);
  if (!loaded?.cues?.length) throw new Error('track_not_found');

  await injectOverlay(resolvedTab.id);
  const cfg = await readStoredSettings();
  const payload = {
    key: key || loaded.meta?.key || '',
    title: loaded.meta?.title || loaded.meta?.fingerprint?.title || 'Saved captions',
    role: loaded.meta?.role || 'translated',
    sourceLanguage: loaded.meta?.sourceLanguage || 'auto',
    targetLanguage: loaded.meta?.targetLanguage || cfg.targetLanguage || 'en',
    url: resolvedTab.url || loaded.meta?.url || '',
    cues: loaded.cues
  };
  await chrome.tabs.sendMessage(resolvedTab.id, {
    type: 'lingo-library-load',
    track: payload,
    settings: cfg,
    output: outputMix(cfg),
    targetFrameUrl: frameUrl || '',
    targetVideoIndex: Number.isInteger(videoIndex) ? videoIndex : null
  });

  const map = await readManualPlaybackMap();
  map[String(resolvedTab.id)] = {
    key: payload.key,
    title: payload.title,
    role: payload.role,
    sourceLanguage: payload.sourceLanguage,
    targetLanguage: payload.targetLanguage,
    url: resolvedTab.url || '',
    frameUrl: frameUrl || '',
    videoIndex: Number.isInteger(videoIndex) ? videoIndex : null,
    startedAt: Date.now()
  };
  await writeManualPlaybackMap(map);
  return {tabId: resolvedTab.id, title: payload.title, cueCount: payload.cues.length};
}

async function stopManualLibraryPlayback(tabId = null) {
  const resolvedTab = await resolveTargetWebTab(tabId);
  const targetId = resolvedTab?.id;
  if (!targetId) return;
  await clearManualPlaybackForTab(targetId);
  await chrome.tabs.sendMessage(targetId, {type: 'lingo-library-clear'}).catch(() => {});
}

chrome.tabs?.onUpdated?.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status !== 'complete') return;
  void (async () => {
    const entry = await getManualPlaybackForTab(tabId);
    if (!entry) return;
    if (!sameVideoRoute(entry.url, tab?.url || '')) {
      await clearManualPlaybackForTab(tabId);
      return;
    }
    await startManualLibraryPlayback({
      key: entry.key,
      tabId,
      frameUrl: entry.frameUrl,
      videoIndex: entry.videoIndex
    }).catch(() => {});
  })();
});

chrome.tabs?.onRemoved?.addListener(async (tabId) => {
  if (sessionProbeCache?.tabId === tabId) sessionProbeCache = null;
  await clearManualPlaybackForTab(tabId).catch(() => {});
  const state = await getState();
  if (!state.active) return;
  if (tabId === state.captureTabId) {
    sessionProbeCache = null;
    await stop('tab_closed').catch(() => {});
  }
});

async function listAllLibraryMetaFromIdb() {
  if (typeof indexedDB === 'undefined') return [];
  const db = await new Promise((resolve) => {
    const req = indexedDB.open('lingo-exact-v1', 2);
    req.onupgradeneeded = () => {
      const d = req.result;
      for (const s of ['meta', 'payload', 'ledger', 'partial']) {
        if (!d.objectStoreNames.contains(s)) d.createObjectStore(s);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => resolve(null);
  });
  if (!db) return [];
  try {
    return await new Promise((resolve) => {
      const req = db.transaction('meta', 'readonly').objectStore('meta').getAll();
      req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
      req.onerror = () => resolve([]);
    });
  } finally {
    try { db.close(); } catch {}
  }
}

chrome.alarms?.onAlarm?.addListener((alarm) => {
  if (alarm?.name !== DRIVE_ALARM_NAME) return;
  void (async () => {
    const st = await loadDriveState();
    if (!st.connected || !st.autoBackup) return;
    try {
      const adapter = {
        async listTracks() {
          const items = await listAllLibraryMetaFromIdb();
          return {items, totalCount: items.length, stats: {}};
        },
        async getTrack(key) {
          const hit = await readLibraryTrackFromIdb(key);
          return hit ? {meta: hit.meta, cues: {cues: hit.cues}} : null;
        }
      };
      const exported = await exportLibraryToZipBytes(adapter, {omitVideoUrls: false});
      if (!exported.trackCount) return;
      await uploadZipToGoogleDrive({
        zipBytes: exported.zipBytes,
        filename: exported.filename,
        trackCount: exported.trackCount,
        interactive: false
      });
    } catch (err) {
      await saveDriveState({lastError: String(err?.message || 'auto_backup_failed')}).catch(() => {});
    }
  })();
});
