// Node tests for the WebM paths in exact-direct.js: cue-indexed muxed
// demux (audio block ranges only, never video bytes), muxed refusals,
// and audio-only cluster chunking. All media is synthetic EBML built
// below; all network is a mock range fetch that records every requested
// byte range so tests can prove no video payload byte was ever asked for.
// Run: node --test exact-direct-webm.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import {probeDirectMedia, prepareDirectExact} from './exact-direct.js';

// ------------------------------------------------------------ EBML writer
const ID = {
  ebml: [0x1A, 0x45, 0xDF, 0xA3], docType: [0x42, 0x82], docTypeVersion: [0x42, 0x87],
  docTypeReadVersion: [0x42, 0x85], ebmlVersion: [0x42, 0x86],
  segment: [0x18, 0x53, 0x80, 0x67], seekHead: [0x11, 0x4D, 0x9B, 0x74],
  seek: [0x4D, 0xBB], seekId: [0x53, 0xAB], seekPosition: [0x53, 0xAC],
  info: [0x15, 0x49, 0xA9, 0x66], timestampScale: [0x2A, 0xD7, 0xB1],
  duration: [0x44, 0x89], tracks: [0x16, 0x54, 0xAE, 0x6B],
  trackEntry: [0xAE], trackNumber: [0xD7], trackType: [0x83],
  flagDefault: [0x88], codecId: [0x86], codecPrivate: [0x63, 0xA2],
  audio: [0xE1], samplingFrequency: [0xB5], channels: [0x9F],
  video: [0xE0], pixelWidth: [0xB0], pixelHeight: [0xBA],
  cluster: [0x1F, 0x43, 0xB6, 0x75], timestamp: [0xE7],
  simpleBlock: [0xA3], blockGroup: [0xA0], block: [0xA1], blockDuration: [0x9B],
  cues: [0x1C, 0x53, 0xBB, 0x6B], cuePoint: [0xBB], cueTime: [0xB3],
  cueTrackPositions: [0xB7], cueTrack: [0xF7], cueClusterPosition: [0xF1],
  cueRelativePosition: [0xF0], cueBlockNumber: [0x53, 0x78]
};
const concat = (parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) { out.set(part, at); at += part.length; }
  return out;
};
function sizeBytes(size) {
  for (let width = 1; width <= 8; width += 1) {
    if (size < 2 ** (7 * width) - 1) {
      let value = BigInt(size) + (1n << BigInt(7 * width));
      const bytes = new Uint8Array(width);
      for (let i = width - 1; i >= 0; i -= 1) { bytes[i] = Number(value & 0xFFn); value >>= 8n; }
      return bytes;
    }
  }
  throw new Error('size too large');
}
const el = (id, payload) => concat([new Uint8Array(id), sizeBytes(payload.length), payload]);
function uintPayload(value, width = 0) {
  const bytes = [];
  for (let v = value; ; v = Math.floor(v / 256)) {
    bytes.unshift(v % 256);
    if (v < 256) break;
  }
  while (bytes.length < width) bytes.unshift(0);
  return new Uint8Array(bytes);
}
const uintEl = (id, value, width = 0) => el(id, uintPayload(value, width));
const textEl = (id, text) => el(id, new TextEncoder().encode(text));
function float64El(id, value) {
  const payload = new Uint8Array(8);
  new DataView(payload.buffer).setFloat64(0, value);
  return el(id, payload);
}
function blockElement({track, timecode, payload, group = false, keyframe = false}) {
  const head = new Uint8Array([0x80 | track, (timecode >> 8) & 255, timecode & 255,
    keyframe ? 0x80 : 0]);
  const blockPayload = concat([head, payload]);
  if (!group) return el(ID.simpleBlock, blockPayload);
  return el(ID.blockGroup, concat([el(ID.block, blockPayload),
    uintEl(ID.blockDuration, 100)]));
}
const payloadOf = (text, length, fill = 0x61) => {
  const bytes = new Uint8Array(length).fill(fill);
  bytes.set(new TextEncoder().encode(text).subarray(0, length));
  return bytes;
};

