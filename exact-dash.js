// exact-dash.js — Lingo "Exact captions" DASH (MPD) audio-only download-ahead.
//
// Implements the DASH rung of docs-chunked-srt-roadmap.md /
// docs-audio-download-research.md:
//   MPD -> lowest-bitrate AUDIO AdaptationSet/Representation (never video)
//   -> SegmentTemplate (+SegmentTimeline) / SegmentList addressing
//   -> 8-parallel segment fetch -> process-as-arrives chunks
//      (2min primer -> 5min -> 10min steady, ~5s segment-granular overlap)
//   -> init segment prepended to every chunk, Groq-ready Blob handed to
//      opts.onChunk / opts.whisperPipeline, same chunk shape as exact-hls.js
//      ({blob, filename, startSec, coreStartSec, coreEndSec, whisperReady…})
//      so offscreen's exactWhisperChunk() consumes it unchanged.
//
// AUDIO ONLY, enforced twice: (1) selection only ever considers audio
// AdaptationSets (contentType/mimeType/codecs); a manifest with no audio
// set is refused, muxed audio+video is never downloaded. (2) The fetched
// init/first segment is sniffed (fMP4 hdlr via exact-hls sniffContainer)
// and the job aborts if a video track is present.
//
// Text rung (downloadExactDashSubtitles, end of file): text AdaptationSets
// (WebVTT/TTML plain segments, stpp/wvtt ISOBMFF-encapsulated) fetched with
// the same addressing machinery, mirroring downloadExactHlsSubtitles.
//
// DRM: any ContentProtection on the chosen Period/AdaptationSet/
// Representation, or encrypted sample entries (enca/encv/sinf) in the init
// segment, is refused (drm_protected) — never decrypted. Live/dynamic MPDs
// are refused: download-ahead is impossible when the future does not exist.
//
// Runs in the offscreen document (extension context, CORS-exempt fetch with
// host_permissions). No DOMParser (unavailable under Node and unnecessary):
// a small dependency-free XML parser below handles namespaces, entities,
// CDATA and comments, so parser/planner are unit-testable under Node.
// fetch is injectable via opts.fetch.
//
// Honest limitations (see also LIMITATIONS export):
//  - Chunk boundaries snap to segment boundaries; a segment is never split
//    (that needs a demuxer). Overlap is whole segments and never crosses an
//    init-segment change (period/representation switch), so actual overlap
//    can be smaller at period boundaries.
//  - SegmentBase / bare-BaseURL representations are a single whole file:
//    one chunk, no splitting (no sidx parsing). Long files then exceed
//    Groq's upload cap and the ladder fails over — by design, not silently.
//  - Bare ADTS / MPEG-TS segment payloads are transmuxed in-module via
//    exact-hls (AAC -> M4A, MPEG audio -> MP3, whisperReady:true). Other
//    non-Groq containers (e.g. raw .aac without valid ADTS frames) stay
//    whisperReady:false and the ladder fails over.
//  - Multi-period MPDs: the audio set is re-selected per period (preferring
//    the first period's language/codec family); chunks never span periods
//    with different init segments.
//  - Signed-URL expiry mid-download is handled only if the caller supplies
//    opts.refreshManifest(); otherwise a 403 fails the job (completed
//    chunks already handed off are not rolled back).
//  - Without a Whisper pipeline/onChunk consumer, all chunk Blobs are
//    retained in memory (~22-58MB/hour of audio).

import {
  sniffContainer, transmuxTsAudio, transmuxAdtsAudio, parseWebVttCues,
  stripMuxedFmp4Init, stripMuxedFmp4Segment, stripMuxedTsSegment,
} from './exact-hls.js';

export const LIMITATIONS = Object.freeze([
  'audio AdaptationSet only; muxed/video sets are never downloaded',
  'ContentProtection / encrypted sample entries (DRM) refused, never decrypted',
  'live/dynamic MPDs refused (no download-ahead possible)',
  'chunk boundaries snap to whole segments; segments are never split',
  'SegmentBase/bare-BaseURL is one whole-file chunk (no sidx splitting)',
  'ADTS/TS payloads transmuxed to M4A/MP3 in-module; other non-Groq containers stay whisperReady=false',
  'signed-URL refresh requires caller-supplied opts.refreshManifest',
]);

export class ExactDashError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'ExactDashError';
    this.code = code;
    Object.assign(this, details);
  }
}

const AUDIO_CODEC_RE = /^(mp4a|ac-3|ec-3|opus|vorbis|flac|mp3|aac|alac|dts|mlpa|m4a)/i;
const VIDEO_CODEC_RE = /^(avc1|avc3|hev1|hvc1|vp09|vp9|vp08|vp8|av01|mp4v|dvh1|dvhe|theora)/i;
const MAX_SEGMENTS = 20000;

// --------------------------------------------------------------------- XML
// Minimal XML parser: elements, attributes, text, CDATA, comments, PIs,
// DOCTYPE. Namespace prefixes are kept in `tag`, stripped in `local`.
// Not a validating parser — malformed input throws bad_mpd_xml.

function decodeEntities(text) {
  return String(text).replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g,
    (all, body) => {
      if (body[0] === '#') {
        const code = body[1] === 'x' || body[1] === 'X'
          ? parseInt(body.slice(2), 16) : Number(body.slice(1));
        return Number.isFinite(code) ? String.fromCodePoint(code) : all;
      }
      return {amp: '&', lt: '<', gt: '>', quot: '"', apos: "'"}[body];
    });
}

export function parseXml(text) {
  const s = String(text).replace(/^﻿/, '');
  let i = 0;
  const stack = [];
  let root = null;
  const fail = (msg) => {
    throw new ExactDashError('bad_mpd_xml', `MPD XML parse error at ${i}: ${msg}`);
  };
  const addText = (raw) => {
    if (stack.length && raw) {
      const decoded = decodeEntities(raw);
      stack[stack.length - 1].text += decoded;
      // Ordered mixed content (text interleaved with child elements) for
      // consumers like the TTML parser where word order matters; `text`
      // above stays the plain concatenation existing callers rely on.
      stack[stack.length - 1].content.push(decoded);
    }
  };
  while (i < s.length) {
    const lt = s.indexOf('<', i);
    if (lt === -1) { addText(s.slice(i)); break; }
    if (lt > i) addText(s.slice(i, lt));
    if (s.startsWith('<!--', lt)) {
      const end = s.indexOf('-->', lt + 4);
      if (end === -1) fail('unterminated comment');
      i = end + 3;
    } else if (s.startsWith('<![CDATA[', lt)) {
      const end = s.indexOf(']]>', lt + 9);
      if (end === -1) fail('unterminated CDATA');
      if (stack.length) {
        stack[stack.length - 1].text += s.slice(lt + 9, end);
        stack[stack.length - 1].content.push(s.slice(lt + 9, end));
      }
      i = end + 3;
    } else if (s.startsWith('<?', lt)) {
      const end = s.indexOf('?>', lt + 2);
      if (end === -1) fail('unterminated processing instruction');
      i = end + 2;
    } else if (s.startsWith('<!', lt)) { // DOCTYPE etc.
      let depth = 0, j = lt + 2;
      while (j < s.length && (depth > 0 || s[j] !== '>')) {
        if (s[j] === '[') depth++;
        else if (s[j] === ']') depth--;
        j++;
      }
      if (j >= s.length) fail('unterminated declaration');
      i = j + 1;
    } else if (s.startsWith('</', lt)) {
      const end = s.indexOf('>', lt + 2);
      if (end === -1) fail('unterminated closing tag');
      const tag = s.slice(lt + 2, end).trim();
      const node = stack.pop();
      if (!node || node.tag !== tag) fail(`mismatched closing tag </${tag}>`);
      i = end + 1;
    } else {
      // Opening / self-closing tag: scan respecting quoted attribute values.
      let j = lt + 1, quote = null;
      while (j < s.length) {
        const c = s[j];
        if (quote) { if (c === quote) quote = null; }
        else if (c === '"' || c === "'") quote = c;
        else if (c === '>') break;
        j++;
      }
      if (j >= s.length) fail('unterminated tag');
      let inner = s.slice(lt + 1, j);
      const selfClosing = /\/\s*$/.test(inner);
      if (selfClosing) inner = inner.replace(/\/\s*$/, '');
      const nameMatch = /^([^\s/>]+)/.exec(inner);
      if (!nameMatch) fail('tag without a name');
      const tag = nameMatch[1];
      const attrs = {};
      const attrRe = /([^\s=/>]+)\s*=\s*("[^"]*"|'[^']*')/g;
      let m;
      const attrText = inner.slice(tag.length);
      while ((m = attrRe.exec(attrText)) !== null) {
        attrs[m[1]] = decodeEntities(m[2].slice(1, -1));
      }
      const node = {
        tag,
        local: tag.includes(':') ? tag.split(':').pop() : tag,
        attrs, children: [], text: '', content: [],
      };
      if (stack.length) {
        stack[stack.length - 1].children.push(node);
        stack[stack.length - 1].content.push(node);
      }
      else if (!root) root = node;
      else fail('multiple root elements');
      if (!selfClosing) stack.push(node);
      i = j + 1;
    }
  }
  if (stack.length) fail(`unclosed element <${stack[stack.length - 1].tag}>`);
  if (!root) fail('no root element');
  return root;
}

const childrenNamed = (node, local) =>
  (node?.children || []).filter((c) => c.local === local);
const childNamed = (node, local) => childrenNamed(node, local)[0] || null;
function attr(node, name) {
  if (!node) return null;
  if (name in node.attrs) return node.attrs[name];
  const key = Object.keys(node.attrs)
    .find((k) => k.toLowerCase() === name.toLowerCase());
  return key ? node.attrs[key] : null;
}
const numAttr = (node, name) => {
  const v = attr(node, name);
  const n = v === null || v === '' ? NaN : Number(v);
  return Number.isFinite(n) ? n : null;
};

