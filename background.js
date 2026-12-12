import {
  DEFAULT_SETTINGS,
  GROQ_AUDIO_CONSENT_VERSION,
  LANGUAGES,
  normalizeSettings,
  outputMix,
  subtitlesEnabled,
  usesGroqAudio
} from './core.mjs';
import {createUpdateNotice} from './update-notice.mjs';
import {SNIFF_URL_PATTERNS, SniffStore, mergeCandidates} from './media-sniff.mjs';
import {
  PlayerConfigStore, mergePlayerCandidates, normalizePlayerPayload
} from './player-config.mjs';
import {detectProvider} from './exact-providers.js';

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
  videoRecordingReady: false,
  captureTabId: null,
  playerTabId: null,
  sourceTitle: '',
  syncArtifacts: null,
  completionReason: '',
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
// the HLS/direct builders in offscreen. Listeners only fire for origins the
// extension holds host permission for — the optional <all_urls> grant the
// popup requests on Start — so a first-ever Start on an already-loaded page
// may start with an empty list (startExactSession waits briefly for the
// player's next manifest fetch in that case). Entries mirror to
// chrome.storage.session (trusted contexts only) so a service-worker restart
// between page load and Start does not lose them; signed URLs are never
// written to local storage and expire with the store TTL.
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
  if (initiator) {
    let map = sniffInitiators.get(details.tabId);
    if (!map) sniffInitiators.set(details.tabId, map = new Map());
    const isNew = map.get(details.url) !== initiator;
    map.delete(details.url);
    map.set(details.url, initiator);
    while (map.size > 64) map.delete(map.keys().next().value);
    if (isNew) persistSniffed();
  }
  if (result.added) persistSniffed();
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
// target — the optional <all_urls> grant from Start; without it the rule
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
      for (const [leaseId, lease] of Object.entries(dnrLeaseRegistry.leases || {})) {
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
async function acquireDnrLease({urls, referer} = {}) {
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
  const leaseId = String(dnrNextLeaseId++);
  const rules = hosts.map((host) => ({
    id: dnrNextRuleId++,
    priority: 1,
    action: {
      type: 'modifyHeaders',
      requestHeaders: [
        {header: 'Referer', operation: 'set', value: refererValue},
        {header: 'Origin', operation: 'set', value: refererUrl.origin}
      ]
    },
    condition: {
      requestDomains: [host],
      initiatorDomains: [chrome.runtime.id],
      resourceTypes: ['xmlhttprequest']
    }
  }));
  await chrome.declarativeNetRequest.updateSessionRules({addRules: rules});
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
const playerWaiters = new Map(); // tabId -> Set<resolve>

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
  // per frame origin (the optional <all_urls> grant from Start); fall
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
      type: 'avorythm-overlay',
      active: state.active,
      sourceText: state.sourceText,
      translatedText: state.translatedText,
      sourceSeq: state.sourceSeq,
      translatedSeq: state.translatedSeq,
      settings: state.config || DEFAULT_SETTINGS,
      sameTab: Boolean(state.config?.sameTabSync),
      output: outputMix(state.config || DEFAULT_SETTINGS,
        state.config?.sameTabSync ? 'synchronized' : 'low-latency')
    });
  } catch {}
}

let settingsQueue = Promise.resolve();
function runSettings(operation) {
  return serialize(settingsQueue, operation, (next) => { settingsQueue = next; });
}

