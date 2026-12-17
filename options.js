import {
  DEFAULT_SETTINGS,
  GEMINI_TO_ORPHEUS_VOICE,
  GROQ_AUDIO_CONSENT_VERSION,
  GROQ_ORPHEUS_VOICES,
  GROQ_VOICE_MODEL,
  ORPHEUS_TO_GEMINI_VOICE,
  VOICE_CATALOG,
  getCachedVoiceSample,
  normalizeSettings,
  outputMix,
  pcmBase64ToWavUrl,
  putCachedVoiceSample,
  updateOutputMix,
  voiceSampleCacheKey
} from './core.mjs';
import {initLiquidGlassMotion} from './motion-tracker.mjs';
import {createSilkControls} from './silk-controls.mjs';
import {initTypographyEngine} from './typography-engine.mjs';

const $ = (selector) => document.querySelector(selector);
const CONSENT_VERSION = 1;
const ORPHEUS_SET = new Set(GROQ_ORPHEUS_VOICES.map((v) => v.toLowerCase()));
let settings = normalizeSettings();
let keySet = false;
let groqKeySet = false;
let siteAccessGranted = true;
let groqPermissionGranted = true;
let rememberedKeys = {gemini: true, groq: true};
let noticeTimer = null;
let saveTimer = null;
let rangePersistTimer = null;
let motionCtrl = null;
let typoCtrl = null;
let silkCtrl = null;
const MIX_TOGGLES = ['originalAudioEnabled', 'dubAudioEnabled', 'sourceSubtitlesEnabled', 'translatedSubtitlesEnabled', 'autoDuck'];
const MIX_VOLUMES = ['originalVolume', 'dubVolume'];
const mixControlId = (prefix, field) => `${prefix}${field[0].toUpperCase()}${field.slice(1)}`;

const copy = {
  en: {
    keyRemembered: 'The Gemini key is saved on this device.',
    groqKeyRemembered: 'The Groq key is saved on this device.',
    keyReady: 'The Gemini key is ready for this session.',
    keyMissing: 'No Gemini key configured yet.',
    groqKeyReady: 'The Groq key is ready for this session.',
    groqKeyMissing: 'Optional — add a Groq key for third-party audio download & Orpheus voices.',
    keySaved: 'Key saved.',
    keyCleared: 'Key removed from this session and device.',
    invalidKey: 'The key format is invalid.',
    rememberEnabled: 'Remembering on this device is enabled.',
    rememberDisabled: 'Device copy removed; key remains for this session only.',
    keyStorageFailed: 'Could not save or remove the key. Please try again.',
    downloadsDenied: 'Output saving stays off without Downloads access.',
    resetDone: 'Default settings were restored.'
  }
};

function t(key) { return copy.en[key] || key; }

function setFill(el) {
  if (!el || el.type !== 'range') return;
  const min = Number(el.min) || 0;
  const max = Number(el.max) || 100;
  const pct = max > min ? ((Number(el.value) - min) / (max - min)) * 100 : 0;
  el.style.setProperty('--fill', `${Math.max(0, Math.min(100, pct))}%`);
}

function populateVoiceSelect() {
  const sel = $('#syncVoiceName');
  if (!sel) return;
  const groups = VOICE_CATALOG.map((grp) => {
    const og = document.createElement('optgroup');
    og.label = grp.group;
    for (const v of grp.voices) {
      const opt = document.createElement('option');
      opt.value = v.id;
      opt.textContent = v.label;
      og.appendChild(opt);
    }
    return og;
  });
  sel.replaceChildren(...groups);
}

function notice(message, success = false) {
  const box = $('#notice');
  if (!box) return;
  clearTimeout(noticeTimer);
  box.textContent = message;
  box.hidden = !message;
  box.classList.toggle('success', success);
  if (message) {
    noticeTimer = setTimeout(() => {
      if (box.textContent === message) box.hidden = true;
    }, 3500);
  }
}

