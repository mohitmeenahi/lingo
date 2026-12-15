// Node tests for MSE appendBuffer capture (mse-capture.js), the bridge
// relay (player-probe-bridge.js) and the fMP4 assembler (exact-mse.js).
// Run: node --test exact-mse.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {
  MseAudioAssembler, parseFmp4Init, parseFmp4Segment, sniffMseSegment,
  splitInitMedia, planMseChunks
} from './exact-mse.js';

// ---------------------------------------------------------- fMP4 fixtures
const u8 = (...v) => new Uint8Array(v);
const u16 = (v) => u8((v >> 8) & 255, v & 255);
const u32 = (v) => u8((v >>> 24) & 255, (v >>> 16) & 255,
  (v >>> 8) & 255, v & 255);
const u64 = (v) => {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, BigInt(v));
  return out;
};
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

function makeInit({
  timescale = 48000, trackId = 1, codec = 'mp4a', handler = 'soun',
  encrypted = false, sinf = false, pssh = false, videoTrak = false,
  trexDefaultDuration = 0, editShiftUnits = 0
} = {}) {
  const entryChildren = [];
  if (sinf) entryChildren.push(box('sinf', box('frma', ascii('mp4a'))));
  else entryChildren.push(box('esds', u32(0), u8(3, 0x80, 0x80, 0x80, 0x22)));
  const entry = box(encrypted ? 'enca' : codec,
    new Uint8Array(28), ...entryChildren);
  const trak = (hdlrType, entryBox, id, ts) => box('trak',
    fullBox('tkhd', 0, 1, u32(0), u32(0), u32(id), u32(0), u32(0),
      new Uint8Array(52)),
    ...(editShiftUnits && hdlrType === 'soun'
      ? [box('edts', fullBox('elst', 0, 0, u32(1),
          u32(editShiftUnits), u32(0xffffffff), u16(1), u16(0)))]
      : []),
    box('mdia',
      fullBox('mdhd', 0, 0, u32(0), u32(0), u32(ts), u32(0), u16(0x55c4),
        u16(0)),
      fullBox('hdlr', 0, 0, u32(0), ascii(hdlrType),
        u32(0), u32(0), u32(0), ascii('handler\0')),
      box('minf',
        fullBox('smhd', 0, 0, u16(0), u16(0)),
        box('stbl', fullBox('stsd', 0, 0, u32(1), entryBox)))));
  const parts = [
    box('ftyp', ascii('isom'), u32(1), ascii('isom'), ascii('iso6')),
    ...(pssh ? [fullBox('pssh', 0, 0, new Uint8Array(16), u32(0))] : []),
    box('moov',
      fullBox('mvhd', 0, 0, u32(0), u32(0), u32(1000), u32(0),
        new Uint8Array(80)),
      trak(handler, entry, trackId, timescale),
      ...(videoTrak
        ? [trak('vide', box('avc1', new Uint8Array(78)), 2, 90000)]
        : []),
      box('mvex', fullBox('trex', 0, 0, u32(trackId), u32(1),
        u32(trexDefaultDuration), u32(0), u32(0))))
  ];
  return concat(parts);
}

// One media segment: styp + moof(tfhd/tfdt/trun) + mdat.
// samples: array of durations in timescale units.
function makeSegment({
  trackId = 1, decodeTime = 0, samples = [48000, 48000], tfdtVersion = 0,
  senc = false, trunDurations = true, payloadByte = 0x61
} = {}) {
  const trunFlags = trunDurations ? 0x000100 : 0;
  const trun = fullBox('trun', 0, trunFlags, u32(samples.length),
    ...(trunDurations ? samples.map((d) => u32(d)) : []));
  const traf = box('traf',
    fullBox('tfhd', 0, 0x020000, u32(trackId)),
    fullBox('tfdt', tfdtVersion, 0,
      tfdtVersion === 1 ? u64(decodeTime) : u32(decodeTime)),
    ...(senc ? [fullBox('senc', 0, 0, u32(0))] : []),
    trun);
  return concat([
    box('styp', ascii('msdh'), u32(0), ascii('msdh'), ascii('msix')),
    box('moof', fullBox('mfhd', 0, 0, u32(1)), traf),
    box('mdat', new Uint8Array(64).fill(payloadByte))
  ]);
}

