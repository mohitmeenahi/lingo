// exact-hls.js — Lingo "Exact captions" HLS audio-only download-ahead.
//
// Implements the HLS rung of docs-chunked-srt-roadmap.md /
// docs-audio-download-research.md:
//   master playlist -> lowest-bitrate AUDIO rendition (never muxed video)
//   -> media playlist -> 8-parallel segment fetch -> AES-128 WebCrypto decrypt
//   -> process-as-arrives chunks (2min primer -> 5min -> 10min steady,
//      ~5s segment-granular overlap each side) -> Whisper pipeline if present,
//      otherwise timestamped audio Blobs are returned to the caller.
//
// AUDIO ONLY, enforced twice: (1) rendition selection refuses muxed
// audio+video variants unless opts.allowMuxed is explicitly true;
// (2) fetched init/first segments are sniffed (fMP4 hdlr / MPEG-TS PMT) and
// the job aborts if a video track/stream is present. The allowMuxed
// exception (the hls-muxed-audio rung, after every pure-audio rung) is
// extraction, not retention: the lowest variant's segments are fetched,
// the video track/stream is stripped in-module (TS PES demux / fMP4
// trak+traf+mdat rebuild) and discarded before any chunk is built, so
// only audio bytes ever reach Whisper. opts.muxedOnly forces that lowest
// muxed variant even when a separate audio rendition exists (the pure
// rung already tried it).
//
// Runs in the offscreen document (extension context, CORS-exempt fetch with
// host_permissions). No DOM, no chrome.* — fetch/crypto are injectable so the
// parser/planner/decryptor are unit-testable under Node.
//
// Honest limitations (see also LIMITATIONS export):
//  - MPEG-TS and raw ADTS chunks are transmuxed in-module (see the
//    transmux section): AAC-ADTS / AAC-LATM -> M4A, MPEG audio -> MP3,
//    both Groq-accepted, whisperReady:true. Groq does NOT accept .ts or
//    .aac uploads, so bare ADTS is only produced on opts.tsOutput:'adts'
//    and stays whisperReady:false. AC-3/E-AC-3/Opus-in-TS and scrambled
//    (CAS) audio are refused (unsupported_ts_audio_codec / ts_scrambled);
//    opts.onUnsupportedTs:'raw' returns the raw TS flagged instead.
//  - Chunk boundaries snap to segment boundaries; a segment is never split
//    (that needs a demuxer). Overlap is whole segments, so actual overlap
//    can exceed the requested 5s on long-segment playlists.
//  - AES-128 (METHOD=AES-128) only. SAMPLE-AES / SAMPLE-AES-CTR / FairPlay /
//    Widevine etc. are DRM: this module refuses, it never decrypts DRM.
//  - Live / EVENT playlists (no EXT-X-ENDLIST) are refused: download-ahead
//    is impossible when the future does not exist yet.
//  - Transmux is lossless re-wrap only: no decode, no resample, no
//    loudness/VAD. AAC encoder priming (~1 frame) is not trimmed.
//    16kHz-mono re-encode belongs to Groq's side / the pipeline.
//  - Signed-URL expiry mid-download is handled only if the caller supplies
//    opts.refreshPlaylist(); otherwise a 403 fails the job (completed chunks
//    already handed off are not rolled back).
//  - Without a Whisper pipeline, all chunk Blobs are retained in memory
//    (~22-58MB/hour of audio). With a pipeline they are released after
//    handoff unless opts.keepBlobs.

export const LIMITATIONS = Object.freeze([
  'ts AAC-ADTS/LATM transmuxed to M4A and MPEG audio to MP3 in-module (whisperReady=true); bare ADTS (.aac) is not Groq-accepted',
  'AC-3/E-AC-3/Opus-in-TS and scrambled TS audio refused (no decoder in this module)',
  'chunk boundaries snap to whole segments; segments are never split',
  'AES-128 only; SAMPLE-AES/DRM refused, never decrypted',
  'live/EVENT playlists (no EXT-X-ENDLIST) refused',
  'transmux is lossless re-wrap only: no decode/resample, AAC priming not trimmed',
  'signed-URL refresh requires caller-supplied opts.refreshPlaylist',
  'HLS subtitle rendition: X-TIMESTAMP-MAP MPEGTS offsets not applied; segment-relative cue times are shifted by segment start',
  'muxed extraction (allowMuxed): lowest variant only; video bytes are downloaded then discarded in-module, never uploaded — bandwidth cost is real, hence last audio rung',
  'muxed fMP4: encrypted audio (enca/sinf/senc), missing init, unknown sample sizes/addressing, or an init change to a different audio track ID are refused honestly, never guessed',
  'muxed fMP4/TS: first audio track/stream wins when several are present; other audio tracks are discarded with the video',
]);

export class ExactHlsError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'ExactHlsError';
    this.code = code;
    Object.assign(this, details);
  }
}

const AUDIO_CODEC_RE = /^(mp4a|ac-3|ec-3|opus|vorbis|flac|mp3|aac)/i;
const VIDEO_CODEC_RE = /^(avc1|avc3|hev1|hvc1|vp09|vp9|av01|mp4v|dvh1|dvhe)/i;

// ---------------------------------------------------------------- attributes

// Parse an HLS attribute list: KEY=value,KEY="quoted, value",...
export function parseAttributeList(text) {
  const attrs = {};
  const re = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/gi;
  let m;
  while ((m = re.exec(text)) !== null) {
    let v = m[2];
    if (v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1);
    attrs[m[1].toUpperCase()] = v;
  }
  return attrs;
}

function resolveUrl(uri, base) {
  return new URL(uri, base).href;
}

function parseByteRange(value) {
  // "<length>[@<offset>]"
  const m = /^(\d+)(?:@(\d+))?$/.exec(String(value).trim());
  if (!m) return null;
  return {length: Number(m[1]), offset: m[2] === undefined ? null : Number(m[2])};
}

// EXT-X-DEFINE variable substitution: {$NAME}
function makeSubstituter(defines) {
  return (s) => (typeof s === 'string' && s.includes('{$'))
    ? s.replace(/\{\$([A-Za-z0-9_-]+)\}/g, (all, name) =>
        (name in defines ? defines[name] : all))
    : s;
}

function splitLines(text) {
  return String(text).replace(/^﻿/, '').split(/\r?\n/);
}

function assertPlaylist(text, url) {
  if (!/^\s*#EXTM3U/.test(text)) {
    throw new ExactHlsError('not_hls', `Not an HLS playlist: ${url}`, {url});
  }
}

// ------------------------------------------------------------------- master

export function parseMasterPlaylist(text, baseUrl) {
  assertPlaylist(text, baseUrl);
  const defines = {};
  const media = [];    // EXT-X-MEDIA renditions
  const variants = []; // EXT-X-STREAM-INF
  let pendingVariant = null;

  for (const raw of splitLines(text)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#EXT-X-DEFINE:')) {
      const a = parseAttributeList(line.slice(14));
      if (a.NAME) defines[a.NAME] = a.VALUE ?? '';
      else if (a.QUERYPARAM) {
        try { defines[a.QUERYPARAM] = new URL(baseUrl).searchParams.get(a.QUERYPARAM) ?? ''; }
        catch { defines[a.QUERYPARAM] = ''; }
      }
      continue;
    }
    const sub = makeSubstituter(defines);
    if (line.startsWith('#EXT-X-MEDIA:')) {
      const a = parseAttributeList(sub(line.slice(13)));
      media.push({
        type: (a.TYPE || '').toUpperCase(),
        groupId: a['GROUP-ID'] || '',
        name: a.NAME || '',
        language: a.LANGUAGE || '',
        uri: a.URI ? resolveUrl(a.URI, baseUrl) : null,
        isDefault: a.DEFAULT === 'YES',
        autoselect: a.AUTOSELECT === 'YES',
        channels: a.CHANNELS ? Number(a.CHANNELS.split('/')[0]) : null,
        codecs: a.CODECS || '',
        forced: a.FORCED === 'YES',
      });
    } else if (line.startsWith('#EXT-X-STREAM-INF:')) {
      const a = parseAttributeList(sub(line.slice(18)));
      pendingVariant = {
        bandwidth: a.BANDWIDTH ? Number(a.BANDWIDTH) : null,
        averageBandwidth: a['AVERAGE-BANDWIDTH'] ? Number(a['AVERAGE-BANDWIDTH']) : null,
        codecs: (a.CODECS || '').split(',').map((c) => c.trim()).filter(Boolean),
        resolution: a.RESOLUTION || null,
        audioGroup: a.AUDIO || null,
        videoGroup: a.VIDEO || null,
        subtitlesGroup: a.SUBTITLES || null,
        uri: null,
      };
      variants.push(pendingVariant);
    } else if (!line.startsWith('#')) {
      if (pendingVariant && !pendingVariant.uri) {
        pendingVariant.uri = resolveUrl(sub(line), baseUrl);
        pendingVariant = null;
      }
    }
    // EXT-X-I-FRAME-STREAM-INF / SESSION-DATA / CONTENT-STEERING: ignored.
  }
  return {media, variants, defines};
}

function variantIsAudioOnly(v) {
  if (v.resolution) return false;
  if (!v.codecs.length) return false; // unknown codecs: assume muxed, refuse
  return v.codecs.every((c) => AUDIO_CODEC_RE.test(c)) &&
         !v.codecs.some((c) => VIDEO_CODEC_RE.test(c));
}

// Lowest muxed variant for the extraction rung. A variant naming an
// AUDIO group usually carries video only (audio lives in the rendition
// playlist), and a video-codecs-only variant has no audio to extract, so
// both rank behind a true audio+video variant and behind an unknown-codec
// variant (assumed muxed); within a tier the lowest bandwidth wins, which
// minimises the video bytes downloaded only to be discarded.
export function selectMuxedVariants(master) {
  const tier = (v) => {
    const hasVideo = Boolean(v.resolution) ||
      v.codecs.some((c) => VIDEO_CODEC_RE.test(c));
    const hasAudio = v.codecs.some((c) => AUDIO_CODEC_RE.test(c));
    if (hasVideo && hasAudio && !v.audioGroup) return 0; // true muxed
    if (!v.codecs.length && !v.audioGroup) return 1;     // unknown: assume muxed
    if (hasVideo && !v.audioGroup) return 2;             // audio codec unlisted
    return 3; // AUDIO-group (video-only playlist) or audio-only variant
  };
  const muxed = (master?.variants || []).filter((v) => v.uri && !variantIsAudioOnly(v));
  return [...muxed]
    .sort((a, b) => tier(a) - tier(b) ||
      (a.averageBandwidth ?? a.bandwidth ?? Infinity) -
      (b.averageBandwidth ?? b.bandwidth ?? Infinity))
    .map((v) => ({
      kind: 'muxed-variant', uri: v.uri, groupId: v.audioGroup || '',
      name: '', language: '', channels: null, codecs: v.codecs.join(','),
      bitrateBps: v.averageBandwidth ?? v.bandwidth, bitrateExact: false,
      warning: 'muxed rendition (allowMuxed): lowest variant; video bytes ' +
        'downloaded only to be discarded during audio extraction, never uploaded',
    }));
}

function selectMuxedVariant(master) {
  return selectMuxedVariants(master)[0] || null;
}

// Pick the lowest-bitrate audio rendition. Preference order:
//  1. EXT-X-MEDIA TYPE=AUDIO renditions with their own URI (true audio-only).
//     Bitrate is estimated from variants referencing the group: exact when
//     the referencing variant is audio-only, an upper bound when muxed.
//  2. Audio-only variants (audio codecs, no RESOLUTION), lowest BANDWIDTH.
//  3. Muxed variants ONLY if opts.allowMuxed (explicit exception; video
//     bytes are downloaded then discarded by the extraction path).
// opts.muxedOnly (implies allowMuxed) skips 1-2 and forces the lowest
// muxed variant: the hls-muxed-audio rung runs after the pure-audio rung
// already tried the separate rendition, so re-trying it would waste the
// rung. Throws no_muxed_variant when the master has no muxed variant.
// opts: {language, minBitrateBps=0, allowMuxed=false, muxedOnly=false}
// Language match (prefix, e.g. "ja" ~ "ja-JP") beats bitrate when requested.
export function selectAudioRendition(master, opts = {}) {
  const {language = '', minBitrateBps = 0} = opts;
  const allowMuxed = Boolean(opts.allowMuxed || opts.muxedOnly);
  if (opts.muxedOnly) {
    const muxed = selectMuxedVariant(master);
    if (muxed) return muxed;
    throw new ExactHlsError('no_muxed_variant',
      'HLS master has no muxed audio+video variant to extract audio from.');
  }
  const langOk = (l) => !language || !l ||
    l.toLowerCase().startsWith(language.toLowerCase()) ||
    language.toLowerCase().startsWith(l.toLowerCase());

  const audioMedia = master.media.filter((r) => r.type === 'AUDIO' && r.uri);
  if (audioMedia.length) {
    const scored = audioMedia.map((r) => {
      const refs = master.variants.filter((v) => v.audioGroup === r.groupId);
      let bitrate = null, exact = false;
      for (const v of refs) {
        const bw = v.averageBandwidth ?? v.bandwidth;
        if (bw == null) continue;
        if (variantIsAudioOnly(v)) { bitrate = Math.min(bitrate ?? bw, bw); exact = true; }
        else if (!exact) bitrate = Math.min(bitrate ?? bw, bw); // upper bound
      }
      return {...r, kind: 'audio-rendition', bitrateBps: bitrate, bitrateExact: exact};
    });
    const pool = scored.filter((r) => langOk(r.language));
    const usable = (pool.length ? pool : scored)
      .filter((r) => r.bitrateBps == null || !r.bitrateExact || r.bitrateBps >= minBitrateBps);
    const ranked = (usable.length ? usable : scored).sort((a, b) =>
      (a.bitrateBps ?? Infinity) - (b.bitrateBps ?? Infinity) ||
      (b.isDefault - a.isDefault));
    return ranked[0];
  }

  const audioVariants = master.variants.filter((v) => v.uri && variantIsAudioOnly(v));
  if (audioVariants.length) {
    const v = [...audioVariants].sort((a, b) =>
      (a.averageBandwidth ?? a.bandwidth ?? Infinity) -
      (b.averageBandwidth ?? b.bandwidth ?? Infinity))[0];
    return {
      kind: 'audio-variant', uri: v.uri, groupId: v.audioGroup || '',
      name: '', language: '', channels: null, codecs: v.codecs.join(','),
      bitrateBps: v.averageBandwidth ?? v.bandwidth, bitrateExact: true,
    };
  }

  if (allowMuxed) {
    const muxed = selectMuxedVariant(master);
    if (muxed) return muxed;
  }

  throw new ExactHlsError('muxed_only',
    'HLS master has no separate audio rendition or audio-only variant; ' +
    'refusing muxed video on the pure-audio rung (the muxed-extraction ' +
    'rung handles it after every pure-audio source).');
}

// -------------------------------------------------------------------- media

export function parseMediaPlaylist(text, baseUrl) {
  assertPlaylist(text, baseUrl);
  const defines = {};
  const segments = [];
  let targetDuration = null, mediaSequence = 0, playlistType = null;
  let endList = false, version = null;
  let pending = null; // {duration, title, byteRange, discontinuity, programDateTime, gap}
  let currentKey = null; // {method, uri, iv:Uint8Array|null}
  let currentMap = null; // {uri, byteRange}
  let nextByteOffset = {}; // uri -> next implicit offset for EXT-X-BYTERANGE
  let startTimeSec = 0;

  const freshPending = () => ({
    duration: null, title: '', byteRange: null, discontinuity: false,
    programDateTime: null, gap: false,
  });
  pending = freshPending();

  for (const raw of splitLines(text)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#EXT-X-DEFINE:')) {
      const a = parseAttributeList(line.slice(14));
      if (a.NAME) defines[a.NAME] = a.VALUE ?? '';
      else if (a.QUERYPARAM) {
        try { defines[a.QUERYPARAM] = new URL(baseUrl).searchParams.get(a.QUERYPARAM) ?? ''; }
        catch { defines[a.QUERYPARAM] = ''; }
      }
      continue;
    }
    const sub = makeSubstituter(defines);

    if (line.startsWith('#EXT-X-TARGETDURATION:')) targetDuration = Number(line.slice(22));
    else if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) mediaSequence = Number(line.slice(22)) || 0;
    else if (line.startsWith('#EXT-X-PLAYLIST-TYPE:')) playlistType = line.slice(21).trim().toUpperCase();
    else if (line.startsWith('#EXT-X-VERSION:')) version = Number(line.slice(15));
    else if (line === '#EXT-X-ENDLIST') endList = true;
    else if (line === '#EXT-X-DISCONTINUITY') pending.discontinuity = true;
    else if (line === '#EXT-X-GAP') pending.gap = true;
    else if (line.startsWith('#EXT-X-PROGRAM-DATE-TIME:')) {
      pending.programDateTime = line.slice(25).trim();
    } else if (line.startsWith('#EXTINF:')) {
      const body = line.slice(8);
      const comma = body.indexOf(',');
      pending.duration = Number(comma === -1 ? body : body.slice(0, comma));
      pending.title = comma === -1 ? '' : body.slice(comma + 1);
    } else if (line.startsWith('#EXT-X-BYTERANGE:')) {
      pending.byteRange = parseByteRange(line.slice(17));
    } else if (line.startsWith('#EXT-X-KEY:')) {
      const a = parseAttributeList(sub(line.slice(11)));
      const method = (a.METHOD || 'NONE').toUpperCase();
      if (method === 'NONE') currentKey = null;
      else if (method === 'AES-128') {
        if (!a.URI) throw new ExactHlsError('bad_key', 'EXT-X-KEY AES-128 without URI');
        currentKey = {
          method,
          uri: resolveUrl(a.URI, baseUrl),
          iv: a.IV ? parseHexIv(a.IV) : null,
          keyFormat: a.KEYFORMAT || 'identity',
        };
        if (currentKey.keyFormat.toLowerCase() !== 'identity') {
          throw new ExactHlsError('drm_keyformat',
            `EXT-X-KEY KEYFORMAT=${currentKey.keyFormat} is DRM; refusing.`);
        }
      } else {
        // SAMPLE-AES, SAMPLE-AES-CTR, AES-256, ... = DRM / unsupported.
        throw new ExactHlsError('unsupported_encryption',
          `EXT-X-KEY METHOD=${method} is not plain AES-128 (DRM wall); refusing.`);
      }
    } else if (line.startsWith('#EXT-X-MAP:')) {
      const a = parseAttributeList(sub(line.slice(11)));
      if (!a.URI) throw new ExactHlsError('bad_map', 'EXT-X-MAP without URI');
      currentMap = {
        uri: resolveUrl(a.URI, baseUrl),
        byteRange: a.BYTERANGE ? parseByteRange(a.BYTERANGE) : null,
      };
    } else if (!line.startsWith('#')) {
      const uri = resolveUrl(sub(line), baseUrl);
      if (pending.duration == null || !Number.isFinite(pending.duration)) {
        throw new ExactHlsError('bad_playlist', `Segment without EXTINF duration: ${uri}`);
      }
      let byteRange = pending.byteRange;
      if (byteRange && byteRange.offset == null) {
        byteRange = {...byteRange, offset: nextByteOffset[uri] ?? 0};
      }
      if (byteRange) nextByteOffset[uri] = byteRange.offset + byteRange.length;
      segments.push({
        index: segments.length,
        sequence: mediaSequence + segments.length,
        uri,
        duration: pending.duration,
        startSec: startTimeSec,
        endSec: startTimeSec + pending.duration,
        byteRange,
        key: currentKey,
        map: currentMap,
        discontinuityBefore: pending.discontinuity,
        programDateTime: pending.programDateTime,
        gap: pending.gap,
        title: pending.title,
      });
      startTimeSec += pending.duration;
      pending = freshPending();
    }
    // EXT-X-PART / PRELOAD-HINT / SERVER-CONTROL (LL-HLS): ignored — VOD
    // segments are the unit of work; a parts-only live playlist has no
    // ENDLIST and is refused by the caller check.
  }

  return {
    segments, targetDuration, mediaSequence, playlistType, endList, version,
    durationSec: startTimeSec, url: baseUrl,
  };
}

function parseHexIv(value) {
  const hex = String(value).trim().replace(/^0x/i, '');
  if (!/^[0-9a-fA-F]+$/.test(hex) || hex.length > 32) {
    throw new ExactHlsError('bad_iv', `Invalid EXT-X-KEY IV: ${value}`);
  }
  const padded = hex.padStart(32, '0');
  const iv = new Uint8Array(16);
  for (let i = 0; i < 16; i++) iv[i] = parseInt(padded.slice(i * 2, i * 2 + 2), 16);
  return iv;
}

// Default IV: media sequence number as a 128-bit big-endian integer (RFC 8216 §5.2).
function sequenceIv(sequence) {
  const iv = new Uint8Array(16);
  let n = BigInt(sequence);
  for (let i = 15; i >= 0 && n > 0n; i--) { iv[i] = Number(n & 0xffn); n >>= 8n; }
  return iv;
}

// ------------------------------------------------------- container sniffing

// Scan up to maxScan bytes (after optional ID3 tag) for MPEG-TS 0x47 sync
// cadence across 188 / 192 (M2TS) / 204 byte packets — handles CDNs that
// prepend fake PNG/JPG/HTML/junk headers before TS packets inside segments.
export function findTsSync(b, maxScan = 131072) {
  if (!b || b.length < 188) return null;
  const id3 = id3v2Length(b, 0);
  const start = id3 > 0 && id3 < b.length ? id3 : 0;
  for (const [size, rel] of [[188, 0], [192, 4], [204, 0]]) {
    const off = start + rel;
    if (b.length >= off + size * 2 + 1 &&
        b[off] === 0x47 && b[off + size] === 0x47 &&
        (b.length < off + size * 3 || b[off + size * 2] === 0x47)) {
      return {packetSize: size, offset: off};
    }
  }
  const limit = Math.min(maxScan, b.length - 377);
  for (let i = start; i <= limit; i++) {
    if (b[i] !== 0x47) continue;
    for (const size of [188, 192, 204]) {
      if (i + size * 2 >= b.length) continue;
      if (b[i + size] === 0x47 && b[i + size * 2] === 0x47 &&
          (i + size * 3 >= b.length || b[i + size * 3] === 0x47)) {
        return {packetSize: size, offset: i};
      }
    }
  }
  if (b.length >= start + 188 && b[start] === 0x47) {
    return {packetSize: 188, offset: start};
  }
  return null;
}

// Returns {container, hasVideo, hasAudio} from init/first-segment bytes.
export function sniffContainer(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (b.length >= 8) {
    const boxType = String.fromCharCode(b[4], b[5], b[6], b[7]);
    if (boxType === 'ftyp') {
      return {container: 'fmp4', ...sniffMp4Handlers(b)};
    }
    if (boxType === 'styp' || boxType === 'moov') {
      const boxSize = b[0] * 2 ** 24 + b[1] * 2 ** 16 + b[2] * 2 ** 8 + b[3];
      if (boxSize >= 8 && boxSize <= b.length) {
        return {container: 'fmp4', ...sniffMp4Handlers(b)};
      }
    }
  }
  const tsSync = findTsSync(b);
  if (tsSync) {
    return {container: 'ts', ...sniffTsStreams(b, tsSync.offset, tsSync.packetSize)};
  }
  if (b.length >= 2 && b[0] === 0xff && (b[1] & 0xf6) === 0xf0) {
    return {container: 'aac-adts', hasVideo: false, hasAudio: true};
  }
  const id3Len = id3v2Length(b, 0); // ID3-prefixed ADTS is not MP3
  if (id3Len && parseAdtsHeader(b, id3Len)) {
    return {container: 'aac-adts', hasVideo: false, hasAudio: true};
  }
  if (b.length >= 3 && String.fromCharCode(...b.slice(0, 3)) === 'ID3' ||
      (b.length >= 2 && b[0] === 0xff && (b[1] & 0xe0) === 0xe0)) {
    return {container: 'mp3', hasVideo: false, hasAudio: true};
  }
  if (b.length >= 4 && String.fromCharCode(...b.slice(0, 4)) === 'OggS') {
    return {container: 'ogg', hasVideo: false, hasAudio: true};
  }
  return {container: 'unknown', hasVideo: false, hasAudio: false};
}

