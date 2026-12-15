// Node tests for the muxed HLS audio-extraction rung (exact-hls.js
// allowMuxed/muxedOnly): lowest muxed variant, TS PES demux and fMP4
// trak/traf/mdat strip discarding video, encrypted/unknown refusal,
// Whisper-ready chunks. Synthetic fixtures + mock fetch only.
// Run: node --test exact-hls-muxed.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseMasterPlaylist, selectAudioRendition, downloadExactHlsAudio,
  transmuxTsAudio, stripMuxedFmp4Init, stripMuxedFmp4Segment,
  extractMuxedFmp4Audio, sniffContainer
} from './exact-hls.js';

// ------------------------------------------------------------- box helpers
const u8 = (...v) => new Uint8Array(v);
const u16 = (v) => u8((v >> 8) & 255, v & 255);
const u32 = (v) => u8((v >>> 24) & 255, (v >>> 16) & 255,
  (v >>> 8) & 255, v & 255);
const ascii = (s) => new Uint8Array([...s].map((c) => c.charCodeAt(0)));
const concat = (parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
};
const box = (type, ...parts) => {
  const body = concat(parts);
  return concat([u32(body.length + 8), ascii(type), body]);
};
const fullBox = (type, version, flags, ...parts) =>
  box(type, u8(version, (flags >> 16) & 255, (flags >> 8) & 255,
    flags & 255), ...parts);
const contains = (bytes, needle) => {
  const n = typeof needle === 'string' ? ascii(needle) : needle;
  outer: for (let i = 0; i + n.length <= bytes.length; i++) {
    for (let j = 0; j < n.length; j++) {
      if (bytes[i + j] !== n[j]) continue outer;
    }
    return true;
  }
  return false;
};
// Minimal box walk for assertions: [{type, start, body, end}]
function boxes(bytes, start = 0, end = bytes.length) {
  const out = [];
  let pos = start;
  while (pos + 8 <= end) {
    const size = new DataView(bytes.buffer, bytes.byteOffset + pos, 4)
      .getUint32(0);
    out.push({
      type: String.fromCharCode(...bytes.subarray(pos + 4, pos + 8)),
      start: pos, body: pos + 8, end: pos + size
    });
    pos += size;
  }
  return out;
}
const child = (bytes, parent, type) =>
  boxes(bytes, parent.body, parent.end).find((b) => b.type === type);
const u32at = (bytes, off) =>
  new DataView(bytes.buffer, bytes.byteOffset + off, 4).getUint32(0);
const i32at = (bytes, off) =>
  new DataView(bytes.buffer, bytes.byteOffset + off, 4).getInt32(0);

// ------------------------------------------------------------ fMP4 fixture
// Muxed init: video trak (id 1, avc1) first, audio trak (id 2, mp4a),
// trex for both. Audio sample bytes are 0x61-filled, video 0x56-filled.
function makeMuxedInit({
  audioCodec = 'mp4a', encryptedAudio = false, pssh = false,
  withAudio = true, withVideo = true
} = {}) {
  const trak = (handler, entry, id, timescale) => box('trak',
    fullBox('tkhd', 0, 1, u32(0), u32(0), u32(id), u32(0), u32(0),
      new Uint8Array(52)),
    box('mdia',
      fullBox('mdhd', 0, 0, u32(0), u32(0), u32(timescale), u32(0),
        u16(0x55c4), u16(0)),
      fullBox('hdlr', 0, 0, u32(0), ascii(handler),
        u32(0), u32(0), u32(0), ascii('handler\0')),
      box('minf',
        handler === 'soun'
          ? fullBox('smhd', 0, 0, u16(0), u16(0))
          : fullBox('vmhd', 0, 1, u16(0), u16(0), u16(0), u16(0)),
        box('stbl', fullBox('stsd', 0, 0, u32(1), entry)))));
  const audioEntry = box(encryptedAudio ? 'enca' : audioCodec,
    new Uint8Array(28),
    encryptedAudio
      ? box('sinf', box('frma', ascii('mp4a')))
      : box('esds', u32(0), u8(3, 0x80, 0x80, 0x80, 0x22)));
  const videoEntry = box('avc1', new Uint8Array(78));
  return concat([
    box('ftyp', ascii('iso6'), u32(1), ascii('iso6'), ascii('dash')),
    ...(pssh ? [fullBox('pssh', 0, 0, new Uint8Array(16), u32(0))] : []),
    box('moov',
      fullBox('mvhd', 0, 0, u32(0), u32(0), u32(1000), u32(0),
        new Uint8Array(80)),
      ...(withVideo ? [trak('vide', videoEntry, 1, 90000)] : []),
      ...(withAudio ? [trak('soun', audioEntry, 2, 48000)] : []),
      box('mvex',
        fullBox('trex', 0, 0, u32(1), u32(1), u32(3000), u32(0), u32(0)),
        fullBox('trex', 0, 0, u32(2), u32(1), u32(1024), u32(0), u32(0))))
  ]);
}

