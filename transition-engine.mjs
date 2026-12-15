/**
 * transition-engine.mjs — Lingo Living Glass 4.0 Cinematic Transition Controller.
 * Provides distinct semantic destination choreographies:
 *  - Studio: Layer Unfold (380ms container morph + layered reveal)
 *  - Library: Folder Unseal (360ms folder origin morph + staggered rows)
 *  - See All -> Studio: Gallery Bloom (380ms look-grid expansion)
 *  - Session: Signal Sweep (300ms telemetry sweep + cards)
 *  - Settings: Mechanical Assembly (300ms gear spin + depth list)
 *  - Home: Glass Reassembly (280ms coordinated return)
 *  - Nested Subpages & Subtabs: semantic color sweeps + directional motion
 * Every transition cancels cleanly on mid-flight interruption and respects prefers-reduced-motion.
 */

const EASE_OUT = 'cubic-bezier(0.23, 1, 0.32, 1)';
const EASE_SPRING = 'cubic-bezier(0.22, 1.22, 0.36, 1)';

const DOCK_INDEX = {
  home: 0,
  session: 1,
  settings: 2
};

const SUBPAGE_ACCENTS = {
  root: 'rgba(128, 200, 255, 0.24)',
  api: 'rgba(179, 164, 255, 0.30)',
  groq: 'rgba(255, 147, 107, 0.30)',
  audio: 'rgba(128, 200, 255, 0.28)',
  captions: 'rgba(212, 234, 255, 0.26)',
  sync: 'rgba(103, 216, 255, 0.30)',
  companion: 'rgba(133, 224, 196, 0.30)',
  privacy: 'rgba(110, 231, 183, 0.30)',
  session: 'rgba(101, 217, 255, 0.28)'
};

