# Lingo — Cursor & Proximity System (`CURSOR_SYSTEM.md`)

- **Engine**: `motion-tracker.mjs`.
- **Single-rAF Loop**: Evaluates pointer coordinates once per animation frame (`16.66ms` avg observed in Brave).
- **Pearl Bloom (`58px` radius)**: Sets `--pearl` (`0..1`) and `data-pearl-hot="1"` on nearby `.ic-slot`, `.nav-chevron`, `.chev-ic`, `.dock-ic`, and `.brand-logo` nodes, driving multi-layer pearl drop-shadows and subtle lift (`-1.35px`).
- **Illuminated Search (`42px` radius)**: Sets `data-search-near="1"` on `.search-field` containers to illuminate border/halo prior to focus.
- **Preservation**: Does not rewrite card glass surfaces or introduce 3D card tilt.
