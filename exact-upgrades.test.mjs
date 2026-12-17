// Targeted unit tests for cross-frame referer preservation, fragmented MP4
// audio-only range extraction, and native companion chunk reassembly.
// Run: node --test exact-upgrades.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {PlayerConfigStore, normalizePlayerPayload} from './player-config.mjs';
import {mergeCandidates, classifySniffedUrl, parseSubtitleCues, isThumbnailSpriteTrack} from './media-sniff.mjs';
import {createRequire} from 'node:module';
import {probeDirectMedia, prepareDirectExact} from './exact-direct.js';
import {
  parseAc3Frames, parseOpusTsFrames, transmuxTsAudio,
  splitAudioContainerBytes, downloadExactHlsAudio
} from './exact-hls.js';
import {downloadExactSegmentAudio} from './exact-segments.js';
import {createFlvAudioDemuxer} from './exact-flv.js';
import {createNativeChunkAssembler, ExactNativeError} from './exact-native.js';

const u8 = (...v) => new Uint8Array(v);
const u16 = (v) => u8((v >> 8) & 255, v & 255);
const u32 = (v) => u8((v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255);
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
const fullBox = (type, v, f, ...parts) =>
  box(type, u8(v, (f >> 16) & 255, (f >> 8) & 255, f & 255), ...parts);

function buildFragmentedMp4Fixture({encrypted = false} = {}) {
  const ftyp = box('ftyp', ascii('isom'), u32(0x200), ascii('isom'), ascii('iso6'), ascii('mp41'));
  const mvhd = fullBox('mvhd', 0, 0,
    u32(0), u32(0), u32(1000), u32(4000),
    u32(0x00010000), u16(0x0100), new Uint8Array(70));
  const vTkhd = fullBox('tkhd', 0, 1,
    u32(0), u32(0), u32(1), u32(0), u32(4000), new Uint8Array(64));
  const vMdhd = fullBox('mdhd', 0, 0, u32(0), u32(0), u32(1000), u32(4000), u32(0));
  const vHdlr = fullBox('hdlr', 0, 0, u32(0), ascii('vide'), new Uint8Array(12), ascii('v\0'));
  const vTrak = box('trak', vTkhd, box('mdia', vMdhd, vHdlr, box('minf', box('stbl'))));

  const aTkhd = fullBox('tkhd', 0, 1,
    u32(0), u32(0), u32(2), u32(0), u32(4000), new Uint8Array(64));
  const aMdhd = fullBox('mdhd', 0, 0, u32(0), u32(0), u32(48000), u32(192000), u32(0));
  const aHdlr = fullBox('hdlr', 0, 0, u32(0), ascii('soun'), new Uint8Array(12), ascii('a\0'));
  const smhd = fullBox('smhd', 0, 0, u32(0));
  const dinf = box('dinf', fullBox('dref', 0, 0, u32(1), fullBox('url ', 0, 1)));
  const entryType = encrypted ? 'enca' : 'mp4a';
  const entryTail = encrypted ? box('sinf') : box('esds', new Uint8Array(12));
  const sampleEntry = box(entryType, new Uint8Array(16), u16(2), u16(16),
    u32(0), u32(48000 * 65536), entryTail);
  const stsd = fullBox('stsd', 0, 0, u32(1), sampleEntry);
  const stbl = box('stbl', stsd,
    fullBox('stts', 0, 0, u32(0)),
    fullBox('stsc', 0, 0, u32(0)),
    fullBox('stsz', 0, 0, u32(0), u32(0)),
    fullBox('stco', 0, 0, u32(0)));
  const aTrak = box('trak', aTkhd, box('mdia', aMdhd, aHdlr, box('minf', smhd, dinf, stbl)));
  const mvex = box('mvex',
    fullBox('trex', 0, 0, u32(1), u32(1), u32(1000), u32(0), u32(0)),
    fullBox('trex', 0, 0, u32(2), u32(1), u32(48000), u32(0), u32(0)));
  const moov = box('moov', mvhd, vTrak, aTrak, mvex);

  const videoPayload = new Uint8Array(2048).fill(0x56);
  const audioSample1 = new Uint8Array(64).fill(0x41);
  const audioSample2 = new Uint8Array(64).fill(0x42);

  // Build moof with default-base-is-moof and explicit trun data_offset pointing past videoPayload.
  const makeMoof = (dataOffsetToAudio) => box('moof',
    fullBox('mfhd', 0, 0, u32(1)),
    box('traf', fullBox('tfhd', 0, 0x020000, u32(1))),
    box('traf',
      fullBox('tfhd', 0, 0x020000, u32(2)),
      fullBox('tfdt', 0, 0, u32(0)),
      fullBox('trun', 0, 0x000301, u32(2), u32(dataOffsetToAudio),
        u32(96000), u32(audioSample1.length),
        u32(96000), u32(audioSample2.length))));

  const moofSize = makeMoof(0).length;
  const moof = makeMoof(moofSize + 8 + videoPayload.length);
  const mdat = box('mdat', videoPayload, audioSample1, audioSample2);
  const file = concat([ftyp, moov, moof, mdat]);
  const videoStart = ftyp.length + moov.length + moofSize + 8;
  const videoEnd = videoStart + videoPayload.length - 1;
  return {file, videoStart, videoEnd};
}

function mockRangeFetch(file) {
  const ranges = [];
  const fetchImpl = async (url, init = {}) => {
    const hdr = init.headers?.Range || init.headers?.range || '';
    const m = /^bytes=(\d+)-(\d*)$/.exec(hdr);
    assert.ok(m, `expected Range header on ${url}, got: ${hdr}`);
    const start = Number(m[1]);
    const end = m[2] ? Math.min(file.length - 1, Number(m[2])) : file.length - 1;
    ranges.push([start, end]);
    return new Response(file.slice(start, end + 1), {
      status: 206,
      headers: {
        'content-type': 'video/mp4',
        'content-range': `bytes ${start}-${end}/${file.length}`
      }
    });
  };
  return {fetchImpl, ranges};
}

test('PlayerConfigStore preserves iframe framePageUrl and mergeCandidates preserves referer', () => {
  const store = new PlayerConfigStore();
  const payload = normalizePlayerPayload({
    __lingo: 'player-config', version: 1,
    pageUrl: 'https://embed.cdn.example/v/123',
    entries: [{url: 'https://stream.cdn.example/master.m3u8', player: 'hlsjs', via: 'manifest', role: 'manifest'}]
  });
  store.record(5, 3, payload);
  const got = store.get(5);
  assert.equal(got.candidates[0].framePageUrl, 'https://embed.cdn.example/v/123');

  const merged = mergeCandidates([
    {url: 'https://stream.cdn.example/sub.vtt', kind: 'subtitle', origin: 'sniffed', referer: 'https://embed.cdn.example/v/123'}
  ], []);
  assert.equal(merged[0].referer, 'https://embed.cdn.example/v/123');
});

test('fragmented MP4 moof walk extracts audio ranges only without touching video mdat', async () => {
  const {file, videoStart, videoEnd} = buildFragmentedMp4Fixture();
  const {fetchImpl: rangeFetch, ranges} = mockRangeFetch(file);
  const uploadedBlobs = [];
  const fetchImpl = async (url, init = {}) => {
    if (String(url).startsWith('https://api.groq.com/')) {
      uploadedBlobs.push(init.body);
      return new Response(JSON.stringify({
        language: 'english',
        segments: [{start: 0.2, end: 2.5, text: 'fragmented audio test'}]
      }), {status: 200, headers: {'content-type': 'application/json'}});
    }
    return rangeFetch(url, init);
  };
  const probed = await probeDirectMedia('https://cdn.example.com/frag.mp4', {fetchImpl});
  assert.equal(probed.demux, 'mp4-fragmented-samples');
  assert.equal(probed.codec, 'mp4a');
  assert.equal(probed.duration, 4);
  const res = await prepareDirectExact({
    url: 'https://cdn.example.com/frag.mp4',
    groqKey: 'test-key-only',
    targetLanguage: 'en',
    fetchImpl
  });
  assert.equal(res.ok, true);
  assert.equal(res.cues.length, 1);
  assert.equal(res.cues[0].source, 'fragmented audio test');
  assert.equal(uploadedBlobs.length, 1);
  for (const [s, e] of ranges) {
    const overlapsVideo = s <= videoEnd && e >= videoStart;
    assert.equal(overlapsVideo, false, `byte range ${s}-${e} overlapped video mdat ${videoStart}-${videoEnd}`);
  }
});

test('encrypted fragmented MP4 refuses before downloading audio samples', async () => {
  const {file} = buildFragmentedMp4Fixture({encrypted: true});
  const {fetchImpl} = mockRangeFetch(file);
  await assert.rejects(
    probeDirectMedia('https://cdn.example.com/enc-frag.mp4', {fetchImpl}),
    (err) => err.code === 'fragmented_mp4_encrypted');
});

test('native chunk assembler reassembles multi-part base64 audio and refuses video MIME', async () => {
  const asm = createNativeChunkAssembler();
  const rawAudio = new Uint8Array([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00]);
  const b64Part0 = Buffer.from(rawAudio.subarray(0, 3)).toString('base64');
  const b64Part1 = Buffer.from(rawAudio.subarray(3)).toString('base64');
  assert.equal(asm.feed({
    type: 'chunk-start', chunkIndex: 0, mimeType: 'audio/mpeg', extension: 'mp3',
    startSec: 0, endSec: 120, coreStartSec: 0, coreEndSec: 120, totalParts: 2
  }), null);
  assert.equal(asm.feed({type: 'chunk-part', chunkIndex: 0, partIndex: 0, dataBase64: b64Part0}), null);
  assert.equal(asm.feed({type: 'chunk-part', chunkIndex: 0, partIndex: 1, dataBase64: b64Part1}), null);
  const chunk = asm.feed({type: 'chunk-end', chunkIndex: 0});
  assert.equal(chunk.whisperReady, true);
  assert.equal(chunk.extension, 'mp3');
  assert.deepEqual(new Uint8Array(await chunk.blob.arrayBuffer()), rawAudio);

  assert.throws(
    () => asm.feed({type: 'chunk-start', chunkIndex: 1, mimeType: 'video/mp4', extension: 'mp4', totalParts: 1}),
    (err) => err instanceof ExactNativeError && err.code === 'exact_video_download_refused');
});

test('Opus-in-TS AU parser & transmuxTsAudio extract raw Opus packets cleanly', () => {
  // Synthetic ETSI TS 103 491 AU framing: [0x7F 0xE0 len payload...]
  const pkt1 = u8(0xf8, 0x11, 0x22, 0x33, 0x44); // TOC 0xf8 => 20ms frame
  const pkt2 = u8(0xf8, 0x55, 0x66, 0x77);
  const pesBody = concat([u8(0x7f, 0xe0, pkt1.length), pkt1, u8(0x7f, 0xe0, pkt2.length), pkt2]);
  const parsed = parseOpusTsFrames(pesBody);
  assert.equal(parsed.packets.length, 2);
  assert.deepEqual(parsed.packets[0], pkt1);
  assert.deepEqual(parsed.packets[1], pkt2);
  assert.ok(parsed.durationSec > 0.03);

  // Build minimal MPEG-TS (PAT -> PMT with 0x06 + reg descriptor "Opus" -> PES PID 0x102)
  const pat = new Uint8Array(188).fill(0xff);
  pat.set([0x47, 0x40, 0x00, 0x10, 0x00, 0x00, 0xb0, 0x0d, 0x00, 0x01, 0xc1, 0x00, 0x00,
    0x00, 0x01, 0xe1, 0x00, 0, 0, 0, 0], 0);
  const pmt = new Uint8Array(188).fill(0xff);
  // PMT entry: stream_type=0x06, pid=0x102, ES_info_length=6 -> desc tag=0x05 len=4 "Opus"
  pmt.set([0x47, 0x41, 0x00, 0x10, 0x00, 0x02, 0xb0, 0x18, 0x00, 0x01, 0xc1, 0x00, 0x00,
    0xe1, 0x02, 0xf0, 0x00, 0x06, 0xe1, 0x02, 0xf0, 0x06, 0x05, 0x04, 0x4f, 0x70, 0x75, 0x73,
    0, 0, 0, 0], 0);
  const pes = concat([u8(0x00, 0x00, 0x01, 0xbd, 0x00, 0x00, 0x80, 0x00, 0x00), pesBody]);
  const tsPkt = new Uint8Array(188).fill(0xff);
  const afLen = 188 - 4 - pes.length - 1;
  tsPkt.set([0x47, 0x41, 0x02, 0x30, afLen, 0x00], 0);
  tsPkt.set(pes, 5 + afLen);

  const rawSegment = concat([pat, pmt, tsPkt]);
  const tx = transmuxTsAudio(rawSegment, {allowMuxed: true, allowOpusPackets: true});
  assert.equal(tx.codec, 'opus');
  assert.equal(tx.outputContainer, 'opus-packets');
  assert.equal(tx.opusPackets.length, 2);
});

test('AC-3-in-TS syncframe parser & transmuxTsAudio wrap ac-3+dac3 M4A', () => {
  // Build valid 48 kHz 192 kbps AC-3 syncframe (frmsizecod=20 -> 384 words = 768 bytes)
  const ac3Frame = new Uint8Array(768);
  ac3Frame[0] = 0x0b;
  ac3Frame[1] = 0x77;
  ac3Frame[4] = (0 << 6) | 20; // fscod=0 (48kHz), frmsizecod=20
  ac3Frame[5] = (8 << 3) | 0;  // bsid=8, bsmod=0
  ac3Frame[6] = 0b01010000;    // acmod=2 (stereo), dsurmod=0, lfeon=0
  const parsed = parseAc3Frames(ac3Frame);
  assert.equal(parsed.frames.length, 1);
  assert.equal(parsed.frames[0].sampleRate, 48000);
  assert.equal(parsed.frames[0].channels, 2);

  // Build MPEG-TS PAT -> PMT (streamType 0x81 AC-3 on PID 0x103) -> 5 TS packets
  const pat = new Uint8Array(188).fill(0xff);
  pat.set([0x47, 0x40, 0x00, 0x10, 0x00, 0x00, 0xb0, 0x0d, 0x00, 0x01, 0xc1, 0x00, 0x00,
    0x00, 0x01, 0xe1, 0x00, 0, 0, 0, 0], 0);
  const pmt = new Uint8Array(188).fill(0xff);
  pmt.set([0x47, 0x41, 0x00, 0x10, 0x00, 0x02, 0xb0, 0x12, 0x00, 0x01, 0xc1, 0x00, 0x00,
    0xe1, 0x03, 0xf0, 0x00, 0x81, 0xe1, 0x03, 0xf0, 0x00, 0, 0, 0, 0], 0);
  const pes = concat([u8(0x00, 0x00, 0x01, 0xbd, 0x00, 0x00, 0x80, 0x00, 0x00), ac3Frame]);
  const packets = [pat, pmt];
  let off = 0;
  let cc = 0;
  while (off < pes.length) {
    const pkt = new Uint8Array(188).fill(0xff);
    const first = off === 0 ? 0x40 : 0x00;
    const take = Math.min(184, pes.length - off);
    if (take < 184) {
      const afLen = 184 - take - 1;
      pkt.set([0x47, first | 0x01, 0x03, 0x30 | (cc & 0x0f), afLen], 0);
      if (afLen > 0) pkt[5] = 0x00;
      pkt.set(pes.subarray(off, off + take), 5 + afLen);
    } else {
      pkt.set([0x47, first | 0x01, 0x03, 0x10 | (cc & 0x0f)], 0);
      pkt.set(pes.subarray(off, off + take), 4);
    }
    packets.push(pkt);
    off += take;
    cc += 1;
  }
  const tx = transmuxTsAudio(concat(packets), {allowMuxed: true});
  assert.equal(tx.codec, 'ac3');
  assert.equal(tx.outputContainer, 'm4a');
  assert.equal(tx.whisperReady, true);
  assert.ok(new TextDecoder('latin1').decode(tx.bytes).includes('dac3'));
});

test('FLV streaming demuxer drops video 0x09 tags and emits M4A audio chunks', async () => {
  const flvTag = (type, tsMs, payload) => {
    const hdr = u8(
      type,
      (payload.length >> 16) & 255, (payload.length >> 8) & 255, payload.length & 255,
      (tsMs >> 16) & 255, (tsMs >> 8) & 255, tsMs & 255, (tsMs >>> 24) & 255,
      0, 0, 0
    );
    const prev = u32(11 + payload.length);
    return concat([hdr, payload, prev]);
  };
  const header = concat([ascii('FLV'), u8(1, 0x05), u32(9), u32(0)]);
  // AAC sequence header (SoundFormat 10, packetType 0, ASC 0x11 0x90 = 48kHz stereo LC)
  const seqHdr = u8((10 << 4) | 0x0f, 0x00, 0x11, 0x90);
  const aacRaw1 = u8((10 << 4) | 0x0f, 0x01, 0x21, 0x10, 0x04, 0x60);
  const aacRaw2 = u8((10 << 4) | 0x0f, 0x01, 0x21, 0x10, 0x04, 0x61);
  const videoJunk = new Uint8Array(512).fill(0x56);
  const stream = concat([
    header,
    flvTag(0x08, 0, seqHdr).subarray(0, 11 + seqHdr.length),
    u32(11 + seqHdr.length),
    flvTag(0x09, 0, videoJunk),
    flvTag(0x08, 20, aacRaw1),
    flvTag(0x09, 33, videoJunk),
    flvTag(0x08, 40, aacRaw2)
  ]);
  const chunks = [];
  const demuxer = createFlvAudioDemuxer({onChunk: (c) => chunks.push(c)});
  // Feed in odd 17-byte network chunks to verify byte-cursor state machine
  for (let i = 0; i < stream.length; i += 17) {
    await demuxer.push(stream.subarray(i, i + 17));
  }
  const st = await demuxer.finish();
  assert.equal(st.videoTagsDiscarded, 2);
  assert.equal(st.videoBytesDiscarded, 1024);
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0].mimeType, 'audio/mp4');
  assert.equal(chunks[0].extension, 'm4a');
  assert.ok(!chunks[0].bytes.includes(0x56));
});

