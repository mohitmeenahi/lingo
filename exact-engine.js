// Lingo Exact-caption engine CORE (Builder 1).
//
// Scope: chunk ledger + adaptive chunk plan, IndexedDB caption cache
// (max 1,000 files, 150MB, LRU, 90-day expiry, partial checkpoints),
// video fingerprinting, canonical JSON cue store, live->Exact auto-switch
// (lead >= 60s, instant rewind into covered intervals, hysteresis exit),
// SRT/WebVTT export, Exact-pill state formatting, audio-only guard.
//
// NOT here (other builders): source discovery/download (subtitle track,
// Mediabunny demux, HLS/DASH audio renditions), Groq Whisper calls,
// Gemini translation, offscreen scheduling. Those plug into the API below.
//
// Audio ONLY, never video: call assertAudioOnly() on every source
// descriptor before downloading a single byte. The one extraction
// exception is 'muxed-audio-extraction' (lowest HLS variant, after every
// pure-audio rung): video bytes are downloaded only to be discarded
// in-module (TS PES demux / fMP4 trak+traf+mdat strip), never retained
// or uploaded. Muxed WebM (no per-sample index) stays rejected.
//
// Classic script (like caption-track.js): sets window.LingoExact in the
// browser and module.exports under Node so tests can require() it.
// Load order for integrators:
//   content:    inject ['caption-track.js', 'exact-engine.js', 'content.js']
//   offscreen:  <script src="exact-engine.js"></script> before the module
//               script in offscreen.html (classic scripts run first), or
//               importScripts() inside a dedicated worker.
// IndexedDB must be the EXTENSION origin (offscreen/background page),
// never a content script on the page origin.
(() => {
  'use strict';

  const VERSION = 1; // bump when cue JSON shape changes; part of cache key
  const DB_NAME = 'lingo-exact-v1';
  const DB_VERSION = 2;
  const MAX_CACHE_FILES = 1000;
  const MAX_CACHE_BYTES = 150 * 1024 * 1024;
  const CACHE_TTL_MS = 90 * 24 * 60 * 60 * 1000;
  const SWITCH_LEAD_SECONDS = 60; // live -> Precision at >=60s contiguous lead
  const EXIT_LEAD_SECONDS = 8;    // hysteresis: leave Precision only below this
  const RENDER_LEAD_SECONDS = 0;  // Auto Adaptive Calibration default (§137)
  const OVERLAP_SECONDS = 5;      // fetched overlap each side of a chunk core

  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const num = (v, fallback = 0) => (Number.isFinite(Number(v)) ? Number(v) : fallback);

  // cyrb53: deterministic, synchronous, good enough for cache identity
  // (not a security hash). Signed URL tokens are stripped before hashing,
  // so they are never stored.
  function hash53(str, seed = 0) {
    let h1 = 0xdeadbeef ^ seed;
    let h2 = 0x41c6ce57 ^ seed;
    for (let i = 0; i < str.length; i += 1) {
      const ch = str.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 2654435761);
      h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (h2 >>> 0).toString(16).padStart(8, '0') + (h1 >>> 0).toString(16).padStart(8, '0');
  }

  // ---- video fingerprint --------------------------------------------------
  // Layered identity, strongest first (false cache hit is worse than a miss):
  //   1. platform id   yt:<id> / vimeo:<id> / twitch:<id>
  //   2. normalized URL (signed/tracking params stripped, never stored raw)
  //   3. title + duration (candidate matching only, duration-guarded)
  const STRIP_PARAMS = /^(utm_|fbclid$|gclid$|si$|feature$|t$|start$|time_continue$|list$|index$|pp$|ab_channel$|sig|signature|token|expires?|key-pair-id|policy|hdnea|hdnts|__token__|auth|jwt)/i;
  const KEEP_PARAMS = new Set([
    'v', 'id', 'video', 'episode', 'ep', 'season', 's', 'e',
    'p', 'vid', 'clip', 'watch', 'm', 'lecture', 'chapter', 'part'
  ]);

  function platformId(url) {
    let u;
    try { u = new URL(url); } catch { return null; }
    const host = u.hostname.replace(/^(www\.|m\.|music\.)/, '');
    if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
      const v = u.searchParams.get('v');
      if (v) return `yt:${v}`;
      const m = u.pathname.match(/^\/(?:shorts|embed|live|v)\/([\w-]{6,})/);
      if (m) return `yt:${m[1]}`;
    }
    if (host === 'youtu.be') {
      const id = u.pathname.split('/').filter(Boolean)[0];
      if (id) return `yt:${id}`;
    }
    if (host === 'vimeo.com' || host === 'player.vimeo.com') {
      const m = u.pathname.match(/(\d{6,})/);
      if (m) return `vimeo:${m[1]}`;
    }
    if (host === 'twitch.tv') {
      const m = u.pathname.match(/^\/videos\/(\d+)/);
      if (m) return `twitch:${m[1]}`;
    }
    return null;
  }

  function normalizeUrl(url) {
    let u;
    try { u = new URL(url); } catch { return String(url || '').split(/[?#]/)[0]; }
    const kept = [];
    for (const [k, v] of u.searchParams) {
      if (KEEP_PARAMS.has(k) && !STRIP_PARAMS.test(k)) kept.push(`${k}=${v}`);
    }
    kept.sort();
    const path = u.pathname.replace(/\/+$/, '') || '/';
    let hashRoute = '';
    if (u.hash && /^#!?\/[^\s]+/.test(u.hash)) {
      const [hPath, hQuery = ''] = u.hash.split('?');
      const cleanHPath = hPath.replace(/\/+$/, '') || '#/';
      const hKept = [];
      if (hQuery) {
        try {
          const hp = new URLSearchParams(hQuery);
          for (const [k, v] of hp) {
            if (KEEP_PARAMS.has(k) && !STRIP_PARAMS.test(k)) hKept.push(`${k}=${v}`);
          }
          hKept.sort();
        } catch { /* ignore malformed hash query */ }
      }
      hashRoute = `${cleanHPath}${hKept.length ? `?${hKept.join('&')}` : ''}`;
    }
    return `${u.protocol}//${u.hostname}${path}${kept.length ? `?${kept.join('&')}` : ''}${hashRoute}`;
  }

  const normalizeTitle = (title) => String(title || '')
    .toLowerCase().replace(/\s+/gu, ' ').replace(/[|·–—-]\s*(youtube|vimeo|twitch)\s*$/u, '').trim();

  /**
   * fingerprint({url, title, duration}) -> {
   *   id,            // 'yt:abc' | 'url:<hash>' | 'td:<hash>' (title+duration)
   *   site,          // 'youtube' | 'vimeo' | 'twitch' | hostname
   *   normalizedUrl, // tokens stripped; safe to store
   *   title, duration (rounded seconds, 0 if unknown/live)
   * }
   */
  function fingerprint({ url = '', title = '', duration = 0 } = {}) {
    const pid = platformId(url);
    const normalizedUrl = normalizeUrl(url);
    const cleanTitle = normalizeTitle(title);
    const dur = Math.max(0, Math.round(num(duration)));
    let site = '';
    try { site = new URL(url).hostname.replace(/^(www\.|m\.)/, ''); } catch { /* relative */ }
    if (pid) site = pid.split(':')[0] === 'yt' ? 'youtube' : pid.split(':')[0];
    const id = pid
      || (normalizedUrl ? `url:${hash53(normalizedUrl)}` : `td:${hash53(`${cleanTitle}|${dur}`)}`);
    return { id, site, normalizedUrl, title: cleanTitle, duration: dur };
  }

  // Full cache key: same video + same language pair + same pipeline version.
  // model: e.g. 'subs' (native track), 'whisper-large-v3', 'whisper-large-v3-turbo'
  function cacheKey(fp, { sourceLanguage = 'auto', targetLanguage = 'en', model = 'subs' } = {}) {
    return `${fp.id}|${sourceLanguage}>${targetLanguage}|${model}|v${VERSION}`;
  }

  // Duration guard for candidate hits: platform-id hits still verify
  // duration when both sides know it (re-uploads/edits share ids rarely,
  // but a wrong hit shows another video's captions).
  function fingerprintMatches(a, b, toleranceSeconds = 2) {
    if (!a || !b || a.id !== b.id) return false;
    if (a.duration > 0 && b.duration > 0
        && Math.abs(a.duration - b.duration) > toleranceSeconds) return false;
    return true;
  }

  // ---- audio-only guard ---------------------------------------------------
  // Source descriptor kinds other builders produce. Anything that would
  // transfer video bytes is refused here, before any fetch.
  const AUDIO_ONLY_KINDS = new Set([
    'subtitle-track',     // zero audio download; best case
    'audio-rendition',    // HLS/DASH separate audio rendition
    'audio-variant',      // HLS audio-only variant playlist
    'direct-audio-track', // MP4 range-read of audio samples only (Mediabunny)
    'platform-audio',     // JW .m4a / Wistia Audio asset / itag 249/139 etc.
    'muxed-audio-extraction', // lowest HLS variant; video discarded in-module
    'live-capture'        // tabCapture audio floor (no download)
  ]);
  function assertAudioOnly(source) {
    const kind = source?.kind;
    if (!AUDIO_ONLY_KINDS.has(kind)) {
      throw new Error(`exact_video_download_refused:${kind || 'unknown'}`);
    }
    if (source.drm && kind !== 'subtitle-track' && kind !== 'live-capture') {
      throw new Error('exact_drm_audio_refused'); // DRM: native subs only
    }
    return source;
  }

  // ---- adaptive chunk plan ------------------------------------------------
  // 2-min primer -> 5-min -> 10-min steady (quota mode: 10-min tiles).
  // Each chunk has a CORE range (cues owned) and a FETCH range widened by
  // OVERLAP_SECONDS each side; stitching keeps cues whose midpoint is in core.
  function planChunks(duration, { startAt = 0, quotaMode = false } = {}) {
    const total = num(duration);
    const chunks = [];
    if (!(total > 0)) return chunks; // live/unknown: no ahead possible
    let t = clamp(num(startAt), 0, total);
    let index = 0;
    while (t < total) {
      const size = index === 0 && t === 0 ? 120 : (quotaMode || index >= 2 ? 600 : 300);
      const coreEnd = Math.min(total, t + size);
      chunks.push({
        index,
        coreStart: t,
        coreEnd,
        fetchStart: Math.max(0, t - OVERLAP_SECONDS),
        fetchEnd: Math.min(total, coreEnd + OVERLAP_SECONDS)
      });
      t = coreEnd;
      index += 1;
    }
    return chunks;
  }

  // ---- chunk ledger -------------------------------------------------------
  // Per-job state machine, checkpointed to IndexedDB after every stage so a
  // killed offscreen doc / service worker resumes instead of restarting.
  // States: pending -> fetching -> fetched -> transcribing -> translating
  //         -> done | covered (empty/music: covered, NOT failed) | failed
  const CHUNK_STATES = ['pending', 'fetching', 'fetched', 'transcribing',
    'translating', 'done', 'covered', 'failed'];
  const DONE_STATES = new Set(['done', 'covered']);

  class ChunkLedger {
    constructor({ jobId, fingerprint: fp, duration = 0, quotaMode = false, now = () => Date.now() } = {}) {
      this.jobId = jobId || `job:${fp?.id || 'unknown'}:${now()}`;
      this.fingerprint = fp || null;
      this.duration = num(duration);
      this.quotaMode = Boolean(quotaMode);
      this.now = now;
      this.createdAt = now();
      this.updatedAt = this.createdAt;
      this.chunks = planChunks(this.duration, { quotaMode }).map((c) => ({
        ...c, state: 'pending', attempts: 0, error: '', updatedAt: this.createdAt
      }));
    }

    static fromJSON(json, { now = () => Date.now() } = {}) {
      const ledger = new ChunkLedger({
        jobId: json.jobId, fingerprint: json.fingerprint,
        duration: json.duration, quotaMode: json.quotaMode, now
      });
      ledger.createdAt = json.createdAt || ledger.createdAt;
      ledger.updatedAt = json.updatedAt || ledger.updatedAt;
      ledger.chunks = (json.chunks || []).map((c) => ({ ...c }));
      // A chunk mid-flight when the engine died restarts from its last
      // checkpointed stage boundary, never from scratch-done.
      for (const c of ledger.chunks) {
        if (c.state === 'fetching') c.state = 'pending';
        else if (c.state === 'transcribing') c.state = 'fetched';
        else if (c.state === 'translating') c.state = 'transcribing';
      }
      return ledger;
    }

    toJSON() {
      return {
        jobId: this.jobId, fingerprint: this.fingerprint, duration: this.duration,
        quotaMode: this.quotaMode, createdAt: this.createdAt,
        updatedAt: this.updatedAt, chunks: this.chunks.map((c) => ({ ...c }))
      };
    }

    chunk(index) { return this.chunks[index] || null; }

    mark(index, state, error = '') {
      const c = this.chunks[index];
      if (!c || !CHUNK_STATES.includes(state)) return null;
      c.state = state;
      c.error = state === 'failed' ? String(error || 'failed') : '';
      if (state === 'fetching' || state === 'transcribing') c.attempts += 1;
      c.updatedAt = this.now();
      this.updatedAt = c.updatedAt;
      return c;
    }

    // Priority: P0 primer/seek target, P1 just ahead of playhead,
    // P2 forward fill, P3 backfill behind playhead.
    priority(chunk, playhead) {
      if (chunk.index === 0 && playhead < chunk.coreEnd) return 0;
      if (playhead >= chunk.coreStart && playhead < chunk.coreEnd) return 0;
      if (chunk.coreStart >= playhead && chunk.coreStart < playhead + 600) return 1;
      if (chunk.coreStart >= playhead) return 2;
      return 3;
    }

    // Next chunks to work on. One slot is effectively reserved for the
    // playhead because P0 always sorts first. Failed chunks retry only
    // after `retryAfterMs` and at most `maxAttempts` times.
    nextWork({ playhead = 0, limit = 4, maxAttempts = 3, retryAfterMs = 15000 } = {}) {
      const t = this.now();
      return this.chunks
        .filter((c) => c.state === 'pending' || c.state === 'fetched'
          || (c.state === 'failed' && c.attempts < maxAttempts
            && t - c.updatedAt >= retryAfterMs))
        .sort((a, b) => this.priority(a, playhead) - this.priority(b, playhead)
          || a.index - b.index)
        .slice(0, Math.max(1, limit));
    }

    // Contiguous covered ranges [start,end] from done/covered chunks.
    coveredRanges() {
      const ranges = [];
      for (const c of this.chunks) {
        if (!DONE_STATES.has(c.state)) continue;
        const last = ranges[ranges.length - 1];
        if (last && c.coreStart <= last[1] + 0.001) last[1] = Math.max(last[1], c.coreEnd);
        else ranges.push([c.coreStart, c.coreEnd]);
      }
      return ranges;
    }

    // Seconds of exact captions prepared contiguously ahead of playhead.
    // 0 when the playhead itself is not inside a covered range.
    lead(playhead = 0) {
      for (const [start, end] of this.coveredRanges()) {
        if (playhead >= start - 0.001 && playhead <= end) return Math.max(0, end - playhead);
        if (start > playhead) break;
      }
      return 0;
    }

    covers(t) {
      return this.coveredRanges().some(([s, e]) => t >= s - 0.001 && t <= e + 0.001);
    }

    get complete() {
      return this.chunks.length > 0 && this.chunks.every((c) => DONE_STATES.has(c.state));
    }

    progress() {
      const done = this.chunks.filter((c) => DONE_STATES.has(c.state)).length;
      const failed = this.chunks.filter((c) => c.state === 'failed').length;
      return { total: this.chunks.length, done, failed,
        fraction: this.chunks.length ? done / this.chunks.length : 0 };
    }
  }

  // ---- canonical cue store (JSON) -----------------------------------------
  // Cue: {id, start, end, source, translated, quality:'live'|'exact'} — seconds, media time.
  // `text` is accepted as alias for translated (subtitle-track path).
  // The -0.75s early shift lives in the renderer (cueAt shift), never here
  // and never in exported SRT.
  function normalizeCue(raw, fallbackId = '') {
    const start = Math.max(0, num(raw?.start));
    let end = num(raw?.end, start);
    if (end <= start) end = start + 1.2;
    const source = String(raw?.source ?? '').replace(/\s+/gu, ' ').trim();
    const translated = String(raw?.translated ?? raw?.text ?? '').replace(/\s+/gu, ' ').trim();
    if (!source && !translated) return null;
    const quality = raw?.quality === 'live' ? 'live' : 'exact';
    const cueOut = {
      id: String(raw?.id || fallbackId || `cue:${start.toFixed(3)}`),
      start: Math.round(start * 1000) / 1000,
      end: Math.round(end * 1000) / 1000,
      source, translated, quality
    };
    if (raw?.provenance) cueOut.provenance = String(raw.provenance);
    if (raw?.timingLocked) cueOut.timingLocked = true;
    if (Number.isInteger(raw?.timelineEpoch)) cueOut.timelineEpoch = raw.timelineEpoch;
    return cueOut;
  }

  function mergeFiniteRanges(ranges = [], gapTolerance = 1.5) {
    const clean = [];
    for (const pair of ranges || []) {
      if (!Array.isArray(pair) || pair.length < 2) continue;
      const s = Number(pair[0]);
      const e = Number(pair[1]);
      if (!Number.isFinite(s) || !Number.isFinite(e)) continue;
      const start = Math.max(0, Math.round(s * 1000) / 1000);
      const end = Math.max(0, Math.round(e * 1000) / 1000);
      if (end > start) clean.push([start, end]);
    }
    clean.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const merged = [];
    for (const [start, end] of clean) {
      const last = merged[merged.length - 1];
      if (last && start <= last[1] + gapTolerance) last[1] = Math.max(last[1], end);
      else merged.push([start, end]);
    }
    return merged;
  }

  class CueStore {
    constructor(cues = [], coveredRanges = []) {
      this.cues = [];
      this.seenIds = new Set();
      this.seenText = new Set();
      this.idIndex = new Map();
      this.textIndex = new Map();
      this.coveredRanges = mergeFiniteRanges(coveredRanges);
      this.add(cues);
    }

    get length() { return this.cues.length; }

    #textKey(cue) {
      return `${cue.start}|${cue.translated || cue.source}`;
    }

    #rebuildSets() {
      this.seenIds.clear();
      this.seenText.clear();
      this.idIndex.clear();
      this.textIndex.clear();
      for (let i = 0; i < this.cues.length; i += 1) {
        const c = this.cues[i];
        const tk = this.#textKey(c);
        this.seenIds.add(c.id);
        this.seenText.add(tk);
        this.idIndex.set(c.id, i);
        this.textIndex.set(tk, i);
      }
    }

    addCoverage(start, end) {
      const s = Number(start);
      const e = Number(end);
      if (!Number.isFinite(s) || !Number.isFinite(e) || e <= s) return this.coveredRanges;
      this.coveredRanges = mergeFiniteRanges([...this.coveredRanges, [s, e]]);
      return this.coveredRanges;
    }

    setCoveredRanges(ranges = []) {
      this.coveredRanges = mergeFiniteRanges(ranges);
      return this.coveredRanges;
    }

    // Merge cues in, deduping incrementally by id and by (start,translated|source).
    // Higher-quality 'exact' cues automatically upgrade matching 'live' cues;
    // 'live' cues never overwrite 'exact' cues.
    add(rawCues = []) {
      let added = 0;
      let needSort = false;
      for (const raw of rawCues) {
        const cue = normalizeCue(raw);
        if (!cue) continue;
        const textKey = this.#textKey(cue);
        if (this.seenIds.has(cue.id) || this.seenText.has(textKey)) {
          if (cue.quality === 'exact') {
            let idx = this.idIndex.get(cue.id);
            if (idx === undefined) idx = this.textIndex.get(textKey);
            if (idx === undefined) {
              idx = this.cues.findIndex((c) => c.id === cue.id || this.#textKey(c) === textKey);
            }
            if (idx !== undefined && idx !== -1 && this.cues[idx].quality === 'live') {
              const prev = this.cues[idx];
              const prevTk = this.#textKey(prev);
              this.seenIds.delete(prev.id);
              this.seenText.delete(prevTk);
              this.idIndex.delete(prev.id);
              this.textIndex.delete(prevTk);
              this.cues[idx] = cue;
              this.seenIds.add(cue.id);
              this.seenText.add(textKey);
              this.idIndex.set(cue.id, idx);
              this.textIndex.set(textKey, idx);
              if (prev.start !== cue.start || prev.end !== cue.end) needSort = true;
            }
          }
          continue;
        }
        const prevLast = this.cues[this.cues.length - 1];
        if (prevLast && (cue.start < prevLast.start || (cue.start === prevLast.start && cue.end < prevLast.end))) {
          needSort = true;
        }
        const newIdx = this.cues.length;
        this.seenIds.add(cue.id);
        this.seenText.add(textKey);
        this.idIndex.set(cue.id, newIdx);
        this.textIndex.set(textKey, newIdx);
        this.cues.push(cue);
        added += 1;
      }
      if (needSort) {
        this.cues.sort((a, b) => a.start - b.start || a.end - b.end);
        this.#rebuildSets();
      }
      return added;
    }

    // Replace cues within [start, end] matching `onlyQuality` (default 'live').
    // Never overwrites 'exact' cues with 'live' cues.
    replaceRange(start, end, newCues = [], { onlyQuality = 'live' } = {}) {
      const s = Math.max(0, num(start));
      const e = Math.max(s, num(end));
      const incoming = (newCues || []).map((raw) => normalizeCue(raw)).filter(Boolean);
      const hasExactIncoming = incoming.some((c) => c.quality === 'exact');
      const filteredIncoming = onlyQuality === 'live' && !hasExactIncoming
        ? incoming.filter((cue) => {
            if (cue.quality !== 'live') return true;
            // Do not insert a live cue if an exact cue already overlaps that interval.
            return !this.cues.some((ex) => ex.quality === 'exact'
              && cue.start < ex.end && cue.end > ex.start);
          })
        : incoming;

      let removed = 0;
      this.cues = this.cues.filter((cue) => {
        const mid = (cue.start + cue.end) / 2;
        const inRange = mid >= s && mid <= e;
        if (!inRange) return true;
        if (onlyQuality && cue.quality !== onlyQuality) return true;
        removed += 1;
        return false;
      });
      if (removed) this.#rebuildSets();
      return this.add(filteredIncoming);
    }

    // Stitch one chunk's cues: keep only cues whose midpoint lies in the
    // chunk CORE (overlap regions are owned by the neighbouring chunk),
    // so overlapped ASR never double-prints. Last chunk keeps its tail.
    addChunkCues(chunk, rawCues = [], { isLastChunk = false } = {}) {
      const kept = (rawCues || []).filter((raw) => {
        const cue = normalizeCue(raw);
        if (!cue) return false;
        const mid = (cue.start + cue.end) / 2;
        return mid >= chunk.coreStart && (isLastChunk || mid < chunk.coreEnd);
      });
      return this.add(kept);
    }

    // Cue to show at media time t. shift = RENDER_LEAD_SECONDS shows the
    // cue that many seconds early (default -0.75s timing in settings).
    // Caps abnormally long/hallucinated segments so a caption never freezes
    // across silent sections, and scans nearby overlapping cues cleanly.
    cueAt(t, { shift = RENDER_LEAD_SECONDS } = {}) {
      const at = num(t) + shift;
      if (!this.cues.length) return null;
      let lo = 0;
      let hi = this.cues.length - 1;
      let idx = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (this.cues[mid].start <= at) { idx = mid; lo = mid + 1; }
        else hi = mid - 1;
      }
      const capEnd = (cue) => {
        const textLen = String(cue.translated || cue.source || '').length;
        const maxHold = Math.max(7.5, Math.min(14, (textLen / 10) + 4));
        return Math.min(cue.end, cue.start + maxHold);
      };
      for (let i = idx; i >= 0 && i >= idx - 8; i -= 1) {
        const cue = this.cues[i];
        if (at >= cue.start && at <= Math.max(capEnd(cue), cue.start + 1.2)) {
          return cue;
        }
      }
      return null;
    }

    nextCueAfter(t) {
      return this.cues.find((c) => c.start > t) || null;
    }

    toJSON() {
      return {
        version: VERSION,
        cues: this.cues.map((c) => ({ ...c })),
        coveredRanges: this.coveredRanges.map((r) => [...r])
      };
    }

    static fromJSON(json) {
      if (Array.isArray(json)) return new CueStore(json);
      return new CueStore(json?.cues || [], json?.coveredRanges || []);
    }
  }

  // ---- SRT / WebVTT export --------------------------------------------------
  function srtTime(seconds, separator = ',') {
    const ms = Math.max(0, Math.round(num(seconds) * 1000));
    const h = Math.floor(ms / 3600000);
    const m = Math.floor((ms % 3600000) / 60000);
    const s = Math.floor((ms % 60000) / 1000);
    const pad = (v, n = 2) => String(v).padStart(n, '0');
    return `${pad(h)}:${pad(m)}:${pad(s)}${separator}${pad(ms % 1000, 3)}`;
  }

  // exportSRT(cuesOrStore, {field:'translated'|'source'|'both'}) -> string
  // Timestamps are exact media time; the -0.75s renderer lead is NOT baked in.
  function exportSRT(cuesOrStore, { field = 'translated' } = {}) {
    const cues = cuesOrStore instanceof CueStore ? cuesOrStore.cues
      : new CueStore(cuesOrStore || []).cues;
    const blocks = [];
    for (const cue of cues) {
      const lines = field === 'both'
        ? [cue.source, cue.translated].filter(Boolean)
        : [field === 'source' ? cue.source : (cue.translated || cue.source)].filter(Boolean);
      if (!lines.length) continue;
      blocks.push(`${blocks.length + 1}\n${srtTime(cue.start)} --> ${srtTime(cue.end)}\n${lines.join('\n')}`);
    }
    return blocks.length ? `${blocks.join('\n\n')}\n` : '';
  }

  function exportVTT(cuesOrStore, opts = {}) {
    const srt = exportSRT(cuesOrStore, opts);
    if (!srt) return 'WEBVTT\n';
    return `WEBVTT\n\n${srt.replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2')
      .replace(/^\d+\n/gm, '')}`;
  }

  function srtFilename(title, targetLanguage = 'en') {
    const base = normalizeTitle(title).replace(/[^\p{L}\p{N}]+/gu, '-')
      .replace(/^-+|-+$/g, '').slice(0, 80) || 'captionflow-captions';
    return `${base}.${targetLanguage}.srt`;
  }

  // ---- live -> Exact auto-switch --------------------------------------------
  // Enter Exact at lead >= 60s (or coverage reaches end-of-video, for short
  // videos where 60s of lead can never exist), only at a cue boundary and
  // while prep is alive. Exit with hysteresis: lead < 8s AND playhead
  // uncovered. Seeks never flicker: they just reprioritize (seek:true).
  class AutoSwitch {
    constructor({ enterLead = SWITCH_LEAD_SECONDS, exitLead = EXIT_LEAD_SECONDS } = {}) {
      this.enterLead = enterLead;
      this.exitLead = exitLead;
      this.mode = 'live'; // 'live' | 'exact'
    }

    /**
     * update({playhead, lead, covered, coverageEnd, duration, prepAlive,
     *         atCueBoundary, seek}) -> {mode, changed, reason}
     * lead/coverageEnd normally come from ChunkLedger.lead()/coveredRanges().
     */
    update({ playhead = 0, lead = 0, covered = false, coverageEnd = 0,
             duration = 0, prepAlive = true, atCueBoundary = true, seek = false } = {}) {
      const toEnd = duration > 0 && coverageEnd >= duration - 0.5 && covered;
      if (this.mode === 'live') {
        const seekIntoCovered = Boolean(seek && covered);
        const enough = lead >= this.enterLead || toEnd || seekIntoCovered;
        if (enough && covered && (prepAlive || seekIntoCovered) && (atCueBoundary || seek)) {
          this.mode = 'exact';
          return {
            mode: this.mode,
            changed: true,
            reason: seekIntoCovered && lead < this.enterLead && !toEnd
              ? 'seek-covered'
              : (toEnd && lead < this.enterLead ? 'covered-to-end' : 'lead>=60s')
          };
        }
        return { mode: this.mode, changed: false, reason: enough ? 'waiting-boundary-or-prep' : 'lead<60s' };
      }
      // exact
      if (!covered && lead < this.exitLead && !toEnd) {
        this.mode = 'live';
        return { mode: this.mode, changed: true, reason: seek ? 'seek-uncovered' : 'lead<8s-uncovered' };
      }
      return { mode: this.mode, changed: false, reason: 'exact-holding' };
    }

    reset() { this.mode = 'live'; }
  }

  // ---- Exact pill state -------------------------------------------------------
  // Honest pill text for content.js ('lingo-exact-pill' message). ETA is
  // bucketed, never a fake precise countdown.
  function etaBucket(seconds) {
    if (!Number.isFinite(seconds) || seconds <= 0) return '';
    if (seconds < 15) return '~10s';
    if (seconds < 45) return '~30s';
    if (seconds < 120) return '~1 min';
    if (seconds < 300) return '~few min';
    return 'several min';
  }

  function formatLead(seconds) {
    const s = Math.max(0, Math.floor(num(seconds)));
    return s >= 60 ? `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}` : `${s}s`;
  }

  function formatShiftLabel(delayMs = 0, delayMode = 'auto', timingLocked = false) {
    if (timingLocked || delayMode === 'locked') return 'Locked';
    if (delayMode === 'auto') return 'Auto';
    const ms = Math.round(num(delayMs, 0));
    if (ms === 0) return '0.00s';
    const sec = (Math.abs(ms) / 1000).toFixed(2).replace(/\.?0+$/, '');
    return ms > 0 ? `+${sec}s` : `-${sec}s`;
  }

  /**
   * pillState({phase, lead, etaSeconds, complete, autoSyncActive, delayMs, delayMode, timingLocked})
   * phase: 'idle'|'preparing'|'exact'|'synced-live'|'live-only'|'failed'|'cached'|'off'
   * -> {visible, text, tone:'exact'|'preparing'|'live'|'error', lead}
   */
  function pillState({ phase = 'idle', lead = 0, etaSeconds = NaN, complete = false,
                       autoSyncActive = false, delayMs = 0, delayMode = 'auto',
                       timingLocked = false } = {}) {
    const shiftLabel = formatShiftLabel(delayMs, delayMode, timingLocked);
    switch (phase) {
      case 'exact':
        return { visible: true, tone: 'exact', lead,
          text: complete
            ? (timingLocked ? 'Precision ✓ locked' : autoSyncActive ? `Synced · ${shiftLabel}` : 'Precision ✓')
            : `Precision ✓ ${formatLead(lead)} ahead` };
      case 'cached':
        return { visible: true, tone: 'exact', lead,
          text: timingLocked ? 'Precision ✓ locked' : autoSyncActive ? 'Synced · Cached' : 'Precision ✓ cached' };
      case 'synced-live':
        return { visible: true, tone: 'exact', lead, text: `Synced · ${shiftLabel}` };
      case 'preparing': {
        if (autoSyncActive && lead <= 0) {
          return { visible: true, tone: 'exact', lead, text: `Synced · ${shiftLabel}` };
        }
        const eta = etaBucket(etaSeconds);
        return { visible: true, tone: 'preparing', lead,
          text: lead > 0 ? `Precision… ${formatLead(lead)} ahead`
            : `Preparing Precision captions${eta ? ` ${eta}` : '…'}` };
      }
      case 'live-only':
        if (autoSyncActive) {
          return { visible: true, tone: 'exact', lead, text: `Synced · ${shiftLabel}` };
        }
        return { visible: true, tone: 'live', lead: 0, text: 'Live captions' };
      case 'failed':
        if (autoSyncActive) {
          return { visible: true, tone: 'exact', lead, text: `Synced · ${shiftLabel}` };
        }
        return { visible: true, tone: 'error', lead: 0, text: 'Precision unavailable · Live' };
      case 'off':
        return { visible: false, tone: 'live', lead: 0, text: '' };
      default:
        if (autoSyncActive) {
          return { visible: true, tone: 'exact', lead: 0, text: `Synced · ${shiftLabel}` };
        }
        return { visible: false, tone: 'live', lead: 0, text: '' };
    }
  }

  // ---- IndexedDB cache: max 1,000 caption files, 150MB, LRU ----------------
  // Stores: meta (key -> fingerprint/langs/bytes/lastAccess/expiresAt),
  //         payload (key -> cue JSON), ledger (jobId -> ChunkLedger JSON),
  //         partial (key -> continuous & 2-min checkpointed live/partial cues).
  // No audio is ever persisted.
  // Falls back to an in-memory Map when IndexedDB is absent (Node tests);
  // `persistent` tells integrators which one they got.
  class ExactCache {
    constructor({ indexedDB: idb = globalThis.indexedDB, now = () => Date.now(),
                  maxFiles = MAX_CACHE_FILES, maxBytes = MAX_CACHE_BYTES,
                  ttlMs = CACHE_TTL_MS } = {}) {
      this.idb = idb || null;
      this.persistent = Boolean(this.idb);
      this.now = now;
      this.maxFiles = maxFiles;
      this.maxBytes = maxBytes;
      this.ttlMs = ttlMs;
      this.dbPromise = null;
      this.memory = { meta: new Map(), payload: new Map(), ledger: new Map(), partial: new Map() };
    }

    #db() {
      if (!this.dbPromise) {
        this.dbPromise = new Promise((resolve, reject) => {
          let settled = false;
          const finish = (fn, val) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            fn(val);
          };
          const timer = setTimeout(() => {
            this.dbPromise = null;
            finish(reject, new Error('exact_idb_open_timeout'));
          }, 5000);
          let req;
          try {
            req = this.idb.open(DB_NAME, DB_VERSION);
          } catch (err) {
            this.dbPromise = null;
            finish(reject, err);
            return;
          }
          req.onblocked = () => {
            this.dbPromise = null;
            finish(reject, new Error('exact_idb_open_blocked'));
          };
          req.onupgradeneeded = () => {
            const db = req.result;
            for (const store of ['meta', 'payload', 'ledger', 'partial']) {
              if (!db.objectStoreNames.contains(store)) db.createObjectStore(store);
            }
          };
          req.onsuccess = () => {
            const db = req.result;
            if (settled) {
              try { db.close(); } catch {}
              return;
            }
            db.onversionchange = () => {
              try { db.close(); } catch {}
              this.dbPromise = null;
            };
            finish(resolve, db);
          };
          req.onerror = () => {
            this.dbPromise = null;
            finish(reject, req.error || new Error('exact_idb_open_failed'));
          };
        });
      }
      return this.dbPromise;
    }

    async #op(store, mode, run) {
      if (!this.persistent) return run(this.memory[store]);
      const db = await this.#db();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(store, mode);
        const req = run(tx.objectStore(store));
        tx.oncomplete = () => resolve(req?.result);
        tx.onerror = () => reject(tx.error || new Error('exact_idb_tx_failed'));
        tx.onabort = () => reject(tx.error || new Error('exact_idb_tx_aborted'));
      });
    }

    #get(store, key) {
      if (!this.persistent) return Promise.resolve(this.memory[store].get(key));
      return this.#op(store, 'readonly', (s) => s.get(key));
    }

    #put(store, key, value) {
      if (!this.persistent) { this.memory[store].set(key, value); return Promise.resolve(); }
      return this.#op(store, 'readwrite', (s) => s.put(value, key));
    }

    #delete(store, key) {
      if (!this.persistent) { this.memory[store].delete(key); return Promise.resolve(); }
      return this.#op(store, 'readwrite', (s) => s.delete(key));
    }

    async #allStore(store) {
      if (!this.persistent) return [...this.memory[store].values()];
      const db = await this.#db();
      return new Promise((resolve, reject) => {
        const req = db.transaction(store, 'readonly').objectStore(store).getAll();
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => reject(req.error);
      });
    }

    async #allMeta() {
      return this.#allStore('meta');
    }

    async #allPartialMeta() {
      const toLightMeta = (p) => ({
        key: p.key,
        fingerprint: p.fingerprint,
        sourceLanguage: p.sourceLanguage || 'auto',
        targetLanguage: p.targetLanguage || 'en',
        model: p.model || 'live-partial',
        duration: p.duration || 0,
        cueCount: p.cueCount ?? (p.cues?.length || 0),
        bytes: p.bytes || 0,
        coveredRanges: p.coveredRanges || [],
        createdAt: p.createdAt || p.updatedAt || 0,
        updatedAt: p.updatedAt || p.createdAt || 0,
        lastAccess: p.lastAccess || p.updatedAt || 0,
        expiresAt: p.expiresAt || 0,
        version: p.version || VERSION,
        status: 'partial'
      });
      if (!this.persistent) {
        const out = [];
        for (const p of this.memory.partial.values()) out.push(toLightMeta(p));
        return out;
      }
      const db = await this.#db();
      return new Promise((resolve, reject) => {
        const store = db.transaction('partial', 'readonly').objectStore('partial');
        if (typeof store.openCursor === 'function') {
          const out = [];
          const req = store.openCursor();
          req.onsuccess = (ev) => {
            const cursor = ev?.target?.result || req.result;
            if (!cursor) { resolve(out); return; }
            if (cursor.value) out.push(toLightMeta(cursor.value));
            cursor.continue();
          };
          req.onerror = () => reject(req.error);
          return;
        }
        const req = store.getAll();
        req.onsuccess = () => resolve((req.result || []).map(toLightMeta));
        req.onerror = () => reject(req.error);
      });
    }

    /**
     * get(key, fingerprint?) -> {meta, cues:CueStore} | null
     * Touches lastAccess (LRU). Expired or duration-mismatched = miss+evict.
     */
    async get(key, fp = null) {
      const meta = await this.#get('meta', key);
      if (!meta) return null;
      const isProtected = Boolean(meta.pinned || meta.kind === 'imported');
      if ((!isProtected && meta.expiresAt <= this.now())
          || (fp && !fingerprintMatches(fp, meta.fingerprint))) {
        if (!isProtected && meta.expiresAt <= this.now()) {
          await this.#delete('meta', key);
          await this.#delete('payload', key);
        }
        return null;
      }
      const payload = await this.#get('payload', key);
      if (!payload) {
        await this.#delete('meta', key);
        return null;
      }
      if (meta.checksum) {
        const expected = hash53(JSON.stringify(payload.cues || payload));
        if (expected !== meta.checksum) {
          await this.#delete('meta', key);
          await this.#delete('payload', key);
          return null;
        }
      }
      meta.lastAccess = this.now();
      await this.#put('meta', key, meta);
      return { meta: { ...meta, status: 'complete', integrityVerified: Boolean(meta.checksum) }, cues: CueStore.fromJSON(payload) };
    }

    #utf8Bytes(obj) {
      const json = JSON.stringify(obj);
      if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(json).byteLength;
      return json.length;
    }

    /**
     * put(key, {fingerprint, sourceLanguage, targetLanguage, model, cues,
     *           complete}) — refuses incomplete files. Evicts LRU beyond
     * 1,000 files / 150MB (never the just-written entry).
     */
    async put(key, {
      fingerprint: fp,
      sourceLanguage = 'auto',
      targetLanguage = 'en',
      model = 'subs',
      kind = '',
      pinned = null,
      role = '',
      format = '',
      title = '',
      url = '',
      duration = 0,
      contentHash = '',
      createdAt = 0,
      provenance = '',
      timingLocked = false,
      cues,
      complete = false
    } = {}) {
      if (!complete) throw new Error('exact_cache_incomplete_refused');
      const store = cues instanceof CueStore ? cues : new CueStore(cues || []);
      const payload = store.toJSON();
      const checksum = hash53(JSON.stringify(payload.cues || payload));
      const bytes = this.#utf8Bytes(payload);
      const t = this.now();
      const resolvedKind = kind || (model === 'imported' ? 'imported' : (model === 'exact' ? 'ai' : 'cached'));
      const isProtected = pinned !== null ? Boolean(pinned) : resolvedKind === 'imported';
      const lastCueEnd = store.cues.length ? num(store.cues[store.cues.length - 1].end) : 0;
      const meta = {
        key,
        fingerprint: fp,
        sourceLanguage,
        targetLanguage,
        model,
        kind: resolvedKind,
        pinned: isProtected,
        ...(provenance ? { provenance } : {}),
        ...(timingLocked ? { timingLocked: true } : {}),
        checksum,
        persistenceState: 'integrity_verified',
        ...(role ? { role } : {}),
        ...(format ? { format } : {}),
        ...(title ? { title } : (fp?.title ? { title: fp.title } : {})),
        ...(url ? { url } : (fp?.normalizedUrl ? { url: fp.normalizedUrl } : {})),
        duration: Math.max(0, num(duration) || num(fp?.duration) || lastCueEnd),
        ...(contentHash ? { contentHash } : {}),
        cueCount: store.length,
        bytes,
        createdAt: createdAt || t,
        updatedAt: t,
        lastAccess: t,
        expiresAt: isProtected ? Number.MAX_SAFE_INTEGER : t + this.ttlMs,
        version: VERSION,
        status: 'complete'
      };
      await this.#put('payload', key, payload);
      await this.#put('meta', key, meta);
      await this.#delete('partial', key);
      await this.#evict(key, 'complete');
      return meta;
    }

    async updateMeta(key, patch = {}) {
      const meta = await this.#get('meta', key);
      if (!meta) return null;
      const next = { ...meta, ...patch, updatedAt: this.now() };
      if (next.pinned || next.kind === 'imported') {
        next.pinned = true;
        next.expiresAt = Number.MAX_SAFE_INTEGER;
      }
      await this.#put('meta', key, next);
      return next;
    }

    async findByContentHash(hash) {
      if (!hash) return null;
      const metas = await this.#allMeta();
      return metas.find((m) => m.contentHash === hash) || null;
    }

    async deleteMany(keys = []) {
      const unique = [...new Set(keys.filter(Boolean))];
      if (!unique.length) return 0;
      if (!this.persistent) {
        for (const k of unique) {
          this.memory.meta.delete(k);
          this.memory.payload.delete(k);
          this.memory.partial.delete(k);
        }
        return unique.length;
      }
      const db = await this.#db();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(['meta', 'payload', 'partial'], 'readwrite');
        const m = tx.objectStore('meta');
        const p = tx.objectStore('payload');
        const pr = tx.objectStore('partial');
        for (const k of unique) {
          m.delete(k);
          p.delete(k);
          pr.delete(k);
        }
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error || new Error('exact_idb_bulk_delete_failed'));
        tx.onabort = () => reject(tx.error || new Error('exact_idb_bulk_delete_aborted'));
      });
      return unique.length;
    }

    /**
     * savePartial(key, {fingerprint, sourceLanguage, targetLanguage, duration,
     *   coveredRanges, cues}) — persists continuous & 2-min live/partial checkpoints.
     */
    async savePartial(key, { fingerprint: fp, sourceLanguage = 'auto',
                             targetLanguage = 'en', duration = 0,
                             coveredRanges = [], cues = [] } = {}) {
      if (!key) return null;
      const existingMeta = await this.#get('meta', key).catch(() => null);
      if (existingMeta && existingMeta.expiresAt > this.now()
          && (!fp || fingerprintMatches(fp, existingMeta.fingerprint))) {
        const existingPayload = await this.#get('payload', key).catch(() => null);
        if (existingPayload) return null;
      }
      const store = cues instanceof CueStore ? cues : new CueStore(cues || []);
      const cleanRanges = mergeFiniteRanges(
        coveredRanges.length ? coveredRanges : store.coveredRanges
      );
      const serializedCues = store.cues.map((c) => ({ ...c }));
      if (serializedCues.length === 0 && cleanRanges.length === 0) return null;
      const bytes = this.#utf8Bytes({ coveredRanges: cleanRanges, cues: serializedCues });
      const t = this.now();
      const existing = await this.#get('partial', key).catch(() => null);
      const checksum = hash53(JSON.stringify(serializedCues));
      const record = {
        key,
        fingerprint: fp,
        sourceLanguage,
        targetLanguage,
        model: 'live-partial',
        duration: Math.max(0, num(duration)),
        cueCount: serializedCues.length,
        bytes,
        checksum,
        persistenceState: 'committed',
        coveredRanges: cleanRanges,
        cues: serializedCues,
        createdAt: existing?.createdAt || t,
        updatedAt: t,
        lastAccess: t,
        expiresAt: t + this.ttlMs,
        version: VERSION,
        status: 'partial'
      };
      await this.#put('partial', key, record);
      await this.#evict(key, 'partial');
      return { ...record, cues: undefined };
    }

    /**
     * getPartial(key, fingerprint?) -> {meta, coveredRanges, cues:CueStore} | null
     */
    async getPartial(key, fp = null) {
      if (!key) return null;
      const record = await this.#get('partial', key);
      if (!record) return null;
      if (record.expiresAt <= this.now()
          || (fp && !fingerprintMatches(fp, record.fingerprint))) {
        await this.deletePartial(key);
        return null;
      }
      if (record.checksum && hash53(JSON.stringify(record.cues || [])) !== record.checksum) {
        await this.deletePartial(key);
        return null;
      }
      record.lastAccess = this.now();
      await this.#put('partial', key, record);
      const cleanRanges = mergeFiniteRanges(record.coveredRanges || []);
      const store = new CueStore(record.cues || [], cleanRanges);
      return {
        meta: { ...record, cues: undefined, status: 'partial', integrityVerified: Boolean(record.checksum) },
        coveredRanges: cleanRanges,
        cues: store
      };
    }

    async deletePartial(key) {
      await this.#delete('partial', key);
    }

    async #evict(keepKey, keepStatus = null) {
      const [metas, partials] = await Promise.all([this.#allMeta(), this.#allPartialMeta()]);
      const t = this.now();
      const entries = [
        ...metas.map((m) => ({ ...m, status: 'complete' })),
        ...partials
      ];
      let alive = [];
      for (const entry of entries) {
        const isKept = entry.key === keepKey && (!keepStatus || entry.status === keepStatus);
        const isProtected = Boolean(entry.pinned || entry.kind === 'imported');
        if (!isProtected && entry.expiresAt <= t && !isKept) {
          if (entry.status === 'partial') await this.#delete('partial', entry.key);
          else { await this.#delete('meta', entry.key); await this.#delete('payload', entry.key); }
        } else {
          alive.push(entry);
        }
      }
      const SIMILAR_RECENCY_MS = 24 * 60 * 60 * 1000;
      alive.sort((a, b) => {
        if (a.status !== b.status && Math.abs(a.lastAccess - b.lastAccess) <= SIMILAR_RECENCY_MS) {
          return a.status === 'partial' ? -1 : 1;
        }
        return a.lastAccess - b.lastAccess;
      });
      let totalBytes = alive.reduce((sum, m) => sum + (m.bytes || 0), 0);
      while (alive.length > this.maxFiles || totalBytes > this.maxBytes) {
        // Never silently evict imported/pinned tracks as routine cache churn.
        const victim = alive.find((m) =>
          !(m.key === keepKey && (!keepStatus || m.status === keepStatus))
          && !(m.pinned || m.kind === 'imported'));
        if (!victim) break;
        if (victim.status === 'partial') await this.#delete('partial', victim.key);
        else { await this.#delete('meta', victim.key); await this.#delete('payload', victim.key); }
        totalBytes -= victim.bytes || 0;
        alive = alive.filter((m) => m !== victim);
      }
    }

    async delete(key) {
      await this.#delete('meta', key);
      await this.#delete('payload', key);
      await this.#delete('partial', key);
    }

    async list() {
      const [metas, partials] = await Promise.all([this.#allMeta(), this.#allPartialMeta()]);
      const items = [
        ...metas.map((m) => ({ ...m, status: 'complete' })),
        ...partials
      ];
      return items.sort((a, b) => b.lastAccess - a.lastAccess);
    }

    async stats() {
      const [metas, partials] = await Promise.all([this.#allMeta(), this.#allPartialMeta()]);
      let bytes = 0;
      let importedFiles = 0;
      let aiFiles = 0;
      let cachedFiles = 0;
      for (const m of metas) {
        bytes += m.bytes || 0;
        if (m.kind === 'imported' || m.pinned) importedFiles += 1;
        else if (m.model === 'exact' || m.kind === 'ai') aiFiles += 1;
        else cachedFiles += 1;
      }
      for (const p of partials) bytes += p.bytes || 0;
      const files = metas.length + partials.length;
      return {
        files,
        completeFiles: metas.length,
        partialFiles: partials.length,
        importedFiles,
        aiFiles,
        cachedFiles,
        maxFiles: this.maxFiles,
        bytes,
        maxBytes: this.maxBytes,
        nearCapacity: files >= Math.floor(this.maxFiles * 0.9),
        atCapacity: files >= this.maxFiles,
        persistent: this.persistent
      };
    }

    async clear() {
      if (!this.persistent) {
        for (const s of ['meta', 'payload', 'partial', 'ledger']) this.memory[s].clear();
        return;
      }
      for (const item of await this.list()) await this.delete(item.key);
    }

    // Ledger checkpoints (resume after kill). Separate from caption cache:
    // a ledger is work-in-progress, never a servable hit.
    async saveLedger(ledger) {
      await this.#put('ledger', ledger.jobId, ledger.toJSON());
    }

    async loadLedger(jobId) {
      const json = await this.#get('ledger', jobId);
      return json ? ChunkLedger.fromJSON(json, { now: this.now }) : null;
    }

    async deleteLedger(jobId) { await this.#delete('ledger', jobId); }
  }

  const api = {
    VERSION, DB_NAME, DB_VERSION, MAX_CACHE_FILES, MAX_CACHE_BYTES, CACHE_TTL_MS,
    SWITCH_LEAD_SECONDS, EXIT_LEAD_SECONDS, RENDER_LEAD_SECONDS,
    OVERLAP_SECONDS, CHUNK_STATES,
    hash53, platformId, normalizeUrl, normalizeTitle, fingerprint,
    cacheKey, fingerprintMatches, assertAudioOnly, planChunks,
    ChunkLedger, CueStore, normalizeCue, mergeFiniteRanges, exportSRT, exportVTT,
    srtTime, srtFilename, AutoSwitch, pillState, etaBucket, formatLead,
    ExactCache
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (typeof window !== 'undefined') window.LingoExact = api;
  if (typeof self !== 'undefined' && typeof window === 'undefined') self.LingoExact = api;
})();
