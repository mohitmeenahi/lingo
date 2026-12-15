/**
 * photon-flash.mjs — Reusable Photon Flash Optical Navigation Primitive (Living Glass 4.2).
 * Extracted and generalized from the signature Live Telemetry <-> Saved Captions light sweep.
 * Supports bidirectional optical beams (direction: +1 forward / -1 reverse), varying intensities
 * ('major' | 'tab' | 'subtle'), overlapping ghost outgoing handoff (zero blank frames),
 * mid-flight interruption cleanup, and prefers-reduced-motion equivalents.
 */

const EASE_ENTER = 'cubic-bezier(0.16, 1, 0.3, 1)';
const EASE_SMOOTH = 'cubic-bezier(0.22, 1, 0.36, 1)';

const INTENSITY_CONFIG = {
  major: {
    duration: 295,
    peakOpacity: 0.96,
    skewDeg: 13,
    beamWidth: '88%'
  },
  tab: {
    duration: 235,
    peakOpacity: 0.90,
    skewDeg: 12,
    beamWidth: '78%'
  },
  subtle: {
    duration: 210,
    peakOpacity: 0.62,
    skewDeg: 11,
    beamWidth: '72%'
  }
};

function setVar(el, prop, value) {
  if (!el?.style || !value) return;
  if (typeof el.style.setProperty === 'function') el.style.setProperty(prop, value);
  else el.style[prop] = value;
}

export function createPhotonFlash({
  shellEl,
  getToken,
  trackAnimation,
  registerOverlay,
  unregisterOverlay,
  prefersReduced
} = {}) {
  function spawnOpticalBeam({
    direction = 1,
    accent = 'rgba(103, 217, 255, 0.34)',
    coreColor = 'rgba(218, 244, 255, 0.56)',
    intensity = 'tab',
    durationOverride = 0
  } = {}) {
    if (!shellEl || prefersReduced?.()) return null;
    const cfg = INTENSITY_CONFIG[intensity] || INTENSITY_CONFIG.tab;
    const duration = durationOverride || cfg.duration;
    const token = getToken?.() ?? 0;

    const veil = document.createElement('div');
    veil.className = `route-sweep-veil photon-flash-veil is-${intensity}`;
    veil.setAttribute('aria-hidden', 'true');
    setVar(veil, '--sweep-color', accent);
    setVar(veil, '--sweep-core', coreColor);

    const startX = direction >= 0 ? '-88%' : '118%';
    const midX = direction >= 0 ? '14%' : '-14%';
    const endX = direction >= 0 ? '118%' : '-88%';
    const skew = direction >= 0 ? -cfg.skewDeg : cfg.skewDeg;

    shellEl.appendChild(veil);
    registerOverlay?.(veil);

    const anim = veil.animate([
      {transform: `translate3d(${startX}, 0, 0) skewX(${skew}deg)`, opacity: 0},
      {transform: `translate3d(${midX}, 0, 0) skewX(${skew}deg)`, opacity: cfg.peakOpacity, offset: 0.36},
      {transform: `translate3d(${endX}, 0, 0) skewX(${skew}deg)`, opacity: 0}
    ], {duration, easing: EASE_ENTER, fill: 'forwards'});

    trackAnimation?.(anim);
    anim.finished.then(() => {
      if ((getToken?.() ?? 0) === token && veil.isConnected) {
        veil.remove();
        unregisterOverlay?.(veil);
      }
    }).catch(() => {});

    return veil;
  }

  function spawnOutgoingGhost(fromEl, {
    scrollHostEl,
    scrollOffset = 0,
    direction = 1,
    distance = 18,
    duration = 125
  } = {}) {
    if (!scrollHostEl || !fromEl || prefersReduced?.() || typeof fromEl.cloneNode !== 'function') return null;
    if (typeof document.createElement !== 'function') return null;

    const layer = document.createElement('div');
    layer.className = 'photon-ghost-layer';
    layer.setAttribute('aria-hidden', 'true');
    const clone = fromEl.cloneNode(true);
    clone.hidden = false;
    clone.removeAttribute('id');
    clone.querySelectorAll?.('[id]')?.forEach((node) => node.removeAttribute('id'));
    clone.style.transform = scrollOffset ? `translate3d(0, -${Math.round(scrollOffset)}px, 0)` : '';
    layer.appendChild(clone);

    const host = shellEl || scrollHostEl;
    host.appendChild(layer);
    registerOverlay?.(layer);
    const token = getToken?.() ?? 0;

    const exitShift = -direction * distance;
    const anim = layer.animate([
      {opacity: 0.96, transform: 'translate3d(0, 0, 0) scale(1)'},
      {opacity: 0, transform: `translate3d(${exitShift}px, 0, 0) scale(0.986)`}
    ], {duration, easing: EASE_SMOOTH, fill: 'forwards'});

    trackAnimation?.(anim);
    anim.finished.then(() => {
      if ((getToken?.() ?? 0) === token && layer.isConnected) {
        layer.remove();
        unregisterOverlay?.(layer);
      }
    }).catch(() => {});

    return layer;
  }

  function pulseTargetIcon(btnEl, {color = '#67d9ff', shadow = 'rgba(87, 202, 255, 0.72)'} = {}) {
    const svg = btnEl?.querySelector?.('svg');
    if (!svg || typeof svg.animate !== 'function' || prefersReduced?.()) return null;
    const anim = svg.animate([
      {transform: 'scale(1)', filter: `drop-shadow(0 0 0px ${shadow})`},
      {transform: 'scale(1.22)', filter: `drop-shadow(0 0 9px ${shadow})`, color, offset: 0.45},
      {transform: 'scale(1)', filter: `drop-shadow(0 0 2px ${shadow})`}
    ], {duration: 310, easing: EASE_ENTER});
    trackAnimation?.(anim);
    return anim;
  }

  function runMajorTransition({
    fromEl,
    toEl,
    scrollHostEl,
    scrollOffset = 0,
    direction = 1,
    accent = 'rgba(87, 202, 255, 0.34)',
    coreColor = 'rgba(218, 244, 255, 0.56)',
    targetDockBtn = null,
    intensity = 'major'
  } = {}) {
    if (prefersReduced?.()) {
      if (toEl && typeof toEl.animate === 'function') {
        trackAnimation?.(toEl.animate([{opacity: 0.45}, {opacity: 1}], {duration: 90, easing: 'ease-out'}));
      }
      return;
    }

    if (fromEl) {
      spawnOutgoingGhost(fromEl, {
        scrollHostEl,
        scrollOffset,
        direction,
        distance: 18,
        duration: 120
      });
    }

    spawnOpticalBeam({direction, accent, coreColor, intensity});

    if (toEl && typeof toEl.animate === 'function') {
      const enterX = direction * 22;
      trackAnimation?.(toEl.animate([
        {opacity: 0.04, transform: `translate3d(${enterX}px, 0, 0) scale(0.985)`},
        {opacity: 1, transform: 'translate3d(0, 0, 0) scale(1)'}
      ], {duration: 280, delay: 20, easing: EASE_ENTER, fill: 'backwards'}));
    }

    if (targetDockBtn) {
      pulseTargetIcon(targetDockBtn, {color: coreColor});
    }
  }

  return {
    spawnOpticalBeam,
    spawnOutgoingGhost,
    pulseTargetIcon,
    runMajorTransition
  };
}
