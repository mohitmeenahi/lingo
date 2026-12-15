/**
 * motion-tracker.mjs — Global Cursor Intelligence Engine (Living Glass 4.0).
 * Coordinates all 5 pointer layers in a single rAF budget with zero layout thrash:
 *  - Layer A: Isolated global ambient cursor light (#ambientCursorField)
 *  - Layer B: Per-surface local specular reflection (--pointer-x / --pointer-y)
 *  - Layer C: Semantic foreground hover coordinates & parallax pan (--pan-x / --pan-y)
 *  - Layer D: Bounded 24px neighbor proximity illumination ([data-near="1"])
 *  - Layer E: Immediate pointer press compression feedback ([data-pressing="1"])
 * Automatically pauses when hidden or under prefers-reduced-motion.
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
  '.ses-act-btn',
  '.exact-toggle-pill',
  '.look-card',
  '.preset-tile',
  '.info-btn',
  '.see-all-btn',
  '.footer-privacy-link',
  '.mini-icon-btn',
  '.mini-reset',
  '.align-btn',
  '.swatch-dot',
  '.ob-switch',
  '.ghost-button',
  '.row-button',
  '.pill-cta',
  '.pill-btn',
  '.hero-cta',
  '.control-row',
  '.slider-line',
  '.exact-setting-row',
  '.ob-select',
  '.lib-sort-select',
  '.lib-text-input'
].join(',');

const SURFACE_SELECTOR = [
  '.exact-card',
  '.play-cell',
  '.look-section',
  '.status-pill',
  '.alert-banner',
  '.brand-lockup',
  '.ses-video-card',
  '.ses-progress-card',
  '.ses-stat',
  '.ses-sync-card',
  '.ses-section',
  '.saved-header-bar',
  '.saved-item',
  '.studio-monitor-card',
  '.studio-card',
  '.lib-cap-card',
  '.lib-playing-card',
  '.lib-dropzone',
  '.lib-paste-box',
  '.lib-drive-file',
  '.lib-toolbar',
  '.search-field',
  '.key-input-group',
  '.ob-modal',
  '.modal-sheet',
  '.settings-card',
  '.card',
  '.section-nav',
  '.pipe-step',
  '.ladder-box',
  '.info-card',
  '.channel-card',
  '.consent-row'
].join(',');

const PROXIMITY_PX = 24;

export function initLiquidGlassMotion({doc = globalThis.document, win = globalThis.window} = {}) {
  if (!doc || !win?.matchMedia) return {destroy() {}, refresh() {}};

  const hoverFineMq = win.matchMedia('(hover: hover) and (pointer: fine)');
  const reducedMq = win.matchMedia('(prefers-reduced-motion: reduce)');
  let rafId = 0;
  let activeTracking = false;
  let pendingX = -999;
  let pendingY = -999;
  let pendingTarget = null;
  let pointerInside = false;

  let hotInteractive = null;
  let hotSurface = null;
  let pressingEl = null;
  const nearSet = new Set();
  const rectCache = new Map();
  let cachedProbes = null;

  const isEnabled = () => hoverFineMq.matches && !reducedMq.matches;

  const getRect = (el) => {
    if (!el || !el.isConnected) return null;
    let r = rectCache.get(el);
    if (!r) {
      r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return null;
      rectCache.set(el, r);
    }
    return r;
  };

  const invalidateCache = () => {
    rectCache.clear();
    cachedProbes = null;
  };

  const clearPointerOn = (el) => {
    if (!el) return;
    el.style.removeProperty('--pointer-x');
    el.style.removeProperty('--pointer-y');
    el.style.removeProperty('--pan-x');
    el.style.removeProperty('--pan-y');
    el.style.removeProperty('--mag-x');
    el.style.removeProperty('--mag-y');
    el.removeAttribute('data-pointer-hot');
  };

  const applyPointerVars = (el, clientX, clientY) => {
    const r = getRect(el);
    if (!r) return;
    const relX = Math.max(0, Math.min(r.width, clientX - r.left));
    const relY = Math.max(0, Math.min(r.height, clientY - r.top));
    el.style.setProperty('--pointer-x', `${Math.round(relX)}px`);
    el.style.setProperty('--pointer-y', `${Math.round(relY)}px`);
    // Normalized [-1, 1] pan coords for clipped image micro-parallax & internal magnetic attraction (1-2.5px)
    const nx = ((relX / r.width) - 0.5) * 2;
    const ny = ((relY / r.height) - 0.5) * 2;
    el.style.setProperty('--pan-x', nx.toFixed(2));
    el.style.setProperty('--pan-y', ny.toFixed(2));
    el.style.setProperty('--mag-x', `${(nx * 2.2).toFixed(2)}px`);
    el.style.setProperty('--mag-y', `${(ny * 1.6).toFixed(2)}px`);
    el.setAttribute('data-pointer-hot', '1');
  };

  const clearNearSet = () => {
    for (const el of nearSet) {
      el.removeAttribute('data-near');
    }
    nearSet.clear();
  };

  const updateAmbient = (active, clientX = 0, clientY = 0) => {
    const field = doc.getElementById('ambientCursorField');
    if (!field) return;
    if (!active) {
      field.removeAttribute('data-active');
      return;
    }
    field.style.setProperty('--global-px', `${Math.round(clientX)}px`);
    field.style.setProperty('--global-py', `${Math.round(clientY)}px`);
    field.setAttribute('data-active', '1');
  };

  const getProbeCandidates = () => {
    if (cachedProbes) return cachedProbes;
    const scope = [...doc.querySelectorAll('.route-view:not([hidden]), #bottomDock, #modalBackdrop:not([hidden]), .shell')];
    const list = [];
    for (const root of scope) {
      root.querySelectorAll(`${INTERACTIVE_SELECTOR}, ${SURFACE_SELECTOR}`).forEach((el) => {
        if (!el.hidden && el.offsetParent !== null) list.push(el);
      });
    }
    cachedProbes = list;
    return list;
  };

  const flushFrame = () => {
    rafId = 0;
    if (!pointerInside || !isEnabled()) return;

    updateAmbient(true, pendingX, pendingY);

    const node = pendingTarget && typeof pendingTarget.closest === 'function' ? pendingTarget : null;
    const nextInteractive = node ? node.closest(INTERACTIVE_SELECTOR) : null;
    const nextSurface = node ? node.closest(SURFACE_SELECTOR) : null;

    if (hotInteractive && hotInteractive !== nextInteractive && hotInteractive !== nextSurface) {
      clearPointerOn(hotInteractive);
    }
    if (hotSurface && hotSurface !== nextSurface && hotSurface !== nextInteractive) {
      clearPointerOn(hotSurface);
    }

    hotInteractive = nextInteractive && !nextInteractive.disabled ? nextInteractive : null;
    hotSurface = nextSurface;

    if (hotSurface) applyPointerVars(hotSurface, pendingX, pendingY);
    if (hotInteractive && hotInteractive !== hotSurface) applyPointerVars(hotInteractive, pendingX, pendingY);

    // Layer D: bounded 24px proximity illumination
    const nextNear = new Set();
    const probes = getProbeCandidates();
    for (let i = 0; i < probes.length; i += 1) {
      const el = probes[i];
      if (el === hotInteractive || el === hotSurface) continue;
      const r = getRect(el);
      if (!r) continue;
      const dx = Math.max(r.left - pendingX, 0, pendingX - r.right);
      const dy = Math.max(r.top - pendingY, 0, pendingY - r.bottom);
      if (dx * dx + dy * dy <= PROXIMITY_PX * PROXIMITY_PX) {
        nextNear.add(el);
        if (!nearSet.has(el)) el.setAttribute('data-near', '1');
      }
    }
    for (const prev of nearSet) {
      if (!nextNear.has(prev)) prev.removeAttribute('data-near');
    }
    nearSet.clear();
    for (const el of nextNear) nearSet.add(el);
  };

  const resetAll = () => {
    pointerInside = false;
    pendingTarget = null;
    if (rafId) {
      win.cancelAnimationFrame(rafId);
      rafId = 0;
    }
    if (hotInteractive) { clearPointerOn(hotInteractive); hotInteractive = null; }
    if (hotSurface) { clearPointerOn(hotSurface); hotSurface = null; }
    if (pressingEl) { pressingEl.removeAttribute('data-pressing'); pressingEl = null; }
    clearNearSet();
    updateAmbient(false);
    invalidateCache();
  };

  const onPointerMove = (e) => {
    if (!isEnabled() || doc.hidden) return;
    if (e.pointerType && e.pointerType !== 'mouse' && e.pointerType !== 'pen') return;
    pointerInside = true;
    pendingTarget = e.target;
    pendingX = e.clientX;
    pendingY = e.clientY;
    if (!rafId) rafId = win.requestAnimationFrame(flushFrame);
  };

  const onPointerDown = (e) => {
    if (e.button && e.button !== 0) return;
    const node = e.target && typeof e.target.closest === 'function' ? e.target : null;
    const hit = node?.closest(INTERACTIVE_SELECTOR);
    if (pressingEl) pressingEl.removeAttribute('data-pressing');
    if (hit && !hit.disabled) {
      pressingEl = hit;
      hit.setAttribute('data-pressing', '1');
    }
  };

  const onPointerUp = () => {
    if (pressingEl) {
      pressingEl.removeAttribute('data-pressing');
      pressingEl = null;
    }
  };

  const onMouseLeave = (e) => {
    if (!e.relatedTarget) resetAll();
  };

  const onVisibilityOrHide = () => {
    if (doc.hidden) resetAll();
  };

  const syncListeners = () => {
    const shouldListen = isEnabled();
    if (shouldListen === activeTracking) return;
    activeTracking = shouldListen;
    if (shouldListen) {
      doc.addEventListener('pointermove', onPointerMove, {passive: true});
      doc.addEventListener('pointerdown', onPointerDown, {passive: true});
      doc.addEventListener('pointerup', onPointerUp, {passive: true});
      doc.addEventListener('pointercancel', onPointerUp, {passive: true});
      doc.addEventListener('mouseout', onMouseLeave, {passive: true});
      doc.addEventListener('scroll', invalidateCache, {passive: true, capture: true});
      doc.addEventListener('visibilitychange', onVisibilityOrHide, {passive: true});
      win.addEventListener('resize', invalidateCache, {passive: true});
      win.addEventListener('pagehide', resetAll, {passive: true});
      win.addEventListener('blur', resetAll, {passive: true});
    } else {
      resetAll();
      doc.removeEventListener('pointermove', onPointerMove);
      doc.removeEventListener('pointerdown', onPointerDown);
      doc.removeEventListener('pointerup', onPointerUp);
      doc.removeEventListener('pointercancel', onPointerUp);
      doc.removeEventListener('mouseout', onMouseLeave);
      doc.removeEventListener('scroll', invalidateCache, {capture: true});
      doc.removeEventListener('visibilitychange', onVisibilityOrHide);
      win.removeEventListener('resize', invalidateCache);
      win.removeEventListener('pagehide', resetAll);
      win.removeEventListener('blur', resetAll);
    }
  };

  hoverFineMq.addEventListener?.('change', syncListeners);
  reducedMq.addEventListener?.('change', syncListeners);
  syncListeners();

  return {
    refresh() {
      invalidateCache();
      syncListeners();
    },
    destroy() {
      resetAll();
      doc.removeEventListener('pointermove', onPointerMove);
      doc.removeEventListener('pointerdown', onPointerDown);
      doc.removeEventListener('pointerup', onPointerUp);
      doc.removeEventListener('pointercancel', onPointerUp);
      doc.removeEventListener('mouseout', onMouseLeave);
      doc.removeEventListener('scroll', invalidateCache, {capture: true});
      doc.removeEventListener('visibilitychange', onVisibilityOrHide);
      win.removeEventListener('resize', invalidateCache);
      win.removeEventListener('pagehide', resetAll);
      win.removeEventListener('blur', resetAll);
      hoverFineMq.removeEventListener?.('change', syncListeners);
      reducedMq.removeEventListener?.('change', syncListeners);
      activeTracking = false;
    }
  };
}