// Walk top-level boxes; inside moov>trak>mdia>hdlr read handler_type.
// Only the init segment carries moov, so media segments return neither.
function sniffMp4Handlers(b) {
  let hasVideo = false, hasAudio = false;
  const typeAt = (off) => String.fromCharCode(b[off], b[off + 1], b[off + 2], b[off + 3]);
  const sizeAt = (off) => (b[off] * 2 ** 24 + b[off + 1] * 2 ** 16 + b[off + 2] * 2 ** 8 + b[off + 3]);
  const walk = (start, end, depth) => {
    let off = start;
    while (off + 8 <= end && depth < 6) {
      let size = sizeAt(off);
      const type = typeAt(off + 4);
      let header = 8;
      if (size === 1 && off + 16 <= end) { // 64-bit largesize
        size = Number(new DataView(b.buffer, b.byteOffset + off + 8, 8).getBigUint64(0));
        header = 16;
      } else if (size === 0) size = end - off;
      if (size < header || off + size > end + 8) break;
      if (type === 'hdlr' && off + header + 12 <= end) {
        const handler = typeAt(off + header + 8); // version/flags + pre_defined
        if (handler === 'vide') hasVideo = true;
        if (handler === 'soun') hasAudio = true;
      }
      if (['moov', 'trak', 'mdia'].includes(type)) {
        walk(off + header, Math.min(off + size, end), depth + 1);
      }
      off += size;
    }
  };
  walk(0, b.length, 0);
  return {hasVideo, hasAudio};
}

const TS_VIDEO_TYPES = new Set([0x01, 0x02, 0x10, 0x1b, 0x24, 0x42, 0xd1, 0xea]);
const TS_AUDIO_TYPES = new Set([0x03, 0x04, 0x0f, 0x11, 0x81, 0x87, 0x06]);

function sniffTsStreams(b, startOffset = 0, packetSize = 188) {
  let hasVideo = false, hasAudio = false, pmtPid = null;
  const packets = Math.min(Math.floor((b.length - startOffset) / packetSize), 200);
  for (let p = 0; p < packets; p++) {
    const off = startOffset + p * packetSize;
    if (b[off] !== 0x47) break;
    const pusi = (b[off + 1] & 0x40) !== 0;
    const pid = ((b[off + 1] & 0x1f) << 8) | b[off + 2];
    const adaptation = (b[off + 3] >> 4) & 0x3;
    if (!(adaptation & 0x1) || !pusi) continue;
    let payload = off + 4;
    if (adaptation & 0x2) payload += 1 + b[off + 4];
    if (payload >= off + 188) continue;
    payload += 1 + b[payload]; // pointer_field
    if (payload + 8 > off + 188) continue;
    const tableId = b[payload];
    const sectionLength = ((b[payload + 1] & 0x0f) << 8) | b[payload + 2];
    const sectionEnd = Math.min(payload + 3 + sectionLength - 4, off + 188);
    if (pid === 0 && tableId === 0x00) { // PAT
      for (let q = payload + 8; q + 4 <= sectionEnd; q += 4) {
        const program = (b[q] << 8) | b[q + 1];
        if (program !== 0) pmtPid = ((b[q + 2] & 0x1f) << 8) | b[q + 3];
      }
    } else if (pid === pmtPid && tableId === 0x02) { // PMT
      if (payload + 12 > sectionEnd) continue;
      const programInfoLength = ((b[payload + 10] & 0x0f) << 8) | b[payload + 11];
      let q = payload + 12 + programInfoLength;
      while (q + 5 <= sectionEnd) {
        const streamType = b[q];
        const esInfoLength = ((b[q + 3] & 0x0f) << 8) | b[q + 4];
        if (TS_VIDEO_TYPES.has(streamType)) hasVideo = true;
        if (TS_AUDIO_TYPES.has(streamType)) hasAudio = true;
        q += 5 + esInfoLength;
      }
      if (hasVideo || hasAudio) break;
    }
  }
  return {hasVideo, hasAudio};
}

// ------------------------------------------------- TS/ADTS transmux (audio)
//
// Groq Whisper accepts flac/mp3/mp4/mpeg/mpga/m4a/ogg/wav/webm only
// (console.groq.com/docs/speech-to-text) — neither MPEG-TS (.ts) nor raw
// ADTS (.aac) is on that list, so extraction alone is not uploadable. This
// section demuxes the audio PES out of TS segments and re-wraps the
// *undecoded* frames losslessly: AAC (ADTS or LATM) -> M4A (mp4a+esds,
// moov before mdat), MPEG audio -> raw MP3 frames. No decode/resample.
// opts.output:'adts' returns bare ADTS instead (whisperReady:false).
//
// Supported TS audio stream types: 0x0F AAC-ADTS, 0x11 AAC-LATM/LOAS,
// 0x03/0x04 MPEG audio (MP1/MP2/MP3 frames -> .mp3), 0x06 private only
// when a descriptor identifies AAC (0x7C). AC-3/E-AC-3 (0x81/0x87, or
// 0x06+registration/descriptor) and Opus-in-TS are recognised but refused
// with unsupported_ts_audio_codec — Groq takes neither and re-encoding
// them would need a decoder this module deliberately does not ship.
// Scrambled (CAS) audio PIDs are refused, never descrambled.

const AAC_SAMPLE_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000,
  22050, 16000, 12000, 11025, 8000, 7350];
const AAC_CHANNELS = [null, 1, 2, 3, 4, 5, 6, 8]; // config 7 = 7.1

function concatBytes(parts) {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}

function asBytes(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (Array.isArray(input)) {
    const parts = input.map((p) => asBytes(p)).filter((p) => p.length);
    return parts.length === 1 ? parts[0] : concatBytes(parts);
  }
  throw new ExactHlsError('bad_input', 'Expected Uint8Array/ArrayBuffer/array of segment buffers');
}

class BitReader {
  constructor(bytes) { this.b = bytes; this.pos = 0; } // pos in bits
  get remainingBits() { return this.b.length * 8 - this.pos; }
  read(n) {
    if (n > this.remainingBits) throw new RangeError('bitreader_eof');
    let v = 0;
    for (let i = 0; i < n; i++) {
      v = (v << 1) | ((this.b[this.pos >> 3] >> (7 - (this.pos & 7))) & 1);
      this.pos++;
    }
    return v;
  }
  align() { this.pos = Math.ceil(this.pos / 8) * 8; }
  // LATM payload is bit-packed, NOT byte-aligned (verified against
  // ffmpeg LATM: header+length end mid-byte and the AAC frame follows
  // immediately). Copy n bytes starting at the current bit position.
  readBytes(n) {
    if (n * 8 > this.remainingBits) throw new RangeError('bitreader_eof');
    const bytePos = this.pos >> 3;
    const shift = this.pos & 7;
    this.pos += n * 8;
    if (shift === 0) return this.b.subarray(bytePos, bytePos + n);
    const out = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      out[i] = ((this.b[bytePos + i] << shift) |
        (this.b[bytePos + i + 1] >> (8 - shift))) & 255;
    }
    return out;
  }
}

class BitWriter {
  constructor() { this.bytes = []; this.acc = 0; this.nbits = 0; }
  write(value, n) {
    for (let i = n - 1; i >= 0; i--) {
      this.acc = (this.acc << 1) | ((value >> i) & 1);
      if (++this.nbits === 8) { this.bytes.push(this.acc); this.acc = 0; this.nbits = 0; }
    }
  }
  finish() {
    if (this.nbits) this.bytes.push(this.acc << (8 - this.nbits));
    return new Uint8Array(this.bytes);
  }
}

// AudioSpecificConfig (ISO 14496-3). Only object types that can be wrapped
// faithfully in mp4a/esds are accepted: AAC Main/LC/SSR/LTP (1-4), HE-AAC
// SBR (5) and HE-AAC v2 PS (29) wrapping one of those.
function parseAudioSpecificConfig(br) {
  let aot = br.read(5);
  if (aot === 31) aot = 32 + br.read(6);
  const sfIndex = br.read(4);
  const freq = sfIndex === 15 ? br.read(24) : AAC_SAMPLE_RATES[sfIndex];
  if (!freq) throw new ExactHlsError('unsupported_aac_config',
    `AAC samplingFrequencyIndex ${sfIndex} is reserved`);
  const chan = br.read(4);
  const config = {
    audioObjectType: aot, samplingFrequencyIndex: sfIndex,
    samplingFrequency: freq, channelConfiguration: chan,
    channels: AAC_CHANNELS[chan] ?? null,
    sbrPresent: false, psPresent: false,
    extensionSamplingFrequency: null, extensionSamplingFrequencyIndex: null,
    extensionAudioObjectType: null,
    gaFrameLengthFlag: 0, dependsOnCoreCoder: 0, coreCoderDelay: 0,
  };
  let coreAot = aot;
  if (aot === 5 || aot === 29) {
    config.sbrPresent = true;
    config.psPresent = aot === 29;
    const extIndex = br.read(4);
    config.extensionSamplingFrequencyIndex = extIndex;
    config.extensionSamplingFrequency =
      extIndex === 15 ? br.read(24) : AAC_SAMPLE_RATES[extIndex];
    if (!config.extensionSamplingFrequency) {
      throw new ExactHlsError('unsupported_aac_config', 'AAC SBR extension rate is reserved');
    }
    coreAot = br.read(5);
    if (coreAot === 31) coreAot = 32 + br.read(6);
    config.extensionAudioObjectType = coreAot;
  }
  if (![1, 2, 3, 4].includes(coreAot)) {
    throw new ExactHlsError('unsupported_aac_object_type',
      `AAC audioObjectType ${aot} (core ${coreAot}) cannot be wrapped for Whisper`);
  }
  config.gaFrameLengthFlag = br.read(1);
  config.dependsOnCoreCoder = br.read(1);
  if (config.dependsOnCoreCoder) config.coreCoderDelay = br.read(14);
  if (br.read(1)) { // GASpecificConfig extensionFlag
    throw new ExactHlsError('unsupported_aac_config',
      'AAC GASpecificConfig extensionFlag=1 is not supported');
  }
  return config;
}

export function parseAudioSpecificConfigBytes(bytes) {
  return parseAudioSpecificConfig(new BitReader(asBytes(bytes)));
}

function buildAudioSpecificConfig(config) {
  const w = new BitWriter();
  const writeAot = (aot) => {
    if (aot >= 32) { w.write(31, 5); w.write(aot - 32, 6); } else w.write(aot, 5);
  };
  const writeRate = (index, freq) => {
    if (index === 15) { w.write(15, 4); w.write(freq, 24); } else w.write(index, 4);
  };
  writeAot(config.audioObjectType);
  writeRate(config.samplingFrequencyIndex, config.samplingFrequency);
  w.write(config.channelConfiguration || 2, 4);
  if (config.sbrPresent) {
    writeRate(config.extensionSamplingFrequencyIndex,
      config.extensionSamplingFrequency);
    writeAot(config.extensionAudioObjectType ?? 2);
  }
  w.write(config.gaFrameLengthFlag ? 1 : 0, 1);
  w.write(config.dependsOnCoreCoder ? 1 : 0, 1);
  if (config.dependsOnCoreCoder) w.write(config.coreCoderDelay || 0, 14);
  w.write(0, 1); // extensionFlag
  return w.finish();
}

function aacConfigSignature(c) {
  return [c.audioObjectType, c.samplingFrequency, c.channelConfiguration,
    c.extensionSamplingFrequency || 0, c.gaFrameLengthFlag ? 960 : 1024].join('/');
}

// Samples per AAC frame at the *output* rate (SBR doubles the core rate).
function aacFrameSamples(config) {
  const core = config.gaFrameLengthFlag ? 960 : 1024;
  if (!config.sbrPresent) return core;
  const ratio = Math.max(1, Math.round(
    config.extensionSamplingFrequency / config.samplingFrequency));
  return core * ratio;
}

function aacOutputRate(config) {
  return config.extensionSamplingFrequency || config.samplingFrequency;
}

// Majority-config selection: ad insertion / discontinuities can change the
// AAC config mid-chunk, but one M4A carries one ASC. Keep the config with
// the most audio, drop (and count) the rest rather than corrupting output.
function pickMajorityConfig(frames) {
  const groups = new Map();
  for (const f of frames) {
    const sig = aacConfigSignature(f.config);
    const g = groups.get(sig) || {config: f.config, frames: [], samples: 0};
    g.frames.push(f);
    g.samples += f.samples;
    groups.set(sig, g);
  }
  let best = null;
  for (const g of groups.values()) if (!best || g.samples > best.samples) best = g;
  return {
    config: best.config,
    frames: best.frames,
    droppedConfigFrames: frames.length - best.frames.length,
  };
}

// ---------------------------------------------------------------- M4A muxer

const u8 = (...v) => new Uint8Array(v);
const u16 = (v) => new Uint8Array([(v >> 8) & 255, v & 255]);
const u32 = (v) => new Uint8Array(
  [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255]);
const ascii = (s) => new Uint8Array([...s].map((c) => c.charCodeAt(0)));

function mp4Box(type, ...parts) {
  const body = concatBytes(parts);
  return concatBytes([u32(body.length + 8), ascii(type), body]);
}
const fullBox = (type, version, flags, ...parts) => mp4Box(type,
  u8(version, (flags >> 16) & 255, (flags >> 8) & 255, flags & 255), ...parts);

function mp4Descriptor(tag, payload) {
  const lenBytes = [];
  let len = payload.length;
  const groups = [len & 0x7f];
  len >>= 7;
  while (len) { groups.unshift((len & 0x7f) | 0x80); len >>= 7; }
  lenBytes.push(...groups);
  return concatBytes([u8(tag, ...lenBytes), payload]);
}

// Wrap raw AAC frames (no ADTS headers) in a faststart M4A: ftyp, moov,
// mdat, one chunk. Encoder priming (~1 frame) is not trimmed via an edit
// list; Whisper timestamps shift by at most ~21ms at 48kHz, far inside
// the 5s chunk overlap. Implicit SBR (LC-signalled HE-AAC) stays LC in
// the ASC — decoders may or may not engage SBR, core audio is intelligible.
export function buildM4aFromAacFrames(frames, config) {
  if (!frames.length) {
    throw new ExactHlsError('no_audio_frames', 'No AAC frames to wrap in M4A');
  }
  const rate = aacOutputRate(config);
  const channels = config.channels || 2; // channelConfiguration 0 (PCE): assume stereo
  const deltas = frames.map((f) => f.samples);
  const totalSamples = deltas.reduce((a, b) => a + b, 0);
  const durationSec = totalSamples / rate;
  const totalBytes = frames.reduce((a, f) => a + f.data.length, 0);
  const maxFrame = Math.max(...frames.map((f) => f.data.length));
  const avgBitrate = durationSec > 0 ? Math.round(totalBytes * 8 / durationSec) : 0;
  const durationMs = Math.round(durationSec * 1000);
  const asc = buildAudioSpecificConfig(config);

  const matrix = concatBytes([u32(0x00010000), u32(0), u32(0), u32(0),
    u32(0x00010000), u32(0), u32(0), u32(0), u32(0x40000000)]);
  const mvhd = fullBox('mvhd', 0, 0, u32(0), u32(0), u32(1000), u32(durationMs),
    u32(0x00010000), u16(0x0100), u16(0), u32(0), u32(0), matrix,
    new Uint8Array(24), u32(2));
  const tkhd = fullBox('tkhd', 0, 7, u32(0), u32(0), u32(1), u32(0),
    u32(durationMs), u32(0), u32(0), u16(0), u16(0), u16(0x0100), u16(0),
    matrix, u32(0), u32(0));
  const mdhd = fullBox('mdhd', 0, 0, u32(0), u32(0), u32(rate),
    u32(totalSamples), u16(0x55c4), u16(0)); // language 'und'
  const hdlr = fullBox('hdlr', 0, 0, u32(0), ascii('soun'),
    u32(0), u32(0), u32(0), ascii('SoundHandler\0'));
  const smhd = fullBox('smhd', 0, 0, u16(0), u16(0));
  const dinf = mp4Box('dinf', fullBox('dref', 0, 0, u32(1),
    fullBox('url ', 0, 1)));
  const esds = fullBox('esds', 0, 0, mp4Descriptor(0x03, concatBytes([
    u16(1), u8(0),
    mp4Descriptor(0x04, concatBytes([
      u8(0x40, 0x15), // AAC, audio stream
      u8((maxFrame >> 16) & 255, (maxFrame >> 8) & 255, maxFrame & 255),
      u32(avgBitrate), u32(avgBitrate),
      mp4Descriptor(0x05, asc),
    ])),
    mp4Descriptor(0x06, u8(0x02)),
  ])));
  const mp4a = mp4Box('mp4a',
    new Uint8Array(6), u16(1), // reserved + data_reference_index
    u16(0), u16(0), u32(0), // version, revision, vendor
    u16(channels), u16(16), u16(0), u16(0),
    u32((rate << 16) >>> 0), esds);
  const stsd = fullBox('stsd', 0, 0, u32(1), mp4a);
  const sttsEntries = [];
  for (const d of deltas) {
    const last = sttsEntries[sttsEntries.length - 1];
    if (last && last.delta === d) last.count++;
    else sttsEntries.push({count: 1, delta: d});
  }
  const stts = fullBox('stts', 0, 0, u32(sttsEntries.length),
    ...sttsEntries.flatMap((e) => [u32(e.count), u32(e.delta)]));
  const stsc = fullBox('stsc', 0, 0, u32(1), u32(1), u32(frames.length), u32(1));
  const stsz = fullBox('stsz', 0, 0, u32(0), u32(frames.length),
    ...frames.map((f) => u32(f.data.length)));
  const makeMoov = (chunkOffset) => mp4Box('moov', mvhd, mp4Box('trak', tkhd,
    mp4Box('mdia', mdhd, hdlr, mp4Box('minf', smhd, dinf,
      mp4Box('stbl', stsd, stts, stsc, stsz,
        fullBox('stco', 0, 0, u32(1), u32(chunkOffset)))))));
  const ftyp = mp4Box('ftyp', ascii('M4A '), u32(0),
    ascii('M4A '), ascii('mp42'), ascii('isom'));
  // stco value does not change moov size, so measure once, then rebuild.
  const moovSize = makeMoov(0).length;
  const moov = makeMoov(ftyp.length + moovSize + 8);
  const mdat = mp4Box('mdat', ...frames.map((f) => f.data));
  return concatBytes([ftyp, moov, mdat]);
}

// Synthesise bare ADTS around raw AAC frames (opts.output:'adts' and the
// extractTsAudioToAdts export). Explicit SBR/PS cannot be signalled in
// ADTS; it is written as AAC-LC at the core rate (implicit SBR).
export function buildAdtsFromAacFrames(frames, config) {
  const profile = Math.min(3, Math.max(0,
    (config.sbrPresent ? 2 : config.audioObjectType) - 1));
  const sfIndex = config.samplingFrequencyIndex;
  const chan = config.channelConfiguration;
  const parts = [];
  let dropped = 0;
  for (const f of frames) {
    const frameLength = 7 + f.data.length;
    if (frameLength > 0x1fff || sfIndex > 12) { dropped++; continue; }
    const h = new Uint8Array(7);
    h[0] = 0xff;
    h[1] = 0xf1; // sync, MPEG-4, layer 0, protection_absent
    h[2] = (profile << 6) | (sfIndex << 2) | ((chan >> 2) & 1);
    h[3] = ((chan & 3) << 6) | ((frameLength >> 11) & 3);
    h[4] = (frameLength >> 3) & 255;
    h[5] = ((frameLength & 7) << 5) | 0x1f; // fullness 0x7FF (VBR) high bits
    h[6] = 0xfc; // fullness low bits + num_raw_data_blocks 0
    parts.push(h, f.data);
  }
  return {bytes: concatBytes(parts), droppedFrames: dropped};
}

// ------------------------------------------------------------- ADTS parsing

function parseAdtsHeader(b, i) {
  if (i + 7 > b.length || b[i] !== 0xff || (b[i + 1] & 0xf6) !== 0xf0) return null;
  const protectionAbsent = b[i + 1] & 1;
  const profile = (b[i + 2] >> 6) & 3;
  const sfIndex = (b[i + 2] >> 2) & 0x0f;
  const channel = ((b[i + 2] & 1) << 2) | ((b[i + 3] >> 6) & 3);
  const frameLength = ((b[i + 3] & 3) << 11) | (b[i + 4] << 3) | ((b[i + 5] >> 5) & 7);
  const numRaw = b[i + 6] & 3;
  const headerLength = protectionAbsent ? 7 : 9; // +2 CRC bytes when present
  if (sfIndex > 12 || frameLength <= headerLength) return null;
  return {profile, sfIndex, channel, frameLength, numRaw, headerLength,
    protectionAbsent: Boolean(protectionAbsent)};
}

function id3v2Length(b, i) {
  if (i + 10 > b.length || b[i] !== 0x49 || b[i + 1] !== 0x44 || b[i + 2] !== 0x33) {
    return 0;
  }
  const size = ((b[i + 6] & 0x7f) << 21) | ((b[i + 7] & 0x7f) << 14) |
    ((b[i + 8] & 0x7f) << 7) | (b[i + 9] & 0x7f);
  return 10 + size + ((b[i + 5] & 0x10) ? 10 : 0);
}

// Parse a concatenated ADTS stream (PES payloads joined, so frames split
// across PES/segment boundaries reassemble). Strict pass first: a frame
// must be followed by another sync / padding / end, which rejects false
// syncs inside garbage; lenient retry only if strict found nothing.
export function parseAdtsFrames(bytes) {
  const b = asBytes(bytes);
  const scan = (strict) => {
    const frames = [];
    let droppedBytes = 0, truncatedBytes = 0, crcDropped = 0;
    let i = 0;
    while (i < b.length) {
      const id3 = id3v2Length(b, i);
      if (id3 && i + id3 <= b.length) { droppedBytes += id3; i += id3; continue; }
      const h = parseAdtsHeader(b, i);
      if (!h) { i++; droppedBytes++; continue; }
      const end = i + h.frameLength;
      if (end > b.length) { truncatedBytes = b.length - i; break; }
      if (strict && end < b.length) {
        const restIsPadding = b.subarray(end).every((x) => x === 0xff || x === 0x00);
        if (!parseAdtsHeader(b, end) && !id3v2Length(b, end) && !restIsPadding &&
            !(end + 1 === b.length && b[end] === 0xff)) {
          i++; droppedBytes++; continue;
        }
      }
      if (!h.protectionAbsent && h.numRaw > 0) {
        crcDropped++; // CRCs interleaved between raw blocks: cannot strip safely
      } else {
        frames.push({
          data: b.subarray(i + h.headerLength, end),
          samples: 1024 * (h.numRaw + 1),
          config: {
            audioObjectType: h.profile + 1,
            samplingFrequencyIndex: h.sfIndex,
            samplingFrequency: AAC_SAMPLE_RATES[h.sfIndex],
            channelConfiguration: h.channel,
            channels: AAC_CHANNELS[h.channel] ?? null,
            sbrPresent: false, psPresent: false,
            extensionSamplingFrequency: null,
            extensionSamplingFrequencyIndex: null,
            extensionAudioObjectType: null,
            gaFrameLengthFlag: 0, dependsOnCoreCoder: 0, coreCoderDelay: 0,
          },
        });
      }
      i = end;
    }
    return {frames, droppedBytes, truncatedBytes, crcDropped};
  };
  let result = scan(true);
  if (!result.frames.length) result = scan(false);
  if (!result.frames.length) {
    return {frames: [], config: null, droppedConfigFrames: 0, ...result};
  }
  const picked = pickMajorityConfig(result.frames);
  return {...result, ...picked};
}

// -------------------------------------------------------------- MP3 parsing

