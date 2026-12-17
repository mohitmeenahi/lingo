/**
 * titan-orchestrator.mjs — TITAN 2.0 Master Orchestration, Adaptive Concurrency
 * Budgets, Single-Flight Coordination, Smart Auto Scoring, Master Audio
 * Processing Shutdown Hierarchy & Adaptive Predictive Scheduling.
 */

export const TITAN_STATES = Object.freeze({
  IDLE: 'IDLE',
  DISCOVERING: 'DISCOVERING',
  SUBTITLE_READY: 'SUBTITLE_READY',
  AUDIO_PREPARING: 'AUDIO_PREPARING',
  CAPTIONING_ACTIVE: 'CAPTIONING_ACTIVE',
  PAUSED: 'PAUSED',
  INTERRUPTED: 'INTERRUPTED',
  OFFLINE_PLAYBACK: 'OFFLINE_PLAYBACK',
  AUDIO_DISABLED: 'AUDIO_DISABLED',
  STOPPED: 'STOPPED'
});

export const TASK_PRIORITY = Object.freeze({
  P0_RENDER_SEEK: 0,
  P1_NEAR_PLAYHEAD: 1,
  P2_STARTUP: 2,
  P3_PREDICTIVE: 3,
  P4_REPAIR: 4,
  P5_BACKGROUND: 5,
  P6_MAINTENANCE: 6
});

export const SOURCE_SELECTION_MODES = Object.freeze(['smart-auto', 'speed', 'accuracy', 'manual']);

export const PROVENANCE_TYPES = Object.freeze([
  'saved',
  'native',
  'verified-external',
  'generated',
  'repaired',
  'imported'
]);

export const INITIAL_RESOURCE_BUDGET = Object.freeze({
  subtitleDiscovery: { defaultMax: 8, candidateMax: 12 },
  audioDiscovery: { defaultMax: 6, candidateMax: 10 },
  combinedRemote: { defaultMax: 14, candidateMax: 16 },
  audioChunkAcq: { defaultMax: 4, candidateMax: 8 },
  cloudAsr: { defaultMax: 2, candidateMax: 4 },
  translation: { defaultMax: 2, candidateMax: 4 },
  forcedAlignment: { defaultMax: 1, candidateMax: 2 },
  liveCapture: { defaultMax: 1, candidateMax: 1 },
  storageCommit: { defaultMax: 1, candidateMax: 1 }
});

/**
 * Bounded Global Resource Controller with rolling slot wakeup and backpressure profiles.
 */
export class GlobalResourceController {
  constructor(profile = 'normal') {
    this.profile = profile;
    this.active = {
      subtitleDiscovery: 0,
      audioDiscovery: 0,
      combinedRemote: 0,
      audioChunkAcq: 0,
      cloudAsr: 0,
      translation: 0,
      forcedAlignment: 0,
      liveCapture: 0,
      storageCommit: 0
    };
    this.waiters = [];
  }

  setProfile(profile = 'normal') {
    this.profile = ['normal', 'constrained', 'low-memory'].includes(profile) ? profile : 'normal';
  }

  ceilingFor(bucket) {
    const base = INITIAL_RESOURCE_BUDGET[bucket]?.defaultMax ?? 4;
    if (this.profile === 'low-memory') return Math.max(1, Math.floor(base * 0.5));
    if (this.profile === 'constrained') return Math.max(1, Math.floor(base * 0.75));
    return base;
  }

  canAcquire(bucket) {
    if (this.active[bucket] >= this.ceilingFor(bucket)) return false;
    if ((bucket === 'subtitleDiscovery' || bucket === 'audioDiscovery')
        && this.active.combinedRemote >= this.ceilingFor('combinedRemote')) {
      return false;
    }
    return true;
  }

