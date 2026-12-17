import {
  audioChannelVolume,
  audioMessage,
  base64ToBytes,
  captionSegments,
  liveUrl,
  mergeTranscript,
  normalizeSettings,
  normalizeSourceLanguage,
  outputMix,
  setupMessage,
  srt,
  toWhisperLanguageCode,
  wavHeader
} from './core.mjs';
import {PreciseDubbingPipeline} from './precise-pipeline.mjs';
import {prepareDirectExact} from './exact-direct.js';
import {downloadExactFlvAudio} from './exact-flv.js';
import {downloadExactHlsAudio, downloadExactHlsSubtitles, splitAudioContainerBytes} from './exact-hls.js';
import {resolveProvider} from './exact-providers.js';
import {downloadExactSegmentAudio} from './exact-segments.js';
import {MseAudioAssembler} from './exact-mse.js';
import {downloadExactDashAudio, downloadExactDashSubtitles} from './exact-dash.js';
import {RollingPcmRecorder} from './exact-clone.js';
import {isThumbnailSpriteTrack, parseSubtitleCues} from './media-sniff.mjs';
import {verifySubtitleCandidate, decodeUnicodeSubtitleBytes} from './titan-sources.mjs';
import {
  AudioProcessingShutdownController,
  GlobalResourceController,
  ProviderHealthMonitor,
  atomicVerifiedSubtitleHandover,
  scoreAudioCandidate
} from './titan-orchestrator.mjs';
import {createNativeChunkAssembler} from './exact-native.js';
import {extractImdbIdFromText, lookupWyzieSubtitles, resolveEmbedSources} from './exact-embeds.js';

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
let players = new Set();
let captureTimeline = 0;
let activeTabId = null;
let activeUrl = '';
let activeTitle = '';
let livePlayhead = null; // {time, duration, paused, rate, wallAt} (wallAt in performance.now() ms)
let livePartialSession = null;
let livePairState = {pendingSource: null, pendingTranslated: null, seq: 0};
let dubEpoch = 0;
// Exact rolling-record fallback anchor (capture -> media), kept so a recorder
// created at exact-start can seed its mapping even when anchoring started early.
let lastPcmAnchor = null;
const titanResources = new GlobalResourceController();
const titanHealth = new ProviderHealthMonitor();
const audioShutdownCtrl = new AudioProcessingShutdownController();

const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const RECORDING_PREFIX = 'lingo-recording-';
const RECONNECT_BUFFER_CHUNKS = 450;
const PARTIAL_SAVE_DEBOUNCE_MS = 2500;
const PARTIAL_SAVE_INTERVAL_MS = 120_000;

async function openTabStream(streamId) {
  return navigator.mediaDevices.getUserMedia({
    audio: {mandatory: {chromeMediaSource: 'tab', chromeMediaSourceId: streamId}},
    video: false
  });
}

function report(update) {
  return chrome.runtime.sendMessage({target: 'background', type: 'bridge-state', update});
}

function elapsed() {
  return sessionStartedAt ? Math.max(0, (performance.now() - sessionStartedAt) / 1000) : 0;
}

function currentMediaTime() {
  if (livePlayhead && Number.isFinite(livePlayhead.time)) {
    if (livePlayhead.paused) return Math.max(0, livePlayhead.time);
    const dt = Math.max(0, (performance.now() - (livePlayhead.wallAt || performance.now())) / 1000);
    const t = livePlayhead.time + dt * (livePlayhead.rate || 1);
    return livePlayhead.duration > 0 ? Math.min(livePlayhead.duration, Math.max(0, t)) : Math.max(0, t);
  }
  return elapsed();
}

function applyVolumes() {
  if (!context || !sourceGain || !dubGain) return;
  const now = context.currentTime;
  sourceGain.gain.setTargetAtTime(audioChannelVolume('original', config), now, 0.02);
  dubGain.gain.setTargetAtTime(audioChannelVolume('dub', config), now, 0.02);
}

function clearLivePartialTimers(session = livePartialSession) {
  if (!session) return;
  if (session.saveTimer !== null) {
    clearTimeout(session.saveTimer);
    session.saveTimer = null;
  }
  if (session.intervalTimer !== null) {
    clearInterval(session.intervalTimer);
    session.intervalTimer = null;
  }
}

function initLivePartialSession({tabId, url, title, duration, targetLanguage, sourceLanguage = 'auto'}) {
  clearLivePartialTimers();
  const engine = exactEngine();
  if (!engine || !url) {
    livePartialSession = null;
    return null;
  }
  exactCache ||= new engine.ExactCache();
  const srcKey = normalizeSourceLanguage(sourceLanguage);
  const dur = Math.max(0, Number(duration) || 0);
  const fp = engine.fingerprint({url, title: title || '', duration: dur});
  const key = engine.cacheKey(fp, {
    sourceLanguage: srcKey,
    targetLanguage: targetLanguage || 'en',
    model: 'exact'
  });
  const session = {
    tabId: tabId ?? activeTabId,
    url,
    title: title || '',
    duration: dur,
    targetLanguage: targetLanguage || 'en',
    sourceLanguage: srcKey,
    fp,
    key,
    store: new engine.CueStore(),
    savedInCache: false,
    dirty: false,
    saveTimer: null,
    intervalTimer: null,
    saving: Promise.resolve(),
    watchedAnchorTime: null,
    startedAt: Date.now(),
    updatedAt: Date.now()
  };
  livePartialSession = session;
  session.intervalTimer = setInterval(() => {
    void persistLivePartialCheckpoint(session);
  }, PARTIAL_SAVE_INTERVAL_MS);
  return session;
}

function buildCombinedPartialStore(session) {
  const engine = exactEngine();
  if (!engine || !session?.store) return null;
  const merged = new engine.CueStore(session.store.cues || [], session.store.coveredRanges || []);
  if (exactSession && exactSession.tabId === session.tabId && exactSession.store?.length) {
    merged.add(exactSession.store.cues || []);
    for (const [s, e] of exactSession.intervals || []) {
      merged.addCoverage(s, e);
    }
  }
  return merged;
}

function publishLivePartialCues(session, cues, {phase, complete = false, source = 'live-partial', replaceRange = null} = {}) {
  if (!session || session.tabId == null) return;
  const ranges = session.store?.coveredRanges || [];
  const lastRange = ranges[ranges.length - 1];
  const msg = {
    target: 'background',
    type: 'exact-cues',
    tabId: session.tabId,
    cues: cues || [],
    phase: phase || (config?.exactPrepEnabled ? 'preparing' : 'live-only'),
    frontier: complete && session.duration > 0 ? session.duration : (lastRange ? lastRange[1] : 0),
    coverageStart: ranges.length ? ranges[0][0] : 0,
    coveredRanges: ranges,
    duration: session.duration || 0,
    complete: Boolean(complete),
    source,
    autoSyncActive: Boolean(config?.captionStyle?.autoSync)
  };
  if (Array.isArray(replaceRange) && replaceRange.length >= 2) {
    msg.replaceRange = replaceRange;
  }
  chrome.runtime.sendMessage(msg).catch(() => {});
}

function persistLivePartialCheckpoint(session = livePartialSession) {
  if (!session || session.savedInCache) return Promise.resolve(null);
  const engine = exactEngine();
  if (!engine) return Promise.resolve(null);
  exactCache ||= new engine.ExactCache();
  const combined = buildCombinedPartialStore(session);
  if (!combined || !combined.length) return Promise.resolve(null);
  session.dirty = false;
  const run = async () => {
    if (session.savedInCache) return null;
    const completeHit = await exactCache.get(session.key, session.fp).catch(() => null);
    if (completeHit?.cues?.length) {
      session.savedInCache = true;
      return null;
    }
    return exactCache.savePartial(session.key, {
      fingerprint: session.fp,
      sourceLanguage: exactSession?.sourceLanguage || session.sourceLanguage || 'auto',
      targetLanguage: session.targetLanguage,
      duration: Math.max(session.duration || 0, exactSession?.duration || 0),
      coveredRanges: combined.coveredRanges,
      cues: combined
    }).catch(() => null);
  };
  session.saving = session.saving.then(run, run);
  return session.saving;
}

function scheduleLivePartialSave(session = livePartialSession) {
  if (!session || session.savedInCache || session.saveTimer !== null) return;
  session.dirty = true;
  session.saveTimer = setTimeout(() => {
    session.saveTimer = null;
    void persistLivePartialCheckpoint(session);
  }, PARTIAL_SAVE_DEBOUNCE_MS);
}

async function restoreLivePartialCache(session) {
  const engine = exactEngine();
  if (!engine || !session || livePartialSession !== session) return;
  exactCache ||= new engine.ExactCache();
  try {
    const completeHit = await exactCache.get(session.key, session.fp);
    if (livePartialSession !== session || stopping) return;
    if (completeHit?.cues?.length) {
      session.savedInCache = true;
      session.store = completeHit.cues;
      const lastEnd = completeHit.cues.cues[completeHit.cues.length - 1]?.end || 0;
      session.duration = session.duration || lastEnd;
      session.store.setCoveredRanges([[0, session.duration]]);
      for (let at = 0; at < completeHit.cues.cues.length; at += 400) {
        publishLivePartialCues(session, completeHit.cues.cues.slice(at, at + 400), {
          phase: exactSession?.phase && exactSession.phase !== 'idle' ? exactSession.phase : 'cached',
          complete: true,
          source: 'cache'
        });
      }
      return;
    }
    const partialHit = await exactCache.getPartial(session.key, session.fp);
    if (livePartialSession !== session || stopping) return;
    if (partialHit?.cues?.length) {
      session.store.add(partialHit.cues.cues || []);
      const ranges = partialHit.coveredRanges?.length
        ? partialHit.coveredRanges
        : (partialHit.cues.coveredRanges || []);
      for (const [s, e] of ranges) session.store.addCoverage(s, e);
      if (!session.duration && partialHit.meta?.duration) session.duration = partialHit.meta.duration;
      const phase = exactSession?.phase && exactSession.phase !== 'idle'
        ? exactSession.phase
        : (config?.exactPrepEnabled ? 'preparing' : 'live-only');
      for (let at = 0; at < session.store.cues.length; at += 400) {
        publishLivePartialCues(session, session.store.cues.slice(at, at + 400), {
          phase,
          complete: false,
          source: 'live-partial'
        });
      }
    }
  } catch {}
}

function trackLiveWatchedInterval(mediaTime, nowWall = performance.now()) {
  const session = livePartialSession;
  if (!session?.store || !Number.isFinite(mediaTime) || mediaTime < 0) return;
  if (session.watchedAnchorTime == null) {
    session.watchedAnchorTime = mediaTime;
    return;
  }
  const prev = livePlayhead;
  const expected = prev
    ? (prev.paused
      ? prev.time
      : prev.time + Math.max(0, (nowWall - (prev.wallAt || nowWall)) / 1000) * (prev.rate || 1))
    : mediaTime;
  const continuous = Math.abs(mediaTime - expected) <= 3.0;
  if (continuous && mediaTime > session.watchedAnchorTime) {
    session.store.addCoverage(session.watchedAnchorTime, mediaTime);
    session.watchedAnchorTime = mediaTime;
    scheduleLivePartialSave(session);
  } else if (!continuous) {
    session.watchedAnchorTime = mediaTime;
  }
}

function recordLiveCue(translated, completed) {
  const session = livePartialSession;
  if (!session?.store || !completed?.text) return;
  const start = Math.max(0, Number(completed.start) || 0);
  const end = Math.max(start + 0.6, Number(completed.end) || start + 0.6);
  const text = completed.text.trim();
  if (!text) return;
  session.updatedAt = Date.now();
  let cue = null;
  let replaceRange = null;

  if (!translated) {
    const pendingT = livePairState.pendingTranslated;
    if (pendingT && (Math.abs(start - pendingT.start) <= 4.5 || start <= pendingT.end + 2.5)) {
      const cueStart = Math.min(start, pendingT.start);
      const cueEnd = Math.max(end, pendingT.end, cueStart + 0.6);
      cue = {
        id: pendingT.id,
        start: cueStart,
        end: cueEnd,
        source: text,
        translated: pendingT.text,
        quality: 'live'
      };
      replaceRange = [pendingT.start, pendingT.end];
      livePairState.pendingTranslated = null;
      session.store.replaceRange(pendingT.start, pendingT.end, [cue], {onlyQuality: 'live'});
    } else {
      const id = `live-${++livePairState.seq}-${start.toFixed(2)}`;
      cue = {id, start, end, source: text, translated: '', quality: 'live'};
      livePairState.pendingSource = {id, start, end, text};
      session.store.replaceRange(start, end, [cue], {onlyQuality: 'live'});
    }
  } else {
    const pendingS = livePairState.pendingSource;
    if (pendingS && (Math.abs(start - pendingS.start) <= 5.0 || start <= pendingS.end + 3.0)) {
      const cueStart = Math.min(start, pendingS.start);
      const cueEnd = Math.max(end, pendingS.end, cueStart + 0.6);
      cue = {
        id: pendingS.id,
        start: cueStart,
        end: cueEnd,
        source: pendingS.text,
        translated: text,
        quality: 'live'
      };
      replaceRange = [pendingS.start, pendingS.end];
      livePairState.pendingSource = null;
      session.store.replaceRange(pendingS.start, pendingS.end, [cue], {onlyQuality: 'live'});
    } else {
      const id = `live-${++livePairState.seq}-${start.toFixed(2)}`;
      cue = {id, start, end, source: '', translated: text, quality: 'live'};
      livePairState.pendingTranslated = {id, start, end, text};
      session.store.replaceRange(start, end, [cue], {onlyQuality: 'live'});
    }
  }

  const nowMedia = currentMediaTime();
  const anchor = Number.isFinite(session.watchedAnchorTime) ? session.watchedAnchorTime : cue.start;
  const segStart = (anchor <= cue.end && (cue.start - anchor) <= 300)
    ? Math.min(anchor, cue.start) : cue.start;
  const segEnd = Math.max(
    cue.end,
    Number.isFinite(nowMedia) && nowMedia >= segStart && (nowMedia - cue.end) <= 30 ? nowMedia : cue.end
  );
  session.store.addCoverage(segStart, segEnd);
  session.watchedAnchorTime = segEnd;
  if (exactSession && exactSession.store && exactSession.tabId === session.tabId) {
    if (replaceRange) {
      exactSession.store.replaceRange(replaceRange[0], replaceRange[1], [cue], {onlyQuality: 'live'});
    } else {
      exactSession.store.replaceRange(cue.start, cue.end, [cue], {onlyQuality: 'live'});
    }
    exactSend(exactSession, 'exact-cues', [cue], replaceRange ? {replaceRange} : {});
  } else {
    publishLivePartialCues(session, [cue], {
      phase: config?.exactPrepEnabled ? 'preparing' : 'live-only',
      replaceRange
    });
  }
  scheduleLivePartialSave(session);
}

