/**
 * popup.js — Lingo Obsidian Liquid Glass Popup Controller.
 * Orchestrates Home, Live Session, Visual Captions Studio, and Settings routes
 * while preserving all MV3 engine contracts cleanly via engine-adapter.mjs.
 */

import {
  explainUnsupportedSourceQuery,
  getSourceLanguageCatalog,
  LANGUAGES,
  normalizeSourceLanguage
} from './core.mjs';
import {
  CONSENT_VERSION,
  DEFAULT_SETTINGS,
  GROQ_AUDIO_CONSENT_VERSION,
  GROQ_ORPHEUS_VOICES,
  GROQ_VOICE_MODEL,
  VOICE_CATALOG,
  applyExtensionUpdate,
  clearGeminiKey,
  clearGroqKey,
  dismissExtensionUpdate,
  fetchEngineState,
  fetchUpdateStatus,
  getExactEngineRefs,
  groqReadinessError,
  loadBootstrapState,
  normalizeSettings,
  openExtensionPermissionsPage,
  openExtensionTab,
  outputMix,
  persistSettings,
  requestVoiceAudition,
  startTranslation,
  stopTranslation,
  toggleExactPrep,
  updateOutputMix
} from './engine-adapter.mjs';
import {iconMarkup} from './icons.mjs';
import {createLibraryController} from './library-controller.mjs';
import {initLiquidGlassMotion} from './motion-tracker.mjs';
import {createSessionController} from './session-controller.mjs';
import {createSettingsController} from './settings-controller.mjs';
import {createSilkControls} from './silk-controls.mjs';
import {createUiSoundManager} from './sound-manager.mjs';
import {createStudioController} from './studio-controller.mjs';
import {createTransitionEngine} from './transition-engine.mjs';
import {initTypographyEngine} from './typography-engine.mjs';

const COPY = {
  ready: 'Ready to translate',
  connecting: 'Connecting…',
  connected: 'Active · Live',
  offlineCached: 'Active · Offline Vault',
  error: 'Error',
  api_key_missing: 'Add your Gemini API key in Settings.',
  api_key_invalid: 'The saved Gemini API key is invalid.',
  consent_required: 'Allow audio processing to Google Gemini in Settings.',
  groq_key_missing: 'Add your free Groq key in Settings for background audio download.',
  groq_consent_required: 'Confirm Groq Whisper audio consent in Settings.',
  groq_permission_missing: 'Grant Groq & site permissions in Brave extension settings.',
  capture_failed: 'Could not capture audio from the active tab.',
  active_tab_missing: 'Switch to a tab with audio or video first.'
};

const ORPHEUS_SET = new Set(GROQ_ORPHEUS_VOICES.map((v) => v.toLowerCase()));

let bootstrap = null;
let settings = normalizeSettings();
let settingsLoaded = false;
let currentRoute = 'home';
let previousNonStudioRoute = 'home';
let isActive = false;
let isConnecting = false;
let engineStatus = 'idle';
let lastEngineError = '';
let detectedSourceCode = '';
let exactUnlockDismissed = '';
let updateInfo = null;
let dismissedAlertSig = '';
let writeTimer = null;
let statePollTimer = null;

// Audition state
let activeVoiceAudio = null;
let activeVoiceUrl = '';
let activeAuditionRun = 0;
let activeAuditionBtn = null;

// Toast & Modal state
let toastTimer = null;
let lastFocusedBeforeModal = null;
let activeConfirmCallback = null;
let motionCtrl = null;
let typoCtrl = null;
let soundMgr = null;
let transitionEng = null;
let silkCtrl = null;
let exactBurstTimer = null;
let dubBurstTimer = null;
let langDirShiftTimer = null;
let exactToggleBusy = false;
let lastStudioTriggerId = 'shortcutStudioBtn';
let modalCloseToken = 0;

function playUiSound(key, {userInitiated = true} = {}) {
  return soundMgr?.play(key, {
    enabled: settings?.uiSoundsEnabled !== false,
    userInitiated
  });
}

const $ = (sel) => document.querySelector(sel);

function stampIcons() {
  document.querySelectorAll('.ic-slot[data-icon]').forEach((el) => {
    el.innerHTML = iconMarkup(el.dataset.icon);
  });
}

function setSwitch(btn, checked) {
  if (!btn) return;
  const on = Boolean(checked);
  btn.classList.toggle('on', on);
  btn.setAttribute('aria-checked', String(on));
}

function languageName(code) {
  try {
    const names = new Intl.DisplayNames(['en'], {type: 'language'});
    return names.of(code) || names.of(code.split('-')[0]) || code;
  } catch {
    return code;
  }
}

/* ---------- Toast ---------- */
function hideToast() {
  clearTimeout(toastTimer);
  const el = $('#popupToast');
  if (el) el.hidden = true;
}

function showToast(text, {undoLabel = '', onUndo = null} = {}) {
  clearTimeout(toastTimer);
  const box = $('#popupToast');
  const txt = $('#popupToastText');
  const undo = $('#popupToastUndo');
  if (!box || !txt || !undo) return;
  txt.textContent = text;
  if (undoLabel && typeof onUndo === 'function') {
    undo.textContent = undoLabel;
    undo.hidden = false;
    undo.onclick = () => {
      hideToast();
      onUndo();
    };
  } else {
    undo.hidden = true;
    undo.onclick = null;
  }
  box.hidden = false;
  toastTimer = setTimeout(hideToast, 4800);
}

/* ---------- Settings Persistence ---------- */
function flushSettingsNow() {
  clearTimeout(writeTimer);
  writeTimer = null;
  if (!settingsLoaded) return;
  settings = normalizeSettings(settings);
  void persistSettings(settings);
}

function mutateSettings(mutator, {immediate = false} = {}) {
  if (!settingsLoaded) return;
  mutator(settings);
  settings = normalizeSettings(settings);
  if (immediate) {
    flushSettingsNow();
  } else {
    clearTimeout(writeTimer);
    writeTimer = setTimeout(flushSettingsNow, 80);
  }
}

/* ---------- Voice Sample Preview ---------- */
function cleanupVoiceAudio() {
  if (activeVoiceAudio) {
    try { activeVoiceAudio.pause(); activeVoiceAudio.removeAttribute('src'); activeVoiceAudio.load(); } catch {}
    activeVoiceAudio = null;
  }
  if (activeVoiceUrl) {
    try { URL.revokeObjectURL(activeVoiceUrl); } catch {}
    activeVoiceUrl = '';
  }
}

