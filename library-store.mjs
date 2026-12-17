/**
 * library-store.mjs — Unified Saved / Imported Caption Library store backed by
 * LingoExact.ExactCache (1,000-track capacity, pinned/imported eviction immunity,
 * dedupe content hashing, and background playback messaging).
 */

import {computeTrackHash, serializeTrackToSRT, serializeTrackToVTT, sha256Hex} from './subtitle-import.mjs';

export const LIBRARY_MAX_TRACKS = 1000;
export const LIBRARY_WARN_THRESHOLD = 900;

export function getTrackKind(meta) {
  if (!meta) return 'cached';
  if (meta.kind === 'imported' || meta.model === 'imported' || meta.pinned) return 'imported';
  if (meta.kind === 'ai' || meta.model === 'exact' || meta.model === 'live-partial') return 'ai';
  return 'cached';
}

export function sanitizeTrackTitle(meta) {
  const raw = String(meta?.title || meta?.fingerprint?.title || '').trim();
  if (raw) return raw;
  const url = String(meta?.url || meta?.fingerprint?.normalizedUrl || '').trim();
  if (url) {
    try {
      const u = new URL(url);
      return `${u.hostname}${u.pathname === '/' ? '' : u.pathname}`.slice(0, 72);
    } catch {}
  }
  return String(meta?.fingerprint?.id || meta?.key || 'Untitled captions');
}

