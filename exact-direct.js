// Lingo Exact captions — DIRECT MP4/WebM audio-only source (Builder 3).
//
// Standalone ES module: no chrome.* APIs, no imports. The offscreen document
// (or any extension page / worker) imports it and passes the SAME keys and
// settings the existing pipeline already uses (see offscreen.js begin() and
// precise-pipeline.mjs):
//
//   import {prepareDirectExact} from './exact-direct.js';
//   const result = await prepareDirectExact({
//     url,                                  // direct .mp4/.m4a/.webm media URL
//     groqKey: groqApiKey,                  // offscreen.js: groqApiKey
//     geminiKey: apiKey,                    // offscreen.js: apiKey
//     targetLanguage: config.targetLanguage,
//     startAt: playheadSeconds,             // optional; primer starts here
//     signal, onEvent                       // optional
//   });
//   // result.cues: [{id,start,end,source,translated,words,segmentStart,
//   //                segmentEnd,chunkIndex}] in MEDIA seconds. The -0.75s
//   // render lead is NOT baked in (renderer-only, per roadmap).
//   // result.source.kind === 'direct-audio-track' (passes exact-engine.js
//   // assertAudioOnly). result.chunks carry per-chunk status/gaps.
//
// AUDIO ONLY, NEVER VIDEO — how that is enforced here:
//   * MP4/M4A: the moov sample tables (stco/stsc/stsz/stts) index every
//     audio sample, so only the exact byte ranges of audio samples are
//     range-fetched. Top-level boxes are walked by header only (8 bytes,
//     +8 for largesize); an mdat payload is skipped by size, never read.
//     Adjacent audio ranges merge ONLY when byte-contiguous (gap === 0),
//     so a merged request can never swallow video bytes between them.
//     The fetched samples are re-wrapped in a fresh audio-only .m4a
//     container (copied stsd, rewritten stts/stsc/stsz/stco) for Whisper.
//   * WebM: EBML SeekHead/Info/Tracks are read first. Video blocks
//     interleave with audio inside clusters, so fetching a cluster span
//     from a muxed WebM would download video bytes — never done. A muxed
//     (or multi-audio-track) WebM is demuxed ONLY when its Cues index
//     enumerates the chosen audio track's blocks densely (CueTrack +
//     CueClusterPosition + CueRelativePosition per block, gaps proving
//     completeness): block headers are probed field-by-field (track +
//     timecode only, never frame bytes), exactly the audio block ranges
//     are fetched (merged only when byte-contiguous), and an audio-only
//     WebM is rebuilt (EBML header + Segment + single-track Tracks +
//     synthesized clusters, track number kept, timecodes rebased). Sparse
//     keyframe/cluster cues, missing cues, or any validation mismatch
//     REFUSE (code 'muxed_webm', fallback:true) before any block payload
//     byte is fetched — live/same-tab floor instead. An audio-only WebM
//     (single audio track) is chunked at cluster boundaries (Cues index,
//     or a header-only cluster walk) with a rebuilt init segment, other
//     tracks' blocks dropped, and timestamps rebased.
//   * Every range response must be 206 with a matching Content-Range and a
//     body no longer than requested; a 200 (range ignored) aborts and the
//     body is cancelled unread. Fragmented MP4 (moof/mvex) and DRM
//     (pssh/sinf/enca) abort to fallback. No stream-discard exception.
//
// Chunk schedule (roadmap): 2-min primer -> 5-min -> 10-min steady, 5s
// fetch overlap each side, cues owned by the chunk whose CORE contains the
// cue midpoint. Primer runs first (fastest first-exact + locks the detected
// language), the rest run with bounded parallelism. Chunk length is capped
// further when the audio bitrate would push a chunk near Groq's 25MB cap.
//
// ASR: Groq whisper-large-v3 (turbo rotation on 429), verbose_json with
// segment+word timestamps, temperature 0 — same request shape as
// precise-pipeline.mjs #transcribe. Translation: Gemini Flash-Lite-first
// model pool (names/quotas from precise-pipeline.mjs TRANSLATION_MODELS),
// 50-80 cues per batch, ID-keyed JSON, timestamps never sent to the model.
//
// HONEST LIMITATIONS:
//   * Timing is sample/cluster-exact, text is Whisper-grade (~95-98%),
//     never 100%. AAC encoder priming / edit-list rounding can shift cues
//     by ~20-50ms; word timestamps are model estimates, not forced alignment.
//   * Fetching the media URL from an extension page needs host permission
//     for that origin (manifest currently grants only generativelanguage +
//     optional api.groq.com) and, for Referer/Origin-gated CDNs, a DNR
//     session rule — fetch() cannot set Referer/Cookie headers itself.
//     Signed URLs that expire mid-job surface as http_403/404; the caller
//     must re-resolve and call again (completed chunks are not resumed
//     inside this module — that ledger/cache lives in exact-engine.js).
//   * MP4 support is progressive (non-fragmented) files with a complete
//     moov; the whole moov is fetched (metadata, typically <1-2MB even for
//     hours; capped, see maxMetadataBytes). Exotic codecs, multi-edit-list
//     timelines, and sample tables that fail consistency checks abort to
//     fallback rather than guessing. Audio chunks with many tiny,
//     non-contiguous sample ranges cost many small range requests
//     (bounded parallelism; stats.rangeRequests reports the real count).
//   * WebM audio-only chunking needs Cues or known-size clusters with
//     Timestamp elements; unknown-size (live-muxed) clusters abort.
//     Duration may be estimated from the last cluster when Info has none.
//   * Muxed WebM demux needs a DENSE per-audio-block cue index, which
//     typical muxers do not write (their cues mark video keyframes /
//     clusters, seconds apart) — those files still refuse as muxed_webm.
//     Dense-cue files cost two tiny header-probe range requests per audio
//     block plus the merged block fetches; long silences with no audio
//     blocks (>1s cue gap), laced blocks spanning >~250ms on average, a
//     cue index not covering the file head/tail, CueBlockNumber-only
//     indexing, and unknown-size clusters hiding the Cues element all
//     refuse to fallback rather than guess.
//   * Free-tier quotas are the real ceiling: Groq request/audio-minute
//     limits and Gemini RPM/RPD can fail individual chunks. Failures are
//     isolated per chunk (result.chunks[].status, result.gaps) and source
//     cues survive a translation failure; nothing here retries forever.
//   * Personal-use captions only; audio chunks go to Groq and cue text to
//     Gemini, same processors/consent as the existing precise pipeline.

const OVERLAP_SECONDS = 5;
const PRIMER_SECONDS = 120;
const SECOND_SECONDS = 300;
const STEADY_SECONDS = 600;
const GROQ_MAX_FILE_BYTES = 24 * 1024 * 1024; // stay under Groq's 25MB cap
const DEFAULT_MAX_METADATA_BYTES = 32 * 1024 * 1024;
const MAX_MP4_SAMPLES = 2_000_000;
const TRANSLATE_BATCH = 60; // roadmap: 50-80 cues/batch
// Flash-Lite first (roadmap), then the rest of precise-pipeline's pool.
// [model, rpm, rpd, structuredJson]
const TRANSLATION_MODELS = [
  ['gemini-3.5-flash-lite', 15, 500, true],
  ['gemini-3.1-flash-lite', 15, 500, true],
  ['gemini-2.5-flash-lite', 10, 20, true],
  ['gemini-3.8-flash', 5, 20, true],
  ['gemini-3.6-flash', 5, 20, true],
  ['gemini-3.5-flash', 5, 20, true],
  ['gemini-3-flash-preview', 5, 20, true],
  ['gemini-2.5-flash', 5, 20, true],
  ['gemma-4-31b-it', 30, 14400, false],
  ['gemma-4-26b-a4b-it', 30, 14400, false]
];
// Whisper verbose_json reports a language NAME; Groq's language parameter
// wants an ISO code. Only used to lock the language after the primer.
const LANGUAGE_CODES = {
  english: 'en', japanese: 'ja', korean: 'ko', chinese: 'zh', hindi: 'hi',
  urdu: 'ur', arabic: 'ar', persian: 'fa', spanish: 'es', french: 'fr',
  german: 'de', italian: 'it', portuguese: 'pt', russian: 'ru', turkish: 'tr',
  dutch: 'nl', polish: 'pl', ukrainian: 'uk', indonesian: 'id', malay: 'ms',
  vietnamese: 'vi', thai: 'th', bengali: 'bn', tamil: 'ta', telugu: 'te',
  marathi: 'mr', gujarati: 'gu', kannada: 'kn', malayalam: 'ml', punjabi: 'pa',
  swedish: 'sv', norwegian: 'no', danish: 'da', finnish: 'fi', greek: 'el',
  hebrew: 'he', czech: 'cs', romanian: 'ro', hungarian: 'hu', filipino: 'tl'
};

export class ExactDirectError extends Error {
  constructor(code, {fallback = true, status = 0, cause} = {}) {
    super(code, cause ? {cause} : undefined);
    this.name = 'ExactDirectError';
    this.code = code;
    // fallback:true => caller should drop to the next source on the ladder
    // (subtitle track / HLS-DASH audio / live), not retry
    // this URL unchanged.
    this.fallback = fallback;
    if (status) this.status = status;
  }
}

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const num = (v, fallback = 0) => (Number.isFinite(Number(v)) ? Number(v) : fallback);
const round3 = (v) => Math.round(v * 1000) / 1000;

function abortError(signal) {
  return signal?.reason instanceof Error ? signal.reason : new ExactDirectError('aborted', {fallback: false});
}
function throwIfAborted(signal) {
  if (signal?.aborted) throw abortError(signal);
}
const sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) return reject(abortError(signal));
  const timer = setTimeout(() => { cleanup(); resolve(); }, ms);
  const onAbort = () => { cleanup(); reject(abortError(signal)); };
  const cleanup = () => { clearTimeout(timer); signal?.removeEventListener?.('abort', onAbort); };
  signal?.addEventListener?.('abort', onAbort, {once: true});
});

// Bounded-concurrency runner; first fatal error stops new work.
async function runPool(items, limit, worker, signal) {
  let next = 0;
  let fatal = null;
  const runners = Array.from({length: Math.max(1, Math.min(limit, items.length))}, async () => {
    while (!fatal && next < items.length) {
      throwIfAborted(signal);
      const index = next++;
      try { await worker(items[index], index); }
      catch (error) { if (!fatal) fatal = error; }
    }
  });
  await Promise.all(runners);
  if (fatal) throw fatal;
}

function timeoutSignal(parent, ms) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new ExactDirectError('request_timeout')), ms);
  const onAbort = () => controller.abort(abortError(parent));
  if (parent?.aborted) onAbort();
  else parent?.addEventListener?.('abort', onAbort, {once: true});
  return {
    signal: controller.signal,
    done() { clearTimeout(timer); parent?.removeEventListener?.('abort', onAbort); }
  };
}

// ---------------------------------------------------------------------------
// Range reader: the ONLY way media bytes enter this module. Enforces 206,
// Content-Range match, and a hard body-length cap so a server that ignores
// Range can never make us download video bytes.
// ---------------------------------------------------------------------------
class RangeReader {
  constructor(url, {fetchImpl, signal, headers = {}, credentials, timeoutMs = 30000, maxMetadataBytes} = {}) {
    this.url = url;
    const rawFetch = fetchImpl || globalThis.fetch;
    this.fetch = (...args) => rawFetch(...args);
    this.signal = signal;
    this.headers = headers;
    this.credentials = credentials;
    this.timeoutMs = timeoutMs;
    this.maxMetadataBytes = maxMetadataBytes ?? DEFAULT_MAX_METADATA_BYTES;
    this.total = null; // file size from Content-Range, once known
    this.contentType = '';
    this.cache = []; // metadata segments only, for header walks
    this.cacheBytes = 0;
    this.stats = {rangeRequests: 0, bytesFetched: 0, metadataBytes: 0, audioBytes: 0, cacheHits: 0};
  }

  #cached(start, end) {
    // Newest first: header walks re-read the position they just probed.
    for (let i = this.cache.length - 1; i >= 0; i -= 1) {
      const seg = this.cache[i];
      if (start >= seg.start && end <= seg.end) {
        this.stats.cacheHits += 1;
        return seg.bytes.subarray(start - seg.start, end - seg.start + 1);
      }
    }
    return null;
  }

  #storeCache(start, bytes) {
    if (bytes.length > 4 * 1024 * 1024) return;
    this.cache.push({start, end: start + bytes.length - 1, bytes});
    this.cacheBytes += bytes.length;
    // Cap segment COUNT as well as bytes: thousands of tiny header probes
    // must not turn every cache lookup into a linear scan over all of them.
    while ((this.cacheBytes > 16 * 1024 * 1024 || this.cache.length > 1024) &&
           this.cache.length > 1) {
      this.cacheBytes -= this.cache.shift().bytes.length;
    }
  }

  async #readBodyCapped(response, maxBytes) {
    if (!response.body?.getReader) {
      const buf = new Uint8Array(await response.arrayBuffer());
      if (buf.length > maxBytes) throw new ExactDirectError('range_unsupported');
      return buf;
    }
    const reader = response.body.getReader();
    const parts = [];
    let length = 0;
    for (;;) {
      const {done, value} = await reader.read();
      if (done) break;
      length += value.length;
      if (length > maxBytes) {
        // Server sent more than the requested range: stop before pulling
        // (potentially video) bytes we never asked for.
        await reader.cancel().catch(() => {});
        throw new ExactDirectError('range_unsupported');
      }
      parts.push(value);
    }
    const out = new Uint8Array(length);
    let offset = 0;
    for (const part of parts) { out.set(part, offset); offset += part.length; }
    return out;
  }

  // Read exactly [start, endInclusive]. purpose: 'metadata' | 'audio'.
  async read(start, end, purpose = 'metadata') {
    start = Math.floor(start); end = Math.floor(end);
    if (start < 0 || end < start) throw new ExactDirectError('invalid_range', {fallback: false});
    if (this.total !== null) {
      if (start >= this.total) throw new ExactDirectError('range_beyond_eof');
      end = Math.min(end, this.total - 1);
    }
    const wanted = end - start + 1;
    if (purpose === 'metadata') {
      const hit = this.#cached(start, end);
      if (hit) return hit.slice();
      if (this.stats.metadataBytes + wanted > this.maxMetadataBytes) {
        throw new ExactDirectError('metadata_too_large');
      }
    }
    const maxSlice = purpose === 'audio' ? 224 * 1024 : wanted;
    const result = new Uint8Array(wanted);
    let cursor = start;
    let emptyHops = 0;
    let totalHops = 0;
    while (cursor <= end) {
      totalHops += 1;
      if (totalHops > Math.max(64, Math.ceil(wanted / 1024) + 8)) {
        throw new ExactDirectError('range_truncated');
      }
      const sliceEnd = Math.min(end, cursor + maxSlice - 1);
      const part = await this.#readSingle(cursor, sliceEnd, purpose);
      if (!part.length) {
        emptyHops += 1;
        if (emptyHops > 2) throw new ExactDirectError('range_truncated');
        continue;
      }
      emptyHops = 0;
      if (cursor - start + part.length > wanted) throw new ExactDirectError('range_mismatch');
      result.set(part, cursor - start);
      cursor += part.length;
    }
    if (purpose === 'metadata') {
      this.stats.metadataBytes += result.length;
      this.#storeCache(start, result);
    }
    return result;
  }

  async #readSingle(start, end, purpose) {
    let lastError = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      throwIfAborted(this.signal);
      const timeout = timeoutSignal(this.signal, this.timeoutMs);
      try {
        this.stats.rangeRequests += 1;
        const response = await this.fetch(this.url, {
          method: 'GET',
          headers: {...this.headers, Range: `bytes=${start}-${end}`},
          ...(this.credentials ? {credentials: this.credentials} : {}),
          signal: timeout.signal
        });
        if (response.status === 200) {
          await response.body?.cancel?.().catch(() => {});
          throw new ExactDirectError('range_unsupported');
        }
        if (response.status === 416) throw new ExactDirectError('range_beyond_eof');
        if (!response.ok && response.status !== 206) {
          await response.body?.cancel?.().catch(() => {});
          const error = new ExactDirectError(`http_${response.status}`, {status: response.status});
          if ([429, 500, 502, 503, 504].includes(response.status) && attempt < 2) {
            lastError = error;
            await sleep(400 * (attempt + 1) + Math.random() * 200, this.signal);
            continue;
          }
          throw error;
        }
        let maxExpected = end - start + 1;
        const range = /^bytes (\d+)-(\d+)\/(\d+|\*)$/u.exec(response.headers.get('content-range') || '');
        if (range) {
          const [rStart, rEnd] = [Number(range[1]), Number(range[2])];
          if (rStart !== start || rEnd > end) {
            await response.body?.cancel?.().catch(() => {});
            throw new ExactDirectError('range_mismatch');
          }
          if (range[3] !== '*') {
            const total = Number(range[3]);
            if (this.total !== null && this.total !== total) throw new ExactDirectError('file_changed');
            this.total = total;
          }
          maxExpected = Math.max(0, rEnd - start + 1);
        }
        if (!this.contentType) this.contentType = response.headers.get('content-type') || '';
        const bytes = await this.#readBodyCapped(response, maxExpected);
        if (!bytes.length) throw new ExactDirectError('range_truncated');
        this.stats.bytesFetched += bytes.length;
        if (purpose === 'audio') this.stats.audioBytes += bytes.length;
        return bytes;
      } catch (error) {
        if (error instanceof ExactDirectError) {
          if (error.code === 'range_truncated' && attempt < 2) {
            lastError = error;
            await sleep(200 * (attempt + 1), this.signal);
            continue;
          }
          throw error;
        }
        if (this.signal?.aborted) throw abortError(this.signal);
        lastError = error;
        if (attempt < 2) { await sleep(400 * (attempt + 1), this.signal); continue; }
        throw new ExactDirectError('media_fetch_failed', {cause: lastError});
      } finally {
        timeout.done();
      }
    }
    throw lastError || new ExactDirectError('media_fetch_failed');
  }

  // Read a byte range that may come back short at EOF (header probes).
  async readUpTo(start, length, purpose = 'metadata') {
    try {
      return await this.read(start, start + length - 1, purpose);
    } catch (error) {
      if (error.code === 'range_beyond_eof' && this.total !== null && start < this.total) {
        return this.read(start, this.total - 1, purpose);
      }
      throw error;
    }
  }
}

