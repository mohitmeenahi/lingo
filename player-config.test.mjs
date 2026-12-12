// Node tests for player-config.mjs trust-boundary validation,
// focused on cloned manifest bodies (normalizeManifests) and their
// path through normalizePlayerPayload / PlayerConfigStore.
// Run: node --test player-config.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PLAYER_CONFIG_LIMITS, normalizeManifests, normalizePlayerPayload,
  PlayerConfigStore
} from './player-config.mjs';

const HLS = '#EXTM3U\n#EXT-X-VERSION:3\n#EXTINF:6.0,\nseg0.ts\n#EXT-X-ENDLIST\n';
const MPD = '<?xml version="1.0"?>\n<MPD xmlns="urn:mpeg:dash:schema:mpd:2011"'
  + ' type="static"><Period/></MPD>\n';
const payload = (extra = {}) => ({
  __lingo: 'player-config', version: 1,
  pageUrl: 'https://site.example/watch', entries: [], ...extra
});

test('valid hls/dash bodies pass verbatim, exact {url,kind,body} shape', () => {
  const out = normalizeManifests([
    {url: 'https://cdn.example.com/a/master.m3u8?tok=1', kind: 'hls', body: HLS},
    {url: '/b/manifest.mpd', kind: 'dash', body: MPD, extra: 'dropped'}
  ], 'https://site.example/watch');
  assert.deepEqual(out, [
    {url: 'https://cdn.example.com/a/master.m3u8?tok=1', kind: 'hls', body: HLS},
    {url: 'https://site.example/b/manifest.mpd', kind: 'dash', body: MPD}
  ]);
});

test('BOM-prefixed playlist passes; body is not stripped', () => {
  const body = `\uFEFF${HLS}`;
  const [row] = normalizeManifests(
    [{url: 'https://cdn.example.com/x.m3u8', kind: 'hls', body}]);
  assert.equal(row.body, body);
});

test('extensionless URL trusts declared kind, body must prove it', () => {
  assert.equal(normalizeManifests([
    {url: 'https://cdn.example.com/playlist?fmt=hls', kind: 'hls', body: HLS}
  ]).length, 1);
  assert.equal(normalizeManifests([
    {url: 'https://cdn.example.com/playlist', kind: 'hls', body: MPD}
  ]).length, 0);
});

test('kind/extension mismatch and non-manifest bodies drop', () => {
  const bad = [
    {url: 'https://cdn.example.com/x.mpd', kind: 'hls', body: HLS},
    {url: 'https://cdn.example.com/x.m3u8', kind: 'dash', body: MPD},
    // #EXTM3U not on the first line is not a playlist.
    {url: 'https://cdn.example.com/x.m3u8', kind: 'hls', body: `junk\n${HLS}`},
    {url: 'https://cdn.example.com/x.m3u8', kind: 'hls', body: '#EXTM3UX\n'},
    {url: 'https://cdn.example.com/x.mpd', kind: 'dash', body: '<MPDX></MPDX>'},
    {url: 'https://cdn.example.com/x.mpd', kind: 'dash', body: '<html></html>'},
    {url: 'https://cdn.example.com/x.m3u8', kind: 'hls', body: ''},
    {url: 'https://cdn.example.com/x.m3u8', kind: 'hls', body: 42},
    {url: 'https://cdn.example.com/x.m3u8', kind: 'video', body: HLS}
  ];
  assert.deepEqual(normalizeManifests(bad), []);
});

test('binary/control bytes in body drop whole', () => {
  assert.deepEqual(normalizeManifests([
    {url: 'https://cdn.example.com/x.m3u8', kind: 'hls',
      body: `#EXTM3U\n\u0000\u0001binary`}
  ]), []);
  // Tab/CR/LF are legitimate playlist whitespace.
  assert.equal(normalizeManifests([
    {url: 'https://cdn.example.com/x.m3u8', kind: 'hls',
      body: '#EXTM3U\r\n\t#EXT-X-ENDLIST\r\n'}
  ]).length, 1);
});

test('512KiB cap is UTF-8 bytes, oversize drops (never truncates)', () => {
  const cap = PLAYER_CONFIG_LIMITS.maxManifestBodyBytes;
  const atCap = `#EXTM3U\n#${'a'.repeat(cap - 10)}\n`;
  assert.equal(new TextEncoder().encode(atCap).length, cap);
  assert.equal(normalizeManifests([
    {url: 'https://cdn.example.com/x.m3u8', kind: 'hls', body: atCap}
  ]).length, 1);
  assert.deepEqual(normalizeManifests([
    {url: 'https://cdn.example.com/x.m3u8', kind: 'hls', body: `${atCap}a`}
  ]), []);
  // Under the char cap but over the byte cap (3 bytes/char).
  const multibyte = `#EXTM3U\n#${'\u65e5'.repeat(200000)}\n`;
  assert.ok(multibyte.length < cap);
  assert.deepEqual(normalizeManifests([
    {url: 'https://cdn.example.com/x.m3u8', kind: 'hls', body: multibyte}
  ]), []);
});

