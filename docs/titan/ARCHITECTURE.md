# CaptionFlow TITAN 2.0 — Architecture & Flow Diagrams

**Product:** CaptionFlow — Every Word in Sync.  
**Branch:** `project-silk`  
**Extension Manifest:** MV3 (`manifest.json`)

This document captures the end-to-end TITAN 2.0 Precision Sync & Persistent Intelligence Architecture in 17 Mermaid diagrams across runtime orchestration, source discovery, audio shutdown, timeline calibration, persistent Vault storage, multi-tab isolation, and error recovery.

---

## 1. End-to-End TITAN 2.0 System Pipeline

```mermaid
flowchart TD
  U["User Presses Translate This Video"] --> BG["background.js: performStart()"]
  BG --> CACHE{"Offline Vault Lookup?"}
  CACHE -- "Offline & Cached Hit" --> OFFPLAY["Offline Playback Mode (Zero Network)"]
  CACHE -- "Online / Live Capture" --> CAP["tabCapture Stream + Overlay Injection"]
  BG --> DISC["startExactSession(): DOM Probe + Player Config + SniffStore"]
  DISC --> OFF["offscreen.js: runExactSession()"]
  OFF --> SUB["Subtitle Discovery (8 rolling slots)"]
  OFF --> AUD["Audio Acquisition (6 rolling slots, gated by Master Audio)"]
  SUB --> HAND["atomicVerifiedSubtitleHandover()"]
  AUD --> HAND
  HAND --> VAULT["IndexedDB Persistent Vault (Partial + Complete + Checksums)"]
  HAND --> CLK["content.js: Master Clock (rVFC) + TimestampCorrectionLedger"]
  CLK --> UI["On-Page Captions + Pill (Auto / Manual -3..+3s / Locked)"]
```

---

## 2. Subtitle Discovery Ladder & Verification Tiers

```mermaid
flowchart LR
  S["Subtitle Discovery (Priority Rungs)"] --> YTT["youtube-timedtext (P1)"]
  YTT --> SUBT["subtitle-track files: VTT/SRT/TTML/ASS/SBV/LRC/SAMI/MicroDVD/MPL2/JSON3"]
  SUBT --> CUE["cue-track: Loaded DOM TextTracks"]
  CUE --> HLS["hls-subtitle-rendition: Master m3u8 SUBTITLES"]
  HLS --> DASH["dash-text-rendition: AdaptationSet"]
  DASH --> PROV["provider: JW/Vimeo/Cloudflare/Brightcove/Mux/Bunny"]
  PROV --> EMB["embed-extractor: Packed scripts & iframe embeds"]
  EMB --> EXT["external-subtitles: IMDb-matched L5 Verified External APIs"]
  EXT --> VER["verifySubtitleCandidate(): Thumbnail reject + Duration >=50% + BOM Decode"]
```

---

## 3. Audio Acquisition Ladder & Fallback Hierarchy

```mermaid
flowchart TD
  GATE{"audioShutdownCtrl.audioEnabled AND groqReady?"}
  GATE -- "No" --> SKIP["All Audio Rungs Skipped (Zero Video/Audio Fetched)"]
  GATE -- "Yes" --> YTA["youtube-audio: Adaptive audio/mp4 itag 599/139/140"]
  YTA --> HLSA["hls-audio-rendition (Audio-Only Group)"]
  HLSA --> DASHA["dash-audio-rendition (Audio AdaptationSet)"]
  DASHA --> AFILE["audio-file (Pure m4a/opus/aac/mp3/flac)"]
  AFILE --> DTRACK["direct-audio-track (Audio-Only Direct Streams)"]
  DTRACK --> SEG["segment-template (3+ Sniffed Segment Pattern)"]
  SEG --> MUX["Muxed Strip Gate (hls-muxed-audio / dash-muxed-audio: strip & discard video bytes)"]
  MUX --> NAT["native-ytdlp (Optional macOS Companion Helper)"]
  NAT --> MSE["mse-capture (Clear Audio AppendBuffer Tap)"]
  MSE --> PCM["pcm-rolling (16kHz Tab Capture Tee Fallback)"]
```

---

## 4. Smart Auto Rolling Slot Orchestrator

```mermaid
flowchart TD
  POOL["Prioritized Candidate Queue (scoreAudioCandidate by SmartAuto / Speed / Accuracy / Manual)"]
  POOL --> GRC["GlobalResourceController"]
  GRC -- "Sub <= 8, Aud <= 6, Total <= 14" --> CHK{"ProviderHealthMonitor: isCircuitOpen?"}
  CHK -- "Open & Healthy Alt Exists" --> DEFER["Defer Unhealthy Rung During Backoff Cooldown"]
  CHK -- "Closed / No Alt" --> START["Activate Rung via Race Arbiter + SingleFlightCoordinator"]
  START --> SETTLE["Settle / Abort Losers -> Pump Next Waiter Immediately"]
```