// ---------------------------------------------------------------------------
// MP4 / M4A: sample-table demux. Only audio sample ranges are fetched.
// ---------------------------------------------------------------------------
const MP4_AUDIO_CODECS = new Set(['mp4a', 'Opus', 'fLaC', '.mp3', 'ac-3', 'ec-3', 'alac']);
const ascii = (bytes, offset, length) => String.fromCharCode(...bytes.subarray(offset, offset + length));
const u32 = (view, offset) => view.getUint32(offset);
const u64Number = (view, offset) => {
  const value = view.getBigUint64(offset);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new ExactDirectError('mp4_too_large');
  return Number(value);
};

function* mp4Boxes(bytes, start, end) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = start;
  while (pos + 8 <= end) {
    let size = u32(view, pos);
    const type = ascii(bytes, pos + 4, 4);
    let headerSize = 8;
    if (size === 1) {
      if (pos + 16 > end) break;
      size = u64Number(view, pos + 8);
      headerSize = 16;
    } else if (size === 0) {
      size = end - pos;
    }
    if (size < headerSize || pos + size > end) throw new ExactDirectError('invalid_mp4');
    yield {type, start: pos, size, headerSize, dataStart: pos + headerSize, end: pos + size};
    pos += size;
  }
}
const mp4Child = (bytes, parent, type) =>
  [...mp4Boxes(bytes, parent.dataStart, parent.end)].find((box) => box.type === type) || null;
const mp4Children = (bytes, parent, type) =>
  [...mp4Boxes(bytes, parent.dataStart, parent.end)].filter((box) => box.type === type);

function parseMp4Track(moov, trak, movieTimescale, {allowEmpty = false} = {}) {
  const view = new DataView(moov.buffer, moov.byteOffset, moov.byteLength);
  const mdia = mp4Child(moov, trak, 'mdia');
  if (!mdia) return null;
  const hdlr = mp4Child(moov, mdia, 'hdlr');
  const mdhd = mp4Child(moov, mdia, 'mdhd');
  if (!hdlr || !mdhd) return null;
  const handler = ascii(moov, hdlr.dataStart + 8, 4);
  const mdhdVersion = moov[mdhd.dataStart];
  const timescale = mdhdVersion === 1 ? u32(view, mdhd.dataStart + 20) : u32(view, mdhd.dataStart + 12);
  const durationUnits = mdhdVersion === 1
    ? u64Number(view, mdhd.dataStart + 24) : u32(view, mdhd.dataStart + 16);
  if (!timescale) return null;
  const tkhd = mp4Child(moov, trak, 'tkhd');
  const tkhdVersion = tkhd ? moov[tkhd.dataStart] : 0;
  const id = tkhd ? u32(view, tkhd.dataStart + (tkhdVersion === 1 ? 20 : 12)) : 0;
  const enabled = tkhd ? (view.getUint32(tkhd.dataStart) & 0x000001) !== 0 : true;
  // Edit list: only the common single-edit / leading-empty-edit shapes are
  // applied; anything more complex shifts by the first edit and is noted
  // in the module limitations.
  let shift = 0;
  const edts = mp4Child(moov, trak, 'edts');
  const elst = edts && mp4Child(moov, edts, 'elst');
  if (elst) {
    const version = moov[elst.dataStart];
    const count = u32(view, elst.dataStart + 4);
    let pos = elst.dataStart + 8;
    for (let i = 0; i < count && pos < elst.end; i += 1) {
      const segDuration = version === 1 ? u64Number(view, pos) : u32(view, pos);
      const mediaTime = version === 1
        ? Number(view.getBigInt64(pos + 8)) : view.getInt32(pos + 4);
      pos += version === 1 ? 20 : 12;
      if (mediaTime === -1) shift += segDuration / (movieTimescale || timescale);
      else { shift -= mediaTime / timescale; break; }
    }
  }
  const track = {
    id, handler, timescale, duration: durationUnits / timescale, enabled, shift,
    hdlrBytes: moov.slice(hdlr.start, hdlr.end),
    mdhdBytes: moov.slice(mdhd.start, mdhd.end)
  };
  if (handler !== 'soun') return track;
  const minf = mp4Child(moov, mdia, 'minf');
  const stbl = minf && mp4Child(moov, minf, 'stbl');
  if (!stbl) return null;
  const smhd = mp4Child(moov, minf, 'smhd');
  track.smhdBytes = smhd ? moov.slice(smhd.start, smhd.end) : null;
  const stsd = mp4Child(moov, stbl, 'stsd');
  if (!stsd || u32(view, stsd.dataStart + 4) < 1) return null;
  const entryStart = stsd.dataStart + 8;
  const entrySize = u32(view, entryStart);
  track.codec = ascii(moov, entryStart + 4, 4);
  track.stsdBytes = moov.slice(stsd.start, stsd.end);
  const entry = {type: track.codec, start: entryStart, size: entrySize,
    headerSize: 8, dataStart: entryStart + 8, end: entryStart + entrySize};
  // AudioSampleEntry v0 fields; v1/v2 append more, these stay valid.
  if (entry.dataStart + 28 > entry.end || entry.end > moov.length) {
    throw new ExactDirectError('invalid_mp4');
  }
  track.channels = view.getUint16(entry.dataStart + 16);
  track.sampleRate = u32(view, entry.dataStart + 24) / 65536;
  track.encrypted = track.codec === 'enca' ||
    Boolean(mp4Child(moov, entry, 'sinf'));
  const table = (type) => mp4Child(moov, stbl, type);
  const stts = table('stts'); const stsc = table('stsc'); const stsz = table('stsz');
  const stco = table('stco') || table('co64'); const ctts = table('ctts');
  if (!stts || !stsc || !stsz || !stco) return null;
  const runs = (box, valueBytes, signed) => {
    const out = [];
    const count = u32(view, box.dataStart + 4);
    let pos = box.dataStart + 8;
    for (let i = 0; i < count; i += 1) {
      const runCount = u32(view, pos);
      const value = signed && moov[box.dataStart] === 1
        ? view.getInt32(pos + 4) : u32(view, pos + 4);
      out.push([runCount, value]);
      pos += 4 + valueBytes;
    }
    return out;
  };
  const sttsRuns = runs(stts, 4, false);
  const sampleCount = sttsRuns.reduce((sum, [count]) => sum + count, 0);
  if (!sampleCount) {
    if (allowEmpty) {
      track.samples = null;
      return track;
    }
    throw new ExactDirectError('invalid_mp4');
  }
  if (sampleCount > MAX_MP4_SAMPLES) throw new ExactDirectError('mp4_too_many_samples');
  const fixedSize = u32(view, stsz.dataStart + 4);
  if (u32(view, stsz.dataStart + 8) !== sampleCount) throw new ExactDirectError('invalid_mp4');
  const sizes = new Uint32Array(sampleCount);
  for (let i = 0; i < sampleCount; i += 1) {
    sizes[i] = fixedSize || u32(view, stsz.dataStart + 12 + i * 4);
    if (!sizes[i]) throw new ExactDirectError('invalid_mp4');
  }
  const chunkCount = u32(view, stco.dataStart + 4);
  const chunkOffsets = new Float64Array(chunkCount);
  for (let i = 0; i < chunkCount; i += 1) {
    chunkOffsets[i] = stco.type === 'co64'
      ? u64Number(view, stco.dataStart + 8 + i * 8)
      : u32(view, stco.dataStart + 8 + i * 4);
  }
  const stscRuns = [];
  {
    const count = u32(view, stsc.dataStart + 4);
    let pos = stsc.dataStart + 8;
    for (let i = 0; i < count; i += 1) {
      stscRuns.push([u32(view, pos), u32(view, pos + 4)]); // firstChunk, samplesPerChunk
      pos += 12;
    }
  }
  if (!chunkCount || !stscRuns.length || stscRuns[0][0] !== 1) throw new ExactDirectError('invalid_mp4');
  const offsets = new Float64Array(sampleCount);
  {
    let sample = 0;
    for (let chunk = 1; chunk <= chunkCount; chunk += 1) {
      let perChunk = stscRuns[0][1];
      for (const [firstChunk, count] of stscRuns) if (chunk >= firstChunk) perChunk = count;
      let offset = chunkOffsets[chunk - 1];
      for (let i = 0; i < perChunk && sample < sampleCount; i += 1) {
        offsets[sample] = offset;
        offset += sizes[sample];
        sample += 1;
      }
    }
    if (sample !== sampleCount) throw new ExactDirectError('invalid_mp4');
  }
  const deltas = new Uint32Array(sampleCount);
  const presentation = new Float64Array(sampleCount); // seconds, media time
  {
    let sample = 0; let decode = 0;
    for (const [count, delta] of sttsRuns) {
      for (let i = 0; i < count; i += 1) {
        deltas[sample] = delta;
        presentation[sample] = decode / timescale + shift;
        decode += delta;
        sample += 1;
      }
    }
  }
  const cttsOffsets = new Int32Array(sampleCount);
  if (ctts) {
    let sample = 0;
    for (const [count, offset] of runs(ctts, 4, true)) {
      for (let i = 0; i < count && sample < sampleCount; i += 1) {
        cttsOffsets[sample] = offset;
        presentation[sample] += offset / timescale;
        sample += 1;
      }
    }
  }
  track.samples = {count: sampleCount, sizes, offsets, deltas, cttsOffsets, presentation};
  track.audioBytes = sizes.reduce((sum, size) => sum + size, 0);
  track.duration = Math.max(track.duration,
    presentation[sampleCount - 1] + deltas[sampleCount - 1] / timescale);
  return track;
}

