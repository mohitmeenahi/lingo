# Lingo — Project Silk System (`SILK_SYSTEM.md`)

Project Silk coordinates optical lighting, icon movement, navigation continuity, and quiet clarity across Obsidian Liquid Glass:

- **Single Shared Light Source**: `#ambientCursorField` provides shared cursor-responsive illumination (`motion-tracker.mjs`, `obsidian.css`). Ordinary icons carry zero independent `::before` halos or permanent active glow; only Home's AI Dubbing star (`.play-cell [data-icon="sparkles"]`) blooms on pointer approach (`54px`) and fades to `0` on exit.
- **Navigation (`transition-engine.mjs`)**:
  - `Silk Flow` (`520ms`): `Home <-> Session <-> Settings`.
  - `Container Transform` (`580ms` open / `540ms` reverse close): `Home <-> Studio`, `Settings <-> Studio`, and `Home <-> Library` with `top left` proxy anchoring and uniform interior withdrawal.
  - `Floating Capsule` (`420ms`): Single persistent `.floating-capsule` + `.floating-capsule-fill` (`±6px`, `320ms` directional content cross-motion) across `#viewSession`, `#viewStudio`, `#viewLibrary`, `#setSubApi`, and `#voiceFilterTabs`.
- **Stationary Typography (`typography-engine.mjs`)**: Cursor-responsive blue `Chromatic Flow` (`180ms` response / `280ms` recovery target, `0px` movement).
- **Interface Simplification**: Sync & Timing UI section and auto-sync switches removed from Live Session and Settings; standalone compact `Manual offset` (`-5s..+5s`, `-0.75s` default/reset) remains active in Live Session (`.ses-offset-card`) and Settings -> Captions & Engine while preserving underlying sync engine logic.
- **Sound Policy (`sound-manager.mjs`)**: `assets/exact-mode-ignition.mp3` plays solely on explicit `Exact Mode` `OFF -> ON`; all other UI interactions remain silent.
