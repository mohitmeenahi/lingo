/**
 * zip-codec.mjs — Pure-JS / Web-API MV3-CSP-safe ZIP reader & writer with
 * CRC32, deflate-raw streaming (with STORE fallback), zip-bomb / path-traversal
 * guards, manifest schema v1 validation, and SHA-256 checksum verification.
 */

import {parseSubtitleFile, serializeTrackToSRT, serializeTrackToVTT, sha256Hex} from './subtitle-import.mjs';
import {getTrackKind, sanitizeTrackTitle} from './library-store.mjs';

export const BACKUP_SCHEMA_VERSION = 1;
export const DEFAULT_ZIP_LIMITS = Object.freeze({
  maxArchiveBytes: 128 * 1024 * 1024, // 128 MiB zip input limit
  maxEntries: 4096,
  maxEntryUncompressedBytes: 20 * 1024 * 1024, // 20 MiB per file
  maxTotalUncompressedBytes: 256 * 1024 * 1024, // 256 MiB total extracted
  maxCompressionRatio: 100
});

// Precomputed CRC32 lookup table (IEEE 802.3)
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

async function deflateRawIfBeneficial(bytes) {
  if (bytes.byteLength < 64 || typeof CompressionStream !== 'function') {
    return {method: 0, payload: bytes};
  }
  try {
    const cs = new CompressionStream('deflate-raw');
    const writer = cs.writable.getWriter();
    const writePromise = writer.write(bytes).then(() => writer.close());
    const reader = cs.readable.getReader();
    const chunks = [];
    let total = 0;
    while (true) {
      const {done, value} = await reader.read();
      if (done) break;
      if (value?.byteLength) {
        chunks.push(value);
        total += value.byteLength;
      }
    }
    await writePromise;
    if (total >= bytes.byteLength) return {method: 0, payload: bytes};
    const out = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) {
      out.set(c, off);
      off += c.byteLength;
    }
    return {method: 8, payload: out};
  } catch {
    return {method: 0, payload: bytes};
  }
}

