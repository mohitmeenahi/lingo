/**
 * motion-tracker.mjs — Centralized Cursor Proximity & Pearl Bloom Engine (Lingo Project Silk).
 * Drives in one shared rAF pass (cached geometry, zero layout thrash):
 *   1. Universal Pearl Bloom (`--pearl` 0..1 within 58px radius around every visible SVG icon)
 *   2. Illuminated Search (`[data-search-hot="1"]` within 42px of `.search-field`)
 *   3. Tactile press tracking (`[data-pressing="1"]`)
 *   4. Preserved restrained pointer surface coordinate vars (`--pointer-x` / `--pointer-y`)
 *      where existing glass highlights use them without inventing new card tilt/aurora rewrites.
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
  '.exact-setting-row'
].join(',');

const PEARL_RADIUS_PX = 58;
const PEARL_RADIUS_SQ = PEARL_RADIUS_PX * PEARL_RADIUS_PX;
const PEARL_SIGMA_SQ_2 = 2 * 36 * 36;
const SEARCH_RADIUS_SQ = 42 * 42;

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

  let pressingEl = null;
  let cachedIcons = null;
  let cachedSearches = null;
  const rectCache = new Map();
  const activePearlSet = new Set();
  const activeSearchSet = new Set();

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
    cachedIcons = null;
    cachedSearches = null;
  };

  const getVisibleIcons = () => {
    if (cachedIcons) return cachedIcons;
    const scope = [...doc.querySelectorAll('.route-view:not([hidden]), #bottomDock, #modalBackdrop:not([hidden]), .shell, .guide-shell')];
    const list = [];
    const seen = new Set();
    for (const root of scope) {
      root.querySelectorAll('svg').forEach((svg) => {
        if (seen.has(svg)) return;
        seen.add(svg);
        if (svg.classList.contains('ses-ring') || svg.closest('[hidden]')) return;
        const host = svg.closest('.ic-slot, .ob-icon-badge, .dock-item, .brand-logo') || svg;
        if (host.offsetParent !== null) list.push(svg);
      });
    }
    cachedIcons = list;
    return list;
  };

  const getVisibleSearches = () => {
    if (cachedSearches) return cachedSearches;
    cachedSearches = [...doc.querySelectorAll('.search-field, .key-input-group')].filter((el) => !el.closest('[hidden]') && el.offsetParent !== null);
    return cachedSearches;
  };

  const clearPearl = (svg) => {
    svg.style.removeProperty('--pearl');
    svg.removeAttribute('data-pearl-hot');
  };

  const resetAll = () => {
    pointerInside = false;
    pendingTarget = null;
    if (rafId) {
      win.cancelAnimationFrame(rafId);
      rafId = 0;
    }
    for (const svg of activePearlSet) clearPearl(svg);
    activePearlSet.clear();
    for (const s of activeSearchSet) s.removeAttribute('data-search-near');
    activeSearchSet.clear();
    if (pressingEl) {
      pressingEl.removeAttribute('data-pressing');
      pressingEl = null;
    }
    const af = doc.getElementById('ambientCursorField');
    af?.removeAttribute('data-active');
    invalidateCache();
  };

  const flushFrame = () => {
    rafId = 0;
    if (!pointerInside || !isEnabled()) return;

    // 1. Universal Pearl Bloom (distance-based optical core + 3-layer drop-shadow + 1.2px lift)
    const icons = getVisibleIcons();
    const nextPearl = new Set();
    for (let i = 0; i < icons.length; i += 1) {
      const svg = icons[i];
      const r = getRect(svg);
      if (!r) continue;
      const cx = r.left + r.width * 0.5;
      const cy = r.top + r.height * 0.5;
      const dx = pendingX - cx;
      const dy = pendingY - cy;
      const d2 = dx * dx + dy * dy;
      if (d2 <= PEARL_RADIUS_SQ) {
        const inf = Math.exp(-d2 / PEARL_SIGMA_SQ_2);
        if (inf >= 0.08) {
          nextPearl.add(svg);
          svg.style.setProperty('--pearl', inf.toFixed(3));
          svg.setAttribute('data-pearl-hot', '1');
        }
      }
    }
    for (const prev of activePearlSet) {
      if (!nextPearl.has(prev)) clearPearl(prev);
    }
    activePearlSet.clear();
    for (const svg of nextPearl) activePearlSet.add(svg);

    // 2. Illuminated Search & Input proximity border highlight
    const searches = getVisibleSearches();
    const nextSearch = new Set();
    for (let i = 0; i < searches.length; i += 1) {
      const box = searches[i];
      const r = getRect(box);
      if (!r) continue;
      const dx = Math.max(r.left - pendingX, 0, pendingX - r.right);
      const dy = Math.max(r.top - pendingY, 0, pendingY - r.bottom);
      if (dx * dx + dy * dy <= SEARCH_RADIUS_SQ) {
        nextSearch.add(box);
        if (!activeSearchSet.has(box)) box.setAttribute('data-search-near', '1');
      }
    }
    for (const prev of activeSearchSet) {
      if (!nextSearch.has(prev)) prev.removeAttribute('data-search-near');
    }
    activeSearchSet.clear();
    for (const s of nextSearch) activeSearchSet.add(s);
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
