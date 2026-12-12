// exact-mse.js — Lingo "Exact captions" MSE appendBuffer audio assembler.
//
// Consumes audio segments captured in the page by mse-capture.js and
// relayed by player-probe-bridge.js ({type:'mse-audio-segment'}), and
// emits Whisper-ready chunk windows in the same shape as exact-hls.js /
// exact-dash.js onChunk: {blob, filename, startSec, endSec,
// coreStartSec, coreEndSec, overlapBeforeSec, overlapAfterSec,
// whisperReady, ...}. Timing comes from the segments themselves:
// tfdt baseMediaDecodeTime / mdhd timescale + the SourceBuffer
// timestampOffset captured at append time + the init edit-list shift —
// i.e. the presentation time the browser itself assigns, matching
// video.currentTime.
//
// Unlike HLS/DASH there is no manifest and no download-ahead: segments
// arrive in append order (buffer-ahead bursts, seeks, quality switches,
// duplicates after seek-back). The assembler therefore keeps a sorted
// segment timeline per SourceBuffer, dedupes by presentation start,
// detects contiguous runs (gap > gapToleranceSec closes a run), and
// tiles windows over a run only when the core plus its trailing overlap
// are actually in hand — or when a later segment proves the run ended
// (gap / init change), or on flush(). Windows never span a gap or an
// init-generation change, so every chunk is init + whole media segments
// of one generation, decodable standalone.
//
// AUDIO ONLY / NO DRM, re-checked here (bridge payloads are untrusted
// page data): an init with a vide handler, an enca/encv entry, sinf or
// pssh, or a media segment with senc blocks the stream; nothing from
// it is ever emitted. Non-fMP4 appends (WebM/Opus MSE, raw ADTS) are
// rejected: without tfdt there is no exact timing to anchor cues to,
// and guessing would silently misalign captions. Use the HLS/DASH/
// direct rungs for those players.
//
// Runs in the offscreen document (extension context). No DOM, no
// chrome.* — Blob is the only platform API, so the parser/assembler
// are unit-testable under Node (exact-mse.test.mjs).
//
// Honest limitations (see also LIMITATIONS export):
//  - Capture is prospective only: appends before mse-capture.js was
//    injected are gone. Media segments that arrive before any init
//    (audio-mime buffer created pre-injection) are held pending and
//    timed retroactively if an init shows up; otherwise dropped.
//  - One primary audio buffer emits by default (first viable stream);
//    other buffers (second player, ad pod on its own buffer) are
//    tracked and can be promoted if the primary blocks before emitting
//    anything, or enabled with opts.allowMultipleBuffers. Emitted core
//    intervals dedupe globally either way, so the same timeline is
//    never transcribed twice.
//  - A multi-fragment append is one timeline record spanning first
//    tfdt to last fragment end; an internal discontinuity inside such
//    an append is not detected.
//  - 'sequence' mode SourceBuffers ignore tfdt in the browser; timing
//    there is append-order cumulative from timestampOffset, matching
//    MSE semantics, and a seek that reuses sequence mode without a
//    timestampOffset reset will misalign (players almost universally
//    use 'segments' mode with tfdt).
//  - Chunk boundaries snap to segment boundaries; segments are never
//    split. Overlap is whole segments (~5s requested).
//  - Transmux is lossless re-wrap only: init + segments concatenated,
//    no decode/resample, AAC priming not trimmed.

export const LIMITATIONS = Object.freeze([
  'fMP4 only: WebM/raw appends rejected (no tfdt = no exact timing)',
  'encrypted (enca/sinf/pssh/senc) and muxed/video inits block the stream, never decrypted or stripped',
  'prospective capture only: appends before injection are unrecoverable',
  'one primary audio buffer emits by default; others tracked for promotion',
  'chunk boundaries snap to whole segments; windows never span gaps or init changes',
  'sequence-mode timing is append-order cumulative (tfdt ignored, per MSE spec)',
]);

// Mirrors mse-capture.js / bridge caps so the integrator can sanity
// check a payload before handing it over.
export const MSE_LIMITS = Object.freeze({
  maxSegmentBytes: 8 * 1024 * 1024,
  captureSessionBytes: 384 * 1024 * 1024,
  bridgeWindowBytes: 32 * 1024 * 1024,
  bridgeWindowMs: 10000,
});

export class ExactMseError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'ExactMseError';
    this.code = code;
    Object.assign(this, details);
  }
}

const AUDIO_CODECS = new Set(
  ['mp4a', 'Opus', 'fLaC', '.mp3', 'ac-3', 'ec-3', 'alac', 'mp4a.40.2']);
const round3 = (v) => Math.round(v * 1000) / 1000;

// ------------------------------------------------------------------ boxes

const ascii = (bytes, offset) => String.fromCharCode(
  bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]);

// Top-level / child box walk. Untrusted input: any structural nonsense
// stops the walk (returns what was found) instead of throwing, except
// a completely unparseable head which yields no boxes at all.
function* mp4Boxes(bytes, start, end) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = start;
  while (pos + 8 <= end) {
    let size = view.getUint32(pos);
    const type = ascii(bytes, pos + 4);
    let headerSize = 8;
    if (size === 1) {
      if (pos + 16 > end) return;
      const big = view.getBigUint64(pos + 8);
      if (big > BigInt(Number.MAX_SAFE_INTEGER)) return;
      size = Number(big);
      headerSize = 16;
    } else if (size === 0) {
      size = end - pos;
    }
    if (size < headerSize || pos + size > end) return;
    yield {
      type, start: pos, size, headerSize,
      dataStart: pos + headerSize, end: pos + size
    };
    pos += size;
  }
}

