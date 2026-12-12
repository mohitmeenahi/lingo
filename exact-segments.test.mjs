// Node tests for exact-segments.js (segment URL template inference,
// probe validation, audio-only gate, parallel fetch) and the bounded
// segment observations in media-sniff.mjs. All network is a mock fetch.
// Run: node --test exact-segments.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  inferSegmentTemplates, inferSegmentTemplate, segmentTemplateUrl,
  validateSegmentTemplate, downloadExactSegmentAudio, ExactSegmentsError
} from './exact-segments.js';
import {SniffStore, classifySegmentUrl, SNIFF_LIMITS} from './media-sniff.mjs';

// ------------------------------------------------------------ mock fetch

// routes: Map<url, {body, contentType, status, headStatus, getStatus}>
// or a function(url, method) returning such an object / null (404).
function mockFetch(routes, {delayMs = 0} = {}) {
  const calls = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const fetchImpl = async (url, opts = {}) => {
    const method = opts.method || 'GET';
    calls.push({url, method, range: opts.headers?.Range || null});
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      const route = typeof routes === 'function'
        ? routes(url, method) : routes.get(url);
      if (!route) return response(404, new Uint8Array(), 'text/plain');
      const status = (method === 'HEAD' ? route.headStatus : route.getStatus)
        ?? route.status ?? 200;
      if (status !== 200) return response(status, new Uint8Array(), route.contentType);
      if (method === 'HEAD') return response(200, route.body, route.contentType, true);
      if (opts.headers?.Range) {
        return response(206, route.body.subarray(0, 1), route.contentType);
      }
      return response(200, route.body, route.contentType);
    } finally {
      inFlight--;
    }
  };
  return {fetchImpl, calls, maxInFlight: () => maxInFlight};
}
function response(status, body, contentType = 'application/octet-stream', headOnly = false) {
  const headers = new Headers({'content-type': contentType});
  if (body) headers.set('content-length', String(body.length));
  return {
    status, headers,
    body: {cancel: async () => {}},
    arrayBuffer: async () => (headOnly ? new ArrayBuffer(0)
      : body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength))
  };
}
const getCalls = (calls) => calls.filter((c) => c.method === 'GET' && !c.range);
const headCalls = (calls) => calls.filter((c) => c.method === 'HEAD');

// ------------------------------------------------------- synthetic media

// ADTS AAC-LC 44.1kHz stereo frames; 86 frames ~= 1.997s per segment.
function adtsSegment(frames = 86, payloadBytes = 20) {
  const frameLength = 7 + payloadBytes;
  const out = new Uint8Array(frames * frameLength);
  for (let i = 0; i < frames; i++) {
    const at = i * frameLength;
    out[at] = 0xff; out[at + 1] = 0xf1;
    out[at + 2] = (1 << 6) | (4 << 2);          // LC, 44100Hz
    out[at + 3] = (2 << 6) | ((frameLength >> 11) & 3);
    out[at + 4] = (frameLength >> 3) & 255;
    out[at + 5] = ((frameLength & 7) << 5) | 0x1f;
    out[at + 6] = 0xfc;
  }
  return out;
}
const ADTS_SEG_SEC = 86 * 1024 / 44100;

function oggOpusSegment() {
  const head = new TextEncoder().encode('OpusHead');
  const out = new Uint8Array(64);
  out.set(new TextEncoder().encode('OggS'), 0);
  out.set(head, 28);
  return out;
}

