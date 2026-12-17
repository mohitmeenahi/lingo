// Lingo player-config extraction — pure logic (no chrome.* APIs).
//
// page-player-probe.js (MAIN world) reads JWPlayer / Video.js / hls.js /
// Dash.js / Shaka configs, DOM textTracks cues, iframe embed srcs,
// fetch/XHR-observed manifest URLs and cloned .m3u8/.mpd manifest
// BODIES (the page already fetched them; re-fetching from the ladder
// can fail on signed/cookie/IP-bound URLs the page fetch satisfied),
// then postMessages them to
// player-probe-bridge.js, which relays them to background.js. Everything
// arriving here is UNTRUSTED page data (any page script can forge the
// message), so this module is the trust boundary: strict shape checks,
// hard caps, http(s) only, and kind classification through
// media-sniff.mjs (which already refuses segment URLs and
// googlevideo/YouTube hosts — a sniffed googlevideo URL could be a
// video itag, which must never be downloaded). Harvested cues and
// track metadata get the same treatment: bounded counts, numeric
// timing sanity, tag/control stripping — a forged payload can waste
// at most the capped slots, never inject markup or unbounded text.
//
// Output candidates share the exact-ladder shape {url, kind, origin,
// ext, lang} with origin 'player': within a kind they rank after the
// media element's own src ('media') and before network-sniffed URLs
// ('sniffed'), because a player config names the intended source and
// its caption tracks directly. Kind 'dash' (.mpd) feeds the DASH
// audio-AdaptationSet rung in offscreen (exact-dash.js).

import {classifySniffedUrl} from './media-sniff.mjs';

export const PLAYER_CONFIG_LIMITS = Object.freeze({
  maxEntries: 96,       // raw entries accepted from one payload
  maxCandidates: 24,    // normalized candidates kept per frame payload
  maxEmbeds: 16,
  maxUrlLength: 4096,
  maxTabs: 32,
  ttlMs: 30 * 60 * 1000,
  maxTracks: 64,        // track-metadata rows per payload / tab union
  maxCueTracks: 8,      // harvested DOM text tracks per payload / union
  maxCuesPerTrack: 2000,
  maxCuesTotal: 4000,
  maxCueTextLength: 512,
  maxManifests: 8,      // cloned manifest bodies per payload / tab union
  maxManifestBodyBytes: 512 * 1024 // per body, UTF-8 bytes; oversize drops whole
});

const PLAYERS = new Set([
  'jwplayer', 'videojs', 'hlsjs', 'dashjs', 'shaka', 'media', 'fetch', 'xhr'
]);
const ROLES = new Set(['source', 'caption', 'audio', 'manifest']);
const TRACK_KINDS = new Set([
  'audio', 'text', 'subtitle', 'caption', 'video', 'variant'
]);
// Mirrors media-sniff.mjs SKIP_HOST (not exported): hosts owned by
// another ladder or by Lingo itself. Applied even when a type hint
// would otherwise classify an extensionless URL.
const SKIP_HOST = /(?:^|\.)(?:googlevideo\.com|youtube\.com|youtu\.be|googleapis\.com|groq\.com|doubleclick\.net|googlesyndication\.com|googleadservices\.com|moatads\.com|taboola\.com|outbrain\.com|criteo\.com|amazon-adsystem\.com|adnxs\.com|adsrvr\.org|rubiconproject\.com|pubmatic\.com)$/i;
const isAdUrl = (u) => /(?:^|[.-])ad-site(?:[.-]|$)/i.test(u.hostname)
  || /\/ad-site[-/]|~tplv-[a-z0-9]+-ttam-origin\.image/i.test(u.pathname);