const MP3_BITRATES = {
  // [versionGroup][layer-1] kbps for bitrate index 1..14
  v1: [[32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448],
       [32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384],
       [32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320]],
  v2: [[32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256],
       [8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
       [8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160]],
};
const MP3_SAMPLE_RATES = {1: [44100, 48000, 32000], 2: [22050, 24000, 16000],
  2.5: [11025, 12000, 8000]};

function parseMp3Header(b, i) {
  if (i + 4 > b.length || b[i] !== 0xff || (b[i + 1] & 0xe0) !== 0xe0) return null;
  const versionBits = (b[i + 1] >> 3) & 3;
  const layerBits = (b[i + 1] >> 1) & 3;
  if (versionBits === 1 || layerBits === 0) return null;
  const version = versionBits === 3 ? 1 : versionBits === 2 ? 2 : 2.5;
  const layer = 4 - layerBits; // 1, 2 or 3
  const bitrateIndex = (b[i + 2] >> 4) & 0x0f;
  const srIndex = (b[i + 2] >> 2) & 3;
  const padding = (b[i + 2] >> 1) & 1;
  if (bitrateIndex === 0 || bitrateIndex === 15 || srIndex === 3) return null;
  const bitrate = MP3_BITRATES[version === 1 ? 'v1' : 'v2'][layer - 1][bitrateIndex - 1] * 1000;
  const sampleRate = MP3_SAMPLE_RATES[version][srIndex];
  let frameLength, samples;
  if (layer === 1) {
    frameLength = (Math.floor(12 * bitrate / sampleRate) + padding) * 4;
    samples = 384;
  } else if (layer === 2) {
    frameLength = Math.floor(144 * bitrate / sampleRate) + padding;
    samples = 1152;
  } else {
    frameLength = Math.floor((version === 1 ? 144 : 72) * bitrate / sampleRate) + padding;
    samples = version === 1 ? 1152 : 576;
  }
  if (frameLength < 4) return null;
  const channelMode = (b[i + 3] >> 6) & 3;
  return {version, layer, bitrate, sampleRate, frameLength, samples,
    channels: channelMode === 3 ? 1 : 2};
}

// MPEG audio frames (MP1/MP2/MP3) concatenated verbatim: the .mp3
// extension is Groq-accepted and ffmpeg sniffs the real layer. VBR and
// sample-rate changes are kept (decoders handle both in a raw stream).
export function parseMp3Frames(bytes) {
  const b = asBytes(bytes);
  const scan = (strict) => {
    const frames = [];
    let droppedBytes = 0, truncatedBytes = 0;
    let i = 0;
    while (i < b.length) {
      const id3 = id3v2Length(b, i);
      if (id3 && i + id3 <= b.length) { droppedBytes += id3; i += id3; continue; }
      const h = parseMp3Header(b, i);
      if (!h) { i++; droppedBytes++; continue; }
      const end = i + h.frameLength;
      if (end > b.length) { truncatedBytes = b.length - i; break; }
      if (strict && end < b.length && !parseMp3Header(b, end) &&
          !id3v2Length(b, end) &&
          !b.subarray(end).every((x) => x === 0xff || x === 0x00)) {
        i++; droppedBytes++; continue;
      }
      frames.push({...h, data: b.subarray(i, end)});
      i = end;
    }
    return {frames, droppedBytes, truncatedBytes};
  };
  let result = scan(true);
  if (!result.frames.length) result = scan(false);
  const {frames} = result;
  return {
    ...result,
    bytes: concatBytes(frames.map((f) => f.data)),
    durationSec: frames.reduce((a, f) => a + f.samples / f.sampleRate, 0),
    sampleRate: frames[0]?.sampleRate ?? null,
    channels: frames[0]?.channels ?? null,
    layer: frames[0]?.layer ?? null,
  };
}

// Parse Opus-in-MPEG-TS Access Units (ETSI TS 103 491 opus_control_header
// 0x7F E0 + variable payload length + optional trims/ext -> raw Opus packet).
export function parseOpusTsFrames(bytes) {
  const b = asBytes(bytes);
  const packets = [];
  let pos = 0;
  let durationSec = 0;
  while (pos < b.length) {
    if (b[pos] !== 0x7f || pos + 2 >= b.length || (b[pos + 1] & 0xe0) !== 0xe0) {
      // Bare TOC or lost framing: search next control header sync.
      let found = -1;
      for (let j = pos + 1; j + 2 < b.length; j++) {
        if (b[j] === 0x7f && (b[j + 1] & 0xe0) === 0xe0) { found = j; break; }
      }
      if (found === -1) break;
      pos = found;
    }
    const flags = b[pos + 1];
    const startTrimFlag = (flags & 0x10) !== 0;
    const endTrimFlag = (flags & 0x08) !== 0;
    const extFlag = (flags & 0x04) !== 0;
    let p = pos + 2;
    let payloadLen = 0;
    while (p < b.length) {
      const v = b[p++];
      payloadLen += v;
      if (v < 0xff) break;
    }
    if (startTrimFlag) p += 2;
    if (endTrimFlag) p += 2;
    if (extFlag && p < b.length) {
      const extLen = b[p++];
      p += extLen;
    }
    if (p + payloadLen > b.length || payloadLen === 0) break;
    const packet = b.subarray(p, p + payloadLen);
    packets.push(packet);
    // Opus TOC byte bits 3..7 encode frame duration & count; 20ms is typical.
    const frameCount = (packet[0] & 0x03) === 0 ? 1 : (packet[0] & 0x03) === 3 ? (packet[1] & 0x3f) : 2;
    const cfg = packet[0] >> 3;
    const msPerFrame = cfg < 12 ? [10, 20, 40, 60][cfg & 3]
      : cfg < 16 ? (cfg & 1 ? 20 : 10)
      : [2.5, 5, 10, 20][cfg & 3];
    durationSec += (frameCount * msPerFrame) / 1000;
    pos = p + payloadLen;
  }
  return {packets, durationSec};
}

// ------------------------------------------------------------- LATM parsing

// StreamMuxConfig, single program/layer, audioMuxVersion 0 only (the
// version-1 taraBuffer form and CELP/HVXC frameLengthTypes are refused).
function parseStreamMuxConfig(br) {
  if (br.read(1)) {
    throw new ExactHlsError('unsupported_latm',
      'LATM audioMuxVersion=1 (taraBuffer) is not supported');
  }
  const allStreamsSameTimeFraming = Boolean(br.read(1));
  const numSubFrames = br.read(6) + 1;
  const numProgram = br.read(4) + 1;
  if (numProgram !== 1) {
    throw new ExactHlsError('unsupported_latm',
      `LATM numProgram=${numProgram} is not supported`);
  }
  const numLayer = br.read(3) + 1;
  if (numLayer !== 1) {
    throw new ExactHlsError('unsupported_latm',
      `LATM numLayer=${numLayer} is not supported`);
  }
  const config = parseAudioSpecificConfig(br);
  const frameLengthType = br.read(3);
  let fixedFrameLength = null;
  if (frameLengthType === 0) br.read(8); // latmBufferFullness
  else if (frameLengthType === 1) fixedFrameLength = br.read(9);
  else {
    throw new ExactHlsError('unsupported_latm',
      `LATM frameLengthType=${frameLengthType} (CELP/HVXC) is not AAC`);
  }
  if (br.read(1)) { // otherDataPresent
    let esc;
    do { esc = br.read(1); br.read(8); } while (esc);
  }
  if (br.read(1)) br.read(8); // crcCheckPresent -> crc
  return {config, allStreamsSameTimeFraming, numSubFrames,
    frameLengthType, fixedFrameLength};
}

function parseAudioMuxElement(br, state) {
  const useSameStreamMux = br.read(1);
  if (!useSameStreamMux) state.muxConfig = parseStreamMuxConfig(br);
  const mc = state.muxConfig;
  if (!mc) {
    throw new ExactHlsError('unsupported_latm',
      'LATM frame uses same-stream-mux before any StreamMuxConfig');
  }
  const readLength = () => {
    if (mc.frameLengthType === 1) return mc.fixedFrameLength;
    let tmp = br.read(8);
    let len = tmp;
    while (tmp === 255) { tmp = br.read(8); len += tmp; }
    return len;
  };
  const lengths = [];
  const payloads = [];
  if (mc.allStreamsSameTimeFraming) {
    for (let s = 0; s < mc.numSubFrames; s++) lengths.push(readLength());
    for (const len of lengths) payloads.push(br.readBytes(len));
  } else {
    for (let s = 0; s < mc.numSubFrames; s++) {
      payloads.push(br.readBytes(readLength()));
    }
  }
  return payloads.filter((p) => p.length).map((data) => ({
    data, config: mc.config, samples: aacFrameSamples(mc.config),
  }));
}

// AAC-LATM, LOAS-framed (HLS stream type 0x11) or raw AudioMuxElement
// sequence. LOAS resyncs on the 0x2B7 syncword after a corrupt frame.
export function parseLatmFrames(bytes) {
  const b = asBytes(bytes);
  const frames = [];
  let droppedBytes = 0, truncatedBytes = 0, corruptFrames = 0;
  const state = {muxConfig: null};
  const isLoasSync = (i) => i + 3 <= b.length && b[i] === 0x56 &&
    (b[i + 1] & 0xe0) === 0xe0;
  let firstSync = -1;
  for (let i = 0; i + 3 <= b.length; i++) {
    if (isLoasSync(i)) {
      const len = ((b[i + 1] & 0x1f) << 8) | b[i + 2];
      if (len > 0 && i + 3 + len <= b.length) { firstSync = i; break; }
    }
  }
  if (firstSync !== -1) {
    let i = firstSync;
    droppedBytes = firstSync;
    while (i < b.length) {
      if (!isLoasSync(i)) { i++; droppedBytes++; continue; }
      const len = ((b[i + 1] & 0x1f) << 8) | b[i + 2];
      const end = i + 3 + len;
      if (end > b.length) { truncatedBytes = b.length - i; break; }
      try {
        const br = new BitReader(b.subarray(i + 3, end));
        frames.push(...parseAudioMuxElement(br, state));
      } catch (err) {
        if (err instanceof ExactHlsError && !state.muxConfig) throw err;
        corruptFrames++;
      }
      i = end;
    }
  } else {
    // Raw AudioMuxElement stream: no syncword to resync on, parse in order.
    const br = new BitReader(b);
    while (br.remainingBits >= 8) {
      try {
        frames.push(...parseAudioMuxElement(br, state));
        br.align();
      } catch (err) {
        if (!frames.length) throw err;
        corruptFrames++;
        break;
      }
    }
  }
  if (!frames.length) {
    return {frames: [], config: null, droppedConfigFrames: 0,
      droppedBytes, truncatedBytes, corruptFrames};
  }
  const picked = pickMajorityConfig(frames);
  return {droppedBytes, truncatedBytes, corruptFrames, ...picked};
}

// --------------------------------------------------------------- TS demuxer

const TS_STREAM_KINDS = new Map([
  [0x0f, 'aac-adts'], [0x11, 'aac-latm'],
  [0x03, 'mp3'], [0x04, 'mp3'],
  [0x81, 'ac3'], [0x87, 'eac3'],
]);

function classifyTsStream(streamType, descriptors) {
  if (TS_VIDEO_TYPES.has(streamType)) return 'video';
  if (TS_STREAM_KINDS.has(streamType)) return TS_STREAM_KINDS.get(streamType);
  if (streamType === 0x06) { // private: only descriptor-identified audio counts
    let registration = '';
    for (const d of descriptors) {
      if (d.tag === 0x05 && d.data.length >= 4) {
        registration = String.fromCharCode(...d.data.subarray(0, 4));
      }
      if (d.tag === 0x6a) return 'ac3';
      if (d.tag === 0x7a) return 'eac3';
      if (d.tag === 0x7c) return 'aac-unknown'; // DVB AAC descriptor
      if (d.tag === 0x59 || d.tag === 0x56) return 'data'; // subtitles/teletext
    }
    if (registration === 'AC-3') return 'ac3';
    if (registration === 'EAC3') return 'eac3';
    if (registration === 'Opus') return 'opus';
    if (registration.startsWith('AAC')) return 'aac-unknown';
    return 'private-unknown';
  }
  if (streamType === 0x86 || streamType === 0x15) return 'data'; // SCTE-35/metadata
  return 'unknown';
}

function parseDescriptors(b, start, end) {
  const out = [];
  let i = start;
  while (i + 2 <= end) {
    const tag = b[i], len = b[i + 1];
    if (i + 2 + len > end) break;
    out.push({tag, data: b.subarray(i + 2, i + 2 + len)});
    i += 2 + len;
  }
  return out;
}

// Demux concatenated TS segment bytes. PES payloads are collected for
// every PID not yet known to be video (PMT usually precedes PES, but a
// chunk may start mid-stream); once a PID is identified as video its
// buffered payload is dropped and no more is kept — video bytes are
// never retained, let alone uploaded.
export function demuxTsAudio(bytes, opts = {}) {
  const segList = Array.isArray(bytes)
    ? bytes.flat(Infinity).map((item) => asBytes(item)).filter((item) => item.length)
    : [asBytes(bytes)];
  let firstSync = null;
  for (const seg of segList) {
    firstSync = findTsSync(seg);
    if (firstSync) break;
  }
  if (!firstSync) {
    throw new ExactHlsError('not_ts', 'No MPEG-TS sync pattern (188/192/204-byte packets)');
  }
  const packetSize = firstSync.packetSize;

  const pmtPids = new Set();
  const streams = new Map(); // pid -> stream record
  const sectionBuffers = new Map(); // pid -> {parts, total, needed}
  const pesState = new Map(); // pid -> current PES assembly
  const lastCc = new Map();
  const scrambledPids = new Set();
  const discontinuityIndices = opts.discontinuityIndices instanceof Set ? opts.discontinuityIndices : null;
  let lostPackets = 0, duplicatePackets = 0, transportErrors = 0;

  const streamFor = (pid) => {
    if (!streams.has(pid)) {
      streams.set(pid, {
        pid, streamType: null, kind: 'unknown', descriptors: [],
        language: '', payloadParts: [], payloadBytes: 0,
        pesCount: 0, firstPtsSec: null, lastPtsSec: null,
      });
    }
    return streams.get(pid);
  };

  const parsePat = (section) => {
    const sectionLength = ((section[1] & 0x0f) << 8) | section[2];
    const end = Math.min(3 + sectionLength - 4, section.length);
    pmtPids.clear();
    for (let q = 8; q + 4 <= end; q += 4) {
      const program = (section[q] << 8) | section[q + 1];
      if (program !== 0) pmtPids.add(((section[q + 2] & 0x1f) << 8) | section[q + 3]);
    }
  };

  const parsePmt = (section) => {
    const sectionLength = ((section[1] & 0x0f) << 8) | section[2];
    const end = Math.min(3 + sectionLength - 4, section.length);
    if (section.length < 12) return;
    const programInfoLength = ((section[10] & 0x0f) << 8) | section[11];
    let q = 12 + programInfoLength;
    while (q + 5 <= end) {
      const streamType = section[q];
      const pid = ((section[q + 1] & 0x1f) << 8) | section[q + 2];
      const esInfoLength = ((section[q + 3] & 0x0f) << 8) | section[q + 4];
      const descriptors = parseDescriptors(section, q + 5,
        Math.min(q + 5 + esInfoLength, end));
      const stream = streamFor(pid);
      stream.streamType = streamType;
      stream.descriptors = descriptors;
      stream.kind = classifyTsStream(streamType, descriptors);
      const langDesc = descriptors.find((d) => d.tag === 0x0a && d.data.length >= 3);
      if (langDesc) {
        stream.language = String.fromCharCode(...langDesc.data.subarray(0, 3));
      }
      if (stream.kind === 'video') {
        stream.payloadParts = []; // drop any pre-PMT buffered video bytes
        stream.payloadBytes = 0;
        pesState.delete(pid);
      }
      q += 5 + esInfoLength;
    }
  };

  const feedSection = (pid, payload, pusi) => {
    let buf = sectionBuffers.get(pid);
    if (pusi) {
      const pointer = payload[0];
      payload = payload.subarray(1 + pointer);
      buf = {parts: [], total: 0, needed: null};
      sectionBuffers.set(pid, buf);
    }
    if (!buf || !payload.length) return;
    buf.parts.push(payload);
    buf.total += payload.length;
    if (buf.needed === null && buf.total >= 3) {
      const head = concatBytes(buf.parts);
      buf.needed = 3 + (((head[1] & 0x0f) << 8) | head[2]);
      buf.parts = [head];
    }
    if (buf.needed !== null && buf.total >= buf.needed) {
      const section = concatBytes(buf.parts).subarray(0, buf.needed);
      sectionBuffers.delete(pid);
      if (pid === 0 && section[0] === 0x00) parsePat(section);
      else if (pmtPids.has(pid) && section[0] === 0x02) parsePmt(section);
    }
  };

  const flushPes = (pid) => {
    const pes = pesState.get(pid);
    if (!pes) return;
    pesState.delete(pid);
    const stream = streamFor(pid);
    if (stream.kind === 'video') return;
    const payload = pes.payloadParts.length === 1
      ? pes.payloadParts[0] : concatBytes(pes.payloadParts);
    if (payload.length) {
      stream.payloadParts.push(payload);
      stream.payloadBytes += payload.length;
    }
    stream.pesCount++;
    if (pes.ptsSec !== null) {
      if (stream.firstPtsSec === null) stream.firstPtsSec = pes.ptsSec;
      stream.lastPtsSec = pes.ptsSec;
    }
  };

  const feedPes = (pid, payload, pusi) => {
    if (pusi) {
      flushPes(pid);
      pesState.set(pid, {
        rawParts: [], rawBytes: 0, headerParsed: false, discard: false,
        payloadParts: [], payloadRemaining: Infinity, ptsSec: null,
      });
    }
    const pes = pesState.get(pid);
    if (!pes || pes.discard || !payload.length) return;
    if (pes.headerParsed) {
      const take = Math.min(payload.length, pes.payloadRemaining);
      if (take > 0) {
        pes.payloadParts.push(payload.subarray(0, take));
        pes.payloadRemaining -= take;
      }
      return;
    }
    pes.rawParts.push(payload);
    pes.rawBytes += payload.length;
    if (pes.rawBytes < 9) return;
    const raw = concatBytes(pes.rawParts);
    if (raw[0] !== 0x00 || raw[1] !== 0x00 || raw[2] !== 0x01) {
      pes.discard = true; // not PES (e.g. raw sections on an unknown PID)
      return;
    }
    const streamId = raw[3];
    const pesPacketLength = (raw[4] << 8) | raw[5];
    if ([0xbc, 0xbe, 0xbf, 0xf0, 0xf1, 0xf2, 0xf8, 0xff].includes(streamId)) {
      pes.discard = true; // padding / program stream map / etc: no audio
      return;
    }
    const headerDataLength = raw[8];
    if (raw.length < 9 + headerDataLength) { pes.rawParts = [raw]; return; }
    const ptsDtsFlags = (raw[7] >> 6) & 3;
    if (ptsDtsFlags >= 2 && headerDataLength >= 5) {
      const p = raw.subarray(9, 14);
      const pts = (((p[0] >> 1) & 7) * 2 ** 30) + (p[1] * 2 ** 22) +
        (((p[2] >> 1) & 0x7f) * 2 ** 15) + (p[3] * 2 ** 7) + (p[4] >> 1);
      pes.ptsSec = pts / 90000;
    }
    pes.headerParsed = true;
    pes.payloadRemaining = pesPacketLength
      ? pesPacketLength - 3 - headerDataLength : Infinity;
    const rest = raw.subarray(9 + headerDataLength);
    const take = Math.min(rest.length, pes.payloadRemaining);
    if (take > 0) {
      pes.payloadParts.push(rest.subarray(0, take));
      pes.payloadRemaining -= take;
    }
    pes.rawParts = [];
  };

  for (let segIdx = 0; segIdx < segList.length; segIdx++) {
    const b = segList[segIdx];
    if (discontinuityIndices?.has(segIdx)) {
      for (const pid of [...pesState.keys()]) flushPes(pid);
      pmtPids.clear();
      sectionBuffers.clear();
      lastCc.clear();
    }
    const segSync = findTsSync(b);
    if (!segSync) continue;
    const segPacketSize = segSync.packetSize;
    const segSeenPid = new Set();
    let off = segSync.offset;
    while (off + 188 <= b.length) {
      if (b[off] !== 0x47) {
        const resync = findTsSync(b.subarray(off), 131072);
        if (!resync) break;
        off += resync.offset;
        if (off + 188 > b.length) break;
      }
      const tei = (b[off + 1] & 0x80) !== 0;
      const pusi = (b[off + 1] & 0x40) !== 0;
      const pid = ((b[off + 1] & 0x1f) << 8) | b[off + 2];
      const scrambling = (b[off + 3] >> 6) & 3;
      const adaptation = (b[off + 3] >> 4) & 3;
      const cc = b[off + 3] & 0x0f;
      off += segPacketSize;
      if (pid === 0x1fff) continue; // null packets
      if (tei) { transportErrors++; continue; }
      if (scrambling !== 0) { scrambledPids.add(pid); continue; }
      const pktOff = off - segPacketSize;
      let payloadStart = pktOff + 4;
      let discontinuity = !segSeenPid.has(pid);
      segSeenPid.add(pid);
      if (adaptation & 2) {
        const adaptationLength = b[pktOff + 4];
        if (adaptationLength > 0 && pktOff + 5 < pktOff + 188) {
          if ((b[pktOff + 5] & 0x80) !== 0) discontinuity = true;
        }
        payloadStart += 1 + adaptationLength;
      }
      if (!(adaptation & 1) || payloadStart >= pktOff + 188) continue;
      // Continuity: duplicates dropped inside the same segment; segment
      // boundaries and discontinuities legitimately reset the counter.
      const prevCc = lastCc.get(pid);
      if (prevCc !== undefined && !discontinuity) {
        if (cc === prevCc) { duplicatePackets++; continue; }
        const expected = (prevCc + 1) & 0x0f;
        if (cc !== expected) lostPackets += (cc - expected + 16) & 0x0f;
      }
      lastCc.set(pid, cc);
      const payload = b.subarray(payloadStart, pktOff + 188);
      if (pid === 0 || pmtPids.has(pid)) feedSection(pid, payload, pusi);
      else if (streamFor(pid).kind !== 'video') feedPes(pid, payload, pusi);
    }
  }
  for (const pid of [...pesState.keys()]) flushPes(pid);

  const streamList = [...streams.values()]
    .filter((s) => s.streamType !== null);
  return {
    packetSize,
    streams: streamList,
    hasVideo: streamList.some((s) => s.kind === 'video'),
    audioStreams: streamList.filter((s) =>
      ['aac-adts', 'aac-latm', 'aac-unknown', 'mp3', 'ac3', 'eac3', 'opus']
        .includes(s.kind)),
    scrambledPids: [...scrambledPids],
    lostPackets, duplicatePackets, transportErrors,
  };
}

// Per-segment MPEG-TS PID filter: strips all video PID packets immediately
// upon segment arrival, keeping only PAT, PMT, and non-video (audio) PIDs.
export function stripMuxedTsSegment(input, tsState = {}, opts = {}) {
  const b = asBytes(input);
  if (opts.discontinuityBefore && tsState) {
    tsState.pmtPids?.clear?.();
    tsState.videoPids?.clear?.();
    tsState.audioPids?.clear?.();
    tsState.sectionBuffers?.clear?.();
  }
  const sync = findTsSync(b);
  if (!sync) {
    return {
      bytes: b,
      discardedBytes: 0,
      audioSampleBytes: b.length,
      sampleCount: 0,
      droppedMoofs: 0,
      hasVideo: Boolean(tsState.hasVideo),
      hasAudio: Boolean(tsState.hasAudio),
      stripped: false,
    };
  }
  if (!tsState.pmtPids) tsState.pmtPids = new Set();
  if (!tsState.videoPids) tsState.videoPids = new Set();
  if (!tsState.audioPids) tsState.audioPids = new Set();
  if (!tsState.sectionBuffers) tsState.sectionBuffers = new Map();

  const parsePat = (section) => {
    const sectionLength = ((section[1] & 0x0f) << 8) | section[2];
    const end = Math.min(3 + sectionLength - 4, section.length);
    tsState.pmtPids.clear();
    for (let q = 8; q + 4 <= end; q += 4) {
      const program = (section[q] << 8) | section[q + 1];
      if (program !== 0) tsState.pmtPids.add(((section[q + 2] & 0x1f) << 8) | section[q + 3]);
    }
  };
  const parsePmt = (section) => {
    const sectionLength = ((section[1] & 0x0f) << 8) | section[2];
    const end = Math.min(3 + sectionLength - 4, section.length);
    if (section.length < 12) return;
    const programInfoLength = ((section[10] & 0x0f) << 8) | section[11];
    let q = 12 + programInfoLength;
    while (q + 5 <= end) {
      const streamType = section[q];
      const pid = ((section[q + 1] & 0x1f) << 8) | section[q + 2];
      const esInfoLength = ((section[q + 3] & 0x0f) << 8) | section[q + 4];
      const descriptors = parseDescriptors(section, q + 5, Math.min(q + 5 + esInfoLength, end));
      const kind = classifyTsStream(streamType, descriptors);
      if (kind === 'video') {
        tsState.videoPids.add(pid);
        tsState.audioPids.delete(pid);
        tsState.hasVideo = true;
      } else if (['aac-adts', 'aac-latm', 'aac-unknown', 'mp3', 'ac3', 'eac3', 'opus'].includes(kind)) {
        tsState.audioPids.add(pid);
        tsState.videoPids.delete(pid);
        tsState.hasAudio = true;
      }
      q += 5 + esInfoLength;
    }
  };
  const feedSection = (pid, payload, pusi) => {
    let sec = tsState.sectionBuffers.get(pid);
    if (pusi) {
      const pointer = payload[0];
      payload = payload.subarray(1 + pointer);
      sec = {parts: [], total: 0, needed: null};
      tsState.sectionBuffers.set(pid, sec);
    }
    if (!sec || !payload.length) return;
    sec.parts.push(payload);
    sec.total += payload.length;
    if (sec.needed === null && sec.total >= 3) {
      const head = concatBytes(sec.parts);
      sec.needed = 3 + (((head[1] & 0x0f) << 8) | head[2]);
      sec.parts = [head];
    }
    if (sec.needed !== null && sec.total >= sec.needed) {
      const section = concatBytes(sec.parts).subarray(0, sec.needed);
      tsState.sectionBuffers.delete(pid);
      if (pid === 0 && section[0] === 0x00) parsePat(section);
      else if (tsState.pmtPids.has(pid) && section[0] === 0x02) parsePmt(section);
    }
  };

  // Pass 1: discover PAT/PMT PIDs before filtering packets so leading video
  // packets ahead of the first PMT in the segment are also discarded.
  const pktPositions = [];
  let off = sync.offset;
  let pktSize = sync.packetSize;
  while (off + 188 <= b.length) {
    if (b[off] !== 0x47) {
      const resync = findTsSync(b.subarray(off), 131072);
      if (!resync) break;
      off += resync.offset;
      pktSize = resync.packetSize;
      if (off + 188 > b.length) break;
    }
    const pid = ((b[off + 1] & 0x1f) << 8) | b[off + 2];
    const pusi = (b[off + 1] & 0x40) !== 0;
    const adaptation = (b[off + 3] >> 4) & 3;
    pktPositions.push({off, pid, size: pktSize});
    if (pid === 0 || tsState.pmtPids.has(pid)) {
      let payloadStart = off + 4;
      if (adaptation & 2) payloadStart += 1 + b[off + 4];
      if ((adaptation & 1) && payloadStart < off + 188) {
        feedSection(pid, b.subarray(payloadStart, off + 188), pusi);
      }
    }
    off += pktSize;
  }

  // Pass 2: retain PAT/PMT + non-video packets, discard video & null packets.
  const kept = [];
  let discardedBytes = 0;
  let keptBytesLen = 0;
  for (const pkt of pktPositions) {
    if (pkt.pid === 0x1fff || tsState.videoPids.has(pkt.pid)) {
      discardedBytes += pkt.size;
      continue;
    }
    kept.push(b.subarray(pkt.off, pkt.off + 188));
    keptBytesLen += 188;
  }
  const out = new Uint8Array(keptBytesLen);
  let at = 0;
  for (const slice of kept) { out.set(slice, at); at += 188; }
  return {
    bytes: out,
    discardedBytes,
    audioSampleBytes: keptBytesLen,
    sampleCount: kept.length,
    droppedMoofs: 0,
    hasVideo: Boolean(tsState.hasVideo),
    hasAudio: Boolean(tsState.hasAudio),
    stripped: true,
  };
}

// ---------------------------------------------------------- transmux entry

const TS_SUPPORTED_KINDS = ['aac-adts', 'aac-latm', 'aac-unknown', 'mp3', 'ac3', 'eac3'];

// ETSI TS 102 366 Table 4.13 (16-bit words per AC-3 syncframe) + dac3 M4A box.
const AC3_SAMPLE_RATES = [48000, 44100, 32000];
const AC3_KBPS = [32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384, 448, 512, 576, 640];
const AC3_WORDS_441 = [
  69, 70, 87, 88, 104, 105, 121, 122, 139, 140, 174, 175, 208, 209, 243, 244, 278, 279,
  348, 349, 417, 418, 487, 488, 557, 558, 696, 697, 835, 836, 975, 976, 1114, 1115, 1253, 1254,
  1393, 1394
];
const AC3_CHAN_MAP = [2, 1, 2, 3, 3, 4, 4, 5];

export function parseAc3Frames(input) {
  const b = asBytes(input);
  const frames = [];
  let droppedBytes = 0;
  let truncatedBytes = 0;
  let i = 0;
  while (i + 7 <= b.length) {
    if (b[i] !== 0x0b || b[i + 1] !== 0x77) { i++; droppedBytes++; continue; }
    const fscod = (b[i + 4] >> 6) & 0x03;
    const frmsizecod = b[i + 4] & 0x3f;
    const bsid = (b[i + 5] >> 3) & 0x1f;
    const bsmod = b[i + 5] & 0x07;
    if (fscod > 2 || frmsizecod >= 38 || bsid > 10) { i++; droppedBytes++; continue; }
    const kbps = AC3_KBPS[frmsizecod >> 1];
    const words = fscod === 0 ? kbps * 2 : fscod === 2 ? kbps * 3 : AC3_WORDS_441[frmsizecod];
    const frameBytes = words * 2;
    if (i + frameBytes > b.length) { truncatedBytes = b.length - i; break; }
    const br = new BitReader(b.subarray(i + 6, Math.min(b.length, i + 9)));
    const acmod = br.read(3);
    if ((acmod & 1) && acmod !== 1) br.read(2);
    if (acmod & 4) br.read(2);
    if (acmod === 2) br.read(2);
    const lfeon = br.read(1);
    const sampleRate = AC3_SAMPLE_RATES[fscod];
    const channels = AC3_CHAN_MAP[acmod] + lfeon;
    frames.push({
      data: b.subarray(i, i + frameBytes),
      fscod, bsid, bsmod, acmod, lfeon,
      bitRateCode: frmsizecod >> 1,
      sampleRate, channels, samples: 1536,
    });
    i += frameBytes;
  }
  return {frames, droppedBytes, truncatedBytes};
}

const EAC3_NUM_BLOCKS = [1, 2, 3, 6];
export function parseEac3Frames(input) {
  const b = asBytes(input);
  const frames = [];
  let droppedBytes = 0;
  let truncatedBytes = 0;
  let i = 0;
  while (i + 7 <= b.length) {
    if (b[i] !== 0x0b || b[i + 1] !== 0x77) { i++; droppedBytes++; continue; }
    const strmtyp = (b[i + 2] >> 6) & 0x03;
    const frmsiz = ((b[i + 2] & 0x07) << 8) | b[i + 3];
    const frameBytes = (frmsiz + 1) * 2;
    const fscod = (b[i + 4] >> 6) & 0x03;
    const fscod2OrBlocks = (b[i + 4] >> 4) & 0x03;
    const acmod = (b[i + 4] >> 1) & 0x07;
    const lfeon = b[i + 4] & 0x01;
    const bsid = (b[i + 5] >> 3) & 0x1f;
    if (bsid <= 10 || bsid > 16 || frameBytes < 8 || strmtyp === 3) {
      i++; droppedBytes++; continue;
    }
    if (i + frameBytes > b.length) { truncatedBytes = b.length - i; break; }
    const sampleRate = fscod === 3
      ? [24000, 22050, 16000, 0][fscod2OrBlocks]
      : AC3_SAMPLE_RATES[fscod];
    if (!sampleRate) { i++; droppedBytes++; continue; }
    const numBlocks = fscod === 3 ? 6 : EAC3_NUM_BLOCKS[fscod2OrBlocks];
    const samples = numBlocks * 256;
    const channels = AC3_CHAN_MAP[acmod] + lfeon;
    frames.push({
      data: b.subarray(i, i + frameBytes),
      fscod, bsid, bsmod: 0, acmod, lfeon,
      sampleRate, channels, samples,
    });
    i += frameBytes;
  }
  return {frames, droppedBytes, truncatedBytes};
}

export function buildM4aFromEac3Frames(frames) {
  const first = frames[0];
  const rate = first.sampleRate;
  const channels = first.channels;
  const deltas = frames.map((f) => f.samples);
  const totalSamples = deltas.reduce((a, b) => a + b, 0);
  const durationSec = totalSamples / rate;
  const durationMs = Math.round(durationSec * 1000);
  const totalBytes = frames.reduce((a, f) => a + f.data.length, 0);
  const dataRateKbps = Math.min(8191, Math.max(32, Math.round((totalBytes * 8) / Math.max(0.01, durationSec) / 1000)));
  // dec3 box (ETSI TS 102 366 Annex F)
  const w = new BitWriter();
  w.write(dataRateKbps, 13);
  w.write(0, 3); // num_ind_sub - 1 (1 independent substream)
  w.write(first.fscod & 3, 2);
  w.write(first.bsid & 0x1f, 5);
  w.write(0, 1); // reserved
  w.write(0, 1); // asvc
  w.write(first.bsmod & 7, 3);
  w.write(first.acmod & 7, 3);
  w.write(first.lfeon & 1, 1);
  w.write(0, 3); // reserved
  w.write(0, 4); // num_dep_sub
  w.write(0, 1); // reserved
  const dec3 = mp4Box('dec3', w.finish());
  const matrix = concatBytes([u32(0x00010000), u32(0), u32(0), u32(0),
    u32(0x00010000), u32(0), u32(0), u32(0), u32(0x40000000)]);
  const mvhd = fullBox('mvhd', 0, 0, u32(0), u32(0), u32(1000), u32(durationMs),
    u32(0x00010000), u16(0x0100), u16(0), u32(0), u32(0), matrix,
    new Uint8Array(24), u32(2));
  const tkhd = fullBox('tkhd', 0, 7, u32(0), u32(0), u32(1), u32(0),
    u32(durationMs), u32(0), u32(0), u16(0), u16(0), u16(0x0100), u16(0),
    matrix, u32(0), u32(0));
  const mdhd = fullBox('mdhd', 0, 0, u32(0), u32(0), u32(rate),
    u32(totalSamples), u16(0x55c4), u16(0));
  const hdlr = fullBox('hdlr', 0, 0, u32(0), ascii('soun'),
    u32(0), u32(0), u32(0), ascii('SoundHandler\0'));
  const smhd = fullBox('smhd', 0, 0, u16(0), u16(0));
  const dinf = mp4Box('dinf', fullBox('dref', 0, 0, u32(1), fullBox('url ', 0, 1)));
  const ec3Entry = mp4Box('ec-3', new Uint8Array(6), u16(1), u16(0), u16(0), u32(0),
    u16(channels), u16(16), u16(0), u16(0), u32((rate << 16) >>> 0), dec3);
  const stsd = fullBox('stsd', 0, 0, u32(1), ec3Entry);
  const sttsEntries = [];
  for (const d of deltas) {
    const last = sttsEntries[sttsEntries.length - 1];
    if (last && last.delta === d) last.count++;
    else sttsEntries.push({count: 1, delta: d});
  }
  const stts = fullBox('stts', 0, 0, u32(sttsEntries.length),
    ...sttsEntries.flatMap((e) => [u32(e.count), u32(e.delta)]));
  const stsc = fullBox('stsc', 0, 0, u32(1), u32(1), u32(frames.length), u32(1));
  const stsz = fullBox('stsz', 0, 0, u32(0), u32(frames.length), ...frames.map((f) => u32(f.data.length)));
  const makeMoov = (chunkOffset) => mp4Box('moov', mvhd, mp4Box('trak', tkhd,
    mp4Box('mdia', mdhd, hdlr, mp4Box('minf', smhd, dinf,
      mp4Box('stbl', stsd, stts, stsc, stsz, fullBox('stco', 0, 0, u32(1), u32(chunkOffset)))))));
  const ftyp = mp4Box('ftyp', ascii('M4A '), u32(0), ascii('M4A '), ascii('mp42'), ascii('isom'));
  const mdatPayload = concatBytes(frames.map((f) => f.data));
  const mdat = mp4Box('mdat', mdatPayload);
  const moovSize = makeMoov(0).length;
  const bytes = concatBytes([ftyp, makeMoov(ftyp.length + moovSize + 8), mdat]);
  return {bytes, durationSec, sampleRate: rate, channels};
}

export function buildM4aFromAc3Frames(frames) {
  const first = frames[0];
  const rate = first.sampleRate;
  const channels = first.channels;
  const totalSamples = frames.length * 1536;
  const durationMs = Math.round((totalSamples / rate) * 1000);
  const dac3Val = ((first.fscod & 3) << 22) | ((first.bsid & 0x1f) << 17)
    | ((first.bsmod & 7) << 14) | ((first.acmod & 7) << 11)
    | ((first.lfeon & 1) << 10) | ((first.bitRateCode & 0x1f) << 5);
  const dac3 = mp4Box('dac3', u8((dac3Val >> 16) & 255, (dac3Val >> 8) & 255, dac3Val & 255));
  const matrix = concatBytes([u32(0x00010000), u32(0), u32(0), u32(0),
    u32(0x00010000), u32(0), u32(0), u32(0), u32(0x40000000)]);
  const mvhd = fullBox('mvhd', 0, 0, u32(0), u32(0), u32(1000), u32(durationMs),
    u32(0x00010000), u16(0x0100), u16(0), u32(0), u32(0), matrix,
    new Uint8Array(24), u32(2));
  const tkhd = fullBox('tkhd', 0, 7, u32(0), u32(0), u32(1), u32(0),
    u32(durationMs), u32(0), u32(0), u16(0), u16(0), u16(0x0100), u16(0),
    matrix, u32(0), u32(0));
  const mdhd = fullBox('mdhd', 0, 0, u32(0), u32(0), u32(rate),
    u32(totalSamples), u16(0x55c4), u16(0));
  const hdlr = fullBox('hdlr', 0, 0, u32(0), ascii('soun'),
    u32(0), u32(0), u32(0), ascii('SoundHandler\0'));
  const smhd = fullBox('smhd', 0, 0, u16(0), u16(0));
  const dinf = mp4Box('dinf', fullBox('dref', 0, 0, u32(1), fullBox('url ', 0, 1)));
  const ac3Entry = mp4Box('ac-3', new Uint8Array(6), u16(1), u16(0), u16(0), u32(0),
    u16(channels), u16(16), u16(0), u16(0), u32((rate << 16) >>> 0), dac3);
  const stsd = fullBox('stsd', 0, 0, u32(1), ac3Entry);
  const stts = fullBox('stts', 0, 0, u32(1), u32(frames.length), u32(1536));
  const stsc = fullBox('stsc', 0, 0, u32(1), u32(1), u32(frames.length), u32(1));
  const stsz = fullBox('stsz', 0, 0, u32(0), u32(frames.length), ...frames.map((f) => u32(f.data.length)));
  const makeMoov = (chunkOffset) => mp4Box('moov', mvhd, mp4Box('trak', tkhd,
    mp4Box('mdia', mdhd, hdlr, mp4Box('minf', smhd, dinf,
      mp4Box('stbl', stsd, stts, stsc, stsz, fullBox('stco', 0, 0, u32(1), u32(chunkOffset)))))));
  const ftyp = mp4Box('ftyp', ascii('M4A '), u32(0), ascii('M4A '), ascii('mp42'), ascii('isom'));
  const mdatPayload = concatBytes(frames.map((f) => f.data));
  const mdat = mp4Box('mdat', mdatPayload);
  const moovSize = makeMoov(0).length;
  const bytes = concatBytes([ftyp, makeMoov(ftyp.length + moovSize + 8), mdat]);
  return {bytes, durationSec: totalSamples / rate, sampleRate: rate, channels};
}

function finishAacTransmux(parsed, base, output) {
  const {frames, config} = parsed;
  const warnings = [...base.warnings];
  if (parsed.droppedConfigFrames) {
    warnings.push(`${parsed.droppedConfigFrames} AAC frame(s) with a ` +
      'different config dropped (config change inside chunk)');
  }
  if (parsed.droppedBytes) {
    warnings.push(`${parsed.droppedBytes} non-frame byte(s) skipped in audio PES`);
  }
  if (parsed.truncatedBytes) {
    warnings.push(`${parsed.truncatedBytes} truncated byte(s) at chunk end dropped`);
  }
  if (parsed.crcDropped) {
    warnings.push(`${parsed.crcDropped} ADTS frame(s) with interleaved CRC dropped`);
  }
  if (parsed.corruptFrames) {
    warnings.push(`${parsed.corruptFrames} corrupt LATM frame(s) skipped`);
  }
  if (!config.channels) {
    warnings.push('AAC channelConfiguration=0 (PCE): M4A written as stereo');
  }
  const durationSec = frames.reduce((a, f) => a + f.samples, 0) /
    aacOutputRate(config);
  const common = {
    ...base, codec: 'aac', frameCount: frames.length, durationSec,
    sampleRate: aacOutputRate(config), coreSampleRate: config.samplingFrequency,
    channels: config.channels || 2,
    audioObjectType: config.audioObjectType,
    sbrPresent: config.sbrPresent, psPresent: config.psPresent,
    droppedConfigFrames: parsed.droppedConfigFrames || 0,
    warnings,
  };
  if (output === 'adts') {
    const {bytes, droppedFrames} = buildAdtsFromAacFrames(frames, config);
    if (droppedFrames) {
      warnings.push(`${droppedFrames} AAC frame(s) too large for ADTS dropped`);
    }
    if (config.sbrPresent) {
      warnings.push('explicit SBR/PS written as implicit SBR in ADTS');
    }
    return {...common, bytes, outputContainer: 'aac-adts',
      mimeType: 'audio/aac', extension: 'aac',
      whisperReady: false, needsTransmux: true};
  }
  return {...common, bytes: buildM4aFromAacFrames(frames, config),
    outputContainer: 'm4a', mimeType: 'audio/mp4', extension: 'm4a',
    whisperReady: true, needsTransmux: false};
}

// transmuxTsAudio(segmentBytesOrArray, {allowMuxed, output:'m4a'|'adts',
//   preferredLanguage}) -> {bytes, mimeType, extension, whisperReady,
//   codec, frameCount, durationSec, sampleRate, channels, streamType,
//   pid, firstPtsSec, hasVideo, warnings, ...}
// Throws ExactHlsError: video_track_present (unless allowMuxed — video
// bytes were already downloaded by the caller, only audio is kept),
// ts_scrambled, ts_no_audio_stream, unsupported_ts_audio_codec,
// ts_no_audio_frames, unsupported_latm / unsupported_aac_*.
export function transmuxTsAudio(input, opts = {}) {
  const demux = demuxTsAudio(input, {discontinuityIndices: opts.discontinuityIndices});
  if (demux.hasVideo && !opts.allowMuxed) {
    throw new ExactHlsError('video_track_present',
      'MPEG-TS contains a video stream; aborting (audio-only rule).',
      {streams: demux.streams.map((s) => ({pid: s.pid, streamType: s.streamType, kind: s.kind}))});
  }
  const warnings = [];
  if (demux.lostPackets) warnings.push(`${demux.lostPackets} TS packet(s) lost (continuity gaps)`);
  if (demux.duplicatePackets) warnings.push(`${demux.duplicatePackets} duplicate TS packet(s) dropped`);
  if (demux.transportErrors) warnings.push(`${demux.transportErrors} TS packet(s) with transport error skipped`);

  const allowedKinds = opts.allowOpusPackets
    ? [...TS_SUPPORTED_KINDS, 'opus'] : TS_SUPPORTED_KINDS;
  let candidates = demux.audioStreams
    .filter((s) => allowedKinds.includes(s.kind));
  if (opts.preferredLanguage) {
    // HLS LANGUAGE is BCP47 (ja), TS descriptors are ISO 639-2 (jpn).
    const ISO639_1_TO_2 = {en: 'eng', ja: 'jpn', ko: 'kor', zh: 'zho',
      hi: 'hin', es: 'spa', fr: 'fra', de: 'deu', it: 'ita', pt: 'por',
      ru: 'rus', ar: 'ara', ur: 'urd', bn: 'ben', ta: 'tam', te: 'tel',
      mr: 'mar', gu: 'guj', kn: 'kan', ml: 'mal', pa: 'pan', nl: 'nld',
      sv: 'swe', da: 'dan', no: 'nor', fi: 'fin', pl: 'pol', tr: 'tur',
      id: 'ind', ms: 'msa', th: 'tha', vi: 'vie', uk: 'ukr', cs: 'ces',
      el: 'ell', he: 'heb', fa: 'fas'};
    const lang = String(opts.preferredLanguage).toLowerCase().split('-')[0];
    const wanted = new Set([lang, ISO639_1_TO_2[lang]].filter(Boolean));
    const match = candidates.filter((s) =>
      s.language && wanted.has(s.language.toLowerCase()));
    if (match.length) candidates = match;
  }
  if (!candidates.length) {
    const kinds = demux.audioStreams.map((s) => s.kind);
    if (kinds.length) {
      throw new ExactHlsError('unsupported_ts_audio_codec',
        `TS audio codec(s) ${[...new Set(kinds)].join(', ')} cannot be ` +
        'transmuxed for Groq Whisper (needs a decoder); use native ' +
        'subtitles or live fallback for this source.',
        {codecs: kinds});
    }
    throw new ExactHlsError('ts_no_audio_stream',
      'MPEG-TS has no identifiable audio stream ' +
      `(streams: ${demux.streams.map((s) => `0x${s.streamType.toString(16)}:${s.kind}`).join(', ') || 'none'})`);
  }
  const stream = candidates[0]; // PMT order = authored preference
  if (demux.audioStreams.length > 1) {
    warnings.push(`multiple TS audio streams; using PID ${stream.pid} ` +
      `(${stream.kind}${stream.language ? `, ${stream.language}` : ''}), ignoring ` +
      demux.audioStreams.filter((s) => s !== stream)
        .map((s) => `PID ${s.pid} (${s.kind})`).join(', '));
  }
  if (demux.scrambledPids.includes(stream.pid)) {
    throw new ExactHlsError('ts_scrambled',
      'TS audio PID is scrambled (conditional access); refusing.');
  }
  const payload = concatBytes(stream.payloadParts);
  const base = {
    sourceContainer: 'ts', streamType: stream.streamType, pid: stream.pid,
    language: stream.language || '', hasVideo: demux.hasVideo,
    firstPtsSec: stream.firstPtsSec, lastPtsSec: stream.lastPtsSec,
    pesCount: stream.pesCount, payloadByteLength: payload.length,
    lostPackets: demux.lostPackets, warnings,
  };
  if (stream.kind === 'opus') {
    const parsedOpus = parseOpusTsFrames(payload);
    if (!parsedOpus.packets.length) {
      throw new ExactHlsError('ts_no_audio_frames',
        'TS Opus PES contained no valid Opus access units');
    }
    const opusChannels = (parsedOpus.packets[0]?.[0] & 0x04) ? 2 : 1;
    return {...base, bytes: concatBytes(parsedOpus.packets), opusPackets: parsedOpus.packets,
      codec: 'opus', outputContainer: 'opus-packets', mimeType: 'audio/ogg',
      extension: 'opus', whisperReady: false, needsTransmux: true,
      frameCount: parsedOpus.packets.length, durationSec: parsedOpus.durationSec,
      sampleRate: 48000, channels: opusChannels};
  }
  if (stream.kind === 'ac3') {
    const parsed = parseAc3Frames(payload);
    if (!parsed.frames.length) {
      throw new ExactHlsError('ts_no_audio_frames',
        'TS AC-3 PES contained no valid syncframes');
    }
    if (parsed.droppedBytes) warnings.push(`${parsed.droppedBytes} non-frame byte(s) skipped in AC-3 PES`);
    if (parsed.truncatedBytes) warnings.push(`${parsed.truncatedBytes} truncated byte(s) at chunk end dropped`);
    const built = buildM4aFromAc3Frames(parsed.frames);
    return {...base, bytes: built.bytes, codec: 'ac3',
      outputContainer: 'm4a', mimeType: 'audio/mp4', extension: 'm4a',
      whisperReady: true, needsTransmux: false,
      frameCount: parsed.frames.length, durationSec: built.durationSec,
      sampleRate: built.sampleRate, channels: built.channels};
  }
  if (stream.kind === 'eac3') {
    const parsed = parseEac3Frames(payload);
    if (!parsed.frames.length) {
      throw new ExactHlsError('ts_no_audio_frames',
        'TS E-AC-3 PES contained no valid syncframes');
    }
    if (parsed.droppedBytes) warnings.push(`${parsed.droppedBytes} non-frame byte(s) skipped in E-AC-3 PES`);
    if (parsed.truncatedBytes) warnings.push(`${parsed.truncatedBytes} truncated byte(s) at chunk end dropped`);
    const built = buildM4aFromEac3Frames(parsed.frames);
    return {...base, bytes: built.bytes, codec: 'eac3',
      outputContainer: 'm4a', mimeType: 'audio/mp4', extension: 'm4a',
      whisperReady: true, needsTransmux: false,
      frameCount: parsed.frames.length, durationSec: built.durationSec,
      sampleRate: built.sampleRate, channels: built.channels};
  }
  if (stream.kind === 'mp3') {
    const parsed = parseMp3Frames(payload);
    if (!parsed.frames.length) {
      throw new ExactHlsError('ts_no_audio_frames',
        'TS MPEG-audio PES contained no valid MP3 frames');
    }
    if (parsed.droppedBytes) {
      warnings.push(`${parsed.droppedBytes} non-frame byte(s) skipped in audio PES`);
    }
    if (parsed.truncatedBytes) {
      warnings.push(`${parsed.truncatedBytes} truncated byte(s) at chunk end dropped`);
    }
    return {...base, bytes: parsed.bytes, codec: 'mp3',
      outputContainer: 'mp3', mimeType: 'audio/mpeg', extension: 'mp3',
      whisperReady: true, needsTransmux: false,
      frameCount: parsed.frames.length, durationSec: parsed.durationSec,
      sampleRate: parsed.sampleRate, channels: parsed.channels,
      mpegLayer: parsed.layer};
  }
  let parsed = null;
  if (stream.kind === 'aac-adts' || stream.kind === 'aac-unknown') {
    parsed = parseAdtsFrames(payload);
    if (!parsed.frames.length && stream.kind === 'aac-unknown') {
      parsed = parseLatmFrames(payload); // DVB AAC descriptor: try LATM too
    }
  } else {
    parsed = parseLatmFrames(payload);
  }
  if (!parsed.frames.length) {
    throw new ExactHlsError('ts_no_audio_frames',
      `TS ${stream.kind} PES contained no valid AAC frames`);
  }
  return finishAacTransmux(parsed, base, opts.output);
}

// Bare ADTS segments (no TS wrapper) -> same M4A/ADTS output as above.
export function transmuxAdtsAudio(input, opts = {}) {
  const bytes = asBytes(input);
  const parsed = parseAdtsFrames(bytes);
  if (!parsed.frames.length) {
    throw new ExactHlsError('no_audio_frames',
      'ADTS segment contained no valid AAC frames');
  }
  return finishAacTransmux(parsed, {
    sourceContainer: 'aac-adts', streamType: null, pid: null, language: '',
    hasVideo: false, firstPtsSec: null, lastPtsSec: null, pesCount: 0,
    payloadByteLength: bytes.length, lostPackets: 0, warnings: [],
  }, opts.output);
}

// Literal ADTS extraction from TS (AAC only). NOTE: .aac is not in Groq's
// accepted list; the chunk pipeline uses M4A output by default.
export function extractTsAudioToAdts(input, opts = {}) {
  const result = transmuxTsAudio(input, {...opts, output: 'adts'});
  if (result.codec !== 'aac') {
    throw new ExactHlsError('unsupported_ts_audio_codec',
      `TS audio is ${result.codec}, not AAC; no ADTS extraction possible`);
  }
  return result;
}

// ------------------------------------------- muxed fMP4 audio extraction
//
// The fMP4 half of the allowMuxed exception (TS is handled by
// transmuxTsAudio above): stripMuxedFmp4Init drops every non-audio trak
// (and its trex) from moov; stripMuxedFmp4Segment keeps only the audio
// traf of each moof, rebuilds mdat from the audio samples alone, and
// rewrites each trun data-offset for the new layout (tfhd is normalised
// to default-base-is-moof). Video sample bytes are never copied into the
// output. Encrypted audio (enca/sinf sample entry, senc/saiz/saio in the
// audio traf), a missing init, unknown audio codec, unknown sample
// sizes, or sample addressing that does not land inside an mdat are
// refused with coded errors — never guessed at. A pssh box alone does
// not refuse: it may protect only the discarded video track, and it is
// dropped from the output either way; if the audio itself is encrypted
// the enca/senc checks above catch it.

const FMP4_AUDIO_CODECS = new Set([
  'mp4a', 'ac-3', 'ec-3', 'opus', 'flac', '.mp3', 'alac', 'samr', 'sawb',
  'lpcm', 'sowt', 'twos', 'in24', 'in32', 'fl32', 'fl64', 'ulaw', 'alaw',
  'g719', 'g726', 'm4ae', 'sevc', 'sqcp', 'smp3',
]);

function fmp4Unsupported(message, details = {}) {
  return new ExactHlsError('muxed_fmp4_unsupported', message, details);
}

// Strict top/child box walk: structural nonsense is a coded refusal,
// unlike the sniff walk which tolerates partial bytes.
function readMp4Boxes(b, start, end, what = 'fMP4') {
  const boxes = [];
  let pos = start;
  while (pos < end) {
    if (pos + 8 > end) {
      throw fmp4Unsupported(`${what}: truncated box header at ${pos}`);
    }
    const type = String.fromCharCode(b[pos + 4], b[pos + 5], b[pos + 6], b[pos + 7]);
    if (!/^[\x20-\x7e]{4}$/.test(type)) {
      throw fmp4Unsupported(`${what}: non-printable box type at ${pos}`);
    }
    let size = u32atBytes(b, pos);
    let headerSize = 8;
    if (size === 1) {
      if (pos + 16 > end) throw fmp4Unsupported(`${what}: truncated largesize`);
      const big = new DataView(b.buffer, b.byteOffset + pos + 8, 8)
        .getBigUint64(0);
      if (big > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw fmp4Unsupported(`${what}: box largesize too large`);
      }
      size = Number(big);
      headerSize = 16;
    } else if (size === 0) {
      size = end - pos; // extends to end of enclosing box/file
    }
    if (size < headerSize || pos + size > end) {
      throw fmp4Unsupported(
        `${what}: box ${type} at ${pos} size ${size} exceeds bounds`);
    }
    boxes.push({type, start: pos, size, headerSize,
      body: pos + headerSize, end: pos + size});
    pos += size;
  }
  return boxes;
}

function u32atBytes(b, off) {
  return (b[off] * 2 ** 24 + b[off + 1] * 2 ** 16 + b[off + 2] * 2 ** 8 +
    b[off + 3]) >>> 0;
}
function i32atBytes(b, off) {
  return new DataView(b.buffer, b.byteOffset + off, 4).getInt32(0);
}
const mp4ChildBox = (b, parent, type) =>
  readMp4Boxes(b, parent.body, parent.end).find((x) => x.type === type) || null;
const mp4ChildBoxes = (b, parent, type) =>
  readMp4Boxes(b, parent.body, parent.end).filter((x) => x.type === type);

const MP4_BOX_CONTAINERS = new Set([
  'moov', 'trak', 'mdia', 'minf', 'stbl', 'edts', 'dinf', 'mvex', 'sinf',
  'schi', 'moof', 'traf',
]);
function mp4TreeHasType(b, parent, types, depth = 0) {
  if (depth > 8) return false;
  let boxes;
  try { boxes = readMp4Boxes(b, parent.body, parent.end); }
  catch { return false; } // opaque metadata payloads are not box trees
  for (const box of boxes) {
    if (types.has(box.type)) return true;
    if (box.type === 'stsd') {
      // FullBox header + entry_count precede the sample entries.
      if (box.body + 8 <= box.end &&
          mp4TreeHasType(b, {body: box.body + 8, end: box.end}, types, depth + 1)) {
        return true;
      }
    } else if (MP4_BOX_CONTAINERS.has(box.type) &&
        mp4TreeHasType(b, box, types, depth + 1)) {
      return true;
    }
  }
  return false;
}

// stripMuxedFmp4Init(initBytes) -> {bytes, audioTrackId, codec, timescale,
//   hasVideo, videoTrackIds, discardedTrackIds, trexByTrack,
//   trexDefaultSampleSize, trexDefaultSampleDuration, warnings}
// Input may be a bare init (ftyp+moov) or the head of a combined
// init+media segment; media boxes are ignored. A single-audio-track init
// with no pssh passes through byte-identical.
export function stripMuxedFmp4Init(input) {
  const b = asBytes(input);
  const top = readMp4Boxes(b, 0, b.length, 'fMP4 init');
  const moov = top.find((x) => x.type === 'moov');
  if (!moov) {
    throw new ExactHlsError('muxed_fmp4_no_init',
      'Muxed fMP4 has no moov init segment; cannot identify the audio track.');
  }
  const moovChildren = readMp4Boxes(b, moov.body, moov.end, 'moov');
  const trexByTrack = {};
  const mvex = moovChildren.find((x) => x.type === 'mvex');
  if (mvex) {
    for (const trex of mp4ChildBoxes(b, mvex, 'trex')) {
      if (trex.body + 24 > trex.end) {
        throw fmp4Unsupported('fMP4 init: truncated trex box');
      }
      trexByTrack[u32atBytes(b, trex.body + 4)] = {
        defaultSampleDescriptionIndex: u32atBytes(b, trex.body + 8),
        defaultSampleDuration: u32atBytes(b, trex.body + 12),
        defaultSampleSize: u32atBytes(b, trex.body + 16),
        defaultSampleFlags: u32atBytes(b, trex.body + 20),
      };
    }
  }
  const tracks = [];
  for (const trak of moovChildren.filter((x) => x.type === 'trak')) {
    const tkhd = mp4ChildBox(b, trak, 'tkhd');
    let trackId = null;
    if (tkhd && tkhd.body + 4 <= tkhd.end) {
      const at = tkhd.body + 4 + (b[tkhd.body] === 1 ? 16 : 8);
      if (at + 4 <= tkhd.end) trackId = u32atBytes(b, at);
    }
    const mdia = mp4ChildBox(b, trak, 'mdia');
    const hdlr = mdia && mp4ChildBox(b, mdia, 'hdlr');
    const handler = hdlr && hdlr.body + 12 <= hdlr.end
      ? String.fromCharCode(...b.subarray(hdlr.body + 8, hdlr.body + 12))
      : null;
    const mdhd = mdia && mp4ChildBox(b, mdia, 'mdhd');
    let timescale = null;
    if (mdhd && mdhd.body + 4 <= mdhd.end) {
      const at = mdhd.body + 4 + (b[mdhd.body] === 1 ? 16 : 8);
      if (at + 4 <= mdhd.end) timescale = u32atBytes(b, at) || null;
    }
    const minf = mdia && mp4ChildBox(b, mdia, 'minf');
    const stbl = minf && mp4ChildBox(b, minf, 'stbl');
    const stsd = stbl && mp4ChildBox(b, stbl, 'stsd');
    let codec = null;
    if (stsd && stsd.body + 8 <= stsd.end) {
      const entries = readMp4Boxes(b, stsd.body + 8, stsd.end, 'stsd');
      codec = entries[0]?.type || null;
    }
    const encrypted = codec === 'enca' || codec === 'encv' ||
      mp4TreeHasType(b, trak, new Set(['sinf']));
    tracks.push({trak, trackId, handler, timescale, codec, encrypted});
  }
  if (!tracks.length) {
    throw fmp4Unsupported('fMP4 init: moov contains no trak');
  }
  const audioTracks = tracks.filter((t) => t.handler === 'soun');
  if (!audioTracks.length) {
    throw new ExactHlsError('muxed_fmp4_no_audio',
      'Muxed fMP4 init has no audio (soun) track; nothing to extract.',
      {handlers: tracks.map((t) => t.handler)});
  }
  const chosen = audioTracks[0];
  if (chosen.trackId == null) {
    throw fmp4Unsupported('fMP4 init: audio trak has no readable track ID');
  }
  if (chosen.encrypted) {
    throw new ExactHlsError('muxed_fmp4_encrypted',
      'Muxed fMP4 audio track is encrypted (enca/sinf); refusing — ' +
      'only native subtitles could be used.');
  }
  if (!chosen.codec || !FMP4_AUDIO_CODECS.has(chosen.codec.toLowerCase())) {
    throw fmp4Unsupported(
      `fMP4 init: unknown audio sample entry ${chosen.codec || '(none)'}; ` +
      'refusing to guess the codec');
  }
  const warnings = [];
  if (audioTracks.length > 1) {
    warnings.push(`multiple fMP4 audio tracks; using track ` +
      `${chosen.trackId} (${chosen.codec}), discarding ` +
      audioTracks.slice(1).map((t) => t.trackId).join(', '));
  }
  const discarded = tracks.filter((t) => t !== chosen);
  const hasPssh = top.some((x) => x.type === 'pssh') ||
    moovChildren.some((x) => x.type === 'pssh');
  const hasMedia = top.some((x) => x.type === 'moof' || x.type === 'mdat');
  const ftyp = top.find((x) => x.type === 'ftyp');
  let bytes;
  if (!discarded.length && !hasPssh && !hasMedia && ftyp) {
    bytes = b; // already audio-only init: pass through untouched
  } else {
    const moovParts = [];
    for (const child of moovChildren) {
      if (child.type === 'mvhd') moovParts.push(b.subarray(child.start, child.end));
      else if (child === chosen.trak) moovParts.push(b.subarray(child.start, child.end));
      else if (child.type === 'mvex') {
        const mvexParts = [];
        for (const sub of readMp4Boxes(b, child.body, child.end, 'mvex')) {
          if (sub.type === 'mehd') mvexParts.push(b.subarray(sub.start, sub.end));
          else if (sub.type === 'trex' &&
              u32atBytes(b, sub.body + 4) === chosen.trackId) {
            mvexParts.push(b.subarray(sub.start, sub.end));
          }
        }
        if (mvexParts.length) moovParts.push(mp4Box('mvex', ...mvexParts));
      }
      // Other traks, pssh, udta/meta and anything else: dropped. The
      // output init describes the audio track and nothing else.
    }
    bytes = concatBytes([
      ftyp ? b.subarray(ftyp.start, ftyp.end)
        : mp4Box('ftyp', ascii('M4A '), u32(0), ascii('M4A '),
            ascii('mp42'), ascii('isom')),
      mp4Box('moov', ...moovParts),
    ]);
  }
  const trex = trexByTrack[chosen.trackId] || {};
  return {
    bytes,
    audioTrackId: chosen.trackId,
    codec: chosen.codec,
    timescale: chosen.timescale,
    hasVideo: tracks.some((t) => t.handler === 'vide'),
    videoTrackIds: tracks.filter((t) => t.handler === 'vide')
      .map((t) => t.trackId),
    discardedTrackIds: discarded.map((t) => t.trackId),
    trexByTrack,
    trexDefaultSampleSize: trex.defaultSampleSize || 0,
    trexDefaultSampleDuration: trex.defaultSampleDuration || 0,
    warnings,
  };
}

// Parse one traf's tfhd + truns. Returns null on structural nonsense
// (caller decides: fatal for the audio traf, ignorable for a discarded
// video traf whose sample layout is not needed).
function parseFmp4Traf(b, traf, trexByTrack) {
  try {
    const children = readMp4Boxes(b, traf.body, traf.end, 'traf');
    const tfhd = children.find((x) => x.type === 'tfhd');
    if (!tfhd || tfhd.body + 8 > tfhd.end) return null;
    const tfhdFlags = u32atBytes(b, tfhd.body) & 0xffffff;
    const trackId = u32atBytes(b, tfhd.body + 4);
    let at = tfhd.body + 8;
    let baseDataOffset = null;
    if (tfhdFlags & 0x000001) {
      if (at + 8 > tfhd.end) return null;
      const big = new DataView(b.buffer, b.byteOffset + at, 8)
        .getBigUint64(0);
      baseDataOffset = big <= BigInt(Number.MAX_SAFE_INTEGER)
        ? Number(big) : null;
      at += 8;
    }
    const fieldsEnd = at; // optional fields after base-data-offset
    if (tfhdFlags & 0x000002) at += 4; // sample-description-index
    let defaultDuration = 0, defaultSize = 0;
    if (tfhdFlags & 0x000008) {
      if (at + 4 > tfhd.end) return null;
      defaultDuration = u32atBytes(b, at); at += 4;
    }
    if (tfhdFlags & 0x000010) {
      if (at + 4 > tfhd.end) return null;
      defaultSize = u32atBytes(b, at); at += 4;
    }
    if (tfhdFlags & 0x000020) at += 4; // default-sample-flags
    if (at !== tfhd.end) return null;
    if (!defaultSize) defaultSize = trexByTrack?.[trackId]?.defaultSampleSize || 0;
    if (!defaultDuration) {
      defaultDuration = trexByTrack?.[trackId]?.defaultSampleDuration || 0;
    }
    const truns = [];
    for (const trun of children.filter((x) => x.type === 'trun')) {
      if (trun.body + 8 > trun.end) return null;
      const flags = u32atBytes(b, trun.body) & 0xffffff;
      const count = u32atBytes(b, trun.body + 4);
      let p = trun.body + 8;
      let dataOffset = null;
      if (flags & 0x000001) {
        if (p + 4 > trun.end) return null;
        dataOffset = i32atBytes(b, p); p += 4;
      }
      if (flags & 0x000004) p += 4; // first-sample-flags
      const stride = ((flags & 0x000100) ? 4 : 0) +
        ((flags & 0x000200) ? 4 : 0) + ((flags & 0x000400) ? 4 : 0) +
        ((flags & 0x000800) ? 4 : 0);
      if (count > 10_000_000 || p + count * stride !== trun.end) return null;
      let totalSize = 0;
      if (flags & 0x000200) {
        const sizeAt = p + ((flags & 0x000100) ? 4 : 0);
        for (let i = 0; i < count; i++) {
          totalSize += u32atBytes(b, sizeAt + i * stride);
          if (totalSize > b.length) return null;
        }
      } else if (defaultSize) {
        totalSize = count * defaultSize;
        if (totalSize > b.length) return null;
      } else if (count > 0) {
        return null; // sample sizes unknown: cannot locate boundaries
      }
      truns.push({box: trun, flags, count, dataOffset, totalSize});
    }
    return {
      traf, children, tfhd, tfhdFlags, trackId, baseDataOffset,
      tfhdFieldsFrom: fieldsEnd, defaultDuration, defaultSize, truns,
      durationIsEmpty: Boolean(tfhdFlags & 0x010000),
    };
  } catch {
    return null;
  }
}

// stripMuxedFmp4Segment(segmentBytes, initInfo) -> {bytes, hasAudio,
//   sampleCount, audioSampleBytes, discardedBytes, droppedMoofs,
//   discardedTrafs, strippedInitBytes, initInfo, warnings}
// initInfo is a stripMuxedFmp4Init result (or {audioTrackId, trexByTrack}).
// A segment carrying its own moov re-derives initInfo from it and returns
// the stripped init so the caller can prepend it / update its state.
export function stripMuxedFmp4Segment(input, initInfo) {
  const b = asBytes(input);
  if (!b.length) {
    return {bytes: b, hasAudio: false, sampleCount: 0, audioSampleBytes: 0,
      discardedBytes: 0, droppedMoofs: 0, discardedTrafs: 0,
      strippedInitBytes: null, initInfo: initInfo || null, warnings: []};
  }
  const top = readMp4Boxes(b, 0, b.length, 'fMP4 segment');
  let info = initInfo || null;
  let strippedInitBytes = null;
  let embeddedInitLength = 0;
  const moov = top.find((x) => x.type === 'moov');
  if (moov) {
    info = stripMuxedFmp4Init(b.subarray(0, moov.end));
    strippedInitBytes = info.bytes;
    embeddedInitLength = moov.end;
  }
  if (!info || info.audioTrackId == null) {
    throw new ExactHlsError('muxed_fmp4_no_init',
      'Muxed fMP4 media segment arrived before any init segment; ' +
      'cannot identify the audio track.');
  }
  const mdatRanges = top.filter((x) => x.type === 'mdat')
    .map((x) => ({start: x.body, end: x.end}));
  const inMdat = (start, length) => length === 0 ||
    mdatRanges.some((r) => start >= r.start && start + length <= r.end);

  const outParts = [];
  const warnings = [...(info.warnings || [])];
  let pendingStyp = [];
  let sampleCount = 0, audioSampleBytes = 0;
  let droppedMoofs = 0, discardedTrafs = 0, sawMoof = false;

  for (const box of top) {
    if (box.type === 'styp') { pendingStyp.push(b.subarray(box.start, box.end)); continue; }
    if (box.type !== 'moof') {
      // ftyp/moov (init, handled above), mdat (rebuilt per moof),
      // sidx/pssh/free/skip/mfra/unknown: dropped. sidx offsets and
      // pssh would describe the discarded video layout, so they must
      // not survive into the audio-only output.
      if (box.type !== 'mdat') pendingStyp = [];
      continue;
    }
    sawMoof = true;
    const trafBoxes = mp4ChildBoxes(b, box, 'traf');
    const parsed = trafBoxes.map((traf) =>
      parseFmp4Traf(b, traf, info.trexByTrack));
    const audioIndex = parsed.findIndex(
      (p) => p && p.trackId === info.audioTrackId);
    discardedTrafs += trafBoxes.length - (audioIndex === -1 ? 0 : 1);
    if (audioIndex === -1) {
      // A traf we could not parse might be the audio traf in disguise;
      // only drop the moof when every traf parsed as some other track.
      if (parsed.some((p) => !p)) {
        throw fmp4Unsupported(
          'fMP4 segment: unparseable traf and no identified audio traf; ' +
          'refusing to guess which track is audio');
      }
      droppedMoofs++; // video-only fragment: whole moof+mdat discarded
      pendingStyp = [];
      continue;
    }
    const audio = parsed[audioIndex];
    if (audio.children.some((x) => ['senc', 'saiz', 'saio'].includes(x.type))) {
      throw new ExactHlsError('muxed_fmp4_encrypted',
        'Muxed fMP4 audio fragment is encrypted (senc/saiz/saio); ' +
        'refusing — only native subtitles could be used.');
    }
    if (!audio.truns.length && !audio.durationIsEmpty) {
      throw fmp4Unsupported('fMP4 segment: audio traf has no trun');
    }

    // Locate each audio trun's samples in the original mdat. Addressing
    // candidates are validated against the actual mdat payload ranges;
    // the first that lands inside an mdat wins, none landing is a refusal.
    let sequentialCursor = null;
    const firstMdatAfter = mdatRanges.find((r) => r.start > box.start);
    if (firstMdatAfter) {
      // Implicit layout: samples of every traf in this moof laid out in
      // order from the mdat start. Computable only when every preceding
      // traf's sample sizes are known.
      let cursor = firstMdatAfter.start;
      let computable = true;
      for (let i = 0; i < audioIndex; i++) {
        if (!parsed[i]) { computable = false; break; }
        cursor += parsed[i].truns.reduce((n, t) => n + t.totalSize, 0);
      }
      if (computable) sequentialCursor = cursor;
    }
    const audioDataParts = [];
    const trunDataStarts = [];
    for (const trun of audio.truns) {
      const candidates = [];
      if (trun.dataOffset !== null) {
        if (audio.baseDataOffset !== null) {
          candidates.push(audio.baseDataOffset + trun.dataOffset);
        }
        candidates.push(box.start + trun.dataOffset); // default-base-is-moof
        candidates.push(box.end + trun.dataOffset);   // legacy implicit base
        candidates.push(trun.dataOffset);             // absolute in segment
      } else if (sequentialCursor !== null) {
        candidates.push(sequentialCursor);
      }
      const start = candidates.find((c) => c >= 0 && inMdat(c, trun.totalSize));
      if (start === undefined) {
        throw fmp4Unsupported(
          'fMP4 segment: audio sample addressing does not land inside ' +
          'an mdat; refusing to guess sample locations');
      }
      trunDataStarts.push(start);
      audioDataParts.push(b.subarray(start, start + trun.totalSize));
      sequentialCursor = start + trun.totalSize;
      sampleCount += trun.count;
      audioSampleBytes += trun.totalSize;
    }

    // Rebuild moof: mfhd + audio traf only. tfhd normalised to
    // default-base-is-moof (base-data-offset field removed); each trun
    // gains/keeps a data-offset field, patched once moof size is known.
    const moofParts = [];
    const patchAt = []; // {offsetInMoof, trunIndex}
    let moofLength = 8; // moof header
    const pushPart = (part) => { moofParts.push(part); moofLength += part.length; };
    for (const child of readMp4Boxes(b, box.body, box.end, 'moof')) {
      if (child.type === 'mfhd') pushPart(b.subarray(child.start, child.end));
    }
    const trafParts = [];
    let trafLength = 8; // traf header
    const pushTraf = (part) => { trafParts.push(part); trafLength += part.length; };
    let trunIndex = 0;
    for (const child of audio.children) {
      if (child.type === 'tfhd') {
        const flags = (audio.tfhdFlags | 0x020000) & ~0x000001;
        pushTraf(mp4Box('tfhd',
          u8(b[child.body], (flags >> 16) & 255, (flags >> 8) & 255, flags & 255),
          u32(audio.trackId),
          b.subarray(audio.tfhdFieldsFrom, child.end)));
      } else if (child.type === 'trun') {
        const trun = audio.truns[trunIndex];
        let rebuilt;
        if (trun.dataOffset !== null) {
          rebuilt = new Uint8Array(b.subarray(child.start, child.end));
        } else {
          rebuilt = new Uint8Array(concatBytes([
            b.subarray(child.start, child.body + 8),
            u32(0), // data-offset placeholder, patched below
            b.subarray(child.body + 8, child.end),
          ]));
          // Box size grew by the inserted field.
          rebuilt.set(u32(rebuilt.length), 0);
        }
        // Ensure data-offset-present. Box layout: size(0-3) type(4-7)
        // version(8) flags(9-11) sample_count(12-15) data_offset(16-19).
        const flags = trun.flags | 0x000001;
        rebuilt[9] = (flags >> 16) & 255;
        rebuilt[10] = (flags >> 8) & 255;
        rebuilt[11] = flags & 255;
        patchAt.push({
          offsetInMoof: moofLength + trafLength + 16, trunIndex,
        });
        trunIndex++;
        pushTraf(rebuilt);
      } else {
        // tfdt and any other audio-traf box (sbgp/sgpd/…) verbatim;
        // senc/saiz/saio already refused above.
        pushTraf(b.subarray(child.start, child.end));
      }
    }
    pushPart(mp4Box('traf', ...trafParts));
    const newMoof = new Uint8Array(mp4Box('moof', ...moofParts));
    // data-offset is relative to the moof start (default-base-is-moof):
    // moof, then the rebuilt mdat header, then this trun's samples.
    let cumulative = 0;
    for (const patch of patchAt) {
      const offset = newMoof.length + 8 + cumulative;
      newMoof.set(u32(offset), patch.offsetInMoof);
      cumulative += audio.truns[patch.trunIndex].totalSize;
    }
    outParts.push(...pendingStyp, newMoof,
      mp4Box('mdat', ...audioDataParts));
    pendingStyp = [];
  }
  if (!sawMoof) {
    throw fmp4Unsupported(
      'fMP4 segment contains no moof fragment; sample layout unknown');
  }
  const bytes = concatBytes(outParts);
  return {
    bytes,
    hasAudio: sampleCount > 0,
    sampleCount,
    audioSampleBytes,
    // Everything not copied out (video trafs, video mdat payload, sidx…)
    // apart from the embedded init, which is returned separately.
    discardedBytes: Math.max(0, b.length - embeddedInitLength - bytes.length),
    droppedMoofs,
    discardedTrafs,
    strippedInitBytes,
    initInfo: info,
    warnings,
  };
}

// extractMuxedFmp4Audio(initBytes|null, segmentBytes|segmentBytes[]) ->
// Whisper-ready audio-only fMP4: stripped init + stripped segments.
// With initBytes null the init is taken from the first segment carrying
// a moov. Throws muxed_fmp4_no_audio when no audio samples survive.
export function extractMuxedFmp4Audio(initInput, segmentInputs) {
  const segments = (Array.isArray(segmentInputs)
    ? segmentInputs : [segmentInputs]).map((s) => asBytes(s));
  let info = initInput ? stripMuxedFmp4Init(initInput) : null;
  const segmentBytes = [];
  const warnings = [];
  let sampleCount = 0, audioSampleBytes = 0, discardedBytes = 0;
  let droppedMoofs = 0;
  for (const segment of segments) {
    const stripped = stripMuxedFmp4Segment(segment, info);
    if (stripped.strippedInitBytes) {
      if (info && (stripped.initInfo.audioTrackId !== info.audioTrackId ||
          stripped.initInfo.codec !== info.codec)) {
        throw fmp4Unsupported(
          'fMP4 init changed to a different audio track mid-stream; ' +
          'refusing to splice incompatible fragments');
      }
      info = stripped.initInfo;
    }
    segmentBytes.push(stripped.bytes);
    sampleCount += stripped.sampleCount;
    audioSampleBytes += stripped.audioSampleBytes;
    discardedBytes += stripped.discardedBytes;
    droppedMoofs += stripped.droppedMoofs;
    for (const w of stripped.warnings) {
      if (!warnings.includes(w)) warnings.push(w);
    }
  }
  if (!info) {
    throw new ExactHlsError('muxed_fmp4_no_init',
      'Muxed fMP4 has no init segment; cannot identify the audio track.');
  }
  if (!sampleCount) {
    throw new ExactHlsError('muxed_fmp4_no_audio',
      'Muxed fMP4 segments contained no audio samples to extract.');
  }
  return {
    bytes: concatBytes([info.bytes, ...segmentBytes]),
    initBytes: info.bytes,
    segmentBytes,
    audioTrackId: info.audioTrackId,
    codec: info.codec,
    hasVideo: info.hasVideo,
    sampleCount,
    audioSampleBytes,
    discardedBytes,
    droppedMoofs,
    outputContainer: 'fmp4',
    mimeType: 'audio/mp4',
    extension: 'm4a',
    whisperReady: true,
    needsTransmux: false,
    warnings,
  };
}

const CONTAINER_MIME = {
  fmp4: {mimeType: 'audio/mp4', extension: 'm4a', whisperReady: true},
  ts: {mimeType: 'video/mp2t', extension: 'ts', whisperReady: false},
  'aac-adts': {mimeType: 'audio/aac', extension: 'aac', whisperReady: false},
  mp3: {mimeType: 'audio/mpeg', extension: 'mp3', whisperReady: true},
  ogg: {mimeType: 'audio/ogg', extension: 'ogg', whisperReady: true},
  unknown: {mimeType: 'application/octet-stream', extension: 'bin', whisperReady: false},
};

// --------------------------------------------------------------- chunk plan

// 2min primer -> 5min -> 10min steady (last schedule entry repeats).
// Chunks tile [startSegment..end] first (primer at the playhead/seek point),
// then backfill [0..startSegment) in reverse order at low priority.
// Boundaries snap to segment ends; each chunk also carries whole-segment
// overlap (default 5s each side) for Whisper stitching by word-midpoint.
export function planChunks(segments, opts = {}) {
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
      while (j < toExclusive && (j === i || dur < target)) {
        dur += segments[j].duration;
        j++;
      }
      out.push({segFrom: i, segTo: j}); // [segFrom, segTo)
      i = j;
    }
    return out;
  };

  const forward = tile(startIdx, segments.length, 0)
    .map((c, k) => ({...c, priority: k === 0 ? 0 : 1, backfill: false}));
  // Backfill tiles before the playhead, nearest-first, plain 5min tiles.
  const backfill = tile(0, startIdx, 1).reverse()
    .map((c) => ({...c, priority: 3, backfill: true}));

  return [...forward, ...backfill].map((c, index) => {
    let ovFrom = c.segFrom, ovDur = 0;
    while (ovFrom > 0 && ovDur < overlapSec) { ovFrom--; ovDur += segments[ovFrom].duration; }
    let ovTo = c.segTo; ovDur = 0;
    while (ovTo < segments.length && ovDur < overlapSec) {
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
    };
  });
}