---

## 5. Late Verified Subtitle After ASR Starts (Atomic Handover)

```mermaid
sequenceDiagram
  participant ASR as "Audio/ASR Rung (PCM/HLS)"
  participant OFF as "offscreen.js: exactIngest()"
  participant HAND as "atomicVerifiedSubtitleHandover()"
  participant CT as "content.js Overlay"
  ASR->>OFF: Commit early generated cues [0s..45s]
  OFF->>CT: Render generated cues immediately
  Note over OFF: Late verified external/native subtitle arrives
  OFF->>HAND: existingCues + verifiedCues + playheadSec + timingLocked=true
  HAND-->>OFF: Boundary >= playhead, past kept cleanly, future locked
  OFF->>CT: exact-cues replaceRange + timingLocked=true
```

---

## 6. Master Audio Processing Shutdown Hierarchy

```mermaid
flowchart TD
  TOG["User Disables Master Audio Processing (Settings / Popup / Options)"] --> BG["background.js: set-audio-processing (enabled=false)"]
  BG --> OFF["offscreen.js: exactApplyAudioProcessing(false)"]
  OFF --> CTRL["audioShutdownCtrl.setAudioProcessingEnabled(false)"]
  CTRL --> ABORT1["Abort audioRootAbort + All 6 Stage Aborts"]
  CTRL --> TRACK["Stop All tabCapture MediaStreamTracks + Close AudioWorklet/WebSocket"]
  CTRL --> RACE["Abort All Running Non-Subtitle Race Entries"]
  CTRL --> PSE["Dispose RollingPcmRecorder + Drop MSE Buffer"]
  CTRL -. "Strictly Preserved (Never Killed)" .-> KEEP["Subtitle Rungs + Persistent Vault + Offline Cached Playback + Rendering"]
  PREC["User Turns Precision Mode ON"] -. "Cannot Override Audio OFF" .-> INV["isAudioEpochCurrent() == false"]
```

---

## 7. Adaptive Predictive Chunk Scheduler

```mermaid
flowchart LR
  SEEK["Playhead / Seek Position t"] --> ST["Startup Tier: 5-6s"]
  ST --> IM["Immediate Tier (0..24s ahead): 10-12s"]
  IM --> BG["Background Tier (24..120s ahead): 24-30s"]
  BG --> EX["Extended Tier (>120s ahead): 45-60s (1s overlap)"]
  EX --> PRIME["Production Ladder Primer: 2m -> 5m -> 10m (5s overlap)"]
```

---

## 8. Master Media Clock & rVFC Presentation Pipeline

```mermaid
flowchart TD
  V["HTMLVideoElement (Main / Frame)"] --> RVFC{"requestVideoFrameCallback Supported & Playing?"}
  RVFC -- "Yes" --> TICK1["rVFC Callback fires exact presented mediaTime (0.5x..2x safe)"]
  RVFC -- "No / Paused / Iframe" --> TICK2["250ms Heartbeat + Event Interrupts (play/pause/seeking/seeked/ratechange/timeupdate)"]
  TICK1 --> AD{"detectAdPlayback(video)"}
  TICK2 --> AD
  AD -- "Ad Break Active" --> HIDE["Suppress Main Feature Cues Cleanly"]
  AD -- "Main Feature" --> RENDER["renderExactCue(t) via TimestampCorrectionLedger"]
```

---

## 9. 7-Layer Subtitle Quality & Identity Verification

```mermaid
flowchart TD
  C["Raw Subtitle Bytes"] --> L1["1. UTF-8 / UTF-16LE / UTF-16BE BOM Decode"]
  L1 --> L2["2. Format Parser Dispatch (VTT/SRT/TTML/ASS/SBV/LRC/SAMI/MicroDVD/MPL2/JSON3)"]
  L2 --> L3["3. Thumbnail Sprite & Image URL Filter (isThumbnailSpriteTrack)"]
  L3 --> L4["4. Non-empty Monotonic Timestamp Filter (end > start)"]
  L4 --> L5["5. Identity Verification Guard (External DB requires IMDb/TMDB match)"]
  L5 --> L6["6. Coverage Floor Guard (lastEnd >= 50% duration or >=3 cues for short clips)"]
  L6 --> L7["7. Language Check + Canonical timingLocked Flag Assignment"]
```

---

## 10. Timestamp Correction Ledger (Single-Application Guarantee)

```mermaid
flowchart LR
  M["video.currentTime"] --> LOCK{"cue.timingLocked OR exact.timingLocked?"}
  LOCK -- "Yes" --> S0["Net Shift = 0 (Canonical Locked)"]
  LOCK -- "No" --> MODE{"delayMode?"}
  MODE -- "auto (Default)" --> D1["driftCorrectionMs (Adaptive EWMA, 0 if no evidence)"]
  MODE -- "manual (-3000..+3000 step 50)" --> D2["manualOffsetMs (Strictly Single Application)"]
  D1 --> SIGN["Sign Rule: +delayMs delays caption (-t); -delayMs advances caption (+t)"]
  D2 --> SIGN
  S0 --> LOOK["CueStore.cueAt(t, { shift })"]
  SIGN --> LOOK
```

