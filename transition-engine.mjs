/**
 * transition-engine.mjs — Project Silk Route, Shared-Element & Tab Transition Coordinator.
 * - Silk Flow (~520ms): coordinated simultaneous cross-motion for Home <-> Session <-> Settings
 * - Container Transform (~580ms open / ~540ms close): spatially continuous expansion & reverse contraction
 * - Floating Capsule (~420ms): single uninterrupted Liquid Glass pill across segmented tab bars
 * 100% interruptible mid-flight with zero orphan nodes or stuck visibility.
 */

const SILK_EASE = 'cubic-bezier(0.22, 1, 0.36, 1)';
const SILK_SHARED_EASE = 'cubic-bezier(0.65, 0, 0.35, 1)';
const LIQUID_CAPSULE_EASE = 'cubic-bezier(0.45, 0, 0.22, 1)';
const SILK_FLOW_MS = 520;
const SILK_CONTAINER_OPEN_MS = 580;
const SILK_CONTAINER_CLOSE_MS = 540;
const SILK_CAPSULE_MS = 420;
const LIQUID_CAPSULE_MS = 560;
const SILK_TAB_CONTENT_MS = 320;

const DOCK_INDEX = {
  home: 0,
  session: 1,
  settings: 2
};

export function syncFloatingCapsule(tablistEl, { immediate = false } = {}) {
  if (!tablistEl || typeof tablistEl.querySelector !== 'function') return null;
  const isLiquid = tablistEl.dataset?.liquidCapsule === '1';
  const activeBtn = tablistEl.querySelector('.studio-tab.active, .subtab-btn.active, .dock-item.active, [aria-selected="true"], [aria-current="page"]')
    || (tablistEl.id === 'bottomDock' ? tablistEl.querySelector('.dock-item[data-route="home"]') : null);
  if (!activeBtn) return null;

  let capsule = tablistEl.querySelector(':scope > .dock-indicator, :scope > .floating-capsule');
  const firstMount = !capsule;
  if (!capsule) {
    capsule = document.createElement('span');
    capsule.className = 'floating-capsule';
    capsule.setAttribute('aria-hidden', 'true');
    const fill = document.createElement('span');
    fill.className = 'floating-capsule-fill';
    fill.setAttribute('aria-hidden', 'true');
    capsule.appendChild(fill);
    tablistEl.prepend(capsule);
  } else if (!capsule.querySelector('.floating-capsule-fill')) {
    const fill = document.createElement('span');
    fill.className = 'floating-capsule-fill';
    fill.setAttribute('aria-hidden', 'true');
    capsule.appendChild(fill);
  }

  const tr = tablistEl.getBoundingClientRect?.();
  const br = activeBtn.getBoundingClientRect?.();
  const hasRects = tr && br && br.width > 0 && br.height > 0;
  let left = activeBtn.offsetLeft || 0;
  let top = activeBtn.offsetTop || 0;
  let width = activeBtn.offsetWidth || 0;
  let height = activeBtn.offsetHeight || 0;
  if (hasRects) {
    const cs = globalThis.getComputedStyle?.(tablistEl);
    const bl = parseFloat(cs?.borderLeftWidth || '0') || 0;
    const bt = parseFloat(cs?.borderTopWidth || '0') || 0;
    left = br.left - tr.left - bl;
    top = br.top - tr.top - bt;
    width = br.width;
    height = br.height;
  }
  if (width <= 0 || height <= 0) {
    delete tablistEl.dataset.capsuleReady;
    if (typeof globalThis.requestAnimationFrame === 'function' && !tablistEl._capsuleRetryRaf) {
      tablistEl._capsuleRetryRaf = globalThis.requestAnimationFrame(() => {
        tablistEl._capsuleRetryRaf = 0;
        if (tablistEl.isConnected && activeBtn.offsetWidth > 0) {
          syncFloatingCapsule(tablistEl, { immediate: true });
        }
      });
    }
    return capsule;
  }

  const shouldSnap = immediate || (firstMount && capsule.dataset.positioned !== '1') || capsule.dataset.positioned !== '1';
  if (shouldSnap) capsule.dataset.immediate = '1';
  else delete capsule.dataset.immediate;

  const prevLeft = Number.parseFloat(capsule.dataset.targetLeft ?? '');
  const travel = Number.isFinite(prevLeft) ? Math.abs(left - prevLeft) : 0;

  tablistEl.dataset.capsuleReady = '1';
  capsule.style.width = `${width}px`;
  capsule.style.height = `${height}px`;
  capsule.style.transform = `translate3d(${left}px, ${top}px, 0)`;
  capsule.dataset.targetLeft = String(left);
  capsule.dataset.positioned = '1';

  const fillEl = capsule.querySelector('.floating-capsule-fill');
  if (!shouldSnap && travel > 8 && typeof fillEl?.animate === 'function' && !globalThis.window?.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches) {
    try {
      capsule._fillAnim?.cancel();
      const stretchScale = isLiquid
        ? (travel > width * 1.35 ? 1.12 : 1.09)
        : 1.045;
      capsule._fillAnim = fillEl.animate([
        { transform: 'scaleX(1)' },
        { transform: `scaleX(${stretchScale})`, offset: 0.36 },
        { transform: 'scaleX(1)' }
      ], {
        duration: isLiquid ? LIQUID_CAPSULE_MS : SILK_CAPSULE_MS,
        easing: isLiquid ? LIQUID_CAPSULE_EASE : SILK_EASE
      });
    } catch {}
  } else if (shouldSnap) {
    try { capsule._fillAnim?.cancel(); } catch {}
  }

  if (shouldSnap) {
    void capsule.offsetWidth;
    delete capsule.dataset.immediate;
  }
  return capsule;
}

