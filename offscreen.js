import {
  audioChannelVolume,
  audioMessage,
  base64ToBytes,
  captionSegments,
  liveUrl,
  mergeTranscript,
  normalizeSettings,
  outputMix,
  setupMessage,
  srt,
  wavHeader
} from './core.mjs';
import {PreciseDubbingPipeline} from './precise-pipeline.mjs';
import {CaptureStore} from './capture-store.mjs';
import {prepareDirectExact} from './exact-direct.js';
import {downloadExactHlsAudio, downloadExactHlsSubtitles} from './exact-hls.js';
import {resolveProvider} from './exact-providers.js';
import {downloadExactSegmentAudio} from './exact-segments.js';
import {MseAudioAssembler} from './exact-mse.js';
import {downloadExactDashAudio, downloadExactDashSubtitles} from './exact-dash.js';
import {CloneExactRecorder} from './exact-clone.js';
import {parseSubtitleCues} from './media-sniff.mjs';

let stream = null;
let context = null;
let source = null;
let captureNode = null;
let sourceGain = null;
let dubGain = null;
let socket = null;
let config = null;
let apiKey = '';
let groqApiKey = '';
let liveReady = false;
let nextDubTime = 0;
let contextStartedAt = 0;
let sessionStartedAt = 0;
let recorder = null;
let stopping = false;
let reconnecting = false;
let sourceTracker = {partial: '', started: 0};
let translatedTracker = {partial: '', started: 0};
let audioBacklog = [];
let mediaRecorder = null;
let mediaStopPromise = null;
let capturedVideo = null;
let syncChannel = null;
let syncReady = false;
let syncQueue = [];
let players = new Set();
let speech = {active: false, started: 0, silentFor: 0, completed: []};
let captureTimeline = 0;
// Synchronized mode counts samples only from the moment MediaRecorder starts, so
// speech timestamps and the recorded video share the same zero.
let captureOpen = true;
const emptySyncLiveTurn = () => ({
  audio: [],
  source: [],
  translated: [],
  interval: null,
  sourceInterval: null,
  translatedInterval: null,
  audioPublished: false,
  sourcePublished: false,
  translatedPublished: false
});
let syncLiveTurn = emptySyncLiveTurn();
let syncInit = null;
let syncFinal = null;
let syncFrontier = null;
let syncReplay = Promise.resolve();
let syncDubSequence = 0;
let syncDubHistory = [];
let syncCaptionHistory = new Map();
let syncReplayPending = false;
let syncReplayRequestedPosition = null;
let syncReplayRequestedId = null;
let precisePipeline = null;
let delayNode = null;
// Same-tab sync: capture timeline -> media timeline anchor.
let sameTabAnchor = null; // {capture, media}
let sameTabCueQueue = [];
let sameTabMaxRms = 0;
let sameTabSilenceTimer = null;
let sameTabFailed = false;
// Exact rolling-record fallbacks: latest clone / main-media anchor
// (capture -> media), kept so a recorder created at exact-start can
// seed its mapping even though anchoring started before exact did.
let lastCloneAnchor = null; // {capture, media, paused, rate, wallAt}
let lastPcmAnchor = null;   // same shape, low-latency main media
const isSameTab = () => config?.playbackMode === 'synchronized' && config?.sameTabSync === true;
const isLowLatency = () => config?.playbackMode === 'low-latency';
const leadSeconds = () => Math.max(4, Math.min(30, Number(config?.syncLeadSeconds) || 8));
let syncTurnIdleTimer = null;
let syncTurnMaxTimer = null;
let syncClaimedUntil = 0;

const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const RECORDING_PREFIX = 'avorythm-recording-';
const CAPTURE_PREFIX = 'avorythm-capture-';
const SYNC_ARTIFACT_PREFIX = 'avorythm-sync-artifact-';
const RECONNECT_BUFFER_CHUNKS = 1200;
const SYNC_TURN_IDLE_MS = 500;
const SYNC_TURN_MAX_MS = 3000;
const MEDIA_RECORDER_STOP_MS = 10000;
const DUB_OUTPUT_RATE = 24000;
const AUDIBLE_SAMPLE_THRESHOLD = 64;
const VIDEO_BITS_PER_SECOND = 2_200_000; // 540p24: much lighter realtime VP8 encode on M1/8GB
const AUDIO_BITS_PER_SECOND = 96_000;

// A static or slowly changing tab emits very few video frames. Asking for a
// minimum frame rate keeps the recorded WebM free of multi-second holes that the
// player would otherwise treat as an empty buffer.
async function openTabStream(streamId, withVideo) {
  const tab = {chromeMediaSource: 'tab', chromeMediaSourceId: streamId};
  const audio = {mandatory: tab};
  if (!withVideo) return navigator.mediaDevices.getUserMedia({audio, video: false});
  try {
    return await navigator.mediaDevices.getUserMedia({
      audio,
      video: {mandatory: {...tab, maxWidth: 960, maxHeight: 540, minFrameRate: 15, maxFrameRate: 24}}
    });
  } catch (error) {
    if (!['OverconstrainedError', 'TypeError'].includes(error?.name)) throw error;
    return navigator.mediaDevices.getUserMedia({audio, video: {mandatory: tab}});
  }
}

function report(update) {
  return chrome.runtime.sendMessage({target: 'background', type: 'bridge-state', update});
}

function elapsed() {
  return (performance.now() - sessionStartedAt) / 1000;
}

function applyVolumes() {
  if (!context || !sourceGain || !dubGain) return;
  const now = context.currentTime;
  const synchronized = config?.playbackMode === 'synchronized' && !isSameTab();
  const mode = isSameTab() ? 'synchronized' : 'low-latency';
  sourceGain.gain.setTargetAtTime(synchronized ? 0 : audioChannelVolume('original', config, mode), now, 0.02);
  dubGain.gain.setTargetAtTime(synchronized ? 0 : audioChannelVolume('dub', config, mode), now, 0.02);
}

function postSync(message) {
  if (!syncChannel) return;
  if (message.type === 'media-init') syncInit = message;
  else if (message.type === 'media-final') syncFinal = message;
  else if (message.type === 'processing-frontier') syncFrontier = message;
  else if (message.type === 'dub-chunk') {
    if (!message.id) message.id = `dub-${++syncDubSequence}`;
    syncDubHistory.push(message);
  } else if (message.type === 'caption') {
    syncCaptionHistory.set(`${Boolean(message.translated)}:${message.id}`, message);
  }
  if (syncReady) syncChannel.postMessage(message);
  else if (message.type === 'vad') {
    // Live-only envelope at 10/s: never queue it, or it would evict
    // captions/dub from the bounded pre-ready queue.
  } else {
    syncQueue.push(message);
    if (syncQueue.length > 240) syncQueue.shift();
  }
}

function publishSynchronizedCaption(translated, cue) {
  recorder?.addSubtitle(translated, cue);
  if (isSameTab()) {
    // Convert capture-timeline cue to media time for the on-page scheduler.
    if (!sameTabAnchor) { sameTabCueQueue.push({translated, cue}); return; }
    const shift = sameTabAnchor.media - sameTabAnchor.capture;
    chrome.runtime.sendMessage({
      target: 'background', type: 'same-tab-cue', translated,
      cue: {...cue, start: cue.start + shift, end: cue.end + shift}
    }).catch(() => {});
    return;
  }
  // No fixed presentation delay: cues publish at their true timeline position
  // so captions land on the exact spoken moment in the buffered player.
  postSync({type: 'caption', translated, ...cue});
}

function setSameTabAnchor(mediaTime, paused = false, rate = 1) {
  sameTabAnchor = {capture: captureTimeline, media: Number(mediaTime) || 0};
  // Tee to the exact clone recorder (mapping only; never touches the
  // same-tab cue/silence state below).
  lastCloneAnchor = {
    capture: captureTimeline, media: Number(mediaTime) || 0,
    paused: Boolean(paused), rate: Number(rate) || 1, wallAt: Date.now()
  };
  try {
    exactSession?.cloneRecorder?.setAnchor({
      captureTime: captureTimeline, mediaTime: Number(mediaTime) || 0,
      paused: Boolean(paused), rate: Number(rate) || 1
    });
  } catch { /* exact fallback must never break live sync */ }
  sameTabMaxRms = 0;
  const queued = sameTabCueQueue.splice(0);
  for (const item of queued) publishSynchronizedCaption(item.translated, item.cue);
  if (sameTabSilenceTimer !== null) clearTimeout(sameTabSilenceTimer);
  // DRM/silent clone: no audible energy shortly after anchor -> fallback.
  sameTabSilenceTimer = setTimeout(() => {
    if (isSameTab() && !stopping && !sameTabFailed && sameTabMaxRms < 0.0015) {
      sameTabFailed = true;
      chrome.runtime.sendMessage({target: 'background', type: 'same-tab-failed', reason: 'clone_silent'}).catch(() => {});
    }
  }, 6000);
}

// Dub chunk stamped on capture timeline; presentation is leadSeconds later.
function scheduleSameTabDub(data, startCapture) {
  if (!context || !isSameTab()) return;
  const mix = outputMix(config, 'synchronized');
  if (!mix.dubAudioEnabled) return;
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  const samples = new Int16Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.byteLength / 2));
  if (!samples.length) return;
  const delaySec = (startCapture + leadSeconds()) - captureTimeline;
  if (delaySec < -1) return; // already past presentation
  const begins = context.currentTime + Math.max(0.03, delaySec);
  const buffer = context.createBuffer(1, samples.length, DUB_OUTPUT_RATE);
  const channel = buffer.getChannelData(0);
  for (let i = 0; i < samples.length; i += 1) channel[i] = samples[i] / 32768;
  const player = context.createBufferSource();
  player.buffer = buffer;
  player.connect(dubGain);
  players.add(player);
  player.onended = () => players.delete(player);
  if (mix.originalAudioEnabled && mix.autoDuck && sourceGain) {
    const base = audioChannelVolume('original', config, 'synchronized');
    const ends = begins + samples.length / DUB_OUTPUT_RATE;
    sourceGain.gain.cancelScheduledValues(begins);
    sourceGain.gain.setTargetAtTime(base * 0.12, begins, 0.025);
    sourceGain.gain.setTargetAtTime(base, ends, 0.08);
  }
  player.start(begins);
}

async function replaySyncSession(position = 0, replayId = null) {
  if (!syncChannel || !syncInit) return;
  syncReady = false;
  syncQueue.splice(0);
  const init = syncInit;
  const final = syncFinal;
  const frontier = syncFrontier;
  const dubs = syncDubHistory.slice();
  const captionSnapshot = [...syncCaptionHistory.values()];
  const media = await capturedVideo?.snapshot();
  syncChannel.postMessage({
    type: 'session-reset',
    position: Math.max(0, Number(position) || 0),
    duration: capturedVideo?.duration || 0,
    ...(Number.isFinite(Number(replayId)) ? {replayId: Number(replayId)} : {})
  });
  syncChannel.postMessage(init);
  if (media?.size) {
    const sliceBytes=1024*1024;
    for(let offset=0;offset<media.size;offset+=sliceBytes) syncChannel.postMessage({type:'media-chunk',data:media.slice(offset,Math.min(media.size,offset+sliceBytes),media.type)});
  }
  for (const message of dubs) syncChannel.postMessage(message);
  for (const message of captionSnapshot) syncChannel.postMessage(message);
  if (frontier) syncChannel.postMessage(frontier);
  if (final) syncChannel.postMessage(final);
  syncReady = true;
  for (const message of syncQueue.splice(0)) syncChannel.postMessage(message);
}

function openSyncBridge() {
  if (typeof BroadcastChannel !== 'function') throw new Error('synchronized_player_unavailable');
  syncChannel = new BroadcastChannel('avorythm-sync');
  syncChannel.onmessage = ({data}) => {
    if (data?.type !== 'ready') return;
    syncReplayRequestedPosition = Math.max(0, Number(data.position) || 0);
    syncReplayRequestedId = Number.isFinite(Number(data.replayId)) ? Number(data.replayId) : null;
    if (syncReplayPending) return syncReplay;
    syncReplayPending = true;
    syncReplay = syncReplay.then(async () => {
      while (syncReplayRequestedPosition !== null) {
        const position = syncReplayRequestedPosition;
        const replayId = syncReplayRequestedId;
        syncReplayRequestedPosition = null;
        syncReplayRequestedId = null;
        await replaySyncSession(position, replayId);
      }
    }).catch(async (error) => {
      await report({status: 'error', error: error.message});
    }).finally(()=>{syncReplayPending=false;});
    return syncReplay;
  };
  syncChannel.postMessage({type: 'bridge-ready'});
}

async function startMediaBridge() {
  if (!stream?.getVideoTracks().length || typeof MediaRecorder !== 'function') {
    throw new Error('synchronized_player_unavailable');
  }
  openSyncBridge();
  // VP8 first: realtime VP9 at 2.5 Mbps kept only ~55% of 60 fps frames in a
  // local 1080p benchmark, which looked like a low-fps recording. VP8 at a
  // higher bitrate keeps ~90% and is decodable by MSE and the export step.
  const candidates = [
    'video/webm;codecs=vp8,opus',
    'video/webm;codecs=vp9,opus',
    'video/webm'
  ];
  const playable = (type) => MediaRecorder.isTypeSupported(type) &&
    (typeof MediaSource !== 'function' || MediaSource.isTypeSupported?.(type) !== false);
  const mimeType = candidates.find(playable) || candidates.find((type) => MediaRecorder.isTypeSupported(type)) || '';
  mediaRecorder = new MediaRecorder(
    stream,
    mimeType ? {mimeType, videoBitsPerSecond: VIDEO_BITS_PER_SECOND, audioBitsPerSecond: AUDIO_BITS_PER_SECOND} : undefined
  );
  const resolvedType = mediaRecorder.mimeType || mimeType || 'video/webm';
  capturedVideo = await CapturedVideo.create(resolvedType);
  postSync({type: 'media-init', mimeType: resolvedType, bufferSeconds: config.syncBufferSeconds});
  mediaRecorder.ondataavailable = ({data}) => {
    if (!data?.size) return;
    void capturedVideo.append(data, captureTimeline).catch(() => {
      report({status: 'error', error: 'capture_store_write_failed'}).catch(() => {});
    });
    postSync({type: 'media-chunk', data});
    postSync({type: 'media-progress', duration: captureTimeline});
  };
  mediaStopPromise = new Promise((resolve, reject) => {
    mediaRecorder.onstop = resolve;
    mediaRecorder.onerror = () => {
      report({status: 'error', error: 'synchronized_player_failed'}).catch(() => {});
      reject(new Error('synchronized_recorder_failed'));
    };
  });
  mediaRecorder.start(1000); // 1s chunks: half the IPC/OPFS/MSE appends; buffer is 60s
  captureTimeline = 0;
  captureOpen = true;
}

async function stopMediaCapture() {
  if (!mediaRecorder || !capturedVideo) return;
  if (mediaRecorder.state !== 'inactive') {
    try { mediaRecorder.requestData(); } catch {}
    mediaRecorder.stop();
  }
  await Promise.race([
    mediaStopPromise,
    wait(MEDIA_RECORDER_STOP_MS).then(() => { throw new Error('synchronized_recorder_stop_timeout'); })
  ]);
  return capturedVideo.finish();
}

async function finalizeMediaBridge(result, {publish = true} = {}) {
  if (!result) return;
  if (!publish) {
    const root = await navigator.storage.getDirectory();
    await root.removeEntry(result.fileName).catch(() => {});
    await report({videoRecordingReady: false, syncArtifacts: null});
    return;
  }
  const artifacts = await persistSyncArtifacts(result);
  postSync({type: 'media-final', ...result, artifacts});
  await report({videoRecordingReady: true, syncArtifacts: artifacts});
  await wait(250);
}

async function writeOpfsFile(root, name, value) {
  const handle=await root.getFileHandle(name,{create:true});const writable=await handle.createWritable();await writable.write(value);await writable.close();return name;
}