// 2-second segments at timescale 48000 starting at startSec.
const segAt = (startSec, opts = {}) => makeSegment({
  decodeTime: startSec * 48000, samples: [48000, 48000], ...opts
});
const push = (asm, data, extra = {}) => asm.push({
  sessionId: 's1', bufferId: 1, mime: 'audio/mp4; codecs="mp4a.40.2"',
  timestampOffset: 0, mode: 'segments', data, ...extra
});

// ------------------------------------------------------------- init parse
test('parseFmp4Init: audio track, timescale, codec, trex defaults', () => {
  const init = parseFmp4Init(makeInit({trexDefaultDuration: 1024}));
  assert.equal(init.hasAudio, true);
  assert.equal(init.hasVideo, false);
  assert.equal(init.encrypted, false);
  assert.equal(init.timescale, 48000);
  assert.equal(init.trackId, 1);
  assert.equal(init.codec, 'mp4a');
  assert.equal(init.trex.defaultSampleDuration, 1024);
});

test('parseFmp4Init: enca / sinf / pssh / muxed verdicts', () => {
  assert.equal(parseFmp4Init(makeInit({encrypted: true})).encrypted, true);
  assert.equal(parseFmp4Init(makeInit({sinf: true})).encrypted, true);
  assert.equal(parseFmp4Init(makeInit({pssh: true})).encrypted, true);
  const muxed = parseFmp4Init(makeInit({videoTrak: true}));
  assert.equal(muxed.hasVideo, true);
  assert.equal(muxed.hasAudio, true);
  assert.throws(() => parseFmp4Init(segAt(0)), /No moov/);
});

test('parseFmp4Segment: tfdt v0/v1, trun durations, trex fallback, senc', () => {
  const init = parseFmp4Init(makeInit());
  const seg = parseFmp4Segment(segAt(12), init);
  assert.equal(seg.fragments.length, 1);
  assert.equal(seg.fragments[0].baseDecodeTime, 12 * 48000);
  assert.equal(seg.fragments[0].decodeTimeSec, 12);
  assert.equal(seg.fragments[0].durationSec, 2);

  const v1 = parseFmp4Segment(
    makeSegment({decodeTime: 2 ** 33, tfdtVersion: 1}), init);
  assert.equal(v1.fragments[0].baseDecodeTime, 2 ** 33);

  const trexInit = parseFmp4Init(makeInit({trexDefaultDuration: 24000}));
  const noDur = parseFmp4Segment(
    makeSegment({samples: [0, 0, 0, 0], trunDurations: false}), trexInit);
  assert.equal(noDur.fragments[0].durationSec, 2); // 4 * 24000 / 48000

  const unknown = parseFmp4Segment(
    makeSegment({samples: [0], trunDurations: false}), init);
  assert.equal(unknown.fragments[0].durationSec, null);

  assert.equal(parseFmp4Segment(segAt(0, {senc: true}), init).encrypted,
    true);
});

test('sniff + split: combined init+media append', () => {
  const combined = concat([makeInit(), segAt(0)]);
  const sniff = sniffMseSegment(combined);
  assert.deepEqual(
    [sniff.container, sniff.hasInit, sniff.hasMedia, sniff.handlers],
    ['fmp4', true, true, ['soun']]);
  const {initBytes, mediaBytes} = splitInitMedia(combined);
  assert.equal(parseFmp4Init(initBytes).codec, 'mp4a');
  assert.equal(parseFmp4Segment(mediaBytes).fragments.length, 1);
  assert.equal(sniffMseSegment(u8(0x1a, 0x45, 0xdf, 0xa3, 0)).container,
    'webm');
  assert.equal(sniffMseSegment(u8(1, 2, 3)).container, 'unknown');
});

