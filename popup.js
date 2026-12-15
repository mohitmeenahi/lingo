import {
  CAPTION_PRESETS,
  DEFAULT_SETTINGS,
  GEMINI_TO_ORPHEUS_VOICE,
  GROQ_AUDIO_CONSENT_VERSION,
  GROQ_ORPHEUS_VOICES,
  GROQ_VOICE_MODEL,
  ORPHEUS_TO_GEMINI_VOICE,
  VOICE_CATALOG,
  getCachedVoiceSample,
  groqReadinessError,
  normalizeSettings,
  outputMix,
  pcmBase64ToWavUrl,
  putCachedVoiceSample,
  updateOutputMix,
  usesGroqAudio,
  voiceSampleCacheKey
} from './core.mjs';

const $ = (selector) => document.querySelector(selector);
const CONSENT_VERSION = 1;
let settings = normalizeSettings();
let bootstrap = null;
let timer = null;
let updateInfo = null;
let isActive = false;
let exactUnlockDismissed = '';
let lastErrorMessage = '';
let lastStateSig = '';
let lastSessionSig = '';

/* ---------- Caption style state (settings.captionStyle) ---------- */
const DEFAULT_CS = {
  ...DEFAULT_SETTINGS.captionStyle
};
const CS_FIELDS = ['position', 'textSize', 'autoScale', 'textColor', 'outline', 'bgOpacity',
  'autoSync', 'delayMs', 'sourceSize', 'sourceOpacity', 'sourceOrder', 'textOpacity',
  'outlineColor', 'bgColor', 'fontWeight', 'lineHeight', 'fontFamily', 'align',
  'width', 'bottom', 'bgPadding', 'bgRadius', 'uppercase', 'fade', 'autoEmoji'];
const CS_NUMERIC = ['textSize', 'sourceSize', 'textOpacity', 'bgOpacity', 'bgPadding', 'bgRadius',
  'delayMs', 'bottom', 'width', 'fontWeight', 'lineHeight', 'sourceOpacity'];
const WEIGHT_LABELS = {400: 'Light', 500: 'Normal', 600: 'Semibold', 700: 'Bold', 800: 'Extra bold'};
const formatDelayLabel = (v) => {
  const ms = Number(v) || 0;
  if (ms === 0) return 'Live';
  const sec = (Math.abs(ms) / 1000).toFixed(2).replace(/\.?0+$/, '');
  return ms < 0 ? `-${sec}s` : `+${sec}s`;
};
const CS_LABELS = {
  textSize: (v) => v + 'px', sourceSize: (v) => v + 'px',
  textOpacity: (v) => v + '%', sourceOpacity: (v) => v + '%', bgOpacity: (v) => v + '%',
  bgPadding: (v) => v + 'px', bgRadius: (v) => v + 'px',
  delayMs: formatDelayLabel,
  bottom: (v) => v + 'px', width: (v) => v + 'px',
  fontWeight: (v) => WEIGHT_LABELS[v] || String(v),
  lineHeight: (v) => Number(v).toFixed(2)
};
function cs() {
  if (!settings.captionStyle || typeof settings.captionStyle !== 'object') settings.captionStyle = {};
  for (const [k, v] of Object.entries(DEFAULT_CS)) if (!(k in settings.captionStyle)) settings.captionStyle[k] = v;
  return settings.captionStyle;
}

const LOOK_FIELDS = ['textSize', 'textColor', 'textOpacity', 'outline', 'outlineColor',
  'bgColor', 'bgOpacity', 'bgPadding', 'bgRadius', 'fontWeight', 'lineHeight',
  'fontFamily', 'uppercase'];
function normalizePresets(raw) {
  const list = Array.isArray(raw) ? raw : raw && typeof raw === 'object'
    ? Object.entries(raw).map(([id, p]) => ({id, ...(p || {})})) : [];
  const out = [];
  for (const p of list) {
    if (!p || typeof p !== 'object') continue;
    const style = p.style || p.look || p.settings || p.captionStyle || p;
    const clean = {};
    for (const k of LOOK_FIELDS) if (k in style) clean[k] = style[k];
    if (!Object.keys(clean).length) continue;
    const nm = p.label || p.name || p.full || p.id || 'Style';
    out.push({id: p.id || p.name || String(out.length), label: nm, full: nm, style: clean});
  }
  return out;
}
const PRESETS = normalizePresets(CAPTION_PRESETS);

const copy = {
  en: {
    updateReadyTitle: (v) => `Version ${v} ready`,
    updateReadyBody: 'Update to get the latest improvements.',
    updateNow: 'Update',
    updatedTitle: (v) => `Updated to ${v}`,
    updatedBody: 'See what changed.',
    dismiss: 'Dismiss',
    update_blocked_active: 'Stop translation before updating.',
    update_not_ready: 'Update is still downloading.',
    ready: 'Ready',
    connecting: 'Connecting…',
    connected: 'Active',
    error: 'Error',
    setupMessage: 'Add your Gemini key and allow audio processing in Settings.',
    start: 'Start',
    stop: 'Stop',
    startHint: 'Translate this tab',
    stopHint: 'Stop session',
    privacyGoogle: 'Local keys · Audio goes only to Gemini when active',
    privacyPrecise: 'Local keys · Audio processed only when active',
    api_key_missing: 'Add your Gemini key in Settings.',
    api_key_invalid: 'The Gemini key is invalid.',
    consent_required: 'Confirm audio processing in Settings.',
    gemini_socket_failed: 'Could not connect to Gemini; check your network or proxy.',
    gemini_socket_closed: 'The Gemini connection closed.',
    gemini_socket_timeout: 'Gemini did not respond in time.',
    gemini_token_failed: 'Google could not issue a short-lived token; check the key.',
    gemini_quota_exceeded: 'The Gemini quota is exhausted; try again shortly.',
    groq_key_missing: 'Add a Groq key in Settings for background audio download.',
    groq_consent_required: 'Allow short audio chunks to go to Groq Whisper in Settings.',
    groq_permission_missing: 'Grant Groq site access in Brave extension settings.',
    groq_auth_failed: 'The Groq key is invalid.',
    groq_access_forbidden: 'Cannot reach Groq; check your network or proxy.',
    groq_connection_failed: 'Could not connect to Groq; check your network.',
    groq_quota_exceeded: 'The Groq quota is temporarily exhausted.',
    active_tab_missing: 'No active tab was found.',
    capture_failed: 'Could not capture audio from this tab.',
    downloads_permission_missing: 'Downloads access is required to save outputs.'
  }
};
function t(key) { return copy.en[key] ?? key; }
function send(message) { return chrome.runtime.sendMessage(message); }

function openExtensionsPermissionsPage() {
  if (!chrome.runtime?.id) return;
  void chrome.tabs.create({url: `chrome://extensions/?id=${chrome.runtime.id}`});
}

/* Persist whole settings, throttled 60ms; live-update running session. */
let writeTimer = null;
let lastFlush = 0;
let settingsLoaded = false;
function flushWrites() {
  if (!settingsLoaded) return;
  clearTimeout(writeTimer);
  writeTimer = null;
  lastFlush = Date.now();
  chrome.storage.local.set({settings}).catch(() => {});
  if (isActive) send({type: 'audio', config: settings}).catch(() => {});
}
function scheduleWrite() {
  const now = Date.now();
  if (now - lastFlush >= 60) flushWrites();
  else {
    clearTimeout(writeTimer);
    writeTimer = setTimeout(flushWrites, 60);
  }
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') flushWrites();
  else void refresh();
});

/* Undo toast (composited opacity + transform via .is-visible) */
let undoSnapshot = null;
let undoTimer = null;
function hideToast() {
  $('#toast')?.classList.remove('is-visible');
}
function showUndo(text, fullSettings = null) {
  undoSnapshot = {
    fullSettings: fullSettings ? JSON.parse(JSON.stringify(fullSettings)) : null,
    captionStyle: {...cs()},
    captionPreset: settings.captionPreset,
    hold: settings.subtitleHoldSeconds,
    onSource: outputMix(settings).sourceSubtitlesEnabled
  };
  $('#toastText').textContent = text;
  $('#toast').classList.add('is-visible');
  clearTimeout(undoTimer);
  undoTimer = setTimeout(hideToast, 8000);
}
$('#undoBtn')?.addEventListener('click', () => {
  if (!undoSnapshot) return;
  if (undoSnapshot.fullSettings) {
    settings = normalizeSettings(undoSnapshot.fullSettings);
    undoSnapshot = null;
    hideToast();
    flushWrites();
    renderSettings();
    showCaptionValues();
    return;
  }
  settings.captionStyle = {...undoSnapshot.captionStyle};
  settings.captionPreset = undoSnapshot.captionPreset;
  settings.subtitleHoldSeconds = undoSnapshot.hold;
  settings = updateOutputMix(settings, {sourceSubtitlesEnabled: undoSnapshot.onSource});
  undoSnapshot = null;
  hideToast();
  flushWrites();
  renderSettings();
  showCaptionValues();
});

function languageName(code) {
  try {
    const names = new Intl.DisplayNames(['en'], {type: 'language'});
    return `${names.of(code) || names.of(code.split('-')[0]) || code} · ${code}`;
  } catch { return code; }
}
function fillLanguages() {
  if (!bootstrap) return;
  const selectEl = $('#targetLanguage');
  if (!selectEl) return;
  const langs = Array.isArray(bootstrap.languages) && bootstrap.languages.length ? bootstrap.languages : ['en'];
  if (selectEl.options.length === langs.length) {
    selectEl.value = settings.targetLanguage;
    return;
  }
  selectEl.replaceChildren(...langs.map((code) => {
    const option = document.createElement('option');
    option.value = code;
    option.textContent = languageName(code);
    option.selected = code === settings.targetLanguage;
    return option;
  }));
}

// Start NEVER blocks on Groq key/consent/permissions — only Gemini key & consent gate Start.
function setupError() {
  if (!bootstrap?.api_key_set) return 'api_key_missing';
  if (settings.consentVersion !== CONSENT_VERSION) return 'consent_required';
  return '';
}

/* Voice picker & cached 10-15s WAV sample audition */
const ORPHEUS_LOWER = new Set(GROQ_ORPHEUS_VOICES.map((v) => v.toLowerCase()));
let voiceSampleAudio = null;
let voiceSampleObjectUrl = '';
let auditionRunId = 0;

function showVoiceFeedback(msg, isError = false) {
  const el = $('#voiceCardError');
  if (!el) return;
  el.textContent = msg || '';
  el.hidden = !msg;
  el.classList.toggle('error', Boolean(msg && isError));
}

function releaseActiveVoiceAudio() {
  if (voiceSampleAudio) {
    try { voiceSampleAudio.pause(); voiceSampleAudio.removeAttribute('src'); voiceSampleAudio.load(); } catch {}
    voiceSampleAudio = null;
  }
  if (voiceSampleObjectUrl) {
    try { URL.revokeObjectURL(voiceSampleObjectUrl); } catch {}
    voiceSampleObjectUrl = '';
  }
}

function setPlayBtnPlaying(btn, playing) {
  if (!btn) return;
  btn.classList.toggle('playing', Boolean(playing));
  btn.setAttribute('aria-pressed', String(Boolean(playing)));
  btn.setAttribute('aria-label', playing ? 'Stop voice sample' : 'Listen to selected voice');
  btn.title = playing ? 'Stop voice sample' : 'Listen to selected voice';
  btn.disabled = false;
}