  acquire(bucket, signal = null, priority = TASK_PRIORITY.P3_PREDICTIVE) {
    if (signal?.aborted) {
      const err = new Error('aborted');
      err.name = 'AbortError';
      return Promise.reject(err);
    }
    if (this.canAcquire(bucket)) {
      this._increment(bucket);
      return Promise.resolve(this._makeLease(bucket));
    }
    return new Promise((resolve, reject) => {
      const waiter = { bucket, priority, signal, resolve, reject, cleaned: false };
      const onAbort = () => {
        if (waiter.cleaned) return;
        waiter.cleaned = true;
        this.waiters = this.waiters.filter((w) => w !== waiter);
        const err = new Error('aborted');
        err.name = 'AbortError';
        reject(err);
      };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      waiter.cleanup = () => {
        if (signal) signal.removeEventListener('abort', onAbort);
      };
      this.waiters.push(waiter);
      this.waiters.sort((a, b) => a.priority - b.priority);
    });
  }

  _increment(bucket) {
    this.active[bucket] = (this.active[bucket] || 0) + 1;
    if (bucket === 'subtitleDiscovery' || bucket === 'audioDiscovery') {
      this.active.combinedRemote += 1;
    }
  }

  _decrement(bucket) {
    this.active[bucket] = Math.max(0, (this.active[bucket] || 0) - 1);
    if (bucket === 'subtitleDiscovery' || bucket === 'audioDiscovery') {
      this.active.combinedRemote = Math.max(0, this.active.combinedRemote - 1);
    }
  }

  _pumpWaiters() {
    for (let i = 0; i < this.waiters.length; i += 1) {
      const w = this.waiters[i];
      if (w.cleaned || w.signal?.aborted) {
        w.cleaned = true;
        w.cleanup?.();
        this.waiters.splice(i, 1);
        i -= 1;
        continue;
      }
      if (this.canAcquire(w.bucket)) {
        w.cleaned = true;
        w.cleanup?.();
        this.waiters.splice(i, 1);
        i -= 1;
        this._increment(w.bucket);
        w.resolve(this._makeLease(w.bucket));
      }
    }
  }

  _makeLease(bucket) {
    let released = false;
    return {
      bucket,
      release: () => {
        if (released) return;
        released = true;
        this._decrement(bucket);
        this._pumpWaiters();
      }
    };
  }

  snapshot() {
    return { profile: this.profile, active: { ...this.active }, queued: this.waiters.length };
  }
}

/**
 * Single-flight task deduplicator with reference-aware cancellation (§103).
 */
export class SingleFlightCoordinator {
  constructor() {
    this.inFlight = new Map();
  }

  run(key, workFn, signal = null) {
    if (signal?.aborted) {
      const err = new Error('aborted');
      err.name = 'AbortError';
      return Promise.reject(err);
    }
    let entry = this.inFlight.get(key);
    if (!entry) {
      const controller = new AbortController();
      const promise = Promise.resolve()
        .then(() => workFn(controller.signal))
        .finally(() => {
          if (this.inFlight.get(key) === entry) this.inFlight.delete(key);
        });
      entry = { controller, promise, refs: 0 };
      this.inFlight.set(key, entry);
    }
    entry.refs += 1;

    return new Promise((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        entry.refs = Math.max(0, entry.refs - 1);
        if (entry.refs === 0) entry.controller.abort();
        const err = new Error('aborted');
        err.name = 'AbortError';
        reject(err);
      };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      entry.promise.then(
        (val) => {
          if (settled) return;
          settled = true;
          if (signal) signal.removeEventListener('abort', onAbort);
          entry.refs = Math.max(0, entry.refs - 1);
          resolve(val);
        },
        (err) => {
          if (settled) return;
          settled = true;
          if (signal) signal.removeEventListener('abort', onAbort);
          entry.refs = Math.max(0, entry.refs - 1);
          reject(err);
        }
      );
    });
  }
}

/**
 * Provider health monitor with backoff, circuit breaker cooldown & historical memory (§§97–98).
 */
export class ProviderHealthMonitor {
  constructor() {
    this.stats = new Map();
  }