function resetAuditionButtons() {
  if (activeAuditionBtn) {
    activeAuditionBtn.classList.remove('is-playing');
    const slot = activeAuditionBtn.querySelector('.ic-slot');
    if (slot) slot.innerHTML = iconMarkup('play');
    activeAuditionBtn = null;
  }
}

function stopVoiceSample() {
  activeAuditionRun += 1;
  cleanupVoiceAudio();
  resetAuditionButtons();
}

function showHomeVoiceMsg(text, isErr = false) {
  const box = $('#homeVoiceMsg');
  if (!box) return;
  box.textContent = text || '';
  box.hidden = !text;
  box.classList.toggle('is-error', Boolean(text && isErr));
}

async function auditionVoice(triggerBtn) {
  if (activeAuditionBtn === triggerBtn && activeVoiceAudio) {
    stopVoiceSample();
    showHomeVoiceMsg('');
    return;
  }
  stopVoiceSample();
  const runId = ++activeAuditionRun;
  activeAuditionBtn = triggerBtn;
  const slot = triggerBtn?.querySelector('.ic-slot');
  if (slot) slot.innerHTML = iconMarkup('loader', 'icon-svg ob-spin');
  showHomeVoiceMsg(`Loading ${settings.syncVoiceName || 'voice'} sample…`);

  try {
    const res = await requestVoiceAudition(settings);
    if (runId !== activeAuditionRun) {
      URL.revokeObjectURL(res.url);
      return;
    }
    activeVoiceUrl = res.url;
    activeVoiceAudio = new Audio(res.url);
    triggerBtn?.classList.add('is-playing');
    if (slot) slot.innerHTML = iconMarkup('square');
    showHomeVoiceMsg('');

    await new Promise((resolve, reject) => {
      activeVoiceAudio.addEventListener('ended', resolve, {once: true});
      activeVoiceAudio.addEventListener('pause', resolve, {once: true});
      activeVoiceAudio.addEventListener('error', () => reject(new Error('audio_playback_failed')), {once: true});
      activeVoiceAudio.play().catch(reject);
    });
  } catch (err) {
    if (runId !== activeAuditionRun) return;
    const raw = String(err?.message || err);
    const msg = raw === 'groq_key_missing' ? 'Add Groq API key in Settings to preview Orpheus voices.'
      : raw === 'api_key_missing' ? 'Add your Gemini API key in Settings to preview voices.'
        : `Voice sample unavailable (${raw}).`;
    showHomeVoiceMsg(msg, true);
  } finally {
    if (runId === activeAuditionRun) {
      cleanupVoiceAudio();
      resetAuditionButtons();
    }
  }
}

/* ---------- Sub-controllers ---------- */
let studioCtrl = null;
let sessionCtrl = null;
let libraryCtrl = null;
let settingsCtrl = null;

function setupError() {
  if (!bootstrap?.api_key_set) return 'api_key_missing';
  if (settings.consentVersion !== CONSENT_VERSION) return 'consent_required';
  return '';
}

function renderHomeContextualAlert() {
  const banner = $('#homeAlertBanner');
  if (!banner) return;
  const setupErr = setupError();
  const groqErr = !setupErr ? groqReadinessError(settings, bootstrap) : '';
  const hasUpdate = Boolean(updateInfo?.pending);

  let sig = '';
  let title = '';
  let body = '';
  let cta = 'Open';
  let mode = '';
  let isError = false;
  let allowDismiss = true;

  if (lastEngineError) {
    sig = `err:${lastEngineError}`;
    title = 'Capture or translation issue';
    body = COPY[lastEngineError] || lastEngineError;
    cta = 'Retry';
    mode = 'retry';
    isError = true;
  } else if (setupErr) {
    sig = `setup:${setupErr}`;
    title = 'Gemini setup needed';
    body = COPY[setupErr] || 'Configure Gemini API in Settings to start translating.';
    cta = 'Gemini API';
    mode = 'gemini';
    allowDismiss = false;
  } else if (groqErr && exactUnlockDismissed !== groqErr) {
    sig = `groq:${groqErr}`;
    title = groqErr === 'groq_permission_missing' ? 'Site access restricted' : 'Unlock background Precision audio';
    body = COPY[groqErr] || 'Configure Groq Whisper in Settings for Precision audio.';
    cta = groqErr === 'groq_permission_missing' ? 'Manage' : 'Groq API';
    mode = groqErr === 'groq_permission_missing' ? 'perms' : 'groq';
  } else if (hasUpdate) {
    sig = `upd:${updateInfo.pending.version}`;
    title = `Update v${updateInfo.pending.version} ready`;
    body = 'Apply the latest CaptionFlow improvements when ready.';
    cta = 'Update';
    mode = 'update';
  }

  if (!sig || (allowDismiss && dismissedAlertSig === sig)) {
    banner.hidden = true;
    return;
  }

  banner.hidden = false;
  banner.classList.toggle('is-error', isError);
  banner.dataset.sig = sig;
  banner.dataset.mode = mode;
  $('#homeAlertTitle').textContent = title;
  $('#homeAlertBody').textContent = body;
  $('#homeAlertAction').textContent = cta;
  $('#homeAlertDismiss').hidden = !allowDismiss;
}

