// Lingo Exact captions — HTTP-FLV / FLV audio-tag streaming demuxer.
//
// Reads FLV bytes incrementally (ReadableStream or Uint8Array), parses
// tag headers on arrival, extracts ONLY 0x08 (Audio: AAC/MP3) tags into
// scheduled .m4a/.mp3 chunks (2m -> 5m -> 10m, 5s overlap), and DISCARDS
// every 0x09 (Video) tag immediately without buffering video bytes.

import {buildM4aFromAacFrames, parseAudioSpecificConfigBytes} from './exact-hls.js';

const FLV_DEFAULT_SCHEDULE_SEC = [120, 300, 600];
const FLV_DEFAULT_OVERLAP_SEC = 5;
const FLV_MAX_CHUNK_BYTES = 18 * 1024 * 1024;
const FLV_MAX_SCRIPT_TAG_BYTES = 256 * 1024;

export class ExactFlvError extends Error {
  constructor(code, message, details = {}) {
    super(message || code);
    this.name = 'ExactFlvError';
    this.code = code;
    Object.assign(this, details);
  }
}

export function parseFlvHeader(bytes) {
  if (!bytes || bytes.length < 9) {
    throw new ExactFlvError('flv_truncated', 'FLV header shorter than 9 bytes');
  }
  if (bytes[0] !== 0x46 || bytes[1] !== 0x4c || bytes[2] !== 0x56) {
    throw new ExactFlvError('not_flv', 'Input does not begin with FLV signature');
  }
  const version = bytes[3];
  const flags = bytes[4];
  const dataOffset = ((bytes[5] * 16777216) + (bytes[6] << 16) + (bytes[7] << 8) + bytes[8]) >>> 0;
  if (dataOffset < 9 || dataOffset > 1024 * 1024) {
    throw new ExactFlvError('flv_bad_header', `Invalid FLV header offset ${dataOffset}`);
  }
  return {
    version,
    hasAudio: Boolean(flags & 0x04),
    hasVideo: Boolean(flags & 0x01),
    dataOffset,
  };
}

// Minimal AMF0 Number('duration') scanner inside FLV 0x12 script tags.
function extractFlvScriptDuration(payload) {
  const target = 'duration';
  const len = payload.length;
  for (let i = 0; i + 2 + target.length + 9 <= len; i += 1) {
    if (payload[i] !== 0x00 || payload[i + 1] !== target.length) continue;
    let match = true;
    for (let j = 0; j < target.length; j += 1) {
      if (payload[i + 2 + j] !== target.charCodeAt(j)) { match = false; break; }
    }
    if (!match) continue;
    const typeOff = i + 2 + target.length;
    if (payload[typeOff] === 0x00 && typeOff + 9 <= len) {
      const dv = new DataView(payload.buffer, payload.byteOffset + typeOff + 1, 8);
      const val = dv.getFloat64(0, false);
      if (Number.isFinite(val) && val > 0 && val < 86400 * 14) return val;
    }
  }
  return 0;
}

class ByteCursor {
  constructor() {
    this.chunks = [];
    this.headOffset = 0;
    this.totalAvailable = 0;
  }

  push(chunk) {
    if (!chunk || !chunk.length) return;
    this.chunks.push(chunk);
    this.totalAvailable += chunk.length;
  }

  peek(n) {
    if (this.totalAvailable < n) return null;
    if (this.chunks[0].length - this.headOffset >= n) {
      return this.chunks[0].subarray(this.headOffset, this.headOffset + n);
    }
    const out = new Uint8Array(n);
    let copied = 0;
    let idx = 0;
    let off = this.headOffset;
    while (copied < n) {
      const c = this.chunks[idx];
      const take = Math.min(n - copied, c.length - off);
      out.set(c.subarray(off, off + take), copied);
      copied += take;
      idx += 1;
      off = 0;
    }
    return out;
  }

  read(n) {
    if (this.totalAvailable < n) return null;
    let out;
    if (this.chunks[0].length - this.headOffset >= n) {
      out = new Uint8Array(this.chunks[0].subarray(this.headOffset, this.headOffset + n));
    } else {
      out = this.peek(n);
    }
    this.skip(n);
    return out;
  }

  skip(n) {
    const drop = Math.min(n, this.totalAvailable);
    let left = drop;
    while (left > 0 && this.chunks.length) {
      const avail = this.chunks[0].length - this.headOffset;
      if (left < avail) {
        this.headOffset += left;
        left = 0;
      } else {
        left -= avail;
        this.chunks.shift();
        this.headOffset = 0;
      }
    }
    this.totalAvailable -= drop;
    return drop;
  }
}

