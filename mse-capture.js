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
//   - mime audio/*            -> capture (init bytes still inspected:
//                                a vide handler or encryption marker in
//                                the init overrides the mime claim)
//   - mime video/*            -> never copied, never inspected
//   - mime unknown/other      -> decided by the init segment's hdlr
//                                handlers: soun-only captures, anything
//                                with vide (muxed) is skipped forever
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
  if (existing && !existing.disposed) { existing.hello(); return; }

  const MAX_SEGMENT_BYTES = 8 * 1024 * 1024;   // audio segments are ≪1MB
  const MAX_TOTAL_BYTES = 384 * 1024 * 1024;   // ~6h+ at 128kbps
  const MAX_SEGMENTS = 30000;
  const MAX_MIME = 128;

  let disposed = false;
  let capped = false;
  let nextBufferId = 1;
  const sessionId = `mse-${Date.now().toString(36)}-` +
    Math.random().toString(36).slice(2, 8);
  const records = new WeakMap(); // SourceBuffer -> record
  const stats = {
    buffersSeen: 0, audioBuffers: 0, segmentsSent: 0, bytesSent: 0,
    skippedVideo: 0, skippedMuxed: 0, skippedEncrypted: 0,
    skippedUnknownNoInit: 0, skippedTooLarge: 0, skippedCap: 0,
    skippedEmpty: 0, emeSignals: 0
  };

  const capText = (value, max) => String(value ?? '').slice(0, max);

  function post(message, transfer) {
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
    const type = capText(mime, MAX_MIME).trim().toLowerCase()
      .split(';')[0].trim();
    if (type.startsWith('audio/')) return 'audio';
    if (type.startsWith('video/')) return 'video';
    return 'unknown';
  }

  function recordFor(sb, mime) {
    let record = records.get(sb);
    if (!record) {
      record = {
        id: nextBufferId++,
        mime: capText(mime, MAX_MIME),
        kind: classifyMime(mime), // 'audio' | 'video' | 'unknown' | 'muxed'
        initSeen: false,
        encrypted: false,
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

  // ---- capture decision -----------------------------------------------------
  // view is the player's bytes (read-only here; copied only on 'send').
  function decide(record, view) {
    if (record.encrypted) return 'encrypted';
    if (record.kind === 'video') return 'video';
    if (record.kind === 'muxed') return 'muxed';
    const info = inspectBoxes(view);
    if (info?.encrypted) {
      record.encrypted = true;
      return 'encrypted';
    }
    if (info?.hasMoov) {
      // Init segment: handlers are ground truth over the mime claim.
      if (info.handlers.has('vide')) {
        record.kind = info.handlers.has('soun') ? 'muxed' : 'video';
        return record.kind;
      }
      if (info.handlers.has('soun')) {
        if (record.kind !== 'audio') {
          record.kind = 'audio';
          stats.audioBuffers += 1;
        }
        record.initSeen = true;
        return 'send';
      }
      // moov with no recognizable handler: trust an audio mime, else wait.
      if (record.kind === 'audio') { record.initSeen = true; return 'send'; }
      return 'unknown-no-init';
    }
    if (record.kind === 'audio') return 'send'; // media seg / WebM / raw
    if (record.initSeen) return 'send';         // identified earlier
    return 'unknown-no-init';
  }

  function capture(sb, data) {
    if (disposed || capped) {
      if (capped && !disposed) stats.skippedCap += 1;
      return;
    }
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
    const verdict = decide(record, view);
    if (verdict !== 'send') {
      if (verdict === 'video') stats.skippedVideo += 1;
      else if (verdict === 'muxed') stats.skippedMuxed += 1;
      else if (verdict === 'encrypted') stats.skippedEncrypted += 1;
      else stats.skippedUnknownNoInit += 1;
      if ((verdict === 'encrypted' || verdict === 'muxed') &&
          !record.statusSent) {
        record.statusSent = true;
        status(verdict, {bufferId: record.id, mime: record.mime});
      }
      return;
    }
    if (stats.bytesSent + view.length > MAX_TOTAL_BYTES ||
        stats.segmentsSent >= MAX_SEGMENTS) {
      capped = true;
      stats.skippedCap += 1;
      status('cap', {reason: 'session-byte-cap'});
      return;
    }
    // The only copy: exact view range, transferred to the bridge.
    const copy = view.slice();
    stats.segmentsSent += 1;
    stats.bytesSent += copy.length;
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
    record.statusSent = false;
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
    if (tag === 'mse-capture-request') hello();
    else if (tag === 'mse-capture-dispose') dispose();
  }

  function hello() {
    if (!disposed) status('hello');
  }

  function dispose() {
    if (disposed) return;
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