// ---------------------------------------------------------------- planner
test('planMseChunks: schedule tiling, overlap, gap break', () => {
  const segments = [];
  for (let t = 0; t < 30; t += 2) {
    segments.push({startSec: t, endSec: t + 2, generation: 0});
  }
  segments.push({startSec: 100, endSec: 102, generation: 0});
  const windows = planMseChunks(segments,
    {chunkScheduleSec: [10, 10], overlapSec: 2});
  assert.deepEqual(windows.map((w) => [w.coreStartSec, w.coreEndSec]),
    [[0, 10], [10, 20], [20, 30], [100, 102]]);
  assert.equal(windows[1].startSec, 8);  // 2s overlap before
  assert.equal(windows[1].endSec, 22);   // 2s overlap after
  assert.equal(windows[3].overlapBeforeSec, 0); // gap: no overlap across
});

// -------------------------------------------------------------- assembler
test('assembler: window emits only once core + trailing overlap in hand', () => {
  const chunks = [];
  const asm = new MseAudioAssembler({
    chunkScheduleSec: [10, 10], overlapSec: 2,
    onChunk: (c) => chunks.push(c)
  });
  push(asm, makeInit());
  for (let t = 0; t < 10; t += 2) {
    assert.equal(push(asm, segAt(t)).emitted.length, 0, `t=${t}`);
  }
  const {emitted} = push(asm, segAt(10)); // overlap segment 10-12
  assert.equal(emitted.length, 1);
  const chunk = emitted[0];
  assert.equal(chunk.coreStartSec, 0);
  assert.equal(chunk.coreEndSec, 10);
  assert.equal(chunk.startSec, 0);
  assert.equal(chunk.endSec, 12);
  assert.equal(chunk.overlapAfterSec, 2);
  assert.equal(chunk.whisperReady, true);
  assert.equal(chunk.filename, 'mse-0.m4a');
  // Chunk bytes are standalone: init first, then whole media segments.
  assert.equal(sniffMseSegment(chunk.bytes).hasInit, true);
  assert.ok(chunk.blob.size > 0);
  assert.equal(chunks.length, 1);
});

test('assembler: dedupe, out-of-order fill, gap closes run, flush tail', () => {
  const asm = new MseAudioAssembler(
    {chunkScheduleSec: [10, 10], overlapSec: 2});
  push(asm, makeInit());
  push(asm, segAt(0));
  assert.equal(push(asm, segAt(0)).accepted, false); // duplicate tfdt
  assert.equal(asm.stats.duplicates, 1);
  // Out of order: 6,4,2 then overlap segment.
  for (const t of [6, 4, 2, 8]) push(asm, segAt(t));
  assert.equal(push(asm, segAt(10)).emitted.length, 1);
  // Gap: next run at 100; the 10-12 remainder is below gapEmitMinSec,
  // so it is held (gap may fill) without blocking the later run.
  const gapPush = push(asm, segAt(100));
  assert.equal(gapPush.emitted.length, 0);
  // Flush emits the held remainder (with leading overlap) and the tail.
  const tail = asm.flush();
  assert.equal(tail.length, 2);
  assert.equal(tail[0].coreStartSec, 10);
  assert.equal(tail[0].coreEndSec, 12);
  assert.equal(tail[0].overlapBeforeSec, 2);
  assert.equal(tail[1].coreStartSec, 100);
  assert.equal(tail[1].final, true);
  assert.deepEqual(asm.coverage().emitted,
    [{start: 0, end: 12}, {start: 100, end: 102}]);
});

test('assembler: encrypted / muxed / webm rejected, stream blocked', () => {
  const asm = new MseAudioAssembler({chunkScheduleSec: [10]});
  assert.equal(push(asm, makeInit({encrypted: true})).reason, 'encrypted');
  assert.equal(push(asm, segAt(0)).accepted, false);
  assert.equal(asm.stats.chunksEmitted, 0);

  const muxed = new MseAudioAssembler({chunkScheduleSec: [10]});
  assert.equal(push(muxed, makeInit({videoTrak: true})).reason, 'muxed');

  const senc = new MseAudioAssembler({chunkScheduleSec: [10]});
  push(senc, makeInit());
  assert.equal(push(senc, segAt(0, {senc: true})).reason, 'encrypted');
  assert.equal(senc.flush().length, 0);

  const webm = new MseAudioAssembler({chunkScheduleSec: [10]});
  const ebml = concat([u8(0x1a, 0x45, 0xdf, 0xa3), new Uint8Array(32)]);
  assert.equal(push(webm, ebml, {mime: 'audio/webm'}).reason,
    'container-webm');
});