// Minimal MP4 box writers for the rebuilt audio-only .m4a.
const concatBytes = (parts) => {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) { out.set(part, offset); offset += part.length; }
  return out;
};
const bytesOf = (...values) => new Uint8Array(values);
const u16Bytes = (v) => bytesOf((v >> 8) & 255, v & 255);
const u32Bytes = (v) => bytesOf((v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255);
const typeBytes = (type) => new Uint8Array([...type].map((c) => c.charCodeAt(0)));
const mp4Box = (type, ...parts) => {
  const payload = concatBytes(parts);
  return concatBytes([u32Bytes(payload.length + 8), typeBytes(type), payload]);
};
const mp4FullBox = (type, version, flags, ...parts) =>
  mp4Box(type, bytesOf(version, (flags >> 16) & 255, (flags >> 8) & 255, flags & 255), ...parts);
const IDENTITY_MATRIX = [0x00010000, 0, 0, 0, 0x00010000, 0, 0, 0, 0x40000000]
  .map(u32Bytes);

function buildM4a(track, first, last, sampleData) {
  const {sizes, deltas, cttsOffsets} = track.samples;
  const count = last - first + 1;
  const durationUnits = deltas.subarray(first, last + 1).reduce((sum, d) => sum + d, 0);
  const durationMs = Math.round(durationUnits / track.timescale * 1000);
  const runBox = (type, values, version = 0) => {
    const entries = [];
    for (let i = 0; i < values.length;) {
      let j = i + 1;
      while (j < values.length && values[j] === values[i]) j += 1;
      entries.push(u32Bytes(j - i), u32Bytes(values[i] >>> 0));
      i = j;
    }
    return mp4FullBox(type, version, 0, u32Bytes(entries.length / 2), ...entries);
  };
  const mdhd = track.mdhdBytes.slice();
  {
    const view = new DataView(mdhd.buffer, mdhd.byteOffset, mdhd.byteLength);
    if (mdhd[8] === 1) view.setBigUint64(8 + 24, BigInt(durationUnits));
    else view.setUint32(8 + 16, durationUnits);
  }
  const mvhd = mp4FullBox('mvhd', 0, 0,
    u32Bytes(0), u32Bytes(0), u32Bytes(1000), u32Bytes(durationMs),
    u32Bytes(0x00010000), u16Bytes(0x0100), u16Bytes(0),
    u32Bytes(0), u32Bytes(0), ...IDENTITY_MATRIX,
    ...Array.from({length: 6}, () => u32Bytes(0)), u32Bytes(2));
  const tkhd = mp4FullBox('tkhd', 0, 7,
    u32Bytes(0), u32Bytes(0), u32Bytes(1), u32Bytes(0), u32Bytes(durationMs),
    u32Bytes(0), u32Bytes(0), u16Bytes(0), u16Bytes(0), u16Bytes(0x0100), u16Bytes(0),
    ...IDENTITY_MATRIX, u32Bytes(0), u32Bytes(0));
  const smhd = track.smhdBytes || mp4FullBox('smhd', 0, 0, u16Bytes(0), u16Bytes(0));
  const dinf = mp4Box('dinf', mp4FullBox('dref', 0, 0, u32Bytes(1), mp4FullBox('url ', 0, 1)));
  const stts = runBox('stts', deltas.subarray(first, last + 1));
  const stsc = mp4FullBox('stsc', 0, 0, u32Bytes(1), u32Bytes(1), u32Bytes(count), u32Bytes(1));
  const stsz = mp4FullBox('stsz', 0, 0, u32Bytes(0), u32Bytes(count),
    ...[...sizes.subarray(first, last + 1)].map(u32Bytes));
  const stco = mp4FullBox('stco', 0, 0, u32Bytes(1), u32Bytes(0)); // patched below
  const cttsValues = cttsOffsets.subarray(first, last + 1);
  const ctts = cttsValues.some((v) => v !== 0)
    ? runBox('ctts', cttsValues, cttsValues.some((v) => v < 0) ? 1 : 0) : null;
  const stblParts = [track.stsdBytes, stts, stsc, stsz, stco, ...(ctts ? [ctts] : [])];
  const stbl = mp4Box('stbl', ...stblParts);
  const minf = mp4Box('minf', smhd, dinf, stbl);
  const mdia = mp4Box('mdia', mdhd, track.hdlrBytes, minf);
  const trak = mp4Box('trak', tkhd, mdia);
  const moov = mp4Box('moov', mvhd, trak);
  const ftyp = mp4Box('ftyp', typeBytes('M4A '), u32Bytes(0),
    typeBytes('M4A '), typeBytes('mp42'), typeBytes('isom'));
  const mdatHeader = concatBytes([u32Bytes(sampleData.length + 8), typeBytes('mdat')]);
  const file = concatBytes([ftyp, moov, mdatHeader, sampleData]);
  // Patch the single stco entry to the mdat payload offset. Its position is
  // derived from the exact part lengths above, never searched for.
  const stcoEntryOffset = ftyp.length + 8 + mvhd.length + 8 + tkhd.length + 8 +
    mdhd.length + track.hdlrBytes.length + 8 + smhd.length + dinf.length + 8 +
    track.stsdBytes.length + stts.length + stsc.length + stsz.length + 8 + 4 + 4;
  new DataView(file.buffer).setUint32(stcoEntryOffset, ftyp.length + moov.length + 8);
  return file;
}

function parseSidxSegments(sidx, sidxEndPos) {
  if (sidx.length < 28) return null;
  const view = new DataView(sidx.buffer, sidx.byteOffset, sidx.byteLength);
  const version = sidx[8];
  const timescale = u32(view, 16);
  if (!timescale) return null;
  let cursor = version === 0 ? 28 : 36;
  const firstOffset = version === 0 ? u32(view, 24) : u64Number(view, 28);
  const earliest = version === 0 ? u32(view, 20) : u64Number(view, 20);
  if (cursor + 4 > sidx.length) return null;
  const refCount = view.getUint16(cursor + 2);
  cursor += 4;
  if (cursor + refCount * 12 > sidx.length || !refCount) return null;
  const segments = [];
  let bytePos = sidxEndPos + firstOffset;
  let timeTicks = earliest;
  for (let i = 0; i < refCount; i += 1) {
    const word0 = u32(view, cursor);
    const refType = (word0 >>> 31) & 1;
    const size = word0 & 0x7fffffff;
    const durTicks = u32(view, cursor + 4);
    cursor += 12;
    if (refType !== 0 || !size) return null; // hierarchical sidx falls back to box walk
    const startSec = timeTicks / timescale;
    const durationSec = durTicks / timescale;
    segments.push({
      start: bytePos,
      end: bytePos + size - 1,
      size,
      startSec,
      endSec: startSec + durationSec,
      durationSec
    });
    bytePos += size;
    timeTicks += durTicks;
  }
  return {segments, totalDurationSec: timeTicks / timescale};
}

function parseMoofTrackSamples(moof, pos, size, track, trex, runningDecode, readerTotal, out) {
  const mView = new DataView(moof.buffer, moof.byteOffset, moof.byteLength);
  const moofBox = {type: 'moof', start: 0, size: moof.length, headerSize: 8, dataStart: 8, end: moof.length};
  for (const traf of mp4Children(moof, moofBox, 'traf')) {
    const tfhd = mp4Child(moof, traf, 'tfhd');
    if (!tfhd || tfhd.dataStart + 8 > tfhd.end) continue;
    const tfhdFlags = u32(mView, tfhd.dataStart) & 0xffffff;
    const tfhdTrackId = u32(mView, tfhd.dataStart + 4);
    if (tfhdTrackId !== track.id) continue; // video/other track: ignore!
    if (mp4Child(moof, traf, 'senc') || mp4Child(moof, traf, 'saiz')) {
      throw new ExactDirectError('fragmented_mp4_encrypted');
    }
    let tfp = tfhd.dataStart + 8;
    let baseDataOffset = null;
    if (tfhdFlags & 0x000001) { baseDataOffset = u64Number(mView, tfp); tfp += 8; }
    if (tfhdFlags & 0x000002) tfp += 4;
    let defDur = trex.defDuration;
    if (tfhdFlags & 0x000008) { defDur = u32(mView, tfp); tfp += 4; }
    let defSize = trex.defSize;
    if (tfhdFlags & 0x000010) { defSize = u32(mView, tfp); tfp += 4; }
    const defaultBaseIsMoof = (tfhdFlags & 0x020000) !== 0;

    const tfdt = mp4Child(moof, traf, 'tfdt');
    if (tfdt) {
      const v = moof[tfdt.dataStart];
      runningDecode = v === 1
        ? u64Number(mView, tfdt.dataStart + 4)
        : u32(mView, tfdt.dataStart + 4);
    }

    let implicitCursor = baseDataOffset ?? (defaultBaseIsMoof ? pos : pos + size + 8);
    for (const trun of mp4Children(moof, traf, 'trun')) {
      if (trun.dataStart + 8 > trun.end) continue;
      const trunVer = moof[trun.dataStart];
      const trunFlags = u32(mView, trun.dataStart) & 0xffffff;
      const count = u32(mView, trun.dataStart + 4);
      if (out.sizes.length + count > MAX_MP4_SAMPLES) {
        throw new ExactDirectError('mp4_too_many_samples');
      }
      let tp = trun.dataStart + 8;
      let sampleCursor = implicitCursor;
      if (trunFlags & 0x000001) {
        const anchor = baseDataOffset ?? (defaultBaseIsMoof ? pos : pos);
        sampleCursor = anchor + mView.getInt32(tp);
        tp += 4;
      }
      if (trunFlags & 0x000004) tp += 4; // first_sample_flags
      for (let i = 0; i < count && tp <= trun.end; i += 1) {
        const dur = (trunFlags & 0x000100) ? u32(mView, tp) : defDur;
        if (trunFlags & 0x000100) tp += 4;
        const sz = (trunFlags & 0x000200) ? u32(mView, tp) : defSize;
        if (trunFlags & 0x000200) tp += 4;
        if (trunFlags & 0x000400) tp += 4; // sample_flags
        let ctts = 0;
        if (trunFlags & 0x000800) {
          ctts = trunVer === 1 ? mView.getInt32(tp) : u32(mView, tp);
          tp += 4;
        }
        if (!sz || sampleCursor < 0) throw new ExactDirectError('invalid_mp4');
        if (readerTotal !== null && sampleCursor + sz > readerTotal) {
          throw new ExactDirectError('invalid_mp4');
        }
        out.sizes.push(sz);
        out.offsets.push(sampleCursor);
        out.deltas.push(dur);
        out.ctts.push(ctts);
        out.pres.push((runningDecode + ctts) / track.timescale + track.shift);
        sampleCursor += sz;
        runningDecode += dur;
      }
      implicitCursor = sampleCursor;
    }
  }
  return runningDecode;
}

async function probeFragmentedMp4(reader, signal, moov, moovBox, startPos, {
  sawFtyp, movieTimescale, movieDuration
}) {
  const mvex = mp4Child(moov, moovBox, 'mvex');
  if (!mvex) throw new ExactDirectError('fragmented_mp4');
  const mvexView = new DataView(moov.buffer, moov.byteOffset, moov.byteLength);
  const trexByTrack = new Map();
  for (const trex of mp4Children(moov, mvex, 'trex')) {
    if (trex.dataStart + 20 > trex.end) continue;
    const tid = u32(mvexView, trex.dataStart + 4);
    trexByTrack.set(tid, {
      defDuration: u32(mvexView, trex.dataStart + 12),
      defSize: u32(mvexView, trex.dataStart + 16),
      defFlags: u32(mvexView, trex.dataStart + 20)
    });
  }
  const tracks = mp4Children(moov, moovBox, 'trak')
    .map((trak) => parseMp4Track(moov, trak, movieTimescale, {allowEmpty: true}))
    .filter(Boolean);
  const audioTracks = tracks.filter((t) => t.handler === 'soun' && t.id);
  if (!audioTracks.length) throw new ExactDirectError('fragmented_mp4_no_audio');
  const track = audioTracks.find((t) => t.enabled && MP4_AUDIO_CODECS.has(t.codec))
    || audioTracks.find((t) => MP4_AUDIO_CODECS.has(t.codec));
  if (!track) {
    const drm = audioTracks.some((t) => t.encrypted);
    throw new ExactDirectError(drm ? 'fragmented_mp4_encrypted' : 'fragmented_mp4_unsupported');
  }
  if (track.encrypted) throw new ExactDirectError('fragmented_mp4_encrypted');

  const trex = trexByTrack.get(track.id) || {defDuration: 0, defSize: 0, defFlags: 0};
  const hasVideoTrack = tracks.some((t) => t.handler === 'vide');

  // fMP4 with sidx (audio-only OR muxed): read the single Segment Index box
  // once (~5KB) instead of walking hundreds of moof boxes. When muxed,
  // buildChunk reads only moof headers + audio sample byte ranges.
  {
    const firstHead = await reader.readUpTo(startPos, 8, 'metadata');
    if (firstHead.length >= 8 && ascii(firstHead, 4, 4) === 'sidx') {
      const fView = new DataView(firstHead.buffer, firstHead.byteOffset, firstHead.byteLength);
      let sidxSize = u32(fView, 0);
      if (sidxSize === 1) {
        const ext = await reader.read(startPos + 8, startPos + 15, 'metadata');
        sidxSize = u64Number(new DataView(ext.buffer, ext.byteOffset, ext.byteLength), 0);
      }
      if (sidxSize >= 28 && sidxSize <= 256 * 1024) {
        const sidxBytes = await reader.read(startPos, startPos + sidxSize - 1, 'metadata');
        const parsedSidx = parseSidxSegments(sidxBytes, startPos + sidxSize);
        if (parsedSidx?.segments?.length) {
          // Preflight first moof only to ensure track isn't encrypted (senc/saiz).
          const seg0 = parsedSidx.segments[0];
          const moofHead = await reader.readUpTo(seg0.start, 8, 'metadata');
          if (moofHead.length >= 8 && ascii(moofHead, 4, 4) === 'moof') {
            const moofSize = u32(new DataView(moofHead.buffer, moofHead.byteOffset, moofHead.byteLength), 0);
            if (moofSize >= 16 && moofSize <= Math.min(seg0.size, 65536)) {
              const moof0 = await reader.read(seg0.start, seg0.start + moofSize - 1, 'metadata');
              const probeOut = {sizes: [], offsets: [], deltas: [], ctts: [], pres: []};
              parseMoofTrackSamples(moof0, seg0.start, moofSize, track, trex, 0, reader.total, probeOut);
            }
          }
          const rawTotal = parsedSidx.segments.reduce((n, s) => n + s.size, 0);
          track.audioBytes = hasVideoTrack ? Math.round(rawTotal * 0.25) : rawTotal;
          track.duration = Math.max(track.duration, movieDuration, parsedSidx.totalDurationSec);
          return {track, tracks, sawFtyp, sidxSegments: parsedSidx.segments, trex};
        }
      }
    }
  }

  const out = {sizes: [], offsets: [], deltas: [], ctts: [], pres: []};
  let runningDecode = 0;

  let pos = startPos;
  for (let boxes = 0; boxes < 20000; boxes += 1) {
    throwIfAborted(signal);
    if (reader.total !== null && pos + 8 > reader.total) break;
    const head = await reader.readUpTo(pos, 8, 'metadata');
    if (head.length < 8) break;
    const hView = new DataView(head.buffer, head.byteOffset, head.byteLength);
    let size = u32(hView, 0);
    const type = ascii(head, 4, 4);
    let headerSize = 8;
    if (size === 1) {
      const ext = await reader.read(pos + 8, pos + 15, 'metadata');
      size = u64Number(new DataView(ext.buffer, ext.byteOffset, ext.byteLength), 0);
      headerSize = 16;
    } else if (size === 0) {
      if (reader.total === null) break;
      size = reader.total - pos;
    }
    if (size < headerSize) throw new ExactDirectError('invalid_mp4');
    if (type === 'mfra') break;
    if (type === 'moof') {
      const moof = await reader.read(pos, pos + size - 1, 'metadata');
      runningDecode = parseMoofTrackSamples(
        moof, pos, size, track, trex, runningDecode, reader.total, out
      );
    }
    pos += size;
  }

  if (!out.sizes.length) throw new ExactDirectError('fragmented_mp4_no_audio');
  track.samples = {
    count: out.sizes.length,
    sizes: Uint32Array.from(out.sizes),
    offsets: Float64Array.from(out.offsets),
    deltas: Uint32Array.from(out.deltas),
    cttsOffsets: Int32Array.from(out.ctts),
    presentation: Float64Array.from(out.pres)
  };
  track.audioBytes = out.sizes.reduce((sum, s) => sum + s, 0);
  const lastIdx = out.sizes.length - 1;
  track.duration = Math.max(track.duration, movieDuration,
    out.pres[lastIdx] + out.deltas[lastIdx] / track.timescale);
  return {track, tracks, sawFtyp, sidxSegments: null, trex};
}

async function probeMp4(reader, signal) {
  // Walk top-level boxes by header only; mdat payloads are skipped by size.
  let moov = null;
  let moovEndPos = 0;
  let pos = 0;
  let sawFtyp = false;
  for (let boxes = 0; boxes < 512; boxes += 1) {
    throwIfAborted(signal);
    if (reader.total !== null && pos + 8 > reader.total) break;
    const head = await reader.readUpTo(pos, 8);
    if (head.length < 8) break;
    const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
    let size = u32(view, 0);
    const type = ascii(head, 4, 4);
    let headerSize = 8;
    if (size === 1) {
      const ext = await reader.read(pos + 8, pos + 15);
      size = u64Number(new DataView(ext.buffer, ext.byteOffset, ext.byteLength), 0);
      headerSize = 16;
    } else if (size === 0) {
      if (reader.total === null) throw new ExactDirectError('invalid_mp4');
      size = reader.total - pos;
    }
    if (size < headerSize) throw new ExactDirectError('invalid_mp4');
    if (type === 'ftyp') sawFtyp = true;
    if (type === 'moof') throw new ExactDirectError('fragmented_mp4');
    if (type === 'moov') {
      moov = await reader.read(pos, pos + size - 1);
      moovEndPos = pos + size;
      break; // moov carries everything; later boxes need no reading
    }
    pos += size;
  }
  if (!moov) throw new ExactDirectError('mp4_moov_not_found');
  const moovBox = {type: 'moov', start: 0, size: moov.length, headerSize: 8, dataStart: 8, end: moov.length};
  if (mp4Child(moov, moovBox, 'pssh')) throw new ExactDirectError('drm_protected');
  const mvhd = mp4Child(moov, moovBox, 'mvhd');
  let movieTimescale = 0; let movieDuration = 0;
  if (mvhd) {
    const view = new DataView(moov.buffer, moov.byteOffset, moov.byteLength);
    if (moov[mvhd.dataStart] === 1) {
      movieTimescale = u32(view, mvhd.dataStart + 20);
      movieDuration = movieTimescale ? u64Number(view, mvhd.dataStart + 24) / movieTimescale : 0;
    } else {
      movieTimescale = u32(view, mvhd.dataStart + 12);
      movieDuration = movieTimescale ? u32(view, mvhd.dataStart + 16) / movieTimescale : 0;
    }
  }
  let tracks;
  let track;
  let sidxSegments = null;
  let sidxTrex = null;
  let demuxKind = 'mp4-audio-samples';
  if (mp4Child(moov, moovBox, 'mvex')) {
    const frag = await probeFragmentedMp4(reader, signal, moov, moovBox, moovEndPos, {
      sawFtyp, movieTimescale, movieDuration
    });
    tracks = frag.tracks;
    track = frag.track;
    sidxSegments = frag.sidxSegments || null;
    sidxTrex = frag.trex || null;
    demuxKind = sidxSegments ? 'mp4-sidx-audio' : 'mp4-fragmented-samples';
  } else {
    tracks = mp4Children(moov, moovBox, 'trak')
      .map((trak) => parseMp4Track(moov, trak, movieTimescale))
      .filter(Boolean);
    const audioTracks = tracks.filter((t) => t.handler === 'soun' && t.samples);
    if (!audioTracks.length) throw new ExactDirectError('no_audio_track');
    track = audioTracks.find((t) => t.enabled && MP4_AUDIO_CODECS.has(t.codec)) ||
      audioTracks.find((t) => MP4_AUDIO_CODECS.has(t.codec));
    if (!track) {
      const drm = audioTracks.some((t) => t.encrypted);
      throw new ExactDirectError(drm ? 'drm_protected' : 'unsupported_audio_codec');
    }
    if (track.encrypted) throw new ExactDirectError('drm_protected');
    if (reader.total !== null) {
      const {offsets, sizes} = track.samples;
      for (let i = 0; i < track.samples.count; i += 1) {
        if (offsets[i] + sizes[i] > reader.total) throw new ExactDirectError('invalid_mp4');
      }
    }
  }
  const duration = Math.max(movieDuration, track.duration);
  if (!(duration > 0)) throw new ExactDirectError('duration_unknown');
  if (sidxSegments) {
    const sidxHasVideo = tracks.some((t) => t.handler === 'vide');
    const selectSidx = (fetchStart, fetchEnd) => sidxSegments.filter(
      (s) => s.endSec > fetchStart && s.startSec < fetchEnd
    );
    return {
      kind: 'direct-audio-track', container: 'mp4', codec: track.codec,
      demux: demuxKind,
      duration, channels: track.channels, sampleRate: track.sampleRate,
      hasVideoTrack: sidxHasVideo,
      bytesPerSecond: track.audioBytes / duration,
      estimateBytes(fetchStart, fetchEnd) {
        const raw = selectSidx(fetchStart, fetchEnd).reduce((n, s) => n + s.size, 0);
        return sidxHasVideo ? Math.round(raw * 0.25) : raw;
      },
      async buildChunk(fetchStart, fetchEnd, {rangeConcurrency = 6} = {}) {
        const picked = selectSidx(fetchStart, fetchEnd);
        if (!picked.length) return null;
        const out = {sizes: [], offsets: [], deltas: [], ctts: [], pres: []};
        let runningDecode = Math.round(picked[0].startSec * track.timescale);
        let sampleData;
        if (!sidxHasVideo) {
          const spanStart = picked[0].start;
          const spanEnd = picked[picked.length - 1].end;
          const chunkBytes = await reader.read(spanStart, spanEnd, 'audio');
          let cur = 0;
          while (cur + 8 <= chunkBytes.length) {
            const bView = new DataView(chunkBytes.buffer, chunkBytes.byteOffset + cur, chunkBytes.length - cur);
            let bSize = u32(bView, 0);
            const bType = ascii(chunkBytes, cur + 4, 4);
            if (bSize === 1 && cur + 16 <= chunkBytes.length) {
              bSize = u64Number(bView, 8);
            }
            if (bSize < 8 || cur + bSize > chunkBytes.length) break;
            if (bType === 'moof') {
              const moofSlice = chunkBytes.subarray(cur, cur + bSize);
              runningDecode = parseMoofTrackSamples(
                moofSlice, spanStart + cur, bSize, track, sidxTrex, runningDecode, reader.total, out
              );
            }
            cur += bSize;
          }
          if (!out.sizes.length) return null;
          const totalSampleBytes = out.sizes.reduce((n, s) => n + s, 0);
          sampleData = new Uint8Array(totalSampleBytes);
          let writeAt = 0;
          for (let i = 0; i < out.sizes.length; i += 1) {
            const relOff = out.offsets[i] - spanStart;
            const sz = out.sizes[i];
            if (relOff < 0 || relOff + sz > chunkBytes.length) {
              throw new ExactDirectError('invalid_mp4');
            }
            sampleData.set(chunkBytes.subarray(relOff, relOff + sz), writeAt);
            writeAt += sz;
          }
        } else {
          // Muxed sidx: read only moof boxes per subsegment, then range-fetch only audio sample bytes.
          for (const seg of picked) {
            let pos = seg.start;
            while (pos + 8 <= seg.end) {
              const head = await reader.readUpTo(pos, 8, 'metadata');
              if (head.length < 8) break;
              const hView = new DataView(head.buffer, head.byteOffset, head.byteLength);
              let bSize = u32(hView, 0);
              const bType = ascii(head, 4, 4);
              if (bSize === 1) {
                const ext = await reader.read(pos + 8, pos + 15, 'metadata');
                bSize = u64Number(new DataView(ext.buffer, ext.byteOffset, ext.byteLength), 0);
              }
              if (bSize < 8 || pos + bSize - 1 > seg.end) break;
              if (bType === 'moof') {
                const moofSlice = await reader.read(pos, pos + bSize - 1, 'metadata');
                runningDecode = parseMoofTrackSamples(
                  moofSlice, pos, bSize, track, sidxTrex, runningDecode, reader.total, out
                );
              }
              pos += bSize;
            }
          }
          if (!out.sizes.length) return null;
          const ranges = [];
          let assembled = 0;
          for (let i = 0; i < out.sizes.length; i += 1) {
            const start = out.offsets[i];
            const sz = out.sizes[i];
            const end = start + sz - 1;
            const prev = ranges[ranges.length - 1];
            if (prev && start === prev.end + 1) { prev.end = end; prev.bytes += sz; }
            else ranges.push({start, end, bytes: sz, at: assembled});
            assembled += sz;
          }
          sampleData = new Uint8Array(assembled);
          await runPool(ranges, clamp(num(rangeConcurrency, 6), 1, 12), async (range) => {
            const bytes = await reader.read(range.start, range.end, 'audio');
            sampleData.set(bytes, range.at);
          }, signal);
        }
        const chunkTrack = {
          ...track,
          samples: {
            count: out.sizes.length,
            sizes: Uint32Array.from(out.sizes),
            deltas: Uint32Array.from(out.deltas),
            cttsOffsets: Int32Array.from(out.ctts),
            presentation: Float64Array.from(out.pres)
          }
        };
        return {
          blob: new Blob([buildM4a(chunkTrack, 0, out.sizes.length - 1, sampleData)], {type: 'audio/mp4'}),
          filename: 'chunk.m4a', mime: 'audio/mp4',
          origin: Math.max(0, out.pres[0] ?? picked[0].startSec),
          audioBytes: sampleData.byteLength, rangeRequests: reader.stats.rangeRequests
        };
      }
    };
  }
  const selectSamples = (fetchStart, fetchEnd) => {
    const {presentation, deltas, count} = track.samples;
    let first = -1; let last = -1;
    for (let i = 0; i < count; i += 1) {
      const sampleEnd = presentation[i] + (deltas[i] / track.timescale);
      if (sampleEnd > fetchStart && presentation[i] < fetchEnd) {
        if (first < 0) first = i;
        last = i;
      }
    }
    return first < 0 ? null : {first, last};
  };
  return {
    kind: 'direct-audio-track', container: sawFtyp ? 'mp4' : 'mp4', codec: track.codec,
    demux: demuxKind,
    duration, channels: track.channels, sampleRate: track.sampleRate,
    hasVideoTrack: tracks.some((t) => t.handler === 'vide'),
    bytesPerSecond: track.audioBytes / duration,
    estimateBytes(fetchStart, fetchEnd) {
      const sel = selectSamples(fetchStart, fetchEnd);
      if (!sel) return 0;
      let bytes = 0;
      for (let i = sel.first; i <= sel.last; i += 1) bytes += track.samples.sizes[i];
      return bytes;
    },
    async buildChunk(fetchStart, fetchEnd, {rangeConcurrency}) {
      const sel = selectSamples(fetchStart, fetchEnd);
      if (!sel) return null;
      const {offsets, sizes, presentation} = track.samples;
      // Merge ONLY byte-contiguous sample ranges: merging across a gap
      // would download whatever (video) lives in the gap.
      const ranges = [];
      let assembled = 0;
      for (let i = sel.first; i <= sel.last; i += 1) {
        const start = offsets[i]; const end = start + sizes[i] - 1;
        const prev = ranges[ranges.length - 1];
        if (prev && start === prev.end + 1) { prev.end = end; prev.bytes += sizes[i]; }
        else ranges.push({start, end, bytes: sizes[i], at: assembled});
        assembled += sizes[i];
      }
      const totalAudio = ranges.reduce((sum, r) => sum + r.bytes, 0);
      const sampleData = new Uint8Array(totalAudio);
      await runPool(ranges, rangeConcurrency, async (range) => {
        const bytes = await reader.read(range.start, range.end, 'audio');
        sampleData.set(bytes, range.at);
      }, signal);
      return {
        blob: new Blob([buildM4a(track, sel.first, sel.last, sampleData)], {type: 'audio/mp4'}),
        filename: 'chunk.m4a', mime: 'audio/mp4',
        origin: Math.max(0, presentation[sel.first]),
        audioBytes: totalAudio, rangeRequests: ranges.length
      };
    }
  };
}

// ---------------------------------------------------------------------------
// WebM (EBML): audio-only files are chunked at cluster boundaries. Muxed
// files (video track, or several audio tracks) are demuxed ONLY when the
// Cues index enumerates the chosen audio track's blocks densely enough to
// prove completeness (CueTrack + CueClusterPosition + CueRelativePosition
// per block); then exactly those block byte ranges are fetched, merged
// only when byte-contiguous, and rebuilt into an audio-only WebM. Sparse
// keyframe/cluster cues, missing cues, or any failed validation refuse
// with 'muxed_webm' before any block payload byte is fetched — fetching a
// whole cluster span would download interleaved video bytes.
// ---------------------------------------------------------------------------
const EBML = {
  header: 0x1A45DFA3, segment: 0x18538067, seekHead: 0x114D9B74, seek: 0x4DBB,
  seekId: 0x53AB, seekPosition: 0x53AC, info: 0x1549A966, timestampScale: 0x2AD7B1,
  duration: 0x4489, tracks: 0x1654AE6B, trackEntry: 0xAE, trackNumber: 0xD7,
  trackType: 0x83, flagDefault: 0x88, flagEnabled: 0xB9, codecId: 0x86, audio: 0xE1,
  samplingFrequency: 0xB5, channels: 0x9F, contentEncodings: 0x6D80,
  cues: 0x1C53BB6B, cuePoint: 0xBB, cueTime: 0xB3, cueTrackPositions: 0xB7,
  cueTrack: 0xF7, cueClusterPosition: 0xF1, cueRelativePosition: 0xF0,
  cueDuration: 0xB2, cueBlockNumber: 0x5378, cluster: 0x1F43B675,
  timestamp: 0xE7, position: 0xA7, prevSize: 0xAB,
  simpleBlock: 0xA3, blockGroup: 0xA0, block: 0xA1, blockDuration: 0x9B,
  void: 0xEC, crc: 0xBF
};
const WEBM_AUDIO_CODECS = new Set(['A_OPUS', 'A_VORBIS', 'A_AAC', 'A_MPEG/L3', 'A_FLAC']);
// Completeness gates for cue-indexed demux. Real audio blocks arrive every
// ~20-60ms (Opus/Vorbis/AAC/MP3) or are laced into blocks spanning at
// most a few hundred ms; keyframe/cluster cues are seconds apart. A file
// whose audio cues are sparser than this cannot be proven complete, so it
// is refused rather than transcribed with silent holes.
const WEBM_CUE_MAX_GAP_SECONDS = 1;
const WEBM_CUE_MAX_MEAN_GAP_SECONDS = 0.25;
const WEBM_MAX_AUDIO_CUES = 2_000_000;
const WEBM_MAX_BLOCK_BYTES = 16 * 1024 * 1024;
const vintLength = (firstByte) => {
  if (!firstByte) throw new ExactDirectError('invalid_webm');
  let length = 1;
  for (let mask = 0x80; !(firstByte & mask); mask >>= 1) length += 1;
  return length;
};
// Value of a vint whose first byte carries the length marker (block track
// numbers). Element IDs keep their marker bits; vint values strip them.
const vintValue = (bytes, pos, length) => {
  let value = bytes[pos] & (0xFF >> length);
  for (let i = 1; i < length; i += 1) value = value * 256 + bytes[pos + i];
  return value;
};

// Parse one EBML element header from an in-memory buffer.
function ebmlHeaderIn(bytes, pos, end) {
  if (pos >= end) return null;
  const idLength = vintLength(bytes[pos]);
  if (idLength > 4 || pos + idLength >= end) throw new ExactDirectError('invalid_webm');
  let id = 0;
  for (let i = 0; i < idLength; i += 1) id = id * 256 + bytes[pos + i];
  const sizeLength = vintLength(bytes[pos + idLength]);
  if (sizeLength > 8 || pos + idLength + sizeLength > end) throw new ExactDirectError('invalid_webm');
  let size = bytes[pos + idLength] & (0xFF >> sizeLength);
  let unknown = size === (0xFF >> sizeLength);
  for (let i = 1; i < sizeLength; i += 1) {
    size = size * 256 + bytes[pos + idLength + i];
    if (bytes[pos + idLength + i] !== 0xFF) unknown = false;
  }
  const dataStart = pos + idLength + sizeLength;
  return {id, size: unknown ? null : size, headerSize: idLength + sizeLength,
    start: pos, dataStart, end: unknown ? end : dataStart + size};
}
function* ebmlChildren(bytes, parent) {
  let pos = parent.dataStart;
  const end = Math.min(parent.end, bytes.length);
  while (pos < end) {
    const element = ebmlHeaderIn(bytes, pos, end);
    if (!element || element.end > end) throw new ExactDirectError('invalid_webm');
    yield element;
    pos = element.end;
  }
}
const ebmlUint = (bytes, element) => {
  let value = 0;
  for (let i = element.dataStart; i < element.end; i += 1) value = value * 256 + bytes[i];
  return value;
};
const ebmlFloat = (bytes, element) => {
  const view = new DataView(bytes.buffer, bytes.byteOffset + element.dataStart,
    element.end - element.dataStart);
  return view.byteLength === 4 ? view.getFloat32(0) : view.getFloat64(0);
};
const ebmlText = (bytes, element) =>
  new TextDecoder().decode(bytes.subarray(element.dataStart, element.end));

// EBML writers for the rebuilt audio-only chunk (init + synthesized
// clusters). Sizes use the smallest vint width that is not the reserved
// all-ones "unknown size" pattern.
function ebmlIdBytes(id) {
  const bytes = [];
  for (let value = id; value > 0; value = Math.floor(value / 256)) bytes.unshift(value % 256);
  return new Uint8Array(bytes.length ? bytes : [0]);
}
function ebmlSizeBytes(size) {
  for (let width = 1; width <= 8; width += 1) {
    if (size < 2 ** (7 * width) - 1) {
      let value = BigInt(size) + (1n << BigInt(7 * width));
      const bytes = new Uint8Array(width);
      for (let i = width - 1; i >= 0; i -= 1) { bytes[i] = Number(value & 0xFFn); value >>= 8n; }
      return bytes;
    }
  }
  throw new ExactDirectError('webm_chunk_too_large');
}
const ebmlElement = (id, payload) =>
  concatBytes([ebmlIdBytes(id), ebmlSizeBytes(payload.length), payload]);
function ebmlUintElement(id, value) {
  const bytes = [];
  for (let v = Math.max(0, Math.round(value)); ; v = Math.floor(v / 256)) {
    bytes.unshift(v % 256);
    if (v < 256) break;
  }
  return ebmlElement(id, new Uint8Array(bytes));
}
// Init segment for a rebuilt chunk: source EBML header + unknown-size
// Segment + Info (TimestampScale only; the source Duration/SeekHead/Cues
// positions would be wrong inside a chunk) + Tracks holding ONLY the
// chosen audio TrackEntry, verbatim (CodecPrivate preserved, track
// number kept so block track vints need no remapping).
function buildWebmInit(ebmlBytes, timestampScale, trackEntryBytes) {
  const segmentHeader = new Uint8Array([0x18, 0x53, 0x80, 0x67,
    0x01, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF]);
  const info = ebmlElement(EBML.info, ebmlUintElement(EBML.timestampScale, timestampScale));
  const tracks = ebmlElement(EBML.tracks, trackEntryBytes);
  return concatBytes([ebmlBytes, segmentHeader, info, tracks]);
}

// Read one element header from the file reading ONLY header bytes,
// staged exactly: 1 byte for the ID length, then ID + first size byte,
// then exactly the remaining size-vint bytes. A fixed-width probe could
// spill past a tiny element (e.g. a 3-byte Timestamp) into the next
// element — in a muxed file that next element is a video block, and not
// even its ID byte may be fetched. Never reads payload bytes.
async function ebmlHeaderAt(reader, pos) {
  const first = await reader.readUpTo(pos, 1);
  if (first.length < 1) return null;
  const idLength = vintLength(first[0]);
  if (idLength > 4) throw new ExactDirectError('invalid_webm');
  let bytes = await reader.readUpTo(pos, idLength + 1);
  if (bytes.length < idLength + 1) return null;
  const sizeLength = vintLength(bytes[idLength]);
  if (sizeLength > 8) throw new ExactDirectError('invalid_webm');
  const headerSize = idLength + sizeLength;
  if (bytes.length < headerSize) bytes = await reader.read(pos, pos + headerSize - 1);
  const element = ebmlHeaderIn(bytes, 0, bytes.length);
  return {...element, start: pos, dataStart: pos + headerSize,
    end: element.size === null ? null : pos + headerSize + element.size};
}
// Peek only the element ID (exact ID bytes) without touching its size
// vint or payload — used to spot a Cluster before deciding to read more.
async function ebmlIdAt(reader, pos) {
  const first = await reader.readUpTo(pos, 1);
  if (first.length < 1) return null;
  const idLength = vintLength(first[0]);
  if (idLength > 4) throw new ExactDirectError('invalid_webm');
  const head = idLength === 1 ? first : await reader.read(pos, pos + idLength - 1);
  if (head.length < idLength) throw new ExactDirectError('invalid_webm');
  let id = 0;
  for (let i = 0; i < idLength; i += 1) id = id * 256 + head[i];
  return id;
}
async function ebmlElementBytes(reader, pos, cap, code) {
  const element = await ebmlHeaderAt(reader, pos);
  if (!element || element.size === null || element.size > cap) throw new ExactDirectError(code);
  const bytes = await reader.read(pos, element.end - 1);
  return {element, bytes};
}

function parseWebmTracks(bytes) {
  const root = ebmlHeaderIn(bytes, 0, bytes.length);
  const tracks = [];
  for (const entry of ebmlChildren(bytes, root)) {
    if (entry.id !== EBML.trackEntry) continue;
    const track = {number: 0, type: 0, codec: '', isDefault: true, channels: 0,
      sampleRate: 0, hasContentEncodings: false,
      entryBytes: bytes.slice(entry.start, entry.end)};
    for (const child of ebmlChildren(bytes, entry)) {
      if (child.id === EBML.trackNumber) track.number = ebmlUint(bytes, child);
      else if (child.id === EBML.trackType) track.type = ebmlUint(bytes, child);
      else if (child.id === EBML.flagDefault) track.isDefault = ebmlUint(bytes, child) !== 0;
      else if (child.id === EBML.codecId) track.codec = ebmlText(bytes, child);
      else if (child.id === EBML.contentEncodings) track.hasContentEncodings = true;
      else if (child.id === EBML.audio) {
        for (const audioChild of ebmlChildren(bytes, child)) {
          if (audioChild.id === EBML.samplingFrequency) track.sampleRate = ebmlFloat(bytes, audioChild);
          else if (audioChild.id === EBML.channels) track.channels = ebmlUint(bytes, audioChild);
        }
      }
    }
    tracks.push(track);
  }
  return tracks;
}

// Every CueTrackPositions entry, flattened. Positions stay relative as
// stored: clusterPos is absolute (segment-relative + segmentDataStart);
// relativePos is the offset of the block from the first byte inside its
// Cluster (spec: 0 = first possible element position in the Cluster), so
// resolving it needs the cluster header size — see probeWebmCluster.
function parseWebmCues(bytes, segmentDataStart, scaleSeconds) {
  const root = ebmlHeaderIn(bytes, 0, bytes.length);
  const entries = [];
  for (const point of ebmlChildren(bytes, root)) {
    if (point.id !== EBML.cuePoint) continue;
    let ticks = null;
    const positions = [];
    for (const child of ebmlChildren(bytes, point)) {
      if (child.id === EBML.cueTime) ticks = ebmlUint(bytes, child);
      else if (child.id === EBML.cueTrackPositions) {
        const entry = {track: null, clusterPos: null, relativePos: null, blockNumber: null};
        for (const sub of ebmlChildren(bytes, child)) {
          if (sub.id === EBML.cueTrack) entry.track = ebmlUint(bytes, sub);
          else if (sub.id === EBML.cueClusterPosition) {
            entry.clusterPos = segmentDataStart + ebmlUint(bytes, sub);
          } else if (sub.id === EBML.cueRelativePosition) entry.relativePos = ebmlUint(bytes, sub);
          else if (sub.id === EBML.cueBlockNumber) entry.blockNumber = ebmlUint(bytes, sub);
        }
        positions.push(entry);
      }
    }
    if (ticks === null) continue;
    for (const entry of positions) {
      if (entry.clusterPos === null) continue;
      entries.push({...entry, ticks, time: ticks * scaleSeconds});
    }
    if (entries.length > WEBM_MAX_AUDIO_CUES * 2) throw new ExactDirectError('webm_unindexed');
  }
  return entries;
}

// Cluster header + Timestamp, header bytes only: the cluster payload
// (interleaved video included) is skipped by size, never read. Child
// headers before the first block (Position/PrevSize/Void) are stepped
// over the same way. Cached per source; ticks is null when the cluster
// carries no Timestamp before its first block.
async function probeWebmCluster(reader, pos, cache) {
  if (cache.has(pos)) return cache.get(pos);
  const element = await ebmlHeaderAt(reader, pos);
  if (!element || element.id !== EBML.cluster) throw new ExactDirectError('muxed_webm');
  const cluster = {pos, dataStart: element.dataStart, end: element.end, ticks: null};
  cache.set(pos, cluster);
  let childPos = element.dataStart;
  for (let steps = 0; steps < 8; steps += 1) {
    if (element.end !== null && childPos >= element.end) break;
    const child = await ebmlHeaderAt(reader, childPos);
    if (!child) break;
    if (child.id === EBML.timestamp) {
      if (child.size === null || child.size > 8) break;
      const valueBytes = await reader.read(child.dataStart, child.end - 1);
      let ticks = 0;
      for (const byte of valueBytes) ticks = ticks * 256 + byte;
      cluster.ticks = ticks;
      break;
    }
    if (child.id === EBML.simpleBlock || child.id === EBML.blockGroup ||
        child.size === null) break;
    childPos = child.end;
  }
  return cluster;
}

// Block header fields from an in-memory SimpleBlock/BlockGroup element:
// track number + signed int16 timecode + where the timecode sits (for
// rebasing). Returns null when the bytes are not a well-formed block.
function webmBlockHeaderIn(bytes, element) {
  try {
    let block = element;
    if (element.id === EBML.blockGroup) {
      block = null;
      for (const child of ebmlChildren(bytes, element)) {
        if (child.id === EBML.block) { block = child; break; }
      }
      if (!block) return null;
    } else if (element.id !== EBML.simpleBlock) return null;
    if (block.size === null || block.size < 5) return null;
    const trackVintLength = vintLength(bytes[block.dataStart]);
    if (trackVintLength > 4 || block.size < trackVintLength + 4) return null;
    const timecodeOffset = block.dataStart + trackVintLength;
    let timecode = bytes[timecodeOffset] * 256 + bytes[timecodeOffset + 1];
    if (timecode >= 32768) timecode -= 65536;
    return {track: vintValue(bytes, block.dataStart, trackVintLength),
      timecode, timecodeOffset};
  } catch {
    return null;
  }
}

// Probe one block element at an absolute file position reading ONLY its
// header fields: element ID + size vint, then track vint + int16
// timecode. The flags byte and every frame byte stay unfetched, so even
// if a cue lied and pointed at a video block, no video frame byte is
// downloaded before the track check rejects it. Staged reads: 4 bytes
// first (ID + size vint + start of the block header), then exactly the
// remaining header-field bytes.
async function probeWebmBlock(reader, pos) {
  // Exactly ID + first size byte first: a wider probe could spill past a
  // tiny non-block element into whatever follows it.
  const head = await reader.readUpTo(pos, 2, 'audio');
  if (head.length < 2 || (head[0] !== EBML.simpleBlock && head[0] !== EBML.blockGroup)) {
    throw new ExactDirectError('muxed_webm');
  }
  const id = head[0];
  const sizeLength = vintLength(head[1]);
  if (sizeLength > 8) throw new ExactDirectError('muxed_webm');
  const headerSize = 1 + sizeLength;
  let headerBytes = head;
  if (headerSize > head.length) headerBytes = await reader.read(pos, pos + headerSize - 1, 'audio');
  if (headerBytes.length < headerSize) throw new ExactDirectError('muxed_webm');
  let element;
  try { element = ebmlHeaderIn(headerBytes, 0, headerBytes.length); }
  catch { throw new ExactDirectError('muxed_webm'); }
  if (element.size === null || element.size < 5 || element.size > WEBM_MAX_BLOCK_BYTES) {
    throw new ExactDirectError('muxed_webm');
  }
  const end = pos + headerSize + element.size;
  if (reader.total !== null && end > reader.total) throw new ExactDirectError('muxed_webm');
  const block = {pos, end, size: element.size, headerSize, id,
    track: null, timecode: null, timecodeOffset: null};
  // Read the Block element's header fields (SimpleBlock payload start, or
  // the Block child inside a BlockGroup, stepping over sibling element
  // headers by size without reading their payloads).
  let fieldsPos = pos + headerSize;
  let fieldsEnd = end;
  if (id === EBML.blockGroup) {
    let childPos = fieldsPos;
    let found = null;
    for (let steps = 0; steps < 16 && childPos < end; steps += 1) {
      const child = await ebmlHeaderAt(reader, childPos);
      if (!child || child.size === null || child.end > end) throw new ExactDirectError('muxed_webm');
      if (child.id === EBML.block) { found = child; break; }
      childPos = child.end;
    }
    if (!found || found.size < 5) throw new ExactDirectError('muxed_webm');
    fieldsPos = found.dataStart;
    fieldsEnd = found.end;
  }
  if (fieldsEnd - fieldsPos < 5) throw new ExactDirectError('muxed_webm');
  // Track vint + int16 timecode, staged: 3 bytes cover the common
  // 1-byte track vint exactly; longer vints fetch exactly the remaining
  // header-field bytes. Frame data starts after track vint + timecode +
  // flags, so none of these reads ever reaches it.
  let fieldBytes = await reader.read(fieldsPos, fieldsPos + 2, 'audio');
  if (fieldBytes.length < 3) throw new ExactDirectError('muxed_webm');
  const trackVintLength = vintLength(fieldBytes[0]);
  if (trackVintLength > 4 || fieldsEnd - fieldsPos < trackVintLength + 4) {
    throw new ExactDirectError('muxed_webm');
  }
  if (fieldBytes.length < trackVintLength + 2) {
    fieldBytes = await reader.read(fieldsPos, fieldsPos + trackVintLength + 1, 'audio');
  }
  if (fieldBytes.length < trackVintLength + 2) throw new ExactDirectError('muxed_webm');
  block.track = vintValue(fieldBytes, 0, trackVintLength);
  let timecode = fieldBytes[trackVintLength] * 256 + fieldBytes[trackVintLength + 1];
  if (timecode >= 32768) timecode -= 65536;
  block.timecode = timecode;
  block.timecodeOffset = fieldsPos + trackVintLength - pos;
  return block;
}

// Locate the Cues element when the SeekHead does not list it: walk
// top-level elements by header only, skipping cluster payloads by size.
// Unknown-size clusters cannot be skipped, so the walk (and the demux)
// gives up — refuse rather than read payload bytes to find the index.
async function locateWebmCues(reader, segmentDataStart, firstClusterPos, signal) {
  let pos = firstClusterPos ?? segmentDataStart;
  for (let steps = 0; steps < 100_000; steps += 1) {
    throwIfAborted(signal);
    if (reader.total !== null && pos >= reader.total) return null;
    let id;
    try { id = await ebmlIdAt(reader, pos); } catch { return null; }
    if (id === null) return null;
    if (id === EBML.cues) return pos;
    let element;
    try { element = await ebmlHeaderAt(reader, pos); } catch { return null; }
    if (!element || element.size === null || element.end <= pos) return null;
    pos = element.end;
  }
  return null;
}

const isWebmRefusalPassthrough = (error) =>
  error?.code === 'aborted' || error?.code === 'range_unsupported' ||
  error?.code === 'range_mismatch' || /^http_/u.test(error?.code || '');

// Muxed/multi-track WebM: accept ONLY a dense per-block audio cue index.
// Everything else throws 'muxed_webm' (fallback) — see header comment.
async function probeWebmCueBlocks({
  reader, signal, ebmlBytes, segmentDataStart, positions, firstClusterPos,
  track, timestampScale, duration, hasVideoTrack
}) {
  const scaleSeconds = timestampScale / 1e9;
  const refuse = () => { throw new ExactDirectError('muxed_webm'); };
  let cuesPos = positions.has(EBML.cues) ? positions.get(EBML.cues) : null;
  if (cuesPos === null) {
    cuesPos = await locateWebmCues(reader, segmentDataStart, firstClusterPos, signal);
  }
  if (cuesPos === null) refuse();
  let cueEntries;
  try {
    const cues = await ebmlElementBytes(reader, cuesPos, 16 * 1024 * 1024, 'muxed_webm');
    cueEntries = parseWebmCues(cues.bytes, segmentDataStart, scaleSeconds);
  } catch (error) {
    if (isWebmRefusalPassthrough(error) || signal?.aborted) throw error;
    refuse();
  }
  // Only cues that name the chosen audio track AND a block position can
  // isolate audio. CueBlockNumber alone would need an intra-cluster
  // header walk over interleaved video blocks — not done here.
  const audioCues = cueEntries
    .filter((entry) => entry.track === track.number && entry.relativePos !== null)
    .sort((a, b) => a.ticks - b.ticks || a.clusterPos - b.clusterPos ||
      a.relativePos - b.relativePos)
    .filter((entry, i, all) => i === 0 || entry.ticks !== all[i - 1].ticks ||
      entry.clusterPos !== all[i - 1].clusterPos ||
      entry.relativePos !== all[i - 1].relativePos);
  if (audioCues.length < 2 || audioCues.length > WEBM_MAX_AUDIO_CUES) refuse();
  for (let i = 1; i < audioCues.length; i += 1) {
    if (audioCues[i].ticks === audioCues[i - 1].ticks) refuse(); // ambiguous index
  }
  const firstTime = audioCues[0].time;
  const lastTime = audioCues[audioCues.length - 1].time;
  const meanGap = (lastTime - firstTime) / (audioCues.length - 1);
  let maxGap = 0;
  for (let i = 1; i < audioCues.length; i += 1) {
    maxGap = Math.max(maxGap, audioCues[i].time - audioCues[i - 1].time);
  }
  if (!(meanGap > 0) || meanGap > WEBM_CUE_MAX_MEAN_GAP_SECONDS ||
      maxGap > WEBM_CUE_MAX_GAP_SECONDS) refuse();
  let durationEstimated = false;
  if (duration > 0) {
    // The index must cover the whole file; a truncated index would make
    // later chunks look like silence instead of a gap.
    const tolerance = Math.max(5, duration * 0.02);
    if (firstTime > tolerance || lastTime < duration - tolerance) refuse();
  } else {
    duration = lastTime + meanGap;
    durationEstimated = true;
  }
  // Resolve block positions (needs each cluster's header size) and check
  // the index is strictly position-monotonic, as a real mux must be.
  const clusterCache = new Map();
  const clusterPositions = [...new Set(audioCues.map((cue) => cue.clusterPos))];
  try {
    await runPool(clusterPositions, 6, async (clusterPos) => {
      await probeWebmCluster(reader, clusterPos, clusterCache);
    }, signal);
  } catch (error) {
    if (isWebmRefusalPassthrough(error) || signal?.aborted) throw error;
    refuse();
  }
  for (let i = 0; i < audioCues.length; i += 1) {
    const cue = audioCues[i];
    const cluster = clusterCache.get(cue.clusterPos);
    cue.blockPos = cluster.dataStart + cue.relativePos;
    if (cue.blockPos < cluster.dataStart ||
        (cluster.end !== null && cue.blockPos >= cluster.end) ||
        (reader.total !== null && cue.blockPos >= reader.total) ||
        (i > 0 && cue.blockPos <= audioCues[i - 1].blockPos)) refuse();
  }
  const blockCache = new Map();
  const validateBlock = (cue, block, nextBlockPos) => {
    if (block.track !== track.number) refuse();
    if (nextBlockPos !== null && block.end > nextBlockPos) refuse();
    const cluster = clusterCache.get(cue.clusterPos);
    if (cluster.end !== null && block.end > cluster.end) refuse();
    if (cluster.ticks !== null) {
      // CueTime must agree with cluster Timestamp + block timecode; a
      // mismatch means the cue does not describe this block.
      const toleranceTicks = Math.max(2, Math.round(0.05 / scaleSeconds));
      if (Math.abs(cluster.ticks + block.timecode - cue.ticks) > toleranceTicks) refuse();
    }
  };
  const probeCueBlock = async (index) => {
    const cue = audioCues[index];
    let block = blockCache.get(cue.blockPos);
    if (!block) {
      block = await probeWebmBlock(reader, cue.blockPos);
      if (blockCache.size > 20_000) blockCache.clear();
      blockCache.set(cue.blockPos, block);
    }
    validateBlock(cue, block,
      index + 1 < audioCues.length ? audioCues[index + 1].blockPos : null);
    return block;
  };
  // Sample-validate the index across the whole file at probe time, so a
  // lying/sparse index refuses here (whole-source fallback) instead of
  // failing chunk by chunk. Also estimates the audio byte rate.
  const sampleCount = Math.min(24, audioCues.length);
  const sampleIndexes = [...new Set(Array.from({length: sampleCount}, (_, i) =>
    Math.round(i * (audioCues.length - 1) / Math.max(1, sampleCount - 1))))];
  let sampledBytes = 0;
  try {
    await runPool(sampleIndexes, 6, async (index) => {
      const block = await probeCueBlock(index);
      sampledBytes += block.end - block.pos;
    }, signal);
  } catch (error) {
    if (isWebmRefusalPassthrough(error) || signal?.aborted) throw error;
    refuse();
  }
  const avgBlockBytes = sampledBytes / sampleIndexes.length;
  const cueTimes = Float64Array.from(audioCues, (cue) => cue.time);
  const lowerBound = (time) => {
    let lo = 0; let hi = cueTimes.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (cueTimes[mid] < time) lo = mid + 1; else hi = mid;
    }
    return lo;
  };
  const selectCues = (fetchStart, fetchEnd) => {
    // Include a block that starts just before the window but plays into
    // it (bounded by the proven max gap).
    const from = lowerBound(fetchStart - maxGap);
    const to = lowerBound(fetchEnd);
    const selected = [];
    for (let i = from; i < to; i += 1) {
      if (audioCues[i].time + maxGap > fetchStart) selected.push(i);
    }
    return selected;
  };
  return {
    kind: 'direct-audio-track', container: 'webm', codec: track.codec,
    demux: 'webm-cue-audio-blocks', indexedAudioBlocks: audioCues.length,
    duration, durationEstimated, channels: track.channels,
    sampleRate: track.sampleRate, hasVideoTrack,
    bytesPerSecond: avgBlockBytes / meanGap,
    estimateBytes(fetchStart, fetchEnd) {
      return Math.round(selectCues(fetchStart, fetchEnd).length * avgBlockBytes) + 2048;
    },
    async buildChunk(fetchStart, fetchEnd, {rangeConcurrency = 6} = {}) {
      const indexes = selectCues(fetchStart, fetchEnd);
      if (!indexes.length) return null;
      const concurrency = clamp(num(rangeConcurrency, 6), 1, 12);
      let headerProbes = 0;
      const blocks = new Array(indexes.length);
      await runPool(indexes, concurrency, async (cueIndex, slot) => {
        if (!blockCache.has(audioCues[cueIndex].blockPos)) headerProbes += 1;
        blocks[slot] = await probeCueBlock(cueIndex);
      }, signal);
      // Merge ONLY byte-contiguous block ranges: merging across a gap
      // would download whatever (video) lives in the gap.
      const ranges = [];
      blocks.forEach((block, slot) => {
        const prev = ranges[ranges.length - 1];
        if (prev && block.pos === prev.end) { prev.end = block.end; prev.slots.push(slot); }
        else ranges.push({start: block.pos, end: block.end, slots: [slot]});
      });
      const blockBytes = new Array(blocks.length);
      await runPool(ranges, concurrency, async (range) => {
        const bytes = await reader.read(range.start, range.end - 1, 'audio');
        for (const slot of range.slots) {
          const block = blocks[slot];
          blockBytes[slot] = bytes.slice(block.pos - range.start, block.end - range.start);
        }
      }, signal);
      // Rebuild: audio-only init + synthesized clusters. Block timecodes
      // are rewritten relative to each synthesized cluster Timestamp
      // (int16 range), so a fresh cluster starts before the delta would
      // overflow; track numbers and frame bytes are verbatim.
      const originTicks = audioCues[indexes[0]].ticks;
      const clusterPayloads = [];
      let current = null;
      let audioBytes = 0;
      indexes.forEach((cueIndex, slot) => {
        const cue = audioCues[cueIndex];
        const block = blocks[slot];
        const bytes = blockBytes[slot];
        const header = webmBlockHeaderIn(bytes,
          {id: block.id, start: 0, dataStart: block.headerSize,
            size: block.size, end: bytes.length});
        if (!header || header.track !== track.number) refuse();
        const deltaTicks = cue.ticks - originTicks;
        if (!current || deltaTicks < current.startDelta ||
            deltaTicks - current.startDelta > 30000) {
          current = {startDelta: deltaTicks, parts: []};
          clusterPayloads.push(current);
        }
        const relative = deltaTicks - current.startDelta;
        bytes[header.timecodeOffset] = (relative >> 8) & 255;
        bytes[header.timecodeOffset + 1] = relative & 255;
        current.parts.push(bytes);
        audioBytes += bytes.length;
      });
      const init = buildWebmInit(ebmlBytes, timestampScale, track.entryBytes);
      const clusters = clusterPayloads.map((cluster) => ebmlElement(EBML.cluster,
        concatBytes([ebmlUintElement(EBML.timestamp, cluster.startDelta),
          ...cluster.parts])));
      return {
        blob: new Blob([init, ...clusters], {type: 'audio/webm'}),
        filename: 'chunk.webm', mime: 'audio/webm',
        origin: originTicks * scaleSeconds,
        audioBytes, rangeRequests: headerProbes + ranges.length
      };
    }
  };
}

