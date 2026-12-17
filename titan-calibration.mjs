/**
 * titan-calibration.mjs — TITAN 2.0 Precision Timeline Architecture:
 * - Adaptive Automatic Calibration default ('auto', replacing fixed -0.75s)
 * - Timestamp Correction Ledger (single-application guarantee)
 * - Verified External Subtitle canonical timestamp lock (§77, §141)
 * - Non-oscillating Drift Detection & Smoothing (§§137–142)
 * - Ad / Discontinuity Timeline Epoch Tracker (§148)
 * - Render Measurement Breakdown Recorder (§145)
 */

export const MANUAL_OFFSET_MIN_MS = -3000;
export const MANUAL_OFFSET_MAX_MS = 3000;
export const MANUAL_OFFSET_STEP_MS = 50;
export const ADAPTIVE_MAX_DRIFT_MS = 650;
export const DRIFT_EVIDENCE_THRESHOLD_MS = 80;
export const DRIFT_MIN_CONFIDENCE = 0.7;

export function clampManualOffsetMs(ms) {
  const num = Number(ms);
  if (!Number.isFinite(num)) return 0;
  const clamped = Math.max(MANUAL_OFFSET_MIN_MS, Math.min(MANUAL_OFFSET_MAX_MS, num));
  return Math.round(clamped / MANUAL_OFFSET_STEP_MS) * MANUAL_OFFSET_STEP_MS;
}

/**
 * Timestamp Correction Ledger (§134):
 * Tracks every timing adjustment layer explicitly and prevents duplicate application.
 * Positive adjustment delays subtitle display; negative advances display.
 */
export class TimestampCorrectionLedger {
  constructor() {
    this.layers = {
      containerOffsetMs: 0,
      encoderDelayMs: 0,
      segmentMappingMs: 0,
      forcedAlignmentMs: 0,
      driftCorrectionMs: 0,
      manualOffsetMs: 0
    };
    this.appliedTags = new Set();
    this.verifiedLocked = false;
  }

  setVerifiedLock(locked) {
    this.verifiedLocked = Boolean(locked);
  }

  recordLayerOnce(tag, layerName, valueMs) {
    if (!(layerName in this.layers)) return false;
    if (tag && this.appliedTags.has(tag)) return false;
    const val = Number(valueMs);
    if (!Number.isFinite(val)) return false;
    if (tag) this.appliedTags.add(tag);
    this.layers[layerName] = val;
    return true;
  }

  setManualOffset(ms, { mode = 'auto' } = {}) {
    if (this.verifiedLocked || mode === 'locked') {
      this.layers.manualOffsetMs = 0;
      return 0;
    }
    if (mode !== 'manual') {
      this.layers.manualOffsetMs = 0;
      return 0;
    }
    this.layers.manualOffsetMs = clampManualOffsetMs(ms);
    return this.layers.manualOffsetMs;
  }

  /**
   * Computes net display delay/advance shift in seconds to pass to CueStore.cueAt(t, { shift }).
   * Positive delayMs delays display -> lookup earlier media time (negative shift added to t).
   * Negative delayMs advances display -> lookup slightly ahead media time (positive shift added to t).
   */
  effectiveRenderShiftSec({ delayMode = 'auto', manualDelayMs = 0, intervalLocked = false } = {}) {
    if (this.verifiedLocked || intervalLocked || delayMode === 'locked') {
      return 0;
    }
    const autoCorrMs = this.layers.forcedAlignmentMs + this.layers.driftCorrectionMs;
    const manualMs = delayMode === 'manual' ? clampManualOffsetMs(manualDelayMs) : 0;
    const netDelayMs = Math.max(
      MANUAL_OFFSET_MIN_MS,
      Math.min(MANUAL_OFFSET_MAX_MS, autoCorrMs + manualMs)
    );
    return -(netDelayMs / 1000);
  }

  snapshot() {
    return {
      verifiedLocked: this.verifiedLocked,
      layers: { ...this.layers },
      appliedTags: [...this.appliedTags]
    };
  }
}

/**
 * Adaptive Automatic Calibration Engine (§§137–138, §142):
 * Computes bounded non-oscillating timing corrections ONLY when real alignment/drift evidence
 * exceeds threshold & confidence gates. Never blindly shifts without evidence.
 */
export class AdaptiveCalibrationEngine {
  constructor() {
    this.currentDriftMs = 0;
    this.confidence = 0;
    this.samples = 0;
    this.lastUpdatedAt = 0;
  }

  reset() {
    this.currentDriftMs = 0;
    this.confidence = 0;
    this.samples = 0;
    this.lastUpdatedAt = 0;
  }