function stopVoiceSample() {
  auditionRunId += 1;
  releaseActiveVoiceAudio();
  document.querySelectorAll('.voice-play-btn').forEach((b) => setPlayBtnPlaying(b, false));
}

function populateVoiceSelect(selectEl, compact = false) {
  if (!selectEl) return;
  const groups = VOICE_CATALOG.map((grp) => {
    const og = document.createElement('optgroup');
    og.label = grp.group;
    for (const v of grp.voices) {
      const opt = document.createElement('option');
      opt.value = v.id;
      opt.textContent = compact ? v.label.split('·')[0].trim() + (grp.engine === 'groq-orpheus-v1' ? ' (Human)' : '') : v.label;
      opt.selected = v.id === settings.syncVoiceName;
      og.appendChild(opt);
    }
    return og;
  });
  selectEl.replaceChildren(...groups);
}

function syncVoicePickers() {
  const inline = $('#inlineVoiceSelect');
  if (inline) inline.value = settings.syncVoiceName;
}

function handleVoiceSelectChange(newVoice, explicitModel = null) {
  const isOrph = ORPHEUS_LOWER.has(String(newVoice || '').toLowerCase());
  const nextModel = explicitModel || (isOrph ? 'groq-orpheus-v1' : (settings.syncVoiceModel === 'groq-orpheus-v1' ? 'gemini-3.8-flash-tts' : settings.syncVoiceModel));
  settings = {
    ...settings,
    syncVoiceName: newVoice,
    syncVoiceModel: nextModel
  };
  flushWrites();
  send({type: 'audio', config: settings}).catch(() => {});
  syncVoicePickers();
  void auditionVoice($('#inlineVoicePlay'), {auto: true});
}

async function auditionVoice(btn, {auto = false} = {}) {
  const isAlreadyPlaying = Boolean(btn?.classList?.contains('playing'));
  if (isAlreadyPlaying && !auto) {
    stopVoiceSample();
    showVoiceFeedback('');
    return;
  }
  const myRun = ++auditionRunId;
  releaseActiveVoiceAudio();
  document.querySelectorAll('.voice-play-btn').forEach((b) => setPlayBtnPlaying(b, false));

  const voiceName = settings.syncVoiceName || 'Sulafat';
  const voiceModel = settings.syncVoiceModel || 'gemini-3.8-flash-tts';
  const cacheKey = voiceSampleCacheKey(voiceModel, voiceName);
  const targets = [btn, $('#inlineVoicePlay')].filter(Boolean);
  targets.forEach((b) => setPlayBtnPlaying(b, true));
  showVoiceFeedback('');

  try {
    let sample = await getCachedVoiceSample(cacheKey);
    let cachedHit = Boolean(sample?.pcmBase64);
    if (!cachedHit) {
      showVoiceFeedback(`Preparing sample for ${voiceName}…`, false);
      const res = await send({type: 'preview-voice', voiceName, voiceModel});
      if (myRun !== auditionRunId) return;
      if (!res?.ok || !res.pcmBase64) throw new Error(res?.error || 'voice_preview_failed');
      sample = {
        key: cacheKey,
        pcmBase64: res.pcmBase64,
        sampleRate: res.sampleRate || 24000,
        savedAt: Date.now()
      };
      void putCachedVoiceSample(sample);
    }
    if (myRun !== auditionRunId) return;

    const wavUrl = pcmBase64ToWavUrl(sample.pcmBase64, sample.sampleRate || 24000);
    if (myRun !== auditionRunId) { try { URL.revokeObjectURL(wavUrl); } catch {} return; }
    voiceSampleObjectUrl = wavUrl;
    const audio = new Audio(wavUrl);
    audio.volume = 1.0;
    voiceSampleAudio = audio;
    showVoiceFeedback(cachedHit ? `Playing ${voiceName} (cached)` : `Playing ${voiceName}`, false);

    await new Promise((resolve, reject) => {
      audio.addEventListener('ended', resolve, {once: true});
      audio.addEventListener('pause', resolve, {once: true});
      audio.addEventListener('error', () => reject(new Error('audio_playback_failed')), {once: true});
      audio.play().catch(reject);
    });
    if (myRun === auditionRunId) showVoiceFeedback('');
  } catch (err) {
    if (myRun !== auditionRunId) return;
    const raw = String(err?.message || err);
    const human = raw === 'groq_key_missing'
      ? 'Add your free Groq key in Settings for Orpheus voices (or pick a Gemini voice).'
      : raw === 'api_key_missing'
        ? 'Add your free Gemini key in Settings to hear voice samples.'
        : raw === 'empty_audio'
          ? 'No audio came back for this sample. Try again.'
          : raw.startsWith('http_') || raw.includes('404') || raw.includes('400')
            ? `Voice service error (${raw}). Check your API key.`
            : (t(raw) || `Voice preview failed: ${raw}`);
    showVoiceFeedback(human, true);
  } finally {
    if (myRun === auditionRunId) {
      releaseActiveVoiceAudio();
      document.querySelectorAll('.voice-play-btn').forEach((b) => setPlayBtnPlaying(b, false));
    }
  }
}

/* Output chips — 4 items, generic Original/Output labels, universal .sk-switch */
const OUTPUT_CHIPS = [
  ['originalAudioEnabled', 'Original audio'],
  ['dubAudioEnabled', 'Dubbed audio'],
  ['sourceSubtitlesEnabled', 'Original captions'],
  ['translatedSubtitlesEnabled', 'Output captions']
];
function renderChips() {
  const mix = outputMix(settings);
  const onCount = OUTPUT_CHIPS.filter(([k]) => mix[k]).length;
  $('#outputCount').textContent = `${onCount} on`;
  $('#outputChips').replaceChildren(...OUTPUT_CHIPS.map(([key, label]) => {
    const row = document.createElement('div');
    row.className = 'output-row';
    const labelBtn = document.createElement('button');
    labelBtn.type = 'button';
    labelBtn.tabIndex = -1;
    labelBtn.className = 'output-chip' + (mix[key] ? ' on' : '');
    labelBtn.textContent = label;
    const toggleMix = () => {
      settings = updateOutputMix(settings, {[key]: !outputMix(settings)[key]});
      scheduleWrite();
      renderChips();
      syncLang();
      updatePreview();
    };
    labelBtn.addEventListener('click', toggleMix);

    const right = document.createElement('div');
    right.className = 'output-row-right';
    if (key === 'dubAudioEnabled') {
      const wrap = document.createElement('span');
      wrap.className = 'voice-mini-wrap';
      const sel = document.createElement('select');
      sel.id = 'inlineVoiceSelect';
      sel.className = 'voice-mini-select';
      sel.setAttribute('aria-label', 'Dubbed voice');
      populateVoiceSelect(sel, true);
      sel.addEventListener('change', () => handleVoiceSelectChange(sel.value));
      const chev = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      chev.setAttribute('class', 'chev');
      chev.setAttribute('viewBox', '0 0 24 24');
      chev.setAttribute('fill', 'none');
      chev.setAttribute('stroke', 'currentColor');
      chev.setAttribute('stroke-width', '2.2');
      chev.setAttribute('aria-hidden', 'true');
      chev.innerHTML = '<path d="m6 9 6 6 6-6"/>';
      wrap.append(sel, chev);

      const playBtn = document.createElement('button');
      playBtn.type = 'button';
      playBtn.id = 'inlineVoicePlay';
      playBtn.className = 'voice-play-btn';
      playBtn.title = 'Listen to selected voice';
      playBtn.setAttribute('aria-label', 'Listen to selected voice');
      playBtn.setAttribute('aria-pressed', 'false');
      playBtn.innerHTML = '<span class="eq-bars" aria-hidden="true"><i></i><i></i><i></i></span>';
      playBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        void auditionVoice(playBtn);
      });
      right.append(wrap, playBtn);
    }
    const sw = document.createElement('button');
    sw.type = 'button';
    sw.className = 'sk-switch' + (mix[key] ? ' on' : '');
    sw.setAttribute('role', 'switch');
    sw.setAttribute('aria-label', label);
    sw.setAttribute('aria-checked', String(Boolean(mix[key])));
    sw.innerHTML = '<span class="sk-switch-thumb" aria-hidden="true"></span>';
    sw.addEventListener('click', toggleMix);
    right.appendChild(sw);

    row.append(labelBtn, right);
    return row;
  }));
  syncVoicePickers();
}

let mainRecordingReady = false;
function syncMainBanners() {
  const setupEl = $('#setupNotice');
  const errEl = $('#errorMessage');
  const unlockEl = $('#exactUnlockNotice');
  const updEl = $('#updateNotice');
  const dlEl = $('#downloadReady');

  const needSetup = Boolean(setupError());
  const hasErr = Boolean(lastErrorMessage);
  const groqErr = !needSetup ? groqReadinessError(settings, bootstrap) : '';
  const unlockReason = groqErr === 'groq_key_missing' ? 'key'
    : (groqErr === 'groq_consent_required' || groqErr === 'groq_permission_missing') ? 'consent' : '';
  const needUnlock = Boolean(unlockReason) && exactUnlockDismissed !== unlockReason;
  const needUpdate = Boolean(updateInfo?.pending || updateInfo?.whatsNew);

  let shown = false;
  const claim = (cond) => {
    if (!cond || shown) return false;
    shown = true;
    return true;
  };

  if (setupEl) setupEl.hidden = !claim(needSetup);
  if (errEl) errEl.hidden = !claim(hasErr);
  if (unlockEl) unlockEl.hidden = !claim(needUnlock);
  if (updEl) updEl.hidden = !claim(needUpdate);
  if (dlEl) dlEl.hidden = !claim(mainRecordingReady);
}

function renderSettings() {
  settings.locale = 'en';
  document.documentElement.lang = 'en';
  document.documentElement.dir = 'ltr';
  fillLanguages();
  $('#actionHint').textContent = t(isActive ? 'stopHint' : 'startHint');
  renderChips();

  const readinessError = setupError();
  $('#setupMessage').textContent = readinessError ? t(readinessError) : t('setupMessage');
  $('#toggleButton').disabled = !isActive && Boolean(readinessError);

  const exactPrepBtn = $('#exactPrepToggle');
  if (exactPrepBtn) {
    const on = Boolean(settings.exactPrepEnabled);
    exactPrepBtn.classList.toggle('on', on);
    exactPrepBtn.setAttribute('aria-checked', String(on));
  }

  // Informational Groq unlock banner — never blocks Start
  const groqErr = !readinessError ? groqReadinessError(settings, bootstrap) : '';
  const unlockReason = groqErr === 'groq_key_missing' ? 'key'
    : (groqErr === 'groq_consent_required' || groqErr === 'groq_permission_missing') ? 'consent' : '';
  const exactNeedsGroq = Boolean(unlockReason) && exactUnlockDismissed !== unlockReason;
  if (exactNeedsGroq) {
    if (groqErr === 'groq_key_missing') {
      $('#exactUnlockTitle').textContent = 'Add Groq key for background audio';
      $('#exactUnlockMessage').textContent = 'Live captions run now; add a free Groq key for third-party audio download.';
      $('#exactUnlockButton').textContent = 'Settings';
    } else if (groqErr === 'groq_permission_missing') {
      $('#exactUnlockTitle').textContent = 'Site access restricted';
      $('#exactUnlockMessage').textContent = 'Restore site access in Brave extension settings to enable background audio.';
      $('#exactUnlockButton').textContent = 'Manage';
    } else {
      $('#exactUnlockTitle').textContent = 'Unlock background audio';
      $('#exactUnlockMessage').textContent = 'Allow short audio chunks to be transcribed by Groq Whisper.';
      $('#exactUnlockButton').textContent = 'Allow';
    }
  }

  $('#privacyText').textContent = t(usesGroqAudio(settings) ? 'privacyPrecise' : 'privacyGoogle');
  renderUpdate();
  syncMainBanners();
  syncLanguageBadges('');
  syncAutoSyncIndicator();
  syncLang();
  syncVoicePickers();
}

