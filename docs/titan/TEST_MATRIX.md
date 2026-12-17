# CaptionFlow TITAN 2.0 — Verification Test Matrix

## 1. Automated Node Test Suite (`node --test *.test.mjs`)

- **Command Executed:** `cd "/Users/mohitmina/Documents/cli google/lingo" && node --test *.test.mjs`
- **Result:** `215` tests total, `215` passed, `0` failed, `0` cancelled, `0` skipped (`duration_ms: 1467.48`).
- **Covered Test Modules:**
  - `cleanup-permissions.test.mjs`: UPFRONT host permissions, clean secret scan, zero legacy strings.
  - `core.test.mjs`, `update-notice.test.mjs`: `normalizeSettings` migration (`-750` unset `delayMode` -> `'auto'`, `-3000..+3000` clamping), `usesGroqAudio` (`audioProcessingEnabled: false` enforcement).
  - `exact-dash.test.mjs`, `exact-direct.test.mjs`, `exact-hls.test.mjs`, `exact-mse.test.mjs`, `exact-segments.test.mjs`, `exact-subs-parser.test.mjs`: DASH/HLS/Direct/MSE/Segment audio demuxing, video byte discard, VTT/SRT/TTML/ASS parsing.
  - `exact-upgrades.test.mjs`, `persistence-rewind.test.mjs`, `player-config.test.mjs`, `media-sniff.test.mjs`: Normal Mode non-gated exact prep, IndexedDB `1,000`-track Vault persistence, partial save/restore.
  - `ui-audit.test.mjs`, `phase3-living-glass.test.mjs`: Obsidian typography/layout/CSS rules (`0 !important`, `0 transition: all`, composited keyframes, `reduced-motion`).
  - `titan-2.test.mjs`: Unicode BOM decoding (`UTF-16LE/BE`), 6 added subtitle parsers (`SBV`, `LRC`, `SAMI`, `MicroDVD`, `MPL2`, `TimedJSON`), external identity verification + canonical `verifiedTimingLock`, `GlobalResourceController` (`8/6/14`), `SingleFlightCoordinator`, `ProviderHealthMonitor`, `scoreAudioCandidate`, `atomicVerifiedSubtitleHandover`, `AudioProcessingShutdownController`, `TimestampCorrectionLedger` sign convention, `AdDiscontinuityEpochTracker`, branding, Liquid Capsule / Crimson CTA / Reverse Unfold wiring.

## 2. Browser Verification Matrix

| Browser | Environment | Test Scope Verified | Outcome |
| --- | --- | --- | --- |
| Brave Browser | `/Applications/Brave Browser.app/Contents/MacOS/Brave Browser` (`--headless=new --load-extension`) | Extension boot, 0 console/page errors, CaptionFlow branding, enabled Crimson Magnetic Lift (`maxLift: 4px`, play icon `rotate(12deg) scale(1.09)`, clean reset), Liquid Capsule (`#bottomDock`, `#sesSubtabs`, `#libMainTabs`; Studio excluded), Reverse Silk Unfold + Esc + rapid reopen, Session & Library multi-selection, Source Intelligence + Master Audio OFF invariance, `-3000..+3000` (`50ms` step) Auto slider, local `<video>` offline Vault replay (`offline-cached`, `"Offline Vault Line One"`, `Synced · Cached` without Gemini key) | **PASS** |
| Google Chrome `159.0.8154.60` | `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome` (`--headless=new`) | Local HTTP DOM & CSS surface verification (`brand: "CaptionFlow"`, 3 Liquid Capsule targets + Studio exclusion, `-3000..+3000` step `50`, `#setSourceMode`, `#setMasterAudioSwitch`) | **PASS (Surface); CLI `--load-extension` blocked by Chrome 159 binary** |
