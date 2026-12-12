// Lingo Exact captions: rolling tabCapture PCM record fallback
// (Builder 3 clone-ahead, reused for low-latency main-media rolling).
//
// When every exact rung (cache -> subtitles -> download-ahead audio ->
// MSE capture) finds no usable source, Exact can still be built from
// the audio tabCapture is already hearing, in either presentation
// mode:
//   - same-tab sync ('clone-fallback'): the hidden <audio> clone in
//     source-bridge.js plays ahead of the muted main video and the
//     capture pipeline hears clone-only audio;
//   - low-latency ('pcm-rolling'): no clone is started (it would echo
//     and pollute live captions); capture hears the main video itself
//     at the playhead, anchored by source-bridge main-media anchors.
// This module taps that 16 kHz mono PCM, slices it on media time, and
// hands each slice to the caller's transcribe callback (offscreen's
// exactWhisperChunk Groq path + exactTranslate + exactIngest into the
// exact-engine CueStore). Callers gate which mode feeds it
// (isSameTab() vs low-latency) and pass idPrefix/error codes so the
// dashboard names the right rung; defaults preserve clone behaviour.
//
// Realtime-bound by construction: the clone plays at (roughly) main
// speed, so its coverage frontier can never run more than cloneLead
// ahead of the playhead (8s Gemini / 20s Whisper same-tab lead, minus
// slice + transcription lag); the low-latency recorder hears the
// playhead itself, so its frontier trails the playhead by one slice +
// transcription lag and never leads at all on first pass. The content
// overlay's AutoSwitch (lead >= 60s) therefore does not trigger on
// first pass in either mode; Exact activates on seek-back/replay once
// >=60s of coverage sits ahead, on covered-to-end for short videos,
// and the accumulated cues feed SRT export. Nothing here changes
// clone lead or presentation delay.
//
// Slice plan: 60s primer (as-available: first exact cues ASAP), then
// 120/300/600s (the 2/5/10-min plan), 600s steady. Each slice's audio
// carries 5s overlap before/after its core (exact-engine OVERLAP_SECONDS
// convention); the caller filters cues to the core by midpoint, exactly
// like the HLS path. 600s of 16 kHz/16-bit WAV is ~19.2 MB, under
// Groq's 25 MB file cap.
//
// Speculative tap: feed() may run before activate() while the download
// ladder is still trying; PCM is buffered (head kept, cap below) but
// nothing is transcribed or uploaded until activate(). If the ladder
// succeeds the caller dispose()s and the buffer is dropped. No audio is
// persisted anywhere; slices exist only in memory until uploaded.
//
// Media-time mapping: anchors {captureTime, mediaTime, rate, paused}
// from source-bridge (clone or main-media start/seek/play/pause/rate/
// ended + 5s periodic) map
// the offscreen capture timeline onto clone media time. Clone drift
// nudges (0.97/1.03 rate) bound mapping error to ~0.35s plus anchor
// latency; periodic anchors re-base it. Paused anchors suspend feeding
// (capture timeline keeps running through silence; media time does
// not). Anchor discontinuities (seek) flush the old slice and drop the
// uncertain mapping window.
//
// ES module (like exact-direct.js / exact-hls.js); importable under
// Node for tests. No chrome/DOM APIs except Blob.
import {wavHeader} from './core.mjs';

export const CLONE_SLICE_PLAN_SECONDS = Object.freeze([60, 120, 300, 600]);
export const CLONE_OVERLAP_SECONDS = 5;
export const CLONE_SAMPLE_RATE = 16000;
// Speculative buffer cap: 12 min of PCM ~= 23 MB. Beyond it the head
// (primer) is kept and new audio dropped until activation, so a ladder
// that fails late still yields contiguous coverage from the anchor.
export const CLONE_MAX_BUFFER_SECONDS = 720;
const MIN_SLICE_SECONDS = 15;      // partial flush floor (seek/gap)
const MIN_TAIL_SECONDS = 5;        // final tail floor once speech known
const GAP_SECONDS = 2.5;           // media-time jump = discontinuity
const SILENCE_RMS = 0.0015;        // mirrors offscreen clone_silent check
const MAX_QUEUED_SLICES = 4;       // transcription lag backpressure
const MAX_CONSECUTIVE_FAILURES = 3;

