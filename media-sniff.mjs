// Lingo media sniffing — pure logic (no chrome.* APIs).
//
// Background observes network requests with chrome.webRequest (observational
// only, never blocking, never downloading) and records candidate media URLs
// per tab here. The exact-caption ladder in offscreen.js consumes the ranked
// list when the DOM probe finds no usable source (MSE/blob players, iframe
// embeds) or when the probed source fails before producing any cue.
//
// Audio-only principle: sniffing only RECORDS URLs. What may be fetched is
// still gated downstream — exact-engine assertAudioOnly() plus the HLS /
// direct builders, which refuse muxed/DRM sources. Segment URLs (.ts/.m4s…)
// are recorded separately as bounded OBSERVATIONS (never as candidates):
// exact-segments.js infers a numeric URL template from >=3 of them when no
// manifest was ever seen (MSE players that fetch segments directly), then
// probes and byte-sniffs before fetching anything in bulk — a video-hinted
// or video-sniffing template is refused there, never downloaded.
// googlevideo.com is skipped on purpose: YouTube
// has its own timedtext ladder, and a sniffed googlevideo URL could be a
// video itag — exactly what must never be downloaded.

import {
  parseSbvCues,
  parseLrcCues,
  parseSamiCues,
  parseMicroDvdCues,
  parseMpl2Cues,
  parseTimedJsonCues
} from './titan-sources.mjs';

export const SNIFF_LIMITS = Object.freeze({
  maxPerTab: 24,          // entries kept per tab (lowest-ranked evicted)
  maxSegmentsPerTab: 64,  // segment observations kept per tab (see below)
  maxTabs: 32,            // tabs kept (least-recently-updated evicted)
  ttlMs: 30 * 60 * 1000,  // entries expire 30 min after last seen
  maxSentToOffscreen: 12, // candidates attached to one exact-start message
  maxSentSegments: 48     // segment observations attached to one message
});

// URL patterns for the cheap onBeforeRequest listener (extension in path).
// Extensionless CDN URLs are caught separately via content-type in
// onHeadersReceived; classifySniffedUrl() is the single source of truth.
// Segment extensions are included so observations exist even when the
// headers listener never sees a usable content-type.
export const SNIFF_URL_PATTERNS = Object.freeze([
  '*://*/*.m3u8*', '*://*/*.mpd*', '*://*/*.mp4*', '*://*/*.m4a*', '*://*/*.mp3*',
  '*://*/*.aac*', '*://*/*.webm*', '*://*/*.ogg*', '*://*/*.opus*',
  '*://*/*.wav*', '*://*/*.mov*', '*://*/*.flv*', '*://*/*.vtt*', '*://*/*.srt*',
  '*://*/*.ttml*', '*://*/*.dfxp*', '*://*/*.ass*', '*://*/*.ssa*',
  '*://*/*.sbv*', '*://*/*.lrc*', '*://*/*.sami*', '*://*/*.smi*', '*://*/*.sub*',
  '*://*/*.ts*', '*://*/*.m2ts*', '*://*/*.m4s*', '*://*/*.cmfa*', '*://*/*.cmfv*'
]);

const KIND_RANK = {subtitle: 0, hls: 1, dash: 2, audio: 3, direct: 4};

const EXT_KIND = {
  m3u8: 'hls', mpd: 'dash',
  vtt: 'subtitle', srt: 'subtitle', ttml: 'subtitle', dfxp: 'subtitle', imsc: 'subtitle',
  ass: 'subtitle', ssa: 'subtitle', sbv: 'subtitle', lrc: 'subtitle',
  sami: 'subtitle', smi: 'subtitle', sub: 'subtitle', mpl2: 'subtitle',
  m4a: 'audio', mp3: 'audio', aac: 'audio', ogg: 'audio', oga: 'audio',
  opus: 'audio', wav: 'audio', flac: 'audio',
  mp4: 'direct', webm: 'direct', mov: 'direct', m4v: 'direct', flv: 'direct'
};

// Media segments / init fragments: never a standalone source.
const SEGMENT_EXTS = new Set(['ts', 'm2ts', 'm4s', 'cmfv', 'cmfa', 'frag', 'part']);
const INIT_SEGMENT = /(?:^|[/_-])init(?:[-_][^/]*)?\.(?:mp4|webm|m4s)$/i;

// Hosts owned by another ladder, Lingo itself, or ad/tracking CDNs.
const SKIP_HOST = /(?:^|\.)(?:googlevideo\.com|youtube\.com|youtu\.be|googleapis\.com|groq\.com|doubleclick\.net|googlesyndication\.com|googleadservices\.com|moatads\.com|taboola\.com|outbrain\.com|criteo\.com|amazon-adsystem\.com|adnxs\.com|adsrvr\.org|rubiconproject\.com|pubmatic\.com)$/i;
const AD_HOST_OR_PATH = /(?:^|[.-])ad-site(?:[.-]|$)|\/ad-site[-/]|~tplv-[a-z0-9]+-ttam-origin\.image|\.(?:jpe?g|png|webp|gif|bmp|svg|ico|image)$/i;