  _get(providerId) {
    let rec = this.stats.get(providerId);
    if (!rec) {
      rec = {
        successes: 0,
        failures: 0,
        rateLimits: 0,
        authFailures: 0,
        identityRejections: 0,
        avgLatencyMs: 0,
        consecutiveFailures: 0,
        circuitOpenUntil: 0,
        lastError: ''
      };
      this.stats.set(providerId, rec);
    }
    return rec;
  }

  recordSuccess(providerId, latencyMs = 250) {
    const r = this._get(providerId);
    r.successes += 1;
    r.consecutiveFailures = 0;
    r.circuitOpenUntil = 0;
    r.avgLatencyMs = r.avgLatencyMs ? Math.round(r.avgLatencyMs * 0.7 + latencyMs * 0.3) : Math.round(latencyMs);
  }

  recordFailure(providerId, code = 'error', { httpStatus = 0 } = {}) {
    const r = this._get(providerId);
    r.failures += 1;
    r.consecutiveFailures += 1;
    r.lastError = String(code || 'error');
    if (httpStatus === 429 || /quota|rate/i.test(code)) r.rateLimits += 1;
    if (httpStatus === 401 || httpStatus === 403 || /auth/i.test(code)) r.authFailures += 1;
    if (/mismatch|identity|edition/i.test(code)) r.identityRejections += 1;

    if (r.consecutiveFailures >= 3 || httpStatus === 429) {
      const backoffSec = Math.min(180, Math.pow(2, Math.min(6, r.consecutiveFailures)) * (httpStatus === 429 ? 5 : 2));
      r.circuitOpenUntil = Date.now() + backoffSec * 1000;
    }
  }

  isCircuitOpen(providerId, now = Date.now()) {
    const r = this.stats.get(providerId);
    return Boolean(r && r.circuitOpenUntil > now);
  }

  scoreBias(providerId) {
    const r = this.stats.get(providerId);
    if (!r) return 0;
    const total = r.successes + r.failures;
    const reliability = total > 0 ? r.successes / total : 0.7;
    const latencyPenalty = Math.min(0.25, (r.avgLatencyMs || 0) / 8000);
    return reliability * 0.15 - latencyPenalty - (this.isCircuitOpen(providerId) ? 0.5 : 0);
  }

  snapshot() {
    const out = {};
    for (const [k, v] of this.stats) out[k] = { ...v };
    return out;
  }
}

/**
 * Dynamic Candidate Scoring (§96) respecting Smart Auto / Speed / Accuracy / Manual modes.
 */
export function scoreAudioCandidate({
  identityConfidence = 0.85,
  capabilityClass = 'B',
  estimatedSpeed = 0.7,
  reliability = 0.8,
  audioQuality = 0.8,
  resourceEfficiency = 0.8
} = {}, mode = 'smart-auto') {
  const futureAvail = capabilityClass === 'A' ? 1.0 : capabilityClass === 'B' ? 0.82 : capabilityClass === 'C' ? 0.5 : 0.25;
  const weights = mode === 'speed'
    ? { id: 0.25, future: 0.20, speed: 0.35, rel: 0.10, qual: 0.05, eff: 0.05 }
    : mode === 'accuracy'
      ? { id: 0.40, future: 0.25, speed: 0.05, rel: 0.12, qual: 0.15, eff: 0.03 }
      : { id: 0.35, future: 0.25, speed: 0.15, rel: 0.10, qual: 0.10, eff: 0.05 };
  return (
    identityConfidence * weights.id +
    futureAvail * weights.future +
    estimatedSpeed * weights.speed +
    reliability * weights.rel +
    audioQuality * weights.qual +
    resourceEfficiency * weights.eff
  );
}

/**
 * Adaptive variable-length predictive chunk planner (§110).
 * Startup 3–6s -> immediate playback 6–12s -> normal 15–30s -> extended 30–60s (1s overlap).
 */
