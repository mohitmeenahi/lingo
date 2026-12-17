// exact-segments.js — Lingo "Exact captions" segment-template rung.
//
// For MSE/blob players where NO manifest (HLS/DASH) and no direct file was
// ever seen, but the player itself fetched media segments over the network
// (recorded as bounded observations by media-sniff.mjs). From >=3 observed
// segment URLs this module:
//   1. infers a numeric URL template (one varying number; every other byte
//      of the URL — host, path, query, signed token — must be identical),
//   2. validates it with probes: an observed segment is fetched and
//      byte-sniffed, the step is refined, and the first/last segment are
//      discovered by bounded binary/exponential search (HEAD first),
//   3. enforces the AUDIO-ONLY gate before any bulk fetch, then
//   4. fetches all segments in parallel (default 8) and emits Whisper-ready
//      chunks in the same shape as exact-hls.js / exact-dash.js, streamed
//      process-as-arrives via opts.onChunk (primer at the playhead first).
//
// AUDIO ONLY, enforced in layers (never download video):
//   - a video-hinted template (video/720p/avc… tokens, .cmfv, video/*
//     content-type) is refused WITHOUT fetching a single byte;
//   - otherwise exactly one observed segment (plus the init fragment, when
//     fMP4/WebM) is probe-fetched and byte-sniffed: fMP4 hdlr / TS PMT
//     (via exact-hls transmux, which throws on a video stream) / WebM
//     CodecIDs / Ogg codec head. Video present, or audio unprovable
//     (unknown container, moof without init), aborts before bulk fetch;
//   - TS chunks are re-verified per chunk by the transmuxer;
//   - per-segment and total byte caps bound a mis-inferred template.
//
// Runs in the offscreen document (extension context, CORS-exempt fetch with
// host_permissions). No DOM, no chrome.* — fetch is injectable so inference,
// probing and downloading are unit-testable under Node with a mock fetch.
//
// Honest limitations (see also LIMITATIONS export):
//  - One numeric field only. Per-segment signed tokens, rotating CDN hosts,
//    hash-named segments and $Time$-style DASH templates cannot be inferred
//    (every non-index byte must match) — those fall back to live/PCM.
//  - Existence must be contiguous between first and last segment; a gap
//    (ad insertion, live window) fails the rung instead of guessing timing.
//  - Segment timing assumes uniform segment duration and that the first
//    existing segment is media time 0. Duration comes from the probe
//    segment (TS/ADTS/MP3 transmux, fMP4 trun), else opts.durationSec /
//    segment count, else the rung refuses rather than inventing timing.
//  - Live/unbounded streams are refused: discovery is probe-capped and a
//    last segment that keeps moving is not download-ahead material.
//  - AES-128-encrypted segments without a manifest key are unusable here
//    (the key URI lives in the manifest this rung never saw); encrypted
//    bytes fail the container sniff and the rung falls back. DRM likewise.

import {
  sniffContainer, transmuxTsAudio, transmuxAdtsAudio, parseMp3Frames,
  stripMuxedTsSegment, planChunks
} from './exact-hls.js';

export const LIMITATIONS = Object.freeze([
  'one numeric URL field only; per-segment tokens / rotating hosts / hash names cannot be inferred',
  'segments must exist contiguously from first to last; gaps fail the rung',
  'uniform segment duration assumed; first existing segment is media time 0',
  'live/unbounded segment streams refused (probe-capped discovery)',
  'encrypted segments without a manifest key are unusable; DRM refused',
  'standalone .mp4 segments (moov in every segment) are not Whisper-ready as a concatenation'
]);

export class ExactSegmentsError extends Error {
  constructor(code, message, details = {}) {
    super(message || code);
    this.name = 'ExactSegmentsError';
    this.code = code;
    Object.assign(this, details);
  }
}

const SKIP_HOST = /(?:^|\.)(?:googlevideo\.com|youtube\.com|youtu\.be|googleapis\.com|groq\.com)$/i;
const SEGMENT_EXTS = new Set([
  'ts', 'm2ts', 'm4s', 'cmfa', 'cmfv', 'frag', 'part',
  'mp4', 'm4a', 'aac', 'mp3', 'webm', 'ogg', 'oga', 'opus'
]);
const INIT_RE = /(?:^|[/_-])init(?:[-_][^/]*)?\.(?:mp4|webm|m4s)$/i;
const TOKEN_QUERY_KEY = /^(?:token|sig|signature|expires?|exp|auth|key|policy|hdnea|hdnts|hdntl|session|jwt|access_token|t|ts|e|h|hmac|md5|hash|nonce|verify|x-amz-signature|x-goog-signature)$/i;
const INDEX_QUERY_KEY = /^(?:sq|seg|segment|chunk|index|idx|part|fragment|frag|seq|sequence|n|i|num|number)$/i;
const SEG_WORD = /^(?:seg|segment|chunk|part|fragment|frag|media|audio|video|file|track|stream)$/i;
const AUDIO_TOKEN = /(?:^|[/_.\-])(?:audio|aud|aac|mp4a|opus|vorbis|mp3|m4a|ac-?3|ec-?3|sound|voice)(?:[/_.\-]|\d|$)|[/]a[/]/i;
const VIDEO_TOKEN = /(?:^|[/_.\-])(?:video|vid|avc1?|hev1?|hvc1?|vp0?9|vp0?8|av01|2160p?|1440p?|1080p?|720p?|540p?|480p?|360p?|240p?)(?:[/_.\-]|\d|$)|[/]v[/]/i;

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const gcd = (a, b) => (b ? gcd(b, a % b) : a);
const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => {
    clearTimeout(timer);
    reject(new ExactSegmentsError('aborted', 'Segment job aborted'));
  }, {once: true});
});
function throwIfAborted(signal) {
  if (signal?.aborted) throw new ExactSegmentsError('aborted', 'Segment job aborted');
}

// ------------------------------------------------------------- observations

