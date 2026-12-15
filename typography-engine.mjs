/**
 * typography-engine.mjs — Universal Reactive Typography Engine (Lingo Living Glass 4.2).
 * Provides named typographic interactions across ALL visible static & dynamic text:
 *   1. GlyphRipple   — Signature short labels ('Lingo', 'Ready to translate', 'Translate this video',
 *                      'Exact Mode', 'AI dubbing', 'Caption Studio', 'Caption Library',
 *                      'Live Session', 'Home', 'Session', 'Settings')
 *   2. ElasticLift   — Headings, primary labels, nav cards, row titles (controlled overshoot settle)
 *   3. ChromaticSweep— Descriptions, helper instructions, empty notes (high-contrast optical sweep)
 *   4. NumericPulse  — Percentages, counts, pixels, seconds, storage, offsets (tabular-numeral scale glow)
 *   5. SignalRipple / StarlightText / ElectricText / ArchiveLift / PrecisionText / OpticalFocus /
 *      WarningBloom / SoftFocus — Context-matched semantic typography across every page & modal.
 *
 * Strictly compositor-only (transform + CSS color/text-shadow), zero MutationObserver overhead,
 * safe around text selection, input typing, IME, screen readers, and actual video captions.
 */

const EASE_ENTER = 'cubic-bezier(0.16, 1, 0.3, 1)';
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

const SIGNATURE_SPECS = [
  {selector: '.brand-title', tone: 'prism'},
  {selector: '#homeStatusText', tone: 'mint'},
  {selector: '#primaryActionLabel', tone: 'blue'},
  {selector: '.exact-title-line b', tone: 'gold'},
  {selector: '#homeViewDubLabel', fallbackSelector: '.play-cell:has(#mixDubAudio) .play-label-wrap span:last-child', tone: 'starlight'},
  {selector: '#shortcutStudioBtn .shortcut-copy b', tone: 'studio'},
  {selector: '#shortcutLibraryBtn .shortcut-copy b', tone: 'library'},
  {selector: '#viewSession .subpage-title-group h2', tone: 'signal'},
  {selector: '#dockHomeBtn > span:last-child', tone: 'ice'},
  {selector: '#dockSessionBtn > span:last-child', tone: 'signal'},
  {selector: '#dockSettingsBtn > span:last-child', tone: 'backup'}
];

function findSignatureEl(doc, spec) {
  return doc.querySelector(spec.selector) || (spec.fallbackSelector ? doc.querySelector(spec.fallbackSelector) : null);
}