async function applySettingsLive(settings) {
  const normalized = normalizeSettings(settings);
  await chrome.storage.local.set({settings: normalized});
  const state = await getState();
  if (state.active) {
    const config = normalizeSettings({...state.config, ...normalized, playbackMode: state.config?.playbackMode || normalized.playbackMode, sameTabSync: state.config?.sameTabSync, syncLeadSeconds: state.config?.syncLeadSeconds});
    if (subtitlesEnabled(config) && (config.playbackMode !== 'synchronized' || config.sameTabSync) && state.captureTabId) {
      await injectOverlay(state.captureTabId).catch(() => {});
    }
    const next = await setState({config});
    await broadcastOverlay(next);
  }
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
    const mix = outputMix(current, 'low-latency');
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
    const state = await getState();
    if (!state.active) return;
    const incoming = normalizeSettings(changes.settings.newValue);
    const config = normalizeSettings({...state.config, ...incoming, playbackMode: state.config?.playbackMode || incoming.playbackMode, sameTabSync: state.config?.sameTabSync, syncLeadSeconds: state.config?.syncLeadSeconds});
    if (JSON.stringify(config) === JSON.stringify(normalizeSettings(state.config || {}))) return;
    if (subtitlesEnabled(config) && (config.playbackMode !== 'synchronized' || config.sameTabSync) && state.captureTabId) {
      await injectOverlay(state.captureTabId).catch(() => {});
    }
    await broadcastOverlay(await setState({config}));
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
      target: {tabId},
      func: () => window.__avorythmPlusSourceBridge?.disconnect?.()
    });
  } catch {}
}

