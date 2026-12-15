/**
 * sound-manager.mjs — Clean UI sound manager for Lingo Living Glass.
 * Plays local bundled royalty-free confirmation audio strictly inside the popup
 * UI on explicit user gestures (never interferes with tabCapture or dubbing).
 */

const SOUND_ASSETS = Object.freeze({
  exactOn: 'assets/exact-electric.wav'
});

const DEFAULT_GAIN = 0.28;
const MIN_RETRIGGER_MS = 65;

export function createUiSoundManager({
  win = globalThis.window,
  chromeApi = globalThis.chrome
} = {}) {
  let ctx = null;
  let gainNode = null;
  const decodedCache = new Map();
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

  const loadBuffer = async (key, audioCtx) => {
    if (decodedCache.has(key)) return decodedCache.get(key);
    const rel = SOUND_ASSETS[key];
    if (!rel) return null;
    try {
      const resp = await fetch(resolveUrl(rel));
      if (!resp.ok) return null;
      const ab = await resp.arrayBuffer();
      const buf = await audioCtx.decodeAudioData(ab);
      decodedCache.set(key, buf);
      return buf;
    } catch {
      return null;
    }
  };

  async function play(key = 'exactOn', {enabled = true, userInitiated = false} = {}) {
    if (!enabled || !userInitiated || !SOUND_ASSETS[key]) return false;
    const now = performance.now();
    if (now - lastTriggerAt < MIN_RETRIGGER_MS) return false;
    lastTriggerAt = now;

    stopActive();

    try {
      const audioCtx = await ensureAudioContext();
      if (audioCtx) {
        const buffer = await loadBuffer(key, audioCtx);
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
      const audio = new win.Audio(resolveUrl(SOUND_ASSETS[key]));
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
    destroy
  };
}
