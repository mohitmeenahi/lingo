# Lingo — Final Precision Refinement QA Report (`QA_REPORT.md`)

## 1. Automated Node Test Suite (`node --test *.test.mjs`)
- Verified `211 / 211` tests pass (`0` failed, `0` skipped), covering static CSS/HUD safety (`ui-audit.test.mjs`) and Project Silk / Chromatic Flow / Floating Capsule / Electric Blue lightning / single-sound invariants (`phase3-living-glass.test.mjs`).

## 2. Brave Headless Browser Verification (`qa_silk_refinement.py`)
- **Environment**: Brave Browser (`/Applications/Brave Browser.app/Contents/MacOS/Brave Browser`, `--headless=new`, unpacked extension loaded, `400x600`, `deviceScaleFactor=2`).
- **Test A (Restored Icons, AI Dubbing Starlight & Vector Sharpness)**:
  - **AI Dubbing (`[data-icon="sparkles"]`)**: `pearl: 1.000`, `pearlHot: "1"`, `iconHot: "1"`, `beforeSize: 38pxx38px`, `beforeOpacity: 1`, `subTransform: matrix(1.31769, 0, 0, 1.31769, 1.58845, -1.58845)`, `rayOpacity: 0.992781`, `svgFilter: "none"`, `slotTransform: "none"`.
  - **Original Captions (`captions`)**: Hovering far toggle `#mixOriginalCaptions` kept icon quiet (`pearlHot: null, iconHot: null`); direct icon/label hover activated `iconHot: "1"` with `ic-cc-l1` shift (`1.75px`) and crisp SVG scale (`1.156`).
  - **Original Audio (`volume2`) & Captions Studio (`layers`)**: Both activated (`iconHot: "1"`) with staggered wave expansion (`3.5px`) and `16deg` tilted layers (`topTransform: -2.92px`).
  - **Sharpness Audit**: `#exactInfoBtn` measured `[20, 20]` (`svgFilter: "none"`, `svgTransform: "none"`); `#homeVoiceSampleBtn` measured `[26, 26]` (`svgFilter: "none"`); `#primaryActionBtn` Play SVG had zero filter blur.
- **Test B (Stationary Blue Chromatic Flow Typography)**:
  - Hovering `#homeStatusText` (`Ready to translate`) and Playback labels produced `maxDx: 0.0`, `maxDy: 0.0`, `allInline: true`, `allTransformNone: true` across all glyphs while interpolating 14 status glyphs & 13 playback glyphs into blue (`rgb(145, 206, 255)`), cleanly settling back to `remainingInlineColors: 0`, `activeAttr: null` on exit.
- **Test C–E (Floating Capsule Segmented Navigation)**:
  - `#viewSession .subtabs`: `capsuleReady: "1"`, `capsuleCount: 1`, active button background `rgba(0, 0, 0, 0)` / `backgroundImage: "none"`, settled at `leftDelta: 0`, `widthDelta: 0`, and rapid 4-click interruption settled cleanly at `capsuleCount: 1, leftDelta: 0, widthDelta: 0`.
  - `#viewStudio .studio-tabs` (`Look` / `Position` / `Text` / `Advanced`): `capsuleReady: "1"`, `capsuleCount: 1`, `activeBgImage: "none"`, `leftDelta: 0` & `widthDelta: 0` across all tabs and after rapid multi-tab interruption.
  - `#libMainTabs` (`leftDelta: 0.07`) and `#setSubApi .subtabs` (`leftDelta: 0`): single pill indicator verified cleanly.
- **Test F (Exact Mode Electric Blue Branching Lightning & Single Sound)**:
  - Circle rings removed (`rings: 0`). Multi-layer channels active cleanly across phases (`140ms`: `burst: true, ambOp: 0.929, ch1Op: 1`; `480ms`: `burst: true, ambOp: 0.939, ch1Op: 0.941, ch4Op: 0.6, ch6Op: 0.991`; `920ms`: `burst: true, ambOp: 0.762, ch1Op: 0.78, ch4Op: 0.866, ch6Op: 0.98`; `1280ms`: `burst: true, ambOp: 0.42, ch6Op: 0.387`; `1720ms`: `burst: false, ambOp: 0`).
  - Audio audit: `non_exact: 0`, `exact_on: [{"kind": "bufferSource"}]`, `exact_off: 0`.
- **Test G, Performance, Reduced Motion & Errors**:
  - Ambient spotlight (`active: "1", opacity: "1"`), Studio preset parallax (`panX: -0.469, panY: -0.469`), Reverse Container Transform (`exiting: true, reverseTop: true, homeVisible: true`), Liquid Stretch toggles (`stretching: true`) all preserved.
  - Headless sweep frame pacing: `avgFrameMs: 33.33`, `maxFrameMs: 33.4`; reduced motion disabled ambient spotlight (`display: "none"`), pearl (`0`), transforms (`0`), and text recoloring (`0`); `console_errors: []`, `page_errors: []`.
