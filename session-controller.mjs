/**
 * session-controller.mjs — Live Session & Saved Captions Cache manager.
 * Polls genuine session-status telemetry every 1.5s while visible and renders
 * chunk ladder (2m -> 5m -> 10m), 20-source race diagnostics, sync lock & cache UI.
 */

import {
  SOURCE_LABELS,
  fetchSessionStatus,
  getExactEngineRefs,
  openExtensionPermissionsPage,
  openExtensionTab,
  redactSecrets,
  retryExactPrep,
  updateOutputMix
} from './engine-adapter.mjs';
import {outputMix} from './core.mjs';
import {iconMarkup} from './icons.mjs';
import {createLibraryStore} from './library-store.mjs';
import {setRangeFill} from './studio-controller.mjs';
import {exportLibraryToZipBytes} from './zip-codec.mjs';

const RING_CIRCUMFERENCE = 2 * Math.PI * 27;

const ABSENT_REASONS = new Set([
  'no_subtitle_source', 'no_cue_track', 'no_hls_source', 'no_dash_source',
  'no_provider_ref', 'no_audio_source', 'no_direct_source', 'no_segment_observations',
  'not_youtube', 'exact_mse_unavailable', 'native_not_configured', 'native_host_missing',
  'no_embed_url', 'no_external_imdb_id'
]);

const ATTEMPT_STATUS_MAP = {
  running: ['Trying', 'running'],
  retrying: ['Retry', 'retrying'],
  succeeded: ['Winner', 'succeeded'],
  failed: ['Failed', 'failed'],
  miss: ['Miss', 'miss'],
  skipped: ['Absent', 'skipped'],
  fallback: ['Fallback', 'fallback'],
  cancelled: ['Lost race', 'cancelled'],
  aborted: ['Stopped', 'skipped']
};