// Muxed media segment: styp + moof(video traf, audio traf) + mdat with
// samples laid out in traf order. trun carries duration+size, and a
// data-offset relative to the moof unless withDataOffset is false.
function makeMuxedSegment({
  decodeTime = 0, audioSizes = [10, 12], videoSizes = [100, 90],
  withDataOffset = true, sencAudio = false, audioFirst = false
} = {}) {
  const audioSamples = audioSizes.map((size, i) =>
    new Uint8Array(size).fill(0x61 + i));
  const videoSamples = videoSizes.map((size) =>
    new Uint8Array(size).fill(0x56));
  const trafFor = (trackId, sizes, duration, senc = false) => {
    const flags = (withDataOffset ? 0x000001 : 0) | 0x000100 | 0x000200;
    const trun = fullBox('trun', 0, flags, u32(sizes.length),
      ...(withDataOffset ? [u32(0)] : []), // data-offset placeholder
      ...sizes.flatMap((size) => [u32(duration), u32(size)]));
    return box('traf',
      fullBox('tfhd', 0, 0x020000, u32(trackId)),
      fullBox('tfdt', 0, 0, u32(decodeTime)),
      ...(senc ? [fullBox('senc', 0, 0, u32(0))] : []),
      trun);
  };
  const videoTraf = trafFor(1, videoSizes, 3000);
  const audioTraf = trafFor(2, audioSizes, 1024, sencAudio);
  const trafOrder = audioFirst
    ? [audioTraf, videoTraf] : [videoTraf, audioTraf];
  const payloadOrder = audioFirst
    ? [...audioSamples, ...videoSamples]
    : [...videoSamples, ...audioSamples];
  const moof = new Uint8Array(box('moof',
    fullBox('mfhd', 0, 0, u32(1)), ...trafOrder));
  if (withDataOffset) {
    // Patch each trun data-offset (moof-relative) now moof size is known.
    const payloadBefore = audioFirst
      ? [0, audioSizes.reduce((a, b) => a + b, 0)]
      : [0, videoSizes.reduce((a, b) => a + b, 0)];
    const moofBox = boxes(moof)[0];
    boxes(moof, moofBox.body, moofBox.end)
      .filter((b) => b.type === 'traf')
      .forEach((traf, i) => {
        const trun = child(moof, traf, 'trun');
        const offset = moof.length + 8 + payloadBefore[i];
        moof.set(u32(offset), trun.body + 8); // vf + count, then offset
      });
  }
  return concat([
    box('styp', ascii('msdh'), u32(0), ascii('msdh'), ascii('msix')),
    moof,
    box('mdat', ...payloadOrder)
  ]);
}

// -------------------------------------------------------------- TS fixture
function adtsFrame(payloadByte = 0x61, payloadLength = 20) {
  const frameLength = 7 + payloadLength;
  const h = new Uint8Array(7);
  h[0] = 0xff; h[1] = 0xf1;
  h[2] = (1 << 6) | (4 << 2) | ((2 >> 2) & 1); // LC, 44100Hz, stereo
  h[3] = ((2 & 3) << 6) | ((frameLength >> 11) & 3);
  h[4] = (frameLength >> 3) & 255;
  h[5] = ((frameLength & 7) << 5) | 0x1f;
  h[6] = 0xfc;
  return concat([h, new Uint8Array(payloadLength).fill(payloadByte)]);
}