// ISO-8601 duration (PnDTnHnMnS, PnW) -> seconds; plain numbers pass through.
export function parseIso8601Duration(value) {
  if (value === null || value === undefined || value === '') return null;
  const s = String(value).trim();
  if (/^\d+(\.\d+)?$/.test(s)) return Number(s);
  const m = /^P(?:(\d+(?:\.\d+)?)W)?(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/
    .exec(s);
  if (!m || m.slice(1).every((g) => g === undefined)) return null;
  const [w, d, h, min, sec] = m.slice(1).map((g) => Number(g || 0));
  return ((w * 7 + d) * 24 + h) * 3600 + min * 60 + sec;
}

function parseByteRange(value) {
  // DASH range syntax: "start-end" (end inclusive) or "start-".
  const m = /^(\d+)-(\d*)$/.exec(String(value || '').trim());
  if (!m) return null;
  const offset = Number(m[1]);
  return {offset, length: m[2] === '' ? null : Number(m[2]) - offset + 1};
}

function resolveUrl(uri, base) {
  return new URL(uri, base).href;
}

// First BaseURL child wins (extra BaseURLs are CDN redundancy; recorded).
function baseUrlOf(node, parentBase, warnings) {
  const bases = childrenNamed(node, 'BaseURL')
    .map((b) => b.text.trim()).filter(Boolean);
  if (!bases.length) return parentBase;
  if (bases.length > 1 && warnings) {
    warnings.push(`${bases.length} BaseURL elements at one level; using the first`);
  }
  try { return resolveUrl(bases[0], parentBase); }
  catch { return parentBase; }
}

function contentProtectionOf(node) {
  return childrenNamed(node, 'ContentProtection').map((cp) => ({
    schemeIdUri: attr(cp, 'schemeIdUri') || '',
    value: attr(cp, 'value') || '',
  }));
}

// -------------------------------------------------------------- MPD parsing

function parseSegmentInfo(periodNode, adaptationNode, representationNode) {
  // Lowest level carrying any segment element wins the addressing type;
  // attributes merge down the chain (representation overrides adaptation
  // overrides period), SegmentTimeline/Initialization/SegmentURL come from
  // the lowest level that provides them.
  const levels = [periodNode, adaptationNode, representationNode];
  let kind = null, kindLevel = -1;
  levels.forEach((node, level) => {
    for (const name of ['SegmentTemplate', 'SegmentList', 'SegmentBase']) {
      if (childNamed(node, name)) { kind = name; kindLevel = level; }
    }
  });
  if (!kind) return null;
  const merged = {kind, attrs: {}, timeline: null, initialization: null, segmentUrls: []};
  levels.forEach((node, level) => {
    const el = childNamed(node, kind);
    if (!el) return;
    Object.assign(merged.attrs, el.attrs);
    const timeline = childNamed(el, 'SegmentTimeline');
    if (timeline) {
      merged.timeline = childrenNamed(timeline, 'S').map((s) => ({
        t: numAttr(s, 't'), d: numAttr(s, 'd'), r: numAttr(s, 'r') ?? 0,
      }));
    }
    const init = childNamed(el, 'Initialization');
    if (init) {
      merged.initialization = {
        sourceURL: attr(init, 'sourceURL'),
        range: parseByteRange(attr(init, 'range')),
      };
    }
    const urls = childrenNamed(el, 'SegmentURL');
    if (urls.length) {
      merged.segmentUrls = urls.map((u) => ({
        media: attr(u, 'media'),
        mediaRange: parseByteRange(attr(u, 'mediaRange')),
        indexRange: parseByteRange(attr(u, 'indexRange')),
      }));
    }
    void level; void kindLevel;
  });
  return merged;
}

function parseRepresentation(node, adaptation, baseUrl, warnings) {
  const codecs = attr(node, 'codecs') || adaptation.codecs || '';
  const mimeType = (attr(node, 'mimeType') || adaptation.mimeType || '').toLowerCase();
  const channelConfig = childNamed(node, 'AudioChannelConfiguration') ||
    childNamed(adaptation.node, 'AudioChannelConfiguration');
  const channelsRaw = channelConfig ? attr(channelConfig, 'value') : null;
  return {
    node,
    id: attr(node, 'id') || '',
    bandwidth: numAttr(node, 'bandwidth'),
    codecs,
    codecList: codecs.split(',').map((c) => c.trim()).filter(Boolean),
    mimeType,
    width: numAttr(node, 'width'),
    height: numAttr(node, 'height'),
    audioSamplingRate: attr(node, 'audioSamplingRate') || adaptation.audioSamplingRate || '',
    channels: channelsRaw && /^\d+$/.test(channelsRaw) ? Number(channelsRaw) : null,
    baseUrl: baseUrlOf(node, baseUrl, warnings),
    contentProtection: contentProtectionOf(node),
    language: adaptation.language,
  };
}

function parseAdaptationSet(node, periodBaseUrl, warnings) {
  const baseUrl = baseUrlOf(node, periodBaseUrl, warnings);
  const adaptation = {
    node,
    id: attr(node, 'id') || '',
    group: attr(node, 'group') || '',
    contentType: (attr(node, 'contentType') || '').toLowerCase(),
    mimeType: (attr(node, 'mimeType') || '').toLowerCase(),
    codecs: attr(node, 'codecs') || '',
    language: attr(node, 'lang') || '',
    segmentAlignment: attr(node, 'segmentAlignment') || '',
    maxWidth: numAttr(node, 'maxWidth'),
    maxHeight: numAttr(node, 'maxHeight'),
    audioSamplingRate: attr(node, 'audioSamplingRate') || '',
    roles: childrenNamed(node, 'Role')
      .map((r) => (attr(r, 'value') || '').toLowerCase()).filter(Boolean),
    baseUrl,
    contentProtection: contentProtectionOf(node),
    representations: [],
  };
  adaptation.representations = childrenNamed(node, 'Representation')
    .map((rep) => parseRepresentation(rep, adaptation, baseUrl, warnings));
  return adaptation;
}

export function isAudioAdaptationSet(adaptation) {
  if (adaptation.contentType) return adaptation.contentType === 'audio';
  if (adaptation.mimeType) return adaptation.mimeType.startsWith('audio/');
  // No set-level type: judge by representations / codecs, refuse video shape.
  if (adaptation.maxWidth || adaptation.maxHeight) return false;
  const reps = adaptation.representations;
  if (reps.length && reps.every((r) => r.mimeType.startsWith('audio/'))) return true;
  const codecs = (adaptation.codecs ||
    reps.flatMap((r) => r.codecList).join(',')).split(',')
    .map((c) => c.trim()).filter(Boolean);
  return codecs.length > 0 &&
    codecs.every((c) => AUDIO_CODEC_RE.test(c)) &&
    !codecs.some((c) => VIDEO_CODEC_RE.test(c)) &&
    !reps.some((r) => r.width || r.height);
}

export function parseMpd(text, baseUrl) {
  const warnings = [];
  let root;
  try {
    root = parseXml(text);
  } catch (err) {
    if (err instanceof ExactDashError) throw err;
    throw new ExactDashError('not_mpd', 'Not an MPD manifest');
  }
  if (root.local !== 'MPD') {
    throw new ExactDashError('not_mpd',
      `Root element is <${root.local}>, not <MPD>`);
  }
  const mpdBaseUrl = baseUrlOf(root, baseUrl, warnings);
  const durationSec = parseIso8601Duration(attr(root, 'mediaPresentationDuration'));
  const periodNodes = childrenNamed(root, 'Period');
  if (!periodNodes.length) {
    throw new ExactDashError('empty_mpd', 'MPD contains no Period elements');
  }
  let cursor = 0;
  const periods = periodNodes.map((node, index) => {
    const startAttr = parseIso8601Duration(attr(node, 'start'));
    const startSec = startAttr !== null ? startAttr : cursor;
    let periodDuration = parseIso8601Duration(attr(node, 'duration'));
    if (periodDuration === null && index + 1 < periodNodes.length) {
      const nextStart = parseIso8601Duration(attr(periodNodes[index + 1], 'start'));
      if (nextStart !== null) periodDuration = nextStart - startSec;
    }
    if (periodDuration === null && durationSec !== null) {
      periodDuration = durationSec - startSec;
    }
    if (periodDuration !== null && periodDuration < 0) periodDuration = null;
    cursor = startSec + (periodDuration || 0);
    const baseUrlForPeriod = baseUrlOf(node, mpdBaseUrl, warnings);
    return {
      node,
      index,
      id: attr(node, 'id') || '',
      startSec,
      durationSec: periodDuration,
      baseUrl: baseUrlForPeriod,
      contentProtection: contentProtectionOf(node),
      adaptationSets: childrenNamed(node, 'AdaptationSet')
        .map((as) => parseAdaptationSet(as, baseUrlForPeriod, warnings)),
    };
  });
  return {
    url: baseUrl,
    baseUrl: mpdBaseUrl,
    type: (attr(root, 'type') || 'static').toLowerCase(),
    durationSec: durationSec !== null ? durationSec
      : (periods.length && periods[periods.length - 1].durationSec !== null
        ? periods[periods.length - 1].startSec +
          periods[periods.length - 1].durationSec
        : null),
    minimumUpdatePeriodSec: parseIso8601Duration(attr(root, 'minimumUpdatePeriod')),
    profiles: attr(root, 'profiles') || '',
    periods,
    warnings,
  };
}

// ---------------------------------------------------------------- selection

const ROLE_RANK = {
  main: 0, alternate: 1, supplementary: 2, dub: 2,
  commentary: 3, descriptive: 3, 'forced-subtitle': 4,
};
const langMatches = (candidate, wanted) => {
  if (!wanted) return true;
  if (!candidate) return false;
  const a = candidate.toLowerCase(), b = wanted.toLowerCase();
  return a === b || a.startsWith(`${b}-`) || b.startsWith(`${a}-`);
};
const codecFamily = (rep) => (rep.codecList[0] || '').split('.')[0].toLowerCase();

// Rank audio representations of one period. Language (when requested) beats
// bitrate; main role beats commentary/descriptive; then the lowest bitrate
// at/above the intelligibility floor (default 64kbps, a preference, not a
// hard filter — a lone 32kbps Opus set is still used), else lowest overall.
function rankAudioCandidates(period, opts = {}, continuity = null) {
  const wantedLanguage = opts.language || continuity?.language || '';
  const minBitrateBps = opts.minBitrateBps ?? 64000;
  const candidates = [];
  for (const adaptation of period.adaptationSets) {
    if (!isAudioAdaptationSet(adaptation)) continue;
    for (const representation of adaptation.representations) {
      if (representation.width || representation.height) continue;
      if (representation.mimeType.startsWith('video/') &&
          representation.codecList.some((c) => VIDEO_CODEC_RE.test(c))) continue;
      candidates.push({period, adaptation, representation});
    }
  }
  if (!candidates.length && opts.allowMuxed) {
    for (const adaptation of period.adaptationSets) {
      const mime = String(adaptation.mimeType || '').toLowerCase();
      const contentType = String(adaptation.contentType || '').toLowerCase();
      if (mime.startsWith('text/') || mime.startsWith('application/')) continue;
      for (const representation of adaptation.representations) {
        const codecs = representation.codecList?.length ? representation.codecList : (adaptation.codecList || []);
        const hasAudioCodec = codecs.some((c) => AUDIO_CODEC_RE.test(c));
        const hasVideoCodec = codecs.some((c) => VIDEO_CODEC_RE.test(c));
        const rMime = String(representation.mimeType || mime).toLowerCase();
        if ((contentType === 'video' || rMime.startsWith('video/')) && !hasAudioCodec) continue;
        if (!hasAudioCodec && (codecs.length > 0 || hasVideoCodec || !rMime.includes('mp4'))) continue;
        candidates.push({period, adaptation, representation, muxed: true});
      }
    }
  }
  const roleRank = (c) => Math.min(2,
    ...c.adaptation.roles.map((r) => ROLE_RANK[r] ?? 2));
  const bitrate = (c) => c.representation.bandwidth ?? Infinity;
  return candidates.sort((a, b) => {
    const langA = langMatches(a.adaptation.language, wantedLanguage) ? 0 : 1;
    const langB = langMatches(b.adaptation.language, wantedLanguage) ? 0 : 1;
    if (langA !== langB) return langA - langB;
    // Continuity across periods: same codec family/container as period 1
    // keeps every chunk in one format (init changes are handled either way).
    if (continuity) {
      const contA = codecFamily(a.representation) === continuity.codecFamily &&
        a.representation.mimeType === continuity.mimeType ? 0 : 1;
      const contB = codecFamily(b.representation) === continuity.codecFamily &&
        b.representation.mimeType === continuity.mimeType ? 0 : 1;
      if (contA !== contB) return contA - contB;
    }
    if (roleRank(a) !== roleRank(b)) return roleRank(a) - roleRank(b);
    const belowA = bitrate(a) < minBitrateBps ? 1 : 0;
    const belowB = bitrate(b) < minBitrateBps ? 1 : 0;
    if (belowA !== belowB) return belowA - belowB;
    if (bitrate(a) !== bitrate(b)) return bitrate(a) - bitrate(b);
    return (a.representation.channels ?? 2) - (b.representation.channels ?? 2);
  });
}

// Pick the audio representation for the first period that has one.
// Throws no_audio_adaptation_set / drm_protected — both fail over cleanly.
export function selectAudioRepresentation(mpd, opts = {}) {
  for (const period of mpd.periods) {
    const ranked = rankAudioCandidates(period, opts);
    if (!ranked.length) continue;
    const chosen = ranked[0];
    assertNotDrm(chosen);
    return chosen;
  }
  throw new ExactDashError('no_audio_adaptation_set',
    'MPD has no audio AdaptationSet; refusing to download video ' +
    '(audio-only rule). Use native subtitles or live fallback.');
}

function assertNotDrm({period, adaptation, representation}, code = 'drm_protected') {
  const protection = [
    ...period.contentProtection,
    ...adaptation.contentProtection,
    ...representation.contentProtection,
  ];
  if (protection.length) {
    const schemes = [...new Set(protection.map((p) =>
      p.value || p.schemeIdUri.split(':').pop() || 'unknown'))].join(', ');
    throw new ExactDashError(code,
      `DASH ${code === 'drm_protected' ? 'audio' : 'text'} is DRM-protected (ContentProtection: ${schemes}); ` +
      'refusing — only native subtitles could be used.');
  }
}

// ---------------------------------------------------------- segment planning

// $RepresentationID$ $Number$ $Number%05d$ $Time$ $Bandwidth$ $$ (escape).
export function substituteTemplate(template, values) {
  return String(template).replace(
    /\$\$|\$(RepresentationID|Number|Time|Bandwidth|SubNumber)(?:%0(\d+)d)?\$/g,
    (all, name, width) => {
      if (all === '$$') return '$';
      if (!(name in values) || values[name] === null || values[name] === undefined) {
        throw new ExactDashError('unsupported_template_variable',
          `SegmentTemplate variable $${name}$ has no value in this manifest`);
      }
      const text = String(values[name]);
      return width ? text.padStart(Number(width), '0') : text;
    });
}

function assertNoUnknownTemplateVars(template) {
  const rest = String(template).replace(
    /\$(\$|RepresentationID|Number|Time|Bandwidth|SubNumber)(?:%0\d+d)?\$/g, '');
  const unknown = /\$([A-Za-z]+)(?:%[^$]*)?\$/.exec(rest);
  if (unknown) {
    throw new ExactDashError('unsupported_template_variable',
      `SegmentTemplate variable $${unknown[1]}$ is not supported`);
  }
}

// Expand a SegmentTimeline into [{t, d}] in timescale units. r=-1 repeats
// until the next S or the period end (periodEndT in timescale units).
function expandTimeline(timeline, periodEndT) {
  const out = [];
  let nextT = null;
  timeline.forEach((s, idx) => {
    if (!(s.d > 0)) {
      throw new ExactDashError('bad_segment_timeline',
        `SegmentTimeline S[${idx}] has no positive @d`);
    }
    const t = s.t !== null && s.t !== undefined ? s.t : (nextT ?? 0);
    let repeats = s.r ?? 0;
    if (repeats < 0) {
      const next = timeline[idx + 1];
      const bound = next && next.t !== null && next.t !== undefined
        ? next.t : periodEndT;
      if (bound === null || bound === undefined || bound <= t) {
        throw new ExactDashError('bad_segment_timeline',
          'SegmentTimeline r=-1 with no following S and no known period end');
      }
      repeats = Math.ceil((bound - t) / s.d) - 1;
    }
    for (let k = 0; k <= repeats; k++) {
      out.push({t: t + k * s.d, d: s.d});
      if (out.length > MAX_SEGMENTS) {
        throw new ExactDashError('too_many_segments',
          `SegmentTimeline expands past ${MAX_SEGMENTS} segments; refusing`);
      }
    }
    nextT = t + (repeats + 1) * s.d;
  });
  return out;
}

// Presentation-time mapping. Raw start = periodStart + (t - PTO)/timescale.
// Encoders variously start t at PTO (first segment at period start), at 0
// with a small PTO (priming), or at an absolute media timestamp. If the
// first segment lands before the period or past its end, shift the whole
// period so it starts at the period start; genuine in-period gaps keep
// their timing (chunk cores then honestly cover the gap).
function presentationShift(firstRawStart, period) {
  if (firstRawStart < period.startSec - 0.001) return period.startSec - firstRawStart;
  if (period.durationSec !== null &&
      firstRawStart > period.startSec + period.durationSec + 0.001) {
    return period.startSec - firstRawStart;
  }
  return 0;
}

function buildPeriodSegments(period, adaptation, representation, warnings) {
  const info = parseSegmentInfo(period.node, adaptation.node, representation.node);
  const baseUrl = representation.baseUrl;
  const initKeyBase = `${period.index}:${adaptation.id}:${representation.id}`;
  const common = {
    periodIndex: period.index,
    adaptationSetId: adaptation.id,
    representationId: representation.id,
    language: adaptation.language,
    codecs: representation.codecs,
    mimeType: representation.mimeType,
    bandwidth: representation.bandwidth,
  };
  const finish = (segments, init) => {
    const initKey = init
      ? `${initKeyBase}|${init.uri}|${init.byteRange?.offset ?? ''}-${init.byteRange?.length ?? ''}`
      : `${initKeyBase}|no-init`;
    let prevEnd = null;
    for (const seg of segments) {
      Object.assign(seg, common, {init, initKey});
      seg.discontinuityBefore = prevEnd !== null && seg.startSec > prevEnd + 0.5;
      prevEnd = Math.max(prevEnd ?? seg.endSec, seg.endSec);
    }
    return segments;
  };
  const clipToPeriod = (segments) => {
    if (period.durationSec === null) return segments;
    const periodEnd = period.startSec + period.durationSec;
    return segments.filter((s) => s.startSec < periodEnd - 0.001).map((s) => {
      if (s.endSec > periodEnd) {
        s.endSec = periodEnd;
        s.duration = s.endSec - s.startSec;
      }
      return s;
    });
  };

  if (!info || info.kind === 'SegmentBase') {
    // Whole-file representation: self-contained fMP4/WebM/MP3 at BaseURL.
    // SegmentBase Initialization/index ranges describe the same file, so no
    // separate init is prepended (that would duplicate the moov).
    const duration = period.durationSec;
    if (!(duration > 0)) {
      throw new ExactDashError('missing_period_duration',
        'SegmentBase/bare-BaseURL audio with no known period duration');
    }
    if (info?.initialization?.range) {
      warnings.push('SegmentBase: whole file fetched as one chunk (no sidx split)');
    }
    return finish([{
      number: 1, time: null, uri: baseUrl, byteRange: null,
      startSec: period.startSec, endSec: period.startSec + duration,
      duration, isWholeFile: true,
    }], null);
  }

  const timescale = Number(info.attrs.timescale) > 0
    ? Number(info.attrs.timescale) : 1;
  const rawStartNum = info.attrs.startNumber;
  const parsedStartNum = rawStartNum !== null && rawStartNum !== undefined && rawStartNum !== ''
    ? Number(rawStartNum) : NaN;
  const startNumber = Number.isFinite(parsedStartNum) && parsedStartNum >= 0 ? parsedStartNum : 1;
  const pto = Number(info.attrs.presentationTimeOffset) || 0;
  const templateValues = (number, time) => ({
    RepresentationID: representation.id,
    Number: number,
    Time: time,
    Bandwidth: representation.bandwidth,
  });

  if (info.kind === 'SegmentTemplate') {
    const mediaTemplate = info.attrs.media;
    if (!mediaTemplate) {
      throw new ExactDashError('unsupported_segment_addressing',
        'SegmentTemplate without @media');
    }
    assertNoUnknownTemplateVars(mediaTemplate);
    if (info.attrs.initialization) assertNoUnknownTemplateVars(info.attrs.initialization);
    const init = info.attrs.initialization ? {
      uri: resolveUrl(
        substituteTemplate(info.attrs.initialization,
          templateValues(startNumber, pto)), baseUrl),
      byteRange: null,
    } : null;

    let timed; // [{number, time, startSec, duration}]
    if (info.timeline?.length) {
      const periodEndT = period.durationSec !== null
        ? pto + period.durationSec * timescale : null;
      const expanded = expandTimeline(info.timeline, periodEndT);
      const rawStart = (t) => period.startSec + (t - pto) / timescale;
      const shift = presentationShift(rawStart(expanded[0].t), period);
      if (shift) warnings.push(
        `period ${period.index}: SegmentTimeline shifted ${shift.toFixed(3)}s to period start`);
      timed = expanded.map((s, k) => ({
        number: startNumber + k,
        time: s.t,
        startSec: rawStart(s.t) + shift,
        duration: s.d / timescale,
      }));
    } else {
      const segDurationTicks = Number(info.attrs.duration);
      if (!(segDurationTicks > 0)) {
        throw new ExactDashError('missing_segment_duration',
          'SegmentTemplate has neither @duration nor a SegmentTimeline');
      }
      if (period.durationSec === null) {
        throw new ExactDashError('missing_period_duration',
          'SegmentTemplate @duration addressing needs a known period/MPD duration');
      }
      const segDur = segDurationTicks / timescale;
      const count = Math.max(1, Math.ceil(period.durationSec / segDur - 1e-6));
      if (count > MAX_SEGMENTS) {
        throw new ExactDashError('too_many_segments',
          `${count} segments exceeds the ${MAX_SEGMENTS} cap; refusing`);
      }
      timed = Array.from({length: count}, (_, k) => ({
        number: startNumber + k,
        // $Time$ for duration addressing: media time of the segment start.
        time: pto + k * segDurationTicks,
        startSec: period.startSec + k * segDur,
        duration: segDur,
      }));
    }
    const segments = clipToPeriod(timed.map((s) => ({
      number: s.number, time: s.time,
      uri: resolveUrl(
        substituteTemplate(mediaTemplate, templateValues(s.number, s.time)),
        baseUrl),
      byteRange: null,
      startSec: s.startSec,
      endSec: s.startSec + s.duration,
      duration: s.duration,
    })));
    if (!segments.length) {
      throw new ExactDashError('no_segments',
        `Period ${period.index} produced no audio segments`);
    }
    return finish(segments, init);
  }

  // SegmentList
  if (!info.segmentUrls.length) {
    throw new ExactDashError('unsupported_segment_addressing',
      'SegmentList without SegmentURL elements');
  }
  if (info.segmentUrls.length > MAX_SEGMENTS) {
    throw new ExactDashError('too_many_segments',
      `${info.segmentUrls.length} segments exceeds the ${MAX_SEGMENTS} cap; refusing`);
  }
  const init = info.initialization?.sourceURL ? {
    uri: resolveUrl(info.initialization.sourceURL, baseUrl),
    byteRange: info.initialization.range,
  } : (info.initialization?.range ? {
    uri: baseUrl, byteRange: info.initialization.range,
  } : null);

  let durations;
  let starts = null;
  if (info.timeline?.length) {
    const periodEndT = period.durationSec !== null
      ? pto + period.durationSec * timescale : null;
    const expanded = expandTimeline(info.timeline, periodEndT);
    if (expanded.length < info.segmentUrls.length) {
      warnings.push('SegmentTimeline shorter than SegmentList; ' +
        'extra SegmentURLs use the last timeline duration');
    }
    durations = info.segmentUrls.map((_, k) =>
      (expanded[Math.min(k, expanded.length - 1)]?.d || timescale) / timescale);
    const rawStart = (t) => period.startSec + (t - pto) / timescale;
    const shift = expanded.length
      ? presentationShift(rawStart(expanded[0].t), period) : 0;
    starts = info.segmentUrls.map((_, k) => k < expanded.length
      ? rawStart(expanded[k].t) + shift : null);
  } else if (Number(info.attrs.duration) > 0) {
    durations = info.segmentUrls.map(() => Number(info.attrs.duration) / timescale);
  } else if (period.durationSec !== null) {
    durations = info.segmentUrls.map(() =>
      period.durationSec / info.segmentUrls.length);
    warnings.push('SegmentList without durations: period duration split evenly');
  } else {
    throw new ExactDashError('missing_segment_duration',
      'SegmentList has no @duration, no SegmentTimeline, and no period duration');
  }
  let cursor = period.startSec;
  const segments = info.segmentUrls.map((url, k) => {
    const startSec = starts?.[k] !== null && starts?.[k] !== undefined
      ? starts[k] : cursor;
    const seg = {
      number: startNumber + k,
      time: null,
      uri: url.media ? resolveUrl(url.media, baseUrl) : baseUrl,
      byteRange: url.mediaRange,
      startSec,
      endSec: startSec + durations[k],
      duration: durations[k],
    };
    cursor = Math.max(cursor, seg.endSec);
    return seg;
  });
  return finish(clipToPeriod(segments), init);
}

// Full plan: choose audio per period (continuity-aware), expand addressing.
// Periods without an audio set are skipped with a warning (their span stays
// uncovered; live captions continue there) unless no period has audio.
export function buildDashSegmentPlan(mpd, opts = {}) {
  const warnings = [...(mpd.warnings || [])];
  const periodPlans = [];
  let continuity = null;
  for (const period of mpd.periods) {
    const ranked = rankAudioCandidates(period, opts, continuity);
    if (!ranked.length) {
      warnings.push(`period ${period.index} has no audio AdaptationSet; skipped`);
      continue;
    }
    const chosen = ranked[0];
    assertNotDrm(chosen);
    if (!continuity) {
      continuity = {
        language: chosen.adaptation.language,
        codecFamily: codecFamily(chosen.representation),
        mimeType: chosen.representation.mimeType,
      };
    }
    const segments = buildPeriodSegments(
      period, chosen.adaptation, chosen.representation, warnings);
    periodPlans.push({...chosen, segments});
  }
  if (!periodPlans.length) {
    throw new ExactDashError('no_audio_adaptation_set',
      'MPD has no audio AdaptationSet in any period; refusing to download ' +
      'video (audio-only rule).');
  }
  const segments = periodPlans.flatMap((p) => p.segments)
    .sort((a, b) => a.startSec - b.startSec);
  segments.forEach((seg, index) => { seg.index = index; });
  const durationSec = mpd.durationSec !== null && mpd.durationSec !== undefined
    ? mpd.durationSec
    : Math.max(...segments.map((s) => s.endSec));
  return {periodPlans, segments, durationSec, warnings};
}
export const planDashSegments = buildDashSegmentPlan;

// --------------------------------------------------------------- chunk plan
// Same schedule/overlap contract as exact-hls planChunks (2min primer at
// the playhead -> 5min -> 10min, backfill nearest-first), plus one DASH
// rule: a chunk (and its overlap) never crosses an init-segment change,
// because one prepended init is only valid for its own representation.
export function planDashChunks(segments, opts = {}) {
  const schedule = opts.chunkScheduleSec?.length
    ? opts.chunkScheduleSec
    : (opts.chunkMode === 'quota' ? [120, 600] : [120, 300, 600]);
  const overlapSec = opts.overlapSec ?? 5;
  const startTimeSec = opts.startTimeSec ?? 0;
  let startIdx = segments.findIndex((s) => s.endSec > startTimeSec);
  if (startIdx === -1) startIdx = Math.max(0, segments.length - 1);

  const tile = (from, toExclusive, scheduleOffset) => {
    const out = [];
    let i = from, step = scheduleOffset;
    while (i < toExclusive) {
      const target = schedule[Math.min(step, schedule.length - 1)];
      step++;
      let j = i, dur = 0;
      while (j < toExclusive && (j === i || dur < target) &&
             segments[j].initKey === segments[i].initKey) {
        dur += segments[j].duration;
        j++;
      }
      out.push({segFrom: i, segTo: j});
      i = j;
    }
    return out;
  };

  const forward = tile(startIdx, segments.length, 0)
    .map((c, k) => ({...c, priority: k === 0 ? 0 : 1, backfill: false}));
  const backfill = tile(0, startIdx, 1).reverse()
    .map((c) => ({...c, priority: 3, backfill: true}));

  return [...forward, ...backfill].map((c, index) => {
    let ovFrom = c.segFrom, ovDur = 0;
    while (ovFrom > 0 && ovDur < overlapSec &&
           segments[ovFrom - 1].initKey === segments[c.segFrom].initKey) {
      ovFrom--; ovDur += segments[ovFrom].duration;
    }
    let ovTo = c.segTo; ovDur = 0;
    while (ovTo < segments.length && ovDur < overlapSec &&
           segments[ovTo].initKey === segments[c.segFrom].initKey) {
      ovDur += segments[ovTo].duration; ovTo++;
    }
    const coreStartSec = segments[c.segFrom].startSec;
    const coreEndSec = segments[c.segTo - 1].endSec;
    return {
      index,
      priority: c.priority,
      backfill: c.backfill,
      segFrom: c.segFrom, segTo: c.segTo,
      overlapSegFrom: ovFrom, overlapSegTo: ovTo,
      coreStartSec, coreEndSec,
      startSec: segments[ovFrom].startSec,
      endSec: segments[ovTo - 1].endSec,
      overlapBeforeSec: coreStartSec - segments[ovFrom].startSec,
      overlapAfterSec: segments[ovTo - 1].endSec - coreEndSec,
      initKey: segments[c.segFrom].initKey,
    };
  });
}

// ------------------------------------------------- container / Groq format

// Groq Whisper accepts flac/mp3/mp4/mpeg/mpga/m4a/ogg/wav/webm. Map the
// DASH mimeType/codecs (+ byte sniff when the manifest is vague) to the
// upload filename/mime. ADTS and TS are transmuxed via exact-hls instead.
export function dashChunkFormat({mimeType = '', codecs = ''} = {}, sniff = null) {
  const mime = String(mimeType).toLowerCase();
  const codec = String(codecs).split(',')[0].trim().toLowerCase();
  const byContainer = {
    fmp4: {mimeType: 'audio/mp4', extension: 'm4a', whisperReady: true},
    webm: {mimeType: 'audio/webm', extension: 'webm', whisperReady: true},
    ogg: {mimeType: 'audio/ogg', extension: 'ogg', whisperReady: true},
    mp3: {mimeType: 'audio/mpeg', extension: 'mp3', whisperReady: true},
    flac: {mimeType: 'audio/flac', extension: 'flac', whisperReady: true},
    wav: {mimeType: 'audio/wav', extension: 'wav', whisperReady: true},
    'aac-adts': {mimeType: 'audio/aac', extension: 'aac', whisperReady: false},
    ts: {mimeType: 'video/mp2t', extension: 'ts', whisperReady: false},
  };
  let container = null;
  if (mime === 'audio/mp4' || mime === 'video/mp4' || mime === 'audio/x-m4a') container = 'fmp4';
  else if (mime === 'audio/webm' || mime === 'video/webm') container = 'webm';
  else if (mime === 'audio/ogg' || mime === 'application/ogg') container = 'ogg';
  else if (mime === 'audio/mpeg' || mime === 'audio/mp3') container = 'mp3';
  else if (mime === 'audio/flac' || mime === 'audio/x-flac') container = 'flac';
  else if (mime === 'audio/wav' || mime === 'audio/x-wav' || mime === 'audio/wave') container = 'wav';
  else if (mime === 'audio/aac' || mime === 'audio/x-aac') container = 'aac-adts';
  else if (mime === 'video/mp2t' || mime === 'audio/mp2t') container = 'ts';
  else if (sniff?.container && sniff.container !== 'unknown') container = sniff.container;
  else if (/^(mp4a|ac-3|ec-3)/.test(codec)) container = 'fmp4';
  else if (/^(opus|vorbis)/.test(codec)) container = 'ogg';
  else if (/^flac/.test(codec)) container = 'flac';
  if (!container || !byContainer[container]) {
    return {container: container || 'unknown',
      mimeType: mime || 'application/octet-stream',
      extension: 'bin', whisperReady: false};
  }
  // An fMP4/WebM/Ogg container is Groq-uploadable whatever audio codec is
  // inside (ffmpeg decodes mp4a/Opus/AC-3/FLAC-in-MP4); only a codec we
  // cannot even name as audio stays unready.
  const format = {...byContainer[container], container};
  if (format.whisperReady && codec && !AUDIO_CODEC_RE.test(codec) &&
      !/^(opus|vorbis|flac)/.test(codec)) {
    format.whisperReady = false;
  }
  return format;
}

// Byte sniff: exact-hls sniffContainer (fMP4 hdlr / TS PMT / ADTS / MP3 /
// Ogg) plus EBML (WebM/Matroska) and FLAC/WAV magics it does not cover.
export function sniffDashContainer(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (b.length >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) {
    return {container: 'webm', hasVideo: false, hasAudio: true};
  }
  if (b.length >= 4 && String.fromCharCode(...b.slice(0, 4)) === 'fLaC') {
    return {container: 'flac', hasVideo: false, hasAudio: true};
  }
  if (b.length >= 12 && String.fromCharCode(...b.slice(0, 4)) === 'RIFF' &&
      String.fromCharCode(...b.slice(8, 12)) === 'WAVE') {
    return {container: 'wav', hasVideo: false, hasAudio: true};
  }
  return sniffContainer(b);
}

function containsAscii(bytes, needle) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  outer: for (let i = 0; i + needle.length <= b.length; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (b[i + j] !== needle.charCodeAt(j)) continue outer;
    }
    return true;
  }
  return false;
}

