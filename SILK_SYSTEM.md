# Lingo — Project Silk System (`SILK_SYSTEM.md`)

Project Silk supersedes Photon Flash (`photon-flash.mjs`) and multi-sound Sonic UI (`S01–S16`).

- **Navigation (`transition-engine.mjs`)**:
  - `Silk Flow` (`550ms`) handles `Home <-> Session <-> Settings` without bright flash sweeps.
  - `Container Transform` (`650ms`) handles `Home <-> Studio`, `Home <-> Library`, and `See All` gallery expansions with reversible collapse.
  - `Floating Capsule` (`500ms`) tracks active segmented tabs across `#viewSession`, `#viewStudio`, `#viewLibrary`, and `#setSubApi`.
- **Interactive Controls (`silk-controls.mjs`)**:
  - `Liquid Ripple`, `Liquid Stretch`, `Liquid Thumb`, `Silk Unfold`, and `Silk Reveal`.
- **Proximity & Typography (`motion-tracker.mjs`, `typography-engine.mjs`)**:
  - Single-`rAF` pointer proximity loop (`58px` Pearl Bloom, `42px` Illuminated Search, `52px` Gaussian letter-lift).