function syncLanguageBadges(detectedCode = '') {
  const detected = String(detectedCode || '').trim().toUpperCase();
  const targetUp = settings.targetLanguage.toUpperCase();
  if ($('#sourceModeBadge')) {
    $('#sourceModeBadge').textContent = detected && detected !== 'AUTO' ? `Auto (${detected})` : 'Auto';
  }
  if ($('#targetLangBadge')) $('#targetLangBadge').textContent = targetUp;
  const badgeEl = $('#languageBadge');
  if (badgeEl) {
    badgeEl.textContent = detected && detected !== 'AUTO' ? `Auto (${detected}) → ${targetUp}` : `Auto → ${targetUp}`;
    badgeEl.title = detected ? `Auto-detected: ${detected} → ${targetUp}` : `Automatic detection → ${targetUp}`;
  }
}

function syncTimingLockState() {
  const on = Boolean(cs().autoSync);
  const delayEl = $('#delayMs');
  const delayRow = $('#delayMsRow');
  const resetBtn = $('#resetDelayBtn');
  if (delayEl) delayEl.disabled = on;
  if (delayRow) delayRow.classList.toggle('dim', on);
  if (resetBtn) resetBtn.disabled = on;
  if ($('#delayMsVal')) {
    $('#delayMsVal').textContent = on ? 'AI Lock' : CS_LABELS.delayMs(cs().delayMs);
  }
}

function syncAutoSyncIndicator() {
  const badge = $('#autoSyncBadge');
  const on = Boolean(cs().autoSync);
  if (badge) {
    badge.textContent = on ? 'Active' : 'Off';
    badge.classList.toggle('is-on', on);
  }
  syncTimingLockState();
}

function showError(message) {
  lastErrorMessage = message ? (t(message) || message) : '';
  const box = $('#errorMessage');
  if (box) box.textContent = lastErrorMessage;
  syncMainBanners();
}

function renderUpdate() {
  const box = $('#updateNotice');
  const pending = updateInfo?.pending;
  const whatsNew = updateInfo?.whatsNew;
  const hasUpdate = Boolean(pending || whatsNew);
  if (box && hasUpdate) {
    $('#updateTitle').textContent = pending ? t('updateReadyTitle')(pending.version) : t('updatedTitle')(whatsNew.version);
    $('#updateMessage').textContent = pending ? (updateInfo.blocked ? t(updateInfo.blocked) : t('updateReadyBody')) : t('updatedBody');
    $('#updateButton').hidden = !pending;
    $('#updateButton').textContent = t('updateNow');
    $('#updateButton').disabled = Boolean(updateInfo?.blocked);
    $('#whatsNewLink').hidden = Boolean(pending);
    $('#dismissUpdate').hidden = Boolean(pending);
  }
  syncMainBanners();
}

async function refreshUpdate(check = false) {
  try {
    if (check) await send({type: 'check-update'});
    const response = await send({type: 'update-status'});
    if (response?.ok) updateInfo = response;
  } catch { /* optional */ }
  renderUpdate();
}

function renderState(state) {
  const stateSig = JSON.stringify({
    active: Boolean(state.active),
    status: state.status || 'ready',
    error: state.error || '',
    sourceLanguage: state.sourceLanguage || '',
    targetLanguage: settings.targetLanguage,
    recordingReady: Boolean(state.recordingReady),
    setupErr: setupError()
  });
  if (stateSig === lastStateSig) return;
  lastStateSig = stateSig;

  isActive = Boolean(state.active);
  document.querySelector('.brand-mark')?.classList.toggle('is-active', isActive);
  const status = state.status === 'connected' ? 'connected'
    : state.status === 'connecting' ? 'connecting'
    : state.status === 'error' ? 'error' : 'ready';
  $('#statusText').textContent = state.error ? t(state.error) : t(status);
  $('#statusDot').className = `status-dot ${isActive ? 'active' : ''} ${status}`;
  $('#toggleButton').classList.toggle('stopping', isActive);
  $('#actionIconPlay').hidden = isActive;
  $('#actionIconStop').hidden = !isActive;
  $('#toggleButton b').textContent = t(isActive ? 'stop' : 'start');
  $('#actionHint').textContent = t(isActive ? 'stopHint' : 'startHint');
  $('#toggleButton').disabled = !isActive && Boolean(setupError());
  $('#targetLanguage').disabled = isActive;

  syncLanguageBadges(state.sourceLanguage || '');
  mainRecordingReady = Boolean(state.recordingReady);
  showError(state.error || '');

  if (updateInfo) {
    const blocked = isActive ? 'update_blocked_active' : '';
    if (updateInfo.blocked !== blocked) {
      updateInfo.blocked = blocked;
      renderUpdate();
    }
  }
}

async function refresh() {
  if (document.visibilityState === 'hidden') return;
  const response = await send({type: 'state'});
  if (response?.ok) renderState(response.state);
  const statusRes = isActive ? await send({type: 'session-status'}).catch(() => null) : null;
  const exact = statusRes?.exact || null;
  const sessionSig = JSON.stringify({
    isActive,
    phase: exact?.phase || '',
    complete: Boolean(exact?.complete),
    done: exact?.chunksDone || 0,
    total: exact?.chunksTotal || 0
  });
  if (sessionSig === lastSessionSig) return;
  lastSessionSig = sessionSig;

  const pillBtn = $('#sessionButton');
  const pillText = $('#sessionPillText');
  if (pillBtn && pillText) {
    pillBtn.classList.remove('preparing', 'exact');
    if (isActive && exact) {
      if (exact.phase === 'exact' || exact.phase === 'cached' || (exact.complete && exact.phase !== 'failed')) {
        pillBtn.classList.add('exact');
        pillText.textContent = exact.chunksTotal > 0 ? `Synced ${exact.chunksDone}/${exact.chunksTotal}` : 'Synced';
      } else if (exact.phase === 'preparing') {
        pillBtn.classList.add('preparing');
        pillText.textContent = exact.chunksTotal > 0 ? `Sync ${exact.chunksDone}/${exact.chunksTotal}` : 'Syncing…';
      } else {
        pillText.textContent = 'Session';
      }
    } else {
      pillText.textContent = 'Session';
    }
  }
}

/* ---------- In-popup Subview Navigation (Main / Customize / Settings) ---------- */
function setPreviewVideoActive(active) {
  const pv = $('#previewVideo');
  if (!pv) return;
  if (active) {
    const src = pv.dataset.src || pv.getAttribute('src') || 'assets/preview.mp4';
    if (pv.getAttribute('src') !== src) {
      pv.src = src;
      pv.load();
    }
    const tryPlay = () => {
      try {
        pv.muted = true;
        pv.play?.().catch(() => {});
      } catch {}
    };
    if (pv.readyState >= 2) tryPlay();
    else pv.addEventListener('canplay', tryPlay, {once: true});
  } else {
    try { pv.pause(); } catch {}
  }
}

let currentView = 'main';
function clearDemoTimers() {
  if (typeof demoTimers !== 'undefined' && demoTimers.length) {
    demoTimers.forEach(clearTimeout);
    demoTimers = [];
  }
}
function showView(viewName, {restoreFocus = false} = {}) {
  const mainEl = $('#mainView');
  const setEl = $('#settingsView');
  const sesEl = $('#sessionView');
  const gearEl = $('#settingsButton');
  const sesBtn = $('#sessionButton');
  if (!mainEl || !setEl || !sesEl) return;

  const prevView = currentView;
  currentView = viewName;
  if (prevView === 'main' && viewName !== 'main') clearDemoTimers();

  mainEl.hidden = viewName !== 'main';
  setEl.hidden = viewName !== 'settings';
  sesEl.hidden = viewName !== 'session';
  gearEl?.classList.toggle('active-view', viewName === 'settings');
  sesBtn?.classList.toggle('active-view', viewName === 'session');

  setPreviewVideoActive(viewName === 'main');
  if (viewName === 'main') {
    stopInPopupSessionPolling();
    startPresetCaptionTicker();
    requestAnimationFrame(() => {
      syncChip(false);
      if (restoreFocus && prevView === 'settings') gearEl?.focus();
      else if (restoreFocus && prevView === 'session') sesBtn?.focus();
    });
  } else if (viewName === 'settings') {
    stopInPopupSessionPolling();
    stopPresetCaptionTicker();
    renderInPopupSettings();
    void refreshInPopupNativeHelper();
    requestAnimationFrame(() => $('#backFromSettings')?.focus());
  } else if (viewName === 'session') {
    stopPresetCaptionTicker();
    startInPopupSessionPolling();
    requestAnimationFrame(() => $('#backFromSession')?.focus());
  }
}

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && currentView !== 'main') {
    const active = document.activeElement;
    if (active && active.tagName === 'SELECT') return;
    e.preventDefault();
    if (currentView === 'settings') showInSettingsNotice('');
    showView('main', {restoreFocus: true});
  }
});

function openSettings() { showView('settings'); }
function openSession() { showView('session'); }

function renderInPopupSettings() {
  if (!$('#settingsView')) return;
  const gOk = Boolean(bootstrap?.api_key_set);
  const grOk = Boolean(bootstrap?.groq_api_key_set);
  if ($('#inGeminiStatus')) $('#inGeminiStatus').textContent = gOk ? 'Saved' : 'Required';
  if ($('#inGroqStatus')) $('#inGroqStatus').textContent = grOk ? 'Saved' : 'Optional';
  if ($('#inRememberGemini')) $('#inRememberGemini').checked = Boolean(bootstrap?.remember_gemini_key ?? !gOk);
  if ($('#inRememberGroq')) $('#inRememberGroq').checked = Boolean(bootstrap?.remember_groq_key ?? !grOk);
  if ($('#inGeminiConsent')) $('#inGeminiConsent').checked = settings.consentVersion === CONSENT_VERSION;
  if ($('#inGroqConsent')) $('#inGroqConsent').checked = settings.groqAudioConsentVersion === GROQ_AUDIO_CONSENT_VERSION;

  const mix = outputMix(settings);
  if ($('#inOriginalVol')) {
    $('#inOriginalVol').value = mix.originalVolume;
    setFill($('#inOriginalVol'));
    $('#inOriginalVol').disabled = !mix.originalAudioEnabled;
    if ($('#inOriginalVolVal')) $('#inOriginalVolVal').textContent = `${Math.round(mix.originalVolume * 100)}%`;
  }
  if ($('#inDubVol')) {
    $('#inDubVol').value = mix.dubVolume;
    setFill($('#inDubVol'));
    $('#inDubVol').disabled = !mix.dubAudioEnabled;
    if ($('#inDubVolVal')) $('#inDubVolVal').textContent = `${Math.round(mix.dubVolume * 100)}%`;
  }
  if ($('#inAutoDuck')) {
    $('#inAutoDuck').checked = Boolean(mix.autoDuck);
    $('#inAutoDuck').disabled = !mix.originalAudioEnabled || !mix.dubAudioEnabled;
  }
  if ($('#inVoiceModel')) $('#inVoiceModel').value = settings.syncVoiceModel || 'gemini-3.8-flash-tts';
  if ($('#inVoiceName')) {
    if (!$('#inVoiceName').options.length) populateVoiceSelect($('#inVoiceName'), false);
    $('#inVoiceName').value = settings.syncVoiceName || 'Kore';
  }
  if ($('#inRecording')) $('#inRecording').checked = Boolean(settings.recording);
  if ($('#inSubtitleMode')) $('#inSubtitleMode').value = settings.subtitleMode || 'scroll';
  if ($('#inSubtitleLines')) {
    $('#inSubtitleLines').value = settings.subtitleLines ?? 3;
    setFill($('#inSubtitleLines'));
    if ($('#inSubtitleLinesVal')) $('#inSubtitleLinesVal').textContent = String(settings.subtitleLines ?? 3);
  }
  if ($('#inExactPrep')) $('#inExactPrep').checked = settings.exactPrepEnabled !== false;

  const accessEl = $('#inSiteAccessStatus');
  const manageBtn = $('#inOpenExtPerms');
  if (accessEl && manageBtn) {
    Promise.all([
      chrome.permissions?.contains?.({origins: ['<all_urls>']}).catch(() => true),
      chrome.permissions?.contains?.({origins: ['https://api.groq.com/*']}).catch(() => true)
    ]).then(([allSites, groqAccess]) => {
      if (allSites && groqAccess) {
        accessEl.textContent = 'All sites & Groq allowed';
        manageBtn.hidden = true;
      } else if (!groqAccess && allSites) {
        accessEl.textContent = 'Groq access restricted';
        manageBtn.hidden = false;
      } else {
        accessEl.textContent = 'Site access restricted';
        manageBtn.hidden = false;
      }
    }).catch(() => {
      accessEl.textContent = 'All sites & Groq allowed';
      manageBtn.hidden = true;
    });
  }
}