// ------------------------------------------------------------------ fetching

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const t = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => {
    clearTimeout(t);
    reject(new ExactDashError('aborted', 'DASH job aborted'));
  }, {once: true});
});

function throwIfAborted(signal) {
  if (signal?.aborted) throw new ExactDashError('aborted', 'DASH job aborted');
}

// --------------------------------------------------------------------- main

// downloadExactDashAudio(mpdUrl, opts) -> {
//   source: {manifestUrl, adaptationSet, representation, container, …},
//   durationSec, segmentCount, chunks: [chunkMeta (+blob when retained)],
//   whisperResults: [...]|null, stats, warnings, limitations }
//
// opts mirror downloadExactHlsAudio: fetch, signal, headers, credentials
// ('include' default), concurrency (default 8, clamped 1..8), retries (2),
// language, minBitrateBps (preference floor, default 64000), allowLive
// (default false), startTimeSec (playhead: primer chunk starts here),
// chunkScheduleSec / chunkMode:'quota', overlapSec (5), whisperPipeline,
// maxWhisperInFlight (4), onChunk(chunk), onProgress({fetched,total,bytes}),
// refreshManifest() -> {text,url}|text (signed-URL re-mint on 401/403;
// refreshPlaylist accepted as an alias), keepBlobs.
export async function downloadExactDashAudio(url, opts = {}) {
  const fetchFn = opts.fetch || globalThis.fetch?.bind(globalThis);
  if (!fetchFn) throw new ExactDashError('no_fetch', 'No fetch available');
  const ctl = new AbortController();
  if (opts.signal?.aborted) ctl.abort();
  else opts.signal?.addEventListener('abort', () => ctl.abort(), {once: true});
  const signal = ctl.signal;
  const concurrency = Math.max(1, Math.min(8, opts.concurrency ?? 8));
  const retries = opts.retries ?? 2;
  const warnings = [];
  const stats = {segmentsFetched: 0, bytesFetched: 0, retries: 0,
    manifestFetches: 0, initFetches: 0, refreshes: 0,
    discardedBytes: 0, audioSampleBytes: 0, startedAt: Date.now()};
  const maxTotalBytes = opts.maxTotalBytes ?? 512 * 1024 * 1024;
  const maxSegmentBytes = opts.maxSegmentBytes ?? 32 * 1024 * 1024;

  const fetchManifest = async (u) => {
    throwIfAborted(signal);
    stats.manifestFetches++;
    const res = await fetchFn(u, {
      headers: opts.headers, credentials: opts.credentials ?? 'include', signal,
    });
    if (!res.ok) {
      throw new ExactDashError('mpd_http', `MPD fetch ${res.status}`,
        {status: res.status});
    }
    return {text: await res.text(), url: res.url || u};
  };

  // 1) Manifest -> audio plan (selection + DRM/live refusal before any
  //    segment byte is fetched).
  const first = await fetchManifest(url);
  const mpd = parseMpd(first.text, first.url);
  if (mpd.type === 'dynamic' && !opts.allowLive) {
    throw new ExactDashError('live_mpd',
      'Dynamic (live) MPD: download-ahead impossible; use live captions.');
  }
  const plan = buildDashSegmentPlan(mpd, opts);
  warnings.push(...plan.warnings);
  const segments = plan.segments;
  if (!segments.length) {
    throw new ExactDashError('no_segments', 'MPD audio plan has no segments');
  }
  const chunks = planDashChunks(segments, opts);

  // Segment fetch order: primer chunk first, then forward, then backfill.
  const segOrder = [];
  const seenSeg = new Set();
  for (const c of chunks) {
    for (let i = c.overlapSegFrom; i < c.overlapSegTo; i++) {
      if (!seenSeg.has(i)) { seenSeg.add(i); segOrder.push(i); }
    }
  }

  // Signed-URL refresh: single-flight re-parse, remap by segment index.
  const refreshFn = opts.refreshManifest || opts.refreshPlaylist || null;
  let refreshPromise = null;
  const refreshSegments = () => {
    if (!refreshFn) return Promise.resolve(false);
    if (!refreshPromise) {
      refreshPromise = (async () => {
        stats.refreshes++;
        const fresh = await refreshFn();
        const text = typeof fresh === 'string' ? fresh : fresh.text;
        const freshUrl = typeof fresh === 'string' ? first.url : (fresh.url || first.url);
        const freshPlan = buildDashSegmentPlan(parseMpd(text, freshUrl), opts);
        if (freshPlan.segments.length !== segments.length) {
          throw new ExactDashError('manifest_refresh_mismatch',
            'Refreshed MPD segment count differs; cannot remap safely');
        }
        segments.forEach((seg, i) => {
          seg.uri = freshPlan.segments[i].uri;
          seg.byteRange = freshPlan.segments[i].byteRange;
          seg.init = freshPlan.segments[i].init;
          seg.initKey = freshPlan.segments[i].initKey;
        });
        initCache.clear();
      })().finally(() => { refreshPromise = null; });
    }
    return refreshPromise.then(() => true);
  };

  const fetchBytes = async (uri, byteRange, kind) => {
    let refreshed = false;
    for (let attempt = 0; ; attempt++) {
      throwIfAborted(signal);
      let res;
      try {
        const headers = {...opts.headers};
        if (byteRange) {
          const end = byteRange.length !== null && byteRange.length !== undefined
            ? byteRange.offset + byteRange.length - 1 : '';
          headers.Range = `bytes=${byteRange.offset}-${end}`;
        }
        res = await fetchFn(uri, {
          headers, credentials: opts.credentials ?? 'include', signal,
        });
      } catch (err) {
        if (signal?.aborted || attempt >= retries) throw err;
        stats.retries++;
        await sleep(Math.min(4000, 300 * 2 ** attempt) + Math.random() * 200, signal);
        continue;
      }
      if (res.ok) {
        if (byteRange && res.status === 200) {
          const hasLen = byteRange.length !== null && byteRange.length !== undefined;
          const neededEnd = hasLen ? byteRange.offset + byteRange.length : maxSegmentBytes;
          if (hasLen && neededEnd > maxSegmentBytes) {
            await res.body?.cancel?.().catch(() => {});
            throw new ExactDashError('range_unsupported',
              `Server returned 200 OK without Range support (needed ${neededEnd} bytes > ${maxSegmentBytes})`);
          }
          if (res.body?.getReader) {
            if (!warnings.includes('range_ignored')) warnings.push('range_ignored');
            const reader = res.body.getReader();
            const chunks = [];
            let totalRead = 0;
            try {
              while (totalRead < neededEnd) {
                const {done, value} = await reader.read();
                if (done) break;
                if (value?.length) {
                  chunks.push(value);
                  totalRead += value.length;
                }
              }
            } finally {
              await reader.cancel().catch(() => {});
            }
            const totalLen = chunks.reduce((s, c) => s + c.length, 0);
            const combined = new Uint8Array(totalLen);
            let off = 0;
            for (const c of chunks) { combined.set(c, off); off += c.length; }
            const endOffset = hasLen ? Math.min(combined.length, neededEnd) : combined.length;
            const sliced = combined.subarray(byteRange.offset, endOffset);
            const outBuf = sliced.buffer.slice(sliced.byteOffset, sliced.byteOffset + sliced.byteLength);
            stats.bytesFetched += outBuf.byteLength;
            if (stats.bytesFetched > maxTotalBytes) {
              throw new ExactDashError('segments_too_large',
                `Downloaded DASH bytes (${stats.bytesFetched}) exceeded cap (${maxTotalBytes})`);
            }
            return outBuf;
          }
          const cl = Number(res.headers?.get?.('content-length'));
          if (Number.isFinite(cl) && cl > maxSegmentBytes) {
            throw new ExactDashError('range_unsupported',
              `Server returned 200 OK (${cl} bytes) without Range or stream reader support`);
          }
        }
        let buf = await res.arrayBuffer();
        if (byteRange && res.status === 200 &&
            byteRange.length !== null && byteRange.length !== undefined &&
            buf.byteLength > byteRange.length) {
          // Server ignored Range: slice the whole-file body (correct bytes,
          // wasted bandwidth — flagged once).
          if (!warnings.includes('range_ignored')) warnings.push('range_ignored');
          buf = buf.slice(byteRange.offset, byteRange.offset + byteRange.length);
        }
        stats.bytesFetched += buf.byteLength;
        if (stats.bytesFetched > maxTotalBytes) {
          throw new ExactDashError('segments_too_large',
            `Downloaded DASH bytes (${stats.bytesFetched}) exceeded cap (${maxTotalBytes})`);
        }
        return buf;
      }
      if ((res.status === 401 || res.status === 403) && !refreshed &&
          await refreshSegments().catch(() => false)) {
        refreshed = true;
        // uri may have been remapped by the refresh; caller re-reads it.
        throw new ExactDashError('__refreshed__', 'manifest refreshed');
      }
      const retryable = res.status === 429 || res.status >= 500;
      if (!retryable || attempt >= retries) {
        throw new ExactDashError(
          kind === 'init' ? 'init_http' : 'segment_http',
          `${kind === 'init' ? 'Init segment' : 'Segment'} fetch ${res.status}`,
          {status: res.status});
      }
      stats.retries++;
      const retryAfter = Number(res.headers?.get?.('retry-after'));
      await sleep(Number.isFinite(retryAfter) && retryAfter > 0
        ? Math.min(15000, retryAfter * 1000)
        : Math.min(4000, 300 * 2 ** attempt) + Math.random() * 200, signal);
    }
  };

  // Init segments, cached by uri+range; prepended to each chunk.
  const initCache = new Map();
  const getInit = (seg) => {
    if (!seg.init) return Promise.resolve(null);
    const cacheKey =
      `${seg.init.uri}|${seg.init.byteRange?.offset ?? ''}|${seg.init.byteRange?.length ?? ''}`;
    if (!initCache.has(cacheKey)) {
      stats.initFetches++;
      initCache.set(cacheKey, (async () => {
        try {
          return await fetchBytes(seg.init.uri, seg.init.byteRange, 'init');
        } catch (err) {
          if (err.code !== '__refreshed__') throw err;
          // Refresh remapped seg.init; fetch the fresh URI once.
          return fetchBytes(seg.init.uri, seg.init.byteRange, 'init');
        }
      })());
    }
    return initCache.get(cacheKey);
  };

  const segmentData = new Array(segments.length).fill(null);
  const segmentDiscarded = new Array(segments.length).fill(0);
  const segmentAudioBytes = new Array(segments.length).fill(0);
  const segmentSampleCount = new Array(segments.length).fill(0);
  const initInfoByKey = new Map();
  let containerInfo = null;
  let fatal = null;

  const ensureDashInitInfo = async (seg, sampleSegBuf = null) => {
    const key = seg.initKey;
    if (initInfoByKey.has(key)) return initInfoByKey.get(key);
    const p = (async () => {
      const initBuf = await getInit(seg);
      if (initBuf && (containsAscii(initBuf, 'enca') ||
          containsAscii(initBuf, 'encv') || containsAscii(initBuf, 'sinf'))) {
        throw new ExactDashError('drm_protected',
          'DASH init segment carries encrypted sample entries ' +
          '(enca/encv/sinf); refusing — only native subtitles could be used.');
      }
      const probeBuf = initBuf || sampleSegBuf;
      if (!probeBuf) return null;
      const sniff = sniffDashContainer(new Uint8Array(probeBuf));
      let strippedInit = null;
      let muxedTs = false;
      if (sniff.hasVideo) {
        if (opts.allowMuxed && initBuf && sniff.container === 'fmp4') {
          strippedInit = stripMuxedFmp4Init(new Uint8Array(initBuf));
          if (!strippedInit?.bytes?.length) {
            throw new ExactDashError('video_track_present',
              'Muxed DASH init had no extractable clear audio track.');
          }
        } else if (opts.allowMuxed && sniff.container === 'ts') {
          muxedTs = true;
        } else {
          throw new ExactDashError('video_track_present',
            'Fetched DASH audio representation actually contains a video ' +
            'track/stream; aborting (audio-only rule).');
        }
      }
      const format = strippedInit
        ? {container: 'fmp4', mimeType: 'audio/mp4', extension: 'm4a', whisperReady: true}
        : (muxedTs
          ? {container: 'ts', mimeType: 'audio/mp4', extension: 'm4a', whisperReady: true}
          : dashChunkFormat(seg, sniff));
      if (!initBuf && (format.container === 'fmp4' || format.container === 'webm') &&
          !seg.isWholeFile && !sniff.hasAudio) {
        throw new ExactDashError('missing_init_segment',
          'DASH audio segments have no initialization segment and do not ' +
          'carry their own header; cannot build a Groq-ready file.');
      }
      if (!sniff.hasAudio && sniff.container !== 'unknown' && initBuf && !strippedInit) {
        warnings.push(`no audio stream detected in ${sniff.container} init sniff`);
      }
      return {sniffKey: key, initBuf, sniff, format, strippedInit, muxedTs, tsState: muxedTs ? {} : null};
    })();
    initInfoByKey.set(key, p);
    return p;
  };

  const fetchSegment = async (seg) => {
    try {
      return await fetchBytes(seg.uri, seg.byteRange, 'segment');
    } catch (err) {
      if (err.code !== '__refreshed__') throw err;
      return fetchBytes(seg.uri, seg.byteRange, 'segment'); // remapped URI
    }
  };

  // Preflight init + first segment synchronously before launching bulk workers
  // so DRM (enca/encv/sinf) and video-only streams fail fast before downloading 8 segments.
  const segRefCount = new Array(segments.length).fill(0);
  for (const c of chunks) {
    for (let i = c.overlapSegFrom; i < c.overlapSegTo; i++) segRefCount[i]++;
  }
  const MAX_BUFFERED_BYTES = opts.maxBufferedBytes ?? 32 * 1024 * 1024;
  let bufferedSegmentBytes = 0;
  let activeChunkIdx = 0;
  let bpWaiters = [];
  const releaseBackpressure = () => {
    const waiters = bpWaiters;
    bpWaiters = [];
    for (const fn of waiters) fn();
  };

  const chunkReady = chunks.map(() => {
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    return {promise, resolve, remaining: 0};
  });
  chunks.forEach((c, ci) => {
    chunkReady[ci].remaining = c.overlapSegTo - c.overlapSegFrom;
  });
  const segToChunks = segments.map(() => []);
  chunks.forEach((c, ci) => {
    for (let i = c.overlapSegFrom; i < c.overlapSegTo; i++) segToChunks[i].push(ci);
  });

  const processFetchedSegment = async (segIdx, rawSeg) => {
    const seg = segments[segIdx];
    const info = await ensureDashInitInfo(seg, rawSeg);
    if (info?.strippedInit && rawSeg?.byteLength) {
      const strippedRes = stripMuxedFmp4Segment(new Uint8Array(rawSeg), info.strippedInit);
      const strippedSeg = strippedRes.bytes;
      const disc = strippedRes.discardedBytes ?? Math.max(0, rawSeg.byteLength - strippedSeg.byteLength);
      segmentDiscarded[segIdx] = disc;
      segmentAudioBytes[segIdx] = strippedRes.audioSampleBytes || strippedSeg.byteLength;
      segmentSampleCount[segIdx] = strippedRes.sampleCount || 0;
      stats.discardedBytes += disc;
      stats.audioSampleBytes += segmentAudioBytes[segIdx];
      segmentData[segIdx] = strippedSeg;
      bufferedSegmentBytes += strippedSeg.byteLength;
    } else if (info?.muxedTs && rawSeg?.byteLength) {
      const strippedRes = stripMuxedTsSegment(new Uint8Array(rawSeg), info.tsState, {
        discontinuityBefore: Boolean(seg.discontinuityBefore),
      });
      segmentDiscarded[segIdx] = strippedRes.discardedBytes || 0;
      segmentAudioBytes[segIdx] = strippedRes.audioSampleBytes || strippedRes.bytes.byteLength;
      segmentSampleCount[segIdx] = strippedRes.sampleCount || 0;
      stats.discardedBytes += segmentDiscarded[segIdx];
      stats.audioSampleBytes += segmentAudioBytes[segIdx];
      segmentData[segIdx] = strippedRes.bytes;
      bufferedSegmentBytes += strippedRes.bytes.byteLength;
    } else {
      segmentData[segIdx] = rawSeg;
      bufferedSegmentBytes += rawSeg?.byteLength || 0;
    }
    stats.segmentsFetched++;
    opts.onProgress?.({
      fetched: stats.segmentsFetched, total: segOrder.length,
      bytes: stats.bytesFetched,
    });
    for (const ci of segToChunks[segIdx]) {
      if (--chunkReady[ci].remaining === 0) chunkReady[ci].resolve();
    }
  };

  if (segOrder.length > 0) {
    const firstSegIdx = segOrder[0];
    const firstSeg = segments[firstSegIdx];
    // If segment 0 has an init URL, preflight init before even downloading segment 0.
    if (firstSeg.init) await ensureDashInitInfo(firstSeg, null);
    const rawFirst = await fetchSegment(firstSeg);
    await processFetchedSegment(firstSegIdx, rawFirst);
  }

  const waitBackpressure = async (segIdx) => {
    while (!fatal && !signal.aborted && bufferedSegmentBytes >= MAX_BUFFERED_BYTES) {
      const neededSoon = segToChunks[segIdx].some((ci) => ci <= activeChunkIdx + 1);
      if (neededSoon) break;
      await new Promise((resolve) => {
        const onAbort = () => resolve();
        signal.addEventListener('abort', onAbort, {once: true});
        bpWaiters.push(() => {
          signal.removeEventListener('abort', onAbort);
          resolve();
        });
      });
    }
  };

  // 2) Worker pool (8 parallel) + in-order chunk emission as chunks fill.
  let cursor = 1;
  const worker = async () => {
    while (!fatal) {
      if (signal.aborted) { chunkReady.forEach((c) => c.resolve()); releaseBackpressure(); return; }
      const orderIdx = cursor++;
      if (orderIdx >= segOrder.length) return;
      const segIdx = segOrder[orderIdx];
      try {
        await waitBackpressure(segIdx);
        if (fatal || signal.aborted) { chunkReady.forEach((c) => c.resolve()); releaseBackpressure(); return; }
        const seg = segments[segIdx];
        const rawSeg = await fetchSegment(seg);
        await processFetchedSegment(segIdx, rawSeg);
      } catch (err) {
        fatal = fatal || err;
        ctl.abort();
        chunkReady.forEach((c) => c.resolve());
        releaseBackpressure();
        return;
      }
    }
  };
  const remainingCount = Math.max(0, segOrder.length - 1);
  const workers = Array.from({length: Math.min(concurrency, remainingCount)}, worker);
  const workersDone = Promise.all(workers);

  // 3) Whisper pipeline detection (explicit opt wins, then known globals).
  const pipeline = opts.whisperPipeline || opts.pipeline ||
    globalThis.LingoExactWhisper || globalThis.ExactWhisperPipeline ||
    globalThis.LingoWhisperPipeline || null;
  const pipelineMethod = pipeline &&
    ['enqueueChunk', 'addChunk', 'transcribeChunk', 'processChunk',
     'submitChunk', 'enqueue', 'push'].find((m) => typeof pipeline[m] === 'function');
  if (pipeline && !pipelineMethod) {
    warnings.push('whisper pipeline present but no known chunk method; returning blobs');
  }
  const maxInFlight = Math.max(1, opts.maxWhisperInFlight ?? 4);
  const whisperResults = pipelineMethod ? new Array(chunks.length) : null;
  const inFlight = new Set();

  const outChunks = [];
  try {
    for (let ci = 0; ci < chunks.length; ci++) {
      activeChunkIdx = ci;
      releaseBackpressure();
      await chunkReady[ci].promise;
      if (fatal) throw fatal;
      throwIfAborted(signal);
      const chunkPlan = chunks[ci];
      const firstSeg = segments[chunkPlan.segFrom];
      const firstSegBuf = segmentData[chunkPlan.overlapSegFrom];

      // Container sniff + audio-only verification. Re-checked whenever the
      // init changes (new period/representation), not just on chunk 0.
      const sniffKey = firstSeg.initKey;
      if (!containerInfo || containerInfo.sniffKey !== sniffKey) {
        containerInfo = await ensureDashInitInfo(firstSeg, firstSegBuf);
      }
      const initBuf = containerInfo.initBuf;
      let meta = containerInfo.format;

      const parts = [];
      const activeInit = containerInfo.strippedInit?.bytes || initBuf;
      if (activeInit) parts.push(activeInit);
      let byteLength = activeInit?.byteLength ?? 0;
      let videoBytesDiscarded = containerInfo.strippedInit && initBuf
        ? Math.max(0, initBuf.byteLength - activeInit.byteLength) : 0;
      let chunkAudioSampleBytes = 0;
      let chunkSampleCount = 0;
      let discontinuity = false;
      const segmentBuffers = [];
      for (let i = chunkPlan.overlapSegFrom; i < chunkPlan.overlapSegTo; i++) {
        const segBuf = segmentData[i];
        videoBytesDiscarded += segmentDiscarded[i] || 0;
        chunkAudioSampleBytes += segmentAudioBytes[i] || 0;
        chunkSampleCount += segmentSampleCount[i] || 0;
        if (segBuf?.byteLength) {
          parts.push(segBuf);
          segmentBuffers.push(segBuf instanceof Uint8Array ? segBuf : new Uint8Array(segBuf));
          byteLength += segBuf.byteLength;
        }
        if (segments[i].discontinuityBefore && i > chunkPlan.overlapSegFrom) {
          discontinuity = true;
        }
      }
      if (containerInfo.strippedInit && initBuf && videoBytesDiscarded > 0) {
        stats.discardedBytes += Math.max(0, initBuf.byteLength - activeInit.byteLength);
      }
      const sourceByteLength = byteLength + videoBytesDiscarded;

      // ADTS / TS payloads are transmuxed to a Groq-accepted container
      // (AAC -> M4A, MPEG audio -> MP3) via exact-hls, which also re-checks
      // every chunk for a video stream the first-segment sniff may miss.
      let transmux = null;
      if (!initBuf && opts.transmuxTs !== false &&
          (meta.container === 'ts' || meta.container === 'aac-adts')) {
        transmux = meta.container === 'ts'
          ? transmuxTsAudio(segmentBuffers, {
              allowMuxed: Boolean(opts.allowMuxed || containerInfo.muxedTs),
              preferredLanguage: opts.language || firstSeg.language,
            })
          : transmuxAdtsAudio(segmentBuffers, {});
        meta = {mimeType: transmux.mimeType, extension: transmux.extension,
          whisperReady: transmux.whisperReady, container: meta.container};
        parts.length = 0;
        parts.push(transmux.bytes);
        byteLength = transmux.bytes.length;
        for (const w of transmux.warnings) {
          const tagged = `chunk ${chunkPlan.index}: ${w}`;
          if (!warnings.includes(tagged)) warnings.push(tagged);
        }
      }
      const blob = new Blob(parts, {type: meta.mimeType});
      const chunk = {
        index: chunkPlan.index,
        priority: chunkPlan.priority,
        backfill: chunkPlan.backfill,
        coreStartSec: chunkPlan.coreStartSec,
        coreEndSec: chunkPlan.coreEndSec,
        startSec: chunkPlan.startSec,       // includes overlap
        endSec: chunkPlan.endSec,           // includes overlap
        overlapBeforeSec: chunkPlan.overlapBeforeSec,
        overlapAfterSec: chunkPlan.overlapAfterSec,
        durationSec: chunkPlan.endSec - chunkPlan.startSec,
        segmentFrom: chunkPlan.segFrom,
        segmentTo: chunkPlan.segTo - 1,
        blob,
        byteLength,
        sourceByteLength,
        mimeType: meta.mimeType,
        extension: meta.extension,
        container: containerInfo.format.container, // source container
        outputContainer: transmux?.outputContainer ?? containerInfo.format.container,
        codec: transmux?.codec ?? (firstSeg.codecs || null),
        language: firstSeg.language || '',
        representationId: firstSeg.representationId,
        transmux: transmux ? {...transmux, bytes: undefined, warnings: undefined} : null,
        muxedExtraction: opts.allowMuxed ? {
          hasVideo: Boolean(containerInfo.sniff?.hasVideo),
          discardedBytes: transmux?.discardedBytes ??
            (transmux ? Math.max(0, sourceByteLength - byteLength) : videoBytesDiscarded),
          audioSampleBytes: transmux?.audioSampleBytes ?? chunkAudioSampleBytes,
          sampleCount: transmux?.sampleCount ?? chunkSampleCount,
        } : null,
        whisperReady: meta.whisperReady,
        needsTransmux: !meta.whisperReady,
        discontinuityInside: discontinuity,
        idPrefix: 'dash',
        filename: `chunk-${String(chunkPlan.index).padStart(3, '0')}-` +
          `${Math.round(chunkPlan.startSec)}s.${meta.extension}`,
      };
      if (!meta.whisperReady && ci === 0) {
        warnings.push(`${containerInfo.format.container} chunks are not ` +
          'Groq-uploadable as-is (whisperReady=false)');
      }

      await opts.onChunk?.(chunk);

      const dropBlob = opts.keepBlobs === false || (Boolean(pipelineMethod) && !opts.keepBlobs);
      if (pipelineMethod) {
        while (inFlight.size >= maxInFlight) await Promise.race(inFlight);
        const p = Promise.resolve()
          .then(() => pipeline[pipelineMethod](chunk))
          .then((r) => { whisperResults[ci] = r; })
          .catch((err) => {
            whisperResults[ci] = {error: String(err?.message || err)};
            warnings.push(`whisper chunk ${ci} failed: ${err?.message || err}`);
          })
          .finally(() => {
            inFlight.delete(p);
            if (dropBlob) chunk.blob = null;
          });
        inFlight.add(p);
      } else if (dropBlob) {
        chunk.blob = null;
      }

      outChunks.push(dropBlob
        ? {...chunk, blob: null}
        : chunk);

      // Release segment buffers once all referencing chunks (including backfill) finish.
      for (let i = chunkPlan.overlapSegFrom; i < chunkPlan.overlapSegTo; i++) {
        if (--segRefCount[i] <= 0 && segmentData[i] != null) {
          bufferedSegmentBytes = Math.max(0, bufferedSegmentBytes - (segmentData[i].byteLength || 0));
          segmentData[i] = null;
        }
      }
      releaseBackpressure();
    }
    await workersDone.catch(() => {});
    if (fatal) throw fatal;
    if (inFlight.size) await Promise.all(inFlight);
  } catch (err) {
    fatal = fatal || err;
    ctl.abort();
    releaseBackpressure();
    await workersDone.catch(() => {});
    throw fatal;
  }

  stats.elapsedMs = Date.now() - stats.startedAt;
  const firstPlan = plan.periodPlans[0];
  return {
    source: {
      manifestUrl: url,
      mpdType: mpd.type,
      periodCount: mpd.periods.length,
      adaptationSet: {
        id: firstPlan.adaptation.id,
        language: firstPlan.adaptation.language,
        mimeType: firstPlan.adaptation.mimeType,
        roles: firstPlan.adaptation.roles,
      },
      representation: {
        id: firstPlan.representation.id,
        bandwidth: firstPlan.representation.bandwidth,
        codecs: firstPlan.representation.codecs,
        mimeType: firstPlan.representation.mimeType,
        channels: firstPlan.representation.channels,
        language: firstPlan.adaptation.language,
      },
      container: containerInfo?.format.container ?? 'unknown',
      encrypted: false,
    },
    durationSec: plan.durationSec,
    segmentCount: segments.length,
    chunks: outChunks,
    whisperResults,
    handedToWhisper: Boolean(pipelineMethod),
    stats,
    warnings,
    limitations: LIMITATIONS,
  };
}


