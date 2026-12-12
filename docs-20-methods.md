# Lingo — 20 audio-extraction methods, priority order

Research: 20 agents, 12 Dec 2026. Popular downloaders studied: IDM, Video
DownloadHelper, Cat-Catch (~23.6k★), puemos/hls-downloader (~2.7k★),
yt-dlp (~210k★, 1700+ extractors), Mediabunny (~7.3k★), mp4box.js,
ffmpeg.wasm, FlowPick, Video-grabber, sniff-hls, open-downloader.
All converge: webRequest sniff → manifest parse → parallel segment fetch →
merge/transmux. Lingo copies that workflow, audio-only, chunks to Whisper
instead of merging to a file. First source that proves itself (2-min primer)
wins the whole video; race only runs at start.

## Priority ladder (fastest/most reliable first, all race in parallel)

| # | Method | Status |
|---|---|---|
| 1 | Saved caption cache (100 files, IndexedDB) | ✅ built |
| 2 | YouTube timedtext (manual > ASR; POT-intercept + Innertube clients) | ✅ built, POT intercept to add |
| 3 | Native subtitle track file (VTT/SRT/TTML/ASS) + textTracks cue harvest | ✅ built + wired (subtitle-track + cue-track rungs) |
| 4 | HLS subtitle rendition (segmented WebVTT) | ✅ built + wired (downloadExactHlsSubtitles; X-TIMESTAMP-MAP offset not applied) |
| 5 | DASH text AdaptationSet (TTML/wvtt/stpp) | ✅ built + wired (dash-text-rendition rung) |
| 6 | Provider config adapters (JW .m4a+VTT, Vimeo, Brightcove, Cloudflare, Mux, Bunny) | ✅ JW/Vimeo/Cloudflare/Brightcove wired (provider rung; Brightcove needs exposed policy key; Mux/Bunny built 12 Dec eve) |
| 7 | webRequest-sniffed HLS audio rendition (lowest intelligible, AES-128) | ✅ built |
| 8 | DASH audio AdaptationSet (lowest ≥64k, main role, language) | ✅ built |
| 9 | Player-internals manifest (JW/Video.js/hls.js/dash.js/Shaka globals + offline storage tap) | ✅ built |
| 10 | Manifest-body clone (fetch/XHR hook, signed manifests) | ✅ built + wired (body rides candidate, served locally in offscreen) |
| 11 | Sniffed pure-audio file (m4a/mp3/opus, range chunks) | ✅ built |
| 12 | Direct MP4 audio-sample ranges (moov index, wire audio-only) | ✅ built |
| 13 | Direct fragmented MP4 audio runs (moof walk) | ❌ planned; progressive WebM cue-indexed audio-block demux ✅ built (dense audio cues only, else muxed_webm refusal) |
| 14 | Segment-URL pattern inference (manifest hidden, plain segment GETs) | ✅ built + wired (segment-template rung, background listSegments) |
| 15 | MSE SourceBuffer appendBuffer audio capture (rolling exact) | ✅ built + wired (speculative assembler, post-race fallback before clone; prospective only) |
| 16 | Same-tab clone-ahead tabCapture PCM | ✅ built, realtime-bound |
| 17 | Live tabCapture exact accumulation | ⚠️ live floor only |
| 18 | yt-dlp native-messaging power rung (optional, later) | ❌ deferred: install friction |
| 19 | External subtitle DBs BYOK (Wyzie/SubDL/OpenSubtitles) | ❌ deferred: matching risk |
| 20 | Live/DVR HLS following (EVENT/DVR-behind exact) | ❌ planned; live edge = live captions |

Cross-cutting fixes from research: DNR Referer/Origin lease for
hotlink-gated CDNs (building), credentials:'include' everywhere,
signed-URL refresh re-probe ✅ wired (401/403 → background re-probe → rerun candidate), language/default-track ranking over bitrate,
descriptive-audio exclusion, DRM candidate filtering before rank,
encrypted HLS init decrypt, fetch priority + backpressure.

Rejected: ffmpeg.wasm (31MB, whole-file, breaks audio-only), yt-dlp WASM
(update treadmill), server relay (cost/privacy/IP blocks), muxed lowest
rendition download (video bytes — violates audio-only), DRM bypass (none
of the popular tools do it either; native subs/live is the floor there).

Speed: download is not the bottleneck at 200Mbps; per-request latency is.
Primer 75–120s, then 5/10-min chunks, 4–8 fetch workers, 3–4 Whisper
parallel, first exact ~5–10s typical.