const CONTENT_TYPE_KIND = [
  [/^(?:application\/(?:vnd\.apple\.mpegurl|x-mpegurl)|audio\/(?:mpegurl|x-mpegurl))/, 'hls', 'm3u8'],
  [/^(?:application\/dash\+xml|application\/vnd\.mpeg\.dash\.mpd|audio\/dash\+xml)/, 'dash', 'mpd'],
  [/^text\/vtt/, 'subtitle', 'vtt'],
  [/^application\/x-subrip/, 'subtitle', 'srt'],
  [/^application\/(?:ttml\+xml|x-ttml(?:\+xml)?)/, 'subtitle', 'ttml'],
  [/^application\/x-dfxp(?:\+xml)?/, 'subtitle', 'dfxp'],
  [/^(?:application|text)\/x-ass/, 'subtitle', 'ass'],
  [/^(?:application|text)\/x-ssa/, 'subtitle', 'ssa'],
  [/^(?:text|application)\/x-(?:sami|smi)/, 'subtitle', 'sami'],
  [/^(?:text|application)\/(?:sbv|subviewer)/, 'subtitle', 'sbv'],
  [/^(?:text|application)\/(?:lrc|lyrics)/, 'subtitle', 'lrc'],
  [/^audio\/(?:mp4|x-m4a|m4a)/, 'audio', 'm4a'],
  [/^audio\/(?:mpeg|mp3)/, 'audio', 'mp3'],
  [/^audio\/(?:aac|x-aac)/, 'audio', 'aac'],
  [/^audio\/ogg/, 'audio', 'ogg'],
  [/^audio\/opus/, 'audio', 'opus'],
  [/^audio\/(?:wav|x-wav|wave)/, 'audio', 'wav'],
  [/^audio\/flac/, 'audio', 'flac'],
  [/^audio\/webm/, 'audio', 'webm'],
  [/^audio\//, 'audio', ''],
  [/^video\/mp4/, 'direct', 'mp4'],
  [/^video\/webm/, 'direct', 'webm'],
  [/^video\/quicktime/, 'direct', 'mov'],
  [/^video\/(?:x-)?flv/, 'direct', 'flv'],
  [/^flv-application\/octet-stream/, 'direct', 'flv']
];

const LANG_ALIASES = {
  eng: 'en', jpn: 'ja', kor: 'ko', hin: 'hi', spa: 'es', fra: 'fr',
  deu: 'de', por: 'pt', rus: 'ru', ara: 'ar', urd: 'ur', zho: 'zh',
  chi: 'zh', ita: 'it'
};
const LANG_TOKEN = /(?:^|[/_.\-])(en|eng|ja|jpn|ko|kor|hi|hin|es|spa|fr|fra|de|deu|pt|por|ru|rus|ar|ara|ur|urd|zh|zho|it|ita)(?:[/_.\-]|$)/i;

function subtitleLang(pathname) {
  const match = LANG_TOKEN.exec(pathname);
  if (!match) return '';
  const code = match[1].toLowerCase();
  return LANG_ALIASES[code] || code;
}

// Ranking hints inside a kind: master/main playlists and audio renditions
// first; ads/previews/segments last. Small integers, summed.
function hintScore(url, kind) {
  const path = url.toLowerCase();
  let score = 0;
  if (/(?:master|main)/.test(path)) score += 4;
  else if (/(?:index|playlist|manifest)/.test(path)) score += 2;
  if ((kind === 'hls' || kind === 'dash') && /audio/.test(path)) score += 2;
  if (/(?:^|[/_-])(?:ad|ads|preview|trailer|teaser|thumb|poster)(?:[/_.\-]|$)/.test(path)) score -= 6;
  if (/(?:chunklist|media[-_]\d|seg(?:ment)?[-_]\d|frag(?:ment)?[-_]\d)/.test(path)) score -= 4;
  if (kind === 'hls' && /(?:1080|720|480|360|2160|1440)p?\b/.test(path)) score -= 2; // likely video variant
  return score;
}

/**
 * classifySniffedUrl(url, contentType?) ->
 *   {kind:'subtitle'|'hls'|'dash'|'audio'|'direct', ext, lang, score} | null
 * Extension wins, except an audio/* content-type reclassifies a .mp4/.webm
 * as pure audio. Extensionless URLs classify by content-type only.
 */
export function classifySniffedUrl(rawUrl, contentType = '') {
  let url;
  try { url = new URL(rawUrl); } catch { return null; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (SKIP_HOST.test(url.hostname)) return null;
  if (/(?:^|[.-])ad-site(?:[.-]|$)/i.test(url.hostname) || /\/ad-site[-/]/i.test(url.pathname) || /~tplv-[a-z0-9]+-ttam-origin\.image/i.test(url.pathname)) {
    return null;
  }

  const extMatch = /\.([a-z0-9]{2,5})$/i.exec(url.pathname);
  const ext = extMatch ? extMatch[1].toLowerCase() : '';
  if (AD_HOST_OR_PATH.test(url.pathname) && !contentType) return null;
  if (SEGMENT_EXTS.has(ext) || INIT_SEGMENT.test(url.pathname)) return null;

  const type = String(contentType || '').toLowerCase().split(';')[0].trim();
  let kind = EXT_KIND[ext] || null;
  let resolvedExt = kind ? ext : '';
  for (const [pattern, typeKind, typeExt] of CONTENT_TYPE_KIND) {
    if (!pattern.test(type)) continue;
    // Content-type only overrides the extension when it proves the file is
    // pure audio/subtitle/hls/dash, or when the extension said nothing.
    if (!kind || typeKind === 'audio' || typeKind === 'subtitle' || typeKind === 'hls' || typeKind === 'dash') {
      kind = typeKind;
      resolvedExt = typeExt || resolvedExt;
    }
    break;
  }
  if (!kind) return null;
  return {
    kind,
    ext: resolvedExt,
    lang: kind === 'subtitle' ? subtitleLang(url.pathname) : '',
    score: hintScore(url.pathname, kind)
  };
}

// ---- segment observations (exact-segments.js template inference) ---------
// A segment is not a candidate source; it is evidence. Observations are
// bounded per tab and carry an audio/video HINT only — the byte-level
// audio-only gate lives in exact-segments.js, which refuses video-hinted
// templates without fetching and byte-sniffs everything else before bulk
// download. Init fragments are flagged: fMP4 audio segments are useless
// (and unverifiable) without their init.
const SEGMENT_AUDIO_TOKEN = /(?:^|[/_.\-])(?:audio|aud|aac|mp4a|opus|vorbis|mp3|m4a|ac-?3|ec-?3|sound|voice)(?:[/_.\-]|\d|$)|\/a\//i;
const SEGMENT_VIDEO_TOKEN = /(?:^|[/_.\-])(?:video|vid|avc1?|hev1?|hvc1?|vp0?9|vp0?8|av01|2160p?|1440p?|1080p?|720p?|540p?|480p?|360p?|240p?)(?:[/_.\-]|\d|$)|\/v\//i;
const SEGMENT_CONTENT_TYPES = [
  [/^video\/mp2t/, 'ts'], [/^audio\/mp2t/, 'ts'],
  [/^audio\/iso\.segment/, 'm4s'], [/^video\/iso\.segment/, 'm4s'],
  [/^application\/iso\.segment/, 'm4s']
];

/**
 * classifySegmentUrl(url, contentType?) ->
 *   {kind:'segment', ext, isInit, audioHint:'audio'|'video'|'unknown',
 *    score} | null
 * Segment extensions, init fragments, and numbered chunk files
 * (seg-001.aac); plain named media files stay ordinary candidates.
 * video/mp2t and iso.segment content-types are container names, not proof
 * of a video track (audio-only HLS/DASH uses both), so they stay neutral.
 */
export function classifySegmentUrl(rawUrl, contentType = '') {
  let url;
  try { url = new URL(rawUrl); } catch { return null; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (SKIP_HOST.test(url.hostname)) return null;
  if (/(?:^|[.-])ad-site(?:[.-]|$)/i.test(url.hostname) || /\/ad-site[-/]/i.test(url.pathname) || /~tplv-[a-z0-9]+-ttam-origin\.image/i.test(url.pathname)) {
    return null;
  }
  const extMatch = /\.([a-z0-9]{2,5})$/i.exec(url.pathname);
  let ext = extMatch ? extMatch[1].toLowerCase() : '';
  const isInit = INIT_SEGMENT.test(url.pathname);
  const type = String(contentType || '').toLowerCase().split(';')[0].trim();
  // Numbered chunk files in a whole-file container (seg-001.aac,
  // chunk_12.mp3, 0007.m4a) are segments too: as candidates they would be
  // one fragment mistaken for the whole audio file. Plain named files
  // (song.mp3) stay candidates.
  const numberedChunk = /^(?:m4a|aac|mp3|ogg|oga|opus|webm|mp4)$/.test(ext)
    && /(?:^|[/_-])(?:seg(?:ment)?|chunk|part|frag(?:ment)?)[-_]\d+\.[a-z0-9]+$/i
      .test(url.pathname)
    || /\/\d+\.(?:m4a|aac|mp3|ogg|oga|opus|webm|mp4)$/i.test(url.pathname);
  if (!SEGMENT_EXTS.has(ext) && !isInit && !numberedChunk) {
    const byType = SEGMENT_CONTENT_TYPES.find(([pattern]) => pattern.test(type));
    if (!byType) return null;
    ext = byType[1];
  }
  let score = 0;
  if (ext === 'cmfa') score += 10;       // CMAF audio fragment brand
  if (ext === 'cmfv') score -= 10;       // CMAF video fragment brand
  if (SEGMENT_AUDIO_TOKEN.test(url.pathname)) score += 6;
  if (SEGMENT_VIDEO_TOKEN.test(url.pathname)) score -= 6;
  if (/^audio\//.test(type)) score += 8;
  else if (/^video\//.test(type) && !/mp2t|iso\.segment/.test(type)) score -= 8;
  return {
    kind: 'segment',
    ext,
    isInit,
    audioHint: score >= 4 ? 'audio' : score <= -4 ? 'video' : 'unknown',
    score
  };
}

function compareEntries(a, b) {
  // Best first: kind, main frame before subframes, hint score, recency, hits.
  return (KIND_RANK[a.kind] - KIND_RANK[b.kind])
    || ((a.frameId === 0 ? 0 : 1) - (b.frameId === 0 ? 0 : 1))
    || (b.score - a.score)
    || (b.lastSeen - a.lastSeen)
    || (b.hits - a.hits);
}

/**
 * Bounded per-tab store of sniffed candidates. In-memory in the service
 * worker, mirrored to chrome.storage.session by background.js so a worker
 * restart between page load and Start does not lose the list. Signed URLs
 * therefore live only in session storage, expire with the TTL, and are
 * cleared on navigation / tab close — never persisted to disk storage.
 */
export class SniffStore {
  constructor({maxPerTab, maxSegmentsPerTab, maxTabs, ttlMs, now} = {}) {
    this.maxPerTab = maxPerTab ?? SNIFF_LIMITS.maxPerTab;
    this.maxSegmentsPerTab = maxSegmentsPerTab ?? SNIFF_LIMITS.maxSegmentsPerTab;
    this.maxTabs = maxTabs ?? SNIFF_LIMITS.maxTabs;
    this.ttlMs = ttlMs ?? SNIFF_LIMITS.ttlMs;
    this.now = now || (() => Date.now());
    this.tabs = new Map(); // tabId -> {pageUrl, updatedAt, entries, segments} (Maps by url)
  }

  #tab(tabId, create = false) {
    let tab = this.tabs.get(tabId);
    if (!tab && create) {
      tab = {pageUrl: '', updatedAt: this.now(), entries: new Map(), segments: new Map()};
      this.tabs.set(tabId, tab);
      // Bound total tabs: evict least-recently-updated (never the new one).
      while (this.tabs.size > this.maxTabs) {
        let oldestId = null;
        let oldestAt = Infinity;
        for (const [id, candidate] of this.tabs) {
          if (id !== tabId && candidate.updatedAt < oldestAt) {
            oldestAt = candidate.updatedAt;
            oldestId = id;
          }
        }
        if (oldestId === null) break;
        this.tabs.delete(oldestId);
      }
    }
    return tab || null;
  }

  #pruneTab(tab) {
    const cutoff = this.now() - this.ttlMs;
    for (const [url, entry] of tab.entries) {
      if (entry.lastSeen < cutoff) tab.entries.delete(url);
    }
    for (const [url, entry] of tab.segments) {
      if (entry.lastSeen < cutoff) tab.segments.delete(url);
    }
  }

  // Segment eviction protects what template inference needs: audio-hinted
  // and init observations first, then recency. Video-hinted observations
  // are the first to go (they exist only so the gate can refuse them).
  #evictSegments(tab) {
    const keepValue = (entry) =>
      (entry.audioHint === 'audio' ? 2 : entry.audioHint === 'unknown' ? 1 : 0)
      + (entry.isInit ? 2 : 0);
    while (tab.segments.size > this.maxSegmentsPerTab) {
      let victim = null;
      for (const entry of tab.segments.values()) {
        if (!victim || keepValue(entry) < keepValue(victim)
            || (keepValue(entry) === keepValue(victim)
              && entry.lastSeen < victim.lastSeen)) victim = entry;
      }
      if (!victim) break;
      tab.segments.delete(victim.url);
    }
  }

  #recordSegment(tab, url, classified, {contentType, frameId, at}) {
    const existing = tab.segments.get(url);
    if (existing) {
      existing.lastSeen = at;
      existing.hits += 1;
      if (contentType && !existing.contentType) {
        existing.contentType = String(contentType).split(';')[0].trim();
        existing.audioHint = classified.audioHint;
        existing.score = classified.score;
        existing.ext = classified.ext || existing.ext;
      }
      return {entry: {...existing}, added: false, segment: true};
    }
    const entry = {
      url,
      kind: 'segment',
      ext: classified.ext,
      isInit: classified.isInit,
      audioHint: classified.audioHint,
      contentType: String(contentType || '').split(';')[0].trim(),
      frameId: Number.isInteger(frameId) ? frameId : 0,
      score: classified.score,
      firstSeen: at,
      lastSeen: at,
      hits: 1
    };
    tab.segments.set(url, entry);
    this.#evictSegments(tab);
    if (!tab.segments.has(url)) return {entry: {...entry}, added: false, segment: true};
    return {entry: {...entry}, added: true, segment: true};
  }

  /**
   * record(tabId, {url, contentType, frameId, timeStamp}) ->
   *   {entry, added, segment?} | null   (null = not media at all)
   * Segment/init URLs return segment:true and land in the bounded
   * observation store, never in the candidate list. `added` is false for
   * a repeat sighting (hits/lastSeen refreshed), so callers can skip
   * re-persisting on every HLS playlist refetch / segment fetch.
   */
  record(tabId, {url, contentType = '', frameId = 0, timeStamp} = {}) {
    if (!Number.isInteger(tabId) || tabId < 0 || typeof url !== 'string') return null;
    const segment = classifySegmentUrl(url, contentType);
    const classified = segment ? null : classifySniffedUrl(url, contentType);
    if (!segment && !classified) return null;
    const at = Number.isFinite(timeStamp) ? timeStamp : this.now();
    const tab = this.#tab(tabId, true);
    this.#pruneTab(tab);
    tab.updatedAt = Math.max(tab.updatedAt, at);
    if (segment) return this.#recordSegment(tab, url, segment, {contentType, frameId, at});
    const existing = tab.entries.get(url);
    if (existing) {
      existing.lastSeen = at;
      existing.hits += 1;
      // A later sighting may carry the content-type the first one lacked.
      if (contentType && !existing.contentType) {
        existing.contentType = String(contentType).split(';')[0].trim();
        existing.kind = classified.kind;
        existing.ext = classified.ext || existing.ext;
        existing.score = classified.score;
      }
      return {entry: {...existing}, added: false};
    }
    const entry = {
      url,
      kind: classified.kind,
      ext: classified.ext,
      lang: classified.lang,
      contentType: String(contentType || '').split(';')[0].trim(),
      frameId: Number.isInteger(frameId) ? frameId : 0,
      score: classified.score,
      firstSeen: at,
      lastSeen: at,
      hits: 1
    };
    tab.entries.set(url, entry);
    if (tab.entries.size > this.maxPerTab) {
      const ranked = [...tab.entries.values()].sort(compareEntries);
      for (const victim of ranked.slice(this.maxPerTab)) tab.entries.delete(victim.url);
      if (!tab.entries.has(url)) return {entry: {...entry}, added: false}; // evicted itself
    }
    return {entry: {...entry}, added: true};
  }

  /** Ranked candidates for a tab, best first. Copies; safe to message. */
  list(tabId, limit = SNIFF_LIMITS.maxSentToOffscreen) {
    const tab = this.#tab(tabId);
    if (!tab) return [];
    this.#pruneTab(tab);
    return [...tab.entries.values()]
      .sort(compareEntries)
      .slice(0, Math.max(0, limit))
      .map((entry) => ({...entry}));
  }

  /**
   * Segment observations for a tab, best evidence first: audio-hinted and
   * init fragments before unknown/video, then recency. Copies; safe to
   * message. exact-segments.js consumes this list.
   */
  listSegments(tabId, limit = SNIFF_LIMITS.maxSentSegments) {
    const tab = this.#tab(tabId);
    if (!tab) return [];
    this.#pruneTab(tab);
    const rank = (entry) =>
      (entry.audioHint === 'audio' ? 0 : entry.audioHint === 'unknown' ? 1 : 2)
      - (entry.isInit ? 0.5 : 0);
    return [...tab.segments.values()]
      .sort((a, b) => rank(a) - rank(b) || b.lastSeen - a.lastSeen || b.hits - a.hits)
      .slice(0, Math.max(0, limit))
      .map((entry) => ({...entry}));
  }

  /**
   * Note the tab's top-level URL. A real navigation (path/search change,
   * hash-only ignored for SPA anchors) invalidates the previous video's
   * candidates. Returns true when entries were cleared.
   */
  setPage(tabId, pageUrl) {
    if (!Number.isInteger(tabId) || tabId < 0 || typeof pageUrl !== 'string') return false;
    const normalize = (value) => {
      try {
        const parsed = new URL(value);
        return `${parsed.origin}${parsed.pathname}${parsed.search}`;
      } catch { return value.split('#')[0]; }
    };
    const next = normalize(pageUrl);
    const tab = this.#tab(tabId, true);
    if (tab.pageUrl && tab.pageUrl !== next) {
      const had = tab.entries.size > 0 || tab.segments.size > 0;
      tab.entries.clear();
      tab.segments.clear();
      tab.pageUrl = next;
      tab.updatedAt = this.now();
      return had;
    }
    tab.pageUrl = next;
    return false;
  }

  clear(tabId) {
    return this.tabs.delete(tabId);
  }

  serialize() {
    const tabs = {};
    for (const [tabId, tab] of this.tabs) {
      this.#pruneTab(tab);
      if (!tab.entries.size && !tab.segments.size) continue;
      tabs[tabId] = {
        pageUrl: tab.pageUrl,
        updatedAt: tab.updatedAt,
        entries: [...tab.entries.values()],
        segments: [...tab.segments.values()]
      };
    }
    return {version: 1, tabs};
  }

  restore(data) {
    if (!data || data.version !== 1 || typeof data.tabs !== 'object') return;
    for (const [tabId, tab] of Object.entries(data.tabs)) {
      const id = Number(tabId);
      if (!Number.isInteger(id) || id < 0 || !Array.isArray(tab?.entries)) continue;
      // `segments` is optional: session data written before segment
      // observations existed restores as candidates-only.
      const restored = this.#tab(id, true);
      restored.pageUrl = String(tab.pageUrl || '');
      restored.updatedAt = Number(tab.updatedAt) || this.now();
      for (const entry of tab.entries.slice(0, this.maxPerTab)) {
        // Re-classify on restore: never trust a stored kind blindly.
        if (typeof entry?.url !== 'string') continue;
        const classified = classifySniffedUrl(entry.url, entry.contentType);
        if (!classified) continue;
        restored.entries.set(entry.url, {
          url: entry.url,
          kind: classified.kind,
          ext: classified.ext,
          lang: classified.lang,
          contentType: String(entry.contentType || ''),
          frameId: Number.isInteger(entry.frameId) ? entry.frameId : 0,
          score: classified.score,
          firstSeen: Number(entry.firstSeen) || this.now(),
          lastSeen: Number(entry.lastSeen) || this.now(),
          hits: Math.max(1, Number(entry.hits) || 1)
        });
      }
      for (const entry of (Array.isArray(tab.segments) ? tab.segments : [])
          .slice(0, this.maxSegmentsPerTab)) {
        if (typeof entry?.url !== 'string') continue;
        const classified = classifySegmentUrl(entry.url, entry.contentType);
        if (!classified) continue;
        restored.segments.set(entry.url, {
          url: entry.url,
          kind: 'segment',
          ext: classified.ext,
          isInit: classified.isInit,
          audioHint: classified.audioHint,
          contentType: String(entry.contentType || ''),
          frameId: Number.isInteger(entry.frameId) ? entry.frameId : 0,
          score: classified.score,
          firstSeen: Number(entry.firstSeen) || this.now(),
          lastSeen: Number(entry.lastSeen) || this.now(),
          hits: Math.max(1, Number(entry.hits) || 1)
        });
      }
      this.#pruneTab(restored);
      if (!restored.entries.size && !restored.segments.size) this.tabs.delete(id);
    }
  }
}

/**
 * mergeCandidates(probeCandidates, sniffedEntries, perKind = 3)
 * Merges the DOM probe's candidates ({url, kind:'hls'|'dash'|'direct',
 * origin:'media'|'sniffed'} — resource-timing) with webRequest-sniffed
 * entries into the single candidate list the offscreen ladder consumes.
 * Within each kind: the element's own src first, then network-sniffed
 * (ranked), then resource-timing leftovers. Bounded per kind so signed-URL
 * variants of one stream cannot retry forever. Network entries keep
 * origin 'sniffed' (the dashboard's existing label) and carry ext/lang
 * hints for the subtitle/audio rungs.
 */
export function mergeCandidates(probeCandidates = [], sniffedEntries = [], perKind = 3) {
  const kinds = ['subtitle', 'hls', 'dash', 'audio', 'direct'];
  const seen = new Set();
  const byKind = new Map(kinds.map((kind) => [kind, []]));
  const add = (candidate) => {
    const key = `${candidate?.kind}:${candidate?.url}`;
    if (!candidate?.url || seen.has(key) || !byKind.has(candidate.kind)) return;
    seen.add(key);
    byKind.get(candidate.kind).push(candidate);
  };
  for (const candidate of probeCandidates || []) {
    if (candidate?.origin === 'media') {
      add({
        url: candidate.url, kind: candidate.kind, origin: 'media',
        ...(candidate.referer ? {referer: candidate.referer} : {})
      });
    }
  }
  for (const entry of sniffedEntries || []) {
    add({
      url: entry.url, kind: entry.kind, origin: 'sniffed',
      ext: entry.ext || '', lang: entry.lang || ''
    });
    // A long .m4a/.webm audio file exceeds the whole-file Whisper cap;
    // give the ladder a direct-track twin (range-read audio samples) for
    // the same URL, tried only if the audio-file rung fails.
    if (entry.kind === 'audio' && (entry.ext === 'm4a' || entry.ext === 'webm')) {
      add({url: entry.url, kind: 'direct', origin: 'sniffed', ext: entry.ext, lang: ''});
    }
  }
  for (const candidate of probeCandidates || []) {
    if (candidate?.origin !== 'media') {
      add({
        url: candidate.url, kind: candidate.kind, origin: candidate.origin || 'sniffed',
        ...(candidate.referer ? {referer: candidate.referer} : {})
      });
    }
  }
  return kinds.flatMap((kind) => byKind.get(kind).slice(0, Math.max(0, perKind)));
}

// ---- subtitle track parsing (.vtt/.srt/.ttml/.dfxp/.ass/.ssa) -----------
// Minimal, dependency-free: timestamps + text only. Cue settings, NOTE /
// STYLE / REGION blocks, TTML head/style/layout and ASS override tags are
// dropped. Returns canonical exact cues
// {id, start, end, source, translated:''} in media seconds, sorted by
// start. parseSubtitleCues() auto-detects the format from content (the
// offscreen subtitle rung fetches extensionless/.xml tracks too, so the
// URL extension alone cannot be trusted); an explicit {format} hint
// ('ttml'|'dfxp'|'ass'|'ssa'|'vtt'|'srt') overrides detection.

function parseSubtitleTime(value) {
  const match = /^(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{1,3})$/.exec(String(value || '').trim());
  if (!match) return NaN;
  const [, hours, minutes, seconds, millis] = match;
  return Number(hours || 0) * 3600 + Number(minutes) * 60 + Number(seconds)
    + Number(millis.padEnd(3, '0')) / 1000;
}

const ENTITIES = {amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' '};

function decodeEntities(text) {
  return String(text).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, body) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X'
        ? parseInt(body.slice(2), 16)
        : Number(body.slice(1));
      return Number.isInteger(code) && code > 0 && code <= 0x10FFFF
        ? String.fromCodePoint(code)
        : whole;
    }
    return ENTITIES[body.toLowerCase()] ?? whole;
  });
}