// Build a WebM file. clusterDefs: [{timestamp, blocks:[{track,timecode,
// payload,group}]}]. makeCues(ctx) -> [{ticks, track, clusterIndex,
// blockIndex, relative=true, blockNumber=false}] or null for no Cues.
// Layout metadata (absolute ranges of every block / metadata element) is
// returned so tests can assert which bytes the module requested.
function buildWebm({trackDefs, clusterDefs, durationTicks, makeCues = null,
  includeSeekHead = true}) {
  const ebmlHeader = el(ID.ebml, concat([
    uintEl(ID.ebmlVersion, 1), textEl(ID.docType, 'webm'),
    uintEl(ID.docTypeVersion, 2), uintEl(ID.docTypeReadVersion, 2)
  ]));
  const segmentHeader = concat([new Uint8Array(ID.segment),
    new Uint8Array([0x01, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF])]);
  const segmentDataStart = ebmlHeader.length + segmentHeader.length;
  const info = el(ID.info, concat([
    uintEl(ID.timestampScale, 1_000_000), float64El(ID.duration, durationTicks)
  ]));
  const tracks = el(ID.tracks, concat(trackDefs.map((def) => el(ID.trackEntry, concat([
    uintEl(ID.trackNumber, def.number), uintEl(ID.trackType, def.type),
    uintEl(ID.flagDefault, def.isDefault === false ? 0 : 1),
    textEl(ID.codecId, def.codec),
    ...(def.codecPrivate ? [el(ID.codecPrivate, def.codecPrivate)] : []),
    ...(def.type === 1 ? [el(ID.video, concat([
      uintEl(ID.pixelWidth, 640), uintEl(ID.pixelHeight, 360)]))] : []),
    ...(def.type === 2 ? [el(ID.audio, concat([
      float64El(ID.samplingFrequency, def.sampleRate || 48000),
      uintEl(ID.channels, def.channels || 2)]))] : [])
  ])))));
  // Clusters first (cue positions depend on block offsets inside them).
  const clusterParts = clusterDefs.map((def) => {
    const blockBytes = def.blocks.map(blockElement);
    const payload = concat([uintEl(ID.timestamp, def.timestamp), ...blockBytes]);
    const bytes = el(ID.cluster, payload);
    const dataStartOffset = bytes.length - payload.length;
    let at = dataStartOffset + uintEl(ID.timestamp, def.timestamp).length;
    const blocks = def.blocks.map((block, i) => {
      const start = at;
      at += blockBytes[i].length;
      // Frame payload starts after element header + track/timecode/flags
      // (plus the inner Block header for BlockGroup).
      const headerLen = blockBytes[i].length -
        (block.group ? el(ID.block, new Uint8Array(4 + block.payload.length)).length +
          uintEl(ID.blockDuration, 100).length
          : 4 + block.payload.length);
      const frameOffset = start + headerLen + (block.group ? 2 : 0) + 4;
      return {...block, clusterIndex: 0, blockIndex: i,
        offsetInCluster: start, endInCluster: at,
        relativePos: start - dataStartOffset,
        frameOffsetInCluster: frameOffset, frameLength: block.payload.length};
    });
    return {bytes, blocks, timestamp: def.timestamp};
  });
  clusterParts.forEach((cluster, i) =>
    cluster.blocks.forEach((block) => { block.clusterIndex = i; }));
  const cueSpecs = makeCues ? makeCues({clusters: clusterParts}) : null;
  // SeekHead with fixed-width positions so its size is layout-stable.
  const seekEntry = (id, position) => el(ID.seek, concat([
    el(ID.seekId, new Uint8Array(id)), uintEl(ID.seekPosition, position, 4)
  ]));
  const seekHeadFor = (positions) => includeSeekHead
    ? el(ID.seekHead, concat(Object.entries(positions)
        .map(([name, position]) => seekEntry(ID[name], position))))
    : new Uint8Array();
  const placeholder = seekHeadFor({info: 0, tracks: 0, ...(cueSpecs ? {cues: 0} : {})});
  const infoPos = segmentDataStart + placeholder.length;
  const tracksPos = infoPos + info.length;
  let clusterPos = tracksPos + tracks.length;
  const clusterOffsets = clusterParts.map((cluster) => {
    const at = clusterPos;
    clusterPos += cluster.bytes.length;
    return at;
  });
  const cuesPos = clusterPos;
  let cues = new Uint8Array();
  if (cueSpecs) {
    cues = el(ID.cues, concat(cueSpecs.map((spec) => {
      const block = clusterParts[spec.clusterIndex].blocks[spec.blockIndex];
      return el(ID.cuePoint, concat([
        uintEl(ID.cueTime, spec.ticks),
        el(ID.cueTrackPositions, concat([
          uintEl(ID.cueTrack, spec.track),
          uintEl(ID.cueClusterPosition, clusterOffsets[spec.clusterIndex] - segmentDataStart),
          ...(spec.relative === false ? [] : [uintEl(ID.cueRelativePosition, block.relativePos)]),
          ...(spec.blockNumber ? [uintEl(ID.cueBlockNumber, spec.blockIndex + 1)] : [])
        ]))
      ]));
    })));
  }
  const seekHead = seekHeadFor({
    info: infoPos - segmentDataStart, tracks: tracksPos - segmentDataStart,
    ...(cueSpecs ? {cues: cuesPos - segmentDataStart} : {})
  });
  assert.equal(seekHead.length, placeholder.length);
  const bytes = concat([ebmlHeader, segmentHeader, seekHead, info, tracks,
    ...clusterParts.map((c) => c.bytes), cues]);
  const blocks = clusterParts.flatMap((cluster, i) => cluster.blocks.map((block) => ({
    ...block,
    start: clusterOffsets[i] + block.offsetInCluster,
    end: clusterOffsets[i] + block.endInCluster,
    frameStart: clusterOffsets[i] + block.frameOffsetInCluster,
    frameEnd: clusterOffsets[i] + block.frameOffsetInCluster + block.frameLength
  })));
  return {
    bytes, segmentDataStart, blocks,
    metadataRanges: [
      [0, segmentDataStart],
      ...(includeSeekHead ? [[segmentDataStart, segmentDataStart + seekHead.length]] : []),
      [infoPos, infoPos + info.length], [tracksPos, tracksPos + tracks.length],
      ...(cueSpecs ? [[cuesPos, cuesPos + cues.length]] : [])
    ],
    clusterRanges: clusterParts.map((c, i) =>
      [clusterOffsets[i], clusterOffsets[i] + c.bytes.length])
  };
}

