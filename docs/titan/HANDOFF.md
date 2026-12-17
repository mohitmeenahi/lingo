# CaptionFlow TITAN 2.0 — Final Engineering Handoff

**Repository:** `/Users/mohitmina/Documents/cli google/lingo`  
**Branch:** `project-silk`  
**Baseline Tag / Branch:** `checkpoint/pre-captionflow-titan2` (`6db802e`)

## What Was Delivered

1. **Brand & Mode Naming Migration:** Rebranded visible strings across `manifest.json` (`short_name: "CaptionFlow"`), all 51 `_locales/*/messages.json` (`CaptionFlow — Every Word in Sync.`), HTML views, guides, and controllers while keeping IndexedDB database/storage compatibility identifiers (`lingo-exact-v1`, `exactPrepEnabled`, `lingo-subtitle-host`) intact. Migrated `Exact Mode` -> `Precision Mode` and `Retry Exact` -> `Retry Precision`.
2. **Scoped Obsidian UI Refinements:**
   - **Crimson Magnetic Lift** scoped exclusively to `#primaryActionBtn:not(.is-stop)` (verified `maxLift: 4px`, play icon `rotate(12deg) scale(1.09)`, `#FF525D` crimson rim/glow, crisp sky-blue reset on leave).
   - **Liquid Capsule** (`560ms`, `1.09–1.12` stretch token, `#709FDA -> #315B90` gradient) strictly scoped to `#bottomDock`, `#sesSubtabs`, and `#libMainTabs` (`#viewStudio .studio-tabs` preserved unchanged).
   - **Reverse Silk Unfold** (`340ms`, `scaleY(0.06)`) on dropdown/modal closes, remaining mounted until animation finishes and interruptible on rapid reopen.
   - **Saved Captions Multi-Selection** implemented in both Session -> Saved and Library -> Saved (`Select`, checkboxes, filtered `Select all`, `Clear`, `Done`, bulk export ZIP/SRT, shared-audio-safe confirmed bulk delete, responsive wrapping bar).
3. **TITAN 2.0 Source Intelligence, Master Audio OFF & Orchestrator:**
   - Created `titan-sources.mjs`, `titan-orchestrator.mjs`, `titan-calibration.mjs`, `docs/titan/SOURCE_REGISTRY.md`.
   - Added UTF-16LE/BE BOM decoding, 6 new subtitle parsers (`SBV`, `LRC`, `SAMI`, `MicroDVD`, `MPL2`, `TimedJSON`), L5 identity/coverage verification, and canonical `timingLocked` support.
   - Wired compact **Source Intelligence** (`Smart Auto` / `Speed` / `Accuracy` / `Manual` + **Master Audio Processing** toggle) into Settings (`popup.html` & `options.html`), `background.js`, and `offscreen.js`, guaranteeing Master Audio OFF halts all tabCapture/audio/Whisper work cleanly without breaking subtitles/Vault or being overridden by Precision Mode.
4. **Precision Timeline, `rVFC` Clock, Normal Mode Parity & Offline Vault:**
   - Replaced legacy `-750ms` hardcoded lead default with `'Auto'` (`delayMode: 'auto'`, `delayMs: 0`) and updated manual slider bounds to `-3000..+3000` step `50ms` across all views (`popup.html`, controllers, `content.js`, `core.mjs`, `exact-engine.js`).
   - Upgraded `content.js` to `HTMLVideoElement.requestVideoFrameCallback` + media events + ad break suppression (`detectAdPlayback`).
   - Enabled Normal Mode (`exactPrepEnabled: false`) to run subtitle discovery, durable partial IndexedDB commits, and offline Vault replay (`offline-cache-lookup` -> `status: 'offline-cached'`).

## Optional Follow-Up When User Uploads Mark #10 Artwork

Because the Google Drive link (`13hqy8lgC7XBNUBNvf_UBHtJy_OaUrA9y`) required user authentication, the existing icons were preserved safely. Once `01_Final_Logo_Reference.png` is shared or placed locally, replace `icons/icon16.png`, `icons/icon32.png`, `icons/icon48.png`, `icons/icon128.png`, and `assets/lingo-logo.png` / `assets/logo.svg` in place (`manifest.json` icons paths remain unchanged).
