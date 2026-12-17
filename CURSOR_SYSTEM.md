# Lingo — Project Silk Cursor & Proximity System (`CURSOR_SYSTEM.md`)

- **Engine**: `motion-tracker.mjs` (recovered from `b77703b` / `checkpoint/pre-silk` and upgraded with stable anchor proximity).
- **Single-rAF Loop** (`16.67ms` avg / `16.7ms` max in Brave):
  - **Layer A (`#ambientCursorField`)**: Global ambient pointer spotlight (`138px` radial gradient at `--global-px`, `--global-py`) illuminating empty space and cards seamlessly (`display: none` under `prefers-reduced-motion`).
  - **Layers B & D (`SURFACE_SELECTOR`, `INTERACTIVE_SELECTOR`)**: Local specular reflection (`--pointer-x`, `--pointer-y`, `data-pointer-hot="1"`) and `24px` neighbor border glow (`data-near="1"`).
  - **Layer C (Caption Preset Parallax)**: Normalized pointer pan (`--pan-x`, `--pan-y`) with exponential smoothing (`tau = 78ms`) driving `.look-card-bg` (`scale(1.07) translate3d(±5px, ±4px, 0)`) across Home and Captions Studio presets (`Clean`, `Crisp Box`, `Cinema`, `Anime`, `Cinema Serif`, `Neon`, etc.).
  - **Layer E (`Pearl Bloom`)**: Strictly viewport-space `PointerEvent.clientX/Y` vs **un-transformed stable anchors** (`.ic-slot`, `.brand-logo`, `.look-card-check`), compact `46px` Gaussian radius (`sigma = 24px`), invalidated on `scroll`, `resize`, `transitionend`, and `MutationObserver`.
  - **Layer F (`Illuminated Search`)**: `42px` border/halo illumination (`data-search-near="1"`).
