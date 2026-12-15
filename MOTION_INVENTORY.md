# Lingo — Project Silk Motion Inventory (`MOTION_INVENTORY.md`)

1. **Typography (`Ready to Translate`)**: Gaussian cursor-proximity magnetic letter-lift (`typography-engine.mjs`, `dt`-independent exponential smoothing, `alpha = 1 - exp(-dt / 52)`). Zero shake/wobble.
2. **Main Navigation (`Silk Flow`)**: Coordinated simultaneous cross-flow (`transition-engine.mjs`, `540ms`) animating real live `.route-view` DOM nodes without ID-stripping clones, zero blank frames, zero shell resize (`400x600`).
3. **Nested Navigation (`Container Transform`)**: Forward (`560ms`) and two-track opaque Obsidian Reverse (`500ms`, `z-index: 4`) contracting back into the live source trigger rect (`Silk Flow` fallback when trigger scrolled out of view).
4. **Tab Navigation (`Floating Capsule`)**: Sliding `.floating-capsule` (`500ms`) + pane-scoped `scale(0.97 -> 1)` / `blur(2px -> 0)`.
5. **Icons (`Pearl Bloom`)**: 3-layer separation (un-transformed `.ic-slot` anchor, diffused behind-icon `.ic-slot::before` radial aura driven by `--pearl`, razor-sharp `z-index: 1` foreground `<svg>` with zero `drop-shadow` blur).
6. **Buttons (`Liquid Ripple`)**: Clipped radial optical wave (`silk-controls.mjs`, `650ms`, max 2 rings).
7. **Toggles (`Liquid Stretch`)**: 4-layer separation — Track (`.ob-switch` with `--sw-travel: 16px` standard / `14px` `.play-cell`), Position (`.ob-switch-thumb`), Interruptible WAAPI Shape (`.ob-switch-pill` reading live `transform` matrix on mid-flight toggle, `scaleX(1.38) scaleY(0.90) -> 1`, `380ms`), and Glow.
8. **Sliders (`Liquid Thumb`)**: `24x17px` capsule thumb + live `.silk-range-bubble`.
9. **Search & Inputs (`Illuminated Search`)**: Proximity + focus pearl border illumination (`400ms`), sharp search lens icon.
10. **Dropdowns & Tooltips (`Silk Unfold`)**: Top-down unfold with interruptible animation cancellation.
11. **Scroll (`Silk Reveal`)**: `IntersectionObserver` (`12px -> 0`, `opacity 0 -> 1`, `450ms`).
12. **Exact Mode Electricity**: `1550ms` 4-phase branching SVG discharge synced ONLY with `assets/exact-mode-ignition.mp3`.
