# Lingo Living Glass 4.2 — Exact Mode Audio & Sound Asset Reference

## 1. Exact Mode Ignition Audio (`S01`)
- **Supplied User Source File:** `/Users/mohitmina/Downloads/2 Ui Futuristic.mp3` (originally sourced from `https://muse.ai`, verified locally cleanly via `ffprobe` & `shasum -a 256`)
- **Extension Bundled Copy:** [`assets/exact-mode-ignition.mp3`](file:///Users/mohitmina/Documents/cli%20google/lingo/assets/exact-mode-ignition.mp3) (original Downloads file preserved untouched)
- **Verified Audio Properties:**
  - Codec: `mp3` (`MP3 (MPEG audio layer 3)`)
  - Sample Rate: `48000 Hz`
  - Channels: `2` (`stereo`)
  - Duration: `0.980000s`
  - Bitrate: `192000 bps`
  - Byte Size: `24813` bytes
  - SHA-256 Digest (identical on source & copy): `e05ed6f91ccb5ae92d091b9abc7fce6f0d35d683061162de95bb3434c44dc060`
- **Browser Load & Execution Verification:** `fetch(chrome.runtime.getURL('assets/exact-mode-ignition.mp3'))` resolved `HTTP 200`, `24813` bytes in headless Brave with zero errors; node crypto test enforces size + SHA-256 match.
- **Trigger Policy:** Plays strictly once (`gain: 0.34`, priority `10`) when user explicitly toggles Exact Mode `OFF -> ON` and state toggle succeeds; silent on hover, mount, background sync, and `ON -> OFF`.
- **Licensing Note for Public Redistribution:** Because `2 Ui Futuristic.mp3` was supplied directly from the user's Downloads folder (`muse.ai`), verify the original pack/source license terms before distributing packaged extension builds publicly.

---

## 2. Synthesized Sonic Intelligence Events (`S02–S16`)
Implemented in [`sound-manager.mjs`](file:///Users/mohitmina/Documents/cli%20google/lingo/sound-manager.mjs) using zero external downloads via native Web Audio API (`OscillatorNode` + `GainNode` harmonic envelopes — MIT extension code, self-contained & MV3 CSP `'self'` safe):
- `S02 starlightOn`, `S03 starlightOff`, `S04 launch`, `S05 toggleOn`, `S06 toggleOff`, `S07 audioWaveOn`, `S08 captionOn`, `S09 timingSync`, `S10 photonSweep`, `S11 studioUnfold`, `S12 archiveOpen`, `S13 confirm`, `S14 reset`, `S15 error`, `S16 downloadComplete`.
- Previous Phase 4 temporary fallback WAV (`assets/exact-electric.wav`) remains in `assets/` solely for backward unit test compatibility, unused by default runtime (`EXACT_CANDIDATES = ['assets/exact-mode-ignition.mp3']`).