const mp4Child = (bytes, parent, type) =>
  [...mp4Boxes(bytes, parent.dataStart, parent.end)]
    .find((box) => box.type === type) || null;
const mp4Children = (bytes, parent, type) =>
  [...mp4Boxes(bytes, parent.dataStart, parent.end)]
    .filter((box) => box.type === type);

export function asBytes(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  if (typeof input === 'string') { // base64 from the bridge
    const binary = atob(input);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  }
  throw new ExactMseError('bad_segment_data', 'Segment data must be bytes or base64');
}

// Container sniff for one append: what is this, does it carry an init,
// is it encrypted, which handlers does its init declare?
export function sniffMseSegment(input) {
  const bytes = asBytes(input);
  if (bytes.length >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 &&
      bytes[2] === 0xdf && bytes[3] === 0xa3) {
    return {container: 'webm', hasInit: false, hasMedia: true,
            encrypted: false, handlers: []};
  }
  const top = [...mp4Boxes(bytes, 0, bytes.length)];
  if (!top.length ||
      !top.some((b) => ['ftyp', 'styp', 'moov', 'moof'].includes(b.type))) {
    return {container: 'unknown', hasInit: false, hasMedia: false,
            encrypted: false, handlers: []};
  }
  let encrypted = top.some((b) => b.type === 'pssh');
  const handlers = [];
  const moov = top.find((b) => b.type === 'moov');
  if (moov) {
    for (const trak of mp4Children(bytes, moov, 'trak')) {
      const mdia = mp4Child(bytes, trak, 'mdia');
      const hdlr = mdia && mp4Child(bytes, mdia, 'hdlr');
      if (hdlr && hdlr.dataStart + 12 <= hdlr.end) {
        handlers.push(ascii(bytes, hdlr.dataStart + 8));
      }
    }
  }
  if (!encrypted) {
    // senc lives in moof>traf; check without walking mdat payloads.
    for (const moof of top.filter((b) => b.type === 'moof')) {
      for (const traf of mp4Children(bytes, moof, 'traf')) {
        if (mp4Child(bytes, traf, 'senc')) { encrypted = true; break; }
      }
      if (encrypted) break;
    }
  }
  return {
    container: 'fmp4',
    hasInit: Boolean(moov),
    hasMedia: top.some((b) => b.type === 'moof'),
    encrypted,
    handlers
  };
}

// Split a combined init+media append: init part is everything before
// the first moof (minus a directly-preceding styp, which belongs to
// the media segment); media part is the rest.
export function splitInitMedia(input) {
  const bytes = asBytes(input);
  const top = [...mp4Boxes(bytes, 0, bytes.length)];
  const moofIndex = top.findIndex((b) => b.type === 'moof');
  const hasMoov = top.some((b) => b.type === 'moov');
  if (moofIndex === -1) {
    return hasMoov
      ? {initBytes: bytes, mediaBytes: new Uint8Array(0)}
      : {initBytes: null, mediaBytes: bytes};
  }
  let mediaStart = top[moofIndex].start;
  if (moofIndex > 0 && top[moofIndex - 1].type === 'styp' &&
      top[moofIndex - 1].end === mediaStart) {
    mediaStart = top[moofIndex - 1].start;
  }
  return {
    initBytes: hasMoov ? bytes.subarray(0, mediaStart) : null,
    mediaBytes: bytes.subarray(mediaStart)
  };
}

// ------------------------------------------------------------------- init