function cleanCueText(text, {entities = true} = {}) {
  const decoded = entities ? decodeEntities(text) : String(text);
  return decoded.replace(/\s+/g, ' ').trim();
}

// Raw cues are {start, end, source} in encounter order; ids keep that
// order (sub:<start>:<index>) even though the result is time-sorted.
function finalizeCues(rawCues, maxCues) {
  const cues = [];
  for (const cue of rawCues) {
    if (cues.length >= maxCues) break;
    if (!Number.isFinite(cue.start) || !Number.isFinite(cue.end)
        || cue.end <= cue.start || !cue.source) continue;
    cues.push({
      id: `sub:${cue.start.toFixed(3)}:${cues.length}`,
      start: cue.start, end: cue.end, source: cue.source, translated: ''
    });
  }
  return cues.sort((a, b) => a.start - b.start || a.end - b.end);
}

function parseVttSrtCues(text, maxCues) {
  const raw = [];
  const blocks = String(text || '').replace(/^\uFEFF/, '').split(/\r?\n\r?\n/);
  for (const block of blocks) {
    if (raw.length >= maxCues) break;
    const lines = block.split(/\r?\n/);
    const timingAt = lines.findIndex((line) => line.includes('-->'));
    if (timingAt < 0) continue;
    const [startText, endText] = lines[timingAt].split('-->');
    const start = parseSubtitleTime(startText);
    const end = parseSubtitleTime(String(endText || '').trim().split(/\s+/)[0]);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
    const source = cleanCueText(lines.slice(timingAt + 1).join(' ').replace(/<[^>]*>/g, ''));
    if (source) raw.push({start, end, source});
  }
  return finalizeCues(raw, maxCues);
}