// ------------------------------------------------------- text (subtitle) rung
// DASH counterpart of exact-hls downloadExactHlsSubtitles: zero audio/video
// download, and the DRM path when native text stays clear while the audio
// rendition is walled. Selects a text AdaptationSet per period — plain
// WebVTT (text/vtt), TTML (application/ttml+xml and dfxp variants), SRT,
// or ISOBMFF-encapsulated TTML/WebVTT (codecs stpp/wvtt, usually
// mimeType application/mp4) — reuses buildPeriodSegments addressing
// (SegmentTemplate + SegmentTimeline, SegmentList, SegmentBase/bare
// BaseURL whole file), fetches segments in parallel, and returns cues on
// the presentation timeline.
//
// Cue timing bases seen in the wild, all handled by scoring candidate
// shifts against the segment's presentation window (see chooseCueShift):
// absolute presentation times, period-relative times (multi-period),
// segment-relative times (restart near zero per segment), and raw media
// times (SegmentTimeline @t / timescale, i.e. presentationTimeOffset not
// yet subtracted). The segment window itself comes from
// buildPeriodSegments: period.start + (t - presentationTimeOffset) /
// timescale, with its presentationShift correction for encoders whose
// first segment lands outside the period.
//
// Encapsulated stpp/wvtt: init segment (mdhd timescale, stsd sample
// entry, trex defaults, sinf/enca/encv DRM check) + moof/traf/tfdt/trun
// sample timing; stpp samples are TTML documents timed relative to the
// sample, wvtt samples are vttc/payl cue boxes timed by the sample.
// A segment whose bytes sniff as ISOBMFF is parsed encapsulated whatever
// the manifest declared, and vice versa for plain text.
//
// Honest limitations: tx3g/stxt (3GPP timed text) and CEA-608/708 in-band
// captions are not selected; a text set whose only addressing is
// SegmentBase is fetched as one whole file; live/dynamic MPDs are refused
// unless opts.allowLive and the period duration is known.

