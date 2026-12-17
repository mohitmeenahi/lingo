/**
 * subtitle-import.mjs — Hardened UTF-8 / UTF-16 SRT / WebVTT / ASS / SSA / SBV /
 * LRC / SAMI / MicroDVD / Timed-JSON subtitle parser, validator, plain-text
 * sanitizer, content-hash deduplicator, and SRT/VTT serializer.
 */

import {
  decodeUnicodeSubtitleBytes,
  parseSbvCues,
  parseLrcCues,
  parseSamiCues,
  parseMicroDvdCues,
  parseMpl2Cues,
  parseTimedJsonCues
} from './titan-sources.mjs';

export const DEFAULT_MAX_SUBTITLE_BYTES = 10 * 1024 * 1024; // 10 MiB

const NAMED_ENTITIES = Object.freeze({
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&apos;': "'",
  '&nbsp;': ' '
});

function decodeEntities(value) {
  return String(value || '')
    .replace(/&(amp|lt|gt|quot|#39|apos|nbsp);/gi, (m) => NAMED_ENTITIES[m.toLowerCase()] || m)
    .replace(/&#(\d{1,6});/g, (_, num) => {
      const cp = Number(num);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&#x([0-9a-f]{1,6});/gi, (_, hex) => {
      const cp = parseInt(hex, 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    });
}

function sanitizePlainCueText(raw) {
  let text = String(raw || '');
  text = text
    .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
    // Strip WebVTT inline cue timestamps (<00:01:02.340>) & HTML/VTT tags cleanly
    .replace(/<\d{1,2}:\d{2}(?::\d{2})?(?:[.,]\d{1,3})?>/g, '')
    .replace(/<\/?[a-zA-Z!/?][^>]*>/g, '');
  text = decodeEntities(text);
  // Normalize whitespace within each line while preserving intentional line breaks
  return text
    .split(/\n/)
    .map((line) => line.replace(/[\t\r ]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n')
    .trim();
}

export function decodeSubtitleBytes(bytes, {maxBytes = DEFAULT_MAX_SUBTITLE_BYTES} = {}) {
  const view = bytes instanceof Uint8Array
    ? bytes
    : bytes instanceof ArrayBuffer
      ? new Uint8Array(bytes)
      : null;
  if (!view) throw new Error('subtitle_invalid_input');
  if (view.byteLength === 0) throw new Error('subtitle_empty');
  if (view.byteLength > maxBytes) {
    const err = new Error(`subtitle_too_large:${view.byteLength}`);
    err.code = 'subtitle_too_large';
    err.bytes = view.byteLength;
    err.maxBytes = maxBytes;
    throw err;
  }
  if (view.byteLength >= 2 && ((view[0] === 0xFF && view[1] === 0xFE) || (view[0] === 0xFE && view[1] === 0xFF))) {
    return decodeUnicodeSubtitleBytes(view);
  }
  // Reject binary / compressed payloads early (ZIP magic PK\x03\x04 or NUL bytes in UTF-8 text)
  const probeLen = Math.min(view.byteLength, 4096);
  for (let i = 0; i < probeLen; i += 1) {
    if (view[i] === 0) throw new Error('subtitle_binary_rejected');
  }
  const decoded = new TextDecoder('utf-8', {fatal: true}).decode(view);
  return decoded.replace(/^\uFEFF/, '');
}

export function normalizeSubtitleText(rawText, {maxBytes = DEFAULT_MAX_SUBTITLE_BYTES} = {}) {
  if (rawText instanceof Uint8Array || rawText instanceof ArrayBuffer) {
    return decodeSubtitleBytes(rawText, {maxBytes}).replace(/\r\n?/g, '\n');
  }
  const str = String(rawText ?? '');
  const byteLen = new TextEncoder().encode(str).byteLength;
  if (byteLen === 0) throw new Error('subtitle_empty');
  if (byteLen > maxBytes) {
    const err = new Error(`subtitle_too_large:${byteLen}`);
    err.code = 'subtitle_too_large';
    err.bytes = byteLen;
    err.maxBytes = maxBytes;
    throw err;
  }
  if (/[\x00]/.test(str.slice(0, 4096))) throw new Error('subtitle_binary_rejected');
  return str.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
}

export function detectSubtitleFormat(text, filename = '') {
  const sample = String(text || '').trimStart();
  const ext = String(filename || '').toLowerCase().split('.').pop();
  if (/^WEBVTT(?:[\s\n]|$)/i.test(sample)) return 'vtt';
  if (/^\[Script Info\]/im.test(sample) || /^Dialogue:\s*/im.test(sample)) {
    return ext === 'ssa' ? 'ssa' : 'ass';
  }
  if (ext === 'vtt' || ext === 'webvtt') return 'vtt';
  if (ext === 'ass' || ext === 'ssa') return ext;
  if (ext === 'srt') return 'srt';
  if (ext === 'sbv') return 'sbv';
  if (ext === 'lrc') return 'lrc';
  if (ext === 'sami' || ext === 'smi') return 'sami';
  if (ext === 'sub') return 'sub';
  if (ext === 'mpl2') return 'mpl2';
  if (ext === 'json' || ext === 'json3') return 'timed-json';
  if (/\d{1,2}:\d{2}:\d{2}[.,]\d{1,3}\s+-->\s+\d{1,2}:\d{2}:\d{2}[.,]\d{1,3}/.test(sample)) {
    return 'srt';
  }
  if (/\d{1,2}:\d{2}\.\d{1,3}\s+-->\s+\d{1,2}:\d{2}\.\d{1,3}/.test(sample)) {
    return 'vtt';
  }
  if (/^(?:\d+:)?\d{1,2}:\d{2}[.,]\d{1,3}\s*,\s*(?:\d+:)?\d{1,2}:\d{2}[.,]\d{1,3}\s*$/m.test(sample)) {
    return 'sbv';
  }
  if (/<sami\b/i.test(sample) || /<sync\b[^>]*\bstart\s*=/i.test(sample)) return 'sami';
  if (/^\{\d+\}\{\d+\}.+/m.test(sample)) return 'sub';
  if (/^\[\d+\]\[\d+\].+/m.test(sample)) return 'mpl2';
  if (/^\[\d{1,3}:\d{2}(?:[.:]\d{1,3})?\].+/m.test(sample)) return 'lrc';
  if ((sample.trimStart().startsWith('{') || sample.trimStart().startsWith('['))
      && /"(?:segments|events|captions|startTime|tStartMs|start)"/.test(sample)) {
    return 'timed-json';
  }
  return '';
}

function parseTimestamp(raw) {
  const clean = String(raw || '').trim();
  // Supports hh:mm:ss.mmm, hh:mm:ss,mmm, mm:ss.mmm
  const m = /^(?:(\d{1,3}):)?(\d{1,2}):(\d{2})(?:[.,](\d{1,3}))?$/.exec(clean);
  if (!m) return null;
  const h = Number(m[1] || 0);
  const min = Number(m[2]);
  const sec = Number(m[3]);
  const ms = Number((m[4] || '0').padEnd(3, '0'));
  if (!Number.isFinite(h) || !Number.isFinite(min) || !Number.isFinite(sec) || !Number.isFinite(ms)) return null;
  if (min >= 60 && m[1] !== undefined) return null;
  if (sec >= 60) return null;
  return (h * 3600) + (min * 60) + sec + (ms / 1000);
}

function parseAssTimestamp(raw) {
  const m = /^(\d{1,3}):(\d{2}):(\d{2})[.,](\d{1,2})$/.exec(String(raw || '').trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  const sec = Number(m[3]);
  const cs = Number(m[4].padEnd(2, '0'));
  if (min >= 60 || sec >= 60) return null;
  return (h * 3600) + (min * 60) + sec + (cs / 100);
}

function parseSrtOrVtt(text, isVtt) {
  const blocks = String(text || '').split(/\n[ \t]*\n+/);
  const cues = [];
  let skippedBlocks = 0;
  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i].trim();
    if (!block) continue;
    if (isVtt && (i === 0 && /^WEBVTT\b/i.test(block))) continue;
    if (isVtt && /^(?:NOTE|STYLE|REGION)(?:[\s:]|\n|$)/i.test(block)) continue;
    const lines = block.split('\n').map((l) => l.trimEnd()).filter(Boolean);
    const arrowIdx = lines.findIndex((l) => l.includes('-->'));
    if (arrowIdx === -1) {
      skippedBlocks += 1;
      continue;
    }
    const timingLine = lines[arrowIdx];
    const [rawStart, rawRight] = timingLine.split('-->');
    const start = parseTimestamp(rawStart);
    const endToken = String(rawRight || '').trim().split(/\s+/)[0];
    const end = parseTimestamp(endToken);
    if (start === null || end === null || end <= start) {
      skippedBlocks += 1;
      continue;
    }
    const body = sanitizePlainCueText(lines.slice(arrowIdx + 1).join('\n'));
    if (!body) continue;
    cues.push({start, end, text: body});
  }
  return {cues, skippedBlocks, warnings: []};
}

function parseAssOrSsa(text) {
  const lines = String(text || '').split('\n');
  let inEvents = false;
  let formatCols = ['Layer', 'Start', 'End', 'Style', 'Name', 'MarginL', 'MarginR', 'MarginV', 'Effect', 'Text'];
  let hadRichTags = false;
  let hadDrawings = false;
  let skippedBlocks = 0;
  const cues = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith(';')) continue;
    if (/^\[V4\+?\s*Styles\]/i.test(line)) {
      hadRichTags = true;
      inEvents = false;
      continue;
    }
    if (/^\[Events\]/i.test(line)) {
      inEvents = true;
      continue;
    }
    if (line.startsWith('[')) {
      inEvents = false;
      continue;
    }
    if (!inEvents) continue;

    if (/^Format:/i.test(line)) {
      formatCols = line.slice(7).split(',').map((col) => col.trim().toLowerCase());
      continue;
    }
    if (!/^Dialogue:/i.test(line)) continue;

    const rest = line.slice(9).trimStart();
    const parts = [];
    let cursor = 0;
    for (let c = 0; c < formatCols.length - 1; c += 1) {
      const comma = rest.indexOf(',', cursor);
      if (comma === -1) break;
      parts.push(rest.slice(cursor, comma).trim());
      cursor = comma + 1;
    }
    parts.push(rest.slice(cursor));

    const col = (name, fallbackIdx) => {
      const idx = formatCols.indexOf(name);
      return parts[idx !== -1 ? idx : fallbackIdx] ?? '';
    };

    const start = parseAssTimestamp(col('start', 1));
    const end = parseAssTimestamp(col('end', 2));
    if (start === null || end === null || end <= start) {
      skippedBlocks += 1;
      continue;
    }
    let rawText = col('text', formatCols.length - 1);
    if (/\{[^}]*\\p[1-9]\d*[^}]*\}/i.test(rawText)) {
      hadDrawings = true;
      continue;
    }
    if (/\{[^}]*\}/.test(rawText)) hadRichTags = true;
    rawText = rawText
      .replace(/\{[^}]*\}/g, '')
      .replace(/\\N/g, '\n')
      .replace(/\\n/g, '\n')
      .replace(/\\h/g, ' ');
    const clean = sanitizePlainCueText(rawText);
    if (!clean) continue;
    cues.push({start, end, text: clean});
  }

  const warnings = [];
  if (hadRichTags) {
    warnings.push('ASS/SSA styling, positioning tags, and animations were stripped to plain timed text.');
  }
  if (hadDrawings) {
    warnings.push('ASS vector drawing events (\\p) were omitted.');
  }
  return {cues, skippedBlocks, warnings};
}