// Ladder failures the clone can plausibly fix: no download source,
// refused container/codec, transmux gap, zero cues. Groq auth/quota and
// aborts are NOT eligible (clone uses the same Groq key/quota).
const CLONE_ELIGIBLE_CODES = new Set([
  'exact_no_source', 'hls_needs_transmux', 'exact_no_cues',
  'exact_chunk_too_large', 'muxed_webm', 'fragmented_mp4',
  'range_unsupported', 'range_mismatch', 'unsupported_container',
  'unsupported_audio_codec', 'no_audio_track', 'webm_unindexed',
  'webm_tracks_not_found', 'mp4_moov_not_found', 'metadata_too_large',
  'duration_unknown', 'media_fetch_failed', 'drm_protected'
]);
const CLONE_INELIGIBLE_CODES = new Set([
  'aborted', 'groq_auth_failed', 'groq_access_forbidden',
  'groq_quota_exceeded', 'groq_key_missing', 'exact_groq_unavailable',
  'exact_engine_missing', 'url_missing', 'invalid_range'
]);

export function cloneFallbackEligible(error) {
  if (!error) return false;
  const code = error.code || error.message || '';
  if (CLONE_INELIGIBLE_CODES.has(code)) return false;
  // exact-direct.js: fallback:true explicitly means "drop to the next
  // source on the ladder (… same-tab clone / live)".
  if (error.fallback === true) return true;
  if (error.fallback === false) return false;
  if (CLONE_ELIGIBLE_CODES.has(code)) return true;
  if (/^http_(403|404|410|416)$/.test(code)) return true; // fetch refused
  return false;
}

const num = (v, fallback = 0) => (Number.isFinite(Number(v)) ? Number(v) : fallback);

export class CloneExactRecorder {
  /**
   * transcribe({blob, filename, startSec, coreStartSec, coreEndSec,
   *             idPrefix, rms}) -> Promise<cueCount>
   *   Caller runs Groq Whisper + translation + cue-store ingest and
   *   returns how many cues the slice produced. Throwing a Groq
   *   auth/quota error fails the recorder; other throws gap the slice.
   * isCovered(coreStart, coreEnd) -> bool   (skip re-transcribing)
   * onCovered(coreStart, coreEnd)           (silent slice, speech known)
   * onEvent({type, ...})                    (slice-done/failed/fail/…)
   */
  constructor({transcribe, isCovered = null, onCovered = null, onEvent = null,
               slicePlan = CLONE_SLICE_PLAN_SECONDS,
               overlapSeconds = CLONE_OVERLAP_SECONDS,
               maxBufferSeconds = CLONE_MAX_BUFFER_SECONDS,
               idPrefix = 'clone',
               silentError = 'exact_clone_silent',
               transcribeFailedError = 'exact_clone_transcribe_failed',
               disposedError = 'exact_clone_disposed'} = {}) {
    if (typeof transcribe !== 'function') throw new Error('exact_clone_transcribe_missing');
    this.transcribe = transcribe;
    this.isCovered = isCovered;
    this.onCovered = onCovered;
    this.onEvent = onEvent;
    this.slicePlan = slicePlan.length ? [...slicePlan] : [...CLONE_SLICE_PLAN_SECONDS];
    this.overlapSeconds = Math.max(0, num(overlapSeconds, CLONE_OVERLAP_SECONDS));
    this.maxBufferSeconds = Math.max(60, num(maxBufferSeconds, CLONE_MAX_BUFFER_SECONDS));
    this.idPrefix = idPrefix;
    this.silentError = silentError;
    this.transcribeFailedError = transcribeFailedError;
    this.disposedError = disposedError;

    this.chunks = [];        // {pcm, captureStart, mediaStart, mediaEnd}
    this.anchor = null;      // {capture, media, rate, paused}
    this.cursor = null;      // next slice core start (media time)
    this.sliceIndex = 0;
    this.queue = [];         // cut slices awaiting transcription
    this.activated = false;
    this.pumping = false;
    this.finished = false;   // clone ended / finish() called
    this.failure = null;     // Error once failed/disposed
    this.speechEstablished = false;
    this.consecutiveFailures = 0;
    this.lastAnchorWallAt = 0;
    this.statsData = {
      slicesDone: 0, slicesSkippedCovered: 0, slicesSilent: 0,
      slicesFailed: 0, slicesDropped: 0, cues: 0,
      coverageStart: null, coverageEnd: null,
      bufferedSeconds: 0, queuedSlices: 0
    };
    this.done = new Promise((resolve) => { this.resolveDone = resolve; });
    this.doneSettled = false;
  }

  // ---- intake -----------------------------------------------------------