// ---- TTML / DFXP ----------------------------------------------------------
// Hand-rolled XML tokenizer (no DOMParser in the service worker or Node
// tests). Tolerant of namespaces, CDATA, comments, DOCTYPE and mildly
// malformed markup; only body/div/p timing + text are read.

function parseXmlTree(text) {
  const root = {name: '#root', attrs: {}, children: []};
  const stack = [root];
  const pushText = (value) => {
    if (value) stack[stack.length - 1].children.push(value);
  };
  let index = 0;
  while (index < text.length) {
    const lt = text.indexOf('<', index);
    if (lt < 0) { pushText(decodeEntities(text.slice(index))); break; }
    if (lt > index) pushText(decodeEntities(text.slice(index, lt)));
    if (text.startsWith('<!--', lt)) {
      const close = text.indexOf('-->', lt + 4);
      index = close < 0 ? text.length : close + 3;
    } else if (text.startsWith('<![CDATA[', lt)) {
      const close = text.indexOf(']]>', lt + 9);
      pushText(close < 0 ? text.slice(lt + 9) : text.slice(lt + 9, close));
      index = close < 0 ? text.length : close + 3;
    } else if (text.startsWith('<?', lt)) {
      const close = text.indexOf('?>', lt + 2);
      index = close < 0 ? text.length : close + 2;
    } else if (text.startsWith('<!', lt)) {
      // DOCTYPE / declarations; an internal subset [...] may contain '>'.
      const subset = text.indexOf('[', lt);
      const gt = text.indexOf('>', lt);
      if (subset >= 0 && (gt < 0 || subset < gt)) {
        const subsetEnd = text.indexOf(']>', subset);
        index = subsetEnd < 0 ? text.length : subsetEnd + 2;
      } else {
        index = gt < 0 ? text.length : gt + 1;
      }
    } else if (text.startsWith('</', lt)) {
      const gt = text.indexOf('>', lt);
      if (gt < 0) break;
      const name = text.slice(lt + 2, gt).trim().split(':').pop().toLowerCase();
      for (let depth = stack.length - 1; depth > 0; depth -= 1) {
        if (stack[depth].name === name) { stack.length = depth; break; }
      }
      index = gt + 1;
    } else {
      // Start tag: scan to '>' respecting quoted attribute values.
      let cursor = lt + 1;
      let quote = '';
      while (cursor < text.length) {
        const char = text[cursor];
        if (quote) { if (char === quote) quote = ''; }
        else if (char === '"' || char === "'") quote = char;
        else if (char === '>') break;
        cursor += 1;
      }
      if (cursor >= text.length) break;
      const inner = text.slice(lt + 1, cursor);
      const selfClosing = /\/\s*$/.test(inner);
      const nameMatch = /^([^\s/>]+)/.exec(inner);
      if (nameMatch) {
        const node = {
          name: nameMatch[1].split(':').pop().toLowerCase(),
          attrs: {},
          children: []
        };
        const attrPattern = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
        let attr;
        while ((attr = attrPattern.exec(inner)) !== null) {
          node.attrs[attr[1].toLowerCase()] = decodeEntities(attr[2] ?? attr[3] ?? '');
        }
        stack[stack.length - 1].children.push(node);
        if (!selfClosing) stack.push(node);
      }
      index = cursor + 1;
    }
  }
  return root;
}

