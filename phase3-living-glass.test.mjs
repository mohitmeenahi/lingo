/**
 * phase3-living-glass.test.mjs — Verification tests for Lingo Phase 3:
 * Living Glass motion tokens, Live Session flex spacing, Semantic SVG icons,
 * Golden Electric Exact Mode, Sound Manager, Transition Engine, and Settings sync.
 * Run: node --test phase3-living-glass.test.mjs
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync, readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

const ROOT = fileURLToPath(new URL('.', import.meta.url));
const read = (rel) => readFileSync(`${ROOT}${rel}`, 'utf8');

test('Living Glass tokens, curves, Live Session spacing, and semantic CSS invariants', () => {
  const obCss = read('obsidian.css');
  const popupCss = read('popup.css');
  const popupHtml = read('popup.html');

  assert.match(obCss, /--ease-out:\s*cubic-bezier\(0\.23,\s*1,\s*0\.32,\s*1\)/);
  assert.match(obCss, /--ease-in-out:\s*cubic-bezier\(0\.77,\s*0,\s*0\.175,\s*1\)/);
  assert.match(obCss, /--ease-drawer:\s*cubic-bezier\(0\.32,\s*0\.72,\s*0,\s*1\)/);
  assert.match(obCss, /--lingo-shared:\s*380ms/);
  assert.match(obCss, /--lingo-electric:\s*480ms/);
  assert.match(obCss, /--ease-spring:\s*cubic-bezier\(/);
  assert.match(obCss, /#ambientCursorField\b|ambient-cursor-field\b/);
  assert.match(popupHtml, /id="ambientCursorField"/);
  assert.match(popupHtml, /data-icon="lingoLogo"/);
  assert.match(popupHtml, /class="exact-glass-sheen"/);

  // Live Session explicit vertical gap & dock scroll clearance
  assert.match(popupCss, /#sesLivePane:not\(\[hidden\]\),\s*#sesSavedPane:not\(\[hidden\]\)\s*\{[^}]*display:\s*flex[^}]*flex-direction:\s*column[^}]*gap:\s*10px/s);
  assert.match(popupCss, /\.popup-scroll\s*\{[^}]*padding:\s*10px 13px 90px;[^}]*scroll-padding-bottom:\s*90px;/s);

  // Golden Electric Exact Mode & Shared Morph classes
  assert.match(popupCss, /\.exact-card\.is-exact-on\b/);
  assert.match(popupCss, /\.exact-badge\.is-exact-burst\b/);
  assert.match(popupCss, /\.shared-morph-proxy\b/);
  assert.match(popupHtml, /id="setUiSoundsSwitch"/);
  // Zero sound controls cluttering Home
  const homeSlice = popupHtml.slice(popupHtml.indexOf('id="viewHome"'), popupHtml.indexOf('id="viewSession"'));
  assert.equal(/uiSounds/i.test(homeSlice), false);
});

test('Structured semantic SVG icon groups & bundled local exact-electric WAV', () => {
  const iconsJs = read('icons.mjs');
  for (const cls of [
    'ic-globe-meridians',
    'ic-lang-a',
    'ic-lang-b',
    'zap-bolt-core',
    'zap-arc-1',
    'zap-ring',
    'ic-eq-1',
    'ic-wave-outer',
    'ic-spark-main',
    'ic-layer-top',
    'ic-folder-sheet',
    'ic-home-frame',
    'ic-bar-1',
    'ic-arrow-down',
    'ic-arrow-up',
    'ic-clock-hand',
    'lingoLogo',
    'ic-key-body',
    'ic-term-prompt',
    'ic-term-caret',
    'ic-trash-lid',
    'ic-shield-body'
  ]) {
    assert.ok(iconsJs.includes(cls), `Missing semantic SVG group ${cls}`);
  }

  const wavPath = `${ROOT}assets/exact-electric.wav`;
  assert.equal(existsSync(wavPath), true, 'assets/exact-electric.wav must exist');
  const buf = readFileSync(wavPath);
  assert.equal(buf.subarray(0, 4).toString('ascii'), 'RIFF');
  assert.equal(buf.subarray(8, 12).toString('ascii'), 'WAVE');
  assert.ok(buf.length > 10000);
});

test('core.mjs normalizes uiSoundsEnabled boolean defaulting true', async () => {
  const {DEFAULT_SETTINGS, normalizeSettings} = await import('./core.mjs');
  assert.equal(DEFAULT_SETTINGS.uiSoundsEnabled, true);
  assert.equal(normalizeSettings({}).uiSoundsEnabled, true);
  assert.equal(normalizeSettings({uiSoundsEnabled: false}).uiSoundsEnabled, false);
  assert.equal(normalizeSettings({uiSoundsEnabled: 'yes'}).uiSoundsEnabled, true);
});

test('sound-manager.mjs enforces userInitiated, enabled toggle, debounce, and clean destroy', async () => {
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

  // Never plays on restore / hover / non-user events
  assert.equal(await mgr.play('exactOn', {enabled: true, userInitiated: false}), false);
  // Never plays when Settings UI Sound Effects is OFF
  assert.equal(await mgr.play('exactOn', {enabled: false, userInitiated: true}), false);
  assert.equal(playCalls, 0);

  // Explicit OFF->ON user gesture plays once and debounces accidental simultaneous double-fire
  assert.equal(await mgr.play('exactOn', {enabled: true, userInitiated: true}), true);
  assert.equal(await mgr.play('exactOn', {enabled: true, userInitiated: true}), false);
  assert.equal(playCalls, 1);

  mgr.destroy();
});

test('transition-engine.mjs cancels rapid overlapping route swaps cleanly and supports reduced motion', async () => {
  const {createTransitionEngine} = await import('./transition-engine.mjs');
  let cancelledCount = 0;
  let animateCount = 0;
  const makeFakeEl = (rect) => ({
    hidden: false,
    children: [],
    isConnected: true,
    focused: false,
    getBoundingClientRect: () => rect,
    focus() { this.focused = true; },
    animate() {
      animateCount += 1;
      const anim = {
        cancel() { cancelledCount += 1; },
        finished: new Promise(() => {})
      };
      return anim;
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

    // Forward shared transition Home -> Studio
    eng.transitionRoute({fromRoute: 'home', toRoute: 'studio', views, sharedTriggerEl: trigger});
    assert.equal(views.home.hidden, true);
    assert.equal(views.studio.hidden, false);
    assert.equal(appended.length, 1);
    const firstAnimCount = animateCount;
    assert.ok(firstAnimCount >= 2);

    // Rapid interruption Studio -> Home before forward completes
    eng.transitionRoute({
      fromRoute: 'studio',
      toRoute: 'home',
      views,
      sharedTriggerEl: trigger,
      restoreFocusEl: trigger
    });
    assert.ok(cancelledCount >= 2, 'Active animations must cancel on rapid reverse interruption');
    assert.equal(views.home.hidden, false);
    assert.equal(views.studio.hidden, true);
    assert.equal(scrollerEl.scrollTop, 140, 'Home scroll position must be restored');

    // Reduced motion creates zero morph proxies
    const proxiesBefore = appended.length;
    reduced = true;
    eng.transitionRoute({fromRoute: 'home', toRoute: 'studio', views, sharedTriggerEl: trigger});
    assert.equal(appended.length, proxiesBefore, 'Reduced motion must not mount morph overlay');

    eng.destroy();
  } finally {
    globalThis.document = origDoc;
  }
});

test('Living Glass 4.2: exact-mode-ignition.mp3 asset, PhotonFlash symmetry & Sonic Intelligence S01-S16', async () => {
  const {createHash} = await import('node:crypto');
  const mp3Path = `${ROOT}assets/exact-mode-ignition.mp3`;
  assert.equal(existsSync(mp3Path), true, 'assets/exact-mode-ignition.mp3 must exist');
  const mp3Buf = readFileSync(mp3Path);
  assert.equal(mp3Buf.length, 24813);
  const digest = createHash('sha256').update(mp3Buf).digest('hex');
  assert.equal(digest, 'e05ed6f91ccb5ae92d091b9abc7fce6f0d35d683061162de95bb3434c44dc060');

  const {createPhotonFlash} = await import('./photon-flash.mjs');
  const mounted = [];
  const origDoc = globalThis.document;
  globalThis.document = {
    createElement: () => ({
      className: '',
      style: {setProperty(k, v) { this[k] = v; }},
      isConnected: true,
      setAttribute() {},
      remove() {},
      animate(frames) {
        this._frames = frames;
        return {cancel() {}, finished: Promise.resolve()};
      }
    })
  };
  try {
    const shell = {appendChild(el) { mounted.push(el); }};
    const pf = createPhotonFlash({
      shellEl: shell,
      getToken: () => 1,
      prefersReduced: () => false
    });
    const fwd = pf.spawnOpticalBeam({direction: 1, intensity: 'major'});
    const rev = pf.spawnOpticalBeam({direction: -1, intensity: 'major'});
    assert.ok(fwd._frames[0].transform.includes('-88%'));
    assert.ok(rev._frames[0].transform.includes('118%'));
    assert.equal(mounted.length, 2);
  } finally {
    globalThis.document = origDoc;
  }

  const {createUiSoundManager} = await import('./sound-manager.mjs');
  let oscCount = 0;
  class FakeAudioCtx {
    constructor() { this.state = 'running'; this.currentTime = 0; this.destination = {}; }
    createGain() {
      return {
        gain: {value: 1, setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {}},
        connect() {}
      };
    }
    createOscillator() {
      oscCount += 1;
      return {type: 'sine', frequency: {setValueAtTime() {}, exponentialRampToValueAtTime() {}}, connect() {}, start() {}, stop() {}};
    }
    async resume() {}
    async close() {}
  }
  const mgr = createUiSoundManager({win: {AudioContext: FakeAudioCtx}, chromeApi: {runtime: {getURL: (p) => p}}});
  // Never plays on disabled / non-user triggers
  assert.equal(await mgr.play('starlightOn', {enabled: true, userInitiated: false}), false);
  assert.equal(await mgr.play('launch', {enabled: false, userInitiated: true}), false);
  assert.equal(oscCount, 0);
  // Real user trigger plays S02 Starlight Sparkle cleanly
  assert.equal(await mgr.play('starlightOn', {enabled: true, userInitiated: true}), true);
  assert.ok(oscCount >= 3);
  mgr.destroy();
});
