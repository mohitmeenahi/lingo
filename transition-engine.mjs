/**
 * transition-engine.mjs — Project Silk Motion Coordinator.
 * Implements:
 * - Silk Flow (~550ms) for primary dock navigation (Home <-> Session <-> Settings)
 * - Container Transform (~650ms) for nested navigation (Studio, Library, See All, subpages)
 * - Floating Capsule (~500ms) for segmented tab navigation (capsule glide + scale/blur crossfade)
 * Zero bright flash sweeps, zero decorative navigation audio, clean mid-flight cancellation.
 */

const SILK_EASE = 'cubic-bezier(0.22, 1, 0.36, 1)';
const SILK_FLOW_MS = 550;
const SILK_CONTAINER_MS = 650;
const SILK_CAPSULE_MS = 500;

const DOCK_INDEX = {
  home: 0,
  session: 1,
  settings: 2
};

export function syncFloatingCapsule(tablistEl, { immediate = false } = {}) {
  if (!tablistEl || typeof tablistEl.querySelector !== 'function') return null;
  const activeBtn = tablistEl.querySelector('.studio-tab.active, .subtab-btn.active, [aria-selected="true"]');
  if (!activeBtn) return null;

  let capsule = tablistEl.querySelector(':scope > .floating-capsule');
  if (!capsule) {
    capsule = document.createElement('span');
    capsule.className = 'floating-capsule';
    capsule.setAttribute('aria-hidden', 'true');
    tablistEl.prepend(capsule);
  }

  const left = activeBtn.offsetLeft || 0;
  const top = activeBtn.offsetTop || 0;
  const width = activeBtn.offsetWidth || 0;
  const height = activeBtn.offsetHeight || 0;
  if (width <= 0 || height <= 0) return capsule;

  if (immediate) {
    capsule.dataset.immediate = '1';
  } else {
    delete capsule.dataset.immediate;
  }

  capsule.style.width = `${width}px`;
  capsule.style.height = `${height}px`;
  capsule.style.transform = `translate3d(${left}px, ${top}px, 0)`;

  if (immediate) {
    // Force style flush once so subsequent tab clicks glide from this resting position
    void capsule.offsetWidth;
    delete capsule.dataset.immediate;
  }
  return capsule;
}

export function syncAllFloatingCapsules(rootEl = globalThis.document, { immediate = false } = {}) {
  if (!rootEl || typeof rootEl.querySelectorAll !== 'function') return;
  const lists = rootEl.querySelectorAll('.studio-tabs, .subtabs');
  lists.forEach((list) => syncFloatingCapsule(list, { immediate }));
}