export function createFlvAudioDemuxer({
  chunkScheduleSec = FLV_DEFAULT_SCHEDULE_SEC,
  overlapSec = FLV_DEFAULT_OVERLAP_SEC,
  maxChunkBytes = FLV_MAX_CHUNK_BYTES,
  onHeader,
  onMeta,
  onChunk,
} = {}) {
  const buf = new ByteCursor();
  let state = 'header'; // 'header' | 'skip-header-ext' | 'prev-size' | 'tag-hdr' | 'tag-body' | 'skip-video' | 'skip-script'
  let headerInfo = null;
  let headerSkipRemaining = 0;
  let tagMeta = null;
  let skipVideoRemaining = 0;
  let skipScriptRemaining = 0;

  let aacConfig = null;
  let audioKind = null; // 'aac' | 'mp3'
  let unsupportedAudioFormats = new Set();
  let audioBytesBuffered = 0;
  let frameBuffer = []; // {tsSec, data, samples?}

  let scheduleStep = 0;
  let firstAudioTsSec = null;
  let coreStartSec = 0;
  const spanForStep = (step) =>
    chunkScheduleSec[Math.min(step, chunkScheduleSec.length - 1)] || 600;
  let coreEndSec = spanForStep(0);

  const stats = {
    audioTags: 0,
    audioBytesExtracted: 0,
    videoTagsDiscarded: 0,
    videoBytesDiscarded: 0,
    scriptTagsSeen: 0,
    chunksEmitted: 0,
    durationSec: 0,
    firstTsSec: null,
    lastTsSec: 0,
  };
  let ended = false;
  const pendingEmits = [];

  const queueChunkBuild = (windowFrames, chunkCoreStart, chunkCoreEnd) => {
    if (!windowFrames.length) return;
    const idx = stats.chunksEmitted;
    stats.chunksEmitted += 1;
    let builtBytes;
    let mimeType;
    let extension;
    if (audioKind === 'aac') {
      if (!aacConfig) return;
      const sampleRate = aacConfig.extensionSamplingFrequency || aacConfig.samplingFrequency;
      const defaultSamples = aacConfig.gaFrameLengthFlag ? 960 : 1024;
      const m4a = buildM4aFromAacFrames(
        windowFrames.map((f) => ({data: f.data, samples: f.samples || defaultSamples})),
        aacConfig
      );
      builtBytes = m4a;
      mimeType = 'audio/mp4';
      extension = 'm4a';
      void sampleRate;
    } else if (audioKind === 'mp3') {
      let len = 0;
      for (const f of windowFrames) len += f.data.length;
      builtBytes = new Uint8Array(len);
      let at = 0;
      for (const f of windowFrames) { builtBytes.set(f.data, at); at += f.data.length; }
      mimeType = 'audio/mpeg';
      extension = 'mp3';
    } else {
      return;
    }
    const fetchStart = windowFrames[0].tsSec;
    const last = windowFrames[windowFrames.length - 1];
    const fetchEnd = Math.max(chunkCoreEnd, last.tsSec + 0.05);
    const chunk = {
      index: idx,
      bytes: builtBytes,
      blob: new Blob([builtBytes], {type: mimeType}),
      mimeType,
      extension,
      filename: `flv-${String(idx).padStart(3, '0')}.${extension}`,
      startSec: fetchStart,
      endSec: fetchEnd,
      coreStartSec: chunkCoreStart,
      coreEndSec: chunkCoreEnd,
      whisperReady: true,
      videoBytesDiscarded: stats.videoBytesDiscarded,
    };
    if (onChunk) pendingEmits.push(Promise.resolve().then(() => onChunk(chunk)));
  };

  const emitWindowUpTo = (cutCoreEndSec) => {
    const startFetch = Math.max(0, coreStartSec - overlapSec);
    const windowFrames = frameBuffer.filter((f) => f.tsSec >= startFetch);
    queueChunkBuild(windowFrames, coreStartSec, cutCoreEndSec);
    // Retain ONLY <= overlapSec frames needed for next chunk boundary.
    const nextFetchStart = Math.max(0, cutCoreEndSec - overlapSec);
    frameBuffer = frameBuffer.filter((f) => f.tsSec >= nextFetchStart);
    audioBytesBuffered = frameBuffer.reduce((s, f) => s + f.data.length, 0);
    coreStartSec = cutCoreEndSec;
    scheduleStep += 1;
    coreEndSec = coreStartSec + spanForStep(scheduleStep);
  };

  const processAudioTag = (payload, tsSec) => {
    if (!payload.length) return;
    stats.audioTags += 1;
    const soundFormat = (payload[0] >> 4) & 0x0f;
    if (soundFormat === 10) {
      if (payload.length < 2) return;
      const packetType = payload[1];
      if (packetType === 0) {
        try {
          aacConfig = parseAudioSpecificConfigBytes(payload.subarray(2));
          audioKind = 'aac';
        } catch (err) {
          throw new ExactFlvError('flv_unsupported_audio', err?.message || 'Unsupported FLV AAC config');
        }
        return;
      }
      if (packetType === 1) {
        if (!aacConfig) return;
        const frame = payload.subarray(2);
        if (!frame.length) return;
        audioKind = 'aac';
        if (firstAudioTsSec === null) {
          firstAudioTsSec = tsSec;
          coreStartSec = tsSec;
          coreEndSec = tsSec + spanForStep(0);
          stats.firstTsSec = tsSec;
        }
        stats.lastTsSec = Math.max(stats.lastTsSec, tsSec);
        stats.audioBytesExtracted += frame.length;
        frameBuffer.push({tsSec, data: frame, samples: aacConfig.gaFrameLengthFlag ? 960 : 1024});
        audioBytesBuffered += frame.length;
      }
    } else if (soundFormat === 2) {
      const frame = payload.subarray(1);
      if (!frame.length) return;
      if (audioKind && audioKind !== 'mp3') return;
      audioKind = 'mp3';
      if (firstAudioTsSec === null) {
        firstAudioTsSec = tsSec;
        coreStartSec = tsSec;
        coreEndSec = tsSec + spanForStep(0);
        stats.firstTsSec = tsSec;
      }
      stats.lastTsSec = Math.max(stats.lastTsSec, tsSec);
      stats.audioBytesExtracted += frame.length;
      frameBuffer.push({tsSec, data: frame});
      audioBytesBuffered += frame.length;
    } else {
      unsupportedAudioFormats.add(soundFormat);
      return;
    }

    if (audioBytesBuffered >= maxChunkBytes && frameBuffer.length) {
      const cutAt = Math.max(coreStartSec + 1, tsSec);
      emitWindowUpTo(cutAt);
    } else if (tsSec >= coreEndSec + overlapSec && frameBuffer.length) {
      emitWindowUpTo(coreEndSec);
    }
  };

  const stepMachine = () => {
    while (true) {
      if (state === 'header') {
        const hdr = buf.read(9);
        if (!hdr) return;
        headerInfo = parseFlvHeader(hdr);
        if (!headerInfo.hasAudio) {
          throw new ExactFlvError('flv_no_audio', 'FLV header declares hasAudio=0');
        }
        if (onHeader) onHeader(headerInfo);
        headerSkipRemaining = headerInfo.dataOffset - 9;
        state = headerSkipRemaining > 0 ? 'skip-header-ext' : 'prev-size';
      } else if (state === 'skip-header-ext') {
        const skipped = buf.skip(headerSkipRemaining);
        headerSkipRemaining -= skipped;
        if (headerSkipRemaining > 0) return;
        state = 'prev-size';
      } else if (state === 'prev-size') {
        if (!buf.read(4)) return;
        state = 'tag-hdr';
      } else if (state === 'tag-hdr') {
        const h = buf.read(11);
        if (!h) return;
        const tagType = h[0] & 0x1f;
        const dataSize = (h[1] << 16) | (h[2] << 8) | h[3];
        const tsMs = ((h[7] << 24) | (h[4] << 16) | (h[5] << 8) | h[6]) >>> 0;
        tagMeta = {tagType, dataSize, tsSec: Math.max(0, tsMs / 1000)};
        if (tagType === 0x09) {
          // Video tag: never buffer, discard payload bytes immediately on arrival.
          stats.videoTagsDiscarded += 1;
          stats.videoBytesDiscarded += dataSize;
          skipVideoRemaining = dataSize;
          state = skipVideoRemaining > 0 ? 'skip-video' : 'prev-size';
        } else {
          state = 'tag-body';
        }
      } else if (state === 'skip-video') {
        const dropped = buf.skip(skipVideoRemaining);
        skipVideoRemaining -= dropped;
        if (skipVideoRemaining > 0) return;
        state = 'prev-size';
      } else if (state === 'skip-script') {
        const dropped = buf.skip(skipScriptRemaining);
        skipScriptRemaining -= dropped;
        if (skipScriptRemaining > 0) return;
        state = 'prev-size';
      } else if (state === 'tag-body') {
        if (tagMeta.tagType === 0x12 && tagMeta.dataSize > FLV_MAX_SCRIPT_TAG_BYTES) {
          skipScriptRemaining = tagMeta.dataSize;
          state = 'skip-script';
          continue;
        }
        const payload = buf.read(tagMeta.dataSize);
        if (!payload) return;
        if (tagMeta.tagType === 0x08) {
          processAudioTag(payload, tagMeta.tsSec);
        } else if (tagMeta.tagType === 0x12) {
          stats.scriptTagsSeen += 1;
          const dur = extractFlvScriptDuration(payload);
          if (dur > stats.durationSec) {
            stats.durationSec = dur;
            if (onMeta) onMeta({durationSec: dur});
          }
        }
        state = 'prev-size';
      }
    }
  };

  const drainPending = async () => {
    while (pendingEmits.length) {
      await pendingEmits.shift();
    }
  };

  return {
    stats,
    async push(chunk) {
      if (ended) return;
      const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
      buf.push(bytes);
      stepMachine();
      await drainPending();
    },
    async finish() {
      if (ended) return stats;
      ended = true;
      if (!headerInfo) {
        throw new ExactFlvError('flv_truncated', 'FLV stream ended before header');
      }
      if (!audioKind && unsupportedAudioFormats.size) {
        throw new ExactFlvError('flv_unsupported_audio',
          `Unsupported FLV SoundFormat (${[...unsupportedAudioFormats].join(', ')})`);
      }
      if (frameBuffer.length) {
        const startFetch = Math.max(0, coreStartSec - overlapSec);
        const tailFrames = frameBuffer.filter((f) => f.tsSec >= startFetch);
        const lastTs = tailFrames.length ? tailFrames[tailFrames.length - 1].tsSec + 0.05 : coreStartSec;
        const tailEnd = Math.max(stats.durationSec || 0, lastTs);
        queueChunkBuild(tailFrames, coreStartSec, tailEnd);
        frameBuffer = [];
      }
      await drainPending();
      if (stats.chunksEmitted === 0) {
        throw new ExactFlvError('flv_no_audio_frames', 'FLV stream contained no decodable audio frames');
      }
      return stats;
    }
  };
}

