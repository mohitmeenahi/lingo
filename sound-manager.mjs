/**
 * sound-manager.mjs — Sonic Intelligence UI Sound Engine (Lingo Living Glass 4.2).
 * Event Map (S01-S16):
 *   S01 exactOn          — Exact local file `assets/exact-mode-ignition.mp3` (priority 10)
 *   S02 starlightOn      — Crystalline ascending sparkle (AI Dubbing OFF->ON, priority 8)
 *   S03 starlightOff     — Soft descending crystal release (AI Dubbing ON->OFF, priority 6)
 *   S04 launch           — Clean upward electronic launch sweep (Translate CTA, priority 9)
 *   S05 toggleOn         — Precision electronic rising tick (priority 4)
 *   S06 toggleOff        — Soft descending tick (priority 4)
 *   S07 audioWaveOn      — Dual-harmonic waveform pulse (Original audio ON, priority 5)
 *   S08 captionOn        — Optical line activation chime (Captions ON, priority 5)
 *   S09 timingSync       — Precision quartz timing pulse (Sync ON, priority 5)
 *   S10 photonSweep      — Soft optical air shimmer (Home <-> Session sweep, priority 2, throttled)
 *   S11 studioUnfold     — Layered glass unfold chord (Studio entry, priority 3, throttled)
 *   S12 archiveOpen      — Crystalline archive unseal (Library entry, priority 3, throttled)
 *   S13 confirm          — Two-part digital confirmation (verified success only, priority 7)
 *   S14 reset            — Reverse electronic sweep (explicit reset confirm, priority 6)
 *   S15 error            — Soft muted low pulse (failed user action, priority 7)
 *   S16 downloadComplete — Downward digital resolution (verified download completion, priority 7)
 *
 * Strictly forbids sounds on hover, pointermove, scroll, typing, slider drag, mount, or passive polling.
 */

const DEFAULT_EXACT_ASSET = 'assets/exact-mode-ignition.mp3';
const MIN_RETRIGGER_MS = 65;
const NAV_THROTTLE_MS = 260;

const EVENT_PRIORITY = Object.freeze({
  exactOn: 10,
  launch: 9,
  starlightOn: 8,
  confirm: 7,
  error: 7,
  downloadComplete: 7,
  starlightOff: 6,
  reset: 6,
  audioWaveOn: 5,
  captionOn: 5,
  timingSync: 5,
  toggleOn: 4,
  toggleOff: 4,
  studioUnfold: 3,
  archiveOpen: 3,
  photonSweep: 2
});

