/**
 * typography-engine.mjs — Ready to Translate Magnetic Proximity Typography (Lingo Project Silk).
 * Smooth Gaussian proximity lift (`influence = exp(-d^2 / (2 * r^2))`) without aggressive wobble,
 * shaking, rotation jitter, or heavy neon text shadows.
 *   - Short labels & headings: smooth per-glyph cursor-following lift (`0.5-3px` max)
 *   - Dense paragraphs, helper text, numeric telemetry: calm proximity brightness & subtle 1px lift
 *   - Idle state keeps native `display: inline` kerning; switches `.silk-char` to `inline-block` only while active.
 */

const PROXIMITY_RADIUS_PX = 52;
const SIGMA_SQ_2 = 2 * PROXIMITY_RADIUS_PX * PROXIMITY_RADIUS_PX;
const SETTLE_EPS = 0.04;

const EXCLUDE_SELECTOR = [
  'input',
  'textarea',
  'select',
  'option',
  'svg',
  'svg *',
  '.studio-caption-box',
  '.studio-caption-box *',
  '.preset-mini-sample',
  '.look-card-sample',
  '[contenteditable]'
].join(',');

// Short interactive/display labels suited for subtle per-glyph Ready-to-Translate wave
const CHAR_WAVE_SELECTOR = [
  '.brand-title',
  '#homeStatusText',
  '.cta-label',
  '.exact-title-line > b',
  '.play-label-wrap > span:last-child',
  '.shortcut-copy b',
  '.subpage-title-group h2',
  '.subpage-title-center h2',
  '.dock-item > span:last-child',
  '.section-head h2',
  '.subtab-btn',
  '.studio-tab',
  '.ses-prog-head b',
  '.set-copy b',
  '.ses-sec-head b',
  '.row-title-sm b',
  '.hero-left h1',
  '.intro h1'
].join(',');

// Whole-label/paragraph soft proximity targets (never split into per-char spans)
const WHOLE_TEXT_SELECTOR = [
  'p', 'small', 'label', '.helper-note', '.sub-note', '.muted-meta',
  '.subpage-sub', '.brand-subtitle', '.popup-footer > span', '.footer-privacy-link',
  '.lang-label', '.voice-chip-text', '.see-all-btn span', '.outputs-summary > span:last-child',
  '.tabular-nums', '.slider-val', '.slider-lbl', '.ses-ring-pct',
  '.empty', '.empty-inline', '.hint', '.about-body', '.stage-coords'
].join(',');

function maxLiftFor(el) {
  if (el.matches('h1, h2, .brand-title, .cta-label')) return 2.5;
  if (el.matches('small, .subpage-sub, .muted-meta')) return 1.1;
  return 1.75;
}

