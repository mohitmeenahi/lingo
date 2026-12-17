/**
 * motion-tracker.mjs — Unified Cursor Illumination, Surface Glow, Image Parallax & Pearl Bloom Engine.
 * Owns zero SVG transforms/blur filters (keeps icons vector-sharp while illuminating optical layers):
 *  - Layer A: Global Ambient Cursor Spotlight (#ambientCursorField -> --global-px / --global-py)
 *  - Layer B: Localized Glass Surface Specular (--pointer-x / --pointer-y, data-pointer-hot="1")
 *  - Layer C: Smooth Interpolated Preset Image Parallax (.look-card -> --pan-x / --pan-y, exponential lerp)
 *  - Layer D: Bounded 24px Surface Neighbor Proximity (data-near="1")
 *  - Layer E: Stable-Anchor Proximity + AI Dubbing Starlight Bloom (--pearl ONLY on AI Dubbing sparkles, data-icon-hot="1" for crisp icon motion)
 *  - Layer F: Illuminated Search proximity (data-search-near="1" within 42px)
 * Automatically pauses when idle/settled/hidden or under prefers-reduced-motion.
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
  '.ghost-button',
  '.row-button',
  '.pill-cta',
  '.pill-btn',
  '.hero-cta',
  '.control-row',
  '.exact-setting-row',
  '.ob-select',
  '.lib-sort-select',
  '.lib-text-input'
].join(',');

const SURFACE_SELECTOR = [
  '.ob-surface-lit',
  '.exact-card',
  '.play-cell',
  '.look-section',
  '.status-pill',
  '.alert-banner',
  '.brand-lockup',
  '.ses-video-card',
  '.ses-progress-card',
  '.ses-stat',
  '.ses-offset-card',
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

const SURFACE_PROXIMITY_PX = 24;
const ICON_PROXIMITY_PX = 38;
const PEARL_RADIUS_PX = 54;
const PEARL_RADIUS_SQ = PEARL_RADIUS_PX * PEARL_RADIUS_PX;
const PEARL_SIGMA_SQ_2 = 2 * 28 * 28;
const SEARCH_RADIUS_SQ = 42 * 42;
const PAN_TIME_CONSTANT_MS = 78;
const PAN_SETTLE_EPS = 0.004;

export function initLiquidGlassMotion({doc = globalThis.document, win = globalThis.window} = {}) {
  if (!doc || !win?.matchMedia) return {destroy() {}, refresh() {}};

  const hoverFineMq = win.matchMedia('(hover: hover) and (pointer: fine)');
  const reducedMq = win.matchMedia('(prefers-reduced-motion: reduce)');

  let rafId = 0;
  let lastFrameTs = 0;
  let activeTracking = false;
  let pointerInside = false;
  let pendingX = -9999;
  let pendingY = -9999;
  let pendingTarget = null;

  let hotInteractive = null;
  let hotSurface = null;
  let pressingEl = null;
  let cachedProbes = null;
  let cachedIcons = null;
  let cachedSearches = null;
  let mutationObs = null;

  const rectCache = new Map();
  const nearSet = new Set();
  const pearlMap = new Map(); // anchor -> last string value
  const activeSearchSet = new Set();
  // Map<HTMLElement, {curX, curY, targetX, targetY}>
  const panStates = new Map();

  const isEnabled = () => hoverFineMq.matches && !reducedMq.matches;

  const invalidateCache = () => {
    rectCache.clear();
    cachedProbes = null;
    cachedIcons = null;
    cachedSearches = null;
  };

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

  const clearPointerVars = (el) => {
    if (!el) return;
    el.style.removeProperty('--pointer-x');
    el.style.removeProperty('--pointer-y');
    el.style.removeProperty('--mag-x');
    el.style.removeProperty('--mag-y');
    el.removeAttribute('data-pointer-hot');
    if (el.classList?.contains('look-card')) {
      const st = panStates.get(el);
      if (st) {
        st.targetX = 0;
        st.targetY = 0;
      }
    }
  };

  const applyPointerVars = (el, clientX, clientY) => {
    const r = getRect(el);
    if (!r) return;
    const relX = Math.max(0, Math.min(r.width, clientX - r.left));
    const relY = Math.max(0, Math.min(r.height, clientY - r.top));
    el.style.setProperty('--pointer-x', `${Math.round(relX)}px`);
    el.style.setProperty('--pointer-y', `${Math.round(relY)}px`);
    const nx = Math.max(-1, Math.min(1, ((relX / r.width) - 0.5) * 2));
    const ny = Math.max(-1, Math.min(1, ((relY / r.height) - 0.5) * 2));
    el.style.setProperty('--mag-x', `${(nx * 1.6).toFixed(2)}px`);
    el.style.setProperty('--mag-y', `${(ny * 1.2).toFixed(2)}px`);
    el.setAttribute('data-pointer-hot', '1');

    if (el.classList?.contains('look-card')) {
      let st = panStates.get(el);
      if (!st) {
        st = {curX: 0, curY: 0, targetX: nx, targetY: ny};
        panStates.set(el, st);
      } else {
        st.targetX = nx;
        st.targetY = ny;
      }
    }
  };

  const getProbeCandidates = () => {
    if (cachedProbes) return cachedProbes;
    const scope = [...doc.querySelectorAll('.route-view:not([hidden]), #bottomDock, #modalBackdrop:not([hidden]), .shell, .guide-shell')];
    const list = [];
    const seen = new Set();
    for (const root of scope) {
      root.querySelectorAll(`${INTERACTIVE_SELECTOR}, ${SURFACE_SELECTOR}`).forEach((el) => {
        if (seen.has(el)) return;
        seen.add(el);
        if (!el.hidden && !el.closest('[hidden]')) list.push(el);
      });
    }
    cachedProbes = list;
    return list;
  };

  // Measure ONLY stable non-animated anchors (.ic-slot, .brand-logo, .look-card-check)
  const getVisibleIconAnchors = () => {
    if (cachedIcons) return cachedIcons;
    const scope = [...doc.querySelectorAll('.route-view:not([hidden]), #bottomDock, #modalBackdrop:not([hidden]), .shell, .guide-shell')];
    const list = [];
    const seen = new Set();
    for (const root of scope) {
      root.querySelectorAll('.ic-slot, .brand-logo, .look-card-check').forEach((anchor) => {
        if (seen.has(anchor)) return;
        seen.add(anchor);
        if (anchor.closest('[hidden]')) return;
        if (!anchor.querySelector('svg')) return;
        list.push(anchor);
      });
      // Standalone SVGs outside .ic-slot / .brand-logo (e.g. secondary pages)
      root.querySelectorAll('svg').forEach((svg) => {
        if (svg.classList.contains('ses-ring') || svg.closest('[hidden]')) return;
        if (svg.closest('.ic-slot, .brand-logo, .look-card-check')) return;
        if (seen.has(svg)) return;
        const parentBtn = svg.closest('button, a, .ob-icon-badge') || svg;
        if (parentBtn.closest('[hidden]')) return;
        seen.add(svg);
        list.push(svg);
      });
    }
    cachedIcons = list;
    return list;
  };

  const getVisibleSearches = () => {
    if (cachedSearches) return cachedSearches;
    cachedSearches = [...doc.querySelectorAll('.search-field, .key-input-group')]
      .filter((el) => !el.closest('[hidden]'));
    return cachedSearches;
  };

  const stepLookCardParallax = (dt) => {
    let anyMoving = false;
    const alpha = 1 - Math.exp(-Math.min(dt, 48) / PAN_TIME_CONSTANT_MS);
    for (const [card, st] of panStates) {
      if (!card.isConnected) {
        panStates.delete(card);
        continue;
      }
      const dx = st.targetX - st.curX;
      const dy = st.targetY - st.curY;
      if (Math.abs(dx) > PAN_SETTLE_EPS || Math.abs(dy) > PAN_SETTLE_EPS) {
        st.curX += dx * alpha;
        st.curY += dy * alpha;
        anyMoving = true;
      } else {
        st.curX = st.targetX;
        st.curY = st.targetY;
      }
      if (Math.abs(st.curX) <= PAN_SETTLE_EPS && Math.abs(st.curY) <= PAN_SETTLE_EPS && st.targetX === 0 && st.targetY === 0) {
        card.style.removeProperty('--pan-x');
        card.style.removeProperty('--pan-y');
        card.removeAttribute('data-pan-active');
        panStates.delete(card);
      } else {
        card.style.setProperty('--pan-x', st.curX.toFixed(3));
        card.style.setProperty('--pan-y', st.curY.toFixed(3));
        card.setAttribute('data-pan-active', '1');
      }
    }
    return anyMoving;
  };

  const scheduleFrame = () => {
    if (!rafId && isEnabled()) rafId = win.requestAnimationFrame(flushFrame);
  };

  const flushFrame = (now = performance.now()) => {
    rafId = 0;
    const dt = lastFrameTs ? Math.max(1, now - lastFrameTs) : 16.67;
    lastFrameTs = now;

    if (!isEnabled() || doc.hidden) return;

    if (pointerInside) {
      // Layer A: Global ambient cursor spotlight
      updateAmbient(true, pendingX, pendingY);

      // Layers B & C: Hot interactive & glass surface local illumination + pan targets
      const elTarget = pendingTarget && typeof pendingTarget.closest === 'function'
        ? pendingTarget
        : (typeof doc.elementFromPoint === 'function' ? doc.elementFromPoint(pendingX, pendingY) : null);

      const nextInteractive = elTarget?.closest?.(INTERACTIVE_SELECTOR) || null;
      const nextSurface = elTarget?.closest?.(SURFACE_SELECTOR) || null;

      if (hotInteractive && hotInteractive !== nextInteractive && hotInteractive !== nextSurface) {
        clearPointerVars(hotInteractive);
      }
      if (hotSurface && hotSurface !== nextSurface && hotSurface !== nextInteractive) {
        clearPointerVars(hotSurface);
      }

      hotInteractive = nextInteractive && !nextInteractive.disabled ? nextInteractive : null;
      hotSurface = nextSurface;

      if (hotSurface) applyPointerVars(hotSurface, pendingX, pendingY);
      if (hotInteractive && hotInteractive !== hotSurface) applyPointerVars(hotInteractive, pendingX, pendingY);

      // Layer D: Bounded 24px neighbor border/surface glow
      const nextNear = new Set();
      const probes = getProbeCandidates();
      for (let i = 0; i < probes.length; i += 1) {
        const el = probes[i];
        if (el === hotInteractive || el === hotSurface) continue;
        const r = getRect(el);
        if (!r) continue;
        const dx = Math.max(r.left - pendingX, 0, pendingX - r.right);
        const dy = Math.max(r.top - pendingY, 0, pendingY - r.bottom);
        if (dx * dx + dy * dy <= SURFACE_PROXIMITY_PX * SURFACE_PROXIMITY_PX) {
          nextNear.add(el);
          if (!nearSet.has(el)) el.setAttribute('data-near', '1');
        }
      }
      for (const prev of nearSet) {
        if (!nextNear.has(prev)) prev.removeAttribute('data-near');
      }
      nearSet.clear();
      for (const el of nextNear) nearSet.add(el);

      // Layer E: Stable-anchor icon proximity motion + AI Dubbing Starlight Bloom exception
      const icons = getVisibleIconAnchors();
      const nextPearl = new Map();
      const labelHover = elTarget?.closest?.('.play-label-wrap');
      const iconHoverRadiusSq = ICON_PROXIMITY_PX * ICON_PROXIMITY_PX;
      for (let i = 0; i < icons.length; i += 1) {
        const anchor = icons[i];
        const r = getRect(anchor);
        if (!r) continue;
        const cx = r.left + r.width * 0.5;
        const cy = r.top + r.height * 0.5;
        const dx = pendingX - cx;
        const dy = pendingY - cy;
        const d2 = dx * dx + dy * dy;
        const directLabel = labelHover && anchor.closest?.('.play-label-wrap') === labelHover;
        const isDubStar = Boolean(anchor.dataset?.icon === 'sparkles' && anchor.closest?.('.play-cell'));
        const maxSq = isDubStar ? PEARL_RADIUS_SQ : iconHoverRadiusSq;
        if (d2 <= maxSq || directLabel) {
          const inf = directLabel ? Math.max(Math.exp(-d2 / PEARL_SIGMA_SQ_2), 0.78) : Math.exp(-d2 / PEARL_SIGMA_SQ_2);
          const hot = directLabel || d2 <= iconHoverRadiusSq;
          const val = isDubStar ? inf.toFixed(3) : (hot ? '1' : '0');
          if (isDubStar || hot) {
            nextPearl.set(anchor, val);
            if (isDubStar && pearlMap.get(anchor) !== val) {
              anchor.style.setProperty('--pearl', val);
              anchor.setAttribute('data-pearl-hot', '1');
            }
            if (hot) anchor.setAttribute('data-icon-hot', '1');
            else anchor.removeAttribute('data-icon-hot');
          }
        }
      }
      for (const prev of pearlMap.keys()) {
        if (!nextPearl.has(prev)) {
          prev.style.removeProperty('--pearl');
          prev.removeAttribute('data-pearl-hot');
          prev.removeAttribute('data-icon-hot');
        }
      }
      pearlMap.clear();
      for (const [k, v] of nextPearl) pearlMap.set(k, v);

      // Layer F: Illuminated Search proximity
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
    }

    // Continue rAF only while look-card parallax needs settling
    if (stepLookCardParallax(dt)) {
      scheduleFrame();
    } else {
      lastFrameTs = 0;
    }
  };

  const resetAll = () => {
    pointerInside = false;
    pendingTarget = null;
    lastFrameTs = 0;
    if (rafId) {
      win.cancelAnimationFrame(rafId);
      rafId = 0;
    }
    if (hotInteractive) { clearPointerVars(hotInteractive); hotInteractive = null; }
    if (hotSurface) { clearPointerVars(hotSurface); hotSurface = null; }
    if (pressingEl) {
      pressingEl.removeAttribute('data-pressing');
      pressingEl = null;
    }
    for (const el of nearSet) el.removeAttribute('data-near');
    nearSet.clear();
    for (const prev of pearlMap.keys()) {
      prev.style.removeProperty('--pearl');
      prev.removeAttribute('data-pearl-hot');
      prev.removeAttribute('data-icon-hot');
    }
    pearlMap.clear();
    for (const s of activeSearchSet) s.removeAttribute('data-search-near');
    activeSearchSet.clear();
    for (const card of panStates.keys()) {
      card.style.removeProperty('--pan-x');
      card.style.removeProperty('--pan-y');
      card.removeAttribute('data-pan-active');
    }
    panStates.clear();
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
    scheduleFrame();
  };

  const onPointerDown = (e) => {
    if (e.button && e.button !== 0) return;
    const node = e.target && typeof e.target.closest === 'function' ? e.target : null;
    const hit = node?.closest?.(INTERACTIVE_SELECTOR);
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

  const onScrollOrLayout = () => {
    invalidateCache();
    if (pointerInside && isEnabled()) {
      pendingTarget = typeof doc.elementFromPoint === 'function' ? doc.elementFromPoint(pendingX, pendingY) : null;
      scheduleFrame();
    }
  };

  // Color, shadow, and opacity transitions do not move hit boxes. Invalidating
  // on every transitionend forced a full getBoundingClientRect pass after
  // each silk animation while the pointer was moving.
  const onLayoutTransitionEnd = (event) => {
    const prop = event?.propertyName || '';
    if (prop !== 'transform' && prop !== 'width' && prop !== 'height' && prop !== 'top' && prop !== 'left') return;
    invalidateCache();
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
      doc.addEventListener('scroll', onScrollOrLayout, {passive: true, capture: true});
      doc.addEventListener('transitionend', onLayoutTransitionEnd, {passive: true});
      doc.addEventListener('visibilitychange', onVisibilityOrHide, {passive: true});
      win.addEventListener('resize', onScrollOrLayout, {passive: true});
      win.addEventListener('pagehide', resetAll, {passive: true});
      win.addEventListener('blur', resetAll, {passive: true});
      if (typeof win.MutationObserver === 'function' && doc.body) {
        mutationObs = new win.MutationObserver(() => { invalidateCache(); });
        mutationObs.observe(doc.body, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ['hidden']
        });
      }
    } else {
      resetAll();
      doc.removeEventListener('pointermove', onPointerMove);
      doc.removeEventListener('pointerdown', onPointerDown);
      doc.removeEventListener('pointerup', onPointerUp);
      doc.removeEventListener('pointercancel', onPointerUp);
      doc.removeEventListener('mouseout', onMouseLeave);
      doc.removeEventListener('scroll', onScrollOrLayout, {capture: true});
      doc.removeEventListener('transitionend', onLayoutTransitionEnd);
      doc.removeEventListener('visibilitychange', onVisibilityOrHide);
      win.removeEventListener('resize', onScrollOrLayout);
      win.removeEventListener('pagehide', resetAll);
      win.removeEventListener('blur', resetAll);
      mutationObs?.disconnect();
      mutationObs = null;
    }
  };

  hoverFineMq.addEventListener?.('change', syncListeners);
  reducedMq.addEventListener?.('change', syncListeners);
  syncListeners();

  return {
    refresh() {
      invalidateCache();
      syncListeners();
      if (pointerInside && isEnabled()) scheduleFrame();
    },
    destroy() {
      resetAll();
      doc.removeEventListener('pointermove', onPointerMove);
      doc.removeEventListener('pointerdown', onPointerDown);
      doc.removeEventListener('pointerup', onPointerUp);
      doc.removeEventListener('pointercancel', onPointerUp);
      doc.removeEventListener('mouseout', onMouseLeave);
      doc.removeEventListener('scroll', onScrollOrLayout, {capture: true});
      doc.removeEventListener('transitionend', onLayoutTransitionEnd);
      doc.removeEventListener('visibilitychange', onVisibilityOrHide);
      win.removeEventListener('resize', onScrollOrLayout);
      win.removeEventListener('pagehide', resetAll);
      win.removeEventListener('blur', resetAll);
      mutationObs?.disconnect();
      mutationObs = null;
      hoverFineMq.removeEventListener?.('change', syncListeners);
      reducedMq.removeEventListener?.('change', syncListeners);
      activeTracking = false;
    }
  };
}