async function refreshInPopupNativeHelper() {
  const badge = $('#inNativeBadge');
  const statusEl = $('#inNativeStatus');
  const grantBtn = $('#inGrantNative');
  if (!statusEl) return;
  const granted = await chrome.permissions?.contains?.({permissions: ['nativeMessaging']}).catch(() => false);
  if (grantBtn) grantBtn.hidden = Boolean(granted);
  if (!granted) {
    if (badge) badge.textContent = 'Optional';
    statusEl.textContent = 'Optional local yt-dlp + ffmpeg audio-only helper for blocked streams.';
    return;
  }
  const probe = await send({target: 'background', type: 'native-ytdlp-test'}).catch(() => null);
  if (probe?.ok) {
    if (badge) badge.textContent = probe.ytdlp ? 'Ready' : 'Incomplete';
    statusEl.textContent = `Helper active · yt-dlp: ${probe.ytdlp ? 'found' : 'missing'} · ffmpeg: ${probe.ffmpeg ? 'found' : 'missing'}`;
  } else {
    if (badge) badge.textContent = 'Not installed';
    statusEl.textContent = `Permission on — run ./native-host/install-mac.sh ${chrome.runtime?.id || ''}`;
  }
}

function showInSettingsNotice(msg, isErr = false) {
  const box = $('#inSettingsMsg');
  if (!box) return;
  box.textContent = msg || '';
  box.hidden = !msg;
  box.classList.toggle('error', Boolean(msg && isErr));
}

async function refreshBootstrapState() {
  try {
    const r = await send({type: 'bootstrap'});
    if (r?.ok) bootstrap = r.data;
  } catch {}
  renderInPopupSettings();
  renderSettings();
}

$('#settingsButton')?.addEventListener('click', () => {
  showView(currentView === 'settings' ? 'main' : 'settings', {restoreFocus: currentView === 'settings'});
});
$('#backFromSettings')?.addEventListener('click', () => {
  showInSettingsNotice('');
  showView('main', {restoreFocus: true});
  void refreshBootstrapState();
});
$('#backFromSession')?.addEventListener('click', () => showView('main', {restoreFocus: true}));
$('#exactInfoBtn')?.addEventListener('click', (e) => {
  e.preventDefault();
  e.stopPropagation();
  const url = chrome.runtime?.getURL?.('exact-guide.html') || 'exact-guide.html';
  chrome.tabs?.create?.({url});
});
$('#footerOptionsBtn')?.addEventListener('click', () => openSettings());
$('#inOpenExtPerms')?.addEventListener('click', openExtensionsPermissionsPage);

$('#inOriginalVol')?.addEventListener('input', (e) => {
  const v = Number(e.target.value);
  setFill(e.target);
  if ($('#inOriginalVolVal')) $('#inOriginalVolVal').textContent = `${Math.round(v * 100)}%`;
  settings = updateOutputMix(settings, {originalVolume: v});
  scheduleWrite();
});
$('#inDubVol')?.addEventListener('input', (e) => {
  const v = Number(e.target.value);
  setFill(e.target);
  if ($('#inDubVolVal')) $('#inDubVolVal').textContent = `${Math.round(v * 100)}%`;
  settings = updateOutputMix(settings, {dubVolume: v});
  scheduleWrite();
});
$('#inAutoDuck')?.addEventListener('change', (e) => {
  settings = updateOutputMix(settings, {autoDuck: e.target.checked});
  flushWrites();
});
$('#inVoiceModel')?.addEventListener('change', (e) => {
  const model = e.target.value;
  let voice = settings.syncVoiceName || 'Kore';
  const isOrphModel = model === GROQ_VOICE_MODEL;
  const isOrphVoice = ORPHEUS_LOWER.has(voice.toLowerCase());
  if (isOrphModel && !isOrphVoice) voice = GEMINI_TO_ORPHEUS_VOICE[voice] || 'hannah';
  else if (!isOrphModel && isOrphVoice) voice = ORPHEUS_TO_GEMINI_VOICE[voice.toLowerCase()] || 'Sulafat';
  handleVoiceSelectChange(voice, model);
  renderInPopupSettings();
});
$('#inVoiceName')?.addEventListener('change', (e) => {
  handleVoiceSelectChange(e.target.value);
  renderInPopupSettings();
});
$('#inPreviewVoiceBtn')?.addEventListener('click', () => void auditionVoice($('#inPreviewVoiceBtn')));
$('#inRecording')?.addEventListener('change', (e) => {
  settings = {...settings, recording: e.target.checked};
  flushWrites();
});
$('#inSubtitleMode')?.addEventListener('change', (e) => {
  settings = normalizeSettings({...settings, subtitleMode: e.target.value});
  flushWrites();
});
$('#inSubtitleLines')?.addEventListener('input', (e) => {
  const n = Number(e.target.value);
  setFill(e.target);
  if ($('#inSubtitleLinesVal')) $('#inSubtitleLinesVal').textContent = String(n);
  settings = normalizeSettings({...settings, subtitleLines: n});
  scheduleWrite();
});
$('#inExactPrep')?.addEventListener('change', async (e) => {
  const next = e.target.checked;
  settings.exactPrepEnabled = next;
  renderSettings();
  await send({type: 'toggle-exact-prep', enabled: next}).catch(() => {});
  await refresh();
});
$('#inGrantNative')?.addEventListener('click', async () => {
  const ok = await chrome.permissions?.request?.({permissions: ['nativeMessaging']}).catch(() => false);
  if (!ok) showInSettingsNotice('Native messaging permission not granted.', true);
  await refreshInPopupNativeHelper();
});
$('#inTestNative')?.addEventListener('click', () => void refreshInPopupNativeHelper());
$('#inCopyNativeCmd')?.addEventListener('click', async () => {
  const cmd = `./native-host/install-mac.sh ${chrome.runtime?.id || ''}`.trim();
  try {
    await navigator.clipboard.writeText(cmd);
    showInSettingsNotice('macOS helper command copied.', false);
  } catch {
    showInSettingsNotice('Copy failed.', true);
  }
});
$('#inResetAllSettings')?.addEventListener('click', async () => {
  const {targetLanguage, consentVersion, groqAudioConsentVersion} = settings;
  settings = normalizeSettings({...DEFAULT_SETTINGS, targetLanguage, consentVersion, groqAudioConsentVersion});
  flushWrites();
  buildPresetGrid();
  renderSettings();
  renderInPopupSettings();
  showCaptionValues();
  showInSettingsNotice('Factory defaults restored.', false);
});

$('#inSaveGemini')?.addEventListener('click', async () => {
  const apiKey = $('#inGeminiKey')?.value.trim() || '';
  if (!apiKey) { showInSettingsNotice('Paste your Gemini API key first.', true); return; }
  const r = await send({type: 'set-key', apiKey, remember: $('#inRememberGemini')?.checked !== false});
  if (!r?.ok) { showInSettingsNotice(r?.error || 'Could not save Gemini key.', true); return; }
  $('#inGeminiKey').value = '';
  settings.consentVersion = CONSENT_VERSION;
  flushWrites();
  await refreshBootstrapState();
  showInSettingsNotice('Gemini key saved', false);
});
$('#inClearGemini')?.addEventListener('click', async () => {
  await send({type: 'clear-key'});
  await refreshBootstrapState();
  showInSettingsNotice('Gemini key cleared.', false);
});
$('#inRememberGemini')?.addEventListener('change', async (e) => {
  await send({type: 'set-key-persistence', provider: 'gemini', remember: e.target.checked}).catch(() => {});
  await refreshBootstrapState();
});
$('#inGeminiConsent')?.addEventListener('change', (e) => {
  settings.consentVersion = e.target.checked ? CONSENT_VERSION : 0;
  flushWrites();
  renderSettings();
});
$('#inSaveGroq')?.addEventListener('click', async () => {
  const apiKey = $('#inGroqKey')?.value.trim() || '';
  if (!apiKey) { showInSettingsNotice('Paste your Groq API key first.', true); return; }
  const r = await send({type: 'set-groq-key', apiKey, remember: $('#inRememberGroq')?.checked !== false});
  if (!r?.ok) { showInSettingsNotice(r?.error || 'Could not save Groq key.', true); return; }
  $('#inGroqKey').value = '';
  settings.groqAudioConsentVersion = GROQ_AUDIO_CONSENT_VERSION;
  flushWrites();
  await refreshBootstrapState();
  showInSettingsNotice('Groq key saved', false);
});
$('#inClearGroq')?.addEventListener('click', async () => {
  await send({type: 'clear-groq-key'});
  await refreshBootstrapState();
  showInSettingsNotice('Groq key cleared.', false);
});
$('#inRememberGroq')?.addEventListener('change', async (e) => {
  await send({type: 'set-key-persistence', provider: 'groq', remember: e.target.checked}).catch(() => {});
  await refreshBootstrapState();
});
$('#inGroqConsent')?.addEventListener('change', (e) => {
  settings.groqAudioConsentVersion = e.target.checked ? GROQ_AUDIO_CONSENT_VERSION : 0;
  flushWrites();
  renderSettings();
});

