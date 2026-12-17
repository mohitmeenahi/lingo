/**
 * library-controller.mjs — UI controller for Caption Library (#viewLibrary):
 * Saved (1,000-track capacity, search/filter/sort/multi-select, direct playback),
 * Import (SRT/VTT/ASS/SSA parser, validation, XSS-safe preview, multi-video target),
 * Backup (Local ZIP export/restore with SHA-256 + rollback, optional Google Drive).
 */

import {LANGUAGES} from './core.mjs';
import {
  connectGoogleDrive,
  disconnectGoogleDrive,
  downloadDriveBackupBytes,
  listDriveBackups,
  loadDriveState,
  resolveDriveSetupStatus,
  saveDriveState,
  setDriveAutoBackup,
  uploadZipToGoogleDrive
} from './drive-backup.mjs';
import {iconMarkup} from './icons.mjs';
import {
  createLibraryStore,
  fetchLibraryPlaybackState,
  LIBRARY_MAX_TRACKS,
  playLibraryTrack,
  probeActiveTabForLibrary,
  stopLibraryPlayback
} from './library-store.mjs';
import {parseSubtitleFile} from './subtitle-import.mjs';
import {applyBackupRestore, exportLibraryToZipBytes, inspectZipBackup} from './zip-codec.mjs';

