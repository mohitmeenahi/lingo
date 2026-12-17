# Lingo Living Glass 4.0 — Semantic Route, Subpage & Tab Transitions

Implemented in [`transition-engine.mjs`](file:///Users/mohitmina/Documents/cli%20google/lingo/transition-engine.mjs) and wired through [`popup.js`](file:///Users/mohitmina/Documents/cli%20google/lingo/popup.js), [`studio-controller.mjs`](file:///Users/mohitmina/Documents/cli%20google/lingo/studio-controller.mjs), [`library-controller.mjs`](file:///Users/mohitmina/Documents/cli%20google/lingo/library-controller.mjs), [`session-controller.mjs`](file:///Users/mohitmina/Documents/cli%20google/lingo/session-controller.mjs), and [`settings-controller.mjs`](file:///Users/mohitmina/Documents/cli%20google/lingo/settings-controller.mjs).

---

## 1. Distinct Destination Choreography

| Transition | Direction | Choreography & Personality | Duration & Curve | Semantic Sweep (`--sweep-color`) |
|---|---|---|---|---|
| `Home -> Studio` (`#shortcutStudioBtn`) | Forward | **Layer Unfold:** Shared container morph proxy from shortcut card + staggered bottom-up card reveal (`baseOffsetY: 14px`) + crisp cyan sweep veil | `360ms–380ms` `--ease-out` | `var(--accent-studio)` |
| `Home -> Studio` (`#seeAllLooksBtn`) | Forward | **Gallery Bloom (`originMode: 'gallery'`):** Anchored directly to `#homeLookGrid` look cards, expanding the visual preview strip cleanly into the 20-preset gallery | `360ms–380ms` `--ease-out` | `var(--accent-studio)` |
| `Home -> Library` (`#shortcutLibraryBtn`) | Forward | **Folder Unseal:** Shared container morph proxy from folder shortcut + staggered reveal + indigo sweep veil | `360ms–380ms` `--ease-out` | `var(--accent-library)` |
| `Studio / Library -> Home` (`Back` / `Escape`) | Reverse | **Mirror Fold Return:** Reverse container proxy folding back to `sharedTriggerEl`, Home scroll position preserved, focus cleanly restored to `restoreFocusEl` | `300ms` `--ease-drawer` | Target semantic accent |
| `Home -> Session` (Dock) | Bidirectional | **Session Signal Sweep:** Directional horizontal cross-slide with subtle blue-cyan signal veil & metric cards stagger | `320ms` `--ease-out` | `var(--accent-playback)` |
| `Any -> Settings` (Dock / Banner / Privacy) | Bidirectional | **Settings Mechanical Assembly:** Tight crisp horizontal shift (`12px`) with glass reflection veil & structured row stagger | `270ms–300ms` `--ease-out` | `var(--accent-glass)` |
| `Settings Root <-> Subpage` | Forward / Back | `transitionSubpane(paneEl, {direction, subpageKey})` slides incoming subpage horizontally with directional veil accent (`gemini` violet, `groq` coral, `audio` lavender, `companion` mint, `privacy` emerald) | `240ms` `--ease-drawer` | `SUBPAGE_ACCENTS[subpageKey]` |
| **Modal & Subtab Panes** (Studio `Look/Position/Text/Advanced`, Library `Saved/Import/Backup`, Session `Live/Saved`, Settings `Gemini/Groq`, `LangModal`, `VoiceModal`, `ConfirmModal`) | Directional (`-1` / `+1`) | `transitionTabPane(paneEl, {direction, accent})` directional slide + semantic top header pulse (`pulseHeaderReveal`) | `200ms` `--ease-out` | Context accent |

---

## 2. Interruptibility & Reduced Motion Guarantees
- **Single Monotonic `navToken`:** Every `transitionRoute` call increments `navToken`, cancels every active WAAPI animation on `activeAnimations`, immediately removes any in-flight `.shared-morph-proxy` and `.route-sweep-veil` DOM overlays, and resets stale inline styles (`opacity`, `transform`). Rapid `Home -> Studio -> Back` (`90ms` interruption) leaves **`orphanedProxies === 0`**.
- **Scroll Preservation:** Home scroll offset (`homeScrollTop`) is captured before leaving `home` and restored seamlessly on return; destination routes start at `scrollTop = 0`.
- **`prefers-reduced-motion: reduce`:** Skips all morph proxies, sweep veils, staggers, and horizontal slides — mounting views immediately with zero orphaned nodes.
