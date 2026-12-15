# Lingo — Project Silk QA Report (`QA_REPORT.md`)

## Automated Node Test Suite (`node --test *.test.mjs`)
- **Result**: `211 / 211` passed (`0` failed, `0` skipped).
- **CSS Audit (`ui-audit.test.mjs`)**: Zero `!important`, zero `transition: all`, zero layout/paint keyframes.
- **Single-Sound Policy (`phase3-living-glass.test.mjs`)**: Verified `exactOn` (`assets/exact-mode-ignition.mp3`, SHA-256 `e05ed6f91ccb5ae92d091b9abc7fce6f0d35d683061162de95bb3434c44dc060`) plays only on explicit `OFF -> ON`; all other keys (`starlightOn`, `launch`, `toggleOn`, `toggleOff`, `confirm`, `reset`, `hover`, `tab`) return `false`.

## Brave Headless Playwright QA (Passes 1–5)
- **Pass 1 (Visual Fidelity)**: `play_icon_y_delta_px: 0`, `ready_char_count: 18`, `ready_active_on_hover: "1"`, unclipped `#exactTooltip`, crisp Obsidian Liquid Glass across all popup routes and secondary pages (`session.html`, `options.html`, `exact-guide.html`).
- **Pass 2 (Interaction Coverage)**: `floating_capsules_mounted: 4`, `switch_liquid_stretch_seen: true`, `slider_bubble_visible: true`.
- **Pass 3 (Performance & Interruption)**: `raf.avgFrameMs: 16.66` (`23` samples), `0` orphaned ghosts/proxies/ripples after rapid route interruption.
- **Pass 4 (Functional & Single-Sound Audit)**: `non_exact_audio_calls: 0`, `exact_on_burst_active: true`, `exact_on_audio_calls: 1` (`bufferSource`), `exact_off_audio_calls: 0`, `console_errors: []`, `page_errors: []`.
- **Pass 5 (Motion Captures)**: Saved `silk_home_to_session_flow.webm`, `silk_home_to_studio_container.webm`, and `silk_exact_ignition_1550ms.webm` plus screenshots in `project_silk_after/`.
