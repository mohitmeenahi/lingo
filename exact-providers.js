// exact-providers.js — Lingo "Exact captions" platform provider adapters.
//
// One GET per platform resolves a page/embed reference into the exact
// ladder's candidate shape ({url, kind, origin, ext, lang} — see
// media-sniff.mjs / player-config.mjs), captions first, then pure-audio
// files, then HLS/DASH manifests for exact-hls.js / exact-dash.js:
//
//   JW Player        cdn.jwplayer.com/v2/media/{mediaId} JSON
//                    -> tracks[] captions (.vtt/.srt) + sources[] .m4a AAC
//   Vimeo            player.vimeo.com/video/{id}/config JSON
//                    -> request.text_tracks[] + request.files.hls CDNs
//   Cloudflare Stream customer-{code}.cloudflarestream.com/{uid|token}/
//                    manifest/video.{m3u8,mpd} + captions/{lang} WebVTT,
//                    subtitle/audio renditions parsed from the HLS master
//   Brightcove       edge.api.brightcove.com/playback/v1/accounts/{acct}/
//                    videos/{id} — ONLY when a policy key is supplied
//                    (Accept: application/json;pk=…), never guessed/fetched
//   Mux              stream.mux.com/{playbackId}.m3u8 HLS (+ master probe
//                    for SUBTITLES/AUDIO renditions), audio-only static
//                    rendition stream.mux.com/{id}/audio.m4a, captions
//                    stream.mux.com/{id}/text/{trackId}.vtt
//   Bunny Stream     {pullZone}.b-cdn.net/{videoId}/playlist.m3u8 HLS
//                    (+ master probe), captions
//                    {pullZone}.b-cdn.net/{videoId}/captions/{lang}.vtt;
//                    embed-only refs recover the pull-zone host from the
//                    iframe.mediadelivery.net embed page
//
// AUDIO ONLY, NEVER VIDEO (docs-audio-download-research.md): muxed
// progressive MP4/WebM sources are counted in result.rejected and never
// emitted as candidates. DRM sources (JW drm{}, Brightcove key_systems)
// are likewise excluded and flagged result.drm — native captions from a
// DRM video are still returned (subtitle rung is the DRM path).
//
// Pure parsers + injectable fetch: no chrome.*, no DOM. Runs in the
// offscreen document (CORS-exempt fetch, host permission for the provider
// origin is the integrator's job) and under Node for tests
// (exact-providers.test.mjs, mock fetch only).
//
// Result shape (every provider):
//   {provider, id, identity, title, durationSeconds, isLive, drm,
//    captions[], audio[], manifests[], candidates[], warnings[],
//    rejected:{muxedVideo, drmSources, unsupported}}
// candidates[] is provider-preference order (captions, audio, manifests);
// merging into the ladder by kind rank is the caller's existing logic.
// identity is cache-safe (jw:<id> / vimeo:<id> / cf:<uid> /
// brightcove:<account>:<id> / mux:<playbackId> /
// bunny:[<libraryId>:]<videoId>) and NEVER contains a signed token or
// policy key; signed candidate URLs themselves are preserved (they
// expire — re-resolve instead of persisting them).
//
// Honest limitations (see LIMITATIONS):
//  - Domain-restricted Vimeo/JW embeds check Referer. fetch() cannot set
//    Referer; the integrator needs a scoped DNR session rule (roadmap).
//    opts.referer is passed through for non-browser fetch implementations.
//  - Vimeo DASH is a proprietary master.json, not an MPD — not emitted;
//    HLS (separate_av) is the Vimeo audio path.
//  - Cloudflare caption languages are not enumerable without the account
//    API token: captions come from the HLS master's SUBTITLES renditions
//    and/or caller-supplied opts.captionLanguages (existence unverified,
//    flagged verified:false). A subtitle *playlist* rendition is listed
//    in captions[] with playlist:true but kept out of candidates[] — the
//    subtitle rung parses .vtt/.srt bodies, not playlists.
//  - Brightcove without a policy key is a coded skip
//    (brightcove_policy_key_missing) with zero network calls.
//  - Mux caption track ids are NOT derivable from language (no
//    /text/{lang}.vtt pattern exists): direct .vtt candidates need a
//    caller/detected track id (opts.captionTracks / opts.textTrackIds);
//    otherwise captions surface only as SUBTITLES playlist renditions
//    from the HLS master probe (listed, not ladder candidates).
//    audio.m4a exists ONLY when the asset opted into static renditions
//    (audio-only rendition); it is emitted verified:false and 404s
//    otherwise — the HLS manifest is the guaranteed Mux path. Signed
//    playback ids need ?token= (preserved from the input / opts.token);
//    DRM playback ids serve neither static renditions nor clear HLS.
//  - Bunny's pull-zone host is NOT derivable from libraryId+videoId:
//    embed-only refs fetch the embed page to recover it (failure =
//    bunny_cdn_host_unknown); opts.host/pullZone skips that fetch.
//    Caption languages are not enumerable without the library API key:
//    direct .vtt candidates come from the HLS master probe and/or
//    caller-supplied opts.captionLanguages (verified:false). Embed view
//    tokens do NOT authorize the CDN host and are never copied onto
//    candidate URLs; CDN URL tokens (?token=&expires= on a b-cdn URL)
//    are preserved.

export const LIMITATIONS = Object.freeze([
  'domain-restricted embeds need a DNR Referer rule; fetch cannot set Referer',
  'vimeo dash master.json is proprietary (not MPD) and is not emitted; HLS only',
  'cloudflare caption languages come from the HLS master or caller-supplied list',
  'cloudflare subtitle-playlist renditions are listed, not ladder candidates',
  'brightcove requires a caller-supplied policy key; no key = no network call',
  'mux caption track ids are not derivable from language; direct vtt needs a known track id',
  'mux audio.m4a exists only with static renditions enabled (verified:false); HLS is guaranteed',
  'mux subtitle renditions in the HLS master are playlists, listed not ladder candidates',
  'bunny pull-zone host is not derivable from library id; embed refs recover it from the embed page',
  'bunny caption languages come from the HLS master or caller-supplied list',
  'bunny embed view tokens do not authorize the CDN host and are not copied to candidates',
  'signed candidate URLs expire; re-resolve instead of persisting them',
]);

export const PROVIDERS = Object.freeze(
  ['jw', 'vimeo', 'cloudflare', 'brightcove', 'mux', 'bunny', 'wistia', 'dailymotion']);

export class ExactProvidersError extends Error {
  constructor(code, message = code, details = {}) {
    super(message);
    this.name = 'ExactProvidersError';
    this.code = code;
    Object.assign(this, details);
  }
}

const MAX_ITEMS = 64;
const MAX_URL_LENGTH = 8192; // signed Vimeo/CDN URLs are long
const DEFAULT_TIMEOUT_MS = 10000;

// ------------------------------------------------------------------ helpers

function codedError(code, status) {
  const error = new ExactProvidersError(code);
  if (status) error.status = status;
  return error;
}

function httpUrl(raw, base) {
  if (typeof raw !== 'string' || !raw || raw.length > MAX_URL_LENGTH) return null;
  let url;
  const value = raw.startsWith('//') ? `https:${raw}` : raw;
  try { url = new URL(value, base || undefined); } catch { return null; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username || url.password) return null; // never carry credentials
  return url;
}

const cleanText = (value, max = 300) => String(value || '')
  .replace(/[​-‍﻿]/gu, '').replace(/\s+/gu, ' ').trim().slice(0, max);

// BCP-47-ish tag, lowercased; 'en-x-autogen' keeps its autogen marker.
function cleanLang(value) {
  const tag = String(value || '').trim().toLowerCase().replace(/_/gu, '-');
  return /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/u.test(tag) ? tag : '';
}
const baseLang = (tag) => cleanLang(tag).split('-')[0] || '';

function isAutogenerated(track, lang) {
  return /(?:^|-)x-autogen$/u.test(lang)
    || /ai[_-]?generated|autogen/iu.test(String(track?.provenance || ''))
    || /auto[- ]?generated/iu.test(String(track?.label || track?.name || ''));
}

