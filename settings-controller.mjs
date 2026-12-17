/**
 * settings-controller.mjs — Complete Settings tree & subpages inside Obsidian popup.
 */

import {
  CONSENT_VERSION,
  DEFAULT_SETTINGS,
  GEMINI_TO_ORPHEUS_VOICE,
  GROQ_AUDIO_CONSENT_VERSION,
  GROQ_ORPHEUS_VOICES,
  GROQ_VOICE_MODEL,
  ORPHEUS_TO_GEMINI_VOICE,
  checkPermissionsSummary,
  clearGeminiKey,
  clearGroqKey,
  openExtensionPermissionsPage,
  openExtensionTab,
  outputMix,
  requestNativeMessagingPermission,
  saveGeminiKey,
  saveGroqKey,
  setAudioProcessing,
  setCredentialRemember,
  testNativeHelper,
  toggleExactPrep,
  updateOutputMix
} from './engine-adapter.mjs';
import {iconMarkup} from './icons.mjs';
import {fmtDelay} from './session-controller.mjs';
import {setRangeFill} from './studio-controller.mjs';

const SUBPAGE_META = {
  root: {title: 'Settings', sub: 'Customize translation, dubbing, captions & keys'},
  api: {title: 'API Providers', sub: 'Local keys & explicit audio consent'},
  audio: {title: 'Audio & Dubbing', sub: 'Channel volume, ducking & AI speaker'},
  captions: {title: 'Captions & Engine', sub: 'Display mode, line count & offset'},
  companion: {title: 'Companion Tools', sub: 'Optional local yt-dlp + ffmpeg helper'},
  privacy: {title: 'Privacy & Permissions', sub: 'Local storage & site permissions'}
};

const ORPHEUS_LOWER = new Set(GROQ_ORPHEUS_VOICES.map((v) => v.toLowerCase()));