// Parse an fMP4 init segment (ftyp+moov). Returns the audio track's
// timescale/trackId/codec, edit-list shift, trex defaults, and the
// audio-only / encryption verdicts. Throws ExactMseError('invalid_init')
// when there is no usable moov.
export function parseFmp4Init(input) {
  const bytes = asBytes(input);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const top = [...mp4Boxes(bytes, 0, bytes.length)];
  const moov = top.find((b) => b.type === 'moov');
  if (!moov) throw new ExactMseError('invalid_init', 'No moov in init segment');
  const encryptedTop = top.some((b) => b.type === 'pssh');

  let movieTimescale = 0;
  const mvhd = mp4Child(bytes, moov, 'mvhd');
  if (mvhd) {
    movieTimescale = bytes[mvhd.dataStart] === 1
      ? view.getUint32(mvhd.dataStart + 20)
      : view.getUint32(mvhd.dataStart + 12);
  }

  const handlers = [];
  let audio = null;
  for (const trak of mp4Children(bytes, moov, 'trak')) {
    const mdia = mp4Child(bytes, trak, 'mdia');
    if (!mdia) continue;
    const hdlr = mp4Child(bytes, mdia, 'hdlr');
    const mdhd = mp4Child(bytes, mdia, 'mdhd');
    if (!hdlr || !mdhd || hdlr.dataStart + 12 > hdlr.end) continue;
    const handler = ascii(bytes, hdlr.dataStart + 8);
    handlers.push(handler);
    if (handler !== 'soun' || audio) continue;
    const version = bytes[mdhd.dataStart];
    const timescale = version === 1
      ? view.getUint32(mdhd.dataStart + 20)
      : view.getUint32(mdhd.dataStart + 12);
    if (!timescale) continue;
    let trackId = null;
    const tkhd = mp4Child(bytes, trak, 'tkhd');
    if (tkhd) {
      trackId = bytes[tkhd.dataStart] === 1
        ? view.getUint32(tkhd.dataStart + 20)
        : view.getUint32(tkhd.dataStart + 12);
    }
    // Edit list shift (seconds): leading empty edits delay, a media
    // edit trims the head. Same single-edit shapes as exact-direct.js.
    let editShiftSec = 0;
    const edts = mp4Child(bytes, trak, 'edts');
    const elst = edts && mp4Child(bytes, edts, 'elst');
    if (elst) {
      const elstVersion = bytes[elst.dataStart];
      const count = view.getUint32(elst.dataStart + 4);
      let pos = elst.dataStart + 8;
      for (let i = 0; i < count && pos < elst.end; i += 1) {
        const segDuration = elstVersion === 1
          ? Number(view.getBigUint64(pos)) : view.getUint32(pos);
        const mediaTime = elstVersion === 1
          ? Number(view.getBigInt64(pos + 8)) : view.getInt32(pos + 4);
        pos += elstVersion === 1 ? 20 : 12;
        if (mediaTime === -1) {
          editShiftSec += segDuration / (movieTimescale || timescale);
        } else {
          editShiftSec -= mediaTime / timescale;
          break;
        }
      }
    }
    let codec = '';
    let encrypted = encryptedTop;
    const minf = mp4Child(bytes, mdia, 'minf');
    const stbl = minf && mp4Child(bytes, minf, 'stbl');
    const stsd = stbl && mp4Child(bytes, stbl, 'stsd');
    if (stsd && stsd.dataStart + 16 <= stsd.end &&
        view.getUint32(stsd.dataStart + 4) >= 1) {
      const entryStart = stsd.dataStart + 8;
      const entrySize = view.getUint32(entryStart);
      codec = ascii(bytes, entryStart + 4);
      if (codec === 'enca' || codec === 'encv') encrypted = true;
      // Sample-entry children (esds, sinf, ...) follow the fixed
      // 28-byte AudioSampleEntry header; walking from the entry start
      // would misparse those fields as boxes and miss sinf.
      const entry = {
        type: codec, start: entryStart, size: entrySize, headerSize: 8,
        dataStart: entryStart + 8 + 28,
        end: Math.min(entryStart + entrySize, stsd.end)
      };
      if (entry.end > entry.dataStart && mp4Child(bytes, entry, 'sinf')) {
        encrypted = true;
      }
    }
    audio = {timescale, trackId, codec, editShiftSec, encrypted};
  }

  // trex defaults for the audio track (fragment sample defaults).
  let trex = null;
  const mvex = mp4Child(bytes, moov, 'mvex');
  if (mvex && audio) {
    for (const box of mp4Children(bytes, mvex, 'trex')) {
      if (box.dataStart + 24 > box.end) continue;
      const trackId = view.getUint32(box.dataStart + 4);
      if (audio.trackId !== null && trackId !== audio.trackId) continue;
      trex = {
        trackId,
        defaultSampleDuration: view.getUint32(box.dataStart + 12),
        defaultSampleSize: view.getUint32(box.dataStart + 16),
        defaultSampleFlags: view.getUint32(box.dataStart + 20)
      };
      break;
    }
  }

  return {
    handlers,
    hasAudio: Boolean(audio),
    hasVideo: handlers.includes('vide'),
    encrypted: Boolean(audio?.encrypted || encryptedTop),
    timescale: audio?.timescale || 0,
    trackId: audio?.trackId ?? null,
    codec: audio?.codec || '',
    editShiftSec: audio?.editShiftSec || 0,
    movieTimescale,
    trex
  };
}

// ------------------------------------------------------------------ media