export async function sha256Hex(text) {
  const bytes = new TextEncoder().encode(String(text || ''));
  if (globalThis.crypto?.subtle?.digest) {
    const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  }
  // Fallback FNV-1a double 64-bit hex if subtle unavailable
  let h1 = 0x811c9dc5;
  let h2 = 0x811c9dc5 ^ 0x9e3779b9;
  for (let i = 0; i < bytes.length; i += 1) {
    h1 = Math.imul(h1 ^ bytes[i], 0x01000193);
    h2 = Math.imul(h2 ^ bytes[bytes.length - 1 - i], 0x01000193);
  }
  return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0');
}

export async function computeTrackHash({cues = [], role = 'translated', sourceLanguage = 'auto', targetLanguage = ''} = {}) {
  const canonical = JSON.stringify({
    role,
    sourceLanguage,
    targetLanguage,
    cues: cues.map((c) => [Math.round(c.start * 1000), Math.round(c.end * 1000), c.source || '', c.translated || ''])
  });
  return sha256Hex(canonical);
}

export async function parseSubtitleFile(rawInput, {
  filename = '',
  role = 'translated',
  maxBytes = DEFAULT_MAX_SUBTITLE_BYTES
} = {}) {
  const text = normalizeSubtitleText(rawInput, {maxBytes});
  const format = detectSubtitleFormat(text, filename);
  if (!format) {
    const err = new Error('subtitle_unsupported_format');
    err.code = 'subtitle_unsupported_format';
    throw err;
  }

  let parsed;
  if (format === 'vtt') parsed = parseSrtOrVtt(text, true);
  else if (format === 'srt') parsed = parseSrtOrVtt(text, false);
  else if (format === 'sbv') parsed = {cues: parseSbvCues(text).map((c) => ({start: c.start, end: c.end, text: c.source})), skippedBlocks: 0, warnings: []};
  else if (format === 'lrc') parsed = {cues: parseLrcCues(text).map((c) => ({start: c.start, end: c.end, text: c.source})), skippedBlocks: 0, warnings: []};
  else if (format === 'sami') parsed = {cues: parseSamiCues(text).map((c) => ({start: c.start, end: c.end, text: c.source})), skippedBlocks: 0, warnings: []};
  else if (format === 'sub') parsed = {cues: parseMicroDvdCues(text).map((c) => ({start: c.start, end: c.end, text: c.source})), skippedBlocks: 0, warnings: []};
  else if (format === 'mpl2') parsed = {cues: parseMpl2Cues(text).map((c) => ({start: c.start, end: c.end, text: c.source})), skippedBlocks: 0, warnings: []};
  else if (format === 'timed-json') parsed = {cues: parseTimedJsonCues(text).map((c) => ({start: c.start, end: c.end, text: c.source})), skippedBlocks: 0, warnings: []};
  else parsed = parseAssOrSsa(text);

  if (!parsed.cues.length) {
    const err = new Error('subtitle_no_valid_cues');
    err.code = 'subtitle_no_valid_cues';
    throw err;
  }

  // Chronological sort + overlap analysis (never drops valid overlapping cues, just reports)
  const sorted = [...parsed.cues].sort((a, b) => a.start - b.start || a.end - b.end);
  let overlapCount = 0;
  let maxOverlapSec = 0;
  for (let i = 1; i < sorted.length; i += 1) {
    const prev = sorted[i - 1];
    const curr = sorted[i];
    if (curr.start < prev.end - 0.005) {
      overlapCount += 1;
      maxOverlapSec = Math.max(maxOverlapSec, prev.end - curr.start);
    }
  }

  const isOriginal = role === 'original';
  const normalizedCues = sorted.map((cue, idx) => ({
    id: `imp:${idx}:${cue.start.toFixed(3)}`,
    start: Math.round(cue.start * 1000) / 1000,
    end: Math.round(cue.end * 1000) / 1000,
    source: isOriginal ? cue.text : '',
    translated: isOriginal ? '' : cue.text
  }));

  const warnings = [...parsed.warnings];
  if (parsed.skippedBlocks > 0) {
    warnings.push(`Skipped ${parsed.skippedBlocks} malformed block${parsed.skippedBlocks === 1 ? '' : 's'}.`);
  }
  if (overlapCount > 0) {
    warnings.push(`Detected ${overlapCount} overlapping timing interval${overlapCount === 1 ? '' : 's'} (max ${maxOverlapSec.toFixed(2)}s).`);
  }

  const durationSec = normalizedCues[normalizedCues.length - 1].end;
  const contentHash = await computeTrackHash({cues: normalizedCues, role});

  return {
    format,
    role: isOriginal ? 'original' : 'translated',
    cues: normalizedCues,
    cueCount: normalizedCues.length,
    durationSec,
    skippedBlocks: parsed.skippedBlocks,
    overlapCount,
    maxOverlapSec,
    warnings,
    contentHash
  };
}

