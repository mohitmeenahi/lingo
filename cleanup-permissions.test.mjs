// Acceptance & regression tests for R2 (Upfront All-in-One Permissions),
// R5 (Complete Legacy Removal), and core.mjs / update-notice.mjs contracts.
// Run: node --test cleanup-permissions.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync, readdirSync, readFileSync, statSync} from 'node:fs';
import {join, extname} from 'node:path';
import {fileURLToPath} from 'node:url';

const ROOT = fileURLToPath(new URL('.', import.meta.url));

function walkFiles(dir, exts, out = []) {
  for (const name of readdirSync(dir)) {
    if (name === '.git' || name === 'node_modules') continue;
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      walkFiles(full, exts, out);
    } else if (exts.includes(extname(name))) {
      out.push(full);
    }
  }
  return out;
}

test('deleted obsolete player/capture files do not exist', () => {
  const obsolete = [
    ['player', 'html'].join('.'),
    ['player', 'js'].join('.'),
    ['player', 'css'].join('.'),
    ['capture-store', 'mjs'].join('.'),
    ['capture-store-worker', 'js'].join('.'),
    ['recording-export', 'mjs'].join('.')
  ];
  for (const rel of obsolete) {
    assert.equal(existsSync(join(ROOT, rel)), false, `obsolete file still exists: ${rel}`);
  }
});

test('repo-wide scan finds zero legacy playback-mode or clone residue in code/HTML/CSS/JSON', () => {
  const forbiddenTerms = [
    'synchro' + 'nized',
    'sameTab' + 'Sync',
    'same-tab-' + 'sync',
    'same-tab-' + 'anchor',
    'same-tab-' + 'cue',
    'same-tab-' + 'failed',
    'clone-' + 'fallback',
    'cloneFallback' + 'Eligible',
    'clone' + 'Present',
    'videoRecording' + 'Ready',
    'sync' + 'Artifacts',
    'avorythm-' + 'sync',
    'avorythm-same-' + 'tab',
    'avorythm-' + 'overlay',
    'avorythm-' + 'toast',
    'avorythm-plus-' + 'subtitle-host',
    'AvorythmPlus' + 'CaptionTrack',
    'player' + '\\.html',
    'perfection' + 'Button',
    'mode' + 'Segmented'
  ];
  const pattern = new RegExp(forbiddenTerms.join('|'), 'i');
  const files = walkFiles(ROOT, ['.html', '.js', '.mjs', '.css', '.json']);
  const hits = [];
  for (const file of files) {
    const content = readFileSync(file, 'utf8');
    const match = pattern.exec(content);
    if (match) {
      hits.push(`${file.replace(ROOT, '')}: ${match[0]}`);
    }
  }
  assert.deepEqual(hits, [], `Unexpected legacy residue found:\n${hits.join('\n')}`);
});

test('workspace contains zero real API keys or private key secrets', () => {
  const secretRe = new RegExp([
    'AIza' + '[0-9A-Za-z_-]{20,}',
    'gsk_' + '[0-9A-Za-z]{20,}',
    'sk-' + '[0-9A-Za-z]{20,}',
    '-----BEGIN (?:RSA |EC |OPENSSH |)PRIVATE KEY-----'
  ].join('|'));
  const files = walkFiles(ROOT, ['.html', '.js', '.mjs', '.css', '.json']);
  const hits = [];
  for (const file of files) {
    const content = readFileSync(file, 'utf8');
    const m = secretRe.exec(content);
    if (m) hits.push(`${file.replace(ROOT, '')}: ${m[0].slice(0, 12)}...`);
  }
  assert.deepEqual(hits, [], `Potential secret found:\n${hits.join('\n')}`);
});