function renderHome() {
  const mix = outputMix(settings);

  // Status badge + genuine live playback-driven UI animations (disabled when idle or connecting)
  document.body.classList.toggle('is-playback-running', Boolean(isActive && !isConnecting));
  const dot = $('#homeStatusDot');
  const txt = $('#homeStatusText');
  const st = isConnecting ? 'connecting' : isActive ? (lastEngineError ? 'error' : 'active') : 'ready';
  if (dot) {
    dot.className = `ob-status-dot ${st}${isActive ? ' active-pulse' : ''}`;
  }
  if (txt) {
    const nextStatusText = isConnecting
      ? COPY.connecting
      : isActive
        ? (lastEngineError ? COPY.error : (engineStatus === 'offline-cached' ? COPY.offlineCached : COPY.connected))
        : COPY.ready;
    if (txt.textContent !== nextStatusText) {
      txt.textContent = nextStatusText;
      if (txt.dataset.prevInit) triggerMetricBump($('#homeStatusBadge'));
      txt.dataset.prevInit = '1';
    }
  }

  // Languages
  const srcBtn = $('#sourceLangBtn');
  const srcLbl = $('#sourceLangLabel');
  const manualSrc = normalizeSourceLanguage(settings.sourceLanguage);
  if (srcLbl) {
    if (manualSrc !== 'auto') {
      srcLbl.textContent = languageName(manualSrc);
      if (srcBtn) srcBtn.title = `Manual source language: ${languageName(manualSrc)} (${manualSrc})`;
    } else {
      const d = String(detectedSourceCode || '').trim().toUpperCase();
      srcLbl.textContent = d && d !== 'AUTO' ? `Auto (${d})` : 'Auto-detect';
      if (srcBtn) srcBtn.title = 'Spoken source language (Auto-detect by default)';
    }
  }
  const tgtLbl = $('#targetLangLabel');
  if (tgtLbl) tgtLbl.textContent = languageName(settings.targetLanguage || 'en');

  // Primary Start/Stop CTA
  const ctaBtn = $('#primaryActionBtn');
  const ctaIcon = $('#primaryActionIcon');
  const ctaLbl = $('#primaryActionLabel');
  if (ctaBtn && ctaIcon && ctaLbl) {
    const setupErrCode = !isActive ? setupError() : '';
    const blocked = Boolean(setupErrCode);
    ctaBtn.disabled = blocked || isConnecting;
    ctaBtn.title = blocked ? (COPY[setupErrCode] || 'Configure Gemini API in Settings first') : '';
    ctaBtn.classList.toggle('is-stop', isActive);
    const wantText = isConnecting ? 'Connecting…' : isActive ? 'Stop translating' : 'Translate this video';
    const curNorm = String(ctaLbl.textContent || '').replace(/\u00a0/g, ' ').trim();
    if (isConnecting) {
      ctaIcon.innerHTML = iconMarkup('loader', 'icon-svg ob-spin');
    } else if (isActive) {
      ctaIcon.innerHTML = iconMarkup('square');
    } else {
      ctaIcon.innerHTML = iconMarkup('play');
    }
    if (curNorm !== wantText) {
      ctaLbl.textContent = wantText;
      silkCtrl?.refresh?.();
    }
  }

  // Exact Mode toggle & shared steady visual state (never triggers burst/sound on restore)
  const exactOn = settings.exactPrepEnabled !== false;
  setSwitch($('#homeExactSwitch'), exactOn);
  $('.exact-card')?.classList.toggle('is-exact-on', exactOn);

  // Playback 2x2 independent switches + output count + semantic cell states
  setSwitch($('#mixOriginalAudio'), mix.originalAudioEnabled);
  setSwitch($('#mixDubAudio'), mix.dubAudioEnabled);
  setSwitch($('#mixOriginalCaptions'), mix.sourceSubtitlesEnabled);
  setSwitch($('#mixTranslatedCaptions'), mix.translatedSubtitlesEnabled);

  $('#mixOriginalAudio')?.closest('.play-cell')?.classList.toggle('is-muted', !mix.originalAudioEnabled);
  $('#mixOriginalAudio')?.closest('.play-cell')?.classList.toggle('is-on', mix.originalAudioEnabled);
  $('#mixDubAudio')?.closest('.play-cell')?.classList.toggle('is-on', mix.dubAudioEnabled);
  $('#mixOriginalCaptions')?.closest('.play-cell')?.classList.toggle('is-on', mix.sourceSubtitlesEnabled);
  $('#mixTranslatedCaptions')?.closest('.play-cell')?.classList.toggle('is-on', mix.translatedSubtitlesEnabled);

  const countOn = [
    mix.originalAudioEnabled,
    mix.dubAudioEnabled,
    mix.sourceSubtitlesEnabled,
    mix.translatedSubtitlesEnabled
  ].filter(Boolean).length;
  const countEl = $('#outputsActiveText');
  if (countEl) {
    const nextCountText = `${countOn} of 4 outputs active`;
    if (countEl.textContent !== nextCountText) {
      countEl.textContent = nextCountText;
      if (countEl.dataset.prevInit) triggerMetricBump(countEl);
      countEl.dataset.prevInit = '1';
    }
  }

  const voiceLbl = $('#homeVoiceLabel');
  if (voiceLbl) voiceLbl.textContent = settings.syncVoiceName || 'Kore';

  renderHomeContextualAlert();
  typoCtrl?.refresh();
}

function triggerMetricBump(el) {
  if (!el) return;
  el.classList.remove('lingo-metric-bump');
  void el.offsetWidth;
  el.classList.add('lingo-metric-bump');
}

function triggerDubBurst() {
  const cell = $('#mixDubAudio')?.closest('.play-cell');
  if (!cell) return;
  clearTimeout(dubBurstTimer);
  cell.classList.remove('is-dub-burst');
  void cell.offsetWidth;
  cell.classList.add('is-dub-burst');
  dubBurstTimer = setTimeout(() => cell.classList.remove('is-dub-burst'), 520);
}

function syncAllViews() {
  renderHome();
  studioCtrl?.refreshAll();
  sessionCtrl?.syncQuickOutputs();
  sessionCtrl?.syncTimingControls();
  settingsCtrl?.render();
  motionCtrl?.refresh();
  typoCtrl?.refresh();
}

function triggerLangDirShift() {
  const dirIcon = $('.lang-dir-icon');
  if (!dirIcon) return;
  clearTimeout(langDirShiftTimer);
  dirIcon.classList.remove('is-shifting');
  void dirIcon.offsetWidth;
  dirIcon.classList.add('is-shifting');
  langDirShiftTimer = setTimeout(() => {
    dirIcon.classList.remove('is-shifting');
  }, 240);
}

function triggerExactBurst() {
  clearTimeout(exactBurstTimer);
  const badges = [...document.querySelectorAll('.exact-badge')];
  for (const badge of badges) {
    badge.classList.remove('is-exact-burst');
  }
  if (badges[0]) void badges[0].offsetWidth;
  for (const badge of badges) {
    badge.classList.add('is-exact-burst');
  }
  exactBurstTimer = setTimeout(() => {
    for (const badge of document.querySelectorAll('.exact-badge')) {
      badge.classList.remove('is-exact-burst');
    }
  }, 1620);
}

