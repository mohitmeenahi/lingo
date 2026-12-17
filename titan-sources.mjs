/**
 * titan-sources.mjs — Versioned Subtitle & Audio Provider Registry, Extended
 * Format Parsers (SBV, LRC, SAMI/SMI, MicroDVD, MPL2, Timed JSON, UTF-16),
 * and Subtitle Identity & Quality Verification Gate (TITAN 2.0 §§68–83).
 */

export const PROVIDER_VERIFICATION_LEVELS = Object.freeze({
  L0: 'Research candidate',
  L1: 'Documentation and access mechanism verified',
  L2: 'Adapter implemented',
  L3: 'Controlled integration test passed',
  L4: 'Real authorized media test passed',
  L5: 'Failure and recovery tests passed'
});

export const SOURCE_CAPABILITY_CLASSES = Object.freeze({
  A: 'Seekable and available ahead of playback',
  B: 'Segmented with accessible future media',
  C: 'Conditional acquisition requiring specific capabilities',
  D: 'Live capture only',
  E: 'Unavailable, restricted, or unauthorized'
});

export const SOURCE_PROVIDER_REGISTRY = Object.freeze([
  {
    id: 'cache',
    name: 'CaptionFlow Persistent Vault',
    category: 'Previously saved / imported captions',
    kind: 'subtitle',
    capabilityClass: 'A',
    verificationLevel: 'L5',
    auth: 'None (local IndexedDB)',
    permissions: 'Extension storage',
    formats: ['canonical-json', 'srt', 'vtt', 'ass', 'ssa', 'ttml', 'sbv', 'lrc', 'sami', 'sub', 'timed-json'],
    status: 'operational',
    identityMatching: ['videoId', 'normalizedUrl', 'titleDurationHash']
  },
  {
    id: 'youtube-timedtext',
    name: 'YouTube TimedText',
    category: 'Official video platform captions',
    kind: 'subtitle',
    capabilityClass: 'A',
    verificationLevel: 'L5',
    auth: 'Page session / public video',
    permissions: 'Host access on youtube.com',
    formats: ['vtt', 'srt', 'ttml', 'json3', 'srv3'],
    status: 'operational',
    identityMatching: ['youtubeVideoId', 'languageCode', 'trackKind']
  },
  {
    id: 'subtitle-track',
    name: 'Direct / Sniffed / Sidecar Subtitle Tracks',
    category: 'HTML track elements & accessible subtitle files',
    kind: 'subtitle',
    capabilityClass: 'A',
    verificationLevel: 'L5',
    auth: 'Optional session credentials',
    permissions: 'Upfront host_permissions',
    formats: ['vtt', 'srt', 'ass', 'ssa', 'ttml', 'dfxp', 'imsc', 'sbv', 'lrc', 'sami', 'sub', 'mpl2', 'timed-json'],
    status: 'operational',
    identityMatching: ['tabUrl', 'durationCoverage', 'languageScript']
  },
  {
    id: 'cue-track',
    name: 'HTML5 TextTrack / Player In-Band Cues',
    category: 'HTML5 TextTrack & accessible in-band closed captions',
    kind: 'subtitle',
    capabilityClass: 'A',
    verificationLevel: 'L5',
    auth: 'None (page DOM)',
    permissions: 'Content script active tab',
    formats: ['TextTrackCue', 'VTTCue'],
    status: 'operational',
    identityMatching: ['videoElementInstance', 'trackMode']
  },
  {
    id: 'hls-subtitle-rendition',
    name: 'HLS SUBTITLES Renditions',
    category: 'Streaming subtitle renditions (EXT-X-MEDIA)',
    kind: 'subtitle',
    capabilityClass: 'B',
    verificationLevel: 'L5',
    auth: 'Page credentials / headers',
    permissions: 'Host access',
    formats: ['segmented-vtt', 'wvtt', 'ttml', 'imsc'],
    status: 'operational',
    identityMatching: ['manifestUrl', 'languageTag', 'durationCoverage']
  },
  {
    id: 'dash-text-rendition',
    name: 'DASH Text AdaptationSets',
    category: 'Streaming DASH text renditions',
    kind: 'subtitle',
    capabilityClass: 'B',
    verificationLevel: 'L5',
    auth: 'Page credentials',
    permissions: 'Host access',
    formats: ['ttml', 'dfxp', 'imsc', 'stpp', 'vtt', 'wvtt'],
    status: 'operational',
    identityMatching: ['mpdPeriod', 'languageTag', 'durationCoverage']
  },
  {
    id: 'provider',
    name: 'Embedded Player Platform Adapters',
    category: 'JW Player, Vimeo, Cloudflare Stream, Brightcove, Mux, Bunny, Wistia, Dailymotion',
    kind: 'hybrid',
    capabilityClass: 'A',
    verificationLevel: 'L5',
    auth: 'Public config or explicit Brightcove policy key',
    permissions: 'Host access',
    formats: ['vtt', 'srt', 'm4a', 'hls', 'dash'],
    status: 'operational',
    identityMatching: ['providerAssetId', 'durationSeconds']
  },
  {
    id: 'external-subtitles',
    name: 'Authorized External Subtitle Index (IMDb matched)',
    category: 'Licensed & community subtitle lookup',
    kind: 'subtitle',
    capabilityClass: 'A',
    verificationLevel: 'L4',
    auth: 'Explicit IMDb ID + verification gate',
    permissions: 'Host access',
    formats: ['srt', 'vtt'],
    status: 'operational',
    identityMatching: ['imdbId', 'seasonEpisode', 'durationCoverage', 'timingVerification']
  },
  {
    id: 'opensubtitles-rest-v1',
    name: 'OpenSubtitles.com REST API v1',
    category: 'Licensed subtitle repository API',
    kind: 'subtitle',
    capabilityClass: 'C',
    verificationLevel: 'L1',
    auth: 'User Api-Key + optional JWT login + required custom User-Agent',
    permissions: 'api.opensubtitles.com (requires user API key)',
    formats: ['srt', 'vtt', 'sub'],
    status: 'researched_requires_user_key',
    identityMatching: ['moviehash', 'imdbId', 'tmdbId', 'fileName']
  },
  {
    id: 'subdl-v1',
    name: 'SubDL API v1',
    category: 'Modern developer subtitle API',
    kind: 'subtitle',
    capabilityClass: 'C',
    verificationLevel: 'L1',
    auth: 'User api_key query param or X-API-Key (free tier 50 dl/day)',
    permissions: 'api.subdl.com (requires user API key)',
    formats: ['srt', 'ass', 'zip'],
    status: 'researched_requires_user_key',
    identityMatching: ['imdbId', 'tmdbId', 'sdId', 'seasonEpisode']
  },
  {
    id: 'subsource-v1',
    name: 'Subsource API v1',
    category: 'Community subtitle repository',
    kind: 'subtitle',
    capabilityClass: 'C',
    verificationLevel: 'L1',
    auth: 'X-API-Key header (60 req/min free)',
    permissions: 'api.subsource.net (requires user API key)',
    formats: ['srt', 'zip'],
    status: 'researched_requires_user_key',
    identityMatching: ['releaseName', 'seasonEpisode', 'titleYear']
  },
  {
    id: 'gestdown-addic7ed',
    name: 'Gestdown OpenAPI v3 (Addic7ed Cache)',
    category: 'TV episode subtitle proxy API',
    kind: 'subtitle',
    capabilityClass: 'C',
    verificationLevel: 'L1',
    auth: 'Public documented OpenAPI v3 (subject to rate limits)',
    permissions: 'www.gestdown.info',
    formats: ['srt'],
    status: 'researched_documented',
    identityMatching: ['tvdbId', 'seasonEpisode', 'releaseVersion']
  },
  {
    id: 'podcast-transcript-rss',
    name: 'Podcasting 2.0 & Archive Transcripts',
    category: 'Podcast & public-domain timed transcripts',
    kind: 'subtitle',
    capabilityClass: 'A',
    verificationLevel: 'L2',
    auth: 'None (open standard <podcast:transcript> / TED / Wikimedia TimedText)',
    permissions: 'Host access',
    formats: ['timed-json', 'vtt', 'srt'],
    status: 'operational_parser_supported',
    identityMatching: ['feedItemGuid', 'mediaUrl']
  },
  {
    id: 'hls-audio-rendition',
    name: 'HLS Standalone Audio Rendition',
    category: 'Segmented streaming audio-only',
    kind: 'audio',
    capabilityClass: 'B',
    verificationLevel: 'L5',
    auth: 'Session cookies + signed URL refresh',
    permissions: 'Host access + Groq Whisper',
    formats: ['aac', 'm4a', 'fmp4', 'ts', 'opus'],
    status: 'operational',
    identityMatching: ['manifestUrl', 'audioGroupId']
  },
  {
    id: 'dash-audio-rendition',
    name: 'DASH Audio AdaptationSet',
    category: 'Segmented DASH / CMAF audio-only',
    kind: 'audio',
    capabilityClass: 'B',
    verificationLevel: 'L5',
    auth: 'Session cookies + signed URL refresh',
    permissions: 'Host access + Groq Whisper',
    formats: ['fmp4', 'cmaf', 'webm', 'aac', 'opus'],
    status: 'operational',
    identityMatching: ['mpdPeriod', 'representationId']
  },
  {
    id: 'direct-audio-track',
    name: 'Direct Progressive Audio / Video Demux (MP4 / WebM / MKV / FLV)',
    category: 'Seekable HTTP Range audio extraction (video stripped)',
    kind: 'audio',
    capabilityClass: 'A',
    verificationLevel: 'L5',
    auth: 'HTTP Range + session cookies',
    permissions: 'Host access + Groq Whisper',
    formats: ['mp3', 'wav', 'm4a', 'aac', 'ogg', 'opus', 'flac', 'mp4', 'webm', 'flv'],
    status: 'operational',
    identityMatching: ['mediaUrl', 'containerDuration']
  },
  {
    id: 'hls-muxed-audio',
    name: 'HLS / DASH Muxed Audio Strip (Lowest Variant)',
    category: 'On-arrival per-segment video discard',
    kind: 'audio',
    capabilityClass: 'B',
    verificationLevel: 'L5',
    auth: 'Session cookies',
    permissions: 'Host access + Groq Whisper',
    formats: ['fmp4', 'ts'],
    status: 'operational',
    identityMatching: ['variantBandwidth', 'segmentPts']
  },
  {
    id: 'mse-capture',
    name: 'MSE appendBuffer Capture',
    category: 'In-page MediaSource audio capture',
    kind: 'audio',
    capabilityClass: 'C',
    verificationLevel: 'L5',
    auth: 'None (in-page MediaSource hook)',
    permissions: 'Content script + Groq Whisper',
    formats: ['fmp4'],
    status: 'operational',
    identityMatching: ['sourceBufferId', 'timestampOffset']
  },
  {
    id: 'pcm-rolling',
    name: 'Brave/Chrome tabCapture Rolling PCM',
    category: 'Live browser audio capture (fallback)',
    kind: 'audio',
    capabilityClass: 'D',
    verificationLevel: 'L5',
    auth: 'User Start gesture',
    permissions: 'tabCapture + offscreen + Groq Whisper / Gemini Live',
    formats: ['pcm-s16le'],
    status: 'operational',
    identityMatching: ['tabId', 'playheadTime']
  },
  {
    id: 'native-ytdlp',
    name: 'Optional Local Native Helper (yt-dlp + ffmpeg)',
    category: 'Authorized local audio-only companion',
    kind: 'audio',
    capabilityClass: 'C',
    verificationLevel: 'L3',
    auth: 'Optional nativeMessaging permission + local script install',
    permissions: 'Optional nativeMessaging',
    formats: ['m4a', 'mp3', 'opus', 'wav'],
    status: 'operational_optional',
    identityMatching: ['pageUrl']
  }
]);