function pad2(n) {
  return String(Math.floor(Math.max(0, n))).padStart(2, '0');
}

function formatTime(sec, decimalSep = ',') {
  const msTotal = Math.round(Math.max(0, Number(sec) || 0) * 1000);
  const ms = msTotal % 1000;
  const s = Math.floor(msTotal / 1000) % 60;
  const m = Math.floor(msTotal / 60000) % 60;
  const h = Math.floor(msTotal / 3600000);
  return `${pad2(h)}:${pad2(m)}:${pad2(s)}${decimalSep}${String(ms).padStart(3, '0')}`;
}

export function serializeTrackToSRT(cues = [], {role = ''} = {}) {
  const rows = [];
  let idx = 1;
  for (const cue of cues) {
    const text = role === 'original'
      ? (cue.source || cue.translated || '')
      : (cue.translated || cue.source || '');
    const clean = String(text || '').trim();
    if (!clean) continue;
    rows.push(`${idx}\n${formatTime(cue.start, ',')} --> ${formatTime(cue.end, ',')}\n${clean}`);
    idx += 1;
  }
  return rows.join('\n\n') + (rows.length ? '\n' : '');
}

export function serializeTrackToVTT(cues = [], {role = ''} = {}) {
  const rows = ['WEBVTT', ''];
  for (const cue of cues) {
    const text = role === 'original'
      ? (cue.source || cue.translated || '')
      : (cue.translated || cue.source || '');
    const clean = String(text || '').trim();
    if (!clean) continue;
    rows.push(`${formatTime(cue.start, '.')} --> ${formatTime(cue.end, '.')}\n${clean}`, '');
  }
  return rows.join('\n');
}
