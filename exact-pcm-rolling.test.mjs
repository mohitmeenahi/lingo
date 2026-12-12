// Node tests for the low-latency tabCapture PCM rolling exact fallback:
// CloneExactRecorder reused with main-media anchors + pcm error codes,
// and the exact-failover ladder/label/reason entries for 'pcm-rolling'.
// Run: node --test exact-pcm-rolling.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {CloneExactRecorder} from './exact-clone.js';

const require = createRequire(import.meta.url);
const {
  LADDER, PRIORITY, GRACE_MS, SOURCE_LABELS, plainReason, isTransient
} = require('./exact-failover.js');

const PCM_OPTIONS = {
  idPrefix: 'pcm',
  silentError: 'exact_pcm_silent',
  transcribeFailedError: 'exact_pcm_transcribe_failed',
  disposedError: 'exact_pcm_disposed'
};

// 16 kHz mono Int16 PCM in 100ms chunks, like pcm-worklet output.
function pcmChunk(amplitude = 0.2) {
  const samples = new Int16Array(1600);
  for (let i = 0; i < samples.length; i += 1) {
    samples[i] = Math.round(Math.sin(i / 8) * amplitude * 32767);
  }
  return new Uint8Array(samples.buffer);
}

// Feed `seconds` of PCM starting at capture time `captureStart`;
// returns the next capture time.
function feed(recorder, captureStart, seconds, amplitude = 0.2) {
  let capture = captureStart;
  for (let fed = 0; fed < seconds - 1e-9; fed += 0.1) {
    recorder.feed(pcmChunk(amplitude), capture);
    capture += 0.1;
  }
  return capture;
}

function makeRecorder(calls, options = {}) {
  return new CloneExactRecorder({
    slicePlan: [2],
    overlapSeconds: 0,
    ...PCM_OPTIONS,
    ...options,
    transcribe: async (chunk) => {
      calls.push(chunk);
      return 1;
    }
  });
}

test('pcm-rolling is the last ladder rung with label, grace and reasons', () => {
  assert.equal(LADDER[LADDER.length - 1], 'pcm-rolling');
  assert.ok(PRIORITY['clone-fallback'] < PRIORITY['pcm-rolling']);
  assert.equal(GRACE_MS['pcm-rolling'], 0); // post-race, never races
  assert.match(SOURCE_LABELS['pcm-rolling'], /low-latency/);
  for (const code of [
    'pcm_not_present', 'exact_pcm_silent', 'exact_pcm_transcribe_failed',
    'exact_pcm_disposed', 'exact_pcm_failed'
  ]) {
    assert.match(plainReason(code), /\.$/, code);
    assert.equal(isTransient(code), false, code);
  }
});

test('main-media anchors slice captured PCM on media time', async () => {
  const calls = [];
  const recorder = makeRecorder(calls);
  // Speculative: fed before activate(), anchored at the playhead.
  recorder.setAnchor({captureTime: 0, mediaTime: 100, rate: 1});
  const capture = feed(recorder, 0, 8.5);
  assert.equal(calls.length, 0); // nothing transcribed pre-activation
  const done = recorder.activate();
  recorder.setAnchor({
    captureTime: capture, mediaTime: 108.5, rate: 1, ended: true
  });
  const result = await done;
  assert.equal(result.ok, true);
  assert.deepEqual(
    calls.map((c) => [c.coreStartSec, c.coreEndSec]),
    [[100, 102], [102, 104], [104, 106], [106, 108]]);
  assert.ok(calls.every((c) => c.idPrefix === 'pcm'));
  assert.ok(calls.every((c) => c.filename.startsWith('pcm-')));
  assert.equal(result.cues, 4);
});

test('paused feed is dropped; seek-back while paused re-anchors', async () => {
  const calls = [];
  const recorder = makeRecorder(calls);
  recorder.setAnchor({captureTime: 0, mediaTime: 100, rate: 1});
  let capture = feed(recorder, 0, 3); // media 100-103, < slice+floor
  recorder.setAnchor({captureTime: capture, mediaTime: 103, paused: true});
  capture = feed(recorder, capture, 2); // paused silence: dropped
  // Seek back while paused, then play: new audio must map at 50, not
  // behind the old 103 cursor.
  recorder.setAnchor({captureTime: capture, mediaTime: 50, paused: true});
  recorder.setAnchor({captureTime: capture, mediaTime: 50, rate: 1});
  capture = feed(recorder, capture, 4.5);
  const done = recorder.activate();
  recorder.setAnchor({captureTime: capture, mediaTime: 54.5, ended: true});
  const result = await done;
  assert.equal(result.ok, true);
  // The already-cut 100-102 slice is valid coverage at the old
  // position and is kept; new audio maps at the seek landing spot.
  assert.deepEqual(
    calls.map((c) => [c.coreStartSec, c.coreEndSec]),
    [[100, 102], [50, 52], [52, 54]]);
});

test('silent capture fails as exact_pcm_silent, clone default unchanged', async () => {
  const calls = [];
  const recorder = makeRecorder(calls);
  recorder.setAnchor({captureTime: 0, mediaTime: 0, rate: 1});
  feed(recorder, 0, 3, 0); // muted main video / DRM silence
  const result = await recorder.activate();
  assert.equal(result.ok, false);
  assert.equal(result.error, 'exact_pcm_silent');
  assert.equal(calls.length, 0); // silence never uploaded

  const cloneCalls = [];
  const clone = new CloneExactRecorder({
    slicePlan: [2], overlapSeconds: 0,
    transcribe: async (chunk) => { cloneCalls.push(chunk); return 1; }
  });
  clone.setAnchor({captureTime: 0, mediaTime: 0, rate: 1});
  feed(clone, 0, 3, 0);
  const cloneResult = await clone.activate();
  assert.equal(cloneResult.error, 'exact_clone_silent');
});

test('ended anchor flushes the buffered tail as a final slice', async () => {
  const calls = [];
  // Long slice plan: nothing cuts during playback, so the ended
  // anchor's finish() must flush the whole buffered tail.
  const recorder = makeRecorder(calls, {slicePlan: [60]});
  recorder.setAnchor({captureTime: 0, mediaTime: 10, rate: 1});
  const capture = feed(recorder, 0, 20);
  const done = recorder.activate();
  recorder.setAnchor({captureTime: capture, mediaTime: 30, ended: true});
  const result = await done;
  assert.equal(result.ok, true);
  assert.ok(Math.abs(result.coverageEnd - 30) < 0.01);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].coreStartSec, 10);
  assert.ok(Math.abs(calls[0].coreEndSec - 30) < 0.01);
});

test('non-1x playback anchors carry timeScale for cue timing', async () => {
  const calls = [];
  const recorder = makeRecorder(calls);
  recorder.setAnchor({captureTime: 0, mediaTime: 100, rate: 2});
  // 2.5s of capture at 2x = 5 media seconds: two 2s core slices.
  const capture = feed(recorder, 0, 2.5);
  const done = recorder.activate();
  recorder.setAnchor({captureTime: capture, mediaTime: 105, rate: 2, ended: true});
  const result = await done;
  assert.equal(result.ok, true);
  assert.deepEqual(
    calls.map((c) => [c.coreStartSec, c.coreEndSec]),
    [[100, 102], [102, 104]]);
  assert.ok(calls.every((c) => c.timeScale === 2));
});