// Minimal fMP4 init (ftyp + moov/trak/mdia hdlr+mdhd) and moof segment.
function box(type, ...parts) {
  const body = Buffer.concat(parts.map((p) => Buffer.from(p)));
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length + 8, 0);
  head.write(type, 4, 'latin1');
  return new Uint8Array(Buffer.concat([head, body]));
}
const u32 = (v) => { const b = Buffer.alloc(4); b.writeUInt32BE(v >>> 0); return b; };
function fmp4Init(handler = 'soun', timescale = 1000) {
  const hdlr = box('hdlr', u32(0), u32(0), Buffer.from(handler, 'latin1'), u32(0), u32(0), u32(0));
  const mdhd = box('mdhd', u32(0), u32(0), u32(0), u32(timescale), u32(0));
  const moov = box('moov', box('trak', box('mdia', mdhd, hdlr)));
  const ftyp = box('ftyp', Buffer.from('iso6', 'latin1'), u32(1), Buffer.from('iso6dash', 'latin1'));
  return new Uint8Array(Buffer.concat([Buffer.from(ftyp), Buffer.from(moov)]));
}
function fmp4Segment(sampleDurations = [2000, 2000]) {
  const tfhd = box('tfhd', u32(0x020000), u32(1)); // default-base-is-moof, track 1
  const trun = box('trun', u32(0x000100), u32(sampleDurations.length),
    ...sampleDurations.map(u32));
  return box('moof', box('traf', tfhd, trun));
}

// MPEG-TS with PAT + PMT declaring a video stream (0x1b) and audio (0x0f).
function tsPacket(pid, payload) {
  const packet = new Uint8Array(188).fill(0xff);
  packet[0] = 0x47;
  packet[1] = 0x40 | ((pid >> 8) & 0x1f);
  packet[2] = pid & 255;
  packet[3] = 0x10;
  packet[4] = 0; // pointer_field
  packet.set(payload, 5);
  return packet;
}
function muxedTsSegment() {
  const pat = tsPacket(0, new Uint8Array([
    0x00, 0xb0, 0x0d, 0x00, 0x01, 0xc1, 0x00, 0x00,
    0x00, 0x01, 0xe1, 0x00, 0, 0, 0, 0
  ]));
  const pmt = tsPacket(0x100, new Uint8Array([
    0x02, 0xb0, 0x17, 0x00, 0x01, 0xc1, 0x00, 0x00, 0xe1, 0x01, 0xf0, 0x00,
    0x1b, 0xe1, 0x01, 0xf0, 0x00,
    0x0f, 0xe1, 0x02, 0xf0, 0x00,
    0, 0, 0, 0
  ]));
  const out = new Uint8Array(564);
  out.set(pat, 0); out.set(pmt, 188); out.set(pat, 376);
  return out;
}

function adtsRoutes(base, first, last, extra = {}) {
  const routes = new Map();
  for (let i = first; i <= last; i++) {
    routes.set(`${base}${String(i).padStart(3, '0')}.aac`,
      {body: adtsSegment(), contentType: 'audio/aac'});
  }
  for (const [url, route] of Object.entries(extra)) routes.set(url, route);
  return routes;
}

// --------------------------------------------------------------- inference

test('inference: padded audio template + init, ranked above video', () => {
  const observations = [
    ...[1, 2, 3].map((i) => ({
      url: `https://cdn.example.com/v/audio/seg-00${i}.m4s`,
      audioHint: 'audio', lastSeen: i
    })),
    {url: 'https://cdn.example.com/v/audio/init.mp4', isInit: true, audioHint: 'audio'},
    ...[1, 2, 3].map((i) => ({
      url: `https://cdn.example.com/v/video/seg-00${i}.m4s`,
      audioHint: 'video', lastSeen: i
    }))
  ];
  const templates = inferSegmentTemplates(observations);
  assert.equal(templates.length, 2);
  const [best, video] = templates;
  assert.equal(best.audioHint, 'audio');
  assert.equal(best.width, 3);
  assert.equal(best.step, 1);
  assert.equal(best.initUrl, 'https://cdn.example.com/v/audio/init.mp4');
  assert.equal(segmentTemplateUrl(best, 7),
    'https://cdn.example.com/v/audio/seg-007.m4s');
  assert.equal(segmentTemplateUrl(best, 100),
    'https://cdn.example.com/v/audio/seg-100.m4s');
  assert.equal(video.audioHint, 'video');
});

