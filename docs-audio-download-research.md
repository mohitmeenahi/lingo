# Fastest audio download — 20-agent research verdict (12 Dec 2026)

## Verdict: fastest + backup ladder

No single repo downloads "any video" fast. Fastest = **parallel-probe ladder, audio-only, process-as-arrives**, live captions always running as floor. Download is never bottleneck at 200Mbps; discovery + first-chunk latency is.

### Ladder (probe all in parallel, 3s budget, commit highest healthy)
0. IndexedDB cache (coverage ≥ playhead+60s)
1. Native subtitle track — YouTube timedtext (VISIONOS/ANDROID innertube, validate non-empty body; WEB pot-gated empty), HLS/DASH subs, `<track>`, platform resolvers (Wistia/Vimeo/JW/Brightcove single GET, captions+smallest MP4/m4a)
2. Direct MP4/WebM audio track — Mediabunny UrlSource range demux, packet-copy remux (AAC→m4a, Opus→ogg), NOT Conversion trim (forces transcode); EncodedPacketSink per chunk
3. HLS audio rendition — lowest ≥64kbps AAC, 8-parallel segments, AES-128 WebCrypto decrypt, fMP4 init+segments = m4a; TS via Mediabunny/mux.js transmux
4. DASH audio AdaptationSet — hand-rolled MPD parser (~300 lines), lowest ≥64kbps, 6-8 parallel, init prepended per chunk; ContentProtection = DRM bail
5. Muxed lowest rendition demux audio only
6. Alternate rendition/CDN, re-resolve signed URL on 403 (resume by segment index)
7. Same-tab clone / live capture floor (always on)
DRM (mediaKeys/encrypted): native subs batch-translate only, never audio.

### Discovery
webRequest observational (onBeforeRequest + onHeadersReceived content-type) + DOM scan + platform resolvers + MAIN-world hooks. DNR only for Referer/Origin header fix (scoped session rule, extension requests only). Optional per-origin host permissions requested on Start click (no await before request), fetch in offscreen doc (CORS-exempt), never content script.

### Engine
Offscreen document (BLOBS/WORKERS reasons, no AUDIO_PLAYBACK) + dedicated worker; SW thin router (30s idle/5min kill). Spool-first: single reader loop → OPFS bytes + IndexedDB manifest, byte-credit backpressure, descriptors only in RAM queue. Probe OPFS in Brave first; IndexedDB-blob fallback same architecture.

### Chunk pipeline (process-as-arrives, never wait full download)
2-min primer → 5-min tiles (10-min quota mode), 2-3s overlap silence-snap, 4 parallel Whisper uploads (1 slot reserved seek/playhead), priority P0 primer/seek, P1 ahead, P2 forward, P3 backfill. Transmux copy first; else WebCodecs decode→Opus 40kbps mono ogg (1.5MB/5min); WAV fallback. Switch live→exact at lead ≥60s cue boundary, hysteresis, per-chunk failover, circuit breakers, hedging only cheap fetches.

### Rejected / backup-only
- yt-dlp WASM/Pyodide: proven (AnyDownload ~10.5MB) but update treadmill + MV3 remote-code ban; native host fastest but install friction — optional power mode later, not v1.
- ffmpeg.wasm: 32MB, whole-file, MT useless for audio + COOP/COEP breaks tabCapture; lazy single-thread fallback only if Mediabunny rejection rate proves it.
- mp4box.js diagnostic fallback; mux.js TS only.
- Parallel range: 3-4 workers 4-8MiB bounded chunks helps throttled/H1.1 only; H2/H3 near-zero; cap to not starve playback.

### Timing @200Mbps
First exact ~5-10s any length; 1h full exact ~30s-2min; download audio-only 1h ≈ 43-58MB ≈ 2-5s. Bottleneck = Whisper+translation+upload, overlapped by chunking.

### Risks to verify in Brave
OPFS sync handles, offscreen DNR matching, googlevideo fetch host permission, Mediabunny copy-trim version behavior, Groq free cut 14 Dec.

## Update 2026-12-12: audio-only clarification, cache, buffered ranges (12 agents)

### Audio ONLY, never video
- HLS/DASH/YouTube/JW: separate audio rendition exists, download only audio bytes (~22-58MB/hour).
- Direct MP4: moov sample tables allow range-fetching only audio chunks (Mediabunny CustomSource prefetch none, verify 206, byte budget). True audio-only transfer.
- Muxed WebM/fMP4: no per-sample index, cannot skip video bytes practically. Rule: do not download; use live/clone fallback, or explicit exception stream-discard. Default: no video download.
- Existing subtitle track first: zero audio download needed.

### Cache 100 caption files
- IndexedDB extension origin (not page), meta+payload stores, compact cues, 100 files ~5-15MB typical.
- LRU eviction >100, byte cap 50MB, unlimitedStorage permission, only complete files.
- Identity layered: platform ID (yt:/vimeo:) + duration guard, normalized manifest/page URL hash (strip signed params, never store tokens), title+duration candidates, transcript shingle/audio fingerprint verify. False hit worse than miss.
- Revisit same video: instant exact captions, zero regeneration/quota.

### Browser buffered audio
- video.buffered/SourceBuffer.buffered = time ranges only, no bytes. Already-buffered audio cannot be extracted retroactively.
- Prospective: MAIN-world document_start MSE appendBuffer hook copies audio segments as player buffers ahead. Caveats SPA timing, seeks, DRM encrypted.
- So plan: own audio download ahead (primary), MSE hook optional bonus, never rely on buffer extraction.

### Per-site fastest + backup
YouTube timedtext intercept > VISIONOS audio itag249/139; JW .m4a AAC; Vimeo config DASH/HLS audio; Wistia Audio asset; Brightcove HLS/DASH audio; generic sniff webRequest manifests/audio, fetch from SW/offscreen CORS-exempt, DNR Referer fix.
Backup ladder parallel-probe hedged, failover at chunk boundaries, completed chunks never discarded, signed URL re-resolve, circuit breaker.
Pipeline process-as-arrives: 2min primer -> 5min chunks, OPFS per-chunk files, offscreen workers, switch lead>=60s.
DRM: native subs if exposed, tabCapture may be silent (detect), live: no ahead possible.
