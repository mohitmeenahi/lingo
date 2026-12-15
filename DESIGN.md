# Lingo Living Glass 4.0 — Architecture & Preservation Design

**Branch:** `phase4-living-glass-4`  
**Rollback Checkpoint:** `checkpoint/pre-phase4` (`ad01452da0ee531ebe6186efd3bd56e94aca0e17`)

---

## 1. Visual & Functional Preservation Guarantees
Living Glass 4.0 is strictly an **interaction, cursor-intelligence, semantic icon choreography, sound, and route-transition engine** layered on top of Lingo's approved Obsidian Liquid Glass interface:
- **Preserved:** `#080f1c`–`#101d30` Obsidian palette, layered translucent glass cards, `400x600` popup geometry, 3-tab floating bottom dock (`Home`, `Session`, `Settings`), Clean / Cinema / Anime cards (`assets/look-*.jpg`), Caption Studio (`Look`, `Position`, `Text`, `Advanced`), Caption Library (`Saved`, `Import`, `Backup`), Settings subpages (`API`, `Audio`, `Captions & Engine`, `Sync`, `Companion`, `Privacy`), Exact Mode golden theme & unclipped `(i)` tooltip, and all underlying audio capture / extraction / Gemini / Groq / IndexedDB / backup engines.
- **Strict MV3 CSP & Performance Discipline:** `'self'` only (zero remote CDNs or inline `<script>`), zero `transition: all`, zero `!important`, zero layout/paint keyframes (`width`, `height`, `top`, `left`, `box-shadow`, `background-position`), zero `overflow: hidden` directly on `.exact-card` (tooltip safety), and full `@media (prefers-reduced-motion: reduce)` fallbacks.

---

## 2. Five-Layer Global Cursor Intelligence Engine (`motion-tracker.mjs`)
Every frame (`pointermove` batched into a single `requestAnimationFrame` callback with cached `getBoundingClientRect()` invalidated only on scroll/resize/`refresh()`) drives 5 coordinated layers:
- **Layer A — Global Ambient Pointer Field (`#ambientCursorField`):** Fixed full-viewport radial blue-cyan gradient updating `--global-px` / `--global-py` even across empty obsidian background space, fading smoothly when idle or blurred.
- **Layer B — Per-Surface Specular Reflection (`--pointer-x` / `--pointer-y`, `[data-pointer-hot="1"]`):** Mounted across every `.ob-glass`, `.ob-glass-soft`, `.play-cell`, `.shortcut-card`, `.set-row`, `.look-card`, `.ses-*`, `.studio-*`, `.lib-*`, `.search-field`, `.key-input-group`, and child `.exact-glass-sheen` inside `.exact-card` (golden-blue reflection without clipping `#exactTooltip`).
- **Layer C — Micro-Parallax Coordinates (`--pan-x` / `--pan-y`):** Normalized `[-1, 1]` coordinates for subtle parallax on Look preview thumbnails (`scale(1.05)` inside `overflow: hidden`).
- **Layer D — Bounded `24px` Proximity Illumination (`[data-near="1"]`):** Neighboring interactive targets/surfaces within `24px` softly catch the outer glass rim before direct contact.
- **Layer E — Press Compression (`[data-pressing="1"]`):** Instant `85ms` tactile compression on `pointerdown` with spring release.

---

## 3. Lingo Prism Ignition Branding & Multi-Route SVG Integrity
- Replaced static `<img>` popup header logos with inline semantic `ICONS.lingoLogo` (`icons.mjs`).
- Monotonic suffixing in `iconMarkup()` (`lingoPrismGrad-1..N`, `lingoPrismHi-1..N`) prevents Chromium gradient reference failure when `#viewHome` (`hidden`) hides the first inline `<defs>` from `#viewSession` and `#viewSettings`.
- Hovering `.brand-lockup` triggers an `18deg` spring tilt, `1.15x` scale, prism facet shift, and white title lift (`entrance` uses `animation-fill-mode: backwards` so it never blocks `:hover` transform).

---

## 4. Playback-Driven Motion Gate & Exact Mode Audio
- `popup.js:renderHome()` toggles `body.is-playback-running` **strictly when `isActive && !isConnecting`**. When idle, header waveform bars (`ic-eq-bar`), dock Session bars (`ic-bar`), and Dubbing starlight stay calm; during active translation/dubbing, they animate smoothly at `900ms–1800ms`.
- `sound-manager.mjs` plays `assets/exact-electric.wav` strictly on explicit user-initiated `OFF -> ON` Exact Mode toggles (zero hover audio, zero mount chimes, zero 404 console probes).