const ccByPid = new Map();
function tsPackets(pid, payload, {section = false} = {}) {
  const packets = [];
  let rest = payload;
  let first = true;
  while (rest.length || first) {
    const packet = new Uint8Array(188).fill(0xff);
    const cc = (ccByPid.get(pid) || 0) & 0x0f;
    ccByPid.set(pid, cc + 1);
    packet[0] = 0x47;
    packet[1] = (first ? 0x40 : 0) | ((pid >> 8) & 0x1f);
    packet[2] = pid & 255;
    const body = section && first ? concat([u8(0), rest]) : rest;
    const take = Math.min(body.length, 184);
    if (take === 184) {
      packet[3] = 0x10 | cc; // payload only
      packet.set(body.subarray(0, 184), 4);
    } else {
      const adaptationLength = 183 - take;
      packet[3] = 0x30 | cc; // adaptation + payload
      packet[4] = adaptationLength;
      if (adaptationLength > 0) packet[5] = 0; // flags, then stuffing
      packet.set(body.subarray(0, take), 4 + 1 + adaptationLength);
    }
    packets.push(packet);
    rest = section && first
      ? new Uint8Array(0) : rest.subarray(Math.min(rest.length, 184));
    first = false;
    if (!rest.length) break;
  }
  return packets;
}

function pes(streamId, payload) {
  const header = concat([
    u8(0, 0, 1, streamId),
    u16(3 + payload.length), // PES_packet_length (after this field)
    u8(0x80, 0x00, 0x00)      // flags, no PTS/DTS, header_data_length 0
  ]);
  return concat([header, payload]);
}

// Muxed TS: PAT + PMT (H.264 video pid 0x101, AAC audio pid 0x102) +
// video PES (0x56-filled) + audio PES (ADTS frames).
function makeMuxedTs({audioFrames = 43} = {}) {
  ccByPid.clear();
  const patBody = u8(0x00, 0x01, 0xc1, 0x00, 0x00,
    0x00, 0x01, 0xe1, 0x00, 0, 0, 0, 0);
  const pat = concat([u8(0x00, 0xb0, patBody.length), patBody]);
  const pmtBody = u8(0x00, 0x01, 0xc1, 0x00, 0x00,
    0xe1, 0x01, 0xf0, 0x00,                 // PCR pid, program info len
    0x1b, 0xe1, 0x01, 0xf0, 0x00,           // H.264 video pid 0x101
    0x0f, 0xe1, 0x02, 0xf0, 0x00,           // AAC-ADTS audio pid 0x102
    0, 0, 0, 0);
  const pmt = concat([u8(0x02, 0xb0, pmtBody.length), pmtBody]);
  const audioPayload = concat(
    Array.from({length: audioFrames}, () => adtsFrame()));
  return concat([
    ...tsPackets(0, pat, {section: true}),
    ...tsPackets(0x100, pmt, {section: true}),
    ...tsPackets(0x101, pes(0xe0, new Uint8Array(400).fill(0x56))),
    ...tsPackets(0x102, pes(0xc0, audioPayload))
  ]);
}

// ------------------------------------------------------------- mock fetch
function mockFetch(routes) {
  const fetched = [];
  const fetchFn = async (url) => {
    const key = String(url);
    fetched.push(key);
    const body = routes[key];
    if (body === undefined) {
      return {ok: false, status: 404, url: key,
        text: async () => '', arrayBuffer: async () => new ArrayBuffer(0)};
    }
    const bytes = typeof body === 'string'
      ? new TextEncoder().encode(body) : body;
    return {ok: true, status: 200, url: key,
      text: async () => new TextDecoder().decode(bytes),
      arrayBuffer: async () => bytes.buffer.slice(
        bytes.byteOffset, bytes.byteOffset + bytes.byteLength)};
  };
  return {fetchFn, fetched};
}

// ------------------------------------------------------------------- tests
test('selectAudioRendition: muxedOnly forces lowest true-muxed variant', () => {
  const master = parseMasterPlaylist(`#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Audio",LANGUAGE="ja",URI="audio.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=200000,CODECS="avc1.640028,mp4a.40.2",AUDIO="aud"
video-only.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2000000,CODECS="avc1.640028,mp4a.40.2"
muxed-high.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=400000,CODECS="avc1.42c01e,mp4a.40.2"
muxed-low.m3u8
`, 'https://cdn.example.com/master.m3u8');
  // Pure rung still prefers the separate audio rendition.
  assert.equal(selectAudioRendition(master, {}).kind, 'audio-rendition');
  assert.equal(selectAudioRendition(master, {allowMuxed: true}).kind,
    'audio-rendition');
  // Muxed rung: lowest true-muxed variant, not the cheaper AUDIO-group
  // (video-only) variant and not the separate rendition.
  const muxed = selectAudioRendition(master, {muxedOnly: true});
  assert.equal(muxed.kind, 'muxed-variant');
  assert.equal(muxed.uri, 'https://cdn.example.com/muxed-low.m3u8');
});