export function initTypographyEngine({
  doc = globalThis.document,
  win = globalThis.window
} = {}) {
  if (!doc || !win?.matchMedia) return {refresh() {}, pulseNumeric() {}, destroy() {}};

  const reducedMq = win.matchMedia('(prefers-reduced-motion: reduce)');
  const hoverFineMq = win.matchMedia('(hover: hover) and (pointer: fine)');

  let pointerX = -9999;
  let pointerY = -9999;
  let pointerInside = false;
  let rafId = 0;
  let lastTs = 0;

  // Map<HTMLElement, {maxLift, chars: Array<{el, cx, cy, curY}>}>
  const waveRoots = new Map();
  let wholeNodes = [];
  let rectsDirty = true;
  let mutationObs = null;

  const isEnabled = () => hoverFineMq.matches && !reducedMq.matches;

  function hydrateWaveRoots() {
    const found = new Set();
    doc.querySelectorAll(CHAR_WAVE_SELECTOR).forEach((el) => {
      if (el.matches(EXCLUDE_SELECTOR)) return;
      found.add(el);
      const existing = el.querySelectorAll(':scope > .silk-char');
      const plain = existing.length
        ? [...existing].map((c) => c.textContent).join('')
        : (el.textContent || '');
      const raw = (existing.length && el.textContent !== plain ? el.textContent : plain).trim();
      if (!raw || raw.length > 42) return;

      if (!existing.length || el.dataset.silkRaw !== raw) {
        el.dataset.silkRaw = raw;
        el.setAttribute('aria-label', raw);
        const frag = doc.createDocumentFragment();
        const chars = [];
        for (const ch of [...raw]) {
          const span = doc.createElement('span');
          span.setAttribute('aria-hidden', 'true');
          if (ch === ' ') {
            span.className = 'silk-char silk-space';
            span.textContent = ' ';
          } else {
            span.className = 'silk-char';
            span.textContent = ch;
            chars.push({el: span, cx: 0, cy: 0, curY: 0});
          }
          frag.appendChild(span);
        }
        el.replaceChildren(frag);
        waveRoots.set(el, {maxLift: maxLiftFor(el), chars, active: false});
      }
    });

    for (const key of waveRoots.keys()) {
      if (!found.has(key) || !key.isConnected) waveRoots.delete(key);
    }

    wholeNodes = [...doc.querySelectorAll(WHOLE_TEXT_SELECTOR)].filter((el) => {
      if (el.matches(EXCLUDE_SELECTOR) || el.closest('[data-silk-raw]')) return false;
      return true;
    }).map((el) => ({el, rect: null}));
    rectsDirty = true;
  }

  function measureVisibleCenters() {
    for (const [root, entry] of waveRoots) {
      if (!root.isConnected || root.closest('[hidden]') || root.offsetParent === null) {
        entry.visible = false;
        continue;
      }
      const rr = root.getBoundingClientRect();
      entry.visible = rr.width > 0 && rr.height > 0;
      entry.rect = rr;
      if (!entry.visible) continue;
      for (const ch of entry.chars) {
        const cr = ch.el.getBoundingClientRect();
        ch.cx = cr.left + cr.width * 0.5;
        ch.cy = cr.top + cr.height * 0.5;
      }
    }
    for (let i = 0; i < wholeNodes.length; i += 1) {
      const item = wholeNodes[i];
      if (!item.el.isConnected || item.el.closest('[hidden]') || item.el.offsetParent === null) {
        item.rect = null;
      } else {
        const r = item.el.getBoundingClientRect();
        item.rect = (r.width > 0 && r.height > 0) ? r : null;
      }
    }
    rectsDirty = false;
  }

  function clearAll() {
    pointerInside = false;
    lastTs = 0;
    for (const [root, entry] of waveRoots) {
      root.removeAttribute('data-silk-active');
      entry.active = false;
      for (const ch of entry.chars) {
        ch.curY = 0;
        ch.el.style.transform = '';
        ch.el.style.removeProperty('--sb');
      }
    }
    for (const item of wholeNodes) {
      item.el.removeAttribute('data-silk-near');
    }
    if (rafId) {
      win.cancelAnimationFrame(rafId);
      rafId = 0;
    }
  }

  function tick(now = performance.now()) {
    rafId = 0;
    const dt = lastTs ? Math.max(1, Math.min(48, now - lastTs)) : 16.67;
    lastTs = now;
    const alpha = 1 - Math.exp(-dt / 52);

    if (!isEnabled() || doc.hidden) {
      clearAll();
      return;
    }
    if (rectsDirty) measureVisibleCenters();

    let needsMore = false;

    for (const [root, entry] of waveRoots) {
      if (!entry.visible) continue;
      const rr = entry.rect;
      const dxBox = pointerInside ? Math.max(rr.left - pointerX, 0, pointerX - rr.right) : 9999;
      const dyBox = pointerInside ? Math.max(rr.top - pointerY, 0, pointerY - rr.bottom) : 9999;
      const nearRoot = pointerInside && (dxBox * dxBox + dyBox * dyBox <= PROXIMITY_RADIUS_PX * PROXIMITY_RADIUS_PX);

      if (nearRoot && !entry.active) {
        root.setAttribute('data-silk-active', '1');
        entry.active = true;
      }

      let anyMoved = false;
      for (const ch of entry.chars) {
        let targetY = 0;
        let inf = 0;
        if (nearRoot) {
          const dx = pointerX - ch.cx;
          const dy = pointerY - ch.cy;
          const d2 = dx * dx + dy * dy;
          if (d2 < SIGMA_SQ_2 * 3.5) {
            inf = Math.exp(-d2 / SIGMA_SQ_2);
            targetY = -entry.maxLift * inf;
          }
        }
        const delta = targetY - ch.curY;
        if (Math.abs(delta) > SETTLE_EPS) {
          ch.curY += delta * alpha;
          anyMoved = true;
          needsMore = true;
        } else {
          ch.curY = targetY;
          if (Math.abs(ch.curY) > SETTLE_EPS) anyMoved = true;
        }

        if (Math.abs(ch.curY) > 0.02) {
          ch.el.style.transform = `translate3d(0, ${ch.curY.toFixed(2)}px, 0)`;
          ch.el.style.setProperty('--sb', inf.toFixed(2));
        } else if (ch.el.style.transform) {
          ch.el.style.transform = '';
          ch.el.style.removeProperty('--sb');
        }
      }

      if (!nearRoot && !anyMoved && entry.active) {
        root.removeAttribute('data-silk-active');
        entry.active = false;
      }
    }

    // Whole-node gentle proximity illumination using cached geometry
    for (let i = 0; i < wholeNodes.length; i += 1) {
      const {el, rect: r} = wholeNodes[i];
      if (!r) {
        el.removeAttribute('data-silk-near');
        continue;
      }
      if (!pointerInside) {
        el.removeAttribute('data-silk-near');
        continue;
      }
      const dx = Math.max(r.left - pointerX, 0, pointerX - r.right);
      const dy = Math.max(r.top - pointerY, 0, pointerY - r.bottom);
      if (dx * dx + dy * dy <= 28 * 28) el.setAttribute('data-silk-near', '1');
      else el.removeAttribute('data-silk-near');
    }

    if (needsMore) {
      rafId = win.requestAnimationFrame(tick);
    } else {
      lastTs = 0;
    }
  }

  const scheduleTick = () => {
    if (!rafId && isEnabled()) rafId = win.requestAnimationFrame(tick);
  };

  const onPointerMove = (e) => {
    if (!isEnabled() || doc.hidden) return;
    if (e.pointerType && e.pointerType !== 'mouse' && e.pointerType !== 'pen') return;
    pointerInside = true;
    pointerX = e.clientX;
    pointerY = e.clientY;
    scheduleTick();
  };

  const onMouseOut = (e) => {
    if (!e.relatedTarget) {
      pointerInside = false;
      scheduleTick();
    }
  };

  const onDirty = () => {
    rectsDirty = true;
    if (pointerInside && isEnabled()) scheduleTick();
  };

  doc.addEventListener('pointermove', onPointerMove, {passive: true});
  doc.addEventListener('mouseout', onMouseOut, {passive: true});
  doc.addEventListener('scroll', onDirty, {passive: true, capture: true});
  doc.addEventListener('transitionend', onDirty, {passive: true});
  win.addEventListener('resize', onDirty, {passive: true});
  win.addEventListener('blur', clearAll, {passive: true});
  doc.addEventListener('visibilitychange', () => { if (doc.hidden) clearAll(); }, {passive: true});
  if (typeof win.MutationObserver === 'function' && doc.body) {
    mutationObs = new win.MutationObserver(onDirty);
    mutationObs.observe(doc.body, {attributes: true, attributeFilter: ['hidden'], subtree: true});
  }

  hydrateWaveRoots();

  return {
    refresh() {
      hydrateWaveRoots();
      rectsDirty = true;
    },
    pulseNumeric(el) {
      if (!el || reducedMq.matches || typeof el.animate !== 'function') return;
      el.animate([
        {opacity: 0.78, transform: 'scale(1)'},
        {opacity: 1, transform: 'scale(1.03)'},
        {opacity: 1, transform: 'scale(1)'}
      ], {duration: 240, easing: 'cubic-bezier(0.22, 1, 0.36, 1)'});
    },
    destroy() {
      clearAll();
      doc.removeEventListener('pointermove', onPointerMove);
      doc.removeEventListener('mouseout', onMouseOut);
      doc.removeEventListener('scroll', onDirty, {capture: true});
      doc.removeEventListener('transitionend', onDirty);
      win.removeEventListener('resize', onDirty);
      win.removeEventListener('blur', clearAll);
      mutationObs?.disconnect();
      mutationObs = null;
      waveRoots.clear();
      wholeNodes = [];
    }
  };
}