  // pcm: Uint8Array of 16 kHz mono Int16 (pcm-worklet output).
  // captureStart: offscreen capture-timeline seconds at chunk start.
  feed(pcm, captureStart) {
    if (this.failure || this.finished) return;
    if (!pcm?.byteLength) return;
    if (this.anchor?.paused) return; // media time frozen; drop silence
    const seconds = pcm.byteLength / 2 / CLONE_SAMPLE_RATE;
    if (!this.activated && this.#bufferedSeconds() > this.maxBufferSeconds) {
      return; // speculative cap: keep head, drop new (see header)
    }
    const capture = num(captureStart);
    const mediaStart = this.anchor
      ? this.anchor.media + (capture - this.anchor.capture) * this.anchor.rate
      : null;
    this.chunks.push({
      pcm: pcm.slice(),
      captureStart: capture,
      mediaStart,
      mediaEnd: mediaStart === null ? null : mediaStart + seconds * (this.anchor?.rate || 1),
      rate: this.anchor?.rate || 1
    });
    this.#pumpCut();
  }

  setAnchor({captureTime, mediaTime, paused = false, rate = 1, ended = false} = {}) {
    if (this.failure) return;
    const capture = num(captureTime);
    const media = num(mediaTime);
    const nextRate = Math.max(0.25, Math.min(4, num(rate, 1) || 1));
    this.lastAnchorWallAt = Date.now();

    if (this.anchor) {
      // Discontinuity = seek (media repositioned, playing or paused).
      // Flush what was cleanly mapped under the old anchor, drop the
      // uncertain window fed between the seek and this anchor, restart
      // the cursor. A paused anchor predicts its own media time (the
      // playhead is frozen), so seek-while-paused — then play — is
      // caught here instead of mapping new audio behind the old cursor.
      const predicted = this.anchor.paused
        ? this.anchor.media
        : this.anchor.media + (capture - this.anchor.capture) * this.anchor.rate;
      if (Math.abs(media - predicted) > GAP_SECONDS) {
        this.chunks = this.chunks.filter((c) => c.captureStart < capture - 1);
        this.#flushPartial('seek');
        this.chunks = [];
        this.cursor = null;
        this.sliceIndex = 0; // primer again: fast first cues at new position
        this.#emit({type: 'seek', from: predicted, to: media});
      }
    }
    this.anchor = {capture, media, rate: nextRate, paused: Boolean(paused)};
    // Retro-map chunks fed before the first anchor arrived.
    for (const chunk of this.chunks) {
      if (chunk.mediaStart !== null) continue;
      const seconds = chunk.pcm.byteLength / 2 / CLONE_SAMPLE_RATE;
      chunk.mediaStart = media + (chunk.captureStart - capture) * nextRate;
      chunk.mediaEnd = chunk.mediaStart + seconds * nextRate;
      chunk.rate = nextRate;
    }
    if (ended) { this.finish('ended'); return; }
    this.#pumpCut();
  }

  // Source seek reported via background (debounced ~300ms in the
  // bridge, so the seek anchor usually arrived first and already
  // handled the discontinuity). Only act when no fresh anchor exists:
  // flush the partial slice and suspend mapping until the next anchor.
  noteSeek() {
    if (this.failure || this.finished) return;
    if (Date.now() - this.lastAnchorWallAt < 1000) return;
    this.#flushPartial('seek');
    this.chunks = this.chunks.filter((c) => c.mediaStart === null);
    this.cursor = null;
    this.sliceIndex = 0;
    if (this.anchor) this.anchor = {...this.anchor, paused: true};
  }

  // ---- lifecycle --------------------------------------------------------

  // Begin transcribing buffered + future slices. Resolves (never
  // rejects) with final stats once finished/failed/disposed and the
  // queue drains. Safe to call after finish() (clone ended while the
  // ladder was still running): queued slices still transcribe.
  activate() {
    if (!this.activated) {
      this.activated = true;
      this.#pumpCut();
      void this.#pumpTranscribe();
      this.#maybeResolve();
    }
    return this.done;
  }

  finish(reason = 'ended') {
    if (this.failure || this.finished) return;
    this.finished = true;
    this.#flushPartial(reason);
    this.chunks = [];
    if (this.activated) void this.#pumpTranscribe();
    this.#maybeResolve();
  }

  dispose() {
    if (this.failure) return;
    this.failure = new Error(this.disposedError);
    this.chunks = [];
    this.queue = [];
    this.#maybeResolve();
  }

