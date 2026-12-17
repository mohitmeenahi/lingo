// Lingo Exact captions — YouTube timedtext path ONLY (Builder 2).
//
// What this does
//   Detect the YouTube videoId, obtain the caption-track list, download the
//   chosen track as timedtext json3, parse it into canonical cues
//   ({id, index, start, end, text, sourceText, translated}, seconds — the
//   same start/end/text shape core.mjs srt() consumes), batch-translate the
//   cues with the user's existing Gemini key, and hand the cues to the exact
//   engine when one is present. It NEVER downloads video or audio: the only
//   network reads are the player response / watch page, the timedtext track,
//   and Gemini generateContent calls. Existing subtitle track first = zero
//   ASR quota (docs-chunked-srt-roadmap.md ladder step 1).
//
// Where it can run (classic script, like caption-track.js; also CommonJS so
// node tests can require it)
//   - Content script on youtube.com: timedtext/watch fetches are same-origin.
//     BUT chrome.storage is TRUSTED_CONTEXTS-only (background.js), so the
//     Gemini key and settings CANNOT be read there — the caller must pass
//     {apiKey, targetLanguage} in (the offscreen pattern: background reads
//     credentials and passes apiKey in the start message).
//   - Extension page / offscreen document: key + settings are read from
//     chrome.storage exactly as background.js readCredentials() does
//     (local `credentials.gemini` when remembered, else session `apiKey`;
//     local `settings.targetLanguage`), with upfront YouTube host permissions
//     in manifest.json.
//   - MAIN world / integrator injection: pass {playerResponse} or
//     {captionTracks} or {baseUrl} captured from the page player
//     (ytInitialPlayerResponse is not visible from an isolated content
//     script). Injected tracks are tried first and need no discovery fetch.
//
// Track-list sources, in order; a source only "wins" when its timedtext body
// actually parses to non-empty cues (the WEB player response is pot-gated
// and returns an EMPTY timedtext body — docs-audio-download-research.md —
// so an empty body falls through to the next source instead of failing):
//   1. injected playerResponse / captionTracks / baseUrl
//   2. Innertube player API, VISIONOS then ANDROID client (parallel probe)
//   3. watch-page HTML -> ytInitialPlayerResponse
//   4. legacy /api/timedtext?type=list XML
//
// Exact-engine hand-off (engine may not exist yet — standalone API below is
// the contract either way): if globalThis.LingoExactEngine (or .LingoExact)
// exists, translated batches are delivered as they complete via ingestCues/addCues/submitCues(cuesChunk, meta) so the engine
// can auto-switch at >=60s contiguous lead without waiting for the whole
// video; an engine exposing only setCues(cues, meta) gets one final call
// with the full list. A 'lingo:exact-cues' CustomEvent with the same
// {cues, meta} detail is also dispatched per batch and once at completion.
//
// Standalone API: globalThis.LingoExactYouTube = {
//   detectVideoId(input?), selectTrack(tracks, opts), parseJson3(data, opts),
//   fetchCaptionTracks(videoId, opts), translateCues(cues, opts),
//   getExactCues(opts) -> {videoId, title, isLive, durationSeconds, track,
//     sourceLanguage, targetLanguage, cues, translated, complete,
//     frontierSeconds, warnings[]},
//   run(opts)  // alias of getExactCues
// }
// opts: {videoId, url, apiKey|geminiKey, targetLanguage, settings,
//   sourceLanguage, translate=true, batchSize=60, concurrency=3,
//   playheadSeconds, playerResponse, captionTracks, baseUrl, track,
//   innertubeApiKey, innertubeClients, fetch, signal, timeoutMs,
//   onBatch(cuesChunk, meta), onProgress({translatedCues, totalCues,
//   frontierSeconds}), handoff=true}
//
// Honest limits: no captions on the video = no cues (caller falls back to
// the audio ladder); private/age-gated/members-only videos fail playability
// unless the fetch carries a signed-in session; Innertube client versions
// rot and YouTube may pot-gate more clients over time (empty-body fallthrough
// + injected tracks are the mitigations); live streams return only the
// timedtext window YouTube exposes, not a growing exact track; translation
// is Gemini text quality, timing is the track's own (ASR tracks carry ASR
// timing/text errors — manual tracks are preferred whenever present).
(() => {
  'use strict';

  const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/u;
  const DEFAULT_TIMEOUT_MS = 10000;
  const TRANSLATION_TIMEOUT_MS = 30000; // mirrors precise-pipeline.mjs
  // Roadmap: Gemini Flash-Lite batch translation. Model names/order mirror
  // precise-pipeline.mjs TRANSLATION_MODELS, reordered lite-first because a
  // whole video is bulk work; flash models remain as quota/404 fallbacks.
  // [model, rpm, rpd, structuredJson]
  const TRANSLATION_MODELS = [
    ['gemini-3.5-flash-lite', 15, 500, true],
    ['gemini-3.1-flash-lite', 15, 500, true],
    ['gemini-2.5-flash-lite', 10, 20, true],
    ['gemini-3.8-flash', 5, 20, true],
    ['gemini-3.6-flash', 5, 20, true],
    ['gemini-3.5-flash', 5, 20, true],
    ['gemini-3-flash-preview', 5, 20, true],
    ['gemini-2.5-flash', 5, 20, true],
    ['gemma-4-31b-it', 30, 14400, false],
    ['gemma-4-26b-a4b-it', 30, 14400, false]
  ];
  // Innertube client profiles. These version strings ROT: when YouTube
  // starts rejecting a client, update here or pass opts.innertubeClients.
  // VISIONOS/ANDROID/IOS are used because their timedtext/audio baseUrls have
  // not been pot-gated the way WEB's are; every candidate body is still
  // validated non-empty before it is trusted.
  const INNERTUBE_CLIENTS = [
    {
      clientName: 'VISIONOS',
      clientVersion: '1.02',
      deviceMake: 'Apple',
      deviceModel: 'RealityDevice17,1',
      osName: 'visionOS',
      osVersion: '2.3.2.22O471',
      hl: 'en',
      gl: 'US'
    },
    {
      clientName: 'ANDROID',
      clientVersion: '20.10.38',
      androidSdkVersion: 30,
      osName: 'Android',
      osVersion: '11',
      hl: 'en',
      gl: 'US'
    }
  ];
  const AUDIO_INNERTUBE_CLIENTS = [
    INNERTUBE_CLIENTS[1],
    INNERTUBE_CLIENTS[0],
    {
      clientName: 'IOS',
      clientVersion: '20.10.4',
      deviceMake: 'Apple',
      deviceModel: 'iPhone16,2',
      osName: 'iPhone',
      osVersion: '18.3.2',
      hl: 'en',
      gl: 'US'
    }
  ];

  const cleanText = (value) => String(value || '')
    .replace(/[​-‍﻿]/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();

  function codedError(code, status) {
    const error = new Error(code);
    error.code = code;
    if (status) error.status = status;
    return error;
  }

  // ---------------------------------------------------------------- videoId
  function detectVideoId(input) {
    const candidates = [];
    if (typeof input === 'string' && input) candidates.push(input);
    if (input && typeof input === 'object') {
      if (input.videoId) candidates.push(String(input.videoId));
      if (input.url) candidates.push(String(input.url));
    }
    if (!candidates.length && typeof location !== 'undefined') candidates.push(location.href);
    for (const candidate of candidates) {
      if (VIDEO_ID.test(candidate.trim())) return candidate.trim();
      let url;
      try { url = new URL(candidate); } catch { continue; }
      const host = url.hostname.replace(/^(?:www\.|m\.|music\.)/u, '');
      if (host === 'youtu.be') {
        const id = url.pathname.split('/').filter(Boolean)[0] || '';
        if (VIDEO_ID.test(id)) return id;
      }
      if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
        const v = url.searchParams.get('v') || '';
        if (VIDEO_ID.test(v)) return v;
        const parts = url.pathname.split('/').filter(Boolean);
        if (['shorts', 'embed', 'live', 'v', 'clip'].includes(parts[0]) && VIDEO_ID.test(parts[1] || '')) {
          return parts[1];
        }
      }
    }
    // Last resort on a watch page: canonical / og:url sometimes survives SPA
    // navigation states where location has not caught up.
    if (typeof document !== 'undefined') {
      const link = document.querySelector('link[rel="canonical"]')?.href
        || document.querySelector('meta[property="og:url"]')?.content;
      if (link && link !== candidates[0]) return detectVideoId(link);
    }
    return '';
  }

  // ------------------------------------------------------------------- http
  function fetchImpl(opts) {
    const impl = opts?.fetch || (typeof fetch !== 'undefined' ? fetch : null);
    if (!impl) throw codedError('youtube_fetch_unavailable');
    return impl;
  }

  async function fetchWithTimeout(opts, url, init = {}, timeoutMs = DEFAULT_TIMEOUT_MS) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onAbort = () => controller.abort();
    if (opts?.signal) {
      if (opts.signal.aborted) controller.abort();
      else opts.signal.addEventListener('abort', onAbort, {once: true});
    }
    try {
      // Cookies only for YouTube itself (signed-in session unlocks gated
      // tracks); sending them cross-origin to Gemini can fail CORS from a
      // content script and is never needed there.
      let credentials = 'omit';
      try {
        const host = new URL(url).hostname;
        if (host === 'youtube.com' || host.endsWith('.youtube.com')) credentials = 'include';
      } catch { /* relative/invalid URL: let fetch surface the error */ }
      return await fetchImpl(opts)(url, {
        credentials,
        ...init,
        signal: controller.signal
      });
    } catch (error) {
      if (opts?.signal?.aborted) throw codedError('youtube_aborted');
      if (controller.signal.aborted) throw codedError('youtube_fetch_timeout');
      throw error;
    } finally {
      clearTimeout(timer);
      opts?.signal?.removeEventListener?.('abort', onAbort);
    }
  }

  // ------------------------------------------------------- settings / key
  // Mirrors background.js readCredentials() + settings read, read-only.
  // Returns {} where storage is unavailable or blocked (content scripts:
  // TRUSTED_CONTEXTS) — the caller is then expected to pass key/language in.
  async function readStoredConfig() {
    try {
      if (typeof chrome === 'undefined' || !chrome?.storage?.local) return {};
      const [{credentials = {}, settings}, session] = await Promise.all([
        chrome.storage.local.get(['credentials', 'settings']),
        chrome.storage.session ? chrome.storage.session.get('apiKey') : Promise.resolve({})
      ]);
      const record = credentials?.gemini;
      const apiKey = record?.remember === true && typeof record.key === 'string'
        ? record.key
        : (typeof session?.apiKey === 'string' ? session.apiKey : '');
      return {apiKey, targetLanguage: settings?.targetLanguage || ''};
    } catch {
      return {};
    }
  }

  async function resolveConfig(opts) {
    const stored = (opts.apiKey || opts.geminiKey) && (opts.targetLanguage || opts.settings?.targetLanguage)
      ? {}
      : await readStoredConfig();
    return {
      apiKey: String(opts.apiKey || opts.geminiKey || stored.apiKey || ''),
      targetLanguage: String(
        opts.targetLanguage || opts.settings?.targetLanguage || stored.targetLanguage || 'en'
      )
    };
  }

  // ----------------------------------------------------------------- tracks
  function normalizeTrack(raw, videoId) {
    if (!raw || typeof raw !== 'object') return null;
    const languageCode = String(raw.languageCode || raw.lang_code || raw.lang || '');
    const kind = raw.kind === 'asr' || String(raw.vssId || '').startsWith('a.') ? 'asr' : '';
    let baseUrl = String(raw.baseUrl || '');
    if (!baseUrl && videoId && languageCode) {
      const params = new URLSearchParams({v: videoId, lang: languageCode});
      if (kind) params.set('kind', kind);
      if (raw.name) params.set('name', String(raw.name?.simpleText || raw.name));
      baseUrl = `https://www.youtube.com/api/timedtext?${params}`;
    }
    if (!baseUrl || !languageCode) return null;
    return {
      baseUrl,
      languageCode,
      kind,
      vssId: String(raw.vssId || ''),
      name: cleanText(raw.name?.simpleText || raw.name?.runs?.map((run) => run.text).join('') || raw.name || ''),
      isTranslatable: raw.isTranslatable !== false,
      translationLanguages: Array.isArray(raw.translationLanguages)
        ? raw.translationLanguages.map((entry) => String(entry?.languageCode || entry || '')).filter(Boolean)
        : []
    };
  }

  function tracksFromPlayerResponse(playerResponse, videoId) {
    const renderer = playerResponse?.captions?.playerCaptionsTracklistRenderer;
    const tracks = (renderer?.captionTracks || [])
      .map((track) => normalizeTrack(track, videoId))
      .filter(Boolean);
    const defaultIndex = renderer?.audioTracks?.[0]?.defaultCaptionTrackIndex;
    return {
      tracks,
      defaultTrackIndex: Number.isInteger(defaultIndex) ? defaultIndex : -1,
      title: cleanText(playerResponse?.videoDetails?.title || ''),
      isLive: Boolean(playerResponse?.videoDetails?.isLive),
      durationSeconds: Number(playerResponse?.videoDetails?.lengthSeconds) || 0,
      playability: String(playerResponse?.playabilityStatus?.status || '')
    };
  }

  const baseLang = (code) => String(code || '').toLowerCase().split(/[-_]/u)[0];
  // zh-Hans (settings) vs zh-CN / zh-Hans (YouTube): same script family.
  function sameLanguage(a, b) {
    const left = String(a || '').toLowerCase();
    const right = String(b || '').toLowerCase();
    if (!left || !right) return false;
    if (left === right) return true;
    if (baseLang(left) !== baseLang(right)) return false;
    if (baseLang(left) === 'zh') {
      const script = (code) => (/(?:hant|tw|hk|mo)/u.test(code) ? 'hant' : 'hans');
      return script(left) === script(right);
    }
    return true;
  }

  /**
   * Pick the track to translate from. Manual beats ASR; an explicit
   * sourceLanguage wins; a manual track already in the target language is
   * used as-is (no Gemini spend); otherwise the player's default caption
   * track (best signal of the original language), else first manual, else
   * first ASR.
   */
  function selectTrack(tracks, {sourceLanguage = '', targetLanguage = '', defaultTrackIndex = -1} = {}) {
    const usable = (tracks || []).filter((track) => track?.baseUrl);
    if (!usable.length) return null;
    const manualFirst = [...usable].sort((a, b) => (a.kind === 'asr') - (b.kind === 'asr'));
    if (sourceLanguage) {
      const match = manualFirst.find((track) => sameLanguage(track.languageCode, sourceLanguage));
      if (match) return match;
    }
    if (targetLanguage) {
      const alreadyTarget = usable.find(
        (track) => track.kind !== 'asr' && sameLanguage(track.languageCode, targetLanguage)
      );
      if (alreadyTarget) return alreadyTarget;
    }
    if (defaultTrackIndex >= 0 && usable[defaultTrackIndex]) return usable[defaultTrackIndex];
    return manualFirst[0];
  }

  // ------------------------------------------------------- track discovery
  async function innertubeTracks(videoId, opts, client) {
    const params = new URLSearchParams({prettyPrint: 'false'});
    if (opts.innertubeApiKey) params.set('key', String(opts.innertubeApiKey));
    const response = await fetchWithTimeout(
      opts,
      `https://www.youtube.com/youtubei/v1/player?${params}`,
      {
        method: 'POST',
        credentials: 'omit',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          context: {client},
          videoId,
          playbackContext: {contentPlaybackContext: {html5Preference: 'HTML5_PREF_WANTS'}},
          racyCheckOk: true,
          contentCheckOk: true
        })
      },
      opts.timeoutMs || DEFAULT_TIMEOUT_MS
    );
    if (!response.ok) throw codedError(`youtube_innertube_${response.status}`, response.status);
    const playerResponse = await response.json();
    return {...tracksFromPlayerResponse(playerResponse, videoId), source: `innertube-${client.clientName.toLowerCase()}`};
  }

  function extractAudioFormatsFromResponse(pr) {
    const durationSeconds = Number(pr?.videoDetails?.lengthSeconds) || 0;
    const isLive = Boolean(pr?.videoDetails?.isLive || pr?.videoDetails?.isLiveContent);
    const playability = String(pr?.playabilityStatus?.status || '');
    const formats = Array.isArray(pr?.streamingData?.adaptiveFormats) ? pr.streamingData.adaptiveFormats : [];
    const streams = formats
      .filter((f) => {
        const mime = String(f?.mimeType || '').toLowerCase();
        return mime.startsWith('audio/') && !mime.includes('video') && /^https?:\/\//i.test(String(f?.url || ''));
      })
      .map((f) => {
        const mime = String(f.mimeType || '').toLowerCase();
        const isMp4 = mime.startsWith('audio/mp4');
        const ext = isMp4 ? 'm4a' : 'webm';
        return {
          url: f.url,
          kind: 'direct',
          ext,
          credentials: 'omit',
          itag: Number(f.itag) || 0,
          mimeType: mime,
          bitrate: Number(f.bitrate) || 0,
          contentLength: Number(f.contentLength) || 0,
          durationSeconds
        };
      })
      .sort((a, b) => {
        // Prefer audio/mp4 first (whisper + exact-direct native) sorted compact lowest intelligible bitrate
        const aMp4 = a.ext === 'm4a' ? 0 : 1;
        const bMp4 = b.ext === 'm4a' ? 0 : 1;
        if (aMp4 !== bMp4) return aMp4 - bMp4;
        return (a.bitrate || 9e9) - (b.bitrate || 9e9);
      });
    return {durationSeconds, isLive, playability, streams};
  }

  /**
   * Fetch strict audio-only adaptive streams for a YouTube video (ZERO video
   * bytes ever returned). Prefers compact MP4/AAC streams (itag 599/139/140)
   * compatible with direct HTTP Range demux + Groq Whisper.
   */
  async function fetchAudioStreams(videoId, opts = {}) {
    const id = detectVideoId(videoId) || detectVideoId(opts);
    if (!id) throw codedError('youtube_video_id_not_found');

    if (opts.playerResponse) {
      const parsed = extractAudioFormatsFromResponse(opts.playerResponse);
      if (parsed.isLive) throw codedError('youtube_live_stream');
      if (parsed.streams.length) return {videoId: id, durationSeconds: parsed.durationSeconds, streams: parsed.streams};
    }

    const clients = Array.isArray(opts.audioInnertubeClients) && opts.audioInnertubeClients.length
      ? opts.audioInnertubeClients
      : AUDIO_INNERTUBE_CLIENTS;
    let lastPlayability = '';
    let sawLive = false;
    let lastErr = null;

    for (const client of clients) {
      try {
        const params = new URLSearchParams({prettyPrint: 'false'});
        if (opts.innertubeApiKey) params.set('key', String(opts.innertubeApiKey));
        const response = await fetchWithTimeout(
          opts,
          `https://www.youtube.com/youtubei/v1/player?${params}`,
          {
            method: 'POST',
            credentials: 'omit',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({
              context: {client},
              videoId: id,
              racyCheckOk: true,
              contentCheckOk: true
            })
          },
          opts.timeoutMs || DEFAULT_TIMEOUT_MS
        );
        if (!response.ok) {
          lastErr = codedError(`youtube_innertube_${response.status}`, response.status);
          continue;
        }
        const pr = await response.json();
        const parsed = extractAudioFormatsFromResponse(pr);
        if (parsed.isLive) { sawLive = true; break; }
        if (parsed.playability && parsed.playability !== 'OK') {
          lastPlayability = parsed.playability;
        }
        if (parsed.streams.length) {
          return {videoId: id, durationSeconds: parsed.durationSeconds, streams: parsed.streams};
        }
      } catch (err) {
        if (err?.code === 'youtube_aborted') throw err;
        lastErr = err;
      }
    }
    if (sawLive) throw codedError('youtube_live_stream');
    if (lastPlayability) throw codedError(`youtube_playability_${lastPlayability.toLowerCase()}`);
    if (lastErr && lastErr.code && !lastErr.code.startsWith('youtube_innertube_')) throw lastErr;
    throw codedError('youtube_no_audio_streams');
  }

  // Extract a balanced {...} JSON object after a marker, respecting strings.
  function extractJsonObject(text, marker) {
    const at = text.indexOf(marker);
    if (at < 0) return null;
    const start = text.indexOf('{', at + marker.length);
    if (start < 0) return null;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let index = start; index < text.length; index += 1) {
      const char = text[index];
      if (inString) {
        if (escaped) escaped = false;
        else if (char === '\\') escaped = true;
        else if (char === '"') inString = false;
      } else if (char === '"') inString = true;
      else if (char === '{') depth += 1;
      else if (char === '}') {
        depth -= 1;
        if (depth === 0) {
          try { return JSON.parse(text.slice(start, index + 1)); } catch { return null; }
        }
      }
    }
    return null;
  }

  async function watchPageTracks(videoId, opts) {
    const response = await fetchWithTimeout(
      opts,
      `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}&hl=en`,
      {headers: {Accept: 'text/html'}},
      opts.timeoutMs || DEFAULT_TIMEOUT_MS
    );
    if (!response.ok) throw codedError(`youtube_watch_${response.status}`, response.status);
    const html = await response.text();
    const playerResponse = extractJsonObject(html, 'ytInitialPlayerResponse');
    if (!playerResponse) throw codedError('youtube_watch_no_player_response');
    return {...tracksFromPlayerResponse(playerResponse, videoId), source: 'watch-page'};
  }

  async function timedtextListTracks(videoId, opts) {
    const response = await fetchWithTimeout(
      opts,
      `https://www.youtube.com/api/timedtext?v=${encodeURIComponent(videoId)}&type=list`,
      {},
      opts.timeoutMs || DEFAULT_TIMEOUT_MS
    );
    if (!response.ok) throw codedError(`youtube_timedtext_list_${response.status}`, response.status);
    const xml = await response.text();
    const tracks = [];
    let defaultTrackIndex = -1;
    for (const match of xml.matchAll(/<track\b([^>]*)\/?>/gu)) {
      const attrs = {};
      for (const attr of match[1].matchAll(/([\w-]+)="([^"]*)"/gu)) attrs[attr[1]] = attr[2];
      const track = normalizeTrack(
        {languageCode: attrs.lang_code, kind: attrs.kind, name: attrs.name},
        videoId
      );
      if (!track) continue;
      if (attrs.lang_default === 'true') defaultTrackIndex = tracks.length;
      tracks.push(track);
    }
    return {tracks, defaultTrackIndex, title: '', isLive: false, durationSeconds: 0, playability: '', source: 'timedtext-list'};
  }

  /** Discovery only (no timedtext download): first source with any tracks. */
  async function fetchCaptionTracks(videoId, opts = {}) {
    const id = detectVideoId(videoId) || detectVideoId(opts);
    if (!id) throw codedError('youtube_video_id_not_found');
    const warnings = [];
    for (const attempt of discoveryAttempts(id, opts)) {
      try {
        const found = await attempt();
        if (found.tracks.length) return {...found, videoId: id, warnings};
        warnings.push(`${found.source}:no_tracks`);
      } catch (error) {
        warnings.push(error.code || error.message || 'youtube_discovery_failed');
      }
    }
    throw codedError('youtube_no_caption_tracks');
  }

  // Ordered discovery attempts. Innertube clients probe in parallel and are
  // consumed in priority order; watch-page / timedtext-list start lazily,
  // only if innertube yields nothing usable. Injected tracks short-circuit
  // all network discovery.
  function discoveryAttempts(videoId, opts) {
    if (opts.captionTracks?.length || opts.playerResponse || opts.baseUrl || opts.track) {
      return [async () => {
        if (opts.playerResponse) {
          return {...tracksFromPlayerResponse(opts.playerResponse, videoId), source: 'injected-player-response'};
        }
        const raw = opts.captionTracks?.length
          ? opts.captionTracks
          : [opts.track || {baseUrl: opts.baseUrl, languageCode: opts.sourceLanguage || 'und'}];
        return {
          tracks: raw.map((track) => normalizeTrack(track, videoId)).filter(Boolean),
          defaultTrackIndex: -1,
          title: '',
          isLive: false,
          durationSeconds: 0,
          playability: '',
          source: 'injected'
        };
      }];
    }
    const clients = Array.isArray(opts.innertubeClients) && opts.innertubeClients.length
      ? opts.innertubeClients
      : INNERTUBE_CLIENTS;
    const innertube = clients.map((client) => {
      const promise = innertubeTracks(videoId, opts, client);
      promise.catch(() => {}); // consumed in order below; avoid unhandled
      return () => promise;
    });
    const fallback = [watchPageTracks, timedtextListTracks].map((fn) => {
      let promise = null;
      return () => (promise ||= fn(videoId, opts));
    });
    // Start fallback probes only if innertube is exhausted: watch HTML is
    // ~1MB and usually pot-gated, so it is not worth fetching speculatively.
    return [...innertube, ...fallback];
  }

  // ------------------------------------------------------------------ json3
  /**
   * Parse timedtext json3 into canonical cues. Handles aAppend rolling ASR
   * events, exact-duplicate consecutive lines, and ASR prefix-extension
   * roll-ups. Timestamps are the track's own — never shifted here (the
   * -0.75s lead belongs to the renderer, per the roadmap).
   */
  function parseJson3(data, {videoId = '', trackKind = ''} = {}) {
    const events = Array.isArray(data?.events) ? data.events : [];
    const cues = [];
    for (const event of events) {
      if (!Array.isArray(event?.segs)) continue; // window-definition events
      const text = cleanText(event.segs.map((seg) => seg?.utf8 || '').join(''));
      if (!text) continue;
      const start = Math.max(0, (Number(event.tStartMs) || 0) / 1000);
      const duration = Math.max(0, (Number(event.dDurationMs) || 0) / 1000);
      const end = start + (duration || 2);
      const previous = cues[cues.length - 1];
      if (event.aAppend && previous) {
        previous.text = cleanText(`${previous.text} ${text}`);
        previous.sourceText = previous.text;
        previous.end = Math.max(previous.end, end);
        continue;
      }
      if (previous && previous.text === text && start <= previous.end + 0.5) {
        previous.end = Math.max(previous.end, end);
        continue;
      }
      if (
        trackKind === 'asr' && previous && start <= previous.end
        && text.startsWith(`${previous.text} `)
      ) {
        previous.text = text;
        previous.sourceText = text;
        previous.end = Math.max(previous.end, end);
        continue;
      }
      cues.push({start, end, text, sourceText: text, translated: false});
    }
    cues.sort((a, b) => a.start - b.start);
    cues.forEach((cue, index) => {
      cue.id = videoId ? `yt:${videoId}:${index}` : `yt:${index}`;
      cue.index = index;
      if (cue.end <= cue.start) cue.end = cue.start + 0.6;
      cue.startMs = Math.round(cue.start * 1000);
      cue.endMs = Math.round(cue.end * 1000);
    });
    return cues;
  }

  async function fetchTimedtextCues(videoId, track, opts) {
    const url = new URL(track.baseUrl);
    url.searchParams.set('fmt', 'json3');
    const response = await fetchWithTimeout(opts, url.toString(), {}, opts.timeoutMs || DEFAULT_TIMEOUT_MS);
    if (!response.ok) throw codedError(`youtube_timedtext_${response.status}`, response.status);
    const body = await response.text();
    // Pot-gated baseUrls return 200 with an empty body. That is a miss for
    // this source, not "the video has no captions".
    if (!body.trim()) throw codedError('youtube_timedtext_empty');
    let data;
    try { data = JSON.parse(body); } catch { throw codedError('youtube_timedtext_invalid_json3'); }
    const cues = parseJson3(data, {videoId, trackKind: track.kind});
    if (!cues.length) throw codedError('youtube_timedtext_empty');
    return cues;
  }

  // ------------------------------------------------------------- translation
  function parseTranslationResponse(result, count) {
    const raw = (result?.candidates?.[0]?.content?.parts || [])
      .map((part) => part.text || '')
      .join('')
      .trim();
    const clean = raw.replace(/^```(?:json)?\s*|\s*```$/giu, '');
    const start = clean.indexOf('[');
    const end = clean.lastIndexOf(']');
    if (start < 0 || end < start) throw codedError('gemini_translation_invalid');
    const items = JSON.parse(clean.slice(start, end + 1));
    const byId = new Map(items.map((item) => [Number(item.id), String(item.text || '').trim()]));
    if (byId.size !== count || [...Array(count).keys()].some((id) => !byId.get(id))) {
      throw codedError('gemini_translation_incomplete');
    }
    return [...Array(count).keys()].map((id) => byId.get(id));
  }

  function createModelPool() {
    const usage = new Map();
    const unavailable = new Set();
    const claim = (model, rpm, rpd) => {
      if (unavailable.has(model)) return false;
      const now = Date.now();
      const today = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit'
      }).format(new Date());
      const entry = usage.get(model) || {today, daily: 0, minute: []};
      if (entry.today !== today) { entry.today = today; entry.daily = 0; }
      entry.minute = entry.minute.filter((stamp) => now - stamp < 60000);
      if (entry.minute.length >= rpm || entry.daily >= rpd) return false;
      entry.minute.push(now);
      entry.daily += 1;
      usage.set(model, entry);
      return true;
    };
    return {claim, markUnavailable: (m) => unavailable.add(m)};
  }

  async function translateBatch(batch, {apiKey, sourceLanguage, targetLanguage, modelPool, ...opts}) {
    const pool = modelPool || createModelPool();
    const instruction = 'Translate every caption cue faithfully, idiomatically, and naturally for native viewers. Use the full batch as context, keep a one-to-one output mapping, and preserve names, numbers, technical terms, tone, intent, and sentence boundaries. Prefer concise natural wording readable within duration_seconds without dropping meaning. Keep bracketed sound cues such as [Music] as they are. Do not explain, merge, split, or add information. Return only a JSON array with the keys id and text.';
    const prompt = JSON.stringify({
      source_language: sourceLanguage || 'auto',
      target_language: targetLanguage,
      segments: batch.map((cue, id) => ({
        id,
        text: cue.sourceText,
        duration_seconds: Math.max(0.25, cue.end - cue.start).toFixed(2)
      })),
      output_format: [{id: 0, text: 'translated text'}]
    });
    let lastError = codedError('gemini_translation_pool_exhausted');
    for (const [model, rpm, rpd, structured] of TRANSLATION_MODELS) {
      if (!pool.claim(model, rpm, rpd)) continue;
      try {
        const response = await fetchWithTimeout(
          opts,
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-goog-api-key': apiKey
            },
            body: JSON.stringify({
              systemInstruction: {parts: [{text: instruction}]},
              contents: [{role: 'user', parts: [{text: prompt}]}],
              generationConfig: {
                ...(structured ? {responseMimeType: 'application/json'} : {}),
                temperature: 0.15
              }
            })
          },
          TRANSLATION_TIMEOUT_MS
        );
        if (!response.ok) {
          if (response.status === 404) pool.markUnavailable(model);
          throw codedError(`gemini_translation_${response.status}`, response.status);
        }
        return parseTranslationResponse(await response.json(), batch.length);
      } catch (error) {
        lastError = error;
        if (error.code === 'youtube_aborted') throw error;
        // Auth failures will fail on every model; quota/404/invalid output
        // may succeed on the next one (precise-pipeline.mjs pattern).
        if ([401, 403].includes(error.status)) throw error;
      }
    }
    throw lastError;
  }

  function contiguousFrontier(cues) {
    let frontier = 0;
    for (const cue of cues) {
      if (!cue.translated) break;
      frontier = Math.max(frontier, cue.end);
    }
    return frontier;
  }

  /**
   * Batch-translate cues in place (cue.text becomes the translation,
   * cue.sourceText is preserved). Batches of 60, 3 in parallel, starting at
   * the playhead batch when one is given (seek reprioritisation), then
   * forward, then backfill. A failed batch keeps its source text and is
   * reported in warnings — partial exact captions beat none. onBatch fires
   * per completed batch (completion order, cue.index gives placement).
   */
  async function translateCues(cues, opts = {}) {
    const {apiKey, targetLanguage} = await resolveConfig(opts);
    const warnings = [];
    if (!cues.length) return {cues, warnings, frontierSeconds: 0};
    if (!apiKey) {
      warnings.push('api_key_missing');
      return {cues, warnings, frontierSeconds: 0};
    }
    const batchSize = Math.max(10, Math.min(80, Math.round(Number(opts.batchSize)) || 60));
    const concurrency = Math.max(1, Math.min(4, Math.round(Number(opts.concurrency)) || 3));
    const batches = [];
    for (let at = 0; at < cues.length; at += batchSize) batches.push(cues.slice(at, at + batchSize));
    let order = batches.map((_, index) => index);
    const playhead = Number(opts.playheadSeconds) || 0;
    if (playhead > 0) {
      const startBatch = Math.max(0, batches.findIndex((batch) => batch[batch.length - 1].end >= playhead));
      order = [
        ...order.slice(startBatch),
        ...order.slice(0, startBatch).reverse()
      ];
    }
    let translatedCount = 0;
    let cursor = 0;
    const modelPool = createModelPool();
    const worker = async () => {
      while (cursor < order.length) {
        const batch = batches[order[cursor]];
        cursor += 1;
        try {
          let texts;
          try {
            texts = await translateBatch(batch, {...opts, apiKey, targetLanguage, modelPool});
          } catch (error) {
            // One split retry: an over-long/merged response often succeeds
            // in halves. Auth/abort errors are not retried.
            if ([401, 403].includes(error.status) || error.code === 'youtube_aborted' || batch.length < 4) throw error;
            const half = Math.ceil(batch.length / 2);
            texts = [
              ...await translateBatch(batch.slice(0, half), {...opts, apiKey, targetLanguage, modelPool}),
              ...await translateBatch(batch.slice(half), {...opts, apiKey, targetLanguage, modelPool})
            ];
          }
          batch.forEach((cue, index) => {
            cue.text = texts[index];
            cue.translated = true;
          });
        } catch (error) {
          if (error.code === 'youtube_aborted') throw error;
          warnings.push(error.code || error.message || 'gemini_translation_failed');
          if ([401, 403].includes(error.status)) cursor = order.length; // stop starting new batches
        }
        translatedCount = cues.filter((cue) => cue.translated).length;
        const frontierSeconds = contiguousFrontier(cues);
        opts.onBatch?.(batch, {frontierSeconds, translatedCues: translatedCount, totalCues: cues.length});
        opts.onProgress?.({translatedCues: translatedCount, totalCues: cues.length, frontierSeconds});
      }
    };
    await Promise.all(Array.from({length: Math.min(concurrency, batches.length)}, worker));
    return {cues, warnings, frontierSeconds: contiguousFrontier(cues)};
  }

  // ------------------------------------------------------------ engine sink
  function exactEngine() {
    return globalThis.LingoExactEngine || globalThis.LingoExact || null;
  }

  function deliver(cuesChunk, meta, opts, {final = false, allCues = null} = {}) {
    if (opts.handoff === false) return;
    try {
      opts.onBatch?.(cuesChunk, meta);
    } catch { /* a broken consumer must not kill translation */ }
    const engine = exactEngine();
    try {
      if (engine) {
        const incremental = ['ingestCues', 'addCues', 'submitCues', 'ingest']
          .find((name) => typeof engine[name] === 'function');
        if (incremental && cuesChunk.length) engine[incremental](cuesChunk, meta);
        else if (final && typeof engine.setCues === 'function') engine.setCues(allCues || cuesChunk, meta);
      }
    } catch { /* engine errors are the engine's; cues still return below */ }
    try {
      if (typeof globalThis.dispatchEvent === 'function' && typeof CustomEvent !== 'undefined') {
        globalThis.dispatchEvent(new CustomEvent('lingo:exact-cues', {detail: {cues: cuesChunk, meta}}));
      }
    } catch { /* non-DOM context */ }
  }

  // -------------------------------------------------------------------- main
  /**
   * Full YouTube exact path. Resolves with cues even when translation is
   * unavailable (source text, translated:false, warning explains why) so
   * the caller can still show source captions / fall back deliberately.
   * Throws coded errors only when no caption track yields cues at all:
   * youtube_video_id_not_found, youtube_no_caption_tracks,
   * youtube_playability_<status>, youtube_aborted.
   */
  async function getExactCues(opts = {}) {
    const videoId = detectVideoId(opts);
    if (!videoId) throw codedError('youtube_video_id_not_found');
    const {apiKey, targetLanguage} = await resolveConfig(opts);
    const warnings = [];
    let committed = null;

    for (const attempt of discoveryAttempts(videoId, opts)) {
      let found;
      try {
        found = await attempt();
      } catch (error) {
        if (error.code === 'youtube_aborted') throw error;
        warnings.push(error.code || error.message || 'youtube_discovery_failed');
        continue;
      }
      if (!found.tracks.length) {
        if (found.playability && found.playability !== 'OK') {
          warnings.push(`youtube_playability_${found.playability.toLowerCase()}`);
        } else {
          warnings.push(`${found.source}:no_tracks`);
        }
        continue;
      }
      const track = selectTrack(found.tracks, {
        sourceLanguage: opts.sourceLanguage || '',
        targetLanguage,
        defaultTrackIndex: found.defaultTrackIndex
      });
      try {
        const cues = await fetchTimedtextCues(videoId, track, opts);
        committed = {...found, track, cues};
        break;
      } catch (error) {
        if (error.code === 'youtube_aborted') throw error;
        warnings.push(`${found.source}:${error.code || error.message}`);
        // Empty/pot-gated body: try the next source for a usable baseUrl.
      }
    }
    if (!committed) {
      const playability = warnings.find((warning) => warning.startsWith('youtube_playability_'));
      const error = codedError(playability || 'youtube_no_caption_tracks');
      error.warnings = warnings;
      throw error;
    }

    const {track, cues} = committed;
    const sourceLanguage = track.languageCode;
    const meta = {
      source: 'youtube-timedtext',
      discovery: committed.source,
      videoId,
      title: committed.title || '',
      isLive: Boolean(committed.isLive),
      durationSeconds: committed.durationSeconds || (cues.length ? cues[cues.length - 1].end : 0),
      trackKind: track.kind || 'manual',
      sourceLanguage,
      targetLanguage,
      totalCues: cues.length
    };
    const needsTranslation = opts.translate !== false && !sameLanguage(sourceLanguage, targetLanguage);
    let frontierSeconds = needsTranslation ? 0 : (cues.length ? cues[cues.length - 1].end : 0);

    if (!needsTranslation) {
      cues.forEach((cue) => { cue.translated = true; }); // already target language
      deliver(cues, {...meta, complete: true, partial: false, frontierSeconds}, opts, {final: true, allCues: cues});
    } else if (!apiKey) {
      warnings.push('api_key_missing');
      deliver(cues, {...meta, complete: true, partial: false, frontierSeconds: 0, untranslated: true}, opts, {final: true, allCues: cues});
    } else {
      const result = await translateCues(cues, {
        ...opts,
        apiKey,
        targetLanguage,
        sourceLanguage,
        onBatch: (chunk, progress) => deliver(
          chunk,
          {
            ...meta,
            complete: false,
            partial: true,
            frontierSeconds: progress.frontierSeconds,
            translatedCues: progress.translatedCues
          },
          opts
        ),
        onProgress: opts.onProgress
      });
      warnings.push(...result.warnings);
      frontierSeconds = result.frontierSeconds;
      deliver([], {...meta, complete: true, partial: false, frontierSeconds}, opts, {final: true, allCues: cues});
    }

    return {
      ...meta,
      track,
      cues,
      translated: cues.every((cue) => cue.translated),
      complete: true,
      frontierSeconds,
      warnings
    };
  }

  const api = {
    detectVideoId,
    selectTrack,
    parseJson3,
    fetchCaptionTracks,
    fetchAudioStreams,
    translateCues,
    getExactCues,
    run: getExactCues,
    TRANSLATION_MODELS: [...TRANSLATION_MODELS]
  };
  globalThis.LingoExactYouTube = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
