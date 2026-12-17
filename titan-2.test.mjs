import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';

const read = (rel) => readFileSync(new URL(`./${rel}`, import.meta.url), 'utf8');

test('titan-sources: Unicode BOM decoding, 6 new subtitle parsers, and L5 timing verification', async () => {
  const {
    SOURCE_PROVIDER_REGISTRY,
    decodeUnicodeSubtitleBytes,
    parseSbvCues,
    parseLrcCues,
    parseSamiCues,
    parseMicroDvdCues,
    parseMpl2Cues,
    parseTimedJsonCues,
    verifySubtitleCandidate
  } = await import('./titan-sources.mjs');

  assert.ok(Array.isArray(SOURCE_PROVIDER_REGISTRY) && SOURCE_PROVIDER_REGISTRY.length >= 12);

  // UTF-16LE BOM decoding
  const sample = '1\n00:00:01,000 --> 00:00:03,000\nHello\n';
  const leBytes = new Uint8Array(2 + sample.length * 2);
  leBytes[0] = 0xff;
  leBytes[1] = 0xfe;
  for (let i = 0; i < sample.length; i += 1) {
    const code = sample.charCodeAt(i);
    leBytes[2 + i * 2] = code & 0xff;
    leBytes[3 + i * 2] = (code >> 8) & 0xff;
  }
  assert.equal(decodeUnicodeSubtitleBytes(leBytes), sample);

  // UTF-16BE BOM decoding
  const beBytes = new Uint8Array(2 + sample.length * 2);
  beBytes[0] = 0xfe;
  beBytes[1] = 0xff;
  for (let i = 0; i < sample.length; i += 1) {
    const code = sample.charCodeAt(i);
    beBytes[2 + i * 2] = (code >> 8) & 0xff;
    beBytes[3 + i * 2] = code & 0xff;
  }
  assert.equal(decodeUnicodeSubtitleBytes(beBytes), sample);

  // SBV
  const sbv = parseSbvCues('0:00:01.000,0:00:03.500\nFirst line\n\n0:00:04.000,0:00:06.250\nSecond line');
  assert.equal(sbv.length, 2);
  assert.equal(sbv[0].start, 1);
  assert.equal(sbv[1].end, 6.25);

  // LRC
  const lrc = parseLrcCues('[00:02.50]First lyric\n[00:06.00]Second lyric');
  assert.equal(lrc.length, 2);
  assert.equal(lrc[0].start, 2.5);
  assert.equal(lrc[0].end, 6);

  // SAMI
  const sami = parseSamiCues('<SAMI><BODY><SYNC Start=1500><P>Line one</P><SYNC Start=4000><P>Line two</P></BODY></SAMI>');
  assert.equal(sami.length, 2);
  assert.equal(sami[0].start, 1.5);
  assert.equal(sami[0].source, 'Line one');

  // MicroDVD
  const mdvd = parseMicroDvdCues('{25}{75}Frame cue one\n{100}{150}Frame cue two', {fps: 25});
  assert.equal(mdvd.length, 2);
  assert.equal(mdvd[0].start, 1);
  assert.equal(mdvd[0].end, 3);

  // MPL2
  const mpl2 = parseMpl2Cues('[10][35]First\n[40][70]Second');
  assert.equal(mpl2.length, 2);
  assert.equal(mpl2[0].start, 1);
  assert.equal(mpl2[0].end, 3.5);

  // Timed JSON (YouTube JSON3 style)
  const json3 = parseTimedJsonCues(JSON.stringify({
    events: [
      {tStartMs: 1200, dDurationMs: 2500, segs: [{utf8: 'Hello '}, {utf8: 'world'}]},
      {tStartMs: 4000, dDurationMs: 2000, segs: [{utf8: 'Next line'}]}
    ]
  }));
  assert.equal(json3.length, 2);
  assert.equal(json3[0].start, 1.2);
  assert.equal(json3[0].source, 'Hello world');

  // External subtitle identity guard & canonical timing lock
  const denseCues = Array.from({length: 12}, (_, i) => ({
    start: i * 10 + 1,
    end: i * 10 + 5,
    source: `Line ${i + 1}`
  }));
  const rejectedExt = verifySubtitleCandidate(denseCues, {
    videoDurationSec: 125,
    expectedLanguage: 'en',
    detectedLanguage: 'en',
    hasIdentityMatch: false,
    isExternalRepository: true
  });
  assert.equal(rejectedExt.accepted, false);

  const acceptedExt = verifySubtitleCandidate(denseCues, {
    videoDurationSec: 125,
    expectedLanguage: 'en',
    detectedLanguage: 'en',
    hasIdentityMatch: true,
    isExternalRepository: true
  });
  assert.equal(acceptedExt.accepted, true);
  assert.equal(acceptedExt.verifiedTimingLock, true);
});