async function persistSyncArtifacts(video) {
  const root=await navigator.storage.getDirectory();const token=`${SYNC_ARTIFACT_PREFIX}${crypto.randomUUID()}`;
  const dubbedName=`${token}-dubbed.wav`;const writer=await PcmWriter.create(root,dubbedName,24000);
  for(const chunk of [...syncDubHistory].sort((left,right)=>left.start-right.start)) writer.appendAt(new Uint8Array(chunk.data),chunk.start);
  await writer.finish();
  const source=[...syncCaptionHistory.values()].filter((cue)=>!cue.translated).sort((left,right)=>left.start-right.start);
  const translated=[...syncCaptionHistory.values()].filter((cue)=>cue.translated).sort((left,right)=>left.start-right.start);
  const sourceName=await writeOpfsFile(root,`${token}-source.srt`,new Blob(['\ufeff',srt(source)],{type:'application/x-subrip'}));
  const translatedName=await writeOpfsFile(root,`${token}-translated.srt`,new Blob(['\ufeff',srt(translated)],{type:'application/x-subrip'}));
  const metadataName=`${token}-timeline.json`;
  const artifacts={videoFileName:video.fileName,dubbedFileName:dubbedName,sourceSubtitleFileName:sourceName,translatedSubtitleFileName:translatedName,metadataFileName:metadataName,mimeType:syncInit?.mimeType||'video/webm',duration:Number(video.duration)||0};
  await writeOpfsFile(root,metadataName,new Blob([JSON.stringify({version:2,artifacts,duration:artifacts.duration,source,translated,dubs:syncDubHistory.map((chunk)=>({start:chunk.start,duration:chunk.duration})).sort((left,right)=>left.start-right.start)})],{type:'application/json'}));
  return artifacts;
}

function trackSpeech(pcm, at) {
  const samples = new Int16Array(pcm.buffer, pcm.byteOffset, Math.floor(pcm.byteLength / 2));
  const duration = samples.length / 16000;
  let energy = 0;
  for (let index = 0; index < samples.length; index += 8) {
    const sample = samples[index] / 32768;
    energy += sample * sample;
  }
  const voiced = Math.sqrt(energy / Math.max(1, Math.ceil(samples.length / 8))) >= 0.012;
  if (voiced) {
    if (!speech.active) {
      speech.active = true;
      speech.started = Math.max(0, at - duration - 0.08);
    }
    speech.silentFor = 0;
  } else if (speech.active) {
    speech.silentFor += samples.length / 16000;
    if (speech.silentFor >= 0.45) {
      speech.completed.push({start: speech.started, end: Math.max(speech.started + 0.2, at - speech.silentFor)});
      // Keep every unclaimed utterance across the configured lead. A fixed
      // eight-item cap reassigned delayed Gemini turns to later speech during
      // fast dialogue. The time bound prevents stale history from growing
      // forever if the provider never responds.
      speech.completed = speech.completed.filter((item) => item.end >= at - 120);
      speech.active = false;
      speech.silentFor = 0;
    }
  }
}

// 100ms RMS envelope for the synchronized player: capture chunks are
// exactly 1600 samples @16kHz, so each chunk is one bucket. The player
// cross-checks caption timing against actual speech energy.
function publishVad(pcm, at) {
  if (config?.playbackMode !== 'synchronized' || isSameTab()) return;
  const samples = new Int16Array(pcm.buffer, pcm.byteOffset, Math.floor(pcm.byteLength / 2));
  if (!samples.length) return;
  let energy = 0;
  for (let index = 0; index < samples.length; index += 1) {
    const sample = samples[index] / 32768;
    energy += sample * sample;
  }
  const duration = samples.length / 16000;
  postSync({
    type: 'vad',
    t: Math.max(0, Math.round((at - duration) * 1000) / 1000),
    rms: Math.round(Math.sqrt(energy / samples.length) * 10000) / 10000
  });
}

// Source video seeked (e.g. 2:00 -> 8:00): everything in flight belongs to
// the old position. Drop the current turn and reset every tracker so the
// next caption claims speech from the new position, then mark the
// discontinuity on the capture timeline for the player.
function handleSourceSeek(message) {
  if (config?.playbackMode !== 'synchronized' || stopping) return;
  const captureTime = captureTimeline;
  const sourceTime = Number.isFinite(Number(message?.to))
    ? Number(message.to)
    : (Number.isFinite(Number(message?.state?.currentTime)) ? Number(message.state.currentTime) : null);
  clearSynchronizedTurnTimer();
  syncLiveTurn = emptySyncLiveTurn();
  sourceTracker = {partial: '', started: 0};
  translatedTracker = {partial: '', started: 0};
  speech = {active: false, started: 0, silentFor: 0, completed: []};
  syncClaimedUntil = captureTime;
  audioBacklog = [];
  if (context) nextDubTime = context.currentTime;
  try { precisePipeline?.resetAt?.(captureTime); } catch {}
  try { exactSession?.cloneRecorder?.noteSeek(); } catch {}
  try { exactSession?.pcmRecorder?.noteSeek(); } catch {}
  // Already-published future cues/dub belong to the old position; prune
  // history so a player replay cannot resurrect them after the seek.
  for (const [key, cue] of syncCaptionHistory) if (cue.start >= captureTime) syncCaptionHistory.delete(key);
  syncDubHistory = syncDubHistory.filter((chunk) => chunk.start < captureTime);
  if (isSameTab()) {
    sameTabAnchor = null;
    sameTabCueQueue = [];
    for (const player of players) { try { player.stop(); } catch {} }
    players.clear();
    chrome.runtime.sendMessage({target: 'background', type: 'same-tab-cue-clear'}).catch(() => {});
    return;
  }
  postSync({
    type: 'discontinuity',
    captureTime,
    sourceTime,
    from: Number.isFinite(Number(message?.from)) ? Number(message.from) : null,
    to: sourceTime
  });
}

function claimSpeechInterval(now, fallbackDuration = 0.8) {
  while (speech.completed.length && speech.completed[0].end <= syncClaimedUntil + 0.001) {
    speech.completed.shift();
  }
  const completed = speech.completed.shift();
  let interval;
  if (completed) interval = completed;
  if (speech.active) {
    interval ||= {start: speech.started, end: Math.max(speech.started + 0.2, now)};
  }
  if (!interval) {
    const duration = Math.max(0.2, fallbackDuration);
    interval = {start: Math.max(0, now - duration), end: Math.max(duration, now)};
  }
  const start = Math.max(syncClaimedUntil, interval.start);
  const end = Math.max(start + 0.2, interval.end);
  syncClaimedUntil = end;
  return {start, end};
}

function publishTurnCaption(translated, text, interval) {
  const pieces = captionSegments(text);
  if (!pieces.length) return;
  const totalWeight = pieces.reduce((total, piece) => total + Math.max(1, piece.length), 0);
  let cursor = interval.start;
  pieces.forEach((piece, index) => {
    const remaining = interval.end - cursor;
    const duration = index === pieces.length - 1
      ? remaining
      : (interval.end - interval.start) * (Math.max(1, piece.length) / totalWeight);
    const cue = {
      id: `${translated ? 'translated' : 'source'}-${interval.start.toFixed(3)}-${index}`,
      text: piece,
      start: cursor,
      end: index === pieces.length - 1 ? interval.end : Math.min(interval.end, cursor + duration)
    };
    publishSynchronizedCaption(translated, cue);
    cursor = cue.end;
  });
}