function extOf(url) {
  const match = /\.([a-z0-9]{2,5})$/iu.exec(url.pathname);
  return match ? match[1].toLowerCase() : '';
}

function candidate(fields) {
  return {origin: 'provider', lang: '', label: '', default: false, drm: false, ...fields};
}

function emptyResult(provider, id, identity) {
  return {
    provider,
    id: id || '',
    identity,
    title: '',
    durationSeconds: 0,
    isLive: false,
    drm: false,
    captions: [],
    audio: [],
    manifests: [],
    candidates: [],
    warnings: [],
    rejected: {muxedVideo: 0, drmSources: 0, unsupported: 0},
  };
}

// Audio preference: smallest file that still transcribes well — lowest
// bitrate at/above 48 kbps first, then the rest ascending, unknown last.
function sortAudio(audio) {
  const rank = (item) => {
    const bitrate = Number(item.bitrate) || 0;
    if (!bitrate) return [2, 0];
    return bitrate >= 48000 ? [0, bitrate] : [1, -bitrate];
  };
  audio.sort((a, b) => {
    const [ga, ba] = rank(a);
    const [gb, bb] = rank(b);
    return (ga - gb) || (ba - bb);
  });
}

function finish(result) {
  sortAudio(result.audio);
  // Audio-only HLS first, then HLS, then DASH (stable within a class, so
  // Vimeo's default CDN stays ahead of its backups).
  const manifestRank = (item) => (item.audioOnly ? 0 : item.kind === 'hls' ? 1 : 2);
  result.manifests = result.manifests
    .map((item, index) => [manifestRank(item), index, item])
    .sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]))
    .map((entry) => entry[2]);
  const seen = new Set();
  const dedupe = (items) => items.filter((item) => {
    if (seen.has(item.url)) return false;
    seen.add(item.url);
    return true;
  });
  result.captions = dedupe(result.captions);
  result.audio = dedupe(result.audio);
  result.manifests = dedupe(result.manifests);
  result.subtitlePlaylists = result.captions.filter((item) => item.playlist);
  result.candidates = [
    ...result.captions.filter((item) => !item.playlist),
    ...result.audio,
    ...result.manifests,
  ];
  return result;
}

/**
 * Pick the caption track to translate from: explicit sourceLanguage wins,
 * then a manual track already in the target language, then default manual,
 * then any manual, then autogenerated. Mirrors exact-youtube selectTrack.
 */
export function selectCaption(captions, {sourceLanguage = '', targetLanguage = ''} = {}) {
  const usable = (captions || []).filter((item) => item?.url && !item.playlist);
  if (!usable.length) return null;
  const manualFirst = [...usable].sort((a, b) =>
    (a.autogenerated === true) - (b.autogenerated === true)
    || (b.default === true) - (a.default === true));
  if (sourceLanguage) {
    const match = manualFirst.find((item) => baseLang(item.lang) === baseLang(sourceLanguage));
    if (match) return match;
  }
  if (targetLanguage) {
    const already = manualFirst.find((item) =>
      !item.autogenerated && baseLang(item.lang) === baseLang(targetLanguage));
    if (already) return already;
  }
  return manualFirst[0];
}

// --------------------------------------------------------------------- http