// Parse the fragments of an fMP4 media segment. Each fragment reports
// its tfdt baseMediaDecodeTime (track timescale units) and duration
// (trun sample durations, else tfhd/trex default × sample count, else
// null when the init defaults are needed but not supplied).
export function parseFmp4Segment(input, init = null) {
  const bytes = asBytes(input);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const top = [...mp4Boxes(bytes, 0, bytes.length)];
  const fragments = [];
  let encrypted = top.some((b) => b.type === 'pssh');
  for (const moof of top.filter((b) => b.type === 'moof')) {
    for (const traf of mp4Children(bytes, moof, 'traf')) {
      if (mp4Child(bytes, traf, 'senc')) encrypted = true;
      const tfhd = mp4Child(bytes, traf, 'tfhd');
      const tfdt = mp4Child(bytes, traf, 'tfdt');
      if (!tfhd || !tfdt) continue;
      const tfhdFlags = view.getUint32(tfhd.dataStart) & 0xffffff;
      const trackId = view.getUint32(tfhd.dataStart + 4);
      let pos = tfhd.dataStart + 8;
      if (tfhdFlags & 0x000001) pos += 8; // base-data-offset
      if (tfhdFlags & 0x000002) pos += 4; // sample-description-index
      let defaultDuration = 0;
      if (tfhdFlags & 0x000008) {
        defaultDuration = view.getUint32(pos); pos += 4;
      }
      if (tfhdFlags & 0x000010) pos += 4; // default-sample-size
      // default-sample-flags (0x000020) needs no read for timing.
      if (!defaultDuration && init?.trex &&
          (init.trackId === null || init.trex.trackId === trackId)) {
        defaultDuration = init.trex.defaultSampleDuration || 0;
      }
      const baseDecodeTime = bytes[tfdt.dataStart] === 1
        ? Number(view.getBigUint64(tfdt.dataStart + 4))
        : view.getUint32(tfdt.dataStart + 4);
      let sampleCount = 0;
      let durationUnits = 0;
      let durationKnown = true;
      for (const trun of mp4Children(bytes, traf, 'trun')) {
        const trunFlags = view.getUint32(trun.dataStart) & 0xffffff;
        const count = view.getUint32(trun.dataStart + 4);
        sampleCount += count;
        let p = trun.dataStart + 8;
        if (trunFlags & 0x000001) p += 4; // data-offset
        if (trunFlags & 0x000004) p += 4; // first-sample-flags
        const stride = ((trunFlags & 0x000100) ? 4 : 0) +
          ((trunFlags & 0x000200) ? 4 : 0) +
          ((trunFlags & 0x000400) ? 4 : 0) +
          ((trunFlags & 0x000800) ? 4 : 0);
        if (trunFlags & 0x000100) {
          for (let i = 0; i < count; i += 1) {
            if (p + i * stride + 4 > trun.end) { durationKnown = false; break; }
            durationUnits += view.getUint32(p + i * stride);
          }
        } else if (defaultDuration) {
          durationUnits += count * defaultDuration;
        } else {
          durationKnown = false;
        }
      }
      fragments.push({
        trackId,
        baseDecodeTime,
        sampleCount,
        durationUnits: durationKnown ? durationUnits : null,
        decodeTimeSec: init?.timescale
          ? baseDecodeTime / init.timescale : null,
        durationSec: durationKnown && init?.timescale
          ? durationUnits / init.timescale : null
      });
    }
  }
  return {fragments, encrypted, hasMedia: fragments.length > 0};
}

// ---------------------------------------------------------------- planner

// Pure window planner over a closed, sorted segment list
// [{startSec, endSec, generation?}] — same tiling/overlap shape as
// exact-hls.js planChunks, but windows break at gaps and generation
// changes. The streaming assembler uses the same rules incrementally;
// this is exported for tests and for integrators with a complete set.
export function planMseChunks(segments, opts = {}) {
  const schedule = opts.chunkScheduleSec?.length
    ? opts.chunkScheduleSec
    : (opts.chunkMode === 'quota' ? [120, 600] : [120, 300, 600]);
  const overlapSec = opts.overlapSec ?? 5;
  const gapToleranceSec = opts.gapToleranceSec ?? 0.5;
  const sorted = [...segments]
    .filter((s) => Number.isFinite(s.startSec) && Number.isFinite(s.endSec) &&
      s.endSec > s.startSec)
    .sort((a, b) => a.startSec - b.startSec);
  const contiguous = (a, b) =>
    (a.generation ?? 0) === (b.generation ?? 0) &&
    b.startSec <= a.endSec + gapToleranceSec;
  const windows = [];
  let i = 0;
  let step = 0;
  while (i < sorted.length) {
    const target = schedule[Math.min(step, schedule.length - 1)];
    step += 1;
    let j = i;
    let coreEnd = sorted[i].endSec;
    while (j + 1 < sorted.length && contiguous(sorted[j], sorted[j + 1]) &&
           coreEnd - sorted[i].startSec < target) {
      j += 1;
      coreEnd = Math.max(coreEnd, sorted[j].endSec);
    }
    let ovFrom = i;
    while (ovFrom > 0 && contiguous(sorted[ovFrom - 1], sorted[ovFrom]) &&
           sorted[i].startSec - sorted[ovFrom].startSec < overlapSec) {
      ovFrom -= 1;
    }
    let ovTo = j;
    while (ovTo + 1 < sorted.length &&
           contiguous(sorted[ovTo], sorted[ovTo + 1]) &&
           sorted[ovTo].endSec - coreEnd < overlapSec) {
      ovTo += 1;
    }
    windows.push({
      index: windows.length,
      segFrom: i, segTo: j + 1,
      overlapSegFrom: ovFrom, overlapSegTo: ovTo + 1,
      coreStartSec: sorted[i].startSec,
      coreEndSec: coreEnd,
      startSec: sorted[ovFrom].startSec,
      endSec: sorted[ovTo].endSec,
      overlapBeforeSec: sorted[i].startSec - sorted[ovFrom].startSec,
      overlapAfterSec: sorted[ovTo].endSec - coreEnd,
      generation: sorted[i].generation ?? 0
    });
    i = j + 1;
  }
  return windows;
}

// -------------------------------------------------------------- assembler

const hashBytes = (bytes) => {
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i += 1) {
    h ^= bytes[i];
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16);
};

const concatBytes = (parts) => {
  const out = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0));
  let offset = 0;
  for (const part of parts) { out.set(part, offset); offset += part.length; }
  return out;
};