function combineTurnAudio(chunks) {
  const bytes = chunks.reduce((total, chunk) => total + chunk.byteLength, 0);
  const result = new Uint8Array(bytes);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

function audiblePcmInterval(pcm, start) {
  const samples = new Int16Array(pcm.buffer, pcm.byteOffset, Math.floor(pcm.byteLength / 2));
  let first = 0;
  while (first < samples.length && Math.abs(samples[first]) < AUDIBLE_SAMPLE_THRESHOLD) first += 1;
  if (first === samples.length) return {start, end: start + samples.length / DUB_OUTPUT_RATE};
  return {start: start + first / DUB_OUTPUT_RATE, end: start + samples.length / DUB_OUTPUT_RATE};
}

function clearSynchronizedTurnTimer() {
  if (syncTurnIdleTimer !== null) clearTimeout(syncTurnIdleTimer);
  if (syncTurnMaxTimer !== null) clearTimeout(syncTurnMaxTimer);
  syncTurnIdleTimer = null;
  syncTurnMaxTimer = null;
}

function flushSynchronizedTurnOnTimer() {
  clearSynchronizedTurnTimer();
  void flushTranscripts(true)
    .then(() => finalizeSynchronizedTurn(true))
    .catch((error) => postSync({type: 'warning', error: error.message}));
}

function scheduleSynchronizedTurnFlush() {
  if (config?.playbackMode !== 'synchronized' || config.syncCaptionEngine === 'whisper') return;
  if (syncTurnIdleTimer !== null) clearTimeout(syncTurnIdleTimer);
  syncTurnIdleTimer = setTimeout(() => {
    syncTurnIdleTimer = null;
    flushSynchronizedTurnOnTimer();
  }, SYNC_TURN_IDLE_MS);
  if (syncTurnMaxTimer === null) {
    syncTurnMaxTimer = setTimeout(() => {
      syncTurnMaxTimer = null;
      flushSynchronizedTurnOnTimer();
    }, SYNC_TURN_MAX_MS);
  }
}

function finalizeSynchronizedTurn(closeTurn = true, publishCaptions = true) {
  const raw = combineTurnAudio(syncLiveTurn.audio);
  if (!syncLiveTurn.interval && !raw.byteLength && !syncLiveTurn.source.length && !syncLiveTurn.translated.length) {
    if (closeTurn) syncLiveTurn = emptySyncLiveTurn();
    return;
  }
  if (!syncLiveTurn.interval) {
    const rawDuration = raw.byteLength / 2 / DUB_OUTPUT_RATE;
    const speechInterval = claimSpeechInterval(captureTimeline, rawDuration);
    syncLiveTurn.sourceInterval = speechInterval;
    syncLiveTurn.interval = raw.byteLength
      ? {start: speechInterval.start, end: speechInterval.start + rawDuration}
      : speechInterval;
    syncLiveTurn.translatedInterval = raw.byteLength
      ? audiblePcmInterval(raw, syncLiveTurn.interval.start)
      : syncLiveTurn.interval;
    syncClaimedUntil = Math.max(syncClaimedUntil, syncLiveTurn.interval.end);
  }
  const exactInterval = syncLiveTurn.interval;
  const duration = exactInterval.end - exactInterval.start;
  if (raw.byteLength && !syncLiveTurn.audioPublished) {
    const data = raw.slice();
    recorder?.dubbed.appendAt(data, exactInterval.start);
    if (isSameTab()) scheduleSameTabDub(data, exactInterval.start);
    else postSync({type: 'dub-chunk', data: data.buffer, start: exactInterval.start, duration});
    syncLiveTurn.audioPublished = true;
  }
  if (publishCaptions && !syncLiveTurn.sourcePublished && syncLiveTurn.source.length) {
    publishTurnCaption(false, syncLiveTurn.source.join(' ').trim(), syncLiveTurn.sourceInterval || exactInterval);
    syncLiveTurn.sourcePublished = true;
  }
  if (publishCaptions && !syncLiveTurn.translatedPublished && syncLiveTurn.translated.length) {
    publishTurnCaption(true, syncLiveTurn.translated.join(' ').trim(), syncLiveTurn.translatedInterval || exactInterval);
    syncLiveTurn.translatedPublished = true;
  }
  if (closeTurn) syncLiveTurn = emptySyncLiveTurn();
}

class PcmWriter {
  constructor(root, handle, writable, sampleRate) {
    this.root = root;
    this.handle = handle;
    this.writable = writable;
    this.sampleRate = sampleRate;
    this.dataBytes = 0;
    this.pending = Promise.resolve();
  }

  static async create(root, name, sampleRate) {
    const handle = await root.getFileHandle(name, {create: true});
    const writable = await handle.createWritable();
    await writable.write(new Uint8Array(44));
    return new PcmWriter(root, handle, writable, sampleRate);
  }

  append(input) {
    const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
    this.dataBytes += bytes.byteLength;
    this.pending = this.pending.then(() => this.writable.write(bytes));
  }

  appendAt(input, seconds) {
    const expected = Math.max(0, Math.round(seconds * this.sampleRate) * 2);
    let missing = Math.max(0, expected - this.dataBytes);
    while (missing) {
      const size = Math.min(missing, 65536);
      this.append(new Uint8Array(size));
      missing -= size;
    }
    this.append(input);
  }

  async finish() {
    await this.pending;
    await this.writable.seek(0);
    await this.writable.write(wavHeader(this.dataBytes, this.sampleRate));
    await this.writable.close();
    return this.handle.getFile();
  }
}

class CapturedVideo {
  static async create(mimeType) {
    const root = await navigator.storage.getDirectory();
    if (typeof root.entries === 'function') {
      for await (const [name] of root.entries()) {
        if (name.startsWith(CAPTURE_PREFIX)||name.startsWith(SYNC_ARTIFACT_PREFIX)) await root.removeEntry(name).catch(() => {});
      }
    }
    const fileName = `${CAPTURE_PREFIX}${crypto.randomUUID()}.webm`;
    const store = await CaptureStore.create(fileName);
    return new CapturedVideo(fileName, mimeType, store);
  }

  constructor(fileName, mimeType, store) {
    this.fileName = fileName;
    this.mimeType = mimeType;
    this.store = store;
    this.pending = Promise.resolve();
    this.bytes = 0;
    this.duration = 0;
  }

  append(blob, duration = 0) {
    this.bytes += blob.size;
    this.duration = Math.max(this.duration, Number(duration) || 0);
    this.pending = this.pending.then(() => this.store.append(blob));
    return this.pending;
  }

  async finish() {
    await this.pending;
    const result = await this.store.finish();
    return {fileName: this.fileName, bytes: result.size, duration: this.duration};
  }

  async snapshot() {
    await this.pending;
    return this.store.snapshot(this.mimeType);
  }
}

class SessionRecorder {
  static async create() {
    const root = await navigator.storage.getDirectory();
    if (typeof root.entries === 'function') {
      for await (const [name] of root.entries()) {
        if (name.startsWith(RECORDING_PREFIX)) await root.removeEntry(name).catch(() => {});
      }
    }
    const stamp = new Date().toISOString().replaceAll(':', '-').replace(/\.\d{3}Z$/, 'Z');
    const token = `${RECORDING_PREFIX}${crypto.randomUUID()}`;
    const originalName = `${token}-original.wav`;
    const dubbedName = `${token}-dubbed.wav`;
    const original = await PcmWriter.create(root, originalName, 16000);
    const dubbed = await PcmWriter.create(root, dubbedName, 24000);
    return new SessionRecorder(root, stamp, originalName, dubbedName, original, dubbed);
  }

  constructor(root, stamp, originalName, dubbedName, original, dubbed) {
    this.root = root;
    this.stamp = stamp;
    this.originalName = originalName;
    this.dubbedName = dubbedName;
    this.original = original;
    this.dubbed = dubbed;
    this.sourceEntries = [];
    this.translatedEntries = [];
  }

  addSubtitle(translated, entry) {
    if (!entry?.text.trim()) return;
    const segments = captionSegments(entry.text);
    // The player, synchronized artifacts, and four-output SRT must share the
    // exact same cue interval. Artificially extending short cues here made the
    // downloaded subtitle drift away from the audible dub.
    const duration = Math.max(0.01, entry.end - entry.start);
    const slice = duration / segments.length;
    const target = translated ? this.translatedEntries : this.sourceEntries;
    segments.forEach((text, index) => target.push({
      text,
      start: entry.start + slice * index,
      end: entry.start + slice * (index + 1)
    }));
  }

  async download(blob, filename) {
    const url = URL.createObjectURL(blob);
    const response = await chrome.runtime.sendMessage({
      target: 'background',
      type: 'download',
      url,
      filename: `Lingo/${this.stamp}/${filename}`
    });
    if (!response?.ok) throw new Error(response?.error || 'download_failed');
  }

  async finish() {
    try {
      const [original, dubbed] = await Promise.all([this.original.finish(), this.dubbed.finish()]);
      const sourceSubtitles = new Blob(['\ufeff', srt(this.sourceEntries)], {type: 'application/x-subrip'});
      const translatedSubtitles = new Blob(['\ufeff', srt(this.translatedEntries)], {type: 'application/x-subrip'});
      await Promise.all([
        this.download(original, 'original.wav'),
        this.download(sourceSubtitles, 'source.srt'),
        this.download(dubbed, 'dubbed.wav'),
        this.download(translatedSubtitles, 'translated.srt')
      ]);
      await wait(1000);
    } finally {
      await Promise.allSettled([
        this.root.removeEntry(this.originalName),
        this.root.removeEntry(this.dubbedName)
      ]);
    }
  }

  async discard() {
    try {
      await Promise.allSettled([this.original.finish(), this.dubbed.finish()]);
    } finally {
      await Promise.allSettled([
        this.root.removeEntry(this.originalName),
        this.root.removeEntry(this.dubbedName)
      ]);
    }
  }
}

function playDubbed(pcm) {
  if (!context) return;
  const samples = new Int16Array(pcm.buffer, pcm.byteOffset, Math.floor(pcm.byteLength / 2));
  const duration = samples.length / 24000;
  if (config.playbackMode === 'synchronized') {
    syncLiveTurn.audio.push(pcm.slice());
    scheduleSynchronizedTurnFlush();
    return;
  }
  const mix = outputMix(config, 'low-latency');
  const begins = Math.max(context.currentTime + 0.03, nextDubTime);
  nextDubTime = begins + duration;
  recorder?.dubbed.appendAt(pcm, begins - contextStartedAt);
  if (!mix.dubAudioEnabled) return;

  const buffer = context.createBuffer(1, samples.length, 24000);
  const channel = buffer.getChannelData(0);
  for (let index = 0; index < samples.length; index += 1) channel[index] = samples[index] / 32768;
  const player = context.createBufferSource();
  player.buffer = buffer;
  player.connect(dubGain);
  players.add(player);
  player.onended = () => players.delete(player);
  if (mix.originalAudioEnabled && mix.autoDuck) {
    const base = audioChannelVolume('original', config);
    sourceGain.gain.cancelScheduledValues(begins);
    sourceGain.gain.setTargetAtTime(base * 0.12, begins, 0.025);
    sourceGain.gain.setTargetAtTime(base, nextDubTime, 0.08);
  }
  player.start(begins);
}

function clearDubPlayback() {
  clearSynchronizedTurnTimer();
  for (const player of players) {
    try { player.stop(); } catch {}
  }
  players.clear();
  if (context) nextDubTime = context.currentTime;
  syncLiveTurn = emptySyncLiveTurn();
  if (config?.playbackMode === 'synchronized') postSync({type: 'dub-interrupted'});
}

async function handleTranscript(translated, transcription) {
  const tracker = translated ? translatedTracker : sourceTracker;
  const completed = mergeTranscript(tracker, transcription.text || '', transcription.finished, elapsed());
  const text = (completed?.text || tracker.partial || '').trim();
  if (completed && !(config.playbackMode === 'synchronized' && (translated || config.syncCaptionEngine === 'whisper'))) {
    recorder?.addSubtitle(translated, completed);
  }
  if (!text) return;
  if (config.playbackMode === 'synchronized' && config.syncCaptionEngine !== 'whisper') {
    if (completed?.text) syncLiveTurn[translated ? 'translated' : 'source'].push(completed.text);
  }
  await report({
    [translated ? 'translatedText' : 'sourceText']: text,
    ...(!translated ? {sourceLanguage: transcription.languageCode || ''} : {})
  });
}

async function flushTranscripts(preserveCommittedPrefix = false) {
  const now = elapsed();
  for (const [translated, tracker] of [[false, sourceTracker], [true, translatedTracker]]) {
    if (!tracker.partial) {
      tracker.committedPrefix = '';
      continue;
    }
    const partial = tracker.partial;
    const completed = mergeTranscript(tracker, partial, true, now);
    if (preserveCommittedPrefix) tracker.committedPrefix = partial;
    if (config?.playbackMode === 'synchronized' && config.syncCaptionEngine !== 'whisper') {
      if (completed?.text) syncLiveTurn[translated ? 'translated' : 'source'].push(completed.text);
    } else recorder?.addSubtitle(translated, completed);
  }
}

async function handleLiveMessage(message) {
  if (message.error) throw new Error(message.error.message || 'gemini_live_error');
  if (message.goAway) {
    liveReady = false;
    socket?.close(1000, 'renew');
    return 'renewing';
  }
  if (message.setupComplete) {
    liveReady = true;
    if (socket?.readyState === WebSocket.OPEN) {
      for (const pcm of audioBacklog.splice(0)) socket.send(JSON.stringify(audioMessage(pcm)));
    }
    await report({status: 'connected', active: true});
    return 'ready';
  }
  const content = message.serverContent;
  if (!content) return '';
  if (content.interrupted) clearDubPlayback();
  if (content.inputTranscription) await handleTranscript(false, content.inputTranscription);
  if (content.outputTranscription) await handleTranscript(true, content.outputTranscription);
  if (content.inputTranscription || content.outputTranscription) scheduleSynchronizedTurnFlush();
  for (const part of content.modelTurn?.parts || []) {
    const inline = part.inlineData || part.inline_data;
    if (inline?.data) playDubbed(base64ToBytes(inline.data));
  }
  if (content.generationComplete && config.playbackMode === 'synchronized' && config.syncCaptionEngine !== 'whisper') {
    // generationComplete is the point at which Google says response generation
    // has finished. turnComplete can follow later while the server waits for
    // assumed real-time playback, which is too late for our buffered timeline.
    // Release finished PCM immediately, but keep the caption open until
    // turnComplete/idle because outputTranscription can legally arrive after
    // generationComplete. Publishing it here would drop the late text.
    finalizeSynchronizedTurn(false, false);
  }
  if (content.turnComplete) {
    clearSynchronizedTurnTimer();
    await flushTranscripts();
    if (config.playbackMode === 'synchronized' && config.syncCaptionEngine !== 'whisper') {
      finalizeSynchronizedTurn(true);
    }
  }
  return '';
}

async function openSocket() {
  return new Promise((resolve, reject) => {
    let connected = false;
    let messages = Promise.resolve();
    const timeout = setTimeout(() => {
      if (!connected) {
        current.close();
        reject(new Error('gemini_socket_timeout'));
      }
    }, 15000);
    const current = new WebSocket(liveUrl(apiKey));
    socket = current;
    current.onopen = () => current.send(JSON.stringify(setupMessage(config.targetLanguage, config.syncCaptionEngine)));
    current.onmessage = (event) => {
      messages = messages.then(async () => {
        try {
          const payload = event.data instanceof Blob ? await event.data.text() : event.data;
          if (await handleLiveMessage(JSON.parse(payload)) === 'ready') {
            connected = true;
            clearTimeout(timeout);
            resolve();
          }
        } catch (error) {
          clearTimeout(timeout);
          await report({status: 'error', active: false, error: error.message});
          current.close();
          if (!connected) reject(error);
        }
      });
    };
    current.onerror = () => {
      clearTimeout(timeout);
      if (!connected) reject(new Error('gemini_socket_failed'));
    };
    current.onclose = () => {
      clearTimeout(timeout);
      if (socket === current) {
        socket = null;
        liveReady = false;
      }
      if (!connected) reject(new Error('gemini_socket_closed'));
      else if (!stopping) reconnectSocket().catch(() => {});
    };
  });
}

async function reconnectSocket() {
  if (reconnecting || stopping) return;
  reconnecting = true;
  await report({status: 'connecting', active: true, error: ''});
  let lastError = new Error('gemini_socket_closed');
  try {
    for (let attempt = 0; attempt < 5 && !stopping; attempt += 1) {
      await wait(Math.min(500 * (2 ** attempt), 4000));
      try {
        await openSocket();
        return;
      } catch (error) {
        lastError = error;
      }
    }
    if (!stopping) {
      await report({active: false, status: 'error', error: lastError.message});
      await end(false);
    }
  } finally {
    reconnecting = false;
  }
}

async function begin(streamId, nextConfig, nextApiKey, nextGroqApiKey) {
  if (stream) throw new Error('capture_already_active');
  config = normalizeSettings(nextConfig);
  apiKey = nextApiKey;
  groqApiKey = nextGroqApiKey || '';
  stopping = false;
  reconnecting = false;
  liveReady = false;
  sourceTracker = {partial: '', started: 0};
  translatedTracker = {partial: '', started: 0};
  audioBacklog = [];
  speech = {active: false, started: 0, silentFor: 0, completed: []};
  captureTimeline = 0;
  syncClaimedUntil = 0;
  sameTabAnchor = null; sameTabCueQueue = []; sameTabMaxRms = 0; sameTabFailed = false;
  lastCloneAnchor = null;
  lastPcmAnchor = null;
  if (sameTabSilenceTimer !== null) clearTimeout(sameTabSilenceTimer);
  syncLiveTurn = emptySyncLiveTurn();
  precisePipeline = null;
  syncInit = null;
  syncFinal = null;
  syncFrontier = null;
  syncReplay = Promise.resolve();
  syncReplayPending = false;
  syncReplayRequestedPosition = null;
  syncReplayRequestedId = null;
  syncDubSequence = 0;
  syncDubHistory = [];
  syncCaptionHistory = new Map();
  clearSynchronizedTurnTimer();
  if (config.recording) recorder = await SessionRecorder.create();
  const synchronized = config.playbackMode === 'synchronized';
  const precise = synchronized && config.syncCaptionEngine === 'whisper';
  if (!precise) await openSocket();
  else {
    precisePipeline = new PreciseDubbingPipeline({
      geminiKey:apiKey,
      groqKey:groqApiKey,
      targetLanguage:config.targetLanguage,
      voiceName:config.syncVoiceName,
      voiceModel:config.syncVoiceModel,
      dubEnabled: config.synchronizedOutput?.dubAudioEnabled !== false,
      onCaption:(translated,cue)=>publishSynchronizedCaption(translated,cue),
      onDub:(chunk)=>{recorder?.dubbed.appendAt(new Uint8Array(chunk.data),chunk.start);if(config?.sameTabSync)scheduleSameTabDub(new Uint8Array(chunk.data),chunk.start);else postSync({type:'dub-chunk',...chunk});},
      onFrontier:(seconds)=>{if(!config?.sameTabSync)postSync({type:'processing-frontier',seconds});},
      onSourceText:(text)=>report({sourceText:text}),
      onWarning:(error)=>{
        // Warning UI only. Do NOT fake the processing frontier here: the
        // pipeline advances it via onFrontier as windows actually complete,
        // and a MAX_SAFE_INTEGER frontier would tell the player everything
        // is processed/playable, breaking its rebuffer and seek logic.
        postSync({type:'warning',error:error.message});
      }
    });
    await report({status:'connected',active:true,error:''});
  }
  stream = await openTabStream(streamId, synchronized && !config.sameTabSync);
  sessionStartedAt = performance.now();
  context = new AudioContext({latencyHint: 'interactive'});
  await context.audioWorklet.addModule('pcm-worklet.js');
  source = context.createMediaStreamSource(stream);
  sourceGain = context.createGain();
  dubGain = context.createGain();
  captureNode = new AudioWorkletNode(context, 'avorythm-pcm-capture');
  const silent = context.createGain();
  silent.gain.value = 0;
  if (config.sameTabSync) {
    delayNode = context.createDelay(60);
    delayNode.delayTime.value = leadSeconds();
    source.connect(delayNode).connect(sourceGain).connect(context.destination);
  } else {
    source.connect(sourceGain).connect(context.destination);
  }
  source.connect(captureNode).connect(silent).connect(context.destination);
  dubGain.connect(context.destination);
  captureOpen = !synchronized || config.sameTabSync;
  captureNode.port.onmessage = ({data}) => {
    if (stopping || !captureOpen) return;
    recorder?.original.append(data);
    const pcm = data instanceof Uint8Array ? data : new Uint8Array(data);
    const captureStart = captureTimeline;
    captureTimeline += pcm.byteLength / 2 / 16000;
    // Exact rolling-record tap: same PCM, media-time sliced in
    // exact-clone.js. Clone recorder in same-tab, PCM recorder in
    // low-latency (exactly one exists per mode). Speculative until
    // its rung activates; guarded so it can never break live capture.
    try { exactSession?.cloneRecorder?.feed(pcm, captureStart); } catch {}
    try { exactSession?.pcmRecorder?.feed(pcm, captureStart); } catch {}
    if (isSameTab() && sameTabAnchor) {
      const smp = new Int16Array(pcm.buffer, pcm.byteOffset, Math.floor(pcm.byteLength / 2));
      let e = 0; for (let i = 0; i < smp.length; i += 8) { const v = smp[i] / 32768; e += v * v; }
      sameTabMaxRms = Math.max(sameTabMaxRms, Math.sqrt(e / Math.max(1, Math.ceil(smp.length / 8))));
    }
    trackSpeech(pcm, captureTimeline);
    publishVad(pcm, captureTimeline);
    precisePipeline?.push(pcm);
    if (precise) return;
    if (liveReady && socket?.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(audioMessage(pcm)));
    } else {
      audioBacklog.push(pcm.slice());
      if (audioBacklog.length > RECONNECT_BUFFER_CHUNKS) audioBacklog.shift();
    }
  };
  if (synchronized && !config.sameTabSync) await startMediaBridge();
  contextStartedAt = context.currentTime;
  nextDubTime = context.currentTime;
  applyVolumes();
  await context.resume();
}

async function end(sendAudioEnd = true) {
  exactStop();
  if (stopping) return;
  stopping = true;
  let failure = null;
  const attempt = async (action) => {
    try { await action(); }
    catch (error) { failure ||= error; }
  };
  // Freeze the producer before draining remote work. Without this boundary,
  // PCM and video chunks can continue arriving while final artifacts are built.
  if (captureNode?.port) captureNode.port.onmessage = null;
  await attempt(async () => context?.suspend?.());
  let capturedResult = null;
  await attempt(async () => { capturedResult = await stopMediaCapture(); });
  for (const track of stream?.getTracks() || []) await attempt(async () => track.stop());
  if (sendAudioEnd && socket?.readyState === WebSocket.OPEN) {
    await attempt(async () => {
      socket.send(JSON.stringify({realtimeInput: {audioStreamEnd: true}}));
      await wait(700);
    });
  }
  clearSynchronizedTurnTimer();
  await attempt(flushTranscripts);
  await attempt(async () => finalizeSynchronizedTurn(true));
  try { await precisePipeline?.flush(); }
  catch (error) {
    postSync({type: 'warning', error: error.message});
  }
  // A partial dub must never destroy the user's source recording. Publish the
  // frozen video and every completed cue even when one provider stage failed.
  await attempt(async () => finalizeMediaBridge(capturedResult, {publish: true}));
  await attempt(async () => socket?.close());
  if (sameTabSilenceTimer !== null) clearTimeout(sameTabSilenceTimer);
  for (const node of [captureNode, source, sourceGain, dubGain, delayNode]) await attempt(async () => node?.disconnect());
  await attempt(async () => context?.close());
  if (recorder) await attempt(async () => {
    await recorder.finish();
    await report({recordingReady: true});
  });
  await attempt(async () => syncChannel?.close());
  stream = context = source = captureNode = sourceGain = dubGain = delayNode = socket = recorder = null;
  sameTabAnchor = null; sameTabCueQueue = [];
  mediaRecorder = syncChannel = null;
  mediaStopPromise = capturedVideo = null;
  syncReady = false;
  syncQueue = [];
  syncInit = syncFinal = syncFrontier = null;
  syncReplayPending = false;
  syncReplayRequestedPosition = null;
  syncReplayRequestedId = null;
  syncDubHistory = [];
  syncCaptionHistory = new Map();
  precisePipeline = null;
  clearSynchronizedTurnTimer();
  audioBacklog = [];
  players.clear();
  config = null;
  apiKey = '';
  groqApiKey = '';
  nextDubTime = 0;
  syncClaimedUntil = 0;
  liveReady = false;
  reconnecting = false;
  await attempt(async () => report({active: false, status: 'idle'}));
  if (failure) throw failure;
}