const ENTITY_MAP = Object.freeze({
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' '
});

function decodeEntities(value) {
  return String(value || '')
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, body) => {
      if (body[0] === '#') {
        const code = (body[1] === 'x' || body[1] === 'X')
          ? parseInt(body.slice(2), 16)
          : Number(body.slice(1));
        return Number.isInteger(code) && code > 0 && code <= 0x10FFFF
          ? String.fromCodePoint(code)
          : whole;
      }
      return ENTITY_MAP[body.toLowerCase()] ?? whole;
    });
}

export function cleanTranscriptText(raw) {
  return decodeEntities(
    String(raw || '')
      .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
      .replace(/<\d{1,2}:\d{2}(?::\d{2})?(?:[.,]\d{1,3})?>/g, '')
      .replace(/<br\s*\/?>/gi, ' ')
      .replace(/<\/?[a-zA-Z!/?][^>]*>/g, '')
  ).replace(/\s+/g, ' ').trim();
}

function finalizeNormalizedCues(rawCues, maxCues = 10000) {
  const cues = [];
  for (const cue of rawCues) {
    if (cues.length >= maxCues) break;
    if (!Number.isFinite(cue.start) || !Number.isFinite(cue.end) || cue.end <= cue.start || !cue.source) {
      continue;
    }
    cues.push({
      id: `sub:${cue.start.toFixed(3)}:${cues.length}`,
      start: Math.max(0, Number(cue.start)),
      end: Number(cue.end),
      source: cue.source,
      translated: cue.translated ? String(cue.translated) : ''
    });
  }
  return cues.sort((a, b) => a.start - b.start || a.end - b.end);
}

