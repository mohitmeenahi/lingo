/**
 * sound-manager.mjs — Clean UI sound manager for Lingo Living Glass 4.0.
 * Checks for an authorized user-supplied exact asset (`ui-futuristic-sfx.mp3` / `.wav`)
 * and otherwise uses the local synthesized approximation (`assets/exact-electric.wav`).
 * Plays strictly inside popup UI on explicit user OFF->ON Exact Mode activation.
 */

const DEFAULT_CANDIDATES = Object.freeze([
  'assets/exact-electric.wav'
]);

const DEFAULT_GAIN = 0.28;
const MIN_RETRIGGER_MS = 65;

export function createUiSoundManager({
  win = globalThis.window,
  chromeApi = globalThis.chrome,
  candidates = DEFAULT_CANDIDATES
} = {}) {
  const EXACT_CANDIDATES = Array.isArray(candidates) && candidates.length ? candidates : DEFAULT_CANDIDATES;
  let ctx = null;
  let gainNode = null;
  const decodedCache = new Map();
  let resolvedExactPath = '';
  let activeSource = null;
  let activeAudioEl = null;
  let lastTriggerAt = 0;

  const resolveUrl = (rel) => {
    try {
      return chromeApi?.runtime?.getURL ? chromeApi.runtime.getURL(rel) : rel;
    } catch {
      return rel;
    }
  };

  const stopActive = () => {
    if (activeSource) {
      try { activeSource.stop(); } catch {}
      try { activeSource.disconnect(); } catch {}
      activeSource = null;
    }
    if (activeAudioEl) {
      try {
        activeAudioEl.pause();
        activeAudioEl.currentTime = 0;
      } catch {}
      activeAudioEl = null;
    }
  };

  const ensureAudioContext = async () => {
    const AC = win?.AudioContext || win?.webkitAudioContext;
    if (!AC) return null;
    if (!ctx) {
      ctx = new AC();
      gainNode = ctx.createGain();
      gainNode.gain.value = DEFAULT_GAIN;
      gainNode.connect(ctx.destination);
    }
    if (ctx.state === 'suspended') {
      await ctx.resume().catch(() => {});
    }
    return ctx.state === 'running' ? ctx : null;
  };

  const loadExactBuffer = async (audioCtx) => {
    const candidates = resolvedExactPath ? [resolvedExactPath] : EXACT_CANDIDATES;
    for (const rel of candidates) {
      if (decodedCache.has(rel)) return decodedCache.get(rel);
      try {
        const resp = await fetch(resolveUrl(rel));
        if (!resp.ok) continue;
        const ab = await resp.arrayBuffer();
        const buf = await audioCtx.decodeAudioData(ab);
        resolvedExactPath = rel;
        decodedCache.set(rel, buf);
        return buf;
      } catch {
        // Try next bundled candidate
      }
    }
    return null;
  };

  async function play(key = 'exactOn', {enabled = true, userInitiated = false} = {}) {
    if (!enabled || !userInitiated || key !== 'exactOn') return false;
    const now = performance.now();
    if (now - lastTriggerAt < MIN_RETRIGGER_MS) return false;
    lastTriggerAt = now;

    stopActive();

    try {
      const audioCtx = await ensureAudioContext();
      if (audioCtx) {
        const buffer = await loadExactBuffer(audioCtx);
        if (buffer) {
          stopActive();
          const src = audioCtx.createBufferSource();
          src.buffer = buffer;
          src.connect(gainNode);
          src.onended = () => {
            if (activeSource === src) activeSource = null;
          };
          activeSource = src;
          src.start(0);
          return true;
        }
      }
    } catch {
      // Fall back to lightweight Audio element below
    }

    try {
      if (typeof win?.Audio !== 'function') return false;
      const fallbackRel = resolvedExactPath || EXACT_CANDIDATES[EXACT_CANDIDATES.length - 1];
      const audio = new win.Audio(resolveUrl(fallbackRel));
      audio.volume = DEFAULT_GAIN;
      activeAudioEl = audio;
      audio.addEventListener('ended', () => {
        if (activeAudioEl === audio) activeAudioEl = null;
      }, {once: true});
      await audio.play();
      return true;
    } catch {
      activeAudioEl = null;
      return false;
    }
  }

  function destroy() {
    stopActive();
    decodedCache.clear();
    if (ctx) {
      try { void ctx.close(); } catch {}
      ctx = null;
      gainNode = null;
    }
  }

  return {
    play,
    stop: stopActive,
    getActiveAssetPath: () => resolvedExactPath || EXACT_CANDIDATES[EXACT_CANDIDATES.length - 1],
    destroy
  };
}
