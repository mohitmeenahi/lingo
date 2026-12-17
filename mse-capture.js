// Lingo MSE audio capture (MAIN world, no chrome.* APIs).
//
// Hooks MediaSource.addSourceBuffer + SourceBuffer.appendBuffer in the
// page's own JS world and copies AUDIO segments as the player buffers
// them, posting each copy to player-probe-bridge.js (isolated world),
// which relays it to background.js. This is the prospective MSE rung of
// docs-audio-download-research.md: already-buffered audio cannot be
// extracted retroactively (buffered ranges carry no bytes), so capture
// only sees appends made AFTER injection. Inject as early as possible
// (ideally before playback starts); a SourceBuffer created before
// injection is still hooked via the prototype, but its appends are only
// captured once an init segment identifies it as clear audio — media
// segments of an unidentified buffer are never copied, because they
// could be video bytes.
//
// AUDIO ONLY, enforced before any copy is made:
//   - mime video/* (video-only codecs or no audio codec) -> never copied
//   - mime audio/*            -> capture (init bytes still inspected:
//                                enca/sinf refuses; muxed soun+vide strips
//                                video tracks & mdat samples in-page)
//   - mime unknown / maybe-muxed -> decided by init segment hdlr:
//                                soun-only captures; soun+vide clear fMP4
//                                strips vide trak/trex & video mdat samples
//                                in-page (falling back to 'muxed' skip if
//                                sample sizes/offsets are not computable)
// ENCRYPTED content is skipped, never decrypted: an init carrying an
// enca/encv sample entry, a sinf box, or a pssh box, or a media segment
// carrying a senc box, marks the buffer encrypted and stops capture
// from it. EME use (requestMediaKeySystemAccess / setMediaKeys) is
// reported as a status signal only — a clear audio buffer beside an
// encrypted video buffer is still captured; the per-buffer markers
// above are what actually gate copying.
//
// Caps: one append > MAX_SEGMENT_BYTES is skipped; after
// MAX_TOTAL_BYTES copied in this capture session, capture stops (hooks
// become pass-throughs). Every hook is try/catch-guarded and the
// player's own call always runs first, unmodified: a capture failure
// must never break playback, and a throwing appendBuffer is rethrown
// without capturing.
//
// Wire protocol (window.postMessage, targetOrigin '*'; the bytes are
// the page's own audio, which the page already has — same precedent as
// page-player-probe.js). Segment data is transferred, not cloned:
//   {__lingo:'mse-audio', version:1, kind:'segment', sessionId,
//    bufferId, seq, mime, timestampOffset, mode, byteLength, at,
//    data:ArrayBuffer}
//   {__lingo:'mse-audio', version:1, kind:'status', sessionId, event,
//    bufferId?, mime?, reason?, stats, at}
// Control (bridge -> here): {__lingo:'mse-capture-request'} asks for a
// status hello; {__lingo:'mse-capture-dispose'} stops capture (hooks
// stay installed as pure pass-throughs, like the player probe).
//
// Not covered: MSE in a DedicatedWorker (MediaSourceHandle), WebM
// ContentEncoding encryption detection (audio/webm appends are passed
// through by mime; exact-mse.js rejects non-fMP4 anyway), and segments
// the player appends before injection.
(() => {
  'use strict';
  const existing = window.__lingoMseCapture;
  if (existing && !existing.disposed) {
    existing.wake();
    return;
  }

  const MAX_SEGMENT_BYTES = 8 * 1024 * 1024;   // audio segments are ≪1MB
  const MAX_TOTAL_BYTES = 384 * 1024 * 1024;   // ~6h+ at 128kbps
  const MAX_SEGMENTS = 30000;
  const MAX_MIME = 128;
  const MAX_DORMANT_INIT = 32 * 1024;
  const MAX_DORMANT_RECORDS = 8;

  let disposed = false;
  let dormant = Boolean(window.__lingoMseDormant);
  let capped = false;
  let nextBufferId = 1;
  const sessionId = `mse-${Date.now().toString(36)}-` +
    Math.random().toString(36).slice(2, 8);
  const records = new WeakMap(); // SourceBuffer -> record
  const dormantRecords = [];     // bounded ordered list while dormant
  const stats = {
    buffersSeen: 0, audioBuffers: 0, segmentsSent: 0, bytesSent: 0,
    videoBytesDiscarded: 0,
    skippedVideo: 0, skippedMuxed: 0, skippedEncrypted: 0,
    skippedUnknownNoInit: 0, skippedTooLarge: 0, skippedCap: 0,
    skippedEmpty: 0, emeSignals: 0
  };

  const capText = (value, max) => String(value ?? '').slice(0, max);

  function post(message, transfer) {
    if (dormant) return;
    try {
      if (transfer) window.postMessage(message, '*', transfer);
      else window.postMessage(message, '*');
    } catch {
      try { window.postMessage(message, '*'); } catch {}
    }
  }

  function status(event, extra = {}) {
    if (disposed && event !== 'disposed') return;
    post({
      __lingo: 'mse-audio', version: 1, kind: 'status',
      sessionId, event, at: Date.now(), stats: {...stats}, ...extra
    });
  }

  // ---- mime classification ------------------------------------------------
  function classifyMime(mime) {
    const raw = capText(mime, MAX_MIME).trim().toLowerCase();
    const type = raw.split(';')[0].trim();
    if (type.startsWith('audio/')) return 'audio';
    if (type.startsWith('video/')) {
      const hasAudioCodec =
        /codecs\s*=\s*["']?[^"']*\b(?:mp4a|opus|flac|vorbis|mp3|ac-3|ec-3|alac)\b/i.test(raw);
      return hasAudioCodec ? 'maybe-muxed' : 'video';
    }
    return 'unknown';
  }

  function recordFor(sb, mime) {
    let record = records.get(sb);
    if (!record) {
      record = {
        id: nextBufferId++,
        mime: capText(mime, MAX_MIME),
        kind: classifyMime(mime), // 'audio' | 'video' | 'unknown' | 'muxed' | 'maybe-muxed'
        initSeen: false,
        encrypted: false,
        muxedInfo: null,
        pendingStrippedInit: null,
        pendingDiscardedInitBytes: 0,
        seq: 0,
        statusSent: false
      };
      records.set(sb, record);
      stats.buffersSeen += 1;
      if (record.kind === 'audio') stats.audioBuffers += 1;
    } else if (mime && !record.mime) {
      record.mime = capText(mime, MAX_MIME);
      if (record.kind === 'unknown') record.kind = classifyMime(mime);
    }
    return record;
  }

  // ---- fMP4 box inspection (bounded walk, never scans mdat payload) -------
  // Returns {handlers:Set, encrypted, hasMoov, hasMoof} or null when the
  // bytes are not parseable ISO-BMFF (WebM, raw audio, junk).
  function inspectBoxes(view) {
    if (view.length < 8) return null;
    const typeAt = (off) => String.fromCharCode(
      view[off], view[off + 1], view[off + 2], view[off + 3]);
    const sizeAt = (off) => view[off] * 2 ** 24 + view[off + 1] * 2 ** 16 +
      view[off + 2] * 2 ** 8 + view[off + 3];
    // First box must look like ftyp/styp/moov/moof/sidx for us to trust
    // the walk; anything else is some other container.
    if (!['ftyp', 'styp', 'moov', 'moof', 'sidx', 'free', 'skip']
        .includes(typeAt(4))) return null;
    const found = {
      handlers: new Set(), encrypted: false, hasMoov: false, hasMoof: false
    };
    const walk = (start, end, depth) => {
      let off = start;
      while (off + 8 <= end && depth < 8) {
        let size = sizeAt(off);
        const type = typeAt(off + 4);
        let header = 8;
        if (size === 1) {
          if (off + 16 > end) break;
          // 64-bit largesize; audio boxes never legitimately exceed the
          // append cap, so a huge value means junk — stop the walk.
          const hi = sizeAt(off + 8);
          if (hi !== 0) break;
          size = sizeAt(off + 12);
          header = 16;
        } else if (size === 0) {
          size = end - off;
        }
        if (size < header || off + size > end) break;
        const data = off + header;
        const boxEnd = off + size;
        if (type === 'moov') found.hasMoov = true;
        else if (type === 'moof') found.hasMoof = true;
        else if (type === 'pssh' || type === 'senc' || type === 'sinf') {
          found.encrypted = true;
        } else if (type === 'hdlr' && data + 12 <= boxEnd) {
          // version/flags + pre_defined, then handler_type
          found.handlers.add(typeAt(data + 8));
        } else if (type === 'stsd' && data + 16 <= boxEnd) {
          // version/flags + entry_count, then first entry's type
          const entryType = typeAt(data + 12);
          if (entryType === 'enca' || entryType === 'encv') {
            found.encrypted = true;
          }
          // sinf, when present, is a child of the sample entry, after
          // its fixed header (28 bytes for AudioSampleEntry).
          const entryStart = data + 8;
          const entrySize = sizeAt(entryStart);
          if (entrySize >= 36 && entryStart + entrySize <= boxEnd) {
            walk(entryStart + 36, entryStart + entrySize, depth + 1);
          }
        }
        if (['moov', 'trak', 'mdia', 'minf', 'stbl', 'moof', 'traf',
             'mvex', 'edts', 'dinf'].includes(type)) {
          walk(data, boxEnd, depth + 1);
        }
        off += size;
      }
    };
    walk(0, view.length, 0);
    return found;
  }

  // ---- in-page muxed fMP4 audio-only stripping ----------------------------
  const MUX_AUDIO_CODECS = new Set(['mp4a', 'ac-3', 'ec-3', 'opus', 'flac', '.mp3', 'alac']);
  const u32At = (b, o) => ((b[o] * 16777216) + (b[o + 1] << 16) + (b[o + 2] << 8) + b[o + 3]) >>> 0;
  const u32Be = (v) => new Uint8Array([(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255]);
  const tagAt = (b, o) => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);

  function concatBytes(parts) {
    let len = 0;
    for (const p of parts) len += p.length;
    const out = new Uint8Array(len);
    let at = 0;
    for (const p of parts) { out.set(p, at); at += p.length; }
    return out;
  }

  function makeBox(type, ...parts) {
    const body = concatBytes(parts);
    const out = new Uint8Array(body.length + 8);
    out.set(u32Be(body.length + 8), 0);
    for (let i = 0; i < 4; i += 1) out[4 + i] = type.charCodeAt(i) & 0xff;
    out.set(body, 8);
    return out;
  }

  function readBoxesStrict(b, start, end) {
    const boxes = [];
    let pos = start;
    while (pos < end) {
      if (pos + 8 > end) return null;
      let size = u32At(b, pos);
      let hdr = 8;
      if (size === 1) {
        if (pos + 16 > end || u32At(b, pos + 8) !== 0) return null;
        size = u32At(b, pos + 12);
        hdr = 16;
      } else if (size === 0) {
        size = end - pos;
      }
      if (size < hdr || pos + size > end) return null;
      boxes.push({type: tagAt(b, pos + 4), start: pos, body: pos + hdr, end: pos + size});
      pos += size;
    }
    return boxes;
  }

  function hasEncryptionTree(b, box) {
    const walk = (s, e, d) => {
      if (d > 8) return false;
      const kids = readBoxesStrict(b, s, e);
      if (!kids) return true;
      for (const k of kids) {
        if (k.type === 'sinf' || k.type === 'pssh') return true;
        if (k.type === 'stsd' && k.body + 8 <= k.end) {
          const entries = readBoxesStrict(b, k.body + 8, k.end);
          if (!entries) return true;
          for (const ent of entries) {
            if (ent.type === 'enca' || ent.type === 'encv') return true;
            if (ent.body + 28 <= ent.end && walk(ent.body + 28, ent.end, d + 1)) return true;
          }
        } else if (['trak', 'mdia', 'minf', 'stbl', 'edts', 'dinf', 'mvex'].includes(k.type)) {
          if (walk(k.body, k.end, d + 1)) return true;
        }
      }
      return false;
    };
    return walk(box.body, box.end, 0);
  }

  function stripMuxedMseInit(b) {
    const top = readBoxesStrict(b, 0, b.length);
    if (!top) return {status: 'muxed'};
    if (top.some((x) => x.type === 'pssh')) return {status: 'encrypted'};
    const moov = top.find((x) => x.type === 'moov');
    if (!moov) return {status: 'muxed'};
    const moovKids = readBoxesStrict(b, moov.body, moov.end);
    if (!moovKids) return {status: 'muxed'};
    if (moovKids.some((x) => x.type === 'pssh')) return {status: 'encrypted'};
    const trexByTrack = {};
    const mvex = moovKids.find((x) => x.type === 'mvex');
    if (mvex) {
      const mvexKids = readBoxesStrict(b, mvex.body, mvex.end);
      if (!mvexKids) return {status: 'muxed'};
      for (const tx of mvexKids) {
        if (tx.type === 'trex') {
          if (tx.body + 24 > tx.end) return {status: 'muxed'};
          trexByTrack[u32At(b, tx.body + 4)] = {
            defaultSampleSize: u32At(b, tx.body + 16),
            defaultSampleDuration: u32At(b, tx.body + 12),
          };
        }
      }
    }
    let chosen = null;
    for (const trak of moovKids) {
      if (trak.type !== 'trak') continue;
      const kids = readBoxesStrict(b, trak.body, trak.end);
      if (!kids) return {status: 'muxed'};
      const tkhd = kids.find((k) => k.type === 'tkhd');
      let trackId = null;
      if (tkhd && tkhd.body + 4 <= tkhd.end) {
        const at = tkhd.body + 4 + (b[tkhd.body] === 1 ? 16 : 8);
        if (at + 4 <= tkhd.end) trackId = u32At(b, at);
      }
      const mdia = kids.find((k) => k.type === 'mdia');
      const mdiaKids = mdia ? readBoxesStrict(b, mdia.body, mdia.end) : null;
      const hdlr = mdiaKids?.find((k) => k.type === 'hdlr');
      const handler = hdlr && hdlr.body + 12 <= hdlr.end ? tagAt(b, hdlr.body + 8) : '';
      if (handler !== 'soun') continue;
      if (hasEncryptionTree(b, trak)) return {status: 'encrypted'};
      const minf = mdiaKids?.find((k) => k.type === 'minf');
      const minfKids = minf ? readBoxesStrict(b, minf.body, minf.end) : null;
      const stbl = minfKids?.find((k) => k.type === 'stbl');
      const stblKids = stbl ? readBoxesStrict(b, stbl.body, stbl.end) : null;
      const stsd = stblKids?.find((k) => k.type === 'stsd');
      let codec = '';
      if (stsd && stsd.body + 8 <= stsd.end) {
        const entries = readBoxesStrict(b, stsd.body + 8, stsd.end);
        codec = entries?.[0]?.type?.toLowerCase() || '';
        if (codec === 'enca') return {status: 'encrypted'};
      }
      if (trackId != null && MUX_AUDIO_CODECS.has(codec)) {
        chosen = {trak, trackId};
        break;
      }
    }
    if (!chosen) return {status: 'muxed'};
    const moovParts = [];
    for (const child of moovKids) {
      if (child.type === 'mvhd' || child === chosen.trak) {
        moovParts.push(b.subarray(child.start, child.end));
      } else if (child.type === 'mvex') {
        const mvexParts = [];
        for (const sub of readBoxesStrict(b, child.body, child.end) || []) {
          if (sub.type === 'mehd') mvexParts.push(b.subarray(sub.start, sub.end));
          else if (sub.type === 'trex' && sub.body + 8 <= sub.end && u32At(b, sub.body + 4) === chosen.trackId) {
            mvexParts.push(b.subarray(sub.start, sub.end));
          }
        }
        if (mvexParts.length) moovParts.push(makeBox('mvex', ...mvexParts));
      }
    }
    const ftyp = top.find((x) => x.type === 'ftyp');
    const audioInitBytes = concatBytes([
      ...(ftyp ? [b.subarray(ftyp.start, ftyp.end)] : []),
      makeBox('moov', ...moovParts)
    ]);
    return {status: 'stripped', audioInitBytes, audioTrackId: chosen.trackId, trexByTrack};
  }

  function parseMseTraf(b, traf, trexByTrack) {
    const children = readBoxesStrict(b, traf.body, traf.end);
    if (!children) return null;
    const tfhd = children.find((x) => x.type === 'tfhd');
    if (!tfhd || tfhd.body + 8 > tfhd.end) return null;
    const tfhdFlags = u32At(b, tfhd.body) & 0xffffff;
    const trackId = u32At(b, tfhd.body + 4);
    let p = tfhd.body + 8;
    let baseDataOffset = null;
    if (tfhdFlags & 0x000001) {
      if (p + 8 > tfhd.end) return null;
      const hi = u32At(b, p);
      if (hi > 0x1fffff) return null;
      baseDataOffset = hi * 4294967296 + u32At(b, p + 4);
      p += 8;
    }
    if (tfhdFlags & 0x000002) { if (p + 4 > tfhd.end) return null; p += 4; }
    if (tfhdFlags & 0x000008) { if (p + 4 > tfhd.end) return null; p += 4; }
    const tfhdFieldsFrom = p;
    let defaultSize = 0;
    if (tfhdFlags & 0x000010) { if (p + 4 > tfhd.end) return null; defaultSize = u32At(b, p); p += 4; }
    if (tfhdFlags & 0x000020) { if (p + 4 > tfhd.end) return null; p += 4; }
    if (p !== tfhd.end) return null;
    if (!defaultSize) defaultSize = trexByTrack?.[trackId]?.defaultSampleSize || 0;
    const truns = [];
    for (const trun of children.filter((x) => x.type === 'trun')) {
      if (trun.body + 8 > trun.end) return null;
      const flags = u32At(b, trun.body) & 0xffffff;
      const count = u32At(b, trun.body + 4);
      let q = trun.body + 8;
      let dataOffset = null;
      if (flags & 0x000001) {
        if (q + 4 > trun.end) return null;
        dataOffset = (b[q] << 24) | (b[q + 1] << 16) | (b[q + 2] << 8) | b[q + 3];
        q += 4;
      }
      if (flags & 0x000004) { if (q + 4 > trun.end) return null; q += 4; }
      const hasDur = Boolean(flags & 0x000100);
      const hasSize = Boolean(flags & 0x000200);
      const hasFlags = Boolean(flags & 0x000400);
      const hasCto = Boolean(flags & 0x000800);
      if (count > 0 && !hasSize && defaultSize === 0) return null;
      const stride = (hasDur ? 4 : 0) + (hasSize ? 4 : 0) + (hasFlags ? 4 : 0) + (hasCto ? 4 : 0);
      if (count > 1000000 || q + count * stride !== trun.end) return null;
      let totalSize = 0;
      if (hasSize) {
        const offInEntry = hasDur ? 4 : 0;
        for (let i = 0; i < count; i += 1) totalSize += u32At(b, q + i * stride + offInEntry);
      } else {
        totalSize = count * defaultSize;
      }
      truns.push({box: trun, flags, count, dataOffset, totalSize});
    }
    return {
      children, trackId, tfhdFlags, baseDataOffset, tfhdFieldsFrom, truns,
      durationIsEmpty: Boolean(tfhdFlags & 0x010000)
    };
  }

  function stripMuxedMseSegment(b, muxInfo) {
    const top = readBoxesStrict(b, 0, b.length);
    if (!top) return {status: 'muxed'};
    if (top.some((x) => x.type === 'pssh')) return {status: 'encrypted'};
    const mdatRanges = top.filter((x) => x.type === 'mdat').map((x) => ({start: x.body, end: x.end}));
    const inMdat = (start, len) => len === 0 || mdatRanges.some((r) => start >= r.start && start + len <= r.end);
    const outParts = [];
    let pendingStyp = [];
    let sawMoof = false;
    for (const box of top) {
      if (box.type === 'styp') { pendingStyp.push(b.subarray(box.start, box.end)); continue; }
      if (box.type !== 'moof') {
        if (box.type !== 'mdat') pendingStyp = [];
        continue;
      }
      sawMoof = true;
      const moofKids = readBoxesStrict(b, box.body, box.end);
      if (!moofKids) return {status: 'muxed'};
      const trafBoxes = moofKids.filter((k) => k.type === 'traf');
      const parsed = trafBoxes.map((t) => parseMseTraf(b, t, muxInfo.trexByTrack));
      const audioIdx = parsed.findIndex((p) => p && p.trackId === muxInfo.audioTrackId);
      if (audioIdx === -1) {
        if (parsed.some((p) => !p)) return {status: 'muxed'};
        pendingStyp = [];
        continue;
      }
      const audio = parsed[audioIdx];
      if (audio.children.some((x) => x.type === 'senc' || x.type === 'saiz' || x.type === 'saio')) {
        return {status: 'encrypted'};
      }
      if (!audio.truns.length && !audio.durationIsEmpty) return {status: 'muxed'};
      let seqCursor = null;
      const nextMdat = mdatRanges.find((r) => r.start > box.start);
      if (nextMdat) {
        let cur = nextMdat.start;
        let ok = true;
        for (let i = 0; i < audioIdx; i += 1) {
          if (!parsed[i]) { ok = false; break; }
          cur += parsed[i].truns.reduce((n, t) => n + t.totalSize, 0);
        }
        if (ok) seqCursor = cur;
      }
      const audioDataParts = [];
      for (const trun of audio.truns) {
        const candidates = [];
        if (trun.dataOffset !== null) {
          if (audio.baseDataOffset !== null) candidates.push(audio.baseDataOffset + trun.dataOffset);
          candidates.push(box.start + trun.dataOffset);
          candidates.push(box.end + trun.dataOffset);
          candidates.push(trun.dataOffset);
        } else if (seqCursor !== null) {
          candidates.push(seqCursor);
        }
        const start = candidates.find((c) => c >= 0 && inMdat(c, trun.totalSize));
        if (start === undefined) return {status: 'muxed'};
        audioDataParts.push(b.subarray(start, start + trun.totalSize));
        seqCursor = start + trun.totalSize;
      }
      const moofParts = [];
      let moofLength = 8;
      for (const k of moofKids) {
        if (k.type === 'mfhd') {
          const sl = b.subarray(k.start, k.end);
          moofParts.push(sl);
          moofLength += sl.length;
        }
      }
      const trafParts = [];
      let trafLength = 8;
      const patchAt = [];
      let trunIdx = 0;
      for (const k of audio.children) {
        if (k.type === 'tfhd') {
          const flags = (audio.tfhdFlags | 0x020000) & ~0x000001;
          const built = makeBox('tfhd',
            new Uint8Array([b[k.body], (flags >> 16) & 255, (flags >> 8) & 255, flags & 255]),
            u32Be(audio.trackId),
            b.subarray(audio.tfhdFieldsFrom, k.end));
          trafParts.push(built);
          trafLength += built.length;
        } else if (k.type === 'trun') {
          const trun = audio.truns[trunIdx];
          let rebuilt;
          if (trun.dataOffset !== null) {
            rebuilt = new Uint8Array(b.subarray(k.start, k.end));
          } else {
            rebuilt = concatBytes([
              b.subarray(k.start, k.body + 8),
              new Uint8Array(4),
              b.subarray(k.body + 8, k.end)
            ]);
            rebuilt.set(u32Be(rebuilt.length), 0);
          }
          const flags = trun.flags | 0x000001;
          rebuilt[9] = (flags >> 16) & 255;
          rebuilt[10] = (flags >> 8) & 255;
          rebuilt[11] = flags & 255;
          patchAt.push({offsetInMoof: moofLength + trafLength + 16, trunIdx});
          trafParts.push(rebuilt);
          trafLength += rebuilt.length;
          trunIdx += 1;
        } else if (!['senc', 'saiz', 'saio'].includes(k.type)) {
          const sl = b.subarray(k.start, k.end);
          trafParts.push(sl);
          trafLength += sl.length;
        }
      }
      const trafBox = makeBox('traf', ...trafParts);
      const moofBox = makeBox('moof', ...moofParts, trafBox);
      let cumulative = moofBox.length + 8;
      for (const patch of patchAt) {
        moofBox.set(u32Be(cumulative), patch.offsetInMoof);
        cumulative += audio.truns[patch.trunIdx].totalSize;
      }
      const mdatBox = makeBox('mdat', ...audioDataParts);
      outParts.push(...pendingStyp, moofBox, mdatBox);
      pendingStyp = [];
    }
    if (!sawMoof) return {status: 'muxed'};
    const bytes = concatBytes(outParts);
    return {status: 'ok', bytes, discardedBytes: Math.max(0, b.length - bytes.length)};
  }

  // ---- capture decision -----------------------------------------------------
  // view is the player's bytes (read-only here; copied only on 'send').
  function decide(record, view) {
    if (record.encrypted) return {verdict: 'encrypted'};
    if (record.kind === 'video') return {verdict: 'video'};
    if (record.kind === 'muxed') return {verdict: 'muxed'};
    if (record.muxedInfo) {
      const stripped = stripMuxedMseSegment(view, record.muxedInfo);
      if (stripped.status === 'encrypted') {
        record.encrypted = true;
        record.muxedInfo = null;
        record.pendingStrippedInit = null;
        return {verdict: 'encrypted'};
      }
      if (stripped.status !== 'ok') {
        record.kind = 'muxed';
        record.muxedInfo = null;
        record.pendingStrippedInit = null;
        return {verdict: 'muxed'};
      }
      if (!stripped.bytes.length) {
        return {verdict: 'video-fragment-dropped', discardedBytes: view.length};
      }
      return {verdict: 'send', bytes: stripped.bytes, discardedBytes: stripped.discardedBytes};
    }
    const info = inspectBoxes(view);
    if (info?.encrypted) {
      record.encrypted = true;
      return {verdict: 'encrypted'};
    }
    if (info?.hasMoov) {
      // Init segment: handlers are ground truth over the mime claim.
      if (info.handlers.has('vide')) {
        if (!info.handlers.has('soun')) {
          record.kind = 'video';
          return {verdict: 'video'};
        }
        const initStrip = stripMuxedMseInit(view);
        if (initStrip.status === 'encrypted') {
          record.encrypted = true;
          return {verdict: 'encrypted'};
        }
        if (initStrip.status !== 'stripped') {
          record.kind = 'muxed';
          return {verdict: 'muxed'};
        }
        if (record.kind !== 'audio') {
          record.kind = 'audio';
          stats.audioBuffers += 1;
        }
        record.mime = 'audio/mp4';
        record.initSeen = true;
        record.muxedInfo = {audioTrackId: initStrip.audioTrackId, trexByTrack: initStrip.trexByTrack};
        record.pendingStrippedInit = initStrip.audioInitBytes;
        record.pendingDiscardedInitBytes = Math.max(0, view.length - initStrip.audioInitBytes.length);
        return {verdict: 'muxed-init-pending', initBytes: initStrip.audioInitBytes};
      }
      if (info.handlers.has('soun')) {
        if (record.kind !== 'audio') {
          record.kind = 'audio';
          stats.audioBuffers += 1;
        }
        record.initSeen = true;
        return {verdict: 'send'};
      }
      // moov with no recognizable handler: trust an audio mime, else wait.
      if (record.kind === 'audio') { record.initSeen = true; return {verdict: 'send'}; }
      return {verdict: 'unknown-no-init'};
    }
    if (record.kind === 'audio') return {verdict: 'send'}; // media seg / WebM / raw
    if (record.initSeen) return {verdict: 'send'};         // identified earlier
    return {verdict: 'unknown-no-init'};
  }

  function postAudioCopy(sb, record, copy, discarded = 0) {
    if (stats.bytesSent + copy.length > MAX_TOTAL_BYTES ||
        stats.segmentsSent >= MAX_SEGMENTS) {
      capped = true;
      stats.skippedCap += 1;
      status('cap', {reason: 'session-byte-cap'});
      return false;
    }
    stats.segmentsSent += 1;
    stats.bytesSent += copy.length;
    stats.videoBytesDiscarded += discarded;
    post({
      __lingo: 'mse-audio', version: 1, kind: 'segment',
      sessionId,
      bufferId: record.id,
      seq: record.seq++,
      mime: record.mime,
      timestampOffset: Number(sb.timestampOffset) || 0,
      mode: capText(sb.mode, 16),
      byteLength: copy.length,
      at: Date.now(),
      data: copy.buffer
    }, [copy.buffer]);
    return true;
  }

  function capture(sb, data) {
    if (disposed || capped) {
      if (capped && !disposed) stats.skippedCap += 1;
      return;
    }
    // Video buffers and already-stashed dormant inits must not walk MP4
    // boxes. YouTube appends these continuously; parsing them while idle
    // was a large part of the playback hitch.
    const known = records.get(sb);
    if (known?.kind === 'video') {
      stats.skippedVideo += 1;
      return;
    }
    if (dormant && known && (known.dormantInit || known.dormantVerdict)) return;
    let view;
    try {
      if (data instanceof ArrayBuffer ||
          (typeof SharedArrayBuffer === 'function' &&
           data instanceof SharedArrayBuffer)) {
        view = new Uint8Array(data);
      } else if (ArrayBuffer.isView(data)) {
        view = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
      } else {
        return; // not a BufferSource; the player's call already judged it
      }
    } catch { return; }
    if (!view.length) { stats.skippedEmpty += 1; return; }

    const record = recordFor(sb);
    if (record.kind === 'video' && !record.initSeen) {
      // Fast path: video bytes are never inspected or copied. (A video
      // mime could still be reclassified by changeType later.)
      stats.skippedVideo += 1;
      return;
    }
    if (view.length > MAX_SEGMENT_BYTES) {
      stats.skippedTooLarge += 1;
      if (!record.statusSent) {
        record.statusSent = true;
        status('segment-too-large', {
          bufferId: record.id, mime: record.mime, byteLength: view.length
        });
      }
      return;
    }
    const decision = decide(record, view);
    const verdict = decision.verdict;
    if (verdict === 'muxed-init-pending') {
      if (dormant && !record.dormantInit && decision.initBytes
          && decision.initBytes.length <= MAX_DORMANT_INIT
          && dormantRecords.length <= MAX_DORMANT_RECORDS) {
        record.dormantInit = decision.initBytes;
        record.dormantTsOffset = Number(sb.timestampOffset) || 0;
        record.dormantMode = capText(sb.mode, 16);
      }
      return;
    }
    if (verdict === 'video-fragment-dropped') {
      stats.videoBytesDiscarded += decision.discardedBytes || 0;
      return;
    }
    if (verdict !== 'send') {
      if (verdict === 'video') stats.skippedVideo += 1;
      else if (verdict === 'muxed') stats.skippedMuxed += 1;
      else if (verdict === 'encrypted') stats.skippedEncrypted += 1;
      else stats.skippedUnknownNoInit += 1;
      if (verdict === 'encrypted' || verdict === 'muxed') {
        if (dormant) record.dormantVerdict = verdict;
        if (!record.statusSent) {
          record.statusSent = true;
          status(verdict, {bufferId: record.id, mime: record.mime});
        }
      }
      return;
    }
    if (dormant) {
      const initView = decision.bytes ? null : view;
      const boxInfo = !record.dormantInit && initView && initView.length <= MAX_DORMANT_INIT
        ? inspectBoxes(initView) : null;
      if (boxInfo?.hasMoov && dormantRecords.length <= MAX_DORMANT_RECORDS) {
        record.dormantInit = initView.slice();
        record.dormantTsOffset = Number(sb.timestampOffset) || 0;
        record.dormantMode = capText(sb.mode, 16);
      }
      return;
    }
    if (record.pendingStrippedInit) {
      const initCopy = record.pendingStrippedInit;
      const initDiscarded = record.pendingDiscardedInitBytes || 0;
      record.pendingStrippedInit = null;
      record.pendingDiscardedInitBytes = 0;
      if (!postAudioCopy(sb, record, initCopy, initDiscarded)) return;
    }
    const copy = decision.bytes || view.slice();
    postAudioCopy(sb, record, copy, decision.discardedBytes || 0);
  }

  // ---- hooks ----------------------------------------------------------------
  // Wrappers delegate to the CURRENT capture instance at call time:
  // prototypes stay wrapped across dispose/re-inject (Stop -> Start on
  // the same page), and a wrapper closing over its own disposed
  // instance would silently never capture again.
  const current = () => window.__lingoMseCapture || null;

  function onBuffer(sb, mime) {
    if (disposed || !sb) return;
    const record = recordFor(sb, mime);
    if (dormant && dormantRecords.length < MAX_DORMANT_RECORDS
        && !dormantRecords.includes(record)) {
      dormantRecords.push(record);
    }
    status('buffer', {
      bufferId: record.id, mime: record.mime, bufferKind: record.kind
    });
  }

  function onChangeType(sb, mime) {
    if (disposed) return;
    const record = recordFor(sb);
    record.mime = capText(mime, MAX_MIME);
    record.kind = classifyMime(mime);
    record.encrypted = false; // re-judged from the new init
    record.initSeen = false; // a fresh init segment follows
    record.muxedInfo = null;
    record.pendingStrippedInit = null;
    record.pendingDiscardedInitBytes = 0;
    record.statusSent = false;
    record.dormantInit = null;
    record.dormantVerdict = '';
    status('buffer', {
      bufferId: record.id, mime: record.mime,
      bufferKind: record.kind, reason: 'change-type'
    });
  }

  function onEme(reason) {
    if (disposed) return;
    stats.emeSignals += 1;
    status('eme', {reason});
  }

  function hookAddSourceBuffer(proto) {
    const orig = proto?.addSourceBuffer;
    if (!proto || typeof orig !== 'function' || orig.__lingoMseWrapped) return;
    const wrapped = function (mime, ...rest) {
      const sb = orig.call(this, mime, ...rest);
      try { current()?._onBuffer(sb, mime); } catch {}
      return sb;
    };
    wrapped.__lingoMseWrapped = true;
    try { proto.addSourceBuffer = wrapped; } catch {}
  }

  function hookSourceBuffer() {
    const proto = window.SourceBuffer?.prototype;
    if (!proto) return;
    const origAppend = proto.appendBuffer;
    if (typeof origAppend === 'function' && !origAppend.__lingoMseWrapped) {
      const wrapped = function (data) {
        const result = origAppend.call(this, data); // player first, always
        try { current()?._capture(this, data); } catch {}
        return result;
      };
      wrapped.__lingoMseWrapped = true;
      try { proto.appendBuffer = wrapped; } catch {}
    }
    const origAsync = proto.appendBufferAsync;
    if (typeof origAsync === 'function' && !origAsync.__lingoMseWrapped) {
      const wrapped = function (data) {
        const result = origAsync.call(this, data);
        try {
          Promise.resolve(result).then(
            () => { try { current()?._capture(this, data); } catch {} },
            () => {} // rejected append: nothing was buffered, capture nothing
          );
        } catch {}
        return result;
      };
      wrapped.__lingoMseWrapped = true;
      try { proto.appendBufferAsync = wrapped; } catch {}
    }
    const origChangeType = proto.changeType;
    if (typeof origChangeType === 'function' &&
        !origChangeType.__lingoMseWrapped) {
      const wrapped = function (mime) {
        const result = origChangeType.call(this, mime);
        try { current()?._onChangeType(this, mime); } catch {}
        return result;
      };
      wrapped.__lingoMseWrapped = true;
      try { proto.changeType = wrapped; } catch {}
    }
  }

  // EME is a signal only (see header): report it, never gate on it.
  function hookEme() {
    try {
      const nav = window.navigator;
      const orig = nav?.requestMediaKeySystemAccess;
      if (typeof orig === 'function' && !orig.__lingoMseWrapped) {
        const wrapped = function (...args) {
          try { current()?._onEme('request-media-key-system-access'); } catch {}
          return orig.apply(this, args);
        };
        wrapped.__lingoMseWrapped = true;
        nav.requestMediaKeySystemAccess = wrapped;
      }
    } catch {}
    try {
      const proto = window.HTMLMediaElement?.prototype;
      const orig = proto?.setMediaKeys;
      if (proto && typeof orig === 'function' && !orig.__lingoMseWrapped) {
        const wrapped = function (keys) {
          try { if (keys) current()?._onEme('set-media-keys'); } catch {}
          return orig.call(this, keys);
        };
        wrapped.__lingoMseWrapped = true;
        proto.setMediaKeys = wrapped;
      }
    } catch {}
  }

  function onMessage(event) {
    if (event.source !== window) return;
    const tag = event.data?.__lingo;
    if (tag === 'mse-capture-request') wake();
    else if (tag === 'mse-capture-dispose') dispose();
  }

  function wake() {
    if (disposed) return;
    const wasDormant = dormant;
    dormant = false;
    try { window.__lingoMseDormant = false; } catch {}
    hello();
    if (!wasDormant || !dormantRecords.length) return;
    for (const record of dormantRecords) {
      status('buffer', {
        bufferId: record.id, mime: record.mime, bufferKind: record.kind
      });
      if (record.dormantVerdict && !record.statusSent) {
        record.statusSent = true;
        status(record.dormantVerdict, {bufferId: record.id, mime: record.mime});
      }
      if (record.dormantInit && !capped &&
          stats.bytesSent + record.dormantInit.length <= MAX_TOTAL_BYTES &&
          stats.segmentsSent < MAX_SEGMENTS) {
        const copy = record.dormantInit;
        record.dormantInit = null;
        stats.segmentsSent += 1;
        stats.bytesSent += copy.length;
        post({
          __lingo: 'mse-audio', version: 1, kind: 'segment',
          sessionId,
          bufferId: record.id,
          seq: record.seq++,
          mime: record.mime,
          timestampOffset: record.dormantTsOffset || 0,
          mode: record.dormantMode || '',
          byteLength: copy.length,
          at: Date.now(),
          data: copy.buffer
        }, [copy.buffer]);
      }
      record.dormantInit = null;
    }
    dormantRecords.length = 0;
  }

  function hello() {
    if (!disposed) status('hello');
  }

  function dispose() {
    if (disposed) return;
    dormant = false;
    dormantRecords.length = 0;
    status('disposed');
    disposed = true;
    try { window.removeEventListener('message', onMessage); } catch {}
    // Hooks stay installed as pure pass-throughs (they delegate to
    // window.__lingoMseCapture, deleted below) until re-injection.
    if (window.__lingoMseCapture === api) delete window.__lingoMseCapture;
  }

  const api = {
    version: 1,
    sessionId,
    hello,
    wake,
    dispose,
    stats: () => ({...stats}),
    get disposed() { return disposed; },
    // Internal delegates for the prototype wrappers (see hooks note).
    _capture: capture, _onBuffer: onBuffer,
    _onChangeType: onChangeType, _onEme: onEme
  };
  window.__lingoMseCapture = api;

  hookAddSourceBuffer(window.MediaSource?.prototype);
  hookAddSourceBuffer(window.ManagedMediaSource?.prototype);
  hookSourceBuffer();
  hookEme();
  try { window.addEventListener('message', onMessage); } catch {}
  hello();
})();
