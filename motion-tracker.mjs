/**
 * motion-tracker.mjs — Local pointer-following Liquid Glass specular highlight.
 * Zero layout thrashing: tracks at most once per animation frame via rAF, updates
 * `--pointer-x` / `--pointer-y` strictly on the hovered interactive surface, and
 * respects `(hover: hover) and (pointer: fine)` and `(prefers-reduced-motion: reduce)`.
 */

const INTERACTIVE_SELECTOR = [
  '.lingo-interactive',
  '.ob-primary',
  '.ob-pill-glass',
  '.ob-circle-btn',
  '.mini-glass-btn',
  '.shortcut-card',
  '.set-row',
  '.dock-item',
  '.subtab-btn',
  '.studio-tab',
  '.modal-option',
  '.saved-row',
  '.lib-saved-card',
  '.ses-chip',
  '.exact-toggle-pill',
  '.ghost-button',
  '.row-button',
  '.pill-cta'
].join(',');

const EXCLUDED_SELECTOR = '.look-card, .brand-logo, #homeStatusPill';

export function initLiquidGlassMotion({doc = globalThis.document, win = globalThis.window} = {}) {
  if (!doc || !win?.matchMedia) return {destroy() {}, refresh() {}};

  const hoverFineMq = win.matchMedia('(hover: hover) and (pointer: fine)');
  const reducedMq = win.matchMedia('(prefers-reduced-motion: reduce)');
  let rafId = 0;
  let activeEl = null;
  let pendingX = 0;
  let pendingY = 0;
  let pendingEl = null;
  let activeTracking = false;

  const clearPointerVars = (el) => {
    if (!el) return;
    el.style.removeProperty('--pointer-x');
    el.style.removeProperty('--pointer-y');
    el.removeAttribute('data-pointer-hot');
  };

  const cancelFrame = () => {
    if (rafId) {
      win.cancelAnimationFrame(rafId);
      rafId = 0;
    }
    pendingEl = null;
  };

  const resetCurrent = () => {
    cancelFrame();
    if (activeEl) {
      clearPointerVars(activeEl);
      activeEl = null;
    }
  };

  const isEnabled = () => hoverFineMq.matches && !reducedMq.matches;

  const resolveTarget = (rawTarget) => {
    const node = rawTarget && typeof rawTarget.closest === 'function' ? rawTarget : null;
    if (!node) return null;
    if (node.closest(EXCLUDED_SELECTOR)) return null;
    const hit = node.closest(INTERACTIVE_SELECTOR);
    if (!hit) return null;
    if (hit.disabled || hit.getAttribute('aria-disabled') === 'true') return null;
    return hit;
  };

  const flushFrame = () => {
    rafId = 0;
    const target = pendingEl;
    pendingEl = null;
    if (!target || !target.isConnected) return;
    if (activeEl && activeEl !== target) clearPointerVars(activeEl);
    activeEl = target;
    const rect = target.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const relX = Math.max(0, Math.min(rect.width, pendingX - rect.left));
    const relY = Math.max(0, Math.min(rect.height, pendingY - rect.top));
    target.style.setProperty('--pointer-x', `${Math.round(relX)}px`);
    target.style.setProperty('--pointer-y', `${Math.round(relY)}px`);
    target.setAttribute('data-pointer-hot', '1');
  };

  const onPointerMove = (e) => {
    if (!isEnabled() || doc.hidden) return;
    if (e.pointerType && e.pointerType !== 'mouse' && e.pointerType !== 'pen') return;
    const hit = resolveTarget(e.target);
    if (!hit) {
      resetCurrent();
      return;
    }
    pendingEl = hit;
    pendingX = e.clientX;
    pendingY = e.clientY;
    if (!rafId) {
      rafId = win.requestAnimationFrame(flushFrame);
    }
  };

  const onPointerOut = (e) => {
    if (!activeEl) return;
    const related = e.relatedTarget;
    if (!related || !activeEl.contains(related)) {
      const next = resolveTarget(related);
      if (next !== activeEl) {
        resetCurrent();
      }
    }
  };

  const onVisibilityOrHide = () => {
    if (doc.hidden) resetCurrent();
  };

  const syncListeners = () => {
    const shouldListen = isEnabled();
    if (shouldListen === activeTracking) return;
    activeTracking = shouldListen;
    if (shouldListen) {
      doc.addEventListener('pointermove', onPointerMove, {passive: true});
      doc.addEventListener('pointerout', onPointerOut, {passive: true});
      doc.addEventListener('pointercancel', resetCurrent, {passive: true});
      doc.addEventListener('visibilitychange', onVisibilityOrHide, {passive: true});
      win.addEventListener('pagehide', resetCurrent, {passive: true});
      win.addEventListener('blur', resetCurrent, {passive: true});
    } else {
      resetCurrent();
      doc.removeEventListener('pointermove', onPointerMove);
      doc.removeEventListener('pointerout', onPointerOut);
      doc.removeEventListener('pointercancel', resetCurrent);
      doc.removeEventListener('visibilitychange', onVisibilityOrHide);
      win.removeEventListener('pagehide', resetCurrent);
      win.removeEventListener('blur', resetCurrent);
    }
  };

  hoverFineMq.addEventListener?.('change', syncListeners);
  reducedMq.addEventListener?.('change', syncListeners);
  syncListeners();

  return {
    refresh() {
      syncListeners();
    },
    destroy() {
      resetCurrent();
      doc.removeEventListener('pointermove', onPointerMove);
      doc.removeEventListener('pointerout', onPointerOut);
      doc.removeEventListener('pointercancel', resetCurrent);
      doc.removeEventListener('visibilitychange', onVisibilityOrHide);
      win.removeEventListener('pagehide', resetCurrent);
      win.removeEventListener('blur', resetCurrent);
      hoverFineMq.removeEventListener?.('change', syncListeners);
      reducedMq.removeEventListener?.('change', syncListeners);
      activeTracking = false;
    }
  };
}
