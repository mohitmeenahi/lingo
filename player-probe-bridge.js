// Lingo player-probe bridge (isolated world).
//
// page-player-probe.js runs in the MAIN world and cannot use chrome.*
// APIs; this bridge runs in the isolated world of the same frame and
// relays its window.postMessage payloads to background.js, which
// re-validates everything in player-config.mjs (page data is untrusted:
// any page script can forge a 'player-config' message, so this bridge
// only does cheap shape checks and throttling — never trust decisions).
//
// Injected by background.js just before the probe, in all frames, so
// cross-origin iframe embeds report their own player configs with their
// frameId. On load it asks an already-running probe to rescan (covers
// re-injection after Stop disposed the probe but not this bridge).
//
// It also relays mse-capture.js (MAIN world) audio segments: those
// arrive as transferred ArrayBuffers, but chrome.runtime messaging is
// JSON-shaped, so segments are base64-encoded here and forwarded as
// {type:'mse-audio-segment', payload:{..., data:<base64>}}; capture
// Cloned manifest bodies (payload.manifests: [{url, kind, body}])
// get a cheap pre-filter here — count, per-body and total size, kind
// token — so a forged payload cannot push unbounded text through
// chrome.runtime messaging; player-config.mjs in background.js does
// the real validation (#EXTM3U/<MPD, byte cap, host rules). Bodies
// are forwarded verbatim, never edited here.
//
// status events forward as {type:'mse-audio-status', payload}. Page
// data is untrusted (any page script can forge these), so this bridge
// shape-checks and enforces a byte budget before anything reaches
// background.js, which must still treat segment bytes as untrusted
// (exact-mse.js parses them defensively). Dispose stops both the
// probe relay and the MSE capture.
(() => {
  'use strict';
  const existing = window.__lingoPlayerProbeBridge;
  if (existing && !existing.disposed) { existing.request(); return; }

  let disposed = false;
  let pending = null;
  let timer = null;
  let lastForwardAt = 0;

  // MSE segment relay budget: a legit audio buffer appends ≪1MB per
  // segment and bursts a few MB on seek/buffer-ahead; anything beyond
  // this is a forged-message flood, dropped here so background.js and
  // the assembler never see it. Drops are counted and reported (the
  // assembler treats the resulting hole as a timing gap).
  const MSE_MAX_SEGMENT_BYTES = 8 * 1024 * 1024;
  const MSE_WINDOW_MS = 10000;
  const MSE_WINDOW_BYTES = 32 * 1024 * 1024;
  const MSE_MAX_TOTAL_BYTES = 512 * 1024 * 1024;
  let mseWindowStart = 0;
  let mseWindowBytes = 0;
  let mseTotalBytes = 0;
  let mseDropped = 0;
  let mseLastDropReportAt = 0;

  // Mirrors PLAYER_CONFIG_LIMITS in player-config.mjs (isolated world
  // cannot import it). Char length is the cheap proxy; the validator
  // enforces the exact UTF-8 byte cap.
  const MAX_MANIFESTS = 8;
  const MAX_MANIFEST_BODY_CHARS = 512 * 1024;
  const MAX_MANIFEST_TOTAL_CHARS = MAX_MANIFESTS * MAX_MANIFEST_BODY_CHARS;

  const sanitizeManifests = (raw) => {
    if (!Array.isArray(raw)) return [];
    const out = [];
    let total = 0;
    for (const item of raw.slice(0, MAX_MANIFESTS * 4)) {
      if (out.length >= MAX_MANIFESTS) break;
      if (!item || typeof item !== 'object'
          || (item.kind !== 'hls' && item.kind !== 'dash')
          || typeof item.url !== 'string' || !item.url
          || item.url.length > 4096
          || typeof item.body !== 'string' || !item.body
          || item.body.length > MAX_MANIFEST_BODY_CHARS
          || total + item.body.length > MAX_MANIFEST_TOTAL_CHARS) continue;
      total += item.body.length;
      out.push({url: item.url, kind: item.kind, body: item.body});
    }
    return out;
  };

  const request = () => {
    try { window.postMessage({__lingo: 'player-config-request'}, '*'); } catch {}
    try { window.postMessage({__lingo: 'mse-capture-request'}, '*'); } catch {}
  };

  const forward = (payload) => {
    lastForwardAt = Date.now();
    try {
      Promise.resolve(chrome.runtime.sendMessage({
        type: 'player-config',
        payload
      })).catch(dispose); // orphaned after extension reload: stop listening
    } catch {
      dispose();
    }
  };

  const sendRuntime = (message) => {
    try {
      Promise.resolve(chrome.runtime.sendMessage(message)).catch(dispose);
    } catch {
      dispose();
    }
  };

  const bytesToBase64 = (bytes) => {
    let binary = '';
    for (let offset = 0; offset < bytes.length; offset += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
    }
    return btoa(binary);
  };

  const mseDrop = (reason) => {
    mseDropped += 1;
    const now = Date.now();
    if (now - mseLastDropReportAt < 5000) return;
    mseLastDropReportAt = now;
    sendRuntime({
      type: 'mse-audio-status',
      payload: {event: 'bridge-drop', reason, dropped: mseDropped, at: now}
    });
  };

  const onMseMessage = (data) => {
    if (data.kind === 'status') {
      if (typeof data.event !== 'string' || data.event.length > 32) return;
      sendRuntime({
        type: 'mse-audio-status',
        payload: {
          sessionId: String(data.sessionId || '').slice(0, 64),
          event: data.event,
          bufferId: Number.isInteger(data.bufferId) ? data.bufferId : null,
          mime: String(data.mime || '').slice(0, 128),
          bufferKind: String(data.bufferKind || '').slice(0, 16),
          reason: String(data.reason || '').slice(0, 64),
          byteLength: Number.isFinite(data.byteLength) ? data.byteLength : null,
          at: Number.isFinite(data.at) ? data.at : Date.now(),
          stats: (data.stats && typeof data.stats === 'object') ? data.stats : null
        }
      });
      return;
    }
    if (data.kind !== 'segment') return;
    const buffer = data.data;
    if (!(buffer instanceof ArrayBuffer)) return;
    if (!buffer.byteLength || buffer.byteLength > MSE_MAX_SEGMENT_BYTES ||
        data.byteLength !== buffer.byteLength ||
        !Number.isInteger(data.bufferId) || !Number.isInteger(data.seq)) {
      mseDrop('bad-segment-shape');
      return;
    }
    const now = Date.now();
    if (now - mseWindowStart >= MSE_WINDOW_MS) {
      mseWindowStart = now;
      mseWindowBytes = 0;
    }
    if (mseWindowBytes + buffer.byteLength > MSE_WINDOW_BYTES ||
        mseTotalBytes + buffer.byteLength > MSE_MAX_TOTAL_BYTES) {
      mseDrop('bridge-byte-budget');
      return;
    }
    mseWindowBytes += buffer.byteLength;
    mseTotalBytes += buffer.byteLength;
    sendRuntime({
      type: 'mse-audio-segment',
      payload: {
        sessionId: String(data.sessionId || '').slice(0, 64),
        bufferId: data.bufferId,
        seq: data.seq,
        mime: String(data.mime || '').slice(0, 128),
        timestampOffset: Number.isFinite(data.timestampOffset)
          ? data.timestampOffset : 0,
        mode: String(data.mode || '').slice(0, 16),
        byteLength: buffer.byteLength,
        at: Number.isFinite(data.at) ? data.at : now,
        data: bytesToBase64(new Uint8Array(buffer))
      }
    });
  };

  const pendingPageFetches = new Map();

  const onMessage = (event) => {
    if (disposed || event.source !== window) return;
    const data = event.data;
    if (data && data.__lingo === 'page-fetch-res' && data.version === 1) {
      const done = pendingPageFetches.get(String(data.reqId || ''));
      if (done) {
        pendingPageFetches.delete(String(data.reqId || ''));
        done(data);
      }
      return;
    }
    if (data && data.__lingo === 'mse-audio' && data.version === 1) {
      onMseMessage(data);
      return;
    }
    if (!data || data.__lingo !== 'player-config' || data.version !== 1) return;
    if (!Array.isArray(data.entries) || data.entries.length > 128) return;
    // Coalesce bursts (hook storms during player setup) to ~2/second,
    // always forwarding the newest payload. Manifest bodies ride the
    // same coalescing: a live playlist refreshing every few seconds
    // forwards at most ~2 payloads/second, newest body included.
    pending = {...data, manifests: sanitizeManifests(data.manifests)};
    const wait = Math.max(0, 500 - (Date.now() - lastForwardAt));
    if (timer !== null) return;
    timer = setTimeout(() => {
      timer = null;
      const payload = pending;
      pending = null;
      if (payload && !disposed) forward(payload);
    }, wait);
  };

  const onRuntimeMessage = (message, _sender, sendResponse) => {
    if (disposed || message?.type !== 'lingo-page-fetch') return false;
    let targetOrigin = '';
    try {
      if (message.targetFrameUrl) targetOrigin = new URL(message.targetFrameUrl).origin;
    } catch {}
    const isTop = window === window.top;
    if (!message.allowAnyOrigin && targetOrigin && targetOrigin !== window.location.origin) {
      return false;
    }
    if (!message.allowAnyOrigin && !targetOrigin && !isTop) {
      return false;
    }
    const reqId = `pf-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const timerId = setTimeout(() => {
      if (pendingPageFetches.delete(reqId)) {
        sendResponse({ok: false, status: 0, error: 'page_fetch_timeout'});
      }
    }, 15000);
    pendingPageFetches.set(reqId, (data) => {
      clearTimeout(timerId);
      const dataBase64 = data?.data instanceof ArrayBuffer
        ? bytesToBase64(new Uint8Array(data.data)) : '';
      sendResponse({
        ok: Boolean(data?.ok),
        status: Number(data?.status) || 0,
        finalUrl: String(data?.finalUrl || ''),
        contentType: String(data?.contentType || ''),
        error: String(data?.error || ''),
        dataBase64
      });
    });
    try {
      window.postMessage({
        __lingo: 'page-fetch-req',
        reqId,
        url: String(message.url || ''),
        range: String(message.range || '')
      }, '*');
    } catch (err) {
      clearTimeout(timerId);
      pendingPageFetches.delete(reqId);
      sendResponse({ok: false, status: 0, error: String(err?.message || 'post_failed')});
    }
    return true;
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    try { window.postMessage({__lingo: 'mse-capture-dispose'}, '*'); } catch {}
    if (timer !== null) clearTimeout(timer);
    timer = null;
    pending = null;
    for (const done of pendingPageFetches.values()) done({ok: false, status: 0, error: 'disposed'});
    pendingPageFetches.clear();
    try { window.removeEventListener('message', onMessage); } catch {}
    try { chrome.runtime?.onMessage?.removeListener(onRuntimeMessage); } catch {}
    if (window.__lingoPlayerProbeBridge === api) delete window.__lingoPlayerProbeBridge;
  };

  const api = {request, dispose, get disposed() { return disposed; }};
  window.__lingoPlayerProbeBridge = api;
  window.addEventListener('message', onMessage);
  try { chrome.runtime?.onMessage?.addListener(onRuntimeMessage); } catch {}
  request();
})();