export function createLibraryStore({engine = globalThis.LingoExact, cache = null} = {}) {
  const exact = engine;
  const resolvedCache = cache || (exact ? new exact.ExactCache() : null);

  async function ensureCache() {
    if (!resolvedCache) throw new Error('library_cache_unavailable');
    return resolvedCache;
  }

  async function stats() {
    const c = await ensureCache();
    if (typeof c.stats === 'function') return c.stats();
    const list = await c.list();
    return {
      files: list.length,
      importedFiles: list.filter((m) => getTrackKind(m) === 'imported').length,
      aiFiles: list.filter((m) => getTrackKind(m) === 'ai').length,
      cachedFiles: list.filter((m) => getTrackKind(m) === 'cached').length,
      maxFiles: LIBRARY_MAX_TRACKS,
      bytes: list.reduce((s, m) => s + (m.bytes || 0), 0),
      maxBytes: 150 * 1024 * 1024,
      nearCapacity: list.length >= LIBRARY_WARN_THRESHOLD,
      atCapacity: list.length >= LIBRARY_MAX_TRACKS
    };
  }

  async function listTracks({query = '', filter = 'all', sort = 'recent'} = {}) {
    const c = await ensureCache();
    const all = await c.list();
    const st = typeof c.stats === 'function' ? await c.stats() : await stats();
    const q = String(query || '').trim().toLowerCase();

    let items = all.map((m) => ({
      ...m,
      displayTitle: sanitizeTrackTitle(m),
      displayKind: getTrackKind(m)
    }));

    if (filter && filter !== 'all') {
      items = items.filter((item) => item.displayKind === filter);
    }
    if (q) {
      items = items.filter((item) => {
        const hay = [
          item.displayTitle,
          item.url || item.fingerprint?.normalizedUrl || '',
          item.fingerprint?.site || '',
          item.sourceLanguage || '',
          item.targetLanguage || '',
          item.displayKind,
          item.format || ''
        ].join(' ').toLowerCase();
        return hay.includes(q);
      });
    }

    if (sort === 'title') {
      items.sort((a, b) => a.displayTitle.localeCompare(b.displayTitle) || (b.lastAccess || 0) - (a.lastAccess || 0));
    } else {
      items.sort((a, b) => (b.updatedAt || b.lastAccess || 0) - (a.updatedAt || a.lastAccess || 0));
    }

    return {items, totalCount: all.length, stats: st};
  }

  async function getTrack(key) {
    const c = await ensureCache();
    let hit = await c.get(key);
    if (!hit && typeof c.getPartial === 'function') {
      hit = await c.getPartial(key);
    }
    return hit;
  }

  async function findDuplicate(contentHash) {
    const c = await ensureCache();
    if (!contentHash) return null;
    if (typeof c.findByContentHash === 'function') return c.findByContentHash(contentHash);
    const list = await c.list();
    return list.find((m) => m.contentHash === contentHash) || null;
  }

  async function saveImportedTrack({
    title = '',
    url = '',
    duration = 0,
    sourceLanguage = 'auto',
    targetLanguage = 'en',
    role = 'translated',
    format = 'srt',
    cues = [],
    contentHash = '',
    attachToVideo = true,
    replaceKey = '',
    key: explicitKey = '',
    pinned = true,
    kind = 'imported',
    model = 'imported',
    createdAt = 0
  } = {}) {
    const c = await ensureCache();
    if (!exact) throw new Error('exact_engine_missing');
    const st = await stats();

    const hash = contentHash || await computeTrackHash({cues, role, sourceLanguage, targetLanguage});
    const normalizedTitle = String(title || 'Imported subtitles').trim() || 'Imported subtitles';
    const cueDur = cues.length ? Math.max(0, Number(cues[cues.length - 1].end) || 0) : 0;
    const dur = Math.max(0, Math.round(Number(duration) || cueDur));

    const fp = attachToVideo && url
      ? exact.fingerprint({url, title: normalizedTitle, duration: dur})
      : {
        id: `local:${(await sha256Hex(`${normalizedTitle}|${hash}`)).slice(0, 12)}`,
        site: 'local',
        normalizedUrl: '',
        title: normalizedTitle,
        duration: dur
      };

    if (!replaceKey && st.files >= LIBRARY_MAX_TRACKS) {
      const evictable = (await c.list()).some((m) => !(m.pinned || m.kind === 'imported'));
      if (!evictable) {
        const err = new Error('library_capacity_reached');
        err.code = 'library_capacity_reached';
        throw err;
      }
    }

    const langKey = role === 'original' ? `${sourceLanguage}>orig` : `${sourceLanguage}>${targetLanguage || 'en'}`;
    let key = replaceKey || explicitKey;
    if (!key) {
      const uniqueSalt = (await sha256Hex(`${Date.now()}:${Math.random()}:${hash}`)).slice(0, 8);
      key = `imp|${fp.id}|${langKey}|${hash.slice(0, 8)}|${uniqueSalt}`;
    }

    const store = new exact.CueStore(cues);
    const meta = await c.put(key, {
      fingerprint: fp,
      sourceLanguage: sourceLanguage || 'auto',
      targetLanguage: role === 'original' ? '' : (targetLanguage || 'en'),
      model,
      kind,
      pinned: Boolean(pinned),
      role,
      format,
      title: normalizedTitle,
      url: attachToVideo ? (fp.normalizedUrl || '') : '',
      duration: dur,
      contentHash: hash,
      createdAt: createdAt || 0,
      cues: store,
      complete: true
    });
    return {key, meta, cues: store};
  }

  async function deleteTrack(key) {
    const c = await ensureCache();
    await c.delete(key);
  }

  async function deleteTracks(keys = []) {
    const c = await ensureCache();
    if (typeof c.deleteMany === 'function') {
      return c.deleteMany(keys);
    }
    let removed = 0;
    for (const k of keys) {
      await c.delete(k);
      removed += 1;
    }
    return removed;
  }

  async function exportTrackSRT(key) {
    const hit = await getTrack(key);
    if (!hit?.cues?.cues?.length) throw new Error('track_not_found');
    const meta = hit.meta || {};
    const title = sanitizeTrackTitle(meta);
    const lang = meta.role === 'original' ? (meta.sourceLanguage || 'orig') : (meta.targetLanguage || 'en');
    const filename = exact?.srtFilename
      ? exact.srtFilename(title, lang)
      : `${title.replace(/[^\w.-]+/g, '_').slice(0, 50)}.${lang}.srt`;
    const text = serializeTrackToSRT(hit.cues.cues, {role: meta.role || ''});
    return {filename, text, mime: 'application/x-subrip', meta};
  }

  async function exportTrackVTT(key) {
    const hit = await getTrack(key);
    if (!hit?.cues?.cues?.length) throw new Error('track_not_found');
    const meta = hit.meta || {};
    const title = sanitizeTrackTitle(meta);
    const lang = meta.role === 'original' ? (meta.sourceLanguage || 'orig') : (meta.targetLanguage || 'en');
    const base = exact?.srtFilename
      ? exact.srtFilename(title, lang).replace(/\.srt$/i, '')
      : `${title.replace(/[^\w.-]+/g, '_').slice(0, 50)}.${lang}`;
    const text = serializeTrackToVTT(hit.cues.cues, {role: meta.role || ''});
    return {filename: `${base}.vtt`, text, mime: 'text/vtt', meta};
  }

  return {
    cache: resolvedCache,
    stats,
    listTracks,
    getTrack,
    findDuplicate,
    saveImportedTrack,
    deleteTrack,
    deleteTracks,
    exportTrackSRT,
    exportTrackVTT
  };
}

export async function probeActiveTabForLibrary() {
  if (!chrome.runtime?.sendMessage) return null;
  const res = await chrome.runtime.sendMessage({type: 'library-probe-tab'}).catch(() => null);
  return res?.ok ? res : null;
}

export async function playLibraryTrack(key, {tabId = null, frameUrl = '', videoIndex = null} = {}) {
  if (!chrome.runtime?.sendMessage) throw new Error('runtime_unavailable');
  const res = await chrome.runtime.sendMessage({
    type: 'library-play-track',
    key,
    tabId,
    frameUrl,
    videoIndex
  }).catch((err) => ({ok: false, error: err?.message || 'library_play_failed'}));
  if (!res?.ok) throw new Error(res?.error || 'library_play_failed');
  return res;
}

export async function stopLibraryPlayback(tabId = null) {
  if (!chrome.runtime?.sendMessage) return {ok: false};
  return chrome.runtime.sendMessage({type: 'library-stop-track', tabId}).catch(() => ({ok: false}));
}

export async function fetchLibraryPlaybackState(tabId = null) {
  if (!chrome.runtime?.sendMessage) return null;
  const res = await chrome.runtime.sendMessage({type: 'library-playback-state', tabId}).catch(() => null);
  return res?.ok ? res : null;
}
