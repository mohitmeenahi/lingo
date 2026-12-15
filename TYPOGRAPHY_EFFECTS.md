# Lingo — Typography Effects (`TYPOGRAPHY_EFFECTS.md`)

- **Engine**: `typography-engine.mjs` (`Ready to Translate`).
- **Behavior**: Splits interactive labels/headings into `.silk-char` spans (`display: inline` at rest so kerning and ligatures remain untouched). When the pointer enters proximity (`52px` Gaussian radius), `influence = exp(-d^2 / (2 * 52^2))` smoothly lifts characters vertically (`0.5–1.5px` small, `1–2px` normal, `2–3px` headings) with subtle brightness lift (`--sb`).
- **Restraint**: Zero horizontal shake/wobble, zero heavy neon shadows, immediate settle to `0px` on pointer exit, and disabled under `prefers-reduced-motion: reduce`.