function renderKey() {
  $('#keyStatus').textContent = t(keySet ? (rememberedKeys.gemini ? 'keyRemembered' : 'keyReady') : 'keyMissing');
  $('#clearKeyButton').hidden = !keySet;
  $('#groqKeyStatus').textContent = t(groqKeySet ? (rememberedKeys.groq ? 'groqKeyRemembered' : 'groqKeyReady') : 'groqKeyMissing');
  $('#rememberGeminiKey').checked = rememberedKeys.gemini;
  $('#rememberGroqKey').checked = rememberedKeys.groq;
  $('#clearGroqKeyButton').hidden = !groqKeySet;

  const accessEl = $('#siteAccessStatus');
  const openBtn = $('#openExtPermissionsButton');
  if (accessEl && openBtn) {
    const allOk = siteAccessGranted && groqPermissionGranted;
    if (allOk) {
      accessEl.textContent = 'Site & Groq access: Active';
    } else if (!groqPermissionGranted && siteAccessGranted) {
      accessEl.textContent = 'Groq access: Restricted in Brave settings';
    } else if (!siteAccessGranted && groqPermissionGranted) {
      accessEl.textContent = 'Site access: Restricted in Brave settings';
    } else {
      accessEl.textContent = 'Site & Groq access: Restricted in Brave settings';
    }
    openBtn.hidden = allOk;
  }
}

function renderMix(prefix, mix) {
  for (const field of MIX_TOGGLES) $(`#${mixControlId(prefix, field)}`).checked = Boolean(mix[field]);
  for (const field of MIX_VOLUMES) {
    const el = $(`#${mixControlId(prefix, field)}`);
    el.value = mix[field];
    setFill(el);
  }
  $(`#${mixControlId(prefix, 'originalVolume')}Value`).textContent = `${Math.round(mix.originalVolume * 100)}%`;
  $(`#${mixControlId(prefix, 'dubVolume')}Value`).textContent = `${Math.round(mix.dubVolume * 100)}%`;
  $(`#${mixControlId(prefix, 'originalVolume')}`).disabled = !mix.originalAudioEnabled;
  $(`#${mixControlId(prefix, 'dubVolume')}`).disabled = !mix.dubAudioEnabled;
  $(`#${mixControlId(prefix, 'autoDuck')}`).disabled = !mix.originalAudioEnabled || !mix.dubAudioEnabled;
}

function readMix(prefix) {
  return {
    ...Object.fromEntries(MIX_TOGGLES.map((field) => [field, $(`#${mixControlId(prefix, field)}`).checked])),
    ...Object.fromEntries(MIX_VOLUMES.map((field) => [field, Number($(`#${mixControlId(prefix, field)}`).value)]))
  };
}

function render() {
  document.documentElement.lang = 'en';
  document.documentElement.dir = 'ltr';
  renderKey();
  renderMix('page', outputMix(settings));
  $('#recording').checked = Boolean(settings.recording);
  $('#dataConsent').checked = settings.consentVersion === CONSENT_VERSION;
  $('#groqAudioConsent').checked = settings.groqAudioConsentVersion === GROQ_AUDIO_CONSENT_VERSION;
  $('#subtitleLines').value = settings.subtitleLines;
  $('#subtitleHoldSeconds').value = settings.subtitleHoldSeconds;
  setFill($('#subtitleLines'));
  setFill($('#subtitleHoldSeconds'));
  $('#subtitleMode').value = settings.subtitleMode;
  $('#subtitleLinesValue').textContent = String(settings.subtitleLines);
  $('#subtitleHoldSecondsValue').textContent = `${settings.subtitleHoldSeconds}s`;
  $('#syncVoiceName').value = settings.syncVoiceName;
  $('#syncVoiceModel').value = settings.syncVoiceModel;
  $('#autoSync').checked = settings.captionStyle?.autoSync !== false;
  $('#exactPrepEnabled').checked = settings.exactPrepEnabled !== false;
  if ($('#sourceSelectionMode')) $('#sourceSelectionMode').value = settings.sourceSelectionMode || 'smart-auto';
  if ($('#audioProcessingEnabled')) $('#audioProcessingEnabled').checked = settings.audioProcessingEnabled !== false;
  $('#consentTip').hidden = settings.consentVersion === CONSENT_VERSION;
}