test('assembler: timestampOffset + edit shift anchor presentation time', () => {
  const asm = new MseAudioAssembler(
    {chunkScheduleSec: [4], overlapSec: 0, startTimeSec: 100});
  push(asm, makeInit({editShiftUnits: 1000})); // 1s empty edit (mvhd ts)
  push(asm, segAt(0), {timestampOffset: 100});
  const {emitted} = push(asm, segAt(2), {timestampOffset: 100});
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].coreStartSec, 101);
  assert.equal(emitted[0].coreEndSec, 105);
  assert.equal(emitted[0].backfill, false);
});

test('assembler: media before init held pending, timed on init arrival', () => {
  const asm = new MseAudioAssembler(
    {chunkScheduleSec: [4], overlapSec: 0});
  assert.equal(push(asm, segAt(0)).reason, 'pending-init');
  push(asm, segAt(2));
  const {emitted} = push(asm, makeInit());
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].coreStartSec, 0);
  assert.equal(emitted[0].coreEndSec, 4);
});

test('assembler: init change splits generation, windows never mix', () => {
  const asm = new MseAudioAssembler(
    {chunkScheduleSec: [10, 10], overlapSec: 0, gapEmitMinSec: 0});
  push(asm, makeInit());
  for (let t = 0; t < 6; t += 2) push(asm, segAt(t));
  // Quality switch: new init (different timescale), segments continue.
  push(asm, makeInit({timescale: 44100}));
  const seg441 = (startSec) => makeSegment({
    decodeTime: startSec * 44100, samples: [44100, 44100]});
  let emitted = [];
  for (let t = 6; t < 16; t += 2) {
    emitted = emitted.concat(push(asm, seg441(t)).emitted);
  }
  emitted = emitted.concat(asm.flush());
  assert.equal(asm.stats.generations, 1);
  assert.deepEqual(emitted.map((c) => [c.coreStartSec, c.coreEndSec,
    c.generation]), [[0, 6, 0], [6, 16, 1]]);
});

test('assembler: base64 payload (bridge shape) and sequence mode', () => {
  const asm = new MseAudioAssembler(
    {chunkScheduleSec: [4], overlapSec: 0});
  const b64 = (bytes) => Buffer.from(bytes).toString('base64');
  push(asm, b64(makeInit()));
  push(asm, b64(segAt(0)));
  const {emitted} = push(asm, b64(segAt(2)));
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].coreEndSec, 4);

  const seq = new MseAudioAssembler(
    {chunkScheduleSec: [4], overlapSec: 0});
  push(seq, makeInit());
  // tfdt garbage in sequence mode: timing is append-order cumulative.
  push(seq, segAt(999), {mode: 'sequence', timestampOffset: 50});
  const seqOut = push(seq, segAt(999), {mode: 'sequence'});
  assert.equal(seqOut.emitted.length, 1);
  assert.equal(seqOut.emitted[0].coreStartSec, 50);
  assert.equal(seqOut.emitted[0].coreEndSec, 54);
});

test('assembler: second buffer ignored by default, promoted on block', () => {
  const asm = new MseAudioAssembler(
    {chunkScheduleSec: [4], overlapSec: 0});
  push(asm, makeInit({encrypted: true}), {bufferId: 1});
  push(asm, makeInit(), {bufferId: 2});
  push(asm, segAt(0), {bufferId: 2});
  const {emitted} = push(asm, segAt(2), {bufferId: 2});
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].bufferId, 2);
});

