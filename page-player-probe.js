// Lingo page-world player probe (MAIN world, no chrome.* APIs).
//
// Injected by background.js at Start (chrome.scripting, world:'MAIN',
// allFrames) alongside player-probe-bridge.js (isolated world), which
// relays our window.postMessage payloads to the background ladder.
//
// Why MAIN world: JWPlayer / Video.js / hls.js / Dash.js instances and
// their configs live in page JS. The isolated-world DOM probe only sees
// the <video> element, whose src is usually a blob: MSE URL that hides
// the real manifest. Here we can read player configs directly:
//   - JWPlayer:  playlist items -> file / sources[] / tracks[] (captions),
//                setup() and load() arguments
//   - Video.js:  currentSources(), options_.sources, remote text tracks,
//                VHS master playlist URI + master.mediaGroups renditions
//                (AUDIO / SUBTITLES / CLOSED-CAPTIONS URIs)
//   - hls.js:    loadSource(url), instance.url, audioTracks +
//                allAudioTracks, subtitleTracks + allSubtitleTracks,
//                levels (audio-only level playlists as entries; every
//                level as track metadata — muxed variant playlists are
//                never offered as audio sources)
//   - Dash.js:   initialize()/attachSource() source, getSource(),
//                getTracksFor('audio'|'text'|'video') track metadata
//   - Shaka:     Player constructor hook (+ duck-typed reachable
//                instances on known globals / media elements),
//                load(uri, _, mimeType), getManifestUri(),
//                variant (incl. derived audio rows)/text/audio track
//                metadata, DRM presence (license URLs never recorded),
//                offline.Storage presence (signals.shakaOffline) with
//                store()/list() manifest URIs tapped when the page
//                itself calls them (list() is never called for it:
//                that would open its IndexedDB uninvited)
//   - DOM textTracks cue harvest: cues already loaded into a
//     showing/hidden <video>/<audio> text track (mode is never changed:
//     a disabled track's cues stay unloaded and unharvested)
//   - iframe embed srcs, <track>/<source> children
//   - blob:/MediaSource signals, and manifest URLs captured by observing
//     fetch/XHR (record-only; requests are never modified or blocked).
//     For .m3u8/.mpd responses the BODY is also cloned (fetch:
//     response.clone() read through a capped stream reader, so the
//     page's own body is untouched; XHR: responseText on load, text
//     responseType only) — the ladder can then parse the exact bytes
//     the page got instead of re-fetching a signed/cookie-bound URL.
//     Bodies >512KiB, non-200 (incl. 206 range) and non-playlist/MPD
//     bodies are dropped whole, never truncated.
//
// Existing instances are scanned immediately; constructor/factory hooks
// (plus defineProperty traps for libraries that load after us) catch
// players created or re-sourced later (next episode, quality switch).
// Every hook is pass-through and try/catch-guarded: a probe failure must
// never break the page's player. dispose() flips a flag that turns all
// hooks into pure pass-throughs and disconnects the observer; background
// calls it on Stop so hooks do not linger after the session.
//
// Payload (postMessage, targetOrigin '*'; the data is the page's own
// URLs, which the page already knows):
//   {__lingo:'player-config', version:1, pageUrl, at,
//    entries:[{url, player, via, role, type, lang, label, drm}],
//    embeds:[src...], players:[name...],
//    tracks:[{player, kind, lang, label, codec, mime, bandwidth,
//             width, height, active, isDefault}],
//    cueTracks:[{kind, lang, label, mode,
//                cues:[{start, end, text}]}],
//    manifests:[{url, kind:'hls'|'dash', body}],   // <=8, body <=512KiB
//    signals:{mse, blobSrc, drm, shakaOffline, mimes:[...]}}
// role: 'source' | 'caption' | 'audio' | 'manifest'.
// Wire version stays 1 (probe api.version is 2): player-probe-bridge.js
// only forwards version 1, and v2 fields are additive — older
// player-config.mjs ignores tracks/cueTracks, the v2 validator caps
// and sanitizes them (and also accepts a future version:2 payload).
// The bridge/background treat this as UNTRUSTED page data (any page
// script can forge it) and re-validate/cap/classify in player-config.mjs.
(() => {
  'use strict';
  const existing = window.__lingoPlayerProbe;
  if (existing && !existing.disposed) { existing.scan('reinject'); return; }

  const MAX_ENTRIES = 96;
  const MAX_EMBEDS = 24;
  const MAX_URL = 4096;
  const MAX_TRACKS = 64;          // track-metadata rows (dash/shaka/hls/vjs)
  const MAX_CUE_TRACKS = 8;
  const MAX_CUES_PER_TRACK = 2000;
  const MAX_CUES_TOTAL = 4000;
  const MAX_CUE_TEXT = 512;
  const MAX_MANIFESTS = 8;               // cloned manifest bodies kept
  const MAX_MANIFEST_BODY = 512 * 1024;  // bytes (fetch) / chars (XHR)
  // Manifest/subtitle/audio/direct extensions worth recording from
  // fetch/XHR observation. Segments (.ts/.m4s/...) are deliberately
  // absent: a segment is not a source and would flood the payload.
  const FETCH_MEDIA = /\.(?:m3u8|mpd|vtt|srt|m4a|mp3|aac|ogg|oga|opus|wav|flac|mp4|webm|mov|m4v|flv)(?:[?#]|$)/i;

  let disposed = false;
  let observer = null;
  let emitTimer = null;
  let scanTimer = null;
  let lastSignature = '';
  const entries = new Map(); // key -> entry (insertion order = discovery)
  const embeds = new Set();
  const players = new Set();
  const signals = {
    mse: false, blobSrc: false, drm: false, shakaOffline: false, mimes: []
  };
  const manifests = new Map(); // url -> {url, kind, body, checksum}
  const hookedPlayers = new WeakSet();   // videojs/jw instances w/ listeners
  const dashPlayers = new Set();         // hooked Dash.js instances to rescan
  const hlsInstances = new Set();
  const shakaInstances = new Set();
  const hookedTechs = new WeakSet();     // Video.js techs w/ mediachange hook
  const hookedTextTracks = new WeakSet();
  const hookedTextTrackLists = new WeakSet();
  const tracks = new Map();              // key -> track metadata row
  const cueTracks = new Map();           // key -> {elId, kind, lang, label, mode, cues}
  const elementIds = new WeakMap();
  let nextElementId = 1;

  const cap = (value, max) => String(value ?? '').slice(0, max);

  function addEntry(rawUrl, player, via, extra = {}) {
    if (disposed || entries.size >= MAX_ENTRIES) return;
    const text = cap(rawUrl, MAX_URL).trim();
    if (!text) return;
    if (/^blob:/i.test(text)) { signals.blobSrc = true; return; }
    if (/^(?:data|javascript):/i.test(text)) return;
    let url;
    try { url = new URL(text, window.location.href); } catch { return; }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return;
    const role = ['source', 'caption', 'audio', 'manifest'].includes(extra.role)
      ? extra.role : 'source';
    const key = `${role}|${url.href}`;
    if (entries.has(key)) return;
    entries.set(key, {
      url: url.href,
      player: cap(player, 24),
      via: cap(via, 24),
      role,
      type: cap(extra.type, 64),
      lang: cap(extra.lang, 16),
      label: cap(extra.label, 64),
      drm: Boolean(extra.drm)
    });
    if (extra.drm) signals.drm = true;
    scheduleEmit();
  }

  function manifestKindForUrl(rawUrl) {
    try {
      const {pathname} = new URL(cap(rawUrl, MAX_URL), window.location.href);
      if (/\.m3u8$/i.test(pathname)) return 'hls';
      if (/\.mpd$/i.test(pathname)) return 'dash';
    } catch {}
    return '';
  }

  // Cheap full-body checksum, computed once at capture so emit()'s
  // signature never re-hashes up to 8 x 512KiB on every scan.
  function bodyChecksum(body) {
    let hash = 0x811c9dc5;
    for (let i = 0; i < body.length; i += 1) {
      hash ^= body.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(36);
  }

  // Store a cloned manifest body. Same URL replaces (live playlists
  // refresh in place, newest wins, LRU order refreshed); beyond
  // MAX_MANIFESTS distinct URLs the oldest is evicted so a later
  // episode's manifests are not locked out by an earlier one's.
  // The bridge/background re-validate; the checks here only keep junk
  // (error pages, binary) out of the payload in the first place.
  function addManifest(rawUrl, kind, body, player) {
    if (disposed || (kind !== 'hls' && kind !== 'dash')
        || typeof body !== 'string' || !body
        || body.length > MAX_MANIFEST_BODY) return;
    const text = body.charCodeAt(0) === 0xfeff ? body.slice(1) : body;
    if (kind === 'hls'
        ? !(text === '#EXTM3U' || text.startsWith('#EXTM3U\n')
          || text.startsWith('#EXTM3U\r'))
        : !/<MPD[\s>]/.test(body)) return;
    let url;
    try { url = new URL(cap(rawUrl, MAX_URL), window.location.href); }
    catch { return; }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return;
    const extKind = manifestKindForUrl(url.href);
    if (extKind && extKind !== kind) return;
    const checksum = bodyChecksum(body);
    const existing = manifests.get(url.href);
    if (existing && existing.checksum === checksum
        && existing.body.length === body.length) return;
    manifests.delete(url.href);
    manifests.set(url.href, {url: url.href, kind, body, checksum});
    while (manifests.size > MAX_MANIFESTS) {
      manifests.delete(manifests.keys().next().value);
    }
    addEntry(url.href, player, 'manifest-body', {role: 'manifest', type: kind});
    scheduleEmit();
  }

  // Track metadata for players whose tracks carry no URL of their own
  // (Dash.js/Shaka representations live inside the manifest; hls.js
  // levels are muxed variants). Lets the ladder know languages/codecs
  // exist even when only the manifest URL is usable.
  const TRACK_KINDS = ['audio', 'text', 'subtitle', 'caption', 'video', 'variant'];
  function addTrackMeta(player, kind, fields = {}) {
    if (disposed || !TRACK_KINDS.includes(kind)) return;
    const num = (value, max) => {
      const n = Number(value);
      return Number.isFinite(n) && n > 0 ? Math.min(Math.round(n), max) : 0;
    };
    const row = {
      player: cap(player, 24),
      kind,
      lang: cap(fields.lang, 16),
      label: cap(fields.label, 64),
      codec: cap(fields.codec, 64),
      mime: cap(fields.mime, 64),
      bandwidth: num(fields.bandwidth, 100000000),
      width: num(fields.width, 16384),
      height: num(fields.height, 16384),
      active: Boolean(fields.active),
      isDefault: Boolean(fields.isDefault)
    };
    const key = [row.player, row.kind, row.lang, row.label, row.codec,
      row.bandwidth, row.width, row.height].join('|');
    if (!tracks.has(key) && tracks.size >= MAX_TRACKS) return;
    tracks.set(key, row); // replace: active/isDefault may have flipped
    scheduleEmit();
  }

  // A rendition URI from an HLS player is a playlist only when its
  // extension does not already prove otherwise: a .vtt/.m4a rendition
  // must keep its own classification, never be re-typed as 'hls'.
  function hlsTypeFor(url) {
    return /\.(?:vtt|srt|m4a|mp3|aac|ogg|oga|opus|wav|flac|mp4|webm|mov|m4v|flv)(?:[?#]|$)/i
      .test(String(url || '')) ? '' : 'hls';
  }

  function cleanCueText(raw) {
    return cap(raw, MAX_CUE_TEXT * 2)
      .replace(/<[^>]*>/g, '')
      .replace(/&(?:amp|lt|gt|quot|#39|apos|nbsp);/g, (entity) => ({
        '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"',
        '&#39;': "'", '&apos;': "'", '&nbsp;': ' '
      }[entity] || entity))
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, MAX_CUE_TEXT);
  }

  // Harvest cues the page already loaded into DOM text tracks.
  // Read-only: track.mode is never changed (enabling a disabled track
  // would fetch/render captions the user did not ask for), so only
  // showing/hidden tracks — whose .cues are populated — contribute.
  function harvestTextTracks(el) {
    let elId = elementIds.get(el);
    if (!elId) { elId = nextElementId; nextElementId += 1; elementIds.set(el, elId); }
    const list = el.textTracks;
    if (list && !hookedTextTrackLists.has(list)) {
      hookedTextTrackLists.add(list);
      try {
        list.addEventListener?.('addtrack', () => scheduleScan());
        list.addEventListener?.('change', () => scheduleScan());
      } catch {}
    }
    // Rebuild this element's rows: track order/mode may have changed.
    for (const key of [...cueTracks.keys()]) {
      if (cueTracks.get(key).elId === elId) cueTracks.delete(key);
    }
    if (!list) return elId;
    for (let i = 0; i < list.length && cueTracks.size < MAX_CUE_TRACKS; i += 1) {
      const track = list[i];
      const kind = String(track?.kind || '').toLowerCase();
      if (kind !== 'subtitles' && kind !== 'captions') continue;
      if (!hookedTextTracks.has(track)) {
        hookedTextTracks.add(track);
        try { track.addEventListener?.('cuechange', () => scheduleScan()); } catch {}
      }
      if (track.mode === 'disabled' || !track.cues?.length) continue;
      const cues = [];
      for (let j = 0; j < track.cues.length && cues.length < MAX_CUES_PER_TRACK; j += 1) {
        const cue = track.cues[j];
        const start = Number(cue?.startTime);
        const end = Number(cue?.endTime);
        if (!Number.isFinite(start) || !Number.isFinite(end)
            || start < 0 || end <= start) continue;
        const text = cleanCueText(cue.text);
        if (text) cues.push({start, end, text});
      }
      if (!cues.length) continue;
      cues.sort((a, b) => a.start - b.start || a.end - b.end);
      cueTracks.set(`${elId}:${i}:${kind}:${track.language || ''}:${track.label || ''}`, {
        elId,
        kind,
        lang: cap(track.language, 16),
        label: cap(track.label, 64),
        mode: track.mode === 'showing' ? 'showing' : 'hidden',
        cues
      });
      scheduleEmit();
    }
    return elId;
  }

  function boundedCueTracks() {
    const out = [];
    let total = 0;
    for (const row of cueTracks.values()) {
      if (out.length >= MAX_CUE_TRACKS || total >= MAX_CUES_TOTAL) break;
      const cues = row.cues.slice(0, MAX_CUES_TOTAL - total);
      total += cues.length;
      out.push({
        kind: row.kind, lang: row.lang, label: row.label, mode: row.mode, cues
      });
    }
    return out;
  }

  function emit() {
    if (disposed) return;
    const payload = {
      __lingo: 'player-config',
      version: 1,
      pageUrl: cap(window.location.href, MAX_URL),
      at: Date.now(),
      entries: [...entries.values()],
      embeds: [...embeds].slice(0, MAX_EMBEDS),
      players: [...players],
      tracks: [...tracks.values()],
      cueTracks: boundedCueTracks(),
      manifests: [...manifests.values()]
        .map(({url, kind, body}) => ({url, kind, body})),
      signals: {...signals, mimes: [...signals.mimes]}
    };
    // Cue rows can be thousands of cues: sign a cheap checksum (count +
    // timing/text-length sum) instead of stringifying every cue text.
    const cueSignature = payload.cueTracks.map((row) => {
      let sum = 0;
      for (const cue of row.cues) sum += Math.round(cue.start * 1000) + cue.text.length;
      return `${row.kind}|${row.lang}|${row.label}|${row.cues.length}|${sum}`;
    });
    const signature = JSON.stringify([
      payload.entries.map((e) => `${e.role}|${e.url}`),
      payload.embeds, payload.players, payload.signals,
      payload.tracks, cueSignature,
      [...manifests.values()]
        .map((m) => `${m.url}|${m.kind}|${m.body.length}|${m.checksum}`)
    ]);
    if (signature === lastSignature) return;
    lastSignature = signature;
    try { window.postMessage(payload, '*'); } catch {}
  }

  function scheduleEmit() {
    if (disposed || emitTimer !== null) return;
    emitTimer = setTimeout(() => { emitTimer = null; emit(); }, 200);
  }

  function scheduleScan() {
    if (disposed || scanTimer !== null) return;
    scanTimer = setTimeout(() => { scanTimer = null; scan('scheduled'); }, 400);
  }

  // ---- JWPlayer ---------------------------------------------------------
  function walkJwItem(item, via) {
    if (!item || typeof item !== 'object') return;
    if (item.file) addEntry(item.file, 'jwplayer', via, {type: item.type});
    for (const source of Array.isArray(item.sources) ? item.sources : []) {
      if (source?.file) {
        addEntry(source.file, 'jwplayer', via, {type: source.type, label: source.label});
      }
    }
    for (const track of Array.isArray(item.tracks) ? item.tracks : []) {
      const kind = String(track?.kind || '').toLowerCase();
      const fileStr = String(track?.file || '');
      const labelStr = String(track?.label || '');
      const isThumbHint = /(?:^|[/_-])(?:thumbs?|thumbnails?|sprites?|storyboard)(?:[._/-]|$)/i.test(fileStr)
        || /thumbnails?/i.test(labelStr);
      if (fileStr && (kind === 'captions' || kind === 'subtitles' || (kind === '' && !isThumbHint))) {
        addEntry(track.file, 'jwplayer', via, {
          role: 'caption', label: track.label, lang: track.language || track.lang
        });
      }
    }
  }

  function walkJwConfig(config, via) {
    if (!config || typeof config !== 'object') return;
    walkJwItem(config, via);
    const playlist = Array.isArray(config.playlist) ? config.playlist : [];
    for (const item of playlist) walkJwItem(item, via);
  }

  function scanJwInstance(instance) {
    if (!instance || typeof instance.getPlaylist !== 'function') return;
    players.add('jwplayer');
    try { walkJwConfig(instance.getConfig?.(), 'config'); } catch {}
    try {
      const playlist = instance.getPlaylist();
      for (const item of Array.isArray(playlist) ? playlist : []) walkJwItem(item, 'playlist');
    } catch {}
    try { walkJwItem(instance.getPlaylistItem?.(), 'playlist-item'); } catch {}
    hookJwInstance(instance);
  }

  // jwplayer().load(playlist): a playlist array, one item object, a
  // config-like {playlist:[...]}, or (rarely) a bare file URL string.
  function walkJwLoad(arg) {
    if (typeof arg === 'string') { addEntry(arg, 'jwplayer', 'load'); return; }
    if (Array.isArray(arg)) {
      for (const item of arg) walkJwItem(item, 'load');
      return;
    }
    walkJwConfig(arg, 'load');
  }

  function hookJwInstance(instance) {
    if (!instance || hookedPlayers.has(instance)) return;
    hookedPlayers.add(instance);
    try {
      const setup = instance.setup;
      if (typeof setup === 'function' && !setup.__lingoWrapped) {
        const wrapped = function (...args) {
          try { walkJwConfig(args[0], 'setup'); } catch {}
          const result = setup.apply(this, args);
          scheduleScan();
          return result;
        };
        wrapped.__lingoWrapped = true;
        instance.setup = wrapped;
      }
    } catch {}
    try {
      const load = instance.load;
      if (typeof load === 'function' && !load.__lingoWrapped) {
        const wrapped = function (...args) {
          try { walkJwLoad(args[0]); } catch {}
          const result = load.apply(this, args);
          scheduleScan();
          return result;
        };
        wrapped.__lingoWrapped = true;
        instance.load = wrapped;
      }
    } catch {}
    try {
      instance.on?.('ready', () => scheduleScan());
      instance.on?.('playlist', () => scheduleScan());
      instance.on?.('playlistItem', () => scheduleScan());
      instance.on?.('captionsChanged', () => scheduleScan());
      instance.on?.('audioTracks', () => scheduleScan());
    } catch {}
  }

  function wrapJwplayer(orig) {
    if (typeof orig !== 'function' || orig.__lingoWrapped) return orig;
    const wrapped = function (...args) {
      const result = orig.apply(this, args);
      try {
        const isNew = result && typeof result.setup === 'function'
          && !hookedPlayers.has(result);
        if (isNew) hookJwInstance(result);
        // jwplayer(id).setup(config) is the creation path; a config-like
        // first argument is captured by the setup wrapper, not here.
        // Only a NEW instance schedules a scan: scanJwplayer() itself
        // calls jwplayer(), so scheduling unconditionally would loop
        // scans forever.
        if (isNew) scheduleScan();
      } catch {}
      return result;
    };
    copyStatics(orig, wrapped);
    wrapped.__lingoWrapped = true;
    return wrapped;
  }

  function scanJwplayer() {
    const jw = window.jwplayer;
    if (typeof jw !== 'function') return;
    players.add('jwplayer');
    // Default/first instance (guarded: only used if it looks like a player).
    try { scanJwInstance(jw()); } catch {}
    try {
      const all = jw.api?.allPlayers?.();
      for (const instance of Array.isArray(all) ? all : []) scanJwInstance(instance);
    } catch {}
    // Named instances: JW replaces the target element with .jwplayer[id].
    try {
      for (const el of document.querySelectorAll('.jwplayer[id]')) {
        try { scanJwInstance(jw(el.id)); } catch {}
      }
    } catch {}
  }

  // ---- Video.js ---------------------------------------------------------
  function walkVideojsSources(sources, via) {
    for (const source of Array.isArray(sources) ? sources : []) {
      if (typeof source === 'string') addEntry(source, 'videojs', via);
      else if (source?.src) addEntry(source.src, 'videojs', via, {type: source.type});
    }
  }

  // VHS parsed master playlist: mediaGroups = {AUDIO:{groupId:{name:
  // rendition}}, SUBTITLES:{...}, 'CLOSED-CAPTIONS':{...}, VIDEO:{...}}
  // where a rendition carries uri/resolvedUri + language + default.
  // AUDIO/SUBTITLES rendition URIs are the audio/caption playlists the
  // blob src hides; VIDEO renditions are muxed, so metadata only.
  function walkVideojsMediaGroups(groups) {
    if (!groups || typeof groups !== 'object') return;
    const roleByGroup = {
      AUDIO: 'audio', SUBTITLES: 'caption', 'CLOSED-CAPTIONS': 'caption'
    };
    const kindByGroup = {
      AUDIO: 'audio', SUBTITLES: 'subtitle',
      'CLOSED-CAPTIONS': 'caption', VIDEO: 'video'
    };
    let seen = 0;
    for (const [groupType, byId] of Object.entries(groups)) {
      if (!byId || typeof byId !== 'object') continue;
      for (const renditions of Object.values(byId)) {
        if (!renditions || typeof renditions !== 'object') continue;
        for (const [name, rendition] of Object.entries(renditions)) {
          seen += 1;
          if (seen > 64 || !rendition || typeof rendition !== 'object') continue;
          const lang = rendition.language || rendition.lang;
          const label = rendition.name || name;
          addTrackMeta('videojs', kindByGroup[groupType] || 'variant', {
            lang, label, isDefault: rendition.default
          });
          const role = roleByGroup[groupType];
          const uri = rendition.resolvedUri || rendition.uri
            || rendition.src || rendition.url;
          if (role && uri) {
            addEntry(uri, 'videojs', 'media-groups', {
              role, type: hlsTypeFor(uri), lang, label
            });
          }
        }
      }
    }
  }

  function scanVideojsPlayer(player) {
    if (!player || typeof player.currentSrc !== 'function') return;
    players.add('videojs');
    try { walkVideojsSources(player.currentSources?.(), 'sources'); } catch {}
    try { addEntry(player.currentSrc(), 'videojs', 'current-src'); } catch {}
    try { walkVideojsSources(player.options_?.sources, 'options'); } catch {}
    try {
      const tracks = player.remoteTextTracks?.();
      for (let i = 0; tracks && i < tracks.length; i += 1) {
        const track = tracks[i];
        if (track?.src) {
          addEntry(track.src, 'videojs', 'text-tracks', {
            role: 'caption', lang: track.language, label: track.label
          });
        }
      }
    } catch {}
    try {
      // VHS (videojs-http-streaming): master playlist behind the blob src.
      const tech = player.tech_ || player.tech?.(true);
      const master = tech?.vhs?.playlists?.master || tech?.hls?.playlists?.master;
      const uri = master?.resolvedUri || master?.uri;
      if (uri) addEntry(uri, 'videojs', 'vhs-master', {role: 'manifest', type: 'hls'});
      walkVideojsMediaGroups(master?.mediaGroups);
      // Rendition switches surface as 'mediachange' on the tech.
      const vhs = tech?.vhs || tech?.hls;
      if (vhs && !hookedTechs.has(vhs)) {
        hookedTechs.add(vhs);
        try { vhs.on?.('mediachange', () => scheduleScan()); } catch {}
        try { tech.on?.('mediachange', () => scheduleScan()); } catch {}
      }
    } catch {}
    hookVideojsPlayer(player);
  }

  function hookVideojsPlayer(player) {
    if (!player || hookedPlayers.has(player)) return;
    hookedPlayers.add(player);
    try {
      player.on?.('loadstart', () => scheduleScan());
      player.on?.('loadedmetadata', () => scheduleScan());
    } catch {}
    try {
      const src = player.src;
      if (typeof src === 'function' && !src.__lingoWrapped) {
        const wrapped = function (...args) {
          try {
            if (args.length) {
              walkVideojsSources(Array.isArray(args[0]) ? args[0] : [args[0]], 'src-set');
            }
          } catch {}
          return src.apply(this, args);
        };
        wrapped.__lingoWrapped = true;
        player.src = wrapped;
      }
    } catch {}
  }

  function wrapVideojs(orig) {
    if (typeof orig !== 'function' || orig.__lingoWrapped) return orig;
    const wrapped = function (...args) {
      const player = orig.apply(this, args);
      try {
        walkVideojsSources(args[1]?.sources, 'options');
        scanVideojsPlayer(player);
        scheduleScan();
      } catch {}
      return player;
    };
    copyStatics(orig, wrapped);
    wrapped.__lingoWrapped = true;
    return wrapped;
  }

  function scanVideojs() {
    const vjs = window.videojs;
    if (typeof vjs !== 'function') return;
    players.add('videojs');
    try {
      const all = typeof vjs.getAllPlayers === 'function'
        ? vjs.getAllPlayers()
        : Object.values(vjs.getPlayers?.() || {});
      for (const player of Array.isArray(all) ? all : []) scanVideojsPlayer(player);
    } catch {}
    // Deliberately no videojs(id) lookup: calling the factory on an
    // element without a player would CREATE one and disturb the page.
  }

  // ---- hls.js -----------------------------------------------------------
  function scanHlsInstance(instance) {
    if (!instance) return;
    players.add('hlsjs');
    try { if (instance.url) addEntry(instance.url, 'hlsjs', 'manifest', {role: 'manifest', type: 'hls'}); } catch {}
    // audioTracks = renditions in the current variant's AUDIO group;
    // allAudioTracks = every AUDIO rendition in the master (other
    // languages/groups included). Same split for subtitles. Entries
    // dedupe by role+url, so walking both lists is safe. A rendition
    // without its own URI (muxed into the variant) has url '' — skip.
    const walkRenditions = (list, via, role, kind) => {
      for (const track of Array.isArray(list) ? list : []) {
        if (!track || typeof track !== 'object') continue;
        addTrackMeta('hlsjs', kind, {
          lang: track.lang, label: track.name, isDefault: track.default,
          active: track.id !== undefined
            && track.id === (role === 'audio'
              ? instance.audioTrack : instance.subtitleTrack)
        });
        if (track.url) {
          addEntry(track.url, 'hlsjs', via, {
            role, type: hlsTypeFor(track.url),
            lang: track.lang, label: track.name
          });
        }
      }
    };
    try { walkRenditions(instance.audioTracks, 'audio-tracks', 'audio', 'audio'); } catch {}
    try { walkRenditions(instance.allAudioTracks, 'all-audio-tracks', 'audio', 'audio'); } catch {}
    try { walkRenditions(instance.subtitleTracks, 'subtitle-tracks', 'caption', 'subtitle'); } catch {}
    try { walkRenditions(instance.allSubtitleTracks, 'all-subtitle-tracks', 'caption', 'subtitle'); } catch {}
    try {
      // levels = variant playlists. Only an audio-only level (audio
      // codec, no video codec/resolution) may become an entry — a
      // muxed variant playlist must never be offered as an audio
      // source. Every level still lands as track metadata.
      for (const level of Array.isArray(instance.levels) ? instance.levels : []) {
        if (!level || typeof level !== 'object') continue;
        const codecs = level.codecs
          || [level.audioCodec, level.videoCodec].filter(Boolean).join(',');
        addTrackMeta('hlsjs', 'variant', {
          label: level.name, codec: codecs, bandwidth: level.bitrate,
          width: level.width, height: level.height,
          lang: level.lang || level.attrs?.LANGUAGE
        });
        const hasVideo = Boolean(level.videoCodec || level.width || level.height
          || /(?:avc1|avc3|hev1|hvc1|vp09|vp9|av01|mp4v)/i.test(codecs));
        const hasAudio = Boolean(level.audioCodec
          || /(?:mp4a|ac-3|ec-3|opus|vorbis|flac)/i.test(codecs));
        if (!hasAudio || hasVideo) continue;
        const urls = Array.isArray(level.url) ? level.url : [level.url];
        for (const url of urls) {
          if (url) {
            addEntry(url, 'hlsjs', 'levels', {
              role: 'audio', type: 'hls', label: level.name
            });
          }
        }
      }
    } catch {}
  }

  function hookHlsInstance(instance) {
    if (!instance || hlsInstances.has(instance)) return;
    hlsInstances.add(instance);
    try {
      const loadSource = instance.loadSource;
      if (typeof loadSource === 'function' && !loadSource.__lingoWrapped) {
        const wrapped = function (url, ...rest) {
          try { addEntry(url, 'hlsjs', 'load-source', {role: 'manifest', type: 'hls'}); } catch {}
          return loadSource.call(this, url, ...rest);
        };
        wrapped.__lingoWrapped = true;
        instance.loadSource = wrapped;
      }
    } catch {}
    try {
      // String event names (Hls.Events values) avoid needing the enum.
      instance.on?.('hlsManifestLoaded', () => scanHlsInstance(instance));
      instance.on?.('hlsManifestParsed', () => scanHlsInstance(instance));
      instance.on?.('hlsLevelsUpdated', () => scanHlsInstance(instance));
      instance.on?.('hlsAudioTracksUpdated', () => scanHlsInstance(instance));
      instance.on?.('hlsSubtitleTracksUpdated', () => scanHlsInstance(instance));
    } catch {}
  }

  function wrapHls(orig) {
    if (typeof orig !== 'function' || orig.__lingoWrapped) return orig;
    const wrapped = function (...args) {
      const instance = new orig(...args);
      try { hookHlsInstance(instance); } catch {}
      return instance;
    };
    // Same prototype object: `instance instanceof Hls` keeps working and
    // statics (isSupported, Events, ErrorTypes, ...) carry over.
    wrapped.prototype = orig.prototype;
    copyStatics(orig, wrapped);
    wrapped.__lingoWrapped = true;
    return wrapped;
  }

  // ---- Dash.js ----------------------------------------------------------
  function addDashSource(source, via) {
    if (!source) return;
    if (typeof source === 'string') {
      addEntry(source, 'dashjs', via, {role: 'manifest', type: 'dash'});
      return;
    }
    const url = source.url || source.src;
    const drm = Boolean(source.protectionData || source.keySystem || source.drm);
    if (url) addEntry(url, 'dashjs', via, {role: 'manifest', type: 'dash', drm});
  }

  function scanDashPlayer(player) {
    if (!player) return;
    players.add('dashjs');
    try { addDashSource(player.getSource?.(), 'get-source'); } catch {}
    // Representations live inside the MPD (no per-track URL), so tracks
    // are metadata: language/codec/default/active per AdaptationSet.
    for (const type of ['audio', 'text', 'video']) {
      try {
        const list = player.getTracksFor?.(type);
        const current = player.getCurrentTrackFor?.(type);
        for (const track of Array.isArray(list) ? list : []) {
          if (!track || typeof track !== 'object') continue;
          addTrackMeta('dashjs', type === 'text' ? 'text' : type, {
            lang: track.lang,
            label: track.labels?.[0]?.text || track.label,
            codec: track.codec || (Array.isArray(track.codecs)
              ? track.codecs.join(',') : track.codecs),
            mime: track.mimeType,
            isDefault: track.isDefault,
            active: Boolean(current)
              && (track === current
                || (track.id !== undefined && track.id === current.id
                  && track.index === current.index))
          });
        }
      } catch {}
    }
  }

  function hookDashPlayer(player) {
    if (!player || dashPlayers.has(player)) return;
    dashPlayers.add(player);
    players.add('dashjs');
    for (const method of ['initialize', 'attachSource']) {
      try {
        const orig = player[method];
        if (typeof orig !== 'function' || orig.__lingoWrapped) continue;
        const wrapped = function (...args) {
          try {
            // initialize(view, source, autoPlay) | attachSource(source)
            addDashSource(method === 'initialize' ? args[1] : args[0], method);
          } catch {}
          return orig.apply(this, args);
        };
        wrapped.__lingoWrapped = true;
        player[method] = wrapped;
      } catch {}
    }
    try {
      // DRM presence only — protection server URLs are never recorded.
      const setProtection = player.setProtectionData;
      if (typeof setProtection === 'function' && !setProtection.__lingoWrapped) {
        const wrapped = function (...args) {
          try {
            if (args[0] && Object.keys(args[0]).length) {
              signals.drm = true;
              scheduleEmit();
            }
          } catch {}
          return setProtection.apply(this, args);
        };
        wrapped.__lingoWrapped = true;
        player.setProtectionData = wrapped;
      }
    } catch {}
    try {
      player.on?.('manifestLoaded', () => scanDashPlayer(player));
      player.on?.('streamInitialized', () => scanDashPlayer(player));
      player.on?.('trackChangeRendered', () => scanDashPlayer(player));
      player.on?.('periodSwitchCompleted', () => scanDashPlayer(player));
    } catch {}
  }

  function wrapDashjs(orig) {
    if (!orig || typeof orig !== 'object' || orig.__lingoWrapped) return orig;
    try {
      const mediaPlayer = orig.MediaPlayer;
      if (typeof mediaPlayer === 'function' && !mediaPlayer.__lingoWrapped) {
        const wrappedFactory = function (...args) {
          const factory = mediaPlayer.apply(this, args);
          try {
            const create = factory?.create;
            if (typeof create === 'function' && !create.__lingoWrapped) {
              const wrappedCreate = function (...createArgs) {
                const player = create.apply(this, createArgs);
                try { hookDashPlayer(player); } catch {}
                return player;
              };
              wrappedCreate.__lingoWrapped = true;
              factory.create = wrappedCreate;
            }
          } catch {}
          return factory;
        };
        copyStatics(mediaPlayer, wrappedFactory);
        wrappedFactory.__lingoWrapped = true;
        orig.MediaPlayer = wrappedFactory;
      }
      orig.__lingoWrapped = true;
    } catch {}
    return orig;
  }

  // ---- Shaka Player -------------------------------------------------------
  // No global instance registry exists, so already-created Shaka
  // players cannot be enumerated (their manifest still surfaces via
  // fetch/XHR observation). The constructor hook catches every player
  // created after injection, including late-loaded shaka via the
  // defineProperty trap in hookGlobal.
  function scanShakaInstance(player) {
    if (!player) return;
    players.add('shaka');
    try {
      const uri = player.getManifestUri?.() || player.getAssetUri?.();
      if (uri) {
        addEntry(uri, 'shaka', 'get-manifest-uri', {
          role: 'manifest', type: manifestKindForUrl(uri)
        });
      }
    } catch {}
    try {
      if (window.shaka?.offline?.Storage && !signals.shakaOffline) {
        signals.shakaOffline = true;
        scheduleEmit();
      }
    } catch {}
    try {
      const drmInfo = player.getDrmInfo?.();
      if (drmInfo?.keySystems?.length) { signals.drm = true; scheduleEmit(); }
    } catch {}
    const walkTracks = (list, kind) => {
      for (const track of Array.isArray(list) ? list : []) {
        if (!track || typeof track !== 'object') continue;
        addTrackMeta('shaka', kind, {
          lang: track.language || track.lang,
          label: track.label,
          codec: track.codecs || track.codec
            || [track.audioCodec, track.videoCodec].filter(Boolean).join(','),
          mime: track.mimeType,
          bandwidth: track.bandwidth,
          width: track.width,
          height: track.height,
          active: track.active,
          isDefault: track.primary
        });
      }
    };
    try {
      // Variant tracks bundle audio+video; a variant carrying an audio
      // codec also yields an 'audio' row (language/codec/bandwidth of
      // the audio rendition), which is what the ladder ranks on.
      const variants = player.getVariantTracks?.();
      walkTracks(variants, 'variant');
      for (const track of Array.isArray(variants) ? variants : []) {
        if (!track || typeof track !== 'object'
            || !(track.audioCodec || track.audioBandwidth)) continue;
        addTrackMeta('shaka', 'audio', {
          lang: track.language || track.lang,
          label: track.label,
          codec: track.audioCodec,
          mime: track.audioMimeType,
          bandwidth: track.audioBandwidth,
          active: track.active,
          isDefault: track.primary
        });
      }
    } catch {}
    try { walkTracks(player.getTextTracks?.(), 'text'); } catch {}
    try { walkTracks(player.getAudioTracks?.(), 'audio'); } catch {}
  }

  function hookShakaInstance(player) {
    if (!player || shakaInstances.has(player)) return;
    shakaInstances.add(player);
    players.add('shaka');
    try {
      const load = player.load;
      if (typeof load === 'function' && !load.__lingoWrapped) {
        const wrapped = function (uri, startTime, mimeType, ...rest) {
          try {
            // load(manifestUri, startTime?, mimeType?) — mimeType is
            // 'application/dash+xml' / 'application/x-mpegURL' when the
            // URI extension alone would not classify.
            if (typeof uri === 'string') {
              addEntry(uri, 'shaka', 'load', {
                role: 'manifest', type: typeof mimeType === 'string' ? mimeType : ''
              });
            }
          } catch {}
          const result = load.call(this, uri, startTime, mimeType, ...rest);
          try {
            result?.then?.(
              () => { try { scanShakaInstance(player); } catch {} },
              () => {}
            );
          } catch {}
          scheduleScan();
          return result;
        };
        wrapped.__lingoWrapped = true;
        player.load = wrapped;
      }
    } catch {}
    try {
      const configure = player.configure;
      if (typeof configure === 'function' && !configure.__lingoWrapped) {
        const wrapped = function (...args) {
          try {
            // DRM presence only — license server URLs are never recorded.
            const drm = args[0]?.drm;
            if (drm && (Object.keys(drm.servers || {}).length
                || Object.keys(drm.advanced || {}).length)) {
              signals.drm = true;
              scheduleEmit();
            }
          } catch {}
          return configure.apply(this, args);
        };
        wrapped.__lingoWrapped = true;
        player.configure = wrapped;
      }
    } catch {}
    try {
      for (const event of ['loading', 'loaded', 'trackschanged',
        'textchanged', 'adaptation', 'variantchanged']) {
        player.addEventListener?.(event, () => scanShakaInstance(player));
      }
    } catch {}
  }

  // shaka.offline.Storage: stored content's ORIGINAL manifest URI is a
  // usable candidate (the offlineUri itself is an internal IndexedDB
  // reference, never recorded). Only tap calls the page itself makes —
  // calling list()/store() from the probe would open/write its
  // IndexedDB uninvited.
  const hookedShakaStorages = new WeakSet();
  function hookShakaStorage(storage) {
    if (!storage || hookedShakaStorages.has(storage)) return;
    hookedShakaStorages.add(storage);
    if (!signals.shakaOffline) { signals.shakaOffline = true; scheduleEmit(); }
    try {
      const list = storage.list;
      if (typeof list === 'function' && !list.__lingoWrapped) {
        const wrapped = function (...args) {
          const result = list.apply(this, args);
          try {
            result?.then?.((contents) => {
              for (const content of Array.isArray(contents) ? contents : []) {
                const uri = content?.originalManifestUri
                  || content?.manifestUri;
                if (typeof uri === 'string' && uri) {
                  addEntry(uri, 'shaka', 'offline-storage', {
                    role: 'manifest', type: manifestKindForUrl(uri)
                  });
                }
              }
            }, () => {});
          } catch {}
          return result;
        };
        wrapped.__lingoWrapped = true;
        storage.list = wrapped;
      }
    } catch {}
    try {
      const store = storage.store;
      if (typeof store === 'function' && !store.__lingoWrapped) {
        const wrapped = function (uri, ...rest) {
          try {
            if (typeof uri === 'string' && uri) {
              addEntry(uri, 'shaka', 'offline-store', {
                role: 'manifest', type: manifestKindForUrl(uri)
              });
            }
          } catch {}
          return store.call(this, uri, ...rest);
        };
        wrapped.__lingoWrapped = true;
        storage.store = wrapped;
      }
    } catch {}
  }

  // Already-created Shaka players have no registry to enumerate, but
  // integrations commonly park the instance on a known global or on
  // the media element. Duck-type strictly (both manifest + variant
  // APIs) so an unrelated window.player is never hooked. Arbitrary
  // window-property enumeration is deliberately NOT done: page getters
  // can have side effects.
  function scanShakaReachable() {
    const shaka = window.shaka;
    if (!shaka || typeof shaka !== 'object') return;
    players.add('shaka');
    try {
      if (shaka.offline?.Storage && !signals.shakaOffline) {
        signals.shakaOffline = true;
        scheduleEmit();
      }
    } catch {}
    const consider = (candidate) => {
      try {
        if (candidate && typeof candidate === 'object'
            && typeof candidate.getManifestUri === 'function'
            && typeof candidate.getVariantTracks === 'function') {
          hookShakaInstance(candidate);
          scanShakaInstance(candidate);
        }
      } catch {}
    };
    for (const name of ['player', 'shakaPlayer', 'videoPlayer', 'castPlayer']) {
      try { consider(window[name]); } catch {}
    }
    try {
      for (const el of document.querySelectorAll('video,audio')) {
        consider(el.player);
      }
    } catch {}
  }

  const wrappedShakaConstructors = new WeakSet();
  function wrapShaka(orig) {
    if (!orig || typeof orig !== 'object') return orig;
    try {
      const Player = orig.Player;
      if (typeof Player === 'function'
          && !wrappedShakaConstructors.has(Player)) {
        // Proxy (not a substitute function) so instanceof, statics
        // (isBrowserSupported, ...) and subclassing keep working.
        const proxied = new Proxy(Player, {
          construct(target, args, newTarget) {
            const instance = Reflect.construct(
              target, args, newTarget === proxied ? target : newTarget);
            try { hookShakaInstance(instance); } catch {}
            return instance;
          }
        });
        wrappedShakaConstructors.add(Player);
        wrappedShakaConstructors.add(proxied);
        orig.Player = proxied;
      }
    } catch { /* frozen namespace: fetch/XHR observation still applies */ }
    try {
      const Storage = orig.offline?.Storage;
      if (typeof Storage === 'function'
          && !wrappedShakaConstructors.has(Storage)) {
        if (!signals.shakaOffline) {
          signals.shakaOffline = true;
          scheduleEmit();
        }
        const proxied = new Proxy(Storage, {
          construct(target, args, newTarget) {
            const instance = Reflect.construct(
              target, args, newTarget === proxied ? target : newTarget);
            try { hookShakaStorage(instance); } catch {}
            return instance;
          }
        });
        wrappedShakaConstructors.add(Storage);
        wrappedShakaConstructors.add(proxied);
        orig.offline.Storage = proxied;
      }
    } catch { /* no offline build: streaming probe unaffected */ }
    return orig;
  }

  // ---- generic global wrapping -------------------------------------------
  function copyStatics(orig, wrapped) {
    try {
      for (const key of Reflect.ownKeys(orig)) {
        if (key === 'length' || key === 'name' || key === 'prototype') continue;
        try {
          Object.defineProperty(wrapped, key, Object.getOwnPropertyDescriptor(orig, key));
        } catch {}
      }
    } catch {}
  }

  // Wrap a library global now if present; if it loads later, trap the
  // assignment so the wrapper is in place before page code uses it.
  function hookGlobal(name, wrap) {
    try {
      const current = window[name];
      if (current !== undefined) {
        const wrapped = wrap(current);
        if (wrapped !== current) {
          try { window[name] = wrapped; } catch {}
        }
        return;
      }
      let stored;
      Object.defineProperty(window, name, {
        configurable: true,
        enumerable: true,
        get() { return stored; },
        set(value) {
          try { stored = disposed ? value : wrap(value); }
          catch { stored = value; }
          if (!disposed) scheduleScan();
        }
      });
    } catch { /* non-configurable global: scan-only for this library */ }
  }

  // ---- network observation (record-only) ---------------------------------
  function noteFetchUrl(rawUrl, via) {
    try {
      const text = cap(rawUrl, MAX_URL);
      if (text && FETCH_MEDIA.test(text)) {
        addEntry(text, via, 'fetch', {
          role: /\.(?:m3u8|mpd)(?:[?#]|$)/i.test(text) ? 'manifest' : 'source'
        });
      }
    } catch {}
  }

  // A manifest body is only cloned when it is provably the whole text
  // document: HTTP 200 (206 = a range slice that may still start with
  // #EXTM3U), no Range request header, and a content-type that is not
  // plainly binary media. application/octet-stream is allowed through
  // (some CDNs serve playlists that way) — addManifest's #EXTM3U/<MPD
  // check is the real gate.
  function manifestContentTypeOk(contentType) {
    const type = String(contentType || '').toLowerCase().split(';')[0].trim();
    return !/^(?:video|audio|image|font)\//.test(type)
      && type !== 'application/pdf'
      && type !== 'text/html'
      && type !== 'text/css'
      && type !== 'application/javascript'
      && type !== 'text/javascript';
  }

  function manifestKindForHeaderAndUrl(rawUrl, contentType) {
    const byUrl = manifestKindForUrl(rawUrl);
    if (byUrl) return byUrl;
    const type = String(contentType || '').toLowerCase().split(';')[0].trim();
    if (/mpegurl/.test(type)) return 'hls';
    if (/dash\+xml/.test(type)) return 'dash';
    return '';
  }

  function detectManifestKindFromPrefix(text) {
    if (typeof text !== 'string' || !text) return '';
    const clean = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
    if (clean === '#EXTM3U' || clean.startsWith('#EXTM3U\n')
        || clean.startsWith('#EXTM3U\r')) return 'hls';
    if (/<MPD[\s>]/.test(clean.slice(0, 1024))) return 'dash';
    return '';
  }

  const NON_MANIFEST_URL = /\.(?:js|mjs|css|html?|png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|otf|ts|m2ts|m4s|cmfv|cmfa|mp4|webm|mp3|aac|ogg|opus|wav|flac|vtt|srt|pdf)(?:[?#]|$)/i;

  function shouldPeekResponseForManifest(rawUrl, contentType) {
    if (manifestKindForHeaderAndUrl(rawUrl, contentType)) return true;
    if (!manifestContentTypeOk(contentType)) return false;
    try {
      const path = new URL(cap(rawUrl, MAX_URL), window.location.href).pathname;
      if (NON_MANIFEST_URL.test(path)) return false;
    } catch { return false; }
    const type = String(contentType || '').toLowerCase().split(';')[0].trim();
    return !type || type === 'text/plain' || type === 'application/octet-stream'
      || type === 'application/xml' || type === 'text/xml'
      || type === 'application/x-mpegurl' || type === 'application/json';
  }

  function hasRangeHeader(headers) {
    try {
      if (!headers) return false;
      if (typeof headers.get === 'function') return Boolean(headers.get('range'));
      if (Array.isArray(headers)) {
        return headers.some(([name]) => String(name).toLowerCase() === 'range');
      }
      return Object.keys(headers)
        .some((name) => name.toLowerCase() === 'range');
    } catch { return false; }
  }

  // Read a cloned response as text with a hard byte cap: stream and
  // cancel the CLONE past the cap (the page's body is a separate tee
  // branch, unaffected). When `requirePrefix` is set (extensionless/
  // unknown URLs), bail on the first chunk unless it starts with
  // #EXTM3U or <MPD so binary/JSON payloads are never buffered.
  async function readCappedManifestText(clone, requirePrefix = false) {
    const reader = clone.body?.getReader?.();
    if (!reader) {
      const length = Number(clone.headers?.get?.('content-length'));
      if (!Number.isFinite(length) || length > MAX_MANIFEST_BODY) return null;
      const text = await clone.text();
      if (text.length > MAX_MANIFEST_BODY) return null;
      if (requirePrefix && !detectManifestKindFromPrefix(text)) return null;
      return text;
    }
    const chunks = [];
    let total = 0;
    let firstChecked = !requirePrefix;
    for (;;) {
      const {done, value} = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_MANIFEST_BODY) {
        try { await reader.cancel(); } catch {}
        return null;
      }
      if (!firstChecked && value.byteLength > 0) {
        firstChecked = true;
        const head = new TextDecoder().decode(value.subarray(0, Math.min(value.byteLength, 1024)));
        if (!detectManifestKindFromPrefix(head)) {
          try { await reader.cancel(); } catch {}
          return null;
        }
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return new TextDecoder().decode(bytes);
  }

  async function captureFetchManifest(requestUrl, response) {
    try {
      if (disposed || !response || response.type === 'opaque'
          || response.status !== 200) return;
      const finalUrl = response.url || requestUrl;
      const contentType = response.headers?.get?.('content-type');
      let kind = manifestKindForHeaderAndUrl(finalUrl, contentType)
        || manifestKindForHeaderAndUrl(requestUrl, contentType);
      if (!kind && !shouldPeekResponseForManifest(finalUrl, contentType)) return;
      if (!manifestContentTypeOk(contentType)) return;
      const length = Number(response.headers?.get?.('content-length'));
      if (Number.isFinite(length) && length > MAX_MANIFEST_BODY) return;
      // clone() before the page consumes its branch: our .then was
      // registered inside the fetch wrapper, ahead of the caller's.
      const body = await readCappedManifestText(response.clone(), !kind);
      if (body === null || disposed) return;
      if (!kind) kind = detectManifestKindFromPrefix(body);
      if (!kind) return;
      addManifest(finalUrl, kind, body, 'fetch');
    } catch { /* body already disturbed / clone refused: URL entry stands */ }
  }

  const xhrState = new WeakMap();   // xhr -> {url, range}
  const hookedXhrs = new WeakSet(); // xhrs with our load listener

  function captureXhrManifest(xhr) {
    try {
      const state = xhrState.get(xhr);
      if (disposed || !state || state.range || xhr.status !== 200) return;
      // responseText throws for non-text responseTypes; '' and 'text'
      // are the only readable-as-text modes.
      const responseType = xhr.responseType;
      if (responseType && responseType !== 'text') return;
      const finalUrl = xhr.responseURL || state.url;
      const contentType = xhr.getResponseHeader?.('content-type');
      let kind = manifestKindForHeaderAndUrl(finalUrl, contentType)
        || manifestKindForHeaderAndUrl(state.url, contentType);
      if (!manifestContentTypeOk(contentType)) return;
      const body = xhr.responseText;
      if (typeof body !== 'string' || body.length > MAX_MANIFEST_BODY) return;
      if (!kind) kind = detectManifestKindFromPrefix(body);
      if (!kind) return;
      addManifest(finalUrl, kind, body, 'xhr');
    } catch {}
  }

  function hookNetwork() {
    try {
      const origFetch = window.fetch;
      if (typeof origFetch === 'function' && !origFetch.__lingoWrapped) {
        window.__lingoRawFetch ||= origFetch;
        const wrapped = function (input, init, ...rest) {
          const requestUrl = typeof input === 'string' ? input : input?.url;
          if (!disposed) {
            try { noteFetchUrl(requestUrl, 'fetch'); } catch {}
          }
          const result = origFetch.call(this, input, init, ...rest);
          if (!disposed) {
            try {
              const ranged = hasRangeHeader(init?.headers)
                || hasRangeHeader(input?.headers);
              const skipStatic = !manifestKindForUrl(requestUrl) && (() => {
                try {
                  const p = new URL(cap(requestUrl, MAX_URL), window.location.href).pathname;
                  return NON_MANIFEST_URL.test(p);
                } catch { return false; }
              })();
              if (!ranged && !skipStatic) {
                // Tap only: the original promise is returned untouched,
                // so page timing/errors/body are exactly as unhooked.
                result?.then?.(
                  (response) => { captureFetchManifest(requestUrl, response); },
                  () => {}
                );
              }
            } catch {}
          }
          return result;
        };
        wrapped.__lingoWrapped = true;
        window.fetch = wrapped;
      }
    } catch {}
    try {
      const proto = window.XMLHttpRequest?.prototype;
      const origOpen = proto?.open;
      if (proto && typeof origOpen === 'function' && !origOpen.__lingoWrapped) {
        const wrapped = function (method, url, ...rest) {
          if (!disposed) {
            noteFetchUrl(url, 'xhr');
            try {
              xhrState.set(this, {url: cap(url, MAX_URL), range: false});
              if (!hookedXhrs.has(this)) {
                hookedXhrs.add(this);
                this.addEventListener?.('load', () => captureXhrManifest(this));
              }
            } catch {}
          }
          return origOpen.call(this, method, url, ...rest);
        };
        wrapped.__lingoWrapped = true;
        proto.open = wrapped;
      }
      const origSetHeader = proto?.setRequestHeader;
      if (proto && typeof origSetHeader === 'function'
          && !origSetHeader.__lingoWrapped) {
        const wrapped = function (name, value) {
          try {
            if (!disposed && String(name).toLowerCase() === 'range') {
              const state = xhrState.get(this);
              if (state) state.range = true;
            }
          } catch {}
          return origSetHeader.call(this, name, value);
        };
        wrapped.__lingoWrapped = true;
        proto.setRequestHeader = wrapped;
      }
    } catch {}
  }

  // ---- blob / MediaSource signals -----------------------------------------
  let blobManifestSeq = 0;
  function hookMediaSource() {
    try {
      const origCreate = window.URL?.createObjectURL;
      if (typeof origCreate === 'function' && !origCreate.__lingoWrapped) {
        const wrapped = function (object) {
          try {
            if (!disposed) {
              if (typeof window.MediaSource === 'function'
                  && object instanceof window.MediaSource) {
                signals.mse = true;
                scheduleScan();
              } else if (typeof window.Blob === 'function' && object instanceof window.Blob
                  && object.size > 0 && object.size <= MAX_MANIFEST_BODY
                  && !/^(?:video|audio|image|font)\//i.test(String(object.type || ''))) {
                const blob = object;
                blob.text().then((text) => {
                  if (disposed || !text) return;
                  const kind = detectManifestKindFromPrefix(text);
                  if (!kind) return;
                  const ext = kind === 'dash' ? 'mpd' : 'm3u8';
                  const vUrl = new URL(`/__lingo_blob_${++blobManifestSeq}.${ext}`,
                    window.location.href).href;
                  addManifest(vUrl, kind, text, 'blob-url');
                }).catch(() => {});
              }
            }
          } catch {}
          return origCreate.call(this, object);
        };
        wrapped.__lingoWrapped = true;
        window.URL.createObjectURL = wrapped;
      }
    } catch {}
    try {
      const proto = window.MediaSource?.prototype;
      const origAdd = proto?.addSourceBuffer;
      if (proto && typeof origAdd === 'function' && !origAdd.__lingoWrapped) {
        const wrapped = function (mime, ...rest) {
          try {
            if (!disposed) {
              signals.mse = true;
              const text = cap(mime, 128);
              if (text && !signals.mimes.includes(text) && signals.mimes.length < 8) {
                signals.mimes.push(text);
              }
              scheduleEmit();
            }
          } catch {}
          return origAdd.call(this, mime, ...rest);
        };
        wrapped.__lingoWrapped = true;
        proto.addSourceBuffer = wrapped;
      }
    } catch {}
    try {
      const proto = window.HTMLMediaElement?.prototype;
      const descriptor = proto && Object.getOwnPropertyDescriptor(proto, 'src');
      if (descriptor?.configurable && descriptor.set && !descriptor.set.__lingoWrapped) {
        const origSet = descriptor.set;
        const wrappedSet = function (value) {
          try {
            if (!disposed && /^blob:/i.test(String(value || ''))) {
              signals.blobSrc = true;
              scheduleScan(); // player config usually exists by now
            }
          } catch {}
          return origSet.call(this, value);
        };
        wrappedSet.__lingoWrapped = true;
        Object.defineProperty(proto, 'src', {...descriptor, set: wrappedSet});
      }
    } catch {}
  }

  function queryDeep(selector, root = document, maxNodes = 900) {
    const out = [];
    const seen = new Set();
    const roots = [root];
    let visited = 0;
    while (roots.length && visited < maxNodes) {
      const r = roots.shift();
      if (!r?.querySelectorAll) continue;
      try {
        for (const el of r.querySelectorAll(selector)) {
          if (!seen.has(el)) { seen.add(el); out.push(el); }
        }
        for (const el of r.querySelectorAll('*')) {
          visited += 1;
          if (visited >= maxNodes) break;
          if (el.id === 'lingo-subtitle-host') continue;
          if (el.shadowRoot && roots.length < 32) roots.push(el.shadowRoot);
        }
      } catch {}
    }
    return out;
  }

  // ---- DOM scan: media elements, tracks, iframe embeds --------------------
  function scanDom() {
    const liveElementIds = new Set();
    try {
      for (const el of queryDeep('video,audio')) {
        try { liveElementIds.add(harvestTextTracks(el)); } catch {}
        const src = el.currentSrc || el.src || '';
        if (/^blob:/i.test(src)) signals.blobSrc = true;
        else if (src) addEntry(src, 'media', 'element-src');
        for (const attr of ['src', 'hls', 'stream', 'url', 'file']) {
          const val = el.dataset?.[attr];
          if (val) addEntry(val, 'media', `dataset-${attr}`);
        }
        try {
          if (el.hls && typeof el.hls === 'object') scanHlsInstance(el.hls);
          if (el.player?.hls && typeof el.player.hls === 'object') scanHlsInstance(el.player.hls);
        } catch {}
        for (const child of el.querySelectorAll?.('source[src]') || []) {
          addEntry(child.src, 'media', 'source-element', {type: child.type});
        }
        for (const track of el.querySelectorAll?.('track[src]') || []) {
          const kind = String(track.kind || 'subtitles').toLowerCase();
          if (kind === 'subtitles' || kind === 'captions') {
            addEntry(track.src, 'media', 'track-element', {
              role: 'caption', lang: track.srclang, label: track.label
            });
          }
        }
      }
      // Check common global player wrappers (Plyr, Artplayer, DPlayer)
      for (const prop of ['player', 'art', 'dp', 'plyr']) {
        try {
          const inst = window[prop];
          if (!inst || typeof inst !== 'object') continue;
          if (inst.hls) scanHlsInstance(inst.hls);
          if (inst.plugins?.hls) scanHlsInstance(inst.plugins.hls);
          if (inst.dash) { dashPlayers.add(inst.dash); scanDashPlayer(inst.dash); }
        } catch {}
      }
      // Resource-timing fallback inside this frame catches streams fetched
      // before Start or before fetch/XHR hooks attached.
      try {
        const res = window.performance?.getEntriesByType?.('resource') || [];
        const start = Math.max(0, res.length - 250);
        for (let i = start; i < res.length; i += 1) {
          const entryUrl = res[i]?.name;
          if (!entryUrl || !FETCH_MEDIA.test(entryUrl)) continue;
          addEntry(entryUrl, 'perf', 'resource-timing', {
            role: /\.(?:m3u8|mpd)(?:[?#]|$)/i.test(entryUrl) ? 'manifest' : 'source'
          });
        }
      } catch {}
      // Drop harvested cues whose media element left the DOM.
      for (const [key, row] of [...cueTracks]) {
        if (!liveElementIds.has(row.elId)) cueTracks.delete(key);
      }
    } catch {}
    try {
      // Prioritize large visible iframes over 1x1 ad/tracking pixels so true
      // third-party video embeds stay inside MAX_EMBEDS.
      const frameCandidates = [];
      for (const frame of queryDeep('iframe[src],iframe[data-src],iframe[data-lazy-src]')) {
        const raw = frame.getAttribute('src') || frame.getAttribute('data-src')
          || frame.getAttribute('data-lazy-src') || frame.src || '';
        const src = cap(raw, MAX_URL).trim();
        let resolved = '';
        try { resolved = new URL(src, window.location.href).href; } catch { resolved = ''; }
        if (!/^https?:\/\//i.test(resolved)) continue;
        const rect = frame.getBoundingClientRect?.() || {width: 0, height: 0};
        const area = Math.max(0, rect.width) * Math.max(0, rect.height);
        if (rect.width > 0 && rect.height > 0 && rect.width <= 4 && rect.height <= 4) continue;
        frameCandidates.push({resolved, area});
      }
      frameCandidates.sort((a, b) => b.area - a.area);
      for (const item of frameCandidates) {
        if (embeds.size >= MAX_EMBEDS) break;
        embeds.add(item.resolved);
      }
    } catch {}
    // Meta tags, alternate links, JSON-LD VideoObject, and inline script URL
    // literals often carry the stream manifest or subtitles before any click.
    try {
      for (const meta of document.querySelectorAll(
        'meta[property="og:video"],meta[property="og:video:url"],meta[property="og:video:secure_url"],meta[name="twitter:player:stream"]'
      )) {
        const content = meta.getAttribute('content') || '';
        if (content) addEntry(content, 'dom', 'meta-video');
      }
      for (const link of document.querySelectorAll(
        'link[rel="alternate"][type*="mpegurl" i],link[rel="alternate"][type*="dash+xml" i]'
      )) {
        const href = link.getAttribute('href') || '';
        if (href) addEntry(href, 'dom', 'link-alternate', {role: 'manifest', type: link.type});
      }
      let ldCount = 0;
      for (const ld of document.querySelectorAll('script[type="application/ld+json"]')) {
        if (ldCount >= 12) break;
        const text = ld.textContent || '';
        if (!text || text.length > 262144) continue;
        ldCount += 1;
        try {
          const stack = [JSON.parse(text)];
          let steps = 0;
          while (stack.length && steps < 64) {
            steps += 1;
            const node = stack.pop();
            if (!node || typeof node !== 'object') continue;
            if (Array.isArray(node)) { stack.push(...node); continue; }
            if (typeof node.contentUrl === 'string') addEntry(node.contentUrl, 'dom', 'ld-json');
            if (typeof node.embedUrl === 'string' && /^https?:\/\//i.test(node.embedUrl) && embeds.size < MAX_EMBEDS) {
              embeds.add(cap(node.embedUrl, MAX_URL));
            }
            for (const val of Object.values(node)) {
              if (val && typeof val === 'object') stack.push(val);
            }
          }
        } catch {}
      }
      const scriptMediaRe = /(?:https?:)?(?:\\?\/){2}(?:\\\/|[^\s"'<>`\\])+\.(?:m3u8|mpd|flv|m4a|mp3|aac|ogg|oga|opus|wav|flac|vtt|srt|ttml|ass|ssa|mp4|webm)(?:[?#](?:\\\/|[^\s"'<>`\\])*)?/gi;
      const scriptKvRe = /["']?(?:file|hls(?:ManifestUrl|_url)?|ondemandHls|dash(?:ManifestUrl|_url)?|stream(?:Url)?|videoUrl)["']?\s*[:=]\s*(['"])((?:https?:)?(?:\\?\/){2}[^'"`\s<>\\]{8,700})\1/gi;
      const atobUrlRe = /atob\(\s*(['"])([A-Za-z0-9+/=]{16,800})\1\s*\)/g;
      let scriptChecked = 0;
      let scriptHits = 0;
      for (const script of document.querySelectorAll('script:not([src])')) {
        if (scriptChecked >= 45 || scriptHits >= 18) break;
        const rawText = script.textContent || '';
        if (!rawText || rawText.length > 262144) continue;
        scriptChecked += 1;
        let text = rawText.replace(/\\x([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
        text = text.replace(/atob\(\s*(['"])([A-Za-z0-9+/=]{16,800})\1\s*\)/g, (full, _q, b64) => {
          try {
            const dec = atob(b64);
            return /^https?:\/\//i.test(dec) ? ` "${dec}" ` : full;
          } catch { return full; }
        });
        scriptMediaRe.lastIndex = 0;
        let m;
        while ((m = scriptMediaRe.exec(text)) !== null) {
          const rawUrl = m[0].startsWith('//') ? `${location.protocol}${m[0]}` : m[0];
          const cleanUrl = rawUrl.replace(/\\\//g, '/').replace(/[),.;]+$/, '');
          const role = /\.(?:m3u8|mpd)(?:[?#]|$)/i.test(cleanUrl)
            ? 'manifest'
            : /\.(?:vtt|srt|ttml|ass|ssa)(?:[?#]|$)/i.test(cleanUrl)
              ? 'caption' : 'source';
          addEntry(cleanUrl, 'dom', 'inline-script', {role});
          scriptHits += 1;
          if (scriptHits >= 18) break;
        }
        scriptKvRe.lastIndex = 0;
        while ((m = scriptKvRe.exec(text)) !== null && scriptHits < 18) {
          const clean = (m[2].startsWith('//') ? `${location.protocol}${m[2]}` : m[2]).replace(/\\\//g, '/');
          const keyHint = m[0].toLowerCase();
          const role = keyHint.includes('hls') || keyHint.includes('dash') || keyHint.includes('manifest')
            ? 'manifest' : 'source';
          addEntry(clean, 'dom', 'inline-script', {role});
          scriptHits += 1;
        }
      }
    } catch {}
  }

  function scan() {
    if (disposed) return;
    try { scanJwplayer(); } catch {}
    try { scanVideojs(); } catch {}
    for (const instance of hlsInstances) { try { scanHlsInstance(instance); } catch {} }
    for (const player of dashPlayers) { try { scanDashPlayer(player); } catch {} }
    for (const player of shakaInstances) { try { scanShakaInstance(player); } catch {} }
    try { scanShakaReachable(); } catch {}
    try { scanDom(); } catch {}
    emit();
  }

  const MAX_PAGE_FETCH_BYTES = 16 * 1024 * 1024;
  async function handlePageFetch(msg) {
    const reqId = String(msg?.reqId || '');
    const rawUrl = String(msg?.url || '');
    const reply = (payload) => {
      try {
        window.postMessage({__lingo: 'page-fetch-res', version: 1, reqId, ...payload}, '*');
      } catch {}
    };
    try {
      const parsed = new URL(rawUrl, window.location.href);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        reply({ok: false, status: 0, error: 'unsupported_protocol'});
        return;
      }
      const fetchFn = window.__lingoRawFetch || window.fetch;
      const headers = msg.range ? {Range: String(msg.range)} : undefined;
      const res = await fetchFn.call(window, parsed.href, {
        credentials: 'include', ...(headers ? {headers} : {})
      });
      const contentType = res.headers?.get?.('content-type') || '';
      const reader = res.body?.getReader?.();
      let bytes;
      if (reader) {
        const parts = [];
        let total = 0;
        for (;;) {
          const {done, value} = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > MAX_PAGE_FETCH_BYTES) {
            try { await reader.cancel(); } catch {}
            reply({ok: false, status: 413, error: 'page_fetch_too_large'});
            return;
          }
          parts.push(value);
        }
        bytes = new Uint8Array(total);
        let at = 0;
        for (const p of parts) { bytes.set(p, at); at += p.byteLength; }
      } else {
        const buf = await res.arrayBuffer();
        if (buf.byteLength > MAX_PAGE_FETCH_BYTES) {
          reply({ok: false, status: 413, error: 'page_fetch_too_large'});
          return;
        }
        bytes = new Uint8Array(buf);
      }
      try {
        window.postMessage({
          __lingo: 'page-fetch-res', version: 1, reqId,
          ok: res.ok, status: res.status, finalUrl: res.url || parsed.href,
          contentType, data: bytes.buffer
        }, '*', [bytes.buffer]);
      } catch {
        reply({
          ok: res.ok, status: res.status, finalUrl: res.url || parsed.href,
          contentType, data: bytes.buffer
        });
      }
    } catch (err) {
      reply({ok: false, status: 0, error: String(err?.message || 'page_fetch_failed')});
    }
  }

  function onMessage(event) {
    if (event.source !== window) return;
    const tag = event.data?.__lingo;
    if (tag === 'player-config-request') scan();
    else if (tag === 'player-config-dispose') dispose();
    else if (tag === 'page-fetch-req' && !disposed) void handlePageFetch(event.data);
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    try { observer?.disconnect(); } catch {}
    observer = null;
    if (emitTimer !== null) clearTimeout(emitTimer);
    if (scanTimer !== null) clearTimeout(scanTimer);
    emitTimer = scanTimer = null;
    try { window.removeEventListener('message', onMessage); } catch {}
    // Hooks stay installed but check `disposed` / only record through
    // addEntry (which no-ops), so they are pure pass-throughs from here.
    if (window.__lingoPlayerProbe === api) delete window.__lingoPlayerProbe;
  }

  const api = {
    version: 2,
    scan,
    dispose,
    get disposed() { return disposed; }
  };
  window.__lingoPlayerProbe = api;

  hookGlobal('jwplayer', wrapJwplayer);
  hookGlobal('videojs', wrapVideojs);
  hookGlobal('Hls', wrapHls);
  hookGlobal('dashjs', wrapDashjs);
  hookGlobal('shaka', wrapShaka);
  hookNetwork();
  hookMediaSource();
  try { window.addEventListener('message', onMessage); } catch {}
  try {
    observer = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        for (const node of mutation.addedNodes || []) {
          if (node?.nodeType !== 1) continue;
          const tag = String(node.tagName || '').toLowerCase();
          if (['iframe', 'video', 'audio', 'track', 'source'].includes(tag)
              || node.querySelector?.('iframe,video,audio,track')) {
            scheduleScan();
            return;
          }
        }
      }
    });
    observer.observe(document.documentElement, {childList: true, subtree: true});
  } catch {}
  scan();
})();