/* ---------- In-Popup Live Session Dashboard ---------- */
const sEngine = window.LingoExact || null;
const sCache = sEngine ? new sEngine.ExactCache() : null;
const sFailover = window.LingoExactFailover || null;
const S_SOURCE_LABELS = sFailover?.SOURCE_LABELS || {
  'cache': 'Saved file (cache)',
  'youtube-timedtext': 'YouTube subtitle track',
  'youtube-audio': 'YouTube audio stream',
  'subtitle-track': 'Subtitle track file',
  'cue-track': 'Player cues',
  'hls-subtitle-rendition': 'HLS subtitles',
  'dash-text-rendition': 'DASH subtitles',
  'provider': 'Provider adapter',
  'embed-extractor': 'Embed extractor',
  'external-subtitles': 'External subtitles',
  'hls-audio-rendition': 'HLS audio',
  'dash-audio-rendition': 'DASH audio',
  'audio-file': 'Audio file',
  'direct-audio-track': 'Direct audio track',
  'segment-template': 'Segment template',
  'hls-muxed-audio': 'HLS muxed audio',
  'dash-muxed-audio': 'DASH muxed audio',
  'native-ytdlp': 'Local yt-dlp helper',
  'mse-capture': 'MSE audio',
  'pcm-rolling': 'Tab PCM fallback'
};
const S_ATTEMPT_MAP = {
  running: ['Trying', 'running'],
  retrying: ['Retry', 'retrying'],
  succeeded: ['Worked', 'succeeded'],
  failed: ['Failed', 'failed'],
  miss: ['Miss', 'miss'],
  skipped: ['Absent', 'skipped'],
  fallback: ['Fallback', 'fallback'],
  cancelled: ['Lost race', 'cancelled'],
  aborted: ['Stopped', 'skipped']
};
let sLatestStatus = null;
let sStatusTimer = null;
let sCacheTimer = null;
let sLastAttemptSig = '';
let sLastCacheSig = '';

const fmtSesTime = (sec) => {
  const t0 = Math.max(0, Math.round(Number(sec) || 0));
  const h = Math.floor(t0 / 3600);
  const m = Math.floor((t0 % 3600) / 60);
  const s = t0 % 60;
  const p = (v) => String(v).padStart(2, '0');
  return h > 0 ? `${h}:${p(m)}:${p(s)}` : `${m}:${p(s)}`;
};
const fmtSesBytes = (b) => {
  const n = Number(b) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
};

function renderInPopupSessionStatus(data) {
  sLatestStatus = data;
  const live = data?.live || {};
  const exact = data?.exact || null;
  const d = data?.diagnostics || {};
  const pill = $('#sLivePill');
  const pillText = $('#sLiveText');
  if (pill && pillText) {
    pill.className = `mini-status-tag sk-well${live.active ? (live.error ? ' error' : ' live') : ''}`;
    pillText.textContent = live.active ? (live.status === 'connected' ? 'Live · Active' : live.status) : 'Idle';
  }
  const exactEnabled = d.exactPrepEnabled !== false;
  const banner = $('#sActionBanner');
  if (banner) {
    const needHost = d.hostPermission === false || d.groqPermissionGranted === false;
    const needKey = d.hasGroqKey === false;
    const needConsent = d.hasGroqKey && d.hasGroqConsent === false;
    banner.hidden = !exactEnabled || (!needHost && !needKey && !needConsent);
    if (!banner.hidden) {
      const btn = $('#sActionBtn');
      if (needKey) {
        $('#sActionTitle').textContent = 'Add Groq key for background audio';
        $('#sActionText').textContent = 'Open Quick Settings to paste your free Groq key.';
        btn.textContent = 'Settings';
        btn.dataset.mode = 'settings';
      } else if (needHost) {
        $('#sActionTitle').textContent = 'Site access restricted';
        $('#sActionText').textContent = 'Restore site access in Brave extension settings.';
        btn.textContent = 'Manage';
        btn.dataset.mode = 'extensions';
      } else {
        $('#sActionTitle').textContent = 'Confirm Groq consent';
        $('#sActionText').textContent = 'Allow short audio chunks to go to Groq Whisper.';
        btn.textContent = 'Allow & Retry';
        btn.dataset.mode = 'consent';
      }
    }
  }
  const phaseEl = $('#sExactPhase');
  const emptyEl = $('#sCurrentEmpty');
  const bodyEl = $('#sCurrentBody');
  if (!exact && !live.active) {
    if (phaseEl) { phaseEl.textContent = exactEnabled ? 'Idle' : 'Exact OFF'; phaseEl.className = 'mini-phase sk-well'; }
    if (emptyEl) emptyEl.hidden = false;
    if (bodyEl) bodyEl.hidden = true;
    return;
  }
  if (emptyEl) emptyEl.hidden = true;
  if (bodyEl) bodyEl.hidden = false;

  const ph = exact?.phase || 'idle';
  if (phaseEl) {
    phaseEl.textContent = ph === 'exact' ? 'Synced (Exact)' : ph === 'cached' ? 'Cached' : ph === 'preparing' ? 'Preparing…' : ph === 'failed' ? 'Live only' : 'Live';
    phaseEl.className = `mini-phase sk-well ${ph}`;
  }
  if ($('#sVideoTitle')) $('#sVideoTitle').textContent = exact?.title || live.sourceTitle || 'Current tab video';
  const pct = exact?.duration > 0 ? Math.min(1, Math.max(0, (exact.frontier || 0) / exact.duration))
    : exact?.chunksTotal > 0 ? Math.min(1, (exact.chunksDone || 0) / exact.chunksTotal) : (exact?.complete ? 1 : 0);
  if ($('#sProgressBar')) $('#sProgressBar').style.setProperty('--progress', String(pct));

  if ($('#sStatStatus')) $('#sStatStatus').textContent = exact?.complete ? 'Complete' : ph === 'preparing' ? `${Math.round(pct * 100)}%` : ph;
  if ($('#sStatSource')) $('#sStatSource').textContent = S_SOURCE_LABELS[exact?.source] || exact?.source || 'Live Gemini';
  if ($('#sStatChunks')) $('#sStatChunks').textContent = exact?.chunksTotal ? `${exact.chunksDone || 0}/${exact.chunksTotal}` : '—';
  if ($('#sStatLead')) $('#sStatLead').textContent = exact?.leadSeconds > 0 ? fmtSesTime(exact.leadSeconds) : '—';
  if ($('#sStatCoverage')) $('#sStatCoverage').textContent = `${fmtSesTime(exact?.frontier || 0)}${exact?.duration > 0 ? ' / ' + fmtSesTime(exact.duration) : ''}`;
  if ($('#sStatCues')) $('#sStatCues').textContent = String(exact?.cuesReady || 0);

  const errEl = $('#sExactError');
  if (errEl) {
    const errMsg = exact?.error ? (sFailover?.plainReason ? sFailover.plainReason(exact.error) : exact.error) : '';
    errEl.textContent = errMsg;
    errEl.hidden = !errMsg;
  }
  if ($('#sExportSrtBtn')) $('#sExportSrtBtn').hidden = !(exact?.cuesReady > 0);
  if ($('#sRetryBtn')) $('#sRetryBtn').disabled = !live.active || !exactEnabled;

  // Chunks
  const chunkGrid = $('#sChunkGrid');
  const chunksPanel = $('#sChunksPanel');
  const chunks = Array.isArray(exact?.chunkStatuses) ? exact.chunkStatuses : [];
  if (chunksPanel && chunkGrid) {
    chunksPanel.hidden = chunks.length === 0;
    if ($('#sChunksMeta')) $('#sChunksMeta').textContent = chunks.length ? `${exact?.chunksDone || 0}/${chunks.length} ready` : '';
    chunkGrid.replaceChildren(...chunks.slice(0, 12).map((ch) => {
      const p = document.createElement('div');
      const st = ch.state || ch.status || 'queued';
      const cls = st === 'ready' || st === 'done' ? 'done' : st === 'active' ? 'active' : 'queued';
      p.className = `chunk-pill ${cls}`;
      const fill = document.createElement('div');
      fill.className = 'chunk-pill-fill';
      fill.style.setProperty('--progress', String(cls === 'done' ? 1 : (Number(ch.progress) || 0)));
      const top = document.createElement('div');
      top.className = 'chunk-pill-top';
      top.innerHTML = `<span>#${(Number(ch.index) || 0) + 1}</span><span class="chunk-pill-state">${cls === 'done' ? 'Ready' : cls === 'active' ? 'Syncing' : 'Queue'}</span>`;
      const tm = document.createElement('div');
      tm.className = 'chunk-pill-time';
      tm.textContent = `${fmtSesTime(ch.startSec)}–${fmtSesTime(ch.endSec)}`;
      p.append(fill, top, tm);
      return p;
    }));
  }

  // Diagnostics
  const diagEl = $('#sDiagPanel');
  if (diagEl && $('#sDiagSummary')) {
    const parts = [
      `host:${d.hostPermission ? 'ok' : 'no'}`,
      `groq:${d.groqReady ? 'ok' : d.hasGroqKey ? 'consent' : 'missing'}`,
      `sniff:${d.sniffedTotal || 0} (HLS:${d.sniffedHls || 0}/DASH:${d.sniffedDash || 0})`,
      exact?.diagnostics?.lastReason ? `reason:${exact.diagnostics.lastReason}` : null
    ].filter(Boolean);
    $('#sDiagSummary').textContent = parts.join(' · ');
    diagEl.hidden = false;
  }

  // Attempts
  const attempts = (Array.isArray(exact?.attempts) ? [...exact.attempts] : []).sort((a, b) => (a.priority ?? 99) - (b.priority ?? 99));
  const sig = JSON.stringify({attempts, winner: exact?.race?.winner || ''});
  if (sig !== sLastAttemptSig) {
    sLastAttemptSig = sig;
    const isAbsent = (a) => a.status === 'skipped' && ['no_subtitle_source', 'no_cue_track', 'no_hls_source', 'no_dash_source', 'no_provider_ref', 'no_audio_source', 'no_direct_source', 'no_segment_observations', 'not_youtube', 'exact_mse_unavailable', 'native_not_configured', 'native_host_missing', 'no_embed_url', 'no_external_imdb_id'].includes(a.reason);
    const prim = attempts.filter((a) => !isAbsent(a));
    const abs = attempts.filter(isAbsent);
    const worked = prim.find((a) => a.status === 'succeeded');
    if ($('#sAttemptsSummary')) $('#sAttemptsSummary').textContent = worked ? `${S_SOURCE_LABELS[worked.source] || worked.source} ✓` : prim.length ? `${prim.length} tried` : '—';
    const mkRow = (a) => {
      const [stTxt, stCls] = S_ATTEMPT_MAP[a.status] || [a.status || '—', 'skipped'];
      const li = document.createElement('li');
      li.className = `s-attempt-row ${stCls}`;
      const main = document.createElement('div');
      main.className = 's-row-main';
      const b = document.createElement('b');
      b.textContent = S_SOURCE_LABELS[a.source] || a.source;
      const sm = document.createElement('small');
      sm.textContent = a.reason ? (sFailover?.plainReason ? sFailover.plainReason(a.reason, a.httpStatus) : a.reason) : (a.status === 'succeeded' ? 'Active caption source' : stTxt);
      main.append(b, sm);
      const badge = document.createElement('span');
      badge.className = 's-row-badge';
      badge.textContent = stTxt;
      li.append(main, badge);
      return li;
    };
    $('#sAttemptList')?.replaceChildren(...prim.map(mkRow));
    if ($('#sSkippedGroup') && $('#sSkippedList')) {
      $('#sSkippedGroup').hidden = abs.length === 0;
      if ($('#sSkippedSummary')) $('#sSkippedSummary').textContent = `${abs.length} inactive sources`;
      $('#sSkippedList').replaceChildren(...abs.map(mkRow));
    }
  }
}

async function refreshInPopupSession() {
  if (currentView !== 'session') return;
  const res = await send({type: 'session-status'}).catch(() => null);
  if (res?.ok) renderInPopupSessionStatus(res);
}

