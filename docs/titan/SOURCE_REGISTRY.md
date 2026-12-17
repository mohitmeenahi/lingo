# CaptionFlow TITAN 2.0 — Subtitle & Audio Source Registry

**Registry Schema Version:** `2.0.0`  
**Verification Scale (`§73`):**  
- `L0` — Research candidate  
- `L1` — Documentation and access mechanism verified  
- `L2` — Adapter implemented  
- `L3` — Controlled integration test passed  
- `L4` — Real authorized media test passed  
- `L5` — Failure and recovery tests passed  

Only `L2+` entries backed by code and tests are marked operational. Research findings are strictly honest about discontinued services, Cloudflare/scraping walls, and mandatory user API keys.

---

## 1. Subtitle Repository Seed List Audit (`§§60–66`)

| Service / Project | Research Status | Verified Access / Auth Mechanism | Integration Tier | Decision & Notes |
| --- | --- | --- | --- | --- |
| **OpenSubtitles.com** | Operational | REST API v1 (`https://api.opensubtitles.com/api/v1/`), mandatory `Api-Key` + strict custom `User-Agent`, JWT Bearer via `/login` (max 1 login/sec), VIP redirection to `vip-api.opensubtitles.com` | **L1** | Documented & cataloged in `titan-sources.mjs`; requires user-supplied key + custom User-Agent; never auto-enabled with hardcoded keys. |
| **OpenSubtitles.org XML-RPC** | **Discontinued** | Legacy XML-RPC API shut down permanently for third-party clients | **Excluded** | Do NOT build XML-RPC adapters. |
| **SubDL** | Operational | `GET https://api.subdl.com/api/v1/subtitles`, `?api_key=` / `X-API-Key`, search by IMDb/TMDB/SD ID or title (`subs_per_page <= 30`, free tier 50 downloads/day) | **L1** | Documented; optional user API key pathway only. |
| **Subsource** | Operational | Public REST API v1 (`https://api.subsource.net/api/v1`), `X-API-Key` header (`60 req/min` free) | **L1** | Replaced Subscene; requires user API key. |
| **Gestdown (Addic7ed proxy)** | Operational | OpenAPI v3 caching proxy at `https://www.gestdown.info` using TVDB ID & release matching | **L1** | Clean alternative to fragile Addic7ed HTML scraping. |
| **Addic7ed** | Restricted / Anti-bot | No official public API; HTML endpoints aggressively rate-limited | **Excluded** | Routed conceptually via Gestdown (`L1`). |
| **Podnapisi** | Legacy Operational | Unofficial `sXML=1` XML/JSON web query parameters; name/season/episode matching | **L0** | Research candidate; unstable schema without official API SLA. |
| **Subscene** | **Permanently Closed** | Closed May 2024 | **Excluded** | Excluded; community migrated to Subsource/SubDL. |
| **Subf2m** | **Defunct / Blocked** | Widespread downtime and domain closures following Subscene shutdown | **Excluded** | Unsuitable as a reliable provider. |
| **SubtitleCat** | Limited Web Utility | No public developer REST API; machine-translated web utility | **L0** | Not used as an automatic backend source. |
| **Jimaku (`jimaku.cc`)** | Operational | API token from user account; moderated anime & Japanese dorama subtitles | **L1** | Modern replacement for Kitsunekko. |
| **Kitsunekko** | Legacy Fallback | Static unmoderated archive, periodic downtime | **L0** | Secondary legacy archive behind Jimaku. |
| **Napiprojekt** | Operational (HTTPS) | File-chunk MD5 hash matching for Polish subtitles (`napi-py` ecosystem), strict HTTP 429 pacing | **L1** | Useful where full file hash exists; documented for L1 completeness. |
| **Titlovi** | Donor-Gated API | Balkan languages + English; API key requires supporter/trial account | **L0** | Excluded from keyless zero-config defaults. |
| **LegendasDivx / Legendas.net** | Web-Only / Scraping | No public official REST API; requires auth scraping | **Excluded** | Incompatible with clean authorized extension fetch policy. |
| **TVsubtitles / Subs4Free / Subs4Series / YIFY Wrappers** | Scrapers / Mirrors | Unofficial HTML scrapers or unstable mirror domains | **Excluded** | Violates reliability & non-fragile scraping rules. |
| **BS.Player API** | **Deprecated / Broken** | Depended on shut-down OpenSubtitles XML-RPC / legacy aggregators | **Excluded** | Permanently excluded. |
| **Podcasting 2.0 (`<podcast:transcript>`)** | **Operational Spec** | Open RSS namespace supporting `application/json`, `text/vtt`, `application/x-subrip` | **L3** | JSON/VTT/SRT transcript parser implemented & tested (`parseTimedJsonCues`). |
| **TED / Wikimedia Commons TimedText** | Operational Public Endpoints | TED `transcript.json` (`captions[]`) & Wikimedia `action=query&prop=timedtext` | **L3** | JSON/SRT/VTT formats supported directly in `titan-sources.mjs` & `media-sniff.mjs`. |
| **YouTube / Vimeo / Wistia / JW / Cloudflare / Brightcove / Mux / Bunny / Dailymotion** | Operational | Native platform APIs & JSON texttrack endpoints | **L5** | Production-integrated in `exact-youtube.js`, `exact-providers.js`, `offscreen.js`. |
| **Bazarr / Subliminal / Kodi Add-ons** | Architecture Reference | Multi-provider priority + credential gating + release scoring | **Applied** | Patterns applied cleanly in `exact-failover.js`, `verifySubtitleCandidate`, and `titan-sources.mjs`. |