async function applyExactModeToggle(next, {userInitiated = false} = {}) {
  if (exactToggleBusy) return false;
  const prev = settings.exactPrepEnabled !== false;
  if (prev === next) return true;
  exactToggleBusy = true;

  mutateSettings((s) => { s.exactPrepEnabled = next; }, {immediate: true});
  syncAllViews();

  if (userInitiated && !prev && next) {
    triggerExactBurst();
    void playUiSound('exactOn', {userInitiated: true});
  } else if (userInitiated && prev && !next) {
    clearTimeout(exactBurstTimer);
    document.querySelectorAll('.exact-badge').forEach((b) => b.classList.remove('is-exact-burst'));
    soundMgr?.stop();
  }

  try {
    const res = await toggleExactPrep(next);
    if (res && res.ok === false) {
      throw new Error(res.error || 'exact_toggle_failed');
    }
    return true;
  } catch (err) {
    // Honest rollback if background state toggle failed
    clearTimeout(exactBurstTimer);
    document.querySelectorAll('.exact-badge').forEach((b) => b.classList.remove('is-exact-burst'));
    soundMgr?.stop();
    mutateSettings((s) => { s.exactPrepEnabled = prev; }, {immediate: true});
    syncAllViews();
    showToast(err?.message ? `Could not update Precision Mode (${err.message})` : 'Could not update Precision Mode');
    return false;
  } finally {
    exactToggleBusy = false;
  }
}

/* ---------- Navigation & Bottom Dock ---------- */
function navigateTo(route, {
  studioTab,
  sessionSubtab,
  settingsSubpage,
  settingsApiTab,
  restoreFocus = false,
  triggerId = '',
  userInitiated = false
} = {}) {
  const fromRoute = currentRoute;
  if (route === 'studio' && fromRoute !== 'studio') {
    previousNonStudioRoute = fromRoute;
    if (triggerId) lastStudioTriggerId = triggerId;
  }
  stopVoiceSample();
  currentRoute = route;

  const views = {
    home: $('#viewHome'),
    session: $('#viewSession'),
    studio: $('#viewStudio'),
    library: $('#viewLibrary'),
    settings: $('#viewSettings')
  };

  let sharedTriggerEl = null;
  let originMode = '';
  if (route === 'studio' && fromRoute === 'home') {
    const isGallery = lastStudioTriggerId === 'seeAllLooksBtn';
    originMode = isGallery ? 'gallery' : '';
    sharedTriggerEl = isGallery
      ? ($('#homeLookGrid') || $('#seeAllLooksBtn'))
      : (document.getElementById(lastStudioTriggerId) || $('#shortcutStudioBtn'));
  } else if (fromRoute === 'studio' && route === 'home') {
    const isGallery = lastStudioTriggerId === 'seeAllLooksBtn';
    originMode = isGallery ? 'gallery' : '';
    sharedTriggerEl = isGallery
      ? ($('#homeLookGrid') || $('#seeAllLooksBtn'))
      : (document.getElementById(lastStudioTriggerId) || $('#shortcutStudioBtn'));
  } else if (route === 'studio' && fromRoute === 'settings') {
    sharedTriggerEl = $('#setRowStudio');
  } else if (fromRoute === 'studio' && route === 'settings') {
    sharedTriggerEl = $('#setRowStudio');
  } else if (route === 'library' && fromRoute === 'home') {
    sharedTriggerEl = $('#shortcutLibraryBtn');
  } else if (fromRoute === 'library' && route === 'home') {
    sharedTriggerEl = $('#shortcutLibraryBtn');
  }

  let restoreFocusEl = null;
  if (restoreFocus && fromRoute === 'studio' && route === 'home') {
    restoreFocusEl = document.getElementById(lastStudioTriggerId) || $('#shortcutStudioBtn');
  } else if (restoreFocus && fromRoute === 'library' && route === 'home') {
    restoreFocusEl = $('#shortcutLibraryBtn');
  } else if (restoreFocus && route === 'settings') {
    restoreFocusEl = $('#setRowStudio');
  }

  const updateShellAndLifecycle = () => {
    if (!$('#modalBackdrop')?.hidden) closeModals({immediate: true});
    // Update bottom dock indicator (Home=0, Session=1, Settings=2; Studio/Library leave Home neutral)
    const dockIdx = route === 'session' ? 1 : route === 'settings' ? 2 : 0;
    const dock = $('#bottomDock');
    if (dock) dock.dataset.activeIdx = String(dockIdx);
    document.querySelectorAll('.dock-item').forEach((btn, i) => {
      const on = i === dockIdx && route !== 'studio' && route !== 'library';
      btn.classList.toggle('active', on);
      if (on) btn.setAttribute('aria-current', 'page');
      else btn.removeAttribute('aria-current');
    });
    transitionEng?.syncFloatingCapsule?.(dock, {immediate: document.body.classList.contains('no-hydration-anim')});

    if (route === 'studio') {
      studioCtrl?.setVisible(true);
      if (studioTab) studioCtrl?.switchTab(studioTab, {animate: false});
    } else {
      studioCtrl?.setVisible(false);
    }

    if (route === 'library') {
      void libraryCtrl?.open();
    }

    if (route === 'session') {
      if (sessionSubtab) sessionCtrl?.switchSubtab(sessionSubtab, {animate: false});
      sessionCtrl?.startPolling();
    } else {
      sessionCtrl?.stopPolling();
    }

    if (route === 'settings') {
      settingsCtrl?.openSubpage(settingsSubpage || 'root', {apiTab: settingsApiTab, animate: false});
    }

    if (route !== fromRoute) {
      transitionEng?.pulseHeaderReveal(views[route]?.querySelector('.top-header, .route-header'));
    }
    motionCtrl?.refresh();
    typoCtrl?.refresh();
  };

  if (transitionEng) {
    transitionEng.transitionRoute({
      fromRoute,
      toRoute: route,
      views,
      sharedTriggerEl,
      originMode,
      restoreFocusEl,
      onAfterSwap: updateShellAndLifecycle
    });
  } else {
    Object.entries(views).forEach(([name, el]) => {
      if (el) el.hidden = name !== route;
    });
    updateShellAndLifecycle();
    const scroller = $('#popupMain');
    if (scroller) scroller.scrollTop = 0;
    if (restoreFocusEl) requestAnimationFrame(() => restoreFocusEl.focus());
  }
}

/* ---------- Accessible Modals & Dropdowns (Reverse Silk Unfold) ---------- */
function openBackdropModal(modalId, {origin = 'top center'} = {}) {
  modalCloseToken += 1;
  lastFocusedBeforeModal = document.activeElement;
  const backdrop = $('#modalBackdrop');
  if (backdrop) {
    backdrop.classList.remove('is-folding');
    backdrop.hidden = false;
  }
  let activeModal = null;
  ['#langModal', '#voiceModal', '#confirmModal'].forEach((id) => {
    const el = $(id);
    if (el) {
      const show = id === modalId;
      if (show) {
        activeModal = el;
      } else {
        delete el.dataset.silkFolding;
        el.hidden = true;
      }
    }
  });
  silkCtrl?.unfold(activeModal, {origin});
  silkCtrl?.refresh();
  motionCtrl?.refresh();
}

