// Lingo Exact third-party embed & script source extractor (CSP-safe, pure JS).
//
// Recovers stream manifests (.m3u8/.mpd), direct audio/video URLs, subtitle
// tracks (.vtt/.srt/.ttml), and nested player embed iframes from:
//   - Dean Edwards eval(function(p,a,c,k,e,d){...}) packed scripts (zero eval),
//   - base64 atob("...") & \xNN / \uNNNN / \/ escaped URL strings,
//   - JSON/JS player configs ("file", "hls", "dash", "sources", "tracks"),
//   - Third-party embed hosts (OK.ru, VK Video, Streamtape, Doodstream, Rumble,
//     Filemoon/Streamwish/Vidhide/LuluStream packed players, etc.),
//   - Explicit IMDb ID metadata for optional zero-download Wyzie subtitle lookup.
//
// Security/bounds: read-only HTML/script text parsing capped at 1.5 MiB; no eval,
// no arbitrary code execution; http(s) URLs only.

const MAX_HTML_BYTES = 1536 * 1024;
const MAX_PACK_ITER = 6;
const MAX_CANDIDATES = 24;

const BASE62_DIGITS = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';

function encodeRadix(num, radix) {
  if (radix <= 36) return num.toString(radix);
  const first = num < radix ? '' : encodeRadix(Math.floor(num / radix), radix);
  const rem = num % radix;
  const ch = rem >= 36 ? String.fromCharCode(rem + 29) : rem.toString(36);
  return first + ch;
}

/**
 * Unpack Dean Edwards `eval(function(p,a,c,k,e,d){...}('payload',radix,count,'sym|...'.split('|'),0,{}))`
 * completely without eval() or new Function().
 */