---

## 2. Thirty Subtitle Acquisition Categories (`§68`)

| # | Category | Implementation / Status | Level |
| --- | --- | --- | --- |
| 1 | Previously saved CaptionFlow captions | `ExactCache` IndexedDB (`lingo-exact-v1`) | **L5** |
| 2 | Previously imported subtitle files | `ExactCache` pinned imported entries (`library-store.mjs`) | **L5** |
| 3 | HTML5 `TextTrack` | `content.js` textTracks cue harvest (`cue-track`) | **L5** |
| 4 | HTML `<track>` elements | Sniffed `.vtt/.srt/.ttml/.ass` DOM extraction | **L5** |
| 5 | Accessible player caption APIs | `media-sniff.mjs` player config & manifest bridge | **L5** |
| 6 | Accessible WebVTT resources | `media-sniff.mjs` VTT parser + `subtitle-import.mjs` | **L5** |
| 7 | Accessible SRT resources | `media-sniff.mjs` SRT parser + `subtitle-import.mjs` | **L5** |
| 8 | TTML or XML captions | `parseTtmlCues` supporting `dur`, `begin/end`, `t`/`ticks`/`f`, `seq`/`par` | **L5** |
| 9 | Timed JSON transcripts | `parseTimedJsonCues` (Podcasting 2.0, TED, YouTube `json3`, arrays) | **L3** |
| 10 | HLS subtitle renditions | `exact-hls.js` `downloadExactHlsSubtitles` | **L5** |
| 11 | DASH text adaptation sets | `exact-dash.js` `stpp`, `wvtt`, `TTML` | **L5** |
| 12 | Embedded MP4 subtitle tracks | `wvtt` / `stpp` sample extractors | **L5** |
| 13 | Embedded MKV/WebM subtitle tracks | WebM TrackEntry identification (`exact-direct.js` drops subtitle blocks when audio extracting; text tracks via player/native container) | **L4** |
| 14 | Accessible in-band closed captions | Browser TextTrack & MSE text samples | **L4** |
| 15 | Official platform caption APIs | YouTube, Vimeo, Wistia, JW, Brightcove, Cloudflare, Mux, Bunny | **L5** |
| 16 | Publisher-provided transcripts | Direct sidecar / Podcasting 2.0 / TimedText URLs | **L3** |
| 17 | Educational caption repositories | WebVTT / Timed JSON / SRT courses (Coursera/edX/Khan page tracks & Internet Archive public courses) | **L4** |
| 18 | Podcast timed transcripts | `parseTimedJsonCues`, `parseLrcCues`, VTT `<v>` speaker stripping | **L3** |
| 19 | Licensed subtitle repository APIs | OpenSubtitles v1 / SubDL v1 / Subsource v1 documented (key-gated) | **L1** |
| 20 | Public-domain archives | Internet Archive metadata & Wikimedia TimedText compatible | **L3** |
| 21 | Open-license caption collections | Direct URL / local ZIP library restore | **L5** |
| 22 | User-provided subtitle URLs | `subtitle-track` + import URL/clipboard paste | **L4** |
| 23 | User-imported local subtitle files | `Caption Library -> Import` (SRT/VTT/ASS/SSA/SBV/LRC/SAMI/SUB/JSON) | **L5** |
| 24 | Authorized local companion subtitles | `native-ytdlp` sidecar discovery (opt-in) | **L3** |
| 25 | User-configured authorized repositories | `external-subtitles` with identity verification gate | **L4** |
| 26 | Accessible subtitle sidecar files | SBV, LRC, SAMI/SMI, MicroDVD `.sub`, MPL2 added in `titan-sources.mjs` | **L3** |
| 27 | Supported segmented subtitle streams | Segmented HLS WebVTT + DASH SegmentTemplate/SegmentList | **L5** |
| 28 | Accessible structured accessibility transcripts | WAI/ARIA & semantic WebVTT/TTML sanitized cues | **L4** |
| 29 | Bitmap subtitle extraction & OCR (PGS/VobSub) | Explicitly excluded from in-extension raster OCR (`L0` researched; optional companion-only future path) | **L0** |
| 30 | Existing verified caption exports & backups | `zip-codec.mjs` SHA-256 verified ZIP archives | **L5** |