test('inference: query index, constant representation number, time step', () => {
  const query = inferSegmentTemplate([10, 11, 12].map((i) => ({
    url: `https://cdn.example.com/media/5/chunk.ts?sq=${i}&token=abc123`
  })));
  assert.equal(query.position, 'query');
  assert.equal(query.queryKey, 'sq');
  assert.equal(segmentTemplateUrl(query, 13),
    'https://cdn.example.com/media/5/chunk.ts?sq=13&token=abc123');

  const timed = inferSegmentTemplate([0, 6, 12].map((i) => ({
    url: `https://cdn.example.com/audio/seg-${String(i).padStart(6, '0')}.ts`
  })));
  assert.equal(timed.step, 6);
  assert.equal(timed.width, 6);
});

test('inference: per-segment tokens and <3 observations yield nothing', () => {
  assert.deepEqual(inferSegmentTemplates([
    'https://cdn.example.com/audio/seg-001.ts?token=111',
    'https://cdn.example.com/audio/seg-002.ts?token=222',
    'https://cdn.example.com/audio/seg-003.ts?token=333'
  ]), []);
  assert.deepEqual(inferSegmentTemplates([
    'https://cdn.example.com/audio/seg-001.ts',
    'https://cdn.example.com/audio/seg-002.ts'
  ]), []);
  assert.throws(
    () => inferSegmentTemplate(['https://cdn.example.com/audio/seg-001.ts']),
    (err) => err instanceof ExactSegmentsError && err.code === 'no_segment_template');
  // googlevideo is another ladder's territory, never inferred.
  assert.deepEqual(inferSegmentTemplates([1, 2, 3].map((i) =>
    `https://rr1.googlevideo.com/videoplayback?sq=${i}`)), []);
});

// ------------------------------------------------------- media-sniff store

test('media-sniff: bounded segment observations, candidates unaffected', () => {
  assert.equal(classifySegmentUrl('https://x.example.com/audio/seg-1.m4s').audioHint, 'audio');
  assert.equal(classifySegmentUrl('https://x.example.com/seg-1.cmfv').audioHint, 'video');
  assert.equal(classifySegmentUrl('https://x.example.com/movie.mp4'), null);
  assert.equal(classifySegmentUrl('https://x.example.com/init.mp4').isInit, true);
  assert.equal(
    classifySegmentUrl('https://x.example.com/chunk-1', 'video/mp2t').ext, 'ts');

  const store = new SniffStore({maxSegmentsPerTab: 6});
  store.setPage(1, 'https://site.example.com/watch/1');
  for (let i = 1; i <= 4; i++) {
    const result = store.record(1, {url: `https://cdn.example.com/audio/seg-00${i}.m4s`});
    assert.equal(result.segment, true);
    assert.equal(result.added, true);
  }
  // Repeat sighting refreshes, does not add.
  assert.equal(store.record(1, {
    url: 'https://cdn.example.com/audio/seg-001.m4s', contentType: 'audio/iso.segment'
  }).added, false);
  store.record(1, {url: 'https://cdn.example.com/audio/init.mp4'});
  // Flood with video segments: audio + init observations are protected.
  for (let i = 1; i <= 10; i++) {
    store.record(1, {url: `https://cdn.example.com/video/seg-${String(i).padStart(3, '0')}.ts`});
  }
  const segments = store.listSegments(1);
  assert.ok(segments.length <= 6);
  assert.equal(segments.filter((s) => s.audioHint === 'audio').length, 5);
  assert.ok(segments.some((s) => s.isInit));
  // Segments never leak into the candidate list.
  assert.deepEqual(store.list(1), []);
  store.record(1, {url: 'https://cdn.example.com/master.m3u8'});
  assert.equal(store.list(1).length, 1);

  // Serialize/restore round-trip (session storage shape).
  const restored = new SniffStore();
  restored.restore(JSON.parse(JSON.stringify(store.serialize())));
  assert.equal(restored.listSegments(1).length, segments.length);
  assert.equal(restored.list(1).length, 1);
  // Navigation clears observations with the candidates.
  assert.equal(restored.setPage(1, 'https://site.example.com/watch/2'), true);
  assert.deepEqual(restored.listSegments(1), []);
  assert.ok(SNIFF_LIMITS.maxSegmentsPerTab >= 48);
});