// Rebuild fetched audio-only cluster span bytes into clean chunk
// clusters: Timestamp rebased to the chunk origin, blocks of any other
// track (subtitles etc.) dropped, Position/PrevSize/Void/CRC and
// non-cluster elements between clusters dropped. Returns the actual
// media time of the chunk's first cluster as origin.
function rebuildWebmClusterSpan(spanBytes, selected, originTicks, scaleSeconds, trackNumber) {
  const out = [];
  let pos = 0;
  let clusterIndex = 0;
  let firstClusterTicks = null;
  while (pos < spanBytes.length) {
    let element;
    try { element = ebmlHeaderIn(spanBytes, pos, spanBytes.length); } catch { break; }
    if (!element) break;
    if (element.id !== EBML.cluster) {
      if (element.size === null) break;
      pos = element.end;
      continue;
    }
    const fallbackTicks = selected[clusterIndex]
      ? Math.round(selected[clusterIndex].time / scaleSeconds) : originTicks;
    clusterIndex += 1;
    let clusterTicks = null;
    const kept = [];
    let childPos = element.dataStart;
    const clusterEnd = Math.min(element.end, spanBytes.length);
    while (childPos < clusterEnd) {
      let child;
      try { child = ebmlHeaderIn(spanBytes, childPos, clusterEnd); } catch { break; }
      if (!child || child.id === EBML.cluster) break;
      if (child.size === null) { childPos = clusterEnd; break; }
      if (child.end > clusterEnd && element.size !== null) break;
      if (child.id === EBML.timestamp) {
        clusterTicks = ebmlUint(spanBytes, child);
      } else if (child.id === EBML.simpleBlock || child.id === EBML.blockGroup) {
        const header = webmBlockHeaderIn(spanBytes, child);
        if (!header || header.track === trackNumber) {
          kept.push(spanBytes.slice(child.start, Math.min(child.end, clusterEnd)));
        }
      }
      childPos = child.end;
    }
    const ticks = clusterTicks ?? fallbackTicks;
    if (firstClusterTicks === null) firstClusterTicks = ticks;
    out.push(ebmlElement(EBML.cluster, concatBytes([
      ebmlUintElement(EBML.timestamp, Math.max(0, ticks - originTicks)), ...kept
    ])));
    pos = element.size === null ? childPos : element.end;
    if (pos <= element.start) break;
  }
  if (!out.length) throw new ExactDirectError('webm_unindexed');
  return {bytes: concatBytes(out),
    origin: (firstClusterTicks ?? originTicks) * scaleSeconds};
}