test('page-player-probe discovers inline-script HLS, JSON-LD embedUrl, and og:video meta', () => {
  const posted = [];
  const metaEls = [
    {getAttribute: (k) => (k === 'content' ? 'https://cdn.example.com/meta-stream.m3u8' : '')}
  ];
  const ldEls = [
    {textContent: JSON.stringify({'@type': 'VideoObject', embedUrl: 'https://embed.example.com/v/999', contentUrl: 'https://cdn.example.com/audio-ld.m4a'})}
  ];
  const scriptEls = [
    {textContent: 'window.cfg = { file: "https:\\/\\/cdn.example.com\\/secret\\/master.m3u8?token=abc", sub: "https://cdn.example.com/subs/en.vtt" };'}
  ];
  const iframeEls = [
    {getAttribute: () => 'https://tracker.example/pixel.html', src: 'https://tracker.example/pixel.html', getBoundingClientRect: () => ({width: 1, height: 1})},
    {getAttribute: () => 'https://player.vimeo.com/video/123456789', src: 'https://player.vimeo.com/video/123456789', getBoundingClientRect: () => ({width: 640, height: 360})}
  ];
  const document = {
    documentElement: {},
    querySelectorAll: (sel) => {
      if (sel.includes('meta[')) return metaEls;
      if (sel.includes('application/ld+json')) return ldEls;
      if (sel === 'script:not([src])') return scriptEls;
      if (sel.includes('iframe')) return iframeEls;
      return [];
    }
  };
  const timers = [];
  const window = {
    location: {href: 'https://thirdparty.example/watch/1'},
    document,
    postMessage: (m) => posted.push(m),
    addEventListener: () => {},
    removeEventListener: () => {},
    performance: {getEntriesByType: () => []}
  };
  const ctx = vm.createContext({
    window, document, console, URL, Set, Map,
    MutationObserver: class { observe() {} disconnect() {} },
    setTimeout: (fn) => { timers.push(fn); return timers.length; },
    clearTimeout: () => {}
  });
  vm.runInContext(readFileSync(new URL('./page-player-probe.js', import.meta.url), 'utf8'), ctx);
  for (const fn of [...timers]) { try { fn(); } catch {} }
  const cfg = posted.filter((m) => m?.__lingo === 'player-config').at(-1);
  assert.ok(cfg);
  const urls = cfg.entries.map((e) => e.url);
  assert.ok(urls.includes('https://cdn.example.com/meta-stream.m3u8'));
  assert.ok(urls.includes('https://cdn.example.com/audio-ld.m4a'));
  assert.ok(urls.includes('https://cdn.example.com/secret/master.m3u8?token=abc'));
  assert.ok(urls.includes('https://cdn.example.com/subs/en.vtt'));
  assert.ok(cfg.embeds.includes('https://player.vimeo.com/video/123456789'));
  assert.ok(cfg.embeds.includes('https://embed.example.com/v/999'));
  assert.ok(!cfg.embeds.includes('https://tracker.example/pixel.html'));
});