async function fetchBody(provider, url, opts = {}, {json = true, headers = {}} = {}) {
  const fetchFn = opts.fetch || (typeof fetch !== 'undefined' ? fetch : null);
  if (!fetchFn) throw codedError(`${provider}_fetch_unavailable`);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs || DEFAULT_TIMEOUT_MS);
  const onAbort = () => controller.abort();
  if (opts.signal) {
    if (opts.signal.aborted) controller.abort();
    else opts.signal.addEventListener('abort', onAbort, {once: true});
  }
  try {
    const response = await fetchFn(url, {
      method: 'GET',
      credentials: opts.credentials ?? 'include',
      headers: {
        Accept: json ? 'application/json' : '*/*',
        ...(opts.referer ? {Referer: String(opts.referer)} : {}),
        ...headers,
      },
      signal: controller.signal,
    });
    if (!response.ok) throw codedError(`${provider}_http_${response.status}`, response.status);
    const MAX_BODY_BYTES = 2 * 1024 * 1024;
    let text;
    if (response.body?.getReader) {
      const reader = response.body.getReader();
      const chunks = [];
      let total = 0;
      try {
        while (total < MAX_BODY_BYTES) {
          const {done, value} = await reader.read();
          if (done) break;
          if (value?.length) {
            const take = Math.min(value.length, MAX_BODY_BYTES - total);
            chunks.push(take === value.length ? value : value.subarray(0, take));
            total += take;
          }
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
      const combined = new Uint8Array(total);
      let off = 0;
      for (const c of chunks) { combined.set(c, off); off += c.length; }
      text = new TextDecoder().decode(combined);
    } else {
      text = String(await response.text()).slice(0, MAX_BODY_BYTES);
    }
    if (!json) return text;
    try { return JSON.parse(text); } catch { throw codedError(`${provider}_invalid_json`); }
  } catch (error) {
    if (error instanceof ExactProvidersError) throw error;
    if (opts.signal?.aborted) throw codedError(`${provider}_aborted`);
    if (controller.signal.aborted) throw codedError(`${provider}_fetch_timeout`);
    throw codedError(`${provider}_network_failed`);
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener?.('abort', onAbort);
  }
}

// ---------------------------------------------------------------- detection

const JW_ID = /^[A-Za-z0-9]{8}$/u;
const VIMEO_ID = /^\d{5,12}$/u;
const CF_UID = /^[a-f0-9]{32}$/iu;
const MUX_ID = /^[A-Za-z0-9]{8,64}$/u; // playback id / text track id
const BUNNY_GUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/iu;

/**
 * detectProvider(input) -> ref | null
 * input: URL string, or a hints object {url, provider, mediaId, videoId,
 * hash, customerCode, accountId, policyKey, …} from the page probe.
 * A bare provider id is only trusted when input.provider names it.
 */
export function detectProvider(input) {
  if (input && typeof input === 'object') {
    const fromUrl = input.url ? detectProvider(String(input.url)) : null;
    if (fromUrl) return {...fromUrl, ...pickHints(input, fromUrl.provider)};
    const provider = String(input.provider || '').toLowerCase();
    if (provider === 'jw' && JW_ID.test(String(input.mediaId || input.id || ''))) {
      return {provider, id: String(input.mediaId || input.id)};
    }
    if (provider === 'vimeo' && VIMEO_ID.test(String(input.videoId || input.id || ''))) {
      return {provider, id: String(input.videoId || input.id), hash: cleanHash(input.hash)};
    }
    if (provider === 'cloudflare' && (input.customerCode || input.host)
        && (input.videoId || input.id || input.token || input.segment)) {
      return cloudflareRef({
        host: input.host || `customer-${input.customerCode}.cloudflarestream.com`,
        segment: String(input.segment || input.token || input.videoId || input.id),
      });
    }
    if (provider === 'brightcove' && input.accountId && (input.videoId || input.id)) {
      return brightcoveRef(input.accountId, input.videoId || input.id, input);
    }
    if (provider === 'mux') {
      return muxRef(input.playbackId || input.id, input);
    }
    if (provider === 'bunny') {
      return bunnyRef({
        libraryId: input.libraryId,
        id: input.videoId || input.guid || input.id,
        host: input.host || input.pullZone || input.cdnHostname,
        captionLang: cleanLang(input.captionLang),
        token: input.token,
        expires: input.expires,
        tokenScope: input.tokenScope,
      });
    }
    if (provider === 'wistia' && /^[a-z0-9]{8,20}$/iu.test(String(input.mediaId || input.id || ''))) {
      return {provider, id: String(input.mediaId || input.id)};
    }
    if (provider === 'dailymotion' && /^[a-z0-9]{5,12}$/iu.test(String(input.videoId || input.id || ''))) {
      return {provider, id: String(input.videoId || input.id)};
    }
    return null;
  }
  const url = httpUrl(typeof input === 'string' ? input.trim() : '');
  if (!url) return null;
  const host = url.hostname.toLowerCase();
  const parts = url.pathname.split('/').filter(Boolean).map(safeDecode);

  if (/(?:^|\.)(?:jwplayer\.com|jwplatform\.com)$/u.test(host)) {
    // /v2/media/{id}… /v2/playlists/{id} /manifests/{id}.m3u8
    // /videos/{id}-{rendition}.mp4|.m4a /players/{id}-{player}.js
    // /previews/{id} /tracks/{trackId}.vtt (track id is not a media id)
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i];
      if ((part === 'media' || part === 'previews') && JW_ID.test(parts[i + 1] || '')) {
        return {provider: 'jw', id: parts[i + 1]};
      }
      const file = /^([A-Za-z0-9]{8})(?:-[A-Za-z0-9]{8})?\.(?:m3u8|mpd|mp4|m4a|mp3|aac)$/u.exec(part);
      if (file && ['manifests', 'videos'].includes(parts[i - 1])) {
        return {provider: 'jw', id: file[1]};
      }
      const player = /^([A-Za-z0-9]{8})-[A-Za-z0-9]{8}\.js$/u.exec(part);
      if (player && parts[i - 1] === 'players') return {provider: 'jw', id: player[1]};
    }
    return null;
  }

  if (/(?:^|\.)vimeo\.com$/u.test(host)) {
    // player.vimeo.com/video/{id}?h={hash}; vimeo.com/{id}[/{hash}];
    // vimeo.com/channels/{name}/{id}, /groups/{name}/videos/{id},
    // /album/{album}/video/{id}, /event/{id}
    const numeric = parts.filter((part) => VIMEO_ID.test(part));
    if (!numeric.length) return null;
    const id = host.startsWith('player.') || parts[0] === 'event'
      ? numeric[0]
      : numeric[numeric.length - 1];
    const after = parts[parts.indexOf(id) + 1] || '';
    const hash = cleanHash(url.searchParams.get('h'))
      || (/^[a-z0-9]{6,16}$/iu.test(after) && !VIMEO_ID.test(after) ? after : '');
    return {provider: 'vimeo', id, hash};
  }

  if (/(?:^|\.)cloudflarestream\.com$/u.test(host) || host === 'videodelivery.net'
      || host.endsWith('.videodelivery.net')) {
    if (!parts.length) return null;
    return cloudflareRef({host, segment: parts[0]});
  }

  if (host === 'players.brightcove.net') {
    // /{accountId}/{playerId}_{embedId}/index.html?videoId={id|ref:…}
    const videoId = url.searchParams.get('videoId') || '';
    if (/^\d+$/u.test(parts[0] || '') && videoId) {
      return brightcoveRef(parts[0], videoId, {
        playerId: (parts[1] || '').split('_')[0],
        embedId: (parts[1] || '').split('_')[1] || '',
      });
    }
    return null;
  }
  if (host === 'edge.api.brightcove.com') {
    const match = /^\/playback\/v1\/accounts\/(\d+)\/videos\/(.+)$/u.exec(url.pathname);
    if (match) return brightcoveRef(match[1], safeDecode(match[2]), {});
    return null;
  }

  if (host === 'stream.mux.com' || host === 'image.mux.com' || host === 'player.mux.com') {
    // stream: /{id}.m3u8, /{id}/audio.m4a|highest.mp4|text/{trackId}.vtt
    // image:  /{id}/thumbnail.jpg|storyboard.vtt|animated.gif (not captions)
    // player: /{id} (?token= for signed playback ids)
    const token = url.searchParams.get('token') || '';
    const file = /^([A-Za-z0-9]{8,64})\.m3u8$/u.exec(parts[0] || '');
    if (file) return muxRef(file[1], {token});
    if (MUX_ID.test(parts[0] || '')) {
      const track = parts[1] === 'text'
        ? /^([A-Za-z0-9]{8,64})\.(?:vtt|txt)$/u.exec(parts[2] || '') : null;
      return muxRef(parts[0], {token, trackId: track ? track[1] : ''});
    }
    const fromQuery = url.searchParams.get('playback-id')
      || url.searchParams.get('playbackId') || '';
    if (host === 'player.mux.com' && MUX_ID.test(fromQuery)) {
      return muxRef(fromQuery, {token});
    }
    return null;
  }

  if (host === 'iframe.mediadelivery.net' || host === 'player.mediadelivery.net'
      || host === 'video.bunnycdn.com') {
    // /(embed|play)/{libraryId}/{videoId}; video.bunnycdn.com also
    // /library/{libraryId}/videos/{videoId} (management API shape).
    const token = url.searchParams.get('token') || '';
    const expires = url.searchParams.get('expires') || '';
    if ((parts[0] === 'embed' || parts[0] === 'play')
        && /^\d+$/u.test(parts[1] || '') && BUNNY_GUID.test(parts[2] || '')) {
      return bunnyRef({
        libraryId: parts[1], id: parts[2], token, expires, tokenScope: 'embed',
      });
    }
    if (host === 'video.bunnycdn.com' && parts[0] === 'library'
        && /^\d+$/u.test(parts[1] || '') && parts[2] === 'videos'
        && BUNNY_GUID.test(parts[3] || '')) {
      return bunnyRef({libraryId: parts[1], id: parts[3]});
    }
    return null;
  }

  if (host.endsWith('.b-cdn.net') && BUNNY_GUID.test(parts[0] || '')) {
    // /{videoId}/playlist.m3u8, /captions/{lang}.vtt, /play_{res}.mp4,
    // /original, /thumbnail.jpg, /preview.webp — GUID first segment is
    // what makes a generic b-cdn.net pull zone a Bunny Stream video.
    const known = ['playlist.m3u8', 'original', 'thumbnail.jpg', 'preview.webp']
      .includes(parts[1] || '')
      || /^play_\d+p\.mp4$/u.test(parts[1] || '')
      || /^thumbnail_.+\.jpg$/u.test(parts[1] || '')
      || (parts[1] === 'captions' && /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*\.vtt$/iu.test(parts[2] || ''));
    if (!known) return null;
    const captionLang = parts[1] === 'captions'
      ? cleanLang((parts[2] || '').replace(/\.vtt$/iu, '')) : '';
    return bunnyRef({
      id: parts[0],
      host,
      captionLang,
      token: url.searchParams.get('token') || '',
      expires: url.searchParams.get('expires') || '',
      tokenScope: 'cdn',
    });
  }

  if (/(?:^|\.)(?:wistia\.com|wistia\.net)$/u.test(host)) {
    // fast.wistia.net/embed/iframe/{id}, fast.wistia.com/embed/medias/{id}.json,
    // *.wistia.com/medias/{id}
    const qId = url.searchParams.get('wmediaid') || '';
    if (/^[a-z0-9]{8,20}$/iu.test(qId)) return {provider: 'wistia', id: qId};
    for (let i = 0; i < parts.length; i += 1) {
      if ((parts[i] === 'iframe' || parts[i] === 'medias') && parts[i + 1]) {
        const clean = parts[i + 1].replace(/\.(?:json|m3u8|jsonp)$/iu, '');
        if (/^[a-z0-9]{8,20}$/iu.test(clean)) return {provider: 'wistia', id: clean};
      }
    }
    return null;
  }

  if (/(?:^|\.)(?:dailymotion\.com|dai\.ly)$/u.test(host)) {
    const qVideo = url.searchParams.get('video') || '';
    if (/^[a-z0-9]{5,12}$/iu.test(qVideo)) return {provider: 'dailymotion', id: qVideo};
    if (host === 'dai.ly' && /^[a-z0-9]{5,12}$/iu.test(parts[0] || '')) {
      return {provider: 'dailymotion', id: parts[0]};
    }
    for (let i = 0; i < parts.length; i += 1) {
      if (parts[i] === 'video' && /^[a-z0-9]{5,12}$/iu.test(parts[i + 1] || '')) {
        return {provider: 'dailymotion', id: parts[i + 1]};
      }
    }
    return null;
  }
  return null;
}

function safeDecode(value) {
  try { return decodeURIComponent(value); } catch { return value; }
}

function cleanHash(value) {
  const hash = String(value || '').trim();
  return /^[a-z0-9]{6,32}$/iu.test(hash) ? hash : '';
}

