/*!
 * skeuomorphic.js — Tactile surface, bevel & specular hover glint helper
 * Stamps calibrated machined bezel classes onto [data-bevel] elements
 * and tracks compositor-safe cursor sheen on hovered hardware keys.
 */
(() => {
  'use strict';

  const SPOT_SELECTOR = '.sk-key, .preset, .output-row, .pill-button, .back-pill, .exact-toggle-pill, .primary-button';

  function bindBevels() {
    document.querySelectorAll('[data-bevel]').forEach((el) => {
      if (el.dataset.bevelBound === '1') return;
      el.dataset.bevelBound = '1';
      el.classList.add('sk-panel');
    });
  }

  function bindSpecularHover() {
    if (document.body?.dataset.skSpotBound === '1') return;
    if (document.body) document.body.dataset.skSpotBound = '1';
    let rafId = 0;
    let pendingEvent = null;

    const flush = () => {
      rafId = 0;
      const ev = pendingEvent;
      pendingEvent = null;
      if (!ev) return;
      const target = ev.target?.closest?.(SPOT_SELECTOR);
      if (!target || target.disabled) return;
      const rect = target.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const x = Math.max(0, Math.min(rect.width, ev.clientX - rect.left));
      const y = Math.max(0, Math.min(rect.height, ev.clientY - rect.top));
      target.style.setProperty('--sk-hx', `${((x / rect.width) * 100).toFixed(1)}%`);
      target.style.setProperty('--sk-hy', `${((y / rect.height) * 100).toFixed(1)}%`);
    };

    document.addEventListener('pointermove', (ev) => {
      pendingEvent = ev;
      if (!rafId) rafId = requestAnimationFrame(flush);
    }, {passive: true});
  }

  function init() {
    bindBevels();
    bindSpecularHover();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, {once: true});
  } else {
    init();
  }

  window.LingoSkeuo = {init};
})();