// --------------------------------------------------- capture hook (vm)
function loadCapture() {
  const listeners = new Map();
  const posted = [];
  class SourceBuffer {
    constructor(mime) {
      this.mime = mime;
      this.timestampOffset = 0;
      this.mode = 'segments';
      this.appended = [];
    }
    appendBuffer(data) {
      if (data?.__throw) throw new Error('quota');
      this.appended.push(data);
    }
    changeType(mime) { this.mime = mime; }
  }
  class MediaSource {
    addSourceBuffer(mime) { return new SourceBuffer(mime); }
  }
  const window = {
    MediaSource, SourceBuffer,
    navigator: {},
    postMessage: (message) => posted.push(message),
    addEventListener: (type, fn) => listeners.set(type, fn),
    removeEventListener: (type) => listeners.delete(type)
  };
  const context = vm.createContext({window, console});
  const realm = vm.runInContext('({ArrayBuffer, Uint8Array})', context);
  vm.runInContext(
    readFileSync(new URL('./mse-capture.js', import.meta.url), 'utf8'),
    context);
  const toRealm = (bytes) => new realm.Uint8Array(bytes).buffer;
  const dispatch = (data) =>
    listeners.get('message')?.({source: window, data});
  const reload = () => vm.runInContext(
    readFileSync(new URL('./mse-capture.js', import.meta.url), 'utf8'),
    context);
  return {window, posted, dispatch, reload, toRealm, SourceBuffer};
}
const segmentsOf = (posted) =>
  posted.filter((m) => m.kind === 'segment');
const statusesOf = (posted) =>
  posted.filter((m) => m.kind === 'status');

test('capture: audio copied+posted, video never, offsets honored', () => {
  const {window, posted, toRealm} = loadCapture();
  const ms = new window.MediaSource();
  const audio = ms.addSourceBuffer('audio/mp4; codecs="mp4a.40.2"');
  const video = ms.addSourceBuffer('video/mp4; codecs="avc1.640028"');
  audio.timestampOffset = 3.5;
  audio.appendBuffer(toRealm(makeInit()));
  audio.appendBuffer(toRealm(segAt(0)));
  video.appendBuffer(toRealm(makeInit({handler: 'vide', codec: 'avc1'})));
  video.appendBuffer(toRealm(segAt(0)));
  const sent = segmentsOf(posted);
  assert.equal(sent.length, 2);
  assert.equal(sent[0].bufferId, sent[1].bufferId);
  assert.equal(sent[1].seq, 1);
  assert.equal(sent[1].timestampOffset, 3.5);
  assert.equal(sent[1].byteLength, segAt(0).length);
  assert.equal(window.__lingoMseCapture.stats().skippedVideo, 2);
});

test('capture: encrypted init and muxed init stop capture; unknown mime sniffed', () => {
  const {window, posted, toRealm} = loadCapture();
  const ms = new window.MediaSource();
  const enc = ms.addSourceBuffer('audio/mp4');
  enc.appendBuffer(toRealm(makeInit({encrypted: true})));
  enc.appendBuffer(toRealm(segAt(0)));
  const muxed = ms.addSourceBuffer('application/octet-stream');
  muxed.appendBuffer(toRealm(makeInit({videoTrak: true})));
  muxed.appendBuffer(toRealm(segAt(0)));
  const unknownAudio = ms.addSourceBuffer('application/octet-stream');
  unknownAudio.appendBuffer(toRealm(segAt(0))); // no init yet: skipped
  unknownAudio.appendBuffer(toRealm(makeInit()));
  unknownAudio.appendBuffer(toRealm(segAt(0)));
  const sent = segmentsOf(posted);
  assert.equal(sent.length, 2); // unknownAudio init + media only
  assert.ok(statusesOf(posted).some((m) => m.event === 'encrypted'));
  assert.ok(statusesOf(posted).some((m) => m.event === 'muxed'));
  const stats = window.__lingoMseCapture.stats();
  assert.equal(stats.skippedUnknownNoInit, 1);
  assert.ok(stats.skippedEncrypted >= 2);
});

