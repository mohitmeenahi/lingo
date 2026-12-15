# Lingo Living Glass 4.0 — Verified Skill & Reference Sources

All skills below were verified, inspected for licensing/safety, and installed directly inside `lingo/.agents/skills/` prior to implementation.

---

## 1. Installed Project-Scoped Skill Packs

### `https://github.com/emilkowalski/skills`
- **Commit:** `8660acef2380863cd8a6f40febd208e4f396d0d2` (tracked in [`.agents/skills/SOURCE.md`](file:///Users/mohitmina/Documents/cli%20google/lingo/.agents/skills/SOURCE.md))
- **License:** MIT
- **Skills Installed & Applied:**
  - `ask-emil`, `prototype` (added during Phase 4)
  - `animate`, `animation-performance`, `animation-vocabulary`, `apple-design`, `break-ui`, `choreograph`, `emil-design-eng`, `find-animation-opportunities`, `fix-layout-shift`, `gestures`, `improve-animations`, `interrupt-ui`, `learn-taste`, `review-animations`
- **Key Principles Applied:** Compositor-only transform/opacity/filter/stroke-dashoffset animations (`animate`), zero unmotivated spring overshoot (`apple-design`), monotonic token mid-flight cancellation (`interrupt-ui`), unified spatial relationships and origin-aware container transforms (`choreograph`), and strict `prefers-reduced-motion: reduce` accessibility (`emil-design-eng`).

### `https://github.com/pbakaus/impeccable`
- **Commit:** `acf8ea246360e9ef8cedd82adb4f9be82c1867e1`
- **License:** Apache-2.0
- **Installed Directory:** [`.agents/skills/impeccable/`](file:///Users/mohitmina/Documents/cli%20google/lingo/.agents/skills/impeccable/SKILL.md)
- **Key References Applied:** `SKILL.md`, `reference/craft-floor.md`, and `reference/animate.md` (motion intensity pacing, purposeful semantic choreography rather than uniform bounces, and strict layout-thrash prevention).

---

## 2. Platform & API Documentation Consulted
- **Chrome MV3 CSP & Web Animations API:** Strict `'self'` script policy (zero inline `<script>`, external ES modules `session-motion.mjs` / `motion-tracker.mjs`), compositor-accelerated `Element.animate()`.
- **UI Iconography:** Local inline SVG icon primitives in [`icons.mjs`](file:///Users/mohitmina/Documents/cli%20google/lingo/icons.mjs) following Lucide geometric conventions (`viewBox="0 0 24 24"`, `stroke-width="1.75"`, `stroke-linecap="round"`, `stroke-linejoin="round"`).