test('titan-orchestrator: rolling slots, single-flight, handover, and Master Audio OFF invariance', async () => {
  const {
    GlobalResourceController,
    SingleFlightCoordinator,
    ProviderHealthMonitor,
    scoreAudioCandidate,
    planAdaptiveChunks,
    atomicVerifiedSubtitleHandover,
    AudioProcessingShutdownController
  } = await import('./titan-orchestrator.mjs');

  const grc = new GlobalResourceController();
  assert.equal(grc.ceilingFor('subtitleDiscovery'), 8);
  assert.equal(grc.ceilingFor('audioDiscovery'), 6);
  assert.equal(grc.ceilingFor('combinedRemote'), 14);

  const sfc = new SingleFlightCoordinator();
  let calls = 0;
  const work = async () => { calls += 1; return 42; };
  const [a, b] = await Promise.all([sfc.run('k1', work), sfc.run('k1', work)]);
  assert.equal(a, 42);
  assert.equal(b, 42);
  assert.equal(calls, 1);

  const health = new ProviderHealthMonitor();
  health.recordFailure('test-provider', 'quota', {httpStatus: 429});
  health.recordFailure('test-provider', 'quota', {httpStatus: 429});
  health.recordFailure('test-provider', 'quota', {httpStatus: 429});
  assert.equal(health.isCircuitOpen('test-provider'), true);
  health.recordSuccess('test-provider');
  assert.equal(health.isCircuitOpen('test-provider'), false);

  const opusScore = scoreAudioCandidate({identityConfidence: 0.9, capabilityClass: 'A', estimatedSpeed: 0.9, audioQuality: 0.95}, 'smart-auto');
  const mp3Score = scoreAudioCandidate({identityConfidence: 0.6, capabilityClass: 'C', estimatedSpeed: 0.5, audioQuality: 0.70}, 'smart-auto');
  assert.ok(opusScore > mp3Score);

  const chunks = planAdaptiveChunks({startSec: 0, endSec: 1200, precisionMode: true});
  assert.ok(chunks.length >= 3);
  assert.equal(chunks[0].coreStartSec, 0);

  const handover = atomicVerifiedSubtitleHandover({
    existingCues: [{id: 'asr-1', start: 2, end: 4, source: 'hello', provenance: 'generated'}],
    verifiedCues: [{id: 'sub-1', start: 4.5, end: 8.5, source: 'Hello verified'}],
    playheadSec: 3,
    provenanceType: 'native',
    timingLocked: true
  });
  assert.equal(handover.verifiedCount, 1);
  assert.equal(handover.cues.find((c) => c.id === 'sub-1').timingLocked, true);

  const shutdown = new AudioProcessingShutdownController();
  const handle = shutdown.startSession({audioEnabled: true});
  assert.equal(shutdown.audioEnabled, true);
  let aborted = false;
  handle.audioSignal.addEventListener('abort', () => { aborted = true; }, {once: true});
  shutdown.setAudioProcessingEnabled(false);
  assert.equal(shutdown.audioEnabled, false);
  assert.equal(aborted, true);
  // Session epoch remains active when only audio processing is disabled
  assert.equal(handle.sessionSignal.aborted, false);
  // Precision Mode never overrides Master Audio Processing OFF
  assert.equal(shutdown.isAudioEpochCurrent(handle.audioEpoch), false);
});

