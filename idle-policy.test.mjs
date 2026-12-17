// Idle-injection policy: player probes and MSE hooks must not be registered
// for every page. They are injected into the active tab when a session starts.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const background = readFileSync(new URL('./background.js', import.meta.url), 'utf8');
const capture = readFileSync(new URL('./mse-capture.js', import.meta.url), 'utf8');
const content = readFileSync(new URL('./content.js', import.meta.url), 'utf8');

test('service worker does not persist page probes on every site', () => {
  assert.equal(/\bregisterContentScripts\b/.test(background), false);
  assert.equal(background.includes('persistAcrossSessions'), false);
  assert.match(background, /unregisterContentScripts/);
  assert.match(background, /RETIRED_EARLY_SCRIPT_IDS/);
});

test('session start still injects the probe into the active tab only', () => {
  const start = background.indexOf('async function injectPlayerProbe');
  const end = background.indexOf('async function disconnectPlayerProbe');
  assert.ok(start > 0 && end > start);
  const body = background.slice(start, end);
  assert.match(body, /page-player-probe\.js/);
  assert.match(body, /mse-capture\.js/);
  assert.match(body, /player-probe-bridge\.js/);
  assert.doesNotMatch(body, /registerContentScripts/);
});

test('MSE capture rejects known video buffers before inspecting bytes', () => {
  const start = capture.indexOf('function capture(sb, data)');
  const view = capture.indexOf('let view;', start);
  assert.ok(start > 0 && view > start);
  const prelude = capture.slice(start, view);
  assert.match(prelude, /known\?\.kind === 'video'/);
  assert.match(prelude, /dormantInit/);
});

test('caption clock does not poll at 80ms beside requestVideoFrameCallback', () => {
  assert.doesNotMatch(content, /setInterval\(exactTick,\s*80\)/);
  assert.match(content, /function videoFrameClockActive/);
  assert.match(content, /if \(videoFrameClockActive\(live\)\) return;/);
});