function normalizeObservation(raw) {
  const url = typeof raw === 'string' ? raw : raw?.url;
  if (typeof url !== 'string') return null;
  let parsed;
  try { parsed = new URL(url); } catch { return null; }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (SKIP_HOST.test(parsed.hostname)) return null;
  const extMatch = /\.([a-z0-9]{2,5})$/i.exec(parsed.pathname);
  const ext = extMatch ? extMatch[1].toLowerCase() : '';
  const contentType = String(raw?.contentType || '').toLowerCase().split(';')[0].trim();
  const isInit = Boolean(raw?.isInit) || INIT_RE.test(parsed.pathname);
  if (!isInit && ext && !SEGMENT_EXTS.has(ext)) return null; // manifest/subtitle/…
  if (!isInit && !ext && contentType
      && !/mp2t|iso\.segment|^(?:audio|video)\//.test(contentType)) return null;

  // Audio/video hint: caller's classification wins; otherwise derive the
  // same way media-sniff.mjs does (kept in sync deliberately).
  let audioHint = ['audio', 'video', 'unknown'].includes(raw?.audioHint)
    ? raw.audioHint : null;
  let score = Number.isFinite(raw?.score) ? raw.score : 0;
  if (!audioHint) {
    if (ext === 'cmfa') score += 10;
    if (ext === 'cmfv') score -= 10;
    if (AUDIO_TOKEN.test(parsed.pathname)) score += 6;
    if (VIDEO_TOKEN.test(parsed.pathname)) score -= 6;
    if (/^audio\//.test(contentType)) score += 8;
    else if (/^video\//.test(contentType) && !/mp2t|iso\.segment/.test(contentType)) score -= 8;
    audioHint = score >= 4 ? 'audio' : score <= -4 ? 'video' : 'unknown';
  }
  const directory = parsed.pathname.slice(0, parsed.pathname.lastIndexOf('/') + 1);
  return {
    url: parsed.href, parsed, ext, isInit, audioHint, score, contentType,
    directory, origin: parsed.origin,
    lastSeen: Number(raw?.lastSeen) || 0, hits: Number(raw?.hits) || 1
  };
}

// --------------------------------------------------------------- inference

/**
 * inferSegmentTemplates(observations, {minObservations=3}) -> [template]
 * Ranked best-first. A template is plain serializable data:
 *   {kind:'segment-template', prefix, suffix, width, step, ext, audioHint,
 *    score, observedValues, observedUrls, initUrl, host, directory,
 *    position:'filename'|'directory'|'query', queryKey}
 * segmentTemplateUrl(template, value) rebuilds a URL; it reproduces every
 * observed URL exactly (verified during inference).
 */
export function inferSegmentTemplates(observations = [], opts = {}) {
  const minObservations = Math.max(3, opts.minObservations ?? 3);
  const byUrl = new Map();
  for (const raw of observations || []) {
    const obs = normalizeObservation(raw);
    if (!obs) continue;
    const prev = byUrl.get(obs.url);
    if (!prev || obs.lastSeen > prev.lastSeen) byUrl.set(obs.url, obs);
  }
  const all = [...byUrl.values()];
  const inits = all.filter((o) => o.isInit);
  const segments = all.filter((o) => !o.isInit);
  if (segments.length < minObservations) return [];

  // Group by skeleton: the URL with ONE numeric run blanked out. Every
  // other byte must match exactly, so per-segment tokens / rotating hosts /
  // hash names can never form a group of >=3.
  const groups = new Map();
  for (const obs of segments) {
    const href = obs.url;
    const pathStart = obs.origin.length;
    const hashAt = href.indexOf('#', pathStart);
    const searchable = href.slice(pathStart, hashAt === -1 ? undefined : hashAt);
    const queryAt = searchable.indexOf('?');
    const lastSlash = searchable.lastIndexOf('/', queryAt === -1 ? undefined : queryAt);
    for (const match of searchable.matchAll(/\d+/g)) {
      const run = match[0];
      const at = match.index;
      const value = Number(run);
      if (!Number.isSafeInteger(value) || value > 100_000_000 || run.length > 10) continue;
      const before = searchable.slice(0, at);
      const after = searchable.slice(at + run.length);
      const prevChar = before.slice(-1);
      const nextChar = after.slice(0, 1);
      const prevWord = (/([a-z]+)$/i.exec(before) || [])[1] || '';
      // A number buried inside an alphanumeric hash (abc123def) is an ID,
      // not an index — unless a segment word directly precedes it (seg001).
      if (/[a-z]/i.test(nextChar) && !SEG_WORD.test(prevWord)) continue;
      if (/[a-z]/i.test(prevChar) && prevWord.length > 12) continue;
      let position = 'directory';
      let queryKey = '';
      if (queryAt !== -1 && at > queryAt) {
        position = 'query';
        queryKey = (/[?&]([^=&]+)=[^&]*$/.exec(before) || [])[1] || '';
        if (TOKEN_QUERY_KEY.test(queryKey)) continue;
      } else if (at > lastSlash) position = 'filename';

      const prefix = href.slice(0, pathStart + at);
      const suffix = href.slice(pathStart + at + run.length);
      const key = `${prefix}\u0000${suffix}`;
      let group = groups.get(key);
      if (!group) {
        group = {
          prefix, suffix, position, queryKey, ext: obs.ext,
          directory: obs.directory, origin: obs.origin,
          byValue: new Map(), widths: new Set()
        };
        groups.set(key, group);
      }
      group.widths.add(run.length);
      const prev = group.byValue.get(value);
      if (!prev || obs.lastSeen > prev.lastSeen) group.byValue.set(value, obs);
    }
  }

  const templates = [];
  for (const group of groups.values()) {
    const values = [...group.byValue.keys()].sort((a, b) => a - b);
    if (values.length < minObservations) continue;
    let step = 0;
    for (let i = 1; i < values.length; i++) step = gcd(step, values[i] - values[i - 1]);
    if (!(step > 0)) continue;
    // Width: zero-padding is preserved (007 -> 008, 099 -> 100); unpadded
    // sequences (7, 8, 9 / 99, 100) format naturally. The chosen width must
    // reproduce every observed URL byte-for-byte.
    const observedUrls = values.map((v) => group.byValue.get(v).url);
    const anyLeadingZero = values.some((v, i) => {
      const run = observedUrls[i].slice(group.prefix.length,
        observedUrls[i].length - group.suffix.length);
      return run.length > 1 && run.startsWith('0');
    });
    const width = anyLeadingZero ? Math.max(...group.widths) : 0;
    const template = {
      kind: 'segment-template',
      prefix: group.prefix, suffix: group.suffix, width, step,
      ext: group.ext, position: group.position, queryKey: group.queryKey,
      host: (() => { try { return new URL(group.origin).hostname; } catch { return ''; } })(),
      directory: group.directory,
      observedValues: values, observedUrls,
      initUrl: null, audioHint: 'unknown', score: 0
    };
    if (!values.every((v, i) => segmentTemplateUrl(template, v) === observedUrls[i])) continue;

    const hints = values.map((v) => group.byValue.get(v).audioHint);
    const audioCount = hints.filter((h) => h === 'audio').length;
    const videoCount = hints.filter((h) => h === 'video').length;
    template.audioHint = audioCount && !videoCount ? 'audio'
      : videoCount && !audioCount ? 'video' : 'unknown';

    // Attach an observed init fragment from the same directory (fMP4/WebM
    // segments are unverifiable and unplayable without it).
    const initCandidates = inits
      .filter((o) => o.origin === group.origin && o.directory === group.directory
        && o.audioHint !== 'video')
      .sort((a, b) => (b.audioHint === 'audio') - (a.audioHint === 'audio')
        || b.lastSeen - a.lastSeen);
    if (initCandidates.length) template.initUrl = initCandidates[0].url;

    let score = 0;
    if (template.audioHint === 'audio') score += 40;
    if (template.audioHint === 'video') score -= 60;
    if (group.ext === 'cmfa') score += 10;
    if (group.ext === 'cmfv') score -= 10;
    score += Math.min(values.length, 12) * 2;
    if (group.position === 'filename') score += 8;
    else if (group.position === 'query') score += INDEX_QUERY_KEY.test(group.queryKey) ? 6 : 0;
    else score += 2;
    if (step === 1) score += 6;
    else if (step <= 12) score += 3;
    if (template.initUrl) score += 5;
    if (['m4s', 'ts', 'cmfa'].includes(group.ext)) score += 3;
    if (!group.ext) score -= 3;
    const newest = Math.max(...values.map((v) => group.byValue.get(v).lastSeen));
    template.score = score;
    template.newestObservedAt = newest;
    templates.push(template);
  }
  return templates.sort((a, b) => b.score - a.score
    || b.observedValues.length - a.observedValues.length
    || b.newestObservedAt - a.newestObservedAt);
}

export function inferSegmentTemplate(observations = [], opts = {}) {
  const templates = inferSegmentTemplates(observations, opts);
  if (!templates.length) {
    throw new ExactSegmentsError('no_segment_template',
      'Fewer than 3 observed segment URLs share a numeric template ' +
      '(per-segment tokens, rotating hosts or hash names cannot be inferred).');
  }
  return templates[0];
}

export function segmentTemplateUrl(template, value) {
  const digits = template.width
    ? String(value).padStart(template.width, '0') : String(value);
  return `${template.prefix}${digits}${template.suffix}`;
}

// ------------------------------------------------------------------ fetching

function makeFetcher(opts, stats) {
  const fetchFn = opts.fetch || globalThis.fetch?.bind(globalThis);
  if (!fetchFn) throw new ExactSegmentsError('no_fetch', 'No fetch available');
  const retries = clamp(opts.retries ?? 2, 0, 5);
  const maxSegmentBytes = opts.maxSegmentBytes ?? 16 * 1024 * 1024;

  async function raw(url, {method = 'GET', range = null} = {}) {
    throwIfAborted(opts.signal);
    const headers = {...(opts.headers || {})};
    if (range) headers.Range = range;
    const res = await fetchFn(url, {
      method, headers, credentials: opts.credentials ?? 'include',
      signal: opts.signal
    });
    return {
      status: res.status,
      ok: res.status >= 200 && res.status < 300,
      contentType: (res.headers?.get?.('content-type') || '')
        .toLowerCase().split(';')[0].trim(),
      contentLength: Number(res.headers?.get?.('content-length')) || 0,
      hasContentLength: Boolean(res.headers?.has?.('content-length')),
      body: res.body || null,
      arrayBuffer: () => res.arrayBuffer()
    };
  }

  // Full GET with byte cap + bounded retries. Returns null on 404/410 so
  // discovery/gap handling decides what absence means.
  async function getBytes(url, {cap = maxSegmentBytes, allowAbsent = false} = {}) {
    let lastError = null;
    for (let attempt = 0; attempt <= retries; attempt++) {
      throwIfAborted(opts.signal);
      let res;
      try {
        res = await raw(url);
      } catch (err) {
        if (opts.signal?.aborted) throw err;
        lastError = err;
        if (attempt < retries) { stats.retries++; await sleep(300 * (attempt + 1), opts.signal); continue; }
        throw new ExactSegmentsError('segment_fetch_failed',
          'Segment fetch failed', {cause: lastError});
      }
      if (res.status === 404 || res.status === 410) {
        await res.body?.cancel?.().catch(() => {});
        if (allowAbsent) return null;
        throw new ExactSegmentsError('segment_gap',
          'Segment missing inside the discovered range',
          {status: res.status});
      }
      if (res.status === 401 || res.status === 403) {
        await res.body?.cancel?.().catch(() => {});
        throw new ExactSegmentsError('segment_forbidden',
          `Segment fetch ${res.status} (signed URL expired?)`,
          {status: res.status});
      }
      if (!res.ok) {
        await res.body?.cancel?.().catch(() => {});
        if ([429, 500, 502, 503, 504].includes(res.status) && attempt < retries) {
          stats.retries++;
          await sleep(300 * (attempt + 1), opts.signal);
          continue;
        }
        throw new ExactSegmentsError('segment_http',
          `Segment fetch ${res.status}`, {status: res.status});
      }
      if (res.contentLength > cap) {
        await res.body?.cancel?.().catch(() => {});
        throw new ExactSegmentsError('segment_too_large',
          `Segment declares ${res.contentLength} bytes (cap ${cap})`,
          {contentLength: res.contentLength});
      }
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (bytes.length > cap) {
        throw new ExactSegmentsError('segment_too_large',
          `Segment is ${bytes.length} bytes (cap ${cap})`);
      }
      stats.bytesFetched += bytes.length;
      return {bytes, contentType: res.contentType, status: res.status};
    }
    throw lastError || new ExactSegmentsError('segment_fetch_failed', 'Segment fetch failed');
  }

  // Existence probe: HEAD first (cheap), Range-GET fallback when HEAD is
  // not implemented. Soft-404s (200 text/html, empty body) count as absent.
  // 401/403 is 'forbidden', NOT absent: the caller re-checks a known-good
  // observed URL to tell token expiry from a missing segment.
  async function probeExists(url, attempt = 0) {
    stats.probes++;
    let res = await raw(url, {method: 'HEAD'}).catch((err) => {
      if (opts.signal?.aborted) throw err;
      return null;
    });
    if (!res || res.status === 405 || res.status === 501) {
      res = await raw(url, {range: 'bytes=0-0'});
      const exists = (res.status === 200 || res.status === 206)
        && res.contentType !== 'text/html';
      await res.body?.cancel?.().catch(() => {});
      if (exists) return 'exists';
      if (res.status === 404 || res.status === 410) return 'absent';
      if (res.status === 401 || res.status === 403) return 'forbidden';
      if ([429, 500, 502, 503, 504].includes(res.status) && attempt < retries) {
        stats.retries++;
        await sleep(300 * (attempt + 1) + Math.random() * 100, opts.signal);
        return probeExists(url, attempt + 1);
      }
      throw new ExactSegmentsError('segment_probe_failed',
        `Probe ${res.status}`, {status: res.status});
    }
    if (res.status === 200 || res.status === 206) {
      if (res.contentType === 'text/html' || res.contentLength === 0
          && res.hasContentLength) return 'absent';
      return 'exists';
    }
    if (res.status === 404 || res.status === 410) return 'absent';
    if (res.status === 401 || res.status === 403) return 'forbidden';
    if ([429, 500, 502, 503, 504].includes(res.status) && attempt < retries) {
      stats.retries++;
      await sleep(300 * (attempt + 1) + Math.random() * 100, opts.signal);
      return probeExists(url, attempt + 1);
    }
    throw new ExactSegmentsError('segment_probe_failed',
      `Probe ${res.status}`, {status: res.status});
  }

  return {getBytes, probeExists, maxSegmentBytes};
}

// ------------------------------------------------------------ format / gate

function latin1(bytes, limit = 65536) {
  const slice = bytes.subarray(0, Math.min(bytes.length, limit));
  let out = '';
  for (let i = 0; i < slice.length; i += 8192) {
    out += String.fromCharCode(...slice.subarray(i, i + 8192));
  }
  return out;
}

// Minimal fMP4 facts: init track handlers/timescale (via sniffContainer
// for handlers) and one segment's duration from moof>traf>tfhd/trun.
function mp4Boxes(bytes, start, end) {
  const boxes = [];
  let pos = start;
  while (pos + 8 <= end) {
    let size = (bytes[pos] * 2 ** 24 + bytes[pos + 1] * 2 ** 16
      + bytes[pos + 2] * 2 ** 8 + bytes[pos + 3]);
    const type = latin1(bytes.subarray(pos + 4, pos + 8), 4);
    let header = 8;
    if (size === 1 && pos + 16 <= end) {
      size = Number(new DataView(bytes.buffer, bytes.byteOffset + pos + 8, 8)
        .getBigUint64(0));
      header = 16;
    } else if (size === 0) size = end - pos;
    if (size < header || pos + size > end) break;
    boxes.push({type, start: pos, dataStart: pos + header, end: pos + size});
    pos += size;
  }
  return boxes;
}
const childBox = (bytes, parent, type) =>
  mp4Boxes(bytes, parent.dataStart, parent.end).find((b) => b.type === type) || null;

function fmp4SegmentDurationSec(initBytes, segmentBytes) {
  if (!initBytes) return null;
  const moov = mp4Boxes(initBytes, 0, initBytes.length).find((b) => b.type === 'moov');
  if (!moov) return null;
  let timescale = 0;
  for (const trak of mp4Boxes(initBytes, moov.dataStart, moov.end)
      .filter((b) => b.type === 'trak')) {
    const mdia = childBox(initBytes, trak, 'mdia');
    const hdlr = mdia && childBox(initBytes, mdia, 'hdlr');
    const mdhd = mdia && childBox(initBytes, mdia, 'mdhd');
    if (!hdlr || !mdhd) continue;
    if (latin1(initBytes.subarray(hdlr.dataStart + 8, hdlr.dataStart + 12), 4) !== 'soun') continue;
    const view = new DataView(initBytes.buffer, initBytes.byteOffset, initBytes.byteLength);
    timescale = initBytes[mdhd.dataStart] === 1
      ? view.getUint32(mdhd.dataStart + 20) : view.getUint32(mdhd.dataStart + 12);
    break;
  }
  if (!timescale) return null;
  const moof = mp4Boxes(segmentBytes, 0, segmentBytes.length).find((b) => b.type === 'moof');
  if (!moof) return null;
  let totalUnits = 0;
  for (const traf of mp4Boxes(segmentBytes, moof.dataStart, moof.end)
      .filter((b) => b.type === 'traf')) {
    const tfhd = childBox(segmentBytes, traf, 'tfhd');
    if (!tfhd) continue;
    const view = new DataView(segmentBytes.buffer,
      segmentBytes.byteOffset, segmentBytes.byteLength);
    const flags = view.getUint32(tfhd.dataStart) & 0xffffff;
    let pos = tfhd.dataStart + 8; // version/flags + track_ID
    if (flags & 0x000001) pos += 8;  // base-data-offset
    if (flags & 0x000002) pos += 4;  // sample-description-index
    let defaultDuration = 0;
    if (flags & 0x000008) { defaultDuration = view.getUint32(pos); pos += 4; }
    for (const trun of mp4Boxes(segmentBytes, traf.dataStart, traf.end)
        .filter((b) => b.type === 'trun')) {
      const trunFlags = view.getUint32(trun.dataStart) & 0xffffff;
      const sampleCount = view.getUint32(trun.dataStart + 4);
      let p = trun.dataStart + 8;
      if (trunFlags & 0x000001) p += 4; // data-offset
      if (trunFlags & 0x000004) p += 4; // first-sample-flags
      const hasDuration = Boolean(trunFlags & 0x000100);
      const entryBytes = (hasDuration ? 4 : 0)
        + (trunFlags & 0x000200 ? 4 : 0) + (trunFlags & 0x000400 ? 4 : 0)
        + (trunFlags & 0x000800 ? 4 : 0);
      if (hasDuration) {
        for (let i = 0; i < sampleCount && p + 4 <= trun.end; i++) {
          totalUnits += view.getUint32(p);
          p += entryBytes;
        }
      } else if (defaultDuration) totalUnits += defaultDuration * sampleCount;
    }
  }
  return totalUnits > 0 ? totalUnits / timescale : null;
}

// Decide the container from probe bytes and enforce the audio-only gate.
// Returns {container, mimeType, extension, whisperReady, segmentDurationSec,
// codec}. Throws ExactSegmentsError on video / unprovable audio.
function asSegmentsError(err) {
  return err instanceof ExactSegmentsError ? err
    : new ExactSegmentsError(err.code || 'segment_format_failed', err.message);
}

function gateFormat(template, probe, init, opts, warnings) {
  const bytes = probe.bytes;
  const sniff = sniffContainer(bytes);
  const videoContentType = /^video\//.test(probe.contentType)
    && !/mp2t|iso\.segment/.test(probe.contentType);

  if (sniff.container === 'ts' || template.ext === 'ts' || template.ext === 'm2ts') {
    // Transmux is the gate: it throws video_track_present on a video PMT
    // stream (unless allowMuxed) and yields the exact segment duration.
    let transmux;
    try {
      transmux = transmuxTsAudio(bytes, {
        allowMuxed: Boolean(opts.allowMuxed),
        preferredLanguage: opts.language
      });
    } catch (err) { throw asSegmentsError(err); }
    return {
      container: 'ts', codec: transmux.codec,
      segmentDurationSec: transmux.durationSec || null
    };
  }
  if (sniff.container === 'aac-adts') {
    let transmux;
    try { transmux = transmuxAdtsAudio(bytes); }
    catch (err) { throw asSegmentsError(err); }
    return {
      container: 'aac-adts', codec: 'aac',
      segmentDurationSec: transmux.durationSec || null
    };
  }
  if (sniff.container === 'mp3') {
    const parsed = parseMp3Frames(bytes);
    if (!parsed.frames.length) {
      throw new ExactSegmentsError('unknown_segment_container',
        'Probe segment looks like MP3 but contains no valid frames.');
    }
    return {container: 'mp3', codec: 'mp3', segmentDurationSec: parsed.durationSec || null};
  }
  if (sniff.container === 'ogg') {
    const head = latin1(bytes, 4096);
    if (/theora/i.test(head)) {
      throw new ExactSegmentsError('video_track_present',
        'Ogg segment carries Theora video; refusing (audio-only rule).');
    }
    if (!/OpusHead|vorbis/i.test(head)) {
      throw new ExactSegmentsError('unknown_segment_container',
        'Ogg segment codec head is neither Opus nor Vorbis; cannot prove audio-only.');
    }
    return {container: 'ogg', codec: /OpusHead/.test(head) ? 'opus' : 'vorbis',
      segmentDurationSec: null};
  }

  const isFmp4 = sniff.container === 'fmp4'
    || mp4Boxes(bytes, 0, Math.min(bytes.length, 1 << 20))
      .some((b) => ['moof', 'styp', 'ftyp'].includes(b.type));
  if (isFmp4) {
    if (init?.bytes) {
      const initSniff = sniffContainer(init.bytes);
      if (initSniff.hasVideo) {
        throw new ExactSegmentsError('video_track_present',
          'Init fragment contains a video track; refusing (audio-only rule).');
      }
      if (!initSniff.hasAudio) {
        throw new ExactSegmentsError('unknown_segment_container',
          'Init fragment has no identifiable audio track; cannot prove audio-only.');
      }
      return {
        container: 'fmp4', codec: null,
        segmentDurationSec: fmp4SegmentDurationSec(init.bytes, bytes)
      };
    }
    // No init: only a segment carrying its own moov can be verified.
    if (sniff.hasVideo) {
      throw new ExactSegmentsError('video_track_present',
        'Segment contains a video track; refusing (audio-only rule).');
    }
    if (sniff.hasAudio) {
      if (!opts.allowNotWhisperReady) {
        throw new ExactSegmentsError('segment_needs_transmux',
          'Standalone MP4 segments (moov per segment) are not Whisper-ready as a concatenation.');
      }
      warnings.push('standalone MP4 segments (moov per segment): concatenated ' +
        'chunks are not Whisper-ready');
      return {container: 'standalone-mp4', codec: null, segmentDurationSec: null};
    }
    throw new ExactSegmentsError('segment_init_missing',
      'fMP4 media segments without an init fragment cannot be verified ' +
      'audio-only or decoded; refusing.');
  }

  const isWebm = template.ext === 'webm'
    || (bytes.length >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45
      && bytes[2] === 0xdf && bytes[3] === 0xa3)
    || (bytes.length >= 4 && bytes[0] === 0x1f && bytes[1] === 0x43
      && bytes[2] === 0xb6 && bytes[3] === 0x75); // Cluster
  if (isWebm) {
    if (!init?.bytes) {
      throw new ExactSegmentsError('segment_init_missing',
        'WebM segments without an init segment cannot be verified audio-only; refusing.');
    }
    const head = latin1(init.bytes);
    if (/V_(?:VP8|VP9|AV1|MPEG|THEORA)/.test(head)) {
      throw new ExactSegmentsError('video_track_present',
        'WebM init declares a video codec; refusing (audio-only rule).');
    }
    if (!/A_(?:OPUS|VORBIS|AAC|MPEG|FLAC)/.test(head)) {
      throw new ExactSegmentsError('unknown_segment_container',
        'WebM init declares no known audio codec; cannot prove audio-only.');
    }
    return {container: 'webm', codec: null, segmentDurationSec: null};
  }

  throw new ExactSegmentsError('unknown_segment_container',
    `Probe segment container is unrecognisable (${probe.contentType || 'no content-type'}); ` +
    'cannot prove audio-only, refusing.' + (videoContentType ? ' Content-type says video.' : ''));
}

// ------------------------------------------------------- probe / discovery

/**
 * validateSegmentTemplate(template, opts) -> {
 *   template,            // step possibly refined by probing
 *   firstValue, lastValue, count,
 *   container, codec, segmentDurationSec|null,
 *   probe: {value, url, bytes, contentType},   // reused by the downloader
 *   init: {url, bytes}|null, warnings, stats }
 * Fetches ONE observed segment (+init) and HEAD-probes the boundaries.
 * Throws on video, unprovable audio, expired signatures, unbounded/live
 * ranges, or a template whose neighbours do not exist.
 */
export async function validateSegmentTemplate(template, opts = {}) {
  const stats = opts._stats || {probes: 0, bytesFetched: 0, retries: 0, segmentsFetched: 0, discardedBytes: 0};
  const fetcher = makeFetcher(opts, stats);
  const warnings = [];
  const maxProbes = opts.maxProbes ?? 80;
  const maxSegments = opts.maxSegments ?? 5000;

  // Pre-fetch gate: a clearly-video template is never fetched at all.
  if (template.audioHint === 'video' || template.ext === 'cmfv') {
    throw new ExactSegmentsError('video_segment_template',
      'Observed segment template is video-hinted; refusing without fetching.');
  }

  const observed = [...template.observedValues].sort((a, b) => a - b);
  const probeValue = observed[Math.floor(observed.length / 2)];
  const probeUrl = segmentTemplateUrl(template, probeValue);
  const probeResult = await fetcher.getBytes(probeUrl);
  if (probeResult.contentType === 'text/html' || !probeResult.bytes.length) {
    throw new ExactSegmentsError('segment_probe_invalid',
      `Observed segment returned ${probeResult.contentType || 'an empty body'}; ` +
      'the template or its signature is no longer valid.', {url: probeUrl});
  }
  const probe = {value: probeValue, url: probeUrl, ...probeResult};

  // Init fragment: observed first; derived same-directory names only when
  // the probe segment is a bare fMP4 fragment that needs one.
  let init = null;
  const fetchInit = async (url, {allowAbsent = false} = {}) => {
    const result = await fetcher.getBytes(url, {
      cap: 4 * 1024 * 1024, allowAbsent
    }).catch((err) => {
      if (allowAbsent && ['segment_forbidden', 'segment_http'].includes(err.code)) return null;
      throw err;
    });
    return result?.bytes.length ? {url, bytes: result.bytes} : null;
  };
  if (template.initUrl) init = await fetchInit(template.initUrl);
  if (!init && ['m4s', 'cmfa', 'mp4'].includes(template.ext)) {
    const sniff = sniffContainer(probe.bytes);
    const bareFragment = !sniff.hasAudio && !sniff.hasVideo;
    if (bareFragment) {
      const directoryUrl = template.prefix.slice(0, template.prefix.lastIndexOf('/') + 1);
      for (const name of ['init.mp4', 'init.m4s', 'audio-init.mp4', 'init-audio.mp4', 'init-a.mp4', 'init.m4a']) {
        init = await fetchInit(directoryUrl + name, {allowAbsent: true});
        if (init && sniffContainer(init.bytes).hasAudio
            && !sniffContainer(init.bytes).hasVideo) {
          warnings.push(`init fragment derived by probing ${name}`);
          break;
        }
        init = null;
      }
    }
  }

  const format = gateFormat(template, probe, init, opts, warnings);

  // Existence oracle with 403 disambiguation + probe budget + memo.
  const existence = new Map(observed.map((v) => [v, true]));
  existence.set(probeValue, true);
  let knownGoodChecked = false;
  const exists = async (value) => {
    if (existence.has(value)) return existence.get(value);
    if (stats.probes >= maxProbes) {
      throw new ExactSegmentsError('segment_discovery_unbounded',
        `Segment discovery exceeded ${maxProbes} probes (live/unbounded stream?).`);
    }
    const url = segmentTemplateUrl(template, value);
    let verdict = await fetcher.probeExists(url);
    if (verdict === 'forbidden') {
      // Missing segment or expired signature? Re-check a known-good URL:
      // if it still answers, this candidate is simply absent (many CDNs
      // 403 nonexistent objects); if not, the signature is dead.
      if (!knownGoodChecked) {
        knownGoodChecked = true;
        const good = await fetcher.probeExists(probeUrl);
        if (good !== 'exists') {
          throw new ExactSegmentsError('segment_forbidden',
            'Observed segment URL now returns 401/403; signed URL expired.',
            {url: probeUrl});
        }
      }
      verdict = 'absent';
    }
    existence.set(value, verdict === 'exists');
    return verdict === 'exists';
  };

  // Step refinement: observations may be sparse (seeks), so the gcd step
  // can skip real segments. Probe divisor offsets between observed values;
  // a hit shrinks the step. Bounded, and skipped for huge steps where the
  // coverage check below is the guard instead.
  let step = template.step;
  if (step > 1) {
    const offsets = new Set();
    for (let k = 2; k <= 12; k++) if (step % k === 0) offsets.add(step / k);
    if (step <= 60) for (let d = 1; d < step; d++) offsets.add(d);
    for (const offset of [...offsets].sort((a, b) => a - b)) {
      if (offset >= step) continue;
      if (await exists(observed[0] + offset)) {
        step = gcd(step, offset);
        if (step === 1) break;
      }
    }
    if (step !== template.step) {
      warnings.push(`segment step refined ${template.step} -> ${step} by probing`);
    }
  }
  const refined = {...template, step};

  // First segment: values are residue + k*step, k >= 0. The common case
  // (starts at 0/1) costs one probe; otherwise binary search, assuming
  // contiguity (gaps are caught again at fetch time).
  const residue = ((observed[0] % step) + step) % step;
  const kObservedMin = (observed[0] - residue) / step;
  const kObservedMax = (observed[observed.length - 1] - residue) / step;
  let kFirst;
  if (await exists(residue)) kFirst = 0;
  else {
    let lo = 0;               // known absent (residue probed above)
    let hi = kObservedMin;    // known present
    while (hi - lo > 1) {
      const mid = Math.floor((lo + hi) / 2);
      if (await exists(residue + mid * step)) hi = mid; else lo = mid;
    }
    kFirst = hi;
  }

  // Last segment: estimate from duration when possible, else exponential
  // search upward from the newest observed, then binary search. A range
  // that outgrows maxSegments (or the duration-implied bound) is treated
  // as live/unbounded and refused.
  const durationBound = opts.durationSec > 0
    ? Math.ceil(opts.durationSec * 2) + 10 : Infinity; // segments >= ~0.5s
  const kCap = kFirst + Math.min(maxSegments, durationBound) - 1;
  let kLast = null;
  const segDurEstimate = opts.segmentDurationSec || format.segmentDurationSec;
  if (opts.durationSec > 0 && segDurEstimate > 0) {
    const estimatedCount = Math.max(1, Math.round(opts.durationSec / segDurEstimate));
    let k = kFirst + estimatedCount - 1;
    if (k >= kObservedMax && k <= kCap && await exists(residue + k * step)) {
      if (!(await exists(residue + (k + 1) * step))) kLast = k;
    }
  }
  if (kLast === null) {
    let lo = kObservedMax;    // known present
    let offset = 1;
    let hi = null;            // known absent
    while (hi === null) {
      const k = kObservedMax + offset;
      if (k > kCap) {
        throw new ExactSegmentsError('segment_discovery_unbounded',
          `Segment range exceeds ${Math.min(maxSegments, durationBound)} segments ` +
          '(live/unbounded stream?); refusing download-ahead.');
      }
      if (await exists(residue + k * step)) { lo = k; offset *= 2; }
      else hi = k;
    }
    while (hi - lo > 1) {
      const mid = Math.floor((lo + hi) / 2);
      if (await exists(residue + mid * step)) lo = mid; else hi = mid;
    }
    kLast = lo;
  }

  const count = kLast - kFirst + 1;
  const firstValue = residue + kFirst * step;
  const lastValue = residue + kLast * step;
  if (firstValue > 0 && count < observed.length) {
    throw new ExactSegmentsError('segment_template_invalid',
      'Discovered segment range is smaller than the observations.');
  }
  return {
    template: refined,
    firstValue, lastValue, count,
    container: format.container, codec: format.codec,
    segmentDurationSec: format.segmentDurationSec,
    probe, init, warnings, stats
  };
}

// ---------------------------------------------------------------- download

const CHUNK_FORMAT = {
  fmp4: {mimeType: 'audio/mp4', extension: 'm4a', whisperReady: true},
  webm: {mimeType: 'audio/webm', extension: 'webm', whisperReady: true},
  mp3: {mimeType: 'audio/mpeg', extension: 'mp3', whisperReady: true},
  ogg: {mimeType: 'audio/ogg', extension: 'ogg', whisperReady: true},
  'standalone-mp4': {mimeType: 'audio/mp4', extension: 'm4a', whisperReady: false}
};

async function downloadFromTemplate(template, opts, stats) {
  const validated = await validateSegmentTemplate(template, {...opts, _stats: stats});
  const warnings = [...validated.warnings];
  const {count, firstValue} = validated;
  const step = validated.template.step;

  // Segment duration: caller > probe-measured > duration/count. Without
  // any of these, cue timing would be invented — refuse (unless the caller
  // explicitly accepts an assumed duration).
  let segmentDurationSec = opts.segmentDurationSec
    || validated.segmentDurationSec || null;
  let durationSource = opts.segmentDurationSec ? 'caller'
    : validated.segmentDurationSec ? 'probe' : null;
  if (!segmentDurationSec && opts.durationSec > 0) {
    segmentDurationSec = opts.durationSec / count;
    durationSource = 'duration/count';
    warnings.push('segment duration derived from total duration / segment count; ' +
      'chunk timing assumes perfectly uniform segments');
  }
  if (!segmentDurationSec && opts.allowUnknownDuration) {
    segmentDurationSec = opts.assumedSegmentDurationSec ?? 6;
    durationSource = 'assumed';
    warnings.push(`segment duration assumed ${segmentDurationSec}s; cue timing is approximate`);
  }
  if (!segmentDurationSec) {
    throw new ExactSegmentsError('segment_duration_unknown',
      'Cannot determine segment duration (no probe timing, no total duration); ' +
      'refusing to invent cue timing.');
  }
  if (opts.durationSec > 0 && durationSource === 'probe') {
    const implied = segmentDurationSec * count;
    if (implied < opts.durationSec * 0.5) {
      throw new ExactSegmentsError('segment_coverage_mismatch',
        `Discovered segments cover ~${Math.round(implied)}s of a ` +
        `${Math.round(opts.durationSec)}s video (sparse template or live window).`);
    }
    if (Math.abs(implied - opts.durationSec) > Math.max(15, opts.durationSec * 0.15)) {
      warnings.push(`segments imply ${implied.toFixed(1)}s vs player duration ` +
        `${opts.durationSec.toFixed(1)}s`);
    }
  }

  const segments = Array.from({length: count}, (_, i) => ({
    index: i,
    value: firstValue + i * step,
    duration: segmentDurationSec,
    startSec: i * segmentDurationSec,
    endSec: (i + 1) * segmentDurationSec
  }));
  const chunks = planChunks(segments, opts);
  const durationSec = count * segmentDurationSec;

  // Fetch order: primer chunk first, then forward, then backfill (the
  // plan's own order), deduplicated across chunk overlaps.
  const order = [];
  const seen = new Set();
  for (const chunk of chunks) {
    for (let i = chunk.overlapSegFrom; i < chunk.overlapSegTo; i++) {
      if (!seen.has(i)) { seen.add(i); order.push(i); }
    }
  }
  const refCount = new Array(count).fill(0);
  for (const chunk of chunks) {
    for (let i = chunk.overlapSegFrom; i < chunk.overlapSegTo; i++) refCount[i]++;
  }

  const ctl = new AbortController();
  if (opts.signal?.aborted) ctl.abort();
  else opts.signal?.addEventListener('abort', () => ctl.abort(), {once: true});
  const fetcher = makeFetcher({...opts, signal: ctl.signal}, stats);
  const maxTotalBytes = opts.maxTotalBytes ?? 512 * 1024 * 1024;
  const concurrency = clamp(opts.concurrency ?? 8, 1, 8);

  const buffers = new Array(count).fill(null);
  const tsStripState = validated.container === 'ts' && opts.allowMuxed ? {} : null;
  const probeIdx = segments.findIndex((s) => s.value === validated.probe.value);
  if (probeIdx >= 0) {
    buffers[probeIdx] = tsStripState
      ? stripMuxedTsSegment(validated.probe.bytes, tsStripState).bytes
      : validated.probe.bytes;
  }
  stats.segmentsFetched++; // the probe segment

  const chunkWaiters = chunks.map(() => {
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    return {remaining: 0, promise, resolve};
  });
  const segToChunks = Array.from({length: count}, () => []);
  chunks.forEach((chunk, ci) => {
    for (let i = chunk.overlapSegFrom; i < chunk.overlapSegTo; i++) {
      segToChunks[i].push(ci);
      if (!buffers[i]) chunkWaiters[ci].remaining++;
    }
    if (!chunkWaiters[ci].remaining) chunkWaiters[ci].resolve();
  });

  let fatal = null;
  let cursor = 0;
  const MAX_BUFFERED_BYTES = opts.maxBufferedBytes ?? 32 * 1024 * 1024;
  let bufferedBytes = probeIdx >= 0 ? (buffers[probeIdx]?.byteLength || 0) : 0;
  let activeChunkIdx = 0;
  let bpWaiters = [];
  const releaseBackpressure = () => {
    const waiters = bpWaiters;
    bpWaiters = [];
    for (const fn of waiters) fn();
  };
  const waitBackpressure = async (segIdx) => {
    while (!fatal && !ctl.signal.aborted && bufferedBytes >= MAX_BUFFERED_BYTES) {
      const neededSoon = segToChunks[segIdx].some((ci) => ci <= activeChunkIdx + 1);
      if (neededSoon) break;
      await new Promise((resolve) => {
        const onAbort = () => resolve();
        ctl.signal.addEventListener('abort', onAbort, {once: true});
        bpWaiters.push(() => {
          ctl.signal.removeEventListener('abort', onAbort);
          resolve();
        });
      });
    }
  };
  const worker = async () => {
    while (!fatal && cursor < order.length) {
      const i = order[cursor++];
      if (buffers[i]) continue;
      try {
        await waitBackpressure(i);
        if (fatal || ctl.signal.aborted) { releaseBackpressure(); return; }
        const url = segmentTemplateUrl(validated.template, segments[i].value);
        const {bytes, contentType} = await fetcher.getBytes(url);
        if (contentType === 'text/html' || !bytes.length) {
          throw new ExactSegmentsError('segment_gap',
            `Segment ${segments[i].value} returned ${contentType || 'an empty body'} ` +
            'inside the discovered range.');
        }
        if (stats.bytesFetched > maxTotalBytes) {
          throw new ExactSegmentsError('segments_too_large',
            `Segment download exceeded ${maxTotalBytes} bytes; aborting.`);
        }
        if (validated.container === 'ts') {
          if (tsStripState) {
            const stripped = stripMuxedTsSegment(bytes, tsStripState);
            buffers[i] = stripped.bytes;
            stats.discardedBytes = (stats.discardedBytes || 0) + stripped.discardedBytes;
          } else {
            const segSniff = sniffContainer(bytes);
            if (segSniff.hasVideo) {
              throw new ExactSegmentsError('video_track_present',
                'TS segment contains a video stream; aborting (audio-only rule).');
            }
            buffers[i] = bytes;
          }
        } else {
          buffers[i] = bytes;
        }
        bufferedBytes += buffers[i]?.byteLength || 0;
        stats.segmentsFetched++;
        opts.onProgress?.({
          fetched: stats.segmentsFetched, total: count,
          bytes: stats.bytesFetched
        });
        for (const ci of segToChunks[i]) {
          if (--chunkWaiters[ci].remaining === 0) chunkWaiters[ci].resolve();
        }
      } catch (err) {
        if (!fatal) fatal = err;
        ctl.abort();
        releaseBackpressure();
        for (const waiter of chunkWaiters) waiter.resolve();
        return;
      }
    }
  };
  const workersDone = Promise.all(
    Array.from({length: Math.min(concurrency, order.length)}, worker));

  const outChunks = [];
  try {
    for (let ci = 0; ci < chunks.length; ci++) {
      activeChunkIdx = ci;
      releaseBackpressure();
      await chunkWaiters[ci].promise;
      if (fatal) throw fatal;
      throwIfAborted(opts.signal);
      const plan = chunks[ci];
      const segmentBuffers = [];
      for (let i = plan.overlapSegFrom; i < plan.overlapSegTo; i++) {
        if (buffers[i]?.length) segmentBuffers.push(buffers[i]);
      }
      let parts;
      let meta;
      let transmux = null;
      if (validated.container === 'ts') {
        try {
          transmux = transmuxTsAudio(segmentBuffers, {
            allowMuxed: Boolean(opts.allowMuxed),
            preferredLanguage: opts.language
          });
        } catch (err) { throw asSegmentsError(err); }
        parts = [transmux.bytes];
        meta = {mimeType: transmux.mimeType, extension: transmux.extension,
          whisperReady: transmux.whisperReady};
      } else if (validated.container === 'aac-adts') {
        try { transmux = transmuxAdtsAudio(segmentBuffers); }
        catch (err) { throw asSegmentsError(err); }
        parts = [transmux.bytes];
        meta = {mimeType: transmux.mimeType, extension: transmux.extension,
          whisperReady: transmux.whisperReady};
      } else {
        meta = CHUNK_FORMAT[validated.container];
        parts = validated.init?.bytes
          ? [validated.init.bytes, ...segmentBuffers] : segmentBuffers;
      }
      const blob = new Blob(parts, {type: meta.mimeType});
      const chunk = {
        index: plan.index,
        priority: plan.priority,
        backfill: plan.backfill,
        coreStartSec: plan.coreStartSec,
        coreEndSec: plan.coreEndSec,
        startSec: plan.startSec,
        endSec: plan.endSec,
        overlapBeforeSec: plan.overlapBeforeSec,
        overlapAfterSec: plan.overlapAfterSec,
        durationSec: plan.endSec - plan.startSec,
        segmentFrom: plan.segFrom,
        segmentTo: plan.segTo - 1,
        blob,
        byteLength: blob.size,
        mimeType: meta.mimeType,
        extension: meta.extension,
        container: validated.container,
        outputContainer: transmux?.outputContainer ?? validated.container,
        codec: transmux?.codec ?? validated.codec,
        transmux: transmux
          ? {...transmux, bytes: undefined, warnings: undefined} : null,
        whisperReady: meta.whisperReady,
        needsTransmux: !meta.whisperReady,
        filename: `chunk-${String(plan.index).padStart(3, '0')}-` +
          `${Math.round(plan.startSec)}s.${meta.extension}`
      };
      if (transmux?.warnings) {
        for (const w of transmux.warnings) {
          const tagged = `chunk ${plan.index}: ${w}`;
          if (!warnings.includes(tagged)) warnings.push(tagged);
        }
      }
      await opts.onChunk?.(chunk);
      if (opts.keepBlobs === false) chunk.blob = null;
      outChunks.push(opts.keepBlobs === false
        ? {...chunk, blob: null} : chunk);
      for (let i = plan.overlapSegFrom; i < plan.overlapSegTo; i++) {
        if (--refCount[i] === 0 && buffers[i] != null) {
          bufferedBytes = Math.max(0, bufferedBytes - (buffers[i].byteLength || 0));
          buffers[i] = null;
        }
      }
      releaseBackpressure();
    }
    await workersDone;
    if (fatal) throw fatal;
  } catch (err) {
    ctl.abort();
    releaseBackpressure();
    await workersDone.catch(() => {});
    throw err;
  }

  return {
    source: {
      kind: 'audio-rendition', // passes exact-engine assertAudioOnly()
      via: 'segment-template',
      template: validated.template,
      firstValue, lastValue: validated.lastValue,
      initUrl: validated.init?.url || null,
      container: validated.container,
      codec: validated.codec,
      segmentDurationSec, durationSource
    },
    durationSec,
    segmentCount: count,
    chunks: outChunks,
    stats: {...stats, elapsedMs: Date.now() - stats.startedAt},
    warnings,
    limitations: LIMITATIONS
  };
}

/**
 * downloadExactSegmentAudio(observations, opts) -> {
 *   source, durationSec, segmentCount, chunks, stats, warnings, limitations }
 * Chunk shape matches exact-hls.js (coreStartSec/coreEndSec/blob/
 * whisperReady/filename…), streamed in plan order via opts.onChunk.
 *
 * opts: fetch, signal, headers, credentials ('include' default),
 *   concurrency (8, clamped 1..8), retries (2), durationSec (player
 *   duration; bounds discovery + coverage check), segmentDurationSec,
 *   startTimeSec (playhead: primer chunk starts here), chunkScheduleSec /
 *   chunkMode:'quota', overlapSec (5), language, onChunk, onProgress,
 *   keepBlobs (false + onChunk drops blobs after handoff),
 *   maxSegments (5000), maxProbes (80), maxSegmentBytes (16MiB),
 *   maxTotalBytes (512MiB), maxTemplateAttempts (3),
 *   allowUnknownDuration + assumedSegmentDurationSec (6)
 * Ranked templates are tried in order (video-hinted ones are refused
 * without fetching); the first that validates and downloads wins.
 */
export async function downloadExactSegmentAudio(observations, opts = {}) {
  const templates = inferSegmentTemplates(observations, opts);
  if (!templates.length) {
    throw new ExactSegmentsError('no_segment_template',
      'Fewer than 3 observed segment URLs share a numeric template ' +
      '(per-segment tokens, rotating hosts or hash names cannot be inferred).');
  }
  const attempts = [];
  const maxAttempts = clamp(opts.maxTemplateAttempts ?? 3, 1, 8);
  for (const template of templates.slice(0, maxAttempts)) {
    throwIfAborted(opts.signal);
    const stats = {
      probes: 0, bytesFetched: 0, retries: 0, segmentsFetched: 0,
      discardedBytes: 0, templatesTried: attempts.length + 1, startedAt: Date.now()
    };
    try {
      return await downloadFromTemplate(template, opts, stats);
    } catch (err) {
      if (err.code === 'aborted' || opts.signal?.aborted) throw err;
      attempts.push({
        template: `${template.prefix}{index}${template.suffix}`,
        audioHint: template.audioHint,
        code: err.code || 'error',
        message: err.message
      });
    }
  }
  throw new ExactSegmentsError('segment_templates_failed',
    `All ${attempts.length} inferred segment template(s) failed validation ` +
    `or download (${attempts.map((a) => a.code).join(', ')}).`,
    {attempts});
}

export default downloadExactSegmentAudio;