async function persist(live = true) {
  const stored = await chrome.storage.local.get('settings');
  const nextAutoSync = $('#autoSync').checked;
  if (stored.settings?.captionStyle) {
    settings.captionStyle = {...stored.settings.captionStyle, autoSync: nextAutoSync};
  } else {
    settings.captionStyle = {...settings.captionStyle, autoSync: nextAutoSync};
  }
  if (stored.settings?.captionPreset !== undefined) settings.captionPreset = stored.settings.captionPreset;
  settings = normalizeSettings(settings);
  await chrome.storage.local.set({settings});
  if (live) {
    const state = await chrome.runtime.sendMessage({type: 'state'}).catch(() => null);
    if (state?.state?.active) await chrome.runtime.sendMessage({type: 'audio', config: settings}).catch(() => {});
  }
  clearTimeout(saveTimer);
  $('#saveState').classList.add('changed');
  saveTimer = setTimeout(() => $('#saveState').classList.remove('changed'), 700);
  render();
}

function readControls() {
  settings = updateOutputMix(settings, readMix('page'));
  settings.recording = $('#recording').checked;
  settings.subtitleLines = Number($('#subtitleLines').value);
  settings.subtitleHoldSeconds = Number($('#subtitleHoldSeconds').value);
  settings.subtitleMode = $('#subtitleMode').value;
  settings.syncVoiceName = $('#syncVoiceName').value;
  settings.syncVoiceModel = $('#syncVoiceModel').value;
  settings.exactPrepEnabled = $('#exactPrepEnabled').checked;
  if ($('#sourceSelectionMode')) settings.sourceSelectionMode = $('#sourceSelectionMode').value || 'smart-auto';
  if ($('#audioProcessingEnabled')) settings.audioProcessingEnabled = $('#audioProcessingEnabled').checked;
  settings.captionStyle = {...settings.captionStyle, autoSync: $('#autoSync').checked};
  settings.consentVersion = $('#dataConsent').checked ? CONSENT_VERSION : 0;
  settings.groqAudioConsentVersion = $('#groqAudioConsent').checked ? GROQ_AUDIO_CONSENT_VERSION : 0;
  settings = normalizeSettings(settings);
}

function applyKeyStatus(data) {
  keySet = Boolean(data.api_key_set);
  groqKeySet = Boolean(data.groq_api_key_set);
  rememberedKeys = {
    gemini: data.remember_gemini_key === true || !keySet,
    groq: data.remember_groq_key === true || !groqKeySet
  };
  renderKey();
}

async function updateCredential(message, success) {
  const controls = ['saveKeyButton', 'saveGroqKeyButton', 'clearKeyButton', 'clearGroqKeyButton', 'rememberGeminiKey', 'rememberGroqKey', 'resetButton'];
  for (const id of controls) $(`#${id}`).disabled = true;
  try {
    const response = await chrome.runtime.sendMessage(message);
    if (!response?.ok) throw new Error(response?.error || 'key_storage_failed');
    applyKeyStatus(response.data);
    notice(t(success), true);
    return true;
  } catch (error) {
    notice(t(error.message === 'api_key_invalid' ? 'invalidKey' : 'keyStorageFailed'));
    renderKey();
    return false;
  } finally {
    for (const id of controls) $(`#${id}`).disabled = false;
  }
}

for (const [provider, id] of [['gemini', 'rememberGeminiKey'], ['groq', 'rememberGroqKey']]) {
  const checkbox = $(`#${id}`);
  checkbox.addEventListener('change', async () => {
    const remember = checkbox.checked;
    checkbox.disabled = true;
    await updateCredential({type: 'set-key-persistence', provider, remember}, remember ? 'rememberEnabled' : 'rememberDisabled');
    checkbox.disabled = false;
  });
}