// ---------------------------------------------------------------- download

test('download: discovery, parallel fetch, probe reuse, chunk shape', async () => {
  const base = 'https://cdn.example.com/audio/seg-';
  const {fetchImpl, calls, maxInFlight} = mockFetch(adtsRoutes(base, 1, 8), {delayMs: 5});
  const observations = [3, 4, 5].map((i) => ({
    url: `${base}${String(i).padStart(3, '0')}.aac`, audioHint: 'audio'
  }));
  const streamed = [];
  const result = await downloadExactSegmentAudio(observations, {
    fetch: fetchImpl, chunkScheduleSec: [3.9], overlapSec: 0,
    onChunk: async (chunk) => streamed.push(chunk.index)
  });
  assert.equal(result.segmentCount, 8);
  assert.equal(result.source.kind, 'audio-rendition');
  assert.equal(result.source.via, 'segment-template');
  assert.equal(result.source.firstValue, 1);
  assert.equal(result.source.lastValue, 8);
  assert.equal(result.source.durationSource, 'probe');
  assert.ok(Math.abs(result.durationSec - 8 * ADTS_SEG_SEC) < 0.01);
  assert.equal(result.chunks.length, 4); // 2 segments per ~4s chunk
  assert.deepEqual(streamed, [0, 1, 2, 3]);
  for (const [i, chunk] of result.chunks.entries()) {
    assert.equal(chunk.whisperReady, true);
    assert.equal(chunk.extension, 'm4a');
    assert.ok(Math.abs(chunk.coreStartSec - i * 2 * ADTS_SEG_SEC) < 0.01);
    assert.ok(chunk.blob.size > 0);
  }
  // Probe segment (median observed = 4) fetched exactly once, in full.
  assert.equal(getCalls(calls).filter((c) => c.url === `${base}004.aac`).length, 1);
  assert.equal(getCalls(calls).length, 8);
  assert.ok(headCalls(calls).length <= 10, `probes: ${headCalls(calls).length}`);
  assert.ok(maxInFlight() > 1, 'segments fetched in parallel');
});

test('download: sparse observations refine the step by probing', async () => {
  const base = 'https://cdn.example.com/audio/seg-';
  const routes = new Map();
  for (const i of [0, 2, 4, 6, 8, 10]) {
    routes.set(`${base}${String(i).padStart(3, '0')}.aac`,
      {body: adtsSegment(), contentType: 'audio/aac'});
  }
  const {fetchImpl} = mockFetch(routes);
  const result = await downloadExactSegmentAudio(
    [0, 4, 8].map((i) => `${base}${String(i).padStart(3, '0')}.aac`),
    {fetch: fetchImpl, chunkScheduleSec: [100], overlapSec: 0});
  assert.equal(result.source.template.step, 2);
  assert.equal(result.segmentCount, 6);
});

test('gate: video-hinted template refused without any fetch', async () => {
  const {fetchImpl, calls} = mockFetch(new Map());
  const template = inferSegmentTemplate([1, 2, 3].map((i) => ({
    url: `https://cdn.example.com/video/720p/seg-00${i}.ts`, audioHint: 'video'
  })));
  await assert.rejects(validateSegmentTemplate(template, {fetch: fetchImpl}),
    (err) => err.code === 'video_segment_template');
  assert.equal(calls.length, 0);
});

test('gate: unknown muxed TS probe refused after one fetch, no bulk', async () => {
  const base = 'https://cdn.example.com/media/seg-';
  const routes = new Map();
  for (let i = 1; i <= 20; i++) {
    routes.set(`${base}${String(i).padStart(3, '0')}.ts`,
      {body: muxedTsSegment(), contentType: 'video/mp2t'});
  }
  const {fetchImpl, calls} = mockFetch(routes);
  await assert.rejects(
    downloadExactSegmentAudio(
      [1, 2, 3].map((i) => `${base}${String(i).padStart(3, '0')}.ts`),
      {fetch: fetchImpl}),
    (err) => err.code === 'segment_templates_failed'
      && err.attempts[0].code === 'video_track_present');
  assert.equal(getCalls(calls).length, 1); // probe only
  assert.equal(headCalls(calls).length, 0);
});

