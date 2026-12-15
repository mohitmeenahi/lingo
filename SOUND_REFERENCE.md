# Lingo Living Glass 4.0 — Exact Mode Sound Reference & Licensing Exception

## 1. Exact Reference Status & Licensing Disclosure
- **Target Sound Referenced in Spec:** Kelvin Boadu (`@thekelvinboadu`) — `"Ui Futuristic SFX"` from YouTube Shorts [`https://youtube.com/shorts/DtD_tUAM1UI`](https://youtube.com/shorts/DtD_tUAM1UI) (the 2nd SFX clip, `~3.48s–4.20s`).
- **Licensing / Acquisition Status (Verified via Web Research):** Kelvin Boadu's SFX collection (`500+ Premium SFX Pack` / `ACE SFX Vault`) is distributed strictly as a **commercial paid pack (Gumroad) and DM-gated release** with **no free, open, or CC0 redistribution license**.
- **Compliance Outcome:** Per copyright and licensing integrity requirements, no unauthorized copy was scraped or redistributed in this repository.

---

## 2. Bundled Local Fallback Asset
- **File:** [`assets/exact-electric.wav`](file:///Users/mohitmina/Documents/cli%20google/lingo/assets/exact-electric.wav) (`>10 KB`, RIFF PCM WAV, bundled inside extension package).
- **Disclosure:** `assets/exact-electric.wav` is an **original locally synthesized futuristic electric approximation** created for this extension — **not** Kelvin Boadu's commercial file.
- **Manager Implementation:** [`sound-manager.mjs`](file:///Users/mohitmina/Documents/cli%20google/lingo/sound-manager.mjs) decodes and plays `assets/exact-electric.wav` cleanly via Web Audio (`AudioContext`, fallback `<audio>`) with **zero console errors**, strict `userInitiated: true` + `enabled: true` Settings gate, `65ms` retrigger debounce, and clean `destroy()` teardown.
- **Authorized Drop-In Support:** `createUiSoundManager({ candidates: ['assets/your-licensed-sfx.wav', 'assets/exact-electric.wav'] })` supports dropping in a properly licensed local asset anytime without touching UI code.