export function createUiSoundManager({
  win = globalThis.window,
  chromeApi = globalThis.chrome,
  candidates = [DEFAULT_EXACT_ASSET]
} = {}) {
  const EXACT_CANDIDATES = Array.isArray(candidates) && candidates.length ? candidates : [DEFAULT_EXACT_ASSET];

  let ctx = null;
  let masterGain = null;
  const decodedCache = new Map();
  let resolvedExactPath = '';
  let activeSource = null;
  let activeAudioEl = null;
  let lastTriggerAt = 0;
  let lastNavAt = 0;
  let lastPriority = 0;
  let playCount = 0;
  let lastPlayedKey = '';

  const resolveUrl = (rel) => {
    try {
      return chromeApi?.runtime?.getURL ? chromeApi.runtime.getURL(rel) : rel;
    } catch {
      return rel;
    }
  };

  const stopActiveExact = () => {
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
      masterGain = ctx.createGain();
      masterGain.gain.value = 1;
      masterGain.connect(ctx.destination);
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
        // Fallback cleanly if missing in unit sandbox
      }
    }
    return null;
  };

  const playTone = (audioCtx, {
    type = 'sine',
    freqStart,
    freqEnd,
    dur = 0.08,
    delay = 0,
    gain = 0.12
  }) => {
    const t0 = audioCtx.currentTime + delay;
    const osc = audioCtx.createOscillator();
    const g = audioCtx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freqStart, t0);
    if (freqEnd && freqEnd !== freqStart) {
      osc.frequency.exponentialRampToValueAtTime(Math.max(40, freqEnd), t0 + dur);
    }
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.linearRampToValueAtTime(gain, t0 + Math.min(0.012, dur * 0.2));
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    osc.connect(g);
    g.connect(masterGain);
    osc.start(t0);
    osc.stop(t0 + dur + 0.015);
  };

  const playSynthEvent = (audioCtx, key) => {
    switch (key) {
      case 'starlightOn':
        playTone(audioCtx, {type: 'triangle', freqStart: 1046.5, freqEnd: 1567.98, dur: 0.14, delay: 0, gain: 0.11});
        playTone(audioCtx, {type: 'sine', freqStart: 1567.98, freqEnd: 2349.32, dur: 0.17, delay: 0.045, gain: 0.12});
        playTone(audioCtx, {type: 'sine', freqStart: 2093, freqEnd: 2637, dur: 0.16, delay: 0.095, gain: 0.075});
        return true;
      case 'starlightOff':
        playTone(audioCtx, {type: 'sine', freqStart: 1568, freqEnd: 1046, dur: 0.09, delay: 0, gain: 0.08});
        return true;
      case 'launch':
        playTone(audioCtx, {type: 'triangle', freqStart: 280, freqEnd: 740, dur: 0.17, delay: 0, gain: 0.14});
        playTone(audioCtx, {type: 'sine', freqStart: 880, freqEnd: 1320, dur: 0.14, delay: 0.055, gain: 0.11});
        return true;
      case 'toggleOn':
        playTone(audioCtx, {type: 'sine', freqStart: 540, freqEnd: 860, dur: 0.068, delay: 0, gain: 0.11});
        return true;
      case 'toggleOff':
        playTone(audioCtx, {type: 'sine', freqStart: 660, freqEnd: 420, dur: 0.062, delay: 0, gain: 0.085});
        return true;
      case 'audioWaveOn':
        playTone(audioCtx, {type: 'sine', freqStart: 440, freqEnd: 660, dur: 0.082, delay: 0, gain: 0.10});
        playTone(audioCtx, {type: 'triangle', freqStart: 880, freqEnd: 990, dur: 0.065, delay: 0.02, gain: 0.05});
        return true;
      case 'captionOn':
        playTone(audioCtx, {type: 'sine', freqStart: 880, freqEnd: 1175, dur: 0.078, delay: 0, gain: 0.095});
        return true;
      case 'timingSync':
        playTone(audioCtx, {type: 'sine', freqStart: 988, freqEnd: 1318, dur: 0.075, delay: 0, gain: 0.095});
        return true;
      case 'photonSweep':
        playTone(audioCtx, {type: 'sine', freqStart: 620, freqEnd: 960, dur: 0.105, delay: 0, gain: 0.065});
        return true;
      case 'studioUnfold':
        playTone(audioCtx, {type: 'sine', freqStart: 587, freqEnd: 880, dur: 0.11, delay: 0, gain: 0.075});
        playTone(audioCtx, {type: 'sine', freqStart: 880, freqEnd: 1174, dur: 0.11, delay: 0.03, gain: 0.06});
        return true;
      case 'archiveOpen':
        playTone(audioCtx, {type: 'triangle', freqStart: 440, freqEnd: 659, dur: 0.115, delay: 0, gain: 0.075});
        playTone(audioCtx, {type: 'sine', freqStart: 659, freqEnd: 987, dur: 0.115, delay: 0.03, gain: 0.06});
        return true;
      case 'confirm':
        playTone(audioCtx, {type: 'sine', freqStart: 784, freqEnd: 784, dur: 0.055, delay: 0, gain: 0.10});
        playTone(audioCtx, {type: 'sine', freqStart: 1175, freqEnd: 1318, dur: 0.11, delay: 0.055, gain: 0.11});
        return true;
      case 'reset':
        playTone(audioCtx, {type: 'triangle', freqStart: 740, freqEnd: 390, dur: 0.105, delay: 0, gain: 0.10});
        return true;
      case 'error':
        playTone(audioCtx, {type: 'triangle', freqStart: 240, freqEnd: 175, dur: 0.13, delay: 0, gain: 0.11});
        return true;
      case 'downloadComplete':
        playTone(audioCtx, {type: 'sine', freqStart: 1046, freqEnd: 784, dur: 0.08, delay: 0, gain: 0.095});
        playTone(audioCtx, {type: 'sine', freqStart: 784, freqEnd: 659, dur: 0.10, delay: 0.055, gain: 0.08});
        return true;
      default:
        return false;
    }
  };

  async function play(key = 'exactOn', {enabled = true, userInitiated = false} = {}) {
    if (!enabled || !userInitiated || !EVENT_PRIORITY[key]) return false;

    const prio = EVENT_PRIORITY[key];
    const now = performance.now();
    if (now - lastTriggerAt < MIN_RETRIGGER_MS && prio <= lastPriority) return false;
    if ((key === 'photonSweep' || key === 'studioUnfold' || key === 'archiveOpen') && (now - lastNavAt < NAV_THROTTLE_MS)) {
      return false;
    }
    if (key === 'photonSweep' || key === 'studioUnfold' || key === 'archiveOpen') lastNavAt = now;

    lastTriggerAt = now;
    lastPriority = prio;

    if (key === 'exactOn') {
      stopActiveExact();
      try {
        const audioCtx = await ensureAudioContext();
        if (audioCtx) {
          const buffer = await loadExactBuffer(audioCtx);
          if (buffer) {
            stopActiveExact();
            const src = audioCtx.createBufferSource();
            const g = audioCtx.createGain();
            g.gain.value = 0.34;
            src.buffer = buffer;
            src.connect(g);
            g.connect(masterGain);
            src.onended = () => {
              if (activeSource === src) activeSource = null;
            };
            activeSource = src;
            src.start(0);
            playCount += 1;
            lastPlayedKey = key;
            return true;
          }
        }
      } catch {
        // Fallback cleanly to lightweight HTMLAudioElement
      }

      try {
        if (typeof win?.Audio !== 'function') return false;
        const fallbackRel = resolvedExactPath || EXACT_CANDIDATES[EXACT_CANDIDATES.length - 1];
        const audio = new win.Audio(resolveUrl(fallbackRel));
        audio.volume = 0.34;
        activeAudioEl = audio;
        const p = audio.play();
        if (p && typeof p.catch === 'function') p.catch(() => {});
        playCount += 1;
        lastPlayedKey = key;
        return true;
      } catch {
        return false;
      }
    }

    try {
      const audioCtx = await ensureAudioContext();
      if (!audioCtx) return false;
      const ok = playSynthEvent(audioCtx, key);
      if (ok) {
        playCount += 1;
        lastPlayedKey = key;
      }
      return ok;
    } catch {
      return false;
    }
  }

  return {
    play,
    stop: stopActiveExact,
    getActiveAssetPath: () => resolvedExactPath || EXACT_CANDIDATES[EXACT_CANDIDATES.length - 1],
    getStats: () => ({playCount, lastPlayedKey, activeAssetPath: resolvedExactPath || EXACT_CANDIDATES[EXACT_CANDIDATES.length - 1]}),
    destroy() {
      stopActiveExact();
      decodedCache.clear();
      if (ctx) {
        ctx.close?.().catch(() => {});
        ctx = null;
      }
      masterGain = null;
    }
  };
}