export function createTransitionEngine({
  shellEl,
  scrollerEl,
  reducedMotionMq = globalThis.window?.matchMedia?.('(prefers-reduced-motion: reduce)')
} = {}) {
  let navToken = 0;
  let activeAnimations = [];
  let activeOverlays = [];
  const scrollMemory = new Map();

  const prefersReduced = () => Boolean(reducedMotionMq?.matches);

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

  function spawnOutgoingGhost(fromEl, scrollOffset, { token } = {}) {
    if (!fromEl || !shellEl || !scrollerEl || typeof fromEl.cloneNode !== 'function') return null;
    const shellRect = shellEl.getBoundingClientRect?.();
    const scrollerRect = scrollerEl.getBoundingClientRect?.();
    if (!shellRect || !scrollerRect || scrollerRect.height <= 0) return null;

    const clip = document.createElement('div');
    clip.className = 'silk-flow-ghost-clip';
    clip.setAttribute('aria-hidden', 'true');
    clip.style.left = `${Math.round(scrollerRect.left - shellRect.left)}px`;
    clip.style.top = `${Math.round(scrollerRect.top - shellRect.top)}px`;
    clip.style.width = `${Math.round(scrollerRect.width)}px`;
    clip.style.height = `${Math.round(scrollerRect.height)}px`;

    const ghost = fromEl.cloneNode(true);
    ghost.hidden = false;
    ghost.removeAttribute('id');
    ghost.querySelectorAll?.('[id]').forEach((node) => node.removeAttribute('id'));
    ghost.style.transform = `translate3d(0, ${-Math.round(scrollOffset || 0)}px, 0)`;

    clip.appendChild(ghost);
    shellEl.appendChild(clip);
    activeOverlays.push(clip);

    const removeGhost = () => {
      if (navToken === token && clip.isConnected) {
        clip.remove();
        activeOverlays = activeOverlays.filter((o) => o !== clip);
      }
    };
    return { clip, ghost, removeGhost };
  }

  function spawnContainerProxy(fromRect, toRect, {
    duration = SILK_CONTAINER_MS,
    reverse = false,
    fromRadius = '18px',
    toRadius = '14px',
    token
  } = {}) {
    if (!shellEl || !fromRect || !toRect) return;
    const proxy = document.createElement('div');
    proxy.className = 'silk-container-proxy';
    proxy.setAttribute('aria-hidden', 'true');

    const base = reverse ? fromRect : toRect;
    const end = reverse ? toRect : fromRect;
    proxy.style.left = `${Math.round(base.left)}px`;
    proxy.style.top = `${Math.round(base.top)}px`;
    proxy.style.width = `${Math.round(base.width)}px`;
    proxy.style.height = `${Math.round(base.height)}px`;

    const dx = end.left - base.left;
    const dy = end.top - base.top;
    const sx = Math.max(0.22, Math.min(1.5, end.width / Math.max(1, base.width)));
    const sy = Math.max(0.14, Math.min(1.5, end.height / Math.max(1, base.height)));

    const startTransform = reverse
      ? 'translate3d(0, 0, 0) scale(1, 1)'
      : `translate3d(${dx.toFixed(1)}px, ${dy.toFixed(1)}px, 0) scale(${sx.toFixed(3)}, ${sy.toFixed(3)})`;
    const endTransform = reverse
      ? `translate3d(${dx.toFixed(1)}px, ${dy.toFixed(1)}px, 0) scale(${sx.toFixed(3)}, ${sy.toFixed(3)})`
      : 'translate3d(0, 0, 0) scale(1, 1)';

    shellEl.appendChild(proxy);
    activeOverlays.push(proxy);

    if (typeof proxy.animate !== 'function') return;
    const anim = proxy.animate([
      {
        transform: startTransform,
        borderRadius: reverse ? toRadius : fromRadius,
        opacity: reverse ? 0.72 : 0.94
      },
      {
        transform: endTransform,
        borderRadius: reverse ? fromRadius : toRadius,
        opacity: 0
      }
    ], { duration, easing: SILK_EASE, fill: 'forwards' });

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

    const toEl = views[toRoute] || null;
    const prevScrollOffset = scrollerEl?.scrollTop || 0;
    if (fromRoute && scrollerEl) {
      scrollMemory.set(fromRoute, prevScrollOffset);
    }
    const fromEl = fromRoute ? (views[fromRoute] || null) : null;

    const shellRect = shellEl?.getBoundingClientRect?.();
    const isForwardShared = (toRoute === 'studio' || toRoute === 'library') && Boolean(sharedTriggerEl) && Boolean(shellRect);
    const isReverseShared = (fromRoute === 'studio' || fromRoute === 'library') && toRoute === 'home' && Boolean(sharedTriggerEl) && Boolean(shellRect);

    let forwardSourceRect = null;
    let triggerRadius = '18px';
    if (isForwardShared && !prefersReduced()) {
      const r = sharedTriggerEl.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) forwardSourceRect = clampRect(r, shellRect);
      const computedRadius = globalThis.getComputedStyle?.(sharedTriggerEl)?.borderRadius;
      if (computedRadius && computedRadius !== '0px') triggerRadius = computedRadius;
    }

    let reverseSourceRect = null;
    if (isReverseShared && !prefersReduced() && scrollerEl) {
      reverseSourceRect = clampRect(scrollerEl.getBoundingClientRect(), shellRect);
    }

    // Snapshot outgoing view before DOM swap so Silk Flow / Container Transform cross-animates smoothly
    const ghostWrap = (!prefersReduced() && fromEl && fromRoute !== toRoute)
      ? spawnOutgoingGhost(fromEl, prevScrollOffset, { token })
      : null;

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

    // Sync any newly visible Floating Capsules cleanly without jump
    syncAllFloatingCapsules(toEl, { immediate: true });

    if (restoreFocusEl && typeof restoreFocusEl.focus === 'function') {
      const raf = globalThis.requestAnimationFrame || ((fn) => setTimeout(fn, 0));
      raf(() => restoreFocusEl.focus({ preventScroll: true }));
    }

    if (!toEl || typeof toEl.animate !== 'function' || fromRoute === toRoute) {
      ghostWrap?.removeGhost?.();
      return;
    }

    if (prefersReduced()) {
      ghostWrap?.removeGhost?.();
      trackAnimation(toEl.animate([{ opacity: 0.45 }, { opacity: 1 }], { duration: 90, easing: 'ease-out' }));
      return;
    }

    // Container Transform (Forward): Studio / Library / See All
    if (isForwardShared && forwardSourceRect && shellRect) {
      const destRect = clampRect(toEl.getBoundingClientRect(), shellRect);
      if (ghostWrap?.clip?.animate) {
        const bgAnim = ghostWrap.clip.animate([
          { opacity: 1, transform: 'scale(1)' },
          { opacity: 0, transform: 'scale(0.96)' }
        ], { duration: SILK_CONTAINER_MS, easing: SILK_EASE, fill: 'forwards' });
        trackAnimation(bgAnim);
        bgAnim.finished.then(ghostWrap.removeGhost, ghostWrap.removeGhost);
      } else {
        ghostWrap?.removeGhost?.();
      }

      spawnContainerProxy(forwardSourceRect, destRect, {
        duration: SILK_CONTAINER_MS,
        reverse: false,
        fromRadius: triggerRadius,
        toRadius: originMode === 'gallery' ? '14px' : '16px',
        token
      });

      const dx = (forwardSourceRect.left + forwardSourceRect.width / 2) - (destRect.left + destRect.width / 2);
      const dy = (forwardSourceRect.top + forwardSourceRect.height / 2) - (destRect.top + destRect.height / 2);
      const sx = Math.max(0.45, Math.min(0.96, forwardSourceRect.width / Math.max(1, destRect.width)));
      const sy = Math.max(0.28, Math.min(0.94, forwardSourceRect.height / Math.max(1, destRect.height)));
      trackAnimation(toEl.animate([
        {
          opacity: 0,
          transform: `translate3d(${(dx * 0.35).toFixed(1)}px, ${(dy * 0.35).toFixed(1)}px, 0) scale(${sx.toFixed(3)}, ${sy.toFixed(3)})`
        },
        {
          opacity: 1,
          transform: 'translate3d(0, 0, 0) scale(1, 1)'
        }
      ], { duration: SILK_CONTAINER_MS, easing: SILK_EASE }));
      return;
    }

    // Container Transform (Reverse): Studio / Library -> Home
    if (isReverseShared && reverseSourceRect && shellRect && sharedTriggerEl) {
      const cardRect = sharedTriggerEl.getBoundingClientRect();
      if (cardRect.width > 0 && cardRect.height > 0) {
        const computedRadius = globalThis.getComputedStyle?.(sharedTriggerEl)?.borderRadius || '18px';
        spawnContainerProxy(reverseSourceRect, clampRect(cardRect, shellRect), {
          duration: SILK_CONTAINER_MS,
          reverse: true,
          fromRadius: computedRadius,
          toRadius: '16px',
          token
        });
      }
      if (ghostWrap?.clip?.animate) {
        const outAnim = ghostWrap.clip.animate([
          { opacity: 1, transform: 'scale(1)' },
          { opacity: 0, transform: 'scale(0.94)' }
        ], { duration: Math.round(SILK_CONTAINER_MS * 0.85), easing: SILK_EASE, fill: 'forwards' });
        trackAnimation(outAnim);
        outAnim.finished.then(ghostWrap.removeGhost, ghostWrap.removeGhost);
      } else {
        ghostWrap?.removeGhost?.();
      }
      trackAnimation(toEl.animate([
        { opacity: 0.45, transform: 'scale(0.96)' },
        { opacity: 1, transform: 'scale(1)' }
      ], { duration: SILK_CONTAINER_MS, easing: SILK_EASE }));
      return;
    }

    // Silk Flow: Main Dock Navigation (Home <-> Session <-> Settings)
    const fromIdx = DOCK_INDEX[fromRoute] ?? 0;
    const toIdx = DOCK_INDEX[toRoute] ?? 0;
    const forward = toIdx >= fromIdx;
    const inStartY = forward ? 20 : -14;
    const outEndY = forward ? -14 : 20;

    if (ghostWrap?.clip?.animate) {
      const outAnim = ghostWrap.clip.animate([
        { opacity: 1, transform: 'translate3d(0, 0, 0)' },
        { opacity: 0, transform: `translate3d(0, ${outEndY}px, 0)` }
      ], { duration: SILK_FLOW_MS, easing: SILK_EASE, fill: 'forwards' });
      trackAnimation(outAnim);
      outAnim.finished.then(ghostWrap.removeGhost, ghostWrap.removeGhost);
    } else {
      ghostWrap?.removeGhost?.();
    }

    trackAnimation(toEl.animate([
      { opacity: 0, transform: `translate3d(0, ${inStartY}px, 0)` },
      { opacity: 1, transform: 'translate3d(0, 0, 0)' }
    ], { duration: SILK_FLOW_MS, easing: SILK_EASE }));
  }

  function transitionSubpane(paneEl, { direction = 1 } = {}) {
    if (!paneEl || typeof paneEl.animate !== 'function') return;
    ++navToken;
    if (prefersReduced()) {
      trackAnimation(paneEl.animate([{ opacity: 0.5 }, { opacity: 1 }], { duration: 85, easing: 'ease-out' }));
      return;
    }
    syncAllFloatingCapsules(paneEl, { immediate: true });
    const startY = direction >= 0 ? 16 : -12;
    trackAnimation(paneEl.animate([
      { opacity: 0, transform: `translate3d(0, ${startY}px, 0) scale(0.97)` },
      { opacity: 1, transform: 'translate3d(0, 0, 0) scale(1)' }
    ], { duration: SILK_FLOW_MS, easing: SILK_EASE }));
  }

  function transitionTabPane(paneEl, { tablistEl = null, outgoingPaneEl = null } = {}) {
    if (tablistEl) syncFloatingCapsule(tablistEl, { immediate: false });
    if (!paneEl || typeof paneEl.animate !== 'function') return;
    const token = ++navToken;
    if (prefersReduced()) {
      trackAnimation(paneEl.animate([{ opacity: 0.5 }, { opacity: 1 }], { duration: 80, easing: 'ease-out' }));
      return;
    }

    if (outgoingPaneEl && outgoingPaneEl !== paneEl && typeof outgoingPaneEl.cloneNode === 'function' && shellEl) {
      const rect = paneEl.getBoundingClientRect?.();
      const shellRect = shellEl.getBoundingClientRect?.();
      if (rect && shellRect && rect.width > 0) {
        const ghost = outgoingPaneEl.cloneNode(true);
        ghost.hidden = false;
        ghost.className = `${ghost.className || ''} silk-tab-outgoing`.trim();
        ghost.setAttribute('aria-hidden', 'true');
        ghost.removeAttribute('id');
        ghost.querySelectorAll?.('[id]').forEach((n) => n.removeAttribute('id'));
        ghost.style.left = `${Math.round(rect.left - shellRect.left)}px`;
        ghost.style.top = `${Math.round(rect.top - shellRect.top)}px`;
        ghost.style.width = `${Math.round(rect.width)}px`;
        shellEl.appendChild(ghost);
        activeOverlays.push(ghost);
        const outAnim = ghost.animate([
          { opacity: 0.85, transform: 'scale(1)' },
          { opacity: 0, transform: 'scale(1.02)' }
        ], { duration: Math.round(SILK_CAPSULE_MS * 0.72), easing: SILK_EASE, fill: 'forwards' });
        trackAnimation(outAnim);
        const rm = () => {
          if (navToken === token && ghost.isConnected) {
            ghost.remove();
            activeOverlays = activeOverlays.filter((o) => o !== ghost);
          }
        };
        outAnim.finished.then(rm, rm);
      }
    }

    trackAnimation(paneEl.animate([
      { opacity: 0, transform: 'scale(0.96)', filter: 'blur(3px)' },
      { opacity: 1, transform: 'scale(1)', filter: 'blur(0px)' }
    ], { duration: SILK_CAPSULE_MS, easing: SILK_EASE }));
  }

  function pulseHeaderReveal(headerEl) {
    if (!headerEl || typeof headerEl.animate !== 'function' || prefersReduced()) return;
    trackAnimation(headerEl.animate([
      { opacity: 0.72, transform: 'translate3d(0, -4px, 0)' },
      { opacity: 1, transform: 'translate3d(0, 0, 0)' }
    ], { duration: 320, easing: SILK_EASE }));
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
