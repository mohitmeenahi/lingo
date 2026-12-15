# Lingo Living Glass 4.2 — Verified Skill & Technical Reference Sources

All skills below were inspected and installed project-scoped under [`lingo/.agents/skills/`](file:///Users/mohitmina/Documents/cli%20google/lingo/.agents/skills) without blind `.sh` execution or duplicate clutter.

---

## 1. Upstream Skill Packs Installed & Applied

### `https://github.com/emilkowalski/skills`
- **Tracked Commit:** `8660acef2380863cd8a6f40febd208e4f396d0d2` ([`.agents/skills/SOURCE.md`](file:///Users/mohitmina/Documents/cli%20google/lingo/.agents/skills/SOURCE.md))
- **License:** MIT
- **Skills Installed & Used in Phase 4.2:**
  - `emil-design-eng` — tactile press states, optical play-icon alignment (`ctaDiff: 0px`), hover settle quality
  - `animate`, `choreograph` — multi-layer Photon Flash choreography, Glyph Ripple stagger, starlight burst sync
  - `improve-animations`, `find-animation-opportunities`, `review-animations` — diagnosed static text & kerning bugs
  - `animation-performance`, `interrupt-ui` — compositor-only animations (`16.7ms` rAF median), `navToken` cancellation (`0` orphaned overlays)
  - `animation-vocabulary`, `apple-design`, `fix-layout-shift`, `break-ui`, `gestures`, `prototype`, `learn-taste`

### `https://github.com/pbakaus/impeccable`
- **Tracked Commit:** `acf8ea246360e9ef8cedd82adb4f9be82c1867e1` ([`.agents/skills/impeccable/SKILL.md`](file:///Users/mohitmina/Documents/cli%20google/lingo/.agents/skills/impeccable/SKILL.md))
- **License:** Apache-2.0
- **Applied References:** `SKILL.md`, `reference/craft-floor.md`, `reference/animate.md` (semantic intent over generic bounce, high-contrast chromatic restraint, zero layout shift).

---

## 2. Platform & Architecture Decisions
- Used native CSS transitions + Web Animations API (`Element.animate()`) + Web Audio API (`AudioContext`) + bundled inline Lucide-style SVG geometry ([`icons.mjs`](file:///Users/mohitmina/Documents/cli%20google/lingo/icons.mjs)). Avoided importing external GSAP/Motion/WebGL runtime bundles so MV3 CSP `'self'` and extension startup latency remain uncompromised.