// ------------------------------------------------------------ mock network
const MEDIA_URL = 'https://media.test/movie.webm';
function mockFetch(bytes, {rangeSupported = true, groqSegments = null} = {}) {
  const calls = [];
  const groqFiles = [];
  const fetchImpl = async (url, opts = {}) => {
    if (String(url).startsWith('https://api.groq.com/')) {
      const file = opts.body.get('file');
      groqFiles.push(new Uint8Array(await file.arrayBuffer()));
      const segments = typeof groqSegments === 'function'
        ? groqSegments(groqFiles.length - 1)
        : groqSegments || [{start: 0.1, end: 0.9, text: 'hello'}];
      return {ok: true, status: 200, headers: new Headers(),
        json: async () => ({language: 'english', segments, words: []})};
    }
    const range = /^bytes=(\d+)-(\d+)$/u.exec(opts.headers?.Range || '');
    assert.ok(range, `media fetch without Range: ${url}`);
    const start = Number(range[1]); const end = Number(range[2]);
    calls.push({start, end});
    if (!rangeSupported) {
      return {ok: true, status: 200, headers: new Headers(),
        body: {cancel: async () => {}},
        arrayBuffer: async () => bytes.buffer.slice(0)};
    }
    const slice = bytes.subarray(start, Math.min(end + 1, bytes.length));
    return {
      ok: true, status: 206,
      headers: new Headers({
        'content-range': `bytes ${start}-${start + slice.length - 1}/${bytes.length}`,
        'content-type': 'video/webm'
      }),
      body: {cancel: async () => {}},
      arrayBuffer: async () =>
        slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength)
    };
  };
  return {fetchImpl, calls, groqFiles};
}
const overlaps = (calls, ranges) => calls.filter((call) =>
  ranges.some(([start, end]) => call.start < end && start <= call.end));
