# Lingo — Motion Harmony & Final Interaction Polish QA Report (`QA_REPORT.md`)

## 1. Automated Node Test Suite (`node --test *.test.mjs`)
- Executed after final code edits: `211 / 211` passing (`0` failed, `0` skipped), enforcing optical glow separation, Sync & Timing removal with active Manual offset preservation, Chromatic Flow zero movement, Floating Capsule invariants, Exact Mode branching lightning, and CSS compositor rules.

## 2. Brave Browser Verification (`qa_silk_harmony.py`)
- **Environment**: Brave Browser (`/Applications/Brave Browser.app/Contents/MacOS/Brave Browser`, `--headless=new`, unpacked MV3 extension, `400x600`, `deviceScaleFactor=2`).
- **Test A (Resting Interface & Zero Permanent/Ordinary Glow)**: With `AI dubbing` ON and pointer outside (`-10, -10`), `.ic-slot` `::before` `content !== 'none'` appeared ONLY on `sparkles` (`dubBeforeOpacity: "0"`, `dubPearlVar: ""`), `dockActiveBeforeContent: "none"`.
- **Test B (Shared Cursor Ambient Light)**: `#ambientCursorField` `data-active="1"`, `opacity: "1"`, accurate pointer follow (`355px, 210px`).
- **Test C & E (Ordinary Icons & Auto-detect Globe)**: `volume2`, `captions`, `languages`, `layers`, `folder`, and `globe` all reported `iconHot: "1"`, `pearlHot: null`, `beforeContent: "none"`, `svgFilter: "none"`, and active semantic transforms.
- **Test D (AI Dubbing Star Exception)**: On approach: `pearl: "1.000"`, `pearlHot: "1"`, `iconHot: "1"`, `beforeOpacity: "0.987"`, `beforeSize: "38pxx38px"`, `subTransform: matrix(1.305, ...)`, `rayOp: "0.987"`, `svgFilter: "none"`. After exit: `pearl: ""`, `pearlHot: null`, `beforeOpacity: "0"`.
- **Test F & G (Liquid Glass Segmented Nav)**: `#viewSession .subtabs` (`midDelta: -46.94`, `fillTransform: matrix(1.01789, 0, 0, 1, 0, 0)`, `activeBg: "none"`, `capsuleCount: 1`) settled at `leftDelta: 0`, `widthDelta: 0`, and rapid 5-tab interrupt settled at `leftDelta: 0`, `activeId: "sesTabLive"`. `#viewStudio .studio-tabs` (`position`, `advanced`, `text`, `look`) settled with `leftDelta: 0`, `widthDelta: 0`, `count: 1`.
- **Test H (Sync & Timing Removal + Manual Offset Preserved)**: `sesAutoSyncCount: 0`, `setAutoSyncCount: 0`, `setRowSyncCount: 0`, `setSubSyncCount: 0`; `sesDelayEnabled: true`, `sesDelayInitial: "-0.75s"`, shifted to `"-1.5s"`, reset back to `"-0.75s"`; Settings Captions & Engine `#setDelayVal: "-0.75s"`; `#sesResetDelayBtn` verified `26x26px` rounded button (`flex: none`).
- **Test I & J (Studio & Library Transitions)**: Studio reverse close showed `proxyExists: true`, `proxyOpacity: "0.955"`, `homeVisible: true`, and settled cleanly (`leftoverProxies: 0`, `exitingLeftover: 0`, `visibleRoutes: ["viewHome"]`); Library opening & post-scroll/search reverse close showed `openProxy: true` and `reverseProxy: true`.
- **Test K (Settings Icons)**: All 8 Settings row icons (`setRowLanguages`, `setRowGemini`, `setRowGroq`, `setRowAudio`, `setRowStudio`, `setRowCaptionsEngine`, `setRowCompanion`, `setRowPrivacy`) reported `beforeContent: "none"`, `svgFilter: "none"`, and active transforms.
- **Test L & M (Chromatic Flow, Single Sound, Perf, Reduced Motion, Errors)**: `maxDx: 0.0`, `maxDy: 0.0`, `allTransformNone: true`, `coloredGlyphs: 16`; `non_exact: 0`, `exact_on: [bufferSource]`, `exact_off: 0`; `avgFrameMs: 33.33`, `maxFrameMs: 33.4`; reduced motion `ambientDisplay: "none"`, `hotPearl: 0`, `charSpansColored: 0`; `console_errors: []`, `page_errors: []`.

## 3. Reloading in Brave
1. Open `brave://extensions`.
2. Locate **Lingo** (`manifest.json` in `/Users/mohitmina/Documents/cli google/lingo`) and click the **Reload** circular icon (or Load unpacked if adding fresh).
3. Reopen the Lingo popup to apply all updated HTML, CSS, ES modules, and assets.
