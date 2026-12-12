# LINGO — Full Handoff Prompt (read this first, completely)

You are taking over an existing project. Do NOT start from scratch, do NOT rebuild what already exists.
Clone: https://github.com/mohitmeenahi/lingo (public). This file is the complete scenario:
what we are building, why, everything already built, what works, what fails, the hard rules,
and the open research questions. Read the code and the docs-*.md files in this repo too.

Your job: extremely deep research (GitHub repos, Reddit, YouTube, downloader-extension internals,
docs) + implement whatever is missing so that AUDIO DOWNLOAD STARTS on almost any third-party
website video. Until downloading actually starts, the extension must keep trying backups.

---

## 1. THE AIM (what Lingo is)

"Lingo" is a Brave/Chromium MV3 browser extension for live AI subtitles on ANY website video —
mainly third-party sites, NOT just YouTube. The user watches videos in any language pair
(e.g. Japanese -> English, Spanish -> English) and wants translated captions with essentially
ZERO delay. Delay is his #1 complaint, caption quality #2, caption look #3.

How it is supposed to work, end to end:
1. User opens a video, clicks Lingo popup, presses Start (one click; host permission Allow once).
2. LIVE translated captions run immediately (Gemini Live Translate over tabCapture audio).
3. In the BACKGROUND, the extension obtains the video's AUDIO ONLY (never keep/download video;
   if audio is muxed with video inside segments, extract the audio and discard the video bytes
   immediately, per segment, on arrival).
4. Audio is processed as it arrives — never wait for the full download. Chunk primer plan:
   2-minute chunk -> 5-minute -> 10-minute chunks (5s overlap). First exact caption target 5-10s.
5. Each chunk: Groq Whisper (word + segment timestamps) -> Gemini Flash-Lite batch translation
   (60 cues/batch, playhead-first, timestamps never sent to the translator).
6. This builds an EXACT timed caption file (internal JSON, exportable SRT/VTT with exact times).
7. When exact captions are ready >= 60 seconds ahead of the playhead (or cover to end),
   auto-switch live -> exact with NO permission prompt. Hysteresis so it does not flap.