// ------------------------------------------------------------------ fetching

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const t = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => {
    clearTimeout(t);
    reject(new ExactHlsError('aborted', 'HLS job aborted'));
  }, {once: true});
});

function throwIfAborted(signal) {
  if (signal?.aborted) throw new ExactHlsError('aborted', 'HLS job aborted');
}

// --------------------------------------------------------------------- main

// downloadExactHlsAudio(masterOrMediaUrl, opts) -> {
//   source: {playlistUrl, rendition|null, directMedia, container, ...},
//   durationSec, chunks: [chunkMeta (+blob when retained)],
//   whisperResults: [...]|null, stats, warnings, limitations }
//
// opts:
//   fetch, crypto, signal, headers, credentials ('include' default: signed
//     CDN cookies), concurrency (default 8, clamped 1..8), retries (2),
//   language, minBitrateBps, allowMuxed, muxedOnly (force lowest muxed
//     variant + strip video; implies allowMuxed), allowLive (default false),
//   startTimeSec (playhead/seek: primer chunk starts here),
//   chunkScheduleSec / chunkMode:'quota', overlapSec (5),
//   whisperPipeline (object with enqueueChunk|addChunk|transcribeChunk|
//     processChunk|submitChunk|enqueue|push), maxWhisperInFlight (4),
//   onChunk(chunk) streaming callback, onProgress({fetched,total,bytes}),
//   refreshPlaylist() -> {text,url}|text  (signed-URL re-mint on 401/403),
//   keepBlobs (retain blobs even when a pipeline consumed them),
//   transmuxTs (default true: TS/ADTS -> M4A/MP3 whisper-ready chunks),
//   tsOutput:'m4a'|'adts' (adts = bare .aac, whisperReady:false),
//   onUnsupportedTs:'raw' (return raw TS flagged instead of throwing on
//     AC-3/E-AC-3/Opus/etc; video/scrambled still throw)
export async function downloadExactHlsAudio(url, opts = {}) {
  const fetchFn = opts.fetch || globalThis.fetch?.bind(globalThis);
  if (!fetchFn) throw new ExactHlsError('no_fetch', 'No fetch available');
  const subtle = (opts.crypto || globalThis.crypto)?.subtle;
  // Internal controller: aborting stops segment workers too, so a fatal
  // error (e.g. video track sniffed) never downloads the rest of the file.
  const ctl = new AbortController();
  if (opts.signal?.aborted) ctl.abort();
  else opts.signal?.addEventListener('abort', () => ctl.abort(), {once: true});
  const signal = ctl.signal;
  const concurrency = Math.max(1, Math.min(8, opts.concurrency ?? 8));
  const retries = opts.retries ?? 2;
  const warnings = [];
  const allowMuxed = Boolean(opts.allowMuxed || opts.muxedOnly);
  const stats = {segmentsFetched: 0, bytesFetched: 0, retries: 0, keyFetches: 0,
                 playlistFetches: 0, refreshes: 0, discardedBytes: 0,
                 audioSampleBytes: 0, startedAt: Date.now()};

  const fetchText = async (u, {bypassCache = false} = {}) => {
    throwIfAborted(signal);
    const cache = opts.manifestCache instanceof Map ? opts.manifestCache : null;
    if (cache && !bypassCache && cache.has(u)) {
      const entry = cache.get(u);
      if (entry && typeof entry.then === 'function') {
        try {
          const hit = await entry;
          throwIfAborted(signal);
          return hit;
        } catch {
          if (cache.get(u) === entry) cache.delete(u);
          throwIfAborted(signal);
        }
      } else if (entry && typeof entry.text === 'string') {
        return entry;
      }
    }
    stats.playlistFetches++;
    const p = (async () => {
      const res = await fetchFn(u, {
        headers: opts.headers, credentials: opts.credentials ?? 'include', signal,
      });
      if (!res.ok) {
        throw new ExactHlsError('playlist_http', `Playlist fetch ${res.status}`,
          {status: res.status});
      }
      return {text: await res.text(), url: res.url || u};
    })();
    if (cache && !bypassCache) cache.set(u, p);
    try {
      const result = await p;
      if (cache && !bypassCache) cache.set(u, result);
      return result;
    } catch (err) {
      if (cache && cache.get(u) === p) cache.delete(u);
      throw err;
    }
  };

  // Key/segment/init helpers reference `media` & `activeVariantIndex` below
  // so multi-variant muxed failover can probe variants before bulk download.
  let master = null;
  let rendition = null;
  let media = null;
  let activeVariantIndex = 0;

  // 2) Key cache (AES-128, rotation-aware: keyed by URI).
  const keyCache = new Map();
  const getKey = async (keyUri) => {
    if (!keyCache.has(keyUri)) {
      keyCache.set(keyUri, (async () => {
        if (!subtle) throw new ExactHlsError('no_webcrypto', 'WebCrypto unavailable for AES-128');
        stats.keyFetches++;
        const res = await fetchFn(keyUri, {
          headers: opts.headers, credentials: opts.credentials ?? 'include', signal,
        });
        if (!res.ok) throw new ExactHlsError('key_http', `Key fetch ${res.status}`, {status: res.status});
        const raw = await res.arrayBuffer();
        if (raw.byteLength !== 16) {
          throw new ExactHlsError('bad_key', `AES-128 key is ${raw.byteLength} bytes, expected 16`);
        }
        return subtle.importKey('raw', raw, {name: 'AES-CBC'}, false, ['decrypt']);
      })());
    }
    return keyCache.get(keyUri);
  };

  // Signed-URL refresh: single-flight re-parse, remap segments by index.
  let refreshPromise = null;
  const refreshSegments = () => {
    if (!opts.refreshPlaylist) return Promise.resolve(false);
    if (!refreshPromise) {
      refreshPromise = (async () => {
        stats.refreshes++;
        const fresh = await opts.refreshPlaylist();
        const text = typeof fresh === 'string' ? fresh : fresh.text;
        const freshUrl = typeof fresh === 'string' ? media.url : (fresh.url || media.url);
        let freshMedia;
        if (/#EXT-X-STREAM-INF:|#EXT-X-MEDIA:/.test(text)) {
          const freshMaster = parseMasterPlaylist(text, freshUrl);
          const r = opts.muxedOnly
            ? (selectMuxedVariants(freshMaster)[activeVariantIndex]
              || selectAudioRendition(freshMaster, opts))
            : selectAudioRendition(freshMaster, opts);
          const doc = await fetchText(r.uri, {bypassCache: true});
          freshMedia = parseMediaPlaylist(doc.text, doc.url);
        } else {
          freshMedia = parseMediaPlaylist(text, freshUrl);
        }
        if (freshMedia.segments.length !== media.segments.length) {
          throw new ExactHlsError('refresh_mismatch',
            'Refreshed playlist segment count differs; cannot remap safely');
        }
        media.segments.forEach((s, i) => {
          s.uri = freshMedia.segments[i].uri;
          s.key = freshMedia.segments[i].key;
          s.map = freshMedia.segments[i].map;
        });
        keyCache.clear();
      })().finally(() => { refreshPromise = null; });
    }
    return refreshPromise.then(() => true);
  };

  const fetchBytes = async (uri, byteRange) => {
    let refreshed = false;
    for (let attempt = 0; ; attempt++) {
      throwIfAborted(signal);
      let res;
      try {
        const headers = {...opts.headers};
        if (byteRange) {
          headers.Range = `bytes=${byteRange.offset}-${byteRange.offset + byteRange.length - 1}`;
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
        const maxSegmentBytes = opts.maxSegmentBytes ?? 32 * 1024 * 1024;
        if (byteRange && res.status === 200) {
          const neededEnd = byteRange.offset + byteRange.length;
          if (neededEnd > maxSegmentBytes) {
            await res.body?.cancel?.().catch(() => {});
            throw new ExactHlsError('range_unsupported',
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
            const combined = concatBytes(chunks);
            const sliced = combined.subarray(byteRange.offset, Math.min(combined.length, neededEnd));
            const outBuf = sliced.buffer.slice(sliced.byteOffset, sliced.byteOffset + sliced.byteLength);
            stats.bytesFetched += outBuf.byteLength;
            return outBuf;
          }
          const cl = Number(res.headers?.get?.('content-length'));
          if (Number.isFinite(cl) && cl > maxSegmentBytes) {
            throw new ExactHlsError('range_unsupported',
              `Server returned 200 OK (${cl} bytes) without Range or stream reader support`);
          }
        }
        let buf = await res.arrayBuffer();
        if (byteRange && res.status === 200 && buf.byteLength > byteRange.length) {
          // Server ignored Range: slice the whole-file body (correct bytes,
          // wasted bandwidth — flagged once).
          if (!warnings.includes('range_ignored')) warnings.push('range_ignored');
          buf = buf.slice(byteRange.offset, byteRange.offset + byteRange.length);
        }
        stats.bytesFetched += buf.byteLength;
        return buf;
      }
      if ((res.status === 401 || res.status === 403) && !refreshed &&
          await refreshSegments().catch(() => false)) {
        refreshed = true;
        // uri may have been remapped by the refresh; caller re-reads it.
        throw new ExactHlsError('__refreshed__', 'playlist refreshed');
      }
      const retryable = res.status === 429 || res.status >= 500;
      if (!retryable || attempt >= retries) {
        throw new ExactHlsError('segment_http', `Segment fetch ${res.status}`,
          {status: res.status});
      }
      stats.retries++;
      const retryAfter = Number(res.headers?.get?.('retry-after'));
      await sleep(Number.isFinite(retryAfter) && retryAfter > 0
        ? Math.min(15000, retryAfter * 1000)
        : Math.min(4000, 300 * 2 ** attempt) + Math.random() * 200, signal);
    }
  };

  let initCache = new Map();
  const getInit = (map) => {
    if (!map) return Promise.resolve(null);
    const cacheKey = `${map.uri}|${map.byteRange?.offset ?? ''}|${map.byteRange?.length ?? ''}`;
    if (!initCache.has(cacheKey)) {
      initCache.set(cacheKey, fetchBytes(map.uri, map.byteRange));
    }
    return initCache.get(cacheKey);
  };

  const fetchSegment = async (seg) => {
    let buf;
    try {
      buf = await fetchBytes(seg.uri, seg.byteRange);
    } catch (err) {
      if (err.code !== '__refreshed__') throw err;
      buf = await fetchBytes(seg.uri, seg.byteRange); // remapped URI
    }
    if (seg.key) {
      const key = await getKey(seg.key.uri);
      const iv = seg.key.iv || sequenceIv(seg.sequence);
      try {
        buf = await subtle.decrypt({name: 'AES-CBC', iv}, key, buf);
      } catch (err) {
        throw new ExactHlsError('decrypt_failed',
          `AES-128 decrypt failed for segment ${seg.index} (bad key/IV or ` +
          'byte-range of an encrypted resource)', {cause: err});
      }
    }
    return buf;
  };

  let segmentData = [];
  let containerInfo = null;
  let muxedFmp4 = null;
  let muxedTsState = null;
  let muxInitLock = Promise.resolve();
  let segmentStripStats = [];
  const mapKeyOf = (map) => map
    ? `${map.uri}|${map.byteRange?.offset ?? ''}|${map.byteRange?.length ?? ''}`
    : '';
  const noteStripStats = (index, stripped) => {
    segmentStripStats[index] = {
      discardedBytes: stripped.discardedBytes,
      audioSampleBytes: stripped.audioSampleBytes,
      sampleCount: stripped.sampleCount,
      droppedMoofs: stripped.droppedMoofs,
    };
    stats.discardedBytes += stripped.discardedBytes;
    stats.audioSampleBytes += stripped.audioSampleBytes;
  };
  const checkMuxedInitConsistent = (info) => {
    if (muxedFmp4 && (info.audioTrackId !== muxedFmp4.info.audioTrackId ||
        info.codec !== muxedFmp4.info.codec)) {
      throw fmp4Unsupported(
        'fMP4 init changed to a different audio track mid-playlist; ' +
        'refusing to splice incompatible fragments');
    }
  };
  const muxedInitForMap = async (map) => {
    if (!map) return muxedFmp4.info;
    const key = mapKeyOf(map);
    if (!muxedFmp4.byMap.has(key)) {
      const initBuf = await getInit(map);
      const info = stripMuxedFmp4Init(new Uint8Array(initBuf));
      checkMuxedInitConsistent(info);
      muxedFmp4.byMap.set(key, info);
    }
    return muxedFmp4.byMap.get(key);
  };
  const stripFetchedSegment = async (seg, buf) => {
    if (allowMuxed && !muxedFmp4 && !muxedTsState) {
      let releaseLock;
      const prev = muxInitLock;
      muxInitLock = new Promise((r) => { releaseLock = r; });
      await prev;
      try {
        if (!muxedFmp4 && !muxedTsState) {
          const sniff = sniffContainer(new Uint8Array(buf));
          if (sniff.container === 'fmp4') {
            const stripped = stripMuxedFmp4Segment(new Uint8Array(buf), null);
            muxedFmp4 = {info: stripped.initInfo, byMap: new Map()};
            warnings.push(...stripped.warnings);
            noteStripStats(seg.index, stripped);
            return stripped.bytes;
          }
          if (sniff.container === 'ts') {
            muxedTsState = {};
          }
        }
      } finally {
        releaseLock();
      }
    }
    if (muxedFmp4) {
      const info = await muxedInitForMap(seg.map);
      const stripped = stripMuxedFmp4Segment(new Uint8Array(buf), info);
      if (stripped.strippedInitBytes) {
        checkMuxedInitConsistent(stripped.initInfo);
        muxedFmp4.info = stripped.initInfo;
      }
      noteStripStats(seg.index, stripped);
      return stripped.bytes;
    }
    if (muxedTsState) {
      const stripped = stripMuxedTsSegment(new Uint8Array(buf), muxedTsState, {
        discontinuityBefore: Boolean(seg.discontinuityBefore),
      });
      if (stripped.hasVideo && !allowMuxed) {
        throw new ExactHlsError('video_track_present',
          'MPEG-TS segment contains a video stream; aborting (audio-only rule).');
      }
      noteStripStats(seg.index, stripped);
      return stripped.bytes;
    }
    return buf;
  };

  // 1) Resolve master -> audio/muxed variants (failing over across muxed
  //    variants on playlist/preflight error) or accept direct media playlist.
  const first = await fetchText(url);
  assertPlaylist(first.text, first.url);
  const looksMaster = /#EXT-X-STREAM-INF:|#EXT-X-MEDIA:/.test(first.text);
  let candidateList;
  if (looksMaster) {
    master = parseMasterPlaylist(first.text, first.url);
    if (opts.muxedOnly) {
      candidateList = selectMuxedVariants(master);
      if (!candidateList.length) {
        throw new ExactHlsError('no_muxed_variant',
          'HLS master has no muxed audio+video variant to extract audio from.');
      }
    } else {
      candidateList = [selectAudioRendition(master, opts)];
    }
  } else {
    candidateList = [null];
  }

  let variantError = null;
  let variantResolved = false;
  for (let vi = 0; vi < candidateList.length; vi++) {
    activeVariantIndex = vi;
    rendition = candidateList[vi];
    initCache = new Map();
    containerInfo = null;
    muxedFmp4 = null;
    muxedTsState = null;
    try {
      if (rendition) {
        if (rendition.warning && !warnings.includes(rendition.warning)) {
          warnings.push(rendition.warning);
        }
        const mediaDoc = await fetchText(rendition.uri);
        if (/#EXT-X-STREAM-INF:/.test(mediaDoc.text)) {
          throw new ExactHlsError('nested_master',
            'Audio rendition URI returned another master playlist; refusing to recurse.');
        }
        media = parseMediaPlaylist(mediaDoc.text, mediaDoc.url);
        media.url = mediaDoc.url;
      } else {
        media = parseMediaPlaylist(first.text, first.url);
        warnings.push(allowMuxed
          ? 'direct media playlist: muxed extraction, verified by segment sniff/strip'
          : 'direct media playlist: assumed audio, verified by segment sniff');
      }
      if (!media.segments.length) {
        throw new ExactHlsError('empty_playlist', 'Media playlist has no segments');
      }
      const isVodPlaylist = media.endList || media.playlistType === 'VOD'
        || (opts.allowDvr && (media.durationSec >= 20 || media.segments.length >= 3));
      if (!isVodPlaylist && !opts.allowLive) {
        throw new ExactHlsError('live_playlist',
          'No EXT-X-ENDLIST (live/EVENT): download-ahead impossible; use live captions.');
      }
      if (!media.endList && media.playlistType !== 'VOD' && opts.allowDvr) {
        warnings.push('DVR/sliding playlist without EXT-X-ENDLIST; extracting available window.');
      }
      segmentData = new Array(media.segments.length).fill(null);
      segmentStripStats = new Array(media.segments.length).fill(null);

      // Preflight first non-gap segment / init map:
      // - When allowMuxed=true, verify container and initialize fMP4/TS stripping.
      // - When allowMuxed=false on direct media playlists (!looksMaster), preflight
      //   first non-gap segment / map before bulk download so muxed streams fail fast.
      if (allowMuxed || !looksMaster) {
        const firstMap = media.segments.find((s) => s.map)?.map || null;
        if (firstMap) {
          const initBuf = await getInit(firstMap);
          containerInfo = sniffContainer(new Uint8Array(initBuf));
          if (containerInfo.hasVideo && !allowMuxed) {
            throw new ExactHlsError('video_track_present',
              'HLS init segment contains a video track; aborting (audio-only rule).');
          }
          if (allowMuxed) {
            if (containerInfo.container === 'fmp4') {
              const info = stripMuxedFmp4Init(new Uint8Array(initBuf));
              muxedFmp4 = {info, byMap: new Map([[mapKeyOf(firstMap), info]])};
              warnings.push(...info.warnings);
            } else if (containerInfo.container === 'unknown') {
              throw new ExactHlsError('muxed_unknown_container',
                'Muxed HLS init segment is in an unknown container; ' +
                'refusing to download segments that cannot be stripped.');
            }
          }
        } else {
          const firstSegIdx = media.segments.findIndex((s) => !s.gap);
          if (firstSegIdx !== -1) {
            const seg0 = media.segments[firstSegIdx];
            if (allowMuxed) {
              const buf = await fetchSegment(seg0);
              containerInfo = sniffContainer(new Uint8Array(buf));
              if (containerInfo.container === 'unknown') {
                throw new ExactHlsError('muxed_unknown_container',
                  'Muxed HLS segments are in an unknown container; ' +
                  'refusing to download segments that cannot be stripped.');
              }
              if (containerInfo.container === 'fmp4') {
                const stripped = stripMuxedFmp4Segment(new Uint8Array(buf), null);
                muxedFmp4 = {info: stripped.initInfo, byMap: new Map()};
                warnings.push(...stripped.warnings);
                segmentData[firstSegIdx] = stripped.bytes;
                noteStripStats(firstSegIdx, stripped);
              } else if (containerInfo.container === 'ts') {
                muxedTsState = {};
                const stripped = stripMuxedTsSegment(new Uint8Array(buf), muxedTsState, {
                  discontinuityBefore: Boolean(seg0.discontinuityBefore),
                });
                segmentData[firstSegIdx] = stripped.bytes;
                noteStripStats(firstSegIdx, stripped);
              } else {
                segmentData[firstSegIdx] = buf;
              }
            } else {
              // Direct media playlist with !allowMuxed: probe first non-gap segment
              // (64 KB range when un-ranged and unencrypted, else full segment).
              // If 64 KB probe is inconclusive, fetch full segment before launching workers.
              const probeBuf = (!seg0.byteRange && !seg0.key)
                ? await fetchBytes(seg0.uri, {offset: 0, length: 65536}).catch(() => null)
                : null;
              let sniffBuf = probeBuf || await fetchSegment(seg0);
              let fromFull = !probeBuf;
              containerInfo = sniffContainer(new Uint8Array(sniffBuf));
              if (containerInfo.hasVideo) {
                throw new ExactHlsError('video_track_present',
                  'Fetched audio playlist actually contains a video track; aborting (audio-only rule).');
              }
              if (!fromFull && (containerInfo.container === 'unknown'
                  || (containerInfo.container === 'fmp4' && !containerInfo.hasAudio))) {
                sniffBuf = await fetchSegment(seg0);
                fromFull = true;
                containerInfo = sniffContainer(new Uint8Array(sniffBuf));
                if (containerInfo.hasVideo) {
                  throw new ExactHlsError('video_track_present',
                    'Fetched audio playlist actually contains a video track; aborting (audio-only rule).');
                }
              }
              if (fromFull) segmentData[firstSegIdx] = sniffBuf;
              else containerInfo = null; // allow full chunk-0 sniff once complete segment arrives
            }
          }
        }
      }
      variantResolved = true;
      break;
    } catch (err) {
      variantError = err;
      if (err?.code === 'aborted' || signal.aborted) throw err;
      if (vi + 1 < candidateList.length) {
        warnings.push(`variant ${vi} (${rendition?.codecs || 'unknown'}) failed preflight (${err.code || err.message}); trying next variant`);
      }
    }
  }
  if (!variantResolved) throw variantError;

  opts.onManifest?.({
    variantIndex: activeVariantIndex,
    variantCount: candidateList.length,
    rendition,
    durationSec: media.durationSec,
    segmentCount: media.segments.length,
    container: containerInfo?.container || 'unknown',
    codecs: rendition?.codecs || '',
    endList: media.endList,
    playlistType: media.playlistType || ''
  });

  const gapCount = media.segments.filter((s) => s.gap).length;
  if (gapCount) warnings.push(`${gapCount} EXT-X-GAP segment(s): bytes may be absent, timing kept`);

  const chunks = planChunks(media.segments, opts);

  // Segment fetch order: primer chunk first, then forward, then backfill.
  const segOrder = [];
  const seenSeg = new Set();
  for (const c of chunks) {
    for (let i = c.overlapSegFrom; i < c.overlapSegTo; i++) {
      if (!seenSeg.has(i)) { seenSeg.add(i); segOrder.push(i); }
    }
  }

  let fatal = null;
  const segRefCount = new Array(media.segments.length).fill(0);
  for (const c of chunks) {
    for (let i = c.overlapSegFrom; i < c.overlapSegTo; i++) segRefCount[i]++;
  }
  const MAX_BUFFERED_BYTES = opts.maxBufferedBytes ?? 32 * 1024 * 1024;
  let bufferedSegmentBytes = segmentData.reduce((sum, b) => sum + (b?.byteLength || 0), 0);
  let activeChunkIdx = 0;
  let bpWaiters = [];
  const releaseBackpressure = () => {
    const waiters = bpWaiters;
    bpWaiters = [];
    for (const fn of waiters) fn();
  };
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

  // 3) Worker pool (6-8 parallel) + in-order chunk emission as chunks fill.
  const chunkReady = chunks.map(() => {
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    return {promise, resolve, remaining: 0};
  });
  chunks.forEach((c, ci) => {
    chunkReady[ci].remaining = c.overlapSegTo - c.overlapSegFrom;
  });
  const segToChunks = media.segments.map(() => []);
  chunks.forEach((c, ci) => {
    for (let i = c.overlapSegFrom; i < c.overlapSegTo; i++) segToChunks[i].push(ci);
  });

  let cursor = 0;
  const worker = async () => {
    while (!fatal) {
      if (signal.aborted) { chunkReady.forEach((c) => c.resolve()); releaseBackpressure(); return; }
      const orderIdx = cursor++;
      if (orderIdx >= segOrder.length) return;
      const segIdx = segOrder[orderIdx];
      const seg = media.segments[segIdx];
      try {
        await waitBackpressure(segIdx);
        if (fatal || signal.aborted) { chunkReady.forEach((c) => c.resolve()); releaseBackpressure(); return; }
        if (seg.gap) {
          segmentData[segIdx] = new ArrayBuffer(0);
        } else if (segmentData[segIdx] != null) {
          // Muxed preflight already fetched (and fMP4-stripped) segment 0.
        } else {
          const buf = await fetchSegment(seg);
          // fMP4 muxed: strip video now, before the bytes are retained.
          const stripped = await stripFetchedSegment(seg, buf);
          segmentData[segIdx] = stripped;
          bufferedSegmentBytes += stripped?.byteLength || 0;
        }
        stats.segmentsFetched++;
        opts.onProgress?.({
          fetched: stats.segmentsFetched, total: segOrder.length,
          bytes: stats.bytesFetched,
        });
        for (const ci of segToChunks[segIdx]) {
          if (--chunkReady[ci].remaining === 0) chunkReady[ci].resolve();
        }
      } catch (err) {
        fatal = fatal || err;
        ctl.abort();
        chunkReady.forEach((c) => c.resolve());
        releaseBackpressure();
        return;
      }
    }
  };
  const workers = Array.from({length: Math.min(concurrency, segOrder.length)}, worker);
  const workersDone = Promise.all(workers);

  // 4) Whisper pipeline detection (explicit opt wins, then known globals).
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
  let totalMuxedSamples = 0;
  try {
    for (let ci = 0; ci < chunks.length; ci++) {
      activeChunkIdx = ci;
      releaseBackpressure();
      await chunkReady[ci].promise;
      if (fatal) throw fatal;
      throwIfAborted(signal);
      const plan = chunks[ci];

      // Container sniff + audio-only verification on first chunk.
      const firstSegBuf = segmentData[plan.overlapSegFrom];
      const initBuf = await getInit(media.segments[plan.segFrom].map);
      if (!containerInfo) {
        containerInfo = sniffContainer(new Uint8Array(initBuf || firstSegBuf));
        if (containerInfo.container === 'fmp4' && !initBuf) {
          // fMP4 without EXT-X-MAP: init is inside segment 0; sniff saw it.
        }
        if (containerInfo.hasVideo && !allowMuxed) {
          throw new ExactHlsError('video_track_present',
            'Fetched audio rendition actually contains a video track/stream; ' +
            'aborting (audio-only rule).');
        }
        if (allowMuxed && containerInfo.container === 'unknown') {
          throw new ExactHlsError('muxed_unknown_container',
            'Muxed HLS segments are in an unknown container; ' +
            'refusing to emit a chunk that may contain video.');
        }
        if (!containerInfo.hasAudio && containerInfo.container !== 'unknown') {
          warnings.push(`no audio stream detected in ${containerInfo.container} sniff`);
        }
      }
      let meta = CONTAINER_MIME[containerInfo.container];

      // Muxed fMP4 segments were stripped in the worker; the chunk gets
      // the stripped (audio-only) init, never the original moov.
      const chunkInitInfo = muxedFmp4
        ? (muxedFmp4.byMap.get(mapKeyOf(media.segments[plan.segFrom].map)) ||
           muxedFmp4.info)
        : null;
      const parts = [];
      if (chunkInitInfo) parts.push(chunkInitInfo.bytes);
      else if (initBuf) parts.push(initBuf);
      let byteLength = chunkInitInfo
        ? chunkInitInfo.bytes.length : (initBuf?.byteLength ?? 0);
      let discontinuity = false;
      const discontinuityIndices = new Set();
      const segmentBuffers = [];
      for (let i = plan.overlapSegFrom; i < plan.overlapSegTo; i++) {
        if (media.segments[i].discontinuityBefore && i > plan.overlapSegFrom) {
          discontinuity = true;
          discontinuityIndices.add(segmentBuffers.length);
        }
        if (segmentData[i]?.byteLength) {
          parts.push(segmentData[i]);
          segmentBuffers.push(new Uint8Array(segmentData[i]));
        }
        byteLength += segmentData[i]?.byteLength ?? 0;
      }
      // Source size includes the discarded video bytes, so callers can
      // see the real download cost of the muxed rung.
      let chunkDiscardedBytes = 0, chunkAudioSampleBytes = 0;
      let chunkSampleCount = 0;
      for (let i = plan.overlapSegFrom; i < plan.overlapSegTo; i++) {
        chunkDiscardedBytes += segmentStripStats[i]?.discardedBytes || 0;
        chunkAudioSampleBytes += segmentStripStats[i]?.audioSampleBytes || 0;
        chunkSampleCount += segmentStripStats[i]?.sampleCount || 0;
      }
      const sourceByteLength = byteLength + chunkDiscardedBytes;

      // TS / raw-ADTS chunks are transmuxed to a Groq-accepted container
      // (AAC -> M4A, MPEG audio -> MP3). This also re-checks every chunk
      // for a video stream the first-segment sniff may have missed.
      let transmux = null;
      let chunkOpusPackets = null;
      let skipEmptyChunk = false;
      if (muxedFmp4) {
        if (!chunkSampleCount) {
          warnings.push(`chunk ${plan.index}: muxed fMP4 segments contained no audio samples (skipping empty bumper)`);
          skipEmptyChunk = true;
        } else {
          totalMuxedSamples += chunkSampleCount;
          meta = {mimeType: 'audio/mp4', extension: 'm4a', whisperReady: true};
          transmux = {
            outputContainer: 'fmp4', codec: chunkInitInfo.codec,
            hasVideo: containerInfo.hasVideo,
            audioTrackId: chunkInitInfo.audioTrackId,
            discardedBytes: chunkDiscardedBytes,
            audioSampleBytes: chunkAudioSampleBytes,
            sampleCount: chunkSampleCount, warnings: [],
          };
        }
      } else if (allowMuxed && containerInfo.container === 'fmp4') {
        // Preflight could not settle the container (gap first segment,
        // no init map): strip at chunk assembly instead. Still audio
        // only in the blob; encrypted/unknown refuse coded.
        const extraction = extractMuxedFmp4Audio(
          initBuf ? new Uint8Array(initBuf) : null, segmentBuffers);
        meta = {mimeType: extraction.mimeType,
          extension: extraction.extension, whisperReady: true};
        transmux = {...extraction, bytes: undefined, segmentBytes: undefined,
          initBytes: undefined};
        parts.length = 0;
        parts.push(extraction.bytes);
        byteLength = extraction.bytes.length;
      }
      if (!transmux && (allowMuxed || !initBuf) &&
          (allowMuxed || opts.transmuxTs !== false) &&
          (containerInfo.container === 'ts' ||
           containerInfo.container === 'aac-adts')) {
        try {
          transmux = containerInfo.container === 'ts'
            ? transmuxTsAudio(segmentBuffers, {
                allowMuxed, output: opts.tsOutput,
                preferredLanguage: opts.language,
                allowOpusPackets: Boolean(opts.allowOpusPackets),
                discontinuityIndices,
              })
            : transmuxAdtsAudio(segmentBuffers, {output: opts.tsOutput});
        } catch (err) {
          // Raw fallback would hand back muxed TS with video in it:
          // never on the allowMuxed path.
          if (allowMuxed || opts.onUnsupportedTs !== 'raw' ||
              !['unsupported_ts_audio_codec', 'ts_no_audio_stream',
                'ts_no_audio_frames', 'no_audio_frames', 'unsupported_latm',
                'unsupported_aac_object_type', 'unsupported_aac_config']
                .includes(err.code)) {
            throw err;
          }
          warnings.push(`chunk ${plan.index}: ${err.message} ` +
            '(returning raw chunk, whisperReady=false)');
        }
        if (transmux) {
          meta = {mimeType: transmux.mimeType, extension: transmux.extension,
            whisperReady: transmux.whisperReady};
          parts.length = 0;
          parts.push(transmux.bytes);
          byteLength = transmux.bytes.length;
          if (transmux.opusPackets) chunkOpusPackets = transmux.opusPackets;
          for (const w of transmux.warnings) {
            const tagged = `chunk ${plan.index}: ${w}`;
            if (!warnings.includes(tagged)) warnings.push(tagged);
          }
          const planDuration = plan.endSec - plan.startSec;
          if (planDuration > 0 &&
              Math.abs(transmux.durationSec - planDuration) >
                Math.max(2, planDuration * 0.1)) {
            warnings.push(`chunk ${plan.index}: transmuxed audio is ` +
              `${transmux.durationSec.toFixed(1)}s vs playlist ` +
              `${planDuration.toFixed(1)}s (gaps/dropped frames?)`);
          }
        }
      }
      if (!skipEmptyChunk) {
        const blob = new Blob(parts, {type: meta.mimeType});
        const chunk = {
          index: plan.index,
          priority: plan.priority,
          backfill: plan.backfill,
          coreStartSec: plan.coreStartSec,
          coreEndSec: plan.coreEndSec,
          startSec: plan.startSec,       // includes overlap
          endSec: plan.endSec,           // includes overlap
          overlapBeforeSec: plan.overlapBeforeSec,
          overlapAfterSec: plan.overlapAfterSec,
          durationSec: plan.endSec - plan.startSec,
          segmentFrom: plan.segFrom,
          segmentTo: plan.segTo - 1,
          blob,
          byteLength,
          sourceByteLength,
          mimeType: meta.mimeType,
          extension: meta.extension,
          container: containerInfo.container, // source container
          outputContainer: transmux?.outputContainer ?? containerInfo.container,
          codec: transmux?.codec ?? null,
          // Transmux metadata without the bytes (already in blob).
          transmux: transmux ? {...transmux, bytes: undefined, warnings: undefined} : null,
          // Muxed-extraction accounting (null on the pure-audio path):
          // video bytes downloaded and discarded for this chunk.
          muxedExtraction: allowMuxed ? {
            hasVideo: Boolean(containerInfo.hasVideo),
            // fMP4 strip counts discarded bytes exactly; TS demux does
            // not, so source-minus-output (video + TS overhead) is used.
            discardedBytes: transmux?.discardedBytes ??
              (transmux ? Math.max(0, sourceByteLength - byteLength)
                : chunkDiscardedBytes),
            audioSampleBytes: transmux?.audioSampleBytes ??
              chunkAudioSampleBytes,
            sampleCount: transmux?.sampleCount ?? chunkSampleCount,
          } : null,
          whisperReady: meta.whisperReady,
          needsTransmux: !meta.whisperReady,
          ...(chunkOpusPackets ? {opusPackets: chunkOpusPackets} : {}),
          discontinuityInside: discontinuity,
          filename: `chunk-${String(plan.index).padStart(3, '0')}-` +
            `${Math.round(plan.startSec)}s.${meta.extension}`,
        };
        if (!meta.whisperReady && ci === 0) {
          warnings.push(`${containerInfo.container} chunks are not ` +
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
      }

      // Release segment buffers once all referencing chunks (including backfill) finish.
      for (let i = plan.overlapSegFrom; i < plan.overlapSegTo; i++) {
        if (--segRefCount[i] <= 0 && segmentData[i] != null) {
          bufferedSegmentBytes = Math.max(0, bufferedSegmentBytes - (segmentData[i].byteLength || 0));
          segmentData[i] = null;
        }
      }
      releaseBackpressure();
    }
    if (muxedFmp4 && totalMuxedSamples === 0) {
      throw new ExactHlsError('muxed_fmp4_no_audio',
        'Muxed fMP4 segments contained no audio samples to extract.');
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
  return {
    source: {
      playlistUrl: url,
      mediaPlaylistUrl: media.url,
      rendition,
      directMedia: !rendition,
      container: containerInfo?.container ?? 'unknown',
      muxed: Boolean(allowMuxed &&
        (rendition?.kind === 'muxed-variant' || containerInfo?.hasVideo)),
      audioTrackId: muxedFmp4?.info.audioTrackId ?? null,
      codec: muxedFmp4?.info.codec ?? null,
      encrypted: media.segments.some((s) => s.key),
      targetDuration: media.targetDuration,
    },
    durationSec: media.durationSec,
    segmentCount: media.segments.length,
    chunks: outChunks,
    whisperResults,
    handedToWhisper: Boolean(pipelineMethod),
    stats,
    warnings,
    limitations: LIMITATIONS,
  };
}

// ------------------------------------------------------- subtitle rendition
// Docs-20 #4: HLS SUBTITLES rendition (segmented WebVTT/TTML). Zero audio
// download, works on DRM video (native subs are the DRM path). The master
// parser already records TYPE=SUBTITLES renditions; this selects one,
// fetches its media playlist + segments (AES-128 identity keys decrypted
// like the audio rung; SAMPLE-AES/DRM keys are refused by
// parseMediaPlaylist), and parses cues per segment. A direct subtitle
// media playlist (no master) is accepted too — sniffed subtitle playlists
// classify as 'hls' candidates.
//
// Cue timing: HLS WebVTT cue times are normally on the playlist timeline
// already. Some packagers emit segment-relative times; those are detected
// per segment (all cues end within the segment duration while the segment
// starts well past it) and shifted by the segment start. X-TIMESTAMP-MAP
// MPEGTS offsets are NOT applied (cue times in such segments are already
// presentation times in practice); a packager that relies on the map for
// absolute timing will misalign — stated honestly, not guessed at.

const baseLang = (value) => String(value || '').toLowerCase().split('-')[0];

// Pick the subtitle rendition to translate from: a track already in the
// target language wins (no translation needed), then an explicit source
// language, then DEFAULT, then AUTOSELECT. Forced-narrative tracks are
// last resort only (they cover a few lines, not the dialogue).
export function selectSubtitleRenditions(master, opts = {}) {
  const {language = '', targetLanguage = ''} = opts;
  const subs = (master?.media || []).filter(
    (r) => r.type === 'SUBTITLES' && r.uri);
  if (!subs.length) return [];
  const rank = (r) => [
    r.forced ? 1 : 0,
    targetLanguage && baseLang(r.language) === baseLang(targetLanguage) ? 0 : 1,
    language && baseLang(r.language) === baseLang(language) ? 0 : 1,
    r.isDefault ? 0 : 1,
    r.autoselect ? 0 : 1
  ];
  return [...subs].sort((a, b) => {
    const ra = rank(a);
    const rb = rank(b);
    for (let i = 0; i < ra.length; i += 1) {
      if (ra[i] !== rb[i]) return ra[i] - rb[i];
    }
    return 0;
  });
}

export function selectSubtitleRendition(master, opts = {}) {
  return selectSubtitleRenditions(master, opts)[0] || null;
}

// Minimal WebVTT cue parser (fallback when the caller does not inject
// media-sniff.mjs parseSubtitleCues, which also handles TTML/ASS/SRT).
export function parseWebVttCues(text) {
  const cues = [];
  const time = (value) => {
    const m = /^(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{1,3})$/.exec(value.trim());
    if (!m) return null;
    return (Number(m[1] || 0) * 3600) + (Number(m[2]) * 60)
      + Number(m[3]) + (Number(m[4].padEnd(3, '0')) / 1000);
  };
  for (const block of String(text || '').replace(/^\uFEFF/, '').split(/\r?\n[ \t]*\r?\n/)) {
    const trimmedBlock = block.trim();
    if (!trimmedBlock || /^(?:NOTE|STYLE|REGION)(?:[\s:]|$)/i.test(trimmedBlock)) continue;
    const lines = block.split(/\r?\n/).filter((line) => line.trim());
    const timingAt = lines.findIndex((line) => line.includes('-->'));
    if (timingAt === -1) continue;
    const [rawStart, rawEnd] = lines[timingAt].split('-->');
    const start = time(rawStart);
    const end = time(String(rawEnd || '').trim().split(/\s+/)[0]);
    const body = lines.slice(timingAt + 1).join(' ')
      .replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
    if (start === null || end === null || end <= start || !body) continue;
    cues.push({start, end, text: body});
  }
  return cues;
}

/**
 * downloadExactHlsSubtitles(url, opts) -> {
 *   cues: [{start, end, text}], language, durationSec, segmentCount,
 *   rendition|null, directMedia }
 * opts: fetch, crypto, signal, headers, credentials, concurrency (8),
 *   language, targetLanguage, parseCues(text)->cues (injected subtitle
 *   parser; WebVTT-only fallback built in), maxSegments (2000),
 *   maxTotalBytes (16MiB), maxCues (20000)
 * Throws coded ExactHlsError: no_hls_subtitle_rendition,
 * hls_subtitle_empty, hls_subtitle_too_large, live_playlist,
 * playlist_http / segment_http (with .status), not_hls, aborted,
 * plus parseMediaPlaylist's DRM/encryption codes.
 */
export async function downloadExactHlsSubtitles(url, opts = {}) {
  const fetchFn = opts.fetch || globalThis.fetch?.bind(globalThis);
  if (!fetchFn) throw new ExactHlsError('no_fetch', 'No fetch available');
  const subtle = (opts.crypto || globalThis.crypto)?.subtle;
  const signal = opts.signal;
  const parseCues = typeof opts.parseCues === 'function'
    ? opts.parseCues : parseWebVttCues;
  const maxSegments = Math.min(2000, Math.max(1, opts.maxSegments ?? 2000));
  const maxTotalBytes = opts.maxTotalBytes ?? 16 * 1024 * 1024;
  const maxCues = opts.maxCues ?? 20000;
  const concurrency = Math.max(1, Math.min(8, opts.concurrency ?? 8));

  const fetchText = async (u) => {
    throwIfAborted(signal);
    const cache = opts.manifestCache instanceof Map ? opts.manifestCache : null;
    if (cache && cache.has(u)) {
      const entry = cache.get(u);
      if (entry && typeof entry.then === 'function') {
        try {
          const hit = await entry;
          throwIfAborted(signal);
          return hit;
        } catch {
          if (cache.get(u) === entry) cache.delete(u);
          throwIfAborted(signal);
        }
      } else if (entry && typeof entry.text === 'string') {
        return entry;
      }
    }
    const p = (async () => {
      const res = await fetchFn(u, {
        headers: opts.headers, credentials: opts.credentials ?? 'include', signal
      });
      if (!res.ok) {
        throw new ExactHlsError('playlist_http',
          `Playlist fetch ${res.status}`, {status: res.status});
      }
      return {text: await res.text(), url: res.url || u};
    })();
    if (cache) cache.set(u, p);
    try {
      const result = await p;
      if (cache) cache.set(u, result);
      return result;
    } catch (err) {
      if (cache && cache.get(u) === p) cache.delete(u);
      throw err;
    }
  };

  const first = await fetchText(url);
  assertPlaylist(first.text, first.url);
  let renditionCandidates = [null];
  if (/#EXT-X-STREAM-INF:|#EXT-X-MEDIA:/.test(first.text)) {
    const master = parseMasterPlaylist(first.text, first.url);
    const ranked = selectSubtitleRenditions(master, opts).slice(0, 3);
    if (!ranked.length) {
      throw new ExactHlsError('no_hls_subtitle_rendition',
        'HLS master has no SUBTITLES rendition with a URI.');
    }
    renditionCandidates = ranked;
  }

  // AES-128 identity-key decrypt, same contract as the audio rung.
  const keyCache = new Map();
  const getKey = async (keyUri) => {
    if (!keyCache.has(keyUri)) {
      keyCache.set(keyUri, (async () => {
        if (!subtle) throw new ExactHlsError('no_webcrypto', 'WebCrypto unavailable for AES-128');
        const res = await fetchFn(keyUri, {
          headers: opts.headers, credentials: opts.credentials ?? 'include', signal
        });
        if (!res.ok) {
          throw new ExactHlsError('key_http', `Key fetch ${res.status}`,
            {status: res.status});
        }
        const raw = await res.arrayBuffer();
        if (raw.byteLength !== 16) {
          throw new ExactHlsError('bad_key',
            `AES-128 key is ${raw.byteLength} bytes, expected 16`);
        }
        return subtle.importKey('raw', raw, {name: 'AES-CBC'}, false, ['decrypt']);
      })());
    }
    return keyCache.get(keyUri);
  };

  let lastSubError = null;
  for (const rendition of renditionCandidates) {
    try {
      let media = null;
      if (rendition) {
        const doc = await fetchText(rendition.uri);
        if (/#EXT-X-STREAM-INF:/.test(doc.text)) {
          throw new ExactHlsError('nested_master',
            'Subtitle rendition URI returned another master playlist; refusing to recurse.');
        }
        media = parseMediaPlaylist(doc.text, doc.url);
        media.url = doc.url;
      } else {
        // Direct media playlist: only usable here if its segments are
        // subtitle files (an audio media playlist yields no cues and the
        // rung fails honestly as hls_subtitle_empty).
        media = parseMediaPlaylist(first.text, first.url);
        media.url = first.url;
      }
      if (!media.segments.length) {
        throw new ExactHlsError('empty_playlist', 'Subtitle playlist has no segments');
      }
      if (!media.endList && !opts.allowLive) {
        throw new ExactHlsError('live_playlist',
          'No EXT-X-ENDLIST (live/EVENT): exact subtitle file cannot be prepared ahead.');
      }
      if (media.segments.length > maxSegments) {
        throw new ExactHlsError('hls_subtitle_too_large',
          `Subtitle rendition has ${media.segments.length} segments (cap ${maxSegments}).`);
      }

      let totalBytes = 0;
      const fetchSegmentText = async (segment) => {
        throwIfAborted(signal);
        const headers = {...opts.headers};
        if (segment.byteRange) {
          headers.Range = `bytes=${segment.byteRange.offset}-`
            + `${segment.byteRange.offset + segment.byteRange.length - 1}`;
        }
        const res = await fetchFn(segment.uri, {
          headers, credentials: opts.credentials ?? 'include', signal
        });
        if (!res.ok) {
          throw new ExactHlsError('segment_http',
            `Subtitle segment fetch ${res.status}`,
            {status: res.status});
        }
        let bytes = new Uint8Array(await res.arrayBuffer());
        totalBytes += bytes.length;
        if (totalBytes > maxTotalBytes) {
          throw new ExactHlsError('hls_subtitle_too_large',
            `Subtitle rendition exceeds ${maxTotalBytes} bytes.`);
        }
        if (segment.key) {
          const key = await getKey(segment.key.uri);
          const iv = segment.key.iv || sequenceIv(segment.sequence);
          try {
            bytes = new Uint8Array(await subtle.decrypt(
              {name: 'AES-CBC', iv}, key, bytes));
          } catch {
            throw new ExactHlsError('decrypt_failed',
              'Subtitle segment AES-128 decrypt failed.');
          }
        }
        return new TextDecoder().decode(bytes);
      };

      const perSegment = new Array(media.segments.length);
      let cursor = 0;
      let fatal = null;
      const workers = Array.from(
        {length: Math.min(concurrency, media.segments.length)}, async () => {
          while (!fatal && cursor < media.segments.length) {
            const index = cursor;
            cursor += 1;
            try {
              perSegment[index] = await fetchSegmentText(media.segments[index]);
            } catch (error) {
              fatal = fatal || error;
            }
          }
        });
      await Promise.all(workers);
      if (fatal) throw fatal;

      const cues = [];
      const seen = new Set();
      media.segments.forEach((segment, index) => {
        let segmentCues = [];
        try { segmentCues = parseCues(perSegment[index]) || []; } catch { segmentCues = []; }
        segmentCues = segmentCues.filter((cue) => cue
          && Number.isFinite(cue.start) && Number.isFinite(cue.end)
          && cue.end > cue.start && String(cue.text || '').trim());
        if (!segmentCues.length) return;
        const maxEnd = Math.max(...segmentCues.map((cue) => cue.end));
        const minStart = Math.min(...segmentCues.map((cue) => cue.start));
        const shift = segment.startSec >= segment.duration * 0.9
          && minStart <= segment.duration * 0.5
          && maxEnd <= segment.duration + 2 ? segment.startSec : 0;
        for (const cue of segmentCues) {
          const start = Math.round((cue.start + shift) * 1000) / 1000;
          const end = Math.round((cue.end + shift) * 1000) / 1000;
          const text = String(cue.text).replace(/\s+/g, ' ').trim();
          const key = `${start}|${end}|${text}`;
          if (seen.has(key)) continue;
          seen.add(key);
          cues.push({start, end, text});
          if (cues.length >= maxCues) break;
        }
      });
      cues.sort((a, b) => a.start - b.start || a.end - b.end);
      if (!cues.length) {
        throw new ExactHlsError('hls_subtitle_empty',
          'HLS subtitle rendition produced no cues.');
      }
      return {
        cues: cues.slice(0, maxCues),
        language: rendition?.language || '',
        durationSec: media.durationSec,
        segmentCount: media.segments.length,
        rendition: rendition ? {
          name: rendition.name, language: rendition.language,
          groupId: rendition.groupId, forced: rendition.forced,
          isDefault: rendition.isDefault
        } : null,
        directMedia: !rendition
      };
    } catch (err) {
      if (err?.code === 'aborted' || signal?.aborted) throw err;
      lastSubError = err;
    }
  }
  throw lastSubError;
}

// --------------------------------------------------- lightweight chunk split
// Frame/fragment-level splitting for oversized (>23MB) chunks so Groq upload
// limits are respected without AudioContext.decodeAudioData (which rejects
// AC-3/E-AC-3 in Chromium and needlessly re-encodes AAC/MP3/fMP4).
function partitionSplitItems(items, {
  maxSliceBytes = 18 * 1024 * 1024,
  maxUploadBytes = 22.5 * 1024 * 1024,
  overheadBytes = 0,
  overlapSec = 5,
  totalDurationSec = 0,
} = {}) {
  if (!items?.length) return null;
  const rawDur = items.reduce((sum, it) => sum + (it.durationSec || 0), 0);
  if (!(rawDur > 0)) return null;
  const scale = totalDurationSec > 0 ? totalDurationSec / rawDur : 1;
  const cumTime = new Array(items.length + 1);
  cumTime[0] = 0;
  for (let i = 0; i < items.length; i += 1) {
    cumTime[i + 1] = cumTime[i] + items[i].durationSec * scale;
  }
  const coreSlices = [];
  let i = 0;
  while (i < items.length) {
    if (overheadBytes + items[i].size > maxUploadBytes) return null;
    let j = i;
    let bytes = overheadBytes;
    while (j < items.length && (j === i || bytes + items[j].size <= maxSliceBytes)) {
      bytes += items[j].size;
      j += 1;
    }
    coreSlices.push({coreFrom: i, coreTo: j});
    i = j;
  }
  if (coreSlices.length < 2) return null;
  return coreSlices.map((slice) => {
    let ovFrom = slice.coreFrom;
    let ovTo = slice.coreTo;
    let bytes = overheadBytes;
    for (let k = ovFrom; k < ovTo; k += 1) bytes += items[k].size;
    while (ovFrom > 0 && (cumTime[slice.coreFrom] - cumTime[ovFrom - 1]) < overlapSec) {
      if (bytes + items[ovFrom - 1].size > maxUploadBytes) break;
      ovFrom -= 1;
      bytes += items[ovFrom].size;
    }
    while (ovTo < items.length && (cumTime[ovTo] - cumTime[slice.coreTo]) < overlapSec) {
      if (bytes + items[ovTo].size > maxUploadBytes) break;
      bytes += items[ovTo].size;
      ovTo += 1;
    }
    return {
      ...slice,
      ovFrom,
      ovTo,
      sliceStartRel: cumTime[ovFrom],
      sliceEndRel: cumTime[ovTo],
      coreStartRel: cumTime[slice.coreFrom],
      coreEndRel: cumTime[slice.coreTo],
    };
  });
}

function buildM4aSliceWithStsd(stsdBytes, timescale, channels, samples) {
  const deltas = samples.map((s) => s.samples);
  const totalSamples = deltas.reduce((a, b) => a + b, 0);
  const durationMs = Math.round((totalSamples / timescale) * 1000);
  const matrix = concatBytes([u32(0x00010000), u32(0), u32(0), u32(0),
    u32(0x00010000), u32(0), u32(0), u32(0), u32(0x40000000)]);
  const mvhd = fullBox('mvhd', 0, 0, u32(0), u32(0), u32(1000), u32(durationMs),
    u32(0x00010000), u16(0x0100), u16(0), u32(0), u32(0), matrix,
    new Uint8Array(24), u32(2));
  const tkhd = fullBox('tkhd', 0, 7, u32(0), u32(0), u32(1), u32(0),
    u32(durationMs), u32(0), u32(0), u16(0), u16(0), u16(0x0100), u16(0),
    matrix, u32(0), u32(0));
  const mdhd = fullBox('mdhd', 0, 0, u32(0), u32(0), u32(timescale),
    u32(totalSamples), u16(0x55c4), u16(0));
  const hdlr = fullBox('hdlr', 0, 0, u32(0), ascii('soun'),
    u32(0), u32(0), u32(0), ascii('SoundHandler\0'));
  const smhd = fullBox('smhd', 0, 0, u16(0), u16(0));
  const dinf = mp4Box('dinf', fullBox('dref', 0, 0, u32(1), fullBox('url ', 0, 1)));
  const sttsEntries = [];
  for (const d of deltas) {
    const last = sttsEntries[sttsEntries.length - 1];
    if (last && last.delta === d) last.count += 1;
    else sttsEntries.push({count: 1, delta: d});
  }
  const stts = fullBox('stts', 0, 0, u32(sttsEntries.length),
    ...sttsEntries.flatMap((e) => [u32(e.count), u32(e.delta)]));
  const stsc = fullBox('stsc', 0, 0, u32(1), u32(1), u32(samples.length), u32(1));
  const stsz = fullBox('stsz', 0, 0, u32(0), u32(samples.length),
    ...samples.map((s) => u32(s.size)));
  const makeMoov = (chunkOffset) => mp4Box('moov', mvhd, mp4Box('trak', tkhd,
    mp4Box('mdia', mdhd, hdlr, mp4Box('minf', smhd, dinf,
      mp4Box('stbl', stsdBytes, stts, stsc, stsz,
        fullBox('stco', 0, 0, u32(1), u32(chunkOffset)))))));
  const ftyp = mp4Box('ftyp', ascii('M4A '), u32(0),
    ascii('M4A '), ascii('mp42'), ascii('isom'));
  const moovSize = makeMoov(0).length;
  const moov = makeMoov(ftyp.length + moovSize + 8);
  const mdat = mp4Box('mdat', ...samples.map((s) => s.data));
  return concatBytes([ftyp, moov, mdat]);
}

function splitMp4ContainerBytes(b, opts) {
  let top;
  try { top = readMp4Boxes(b, 0, b.length, 'split-mp4'); } catch { return null; }
  const hasMoof = top.some((x) => x.type === 'moof');
  const moov = top.find((x) => x.type === 'moov');
  if (!moov) return null;

  if (hasMoof) {
    let initInfo;
    try {
      const ftyp = top.find((x) => x.type === 'ftyp');
      const initRaw = ftyp
        ? concatBytes([b.subarray(ftyp.start, ftyp.end), b.subarray(moov.start, moov.end)])
        : b.subarray(moov.start, moov.end);
      initInfo = stripMuxedFmp4Init(initRaw);
    } catch { return null; }
    const timescale = initInfo.timescale || 48000;
    const fragments = [];
    let stypParts = [];
    for (let idx = 0; idx < top.length; idx += 1) {
      const box = top[idx];
      if (box.type === 'styp') {
        stypParts.push(b.subarray(box.start, box.end));
        continue;
      }
      if (box.type !== 'moof') {
        if (box.type !== 'mdat') stypParts = [];
        continue;
      }
      let endIdx = idx + 1;
      while (endIdx < top.length && top[endIdx].type === 'mdat') endIdx += 1;
      const fragEnd = top[endIdx - 1].end;
      const fragParts = [...stypParts, b.subarray(box.start, fragEnd)];
      stypParts = [];
      idx = endIdx - 1;
      const rawFrag = fragParts.length === 1 ? fragParts[0] : concatBytes(fragParts);
      let stripped;
      try { stripped = stripMuxedFmp4Segment(rawFrag, initInfo); } catch { return null; }
      if (!stripped.bytes?.length) continue;
      // Compute duration from the rebuilt moof's audio traf.
      let fragUnits = 0;
      try {
        const fragTop = readMp4Boxes(stripped.bytes, 0, stripped.bytes.length, 'frag');
        for (const m of fragTop.filter((x) => x.type === 'moof')) {
          for (const traf of mp4ChildBoxes(stripped.bytes, m, 'traf')) {
            const parsed = parseFmp4Traf(stripped.bytes, traf, initInfo.trexByTrack);
            if (!parsed || parsed.trackId !== initInfo.audioTrackId) continue;
            for (const trun of parsed.truns) {
              if (trun.flags & 0x000100) {
                const body = trun.box.body;
                let p = body + 8 + ((trun.flags & 0x000001) ? 4 : 0) + ((trun.flags & 0x000004) ? 4 : 0);
                const stride = 4 + ((trun.flags & 0x000200) ? 4 : 0) +
                  ((trun.flags & 0x000400) ? 4 : 0) + ((trun.flags & 0x000800) ? 4 : 0);
                for (let s = 0; s < trun.count && p + 4 <= trun.box.end; s += 1) {
                  fragUnits += u32atBytes(stripped.bytes, p);
                  p += stride;
                }
              } else {
                fragUnits += (parsed.defaultDuration || 1024) * trun.count;
              }
            }
          }
        }
      } catch { return null; }
      const durationSec = fragUnits > 0 ? fragUnits / timescale : 0.02;
      fragments.push({bytes: stripped.bytes, size: stripped.bytes.length, durationSec});
    }
    const plan = partitionSplitItems(fragments, {
      ...opts,
      overheadBytes: initInfo.bytes.length,
    });
    if (!plan) return null;
    return plan.map((s) => ({
      ...s,
      bytes: concatBytes([initInfo.bytes, ...fragments.slice(s.ovFrom, s.ovTo).map((f) => f.bytes)]),
      mimeType: 'audio/mp4',
      extension: 'm4a',
    }));
  }

  // Non-fragmented M4A/MP4 (moov + mdat with stbl sample tables).
  let soundTrak = null;
  let timescale = 0;
  for (const trak of mp4ChildBoxes(b, moov, 'trak')) {
    const mdia = mp4ChildBox(b, trak, 'mdia');
    const hdlr = mdia && mp4ChildBox(b, mdia, 'hdlr');
    const mdhd = mdia && mp4ChildBox(b, mdia, 'mdhd');
    if (!hdlr || !mdhd || hdlr.body + 12 > hdlr.end) continue;
    const handler = String.fromCharCode(...b.subarray(hdlr.body + 8, hdlr.body + 12));
    if (handler !== 'soun') continue;
    const at = mdhd.body + 4 + (b[mdhd.body] === 1 ? 16 : 8);
    if (at + 4 > mdhd.end) continue;
    timescale = u32atBytes(b, at) || 0;
    soundTrak = {trak, mdia};
    break;
  }
  if (!soundTrak || !timescale) return null;
  const minf = mp4ChildBox(b, soundTrak.mdia, 'minf');
  const stbl = minf && mp4ChildBox(b, minf, 'stbl');
  if (!stbl) return null;
  const stsd = mp4ChildBox(b, stbl, 'stsd');
  const stts = mp4ChildBox(b, stbl, 'stts');
  const stsc = mp4ChildBox(b, stbl, 'stsc');
  const stsz = mp4ChildBox(b, stbl, 'stsz');
  const stco = mp4ChildBox(b, stbl, 'stco');
  const co64 = !stco ? mp4ChildBox(b, stbl, 'co64') : null;
  if (!stsd || !stts || !stsc || !stsz || (!stco && !co64)) return null;

  const sampleSizeDefault = u32atBytes(b, stsz.body + 4);
  const sampleCount = u32atBytes(b, stsz.body + 8);
  if (!sampleCount) return null;
  const sizes = new Array(sampleCount);
  if (sampleSizeDefault > 0) {
    sizes.fill(sampleSizeDefault);
  } else {
    if (stsz.body + 12 + sampleCount * 4 > stsz.end) return null;
    for (let i = 0; i < sampleCount; i += 1) {
      sizes[i] = u32atBytes(b, stsz.body + 12 + i * 4);
    }
  }

  const deltas = new Array(sampleCount);
  const sttsCount = u32atBytes(b, stts.body + 4);
  let di = 0;
  for (let i = 0; i < sttsCount && di < sampleCount; i += 1) {
    const p = stts.body + 8 + i * 8;
    if (p + 8 > stts.end) break;
    const cnt = u32atBytes(b, p);
    const d = u32atBytes(b, p + 4);
    for (let k = 0; k < cnt && di < sampleCount; k += 1) deltas[di++] = d;
  }
  while (di < sampleCount) deltas[di++] = deltas[di - 1] || 1024;

  const chunkCount = u32atBytes(b, (stco || co64).body + 4);
  const chunkOffsets = new Array(chunkCount);
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  for (let i = 0; i < chunkCount; i += 1) {
    chunkOffsets[i] = stco
      ? u32atBytes(b, stco.body + 8 + i * 4)
      : Number(dv.getBigUint64((co64.body + 8 + i * 8)));
  }

  const stscCount = u32atBytes(b, stsc.body + 4);
  const stscEntries = [];
  for (let i = 0; i < stscCount; i += 1) {
    const p = stsc.body + 8 + i * 12;
    if (p + 12 > stsc.end) break;
    stscEntries.push({
      firstChunk: u32atBytes(b, p),
      samplesPerChunk: u32atBytes(b, p + 4),
    });
  }
  if (!stscEntries.length) return null;

  const samples = [];
  let stscIdx = 0;
  let si = 0;
  for (let ci = 0; ci < chunkCount && si < sampleCount; ci += 1) {
    const chunkNum = ci + 1;
    while (stscIdx + 1 < stscEntries.length &&
        chunkNum >= stscEntries[stscIdx + 1].firstChunk) {
      stscIdx += 1;
    }
    const spc = stscEntries[stscIdx].samplesPerChunk;
    let off = chunkOffsets[ci];
    for (let k = 0; k < spc && si < sampleCount; k += 1) {
      const size = sizes[si];
      if (off < 0 || off + size > b.length) return null;
      samples.push({
        data: b.subarray(off, off + size),
        size,
        samples: deltas[si],
        durationSec: deltas[si] / timescale,
      });
      off += size;
      si += 1;
    }
  }
  if (samples.length < 2) return null;
  const stsdBytes = b.subarray(stsd.start, stsd.end);
  const plan = partitionSplitItems(samples, {
    ...opts,
    overheadBytes: 1024 + stsdBytes.length + samples.length * 4,
  });
  if (!plan) return null;
  return plan.map((s) => {
    const sliceSamples = samples.slice(s.ovFrom, s.ovTo);
    return {
      ...s,
      bytes: buildM4aSliceWithStsd(stsdBytes, timescale, 2, sliceSamples),
      mimeType: 'audio/mp4',
      extension: 'm4a',
    };
  });
}

export function splitAudioContainerBytes(input, opts = {}) {
  const b = asBytes(input);
  if (!b.length) return null;
  const sniff = sniffContainer(b);
  const ext = String(opts.extension || '').toLowerCase();
  const mime = String(opts.mimeType || '').toLowerCase();

  if (sniff.container === 'fmp4' || ext === 'm4a' || ext === 'mp4' || mime === 'audio/mp4') {
    const mp4Slices = splitMp4ContainerBytes(b, opts);
    if (mp4Slices) return mp4Slices;
  }

  if (sniff.container === 'mp3' || ext === 'mp3' || mime === 'audio/mpeg') {
    const parsed = parseMp3Frames(b);
    if (parsed.frames.length >= 2) {
      const items = parsed.frames.map((f) => ({
        size: f.data.length,
        durationSec: f.samples / f.sampleRate,
        data: f.data,
      }));
      const plan = partitionSplitItems(items, opts);
      if (plan) {
        return plan.map((s) => ({
          ...s,
          bytes: concatBytes(items.slice(s.ovFrom, s.ovTo).map((it) => it.data)),
          mimeType: 'audio/mpeg',
          extension: 'mp3',
        }));
      }
    }
  }

  if (sniff.container === 'aac-adts' || ext === 'aac' || mime === 'audio/aac') {
    const parsed = parseAdtsFrames(b);
    if (parsed.frames.length >= 2 && parsed.config) {
      const rate = aacOutputRate(parsed.config);
      const items = parsed.frames.map((f) => ({
        size: f.data.length + 4,
        durationSec: f.samples / rate,
        frame: f,
      }));
      const plan = partitionSplitItems(items, {...opts, overheadBytes: 2048});
      if (plan) {
        return plan.map((s) => ({
          ...s,
          bytes: buildM4aFromAacFrames(
            items.slice(s.ovFrom, s.ovTo).map((it) => it.frame),
            parsed.config),
          mimeType: 'audio/mp4',
          extension: 'm4a',
        }));
      }
    }
  }

  const hasAc3Sync = (b.length >= 7 && b[0] === 0x0b && b[1] === 0x77)
    || ext === 'ac3' || ext === 'ec3' || mime === 'audio/ac3' || mime === 'audio/eac3';
  if (hasAc3Sync) {
    const eac3 = parseEac3Frames(b);
    if (eac3.frames.length >= 2) {
      const items = eac3.frames.map((f) => ({
        size: f.data.length + 4,
        durationSec: f.samples / f.sampleRate,
        frame: f,
      }));
      const plan = partitionSplitItems(items, {...opts, overheadBytes: 2048});
      if (plan) {
        return plan.map((s) => ({
          ...s,
          bytes: buildM4aFromEac3Frames(
            items.slice(s.ovFrom, s.ovTo).map((it) => it.frame)).bytes,
          mimeType: 'audio/mp4',
          extension: 'm4a',
        }));
      }
    }
    const ac3 = parseAc3Frames(b);
    if (ac3.frames.length >= 2) {
      const items = ac3.frames.map((f) => ({
        size: f.data.length + 4,
        durationSec: f.samples / f.sampleRate,
        frame: f,
      }));
      const plan = partitionSplitItems(items, {...opts, overheadBytes: 2048});
      if (plan) {
        return plan.map((s) => ({
          ...s,
          bytes: buildM4aFromAc3Frames(
            items.slice(s.ovFrom, s.ovTo).map((it) => it.frame)).bytes,
          mimeType: 'audio/mp4',
          extension: 'm4a',
        }));
      }
    }
  }

  return null;
}

export default downloadExactHlsAudio;