$('#saveKeyButton').addEventListener('click', async () => {
  if (await updateCredential({type: 'set-key', apiKey: $('#apiKey').value.trim(), remember: $('#rememberGeminiKey').checked}, 'keySaved')) {
    $('#apiKey').value = '';
  }
});
$('#clearKeyButton').addEventListener('click', () => updateCredential({type: 'clear-key'}, 'keyCleared'));

$('#saveGroqKeyButton').addEventListener('click', async () => {
  if (await updateCredential({type: 'set-groq-key', apiKey: $('#groqApiKey').value.trim(), remember: $('#rememberGroqKey').checked}, 'keySaved')) {
    $('#groqApiKey').value = '';
    if (settings.groqAudioConsentVersion !== GROQ_AUDIO_CONSENT_VERSION) {
      settings.groqAudioConsentVersion = GROQ_AUDIO_CONSENT_VERSION;
      $('#groqAudioConsent').checked = true;
      await persist(false);
    }
  }
});
$('#clearGroqKeyButton').addEventListener('click', () => updateCredential({type: 'clear-groq-key'}, 'keyCleared'));

$('#openExtPermissionsButton')?.addEventListener('click', () => {
  if (!chrome.runtime?.id) return;
  void chrome.tabs.create({url: `chrome://extensions/?id=${chrome.runtime.id}`});
});

function syncVoicePair(changedId) {
  const modelEl = $('#syncVoiceModel');
  const nameEl = $('#syncVoiceName');
  if (!modelEl || !nameEl) return;
  if (changedId === 'syncVoiceName') {
    const isOrph = ORPHEUS_SET.has(String(nameEl.value || '').toLowerCase());
    if (isOrph) {
      modelEl.value = GROQ_VOICE_MODEL;
    } else if (modelEl.value === GROQ_VOICE_MODEL) {
      modelEl.value = 'gemini-3.8-flash-tts';
    }
  } else if (changedId === 'syncVoiceModel') {
    const isOrphModel = modelEl.value === GROQ_VOICE_MODEL;
    const isOrphVoice = ORPHEUS_SET.has(String(nameEl.value || '').toLowerCase());
    if (isOrphModel && !isOrphVoice) {
      nameEl.value = GEMINI_TO_ORPHEUS_VOICE[nameEl.value] || 'hannah';
    } else if (!isOrphModel && isOrphVoice) {
      nameEl.value = ORPHEUS_TO_GEMINI_VOICE[String(nameEl.value || '').toLowerCase()] || 'Sulafat';
    }
  }
}

document.querySelectorAll('input,select').forEach((element) => {
  if (['apiKey', 'groqApiKey', 'rememberGeminiKey', 'rememberGroqKey', 'nativeInstallCmd'].includes(element.id)) return;
  if (element.type === 'range') {
    element.addEventListener('input', () => {
      setFill(element);
      readControls();
      renderMix('page', outputMix(settings));
      $('#subtitleLinesValue').textContent = String(settings.subtitleLines);
      $('#subtitleHoldSecondsValue').textContent = `${settings.subtitleHoldSeconds}s`;
      clearTimeout(rangePersistTimer);
      rangePersistTimer = setTimeout(() => { void persist(); }, 80);
    });
    return;
  }
  element.addEventListener('change', async () => {
    if (element.id === 'syncVoiceName' || element.id === 'syncVoiceModel') {
      syncVoicePair(element.id);
    }
    readControls();
    if (element.id === 'audioProcessingEnabled') {
      await chrome.runtime.sendMessage({type: 'set-audio-processing', enabled: settings.audioProcessingEnabled !== false}).catch(() => {});
    }
    await persist();
  });
});