// Streaming assembler. Feed bridge payloads (or mse-capture postMessage
// payloads directly) to push(); collect chunks via opts.onChunk and/or
// the returned {emitted} arrays; call flush() at Stop / stream end.
//
// opts: onChunk(chunk), onError(err, chunk), chunkScheduleSec |
// chunkMode:'quota', overlapSec (5), gapToleranceSec (0.5),
// startTimeSec (playhead at Start, for priority/backfill flags),
// minChunkSec (1), gapEmitMinSec (15: smaller gap-closed remainders
// are held until the gap fills or flush()), maxChunkBytes (24MiB),
// maxBufferedBytes (256MiB across streams), maxPendingSegments (64),
// allowMultipleBuffers (false)
export class MseAudioAssembler {
  constructor(opts = {}) {
    this.opts = opts;
    this.schedule = opts.chunkScheduleSec?.length
      ? opts.chunkScheduleSec
      : (opts.chunkMode === 'quota' ? [120, 600] : [120, 300, 600]);
    this.overlapSec = opts.overlapSec ?? 5;
    this.gapToleranceSec = opts.gapToleranceSec ?? 0.5;
    this.startTimeSec = opts.startTimeSec ?? 0;
    this.minChunkSec = opts.minChunkSec ?? 1;
    // A gap-closed remainder shorter than this is held, not emitted:
    // the gap may yet fill (seek back / out-of-order burst), and a
    // few-seconds chunk is a wasted Whisper call. flush() emits it.
    this.gapEmitMinSec = opts.gapEmitMinSec ?? 15;
    this.maxChunkBytes = opts.maxChunkBytes ?? 24 * 1024 * 1024;
    this.maxBufferedBytes = opts.maxBufferedBytes ?? 256 * 1024 * 1024;
    this.maxPendingSegments = opts.maxPendingSegments ?? 64;
    this.streams = new Map(); // key -> stream
    this.primaryKey = null;
    this.emittedIntervals = []; // {start, end} core coverage, global
    this.emittedCount = 0;
    this.bufferedBytes = 0;
    this.stats = {
      pushes: 0, inits: 0, generations: 0, segmentsAccepted: 0,
      duplicates: 0, overlappingDropped: 0, pendingHeld: 0,
      pendingDropped: 0, rejectedEncrypted: 0, rejectedMuxed: 0,
      rejectedContainer: 0, rejectedInvalid: 0, ignoredOtherBuffer: 0,
      chunksEmitted: 0, bytesEmitted: 0, evictedSegments: 0,
      droppedForCap: 0, tinyRunsSkipped: 0
    };
  }

  streamFor(payload) {
    const key = `${payload.sessionId || ''}|${payload.bufferId ?? 0}`;
    let stream = this.streams.get(key);
    if (!stream) {
      stream = {
        key,
        bufferId: payload.bufferId ?? 0,
        mime: String(payload.mime || '').slice(0, 128),
        generation: 0,
        init: null,        // {bytes, parsed, hash, generation}
        initsByGeneration: new Map(),
        segments: [],      // sorted by startSec
        pending: [],       // media payloads awaiting an init
        blocked: null,     // 'encrypted' | 'muxed' | 'no-audio'
        sequenceCursor: null
      };
      this.streams.set(key, stream);
    }
    if (payload.mime && !stream.mime) stream.mime = String(payload.mime).slice(0, 128);
    return stream;
  }

  // push({sessionId, bufferId, seq, mime, timestampOffset, mode, data})
  // data: Uint8Array | ArrayBuffer | base64 string.
  // -> {accepted, reason?, emitted:[chunk...]}
  push(payload) {
    this.stats.pushes += 1;
    let bytes;
    try {
      bytes = asBytes(payload?.data);
    } catch {
      this.stats.rejectedInvalid += 1;
      return {accepted: false, reason: 'bad-data', emitted: []};
    }
    if (!bytes.length) return {accepted: false, reason: 'empty', emitted: []};
    const stream = this.streamFor(payload || {});
    if (stream.blocked) {
      return {accepted: false, reason: stream.blocked, emitted: []};
    }
    const sniff = sniffMseSegment(bytes);
    if (sniff.container !== 'fmp4') {
      this.stats.rejectedContainer += 1;
      return {accepted: false, reason: `container-${sniff.container}`,
              emitted: []};
    }
    if (sniff.encrypted) {
      this.blockStream(stream, 'encrypted');
      return {accepted: false, reason: 'encrypted', emitted: []};
    }
    const {initBytes, mediaBytes} = splitInitMedia(bytes);
    if (initBytes) {
      const verdict = this.acceptInit(stream, initBytes);
      if (verdict !== 'ok') {
        return {accepted: false, reason: verdict, emitted: []};
      }
    }
    let accepted = Boolean(initBytes);
    if (mediaBytes.length) {
      if (!stream.init) {
        // Audio-mime buffer whose init predates injection: hold the
        // media until an init lets us time it (bounded).
        if (stream.pending.length >= this.maxPendingSegments) {
          this.stats.pendingDropped += 1;
          return {accepted, reason: 'pending-full', emitted: []};
        }
        stream.pending.push({bytes: mediaBytes.slice(), payload});
        this.bufferedBytes += mediaBytes.length;
        this.stats.pendingHeld += 1;
        return {accepted: true, reason: 'pending-init', emitted: []};
      }
      accepted = this.acceptMedia(stream, mediaBytes, payload) || accepted;
    }
    const emitted = this.tryEmit(false);
    return {accepted, emitted};
  }

