You are an expert browser-extension engineer. Do EXTREMELY deep research (GitHub repos, Reddit, YouTube, docs, extension source code) and answer my questions at the end. Do not give generic advice. Give concrete methods, repo names with stars, how each works internally, and exactly how to implement it in my extension.

== WHAT I AM BUILDING ==
"Lingo" — a Brave/Chromium MV3 browser extension for live AI subtitles on ANY website video (mainly third-party sites, NOT just YouTube).
- User presses Start. Live translated captions run immediately (Gemini Live, tabCapture audio).
- In background, the extension must obtain the video's AUDIO ONLY (never keep/download video; if audio is muxed with video in segments, extract audio and discard video immediately), process it in chunks (2-min primer -> 5-min -> 10-min), transcribe with Groq Whisper (word timestamps), translate with Gemini Flash-Lite batches, and build an exact timed caption file (SRT internally JSON).
- When exact captions are ready >=60s ahead of playhead, auto-switch live -> exact. Captions show 0.75s BEFORE speech. Seek-proof.
- Caption files cached (100 files, IndexedDB), same video replay = instant exact, no regeneration.
- Strictly free (₹0): Gemini free tier + Groq free tier keys (BYOK). No paid services, no server of mine.
- Session dashboard page shows every source attempt, why it failed, chunks, lead ahead, saved files.
- All download methods race IN PARALLEL with priority order; first proven source wins and does the whole video; rest cancel instantly. Until downloading actually starts, it must keep trying backups.

== CURRENT PROGRESS (already built) ==
14-16 methods racing in parallel, priority order:
1. Cache (IndexedDB, 100 files LRU)
2. YouTube timedtext (playerResponse/Innertube, json3)
3. Subtitle track file (sniffed VTT/SRT/TTML/ASS)
4. Loaded player cues (textTracks harvest)
5. HLS subtitle rendition
6. DASH text AdaptationSet (WebVTT/TTML/stpp/wvtt)
7. Provider adapters: JW, Vimeo, Cloudflare Stream, Brightcove, Mux, Bunny
8. HLS audio rendition (lowest bitrate, 8-parallel segments, AES-128 decrypt, TS transmux AAC->M4A)
9. DASH audio (MPD parser, SegmentTemplate/Timeline/List/Base)
10. Sniffed audio file (whole-file Whisper <=24MB)
11. Direct MP4/WebM audio-track range demux (audio bytes only)
12. Segment-URL pattern inference
13. HLS muxed audio extraction (lowest variant, demux audio, discard video; gated until pure rungs settle)
14. MSE appendBuffer capture (rolling)
15. Same-tab clone-ahead record fallback
16. Low-latency tabCapture PCM rolling fallback
Also: webRequest network sniffing (m3u8/mpd/mp4/audio/subtitle URLs per tab), page-world player probe (JW/Video.js/hls.js/Dash.js/Shaka hooks, fetch/XHR manifest clone), DNR Referer/Origin lease for hotlink-gated CDNs, signed-URL refresh re-probe, retry with backoff, session dashboard with attempt reasons.
Studied: IDM, Video DownloadHelper, Cat-Catch (~23.6k stars), puemos/hls-downloader, yt-dlp (~210k stars), Mediabunny. All converge: sniff -> manifest parse -> parallel segment fetch -> merge. yt-dlp WASM rejected (update treadmill), ffmpeg.wasm rejected (32MB whole-file), DRM = native subs/live only.

== THE FAILING CASE (real test) ==
Third-party site (jav.guru), HLS stream, NO subtitle rendition, audio+video MUXED together, no separate audio rendition. Result: exact preparation failed, only live captions ran. Attempts: HLS subtitles failed (none), HLS audio failed (muxed refused before muxed-extraction rung was added), MSE capture failed (no clear audio segments appended / non-MSE playback), clone skipped (low-latency mode). Muxed-extraction + PCM rolling were then added but download STILL does not start on this site. I do not yet know which rung fails now or why.

== MY QUESTIONS — research deeply and answer all ==
1. How do the best/popular downloader extensions (IDM, Video DownloadHelper, Cat-Catch, etc.) ACTUALLY extract audio from any third-party website video, internally, step by step? What do they do that I am missing?
2. List EVERY possible method to get audio from any website video in a browser extension — at least 20 — including ones I have not built. For each: how it works, GitHub repos (name, stars, licence), speed, reliability, which sites it covers, failure modes.
3. Specifically for muxed HLS (audio+video together, no audio rendition): what is the fastest, most reliable way to get audio-only chunks for Whisper? Segment demux? Which libraries/repos do this best in-browser?
4. Why might my muxed-extraction rung still fail on such a site? List every possible cause (manifest structure, variant selection, segment format TS vs fMP4, encryption, signed URLs, Referer/Origin/CORS, host permissions, Brave-specific issues, player in iframe, blob URLs, etc.) and how to diagnose + fix each.
5. What is the correct priority order of all methods (fastest/most reliable first), and the correct race/commit logic so downloading starts as fast as possible and never gives up until it starts?
6. Are there methods using: native messaging host (yt-dlp/ffmpeg installed on user's machine), companion app, WebCodecs, MediaRecorder on captureStream, AudioContext/MediaElementSource, service-worker fetch interception, declarativeNetRequest tricks, debugger protocol (chrome.debugger Network domain), offscreen documents, OPFS? Evaluate each: feasibility in Brave MV3, speed, user friction, store-policy risk.
7. How to handle: iframe-embedded players, blob:/MSE players, signed/expiring segment URLs, hotlink protection, geo/IP-bound URLs, AES-128/SAMPLE-AES, live streams, very long videos (3-8 hours)?
8. What would you ADD to my extension, in what order, to make audio extraction succeed on almost any third-party site? Give an implementation roadmap with concrete code-level detail.
9. Any GitHub repo I should directly integrate (not just study)? Check licence compatibility (my extension is a personal fork, MIT upstream).

Be honest about hard limits (DRM etc.). I want the complete list — no method should be left out.