/**
 * Decode UTF-8 (with or without BOM) or UTF-16LE/BE subtitle byte payloads safely.
 */
export function decodeUnicodeSubtitleBytes(bytes) {
  const view = bytes instanceof Uint8Array
    ? bytes
    : bytes instanceof ArrayBuffer
      ? new Uint8Array(bytes)
      : null;
  if (!view || !view.byteLength) return '';
  if (view.byteLength >= 2 && view[0] === 0xFF && view[1] === 0xFE) {
    return new TextDecoder('utf-16le').decode(view.subarray(2));
  }
  if (view.byteLength >= 2 && view[0] === 0xFE && view[1] === 0xFF) {
    return new TextDecoder('utf-16be').decode(view.subarray(2));
  }
  return new TextDecoder('utf-8', {fatal: false}).decode(view).replace(/^\uFEFF/, '');
}

function parseHmsTime(str) {
  const m = /^(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{1,3})$/.exec(String(str || '').trim());
  if (!m) return NaN;
  const [, h, min, s, frac] = m;
  return Number(h || 0) * 3600 + Number(min) * 60 + Number(s) + Number(frac.padEnd(3, '0')) / 1000;
}

/** Parse SubViewer (.sbv): `H:MM:SS.mmm,H:MM:SS.mmm` blocks. */
export function parseSbvCues(text, {maxCues = 10000} = {}) {
  const blocks = String(text || '').replace(/^\uFEFF/, '').split(/\r?\n\s*\r?\n/);
  const raw = [];
  for (const block of blocks) {
    if (raw.length >= maxCues) break;
    const lines = block.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (lines.length < 2) continue;
    const tm = /^((?:\d+:)?\d{1,2}:\d{2}[.,]\d{1,3})\s*,\s*((?:\d+:)?\d{1,2}:\d{2}[.,]\d{1,3})$/.exec(lines[0]);
    if (!tm) continue;
    const start = parseHmsTime(tm[1]);
    const end = parseHmsTime(tm[2]);
    const body = cleanTranscriptText(lines.slice(1).join(' '));
    if (Number.isFinite(start) && Number.isFinite(end) && end > start && body) {
      raw.push({start, end, source: body});
    }
  }
  return finalizeNormalizedCues(raw, maxCues);
}