  acceptInit(stream, initBytes) {
    let parsed;
    try {
      parsed = parseFmp4Init(initBytes);
    } catch {
      this.stats.rejectedInvalid += 1;
      return 'invalid-init';
    }
    if (parsed.encrypted) {
      this.blockStream(stream, 'encrypted');
      return 'encrypted';
    }
    if (parsed.hasVideo) {
      this.blockStream(stream, 'muxed');
      return 'muxed';
    }
    if (!parsed.hasAudio || !parsed.timescale) {
      this.blockStream(stream, 'no-audio');
      return 'no-audio';
    }
    const hash = hashBytes(initBytes);
    if (stream.init?.hash === hash) return 'ok'; // re-appended init
    if (stream.init) {
      stream.generation += 1;
      this.stats.generations += 1;
      stream.sequenceCursor = null;
    }
    const init = {
      bytes: initBytes.slice(), parsed, hash,
      generation: stream.generation
    };
    stream.init = init;
    stream.initsByGeneration.set(stream.generation, init);
    this.stats.inits += 1;
    if (!this.primaryKey) this.primaryKey = stream.key;
    // Time any media that arrived before this init.
    if (stream.pending.length) {
      const pending = stream.pending;
      stream.pending = [];
      for (const item of pending) {
        this.bufferedBytes -= item.bytes.length;
        this.acceptMedia(stream, item.bytes, item.payload);
      }
    }
    return 'ok';
  }

  acceptMedia(stream, mediaBytes, payload) {
    const {fragments, encrypted} = parseFmp4Segment(
      mediaBytes, stream.init.parsed);
    if (encrypted) {
      this.blockStream(stream, 'encrypted');
      return false;
    }
    const trackId = stream.init.parsed.trackId;
    const usable = fragments.filter((f) =>
      trackId === null || f.trackId === trackId);
    if (!usable.length) {
      this.stats.rejectedInvalid += 1;
      return false;
    }
    const timescale = stream.init.parsed.timescale;
    const timestampOffset = Number(payload?.timestampOffset) || 0;
    const first = usable[0];
    const last = usable[usable.length - 1];
    let startSec;
    let durationSec = null;
    if (usable.every((f) => f.durationUnits !== null)) {
      durationSec = usable.reduce((sum, f) => sum + f.durationUnits, 0) /
        timescale;
    }
    if (payload?.mode === 'sequence') {
      startSec = stream.sequenceCursor ?? timestampOffset;
      if (durationSec !== null) {
        stream.sequenceCursor = startSec + durationSec;
      }
    } else {
      startSec = first.baseDecodeTime / timescale + timestampOffset +
        stream.init.parsed.editShiftSec;
      // Multi-fragment append: span first decode time to last end.
      if (durationSec !== null && usable.length > 1) {
        const span = (last.baseDecodeTime - first.baseDecodeTime) /
          timescale + (last.durationUnits || 0) / timescale;
        durationSec = Math.max(durationSec, span);
      }
    }
    const segment = {
      startSec,
      endSec: durationSec !== null ? startSec + durationSec : null,
      durationSec,
      bytes: mediaBytes.slice(),
      generation: stream.generation,
      seq: payload?.seq ?? null
    };
    return this.insertSegment(stream, segment);
  }

  insertSegment(stream, segment) {
    const segments = stream.segments;
    for (const existing of segments) {
      if (Math.abs(existing.startSec - segment.startSec) < 0.001 &&
          existing.generation === segment.generation) {
        this.stats.duplicates += 1;
        return false;
      }
      const existingEnd = existing.endSec ?? existing.startSec;
      const segmentEnd = segment.endSec ?? segment.startSec;
      const overlap = Math.min(existingEnd, segmentEnd) -
        Math.max(existing.startSec, segment.startSec);
      if (overlap > this.gapToleranceSec &&
          existing.generation === segment.generation) {
        // Re-appended with different segmentation: keep the first copy,
        // segments are never split to fit.
        this.stats.overlappingDropped += 1;
        return false;
      }
    }
    let index = segments.findIndex((s) => s.startSec > segment.startSec);
    if (index === -1) index = segments.length;
    segments.splice(index, 0, segment);
    this.bufferedBytes += segment.bytes.length;
    this.stats.segmentsAccepted += 1;
    // Resolve unknown durations from neighbours.
    const prev = segments[index - 1];
    const next = segments[index + 1];
    if (prev && prev.endSec === null && segment.startSec > prev.startSec) {
      prev.endSec = segment.startSec;
      prev.durationSec = prev.endSec - prev.startSec;
    }
    if (segment.endSec === null && next &&
        next.startSec > segment.startSec &&
        next.generation === segment.generation) {
      segment.endSec = next.startSec;
      segment.durationSec = segment.endSec - segment.startSec;
    }
    this.enforceCap(stream);
    return true;
  }

  blockStream(stream, reason) {
    stream.blocked = reason;
    if (reason === 'encrypted') this.stats.rejectedEncrypted += 1;
    else if (reason === 'muxed') this.stats.rejectedMuxed += 1;
    for (const segment of stream.segments) {
      this.bufferedBytes -= segment.bytes.length;
    }
    for (const item of stream.pending) {
      this.bufferedBytes -= item.bytes.length;
    }
    stream.segments = [];
    stream.pending = [];
    // Promote another viable stream if the primary blocked before
    // emitting anything (e.g. encrypted main player, clear embed).
    if (this.primaryKey === stream.key && this.emittedCount === 0) {
      this.primaryKey = null;
      for (const other of this.streams.values()) {
        if (!other.blocked && other.init) {
          this.primaryKey = other.key;
          break;
        }
      }
    }
  }