test('download: fMP4 init prepended, duration from trun', async () => {
  const dir = 'https://cdn.example.com/audio/';
  const routes = new Map([[`${dir}init.mp4`,
    {body: fmp4Init(), contentType: 'audio/mp4'}]]);
  for (let i = 1; i <= 6; i++) {
    routes.set(`${dir}seg-00${i}.m4s`,
      {body: fmp4Segment(), contentType: 'audio/iso.segment'});
  }
  const {fetchImpl} = mockFetch(routes);
  const result = await downloadExactSegmentAudio([
    {url: `${dir}init.mp4`, isInit: true, audioHint: 'audio'},
    ...[2, 3, 4].map((i) => ({url: `${dir}seg-00${i}.m4s`, audioHint: 'audio'}))
  ], {fetch: fetchImpl, chunkScheduleSec: [8], overlapSec: 0});
  assert.equal(result.segmentCount, 6);
  assert.equal(result.source.container, 'fmp4');
  assert.equal(result.source.segmentDurationSec, 4); // 2 samples x 2000/1000
  assert.equal(result.durationSec, 24);
  assert.equal(result.chunks.length, 3);
  const head = new Uint8Array(await result.chunks[0].blob.arrayBuffer());
  assert.equal(String.fromCharCode(...head.subarray(4, 8)), 'ftyp');
  assert.equal(result.chunks[0].whisperReady, true);
});

test('gate: fMP4 video init refused; missing init refused', async () => {
  const dir = 'https://cdn.example.com/media/';
  const videoRoutes = new Map([[`${dir}init.mp4`,
    {body: fmp4Init('vide'), contentType: 'video/mp4'}]]);
  for (let i = 1; i <= 4; i++) {
    videoRoutes.set(`${dir}seg-00${i}.m4s`,
      {body: fmp4Segment(), contentType: 'video/iso.segment'});
  }
  const observations = [
    {url: `${dir}init.mp4`, isInit: true},
    ...[1, 2, 3].map((i) => `${dir}seg-00${i}.m4s`)
  ];
  const a = mockFetch(videoRoutes);
  await assert.rejects(downloadExactSegmentAudio(observations, {fetch: a.fetchImpl}),
    (err) => err.attempts[0].code === 'video_track_present');
  assert.equal(getCalls(a.calls).length, 2); // probe segment + init only

  const noInit = new Map([...videoRoutes].filter(([url]) => !url.includes('init')));
  const b = mockFetch(noInit);
  await assert.rejects(downloadExactSegmentAudio(
    [1, 2, 3].map((i) => `${dir}seg-00${i}.m4s`), {fetch: b.fetchImpl}),
    (err) => err.attempts[0].code === 'segment_init_missing');
});

test('discovery: 403 boundary = absent when known-good still answers', async () => {
  const base = 'https://cdn.example.com/audio/seg-';
  const routes = adtsRoutes(base, 1, 4);
  const {fetchImpl} = mockFetch((url, method) =>
    routes.get(url) || {status: 403, body: new Uint8Array(), contentType: 'text/plain'});
  const result = await downloadExactSegmentAudio(
    [2, 3, 4].map((i) => `${base}${String(i).padStart(3, '0')}.aac`),
    {fetch: fetchImpl, chunkScheduleSec: [100], overlapSec: 0});
  assert.equal(result.segmentCount, 4);
  assert.equal(result.source.lastValue, 4);
});

test('discovery: expired signature fails honestly', async () => {
  const {fetchImpl} = mockFetch(() => ({
    status: 403, body: new Uint8Array(), contentType: 'text/plain'
  }));
  await assert.rejects(downloadExactSegmentAudio(
    [1, 2, 3].map((i) => `https://cdn.example.com/audio/seg-00${i}.aac`),
    {fetch: fetchImpl}),
    (err) => err.attempts[0].code === 'segment_forbidden');
});