export const fmtDuration = (sec) => {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  const pad = (v) => String(v).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(rem)}` : `${m}:${pad(rem)}`;
};

export const fmtBytes = (bytes) => {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
};

export const fmtDelay = (ms, {delayMode = 'auto', timingLocked = false} = {}) => {
  if (timingLocked) return 'Locked';
  const n = Math.round(Number(ms) || 0);
  if (n === 0 || (delayMode === 'auto' && n === 0)) return 'Auto';
  const sec = (Math.abs(n) / 1000).toFixed(2).replace(/\.?0+$/, '');
  return n < 0 ? `-${sec}s` : `+${sec}s`;
};

function triggerDownload(filename, content, mime = 'application/x-subrip;charset=utf-8') {
  const blob = new Blob([content], {type: mime});
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function createSessionController({
  getSettings,
  mutateSettings,
  onSetSwitch,
  onShowToast,
  onConfirm,
  onNavigateSettingsApi,
  onSyncAllViews,
  onTabTransition,
  onRefreshMotion
}) {
  const {engine, cache, failover} = getExactEngineRefs();
  const libStore = cache && engine ? createLibraryStore({engine, cache}) : null;
  let pollTimer = null;
  let cacheTimer = null;
  let latestData = null;
  let activeSubtab = 'live';
  let cachedEntries = [];
  let multiSelectMode = false;
  const selectedKeys = new Set();

  const els = {
    tabLive: document.getElementById('sesTabLive'),
    tabSaved: document.getElementById('sesTabSaved'),
    livePane: document.getElementById('sesLivePane'),
    savedPane: document.getElementById('sesSavedPane'),
    headerPhase: document.getElementById('sesHeaderPhase'),
    savedCountBadge: document.getElementById('sesSavedCountBadge'),
    alertBanner: document.getElementById('sesAlertBanner'),
    alertTitle: document.getElementById('sesAlertTitle'),
    alertBody: document.getElementById('sesAlertBody'),
    alertBtn: document.getElementById('sesAlertBtn'),
    videoTitle: document.getElementById('sesVideoTitle'),
    videoSource: document.getElementById('sesVideoSource'),
    phaseBadge: document.getElementById('sesPhaseBadge'),
    ringCircle: document.getElementById('sesRingCircle'),
    pctText: document.getElementById('sesPctText'),
    progHeading: document.getElementById('sesProgHeading'),
    progSub: document.getElementById('sesProgSub'),
    exactTag: document.getElementById('sesExactTag'),
    linearFill: document.getElementById('sesLinearFill'),
    coverageVal: document.getElementById('sesCoverageVal'),
    chunksVal: document.getElementById('sesChunksVal'),
    leadVal: document.getElementById('sesLeadVal'),
    winnerVal: document.getElementById('sesWinnerVal'),
    cuesVal: document.getElementById('sesCuesVal'),
    retryBtn: document.getElementById('sesRetryBtn'),
    downloadSrtBtn: document.getElementById('sesDownloadSrtBtn'),
    copyLogBtn: document.getElementById('sesCopyLogBtn'),
    chunkList: document.getElementById('sesChunkList'),
    chunksSummary: document.getElementById('sesChunksSummary'),
    raceSummary: document.getElementById('sesRaceSummary'),
    diagLine: document.getElementById('sesDiagLine'),
    sourceList: document.getElementById('sesSourceList'),
    skippedWrap: document.getElementById('sesSkippedWrap'),
    skippedCount: document.getElementById('sesSkippedCount'),
    skippedList: document.getElementById('sesSkippedList'),
    delaySlider: document.getElementById('sesDelaySlider'),
    delayVal: document.getElementById('sesDelayVal'),
    resetDelayBtn: document.getElementById('sesResetDelayBtn'),
    quotaText: document.getElementById('sesCacheQuotaText'),
    bytesText: document.getElementById('sesCacheBytesText'),
    cacheSearch: document.getElementById('sesCacheSearch'),
    savedList: document.getElementById('sesSavedList'),
    selectModeBtn: document.getElementById('sesSelectModeBtn'),
    bulkBar: document.getElementById('sesBulkBar'),
    bulkCount: document.getElementById('sesBulkCount'),
    bulkAllBtn: document.getElementById('sesBulkAllBtn'),
    bulkClearBtn: document.getElementById('sesBulkClearBtn'),
    bulkExportBtn: document.getElementById('sesBulkExportBtn'),
    bulkDeleteBtn: document.getElementById('sesBulkDeleteBtn'),
    bulkDoneBtn: document.getElementById('sesBulkDoneBtn')
  };

  function switchSubtab(tab = 'live', {animate = true} = {}) {
    const prevTab = activeSubtab;
    activeSubtab = tab;
    const isLive = tab === 'live';
    els.tabLive?.classList.toggle('active', isLive);
    els.tabLive?.setAttribute('aria-selected', String(isLive));
    els.tabSaved?.classList.toggle('active', !isLive);
    els.tabSaved?.setAttribute('aria-selected', String(!isLive));
    if (els.livePane) els.livePane.hidden = !isLive;
    if (els.savedPane) els.savedPane.hidden = isLive;
    if (animate && prevTab !== tab) {
      onTabTransition?.(isLive ? els.livePane : els.savedPane, {
        tablistEl: els.tabLive?.parentElement || null,
        direction: isLive ? -1 : 1
      });
    }
    onRefreshMotion?.();
    if (!isLive) void refreshCacheList();
  }

  function syncQuickOutputs() {
    const mix = outputMix(getSettings());
    const map = [
      ['sesOutOrigAudio', mix.originalAudioEnabled, 'originalAudioEnabled'],
      ['sesOutDubAudio', mix.dubAudioEnabled, 'dubAudioEnabled'],
      ['sesOutOrigCap', mix.sourceSubtitlesEnabled, 'sourceSubtitlesEnabled'],
      ['sesOutTransCap', mix.translatedSubtitlesEnabled, 'translatedSubtitlesEnabled']
    ];
    for (const [id, isOn] of map) {
      const btn = document.getElementById(id);
      if (!btn) continue;
      btn.classList.toggle('on', Boolean(isOn));
      const tag = btn.querySelector('span');
      if (tag) tag.textContent = isOn ? 'ON' : 'OFF';
    }
  }

  function syncTimingControls() {
    const s = getSettings();
    const cs = s.captionStyle || {};
    const exact = latestData?.exact || null;
    const timingLocked = Boolean(exact?.timingLocked);
    const delayMode = cs.delayMode || (Number(cs.delayMs) ? 'manual' : 'auto');
    const offsetMs = delayMode === 'auto' ? 0 : Math.max(-3000, Math.min(3000, Number(cs.delayMs) || 0));
    if (els.delaySlider) {
      els.delaySlider.min = '-3000';
      els.delaySlider.max = '3000';
      els.delaySlider.step = '50';
      els.delaySlider.value = String(timingLocked ? 0 : offsetMs);
      els.delaySlider.disabled = timingLocked;
      setRangeFill(els.delaySlider);
    }
    if (els.resetDelayBtn) els.resetDelayBtn.disabled = timingLocked;
    if (els.delayVal) {
      els.delayVal.textContent = fmtDelay(offsetMs, {delayMode, timingLocked});
    }
  }

  function renderTelemetry(data) {
    latestData = data;
    const live = data?.live || {};
    const exact = data?.exact || null;
    const d = data?.diagnostics || {};
    const exactEnabled = d.exactPrepEnabled !== false;

    if (els.exactTag) els.exactTag.textContent = exactEnabled ? 'Precision ON' : 'Precision OFF';

    // Actionable unlock banner
    const audioEnabled = d.audioProcessingEnabled !== false && getSettings()?.audioProcessingEnabled !== false;
    if (els.alertBanner) {
      const needHost = d.hostPermission === false || (audioEnabled && d.groqPermissionGranted === false);
      const needKey = audioEnabled && d.hasGroqKey === false;
      const needConsent = audioEnabled && d.hasGroqKey && d.hasGroqConsent === false;
      els.alertBanner.hidden = !exactEnabled || (!needHost && !needKey && !needConsent);
      if (!els.alertBanner.hidden) {
        if (needKey) {
          els.alertTitle.textContent = 'Add Groq key for background extraction';
          els.alertBody.textContent = 'Live captions run cleanly; add your free Groq key in Settings for Precision audio.';
          els.alertBtn.textContent = 'Groq API';
          els.alertBtn.dataset.mode = 'groq';
        } else if (needHost) {
          els.alertTitle.textContent = 'Site access restricted';
          els.alertBody.textContent = 'Enable site/Groq host access in extension settings to download streams.';
          els.alertBtn.textContent = 'Manage';
          els.alertBtn.dataset.mode = 'extensions';
        } else {
          els.alertTitle.textContent = 'Confirm Groq audio consent';
          els.alertBody.textContent = 'Approve short audio chunks for Groq Whisper transcription.';
          els.alertBtn.textContent = 'Confirm';
          els.alertBtn.dataset.mode = 'groq';
        }
      }
    }

    const phase = exact?.phase || (live.active ? 'live' : 'idle');
    const phaseLabel = phase === 'exact' ? 'Precision Ready'
      : phase === 'cached' ? 'Cached'
        : phase === 'preparing' ? 'Preparing'
          : phase === 'failed' ? 'Live Only'
            : live.active ? 'Live' : 'Idle';
    if (els.headerPhase) els.headerPhase.textContent = phaseLabel;
    if (els.phaseBadge) {
      els.phaseBadge.textContent = phaseLabel;
      els.phaseBadge.className = `phase-badge ob-glass-soft ${phase}`;
    }

    if (els.videoTitle) {
      els.videoTitle.textContent = exact?.title || live.sourceTitle || (live.active ? 'Current browser video' : 'No active video session');
    }
    if (els.videoSource) {
      const urlHost = (() => { try { return exact?.url ? new URL(exact.url).hostname : ''; } catch { return ''; } })();
      els.videoSource.textContent = exact?.source
        ? `${SOURCE_LABELS[exact.source] || exact.source}${urlHost ? ` · ${urlHost}` : ''}`
        : (live.active ? 'Live Gemini speech translation active' : 'Start translation on any video tab to see progress');
    }

    // Genuine coverage fraction (never fabricated from playback time)
    const ratio = exact?.duration > 0
      ? Math.min(1, Math.max(0, (exact.frontier || 0) / exact.duration))
      : exact?.chunksTotal > 0
        ? Math.min(1, (exact.chunksDone || 0) / exact.chunksTotal)
        : (exact?.complete ? 1 : 0);
    const pct = Math.round(ratio * 100);
    if (els.pctText) els.pctText.textContent = `${pct}%`;
    if (els.ringCircle) {
      els.ringCircle.style.strokeDashoffset = String(RING_CIRCUMFERENCE * (1 - ratio));
    }
    if (els.linearFill) els.linearFill.style.setProperty('--progress', String(ratio));

    if (els.progHeading) {
      els.progHeading.textContent = exact?.complete ? 'Precision captions complete'
        : phase === 'preparing' ? 'Building Precision captions…'
          : live.active ? 'Live captions streaming'
            : 'Waiting to start';
    }
    if (els.progSub) {
      els.progSub.textContent = exact?.error
        ? (failover?.plainReason ? failover.plainReason(exact.error) : exact.error)
        : exact?.complete
          ? 'Saved locally — replays load instantaneously'
          : 'Coverage tracks extracted & stitched audio ahead of playhead';
    }

    if (els.coverageVal) {
      els.coverageVal.textContent = `${fmtDuration(exact?.frontier || 0)}${exact?.duration > 0 ? ' / ' + fmtDuration(exact.duration) : ''}`;
    }
    if (els.chunksVal) {
      els.chunksVal.textContent = `Chunks: ${exact?.chunksTotal ? `${exact.chunksDone || 0}/${exact.chunksTotal}` : '—'}`;
    }
    if (els.leadVal) {
      els.leadVal.textContent = `Lead: ${exact?.leadSeconds > 0 ? `+${fmtDuration(exact.leadSeconds)}` : '—'}`;
    }
    if (els.winnerVal) {
      els.winnerVal.textContent = exact?.source ? (SOURCE_LABELS[exact.source] || exact.source) : (live.active ? 'Live Gemini' : '—');
    }
    if (els.cuesVal) {
      const nextCues = String(exact?.cuesReady || 0);
      if (els.cuesVal.textContent !== nextCues) {
        els.cuesVal.textContent = nextCues;
        if (els.cuesVal.dataset.prevInit) {
          els.cuesVal.classList.remove('lingo-metric-bump');
          void els.cuesVal.offsetWidth;
          els.cuesVal.classList.add('lingo-metric-bump');
        }
        els.cuesVal.dataset.prevInit = '1';
      }
    }

    if (els.retryBtn) els.retryBtn.disabled = !live.active || !exactEnabled;
    if (els.downloadSrtBtn) els.downloadSrtBtn.hidden = !(exact?.cuesReady > 0);

    // Chunk timeline rows (2m -> 5m -> 10m)
    const chunks = Array.isArray(exact?.chunkStatuses) ? exact.chunkStatuses : [];
    if (els.chunksSummary) {
      els.chunksSummary.textContent = chunks.length ? `${exact?.chunksDone || 0}/${chunks.length} ready` : (live.active ? 'Preparing…' : 'Idle');
    }
    if (els.chunkList) {
      if (!chunks.length) {
        els.chunkList.innerHTML = `<div class="empty-inline">${live.active ? 'Initializing adaptive extraction ladder…' : 'Chunks populate once Precision processing starts.'}</div>`;
      } else {
        els.chunkList.replaceChildren(...chunks.slice(0, 12).map((ch) => {
          const st = ch.state || ch.status || 'queued';
          const prog = st === 'ready' || st === 'done' ? 1 : Number(ch.progress) || (st === 'active' ? 0.5 : 0);
          const row = document.createElement('div');
          row.className = 'chunk-row';
          row.innerHTML = `
            <div class="chunk-row-top">
              <b>Chunk #${(Number(ch.index) || 0) + 1} · ${fmtDuration(ch.startSec)}–${fmtDuration(ch.endSec)}</b>
              <span class="tabular-nums">${st === 'ready' || st === 'done' ? 'Ready' : st === 'active' || st === 'transcribing' || st === 'translating' ? `${Math.round(prog * 100)}%` : st}</span>
            </div>
            <div class="chunk-bar"><i style="--progress:${prog}"></i></div>
          `;
          return row;
        }));
      }
    }

    // Source race diagnostics (~20 sources)
    const attempts = (Array.isArray(exact?.attempts) ? [...exact.attempts] : []).sort((a, b) => (a.priority ?? 99) - (b.priority ?? 99));
    const primary = attempts.filter((a) => !(a.status === 'skipped' && ABSENT_REASONS.has(a.reason)));
    const skipped = attempts.filter((a) => a.status === 'skipped' && ABSENT_REASONS.has(a.reason));
    const winnerAttempt = primary.find((a) => a.status === 'succeeded');
    if (els.raceSummary) {
      els.raceSummary.textContent = winnerAttempt ? (SOURCE_LABELS[winnerAttempt.source] || winnerAttempt.source) : (primary.length ? `${primary.length} checked` : 'Ready');
    }
    if (els.diagLine) {
      const timingTxt = exact?.timingLocked ? 'Locked' : (exact?.timingMode || getSettings()?.captionStyle?.delayMode || 'Auto');
      const modeTxt = exact?.sourceSelectionMode || d.sourceSelectionMode || 'smart-auto';
      const audioTxt = (d.audioProcessingEnabled === false || exact?.audioProcessingEnabled === false) ? 'OFF' : 'ON';
      const vaultTxt = exact?.persistenceState || (exact?.savedInCache ? 'complete' : 'active');
      els.diagLine.textContent = `Host:${d.hostPermission ? 'ok' : 'no'} · Audio:${audioTxt} · Mode:${modeTxt} · Timing:${timingTxt} · Vault:${vaultTxt} · Sniffed:${d.sniffedTotal || 0}${exact?.hybridHandover ? ' · Handover:yes' : ''}`;
    }
    const buildAttemptLi = (a) => {
      const [badgeTxt, cls] = ATTEMPT_STATUS_MAP[a.status] || [a.status || '—', 'skipped'];
      const li = document.createElement('li');
      li.className = `race-row ${cls}`;
      const reason = a.reason ? (failover?.plainReason ? failover.plainReason(a.reason, a.httpStatus) : a.reason)
        : (a.status === 'succeeded' ? 'Active caption source' : badgeTxt);
      li.innerHTML = `<div><b>${SOURCE_LABELS[a.source] || a.source}</b><small>${reason}</small></div><span class="race-tag">${badgeTxt}</span>`;
      return li;
    };
    if (els.sourceList) {
      els.sourceList.replaceChildren(...(primary.length ? primary : []).map(buildAttemptLi));
    }
    if (els.skippedWrap && els.skippedList && els.skippedCount) {
      els.skippedWrap.hidden = skipped.length === 0;
      els.skippedCount.textContent = `${skipped.length} unavailable sources`;
      els.skippedList.replaceChildren(...skipped.map(buildAttemptLi));
    }
    onRefreshMotion?.();
  }

  async function refreshSessionNow() {
    const data = await fetchSessionStatus();
    if (data) renderTelemetry(data);
    syncQuickOutputs();
    syncTimingControls();
  }

  async function refreshCacheList() {
    if (!cache) return;
    try {
      const all = await cache.list();
      cachedEntries = Array.isArray(all) ? all : [];
      const totalBytes = cachedEntries.reduce((sum, item) => sum + (Number(item.bytes) || 0), 0);
      if (els.savedCountBadge) els.savedCountBadge.textContent = `${cachedEntries.length} / 1000`;
      if (els.quotaText) els.quotaText.textContent = `${cachedEntries.length} / 1,000 tracks`;
      if (els.bytesText) els.bytesText.textContent = `${fmtBytes(totalBytes)} used locally`;
      renderFilteredCache();
    } catch {}
  }

  function visibleCacheEntries() {
    const q = String(els.cacheSearch?.value || '').trim().toLowerCase();
    return q ? cachedEntries.filter((e) =>
      String(e.title || '').toLowerCase().includes(q)
      || String(e.targetLanguage || '').toLowerCase().includes(q)
      || String(e.sourceLanguage || '').toLowerCase().includes(q)
    ) : cachedEntries;
  }

  function renderBulkControls(visibleList) {
    const existingSet = new Set(cachedEntries.map((e) => e.key));
    for (const k of [...selectedKeys]) {
      if (!existingSet.has(k)) selectedKeys.delete(k);
    }
    const visibleSelected = visibleList.filter((e) => selectedKeys.has(e.key)).length;
    const totalSelected = selectedKeys.size;
    if (els.selectModeBtn) {
      els.selectModeBtn.classList.toggle('active', multiSelectMode);
      const lbl = els.selectModeBtn.querySelector('span');
      if (lbl) lbl.textContent = multiSelectMode ? 'Done' : 'Select';
    }
    if (els.bulkBar) els.bulkBar.hidden = !multiSelectMode;
    if (els.bulkCount) els.bulkCount.textContent = `${totalSelected} selected`;
    if (els.bulkAllBtn) {
      const allVis = visibleList.length > 0 && visibleSelected === visibleList.length;
      els.bulkAllBtn.textContent = allVis ? 'Deselect visible' : 'Select all';
      els.bulkAllBtn.disabled = visibleList.length === 0;
    }
    if (els.bulkClearBtn) els.bulkClearBtn.hidden = totalSelected === 0;
    if (els.bulkExportBtn) els.bulkExportBtn.disabled = totalSelected === 0;
    if (els.bulkDeleteBtn) els.bulkDeleteBtn.disabled = totalSelected === 0;
  }

  function renderFilteredCache() {
    if (!els.savedList) return;
    const list = visibleCacheEntries();
    renderBulkControls(list);

    if (!list.length) {
      els.savedList.innerHTML = `<div class="empty-inline">${els.cacheSearch?.value?.trim() ? 'No matching saved tracks.' : 'No saved caption files yet.'}</div>`;
      return;
    }

    els.savedList.replaceChildren(...list.map((entry) => {
      const isChecked = selectedKeys.has(entry.key);
      const row = document.createElement('div');
      row.className = `saved-item ob-glass-soft${isChecked && multiSelectMode ? ' is-selected' : ''}`;
      row.dataset.key = entry.key;
      row.innerHTML = `
        ${multiSelectMode ? `
          <label class="lib-check-wrap">
            <input type="checkbox" class="lib-row-check" ${isChecked ? 'checked' : ''} aria-label="Select track">
          </label>
        ` : ''}
        <div class="saved-item-copy">
          <b></b>
          <small></small>
        </div>
        ${multiSelectMode ? '' : `
          <div class="subpage-actions">
            <button type="button" class="mini-icon-btn" data-dl aria-label="Download SRT" title="Download SRT">${iconMarkup('download')}</button>
            <button type="button" class="mini-icon-btn" data-del aria-label="Delete saved track" title="Delete">${iconMarkup('trash')}</button>
          </div>
        `}
      `;
      const nCues = entry.cues?.length || entry.cueCount || entry.cuesCount || 0;
      row.querySelector('b').textContent = entry.title || entry.key || 'Saved video';
      row.querySelector('small').textContent = `${String(entry.targetLanguage || 'en').toUpperCase()} · ${nCues} ${nCues === 1 ? 'cue' : 'cues'} · ${fmtBytes(entry.bytes)}`;

      if (multiSelectMode) {
        const cb = row.querySelector('.lib-row-check');
        cb?.addEventListener('change', () => {
          if (cb.checked) selectedKeys.add(entry.key);
          else selectedKeys.delete(entry.key);
          row.classList.toggle('is-selected', cb.checked);
          renderBulkControls(visibleCacheEntries());
        });
        row.addEventListener('click', (e) => {
          if (e.target.closest('input, label, button')) return;
          if (selectedKeys.has(entry.key)) selectedKeys.delete(entry.key);
          else selectedKeys.add(entry.key);
          renderFilteredCache();
        });
      }

      row.querySelector('[data-dl]')?.addEventListener('click', async () => {
        const full = await cache.get?.(entry.key).catch(() => null) || entry;
        const cues = full?.cues || [];
        if (!cues.length || !engine?.cuesToSrt) {
          onShowToast?.('No subtitle cues available in this entry.');
          return;
        }
        const safeName = String(entry.title || 'captionflow-subtitles').replace(/[^a-z0-9-_]+/gi, '_').slice(0, 60);
        triggerDownload(`${safeName}.srt`, engine.cuesToSrt(cues));
        onShowToast?.('SRT downloaded');
      });
      row.querySelector('[data-del]')?.addEventListener('click', () => {
        onConfirm?.({
          title: 'Delete saved captions?',
          body: `Remove "${entry.title || 'this video'}" caption record from local device cache? Shared audio data for other records is preserved.`,
          onConfirm: async () => {
            await cache.delete?.(entry.key).catch(() => {});
            selectedKeys.delete(entry.key);
            await refreshCacheList();
            onShowToast?.('Saved track removed');
          }
        });
      });
      return row;
    }));
    onRefreshMotion?.();
  }

  /* ---- Wire Session Controls ---- */
  els.tabLive?.addEventListener('click', () => switchSubtab('live'));
  els.tabSaved?.addEventListener('click', () => switchSubtab('saved'));
  document.getElementById('sesSavedTabBtn')?.addEventListener('click', () => switchSubtab('saved'));
  document.getElementById('sesOpenFullBtn')?.addEventListener('click', () => openExtensionTab('session.html'));
  els.cacheSearch?.addEventListener('input', renderFilteredCache);

  const toggleMultiSelect = (on = !multiSelectMode) => {
    multiSelectMode = Boolean(on);
    if (!multiSelectMode) selectedKeys.clear();
    renderFilteredCache();
  };
  els.selectModeBtn?.addEventListener('click', () => toggleMultiSelect());
  els.bulkDoneBtn?.addEventListener('click', () => toggleMultiSelect(false));
  els.bulkAllBtn?.addEventListener('click', () => {
    const visible = visibleCacheEntries();
    const allVis = visible.length > 0 && visible.every((e) => selectedKeys.has(e.key));
    if (allVis) {
      for (const e of visible) selectedKeys.delete(e.key);
    } else {
      for (const e of visible) selectedKeys.add(e.key);
    }
    renderFilteredCache();
  });
  els.bulkClearBtn?.addEventListener('click', () => {
    selectedKeys.clear();
    renderFilteredCache();
  });
  els.bulkExportBtn?.addEventListener('click', async () => {
    const keys = [...selectedKeys];
    if (!keys.length) return;
    if (keys.length === 1 && cache?.get && engine?.cuesToSrt) {
      const hit = await cache.get(keys[0]).catch(() => null);
      if (hit?.cues?.length) {
        const fname = engine.srtFilename ? engine.srtFilename(hit.title || 'captionflow-captions', hit.targetLanguage || 'en') : 'captionflow-captions.srt';
        triggerDownload(fname, engine.cuesToSrt(hit.cues));
        onShowToast?.('Selected caption track exported');
        return;
      }
    }
    if (!libStore) {
      onShowToast?.('Export unavailable');
      return;
    }
    try {
      const res = await exportLibraryToZipBytes(libStore, {keys});
      const url = URL.createObjectURL(new Blob([res.zipBytes], {type: 'application/zip'}));
      const a = document.createElement('a');
      a.href = url;
      a.download = res.filename || `captionflow-selected-${keys.length}.zip`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1500);
      onShowToast?.(`Exported ${res.trackCount} selected tracks`);
    } catch (err) {
      onShowToast?.(err?.message || 'Could not export selected tracks');
    }
  });
  els.bulkDeleteBtn?.addEventListener('click', () => {
    const targetKeys = [...selectedKeys];
    if (!targetKeys.length) return;
    onConfirm?.({
      title: `Delete ${targetKeys.length} selected caption ${targetKeys.length === 1 ? 'record' : 'records'}?`,
      body: `Removes only the ${targetKeys.length} selected saved caption records from IndexedDB. Shared cached audio or unrelated saved records stay intact.`,
      confirmText: `Delete ${targetKeys.length}`,
      onConfirm: async () => {
        const results = await Promise.allSettled(targetKeys.map((k) => cache.delete?.(k)));
        let removed = 0;
        let failed = 0;
        results.forEach((r, idx) => {
          if (r.status === 'fulfilled') {
            removed += 1;
            selectedKeys.delete(targetKeys[idx]);
          } else {
            failed += 1;
          }
        });
        await refreshCacheList();
        if (failed > 0) onShowToast?.(`Deleted ${removed} tracks (${failed} failed)`);
        else onShowToast?.(`Deleted ${removed} saved ${removed === 1 ? 'track' : 'tracks'}`);
      }
    });
  });

  document.getElementById('sesClearAllCacheBtn')?.addEventListener('click', () => {
    onConfirm?.({
      title: 'Clear all saved captions?',
      body: `Remove all ${cachedEntries.length} cached subtitle tracks from this device?`,
      onConfirm: async () => {
        if (cache?.clear) await cache.clear().catch(() => {});
        else if (cache?.list && cache?.delete) {
          for (const item of cachedEntries) await cache.delete(item.key).catch(() => {});
        }
        selectedKeys.clear();
        multiSelectMode = false;
        await refreshCacheList();
        onShowToast?.('Caption cache cleared');
      }
    });
  });

  let copyTimer = null;

  els.retryBtn?.addEventListener('click', async () => {
    els.retryBtn?.classList.add('is-syncing');
    try {
      await retryExactPrep();
      onShowToast?.('Retrying Precision processing');
      await refreshSessionNow();
    } catch {
      // Retry failure already surfaces in session status
    } finally {
      els.retryBtn?.classList.remove('is-syncing');
    }
  });

  els.downloadSrtBtn?.addEventListener('click', () => {
    const cues = latestData?.exact?.cues;
    if (!cues?.length || !engine?.cuesToSrt) {
      onShowToast?.('Precision cues are still building.');
      return;
    }
    const safeName = String(latestData?.exact?.title || 'captionflow-session').replace(/[^a-z0-9-_]+/gi, '_').slice(0, 60);
    triggerDownload(`${safeName}.srt`, engine.cuesToSrt(cues));
    onShowToast?.('SRT exported');
  });

  els.copyLogBtn?.addEventListener('click', async () => {
    const safeJson = redactSecrets(JSON.stringify(latestData || {note: 'idle'}, null, 2));
    try {
      await navigator.clipboard.writeText(safeJson);
      clearTimeout(copyTimer);
      const slot = els.copyLogBtn.querySelector('.ic-slot');
      if (slot) slot.innerHTML = iconMarkup('check');
      els.copyLogBtn.classList.add('is-copied');
      copyTimer = setTimeout(() => {
        if (slot) slot.innerHTML = iconMarkup('copy');
        els.copyLogBtn?.classList.remove('is-copied');
      }, 1200);
      onShowToast?.('Redacted session log copied');
    } catch {
      onShowToast?.('Clipboard unavailable');
    }
  });

  els.alertBtn?.addEventListener('click', () => {
    const mode = els.alertBtn.dataset.mode;
    if (mode === 'extensions') openExtensionPermissionsPage();
    else onNavigateSettingsApi?.('groq');
  });

  // Sync quick outputs back into settings
  for (const [id, key] of [
    ['sesOutOrigAudio', 'originalAudioEnabled'],
    ['sesOutDubAudio', 'dubAudioEnabled'],
    ['sesOutOrigCap', 'sourceSubtitlesEnabled'],
    ['sesOutTransCap', 'translatedSubtitlesEnabled']
  ]) {
    document.getElementById(id)?.addEventListener('click', () => {
      let turnedOn = false;
      mutateSettings((s) => {
        const cur = outputMix(s);
        turnedOn = !cur[key];
        Object.assign(s, updateOutputMix(s, {[key]: turnedOn}));
      }, {immediate: true});
      onSyncAllViews?.();
    });
  }

  els.delaySlider?.addEventListener('input', () => {
    const v = Math.max(-3000, Math.min(3000, Number(els.delaySlider.value) || 0));
    setRangeFill(els.delaySlider);
    const delayMode = v === 0 ? 'auto' : 'manual';
    if (els.delayVal) els.delayVal.textContent = fmtDelay(v, {delayMode});
    mutateSettings((s) => {
      s.captionStyle.delayMode = delayMode;
      s.captionStyle.delayMs = v;
    });
  });

  els.resetDelayBtn?.addEventListener('click', () => {
    mutateSettings((s) => {
      s.captionStyle.delayMode = 'auto';
      s.captionStyle.delayMs = 0;
    }, {immediate: true});
    syncTimingControls();
    onSyncAllViews?.();
  });

  function startPolling() {
    stopPolling();
    void refreshSessionNow();
    void refreshCacheList();
    pollTimer = setInterval(refreshSessionNow, 1500);
    cacheTimer = setInterval(refreshCacheList, 6000);
  }

  function stopPolling() {
    clearInterval(pollTimer);
    clearInterval(cacheTimer);
    pollTimer = null;
    cacheTimer = null;
  }

  return {
    startPolling,
    stopPolling,
    refreshSessionNow,
    refreshCacheList,
    syncTimingControls,
    syncQuickOutputs,
    switchSubtab,
    getCacheCount: () => cachedEntries.length
  };
}