  enforceCap(justInsertedStream) {
    if (this.bufferedBytes <= this.maxBufferedBytes) return;
    // First evict segments whose core is already emitted and which can
    // no longer serve as overlap for a future window.
    for (const stream of this.streams.values()) {
      stream.segments = stream.segments.filter((segment) => {
        const covered = this.isCoreCovered(segment);
        if (covered && segment.endSec !== null &&
            segment.endSec < this.latestEmittedCoreStart() - this.overlapSec) {
          this.bufferedBytes -= segment.bytes.length;
          this.stats.evictedSegments += 1;
          return false;
        }
        return true;
      });
    }
    // Still over: drop oldest unemitted segments (creates a gap the
    // window logic already handles) rather than growing without bound.
    while (this.bufferedBytes > this.maxBufferedBytes) {
      let victim = null;
      let victimStream = null;
      for (const stream of this.streams.values()) {
        for (const segment of stream.segments) {
          if (!victim || segment.startSec < victim.startSec) {
            victim = segment;
            victimStream = stream;
          }
        }
      }
      if (!victim) break;
      victimStream.segments.splice(
        victimStream.segments.indexOf(victim), 1);
      this.bufferedBytes -= victim.bytes.length;
      this.stats.droppedForCap += 1;
      void justInsertedStream;
    }
  }

  isCoreCovered(segment) {
    if (segment.endSec === null) return false;
    return this.emittedIntervals.some((interval) =>
      segment.startSec >= interval.start - 0.001 &&
      segment.endSec <= interval.end + this.gapToleranceSec);
  }

  latestEmittedCoreStart() {
    return this.emittedIntervals.length
      ? Math.max(...this.emittedIntervals.map((i) => i.start)) : 0;
  }

  // Emit every window that is provably complete. With final=true the
  // tail run is closed too (Stop / end of stream).
  tryEmit(final) {
    const emitted = [];
    const streams = this.opts.allowMultipleBuffers
      ? [...this.streams.values()]
      : [this.streams.get(this.primaryKey)].filter(Boolean);
    for (const stream of streams) {
      if (stream.blocked) continue;
      let guard = 0;
      while (guard++ < 10000) {
        const chunk = this.nextWindow(stream, final);
        if (!chunk) break;
        emitted.push(chunk);
      }
    }
    return emitted;
  }

  nextWindow(stream, final) {
    const segments = stream.segments;
    let cursor = 0;
    while (cursor < segments.length) {
      const startIndex = segments.findIndex((s, i) =>
        i >= cursor && s.endSec !== null && !this.isCoreCovered(s));
      if (startIndex === -1) return null;
      const attempt = this.attemptWindow(stream, final, startIndex);
      if (attempt.chunk) return attempt.chunk;
      // Held run (still growing, or a small gap-remainder): skip past
      // its chain so later runs can emit; it is retried on every push
      // and closed by flush().
      cursor = attempt.chainEnd + 1;
    }
    return null;
  }