async function probeWebm(reader, signal) {
  const first = await ebmlHeaderAt(reader, 0);
  if (!first || first.id !== EBML.header || first.size === null) {
    throw new ExactDirectError('invalid_webm');
  }
  const ebmlBytes = await reader.read(0, first.end - 1);
  const segment = await ebmlHeaderAt(reader, first.end);
  if (!segment || segment.id !== EBML.segment) throw new ExactDirectError('invalid_webm');
  const segmentDataStart = segment.dataStart;
  // Locate Info/Tracks/Cues via SeekHead when present; otherwise walk
  // top-level elements by header, skipping payloads by size. Reaching a
  // Cluster before Tracks means we cannot prove what tracks exist.
  const positions = new Map();
  let pos = segmentDataStart;
  let firstClusterPos = null;
  for (let steps = 0; steps < 32; steps += 1) {
    throwIfAborted(signal);
    if (reader.total !== null && pos >= reader.total) break;
    if (await ebmlIdAt(reader, pos) === EBML.cluster) { firstClusterPos = pos; break; }
    const element = await ebmlHeaderAt(reader, pos);
    if (!element) break;
    if (element.size === null) throw new ExactDirectError('webm_unindexed');
    if ([EBML.info, EBML.tracks, EBML.cues].includes(element.id) && !positions.has(element.id)) {
      positions.set(element.id, pos);
    }
    if (element.id === EBML.seekHead) {
      const {bytes} = await ebmlElementBytes(reader, pos, 1024 * 1024, 'webm_unindexed');
      const root = ebmlHeaderIn(bytes, 0, bytes.length);
      for (const seek of ebmlChildren(bytes, root)) {
        if (seek.id !== EBML.seek) continue;
        let seekId = null; let seekPosition = null;
        for (const child of ebmlChildren(bytes, seek)) {
          if (child.id === EBML.seekId) {
            seekId = 0;
            for (let i = child.dataStart; i < child.end; i += 1) seekId = seekId * 256 + bytes[i];
          } else if (child.id === EBML.seekPosition) seekPosition = ebmlUint(bytes, child);
        }
        if (seekId !== null && seekPosition !== null && !positions.has(seekId)) {
          positions.set(seekId, segmentDataStart + seekPosition);
        }
      }
      if (positions.has(EBML.tracks) && positions.has(EBML.info)) break;
    }
    pos = element.end;
  }
  if (!positions.has(EBML.tracks)) throw new ExactDirectError('webm_tracks_not_found');
  const tracksElement = await ebmlElementBytes(reader, positions.get(EBML.tracks),
    4 * 1024 * 1024, 'webm_unindexed');
  const tracks = parseWebmTracks(tracksElement.bytes);
  const audioTracks = tracks.filter((track) => track.type === 2);
  if (!audioTracks.length) throw new ExactDirectError('no_audio_track');
  const track = audioTracks.find((t) => t.isDefault && WEBM_AUDIO_CODECS.has(t.codec)) ||
    audioTracks.find((t) => WEBM_AUDIO_CODECS.has(t.codec));
  if (!track) throw new ExactDirectError('unsupported_audio_codec');
  if (track.hasContentEncodings) throw new ExactDirectError('drm_protected');
  const hasVideoTrack = tracks.some((t) => t.type === 1);

  let timestampScale = 1_000_000;
  let duration = 0;
  if (positions.has(EBML.info)) {
    const info = await ebmlElementBytes(reader, positions.get(EBML.info),
      1024 * 1024, 'webm_unindexed');
    const root = ebmlHeaderIn(info.bytes, 0, info.bytes.length);
    for (const child of ebmlChildren(info.bytes, root)) {
      if (child.id === EBML.timestampScale) timestampScale = ebmlUint(info.bytes, child) || timestampScale;
      else if (child.id === EBML.duration) duration = ebmlFloat(info.bytes, child) * timestampScale / 1e9;
    }
  }
  const scaleSeconds = timestampScale / 1e9;

  // Muxed (video present) or multi-audio: only a dense per-block audio
  // cue index can isolate the chosen track without fetching other
  // tracks' bytes. Anything else refuses inside probeWebmCueBlocks.
  if (hasVideoTrack || audioTracks.length > 1) {
    return probeWebmCueBlocks({
      reader, signal, ebmlBytes, segmentDataStart, positions,
      firstClusterPos, track, timestampScale, duration, hasVideoTrack
    });
  }

  // Single audio track (subtitle/other tracks may exist; their blocks
  // are dropped at rebuild and never declared in the chunk Tracks).
  // Cluster index: Cues if present, else a header-only cluster walk
  // (payloads skipped by size; file is already proven video-free).
  let clusters = [];
  if (positions.has(EBML.cues)) {
    const cues = await ebmlElementBytes(reader, positions.get(EBML.cues),
      16 * 1024 * 1024, 'webm_unindexed');
    const byClusterPos = new Map();
    for (const entry of parseWebmCues(cues.bytes, segmentDataStart, scaleSeconds)) {
      const existing = byClusterPos.get(entry.clusterPos);
      if (!existing || (entry.track === track.number && existing.track !== track.number)) {
        byClusterPos.set(entry.clusterPos, entry);
      }
    }
    clusters = [...byClusterPos.values()]
      .map((entry) => ({time: entry.time, pos: entry.clusterPos, end: null}))
      .sort((a, b) => a.pos - b.pos);
  }
  if (!clusters.length) {
    if (firstClusterPos === null) {
      // SeekHead shortcut stopped the walk early; resume skipping by size.
      let walkPos = segmentDataStart;
      for (let steps = 0; steps < 64; steps += 1) {
        if (await ebmlIdAt(reader, walkPos) === EBML.cluster) { firstClusterPos = walkPos; break; }
        const element = await ebmlHeaderAt(reader, walkPos);
        if (!element || element.size === null) break;
        walkPos = element.end;
      }
    }
    if (firstClusterPos === null) throw new ExactDirectError('webm_unindexed');
    let walkPos = firstClusterPos;
    while (reader.total === null || walkPos < reader.total) {
      throwIfAborted(signal);
      const element = await ebmlHeaderAt(reader, walkPos);
      if (!element || element.id !== EBML.cluster) break;
      if (element.size === null) throw new ExactDirectError('webm_unindexed');
      const child = await ebmlHeaderAt(reader, element.dataStart);
      if (!child || child.id !== EBML.timestamp || child.size === null || child.size > 8) {
        throw new ExactDirectError('webm_unindexed');
      }
      const valueBytes = await reader.read(child.dataStart, child.end - 1);
      let ticks = 0;
      for (const byte of valueBytes) ticks = ticks * 256 + byte;
      clusters.push({time: ticks * scaleSeconds, pos: walkPos, end: element.end});
      walkPos = element.end;
      if (clusters.length > 200_000) throw new ExactDirectError('webm_unindexed');
    }
    if (!clusters.length) throw new ExactDirectError('webm_unindexed');
  }
  let durationEstimated = false;
  if (!(duration > 0)) {
    const last = clusters[clusters.length - 1];
    const prevGap = clusters.length > 1 ? last.time - clusters[clusters.length - 2].time : 10;
    duration = last.time + clamp(prevGap, 1, 30);
    durationEstimated = true;
  }
  const selectClusters = (fetchStart, fetchEnd) => {
    const selected = [];
    for (let i = 0; i < clusters.length; i += 1) {
      const cluster = clusters[i];
      const nextTime = i + 1 < clusters.length ? clusters[i + 1].time : duration;
      if (nextTime > fetchStart && cluster.time < fetchEnd) selected.push(cluster);
    }
    return selected;
  };
  const clusterEnd = async (cluster) => {
    if (cluster.end === null) {
      const element = await ebmlHeaderAt(reader, cluster.pos);
      if (!element || element.id !== EBML.cluster || element.size === null) {
        throw new ExactDirectError('webm_unindexed');
      }
      cluster.end = element.end;
    }
    return cluster.end;
  };
  return {
    kind: 'direct-audio-track', container: 'webm', codec: track.codec,
    demux: 'webm-clusters',
    duration, durationEstimated, channels: track.channels, sampleRate: track.sampleRate,
    hasVideoTrack: false,
    bytesPerSecond: reader.total && duration ? reader.total / duration : 0,
    estimateBytes(fetchStart, fetchEnd) {
      const selected = selectClusters(fetchStart, fetchEnd);
      if (!selected.length) return 0;
      const last = selected[selected.length - 1];
      const knownEnd = last.end ?? (reader.total || last.pos);
      return Math.max(0, knownEnd - selected[0].pos);
    },
    async buildChunk(fetchStart, fetchEnd) {
      const selected = selectClusters(fetchStart, fetchEnd);
      if (!selected.length) return null;
      const start = selected[0].pos;
      const end = await clusterEnd(selected[selected.length - 1]);
      // Clusters are contiguous in practice; one range covers the span.
      // The file is proven video-free, so the span holds no video bytes;
      // other tracks' blocks inside it are dropped at rebuild.
      const spanBytes = await reader.read(start, end - 1, 'audio');
      const originTicks = Math.round(selected[0].time / scaleSeconds);
      const rebuilt = rebuildWebmClusterSpan(
        spanBytes, selected, originTicks, scaleSeconds, track.number);
      const init = buildWebmInit(ebmlBytes, timestampScale, track.entryBytes);
      return {
        blob: new Blob([init, rebuilt.bytes], {type: 'audio/webm'}),
        filename: 'chunk.webm', mime: 'audio/webm', origin: rebuilt.origin,
        audioBytes: rebuilt.bytes.length, rangeRequests: 1
      };
    }
  };
}