function xmlAttr(node, localName) {
  if (node.attrs[localName] !== undefined) return node.attrs[localName];
  for (const [name, value] of Object.entries(node.attrs)) {
    if (name.split(':').pop() === localName) return value;
  }
  return undefined;
}

// TTML time expressions: clock HH:MM:SS(.mmm|:FF(.sub)), MM:SS.mmm, and
// offset 1.5s / 500ms / 2m / 1h / 30f (frames) / 10t (ticks). A bare
// number is read as seconds (non-spec, seen in the wild).
function parseTtmlTime(value, {frameRate = 30, tickRate = 1} = {}) {
  const text = String(value ?? '').trim();
  if (!text) return NaN;
  const offset = /^(\d+(?:\.\d+)?)(h|ms|m|s|f|t)$/.exec(text);
  if (offset) {
    const amount = Number(offset[1]);
    const unit = offset[2];
    if (unit === 'h') return amount * 3600;
    if (unit === 'm') return amount * 60;
    if (unit === 's') return amount;
    if (unit === 'ms') return amount / 1000;
    if (unit === 'f') return frameRate > 0 ? amount / frameRate : NaN;
    return tickRate > 0 ? amount / tickRate : NaN;
  }
  let match = /^(\d+):(\d{1,2}):(\d{2}):(\d{1,3})(?:\.\d+)?$/.exec(text);
  if (match) { // HH:MM:SS:FF frames
    const [, hours, minutes, seconds, frames] = match;
    return Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds)
      + (frameRate > 0 ? Number(frames) / frameRate : 0);
  }
  match = /^(?:(\d+):)?(\d{1,2}):(\d{2})(?:\.(\d+))?$/.exec(text);
  if (match) {
    const [, hours, minutes, seconds, fraction] = match;
    return Number(hours || 0) * 3600 + Number(minutes) * 60 + Number(seconds)
      + (fraction ? Number(`0.${fraction}`) : 0);
  }
  return /^\d+(?:\.\d+)?$/.test(text) ? Number(text) : NaN;
}