async function refreshInPopupCache() {
  if (currentView !== 'session' || !sCache) return;
  let metas = [];
  try { metas = await sCache.list(); } catch { return; }
  const totalBytes = metas.reduce((sum, m) => sum + (Number(m.bytes) || 0), 0);
  if ($('#sCacheSummary')) $('#sCacheSummary').textContent = `${metas.length} / ${sCache.maxFiles || 1000} · ${fmtSesBytes(totalBytes)}`;
  if ($('#sCacheEmpty')) $('#sCacheEmpty').hidden = metas.length > 0;
  const sig = JSON.stringify(metas.map((m) => ({k: m.key, s: m.status, c: m.cueCount, b: m.bytes})));
  if (sig === sLastCacheSig) return;
  sLastCacheSig = sig;
  $('#sCacheList')?.replaceChildren(...metas.map((meta) => {
    const fp = meta.fingerprint || {};
    const li = document.createElement('li');
    li.className = 's-cache-row';
    const main = document.createElement('div');
    main.className = 's-row-main';
    const b = document.createElement('b');
    b.textContent = fp.title || fp.normalizedUrl || 'Untitled video';
    const sm = document.createElement('small');
    sm.textContent = `${meta.cueCount || 0} cues · ${meta.status === 'partial' ? 'Checkpoint' : 'Complete'} · ${fmtSesBytes(meta.bytes)}`;
    main.append(b, sm);
    const acts = document.createElement('div');
    acts.className = 's-cache-actions';
    const dl = document.createElement('button');
    dl.type = 'button';
    dl.className = 'mini-key sk-key';
    dl.textContent = 'SRT';
    dl.addEventListener('click', async () => {
      dl.disabled = true;
      try {
        const hit = meta.status === 'partial' && sCache.getPartial ? await sCache.getPartial(meta.key, fp) : await sCache.get(meta.key, fp);
        if (!hit?.cues?.length) throw new Error('empty');
        const srt = sEngine.exportSRT(hit.cues);
        const url = URL.createObjectURL(new Blob([srt], {type: 'text/plain;charset=utf-8'}));
        const a = document.createElement('a');
        a.href = url;
        a.download = sEngine.srtFilename(fp.title || 'lingo-captions', meta.targetLanguage || 'en');
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 4000);
      } finally { dl.disabled = false; }
    });
    const rm = document.createElement('button');
    rm.type = 'button';
    rm.className = 'mini-key sk-key danger-key';
    rm.textContent = 'Del';
    rm.addEventListener('click', async () => {
      rm.disabled = true;
      if (meta.status === 'partial' && sCache.deletePartial) await sCache.deletePartial(meta.key).catch(() => {});
      else await sCache.delete(meta.key).catch(() => {});
      sLastCacheSig = '';
      void refreshInPopupCache();
    });
    acts.append(dl, rm);
    li.append(main, acts);
    return li;
  }));
}

function startInPopupSessionPolling() {
  stopInPopupSessionPolling();
  void refreshInPopupSession();
  void refreshInPopupCache();
  sStatusTimer = setInterval(() => void refreshInPopupSession(), 1500);
  sCacheTimer = setInterval(() => void refreshInPopupCache(), 6000);
}
function stopInPopupSessionPolling() {
  clearInterval(sStatusTimer);
  clearInterval(sCacheTimer);
  sStatusTimer = null;
  sCacheTimer = null;
}

$('#sActionBtn')?.addEventListener('click', async () => {
  const mode = $('#sActionBtn').dataset.mode;
  if (mode === 'settings') openSettings();
  else if (mode === 'extensions') openExtensionsPermissionsPage();
  else {
    settings.consentVersion = CONSENT_VERSION;
    settings.groqAudioConsentVersion = GROQ_AUDIO_CONSENT_VERSION;
    flushWrites();
    await send({type: 'retry-exact'}).catch(() => {});
    setTimeout(() => void refreshInPopupSession(), 400);
  }
});
$('#sRetryBtn')?.addEventListener('click', async () => {
  $('#sRetryBtn').disabled = true;
  await send({type: 'retry-exact'}).catch(() => {});
  setTimeout(() => { $('#sRetryBtn').disabled = false; void refreshInPopupSession(); }, 600);
});
$('#sExportSrtBtn')?.addEventListener('click', async () => {
  const res = await send({target: 'offscreen', type: 'exact-export-srt'}).catch(() => null);
  if (!res?.ok || !res.srt) return;
  const url = URL.createObjectURL(new Blob([res.srt], {type: 'text/plain;charset=utf-8'}));
  const a = document.createElement('a');
  a.href = url;
  a.download = res.filename || 'lingo-captions.srt';
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
});
$('#sCopyDebugBtn')?.addEventListener('click', async () => {
  const btn = $('#sCopyDebugBtn');
  try {
    await refreshInPopupSession();
    await navigator.clipboard.writeText(JSON.stringify(sLatestStatus || {}, null, 2));
    btn.textContent = 'Copied';
  } catch { btn.textContent = 'Failed'; }
  setTimeout(() => { btn.textContent = 'Copy log'; }, 1400);
});
$('#sExportJsonBtn')?.addEventListener('click', async () => {
  await refreshInPopupSession();
  const url = URL.createObjectURL(new Blob([JSON.stringify(sLatestStatus || {}, null, 2)], {type: 'application/json'}));
  const a = document.createElement('a');
  a.href = url;
  a.download = `lingo-session-${Date.now()}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
});

/* ---------- Caption preview helpers ---------- */
function hexToRgba(hex, alpha) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
  if (!m) return `rgba(0,0,0,${alpha})`;
  const n = parseInt(m[1], 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${alpha})`;
}
function edgeShadow(style, color) {
  const c = color || '#000000';
  switch (style) {
    case 'none': return 'none';
    case 'shadow': return `0 2px 5px ${hexToRgba(c, .9)}`;
    case 'strong': return `-2px -2px 0 ${c},2px -2px 0 ${c},-2px 2px 0 ${c},2px 2px 0 ${c},0 3px 6px ${hexToRgba(c, .95)}`;
    case 'raised': return `0 -2px 0 ${hexToRgba(c, .85)},0 2px 4px ${hexToRgba(c, .6)}`;
    case 'depressed': return `0 2px 0 ${hexToRgba(c, .85)},0 -1px 3px ${hexToRgba(c, .6)}`;
    default: return `-1px -1px 0 ${c},1px -1px 0 ${c},-1px 1px 0 ${c},1px 1px 0 ${c},0 2px 5px ${hexToRgba(c, .9)}`;
  }
}
const FONTS = {
  system: 'system-ui,-apple-system,"Segoe UI",Roboto,sans-serif',
  bold: '"Arial Black",Arial,sans-serif',
  serif: 'Georgia,"Times New Roman",serif',
  rounded: '"Comic Sans MS","Chalkboard SE","Segoe UI",sans-serif',
  mono: 'ui-monospace,Menlo,Consolas,monospace',
  trebuchet: '"Trebuchet MS","Segoe UI",sans-serif'
};
function showSourceOn() { return Boolean(outputMix(settings).sourceSubtitlesEnabled); }
function styleSample(el, size, weight, opacity) {
  const c = cs();
  el.style.fontSize = size + 'px';
  el.style.fontWeight = weight;
  el.style.lineHeight = c.lineHeight;
  el.style.color = c.textColor;
  el.style.opacity = opacity / 100;
  el.style.textShadow = edgeShadow(c.outline, c.outlineColor);
  el.style.fontFamily = FONTS[c.fontFamily] || FONTS.system;
  el.style.textAlign = c.align;
  el.style.textTransform = c.uppercase ? 'uppercase' : 'none';
}
function syncLang() {
  const both = showSourceOn();
  for (const id of ['rowSourceSize', 'rowSourceOrder', 'rowSourceOpacity']) {
    const el = document.getElementById(id);
    if (el) el.hidden = !both;
  }
}
function setSourceSubtitles(on) {
  settings = updateOutputMix(settings, {sourceSubtitlesEnabled: on, ...(on ? {translatedSubtitlesEnabled: true} : {})});
  scheduleWrite();
  renderChips();
  syncLang();
  updatePreview();
  markRestores();
}

function updatePreview() {
  const c = cs();
  const src = $('#previewSource');
  const tr = $('#previewText');
  const chip = $('#previewBox');
  if (!chip || !src || !tr) return;
  chip.style.background = hexToRgba(c.bgColor, c.bgOpacity / 100);
  chip.style.padding = `2px ${c.bgPadding}px`;
  chip.style.borderRadius = c.bgRadius + 'px';
  chip.style.maxWidth = Math.max(30, Math.min(94, c.width / 12)) + '%';
  styleSample(tr, Math.max(11, Math.min(26, c.textSize * 0.62)), c.fontWeight, c.textOpacity);
  styleSample(src, Math.max(9, Math.min(20, c.sourceSize * 0.62)), 500, c.sourceOpacity);
  src.style.display = showSourceOn() ? 'block' : 'none';
  if (c.sourceOrder === 'source-bottom') chip.append(src); else chip.prepend(src);
  const warn = $('#warn');
  const dark = /^#([0-9a-f]{6})$/i.test(c.textColor) && parseInt(c.textColor.slice(1), 16) < 0x444444;
  if (dark && c.bgOpacity === 0 && c.outline === 'none') {
    warn.textContent = 'Dark text with no outline or background will be invisible. Turn one on.';
    warn.style.display = 'block';
  } else warn.style.display = 'none';
  markSwatches();
  markRestores();
  syncChip(false);
}

/* ---------- Horizontal Right-Swipe Presets with Live Rotating Sample Captions ---------- */
const RESET_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="12" height="12" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg>';
const PRESET_VIDEO_CLIPS = [
  'assets/preset-ocean.mp4',
  'assets/preset-city.mp4',
  'assets/preset-forest.mp4',
  'assets/preset-neon.mp4',
  'assets/preview.mp4'
];
const PRESET_SAMPLE_LINES = [
  'Hello!',
  'Hello, my name is Mohit',
  'Hello, my name is Devesh',
  'Zero-delay subtitles'
];
let presetTickerTimer = null;
let presetSwapTimeout = null;
let presetLineIdx = 0;
let presetVideoObserver = null;

function pausePresetVideos() {
  document.querySelectorAll('#presetGrid .mini-vid').forEach((v) => {
    try { v.pause(); } catch {}
  });
}

function stopPresetCaptionTicker() {
  clearInterval(presetTickerTimer);
  clearTimeout(presetSwapTimeout);
  presetTickerTimer = null;
  presetSwapTimeout = null;
  pausePresetVideos();
}

function syncVisiblePresetVideos() {
  if (currentView !== 'main' || document.visibilityState !== 'visible') return;
  document.querySelectorAll('#presetGrid .mini-vid').forEach((v) => {
    if (v.dataset.inView === '1') {
      v.muted = true;
      v.play?.().catch(() => {});
    }
  });
}

function startPresetCaptionTicker() {
  stopPresetCaptionTicker();
  syncVisiblePresetVideos();
  if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
  presetTickerTimer = setInterval(() => {
    if (document.visibilityState !== 'visible' || currentView !== 'main') return;
    presetLineIdx = (presetLineIdx + 1) % PRESET_SAMPLE_LINES.length;
    const nextLine = PRESET_SAMPLE_LINES[presetLineIdx];
    const els = document.querySelectorAll('#presetGrid .preset .aa');
    els.forEach((el) => el.classList.add('is-swapping'));
    clearTimeout(presetSwapTimeout);
    presetSwapTimeout = setTimeout(() => {
      els.forEach((el) => {
        el.textContent = nextLine;
        el.classList.remove('is-swapping');
      });
    }, 220);
  }, 2600);
}

function bindPresetVideoObserver(grid) {
  if (presetVideoObserver) presetVideoObserver.disconnect();
  const vids = [...grid.querySelectorAll('.mini-vid')];
  if (typeof IntersectionObserver !== 'function') {
    vids.slice(0, 4).forEach((v) => {
      v.dataset.inView = '1';
      v.play?.().catch(() => {});
    });
    return;
  }
  presetVideoObserver = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      const vid = entry.target;
      if (entry.isIntersecting && currentView === 'main') {
        vid.dataset.inView = '1';
        vid.muted = true;
        vid.play?.().catch(() => {});
      } else {
        vid.dataset.inView = '0';
        try { vid.pause(); } catch {}
      }
    }
  }, {root: grid, threshold: 0.15});
  vids.forEach((v) => presetVideoObserver.observe(v));
}

