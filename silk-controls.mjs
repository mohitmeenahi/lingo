/**
 * silk-controls.mjs — Project Silk Interactive Controls & Surface Mechanics.
 * Implements:
 * - Liquid Ripple (~650ms clipped optical wave inside buttons)
 * - Liquid Stretch (4-layer Track / Position / Shape / Glow; WAAPI interruptible .ob-switch-pill stretch)
 * - Liquid Thumb (real-time floating value bubble tracking .ob-range thumb)
 * - Silk Unfold (~430ms open / ~260ms close top-down menu/tooltip unfold)
 * - Silk Reveal (~450ms IntersectionObserver reveal for offscreen scroll blocks)
 * Zero decorative audio; honors prefers-reduced-motion.
 */

const SILK_EASE = 'cubic-bezier(0.22, 1, 0.36, 1)';
const REVERSE_UNFOLD_EASE = 'cubic-bezier(0.55, 0, 0.3, 1)';
const REVERSE_UNFOLD_MS = 340;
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
  'button.shortcut-card',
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
  const pillAnims = new WeakMap();
  const unfoldAnims = new WeakMap();
  const rangeBindings = new WeakSet();
  let revealObserver = null;

  function ensureSwitchPill(sw) {
    if (!sw || sw.tagName === 'INPUT') return null;
    const thumb = sw.querySelector('.ob-switch-thumb');
    if (!thumb) return null;
    let pill = thumb.querySelector(':scope > .ob-switch-pill');
    if (!pill) {
      pill = document.createElement('span');
      pill.className = 'ob-switch-pill';
      pill.setAttribute('aria-hidden', 'true');
      thumb.appendChild(pill);
    }
    return pill;
  }

  function readLiveScale(el) {
    const cs = globalThis.getComputedStyle?.(el);
    const t = cs?.transform;
    if (!t || t === 'none') return {sx: 1, sy: 1};
    const m = /^matrix\(([^,]+),([^,]+),([^,]+),([^,]+)/.exec(t);
    if (!m) return {sx: 1, sy: 1};
    const a = Number(m[1]);
    const b = Number(m[2]);
    const c = Number(m[3]);
    const d = Number(m[4]);
    return {
      sx: Math.max(0.85, Math.min(1.5, Math.hypot(a, b) || 1)),
      sy: Math.max(0.85, Math.min(1.2, Math.hypot(c, d) || 1))
    };
  }

  function triggerSwitchStretch(sw) {
    if (!sw || prefersReduced()) return;
    const pill = ensureSwitchPill(sw);
    if (!pill || typeof pill.animate !== 'function') return;

    const live = readLiveScale(pill);
    const prevAnim = pillAnims.get(pill);
    if (prevAnim) {
      try { prevAnim.cancel(); } catch {}
    }

    sw.classList.add('is-stretching');
    const anim = pill.animate([
      { transform: `scaleX(${live.sx.toFixed(3)}) scaleY(${live.sy.toFixed(3)})` },
      { transform: 'scaleX(1.38) scaleY(0.90)', offset: 0.42 },
      { transform: 'scaleX(1) scaleY(1)' }
    ], { duration: 380, easing: SILK_EASE });

    pillAnims.set(pill, anim);
    const cleanup = () => {
      if (pillAnims.get(pill) === anim) {
        pillAnims.delete(pill);
        sw.classList.remove('is-stretching');
      }
    };
    anim.finished.then(cleanup, cleanup);
  }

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
    root.querySelectorAll?.('.ob-switch').forEach(ensureSwitchPill);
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

  function unfold(el, { origin = 'top center' } = {}) {
    if (!el) return;
    const prev = unfoldAnims.get(el);
    if (prev) {
      try { prev.cancel(); } catch {}
      unfoldAnims.delete(el);
    }
    delete el.dataset.silkFolding;
    el.hidden = false;
    if (origin) el.style.transformOrigin = origin;
    if (prefersReduced() || typeof el.animate !== 'function') return;
    const anim = el.animate([
      { opacity: 0, transform: 'translate3d(0, -6px, 0) scaleY(0.1)' },
      { opacity: 1, transform: 'translate3d(0, 0, 0) scaleY(1)' }
    ], { duration: 430, easing: SILK_EASE });
    unfoldAnims.set(el, anim);
    anim.finished.then(() => {
      if (unfoldAnims.get(el) === anim) unfoldAnims.delete(el);
    }, () => {
      if (unfoldAnims.get(el) === anim) unfoldAnims.delete(el);
    });
  }

  function fold(el, onDone, { origin = '' } = {}) {
    if (!el) { onDone?.(); return; }
    const prev = unfoldAnims.get(el);
    if (prev) {
      try { prev.cancel(); } catch {}
      unfoldAnims.delete(el);
    }
    if (el.hidden) {
      delete el.dataset.silkFolding;
      onDone?.(true);
      return;
    }
    if (origin) el.style.transformOrigin = origin;
    if (prefersReduced() || typeof el.animate !== 'function') {
      delete el.dataset.silkFolding;
      el.hidden = true;
      onDone?.(true);
      return;
    }
    el.dataset.silkFolding = '1';
    const anim = el.animate([
      { opacity: 1, transform: 'translate3d(0, 0, 0) scaleY(1)' },
      { opacity: 0, transform: 'translate3d(0, -4px, 0) scaleY(0.06)' }
    ], { duration: REVERSE_UNFOLD_MS, easing: REVERSE_UNFOLD_EASE, fill: 'forwards' });
    unfoldAnims.set(el, anim);
    anim.finished.then(() => {
      if (unfoldAnims.get(el) === anim) {
        unfoldAnims.delete(el);
        delete el.dataset.silkFolding;
        el.hidden = true;
        try { anim.cancel(); } catch {}
        onDone?.(true);
      } else {
        onDone?.(false);
      }
    }, () => {
      if (unfoldAnims.get(el) === anim) {
        unfoldAnims.delete(el);
        delete el.dataset.silkFolding;
        onDone?.(false);
      }
    });
  }

  // Crimson Magnetic Lift — strictly scoped to #primaryActionBtn (Translate This Video)
  let crimsonGlyphs = [];
  let crimsonBtn = null;

  function resetCrimsonLift() {
    if (crimsonBtn) crimsonBtn.removeAttribute('data-crimson-hot');
    for (const item of crimsonGlyphs) {
      item.el.style.transform = '';
      item.el.style.color = '';
    }
  }

  function hydrateCrimsonCta() {
    const btn = root.getElementById?.('primaryActionBtn');
    if (!btn) return;
    crimsonBtn = btn;
    const lbl = btn.querySelector('.cta-label');
    if (!lbl) return;
    if (!lbl.querySelector('.silk-char')) {
      const text = lbl.textContent || '';
      const frag = root.createDocumentFragment();
      for (const ch of text) {
        const sp = root.createElement('span');
        sp.className = ch === ' ' ? 'silk-char silk-space' : 'silk-char';
        sp.textContent = ch === ' ' ? '\u00a0' : ch;
        frag.appendChild(sp);
      }
      lbl.textContent = '';
      lbl.appendChild(frag);
    }
    crimsonGlyphs = [...lbl.querySelectorAll('.silk-char:not(.silk-space)')].map((el) => ({ el }));
  }

  function bindCrimsonCta() {
    const btn = root.getElementById?.('primaryActionBtn');
    if (!btn || btn.dataset.crimsonBound === '1') return;
    btn.dataset.crimsonBound = '1';
    const RADIUS_PX = 34;
    const SIGMA_SQ_2 = 2 * 17 * 17;
    const MAX_LIFT_PX = 4;

    const applyAt = (clientX, clientY) => {
      if (prefersReduced() || btn.disabled || btn.classList.contains('is-stop')) {
        resetCrimsonLift();
        return;
      }
      const br = btn.getBoundingClientRect();
      btn.style.setProperty('--pointer-x', `${Math.round(clientX - br.left)}px`);
      btn.style.setProperty('--pointer-y', `${Math.round(clientY - br.top)}px`);
      btn.setAttribute('data-crimson-hot', '1');
      const lbl = btn.querySelector('.cta-label');
      if (lbl && !lbl.querySelector('.silk-char')) hydrateCrimsonCta();
      for (const g of crimsonGlyphs) {
        const r = g.el.getBoundingClientRect();
        const cx = r.left + r.width * 0.5;
        const cy = r.top + r.height * 0.5;
        const dx = clientX - cx;
        const dy = clientY - cy;
        const d2 = dx * dx + dy * dy;
        const w = d2 <= RADIUS_PX * RADIUS_PX ? Math.exp(-d2 / SIGMA_SQ_2) : 0;
        if (w > 0.02) {
          g.el.style.transform = `translateY(${(-w * MAX_LIFT_PX).toFixed(2)}px)`;
          g.el.style.color = `rgb(255, ${Math.round(255 - w * 70)}, ${Math.round(255 - w * 62)})`;
        } else {
          g.el.style.transform = '';
          g.el.style.color = '';
        }
      }
    };

    btn.addEventListener('pointermove', (e) => {
      if (e.pointerType && e.pointerType !== 'mouse' && e.pointerType !== 'pen') return;
      applyAt(e.clientX, e.clientY);
    }, { passive: true });
    btn.addEventListener('pointerleave', resetCrimsonLift, { passive: true });
    btn.addEventListener('blur', resetCrimsonLift, { passive: true });
  }

  const origRefresh = refresh;
  function refreshAll() {
    origRefresh();
    hydrateCrimsonCta();
    bindCrimsonCta();
  }

  root.addEventListener('pointerdown', onPointerDown, { passive: true });
  root.addEventListener('click', onClick, { passive: true });
  root.addEventListener('keydown', onKeyDown, { passive: true });
  initRevealObserver();
  refreshAll();

  return {
    refresh: refreshAll,
    unfold,
    fold,
    resetCrimsonLift,
    destroy() {
      resetCrimsonLift();
      root.removeEventListener('pointerdown', onPointerDown);
      root.removeEventListener('click', onClick);
      root.removeEventListener('keydown', onKeyDown);
      revealObserver?.disconnect();
    }
  };
}