const TTML_SKIP_ELEMENTS = new Set([
  'head', 'metadata', 'style', 'styling', 'layout', 'region', 'title',
  'desc', 'data', 'image', 'audio', 'initial', 'set', 'animate'
]);

function ttmlText(node) {
  let out = '';
  for (const child of node.children) {
    if (typeof child === 'string') out += child;
    else if (child.name === 'br') out += ' ';
    else if (!TTML_SKIP_ELEMENTS.has(child.name)) out += ttmlText(child);
  }
  return out;
}

function ttmlHasDescendant(node, name) {
  return node.children.some((child) => typeof child !== 'string'
    && (child.name === name || ttmlHasDescendant(child, name)));
}

export function parseTtmlCues(text, {maxCues = 10000} = {}) {
  const tree = parseXmlTree(String(text || '').replace(/^\uFEFF/, ''));
  const tt = tree.children.find((child) => typeof child !== 'string' && child.name === 'tt')
    || tree;
  let frameRate = Number(xmlAttr(tt, 'framerate')) || 30;
  const multiplier = /^(\d+)\s+(\d+)$/.exec(String(xmlAttr(tt, 'frameratemultiplier') || ''));
  if (multiplier && Number(multiplier[2]) > 0) {
    frameRate *= Number(multiplier[1]) / Number(multiplier[2]);
  }
  const timing = {frameRate, tickRate: Number(xmlAttr(tt, 'tickrate')) || 1};
  const raw = [];

  // SMIL-style timing: begin/end are offsets from the container base
  // (parent begin for par containers; previous sibling end for seq),
  // dur is relative to the element's own begin. Missing end/dur inherits
  // the container end (possibly indefinite, filled in afterwards).
  const walk = (node, base, containerEnd) => {
    if (raw.length >= maxCues) return containerEnd;
    const beginOffset = parseTtmlTime(xmlAttr(node, 'begin'), timing);
    const start = base + (Number.isFinite(beginOffset) ? beginOffset : 0);
    const endOffset = parseTtmlTime(xmlAttr(node, 'end'), timing);
    const dur = parseTtmlTime(xmlAttr(node, 'dur'), timing);
    let end = Number.isFinite(endOffset) ? base + endOffset : Infinity;
    if (Number.isFinite(dur)) end = Math.min(end, start + dur);
    if (!Number.isFinite(end)) end = containerEnd;
    end = Math.min(end, containerEnd);

    if (node.name === 'p') {
      const source = cleanCueText(ttmlText(node));
      if (source) raw.push({start, end, source});
      return end;
    }
    if (TTML_SKIP_ELEMENTS.has(node.name)) return end;
    // A div/body carrying text but no <p> descendant is itself the cue
    // (some EBU-TT/DFXP writers skip the <p> level) — but only when it
    // holds inline content directly; a wrapper around timed child divs
    // must be walked so each child keeps its own timing.
    const hasBlockChild = node.children.some((child) => typeof child !== 'string'
      && ['div', 'body', 'p'].includes(child.name));
    if ((node.name === 'div' || node.name === 'body')
        && !hasBlockChild && !ttmlHasDescendant(node, 'p')) {
      const source = cleanCueText(ttmlText(node));
      if (source) raw.push({start, end, source});
      return end;
    }
    const sequential = String(xmlAttr(node, 'timecontainer') || '').toLowerCase() === 'seq';
    let siblingBase = start;
    for (const child of node.children) {
      if (typeof child === 'string') continue;
      const childEnd = walk(child, sequential ? siblingBase : start, end);
      if (sequential && Number.isFinite(childEnd)) siblingBase = childEnd;
    }
    return end;
  };
  for (const child of tt.children) {
    if (typeof child !== 'string' && child.name === 'body') walk(child, 0, Infinity);
  }
  if (!raw.length) { // fragment without <body>: walk whatever is there
    for (const child of tt.children) {
      if (typeof child !== 'string') walk(child, 0, Infinity);
    }
  }

  // Indefinite ends (begin-only cues): end at the next cue, capped, so
  // the coverage/translation guards downstream see a sane duration.
  const ordered = [...raw].sort((a, b) => a.start - b.start);
  ordered.forEach((cue, index) => {
    if (Number.isFinite(cue.end)) return;
    const next = ordered[index + 1]?.start;
    cue.end = Number.isFinite(next) && next > cue.start
      ? Math.min(next, cue.start + 7)
      : cue.start + 4;
  });
  return finalizeCues(raw, maxCues);
}