test('download: gap inside discovered range fails the rung', async () => {
  const base = 'https://cdn.example.com/audio/seg-';
  const routes = adtsRoutes(base, 1, 8);
  routes.set(`${base}006.aac`, {
    body: adtsSegment(), contentType: 'audio/aac', getStatus: 404
  }); // HEAD lies (exists), GET 404s
  const {fetchImpl} = mockFetch(routes);
  await assert.rejects(downloadExactSegmentAudio(
    [3, 4, 5].map((i) => `${base}${String(i).padStart(3, '0')}.aac`),
    {fetch: fetchImpl}),
    (err) => err.attempts[0].code === 'segment_gap');
});

test('discovery: unbounded/live range refused within probe budget', async () => {
  const {fetchImpl, calls} = mockFetch((url) => ({
    body: adtsSegment(), contentType: 'audio/aac'
  }));
  await assert.rejects(downloadExactSegmentAudio(
    [1, 2, 3].map((i) => `https://cdn.example.com/audio/seg-00${i}.aac`),
    {fetch: fetchImpl, maxSegments: 20}),
    (err) => err.attempts[0].code === 'segment_discovery_unbounded');
  assert.ok(calls.length < 30, `calls: ${calls.length}`);
});

test('duration: unknown segment timing refused, durationSec rescues', async () => {
  const base = 'https://cdn.example.com/audio/chunk-';
  const routes = new Map();
  for (let i = 1; i <= 5; i++) {
    routes.set(`${base}00${i}.ogg`, {body: oggOpusSegment(), contentType: 'audio/ogg'});
  }
  const observations = [1, 2, 3].map((i) => `${base}00${i}.ogg`);
  const a = mockFetch(routes);
  await assert.rejects(downloadExactSegmentAudio(observations, {fetch: a.fetchImpl}),
    (err) => err.attempts[0].code === 'segment_duration_unknown');
  const b = mockFetch(routes);
  const result = await downloadExactSegmentAudio(observations, {
    fetch: b.fetchImpl, durationSec: 30, chunkScheduleSec: [12], overlapSec: 0
  });
  assert.equal(result.segmentCount, 5);
  assert.equal(result.source.segmentDurationSec, 6);
  assert.equal(result.source.durationSource, 'duration/count');
  assert.equal(result.chunks[0].whisperReady, true);
});

test('discovery: HEAD 405 falls back to range probes', async () => {
  const base = 'https://cdn.example.com/audio/seg-';
  const routes = adtsRoutes(base, 1, 4);
  for (const route of routes.values()) route.headStatus = 405;
  const {fetchImpl, calls} = mockFetch(routes);
  const result = await downloadExactSegmentAudio(
    [2, 3, 4].map((i) => `${base}${String(i).padStart(3, '0')}.aac`),
    {fetch: fetchImpl, chunkScheduleSec: [100], overlapSec: 0});
  assert.equal(result.segmentCount, 4);
  assert.ok(calls.some((c) => c.range === 'bytes=0-0'));
});

test('integration: sniff store observations drive the download', async () => {
  const store = new SniffStore();
  store.setPage(7, 'https://site.example.com/watch/9');
  for (let i = 1; i <= 3; i++) {
    store.record(7, {url: `https://cdn.example.com/video/seg-00${i}.ts`});
    store.record(7, {url: `https://cdn.example.com/audio/seg-00${i}.aac`});
  }
  const base = 'https://cdn.example.com/audio/seg-';
  const {fetchImpl, calls} = mockFetch(adtsRoutes(base, 1, 6));
  const result = await downloadExactSegmentAudio(store.listSegments(7), {
    fetch: fetchImpl, chunkScheduleSec: [100], overlapSec: 0
  });
  assert.equal(result.segmentCount, 6);
  assert.ok(calls.every((c) => !c.url.includes('/video/')),
    'video template never fetched');
});