test('selectAudioRendition: muxedOnly with no muxed variant is coded', () => {
  const master = parseMasterPlaylist(`#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Audio",URI="audio.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=128000,CODECS="mp4a.40.2"
audio-variant.m3u8
`, 'https://cdn.example.com/master.m3u8');
  assert.throws(() => selectAudioRendition(master, {muxedOnly: true}),
    (err) => err.code === 'no_muxed_variant');
  // Pure rung on a muxed-only master still refuses as muxed_only.
  const muxedMaster = parseMasterPlaylist(`#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=400000,CODECS="avc1.42c01e,mp4a.40.2"
muxed.m3u8
`, 'https://cdn.example.com/master.m3u8');
  assert.throws(() => selectAudioRendition(muxedMaster, {}),
    (err) => err.code === 'muxed_only');
  assert.equal(selectAudioRendition(muxedMaster, {allowMuxed: true}).kind,
    'muxed-variant');
});

test('fMP4 init strip: video trak/trex removed, audio kept', () => {
  const init = makeMuxedInit();
  assert.equal(sniffContainer(init).hasVideo, true);
  const stripped = stripMuxedFmp4Init(init);
  assert.equal(stripped.audioTrackId, 2);
  assert.equal(stripped.codec, 'mp4a');
  assert.equal(stripped.hasVideo, true);
  assert.deepEqual(stripped.videoTrackIds, [1]);
  assert.deepEqual(stripped.discardedTrackIds, [1]);
  const sniff = sniffContainer(stripped.bytes);
  assert.deepEqual([sniff.hasVideo, sniff.hasAudio], [false, true]);
  assert.equal(contains(stripped.bytes, 'avc1'), false);
  assert.equal(contains(stripped.bytes, 'mp4a'), true);
  const moov = boxes(stripped.bytes).find((b) => b.type === 'moov');
  const traks = boxes(stripped.bytes, moov.body, moov.end)
    .filter((b) => b.type === 'trak');
  assert.equal(traks.length, 1);
  const mvex = child(stripped.bytes, moov, 'mvex');
  const trexs = boxes(stripped.bytes, mvex.body, mvex.end)
    .filter((b) => b.type === 'trex');
  assert.equal(trexs.length, 1);
  assert.equal(u32at(stripped.bytes, trexs[0].body + 4), 2);
});

test('fMP4 segment strip: audio traf only, mdat rebuilt, trun offset fixed', () => {
  const info = stripMuxedFmp4Init(makeMuxedInit());
  const segment = makeMuxedSegment();
  const stripped = stripMuxedFmp4Segment(segment, info);
  assert.equal(stripped.hasAudio, true);
  assert.equal(stripped.sampleCount, 2);
  assert.equal(stripped.audioSampleBytes, 22);
  assert.ok(stripped.discardedBytes > 190);
  // No video sample bytes survive.
  assert.equal(contains(stripped.bytes, new Uint8Array(16).fill(0x56)),
    false);
  const top = boxes(stripped.bytes);
  assert.deepEqual(top.map((b) => b.type), ['styp', 'moof', 'mdat']);
  const moof = top[1];
  const trafs = boxes(stripped.bytes, moof.body, moof.end)
    .filter((b) => b.type === 'traf');
  assert.equal(trafs.length, 1);
  const tfhd = child(stripped.bytes, trafs[0], 'tfhd');
  assert.equal(u32at(stripped.bytes, tfhd.body + 4), 2); // audio track
  const trun = child(stripped.bytes, trafs[0], 'trun');
  const dataOffset = i32at(stripped.bytes, trun.body + 8);
  // data-offset is moof-relative and lands on the audio samples.
  const sampleStart = moof.start + dataOffset;
  assert.equal(sampleStart, top[2].body);
  assert.deepEqual(
    [...stripped.bytes.subarray(sampleStart, sampleStart + 22)],
    [...new Uint8Array(10).fill(0x61), ...new Uint8Array(12).fill(0x62)]);
});

