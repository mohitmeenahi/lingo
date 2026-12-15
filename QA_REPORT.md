# Lingo — Project Silk Regression Recovery QA Report (`QA_REPORT.md`)

## 1. Automated Node Test Suite (`node --test *.test.mjs`)
- Verified all `211 / 211` tests pass (`0` failed, `0` skipped) including `ui-audit.test.mjs` and `phase3-living-glass.test.mjs`.

## 2. Brave Headless Browser Verification (`qa_recovery.py`)
- **Environment**: Brave Browser (`/Applications/Brave Browser.app/Contents/MacOS/Brave Browser`, `--headless=new --disable-extensions-except=... --load-extension=...`, `400x600`, `deviceScaleFactor=2`).
- **Scenario A (Cursor Ambient Glow & Surface Illumination)**: `#ambientCursorField` `data-active="1"`, `opacity: 1` across empty space (`360px, 210px`) and cards/buttons (`--pointer-x/--pointer-y`).
- **Scenario B (Icon Proximity Coordinates)**: Hovering `#mixOriginalCaptions` toggle (`150px` away) kept `Original captions` unlit (`hot: null, pearl: ""`); approaching `Original captions` yielded `center: 1.000`, `left15: 0.823`, `up20: 0.707`, `far75: 0`; `svgFilter: "none"` everywhere.
- **Scenario C (`#exactInfoBtn` Circle & Sharpness)**: `20 x 20 px`, `equalSides: true`, `borderRadius: "50%"`, `btnTransform: "none"`, `svgFilter: "none"` under hover & rest.
- **Scenario D (Playback Sharpness)**: `#homeVoiceSampleBtn` `26 x 26 px` (`50%`), `<svg>` `12 x 12 px` (`filter: "none"`, `transform: "none"`), `Translate this video` `playAlignDeltaY: 0`.
- **Scenario E (`Liquid Stretch` Toggles)**: Mid-flight `scaleX(1.14) scaleY(0.96)`, rapid 5x interrupt settled at `translate3d(14px, 0, 0)`, circular `14 x 14 px` resting pill.
- **Scenario F (`Silk Flow`)**: Live exiting/entering views without ID-stripping clone jump, locked `400x600` shell.
- **Scenario G (Caption Preset Parallax)**: All tested presets on Home (`normal`, `cinema`, `anime`) and Captions Studio (`normal`, `cinema`, `anime`, `vintage`, `neon`) shifted smoothly (`-3.4px` -> `+3.2px` at `scale(1.07)`).
- **Scenario H (`Captions Studio` Reverse Container Transform)**: Elevated `z-index: 4` opaque sheet contracting smoothly back toward `#shortcutStudioBtn` (`studioOpacity: 0.985` at mid-travel, `proxies: 1`).
- **Scenario I–L (Interruption, Audio Lock, Perf, Reduced Motion, Errors)**:
  - Rapid 10-step interruption: `visibleRoutes: ["viewHome"]`, `exitingLeftover: 0`, `proxiesLeftover: 0`, `ripplesLeftover: 0`.
  - Audio audit: `non_exact: 0`, `exact_on: [bufferSource]`, `exact_off: 0`.
  - Frame timing: `avgFrameMs: 16.67`, `maxFrameMs: 16.7`.
  - Reduced motion: `ambientDisplay: "none"`, `hotPearl: 0`, `charSpansScaled: 0`.
  - Errors: `console_errors: []`, `page_errors: []`.