async function closeStalePlayerTabs() {
  if (!chrome.tabs?.query || !chrome.tabs?.remove) return;
  const playerUrl = chrome.runtime.getURL('player.html');
  let tabs;
  try {
    tabs = await chrome.tabs.query({url: `${playerUrl}*`});
  } catch {
    return;
  }
  const staleIds = tabs
    .filter((tab) => tab.id && String(tab.url || '').startsWith(playerUrl))
    .map((tab) => tab.id);
  await Promise.all(staleIds.map((tabId) => chrome.tabs.remove(tabId).catch(() => {})));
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

async function probeDirectMedia(tabId) {
  try {
    const [{result} = {}] = await chrome.scripting.executeScript({
      target: {tabId},
      func: () => {
        const media = [...document.querySelectorAll('video,audio')]
          .filter((el) => !el.dataset?.avorythmClone && (Number.isFinite(el.duration) || !el.paused))
          .sort((a, b) => (b.clientWidth * b.clientHeight) - (a.clientWidth * a.clientHeight))[0];
        if (!media) return {direct: false, reason: 'no_media'};
        const src = String(media.currentSrc || media.src || '');
        const direct = /^https?:\/\//i.test(src) && !/\.(m3u8|mpd)(\?|#|$)/i.test(src) &&
          Number.isFinite(media.duration) && media.duration > 0;
        return {direct, src: direct ? src : '', currentTime: media.currentTime, duration: media.duration};
      }
    });
    return result || {direct: false, reason: 'probe_failed'};
  } catch {
    return {direct: false, reason: 'probe_failed'};
  }
}

// ---- Exact captions (background side) ------------------------------------
// The offscreen document owns the exact session (cache, YouTube timedtext,
// direct/HLS audio-only fetch + Whisper). Background only probes the tab for
// a source descriptor, starts/stops the session alongside the live one, and
// relays cues/pill/SRT between offscreen and the content overlay. Every
// exact failure is contained here: live modes never depend on it.
let sessionProbeCache = null;
async function probeExactSource(tabId) {
  try {
    const [{result} = {}] = await chrome.scripting.executeScript({
      target: {tabId},
      func: () => {
        const media = [...document.querySelectorAll('video,audio')]
          .filter((el) => !el.dataset?.avorythmClone)
          .sort((a, b) => (b.clientWidth * b.clientHeight) - (a.clientWidth * a.clientHeight))[0];
        // Failover candidates for the exact ladder (Builder 4): every
        // distinct HLS/direct URL we can see, tagged by origin — the
        // element's own src ('media') vs resource-timing sniffing
        // ('sniffed', for MSE/blob players that hide the real URL).
        // Offscreen tries HLS candidates before direct ones and fails
        // over between candidates; URLs themselves never reach the
        // session dashboard (attempt log records source+reason only).
        const candidates = [];
        const seen = new Set();
        const addCandidate = (url, origin) => {
          if (!/^https?:\/\//i.test(url) || seen.has(url)) return;
          const kind = /\.m3u8(\?|#|$)/i.test(url) ? 'hls'
            : /\.mpd(\?|#|$)/i.test(url) ? 'dash'
            : /\.(mp4|m4a|webm|mov)(\?|#|$)/i.test(url) ? 'direct' : '';
          if (!kind) return;
          seen.add(url);
          candidates.push({url, kind, origin});
        };
        const mediaSrc = String(media?.currentSrc || media?.src || '');
        addCandidate(mediaSrc, 'media');
        const names = performance.getEntriesByType('resource').map((e) => e.name);
        for (const name of [...names].reverse()) addCandidate(name, 'sniffed');
        // Bound the ladder: at most 3 candidates per kind (signed-URL
        // variants of one stream would otherwise retry forever).
        const bounded = [
          ...candidates.filter((c) => c.kind === 'hls').slice(0, 3),
          ...candidates.filter((c) => c.kind === 'dash').slice(0, 3),
          ...candidates.filter((c) => c.kind === 'direct').slice(0, 3)
        ];
        // Back-compat single src: media src if usable, else first sniffed.
        const src = /^https?:\/\//i.test(mediaSrc) ? mediaSrc
          : (bounded[0]?.url || '');
        return {
          url: location.href,
          title: document.title || '',
          src,
          candidates: bounded,
          clonePresent: Boolean(document.querySelector('[data-avorythm-clone]')),
          currentTime: Number.isFinite(media?.currentTime) ? media.currentTime : 0,
          duration: Number.isFinite(media?.duration) ? media.duration : 0
        };
      }
    });
    return result || null;
  } catch {
    return null;
  }
}

async function startExactSession(tab, config, {apiKey, groqApiKey}) {
  try {
    // Exact cues render in the on-page overlay; the Synchronized player tab
    // has its own caption path, so exact only runs on-page / same-tab.
    if (!subtitlesEnabled(config)) return;
    if (config.playbackMode === 'synchronized' && !config.sameTabSync) return;
    mseForwardTabId = tab.id;
    await sniffRestoreReady;
    const probed = await probeExactSource(tab.id);
    // DOM probe failed entirely (scripting blocked / no media element):
    // webRequest-sniffed candidates can still drive exact prep.
    const source = probed || {
      url: tab.url || '', title: tab.title || '', src: '', candidates: [],
      clonePresent: false, currentTime: 0, duration: 0
    };
    // Page-world player configs (JWPlayer/Video.js/hls.js/Dash.js,
    // iframe embeds, fetch-observed manifests): the source list behind
    // blob:/MSE players, including caption tracks the DOM cannot see.
    const player = await collectPlayerConfig(tab.id);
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
        && !youtubeEmbed && !isYouTube && !sniffed.length
        && !(player.cueTracks || []).length
        && segmentObservations.length < 3) {
      // No source yet: the player may (re)fetch its manifest/audio only
      // after the <all_urls> grant that just happened on Start. Exact prep
      // runs async alongside live captions, so wait briefly for a sniffed
      // candidate instead of giving up immediately.
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && !sniffed.length) {
        await new Promise((resolve) => setTimeout(resolve, 400));
        const state = await getState();
        if (!state.active || state.captureTabId !== tab.id) return; // stopped meanwhile
        sniffed = sniffStore.list(tab.id);
        segmentObservations = sniffStore.listSegments(tab.id);
      }
    }
    // One candidate list for the offscreen ladder: DOM-probe candidates
    // merged with network-sniffed ones (subtitle/HLS/DASH/audio/direct),
    // then player-config candidates ranked after the element's own src
    // and before sniffed URLs within each kind.
    source.candidates = mergePlayerCandidates(
      mergeCandidates(source.candidates || [], sniffed), player.candidates);
    // Attach the captured initiator (requesting frame origin) so the
    // offscreen DNR lease replays the right Referer/Origin per candidate:
    // full page URL when the top frame requested it, the embed URL when
    // a cross-origin iframe did, initiator origin otherwise. Candidates
    // never seen on the wire fall back to the page URL in offscreen.
    const initiators = sniffInitiators.get(tab.id);
    const embedByOrigin = new Map();
    for (const embed of player.embeds || []) {
      try { embedByOrigin.set(new URL(embed.src).origin, embed.src); } catch {}
    }
    let pageOrigin = '';
    try { pageOrigin = new URL(source.url).origin; } catch {}
    source.candidates = source.candidates.map((candidate) => {
      const initiator = initiators?.get(candidate.url) || '';
      if (!initiator) return candidate;
      const referer = initiator === pageOrigin ? source.url
        : (embedByOrigin.get(initiator) || `${initiator}/`);
      return {...candidate, initiator, referer};
    });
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
    const groqReady = Boolean(groqApiKey)
      && config.groqAudioConsentVersion === GROQ_AUDIO_CONSENT_VERSION
      && await chrome.permissions.contains({origins: ['https://api.groq.com/*']}).catch(() => false);
    // Fresh session, fresh leases: a previous session's rules (old
    // referer, same host) must not compete with this one's.
    await clearDnrLeases().catch(() => {});
    await chrome.runtime.sendMessage({
      target: 'offscreen', type: 'exact-start', tabId: tab.id,
      ...source, title: source.title || tab.title || '',
      // Clone fallback rung exists only when a same-tab clone is actually
      // running (probed in the page, or same-tab sync is the live mode).
      cloneFallback: Boolean(source.clonePresent || config.sameTabSync),
      // PCM rolling rung is its low-latency counterpart: capture hears
      // the main video at the playhead and the source bridge anchors it.
      // Exactly one of the two can apply per session.
      pcmFallback: config.playbackMode === 'low-latency',
      // Harvested textTracks cues, segment observations for template
      // inference, and provider references — the newer race rungs.
      cueTracks: player.cueTracks || [],
      segmentObservations,
      providerRefs,
      targetLanguage: config.targetLanguage, apiKey,
      groqApiKey: groqReady ? groqApiKey : '', groqReady
    });
  } catch { /* exact is best-effort; live session already running */ }
}

async function stopExactSession() {
  mseForwardTabId = null;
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
    await chrome.tabs.sendMessage(tabId, {type: 'avorythm-toast', text});
  } catch {}
}

async function performStart(config, forcePlayer = false) {
  const current = await getState();
  if (current.active) return current;
  let nextConfig = normalizeSettings(config);
  nextConfig = {...nextConfig, sameTabSync: false};
  if (nextConfig.consentVersion !== 1) throw new Error('consent_required');
  if (nextConfig.recording && !await chrome.permissions.contains({permissions: ['downloads']})) {
    throw new Error('downloads_permission_missing');
  }
  const {keys: {apiKey, groqApiKey}} = await runCredentials(readCredentials);
  if (!apiKey) throw new Error('api_key_missing');
  if (usesGroqAudio(nextConfig) && !groqApiKey) {
    throw new Error('groq_key_missing');
  }
  if (usesGroqAudio(nextConfig) && nextConfig.groqAudioConsentVersion !== GROQ_AUDIO_CONSENT_VERSION) {
    throw new Error('groq_consent_required');
  }
  if (usesGroqAudio(nextConfig) && !await chrome.permissions.contains({origins: ['https://api.groq.com/*']})) {
    throw new Error('groq_permission_missing');
  }
  if (usesGroqAudio(nextConfig)) {
    await verifyGroqAccess(groqApiKey);
  }
  await ensureOffscreenDocument();
  const [tab] = await chrome.tabs.query({active: true, currentWindow: true});
  if (!tab?.id) throw new Error('active_tab_missing');
  // Synchronized tries same-tab first (hidden clone ahead, no encode);
  // MSE/blob/HLS sources fall back to the recorded player tab.
  let sameTab = false;
  if (nextConfig.playbackMode === 'synchronized' && !forcePlayer) {
    const probe = await probeDirectMedia(tab.id);
    sameTab = Boolean(probe.direct);
    if (!sameTab) {
      // Toast after start succeeds would need the overlay; show it now.
      setTimeout(() => toastTab(tab.id,
        'Same-tab sync unavailable for this video — using Synchronized player.'), 800);
    }
  }
  if (sameTab) {
    nextConfig = {...nextConfig, sameTabSync: true,
      syncLeadSeconds: nextConfig.syncCaptionEngine === 'whisper' ? 20 : 8};
  }
  if (nextConfig.playbackMode === 'synchronized' && !sameTab) await closeStalePlayerTabs();
  if (subtitlesEnabled(nextConfig) &&
      (nextConfig.playbackMode !== 'synchronized' || sameTab)) await injectOverlay(tab.id);
  const streamId = await chrome.tabCapture.getMediaStreamId({targetTabId: tab.id});
  let playerTabId = null;
  let sourceMediaFound = false;
  if (nextConfig.playbackMode === 'synchronized') {
    await chrome.scripting.executeScript({target: {tabId: tab.id}, files: ['source-bridge.js']});
    if (!sameTab) {
      const paused = await controlSourceMedia(tab.id, 'pause');
      sourceMediaFound = Boolean(paused.ok);
      await chrome.storage.session.remove('playerSession');
    }
  } else {
    // Low-latency: the bridge only anchors the main media for the exact
    // PCM rolling fallback (and its 'completed' report stops the session
    // at video end, same as synchronized). Best-effort — a page that
    // refuses injection must not lose live captions; the PCM rung then
    // simply has no anchors and skips/fails honestly downstream.
    try {
      await chrome.scripting.executeScript({target: {tabId: tab.id}, files: ['source-bridge.js']});
    } catch {}
  }
  await setState({
    active: true,
    status: 'connecting',
    error: '',
    sourceText: '',
    translatedText: '',
    sourceLanguage: '',
    recordingReady: false,
    videoRecordingReady: false,
    syncArtifacts: null,
    completionReason: '',
    captureTabId: tab.id,
    playerTabId,
    sourceTitle: tab.title || '',
    config: nextConfig
  });
  if (nextConfig.playbackMode === 'synchronized' && !sameTab) {
    try {
      const player = await chrome.tabs.create({url: chrome.runtime.getURL('player.html'), active: false});
      playerTabId = player.id || null;
      await setState({playerTabId});
    } catch (error) {
      if (sourceMediaFound) await controlSourceMedia(tab.id, 'play').catch(() => {});
      throw error;
    }
  }
  await broadcastOverlay(await getState());
  let response;
  try {
    response = await chrome.runtime.sendMessage({target: 'offscreen', type: 'start', streamId, config: nextConfig, apiKey, groqApiKey: groqApiKey || ''});
  } catch (error) {
    response = {ok: false, error: error.message || 'capture_failed'};
  }
  if (!response?.ok) {
    if (await hasOffscreenDocument()) await chrome.offscreen.closeDocument();
    if (playerTabId && chrome.tabs?.remove) await chrome.tabs.remove(playerTabId).catch(() => {});
    if (sourceMediaFound) await controlSourceMedia(tab.id, 'play').catch(() => {});
    const failed = await setState({active: false, status: 'error', error: response?.error || 'capture_failed'});
    await broadcastOverlay(failed);
    await setState({captureTabId: null, playerTabId: null, config: null});
    throw new Error(response?.error || 'capture_failed');
  }
  if (sameTab) {
    let cloneResult = null;
    try {
      cloneResult = await chrome.tabs.sendMessage(tab.id, {
        type: 'avorythm-same-tab', action: 'start', leadSeconds: nextConfig.syncLeadSeconds
      });
    } catch {}
    if (!cloneResult?.ok) {
      await chrome.runtime.sendMessage({target: 'offscreen', type: 'stop'}).catch(() => {});
      if (await hasOffscreenDocument()) await chrome.offscreen.closeDocument().catch(() => {});
      await setState({active: false, status: 'idle', captureTabId: null, playerTabId: null, config: null});
      setTimeout(() => toastTab(tab.id,
        'Same-tab sync could not start — using Synchronized player.'), 800);
      return performStart(config, true);
    }
    await chrome.runtime.sendMessage({
      target: 'offscreen', type: 'same-tab-anchor', mediaTime: cloneResult.mediaTime
    }).catch(() => {});
    toastTab(tab.id,
      `Same-tab sync on — captions in about ${nextConfig.syncLeadSeconds}s, then perfectly synced.`);
  }
  if (sourceMediaFound) {
    const resumed = await controlSourceMedia(tab.id, 'play');
    if (!resumed.ok) {
      await chrome.runtime.sendMessage({target: 'offscreen', type: 'stop'}).catch(() => {});
      if (await hasOffscreenDocument()) await chrome.offscreen.closeDocument();
      if (playerTabId && chrome.tabs?.remove) await chrome.tabs.remove(playerTabId).catch(() => {});
      await setState({active: false, status: 'error', error: 'source_resume_failed', captureTabId: null, playerTabId: null, config: null});
      throw new Error('source_resume_failed');
    }
  }
  if (playerTabId && chrome.tabs?.update) await chrome.tabs.update(playerTabId, {active: true});
  // Exact preparation runs alongside live captions and auto-switches the
  // overlay when it is >=60s ahead; it must never delay or fail Start.
  void startExactSession(tab, nextConfig, {apiKey, groqApiKey});
  return getState();
}

async function cleanupFailedStart(error) {
  const current = await getState();
  await disconnectSourceBridge(current.captureTabId);
  await disconnectPlayerProbe(current.captureTabId);
  if (await hasOffscreenDocument()) {
    await chrome.offscreen.closeDocument().catch(() => {});
  }
  if (current.playerTabId && chrome.tabs?.remove) {
    await chrome.tabs.remove(current.playerTabId).catch(() => {});
  }
  const failed = await setState({
    active: false,
    status: 'error',
    error: error.message || 'capture_failed',
    captureTabId: null,
    playerTabId: null,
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

async function performStop(requestingTabId = null, keepPlayer = false, completionReason = 'manual') {
  const current = await getState();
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
  const state = await setState({
    active: false,
    status: failure ? 'error' : 'idle',
    error: failure ? failure.message || 'stop_failed' : ''
  });
  await broadcastOverlay({...current, active: false});
  if (!keepPlayer && current.playerTabId && current.playerTabId !== requestingTabId && chrome.tabs?.remove) {
    await chrome.tabs.remove(current.playerTabId).catch(() => {});
  }
  const stopped = await setState({captureTabId: null, playerTabId: null, config: null});
  if (failure) throw failure;
  return stopped;
}

function stop(requestingTabId = null, keepPlayer = false, completionReason = 'manual') {
  return runLifecycle(() => performStop(requestingTabId, keepPlayer, completionReason));
}

chrome.runtime.onInstalled.addListener(async (details) => {
  await credentialAccessReady;
  await chrome.storage.session.set({state: defaultState});
  const {settings} = await chrome.storage.local.get('settings');
  if (!settings) await chrome.storage.local.set({settings: normalizeSettings(DEFAULT_SETTINGS)});
  else await chrome.storage.local.set({settings: normalizeSettings(settings)});
  await updates.onInstalled(details).catch(() => {});
});

// Chrome downloads updates by itself; surface a ready one so the user can apply it
// at a moment that does not interrupt a recording.
chrome.runtime.onUpdateAvailable?.addListener((details) => { updates.onUpdateAvailable(details).catch(() => {}); });
chrome.runtime.onStartup?.addListener(() => { updates.paintBadge().catch(() => {}); });

async function updateBlocker() {
  if ((await getState()).active) return 'update_blocked_active';
  if (chrome.tabs?.query) {
    const open = await chrome.tabs.query({url: `${chrome.runtime.getURL('player.html')}*`}).catch(() => []);
    if (open.length) return 'update_blocked_player';
  }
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
      else if (message.type === 'same-tab-cue' || message.type === 'same-tab-cue-clear') {
        const state = await getState();
        if (state.captureTabId && state.config?.sameTabSync) {
          await chrome.tabs.sendMessage(state.captureTabId, {
            type: message.type === 'same-tab-cue' ? 'avorythm-cue' : 'avorythm-cue-clear',
            translated: message.translated, cue: message.cue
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
          await chrome.tabs.sendMessage(state.captureTabId, {
            type: message.type === 'exact-cues' ? 'lingo-exact-cues' : 'lingo-exact-pill',
            cues: message.cues || [],
            phase: message.phase || '',
            frontier: message.frontier || 0,
            coverageStart: message.coverageStart || 0,
            duration: message.duration || 0,
            complete: Boolean(message.complete),
            source: message.source || ''
          }).catch(() => {});
        }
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
      else if (message.type === 'download') {
        // Only our own extension pages may trigger a download, and only of
        // blob URLs they created (recordings/subtitles) — never arbitrary URLs.
        if (!sender.url?.startsWith(chrome.runtime.getURL('')) ||
            typeof message.url !== 'string' || !message.url.startsWith(`blob:${chrome.runtime.getURL('').slice(0, -1)}`)) {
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
      // Pill click = export the exact SRT. Offscreen owns the cue store;
      // the content script saves it via an anchor download (no downloads
      // permission needed for a user-clicked export).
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
        await toastTab(state.captureTabId, 'Exact captions are not ready to export yet.');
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
        const pool = [
          ...(probed?.candidates || []),
          ...(player?.candidates || []),
          ...sniffStore.list(tabId)
        ].filter((c) => c && c.kind === kind && c.url && c.url !== staleUrl);
        let stale = null;
        try { stale = new URL(staleUrl); } catch {}
        fresh = pool.find((c) => {
          try {
            const u = new URL(c.url);
            return stale && u.host === stale.host && u.pathname === stale.pathname;
          } catch { return false; }
        }) || pool.find((c) => {
          try { return stale && new URL(c.url).host === stale.host; }
          catch { return false; }
        }) || pool[0] || null;
        if (fresh) {
          const manifest = (player?.manifests || [])
            .find((m) => m.url === fresh.url);
          fresh = {...fresh, ...(manifest
            ? {manifestBody: manifest.body} : {})};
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
        if (probe) playhead = {
          currentTime: probe.currentTime, duration: probe.duration,
          title: probe.title, url: probe.url
        };
      }
      if (exact && playhead) {
        exact.playhead = playhead.currentTime;
        exact.leadSeconds = Math.max(0, (exact.frontier || 0) - playhead.currentTime);
        if (!exact.duration && playhead.duration) exact.duration = playhead.duration;
        if (!exact.title && playhead.title) exact.title = playhead.title;
        if (!exact.url && playhead.url) exact.url = playhead.url;
      }
      sendResponse({ok: true, live: {
        active: Boolean(state.active), status: state.status || 'idle',
        error: state.error || '', sourceTitle: state.sourceTitle || '',
        sourceLanguage: state.sourceLanguage || '',
        targetLanguage: state.config?.targetLanguage || '',
        playbackMode: state.config?.playbackMode || '',
        sameTabSync: Boolean(state.config?.sameTabSync)
      }, exact, playhead});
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
    else if (message.type === 'stop') sendResponse({ok: true, state: await stop(sender.tab?.id || null, Boolean(message.keepPlayer))});
    else if (message.type === 'source-seek') {
      // Only the captured tab may declare a seek, and only while a
      // synchronized session is live; forward to offscreen so it can drop
      // in-flight captions/dub from the old position.
      const state = await getState();
      if (sender.tab?.id === state.captureTabId && state.active &&
          state.config?.playbackMode === 'synchronized' && await hasOffscreenDocument()) {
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
    else if (message.type === 'same-tab-anchor') {
      const state = await getState();
      if (sender.tab?.id === state.captureTabId && state.active && state.config?.sameTabSync &&
          await hasOffscreenDocument()) {
        await chrome.runtime.sendMessage({
          target: 'offscreen', type: 'same-tab-anchor', mediaTime: message.mediaTime,
          paused: Boolean(message.paused), rate: Number(message.rate) || 1
        }).catch(() => {});
      }
      sendResponse({ok: true});
    }
    else if (message.type === 'exact-clone-anchor') {
      // Clone media-time anchors for the exact clone-record fallback
      // (exact-clone.js). Same sender gate as same-tab-anchor; relay
      // only, background keeps no clone state.
      const state = await getState();
      if (sender.tab?.id === state.captureTabId && state.active && state.config?.sameTabSync &&
          await hasOffscreenDocument()) {
        await chrome.runtime.sendMessage({
          target: 'offscreen', type: 'exact-clone-anchor',
          mediaTime: message.mediaTime, mainTime: message.mainTime,
          paused: Boolean(message.paused), rate: Number(message.rate) || 1,
          ended: Boolean(message.ended)
        }).catch(() => {});
      }
      sendResponse({ok: true});
    }
    else if (message.type === 'exact-pcm-anchor') {
      // Main-media anchors for the low-latency PCM rolling exact
      // fallback. Relay only from the captured tab while active and
      // NOT same-tab (there capture hears the clone, and
      // exact-clone-anchor carries that mapping instead). Offscreen
      // additionally only feeds its PCM recorder in low-latency mode,
      // so synchronized-player anchors relayed here are dropped there.
      const state = await getState();
      if (sender.tab?.id === state.captureTabId && state.active && !state.config?.sameTabSync &&
          await hasOffscreenDocument()) {
        await chrome.runtime.sendMessage({
          target: 'offscreen', type: 'exact-pcm-anchor',
          mediaTime: message.mediaTime, mainTime: message.mainTime,
          paused: Boolean(message.paused), rate: Number(message.rate) || 1,
          ended: Boolean(message.ended)
        }).catch(() => {});
      }
      sendResponse({ok: true});
    }
    else if (message.type === 'same-tab-failed') {
      const state = await getState();
      const fromCapture = sender.tab?.id === state.captureTabId;
      const fromOffscreen = sender.url?.startsWith(chrome.runtime.getURL(''));
      if (state.active && state.config?.sameTabSync && (fromCapture || fromOffscreen)) {
        const cfg = state.config;
        const tabId = state.captureTabId;
        // One-way fallback to the recorded player; sameTabSync is off there,
        // so this cannot loop.
        runLifecycle(async () => {
          await performStop();
          setTimeout(() => toastTab(tabId,
            'Same-tab sync stopped (silent/blocked clone) — using Synchronized player.'), 800);
          await performStart(cfg, true);
        }).catch(() => {});
      }
      sendResponse({ok: true});
    }
    else if (message.type === 'source-media-state') {
      const state = await getState();
      if (sender.tab?.id === state.captureTabId && (message.state?.ended || message.state?.completed) && state.active) {
        sendResponse({ok: true, state: await stop(null, true, message.state?.completionReason || 'ended')});
      } else sendResponse({ok: true});
    }
    else if (message.type === 'audio') {
      let state = await getState();
      const nextConfig = normalizeSettings({captionStyle: state.config?.captionStyle, ...message.config, sameTabSync: state.config?.sameTabSync, syncLeadSeconds: state.config?.syncLeadSeconds});
      if (state.active) {
        if (subtitlesEnabled(nextConfig) && nextConfig.playbackMode !== 'synchronized') await injectOverlay(state.captureTabId);
        state = await setState({config: nextConfig});
        await broadcastOverlay(state);
      }
      if (await hasOffscreenDocument()) await chrome.runtime.sendMessage({target: 'offscreen', type: 'audio', config: nextConfig});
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
    }
  })().catch(async (error) => {
    sendResponse({ok: false, error: error.message});
  });
  return true;
});

chrome.tabs?.onRemoved?.addListener(async (tabId) => {
  const state = await getState();
  if (!state.active) return;
  if (tabId === state.playerTabId) await stop().catch(() => {});
  else if (tabId === state.captureTabId) await stop(null, true).catch(() => {});
});
