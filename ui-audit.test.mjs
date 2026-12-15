// Static & behavioral UI/design/animation audit tests for Skeuomorphic UI,
// English-only, generic Output/Original labels, compositor-only animations & green sync pill.
// Run: node --test ui-audit.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';

const ROOT = fileURLToPath(new URL('.', import.meta.url));
const read = (rel) => readFileSync(`${ROOT}${rel}`, 'utf8');

function extractKeyframesBlocks(css) {
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const blocks = [];
  const re = /@keyframes\s+([\w-]+)\s*\{/g;
  let match;
  while ((match = re.exec(clean)) !== null) {
    let depth = 1;
    let i = match.index + match[0].length;
    while (i < clean.length && depth > 0) {
      if (clean[i] === '{') depth += 1;
      else if (clean[i] === '}') depth -= 1;
      i += 1;
    }
    blocks.push({name: match[1], body: clean.slice(match.index, i)});
  }
  return blocks;
}

test('popup, options, and session UI contain English-only copy and zero legacy non-English tables', () => {
  const nonEnglish = /[\u0600-\u06FF\u4E00-\u9FFF]/;
  for (const file of ['popup.html', 'options.html', 'session.html', 'popup.js', 'options.js', 'session.js']) {
    const src = read(file);
    assert.equal(nonEnglish.test(src), false, `Non-English UI text found in ${file}`);
  }
  const optionsHtml = read('options.html');
  assert.equal(/id=["']localeToggle["']/.test(optionsHtml), false, '#localeToggle must be removed');
});

test('UI uses generic Output/Original labels, Output-only default, inline SVGs, horizontal swipe presets, and data-bevel chrome', async () => {
  const core = await import('./core.mjs');
  assert.equal(core.DEFAULT_OUTPUT_MIX.sourceSubtitlesEnabled, false);
  assert.equal(core.DEFAULT_OUTPUT_MIX.translatedSubtitlesEnabled, true);

  const popupHtml = read('popup.html');
  const popupCss = read('popup.css');
  const optionsHtml = read('options.html');
  const sessionHtml = read('session.html');
  const optionsJs = read('options.js');
  const popupJs = read('popup.js');

  // Generic Output/Original labels, no Output-only/Original+Output toggle pill, no Expand links
  assert.doesNotMatch(popupHtml, /id="langSegmented"/);
  assert.doesNotMatch(popupHtml, /id="openFullOptions"/);
  assert.doesNotMatch(popupHtml, /id="openSessionTab"/);
  assert.match(popupJs, /'Original captions'/);
  assert.match(popupJs, /'Output captions'/);
  assert.equal(/Source subtitles|Translated subtitles/i.test(optionsHtml), false);
  assert.equal(/Source subtitles|Translated subtitles/i.test(optionsJs), false);

  // Caption style + position live inline, horizontal right-swipe presets with real video clips, Exact info popup
  assert.doesNotMatch(popupHtml, /id="customizeView"/);
  assert.doesNotMatch(popupHtml, /id="customizeButton"/);
  assert.match(popupHtml, /id="sessionView"/);
  assert.match(popupHtml, /id="exactInfoBtn"/);
  assert.match(popupHtml, /id="exactInfoPop"/);
  assert.match(popupHtml, /id="inOriginalVol"/);
  assert.match(popupHtml, /id="sChunkGrid"/);
  assert.match(popupCss, /\.presets\s*\{[^}]*display:\s*flex[^}]*overflow-x:\s*auto/s);
  assert.match(popupCss, /\.primary-button\.stopping:hover:not\(:disabled\)/);
  assert.match(popupJs, /Hello, my name is Mohit/);
  assert.match(popupJs, /Hello, my name is Devesh/);
  assert.match(popupJs, /PRESET_VIDEO_CLIPS/);
  assert.match(popupJs, /delayEl\.disabled\s*=\s*on/);

  // Zero removed sync UI elements
  assert.equal(new RegExp('id=["\']' + 'perfection' + 'Button["\']').test(popupHtml), false);
  assert.equal(new RegExp('id=["\']' + 'mode' + 'Segmented["\']').test(popupHtml), false);
  assert.equal(/id=["']bufferChips["']/.test(popupHtml), false);
  assert.equal(/id=["'](?:sync|syncBufferSeconds|bufferChips|syncCaptionEngine|syncAutoCheck)["']/.test(optionsHtml), false);

  // Inline SVGs instead of raw action emojis, and data-bevel on physical panels
  const rawActionEmojis = /[▶■⚡↺]/;
  for (const [name, html] of [['popup.html', popupHtml], ['options.html', optionsHtml], ['session.html', sessionHtml]]) {
    assert.equal(rawActionEmojis.test(html), false, `Raw action emoji found in ${name}`);
    assert.match(html, /<svg\b/, `Expected inline SVG icon(s) in ${name}`);
    assert.match(html, /data-bevel/, `Expected data-bevel attribute in ${name}`);
  }
});

test('CSS audit: zero transition:all, zero layout/paint keyframes, zero !important bloat, .sk-switch & reduced-motion/forced-colors rules', () => {
  const files = ['skeuomorphic.css', 'popup.css', 'options.css', 'session.css'];
  const skCss = read('skeuomorphic.css');

  assert.match(skCss, /\.sk-switch\b/, '.sk-switch toggle style must exist in skeuomorphic.css');
  assert.match(skCss, /@media\s*\(\s*prefers-reduced-motion\s*:\s*reduce\s*\)/);
  assert.match(skCss, /@media\s*\(\s*forced-colors\s*:\s*active\s*\)/);

  const forbiddenKeyframeProps = /\b(?:width|height|left|top|box-shadow|background-position)\s*:/i;
  for (const file of files) {
    const css = read(file);
    const noComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
    assert.equal(/transition(?:-property)?\s*:[^;}]*\ball\b/i.test(noComments), false, `transition: all found in ${file}`);
    assert.equal(/background-attachment\s*:\s*fixed/i.test(noComments), false, `background-attachment: fixed found in ${file}`);

    for (const kf of extractKeyframesBlocks(css)) {
      assert.equal(
        forbiddenKeyframeProps.test(kf.body),
        false,
        `@keyframes ${kf.name} in ${file} animates forbidden non-composited property`
      );
    }
  }

  for (const file of ['popup.css', 'options.css']) {
    const noComments = read(file).replace(/\/\*[\s\S]*?\*\//g, '');
    assert.equal(/!important\b/i.test(noComments), false, `!important bloat found in ${file}`);
  }

  // options.css grid shrink/overflow safeguards
  const optionsCss = read('options.css').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.match(optionsCss, /\.settings-stack\s*\{[^}]*\bmin-width\s*:\s*0\b/);
  assert.match(optionsCss, /\.channel-grid\s*\{[^}]*minmax\(0,\s*1fr\)/);
  assert.match(optionsCss, /\.range-grid\s*,\s*\.field-grid\s*\{[^}]*minmax\(0,\s*1fr\)/);
});

test('content.js pill visibility is independent of caption lines, viewport-clamped, and uses Lingo identifiers', () => {
  const contentJs = read('content.js');
  assert.match(contentJs, /lingo-subtitle-host/);
  assert.match(contentJs, /LingoCaptionTrack/);
  assert.match(contentJs, /lingo-overlay/);
  assert.match(contentJs, /lingo-toast/);

  // Fixed full-viewport host never uses inset:auto or setHostPosition; .box moves via setBoxPosition
  const hostCssMatch = contentJs.match(/host\.style\.cssText\s*=\s*['"`]([^'"`]+)['"`]/);
  assert.ok(hostCssMatch, 'host.style.cssText assignment must exist in content.js');
  assert.equal(/inset\s*:\s*auto/i.test(hostCssMatch[1]), false, 'host.style.cssText must not contain inset:auto');
  assert.equal(/\bsetHostPosition\b/.test(contentJs), false, 'setHostPosition must not exist in content.js');
  assert.match(contentJs, /function\s+setBoxPosition\s*\(/);

  // updateHostVisibility() must keep host visible when exactPillState.visible is true
  const visMatch = contentJs.match(/function\s+updateHostVisibility\s*\([^)]*\)\s*\{[\s\S]*?\n\s*\}/);
  assert.ok(visMatch, 'updateHostVisibility function must exist in content.js');
  assert.match(visMatch[0], /exactPillState\.visible/, 'updateHostVisibility must check exactPillState.visible');

  // placeExactPill() must clamp inside innerWidth / innerHeight
  const placeMatch = contentJs.match(/function\s+placeExactPill\s*\([^)]*\)\s*\{[\s\S]*?\n\s*\}/);
  assert.ok(placeMatch, 'placeExactPill function must exist in content.js');
  assert.match(placeMatch[0], /innerWidth/);
  assert.match(placeMatch[0], /innerHeight/);

  // Subtle green skeuomorphic LED pill styling
  assert.match(contentJs, /\.exact-pill\[data-tone="exact"\]/);
  assert.match(contentJs, /#30d158|48,\s*209,\s*88/);
});

test('ExactEngine.pillState supports synced-live, exact, and cached tones cleanly', () => {
  const require = createRequire(import.meta.url);
  const {pillState} = require('./exact-engine.js');

  const syncedLive = pillState({phase: 'synced-live', autoSyncActive: true, delayMs: -750});
  assert.equal(syncedLive.visible, true);
  assert.equal(syncedLive.tone, 'exact');
  assert.ok(syncedLive.text.length > 0);

  const exact = pillState({phase: 'exact', lead: 130, complete: false});
  assert.equal(exact.visible, true);
  assert.equal(exact.tone, 'exact');

  const cached = pillState({phase: 'cached', lead: 0, complete: true});
  assert.equal(cached.visible, true);
  assert.equal(cached.tone, 'exact');
});

test('session.js has no ReferenceError config.targetLanguage pattern', () => {
  const sessionJs = read('session.js');
  assert.equal(/\bconfig\.targetLanguage\b/.test(sessionJs), false);
});