function buildPresetGrid() {
  const grid = $('#presetGrid');
  if (!grid) return;
  grid.replaceChildren();
  PRESETS.forEach((preset, idx) => {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'preset';
    card.dataset.preset = preset.id;
    card.title = preset.full;
    card.setAttribute('aria-label', preset.full);
    const clipSrc = PRESET_VIDEO_CLIPS[idx % PRESET_VIDEO_CLIPS.length];
    card.innerHTML = `<span class="tick" aria-hidden="true"></span><span class="stageMini"><video class="mini-vid" src="${clipSrc}" muted loop playsinline preload="metadata" aria-hidden="true"></video><span class="aa">${PRESET_SAMPLE_LINES[presetLineIdx]}</span></span><span class="name"></span>`;
    card.querySelector('.name').textContent = preset.label;
    const miniVid = card.querySelector('.mini-vid');
    miniVid?.addEventListener('error', () => miniVid.remove(), true);
    const aa = card.querySelector('.aa');
    const s = {...DEFAULT_CS, ...preset.style};
    aa.style.background = hexToRgba(s.bgColor, s.bgOpacity / 100);
    aa.style.color = s.textColor;
    aa.style.fontWeight = s.fontWeight;
    aa.style.fontSize = Math.max(10.5, Math.min(13.5, (s.textSize || 19) * 0.58)) + 'px';
    aa.style.textShadow = edgeShadow(s.outline, s.outlineColor);
    aa.style.fontFamily = FONTS[s.fontFamily] || FONTS.system;
    aa.style.textTransform = s.uppercase ? 'uppercase' : 'none';
    aa.style.opacity = (s.textOpacity ?? 100) / 100;
    aa.style.padding = `2px ${Math.max(4, Math.round((s.bgPadding ?? 12) / 2.4))}px`;
    aa.style.borderRadius = Math.min(10, s.bgRadius ?? 6) + 'px';
    card.addEventListener('click', () => {
      showUndo(`${preset.full} applied`);
      for (const k of LOOK_FIELDS) cs()[k] = k in preset.style ? preset.style[k] : DEFAULT_CS[k];
      settings.captionPreset = preset.id;
      scheduleWrite();
      showCaptionValues();
    });
    grid.appendChild(card);
  });
  bindPresetVideoObserver(grid);
}
function markActivePreset() {
  const c = cs();
  let activeName = null;
  let activeId = null;
  for (const card of document.querySelectorAll('#presetGrid [data-preset]')) {
    const preset = PRESETS.find((p) => p.id === card.dataset.preset);
    const match = preset && LOOK_FIELDS.every((k) => {
      const v = k in preset.style ? preset.style[k] : DEFAULT_CS[k];
      return typeof v === 'number' ? Math.abs(Number(c[k]) - v) < 1e-9
        : String(c[k]).toLowerCase() === String(v).toLowerCase();
    });
    card.classList.toggle('active', Boolean(match));
    if (match && !activeName) { activeName = preset.full; activeId = preset.id; }
  }
  settings.captionPreset = activeId || 'custom';
  const statusEl = $('#presetStatus');
  if (statusEl) statusEl.textContent = activeName || 'Custom';
}

/* ---------- Stage (16:9 drag-to-place, composited translate3d) ---------- */
const stage = $('#stage');
const previewVideo = $('#previewVideo');
if (previewVideo) {
  previewVideo.addEventListener('error', () => previewVideo.removeAttribute('src'), true);
}
const chipEl = $('#previewBox');
const posLabel = $('#posLabel');
const guidesV = stage ? [...stage.querySelectorAll('.guide.v')] : [];
const guidesH = stage ? [...stage.querySelectorAll('.guide.h')] : [];
const SNAP_X = [1 / 3, 0.5, 2 / 3];
const SNAP_Y = [1 / 3, 0.5, 2 / 3];
const PRESET_POS = {
  'auto-video': [0.5, 0.86], 'bottom-center': [0.5, 0.86],
  'bottom-left': [0.18, 0.86], 'bottom-right': [0.82, 0.86],
  'top-center': [0.5, 0.16], 'top-left': [0.18, 0.16], 'top-right': [0.82, 0.16]
};
let stageDrag = null;
function validFrac(v, fallback) { return (typeof v === 'number' && Number.isFinite(v)) ? Math.max(0, Math.min(1, v)) : fallback; }
function toVisualStageY(cy) {
  return cy >= 0.5 ? Math.min(0.875, 0.5 + (cy - 0.5) * 1.04) : cy;
}
function fromVisualStageY(visY) {
  return visY >= 0.5 ? Math.min(1, 0.5 + (visY - 0.5) / 1.04) : visY;
}
function chipFrac() {
  const c = cs();
  if (c.position === 'video-relative' || c.position === 'custom') return [validFrac(c.posFracX, 0.5), validFrac(c.posFracY, 0.92)];
  return PRESET_POS[c.position] || [0.5, 0.90];
}
function zoneName(cx, cy) {
  const x = cx < 0.38 ? 'Left' : cx > 0.62 ? 'Right' : 'Center';
  const y = cy < 0.3 ? 'Top' : cy > 0.7 ? 'Bottom' : 'Middle';
  return y + ' · ' + x;
}
function renderChip(cx, cy) {
  if (!stage || !chipEl) return;
  const visY = toVisualStageY(cy);
  const w = stage.clientWidth || 330;
  const h = stage.clientHeight || 186;
  const xPx = Math.round(cx * w);
  const yPx = Math.round(visY * h);
  chipEl.style.transform = `translate3d(${xPx}px, ${yPx}px, 0) translate(-50%, -100%)`;
  if (posLabel) posLabel.textContent = `${zoneName(cx, cy)} · ${Math.round(cx * 100)}% / ${Math.round(cy * 100)}%`;
}
function clampChip(cx, cy) {
  if (!stage || !chipEl) return [cx, cy];
  const r = stage.getBoundingClientRect();
  if (!r.width || !r.height) return [cx, cy];
  const hw = Math.min(0.5, chipEl.offsetWidth / 2 / r.width);
  const hh = Math.min(0.5, chipEl.offsetHeight / r.height);
  return [Math.max(hw, Math.min(1 - hw, cx)), Math.max(hh, Math.min(1 - hh, cy))];
}
function syncChip(animate = true) {
  if (stageDrag || !chipEl) return;
  const [cx, cy] = clampChip(...chipFrac());
  const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  chipEl.classList.toggle('no-anim', !animate || reduceMotion);
  renderChip(cx, cy);
}
function setRelPos(cx, cy, {write = true} = {}) {
  [cx, cy] = clampChip(cx, cy);
  renderChip(cx, cy);
  const round = (v) => Math.round(v * 10000) / 10000;
  Object.assign(cs(), {position: 'video-relative', posFracX: round(cx), posFracY: round(cy)});
  $('#position').value = 'video-relative';
  if (write) scheduleWrite();
  markRestores();
}
function snapVal(v, targets, stagePx) {
  for (const t of targets) if (Math.abs(v - t) * stagePx <= 7) return {v: t, hit: t};
  return {v, hit: null};
}
let dragRaf = 0;
stage?.addEventListener('pointerdown', (e) => {
  if (!e.isPrimary || e.button !== 0) return;
  const r = stage.getBoundingClientRect();
  const onChip = chipEl.contains(e.target) || e.target === chipEl;
  const [cx, cy] = chipFrac();
  stageDrag = {id: e.pointerId, rect: r,
    grabDX: onChip ? cx - (e.clientX - r.left) / r.width : 0,
    grabDY: onChip ? cy - (e.clientY - r.top) / r.height : 0};
  stage.setPointerCapture(e.pointerId);
  stage.classList.add('dragging');
  chipEl.classList.add('no-anim');
  e.preventDefault();
  applyStageDrag(e);
});
function applyStageDrag(e) {
  if (!stageDrag) return;
  const r = stageDrag.rect;
  const sx = snapVal((e.clientX - r.left) / r.width + stageDrag.grabDX, SNAP_X, r.width);
  const rawY = (e.clientY - r.top) / r.height + stageDrag.grabDY;
  const logicalY = fromVisualStageY(Math.max(0, Math.min(1, rawY)));
  const sy = snapVal(logicalY, SNAP_Y, r.height);
  guidesV.forEach((g, i) => g.classList.toggle('on', SNAP_X[i] === sx.hit));
  guidesH.forEach((g, i) => g.classList.toggle('on', SNAP_Y[i] === sy.hit));
  setRelPos(sx.v, sy.v, {write: false});
}
stage?.addEventListener('pointermove', (e) => {
  if (!stageDrag || e.pointerId !== stageDrag.id) return;
  if (!e.buttons) return endStageDrag(e);
  if (dragRaf) cancelAnimationFrame(dragRaf);
  dragRaf = requestAnimationFrame(() => {
    dragRaf = 0;
    applyStageDrag(e);
  });
});
function endStageDrag(e) {
  if (!stageDrag || e.pointerId !== stageDrag.id) return;
  if (dragRaf) { cancelAnimationFrame(dragRaf); dragRaf = 0; }
  stageDrag = null;
  stage.classList.remove('dragging');
  chipEl.classList.remove('no-anim');
  guidesV.concat(guidesH).forEach((g) => g.classList.remove('on'));
  flushWrites();
}
stage?.addEventListener('pointerup', endStageDrag);
stage?.addEventListener('pointercancel', endStageDrag);
stage?.addEventListener('dblclick', () => resetPosition());
chipEl?.addEventListener('keydown', (e) => {
  const step = e.shiftKey ? 0.05 : 0.01;
  const moves = {ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step]};
  if (e.key === 'Home') { setRelPos(0.5, 0.92); e.preventDefault(); return; }
  const m = moves[e.key];
  if (!m) return;
  e.preventDefault();
  const [cx, cy] = chipFrac();
  setRelPos(cx + m[0], cy + m[1]);
});
function resetPosition() {
  Object.assign(cs(), {position: 'auto-video', posFracX: null, posFracY: null, posLeft: null, posTop: null});
  $('#position').value = 'auto-video';
  scheduleWrite();
  syncChip();
  markRestores();
}
$('#resetPos')?.addEventListener('click', resetPosition);
if (previewVideo) {
  const fmtTime = (sec) => {
    const s = Math.max(0, Math.floor(sec || 0));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  };
  previewVideo.addEventListener('timeupdate', () => {
    const dur = Number.isFinite(previewVideo.duration) && previewVideo.duration > 0 ? previewVideo.duration : 10;
    const el = $('#previewTime');
    if (el) el.textContent = `${fmtTime(previewVideo.currentTime)} / ${fmtTime(dur)}`;
    const barFill = stage?.querySelector('.chrome .bar i');
    if (barFill) {
      const pct = Math.max(0, Math.min(100, (previewVideo.currentTime / dur) * 100));
      barFill.style.width = `${pct.toFixed(1)}%`;
    }
  });
}
const holdEl = $('#holdMs');
function syncHold() {
  if (!holdEl) return;
  holdEl.value = settings.subtitleHoldSeconds ?? 6;
  setFill(holdEl);
  $('#holdMsVal').textContent = holdEl.value + 's';
}
holdEl?.addEventListener('input', () => {
  settings.subtitleHoldSeconds = Number(holdEl.value);
  setFill(holdEl);
  $('#holdMsVal').textContent = holdEl.value + 's';
  scheduleWrite();
  markRestores();
});
let demoTimers = [];
$('#demoBtn')?.addEventListener('click', () => {
  demoTimers.forEach(clearTimeout);
  demoTimers = [];
  const c = cs();
  const tr = $('#previewText');
  const lines = ['Hello, my name is Mohit.', 'Hello, my name is Devesh!', 'Zero-delay translated captions.'];
  tr.style.opacity = '0';
  lines.forEach((line, i) => {
    demoTimers.push(setTimeout(() => {
      tr.textContent = line;
      tr.style.transition = c.fade ? 'opacity 180ms ease' : 'none';
      tr.style.opacity = String(c.textOpacity / 100);
      demoTimers.push(setTimeout(() => { tr.style.opacity = '0'; }, 1600 + Math.min(2000, (settings.subtitleHoldSeconds || 6) * 200)));
    }, i * 2400));
  });
  demoTimers.push(setTimeout(() => {
    tr.textContent = 'Output line appears here';
    tr.style.opacity = String(c.textOpacity / 100);
  }, lines.length * 2400 + 400));
});

