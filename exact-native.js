// Optional local yt-dlp/ffmpeg Native Messaging adapter for Lingo.
// Runs only when the user explicitly grants optional `nativeMessaging` permission
// and installs the companion host (`native-host/install-mac.sh`). Audio-only:
// the host extracts standalone audio slices and never transmits video bytes.

const ALLOWED_AUDIO_MIMES = new Set([
  'audio/mp4', 'audio/mpeg', 'audio/wav', 'audio/webm', 'audio/ogg', 'audio/flac'
]);

export const NATIVE_HOST_NAME = 'com.lingo.exact_helper';

export class ExactNativeError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = 'ExactNativeError';
    this.code = code;
  }
}

export function decodeBase64ToBytes(b64) {
  const clean = String(b64 || '').replace(/\s+/g, '');
  if (!clean) return new Uint8Array(0);
  if (typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(clean, 'base64'));
  const bin = atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

export function createNativeChunkAssembler() {
  const active = new Map(); // chunkIndex -> {meta, parts: Map<partIndex, Uint8Array>}
  return {
    feed(msg) {
      if (!msg || typeof msg !== 'object') return null;
      if (msg.type === 'chunk-start') {
        const mime = String(msg.mimeType || 'audio/mp4').toLowerCase().split(';')[0].trim();
        if (!ALLOWED_AUDIO_MIMES.has(mime)) {
          throw new ExactNativeError('exact_video_download_refused',
            `Native host emitted disallowed MIME type: ${mime}`);
        }
        active.set(msg.chunkIndex, {
          index: Number(msg.chunkIndex) || 0,
          mimeType: mime,
          extension: String(msg.extension || 'm4a').replace(/[^a-z0-9]/gi, '') || 'm4a',
          startSec: Number(msg.startSec) || 0,
          endSec: Number(msg.endSec) || 0,
          coreStartSec: Number(msg.coreStartSec ?? msg.startSec) || 0,
          coreEndSec: Number(msg.coreEndSec ?? msg.endSec) || 0,
          totalParts: Math.max(1, Number(msg.totalParts) || 1),
          parts: new Map()
        });
        return null;
      }
      if (msg.type === 'chunk-part') {
        const entry = active.get(msg.chunkIndex);
        if (!entry) return null;
        entry.parts.set(Number(msg.partIndex) || 0, decodeBase64ToBytes(msg.dataBase64));
        return null;
      }
      if (msg.type === 'chunk-end') {
        const entry = active.get(msg.chunkIndex);
        active.delete(msg.chunkIndex);
        if (!entry) return null;
        const ordered = [];
        let totalBytes = 0;
        for (let i = 0; i < entry.totalParts; i += 1) {
          const buf = entry.parts.get(i);
          if (!buf) throw new ExactNativeError('native_failed', 'Missing native audio chunk part');
          ordered.push(buf);
          totalBytes += buf.length;
        }
        const merged = new Uint8Array(totalBytes);
        let offset = 0;
        for (const buf of ordered) { merged.set(buf, offset); offset += buf.length; }
        const blob = new Blob([merged], {type: entry.mimeType});
        return {
          index: entry.index,
          blob,
          mimeType: entry.mimeType,
          extension: entry.extension,
          filename: `native-${String(entry.index).padStart(3, '0')}.${entry.extension}`,
          startSec: entry.startSec,
          endSec: entry.endSec,
          coreStartSec: entry.coreStartSec,
          coreEndSec: entry.coreEndSec,
          whisperReady: true,
          idPrefix: 'native'
        };
      }
      return null;
    }
  };
}
