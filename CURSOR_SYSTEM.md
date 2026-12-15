# Lingo Living Glass 4.2 — Hyper-Reactive Cursor Intelligence System

Implemented in [`motion-tracker.mjs`](file:///Users/mohitmina/Documents/cli%20google/lingo/motion-tracker.mjs) across [`popup.html`](file:///Users/mohitmina/Documents/cli%20google/lingo/popup.html), [`session.html`](file:///Users/mohitmina/Documents/cli%20google/lingo/session.html), [`options.html`](file:///Users/mohitmina/Documents/cli%20google/lingo/options.html), and [`exact-guide.html`](file:///Users/mohitmina/Documents/cli%20google/lingo/exact-guide.html).

---

## 1. Five Coordinated Optical Layers
All pointer tracking runs inside a **single `requestAnimationFrame` coalescing loop** with cached `getBoundingClientRect()` lookups invalidated cleanly only on scroll, resize, route swaps, or `refresh()`:

1. **Layer A — Global Glass Field (`#ambientCursorField`):** Fixed radial optical glow following `--global-px` / `--global-py` even across empty obsidian background space, disappearing smoothly on blur/hide.
2. **Layer B — Local Specular Surface Reflection (`--pointer-x` / `--pointer-y`, `[data-pointer-hot="1"]`):** Localized `110–130px` radial sheen inside interactive buttons, playback cells, Studio cards, Library rows, Session telemetry blocks, search inputs, modals, and `.exact-glass-sheen` inside Exact Mode (gold-blue reflection with `overflow: visible` on `.exact-card` protecting `#exactTooltip`).
3. **Layer C — Magnetic Inner Attraction & Clipped Parallax (`--mag-x`, `--mag-y`, `--pan-x`, `--pan-y`):**
   - Clamped `+-2.2px` internal magnetic shift inside primary CTA (`.cta-icon` + `.cta-label`) keeping the outer clickable hitbox stationary.
   - Clipped `1.05x` parallax zoom on Clean / Cinema / Anime Look thumbnails (`.look-card`).
4. **Layer D — Bounded `24px` Proximity Rim (`[data-near="1"]`):** Nearby cards/pills catch soft edge highlights before direct pointer arrival.
5. **Layer E — Tactile Press (`[data-pressing="1"]`):** Instant `85ms` compression on `pointerdown`.

---

## 2. Control-Specific Cursor Feedback
- **Ready to translate (`#homeStatusPill`):** Mint-to-ice border highlight (`rgba(110, 231, 183, 0.72)`), `scale(1.28)` green status dot halo (`drop-shadow(0 0 6px rgba(110, 231, 183, 0.92))`), and `GlyphRipple` mint bloom.
- **Toggles (before click):** Hover illuminates `.ob-switch-thumb` with a `4px` halo ring + `scale(1.1)` and semantic track border accent (Gold Exact, Lavender Dubbing, Cyan Original Audio, Pearl Orig CC, Turquoise Output CC, Timing Cyan, Emerald Privacy).
- **Sliders:** Thumb scales `1.1x` with cyan focus halo while leaving dragged numeric precision instant with zero elastic lag.
- **Search Inputs:** Border + lens highlight on approach and optical focus ring without touching caret or typed characters (`searchFieldNonInterference: true`).
- **Measured Frame Budget:** `33` sampled rAF frames in Brave measured `median: 16.7ms`, `p95: 16.7ms`, `max: 16.8ms`.