$('#resetButton').addEventListener('click', async () => {
  const {targetLanguage, consentVersion, groqAudioConsentVersion} = settings;
  settings = normalizeSettings({...DEFAULT_SETTINGS, targetLanguage, consentVersion, groqAudioConsentVersion});
  await persist();
  notice(t('resetDone'), true);
});

async function refreshNativeHelper() {
  const cmdInput = $('#nativeInstallCmd');
  if (cmdInput && chrome.runtime?.id) {
    cmdInput.value = `./native-host/install-mac.sh ${chrome.runtime.id}`;
  }
  const statusEl = $('#nativeStatus');
  const grantBtn = $('#grantNativeButton');
  if (!statusEl) return;
  const granted = await chrome.permissions?.contains?.({permissions: ['nativeMessaging']}).catch(() => false);
  if (grantBtn) grantBtn.hidden = Boolean(granted);
  if (!granted) {
    statusEl.textContent = 'Optional permission disabled — browser-native methods run first automatically.';
    return;
  }
  const probe = await chrome.runtime.sendMessage({target: 'background', type: 'native-ytdlp-test'}).catch(() => null);
  if (probe?.ok) {
    statusEl.textContent = `Helper active · yt-dlp: ${probe.ytdlp ? 'found' : 'missing'} · ffmpeg: ${probe.ffmpeg ? 'found' : 'missing'}`;
  } else {
    statusEl.textContent = `Permission enabled — run the install command below to register the local host (${probe?.error || 'not installed yet'}).`;
  }
}

$('#grantNativeButton')?.addEventListener('click', async () => {
  const ok = await chrome.permissions?.request?.({permissions: ['nativeMessaging']}).catch(() => false);
  if (!ok) notice('Native messaging permission was not granted.');
  await refreshNativeHelper();
});

let optionsSampleAudio = null;
let optionsSampleUrl = '';
const stopOptionsSample = () => {
  if (optionsSampleAudio) {
    try { optionsSampleAudio.pause(); optionsSampleAudio.removeAttribute('src'); optionsSampleAudio.load(); } catch {}
    optionsSampleAudio = null;
  }
  if (optionsSampleUrl) {
    try { URL.revokeObjectURL(optionsSampleUrl); } catch {}
    optionsSampleUrl = '';
  }
};

function setPreviewBtnState(playing, label) {
  const btn = $('#previewVoiceButton');
  const playIcon = $('#previewPlayIcon');
  const stopIcon = $('#previewStopIcon');
  const textEl = $('#previewVoiceText');
  if (!btn) return;
  btn.dataset.playing = playing ? '1' : '';
  btn.setAttribute('aria-pressed', String(Boolean(playing)));
  btn.setAttribute('aria-label', playing ? 'Stop voice sample' : 'Play voice sample');
  if (playIcon) playIcon.hidden = playing;
  if (stopIcon) stopIcon.hidden = !playing;
  if (textEl) textEl.textContent = label;
}