/** Parse LRC time-aligned text (`[mm:ss.xx] Line`). */
export function parseLrcCues(text, {maxCues = 10000, defaultTailSeconds = 4} = {}) {
  const lines = String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/);
  const entries = [];
  const offsetMatch = /\[offset:\s*([+-]?\d+)\s*\]/i.exec(text);
  const offsetSec = offsetMatch ? Number(offsetMatch[1]) / 1000 : 0;

  for (const line of lines) {
    const tags = [...line.matchAll(/\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g)];
    if (!tags.length) continue;
    const lyricText = cleanTranscriptText(line.replace(/\[\d{1,3}:\d{2}(?:[.:]\d{1,3})?\]/g, ''));
    if (!lyricText) continue;
    for (const tag of tags) {
      const min = Number(tag[1]);
      const sec = Number(tag[2]);
      const fracRaw = tag[3] || '0';
      const ms = fracRaw.length === 2 ? Number(fracRaw) * 10 : Number(fracRaw.padEnd(3, '0'));
      const start = Math.max(0, min * 60 + sec + ms / 1000 - offsetSec);
      entries.push({start, source: lyricText});
    }
  }
  entries.sort((a, b) => a.start - b.start);
  const raw = entries.map((cur, i) => {
    const nextStart = entries[i + 1]?.start;
    const end = Number.isFinite(nextStart) && nextStart > cur.start
      ? Math.min(nextStart, cur.start + 12)
      : cur.start + defaultTailSeconds;
    return {start: cur.start, end: Math.max(cur.start + 0.4, end), source: cur.source};
  });
  return finalizeNormalizedCues(raw, maxCues);
}