const PAGE_SIZE = 25;

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtBytes(bytes) {
  const b = Number(bytes) || 0;
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / (1024 * 1024)).toFixed(2)} MB`;
}

function fmtDuration(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
  return `${m}:${String(rem).padStart(2, '0')}`;
}

function downloadBlobFile(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

export function createLibraryController({
  getExactEngineRefs,
  getSettings,
  mutateSettings,
  languageName,
  onSetSwitch,
  onShowToast,
  onConfirm,
  onSyncAllViews,
  onTabTransition,
  onRefreshMotion
}) {
  const getStore = () => {
    const {Exact, cache} = getExactEngineRefs();
    return createLibraryStore({engine: Exact, cache});
  };

  let activeTab = 'saved';
  let savedQuery = '';
  let savedFilter = 'all';
  let savedSort = 'recent';
  let multiSelectMode = false;
  let visibleLimit = PAGE_SIZE;
  const selectedKeys = new Set();

  let activeTabInfo = null; // { tabId, url, title, videos }
  let manualPlayback = null; // { active, entry, tabId }

  // Import Draft State
  let importState = {
    filename: '',
    rawText: '',
    rawBytes: null,
    parsed: null,
    error: '',
    duplicate: null,
    title: '',
    role: 'translated',
    sourceLanguage: 'ja',
    targetLanguage: 'en',
    attachToVideo: true,
    selectedVideoIdx: 0,
    pasteOpen: false
  };

  // Backup / Restore State
  let omitVideoUrls = false;
  let backupScope = 'all'; // 'all' | 'imported' | 'selected'
  let backupAbort = null;
  let backupBusy = false;
  let backupProgressText = '';
  let restoreAbort = null;
  let restoreBusy = false;
  let restorePreview = null; // { inspected, conflictMode, error, progressText }
  let driveState = null;
  let driveSetup = null;
  let driveBackupsList = null;
  let driveBusy = false;
  let driveSetupExpanded = false;

  const $ = (id) => document.getElementById(id);

  function updateHeaderCount(stats) {
    const count = stats?.files || 0;
    const badge = $('libCountBadge');
    const sub = $('libCountSubtitle');
    if (badge) badge.textContent = String(count);
    if (sub) sub.textContent = `${count.toLocaleString()} / ${LIBRARY_MAX_TRACKS.toLocaleString()} tracks`;
  }

  async function refreshActiveTabContext() {
    const [probe, playback] = await Promise.all([
      probeActiveTabForLibrary(),
      fetchLibraryPlaybackState()
    ]);
    if (probe) activeTabInfo = probe;
    manualPlayback = playback;
    return {probe, playback};
  }

  /* ================= TAB NAVIGATION ================= */
  function switchTab(nextTab, {animate = true} = {}) {
    if (!['saved', 'import', 'backup'].includes(nextTab)) return;
    const order = ['saved', 'import', 'backup'];
    const prevIdx = order.indexOf(activeTab);
    const nextIdx = order.indexOf(nextTab);
    const prevTab = activeTab;
    activeTab = nextTab;
    document.querySelectorAll('#libMainTabs [data-lib-tab]').forEach((btn) => {
      const on = btn.dataset.libTab === nextTab;
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-selected', String(on));
    });
    const panes = {
      saved: $('libPaneSaved'),
      import: $('libPaneImport'),
      backup: $('libPaneBackup')
    };
    Object.entries(panes).forEach(([k, el]) => {
      if (el) el.hidden = k !== nextTab;
    });
    if (animate && prevTab !== nextTab) {
      onTabTransition?.(panes[nextTab], {
        tablistEl: $('libMainTabs'),
        direction: nextIdx >= prevIdx ? 1 : -1
      });
    }
    void renderCurrentTab().then(() => onRefreshMotion?.());
  }

  /* ================= TAB 1: SAVED ================= */
  async function renderSavedTab() {
    const pane = $('libPaneSaved');
    if (!pane) return;
    const store = getStore();
    const [{items, totalCount, stats}, playback] = await Promise.all([
      store.listTracks({query: savedQuery, filter: savedFilter, sort: savedSort}),
      fetchLibraryPlaybackState()
    ]);
    manualPlayback = playback;
    updateHeaderCount(stats);

    const pct = Math.min(100, Math.round(((stats.files || 0) / LIBRARY_MAX_TRACKS) * 100));
    const capTone = stats.atCapacity ? 'bad' : stats.nearCapacity ? 'warn' : 'good';
    const capNote = stats.atCapacity
      ? 'Library limit reached (1,000 tracks). Delete tracks to import or save more.'
      : stats.nearCapacity
        ? `Approaching 1,000-track limit (${stats.files}/1,000). Imported tracks never auto-expire.`
        : `${stats.importedFiles || 0} imported (protected) · ${stats.aiFiles || 0} AI · ${stats.cachedFiles || 0} cached`;

    const s = getSettings();
    const cs = s.captionStyle || {};
    const rawMs = cs.delayMode === 'auto' ? 0 : Math.max(-3000, Math.min(3000, Number(cs.delayMs) || 0));
    const delaySec = Math.round((rawMs / 1000) * 100) / 100;
    const delayFmt = rawMs === 0 ? 'Auto' : (delaySec < 0 ? `-${Math.abs(delaySec)}s` : `+${delaySec}s`);

    const slice = items.slice(0, visibleLimit);
    const hasMore = items.length > slice.length;
    const selectedCount = [...selectedKeys].filter((k) => items.some((it) => it.key === k)).length;

    pane.innerHTML = `
      <div class="ob-glass lib-cap-card ${capTone}">
        <div class="lib-cap-top">
          <b>${stats.files || 0} / ${LIBRARY_MAX_TRACKS.toLocaleString()} tracks</b>
          <span class="tabular-nums">${fmtBytes(stats.bytes)} · ${pct}%</span>
        </div>
        <div class="lib-cap-track" aria-hidden="true">
          <div class="lib-cap-fill" style="transform:scaleX(${(pct / 100).toFixed(3)})"></div>
        </div>
        <p class="lib-cap-note">${esc(capNote)}</p>
      </div>

      ${manualPlayback?.active && manualPlayback.entry ? `
        <div class="ob-glass lib-playing-card">
          <div class="lib-playing-top">
            <span class="ob-status-dot active active-pulse"></span>
            <div class="lib-playing-copy">
              <b>Playing on active tab</b>
              <small>${esc(manualPlayback.entry.title || 'Saved track')}</small>
            </div>
            <button type="button" class="mini-glass-btn ob-pill-glass" id="libStopPlayingBtn">
              <span class="ic-slot">${iconMarkup('square')}</span><span>Stop</span>
            </button>
          </div>
          <div class="lib-playing-offset">
            <span>Timing offset</span>
            <input type="range" class="ob-range" id="libQuickDelayRange" min="-3000" max="3000" step="50" value="${rawMs}" aria-label="Timing offset">
            <span class="tabular-nums" id="libQuickDelayVal">${esc(delayFmt)}</span>
          </div>
        </div>
      ` : ''}

      <div class="lib-toolbar">
        <div class="search-field ob-glass-soft lib-search">
          <span class="ic-slot">${iconMarkup('search')}</span>
          <input type="search" id="libSearchInput" value="${esc(savedQuery)}" placeholder="Search title, URL, language…" aria-label="Search saved tracks">
        </div>
        <select id="libSortSelect" class="lib-sort-select ob-glass-soft" aria-label="Sort saved tracks">
          <option value="recent"${savedSort === 'recent' ? ' selected' : ''}>Recent</option>
          <option value="title"${savedSort === 'title' ? ' selected' : ''}>Title</option>
        </select>
        <button type="button" class="mini-glass-btn ob-pill-glass${multiSelectMode ? ' active' : ''}" id="libSelectModeBtn">
          <span>${multiSelectMode ? 'Done' : 'Select'}</span>
        </button>
      </div>

      <div class="lib-filters" role="tablist" aria-label="Filter library tracks">
        ${[
          ['all', `All (${totalCount})`],
          ['imported', `Imported (${stats.importedFiles || 0})`],
          ['ai', `AI (${stats.aiFiles || 0})`],
          ['cached', `Cached (${stats.cachedFiles || 0})`]
        ].map(([id, lbl]) => `
          <button type="button" class="lib-filter-chip ob-pill-glass${savedFilter === id ? ' active' : ''}" data-lib-filter="${id}" role="tab" aria-selected="${savedFilter === id}">
            ${esc(lbl)}
          </button>
        `).join('')}
      </div>

      ${multiSelectMode ? `
        <div class="ob-glass-soft lib-bulk-bar">
          <span class="tabular-nums">${selectedCount} selected</span>
          <div class="lib-bulk-actions">
            <button type="button" class="mini-glass-btn ob-pill-glass" id="libBulkAllBtn">${selectedCount === items.length && items.length ? 'Deselect visible' : 'Select all'}</button>
            ${selectedCount ? `<button type="button" class="mini-glass-btn ob-pill-glass" id="libBulkClearBtn">Clear</button>` : ''}
            <button type="button" class="mini-glass-btn ob-pill-glass" id="libBulkZipBtn"${selectedCount ? '' : ' disabled'}>
              <span class="ic-slot">${iconMarkup('archive')}</span><span>Export ZIP</span>
            </button>
            <button type="button" class="mini-glass-btn ob-pill-glass danger-btn" id="libBulkDeleteBtn"${selectedCount ? '' : ' disabled'}>
              <span class="ic-slot" data-icon="trash">${iconMarkup('trash')}</span><span>Delete</span>
            </button>
          </div>
        </div>
      ` : ''}

      <div class="lib-saved-list" id="libSavedList"></div>

      ${hasMore ? `
        <button type="button" class="ob-pill-glass compact-sec lib-more-btn" id="libLoadMoreBtn">
          Show ${Math.min(PAGE_SIZE, items.length - slice.length)} more (${items.length - slice.length} remaining)
        </button>
      ` : ''}
    `;

    const listEl = $('libSavedList');
    if (listEl) {
      if (!slice.length) {
        const empty = document.createElement('div');
        empty.className = 'ob-glass-soft lib-empty';
        empty.innerHTML = `
          <b>${totalCount ? 'No matching tracks' : 'Your Caption Library is empty'}</b>
          <p>${totalCount
            ? 'Try a different search query or switch the filter pill above.'
            : 'Import an SRT/VTT/ASS subtitle file or finish Precision Mode captions to build your library.'}</p>
          ${!totalCount ? '<button type="button" class="ob-primary compact-cta" id="libEmptyImportBtn">Import subtitle file</button>' : ''}
        `;
        listEl.replaceChildren(empty);
        $('libEmptyImportBtn')?.addEventListener('click', () => switchTab('import'));
      } else {
        const frag = document.createDocumentFragment();
        for (const item of slice) {
          const card = document.createElement('div');
          const isChecked = selectedKeys.has(item.key);
          const isPlayingThis = Boolean(manualPlayback?.active && manualPlayback.entry?.key === item.key);
          card.className = `ob-glass-soft lib-saved-card lingo-interactive${isPlayingThis ? ' is-playing' : ''}`;
          card.dataset.key = item.key;

          const langPair = item.role === 'original'
            ? `Original · ${String(item.sourceLanguage || 'auto').toUpperCase()}`
            : `${String(item.sourceLanguage || 'auto').toUpperCase()} → ${String(item.targetLanguage || 'en').toUpperCase()}`;
          const kindLabel = item.displayKind === 'imported'
            ? (item.format ? `Imported · ${String(item.format).toUpperCase()}` : 'Imported')
            : item.displayKind === 'ai' ? 'Precision AI' : 'Cached';

          card.innerHTML = `
            ${multiSelectMode ? `
              <label class="lib-check-wrap">
                <input type="checkbox" class="lib-row-check" ${isChecked ? 'checked' : ''} aria-label="Select track">
              </label>
            ` : ''}
            <div class="lib-row-body">
              <div class="lib-row-top">
                <b class="lib-row-title" dir="auto"></b>
                <span class="lib-kind-pill ${esc(item.displayKind)}">${esc(kindLabel)}</span>
              </div>
              <div class="lib-row-meta tabular-nums">
                <span>${esc(langPair)}</span>
                <span>·</span>
                <span>${item.cueCount || 0} cues</span>
                ${item.duration ? `<span>·</span><span>${fmtDuration(item.duration)}</span>` : ''}
                <span>·</span>
                <span>${fmtBytes(item.bytes)}</span>
              </div>
            </div>
            <div class="lib-row-actions">
              <button type="button" class="mini-icon-btn lib-use-btn${isPlayingThis ? ' active' : ''}" title="${isPlayingThis ? 'Playing on tab' : 'Use on current video'}" aria-label="Use on current video">
                <span class="ic-slot" data-icon="play">${iconMarkup(isPlayingThis ? 'square' : 'play')}</span>
              </button>
              <button type="button" class="mini-icon-btn lib-dl-btn" title="Download SRT" aria-label="Download SRT">
                <span class="ic-slot" data-icon="download">${iconMarkup('download')}</span>
              </button>
              <button type="button" class="mini-icon-btn danger-btn lib-del-btn" title="Delete track" aria-label="Delete track">
                <span class="ic-slot" data-icon="trash">${iconMarkup('trash')}</span>
              </button>
            </div>
          `;
          // Populate title strictly via textContent (XSS safe)
          const titleEl = card.querySelector('.lib-row-title');
          if (titleEl) {
            titleEl.textContent = item.displayTitle;
            titleEl.title = item.displayTitle;
          }

          card.querySelector('.lib-row-check')?.addEventListener('change', (e) => {
            if (e.target.checked) selectedKeys.add(item.key);
            else selectedKeys.delete(item.key);
            void renderSavedTab();
          });

          card.querySelector('.lib-use-btn')?.addEventListener('click', async () => {
            if (isPlayingThis) {
              await stopLibraryPlayback();
              onShowToast('Stopped library captions');
              void renderSavedTab();
              return;
            }
            await activateTrackOnCurrentVideo(item.key, item.displayTitle);
          });

          card.querySelector('.lib-dl-btn')?.addEventListener('click', async () => {
            try {
              const out = await store.exportTrackSRT(item.key);
              downloadBlobFile(new Blob(['\ufeff', out.text], {type: 'application/x-subrip'}), out.filename);
              onShowToast(`Saved ${out.filename}`);
            } catch (err) {
              onShowToast(err?.message || 'Could not export SRT');
            }
          });

          card.querySelector('.lib-del-btn')?.addEventListener('click', () => {
            const isProtected = item.displayKind === 'imported';
            onConfirm({
              title: isProtected ? 'Delete imported subtitle track?' : 'Delete saved caption track?',
              body: `"${item.displayTitle}" (${item.cueCount || 0} cues) will be permanently removed from this device.`,
              confirmText: 'Delete',
              onConfirm: async () => {
                if (manualPlayback?.active && manualPlayback.entry?.key === item.key) {
                  await stopLibraryPlayback();
                }
                selectedKeys.delete(item.key);
                await store.deleteTrack(item.key);
                onShowToast('Track deleted');
                void renderSavedTab();
              }
            });
          });

          frag.appendChild(card);
        }
        listEl.replaceChildren(frag);
      }
    }

    // Bind toolbar & playback handlers cleanly
    $('libStopPlayingBtn')?.addEventListener('click', async () => {
      await stopLibraryPlayback();
      onShowToast('Stopped library captions');
      void renderSavedTab();
    });
    const quickDelay = $('libQuickDelayRange');
    if (quickDelay) {
      quickDelay.addEventListener('input', () => {
        const ms = Math.max(-3000, Math.min(3000, Number(quickDelay.value) || 0));
        const mode = ms === 0 ? 'auto' : 'manual';
        const sec = Math.round((ms / 1000) * 100) / 100;
        const lbl = $('libQuickDelayVal');
        if (lbl) lbl.textContent = ms === 0 ? 'Auto' : (sec < 0 ? `-${Math.abs(sec)}s` : `+${sec}s`);
        mutateSettings((cfg) => {
          cfg.captionStyle.delayMode = mode;
          cfg.captionStyle.delayMs = ms;
        }, {immediate: false});
        onSyncAllViews?.();
      });
    }

    const searchInput = $('libSearchInput');
    if (searchInput) {
      searchInput.addEventListener('input', () => {
        const pos = searchInput.selectionStart;
        savedQuery = searchInput.value;
        visibleLimit = PAGE_SIZE;
        void renderSavedTab().then(() => {
          const nextEl = $('libSearchInput');
          if (nextEl) {
            nextEl.focus();
            if (Number.isInteger(pos)) nextEl.setSelectionRange(pos, pos);
          }
        });
      });
    }

    $('libSortSelect')?.addEventListener('change', (e) => {
      savedSort = e.target.value;
      visibleLimit = PAGE_SIZE;
      void renderSavedTab();
    });

    $('libSelectModeBtn')?.addEventListener('click', () => {
      multiSelectMode = !multiSelectMode;
      if (!multiSelectMode) selectedKeys.clear();
      void renderSavedTab();
    });

    document.querySelectorAll('[data-lib-filter]').forEach((btn) => {
      btn.addEventListener('click', () => {
        savedFilter = btn.dataset.libFilter;
        visibleLimit = PAGE_SIZE;
        void renderSavedTab();
      });
    });

    $('libBulkAllBtn')?.addEventListener('click', () => {
      const allFilteredSelected = items.length && items.every((it) => selectedKeys.has(it.key));
      if (allFilteredSelected) {
        for (const it of items) selectedKeys.delete(it.key);
      } else {
        for (const it of items) selectedKeys.add(it.key);
      }
      void renderSavedTab();
    });

    $('libBulkClearBtn')?.addEventListener('click', () => {
      selectedKeys.clear();
      void renderSavedTab();
    });

    $('libBulkZipBtn')?.addEventListener('click', async () => {
      backupScope = 'selected';
      switchTab('backup');
    });

    $('libBulkDeleteBtn')?.addEventListener('click', () => {
      const targetKeys = [...selectedKeys].filter((k) => items.some((it) => it.key === k));
      if (!targetKeys.length) return;
      onConfirm({
        title: `Delete ${targetKeys.length} selected caption ${targetKeys.length === 1 ? 'record' : 'records'}?`,
        body: 'Removes only these selected caption records from IndexedDB. Shared cached audio or unrelated saved tracks stay untouched.',
        confirmText: `Delete ${targetKeys.length}`,
        onConfirm: async () => {
          if (manualPlayback?.active && selectedKeys.has(manualPlayback.entry?.key)) {
            await stopLibraryPlayback();
          }
          let removed = 0;
          let failed = 0;
          const results = await Promise.allSettled(targetKeys.map((k) => store.deleteTrack(k)));
          results.forEach((r, idx) => {
            if (r.status === 'fulfilled') {
              removed += 1;
              selectedKeys.delete(targetKeys[idx]);
            } else {
              failed += 1;
            }
          });
          onShowToast(failed ? `Deleted ${removed} tracks (${failed} failed)` : `Deleted ${removed} tracks`);
          void renderSavedTab();
        }
      });
    });

    $('libLoadMoreBtn')?.addEventListener('click', () => {
      visibleLimit += PAGE_SIZE;
      void renderSavedTab();
    });
  }

  async function activateTrackOnCurrentVideo(key, title) {
    try {
      const probe = await probeActiveTabForLibrary();
      activeTabInfo = probe || activeTabInfo;
      const videos = probe?.videos || [];
      if (videos.length > 1) {
        const optionsHtml = videos.map((v, idx) =>
          `<option value="${idx}">Video ${idx + 1} (${esc(v.label)})</option>`
        ).join('');
        onConfirm({
          title: 'Choose target video element',
          body: `Multiple videos detected on "${(probe?.title || 'this page').slice(0, 40)}". Select which video should display "${title}":`,
          confirmText: 'Start playback',
          onConfirm: async () => {
            const sel = document.getElementById('libDynamicVideoSelect');
            const vIdx = sel ? Number(sel.value) : 0;
            const chosen = videos[vIdx] || videos[0];
            await playLibraryTrack(key, {
              tabId: probe?.tabId ?? null,
              frameUrl: chosen?.frameUrl || '',
              videoIndex: chosen?.index ?? 0
            });
            onShowToast(`Now playing "${title}"`);
            void renderSavedTab();
          }
        });
        const confirmBody = document.getElementById('confirmBody');
        if (confirmBody) {
          const selectEl = document.createElement('select');
          selectEl.id = 'libDynamicVideoSelect';
          selectEl.className = 'ob-glass-soft lib-sort-select';
          selectEl.style.marginTop = '8px';
          selectEl.style.width = '100%';
          selectEl.innerHTML = optionsHtml;
          confirmBody.appendChild(selectEl);
        }
        return;
      }
      const res = await playLibraryTrack(key, {
        tabId: probe?.tabId ?? null,
        frameUrl: videos[0]?.frameUrl || '',
        videoIndex: videos[0]?.index ?? null
      });
      onShowToast(`Now playing "${res.title}" (${res.cueCount} cues)`);
      void renderSavedTab();
    } catch (err) {
      const code = String(err?.message || err);
      onShowToast(code === 'active_tab_missing'
        ? 'Open a video tab first to play subtitles.'
        : `Could not attach subtitles (${code}).`);
    }
  }

  /* ================= TAB 2: IMPORT ================= */
  async function handleSubtitleInput({filename = '', rawBytes = null, rawText = ''}) {
    const store = getStore();
    importState.filename = filename || importState.filename;
    importState.rawBytes = rawBytes;
    importState.rawText = rawText;
    importState.error = '';
    importState.parsed = null;
    importState.duplicate = null;

    if (!importState.title && filename) {
      importState.title = filename.replace(/\.[^.]+$/, '');
    } else if (!importState.title && activeTabInfo?.title) {
      importState.title = activeTabInfo.title;
    }

    try {
      const input = rawBytes || rawText;
      const parsed = await parseSubtitleFile(input, {
        filename: filename || importState.filename,
        role: importState.role
      });
      importState.parsed = parsed;
      importState.duplicate = await store.findDuplicate(parsed.contentHash);
    } catch (err) {
      const code = String(err?.message || 'import_failed');
      importState.error = code.startsWith('subtitle_too_large')
        ? 'File exceeds the 10 MiB subtitle size limit.'
        : code === 'subtitle_binary_rejected'
          ? 'Binary payloads are not accepted. Choose a UTF-8 .srt, .vtt, .ass, or .ssa file.'
          : code === 'subtitle_unsupported_format'
            ? 'Unrecognized format. Supported formats: SRT, WebVTT (.vtt), ASS/SSA.'
            : code === 'subtitle_no_valid_cues'
              ? 'No valid timed subtitle cues were found in this file.'
              : code === 'subtitle_empty'
                ? 'Subtitle input is empty.'
                : `Parse error: ${code}`;
    }
    void renderImportTab();
  }

  function langOptionsHtml(selectedCode, includeAuto = false) {
    const opts = [];
    if (includeAuto) opts.push(`<option value="auto"${selectedCode === 'auto' ? ' selected' : ''}>Auto-detect</option>`);
    for (const code of LANGUAGES) {
      const lbl = languageName ? languageName(code) : code;
      opts.push(`<option value="${esc(code)}"${code === selectedCode ? ' selected' : ''}>${esc(lbl)} (${esc(code)})</option>`);
    }
    return opts.join('');
  }

  async function renderImportTab() {
    const pane = $('libPaneImport');
    if (!pane) return;
    if (!activeTabInfo) await refreshActiveTabContext();

    const s = getSettings();
    if (!importState.targetLanguage) importState.targetLanguage = s.targetLanguage || 'en';
    const parsed = importState.parsed;
    const videos = activeTabInfo?.videos || [];

    pane.innerHTML = `
      <div class="ob-glass lib-dropzone" id="libImportDropzone">
        <span class="ob-icon-badge"><span class="ic-slot">${iconMarkup('upload')}</span></span>
        <div class="lib-drop-copy">
          <b>${parsed ? esc(importState.filename || 'Pasted subtitle text') : 'Drop SRT, VTT, or ASS/SSA here'}</b>
          <small>UTF-8 up to 10 MiB · Zero AI calls · Saved locally</small>
        </div>
        <div class="btn-pair">
          <button type="button" class="ob-pill-glass compact-sec" id="libChooseFileBtn">Choose file</button>
          <button type="button" class="ob-pill-glass compact-sec" id="libTogglePasteBtn">${importState.pasteOpen ? 'Hide paste box' : 'Paste text'}</button>
        </div>
        <input type="file" id="libFileInput" accept=".srt,.vtt,.ass,.ssa,text/plain" hidden>
      </div>

      ${importState.pasteOpen ? `
        <div class="ob-glass-soft lib-paste-box">
          <textarea id="libPasteArea" rows="4" placeholder="Paste SRT, WEBVTT, or ASS/SSA text here…">${esc(importState.rawText)}</textarea>
          <div class="btn-pair">
            <button type="button" class="ob-primary compact-cta" id="libParsePasteBtn">Parse text</button>
          </div>
        </div>
      ` : ''}

      ${importState.error ? `<div class="ob-glass lib-error-banner">${esc(importState.error)}</div>` : ''}

      ${parsed ? `
        <div class="ob-glass studio-card lib-import-form">
          <div class="ses-sec-head">
            <b>Track details &amp; preview</b>
            <span class="set-pill good">${esc(parsed.format.toUpperCase())} · ${parsed.cueCount} cues</span>
          </div>

          <label class="lib-field">
            <span>Track title</span>
            <input type="text" class="ob-glass-soft lib-text-input" id="libImportTitle" value="${esc(importState.title)}" placeholder="Episode or video title">
          </label>

          <div class="lib-two-col">
            <label class="lib-field">
              <span>Role</span>
              <select class="ob-glass-soft lib-sort-select" id="libImportRole">
                <option value="translated"${importState.role === 'translated' ? ' selected' : ''}>Translated captions</option>
                <option value="original"${importState.role === 'original' ? ' selected' : ''}>Original captions</option>
              </select>
            </label>
            <label class="lib-field">
              <span>${importState.role === 'original' ? 'Spoken language' : 'Target language'}</span>
              <select class="ob-glass-soft lib-sort-select" id="libImportTargetLang">
                ${langOptionsHtml(importState.role === 'original' ? importState.sourceLanguage : importState.targetLanguage, importState.role === 'original')}
              </select>
            </label>
          </div>

          ${importState.role === 'translated' ? `
            <label class="lib-field">
              <span>Original source language (optional)</span>
              <select class="ob-glass-soft lib-sort-select" id="libImportSourceLang">
                ${langOptionsHtml(importState.sourceLanguage || 'auto', true)}
              </select>
            </label>
          ` : ''}

          <div class="control-row">
            <label for="libAttachVideoSwitch">Associate with current tab video</label>
            <button type="button" class="ob-switch${importState.attachToVideo ? ' on' : ''}" id="libAttachVideoSwitch" role="switch" aria-checked="${importState.attachToVideo}">
              <span class="ob-switch-thumb" aria-hidden="true"></span>
            </button>
          </div>

          ${importState.attachToVideo ? `
            <div class="lib-video-assoc ob-glass-soft">
              <div class="lib-video-meta">
                <b>${esc(activeTabInfo?.title || 'No active web video tab')}</b>
                <small>${esc(activeTabInfo?.url || 'Open a video tab to attach directly')}</small>
              </div>
              <button type="button" class="mini-glass-btn ob-pill-glass" id="libRefreshTabBtn">
                <span class="ic-slot">${iconMarkup('refresh')}</span>
              </button>
            </div>
            ${videos.length > 1 ? `
              <label class="lib-field">
                <span>Target &lt;video&gt; (${videos.length} found)</span>
                <select class="ob-glass-soft lib-sort-select" id="libImportVideoSelect">
                  ${videos.map((v, i) => `<option value="${i}"${i === importState.selectedVideoIdx ? ' selected' : ''}>Video ${i + 1} (${esc(v.label)})</option>`).join('')}
                </select>
              </label>
            ` : ''}
          ` : ''}

          ${parsed.warnings.length ? `
            <div class="lib-warn-list">
              ${parsed.warnings.map((w) => `<p>• ${esc(w)}</p>`).join('')}
            </div>
          ` : ''}

          ${importState.duplicate ? `
            <div class="lib-warn-list">
              <p>Duplicate track already saved ("${esc(importState.duplicate.title || importState.duplicate.key)}"). Saving will keep a separate copy unless you delete the older one.</p>
            </div>
          ` : ''}

          <div class="lib-cue-preview ob-glass-soft" id="libCuePreview"></div>

          <div class="btn-pair">
            <button type="button" class="ob-primary compact-cta" id="libImportSaveUseBtn">Save &amp; Use</button>
            <button type="button" class="ob-pill-glass compact-sec" id="libImportSaveOnlyBtn">Save only</button>
          </div>
        </div>
      ` : ''}
    `;

    // Safely render first 3 cue lines via textContent
    const prevEl = $('libCuePreview');
    if (prevEl && parsed) {
      const frag = document.createDocumentFragment();
      for (const cue of parsed.cues.slice(0, 3)) {
        const row = document.createElement('div');
        row.className = 'lib-cue-line';
        const ts = document.createElement('span');
        ts.className = 'tabular-nums';
        ts.textContent = `${fmtDuration(cue.start)} → ${fmtDuration(cue.end)}`;
        const txt = document.createElement('p');
        txt.dir = 'auto';
        txt.textContent = cue.translated || cue.source || '';
        row.append(ts, txt);
        frag.appendChild(row);
      }
      prevEl.replaceChildren(frag);
    }

    // Bind Import controls
    const dz = $('libImportDropzone');
    const fi = $('libFileInput');
    $('libChooseFileBtn')?.addEventListener('click', () => fi?.click());
    fi?.addEventListener('change', async () => {
      const f = fi.files?.[0];
      if (!f) return;
      const bytes = new Uint8Array(await f.arrayBuffer());
      await handleSubtitleInput({filename: f.name, rawBytes: bytes, rawText: ''});
    });
    if (dz) {
      dz.addEventListener('dragover', (e) => { e.preventDefault(); dz.classList.add('is-drag'); });
      dz.addEventListener('dragleave', () => dz.classList.remove('is-drag'));
      dz.addEventListener('drop', async (e) => {
        e.preventDefault();
        dz.classList.remove('is-drag');
        const f = e.dataTransfer?.files?.[0];
        if (!f) return;
        const bytes = new Uint8Array(await f.arrayBuffer());
        await handleSubtitleInput({filename: f.name, rawBytes: bytes, rawText: ''});
      });
    }
    $('libTogglePasteBtn')?.addEventListener('click', () => {
      importState.pasteOpen = !importState.pasteOpen;
      void renderImportTab();
    });
    $('libParsePasteBtn')?.addEventListener('click', async () => {
      const txt = $('libPasteArea')?.value || '';
      importState.rawText = txt;
      await handleSubtitleInput({filename: importState.filename || 'pasted.srt', rawText: txt, rawBytes: null});
    });

    $('libImportTitle')?.addEventListener('input', (e) => { importState.title = e.target.value; });
    $('libImportRole')?.addEventListener('change', async (e) => {
      importState.role = e.target.value === 'original' ? 'original' : 'translated';
      if (importState.rawBytes || importState.rawText) {
        await handleSubtitleInput({
          filename: importState.filename,
          rawBytes: importState.rawBytes,
          rawText: importState.rawText
        });
      }
    });
    $('libImportTargetLang')?.addEventListener('change', (e) => {
      if (importState.role === 'original') importState.sourceLanguage = e.target.value;
      else importState.targetLanguage = e.target.value;
    });
    $('libImportSourceLang')?.addEventListener('change', (e) => {
      importState.sourceLanguage = e.target.value;
    });
    $('libAttachVideoSwitch')?.addEventListener('click', () => {
      importState.attachToVideo = !importState.attachToVideo;
      void renderImportTab();
    });
    $('libRefreshTabBtn')?.addEventListener('click', async () => {
      await refreshActiveTabContext();
      void renderImportTab();
    });
    $('libImportVideoSelect')?.addEventListener('change', (e) => {
      importState.selectedVideoIdx = Number(e.target.value) || 0;
    });

    const saveImport = async (andUse) => {
      if (!importState.parsed) return;
      try {
        const store = getStore();
        const saved = await store.saveImportedTrack({
          title: importState.title || importState.filename || activeTabInfo?.title || 'Imported captions',
          url: importState.attachToVideo ? (activeTabInfo?.url || '') : '',
          duration: Math.max(
            importState.parsed.durationSec || 0,
            videos[importState.selectedVideoIdx]?.duration || 0
          ),
          sourceLanguage: importState.sourceLanguage || 'auto',
          targetLanguage: importState.targetLanguage || 'en',
          role: importState.role,
          format: importState.parsed.format,
          cues: importState.parsed.cues,
          contentHash: importState.parsed.contentHash,
          attachToVideo: importState.attachToVideo && Boolean(activeTabInfo?.url)
        });
        if (andUse) {
          const chosen = videos[importState.selectedVideoIdx] || videos[0];
          await playLibraryTrack(saved.key, {
            tabId: activeTabInfo?.tabId ?? null,
            frameUrl: chosen?.frameUrl || '',
            videoIndex: chosen?.index ?? null
          });
          onShowToast(`Saved & playing "${importState.title || 'track'}"`);
        } else {
          onShowToast('Saved subtitle track to library');
        }
        importState = {
          ...importState,
          filename: '',
          rawText: '',
          rawBytes: null,
          parsed: null,
          error: '',
          duplicate: null,
          title: '',
          pasteOpen: false
        };
        switchTab('saved');
      } catch (err) {
        onShowToast(err?.message === 'library_capacity_reached'
          ? 'Library is full (1,000 tracks). Delete old tracks first.'
          : `Import failed: ${err?.message || 'error'}`);
      }
    };

    $('libImportSaveOnlyBtn')?.addEventListener('click', () => void saveImport(false));
    $('libImportSaveUseBtn')?.addEventListener('click', () => void saveImport(true));
  }

  /* ================= TAB 3: BACKUP (LOCAL ZIP + OPTIONAL DRIVE) ================= */
  async function renderBackupTab() {
    const pane = $('libPaneBackup');
    if (!pane) return;
    const store = getStore();
    const [{stats}, dState] = await Promise.all([
      store.listTracks({filter: 'all'}),
      loadDriveState()
    ]);
    driveState = dState;
    driveSetup = resolveDriveSetupStatus(dState);
    updateHeaderCount(stats);

    const selectedInSaved = [...selectedKeys];
    const hasSelected = selectedInSaved.length > 0;
    if (backupScope === 'selected' && !hasSelected) backupScope = 'all';

    const driveStatusLabel = driveState.connected
      ? 'Connected'
      : (driveSetup.configured ? 'Disconnected' : 'Setup required');
    const driveStatusTone = driveState.connected ? 'good' : (driveSetup.configured ? '' : 'warn');
    const lastBackupLabel = driveState.lastBackupAt
      ? `${new Date(driveState.lastBackupAt).toLocaleString()} (${driveState.lastBackupTrackCount} tracks)`
      : 'Never backed up';

    pane.innerHTML = `
      <!-- Local ZIP Export -->
      <div class="ob-glass studio-card">
        <div class="ses-sec-head">
          <b>Local Backup (.zip)</b>
          <span class="set-pill good tabular-nums">${stats.files || 0} ${(stats.files || 0) === 1 ? 'track' : 'tracks'}</span>
        </div>
        <p class="helper-note">Exports normalized SRT + VTT files with manifest checksums. API keys, OAuth tokens, audio, and debug logs are never included.</p>
        <div class="lib-filters">
          <button type="button" class="lib-filter-chip ob-pill-glass${backupScope === 'all' ? ' active' : ''}" data-bscope="all">All (${stats.files || 0})</button>
          <button type="button" class="lib-filter-chip ob-pill-glass${backupScope === 'imported' ? ' active' : ''}" data-bscope="imported">Imported (${stats.importedFiles || 0})</button>
          ${hasSelected ? `<button type="button" class="lib-filter-chip ob-pill-glass${backupScope === 'selected' ? ' active' : ''}" data-bscope="selected">Selected (${selectedInSaved.length})</button>` : ''}
        </div>
        <div class="control-row">
          <label for="libOmitUrlsSwitch">Omit video URLs (privacy mode)</label>
          <button type="button" class="ob-switch${omitVideoUrls ? ' on' : ''}" id="libOmitUrlsSwitch" role="switch" aria-checked="${omitVideoUrls}">
            <span class="ob-switch-thumb" aria-hidden="true"></span>
          </button>
        </div>
        ${backupProgressText ? `<p class="lib-progress-note">${esc(backupProgressText)}</p>` : ''}
        <div class="btn-pair">
          <button type="button" class="ob-primary compact-cta" id="libExportZipBtn"${backupBusy || !stats.files ? ' disabled' : ''}>
            <span class="ic-slot" data-icon="download">${iconMarkup('download')}</span>
            <span>${backupBusy ? 'Creating ZIP…' : 'Export ZIP'}</span>
          </button>
          ${backupBusy ? `<button type="button" class="ob-pill-glass compact-sec" id="libCancelExportBtn">Cancel</button>` : ''}
        </div>
      </div>

      <!-- Local ZIP Restore -->
      <div class="ob-glass studio-card">
        <div class="ses-sec-head">
          <b>Restore from ZIP</b>
          <span class="set-pill">Verified</span>
        </div>
        <p class="helper-note">Validates paths, zip-bomb bounds, and SHA-256 checksums before touching your library.</p>
        <input type="file" id="libRestoreZipInput" accept=".zip,application/zip" hidden>
        <button type="button" class="ob-pill-glass compact-sec" id="libPickRestoreZipBtn"${restoreBusy ? ' disabled' : ''}>
          Choose backup .zip
        </button>

        ${restorePreview?.error ? `<div class="lib-error-banner">${esc(restorePreview.error)}</div>` : ''}

        ${restorePreview?.inspected ? `
          <div class="ob-glass-soft lib-restore-preview">
            <div class="ses-sec-head">
              <b>Ready to restore ${restorePreview.inspected.totalCount} ${restorePreview.inspected.totalCount === 1 ? 'track' : 'tracks'}</b>
              <span class="set-pill${restorePreview.inspected.conflictCount ? ' warn' : ' good'}">${restorePreview.inspected.conflictCount} ${restorePreview.inspected.conflictCount === 1 ? 'duplicate' : 'duplicates'}</span>
            </div>
            ${restorePreview.inspected.warnings.map((w) => `<p class="lib-warn-line">• ${esc(w)}</p>`).join('')}
            ${restorePreview.inspected.conflictCount ? `
              <label class="lib-field">
                <span>If duplicate tracks exist</span>
                <select class="ob-glass-soft lib-sort-select" id="libConflictModeSelect">
                  <option value="keep-both"${restorePreview.conflictMode === 'keep-both' ? ' selected' : ''}>Keep both (add copy)</option>
                  <option value="replace"${restorePreview.conflictMode === 'replace' ? ' selected' : ''}>Replace existing (atomic rollback on error)</option>
                  <option value="skip"${restorePreview.conflictMode === 'skip' ? ' selected' : ''}>Skip duplicates</option>
                </select>
              </label>
            ` : ''}
            ${restorePreview.progressText ? `<p class="lib-progress-note">${esc(restorePreview.progressText)}</p>` : ''}
            <div class="btn-pair">
              <button type="button" class="ob-primary compact-cta" id="libApplyRestoreBtn"${restoreBusy ? ' disabled' : ''}>
                ${restoreBusy ? 'Restoring…' : 'Restore now'}
              </button>
              <button type="button" class="ob-pill-glass compact-sec" id="libCancelRestoreBtn">
                ${restoreBusy ? 'Abort' : 'Dismiss'}
              </button>
            </div>
          </div>
        ` : ''}
      </div>

      <!-- Optional Google Drive Backup -->
      <div class="ob-glass studio-card">
        <div class="ses-sec-head">
          <div class="lib-drive-title">
            <span class="ic-slot">${iconMarkup('cloud')}</span>
            <b>Google Drive Backup (Optional)</b>
          </div>
          <span class="set-pill ${driveStatusTone}">${esc(driveStatusLabel)}</span>
        </div>
        <p class="helper-note">
          ${driveState.connected
            ? `Signed in as ${esc(driveState.email || driveState.displayName || 'Google account')} · ${driveState.storageMode === 'appdata' ? 'Hidden appDataFolder' : 'My Drive / CaptionFlow Backups'} (explicit backup & restore).`
            : 'Local backup always works standalone. Connect Google Drive to save encrypted-in-transit ZIP snapshots to your own CaptionFlow Backups folder.'}
        </p>

        ${driveState.lastError ? `<div class="lib-error-banner">Drive error: ${esc(driveState.lastError)}</div>` : ''}

        ${driveState.connected ? `
          <div class="lib-drive-meta">
            <span>Last backup</span>
            <small>${esc(lastBackupLabel)}</small>
          </div>
          <div class="control-row">
            <label for="libDriveAutoSwitch">Auto backup (daily, local-first)</label>
            <button type="button" class="ob-switch${driveState.autoBackup ? ' on' : ''}" id="libDriveAutoSwitch" role="switch" aria-checked="${driveState.autoBackup}">
              <span class="ob-switch-thumb" aria-hidden="true"></span>
            </button>
          </div>
          <div class="btn-pair">
            <button type="button" class="ob-primary compact-cta" id="libDriveBackupNowBtn"${driveBusy ? ' disabled' : ''}>
              ${driveBusy ? 'Working…' : (driveState.lastError ? 'Retry backup' : 'Back up now')}
            </button>
            <button type="button" class="ob-pill-glass compact-sec" id="libDriveListRestoreBtn"${driveBusy ? ' disabled' : ''}>Restore…</button>
          </div>
          ${Array.isArray(driveBackupsList) ? `
            <div class="lib-drive-files">
              ${driveBackupsList.length ? driveBackupsList.map((f) => `
                <div class="lib-drive-file ob-glass-soft">
                  <div>
                    <b>${esc(f.name)}</b>
                    <small>${esc(new Date(f.modifiedTime).toLocaleString())}</small>
                  </div>
                  <button type="button" class="mini-glass-btn ob-pill-glass" data-drive-file="${esc(f.id)}">Load preview</button>
                </div>
              `).join('') : '<p class="helper-note">No CaptionFlow backup ZIPs found in Drive yet.</p>'}
            </div>
          ` : ''}
          <div class="btn-pair">
            <button type="button" class="ob-pill-glass compact-sec danger-btn" id="libDriveDisconnectBtn">Disconnect Drive</button>
          </div>
        ` : `
          <div class="control-row">
            <label for="libDriveScopeSelect">Drive storage folder</label>
            <select class="ob-glass-soft lib-sort-select" id="libDriveScopeSelect">
              <option value="visible"${driveState.storageMode === 'visible' ? ' selected' : ''}>CaptionFlow Backups (drive.file)</option>
              <option value="appdata"${driveState.storageMode === 'appdata' ? ' selected' : ''}>Hidden appDataFolder</option>
            </select>
          </div>

          ${!driveSetup.configured || driveSetupExpanded ? `
            <div class="lib-drive-setup ob-glass-soft">
              <b>${driveSetup.source === 'manifest' ? 'OAuth Client Configured in manifest.json' : 'OAuth Setup Required (Zero Secrets Embedded)'}</b>
              <ol class="lib-setup-steps">
                <li>Create an OAuth 2.0 Client ID (Web/Chrome App) in Google Cloud Console with the Google Drive API enabled.</li>
                <li>Add Authorized Redirect URI: <code class="lib-code">${esc(driveSetup.redirectUri || 'chrome.identity.getRedirectURL("oauth2")')}</code></li>
                <li>Paste your public Client ID below (no client secret needed) or set <code>oauth2.client_id</code> in <code>manifest.json</code>.</li>
              </ol>
              <input type="text" class="ob-glass-soft lib-text-input" id="libDriveClientIdInput" value="${esc(driveState.clientId)}" placeholder="123456-abc.apps.googleusercontent.com" aria-label="Google OAuth Client ID">
            </div>
          ` : ''}

          <div class="btn-pair">
            <button type="button" class="ob-primary compact-cta" id="libDriveConnectBtn"${driveBusy ? ' disabled' : ''}>
              ${driveBusy ? 'Connecting…' : 'Connect Google Drive'}
            </button>
            <button type="button" class="ob-pill-glass compact-sec" id="libDriveSetupToggleBtn">
              ${driveSetupExpanded ? 'Hide setup' : 'OAuth setup'}
            </button>
          </div>
        `}
      </div>
    `;

    // Bind Backup events
    document.querySelectorAll('[data-bscope]').forEach((btn) => {
      btn.addEventListener('click', () => {
        backupScope = btn.dataset.bscope;
        void renderBackupTab();
      });
    });

    $('libOmitUrlsSwitch')?.addEventListener('click', () => {
      omitVideoUrls = !omitVideoUrls;
      void renderBackupTab();
    });

    $('libExportZipBtn')?.addEventListener('click', async () => {
      if (backupBusy) return;
      backupBusy = true;
      backupAbort = new AbortController();
      backupProgressText = 'Preparing backup archive…';
      void renderBackupTab();
      try {
        let keys = null;
        if (backupScope === 'selected') keys = selectedInSaved;
        else if (backupScope === 'imported') {
          const res = await store.listTracks({filter: 'imported'});
          keys = res.items.map((it) => it.key);
        }
        const out = await exportLibraryToZipBytes(store, {
          keys,
          omitVideoUrls,
          signal: backupAbort.signal,
          onProgress: ({done, total}) => {
            backupProgressText = `Packing ${done} / ${total} tracks…`;
            const el = pane.querySelector('.lib-progress-note');
            if (el) el.textContent = backupProgressText;
          }
        });
        downloadBlobFile(new Blob([out.zipBytes], {type: 'application/zip'}), out.filename);
        onShowToast(`Exported ${out.trackCount} tracks to ${out.filename}`);
      } catch (err) {
        if (err?.message === 'backup_aborted') onShowToast('Backup export cancelled');
        else {
          onShowToast(`Backup failed: ${err?.message || 'error'}`);
        }
      } finally {
        backupBusy = false;
        backupAbort = null;
        backupProgressText = '';
        void renderBackupTab();
      }
    });

    $('libCancelExportBtn')?.addEventListener('click', () => {
      backupAbort?.abort();
    });

    const restoreZipInput = $('libRestoreZipInput');
    $('libPickRestoreZipBtn')?.addEventListener('click', () => restoreZipInput?.click());
    restoreZipInput?.addEventListener('change', async () => {
      const f = restoreZipInput.files?.[0];
      if (!f) return;
      await startInspectRestoreBytes(new Uint8Array(await f.arrayBuffer()));
    });

    $('libConflictModeSelect')?.addEventListener('change', (e) => {
      if (restorePreview) restorePreview.conflictMode = e.target.value;
    });

    $('libApplyRestoreBtn')?.addEventListener('click', async () => {
      if (!restorePreview?.inspected || restoreBusy) return;
      restoreBusy = true;
      restoreAbort = new AbortController();
      restorePreview.progressText = 'Applying restore…';
      void renderBackupTab();
      try {
        const res = await applyBackupRestore(store, restorePreview.inspected, {
          conflictMode: restorePreview.conflictMode || 'keep-both',
          signal: restoreAbort.signal,
          onProgress: ({done, total}) => {
            restorePreview.progressText = `Restoring ${done} / ${total}…`;
            const el = pane.querySelector('.lib-progress-note');
            if (el) el.textContent = restorePreview.progressText;
          }
        });
        restorePreview = null;
        onShowToast(`Restored ${res.restored} new · ${res.replaced} replaced · ${res.skipped} skipped`);
      } catch (err) {
        const msg = err?.message === 'backup_aborted'
          ? 'Restore cancelled (all changes rolled back safely).'
          : `Restore failed (${err?.message || 'error'}) — rolled back cleanly.`;
        if (restorePreview) {
          restorePreview.error = msg;
          restorePreview.progressText = '';
        }
        onShowToast(msg);
      } finally {
        restoreBusy = false;
        restoreAbort = null;
        void renderBackupTab();
      }
    });

    $('libCancelRestoreBtn')?.addEventListener('click', () => {
      if (restoreBusy) restoreAbort?.abort();
      else {
        restorePreview = null;
        void renderBackupTab();
      }
    });

    // Bind Optional Google Drive controls
    $('libDriveSetupToggleBtn')?.addEventListener('click', () => {
      driveSetupExpanded = !driveSetupExpanded;
      void renderBackupTab();
    });
    $('libDriveScopeSelect')?.addEventListener('change', async (e) => {
      await saveDriveState({storageMode: e.target.value});
    });
    $('libDriveConnectBtn')?.addEventListener('click', async () => {
      const inputCid = $('libDriveClientIdInput')?.value?.trim() || driveState?.clientId || '';
      const scopeMode = $('libDriveScopeSelect')?.value || driveState?.storageMode || 'visible';
      if (!inputCid && !driveSetup?.configured) {
        driveSetupExpanded = true;
        onShowToast('Paste a Google OAuth Client ID first (see OAuth setup steps).');
        void renderBackupTab();
        return;
      }
      driveBusy = true;
      void renderBackupTab();
      try {
        await connectGoogleDrive({clientId: inputCid, storageMode: scopeMode});
        onShowToast('Connected to Google Drive');
      } catch (err) {
        const code = String(err?.message || err);
        await saveDriveState({lastError: code});
        onShowToast(`Google Drive sign-in stopped (${code})`);
      } finally {
        driveBusy = false;
        void renderBackupTab();
      }
    });

    $('libDriveAutoSwitch')?.addEventListener('click', async () => {
      const next = !driveState?.autoBackup;
      await setDriveAutoBackup(next);
      onShowToast(next ? 'Daily Google Drive auto-backup enabled' : 'Auto-backup turned off');
      void renderBackupTab();
    });

    $('libDriveBackupNowBtn')?.addEventListener('click', async () => {
      if (driveBusy) return;
      driveBusy = true;
      void renderBackupTab();
      try {
        const out = await exportLibraryToZipBytes(store, {omitVideoUrls});
        await uploadZipToGoogleDrive({
          zipBytes: out.zipBytes,
          filename: out.filename,
          trackCount: out.trackCount,
          interactive: true
        });
        onShowToast(`Uploaded ${out.trackCount} tracks to Google Drive`);
      } catch (err) {
        onShowToast(`Drive backup failed: ${err?.message || 'error'}`);
      } finally {
        driveBusy = false;
        void renderBackupTab();
      }
    });

    $('libDriveListRestoreBtn')?.addEventListener('click', async () => {
      if (driveBusy) return;
      driveBusy = true;
      void renderBackupTab();
      try {
        driveBackupsList = await listDriveBackups({interactive: true});
      } catch (err) {
        onShowToast(`Could not list Drive backups: ${err?.message || 'error'}`);
      } finally {
        driveBusy = false;
        void renderBackupTab();
      }
    });

    document.querySelectorAll('[data-drive-file]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        driveBusy = true;
        void renderBackupTab();
        try {
          const bytes = await downloadDriveBackupBytes(btn.dataset.driveFile, {interactive: true});
          await startInspectRestoreBytes(bytes);
        } catch (err) {
          onShowToast(`Drive download failed: ${err?.message || 'error'}`);
        } finally {
          driveBusy = false;
          void renderBackupTab();
        }
      });
    });

    $('libDriveDisconnectBtn')?.addEventListener('click', async () => {
      await disconnectGoogleDrive();
      driveBackupsList = null;
      onShowToast('Disconnected Google Drive & revoked token');
      void renderBackupTab();
    });
  }

  async function startInspectRestoreBytes(bytes) {
    restorePreview = {inspected: null, conflictMode: 'keep-both', error: '', progressText: 'Inspecting archive…'};
    void renderBackupTab();
    try {
      const store = getStore();
      const inspected = await inspectZipBackup(store, bytes);
      restorePreview = {inspected, conflictMode: 'keep-both', error: '', progressText: ''};
    } catch (err) {
      const code = String(err?.message || 'restore_invalid');
      const friendly = code.startsWith('zip_unsafe_path') ? 'Rejected unsafe file path inside archive (path traversal blocked).'
        : code.startsWith('zip_bomb') ? 'Rejected archive exceeding decompression size or ratio safety limits.'
        : code.startsWith('backup_checksum_mismatch') ? 'Rejected archive: SHA-256 checksum mismatch detected.'
        : code === 'backup_manifest_unsupported_schema' ? 'Unsupported backup manifest schema version.'
        : `Invalid backup ZIP (${code}).`;
      restorePreview = {inspected: null, conflictMode: 'keep-both', error: friendly, progressText: ''};
    }
    void renderBackupTab();
  }

  async function renderCurrentTab() {
    if (activeTab === 'saved') return renderSavedTab();
    if (activeTab === 'import') return renderImportTab();
    return renderBackupTab();
  }

  document.querySelectorAll('#libMainTabs [data-lib-tab]').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.libTab));
  });

  return {
    switchTab,
    async open() {
      await refreshActiveTabContext();
      await renderCurrentTab();
    },
    async refreshBadge() {
      const st = await getStore().stats().catch(() => null);
      if (st) updateHeaderCount(st);
      return st;
    }
  };
}