export function createSettingsController({
  getBootstrap,
  setBootstrap,
  getSettings,
  mutateSettings,
  getCacheCount,
  onSetSwitch,
  onShowToast,
  onConfirm,
  onOpenLangModal,
  onOpenVoiceModal,
  onNavigateStudio,
  onNavigateSession,
  onAuditionVoice,
  onResetAllConfirmed,
  onSyncAllViews,
  onToggleExactMode,
  onSubpageTransition,
  onTabTransition,
  onRefreshMotion,
  languageLabelFn
}) {
  let activeSubpage = 'root';
  let activeApiTab = 'gemini';

  const els = {
    subBackBtn: document.getElementById('settingsSubBackBtn'),
    headerBrand: document.getElementById('settingsHeaderBrand'),
    headerTitle: document.getElementById('settingsHeaderTitle'),
    headerSub: document.getElementById('settingsHeaderSub'),
    rootList: document.getElementById('settingsRootList'),
    statusMsg: document.getElementById('settingsStatusMsg'),
    subpages: {
      api: document.getElementById('setSubApi'),
      audio: document.getElementById('setSubAudio'),
      captions: document.getElementById('setSubCaptions'),
      companion: document.getElementById('setSubCompanion'),
      privacy: document.getElementById('setSubPrivacy')
    }
  };

  function showInlineStatus(msg, isError = false) {
    if (!els.statusMsg) return;
    els.statusMsg.textContent = msg || '';
    els.statusMsg.hidden = !msg;
    els.statusMsg.classList.toggle('is-error', Boolean(msg && isError));
  }

  function openSubpage(name = 'root', {apiTab, animate = true} = {}) {
    const prevSubpage = activeSubpage;
    activeSubpage = name;
    const isRoot = name === 'root';
    if (els.subBackBtn) els.subBackBtn.hidden = isRoot;
    if (els.rootList) els.rootList.hidden = !isRoot;
    Object.entries(els.subpages).forEach(([k, el]) => {
      if (el) el.hidden = k !== name;
    });
    const meta = SUBPAGE_META[name] || SUBPAGE_META.root;
    if (els.headerTitle) els.headerTitle.textContent = meta.title;
    if (els.headerSub) els.headerSub.textContent = meta.sub;
    if (apiTab) switchApiTab(apiTab, {animate: false});
    showInlineStatus('');
    render();
    if (animate && prevSubpage !== name) {
      const targetPane = isRoot ? els.rootList : els.subpages[name];
      const subpageKey = isRoot ? 'root' : (name === 'api' && activeApiTab === 'groq' ? 'groq' : name);
      onSubpageTransition?.(targetPane, {direction: isRoot ? -1 : 1, subpageKey});
    }
    onRefreshMotion?.();
    if (!isRoot) requestAnimationFrame(() => els.subBackBtn?.focus());
  }

  function switchApiTab(tab = 'gemini', {animate = true} = {}) {
    const prevTab = activeApiTab;
    activeApiTab = tab;
    const isGem = tab === 'gemini';
    document.getElementById('apiTabGemini')?.classList.toggle('active', isGem);
    document.getElementById('apiTabGemini')?.setAttribute('aria-selected', String(isGem));
    document.getElementById('apiTabGroq')?.classList.toggle('active', !isGem);
    document.getElementById('apiTabGroq')?.setAttribute('aria-selected', String(!isGem));
    const gemPane = document.getElementById('apiPaneGemini');
    const groqPane = document.getElementById('apiPaneGroq');
    if (gemPane) gemPane.hidden = !isGem;
    if (groqPane) groqPane.hidden = isGem;
    if (animate && prevTab !== tab) {
      const tabBtn = document.getElementById('apiTabGemini');
      onTabTransition?.(isGem ? gemPane : groqPane, {
        tablistEl: tabBtn?.parentElement || null,
        direction: isGem ? -1 : 1
      });
    }
    onRefreshMotion?.();
  }

  function render() {
    const s = getSettings();
    const b = getBootstrap() || {};
    const mix = outputMix(s);
    const cs = s.captionStyle || {};

    const exactOn = s.exactPrepEnabled !== false;
    onSetSwitch(document.getElementById('setExactSwitch'), exactOn);
    onSetSwitch(document.getElementById('setSubExactSwitch'), exactOn);
    document.querySelector('.exact-setting-row')?.classList.toggle('is-exact-on', exactOn);

    // Root summary pills
    const langPill = document.getElementById('setLangSummaryPill');
    if (langPill) langPill.textContent = languageLabelFn(s.targetLanguage);

    const gemSaved = Boolean(b.api_key_set);
    const gemConsented = s.consentVersion === CONSENT_VERSION;
    const gemPill = document.getElementById('setGeminiPill');
    if (gemPill) {
      gemPill.textContent = gemSaved ? (gemConsented ? 'Connected' : 'Consent needed') : 'Required';
      gemPill.className = `set-pill ${gemSaved && gemConsented ? 'good' : 'warn'}`;
    }

    const groqSaved = Boolean(b.groq_api_key_set);
    const groqConsented = s.groqAudioConsentVersion === GROQ_AUDIO_CONSENT_VERSION;
    const groqPill = document.getElementById('setGroqPill');
    if (groqPill) {
      groqPill.textContent = groqSaved ? (groqConsented ? 'Connected' : 'Consent off') : 'Optional';
      groqPill.className = `set-pill ${groqSaved && groqConsented ? 'good' : ''}`;
    }

    const audioPill = document.getElementById('setAudioPill');
    if (audioPill) audioPill.textContent = s.syncVoiceName || 'Kore';

    const studioPill = document.getElementById('setStudioPill');
    if (studioPill) studioPill.textContent = s.captionPreset === 'normal' ? 'Clean' : (s.captionPreset || 'Custom');

    const enginePill = document.getElementById('setEnginePill');
    if (enginePill) enginePill.textContent = `${s.subtitleLines ?? 3} lines`;

    const cachePill = document.getElementById('setCachePill');
    if (cachePill) cachePill.textContent = `${getCacheCount?.() || 0} tracks`;

    // API Keys subpage
    const gemBadge = document.getElementById('gemKeyStateBadge');
    if (gemBadge) {
      gemBadge.textContent = gemSaved ? (gemConsented ? 'Active' : 'Saved · Consent off') : 'Missing';
      gemBadge.className = `set-pill ${gemSaved && gemConsented ? 'good' : 'warn'}`;
    }
    const groqBadge = document.getElementById('groqKeyStateBadge');
    if (groqBadge) {
      groqBadge.textContent = groqSaved ? (groqConsented ? 'Active' : 'Saved · Consent off') : 'Optional';
      groqBadge.className = `set-pill ${groqSaved && groqConsented ? 'good' : ''}`;
    }
    onSetSwitch(document.getElementById('gemRememberSwitch'), Boolean(b.remember_gemini_key ?? !gemSaved));
    onSetSwitch(document.getElementById('gemConsentSwitch'), gemConsented);
    onSetSwitch(document.getElementById('groqRememberSwitch'), Boolean(b.remember_groq_key ?? !groqSaved));
    onSetSwitch(document.getElementById('groqConsentSwitch'), groqConsented);

    // Audio & Dubbing subpage
    const origVol = document.getElementById('setOrigVol');
    if (origVol) {
      origVol.value = String(mix.originalVolume ?? 1);
      origVol.disabled = !mix.originalAudioEnabled;
      setRangeFill(origVol);
      const ovVal = document.getElementById('setOrigVolVal');
      if (ovVal) ovVal.textContent = `${Math.round((mix.originalVolume ?? 1) * 100)}%`;
    }
    const dubVol = document.getElementById('setDubVol');
    if (dubVol) {
      dubVol.value = String(mix.dubVolume ?? 1);
      dubVol.disabled = !mix.dubAudioEnabled;
      setRangeFill(dubVol);
      const dvVal = document.getElementById('setDubVolVal');
      if (dvVal) dvVal.textContent = `${Math.round((mix.dubVolume ?? 1) * 100)}%`;
    }
    const duckSw = document.getElementById('setAutoDuck');
    if (duckSw) {
      onSetSwitch(duckSw, Boolean(mix.autoDuck));
      duckSw.disabled = !mix.originalAudioEnabled || !mix.dubAudioEnabled;
    }
    const modelSel = document.getElementById('setVoiceModel');
    if (modelSel) modelSel.value = s.syncVoiceModel || 'gemini-3.8-flash-tts';
    const voiceVal = document.getElementById('setVoicePersonaVal');
    if (voiceVal) voiceVal.textContent = s.syncVoiceName || 'Kore';
    onSetSwitch(document.getElementById('setRecordingSwitch'), Boolean(s.recording));
    onSetSwitch(document.getElementById('setUiSoundsSwitch'), s.uiSoundsEnabled !== false);

    // Captions & Engine subpage
    const subModeSel = document.getElementById('setSubMode');
    if (subModeSel) subModeSel.value = s.subtitleMode || 'scroll';
    const subLines = document.getElementById('setSubLines');
    if (subLines) {
      subLines.value = String(s.subtitleLines ?? 3);
      setRangeFill(subLines);
      const lv = document.getElementById('setSubLinesVal');
      if (lv) lv.textContent = String(s.subtitleLines ?? 3);
    }

    // Manual timing offset & Source Intelligence inside Captions & Engine
    const delaySlider = document.getElementById('setDelaySlider');
    const resetDelayBtn = document.getElementById('setResetDelayBtn');
    const delayVal = document.getElementById('setDelayVal');
    const delayMode = cs.delayMode || (Number(cs.delayMs) ? 'manual' : 'auto');
    const offsetMs = delayMode === 'auto' ? 0 : Math.max(-3000, Math.min(3000, Number(cs.delayMs) || 0));
    if (delaySlider) {
      delaySlider.min = '-3000';
      delaySlider.max = '3000';
      delaySlider.step = '50';
      delaySlider.value = String(offsetMs);
      delaySlider.disabled = false;
      setRangeFill(delaySlider);
    }
    if (resetDelayBtn) resetDelayBtn.disabled = false;
    if (delayVal) delayVal.textContent = fmtDelay(offsetMs, {delayMode});

    const srcModeSel = document.getElementById('setSourceMode');
    const srcMode = s.sourceSelectionMode || 'smart-auto';
    if (srcModeSel) srcModeSel.value = srcMode;
    const srcPill = document.getElementById('setSourceModePill');
    if (srcPill) {
      const lblMap = {'smart-auto': 'Smart Auto', speed: 'Fast', accuracy: 'Accuracy', manual: 'Manual'};
      srcPill.textContent = lblMap[srcMode] || 'Smart Auto';
    }
    onSetSwitch(document.getElementById('setMasterAudioSwitch'), s.audioProcessingEnabled !== false);
    const adv = s.sourceAdvanced || {};
    const advEnabled = srcMode === 'manual';
    for (const [elId, field] of [
      ['setAdvExternalSubs', 'allowExternalSubtitles'],
      ['setAdvMuxed', 'allowMuxedAudio'],
      ['setAdvMse', 'allowMseCapture'],
      ['setAdvNative', 'allowNativeHelper']
    ]) {
      const sw = document.getElementById(elId);
      if (sw) {
        onSetSwitch(sw, adv[field] !== false);
        sw.disabled = !advEnabled;
      }
    }

    // Permissions summary
    void refreshPermissionsUI();
  }

  async function refreshPermissionsUI() {
    const perms = await checkPermissionsSummary();
    const gp = document.getElementById('groqPermsBadge');
    if (gp) {
      gp.textContent = perms.allSites && perms.groqAccess ? 'Allowed' : 'Restricted';
      gp.className = `set-pill ${perms.allSites && perms.groqAccess ? 'good' : 'warn'}`;
    }
    const compPill = document.getElementById('compNativePill');
    const enableBtn = document.getElementById('compEnableBtn');
    if (compPill) {
      compPill.textContent = perms.nativeReady ? 'Enabled' : 'Optional';
      compPill.className = `set-pill ${perms.nativeReady ? 'good' : ''}`;
    }
    if (enableBtn) enableBtn.hidden = perms.nativeReady;
  }

  function bindAll() {
    els.subBackBtn?.addEventListener('click', () => openSubpage('root'));
    document.getElementById('settingsOpenFullTabBtn')?.addEventListener('click', () => openExtensionTab('options.html'));
    document.getElementById('setOpenExactGuideBtn')?.addEventListener('click', () => openExtensionTab('exact-guide.html'));

    document.getElementById('setExactSwitch')?.addEventListener('click', async () => {
      const next = !(getSettings().exactPrepEnabled !== false);
      if (onToggleExactMode) {
        await onToggleExactMode(next, {userInitiated: true});
      } else {
        mutateSettings((s) => { s.exactPrepEnabled = next; }, {immediate: true});
        await toggleExactPrep(next);
        onSyncAllViews?.();
      }
    });
    document.getElementById('setSubExactSwitch')?.addEventListener('click', async () => {
      const next = !(getSettings().exactPrepEnabled !== false);
      if (onToggleExactMode) {
        await onToggleExactMode(next, {userInitiated: true});
      } else {
        mutateSettings((s) => { s.exactPrepEnabled = next; }, {immediate: true});
        await toggleExactPrep(next);
        onSyncAllViews?.();
      }
    });

    document.getElementById('setRowLanguages')?.addEventListener('click', () => onOpenLangModal?.());
    document.getElementById('setRowGemini')?.addEventListener('click', () => openSubpage('api', {apiTab: 'gemini'}));
    document.getElementById('setRowGroq')?.addEventListener('click', () => openSubpage('api', {apiTab: 'groq'}));
    document.getElementById('setRowAudio')?.addEventListener('click', () => openSubpage('audio'));
    document.getElementById('setRowStudio')?.addEventListener('click', () => onNavigateStudio?.('look'));
    document.getElementById('setRowCaptionsEngine')?.addEventListener('click', () => openSubpage('captions'));
    document.getElementById('setRowSessionCache')?.addEventListener('click', () => onNavigateSession?.('saved'));
    document.getElementById('setRowCompanion')?.addEventListener('click', () => openSubpage('companion'));
    document.getElementById('setRowPrivacy')?.addEventListener('click', () => openSubpage('privacy'));

    document.getElementById('setRowResetAll')?.addEventListener('click', () => {
      onConfirm?.({
        title: 'Reset CaptionFlow settings?',
        body: 'Restores language, playback, sync, and caption style to factory defaults.',
        showOptions: true,
        confirmText: 'Reset settings',
        onConfirm: async ({clearCache, clearKeys}) => {
          await onResetAllConfirmed?.({clearCache, clearKeys});
        }
      });
    });

    // API Provider Tabs & Key Operations
    document.getElementById('apiTabGemini')?.addEventListener('click', () => switchApiTab('gemini'));
    document.getElementById('apiTabGroq')?.addEventListener('click', () => switchApiTab('groq'));

    const bindReveal = (btnId, inputId) => {
      const btn = document.getElementById(btnId);
      const inp = document.getElementById(inputId);
      btn?.addEventListener('click', () => {
        if (!inp) return;
        const show = inp.type === 'password';
        inp.type = show ? 'text' : 'password';
        btn.innerHTML = iconMarkup(show ? 'eyeOff' : 'eye');
      });
    };
    bindReveal('gemRevealBtn', 'gemKeyInput');
    bindReveal('groqRevealBtn', 'groqKeyInput');

    document.getElementById('gemSaveBtn')?.addEventListener('click', async () => {
      const val = document.getElementById('gemKeyInput')?.value?.trim();
      if (!val) { showInlineStatus('Paste your Gemini API key first.', true); return; }
      const rem = !(getBootstrap()?.remember_gemini_key === false);
      const res = await saveGeminiKey(val, rem).catch((e) => ({ok: false, error: e.message}));
      if (!res?.ok) { showInlineStatus(res?.error || 'Could not save Gemini key.', true); return; }
      document.getElementById('gemKeyInput').value = '';
      if (getBootstrap()) setBootstrap({...getBootstrap(), ...(res.data || {}), api_key_set: true});
      mutateSettings((s) => { s.consentVersion = CONSENT_VERSION; }, {immediate: true});
      onSyncAllViews?.();
      showInlineStatus('Gemini key saved locally and consent enabled.');
    });

    document.getElementById('gemClearBtn')?.addEventListener('click', async () => {
      const res = await clearGeminiKey().catch(() => ({ok: false}));
      if (res?.ok && getBootstrap()) setBootstrap({...getBootstrap(), ...(res.data || {}), api_key_set: false});
      onSyncAllViews?.();
      showInlineStatus('Gemini key cleared.');
    });

    document.getElementById('groqSaveBtn')?.addEventListener('click', async () => {
      const val = document.getElementById('groqKeyInput')?.value?.trim();
      if (!val) { showInlineStatus('Paste your Groq API key first.', true); return; }
      const rem = !(getBootstrap()?.remember_groq_key === false);
      const res = await saveGroqKey(val, rem).catch((e) => ({ok: false, error: e.message}));
      if (!res?.ok) { showInlineStatus(res?.error || 'Could not save Groq key.', true); return; }
      document.getElementById('groqKeyInput').value = '';
      if (getBootstrap()) setBootstrap({...getBootstrap(), ...(res.data || {}), groq_api_key_set: true});
      mutateSettings((s) => { s.groqAudioConsentVersion = GROQ_AUDIO_CONSENT_VERSION; }, {immediate: true});
      onSyncAllViews?.();
      showInlineStatus('Groq key saved locally and audio consent enabled.');
    });

    document.getElementById('groqClearBtn')?.addEventListener('click', async () => {
      const res = await clearGroqKey().catch(() => ({ok: false}));
      if (res?.ok && getBootstrap()) setBootstrap({...getBootstrap(), ...(res.data || {}), groq_api_key_set: false});
      onSyncAllViews?.();
      showInlineStatus('Groq key cleared.');
    });

    document.getElementById('gemRememberSwitch')?.addEventListener('click', async () => {
      const next = !(getBootstrap()?.remember_gemini_key ?? true);
      await setCredentialRemember('gemini', next).catch(() => {});
      if (getBootstrap()) setBootstrap({...getBootstrap(), remember_gemini_key: next});
      render();
    });
    document.getElementById('groqRememberSwitch')?.addEventListener('click', async () => {
      const next = !(getBootstrap()?.remember_groq_key ?? true);
      await setCredentialRemember('groq', next).catch(() => {});
      if (getBootstrap()) setBootstrap({...getBootstrap(), remember_groq_key: next});
      render();
    });
    document.getElementById('gemConsentSwitch')?.addEventListener('click', () => {
      const next = getSettings().consentVersion === CONSENT_VERSION ? 0 : CONSENT_VERSION;
      mutateSettings((s) => { s.consentVersion = next; }, {immediate: true});
      onSyncAllViews?.();
    });
    document.getElementById('groqConsentSwitch')?.addEventListener('click', () => {
      const next = getSettings().groqAudioConsentVersion === GROQ_AUDIO_CONSENT_VERSION ? 0 : GROQ_AUDIO_CONSENT_VERSION;
      mutateSettings((s) => { s.groqAudioConsentVersion = next; }, {immediate: true});
      onSyncAllViews?.();
    });

    document.getElementById('groqManagePermsBtn')?.addEventListener('click', openExtensionPermissionsPage);
    document.getElementById('privPermsBtn')?.addEventListener('click', openExtensionPermissionsPage);

    // Audio & Dubbing subpage
    document.getElementById('setOrigVol')?.addEventListener('input', (e) => {
      const v = Number(e.target.value);
      setRangeFill(e.target);
      mutateSettings((s) => Object.assign(s, updateOutputMix(s, {originalVolume: v})));
      if (document.getElementById('setOrigVolVal')) document.getElementById('setOrigVolVal').textContent = `${Math.round(v * 100)}%`;
    });
    document.getElementById('setDubVol')?.addEventListener('input', (e) => {
      const v = Number(e.target.value);
      setRangeFill(e.target);
      mutateSettings((s) => Object.assign(s, updateOutputMix(s, {dubVolume: v})));
      if (document.getElementById('setDubVolVal')) document.getElementById('setDubVolVal').textContent = `${Math.round(v * 100)}%`;
    });
    document.getElementById('setAutoDuck')?.addEventListener('click', () => {
      const cur = outputMix(getSettings());
      mutateSettings((s) => Object.assign(s, updateOutputMix(s, {autoDuck: !cur.autoDuck})), {immediate: true});
      render();
    });
    document.getElementById('setVoiceModel')?.addEventListener('change', (e) => {
      const model = e.target.value;
      mutateSettings((s) => {
        s.syncVoiceModel = model;
        const curV = s.syncVoiceName || 'Kore';
        const isOrph = ORPHEUS_LOWER.has(curV.toLowerCase());
        if (model === GROQ_VOICE_MODEL && !isOrph) s.syncVoiceName = GEMINI_TO_ORPHEUS_VOICE[curV] || 'hannah';
        else if (model !== GROQ_VOICE_MODEL && isOrph) s.syncVoiceName = ORPHEUS_TO_GEMINI_VOICE[curV.toLowerCase()] || 'Kore';
      }, {immediate: true});
      onSyncAllViews?.();
    });
    document.getElementById('setOpenVoiceModalBtn')?.addEventListener('click', () => onOpenVoiceModal?.());
    document.getElementById('setVoiceSampleBtn')?.addEventListener('click', () => onAuditionVoice?.(document.getElementById('setVoiceSampleBtn')));
    document.getElementById('setRecordingSwitch')?.addEventListener('click', () => {
      const next = !getSettings().recording;
      mutateSettings((s) => { s.recording = next; }, {immediate: true});
      render();
    });
    document.getElementById('setUiSoundsSwitch')?.addEventListener('click', () => {
      const next = !(getSettings().uiSoundsEnabled !== false);
      mutateSettings((s) => { s.uiSoundsEnabled = next; }, {immediate: true});
      render();
    });

    // Captions & Engine subpage
    document.getElementById('setSubMode')?.addEventListener('change', (e) => {
      mutateSettings((s) => { s.subtitleMode = e.target.value; }, {immediate: true});
    });
    document.getElementById('setSubLines')?.addEventListener('input', (e) => {
      const n = Number(e.target.value);
      setRangeFill(e.target);
      mutateSettings((s) => { s.subtitleLines = n; });
      render();
    });

    // Manual offset & Source Intelligence inside Captions & Engine
    document.getElementById('setDelaySlider')?.addEventListener('input', (e) => {
      const v = Math.max(-3000, Math.min(3000, Number(e.target.value) || 0));
      setRangeFill(e.target);
      const delayMode = v === 0 ? 'auto' : 'manual';
      if (document.getElementById('setDelayVal')) {
        document.getElementById('setDelayVal').textContent = fmtDelay(v, {delayMode});
      }
      mutateSettings((s) => {
        s.captionStyle.delayMode = delayMode;
        s.captionStyle.delayMs = v;
      });
      onSyncAllViews?.();
    });
    document.getElementById('setResetDelayBtn')?.addEventListener('click', () => {
      mutateSettings((s) => {
        s.captionStyle.delayMode = 'auto';
        s.captionStyle.delayMs = 0;
      }, {immediate: true});
      onSyncAllViews?.();
    });

    document.getElementById('setSourceMode')?.addEventListener('change', (e) => {
      const mode = e.target.value;
      mutateSettings((s) => { s.sourceSelectionMode = mode; }, {immediate: true});
      if (mode === 'manual') {
        const det = document.getElementById('setSourceAdvDetails');
        if (det) det.open = true;
      }
      onSyncAllViews?.();
    });

    document.getElementById('setMasterAudioSwitch')?.addEventListener('click', async () => {
      const next = !(getSettings().audioProcessingEnabled !== false);
      mutateSettings((s) => { s.audioProcessingEnabled = next; }, {immediate: true});
      await setAudioProcessing(next);
      onSyncAllViews?.();
      onShowToast?.(next ? 'Master Audio Processing enabled' : 'Audio processing disabled — subtitles & cache remain active');
    });

    for (const [elId, field] of [
      ['setAdvExternalSubs', 'allowExternalSubtitles'],
      ['setAdvMuxed', 'allowMuxedAudio'],
      ['setAdvMse', 'allowMseCapture'],
      ['setAdvNative', 'allowNativeHelper']
    ]) {
      document.getElementById(elId)?.addEventListener('click', () => {
        const cur = getSettings().sourceAdvanced?.[field] !== false;
        mutateSettings((s) => {
          s.sourceAdvanced = {...(s.sourceAdvanced || {}), [field]: !cur};
        }, {immediate: true});
        render();
      });
    }

    // Companion tools
    document.getElementById('compEnableBtn')?.addEventListener('click', async () => {
      const ok = await requestNativeMessagingPermission();
      showInlineStatus(ok ? 'Native messaging permission granted.' : 'Native messaging permission denied.', !ok);
      void refreshPermissionsUI();
    });
    document.getElementById('compTestBtn')?.addEventListener('click', async () => {
      const res = await testNativeHelper();
      showInlineStatus(res?.ok ? 'Local helper connected cleanly.' : `Helper unavailable: ${res?.error || 'not installed'}`, !res?.ok);
      void refreshPermissionsUI();
    });
    document.getElementById('compCopyCmdBtn')?.addEventListener('click', async () => {
      await navigator.clipboard.writeText('./native-host/install-mac.sh').catch(() => {});
      onShowToast?.('macOS helper install command copied');
    });

    document.getElementById('privClearCacheBtn')?.addEventListener('click', () => {
      onConfirm?.({
        title: 'Clear saved caption cache?',
        body: 'Removes all cached subtitle tracks from IndexedDB on this device. API keys remain untouched.',
        onConfirm: async () => {
          const cache = window.LingoExact ? new window.LingoExact.ExactCache() : null;
          if (cache?.clear) await cache.clear().catch(() => {});
          else if (cache?.list && cache?.delete) {
            for (const item of await cache.list().catch(() => [])) await cache.delete(item.key).catch(() => {});
          }
          onSyncAllViews?.();
          onShowToast?.('Saved caption cache cleared');
        }
      });
    });
  }

  bindAll();

  return {
    openSubpage,
    render,
    getActiveSubpage: () => activeSubpage,
    isAtRoot: () => activeSubpage === 'root'
  };
}
