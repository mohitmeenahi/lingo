// Before/after cost of SourceBuffer.appendBuffer while a video buffer is known.
// Loads mse-capture.js from this tree and from checkpoint/pre-idle-cutover.
import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {performance} from 'node:perf_hooks';
import vm from 'node:vm';

const N = 3000;
const CHUNK = 256 * 1024;

function loadCapture(source, label) {
  const sandbox = vm.createContext({
    console,
    performance,
    Uint8Array,
    ArrayBuffer,
    DataView,
    TextDecoder,
    Promise,
    Date,
    Math,
    JSON,
    Number,
    String,
    Boolean,
    Object,
    WeakMap,
    WeakSet,
    Map,
    Set,
    Error,
    TypeError,
    parseInt,
    isFinite,
    NaN,
    undefined
  });
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.navigator = {};
  class MediaSource {}
  class SourceBuffer {}
  class ManagedMediaSource {}
  class HTMLMediaElement {}
  sandbox.MediaSource = MediaSource;
  sandbox.SourceBuffer = SourceBuffer;
  sandbox.ManagedMediaSource = ManagedMediaSource;
  sandbox.HTMLMediaElement = HTMLMediaElement;
  MediaSource.prototype.addSourceBuffer = function addSourceBuffer() {
    return new SourceBuffer();
  };
  ManagedMediaSource.prototype.addSourceBuffer = MediaSource.prototype.addSourceBuffer;
  SourceBuffer.prototype.appendBuffer = function appendBuffer() {};
  SourceBuffer.prototype.appendBufferAsync = function appendBufferAsync() {
    return Promise.resolve();
  };
  SourceBuffer.prototype.changeType = function changeType() {};
  vm.runInContext(source, sandbox, {filename: `${label}.js`});
  const media = new sandbox.MediaSource();
  const video = media.addSourceBuffer('video/mp4');
  const audio = media.addSourceBuffer('audio/mp4');
  return {sandbox, video, audio};
}

function timeAppends(buffer, chunk) {
  const start = performance.now();
  for (let i = 0; i < N; i += 1) buffer.appendBuffer(chunk);
  return performance.now() - start;
}

const current = readFileSync(new URL('../mse-capture.js', import.meta.url), 'utf8');
const previous = execFileSync('git', ['show', 'checkpoint/pre-idle-cutover:mse-capture.js'], {
  encoding: 'utf8',
  maxBuffer: 8 * 1024 * 1024
});
const chunk = new Uint8Array(CHUNK);
chunk[4] = 0x66; // not a meaningful box; both paths should reject or skip

const before = loadCapture(previous, 'before');
const after = loadCapture(current, 'after');

// Prime so the video buffer is classified before the timed loop.
before.video.appendBuffer(chunk);
after.video.appendBuffer(chunk);
before.audio.appendBuffer(chunk);
after.audio.appendBuffer(chunk);

const result = {
  appends: N,
  chunkBytes: CHUNK,
  video: {
    beforeMs: Number(timeAppends(before.video, chunk).toFixed(2)),
    afterMs: Number(timeAppends(after.video, chunk).toFixed(2))
  },
  audio: {
    beforeMs: Number(timeAppends(before.audio, chunk).toFixed(2)),
    afterMs: Number(timeAppends(after.audio, chunk).toFixed(2)),
    note: 'Active-session audio still inspects segments. Idle pages no longer install this hook at all.'
  }
};
result.video.deltaMs = Number((result.video.beforeMs - result.video.afterMs).toFixed(2));
result.audio.deltaMs = Number((result.audio.beforeMs - result.audio.afterMs).toFixed(2));
process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