test('manifest.json declares upfront host_permissions and zero runtime host permission prompts', () => {
  const manifest = JSON.parse(readFileSync(join(ROOT, 'manifest.json'), 'utf8'));

  // Upfront permissions
  for (const perm of [
    'activeTab', 'tabCapture', 'offscreen', 'storage',
    'scripting', 'webRequest', 'declarativeNetRequestWithHostAccess', 'downloads'
  ]) {
    assert.ok(manifest.permissions.includes(perm), `missing permission: ${perm}`);
  }

  // Upfront host_permissions
  for (const origin of [
    '<all_urls>',
    'https://api.groq.com/*',
    'https://generativelanguage.googleapis.com/*',
    'https://www.youtube.com/*',
    'https://youtube.com/*',
    'https://*.youtube.com/*',
    'https://*.googlevideo.com/*'
  ]) {
    assert.ok(manifest.host_permissions.includes(origin), `missing host_permission: ${origin}`);
  }

  // optional_host_permissions must be absent or empty
  assert.equal(
    !manifest.optional_host_permissions || manifest.optional_host_permissions.length === 0,
    true,
    'optional_host_permissions must be absent or empty'
  );

  // Zero JS files call chrome.permissions.request for <all_urls> or api.groq.com
  const jsFiles = walkFiles(ROOT, ['.js', '.mjs']).filter((f) => !f.endsWith('.test.mjs'));
  const reqAllOrGroq = /permissions\.request\s*\([^)]*(?:<all_urls>|api\.groq\.com)/s;
  const offenders = [];
  for (const file of jsFiles) {
    const src = readFileSync(file, 'utf8');
    if (reqAllOrGroq.test(src)) offenders.push(file.replace(ROOT, ''));
  }
  assert.deepEqual(offenders, [], `Unexpected runtime permissions.request for host_permissions: ${offenders.join(', ')}`);
});

test('core.mjs normalizeSettings, outputMix, updateOutputMix, usesGroqAudio, groqReadinessError, and clamping', async () => {
  const core = await import('./core.mjs');

  // Defaults (TITAN 2.0 Adaptive Auto Calibration replaces fixed -0.75s)
  assert.equal(core.DEFAULT_SETTINGS.locale, 'en');
  assert.equal(core.DEFAULT_SETTINGS.targetLanguage, 'en');
  assert.equal(core.DEFAULT_SETTINGS.exactPrepEnabled, true);
  assert.equal(core.DEFAULT_SETTINGS.audioProcessingEnabled, true);
  assert.equal(core.DEFAULT_SETTINGS.sourceSelectionMode, 'smart-auto');
  assert.equal(core.DEFAULT_SETTINGS.captionStyle.delayMode, 'auto');
  assert.equal(core.DEFAULT_SETTINGS.captionStyle.delayMs, 0);
  assert.equal(core.DEFAULT_SETTINGS.captionStyle.autoSync, true);
  assert.equal(core.DEFAULT_OUTPUT_MIX.sourceSubtitlesEnabled, false);
  assert.equal(core.DEFAULT_OUTPUT_MIX.translatedSubtitlesEnabled, true);

  // normalizeSettings strips legacy keys, forces locale 'en', clamps manual delayMs [-3000, 3000]
  const legacyKey1 = 'synchro' + 'nizedOutput';
  const legacyKey2 = 'sameTab' + 'Sync';
  const dirty = {
    locale: 'fa',
    targetLanguage: 'es',
    [legacyKey1]: {originalAudioEnabled: false},
    playbackMode: 'low-latency',
    [legacyKey2]: true,
    syncBufferSeconds: 60,
    syncLeadSeconds: 10,
    syncCaptionEngine: 'whisper',
    syncSubtitleOffset: 0.5,
    syncDubOffset: 0.5,
    syncAutoCheck: true,
    audioMode: 'subtitles',
    subtitleShowSource: true,
    captionStyle: {delayMs: -9999}
  };
  const normLow = core.normalizeSettings(dirty);
  assert.equal(normLow.locale, 'en');
  assert.equal(normLow.targetLanguage, 'es');
  assert.equal(normLow.captionStyle.delayMs, -3000);
  for (const k of [
    legacyKey1, 'playbackMode', legacyKey2, 'syncBufferSeconds',
    'syncLeadSeconds', 'syncCaptionEngine', 'syncSubtitleOffset',
    'syncDubOffset', 'syncAutoCheck', 'audioMode', 'subtitleShowSource'
  ]) {
    assert.equal(k in normLow, false, `legacy key not stripped: ${k}`);
  }
  assert.equal(core.normalizeSettings({captionStyle: {delayMs: 9999}}).captionStyle.delayMs, 3000);
  assert.equal(core.normalizeSettings({captionStyle: {delayMs: 'bad'}}).captionStyle.delayMs, 0);
  assert.equal(core.normalizeSettings({captionStyle: {delayMs: -750}}).captionStyle.delayMode, 'auto');
  assert.equal(core.detectSystemLocale(), 'en');

  // 1-arg outputMix & 2-arg updateOutputMix
  assert.deepEqual(core.outputMix(normLow), normLow.onPageOutput);
  const patched = core.updateOutputMix(normLow, {
    sourceSubtitlesEnabled: true,
    originalVolume: 2.5,
    dubVolume: -1
  });
  assert.equal(core.outputMix(patched).sourceSubtitlesEnabled, true);
  assert.equal(core.outputMix(patched).originalVolume, 1.5);
  assert.equal(core.outputMix(patched).dubVolume, 0);

  // usesGroqAudio & groqReadinessError (Audio Processing OFF overrides Precision ON)
  assert.equal(core.usesGroqAudio({exactPrepEnabled: true, audioProcessingEnabled: true}), true);
  assert.equal(core.usesGroqAudio({exactPrepEnabled: true, audioProcessingEnabled: false}), false);
  assert.equal(core.usesGroqAudio({exactPrepEnabled: false}), false);
  assert.equal(core.groqReadinessError({exactPrepEnabled: false}, {}), '');
  assert.equal(core.groqReadinessError({exactPrepEnabled: true}, {groq_api_key_set: false}), 'groq_key_missing');
  assert.equal(
    core.groqReadinessError({exactPrepEnabled: true, groqAudioConsentVersion: 0}, {groq_api_key_set: true}),
    'groq_consent_required'
  );
  assert.equal(
    core.groqReadinessError(
      {exactPrepEnabled: true, groqAudioConsentVersion: 1},
      {groq_api_key_set: true, groq_permission_granted: false}
    ),
    'groq_permission_missing'
  );
  assert.equal(
    core.groqReadinessError(
      {exactPrepEnabled: true, groqAudioConsentVersion: 1},
      {groq_api_key_set: true, groq_permission_granted: true}
    ),
    ''
  );
});

