import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';

const ROOT = fileURLToPath(new URL('.', import.meta.url));
const require = createRequire(import.meta.url);
const LingoExact = require('./exact-engine.js');

import {
  DEFAULT_SETTINGS,
  explainUnsupportedSourceQuery,
  getSourceLanguageCatalog,
  normalizeSettings,
  normalizeSourceLanguage,
  setupMessage,
  toWhisperLanguageCode
} from './core.mjs';
import {createLibraryStore} from './library-store.mjs';
import {parseSubtitleFile, serializeTrackToSRT, serializeTrackToVTT} from './subtitle-import.mjs';
import {
  applyBackupRestore,
  createZipArchive,
  exportLibraryToZipBytes,
  inspectZipBackup,
  readZipArchive
} from './zip-codec.mjs';
import {
  DEFAULT_DRIVE_STATE,
  DRIVE_SCOPE_VISIBLE,
  resolveDriveSetupStatus
} from './drive-backup.mjs';

test('manual source language catalog, Whisper mapping, setupMessage, and distinct cache keys', () => {
  assert.equal(DEFAULT_SETTINGS.sourceLanguage, 'auto');
  assert.equal(normalizeSourceLanguage('JA'), 'ja');
  assert.equal(normalizeSourceLanguage('zh-cn'), 'zh-Hans');
  assert.equal(normalizeSourceLanguage('automatic'), 'auto');
  assert.equal(normalizeSourceLanguage('nonexistent-xx'), 'auto');
  assert.equal(normalizeSettings({sourceLanguage: 'es'}).sourceLanguage, 'es');

  assert.equal(toWhisperLanguageCode('auto'), '');
  assert.equal(toWhisperLanguageCode('zh-Hans'), 'zh');
  assert.equal(toWhisperLanguageCode('pt-BR'), 'pt');
  assert.equal(toWhisperLanguageCode('fil'), 'tl');
  assert.equal(toWhisperLanguageCode('ak'), ''); // unsupported by Whisper
  assert.equal(toWhisperLanguageCode('rw'), '');

  const cat = getSourceLanguageCatalog();
  assert.equal(cat[0].code, 'auto');
  const jp = cat.find((x) => x.code === 'ja');
  assert.ok(jp && jp.englishName === 'Japanese' && jp.nativeName.includes('日本語'));
  assert.ok(jp.aliases.includes('nihongo'));
  const zulu = cat.find((x) => x.code === 'zu');
  assert.equal(zulu.whisperSupported, false);
  assert.match(zulu.unsupportedReason, /Whisper/i);
  assert.match(explainUnsupportedSourceQuery('Latin'), /not supported/i);

  const autoSetup = setupMessage('en', undefined, 'auto');
  assert.equal(autoSetup.setup.systemInstruction, undefined);
  const jaSetup = setupMessage('en', undefined, 'ja');
  assert.match(jaSetup.setup.systemInstruction.parts[0].text, /Japanese \(ja\)/);

  const fp = LingoExact.fingerprint({url: 'https://example.com/v/1', title: 'Test', duration: 120});
  const kAuto = LingoExact.cacheKey(fp, {sourceLanguage: 'auto', targetLanguage: 'en', model: 'exact'});
  const kJa = LingoExact.cacheKey(fp, {sourceLanguage: 'ja', targetLanguage: 'en', model: 'exact'});
  const kEs = LingoExact.cacheKey(fp, {sourceLanguage: 'es', targetLanguage: 'en', model: 'exact'});
  assert.notEqual(kAuto, kJa);
  assert.notEqual(kJa, kEs);
});

test('subtitle-import parses SRT/VTT/ASS/SSA, strips XSS & ASS tags with warning, and rejects unsafe inputs', async () => {
  const srtBom = '\uFEFF1\r\n00:00:01,250 --> 00:00:03,500\r\nHello <script>alert(1)</script><b>world</b>\r\n\r\n2\r\n00:00:03,000 --> 00:00:05,000\r\nOverlap line\r\n';
  const srtParsed = await parseSubtitleFile(srtBom, {filename: 'sample.srt', role: 'translated'});
  assert.equal(srtParsed.format, 'srt');
  assert.equal(srtParsed.cueCount, 2);
  assert.equal(srtParsed.overlapCount, 1);
  assert.equal(srtParsed.cues[0].translated, 'Hello world');
  assert.equal(srtParsed.cues[0].source, '');

  const vttText = 'WEBVTT\n\nNOTE ignore comment\n\n00:01.000 --> 00:02.500 align:start\n<v Speaker><00:01.200>First VTT line</v>\n';
  const vttParsed = await parseSubtitleFile(vttText, {filename: 'sample.vtt', role: 'original'});
  assert.equal(vttParsed.format, 'vtt');
  assert.equal(vttParsed.cues[0].source, 'First VTT line');
  assert.equal(vttParsed.cues[0].translated, '');

  const assText = `[Script Info]\nTitle: Demo\n\n[V4+ Styles]\nFormat: Name\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:02.10,0:00:04.50,Default,,0,0,0,,{\\pos(100,200)\\i1}Line one\\NLine two\nDialogue: 0,0:00:05.00,0:00:06.00,Default,,0,0,0,,{\\p1}m 0 0 l 10 10\n`;
  const assParsed = await parseSubtitleFile(assText, {filename: 'demo.ass'});
  assert.equal(assParsed.format, 'ass');
  assert.equal(assParsed.cueCount, 1);
  assert.equal(assParsed.cues[0].translated, 'Line one\nLine two');
  assert.ok(assParsed.warnings.some((w) => /styling/i.test(w)));
  assert.ok(assParsed.warnings.some((w) => /drawing/i.test(w)));

  // Reject binary / NUL bytes & size bounds
  await assert.rejects(
    () => parseSubtitleFile(new Uint8Array([0x50, 0x4b, 0x00, 0x04]), {filename: 'bad.srt'}),
    /subtitle_binary_rejected/
  );
  await assert.rejects(
    () => parseSubtitleFile('1\n00:00:01,000 --> 00:00:02,000\nabc\n', {maxBytes: 10}),
    /subtitle_too_large/
  );

  // Serializer roundtrip
  const outSrt = serializeTrackToSRT(srtParsed.cues, {role: 'translated'});
  assert.match(outSrt, /00:00:01,250 --> 00:00:03,500\nHello world/);
  const outVtt = serializeTrackToVTT(srtParsed.cues, {role: 'translated'});
  assert.match(outVtt, /^WEBVTT\n/);
});