/* ---------- Caption fields, swatches, restore ---------- */
function setFill(el) {
  if (el.type !== 'range') return;
  el.style.setProperty('--fill', ((el.value - el.min) / (el.max - el.min) * 100) + '%');
}
function showCaptionValues() {
  const c = cs();
  for (const key of CS_FIELDS) {
    const el = document.getElementById(key);
    if (!el) continue;
    if (el.type === 'checkbox') el.checked = Boolean(c[key]); else el.value = c[key];
    setFill(el);
    const label = document.getElementById(key + 'Val');
    if (label && CS_LABELS[key]) label.textContent = CS_LABELS[key](c[key]);
  }
  syncAutoSyncIndicator();
  syncHold();
  updatePreview();
  markActivePreset();
  markRestores();
  markSwatches();
  syncChip();
}

function resetTimingDefault() {
  if (cs().autoSync) return;
  cs().delayMs = -750;
  const delayEl = $('#delayMs');
  if (delayEl) {
    delayEl.value = -750;
    setFill(delayEl);
  }
  if ($('#delayMsVal')) $('#delayMsVal').textContent = formatDelayLabel(-750);
  flushWrites();
  markRestores();
}
$('#delayMs')?.addEventListener('dblclick', resetTimingDefault);
$('#resetDelayBtn')?.addEventListener('click', resetTimingDefault);

for (const key of CS_FIELDS) {
  const el = document.getElementById(key);
  if (!el) continue;
  el.addEventListener('input', () => {
    const value = el.type === 'checkbox' ? el.checked : CS_NUMERIC.includes(key) ? Number(el.value) : el.value;
    cs()[key] = value;
    if (key === 'autoSync') syncAutoSyncIndicator();
    if (!['autoSync', 'delayMs', 'position', 'autoScale'].includes(key)) {
      settings.captionPreset = 'custom';
    }
    setFill(el);
    const label = document.getElementById(key + 'Val');
    if (label && CS_LABELS[key]) label.textContent = CS_LABELS[key](value);
    if (key === 'delayMs' || key === 'autoSync') flushWrites();
    else scheduleWrite();
    updatePreview();
    markActivePreset();
    markRestores();
    if (key === 'position') syncChip();
  });
}
const SWATCHES = [['#ffffff', 'White'], ['#ffe600', 'Yellow'], ['#00e5ff', 'Cyan'], ['#69f0ae', 'Green'],
  ['#ff80ab', 'Pink'], ['#ff5252', 'Red'], ['#82b1ff', 'Blue'], ['#000000', 'Black']];
for (const [color, name] of SWATCHES) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'swatch';
  b.style.backgroundColor = color;
  b.title = name;
  b.setAttribute('aria-label', name);
  b.dataset.color = color;
  b.addEventListener('click', () => {
    $('#textColor').value = color;
    cs().textColor = color;
    settings.captionPreset = 'custom';
    scheduleWrite();
    updatePreview();
    markActivePreset();
  });
  $('#swatches')?.appendChild(b);
}
function markSwatches() {
  for (const b of $('#swatches')?.children || []) b.classList.toggle('sel', b.dataset.color === cs().textColor);
}
function isAtDefault(key) {
  const c = cs();
  if (key === 'position') return c.position === 'auto-video' && !c.posFracX && !c.posFracY;
  if (key === 'showSource') return !showSourceOn();
  if (key === 'holdMs') return (settings.subtitleHoldSeconds ?? 6) === 6;
  const a = c[key], b = DEFAULT_CS[key];
  if (typeof a === 'number' && typeof b === 'number') return Math.abs(a - b) < 1e-9;
  return String(a).toLowerCase() === String(b).toLowerCase();
}
function resetOption(key) {
  if (isAtDefault(key)) return;
  const el = document.getElementById(key);
  const label = key === 'showSource' ? 'Output only'
    : el?.closest('.row')?.querySelector('label')?.textContent || key;
  showUndo(label + ' reset');
  if (key === 'position') resetPosition();
  else if (key === 'showSource') setSourceSubtitles(false);
  else if (key === 'holdMs') { settings.subtitleHoldSeconds = 6; scheduleWrite(); }
  else { cs()[key] = DEFAULT_CS[key]; scheduleWrite(); }
  flushWrites();
  showCaptionValues();
}
for (const key of [...CS_FIELDS, 'holdMs']) {
  if (key === 'autoSync' || key === 'delayMs') continue;
  const row = document.getElementById(key)?.closest('.row');
  if (!row) continue;
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'restoreBtn';
  btn.dataset.resetFor = key;
  btn.innerHTML = RESET_SVG;
  btn.title = 'Reset to default';
  btn.setAttribute('aria-label', 'Reset to default');
  btn.addEventListener('click', () => resetOption(key));
  row.appendChild(btn);
}
function markRestores() {
  for (const btn of document.querySelectorAll('.restoreBtn')) {
    const atDef = isAtDefault(btn.dataset.resetFor);
    btn.classList.toggle('atDefault', atDef);
    btn.disabled = atDef;
    btn.closest('.row')?.classList.toggle('modified', !atDef);
  }
}
$('#resetAll')?.addEventListener('click', () => {
  showUndo('Caption defaults restored');
  const {autoSync, delayMs} = cs();
  settings.captionStyle = {...DEFAULT_CS, autoSync, delayMs};
  settings.captionPreset = 'normal';
  settings.subtitleHoldSeconds = 6;
  setSourceSubtitles(false);
  flushWrites();
  showCaptionValues();
});

/* ---------- Lingo controls ---------- */
$('#sessionButton')?.addEventListener('click', () => {
  showView(currentView === 'session' ? 'main' : 'session', {restoreFocus: currentView === 'session'});
});
$('#exactPrepToggle')?.addEventListener('click', async () => {
  if (!settingsLoaded) return;
  const next = !settings.exactPrepEnabled;
  settings.exactPrepEnabled = next;
  const btn = $('#exactPrepToggle');
  if (btn) {
    btn.classList.toggle('on', next);
    btn.setAttribute('aria-checked', String(next));
  }
  renderSettings();
  await send({type: 'toggle-exact-prep', enabled: next}).catch(() => {});
  await refresh();
});
$('#setupButton')?.addEventListener('click', openSettings);
$('#exactUnlockButton')?.addEventListener('click', async () => {
  if (!bootstrap?.groq_api_key_set) { openSettings(); return; }
  if (!bootstrap?.groq_permission_granted) {
    openExtensionsPermissionsPage();
    return;
  }
  settings.consentVersion = CONSENT_VERSION;
  settings.groqAudioConsentVersion = GROQ_AUDIO_CONSENT_VERSION;
  flushWrites();
  await refreshBootstrapState();
  if (isActive) await send({type: 'retry-exact'}).catch(() => {});
});
$('#dismissExactUnlock')?.addEventListener('click', () => {
  const reason = !bootstrap?.groq_api_key_set ? 'key' : 'consent';
  exactUnlockDismissed = reason;
  chrome.storage.local.set({exactUnlockDismissed: reason}).catch(() => {});
  renderSettings();
});
$('#targetLanguage')?.addEventListener('change', () => {
  settings.targetLanguage = $('#targetLanguage').value;
  flushWrites();
  renderSettings();
});
$('#updateButton')?.addEventListener('click', async () => {
  $('#updateButton').disabled = true;
  const response = await send({type: 'apply-update'});
  if (!response?.ok) {
    updateInfo = {...updateInfo, blocked: response?.error || ''};
    showError(response?.error || 'error');
    renderUpdate();
  }
});
$('#dismissUpdate')?.addEventListener('click', async () => {
  await send({type: 'dismiss-update'});
  updateInfo = {...updateInfo, whatsNew: null};
  renderUpdate();
});
$('#toggleButton')?.addEventListener('click', async () => {
  $('#toggleButton').disabled = true;
  showError('');
  flushWrites();
  const current = await send({type: 'state'});
  const response = await send(current.state.active ? {type: 'stop'} : {type: 'start', config: settings});
  if (!response?.ok) showError(response?.error || 'error');
  lastStateSig = '';
  await refresh();
});

const onRuntimeMessage = (message) => {
  if (message?.type === 'state' || message?.type === 'lingo-state') {
    void refresh();
  }
};
try { chrome.runtime.onMessage?.addListener?.(onRuntimeMessage); } catch {}

(async () => {
  const [{settings: stored, exactUnlockDismissed: dismissedReason}, response] = await Promise.all([
    chrome.storage.local.get(['settings', 'exactUnlockDismissed']),
    send({type: 'bootstrap'})
  ]);
  exactUnlockDismissed = String(dismissedReason || '');
  if (!response?.ok) throw new Error(response?.error || 'bootstrap_failed');
  bootstrap = response.data;
  settings = normalizeSettings(bootstrap.settings || stored);
  settingsLoaded = true;
  cs();
  buildPresetGrid();
  startPresetCaptionTicker();
  renderSettings();
  showCaptionValues();
  setPreviewVideoActive(true);
  await refreshUpdate();
  await refresh();
  timer = setInterval(refresh, 750);
  void refreshUpdate(true);
})().catch((error) => showError(error.message));

window.addEventListener('pagehide', () => {
  clearInterval(timer);
  stopInPopupSessionPolling();
  stopPresetCaptionTicker();
  clearDemoTimers();
  clearTimeout(undoTimer);
  setPreviewVideoActive(false);
  try { chrome.runtime.onMessage?.removeListener?.(onRuntimeMessage); } catch {}
  flushWrites();
});
