# CaptionFlow TITAN 2.0 — Precision Timeline Specification

**Module:** `titan-calibration.mjs`, `core.mjs`, `exact-engine.js`, `content.js`

## 1. Design Principles & Non-Negotiable Guarantees

1. **No Arbitrary Permanent Offset:** The legacy `-750ms` hardcoded early shift is retired as a blind default. Default caption timing mode is `'auto'` (`delayMs: 0`, display label `Auto`), which introduces `0ms` offset unless verified drift calibration evidence exceeds `DRIFT_EVIDENCE_THRESHOLD_MS` (`80ms`) with confidence `>= 0.7`.
2. **Single-Application Guarantee (`TimestampCorrectionLedger`):** Timing adjustments (`containerOffsetMs`, `encoderDelayMs`, `segmentMappingMs`, `forcedAlignmentMs`, `driftCorrectionMs`, `manualOffsetMs`) are recorded once by tag inside `TimestampCorrectionLedger` so neither live updates nor seek events ever double-shift timestamps.
3. **Sign Convention (Canonical):**
   - `delayMs > 0` (`+0.05s .. +3.00s`): **delays** subtitle appearance (`lookupTime = mediaTime - delayMs / 1000`).
   - `delayMs < 0` (`-3.00s .. -0.05s`): **advances** subtitle appearance earlier (`lookupTime = mediaTime + |delayMs| / 1000`).
   - `delayMode: 'auto'` with `delayMs = 0`: uses adaptive non-oscillating EWMA drift correction (or `0` when evidence is absent).
   - Manual range: `-3000ms` to `+3000ms` in `50ms` (`0.05s`) steps; Reset restores `{ delayMode: 'auto', delayMs: 0 }`.
4. **Canonical Verified Subtitle Lock (`timingLocked: true`):**
   - Native or IMDb-verified external subtitles whose timing passes verification lock their canonical timestamps (`verifiedTimingLock === true`).
   - When locked, manual slider input is disabled, the Session timing readout displays `Locked`, and `effectiveRenderShiftSec()` strictly returns `0`.
   - Exported `.srt` / `.vtt` tracks always write clean canonical media timestamps without rendering slider shifts.

## 2. Master Media Clock & `requestVideoFrameCallback`

- `content.js` binds directly to the active `<video>` element's `requestVideoFrameCallback` (`rVFC`) when supported and playing, reading `metadata.mediaTime` directly alongside media events (`play`, `playing`, `pause`, `seeking`, `seeked`, `ratechange`, `waiting`, `timeupdate`, `loadedmetadata`, `durationchange`, `ended`) and falling back to a `250ms` heartbeat when paused or running inside cross-origin iframe bridges (`source-bridge.js`).
- **Playback Speed Tolerance (`0.5x .. 2.0x`):** `rVFC` tracks real presented media time rather than wall clock elapsed guesses, keeping caption transitions aligned across variable speed changes.
- **Ad & Discontinuity Isolation (`AdDiscontinuityEpochTracker`):** `detectAdPlayback()` detects player ad states (`.ad-showing`, `.ad-interrupting`, `[data-ad-playing="true"]`) and suppresses main-feature subtitle rendering cleanly during ad breaks while preserving the main feature's timeline epoch.