function closeModals({immediate = false} = {}) {
  const token = ++modalCloseToken;
  const backdrop = $('#modalBackdrop');
  const openModal = ['#langModal', '#voiceModal', '#confirmModal']
    .map((id) => $(id))
    .find((el) => el && !el.hidden);

  document.querySelectorAll('.lang-pill.is-open, .voice-chip.is-open').forEach((btn) => {
    btn.classList.remove('is-open');
    btn.setAttribute('aria-expanded', 'false');
  });
  activeConfirmCallback = null;
  const focusBack = lastFocusedBeforeModal;
  lastFocusedBeforeModal = null;
  if (focusBack && typeof focusBack.focus === 'function') {
    focusBack.focus();
  }

  const finalizeHide = () => {
    if (token !== modalCloseToken) return;
    if (backdrop) {
      backdrop.classList.remove('is-folding');
      backdrop.hidden = true;
    }
    ['#langModal', '#voiceModal', '#confirmModal'].forEach((id) => {
      const el = $(id);
      if (el) {
        delete el.dataset.silkFolding;
        el.hidden = true;
      }
    });
    motionCtrl?.refresh();
  };

  if (immediate || !openModal || !silkCtrl?.fold) {
    finalizeHide();
    return;
  }

  if (backdrop) backdrop.classList.add('is-folding');
  silkCtrl.fold(openModal, (completed) => {
    if (completed !== false) finalizeHide();
  });
}

function escapeHtmlText(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function wireListboxNavigation(searchEl, listEl) {
  const move = (delta) => {
    const opts = [...listEl.querySelectorAll('.modal-option:not(:disabled)')];
    if (!opts.length) return;
    const idx = opts.indexOf(document.activeElement);
    const nextIdx = idx === -1 ? (delta > 0 ? 0 : opts.length - 1) : (idx + delta + opts.length) % opts.length;
    opts[nextIdx]?.focus();
  };
  if (searchEl) {
    searchEl.onkeydown = (e) => {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        move(1);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        move(-1);
      } else if (e.key === 'Enter') {
        const firstOpt = listEl.querySelector('.modal-option:not(:disabled)');
        if (firstOpt) {
          e.preventDefault();
          firstOpt.click();
        }
      }
    };
  }
  listEl.onkeydown = (e) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      move(1);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (document.activeElement === listEl.querySelector('.modal-option:not(:disabled)') && searchEl) {
        searchEl.focus();
      } else {
        move(-1);
      }
    }
  };
}

function openLangPicker({mode = 'target', triggerEl = null} = {}) {
  const isSource = mode === 'source';
  const catalog = getSourceLanguageCatalog();
  const catalogByCode = new Map(catalog.map((item) => [item.code, item]));
  const langs = isSource
    ? catalog
    : (Array.isArray(bootstrap?.languages) && bootstrap.languages.length ? bootstrap.languages : LANGUAGES)
      .map((code) => catalogByCode.get(code) || {
        code,
        englishName: languageName(code),
        nativeName: languageName(code),
        aliases: [],
        geminiSupported: true,
        whisperSupported: true,
        unsupportedReason: ''
      });

  const searchEl = $('#langSearchInput');
  const listEl = $('#langModalList');
  const titleEl = $('#langModalTitle');
  const noteEl = $('#langModalNote');
  if (!listEl) return;

  const activeTrigger = triggerEl || $(isSource ? '#sourceLangBtn' : '#targetLangBtn');
  if (activeTrigger) {
    activeTrigger.classList.add('is-open');
    activeTrigger.setAttribute('aria-expanded', 'true');
  }
  if (titleEl) titleEl.textContent = isSource ? 'Select Source Language' : 'Select Target Language';
  listEl.setAttribute('aria-label', isSource ? 'Source languages' : 'Target languages');

  const currentCode = isSource ? normalizeSourceLanguage(settings.sourceLanguage) : (settings.targetLanguage || 'en');
  const currentMeta = catalogByCode.get(currentCode);
  if (noteEl) {
    if (isSource) {
      noteEl.hidden = false;
      noteEl.textContent = currentMeta?.unsupportedReason
        ? currentMeta.unsupportedReason
        : 'Auto-detect is default. Manual override locks speech hints & Precision cache for that language.';
    } else {
      noteEl.hidden = true;
      noteEl.textContent = '';
    }
  }

  const renderList = () => {
    const q = String(searchEl?.value || '').trim().toLowerCase();
    const filtered = q ? langs.filter((item) => {
      if (item.code.toLowerCase().includes(q)) return true;
      if (item.englishName.toLowerCase().includes(q)) return true;
      if (item.nativeName.toLowerCase().includes(q)) return true;
      return item.aliases.some((alias) => alias.toLowerCase().includes(q));
    }) : langs;

    if (!filtered.length) {
      const box = document.createElement('div');
      box.className = 'modal-empty';
      const p = document.createElement('p');
      p.textContent = isSource
        ? explainUnsupportedSourceQuery(q)
        : `No target language matching "${String(searchEl?.value || '').trim().slice(0, 40)}" is available in Gemini translation.`;
      box.appendChild(p);
      if (isSource) {
        const resetBtn = document.createElement('button');
        resetBtn.type = 'button';
        resetBtn.className = 'ob-pill-glass compact-sec';
        resetBtn.textContent = 'Use Auto-detect';
        resetBtn.addEventListener('click', () => {
          mutateSettings((s) => { s.sourceLanguage = 'auto'; }, {immediate: true});
          syncAllViews();
          closeModals();
          showToast(isActive ? 'Source: Auto-detect · Updating active translation…' : 'Source: Auto-detect');
        });
        box.appendChild(resetBtn);
      }
      listEl.replaceChildren(box);
      return;
    }

    listEl.replaceChildren(...filtered.map((item) => {
      const selected = item.code === currentCode;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `modal-option${selected ? ' selected' : ''}`;
      btn.setAttribute('role', 'option');
      btn.setAttribute('aria-selected', String(selected));
      if (item.unsupportedReason) btn.title = item.unsupportedReason;
      const showNative = item.nativeName && item.nativeName.toLowerCase() !== item.englishName.toLowerCase();
      const whisperTag = isSource && !item.whisperSupported
        ? '<span class="modal-warn-pill" title="Supported by Live Gemini; Groq Whisper falls back to Auto-detect">Whisper auto</span>'
        : '';
      btn.innerHTML = `
        <span class="modal-option-main">
          <span class="modal-option-title">${escapeHtmlText(item.englishName)}</span>
          ${showNative ? `<span class="modal-option-native" dir="auto">${escapeHtmlText(item.nativeName)}</span>` : ''}
        </span>
        <span class="modal-option-meta">
          ${whisperTag}
          <span class="modal-code-pill">${escapeHtmlText(item.code.toUpperCase())}</span>
          ${selected ? `<span class="modal-option-check">${iconMarkup('check')}</span>` : ''}
        </span>
      `;
      btn.addEventListener('click', () => {
        if (isSource) {
          const prev = normalizeSourceLanguage(settings.sourceLanguage);
          mutateSettings((s) => { s.sourceLanguage = item.code; }, {immediate: true});
          syncAllViews();
          closeModals();
          if (prev !== item.code) triggerLangDirShift();
          if (prev !== item.code && isActive) {
            showToast(`Source: ${item.englishName} · Updating live & exact pipeline…`);
          } else if (item.unsupportedReason) {
            showToast(`Source: ${item.englishName} (Whisper uses Auto-detect)`);
          } else {
            showToast(`Source language: ${item.englishName}`);
          }
        } else {
          const prevTarget = settings.targetLanguage || 'en';
          mutateSettings((s) => { s.targetLanguage = item.code; }, {immediate: true});
          syncAllViews();
          closeModals();
          if (prevTarget !== item.code) triggerLangDirShift();
          showToast(isActive ? `Output: ${item.englishName} · Updating active session…` : `Output language: ${item.englishName}`);
        }
      });
      return btn;
    }));
  };

  if (searchEl) {
    searchEl.value = '';
    searchEl.oninput = renderList;
  }
  wireListboxNavigation(searchEl, listEl);
  renderList();
  openBackdropModal('#langModal', {origin: 'top center'});
  requestAnimationFrame(() => searchEl?.focus());
}