export function planAdaptiveChunks({
  startSec = 0,
  endSec = 0,
  precisionMode = true,
  isStartup = true,
  profile = 'normal'
} = {}) {
  const start = Math.max(0, Number(startSec) || 0);
  const end = Math.max(start, Number(endSec) || 0);
  if (end <= start) return [];

  const scale = profile === 'low-memory' ? 0.65 : profile === 'constrained' ? 0.8 : 1;
  const overlap = 1.0;
  const chunks = [];
  let cursor = start;
  let idx = 0;

  while (cursor < end - 0.1) {
    let targetLen;
    if (isStartup && idx === 0) targetLen = precisionMode ? 5 : 6;
    else if (cursor - start < 24) targetLen = precisionMode ? 10 : 12;
    else if (cursor - start < 120) targetLen = precisionMode ? 24 : 30;
    else targetLen = precisionMode ? 45 : 60;

    targetLen = Math.max(3, Math.round(targetLen * scale));
    const coreEnd = Math.min(end, cursor + targetLen);
    const tailOverlap = coreEnd < end ? Math.min(overlap, end - coreEnd) : 0;
    chunks.push({
      index: idx,
      coreStartSec: cursor,
      coreEndSec: coreEnd,
      fetchStartSec: idx === 0 ? cursor : Math.max(0, cursor - Math.min(overlap, 0.75)),
      fetchEndSec: Math.min(end, coreEnd + tailOverlap),
      tier: idx === 0 ? 'startup' : cursor - start < 24 ? 'immediate' : cursor - start < 120 ? 'background' : 'extended',
      priority: idx === 0 ? TASK_PRIORITY.P2_STARTUP : cursor - start < 24 ? TASK_PRIORITY.P1_NEAR_PLAYHEAD : TASK_PRIORITY.P3_PREDICTIVE
    });
    cursor = coreEnd;
    idx += 1;
  }
  return chunks;
}

/**
 * Atomic verified-subtitle handover when a verified subtitle track arrives AFTER audio ASR began (§100).
 * Replaces future/uncovered intervals at clean cue boundary, locks canonical timestamps (`timingLocked: true`),
 * records interval provenance (`§101`), and preserves committed non-overlapping data safely.
 */
export function atomicVerifiedSubtitleHandover({
  existingCues = [],
  verifiedCues = [],
  playheadSec = 0,
  provenanceType = 'native',
  timingLocked = true
} = {}) {
  const cleanVerified = (Array.isArray(verifiedCues) ? verifiedCues : [])
    .filter((c) => Number.isFinite(Number(c?.start)) && Number.isFinite(Number(c?.end)) && Number(c.end) > Number(c.start))
    .map((c) => ({
      ...c,
      provenance: provenanceType,
      timingLocked: Boolean(timingLocked),
      quality: 'exact'
    }));
  if (!cleanVerified.length) {
    return { cues: [...existingCues], boundarySec: playheadSec, replacedFromSec: null, provenanceIntervals: [] };
  }

  const firstVerifiedStart = cleanVerified[0].start;
  const safeBoundary = firstVerifiedStart <= Math.max(0.5, playheadSec)
    ? 0
    : Math.max(firstVerifiedStart, playheadSec);

  const keptPrior = (Array.isArray(existingCues) ? existingCues : [])
    .filter((c) => Number(c?.end) <= safeBoundary + 0.05)
    .map((c) => ({
      ...c,
      provenance: c.provenance || 'generated',
      timingLocked: Boolean(c.timingLocked)
    }));

  const tailVerified = cleanVerified.filter((c) => c.start >= safeBoundary - 0.05);
  const merged = [...keptPrior, ...tailVerified].sort((a, b) => a.start - b.start || a.end - b.end);

  const provenanceIntervals = [];
  if (keptPrior.length) {
    provenanceIntervals.push({
      start: keptPrior[0].start,
      end: keptPrior[keptPrior.length - 1].end,
      provenance: keptPrior[0].provenance || 'generated',
      timingLocked: false
    });
  }
  if (tailVerified.length) {
    provenanceIntervals.push({
      start: tailVerified[0].start,
      end: tailVerified[tailVerified.length - 1].end,
      provenance: provenanceType,
      timingLocked: Boolean(timingLocked)
    });
  }

  return {
    cues: merged,
    boundarySec: safeBoundary,
    replacedFromSec: safeBoundary,
    provenanceIntervals,
    verifiedCount: tailVerified.length
  };
}