// Adaptive speech-onset + text-anchored auto-sync for Exact & Synced Live mode.
const syncWordTokens = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter((w) => w.length >= 2);
const syncOverlapScore = (a, b) => {
  const ta = new Set(syncWordTokens(a));
  const tb = new Set(syncWordTokens(b));
  if (!ta.size || !tb.size) return 0;
  let hit = 0;
  for (const w of ta) if (tb.has(w)) hit += 1;
  return hit / Math.min(ta.size, tb.size);
};
function createAutoSyncState() {
  return {
    inSpeech: false,
    lastQuietAt: 0,
    lastOnsetMediaSec: null,
    drifts: [],
    lastSent: null,
    wallAt: 0
  };
}
function resetAutoSync(session = exactSession) {
  if (!session) return;
  session.autoSync = createAutoSyncState();
}
function pushAutoSyncDrift(deltaSec, weight = 1) {
  const session = exactSession;
  const autoSync = session?.autoSync;
  if (!autoSync || !Number.isFinite(deltaSec) || Math.abs(deltaSec) > 5) return;
  const tabId = session.tabId ?? activeTabId;
  if (tabId == null) return;
  for (let i = 0; i < weight; i += 1) {
    autoSync.drifts.push(deltaSec);
    if (autoSync.drifts.length > 9) autoSync.drifts.shift();
  }
  if (autoSync.drifts.length < 2) return;
  const sorted = [...autoSync.drifts].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  const driftSec = Math.max(-4.25, Math.min(4.25, Math.round(median * 20) / 20));
  const now = performance.now();
  if (autoSync.lastSent === null || (Math.abs(driftSec - autoSync.lastSent) >= 0.08 && now - autoSync.wallAt > 1200)) {
    autoSync.lastSent = driftSec;
    autoSync.wallAt = now;
    chrome.runtime.sendMessage({
      target: 'background',
      type: 'exact-autosync',
      tabId,
      driftSec,
      offsetSec: driftSec
    }).catch(() => {});
  }
}
function calibrateExactSyncFromText(text) {
  const session = exactSession;
  const store = session?.store;
  const autoSync = session?.autoSync;
  if (!config?.captionStyle?.autoSync || !store?.length || !autoSync) return;
  const exactCues = (store.cues || []).filter((cue) => cue.quality === 'exact');
  if (!exactCues.length) return;
  const onset = autoSync.lastOnsetMediaSec;
  if (!Number.isFinite(onset)) return;
  let best = null;
  let bestScore = 0;
  for (const cue of exactCues) {
    if (Math.abs(cue.start - onset) > 5) continue;
    const score = Math.max(syncOverlapScore(text, cue.translated), syncOverlapScore(text, cue.source));
    if (score > bestScore && score >= 0.45) {
      bestScore = score;
      best = cue;
    }
  }
  if (best) pushAutoSyncDrift(best.start - onset, 2);
}
function updateExactAutoSync(pcm) {
  const session = exactSession;
  const store = session?.store;
  const autoSync = session?.autoSync;
  if (!config?.captionStyle?.autoSync || !store?.length || !autoSync) return;
  const exactCues = (store.cues || []).filter((cue) => cue.quality === 'exact');
  if (!exactCues.length) return;
  const ph = session.playhead || livePlayhead;
  if (!ph || ph.paused || !Number.isFinite(ph.time)) return;
  const samples = new Int16Array(pcm.buffer, pcm.byteOffset, Math.floor(pcm.byteLength / 2));
  if (!samples.length) return;
  let energy = 0;
  for (let i = 0; i < samples.length; i += 4) {
    const v = samples[i] / 32768;
    energy += v * v;
  }
  const rms = Math.sqrt(energy / Math.max(1, Math.ceil(samples.length / 4)));
  const now = performance.now();
  if (rms < 0.015) {
    if (autoSync.inSpeech) autoSync.inSpeech = false;
    if (!autoSync.lastQuietAt) autoSync.lastQuietAt = now;
    return;
  }
  if (autoSync.inSpeech || rms < 0.028) return;
  const silentMs = now - (autoSync.lastQuietAt || 0);
  autoSync.inSpeech = true;
  autoSync.lastQuietAt = 0;
  if (silentMs < 260) return;

  const mediaNow = ph.time + ((now - (ph.wallAt || now)) / 1000) * (ph.rate || 1);
  autoSync.lastOnsetMediaSec = mediaNow;
  let bestDelta = null;
  for (const cue of exactCues) {
    const d = cue.start - mediaNow;
    if (Math.abs(d) <= 5 && (bestDelta === null || Math.abs(d) < Math.abs(bestDelta))) {
      bestDelta = d;
    }
  }
  if (bestDelta !== null) pushAutoSyncDrift(bestDelta, 1);
}

function handleSourceMediaState(message) {
  if (stopping) return;
  const st = message?.state;
  if (!st || typeof st !== 'object') return;
  const nowWall = performance.now();
  const hasTime = Number.isFinite(Number(st.currentTime));
  const time = hasTime ? Math.max(0, Number(st.currentTime)) : (livePlayhead?.time ?? 0);
  const duration = Number(st.duration) > 0
    ? Number(st.duration)
    : (livePlayhead?.duration || livePartialSession?.duration || 0);
  const paused = st.paused !== undefined ? Boolean(st.paused) : Boolean(livePlayhead?.paused);
  const rate = Number(st.rate) > 0 ? Number(st.rate) : (livePlayhead?.rate || 1);
  if (hasTime) trackLiveWatchedInterval(time, nowWall);
  livePlayhead = {time, duration, paused, rate, wallAt: nowWall};
  if (exactSession) exactSession.playhead = {...livePlayhead};
  if (livePartialSession && duration > 0 && !livePartialSession.duration) {
    livePartialSession.duration = duration;
  }
}