function openVoicePicker() {
  const listEl = $('#voiceModalList');
  if (!listEl) return;
  let filter = 'all';
  const voiceTrigger = $('#homeVoiceBtn');
  if (voiceTrigger) {
    voiceTrigger.classList.add('is-open');
    voiceTrigger.setAttribute('aria-expanded', 'true');
  }

  const renderList = () => {
    const rows = [];
    for (const grp of VOICE_CATALOG) {
      const isOrph = grp.engine === GROQ_VOICE_MODEL;
      if (filter === 'orpheus' && !isOrph) continue;
      if (filter === 'gemini' && isOrph) continue;
      for (const v of grp.voices) {
        const selected = v.id === settings.syncVoiceName;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `modal-option${selected ? ' selected' : ''}`;
        btn.setAttribute('role', 'option');
        btn.setAttribute('aria-selected', String(selected));
        btn.innerHTML = `<span>${v.label}</span><small>${isOrph ? 'Orpheus' : 'Gemini'}</small>`;
        btn.addEventListener('click', () => {
          const voiceIsOrph = ORPHEUS_SET.has(v.id.toLowerCase());
          mutateSettings((s) => {
            s.syncVoiceName = v.id;
            s.syncVoiceModel = voiceIsOrph ? GROQ_VOICE_MODEL
              : (s.syncVoiceModel === GROQ_VOICE_MODEL ? 'gemini-3.8-flash-tts' : (s.syncVoiceModel || 'gemini-3.8-flash-tts'));
          }, {immediate: true});
          syncAllViews();
          closeModals();
        });
        rows.push(btn);
      }
    }
    listEl.replaceChildren(...rows);
  };

  document.querySelectorAll('#voiceFilterTabs [data-vfilter]').forEach((tab) => {
    tab.classList.toggle('active', tab.dataset.vfilter === 'all');
    tab.setAttribute('aria-selected', String(tab.dataset.vfilter === 'all'));
    tab.onclick = () => {
      filter = tab.dataset.vfilter;
      document.querySelectorAll('#voiceFilterTabs [data-vfilter]').forEach((t) => {
        t.classList.toggle('active', t === tab);
        t.setAttribute('aria-selected', String(t === tab));
      });
      transitionEng?.syncFloatingCapsule($('#voiceFilterTabs'), {immediate: false});
      renderList();
    };
  });

  renderList();
  openBackdropModal('#voiceModal', {origin: 'bottom center'});
  transitionEng?.syncFloatingCapsule($('#voiceFilterTabs'), {immediate: true});
  requestAnimationFrame(() => listEl.querySelector('.modal-option')?.focus());
}

function openConfirmDialog({title, body, showOptions = false, confirmText = 'Confirm', onConfirm}) {
  $('#confirmTitle').textContent = title || 'Confirm';
  $('#confirmBody').textContent = body || '';
  const opts = $('#confirmOptions');
  if (opts) opts.hidden = !showOptions;
  if ($('#confirmAlsoCache')) $('#confirmAlsoCache').checked = false;
  if ($('#confirmAlsoKeys')) $('#confirmAlsoKeys').checked = false;
  $('#confirmProceedBtn').textContent = confirmText;
  activeConfirmCallback = onConfirm;
  openBackdropModal('#confirmModal');
  requestAnimationFrame(() => $('#confirmProceedBtn')?.focus());
}

/* ---------- Engine State Polling ---------- */
let engineViewSig = '';
async function refreshEngineState() {
  const st = await fetchEngineState();
  if (!st) return;
  const nextActive = Boolean(st.active);
  const nextStatus = st.status || 'idle';
  const nextError = st.error || '';
  const nextDetected = st.sourceLanguage || st.detectedSourceLanguage || '';
  const sig = `${nextActive}|${nextStatus}|${nextError}|${nextDetected}|${isConnecting ? 1 : 0}`;
  if (sig === engineViewSig) return;
  engineViewSig = sig;
  isActive = nextActive;
  engineStatus = nextStatus;
  lastEngineError = nextError;
  detectedSourceCode = nextDetected;
  renderHome();
}

