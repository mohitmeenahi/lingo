# Lingo — Project Silk Motion Inventory (`MOTION_INVENTORY.md`)

1. **Typography (`Ready to Translate`)**: Gaussian cursor-proximity magnetic letter-lift (`typography-engine.mjs`, `--silk-text-ms: 340ms`). Zero shaking/wobble.
2. **Main Nav (`Silk Flow`)**: Bidirectional vertical/fade cross-flow (`transition-engine.mjs`, `550ms`, incoming `+20px -> 0`, outgoing `0 -> -14px`, opposite on reverse).
3. **Nested Nav (`Container Transform`)**: Shared-element container morph (`transition-engine.mjs`, `650ms`) expanding trigger geometry & border-radius while background recedes to `scale(0.96)`.
4. **Tab Nav (`Floating Capsule`)**: Sliding translucent `.floating-capsule` (`500ms`) + incoming pane `scale(0.96 -> 1)` / `blur(3px -> 0)` & outgoing `scale(1 -> 1.02)`.
5. **Icons (`Pearl Bloom`)**: Proximity-driven (`58px` radius, `motion-tracker.mjs`, `360ms`) multi-layer pearl drop-shadow (`--pearl`) + `1.35px` lift.
6. **Buttons (`Liquid Ripple`)**: Clipped radial optical wave (`silk-controls.mjs`, `650ms`, max 2 active rings).
7. **Toggles (`Liquid Stretch`)**: Horizontal thumb stretch (`scaleX(1.5)` mid-glide -> `1`, `470ms`) on `.ob-switch` state clicks.
8. **Sliders (`Liquid Thumb`)**: `24x17px` glowing capsule thumb + real-time `.silk-range-bubble` above active thumb.
9. **Search & Inputs (`Illuminated Search`)**: Proximity + focus (`400ms`) pearl halo + `1.12x` search icon lens scale.
10. **Dropdowns & Tooltips (`Silk Unfold`)**: Top-down `scaleY(0.1 -> 1)` / `opacity 0 -> 1` (`430ms` open, `260ms` close).
11. **Scroll (`Silk Reveal`)**: `IntersectionObserver` (`12px -> 0`, `opacity 0 -> 1`, `450ms`) for offscreen blocks without re-animating telemetry.
12. **Exact Mode Electricity**: `1550ms` 4-phase branching SVG discharge (`icons.mjs`, `popup.css`) synced with `assets/exact-mode-ignition.mp3`.