export const TEXT_LIMITATIONS = Object.freeze([
  'text AdaptationSet only (WebVTT/TTML/SRT plain, stpp/wvtt encapsulated); tx3g/stxt not supported',
  'ContentProtection / encrypted sample entries (DRM) on the text set refused, never decrypted',
  'live/dynamic MPDs refused unless allowLive with a known period duration',
  'SegmentBase/bare-BaseURL text is one whole-file fetch (no sidx splitting)',
  'cue time base (absolute/period/segment/media) is inferred per segment from the segment window',
]);

const TEXT_MIME_FORMATS = new Map([
  ['text/vtt', 'vtt'],
  ['application/ttml+xml', 'ttml'],
  ['text/ttml', 'ttml'],
  ['application/x-ttml', 'ttml'],
  ['application/x-ttml+xml', 'ttml'],
  ['application/dfxp+xml', 'ttml'],
  ['text/dfxp', 'ttml'],
  ['application/x-subrip', 'srt'],
  ['text/x-srt', 'srt'],
  ['text/srt', 'srt'],
]);
const TEXT_CODEC_FORMATS = new Map([
  ['stpp', 'stpp'],
  ['wvtt', 'wvtt'],
]);
const ENCAPSULATED_FORMATS = new Set(['stpp', 'wvtt', 'mp4-text']);