---

## 3. Thirty-Five Primary Audio Acquisition Paths (`§81`)

| Paths | Capability Group | Class | Level | Implementation Modules |
| --- | --- | --- | --- | --- |
| 1–3 | Cached / imported local audio & video tracks | A | **L5** / **L2** | `exact-engine.js`, `library-store.mjs` |
| 4–8 | Direct MP3, WAV, AAC/M4A, OGG/Opus, FLAC | A | **L5** | `exact-direct.js`, `offscreen.js` |
| 9–12 | Progressive MP4, WebM, MKV/MOV (HTTP Range audio-only extraction) | A | **L5** | `exact-direct.js`, `exact-segments.js`, `exact-flv.js` |
| 13–16 | Range-requested standalone & alternate audio renditions | A / B | **L5** | `exact-direct.js`, `exact-hls.js`, `exact-dash.js` |
| 17–20 | HLS separate audio, muxed fMP4 strip, MPEG-TS AAC demux (video discarded per segment) | B | **L5** | `exact-hls.js` |
| 21–24 | DASH audio AdaptationSets, fMP4, CMAF, low-latency segments | B | **L5** | `exact-dash.js` |
| 25–28 | Publisher downloads, Podcast enclosures, platform media APIs, user media URLs | A / B | **L5** | `exact-providers.js`, `exact-youtube.js`, `media-sniff.mjs` |
| 29–32 | `captureStream` / `MediaStream` / Web Audio / AudioWorklet | C / D | **L4** | `exact-clone.js`, `exact-mse.js`, `offscreen.js` |
| 33–34 | `chrome.tabCapture` live stream / authorized tab PCM rolling | D | **L5** | `background.js`, `offscreen.js` (`pcm-rolling`) |
| 35 | Optional local Native Messaging (`yt-dlp` + `ffmpeg` audio-only) | C | **L3** | `exact-native.js`, `native-host/` |