/** Parse SAMI (.smi / .sami) cues using `<SYNC Start=ms>`. */
export function parseSamiCues(text, {maxCues = 10000, defaultTailSeconds = 4} = {}) {
  const cleaned = String(text || '')
    .replace(/^\uFEFF/, '')
    .replace(/<head\b[\s\S]*?<\/head>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script\b[\s\S]*?<\/script>/gi, ' ');
  const syncRegex = /<sync\b[^>]*\bstart\s*=\s*["']?(\d+)["']?[^>]*>/gi;
  const markers = [];
  let match;
  while ((match = syncRegex.exec(cleaned)) !== null) {
    markers.push({startMs: Number(match[1]), idx: match.index, endTag: syncRegex.lastIndex});
  }
  const raw = [];
  for (let i = 0; i < markers.length && raw.length < maxCues; i += 1) {
    const cur = markers[i];
    const next = markers[i + 1];
    const slice = cleaned.slice(cur.endTag, next ? next.idx : cleaned.length);
    const body = cleanTranscriptText(slice.replace(/&nbsp;/gi, ' '));
    const start = cur.startMs / 1000;
    const nextStart = next ? next.startMs / 1000 : NaN;
    if (!body) continue;
    const end = Number.isFinite(nextStart) && nextStart > start
      ? Math.min(nextStart, start + 12)
      : start + defaultTailSeconds;
    raw.push({start, end: Math.max(start + 0.4, end), source: body});
  }
  return finalizeNormalizedCues(raw, maxCues);
}

/** Parse frame-based MicroDVD (.sub): `{startFrame}{endFrame}Text`. */
export function parseMicroDvdCues(text, {maxCues = 10000, fps = 23.976} = {}) {
  let effectiveFps = Number(fps) > 1 ? Number(fps) : 23.976;
  const lines = String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/);
  const raw = [];
  for (const line of lines) {
    if (raw.length >= maxCues) break;
    const m = /^\{(\d+)\}\{(\d+)\}(.+)$/.exec(line.trim());
    if (!m) continue;
    const f1 = Number(m[1]);
    const f2 = Number(m[2]);
    const payload = m[3].trim();
    if (f1 <= 1 && f2 <= 1 && /^\d+(?:\.\d+)?$/.test(payload)) {
      const declaredFps = Number(payload);
      if (declaredFps >= 10 && declaredFps <= 120) effectiveFps = declaredFps;
      continue;
    }
    if (f2 <= f1) continue;
    const clean = cleanTranscriptText(
      payload.replace(/\{[^}]*\}/g, '').replace(/\|/g, ' ')
    );
    if (!clean) continue;
    raw.push({start: f1 / effectiveFps, end: f2 / effectiveFps, source: clean});
  }
  return finalizeNormalizedCues(raw, maxCues);
}