/**
 * Master Audio Processing Shutdown Hierarchy & Session Generation Fence (§§104–108, §55).
 */
export class AudioProcessingShutdownController {
  constructor() {
    this.sessionEpoch = 0;
    this.audioEpoch = 0;
    this.audioEnabled = true;
    this.sessionAbort = null;
    this.audioRootAbort = null;
    this.stageAborts = {
      discovery: null,
      acquisition: null,
      decoding: null,
      recognition: null,
      verification: null,
      alignment: null
    };
    this.activeTracks = new Set();
  }

  startSession({ audioEnabled = true } = {}) {
    this.stopSession('superseded');
    this.sessionEpoch += 1;
    this.sessionAbort = new AbortController();
    this.audioEnabled = Boolean(audioEnabled);
    if (this.audioEnabled) {
      this._initAudioTree();
    } else {
      this.audioEpoch += 1;
      this.audioRootAbort = new AbortController();
      this.audioRootAbort.abort('audio_processing_disabled');
    }
    return {
      sessionEpoch: this.sessionEpoch,
      audioEpoch: this.audioEpoch,
      sessionSignal: this.sessionAbort.signal,
      audioSignal: this.audioRootAbort.signal
    };
  }

  _initAudioTree() {
    this.audioEpoch += 1;
    this.audioRootAbort = new AbortController();
    const link = (parent, child) => {
      if (parent.signal.aborted) { child.abort(parent.signal.reason); return; }
      parent.signal.addEventListener('abort', () => child.abort(parent.signal.reason), { once: true });
    };
    if (this.sessionAbort) link(this.sessionAbort, this.audioRootAbort);
    for (const k of Object.keys(this.stageAborts)) {
      this.stageAborts[k] = new AbortController();
      link(this.audioRootAbort, this.stageAborts[k]);
    }
  }

  registerTrack(track) {
    if (track && typeof track.stop === 'function') {
      if (!this.audioEnabled) {
        try { track.stop(); } catch {}
        return;
      }
      this.activeTracks.add(track);
    }
  }

  setAudioProcessingEnabled(enabled) {
    const next = Boolean(enabled);
    if (next === this.audioEnabled) return { changed: false, audioEpoch: this.audioEpoch, audioEnabled: this.audioEnabled };
    this.audioEnabled = next;
    if (!next) {
      this.audioEpoch += 1;
      try { this.audioRootAbort?.abort('audio_processing_disabled'); } catch {}
      for (const ac of Object.values(this.stageAborts)) {
        try { ac?.abort('audio_processing_disabled'); } catch {}
      }
      for (const track of this.activeTracks) {
        try { track.stop(); } catch {}
      }
      this.activeTracks.clear();
      return { changed: true, audioEpoch: this.audioEpoch, audioEnabled: false };
    }
    if (this.sessionAbort && !this.sessionAbort.signal.aborted) {
      this._initAudioTree();
    }
    return {
      changed: true,
      audioEpoch: this.audioEpoch,
      audioEnabled: true,
      audioSignal: this.audioRootAbort?.signal || null
    };
  }

  isAudioEpochCurrent(epoch) {
    return this.audioEnabled && epoch === this.audioEpoch && !this.audioRootAbort?.signal?.aborted;
  }

  stopSession(reason = 'stopped') {
    this.sessionEpoch += 1;
    this.audioEpoch += 1;
    try { this.sessionAbort?.abort(reason); } catch {}
    try { this.audioRootAbort?.abort(reason); } catch {}
    for (const track of this.activeTracks) {
      try { track.stop(); } catch {}
    }
    this.activeTracks.clear();
  }
}
