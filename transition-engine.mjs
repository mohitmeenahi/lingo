/**
 * transition-engine.mjs — Lingo Living Glass Navigation & Shared-Element Engine.
 * Delivers interruptible GPU-composited container transforms for Studio / Library,
 * directional slides for dock routes and Settings subpages, scroll/focus restoration,
 * and automatic reduced-motion simplification.
 */

const EASE_OUT = 'cubic-bezier(0.23, 1, 0.32, 1)';

const DOCK_INDEX = {
  home: 0,
  session: 1,
  settings: 2
};

export function createTransitionEngine({
  shellEl,
  scrollerEl,
  reducedMotionMq = globalThis.window?.matchMedia?.('(prefers-reduced-motion: reduce)')
} = {}) {
  let navToken = 0;
  let activeAnimations = [];
  let activeProxy = null;
  const scrollMemory = new Map();

  const prefersReduced = () => Boolean(reducedMotionMq?.matches);

  function cancelActive() {
    navToken += 1;
    for (const anim of activeAnimations) {
      try { anim.cancel(); } catch {}
    }
    activeAnimations = [];
    if (activeProxy) {
      try { activeProxy.remove(); } catch {}
      activeProxy = null;
    }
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

  function clampRect(rect, shellRect) {
    return {
      left: rect.left - shellRect.left,
      top: rect.top - shellRect.top,
      width: Math.max(40, rect.width),
      height: Math.max(36, rect.height)
    };
  }

  function createMorphProxy(fromRect, toRect, {duration = 280, reverse = false, token}) {
    if (!shellEl || !fromRect || !toRect) return;
    const proxy = document.createElement('div');
    proxy.className = 'shared-morph-proxy';
    proxy.setAttribute('aria-hidden', 'true');

    // Anchor geometry to the larger target frame cleanly via GPU transform only
    const base = reverse ? fromRect : toRect;
    const end = reverse ? toRect : fromRect;
    proxy.style.left = `${Math.round(base.left)}px`;
    proxy.style.top = `${Math.round(base.top)}px`;
    proxy.style.width = `${Math.round(base.width)}px`;
    proxy.style.height = `${Math.round(base.height)}px`;

    const dx = end.left - base.left;
    const dy = end.top - base.top;
    const sx = Math.max(0.2, Math.min(1.5, end.width / base.width));
    const sy = Math.max(0.12, Math.min(1.5, end.height / base.height));

    const startTransform = reverse
      ? 'translate3d(0, 0, 0) scale(1, 1)'
      : `translate3d(${dx.toFixed(1)}px, ${dy.toFixed(1)}px, 0) scale(${sx.toFixed(3)}, ${sy.toFixed(3)})`;
    const endTransform = reverse
      ? `translate3d(${dx.toFixed(1)}px, ${dy.toFixed(1)}px, 0) scale(${sx.toFixed(3)}, ${sy.toFixed(3)})`
      : 'translate3d(0, 0, 0) scale(1, 1)';

    shellEl.appendChild(proxy);
    activeProxy = proxy;

    const anim = proxy.animate([
      {
        transform: startTransform,
        opacity: reverse ? 0.55 : 0.88
      },
      {
        transform: endTransform,
        opacity: reverse ? 0.12 : 0
      }
    ], {
      duration,
      easing: EASE_OUT,
      fill: 'forwards'
    });

    trackAnimation(anim);
    anim.finished.then(() => {
      if (navToken === token && proxy.isConnected) {
        proxy.remove();
        if (activeProxy === proxy) activeProxy = null;
      }
    }).catch(() => {});
  }

  function runStaggerEnter(viewEl, token, {delayStep = 18, baseOffsetY = 8, duration = 220} = {}) {
    if (!viewEl) return;
    const groups = [...viewEl.children].filter((c) => !c.hidden).slice(0, 4);
    groups.forEach((child, idx) => {
      if (typeof child.animate !== 'function') return;
      const anim = child.animate([
        {opacity: 0, transform: `translate3d(0, ${baseOffsetY}px, 0)`},
        {opacity: 1, transform: 'translate3d(0, 0, 0)'}
      ], {
        duration: Math.max(160, duration - idx * 14),
        delay: idx * delayStep,
        easing: EASE_OUT,
        fill: 'backwards'
      });
      if (token === navToken) trackAnimation(anim);
    });
  }

  /**
   * Perform an interruptible route swap cleanly before committing view state.
   */
  function transitionRoute({
    fromRoute,
    toRoute,
    views,
    sharedTriggerEl = null,
    onBeforeSwap,
    onAfterSwap,
    restoreFocusEl = null
  }) {
    const token = ++navToken;
    // Cancel previous animations silently after bumping token
    for (const anim of activeAnimations) {
      try { anim.cancel(); } catch {}
    }
    activeAnimations = [];
    if (activeProxy) {
      try { activeProxy.remove(); } catch {}
      activeProxy = null;
    }

    const fromEl = views[fromRoute] || null;
    const toEl = views[toRoute] || null;

    if (fromRoute && scrollerEl) {
      scrollMemory.set(fromRoute, scrollerEl.scrollTop);
    }

    const shellRect = shellEl?.getBoundingClientRect?.();
    const isForwardShared = (toRoute === 'studio' || toRoute === 'library') && Boolean(sharedTriggerEl) && Boolean(shellRect);
    const isReverseShared = (fromRoute === 'studio' || fromRoute === 'library') && toRoute === 'home' && Boolean(sharedTriggerEl) && Boolean(shellRect);

    let forwardSourceRect = null;
    if (isForwardShared && !prefersReduced()) {
      const r = sharedTriggerEl.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        forwardSourceRect = clampRect(r, shellRect);
      }
    }

    let reverseSourceRect = null;
    if (isReverseShared && !prefersReduced() && scrollerEl) {
      reverseSourceRect = clampRect(scrollerEl.getBoundingClientRect(), shellRect);
    }

    onBeforeSwap?.();

    Object.entries(views).forEach(([name, el]) => {
      if (el) el.hidden = name !== toRoute;
    });

    onAfterSwap?.();

    // Restore scroll when returning from Studio/Library -> Home, else scroll top
    if (scrollerEl) {
      if (isReverseShared || (toRoute === 'home' && scrollMemory.has('home') && fromRoute !== 'home')) {
        scrollerEl.scrollTop = fromRoute === 'studio' || fromRoute === 'library'
          ? (scrollMemory.get('home') || 0)
          : 0;
      } else {
        scrollerEl.scrollTop = 0;
      }
    }

    if (restoreFocusEl && typeof restoreFocusEl.focus === 'function') {
      const raf = globalThis.requestAnimationFrame || ((fn) => setTimeout(fn, 0));
      raf(() => restoreFocusEl.focus({preventScroll: true}));
    }

    if (!toEl || typeof toEl.animate !== 'function' || fromRoute === toRoute) return;

    if (prefersReduced()) {
      trackAnimation(toEl.animate(
        [{opacity: 0.45}, {opacity: 1}],
        {duration: 90, easing: 'ease-out'}
      ));
      return;
    }

    if (isForwardShared && forwardSourceRect && shellRect) {
      const destRect = clampRect(toEl.getBoundingClientRect(), shellRect);
      createMorphProxy(forwardSourceRect, destRect, {duration: 280, reverse: false, token});
      trackAnimation(toEl.animate([
        {opacity: 0, transform: 'scale(0.965)'},
        {opacity: 1, transform: 'scale(1)'}
      ], {duration: 270, easing: EASE_OUT}));
      runStaggerEnter(toEl, token, {delayStep: 18, baseOffsetY: 8, duration: 240});
      return;
    }

    if (isReverseShared && reverseSourceRect && shellRect && sharedTriggerEl) {
      const cardRect = sharedTriggerEl.getBoundingClientRect();
      if (cardRect.width > 0 && cardRect.height > 0) {
        createMorphProxy(reverseSourceRect, clampRect(cardRect, shellRect), {duration: 260, reverse: true, token});
      }
      trackAnimation(toEl.animate([
        {opacity: 0.72, transform: 'scale(0.985)'},
        {opacity: 1, transform: 'scale(1)'}
      ], {duration: 220, easing: EASE_OUT}));
      return;
    }

    // Standard directional cross-slide for Home <-> Session <-> Settings
    const fromIdx = DOCK_INDEX[fromRoute] ?? 0;
    const toIdx = DOCK_INDEX[toRoute] ?? 0;
    const dir = toIdx >= fromIdx ? 1 : -1;
    trackAnimation(toEl.animate([
      {opacity: 0, transform: `translate3d(${dir * 16}px, 0, 0)`},
      {opacity: 1, transform: 'translate3d(0, 0, 0)'}
    ], {duration: 200, easing: EASE_OUT}));
  }

  function transitionSubpane(paneEl, {direction = 1} = {}) {
    if (!paneEl || typeof paneEl.animate !== 'function') return;
    if (prefersReduced()) {
      trackAnimation(paneEl.animate([{opacity: 0.5}, {opacity: 1}], {duration: 85, easing: 'ease-out'}));
      return;
    }
    trackAnimation(paneEl.animate([
      {opacity: 0, transform: `translate3d(${direction * 14}px, 0, 0)`},
      {opacity: 1, transform: 'translate3d(0, 0, 0)'}
    ], {duration: 190, easing: EASE_OUT}));
  }

  return {
    transitionRoute,
    transitionSubpane,
    cancelActive,
    destroy: cancelActive
  };
}
