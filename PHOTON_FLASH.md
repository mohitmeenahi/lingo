# Lingo Living Glass 4.2 — Photon Flash Signature Navigation Engine

Implemented in [`photon-flash.mjs`](file:///Users/mohitmina/Documents/cli%20google/lingo/photon-flash.mjs) and orchestrated via [`transition-engine.mjs`](file:///Users/mohitmina/Documents/cli%20google/lingo/transition-engine.mjs).

---

## 1. Origin Discovery & Preservation
Inspecting Phase 4 code identified the user's preferred **Live Telemetry -> Saved Captions** flash as `.route-sweep-veil` spawned inside `transitionTabPane()`, sweeping an angled `skewX(-12deg)` luminous beam (`transparent -> var(--sweep-color) -> transparent`) across `#popupShell`. Previously, `Home -> Session` used a weaker sweep without overlapping outgoing departure, and **`Session -> Home` omitted Photon Flash entirely**.

---

## 2. Reusable `PhotonFlashTransition` (`createPhotonFlash`)
Generalized into `spawnOpticalBeam`, `spawnOutgoingGhost`, `pulseTargetIcon`, and `runMajorTransition`:

| Navigation Flow | Direction | Intensity | Duration | Behavior |
|---|---|---|---|---|
| `Home -> Session` | Forward (`+1`) | `major` | `295ms` | Home ghost slides `-18px` left (`120ms`); cyan-ice beam (`skewX(-13deg)`, `opacity 0.96` peak) sweeps `-88% -> +118%`; Session slides in from `+22px` right; `#dockSessionBtn` `barChart` receives cyan pulse; dock capsule glides to Session |
| `Session -> Home` | Reverse (`-1`) | `major` | `295ms` | Identical inverse Photon Flash: Session ghost shifts `+18px` right; beam mirrors (`skewX(13deg)`, `+118% -> -88%`) in electric ice blue; Home enters from `-22px` left; `#dockHomeBtn` receives blue pulse; dock capsule returns to Home; Home scroll offset restored |
| `Live Telemetry <-> Saved Captions` | `+1` / `-1` | `tab` | `235ms` | Preserved original high-energy optical flash across `#popupShell` mirrored accurately for `Live -> Saved` and `Saved -> Live` |
| `Home <-> Settings` | `+1` / `-1` | `major` | `295ms` | Directional Photon Flash sweep with indigo/ice beam & `#dockSettingsBtn` pulse |
| `Studio` / `See All` / `Library` | Shared Container Morph | — | `360ms–380ms` | Layer Unfold (`#shortcutStudioBtn`), Gallery Bloom (`#homeLookGrid`), Folder Unseal (`#shortcutLibraryBtn`) & reverse fold return |
| Studio / Library / API subtabs | `+1` / `-1` | `subtle` | `210ms–240ms` | Lighter directional optical sweep matched per tab color (`Storage blue`, `Import mint`, `Backup violet`, `Groq coral`, `Gemini violet`) |

---

## 3. Interruption Safety & Recordings
- **Monotonic Token Cleanup:** Rapid `Home -> Session -> Home -> Settings` switching at `75ms` intervals cancels all in-flight WAAPI animations and removes transient `.photon-ghost-layer` and `.route-sweep-veil` nodes immediately (`orphanedOverlaysAfterRapidPhotonFlash: 0`).
- **Reduced Motion:** Replaces all optical beams and ghost slides with calm `85–90ms` opacity crossfades.
- **Verified Recordings:** Baseline (`b42_home_session_roundtrip.webm`, `b42_live_telemetry_to_saved.webm`) and Living Glass 4.2 (`p42_home_to_session_photon.webm`, `p42_session_to_home_photon.webm`, `p42_live_to_saved_photon.webm`) saved in artifact directory.