function assertNoOverlap(calls, ranges, label) {
  assert.deepEqual(overlaps(calls, ranges), [], `${label}: ${JSON.stringify(calls)}`);
}
function assertOnlyMetadata(calls, metadataRanges) {
  for (const call of calls) {
    assert.ok(metadataRanges.some(([start, end]) => call.start >= start && call.end < end),
      `request ${call.start}-${call.end} outside metadata ${JSON.stringify(metadataRanges)}`);
  }
}

// ------------------------------------------------------- rebuilt-file parse
const MASTER_IDS = new Set([0x18538067, 0x1549A966, 0x1654AE6B, 0xAE, 0xE1, 0xE0,
  0x1F43B675, 0xA0, 0x114D9B74, 0x4DBB, 0x1C53BB6B, 0xBB, 0xB7]);
function parseEbml(bytes, start = 0, end = bytes.length) {
  const nodes = [];
  let pos = start;
  while (pos < end) {
    let idLength = 1;
    for (let mask = 0x80; !(bytes[pos] & mask); mask >>= 1) idLength += 1;
    let id = 0;
    for (let i = 0; i < idLength; i += 1) id = id * 256 + bytes[pos + i];
    let sizeLength = 1;
    for (let mask = 0x80; !(bytes[pos + idLength] & mask); mask >>= 1) sizeLength += 1;
    let size = bytes[pos + idLength] & (0xFF >> sizeLength);
    let unknown = size === (0xFF >> sizeLength);
    for (let i = 1; i < sizeLength; i += 1) {
      size = size * 256 + bytes[pos + idLength + i];
      if (bytes[pos + idLength + i] !== 0xFF) unknown = false;
    }
    const dataStart = pos + idLength + sizeLength;
    const nodeEnd = unknown ? end : dataStart + size;
    const node = {id, start: pos, dataStart, end: nodeEnd, children: null};
    if (MASTER_IDS.has(id)) node.children = parseEbml(bytes, dataStart, nodeEnd);
    nodes.push(node);
    pos = nodeEnd;
  }
  return nodes;
}
const nodeUint = (bytes, node) => {
  let value = 0;
  for (let i = node.dataStart; i < node.end; i += 1) value = value * 256 + bytes[i];
  return value;
};
const nodeText = (bytes, node) =>
  new TextDecoder().decode(bytes.subarray(node.dataStart, node.end));
function summarizeChunk(bytes) {
  const segment = parseEbml(bytes).find((node) => node.id === 0x18538067);
  assert.ok(segment, 'rebuilt chunk has a Segment');
  const tracksNode = segment.children.find((node) => node.id === 0x1654AE6B);
  const trackEntries = tracksNode.children.map((entry) => ({
    number: nodeUint(bytes, entry.children.find((c) => c.id === 0xD7)),
    type: nodeUint(bytes, entry.children.find((c) => c.id === 0x83)),
    codec: nodeText(bytes, entry.children.find((c) => c.id === 0x86))
  }));
  const clusters = segment.children.filter((node) => node.id === 0x1F43B675)
    .map((cluster) => {
      const timestampNode = cluster.children.find((c) => c.id === 0xE7);
      const timestamp = timestampNode ? nodeUint(bytes, timestampNode) : null;
      const blocks = cluster.children
        .filter((c) => c.id === 0xA3 || c.id === 0xA0)
        .map((blockNode) => {
          const inner = blockNode.id === 0xA0
            ? blockNode.children.find((c) => c.id === 0xA1) : blockNode;
          const track = bytes[inner.dataStart] & 0x7F;
          let timecode = bytes[inner.dataStart + 1] * 256 + bytes[inner.dataStart + 2];
          if (timecode >= 32768) timecode -= 65536;
          return {track, timecode, group: blockNode.id === 0xA0,
            payload: bytes.subarray(inner.dataStart + 4, inner.end)};
        });
      return {timestamp, blocks};
    });
  return {trackEntries, clusters,
    blocks: clusters.flatMap((cluster) => cluster.blocks.map((block) => ({
      ...block, absoluteTicks: cluster.timestamp + block.timecode
    })))};
}

