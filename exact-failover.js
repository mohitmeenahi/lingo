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
  // then RACE in parallel (see RaceArbiter) and the priority winner
  // cancels the rest; the realtime clone fallback runs only if the race
  // produces no winner. A rung that does not apply is logged as skipped
  // (with its reason) instead of silently vanishing, so the dashboard
  // shows the whole ladder.
  // Priority per docs-20-methods.md (#1 cache, #2 YouTube, #3 native
  // subtitle file + textTracks cue harvest, #4 HLS subtitle rendition,
  // #6 provider adapters, #7 HLS audio, #8 DASH audio, #11 sniffed
  // pure-audio file, #12 direct audio track, #14 segment-template
  // inference, muxed HLS audio extraction (lowest variant, video
  // discarded in-module; gated until every pure rung settles so video
  // bytes are never downloaded speculatively), #15 MSE appendBuffer
  // capture, #16 same-tab clone, #17 low-latency tabCapture PCM rolling).
  // #9 player-internals / #10 manifest-clone have no rung of their
  // own: player-internals candidates race under their
  // kind with origin 'player'. MSE capture is realtime-bound, so it
  // buffers speculatively during the race and only transcribes as a
  // post-race fallback (before clone) — committing it in the race
  // would cancel download-ahead rungs that produce the whole file.
  // Clone (#16) and PCM rolling (#17) are the same realtime recorder
  // fed from opposite presentation modes (clone ahead of a muted main
  // video vs main video at the playhead in low-latency); exactly one
  // can apply per session, the other logs as skipped.
  const LADDER = Object.freeze([
    'cache',                 // #1 saved exact caption file (IndexedDB)
    'youtube-timedtext',     // #2 YouTube subtitle track, zero download
    'subtitle-track',        // #3 sniffed/player .vtt/.srt/.ttml/.ass file
    'cue-track',             // #3 textTracks cue harvest (already loaded)
    'hls-subtitle-rendition', // #4 HLS SUBTITLES rendition (segmented VTT)
    'dash-text-rendition',   // #5 DASH text AdaptationSet (TTML/wvtt/stpp)
    'provider',              // #6 JW/Vimeo/Cloudflare/Brightcove/Mux/Bunny adapters
    'hls-audio-rendition',   // #7 .m3u8, audio rendition only
    'dash-audio-rendition',  // #8 .mpd, audio AdaptationSet only
    'audio-file',            // #11 sniffed pure-audio file
    'direct-audio-track',    // #12 direct MP4/WebM, audio track only
    'segment-template',      // #14 inferred segment-URL template, audio only
    'hls-muxed-audio',       // lowest muxed HLS variant, video discarded
    'mse-capture',           // #15 MSE appendBuffer audio (post-race)
    'clone-fallback',        // #16 same-tab clone recorded PCM (post-race)
    'pcm-rolling'            // #17 low-latency tabCapture PCM at playhead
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
    'cache': 0, 'youtube-timedtext': 5000, 'subtitle-track': 3000,
    'cue-track': 2500, 'hls-subtitle-rendition': 3000,
    'dash-text-rendition': 3000, 'provider': 2500,
    'hls-audio-rendition': 1500, 'dash-audio-rendition': 1500,
    'audio-file': 1000, 'direct-audio-track': 1000,
    'segment-template': 0, 'hls-muxed-audio': 0, 'mse-capture': 0,
    'clone-fallback': 0, 'pcm-rolling': 0
  });

  const SOURCE_LABELS = Object.freeze({
    'cache': 'Saved file (cache)',
    'youtube-timedtext': 'YouTube subtitle track',
    'subtitle-track': 'Subtitle track file',
    'cue-track': 'Player subtitle cues (loaded)',
    'hls-subtitle-rendition': 'HLS subtitle rendition',
    'dash-text-rendition': 'DASH subtitle rendition',
    'provider': 'Provider adapter (JW/Vimeo/Cloudflare/Brightcove/Mux/Bunny)',
    'hls-audio-rendition': 'HLS audio only',
    'dash-audio-rendition': 'DASH audio only',
    'audio-file': 'Sniffed audio file',
    'direct-audio-track': 'Direct audio track only',
    'segment-template': 'Segment-template audio only',
    'hls-muxed-audio': 'HLS muxed audio extraction (video discarded)',
    'mse-capture': 'MSE captured audio (rolling)',
    'clone-fallback': 'Same-tab clone (live fallback)',
    'pcm-rolling': 'Captured tab audio (rolling, low-latency)'
  });

  const MAX_ATTEMPTS = 88; // 16 rungs x candidates + retries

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
    'clone_not_present', 'pcm_not_present', 'exact_pcm_silent',
    'exact_pcm_transcribe_failed', 'exact_pcm_failed',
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
    'mse_no_chunk', 'no_muxed_variant', 'muxed_unknown_container',
    'muxed_fmp4_no_init', 'muxed_fmp4_no_audio', 'muxed_fmp4_encrypted',
    'muxed_fmp4_unsupported', 'hls_muxed_needs_transmux'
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

    begin({source, origin = '', tryNumber = 1, priority = null} = {}) {
      return this.#push({
        seq: ++this.seq, source, origin, try: tryNumber,
        priority: priority ?? (PRIORITY[source] ?? null),
        status: 'running', reason: '', httpStatus: 0,
        startedAt: this.now(), endedAt: null, nextRetryAt: null
      });
    }

    // Instantaneous outcome with no work performed (skip / cache miss /
    // clone fallback engaged).
    note({source, origin = '', status, reason = '', httpStatus = 0,
      priority = null} = {}) {
      const at = this.now();
      return this.#push({
        seq: ++this.seq, source, origin, try: 1,
        priority: priority ?? (PRIORITY[source] ?? null),
        status, reason, httpStatus,
        startedAt: at, endedAt: at, nextRetryAt: null
      });
    }

    // Mark a running entry as waiting to retry (dashboard shows the
    // countdown); endedAt stays null until the try truly resolves.
    retrying(entry, {reason = '', httpStatus = 0, delayMs = 0} = {}) {
      if (!entry) return entry;
      entry.status = 'retrying';
      entry.reason = reason;
      entry.httpStatus = httpStatus;
      entry.nextRetryAt = this.now() + Math.max(0, delayMs);
      return entry;
    }

    finish(entry, status, {reason = '', httpStatus = 0} = {}) {
      if (!entry) return entry;
      entry.status = status;
      entry.reason = reason;
      entry.httpStatus = httpStatus;
      entry.endedAt = this.now();
      entry.nextRetryAt = null;
      return entry;
    }

    toJSON() {
      return this.entries.map((entry) => ({...entry}));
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
      const higherAlive = [...this.entries.values()].some((other) =>
        other.priority < top.priority
        && (other.state === 'pending' || other.state === 'queued'));
      if (!higherAlive || this.now() >= top.expiry) {
        this.#declare(top);
        return;
      }
      this.timer = this.schedule(() => {
        this.timer = null;
        this.#evaluate();
      }, Math.max(0, top.expiry - this.now()));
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
    clone_not_present: 'No same-tab clone is running for this video.',
    clone_fallback: 'Exact sources were exhausted; live captions continue from the same-tab clone.',
    exact_clone_silent: 'The same-tab clone produced no audible audio to record (possible DRM).',
    exact_clone_transcribe_failed: 'Clone-recorded audio could not be transcribed.',
    exact_clone_disposed: 'Clone recording stopped.',
    pcm_not_present: 'No low-latency captured-audio rolling recorder is running for this video (same-tab or player mode).',
    exact_pcm_silent: 'The captured tab audio was silent, so there was nothing to record for exact captions (muted video or possible DRM).',
    exact_pcm_transcribe_failed: 'Captured tab audio could not be transcribed.',
    exact_pcm_disposed: 'Captured-audio recording stopped.',
    exact_pcm_failed: 'Captured tab audio could not be turned into exact captions.',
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
    audio_fetch_failed: 'The sniffed audio file could not be fetched.',
    exact_clone_failed: 'Clone-recorded audio could not be turned into exact captions.',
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
    mse_no_chunk: 'Captured MSE audio never formed a transcribable chunk.',
    mse_needs_transmux: 'Captured MSE audio codec is not supported for transcription.',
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
    AttemptLog, RaceArbiter, plainReason
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (typeof window !== 'undefined') window.LingoExactFailover = api;
  if (typeof self !== 'undefined' && typeof window === 'undefined') self.LingoExactFailover = api;
})();