test('ad-site tiktokcdn image URLs and doubleclick trackers are rejected by sniffer and player-config', () => {
  const adUrl = 'https://p19-ad-site-sign-sg.tiktokcdn.com/ad-site-i18n-sg/202612125d0d311c9ba0564c4892a64e~tplv-d5opwmad15-ttam-origin.image?lk3s=6d71dd51';
  assert.equal(classifySniffedUrl(adUrl, 'application/x-mpegurl'), null);
  assert.equal(classifySniffedUrl('https://googleads.g.doubleclick.net/pagead/ad.m3u8', 'application/x-mpegurl'), null);
  const norm = normalizePlayerPayload({
    __lingo: 'player-config', version: 1, pageUrl: 'https://video.example/watch',
    entries: [
      {url: adUrl, player: 'hlsjs', via: 'fetch', role: 'manifest', type: 'application/x-mpegurl'},
      {url: 'https://cdn.example.com/real/master.m3u8', player: 'hlsjs', via: 'manifest', role: 'manifest'}
    ]
  });
  assert.equal(norm.candidates.length, 1);
  assert.equal(norm.candidates[0].url, 'https://cdn.example.com/real/master.m3u8');
});

test('page-player-probe discovers video inside open shadowRoot', () => {
  const posted = [];
  const shadowVideo = {
    currentSrc: 'https://cdn.example.com/shadow-stream.m3u8',
    src: '',
    dataset: {},
    textTracks: [],
    querySelectorAll: () => []
  };
  const shadowHost = {
    id: 'custom-player',
    shadowRoot: {
      querySelectorAll: (sel) => (sel.includes('video') ? [shadowVideo] : sel === '*' ? [shadowVideo] : [])
    }
  };
  const document = {
    documentElement: {},
    querySelectorAll: (sel) => (sel === '*' ? [shadowHost] : [])
  };
  const timers = [];
  const window = {
    location: {href: 'https://thirdparty.example/shadow'},
    document,
    postMessage: (m) => posted.push(m),
    addEventListener: () => {},
    removeEventListener: () => {},
    performance: {getEntriesByType: () => []}
  };
  const ctx = vm.createContext({
    window, document, console, URL, Set, Map,
    MutationObserver: class { observe() {} disconnect() {} },
    setTimeout: (fn) => { timers.push(fn); return timers.length; },
    clearTimeout: () => {}
  });
  vm.runInContext(readFileSync(new URL('./page-player-probe.js', import.meta.url), 'utf8'), ctx);
  for (const fn of [...timers]) { try { fn(); } catch {} }
  const cfg = posted.filter((m) => m?.__lingo === 'player-config').at(-1);
  assert.ok(cfg?.entries?.some((e) => e.url === 'https://cdn.example.com/shadow-stream.m3u8'));
});

