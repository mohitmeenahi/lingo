// Node tests for the parallel exact-race arbitration + attempt log.
// Run: node --test exact-race.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';

const require = createRequire(import.meta.url);
const {
  LADDER, PRIORITY, GRACE_MS, SOURCE_LABELS, RaceArbiter, AttemptLog,
  plainReason, isTransient
} = require('./exact-failover.js');

// Deterministic clock + timers for the arbiter's grace windows.
function harness() {
  let now = 0;
  let seq = 0;
  const timers = new Map();
  const events = [];
  const arbiter = new RaceArbiter({
    now: () => now,
    setTimeout: (fn, ms) => {
      const id = ++seq;
      timers.set(id, {fn, at: now + ms});
      return id;
    },
    clearTimeout: (id) => timers.delete(id),
    onWinner: (id) => events.push(`winner:${id}`),
    onCancel: (id) => events.push(`cancel:${id}`)
  });
  const advance = (ms) => {
    now += ms;
    for (const [id, timer] of [...timers]) {
      if (timer.at <= now) { timers.delete(id); timer.fn(); }
    }
  };
  const add = (id, source) => {
    arbiter.add(id, {priority: PRIORITY[source] * 10, graceMs: GRACE_MS[source]});
    arbiter.activate(id);
  };
  return {arbiter, events, advance, add};
}

test('ladder priority: 20 rungs, subtitles before audio, pcm rolling last (no removed clone rung)', () => {
  assert.deepEqual(LADDER, [
    'cache', 'youtube-timedtext', 'youtube-audio', 'subtitle-track', 'cue-track',
    'hls-subtitle-rendition', 'dash-text-rendition', 'provider',
    'embed-extractor', 'external-subtitles', 'hls-audio-rendition',
    'dash-audio-rendition', 'audio-file', 'direct-audio-track',
    'segment-template', 'hls-muxed-audio', 'dash-muxed-audio', 'native-ytdlp', 'mse-capture',
    'pcm-rolling'
  ]);
  assert.equal(LADDER.length, 20);
  assert.equal(LADDER.includes('clone-' + 'fallback'), false);
  assert.equal(LADDER[LADDER.length - 1], 'pcm-rolling');
  assert.ok(GRACE_MS['youtube-timedtext'] > GRACE_MS['hls-audio-rendition']);
  // Every rung has a dashboard label + grace entry; subtitle rungs earn
  // a longer grace than audio rungs.
  for (const source of LADDER) {
    assert.ok(SOURCE_LABELS[source], `label for ${source}`);
    assert.ok(source in GRACE_MS, `grace for ${source}`);
    assert.equal(PRIORITY[source], LADDER.indexOf(source));
  }
  assert.ok(GRACE_MS['hls-subtitle-rendition'] > GRACE_MS['hls-audio-rendition']);
  assert.ok(PRIORITY['provider'] < PRIORITY['hls-audio-rendition']);
  assert.ok(PRIORITY['segment-template'] < PRIORITY['hls-muxed-audio']);
  assert.ok(PRIORITY['hls-muxed-audio'] < PRIORITY['dash-muxed-audio']);
  assert.ok(PRIORITY['dash-muxed-audio'] < PRIORITY['native-ytdlp']);
  assert.equal(GRACE_MS['hls-muxed-audio'], 0);
  assert.equal(GRACE_MS['dash-muxed-audio'], 0);
  assert.ok(PRIORITY['native-ytdlp'] < PRIORITY['mse-capture']);
  assert.ok(PRIORITY['mse-capture'] < PRIORITY['pcm-rolling']);
});