test('fMP4 segment strip: implicit layout (no trun data-offset)', () => {
  const info = stripMuxedFmp4Init(makeMuxedInit());
  const stripped = stripMuxedFmp4Segment(
    makeMuxedSegment({withDataOffset: false}), info);
  assert.equal(stripped.sampleCount, 2);
  const top = boxes(stripped.bytes);
  const mdat = top.find((b) => b.type === 'mdat');
  assert.deepEqual(
    [...stripped.bytes.subarray(mdat.body, mdat.end)],
    [...new Uint8Array(10).fill(0x61), ...new Uint8Array(12).fill(0x62)]);
  // Rebuilt trun gained a data-offset pointing at the mdat payload.
  const moof = top.find((b) => b.type === 'moof');
  const traf = boxes(stripped.bytes, moof.body, moof.end)
    .find((b) => b.type === 'traf');
  const trun = child(stripped.bytes, traf, 'trun');
  assert.equal(moof.start + i32at(stripped.bytes, trun.body + 8), mdat.body);
});

test('fMP4 extraction: encrypted / unknown / no-audio / no-init refuse', () => {
  assert.throws(() => stripMuxedFmp4Init(makeMuxedInit({encryptedAudio: true})),
    (err) => err.code === 'muxed_fmp4_encrypted');
  assert.throws(() => stripMuxedFmp4Init(makeMuxedInit({audioCodec: 'xxxx'})),
    (err) => err.code === 'muxed_fmp4_unsupported');
  assert.throws(() => stripMuxedFmp4Init(makeMuxedInit({withAudio: false})),
    (err) => err.code === 'muxed_fmp4_no_audio');
  const info = stripMuxedFmp4Init(makeMuxedInit());
  assert.throws(
    () => stripMuxedFmp4Segment(makeMuxedSegment({sencAudio: true}), info),
    (err) => err.code === 'muxed_fmp4_encrypted');
  assert.throws(() => stripMuxedFmp4Segment(makeMuxedSegment(), null),
    (err) => err.code === 'muxed_fmp4_no_init');
  // pssh alone (video DRM) with clear audio: dropped, extraction works.
  const withPssh = extractMuxedFmp4Audio(
    makeMuxedInit({pssh: true}), [makeMuxedSegment()]);
  assert.equal(contains(withPssh.bytes, 'pssh'), false);
  assert.equal(withPssh.whisperReady, true);
});

test('extractMuxedFmp4Audio: init + segments, Whisper-ready, video gone', () => {
  const result = extractMuxedFmp4Audio(makeMuxedInit(), [
    makeMuxedSegment({decodeTime: 0}),
    makeMuxedSegment({decodeTime: 48000, audioFirst: true})
  ]);
  assert.equal(result.whisperReady, true);
  assert.equal(result.extension, 'm4a');
  assert.equal(result.sampleCount, 4);
  assert.ok(result.discardedBytes > 380);
  assert.equal(contains(result.bytes, 'avc1'), false);
  assert.equal(contains(result.bytes, new Uint8Array(16).fill(0x56)), false);
  assert.equal(sniffContainer(result.bytes).hasVideo, false);
  // Embedded init (no separate init segment) also works.
  const embedded = extractMuxedFmp4Audio(null, [
    concat([makeMuxedInit(), makeMuxedSegment()]),
    makeMuxedSegment({decodeTime: 48000})
  ]);
  assert.equal(embedded.sampleCount, 4);
  assert.equal(contains(embedded.bytes, 'avc1'), false);
});

test('TS muxed: demux keeps AAC audio only, refuses without allowMuxed', () => {
  const ts = makeMuxedTs();
  assert.throws(() => transmuxTsAudio(ts, {}),
    (err) => err.code === 'video_track_present');
  const result = transmuxTsAudio(ts, {allowMuxed: true});
  assert.equal(result.hasVideo, true);
  assert.equal(result.whisperReady, true);
  assert.equal(result.extension, 'm4a');
  assert.equal(result.codec, 'aac');
  assert.equal(contains(result.bytes, new Uint8Array(16).fill(0x56)), false);
});