test('storyboard thumbnail sprite VTTs are rejected as subtitle_thumbnail_track while dialogue VTTs pass', () => {
  const require = createRequire(import.meta.url);
  const failover = require('./exact-failover.js');
  const spriteVtt = ['WEBVTT', ''].concat(
    Array.from({length: 100}, (_, i) =>
      `00:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.000 --> 00:${String(Math.floor((i + 1) / 60)).padStart(2, '0')}:${String((i + 1) % 60).padStart(2, '0')}.000\nhttps://cdn.example.com/sprites/thumb_01.jpg#xywh=${(i % 10) * 160},${Math.floor(i / 10) * 90},160,90\n`
    )
  ).join('\n');
  const spriteCues = parseSubtitleCues(spriteVtt);
  assert.equal(spriteCues.length, 100);
  assert.equal(isThumbnailSpriteTrack(spriteCues, 'https://cdn.example.com/thumbs.vtt'), true);

  const imgVtt = 'WEBVTT\n\n00:00:00.000 --> 00:00:10.000\nframe_001.webp\n\n00:00:10.000 --> 00:00:20.000\nframe_002.webp\n';
  assert.equal(isThumbnailSpriteTrack(parseSubtitleCues(imgVtt), 'https://cdn.example.com/thumbs.vtt'), true);

  const realVtt = 'WEBVTT\n\n00:00:01.000 --> 00:00:04.000\nHello, welcome back!\n\n00:00:05.000 --> 00:00:08.000\nCheck sprite.jpg in the folder.\n';
  assert.equal(isThumbnailSpriteTrack(parseSubtitleCues(realVtt), 'https://cdn.example.com/en.vtt'), false);

  assert.equal(failover.isTransient('subtitle_thumbnail_track'), false);
  assert.match(failover.plainReason('subtitle_thumbnail_track'), /thumbnail|storyboard/i);
});

test('background credential readers use apiKey/groqApiKey consistently and offscreen runExactSession has no out-of-scope muxGateTimer', () => {
  const bg = readFileSync(new URL('./background.js', import.meta.url), 'utf8');
  assert.equal(/\bcreds\?\.keys\?\.(?:gemini|groq)\b|\bcredRes\?\.keys\?\.(?:gemini|groq)\b/.test(bg), false);
  assert.match(bg, /creds\?\.keys\?\.groqApiKey/);
  assert.match(bg, /creds\?\.keys\?\.apiKey/);

  const off = readFileSync(new URL('./offscreen.js', import.meta.url), 'utf8');
  const runIdx = off.indexOf('async function runExactSession(');
  assert.ok(runIdx > 0);
  const runBody = off.slice(runIdx);
  assert.equal(/\bmuxGateTimer\b/.test(runBody), false);
});

test('Obsidian Liquid Glass design system, chunk timeline, and dismiss controls are wired across extension UI pages', () => {
  for (const page of ['popup.html', 'session.html', 'options.html']) {
    const html = readFileSync(new URL(`./${page}`, import.meta.url), 'utf8');
    assert.match(html, /obsidian\.css/);
    assert.match(html, /ob-glass/);
    assert.doesNotMatch(html, /skeuomorphic/);
  }
  const sessionHtml = readFileSync(new URL('./session.html', import.meta.url), 'utf8');
  assert.match(sessionHtml, /id="chunksPanel"/);
  assert.match(sessionHtml, /id="chunkGrid"/);
  assert.match(sessionHtml, /id="actionBannerDismiss"/);
  const popupHtml = readFileSync(new URL('./popup.html', import.meta.url), 'utf8');
  assert.match(popupHtml, /id="homeAlertDismiss"/);
  assert.match(popupHtml, /id="homeExactSwitch"/);
  assert.match(popupHtml, /id="exactInfoBtn"/);
  assert.doesNotMatch(popupHtml, /id="customizeView"/);
  assert.match(sessionHtml, /id="sessionExactToggle"/);
});

test('CueStore.cueAt caps frozen overlong cues and handles overlapping cue bounds', () => {
  const require = createRequire(import.meta.url);
  const {CueStore} = require('./exact-engine.js');
  const store = new CueStore([
    {id: 'c1', start: 10, end: 110, source: 'Short sentence.', translated: 'Short sentence.'},
    {id: 'c2', start: 30, end: 36, source: 'Middle overlap.', translated: 'Middle overlap.'},
    {id: 'c3', start: 50, end: 55, source: 'Next cue.', translated: 'Next cue.'}
  ]);
  assert.equal(store.cueAt(12, {shift: 0})?.id, 'c1');
  // Overlong c1 (end=110) must expire well before 25s so captions never freeze permanently.
  assert.equal(store.cueAt(26, {shift: 0}), null);
  assert.equal(store.cueAt(32, {shift: 0})?.id, 'c2');
  assert.equal(store.cueAt(52, {shift: 0})?.id, 'c3');
});