$('#previewVoiceButton')?.addEventListener('click', async () => {
  const btn = $('#previewVoiceButton');
  if (btn.dataset.playing === '1') {
    stopOptionsSample();
    setPreviewBtnState(false, 'Play sample');
    return;
  }
  const voiceModel = $('#syncVoiceModel')?.value || 'gemini-3.8-flash-tts';
  const voiceName = $('#syncVoiceName')?.value || 'Sulafat';
  const cacheKey = voiceSampleCacheKey(voiceModel, voiceName);
  btn.disabled = true;
  setPreviewBtnState(false, 'Generating…');
  try {
    stopOptionsSample();
    let sample = await getCachedVoiceSample(cacheKey);
    if (!sample?.pcmBase64) {
      const res = await chrome.runtime.sendMessage({type: 'preview-voice', voiceModel, voiceName});
      if (!res?.ok || !res.pcmBase64) throw new Error(res?.error || 'voice_preview_failed');
      sample = {key: cacheKey, pcmBase64: res.pcmBase64, sampleRate: res.sampleRate || 24000, savedAt: Date.now()};
      void putCachedVoiceSample(sample);
    }
    optionsSampleUrl = pcmBase64ToWavUrl(sample.pcmBase64, sample.sampleRate || 24000);
    const audio = new Audio(optionsSampleUrl);
    optionsSampleAudio = audio;
    btn.disabled = false;
    setPreviewBtnState(true, 'Stop sample');
    await new Promise((resolve, reject) => {
      audio.addEventListener('ended', resolve, {once: true});
      audio.addEventListener('pause', resolve, {once: true});
      audio.addEventListener('error', () => reject(new Error('audio_playback_failed')), {once: true});
      audio.play().catch(reject);
    });
    stopOptionsSample();
    setPreviewBtnState(false, 'Play sample');
  } catch (err) {
    stopOptionsSample();
    setPreviewBtnState(false, 'Unavailable');
    notice(`Voice preview failed: ${err?.message || 'check API key'}`);
    setTimeout(() => { btn.disabled = false; setPreviewBtnState(false, 'Play sample'); }, 1800);
  }
});

$('#testNativeButton')?.addEventListener('click', () => void refreshNativeHelper());
$('#copyNativeCmdButton')?.addEventListener('click', async () => {
  const cmd = $('#nativeInstallCmd')?.value || '';
  try {
    await navigator.clipboard.writeText(cmd);
    notice('Install command copied.', true);
  } catch { notice('Copy failed.'); }
});

function setupSectionNavObserver() {
  const links = [...document.querySelectorAll('.section-nav a[href^="#"]')];
  if (!links.length) return;
  const map = new Map();
  for (const a of links) {
    const id = a.getAttribute('href').slice(1);
    const sec = document.getElementById(id);
    if (sec) map.set(sec, a);
  }
  if (!map.size) return;
  const setActive = (activeLink) => {
    for (const a of links) a.classList.toggle('is-active', a === activeLink);
  };
  setActive(links[0]);
  if (typeof IntersectionObserver !== 'function') return;
  const io = new IntersectionObserver((entries) => {
    const visible = entries.filter((e) => e.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top);
    if (visible[0]) {
      const link = map.get(visible[0].target);
      if (link) setActive(link);
    }
  }, {rootMargin: '-18% 0px -65% 0px', threshold: 0.05});
  for (const sec of map.keys()) io.observe(sec);
}

(async () => {
  motionCtrl = initLiquidGlassMotion();
  typoCtrl = initTypographyEngine();
  silkCtrl = createSilkControls();
  populateVoiceSelect();
  setupSectionNavObserver();
  const [stored, response, hasAllSites, hasGroq, stateRes] = await Promise.all([
    chrome.storage.local.get('settings'),
    chrome.runtime.sendMessage({type: 'bootstrap'}),
    chrome.permissions?.contains?.({origins: ['<all_urls>']}).catch(() => true),
    chrome.permissions?.contains?.({origins: ['https://api.groq.com/*']}).catch(() => true),
    chrome.runtime.sendMessage({type: 'state'}).catch(() => null)
  ]);
  if (!response?.ok) throw new Error(response?.error || 'bootstrap_failed');
  settings = normalizeSettings(stored.settings);
  applyKeyStatus(response.data);
  siteAccessGranted = Boolean(hasAllSites ?? true);
  groqPermissionGranted = Boolean(hasGroq ?? response.data.groq_permission_granted);
  document.querySelector('.brand-mark')?.classList.toggle('is-active', Boolean(stateRes?.state?.active));
  render();
  void refreshNativeHelper();
})().catch((error) => notice(error.message));

window.addEventListener('pagehide', () => {
  motionCtrl?.destroy();
  typoCtrl?.destroy();
  silkCtrl?.destroy();
  if (rangePersistTimer) {
    clearTimeout(rangePersistTimer);
    rangePersistTimer = null;
    void persist(false);
  }
});