test('update-notice.mjs updateBlocker and lifecycle checks', async () => {
  const {updateBlocker, isNewerVersion, createUpdateNotice} = await import('./update-notice.mjs');
  assert.equal(updateBlocker({active: false}), '');
  assert.equal(updateBlocker({active: true}), 'update_blocked_active');
  assert.equal(isNewerVersion('2.0.1', '2.0.0'), true);
  assert.equal(isNewerVersion('2.0.0', '2.0.0'), false);

  const store = new Map();
  let badgeText = '';
  const notice = createUpdateNotice({
    storage: {
      local: {
        get: async (keys) => Object.fromEntries((Array.isArray(keys) ? keys : [keys]).map((k) => [k, store.get(k)])),
        set: async (obj) => { for (const [k, v] of Object.entries(obj)) store.set(k, v); },
        remove: async (k) => { store.delete(k); }
      }
    },
    runtime: {
      getManifest: () => ({version: '2.0.0'}),
      requestUpdateCheck: async () => ['no_update']
    },
    action: {
      setBadgeText: async ({text}) => { badgeText = text; },
      setBadgeBackgroundColor: async () => {}
    }
  }, () => 1000);

  await notice.onUpdateAvailable({version: '2.1.0'});
  assert.equal(badgeText, '↑');
  assert.equal((await notice.status()).pending?.version, '2.1.0');
  await notice.onInstalled({reason: 'update', previousVersion: '1.9.0'});
  assert.equal(badgeText, 'NEW');
  await notice.dismiss();
  assert.equal(badgeText, '');
});