export const parseDfxpCues = parseTtmlCues;

// ---- ASS / SSA ------------------------------------------------------------
// [Events] Format: defines the Dialogue: field order; Text is last and
// may contain commas. Override blocks {...}, \N/\n/\h and drawing-mode
// vector commands ({\p1}...{\p0}) are stripped. Comment: lines skipped.

const ASS_DEFAULT_FORMAT = [
  'layer', 'start', 'end', 'style', 'name',
  'marginl', 'marginr', 'marginv', 'effect', 'text'
];

function cleanAssText(text) {
  // Protect literal \{ \} escapes from override-block stripping.
  let out = String(text).replace(/\\\{/g, '\uE000').replace(/\\\}/g, '\uE001');
  let drawing = false;
  out = out.replace(/\{[^}]*\}|[^{]+/g, (chunk) => {
    if (chunk[0] === '{') {
      const draw = /\\p(\d+)/.exec(chunk);
      if (draw) drawing = Number(draw[1]) > 0;
      return '';
    }
    return drawing ? '' : chunk;
  });
  return cleanCueText(
    out.replace(/\\[Nn]/g, ' ').replace(/\\h/g, ' ')
      .replace(/\uE000/g, '{').replace(/\uE001/g, '}'),
    {entities: false}
  );
}

export function parseAssCues(text, {maxCues = 10000} = {}) {
  const raw = [];
  let format = ASS_DEFAULT_FORMAT;
  let inEvents = false;
  let sawSection = false;
  for (const line of String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    if (raw.length >= maxCues) break;
    const section = /^\s*\[([^\]]+)\]\s*$/.exec(line);
    if (section) {
      sawSection = true;
      inEvents = section[1].trim().toLowerCase() === 'events';
      continue;
    }
    // Tolerate headerless fragments (Dialogue: lines with no sections).
    if (sawSection && !inEvents) continue;
    const formatLine = /^\s*Format\s*:\s*(.+)$/i.exec(line);
    if (formatLine && inEvents) {
      const fields = formatLine[1].split(',').map((field) => field.trim().toLowerCase());
      if (fields.includes('start') && fields.includes('end') && fields.includes('text')) {
        format = fields;
      }
      continue;
    }
    const dialogue = /^\s*Dialogue\s*:\s?(.*)$/i.exec(line);
    if (!dialogue) continue;
    const parts = dialogue[1].split(',');
    if (parts.length > format.length) {
      parts.splice(format.length - 1, parts.length - format.length + 1,
        parts.slice(format.length - 1).join(','));
    }
    const field = (name) => {
      const at = format.indexOf(name);
      return at >= 0 && at < parts.length ? parts[at] : '';
    };
    const start = parseSubtitleTime(field('start'));
    const end = parseSubtitleTime(field('end'));
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
    const source = cleanAssText(field('text'));
    if (source) raw.push({start, end, source});
  }
  return finalizeCues(raw, maxCues);
}

