// Lingo Exact-caption engine CORE (Builder 1).
//
// Scope: chunk ledger + adaptive chunk plan, IndexedDB caption cache
// (max 100 files, LRU, 90-day expiry), video fingerprinting, canonical
// JSON cue store, live->Exact auto-switch (lead >= 60s, hysteresis exit),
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
  const MAX_CACHE_FILES = 100;
  const MAX_CACHE_BYTES = 50 * 1024 * 1024;
  const CACHE_TTL_MS = 90 * 24 * 60 * 60 * 1000;
  const SWITCH_LEAD_SECONDS = 60; // live -> Exact at >=60s contiguous lead
  const EXIT_LEAD_SECONDS = 8;    // hysteresis: leave Exact only below this
  const RENDER_LEAD_SECONDS = 0.75; // renderer-only early shift, never in SRT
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
  const KEEP_PARAMS = new Set(['v', 'id', 'video', 'episode', 'ep', 'season', 's', 'e']);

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
    return `${u.protocol}//${u.hostname}${path}${kept.length ? `?${kept.join('&')}` : ''}`;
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
    'live-capture'        // tabCapture / same-tab clone floor (no download)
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
  // Cue: {id, start, end, source, translated} — seconds, media time.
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
    return {
      id: String(raw?.id || fallbackId || `cue:${start.toFixed(3)}`),
      start: Math.round(start * 1000) / 1000,
      end: Math.round(end * 1000) / 1000,
      source, translated
    };
  }

  class CueStore {
    constructor(cues = []) {
      this.cues = [];
      this.add(cues);
    }

    get length() { return this.cues.length; }

    // Merge cues in, deduping by id and by (start,translated|source).
    add(rawCues = []) {
      const seen = new Set(this.cues.map((c) => c.id));
      const seenText = new Set(this.cues.map((c) => `${c.start}|${c.translated || c.source}`));
      let added = 0;
      for (const raw of rawCues) {
        const cue = normalizeCue(raw);
        if (!cue) continue;
        const textKey = `${cue.start}|${cue.translated || cue.source}`;
        if (seen.has(cue.id) || seenText.has(textKey)) continue;
        seen.add(cue.id);
        seenText.add(textKey);
        this.cues.push(cue);
        added += 1;
      }
      if (added) this.cues.sort((a, b) => a.start - b.start || a.end - b.end);
      return added;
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
    cueAt(t, { shift = RENDER_LEAD_SECONDS } = {}) {
      const at = num(t) + shift;
      // Binary search: last cue with start <= at.
      let lo = 0;
      let hi = this.cues.length - 1;
      let found = null;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (this.cues[mid].start <= at) { found = this.cues[mid]; lo = mid + 1; }
        else hi = mid - 1;
      }
      if (found && at <= Math.max(found.end, found.start + 1.2)) return found;
      return null;
    }

    nextCueAfter(t) {
      return this.cues.find((c) => c.start > t) || null;
    }

    toJSON() { return { version: VERSION, cues: this.cues.map((c) => ({ ...c })) }; }

    static fromJSON(json) {
      return new CueStore(Array.isArray(json) ? json : (json?.cues || []));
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
      .replace(/^-+|-+$/g, '').slice(0, 80) || 'lingo-captions';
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
        const enough = lead >= this.enterLead || toEnd;
        if (enough && covered && prepAlive && (atCueBoundary || seek)) {
          this.mode = 'exact';
          return { mode: this.mode, changed: true, reason: toEnd && lead < this.enterLead ? 'covered-to-end' : 'lead>=60s' };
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

  /**
   * pillState({phase, lead, etaSeconds, complete})
   * phase: 'idle'|'preparing'|'exact'|'live-only'|'failed'|'cached'
   * -> {visible, text, tone:'exact'|'preparing'|'live'|'error', lead}
   */
  function pillState({ phase = 'idle', lead = 0, etaSeconds = NaN, complete = false } = {}) {
    switch (phase) {
      case 'exact':
        return { visible: true, tone: 'exact', lead,
          text: complete ? 'Exact ✓' : `Exact ✓ ${formatLead(lead)} ahead` };
      case 'cached':
        return { visible: true, tone: 'exact', lead, text: 'Exact ✓ cached' };
      case 'preparing': {
        const eta = etaBucket(etaSeconds);
        return { visible: true, tone: 'preparing', lead,
          text: lead > 0 ? `Exact… ${formatLead(lead)} ahead`
            : `Preparing exact captions${eta ? ` ${eta}` : '…'}` };
      }
      case 'live-only':
        return { visible: true, tone: 'live', lead: 0, text: 'Live captions' };
      case 'failed':
        return { visible: true, tone: 'error', lead: 0, text: 'Exact unavailable · Live' };
      default:
        return { visible: false, tone: 'live', lead: 0, text: '' };
    }
  }

  // ---- IndexedDB cache: max 100 caption files, LRU --------------------------
  // Stores: meta (key -> fingerprint/langs/bytes/lastAccess/expiresAt),
  //         payload (key -> cue JSON), ledger (jobId -> ChunkLedger JSON).
  // Only COMPLETE caption files are cached (partial = ledger checkpoint,
  // never served as a hit). No audio is ever persisted.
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
      this.memory = { meta: new Map(), payload: new Map(), ledger: new Map() };
    }

    #db() {
      if (!this.dbPromise) {
        this.dbPromise = new Promise((resolve, reject) => {
          const req = this.idb.open(DB_NAME, 1);
          req.onupgradeneeded = () => {
            const db = req.result;
            for (const store of ['meta', 'payload', 'ledger']) {
              if (!db.objectStoreNames.contains(store)) db.createObjectStore(store);
            }
          };
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error || new Error('exact_idb_open_failed'));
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

    async #allMeta() {
      if (!this.persistent) return [...this.memory.meta.values()];
      const db = await this.#db();
      return new Promise((resolve, reject) => {
        const req = db.transaction('meta', 'readonly').objectStore('meta').getAll();
        req.onsuccess = () => resolve(req.result || []);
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
      if (meta.expiresAt <= this.now()
          || (fp && !fingerprintMatches(fp, meta.fingerprint))) {
        await this.delete(key);
        return null;
      }
      const payload = await this.#get('payload', key);
      if (!payload) { await this.delete(key); return null; }
      meta.lastAccess = this.now();
      await this.#put('meta', key, meta);
      return { meta, cues: CueStore.fromJSON(payload) };
    }

    /**
     * put(key, {fingerprint, sourceLanguage, targetLanguage, model, cues,
     *           complete}) — refuses incomplete files. Evicts LRU beyond
     * 100 files / 50MB (never the just-written entry).
     */
    async put(key, { fingerprint: fp, sourceLanguage = 'auto',
                     targetLanguage = 'en', model = 'subs', cues, complete = false } = {}) {
      if (!complete) throw new Error('exact_cache_incomplete_refused');
      const store = cues instanceof CueStore ? cues : new CueStore(cues || []);
      const payload = store.toJSON();
      const bytes = JSON.stringify(payload).length;
      const t = this.now();
      const meta = {
        key, fingerprint: fp, sourceLanguage, targetLanguage, model,
        cueCount: store.length, bytes, createdAt: t, lastAccess: t,
        expiresAt: t + this.ttlMs, version: VERSION
      };
      await this.#put('payload', key, payload);
      await this.#put('meta', key, meta);
      await this.#evict(key);
      return meta;
    }

    async #evict(keepKey) {
      const metas = await this.#allMeta();
      const t = this.now();
      let alive = [];
      for (const meta of metas) {
        if (meta.expiresAt <= t && meta.key !== keepKey) await this.delete(meta.key);
        else alive.push(meta);
      }
      alive.sort((a, b) => a.lastAccess - b.lastAccess); // LRU first
      let totalBytes = alive.reduce((sum, m) => sum + (m.bytes || 0), 0);
      while (alive.length > this.maxFiles || totalBytes > this.maxBytes) {
        const victim = alive.find((m) => m.key !== keepKey);
        if (!victim) break;
        await this.delete(victim.key);
        totalBytes -= victim.bytes || 0;
        alive = alive.filter((m) => m !== victim);
      }
    }

    async delete(key) {
      await this.#delete('meta', key);
      await this.#delete('payload', key);
    }

    async list() {
      const metas = await this.#allMeta();
      return metas.sort((a, b) => b.lastAccess - a.lastAccess);
    }

    async stats() {
      const metas = await this.#allMeta();
      return {
        files: metas.length, maxFiles: this.maxFiles,
        bytes: metas.reduce((sum, m) => sum + (m.bytes || 0), 0),
        maxBytes: this.maxBytes, persistent: this.persistent
      };
    }

    async clear() {
      for (const meta of await this.#allMeta()) await this.delete(meta.key);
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
    VERSION, DB_NAME, MAX_CACHE_FILES, MAX_CACHE_BYTES, CACHE_TTL_MS,
    SWITCH_LEAD_SECONDS, EXIT_LEAD_SECONDS, RENDER_LEAD_SECONDS,
    OVERLAP_SECONDS, CHUNK_STATES,
    hash53, platformId, normalizeUrl, normalizeTitle, fingerprint,
    cacheKey, fingerprintMatches, assertAudioOnly, planChunks,
    ChunkLedger, CueStore, normalizeCue, exportSRT, exportVTT,
    srtTime, srtFilename, AutoSwitch, pillState, etaBucket, formatLead,
    ExactCache
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (typeof window !== 'undefined') window.LingoExact = api;
  if (typeof self !== 'undefined' && typeof window === 'undefined') self.LingoExact = api;
})();