test('capture: clear muxed fMP4 (video/mp4;codecs=avc1,mp4a) strips video bytes in-page', () => {
  const {window, posted, toRealm} = loadCapture();
  const ms = new window.MediaSource();
  const mux = ms.addSourceBuffer('video/mp4; codecs="avc1.640028, mp4a.40.2"');
  const initBytes = makeInit({videoTrak: true});
  mux.appendBuffer(toRealm(initBytes));
  // Build muxed segment: audio samples [0xaa x 8] (track 1) + video samples [0xvv x 64] (track 2)
  const audioPayload = u8(0xaa, 0xaa, 0xaa, 0xaa, 0xab, 0xab, 0xab, 0xab);
  const videoPayload = new Uint8Array(64).fill(0x56);
  const trunAudio = fullBox('trun', 0, 0x000300, u32(2), u32(48000), u32(4), u32(48000), u32(4));
  const trafAudio = box('traf', fullBox('tfhd', 0, 0x020000, u32(1)), fullBox('tfdt', 0, 0, u32(0)), trunAudio);
  const trunVideo = fullBox('trun', 0, 0x000300, u32(1), u32(90000), u32(64));
  const trafVideo = box('traf', fullBox('tfhd', 0, 0x020000, u32(2)), fullBox('tfdt', 0, 0, u32(0)), trunVideo);
  const muxSeg = concat([
    box('styp', ascii('msdh'), u32(0), ascii('msdh')),
    box('moof', fullBox('mfhd', 0, 0, u32(1)), trafAudio, trafVideo),
    box('mdat', audioPayload, videoPayload)
  ]);
  mux.appendBuffer(toRealm(muxSeg));

  const sent = segmentsOf(posted);
  assert.equal(sent.length, 2);
  assert.equal(sent[0].mime, 'audio/mp4');
  const parsedInit = parseFmp4Init(new Uint8Array(sent[0].data));
  assert.equal(parsedInit.hasAudio, true);
  assert.equal(parsedInit.hasVideo, false);
  const parsedSeg = parseFmp4Segment(new Uint8Array(sent[1].data), parsedInit);
  assert.equal(parsedSeg.fragments[0].durationSec, 2);
  assert.ok(!new Uint8Array(sent[1].data).includes(0x56)); // zero video bytes transferred
  assert.ok(window.__lingoMseCapture.stats().videoBytesDiscarded >= 64);
});

test('capture: throwing append propagates, dispose = pass-through, cap', () => {
  const {window, posted, dispatch, toRealm} = loadCapture();
  const ms = new window.MediaSource();
  const audio = ms.addSourceBuffer('audio/mp4');
  audio.appendBuffer(toRealm(makeInit()));
  assert.throws(() => audio.appendBuffer({__throw: true}), /quota/);
  assert.equal(segmentsOf(posted).length, 1);
  // Oversized append skipped.
  const big = new Uint8Array(8 * 1024 * 1024 + 1);
  audio.appendBuffer(toRealm(big));
  assert.equal(segmentsOf(posted).length, 1);
  assert.equal(window.__lingoMseCapture.stats().skippedTooLarge, 1);
  // changeType to video stops capture.
  audio.changeType('video/mp4');
  audio.appendBuffer(toRealm(segAt(0)));
  assert.equal(segmentsOf(posted).length, 1);
  // Dispose: hooks pass through, nothing more posted.
  dispatch({__lingo: 'mse-capture-dispose'});
  audio.changeType('audio/mp4');
  audio.appendBuffer(toRealm(segAt(2)));
  assert.equal(segmentsOf(posted).length, 1);
  assert.equal(audio.appended.length, 4); // player always got its data
});

test('capture: dispose then re-inject captures again (Stop -> Start)', () => {
  const {window, posted, dispatch, reload, toRealm} = loadCapture();
  const ms = new window.MediaSource();
  const audio = ms.addSourceBuffer('audio/mp4');
  audio.appendBuffer(toRealm(makeInit()));
  assert.equal(segmentsOf(posted).length, 1);
  dispatch({__lingo: 'mse-capture-dispose'});
  audio.appendBuffer(toRealm(segAt(0)));
  assert.equal(segmentsOf(posted).length, 1);
  // Re-injection on the same page: prototypes are still wrapped by the
  // disposed instance, so wrappers must delegate to the new instance.
  reload();
  const audio2 = ms.addSourceBuffer('audio/mp4');
  audio2.appendBuffer(toRealm(makeInit()));
  audio2.appendBuffer(toRealm(segAt(0)));
  assert.equal(segmentsOf(posted).length, 3);
  assert.notEqual(segmentsOf(posted)[2].sessionId,
    segmentsOf(posted)[0].sessionId);
});