test('download muxed fMP4: lowest variant, stripped Whisper-ready chunk', async () => {
  const master = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Audio",URI="audio.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=2000000,CODECS="avc1.640028,mp4a.40.2"
muxed-high.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=400000,CODECS="avc1.42c01e,mp4a.40.2"
muxed-low.m3u8
`;
  const media = `#EXTM3U
#EXT-X-TARGETDURATION:6
#EXT-X-MAP:URI="init.mp4"
#EXTINF:6.0,
seg0.m4s
#EXTINF:6.0,
seg1.m4s
#EXT-X-ENDLIST
`;
  const {fetchFn, fetched} = mockFetch({
    'https://cdn.example.com/master.m3u8': master,
    'https://cdn.example.com/muxed-low.m3u8': media,
    'https://cdn.example.com/init.mp4': makeMuxedInit(),
    'https://cdn.example.com/seg0.m4s': makeMuxedSegment(),
    'https://cdn.example.com/seg1.m4s':
      makeMuxedSegment({decodeTime: 288000})
  });
  const result = await downloadExactHlsAudio(
    'https://cdn.example.com/master.m3u8',
    {fetch: fetchFn, allowMuxed: true, muxedOnly: true});
  assert.equal(result.source.muxed, true);
  assert.equal(result.source.rendition.kind, 'muxed-variant');
  assert.ok(!fetched.some((u) => u.includes('muxed-high')));
  assert.ok(!fetched.some((u) => u.includes('audio.m3u8')));
  assert.equal(result.chunks.length, 1);
  const chunk = result.chunks[0];
  assert.equal(chunk.whisperReady, true);
  assert.equal(chunk.extension, 'm4a');
  assert.ok(chunk.muxedExtraction.discardedBytes > 380);
  assert.ok(chunk.sourceByteLength > chunk.byteLength);
  const bytes = new Uint8Array(await chunk.blob.arrayBuffer());
  assert.equal(contains(bytes, 'avc1'), false);
  assert.equal(contains(bytes, new Uint8Array(16).fill(0x56)), false);
  assert.equal(sniffContainer(bytes).hasVideo, false);
  assert.ok(result.stats.discardedBytes > 380);
});

test('download muxed TS: chunk is audio-only M4A', async () => {
  const master = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=400000,CODECS="avc1.42c01e,mp4a.40.2"
muxed.m3u8
`;
  const media = `#EXTM3U
#EXT-X-TARGETDURATION:1
#EXTINF:1.0,
seg0.ts
#EXTINF:1.0,
seg1.ts
#EXT-X-ENDLIST
`;
  const {fetchFn} = mockFetch({
    'https://cdn.example.com/master.m3u8': master,
    'https://cdn.example.com/muxed.m3u8': media,
    'https://cdn.example.com/seg0.ts': makeMuxedTs(),
    'https://cdn.example.com/seg1.ts': makeMuxedTs()
  });
  const result = await downloadExactHlsAudio(
    'https://cdn.example.com/master.m3u8',
    {fetch: fetchFn, allowMuxed: true, muxedOnly: true});
  assert.equal(result.source.muxed, true);
  assert.equal(result.chunks.length, 1);
  const chunk = result.chunks[0];
  assert.equal(chunk.whisperReady, true);
  assert.equal(chunk.extension, 'm4a');
  const bytes = new Uint8Array(await chunk.blob.arrayBuffer());
  assert.equal(contains(bytes, new Uint8Array(16).fill(0x56)), false);
});

