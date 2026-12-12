# Lingo Chunked Audio-Download-Ahead SRT — Roadmap (30-agent synthesis, 12 Dec 2026)

## Verdict
Mohit's chunked idea is the best design, refined: **adaptive chunks — 2-min primer → 5-min → 10-min steady**, live captions bridge, auto-switch to Exact at ≥60s contiguous lead. Download-ahead beats realtime listening decisively; whole-file-first loses (Groq 25MB cap blocks >~50min, nothing usable until end).

## Timing @200Mbps (download is never bottleneck)
| Video | Audio 96kbps | Download | First exact | Full exact (parallel) |
|---|---|---|---|---|
| 10 min | 7.2MB | 0.3s | ~5-8s | ~10-20s |
| 1 hour | 43MB | 1.7s | ~5-8s | ~30s-2min |
| 3 hours | 130MB | 5.2s | ~5-8s | ~90s-6min (quota permitting) |
Real costs: Whisper ~50x realtime realistic, translation, upload on asymmetric uplink (chunking overlaps it).

## Source ladder (fastest/most accurate first)
1. Existing subtitle track (DOM `<track>`, Video.js/JW/Plyr APIs, network sniff .vtt/.srt, HLS/DASH subtitle rendition, YouTube timedtext via MAIN-world pot intercept) → translate batches. Zero ASR quota.
2. Direct MP4/WebM: Mediabunny range-read demux, audio-only bytes (MP4 ~90% saving).
3. HLS VOD: separate audio rendition > audio-only variant > lowest muxed; 6-parallel segments, AES-128 WebCrypto decrypt, mux.js/mediabunny TS→fMP4. SAMPLE-AES/DRM = wall.
4. DASH VOD: own parser 300-500 LOC, audio AdaptationSet, init+segments.
5. DRM: native subtitle track only (per-site parsers); tabCapture live fallback (spike-test Brave). Never decrypt.
6. Fallback: same-tab clone ahead > recorded synchronized player > live Gemini.
yt-dlp: not embeddable practically (Pyodide WASM exists — AnyDownload proof — but 10-15MB, sandbox eval, update treadmill; native-messaging host reliable but install friction). Reference only for v1. Cobalt/ffmpeg.wasm skip. **Mediabunny is the demux layer** (~70KB, MPL-2.0).

## Pipeline
- Offscreen document engine (SW thin dispatcher; SW dies 30s), IndexedDB job/chunk ledger, checkpoint every stage, resume after kill.
- Fetch only in extension context (host_permissions CORS-exempt); optional per-site grant at popup Start; DNR session rules for Referer/Origin; signed URLs re-mint single-flight, never forward to APIs.
- Chunks: primer 2min, then 5, then 10; 5s overlap each side, stitch by word-midpoint-in-core; 16kHz mono 32kbps MP3/Opus (~1.2MB/5min, never WAV).
- ASR: Groq whisper-large-v3 default (turbo fallback; ja A/B), verbose_json word+segment, locked language per video, VAD boundary snap + hallucination guards, gated prompt carryover.
- **Quota warning:** Groq free cut reported 14 Dec (10RPM/100RPD/30min-per-hour/2h-per-day per model) — rotate v3+turbo, quota-aware admission, verify console 14 Dec. Gemini Transcribe-1 (reported 10 Dec, 300RPD, word offsets) may become primary — verify before relying.
- Translation: Gemini Flash-Lite, 50-80 cues/batch, 3 parallel, ID-keyed JSON, timestamps never sent to model, glossary pre-extract, CPS repair (42x2, ≤17-20 CPS).
- Canonical store: internal JSON cues; SRT primary export, WebVTT secondary; -0.75s lead in renderer only, never baked into export.
- Auto-switch: lead≥60s + prep alive + cue boundary; hysteresis exit lead<8s+missing; seek reprioritize P0; pill shows lead gauge, honest ETA buckets.
- Cache: IndexedDB, canonical key (yt:id / normalized media fingerprint + langs + model + version), 90-day expiry, LRU, clear-cache control. No audio persisted, no shared cache.
- Errors: per-chunk state machine, provider circuit breaker on 429, backoff+jitter, empty/music = covered not failed, partial coverage UI.

## Build order
0 Foundation (cue store, scheduler, pill, switch, ledger, mocks) → 1 YouTube captioned → 2 Direct MP4/WebM → 3 HLS VOD → 4 Hardening/cache/export → 5 Long-tail (DASH, Gemini-URL no-captions, DRM native subs).
Acceptance: first live <3s, exact switch lead≥60s no flicker, median cue error ≤300ms, seek prepared <1s, memory <250MB M1 8GB, quota ≤12 Groq req/hour-video, honest pill always.

## Honest limits
Timing exact, text 95-98% never 100%. DRM audio-ahead impossible. Live streams live-only. Free quota caps ~2-4h exact/day post-cut unless Gemini Transcribe verifies. Personal use only SRT export; disclose cloud processors; no DRM/paywall bypass.
