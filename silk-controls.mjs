/**
 * silk-controls.mjs — Project Silk Interactive Controls & Surface Mechanics.
 * Implements:
 * - Liquid Ripple (~650ms clipped optical wave inside buttons)
 * - Liquid Stretch (~470ms horizontal thumb elongation on .ob-switch toggles)
 * - Liquid Thumb (real-time floating value bubble tracking .ob-range thumb)
 * - Silk Unfold (~430ms open / ~260ms close top-down menu/tooltip unfold)
 * - Silk Reveal (~450ms IntersectionObserver reveal for offscreen scroll blocks)
 * Zero decorative audio; honors prefers-reduced-motion.
 */

const SILK_EASE = 'cubic-bezier(0.22, 1, 0.36, 1)';
const RIPPLE_SELECTOR = [
  'button.cta-primary',
  'button.ob-primary',
  'button.ob-pill-glass',
  'button.ob-circle-btn',
  'button.subtab-btn',
  'button.studio-tab',
  'button.dock-item',
  'button.look-card',
  'button.shortcut-tile',
  'button.set-row',
  'button.modal-option',
  'button.voice-chip',
  'button.lang-pill',
  'button.mini-glass-btn',
  'button.compact-cta',
  'button.compact-sec',
  'button.action-btn',
  'button.align-btn'
].join(',');