// ---- Exact captions session (offscreen owner) ------------------------------
// Runs alongside the live pipeline, never inside it: any failure here only
// sets the pill to "Exact unavailable · Live" and leaves live/same-tab
// captions untouched. Cache gates first; then every download/subtitle
// rung races in parallel in docs-20-methods.md priority order (YouTube,
// subtitle file, cue harvest, HLS subtitles, provider adapters, HLS
// audio, DASH audio, audio file, direct, segment-template — first
// candidate per kind, replacements join on failure) and the priority
// winner cancels the rest via AbortController. The muxed-HLS extraction
// rung sits after segment-template but is gated until every pure rung
// settles (video bytes are never downloaded speculatively). The
// realtime-bound MSE capture, clone and low-latency PCM-rolling
// fallbacks run only if the race yields no winner (MSE first, then
// clone, then PCM). Transient failures
// retry with backoff, every attempt is logged for the session
// dashboard. Audio only:
// exact-engine assertAudioOnly() gates every source before any fetch;
// the direct/DASH builders refuse muxed/DRM sources, and the HLS builder
// refuses muxed except on the extraction rung, where it strips/discards
// the video track in-module.
// exact-engine.js + exact-youtube.js are classic scripts loaded before this
// module in offscreen.html (window.LingoExact / LingoExactYouTube); the
// direct/HLS/DASH builders are ES modules imported above.
let exactSession = null;
let exactCache = null;
const exactEngine = () => globalThis.LingoExact || null;

function exactMeta(session) {
  return {
    phase: session.phase, frontier: session.frontier,
    coverageStart: session.coverageStart, duration: session.duration,
    complete: session.complete, source: session.source
  };
}

function exactSend(session, type, cues = []) {
  if (exactSession !== session) return;
  chrome.runtime.sendMessage({
    target: 'background', type, tabId: session.tabId, cues, ...exactMeta(session)
  }).catch(() => {});
}

// Contiguous coverage frontier from the playhead anchor: the end of the
// merged covered interval containing the anchor (small gaps tolerated).
// The content overlay turns frontier - currentTime into the auto-switch
// lead, so out-of-order chunk completion never overstates readiness.
// Works on a rung state (or the session itself for cache/clone): each
// racing rung owns an isolated {store, intervals, duration, frontier…}
// so losers' cues/coverage can never mix into the winner's.
function exactRecomputeFrontier(state) {
  const merged = [];
  for (const [start, end] of [...state.intervals].sort((a, b) => a[0] - b[0])) {
    const last = merged[merged.length - 1];
    if (last && start <= last[1] + 1.5) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  state.coverageStart = merged.length ? merged[0][0] : state.anchor;
  const containing = merged.find(([start, end]) =>
    state.anchor >= start - 1.5 && state.anchor <= end + 1.5);
  state.frontier = state.complete && state.duration > 0
    ? state.duration
    : (containing ? containing[1] : state.anchor);
}

function exactNewState(session) {
  const engine = exactEngine();
  return {
    store: engine ? new engine.CueStore() : null, intervals: [],
    duration: session.baseDuration || 0, sourceLanguage: '',
    complete: false, anchor: session.anchor,
    frontier: session.anchor, coverageStart: session.anchor
  };
}

// Adopt the race winner's state as the session state and publish its
// buffered cues. The content overlay store is additive-only (cues and
// frontier can never be unpublished), which is exactly why racing
// rungs buffer privately and only the winner ever publishes.
function exactAdoptState(session, ctx) {
  ctx.adopted = true;
  const state = ctx.state;
  session.store = state.store;
  session.intervals = state.intervals;
  session.source = ctx.source;
  exactSyncState(session, ctx);
  const cues = state.store?.cues || [];
  for (let at = 0; at < cues.length; at += 400) {
    exactSend(session, 'exact-cues', cues.slice(at, at + 400));
  }
  if (!cues.length) exactSend(session, 'exact-pill');
}

function exactSyncState(session, ctx) {
  const state = ctx.state;
  session.duration = state.duration;
  session.sourceLanguage = state.sourceLanguage;
  session.complete = state.complete;
  session.frontier = state.frontier;
  session.coverageStart = state.coverageStart;
}

function exactIngest(session, ctx, rawCues, interval) {
  const state = ctx.state;
  session.updatedAt = Date.now();
  const cues = (rawCues || []).map((cue) => ({
    id: cue.id,
    start: cue.start,
    end: cue.end,
    source: cue.source ?? cue.sourceText ?? '',
    // YouTube cues carry translated:boolean + text; direct/HLS cues carry
    // translated:string. Untranslated cues keep translated:'' so the
    // overlay falls back to the source line instead of mislabelling it.
    translated: typeof cue.translated === 'string'
      ? cue.translated
      : (cue.translated ? (cue.text || '') : '')
  })).filter((cue) => cue.source || cue.translated);
  if (cues.length) state.store.add(cues);
  if (interval) state.intervals.push(interval);
  exactRecomputeFrontier(state);
  // Commit point: first usable cues buffered -> ask the arbiter to win.
  // Fire-and-forget: the rung keeps working speculatively during any
  // priority grace, and adoption publishes everything buffered so far
  // (including these cues — hence the wasAdopted guard against a
  // duplicate send when this very ingest triggers the win).
  const wasAdopted = ctx.adopted;
  if (state.store?.length) void ctx.ready();
  if (wasAdopted) {
    exactSyncState(session, ctx);
    if (cues.length || interval) exactSend(session, 'exact-cues', cues);
  }
}

function exactPill(session, phase) {
  if (phase) session.phase = phase;
  exactSend(session, 'exact-pill');
}

// ---- DNR Referer/Origin request lease ------------------------------------
// Exact fetches leave from a chrome-extension:// origin, so CDNs that
// gate on Referer/Origin 403 them. exactRequestLease() returns a fetch
// wrapper that, BEFORE the first fetch to each media host, asks the
// background for a declarativeNetRequest session-rule lease replaying
// the requesting page/embed's Referer/Origin (candidate.referer /
// candidate.initiator captured by background webRequest sniffing; page
// URL fallback). Segment/key hosts the HLS/DASH builders discover
// mid-download are leased on first sight the same way. Media fetches
// also get credentials:'include' (signed-CDN cookies); the Groq/Gemini
// API hosts the direct builder shares this fetch with are never leased
// and never credentialed. Lease failure is non-fatal: the fetch proceeds
// unleased (signed URLs often need no referer). release() drops every
// rule this lease minted; call it in a finally around the rung body.
const EXACT_LEASE_EXCLUDED_HOSTS = new Set([
  'api.groq.com', 'generativelanguage.googleapis.com'
]);

function exactRequestLease(candidate, message) {
  let referer = '';
  try {
    const page = new URL(message?.url || '');
    if (page.protocol === 'http:' || page.protocol === 'https:') {
      referer = candidate?.referer || '';
      if (!referer && candidate?.initiator) {
        referer = candidate.initiator === page.origin
          ? page.href : `${candidate.initiator}/`;
      }
      if (!referer) referer = page.href;
      const parsed = new URL(referer);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') referer = '';
    }
  } catch { referer = ''; }
  const leaseIds = new Set();
  const hostLeases = new Map(); // host -> Promise<void> (acquire in flight/done)
  let released = false;

  const ensureHost = (url) => {
    if (!referer || released) return Promise.resolve();
    let host = '';
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return Promise.resolve();
      }
      host = parsed.hostname.toLowerCase();
    } catch { return Promise.resolve(); }
    if (!host || EXACT_LEASE_EXCLUDED_HOSTS.has(host)) return Promise.resolve();
    if (!hostLeases.has(host)) {
      hostLeases.set(host, (async () => {
        try {
          // Bounded wait: a wedged worker must not hang the rung; the
          // fetch then proceeds unleased and a late lease is dropped.
          const result = await Promise.race([
            chrome.runtime.sendMessage({
              target: 'background', type: 'dnr-lease-acquire',
              urls: [url], referer
            }),
            new Promise((resolve) => setTimeout(() => resolve(null), 3000))
          ]);
          if (result?.leaseId) {
            if (released) {
              chrome.runtime.sendMessage({
                target: 'background', type: 'dnr-lease-release',
                leaseId: result.leaseId
              }).catch(() => {});
            } else {
              leaseIds.add(result.leaseId);
            }
          }
        } catch { /* unleased fetch; rung failure handling decides */ }
      })());
    }
    return hostLeases.get(host);
  };

  const leasedFetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : (input?.url || String(input));
    await ensureHost(url);
    let host = '';
    try { host = new URL(url).hostname.toLowerCase(); } catch {}
    const isApi = EXACT_LEASE_EXCLUDED_HOSTS.has(host);
    return fetch(input, isApi ? init
      : {...init, credentials: init.credentials ?? 'include'});
  };

  return {
    fetch: leasedFetch,
    release() {
      released = true;
      for (const leaseId of leaseIds) {
        chrome.runtime.sendMessage({
          target: 'background', type: 'dnr-lease-release', leaseId
        }).catch(() => {});
      }
      leaseIds.clear();
    }
  };
}


// Manifest-body clone (#10): when the page probe captured the exact
// manifest bytes the player fetched, serve the first manifest request
// from that clone instead of re-fetching a signed/one-shot URL.
// Segment/rendition URIs still resolve against candidate.url and fetch
// normally through the lease.
function exactManifestFetch(candidate, leaseFetch) {
  if (!candidate?.manifestBody) return leaseFetch;
  let served = false;
  return async (input, init = {}) => {
    const url = typeof input === 'string' ? input : (input?.url || String(input));
    if (!served && url === candidate.url
        && (!init.method || String(init.method).toUpperCase() === 'GET')) {
      served = true;
      return new Response(candidate.manifestBody, {
        status: 200,
        headers: {'content-type': candidate.kind === 'dash'
          ? 'application/dash+xml' : 'application/vnd.apple.mpegurl'}
      });
    }
    return leaseFetch(input, init);
  };
}

const EXACT_LANGUAGE_CODES = {
  english: 'en', japanese: 'ja', korean: 'ko', chinese: 'zh', hindi: 'hi',
  spanish: 'es', french: 'fr', german: 'de', italian: 'it', portuguese: 'pt',
  russian: 'ru', arabic: 'ar', urdu: 'ur'
};

async function exactWhisperChunk(session, message, chunk, ctx) {
  // Same Groq request shape as exact-direct.js / precise-pipeline.mjs.
  let lastError = null;
  for (const model of ['whisper-large-v3', 'whisper-large-v3-turbo']) {
    const form = new FormData();
    form.append('file', chunk.blob, chunk.filename);
    form.append('model', model);
    form.append('response_format', 'verbose_json');
    form.append('timestamp_granularities[]', 'segment');
    form.append('temperature', '0');
    const response = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
      method: 'POST',
      headers: {Authorization: `Bearer ${message.groqApiKey}`},
      body: form,
      signal: ctx.signal
    });
    const result = await response.json().catch(() => null);
    if (response.ok && result) {
      if (result.language) {
        ctx.state.sourceLanguage = EXACT_LANGUAGE_CODES[String(result.language).toLowerCase()]
          || ctx.state.sourceLanguage;
      }
      // Rolling-record slices at non-1x playback carry timeScale
      // (media sec per audio sec); download rungs leave it unset.
      const timeScale = Number(chunk.timeScale) || 1;
      return (result.segments || []).map((segment) => {
        const start = chunk.startSec + Number(segment.start || 0) * timeScale;
        const end = chunk.startSec + Number(segment.end || 0) * timeScale;
        return {
          id: `${chunk.idPrefix || 'hls'}:${start.toFixed(3)}`, start, end,
          source: String(segment.text || '').trim(), translated: ''
        };
      }).filter((cue) => {
        if (!cue.source || cue.end <= cue.start) return false;
        const mid = (cue.start + cue.end) / 2;
        const isTail = ctx.state.duration > 0 && chunk.coreEndSec >= ctx.state.duration - 0.5;
        return mid >= chunk.coreStartSec && (isTail || mid < chunk.coreEndSec);
      });
    }
    lastError = new Error(response.status === 401 ? 'groq_auth_failed'
      : response.status === 429 ? 'groq_quota_exceeded' : 'groq_transcription_failed');
    lastError.code = lastError.message;
    lastError.status = response.status; // failover: 429/5xx = transient
    if (response.status !== 429) break; // rotate model only on quota
  }
  throw lastError || new Error('groq_transcription_failed');
}

async function exactTranslate(session, message, cues, ctx) {
  // Reuse the YouTube builder's Gemini batch translator (generic cue shape).
  const sameLanguage = ctx.state.sourceLanguage
    && ctx.state.sourceLanguage.split('-')[0] === String(session.targetLanguage).split('-')[0];
  if (!cues.length || sameLanguage) {
    for (const cue of cues) cue.translated = cue.source;
    return true;
  }
  if (!message.apiKey || !globalThis.LingoExactYouTube?.translateCues) return false;
  const ytCues = cues.map((cue) => ({
    id: cue.id, start: cue.start, end: cue.end,
    text: cue.source, sourceText: cue.source, translated: false
  }));
  const {warnings} = await globalThis.LingoExactYouTube.translateCues(ytCues, {
    apiKey: message.apiKey, targetLanguage: session.targetLanguage,
    signal: ctx.signal
  });
  ytCues.forEach((cue, index) => {
    cues[index].translated = cue.translated ? cue.text : '';
  });
  return !warnings?.length && ytCues.every((cue) => cue.translated);
}

// ---- Exact parallel race (Builder 4 failover, now racing) ----------------
// Priority order (docs-20-methods.md): cache (local gate, first) ->
// [YouTube, subtitle file, cue harvest, HLS subtitles, provider, HLS
// audio, DASH audio, audio file, direct, segment-template] racing
// simultaneously, then gated muxed-HLS extraction once they settle ->
// MSE capture, then clone, then low-latency PCM
// rolling, only if the race yields no winner. First usable cues =
// commit point; the
// highest-priority ready rung wins (after the grace higher rungs earn,
// exact-failover GRACE_MS) and cancels the rest through their
// AbortControllers. Only one candidate per kind runs at a time — extra
// candidates are queued in the arbiter and join if the active one
// fails — so racing never multiplies Groq transcription by the
// candidate count, only by the rung count. Sniffed candidates come
// from background webRequest observation (media-sniff.mjs), merged
// with the DOM probe in startExactSession. Every try is recorded in
// session.attempts (source + origin + reason code + timestamps; never
// URLs); race losers finish as 'cancelled'/'race_lost'. Transient
// failures (network, timeout, 408/425/429/5xx) retry the same rung
// with backoff while the race continues around it; permanent failures
// (DRM, muxed-only, no captions, auth…) exhaust the rung immediately.
// Inapplicable rungs are logged as skipped with a reason instead of
// vanishing. Arbitration/classification live in exact-failover.js
// (window.LingoExactFailover).
const exactFailover = () => globalThis.LingoExactFailover || null;

// Attempt log, with a no-op stub if exact-failover.js somehow did not
// load — bookkeeping must never take exact preparation down with it
// (retries/failover still run; only the dashboard log is empty).
function exactNewAttemptLog() {
  const failover = exactFailover();
  if (failover?.AttemptLog) return new failover.AttemptLog();
  const entry = () => ({});
  return {
    entries: [], begin: entry, note: entry,
    retrying: (e) => e, finish: (e) => e, toJSON: () => []
  };
}

function exactAbortableSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(new Error('aborted')); return; }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => { clearTimeout(timer); reject(new Error('aborted')); };
    signal.addEventListener('abort', onAbort, {once: true});
  });
}

// Clean slate before a non-racing source (cache/clone) takes over:
// cues/coverage from a failed source must never be claimed by (or mixed
// into) the next one. Racing rungs get a fresh exactNewState() instead.
// Retries of the SAME source keep partial cues (CueStore dedupes the
// re-ingest), though the builder still re-fetches/re-transcribes.
function exactResetSourceState(session) {
  const engine = exactEngine();
  session.store = engine ? new engine.CueStore() : session.store;
  session.intervals = [];
  session.complete = false;
  session.sourceLanguage = '';
  session.duration = session.baseDuration || 0;
  session.frontier = session.anchor;
  session.coverageStart = session.anchor;
  session.error = '';
}

// Per-rung context: isolated state, an AbortController linked to the
// session signal (session stop aborts every rung; the arbiter aborts
// losers individually), and the commit-point ready() handshake.
function exactMakeCtx(session, entry) {
  const controller = new AbortController();
  if (session.abort.signal.aborted) controller.abort();
  else {
    session.abort.signal.addEventListener(
      'abort', () => controller.abort(), {once: true});
  }
  const ctx = {
    id: entry.id, source: entry.source, origin: entry.origin || '',
    priority: entry.priority, controller, signal: controller.signal,
    state: entry.state || exactNewState(session),
    adopted: Boolean(entry.adopted), cancelledByRace: false,
    ready() {
      if (!entry.arbiter) {
        // Cache/clone, or the sequential fallback if exact-failover.js
        // failed to load: first cues adopt + publish immediately.
        if (!ctx.adopted) exactAdoptState(session, ctx);
        return Promise.resolve(true);
      }
      return entry.arbiter.requestWin(entry.id);
    },
    withdrawReady() { entry.arbiter?.withdraw(entry.id); }
  };
  entry.ctx = ctx;
  return ctx;
}

// Run one rung with attempt logging + transient retries. `work(ctx)`
// returns {cacheable} on success, {skip: reasonCode} when the rung does
// not apply, or throws a coded error. Returns the work result on
// success, null on skip/failure/race-loss. Session abort propagates.
async function exactRunRung(session, entry, work) {
  const failover = exactFailover();
  const {source, origin = '', skipStatus = 'skipped'} = entry;
  const ctx = exactMakeCtx(session, entry);
  for (let tryNumber = 1; ; tryNumber += 1) {
    const attempt = session.attempts.begin({
      source, origin, tryNumber, priority: entry.priority
    });
    if (ctx.adopted) session.source = source;
    session.updatedAt = Date.now();
    try {
      const result = await work(ctx);
      if (result?.skip) {
        entry.arbiter?.fail(entry.id);
        session.attempts.finish(attempt, skipStatus, {reason: result.skip});
        session.updatedAt = Date.now();
        return null;
      }
      if (!ctx.state.store?.length) throw new Error('exact_no_cues');
      // Completed but lost the priority-grace race: discard, never publish.
      if (entry.arbiter && !(await ctx.ready())) {
        session.attempts.finish(attempt, 'cancelled', {reason: 'race_lost'});
        session.updatedAt = Date.now();
        return null;
      }
      if (ctx.adopted) exactSyncState(session, ctx);
      session.attempts.finish(attempt, 'succeeded', {
        reason: source === 'cache' ? 'cache_hit' : ''
      });
      session.updatedAt = Date.now();
      return result || {};
    } catch (error) {
      if (session.abort.signal.aborted) {
        session.attempts.finish(attempt, 'aborted', {reason: 'aborted'});
        throw error;
      }
      if (ctx.cancelledByRace || ctx.signal.aborted) {
        session.attempts.finish(attempt, 'cancelled', {reason: 'race_lost'});
        session.updatedAt = Date.now();
        return null;
      }
      const reason = failover ? failover.reasonCode(error) : 'exact_failed';
      const httpStatus = failover ? failover.reasonStatus(error) : 0;
      // The dashboard error names the highest-priority failure, not
      // whichever rung happened to fail last.
      if (entry.priority <= (session.lastErrorPriority ?? Infinity)) {
        session.lastError = reason;
        session.lastErrorPriority = entry.priority;
      }
      const delay = failover
        ? failover.retryDelayMs(reason, tryNumber - 1, httpStatus) : null;
      if (delay === null) {
        entry.arbiter?.fail(entry.id);
        session.attempts.finish(attempt, 'failed', {reason, httpStatus});
        session.updatedAt = Date.now();
        return null;
      }
      // Transient: withdraw readiness (others may win during backoff),
      // log the retry countdown, wait with jitter, retry same rung.
      // Partial buffered cues are kept. Race cancellation during the
      // wait finishes the attempt as cancelled, not failed.
      ctx.withdrawReady();
      const waitMs = Math.round(delay * (0.8 + Math.random() * 0.4));
      session.attempts.retrying(attempt, {reason, httpStatus, delayMs: waitMs});
      session.updatedAt = Date.now();
      exactPill(session, 'preparing');
      try {
        await exactAbortableSleep(waitMs, ctx.signal);
      } catch (sleepError) {
        if (session.abort.signal.aborted) {
          session.attempts.finish(attempt, 'aborted', {reason: 'aborted'});
          throw sleepError;
        }
        session.attempts.finish(attempt, 'cancelled', {reason: 'race_lost'});
        session.updatedAt = Date.now();
        return null;
      }
      session.attempts.finish(attempt, 'failed', {reason, httpStatus});
    }
  }
}

// Race all entries simultaneously (one active candidate per source
// kind; queued replacements join when the active candidate exhausts).
// Resolves when the winner's work settles — losers are already aborted
// and finish their attempt rows as they unwind, without blocking the
// winner — or when every entry has settled with no winner. A winner
// whose work ultimately fails resolves with result:null so the caller
// can still engage the clone fallback.
function exactRaceRungs(session, entries) {
  return new Promise((resolve) => {
    const failover = exactFailover();
    let arbiter = null;
    const byId = (id) => entries.find((entry) => entry.id === id);
    const finishIfDone = () => {
      const winner = arbiter?.winnerId ? byId(arbiter.winnerId) : null;
      if (winner?.settled) resolve({winner, result: winner.result || null});
      else if (entries.every((entry) => entry.settled)) {
        resolve({winner: null, result: null});
      }
    };
    if (failover?.RaceArbiter) {
      arbiter = new failover.RaceArbiter({
        onWinner: (id) => {
          const winner = byId(id);
          if (winner?.ctx) exactAdoptState(session, winner.ctx);
          session.updatedAt = Date.now();
          exactPill(session, 'preparing');
        },
        onCancel: (id) => {
          const loser = byId(id);
          if (!loser) return;
          loser.cancelled = true;
          if (loser.ctx) {
            loser.ctx.cancelledByRace = true;
            const error = new Error('race_lost');
            error.code = 'race_lost';
            loser.ctx.controller.abort(error);
          }
        }
      });
      for (const entry of entries) {
        entry.arbiter = arbiter;
        arbiter.add(entry.id, {priority: entry.priority, graceMs: entry.graceMs});
      }
    }
    session.race = {arbiter, entries};
    const start = (entry) => {
      entry.started = true;
      arbiter?.activate(entry.id);
      // Dashboard headline source before a winner: highest-priority
      // rung currently running.
      const running = entries.filter((e) => e.started && !e.settled)
        .sort((a, b) => a.priority - b.priority);
      if (!arbiter?.winnerId && running.length) session.source = running[0].source;
      exactRunRung(session, entry, entry.work)
        .then((result) => { entry.result = result; },
          (error) => { entry.error = error; })
        .finally(() => {
          entry.settled = true;
          session.updatedAt = Date.now();
          startReady();
          // Headline source tracks the highest-priority rung still
          // running until a winner adopts.
          if (!arbiter?.winnerId) {
            const running = entries.filter((e) => e.started && !e.settled)
              .sort((a, b) => a.priority - b.priority);
            if (running.length) session.source = running[0].source;
          }
          finishIfDone();
        });
    };
    const startReady = () => {
      if (arbiter?.winnerId || session.abort.signal.aborted) return;
      for (const entry of [...entries].sort((a, b) => a.priority - b.priority)) {
        if (entry.started || entry.settled) continue;
        const sameKindActive = entries.some((other) => other !== entry
          && other.source === entry.source && other.started && !other.settled);
        if (sameKindActive) continue;
        // Muxed extraction downloads video bytes only to discard them:
        // never start it speculatively. It joins only once every pure
        // rung (subtitles, pure audio, segment-template, queued
        // replacement candidates) has settled without a winner — a
        // winner cancels it before it ever starts.
        if (entry.source === 'hls-muxed-audio' && entries.some((other) =>
          other.source !== 'hls-muxed-audio' && !other.settled)) {
          continue;
        }
        // No arbiter (exact-failover.js missing): degrade to the old
        // sequential ladder rather than racing without arbitration.
        if (!arbiter && entries.some((other) => other.started && !other.settled)) {
          continue;
        }
        start(entry);
      }
    };
    session.abort.signal.addEventListener('abort', () => {
      arbiter?.cancelAll();
      for (const entry of entries) if (!entry.started) entry.settled = true;
      finishIfDone();
    }, {once: true});
    if (!entries.length) { resolve({winner: null, result: null}); return; }
    startReady();
    finishIfDone();
  });
}

// ---- Exact rolling-record fallbacks (clone #16 / PCM #17) ----------------
// Both tap the captured PCM (feed tee in begin(), anchors from
// source-bridge via background) and slice it on media time in
// exact-clone.js (CloneExactRecorder). Created speculatively at
// exact-start so audio is not lost while the race runs;
// transcription/upload only starts if the rung activates it.
//   clone-fallback: same-tab only, capture hears the clone ahead of
//     the muted main video. Never start a clone in low-latency — it
//     would echo to the user and pollute live captions.
//   pcm-rolling: low-latency only, no clone; capture hears the main
//     video at the playhead, anchored by exact-pcm-anchor main-media
//     anchors. Frontier therefore trails the playhead by one slice +
//     transcription and never leads on first pass — Exact switches on
//     seek-back/replay (>=60s coverage ahead) or covered-to-end, and
//     cues accumulate for SRT export. A muted main video (or DRM
//     silence) fails the rung via the recorder's silence check.
const EXACT_ROLLING = {
  'clone-fallback': {
    recorder: 'cloneRecorder', stats: 'cloneStats', ctx: 'cloneCtx',
    translatedAll: 'cloneTranslatedAll', idPrefix: 'clone',
    silentError: 'exact_clone_silent',
    transcribeFailedError: 'exact_clone_transcribe_failed',
    disposedError: 'exact_clone_disposed', failedError: 'exact_clone_failed',
    skipReason: 'clone_not_present',
    applies: (message) => Boolean(message.cloneFallback) && isSameTab(),
    seedAnchor: () => lastCloneAnchor
  },
  'pcm-rolling': {
    recorder: 'pcmRecorder', stats: 'pcmStats', ctx: 'pcmCtx',
    translatedAll: 'pcmTranslatedAll', idPrefix: 'pcm',
    silentError: 'exact_pcm_silent',
    transcribeFailedError: 'exact_pcm_transcribe_failed',
    disposedError: 'exact_pcm_disposed', failedError: 'exact_pcm_failed',
    skipReason: 'pcm_not_present',
    applies: (message) => Boolean(message.pcmFallback) && isLowLatency(),
    seedAnchor: () => lastPcmAnchor
  }
};

function exactMakeRollingRecorder(session, message, source) {
  const kind = EXACT_ROLLING[source];
  // Rolling state IS the session state (it runs alone, post-race), so
  // its ctx is adopted from the start and ingests publish immediately.
  const ctx = exactMakeCtx(session, {
    id: source, source,
    priority: (exactFailover()?.PRIORITY?.[source] ?? 13) * 10,
    state: session, adopted: true, arbiter: null
  });
  session[kind.ctx] = ctx;
  const recorder = new CloneExactRecorder({
    idPrefix: kind.idPrefix,
    silentError: kind.silentError,
    transcribeFailedError: kind.transcribeFailedError,
    disposedError: kind.disposedError,
    transcribe: async (chunk) => {
      // Existing Groq Whisper precise path (same request shape as
      // precise-pipeline.mjs), then Gemini batch translation, then the
      // exact-engine cue store with media-time interval coverage. The
      // content overlay AutoSwitch (lead >= 60s) consumes the frontier
      // exactIngest publishes; no content-side change needed.
      const cues = await exactWhisperChunk(session, message, chunk, ctx);
      const translated = await exactTranslate(session, message, cues, ctx);
      session[kind.translatedAll] = translated
        && session[kind.translatedAll] !== false;
      exactIngest(session, ctx, cues, [chunk.coreStartSec, chunk.coreEndSec]);
      return cues.length;
    },
    isCovered: (coreStart, coreEnd) => session.intervals.some(
      ([start, end]) => start <= coreStart + 1.5 && end >= coreEnd - 1.5),
    onCovered: (coreStart, coreEnd) => exactIngest(session, ctx, [], [coreStart, coreEnd]),
    onEvent: () => {
      session.updatedAt = Date.now();
      session[kind.stats] = recorder.stats();
    }
  });
  session[kind.recorder] = recorder;
  session[kind.stats] = recorder.stats();
  // Seed mapping from the anchor that predates exact-start.
  const seed = kind.seedAnchor();
  if (seed && Date.now() - seed.wallAt < 15000) {
    recorder.setAnchor({
      captureTime: seed.capture, mediaTime: seed.media,
      paused: seed.paused, rate: seed.rate
    });
  }
  return recorder;
}

// Post-race rolling rung (clone, then PCM). Realtime-bound and never
// "ready" until the media ends, so it cannot race the download rungs
// — the speculative PCM tap has been buffering since exact-start, so
// no audio was lost while the race ran. Runs until the media ends,
// the session stops, or the recorder fails (silence, Groq
// auth/quota) — live captions are untouched throughout.
async function exactRunRollingFallback(session, message, priorityOf, source) {
  const engine = exactEngine();
  const kind = EXACT_ROLLING[source];
  return exactRunRung(session, {
    id: source, source, origin: '',
    priority: priorityOf(source),
    state: session, adopted: true, arbiter: null
  }, async () => {
    if (!kind.applies(message)) return {skip: kind.skipReason};
    if (!message.groqReady) return {skip: 'exact_groq_unavailable'};
    engine.assertAudioOnly({kind: 'live-capture'});
    session[kind.translatedAll] = true;
    // Fresh recorder on a failover retry (e.g. Groq quota): the
    // speculative buffer is gone, recording resumes from the current
    // position; partial cues/intervals are kept by exactRunRung and
    // covered slices are skipped.
    const recorder = session[kind.recorder]
        && !session[kind.recorder].stats().error
      ? session[kind.recorder]
      : exactMakeRollingRecorder(session, message, source);
    exactPill(session, 'preparing');
    const result = await recorder.activate();
    session[kind.stats] = result;
    if (session.abort.signal.aborted) throw new Error('aborted');
    if (!result.ok) {
      const error = new Error(result.error || kind.failedError);
      error.code = result.error || kind.failedError;
      throw error;
    }
    exactRecomputeFrontier(session);
    session.complete = session.duration > 0
      && session.frontier >= session.duration - 0.5
      && !result.slicesFailed && !result.slicesDropped;
    return {cacheable: session.complete && session[kind.translatedAll] !== false};
  });
}