// mimeType may carry parameters, including a codecs= parameter some
// packagers use instead of the @codecs attribute.
function splitMimeType(mimeType) {
  const [type, ...params] = String(mimeType || '').split(';');
  let codecs = '';
  for (const param of params) {
    const m = /^\s*codecs\s*=\s*"?([^"]*)"?\s*$/i.exec(param);
    if (m) codecs = m[1];
  }
  return {type: type.trim().toLowerCase(), codecs};
}

function codecFormat(codecs) {
  for (const codec of String(codecs || '').split(',')) {
    const family = codec.trim().toLowerCase().split('.')[0];
    if (TEXT_CODEC_FORMATS.has(family)) return TEXT_CODEC_FORMATS.get(family);
  }
  return null;
}

// Format of one representation ('vtt'|'ttml'|'srt'|'stpp'|'wvtt'|
// 'mp4-text'|'text'), or null when it is not a supported text track.
// Representation-level mime/codecs win over AdaptationSet-level ones.
function textFormatOf(adaptation, representation) {
  // A video/audio representation inside a declared-text set is malformed;
  // never let it become a text candidate via the container fallback below.
  if (representation.width || representation.height) return null;
  const codecFamilies = String(representation.codecs || adaptation.codecs || '')
    .split(',').map((c) => c.trim().toLowerCase().split('.')[0]);
  if (codecFamilies.some((c) => VIDEO_CODEC_RE.test(c) ||
      AUDIO_CODEC_RE.test(c))) return null;
  const repMime = splitMimeType(representation.mimeType);
  const setMime = splitMimeType(adaptation.mimeType);
  const byCodec = codecFormat(representation.codecs) ||
    codecFormat(repMime.codecs) || codecFormat(adaptation.codecs) ||
    codecFormat(setMime.codecs);
  if (byCodec) return byCodec;
  const byMime = TEXT_MIME_FORMATS.get(repMime.type) ||
    TEXT_MIME_FORMATS.get(setMime.type);
  if (byMime) return byMime;
  const declaredText = adaptation.contentType === 'text' ||
    adaptation.contentType === 'subtitle' ||
    adaptation.contentType === 'subtitles';
  if (!declaredText) return null;
  // Declared text with an MP4 container and no named codec: the sample
  // entry in the init segment decides stpp vs wvtt at fetch time.
  if (repMime.type === 'application/mp4' || repMime.type === 'video/mp4' ||
      setMime.type === 'application/mp4' || setMime.type === 'video/mp4') {
    return 'mp4-text';
  }
  if (!repMime.type && !setMime.type) return 'text'; // sniff segment bytes
  if (repMime.type === 'text/plain' || setMime.type === 'text/plain') {
    return 'text';
  }
  return null;
}

export function isTextAdaptationSet(adaptation) {
  if (adaptation.representations?.length) {
    return adaptation.representations
      .some((rep) => textFormatOf(adaptation, rep));
  }
  return textFormatOf(adaptation,
    {mimeType: '', codecs: '', codecList: []}) !== null;
}

const textLanguageOf = (adaptation, representation) =>
  attr(representation.node, 'lang') || adaptation.language || '';
const textLabelOf = (adaptation) =>
  childNamed(adaptation.node, 'Label')?.text.trim() || '';
const isForcedText = (adaptation) =>
  adaptation.roles.includes('forced-subtitle') ||
  childrenNamed(adaptation.node, 'Accessibility').some((node) =>
    /forced/i.test(`${attr(node, 'schemeIdUri') || ''} ${attr(node, 'value') || ''}`));

// Rank text representations of one period, mirroring the HLS subtitle
// rendition order: forced-narrative last, a track already in the target
// language first (no translation needed), then an explicit source
// language, then main role, plain text formats before encapsulated ones,
// then lowest bandwidth. Continuity (multi-period) prefers the first
// period's language/format when the caller named neither.
function rankTextCandidates(period, opts = {}, continuity = null) {
  const candidates = [];
  for (const adaptation of period.adaptationSets) {
    for (const representation of adaptation.representations) {
      const format = textFormatOf(adaptation, representation);
      if (!format) continue;
      candidates.push({
        period, adaptation, representation, format,
        language: textLanguageOf(adaptation, representation),
        forced: isForcedText(adaptation),
        isDefault: adaptation.roles.includes('main'),
      });
    }
  }
  const base = (value) => String(value || '').toLowerCase().split('-')[0];
  const langRank = (candidate, wanted) =>
    wanted && base(candidate.language) === base(wanted) ? 0 : 1;
  const roleRank = (candidate) => Math.min(2,
    ...candidate.adaptation.roles.map((r) => ROLE_RANK[r] ?? 2));
  const formatRank = (candidate) =>
    ENCAPSULATED_FORMATS.has(candidate.format) ? 1 : 0;
  return candidates.sort((a, b) => {
    const keys = [
      [(c) => (c.forced ? 1 : 0)],
      [(c) => langRank(c, opts.targetLanguage)],
      [(c) => langRank(c, opts.language)],
      [(c) => langRank(c, continuity?.language)],
      [(c) => roleRank(c)],
      [(c) => formatRank(c)],
      [(c) => (continuity && c.format !== continuity.format ? 1 : 0)],
      [(c) => c.representation.bandwidth ?? Infinity],
    ];
    for (const [key] of keys) {
      const diff = key(a) - key(b);
      if (diff) return diff;
    }
    return 0;
  });
}

function hasContentProtection({period, adaptation, representation}) {
  return period.contentProtection.length +
    adaptation.contentProtection.length +
    representation.contentProtection.length > 0;
}

// Pick the text representation for the first period that has one,
// preferring a clear track when the top-ranked one is DRM-protected.
// Throws no_dash_text / dash_text_drm_protected.
export function selectTextRepresentation(mpd, opts = {}) {
  for (const period of mpd.periods) {
    const ranked = rankTextCandidates(period, opts);
    if (!ranked.length) continue;
    const clear = ranked.find((c) => !hasContentProtection(c));
    if (clear) return clear;
    assertNotDrm(ranked[0], 'dash_text_drm_protected'); // throws
  }
  throw new ExactDashError('no_dash_text',
    'MPD has no text AdaptationSet (WebVTT/TTML/stpp/wvtt); ' +
    'use the audio rung or live captions for this source.');
}

// ------------------------------------------------------------ TTML parsing
// Minimal TTML/DFXP cue parser on top of parseXml (ordered `content`
// preserves span/br word order). Container begin/end/dur offsets
// accumulate (SMIL par), timeContainer="seq" runs children back to back,
// head/style/layout are skipped, a div/body with inline text but no <p>
// is itself a cue. Raw cues may carry end=Infinity (begin-only); the
// exported wrapper fills those in like media-sniff parseTtmlCues.

const TTML_SKIP = new Set([
  'head', 'metadata', 'style', 'styling', 'layout', 'region', 'title',
  'desc', 'data', 'image', 'audio', 'initial', 'set', 'animate',
]);

function localAttr(node, name) {
  if (!node) return null;
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(node.attrs)) {
    if (key.split(':').pop().toLowerCase() === wanted) return value;
  }
  return null;
}

// Clock HH:MM:SS(.mmm|:FF), MM:SS.mmm, offset 1.5s/500ms/2m/1h/30f/10t,
// bare number = seconds (non-spec, seen in the wild).
function parseTtmlTime(value, {frameRate = 30, tickRate = 1} = {}) {
  const text = String(value ?? '').trim();
  if (!text) return NaN;
  const offset = /^(\d+(?:\.\d+)?)(h|ms|m|s|f|t)$/.exec(text);
  if (offset) {
    const amount = Number(offset[1]);
    if (offset[2] === 'h') return amount * 3600;
    if (offset[2] === 'm') return amount * 60;
    if (offset[2] === 's') return amount;
    if (offset[2] === 'ms') return amount / 1000;
    if (offset[2] === 'f') return frameRate > 0 ? amount / frameRate : NaN;
    return tickRate > 0 ? amount / tickRate : NaN;
  }
  let m = /^(\d+):(\d{1,2}):(\d{2}):(\d{1,3})(?:\.\d+)?$/.exec(text);
  if (m) {
    return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) +
      (frameRate > 0 ? Number(m[4]) / frameRate : 0);
  }
  m = /^(?:(\d+):)?(\d{1,2}):(\d{2})(?:\.(\d+))?$/.exec(text);
  if (m) {
    return Number(m[1] || 0) * 3600 + Number(m[2]) * 60 + Number(m[3]) +
      (m[4] ? Number(`0.${m[4]}`) : 0);
  }
  return /^\d+(?:\.\d+)?$/.test(text) ? Number(text) : NaN;
}

function ttmlNodeText(node) {
  let out = '';
  for (const part of node.content || []) {
    if (typeof part === 'string') out += part;
    else if (part.local.toLowerCase() === 'br') out += ' ';
    else if (!TTML_SKIP.has(part.local.toLowerCase())) {
      out += ttmlNodeText(part);
    }
  }
  return out.replace(/\s+/g, ' ').trim();
}

function parseTtmlCuesRaw(text) {
  let root;
  try {
    root = parseXml(String(text || '').replace(/^﻿/, ''));
  } catch {
    return [];
  }
  const tt = root.local.toLowerCase() === 'tt' ? root : null;
  const timingNode = tt || root;
  let frameRate = Number(localAttr(timingNode, 'frameRate')) || 30;
  const multiplier = /^(\d+)\s+(\d+)$/
    .exec(String(localAttr(timingNode, 'frameRateMultiplier') || ''));
  if (multiplier && Number(multiplier[2]) > 0) {
    frameRate *= Number(multiplier[1]) / Number(multiplier[2]);
  }
  const timing = {
    frameRate,
    tickRate: Number(localAttr(timingNode, 'tickRate')) || 1,
  };
  const raw = [];
  const hasDescendant = (node, local) => node.children.some((child) =>
    child.local.toLowerCase() === local || hasDescendant(child, local));

  const walk = (node, base, containerEnd) => {
    const local = node.local.toLowerCase();
    const beginOffset = parseTtmlTime(localAttr(node, 'begin'), timing);
    const start = base + (Number.isFinite(beginOffset) ? beginOffset : 0);
    const endOffset = parseTtmlTime(localAttr(node, 'end'), timing);
    const dur = parseTtmlTime(localAttr(node, 'dur'), timing);
    let end = Number.isFinite(endOffset) ? base + endOffset : Infinity;
    if (Number.isFinite(dur)) end = Math.min(end, start + dur);
    if (!Number.isFinite(end)) end = containerEnd;
    end = Math.min(end, containerEnd);

    if (local === 'p') {
      const cueText = ttmlNodeText(node);
      if (cueText) raw.push({start, end, text: cueText});
      return end;
    }
    if (TTML_SKIP.has(local)) return end;
    const hasBlockChild = node.children.some((child) =>
      ['div', 'body', 'p'].includes(child.local.toLowerCase()));
    if ((local === 'div' || local === 'body') && !hasBlockChild &&
        !hasDescendant(node, 'p')) {
      const cueText = ttmlNodeText(node);
      if (cueText) raw.push({start, end, text: cueText});
      return end;
    }
    const sequential =
      String(localAttr(node, 'timeContainer') || '').toLowerCase() === 'seq';
    let siblingBase = start;
    for (const child of node.children) {
      const childEnd = walk(child, sequential ? siblingBase : start, end);
      if (sequential && Number.isFinite(childEnd)) siblingBase = childEnd;
    }
    return end;
  };

  const bodies = tt
    ? tt.children.filter((c) => c.local.toLowerCase() === 'body')
    : [];
  if (bodies.length) bodies.forEach((body) => walk(body, 0, Infinity));
  else walk(tt || root, 0, Infinity);
  return raw;
}