test('pcm24kFromWav resamples non-24kHz stereo WAV and core voice catalog exposes Groq Orpheus + 30 Gemini voices', async () => {
  const core = await import('./core.mjs');
  const {PreciseDubbingPipeline} = await import('./precise-pipeline.mjs');
  assert.equal(core.DEFAULT_SETTINGS.exactPrepEnabled, true);
  assert.deepEqual(core.outputMix(core.DEFAULT_SETTINGS), core.DEFAULT_OUTPUT_MIX);
  const updatedMix = core.updateOutputMix(core.DEFAULT_SETTINGS, {sourceSubtitlesEnabled: true, dubVolume: 0.8});
  assert.equal(core.outputMix(updatedMix).sourceSubtitlesEnabled, true);
  assert.equal(core.outputMix(updatedMix).dubVolume, 0.8);
  assert.ok(core.VOICE_MODELS.includes('groq-orpheus-v1'));
  assert.ok(core.VOICE_MODELS.includes('gemini-2.5-flash-preview-tts'));
  assert.equal(core.GEMINI_VOICE_NAMES.length, 30);
  assert.equal(core.GROQ_ORPHEUS_VOICES.length, 11);

  // Build 48kHz stereo 16-bit WAV (0.1s -> 4800 stereo frames = 19200 data bytes) -> resampled 24kHz mono = 2400 frames = 4800 bytes
  const sr = 48000;
  const frames = 4800;
  const dataBytes = frames * 4;
  const buf = new ArrayBuffer(44 + dataBytes);
  const v = new DataView(buf);
  const wStr = (off, s) => [...s].forEach((c, i) => v.setUint8(off + i, c.charCodeAt(0)));
  wStr(0, 'RIFF'); v.setUint32(4, 36 + dataBytes, true); wStr(8, 'WAVE'); wStr(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 2, true);
  v.setUint32(24, sr, true); v.setUint32(28, sr * 4, true);
  v.setUint16(32, 4, true); v.setUint16(34, 16, true); wStr(36, 'data'); v.setUint32(40, dataBytes, true);
  for (let i = 0; i < frames; i += 1) {
    v.setInt16(44 + i * 4, 4000, true);
    v.setInt16(44 + i * 4 + 2, 4000, true);
  }
  const pcm = core.pcm24kFromWav(new Uint8Array(buf));
  assert.equal(pcm.byteLength, 2400 * 2);

  // Exercise Groq Orpheus synthesis path cleanly via narrateText()
  let calledUrl = '';
  let calledHeaders = null;
  let calledBody = null;
  const fakeWav = new Uint8Array(buf);
  const pipe = new PreciseDubbingPipeline({
    geminiKey: 'AIzaTestKey',
    groqKey: 'gsk_TestKey',
    targetLanguage: 'en',
    voiceName: 'hannah',
    voiceModel: 'groq-orpheus-v1',
    dubEnabled: true,
    onCaption: () => {},
    onDub: () => {},
    onFrontier: () => {},
    onSourceText: () => {},
    onWarning: () => {},
    fetchImpl: async (url, init) => {
      calledUrl = String(url);
      calledHeaders = init?.headers || {};
      calledBody = JSON.parse(init.body);
      return new Response(fakeWav, {status: 200});
    }
  });
  const dub = await pipe.narrateText('Hello friend!');
  assert.equal(calledUrl, 'https://api.groq.com/openai/v1/audio/speech');
  assert.equal(calledHeaders.Authorization, 'Bearer gsk_TestKey');
  assert.deepEqual(calledBody, {
    model: 'canopylabs/orpheus-v1-english',
    voice: 'hannah',
    input: 'Hello friend!',
    response_format: 'wav'
  });
  assert.ok(ArrayBuffer.isView(dub));
  assert.equal(dub.byteLength, 2400 * 2);
  const bg = readFileSync(new URL('./background.js', import.meta.url), 'utf8');
  assert.match(bg, /case 'toggle-exact-prep'|message\.type === 'toggle-exact-prep'/);
  assert.match(bg, /message\.type === 'preview-voice'/);
  // TITAN 2.0: Normal Mode still starts subtitle discovery & Vault without blocking on exactPrepEnabled.
  assert.equal(/if \(!config\?\.exactPrepEnabled\) return;/.test(bg), false);
  assert.match(bg, /if \(!subtitlesEnabled\(config\) && !config\?\.exactPrepEnabled\) return;/);
});

test('exact-embeds unpacks Dean Edwards scripts, atob, Streamtape tokens, nested embeds, and Wyzie subtitles', async () => {
  const {
    unpackPackedScripts,
    decodeEscapedUrls,
    extractCandidatesFromText,
    extractImdbIdFromText,
    resolveEmbedSources,
    lookupWyzieSubtitles
  } = await import('./exact-embeds.js');

  const packedHtml = `<script>eval(function(p,a,c,k,e,d){while(c--)if(k[c])p=p.replace(new RegExp('\\\\b'+c.toString(a)+'\\\\b','g'),k[c]);return p}('0("1://2.3/4/5.6");',10,7,'load|https|cdn|example|hls|master|m3u8'.split('|'),0,{}))</script>`;
  const unpacked = unpackPackedScripts(packedHtml);
  assert.equal(unpacked.length, 1);
  assert.match(unpacked[0], /https:\/\/cdn\.example\/hls\/master\.m3u8/);

  const decoded = decodeEscapedUrls(`const s = atob("aHR0cHM6Ly9tZWRpYS5leGFtcGxlLmNvbS9hdWRpby90cmFjay5tNGE=");`);
  assert.match(decoded, /https:\/\/media\.example\.com\/audio\/track\.m4a/);

  const extracted = extractCandidatesFromText(`
    var cfg = {"hls": "https://cdn.example/live/playlist", "file": "https://cdn.example/subs/en.vtt"};
    document.getElementById('vid').innerHTML = '//streamtape.com/get_video?id=abc' + ('xx&expires=123').substring(2);
    <iframe src="https://embed.example/player/42"></iframe>
  `, 'https://example.com/watch');
  assert.ok(extracted.candidates.some((c) => c.kind === 'subtitle' && c.url === 'https://cdn.example/subs/en.vtt'));
  assert.ok(extracted.candidates.some((c) => c.kind === 'hls' && c.url === 'https://cdn.example/live/playlist'));
  assert.ok(extracted.candidates.some((c) => c.kind === 'direct' && c.url.includes('streamtape.com/get_video?id=abc&expires=123')));
  assert.deepEqual(extracted.embeds, ['https://embed.example/player/42']);

  assert.equal(extractImdbIdFromText('{"imdb_id":"tt1234567"}'), 'tt1234567');

  const resolved = await resolveEmbedSources(['https://outer.example/e/1'], {
    fetchImpl: async (url) => {
      if (url.includes('outer.example')) {
        return new Response('<iframe data-src="https://inner.example/e/2"></iframe>', {
          status: 200, headers: {'content-type': 'text/html'}
        });
      }
      return new Response('var player = {hlsManifestUrl: "https://cdn.example/v.m3u8"};', {
        status: 200, headers: {'content-type': 'text/html'}
      });
    }
  });
  assert.ok(resolved.candidates.some((c) => c.url === 'https://cdn.example/v.m3u8'));

  const subs = await lookupWyzieSubtitles('tt1234567', {
    targetLanguage: 'en',
    fetchImpl: async () => new Response(JSON.stringify([
      {url: 'https://sub.wyzie.ru/1.srt', format: 'srt', language: 'en', isHearingImpaired: false},
      {url: 'https://sub.wyzie.ru/2.srt', format: 'srt', language: 'es', isHearingImpaired: false}
    ]), {status: 200})
  });
  assert.equal(subs.length, 2);
  assert.equal(subs[0].lang, 'en');
});