// --------------------------------------------------------------- fixtures
const OPUS_PRIVATE = payloadOf('OpusHead', 19, 0);
// Muxed: video track 1 + audio track 2, 3 clusters x 1s, audio block
// every 100ms interleaved with video. In cluster 0 the first two audio
// blocks are byte-contiguous (no video between) to prove range merging.
function muxedFixture({codec = 'A_OPUS', makeCues, includeSeekHead = true} = {}) {
  const clusterDefs = [0, 1, 2].map((clusterIndex) => {
    const blocks = [];
    for (let i = 0; i < 10; i += 1) {
      if (!(clusterIndex === 0 && i === 1)) {
        blocks.push({track: 1, timecode: i * 100, keyframe: i === 0,
          payload: payloadOf(`V${clusterIndex}${i}`, 48, 0xEE)});
      }
      blocks.push({track: 2, timecode: i * 100, group: i % 5 === 4,
        payload: payloadOf(`A${clusterIndex}${i}`, 20, 0x61)});
    }
    return {timestamp: clusterIndex * 1000, blocks};
  });
  return buildWebm({
    trackDefs: [
      {number: 1, type: 1, codec: 'V_VP9'},
      {number: 2, type: 2, codec, codecPrivate: OPUS_PRIVATE}
    ],
    clusterDefs, durationTicks: 3000, includeSeekHead,
    makeCues: makeCues === undefined ? (({clusters}) => clusters.flatMap((cluster, clusterIndex) =>
      cluster.blocks.filter((block) => block.track === 2).map((block) => ({
        ticks: cluster.timestamp + block.timecode, track: 2,
        clusterIndex, blockIndex: block.blockIndex
      })))) : makeCues
  });
}
const videoRanges = (fixture) => fixture.blocks
  .filter((block) => block.track === 1).map((block) => [block.start, block.end]);
const videoFrameRanges = (fixture) => fixture.blocks
  .filter((block) => block.track === 1).map((block) => [block.frameStart, block.frameEnd]);