// ------------------------------------------------------ bridge relay (vm)
function loadBridge() {
  const listeners = new Map();
  const posted = [];
  const runtimeSent = [];
  const timers = [];
  const window = {
    postMessage: (message) => posted.push(message),
    addEventListener: (type, fn) => listeners.set(type, fn),
    removeEventListener: (type) => listeners.delete(type)
  };
  const context = vm.createContext({
    window,
    console,
    btoa,
    setTimeout: (fn) => { timers.push(fn); return timers.length; },
    clearTimeout: () => {},
    chrome: {
      runtime: {
        sendMessage: (message) => {
          runtimeSent.push(message);
          return Promise.resolve({ok: true});
        }
      }
    }
  });
  const realm = vm.runInContext('({ArrayBuffer, Uint8Array})', context);
  vm.runInContext(
    readFileSync(new URL('./player-probe-bridge.js', import.meta.url),
      'utf8'),
    context);
  const dispatch = (data) =>
    listeners.get('message')?.({source: window, data});
  return {window, posted, runtimeSent, timers, dispatch, realm};
}

test('bridge: mse segment base64-relayed, forged/oversized dropped', () => {
  const {runtimeSent, dispatch, realm} = loadBridge();
  const bytes = segAt(0);
  dispatch({
    __lingo: 'mse-audio', version: 1, kind: 'segment', sessionId: 's1',
    bufferId: 1, seq: 0, mime: 'audio/mp4', timestampOffset: 0,
    mode: 'segments', byteLength: bytes.length, at: 1,
    data: new realm.Uint8Array(bytes).buffer
  });
  assert.equal(runtimeSent.length, 1);
  assert.equal(runtimeSent[0].type, 'mse-audio-segment');
  assert.deepEqual(
    new Uint8Array(Buffer.from(runtimeSent[0].payload.data, 'base64')),
    bytes);
  // Byte-length lie and non-ArrayBuffer are dropped with a status.
  dispatch({
    __lingo: 'mse-audio', version: 1, kind: 'segment', bufferId: 1,
    seq: 1, byteLength: 999, data: new realm.ArrayBuffer(4)
  });
  dispatch({
    __lingo: 'mse-audio', version: 1, kind: 'segment', bufferId: 1,
    seq: 2, byteLength: 4, data: 'not-a-buffer'
  });
  assert.equal(runtimeSent.filter(
    (m) => m.type === 'mse-audio-segment').length, 1);
  assert.ok(runtimeSent.some((m) =>
    m.type === 'mse-audio-status' && m.payload.event === 'bridge-drop'));
  // Status events forward shape-checked.
  dispatch({
    __lingo: 'mse-audio', version: 1, kind: 'status', sessionId: 's1',
    event: 'encrypted', bufferId: 1, mime: 'audio/mp4', stats: {}
  });
  assert.ok(runtimeSent.some((m) =>
    m.type === 'mse-audio-status' && m.payload.event === 'encrypted'));
});

test('bridge: player-config relay unchanged; dispose stops mse capture', () => {
  const {window, posted, runtimeSent, timers, dispatch} = loadBridge();
  dispatch({
    __lingo: 'player-config', version: 1, entries: [], embeds: [],
    players: [], signals: {mse: true}
  });
  for (const fn of timers.splice(0)) fn();
  assert.equal(runtimeSent.length, 1);
  assert.equal(runtimeSent[0].type, 'player-config');
  window.__lingoPlayerProbeBridge.dispose();
  assert.ok(posted.some((m) => m.__lingo === 'mse-capture-dispose'));
  assert.ok(posted.some((m) => m.__lingo === 'mse-capture-request'));
});