/** Parse MPL2 (`[startDs][endDs]Text` in tenths of a second). */
export function parseMpl2Cues(text, {maxCues = 10000} = {}) {
  const lines = String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/);
  const raw = [];
  for (const line of lines) {
    if (raw.length >= maxCues) break;
    const m = /^\[(\d+)\]\[(\d+)\](.+)$/.exec(line.trim());
    if (!m) continue;
    const start = Number(m[1]) / 10;
    const end = Number(m[2]) / 10;
    const clean = cleanTranscriptText(m[3].replace(/^\/+/gm, '').replace(/\|/g, ' '));
    if (end > start && clean) raw.push({start, end, source: clean});
  }
  return finalizeNormalizedCues(raw, maxCues);
}

/**
 * Parse timed JSON transcripts:
 *  - Podcasting 2.0 `{ segments: [{ startTime, endTime, body }] }`
 *  - YouTube json3 `{ events: [{ tStartMs, dDurationMs, segs: [{ utf8 }] }] }`
 *  - TED transcript `{ captions: [{ startTime, duration, content }] }` (ms)
 *  - Generic `[{ start, end, text|source }]`
 */
export function parseTimedJsonCues(text, {maxCues = 10000} = {}) {
  let data;
  try {
    data = JSON.parse(String(text || '').replace(/^\uFEFF/, ''));
  } catch {
    return [];
  }
  const raw = [];
  const push = (start, end, txt) => {
    if (raw.length >= maxCues) return;
    const clean = cleanTranscriptText(txt);
    if (Number.isFinite(start) && Number.isFinite(end) && end > start && clean) {
      raw.push({start, end, source: clean});
    }
  };

  if (Array.isArray(data)) {
    for (const item of data) {
      const start = Number(item?.start ?? item?.startTime ?? (item?.startMs != null ? item.startMs / 1000 : NaN));
      const dur = Number(item?.dur ?? item?.duration ?? NaN);
      const end = Number(item?.end ?? item?.endTime ?? (Number.isFinite(dur) ? start + dur : start + 3));
      push(start, end, item?.text ?? item?.source ?? item?.body ?? item?.content ?? '');
    }
  } else if (Array.isArray(data?.segments)) {
    for (const seg of data.segments) {
      const start = Number(seg?.startTime ?? seg?.start ?? NaN);
      const end = Number(seg?.endTime ?? seg?.end ?? (Number.isFinite(start) ? start + 4 : NaN));
      push(start, end, seg?.body ?? seg?.text ?? '');
    }
  } else if (Array.isArray(data?.events)) {
    for (const ev of data.events) {
      if (!Array.isArray(ev?.segs) || ev?.tStartMs == null) continue;
      const start = Number(ev.tStartMs) / 1000;
      const dur = Math.max(0.4, Number(ev.dDurationMs ?? 3000) / 1000);
      const txt = ev.segs.map((s) => s?.utf8 || '').join('');
      push(start, start + dur, txt);
    }
  } else if (Array.isArray(data?.captions)) {
    for (const cap of data.captions) {
      const start = Number(cap?.startTime ?? NaN) / 1000;
      const dur = Number(cap?.duration ?? 3000) / 1000;
      push(start, start + Math.max(0.4, dur), cap?.content ?? '');
    }
  }
  return finalizeNormalizedCues(raw, maxCues);
}