// parseDashTtmlCues(text) -> [{start, end, text}] with finite ends
// (begin-only cues end at the next cue, capped at +7s; last gets +4s).
export function parseDashTtmlCues(text) {
  const raw = parseTtmlCuesRaw(text)
    .filter((cue) => Number.isFinite(cue.start) && cue.text);
  const ordered = [...raw].sort((a, b) => a.start - b.start);
  ordered.forEach((cue, index) => {
    if (Number.isFinite(cue.end)) return;
    const next = ordered[index + 1]?.start;
    cue.end = Number.isFinite(next) && next > cue.start
      ? Math.min(next, cue.start + 7) : cue.start + 4;
  });
  return ordered.filter((cue) => cue.end > cue.start);
}

// ------------------------------------------------- stpp/wvtt (ISOBMFF) text

function readBoxes(bytes, start, end) {
  const boxes = [];
  let off = start;
  const u32at = (o) => (bytes[o] * 2 ** 24 + bytes[o + 1] * 2 ** 16 +
    bytes[o + 2] * 2 ** 8 + bytes[o + 3]) >>> 0;
  while (off + 8 <= end) {
    let size = u32at(off);
    const type = String.fromCharCode(
      bytes[off + 4], bytes[off + 5], bytes[off + 6], bytes[off + 7]);
    let header = 8;
    if (size === 1 && off + 16 <= end) {
      size = Number(new DataView(bytes.buffer, bytes.byteOffset + off + 8, 8)
        .getBigUint64(0));
      header = 16;
    } else if (size === 0) size = end - off;
    if (size < header || off + size > end) break;
    boxes.push({type, start: off, size, body: off + header, end: off + size});
    off += size;
  }
  return boxes;
}

const findBox = (bytes, parent, type) =>
  readBoxes(bytes, parent.body, parent.end).find((b) => b.type === type) ||
  null;

const BOX_CONTAINERS = new Set([
  'moov', 'trak', 'mdia', 'minf', 'stbl', 'edts', 'dinf', 'mvex', 'sinf',
  'schi', 'moof', 'traf',
]);
function boxTreeHasType(bytes, parent, types, depth = 0) {
  if (depth > 8) return false;
  for (const box of readBoxes(bytes, parent.body, parent.end)) {
    if (types.has(box.type)) return true;
    if (box.type === 'stsd') {
      // FullBox header + entry_count precede the sample entries.
      const entries = {body: box.body + 8, end: box.end};
      if (boxTreeHasType(bytes, entries, types, depth + 1)) return true;
    } else if (BOX_CONTAINERS.has(box.type) &&
        boxTreeHasType(bytes, box, types, depth + 1)) {
      return true;
    }
  }
  return false;
}

function looksLikeIsobmff(bytes) {
  if (bytes.length < 8) return false;
  const type = String.fromCharCode(bytes[4], bytes[5], bytes[6], bytes[7]);
  return ['ftyp', 'styp', 'moov', 'moof', 'mdat', 'sidx', 'free', 'skip']
    .includes(type);
}

// Init-segment facts for encapsulated text: mdhd timescale, tkhd track id,
// stsd sample-entry format (stpp/wvtt), trex sample defaults, and whether
// encrypted sample entries (enca/encv/sinf) mark it as DRM.
function parseTextInitInfo(bytes) {
  const info = {
    timescale: null, trackId: null, format: null,
    defaultSampleDuration: null, defaultSampleSize: null, drm: false,
  };
  if (!bytes?.length) return info;
  const u32at = (o) => (bytes[o] * 2 ** 24 + bytes[o + 1] * 2 ** 16 +
    bytes[o + 2] * 2 ** 8 + bytes[o + 3]) >>> 0;
  const top = {body: 0, end: bytes.length};
  const moov = findBox(bytes, top, 'moov');
  if (!moov) return info;
  info.drm = boxTreeHasType(bytes, moov, new Set(['enca', 'encv', 'sinf']));
  for (const trak of readBoxes(bytes, moov.body, moov.end)
      .filter((b) => b.type === 'trak')) {
    const tkhd = findBox(bytes, trak, 'tkhd');
    if (tkhd && info.trackId === null) {
      const version = bytes[tkhd.body];
      const at = tkhd.body + 4 + (version === 1 ? 16 : 8);
      if (at + 4 <= tkhd.end) info.trackId = u32at(at);
    }
    const mdia = findBox(bytes, trak, 'mdia');
    if (!mdia) continue;
    const mdhd = findBox(bytes, mdia, 'mdhd');
    if (mdhd && info.timescale === null) {
      const version = bytes[mdhd.body];
      const at = mdhd.body + 4 + (version === 1 ? 16 : 8);
      if (at + 4 <= mdhd.end && u32at(at) > 0) info.timescale = u32at(at);
    }
    const minf = findBox(bytes, mdia, 'minf');
    const stbl = minf && findBox(bytes, minf, 'stbl');
    const stsd = stbl && findBox(bytes, stbl, 'stsd');
    if (stsd && !info.format) {
      // FullBox header (4) + entry_count (4), then the first entry box.
      const entries = readBoxes(bytes, stsd.body + 8, stsd.end);
      const entry = entries[0]?.type.toLowerCase();
      if (entry === 'stpp' || entry === 'wvtt') info.format = entry;
      else if (entry === 'enca' || entry === 'encv') info.drm = true;
    }
  }
  const mvex = findBox(bytes, moov, 'mvex');
  const trex = mvex && findBox(bytes, mvex, 'trex');
  if (trex && trex.body + 20 <= trex.end) {
    // version/flags, trackID, sample-description-index, duration, size.
    info.defaultSampleDuration = u32at(trex.body + 12) || null;
    info.defaultSampleSize = u32at(trex.body + 16) || null;
  }
  return info;
}

// Samples of one media segment (or a whole SegmentBase file):
// [{presentationTicks, durationTicks, bytes}] in mdhd timescale units.
// Handles tfhd defaults, tfdt v0/v1, trun data-offset / per-sample
// duration/size/flags/cto, and the common default-base-is-moof layout
// (samples laid out in the following mdat in order).
function parseTextSamples(bytes, initInfo) {
  const samples = [];
  const u32at = (o) => (bytes[o] * 2 ** 24 + bytes[o + 1] * 2 ** 16 +
    bytes[o + 2] * 2 ** 8 + bytes[o + 3]) >>> 0;
  const i32at = (o) => new DataView(bytes.buffer, bytes.byteOffset + o, 4)
    .getInt32(0);
  const topBoxes = readBoxes(bytes, 0, bytes.length);
  let mdatCursor = null;
  for (let i = 0; i < topBoxes.length; i++) {
    const moof = topBoxes[i];
    if (moof.type !== 'moof') continue;
    const mdat = topBoxes.slice(i + 1).find((b) => b.type === 'mdat');
    mdatCursor = mdat ? mdat.body : null;
    for (const traf of readBoxes(bytes, moof.body, moof.end)
        .filter((b) => b.type === 'traf')) {
      let trackId = null;
      let baseDataOffset = null;
      let defaultDuration = initInfo?.defaultSampleDuration ?? null;
      let defaultSize = initInfo?.defaultSampleSize ?? null;
      const tfhd = findBox(bytes, traf, 'tfhd');
      if (tfhd) {
        const flags = (bytes[tfhd.body + 1] << 16) |
          (bytes[tfhd.body + 2] << 8) | bytes[tfhd.body + 3];
        let at = tfhd.body + 4;
        trackId = u32at(at); at += 4;
        if (flags & 0x000001) {
          baseDataOffset = Number(new DataView(
            bytes.buffer, bytes.byteOffset + at, 8).getBigUint64(0));
          at += 8;
        }
        if (flags & 0x000002) at += 4; // sample-description-index
        if (flags & 0x000008) { defaultDuration = u32at(at) || null; at += 4; }
        if (flags & 0x000010) { defaultSize = u32at(at) || null; at += 4; }
      }
      if (initInfo?.trackId != null && trackId !== null &&
          trackId !== initInfo.trackId) continue;
      let decodeTicks = null;
      const tfdt = findBox(bytes, traf, 'tfdt');
      if (tfdt) {
        decodeTicks = bytes[tfdt.body] === 1
          ? Number(new DataView(bytes.buffer, bytes.byteOffset + tfdt.body + 4, 8)
              .getBigUint64(0))
          : u32at(tfdt.body + 4);
      }
      for (const trun of readBoxes(bytes, traf.body, traf.end)
          .filter((b) => b.type === 'trun')) {
        const version = bytes[trun.body];
        const flags = (bytes[trun.body + 1] << 16) |
          (bytes[trun.body + 2] << 8) | bytes[trun.body + 3];
        let at = trun.body + 4;
        const count = u32at(at); at += 4;
        let dataOffset = null;
        if (flags & 0x000001) { dataOffset = i32at(at); at += 4; }
        if (flags & 0x000004) at += 4; // first-sample-flags
        let cursor = dataOffset !== null ? moof.start + dataOffset
          : baseDataOffset !== null ? baseDataOffset
          : mdatCursor;
        for (let s = 0; s < count; s++) {
          let duration = defaultDuration;
          let size = defaultSize;
          let cto = 0;
          if (flags & 0x000100) { duration = u32at(at); at += 4; }
          if (flags & 0x000200) { size = u32at(at); at += 4; }
          if (flags & 0x000400) at += 4; // sample-flags
          if (flags & 0x000800) {
            cto = version === 1 ? i32at(at) : u32at(at);
            at += 4;
          }
          if (cursor === null || size === null || size === undefined ||
              cursor + size > bytes.length) {
            cursor = null;
            break;
          }
          samples.push({
            decodeTicks,
            presentationTicks: decodeTicks === null ? null : decodeTicks + cto,
            durationTicks: duration ?? null,
            bytes: bytes.subarray(cursor, cursor + size),
          });
          cursor += size;
          if (decodeTicks !== null && duration) decodeTicks += duration;
        }
        if (cursor !== null) mdatCursor = cursor;
      }
    }
  }
  return samples;
}