test('new rung reason codes: plain language + transient classification', () => {
  for (const code of [
    'no_cue_track', 'cue_track_partial', 'no_hls_subtitle_rendition',
    'hls_subtitle_empty', 'no_provider_ref', 'provider_no_candidates',
    'brightcove_policy_key_missing', 'no_segment_observations',
    'no_segment_template', 'video_segment_template', 'mse_no_segments',
    'mse_no_chunk', 'no_muxed_variant', 'muxed_unknown_container',
    'muxed_fmp4_no_init', 'muxed_fmp4_no_audio', 'muxed_fmp4_encrypted',
    'muxed_fmp4_unsupported', 'hls_muxed_needs_transmux',
    'mse_muxed_or_encrypted', 'native_not_configured',
    'native_host_missing', 'native_unavailable', 'native_no_audio',
    'native_failed', 'fragmented_mp4_no_audio', 'fragmented_mp4_encrypted',
    'fragmented_mp4_unsupported', 'exact_chunk_split_failed',
    'pcm_not_present', 'exact_pcm_silent',
    'exact_pcm_transcribe_failed', 'exact_pcm_failed',
    'no_embed_url', 'embed_no_candidates', 'no_external_imdb_id',
    'external_subtitles_empty', 'external_subtitles_mismatch'
  ]) {
    assert.match(plainReason(code), /\.$/, code);
    assert.equal(isTransient(code), false, code);
  }
  // Provider network/timeout failures retry; segment HTTP 5xx retries.
  assert.equal(isTransient('jw_network_failed'), true);
  assert.equal(isTransient('vimeo_fetch_timeout'), true);
  assert.equal(isTransient('segment_http', 503), true);
  assert.equal(isTransient('segment_http', 404), false);
});

test('highest-priority ready rung wins immediately, cancels rest', async () => {
  const {arbiter, events, add} = harness();
  add('yt', 'youtube-timedtext');
  add('hls', 'hls-audio-rendition');
  add('direct', 'direct-audio-track');
  assert.equal(await arbiter.requestWin('yt'), true);
  assert.equal(arbiter.winnerId, 'yt');
  assert.deepEqual(events, ['winner:yt', 'cancel:hls', 'cancel:direct']);
  assert.equal(await arbiter.requestWin('hls'), false);
});

test('lower ready waits out subtitle grace, then wins and cancels', async () => {
  const {arbiter, events, advance, add} = harness();
  add('yt', 'youtube-timedtext');
  add('direct', 'direct-audio-track');
  const directWin = arbiter.requestWin('direct');
  advance(GRACE_MS['youtube-timedtext'] - 1);
  assert.equal(arbiter.winnerId, null);
  advance(1);
  assert.equal(await directWin, true);
  assert.deepEqual(events, ['winner:direct', 'cancel:yt']);
});

test('higher rung ready during grace beats held lower rung', async () => {
  const {arbiter, events, advance, add} = harness();
  add('yt', 'youtube-timedtext');
  add('hls', 'hls-audio-rendition');
  const hlsWin = arbiter.requestWin('hls');
  advance(1000);
  assert.equal(await arbiter.requestWin('yt'), true);
  assert.equal(await hlsWin, false);
  assert.deepEqual(events, ['winner:yt', 'cancel:hls']);
});

test('higher rung failing releases held lower rung immediately', async () => {
  const {arbiter, events, add} = harness();
  add('yt', 'youtube-timedtext');
  add('sub', 'subtitle-track');
  add('direct', 'direct-audio-track');
  const directWin = arbiter.requestWin('direct');
  arbiter.fail('yt');
  assert.equal(arbiter.winnerId, null); // subtitle grace still owed
  arbiter.fail('sub');
  assert.equal(await directWin, true);
  assert.deepEqual(events, ['winner:direct']);
});

test('queued replacement candidate holds grace until it resolves', async () => {
  const {arbiter, advance, add} = harness();
  add('hls:0', 'hls-audio-rendition');
  arbiter.add('hls:1', {
    priority: PRIORITY['hls-audio-rendition'] * 10 + 1,
    graceMs: GRACE_MS['hls-audio-rendition']
  }); // queued, not activated
  add('direct', 'direct-audio-track');
  const directWin = arbiter.requestWin('direct');
  arbiter.fail('hls:0');
  arbiter.activate('hls:1'); // scheduler starts replacement
  advance(GRACE_MS['hls-audio-rendition'] - 1);
  assert.equal(arbiter.winnerId, null);
  arbiter.fail('hls:1');
  assert.equal(await directWin, true);
});