test('ExactCache protects imported/pinned tracks against TTL & LRU eviction', async () => {
  let fakeNow = 1000;
  const cache = new LingoExact.ExactCache({now: () => fakeNow, maxFiles: 5});
  const store = createLibraryStore({engine: LingoExact, cache});

  const imp = await store.saveImportedTrack({
    title: 'My Precious Subtitles',
    url: 'https://example.com/movie/1',
    cues: [{id: '1', start: 1, end: 3, source: '', translated: 'Hi'}],
    role: 'translated'
  });

  // Advance clock 200 days (> 90 day TTL) and flood with non-pinned AI/cached tracks
  fakeNow += 200 * 24 * 60 * 60 * 1000;
  for (let i = 0; i < 10; i += 1) {
    fakeNow += 1000;
    const fp = LingoExact.fingerprint({url: `https://example.com/v/${i}`, title: `Video ${i}`, duration: 60});
    await cache.put(LingoExact.cacheKey(fp, {sourceLanguage: 'auto', targetLanguage: 'en'}), {
      fingerprint: fp,
      cues: [{id: `c${i}`, start: 0, end: 2, source: 'a', translated: 'b'}],
      complete: true
    });
  }

  const stillThere = await cache.get(imp.key);
  assert.ok(stillThere, 'Imported pinned track must never be evicted or expire');
  const st = await store.stats();
  assert.equal(st.importedFiles, 1);
  assert.ok(st.files <= 5);
});

