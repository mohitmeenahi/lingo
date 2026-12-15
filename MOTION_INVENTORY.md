# Lingo Living Glass 4.0 — Semantic Motion & Icon Inventory

Upgrades Phase 3 with complete hover/focus/active choreography across all popup views, modals, and extension tabs.

---

## 1. Semantic Icon Choreography (`icons.mjs` + `popup.css`)

| Element / Context | Icon & Sub-elements | Hover / Focus Motion | Active / State Change | Reduced-Motion |
|---|---|---|---|---|
| **Brand Lockup** (Home, Session, Settings) | `lingoLogo` (`.logo-prism-body`, `.logo-prism-rim`, `.logo-prism-facet`) | `18deg` tilt + `scale(1.15)` + violet-blue glow; rim opacity `1`, facet `0.48`, title `+2px` | `backwards` entrance pop (`440ms`); unique per-instance `<linearGradient>` IDs | Static color shift (`85ms`) |
| **Source Language Pill** | `globe` (`.ic-globe-ring`, `.ic-globe-meridians`) + `chevronDown` | Outer globe rotates `30deg` `scale(1.16)`, meridians counter-rotate `-18deg`, cyan glow | Chevron rotates `180deg` while modal open; direction arrow shifts `+3px` on change | Border/color only |
| **Target Language Pill** | `languages` (`.ic-lang-a`, `.ic-lang-b`) + `chevronDown` | Glyph pair counter-shifts (`-2px/-1px` vs `+2px/+1px`) + cyan highlight | Chevron `180deg` while modal open | Color tint only |
| **Translate CTA** | `#primaryActionBtn`, `play` / `square` | Play triangle launches `+5.5px` (`scale(1.2)`) + bright blue drop-shadow | Smooth swap Play → Spinner (`Connecting`) → Orange Stop state + `body.is-playback-running` | Opacity/color crossfade |
| **Exact Mode Badge & Switch** | `exact-card`, `.exact-badge`, `zap`, `#exactInfoBtn`, `#exactTooltip` | `.exact-glass-sheen` golden-blue pointer reflection (`overflow: visible` on `.exact-card` protects `#exactTooltip`) | `OFF -> ON`: golden bolt pop, shockwave `.zap-ring`, 3 `.zap-arc` paths + `assets/exact-electric.wav` chime | Clean color swap without burst |
| **Playback Section Icon** | `waveform` (`.ic-eq-1`..`ic-eq-5`) | Staggered vertical eq scaling (`1.38 / 0.72 / 1.24 / 1.42 / 0.76`) | `body.is-playback-running`: continuous `900ms` staggered `lingo-eq-dance` loop | Color only |
| **Original Audio** | `volume2` (`.ic-speaker-cone`, `.ic-wave-inner`, `.ic-wave-outer`) | Cone `-1px`, inner/outer sound arcs ripple `+2px` / `+3.8px` outward | `.is-muted`: waves collapse to `scale(0.78)` at `0.24` opacity | Opacity only |
| **AI Dubbing** | `sparkles` (`.ic-spark-main`, `.ic-spark-sub`, `.ic-spark-sub2`, `.ic-spark-ray`) | `lingo-starlight-burst` (`36deg` rotation, `1.40x` peak scale, 4 rays bloom lavender-white) | `body.is-playback-running` + `.is-on`: gentle `1800ms` breathing shimmer | Static lavender accent |
| **Captions (Orig / Trans)** | `captions` (`.ic-cc-l1`, `.ic-cc-l2`) / `languages` | Inner caption bars slide `+1.8px` / `+2.6px` with `35ms` stagger | Active cyan-tinted border on `.is-on` | Color only |
| **Studio & Library Cards** | `layers` / `folder` + `chevronRight` | Layers rotate `16deg` + separate vertically (`-3px` / `+2px`); Folder sheet peeks `-3.5px` amber gold | Shared-element container morph (`Layer Unfold` / `Folder Unseal`, `380ms`) | `100ms` crossfade |
| **Caption Look Tiles** | `palette` + `.look-card-bg` | Palette rotates `20deg` + 4 dots bloom staggered; `.look-card` scales bg `1.05x` inside `overflow: hidden` | Active cyan ring & checkmark badge | Instant ring swap |
| **Dock Bar** | `home`, `barChart`, `settings` | Home `-3.5px` lift (`1.18x`); Session eq bars stagger; Settings **`72deg` gear rotation (`1.14x`)** | Gliding `.dock-indicator` (`220ms`); Session bars dance while `is-playback-running` | Color + border only |
| **Settings Subrows** | `sparkles` (Gemini), `key` (Groq), `clock`/`waveform` (Sync), `terminal` (Companion), `shieldCheck` (Privacy), `rotateCcw` (Reset) | Groq Key: **`32deg` coral turn**; Companion: `+3px` mint prompt + **`lingo-caret-blink` (`780ms`)**; Privacy: **`1.22x` emerald shield**; Reset: `-36deg` rose spin | `transitionSubpane` drawer slide + `--sweep-color` veil tailored per subpage | Border/color only |
| **Actions & Modals** | `search`, `database`, `download`, `upload`, `copy`, `trash`, `refresh`, `crosshair`, `eye`, `x`, `externalLink` | Lens `1.16x/-10deg`, Database top `-1.5px`, Download `+3.5px` down, Upload `-3.5px` up, Trash lid `-16deg` rose, `X` `90deg`, Crosshair `0.86x` tighten | Copy swaps to `check`; Retry spins only while `.is-syncing`; metric changes trigger `lingo-metric-bump` | Static swap |

---

## 2. Reactive Typography & Full-Page Support
- Interactive text (`.lang-label`, `.cta-label`, `.shortcut-copy b`, `.set-copy b`, `.see-all-btn span`, `.subpage-header h2`, `.route-header h2`, `.footer-link`) shifts `1.5px–2px` on `:hover` into `--accent-text` or feature color.
- Non-clickable labels, hints, status values, and full-page docs ([`session.html`](file:///Users/mohitmina/Documents/cli%20google/lingo/session.html), [`options.html`](file:///Users/mohitmina/Documents/cli%20google/lingo/options.html), [`exact-guide.html`](file:///Users/mohitmina/Documents/cli%20google/lingo/exact-guide.html)) brighten (`#dceafc` / `#ffffff`) and pair with `#ambientCursorField` via [`session-motion.mjs`](file:///Users/mohitmina/Documents/cli%20google/lingo/session-motion.mjs) and [`options.js`](file:///Users/mohitmina/Documents/cli%20google/lingo/options.js).