test('titan-calibration: -3s..+3s (50ms), Auto default, Locked canonical bypass, single-application sign convention', async () => {
  const {
    MANUAL_OFFSET_MIN_MS,
    MANUAL_OFFSET_MAX_MS,
    MANUAL_OFFSET_STEP_MS,
    TimestampCorrectionLedger,
    AdDiscontinuityEpochTracker
  } = await import('./titan-calibration.mjs');

  assert.equal(MANUAL_OFFSET_MIN_MS, -3000);
  assert.equal(MANUAL_OFFSET_MAX_MS, 3000);
  assert.equal(MANUAL_OFFSET_STEP_MS, 50);

  const ledger = new TimestampCorrectionLedger();
  // Positive delayMs delays display => negative render shift added to lookup time
  const delayedShift = ledger.effectiveRenderShiftSec({delayMode: 'manual', manualDelayMs: 1500, intervalLocked: false});
  assert.equal(delayedShift, -1.5);
  // Negative delayMs advances display => positive render shift added to lookup time
  const earlyShift = ledger.effectiveRenderShiftSec({delayMode: 'manual', manualDelayMs: -1500, intervalLocked: false});
  assert.equal(earlyShift, 1.5);
  // Verified timingLocked overrides manual/auto shifts to exact 0
  const lockedShift = ledger.effectiveRenderShiftSec({delayMode: 'manual', manualDelayMs: 1500, intervalLocked: true});
  assert.equal(lockedShift, 0);

  const ads = new AdDiscontinuityEpochTracker();
  const baseEpoch = ads.epoch;
  ads.observeMedia({src: 'https://cdn.example/main.mp4', duration: 600, adPlaying: true});
  assert.equal(ads.isAdBreak, true);
  ads.observeMedia({src: 'https://cdn.example/main.mp4', duration: 600, adPlaying: false});
  assert.equal(ads.isAdBreak, false);
  assert.ok(ads.epoch > baseEpoch);
});

test('branding, scoped Crimson CTA, Liquid Capsule, Reverse Unfold, Normal/Offline Mode & Master Audio OFF wiring', async () => {
  const core = await import('./core.mjs');
  const normOff = core.normalizeSettings({exactPrepEnabled: true, audioProcessingEnabled: false});
  assert.equal(normOff.audioProcessingEnabled, false);
  assert.equal(core.usesGroqAudio(normOff), false);
  assert.equal(core.normalizeSettings({captionStyle: {delayMs: -750}}).captionStyle.delayMode, 'auto');

  const manifest = JSON.parse(read('manifest.json'));
  assert.equal(manifest.short_name, 'CaptionFlow');
  const enMessages = JSON.parse(read('_locales/en/messages.json'));
  assert.match(enMessages.appName.message, /CaptionFlow — Every Word in Sync\./);

  const popupHtml = read('popup.html');
  assert.match(popupHtml, /id="bottomDock"[^>]*data-liquid-capsule="1"/);
  assert.match(popupHtml, /id="sesSubtabs"[^>]*data-liquid-capsule="1"/);
  assert.match(popupHtml, /id="libMainTabs"[^>]*data-liquid-capsule="1"/);
  assert.equal(/id="viewStudio"[\s\S]*class="studio-tabs[^"]*"[^>]*data-liquid-capsule/.test(popupHtml), false);
  assert.match(popupHtml, /id="sesSelectModeBtn"/);
  assert.match(popupHtml, /id="sesBulkBar"/);
  assert.match(popupHtml, /id="setSourceMode"/);
  assert.match(popupHtml, /id="setMasterAudioSwitch"/);

  const obsidianCss = read('obsidian.css');
  assert.match(obsidianCss, /--silk-liquid-capsule-ms:\s*560ms/);
  assert.match(obsidianCss, /--silk-unfold-close-ms:\s*340ms/);
  const popupCss = read('popup.css');
  assert.match(popupCss, /#primaryActionBtn:not\(\.is-stop\)/);

  const bg = read('background.js');
  assert.match(bg, /offline-cache-lookup/);
  assert.match(bg, /set-audio-processing/);
  assert.match(bg, /exact-mode-update/);
  assert.match(bg, /offlinePlayback/);

  const offscreen = read('offscreen.js');
  assert.match(offscreen, /offline-cache-lookup/);
  assert.match(offscreen, /exact-audio-processing/);
  assert.match(offscreen, /exact-mode-update/);
  assert.match(offscreen, /atomicVerifiedSubtitleHandover/);
  assert.match(offscreen, /AudioProcessingShutdownController/);

  const contentJs = read('content.js');
  assert.match(contentJs, /requestVideoFrameCallback/);
  assert.match(contentJs, /cancelVideoFrameCallback/);
  assert.match(contentJs, /detectAdPlayback/);

  const exactEngine = createRequire(import.meta.url)('./exact-engine.js');
  assert.equal(exactEngine.RENDER_LEAD_SECONDS, 0);
  const autoPill = exactEngine.pillState({phase: 'exact', lead: 90, complete: true, delayMode: 'auto', delayMs: 0});
  assert.match(autoPill.text, /Precision/);
});
