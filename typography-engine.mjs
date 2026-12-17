/**
 * typography-engine.mjs — Stationary Chromatic Flow Typography Engine (Lingo Project Silk).
 * Replaces kinetic glyph lift/wobble with cursor-responsive Gaussian blue color interpolation:
 *   - 100% stationary characters (`display: inline`, ZERO `transform`, ZERO scaling/shake)
 *   - Per-letter localized sky-blue interpolation (`exp(-d^2 / (2 * r^2))`, ~34-44px localized field)
 *   - Contrast-aware peak target (bright icy cyan on filled blue buttons, electric sky-blue #42b4ff on dark glass)
 *   - Smooth asymmetric settle (~165ms entry attack / ~320ms calm fade-out)
 *   - Strictly excludes error/disabled semantics and live video caption overlays.
 */

const PROXIMITY_RADIUS_PX = 42;
const SIGMA_PX = 24;
const SIGMA_SQ_2 = 2 * SIGMA_PX * SIGMA_PX;
const ATTACK_TC_MS = 56;
const RELEASE_TC_MS = 108;
const SETTLE_EPS = 0.008;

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
  '.danger-btn',
  '.danger-link-btn',
  '.alert-banner.is-error',
  '.alert-banner.is-error *',
  'button:disabled',
  'button:disabled *',
  '[aria-disabled="true"]',
  '[aria-disabled="true"] *',
  '.race-row.skipped',
  '.race-row.skipped *',
  '.sync-state-tag.off',
  '#primaryActionBtn:not(.is-stop) .cta-label',
  '#primaryActionBtn:not(.is-stop) .cta-label *',
  '[contenteditable]'
].join(',');

// Primary UI labels receiving per-glyph stationary Chromatic Flow
const CHAR_FLOW_SELECTOR = [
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
  '.intro h1',
  '.lang-label',
  '.voice-chip-text',
  '.see-all-btn span',
  '.look-card-name'
].join(',');

// Whole-block labels & secondary copy smoothly tinted without excessive DOM wrapping
const WHOLE_TEXT_SELECTOR = [
  'p', 'small', 'label', '.helper-note', '.sub-note', '.muted-meta',
  '.subpage-sub', '.brand-subtitle', '.popup-footer > span', '.footer-privacy-link',
  '.outputs-summary > span:last-child', '.tabular-nums', '.slider-val', '.slider-lbl',
  '.ses-ring-pct', '.ses-stat > b', '.empty', '.empty-inline', '.hint',
  '.about-body', '.stage-coords', '.modal-option-title', '.modal-option-native',
  '.lib-row-title', '.phase-badge', '.exact-mini-tag', '.status-pill > span:last-child'
].join(',');

const SKY_BLUE_DARK_GLASS = [74, 176, 255];   // Luminous cobalt-sky #4AB0FF over dark glass
const ICE_BLUE_FILLED_CTA = [176, 232, 255];  // High-contrast ice blue over filled cobalt buttons