---

## 11. Persistent Vault State Machine

```mermaid
stateDiagram-v2
  [*] --> Empty: New Video Fingerprint
  Empty --> PartialSaving: Normal or Precision Cues Arriving (2.5s debounce / 120s interval)
  PartialSaving --> PartialSaved: IndexedDB Partial Record Written + Checksummed
  PartialSaved --> PartialSaving: More Speech / Chunks / Seek Gap Fill
  PartialSaved --> CompleteSaved: Full Coverage Written to ExactCache (1,000-track LRU)
  CompleteSaved --> OfflineReplay: Network Unavailable or No API Key
  PartialSaved --> OfflineReplay: Network Unavailable (Available Covered Ranges Replay)
  CompleteSaved --> Deleted: Single Delete / Bulk Select Delete / Clear All
```

---

## 12. Partial Interval Recovery & Gap-Only Resumption

```mermaid
sequenceDiagram
  participant PAGE as "Video Tab (Reloaded / Revisited)"
  participant OFF as "offscreen.js"
  participant DB as "IndexedDB ExactCache"
  PAGE->>OFF: start / runExactSession(key, fp)
  OFF->>DB: get(key, fp) -> miss -> getPartial(key, fp)
  DB-->>OFF: Return coveredRanges [[0,142],[300,480]] + preservedCues
  OFF->>PAGE: Seed instant playback on covered ranges
  Note over OFF: Missing range [142,300] remains uncovered
  OFF->>OFF: Schedule only uncovered gaps via isRangeCovered()
```

---

## 13. Normal Mode vs Precision Mode Lifecycle (Zero-Teardown Toggle)

```mermaid
flowchart TD
  N["Normal Mode (exactPrepEnabled=false)"] --> NWORK["Subtitle Discovery + Live Captions + Vault Checkpoints + Cache Save"]
  N -- "Mid-session Toggle ON" --> P["Precision Mode (exactPrepEnabled=true)"]
  P -- "Mid-session Toggle OFF (exact-mode-update)" --> N
  P --> PWORK["All Normal Features + Precision Sync Calibration + Audio Fallback Ladder + Self-Repair"]
```

---

## 14. Live Telemetry & Diagnostic Surface Flow

```mermaid
flowchart LR
  OFF["offscreen.js: exactStatus()"] --> BG["background.js: session-status (hostAccess, groqReady, sniffed, mode)"]
  BG --> SES["session-controller.mjs / session.js"]
  SES --> UI["Circular Progress + Chunk Timeline (2m->5m->10m) + Expandable Precision Diagnostics + Source Race Log + Redacted Copy Log"]
```

---

## 15. Multi-Tab & Session Isolation Generation Fencing

```mermaid
flowchart TD
  TAB1["Tab A Active Session (sessionEpoch = 1)"] -->|User Stops or Switches Tab| INC["audioShutdownCtrl.startSession() -> sessionEpoch = 2"]
  TAB1 -. "Stale async response arrives" .-> FENCE{"sender.tab?.id === state.captureTabId && isAudioEpochCurrent?"}
  FENCE -- "No" --> DROP["Discarded Safely (Zero Cross-Tab Contamination)"]
  FENCE -- "Yes" --> APPLY["Applied Strictly to Active Tab"]
```

---

## 16. Adaptive Resource Budgets & Backpressure Profiles

```mermaid
flowchart TD
  G["GlobalResourceController"] --> NORM["normal: sub=8, aud=6, remote=14, chunkAcq=4, asr=2, trans=2"]
  G --> CONS["constrained: 75% ceiling scaling, 80% adaptive chunk length"]
  G --> LOW["low-memory: 50% ceiling scaling, 65% adaptive chunk length"]
```

---

## 17. Structured Error Classification & Self-Recovery Loop

```mermaid
flowchart TD
  ERR["Rung Error / HTTP 401 / 403 / 429 / Timeout"] --> CODE["exactFailover.reasonCode(err)"]
  CODE --> TRANSIENT{"Transient (429 / 5xx / Signed URL Expired)?"}
  TRANSIENT -- "401 / 403 Signed URL" --> REF["exact-refresh -> Re-probe DOM/Player/Sniff -> Retry Fresh Signature"]
  TRANSIENT -- "429 / 5xx" --> BACK["ProviderHealthMonitor Cooldown + Exponential Backoff"]
  TRANSIENT -- "Fatal (DRM / Video-Only / 404)" --> FAIL["Mark Rung Failed -> Unblock Next Priority Ladder / MSE / PCM Fallback"]
```