export function createSilkControls({
  root = globalThis.document,
  scrollerEl = null,
  reducedMotionMq = globalThis.window?.matchMedia?.('(prefers-reduced-motion: reduce)')
} = {}) {
  if (!root) {
    return {
      refresh() {},
      unfold() {},
      fold(el, done) { if (el) el.hidden = true; done?.(); },
      destroy() {}
    };
  }

  const prefersReduced = () => Boolean(reducedMotionMq?.matches);
  const switchTimers = new WeakMap();
  const rangeBindings = new WeakSet();
  let revealObserver = null;

  function spawnRipple(btn, clientX = null, clientY = null) {
    if (!btn || prefersReduced()) return;
    const rect = btn.getBoundingClientRect?.();
    if (!rect || rect.width <= 0 || rect.height <= 0) return;

    const existing = btn.querySelectorAll(':scope > .liquid-ripple-ring');
    if (existing.length >= 2) {
      existing[0].remove();
    }

    const x = clientX !== null ? (clientX - rect.left) : rect.width / 2;
    const y = clientY !== null ? (clientY - rect.top) : rect.height / 2;
    const maxDx = Math.max(x, rect.width - x);
    const maxDy = Math.max(y, rect.height - y);
    const radius = Math.ceil(Math.hypot(maxDx, maxDy));
    const diameter = Math.max(22, radius * 2);

    const ring = document.createElement('span');
    ring.className = 'liquid-ripple-ring';
    ring.setAttribute('aria-hidden', 'true');
    ring.style.width = `${diameter}px`;
    ring.style.height = `${diameter}px`;
    ring.style.left = `${Math.round(x - diameter / 2)}px`;
    ring.style.top = `${Math.round(y - diameter / 2)}px`;
    btn.appendChild(ring);

    const startScale = Math.min(0.45, 22 / diameter);
    if (typeof ring.animate === 'function') {
      const anim = ring.animate([
        { opacity: 0.42, transform: `scale(${startScale.toFixed(3)})` },
        { opacity: 0.16, transform: 'scale(0.72)', offset: 0.48 },
        { opacity: 0, transform: 'scale(1)' }
      ], { duration: 650, easing: SILK_EASE, fill: 'forwards' });
      anim.finished.then(() => ring.remove(), () => ring.remove());
    } else {
      setTimeout(() => ring.remove(), 660);
    }
  }

  function triggerSwitchStretch(sw) {
    if (!sw || prefersReduced()) return;
    const prev = switchTimers.get(sw);
    if (prev) clearTimeout(prev);
    sw.classList.remove('is-stretching');
    void sw.offsetWidth;
    sw.classList.add('is-stretching');
    const tid = setTimeout(() => {
      sw.classList.remove('is-stretching');
      switchTimers.delete(sw);
    }, 480);
    switchTimers.set(sw, tid);
  }

  function formatRangeText(slider) {
    const row = slider.closest('.slider-row, .control-row');
    const valEl = row?.querySelector('.val');
    if (valEl && valEl.textContent?.trim()) return valEl.textContent.trim();
    return String(slider.value);
  }

  function bindRangeBubble(slider) {
    if (!slider || rangeBindings.has(slider)) return;
    rangeBindings.add(slider);
    const host = slider.parentElement;
    if (!host) return;

    let bubble = host.querySelector(':scope > .silk-range-bubble');
    if (!bubble) {
      bubble = document.createElement('span');
      bubble.className = 'silk-range-bubble tabular-nums';
      bubble.setAttribute('aria-hidden', 'true');
      host.appendChild(bubble);
    }

    const updateBubble = (visible) => {
      if (!bubble) return;
      if (!visible) {
        bubble.classList.remove('is-visible');
        slider.classList.remove('is-dragging');
        return;
      }
      const min = Number(slider.min || 0);
      const max = Number(slider.max || 100);
      const val = Number(slider.value || 0);
      const pct = max > min ? Math.max(0, Math.min(1, (val - min) / (max - min))) : 0;
      const sRect = slider.getBoundingClientRect();
      const hRect = host.getBoundingClientRect();
      if (sRect.width > 0) {
        const thumbW = 24;
        const left = (sRect.left - hRect.left) + (thumbW / 2) + pct * Math.max(0, sRect.width - thumbW);
        const top = (sRect.top - hRect.top) - 26;
        bubble.style.left = `${Math.round(left)}px`;
        bubble.style.top = `${Math.round(top)}px`;
      }
      bubble.textContent = formatRangeText(slider);
      bubble.classList.add('is-visible');
    };

    slider.addEventListener('pointerdown', () => {
      slider.classList.add('is-dragging');
      updateBubble(true);
    }, { passive: true });
    slider.addEventListener('pointerenter', () => updateBubble(true), { passive: true });
    slider.addEventListener('focus', () => updateBubble(true), { passive: true });
    slider.addEventListener('input', () => updateBubble(true), { passive: true });
    slider.addEventListener('pointerup', () => {
      slider.classList.remove('is-dragging');
      updateBubble(slider.matches(':hover'));
    }, { passive: true });
    slider.addEventListener('pointerleave', () => {
      if (!slider.classList.contains('is-dragging') && document.activeElement !== slider) {
        updateBubble(false);
      }
    }, { passive: true });
    slider.addEventListener('blur', () => updateBubble(false), { passive: true });
  }

  function onPointerDown(e) {
    const btn = e.target?.closest?.(RIPPLE_SELECTOR);
    if (btn && !btn.disabled) {
      spawnRipple(btn, e.clientX, e.clientY);
    }
  }

  function onClick(e) {
    const sw = e.target?.closest?.('.ob-switch');
    if (sw && !sw.disabled && sw.getAttribute('aria-disabled') !== 'true') {
      triggerSwitchStretch(sw);
    }
  }

  function onKeyDown(e) {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const btn = e.target?.closest?.(RIPPLE_SELECTOR);
    if (btn && !btn.disabled) {
      spawnRipple(btn, null, null);
    }
  }

  function initRevealObserver() {
    if (prefersReduced() || typeof globalThis.IntersectionObserver !== 'function') return;
    revealObserver?.disconnect();
    revealObserver = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const el = entry.target;
        el.dataset.silkRevealed = '1';
        el.classList.add('is-revealed');
        el.classList.remove('silk-reveal-pending');
        revealObserver?.unobserve(el);
      }
    }, {
      root: scrollerEl || null,
      threshold: 0.05
    });
  }

  function refresh() {
    root.querySelectorAll?.('input[type="range"].ob-range').forEach(bindRangeBubble);
    if (prefersReduced() || !revealObserver) return;
    const rootBottom = scrollerEl
      ? scrollerEl.getBoundingClientRect().bottom
      : (globalThis.window?.innerHeight || 600);
    const targets = root.querySelectorAll?.(
      '.route-view:not([hidden]) .studio-card, .route-view:not([hidden]) .set-row, .route-view:not([hidden]) .lib-track-card, .route-view:not([hidden]) .source-card'
    ) || [];
    for (const el of targets) {
      if (el.dataset.silkRevealed === '1' || el.closest('[hidden]')) continue;
      const rect = el.getBoundingClientRect();
      if (rect.height <= 0) continue;
      if (rect.top <= rootBottom + 12) {
        el.dataset.silkRevealed = '1';
        el.classList.add('is-revealed');
      } else {
        el.classList.add('silk-reveal-pending');
        revealObserver.observe(el);
      }
    }
  }

  function unfold(el) {
    if (!el) return;
    if (prefersReduced() || typeof el.animate !== 'function') return;
    el.animate([
      { opacity: 0, transform: 'translate3d(0, -6px, 0) scaleY(0.1)' },
      { opacity: 1, transform: 'translate3d(0, 0, 0) scaleY(1)' }
    ], { duration: 430, easing: SILK_EASE });
  }

  function fold(el, onDone) {
    if (!el) { onDone?.(); return; }
    if (prefersReduced() || typeof el.animate !== 'function') {
      el.hidden = true;
      onDone?.();
      return;
    }
    const anim = el.animate([
      { opacity: 1, transform: 'translate3d(0, 0, 0) scaleY(1)' },
      { opacity: 0, transform: 'translate3d(0, -4px, 0) scaleY(0.1)' }
    ], { duration: 260, easing: SILK_EASE });
    anim.finished.then(() => {
      el.hidden = true;
      onDone?.();
    }, () => {
      el.hidden = true;
      onDone?.();
    });
  }

  root.addEventListener('pointerdown', onPointerDown, { passive: true });
  root.addEventListener('click', onClick, { passive: true });
  root.addEventListener('keydown', onKeyDown, { passive: true });
  initRevealObserver();
  refresh();

  return {
    refresh,
    unfold,
    fold,
    destroy() {
      root.removeEventListener('pointerdown', onPointerDown);
      root.removeEventListener('click', onClick);
      root.removeEventListener('keydown', onKeyDown);
      revealObserver?.disconnect();
    }
  };
}