export function unpackPackedScripts(sourceText) {
  const input = String(sourceText || '').slice(0, MAX_HTML_BYTES);
  if (!/function\s*\(\s*p\s*,\s*a\s*,\s*c\s*,\s*k\s*,\s*e\s*,/.test(input)) return [];
  const unpacked = [];
  const packRe = /eval\(\s*function\s*\(\s*p\s*,\s*a\s*,\s*c\s*,\s*k\s*,\s*e\s*,\s*[dr]\s*\)\s*\{[\s\S]{40,1500}?\}\(\s*(['"])((?:\\.|(?!\1)[\s\S])*)\1\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*(['"])((?:\\.|(?!\5)[\s\S])*)\5\.split\(\s*(['"])\|\7\s*\)/g;
  let match;
  let count = 0;
  while ((match = packRe.exec(input)) !== null && count < MAX_PACK_ITER) {
    count += 1;
    try {
      const payload = match[2]
        .replace(/\\'/g, "'")
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, '\\');
      const radix = Math.max(2, Math.min(62, Number(match[3]) || 36));
      const wordCount = Math.min(20000, Number(match[4]) || 0);
      const symStr = match[6]
        .replace(/\\'/g, "'")
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, '\\');
      const sym = symStr.split('|');
      const dict = new Map();
      let idx = Math.min(wordCount || sym.length, sym.length);
      while (idx--) {
        const key = encodeRadix(idx, radix);
        const val = sym[idx] || key;
        dict.set(key, val);
      }
      const expanded = payload.replace(/\b[0-9a-zA-Z]+\b/g, (tok) => (
        dict.has(tok) ? dict.get(tok) : tok
      ));
      if (expanded) unpacked.push(expanded);
    } catch { /* ignore malformed packer block */ }
  }
  return unpacked;
}

export function decodeEscapedUrls(text) {
  let out = String(text || '').slice(0, MAX_HTML_BYTES);
  // Decode \xNN and \uNNNN common in obfuscated JS strings before URL matching.
  out = out.replace(/\\x([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
  out = out.replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
  out = out.replace(/\\\//g, '/')
    .replace(/&amp;/g, '&')
    .replace(/&#0*38;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#0*39;|&apos;/g, "'");
  // Decode inline atob("...") string literals that contain base64 http(s) URLs.
  out = out.replace(/atob\(\s*(['"])([A-Za-z0-9+/=]{16,1200})\1\s*\)/g, (full, _q, b64) => {
    try {
      const bin = typeof atob === 'function'
        ? atob(b64)
        : Buffer.from(b64, 'base64').toString('utf8');
      if (/^https?:\/\//i.test(bin) || bin.includes('.m3u8') || bin.includes('.mp4')) {
        return ` "${bin}" `;
      }
    } catch {}
    return full;
  });
  return out;
}

function resolveHttp(raw, baseUrl) {
  try {
    const clean = String(raw || '').trim().replace(/^['"`]+|['"`]+$/g, '');
    if (!clean || /^(?:blob|data|javascript|about|chrome):/i.test(clean)) return '';
    const href = new URL(clean, baseUrl || undefined).href;
    return /^https?:\/\//i.test(href) ? href : '';
  } catch {
    return '';
  }
}

function classifyUrlByHints(url, contextHint = '') {
  let parsed;
  try { parsed = new URL(url); } catch { return ''; }
  const pathname = parsed.pathname.toLowerCase();
  const full = `${pathname}${parsed.search}`.toLowerCase();
  if (/\.(?:jpe?g|png|gif|webp|avif|svg|ico|css|woff2?|ttf|otf|pdf)(?:[?#]|$)/i.test(pathname)) return '';
  if (/(?:sprite|thumb|poster|preview_thumb|_thumbs\/|storyboard)/.test(full)) return '';
  if (/\.m3u8(?=$|\?)/i.test(pathname) || /\/playlist\.m3u8/i.test(full)) return 'hls';
  if (/\.mpd(?=$|\?)/i.test(pathname) || /manifest\.mpd/i.test(full)) return 'dash';
  if (/\.(?:vtt|srt|ttml|dfxp|ass|ssa)(?=$|\?)/i.test(pathname)) return 'subtitle';
  if (/\.(?:m4a|mp3|aac|ogg|oga|opus|wav|flac)(?=$|\?)/i.test(pathname)) return 'audio';
  if (/\.(?:mp4|webm|mov|m4v|flv)(?=$|\?)/i.test(pathname)) return 'direct';
  const hint = contextHint.toLowerCase();
  if (/application\/(?:vnd\.apple\.|x-)mpegurl|\bhls\b|m3u8/.test(hint)) return 'hls';
  if (/application\/dash\+xml|\bdash\b|mpd/.test(hint)) return 'dash';
  if (/subtitle|captions|\bvtt\b|\bsrt\b/.test(hint)) return 'subtitle';
  if (/video\/(?:mp4|webm)|mp4_url/.test(hint)) return 'direct';
  if (/(?:^|[\s"'=:])(?:video_?url|stream_?url|file|data-video)\b/i.test(hint)
      && !/\.(?:js|css|html?|php|asp|json|xml|txt)(?:[?#]|$)/i.test(pathname)
      && !/(?:doubleclick|googlesyndication|analytics|tracking|pixel|beacon)/i.test(url)) {
    return 'direct';
  }
  return '';
}

/**
 * Extract stream, subtitle, and nested embed candidates from arbitrary page or
 * iframe HTML/script text. Pure, bounded, CSP-safe.
 */
export function extractCandidatesFromText(rawText, baseUrl = '') {
  const truncated = String(rawText || '').slice(0, MAX_HTML_BYTES);
  const packed = unpackPackedScripts(truncated);
  const sources = [truncated, ...packed].map(decodeEscapedUrls);
  const seen = new Set();
  const candidates = [];
  const embeds = new Set();
  const addCandidate = (rawUrl, hint = '', origin = 'embed', extra = {}) => {
    if (candidates.length >= MAX_CANDIDATES) return;
    const url = resolveHttp(rawUrl, baseUrl);
    if (!url) return;
    const kind = extra.kind || classifyUrlByHints(url, hint);
    if (!kind) return;
    const key = `${kind}:${url}`;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push({
      url, kind, origin, referer: baseUrl || '',
      ...(extra.lang ? {lang: extra.lang} : {}),
      ...(extra.ext ? {ext: extra.ext} : {})
    });
  };

  for (const corpus of sources) {
    // 1. Direct media URLs with recognizable stream/media/subtitle extensions.
    const urlRe = /(?:https?:)?\/\/[^\s"'<>`\\]+\.(?:m3u8|mpd|flv|m4a|mp3|aac|ogg|oga|opus|wav|flac|vtt|srt|ttml|dfxp|ass|ssa|mp4|webm|mov)(?:[?#][^\s"'<>`\\]*)?/gi;
    let m;
    while ((m = urlRe.exec(corpus)) !== null) {
      addCandidate(m[0].replace(/[),.;]+$/, ''), '', 'embed');
    }

    // 2. Player config keys & data-* attributes carrying extensionless CDN URLs
    const kvRe = /["']?(?:file|hls(?:ManifestUrl|_url)?|ondemandHls|dash(?:ManifestUrl|_url)?|stream(?:Url)?|video(?:Url|_url)|m3u8_url|url(?:1080|720|480|360|240)|src|data-(?:lazy-src|hls|mp4|vtt|video))["']?\s*[:=]\s*(['"])((?:https?:)?\/\/[^'"`\s<>\\]{8,900})\1([^}]{0,120})/gi;
    while ((m = kvRe.exec(corpus)) !== null) {
      addCandidate(m[2], `${m[0]} ${m[3] || ''}`, 'embed');
    }

    // 3. Streamtape get_video split token concatenation:
    //    document.getElementById('...').innerHTML = '//streamtape.com/get_video?...' + ('xcd...').substring(N)
    const tapeRe = /(['"])(\/\/streamtape\.[a-z.]+\/get_video\?[^'"]+)\1\s*\+\s*\(?\s*(['"])([a-z0-9_=&-]+)\3\s*\)?\.substring\((\d+)\)/gi;
    while ((m = tapeRe.exec(corpus)) !== null) {
      const combined = `https:${m[2]}${m[4].slice(Number(m[5]) || 0)}&stream=1`;
      addCandidate(combined, 'video/mp4', 'embed', {kind: 'direct', ext: 'mp4'});
    }

    // 4. Nested embed iframes inside HTML pages (if not ad pixels).
    const iframeRe = /<iframe[^>]+(?:src|data-src)\s*=\s*(['"])((?:https?:)?\/\/[^'"]+)\1/gi;
    while ((m = iframeRe.exec(corpus)) !== null) {
      if (embeds.size >= 6) break;
      const href = resolveHttp(m[2], baseUrl);
      if (href && !/(?:doubleclick|googlesyndication|adservice|popads|exoclick|juicyads|trafficjunky)/i.test(href)) {
        embeds.add(href);
      }
    }
  }

  // Prefer subtitles first, then HLS/DASH manifests, then audio/direct.
  const order = {subtitle: 0, hls: 1, dash: 2, audio: 3, direct: 4};
  candidates.sort((a, b) => (order[a.kind] ?? 9) - (order[b.kind] ?? 9));
  return {candidates, embeds: [...embeds]};
}

export function extractImdbIdFromText(text) {
  const m = /(?:imdb\.com\/title\/|"imdb(?:_id|Id)"\s*:\s*"|data-imdb\s*=\s*["'])(tt\d{6,9})/i.exec(String(text || '').slice(0, 512 * 1024));
  return m ? m[1].toLowerCase() : '';
}

export function extractTmdbIdFromText(text) {
  const m = /(?:themoviedb\.org\/(?:movie|tv)\/|"(?:tmdb(?:_id|Id)|tmdb)"\s*:\s*"?|data-tmdb\s*=\s*["'])(\d{2,9})/i.exec(String(text || '').slice(0, 512 * 1024));
  return m ? m[1] : '';
}

async function readLimitedText(res, maxBytes = MAX_HTML_BYTES) {
  if (res.body?.getReader) {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (total < maxBytes) {
        const {done, value} = await reader.read();
        if (done) break;
        if (value?.length) {
          const take = Math.min(value.length, maxBytes - total);
          chunks.push(take === value.length ? value : value.subarray(0, take));
          total += take;
        }
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
    const combined = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) { combined.set(c, off); off += c.length; }
    return new TextDecoder().decode(combined);
  }
  return String(await res.text()).slice(0, maxBytes);
}

/**
 * Fetch an embed or page HTML with a scoped DNR Referer lease and extract media
 * candidates, following up to 1 nested embed frame when empty.
 */
export async function resolveEmbedSources(embedUrls = [], {
  fetchImpl = globalThis.fetch,
  referer = '',
  signal = null
} = {}) {
  if (typeof fetchImpl !== 'function') return {candidates: [], imdbId: '', tmdbId: ''};
  const queue = (Array.isArray(embedUrls) ? embedUrls : [embedUrls])
    .filter((u) => /^https?:\/\//i.test(String(u || '')))
    .slice(0, 6);
  const visited = new Set();
  const out = [];
  const seenKey = new Set();
  let imdbId = '';
  let tmdbId = '';

  const scanOne = async (targetUrl, depth) => {
    if (!targetUrl || visited.has(targetUrl) || visited.size >= 8) return;
    visited.add(targetUrl);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 7500);
    const onOuterAbort = () => controller.abort();
    signal?.addEventListener('abort', onOuterAbort, {once: true});
    try {
      const res = await fetchImpl(targetUrl, {
        credentials: 'include',
        signal: controller.signal,
        headers: referer ? {Accept: 'text/html,application/xhtml+xml,*/*;q=0.8'} : undefined
      });
      if (!res?.ok) return;
      const ctype = String(res.headers?.get?.('content-type') || '').toLowerCase();
      if (ctype && !/html|json|text|javascript|ecmascript|mpegurl|dash\+xml/.test(ctype)) return;
      const html = await readLimitedText(res, MAX_HTML_BYTES);
      if (!imdbId) imdbId = extractImdbIdFromText(html);
      if (!tmdbId) tmdbId = extractTmdbIdFromText(html);
      const parsed = extractCandidatesFromText(html, res.url || targetUrl);
      for (const c of parsed.candidates) {
        const key = `${c.kind}:${c.url}`;
        if (seenKey.has(key)) continue;
        seenKey.add(key);
        out.push({...c, referer: res.url || targetUrl});
      }
      if (depth < 1 && !parsed.candidates.length && parsed.embeds.length) {
        for (const nested of parsed.embeds.slice(0, 2)) {
          await scanOne(nested, depth + 1);
        }
      }
    } catch { /* single embed failure never aborts siblings */ } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onOuterAbort);
    }
  };

  let cursor = 0;
  const workers = Array.from({length: Math.min(3, queue.length)}, async () => {
    while (cursor < queue.length && !signal?.aborted) {
      const targetUrl = queue[cursor++];
      await scanOne(targetUrl, 0);
    }
  });
  await Promise.all(workers);
  return {candidates: out, imdbId, tmdbId};
}

/**
 * Optional free zero-key external subtitle lookup (Wyzie public search API)
 * ONLY when an explicit IMDb ID (tt...) is confirmed on the media page.
 */
export async function lookupWyzieSubtitles(idOrMeta, {
  targetLanguage = 'en',
  fetchImpl = globalThis.fetch,
  signal = null
} = {}) {
  const raw = typeof idOrMeta === 'object' && idOrMeta !== null
    ? (idOrMeta.imdbId || (idOrMeta.tmdbId ? `tmdb:${idOrMeta.tmdbId}` : ''))
    : String(idOrMeta || '');
  const imdb = /^tt\d{6,9}$/i.test(raw) ? raw.toLowerCase() : '';
  const tmdb = /^tmdb:(\d{2,9})$/i.exec(raw)?.[1] || (/^\d{2,9}$/.test(raw) ? raw : '');
  const queryId = imdb || tmdb;
  if (!queryId || typeof fetchImpl !== 'function') return [];
  const apiUrl = `https://sub.wyzie.ru/search?id=${encodeURIComponent(queryId)}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5500);
  const onOuterAbort = () => controller.abort();
  signal?.addEventListener('abort', onOuterAbort, {once: true});
  try {
    const res = await fetchImpl(apiUrl, {signal: controller.signal});
    if (!res?.ok) return [];
    const list = await res.json();
    if (!Array.isArray(list)) return [];
    const targetPrefix = String(targetLanguage || 'en').split('-')[0].toLowerCase();
    return list
      .filter((item) => item && /^https?:\/\//i.test(String(item.url || '')))
      .sort((a, b) => {
        const aHi = a.isHearingImpaired ? 1 : 0;
        const bHi = b.isHearingImpaired ? 1 : 0;
        if (aHi !== bHi) return aHi - bHi;
        const aLang = String(a.language || '').toLowerCase();
        const bLang = String(b.language || '').toLowerCase();
        const aHit = aLang.startsWith(targetPrefix) ? 0 : aLang.startsWith('en') ? 1 : 2;
        const bHit = bLang.startsWith(targetPrefix) ? 0 : bLang.startsWith('en') ? 1 : 2;
        return aHit - bHit;
      })
      .slice(0, 4)
      .map((item) => ({
        url: item.url,
        kind: 'subtitle',
        ext: String(item.format || 'srt').toLowerCase(),
        lang: String(item.language || '').slice(0, 8),
        origin: 'external-db'
      }));
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onOuterAbort);
  }
}
