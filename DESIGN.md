# Lingo Living Glass 4.2 — Hyper-Reactive Architecture & Preservation Design

**Branch:** `phase42-living-glass`  
**Rollback Checkpoint:** `checkpoint/pre-phase42` (`7df3de4`)  
**Target Environment:** Chromium / Brave MV3 Extension (`400x600` popup + full extension pages)

---

## 1. Non-Negotiable Preservation Commitments
Living Glass 4.2 refines motion, typography, cursor optics, transitions, and sound strictly on top of Lingo's approved Obsidian Liquid Glass interface:
- Preserved `#080f1c`–`#101d30` palette, translucent glass cards, `400x600` geometry, dock structure (`Home`, `Session`, `Settings`), Clean/Cinema/Anime thumbnails (`assets/look-*.jpg`), Caption Studio preview stage, Exact Mode electricity & `(i)` tooltip (`overflow: visible`), Settings structure, and all translation/transcription/extraction/dubbing/cache pipelines.
- **Play Icon Optical Centering Fixed:** [`popup.css`](file:///Users/mohitmina/Documents/cli%20google/lingo/popup.css) aligns `.cta-icon` (`17x17` `inline-flex` center, `line-height: 0`) alongside `.cta-label` (`inline-flex`, `line-height: 1.1`), reducing play-to-text vertical delta to **`0px`** (`ctaDiff: 0px`, measured in Brave).
- **Zero CSP/Layout Violations:** Strictly `'self'` ES modules, zero `transition: all`, zero `!important`, zero layout-thrashing `@keyframes`, full `@media (prefers-reduced-motion: reduce)` fallbacks.

---

## 2. Core Interaction Modules
1. **Photon Flash Engine ([`photon-flash.mjs`](file:///Users/mohitmina/Documents/cli%20google/lingo/photon-flash.mjs) + [`transition-engine.mjs`](file:///Users/mohitmina/Documents/cli%20google/lingo/transition-engine.mjs)):** Reusable `PhotonFlashTransition` extracted from the `Live Telemetry -> Saved Captions` sweep and upgraded cleanly for symmetrical bidirectional `Home <-> Session`, `Home <-> Settings`, and lighter optical tab transitions.
2. **Universal Reactive Typography ([`typography-engine.mjs`](file:///Users/mohitmina/Documents/cli%20google/lingo/typography-engine.mjs)):** Signature `GlyphRipple` across 11 key labels + delegated `ElasticLift`, `ChromaticSweep`, `NumericPulse`, `SignalRipple`, `StarlightText`, `ElectricText`, `ArchiveLift`, `PrecisionText`, `OpticalFocus`, `WarningBloom`, and `SoftFocus` across all popup routes, modals, and full pages.
3. **5-Layer Global Cursor Intelligence ([`motion-tracker.mjs`](file:///Users/mohitmina/Documents/cli%20google/lingo/motion-tracker.mjs)):** Centralized single-`rAF` tracker driving `#ambientCursorField`, per-surface reflections, parallax/magnetic vars, `24px` proximity rims, and `85ms` press compression across popup + `session.html` + `options.html` + `exact-guide.html`.
4. **Sonic Intelligence ([`sound-manager.mjs`](file:///Users/mohitmina/Documents/cli%20google/lingo/sound-manager.mjs)):** Integrates exact local [`assets/exact-mode-ignition.mp3`](file:///Users/mohitmina/Documents/cli%20google/lingo/assets/exact-mode-ignition.mp3) (`S01`) alongside synthesized futuristic electronic UI events `S02–S16` behind priority guards and strict hover/scroll/typing silence rules.
