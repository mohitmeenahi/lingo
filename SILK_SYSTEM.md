# Lingo — Project Silk System (`SILK_SYSTEM.md`)

Project Silk unifies Lingo Obsidian Liquid Glass motion, optics, navigation, and single-sound restraint:

- **Navigation (`transition-engine.mjs`)**:
  - `Silk Flow` (`550ms`) handles `Home <-> Session <-> Settings` without bright flash sweeps.
  - `Container Transform` (`650ms` token / `560ms` open / `500ms` reverse) handles `Home <-> Studio`, `Home <-> Library`, and `See All` gallery expansions with reversible collapse.
  - `Floating Capsule` (`340ms`, `var(--ob-primary)`, single indicator enforced via `[data-capsule-ready="1"]`, subpixel rect positioning) tracks active segmented tabs across `#viewSession`, `#viewStudio`, `#viewLibrary`, `#setSubApi`, and `#voiceFilterTabs`.
- **Interactive Controls (`silk-controls.mjs`)**:
  - `Liquid Ripple`, `Liquid Stretch`, `Liquid Thumb`, `Silk Unfold`, and `Silk Reveal`.
- **Proximity, Restored Icon Motion & Typography (`motion-tracker.mjs`, `typography-engine.mjs`)**:
  - `motion-tracker.mjs`: Layer A ambient spotlight (`138px`), Layer B/C glass surface specular + `-0.47/+0.47` preset image parallax, Layer D `24px` neighbor border lift, Layer E `46px` Pearl Bloom + `data-icon-hot="1"` (`inf >= 0.28`) triggering restored semantic icon choreography in `popup.css`, Layer F `42px` Illuminated Search.
  - `typography-engine.mjs`: Stationary Gaussian blue `Chromatic Flow` (`PROXIMITY_RADIUS_PX = 42`, `SIGMA_PX = 24`).
- **Sound Policy (`sound-manager.mjs`)**:
  - Strictly `assets/exact-mode-ignition.mp3` on user-initiated `Exact Mode` `OFF -> ON`, paired with the `1550ms` 4-phase Electric Blue branching lightning discharge. Complete silence everywhere else.