export const parseSsaCues = parseAssCues;

// ---- format detection + dispatch ------------------------------------------

export function detectSubtitleFormat(text) {
  const sample = String(text || '').replace(/^\uFEFF/, '').slice(0, 8192);
  const trimmed = sample.trimStart();
  if (trimmed.startsWith('<')) {
    if (/<(?:[a-z][\w-]*:)?tt[\s>]/i.test(sample)
        || /xmlns(?::[a-z][\w-]*)?\s*=\s*["'][^"']*ttml/i.test(sample)
        || /<(?:[a-z][\w-]*:)?p\s[^>]*\bbegin\s*=/i.test(sample)) {
      return 'ttml';
    }
    if (/<sami\b/i.test(sample) || /<sync\b[^>]*\bstart\s*=/i.test(sample)) {
      return 'sami';
    }
  }
  if ((trimmed.startsWith('{') || trimmed.startsWith('['))
      && /"(?:segments|events|captions|startTime|tStartMs|start)"/.test(sample)) {
    return 'timed-json';
  }
  if (/\[Script Info\]/i.test(sample)
      || /^\s*\[Events\]/im.test(sample)
      || /^Dialogue\s*:\s*\d+\s*,\s*\d+:\d{2}:\d{2}/im.test(sample)) {
    return 'ass';
  }
  if (sample.includes('-->')) return 'vtt';
  if (/^(?:\d+:)?\d{1,2}:\d{2}[.,]\d{1,3}\s*,\s*(?:\d+:)?\d{1,2}:\d{2}[.,]\d{1,3}\s*$/m.test(sample)) {
    return 'sbv';
  }
  if (/^\{\d+\}\{\d+\}.+/m.test(sample)) return 'sub';
  if (/^\[\d+\]\[\d+\].+/m.test(sample)) return 'mpl2';
  if (/^\[\d{1,3}:\d{2}(?:[.:]\d{1,3})?\].+/m.test(sample)) return 'lrc';
  return '';
}

const FORMAT_ALIASES = {
  ttml: 'ttml', dfxp: 'ttml', imsc: 'ttml', imsc1: 'ttml', xml: 'ttml',
  ass: 'ass', ssa: 'ass', vtt: 'vtt', srt: 'vtt',
  sbv: 'sbv', lrc: 'lrc', sami: 'sami', smi: 'sami',
  sub: 'sub', mpl2: 'mpl2', json: 'timed-json', json3: 'timed-json', 'timed-json': 'timed-json'
};

export function isThumbnailSpriteTrack(cues, rawUrl = '') {
  const list = Array.isArray(cues) ? cues : [];
  if (!list.length) return false;
  let spriteHits = 0;
  for (const cue of list) {
    const text = String(cue?.source ?? cue?.text ?? '').trim();
    if (!text) continue;
    if (/#xywh=\d+,\d+,\d+,\d+/i.test(text)
        || /^data:image\//i.test(text)
        || /(?:^|[/?])\S+\.(?:jpe?g|png|webp|gif|avif|bmp)(?:[#?]\S*)?$/i.test(text)) {
      spriteHits += 1;
    }
  }
  if (spriteHits / list.length >= 0.6) return true;
  if (rawUrl && /(?:^|[/_-])(?:thumbs?|thumbnails?|sprites?|storyboard|seek[-_]?preview)(?:[._/-]|$)/i.test(rawUrl)) {
    return spriteHits > 0;
  }
  return false;
}

export function parseSubtitleCues(text, {maxCues = 10000, format = '', fps = 23.976} = {}) {
  const kind = FORMAT_ALIASES[String(format || '').toLowerCase().replace(/^\./, '')]
    || detectSubtitleFormat(text);
  if (kind === 'ttml') return parseTtmlCues(text, {maxCues});
  if (kind === 'ass') return parseAssCues(text, {maxCues});
  if (kind === 'sbv') return parseSbvCues(text, {maxCues});
  if (kind === 'lrc') return parseLrcCues(text, {maxCues});
  if (kind === 'sami') return parseSamiCues(text, {maxCues});
  if (kind === 'sub') return parseMicroDvdCues(text, {maxCues, fps});
  if (kind === 'mpl2') return parseMpl2Cues(text, {maxCues});
  if (kind === 'timed-json') return parseTimedJsonCues(text, {maxCues});
  if (!kind) return [];
  return parseVttSrtCues(text, maxCues);
}