function pickHints(input, provider) {
  const hints = {};
  if (provider === 'vimeo' && input.hash) hints.hash = cleanHash(input.hash);
  if (provider === 'brightcove') {
    if (input.policyKey) hints.policyKey = String(input.policyKey);
    if (input.playerId) hints.playerId = String(input.playerId);
    if (input.embedId) hints.embedId = String(input.embedId);
  }
  if (provider === 'mux') {
    const trackId = String(input.trackId || input.textTrackId || '');
    if (MUX_ID.test(trackId)) hints.trackId = trackId;
    if (input.token) hints.token = String(input.token);
  }
  if (provider === 'bunny') {
    if (/^\d+$/u.test(String(input.libraryId || ''))) {
      hints.libraryId = String(input.libraryId);
    }
    const host = cleanBunnyHost(input.host || input.pullZone || input.cdnHostname);
    if (host) hints.host = host;
    if (input.token) {
      hints.token = String(input.token);
      hints.tokenScope = input.tokenScope === 'cdn' ? 'cdn' : 'embed';
    }
    if (input.expires) hints.expires = String(input.expires);
  }
  return hints;
}

function muxRef(playbackId, extra = {}) {
  const id = String(playbackId || '').trim();
  if (!MUX_ID.test(id)) return null;
  const trackId = String(extra.trackId || extra.textTrackId || '');
  return {
    provider: 'mux',
    id,
    playbackId: id,
    ...(MUX_ID.test(trackId) ? {trackId} : {}),
    // Signed-playback JWT — internal, never in identity/logs.
    ...(extra.token ? {token: String(extra.token)} : {}),
  };
}