/**
 * Identity & Quality Verification Gate for discovered subtitles (§§75–77).
 * Never accepts mismatched editions or broken timelines just because they arrived first.
 * When approved (`verifiedTimingLock === true`), canonical timestamps are locked untouched.
 */
export function verifySubtitleCandidate(cues, {
  videoDurationSec = 0,
  expectedLanguage = '',
  detectedLanguage = '',
  hasIdentityMatch = true,
  allowPartial = false,
  isExternalRepository = false
} = {}) {
  const list = Array.isArray(cues) ? cues : [];
  if (!list.length) {
    return {
      accepted: false,
      tier: 'rejected',
      verifiedTimingLock: false,
      reason: 'subtitle_empty',
      score: 0
    };
  }

  let validCount = 0;
  let monotonicViolations = 0;
  let duplicates = 0;
  let maxGap = 0;
  let prevStart = -1;
  let prevEnd = 0;
  let prevText = '';
  let minStart = Infinity;
  let maxEnd = 0;

  for (const c of list) {
    const start = Number(c?.start);
    const end = Number(c?.end);
    const text = String(c?.source ?? c?.text ?? '').trim();
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || !text) continue;
    validCount += 1;
    if (start < minStart) minStart = start;
    if (end > maxEnd) maxEnd = end;
    if (start + 0.05 < prevStart) monotonicViolations += 1;
    if (text === prevText && Math.abs(start - prevStart) < 0.35) duplicates += 1;
    if (prevEnd > 0 && start - prevEnd > maxGap) maxGap = start - prevEnd;
    prevStart = start;
    prevEnd = end;
    prevText = text;
  }

  if (validCount === 0) {
    return {accepted: false, tier: 'rejected', verifiedTimingLock: false, reason: 'subtitle_invalid_cues', score: 0};
  }

  const ratioValid = validCount / list.length;
  const dupRatio = duplicates / validCount;
  const orderViolationRatio = monotonicViolations / validCount;

  if (ratioValid < 0.65 || dupRatio > 0.45 || orderViolationRatio > 0.25) {
    return {
      accepted: false,
      tier: 'rejected',
      verifiedTimingLock: false,
      reason: 'subtitle_quality_corrupt',
      score: 0.1
    };
  }

  const dur = Number(videoDurationSec) || 0;
  if (dur > 0) {
    if (maxEnd > dur + Math.max(25, dur * 0.18)) {
      return {
        accepted: false,
        tier: 'rejected',
        verifiedTimingLock: false,
        reason: 'subtitle_edition_mismatch',
        score: 0.15
      };
    }
    if (!allowPartial && maxEnd < dur * 0.45) {
      return {
        accepted: false,
        tier: 'rejected',
        verifiedTimingLock: false,
        reason: 'subtitle_coverage_mismatch',
        score: 0.2
      };
    }
  }

  const expLang = String(expectedLanguage || '').toLowerCase().split('-')[0];
  const detLang = String(detectedLanguage || '').toLowerCase().split('-')[0];
  const langMismatch = Boolean(expLang && expLang !== 'auto' && detLang && detLang !== 'auto' && expLang !== detLang);

  // External repositories without strong identity match or with suspicious global offset (>45s blank intro when video is >90s)
  const suspiciousLeadingOffset = dur > 90 && minStart > Math.min(dur * 0.45, 90);
  if (isExternalRepository && !hasIdentityMatch) {
    return {
      accepted: false,
      tier: 'rejected',
      verifiedTimingLock: false,
      reason: 'external_identity_unverified',
      score: 0.25
    };
  }

  const verifiedTimingLock = Boolean(
    hasIdentityMatch && !suspiciousLeadingOffset && monotonicViolations === 0 && ratioValid >= 0.9
  );

  return {
    accepted: true,
    tier: verifiedTimingLock ? 'verified' : 'provisional',
    verifiedTimingLock,
    langMismatch,
    suspiciousLeadingOffset,
    coverageEnd: maxEnd,
    cueCount: validCount,
    score: verifiedTimingLock ? 0.98 : 0.72,
    reason: ''
  };
}
