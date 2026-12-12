# Lingo — Background Full-Caption Roadmap (15-agent research, 12 Dec 2026)

## Idea (Mohit)
Live captions start immediately. In background, whole video audio is processed into a perfect timed caption file (SRT). When ready ahead of playhead, auto-switch live → exact file captions. No waiting, no delay, seek-proof.

## Verdict: Possible, and best design
Yes. Not one method — a tiered source ladder, all feeding same prepared-cue store + scheduler:

1. **Existing subtitle track** (YouTube timedtext intercept, HLS/DASH subtitle rendition, `<track>`) → translate in batches. Fastest, zero ASR quota, whole track upfront.
2. **Direct MP4/WebM** → range-fetch + Mediabunny demux audio only in offscreen, stream decode 16kHz mono, chunk transcribe.
3. **HLS/DASH VOD** → manifest via webRequest observe, demuxed audio rendition segments (64-128kbps, 1h = 29-58MB, <1min download), concat fMP4 or mux.js TS→fMP4, chunk transcribe.
4. **YouTube no captions** → Gemini public URL full-video (Flash-Lite, low res; ~30-40min/request free TPM) OR live fallback. No audio extraction (SABR/PO token, policy).
5. **DRM/EME** → native subs or user SRT only; else honest stop. Never recorded player (black/silent).
6. **Fallback** → current live / same-tab clone.

## Pipeline (fastest)
- Start: live captions immediately (current path).
- Probe source tier in parallel; pill: `Live · Preparing exact` (lead-based bar, no fake %).
- Prepare from playhead forward first, then backfill. Chunk 5min audio (Groq parallel 4-6, ~6-12s transcription per 30-60min + upload) or 60-120s windows direct-file. Overlap 2-3s, dedupe.
- Transcribe: Groq Whisper turbo/v3 verbose_json word+segment timestamps. Translation: Gemini Flash-Lite batches 40 cues (prefetch) / 16 live, ID-keyed JSON schema, timestamps never sent to model, prev context + glossary, partial-accept repair missing only. Groq LLM overflow.
- Cue building: word-time anchored split, pause/sentence breaks, ≤84 chars EN, reading CPS, start-only -0.75s lead (end held).
- Switch rule: prepared lead ≥60s ahead + prep rate > playback + continuous coverage + alignment <1s. Switch at sentence boundary, same overlay. Pill `Exact ✓`.
- Seek: prepared ranges interval set (not frontier), binary search, priority queue P0 playhead/seek target → P1 next 2min → backfill. Seek beyond frontier → live fallback + reprioritize.
- Cache: IndexedDB structured cues + coverage, key yt:id / normalized URL hash + lang + model version, LRU 100MB, unlimitedStorage. Rewatch = instant exact, zero quota. Export SRT via existing downloads path.
- Ads: content-time canonical SRT; CSAI freeze clock, SSAI piecewise timeline map; never bake ad shift into SRT.

## Speed estimate
30min video: audio fetch <30s, Whisper parallel ~10s, translation batches ~1-2min → exact switch typically within first 1-2 minutes of watching (lead rule may switch in ~15-60s). 60min similar, translation bound.

## Free quota (₹0) — CRITICAL
- Groq free now: 20RPM, 2000RPD, 7200 audio-sec/hr, 28800/day per model. 1h video = 50% hourly.
- **Reported Groq free cut 14 Dec 2026: 10RPM, 100RPD/model, 30min audio/hr, 2h/day.** Current 12s-window precise mode (343 req/h) would break (~17min/day). Full-file mode with 5min chunks = 12 req/h survives RPD; audio/hr cap still limits back-to-back long videos. Verify console limits 14 Dec. Design: large chunks, turbo+v3 rotation, VAD silence skip, cache.
- Gemini Flash-Lite 500RPD, batch 40 → 1h video ~25-30 req. Fine. Never Flash 20RPD as default (current model order backwards — fix).
- No card = 429 stop, no charge. Ensure Gemini project no billing linked.

## Permissions / MV3
- optional_host_permissions https/http, request exact media origin on Start gesture (probe before click). Fetch in offscreen (CORS-exempt with host grant), never content script. DNR only for Referer 403.
- Offscreen USER_MEDIA+WORKERS (no lifetime limit), SW coordinator only, state persisted, job ledger IndexedDB + chunk checkpoints, leases, retry classify (429 retry-after, daily quota pause, terminal circuit-break).
- Memory budget <250MB M1 8GB: audio-only, 16kHz mono streaming, no whole-file decode (1h float PCM 1.38GB), no ffmpeg.wasm (Mediabunny/WebCodecs).

## Errors + fixes
| Error | Fix |
|---|---|
| CORS/403 signed URL | optional origin grant, DNR Referer, re-grab manifest, fallback live |
| DRM silent/black | mediaKeys+encrypted detect, RMS probe, subs/SRT/honest stop |
| Groq 429 / quota cut | large chunks, model rotation, cooldown persisted, cache, queue |
| Gemini timestamp drift | Whisper clock primary; Gemini URL only YouTube, Flash-Lite/2.5, validate monotonic/end |
| Translation missing IDs | partial accept, repair missing only, schema |
| SW/offscreen death | ledger+leases resume processing; capture needs user click |
| Seek/ad discontinuity | ranges+priority, timeline map, no cue prune |
| Chunk failure hole | retry/backoff, hole doesn't block frontier |

## Build order
1. Prepared cue store + scheduler + pill + switch logic (reuse same-tab media-time scheduler).
2. YouTube timedtext intercept + batch translate (biggest win, test site).
3. Direct file Mediabunny range demux + 5min Groq chunks.
4. HLS/DASH manifest+segments.
5. Cache/export, quota manager, ledger recovery.
6. Gemini URL mode for YouTube-no-captions.

## Honest limits
100% accuracy impossible (ASR ~95-98% clean dialogue); exact = timing exact, text best-effort. Live streams cannot prepare future. DRM audio impossible. Free quota caps long-video volume/day.