test('download muxed fMP4 encrypted: refuses in preflight, no segment fetch', async () => {
  const master = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=400000,CODECS="avc1.42c01e,mp4a.40.2"
muxed.m3u8
`;
  const media = `#EXTM3U
#EXT-X-TARGETDURATION:6
#EXT-X-MAP:URI="init.mp4"
#EXTINF:6.0,
seg0.m4s
#EXT-X-ENDLIST
`;
  const {fetchFn, fetched} = mockFetch({
    'https://cdn.example.com/master.m3u8': master,
    'https://cdn.example.com/muxed.m3u8': media,
    'https://cdn.example.com/init.mp4': makeMuxedInit({encryptedAudio: true}),
    'https://cdn.example.com/seg0.m4s': makeMuxedSegment()
  });
  await assert.rejects(
    downloadExactHlsAudio('https://cdn.example.com/master.m3u8',
      {fetch: fetchFn, allowMuxed: true, muxedOnly: true}),
    (err) => err.code === 'muxed_fmp4_encrypted');
  assert.ok(!fetched.some((u) => u.includes('seg0')));
});

test('disguised fake-PNG TS headers with non-188 per-segment offsets demux cleanly', async () => {
  const pngPrefix = (len) => {
    const out = new Uint8Array(len).fill(0xaa);
    out.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
    return out;
  };
  const seg0 = concat([pngPrefix(77), makeMuxedTs()]);
  const seg1 = concat([pngPrefix(131), makeMuxedTs()]);
  const sniff = sniffContainer(seg0);
  assert.equal(sniff.container, 'ts');
  assert.equal(sniff.hasVideo, true);
  assert.equal(sniff.hasAudio, true);
  const media = `#EXTM3U
#EXT-X-PLAYLIST-TYPE:VOD
#EXT-X-TARGETDURATION:1
#EXTINF:1.0,
seg0.png
#EXTINF:1.0,
seg1.jpg
`;
  const {fetchFn} = mockFetch({
    'https://cdn.example.com/vod.m3u8': media,
    'https://cdn.example.com/seg0.png': seg0,
    'https://cdn.example.com/seg1.jpg': seg1
  });
  const result = await downloadExactHlsAudio(
    'https://cdn.example.com/vod.m3u8',
    {fetch: fetchFn, allowMuxed: true});
  assert.equal(result.chunks.length, 1);
  assert.equal(result.chunks[0].extension, 'm4a');
  assert.equal(result.chunks[0].whisperReady, true);
  const outBytes = new Uint8Array(await result.chunks[0].blob.arrayBuffer());
  assert.equal(contains(outBytes, new Uint8Array(16).fill(0x56)), false);
});

test('download muxed HLS: fails over to next variant when lowest variant preflight fails', async () => {
  const master = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=200000,CODECS="avc1.42c01e,mp4a.40.2"
broken.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=500000,CODECS="avc1.42c01e,mp4a.40.2"
good.m3u8
`;
  const media = `#EXTM3U
#EXT-X-TARGETDURATION:2
#EXTINF:2.0,
seg0.ts
#EXT-X-ENDLIST
`;
  const {fetchFn} = mockFetch({
    'https://cdn.example.com/master.m3u8': master,
    'https://cdn.example.com/good.m3u8': media,
    'https://cdn.example.com/seg0.ts': makeMuxedTs()
  });
  const result = await downloadExactHlsAudio(
    'https://cdn.example.com/master.m3u8',
    {fetch: fetchFn, allowMuxed: true, muxedOnly: true});
  assert.equal(result.source.mediaPlaylistUrl, 'https://cdn.example.com/good.m3u8');
  assert.equal(result.chunks.length, 1);
  assert.equal(result.chunks[0].whisperReady, true);
});

test('download HLS: case-insensitive Identity KEYFORMAT and allowDvr window pass', async () => {
  const media = `#EXTM3U
#EXT-X-TARGETDURATION:30
#EXT-X-KEY:METHOD=AES-128,URI="https://cdn.example.com/k.bin",KEYFORMAT="Identity",IV=0x00000000000000000000000000000001
#EXTINF:35.0,
s0.ts
#EXTINF:35.0,
s1.ts
`;
  const rawTs = makeMuxedTs();
  const webcrypto = globalThis.crypto;
  const keyBytes = new Uint8Array(16).fill(0x42);
  const cryptoKey = await webcrypto.subtle.importKey('raw', keyBytes, 'AES-CBC', false, ['encrypt']);
  const iv = new Uint8Array(16);
  iv[15] = 1;
  const enc = new Uint8Array(await webcrypto.subtle.encrypt({name: 'AES-CBC', iv}, cryptoKey, rawTs));
  const {fetchFn} = mockFetch({
    'https://cdn.example.com/live.m3u8': media,
    'https://cdn.example.com/k.bin': keyBytes,
    'https://cdn.example.com/s0.ts': enc,
    'https://cdn.example.com/s1.ts': enc
  });
  const result = await downloadExactHlsAudio(
    'https://cdn.example.com/live.m3u8',
    {fetch: fetchFn, allowMuxed: true, allowDvr: true});
  assert.equal(result.chunks.length, 1);
  assert.equal(result.chunks[0].extension, 'm4a');
});
