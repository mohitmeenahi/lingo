# Lingo — Sound Reference (`SOUND_REFERENCE.md`)

**Strict Single-Sound Policy:**

- **Allowed Sound**: `assets/exact-mode-ignition.mp3` (`24,813` bytes, `48kHz` stereo, `0.980s`, SHA-256 `e05ed6f91ccb5ae92d091b9abc7fce6f0d35d683061162de95bb3434c44dc060`).
- **Trigger**: Plays **only** when `Exact Mode` transitions `OFF -> ON` via explicit user gesture (`userInitiated: true`) while `uiSoundsEnabled` is `true` (`sound-manager.mjs`).
- **Silent Interactions**: Exact Mode `ON -> OFF`, hover, navigation, tabs, buttons, normal switches, sliders, search, modals, resets, copies, saves, and downloads produce **0** audio playback.