test('VOICE_CATALOG exposes 41 grouped voices, English caption presets, and Popup direct voice + 5 video scenes', async () => {
  const core = await import('./core.mjs');
  const flatVoices = core.VOICE_CATALOG.flatMap((g) => g.voices);
  assert.equal(flatVoices.length, 41);
  assert.equal(core.CAPTION_PRESETS.some((p) => /Safed|Peela|Halka|Bada|Bina/i.test(p.name)), false);

  const popupHtml = readFileSync(new URL('./popup.html', import.meta.url), 'utf8');
  assert.match(popupHtml, /assets\/look-clean\.jpg/);
  const adapterJs = readFileSync(new URL('./engine-adapter.mjs', import.meta.url), 'utf8');
  const studioJs = readFileSync(new URL('./studio-controller.mjs', import.meta.url), 'utf8');
  assert.match(popupHtml, /assets\/preview\.mp4/);
  assert.match(popupHtml, /id="homeVoiceBtn"/);
  assert.match(popupHtml, /id="homeVoiceSampleBtn"/);
  assert.match(popupHtml, /id="sourceLangLabel">Auto-detect</);
  assert.match(popupHtml, /id="homeVoiceMsg"/);
  assert.match(adapterJs, /pcmBase64ToWavUrl/);
  assert.match(adapterJs, /getCachedVoiceSample/);
  assert.match(studioJs, /Hello! Subtitle preview/);

  const popupCss = readFileSync(new URL('./popup.css', import.meta.url), 'utf8');
  assert.doesNotMatch(popupCss, /#070910/);

  const wavBytes = core.pcmBase64ToWavBytes(btoa('\x01\x00\x02\x00'), 24000);
  assert.equal(wavBytes.length, 48);
  assert.equal(String.fromCharCode(...wavBytes.slice(0, 4)), 'RIFF');
  assert.equal(String.fromCharCode(...wavBytes.slice(8, 12)), 'WAVE');
  assert.equal(core.voiceSampleCacheKey('groq-orpheus-v1', 'troy'), 'v2:groq-orpheus-v1:troy');
});

test('youtube-audio strictly filters audio-only formats, sorts audio/mp4 lowest bitrate first, and omits cookies', async () => {
  const youtube = createRequire(import.meta.url)('./exact-youtube.js');
  let capturedInit = null;
  const result = await youtube.fetchAudioStreams('1E3JfM_6LF4', {
    fetch: async (_url, init) => {
      capturedInit = init;
      return new Response(JSON.stringify({
        videoDetails: {lengthSeconds: '3600'},
        streamingData: {
          adaptiveFormats: [
            {itag: 18, mimeType: 'video/mp4; codecs="avc1"', bitrate: 50000, url: 'https://rr1.googlevideo.com/videoplayback?itag=18'},
            {itag: 251, mimeType: 'audio/webm; codecs="opus"', bitrate: 128000, contentLength: '12000', url: 'https://rr1.googlevideo.com/videoplayback?itag=251'},
            {itag: 140, mimeType: 'audio/mp4; codecs="mp4a.40.2"', bitrate: 129000, contentLength: '14000', url: 'https://rr1.googlevideo.com/videoplayback?itag=140'},
            {itag: 139, mimeType: 'audio/mp4; codecs="mp4a.40.5"', bitrate: 48000, contentLength: '6000', url: 'https://rr1.googlevideo.com/videoplayback?itag=139'},
            {itag: 137, mimeType: 'video/mp4; codecs="avc1"', bitrate: 4000000, url: 'https://rr1.googlevideo.com/videoplayback?itag=137'}
          ]
        }
      }), {status: 200});
    }
  });
  assert.equal(capturedInit?.credentials, 'omit');
  assert.equal(result.durationSeconds, 3600);
  assert.equal(result.streams.length, 3);
  assert.equal(result.streams.some((s) => s.mimeType.includes('video')), false);
  assert.deepEqual(result.streams.map((s) => s.itag), [139, 140, 251]);

  const manifest = JSON.parse(readFileSync(new URL('./manifest.json', import.meta.url), 'utf8'));
  assert.ok(manifest.host_permissions.includes('https://*.youtube.com/*'));
  assert.ok(manifest.host_permissions.includes('https://*.googlevideo.com/*'));
});

test('PreciseDubbingPipeline supports live setVoice switching and narrateText fallback', async () => {
  const {PreciseDubbingPipeline} = await import('./precise-pipeline.mjs');
  const {wavHeader} = await import('./core.mjs');
  const urlsCalled = [];
  const sampleChunk = Buffer.from([0x00, 0x08, 0x00, 0xf8, 0x00, 0x0a, 0x00, 0xf6]);
  const pipe = new PreciseDubbingPipeline({
    geminiKey: 'test-gemini',
    groqKey: 'test-groq',
    targetLanguage: 'en',
    voiceModel: 'gemini-3.8-flash-tts',
    voiceName: 'Sulafat',
    fetchImpl: async (url) => {
      urlsCalled.push(url);
      if (String(url).includes('api.groq.com/openai/v1/audio/speech')) {
        const hdr = Buffer.from(wavHeader(sampleChunk.byteLength, 24000));
        return new Response(Buffer.concat([hdr, sampleChunk]), {status: 200});
      }
      return new Response(JSON.stringify({
        candidates: [{content: {parts: [{inlineData: {data: sampleChunk.toString('base64')}}]}}]
      }), {status: 200});
    }
  });
  const pcm1 = await pipe.narrateText('First sentence.');
  assert.ok(pcm1.byteLength > 0);
  assert.match(urlsCalled[0], /gemini-2\.5-flash-preview-tts/);

  pipe.setVoice('troy', 'groq-orpheus-v1');
  assert.equal(pipe.voiceName, 'troy');
  assert.equal(pipe.voiceModel, 'groq-orpheus-v1');
  const pcm2 = await pipe.narrateText('Second sentence.');
  assert.ok(pcm2.byteLength > 0);
  assert.match(urlsCalled[1], /api\.groq\.com\/openai\/v1\/audio\/speech/);
});

test('audio-only sidx fragmented MP4 probes in <=8 range requests and resumes truncated 206 bodies', async () => {
  const ftyp = box('ftyp', ascii('iso5'), u32(0), ascii('iso5'), ascii('dash'));
  const mvhd = fullBox('mvhd', 0, 0, u32(0), u32(0), u32(1000), u32(4000), u32(0x00010000), u16(0x0100), new Uint8Array(70));
  const tkhd = fullBox('tkhd', 0, 1, u32(0), u32(0), u32(1), u32(0), u32(4000), new Uint8Array(64));
  const mdhd = fullBox('mdhd', 0, 0, u32(0), u32(0), u32(48000), u32(192000), u32(0));
  const hdlr = fullBox('hdlr', 0, 0, u32(0), ascii('soun'), new Uint8Array(12), ascii('a\0'));
  const smhd = fullBox('smhd', 0, 0, u32(0));
  const dinf = box('dinf', fullBox('dref', 0, 0, u32(1), fullBox('url ', 0, 1)));
  const stsd = fullBox('stsd', 0, 0, u32(1), box('mp4a', new Uint8Array(16), u16(2), u16(16), u32(0), u32(48000 * 65536), box('esds', new Uint8Array(12))));
  const stbl = box('stbl', stsd, fullBox('stts', 0, 0, u32(0)), fullBox('stsc', 0, 0, u32(0)), fullBox('stsz', 0, 0, u32(0), u32(0)), fullBox('stco', 0, 0, u32(0)));
  const trak = box('trak', tkhd, box('mdia', mdhd, hdlr, box('minf', smhd, dinf, stbl)));
  const mvex = box('mvex', fullBox('trex', 0, 0, u32(1), u32(1), u32(48000), u32(0), u32(0)));
  const moov = box('moov', mvhd, trak, mvex);

  const mkFrag = (decodeTicks, durTicks, fillByte) => {
    const sample = new Uint8Array(1200).fill(fillByte);
    const makeM = (off) => box('moof',
      fullBox('mfhd', 0, 0, u32(1)),
      box('traf',
        fullBox('tfhd', 0, 0x020000, u32(1)),
        fullBox('tfdt', 0, 0, u32(decodeTicks)),
        fullBox('trun', 0, 0x000301, u32(1), u32(off), u32(durTicks), u32(sample.length))
      )
    );
    const mSz = makeM(0).length;
    return concat([makeM(mSz + 8), box('mdat', sample)]);
  };
  const f1 = mkFrag(0, 96000, 0x41);
  const f2 = mkFrag(96000, 96000, 0x42);
  const sidx = fullBox('sidx', 0, 0,
    u32(1), u32(48000), u32(0), u32(0), u16(0), u16(2),
    u32(f1.length), u32(96000), u32(0x90000000),
    u32(f2.length), u32(96000), u32(0x90000000)
  );
  const file = concat([ftyp, moov, sidx, f1, f2]);

  let rangeCalls = 0;
  let uploadedHeader = '';
  const fetchImpl = async (url, init = {}) => {
    if (String(url).startsWith('https://api.groq.com/')) {
      const f = init.body.get('file');
      uploadedHeader = String.fromCharCode(...new Uint8Array(await f.slice(8, 12).arrayBuffer()));
      return new Response(JSON.stringify({
        language: 'english',
        segments: [{start: 0.1, end: 3.5, text: 'sidx audio ok'}]
      }), {status: 200});
    }
    rangeCalls += 1;
    const m = /^bytes=(\d+)-(\d*)$/.exec(init.headers?.Range || '');
    const start = Number(m[1]);
    const reqEnd = Math.min(file.length - 1, Number(m[2]));
    // Simulate a server truncating large audio bodies at 700 bytes per 206 response
    const capEnd = (reqEnd - start + 1) > 700 ? start + 699 : reqEnd;
    return new Response(file.slice(start, capEnd + 1), {
      status: 206,
      headers: {
        'content-type': 'audio/mp4',
        'content-range': `bytes ${start}-${capEnd}/${file.length}`
      }
    });
  };

  const probe = await probeDirectMedia('https://cdn.example/audio.m4a', {fetchImpl});
  assert.equal(probe.demux, 'mp4-sidx-audio');
  assert.equal(probe.hasVideoTrack, false);
  assert.equal(probe.duration, 4);
  assert.ok(rangeCalls <= 8, `expected <=8 range calls, got ${rangeCalls}`);

  const res = await prepareDirectExact({
    url: 'https://cdn.example/audio.m4a',
    groqKey: 'test-key',
    targetLanguage: 'en',
    fetchImpl
  });
  assert.equal(res.ok, true);
  assert.equal(res.cues.length, 1);
  assert.equal(res.cues[0].source, 'sidx audio ok');
  assert.equal(uploadedHeader, 'M4A ');
});

test('downloadExactDashAudio refuses muxed MPD by default and strips video per segment when allowMuxed=true', async () => {
  const {downloadExactDashAudio} = await import('./exact-dash.js');
  const {file} = buildFragmentedMp4Fixture();
  // Split buildFragmentedMp4Fixture into ftyp+moov init and moof+mdat segment at moof boundary
  const moofIdx = file.indexOf(0x6d); // find 'moof' cleanly via box walk
  let initEnd = 0;
  {
    const dv = new DataView(file.buffer, file.byteOffset, file.byteLength);
    let pos = 0;
    while (pos + 8 <= file.length) {
      const sz = dv.getUint32(pos);
      const t = String.fromCharCode(file[pos + 4], file[pos + 5], file[pos + 6], file[pos + 7]);
      if (t === 'moof') { initEnd = pos; break; }
      pos += sz;
    }
  }
  const initBytes = file.slice(0, initEnd);
  const segBytes = file.slice(initEnd);
  const mpd = `<?xml version="1.0"?>
    <MPD type="static" mediaPresentationDuration="PT4S">
      <Period>
        <AdaptationSet mimeType="video/mp4" codecs="avc1.64001f,mp4a.40.2">
          <SegmentTemplate initialization="init.mp4" media="seg-$Number$.m4s" duration="4" timescale="1" startNumber="1"/>
          <Representation id="mux1" bandwidth="800000" width="1280" height="720"/>
        </AdaptationSet>
      </Period>
    </MPD>`;
  const fetchImpl = async (url) => {
    if (String(url).endsWith('.mpd')) return new Response(mpd, {status: 200});
    if (String(url).endsWith('init.mp4')) return new Response(initBytes, {status: 200});
    if (String(url).endsWith('seg-1.m4s')) return new Response(segBytes, {status: 200});
    return new Response('not found', {status: 404});
  };

  await assert.rejects(
    downloadExactDashAudio('https://cdn.example/manifest.mpd', {fetch: fetchImpl}),
    (err) => err.code === 'no_audio_adaptation_set'
  );

  const ok = await downloadExactDashAudio('https://cdn.example/manifest.mpd', {
    fetch: fetchImpl, allowMuxed: true, keepBlobs: true
  });
  assert.equal(ok.chunks.length, 1);
  assert.equal(ok.chunks[0].whisperReady, true);
  assert.equal(ok.chunks[0].mimeType, 'audio/mp4');
  assert.ok(ok.chunks[0].sourceByteLength > ok.chunks[0].byteLength, 'video bytes stripped and discarded');
});

test('exact-embeds extracts data-hls/data-lazy-src and TMDB IDs for Wyzie lookup', async () => {
  const {extractCandidatesFromText, extractTmdbIdFromText, lookupWyzieSubtitles} = await import('./exact-embeds.js');
  const html = `
    <div data-hls="https://cdn.example/stream/master.m3u8"></div>
    <script>var movie={"tmdb_id":550};</script>
  `;
  const parsed = extractCandidatesFromText(html, 'https://example.com/watch');
  assert.ok(parsed.candidates.some((c) => c.kind === 'hls' && c.url === 'https://cdn.example/stream/master.m3u8'));
  const tmdbId = extractTmdbIdFromText(html);
  assert.equal(tmdbId, '550');

  let requestedUrl = '';
  const subs = await lookupWyzieSubtitles({tmdbId}, {
    targetLanguage: 'en',
    fetchImpl: async (u) => {
      requestedUrl = u;
      return new Response(JSON.stringify([{url: 'https://sub.wyzie.ru/550.vtt', language: 'en', isHearingImpaired: false}]), {status: 200});
    }
  });
  assert.match(requestedUrl, /id=550/);
  assert.equal(subs.length, 1);
});

test('timing supports -3s..+3s manual override (50ms step), Auto default, AI auto-sync, and IndexedDB cache cap is 1,000 files', async () => {
  const core = await import('./core.mjs');
  const norm = core.normalizeSettings({captionStyle: {delayMode: 'manual', delayMs: -3000, autoSync: true}});
  assert.equal(norm.captionStyle.delayMs, -3000);
  assert.equal(norm.captionStyle.autoSync, true);
  assert.equal(core.normalizeSettings({captionStyle: {delayMode: 'manual', delayMs: -9000}}).captionStyle.delayMs, -3000);

  const exactEngine = createRequire(import.meta.url)('./exact-engine.js');
  assert.equal(exactEngine.MAX_CACHE_FILES, 1000);

  const popupHtml = readFileSync(new URL('./popup.html', import.meta.url), 'utf8');
  assert.equal(/id="(?:sesAutoSyncSwitch|setAutoSyncSwitch|setRowSync|setSubSync)"/.test(popupHtml), false);
  assert.match(popupHtml, /id="sesDelaySlider" min="-3000" max="3000"/);
  assert.match(popupHtml, /id="setDelaySlider" min="-3000" max="3000"/);
  assert.doesNotMatch(popupHtml, new RegExp('id="' + 'mode' + 'Segmented"'));
  assert.doesNotMatch(popupHtml, new RegExp('data-mode="' + 'synchro' + 'nized"'));
  assert.match(popupHtml, /id="targetLangBtn"/);
  assert.match(popupHtml, /id="sourceLangLabel">Auto-detect</);
  assert.match(popupHtml, /id="viewSettings"/);
  assert.match(popupHtml, /id="exactTooltip"/);
  assert.equal(core.normalizeSettings({sourceLanguageLabel: 'automatic'}).sourceLanguageLabel, 'automatic');
  assert.equal(core.normalizeSettings({}).sourceLanguageLabel, 'auto');
});

test('splitAudioContainerBytes splits ADTS & AC-3 streams below budget and keepBlobs:false clears outChunks', async () => {
  const mkAdts = (frames, payloadBytes = 300) => {
    const frameLength = 7 + payloadBytes;
    const out = new Uint8Array(frames * frameLength);
    for (let i = 0; i < frames; i++) {
      const at = i * frameLength;
      out[at] = 0xff; out[at + 1] = 0xf1;
      out[at + 2] = (1 << 6) | (4 << 2); // AAC-LC 44.1kHz
      out[at + 3] = (2 << 6) | ((frameLength >> 11) & 3);
      out[at + 4] = (frameLength >> 3) & 255;
      out[at + 5] = ((frameLength & 7) << 5) | 0x1f;
      out[at + 6] = 0xfc;
    }
    return out;
  };
  const adtsBytes = mkAdts(16, 300); // 16 * 307B
  const adtsSlices = splitAudioContainerBytes(adtsBytes, {
    extension: 'aac', mimeType: 'audio/aac',
    maxSliceBytes: 3800, maxUploadBytes: 5600, overlapSec: 0
  });
  assert.ok(Array.isArray(adtsSlices) && adtsSlices.length >= 2, 'ADTS stream must split into >= 2 slices');
  for (let i = 0; i < adtsSlices.length; i++) {
    const s = adtsSlices[i];
    assert.equal(s.mimeType, 'audio/mp4');
    assert.equal(s.extension, 'm4a');
    assert.ok(s.bytes.length > 0 && s.bytes.length <= 5600, `ADTS slice ${i} bytes out of budget: ${s.bytes.length}`);
    const txt = new TextDecoder('latin1').decode(s.bytes);
    assert.ok(txt.includes('ftyp') && txt.includes('moov') && txt.includes('mdat'), 'valid M4A boxes');
    assert.ok(s.coreEndRel > s.coreStartRel);
  }

  const mkAc3Frame = () => {
    const f = new Uint8Array(768);
    f[0] = 0x0b; f[1] = 0x77;
    f[4] = (0 << 6) | 20; // 48kHz 192kbps -> 768 bytes
    f[5] = (8 << 3) | 0;
    f[6] = 0b01010000;
    return f;
  };
  const ac3Bytes = concat(Array.from({length: 8}, mkAc3Frame));
  const ac3Slices = splitAudioContainerBytes(ac3Bytes, {
    extension: 'ac3', mimeType: 'audio/ac3',
    maxSliceBytes: 4200, maxUploadBytes: 6200, overlapSec: 0
  });
  assert.ok(Array.isArray(ac3Slices) && ac3Slices.length >= 2, 'AC-3 stream must split into >= 2 slices');
  for (let i = 0; i < ac3Slices.length; i++) {
    const s = ac3Slices[i];
    assert.equal(s.mimeType, 'audio/mp4');
    assert.equal(s.extension, 'm4a');
    assert.ok(s.bytes.length > 0 && s.bytes.length <= 6200, `AC-3 slice ${i} bytes out of budget: ${s.bytes.length}`);
    const txt = new TextDecoder('latin1').decode(s.bytes);
    assert.ok(txt.includes('ftyp') && txt.includes('dac3') && txt.includes('mdat'), 'valid AC-3 M4A boxes');
  }

  // keepBlobs: false + onChunk clears chunk.blob to null in outChunks for both HLS and segment downloads
  const segBody = mkAdts(86, 20);
  const playlist = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-TARGETDURATION:2',
    '#EXTINF:2.0,', 'https://cdn.example.com/hls/seg-1.aac',
    '#EXTINF:2.0,', 'https://cdn.example.com/hls/seg-2.aac',
    '#EXT-X-ENDLIST'
  ].join('\n');
  const hlsSeenBlobs = [];
  const hlsRes = await downloadExactHlsAudio('https://cdn.example.com/hls/audio.m3u8', {
    fetch: async (u) => {
      if (String(u).endsWith('.m3u8')) return new Response(playlist, {status: 200, headers: {'content-type': 'application/vnd.apple.mpegurl'}});
      return new Response(segBody, {status: 200, headers: {'content-type': 'audio/aac'}});
    },
    keepBlobs: false,
    onChunk: async (c) => { hlsSeenBlobs.push(c.blob); }
  });
  assert.ok(hlsSeenBlobs.length >= 1 && hlsSeenBlobs.every((b) => b instanceof Blob && b.size > 0));
  assert.ok(hlsRes.chunks.length >= 1 && hlsRes.chunks.every((c) => c.blob === null));

  const segObs = [1, 2, 3].map((n) => ({
    url: `https://cdn.example.com/seg/audio-${n}.aac`,
    contentType: 'audio/aac',
    kind: 'segment',
    time: n
  }));
  const segSeenBlobs = [];
  const segRes = await downloadExactSegmentAudio(segObs, {
    durationSec: 6,
    segmentDurationSec: 2,
    fetch: async (u, init = {}) => {
      if (!/audio-[1-3]\.aac$/.test(String(u))) return new Response('', {status: 404});
      if (init.method === 'HEAD') return new Response(null, {status: 200, headers: {'content-type': 'audio/aac', 'content-length': String(segBody.length)}});
      return new Response(segBody, {status: 200, headers: {'content-type': 'audio/aac'}});
    },
    keepBlobs: false,
    onChunk: async (c) => { segSeenBlobs.push(c.blob); }
  });
  assert.ok(segSeenBlobs.length >= 1 && segSeenBlobs.every((b) => b instanceof Blob && b.size > 0));
  assert.ok(segRes.chunks.length >= 1 && segRes.chunks.every((c) => c.blob === null));
});