// ------------------------------------------------------------------- tests
test('muxed WebM with dense audio cues demuxes audio blocks only', async () => {
  const fixture = muxedFixture();
  const {fetchImpl, calls, groqFiles} = mockFetch(fixture.bytes);
  const probe = await probeDirectMedia(MEDIA_URL, {fetchImpl});
  assert.equal(probe.container, 'webm');
  assert.equal(probe.codec, 'A_OPUS');
  assert.equal(probe.hasVideoTrack, true);
  assert.equal(probe.demux, 'webm-cue-audio-blocks');
  assert.equal(probe.indexedAudioBlocks, 30);
  assert.equal(probe.duration, 3);
  assertNoOverlap(calls, videoRanges(fixture), 'probe touched a video block');

  const result = await prepareDirectExact({
    url: MEDIA_URL, groqKey: 'test', geminiKey: '', targetLanguage: 'en', fetchImpl
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.cues.map((cue) => [cue.start, cue.source]), [[0.1, 'hello']]);
  assert.equal(groqFiles.length, 1);
  const chunk = summarizeChunk(groqFiles[0]);
  assert.deepEqual(chunk.trackEntries, [{number: 2, type: 2, codec: 'A_OPUS'}]);
  assert.equal(chunk.blocks.length, 30);
  assert.ok(chunk.blocks.every((block) => block.track === 2));
  assert.deepEqual(chunk.blocks.map((block) => block.absoluteTicks),
    Array.from({length: 30}, (_, i) => i * 100));
  assert.deepEqual(chunk.blocks.map((block) =>
    new TextDecoder().decode(block.payload.subarray(0, 3))),
    [0, 1, 2].flatMap((c) => Array.from({length: 10}, (_, i) => `A${c}${i}`)));
  assert.ok(chunk.blocks.some((block) => block.group), 'BlockGroup preserved');
  assert.ok(!groqFiles[0].includes(0xEE), 'video payload byte in rebuilt chunk');
  // The wire rule: no requested range ever overlapped a video block.
  assertNoOverlap(calls, videoRanges(fixture), 'fetch touched a video block');
  // Contiguous audio blocks merged into one exact range request.
  const audio = fixture.blocks.filter((block) => block.track === 2);
  assert.ok(calls.some((call) => call.start === audio[0].start &&
    call.end === audio[1].end - 1), 'contiguous audio blocks not merged');
});

test('muxed WebM accepts A_VORBIS and A_AAC audio tracks', async () => {
  for (const codec of ['A_VORBIS', 'A_AAC']) {
    const fixture = muxedFixture({codec});
    const {fetchImpl, calls} = mockFetch(fixture.bytes);
    const probe = await probeDirectMedia(MEDIA_URL, {fetchImpl});
    assert.equal(probe.codec, codec);
    assert.equal(probe.demux, 'webm-cue-audio-blocks');
    assertNoOverlap(calls, videoRanges(fixture), `${codec} probe touched video`);
  }
});

test('sparse cluster cues refuse as muxed_webm, metadata only', async () => {
  const fixture = muxedFixture({
    makeCues: ({clusters}) => clusters.map((cluster, clusterIndex) => ({
      ticks: cluster.timestamp, track: 2, clusterIndex,
      blockIndex: cluster.blocks.find((block) => block.track === 2).blockIndex
    }))
  });
  const {fetchImpl, calls} = mockFetch(fixture.bytes);
  await assert.rejects(probeDirectMedia(MEDIA_URL, {fetchImpl}),
    (error) => error.code === 'muxed_webm' && error.fallback === true);
  assertOnlyMetadata(calls, fixture.metadataRanges);
});

test('video-only cues and a gappy audio index refuse as muxed_webm', async () => {
  const videoCues = muxedFixture({
    makeCues: ({clusters}) => clusters.flatMap((cluster, clusterIndex) =>
      cluster.blocks.filter((block) => block.track === 1).map((block) => ({
        ticks: cluster.timestamp + block.timecode, track: 1,
        clusterIndex, blockIndex: block.blockIndex
      })))
  });
  const a = mockFetch(videoCues.bytes);
  await assert.rejects(probeDirectMedia(MEDIA_URL, {fetchImpl: a.fetchImpl}),
    (error) => error.code === 'muxed_webm');
  assertOnlyMetadata(a.calls, videoCues.metadataRanges);

  // Dense except a 1.1s hole in the middle: completeness unprovable.
  const gappy = muxedFixture({
    makeCues: ({clusters}) => clusters.flatMap((cluster, clusterIndex) =>
      cluster.blocks.filter((block) => block.track === 2)
        .map((block) => ({ticks: cluster.timestamp + block.timecode, track: 2,
          clusterIndex, blockIndex: block.blockIndex}))
        .filter((cue) => cue.ticks < 1000 || cue.ticks >= 2000))
  });
  const b = mockFetch(gappy.bytes);
  await assert.rejects(probeDirectMedia(MEDIA_URL, {fetchImpl: b.fetchImpl}),
    (error) => error.code === 'muxed_webm');
  assertOnlyMetadata(b.calls, gappy.metadataRanges);
});

test('cues without CueRelativePosition refuse (cluster/block-number only)', async () => {
  for (const extra of [{relative: false}, {relative: false, blockNumber: true}]) {
    const fixture = muxedFixture({
      makeCues: ({clusters}) => clusters.flatMap((cluster, clusterIndex) =>
        cluster.blocks.filter((block) => block.track === 2).map((block) => ({
          ticks: cluster.timestamp + block.timecode, track: 2,
          clusterIndex, blockIndex: block.blockIndex, ...extra
        })))
    });
    const {fetchImpl, calls} = mockFetch(fixture.bytes);
    await assert.rejects(probeDirectMedia(MEDIA_URL, {fetchImpl}),
      (error) => error.code === 'muxed_webm');
    assertOnlyMetadata(calls, fixture.metadataRanges);
  }
});

test('muxed WebM without cues refuses after a header-only walk', async () => {
  const fixture = muxedFixture({makeCues: null, includeSeekHead: false});
  const {fetchImpl, calls} = mockFetch(fixture.bytes);
  await assert.rejects(probeDirectMedia(MEDIA_URL, {fetchImpl}),
    (error) => error.code === 'muxed_webm');
  // Cluster headers may be probed; no block element byte may be fetched.
  assertNoOverlap(calls, fixture.blocks.map((b) => [b.start, b.end]),
    'walk touched a block');
});

test('a cue pointing at a video block refuses without fetching frame bytes', async () => {
  const fixture = muxedFixture({
    makeCues: ({clusters}) => clusters.flatMap((cluster, clusterIndex) =>
      cluster.blocks.filter((block) => block.track === 2).map((block) => ({
        ticks: cluster.timestamp + block.timecode, track: 2,
        clusterIndex,
        // First cue lies: it points at the first video block instead.
        blockIndex: clusterIndex === 0 && block.timecode === 0
          ? cluster.blocks.find((b) => b.track === 1).blockIndex
          : block.blockIndex
      })))
  });
  const {fetchImpl, calls} = mockFetch(fixture.bytes);
  await assert.rejects(probeDirectMedia(MEDIA_URL, {fetchImpl}),
    (error) => error.code === 'muxed_webm');
  assertNoOverlap(calls, videoFrameRanges(fixture), 'fetched video frame bytes');
});

test('multi-audio WebM isolates the default track via dense cues', async () => {
  const clusterDefs = [0, 1].map((clusterIndex) => ({
    timestamp: clusterIndex * 1000,
    blocks: Array.from({length: 10}, (_, i) => [
      {track: 2, timecode: i * 100, payload: payloadOf(`EN${clusterIndex}${i}`, 20)},
      {track: 3, timecode: i * 100, payload: payloadOf(`HI${clusterIndex}${i}`, 20, 0xEE)}
    ]).flat()
  }));
  const fixture = buildWebm({
    trackDefs: [
      {number: 2, type: 2, codec: 'A_OPUS', codecPrivate: OPUS_PRIVATE},
      {number: 3, type: 2, codec: 'A_OPUS', isDefault: false, codecPrivate: OPUS_PRIVATE}
    ],
    clusterDefs, durationTicks: 2000,
    makeCues: ({clusters}) => clusters.flatMap((cluster, clusterIndex) =>
      cluster.blocks.filter((block) => block.track === 2).map((block) => ({
        ticks: cluster.timestamp + block.timecode, track: 2,
        clusterIndex, blockIndex: block.blockIndex
      })))
  });
  const {fetchImpl, calls, groqFiles} = mockFetch(fixture.bytes);
  const probe = await probeDirectMedia(MEDIA_URL, {fetchImpl});
  assert.equal(probe.hasVideoTrack, false);
  assert.equal(probe.demux, 'webm-cue-audio-blocks');
  const result = await prepareDirectExact({
    url: MEDIA_URL, groqKey: 'test', geminiKey: '', targetLanguage: 'en', fetchImpl
  });
  assert.equal(result.ok, true);
  const chunk = summarizeChunk(groqFiles[0]);
  assert.deepEqual(chunk.trackEntries.map((entry) => entry.number), [2]);
  assert.equal(chunk.blocks.length, 20);
  assert.ok(chunk.blocks.every((block) => block.track === 2));
  assertNoOverlap(calls, fixture.blocks.filter((b) => b.track === 3)
    .map((b) => [b.start, b.end]), 'fetched the other audio track');
});

test('audio-only WebM chunks by time via cues, timestamps rebased', async () => {
  const clusterDefs = Array.from({length: 20}, (_, i) => ({
    timestamp: i * 10_000,
    blocks: [{track: 1, timecode: 0, payload: payloadOf(`C${i}`, 20)}]
  }));
  const fixture = buildWebm({
    trackDefs: [{number: 1, type: 2, codec: 'A_OPUS', codecPrivate: OPUS_PRIVATE}],
    clusterDefs, durationTicks: 200_000,
    makeCues: ({clusters}) => clusters.map((cluster, clusterIndex) => ({
      ticks: cluster.timestamp, track: 1, clusterIndex, blockIndex: 0
    }))
  });
  const {fetchImpl, groqFiles} = mockFetch(fixture.bytes, {
    groqSegments: (call) => call === 0
      ? [{start: 1, end: 2, text: 'first'}]
      : [{start: 15, end: 16, text: 'second'}]
  });
  const probe = await probeDirectMedia(MEDIA_URL, {fetchImpl});
  assert.equal(probe.demux, 'webm-clusters');
  assert.equal(probe.duration, 200);
  const result = await prepareDirectExact({
    url: MEDIA_URL, groqKey: 'test', geminiKey: '', targetLanguage: 'en', fetchImpl
  });
  assert.equal(result.chunks.length, 2);
  assert.deepEqual(result.cues.map((cue) => [cue.start, cue.source]),
    [[1, 'first'], [125, 'second']]);
  assert.equal(groqFiles.length, 2);
  const first = summarizeChunk(groqFiles[0]);
  const second = summarizeChunk(groqFiles[1]);
  assert.deepEqual(first.clusters.map((cluster) => cluster.timestamp),
    Array.from({length: 13}, (_, i) => i * 10_000)); // 0s..120s (overlap incl.)
  assert.deepEqual(second.clusters.map((cluster) => cluster.timestamp),
    Array.from({length: 9}, (_, i) => i * 10_000)); // 110s rebased to 0
  assert.deepEqual(second.blocks.map((block) =>
    new TextDecoder().decode(block.payload.subarray(0, 3)).trim()),
    ['C11', 'C12', 'C13', 'C14', 'C15', 'C16', 'C17', 'C18', 'C19']);
});

test('audio-only WebM without cues walks clusters; subtitle blocks dropped', async () => {
  const clusterDefs = [0, 1].map((clusterIndex) => ({
    timestamp: clusterIndex * 1000,
    blocks: [
      {track: 1, timecode: 0, payload: payloadOf(`A${clusterIndex}`, 20)},
      {track: 2, timecode: 0, payload: payloadOf(`SUB${clusterIndex}`, 20, 0xEE)},
      {track: 1, timecode: 500, payload: payloadOf(`B${clusterIndex}`, 20)}
    ]
  }));
  const fixture = buildWebm({
    trackDefs: [
      {number: 1, type: 2, codec: 'A_OPUS', codecPrivate: OPUS_PRIVATE},
      {number: 2, type: 17, codec: 'S_TEXT/UTF8', isDefault: false}
    ],
    clusterDefs, durationTicks: 2000, makeCues: null, includeSeekHead: false
  });
  const {fetchImpl, groqFiles} = mockFetch(fixture.bytes);
  const probe = await probeDirectMedia(MEDIA_URL, {fetchImpl});
  assert.equal(probe.demux, 'webm-clusters');
  assert.equal(probe.hasVideoTrack, false);
  const result = await prepareDirectExact({
    url: MEDIA_URL, groqKey: 'test', geminiKey: '', targetLanguage: 'en', fetchImpl
  });
  assert.equal(result.ok, true);
  const chunk = summarizeChunk(groqFiles[0]);
  assert.deepEqual(chunk.trackEntries.map((entry) => entry.number), [1]);
  assert.equal(chunk.blocks.length, 4);
  assert.ok(chunk.blocks.every((block) => block.track === 1));
  assert.ok(!groqFiles[0].includes(0xEE), 'subtitle payload in rebuilt chunk');
});

test('a server ignoring Range aborts before downloading the file', async () => {
  const fixture = muxedFixture();
  const {fetchImpl, calls} = mockFetch(fixture.bytes, {rangeSupported: false});
  await assert.rejects(probeDirectMedia(MEDIA_URL, {fetchImpl}),
    (error) => error.code === 'range_unsupported');
  assert.equal(calls.length, 1);
});