  observeAlignment({ measuredOffsetMs = 0, confidence = 0, verifiedLocked = false, isAdBreak = false } = {}) {
    if (verifiedLocked || isAdBreak) return { applied: false, driftMs: this.currentDriftMs, reason: 'locked_or_ad' };
    const conf = Number(confidence) || 0;
    const obs = Number(measuredOffsetMs) || 0;
    if (!Number.isFinite(obs) || conf < DRIFT_MIN_CONFIDENCE) {
      return { applied: false, driftMs: this.currentDriftMs, reason: 'insufficient_confidence' };
    }
    if (Math.abs(obs) < DRIFT_EVIDENCE_THRESHOLD_MS && this.samples === 0) {
      return { applied: false, driftMs: this.currentDriftMs, reason: 'within_tolerance' };
    }
    // EWMA damping avoids oscillation and sudden jumps (§138)
    const alpha = Math.min(0.35, 0.15 + conf * 0.2);
    const bounded = Math.max(-ADAPTIVE_MAX_DRIFT_MS, Math.min(ADAPTIVE_MAX_DRIFT_MS, obs));
    const candidate = this.samples === 0 ? bounded * 0.65 : this.currentDriftMs * (1 - alpha) + bounded * alpha;
    // Hysteresis: ignore jitter smaller than 25ms once calibrated
    if (this.samples > 0 && Math.abs(candidate - this.currentDriftMs) < 25) {
      return { applied: false, driftMs: this.currentDriftMs, reason: 'hysteresis_hold' };
    }
    this.currentDriftMs = Math.round(candidate);
    this.confidence = Math.max(this.confidence, conf);
    this.samples += 1;
    this.lastUpdatedAt = Date.now();
    return { applied: true, driftMs: this.currentDriftMs, reason: 'calibrated' };
  }
}

/**
 * Ad & Discontinuity Timeline Epoch Tracker (§148):
 * Prevents main-video captions from rendering during unrelated ad playback or source swaps.
 */
export class AdDiscontinuityEpochTracker {
  constructor() {
    this.epoch = 1;
    this.isAdBreak = false;
    this.mainSrc = '';
    this.mainDuration = 0;
  }

  observeMedia({ src = '', duration = 0, adPlaying = false } = {}) {
    let changedEpoch = false;
    const dur = Number(duration) || 0;
    if (adPlaying && !this.isAdBreak) {
      this.isAdBreak = true;
      return { isAdBreak: true, epoch: this.epoch, changedEpoch: false };
    }
    if (!adPlaying && this.isAdBreak) {
      this.isAdBreak = false;
      this.epoch += 1;
      changedEpoch = true;
    }
    if (src && this.mainSrc && src !== this.mainSrc) {
      // Detect short ad replacement clip vs main feature duration
      if (this.mainDuration > 90 && dur > 0 && dur < 65) {
        this.isAdBreak = true;
        return { isAdBreak: true, epoch: this.epoch, changedEpoch };
      }
      this.mainSrc = src;
      this.mainDuration = dur || this.mainDuration;
      this.epoch += 1;
      changedEpoch = true;
    } else if (!this.mainSrc && src) {
      this.mainSrc = src;
      this.mainDuration = dur;
    } else if (dur > this.mainDuration) {
      this.mainDuration = dur;
    }
    return { isAdBreak: this.isAdBreak, epoch: this.epoch, changedEpoch };
  }
}

/**
 * Actual Visible Timing Measurement Recorder (§145).
 */
export class RenderMeasurementRecorder {
  constructor(limit = 50) {
    this.limit = limit;
    this.samples = [];
  }

  record({ recognitionCompleteAt = 0, cueReadyAt = 0, scheduledPresentAt = 0, domUpdateAt = 0, visiblePaintAt = 0, alignmentErrorMs = null } = {}) {
    this.samples.push({
      recognitionCompleteAt,
      cueReadyAt,
      scheduledPresentAt,
      domUpdateAt,
      visiblePaintAt,
      renderDelayMs: visiblePaintAt && domUpdateAt ? Math.max(0, visiblePaintAt - domUpdateAt) : null,
      alignmentErrorMs: Number.isFinite(Number(alignmentErrorMs)) ? Number(alignmentErrorMs) : null
    });
    if (this.samples.length > this.limit) this.samples.shift();
  }

  summary() {
    const valid = this.samples.filter((s) => s.renderDelayMs !== null);
    const meanRenderDelayMs = valid.length
      ? Math.round((valid.reduce((a, b) => a + b.renderDelayMs, 0) / valid.length) * 10) / 10
      : 0;
    return { count: this.samples.length, meanRenderDelayMs };
  }
}