// Source video seeked: flush pre-seek live transcripts & checkpoint partial captions,
// reset trackers & auto-sync, notify pcmRecorder, and update playhead.
function handleSourceSeek(message) {
  if (stopping) return;
  const nowWall = performance.now();
  const fromTime = Number.isFinite(Number(message?.from)) ? Number(message.from) : null;
  if (fromTime !== null && livePartialSession?.store
      && Number.isFinite(livePartialSession.watchedAnchorTime)
      && fromTime > livePartialSession.watchedAnchorTime
      && (fromTime - livePartialSession.watchedAnchorTime) <= 300) {
    const prev = livePlayhead;
    const expected = prev
      ? (prev.paused
        ? prev.time
        : prev.time + Math.max(0, (nowWall - (prev.wallAt || nowWall)) / 1000) * (prev.rate || 1))
      : fromTime;
    if (Math.abs(fromTime - expected) <= 3.0) {
      livePartialSession.store.addCoverage(livePartialSession.watchedAnchorTime, fromTime);
    }
  }
  const sourceTime = Number.isFinite(Number(message?.to))
    ? Number(message.to)
    : (Number.isFinite(Number(message?.state?.currentTime)) ? Number(message.state.currentTime) : null);
  void flushTranscripts(false).then(() => persistLivePartialCheckpoint(livePartialSession)).catch(() => {});
  sourceTracker = {partial: '', started: 0};
  translatedTracker = {partial: '', started: 0};
  livePairState = {pendingSource: null, pendingTranslated: null, seq: livePairState.seq};
  audioBacklog = [];
  resetAutoSync(exactSession);
  clearDubPlayback();
  if (sourceTime !== null) {
    const prevRate = livePlayhead?.rate || Number(message?.state?.rate) || 1;
    const prevPaused = message?.state?.paused !== undefined ? Boolean(message.state.paused) : Boolean(livePlayhead?.paused);
    const prevDur = Number(message?.state?.duration) || livePlayhead?.duration || livePartialSession?.duration || 0;
    livePlayhead = {time: sourceTime, duration: prevDur, paused: prevPaused, rate: prevRate, wallAt: nowWall};
    if (exactSession) exactSession.playhead = {...livePlayhead};
    if (livePartialSession) livePartialSession.watchedAnchorTime = sourceTime;
  } else if (livePartialSession) {
    livePartialSession.watchedAnchorTime = null;
  }
  try { exactSession?.pcmRecorder?.noteSeek(); } catch {}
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
    // Exported SRT entries must share the exact same cue interval as the
    // recorded audio. Artificially extending short cues here made the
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
    try {
      const response = await chrome.runtime.sendMessage({
        target: 'background',
        type: 'download',
        url,
        filename: `CaptionFlow/${this.stamp}/${filename}`
      });
      if (!response?.ok) throw new Error(response?.error || 'download_failed');
    } finally {
      setTimeout(() => { try { URL.revokeObjectURL(url); } catch {} }, 10000);
    }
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

let customLowLatencyQueue = Promise.resolve();
let lowLatencySpeaker = null;
function ensureLowLatencySpeaker() {
  if (!config || !apiKey) return null;
  if (!lowLatencySpeaker) {
    lowLatencySpeaker = new PreciseDubbingPipeline({
      geminiKey: apiKey,
      groqKey: groqApiKey || '',
      targetLanguage: config.targetLanguage,
      voiceName: config.syncVoiceName || 'Kore',
      voiceModel: config.syncVoiceModel || 'gemini-3.8-flash-tts',
      dubEnabled: true,
      onCaption: () => {},
      onDub: () => {},
      onFrontier: () => {},
      onSourceText: () => {},
      onWarning: () => {}
    });
  } else {
    lowLatencySpeaker.targetLanguage = config.targetLanguage;
    lowLatencySpeaker.setVoice(config.syncVoiceName, config.syncVoiceModel);
  }
  return lowLatencySpeaker;
}
function useCustomLiveVoice() {
  if (!config) return false;
  const mix = outputMix(config);
  if (!mix.dubAudioEnabled) return false;
  // Route live translated speech cleanly through user's selected human/HD voice whenever enabled.
  return Boolean(config.syncVoiceName || config.syncVoiceModel === 'groq-orpheus-v1');
}
function enqueueLowLatencyVoice(text) {
  const clean = String(text || '').trim();
  if (!clean || !useCustomLiveVoice()) return;
  const speaker = ensureLowLatencySpeaker();
  if (!speaker) return;
  const epoch = dubEpoch;
  const scheduledVoice = `${speaker.voiceName}:${speaker.voiceModel}`;
  customLowLatencyQueue = customLowLatencyQueue.then(async () => {
    if (stopping || epoch !== dubEpoch || !useCustomLiveVoice()) return;
    if (`${speaker.voiceName}:${speaker.voiceModel}` !== scheduledVoice) {
      speaker.setVoice(config.syncVoiceName, config.syncVoiceModel);
    }
    const pcm = await speaker.narrateText(clean).catch(() => null);
    if (!pcm?.byteLength || stopping || epoch !== dubEpoch || !useCustomLiveVoice()) return;
    playDubbed(pcm, true);
  }).catch(() => {});
}

function playDubbed(pcm, fromCustomSpeaker = false) {
  if (!context) return;
  if (!fromCustomSpeaker && useCustomLiveVoice()) return; // Avoid double-voice overlap while custom voice speaks
  const samples = new Int16Array(pcm.buffer, pcm.byteOffset, Math.floor(pcm.byteLength / 2));
  const duration = samples.length / 24000;
  const mix = outputMix(config);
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
  dubEpoch += 1;
  for (const player of players) {
    try { player.stop(); } catch {}
  }
  players.clear();
  if (context) {
    nextDubTime = context.currentTime;
    if (sourceGain && config) {
      try {
        const base = audioChannelVolume('original', config);
        sourceGain.gain.cancelScheduledValues(context.currentTime);
        sourceGain.gain.setTargetAtTime(base, context.currentTime, 0.03);
      } catch {}
    }
  }
}

async function handleTranscript(translated, transcription) {
  const tracker = translated ? translatedTracker : sourceTracker;
  const nowMedia = currentMediaTime();
  const completed = mergeTranscript(tracker, transcription.text || '', transcription.finished, nowMedia);
  const text = (completed?.text || tracker.partial || '').trim();
  if (completed) {
    recorder?.addSubtitle(translated, completed);
    recordLiveCue(translated, completed);
    try { calibrateExactSyncFromText(completed.text); } catch {}
  }
  if (!text) return;
  await report({
    [translated ? 'translatedText' : 'sourceText']: text,
    ...(!translated ? {sourceLanguage: transcription.languageCode || ''} : {})
  });
  if (translated && completed?.text) {
    enqueueLowLatencyVoice(completed.text);
  }
}

async function flushTranscripts(preserveCommittedPrefix = false) {
  const now = currentMediaTime();
  for (const [translated, tracker] of [[false, sourceTracker], [true, translatedTracker]]) {
    if (!tracker.partial) {
      tracker.committedPrefix = '';
      continue;
    }
    const partial = tracker.partial;
    const completed = mergeTranscript(tracker, partial, true, now);
    if (preserveCommittedPrefix) tracker.committedPrefix = partial;
    if (completed) {
      recorder?.addSubtitle(translated, completed);
      recordLiveCue(translated, completed);
    }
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
    if (socket?.readyState === WebSocket.OPEN && audioBacklog.length) {
      const queued = audioBacklog.splice(0);
      for (let i = 0; i < queued.length; i += 1) {
        if (stopping || socket?.readyState !== WebSocket.OPEN) break;
        socket.send(JSON.stringify(audioMessage(queued[i])));
        if ((i + 1) % 50 === 0 && i + 1 < queued.length) await wait(0);
      }
    }
    await report({status: 'connected', active: true});
    return 'ready';
  }
  const content = message.serverContent;
  if (!content) return '';
  if (content.interrupted) clearDubPlayback();
  if (content.inputTranscription) await handleTranscript(false, content.inputTranscription);
  if (content.outputTranscription) await handleTranscript(true, content.outputTranscription);
  for (const part of content.modelTurn?.parts || []) {
    const inline = part.inlineData || part.inline_data;
    if (inline?.data) playDubbed(base64ToBytes(inline.data));
  }
  if (content.turnComplete) {
    await flushTranscripts();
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
    current.onopen = () => current.send(JSON.stringify(
      setupMessage(config.targetLanguage, undefined, config.sourceLanguage)
    ));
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
          if (!connected) {
            await report({status: 'error', active: false, error: error.message});
            current.close();
            reject(error);
          } else {
            await report({status: 'error', error: error.message});
            current.close();
          }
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

async function begin(streamId, nextConfig, nextApiKey, nextGroqApiKey, meta = {}) {
  if (stream) throw new Error('capture_already_active');
  config = normalizeSettings(nextConfig);
  apiKey = nextApiKey || '';
  groqApiKey = nextGroqApiKey || '';
  audioShutdownCtrl.startSession({audioEnabled: config.audioProcessingEnabled !== false});
  stopping = false;
  reconnecting = false;
  liveReady = false;
  dubEpoch += 1;
  lowLatencySpeaker = null;
  customLowLatencyQueue = Promise.resolve();
  sourceTracker = {partial: '', started: 0};
  translatedTracker = {partial: '', started: 0};
  audioBacklog = [];
  captureTimeline = 0;
  activeTabId = Number.isInteger(meta?.tabId) ? meta.tabId : null;
  activeUrl = String(meta?.url || '');
  activeTitle = String(meta?.title || '');
  livePlayhead = null;
  livePairState = {pendingSource: null, pendingTranslated: null, seq: 0};
  lastPcmAnchor = null;
  resetAutoSync(exactSession);
  sessionStartedAt = performance.now();
  initLivePartialSession({
    tabId: activeTabId,
    url: activeUrl,
    title: activeTitle,
    duration: Number(meta?.duration) || 0,
    targetLanguage: config.targetLanguage,
    sourceLanguage: config.sourceLanguage
  });
  if (meta?.offlinePlayback && meta?.offlineHit?.cues?.length && livePartialSession) {
    const hit = meta.offlineHit;
    livePartialSession.savedInCache = Boolean(hit.complete);
    livePartialSession.duration = Number(hit.duration) || livePartialSession.duration || 0;
    livePartialSession.store.add(hit.cues);
    for (const [s, e] of hit.coveredRanges || [[0, livePartialSession.duration]]) {
      livePartialSession.store.addCoverage(s, e);
    }
    publishLivePartialCues(livePartialSession, hit.cues, {
      phase: hit.complete ? 'cached' : 'exact',
      complete: Boolean(hit.complete),
      source: 'cache'
    });
    return;
  }
  if (livePartialSession) void restoreLivePartialCache(livePartialSession);
  if (config.audioProcessingEnabled === false || !streamId) {
    // Master Audio Processing is disabled: keep caption overlay, saved cache replay,
    // and zero-audio subtitle discovery active without capturing or transmitting tab audio.
    return;
  }
  if (config.recording) recorder = await SessionRecorder.create();
  await openSocket();
  stream = await openTabStream(streamId);
  context = new AudioContext({latencyHint: 'interactive'});
  await context.audioWorklet.addModule('pcm-worklet.js');
  source = context.createMediaStreamSource(stream);
  sourceGain = context.createGain();
  dubGain = context.createGain();
  captureNode = new AudioWorkletNode(context, 'lingo-pcm-capture');
  const silent = context.createGain();
  silent.gain.value = 0;
  source.connect(sourceGain).connect(context.destination);
  source.connect(captureNode).connect(silent).connect(context.destination);
  dubGain.connect(context.destination);
  captureNode.port.onmessage = ({data}) => {
    if (stopping) return;
    recorder?.original.append(data);
    const pcm = data instanceof Uint8Array ? data : new Uint8Array(data);
    const captureStart = captureTimeline;
    captureTimeline += pcm.byteLength / 2 / 16000;
    try { exactSession?.pcmRecorder?.feed(pcm, captureStart); } catch {}
    try { updateExactAutoSync(pcm); } catch {}
    if (liveReady && socket?.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(audioMessage(pcm)));
    } else {
      audioBacklog.push(pcm.slice());
      if (audioBacklog.length > RECONNECT_BUFFER_CHUNKS) audioBacklog.shift();
    }
  };
  contextStartedAt = context.currentTime;
  nextDubTime = context.currentTime;
  applyVolumes();
  await context.resume();
}

async function end(sendAudioEnd = true) {
  if (stopping) return;
  stopping = true;
  dubEpoch += 1;
  let failure = null;
  const attempt = async (action) => {
    try { await action(); }
    catch (error) { failure ||= error; }
  };
  // Freeze the producer before draining transcripts & partial checkpoints.
  if (captureNode?.port) captureNode.port.onmessage = null;
  await attempt(async () => context?.suspend?.());
  for (const track of stream?.getTracks() || []) await attempt(async () => track.stop());
  if (sendAudioEnd && socket?.readyState === WebSocket.OPEN) {
    await attempt(async () => {
      socket.send(JSON.stringify({realtimeInput: {audioStreamEnd: true}}));
      await wait(700);
    });
  }
  await attempt(flushTranscripts);
  clearLivePartialTimers(livePartialSession);
  await attempt(async () => persistLivePartialCheckpoint(livePartialSession));
  exactStop();
  await attempt(async () => socket?.close());
  for (const node of [captureNode, source, sourceGain, dubGain]) await attempt(async () => node?.disconnect());
  await attempt(async () => context?.close());
  if (recorder) await attempt(async () => {
    await recorder.finish();
    await report({recordingReady: true});
  });
  stream = context = source = captureNode = sourceGain = dubGain = socket = recorder = null;
  livePartialSession = null;
  activeTabId = null;
  activeUrl = '';
  activeTitle = '';
  livePlayhead = null;
  livePairState = {pendingSource: null, pendingTranslated: null, seq: 0};
  resetAutoSync(exactSession);
  audioBacklog = [];
  players.clear();
  config = null;
  apiKey = '';
  groqApiKey = '';
  nextDubTime = 0;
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
// realtime-bound MSE capture and PCM-rolling fallbacks run only if the
// race yields no winner (MSE first, then PCM). Transient failures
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

function sanitizeNoteUrls(text) {
  return String(text || '').replace(/https?:\/\/[^\s"'<>]+/gi, (match) => {
    try {
      const u = new URL(match);
      return `${u.origin}${u.pathname}`.slice(0, 80);
    } catch {
      return match.split('?')[0].slice(0, 80);
    }
  });
}

function exactCombinedCoveredRanges(session) {
  const engine = exactEngine();
  const raw = [...(session?.intervals || [])];
  if (livePartialSession?.store?.coveredRanges?.length
      && (!session || livePartialSession.tabId === session.tabId)) {
    raw.push(...livePartialSession.store.coveredRanges);
  }
  if (engine?.mergeFiniteRanges) return engine.mergeFiniteRanges(raw, 1.5);
  const merged = [];
  for (const [start, end] of raw.sort((a, b) => a[0] - b[0])) {
    const last = merged[merged.length - 1];
    if (last && start <= last[1] + 1.5) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  return merged;
}

function exactEstimateEta(session) {
  if (!session || session.complete || session.phase !== 'preparing') return NaN;
  const duration = Number(session.duration) || 0;
  if (duration <= 0) return NaN;
  const merged = exactCoverageMerged(session);
  const covered = merged.reduce((sum, [a, b]) => sum + Math.max(0, b - a), 0);
  const elapsedSec = (Date.now() - (session.startedAt || Date.now())) / 1000;
  if (covered <= 1 || elapsedSec <= 2) return NaN;
  const remaining = Math.max(0, duration - covered);
  const rate = covered / elapsedSec;
  return rate > 0.05 ? Math.round(remaining / rate) : NaN;
}

function exactMeta(session) {
  const coveredRanges = exactCombinedCoveredRanges(session);
  const etaSeconds = exactEstimateEta(session);
  const rawAudioOk = audioShutdownCtrl.audioEnabled && config?.audioProcessingEnabled !== false;
  return {
    phase: session.phase,
    frontier: session.frontier,
    coverageStart: session.coverageStart,
    coveredRanges,
    duration: session.duration,
    complete: session.complete,
    source: session.source,
    timingLocked: Boolean(session.timingLocked),
    provenance: session.source || '',
    audioProcessingEnabled: rawAudioOk,
    autoSyncActive: Boolean(config?.captionStyle?.autoSync),
    ...(Number.isFinite(etaSeconds) ? {etaSeconds} : {})
  };
}

function exactSend(session, type, cues = [], extra = {}) {
  if (exactSession !== session) return;
  chrome.runtime.sendMessage({
    target: 'background',
    type,
    tabId: session.tabId,
    cues,
    ...exactMeta(session),
    ...extra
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
  resetAutoSync(session);
  const state = ctx.state;
  const prevLive = (session.store?.cues || []).filter((c) => c.quality === 'live');
  const preservedExact = Array.isArray(session.preservedCues) ? session.preservedCues : [];
  const preservedInts = Array.isArray(session.preservedIntervals) ? session.preservedIntervals : [];
  session.store = state.store;
  if (preservedExact.length && session.store) {
    session.store.add(preservedExact);
  }
  if (prevLive.length && session.store) {
    session.store.replaceRange(0, Math.max(session.duration || 0, 86400), prevLive, {onlyQuality: 'live'});
  }
  if (preservedInts.length) {
    state.intervals = [...preservedInts, ...(state.intervals || [])];
    exactRecomputeFrontier(state);
  }
  session.intervals = state.intervals;
  session.source = ctx.source;
  exactSyncState(session, ctx);
  const cues = session.store?.cues || [];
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
  const isVerifiedSubtitleSource = new Set([
    'youtube-timedtext', 'subtitle-track', 'hls-subtitle-rendition',
    'dash-text-rendition', 'external-subtitles', 'cue-track'
  ]).has(ctx.source);
  const cueLocked = Boolean(state.timingLocked || session.timingLocked);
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
      : (cue.translated ? (cue.text || '') : ''),
    provenance: cue.provenance || ctx.source || session.source || 'exact',
    timingLocked: Boolean(cue.timingLocked ?? cueLocked)
  })).filter((cue) => cue.source || cue.translated);
  if (cues.length) {
    if (Array.isArray(interval) && interval.length >= 2 && typeof state.store?.replaceRange === 'function') {
      state.store.replaceRange(interval[0], interval[1], cues, {onlyQuality: 'live'});
    } else {
      state.store.add(cues);
    }
  }
  if (interval) state.intervals.push(interval);
  exactRecomputeFrontier(state);
  // Commit point: first usable cues buffered -> ask the arbiter to win.
  // Fire-and-forget: the rung keeps working speculatively during any
  // priority grace, and adoption publishes everything buffered so far
  // (including these cues — hence the wasAdopted guard against a
  // duplicate send when this very ingest triggers the win).
  const wasAdopted = ctx.adopted;
  const existingHasAudioCues = Boolean(
    wasAdopted && isVerifiedSubtitleSource && (session.store?.cues || []).some(
      (c) => c.provenance && !new Set(['youtube-timedtext', 'subtitle-track', 'hls-subtitle-rendition', 'dash-text-rendition', 'external-subtitles', 'cue-track', 'cache']).has(c.provenance)
    )
  );
  if (existingHasAudioCues && cues.length && session.store) {
    const handover = atomicVerifiedSubtitleHandover({
      existingCues: session.store.cues || [],
      verifiedCues: cues,
      playheadSec: session.playhead?.time || 0,
      provenanceType: ctx.source || 'native',
      timingLocked: cueLocked
    });
    if (handover.verifiedCount > 0) {
      session.store.replaceRange(handover.boundarySec, Math.max(session.duration || 0, 86400), handover.cues);
      if (session.diagnostics) session.diagnostics.hybridHandover = true;
    }
  }
  if (state.store?.length) void ctx.ready();
  if (wasAdopted) {
    exactSyncState(session, ctx);
    if (livePartialSession?.store && livePartialSession.tabId === session.tabId) {
      if (cues.length && Array.isArray(interval) && interval.length >= 2) {
        livePartialSession.store.replaceRange(interval[0], interval[1], cues, {onlyQuality: 'live'});
      } else if (cues.length) {
        livePartialSession.store.add(cues);
      }
      if (Array.isArray(interval) && interval.length >= 2) {
        livePartialSession.store.addCoverage(interval[0], interval[1]);
      }
      scheduleLivePartialSave(livePartialSession);
    }
    if (cues.length || interval) {
      exactSend(session, 'exact-cues', cues, {
        ...(Array.isArray(interval) && interval.length >= 2 ? {replaceRange: interval} : {}),
        timingLocked: cueLocked,
        provenance: ctx.source || session.source || ''
      });
    }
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
  const hostModes = new Map(); // host -> mode string
  const hostLeases = new Map(); // `${host}:${mode}` -> Promise<void>
  const hostCredentials = new Map(); // host -> 'include' | 'omit'
  const hostViaPage = new Set(); // hosts fetched through matching page/iframe origin
  let released = false;

  const ensureHost = (url, mode = '') => {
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
    const resolvedMode = mode || hostModes.get(host) || 'both';
    const key = `${host}:${resolvedMode}`;
    if (!hostLeases.has(key)) {
      hostModes.set(host, resolvedMode);
      hostLeases.set(key, (async () => {
        try {
          const result = await Promise.race([
            chrome.runtime.sendMessage({
              target: 'background', type: 'dnr-lease-acquire',
              urls: [url], referer, mode: resolvedMode,
              ...(candidate?.userAgent ? {userAgent: candidate.userAgent} : {})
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
    return hostLeases.get(key);
  };

  const pageFetchResponse = async (url, init = {}) => {
    const range = init.headers?.Range || init.headers?.range || '';
    const res = await chrome.runtime.sendMessage({
      target: 'background', type: 'page-fetch',
      tabId: message?.tabId,
      ...(Number.isInteger(candidate?.frameId) ? {frameId: candidate.frameId} : {}),
      frameUrl: candidate?.framePageUrl || referer,
      url, range
    }).catch(() => null);
    if (!res || (!res.status && res.error)) {
      throw new TypeError(res?.error || 'page_fetch_failed');
    }
    const clean = String(res.dataBase64 || '').replace(/\s+/g, '');
    const rawBytes = clean ? base64ToBytes(clean) : new Uint8Array(0);
    return new Response(rawBytes, {
      status: Number(res.status) || 200,
      headers: res.contentType ? {'content-type': res.contentType} : {}
    });
  };

  const leasedFetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : (input?.url || String(input));
    let host = '';
    try { host = new URL(url).hostname.toLowerCase(); } catch {}
    const isApi = EXACT_LEASE_EXCLUDED_HOSTS.has(host);
    if (!isApi && host && hostViaPage.has(host)) {
      return pageFetchResponse(url, init);
    }
    await ensureHost(url);
    const cred = hostCredentials.get(host) ?? init.credentials ?? 'include';
    let response = null;
    let netError = null;
    try {
      response = await fetch(input, isApi ? init : {...init, credentials: cred});
    } catch (err) {
      netError = err;
    }
    const isAuthOrMiss = (r) => Boolean(r && (r.status === 401 || r.status === 403 || r.status === 404));
    if (!isApi && (netError || isAuthOrMiss(response))) {
      if (referer && hostModes.get(host) !== 'referer-only') {
        await ensureHost(url, 'referer-only');
        try {
          response = await fetch(input, {...init, credentials: cred});
          netError = null;
        } catch (err) {
          netError = err;
          response = null;
        }
      }
      if ((netError || isAuthOrMiss(response)) && cred !== 'omit') {
        hostCredentials.set(host, 'omit');
        try {
          response = await fetch(input, {...init, credentials: 'omit'});
          netError = null;
        } catch (err) {
          netError = err;
          response = null;
        }
      }
    }
    // Final browser-context rescue: Brave Shields partitioned cookies / TLS / CORS
    // blocked extension fetch — replay via the matching tab/iframe origin!
    if (!isApi && message?.tabId && (netError || isAuthOrMiss(response))) {
      try {
        const pfRes = await pageFetchResponse(url, init);
        if (pfRes.ok || (!response && pfRes.status)) {
          if (host) hostViaPage.add(host);
          return pfRes;
        }
      } catch {}
    }
    if (netError) throw netError;
    if (response.url && response.url !== url) {
      let respHost = '';
      try { respHost = new URL(response.url).hostname.toLowerCase(); } catch {}
      if (respHost && respHost !== host) {
        await ensureHost(response.url);
      }
    }
    return response;
  };

  return {
    referer,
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

const groqCooldownUntil = new Map();

function encodeMono16kWav(samples, sampleRate) {
  const step = Math.max(1, sampleRate / 16000);
  const outCount = Math.max(1, Math.floor(samples.length / step));
  const pcmBytes = new Uint8Array(outCount * 2);
  const view = new DataView(pcmBytes.buffer);
  for (let i = 0; i < outCount; i += 1) {
    let sample;
    if (step > 1.05) {
      const startPos = Math.floor(i * step);
      const endPos = Math.min(samples.length, Math.max(startPos + 1, Math.floor((i + 1) * step)));
      let sum = 0;
      for (let j = startPos; j < endPos; j += 1) sum += samples[j] || 0;
      sample = sum / Math.max(1, endPos - startPos);
    } else {
      sample = samples[Math.min(samples.length - 1, Math.floor(i * step))] || 0;
    }
    const s = Math.max(-1, Math.min(1, sample));
    view.setInt16(i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  const hdr = wavHeader(pcmBytes.length, 16000);
  return new Blob([hdr, pcmBytes], {type: 'audio/wav'});
}

async function splitLargeAudioChunk(chunk) {
  const MAX_UPLOAD = 23 * 1024 * 1024;
  if (!chunk?.blob || chunk.blob.size <= MAX_UPLOAD) return [chunk];
  const rawBuffer = await chunk.blob.arrayBuffer();
  const rawBytes = new Uint8Array(rawBuffer);
  const baseStart = Number(chunk.startSec) || 0;
  const totalSpan = Math.max(0, (Number(chunk.endSec) || 0) - baseStart);
  try {
    const ext = chunk.extension || (chunk.filename || '').split('.').pop() || '';
    const containerSlices = splitAudioContainerBytes(rawBytes, {
      maxSliceBytes: 18 * 1024 * 1024,
      maxUploadBytes: MAX_UPLOAD - 256 * 1024,
      overlapSec: 5,
      mimeType: chunk.mimeType || chunk.blob.type || '',
      extension: ext,
      totalDurationSec: totalSpan,
    });
    if (containerSlices?.length) {
      const baseName = (chunk.filename || 'chunk').replace(/\.[^.]+$/, '');
      const out = containerSlices.map((s, idx) => {
        const blob = new Blob([s.bytes], {type: s.mimeType});
        const sliceStart = baseStart + s.sliceStartRel;
        const sliceEnd = baseStart + s.sliceEndRel;
        const coreStart = idx === 0
          ? (chunk.coreStartSec ?? (baseStart + s.coreStartRel))
          : Math.max(chunk.coreStartSec ?? baseStart, baseStart + s.coreStartRel);
        const coreEnd = idx === containerSlices.length - 1
          ? (chunk.coreEndSec ?? (baseStart + s.coreEndRel))
          : Math.min(chunk.coreEndSec ?? sliceEnd, baseStart + s.coreEndRel);
        return {
          ...chunk,
          blob,
          byteLength: blob.size,
          mimeType: s.mimeType,
          extension: s.extension,
          filename: `${baseName}-part${idx}.${s.extension}`,
          startSec: sliceStart,
          endSec: sliceEnd,
          coreStartSec: coreStart,
          coreEndSec: coreEnd,
        };
      });
      if (out.every((part) => part.blob.size <= MAX_UPLOAD)) {
        return out;
      }
    }
  } catch { /* fall back to WebAudio decode below */ }

  const AC = globalThis.AudioContext || globalThis.webkitAudioContext;
  if (!AC) throw new Error('exact_chunk_too_large');
  const ac = new AC();
  try {
    let decoded = await ac.decodeAudioData(rawBuffer);
    const totalDur = decoded.duration || Math.max(1, (chunk.endSec || 0) - (chunk.startSec || 0));
    const nChan = decoded.numberOfChannels || 1;
    const len = decoded.length;
    const sr = decoded.sampleRate || 16000;
    const mono = new Float32Array(len);
    for (let ch = 0; ch < nChan; ch += 1) {
      const channel = decoded.getChannelData(ch);
      for (let i = 0; i < len; i += 1) mono[i] += channel[i] / nChan;
    }
    decoded = null;
    const maxSliceSec = 540; // ~17.3MB at 16kHz 16-bit mono WAV
    const sliceSamples = Math.max(16000, Math.floor(maxSliceSec * sr));
    const overlapSamples = Math.min(Math.floor(5 * sr), Math.floor(sliceSamples / 6));
    const slices = [];
    for (let startIdx = 0; startIdx < len;) {
      const endIdx = Math.min(len, startIdx + sliceSamples);
      const ovStartIdx = Math.max(0, startIdx - overlapSamples);
      const ovEndIdx = Math.min(len, endIdx + overlapSamples);
      const wavBlob = encodeMono16kWav(mono.subarray(ovStartIdx, ovEndIdx), sr);
      const scale = totalDur / Math.max(1, len);
      const sliceStart = baseStart + ovStartIdx * scale;
      const coreStart = Math.max(chunk.coreStartSec ?? baseStart, baseStart + startIdx * scale);
      const coreEnd = Math.min(chunk.coreEndSec ?? (baseStart + totalDur), baseStart + endIdx * scale);
      slices.push({
        ...chunk,
        blob: wavBlob,
        filename: `${(chunk.filename || 'chunk').replace(/\.[^.]+$/, '')}-part${slices.length}.wav`,
        startSec: sliceStart,
        endSec: baseStart + ovEndIdx * scale,
        coreStartSec: coreStart,
        coreEndSec: coreEnd,
        timeScale: 1
      });
      if (endIdx >= len) break;
      startIdx = endIdx;
    }
    return slices;
  } catch {
    throw new Error('exact_chunk_split_failed');
  } finally {
    try { await ac.close(); } catch {}
  }
}

async function exactWhisperChunk(session, message, chunk, ctx) {
  const parts = await splitLargeAudioChunk(chunk);
  if (parts.length > 1) {
    const merged = [];
    for (const part of parts) {
      const cues = await exactWhisperSingleChunk(session, message, part, ctx);
      merged.push(...cues);
    }
    return merged;
  }
  return exactWhisperSingleChunk(session, message, parts[0], ctx);
}

async function exactWhisperSingleChunk(session, message, chunk, ctx) {
  // Same Groq request shape as exact-direct.js / precise-pipeline.mjs,
  // with per-model 429 cooldown so a rate-limited model doesn't burn tries.
  let lastError = null;
  const now = Date.now();
  const models = ['whisper-large-v3', 'whisper-large-v3-turbo'].sort((a, b) => {
    const ac = (groqCooldownUntil.get(a) || 0) > now ? 1 : 0;
    const bc = (groqCooldownUntil.get(b) || 0) > now ? 1 : 0;
    return ac - bc;
  });
  for (const model of models) {
    let explicitWhisperLang = toWhisperLanguageCode(session?.manualSourceLanguage || '');
    for (let langPass = 0; langPass < 2; langPass += 1) {
      const form = new FormData();
      form.append('file', chunk.blob, chunk.filename);
      form.append('model', model);
      form.append('response_format', 'verbose_json');
      form.append('timestamp_granularities[]', 'segment');
      form.append('timestamp_granularities[]', 'word');
      form.append('temperature', '0');
      if (explicitWhisperLang) form.append('language', explicitWhisperLang);
      const response = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
        method: 'POST',
        headers: {Authorization: `Bearer ${message.groqApiKey}`},
        body: form,
        signal: ctx.signal
      });
      const result = await response.json().catch(() => null);
      if (response.ok && result) {
        groqCooldownUntil.delete(model);
        if (result.language) {
          ctx.state.sourceLanguage = EXACT_LANGUAGE_CODES[String(result.language).toLowerCase()]
            || ctx.state.sourceLanguage;
        }
        // Rolling-record slices at non-1x playback carry timeScale
        // (media sec per audio sec); download rungs leave it unset.
        const timeScale = Number(chunk.timeScale) || 1;
        return (result.segments || []).map((segment) => {
          const segText = String(segment.text || '').trim();
          const start = chunk.startSec + Number(segment.start || 0) * timeScale;
          const maxDur = Math.max(8, Math.min(14, (segText.length / 8) + 4));
          const rawEnd = chunk.startSec + Number(segment.end || 0) * timeScale;
          const end = Math.min(rawEnd, start + maxDur);
          return {
            id: `${chunk.idPrefix || 'hls'}:${start.toFixed(3)}`, start, end,
            source: segText, translated: ''
          };
        }).filter((cue) => {
          if (!cue.source || cue.end <= cue.start) return false;
          const mid = (cue.start + cue.end) / 2;
          const isTail = ctx.state.duration > 0 && chunk.coreEndSec >= ctx.state.duration - 0.5;
          return mid >= chunk.coreStartSec && (isTail || mid < chunk.coreEndSec);
        });
      }
      if (response.status === 400 && explicitWhisperLang) {
        // Fallback to Whisper auto-detect if Groq rejects an edge BCP-47/ISO tag.
        explicitWhisperLang = '';
        continue;
      }
      if (response.status === 429) {
        const retryAfter = Number(response.headers?.get?.('retry-after')) || 35;
        groqCooldownUntil.set(model, Date.now() + Math.min(120000, Math.max(5000, retryAfter * 1000)));
      }
      lastError = new Error(response.status === 401 ? 'groq_auth_failed'
        : response.status === 429 ? 'groq_quota_exceeded' : 'groq_transcription_failed');
      lastError.code = lastError.message;
      lastError.status = response.status; // failover: 429/5xx = transient
      break;
    }
    if (lastError?.status !== 429) break; // rotate model only on quota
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
    apiKey: message.apiKey,
    targetLanguage: session.targetLanguage,
    sourceLanguage: ctx.state.sourceLanguage || session.manualSourceLanguage || '',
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
    entries: [], begin: entry, note: entry, update: (e) => e,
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
      source, origin, tryNumber, priority: entry.priority,
      diag: entry.diag || null
    });
    ctx.updateDiag = (diag, httpStatus = 0) => {
      session.attempts.update(attempt, {diag, httpStatus});
      if (diag && session.diagnostics) {
        if (diag.stage) session.diagnostics.lastStage = `${source}:${diag.stage}`;
        if (diag.container) session.diagnostics.activeContainer = diag.container;
        if (diag.codecs) session.diagnostics.activeCodecs = String(diag.codecs);
      }
      session.updatedAt = Date.now();
    };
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
      titanHealth.recordSuccess(source);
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
      titanHealth.recordFailure(source, reason, {httpStatus});
      const errDiag = {
        ...(error?.diag || {}),
        ...(error?.details?.codecs ? {codecs: [].concat(error.details.codecs).join(',')} : {}),
        ...(error?.details?.url ? {url: error.details.url} : {}),
        note: error?.message && error.message !== reason ? sanitizeNoteUrls(error.message) : ''
      };
      if (session.diagnostics) session.diagnostics.lastError = reason;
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
        session.attempts.finish(attempt, 'failed', {reason, httpStatus, diag: errDiag});
        session.updatedAt = Date.now();
        return null;
      }
      // Transient: withdraw readiness (others may win during backoff),
      // log the retry countdown, wait with jitter, retry same rung.
      // Partial buffered cues are kept. Race cancellation during the
      // wait finishes the attempt as cancelled, not failed.
      ctx.withdrawReady();
      const waitMs = Math.round(delay * (0.8 + Math.random() * 0.4));
      session.attempts.retrying(attempt, {reason, httpStatus, delayMs: waitMs, diag: errDiag});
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
      session.attempts.finish(attempt, 'failed', {reason, httpStatus, diag: errDiag});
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
    let settled = false;
    let muxGateTimer = null;
    const clearMuxGate = () => {
      if (muxGateTimer) { clearTimeout(muxGateTimer); muxGateTimer = null; }
    };
    const finishIfDone = () => {
      if (settled) return;
      const winner = arbiter?.winnerId ? byId(arbiter.winnerId) : null;
      if (winner?.settled) {
        settled = true;
        clearMuxGate();
        session.raceAddEntry = null;
        resolve({winner, result: winner.result || null});
      } else if (entries.every((entry) => entry.settled)) {
        settled = true;
        clearMuxGate();
        session.raceAddEntry = null;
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
    const SUBTITLE_RUNG_SOURCES = new Set([
      'cache', 'youtube-timedtext', 'subtitle-track', 'cue-track',
      'hls-subtitle-rendition', 'dash-text-rendition', 'provider',
      'embed-extractor', 'external-subtitles'
    ]);
    const startReady = () => {
      if (arbiter?.winnerId || session.abort.signal.aborted) return;
      const activeSubCount = entries.filter((e) => SUBTITLE_RUNG_SOURCES.has(e.source) && e.started && !e.settled).length;
      const activeAudioCount = entries.filter((e) => !SUBTITLE_RUNG_SOURCES.has(e.source) && e.started && !e.settled).length;
      let usedSubSlots = activeSubCount;
      let usedAudioSlots = activeAudioCount;
      for (const entry of [...entries].sort((a, b) => a.priority - b.priority)) {
        if (entry.started || entry.settled) continue;
        const isSubRung = SUBTITLE_RUNG_SOURCES.has(entry.source);
        if (!isSubRung && !audioShutdownCtrl.audioEnabled) {
          entry.settled = true;
          continue;
        }
        if (isSubRung && usedSubSlots >= titanResources.ceilingFor('subtitleDiscovery')) continue;
        if (!isSubRung && usedAudioSlots >= titanResources.ceilingFor('audioDiscovery')) continue;
        if (titanHealth.isCircuitOpen(entry.source)) {
          const hasHealthyAlt = entries.some((other) => other !== entry && !other.settled && !titanHealth.isCircuitOpen(other.source));
          if (hasHealthyAlt) continue;
        }
        const sameKindActive = entries.some((other) => other !== entry
          && other.source === entry.source && other.started && !other.settled);
        if (sameKindActive) continue;
        // Muxed extraction downloads video bytes only to discard them:
        // hold until pure-audio/subtitle rungs settle or 2000ms elapses,
        // then unblock cleanly even if pure-audio rungs are still retrying.
        if (entry.source === 'hls-muxed-audio' || entry.source === 'dash-muxed-audio') {
          const muxWaitElapsed = (Date.now() - (session.startedAt || 0)) >= 2000;
          const blocking = !muxWaitElapsed && entries.some((other) =>
            other.source !== 'hls-muxed-audio'
            && other.source !== 'dash-muxed-audio'
            && !other.settled);
          if (blocking) {
            if (!muxGateTimer) {
              const delay = Math.max(50, 2050 - (Date.now() - (session.startedAt || 0)));
              muxGateTimer = setTimeout(() => { muxGateTimer = null; startReady(); }, delay);
            }
            continue;
          }
        }
        // No arbiter (exact-failover.js missing): degrade to the old
        // sequential ladder rather than racing without arbitration.
        if (!arbiter && entries.some((other) => other.started && !other.settled)) {
          continue;
        }
        if (isSubRung) usedSubSlots += 1;
        else usedAudioSlots += 1;
        start(entry);
      }
    };
    session.raceAddEntry = (newEntry) => {
      if (settled || arbiter?.winnerId || session.abort.signal.aborted) return false;
      entries.push(newEntry);
      if (arbiter) {
        newEntry.arbiter = arbiter;
        arbiter.add(newEntry.id, {priority: newEntry.priority, graceMs: newEntry.graceMs});
      }
      startReady();
      return true;
    };
    session.abort.signal.addEventListener('abort', () => {
      clearMuxGate();
      arbiter?.cancelAll();
      for (const entry of entries) if (!entry.started) entry.settled = true;
      finishIfDone();
    }, {once: true});
    if (!entries.length && !session.keepRaceOpenForMs) { resolve({winner: null, result: null}); return; }
    startReady();
    finishIfDone();
  });
}

// ---- Exact rolling-record fallback (PCM #17) -----------------------------
// Taps captured 16 kHz PCM (feed tee in begin(), anchors from
// source-bridge via background) and slices it on media time in
// exact-clone.js (RollingPcmRecorder). Created speculatively at
// exact-start so audio is not lost while the race runs;
// transcription/upload only starts if the rung activates it.
const EXACT_ROLLING = {
  'pcm-rolling': {
    recorder: 'pcmRecorder', stats: 'pcmStats', ctx: 'pcmCtx',
    translatedAll: 'pcmTranslatedAll', idPrefix: 'pcm',
    silentError: 'exact_pcm_silent',
    transcribeFailedError: 'exact_pcm_transcribe_failed',
    disposedError: 'exact_pcm_disposed', failedError: 'exact_pcm_failed',
    skipReason: 'pcm_not_present',
    applies: (message) => Boolean(message.pcmFallback),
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
  const recorder = new RollingPcmRecorder({
    idPrefix: kind.idPrefix,
    silentError: kind.silentError,
    transcribeFailedError: kind.transcribeFailedError,
    disposedError: kind.disposedError,
    transcribe: async (chunk) => {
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
  if (seed && performance.now() - seed.wallAt < 15000) {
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

const exactNativeHandlers = new Map();
function exactNativeDispatch(reqId, event) {
  const fn = exactNativeHandlers.get(String(reqId || ''));
  if (fn) fn(event);
}

async function exactRunNativeFallback(session, message, priorityOf) {
  const engine = exactEngine();
  return exactRunRung(session, {
    id: 'native-ytdlp', source: 'native-ytdlp', origin: 'companion',
    priority: priorityOf('native-ytdlp'),
    state: session, adopted: true, arbiter: null
  }, async (ctx) => {
    if (!message.nativeReady) return {skip: 'native_not_configured'};
    if (!message.groqReady) return {skip: 'exact_groq_unavailable'};
    engine.assertAudioOnly({kind: 'audio-rendition'});
    const nativeCandidates = [];
    const seenNative = new Set();
    const pushNativeUrl = (u) => {
      const clean = String(u || '').trim();
      if (!/^https?:\/\//i.test(clean) || seenNative.has(clean)) return;
      seenNative.add(clean);
      nativeCandidates.push(clean);
    };
    for (const c of (Array.isArray(message.candidates) ? message.candidates : [])) {
      if (c && c.kind !== 'subtitle' && c.kind !== 'captions') pushNativeUrl(c.url);
    }
    pushNativeUrl(message.src);
    for (const eu of (Array.isArray(message.embedUrls) ? message.embedUrls : [])) pushNativeUrl(eu);
    pushNativeUrl(message.url);
    const targetUrl = nativeCandidates[0] || '';
    if (!targetUrl) return {skip: 'url_missing'};
    const reqId = `nat-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const assembler = createNativeChunkAssembler();
    let translatedAll = true;
    let workChain = Promise.resolve();
    let settled = false;
    let resolveDone;
    let rejectDone;
    const donePromise = new Promise((res, rej) => { resolveDone = res; rejectDone = rej; });
    const onAbort = () => {
      if (settled) return;
      settled = true;
      chrome.runtime.sendMessage({target: 'background', type: 'native-ytdlp-abort', reqId}).catch(() => {});
      rejectDone(new Error('aborted'));
    };
    ctx.signal.addEventListener('abort', onAbort, {once: true});
    exactNativeHandlers.set(reqId, (event) => {
      if (settled || !event) return;
      if (event.type === 'manifest' && Number(event.durationSec) > 0) {
        ctx.state.duration = Number(event.durationSec);
        ctx.updateDiag?.({stage: 'native_manifest'});
      } else if (event.type === 'chunk-start' || event.type === 'chunk-part' || event.type === 'chunk-end') {
        workChain = workChain.then(async () => {
          const chunk = assembler.feed(event);
          if (!chunk) return;
          if (session.diagnostics) session.diagnostics.audioBytesFetched += chunk.blob.size || 0;
          ctx.updateDiag?.({stage: 'transcribing', bytesAudio: chunk.blob.size});
          const cues = await exactWhisperChunk(session, message, chunk, ctx);
          translatedAll = await exactTranslate(session, message, cues, ctx) && translatedAll;
          exactIngest(session, ctx, cues, [chunk.coreStartSec, chunk.coreEndSec]);
        }).catch((err) => {
          if (!settled) { settled = true; rejectDone(err); }
        });
      } else if (event.type === 'done') {
        workChain.then(() => {
          if (!settled) { settled = true; resolveDone(); }
        }, (err) => {
          if (!settled) { settled = true; rejectDone(err); }
        });
      } else if (event.type === 'error') {
        if (!settled) {
          settled = true;
          const err = new Error(event.code || 'native_failed');
          err.code = event.code || 'native_failed';
          rejectDone(err);
        }
      }
    });
    try {
      const started = await chrome.runtime.sendMessage({
        target: 'background', type: 'native-ytdlp-extract',
        reqId, url: targetUrl, urls: nativeCandidates.slice(0, 5),
        referer: message.url || '',
        startTimeSec: session.anchor || 0
      }).catch((err) => ({ok: false, error: err?.message || 'native_unavailable'}));
      if (!started?.ok) {
        const code = started?.error || 'native_unavailable';
        if (code === 'native_not_configured' || code === 'native_host_missing') {
          return {skip: code};
        }
        const err = new Error(code);
        err.code = code;
        throw err;
      }
      await donePromise;
      ctx.state.complete = Boolean(ctx.state.store?.length);
      exactRecomputeFrontier(ctx.state);
      return {cacheable: ctx.state.complete && translatedAll};
    } finally {
      exactNativeHandlers.delete(reqId);
      ctx.signal.removeEventListener('abort', onAbort);
    }
  });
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
      const evt = mse.lastStatus?.event || '';
      if (!mse.queue.length && !stats.segmentsAccepted && !hasCues) {
        if (evt === 'muxed' || evt === 'encrypted') {
          throw new Error('mse_muxed_or_encrypted');
        }
        const noBufLimitMs = session.signals && session.signals.mse === false ? 2000 : 10000;
        if (!stats.buffersSeen && now - activatedAt > noBufLimitMs) {
          throw new Error('mse_no_segments');
        }
      }
      if (evt === 'disposed' || now - mse.lastProgressAt > 30000) {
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
    const cacheSourceLang = normalizeSourceLanguage(session.manualSourceLanguage || 'auto');
    const key = engine.cacheKey(fp, {
      sourceLanguage: cacheSourceLang, targetLanguage: session.targetLanguage, model: 'exact'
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
      session.won = true;
      session.savedInCache = true;
      session.pcmRecorder?.dispose();
      exactDropMse(session);
      if (livePartialSession && livePartialSession.key === key) {
        livePartialSession.savedInCache = true;
        clearLivePartialTimers(livePartialSession);
      }
      exactPill(session, 'cached');
      return;
    }

    // Seed any live/partial cues from this session or prior partial checkpoints
    // into session.store so instant rewind works immediately without wiping them
    // if download rungs fail or fall back to MSE / PCM-rolling.
    const mergeSeedRanges = (rawRanges = []) => {
      const merged = engine.mergeFiniteRanges
        ? engine.mergeFiniteRanges([...(session.intervals || []), ...(rawRanges || [])])
        : [...(session.intervals || []), ...(rawRanges || [])];
      session.intervals = merged;
      for (const [s, e] of merged) {
        session.store?.addCoverage?.(s, e);
      }
    };
    if (livePartialSession?.key === key && livePartialSession.store?.length) {
      session.store.add(livePartialSession.store.cues || []);
      mergeSeedRanges(livePartialSession.store.coveredRanges || []);
      exactRecomputeFrontier(session);
      for (let at = 0; at < session.store.cues.length; at += 400) {
        exactSend(session, 'exact-cues', session.store.cues.slice(at, at + 400), {
          coveredRanges: exactCombinedCoveredRanges(session)
        });
      }
    } else {
      const partialHit = await exactCache.getPartial(key, fp).catch(() => null);
      if (partialHit?.cues?.length) {
        const partialRanges = partialHit.coveredRanges?.length
          ? partialHit.coveredRanges
          : (partialHit.cues.coveredRanges || []);
        session.store.add(partialHit.cues.cues || []);
        mergeSeedRanges(partialRanges);
        if (livePartialSession && livePartialSession.key === key) {
          livePartialSession.store.add(partialHit.cues.cues || []);
          for (const [s, e] of partialRanges) {
            livePartialSession.store.addCoverage(s, e);
          }
        }
        exactRecomputeFrontier(session);
        for (let at = 0; at < session.store.cues.length; at += 400) {
          exactSend(session, 'exact-cues', session.store.cues.slice(at, at + 400), {
            coveredRanges: exactCombinedCoveredRanges(session)
          });
        }
      }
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
    const selMode = message.sourceSelectionMode || session.sourceSelectionMode || config?.sourceSelectionMode || 'smart-auto';
    const scoreCand = (c) => {
      const codecStr = `${c.codec || c.codecs || ''} ${c.url || ''}`;
      const audioQuality = /opus|flac|wav/i.test(codecStr) ? 0.95 : /aac|m4a|mp4a/i.test(codecStr) ? 0.85 : 0.72;
      const estimatedSpeed = (Number(c.bitrate) || 0) > 0 && Number(c.bitrate) <= 160000 ? 0.85 : 0.7;
      return scoreAudioCandidate({
        identityConfidence: 0.9,
        capabilityClass: 'A',
        estimatedSpeed,
        reliability: 0.85 + Math.max(-0.2, titanHealth.scoreBias(c.origin || 'direct')),
        audioQuality,
        resourceEfficiency: 0.85
      }, selMode);
    };
    const audioCandidates = candidates
      .filter((c) => c.kind === 'audio')
      .map((c) => ({...c, _titanScore: scoreCand(c)}))
      .sort((a, b) => b._titanScore - a._titanScore);
    const directCandidates = candidates
      .filter((c) => c.kind === 'direct')
      .map((c) => ({...c, _titanScore: scoreCand(c)}))
      .sort((a, b) => b._titanScore - a._titanScore);
    const advOpts = message.sourceAdvanced || config?.sourceAdvanced || {};
    const isAudioAllowed = () => Boolean(
      message.groqReady
      && session.audioProcessingEnabled !== false
      && message.audioProcessingEnabled !== false
      && audioShutdownCtrl.audioEnabled
      && config?.audioProcessingEnabled !== false
    );
    const existingCandidateKeys = new Set(
      candidates.map((c) => `${c.kind}:${c.url}`));
    session.knownCandidateKeys = existingCandidateKeys;

    const isRangeCovered = (s, e) => (session.preservedIntervals || [])
      .some(([a, b]) => a <= s + 1.5 && b >= e - 1.5);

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
        const rawBuf = await response.arrayBuffer();
        if (rawBuf.byteLength > 5 * 1024 * 1024) throw new Error('subtitle_too_large');
        const text = decodeUnicodeSubtitleBytes(rawBuf);
        if (/^\s*#EXTM3U\b/i.test(text)) {
          const hlsRes = await downloadExactHlsSubtitles(candidate.url, {
            signal: ctx.signal,
            credentials: 'include',
            manifestCache: session.manifestCache,
            fetch: exactManifestFetch({...candidate, kind: 'hls', manifestBody: text}, lease.fetch),
            targetLanguage: session.targetLanguage,
            parseCues: (subText) => parseSubtitleCues(subText)
          });
          const hlsCues = hlsRes.cues.map((cue) => ({
            id: `hlssub:${cue.start.toFixed(3)}`,
            start: cue.start, end: cue.end, source: cue.source ?? cue.text ?? '', translated: ''
          }));
          if (!hlsCues.length) throw new Error('hls_subtitle_empty');
          if (isThumbnailSpriteTrack(hlsCues)) throw new Error('subtitle_thumbnail_track');
          const verHls = verifySubtitleCandidate(hlsCues, {
            videoDurationSec: ctx.state.duration,
            expectedLanguage: candidate.lang || hlsRes.language || '',
            detectedLanguage: hlsRes.language || candidate.lang || '',
            hasIdentityMatch: true,
            isExternalRepository: candidate.origin === 'external-db'
          });
          if (!verHls.accepted) throw new Error(verHls.reason || 'subtitle_coverage_mismatch');
          if (verHls.verifiedTimingLock) {
            ctx.state.timingLocked = true;
            session.timingLocked = true;
          }
          const lastEnd = hlsCues[hlsCues.length - 1].end;
          if (hlsRes.language) ctx.state.sourceLanguage = hlsRes.language;
          const translatedAll = await exactTranslate(session, message, hlsCues, ctx);
          ctx.state.duration = ctx.state.duration || hlsRes.durationSec || lastEnd;
          ctx.state.complete = lastEnd >= ctx.state.duration - 2;
          exactIngest(session, ctx, hlsCues, [0, lastEnd]);
          return {cacheable: translatedAll && ctx.state.complete};
        }
        const cues = parseSubtitleCues(text, {format: candidate.ext || ''})
          .map((cue) => ({
            id: `sub:${cue.start.toFixed(3)}`, start: cue.start, end: cue.end,
            source: cue.source ?? cue.text ?? '', translated: ''
          }));
        if (!cues.length) throw new Error('subtitle_empty');
        if (isThumbnailSpriteTrack(cues, candidate.url)) {
          throw new Error('subtitle_thumbnail_track');
        }
        const isExt = candidate.origin === 'external-db';
        const ver = verifySubtitleCandidate(cues, {
          videoDurationSec: ctx.state.duration,
          expectedLanguage: candidate.lang || '',
          detectedLanguage: candidate.lang || '',
          hasIdentityMatch: !isExt || Boolean(candidate.imdbMatched || session.discoveredImdbId),
          isExternalRepository: isExt
        });
        if (!ver.accepted) throw new Error(ver.reason || 'subtitle_coverage_mismatch');
        if (ver.verifiedTimingLock) {
          ctx.state.timingLocked = true;
          session.timingLocked = true;
        }
        const lastEnd = cues[cues.length - 1].end;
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
    const makeRefreshFn = (kind, candidateUrl, lease = null) => async () => {
      const refreshed = await chrome.runtime.sendMessage({
        target: 'background', type: 'exact-refresh',
        tabId: session.tabId, kind, url: candidateUrl
      }).catch(() => null);
      const fresh = refreshed?.candidate;
      if (!fresh?.url) throw new Error('signed_url_refresh_failed');
      if (fresh.manifestBody) return {text: fresh.manifestBody, url: fresh.url};
      const fetcher = lease?.fetch || fetch;
      const res = await fetcher(fresh.url, {credentials: 'include'});
      if (!res.ok) throw new Error('signed_url_refresh_failed');
      return {text: await res.text(), url: fresh.url};
    };

    async function decodeOpusPacketsToWav(packets) {
      if (typeof globalThis.AudioDecoder !== 'function' || !packets?.length) {
        throw new Error('hls_opus_decoder_unavailable');
      }
      const chunks16k = [];
      let total16k = 0;
      let errOut = null;
      const decoder = new globalThis.AudioDecoder({
        output: (audioData) => {
          try {
            const nFrames = audioData.numberOfFrames;
            const sr = audioData.sampleRate || 48000;
            const nCh = Math.min(2, audioData.numberOfChannels || 1);
            const plane = new Float32Array(nFrames * nCh);
            audioData.copyTo(plane, {planeIndex: 0, format: 'f32'});
            const step = Math.max(1, sr / 16000);
            const outLen = Math.max(1, Math.floor(nFrames / step));
            const mono = new Float32Array(outLen);
            for (let i = 0; i < outLen; i += 1) {
              const srcIdx = Math.min(nFrames - 1, Math.floor(i * step));
              let acc = 0;
              for (let c = 0; c < nCh; c += 1) acc += plane[srcIdx * nCh + c] || 0;
              mono[i] = acc / nCh;
            }
            chunks16k.push(mono);
            total16k += mono.length;
          } finally { audioData.close(); }
        },
        error: (e) => { errOut = e; }
      });
      try {
        const opusChannels = (packets[0]?.[0] & 0x04) ? 2 : 1;
        decoder.configure({codec: 'opus', sampleRate: 48000, numberOfChannels: opusChannels});
        let tsUs = 0;
        for (const pkt of packets) {
          if (errOut) break;
          decoder.decode(new globalThis.EncodedAudioChunk({
            type: 'key', timestamp: tsUs, data: pkt
          }));
          tsUs += 20000;
        }
        await decoder.flush();
        if (errOut) throw errOut;
        const merged = new Float32Array(total16k);
        let at = 0;
        for (const c of chunks16k) { merged.set(c, at); at += c.length; }
        return encodeMono16kWav(merged, 16000);
      } finally {
        try { decoder.close(); } catch {}
      }
    }

    const hlsWork = (candidate, muxed = false) => async (ctx) => {
      engine.assertAudioOnly({
        kind: muxed ? 'muxed-audio-extraction' : 'audio-rendition'
      });
      const lease = exactRequestLease(candidate, message);
      ctx.updateDiag?.({
        stage: 'fetching_manifest',
        url: candidate.url,
        referer: lease.referer,
        frame: candidate.framePageUrl && candidate.framePageUrl !== message.url ? 'iframe' : 'top'
      });
      try {
        let translatedAll = true;
        const runHls = (allowDvr = false) => downloadExactHlsAudio(candidate.url, {
          signal: ctx.signal, startTimeSec: session.resumeFrom ?? session.anchor, allowDvr,
          allowOpusPackets: typeof globalThis.AudioDecoder === 'function',
          credentials: 'include', fetch: exactManifestFetch(candidate, lease.fetch),
          manifestCache: session.manifestCache,
          keepBlobs: false,
          refreshPlaylist: makeRefreshFn('hls', candidate.url, lease),
          ...(muxed ? {allowMuxed: true, muxedOnly: true} : {}),
          onManifest: (info) => {
            if (info?.durationSec > 0 && !ctx.state.duration) {
              ctx.state.duration = info.durationSec;
            }
            ctx.updateDiag?.({
              stage: 'preflight_ok',
              container: info?.container || '',
              codecs: info?.codecs || '',
              variantIndex: info?.variantIndex,
              variantCount: info?.variantCount
            });
          },
          onProgress: (prog) => {
            ctx.updateDiag?.({
              stage: 'downloading',
              segmentsFetched: prog?.fetched
            });
          },
          onChunk: async (chunk) => {
            if (chunk.backfill && isRangeCovered(chunk.coreStartSec, chunk.coreEndSec)) {
              return;
            }
            if (!chunk.whisperReady && chunk.outputContainer === 'opus-packets' && chunk.opusPackets?.length) {
              const wavBlob = await decodeOpusPacketsToWav(chunk.opusPackets);
              chunk = {
                ...chunk,
                blob: wavBlob,
                mimeType: 'audio/wav',
                extension: 'wav',
                filename: (chunk.filename || 'chunk.opus').replace(/\.[^.]+$/, '.wav'),
                whisperReady: true
              };
            }
            if (!chunk.whisperReady) {
              throw new Error(muxed
                ? 'hls_muxed_needs_transmux' : 'hls_needs_transmux');
            }
            if (muxed) chunk.idPrefix = 'hlsmux';
            if (session.diagnostics) {
              session.diagnostics.audioBytesFetched += chunk.blob.size || 0;
              session.diagnostics.videoBytesDiscarded += chunk.muxedExtraction?.discardedBytes || 0;
            }
            ctx.updateDiag?.({
              stage: 'transcribing',
              container: chunk.outputContainer || chunk.container,
              codecs: chunk.codec || '',
              bytesAudio: session.diagnostics?.audioBytesFetched || chunk.blob.size,
              bytesDiscarded: session.diagnostics?.videoBytesDiscarded || 0
            });
            const cues = await exactWhisperChunk(session, message, chunk, ctx);
            translatedAll = await exactTranslate(session, message, cues, ctx)
              && translatedAll;
            exactIngest(session, ctx, cues, [chunk.coreStartSec, chunk.coreEndSec]);
          }
        });
        let result;
        try {
          result = await runHls(false);
        } catch (err) {
          if (err?.code === 'live_playlist' && !ctx.state.store?.length) {
            ctx.updateDiag?.({stage: 'retry_dvr'});
            result = await runHls(true);
          } else {
            throw err;
          }
        }
        ctx.state.duration = result.durationSec || ctx.state.duration;
        ctx.state.complete = true;
        exactRecomputeFrontier(ctx.state);
        return {cacheable: translatedAll};
      } finally { lease.release(); }
    };

    const dashWork = (candidate, allowMuxed = false) => async (ctx) => {
      engine.assertAudioOnly({kind: allowMuxed ? 'muxed-audio-extraction' : 'audio-rendition'});
      const lease = exactRequestLease(candidate, message);
      ctx.updateDiag?.({stage: allowMuxed ? 'fetching_muxed_mpd' : 'fetching_mpd', url: candidate.url, referer: lease.referer});
      try {
        let translatedAll = true;
        const result = await downloadExactDashAudio(candidate.url, {
          signal: ctx.signal, startTimeSec: session.resumeFrom ?? session.anchor, allowMuxed,
          credentials: 'include', fetch: exactManifestFetch(candidate, lease.fetch),
          keepBlobs: false,
          refreshManifest: makeRefreshFn('dash', candidate.url, lease),
          onProgress: (prog) => {
            ctx.updateDiag?.({stage: 'downloading', segmentsFetched: prog?.fetched});
          },
          onChunk: async (chunk) => {
            if (chunk.backfill && isRangeCovered(chunk.coreStartSec, chunk.coreEndSec)) {
              return;
            }
            if (!chunk.whisperReady) throw new Error('dash_needs_transmux');
            if (session.diagnostics) {
              session.diagnostics.audioBytesFetched += chunk.blob.size || 0;
              if (chunk.sourceByteLength && chunk.byteLength) {
                session.diagnostics.videoBytesDiscarded = (session.diagnostics.videoBytesDiscarded || 0)
                  + Math.max(0, chunk.sourceByteLength - chunk.byteLength);
              }
            }
            if (chunk.language && !ctx.state.sourceLanguage) {
              ctx.state.sourceLanguage = chunk.language;
            }
            ctx.updateDiag?.({stage: 'transcribing', bytesAudio: session.diagnostics?.audioBytesFetched || chunk.blob.size});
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
      ctx.updateDiag?.({stage: 'fetching_audio', url: candidate.url, referer: lease.referer});
      try {
        const response = await lease.fetch(candidate.url, {
          credentials: 'include', signal: ctx.signal
        });
        if (!response.ok) {
          const error = new Error('audio_fetch_failed');
          error.status = response.status;
          throw error;
        }
        const totalBytes = Number(response.headers?.get?.('content-length')) || 0;
        const acceptRanges = String(response.headers?.get?.('accept-ranges') || '').toLowerCase();
        const MAX_SINGLE_AUDIO = 20 * 1024 * 1024;
        const ext = String(candidate.ext || 'mp3').toLowerCase();
        const isStreamableRaw = ext === 'mp3' || ext === 'aac';
        // Large containered audio (>20 MB m4a/ogg/flac/wav/webm) cannot be
        // blindly Range-sliced because headers live at offset 0; reject so
        // direct-audio-track handles sample-table Range demux cleanly.
        if (totalBytes > MAX_SINGLE_AUDIO && !isStreamableRaw) {
          try { await response.body?.cancel?.(); } catch {}
          throw new Error('audio_container_too_large');
        }
        // Large standalone streamable audio (>20 MB MP3/AAC) exceeds Groq
        // Whisper's 24 MB upload cap; slice with HTTP Range requests.
        if (totalBytes > MAX_SINGLE_AUDIO && acceptRanges !== 'none') {
          try { await response.body?.cancel?.(); } catch {}
          const sliceSize = 15 * 1024 * 1024;
          let translatedAll = true;
          let cursorSec = 0;
          const estTotalSec = ctx.state.duration > 0 ? ctx.state.duration : 0;
          for (let offset = 0, part = 0; offset < totalBytes; offset += sliceSize, part += 1) {
            const end = Math.min(totalBytes - 1, offset + sliceSize - 1);
            const rRes = await lease.fetch(candidate.url, {
              credentials: 'include',
              signal: ctx.signal,
              headers: {Range: `bytes=${offset}-${end}`}
            });
            if (!rRes.ok) {
              const err = new Error('audio_fetch_failed');
              err.status = rRes.status;
              throw err;
            }
            const partBlob = await rRes.blob();
            if (session.diagnostics) session.diagnostics.audioBytesFetched += partBlob.size || 0;
            const partEndEst = estTotalSec > 0
              ? Math.max(cursorSec + 1, (end + 1) / totalBytes * estTotalSec)
              : Number.MAX_SAFE_INTEGER;
            const cues = await exactWhisperChunk(session, message, {
              blob: partBlob,
              filename: `audio_${part}.${ext}`,
              startSec: cursorSec,
              coreStartSec: cursorSec,
              coreEndSec: partEndEst
            }, ctx);
            translatedAll = await exactTranslate(session, message, cues, ctx) && translatedAll;
            const reached = cues.length
              ? cues[cues.length - 1].end
              : (Number.isFinite(partEndEst) && partEndEst < Number.MAX_SAFE_INTEGER ? partEndEst : cursorSec + 1);
            exactIngest(session, ctx, cues, [cursorSec, reached]);
            cursorSec = Math.max(cursorSec + 1, reached);
          }
          if (!ctx.state.duration && cursorSec > 0) ctx.state.duration = cursorSec;
          ctx.state.complete = true;
          exactRecomputeFrontier(ctx.state);
          return {cacheable: translatedAll};
        }
        const blob = await response.blob();
        if (session.diagnostics) session.diagnostics.audioBytesFetched += blob.size || 0;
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
      const runFlvStream = async () => {
        let translatedAll = true;
        const flvRes = await downloadExactFlvAudio(candidate.url, {
          fetch: lease.fetch,
          signal: ctx.signal,
          credentials: 'include',
          onProbe: (meta) => {
            if (Number(meta?.durationSec) > 0) ctx.state.duration = Number(meta.durationSec);
            ctx.updateDiag?.({stage: 'flv_probe', container: 'flv'});
          },
          onChunk: async (chunk) => {
            if (session.diagnostics) {
              session.diagnostics.audioBytesFetched += chunk.blob.size || 0;
              session.diagnostics.videoBytesDiscarded = Math.max(
                session.diagnostics.videoBytesDiscarded,
                chunk.videoBytesDiscarded || 0
              );
            }
            ctx.updateDiag?.({stage: 'transcribing', bytesAudio: chunk.blob.size});
            const cues = await exactWhisperChunk(session, message, chunk, ctx);
            translatedAll = await exactTranslate(session, message, cues, ctx) && translatedAll;
            exactIngest(session, ctx, cues, [chunk.coreStartSec, chunk.coreEndSec]);
          }
        });
        ctx.state.duration = flvRes.durationSec || ctx.state.duration;
        ctx.state.complete = true;
        exactRecomputeFrontier(ctx.state);
        return {cacheable: translatedAll};
      };
      try {
        const isFlvUrl = candidate.ext === 'flv' || /\.flv(?:[?#]|$)/i.test(String(candidate.url || ''));
        if (isFlvUrl) return await runFlvStream();
        const runDirect = (startAt, endAt) => prepareDirectExact({
          url: candidate.url, groqKey: message.groqApiKey, geminiKey: message.apiKey,
          targetLanguage: session.targetLanguage,
          sourceLanguage: session.manualSourceLanguage || '',
          startAt, endAt,
          signal: ctx.signal, fetchImpl: lease.fetch, credentials: candidate.credentials || 'include',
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
        const startAt = session.resumeFrom ?? session.anchor;
        let forward;
        try {
          forward = await runDirect(startAt, null);
        } catch (err) {
          if (err?.code === 'flv_stream') return await runFlvStream();
          throw err;
        }
        ctx.state.duration = forward.duration || ctx.state.duration;
        ctx.state.sourceLanguage = forward.language || '';
        ctx.state.complete = Boolean(forward.ok);
        let cacheable = ctx.state.complete && !forward.translationError;
        if (startAt > 1 && !isRangeCovered(0, startAt)) {
          try {
            const backfill = await runDirect(0, startAt);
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
          tabId: session.tabId, kind, url: candidate.url,
          ...(candidate.manifestBody ? {staleManifestBody: candidate.manifestBody} : {})
        }).catch(() => null);
        const fresh = refreshed?.candidate;
        if (!fresh?.url || (fresh.url === candidate.url && !fresh.manifestBody)) throw error;
        session.manifestCache?.delete?.(fresh.url);
        ctx.state = exactNewState(session);
        return factory({...candidate, ...fresh, kind})(ctx);
      }
    };
    const hlsSubtitleWork = (candidate) => async (ctx) => {
      engine.assertAudioOnly({kind: 'subtitle-track'});
      const lease = exactRequestLease(candidate, message);
      try {
        const result = await downloadExactHlsSubtitles(candidate.url, {
          signal: ctx.signal, credentials: 'include',
          manifestCache: session.manifestCache,
          fetch: exactManifestFetch(candidate, lease.fetch),
          targetLanguage: session.targetLanguage,
          language: session.manualSourceLanguage || '',
          parseCues: (text) => parseSubtitleCues(text)
        });
        const cues = result.cues.map((cue) => ({
          id: `hlssub:${cue.start.toFixed(3)}`,
          start: cue.start, end: cue.end, source: cue.text, translated: ''
        }));
        if (!cues.length) throw new Error('hls_subtitle_empty');
        if (isThumbnailSpriteTrack(cues)) throw new Error('subtitle_thumbnail_track');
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
    };
    const dashTextWork = (candidate) => async (ctx) => {
      engine.assertAudioOnly({kind: 'subtitle-track'});
      const lease = exactRequestLease(candidate, message);
      try {
        const result = await downloadExactDashSubtitles(candidate.url, {
          signal: ctx.signal, credentials: 'include',
          fetch: exactManifestFetch(candidate, lease.fetch),
          targetLanguage: session.targetLanguage,
          language: session.manualSourceLanguage || '',
          parseCues: (text) => parseSubtitleCues(text)
        });
        const cues = result.cues.map((cue) => ({
          id: `dashtext:${cue.start.toFixed(3)}`,
          start: cue.start, end: cue.end, source: cue.text, translated: ''
        }));
        if (!cues.length) throw new Error('dash_text_empty');
        if (isThumbnailSpriteTrack(cues)) throw new Error('subtitle_thumbnail_track');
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
    };
    const segmentWork = (observations) => async (ctx) => {
      engine.assertAudioOnly({kind: 'audio-rendition'});
      const lease = exactRequestLease({referer: message.url}, message);
      try {
        let translatedAll = true;
        const result = await downloadExactSegmentAudio(observations, {
          signal: ctx.signal, fetch: lease.fetch, credentials: 'include',
          keepBlobs: false,
          durationSec: session.duration > 0 ? session.duration : undefined,
          startTimeSec: session.resumeFrom ?? session.anchor,
          onChunk: async (chunk) => {
            if (chunk.backfill && isRangeCovered(chunk.coreStartSec, chunk.coreEndSec)) {
              return;
            }
            if (!chunk.whisperReady) throw new Error('segment_needs_transmux');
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
    };
    const candidateWork = {
      subtitle: withSignedRefresh('subtitle', subtitleWork),
      hls: withSignedRefresh('hls', hlsWork),
      // Signed-refresh re-probes as kind 'hls' (same candidate pool).
      hlsMuxed: withSignedRefresh('hls',
        (candidate) => hlsWork(candidate, true)),
      dash: withSignedRefresh('dash', dashWork),
      dashMuxed: withSignedRefresh('dash',
        (candidate) => dashWork(candidate, true)),
      audio: withSignedRefresh('audio', audioWork),
      direct: withSignedRefresh('direct', directWork)
    };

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
    const providerRefs = (Array.isArray(message.providerRefs)
      ? message.providerRefs : [])
      .filter((ref) => ref && /^https?:\/\//i.test(String(ref.url || '')))
      .slice(0, 3);
    const embedTargets = (Array.isArray(message.embedUrls) && message.embedUrls.length
      ? message.embedUrls
      : (message.url && /^https?:\/\//i.test(message.url) ? [message.url] : [])).slice(0, 6);
    const explicitImdbId = message.imdbId || extractImdbIdFromText(message.url || '') || '';
    const segmentObservations = Array.isArray(message.segmentObservations)
      ? message.segmentObservations.filter((obs) => obs && obs.url) : [];

    const buildRaceEntries = (excludedKeys = new Set(), isRecovery = false) => {
      const entries = [];
      const addEntry = (source, origin, index, work, exclusionKey = `${source}:${index}`) => {
        if (excludedKeys.has(exclusionKey) || excludedKeys.has(`${source}:${index}`)) return;
        let p = priorityOf(source, index);
        if (selMode === 'speed') {
          if (source === 'subtitle-track' || source === 'youtube-timedtext' || source === 'audio-file') p = Math.max(0, p - 15);
        } else if (selMode === 'accuracy') {
          if (source === 'subtitle-track' || source === 'youtube-timedtext' || source === 'external-subtitles') p = Math.max(0, p - 25);
        }
        entries.push({
          id: `${source}:${index}`, source, origin: origin || '',
          exclusionKey,
          priority: p, graceMs: graceOf(source),
          work, started: false, settled: false, cancelled: false,
          result: null, error: null, ctx: null, arbiter: null
        });
      };
      const noteSkip = (source, reason) => {
        if (isRecovery) return;
        session.attempts.note({
          source, status: 'skipped', reason, priority: priorityOf(source)
        });
      };

      // YouTube subtitle track (zero audio download) via scoped DNR headers
      // so chrome-extension:// Origin never gets 403-rejected by Innertube.
      addEntry('youtube-timedtext', '', 0, async (ctx) => {
        const youtube = globalThis.LingoExactYouTube;
        const videoId = youtube?.detectVideoId({url: message.url})
          || (message.embedUrl
            ? youtube?.detectVideoId({url: message.embedUrl}) : null);
        if (!videoId) return {skip: 'not_youtube'};
        engine.assertAudioOnly({kind: 'subtitle-track'});
        const lease = exactRequestLease({
          referer: 'https://www.youtube.com/',
          userAgent: 'com.google.android.youtube/20.10.38 (Linux; U; Android 11) gzip'
        }, {url: 'https://www.youtube.com/'});
        try {
          ctx.updateDiag?.({stage: 'youtube_discovery', videoId});
          const result = await youtube.getExactCues({
            url: message.url, videoId, apiKey: message.apiKey,
            targetLanguage: session.targetLanguage,
            sourceLanguage: session.manualSourceLanguage || '',
            playheadSeconds: session.anchor, signal: ctx.signal,
            fetch: lease.fetch,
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
        } finally { lease.release(); }
      }, 'youtube-timedtext');

      // YouTube audio-only fallback (#2b): downloads strictly adaptive audio/mp4
      // (itag 599/139/140, zero video bytes) in 2->5->10m chunks when timedtext
      // is missing, empty, or lacks usable captions.
      addEntry('youtube-audio', '', 0, async (ctx) => {
        if (!isAudioAllowed()) return {skip: 'audio_processing_disabled'};
        const youtube = globalThis.LingoExactYouTube;
        const videoId = youtube?.detectVideoId({url: message.url})
          || (message.embedUrl
            ? youtube?.detectVideoId({url: message.embedUrl}) : null);
        if (!videoId) return {skip: 'not_youtube'};
        if (!message.groqReady) return {skip: 'exact_groq_unavailable'};
        engine.assertAudioOnly({kind: 'direct-audio-track'});
        const lease = exactRequestLease({
          referer: 'https://www.youtube.com/',
          userAgent: 'com.google.android.youtube/20.10.38 (Linux; U; Android 11) gzip'
        }, {url: 'https://www.youtube.com/'});
        try {
          ctx.updateDiag?.({stage: 'youtube_audio_discovery', videoId});
          const tryStreams = async (streams) => {
            let lastErr = null;
            for (const streamCandidate of streams.slice(0, 4)) {
              try {
                ctx.updateDiag?.({stage: `youtube_audio_itag_${streamCandidate.itag}`, mime: streamCandidate.mimeType});
                return await candidateWork.direct({
                  ...streamCandidate,
                  origin: 'youtube-audio',
                  referer: 'https://www.youtube.com/'
                })(ctx);
              } catch (err) {
                if (ctx.signal.aborted) throw err;
                lastErr = err;
                if (ctx.state.store?.length) throw err;
                ctx.state = exactNewState(session);
              }
            }
            throw lastErr || new Error('youtube_audio_failed');
          };
          const info = await youtube.fetchAudioStreams(videoId, {
            signal: ctx.signal, fetch: lease.fetch
          });
          if (info.durationSeconds && !ctx.state.duration) {
            ctx.state.duration = info.durationSeconds;
          }
          try {
            return await tryStreams(info.streams);
          } catch (err) {
            const status = Number(err?.status)
              || Number(String(err?.code || err?.message || '').match(/_(401|403)$/)?.[1]) || 0;
            if (ctx.signal.aborted || ctx.state.store?.length || (status !== 401 && status !== 403)) {
              throw err;
            }
            ctx.updateDiag?.({stage: 'youtube_audio_refresh', videoId});
            const freshInfo = await youtube.fetchAudioStreams(videoId, {
              signal: ctx.signal, fetch: lease.fetch
            });
            ctx.state = exactNewState(session);
            return await tryStreams(freshInfo.streams);
          }
        } finally { lease.release(); }
      }, 'youtube-audio');

      // Native subtitle track file (.vtt/.srt/.ttml/.ass seen by webRequest
      // or named by the player config). Zero audio download, no Groq
      // needed; a coverage guard rejects ad/preview tracks whose cues end
      // far before the video does.
      if (!subtitleCandidates.length) noteSkip('subtitle-track', 'no_subtitle_source');
      subtitleCandidates.forEach((candidate, index) => {
        addEntry('subtitle-track', candidate.origin, index,
          candidateWork.subtitle(candidate), `subtitle-track:${candidate.url}`);
      });

      // textTracks cue harvest: cues the player already loaded into a
      // showing/hidden track (page probe -> player-config validation).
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
          if (isThumbnailSpriteTrack(cues)) throw new Error('subtitle_thumbnail_track');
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
        }, `cue-track:${index}`);
      });

      // HLS subtitle rendition (segmented WebVTT/TTML in the master).
      if (!hlsCandidates.length) noteSkip('hls-subtitle-rendition', 'no_hls_source');
      hlsCandidates.forEach((candidate, index) => {
        addEntry('hls-subtitle-rendition', candidate.origin, index,
          hlsSubtitleWork(candidate), `hls-subtitle-rendition:${candidate.url}`);
      });

      // DASH text AdaptationSet (TTML/WebVTT/stpp/wvtt in the MPD).
      if (!dashCandidates.length) noteSkip('dash-text-rendition', 'no_dash_text_source');
      dashCandidates.forEach((candidate, index) => {
        addEntry('dash-text-rendition', candidate.origin, index,
          dashTextWork(candidate), `dash-text-rendition:${candidate.url}`);
      });

      // Provider adapters (JW / Vimeo / Cloudflare / Brightcove/Mux/Bunny).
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
            const tryHlsSubtitlesForCandidate = async (candidate) => {
              if (candidate.kind !== 'hls') return null;
              const subLease = exactRequestLease(candidate, message);
              try {
                const subRes = await downloadExactHlsSubtitles(candidate.url, {
                  signal: ctx.signal, credentials: 'include',
                  manifestCache: session.manifestCache,
                  fetch: exactManifestFetch(candidate, subLease.fetch),
                  targetLanguage: session.targetLanguage,
                  language: session.manualSourceLanguage || '',
                  parseCues: (text) => parseSubtitleCues(text)
                });
                const cues = subRes.cues.map((cue) => ({
                  id: `hlssub:${cue.start.toFixed(3)}`,
                  start: cue.start, end: cue.end, source: cue.text, translated: ''
                }));
                if (!cues.length || isThumbnailSpriteTrack(cues)) return null;
                const lastEnd = cues[cues.length - 1].end;
                if (ctx.state.duration > 0 && lastEnd < ctx.state.duration * 0.5) return null;
                if (subRes.language) ctx.state.sourceLanguage = subRes.language;
                const translatedAll = await exactTranslate(session, message, cues, ctx);
                ctx.state.duration = ctx.state.duration || subRes.durationSec || lastEnd;
                ctx.state.complete = lastEnd >= ctx.state.duration - 2;
                exactIngest(session, ctx, cues, [0, lastEnd]);
                return {cacheable: translatedAll && ctx.state.complete};
              } catch {
                return null;
              } finally { subLease.release(); }
            };

            const usable = result.candidates.filter((candidate) =>
              candidateWork[candidate.kind]
              && !existingCandidateKeys.has(`${candidate.kind}:${candidate.url}`)
              && (message.groqReady || candidate.kind === 'subtitle' || candidate.kind === 'hls'));
            if (!usable.length) {
              return {skip: message.groqReady
                ? 'provider_candidates_duplicate' : 'exact_groq_unavailable'};
            }
            try { session.injectLateCandidates?.(usable); } catch {}
            let lastError = null;
            for (const candidate of usable.slice(0, 6)) {
              const withReferer = {...candidate, referer: candidate.referer || ref.referer || message.url};
              if (result.durationSeconds && !ctx.state.duration) {
                ctx.state.duration = result.durationSeconds;
              }
              if (withReferer.kind === 'hls') {
                const subOutcome = await tryHlsSubtitlesForCandidate(withReferer);
                if (subOutcome) return subOutcome;
                if (!message.groqReady) continue;
              }
              try {
                return await candidateWork[withReferer.kind](withReferer)(ctx);
              } catch (error) {
                if (ctx.signal.aborted) throw error;
                lastError = error;
                if (ctx.state.store?.length) throw error;
                ctx.state = exactNewState(session);
              }
            }
            throw lastError || new Error(message.groqReady ? 'provider_no_candidates' : 'exact_groq_unavailable');
          } finally { lease.release(); }
        }, `provider:${ref.url}`);
      });

      // Embed iframe & packed-script extractor (#7b): resolves subtitle files
      // directly and delegates discovered media exclusively via injectLateCandidates.
      if (!embedTargets.length) noteSkip('embed-extractor', 'no_embed_url');
      else if (!isRecovery) {
        addEntry('embed-extractor', 'embed', 0, async (ctx) => {
          engine.assertAudioOnly({kind: 'subtitle-track'});
          const lease = exactRequestLease({referer: message.url}, message);
          try {
            ctx.updateDiag?.({stage: 'scanning_embeds', count: embedTargets.length});
            const extracted = await resolveEmbedSources(embedTargets, {
              fetchImpl: lease.fetch, referer: message.url, signal: ctx.signal
            });
            if (extracted.imdbId && !session.discoveredImdbId) {
              session.discoveredImdbId = extracted.imdbId;
            }
            const allowedKinds = new Set(['subtitle', 'hls', 'dash', 'audio', 'direct', 'flv', 'segments']);
            const discovered = (extracted.candidates || []).filter((c) =>
              c && allowedKinds.has(c.kind)
              && !existingCandidateKeys.has(`${c.kind}:${c.url}`));
            if (!discovered.length) throw new Error('embed_no_candidates');
            const subtitleFiles = discovered.filter((c) => c.kind === 'subtitle');
            const mediaDiscovered = discovered.filter((c) => c.kind !== 'subtitle');
            if (mediaDiscovered.length) {
              try { session.injectLateCandidates?.(mediaDiscovered); } catch {}
            }
            let lastError = null;
            for (const candidate of subtitleFiles.slice(0, 4)) {
              try {
                ctx.updateDiag?.({stage: 'embed_subtitle', url: candidate.url});
                return await candidateWork.subtitle(candidate)(ctx);
              } catch (err) {
                if (ctx.signal.aborted) throw err;
                lastError = err;
                if (ctx.state.store?.length) throw err;
                ctx.state = exactNewState(session);
              }
            }
            if (mediaDiscovered.length) {
              return {skip: message.groqReady ? 'embed_delegated' : 'exact_groq_unavailable'};
            }
            throw lastError || new Error('embed_no_candidates');
          } finally { lease.release(); }
        }, 'embed-extractor');
      }

      // Optional zero-download external subtitle lookup (#19).
      if (selMode === 'manual' && advOpts.allowExternalSubtitles === false) {
        noteSkip('external-subtitles', 'manual_mode_disabled');
      } else if (!explicitImdbId && !embedTargets.length) {
        noteSkip('external-subtitles', 'no_external_imdb_id');
      } else {
        addEntry('external-subtitles', 'external-db', 0, async (ctx) => {
          engine.assertAudioOnly({kind: 'subtitle-track'});
          if (!explicitImdbId && !session.discoveredImdbId) {
            await exactAbortableSleep(1800, ctx.signal).catch(() => {});
          }
          const imdbId = explicitImdbId || session.discoveredImdbId || '';
          if (!imdbId) return {skip: 'no_external_imdb_id'};
          ctx.updateDiag?.({stage: 'querying_external_subs', imdbId});
          const subs = await lookupWyzieSubtitles(imdbId, {
            targetLanguage: session.targetLanguage, signal: ctx.signal
          });
          if (!subs.length) throw new Error('external_subtitles_empty');
          let lastErr = null;
          for (const sub of subs) {
            try {
              return await candidateWork.subtitle(sub)(ctx);
            } catch (err) {
              if (ctx.signal.aborted) throw err;
              lastErr = err;
              ctx.state = exactNewState(session);
            }
          }
          throw lastErr || new Error('external_subtitles_mismatch');
        }, 'external-subtitles');
      }

      // HLS audio rendition, per candidate.
      const canRunAudio = isAudioAllowed();
      const allowMuxed = selMode !== 'manual' || advOpts.allowMuxedAudio !== false;
      if (!canRunAudio) noteSkip('hls-audio-rendition', message.groqReady ? 'audio_processing_disabled' : 'exact_groq_unavailable');
      else if (!hlsCandidates.length) noteSkip('hls-audio-rendition', 'no_hls_source');
      (canRunAudio ? hlsCandidates : []).forEach((candidate, index) => {
        addEntry('hls-audio-rendition', candidate.origin, index,
          candidateWork.hls(candidate), `hls-audio-rendition:${candidate.url}`);
      });

      // DASH audio AdaptationSet, per candidate.
      if (!canRunAudio) noteSkip('dash-audio-rendition', message.groqReady ? 'audio_processing_disabled' : 'exact_groq_unavailable');
      else if (!dashCandidates.length) noteSkip('dash-audio-rendition', 'no_dash_source');
      (canRunAudio ? dashCandidates : []).forEach((candidate, index) => {
        addEntry('dash-audio-rendition', candidate.origin, index,
          candidateWork.dash(candidate), `dash-audio-rendition:${candidate.url}`);
      });

      // Sniffed pure-audio file.
      if (!canRunAudio) noteSkip('audio-file', message.groqReady ? 'audio_processing_disabled' : 'exact_groq_unavailable');
      else if (!audioCandidates.length) noteSkip('audio-file', 'no_audio_source');
      (canRunAudio ? audioCandidates : []).forEach((candidate, index) => {
        addEntry('audio-file', candidate.origin, index,
          candidateWork.audio(candidate), `audio-file:${candidate.url}`);
      });

      // Direct MP4/WebM audio track, per candidate.
      if (!canRunAudio) noteSkip('direct-audio-track', message.groqReady ? 'audio_processing_disabled' : 'exact_groq_unavailable');
      else if (!directCandidates.length) noteSkip('direct-audio-track', 'no_direct_source');
      (canRunAudio ? directCandidates : []).forEach((candidate, index) => {
        addEntry('direct-audio-track', candidate.origin, index,
          candidateWork.direct(candidate), `direct-audio-track:${candidate.url}`);
      });

      // Segment-template inference.
      if (!canRunAudio) {
        noteSkip('segment-template', message.groqReady ? 'audio_processing_disabled' : 'exact_groq_unavailable');
      } else if (segmentObservations.length < 3) {
        noteSkip('segment-template', 'no_segment_observations');
      } else {
        addEntry('segment-template', 'sniffed', 0,
          segmentWork(segmentObservations), 'segment-template');
      }

      // Muxed HLS audio extraction.
      if (!canRunAudio || !allowMuxed) noteSkip('hls-muxed-audio', !canRunAudio ? 'audio_processing_disabled' : 'manual_mode_disabled');
      else if (!hlsCandidates.length) noteSkip('hls-muxed-audio', 'no_hls_source');
      (canRunAudio && allowMuxed ? hlsCandidates : []).forEach((candidate, index) => {
        addEntry('hls-muxed-audio', candidate.origin, index,
          candidateWork.hlsMuxed(candidate), `hls-muxed-audio:${candidate.url}`);
      });

      // Muxed DASH audio extraction.
      if (!canRunAudio || !allowMuxed) noteSkip('dash-muxed-audio', !canRunAudio ? 'audio_processing_disabled' : 'manual_mode_disabled');
      else if (!dashCandidates.length) noteSkip('dash-muxed-audio', 'no_dash_source');
      (canRunAudio && allowMuxed ? dashCandidates : []).forEach((candidate, index) => {
        addEntry('dash-muxed-audio', candidate.origin, index,
          candidateWork.dashMuxed(candidate), `dash-muxed-audio:${candidate.url}`);
      });

      return entries;
    };

    const excludedKeys = new Set();
    const entries = buildRaceEntries(excludedKeys, false);

    const audioAllowedLate = Boolean(
      message.groqReady
      && session.audioProcessingEnabled !== false
      && audioShutdownCtrl.audioEnabled
      && config?.audioProcessingEnabled !== false
    );
    // Wire late-arriving candidates (e.g. iframe initialized after Start or
    // embed-extractor discoveries) directly into the active race.
    session.injectLateCandidates = (lateList = []) => {
      if (!session.raceAddEntry) return;
      for (const candidate of lateList) {
        if (!candidate?.url || !candidate?.kind) continue;
        const key = `${candidate.kind}:${candidate.url}`;
        if (existingCandidateKeys.has(key)) continue;
        existingCandidateKeys.add(key);
        const idx = existingCandidateKeys.size;
        const makeEntry = (source, workFn) => ({
          id: `${source}:late-${idx}`, source, origin: candidate.origin || 'sniffed',
          exclusionKey: `${source}:${candidate.url}`,
          priority: priorityOf(source, idx), graceMs: graceOf(source),
          work: workFn, started: false, settled: false, cancelled: false,
          result: null, error: null, ctx: null, arbiter: null,
          diag: {url: candidate.url, note: 'late-discovered'}
        });
        const allowAudioNow = audioAllowedLate && audioShutdownCtrl.audioEnabled && session.audioProcessingEnabled !== false;
        if (candidate.kind === 'subtitle' && candidateWork.subtitle) {
          subtitleCandidates.push(candidate);
          session.raceAddEntry(makeEntry('subtitle-track', candidateWork.subtitle(candidate)));
        } else if (candidate.kind === 'hls') {
          hlsCandidates.push(candidate);
          session.raceAddEntry(makeEntry('hls-subtitle-rendition', hlsSubtitleWork(candidate)));
          if (allowAudioNow) {
            session.raceAddEntry(makeEntry('hls-audio-rendition', candidateWork.hls(candidate)));
            session.raceAddEntry(makeEntry('hls-muxed-audio', candidateWork.hlsMuxed(candidate)));
          }
        } else if (candidate.kind === 'dash') {
          dashCandidates.push(candidate);
          session.raceAddEntry(makeEntry('dash-text-rendition', dashTextWork(candidate)));
          if (allowAudioNow) {
            session.raceAddEntry(makeEntry('dash-audio-rendition', candidateWork.dash(candidate)));
            session.raceAddEntry(makeEntry('dash-muxed-audio', candidateWork.dashMuxed(candidate)));
          }
        } else if (candidate.kind === 'audio' && allowAudioNow) {
          audioCandidates.push(candidate);
          session.raceAddEntry(makeEntry('audio-file', candidateWork.audio(candidate)));
        } else if (candidate.kind === 'direct' && allowAudioNow) {
          directCandidates.push(candidate);
          session.raceAddEntry(makeEntry('direct-audio-track', candidateWork.direct(candidate)));
        } else if (candidate.kind === 'flv' && allowAudioNow) {
          const flvCandidate = {...candidate, kind: 'direct', ext: 'flv'};
          directCandidates.push(flvCandidate);
          session.raceAddEntry(makeEntry('direct-audio-track', candidateWork.direct(flvCandidate)));
        } else if (candidate.kind === 'segments' && allowAudioNow && Array.isArray(candidate.observations) && candidate.observations.length >= 3) {
          session.raceAddEntry(makeEntry('segment-template', segmentWork(candidate.observations)));
        }
      }
    };

    // All rungs race; the priority winner has already adopted +
    // published its buffered cues and cancelled the rest by the time
    // this resolves. result is null if every rung failed/skipped, or
    // if the winner's work failed after committing.
    let race = await exactRaceRungs(session, entries);
    let winner = race.result;
    let recoveryCount = 0;
    while (!winner && race.winner && !session.complete && !session.abort.signal.aborted && recoveryCount < 3) {
      recoveryCount += 1;
      exactRecomputeFrontier(session);
      const frontier = Math.max(session.anchor || 0, session.frontier || 0);
      session.preservedCues = (session.store?.cues || []).filter((c) => c.quality === 'exact');
      session.preservedIntervals = engine.mergeFiniteRanges
        ? engine.mergeFiniteRanges(session.intervals || [])
        : [...(session.intervals || [])];
      session.resumeFrom = frontier;
      if (race.winner.exclusionKey) excludedKeys.add(race.winner.exclusionKey);
      excludedKeys.add(race.winner.id);
      const backupEntries = buildRaceEntries(excludedKeys, true);
      if (!backupEntries.length) break;
      exactPill(session, 'preparing');
      race = await exactRaceRungs(session, backupEntries);
      winner = race.result;
    }
    session.injectLateCandidates = null;
    if (session.abort.signal.aborted) return;

    const audioFallbacksOk = audioShutdownCtrl.audioEnabled
      && session.audioProcessingEnabled !== false
      && config?.audioProcessingEnabled !== false
      && message.audioProcessingEnabled !== false;

    if (!winner && audioFallbacksOk && (selMode !== 'manual' || advOpts.allowNativeHelper !== false)) {
      // Optional local yt-dlp/ffmpeg helper (#18): runs only if user granted
      // `nativeMessaging` permission and installed the Mac companion host.
      winner = await exactRunNativeFallback(session, message, priorityOf);
      if (session.abort.signal.aborted) return;
    }

    if (!winner && audioFallbacksOk && (selMode !== 'manual' || advOpts.allowMseCapture !== false)) {
      // MSE appendBuffer capture fallback (#15): preserve any restored/live
      // partial cues already in session.store while MSE fills around them.
      if (!session.store?.length) exactResetSourceState(session);
      winner = await exactRunMseFallback(session, message, priorityOf);
      if (session.abort.signal.aborted) return;
    }

    if (!winner && audioFallbacksOk && (selMode !== 'manual' || advOpts.allowTabPcm !== false)) {
      if (!session.store?.length) exactResetSourceState(session);
      winner = await exactRunRollingFallback(
        session, message, priorityOf, 'pcm-rolling');
      if (session.abort.signal.aborted) return;
    }

    if (!winner) {
      session.won = false;
      session.error = session.lastError || (message.groqReady ? 'exact_no_source' : 'exact_groq_unavailable');
      session.updatedAt = Date.now();
      exactPill(session, 'failed');
      return;
    }
    session.won = true;

    // Race winner (or fallback) won: drop the speculative rolling/MSE buffers.
    if (!session.pcmRecorder?.stats().activated) session.pcmRecorder?.dispose();
    exactDropMse(session);
    exactRecomputeFrontier(session);
    exactPill(session, session.complete ? 'exact' : 'preparing');
    if (winner.cacheable && session.complete && session.coverageStart <= 1) {
      await exactCache.put(key, {
        fingerprint: fp,
        sourceLanguage: session.manualSourceLanguage || session.sourceLanguage || 'auto',
        targetLanguage: session.targetLanguage, model: 'exact',
        cues: session.store, complete: true
      }).then(() => {
        session.savedInCache = true;
        session.updatedAt = Date.now();
        if (livePartialSession?.key === key) {
          livePartialSession.savedInCache = true;
          clearLivePartialTimers(livePartialSession);
        }
      }).catch((cacheErr) => {
        if (session.diagnostics) {
          session.diagnostics.cacheError = String(cacheErr?.message || 'cache_write_failed').slice(0, 80);
        }
      });
    }
  } catch (error) {
    if (session.abort.signal.aborted) return;
    const failover = exactFailover();
    const code = failover ? failover.reasonCode(error) : 'exact_failed';
    session.error = code;
    if (session.diagnostics) {
      session.diagnostics.lastError = code;
      session.diagnostics.lastStage = `session_error:${error?.name || 'Error'}${error?.message ? ':' + sanitizeNoteUrls(error.message).slice(0, 60) : ''}`;
    }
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
    signals: message.signals || null,
    playhead: livePlayhead ? {...livePlayhead} : null,
    autoSync: createAutoSyncState(),
    manifestCache: new Map(),
    knownCandidateKeys: null,
    preservedCues: [],
    preservedIntervals: [],
    resumeFrom: null,
    startedAt: Date.now(),
    updatedAt: Date.now(),
    targetLanguage: message.targetLanguage || 'en',
    manualSourceLanguage: (() => {
      const norm = normalizeSourceLanguage(message.sourceLanguage);
      return norm !== 'auto' ? norm : '';
    })(),
    anchor: Math.max(0, Number(message.currentTime) || 0),
    duration: Math.max(0, Number(message.duration) || 0),
    baseDuration: Math.max(0, Number(message.duration) || 0),
    precisionMode: Boolean(message.precisionMode ?? config?.exactPrepEnabled),
    audioProcessingEnabled: message.audioProcessingEnabled !== false && audioShutdownCtrl.audioEnabled,
    sourceSelectionMode: message.sourceSelectionMode || config?.sourceSelectionMode || 'smart-auto',
    timingLocked: false,
    phase: 'preparing', source: '',
    sourceLanguage: (() => {
      const norm = normalizeSourceLanguage(message.sourceLanguage);
      return norm !== 'auto' ? norm : '';
    })(),
    frontier: Math.max(0, Number(message.currentTime) || 0),
    coverageStart: Math.max(0, Number(message.currentTime) || 0),
    complete: false, savedInCache: false, intervals: [], store: null, error: '', lastError: '',
    lastErrorPriority: Infinity, race: null,
    attempts: exactNewAttemptLog(),
    pcmRecorder: null, pcmStats: null, pcmTranslatedAll: true,
    pcmCtx: null, mse: null,
    diagnostics: {
      lastStage: 'starting', activeContainer: '', activeCodecs: '',
      audioBytesFetched: 0, videoBytesDiscarded: 0, lastError: ''
    },
    abort: new AbortController()
  };
  exactSession = session;
  resetAutoSync(session);
  if (message.pcmFallback && message.groqReady) {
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
  resetAutoSync(session);
  session.manifestCache?.clear?.();
  exactSession = null;
  session.race?.arbiter?.cancelAll();
  session.abort.abort(); // linked rung controllers abort with it
  try { session.pcmRecorder?.dispose(); } catch {}
  exactDropMse(session);
}

// Dashboard snapshot: current exact preparation, no cue payloads.
function exactStatus() {
  const session = exactSession;
  if (!session) {
    if (!livePartialSession) return {ok: true, exact: null};
    const lp = livePartialSession;
    const merged = lp.store?.coveredRanges || [];
    const coverageSeconds = merged.reduce((sum, [a, b]) => sum + Math.max(0, b - a), 0);
    const chunks = merged.slice(0, 120).map(([a, b], index) => ({
      index: index + 1,
      startSec: Math.max(0, Math.round(a)),
      endSec: Math.max(0, Math.round(b)),
      status: 'done',
      percent: 100
    }));
    const lastEnd = merged.length ? merged[merged.length - 1][1] : 0;
    return {ok: true, exact: {
      title: lp.title, url: lp.url, source: 'live-partial',
      phase: config?.exactPrepEnabled ? 'preparing' : 'live-only',
      error: '',
      targetLanguage: lp.targetLanguage,
      sourceLanguage: lp.sourceLanguage || '',
      anchor: 0, duration: lp.duration || 0,
      frontier: lastEnd, coverageStart: merged.length ? merged[0][0] : 0,
      coverageSeconds, complete: Boolean(lp.savedInCache),
      savedInCache: Boolean(lp.savedInCache),
      cueCount: lp.store?.length || 0,
      intervals: merged, chunksDone: chunks.length, chunksTotal: chunks.length, chunks,
      attempts: [], race: null, pcm: null, mse: null, diagnostics: null,
      startedAt: lp.startedAt, updatedAt: lp.updatedAt
    }};
  }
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
  let activeAssigned = false;
  const chunks = (plan.length
    ? plan.slice(0, 120).map((chunk, index) => {
        const span = Math.max(1, chunk.coreEnd - chunk.coreStart);
        let covered = 0;
        for (const [a, b] of merged) {
          const ov = Math.min(chunk.coreEnd, b) - Math.max(chunk.coreStart, a);
          if (ov > 0) covered += ov;
        }
        const done = session.complete || merged.some(([a, b]) =>
          a <= chunk.coreStart + 1.5 && b >= chunk.coreEnd - 1.5);
        let status = 'queued';
        let percent = 0;
        if (done) {
          status = 'done';
          percent = 100;
        } else if (covered > 0.5) {
          status = 'active';
          activeAssigned = true;
          percent = Math.max(6, Math.min(99, Math.round((covered / span) * 100)));
        } else if (session.phase === 'preparing' && !activeAssigned
            && chunk.coreEnd > (session.anchor || 0)
            && (session.won || (session.race?.entries || []).some((e) => e.started && !e.settled))) {
          status = 'active';
          activeAssigned = true;
          percent = 12;
        }
        return {
          index: index + 1,
          startSec: Math.max(0, Math.round(chunk.coreStart)),
          endSec: Math.max(0, Math.round(chunk.coreEnd)),
          status,
          percent
        };
      })
    : merged.slice(0, 120).map(([a, b], index) => ({
        index: index + 1,
        startSec: Math.max(0, Math.round(a)),
        endSec: Math.max(0, Math.round(b)),
        status: 'done',
        percent: 100
      })));
  return {ok: true, exact: {
    title: session.title, url: session.url, source: session.source,
    phase: session.phase, error: session.error || '',
    targetLanguage: session.targetLanguage,
    sourceLanguage: session.sourceLanguage || '',
    precisionMode: Boolean(session.precisionMode ?? config?.exactPrepEnabled),
    audioProcessingEnabled: session.audioProcessingEnabled !== false && audioShutdownCtrl.audioEnabled,
    sourceSelectionMode: session.sourceSelectionMode || config?.sourceSelectionMode || 'smart-auto',
    timingLocked: Boolean(session.timingLocked),
    timingMode: session.timingLocked ? 'Locked' : (config?.captionStyle?.delayMode || 'auto'),
    provenance: session.source || '',
    persistenceState: session.savedInCache ? 'complete' : (livePartialSession?.dirty ? 'saving' : 'partial-saved'),
    hybridHandover: Boolean(session.diagnostics?.hybridHandover),
    anchor: session.anchor, duration: session.duration,
    frontier: session.frontier, coverageStart: session.coverageStart,
    coverageSeconds, complete: session.complete,
    savedInCache: Boolean(session.savedInCache),
    cueCount: session.store?.length || 0,
    intervals: merged, chunksDone, chunksTotal: plan.length || chunks.length, chunks,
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
    diagnostics: session.diagnostics || null,
    startedAt: session.startedAt, updatedAt: session.updatedAt
  }};
}

function exactExportSrt() {
  const engine = exactEngine();
  const store = exactSession?.store?.length
    ? exactSession.store
    : (livePartialSession?.store?.length ? livePartialSession.store : null);
  if (!engine || !store?.length) {
    return {ok: false, error: 'exact_no_cues'};
  }
  const title = exactSession?.title || livePartialSession?.title || activeTitle || '';
  const targetLanguage = exactSession?.targetLanguage || livePartialSession?.targetLanguage || config?.targetLanguage || 'en';
  return {
    ok: true,
    srt: engine.exportSRT(store),
    filename: engine.srtFilename(title, targetLanguage)
  };
}

async function lookupOfflineCacheEntry(message = {}) {
  const engine = exactEngine();
  if (!engine || !message.url) return {found: false};
  exactCache ||= new engine.ExactCache();
  const fp = engine.fingerprint({
    url: message.url,
    title: message.title || '',
    duration: Number(message.duration) || 0
  });
  const cacheSourceLang = normalizeSourceLanguage(message.sourceLanguage || 'auto');
  const key = engine.cacheKey(fp, {
    sourceLanguage: cacheSourceLang,
    targetLanguage: message.targetLanguage || 'en',
    model: 'exact'
  });
  const completeHit = await exactCache.get(key, fp).catch(() => null);
  if (completeHit?.cues?.length) {
    const lastEnd = completeHit.cues.cues[completeHit.cues.length - 1]?.end || 0;
    return {
      found: true,
      complete: true,
      key,
      fingerprint: fp,
      duration: completeHit.duration || lastEnd,
      coveredRanges: [[0, completeHit.duration || lastEnd]],
      cues: completeHit.cues.cues
    };
  }
  const partialHit = await exactCache.getPartial(key, fp).catch(() => null);
  if (partialHit?.cues?.length) {
    return {
      found: true,
      complete: false,
      key,
      fingerprint: fp,
      duration: partialHit.meta?.duration || 0,
      coveredRanges: partialHit.coveredRanges || partialHit.cues.coveredRanges || [],
      cues: partialHit.cues.cues
    };
  }
  return {found: false};
}

async function exactApplyAudioProcessing(enabled, nextConfig = null) {
  const allow = enabled !== false;
  audioShutdownCtrl.setAudioProcessingEnabled(allow);
  if (nextConfig) config = normalizeSettings({...config, ...nextConfig, audioProcessingEnabled: allow});
  else if (config) config = normalizeSettings({...config, audioProcessingEnabled: allow});
  if (!allow) {
    if (captureNode?.port) captureNode.port.onmessage = null;
    for (const track of stream?.getTracks() || []) {
      try { track.stop(); } catch {}
    }
    try { await socket?.close(1000, 'audio_processing_disabled'); } catch {}
    stream = socket = null;
    if (exactSession) {
      exactSession.audioProcessingEnabled = false;
      try { exactSession.pcmRecorder?.dispose(); } catch {}
      exactDropMse(exactSession);
      for (const entry of exactSession.race?.entries || []) {
        const isSub = new Set([
          'cache', 'youtube-timedtext', 'subtitle-track', 'cue-track',
          'hls-subtitle-rendition', 'dash-text-rendition', 'provider',
          'embed-extractor', 'external-subtitles'
        ]).has(entry.source);
        if (!isSub && entry.ctx && !entry.settled) {
          entry.cancelled = true;
          try { entry.ctx.controller.abort(new Error('audio_processing_disabled')); } catch {}
        }
      }
      if (exactSession.diagnostics) exactSession.diagnostics.lastStage = 'audio_processing_disabled';
    }
  } else if (exactSession) {
    exactSession.audioProcessingEnabled = true;
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.target !== 'offscreen') return false;
  (async () => {
    if (message.type === 'offline-cache-lookup') {
      sendResponse({ok: true, ...await lookupOfflineCacheEntry(message)});
      return;
    }
    // Exact messages are handled separately and must never throw into the
    // catch below, which tears down the live capture session.
    if (typeof message.type === 'string' && message.type.startsWith('exact-')) {
      try {
        if (message.type === 'exact-start') { exactStart(message); sendResponse({ok: true}); }
        else if (message.type === 'exact-stop') { exactStop(); sendResponse({ok: true}); }
        else if (message.type === 'exact-mode-update') {
          const allowAudio = (message.audioProcessingEnabled !== false) && (config?.audioProcessingEnabled !== false || message.audioProcessingEnabled === true);
          if (config) {
            config = normalizeSettings({
              ...config,
              exactPrepEnabled: Boolean(message.precisionMode),
              audioProcessingEnabled: allowAudio,
              ...(message.sourceSelectionMode ? {sourceSelectionMode: message.sourceSelectionMode} : {}),
              ...(message.sourceAdvanced ? {sourceAdvanced: message.sourceAdvanced} : {})
            });
          }
          await exactApplyAudioProcessing(allowAudio);
          if (exactSession) {
            exactSession.precisionMode = Boolean(message.precisionMode);
            exactSession.sourceSelectionMode = message.sourceSelectionMode || exactSession.sourceSelectionMode;
            exactSession.updatedAt = Date.now();
            if (exactSession.precisionMode && !exactSession.timingLocked && !exactSession.complete) {
              exactPill(exactSession, exactSession.phase || 'preparing');
            }
          }
          sendResponse({ok: true, hasSession: Boolean(exactSession)});
        }
        else if (message.type === 'exact-audio-processing') {
          await exactApplyAudioProcessing(message.enabled !== false, message.config || null);
          sendResponse({ok: true, enabled: audioShutdownCtrl.audioEnabled});
        }
        else if (message.type === 'exact-export-srt') sendResponse(exactExportSrt());
        else if (message.type === 'exact-status') sendResponse(exactStatus());
        else if (message.type === 'exact-late-candidate') {
          let needsRestart = false;
          if (exactSession && message.tabId === exactSession.tabId && Array.isArray(message.candidates)) {
            if (exactSession.injectLateCandidates) {
              exactSession.injectLateCandidates(message.candidates);
            } else {
              const FALLBACK_SOURCES = new Set(['native-ytdlp', 'mse-capture', 'pcm-rolling']);
              const activeSource = exactSession.source || '';
              const canUpgrade = !exactSession.won
                || FALLBACK_SOURCES.has(activeSource)
                || exactSession.phase === 'failed';
              const hasNewDeterministic = message.candidates.some((c) =>
                c?.url && c?.kind
                && ['subtitle', 'hls', 'dash', 'audio', 'direct', 'flv'].includes(c.kind)
                && !exactSession.knownCandidateKeys?.has(`${c.kind}:${c.url}`))
                || (Array.isArray(message.manifests) && message.manifests.some((m) =>
                  m?.url && m?.kind
                  && !exactSession.knownCandidateKeys?.has(`${m.kind}:${m.url}`)));
              if (canUpgrade && hasNewDeterministic) {
                needsRestart = true;
              }
            }
          }
          sendResponse({ok: true, needsRestart});
        }
        else if (message.type === 'exact-native-event') {
          exactNativeDispatch(message.reqId, message.event);
          sendResponse({ok: true});
        }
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
        else if (message.type === 'exact-pcm-anchor') {
          const nowWall = performance.now();
          const mediaTime = Number(message.mainTime ?? message.mediaTime) || 0;
          const duration = Number(message.duration) || 0;
          const paused = Boolean(message.paused);
          const rate = Number(message.rate) || 1;
          trackLiveWatchedInterval(mediaTime, nowWall);
          livePlayhead = {time: mediaTime, duration, paused, rate, wallAt: nowWall};
          if (exactSession) {
            exactSession.playhead = {time: mediaTime, duration, paused, rate, wallAt: nowWall};
          }
          if (livePartialSession && duration > 0 && !livePartialSession.duration) {
            livePartialSession.duration = duration;
          }
          lastPcmAnchor = {
            capture: captureTimeline, media: mediaTime,
            paused, rate, wallAt: nowWall
          };
          exactSession?.pcmRecorder?.setAnchor({
            captureTime: captureTimeline, mediaTime,
            paused, rate, ended: Boolean(message.ended)
          });
          sendResponse({ok: true});
        }
        else sendResponse({ok: false, error: 'exact_unknown'});
      } catch (error) {
        sendResponse({ok: false, error: error.message || 'exact_failed'});
      }
      return;
    }
    if (message.type === 'start') {
      await begin(message.streamId, message.config, message.apiKey, message.groqApiKey, {
        tabId: message.tabId,
        url: message.url,
        title: message.title,
        duration: message.duration
      });
    }
    else if (message.type === 'stop') await end();
    else if (message.type === 'source-seek') handleSourceSeek(message);
    else if (message.type === 'source-media-state') handleSourceMediaState(message);
    else if (message.type === 'audio') {
      const prevVoice = `${config?.syncVoiceName || ''}:${config?.syncVoiceModel || ''}`;
      const prevSource = normalizeSourceLanguage(config?.sourceLanguage);
      const prevTarget = config?.targetLanguage || 'en';
      config = normalizeSettings({...config, ...message.config});
      const nextSource = normalizeSourceLanguage(config.sourceLanguage);
      const nextTarget = config.targetLanguage || 'en';
      const nextVoice = `${config.syncVoiceName}:${config.syncVoiceModel}`;
      if (lowLatencySpeaker) {
        lowLatencySpeaker.setVoice(config.syncVoiceName, config.syncVoiceModel);
      }
      if (prevVoice !== nextVoice) {
        clearDubPlayback();
      }
      applyVolumes();
      if (message.reconnectLive || prevSource !== nextSource || prevTarget !== nextTarget) {
        sourceTracker = {partial: '', started: 0};
        translatedTracker = {partial: '', started: 0};
        clearDubPlayback();
        initLivePartialSession({
          tabId: activeTabId,
          url: activeUrl,
          title: activeTitle,
          duration: livePartialSession?.duration || 0,
          targetLanguage: nextTarget,
          sourceLanguage: nextSource
        });
        if (livePartialSession) void restoreLivePartialCache(livePartialSession);
        if (socket && socket.readyState === WebSocket.OPEN) {
          liveReady = false;
          try { socket.close(1000, 'config_language_change'); } catch {}
        }
      }
    }
    sendResponse({ok: true});
  })().catch(async (error) => {
    await end(false).catch(() => {});
    await report({active: false, status: 'error', error: error.message});
    sendResponse({ok: false, error: error.message});
  });
  return true;
});
