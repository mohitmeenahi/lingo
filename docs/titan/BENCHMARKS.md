# CaptionFlow TITAN 2.0 — Observed Performance Benchmarks

All numbers below were directly measured on the Apple Silicon macOS host running Brave Browser, Google Chrome `159.0.8154.60`, and Node.js. Zero numbers are estimated or extrapolated.

## 1. Automated Suite Execution Timing

- **Full Node.js Verification Suite (`215` tests across `*.test.mjs`):** `1,467.48 ms`

## 2. Headless Brave Browser (`qa_titan2_report.json`) Measured Timings

| Metric | Measured Value | Notes |
| --- | --- | --- |
| Browser Launch + Extension Service Worker Boot | `1,033.8 ms` | Persistent context `--headless=new` with MV3 unpacked extension (`gpiimhkfgdonjjhcckplogpipgofhhpj`) |
| `popup.html` Initial Hydration (`#viewHome` visible) | `1,141.6 ms` | Includes IndexedDB/storage bootstrap, icon stamping, Crimson CTA span hydration, motion tracker attach |
| Reverse Silk Unfold Modal Close + Rapid Reopen Cycle | `1,033.3 ms` | Open `#targetLangBtn` -> `Escape` mid-fold check -> rapid reopen interrupt -> `Escape` settled closed |
| Zero-Key Offline Vault Start + `<video>` Cue Render | `1,057.7 ms` | Cleared Gemini key, started playback on seeded `http://127.0.0.1` `<video>`, verified `offline-cached` status + rendered `"Offline Vault Line One"` & `"Synced · Cached"` pill |
| CTA Hover Glyph Lift Peak (`Crimson Magnetic Lift`) | `4.00 px` | Measured `maxLift` across 20 `.silk-char` spans under pointer; play triangle matrix `(1.06618, 0.226624, -0.226624, 1.06618, 0, 0)` = `rotate(12deg) scale(1.09)`; resets to `0` on leave |
| Liquid Capsule Mid-Glide Transform (`#sesSubtabs`) | `scaleX(1.03979..1.05445)` | Measured computed `transform` on `.floating-capsule-fill` at `~150ms` into `560ms` transition |
| Console Errors / Uncaught Page Errors (Brave Full Suite) | `0` / `0` | Across Home, Session, Studio, Library, Settings, Modals, and Offline Video tab |

## 3. Google Chrome (`159.0.8154.60`) Surface Check

| Metric | Measured Value | Notes |
| --- | --- | --- |
| `popup.html` Surface Load Over Local HTTP | `1,621.0 ms` | Branded Chrome 159 blocks `--load-extension` CLI loading; verified DOM IDs, Liquid Capsule exclusions, and Source Intelligence elements |