test('zip-codec security guards, privacy mode, conflict modes, transactional rollback, and 1,000-track stress roundtrip', async () => {
  // 1. Path traversal & CRC check
  const evilZip = await createZipArchive([{path: '../escape.srt', text: 'bad'}]);
  await assert.rejects(() => readZipArchive(evilZip), /zip_unsafe_path/);

  const goodZip = await createZipArchive([{path: 'tracks/a.srt', text: '1\n00:00:01,000 --> 00:00:02,000\nHi\n'}]);
  goodZip[50] ^= 0xff; // corrupt payload byte inside archive so CRC32 fails
  await assert.rejects(() => readZipArchive(goodZip), /zip_crc_mismatch/);

  // 2. Transactional rollback on error during replace
  const cacheA = new LingoExact.ExactCache({maxFiles: 1200, maxBytes: 256 * 1024 * 1024});
  const storeA = createLibraryStore({engine: LingoExact, cache: cacheA});
  const orig = await storeA.saveImportedTrack({
    title: 'Original Copy',
    url: 'https://example.com/watch/1',
    cues: [{id: '1', start: 0, end: 2, source: '', translated: 'Original line'}]
  });

  const backupOne = await exportLibraryToZipBytes(storeA, {omitVideoUrls: true});
  assert.equal(backupOne.manifest.omitVideoUrls, true);
  assert.equal(backupOne.manifest.tracks[0].url, undefined);

  // Tamper content inside SRT so SHA-256 checksum verification catches it
  const entriesMap = await readZipArchive(backupOne.zipBytes);
  const srtPath = backupOne.manifest.tracks[0].srtPath;
  entriesMap.set(srtPath, new TextEncoder().encode('1\n00:00:01,000 --> 00:00:02,000\nTampered!\n'));
  const tamperedZip = await createZipArchive([...entriesMap.entries()].map(([path, bytes]) => ({path, bytes})));
  await assert.rejects(() => inspectZipBackup(storeA, tamperedZip), /backup_checksum_mismatch/);

  // Modify cue in storeB and abort midway during restore into storeA to prove rollback
  const cacheB = new LingoExact.ExactCache({maxFiles: 1200, maxBytes: 256 * 1024 * 1024});
  const storeB = createLibraryStore({engine: LingoExact, cache: cacheB});
  await storeB.saveImportedTrack({
    replaceKey: orig.key,
    title: 'Updated Copy',
    url: 'https://example.com/watch/1',
    cues: [{id: '1', start: 0, end: 2, source: '', translated: 'Updated line'}],
    contentHash: orig.meta.contentHash // trigger duplicate conflict match by hash
  });
  await storeB.saveImportedTrack({
    title: 'Second Track',
    cues: [{id: '2', start: 1, end: 3, source: '', translated: 'Second'}]
  });
  const backupTwo = await exportLibraryToZipBytes(storeB);
  const inspectedTwo = await inspectZipBackup(storeA, backupTwo.zipBytes);
  const realSave = storeA.saveImportedTrack.bind(storeA);
  let callNum = 0;
  storeA.saveImportedTrack = async (args) => {
    callNum += 1;
    if (callNum === 2) throw new Error('simulated_disk_full');
    return realSave(args);
  };
  await assert.rejects(
    () => applyBackupRestore(storeA, inspectedTwo, {conflictMode: 'replace'}),
    /simulated_disk_full/
  );
  storeA.saveImportedTrack = realSave;
  // Also abort cleanly
  const ac2 = new AbortController();
  ac2.abort();
  await assert.rejects(() => applyBackupRestore(storeA, inspectedTwo, {conflictMode: 'replace', signal: ac2.signal}), /backup_aborted/);
  const checkOrig = await storeA.getTrack(orig.key);
  assert.equal(checkOrig.cues.cues[0].translated, 'Original line');
  assert.equal((await storeA.listTracks()).totalCount, 1);

  // 3. Full 1,000-track stress export & restore roundtrip
  const cache1k = new LingoExact.ExactCache({maxFiles: 1000, maxBytes: 256 * 1024 * 1024});
  const store1k = createLibraryStore({engine: LingoExact, cache: cache1k});
  for (let i = 0; i < 1000; i += 1) {
    await store1k.saveImportedTrack({
      title: `Episode ${String(i + 1).padStart(4, '0')}`,
      url: `https://video.example/ep/${i + 1}`,
      sourceLanguage: 'ja',
      targetLanguage: 'en',
      cues: [{id: `c${i}`, start: 1.5, end: 3.5, source: '', translated: `Line ${i + 1}`}]
    });
  }
  const st1k = await store1k.stats();
  assert.equal(st1k.files, 1000);
  assert.equal(st1k.atCapacity, true);

  const exported1k = await exportLibraryToZipBytes(store1k);
  assert.equal(exported1k.trackCount, 1000);

  const cacheDest = new LingoExact.ExactCache({maxFiles: 1000, maxBytes: 256 * 1024 * 1024});
  const storeDest = createLibraryStore({engine: LingoExact, cache: cacheDest});
  const inspected1k = await inspectZipBackup(storeDest, exported1k.zipBytes);
  assert.equal(inspected1k.totalCount, 1000);
  const res1k = await applyBackupRestore(storeDest, inspected1k, {conflictMode: 'keep-both'});
  assert.equal(res1k.restored, 1000);
  assert.equal((await storeDest.stats()).files, 1000);
});

test('Google Drive backup setup stays honest when unconfigured and Caption Look + nav invariants hold', () => {
  const driveSrc = readFileSync(`${ROOT}drive-backup.mjs`, 'utf8');
  const manifest = JSON.parse(readFileSync(`${ROOT}manifest.json`, 'utf8'));
  const popupHtml = readFileSync(`${ROOT}popup.html`, 'utf8');
  const popupCss = readFileSync(`${ROOT}popup.css`, 'utf8');

  assert.equal(DEFAULT_DRIVE_STATE.autoBackup, false);
  assert.equal(DRIVE_SCOPE_VISIBLE, 'https://www.googleapis.com/auth/drive.file');
  assert.equal(manifest.oauth2, undefined);
  assert.doesNotMatch(driveSrc, /client_secret/i);

  const setup = resolveDriveSetupStatus(DEFAULT_DRIVE_STATE);
  assert.equal(setup.configured, false);

  // Navigation deduplication checks
  assert.equal(/id=["']headerSettingsBtn["']/.test(popupHtml), false);
  assert.equal(/id=["']shortcutSessionBtn["']/.test(popupHtml), false);
  assert.match(popupHtml, /id=["']shortcutLibraryBtn["']/);
  assert.match(popupHtml, /id=["']viewLibrary["']/);
  assert.match(popupHtml, /Caption Library/);
  assert.match(popupHtml, /Import, saved files &amp; backup/);

  // Caption Look preservation checks: grid stays 3-col, no horizontal overflow scroll
  assert.match(popupCss, /\.look-cards\s*\{[^}]*grid-template-columns:\s*repeat\(3,\s*minmax\(0,\s*1fr\)\)/);
  assert.doesNotMatch(popupCss, /\.look-cards\s*\{[^}]*overflow-x:\s*auto/);
});
