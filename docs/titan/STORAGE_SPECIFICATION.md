# CaptionFlow TITAN 2.0 — Always-On Persistent Vault Specification

**Modules:** `exact-engine.js`, `library-store.mjs`, `offscreen.js`, `background.js`

## 1. Compatibility & Capacity Preservation

- **Preserved IndexedDB Identifiers (`§18`):** Database `lingo-exact-v1` and object stores `tracks` and `partial` remain unchanged so existing user caption libraries survive the CaptionFlow rebrand with zero data loss.
- **Capacity & Retention:**
  - Up to `1,000` cached complete tracks (`MAX_CACHE_FILES = 1000`), bounded by `50 MB` (`MAX_CACHE_BYTES`) and `90-day` TTL for AI/auto-cached entries.
  - Imported files and user-pinned tracks are preserved without silent auto-eviction of manual library items.

## 2. Normal Mode & Precision Mode Persistence Parity

- **Normal Mode Persistence (`exactPrepEnabled: false`):** Subtitle discovery, live translation checkpoints, and partial Vault commits (`savePartial`) run continuously even when Precision Mode is OFF. Turning Precision Mode ON/OFF mid-playback preserves all captured cues and intervals.
- **Durable Chunk & Interval Commits:** `exactIngest()` updates `livePartialSession.store` and triggers debounced `ExactCache.savePartial` (`2.5s` debounce + `120s` interval backup + guaranteed flush inside `end()`).
- **Partial Interval Recovery & Gap-Only Resumption:** When revisiting an incomplete video, `runExactSession()` restores `partialHit.coveredRanges` immediately for instant seek playback while scheduling only uncovered intervals (`isRangeCovered`).

## 3. Integrity Checksums & Offline Saved Playback

- **Integrity Verification:** Complete and partial Vault records compute lightweight deterministic integrity hashes (`computeCueIntegrityChecksum` / FNV/cyrb53) verified on read to guard against truncated writes.
- **Zero-Network Offline Playback:**
  - On Start (`background.js: performStart`), CaptionFlow queries `offline-cache-lookup` in `offscreen.js` before rejecting for missing API keys or offline network state (`navigator.onLine === false`).
  - When a complete or partial track matches the tab's URL/fingerprint, CaptionFlow activates `status: 'offline-cached'` (`Active · Offline Vault`), bypasses WebSocket and `tabCapture` setup, and serves full seek-proof caption rendering locally.

## 4. Multi-Selection Management

- Both **Session -> Saved** and **Library -> Saved** support explicit `Select` mode with checkboxes, selected count badge, filtered visible `Select all`, `Clear`, `Done`, bulk SRT/ZIP export, and confirmed bulk delete (`Promise.allSettled` with shared-audio safety warnings).