// ---------------------------------------------------------------------------
// Chunk plan: 2-min primer -> 5-min -> 10-min steady (quotaMode: 2 -> 10).
// Same chunk shape as exact-engine.js planChunks, except the primer is
// 2 minutes even when startAt > 0 (a seek deserves a fast primer too).
// ---------------------------------------------------------------------------
export function planChunks(duration, {
  startAt = 0, endAt = null, quotaMode = false,
  overlapSeconds = OVERLAP_SECONDS, maxChunkSeconds = STEADY_SECONDS
} = {}) {
  const total = num(duration);
  if (!(total > 0)) return [];
  const cap = clamp(num(maxChunkSeconds, STEADY_SECONDS), 30, STEADY_SECONDS);
  const limit = endAt === null ? total : clamp(num(endAt, total), 0, total);
  let t = clamp(num(startAt), 0, limit);
  const chunks = [];
  while (t < limit) {
    const index = chunks.length;
    const nominal = index === 0 ? PRIMER_SECONDS
      : (quotaMode || index >= 2 ? STEADY_SECONDS : SECOND_SECONDS);
    const coreEnd = Math.min(limit, t + Math.min(nominal, cap));
    chunks.push({
      index, coreStart: t, coreEnd,
      fetchStart: Math.max(0, t - overlapSeconds),
      fetchEnd: Math.min(total, coreEnd + overlapSeconds)
    });
    t = coreEnd;
  }
  return chunks;
}

