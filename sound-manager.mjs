/**
 * sound-manager.mjs — Strict Single-Sound UI Manager (Lingo Project Silk).
 * Policy: ONLY Exact Mode OFF -> ON (`exactOn`) plays `assets/exact-mode-ignition.mp3`.
 * All normal toggles, buttons, navigation, tabs, dropdowns, search, sliders, and resets are silent.
 */

const EXACT_ASSET = 'assets/exact-mode-ignition.mp3';
const DEFAULT_GAIN = 0.34;
const MIN_RETRIGGER_MS = 65;

export function createUiSoundManager({
  win = globalThis.window,
  chromeApi = globalThis.chrome,
  candidates = [EXACT_ASSET]
} = {}) {
  const EXACT_CANDIDATES = Array.isArray(candidates) && candidates.length ? candidates : [EXACT_ASSET];

  let ctx = null;
  let gainNode = null;
  const decodedCache = new Map();
  let resolvedExactPath = '';
  let activeSource = null;
  let activeAudioEl = null;
  let lastTriggerAt = 0;
  let playCount = 0;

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
    const list = resolvedExactPath ? [resolvedExactPath] : EXACT_CANDIDATES;
    for (const rel of list) {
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
        // Fallback to Audio element if fetch unavailable
      }
    }
    return null;
  };

  async function play(key = 'exactOn', {enabled = true, userInitiated = false} = {}) {
    // Strictly permit ONLY Exact Mode OFF -> ON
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
          playCount += 1;
          return true;
        }
      }
    } catch {
      // Fallback to lightweight Audio element below
    }

    try {
      if (typeof win?.Audio !== 'function') return false;
      const fallbackRel = resolvedExactPath || EXACT_CANDIDATES[EXACT_CANDIDATES.length - 1];
      const audio = new win.Audio(resolveUrl(fallbackRel));
      audio.volume = DEFAULT_GAIN;
      activeAudioEl = audio;
      const p = audio.play();
      if (p && typeof p.catch === 'function') p.catch(() => {});
      playCount += 1;
      return true;
    } catch {
      return false;
    }
  }

  return {
    play,
    stop: stopActive,
    getActiveAssetPath: () => resolvedExactPath || EXACT_CANDIDATES[EXACT_CANDIDATES.length - 1],
    getStats: () => ({playCount, activeAssetPath: resolvedExactPath || EXACT_CANDIDATES[EXACT_CANDIDATES.length - 1]}),
    destroy() {
      stopActive();
      decodedCache.clear();
      if (ctx) {
        ctx.close?.().catch(() => {});
        ctx = null;
      }
      gainNode = null;
    }
  };
}