// ---- Exact MSE capture fallback (docs-20 #15) -----------------------------
// mse-capture.js (MAIN world) copies clear audio appends; the bridge
// base64-relays them to background, which forwards them here. Segments
// buffer speculatively in an MseAudioAssembler from exact-start (even
// before it: background forwards as soon as capture is injected, so a
// bounded pending buffer adopts the head). Assembler chunks queue as
// Blobs; transcription/upload starts only if the race yields no winner
// and this rung activates — a download-ahead winner never pays Groq for
// the rolling capture, and the realtime-bound rung never cancels one.
// Activation waits for chunks with honest deadlines: no segment at all
// in 60s (non-MSE/DRM player) or 180s without progress (paused/ended
// without coverage) fails over to the clone; partial cues already
// published are kept either way.
let exactPendingMse = null; // {tabId, at, payloads:[], bytes}

function exactMseNotify(session) {
  const mse = session?.mse;
  if (!mse) return;
  for (const resolve of mse.waiters) resolve();
  mse.waiters.clear();
}

function exactMakeMse(session) {
  const mse = {
    assembler: null, queue: [], queuedBytes: 0, droppedChunks: 0,
    waiters: new Set(), lastSegmentAt: 0, lastProgressAt: Date.now(),
    lastStatus: null, translatedAll: true, activated: false
  };
  mse.assembler = new MseAudioAssembler({
    // 30s primer: player buffer-ahead bursts often cover it at Start,
    // so the fallback can commit fast; then the standard schedule.
    chunkScheduleSec: [30, 120, 300, 600],
    startTimeSec: session.anchor,
    onChunk: (chunk) => {
      mse.queue.push(chunk);
      mse.queuedBytes += chunk.blob?.size || 0;
      mse.lastProgressAt = Date.now();
      // Bounded speculative queue: drop oldest (a hole the clone can
      // fill) rather than growing without limit during a long race.
      while (mse.queue.length > 64 || mse.queuedBytes > 96 * 1024 * 1024) {
        const dropped = mse.queue.shift();
        mse.queuedBytes -= dropped.blob?.size || 0;
        mse.droppedChunks += 1;
      }
      exactMseNotify(session);
    },
    onError: () => {}
  });
  session.mse = mse;
  return mse;
}

function exactMsePush(session, payload) {
  const mse = session?.mse;
  if (!mse || !payload || typeof payload.data !== 'string') return;
  try {
    const result = mse.assembler.push(payload);
    if (result.accepted) {
      mse.lastSegmentAt = Date.now();
      mse.lastProgressAt = mse.lastSegmentAt;
    }
  } catch { /* untrusted page bytes; assembler rejects defensively */ }
  session.updatedAt = Date.now();
  exactMseNotify(session);
}

function exactDropMse(session) {
  if (!session?.mse) return;
  session.mse.queue = [];
  session.mse.queuedBytes = 0;
  exactMseNotify(session);
  session.mse = null;
}