export async function downloadExactFlvAudio(url, {
  fetch: fetchOpt,
  signal,
  credentials = 'include',
  headers,
  onProbe,
  onChunk,
  chunkScheduleSec,
  overlapSec,
  maxBytes = 512 * 1024 * 1024,
  maxDurationSec = 4 * 3600,
  maxFallbackBytes = 256 * 1024 * 1024,
} = {}) {
  const fetchFn = fetchOpt || globalThis.fetch?.bind(globalThis);
  if (!fetchFn) throw new ExactFlvError('no_fetch', 'No fetch implementation available');
  const res = await fetchFn(url, {credentials, headers, signal});
  if (!res.ok) {
    throw new ExactFlvError(`http_${res.status}`, `HTTP ${res.status} fetching FLV stream`, {status: res.status});
  }
  let probed = false;
  const demuxer = createFlvAudioDemuxer({
    chunkScheduleSec,
    overlapSec,
    onHeader: (hdr) => {
      if (!probed) {
        probed = true;
        onProbe?.({container: 'flv', hasAudio: hdr.hasAudio, hasVideo: hdr.hasVideo});
      }
    },
    onMeta: (meta) => onProbe?.(meta),
    onChunk,
  });

  if (res.body?.getReader) {
    const reader = res.body.getReader();
    let totalBytes = 0;
    try {
      while (true) {
        if (signal?.aborted) {
          await reader.cancel().catch(() => {});
          throw new ExactFlvError('aborted', 'Aborted');
        }
        const {done, value} = await reader.read();
        if (done) break;
        if (value?.length) {
          totalBytes += value.length;
          await demuxer.push(value);
          const span = demuxer.stats.firstTsSec !== null
            ? demuxer.stats.lastTsSec - demuxer.stats.firstTsSec : 0;
          if (totalBytes >= maxBytes || span >= maxDurationSec) {
            await reader.cancel().catch(() => {});
            break;
          }
        }
      }
    } catch (err) {
      await reader.cancel().catch(() => {});
      throw err;
    }
  } else {
    const cl = Number(res.headers?.get?.('content-length'));
    if (Number.isFinite(cl) && cl > maxFallbackBytes) {
      throw new ExactFlvError('flv_too_large', `FLV stream exceeds ${maxFallbackBytes} byte cap`);
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.length > maxFallbackBytes) {
      throw new ExactFlvError('flv_too_large', `FLV stream exceeds ${maxFallbackBytes} byte cap`);
    }
    await demuxer.push(bytes);
  }
  const finalStats = await demuxer.finish();
  return {
    durationSec: finalStats.durationSec,
    stats: finalStats,
  };
}