// wvtt sample: vttc cue boxes (payl text, iden/sttg ignored), vtte empty,
// vtta additional text. Returns cue texts; timing is the sample's.
function parseWvttSampleTexts(sampleBytes) {
  const texts = [];
  for (const box of readBoxes(sampleBytes, 0, sampleBytes.length)) {
    if (box.type === 'vttc') {
      const payl = findBox(sampleBytes, box, 'payl');
      if (payl) {
        const text = decodeEntities(new TextDecoder()
          .decode(sampleBytes.subarray(payl.body, payl.end))
          .replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();
        if (text) texts.push(text);
      }
    } else if (box.type === 'vtta') {
      const text = decodeEntities(new TextDecoder()
        .decode(sampleBytes.subarray(box.body, box.end))
        .replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();
      if (text) texts.push(text);
    }
    // vtte (empty cue) / sttg / iden: no text by design.
  }
  return texts;
}

// ------------------------------------------------------------ cue timing

// Choose the shift that best places raw cues inside the presentation
// window [windowStart, windowEnd]. Candidates are tried in preference
// order and only replaced on a strictly better score, so absolute
// presentation times (shift 0) win ties against segment-relative ones.
function chooseCueShift(cues, windowStart, windowEnd, candidates) {
  const windowDur = Math.max(0, windowEnd - windowStart);
  let bestShift = candidates[0] ?? 0;
  let bestScore = -Infinity;
  for (const shift of [...new Set(candidates)]) {
    let score = 0;
    for (const cue of cues) {
      const start = cue.start + shift;
      const end = (Number.isFinite(cue.end) ? cue.end : cue.start + 4) + shift;
      const overlap = Math.max(0,
        Math.min(end, windowEnd) - Math.max(start, windowStart));
      let outside = 0;
      if (end < windowStart) outside = windowStart - end;
      else if (start > windowEnd) outside = start - windowEnd;
      score += overlap - Math.min(outside, Math.max(windowDur, 10)) * 0.5;
    }
    if (score > bestScore + 1e-6) {
      bestScore = score;
      bestShift = shift;
    }
  }
  return bestShift;
}

function normalizeInjectedCues(cues) {
  return (Array.isArray(cues) ? cues : [])
    .map((cue) => ({
      start: Number(cue?.start),
      end: Number(cue?.end),
      // media-sniff parseSubtitleCues returns {source}; exact-hls
      // parseWebVttCues returns {text}. Accept both.
      text: String(cue?.text ?? cue?.source ?? '').replace(/\s+/g, ' ').trim(),
    }))
    .filter((cue) => Number.isFinite(cue.start) && cue.text &&
      (cue.end > cue.start || !Number.isFinite(cue.end)));
}

function parsePlainTextSegment(text, opts) {
  if (typeof opts.parseCues === 'function') {
    try {
      const injected = normalizeInjectedCues(opts.parseCues(text));
      if (injected.length) return injected;
    } catch { /* fall through to the built-in parsers */ }
  }
  const sample = String(text || '').replace(/^﻿/, '').trimStart();
  if (sample.startsWith('<') &&
      (/<(?:[a-z][\w-]*:)?tt[\s>]/i.test(sample) ||
       /<(?:[a-z][\w-]*:)?p\s[^>]*\bbegin\s*=/i.test(sample))) {
    return parseTtmlCuesRaw(text);
  }
  return parseWebVttCues(text).map((cue) => ({
    ...cue, text: decodeEntities(cue.text),
  }));
}

// --------------------------------------------------------------------- main

/**
 * downloadExactDashSubtitles(url, opts) -> {
 *   cues: [{start, end, text}], language, durationSec, segmentCount,
 *   format, rendition: {id, adaptationSetId, representationId, language,
 *     name, mimeType, codecs, format, forced, isDefault, roles, bandwidth},
 *   directMedia: false, warnings, limitations }
 * Mirrors downloadExactHlsSubtitles (exact-hls.js) so offscreen can swap
 * rungs: same cue shape, same language/targetLanguage selection, same
 * injected parseCues(text) hook (its cues may carry .text or .source).
 * opts: fetch, signal, headers, credentials ('include' default),
 *   concurrency (8, clamped 1..8), language, targetLanguage,
 *   parseCues(text)->cues, allowLive (false), maxSegments (5000),
 *   maxTotalBytes (16MiB), maxCues (20000), onProgress({fetched,total,bytes})
 * Throws coded ExactDashError: no_dash_text, dash_text_drm_protected,
 * dash_text_empty, dash_text_too_large, dash_text_live_mpd,
 * dash_text_manifest_http / dash_text_segment_http / dash_text_init_http
 * (with .status), dash_text_not_mpd and other dash_text_* addressing
 * codes, plus 'aborted' (same code as the DASH/HLS audio rungs).
 */
export async function downloadExactDashSubtitles(url, opts = {}) {
  const fetchFn = opts.fetch || globalThis.fetch?.bind(globalThis);
  if (!fetchFn) {
    throw new ExactDashError('dash_text_no_fetch', 'No fetch available');
  }
  const signal = opts.signal;
  const maxSegments = Math.min(20000, Math.max(1, opts.maxSegments ?? 5000));
  const maxTotalBytes = opts.maxTotalBytes ?? 16 * 1024 * 1024;
  const maxCues = opts.maxCues ?? 20000;
  const concurrency = Math.max(1, Math.min(8, opts.concurrency ?? 8));
  const warnings = [];

  const fetchBytes = async (uri, byteRange, kind) => {
    throwIfAborted(signal);
    const headers = {...opts.headers};
    if (byteRange) {
      const end = byteRange.length !== null && byteRange.length !== undefined
        ? byteRange.offset + byteRange.length - 1 : '';
      headers.Range = `bytes=${byteRange.offset}-${end}`;
    }
    const res = await fetchFn(uri, {
      headers, credentials: opts.credentials ?? 'include', signal,
    });
    if (!res.ok) {
      throw new ExactDashError(`dash_text_${kind}_http`,
        `DASH text ${kind} fetch ${res.status}`,
        {status: res.status});
    }
    if (byteRange && res.status === 200) {
      const hasLen = byteRange.length !== null && byteRange.length !== undefined;
      const neededEnd = hasLen ? byteRange.offset + byteRange.length : maxTotalBytes;
      if (neededEnd > maxTotalBytes) {
        await res.body?.cancel?.().catch(() => {});
        throw new ExactDashError('dash_text_too_large',
          `DASH text ${kind} exceeds ${maxTotalBytes} bytes.`);
      }
      if (res.body?.getReader) {
        if (!warnings.includes('range_ignored')) warnings.push('range_ignored');
        const reader = res.body.getReader();
        const chunks = [];
        let totalRead = 0;
        try {
          while (totalRead < neededEnd) {
            const {done, value} = await reader.read();
            if (done) break;
            if (value?.length) {
              chunks.push(value);
              totalRead += value.length;
            }
          }
        } finally {
          await reader.cancel().catch(() => {});
        }
        const totalLen = chunks.reduce((s, c) => s + c.length, 0);
        const combined = new Uint8Array(totalLen);
        let off = 0;
        for (const c of chunks) { combined.set(c, off); off += c.length; }
        const endOffset = hasLen ? Math.min(combined.length, neededEnd) : combined.length;
        return {bytes: combined.subarray(byteRange.offset, endOffset), url: res.url || uri};
      }
      const cl = Number(res.headers?.get?.('content-length'));
      if (Number.isFinite(cl) && cl > maxTotalBytes) {
        throw new ExactDashError('dash_text_too_large',
          `DASH text ${kind} exceeds ${maxTotalBytes} bytes.`);
      }
    }
    let buf = await res.arrayBuffer();
    if (byteRange && res.status === 200 &&
        byteRange.length !== null && byteRange.length !== undefined &&
        buf.byteLength > byteRange.length) {
      if (!warnings.includes('range_ignored')) warnings.push('range_ignored');
      buf = buf.slice(byteRange.offset, byteRange.offset + byteRange.length);
    }
    return {bytes: new Uint8Array(buf), url: res.url || uri};
  };

  // 1) Manifest -> per-period text plan (selection + DRM/live refusal
  //    before any segment byte is fetched).
  const manifest = await fetchBytes(url, null, 'manifest');
  let mpd;
  try {
    mpd = parseMpd(new TextDecoder().decode(manifest.bytes), manifest.url);
  } catch (err) {
    if (err instanceof ExactDashError) {
      throw new ExactDashError(`dash_text_${err.code}`, err.message);
    }
    throw err;
  }
  if (mpd.type === 'dynamic' && !opts.allowLive) {
    throw new ExactDashError('dash_text_live_mpd',
      'Dynamic (live) MPD: exact text file cannot be prepared ahead; ' +
      'use live captions.');
  }
  warnings.push(...(mpd.warnings || []));

  // Build candidate plans (fail over across up to top 3 clear text tracks).
  const firstPeriodClearCount = mpd.periods.reduce((max, p) => {
    const clear = rankTextCandidates(p, opts, null).filter((c) => !hasContentProtection(c));
    return Math.max(max, clear.length);
  }, 0);
  const maxTrackTries = Math.max(1, Math.min(3, firstPeriodClearCount));

  const tryDownloadTextTrack = async (candidateIdx) => {
    const periodPlans = [];
    let continuity = null;
    for (const period of mpd.periods) {
      const ranked = rankTextCandidates(period, opts, continuity);
      if (!ranked.length) {
        warnings.push(`period ${period.index} has no text AdaptationSet; skipped`);
        continue;
      }
      const clearList = ranked.filter((c) => !hasContentProtection(c));
      if (!clearList.length) assertNotDrm(ranked[0], 'dash_text_drm_protected');
      const chosen = clearList[Math.min(candidateIdx, clearList.length - 1)];
      if (!continuity) {
        continuity = {language: chosen.language, format: chosen.format};
      }
      let segments;
      try {
        segments = buildPeriodSegments(
          period, chosen.adaptation, chosen.representation, warnings);
      } catch (err) {
        if (err instanceof ExactDashError) {
          throw new ExactDashError(`dash_text_${err.code}`, err.message);
        }
        throw err;
      }
      const info = parseSegmentInfo(
        period.node, chosen.adaptation.node, chosen.representation.node);
      const timescale = Number(info?.attrs.timescale) > 0
        ? Number(info.attrs.timescale) : 1;
      const pto = Number(info?.attrs.presentationTimeOffset) || 0;
      periodPlans.push({
        ...chosen, segments, timescale, ptoSec: pto / timescale,
      });
    }
    if (!periodPlans.length) {
      throw new ExactDashError('no_dash_text',
        'MPD has no text AdaptationSet (WebVTT/TTML/stpp/wvtt) in any ' +
        'period; use the audio rung or live captions for this source.');
    }

    const allSegments = periodPlans.flatMap((plan) =>
      plan.segments.map((segment) => ({plan, segment})));
    if (allSegments.length > maxSegments) {
      throw new ExactDashError('dash_text_too_large',
        `DASH text rendition has ${allSegments.length} segments ` +
        `(cap ${maxSegments}).`);
    }

    let totalBytes = 0;
    let fetched = 0;
    const countBytes = (bytes) => {
      totalBytes += bytes.length;
      if (totalBytes > maxTotalBytes) {
        throw new ExactDashError('dash_text_too_large',
          `DASH text rendition exceeds ${maxTotalBytes} bytes.`);
      }
    };
    const segmentBytes = new Array(allSegments.length);
    let cursor = 0;
    let fatal = null;
    const workers = Array.from(
      {length: Math.min(concurrency, allSegments.length)}, async () => {
        while (!fatal && cursor < allSegments.length) {
          const index = cursor;
          cursor += 1;
          try {
            const {segment} = allSegments[index];
            const {bytes} = await fetchBytes(
              segment.uri, segment.byteRange, 'segment');
            countBytes(bytes);
            segmentBytes[index] = bytes;
            fetched += 1;
            opts.onProgress?.({
              fetched, total: allSegments.length, bytes: totalBytes,
            });
          } catch (err) {
            fatal = fatal || err;
          }
        }
      });
    await Promise.all(workers);
    if (fatal) throw fatal;
    throwIfAborted(signal);

    const initCache = new Map();
    const getInitInfo = (segment) => {
      if (!segment.init) return Promise.resolve(null);
      const key = `${segment.init.uri}|${segment.init.byteRange?.offset ?? ''}` +
        `|${segment.init.byteRange?.length ?? ''}`;
      if (!initCache.has(key)) {
        initCache.set(key, (async () => {
          const {bytes} = await fetchBytes(
            segment.init.uri, segment.init.byteRange, 'init');
          countBytes(bytes);
          const info = parseTextInitInfo(bytes);
          if (info.drm) {
            throw new ExactDashError('dash_text_drm_protected',
              'DASH text init segment carries encrypted sample entries ' +
              '(enca/encv/sinf); refusing — never decrypted.');
          }
          return info;
        })());
      }
      return initCache.get(key);
    };

    const cues = [];
    const seen = new Set();
    const pushCues = (rawCues, shift, windowEnd) => {
      for (const cue of rawCues) {
        let start = cue.start + shift;
        let end = Number.isFinite(cue.end) ? cue.end + shift : windowEnd;
        if (!(end > start)) end = start + 4;
        if (end <= 0) continue;
        start = Math.max(0, start);
        start = Math.round(start * 1000) / 1000;
        end = Math.round(end * 1000) / 1000;
        const text = String(cue.text || '').replace(/\s+/g, ' ').trim();
        if (!text || end <= start) continue;
        const key = `${start}|${end}|${text}`;
        if (seen.has(key)) continue;
        seen.add(key);
        cues.push({start, end, text});
      }
    };

    for (let index = 0; index < allSegments.length; index++) {
      const {plan, segment} = allSegments[index];
      const bytes = segmentBytes[index];
      if (!bytes?.length) continue;
      const periodStart = plan.period.startSec;
      const mediaStartSec = segment.time !== null && segment.time !== undefined
        ? segment.time / plan.timescale : null;
      const segmentCandidates = [
        0,
        segment.startSec,
        periodStart,
        periodStart - plan.ptoSec,
        ...(mediaStartSec !== null ? [segment.startSec - mediaStartSec] : []),
      ];

      if (!looksLikeIsobmff(bytes)) {
        const text = new TextDecoder().decode(bytes);
        const rawCues = parsePlainTextSegment(text, opts)
          .filter((cue) => Number.isFinite(cue.start) && cue.text);
        if (!rawCues.length) continue;
        const shift = chooseCueShift(
          rawCues, segment.startSec, segment.endSec, segmentCandidates);
        pushCues(rawCues, shift, segment.endSec);
        if (cues.length >= maxCues) break;
        continue;
      }

      let initInfo = await getInitInfo(segment);
      const ownInit = parseTextInitInfo(bytes);
      if (ownInit.drm) {
        throw new ExactDashError('dash_text_drm_protected',
          'DASH text segment carries encrypted sample entries ' +
          '(enca/encv/sinf); refusing — never decrypted.');
      }
      if (!initInfo?.timescale && ownInit.timescale) initInfo = ownInit;
      const format = initInfo?.format ||
        (plan.format === 'wvtt' ? 'wvtt' : 'stpp');
      const sampleTimescale = initInfo?.timescale || plan.timescale || 1000;
      const samples = parseTextSamples(bytes, initInfo);
      if (!samples.length) {
        warnings.push(
          `segment ${segment.number} (period ${plan.period.index}): ` +
          'no stpp/wvtt samples parsed');
        continue;
      }
      const firstMediaSec = samples[0].presentationTicks !== null
        ? samples[0].presentationTicks / sampleTimescale : null;
      const anchorShift = segment.isWholeFile ? 0
        : mediaStartSec !== null
          ? segment.startSec - (periodStart + mediaStartSec - plan.ptoSec)
          : firstMediaSec !== null
            ? segment.startSec - (periodStart + firstMediaSec - plan.ptoSec)
            : 0;
      let elapsedSec = 0;
      for (const sample of samples) {
        const presentationTicks = sample.presentationTicks;
        const sampleStart = presentationTicks !== null
          ? periodStart + presentationTicks / sampleTimescale -
            plan.ptoSec + anchorShift
          : segment.startSec + elapsedSec;
        const sampleDur = sample.durationTicks
          ? sample.durationTicks / sampleTimescale
          : Math.max(0, segment.endSec - sampleStart);
        const sampleEnd = sampleStart + sampleDur;
        elapsedSec += sampleDur;
        if (format === 'wvtt') {
          const texts = parseWvttSampleTexts(sample.bytes);
          const rawCues = texts.map((text) => ({
            start: sampleStart, end: sampleEnd, text,
          }));
          pushCues(rawCues, 0, sampleEnd);
        } else {
          const text = new TextDecoder().decode(sample.bytes);
          if (!text.includes('<')) continue;
          const rawCues = parseTtmlCuesRaw(text)
            .filter((cue) => Number.isFinite(cue.start) && cue.text);
          if (!rawCues.length) continue;
          const shift = chooseCueShift(rawCues, sampleStart, sampleEnd, [
            sampleStart,
            0,
            periodStart,
            ...(presentationTicks !== null
              ? [sampleStart - presentationTicks / sampleTimescale] : []),
          ]);
          pushCues(rawCues, shift, sampleEnd);
        }
      }
      if (cues.length >= maxCues) break;
    }

    cues.sort((a, b) => a.start - b.start || a.end - b.end);
    if (!cues.length) {
      throw new ExactDashError('dash_text_empty',
        'DASH text AdaptationSet produced no cues.');
    }
    const first = periodPlans[0];
    const durationSec = mpd.durationSec !== null && mpd.durationSec !== undefined
      ? mpd.durationSec
      : Math.max(...allSegments.map(({segment}) => segment.endSec),
          cues[cues.length - 1].end);
    return {
      cues: cues.slice(0, maxCues),
      language: first.language || '',
      durationSec,
      segmentCount: allSegments.length,
      format: first.format,
      rendition: {
        id: first.adaptation.id,
        adaptationSetId: first.adaptation.id,
        representationId: first.representation.id,
        language: first.language || '',
        name: textLabelOf(first.adaptation),
        mimeType: splitMimeType(
          first.representation.mimeType || first.adaptation.mimeType).type,
        codecs: first.representation.codecs || first.adaptation.codecs || '',
        format: first.format,
        forced: first.forced,
        isDefault: first.isDefault,
        roles: first.adaptation.roles,
        bandwidth: first.representation.bandwidth,
      },
      directMedia: false,
      warnings,
      limitations: TEXT_LIMITATIONS,
    };
  };

  let lastTextErr = null;
  for (let cIdx = 0; cIdx < maxTrackTries; cIdx++) {
    try {
      return await tryDownloadTextTrack(cIdx);
    } catch (err) {
      if (err?.code === 'aborted' || signal?.aborted || err?.code === 'dash_text_drm_protected') {
        throw err;
      }
      lastTextErr = err;
    }
  }
  throw lastTextErr;
}

export default downloadExactDashAudio;