  attemptWindow(stream, final, startIndex) {
    const segments = stream.segments;
    // Contiguous chain from the first uncovered segment.
    let chainEnd = startIndex;
    while (chainEnd + 1 < segments.length) {
      const current = segments[chainEnd];
      const next = segments[chainEnd + 1];
      if (next.endSec === null ||
          next.generation !== current.generation ||
          next.startSec > current.endSec + this.gapToleranceSec) break;
      chainEnd += 1;
    }
    const closed = final || chainEnd < segments.length - 1;
    const coreStartSec = segments[startIndex].startSec;
    const target = this.schedule[
      Math.min(this.emittedCount, this.schedule.length - 1)];
    let coreEndIndex = startIndex;
    let coreEndSec = segments[startIndex].endSec;
    while (coreEndSec - coreStartSec < target &&
           coreEndIndex < chainEnd) {
      coreEndIndex += 1;
      coreEndSec = Math.max(coreEndSec, segments[coreEndIndex].endSec);
    }
    const coreDuration = coreEndSec - coreStartSec;
    if (coreDuration < target && !closed) {
      return {hold: true, chainEnd}; // run may still grow
    }
    if (coreDuration < target && closed && !final &&
        coreDuration < this.gapEmitMinSec) {
      return {hold: true, chainEnd}; // small remainder: gap may fill
    }
    if (coreDuration < this.minChunkSec) {
      if (!closed) return {hold: true, chainEnd};
      // A closed run too tiny to transcribe: cover it so the scan
      // moves on, count it honestly.
      this.emittedIntervals.push({start: coreStartSec, end: coreEndSec});
      this.stats.tinyRunsSkipped += 1;
      return {hold: true, chainEnd: startIndex};
    }
    // Trailing overlap must be in hand unless the run is closed.
    let overlapEndIndex = coreEndIndex;
    while (overlapEndIndex < chainEnd &&
           segments[overlapEndIndex].endSec - coreEndSec < this.overlapSec) {
      overlapEndIndex += 1;
    }
    const overlapAfterSec = Math.max(
      0, segments[overlapEndIndex].endSec - coreEndSec);
    if (coreDuration >= target && !closed &&
        overlapAfterSec < this.overlapSec &&
        overlapEndIndex >= chainEnd) {
      return {hold: true, chainEnd}; // wait for overlap to arrive
    }
    // Leading overlap: preceding contiguous same-generation segments.
    let overlapStartIndex = startIndex;
    while (overlapStartIndex > 0) {
      const prev = segments[overlapStartIndex - 1];
      const current = segments[overlapStartIndex];
      if (prev.endSec === null ||
          prev.generation !== current.generation ||
          current.startSec > prev.endSec + this.gapToleranceSec ||
          coreStartSec - current.startSec >= this.overlapSec) break;
      overlapStartIndex -= 1;
    }
    // Shrink the core if the assembled chunk would exceed the upload
    // cap (very high bitrate / long schedule); never below one segment.
    const init = stream.initsByGeneration.get(
      segments[startIndex].generation) || stream.init;
    const chunkBytes = (from, to) => init.bytes.length +
      segments.slice(from, to + 1)
        .reduce((sum, s) => sum + s.bytes.length, 0);
    while (coreEndIndex > startIndex &&
           chunkBytes(overlapStartIndex, overlapEndIndex) >
             this.maxChunkBytes) {
      coreEndIndex -= 1;
      coreEndSec = segments[coreEndIndex].endSec;
      overlapEndIndex = Math.min(overlapEndIndex, coreEndIndex + 1);
      while (overlapEndIndex < chainEnd &&
             segments[overlapEndIndex].endSec - coreEndSec <
               this.overlapSec) {
        overlapEndIndex += 1;
      }
    }
    const parts = [init.bytes];
    for (let i = overlapStartIndex; i <= overlapEndIndex; i += 1) {
      parts.push(segments[i].bytes);
    }
    const bytes = concatBytes(parts);
    const startSec = segments[overlapStartIndex].startSec;
    const endSec = segments[overlapEndIndex].endSec;
    const codec = init.parsed.codec;
    const whisperReady = AUDIO_CODECS.has(codec) &&
      bytes.length <= this.maxChunkBytes;
    const backfill = coreEndSec <= this.startTimeSec;
    const chunk = {
      index: this.emittedCount,
      source: 'mse',
      bufferId: stream.bufferId,
      generation: segments[startIndex].generation,
      mime: stream.mime,
      codec,
      container: 'fmp4',
      filename: `mse-${this.emittedCount}.m4a`,
      mimeType: 'audio/mp4',
      whisperReady,
      blob: new Blob([bytes], {type: 'audio/mp4'}),
      bytes,
      byteLength: bytes.length,
      startSec: round3(startSec),
      endSec: round3(endSec),
      coreStartSec: round3(coreStartSec),
      coreEndSec: round3(coreEndSec),
      overlapBeforeSec: round3(coreStartSec - startSec),
      overlapAfterSec: round3(endSec - coreEndSec),
      segmentCount: overlapEndIndex - overlapStartIndex + 1,
      priority: backfill ? 3 : (this.emittedCount === 0 ? 0 : 1),
      backfill,
      final: Boolean(final && chainEnd >= segments.length - 1)
    };
    this.emittedIntervals.push({start: coreStartSec, end: coreEndSec});
    this.emittedCount += 1;
    this.stats.chunksEmitted += 1;
    this.stats.bytesEmitted += bytes.length;
    if (typeof this.opts.onChunk === 'function') {
      try {
        const result = this.opts.onChunk(chunk);
        if (result && typeof result.catch === 'function') {
          result.catch((error) => this.opts.onError?.(error, chunk));
        }
      } catch (error) {
        this.opts.onError?.(error, chunk);
      }
    }
    return {chunk, chainEnd: coreEndIndex};
  }

  // Close the tail: estimate a final unknown segment duration from its
  // predecessor, drop pending media that never got an init, and emit
  // every remaining window.
  flush() {
    for (const stream of this.streams.values()) {
      if (stream.pending.length) {
        this.stats.pendingDropped += stream.pending.length;
        for (const item of stream.pending) {
          this.bufferedBytes -= item.bytes.length;
        }
        stream.pending = [];
      }
      const segments = stream.segments;
      for (let i = 0; i < segments.length; i += 1) {
        if (segments[i].endSec !== null) continue;
        const prev = segments[i - 1];
        const estimate = prev?.durationSec || 5;
        segments[i].durationSec = estimate;
        segments[i].endSec = segments[i].startSec + estimate;
      }
    }
    return this.tryEmit(true);
  }

  // Merged [start,end] coverage of accepted segments (primary stream),
  // plus emitted core coverage — for frontier/lead computation.
  coverage() {
    const stream = this.streams.get(this.primaryKey);
    const merge = (intervals) => {
      const sorted = intervals
        .filter((i) => i.end > i.start)
        .sort((a, b) => a.start - b.start);
      const out = [];
      for (const interval of sorted) {
        const last = out[out.length - 1];
        if (last && interval.start <= last.end + this.gapToleranceSec) {
          last.end = Math.max(last.end, interval.end);
        } else {
          out.push({...interval});
        }
      }
      return out.map((i) => ({start: round3(i.start), end: round3(i.end)}));
    };
    return {
      segments: merge((stream?.segments || [])
        .filter((s) => s.endSec !== null)
        .map((s) => ({start: s.startSec, end: s.endSec}))),
      emitted: merge(this.emittedIntervals),
      primaryBufferId: stream?.bufferId ?? null,
      blocked: stream?.blocked || null
    };
  }
}

export default MseAudioAssembler;
