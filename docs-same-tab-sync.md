# Same-tab Synchronized (no recording encode) — design

## Core trick: two playheads, one tab
- Main <video>: picture only, muted, plays at user's position P.
- Hidden clone <audio> (same src, audio-only decode) or hidden <video>: plays at P+B (B = buffer, 8s Gemini Live / 18-20s Whisper), rate 1, unmuted.
- tabCapture captures source-tab audio = clone only (main muted; tabCapture mutes tab speakers anyway, so clone is not heard directly).
- Offscreen: PCM tap (pre-delay) -> existing Gemini/Whisper pipeline; passthrough -> DelayNode(B) -> speakers, so user hears audio synced with main picture.
- Captions scheduled by media time: show cue when main.currentTime >= cue.start - 0.75 (early setting).
- No MediaRecorder, no VP8 encode, no MSE player tab, no OPFS. Load = one extra audio decode.
- Start instantly: clone seeks to P+B at Start; first B seconds have no synced captions (or live captions), then perfect sync forever. Optional wait-buffer mode: pause main, clone rate 2 until gap B (Whisper quality on sped speech must be tested).
- Drift: every 500ms compare clone.currentTime-main.currentTime; nudge clone.playbackRate 0.97/1.03 (preservesPitch) to hold B. Main rate untouched; mirror user pause/rate/seek to clone (clone = main+B), flush captions after seek.
- Dub: schedule dub chunks in offscreen WebAudio at presentation time; duck delayed original gain.

## Feasibility by site type
- Direct mp4/webm src: WORKS (clone audio element). Expected case for third-party site.
- HLS via hls.js / MSE blob: clone cannot reuse blob MediaSource. Fallback: current synchronized player, or fetch HLS segments ahead with extension host permission and decode audio (future).
- YouTube (MSE): clone fails. Better: fetch YouTube caption track (timedtext) for whole video, translate ahead in chunks, sync to currentTime — zero lag, early possible. Fallback current player.
- DRM/EME: clone/capture may be silent; detect silence 2s -> fallback.
- Autoplay: clone muted-autoplay then unmute may be blocked; test in Brave. tabCapture mutes tab output regardless; clone must be unmuted at element level for capture to contain audio (verify).
- CORS: not needed for tabCapture path. captureStream/createMediaElementSource would need CORS-clean media (silence otherwise) — avoid.

## Why single-element tricks cannot work
- Pause/seek-back: lookahead only lasts B seconds; capture frontier = presentation playhead, gap returns to 0, then live latency returns. Rate <1 does not create media-time gap.
- DelayNode audio alone: audio/captions sync, picture B ahead (lip mismatch).
- Canvas frame ring buffer: memory/JPEG encode heavy. WebCodecs HW H264 delay: possible but still encode + complexity; clone trick is lighter.

## Latency budget
- Gemini Live word lag ~4.8s -> B=8s. Whisper precise window 12s+overlap -> B=18-20s. Plus 0.75s early.
- DelayNode maxDelayTime <180s in Chromium; B=20 fine (~15MB).

## Implementation steps
1. background.js: new playbackMode 'same-tab-sync'; inject overlay (captions on page) + source-bridge extended with clone control; no player tab; tabCapture audio-only (withVideo=false).
2. source-bridge.js: create clone audio, seek P+B, play; mirror pause/seek/rate; drift correction; report clone/main times + clone failure/silence.
3. offscreen.js: synchronized branch without startMediaBridge/MediaRecorder; source -> DelayNode(B) -> sourceGain -> destination; PCM tap unchanged; caption cues -> overlay via background with media-time stamps (map capture timeline to media time: mediaTime = cloneStartMediaTime + captureElapsed, corrected on seek).
4. content.js: caption scheduler keyed to main video currentTime (cue.start-0.75), not arrival time.
5. Fallbacks: clone error/silence/MSE src -> toast + offer current Synchronized player or On-page live.
6. Test matrix: direct mp4 site, YouTube, HLS site, seek/pause/rate/fullscreen/ad transition, clone autoplay unmute in Brave.