const SEGMENT_EXT = /\.(?:ts|m2ts|m4s|cmfv|cmfa|frag|part)(?:[?#]|$)/i;

// Player-declared type hints for extensionless URLs. JWPlayer sources
// use bare names ('hls', 'dash', 'mp4', 'aac'); Video.js/hls.js use
// MIME types. Only consulted when the URL extension said nothing.
const TYPE_HINT_KIND = new Map([
  ['hls', 'hls'], ['application/x-mpegurl', 'hls'],
  ['application/vnd.apple.mpegurl', 'hls'], ['audio/mpegurl', 'hls'],
  ['audio/x-mpegurl', 'hls'],
  ['dash', 'dash'], ['application/dash+xml', 'dash'],
  ['mp4', 'direct'], ['video/mp4', 'direct'], ['video/webm', 'direct'],
  ['mov', 'direct'], ['video/quicktime', 'direct'],
  ['aac', 'audio'], ['audio/aac', 'audio'], ['mp3', 'audio'],
  ['audio/mpeg', 'audio'], ['m4a', 'audio'], ['audio/mp4', 'audio'],
  ['audio/x-m4a', 'audio'], ['ogg', 'audio'], ['audio/ogg', 'audio'],
  ['opus', 'audio'], ['audio/opus', 'audio'],
  ['vtt', 'subtitle'], ['text/vtt', 'subtitle'],
  ['srt', 'subtitle'], ['application/x-subrip', 'subtitle'],
  ['ttml', 'subtitle'], ['application/ttml+xml', 'subtitle'],
  ['dfxp', 'subtitle'], ['application/x-dfxp+xml', 'subtitle'],
  ['ass', 'subtitle'], ['application/x-ass', 'subtitle'],
  ['text/x-ass', 'subtitle'],
  ['ssa', 'subtitle'], ['application/x-ssa', 'subtitle'],
  ['text/x-ssa', 'subtitle']
]);

// Bare type hints that are also file extensions, so an extensionless
// caption URL still carries its format in `ext` for the subtitle rung.
const HINT_EXTS = new Set([
  'vtt', 'srt', 'ttml', 'dfxp', 'ass', 'ssa',
  'mp4', 'mov', 'aac', 'mp3', 'm4a', 'ogg', 'opus'
]);

function cleanToken(value, max, pattern) {
  const text = typeof value === 'string' ? value.slice(0, max) : '';
  return pattern.test(text) ? text : '';
}

function cleanLang(value) {
  const match = /^([a-zA-Z]{2,3})(?:-[a-zA-Z]{2,4})?$/.exec(
    typeof value === 'string' ? value.trim() : '');
  return match ? match[1].toLowerCase() : '';
}

// Free-text label (track name): printable, no markup/control chars.
function cleanLabel(value) {
  return (typeof value === 'string' ? value : '')
    .replace(/[<>\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 64);
}

function boundedInt(value, max) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.min(Math.round(n), max) : 0;
}

/**
 * normalizeTrackMeta(rawTracks) -> validated track-metadata rows
 * [{player, kind, lang, label, codec, mime, bandwidth, width, height,
 *   active, isDefault}] — Dash.js/Shaka/hls.js/Video.js tracks that
 * carry no URL of their own. Unknown player/kind rows are dropped.
 */
export function normalizeTrackMeta(rawTracks) {
  const out = [];
  const seen = new Set();
  for (const raw of (Array.isArray(rawTracks) ? rawTracks : [])
      .slice(0, PLAYER_CONFIG_LIMITS.maxTracks * 2)) {
    if (!raw || typeof raw !== 'object'
        || !PLAYERS.has(raw.player) || !TRACK_KINDS.has(raw.kind)) continue;
    const row = {
      player: raw.player,
      kind: raw.kind,
      lang: cleanLang(raw.lang),
      label: cleanLabel(raw.label),
      codec: cleanToken(raw.codec, 64, /^[a-zA-Z0-9][a-zA-Z0-9.,_-]*$/),
      mime: cleanToken(raw.mime, 64, /^[a-z]+\/[a-z0-9.+-]+$/i),
      bandwidth: boundedInt(raw.bandwidth, 100000000),
      width: boundedInt(raw.width, 16384),
      height: boundedInt(raw.height, 16384),
      active: raw.active === true,
      isDefault: raw.isDefault === true
    };
    const key = JSON.stringify(row);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(row);
    if (out.length >= PLAYER_CONFIG_LIMITS.maxTracks) break;
  }
  return out;
}

function cleanCueText(value) {
  return (typeof value === 'string' ? value : '')
    .replace(/<[^>]*>/g, '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, PLAYER_CONFIG_LIMITS.maxCueTextLength);
}

/**
 * normalizeCueTracks(rawCueTracks) -> validated harvested cue tracks
 * [{kind:'subtitles'|'captions', lang, label, mode, cues:[{start, end,
 *   text}]}] sorted + deduped per track, hard-capped in track count,
 * cues per track and cues total. Timing must be finite numbers with
 * 0 <= start < end <= 24h and duration <= 1h; anything else drops.
 */
export function normalizeCueTracks(rawCueTracks) {
  const out = [];
  const seenTracks = new Set();
  let total = 0;
  for (const raw of (Array.isArray(rawCueTracks) ? rawCueTracks : [])
      .slice(0, PLAYER_CONFIG_LIMITS.maxCueTracks * 2)) {
    if (out.length >= PLAYER_CONFIG_LIMITS.maxCueTracks
        || total >= PLAYER_CONFIG_LIMITS.maxCuesTotal) break;
    if (!raw || typeof raw !== 'object'
        || (raw.kind !== 'subtitles' && raw.kind !== 'captions')
        || !Array.isArray(raw.cues)) continue;
    const cues = [];
    const seenCues = new Set();
    for (const rawCue of raw.cues
        .slice(0, PLAYER_CONFIG_LIMITS.maxCuesPerTrack)) {
      if (!rawCue || typeof rawCue !== 'object') continue;
      const {start, end} = rawCue;
      if (typeof start !== 'number' || typeof end !== 'number'
          || !Number.isFinite(start) || !Number.isFinite(end)
          || start < 0 || end <= start || end > 86400
          || end - start > 3600) continue;
      const text = cleanCueText(rawCue.text);
      if (!text) continue;
      const key = `${start.toFixed(3)}|${end.toFixed(3)}|${text}`;
      if (seenCues.has(key)) continue;
      seenCues.add(key);
      cues.push({start, end, text});
    }
    if (!cues.length) continue;
    cues.sort((a, b) => a.start - b.start || a.end - b.end);
    const kept = cues.slice(0, PLAYER_CONFIG_LIMITS.maxCuesTotal - total);
    const row = {
      kind: raw.kind,
      lang: cleanLang(raw.lang),
      label: cleanLabel(raw.label),
      mode: raw.mode === 'showing' ? 'showing' : 'hidden',
      cues: kept
    };
    const trackKey = [row.kind, row.lang, row.label, kept.length,
      kept[0].start.toFixed(3), kept[kept.length - 1].end.toFixed(3)].join('|');
    if (seenTracks.has(trackKey)) continue;
    seenTracks.add(trackKey);
    total += kept.length;
    out.push(row);
  }
  return out;
}

function resolveHttpUrl(raw, base) {
  if (typeof raw !== 'string' || !raw || raw.length > PLAYER_CONFIG_LIMITS.maxUrlLength) {
    return null;
  }
  let url;
  try { url = new URL(raw, base || undefined); } catch { return null; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  return url;
}

const MANIFEST_KINDS = new Set(['hls', 'dash']);
// C0 controls other than tab/CR/LF (and DEL) prove the body is not the
// text playlist/MPD it claims to be. Body is otherwise kept verbatim:
// relative segment/rendition URIs, comments and whitespace are load-
// bearing for the HLS/DASH parsers, so nothing is stripped.
const MANIFEST_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

function manifestBodyValid(kind, body) {
  if (typeof body !== 'string' || !body
      || body.length > PLAYER_CONFIG_LIMITS.maxManifestBodyBytes
      || MANIFEST_CONTROL.test(body)) return false;
  // Char length <= cap does not imply byte length <= cap (multibyte).
  // Encode only when it could possibly exceed: <= cap/4 chars is at
  // most cap bytes even at 4 bytes/char (surrogate pairs: 2 chars).
  if (body.length > PLAYER_CONFIG_LIMITS.maxManifestBodyBytes / 4
      && new TextEncoder().encode(body).length
        > PLAYER_CONFIG_LIMITS.maxManifestBodyBytes) return false;
  if (kind === 'hls') {
    // First line must be #EXTM3U (optional BOM); a body merely
    // CONTAINING it later is not a playlist.
    const text = body.charCodeAt(0) === 0xfeff ? body.slice(1) : body;
    return text === '#EXTM3U' || text.startsWith('#EXTM3U\n')
      || text.startsWith('#EXTM3U\r');
  }
  // DASH: an <MPD element must be present (XML prolog/comments/DOCTYPE
  // may precede it). '<MPD' followed by space, '>' or newline only, so
  // '<MPDX' junk does not pass.
  return /<MPD[\s>]/.test(body);
}

/**
 * normalizeManifests(rawManifests, pageUrl) -> validated cloned bodies
 * [{url, kind:'hls'|'dash', body}] — exactly that shape, body verbatim.
 * http(s) only, skip-host/segment URLs refused like candidates, kind
 * must agree with a .m3u8/.mpd extension when present (extensionless
 * URLs trust the declared kind, which the body check then proves),
 * body <=512KiB UTF-8 and self-identifying (#EXTM3U first line /
 * <MPD element). Deduped by url (newest body wins, first-seen order),
 * capped at maxManifests. Oversize/invalid bodies drop whole — never
 * truncated, a cut playlist parses as a shorter, wrong one.
 */
export function normalizeManifests(rawManifests, pageUrl = '') {
  const byUrl = new Map();
  for (const raw of (Array.isArray(rawManifests) ? rawManifests : [])
      .slice(0, PLAYER_CONFIG_LIMITS.maxManifests * 4)) {
    if (!raw || typeof raw !== 'object' || !MANIFEST_KINDS.has(raw.kind)) continue;
    const url = resolveHttpUrl(raw.url, pageUrl);
    if (!url || SKIP_HOST.test(url.hostname) || isAdUrl(url)
        || SEGMENT_EXT.test(url.pathname)) continue;
    const extKind = /\.m3u8$/i.test(url.pathname) ? 'hls'
      : /\.mpd$/i.test(url.pathname) ? 'dash' : '';
    if (extKind && extKind !== raw.kind) continue;
    if (!manifestBodyValid(raw.kind, raw.body)) continue;
    if (!byUrl.has(url.href) && byUrl.size >= PLAYER_CONFIG_LIMITS.maxManifests) {
      continue;
    }
    byUrl.set(url.href, {url: url.href, kind: raw.kind, body: raw.body});
  }
  return [...byUrl.values()];
}

/**
 * classifyPlayerEntry(entry, pageUrl) -> candidate | null
 * Candidate: {url, kind:'subtitle'|'hls'|'audio'|'direct'|'dash',
 * origin:'player', ext, lang, player, via, drm}
 */
export function classifyPlayerEntry(entry, pageUrl = '') {
  if (!entry || typeof entry !== 'object') return null;
  const url = resolveHttpUrl(entry.url, pageUrl);
  if (!url || SKIP_HOST.test(url.hostname) || isAdUrl(url) || SEGMENT_EXT.test(url.pathname)) return null;
  const role = ROLES.has(entry.role) ? entry.role : 'source';
  const typeToken = String(entry.type || '').toLowerCase().split(';')[0].trim();
  const typeHint = TYPE_HINT_KIND.get(typeToken) || '';

  let kind = '';
  let ext = '';
  let lang = '';
  if (/\.mpd$/i.test(url.pathname)) {
    kind = 'dash';
    ext = 'mpd';
  } else {
    const classified = classifySniffedUrl(url.href, entry.type);
    if (classified) {
      kind = classified.kind;
      ext = classified.ext;
      lang = classified.lang;
    } else if (typeHint) {
      kind = typeHint;
      if (HINT_EXTS.has(typeToken)) ext = typeToken;
    } else if (role === 'manifest'
        && (entry.player === 'hlsjs' || entry.player === 'videojs'
          || entry.player === 'dashjs')) {
      // Extensionless manifest from a player that only speaks one
      // protocol. Shaka speaks both, so it needs the load() mimeType
      // hint above; without one the URL stays unclassified.
      kind = entry.player === 'dashjs' ? 'dash' : 'hls';
    } else if (role === 'caption') {
      // Extensionless (or .xml — commonly TTML/DFXP) caption track from
      // a player config: try it as a subtitle; the ladder's parse +
      // coverage guards reject non-cues. .ttml/.dfxp/.ass/.ssa classify
      // by extension above and never reach this fallback.
      kind = 'subtitle';
    } else if (role === 'audio') {
      kind = 'audio';
    } else {
      return null;
    }
  }
  // A caption-role entry that classified as media is a mislabelled
  // source, not a subtitle; keep the classified kind (never fetch a
  // media file through the subtitle rung).
  return {
    url: url.href,
    kind,
    origin: 'player',
    ext,
    lang: cleanLang(entry.lang) || lang || '',
    player: PLAYERS.has(entry.player) ? entry.player : 'media',
    via: cleanToken(entry.via, 24, /^[a-z][a-z-]*$/),
    drm: entry.drm === true
  };
}

const EMBED_PLATFORMS = [
  ['youtube', /(?:^|\.)(?:youtube\.com|youtube-nocookie\.com)$/i],
  ['vimeo', /(?:^|\.)(?:player\.vimeo\.com|vimeo\.com)$/i],
  ['dailymotion', /(?:^|\.)(?:dailymotion\.com|dai\.ly)$/i],
  ['twitch', /(?:^|\.)(?:player\.twitch\.tv|twitch\.tv)$/i],
  ['facebook', /(?:^|\.)(?:facebook\.com|fb\.watch)$/i]
];

export function classifyEmbed(rawSrc, pageUrl = '') {
  const url = resolveHttpUrl(rawSrc, pageUrl);
  if (!url) return null;
  const platform = EMBED_PLATFORMS.find(([, pattern]) => pattern.test(url.hostname))?.[0]
    || 'other';
  return {src: url.href, platform, host: url.hostname};
}

/**
 * normalizePlayerPayload(payload, {pageUrl}) ->
 *   {candidates, embeds, players, tracks, cueTracks, manifests,
 *    signals, pageUrl} | null
 * manifests: [{url, kind:'hls'|'dash', body}] cloned by the probe's
 * fetch/XHR hook (see normalizeManifests). Each also yields a ladder
 * candidate (player 'fetch', via 'manifest-body') when entries did
 * not already carry that URL, so body-only discoveries still rank.
 * Null only when the payload shape is not a player-config payload at
 * all; an empty-but-valid payload normalizes to empty lists. Wire
 * version 1 is what the current bridge forwards (v2 probe fields are
 * additive); version 2 is accepted for a future bridge bump.
 */
export function normalizePlayerPayload(payload, {pageUrl = ''} = {}) {
  if (!payload || typeof payload !== 'object'
      || payload.__lingo !== 'player-config'
      || (payload.version !== 1 && payload.version !== 2)
      || !Array.isArray(payload.entries)) {
    return null;
  }
  const base = resolveHttpUrl(payload.pageUrl, pageUrl)?.href || pageUrl || '';
  const candidates = [];
  const seen = new Set();
  for (const entry of payload.entries.slice(0, PLAYER_CONFIG_LIMITS.maxEntries)) {
    const candidate = classifyPlayerEntry(entry, base);
    if (!candidate) continue;
    const key = `${candidate.kind}:${candidate.url}`;
    if (seen.has(key)) continue;
    seen.add(key);
    candidates.push(candidate);
    if (candidates.length >= PLAYER_CONFIG_LIMITS.maxCandidates) break;
  }
  const manifests = normalizeManifests(payload.manifests, base);
  for (const manifest of manifests) {
    if (candidates.length >= PLAYER_CONFIG_LIMITS.maxCandidates) break;
    const candidate = classifyPlayerEntry({
      url: manifest.url, player: 'fetch', via: 'manifest-body',
      role: 'manifest', type: manifest.kind
    }, base);
    if (!candidate) continue;
    const key = `${candidate.kind}:${candidate.url}`;
    if (seen.has(key)) continue;
    seen.add(key);
    candidates.push(candidate);
  }
  const embeds = [];
  const seenEmbeds = new Set();
  for (const raw of (Array.isArray(payload.embeds) ? payload.embeds : [])
      .slice(0, PLAYER_CONFIG_LIMITS.maxEmbeds * 2)) {
    const embed = classifyEmbed(raw, base);
    if (!embed || seenEmbeds.has(embed.src)) continue;
    seenEmbeds.add(embed.src);
    embeds.push(embed);
    if (embeds.length >= PLAYER_CONFIG_LIMITS.maxEmbeds) break;
  }
  const players = [...new Set(
    (Array.isArray(payload.players) ? payload.players : [])
      .filter((name) => PLAYERS.has(name)))];
  const rawSignals = payload.signals && typeof payload.signals === 'object'
    ? payload.signals : {};
  const signals = {
    mse: rawSignals.mse === true,
    blobSrc: rawSignals.blobSrc === true,
    drm: rawSignals.drm === true,
    // window.shaka.offline.Storage reachable (offline manifests may
    // exist in IndexedDB; their URIs arrive as normal entries).
    shakaOffline: rawSignals.shakaOffline === true,
    mimes: (Array.isArray(rawSignals.mimes) ? rawSignals.mimes : [])
      .filter((mime) => typeof mime === 'string' && mime.length <= 128)
      .slice(0, 8)
  };
  return {
    candidates,
    embeds,
    players,
    tracks: normalizeTrackMeta(payload.tracks),
    cueTracks: normalizeCueTracks(payload.cueTracks),
    manifests,
    signals,
    pageUrl: base
  };
}

/**
 * mergePlayerCandidates(candidates, playerCandidates, perKind = 3)
 * Inserts player-config candidates into the ladder list produced by
 * media-sniff mergeCandidates(). Within each kind: 'media' (element
 * src) first, then 'player' (config), then 'sniffed' (network), stable
 * within an origin. Bounded per kind like the rest of the ladder.
 * A player .m4a/.webm audio candidate gets a direct-track twin, same
 * as sniffed audio in mergeCandidates().
 */
export function mergePlayerCandidates(candidates = [], playerCandidates = [], perKind = 3) {
  const kinds = ['subtitle', 'hls', 'dash', 'audio', 'direct'];
  const originRank = {media: 0, player: 1, sniffed: 2};
  const seen = new Set();
  const byKind = new Map(kinds.map((kind) => [kind, []]));
  const add = (candidate) => {
    const key = `${candidate?.kind}:${candidate?.url}`;
    if (!candidate?.url || seen.has(key) || !byKind.has(candidate.kind)) return;
    seen.add(key);
    byKind.get(candidate.kind).push(candidate);
  };
  for (const candidate of candidates || []) add({...candidate});
  for (const candidate of playerCandidates || []) {
    add({...candidate, origin: 'player'});
    if (candidate.kind === 'audio' && (candidate.ext === 'm4a' || candidate.ext === 'webm')) {
      add({...candidate, kind: 'direct', origin: 'player', lang: ''});
    }
  }
  return kinds.flatMap((kind) => byKind.get(kind)
    .map((candidate, index) => [candidate, index])
    .sort((a, b) => ((originRank[a[0].origin] ?? 3) - (originRank[b[0].origin] ?? 3))
      || (a[1] - b[1]))
    .slice(0, Math.max(0, perKind))
    .map(([candidate]) => candidate));
}

/**
 * Per-tab store of normalized player payloads, keyed by frame so a
 * cross-origin iframe embed's config unions with the top frame's.
 * In-memory only in the service worker (signed URLs are never written
 * to storage here; the sniff store's session mirror already covers
 * network-observed URLs). Cleared on top-level navigation / tab close
 * by background.js, mirroring SniffStore.
 */
export class PlayerConfigStore {
  constructor({maxTabs, ttlMs, now} = {}) {
    this.maxTabs = maxTabs ?? PLAYER_CONFIG_LIMITS.maxTabs;
    this.ttlMs = ttlMs ?? PLAYER_CONFIG_LIMITS.ttlMs;
    this.now = now || (() => Date.now());
    this.tabs = new Map(); // tabId -> {pageUrl, updatedAt, frames: Map<frameId, record>}
  }

  #tab(tabId, create = false) {
    let tab = this.tabs.get(tabId);
    if (!tab && create) {
      tab = {pageUrl: '', updatedAt: this.now(), frames: new Map()};
      this.tabs.set(tabId, tab);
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

  #prune(tab) {
    const cutoff = this.now() - this.ttlMs;
    for (const [frameId, record] of tab.frames) {
      if (record.at < cutoff) tab.frames.delete(frameId);
    }
  }

  /** record(tabId, frameId, normalized) -> boolean stored */
  record(tabId, frameId, normalized) {
    if (!Number.isInteger(tabId) || tabId < 0 || !normalized) return false;
    const tab = this.#tab(tabId, true);
    this.#prune(tab);
    const at = this.now();
    tab.frames.set(Number.isInteger(frameId) ? frameId : 0, {...normalized, at});
    tab.updatedAt = at;
    return true;
  }

  /**
   * get(tabId) -> {candidates, embeds, players, tracks, cueTracks,
   * manifests, signals, at} | null
   * Union across frames, main frame (0) first, deduped by kind+url;
   * tracks/cueTracks union under the same caps as one payload.
   */
  get(tabId) {
    const tab = this.#tab(tabId);
    if (!tab) return null;
    this.#prune(tab);
    if (!tab.frames.size) return null;
    const frameIds = [...tab.frames.keys()].sort((a, b) => a - b);
    const candidates = [];
    const seen = new Set();
    const embeds = [];
    const seenEmbeds = new Set();
    const players = new Set();
    const tracks = [];
    const seenTracks = new Set();
    const cueTracks = [];
    const seenCueTracks = new Set();
    let cueTotal = 0;
    const manifests = [];
    const seenManifests = new Set();
    const signals = {
      mse: false, blobSrc: false, drm: false, shakaOffline: false, mimes: []
    };
    let at = 0;
    for (const frameId of frameIds) {
      const record = tab.frames.get(frameId);
      at = Math.max(at, record.at);
      for (const candidate of record.candidates) {
        const key = `${candidate.kind}:${candidate.url}`;
        if (seen.has(key)) continue;
        seen.add(key);
        candidates.push({
          ...candidate,
          frameId,
          ...(record.pageUrl ? {framePageUrl: record.pageUrl} : {})
        });
      }
      for (const embed of record.embeds) {
        if (seenEmbeds.has(embed.src)) continue;
        seenEmbeds.add(embed.src);
        embeds.push({...embed});
      }
      for (const name of record.players) players.add(name);
      for (const track of record.tracks || []) {
        const key = JSON.stringify(track);
        if (seenTracks.has(key)
            || tracks.length >= PLAYER_CONFIG_LIMITS.maxTracks) continue;
        seenTracks.add(key);
        tracks.push({...track});
      }
      for (const cueTrack of record.cueTracks || []) {
        if (cueTracks.length >= PLAYER_CONFIG_LIMITS.maxCueTracks
            || cueTotal >= PLAYER_CONFIG_LIMITS.maxCuesTotal) break;
        const cues = cueTrack.cues
          .slice(0, PLAYER_CONFIG_LIMITS.maxCuesTotal - cueTotal);
        if (!cues.length) continue;
        const key = [cueTrack.kind, cueTrack.lang, cueTrack.label,
          cues.length, cues[0].start.toFixed(3),
          cues[cues.length - 1].end.toFixed(3)].join('|');
        if (seenCueTracks.has(key)) continue;
        seenCueTracks.add(key);
        cueTotal += cues.length;
        cueTracks.push({...cueTrack, cues: cues.map((cue) => ({...cue}))});
      }
      for (const manifest of record.manifests || []) {
        if (seenManifests.has(manifest.url)
            || manifests.length >= PLAYER_CONFIG_LIMITS.maxManifests) continue;
        seenManifests.add(manifest.url);
        manifests.push({...manifest});
      }
      signals.mse ||= record.signals.mse;
      signals.blobSrc ||= record.signals.blobSrc;
      signals.drm ||= record.signals.drm;
      signals.shakaOffline ||= record.signals.shakaOffline === true;
      for (const mime of record.signals.mimes) {
        if (!signals.mimes.includes(mime) && signals.mimes.length < 8) {
          signals.mimes.push(mime);
        }
      }
    }
    return {
      candidates, embeds, players: [...players], tracks, cueTracks,
      manifests, signals, at
    };
  }

  /** Top-level navigation invalidates the previous video's configs. */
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
      const had = tab.frames.size > 0;
      tab.frames.clear();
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
}