// ---------------------------------------------------------------------------
// Groq Whisper (same request shape as precise-pipeline.mjs #transcribe).
// ---------------------------------------------------------------------------
async function fetchJson(fetchImpl, url, options, {signal, timeoutMs, timeoutCode}) {
  const timeout = timeoutSignal(signal, timeoutMs);
  try {
    const response = await fetchImpl(url, {...options, signal: timeout.signal});
    let result = null;
    try { result = await response.json(); } catch { /* error body may not be JSON */ }
    return {response, result};
  } catch (error) {
    if (signal?.aborted) throw abortError(signal);
    if (timeout.signal.aborted) throw new ExactDirectError(timeoutCode);
    throw error;
  } finally {
    timeout.done();
  }
}

async function transcribeChunk(chunkAudio, {
  groqKey, fetchImpl, signal, language, prompt, stats, timeoutMs = 180000
}) {
  // Rotate v3 -> turbo on quota (separate free-tier buckets, per roadmap).
  const models = ['whisper-large-v3', 'whisper-large-v3-turbo'];
  let lastError = null;
  for (const model of models) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      throwIfAborted(signal);
      const form = new FormData();
      form.append('file', chunkAudio.blob, chunkAudio.filename);
      form.append('model', model);
      form.append('response_format', 'verbose_json');
      form.append('timestamp_granularities[]', 'segment');
      form.append('timestamp_granularities[]', 'word');
      form.append('temperature', '0');
      if (language) form.append('language', language);
      if (prompt) form.append('prompt', prompt);
      let response; let result;
      try {
        stats.whisperRequests += 1;
        ({response, result} = await fetchJson(fetchImpl,
          'https://api.groq.com/openai/v1/audio/transcriptions',
          {method: 'POST', headers: {Authorization: `Bearer ${groqKey}`}, body: form},
          {signal, timeoutMs, timeoutCode: 'groq_timeout'}));
      } catch (error) {
        if (error.code === 'aborted' || signal?.aborted) throw error;
        lastError = error.code === 'groq_timeout' ? error
          : new ExactDirectError('groq_connection_failed', {cause: error});
        if (attempt < 2) { await sleep(600 * (attempt + 1), signal); continue; }
        break;
      }
      if (response.ok && result) return {...result, model};
      const status = response.status;
      const code = status === 401 ? 'groq_auth_failed'
        : status === 403 ? 'groq_access_forbidden'
        : status === 429 ? 'groq_quota_exceeded'
        : status === 413 ? 'groq_file_too_large' : 'groq_transcription_failed';
      lastError = new ExactDirectError(code, {status});
      if ([401, 403, 413].includes(status)) throw lastError;
      if (status === 429) break; // rotate model instead of hammering this one
      if ([500, 502, 503, 504].includes(status) && attempt < 2) {
        const retryAfter = Number(response.headers.get('retry-after'));
        await sleep(Number.isFinite(retryAfter) && retryAfter > 0
          ? Math.min(retryAfter * 1000, 30000) : 800 * (attempt + 1), signal);
        continue;
      }
      break;
    }
    if (lastError?.code !== 'groq_quota_exceeded') break;
  }
  throw lastError || new ExactDirectError('groq_transcription_failed');
}

// ---------------------------------------------------------------------------
// Gemini batch translation (ID-keyed JSON; timestamps never sent).
// ---------------------------------------------------------------------------
class Translator {
  constructor({geminiKey, targetLanguage, fetchImpl, signal, stats}) {
    this.geminiKey = geminiKey;
    this.targetLanguage = targetLanguage;
    const rawFetch = fetchImpl || globalThis.fetch;
    this.fetch = (...args) => rawFetch(...args);
    this.signal = signal;
    this.stats = stats;
    this.usage = new Map();
    this.unavailable = new Set();
    this.disabled = false; // auth failure: stop asking, keep source cues
    this.lastError = null;
  }

  #claim(model, rpm, rpd) {
    if (this.unavailable.has(model)) return false;
    const now = Date.now();
    const today = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit'
    }).format(new Date());
    const usage = this.usage.get(model) || {today, daily: 0, minute: []};
    if (usage.today !== today) { usage.today = today; usage.daily = 0; }
    usage.minute = usage.minute.filter((stamp) => now - stamp < 60000);
    if (usage.minute.length >= rpm || usage.daily >= rpd) return false;
    usage.minute.push(now);
    usage.daily += 1;
    this.usage.set(model, usage);
    return true;
  }

  async #translateBatch(cues) {
    const instruction = 'Translate every segment faithfully, idiomatically, and naturally for native viewers. Use the full batch as context, keep a one-to-one output mapping, and preserve names, numbers, technical terms, tone, intent, and sentence boundaries. Prefer concise natural wording that can be read within duration_seconds without dropping meaning. Do not explain, merge, or add information. Return only a JSON array with the keys id and text.';
    const prompt = JSON.stringify({
      source_language: 'auto',
      target_language: this.targetLanguage,
      segments: cues.map((cue, id) => ({
        id, text: cue.source,
        duration_seconds: Math.max(0.25, cue.end - cue.start).toFixed(2)
      })),
      output_format: [{id: 0, text: 'translated text'}]
    });
    let lastError = new ExactDirectError('translation_pool_exhausted');
    for (const [model, rpm, rpd, structured] of TRANSLATION_MODELS) {
      if (!this.#claim(model, rpm, rpd)) continue;
      try {
        this.stats.geminiRequests += 1;
        const {response, result} = await fetchJson(this.fetch,
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-goog-api-key': this.geminiKey
            },
            body: JSON.stringify({
              systemInstruction: {parts: [{text: instruction}]},
              contents: [{role: 'user', parts: [{text: prompt}]}],
              generationConfig: {
                ...(structured ? {responseMimeType: 'application/json'} : {}),
                temperature: 0.15
              }
            })
          },
          {signal: this.signal, timeoutMs: 90000, timeoutCode: 'gemini_translation_timeout'});
        if (!response.ok) {
          const error = new ExactDirectError(`gemini_translation_${response.status}`,
            {status: response.status});
          if (response.status === 404) this.unavailable.add(model);
          if ([401, 403].includes(response.status)) { this.disabled = true; throw error; }
          throw error;
        }
        const raw = (result?.candidates?.[0]?.content?.parts || [])
          .map((part) => part.text || '').join('').trim()
          .replace(/^```(?:json)?\s*|\s*```$/giu, '');
        const start = raw.indexOf('['); const end = raw.lastIndexOf(']');
        if (start < 0 || end < start) throw new ExactDirectError('gemini_translation_invalid');
        const items = JSON.parse(raw.slice(start, end + 1));
        const byId = new Map(items.map((item) => [Number(item.id), String(item.text || '').trim()]));
        if (byId.size !== cues.length || cues.some((_, id) => !byId.get(id))) {
          throw new ExactDirectError('gemini_translation_incomplete');
        }
        return cues.map((_, id) => byId.get(id));
      } catch (error) {
        if (error.code === 'aborted' || this.signal?.aborted) throw error;
        lastError = error;
        if (this.disabled) break;
      }
    }
    throw lastError;
  }

  // Mutates cue.translated in place. A failed batch keeps source text as
  // the translation and records the error — cues are never lost to
  // translation trouble.
  async translate(cues) {
    if (!cues.length || this.disabled || !this.geminiKey) {
      for (const cue of cues) cue.translated = cue.translated || cue.source;
      return;
    }
    const batches = [];
    for (let i = 0; i < cues.length; i += TRANSLATE_BATCH) {
      batches.push(cues.slice(i, i + TRANSLATE_BATCH));
    }
    await runPool(batches, 3, async (batch) => {
      if (this.disabled) {
        for (const cue of batch) cue.translated = cue.source;
        return;
      }
      try {
        const translated = await this.#translateBatch(batch);
        batch.forEach((cue, i) => { cue.translated = translated[i]; });
      } catch (error) {
        if (error.code === 'aborted' || this.signal?.aborted) throw error;
        this.lastError = error;
        for (const cue of batch) cue.translated = cue.source;
      }
    }, this.signal);
  }
}