function classifyTypography(el) {
  if (!el || el.nodeType !== 1) return null;
  if (el.matches(EXCLUDE_SELECTOR)) return null;
  if (el.dataset.tyGlyphRoot === '1') return {fx: 'glyph-ripple', tone: el.dataset.tyTone || 'ice'};

  const cls = typeof el.className === 'string' ? el.className : '';
  const id = el.id || '';

  // Destructive / Warning / Error
  if (el.closest('.danger-row, .inline-warn, .lib-error-banner, .alert-banner.is-error') || id === 'privClearCacheBtn') {
    return {fx: 'warning-bloom', tone: 'rose'};
  }
  // Disabled or Soft Idle indicators
  const btnDisabled = el.closest('button:disabled, [aria-disabled="true"], .race-row.skipped, .sync-state-tag.off');
  if (btnDisabled || (el.tagName === 'SPAN' && el.textContent?.trim() === 'Idle')) {
    return {fx: 'soft-focus', tone: 'silver'};
  }
  // Numeric Readouts (strict tabular stability)
  if (
    cls.includes('tabular-nums') ||
    cls.includes('ses-ring-pct') ||
    cls.includes('slider-val') ||
    cls.includes('race-tag') ||
    cls.includes('stage-time') ||
    cls.includes('set-pill') ||
    ['sesCoverageVal', 'sesChunksVal', 'sesLeadVal', 'sesCuesVal', 'sesSavedCountBadge', 'libCountBadge', 'libCountSubtitle', 'outputsActiveText', 'setDelayVal', 'sesDelayVal', 'stTextSizeVal', 'stWidthVal', 'stBottomVal', 'stTextOpacityVal', 'stBgOpacityVal', 'stBgPaddingVal', 'stBgRadiusVal', 'stHoldSecondsVal', 'stSourceSizeVal', 'stSourceOpacityVal'].includes(id)
  ) {
    return {fx: 'numeric-pulse', tone: el.closest('.exact-card') ? 'gold' : 'timing'};
  }
  // Exact Mode electric text
  if (el.closest('.exact-card, .exact-setting-row, #sesExactTag, .exact-tooltip, #exactTooltip') || id === 'sesRetryBtn' || id === 'sesExactTag') {
    return {fx: 'electric-text', tone: 'gold'};
  }
  // AI Dubbing / Gemini Starlight text
  if (el.closest('#setRowGemini, .play-cell:has(#mixDubAudio)') || id === 'sesOutDubAudio' || id === 'homeVoiceLabel') {
    return {fx: 'starlight-text', tone: 'starlight'};
  }
  // Library / Archive / Import / Backup
  if (el.closest('#viewLibrary, #sesSavedPane, .lib-saved-card, #sesSavedTabBtn')) {
    const tone = el.closest('#libPaneImport') ? 'import' : el.closest('#libPaneBackup') ? 'backup' : 'storage';
    return {fx: el.matches('h2, b, .lib-row-title, .subtab-btn') ? 'archive-lift' : 'chromatic-sweep', tone};
  }
  // Session Telemetry
  if (el.closest('#viewSession, .card.ob-glass, .stat-cell, .attempt-row') && el.matches('h1, h2, b, .phase-badge, .ses-chip')) {
    return {fx: 'signal-ripple', tone: 'signal'};
  }
  // Precision controls & Studio technical values
  if (el.closest('#viewStudio, .ses-sync-card, .settings-subpage') && el.matches('label, .stage-coords, #sesDiagLine, .control-row output, .slider-lbl')) {
    return {fx: 'precision-text', tone: 'timing'};
  }
  // Headings, Primary titles & Interactive Labels -> Elastic Lift
  if (el.matches('h1, h2, h3, b, .cta-label, .lang-label, .see-all-btn span, .footer-privacy-link, .tooltip-link, .pill-btn, .hero-cta, .brand-title, .look-card-name, .subtab-btn, .studio-tab, .lib-filter-chip, .dock-item span, .modal-option-title, .ses-chip b')) {
    let tone = 'ice';
    if (el.closest('.play-cell:has(#mixOriginalAudio)')) tone = 'orig-audio';
    else if (el.closest('.play-cell:has(#mixOriginalCaptions)')) tone = 'orig-cc';
    else if (el.closest('.play-cell:has(#mixTranslatedCaptions)')) tone = 'out-cc';
    else if (el.closest('#setRowCompanion')) tone = 'import';
    else if (el.closest('#setRowPrivacy')) tone = 'mint';
    else if (el.closest('#setRowGroq')) tone = 'rose';
    return {fx: 'elastic-lift', tone};
  }
  // Descriptions, subtitles, helper text -> Chromatic Sweep
  if (el.matches('p, small, label, .exact-sub, .helper-note, .sub-note, .subpage-sub, .brand-subtitle, .popup-footer span, .muted-meta, .empty-inline, .empty, .hint, .about-body, .modal-option-native, .lib-cap-note')) {
    let tone = 'ice';
    if (el.closest('.exact-card')) tone = 'gold';
    else if (el.closest('#viewSession')) tone = 'signal';
    else if (el.closest('#viewLibrary')) tone = 'storage';
    return {fx: 'chromatic-sweep', tone};
  }
  return null;
}

const TARGET_TEXT_QUERY = [
  'h1', 'h2', 'h3', 'b', 'p', 'small', 'label',
  '.cta-label', '.lang-label', '.see-all-btn span', '.voice-chip-text',
  '.play-label-wrap span:last-child', '.status-pill > span:last-child',
  '.outputs-summary > span:last-child', '.popup-footer > span',
  '.footer-privacy-link', '.tooltip-link', '.dock-item > span:last-child',
  '.subtab-btn', '.studio-tab', '.lib-filter-chip', '.set-pill',
  '.ses-ring-pct', '.ses-stat > span', '.tabular-nums', '.slider-val',
  '.slider-lbl', '.helper-note', '.sub-note', '.muted-meta',
  '.stage-coords', '.modal-option-title', '.modal-option-native',
  '.lib-row-title', '.race-tag', '.phase-badge', '.sync-state-tag',
  '.exact-mini-tag', '.hint', '.empty', '.empty-inline', '.about-body'
].join(',');

