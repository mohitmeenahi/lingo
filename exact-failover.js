// Lingo Exact failover bookkeeping (Builder 4).
//
// Pure, dependency-free helpers shared by the offscreen exact session
// (which runs the ladder) and the session dashboard (which renders it):
//   - the source ladder order + parallel-race arbitration (RaceArbiter),
//   - an attempt log (source + reason code + timestamps, never URLs —
//     signed media URLs must not leak into the dashboard),
//   - transient-failure classification + retry backoff schedule,
//   - plain-language reasons for every known error code.
//
// Classic script like exact-engine.js: window.LingoExactFailover in
// extension pages, module.exports under Node for tests. Load before
// offscreen.js (offscreen.html) and session.js (session.html).
(() => {
  'use strict';

  // Exact-prep source ladder, in priority order (lower = preferred).
  // Cache is a fast local gate checked first; the download/subtitle rungs
  // extraction rung sits after segment-template, and the realtime-bound
  // MSE capture and low-latency PCM rolling fallbacks run only if the
  // race produces no winner. A rung that does not apply is logged as skipped
  // (with its reason) instead of silently vanishing, so the dashboard
  // shows the whole ladder.
  // Priority per docs-20-methods.md (#1 cache, #2 YouTube, #3 native
  // subtitle file + textTracks cue harvest, #4 HLS subtitle rendition,
  // #6 provider adapters, #7 HLS audio, #8 DASH audio, #11 sniffed
  // pure-audio file, #12 direct audio track, #14 segment-template
  // inference, muxed HLS/DASH audio extraction (lowest variant, video
  // discarded per segment in-module; gated until pure audio rungs settle
  // or 2s elapses), #15 MSE appendBuffer capture, #17 tabCapture PCM rolling).
  // #9 player-internals / #10 manifest-clone have no rung of their
  // own: player-internals candidates race under their
  // kind with origin 'player'. MSE capture is realtime-bound, so it
  // buffers speculatively during the race and only transcribes as a
  // post-race fallback (before PCM rolling) — committing it in the race
  // would cancel download-ahead rungs that produce the whole file.
  const LADDER = Object.freeze([
    'cache',                 // #1 saved exact caption file (IndexedDB)
    'youtube-timedtext',     // #2 YouTube subtitle track, zero download
    'youtube-audio',         // #2b YouTube adaptive audio-only stream (fallback when captions fail/missing)
    'subtitle-track',        // #3 sniffed/player .vtt/.srt/.ttml/.ass file
    'cue-track',             // #3 textTracks cue harvest (already loaded)
    'hls-subtitle-rendition', // #4 HLS SUBTITLES rendition (segmented VTT)
    'dash-text-rendition',   // #5 DASH text AdaptationSet (TTML/wvtt/stpp)
    'provider',              // #6 JW/Vimeo/Cloudflare/Brightcove/Mux/Bunny/Wistia/Dailymotion
    'embed-extractor',       // #7 Cross-origin embed HTML + packed JS/OK/VK/Streamtape unpacker
    'external-subtitles',    // #8 Zero-download matched external subtitles (explicit IMDb id)
    'hls-audio-rendition',   // #9 .m3u8, audio rendition only
    'dash-audio-rendition',  // #8 .mpd, audio AdaptationSet only
    'audio-file',            // #11 sniffed pure-audio file
    'direct-audio-track',    // #12 direct MP4/WebM, audio track only
    'segment-template',      // #14 inferred segment-URL template, audio only
    'hls-muxed-audio',       // lowest muxed HLS variant, video discarded
    'dash-muxed-audio',      // lowest muxed DASH representation, video discarded
    'native-ytdlp',          // #18 optional user-installed native yt-dlp helper
    'mse-capture',           // #15 MSE appendBuffer audio (post-race)
    'pcm-rolling'            // #17 tabCapture PCM at playhead
  ]);
  const PRIORITY = Object.freeze(Object.fromEntries(
    LADDER.map((source, index) => [source, index])));
  // How long a lower-priority rung that is ready first (first usable
  // cues) waits for this rung before winning anyway. Subtitle rungs are
  // free and usually better timed than Whisper, so they earn a longer
  // grace; audio rungs differ mainly in download cost, so theirs is
  // short. The waiting rung keeps working speculatively meanwhile, so
  // grace costs no progress — only delays cancelling the losers.
  const GRACE_MS = Object.freeze({
    'cache': 0, 'youtube-timedtext': 5000, 'youtube-audio': 1500, 'subtitle-track': 3000,
    'cue-track': 2500, 'hls-subtitle-rendition': 3000,
    'dash-text-rendition': 3000, 'provider': 2500,
    'embed-extractor': 2500, 'external-subtitles': 2000,
    'hls-audio-rendition': 1500, 'dash-audio-rendition': 1500,
    'audio-file': 1000, 'direct-audio-track': 1000,
    'segment-template': 0, 'hls-muxed-audio': 0, 'dash-muxed-audio': 0, 'native-ytdlp': 0,
    'mse-capture': 0, 'pcm-rolling': 0
  });

  const SOURCE_LABELS = Object.freeze({
    'cache': 'Saved file (cache)',
    'youtube-timedtext': 'YouTube subtitle track',
    'youtube-audio': 'YouTube audio stream (audio-only)',
    'subtitle-track': 'Subtitle track file',
    'cue-track': 'Player subtitle cues (loaded)',
    'hls-subtitle-rendition': 'HLS subtitle rendition',
    'dash-text-rendition': 'DASH subtitle rendition',
    'provider': 'Provider adapter (JW/Vimeo/Cloudflare/Brightcove/Mux/Bunny/Wistia/Dailymotion)',
    'embed-extractor': 'Embed page & packed-script extractor',
    'external-subtitles': 'External subtitle DB (matched by IMDb ID)',
    'hls-audio-rendition': 'HLS audio only',
    'dash-audio-rendition': 'DASH audio only',
    'audio-file': 'Sniffed audio file',
    'direct-audio-track': 'Direct audio track only',
    'segment-template': 'Segment-template audio only',
    'hls-muxed-audio': 'HLS muxed audio extraction (video discarded)',
    'dash-muxed-audio': 'DASH muxed audio extraction (video discarded)',
    'native-ytdlp': 'Local yt-dlp helper (optional companion)',
    'mse-capture': 'MSE captured audio (rolling)',
    'pcm-rolling': 'Captured tab audio (rolling, low-latency)'
  });

  const MAX_ATTEMPTS = 160; // 20 rungs x candidates + retries

  // ---- reason codes -------------------------------------------------------
  // Error messages from the source builders can embed signed URLs
  // (e.g. "Playlist fetch 503: https://…?token=…"). Only a bare
  // snake_case code is ever recorded/shown; anything else collapses to a
  // generic code. HTTP status is kept separately (it is not sensitive).
  function reasonCode(error) {
    if (!error) return 'exact_failed';
    if (error.name === 'AbortError') return 'aborted';
    const code = String(error.code || '');
    if (/^[a-z][a-z0-9_]*(:[a-z0-9_-]+)?$/.test(code)) return code;
    const message = String(error.message || '');
    if (/^[a-z][a-z0-9_]*(:[a-z0-9_-]+)?$/.test(message)) return message;
    if (error.name === 'TypeError' && /fetch|network/i.test(message)) {
      return 'network_fetch_failed';
    }
    return 'exact_failed';
  }

  function reasonStatus(error) {
    const status = Number(error?.status);
    return Number.isInteger(status) && status >= 100 && status <= 599 ? status : 0;
  }

  // ---- transient classification + backoff ---------------------------------
  // Transient = worth retrying the SAME source unchanged after a pause:
  // network drops, timeouts, and 408/425/429/5xx responses. Everything
  // else (DRM, muxed-only, no captions, auth, unsupported codec, quota
  // shape errors, missing keys…) fails over to the next rung immediately —
  // retrying it unchanged would only delay the fallback.
  const TRANSIENT_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);
  const TRANSIENT_CODE = /(^|_)(timeout|timed_out|connection_failed|fetch_failed|fetch_unavailable|network_failed)$/;
  const TRANSIENT_EXACT = new Set([
    'network_fetch_failed', 'media_fetch_failed', 'request_timeout',
    'youtube_fetch_timeout', 'youtube_fetch_unavailable',
    'groq_timeout', 'groq_connection_failed'
  ]);
  const NEVER_TRANSIENT = new Set([
    'aborted', 'youtube_aborted', 'race_lost', 'exact_no_source', 'exact_no_cues',
    'exact_groq_unavailable', 'exact_engine_missing', 'cache_miss',
    'not_youtube', 'no_hls_source', 'no_dash_source', 'no_direct_source',
    'pcm_not_present', 'exact_pcm_silent',
    'exact_pcm_transcribe_failed', 'exact_pcm_failed',
    'permission_revoked', 'groq_permission_missing', 'hls_opus_decoder_unavailable',
    'subtitle_coverage_mismatch', 'subtitle_thumbnail_track',
    'no_cue_track', 'cue_track_partial',
    'no_hls_subtitle_rendition', 'hls_subtitle_empty',
    'no_dash_text', 'dash_text_empty', 'dash_text_drm_protected',
    'dash_text_live_mpd', 'no_dash_text_source',
    'mux_playback_id_not_found', 'bunny_video_not_found',
    'bunny_cdn_host_unknown', 'bunny_library_id_unknown',
    'no_provider_ref', 'provider_no_candidates',
    'provider_candidates_duplicate', 'brightcove_policy_key_missing',
    'no_segment_observations', 'no_segment_template',
    'video_segment_template', 'mse_not_captured', 'mse_no_segments',
    'mse_no_chunk', 'mse_muxed_or_encrypted',
    'no_muxed_variant', 'muxed_unknown_container',
    'muxed_fmp4_no_init', 'muxed_fmp4_no_audio', 'muxed_fmp4_encrypted',
    'muxed_fmp4_unsupported', 'hls_muxed_needs_transmux',
    'native_not_configured', 'native_host_missing', 'native_unavailable',
    'native_no_audio', 'native_failed',
    'fragmented_mp4_no_audio', 'fragmented_mp4_encrypted',
    'fragmented_mp4_unsupported', 'exact_chunk_split_failed',
    'no_embed_url', 'embed_no_candidates', 'no_external_imdb_id',
    'external_subtitles_empty', 'external_subtitles_mismatch',
    'youtube_no_audio_streams', 'youtube_audio_failed',
    'live_playlist', 'live_mpd', 'bad_mpd_xml', 'not_mpd', 'not_hls',
    'empty_playlist', 'empty_mpd', 'drm_protected', 'drm_keyformat',
    'unsupported_encryption', 'decrypt_failed', 'ts_scrambled',
    'unsupported_ts_audio_codec', 'hls_needs_transmux', 'dash_needs_transmux',
    'muxed_webm', 'fragmented_mp4', 'range_unsupported',
    'flv_no_audio', 'flv_unsupported_audio', 'flv_no_audio_frames', 'flv_truncated',
    'segment_probe_invalid', 'segment_too_large', 'segments_too_large',
    'unknown_segment_container', 'wistia_media_not_found', 'dailymotion_video_not_found',
    'hls_subtitle_too_large', 'dash_text_too_large',
    'groq_auth_failed', 'groq_access_forbidden', 'groq_file_too_large', 'groq_quota_exceeded'
  ]);

  function isQuota(code, status) {
    return status === 429 || /quota_exceeded$/.test(code) || code === 'quota';
  }

  function isTransient(errorOrCode, status = 0) {
    const code = typeof errorOrCode === 'string' ? errorOrCode : reasonCode(errorOrCode);
    const httpStatus = status || (typeof errorOrCode === 'string' ? 0 : reasonStatus(errorOrCode));
    if (NEVER_TRANSIENT.has(code)) return false;
    if (TRANSIENT_STATUSES.has(httpStatus)) return true;
    // http_503 / gemini_translation_500 style codes carry the status inline.
    const inline = code.match(/_(\d{3})$/);
    if (inline && TRANSIENT_STATUSES.has(Number(inline[1]))) return true;
    if (isQuota(code, httpStatus)) return true;
    return TRANSIENT_EXACT.has(code) || TRANSIENT_CODE.test(code);
  }

  // Backoff before retry number `retryIndex` (0 = first retry), or null
  // when no further retry is allowed. Network/5xx: 1s then 3s (3 tries
  // total). Quota/429: one retry after 6s — hammering a rate limit, or
  // waiting out a daily quota, helps nobody; fail over after that.
  // Callers add jitter and must make the wait abortable.
  function retryDelayMs(errorOrCode, retryIndex, status = 0) {
    const code = typeof errorOrCode === 'string' ? errorOrCode : reasonCode(errorOrCode);
    const httpStatus = status || (typeof errorOrCode === 'string' ? 0 : reasonStatus(errorOrCode));
    if (!isTransient(code, httpStatus)) return null;
    if (isQuota(code, httpStatus)) return retryIndex === 0 ? 6000 : null;
    return [1000, 3000][retryIndex] ?? null;
  }

  // ---- attempt log ----------------------------------------------------------
  // One entry per try. Entry shape (dashboard contract):
  //   {seq, source, origin, try, priority, status, reason, httpStatus,
  //    startedAt, endedAt, nextRetryAt}
  // status: running | retrying | succeeded | failed | miss | skipped |
  //         fallback | aborted | cancelled (race loser, aborted by winner)
  // Several entries may be running at once: the rungs race in parallel.
  // origin: '' | 'media' (the element's own src) | 'sniffed' (resource
  //         timing) — distinguishes HLS/direct candidates without URLs.
  function sanitizeDiagUrl(raw) {
    if (!raw || typeof raw !== 'string') return '';
    let trimmed = raw.trim();
    if (!trimmed) return '';
    if (trimmed.startsWith('//')) trimmed = `https:${trimmed}`;
    try {
      const u = new URL(trimmed);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return u.protocol;
      const safePath = u.pathname.split('/').map((seg) => {
        if (!seg) return seg;
        const extMatch = seg.match(/(\.[a-z0-9]{1,6})$/i);
        const core = extMatch ? seg.slice(0, -extMatch[1].length) : seg;
        const suffix = extMatch ? extMatch[1] : '';
        if (/^(?:token|sig|signature|auth|jwt|hdnea|hdnts|expires?|policy|key-pair-id|hmac|hash)=/i.test(core)) {
          return `<tok>${suffix}`;
        }
        if (/^[A-Za-z0-9_~=-]{32,}$/.test(core)
            || (/^[0-9a-f]{20,}$/i.test(core))
            || (/^[A-Za-z0-9_~=-]{20,}$/.test(core) && /\d/.test(core) && /[A-Z]/.test(core) && /[a-z]/.test(core))) {
          return `<tok>${suffix}`;
        }
        if (seg.length > 36) return seg.slice(0, 32) + '...';
        return seg;
      }).join('/');
      const out = `${u.origin}${safePath}`;
      return out.length > 140 ? `${out.slice(0, 137)}...` : out;
    } catch {
      return trimmed.split(/[?#]/)[0].slice(0, 100);
    }
  }

  function sanitizeDiag(value, depth = 0) {
    if (value == null || depth > 2) return null;
    if (typeof value === 'boolean') return value;
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (/^(?:https?:)?\/\/[^\s"'<>]+$/i.test(trimmed)) return sanitizeDiagUrl(trimmed);
      const redacted = value
        .replace(/https?:\/\/[^\s"'<>]+/gi, (m) => sanitizeDiagUrl(m))
        .replace(/(^|[\s"'(=])(\/\/[a-z0-9.-]+\.[a-z]{2,}\/[^\s"'<>]+)/gi, (_, pre, m) => `${pre}${sanitizeDiagUrl(m)}`);
      return redacted.slice(0, 200);
    }
    if (Array.isArray(value)) {
      return value.slice(0, 8).map((v) => sanitizeDiag(v, depth + 1)).filter((v) => v !== null);
    }
    if (typeof value === 'object') {
      const out = {};
      let count = 0;
      for (const [k, v] of Object.entries(value)) {
        if (count >= 16) break;
        const clean = sanitizeDiag(v, depth + 1);
        if (clean !== null && clean !== '') {
          out[String(k).slice(0, 40)] = clean;
          count++;
        }
      }
      return Object.keys(out).length ? out : null;
    }
    return null;
  }

  class AttemptLog {
    constructor({now = () => Date.now(), max = MAX_ATTEMPTS} = {}) {
      this.now = now;
      this.max = max;
      this.entries = [];
      this.seq = 0;
    }

    #push(entry) {
      this.entries.push(entry);
      if (this.entries.length > this.max) {
        // Keep the newest entries; a still-running entry is always newest.
        this.entries.splice(0, this.entries.length - this.max);
      }
      return entry;
    }

    begin({source, origin = '', tryNumber = 1, priority = null, diag = null} = {}) {
      return this.#push({
        seq: ++this.seq, source, origin, try: tryNumber,
        priority: priority ?? (PRIORITY[source] ?? null),
        status: 'running', reason: '', httpStatus: 0,
        startedAt: this.now(), endedAt: null, nextRetryAt: null,
        diag: sanitizeDiag(diag)
      });
    }

    // Instantaneous outcome with no work performed (skip / cache miss /
    // clone fallback engaged).
    note({source, origin = '', status, reason = '', httpStatus = 0,
      priority = null, diag = null} = {}) {
      const at = this.now();
      return this.#push({
        seq: ++this.seq, source, origin, try: 1,
        priority: priority ?? (PRIORITY[source] ?? null),
        status, reason: reason ? reasonCode({ code: reason, message: reason }) : '', httpStatus,
        startedAt: at, endedAt: at, nextRetryAt: null,
        diag: sanitizeDiag(diag)
      });
    }

    // Attach sanitized diagnostic progress (stage, codecs, segment format, etc.)
    // to a running entry without changing its terminal state.
    update(entry, {diag = null, httpStatus = 0, reason = ''} = {}) {
      if (!entry) return entry;
      if (httpStatus) entry.httpStatus = httpStatus;
      if (reason && !entry.endedAt) {
        entry.reason = reasonCode({ code: reason, message: reason });
      }
      const clean = sanitizeDiag(diag);
      if (clean && typeof clean === 'object' && !Array.isArray(clean)) {
        entry.diag = {...(entry.diag || {}), ...clean};
      }
      return entry;
    }

    // Mark a running entry as waiting to retry (dashboard shows the
    // countdown); endedAt stays null until the try truly resolves.
    retrying(entry, {reason = '', httpStatus = 0, delayMs = 0, diag = null} = {}) {
      if (!entry) return entry;
      entry.status = 'retrying';
      entry.reason = reason;
      entry.httpStatus = httpStatus;
      entry.nextRetryAt = this.now() + Math.max(0, delayMs);
      if (diag) this.update(entry, {diag});
      return entry;
    }

    finish(entry, status, {reason = '', httpStatus = 0, diag = null} = {}) {
      if (!entry) return entry;
      entry.status = status;
      entry.reason = reason;
      entry.httpStatus = httpStatus;
      entry.endedAt = this.now();
      entry.nextRetryAt = null;
      if (diag) this.update(entry, {diag});
      return entry;
    }

    toJSON() {
      return this.entries.map((entry) => ({
        ...entry,
        diag: entry.diag ? {...entry.diag} : null
      }));
    }
  }


  // ---- parallel race arbitration ------------------------------------------
  // All download/subtitle rungs start simultaneously; each signals
  // requestWin() at its commit point (first usable cues buffered). The
  // highest-priority ready rung wins — immediately if no higher-priority
  // rung is still alive, otherwise after the grace those rungs earn
  // (GRACE_MS), so a free subtitle track finishing moments after a
  // Whisper primer still beats it, but a hung higher rung never blocks
  // exact captions. Declaring a winner cancels every other rung via
  // onCancel (the caller aborts its AbortController); onWinner fires
  // first so the caller can adopt/publish the winner's buffered cues
  // before the losers are torn down. Queued entries (extra candidates
  // of a kind, started only if the active one fails) count as alive for
  // grace purposes, so a replacement candidate is not raced out before
  // it even starts. Pure/stateful only — timers injectable for tests.
  class RaceArbiter {
    constructor({now = () => Date.now(),
      setTimeout: schedule = (fn, ms) => setTimeout(fn, ms),
      clearTimeout: unschedule = (id) => clearTimeout(id),
      onWinner = () => {}, onCancel = () => {}} = {}) {
      this.now = now;
      this.schedule = schedule;
      this.unschedule = unschedule;
      this.onWinner = onWinner;
      this.onCancel = onCancel;
      this.entries = new Map();
      this.winnerId = null;
      this.timer = null;
    }

    add(id, {priority = 0, graceMs = 0} = {}) {
      this.entries.set(id, {
        id, priority, graceMs, state: 'queued',
        readyAt: null, expiry: null, resolve: null, promise: null
      });
      if (!this.winnerId) this.#evaluate();
      return this;
    }

    activate(id) {
      const entry = this.entries.get(id);
      if (entry && entry.state === 'queued' && !this.winnerId) {
        entry.state = 'pending';
        this.#evaluate();
      }
    }

    // Commit point reached. Resolves true for the winner, false for a
    // cancelled loser. Idempotent while ready/winner.
    requestWin(id) {
      const entry = this.entries.get(id);
      if (!entry) return Promise.resolve(false);
      if (this.winnerId) return Promise.resolve(this.winnerId === id);
      if (entry.state === 'ready' && entry.promise) return entry.promise;
      if (entry.state === 'failed' || entry.state === 'cancelled') {
        return Promise.resolve(false);
      }
      entry.state = 'ready';
      entry.readyAt = this.now();
      const owed = Math.max(0, ...[...this.entries.values()]
        .filter((other) => other.priority < entry.priority
          && (other.state === 'pending' || other.state === 'queued'))
        .map((other) => other.graceMs));
      entry.expiry = entry.readyAt + owed;
      entry.promise = new Promise((resolve) => { entry.resolve = resolve; });
      const promise = entry.promise; // #declare nulls entry.promise
      this.#evaluate();
      return promise;
    }

    // Ready rung hit a transient failure and will retry: it is alive
    // again, not ready, so held lower rungs re-evaluate against it.
    withdraw(id) {
      const entry = this.entries.get(id);
      if (!entry || entry.state !== 'ready' || this.winnerId) return;
      entry.state = 'pending';
      entry.readyAt = null;
      entry.expiry = null;
      entry.resolve?.(false);
      entry.resolve = null;
      entry.promise = null;
      this.#evaluate();
    }

    // Rung exhausted (skip/failure) before winning.
    fail(id) {
      const entry = this.entries.get(id);
      if (!entry || this.winnerId === id) return;
      if (entry.state === 'ready') entry.resolve?.(false);
      if (entry.state !== 'cancelled') entry.state = 'failed';
      entry.resolve = null;
      entry.promise = null;
      this.#evaluate();
    }

    // Session stopped: resolve every held request as lost. The caller
    // aborts the rung controllers itself (linked to the session signal).
    cancelAll() {
      if (this.timer !== null) { this.unschedule(this.timer); this.timer = null; }
      for (const entry of this.entries.values()) {
        if (entry.state === 'ready') entry.resolve?.(false);
        if (entry.state !== 'winner' && entry.state !== 'failed') {
          entry.state = 'cancelled';
        }
        entry.resolve = null;
        entry.promise = null;
      }
    }

    snapshot() {
      const byState = (states) => [...this.entries.values()]
        .filter((entry) => states.includes(entry.state))
        .sort((a, b) => a.priority - b.priority)
        .map((entry) => entry.id);
      return {
        winner: this.winnerId,
        running: byState(['pending', 'ready']),
        ready: byState(['ready']),
        queued: byState(['queued'])
      };
    }

    #evaluate() {
      if (this.winnerId) return;
      if (this.timer !== null) { this.unschedule(this.timer); this.timer = null; }
      const ready = [...this.entries.values()]
        .filter((entry) => entry.state === 'ready')
        .sort((a, b) => a.priority - b.priority);
      if (!ready.length) return;
      const top = ready[0];
      const aliveHigher = [...this.entries.values()].filter((other) =>
        other.priority < top.priority
        && (other.state === 'pending' || other.state === 'queued'));
      const owed = aliveHigher.length
        ? Math.max(0, ...aliveHigher.map((other) => other.graceMs))
        : 0;
      const effectiveExpiry = top.readyAt + owed;
      top.expiry = effectiveExpiry;
      if (!aliveHigher.length || this.now() >= effectiveExpiry) {
        this.#declare(top);
        return;
      }
      this.timer = this.schedule(() => {
        this.timer = null;
        this.#evaluate();
      }, Math.max(0, effectiveExpiry - this.now()));
    }

    #declare(winner) {
      this.winnerId = winner.id;
      winner.state = 'winner';
      if (this.timer !== null) { this.unschedule(this.timer); this.timer = null; }
      this.onWinner(winner.id);
      winner.resolve?.(true);
      winner.resolve = null;
      winner.promise = null;
      for (const entry of this.entries.values()) {
        if (entry === winner) continue;
        if (entry.state === 'pending' || entry.state === 'ready'
          || entry.state === 'queued') {
          const wasReady = entry.state === 'ready';
          entry.state = 'cancelled';
          if (wasReady) entry.resolve?.(false);
          entry.resolve = null;
          entry.promise = null;
          this.onCancel(entry.id);
        }
      }
    }
  }

  // ---- plain-language reasons ----------------------------------------------
  const PLAIN_REASONS = Object.freeze({
    cache_miss: 'No saved caption file for this video yet.',
    cache_hit: 'Loaded the saved exact caption file — no regeneration needed.',
    exact_cache_unavailable: 'The saved-caption store could not be read.',
    not_youtube: 'Not a YouTube video, so there is no YouTube subtitle track to use.',
    no_hls_source: 'No HLS (.m3u8) stream was found on this page.',
    no_dash_source: 'No DASH (.mpd) stream was found on this page.',
    no_direct_source: 'No direct media file was found on this page.',
    pcm_not_present: 'No captured-audio rolling recorder is running for this video.',
    exact_pcm_silent: 'The captured tab audio was silent, so there was nothing to record for exact captions (muted video or possible DRM).',
    exact_pcm_transcribe_failed: 'Captured tab audio could not be transcribed.',
    exact_pcm_disposed: 'Captured-audio recording stopped.',
    exact_pcm_failed: 'Captured tab audio could not be turned into exact captions.',
    permission_revoked: 'Site access was revoked for this domain — allow access in extension settings or check Brave Shields.',
    groq_permission_missing: 'Speech recognition host permission is restricted in browser settings.',
    hls_opus_decoder_unavailable: 'Opus audio decoder is unavailable for this stream.',
    exact_no_source: 'No usable caption or audio-only source was found for this video.',
    exact_no_cues: 'The source produced no captions (silent or empty audio).',
    exact_engine_missing: 'The exact-caption engine did not load.',
    exact_failed: 'Exact preparation failed for an unknown reason.',
    exact_groq_unavailable: 'Speech recognition is not set up (Groq key/consent missing), so audio sources cannot be transcribed.',
    groq_key_missing: 'No Groq API key is configured.',
    groq_auth_failed: 'Groq rejected the API key.',
    groq_access_forbidden: 'Groq refused access for this key or region.',
    groq_quota_exceeded: 'Groq rate limit / quota reached.',
    groq_timeout: 'Groq transcription timed out.',
    groq_connection_failed: 'Could not reach Groq (network error).',
    groq_transcription_failed: 'Groq could not transcribe this audio chunk.',
    groq_file_too_large: 'An audio chunk was too large to transcribe.',
    api_key_missing: 'No Gemini API key is configured for translation.',
    gemini_translation_failed: 'Translation failed; captions would be untranslated.',
    gemini_translation_timeout: 'Translation timed out.',
    gemini_translation_invalid: 'Translation returned an unusable result.',
    youtube_no_caption_tracks: 'This YouTube video has no caption tracks.',
    youtube_timedtext_empty: 'The YouTube caption track was empty.',
    youtube_timedtext_invalid_json3: 'The YouTube caption track could not be parsed.',
    youtube_discovery_failed: 'Could not discover this video’s caption tracks.',
    youtube_watch_no_player_response: 'YouTube did not return player data for this video.',
    youtube_video_id_not_found: 'Could not identify the YouTube video.',
    youtube_no_audio_streams: 'YouTube returned no standalone audio-only stream.',
    youtube_audio_failed: 'Could not download the YouTube audio stream.',
    youtube_fetch_timeout: 'Fetching YouTube captions timed out.',
    youtube_fetch_unavailable: 'YouTube captions could not be fetched (network error).',
    drm_protected: 'This stream is DRM-protected; only native subtitles could be used.',
    exact_drm_audio_refused: 'DRM-protected audio cannot be downloaded for exact captions.',
    drm_keyformat: 'This stream uses DRM key protection.',
    decrypt_failed: 'The encrypted audio segments could not be decrypted.',
    unsupported_encryption: 'This stream uses encryption Lingo cannot handle.',
    hls_needs_transmux: 'HLS audio is in a container that needs conversion before transcription (not supported yet).',
    dash_needs_transmux: 'DASH audio is in a container that needs conversion before transcription (not supported yet).',
    not_mpd: 'The stream URL is not a DASH (.mpd) manifest.',
    bad_mpd_xml: 'The DASH manifest could not be parsed.',
    mpd_http: 'The DASH manifest could not be fetched.',
    init_http: 'A DASH audio init segment could not be fetched.',
    no_audio_adaptation_set: 'This DASH stream has no separate audio track; Lingo never downloads video, so it cannot be used.',
    live_mpd: 'This is a live DASH stream, so exact captions cannot be prepared ahead.',
    missing_init_segment: 'This DASH audio has no initialization segment, so it cannot be transcribed.',
    missing_segment_duration: 'This DASH manifest does not describe its audio segment timing.',
    missing_period_duration: 'This DASH manifest does not state the audio duration.',
    unsupported_segment_addressing: 'This DASH manifest uses segment addressing Lingo cannot handle.',
    unsupported_template_variable: 'This DASH manifest uses a segment URL template Lingo cannot handle.',
    bad_segment_timeline: 'This DASH manifest has a broken segment timeline.',
    too_many_segments: 'This DASH stream has too many audio segments to prepare.',
    no_segments: 'The DASH manifest contained no audio segments.',
    empty_mpd: 'The DASH manifest was empty.',
    video_track_present: 'That source contains a video track where audio-only was expected.',
    manifest_refresh_mismatch: 'The refreshed DASH manifest did not match the original stream.',
    exact_chunk_too_large: 'An audio chunk was too large to transcribe.',
    empty_playlist: 'The HLS playlist contained no audio segments.',
    not_hls: 'The stream URL is not an HLS playlist.',
    playlist_http: 'The HLS playlist could not be fetched.',
    segment_http: 'An audio segment could not be fetched.',
    key_http: 'The HLS decryption key could not be fetched.',
    muxed_only: 'No separate HLS audio rendition; the muxed-extraction rung handles this after pure-audio sources.',
    no_muxed_variant: 'This HLS stream has no muxed audio+video variant to extract audio from.',
    muxed_unknown_container: 'Muxed HLS segments are in an unknown container, so audio cannot be extracted safely.',
    muxed_fmp4_no_init: 'Muxed fMP4 has no init segment, so the audio track cannot be identified.',
    muxed_fmp4_no_audio: 'Muxed fMP4 contains no audio track or samples to extract.',
    muxed_fmp4_encrypted: 'The muxed fMP4 audio track is encrypted; only native subtitles could be used.',
    muxed_fmp4_unsupported: 'Muxed fMP4 layout is not supported for safe audio extraction.',
    hls_muxed_needs_transmux: 'Extracted muxed HLS audio is in a container that needs conversion before transcription (not supported yet).',
    muxed_webm: 'This WebM muxes audio and video together; Lingo never downloads video, so it cannot be used.',
    no_audio_track: 'This file has no audio track.',
    unsupported_container: 'This media container is not supported for audio-only extraction.',
    unsupported_audio_codec: 'This audio codec is not supported for transcription.',
    invalid_mp4: 'The MP4 file could not be parsed.',
    invalid_webm: 'The WebM file could not be parsed.',
    mp4_moov_not_found: 'The MP4 index (moov box) was not found.',
    webm_tracks_not_found: 'No tracks were found in the WebM file.',
    range_unsupported: 'The server does not support partial (range) downloads.',
    media_fetch_failed: 'The media file could not be fetched (network error).',
    network_fetch_failed: 'Network error while fetching the source.',
    request_timeout: 'The request timed out.',
    url_missing: 'The source URL was missing.',
    no_fetch: 'Fetching is unavailable in this context.',
    race_lost: 'Another source won the parallel race, so this one was cancelled to save quota.',
    no_subtitle_source: 'No sniffed subtitle track (.vtt/.srt) was found on this page.',
    no_audio_source: 'No sniffed pure-audio file was found on this page.',
    subtitle_fetch_failed: 'The sniffed subtitle track could not be fetched.',
    subtitle_empty: 'The sniffed subtitle track contained no cues.',
    subtitle_too_large: 'The sniffed subtitle track was too large to use.',
    subtitle_coverage_mismatch: 'The sniffed subtitle track ends far before the video does (ad/preview track?).',
    subtitle_thumbnail_track: 'This track holds timeline preview thumbnails (storyboard sprites), not spoken dialogue — falling back to audio extraction.',
    audio_fetch_failed: 'The sniffed audio file could not be fetched.',
    no_cue_track: 'The player has no loaded subtitle cues to harvest.',
    cue_track_empty: 'The loaded subtitle track contained no cues.',
    cue_track_partial: 'The loaded subtitle cues end far before the video does (partial track).',
    no_hls_subtitle_rendition: 'This HLS stream has no subtitle rendition.',
    hls_subtitle_empty: 'The HLS subtitle rendition contained no cues.',
    hls_subtitle_too_large: 'The HLS subtitle rendition was too large to use.',
    no_provider_ref: 'No JW/Vimeo/Cloudflare/Brightcove/Mux/Bunny reference was found on this page.',
    no_dash_text_source: 'No DASH (.mpd) stream was found on this page.',
    no_dash_text: 'This DASH stream has no subtitle (text) track.',
    dash_text_empty: 'The DASH subtitle track contained no cues.',
    dash_text_drm_protected: 'The DASH subtitle track is DRM-protected.',
    dash_text_live_mpd: 'This is a live DASH stream, so exact captions cannot be prepared ahead.',
    dash_text_too_large: 'The DASH subtitle track was too large to use.',
    mux_playback_id_not_found: 'Mux did not return this video.',
    bunny_video_not_found: 'Bunny Stream did not return this video.',
    bunny_cdn_host_unknown: 'Bunny Stream CDN host could not be discovered from the embed.',
    bunny_library_id_unknown: 'Bunny Stream library ID was not found on this page.',
    signed_url_refresh_failed: 'The signed media URL expired and a fresh one could not be found.',
    provider_no_candidates: 'The provider returned no usable caption or audio-only source.',
    provider_candidates_duplicate: 'The provider only returned sources already racing.',
    brightcove_policy_key_missing: 'Brightcove needs a policy key, which this page did not expose.',
    jw_media_id_not_found: 'JW Player did not return this media.',
    vimeo_video_id_not_found: 'Vimeo did not return this video.',
    cloudflare_video_not_found: 'Cloudflare Stream did not return this video.',
    brightcove_video_not_found: 'Brightcove did not return this video.',
    no_segment_observations: 'Too few media segments were observed to infer a segment template.',
    no_segment_template: 'Observed segment URLs share no numeric template (per-segment tokens or hash names).',
    segment_templates_failed: 'Every inferred segment template failed validation or download.',
    video_segment_template: 'The inferred segment template is video, not audio.',
    segment_gap: 'A segment inside the discovered range is missing, so timing cannot be trusted.',
    segment_coverage_mismatch: 'Discovered segments do not cover the video duration.',
    segment_duration_unknown: 'Segment timing could not be determined, so captions would misalign.',
    segment_discovery_unbounded: 'The segment range looks live/unbounded; download-ahead is impossible.',
    segment_init_missing: 'Audio segments have no initialization fragment, so they cannot be transcribed.',
    segment_needs_transmux: 'Segment audio is in a container that needs conversion before transcription (not supported yet).',
    mse_not_captured: 'No MSE audio capture is running for this video.',
    mse_no_segments: 'The player appended no clear audio segments to capture (possible DRM or non-MSE playback).',
    mse_muxed_or_encrypted: 'MSE appended muxed or encrypted segments without a separate clear audio stream.',
    mse_no_chunk: 'Captured MSE audio never formed a transcribable chunk.',
    mse_needs_transmux: 'Captured MSE audio codec is not supported for transcription.',
    native_not_configured: 'Optional local yt-dlp companion is disabled or permission was not granted.',
    native_host_missing: 'Local yt-dlp companion host is not installed on this computer.',
    native_unavailable: 'Local yt-dlp companion could not be reached.',
    native_no_audio: 'Local yt-dlp companion found no standalone audio stream.',
    native_failed: 'Local yt-dlp companion could not extract audio for this URL.',
    native_timeout: 'Local yt-dlp companion timed out before returning audio.',
    fragmented_mp4_no_audio: 'This fragmented MP4 file has no clear audio track.',
    fragmented_mp4_encrypted: 'This fragmented MP4 audio track is encrypted.',
    fragmented_mp4_unsupported: 'This fragmented MP4 audio codec cannot be extracted cleanly yet.',
    exact_chunk_split_failed: 'Audio chunk exceeded the transcription upload limit and could not be split.',
    no_embed_url: 'This page uses a direct player (no third-party iframe embed to unpack).',
    embed_no_candidates: 'The embed page did not expose an unpackable audio or subtitle URL.',
    no_external_imdb_id: 'No verified IMDb ID was found on this page for external subtitle matching.',
    external_subtitles_empty: 'No matching subtitles were found in the external subtitle database.',
    external_subtitles_mismatch: 'External subtitle timing did not match this video’s duration.',
    flv_no_audio: 'The FLV stream contains no audio track.',
    flv_unsupported_audio: 'The FLV stream uses an unsupported audio codec.',
    flv_no_audio_frames: 'The FLV stream produced no decodable audio frames.',
    flv_truncated: 'The FLV stream ended unexpectedly.',
    segment_probe_invalid: 'The probed segment was not a valid audio container.',
    segment_too_large: 'An audio segment exceeded the maximum supported size.',
    segments_too_large: 'Total downloaded segment bytes exceeded the safety limit.',
    unknown_segment_container: 'The segment container format could not be identified.',
    wistia_media_not_found: 'Wistia did not return this media.',
    dailymotion_video_not_found: 'Dailymotion did not return this video.',
    hls_subtitle_too_large: 'The HLS subtitle track exceeded the maximum size limit.',
    dash_text_too_large: 'The DASH subtitle track exceeded the maximum size limit.',
    aborted: 'Preparation was stopped.',
    youtube_aborted: 'Preparation was stopped.'
  });

  function plainReason(code, httpStatus = 0) {
    const key = String(code || '');
    let text = PLAIN_REASONS[key] || '';
    if (!text) {
      if (key.startsWith('exact_video_download_refused')) {
        text = 'That source would require downloading video, which Lingo never does.';
      } else if (/^http_\d{3}$/.test(key) || /^gemini_translation_\d{3}$/.test(key)) {
        text = key.startsWith('gemini')
          ? 'Translation request was rejected by the server.'
          : 'The server rejected the media request.';
      } else if (key) {
        const words = key.replace(/_/g, ' ').trim();
        text = words ? `${words.charAt(0).toUpperCase()}${words.slice(1)}.` : '';
      }
    }
    if (!text) text = PLAIN_REASONS.exact_failed;
    const status = Number(httpStatus) || Number(key.match(/_(\d{3})$/)?.[1]) || 0;
    return status ? `${text} (HTTP ${status})` : text;
  }

  const api = {
    LADDER, PRIORITY, GRACE_MS, SOURCE_LABELS, MAX_ATTEMPTS,
    reasonCode, reasonStatus, isTransient, retryDelayMs,
    sanitizeDiagUrl, sanitizeDiag, AttemptLog, RaceArbiter, plainReason
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (typeof window !== 'undefined') window.LingoExactFailover = api;
  if (typeof self !== 'undefined' && typeof window === 'undefined') self.LingoExactFailover = api;
})();
