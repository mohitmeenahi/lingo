# Lingo Project Silk — Verified Skill & Technical Reference Sources

- [`https://github.com/emilkowalski/skills`](https://github.com/emilkowalski/skills) installed via `npx -y skills@latest add emilkowalski/skills --skill animation-performance interrupt-ui review-animations choreograph animate apple-design -g -a antigravity -y` and tracked under [`.agents/skills/SOURCE.md`](file:///Users/mohitmina/Documents/cli%20google/lingo/.agents/skills/SOURCE.md).
- Applied skills:
  - **`animation-performance`**: Eliminated SVG stroke filter/drop-shadow rasterization blur by separating sharp `<svg>` foregrounds from behind-icon `.ic-slot::before` radial halos; removed competing transforms.
  - **`interrupt-ui`**: Engineered 4-layer interruptible `.ob-switch` toggles (Track / Position / WAAPI Shape / Glow) reading live `getComputedStyle(pill).transform` on mid-flight reversals, and live non-cloned DOM routes with `cancelActive()`.
  - **`review-animations` / `choreograph` / `animate` / `apple-design`**: Separated geometry & opacity WAAPI tracks on Reverse Container Transform, enforced viewport-accurate cursor proximity coordinates (`46px` Pearl Bloom on stable anchors), restored frame-rate-independent exponential smoothing (`1 - exp(-dt / tau)`), and eliminated remote parent-hover icon triggers.