test('skip hosts, non-http and segment URLs refused', () => {
  assert.deepEqual(normalizeManifests([
    {url: 'https://rr1.googlevideo.com/x.m3u8', kind: 'hls', body: HLS},
    {url: 'blob:https://site.example/abc', kind: 'hls', body: HLS},
    {url: 'data:text/plain,#EXTM3U', kind: 'hls', body: HLS},
    {url: 'https://cdn.example.com/seg0.ts', kind: 'hls', body: HLS}
  ]), []);
});

test('count cap and dedupe: newest body wins, first-seen order', () => {
  const many = Array.from({length: 20}, (_, i) => ({
    url: `https://cdn.example.com/${i}.m3u8`, kind: 'hls', body: HLS
  }));
  assert.equal(normalizeManifests(many).length,
    PLAYER_CONFIG_LIMITS.maxManifests);
  const refreshed = `${HLS}# refreshed\n`;
  const out = normalizeManifests([
    {url: 'https://cdn.example.com/a.m3u8', kind: 'hls', body: HLS},
    {url: 'https://cdn.example.com/b.m3u8', kind: 'hls', body: HLS},
    {url: 'https://cdn.example.com/a.m3u8', kind: 'hls', body: refreshed}
  ]);
  assert.deepEqual(out.map((m) => m.url), [
    'https://cdn.example.com/a.m3u8', 'https://cdn.example.com/b.m3u8'
  ]);
  assert.equal(out[0].body, refreshed);
});

test('non-array / junk manifests normalize to empty, payload stays valid', () => {
  for (const manifests of [undefined, null, 'x', [null, 7, {}]]) {
    const normalized = normalizePlayerPayload(payload({manifests}));
    assert.deepEqual(normalized.manifests, []);
  }
});

test('payload exposes manifests and derives a ladder candidate', () => {
  const normalized = normalizePlayerPayload(payload({
    manifests: [{url: 'https://cdn.example.com/m.mpd', kind: 'dash', body: MPD}]
  }));
  assert.deepEqual(normalized.manifests,
    [{url: 'https://cdn.example.com/m.mpd', kind: 'dash', body: MPD}]);
  assert.deepEqual(normalized.candidates, [{
    url: 'https://cdn.example.com/m.mpd', kind: 'dash', origin: 'player',
    ext: 'mpd', lang: '', player: 'fetch', via: 'manifest-body', drm: false
  }]);
});

test('manifest candidate dedupes against an existing entry', () => {
  const normalized = normalizePlayerPayload(payload({
    entries: [{url: 'https://cdn.example.com/m.m3u8', player: 'hlsjs',
      via: 'manifest', role: 'manifest', type: 'hls'}],
    manifests: [{url: 'https://cdn.example.com/m.m3u8', kind: 'hls', body: HLS}]
  }));
  assert.equal(normalized.candidates.length, 1);
  assert.equal(normalized.candidates[0].player, 'hlsjs');
  assert.equal(normalized.manifests.length, 1);
});

test('shakaOffline signal is boolean-coerced', () => {
  assert.equal(normalizePlayerPayload(payload({
    signals: {shakaOffline: true}
  })).signals.shakaOffline, true);
  assert.equal(normalizePlayerPayload(payload({
    signals: {shakaOffline: 'yes'}
  })).signals.shakaOffline, false);
  assert.equal(normalizePlayerPayload(payload()).signals.shakaOffline, false);
});

test('store unions manifests across frames under the same cap', () => {
  const store = new PlayerConfigStore();
  const frame = (manifests, signals = {}) => normalizePlayerPayload(
    payload({manifests, signals}));
  store.record(1, 0, frame([
    {url: 'https://cdn.example.com/a.m3u8', kind: 'hls', body: HLS}
  ]));
  store.record(1, 2, frame([
    {url: 'https://cdn.example.com/a.m3u8', kind: 'hls', body: HLS},
    {url: 'https://cdn.example.com/b.mpd', kind: 'dash', body: MPD}
  ], {shakaOffline: true}));
  const got = store.get(1);
  assert.deepEqual(got.manifests.map((m) => m.url), [
    'https://cdn.example.com/a.m3u8', 'https://cdn.example.com/b.mpd'
  ]);
  assert.equal(got.signals.shakaOffline, true);
  // Navigation clears bodies with the rest of the frame records.
  store.setPage(1, 'https://site.example/watch');
  store.setPage(1, 'https://site.example/other');
  assert.equal(store.get(1), null);
});
