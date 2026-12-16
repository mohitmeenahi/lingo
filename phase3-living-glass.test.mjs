/**
 * phase3-living-glass.test.mjs — Verification tests for Lingo Project Silk:
 * Silk tokens, 11 locked effects, Exact Mode 1550ms 4-phase discharge,
 * Single-Sound Policy (assets/exact-mode-ignition.mp3 ONLY), Transition Engine
 * (Silk Flow, Container Transform, Floating Capsule), and CSS audit invariants.
 * Run: node --test phase3-living-glass.test.mjs
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync, readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

const ROOT = fileURLToPath(new URL('.', import.meta.url));
const read = (rel) => readFileSync(`${ROOT}${rel}`, 'utf8');

test('Project Silk tokens, 11 locked CSS hooks, and Exact Mode 1550ms discharge', () => {
  const obCss = read('obsidian.css');
  const popupCss = read('popup.css');
  const popupHtml = read('popup.html');

  assert.match(obCss, /--silk-ease:\s*cubic-bezier\(0\.22,\s*1,\s*0\.36,\s*1\)/);
  assert.match(obCss, /--silk-flow-ms:\s*520ms/);
  assert.match(obCss, /--silk-container-ms:\s*580ms/);
  assert.match(obCss, /--silk-container-close-ms:\s*540ms/);
  assert.match(obCss, /--silk-capsule-ms:\s*420ms/);
  assert.match(obCss, /--silk-electric-ms:\s*1550ms/);
  assert.match(obCss, /--lingo-shared:\s*580ms/);
  assert.match(obCss, /--lingo-electric:\s*1550ms/);

  // Optical harmony: single cursor light, AI dubbing starlight exception, Liquid Glass capsule, reverse proxy
  for (const selector of [
    '.ambient-cursor-field',
    '.ob-switch-pill',
    '.silk-char',
    '[data-silk-active="1"]',
    '.play-cell .ic-slot[data-icon="sparkles"]::before',
    '.is-reverse-proxy',
    '.floating-capsule',
    '.floating-capsule-fill',
    '.subtabs[data-capsule-ready="1"] > .subtab-btn.active',
    '.studio-tabs[data-capsule-ready="1"] > .studio-tab.active',
    '.liquid-ripple-ring',
    '.ob-switch.is-stretching',
    '.silk-range-bubble',
    '.search-field[data-search-near="1"]',
    '.silk-reveal-pending'
  ]) {
    assert.ok(obCss.includes(selector), `Missing Project Silk selector: ${selector}`);
  }
  assert.equal(/\.ic-slot::before\b/.test(obCss), false, 'Ordinary icons must have zero ::before glow');
  assert.equal(/\.dock-item\.active\s+\.dock-ic::before/.test(obCss), false, 'Bottom dock must not glow permanently');
  assert.equal(/\.play-cell\.is-on\s+\[data-icon="sparkles"\]::before/.test(popupCss), false, 'AI dubbing must not glow permanently when enabled');
  assert.match(popupCss, /\.look-card\[data-pan-active="1"\]\s+\.look-card-bg/);

  // Typography must remain strictly stationary (zero curY / translate3d on silk-char)
  const typoJs = read('typography-engine.mjs');
  assert.equal(/translate3d|curY/.test(typoJs), false, 'Chromatic Flow must not move or bounce characters');
  assert.match(typoJs, /SKY_BLUE_DARK_GLASS/);

  // No bright flash sweep veil in popup.css or transition-engine.mjs
  assert.equal(/\.route-sweep-veil\s*\{/.test(popupCss), false);
  assert.equal(/photon-flash/.test(read('transition-engine.mjs')), false);

  // Live Session explicit vertical gap & dock scroll clearance
  assert.match(popupCss, /#sesLivePane:not\(\[hidden\]\),\s*#sesSavedPane:not\(\[hidden\]\)\s*\{[^}]*display:\s*flex[^}]*flex-direction:\s*column[^}]*gap:\s*10px/s);
  assert.match(popupCss, /\.popup-scroll\s*\{[^}]*padding:\s*10px 13px 90px;[^}]*scroll-padding-bottom:\s*90px;/s);

  // Enhanced Exact Mode 1550ms 4-phase Electric Blue branching discharge (zero circle rings)
  assert.match(popupCss, /\.exact-card\.is-exact-on\b/);
  assert.match(popupCss, /\.exact-badge\.is-exact-burst\b/);
  assert.match(popupCss, /\.exact-badge\s+\.zap-bloom\b/);
  assert.match(popupCss, /#006dff|#68baff|#e1f7ff/i);
  assert.match(popupCss, /@keyframes lingo-zap-arc-branch\b/);
  assert.equal(/zap-ring/.test(popupCss), false, 'Circle thunder rings must remain removed');
  assert.match(popupHtml, /id="setUiSoundsSwitch"/);
  const homeSlice = popupHtml.slice(popupHtml.indexOf('id="viewHome"'), popupHtml.indexOf('id="viewSession"'));
  assert.equal(/uiSounds/i.test(homeSlice), false);
});

test('Structured semantic SVG icon groups & Electric Blue multi-layer branching lightning', () => {
  const iconsJs = read('icons.mjs');
  for (const cls of [
    'ic-globe-meridians',
    'ic-lang-a',
    'ic-lang-b',
    'zap-bolt-core',
    'zap-layer-bloom',
    'zap-layer-mid',
    'zap-layer-core',
    'zap-ch-1',
    'zap-ch-2',
    'zap-ch-3',
    'zap-ch-4',
    'zap-ch-5',
    'zap-ch-6',
    'ic-eq-1',
    'ic-wave-outer',
    'ic-spark-main',
    'ic-layer-top',
    'ic-folder-sheet',
    'ic-home-frame',
    'ic-bar-1',
    'ic-clock-hand',
    'lingoLogo'
  ]) {
    assert.ok(iconsJs.includes(cls), `Missing semantic SVG group ${cls}`);
  }
  assert.equal(/zap-ring/.test(iconsJs), false, 'Circle thunder rings must not exist in ICONS.zap');
});

test('core.mjs normalizes uiSoundsEnabled boolean defaulting true', async () => {
  const {DEFAULT_SETTINGS, normalizeSettings} = await import('./core.mjs');
  assert.equal(DEFAULT_SETTINGS.uiSoundsEnabled, true);
  assert.equal(normalizeSettings({}).uiSoundsEnabled, true);
  assert.equal(normalizeSettings({uiSoundsEnabled: false}).uiSoundsEnabled, false);
  assert.equal(normalizeSettings({uiSoundsEnabled: 'yes'}).uiSoundsEnabled, true);
});

test('Single-Sound Policy: ONLY assets/exact-mode-ignition.mp3 plays on explicit Exact ON', async () => {
  const {createHash} = await import('node:crypto');
  const mp3Path = `${ROOT}assets/exact-mode-ignition.mp3`;
  assert.equal(existsSync(mp3Path), true, 'assets/exact-mode-ignition.mp3 must exist');
  const mp3Buf = readFileSync(mp3Path);
  assert.equal(mp3Buf.length, 24813);
  const digest = createHash('sha256').update(mp3Buf).digest('hex');
  assert.equal(digest, 'e05ed6f91ccb5ae92d091b9abc7fce6f0d35d683061162de95bb3434c44dc060');

  const {createUiSoundManager} = await import('./sound-manager.mjs');
  let playCalls = 0;
  class FakeAudio {
    constructor(src) { this.src = src; this.volume = 1; this.currentTime = 0; }
    addEventListener() {}
    pause() {}
    async play() { playCalls += 1; }
  }
  const mgr = createUiSoundManager({
    win: {Audio: FakeAudio},
    chromeApi: {runtime: {getURL: (p) => `chrome-extension://id/${p}`}}
  });

  // All non-Exact keys MUST remain completely silent even with userInitiated: true
  for (const key of ['starlightOn', 'starlightOff', 'launch', 'toggleOn', 'toggleOff', 'confirm', 'reset', 'hover', 'tab']) {
    assert.equal(await mgr.play(key, {enabled: true, userInitiated: true}), false, `${key} must be silent`);
  }
  assert.equal(await mgr.play('exactOn', {enabled: true, userInitiated: false}), false);
  assert.equal(await mgr.play('exactOn', {enabled: false, userInitiated: true}), false);
  assert.equal(playCalls, 0);

  // Explicit Exact OFF -> ON plays once and debounces double-fire
  assert.equal(await mgr.play('exactOn', {enabled: true, userInitiated: true}), true);
  assert.equal(await mgr.play('exactOn', {enabled: true, userInitiated: true}), false);
  assert.equal(playCalls, 1);

  mgr.destroy();
});

test('transition-engine.mjs runs Silk Flow, Container Transform, Floating Capsule & rapid cancellation', async () => {
  const {createTransitionEngine} = await import('./transition-engine.mjs');
  let cancelledCount = 0;
  let animateCount = 0;
  const makeFakeEl = (rect) => ({
    hidden: false,
    id: '',
    children: [],
    isConnected: true,
    focused: false,
    classList: { add() {}, remove() {}, contains() { return false; } },
    style: { setProperty(k, v) { this[k] = v; }, removeProperty(k) { delete this[k]; } },
    dataset: {},
    getBoundingClientRect: () => rect,
    querySelectorAll: () => [],
    focus() { this.focused = true; },
    animate() {
      animateCount += 1;
      return {
        cancel() { cancelledCount += 1; },
        finished: new Promise(() => {})
      };
    }
  });

  const appended = [];
  const shellEl = {
    getBoundingClientRect: () => ({left: 0, top: 0, width: 400, height: 600}),
    appendChild(el) { appended.push(el); }
  };
  const scrollerEl = {
    scrollTop: 140,
    getBoundingClientRect: () => ({left: 0, top: 0, width: 400, height: 540})
  };
  const origDoc = globalThis.document;
  globalThis.document = {
    createElement: () => ({
      className: '',
      style: {setProperty(k, v) { this[k] = v; }},
      isConnected: true,
      setAttribute() {},
      appendChild() {},
      remove() {},
      animate() {
        animateCount += 1;
        return {cancel() { cancelledCount += 1; }, finished: new Promise(() => {})};
      }
    })
  };

  try {
    let reduced = false;
    const eng = createTransitionEngine({
      shellEl,
      scrollerEl,
      reducedMotionMq: {get matches() { return reduced; }}
    });
    const views = {
      home: makeFakeEl({left: 0, top: 0, width: 400, height: 600}),
      studio: makeFakeEl({left: 0, top: 0, width: 400, height: 600})
    };
    const trigger = makeFakeEl({left: 14, top: 340, width: 180, height: 62});

    // Forward Container Transform Home -> Studio (real views stay live without cloning ID stripping)
    eng.transitionRoute({fromRoute: 'home', toRoute: 'studio', views, sharedTriggerEl: trigger});
    assert.equal(views.studio.hidden, false);
    assert.ok(appended.length >= 1);
    assert.ok(animateCount >= 2);

    // Rapid interruption Studio -> Home
    eng.transitionRoute({
      fromRoute: 'studio',
      toRoute: 'home',
      views,
      sharedTriggerEl: trigger,
      restoreFocusEl: trigger
    });
    assert.ok(cancelledCount >= 2, 'Active animations must cancel on rapid reverse interruption');
    assert.equal(views.home.hidden, false);
    eng.cancelActive();
    assert.equal(views.studio.hidden, true);
    assert.equal(scrollerEl.scrollTop, 140, 'Home scroll position must be restored');

    // Reduced motion creates zero overlays
    const overlaysBefore = appended.length;
    reduced = true;
    eng.transitionRoute({fromRoute: 'home', toRoute: 'studio', views, sharedTriggerEl: trigger});
    assert.equal(appended.length, overlaysBefore, 'Reduced motion must not mount morph overlay');

    eng.destroy();
  } finally {
    globalThis.document = origDoc;
  }
});