// ---------------------------------------------------------------------------
// Whisper result -> cues. Long segments split on word timestamps; segment
// timing is preserved on every cue (segmentStart/segmentEnd) and words keep
// absolute media times.
// ---------------------------------------------------------------------------
function cuesFromWhisper(result, {origin, chunk, duration}) {
  const words = (result.words || []).map((word) => ({
    text: String(word.word || word.text || '').trim(),
    start: origin + num(word.start),
    end: origin + num(word.end, word.start)
  })).filter((word) => word.text && word.end >= word.start)
    .sort((a, b) => a.start - b.start);
  const cues = [];
  for (const segment of result.segments || []) {
    const text = String(segment.text || '').replace(/\s+/gu, ' ').trim();
    const start = origin + num(segment.start);
    const end = Math.max(start + 0.05, origin + num(segment.end, segment.start));
    if (!text) continue;
    // Hallucination guards (music/silence inventions): drop only when the
    // model itself is confident there was no speech.
    if (num(segment.no_speech_prob) > 0.6 && num(segment.avg_logprob, 0) < -1) continue;
    if (num(segment.compression_ratio) > 2.6 && text.length > 40) continue;
    const segWords = words.filter((word) => {
      const mid = (word.start + word.end) / 2;
      return mid >= start - 0.05 && mid <= end + 0.05;
    });
    const pieces = [];
    if (segWords.length > 1 && (end - start > 8 || text.length > 84)) {
      const cjk = (text.match(/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/gu) || []).length;
      const joiner = cjk > text.length * 0.3 ? '' : ' ';
      let group = [];
      const flushGroup = () => {
        if (!group.length) return;
        pieces.push({
          text: group.map((w) => w.text).join(joiner).trim(),
          start: group[0].start, end: Math.max(group[group.length - 1].end, group[0].start + 0.05),
          words: group
        });
        group = [];
      };
      for (const word of segWords) {
        group.push(word);
        const span = word.end - group[0].start;
        const chars = group.reduce((sum, w) => sum + w.text.length + 1, 0);
        const sentenceEnd = /[.!?\u061f\u3002\uff01\uff1f\u2026]["'\u00bb\u201d)]*$/u.test(word.text);
        if (span >= 7 || chars >= 84 || (sentenceEnd && span >= 1.2)) flushGroup();
      }
      flushGroup();
    }
    if (!pieces.length) pieces.push({text, start, end, words: segWords});
    for (const piece of pieces) {
      if (!piece.text) continue;
      const cueStart = clamp(piece.start, 0, duration);
      const cueEnd = clamp(Math.max(piece.end, cueStart + 0.05), 0, Math.max(duration, cueStart + 0.05));
      cues.push({
        id: `direct:${chunk.index}:${cueStart.toFixed(3)}`,
        start: round3(cueStart), end: round3(cueEnd),
        source: piece.text, translated: '',
        words: piece.words.map((w) => ({text: w.text, start: round3(w.start), end: round3(w.end)})),
        segmentStart: round3(start), segmentEnd: round3(end),
        chunkIndex: chunk.index
      });
    }
  }
  // Ownership: only cues whose midpoint lies in this chunk's CORE survive;
  // overlap context belongs to the neighbouring chunk (no double-print).
  const isLast = chunk.coreEnd >= duration - 0.001;
  return cues.filter((cue) => {
    const mid = (cue.start + cue.end) / 2;
    return mid >= chunk.coreStart && (isLast || mid < chunk.coreEnd);
  }).sort((a, b) => a.start - b.start);
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------
async function probeSource(url, options) {
  const reader = new RangeReader(url, options);
  const head = await reader.readUpTo(0, 16);
  if (head.length < 8) throw new ExactDirectError('media_too_small');
  let source;
  if (head[0] === 0x1A && head[1] === 0x45 && head[2] === 0xDF && head[3] === 0xA3) {
    source = await probeWebm(reader, options.signal);
  } else if (ascii(head, 4, 4) === 'ftyp' || ascii(head, 4, 4) === 'styp' ||
             ascii(head, 4, 4) === 'moov' || ascii(head, 4, 4) === 'mdat' ||
             ascii(head, 4, 4) === 'free' || ascii(head, 4, 4) === 'skip') {
    source = await probeMp4(reader, options.signal);
  } else if (ascii(head, 0, 3) === 'FLV') {
    throw new ExactDirectError('flv_stream');
  } else {
    // MP3/OGG/WAV/HLS playlists etc. are other builders' rungs.
    throw new ExactDirectError('unsupported_container');
  }
  source.reader = reader;
  source.fileBytes = reader.total;
  reader.cache.length = 0;
  reader.cacheBytes = 0;
  return source;
}

const publicMeta = (source) => ({
  kind: source.kind, // 'direct-audio-track' — passes assertAudioOnly()
  container: source.container, codec: source.codec,
  demux: source.demux || null,
  ...(source.indexedAudioBlocks ? {indexedAudioBlocks: source.indexedAudioBlocks} : {}),
  duration: round3(source.duration),
  durationEstimated: Boolean(source.durationEstimated),
  channels: source.channels || 0, sampleRate: source.sampleRate || 0,
  hasVideoTrack: Boolean(source.hasVideoTrack), drm: false,
  fileBytes: source.fileBytes, bytesPerSecond: Math.round(source.bytesPerSecond || 0)
});

/**
 * Probe a direct media URL WITHOUT downloading audio or video payload:
 * headers/moov/tracks metadata only. Resolves to publicMeta(), or throws
 * ExactDirectError with .fallback=true (muxed_webm, fragmented_mp4,
 * drm_protected, range_unsupported, unsupported_container, http_403, ...).
 */
export async function probeDirectMedia(url, {
  fetchImpl = fetch, signal, headers, credentials, maxMetadataBytes
} = {}) {
  if (!url) throw new ExactDirectError('url_missing', {fallback: false});
  const source = await probeSource(url,
    {fetchImpl, signal, headers, credentials, maxMetadataBytes});
  return {...publicMeta(source), stats: {...source.reader.stats}};
}

/**
 * Full direct-audio Exact preparation for one media URL.
 *
 * Options: url, groqKey, geminiKey, targetLanguage (config.targetLanguage),
 * sourceLanguage (ISO code, optional; else detected on the primer and
 * locked), startAt/endAt seconds, quotaMode, concurrency (chunks, default
 * 3), rangeConcurrency (default 6), headers/credentials for the media
 * fetch, fetchImpl, signal, onEvent({type,...}).
 *
 * Resolves {ok, source, duration, language, cues, chunks, gaps, stats,
 * translationError}. Per-chunk failures are isolated (chunks[].status
 * 'done'|'covered'|'failed', gaps lists failed cores); probe-level
 * refusals and Groq auth failures throw ExactDirectError (fallback:true).
 */
export async function prepareDirectExact({
  url, groqKey, geminiKey = '', targetLanguage = 'en', sourceLanguage = '',
  startAt = 0, endAt = null, quotaMode = false,
  concurrency = 3, rangeConcurrency = 6,
  fetchImpl = fetch, signal, headers, credentials, maxMetadataBytes, onEvent
} = {}) {
  if (!url) throw new ExactDirectError('url_missing', {fallback: false});
  if (!groqKey) throw new ExactDirectError('groq_key_missing', {fallback: false});
  const emit = (event) => { try { onEvent?.(event); } catch { /* listener bug */ } };
  const stats = {whisperRequests: 0, geminiRequests: 0};
  const source = await probeSource(url,
    {fetchImpl, signal, headers, credentials, maxMetadataBytes});
  const duration = source.duration;
  emit({type: 'probe', source: publicMeta(source)});
  // Cap chunk seconds so estimated audio stays under Groq's file cap
  // (high-bitrate audio: 10 min can exceed 25MB above ~333kbps).
  const maxChunkSeconds = source.bytesPerSecond > 0
    ? clamp(Math.floor(GROQ_MAX_FILE_BYTES / source.bytesPerSecond), 60, STEADY_SECONDS)
    : STEADY_SECONDS;
  const plan = planChunks(duration, {startAt, endAt, quotaMode, maxChunkSeconds});
  if (!plan.length) throw new ExactDirectError('duration_unknown');
  emit({type: 'plan', chunks: plan.map((c) => ({...c}))});
  const translator = new Translator({
    geminiKey, targetLanguage, fetchImpl, signal, stats
  });
  const needsTranslation = Boolean(geminiKey && targetLanguage);
  const normalizeWhisperSource = (raw) => {
    const code = String(raw || '').trim().toLowerCase();
    if (!code || code === 'auto' || code === 'automatic' || code === 'und') return '';
    if (code === 'ak' || code === 'rw' || code === 'zu') return '';
    if (code.startsWith('zh')) return 'zh';
    if (code.startsWith('pt')) return 'pt';
    if (code === 'fil') return 'tl';
    if (code === 'nb') return 'no';
    return code.split(/[-_]/)[0];
  };
  let lockedLanguage = normalizeWhisperSource(sourceLanguage);
  let detectedLanguage = '';
  const allCues = [];
  const chunkResults = plan.map((chunk) => ({...chunk, status: 'pending', cueCount: 0, error: ''}));

  const splitTimeRange = async (chunk, record) => {
    const mid = (chunk.coreStart + chunk.coreEnd) / 2;
    const halves = [
      {...chunk, coreEnd: mid, fetchEnd: Math.min(duration, mid + OVERLAP_SECONDS), _subChunk: true, _subLabel: `${chunk.index}a`},
      {...chunk, coreStart: mid, fetchStart: Math.max(0, mid - OVERLAP_SECONDS), _subChunk: true, _subLabel: `${chunk.index}b`}
    ];
    let cueCount = 0;
    const subCues = [];
    for (const half of halves) {
      const res = await processChunk(half, subCues);
      cueCount += res;
    }
    if (record && !chunk._subChunk) {
      record.status = cueCount ? 'done' : 'covered';
      record.cueCount = cueCount;
      emit({type: 'chunk-done', chunk: {...chunk}, status: record.status, cues: subCues});
    }
    return cueCount;
  };

  const processChunk = async (chunk, subCueCollector = null) => {
    const isSub = Boolean(chunk._subChunk);
    const record = isSub ? null : chunkResults[chunk.index];
    if (!isSub) emit({type: 'chunk-start', chunk: {...chunk}});
    try {
      throwIfAborted(signal);
      if (source.estimateBytes(chunk.fetchStart, chunk.fetchEnd) > GROQ_MAX_FILE_BYTES &&
          chunk.coreEnd - chunk.coreStart > 30) {
        return await splitTimeRange(chunk, record);
      }
      const audio = await source.buildChunk(chunk.fetchStart, chunk.fetchEnd,
        {rangeConcurrency: clamp(num(rangeConcurrency, 6), 1, 12)});
      if (!audio) { // no audio samples/clusters in range: covered, not failed
        if (record) {
          record.status = 'covered';
          emit({type: 'chunk-done', chunk: {...chunk}, status: 'covered', cues: []});
        }
        return 0;
      }
      if (audio.blob.size > GROQ_MAX_FILE_BYTES + 1024 * 1024) {
        if (chunk.coreEnd - chunk.coreStart > 30) {
          return await splitTimeRange(chunk, record);
        }
        throw new ExactDirectError('chunk_too_large');
      }
      // Gated prompt carryover: last owned source text steadies spelling.
      let prior = null;
      for (const cue of allCues) {
        if (cue.end <= chunk.coreStart && (!prior || cue.end > prior.end)) prior = cue;
      }
      const result = await transcribeChunk(audio, {
        groqKey, fetchImpl, signal, stats,
        language: lockedLanguage || undefined,
        prompt: prior ? prior.source.slice(-200) : undefined
      });
      if (!detectedLanguage && result.language) {
        detectedLanguage = String(result.language).trim().toLowerCase();
        if (!lockedLanguage) {
          const baseIso = detectedLanguage.split(/[-_]/)[0];
          lockedLanguage = LANGUAGE_CODES[detectedLanguage]
            || (/^[a-z]{2,3}$/.test(baseIso) ? baseIso : '');
        }
      }
      const cues = cuesFromWhisper(result, {origin: audio.origin, chunk, duration});
      const sameLanguage = lockedLanguage &&
        lockedLanguage.split('-')[0] === String(targetLanguage).split('-')[0];
      if (needsTranslation && !sameLanguage) await translator.translate(cues);
      else for (const cue of cues) cue.translated = cue.source;
      allCues.push(...cues);
      if (subCueCollector) subCueCollector.push(...cues);
      if (record) {
        record.status = cues.length ? 'done' : 'covered';
        record.cueCount = cues.length;
        emit({type: 'chunk-done', chunk: {...chunk}, status: record.status, cues});
      }
      return cues.length;
    } catch (error) {
      if (error.code === 'aborted' || signal?.aborted) throw error;
      if (['groq_auth_failed', 'groq_access_forbidden', 'fragmented_mp4_encrypted',
           'invalid_mp4', 'invalid_webm', ...DIRECT_FALLBACK_CODES].includes(error.code)) {
        throw error;
      }
      if (record) {
        record.status = 'failed';
        record.error = error.code || error.message;
        emit({type: 'chunk-error', chunk: {...chunk}, error: record.error});
      }
      return 0;
    }
  };

  // Primer first, alone: fastest first-exact cues + language lock, then
  // the remaining chunks with bounded parallelism (process-as-arrives).
  await processChunk(plan[0]);
  if (plan.length > 1) {
    await runPool(plan.slice(1), clamp(num(concurrency, 3), 1, 6),
      (chunk) => processChunk(chunk), signal);
  }
  allCues.sort((a, b) => a.start - b.start || a.end - b.end);
  const gaps = chunkResults.filter((c) => c.status === 'failed')
    .map((c) => ({coreStart: c.coreStart, coreEnd: c.coreEnd, error: c.error}));
  const result = {
    ok: gaps.length === 0,
    source: publicMeta(source),
    duration: round3(duration),
    language: lockedLanguage || detectedLanguage,
    targetLanguage,
    cues: allCues,
    chunks: chunkResults,
    gaps,
    translationError: translator.lastError?.code || '',
    stats: {...source.reader.stats, ...stats}
  };
  emit({type: 'done', ok: result.ok, cueCount: allCues.length, gaps});
  return result;
}

export const DIRECT_FALLBACK_CODES = Object.freeze([
  'muxed_webm', 'fragmented_mp4', 'drm_protected', 'range_unsupported',
  'range_mismatch', 'unsupported_container', 'unsupported_audio_codec',
  'no_audio_track', 'webm_unindexed', 'webm_tracks_not_found',
  'mp4_moov_not_found', 'metadata_too_large', 'duration_unknown'
]);

// Also expose for classic-script/worker integrators that cannot import.
globalThis.LingoExactDirect = {
  prepareDirectExact, probeDirectMedia, planChunks,
  ExactDirectError, DIRECT_FALLBACK_CODES
};