export function initTypographyEngine({
  doc = globalThis.document,
  win = globalThis.window
} = {}) {
  if (!doc || !win?.matchMedia) return {refresh() {}, destroy() {}};

  const reducedMq = win.matchMedia('(prefers-reduced-motion: reduce)');
  const hoverFineMq = win.matchMedia('(hover: hover) and (pointer: fine)');
  let currentHot = null;
  let lastAnimatedEl = null;

  const isReduced = () => reducedMq.matches;
  const isHoverEnabled = () => hoverFineMq.matches;

  function hydrateSignatures() {
    for (const spec of SIGNATURE_SPECS) {
      const el = findSignatureEl(doc, spec);
      if (!el) continue;
      // Preserve live text string safely; re-build glyph spans whenever textContent updates
      const existingGlyphs = el.querySelectorAll(':scope > .gr-glyph');
      const currentRaw = el.dataset.tyRaw || '';
      const plain = existingGlyphs.length
        ? [...existingGlyphs].map((g) => g.textContent).join('')
        : (el.textContent || '');
      const fullText = existingGlyphs.length && el.textContent !== plain ? (el.textContent || '').trim() : plain.trim();
      const targetText = existingGlyphs.length ? plain : fullText;

      // If external controller overwrote textContent (e.g. Ready -> Connecting), rebuild spans
      if (!existingGlyphs.length || currentRaw !== targetText) {
        const raw = (el.textContent || '').trim();
        if (!raw) continue;
        el.dataset.tyGlyphRoot = '1';
        el.dataset.tyTone = spec.tone;
        el.dataset.tyRaw = raw;
        el.setAttribute('aria-label', raw);
        const frag = doc.createDocumentFragment();
        let idx = 0;
        for (const ch of [...raw]) {
          const span = doc.createElement('span');
          span.setAttribute('aria-hidden', 'true');
          if (ch === ' ') {
            span.className = 'gr-glyph gr-space';
            span.textContent = ' ';
          } else {
            span.className = 'gr-glyph';
            span.dataset.glyphIdx = String(idx++);
            span.textContent = ch;
          }
          frag.appendChild(span);
        }
        el.replaceChildren(frag);
      }
    }
  }

  function clearGlyphWave(rootEl) {
    if (!rootEl) return;
    rootEl.querySelectorAll(':scope > .gr-glyph:not(.gr-space)').forEach((g) => {
      try {
        g.getAnimations?.().forEach((a) => a.cancel());
      } catch {}
    });
  }

  function triggerSignatureWave(rootEl) {
    if (!rootEl || isReduced()) return;
    clearGlyphWave(rootEl);
    const glyphs = rootEl.querySelectorAll(':scope > .gr-glyph:not(.gr-space)');
    glyphs.forEach((g, i) => {
      if (typeof g.animate !== 'function') return;
      g.animate([
        {transform: 'translate3d(0, 0, 0) rotate(0deg) scale(1)'},
        {transform: 'translate3d(0, -2.5px, 0) rotate(-1.5deg) scale(1.04)', offset: 0.36},
        {transform: 'translate3d(0, 0.45px, 0) rotate(0.65deg) scale(0.996)', offset: 0.72},
        {transform: 'translate3d(0, 0, 0) rotate(0deg) scale(1)'}
      ], {
        duration: 280,
        delay: Math.min(140, i * 12),
        easing: EASE_ENTER
      });
    });
  }

  function triggerEntryAnimation(el, fx) {
    if (!el || isReduced() || typeof el.animate !== 'function') return;
    // Skip inline transform only if element sits inside native unbreakable inline wrapper; ensure inline-block via class if inline
    const cs = win.getComputedStyle(el);
    if (cs.display === 'inline') {
      el.dataset.tyInlineLift = '1';
    }

    if (fx === 'numeric-pulse') {
      el.animate([
        {transform: 'scale(1)'},
        {transform: 'scale(1.06)', offset: 0.4},
        {transform: 'scale(1.02)'}
      ], {duration: 220, easing: EASE_ENTER});
      return;
    }

    if (fx === 'elastic-lift' || fx === 'starlight-text' || fx === 'electric-text' || fx === 'archive-lift' || fx === 'signal-ripple' || fx === 'warning-bloom') {
      el.animate([
        {transform: 'translate3d(0, 0, 0) rotate(0deg) scale(1)'},
        {transform: 'translate3d(0, -2.1px, 0) rotate(-1.1deg) scale(1.032)', offset: 0.36},
        {transform: 'translate3d(0, 0.5px, 0) rotate(0.55deg) scale(0.996)', offset: 0.72},
        {transform: 'translate3d(0, -0.8px, 0) rotate(0deg) scale(1.014)'}
      ], {duration: 270, easing: EASE_ENTER});
      return;
    }

    if (fx === 'precision-text') {
      el.animate([
        {transform: 'translate3d(0, 0, 0)'},
        {transform: 'translate3d(2px, 0, 0)', offset: 0.45},
        {transform: 'translate3d(1px, 0, 0)'}
      ], {duration: 210, easing: EASE_ENTER});
    }
  }

  function setHot(el) {
    if (currentHot === el) return;
    if (currentHot) {
      if (currentHot.dataset.tyGlyphRoot === '1') clearGlyphWave(currentHot);
      currentHot.removeAttribute('data-ty-hot');
      currentHot = null;
    }
    if (!el) return;
    const spec = classifyTypography(el);
    if (!spec) return;
    el.setAttribute('data-ty-fx', spec.fx);
    el.setAttribute('data-ty-tone', spec.tone);
    el.setAttribute('data-ty-hot', '1');
    currentHot = el;

    if (lastAnimatedEl !== el) {
      lastAnimatedEl = el;
      if (spec.fx === 'glyph-ripple') triggerSignatureWave(el);
      else triggerEntryAnimation(el, spec.fx);
    }
  }

  function findTextCandidate(target) {
    if (!target || typeof target.closest !== 'function') return null;
    if (target.matches(EXCLUDE_SELECTOR)) return null;
    const glyphRoot = target.closest('[data-ty-glyph-root="1"]');
    if (glyphRoot) return glyphRoot;
    const match = target.closest(TARGET_TEXT_QUERY);
    if (match && !match.matches(EXCLUDE_SELECTOR)) return match;
    return null;
  }

  const onPointerOver = (e) => {
    if (!isHoverEnabled() || doc.hidden) return;
    if (e.pointerType && e.pointerType !== 'mouse' && e.pointerType !== 'pen') return;
    const cand = findTextCandidate(e.target);
    if (cand && cand !== currentHot) {
      lastAnimatedEl = null;
      setHot(cand);
    }
  };

  const onPointerOut = (e) => {
    if (!currentHot) return;
    const next = findTextCandidate(e.relatedTarget);
    if (next !== currentHot) {
      if (currentHot.dataset.tyGlyphRoot === '1') clearGlyphWave(currentHot);
      currentHot.removeAttribute('data-ty-hot');
      currentHot = null;
      lastAnimatedEl = null;
    }
  };

  const onBlur = () => setHot(null);

  doc.addEventListener('pointerover', onPointerOver, {passive: true});
  doc.addEventListener('pointerout', onPointerOut, {passive: true});
  win.addEventListener('blur', onBlur, {passive: true});
  doc.addEventListener('visibilitychange', () => { if (doc.hidden) setHot(null); }, {passive: true});

  hydrateSignatures();

  return {
    refresh() {
      hydrateSignatures();
    },
    pulseNumeric(el, tone = 'timing') {
      if (!el || isReduced() || typeof el.animate !== 'function') return;
      el.setAttribute('data-ty-fx', 'numeric-pulse');
      el.setAttribute('data-ty-tone', tone);
      el.animate([
        {transform: 'scale(1)'},
        {transform: 'scale(1.07)'},
        {transform: 'scale(1)'}
      ], {duration: 220, easing: EASE_ENTER});
    },
    destroy() {
      setHot(null);
      doc.removeEventListener('pointerover', onPointerOver);
      doc.removeEventListener('pointerout', onPointerOut);
      win.removeEventListener('blur', onBlur);
    }
  };
}