export function syncAllFloatingCapsules(rootEl = globalThis.document, { immediate = false } = {}) {
  if (!rootEl || typeof rootEl.querySelectorAll !== 'function') return;
  rootEl.querySelectorAll('.studio-tabs, .subtabs, [data-liquid-capsule="1"]').forEach((list) => syncFloatingCapsule(list, { immediate }));
}

export function createTransitionEngine({
  shellEl,
  scrollerEl,
  reducedMotionMq = globalThis.window?.matchMedia?.('(prefers-reduced-motion: reduce)')
} = {}) {
  let navToken = 0;
  let activeAnimations = [];
  let activeOverlays = [];
  let activeResetters = [];
  const scrollMemory = new Map();

  const prefersReduced = () => Boolean(reducedMotionMq?.matches);

  function flushExitStates() {
    const resets = activeResetters.splice(0);
    for (const fn of resets) {
      try { fn(); } catch {}
    }
  }

  function cleanupOverlays() {
    for (const el of activeOverlays) {
      try { el.remove(); } catch {}
    }
    activeOverlays = [];
  }

  function cancelActive() {
    navToken += 1;
    for (const anim of activeAnimations) {
      try { anim.cancel(); } catch {}
    }
    activeAnimations = [];
    cleanupOverlays();
    flushExitStates();
  }

  function trackAnimation(anim) {
    if (!anim) return null;
    activeAnimations.push(anim);
    const cleanup = () => {
      activeAnimations = activeAnimations.filter((a) => a !== anim);
    };
    anim.finished.then(cleanup, cleanup);
    return anim;
  }

  function clampRect(rect, containerRect) {
    return {
      left: rect.left - containerRect.left,
      top: rect.top - containerRect.top,
      width: Math.max(40, rect.width),
      height: Math.max(36, rect.height)
    };
  }

  function prepareExitingView(fromEl, prevScrollOffset, viewportHeight, toEl, token) {
    if (!fromEl || !fromEl.classList) return () => {};
    fromEl.hidden = false;
    fromEl.classList.add('is-exiting-route');
    const clampedH = Math.max(200, Math.round(viewportHeight - 20));
    fromEl.style.height = `${clampedH}px`;
    if (prevScrollOffset > 0) {
      try { fromEl.scrollTop = prevScrollOffset; } catch {}
    }
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      fromEl.classList.remove('is-exiting-route');
      fromEl.classList.remove('is-reverse-container');
      fromEl.style.removeProperty('height');
      fromEl.style.removeProperty('transform-origin');
      fromEl.style.removeProperty('border-radius');
      fromEl.style.removeProperty('transform');
      fromEl.style.removeProperty('opacity');
      if (fromEl !== toEl) {
        fromEl.hidden = true;
      }
      void token;
    };
    activeResetters.push(cleanup);
    return cleanup;
  }

  function spawnContainerProxy(fromRect, toRect, {
    duration = SILK_CONTAINER_OPEN_MS,
    reverse = false,
    fromRadius = '16px',
    toRadius = '14px',
    token
  } = {}) {
    if (!shellEl || !fromRect || !toRect) return;
    const proxy = document.createElement('div');
    proxy.className = reverse ? 'silk-container-proxy is-reverse-proxy' : 'silk-container-proxy';
    proxy.setAttribute('aria-hidden', 'true');
    proxy.style.transformOrigin = 'top left';

    const base = reverse ? fromRect : toRect;
    const end = reverse ? toRect : fromRect;
    proxy.style.left = `${Math.round(base.left)}px`;
    proxy.style.top = `${Math.round(base.top)}px`;
    proxy.style.width = `${Math.round(base.width)}px`;
    proxy.style.height = `${Math.round(base.height)}px`;

    const dx = end.left - base.left;
    const dy = end.top - base.top;
    const sx = Math.max(0.22, Math.min(1.5, end.width / Math.max(1, base.width)));
    const sy = Math.max(0.10, Math.min(1.5, end.height / Math.max(1, base.height)));

    const startTransform = reverse
      ? 'translate3d(0, 0, 0) scale(1, 1)'
      : `translate3d(${dx.toFixed(1)}px, ${dy.toFixed(1)}px, 0) scale(${sx.toFixed(3)}, ${sy.toFixed(3)})`;
    const endTransform = reverse
      ? `translate3d(${dx.toFixed(1)}px, ${dy.toFixed(1)}px, 0) scale(${sx.toFixed(3)}, ${sy.toFixed(3)})`
      : 'translate3d(0, 0, 0) scale(1, 1)';

    shellEl.appendChild(proxy);
    activeOverlays.push(proxy);

    if (typeof proxy.animate !== 'function') return;
    const frames = reverse
      ? [
          { transform: startTransform, borderRadius: toRadius, opacity: 0.96, offset: 0 },
          { transform: endTransform, borderRadius: fromRadius, opacity: 0.86, offset: 0.74 },
          { transform: endTransform, borderRadius: fromRadius, opacity: 0, offset: 1 }
        ]
      : [
          { transform: startTransform, borderRadius: fromRadius, opacity: 0.92, offset: 0 },
          { transform: endTransform, borderRadius: toRadius, opacity: 0.45, offset: 0.65 },
          { transform: endTransform, borderRadius: toRadius, opacity: 0, offset: 1 }
        ];
    const anim = proxy.animate(frames, { duration, easing: reverse ? SILK_SHARED_EASE : SILK_EASE });

    trackAnimation(anim);
    anim.finished.then(() => {
      if (navToken === token && proxy.isConnected) {
        proxy.remove();
        activeOverlays = activeOverlays.filter((p) => p !== proxy);
      }
    }).catch(() => {});
  }

  function transitionRoute({
    fromRoute,
    toRoute,
    views,
    sharedTriggerEl = null,
    originMode = '',
    onBeforeSwap,
    onAfterSwap,
    restoreFocusEl = null
  }) {
    const token = ++navToken;
    for (const anim of activeAnimations) {
      try { anim.cancel(); } catch {}
    }
    activeAnimations = [];
    cleanupOverlays();
    flushExitStates();

    const toEl = views[toRoute] || null;
    const fromEl = fromRoute ? (views[fromRoute] || null) : null;
    const prevScrollOffset = scrollerEl?.scrollTop || 0;
    if (fromRoute && scrollerEl) {
      scrollMemory.set(fromRoute, prevScrollOffset);
    }

    const shellRect = shellEl?.getBoundingClientRect?.();
    const scrollerRect = scrollerEl?.getBoundingClientRect?.();
    const isForwardShared = (toRoute === 'studio' || toRoute === 'library') && Boolean(sharedTriggerEl) && Boolean(shellRect);
    const isReverseShared = (fromRoute === 'studio' || fromRoute === 'library') && toRoute === 'home' && Boolean(sharedTriggerEl) && Boolean(shellRect);

    let forwardSourceRect = null;
    let triggerRadius = '16px';
    if (isForwardShared && !prefersReduced()) {
      const r = sharedTriggerEl.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) forwardSourceRect = clampRect(r, shellRect);
      const cr = globalThis.getComputedStyle?.(sharedTriggerEl)?.borderRadius;
      if (cr && cr !== '0px') triggerRadius = cr;
    }

    onBeforeSwap?.();
    Object.entries(views).forEach(([name, el]) => {
      if (el) el.hidden = name !== toRoute;
    });
    onAfterSwap?.();

    if (scrollerEl) {
      if (isReverseShared || (toRoute === 'home' && scrollMemory.has('home') && fromRoute !== 'home')) {
        scrollerEl.scrollTop = (fromRoute === 'studio' || fromRoute === 'library')
          ? (scrollMemory.get('home') || 0)
          : 0;
      } else {
        scrollerEl.scrollTop = 0;
      }
    }

    syncAllFloatingCapsules(toEl, { immediate: true });

    if (restoreFocusEl && typeof restoreFocusEl.focus === 'function') {
      const raf = globalThis.requestAnimationFrame || ((fn) => setTimeout(fn, 0));
      raf(() => restoreFocusEl.focus({ preventScroll: true }));
    }

    if (!toEl || typeof toEl.animate !== 'function' || fromRoute === toRoute || !fromEl) return;

    if (prefersReduced()) {
      trackAnimation(toEl.animate([{ opacity: 0.45 }, { opacity: 1 }], { duration: 90, easing: 'ease-out' }));
      return;
    }

    const viewportH = scrollerRect?.height || shellRect?.height || 540;
    const hideFromProperly = (cleanupFn) => {
      cleanupFn();
      Object.entries(views).forEach(([name, el]) => {
        if (el) el.hidden = name !== toRoute;
      });
    };

    // Container Transform Forward (Home/Settings -> Studio / Library / See All, 580ms)
    if (isForwardShared && forwardSourceRect && shellRect && scrollerRect) {
      const destRect = clampRect(toEl.getBoundingClientRect(), shellRect);
      const cleanupExit = prepareExitingView(fromEl, prevScrollOffset, viewportH, toEl, token);
      if (typeof fromEl.animate === 'function') {
        const outAnim = fromEl.animate([
          { opacity: 1, transform: 'scale(1)' },
          { opacity: 0, transform: 'scale(0.96)' }
        ], { duration: 420, easing: SILK_EASE });
        trackAnimation(outAnim);
        outAnim.finished.then(() => {
          if (navToken === token) hideFromProperly(cleanupExit);
        }, () => cleanupExit());
      } else {
        cleanupExit();
      }

      spawnContainerProxy(forwardSourceRect, destRect, {
        duration: SILK_CONTAINER_OPEN_MS,
        reverse: false,
        fromRadius: triggerRadius,
        toRadius: originMode === 'gallery' ? '14px' : '16px',
        token
      });

      toEl.classList?.add('is-entering-route');
      if (toEl.style) toEl.style.transformOrigin = 'top center';
      const inAnim = toEl.animate([
        { opacity: 0, transform: 'translate3d(0, 8px, 0) scale(0.95)' },
        { opacity: 1, transform: 'translate3d(0, 0, 0) scale(1)' }
      ], { duration: SILK_CONTAINER_OPEN_MS, easing: SILK_EASE });
      trackAnimation(inAnim);
      inAnim.finished.then(() => {
        toEl.classList?.remove('is-entering-route');
        toEl.style?.removeProperty?.('transform-origin');
      }, () => {
        toEl.classList?.remove('is-entering-route');
        toEl.style?.removeProperty?.('transform-origin');
      });
      return;
    }

    // Container Transform Reverse (Studio / Library -> Home / Settings, 540ms)
    if (isReverseShared && shellRect && scrollerRect && sharedTriggerEl) {
      const cardRectRaw = sharedTriggerEl.getBoundingClientRect();
      const cardVisibleInViewport = cardRectRaw.width > 0
        && cardRectRaw.height > 0
        && cardRectRaw.bottom > scrollerRect.top + 8
        && cardRectRaw.top < scrollerRect.bottom - 8;

      if (cardVisibleInViewport) {
        const destCardRect = clampRect(cardRectRaw, shellRect);
        const startRect = clampRect(scrollerRect, shellRect);
        const computedRadius = globalThis.getComputedStyle?.(sharedTriggerEl)?.borderRadius || '14px';
        const cleanupExit = prepareExitingView(fromEl, prevScrollOffset, viewportH, toEl, token);

        spawnContainerProxy(startRect, destCardRect, {
          duration: SILK_CONTAINER_CLOSE_MS,
          reverse: true,
          fromRadius: computedRadius,
          toRadius: '16px',
          token
        });

        // Fast smooth content withdrawal (0..200ms) while opaque proxy collapses seamlessly to card
        if (typeof fromEl.animate === 'function') {
          const outWithdraw = fromEl.animate([
            { opacity: 1, transform: 'scale(1)' },
            { opacity: 0, transform: 'scale(0.965)' }
          ], { duration: 200, easing: SILK_EASE });
          trackAnimation(outWithdraw);
          outWithdraw.finished.then(() => {
            if (navToken === token) hideFromProperly(cleanupExit);
          }, () => cleanupExit());
        } else {
          cleanupExit();
        }

        toEl.classList?.add('is-entering-route');
        const inAnim = toEl.animate([
          { opacity: 0.45, transform: 'scale(0.975)' },
          { opacity: 1, transform: 'scale(1)' }
        ], { duration: SILK_CONTAINER_CLOSE_MS, easing: SILK_EASE });
        trackAnimation(inAnim);
        inAnim.finished.then(() => toEl.classList?.remove('is-entering-route'), () => toEl.classList?.remove('is-entering-route'));
        return;
      }
      // Scrolled out of viewport -> clean Silk Flow fallback
    }

    // Silk Flow: Main Dock Navigation (Home <-> Session <-> Settings) & Fallback
    const fromIdx = DOCK_INDEX[fromRoute] ?? 0;
    const toIdx = DOCK_INDEX[toRoute] ?? 0;
    const forward = toIdx >= fromIdx;
    const inStartY = forward ? 18 : -12;
    const outEndY = forward ? -12 : 18;

    const cleanupExit = scrollerRect
      ? prepareExitingView(fromEl, prevScrollOffset, viewportH, toEl, token)
      : (() => {});

    if (scrollerRect && typeof fromEl.animate === 'function') {
      const outAnim = fromEl.animate([
        { opacity: 1, transform: 'translate3d(0, 0, 0)' },
        { opacity: 0, transform: `translate3d(0, ${outEndY}px, 0)` }
      ], { duration: SILK_FLOW_MS, easing: SILK_EASE });
      trackAnimation(outAnim);
      outAnim.finished.then(() => {
        if (navToken === token) hideFromProperly(cleanupExit);
      }, () => cleanupExit());
    } else {
      cleanupExit();
    }

    toEl.classList?.add('is-entering-route');
    const inAnim = toEl.animate([
      { opacity: 0, transform: `translate3d(0, ${inStartY}px, 0)` },
      { opacity: 1, transform: 'translate3d(0, 0, 0)' }
    ], { duration: SILK_FLOW_MS, easing: SILK_EASE });
    trackAnimation(inAnim);
    inAnim.finished.then(() => toEl.classList?.remove('is-entering-route'), () => toEl.classList?.remove('is-entering-route'));
  }

  function transitionSubpane(paneEl, { direction = 1 } = {}) {
    if (!paneEl || typeof paneEl.animate !== 'function') return;
    ++navToken;
    if (prefersReduced()) {
      trackAnimation(paneEl.animate([{ opacity: 0.5 }, { opacity: 1 }], { duration: 85, easing: 'ease-out' }));
      return;
    }
    syncAllFloatingCapsules(paneEl, { immediate: true });
    const startY = direction >= 0 ? 14 : -10;
    trackAnimation(paneEl.animate([
      { opacity: 0, transform: `translate3d(0, ${startY}px, 0) scale(0.975)` },
      { opacity: 1, transform: 'translate3d(0, 0, 0) scale(1)' }
    ], { duration: SILK_FLOW_MS, easing: SILK_EASE }));
  }

  function transitionTabPane(paneEl, { tablistEl = null, direction = 1 } = {}) {
    if (tablistEl) syncFloatingCapsule(tablistEl, { immediate: false });
    if (!paneEl || typeof paneEl.animate !== 'function') return;
    ++navToken;
    if (prefersReduced()) {
      trackAnimation(paneEl.animate([{ opacity: 0.5 }, { opacity: 1 }], { duration: 80, easing: 'ease-out' }));
      return;
    }

    syncAllFloatingCapsules(paneEl, { immediate: true });
    const shiftX = direction >= 0 ? 6 : -6;
    trackAnimation(paneEl.animate([
      { opacity: 0, transform: `translate3d(${shiftX}px, 0, 0)` },
      { opacity: 1, transform: 'translate3d(0, 0, 0)' }
    ], { duration: SILK_TAB_CONTENT_MS, easing: SILK_EASE }));
  }

  function pulseHeaderReveal(headerEl) {
    if (!headerEl || typeof headerEl.animate !== 'function' || prefersReduced()) return;
    trackAnimation(headerEl.animate([
      { opacity: 0.72, transform: 'translate3d(0, -4px, 0)' },
      { opacity: 1, transform: 'translate3d(0, 0, 0)' }
    ], { duration: 300, easing: SILK_EASE }));
  }

  return {
    transitionRoute,
    transitionSubpane,
    transitionTabPane,
    syncFloatingCapsule,
    syncAllFloatingCapsules,
    pulseHeaderReveal,
    cancelActive,
    destroy: cancelActive
  };
}