  stats() {
    return {
      ...this.statsData,
      bufferedSeconds: Math.round(this.#bufferedSeconds() * 10) / 10,
      queuedSlices: this.queue.length,
      activated: this.activated,
      finished: this.finished,
      error: this.failure && this.failure.message !== this.disposedError
        ? this.failure.message : ''
    };
  }

  // ---- slicing ------------------------------------------------------------

  #bufferedSeconds() {
    let bytes = 0;
    for (const chunk of this.chunks) bytes += chunk.pcm.byteLength;
    for (const slice of this.queue) bytes += slice.bytes;
    return bytes / 2 / CLONE_SAMPLE_RATE;
  }

  #mappedSpan() {
    let first = null;
    let last = null;
    for (const chunk of this.chunks) {
      if (chunk.mediaStart === null) continue;
      if (first === null) first = chunk.mediaStart;
      last = Math.max(last ?? chunk.mediaEnd, chunk.mediaEnd);
    }
    return {first, last};
  }

  #pumpCut() {
    if (this.failure) return;
    for (;;) {
      const {first, last} = this.#mappedSpan();
      if (first === null || last === null) return;
      if (this.cursor === null) this.cursor = first;

      // Gap ahead of the cursor: flush up to the gap, jump over it.
      let prevEnd = null;
      let gapAt = null;
      for (const chunk of this.chunks) {
        if (chunk.mediaStart === null || chunk.mediaEnd <= this.cursor) continue;
        if (prevEnd !== null && chunk.mediaStart > prevEnd + GAP_SECONDS) {
          gapAt = {prevEnd, nextStart: chunk.mediaStart};
          break;
        }
        prevEnd = Math.max(prevEnd ?? chunk.mediaEnd, chunk.mediaEnd);
      }
      if (gapAt) {
        if (gapAt.prevEnd - this.cursor >= MIN_SLICE_SECONDS) {
          this.#cutSlice(this.cursor, gapAt.prevEnd);
        }
        this.cursor = gapAt.nextStart;
        this.#prune();
        continue;
      }

      const target = this.slicePlan[Math.min(this.sliceIndex, this.slicePlan.length - 1)];
      // Wait for tail overlap so boundary cues transcribe with context;
      // the frontier only ever claims the core.
      if (last < this.cursor + target + this.overlapSeconds) return;
      this.#cutSlice(this.cursor, this.cursor + target);
      this.cursor += target;
      this.sliceIndex += 1;
      this.#prune();
    }
  }

  #flushPartial(reason) {
    const {last} = this.#mappedSpan();
    if (this.cursor === null || last === null || last <= this.cursor) return;
    const floor = reason !== 'seek' && this.speechEstablished
      ? MIN_TAIL_SECONDS : MIN_SLICE_SECONDS;
    if (last - this.cursor >= floor) {
      this.#cutSlice(this.cursor, last);
      this.sliceIndex += 1;
    }
    this.cursor = last;
    this.#prune();
  }

  #cutSlice(coreStart, coreEnd) {
    const audioStart = coreStart - this.overlapSeconds;
    const audioEnd = coreEnd + this.overlapSeconds;
    const parts = this.chunks.filter((c) =>
      c.mediaStart !== null && c.mediaEnd > audioStart && c.mediaStart < audioEnd);
    if (!parts.length) return;
    const bytes = parts.reduce((sum, c) => sum + c.pcm.byteLength, 0);
    const slice = {
      coreStart, coreEnd,
      startSec: parts[0].mediaStart,
      // Media seconds per audio second at slice start: at 2x playback
      // a 60s media slice is 30s of audio, and Whisper segment offsets
      // must scale by this to land on media time (exact at constant
      // rate; a mid-slice rate change is approximated by slice start).
      timeScale: parts[0].rate || 1,
      parts: parts.map((c) => c.pcm),
      bytes,
      rms: this.#rms(parts, coreStart, coreEnd)
    };
    this.queue.push(slice);
    // Backpressure: transcription lagging realtime by several slices
    // (quota/network). Drop the oldest queued slice (a coverage gap,
    // honestly absent from intervals) rather than growing memory.
    while (this.queue.length > MAX_QUEUED_SLICES + (this.pumping ? 1 : 0)) {
      const dropped = this.queue.splice(this.pumping ? 1 : 0, 1)[0];
      this.statsData.slicesDropped += 1;
      this.#emit({type: 'slice-dropped', coreStart: dropped.coreStart, coreEnd: dropped.coreEnd});
    }
    if (this.activated) void this.#pumpTranscribe();
  }

  #prune() {
    if (this.cursor === null) return;
    const keepFrom = this.cursor - this.overlapSeconds;
    this.chunks = this.chunks.filter((c) =>
      c.mediaStart === null || c.mediaEnd > keepFrom);
  }

  #rms(parts, coreStart, coreEnd) {
    let energy = 0;
    let count = 0;
    for (const chunk of parts) {
      if (chunk.mediaEnd <= coreStart || chunk.mediaStart >= coreEnd) continue;
      const samples = new Int16Array(
        chunk.pcm.buffer, chunk.pcm.byteOffset, Math.floor(chunk.pcm.byteLength / 2));
      for (let i = 0; i < samples.length; i += 8) {
        const v = samples[i] / 32768;
        energy += v * v;
        count += 1;
      }
    }
    return count ? Math.sqrt(energy / count) : 0;
  }

  // ---- transcription queue --------------------------------------------------

  async #pumpTranscribe() {
    if (this.pumping || !this.activated) return;
    this.pumping = true;
    try {
      while (this.queue.length && !this.failure) {
        const slice = this.queue[0];
        await this.#transcribeSlice(slice);
        this.queue.shift();
      }
    } finally {
      this.pumping = false;
      this.#maybeResolve();
    }
  }

  async #transcribeSlice(slice) {
    const {coreStart, coreEnd} = slice;
    const noteCoverage = () => {
      if (this.statsData.coverageStart === null) this.statsData.coverageStart = coreStart;
      this.statsData.coverageEnd = Math.max(this.statsData.coverageEnd ?? coreEnd, coreEnd);
    };

    if (slice.rms < SILENCE_RMS) {
      if (!this.speechEstablished) {
        // Capture is silent (DRM/EME, blocked unmute, or a muted main
        // video in low-latency). Same-tab's own silence check normally
        // kills that session first; fail fast here too instead of
        // uploading silence to Groq.
        this.#fail(new Error(this.silentError));
        return;
      }
      this.statsData.slicesSilent += 1;
      noteCoverage();
      try { this.onCovered?.(coreStart, coreEnd); } catch { /* caller */ }
      this.#emit({type: 'slice-covered', coreStart, coreEnd});
      return;
    }
    this.speechEstablished = true;

    if (this.isCovered?.(coreStart, coreEnd)) {
      this.statsData.slicesSkippedCovered += 1;
      noteCoverage();
      this.#emit({type: 'slice-skipped-covered', coreStart, coreEnd});
      return;
    }

    const blob = new Blob(
      [wavHeader(slice.bytes, CLONE_SAMPLE_RATE), ...slice.parts],
      {type: 'audio/wav'});
    try {
      const cueCount = num(await this.transcribe({
        blob,
        filename: `${this.idPrefix}-${Math.round(coreStart)}.wav`,
        startSec: slice.startSec,
        timeScale: slice.timeScale,
        coreStartSec: coreStart,
        coreEndSec: coreEnd,
        idPrefix: this.idPrefix,
        rms: slice.rms
      }));
      this.consecutiveFailures = 0;
      this.statsData.slicesDone += 1;
      this.statsData.cues += cueCount;
      noteCoverage();
      this.#emit({type: 'slice-done', coreStart, coreEnd, cueCount});
    } catch (error) {
      const code = error?.code || error?.message || '';
      if (CLONE_INELIGIBLE_CODES.has(code) || code === this.disposedError
          || code === 'exact_clone_disposed') {
        this.#fail(error instanceof Error ? error : new Error(code || 'exact_clone_failed'));
        return;
      }
      this.statsData.slicesFailed += 1;
      this.consecutiveFailures += 1;
      this.#emit({type: 'slice-failed', coreStart, coreEnd, error: code});
      if (this.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
        this.#fail(new Error(this.transcribeFailedError));
      }
    }
  }

  #fail(error) {
    if (this.failure) return;
    this.failure = error;
    this.chunks = [];
    this.queue = [];
    this.#emit({type: 'fail', error: error.message});
    this.#maybeResolve();
  }

  #emit(event) {
    try { this.onEvent?.(event); } catch { /* listener bug */ }
  }

  #maybeResolve() {
    if (this.doneSettled) return;
    const drained = this.queue.length === 0 && !this.pumping;
    if (this.failure || (this.finished && this.activated && drained)) {
      this.doneSettled = true;
      this.resolveDone({
        ...this.stats(),
        ok: !this.failure,
        error: this.failure ? this.failure.message : ''
      });
    }
  }
}