test('withdraw (transient retry) re-blocks held lower rung', async () => {
  const {arbiter, advance, add} = harness();
  add('hls', 'hls-audio-rendition');
  add('direct', 'direct-audio-track');
  const hlsWin = arbiter.requestWin('hls'); // held by nothing above: wins
  assert.equal(await hlsWin, true);
  // Separate race for withdraw semantics:
  const h2 = harness();
  h2.add('yt', 'youtube-timedtext');
  h2.add('hls', 'hls-audio-rendition');
  h2.add('direct', 'direct-audio-track');
  const held = h2.arbiter.requestWin('hls');
  h2.arbiter.withdraw('hls'); // transient failure, retrying
  assert.equal(await held, false);
  const directWin = h2.arbiter.requestWin('direct');
  h2.advance(GRACE_MS['youtube-timedtext']);
  assert.equal(await directWin, true);
  assert.deepEqual(h2.events, ['winner:direct', 'cancel:yt', 'cancel:hls']);
  void advance;
});

test('cancelAll resolves held requests as lost, no winner', async () => {
  const {arbiter, add} = harness();
  add('yt', 'youtube-timedtext');
  add('direct', 'direct-audio-track');
  const directWin = arbiter.requestWin('direct');
  arbiter.cancelAll();
  assert.equal(await directWin, false);
  assert.equal(arbiter.winnerId, null);
  assert.deepEqual(arbiter.snapshot().running, []);
});

test('attempt log carries priority + cancelled race-loser rows', () => {
  const log = new AttemptLog({now: () => 1000});
  const yt = log.begin({source: 'youtube-timedtext', priority: 10});
  const direct = log.begin({source: 'direct-audio-track', priority: 50});
  log.finish(yt, 'succeeded');
  log.finish(direct, 'cancelled', {reason: 'race_lost'});
  const [a, b] = log.toJSON();
  assert.equal(a.priority, 10);
  assert.equal(b.status, 'cancelled');
  assert.match(plainReason('race_lost'), /won the parallel race/);
  assert.equal(isTransient('race_lost'), false);
});

test('attempt log sanitizes URLs and signed tokens inside diag metadata', () => {
  const log = new AttemptLog({now: () => 2000});
  const secretPathToken = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const entry = log.begin({
    source: 'hls-muxed-audio',
    diag: {
      url: `https://user:pass@cdn.example.com/${secretPathToken}/seg1.ts?token=SECRET123&exp=999`,
      container: 'ts',
      codecs: 'avc1.64001f,mp4a.40.2'
    }
  });
  log.update(entry, {
    diag: {stage: 'preflight_ok', packetSize: 188},
    httpStatus: 200
  });
  const [saved] = log.toJSON();
  assert.equal(saved.diag.url, 'https://cdn.example.com/<tok>/seg1.ts');
  assert.ok(!JSON.stringify(saved).includes('SECRET123'));
  assert.ok(!JSON.stringify(saved).includes('user:pass'));
  assert.equal(saved.diag.stage, 'preflight_ok');
  assert.equal(saved.diag.packetSize, 188);
  assert.equal(saved.httpStatus, 200);
});

test('hls-muxed-audio and dash-muxed-audio unblock cleanly when pure audio rungs fail or lose grace', async () => {
  const {arbiter, events, advance, add} = harness();
  add('hls-audio', 'hls-audio-rendition');
  add('dash-audio', 'dash-audio-rendition');
  add('hls-muxed', 'hls-muxed-audio');
  add('dash-muxed', 'dash-muxed-audio');

  const hlsMuxedWin = arbiter.requestWin('hls-muxed');
  const dashMuxedWin = arbiter.requestWin('dash-muxed');
  assert.equal(arbiter.winnerId, null);

  // Pure rungs fail -> hls-muxed-audio wins immediately over dash-muxed-audio.
  arbiter.fail('hls-audio');
  arbiter.fail('dash-audio');
  assert.equal(await hlsMuxedWin, true);
  assert.equal(await dashMuxedWin, false);
  assert.deepEqual(events, ['winner:hls-muxed', 'cancel:dash-muxed']);

  // Also test dash-muxed-audio winning once pure dash-audio-rendition fails or grace expires.
  const h2 = harness();
  h2.add('dash-audio', 'dash-audio-rendition');
  h2.add('dash-muxed', 'dash-muxed-audio');
  const win2 = h2.arbiter.requestWin('dash-muxed');
  h2.advance(GRACE_MS['dash-audio-rendition'] - 1);
  assert.equal(h2.arbiter.winnerId, null);
  h2.advance(1);
  assert.equal(await win2, true);
  assert.deepEqual(h2.events, ['winner:dash-muxed', 'cancel:dash-audio']);
});