/* ---------- Wire Primary Shell & Events ---------- */
function bindHomeAndShell() {
  // Bottom Dock
  $('#dockHomeBtn')?.addEventListener('click', () => navigateTo('home', {userInitiated: true}));
  $('#dockSessionBtn')?.addEventListener('click', () => navigateTo('session', {userInitiated: true}));
  $('#dockSettingsBtn')?.addEventListener('click', () => navigateTo('settings', {settingsSubpage: 'root', userInitiated: true}));

  // Shortcut Nav
  $('#shortcutStudioBtn')?.addEventListener('click', () => navigateTo('studio', {studioTab: 'look', triggerId: 'shortcutStudioBtn', userInitiated: true}));
  $('#shortcutLibraryBtn')?.addEventListener('click', () => navigateTo('library', {userInitiated: true}));
  $('#libraryBackBtn')?.addEventListener('click', () => navigateTo('home', {restoreFocus: true, userInitiated: true}));
  $('#seeAllLooksBtn')?.addEventListener('click', () => navigateTo('studio', {studioTab: 'look', triggerId: 'seeAllLooksBtn', userInitiated: true}));
  $('#footerPrivacyBtn')?.addEventListener('click', () => navigateTo('settings', {settingsSubpage: 'privacy', userInitiated: true}));
  $('#studioBackBtn')?.addEventListener('click', () => navigateTo(previousNonStudioRoute === 'settings' ? 'settings' : 'home', {restoreFocus: true, userInitiated: true}));

  // Exact Mode Switch & Accessible Info Popover/Guide
  $('#homeExactSwitch')?.addEventListener('click', async () => {
    const next = !(settings.exactPrepEnabled !== false);
    await applyExactModeToggle(next, {userInitiated: true});
  });

  const tipWrap = $('#exactTooltipWrap');
  $('#exactInfoBtn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    openExtensionTab('exact-guide.html');
  });
  $('#exactGuideLinkBtn')?.addEventListener('click', () => openExtensionTab('exact-guide.html'));
  document.addEventListener('click', (e) => {
    if (tipWrap && !tipWrap.contains(e.target)) tipWrap.classList.remove('is-open');
  });

  // Language Pickers (Source + Target)
  $('#targetLangBtn')?.addEventListener('click', () => openLangPicker({mode: 'target', triggerEl: $('#targetLangBtn')}));
  $('#sourceLangBtn')?.addEventListener('click', () => openLangPicker({mode: 'source', triggerEl: $('#sourceLangBtn')}));

  // Primary Start/Stop Action (never allows duplicate requests)
  $('#primaryActionBtn')?.addEventListener('click', async () => {
    if (isConnecting) return;
    lastEngineError = '';
    flushSettingsNow();
    if (!isActive) {
      isConnecting = true;
      renderHome();
      const res = await startTranslation(settings).catch((e) => ({ok: false, error: e.message}));
      isConnecting = false;
      if (!res?.ok) lastEngineError = res?.error || 'capture_failed';
    } else {
      isConnecting = true;
      renderHome();
      const res = await stopTranslation().catch((e) => ({ok: false, error: e.message}));
      isConnecting = false;
      if (!res?.ok) lastEngineError = res?.error || 'error';
      else showToast('Session stopped');
    }
    await refreshEngineState();
  });

  // Home Alert Banner CTA & Dismiss
  $('#homeAlertAction')?.addEventListener('click', async () => {
    const mode = $('#homeAlertBanner')?.dataset.mode;
    if (mode === 'gemini') navigateTo('settings', {settingsSubpage: 'api', settingsApiTab: 'gemini'});
    else if (mode === 'groq') navigateTo('settings', {settingsSubpage: 'api', settingsApiTab: 'groq'});
    else if (mode === 'perms') openExtensionPermissionsPage();
    else if (mode === 'retry') $('#primaryActionBtn')?.click();
    else if (mode === 'update') {
      const res = await applyExtensionUpdate().catch(() => null);
      if (!res?.ok && res?.error) showToast(COPY[res.error] || res.error);
    }
  });
  $('#homeAlertDismiss')?.addEventListener('click', async () => {
    const sig = $('#homeAlertBanner')?.dataset.sig || '';
    dismissedAlertSig = sig;
    if (sig.startsWith('groq:')) {
      exactUnlockDismissed = sig.slice(5);
      await chrome.storage.local.set({exactUnlockDismissed}).catch(() => {});
    } else if (sig.startsWith('upd:')) {
      await dismissExtensionUpdate();
      updateInfo = {...updateInfo, pending: null};
    }
    renderHomeContextualAlert();
  });

  // Playback 2x2 Independent Output Toggles (silent per Project Silk)
  const bindOutputToggle = (id, key) => {
    document.getElementById(id)?.addEventListener('click', () => {
      let turnedOn = false;
      mutateSettings((s) => {
        const cur = outputMix(s);
        turnedOn = !cur[key];
        Object.assign(s, updateOutputMix(s, {[key]: turnedOn}));
      }, {immediate: true});
      if (key === 'dubAudioEnabled' && turnedOn) triggerDubBurst();
      syncAllViews();
    });
  };
  bindOutputToggle('mixOriginalAudio', 'originalAudioEnabled');
  bindOutputToggle('mixDubAudio', 'dubAudioEnabled');
  bindOutputToggle('mixOriginalCaptions', 'sourceSubtitlesEnabled');
  bindOutputToggle('mixTranslatedCaptions', 'translatedSubtitlesEnabled');

  // Inline Voice Picker & Sample Preview (always accessible)
  $('#homeVoiceBtn')?.addEventListener('click', openVoicePicker);
  $('#homeVoiceSampleBtn')?.addEventListener('click', () => void auditionVoice($('#homeVoiceSampleBtn')));

  // Modals Close & Confirm
  document.querySelectorAll('[data-close-modal]').forEach((b) => b.addEventListener('click', closeModals));
  $('#modalBackdrop')?.addEventListener('click', (e) => {
    if (e.target === $('#modalBackdrop')) closeModals();
  });
  $('#confirmProceedBtn')?.addEventListener('click', async () => {
    const cb = activeConfirmCallback;
    const clearCache = Boolean($('#confirmAlsoCache')?.checked);
    const clearKeys = Boolean($('#confirmAlsoKeys')?.checked);
    closeModals();
    if (cb) await cb({clearCache, clearKeys});
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (!$('#modalBackdrop').hidden) {
        e.preventDefault();
        closeModals();
        return;
      }
      if (tipWrap?.classList.contains('is-open')) {
        tipWrap.classList.remove('is-open');
        return;
      }
      if (currentRoute === 'studio') {
        navigateTo(previousNonStudioRoute === 'settings' ? 'settings' : 'home', {restoreFocus: true});
      } else if (currentRoute === 'library') {
        navigateTo('home', {restoreFocus: true});
      } else if (currentRoute === 'settings' && !settingsCtrl?.isAtRoot()) {
        settingsCtrl.openSubpage('root');
      }
    }
  });
}