function exactCoverageMerged(state) {
  const merged = [];
  for (const [start, end] of [...state.intervals].sort((a, b) => a[0] - b[0])) {
    const last = merged[merged.length - 1];
    if (last && start <= last[1] + 1.5) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  return merged;
}

async function exactRunMseFallback(session, message, priorityOf) {
  const engine = exactEngine();
  return exactRunRung(session, {
    id: 'mse-capture', source: 'mse-capture', origin: '',
    priority: priorityOf('mse-capture'),
    state: session, adopted: true, arbiter: null
  }, async (ctx) => {
    if (!message.groqReady) return {skip: 'exact_groq_unavailable'};
    const mse = session.mse;
    if (!mse) return {skip: 'mse_not_captured'};
    engine.assertAudioOnly({kind: 'live-capture'});
    mse.activated = true;
    exactPill(session, 'preparing');
    const activatedAt = Date.now();
    let flushed = false;
    for (;;) {
      if (session.abort.signal.aborted) throw new Error('aborted');
      // Drain queued chunks in order; a chunk leaves the queue only
      // after Whisper+translate+ingest succeed, so a transient retry
      // re-enters here and resumes at the same chunk.
      while (mse.queue.length) {
        const chunk = mse.queue[0];
        if (!chunk.whisperReady) throw new Error('mse_needs_transmux');
        if (chunk.blob.size > 24 * 1024 * 1024) {
          throw new Error('exact_chunk_too_large');
        }
        chunk.idPrefix = 'mse';
        const cues = await exactWhisperChunk(session, message, chunk, ctx);
        const translated = await exactTranslate(session, message, cues, ctx);
        mse.translatedAll = translated && mse.translatedAll;
        exactIngest(session, ctx, cues, [chunk.coreStartSec, chunk.coreEndSec]);
        mse.queue.shift();
        mse.queuedBytes -= chunk.blob?.size || 0;
        mse.lastProgressAt = Date.now();
        const merged = exactCoverageMerged(session);
        session.complete = session.duration > 0 && merged.length === 1
          && merged[0][0] <= 1.5 && merged[0][1] >= session.duration - 1.5;
        exactRecomputeFrontier(session);
        if (session.complete) {
          return {cacheable: mse.translatedAll && !mse.droppedChunks};
        }
      }
      const now = Date.now();
      const stats = mse.assembler.stats;
      const hasCues = Boolean(session.store?.length);
      if (!stats.segmentsAccepted && !hasCues
          && now - activatedAt > 60000) {
        throw new Error('mse_no_segments');
      }
      if (now - mse.lastProgressAt > 180000) {
        if (!flushed) {
          // Stream may have ended without a final full window: flush
          // the tail once, then re-evaluate with whatever it emits.
          flushed = true;
          try { mse.assembler.flush(); } catch {}
          if (mse.queue.length) continue;
        }
        if (hasCues) return {cacheable: false}; // partial rolling exact
        throw new Error(stats.segmentsAccepted
          ? 'mse_no_chunk' : 'mse_no_segments');
      }
      // Wait for the next segment/chunk, bounded so deadlines and the
      // session abort are re-checked at least every 5s.
      await Promise.race([
        new Promise((resolve) => mse.waiters.add(resolve)),
        exactAbortableSleep(5000, session.abort.signal)
      ]).catch((error) => {
        if (session.abort.signal.aborted) throw error;
      });
    }
  });
}

async function runExactSession(session, message) {
  const engine = exactEngine();
  try {
    if (!engine) throw new Error('exact_engine_missing');
    session.store = new engine.CueStore();
    const fp = engine.fingerprint({
      url: message.url, title: session.title, duration: session.duration
    });
    // Source language is unknown before discovery, so the integrator keys
    // the cache on target language only ('auto' source, model 'exact');
    // the real source language is stored in the cache metadata.
    const key = engine.cacheKey(fp, {
      sourceLanguage: 'auto', targetLanguage: session.targetLanguage, model: 'exact'
    });
    exactCache ||= new engine.ExactCache();

    // Gate: saved exact caption file. Local and near-instant, so it
    // still runs alone before the race — racing it would only waste
    // quota when a saved file already exists.
    const failover = exactFailover();
    const priorityOf = (source, index = 0) =>
      (failover?.PRIORITY?.[source] ?? 99) * 10 + index;
    const graceOf = (source) => failover?.GRACE_MS?.[source] ?? 0;
    const cached = await exactRunRung(session, {
      id: 'cache', source: 'cache', origin: '', priority: priorityOf('cache'),
      state: session, adopted: true, arbiter: null, skipStatus: 'miss'
    }, async () => {
      let hit = null;
      try {
        hit = await exactCache.get(key, fp);
      } catch {
        const error = new Error('exact_cache_unavailable');
        error.code = 'exact_cache_unavailable';
        throw error;
      }
      if (!hit?.cues?.length) return {skip: 'cache_miss'};
      session.store = hit.cues;
      session.complete = true;
      session.duration = session.duration || hit.cues.cues[hit.cues.length - 1].end;
      session.intervals.push([0, session.duration]);
      exactRecomputeFrontier(session);
      for (let at = 0; at < hit.cues.cues.length; at += 400) {
        exactSend(session, 'exact-cues', hit.cues.cues.slice(at, at + 400));
      }
      return {cacheable: false, fromCache: true};
    }); // a cache miss is not a failure
    // A cache-store failure must not become the headline error if the
    // race then fails for its own reasons.
    session.lastError = '';
    session.lastErrorPriority = Infinity;
    if (cached) {
      session.cloneRecorder?.dispose(); // speculative taps no longer needed
      session.pcmRecorder?.dispose();
      exactDropMse(session);
      exactPill(session, 'cached');
      return;
    }

    // Candidates from the background probe; fall back to the single src
    // for messages that predate candidate probing.
    const candidates = Array.isArray(message.candidates) && message.candidates.length
      ? message.candidates
      : (message.src ? [{
          url: message.src,
          kind: /\.m3u8(\?|#|$)/i.test(message.src) ? 'hls'
            : /\.mpd(\?|#|$)/i.test(message.src) ? 'dash' : 'direct',
          origin: 'media'
        }] : []);
    const subtitleCandidates = candidates.filter((c) => c.kind === 'subtitle');
    const hlsCandidates = candidates.filter((c) => c.kind === 'hls');
    const dashCandidates = candidates.filter((c) => c.kind === 'dash');
    const audioCandidates = candidates.filter((c) => c.kind === 'audio');
    const directCandidates = candidates.filter((c) => c.kind === 'direct');
    const existingCandidateKeys = new Set(
      candidates.map((c) => `${c.kind}:${c.url}`));

    // Build the race: every applicable rung starts simultaneously
    // (one active candidate per kind; replacements queue in the
    // arbiter). Inapplicable kinds are noted as skipped up front.
    const entries = [];
    const addEntry = (source, origin, index, work) => entries.push({
      id: `${source}:${index}`, source, origin: origin || '',
      priority: priorityOf(source, index), graceMs: graceOf(source),
      work, started: false, settled: false, cancelled: false,
      result: null, error: null, ctx: null, arbiter: null
    });
    const noteSkip = (source, reason) => session.attempts.note({
      source, status: 'skipped', reason, priority: priorityOf(source)
    });

    // ---- candidate work factories -------------------------------------
    // One body per candidate kind, shared by the kind's own rung and by
    // the provider rung (which resolves a platform reference into the
    // same candidate shape, then dispatches here). Each factory gates
    // on assertAudioOnly before any fetch and releases its DNR lease.
    const subtitleWork = (candidate) => async (ctx) => {
      engine.assertAudioOnly({kind: 'subtitle-track'});
      const lease = exactRequestLease(candidate, message);
      try {
        const response = await lease.fetch(candidate.url, {
          credentials: 'include', signal: ctx.signal
        });
        if (!response.ok) {
          const error = new Error('subtitle_fetch_failed');
          error.status = response.status;
          throw error;
        }
        const text = await response.text();
        if (text.length > 5 * 1024 * 1024) throw new Error('subtitle_too_large');
        const cues = parseSubtitleCues(text, {format: candidate.ext || ''})
          .map((cue) => ({
            id: `sub:${cue.start.toFixed(3)}`, start: cue.start, end: cue.end,
            source: cue.text, translated: ''
          }));
        if (!cues.length) throw new Error('subtitle_empty');
        const lastEnd = cues[cues.length - 1].end;
        if (ctx.state.duration > 0 && lastEnd < ctx.state.duration * 0.5) {
          throw new Error('subtitle_coverage_mismatch');
        }
        if (candidate.lang) ctx.state.sourceLanguage = candidate.lang;
        const translatedAll = await exactTranslate(session, message, cues, ctx);
        ctx.state.duration = ctx.state.duration || lastEnd;
        ctx.state.complete = lastEnd >= ctx.state.duration - 2;
        exactIngest(session, ctx, cues, [0, lastEnd]);
        return {cacheable: translatedAll && ctx.state.complete};
      } finally { lease.release(); }
    };

    // muxed=true is the hls-muxed-audio rung: same candidates, but the
    // builder forces the lowest muxed variant and strips/discards the
    // video track in-module (TS demux / fMP4 trak+traf+mdat rebuild),
    // so chunks are audio-only and Whisper-ready exactly like the pure
    // rung's. Gated in exactRaceRungs until every pure rung settles.
    const hlsWork = (candidate, muxed = false) => async (ctx) => {
      engine.assertAudioOnly({
        kind: muxed ? 'muxed-audio-extraction' : 'audio-rendition'
      });
      const lease = exactRequestLease(candidate, message);
      try {
        let translatedAll = true;
        const result = await downloadExactHlsAudio(candidate.url, {
          signal: ctx.signal, startTimeSec: session.anchor,
          credentials: 'include', fetch: exactManifestFetch(candidate, lease.fetch),
          ...(muxed ? {allowMuxed: true, muxedOnly: true} : {}),
          onChunk: async (chunk) => {
            // TS/ADTS chunks need a transmux step this build does not
            // have; fail this candidate honestly instead of uploading
            // them as m4a — its replacement/next rung takes over.
            if (!chunk.whisperReady) {
              throw new Error(muxed
                ? 'hls_muxed_needs_transmux' : 'hls_needs_transmux');
            }
            if (muxed) chunk.idPrefix = 'hlsmux';
            if (chunk.blob.size > 24 * 1024 * 1024) throw new Error('exact_chunk_too_large');
            const cues = await exactWhisperChunk(session, message, chunk, ctx);
            translatedAll = await exactTranslate(session, message, cues, ctx)
              && translatedAll;
            exactIngest(session, ctx, cues, [chunk.coreStartSec, chunk.coreEndSec]);
          }
        });
        ctx.state.duration = result.durationSec || ctx.state.duration;
        ctx.state.complete = true;
        exactRecomputeFrontier(ctx.state);
        return {cacheable: translatedAll};
      } finally { lease.release(); }
    };

    const dashWork = (candidate) => async (ctx) => {
      engine.assertAudioOnly({kind: 'audio-rendition'});
      const lease = exactRequestLease(candidate, message);
      try {
        let translatedAll = true;
        const result = await downloadExactDashAudio(candidate.url, {
          signal: ctx.signal, startTimeSec: session.anchor,
          credentials: 'include', fetch: exactManifestFetch(candidate, lease.fetch),
          onChunk: async (chunk) => {
            if (!chunk.whisperReady) throw new Error('dash_needs_transmux');
            if (chunk.blob.size > 24 * 1024 * 1024) throw new Error('exact_chunk_too_large');
            if (chunk.language && !ctx.state.sourceLanguage) {
              ctx.state.sourceLanguage = chunk.language;
            }
            const cues = await exactWhisperChunk(session, message, chunk, ctx);
            translatedAll = await exactTranslate(session, message, cues, ctx)
              && translatedAll;
            exactIngest(session, ctx, cues, [chunk.coreStartSec, chunk.coreEndSec]);
          }
        });
        ctx.state.duration = result.durationSec || ctx.state.duration;
        if (result.source?.representation?.language) {
          ctx.state.sourceLanguage = result.source.representation.language;
        }
        ctx.state.complete = true;
        exactRecomputeFrontier(ctx.state);
        return {cacheable: translatedAll};
      } finally { lease.release(); }
    };

    const audioWork = (candidate) => async (ctx) => {
      engine.assertAudioOnly({kind: 'platform-audio'});
      const lease = exactRequestLease(candidate, message);
      try {
        const response = await lease.fetch(candidate.url, {
          credentials: 'include', signal: ctx.signal
        });
        if (!response.ok) {
          const error = new Error('audio_fetch_failed');
          error.status = response.status;
          throw error;
        }
        const declared = Number(response.headers.get('content-length')) || 0;
        if (declared > 24 * 1024 * 1024) throw new Error('exact_chunk_too_large');
        const blob = await response.blob();
        if (blob.size > 24 * 1024 * 1024) throw new Error('exact_chunk_too_large');
        const coreEndSec = ctx.state.duration > 0
          ? ctx.state.duration : Number.MAX_SAFE_INTEGER;
        const cues = await exactWhisperChunk(session, message, {
          blob,
          filename: `audio.${candidate.ext || 'mp3'}`,
          startSec: 0, coreStartSec: 0, coreEndSec
        }, ctx);
        const translatedAll = await exactTranslate(session, message, cues, ctx);
        if (!ctx.state.duration && cues.length) {
          ctx.state.duration = cues[cues.length - 1].end;
        }
        ctx.state.complete = true;
        exactIngest(session, ctx, cues, [0, ctx.state.duration]);
        return {cacheable: translatedAll};
      } finally { lease.release(); }
    };

    const directWork = (candidate) => async (ctx) => {
      engine.assertAudioOnly({kind: 'direct-audio-track'});
      const lease = exactRequestLease(candidate, message);
      try {
        const runDirect = (startAt, endAt) => prepareDirectExact({
          url: candidate.url, groqKey: message.groqApiKey, geminiKey: message.apiKey,
          targetLanguage: session.targetLanguage, startAt, endAt,
          signal: ctx.signal, fetchImpl: lease.fetch, credentials: 'include',
          onEvent: (event) => {
            if (event.type === 'chunk-done' && event.status !== 'failed') {
              exactIngest(session, ctx, event.cues || [],
                [event.chunk.coreStart, event.chunk.coreEnd]);
            }
          }
        });
        // Primer starts at the playhead for fastest first-exact; the
        // direct builder has no backfill, so cover [0, playhead] in a
        // second pass before calling the file complete/cacheable.
        const forward = await runDirect(session.anchor, null);
        ctx.state.duration = forward.duration || ctx.state.duration;
        ctx.state.sourceLanguage = forward.language || '';
        ctx.state.complete = Boolean(forward.ok);
        let cacheable = ctx.state.complete && !forward.translationError;
        if (session.anchor > 1) {
          try {
            const backfill = await runDirect(0, session.anchor);
            ctx.state.complete = ctx.state.complete && Boolean(backfill.ok);
            cacheable = cacheable && !backfill.translationError;
          } catch (error) {
            if (ctx.signal.aborted) throw error;
            ctx.state.complete = false;
            cacheable = false;
          }
        }
        exactRecomputeFrontier(ctx.state);
        return {cacheable};
      } finally { lease.release(); }
    };

    // Signed-URL refresh: a 401/403 before any cue landed usually
    // means the signature expired between probe and fetch. Ask the
    // background to re-probe the tab once and rerun this candidate
    // kind with the fresh URL; partial cues never mix timelines.
    const withSignedRefresh = (kind, factory) => (candidate) => async (ctx) => {
      try {
        return await factory(candidate)(ctx);
      } catch (error) {
        const status = Number(error?.status)
          || Number(String(error?.code || error?.message || '')
            .match(/_(401|403)$/)?.[1]) || 0;
        if (ctx.signal.aborted || ctx.state.store?.length
            || (status !== 401 && status !== 403)) throw error;
        const refreshed = await chrome.runtime.sendMessage({
          target: 'background', type: 'exact-refresh',
          tabId: session.tabId, kind, url: candidate.url
        }).catch(() => null);
        const fresh = refreshed?.candidate;
        if (!fresh?.url || fresh.url === candidate.url) throw error;
        ctx.state = exactNewState(session);
        return factory({...candidate, ...fresh, kind})(ctx);
      }
    };
    const candidateWork = {
      subtitle: withSignedRefresh('subtitle', subtitleWork),
      hls: withSignedRefresh('hls', hlsWork),
      // Signed-refresh re-probes as kind 'hls' (same candidate pool).
      hlsMuxed: withSignedRefresh('hls',
        (candidate) => hlsWork(candidate, true)),
      dash: withSignedRefresh('dash', dashWork),
      audio: withSignedRefresh('audio', audioWork),
      direct: withSignedRefresh('direct', directWork)
    };

    // YouTube subtitle track (zero audio download).
    addEntry('youtube-timedtext', '', 0, async (ctx) => {
      const youtube = globalThis.LingoExactYouTube;
      const videoId = youtube?.detectVideoId({url: message.url})
        || (message.embedUrl
          ? youtube?.detectVideoId({url: message.embedUrl}) : null);
      if (!videoId) return {skip: 'not_youtube'};
      engine.assertAudioOnly({kind: 'subtitle-track'});
      const result = await youtube.getExactCues({
        url: message.url, videoId, apiKey: message.apiKey,
        targetLanguage: session.targetLanguage,
        playheadSeconds: session.anchor, signal: ctx.signal,
        onBatch: (chunk) => {
          if (chunk.length) {
            exactIngest(session, ctx, chunk, [
              Math.min(...chunk.map((cue) => cue.start)),
              Math.max(...chunk.map((cue) => cue.end))
            ]);
          }
        }
      });
      ctx.state.duration = result.durationSeconds || ctx.state.duration;
      ctx.state.sourceLanguage = result.sourceLanguage || '';
      ctx.state.complete = Boolean(result.complete);
      exactIngest(session, ctx, result.cues, [0, ctx.state.duration]);
      return {cacheable: ctx.state.complete && Boolean(result.translated)};
    });

    // Native subtitle track file (.vtt/.srt/.ttml/.ass seen by webRequest
    // or named by the player config). Zero audio download, no Groq
    // needed; a coverage guard rejects ad/preview tracks whose cues end
    // far before the video does.
    if (!subtitleCandidates.length) noteSkip('subtitle-track', 'no_subtitle_source');
    subtitleCandidates.forEach((candidate, index) => {
      addEntry('subtitle-track', candidate.origin, index, candidateWork.subtitle(candidate));
    });

    // textTracks cue harvest: cues the player already loaded into a
    // showing/hidden track (page probe -> player-config validation).
    // Zero fetch, but possibly partial (only loaded cues, capped), so
    // the same coverage guard applies and completeness is only claimed
    // when the cues reach the end of a known duration.
    const cueTracks = (Array.isArray(message.cueTracks) ? message.cueTracks : [])
      .filter((track) => track && Array.isArray(track.cues) && track.cues.length)
      .map((track) => ({
        ...track,
        lastEnd: Math.max(...track.cues.map((cue) => Number(cue.end) || 0))
      }))
      .sort((a, b) => {
        const target = String(session.targetLanguage || '').split('-')[0];
        const score = (track) =>
          (track.lang && track.lang === target ? 1e9 : 0)
          + track.lastEnd * 1000 + track.cues.length;
        return score(b) - score(a);
      })
      .slice(0, 3);
    if (!cueTracks.length) noteSkip('cue-track', 'no_cue_track');
    cueTracks.forEach((track, index) => {
      addEntry('cue-track', track.lang || '', index, async (ctx) => {
        engine.assertAudioOnly({kind: 'subtitle-track'});
        const cues = track.cues.map((cue) => ({
          id: `cue:${Number(cue.start).toFixed(3)}`,
          start: Number(cue.start), end: Number(cue.end),
          source: String(cue.text || '').trim(), translated: ''
        })).filter((cue) => cue.source && cue.end > cue.start);
        if (!cues.length) throw new Error('cue_track_empty');
        const lastEnd = cues[cues.length - 1].end;
        if (ctx.state.duration > 0 && lastEnd < ctx.state.duration * 0.5) {
          throw new Error('cue_track_partial');
        }
        if (track.lang) ctx.state.sourceLanguage = track.lang;
        const translatedAll = await exactTranslate(session, message, cues, ctx);
        ctx.state.complete = ctx.state.duration > 0
          && lastEnd >= ctx.state.duration - 2;
        exactIngest(session, ctx, cues, [cues[0].start, lastEnd]);
        return {cacheable: translatedAll && ctx.state.complete};
      });
    });

    // HLS subtitle rendition (segmented WebVTT/TTML in the master).
    // Zero audio download and no Groq needed; also the DRM path, since
    // native subtitles stay clear when the audio rendition is walled.
    if (!hlsCandidates.length) noteSkip('hls-subtitle-rendition', 'no_hls_source');
    hlsCandidates.forEach((candidate, index) => {
      addEntry('hls-subtitle-rendition', candidate.origin, index, async (ctx) => {
        engine.assertAudioOnly({kind: 'subtitle-track'});
        const lease = exactRequestLease(candidate, message);
        try {
          const result = await downloadExactHlsSubtitles(candidate.url, {
            signal: ctx.signal, credentials: 'include',
            fetch: exactManifestFetch(candidate, lease.fetch),
            targetLanguage: session.targetLanguage,
            parseCues: (text) => parseSubtitleCues(text)
          });
          const cues = result.cues.map((cue) => ({
            id: `hlssub:${cue.start.toFixed(3)}`,
            start: cue.start, end: cue.end, source: cue.text, translated: ''
          }));
          const lastEnd = cues[cues.length - 1].end;
          if (ctx.state.duration > 0 && lastEnd < ctx.state.duration * 0.5) {
            throw new Error('subtitle_coverage_mismatch');
          }
          if (result.language) ctx.state.sourceLanguage = result.language;
          const translatedAll = await exactTranslate(session, message, cues, ctx);
          ctx.state.duration = ctx.state.duration || result.durationSec || lastEnd;
          ctx.state.complete = lastEnd >= ctx.state.duration - 2;
          exactIngest(session, ctx, cues, [0, lastEnd]);
          return {cacheable: translatedAll && ctx.state.complete};
        } finally { lease.release(); }
      });
    });

    // DASH text AdaptationSet (TTML/WebVTT/stpp/wvtt in the MPD).
    // Zero audio download, no Groq needed; the DRM path for DASH,
    // since native text stays clear when audio is walled.
    if (!dashCandidates.length) noteSkip('dash-text-rendition', 'no_dash_text_source');
    dashCandidates.forEach((candidate, index) => {
      addEntry('dash-text-rendition', candidate.origin, index, async (ctx) => {
        engine.assertAudioOnly({kind: 'subtitle-track'});
        const lease = exactRequestLease(candidate, message);
        try {
          const result = await downloadExactDashSubtitles(candidate.url, {
            signal: ctx.signal, credentials: 'include',
            fetch: exactManifestFetch(candidate, lease.fetch),
            targetLanguage: session.targetLanguage,
            parseCues: (text) => parseSubtitleCues(text)
          });
          const cues = result.cues.map((cue) => ({
            id: `dashtext:${cue.start.toFixed(3)}`,
            start: cue.start, end: cue.end, source: cue.text, translated: ''
          }));
          if (!cues.length) throw new Error('dash_text_empty');
          const lastEnd = cues[cues.length - 1].end;
          if (ctx.state.duration > 0 && lastEnd < ctx.state.duration * 0.5) {
            throw new Error('subtitle_coverage_mismatch');
          }
          if (result.language) ctx.state.sourceLanguage = result.language;
          const translatedAll = await exactTranslate(session, message, cues, ctx);
          ctx.state.duration = ctx.state.duration || result.durationSec || lastEnd;
          ctx.state.complete = lastEnd >= ctx.state.duration - 2;
          exactIngest(session, ctx, cues, [0, lastEnd]);
          return {cacheable: translatedAll && ctx.state.complete};
        } finally { lease.release(); }
      });
    });

    // Provider adapters (JW / Vimeo / Cloudflare / Brightcove/Mux/Bunny): one GET
    // resolves the platform reference into caption/audio/manifest
    // candidates, dispatched through the same factories above in
    // provider-preference order (captions, audio, manifests). Candidates
    // already racing under their own kind are skipped so the provider
    // rung never double-transcribes the same source. Brightcove without
    // an exposed policy key is an honest skip, not a failure.
    const providerRefs = (Array.isArray(message.providerRefs)
      ? message.providerRefs : [])
      .filter((ref) => ref && /^https?:\/\//i.test(String(ref.url || '')))
      .slice(0, 3);
    if (!providerRefs.length) noteSkip('provider', 'no_provider_ref');
    providerRefs.forEach((ref, index) => {
      addEntry('provider', ref.provider || '', index, async (ctx) => {
        engine.assertAudioOnly({kind: 'subtitle-track'});
        const lease = exactRequestLease(
          {referer: ref.referer || message.url}, message);
        try {
          let result = null;
          try {
            result = await resolveProvider(ref.url, {
              fetch: lease.fetch, signal: ctx.signal, timeoutMs: 8000
            });
          } catch (error) {
            if (error?.code === 'brightcove_policy_key_missing') {
              return {skip: 'brightcove_policy_key_missing'};
            }
            throw error;
          }
          if (!result) return {skip: 'no_provider_ref'};
          if (!result.candidates?.length) {
            throw new Error('provider_no_candidates');
          }
          const usable = result.candidates.filter((candidate) =>
            candidateWork[candidate.kind]
            && !existingCandidateKeys.has(`${candidate.kind}:${candidate.url}`)
            && (message.groqReady || candidate.kind === 'subtitle'));
          if (!usable.length) {
            return {skip: message.groqReady
              ? 'provider_candidates_duplicate' : 'exact_groq_unavailable'};
          }
          let lastError = null;
          for (const candidate of usable.slice(0, 6)) {
            try {
              if (result.durationSeconds && !ctx.state.duration) {
                ctx.state.duration = result.durationSeconds;
              }
              return await candidateWork[candidate.kind](
                {...candidate, referer: candidate.referer || ref.referer
                  || message.url})(ctx);
            } catch (error) {
              if (ctx.signal.aborted) throw error;
              lastError = error;
              // Partial cues from a failed candidate must not mix with
              // the next candidate's timeline; if cues already landed
              // (and may have won the race) the failure stands.
              if (ctx.state.store?.length) throw error;
              ctx.state = exactNewState(session);
            }
          }
          throw lastError || new Error('provider_no_candidates');
        } finally { lease.release(); }
      });
    });

    // HLS audio rendition, per candidate (media src first, then
    // sniffed). Each candidate is its own logged attempt series.
    if (!hlsCandidates.length) noteSkip('hls-audio-rendition', 'no_hls_source');
    else if (!message.groqReady) {
      // Precondition missing: one honest skip, not a failure per candidate.
      noteSkip('hls-audio-rendition', 'exact_groq_unavailable');
    }
    (message.groqReady ? hlsCandidates : []).forEach((candidate, index) => {
      addEntry('hls-audio-rendition', candidate.origin, index, candidateWork.hls(candidate));
    });

    // DASH audio AdaptationSet, per candidate (media src first, then
    // player-config/sniffed). exact-dash.js selects the lowest-bitrate
    // audio representation, refuses DRM/live/muxed manifests, fetches
    // segments 8-parallel and prepends the init segment to every chunk.
    if (!dashCandidates.length) noteSkip('dash-audio-rendition', 'no_dash_source');
    else if (!message.groqReady) {
      noteSkip('dash-audio-rendition', 'exact_groq_unavailable');
    }
    (message.groqReady ? dashCandidates : []).forEach((candidate, index) => {
      addEntry('dash-audio-rendition', candidate.origin, index, candidateWork.dash(candidate));
    });

    // Sniffed pure-audio file (.mp3/.aac/.m4a/.ogg/.opus/.wav seen by
    // webRequest). Audio-only by kind classification; whole file to
    // Whisper, so only up to Groq's 24MB cap — longer files fall
    // through to their direct-track twin candidate.
    if (!audioCandidates.length) noteSkip('audio-file', 'no_audio_source');
    else if (!message.groqReady) noteSkip('audio-file', 'exact_groq_unavailable');
    (message.groqReady ? audioCandidates : []).forEach((candidate, index) => {
      addEntry('audio-file', candidate.origin, index, candidateWork.audio(candidate));
    });

    // Direct MP4/WebM audio track, per candidate.
    if (!directCandidates.length) noteSkip('direct-audio-track', 'no_direct_source');
    else if (!message.groqReady) {
      noteSkip('direct-audio-track', 'exact_groq_unavailable');
    }
    (message.groqReady ? directCandidates : []).forEach((candidate, index) => {
      addEntry('direct-audio-track', candidate.origin, index, candidateWork.direct(candidate));
    });

    // Segment-template inference: no manifest was ever seen, but the
    // player fetched numbered media segments (background observations).
    // exact-segments.js infers the numeric template, byte-sniffs the
    // audio-only gate before any bulk fetch, and streams chunks like
    // the HLS/DASH rungs.
    const segmentObservations = Array.isArray(message.segmentObservations)
      ? message.segmentObservations.filter((obs) => obs && obs.url) : [];
    if (segmentObservations.length < 3) {
      noteSkip('segment-template', 'no_segment_observations');
    } else if (!message.groqReady) {
      noteSkip('segment-template', 'exact_groq_unavailable');
    } else {
      addEntry('segment-template', 'sniffed', 0, async (ctx) => {
        engine.assertAudioOnly({kind: 'audio-rendition'});
        const lease = exactRequestLease({referer: message.url}, message);
        try {
          let translatedAll = true;
          const result = await downloadExactSegmentAudio(segmentObservations, {
            signal: ctx.signal, fetch: lease.fetch, credentials: 'include',
            durationSec: session.duration > 0 ? session.duration : undefined,
            startTimeSec: session.anchor,
            onChunk: async (chunk) => {
              if (!chunk.whisperReady) throw new Error('segment_needs_transmux');
              if (chunk.blob.size > 24 * 1024 * 1024) {
                throw new Error('exact_chunk_too_large');
              }
              chunk.idPrefix = 'seg';
              const cues = await exactWhisperChunk(session, message, chunk, ctx);
              translatedAll = await exactTranslate(session, message, cues, ctx)
                && translatedAll;
              exactIngest(session, ctx, cues,
                [chunk.coreStartSec, chunk.coreEndSec]);
            }
          });
          ctx.state.duration = result.durationSec || ctx.state.duration;
          ctx.state.complete = true;
          exactRecomputeFrontier(ctx.state);
          return {cacheable: translatedAll};
        } finally { lease.release(); }
      });
    }

    // Muxed HLS audio extraction: same HLS candidates as the pure
    // hls-audio-rendition rung, but the lowest muxed variant with the
    // video track stripped/discarded in-module. After segment-template
    // and before the post-race MSE capture in ladder order; the race
    // scheduler holds it until every pure rung has settled, so video
    // bytes are never downloaded speculatively while a subtitle or
    // pure-audio source might still win.
    if (!hlsCandidates.length) noteSkip('hls-muxed-audio', 'no_hls_source');
    else if (!message.groqReady) {
      noteSkip('hls-muxed-audio', 'exact_groq_unavailable');
    }
    (message.groqReady ? hlsCandidates : []).forEach((candidate, index) => {
      addEntry('hls-muxed-audio', candidate.origin, index,
        candidateWork.hlsMuxed(candidate));
    });

    // All rungs race; the priority winner has already adopted +
    // published its buffered cues and cancelled the rest by the time
    // this resolves. result is null if every rung failed/skipped, or
    // if the winner's work failed after committing.
    const race = await exactRaceRungs(session, entries);
    if (session.abort.signal.aborted) return;
    let winner = race.result;

    if (!winner) {
      // MSE appendBuffer capture fallback (#15): segments have been
      // buffering speculatively in the assembler since exact-start
      // (mse-capture.js in the page, relayed by the bridge/background);
      // transcription starts only now, so a race winner never pays for
      // it. Realtime-bound like the clone, hence post-race — but ahead
      // of the clone, since tfdt timing is exact and it needs no
      // same-tab clone. Partial cues it publishes stay in the session
      // store for the clone to fill around, never reset away.
      exactResetSourceState(session);
      winner = await exactRunMseFallback(session, message, priorityOf);
      if (session.abort.signal.aborted) return;
    }

    if (!winner) {
      // Rolling record fallbacks (exact-clone.js recorder): clone
      // first (same-tab), then PCM rolling (low-latency). Exactly one
      // applies per presentation mode — the other logs as skipped, so
      // in low-latency PCM runs instead of the clone, and in same-tab
      // it never taps clone audio under a main-media mapping. Partial
      // MSE cues/intervals are kept for the recorder to fill around
      // (covered slices are skipped); a clean slate only when the
      // store is still empty.
      if (!session.store?.length) exactResetSourceState(session);
      winner = await exactRunRollingFallback(
        session, message, priorityOf, 'clone-fallback');
      if (session.abort.signal.aborted) return;
    }

    if (!winner) {
      if (!session.store?.length) exactResetSourceState(session);
      winner = await exactRunRollingFallback(
        session, message, priorityOf, 'pcm-rolling');
      if (session.abort.signal.aborted) return;
    }

    if (!winner) {
      session.error = session.lastError || 'exact_no_source';
      session.updatedAt = Date.now();
      exactPill(session, 'failed');
      return;
    }

    // Race winner (or fallback) won: drop the speculative rolling/MSE
    // buffers. (Rolling rung winner already finished its recorder;
    // dispose is a no-op there.)
    if (!session.cloneRecorder?.stats().activated) session.cloneRecorder?.dispose();
    if (!session.pcmRecorder?.stats().activated) session.pcmRecorder?.dispose();
    exactDropMse(session);
    exactRecomputeFrontier(session);
    exactPill(session, session.complete ? 'exact' : 'preparing');
    if (winner.cacheable && session.complete && session.coverageStart <= 1) {
      await exactCache.put(key, {
        fingerprint: fp, sourceLanguage: session.sourceLanguage || 'auto',
        targetLanguage: session.targetLanguage, model: 'exact',
        cues: session.store, complete: true
      }).catch(() => {});
    }
  } catch (error) {
    if (session.abort.signal.aborted) return;
    const failover = exactFailover();
    session.error = failover ? failover.reasonCode(error) : 'exact_failed';
    session.updatedAt = Date.now();
    exactPill(session, 'failed');
  }
}

function exactStart(message) {
  exactStop();
  const session = {
    tabId: message.tabId,
    title: message.title || '',
    url: message.url || '',
    startedAt: Date.now(),
    updatedAt: Date.now(),
    targetLanguage: message.targetLanguage || 'en',
    anchor: Math.max(0, Number(message.currentTime) || 0),
    duration: Math.max(0, Number(message.duration) || 0),
    baseDuration: Math.max(0, Number(message.duration) || 0),
    phase: 'preparing', source: '', sourceLanguage: '',
    frontier: Math.max(0, Number(message.currentTime) || 0),
    coverageStart: Math.max(0, Number(message.currentTime) || 0),
    complete: false, intervals: [], store: null, error: '', lastError: '',
    lastErrorPriority: Infinity, race: null,
    attempts: exactNewAttemptLog(),
    cloneRecorder: null, cloneStats: null, cloneTranslatedAll: true,
    cloneCtx: null,
    pcmRecorder: null, pcmStats: null, pcmTranslatedAll: true,
    pcmCtx: null, mse: null,
    abort: new AbortController()
  };
  exactSession = session;
  // Speculative rolling tap: buffer captured PCM from now so the
  // fallback does not lose the head while the race runs. Nothing is
  // transcribed/uploaded unless its rung activates it. Clone in
  // same-tab, main-media PCM in low-latency — never both.
  if (message.cloneFallback && message.groqReady && isSameTab()) {
    try {
      exactMakeRollingRecorder(session, message, 'clone-fallback');
    } catch { session.cloneRecorder = null; }
  }
  if (message.pcmFallback && message.groqReady && isLowLatency()) {
    try {
      exactMakeRollingRecorder(session, message, 'pcm-rolling');
    } catch { session.pcmRecorder = null; }
  }
  // Speculative MSE assembler: capture was injected with the player
  // probe before exact-start, so adopt any pending head segments the
  // background already forwarded. Nothing is transcribed unless the
  // MSE fallback activates after the race. Without Groq the rung can
  // never run, so bytes are not buffered at all.
  if (message.groqReady) {
    try {
      exactMakeMse(session);
      if (exactPendingMse && exactPendingMse.tabId === session.tabId
          && Date.now() - exactPendingMse.at < 60000) {
        for (const payload of exactPendingMse.payloads) {
          exactMsePush(session, payload);
        }
      }
    } catch { session.mse = null; }
  }
  exactPendingMse = null;
  exactPill(session, 'preparing');
  void runExactSession(session, message);
}

function exactStop() {
  exactPendingMse = null;
  if (!exactSession) return;
  const session = exactSession;
  exactSession = null;
  session.race?.arbiter?.cancelAll();
  session.abort.abort(); // linked rung controllers abort with it
  try { session.cloneRecorder?.dispose(); } catch {}
  try { session.pcmRecorder?.dispose(); } catch {}
  exactDropMse(session);
}

// Dashboard snapshot: current exact preparation, no cue payloads.
function exactStatus() {
  const session = exactSession;
  if (!session) return {ok: true, exact: null};
  const engine = exactEngine();
  const merged = [];
  for (const [start, end] of [...session.intervals].sort((a, b) => a[0] - b[0])) {
    const last = merged[merged.length - 1];
    if (last && start <= last[1] + 1.5) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  const coverageSeconds = merged.reduce((sum, [a, b]) => sum + Math.max(0, b - a), 0);
  const plan = engine && session.duration > 0 ? engine.planChunks(session.duration) : [];
  const chunksDone = plan.filter((chunk) => merged.some(([a, b]) =>
    a <= chunk.coreStart + 1.5 && b >= chunk.coreEnd - 1.5)).length;
  return {ok: true, exact: {
    title: session.title, url: session.url, source: session.source,
    phase: session.phase, error: session.error || '',
    targetLanguage: session.targetLanguage,
    sourceLanguage: session.sourceLanguage || '',
    anchor: session.anchor, duration: session.duration,
    frontier: session.frontier, coverageStart: session.coverageStart,
    coverageSeconds, complete: session.complete,
    cueCount: session.store?.length || 0,
    intervals: merged, chunksDone, chunksTotal: plan.length,
    // Failover attempt log: source + origin + reason code + timestamps.
    // Never contains media URLs (signed tokens stay out of the dashboard).
    attempts: session.attempts?.toJSON ? session.attempts.toJSON() : [],
    // Parallel race snapshot (source names only, never URLs): winner
    // plus rungs still running/queued at poll time.
    race: session.race ? (() => {
      const sourceOf = (id) => session.race.entries
        .find((entry) => entry.id === id)?.source || id;
      const snap = session.race.arbiter?.snapshot()
        || {winner: null, running: [], ready: [], queued: []};
      return {
        winner: snap.winner ? sourceOf(snap.winner) : null,
        running: snap.running.map(sourceOf),
        ready: snap.ready.map(sourceOf),
        queued: snap.queued.map(sourceOf)
      };
    })() : null,
    clone: session.cloneRecorder ? session.cloneRecorder.stats() : (session.cloneStats || null),
    pcm: session.pcmRecorder ? session.pcmRecorder.stats() : (session.pcmStats || null),
    // MSE capture snapshot: assembler counters + queued chunks only,
    // never segment bytes.
    mse: session.mse ? {
      stats: {...session.mse.assembler.stats},
      queuedChunks: session.mse.queue.length,
      queuedBytes: session.mse.queuedBytes,
      droppedChunks: session.mse.droppedChunks,
      activated: session.mse.activated,
      lastSegmentAt: session.mse.lastSegmentAt || null,
      lastStatus: session.mse.lastStatus?.event || ''
    } : null,
    startedAt: session.startedAt, updatedAt: session.updatedAt
  }};
}

function exactExportSrt() {
  const engine = exactEngine();
  if (!engine || !exactSession?.store?.length) {
    return {ok: false, error: 'exact_no_cues'};
  }
  return {
    ok: true,
    srt: engine.exportSRT(exactSession.store),
    filename: engine.srtFilename(exactSession.title, exactSession.targetLanguage)
  };
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.target !== 'offscreen') return false;
  (async () => {
    // Exact messages are handled separately and must never throw into the
    // catch below, which tears down the live capture session.
    if (typeof message.type === 'string' && message.type.startsWith('exact-')) {
      try {
        if (message.type === 'exact-start') { exactStart(message); sendResponse({ok: true}); }
        else if (message.type === 'exact-stop') { exactStop(); sendResponse({ok: true}); }
        else if (message.type === 'exact-export-srt') sendResponse(exactExportSrt());
        else if (message.type === 'exact-status') sendResponse(exactStatus());
        else if (message.type === 'exact-mse-segment') {
          // Forwarded by background from the bridge (capture tab only,
          // gated there). Before exact-start, buffer a bounded head so
          // the assembler does not lose the first appends.
          const payload = message.payload;
          if (payload && typeof payload.data === 'string') {
            if (exactSession && message.tabId === exactSession.tabId) {
              exactMsePush(exactSession, payload);
            } else if (!exactSession) {
              if (!exactPendingMse || exactPendingMse.tabId !== message.tabId
                  || Date.now() - exactPendingMse.at > 60000) {
                exactPendingMse = {
                  tabId: message.tabId, at: Date.now(), payloads: [], bytes: 0
                };
              }
              const bytes = Number(payload.byteLength) || payload.data.length;
              if (exactPendingMse.payloads.length < 512
                  && exactPendingMse.bytes + bytes <= 32 * 1024 * 1024) {
                exactPendingMse.payloads.push(payload);
                exactPendingMse.bytes += bytes;
              }
            }
          }
          sendResponse({ok: true});
        }
        else if (message.type === 'exact-mse-status') {
          if (exactSession && message.tabId === exactSession.tabId
              && exactSession.mse) {
            exactSession.mse.lastStatus = message.payload || null;
            exactSession.updatedAt = Date.now();
            exactMseNotify(exactSession);
          }
          sendResponse({ok: true});
        }
        else if (message.type === 'exact-clone-anchor') {
          // Clone media-time mapping for the exact recorder only; the
          // same-tab anchor/silence state is deliberately untouched.
          lastCloneAnchor = {
            capture: captureTimeline, media: Number(message.mediaTime) || 0,
            paused: Boolean(message.paused), rate: Number(message.rate) || 1,
            wallAt: Date.now()
          };
          exactSession?.cloneRecorder?.setAnchor({
            captureTime: captureTimeline, mediaTime: Number(message.mediaTime) || 0,
            paused: Boolean(message.paused), rate: Number(message.rate) || 1,
            ended: Boolean(message.ended)
          });
          sendResponse({ok: true});
        }
        else if (message.type === 'exact-pcm-anchor') {
          // Main-media mapping for the low-latency PCM rolling
          // recorder only. Background gates capture-tab + active +
          // not same-tab; here low-latency is required too, so
          // synchronized-player anchors (relayed, no exact session)
          // never seed a stale mapping into a later session.
          if (isLowLatency()) {
            lastPcmAnchor = {
              capture: captureTimeline, media: Number(message.mediaTime) || 0,
              paused: Boolean(message.paused), rate: Number(message.rate) || 1,
              wallAt: Date.now()
            };
            exactSession?.pcmRecorder?.setAnchor({
              captureTime: captureTimeline, mediaTime: Number(message.mediaTime) || 0,
              paused: Boolean(message.paused), rate: Number(message.rate) || 1,
              ended: Boolean(message.ended)
            });
          }
          sendResponse({ok: true});
        }
        else sendResponse({ok: false, error: 'exact_unknown'});
      } catch (error) {
        sendResponse({ok: false, error: error.message || 'exact_failed'});
      }
      return;
    }
    if (message.type === 'start') await begin(message.streamId, message.config, message.apiKey, message.groqApiKey);
    else if (message.type === 'stop') await end();
    else if (message.type === 'source-seek') handleSourceSeek(message);
    else if (message.type === 'same-tab-anchor') setSameTabAnchor(message.mediaTime, message.paused, message.rate);
    else if (message.type === 'audio') {
      config = normalizeSettings({...config, ...message.config, sameTabSync: config?.sameTabSync, syncLeadSeconds: config?.syncLeadSeconds});
      if (precisePipeline) precisePipeline.dubEnabled = config.synchronizedOutput?.dubAudioEnabled !== false;
      applyVolumes();
    }
    sendResponse({ok: true});
  })().catch(async (error) => {
    await end(false).catch(() => {});
    await report({active: false, status: 'error', error: error.message});
    sendResponse({ok: false, error: error.message});
  });
  return true;
});