8. Captions render 0.75s BEFORE the speech (user requirement: "delay bilkul bhi nahi hona
   chahiye" — caption 0.5-1s early). The -0.75s offset is applied only in the renderer;
   exported SRT keeps exact times. Slider range: -2s early to +5s late.
9. Seek-proof: seeking into a covered region shows exact instantly; seeking into a gap falls
   back to live until exact covers it.
10. Caption files are CACHED (IndexedDB, at least 100 files, LRU, 50MB cap, 90-day TTL,
    complete files only). Same video replayed = instant exact from cache, ZERO regeneration.
    Fingerprint: YouTube/Vimeo/Twitch ID -> normalized URL hash (signed params stripped)
    -> title+duration (+-2s guard).
11. A Session dashboard page shows everything: current video, source attempts and why each
    failed, chunks done/total, lead ahead, saved caption files with SRT download/delete.
12. Strictly FREE (₹0): BYOK — user's own Gemini free-tier key + Groq free-tier key.
    No paid services, no server of ours, no card anywhere. Google AI Pro gives NO API access.
    Warning: reported Groq free-tier cut 14 Dec 2026 (100 RPD/model, 30 min audio/hr, 2h/day)
    — large-chunk design survives RPD; verify console limits.

Honest accuracy already told to user: exact timing anchored to speech, Whisper timestamps
typically ~0.1-0.3s, no frame-perfect guarantee, text ~95-98%, never 100%. On-page live mode
cannot be early (caption exists only when Gemini sends it) — exact mode is how early happens.

## 2. PROJECT HISTORY (how we got here, 12 Dec 2026)

- Started from "Avorythm" (MIT, Mohammad Saleh Mahdinejad), a live-translate extension.
  Got it working in Brave (officially Chrome/Edge only; Brave untested by its developer).
  Free Gemini API key via AI Studio; "Gemini connection closed" fixed (re-paste key,
  dubbing engine Gemini 4 Live Translate, disable conflicting extensions).
- User rejected other tools: JaSub (macOS app) deleted, crx-live-translate cannot work in
  Brave (cloud speech recognition missing, on-device English-only), Clean Captions overlay
  extension built then abandoned. Decision: "ek hi extension kar do" — one merged extension.
- Fork merged into "Avorythm Plus", then renamed **Lingo** (user chose from top-10 names).
  New logo: glass speech bubble, sound waves becoming caption lines, circle-fit everywhere.
- Added: own caption renderer (inside video picture, drag + corner resize, 20 style presets,
  Output-only by default — user wants ONLY the translated line, generic Output/Original labels,
  never hard-coded English/Japanese), 16:9 stage chip, per-option reset + undo toast,
  seek detection clearing stale captions, AI sync self-check badge.
- Modes: Low-latency live (on-page), Synchronized (record-ahead player; lead chips
  30s/1m/2m/3m/4m/5m, default 60s), Same-tab Synchronized (hidden audio-only clone ~20s ahead,
  main video muted picture, DelayNode passthrough, drift nudge, direct-video sites only;
  YouTube/MSE/HLS/DRM fall back to recorded player), Perfection preset
  (Synchronized + Whisper precise + Output only), one-click Quick setup.
- Lag work: recording encode 1080p60 -> 720p30 -> 540p24 (2.2 Mbps/96 kbps) for M1/8GB.
- UI: many theme iterations rejected; final = Liquid Glass (research: apple-design skill,
  archisvaze/liquid-glass), macOS Tahoe dark wallpaper background, dark settings page,
  professional English only in UI (no Hinglish labels), Start above the fold, no scroll.
  Position preview = real 10-second looping video. Toggles: off white border/knob, on green.
- Exact-caption engine: user's own idea — live now, perfect file in background, audio ONLY
  (he corrected emphatically: never download video), process-as-arrives, per-site fastest
  method + automatic backup switch, cache >=100 files, auto-recognise replay.
  Research: 15-agent roadmap (docs-full-caption-roadmap.md), 30-agent chunked roadmap
  (docs-chunked-srt-roadmap.md: at 200 Mbps first exact ~5-8s any length, 10-min video full
  exact ~10-20s, 1-hour ~30s-2min, 3-hour ~90s-6min quota permitting; download is never the
  bottleneck, Whisper ~50x realtime + translation + upload are), 20-agent audio-download
  research (docs-audio-download-research.md), 20-methods analysis (docs-20-methods.md).
- Exact engine built, then Session dashboard, then backup methods in waves after real-site
  failures: network sniffing, HLS TS transmux, clone fallback, failover ladder, parallel race,
  DASH, player-config probe, provider adapters (JW/Vimeo/Cloudflare/Brightcove/Mux/Bunny),
  DASH text, manifest-body clone, WebM cue demux, signed-URL refresh, muxed-HLS audio
  extraction, low-latency PCM rolling fallback. 152/152 node tests pass. NOT live-tested
  end-to-end in Brave on the failing site — that is the open problem (section 6).
- Repo published public 13 Dec 2026: https://github.com/mohitmeenahi/lingo
  NOTE: binary assets (icons/logo/preview.mp4/bg.jpg/fonts) are NOT in the repo snapshot;
  code references them under assets/ and icons/. Add placeholders or ask user for them.

## 3. ARCHITECTURE / FILE MAP

MV3, minimum Chrome 116. Permissions: activeTab, tabCapture, offscreen, storage, scripting,
webRequest (observational), declarativeNetRequestWithHostAccess. Host: Gemini API, YouTube.
Optional host: api.groq.com, <all_urls> (requested on Start click in popup; denial must NOT
block live captions). No manifest content_scripts — background injects content scripts.
Settings: single object in chrome.storage.local, schema in core.mjs.

- manifest.json — MV3 manifest (above).
- background.js — service worker: Start/stop, tabCapture, injection, media sniff store,
  DNR Referer/Origin lease, session-status, exact probe/refresh relay, playhead probe.
- content.js — on-page caption renderer, exact pill (Preparing / Exact ✓ Xm ahead / cached;
  click = SRT download), live<->exact scheduler (>=60s lead), drag/resize, presets.
- caption-track.js — caption track model. core.mjs — settings schema/defaults/presets.
- offscreen.html/js — offscreen document: live Gemini pipeline, exact race runner,
  Whisper/translation calls, speculative PCM recorder, exactStatus() snapshot.
- popup.html/css/js — Liquid Glass popup, Start, mode/language, Quick setup, Session button.
- options.html/css/js — settings page (dark), keys (BYOK, remember-key), consents.
- player.html/css/js — Synchronized recorded player + sync-check badge.
- session.html/css/js — Session dashboard (polls status 1.5s, cache 6s): current session,
  source attempts with plain-language reasons + retry countdown, saved files (SRT/delete).
- exact-engine.js — chunk ledger 2->5->10min, IndexedDB cache (100 LRU/50MB/90d),
  fingerprinting, cue stitching, auto-switch lead/hysteresis, SRT/VTT export, audio-only guard.
- exact-failover.js — parallel race scheduler: priority, grace windows, winner aborts losers
  (race_lost), per-rung isolated cue state, attempt log, retry/backoff, coded reasons.
- exact-youtube.js — timedtext only, zero audio/video download; discovery: injected
  playerResponse -> Innertube VISIONOS/ANDROID -> watch page -> legacy list; manual track
  preferred; target-language track used as-is (zero Gemini spend); json3 ASR roll-up.
- exact-hls.js — HLS: lowest-bitrate audio rendition, 8-parallel segments, AES-128 decrypt
  (rotation/sequence IV), TS demux (PAT/PMT/PES, PTS) + transmux AAC->M4A / MPEG->MP3
  (bare ADTS .aac is NOT Groq-uploadable), LATM/LOAS, subtitle rendition, muxed extraction
  (TS + fMP4 strip: drop non-audio trak/trex/pssh, keep only audio traf, rebuild mdat,
  fix trun offsets, video discarded per segment; encrypted enca/sinf/senc refused preflight).
  SAMPLE-AES/DRM/muxed-only (pure rung) refused with coded reasons.
- exact-dash.js — DASH audio + text AdaptationSets, MPD parse, SegmentTemplate/Timeline
  (r=-1, PTO)/List/Base, BaseURL hierarchy, fMP4/WebM/ADTS, stpp/wvtt sample extraction,
  TTML parser, DRM refusal.
- exact-direct.js — progressive MP4 audio-track range demux (box walk skips mdat unread,
  only exact audio-sample ranges fetched, rebuilt audio-only .m4a; RangeReader requires 206);
  WebM audio-only demux only with dense per-audio-block Cues (otherwise muxed_webm refusal).
- exact-providers.js — JW, Vimeo, Cloudflare Stream, Brightcove, Mux, Bunny adapters.
- exact-segments.js — segment-URL pattern inference. exact-mse.js + mse-capture.js —
  MSE appendBuffer capture (rolling). exact-clone.js — clone-ahead + PCM rolling recorder
  (60s primer -> 2/5/10min slices, WAV chunks, silence guard, seek/pause/drift, timeScale).
- media-sniff.mjs — webRequest sniffing: per-tab m3u8/mpd/mp4/audio/subtitle URLs,
  content-type classification for extensionless CDNs; segments/googlevideo/API excluded;
  bounded store (24/tab, 32 tabs, 30-min TTL), session-storage mirror across SW restarts.
- page-player-probe.js + player-probe-bridge.js + player-config.mjs — MAIN-world probe:
  JWPlayer/Video.js/hls.js/Dash.js/Shaka hooks (existing + late-loaded via defineProperty),
  iframe embeds, <source>/<track>, textTracks cues, fetch/XHR manifest-body clone
  (<=512KiB, #EXTM3U/<MPD validated), trust-boundary validation (caps, http(s) only).
- source-bridge.js — main-media anchors (bind/play/pause/seek/rate/ended + 5s heartbeat)
  for PCM rolling fallback. pcm-worklet.js, capture-store*.mjs, precise-pipeline.mjs
  (Whisper precise), recording-export.mjs, update-notice.mjs.
- *.test.mjs — 152 tests, run: node --test *.test.mjs. node --check every file.
- docs-*.md — roadmaps/research (read them). _locales/ — 50 locales. LICENSE-AVORYTHM (MIT).

## 4. EXACT ENGINE — 16 METHODS, PRIORITY ORDER (parallel race)

Cache is a pre-race gate. Then ALL rungs start SIMULTANEOUSLY. Commit = first usable cues;
highest-priority ready rung wins after a grace window (YouTube 5s, subtitle 3s, HLS/DASH 1.5s,
audio 1s, direct 0) so a free subtitle track beats a Whisper primer but a hung rung never
blocks. Winner cancels/aborts all losers instantly (race_lost). First proven source does the
WHOLE video — do not re-race per chunk. Transient failures retry with backoff (1s->3s, 6s
for 429); permanent failures fail over immediately. Muxed rung is gated until pure rungs
settle (never download video bytes speculatively). MSE/clone/PCM are post-race
(realtime-bound; committing them would cancel download-ahead winners), PCM tap buffers
speculatively from exact-start, discarded if a download rung wins.

Priority ladder:
1. Cache (IndexedDB, instant, zero regeneration)
2. YouTube timedtext (no download at all)
3. Subtitle track file (sniffed/player VTT/SRT/TTML/ASS)
4. Loaded player cues (textTracks harvest)
5. HLS subtitle rendition
6. DASH text AdaptationSet
7. Provider adapters (JW/Vimeo/Cloudflare/Brightcove/Mux/Bunny)
8. HLS audio rendition (pure audio, lowest bitrate, parallel segments, AES-128, TS transmux)
9. DASH audio
10. Sniffed audio file (whole-file Whisper <=24MB)
11. Direct MP4/WebM audio-track range demux (audio bytes only)
12. Segment-URL pattern inference
13. HLS muxed audio extraction (lowest variant, demux audio, DISCARD video per segment)
14. MSE appendBuffer capture (rolling, post-race)
15. Same-tab clone-ahead record fallback (post-race)
16. Low-latency tabCapture PCM rolling fallback (post-race, last resort)

Plus cross-cutting: webRequest sniffing, player-config probe, manifest-body clone,
DNR Referer/Origin lease (hotlink-gated CDNs, extension-only scoped), credentials on
direct path, signed-URL refresh re-probe (401/403 before any cue -> re-probe -> rerun once),
session attempt log with sanitized reasons (signed URLs never logged).

Studied tools (docs-20-methods.md): IDM, Video DownloadHelper, Cat-Catch (~23.6k stars),
puemos/hls-downloader, yt-dlp (~210k stars), Mediabunny. All converge: webRequest sniff ->
manifest parse -> parallel segment fetch -> merge/transmux. Lingo copies that, audio-only,
chunks to Whisper. Rejected: yt-dlp WASM v1 (update treadmill), ffmpeg.wasm whole-file
(32MB) except lazy fallback, Cobalt (server). DRM: native subs/live only — no popular
tool bypasses it. Docs-20 status: #1-12, #14, #15, #16 built; #13 partial (fragmented-MP4
moof walk planned); #17 live floor; #18 yt-dlp native + #19 external subtitle DBs deferred;
#20 live/DVR planned.

## 5. KEYS / BYOK / FREE-TIER RULES

- Gemini free-tier key (AI Studio) + Groq free-tier key, entered by user in options,
  stored locally, remember-key default on, consents ticked in Quick setup.
- NEVER put a real API key in code, repo, chat, or logs. Keys are BYOK only.
- Live: Gemini Live Translate (gemini-4-live-translate; 3.5 also exists). Dubbed voice OFF
  by default (quota); if on, Gemini 3.8 Flash TTS preferred for exact words.
- Exact transcription: Groq Whisper large-v3/turbo rotation. Translation: Gemini Flash-Lite.
- YouTube exact needs only Gemini key; direct/HLS/DASH need Groq key + host permission.
- Strict ₹0: no paid tier, no top-up, no card, no developer-paid proxy. Public-release
  options researched: BYOK guided setup (recommended); Google-login-instead-of-API is NOT
  possible now (OAuth bills developer project; per-user quota Ultra+approval only).

## 6. THE FAILING CASE (the open problem — fix this)

Real test, third-party site (jav.guru), HLS stream, NO subtitle rendition, audio+video
MUXED together, no separate audio rendition. Live captions run; exact preparation fails;
downloading never starts. Session dashboard showed: HLS subtitles failed (none exists),
HLS audio failed (muxed_only refusal — before muxed rung existed), MSE capture failed
(no clear audio segments / non-MSE playback), clone skipped (low-latency mode).
Then muxed-HLS extraction + PCM rolling fallback were built and shipped to the user's Mac,
but user reports: "It's still not able to download." We do NOT yet know which rung fails
now or why — no fresh Session screenshot/diagnostics yet. First task: instrument/diagnose
so the Session page (or an exportable debug log) shows exactly which rung was tried,
HTTP status, manifest structure, variant/codecs, segment format, and coded reason;
then fix the root cause. Possible causes to check: manifest/variant selection, TS vs fMP4,
AC-3/E-AC-3/Opus-in-TS (currently refused — no decoder), encryption, signed/expiring URLs,
Referer/Origin/CORS, host permission not granted, Brave-specific behaviour, iframe player,
blob URLs, muxed rung gating delayed by a hanging pure rung, Groq key/permission/consent
missing, race commit logic, offscreen lifecycle.

## 7. HARD RULES (do not violate)

- AUDIO ONLY: never download/keep video. Muxed segments: extract audio, discard video
  immediately per segment. Pure-audio rungs refuse muxed streams.
- Captions 0.75s EARLY in exact/synchronized modes. Exported SRT exact times.
- Parallel race, priority order, winner cancels rest instantly. First proven source does
  the whole video; do not re-race every chunk.
- UNTIL downloading actually starts (percentage/progress), keep trying backups. Never give
  up silently — Session page must show attempts + reasons.
- Live captions must start immediately and must never be blocked/delayed by exact prep,
  permission denial, or exact failure. Exact is fire-and-forget from Start.
- Strictly free BYOK (section 5). No keys in code/repo/chat.
- UI professional English only. Output-only captions by default. Generic Output/Original
  labels (any language pair). Start above the fold, no scroll. Liquid Glass dark theme.
- Brave first (user's browser, M1 MacBook Air 8GB). Extension reload is manual
  (brave://extensions cannot be automation-controlled); unpacked load.
- Honesty: state limits plainly (DRM, realtime-bound fallbacks, quota). Never claim a fix
  from a setting showing "on" — verify functionally on a real video.

## 8. RESEARCH QUESTIONS (answer all, deeply, with sources)

1. How do the best/popular downloader extensions (IDM, Video DownloadHelper, Cat-Catch,
   etc.) ACTUALLY extract audio from any third-party website video, internally, step by
   step? What do they do that Lingo is missing?
2. List EVERY possible method to get audio from any website video in a browser extension —
   at least 20 — including ones not built. For each: how it works, GitHub repos (name,
   stars, licence), speed, reliability, sites covered, failure modes.
3. Muxed HLS (audio+video together, no audio rendition): fastest, most reliable way to get
   audio-only chunks for Whisper? Which libraries/repos do segment demux best in-browser?
   Include AC-3/E-AC-3/Opus-in-TS handling.
4. Why might the muxed-extraction rung still fail on the section-6 site? Every possible
   cause + how to diagnose and fix each.
5. Correct priority order of all methods (fastest/most reliable first) and race/commit
   logic so downloading starts as fast as possible and never gives up until it starts.
6. Evaluate: native messaging host (yt-dlp/ffmpeg on user's machine), companion app,
   WebCodecs, MediaRecorder/captureStream, AudioContext/MediaElementSource, service-worker
   fetch interception, declarativeNetRequest tricks, chrome.debugger Network domain,
   offscreen documents, OPFS. Feasibility in Brave MV3, speed, user friction, policy risk.
7. Handling: iframe-embedded players, blob:/MSE players, signed/expiring segment URLs,
   hotlink protection, geo/IP-bound URLs, AES-128/SAMPLE-AES, live streams, 3-8 hour videos.
8. What to ADD, in what order, to succeed on almost any third-party site? Implementation
   roadmap with code-level detail.
9. Any GitHub repo to directly integrate (not just study)? Licence check (MIT upstream).

## 9. NEXT STEPS (in order)

1. Diagnose section 6: add/export debug diagnostics; reproduce with a muxed-HLS test stream;
   fix root cause; verify download percentage starts and exact lead grows.
2. Live-test matrix: YouTube (timedtext), direct MP4, fMP4 HLS, TS HLS (pure + muxed),
   DASH, Mux/Bunny/JW/Vimeo, deny <all_urls> (live+YouTube still work), stop mid-prep,
   seek far (live -> re-enter exact), replay (cached instant), SRT pill-click export.
3. Implement missing methods from section 8 research (candidates: fragmented-MP4 moof walk,
   AC-3/Opus decode via WebCodecs, yt-dlp native-messaging optional rung, external subtitle
   DBs, live/DVR handling, YouTube-iframe embedUrl consumption, signed-URL refresh for DASH).
4. Keep tests green (node --test *.test.mjs), add tests per rung, node --check all files.
5. Restore binary assets into repo (icons/logo/preview/bg/fonts) so clone-and-load works.
6. Verify Groq free-tier limits (reported cut 14 Dec 2026) and adapt chunking if needed.

Be honest about hard limits (DRM etc.). No method should be left out.