/* ---------- Boot Sequence ---------- */
(async () => {
  stampIcons();
  motionCtrl = initLiquidGlassMotion();
  typoCtrl = initTypographyEngine();
  soundMgr = createUiSoundManager();
  silkCtrl = createSilkControls({scrollerEl: $('#popupMain')});
  transitionEng = createTransitionEngine({
    shellEl: $('#popupShell'),
    scrollerEl: $('#popupMain')
  });
  bindHomeAndShell();

  const data = await loadBootstrapState();
  bootstrap = data.bootstrap;
  settings = data.settings;
  exactUnlockDismissed = data.exactUnlockDismissed;
  settingsLoaded = true;

  studioCtrl = createStudioController({
    getSettings: () => settings,
    mutateSettings,
    onShowToast: showToast,
    onSetSwitch: setSwitch,
    onTabTransition: (pane, opts) => transitionEng?.transitionTabPane(pane, opts),
    onRefreshMotion: () => { motionCtrl?.refresh(); typoCtrl?.refresh(); silkCtrl?.refresh(); }
  });

  sessionCtrl = createSessionController({
    getSettings: () => settings,
    mutateSettings,
    onSetSwitch: setSwitch,
    onShowToast: showToast,
    onConfirm: openConfirmDialog,
    onNavigateSettingsApi: (tab) => navigateTo('settings', {settingsSubpage: 'api', settingsApiTab: tab, userInitiated: true}),
    onSyncAllViews: syncAllViews,
    onTabTransition: (pane, opts) => transitionEng?.transitionTabPane(pane, opts),
    onRefreshMotion: () => { motionCtrl?.refresh(); typoCtrl?.refresh(); silkCtrl?.refresh(); }
  });

  libraryCtrl = createLibraryController({
    getExactEngineRefs,
    getSettings: () => settings,
    mutateSettings,
    languageName,
    onSetSwitch: setSwitch,
    onShowToast: showToast,
    onConfirm: openConfirmDialog,
    onSyncAllViews: syncAllViews,
    onTabTransition: (pane, opts) => transitionEng?.transitionTabPane(pane, opts),
    onRefreshMotion: () => { motionCtrl?.refresh(); typoCtrl?.refresh(); silkCtrl?.refresh(); }
  });

  settingsCtrl = createSettingsController({
    getBootstrap: () => bootstrap,
    setBootstrap: (next) => { bootstrap = next; },
    getSettings: () => settings,
    mutateSettings,
    getCacheCount: () => sessionCtrl?.getCacheCount() || 0,
    onSetSwitch: setSwitch,
    onShowToast: showToast,
    onConfirm: openConfirmDialog,
    onOpenLangModal: openLangPicker,
    onOpenVoiceModal: openVoicePicker,
    onNavigateStudio: (tab) => navigateTo('studio', {studioTab: tab, userInitiated: true}),
    onNavigateSession: (subtab) => navigateTo('session', {sessionSubtab: subtab, userInitiated: true}),
    onAuditionVoice: auditionVoice,
    onResetAllConfirmed: async ({clearCache, clearKeys}) => {
      settings = normalizeSettings({...DEFAULT_SETTINGS, consentVersion: clearKeys ? 0 : settings.consentVersion, groqAudioConsentVersion: clearKeys ? 0 : settings.groqAudioConsentVersion});
      flushSettingsNow();
      if (clearKeys) {
        await clearGeminiKey().catch(() => {});
        await clearGroqKey().catch(() => {});
        if (bootstrap) bootstrap = {...bootstrap, api_key_set: false, groq_api_key_set: false};
      }
      if (clearCache) {
        const {cache} = getExactEngineRefs();
        if (cache?.clear) await cache.clear().catch(() => {});
        else if (cache?.list && cache?.delete) {
          for (const item of await cache.list().catch(() => [])) await cache.delete(item.key).catch(() => {});
        }
      }
      syncAllViews();
      await sessionCtrl?.refreshCacheList();
      showToast('CaptionFlow restored to defaults');
    },
    onSyncAllViews: syncAllViews,
    onToggleExactMode: (next, opts) => applyExactModeToggle(next, opts),
    onSubpageTransition: (pane, opts) => transitionEng?.transitionSubpane(pane, opts),
    onTabTransition: (pane, opts) => transitionEng?.transitionTabPane(pane, opts),
    onRefreshMotion: () => { motionCtrl?.refresh(); typoCtrl?.refresh(); silkCtrl?.refresh(); },
    languageLabelFn: languageName
  });

  syncAllViews();
  transitionEng?.syncAllFloatingCapsules(document, {immediate: true});
  void sessionCtrl?.refreshCacheList();
  void libraryCtrl?.refreshBadge();

  window.addEventListener('resize', () => {
    transitionEng?.syncAllFloatingCapsules(document, {immediate: true});
  }, {passive: true});

  // Remove initial hydration suppression after first clean paint so switches never animate on open
  requestAnimationFrame(() => {
    requestAnimationFrame(() => document.body.classList.remove('no-hydration-anim'));
  });

  await refreshEngineState();
  const upd = await fetchUpdateStatus(false);
  if (upd?.ok) updateInfo = upd.status;
  renderHomeContextualAlert();

  statePollTimer = setInterval(refreshEngineState, 850);
  chrome.runtime?.onMessage?.addListener?.((msg) => {
    if (msg?.type === 'state' || msg?.type === 'lingo-state') void refreshEngineState();
  });
})().catch((err) => {
  lastEngineError = err?.message || 'bootstrap_failed';
  renderHome();
});

window.addEventListener('pagehide', () => {
  clearInterval(statePollTimer);
  clearTimeout(toastTimer);
  clearTimeout(exactBurstTimer);
  clearTimeout(dubBurstTimer);
  clearTimeout(langDirShiftTimer);
  motionCtrl?.destroy();
  typoCtrl?.destroy();
  transitionEng?.destroy();
  soundMgr?.destroy();
  sessionCtrl?.stopPolling();
  studioCtrl?.destroy();
  stopVoiceSample();
  flushSettingsNow();
});
