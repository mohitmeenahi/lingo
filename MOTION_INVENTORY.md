# Lingo Living Glass 4.2 — Complete Route, Icon, Text & Control Inventory

Covers every route, modal, full page, visible text category, semantic SVG icon, toggle, slider, search field, thumbnail, and transition inside Lingo (`400x600` popup + full extension pages).

---

## 1. Routes & Views Covered (`24` Verified Views)
1. **Home (`#viewHome`):** Brand header, `Ready to translate`, Contextual Alert, Source/Target Language pills & direction arrow, `Translate this video` CTA (`ctaDiff: 0px`), `Exact Mode` + unclipped `(i)` tooltip, Playback 2x2 Grid (`Original audio`, `AI dubbing` + Voice picker & Sample preview, `Original captions`, `Translated captions`), `2 of 4 outputs active`, Shortcuts (`Caption Studio`, `Caption Library`), Caption Look (`Clean`, `Cinema`, `Anime`, `See all`), Privacy footer, Floating Bottom Dock (`Home`, `Session`, `Settings`).
2. **Modals:** `#langModal` (`Source` & `Target` searchable lists, code pills, empty state), `#voiceModal` (`All` / `Gemini` / `Orpheus` filter pills), `#confirmModal` (Reset checkboxes & buttons).
3. **Live Session (`#viewSession`):** Header + Storage pill (`0 / 1000`) + Full tab link, `Live telemetry <-> Saved captions` Photon Flash tabs, Alert Banner, Video Card + thumbnail, Progress Ring + `Waiting to start` + `Exact ON`/`OFF` tag + metrics (`Coverage`, `Chunks`, `Lead`), Stats (`Winning source`, `Cues ready`), Quick Outputs (`Orig Audio`, `Dubbing`, `Orig CC`, `Output CC`), Action bar (`Retry Exact`, `Download SRT`, `Copy log`), `Sync & Timing` (`clock`, switch, offset slider, reset, note), `Chunk Timeline`, `Source Diagnostics`, `Saved captions` quota bar + search + cache rows.
4. **Captions Studio (`#viewStudio`):** `Back` / `Reset` header, `Look` / `Position` / `Text` / `Advanced` tabs, 16:9 Live Video Preview + `Sample cycle` + `Reset spot`, 20 Preset Gallery, `Position` placement select / sliders / drag instructions, `Text` font / size / auto-scale / weight / line height / align / color swatches / opacity / outline / bg / padding / radius + individual resets, `Advanced` hold slider / uppercase / fade / auto-emoji / original line styling.
5. **Caption Library (`#viewLibrary`):** `Back` + track badge, `Saved` / `Import` / `Backup` tabs, capacity bar, `#libSearchInput`, `#libSortSelect`, `Select` bulk button, `All`/`Imported`/`AI`/`Cached` filter chips, Empty state / Track cards, `Import` dropzone / paste textarea / role & language dropdowns, `Backup` scope pills / Omit URLs switch / Export ZIP / Restore / Google Drive controls.
6. **Settings (`#viewSettings`):** `Root` list + subpages (`API Providers` Gemini & Groq, `Audio & Dubbing`, `Captions & Engine`, `Sync & Timing`, `Companion Tools`, `Privacy & Permissions`).
7. **Full Pages:** [`session.html`](file:///Users/mohitmina/Documents/cli%20google/lingo/session.html), [`options.html`](file:///Users/mohitmina/Documents/cli%20google/lingo/options.html), [`exact-guide.html`](file:///Users/mohitmina/Documents/cli%20google/lingo/exact-guide.html).

---

## 2. Updated Component Interaction Highlights (Phase 4.2)

| Control / Icon | Interaction & Visual Feedback | Sound Event |
|---|---|---|
| `.brand-lockup` (`lingoLogo`, `Lingo`) | `18deg` prism tilt + `1.15x` scale + violet-blue glow; `GlyphRipple` (`5` glyphs) | None |
| `#homeStatusPill` (`Ready to translate`) | Mint halo border (`#6ee7b7`) + `scale(1.28)` green dot drop-shadow + `18`-glyph mint wave | None |
| `#primaryActionBtn` (`Translate this video`) | `0px` optical icon-text centering, inner magnetic `--mag-x`/`--mag-y`, play launch `+5.5px`, `20`-glyph wave | `S04 launch` on start accept / `S06 toggleOff` stop |
| `#homeExactSwitch`, `.exact-badge` | Hover track gold border + `4px` thumb halo BEFORE click; `OFF -> ON` bolt pop + ring + 3 arcs | **`S01 exactOn`** (`assets/exact-mode-ignition.mp3`) |
| `#mixDubAudio` (`AI dubbing`) | Hover lavender thumb halo + `lingo-starlight-burst` (`1.40x`); `OFF -> ON` `.is-dub-burst` starlight | **`S02 starlightOn`** / `S03 starlightOff` |
| `#mixOriginalAudio`, `Orig/Trans Captions` | Sound-wave outward ripple / subtitle line slide + cyan/pearl/turquoise switch energy | `S07 audioWaveOn` / `S08 captionOn` |
| `#dockHomeBtn` ↔ `#dockSessionBtn` ↔ `#dockSettingsBtn` | `Home` lift `-3.5px` (`1.18x`), `Session` cyan signal pulse, `Settings` `72deg` gear rotation + `PhotonFlashTransition` | `S10 photonSweep` (throttled) |
| `#sesTabLive` ↔ `#sesTabSaved` | Preserved optical Photon Flash (`235ms`) directional both ways + `SignalRipple` / `ArchiveLift` | Quiet tab switch |
| `#libSearchInput`, `#sesCacheSearch`, `#langSearchInput` | Optical lens scale + border illumination + placeholder tint, zero typing/IME interference | None |