function cleanBunnyHost(value) {
  const host = String(value || '').trim().toLowerCase()
    .replace(/^https?:\/\//u, '').replace(/\/.*$/u, '');
  return /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/u
    .test(host) ? host : '';
}

function bunnyRef({libraryId = '', id = '', host = '', captionLang = '',
  token = '', expires = '', tokenScope = ''} = {}) {
  const videoId = String(id || '').trim().toLowerCase();
  if (!BUNNY_GUID.test(videoId)) return null;
  const library = /^\d+$/u.test(String(libraryId || '')) ? String(libraryId) : '';
  const cleanHost = cleanBunnyHost(host);
  if (!library && !cleanHost) return null; // nothing to resolve against
  return {
    provider: 'bunny',
    id: videoId,
    ...(library ? {libraryId: library} : {}),
    ...(cleanHost ? {host: cleanHost} : {}),
    ...(captionLang ? {captionLang} : {}),
    // Embed view token != CDN URL token; scope decides where it may go.
    ...(token ? {token: String(token), tokenScope: tokenScope === 'cdn' ? 'cdn' : 'embed'} : {}),
    ...(expires ? {expires: String(expires)} : {}),
  };
}

function cloudflareRef({host, segment}) {
  const cleanHost = String(host || '').toLowerCase();
  if (!/^(?:[a-z0-9-]+\.)*(?:cloudflarestream\.com|videodelivery\.net)$/u.test(cleanHost)) return null;
  const value = String(segment || '');
  const signed = value.includes('.'); // JWT replaces the uid in the path
  if (!signed && !CF_UID.test(value)) return null;
  const customer = /^customer-([a-z0-9]+)\.cloudflarestream\.com$/u.exec(cleanHost);
  return {
    provider: 'cloudflare',
    id: signed ? '' : value.toLowerCase(),
    host: cleanHost,
    customerCode: customer ? customer[1] : '',
    segment: value, // uid or signed token — internal, never in identity/logs
    signed,
  };
}

function brightcoveRef(accountId, videoId, extra = {}) {
  const account = String(accountId || '').trim();
  const video = String(videoId || '').trim();
  if (!/^\d+$/u.test(account) || !video || video.length > 200) return null;
  return {
    provider: 'brightcove',
    id: video,
    accountId: account,
    ...(extra.playerId ? {playerId: String(extra.playerId)} : {}),
    ...(extra.embedId ? {embedId: String(extra.embedId)} : {}),
    ...(extra.policyKey ? {policyKey: String(extra.policyKey)} : {}),
  };
}

// ----------------------------------------------------------------------- JW

export function buildJwMediaUrl(mediaId) {
  if (!JW_ID.test(String(mediaId || ''))) throw codedError('jw_media_id_invalid');
  return `https://cdn.jwplayer.com/v2/media/${mediaId}`;
}

const AUDIO_EXTS = new Set(['m4a', 'mp3', 'aac', 'ogg', 'oga', 'opus', 'wav', 'flac']);
const CAPTION_EXTS = new Set(['vtt', 'srt']);

// Classify one JW/Brightcove-style source into result buckets. Shared
// because both expose {file|src, type, label, bitrate, width/height}.
function addSource(result, {url, type = '', label = '', bitrate = 0, drm = false, container = '', baseUrl = ''}) {
  const parsed = httpUrl(url, baseUrl);
  if (!parsed) { result.rejected.unsupported += 1; return; }
  const mime = String(type).toLowerCase().split(';')[0].trim();
  const ext = extOf(parsed);
  const base = {
    url: parsed.href, provider: result.provider, providerId: result.id,
    label: cleanText(label, 80), bitrate: Number(bitrate) || 0,
  };
  const isHls = mime.includes('mpegurl') || ext === 'm3u8';
  const isDash = mime === 'application/dash+xml' || ext === 'mpd';
  const isAudio = mime.startsWith('audio/') || AUDIO_EXTS.has(ext)
    || AUDIO_EXTS.has(String(container).toLowerCase());
  if (drm) {
    result.drm = true;
    result.rejected.drmSources += 1;
    return;
  }
  if (isHls || isDash) {
    result.manifests.push(candidate({
      ...base, kind: isHls ? 'hls' : 'dash', ext: isHls ? 'm3u8' : 'mpd',
    }));
  } else if (isAudio) {
    result.audio.push(candidate({
      ...base, kind: 'audio', ext: AUDIO_EXTS.has(ext) ? ext : 'm4a',
    }));
  } else if (mime.startsWith('video/') || ['mp4', 'webm', 'mov', 'm4v'].includes(ext)) {
    result.rejected.muxedVideo += 1; // audio-only rule: never emitted
  } else {
    result.rejected.unsupported += 1;
  }
}

function addCaption(result, {url, lang = '', label = '', isDefault = false, autogenerated = false, extra = {}, baseUrl = ''}) {
  const parsed = httpUrl(url, baseUrl);
  if (!parsed) { result.rejected.unsupported += 1; return; }
  const ext = extOf(parsed);
  result.captions.push(candidate({
    url: parsed.href,
    kind: 'subtitle',
    ext: CAPTION_EXTS.has(ext) ? ext : 'vtt',
    lang: cleanLang(lang),
    label: cleanText(label, 80),
    default: isDefault === true,
    autogenerated: autogenerated === true,
    provider: result.provider,
    providerId: result.id,
    ...extra,
  }));
}

/** Parse a JW media/playlist JSON (pure). opts.mediaId picks the item. */
export function parseJwMedia(json, opts = {}) {
  const items = Array.isArray(json?.playlist) ? json.playlist.slice(0, MAX_ITEMS) : [];
  if (!items.length) throw codedError('jw_playlist_empty');
  const wanted = String(opts.mediaId || opts.id || '');
  const item = items.find((entry) => String(entry?.mediaid || '') === wanted) || items[0];
  const id = String(item?.mediaid || wanted || '');
  const result = emptyResult('jw', id, id ? `jw:${id}` : 'jw:unknown');
  result.title = cleanText(item?.title || json?.title || '');
  result.durationSeconds = Math.max(0, Number(item?.duration) || 0);
  if (items.length > 1 && !wanted) result.warnings.push('jw_playlist_first_item');
  if (wanted && String(item?.mediaid || '') !== wanted) result.warnings.push('jw_media_id_mismatch');

  for (const track of (Array.isArray(item?.tracks) ? item.tracks : []).slice(0, MAX_ITEMS)) {
    const kind = String(track?.kind || 'captions').toLowerCase();
    if (kind !== 'captions' && kind !== 'subtitles') {
      result.rejected.unsupported += 1; // thumbnails/chapters/metadata
      continue;
    }
    const lang = cleanLang(track.language || track.lang || track.srclang);
    addCaption(result, {
      url: track.file || track.src,
      lang,
      label: track.label,
      isDefault: track.default === true,
      autogenerated: isAutogenerated(track, lang),
      baseUrl: 'https://cdn.jwplayer.com/',
    });
  }
  for (const source of (Array.isArray(item?.sources) ? item.sources : []).slice(0, MAX_ITEMS)) {
    addSource(result, {
      url: source?.file || source?.src,
      type: source?.type,
      label: source?.label,
      bitrate: source?.bitrate,
      drm: Boolean(source?.drm && Object.keys(source.drm).length),
      baseUrl: 'https://cdn.jwplayer.com/',
    });
  }
  // Single-file setups: playlist[].file with no sources[].
  if (!result.audio.length && !result.manifests.length && item?.file) {
    addSource(result, {url: item.file, type: item.type, label: item.label});
  }
  return finish(result);
}

export async function resolveJw(input, opts = {}) {
  const ref = detectProvider(input) || (JW_ID.test(String(input?.mediaId || input || ''))
    ? {provider: 'jw', id: String(input.mediaId || input)} : null);
  if (!ref || ref.provider !== 'jw') throw codedError('jw_media_id_not_found');
  const json = await fetchBody('jw', buildJwMediaUrl(ref.id), opts);
  return parseJwMedia(json, {...opts, mediaId: ref.id});
}

// -------------------------------------------------------------------- Vimeo

export function buildVimeoConfigUrl(videoId, hash = '') {
  if (!VIMEO_ID.test(String(videoId || ''))) throw codedError('vimeo_video_id_invalid');
  const url = new URL(`https://player.vimeo.com/video/${videoId}/config`);
  const clean = cleanHash(hash);
  if (clean) url.searchParams.set('h', clean);
  return url.href;
}

/** Parse a Vimeo player config JSON (pure). */
export function parseVimeoConfig(json, opts = {}) {
  const video = json?.video || {};
  const request = json?.request || {};
  const id = String(video.id || opts.videoId || opts.id || '');
  const result = emptyResult('vimeo', id, id ? `vimeo:${id}` : 'vimeo:unknown');
  result.title = cleanText(video.title || '');
  result.durationSeconds = Math.max(0, Number(video.duration) || 0);
  result.isLive = Boolean(video.live_event || video.is_live);

  const tracks = request.text_tracks || json?.text_tracks || video.text_tracks || [];
  for (const track of (Array.isArray(tracks) ? tracks : []).slice(0, MAX_ITEMS)) {
    const kind = String(track?.kind || track?.type || 'subtitles').toLowerCase();
    if (kind !== 'captions' && kind !== 'subtitles') {
      result.rejected.unsupported += 1;
      continue;
    }
    const lang = cleanLang(track.lang || track.language || track.srclang);
    addCaption(result, {
      url: track.url || track.link || track.src,
      lang,
      label: track.label || track.name,
      isDefault: track.default === true || track.active === true,
      autogenerated: isAutogenerated(track, lang),
    });
  }

  const files = request.files || {};
  // HLS: separate_av master per CDN; default CDN first, others are
  // signed-URL backups. avc_url is the AVC variant (audio rendition is
  // what exact-hls picks either way; AVC avoids HEVC-only surprises).
  const hls = files.hls || {};
  const cdns = hls.cdns && typeof hls.cdns === 'object' ? Object.entries(hls.cdns) : [];
  cdns.sort(([a], [b]) => (b === hls.default_cdn) - (a === hls.default_cdn));
  for (const [name, cdn] of cdns.slice(0, 3)) {
    const url = cdn?.avc_url || cdn?.url;
    if (!url) continue;
    const before = result.manifests.length;
    addSource(result, {url, type: 'application/vnd.apple.mpegurl', label: name});
    if (result.manifests.length > before) {
      result.manifests[result.manifests.length - 1].separateAv = hls.separate_av === true;
    }
  }
  if (files.dash) result.warnings.push('vimeo_dash_json_unsupported');
  for (const file of (Array.isArray(files.progressive) ? files.progressive : []).slice(0, MAX_ITEMS)) {
    // Progressive is muxed MP4 (rejected) unless it is a pure-audio file
    // (audio-only Vimeo uploads expose .mp3/.m4a here).
    addSource(result, {
      url: file?.url,
      type: file?.mime || file?.type,
      label: file?.quality,
      bitrate: file?.bitrate,
    });
  }
  if (result.isLive) result.warnings.push('vimeo_live');
  return finish(result);
}

export async function resolveVimeo(input, opts = {}) {
  const ref = detectProvider(input);
  if (!ref || ref.provider !== 'vimeo') throw codedError('vimeo_video_id_not_found');
  const json = await fetchBody('vimeo', buildVimeoConfigUrl(ref.id, opts.hash || ref.hash), opts);
  return parseVimeoConfig(json, {...opts, videoId: ref.id});
}

// ----------------------------------------------------------- Cloudflare Stream

export function buildCloudflareUrls(ref, {captionLanguages = []} = {}) {
  const resolved = ref?.provider === 'cloudflare' ? ref : detectProvider(ref);
  if (!resolved || resolved.provider !== 'cloudflare') {
    throw codedError('cloudflare_video_not_found');
  }
  const base = `https://${resolved.host}/${resolved.segment}`;
  const legacy = resolved.host.endsWith('videodelivery.net');
  return {
    hls: `${base}/manifest/video.m3u8`,
    dash: `${base}/manifest/video.mpd`,
    // customer host: /captions/{lang}; legacy videodelivery: /caption/{lang}
    captions: captionLanguages.map((lang) => ({
      lang: cleanLang(lang),
      url: `${base}/${legacy ? 'caption' : 'captions'}/${encodeURIComponent(cleanLang(lang))}`,
    })).filter((entry) => entry.lang),
  };
}

function parseHlsAttributes(text) {
  const attrs = {};
  const pattern = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/giu;
  let match;
  while ((match = pattern.exec(text)) !== null) {
    let value = match[2];
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    attrs[match[1].toUpperCase()] = value;
  }
  return attrs;
}

/**
 * Parse an HLS master (pure): SUBTITLES renditions become captions,
 * AUDIO renditions become audio-only HLS manifest candidates.
 * CLOSED-CAPTIONS are in-band CEA-608/708 — counted unsupported.
 * Shared by Cloudflare / Mux / Bunny (same rendition semantics).
 */
function parseHlsMaster(text, manifestUrl, {provider, id, identity}) {
  const result = emptyResult(provider, id || '', identity);
  if (!/^\s*#EXTM3U/u.test(String(text || ''))) {
    throw codedError(`${provider}_manifest_invalid`);
  }
  for (const line of String(text).split(/\r?\n/u).slice(0, 2000)) {
    if (!line.startsWith('#EXT-X-MEDIA:')) continue;
    const attrs = parseHlsAttributes(line.slice('#EXT-X-MEDIA:'.length));
    const type = String(attrs.TYPE || '').toUpperCase();
    const uri = attrs.URI ? httpUrl(attrs.URI, manifestUrl) : null;
    if (type === 'CLOSED-CAPTIONS') { result.rejected.unsupported += 1; continue; }
    if (!uri) continue;
    if (type === 'SUBTITLES') {
      const lang = cleanLang(attrs.LANGUAGE);
      const playlist = extOf(uri) === 'm3u8';
      addCaption(result, {
        url: uri.href,
        lang,
        label: attrs.NAME,
        isDefault: attrs.DEFAULT === 'YES',
        autogenerated: isAutogenerated({label: attrs.NAME}, lang),
        extra: playlist ? {playlist: true, ext: 'm3u8'} : {},
      });
      if (playlist) result.warnings.push(`${provider}_subtitle_playlist`);
    } else if (type === 'AUDIO') {
      result.manifests.push(candidate({
        url: uri.href, kind: 'hls', ext: 'm3u8',
        lang: cleanLang(attrs.LANGUAGE), label: cleanText(attrs.NAME, 80),
        default: attrs.DEFAULT === 'YES',
        provider, providerId: result.id, audioOnly: true,
      }));
    }
  }
  return finish(result);
}

export function parseCloudflareManifest(text, manifestUrl, opts = {}) {
  const ref = opts.ref || detectProvider(manifestUrl)
    || {provider: 'cloudflare', id: '', signed: false};
  return parseHlsMaster(text, manifestUrl, {
    provider: 'cloudflare',
    id: ref.id || '',
    identity: ref.id ? `cf:${ref.id}` : 'cf:signed',
  });
}

/**
 * Resolve Cloudflare from a URL/ref. Manifest candidates are always
 * returned; with a fetch implementation the HLS master is probed for
 * caption/audio renditions (probe failure is a warning, not fatal — the
 * manifest candidate itself still feeds exact-hls). Pass
 * opts.probeManifest:false to skip, opts.captionLanguages for direct
 * caption URLs (verified:false — existence is not checked here).
 */
export async function resolveCloudflare(input, opts = {}) {
  const ref = detectProvider(input);
  if (!ref || ref.provider !== 'cloudflare') throw codedError('cloudflare_video_not_found');
  const urls = buildCloudflareUrls(ref, {captionLanguages: opts.captionLanguages || []});
  const result = emptyResult('cloudflare', ref.id, ref.id ? `cf:${ref.id}` : 'cf:signed');
  if (ref.signed) result.warnings.push('cloudflare_signed_url');
  for (const entry of urls.captions) {
    addCaption(result, {
      url: entry.url, lang: entry.lang, extra: {verified: false},
    });
  }
  result.manifests.push(
    candidate({
      url: urls.hls, kind: 'hls', ext: 'm3u8',
      provider: 'cloudflare', providerId: ref.id,
    }),
    candidate({
      url: urls.dash, kind: 'dash', ext: 'mpd',
      provider: 'cloudflare', providerId: ref.id,
    }),
  );

  const hasFetch = Boolean(opts.fetch || typeof fetch !== 'undefined');
  if (opts.probeManifest !== false && hasFetch) {
    try {
      const text = await fetchBody('cloudflare', urls.hls, opts, {json: false});
      const parsed = parseCloudflareManifest(text, urls.hls, {ref});
      result.captions.push(...parsed.captions);
      result.manifests.push(...parsed.manifests);
      result.warnings.push(...parsed.warnings);
      result.rejected.unsupported += parsed.rejected.unsupported;
    } catch (error) {
      if (error.code === 'cloudflare_aborted') throw error;
      result.warnings.push(`cloudflare_manifest_probe_${error.code || 'failed'}`);
    }
  }
  return finish(result);
}

// --------------------------------------------------------------- Brightcove

export function buildBrightcovePlaybackUrl(accountId, videoId) {
  const ref = brightcoveRef(accountId, videoId, {});
  if (!ref) throw codedError('brightcove_ref_invalid');
  return 'https://edge.api.brightcove.com/playback/v1'
    + `/accounts/${ref.accountId}/videos/${encodeURIComponent(ref.id)}`;
}

/** Extract {policyKey, accountId} from a Brightcove player config.json. */
export function parseBrightcovePlayerConfig(json) {
  const cloud = json?.video_cloud || json?.videoCloud || {};
  const policyKey = String(cloud.policy_key || cloud.policyKey || '');
  return {
    policyKey,
    accountId: String(cloud.account_id || cloud.accountId || json?.account_id || ''),
  };
}

/** Parse a Playback API video object (pure). */
export function parseBrightcoveVideo(json, opts = {}) {
  const id = String(json?.id || opts.videoId || '');
  const accountId = String(json?.account_id || opts.accountId || '');
  const result = emptyResult(
    'brightcove', id,
    accountId && id ? `brightcove:${accountId}:${id}` : 'brightcove:unknown',
  );
  result.accountId = accountId;
  result.title = cleanText(json?.name || json?.title || '');
  // Playback API duration is milliseconds.
  result.durationSeconds = Math.max(0, (Number(json?.duration) || 0) / 1000);

  for (const track of (Array.isArray(json?.text_tracks) ? json.text_tracks : []).slice(0, MAX_ITEMS)) {
    const kind = String(track?.kind || 'captions').toLowerCase();
    if (kind !== 'captions' && kind !== 'subtitles') {
      result.rejected.unsupported += 1;
      continue;
    }
    const lang = cleanLang(track.srclang || track.language || track.lang);
    addCaption(result, {
      url: track.src || track.url,
      lang,
      label: track.label,
      isDefault: track.default === true,
      autogenerated: isAutogenerated(track, lang),
    });
  }
  for (const source of (Array.isArray(json?.sources) ? json.sources : []).slice(0, MAX_ITEMS)) {
    addSource(result, {
      url: source?.src || source?.url,
      type: source?.type,
      label: source?.label || source?.container,
      bitrate: source?.avg_bitrate || source?.bitrate,
      container: source?.container,
      drm: Boolean(source?.key_systems && Object.keys(source.key_systems).length),
    });
  }
  return finish(result);
}

/**
 * Playback API resolve — policy key REQUIRED (opts.policyKey or on the
 * input hints). Without one this throws brightcove_policy_key_missing
 * before any network call; the key travels in the Accept header only and
 * is never placed in a URL, result, or error.
 */
export async function resolveBrightcove(input, opts = {}) {
  const ref = detectProvider(input);
  if (!ref || ref.provider !== 'brightcove') throw codedError('brightcove_video_not_found');
  const policyKey = String(opts.policyKey || ref.policyKey || '');
  if (!policyKey) throw codedError('brightcove_policy_key_missing');
  const json = await fetchBody(
    'brightcove',
    buildBrightcovePlaybackUrl(ref.accountId, ref.id),
    opts,
    {headers: {Accept: `application/json;pk=${policyKey}`}},
  );
  return parseBrightcoveVideo(json, {...opts, accountId: ref.accountId, videoId: ref.id});
}

// ---------------------------------------------------------------------- Mux

function muxTokenQuery(token) {
  return token ? `?token=${encodeURIComponent(token)}` : '';
}

/**
 * buildMuxUrls(ref|playbackId, {token, captionTracks, textTrackIds})
 * captionTracks: [{id|trackId, lang|language, label, autogenerated}].
 * There is NO language-derived caption URL on Mux — a track id is
 * required for the direct .vtt; audio.m4a is the audio-only static
 * rendition name and exists only if the asset enabled it.
 */
export function buildMuxUrls(ref, {token = '', captionTracks = [], textTrackIds = []} = {}) {
  const resolved = ref?.provider === 'mux' ? ref : detectProvider(ref) || muxRef(ref);
  if (!resolved || resolved.provider !== 'mux') throw codedError('mux_playback_id_not_found');
  const query = muxTokenQuery(token || resolved.token || '');
  const tracks = [
    ...(Array.isArray(captionTracks) ? captionTracks : []),
    ...(Array.isArray(textTrackIds) ? textTrackIds : []).map((id) => ({id})),
    ...(resolved.trackId ? [{id: resolved.trackId}] : []),
  ];
  const seen = new Set();
  const captions = [];
  for (const track of tracks.slice(0, MAX_ITEMS)) {
    const trackId = String(track?.id || track?.trackId || track || '');
    if (!MUX_ID.test(trackId) || seen.has(trackId)) continue;
    seen.add(trackId);
    captions.push({
      trackId,
      lang: cleanLang(track?.lang || track?.language || track?.language_code),
      label: cleanText(track?.label || track?.name || '', 80),
      autogenerated: track?.autogenerated === true
        || /generated/iu.test(String(track?.text_type || track?.textType || '')),
      url: `https://stream.mux.com/${resolved.id}/text/${trackId}.vtt${query}`,
    });
  }
  return {
    hls: `https://stream.mux.com/${resolved.id}.m3u8${query}`,
    audio: `https://stream.mux.com/${resolved.id}/audio.m4a${query}`,
    captions,
  };
}

/** Parse a Mux HLS master (pure): SUBTITLES/AUDIO renditions. */
export function parseMuxManifest(text, manifestUrl, opts = {}) {
  const ref = opts.ref || detectProvider(manifestUrl) || {provider: 'mux', id: ''};
  return parseHlsMaster(text, manifestUrl, {
    provider: 'mux',
    id: ref.id || '',
    identity: ref.id ? `mux:${ref.id}` : 'mux:unknown',
  });
}

/**
 * Resolve Mux from a URL/ref. HLS manifest candidate is guaranteed;
 * audio.m4a is emitted verified:false (static renditions are opt-in
 * per asset — pass opts.staticRendition:false to omit it). Direct
 * caption .vtt candidates need known track ids (opts.captionTracks /
 * opts.textTrackIds / a detected /text/{trackId}.vtt URL); with a fetch
 * implementation the HLS master is probed for SUBTITLES renditions
 * (segmented WebVTT playlists — listed, not ladder candidates) and
 * AUDIO renditions. opts.probeManifest:false skips the probe; probe
 * failure is a warning, not fatal.
 */
export async function resolveMux(input, opts = {}) {
  const ref = detectProvider(input) || muxRef(input?.playbackId || input, input || {});
  if (!ref || ref.provider !== 'mux') throw codedError('mux_playback_id_not_found');
  const token = String(opts.token || ref.token || '');
  const urls = buildMuxUrls(ref, {
    token,
    captionTracks: opts.captionTracks || [],
    textTrackIds: opts.textTrackIds || [],
  });
  const result = emptyResult('mux', ref.id, `mux:${ref.id}`);
  result.playbackId = ref.id;
  if (token) result.warnings.push('mux_signed_url');
  for (const entry of urls.captions) {
    addCaption(result, {
      url: entry.url, lang: entry.lang, label: entry.label,
      autogenerated: entry.autogenerated,
      extra: {trackId: entry.trackId, verified: false},
    });
  }
  if ((opts.captionLanguages || []).length && !urls.captions.length) {
    // Honest: no /text/{lang}.vtt pattern to construct from.
    result.warnings.push('mux_caption_track_id_unknown');
  }
  if (opts.staticRendition !== false) {
    result.audio.push(candidate({
      url: urls.audio, kind: 'audio', ext: 'm4a',
      label: 'audio-only static rendition',
      provider: 'mux', providerId: ref.id, verified: false,
    }));
    result.warnings.push('mux_audio_static_rendition_unverified');
  }
  result.manifests.push(candidate({
    url: urls.hls, kind: 'hls', ext: 'm3u8',
    provider: 'mux', providerId: ref.id,
  }));

  const hasFetch = Boolean(opts.fetch || typeof fetch !== 'undefined');
  if (opts.probeManifest !== false && hasFetch) {
    try {
      const text = await fetchBody('mux', urls.hls, opts, {json: false});
      const parsed = parseMuxManifest(text, urls.hls, {ref});
      result.captions.push(...parsed.captions);
      result.manifests.push(...parsed.manifests);
      result.warnings.push(...parsed.warnings);
      result.rejected.unsupported += parsed.rejected.unsupported;
    } catch (error) {
      if (error.code === 'mux_aborted') throw error;
      result.warnings.push(`mux_manifest_probe_${error.code || 'failed'}`);
    }
  }
  return finish(result);
}

// -------------------------------------------------------------- Bunny Stream

function bunnyCdnQuery(ref) {
  if (!ref?.token || ref.tokenScope !== 'cdn') return '';
  const params = new URLSearchParams({token: ref.token});
  if (ref.expires) params.set('expires', ref.expires);
  return `?${params.toString()}`;
}

export function buildBunnyEmbedUrl(ref) {
  const resolved = ref?.provider === 'bunny' ? ref : detectProvider(ref);
  if (!resolved?.libraryId) throw codedError('bunny_library_id_unknown');
  const url = new URL(
    `https://iframe.mediadelivery.net/embed/${resolved.libraryId}/${resolved.id}`);
  if (resolved.token && resolved.tokenScope !== 'cdn') {
    url.searchParams.set('token', resolved.token);
    if (resolved.expires) url.searchParams.set('expires', resolved.expires);
  }
  return url.href;
}

/**
 * buildBunnyUrls(ref, {host, captionLanguages, captionTracks})
 * captionTracks: [{lang|language|srclang, label, version}] — version
 * becomes ?v= (Bunny's caption cache-buster). Without a pull-zone host
 * hls/captions are empty (host is not derivable from the library id);
 * embed is still returned when the library id is known.
 */
export function buildBunnyUrls(ref, {host = '', captionLanguages = [], captionTracks = []} = {}) {
  const resolved = ref?.provider === 'bunny' ? ref : detectProvider(ref);
  if (!resolved || resolved.provider !== 'bunny') throw codedError('bunny_video_not_found');
  const cleanHost = cleanBunnyHost(host) || resolved.host || '';
  const embed = resolved.libraryId ? buildBunnyEmbedUrl(resolved) : '';
  if (!cleanHost) return {embed, hls: '', captions: []};
  const query = bunnyCdnQuery(resolved);
  const tracks = [
    ...(Array.isArray(captionTracks) ? captionTracks : []),
    ...(Array.isArray(captionLanguages) ? captionLanguages : []).map((lang) => ({lang})),
    ...(resolved.captionLang ? [{lang: resolved.captionLang, observed: true}] : []),
  ];
  const seen = new Set();
  const captions = [];
  for (const track of tracks.slice(0, MAX_ITEMS)) {
    const lang = cleanLang(track?.lang || track?.language || track?.srclang || track);
    if (!lang || seen.has(lang)) continue;
    seen.add(lang);
    const version = track?.version ? `?v=${encodeURIComponent(track.version)}` : query;
    captions.push({
      lang,
      label: cleanText(track?.label || '', 80),
      observed: track?.observed === true,
      url: `https://${cleanHost}/${resolved.id}/captions/${encodeURIComponent(lang)}.vtt${version}`,
    });
  }
  return {
    embed,
    hls: `https://${cleanHost}/${resolved.id}/playlist.m3u8${query}`,
    captions,
  };
}

/**
 * Recover {host, hls} from a Bunny embed page body (pure). The player
 * page embeds its playlist URL (possibly slash-escaped in JSON/JS);
 * only a b-cdn.net host serving THIS video id is trusted.
 */
export function parseBunnyEmbed(html, videoId = '') {
  const text = String(html || '')
    .replace(/\\\//gu, '/').replace(/&amp;/gu, '&').slice(0, 512 * 1024);
  const guid = BUNNY_GUID.test(String(videoId || ''))
    ? String(videoId).toLowerCase()
    : '[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}';
  const match = new RegExp(
    `(?:https?:)?\\/\\/([a-z0-9.-]+\\.[a-z]{2,})\\/(${guid})\\/playlist\\.m3u8`, 'iu').exec(text)
    || new RegExp(`([a-z0-9-]+\\.b-cdn\\.net)\\/(${guid})\\/`, 'iu').exec(text);
  if (!match) return null;
  const host = match[1].toLowerCase();
  const id = match[2].toLowerCase();
  return {host, id, hls: `https://${host}/${id}/playlist.m3u8`};
}

/** Parse a Bunny HLS master (pure): SUBTITLES/AUDIO renditions. */
export function parseBunnyManifest(text, manifestUrl, opts = {}) {
  const ref = opts.ref || detectProvider(manifestUrl) || {provider: 'bunny', id: ''};
  return parseHlsMaster(text, manifestUrl, {
    provider: 'bunny',
    id: ref.id || '',
    identity: bunnyIdentity(ref),
  });
}

function bunnyIdentity(ref) {
  if (!ref?.id) return 'bunny:unknown';
  return ref.libraryId ? `bunny:${ref.libraryId}:${ref.id}` : `bunny:${ref.id}`;
}

/**
 * Resolve Bunny Stream from a URL/ref. With a pull-zone host (detected
 * b-cdn URL or opts.host/pullZone/cdnHostname) this mirrors Cloudflare:
 * HLS candidate always, direct caption .vtt from opts.captionLanguages /
 * opts.captionTracks (verified:false; a detected captions URL is
 * observed), HLS master probed for renditions unless
 * opts.probeManifest:false. Embed/library-only refs first fetch the
 * embed page to recover the host (opts.probeEmbed:false or an
 * unparseable page -> bunny_cdn_host_unknown; embed HTTP failure throws
 * its bunny_http_<status> code — there are no candidates without a host).
 */
export async function resolveBunny(input, opts = {}) {
  const ref = detectProvider(input);
  if (!ref || ref.provider !== 'bunny') throw codedError('bunny_video_not_found');
  const hostHint = cleanBunnyHost(opts.host || opts.pullZone || opts.cdnHostname);
  if (hostHint) ref.host = hostHint;
  if (!ref.host) {
    const hasFetch = Boolean(opts.fetch || typeof fetch !== 'undefined');
    if (opts.probeEmbed === false || !hasFetch || !ref.libraryId) {
      throw codedError('bunny_cdn_host_unknown');
    }
    const html = await fetchBody('bunny', buildBunnyEmbedUrl(ref), opts, {json: false});
    const recovered = parseBunnyEmbed(html, ref.id);
    if (!recovered) throw codedError('bunny_cdn_host_unknown');
    ref.host = recovered.host;
  }
  const urls = buildBunnyUrls(ref, {
    captionLanguages: opts.captionLanguages || [],
    captionTracks: opts.captionTracks || [],
  });
  const result = emptyResult('bunny', ref.id, bunnyIdentity(ref));
  if (ref.libraryId) result.libraryId = ref.libraryId;
  result.host = ref.host;
  if (ref.token && ref.tokenScope === 'cdn') result.warnings.push('bunny_signed_url');
  for (const entry of urls.captions) {
    addCaption(result, {
      url: entry.url, lang: entry.lang, label: entry.label,
      extra: entry.observed ? {} : {verified: false},
    });
  }
  result.manifests.push(candidate({
    url: urls.hls, kind: 'hls', ext: 'm3u8',
    provider: 'bunny', providerId: ref.id,
  }));

  const hasFetch = Boolean(opts.fetch || typeof fetch !== 'undefined');
  if (opts.probeManifest !== false && hasFetch) {
    try {
      const text = await fetchBody('bunny', urls.hls, opts, {json: false});
      const parsed = parseBunnyManifest(text, urls.hls, {ref});
      result.captions.push(...parsed.captions);
      result.manifests.push(...parsed.manifests);
      result.warnings.push(...parsed.warnings);
      result.rejected.unsupported += parsed.rejected.unsupported;
    } catch (error) {
      if (error.code === 'bunny_aborted') throw error;
      result.warnings.push(`bunny_manifest_probe_${error.code || 'failed'}`);
    }
  }
  return finish(result);
}

// ------------------------------------------------------------------- Wistia

export function buildWistiaMediaUrl(mediaId) {
  const id = String(mediaId || '').trim();
  if (!/^[a-z0-9]{8,20}$/iu.test(id)) throw codedError('wistia_media_id_invalid');
  return `https://fast.wistia.com/embed/medias/${id}.json`;
}

/** Parse Wistia embed media JSON into captions + audio/HLS sources. */
export function parseWistiaMedia(json, opts = {}) {
  const media = json?.media;
  if (!media || typeof media !== 'object') throw codedError('wistia_media_not_found');
  const id = String(media.hashedId || opts.id || '');
  const result = emptyResult('wistia', id, id ? `wistia:${id}` : 'wistia:unknown');
  result.title = cleanText(media.name || '');
  result.durationSeconds = Math.max(0, Number(media.duration) || 0);
  const upgradeHttps = (u) => String(u || '').replace(/^http:\/\//i, 'https://');
  const captions = Array.isArray(media.captions) ? media.captions : (Array.isArray(media.text_tracks) ? media.text_tracks : []);
  for (const capTrack of captions.slice(0, MAX_ITEMS)) {
    const lang = cleanLang(capTrack.language || capTrack.lang || capTrack.srclang);
    addCaption(result, {
      url: upgradeHttps(capTrack.url || capTrack.src),
      lang,
      label: capTrack.label || capTrack.name || lang,
      isDefault: capTrack.isDefault === true || capTrack.default === true,
    });
  }
  const assets = Array.isArray(media.assets) ? media.assets : [];
  for (const asset of assets.slice(0, MAX_ITEMS)) {
    const assetUrl = upgradeHttps(String(asset?.url || '').replace(/\.bin(?=[?#]|$)/iu,
      asset?.ext ? `.${String(asset.ext).replace(/[^a-z0-9]/gi, '')}` : '.mp4'));
    const isHlsAsset = asset?.type === 'hls_video' || /mpegurl/i.test(asset?.contentType || '') || /\.m3u8/i.test(assetUrl);
    addSource(result, {
      url: assetUrl,
      type: isHlsAsset ? 'application/vnd.apple.mpegurl' : (asset?.contentType || ''),
      container: asset?.ext || asset?.container || '',
      label: asset?.display_name || asset?.type || '',
      bitrate: asset?.bitrate || 0,
      drm: Boolean(asset?.drm),
    });
  }
  return finish(result);
}

export async function resolveWistia(input, opts = {}) {
  const ref = detectProvider(input);
  if (!ref || ref.provider !== 'wistia') throw codedError('wistia_media_id_invalid');
  const json = await fetchBody('wistia', buildWistiaMediaUrl(ref.id), opts);
  return parseWistiaMedia(json, {id: ref.id});
}

// -------------------------------------------------------------- Dailymotion

export function buildDailymotionMetadataUrl(videoId) {
  const id = String(videoId || '').trim();
  if (!/^[a-z0-9]{5,12}$/iu.test(id)) throw codedError('dailymotion_video_id_invalid');
  return `https://www.dailymotion.com/player/metadata/video/${id}`;
}

/** Parse Dailymotion player metadata JSON into captions + HLS manifest. */
export function parseDailymotionMetadata(json, opts = {}) {
  if (!json || typeof json !== 'object' || json.error) throw codedError('dailymotion_video_not_found');
  const id = String(json.id || opts.id || '');
  const result = emptyResult('dailymotion', id, id ? `dailymotion:${id}` : 'dailymotion:unknown');
  result.title = cleanText(json.title || '');
  result.durationSeconds = Math.max(0, Number(json.duration) || 0);
  result.isLive = Boolean(json.is_live);
  const subData = json?.subtitles?.data && typeof json.subtitles.data === 'object' ? json.subtitles.data : {};
  for (const [langKey, entry] of Object.entries(subData).slice(0, MAX_ITEMS)) {
    const urls = Array.isArray(entry?.urls) ? entry.urls : (entry?.url ? [entry.url] : []);
    if (!urls.length) continue;
    addCaption(result, {
      url: urls[0],
      lang: langKey,
      label: entry?.label || langKey,
      isDefault: entry?.default === true,
    });
  }
  const qualities = json?.qualities && typeof json.qualities === 'object' ? json.qualities : {};
  for (const [qKey, list] of Object.entries(qualities).slice(0, MAX_ITEMS)) {
    if (!Array.isArray(list)) continue;
    for (const item of list.slice(0, MAX_ITEMS)) {
      addSource(result, {
        url: item?.url,
        type: item?.type || '',
        label: qKey,
      });
    }
  }
  return finish(result);
}

export async function resolveDailymotion(input, opts = {}) {
  const ref = detectProvider(input);
  if (!ref || ref.provider !== 'dailymotion') throw codedError('dailymotion_video_id_invalid');
  const json = await fetchBody('dailymotion', buildDailymotionMetadataUrl(ref.id), opts);
  return parseDailymotionMetadata(json, {id: ref.id});
}

// ----------------------------------------------------------------- dispatch

/**
 * resolveProvider(input, opts) -> result | null (null = not a provider
 * reference; the ladder simply skips this rung). Provider failures throw
 * coded ExactProvidersError so the attempt log can record the reason.
 */
export async function resolveProvider(input, opts = {}) {
  const ref = detectProvider(input);
  if (!ref) return null;
  switch (ref.provider) {
    case 'jw': return resolveJw(ref, opts);
    case 'vimeo': return resolveVimeo(ref, opts);
    case 'cloudflare': return resolveCloudflare(ref, opts);
    case 'brightcove': return resolveBrightcove(ref, opts);
    case 'mux': return resolveMux(ref, opts);
    case 'bunny': return resolveBunny(ref, opts);
    case 'wistia': return resolveWistia(ref, opts);
    case 'dailymotion': return resolveDailymotion(ref, opts);
    default: return null;
  }
}

export default resolveProvider;
