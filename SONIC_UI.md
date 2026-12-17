# Lingo Living Glass 4.2 — Sonic Intelligence Architecture

Implemented in [`sound-manager.mjs`](file:///Users/mohitmina/Documents/cli%20google/lingo/sound-manager.mjs) using Web Audio API (`AudioContext`) + local asset playback with conservative normalized gain and zero interference with tab-capture translation or voice samples.

---

## 1. Event Map (`S01–S16`)

| ID | Key | Trigger | Synthesis / Source | Duration | Priority |
|---|---|---|---|---:|---:|
| **S01** | `exactOn` | Exact Mode `OFF -> ON` | Preloaded exact [`assets/exact-mode-ignition.mp3`](file:///Users/mohitmina/Documents/cli%20google/lingo/assets/exact-mode-ignition.mp3) (`gain: 0.34`) | `0.980s` | `10` |
| **S02** | `starlightOn` | AI Dubbing `OFF -> ON` | 3-stage crystalline ascending triangle/sine shimmer (`1046->2637 Hz`) synced with `.is-dub-burst` | `~260ms` | `8` |
| **S03** | `starlightOff` | AI Dubbing `ON -> OFF` | Soft descending crystal decay (`1568->1046 Hz`) | `90ms` | `6` |
| **S04** | `launch` | Accepted `Translate this video` | Clean upward electronic launch sweep (`280->740 Hz`) + harmonic lock (`880->1320 Hz`) | `210ms` | `9` |
| **S05** | `toggleOn` | Ordinary toggles `OFF -> ON` | Precision rising electronic tick (`540->860 Hz`) | `68ms` | `4` |
| **S06** | `toggleOff` | Toggles / Stop `ON -> OFF` | Soft descending electronic tick (`660->420 Hz`) | `62ms` | `4` |
| **S07** | `audioWaveOn` | Original audio `ON` | Dual-harmonic waveform pulse (`440->660 Hz`) | `82ms` | `5` |
| **S08** | `captionOn` | Original / Output captions `ON` | Optical chime (`880->1175 Hz`) | `78ms` | `5` |
| **S09** | `timingSync` | Auto-sync ON / Retry Exact | Quartz timing pulse (`988->1318 Hz`) | `75ms` | `5` |
| **S10** | `photonSweep` | User `Home <-> Session` sweep | Soft airy sweep (`620->960 Hz`, throttled `260ms`) | `105ms` | `2` |
| **S11** | `studioUnfold` | Opening Caption Studio | Glass unfold harmonics (`587/880/1174 Hz`, throttled `260ms`) | `130ms` | `3` |
| **S12** | `archiveOpen` | Opening Caption Library | Archive unseal chord (`440/659/987 Hz`, throttled `260ms`) | `135ms` | `3` |
| **S13** | `confirm` | Resolved Save/Copy/Import/Helper | 2-step digital confirm (`784 -> 1175->1318 Hz`) | `165ms` | `7` |
| **S14** | `reset` | Explicit Reset action | Soft reverse frequency glide (`740->390 Hz`) | `105ms` | `6` |
| **S15** | `error` | Failed explicit user action | Muted low pulse (`240->175 Hz`, non-buzzer) | `130ms` | `7` |
| **S16** | `downloadComplete` | Exported SRT / ZIP triggered | Downward crystalline resolution (`1046->659 Hz`) | `155ms` | `7` |

---

## 2. Mix Rules & Restrictions
- **Zero Non-Action Noise:** Strictly blocks hover, pointermove, scrolling, slider dragging, typing, popup boot, restored settings, and background polling (`enabled && userInitiated` required).
- **Navigation Cooldown:** Rapid navigation inside `260ms` suppresses `photonSweep`, `studioUnfold`, and `archiveOpen`.
- **Priority Arbitration:** Lower-priority clicks within `65ms` never overwrite higher-priority ignition/launch events.
- **Note on Subjective Listening:** Playback triggers, HTTP `200` MP3 decoding (`24813` bytes), and zero-console-error execution were verified cleanly in headless Brave & Node AudioContext unit mocks; subjective loudspeaker loudness listening is performed by the user on active playback in Brave.