function parseCssRgb(str) {
  if (!str) return null;
  const m = str.match(/rgba?\(\s*(\d+)\s*[,\s]\s*(\d+)\s*[,\s]\s*(\d+)/i);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function targetRgbFor(el) {
  if (el.closest('.cta-primary, .ob-primary, .subtab-btn.active, .studio-tab.active')) {
    return ICE_BLUE_FILLED_CTA;
  }
  return SKY_BLUE_DARK_GLASS;
}

function mixRgb(base, target, t) {
  const clamped = t < 0 ? 0 : (t > 1 ? 1 : t);
  const r = Math.round(base[0] + (target[0] - base[0]) * clamped);
  const g = Math.round(base[1] + (target[1] - base[1]) * clamped);
  const b = Math.round(base[2] + (target[2] - base[2]) * clamped);
  return `rgb(${r}, ${g}, ${b})`;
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

  // Map<HTMLElement, {visible, rect, baseRgb, targetRgb, active, chars: Array<{el, cx, cy, cur}>}>
  const flowRoots = new Map();
  let wholeNodes = [];
  let rectsDirty = true;
  let mutationObs = null;

  const isEnabled = () => hoverFineMq.matches && !reducedMq.matches;

  function hydrateFlowRoots() {
    const found = new Set();
    doc.querySelectorAll(CHAR_FLOW_SELECTOR).forEach((el) => {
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
            chars.push({el: span, cx: 0, cy: 0, cur: 0});
          }
          frag.appendChild(span);
        }
        el.replaceChildren(frag);
        flowRoots.set(el, {
          visible: false,
          rect: null,
          baseRgb: null,
          targetRgb: targetRgbFor(el),
          active: false,
          chars
        });
      } else {
        const prev = flowRoots.get(el);
        if (prev) {
          prev.targetRgb = targetRgbFor(el);
          prev.baseRgb = null; // refresh resting base color across state/active changes
        }
      }
    });

    for (const key of flowRoots.keys()) {
      if (!found.has(key) || !key.isConnected) flowRoots.delete(key);
    }

    const prevWhole = new Map(wholeNodes.map((n) => [n.el, n.cur || 0]));
    wholeNodes = [...doc.querySelectorAll(WHOLE_TEXT_SELECTOR)].filter((el) => {
      if (el.matches(EXCLUDE_SELECTOR) || el.closest('[data-silk-raw]') || el.querySelector('.silk-char')) return false;
      return true;
    }).map((el) => ({
      el,
      rect: null,
      baseRgb: null,
      targetRgb: targetRgbFor(el),
      cur: prevWhole.get(el) || 0
    }));
    rectsDirty = true;
  }

  function measureVisibleCenters() {
    for (const [root, entry] of flowRoots) {
      if (!root.isConnected || root.closest('[hidden]') || root.offsetParent === null || root.matches(EXCLUDE_SELECTOR)) {
        entry.visible = false;
        continue;
      }
      const rr = root.getBoundingClientRect();
      entry.visible = rr.width > 0 && rr.height > 0;
      entry.rect = rr;
      if (!entry.visible) continue;
      entry.targetRgb = targetRgbFor(root);
      if (!entry.active) {
        entry.baseRgb = parseCssRgb(win.getComputedStyle(root).color) || [236, 244, 255];
      }
      for (const ch of entry.chars) {
        const cr = ch.el.getBoundingClientRect();
        ch.cx = cr.left + cr.width * 0.5;
        ch.cy = cr.top + cr.height * 0.5;
      }
    }
    for (let i = 0; i < wholeNodes.length; i += 1) {
      const item = wholeNodes[i];
      if (!item.el.isConnected || item.el.closest('[hidden]') || item.el.offsetParent === null || item.el.matches(EXCLUDE_SELECTOR)) {
        item.rect = null;
      } else {
        const r = item.el.getBoundingClientRect();
        item.rect = (r.width > 0 && r.height > 0) ? r : null;
        if (item.rect) {
          item.targetRgb = targetRgbFor(item.el);
          if (item.cur <= SETTLE_EPS) {
            item.baseRgb = parseCssRgb(win.getComputedStyle(item.el).color) || [186, 206, 236];
          }
        }
      }
    }
    rectsDirty = false;
  }

  function clearAll() {
    pointerInside = false;
    lastTs = 0;
    for (const [root, entry] of flowRoots) {
      root.removeAttribute('data-silk-active');
      entry.active = false;
      for (const ch of entry.chars) {
        ch.cur = 0;
        if (ch.el.style.color) ch.el.style.color = '';
        ch.el.style.removeProperty('--sb');
      }
    }
    for (const item of wholeNodes) {
      item.cur = 0;
      if (item.el.style.color) item.el.style.color = '';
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
    const attackAlpha = 1 - Math.exp(-dt / ATTACK_TC_MS);
    const releaseAlpha = 1 - Math.exp(-dt / RELEASE_TC_MS);

    if (!isEnabled() || doc.hidden) {
      clearAll();
      return;
    }
    if (rectsDirty) measureVisibleCenters();

    let needsMore = false;

    for (const [root, entry] of flowRoots) {
      if (!entry.visible) continue;
      const rr = entry.rect;
      const dxBox = pointerInside ? Math.max(rr.left - pointerX, 0, pointerX - rr.right) : 9999;
      const dyBox = pointerInside ? Math.max(rr.top - pointerY, 0, pointerY - rr.bottom) : 9999;
      const nearRoot = pointerInside && (dxBox * dxBox + dyBox * dyBox <= PROXIMITY_RADIUS_PX * PROXIMITY_RADIUS_PX);

      if (nearRoot && !entry.active) {
        entry.baseRgb = parseCssRgb(win.getComputedStyle(root).color) || entry.baseRgb || [236, 244, 255];
        entry.targetRgb = targetRgbFor(root);
        root.setAttribute('data-silk-active', '1');
        entry.active = true;
      }

      const base = entry.baseRgb || [236, 244, 255];
      const tgtRgb = entry.targetRgb || SKY_BLUE_DARK_GLASS;
      let anyColored = false;

      for (const ch of entry.chars) {
        let target = 0;
        if (nearRoot) {
          const dx = pointerX - ch.cx;
          const dy = pointerY - ch.cy;
          const d2 = dx * dx + dy * dy;
          if (d2 < SIGMA_SQ_2 * 3.5) {
            target = Math.exp(-d2 / SIGMA_SQ_2);
          }
        }
        const delta = target - ch.cur;
        if (Math.abs(delta) > SETTLE_EPS) {
          ch.cur += delta * (delta > 0 ? attackAlpha : releaseAlpha);
          needsMore = true;
        } else {
          ch.cur = target;
        }

        if (ch.cur > SETTLE_EPS) {
          anyColored = true;
          ch.el.style.color = mixRgb(base, tgtRgb, ch.cur);
        } else if (ch.el.style.color) {
          ch.el.style.color = '';
        }
      }

      if (!nearRoot && !anyColored && entry.active) {
        root.removeAttribute('data-silk-active');
        entry.active = false;
      }
    }

    // Whole-node localized blue Chromatic Flow
    for (let i = 0; i < wholeNodes.length; i += 1) {
      const item = wholeNodes[i];
      const r = item.rect;
      let target = 0;
      if (r && pointerInside) {
        const dx = Math.max(r.left - pointerX, 0, pointerX - r.right);
        const dy = Math.max(r.top - pointerY, 0, pointerY - r.bottom);
        const d2 = dx * dx + dy * dy;
        if (d2 <= PROXIMITY_RADIUS_PX * PROXIMITY_RADIUS_PX) {
          target = Math.exp(-d2 / SIGMA_SQ_2) * 0.88;
        }
      }
      const delta = target - item.cur;
      if (Math.abs(delta) > SETTLE_EPS) {
        item.cur += delta * (delta > 0 ? attackAlpha : releaseAlpha);
        needsMore = true;
      } else {
        item.cur = target;
      }

      if (item.cur > SETTLE_EPS && r) {
        const base = item.baseRgb || [186, 206, 236];
        item.el.style.color = mixRgb(base, item.targetRgb || SKY_BLUE_DARK_GLASS, item.cur);
        item.el.setAttribute('data-silk-near', '1');
      } else {
        if (item.el.style.color) item.el.style.color = '';
        item.el.removeAttribute('data-silk-near');
      }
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

  hydrateFlowRoots();

  return {
    refresh() {
      hydrateFlowRoots();
      rectsDirty = true;
    },
    pulseNumeric(el) {
      if (!el || reducedMq.matches || typeof el.animate !== 'function') return;
      el.animate([
        {opacity: 0.72},
        {opacity: 1}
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
      flowRoots.clear();
      wholeNodes = [];
    }
  };
}