async function inflateRawBounded(bytes, maxOutBytes, signal) {
  if (typeof DecompressionStream !== 'function') {
    throw new Error('zip_deflate_unsupported');
  }
  const ds = new DecompressionStream('deflate-raw');
  const writer = ds.writable.getWriter();
  const writePromise = writer.write(bytes).then(() => writer.close()).catch(() => {});
  const reader = ds.readable.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      if (signal?.aborted) throw new Error('backup_aborted');
      const {done, value} = await reader.read();
      if (done) break;
      if (value?.byteLength) {
        total += value.byteLength;
        if (total > maxOutBytes) {
          throw new Error('zip_bomb_entry_exceeded');
        }
        chunks.push(value);
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
    await writePromise;
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

function dosDateTime(date = new Date()) {
  const year = Math.max(1980, date.getFullYear()) - 1980;
  const dosDate = ((year & 0x7f) << 9) | (((date.getMonth() + 1) & 0xf) << 5) | (date.getDate() & 0x1f);
  const dosTime = ((date.getHours() & 0x1f) << 11) | ((date.getMinutes() & 0x3f) << 5) | ((date.getSeconds() >> 1) & 0x1f);
  return {dosDate, dosTime};
}

export async function createZipArchive(files = [], {onProgress, signal} = {}) {
  const encoder = new TextEncoder();
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  const {dosDate, dosTime} = dosDateTime();

  for (let i = 0; i < files.length; i += 1) {
    if (signal?.aborted) throw new Error('backup_aborted');
    const file = files[i];
    const nameBytes = encoder.encode(String(file.path).replace(/^\/+/, ''));
    const raw = file.bytes instanceof Uint8Array
      ? file.bytes
      : encoder.encode(String(file.text ?? ''));
    const crc = crc32(raw);
    const {method, payload} = await deflateRawIfBeneficial(raw);

    const lfh = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(lfh.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true); // UTF-8 filename flag
    lv.setUint16(8, method, true);
    lv.setUint16(10, dosTime, true);
    lv.setUint16(12, dosDate, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, payload.byteLength, true);
    lv.setUint32(22, raw.byteLength, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    lfh.set(nameBytes, 30);

    localParts.push(lfh, payload);

    const cdh = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(cdh.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, method, true);
    cv.setUint16(12, dosTime, true);
    cv.setUint16(14, dosDate, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, payload.byteLength, true);
    cv.setUint32(24, raw.byteLength, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, offset, true);
    cdh.set(nameBytes, 46);
    centralParts.push(cdh);

    offset += lfh.byteLength + payload.byteLength;
    if ((i + 1) % 25 === 0) {
      onProgress?.({phase: 'zip', done: i + 1, total: files.length});
      await new Promise((r) => setTimeout(r, 0));
    }
  }

  let cdSize = 0;
  for (const p of centralParts) cdSize += p.byteLength;
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  const totalBytes = offset + cdSize + eocd.byteLength;
  const out = new Uint8Array(totalBytes);
  let pos = 0;
  for (const p of localParts) { out.set(p, pos); pos += p.byteLength; }
  for (const p of centralParts) { out.set(p, pos); pos += p.byteLength; }
  out.set(eocd, pos);
  return out;
}

export function isUnsafeZipPath(path) {
  const raw = String(path || '');
  if (!raw || raw.includes('\0')) return true;
  if (raw.startsWith('/') || raw.startsWith('\\') || /^[a-zA-Z]:/.test(raw)) return true;
  const segments = raw.split(/[\\/]+/);
  return segments.some((seg) => seg === '..' || seg === '.');
}

export async function readZipArchive(rawBytes, {limits = DEFAULT_ZIP_LIMITS, signal, onProgress} = {}) {
  const bytes = rawBytes instanceof Uint8Array ? rawBytes : new Uint8Array(rawBytes);
  const cfg = {...DEFAULT_ZIP_LIMITS, ...limits};
  if (bytes.byteLength < 22) throw new Error('zip_invalid_archive');
  if (bytes.byteLength > cfg.maxArchiveBytes) throw new Error('zip_too_large');

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // Find End of Central Directory scanning from tail (max 64 KiB comment)
  const searchMin = Math.max(0, bytes.byteLength - 22 - 65535);
  let eocdOffset = -1;
  for (let i = bytes.byteLength - 22; i >= searchMin; i -= 1) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) throw new Error('zip_missing_eocd');

  const entryCount = view.getUint16(eocdOffset + 10, true);
  const cdSize = view.getUint32(eocdOffset + 12, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);
  if (entryCount > cfg.maxEntries) throw new Error('zip_too_many_entries');
  if (cdOffset + cdSize > eocdOffset) throw new Error('zip_corrupt_central_directory');

  const decoder = new TextDecoder('utf-8', {fatal: true});
  const entries = new Map();
  let ptr = cdOffset;
  let totalUncompressed = 0;

  for (let i = 0; i < entryCount; i += 1) {
    if (signal?.aborted) throw new Error('backup_aborted');
    if (ptr + 46 > eocdOffset || view.getUint32(ptr, true) !== 0x02014b50) {
      throw new Error('zip_corrupt_entry_header');
    }
    const method = view.getUint16(ptr + 10, true);
    const expectedCrc = view.getUint32(ptr + 16, true);
    const compSize = view.getUint32(ptr + 20, true);
    const uncompSize = view.getUint32(ptr + 24, true);
    const nameLen = view.getUint16(ptr + 28, true);
    const extraLen = view.getUint16(ptr + 30, true);
    const commentLen = view.getUint16(ptr + 32, true);
    const lfhOffset = view.getUint32(ptr + 42, true);

    const nameBytes = bytes.subarray(ptr + 46, ptr + 46 + nameLen);
    const name = decoder.decode(nameBytes);
    ptr += 46 + nameLen + extraLen + commentLen;

    if (isUnsafeZipPath(name)) {
      throw new Error(`zip_unsafe_path:${name}`);
    }
    if (name.endsWith('/')) continue;

    if (uncompSize > cfg.maxEntryUncompressedBytes) {
      throw new Error('zip_bomb_entry_exceeded');
    }
    if (uncompSize > 1024 * 1024 && compSize > 0 && (uncompSize / compSize) > cfg.maxCompressionRatio) {
      throw new Error('zip_bomb_ratio_exceeded');
    }
    if (lfhOffset + 30 > cdOffset || view.getUint32(lfhOffset, true) !== 0x04034b50) {
      throw new Error('zip_corrupt_local_header');
    }
    const lfhNameLen = view.getUint16(lfhOffset + 26, true);
    const lfhExtraLen = view.getUint16(lfhOffset + 28, true);
    const dataStart = lfhOffset + 30 + lfhNameLen + lfhExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > cdOffset) throw new Error('zip_entry_out_of_bounds');

    const compBytes = bytes.subarray(dataStart, dataEnd);
    let raw;
    if (method === 0) {
      if (compBytes.byteLength > cfg.maxEntryUncompressedBytes) throw new Error('zip_bomb_entry_exceeded');
      raw = compBytes.slice();
    } else if (method === 8) {
      const budget = Math.min(cfg.maxEntryUncompressedBytes, cfg.maxTotalUncompressedBytes - totalUncompressed);
      raw = await inflateRawBounded(compBytes, budget, signal);
    } else {
      throw new Error(`zip_unsupported_method:${method}`);
    }

    totalUncompressed += raw.byteLength;
    if (totalUncompressed > cfg.maxTotalUncompressedBytes) {
      throw new Error('zip_bomb_total_exceeded');
    }
    if (crc32(raw) !== expectedCrc) {
      throw new Error(`zip_crc_mismatch:${name}`);
    }
    entries.set(name, raw);

    if ((i + 1) % 30 === 0) {
      onProgress?.({phase: 'unzip', done: i + 1, total: entryCount});
      await new Promise((r) => setTimeout(r, 0));
    }
  }
  return entries;
}

function safeSlug(value, fallback = 'track') {
  const s = String(value || '')
    .toLowerCase()
    .replace(/[^\w.-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 44);
  return s || fallback;
}

export async function exportLibraryToZipBytes(store, {
  keys = null,
  omitVideoUrls = false,
  signal,
  onProgress
} = {}) {
  const {items} = await store.listTracks({filter: 'all', sort: 'recent'});
  const chosen = Array.isArray(keys) && keys.length
    ? items.filter((item) => keys.includes(item.key))
    : items;

  const files = [];
  const manifestTracks = [];

  for (let i = 0; i < chosen.length; i += 1) {
    if (signal?.aborted) throw new Error('backup_aborted');
    const item = chosen[i];
    const hit = await store.getTrack(item.key);
    const meta = hit?.meta || item;
    const cues = hit?.cues?.cues || [];
    if (!cues.length) continue;

    const idSlug = `${String(i + 1).padStart(4, '0')}-${safeSlug(sanitizeTrackTitle(meta), 'subtitle')}`;
    const srtPath = `tracks/${idSlug}.srt`;
    const vttPath = `tracks/${idSlug}.vtt`;
    const srtText = serializeTrackToSRT(cues, {role: meta.role || ''});
    const vttText = serializeTrackToVTT(cues, {role: meta.role || ''});
    const [srtSha256, vttSha256] = await Promise.all([sha256Hex(srtText), sha256Hex(vttText)]);

    files.push({path: srtPath, text: srtText});
    files.push({path: vttPath, text: vttText});

    manifestTracks.push({
      key: item.key,
      title: sanitizeTrackTitle(meta),
      kind: getTrackKind(meta),
      pinned: Boolean(meta.pinned || getTrackKind(meta) === 'imported'),
      role: meta.role || 'translated',
      format: meta.format || 'srt',
      sourceLanguage: meta.sourceLanguage || 'auto',
      targetLanguage: meta.targetLanguage ?? '',
      duration: Number(meta.duration || meta.fingerprint?.duration || cues[cues.length - 1]?.end || 0),
      cueCount: cues.length,
      createdAt: Number(meta.createdAt || 0),
      updatedAt: Number(meta.updatedAt || meta.lastAccess || 0),
      contentHash: meta.contentHash || '',
      fingerprint: omitVideoUrls
        ? {
          id: `omitted:${idSlug}`,
          site: 'private',
          normalizedUrl: '',
          title: sanitizeTrackTitle(meta),
          duration: Number(meta.duration || 0)
        }
        : {
          id: meta.fingerprint?.id || '',
          site: meta.fingerprint?.site || '',
          normalizedUrl: meta.url || meta.fingerprint?.normalizedUrl || '',
          title: sanitizeTrackTitle(meta),
          duration: Number(meta.duration || meta.fingerprint?.duration || 0)
        },
      ...(omitVideoUrls ? {} : {url: meta.url || meta.fingerprint?.normalizedUrl || ''}),
      srtPath,
      srtSha256,
      vttPath,
      vttSha256
    });

    if ((i + 1) % 20 === 0) {
      onProgress?.({phase: 'export', done: i + 1, total: chosen.length});
      await new Promise((r) => setTimeout(r, 0));
    }
  }

  const manifest = {
    schemaVersion: BACKUP_SCHEMA_VERSION,
    app: 'Lingo',
    exportedAt: new Date().toISOString(),
    omitVideoUrls: Boolean(omitVideoUrls),
    trackCount: manifestTracks.length,
    tracks: manifestTracks
  };
  files.unshift({path: 'manifest.json', text: JSON.stringify(manifest, null, 2)});

  const zipBytes = await createZipArchive(files, {onProgress, signal});
  return {
    zipBytes,
    manifest,
    trackCount: manifestTracks.length,
    filename: `captionflow-captions-backup-${new Date().toISOString().slice(0, 10)}.zip`
  };
}

export async function inspectZipBackup(store, zipBytes, {limits = DEFAULT_ZIP_LIMITS, signal, onProgress} = {}) {
  const entries = await readZipArchive(zipBytes, {limits, signal, onProgress});
  const decoder = new TextDecoder('utf-8', {fatal: true});

  const existing = (await store.listTracks({filter: 'all'})).items;
  const byKey = new Map(existing.map((m) => [m.key, m]));
  const byHash = new Map(existing.filter((m) => m.contentHash).map((m) => [m.contentHash, m]));

  const manifestBytes = entries.get('manifest.json');
  const parsedTracks = [];
  const warnings = [];
  let manifestInfo = null;

  if (manifestBytes) {
    let manifest;
    try {
      manifest = JSON.parse(decoder.decode(manifestBytes));
    } catch {
      throw new Error('backup_manifest_invalid_json');
    }
    if (!manifest || Number(manifest.schemaVersion) !== BACKUP_SCHEMA_VERSION || !Array.isArray(manifest.tracks)) {
      throw new Error('backup_manifest_unsupported_schema');
    }
    manifestInfo = {
      schemaVersion: manifest.schemaVersion,
      exportedAt: manifest.exportedAt || '',
      omitVideoUrls: Boolean(manifest.omitVideoUrls),
      trackCount: manifest.tracks.length
    };

    for (let i = 0; i < manifest.tracks.length; i += 1) {
      if (signal?.aborted) throw new Error('backup_aborted');
      const rec = manifest.tracks[i];
      if (!rec || typeof rec !== 'object') continue;
      const srtPath = String(rec.srtPath || '');
      const vttPath = String(rec.vttPath || '');
      const rawSrt = srtPath ? entries.get(srtPath) : null;
      const rawVtt = vttPath ? entries.get(vttPath) : null;
      const chosenBytes = rawSrt || rawVtt;
      if (!chosenBytes) {
        warnings.push(`Missing subtitle payload for "${String(rec.title || rec.key || srtPath)}".`);
        continue;
      }
      const chosenText = decoder.decode(chosenBytes);
      const actualHash = await sha256Hex(chosenText);
      const expectedHash = rawSrt ? rec.srtSha256 : rec.vttSha256;
      if (expectedHash && actualHash !== expectedHash) {
        throw new Error(`backup_checksum_mismatch:${rawSrt ? srtPath : vttPath}`);
      }
      const parsed = await parseSubtitleFile(chosenBytes, {
        filename: rawSrt ? srtPath : vttPath,
        role: rec.role === 'original' ? 'original' : 'translated'
      });
      const existingMatch = (rec.key && byKey.get(rec.key))
        || (rec.contentHash && byHash.get(rec.contentHash))
        || byHash.get(parsed.contentHash)
        || null;

      parsedTracks.push({
        manifestMeta: rec,
        title: String(rec.title || 'Imported subtitles'),
        kind: rec.kind || 'imported',
        pinned: rec.pinned !== false,
        role: rec.role === 'original' ? 'original' : 'translated',
        format: rec.format || parsed.format,
        sourceLanguage: rec.sourceLanguage || 'auto',
        targetLanguage: rec.targetLanguage ?? 'en',
        url: manifest.omitVideoUrls ? '' : (rec.url || rec.fingerprint?.normalizedUrl || ''),
        duration: Number(rec.duration || parsed.durationSec || 0),
        createdAt: Number(rec.createdAt || 0),
        cues: parsed.cues,
        contentHash: rec.contentHash || parsed.contentHash,
        conflictWith: existingMatch ? {key: existingMatch.key, title: existingMatch.displayTitle} : null
      });
      if ((i + 1) % 30 === 0) {
        onProgress?.({phase: 'verify', done: i + 1, total: manifest.tracks.length});
        await new Promise((r) => setTimeout(r, 0));
      }
    }
  } else {
    warnings.push('No manifest.json found; inspecting raw SRT/VTT/ASS files inside archive.');
    for (const [path, bytes] of entries) {
      if (!/\.(srt|vtt|ass|ssa)$/i.test(path)) continue;
      if (signal?.aborted) throw new Error('backup_aborted');
      const parsed = await parseSubtitleFile(bytes, {filename: path, role: 'translated'});
      const baseTitle = path.split('/').pop().replace(/\.[^.]+$/, '');
      const existingMatch = byHash.get(parsed.contentHash) || null;
      parsedTracks.push({
        manifestMeta: null,
        title: baseTitle || 'Restored subtitle',
        kind: 'imported',
        pinned: true,
        role: 'translated',
        format: parsed.format,
        sourceLanguage: 'auto',
        targetLanguage: 'en',
        url: '',
        duration: parsed.durationSec,
        createdAt: 0,
        cues: parsed.cues,
        contentHash: parsed.contentHash,
        conflictWith: existingMatch ? {key: existingMatch.key, title: existingMatch.displayTitle} : null
      });
    }
  }

  const conflictCount = parsedTracks.filter((t) => Boolean(t.conflictWith)).length;
  return {
    manifest: manifestInfo,
    tracks: parsedTracks,
    totalCount: parsedTracks.length,
    conflictCount,
    warnings
  };
}

export async function applyBackupRestore(store, inspected, {
  conflictMode = 'keep-both', // 'keep-both' | 'replace' | 'skip'
  signal,
  onProgress
} = {}) {
  const tracks = inspected?.tracks || [];
  if (!tracks.length) return {restored: 0, replaced: 0, skipped: 0, rolledBack: false};

  // Snapshot overwritten keys and newly inserted keys for atomic transactional rollback
  const snapshots = [];
  const createdKeys = [];
  let restored = 0;
  let replaced = 0;
  let skipped = 0;

  const rollback = async () => {
    for (const k of createdKeys) {
      await store.deleteTrack(k).catch(() => {});
    }
    for (const snap of snapshots) {
      await store.saveImportedTrack({
        key: snap.meta.key,
        replaceKey: snap.meta.key,
        title: sanitizeTrackTitle(snap.meta),
        url: snap.meta.url || snap.meta.fingerprint?.normalizedUrl || '',
        duration: snap.meta.duration || 0,
        sourceLanguage: snap.meta.sourceLanguage || 'auto',
        targetLanguage: snap.meta.targetLanguage ?? '',
        role: snap.meta.role || 'translated',
        format: snap.meta.format || 'srt',
        cues: snap.cues,
        contentHash: snap.meta.contentHash || '',
        attachToVideo: Boolean(snap.meta.url || snap.meta.fingerprint?.normalizedUrl),
        pinned: Boolean(snap.meta.pinned),
        kind: snap.meta.kind || getTrackKind(snap.meta),
        model: snap.meta.model || 'imported',
        createdAt: snap.meta.createdAt || 0
      }).catch(() => {});
    }
  };

  try {
    for (let i = 0; i < tracks.length; i += 1) {
      if (signal?.aborted) throw new Error('backup_aborted');
      const item = tracks[i];
      if (item.conflictWith) {
        if (conflictMode === 'skip') {
          skipped += 1;
          continue;
        }
        if (conflictMode === 'replace') {
          const prev = await store.getTrack(item.conflictWith.key);
          if (prev?.meta && prev?.cues?.cues) {
            snapshots.push({meta: prev.meta, cues: prev.cues.cues});
          }
          await store.saveImportedTrack({
            replaceKey: item.conflictWith.key,
            title: item.title,
            url: item.url,
            duration: item.duration,
            sourceLanguage: item.sourceLanguage,
            targetLanguage: item.targetLanguage,
            role: item.role,
            format: item.format,
            cues: item.cues,
            contentHash: item.contentHash,
            attachToVideo: Boolean(item.url),
            pinned: item.pinned,
            kind: item.kind === 'ai' ? 'ai' : 'imported',
            model: item.kind === 'ai' ? 'exact' : 'imported',
            createdAt: item.createdAt
          });
          replaced += 1;
        } else {
          const saved = await store.saveImportedTrack({
            title: item.title,
            url: item.url,
            duration: item.duration,
            sourceLanguage: item.sourceLanguage,
            targetLanguage: item.targetLanguage,
            role: item.role,
            format: item.format,
            cues: item.cues,
            contentHash: item.contentHash,
            attachToVideo: Boolean(item.url),
            pinned: true,
            kind: 'imported',
            model: 'imported',
            createdAt: item.createdAt
          });
          createdKeys.push(saved.key);
          restored += 1;
        }
      } else {
        const saved = await store.saveImportedTrack({
          key: conflictMode === 'keep-both' ? '' : (item.manifestMeta?.key || ''),
          title: item.title,
          url: item.url,
          duration: item.duration,
          sourceLanguage: item.sourceLanguage,
          targetLanguage: item.targetLanguage,
          role: item.role,
          format: item.format,
          cues: item.cues,
          contentHash: item.contentHash,
          attachToVideo: Boolean(item.url),
          pinned: item.pinned,
          kind: item.kind === 'ai' ? 'ai' : 'imported',
          model: item.kind === 'ai' ? 'exact' : 'imported',
          createdAt: item.createdAt
        });
        createdKeys.push(saved.key);
        restored += 1;
      }

      if ((i + 1) % 25 === 0) {
        onProgress?.({phase: 'restore', done: i + 1, total: tracks.length});
        await new Promise((r) => setTimeout(r, 0));
      }
    }
    return {restored, replaced, skipped, rolledBack: false};
  } catch (err) {
    await rollback();
    err.rolledBack = true;
    throw err;
  }
}