export function createTransitionEngine({
  shellEl,
  scrollerEl,
  reducedMotionMq = globalThis.window?.matchMedia?.('(prefers-reduced-motion: reduce)')
} = {}) {
  let navToken = 0;
  let activeAnimations = [];
  let activeProxies = [];
  const scrollMemory = new Map();

  const prefersReduced = () => Boolean(reducedMotionMq?.matches);

  function cleanupProxies() {
    for (const p of activeProxies) {
      try { p.remove(); } catch {}
    }
    activeProxies = [];
  }

  function cancelActive() {
    navToken += 1;
    for (const anim of activeAnimations) {
      try { anim.cancel(); } catch {}
    }
    activeAnimations = [];
    cleanupProxies();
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

  function spawnMorphProxy(fromRect, toRect, {duration = 360, reverse = false, accent = '', token} = {}) {
    if (!shellEl || !fromRect || !toRect) return;
    const proxy = document.createElement('div');
    proxy.className = 'shared-morph-proxy';
    proxy.setAttribute('aria-hidden', 'true');
    if (accent) {
      if (typeof proxy.style?.setProperty === 'function') proxy.style.setProperty('--proxy-accent', accent);
      else if (proxy.style) proxy.style['--proxy-accent'] = accent;
    }

    const base = reverse ? fromRect : toRect;
    const end = reverse ? toRect : fromRect;
    proxy.style.left = `${Math.round(base.left)}px`;
    proxy.style.top = `${Math.round(base.top)}px`;
    proxy.style.width = `${Math.round(base.width)}px`;
    proxy.style.height = `${Math.round(base.height)}px`;

    const dx = end.left - base.left;
    const dy = end.top - base.top;
    const sx = Math.max(0.22, Math.min(1.5, end.width / base.width));
    const sy = Math.max(0.14, Math.min(1.5, end.height / base.height));

    const startTransform = reverse
      ? 'translate3d(0, 0, 0) scale(1, 1)'
      : `translate3d(${dx.toFixed(1)}px, ${dy.toFixed(1)}px, 0) scale(${sx.toFixed(3)}, ${sy.toFixed(3)})`;
    const endTransform = reverse
      ? `translate3d(${dx.toFixed(1)}px, ${dy.toFixed(1)}px, 0) scale(${sx.toFixed(3)}, ${sy.toFixed(3)})`
      : 'translate3d(0, 0, 0) scale(1, 1)';

    shellEl.appendChild(proxy);
    activeProxies.push(proxy);

    const anim = proxy.animate([
      {transform: startTransform, opacity: reverse ? 0.65 : 0.92},
      {transform: endTransform, opacity: reverse ? 0.08 : 0}
    ], {duration, easing: EASE_OUT, fill: 'forwards'});

    trackAnimation(anim);
    anim.finished.then(() => {
      if (navToken === token && proxy.isConnected) {
        proxy.remove();
        activeProxies = activeProxies.filter((p) => p !== proxy);
      }
    }).catch(() => {});
  }

  function spawnSweepVeil(accentColor, {duration = 320, token} = {}) {
    if (!shellEl) return;
    const veil = document.createElement('div');
    veil.className = 'route-sweep-veil';
    veil.setAttribute('aria-hidden', 'true');
    if (accentColor) {
      if (typeof veil.style?.setProperty === 'function') veil.style.setProperty('--sweep-color', accentColor);
      else if (veil.style) veil.style['--sweep-color'] = accentColor;
    }
    shellEl.appendChild(veil);
    activeProxies.push(veil);

    const anim = veil.animate([
      {transform: 'translate3d(-75%, 0, 0) skewX(-12deg)', opacity: 0},
      {transform: 'translate3d(15%, 0, 0) skewX(-12deg)', opacity: 0.9, offset: 0.4},
      {transform: 'translate3d(115%, 0, 0) skewX(-12deg)', opacity: 0}
    ], {duration, easing: EASE_OUT, fill: 'forwards'});

    trackAnimation(anim);
    anim.finished.then(() => {
      if (navToken === token && veil.isConnected) {
        veil.remove();
        activeProxies = activeProxies.filter((p) => p !== veil);
      }
    }).catch(() => {});
  }

  function runStaggerEnter(containerEl, token, {delayStep = 24, baseOffsetY = 10, duration = 260, maxGroups = 5} = {}) {
    if (!containerEl) return;
    const groups = [...containerEl.children].filter((c) => !c.hidden).slice(0, maxGroups);
    groups.forEach((child, idx) => {
      if (typeof child.animate !== 'function') return;
      const stepOffset = Math.max(4, baseOffsetY - idx);
      const anim = child.animate([
        {opacity: 0, transform: `translate3d(0, ${stepOffset}px, 0) scale(0.985)`},
        {opacity: 1, transform: 'translate3d(0, 0, 0) scale(1)'}
      ], {
        duration: Math.max(180, duration - idx * 14),
        delay: idx * delayStep,
        easing: EASE_OUT,
        fill: 'backwards'
      });
      if (token === navToken) trackAnimation(anim);
    });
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
    cleanupProxies();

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
      if (r.width > 0 && r.height > 0) forwardSourceRect = clampRect(r, shellRect);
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

    if (scrollerEl) {
      if (isReverseShared || (toRoute === 'home' && scrollMemory.has('home') && fromRoute !== 'home')) {
        scrollerEl.scrollTop = (fromRoute === 'studio' || fromRoute === 'library')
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
      trackAnimation(toEl.animate([{opacity: 0.45}, {opacity: 1}], {duration: 90, easing: 'ease-out'}));
      return;
    }

    // Destination A / C: Studio (Layer Unfold) & See All (Gallery Bloom)
    if (isForwardShared && forwardSourceRect && shellRect) {
      const destRect = clampRect(toEl.getBoundingClientRect(), shellRect);
      const isGalleryBloom = originMode === 'gallery';
      const accent = toRoute === 'library'
        ? 'rgba(141, 187, 255, 0.34)'
        : isGalleryBloom ? 'rgba(99, 217, 255, 0.34)' : 'rgba(138, 199, 255, 0.34)';
      spawnMorphProxy(forwardSourceRect, destRect, {duration: 360, reverse: false, accent, token});
      trackAnimation(toEl.animate([
        {opacity: 0, transform: isGalleryBloom ? 'scale(0.955)' : 'scale(0.965) translate3d(0, 8px, 0)'},
        {opacity: 1, transform: 'scale(1) translate3d(0, 0, 0)'}
      ], {duration: 360, easing: EASE_OUT}));
      runStaggerEnter(toEl, token, {delayStep: 26, baseOffsetY: 12, duration: 300, maxGroups: 5});
      return;
    }

    // Reverse Shared-Element Collapse -> Home
    if (isReverseShared && reverseSourceRect && shellRect && sharedTriggerEl) {
      const cardRect = sharedTriggerEl.getBoundingClientRect();
      if (cardRect.width > 0 && cardRect.height > 0) {
        spawnMorphProxy(reverseSourceRect, clampRect(cardRect, shellRect), {
          duration: 310,
          reverse: true,
          accent: fromRoute === 'library' ? 'rgba(141, 187, 255, 0.30)' : 'rgba(138, 199, 255, 0.30)',
          token
        });
      }
      trackAnimation(toEl.animate([
        {opacity: 0.72, transform: 'scale(0.98)'},
        {opacity: 1, transform: 'scale(1)'}
      ], {duration: 280, easing: EASE_OUT}));
      return;
    }

    // Primary Navigation Signatures (Session Signal Sweep, Settings Mechanical Assembly, Home Glass Reassembly)
    const fromIdx = DOCK_INDEX[fromRoute] ?? 0;
    const toIdx = DOCK_INDEX[toRoute] ?? 0;
    const dir = toIdx >= fromIdx ? 1 : -1;

    if (toRoute === 'session') {
      spawnSweepVeil(SUBPAGE_ACCENTS.session, {duration: 320, token});
      trackAnimation(toEl.animate([
        {opacity: 0, transform: `translate3d(${dir * 20}px, 0, 0) scale(0.985)`},
        {opacity: 1, transform: 'translate3d(0, 0, 0) scale(1)'}
      ], {duration: 290, easing: EASE_OUT}));
      const pane = toEl.querySelector('#sesLivePane:not([hidden]), #sesSavedPane:not([hidden])');
      runStaggerEnter(pane || toEl, token, {delayStep: 22, baseOffsetY: 8, duration: 240, maxGroups: 4});
      return;
    }

    if (toRoute === 'settings') {
      spawnSweepVeil('rgba(128, 200, 255, 0.22)', {duration: 300, token});
      trackAnimation(toEl.animate([
        {opacity: 0, transform: `translate3d(${dir * 20}px, 0, 0) scale(0.985)`},
        {opacity: 1, transform: 'translate3d(0, 0, 0) scale(1)'}
      ], {duration: 290, easing: EASE_OUT}));
      const rootList = toEl.querySelector('#settingsRootList:not([hidden])');
      if (rootList) runStaggerEnter(rootList, token, {delayStep: 18, baseOffsetY: 7, duration: 230, maxGroups: 6});
      return;
    }

    // Home Glass Reassembly
    trackAnimation(toEl.animate([
      {opacity: 0, transform: `translate3d(${dir * 18}px, 0, 0) scale(0.988)`},
      {opacity: 1, transform: 'translate3d(0, 0, 0) scale(1)'}
    ], {duration: 270, easing: EASE_OUT}));
    runStaggerEnter(toEl, token, {delayStep: 16, baseOffsetY: 6, duration: 220, maxGroups: 5});
  }

  function transitionSubpane(paneEl, {direction = 1, subpageKey = 'root'} = {}) {
    if (!paneEl || typeof paneEl.animate !== 'function') return;
    const token = ++navToken;
    if (prefersReduced()) {
      trackAnimation(paneEl.animate([{opacity: 0.5}, {opacity: 1}], {duration: 85, easing: 'ease-out'}));
      return;
    }
    const accent = SUBPAGE_ACCENTS[subpageKey] || SUBPAGE_ACCENTS.root;
    spawnSweepVeil(accent, {duration: 280, token});
    trackAnimation(paneEl.animate([
      {opacity: 0, transform: `translate3d(${direction * 20}px, 0, 0) scale(0.985)`},
      {opacity: 1, transform: 'translate3d(0, 0, 0) scale(1)'}
    ], {duration: 250, easing: EASE_OUT}));
    runStaggerEnter(paneEl, token, {delayStep: 20, baseOffsetY: 7, duration: 220, maxGroups: 5});
  }

  function transitionTabPane(paneEl, {direction = 1, accent = ''} = {}) {
    if (!paneEl || typeof paneEl.animate !== 'function') return;
    if (prefersReduced()) {
      trackAnimation(paneEl.animate([{opacity: 0.5}, {opacity: 1}], {duration: 80, easing: 'ease-out'}));
      return;
    }
    const token = ++navToken;
    if (accent) spawnSweepVeil(accent, {duration: 240, token});
    trackAnimation(paneEl.animate([
      {opacity: 0, transform: `translate3d(${direction * 12}px, 0, 0)`},
      {opacity: 1, transform: 'translate3d(0, 0, 0)'}
    ], {duration: 200, easing: EASE_OUT}));
  }

  function pulseHeaderReveal(headerEl) {
    if (!headerEl || typeof headerEl.animate !== 'function' || prefersReduced()) return;
    trackAnimation(headerEl.animate([
      {opacity: 0.65, transform: 'translate3d(0, -4px, 0) scale(0.985)'},
      {opacity: 1, transform: 'translate3d(0, 0, 0) scale(1)'}
    ], {duration: 260, easing: EASE_SPRING}));
  }

  return {
    transitionRoute,
    transitionSubpane,
    transitionTabPane,
    pulseHeaderReveal,
    cancelActive,
    destroy: cancelActive
  };
}
