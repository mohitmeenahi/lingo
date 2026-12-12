// Lingo Session dashboard: live + exact-prep status (polled via background)
// and the IndexedDB exact-caption cache (read directly — same extension
// origin as the offscreen document that writes it).
(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const engine = window.LingoExact || null;
  const cache = engine ? new engine.ExactCache() : null;
  // Shared with offscreen: source labels + plain-language failure reasons.
  const failover = window.LingoExactFailover || null;

  const SOURCE_LABELS = failover?.SOURCE_LABELS || {
    'cache': 'Saved file (cache)',
    'youtube-timedtext': 'YouTube subtitle track',
    'subtitle-track': 'Subtitle track file',
    'cue-track': 'Player subtitle cues (loaded)',
    'hls-subtitle-rendition': 'HLS subtitle rendition',
    'dash-text-rendition': 'DASH subtitle rendition',
    'provider': 'Provider adapter (JW/Vimeo/Cloudflare/Brightcove/Mux/Bunny)',
    'hls-audio-rendition': 'HLS audio only',
    'dash-audio-rendition': 'DASH audio only',
    'audio-file': 'Sniffed audio file',
    'direct-audio-track': 'Direct audio track only',
    'segment-template': 'Segment-template audio only',
    'hls-muxed-audio': 'HLS muxed audio extraction (video discarded)',
    'mse-capture': 'MSE captured audio (rolling)',
    'clone-fallback': 'Same-tab clone (live fallback)',
    'pcm-rolling': 'Captured tab audio (rolling, low-latency)'
  };
  const ATTEMPT_STATUS = {
    running: ['Trying…', 'running'],
    retrying: ['Retrying…', 'retrying'],
    succeeded: ['Worked ✓', 'succeeded'],
    failed: ['Failed', 'failed'],
    miss: ['Not saved yet', 'miss'],
    skipped: ['Skipped', 'skipped'],
    fallback: ['Live fallback', 'fallback'],
    cancelled: ['Cancelled — race lost', 'cancelled'],
    aborted: ['Stopped', 'skipped']
  };
  const PHASE_LABELS = {
    preparing: 'Preparing exact…',
    exact: 'Exact ✓',
    cached: 'Exact ✓ (saved)',
    failed: 'Exact unavailable · Live'
  };

  function fmtTime(seconds) {
    const total = Math.max(0, Math.round(Number(seconds) || 0));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const pad = (v) => String(v).padStart(2, '0');
    return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
  }
  function fmtBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  }
  function fmtDate(ms) {
    if (!ms) return '—';
    return new Date(ms).toLocaleString(undefined, {
      day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit'
    });
  }
  function fmtClock(ms) {
    if (!ms) return '—';
    return new Date(ms).toLocaleTimeString(undefined, {
      hour: 'numeric', minute: '2-digit', second: '2-digit'
    });
  }
  function plainReason(code, httpStatus) {
    if (failover?.plainReason) return failover.plainReason(code, httpStatus);
    return code ? String(code).replace(/_/g, ' ') : '';
  }

  // ---- failover attempt log ------------------------------------------------
  // One row per try, in priority (ladder) order even though the rungs
  // race in parallel: source (+ media/sniffed origin), outcome,
  // plain-language reason, and when it happened. Several rows may be
  // running at once; race losers show as cancelled. Retry rows show
  // when the next try is due. No media URLs are ever sent here.
  function renderAttempts(exact) {
    const attempts = (Array.isArray(exact?.attempts) ? [...exact.attempts] : [])
      .sort((a, b) => (a.priority ?? 99) - (b.priority ?? 99)
        || (a.seq || 0) - (b.seq || 0));
    const list = $('attemptList');
    $('attemptsEmpty').hidden = attempts.length > 0;
    const failed = attempts.filter((a) => a.status === 'failed').length;
    const cancelled = attempts.filter((a) => a.status === 'cancelled').length;
    const racing = attempts.filter(
      (a) => a.status === 'running' || a.status === 'retrying').length;
    const worked = attempts.find((a) => a.status === 'succeeded');
    const raceWinner = exact?.race?.winner;
    $('attemptsSummary').textContent = !attempts.length ? '—'
      : worked ? `${SOURCE_LABELS[worked.source] || worked.source} ✓` +
          (cancelled ? ` · ${cancelled} cancelled` : '')
        : racing > 1 ? `Racing ${racing} sources in parallel…`
          : raceWinner ? `${SOURCE_LABELS[raceWinner] || raceWinner} won the race…`
            : `${attempts.length} attempt${attempts.length === 1 ? '' : 's'}` +
              (failed ? ` · ${failed} failed` : '') +
              (cancelled ? ` · ${cancelled} cancelled` : '');
    list.replaceChildren(...attempts.map((attempt) => {
      const [statusText, statusClass] =
        ATTEMPT_STATUS[attempt.status] || [attempt.status || '—', 'skipped'];
      const row = document.createElement('li');
      row.className = `attempt-row ${statusClass}`;

      const main = document.createElement('div');
      main.className = 'attempt-main';
      const title = document.createElement('div');
      title.className = 'attempt-title';
      title.textContent =
        (SOURCE_LABELS[attempt.source] || attempt.source || 'Unknown source') +
        (attempt.origin === 'sniffed' ? ' · sniffed from page'
          : attempt.origin === 'player' ? ' · from player config'
          : attempt.origin === 'media' ? ' · from player'
          : attempt.origin === 'provider' ? ' · from provider'
          : ['jw', 'vimeo', 'cloudflare', 'brightcove']
              .includes(attempt.origin) ? ` · via ${attempt.origin}`
          : /^[a-z]{2,3}$/.test(attempt.origin || '')
              ? ` · ${attempt.origin.toUpperCase()}` : '') +
        (attempt.try > 1 ? ` · try ${attempt.try}` : '');
      const detail = document.createElement('div');
      detail.className = 'attempt-detail';
      const parts = [];
      if (attempt.reason) parts.push(plainReason(attempt.reason, attempt.httpStatus));
      else if (attempt.status === 'succeeded') parts.push('Exact captions are coming from this source.');
      else if (attempt.status === 'running') {
        parts.push(racing > 1
          ? 'Racing in parallel — first usable captions win, priority breaks ties.'
          : 'Preparing from this source now…');
      }
      if (attempt.status === 'retrying' && attempt.nextRetryAt) {
        const seconds = Math.max(0, Math.ceil((attempt.nextRetryAt - Date.now()) / 1000));
        parts.push(`Temporary failure — retrying automatically in ${seconds}s.`);
      }
      detail.textContent = parts.join(' ');
      main.append(title, detail);

      const side = document.createElement('div');
      side.className = 'attempt-side';
      const badge = document.createElement('span');
      badge.className = `attempt-badge ${statusClass}`;
      badge.textContent = statusText;
      const when = document.createElement('span');
      when.className = 'attempt-when';
      const started = fmtClock(attempt.startedAt);
      when.textContent = attempt.endedAt && attempt.endedAt !== attempt.startedAt
        ? `${started} → ${fmtClock(attempt.endedAt)}`
        : started;
      side.append(badge, when);
      row.append(main, side);
      return row;
    }));
  }

  function titleCase(text) {
    const value = String(text || '').trim();
    return value ? value.charAt(0).toUpperCase() + value.slice(1) : '';
  }

  // ---- current session ---------------------------------------------------
  async function refreshStatus() {
    let data = null;
    try {
      data = await chrome.runtime.sendMessage({type: 'session-status'});
    } catch { /* background asleep/restarting; next poll retries */ }
    const live = data?.live || {active: false, status: 'idle'};
    const exact = data?.exact || null;

    const pill = $('livePill');
    pill.className = `pill${live.active ? ' live' : live.error ? ' error' : ''}`;
    $('livePillText').textContent = live.active
      ? `Live · ${live.status || 'running'}`
      : live.error ? 'Live error' : 'Not running';
    $('liveHint').textContent = live.active
      ? `Live captions are running${live.sourceTitle ? ` on “${live.sourceTitle}”` : ''}` +
        `${live.playbackMode ? ` · mode: ${live.sameTabSync ? 'same-tab synchronized' : live.playbackMode}` : ''}.`
      : 'Live captions are not running right now.';

    const phase = $('exactPhase');
    if (!exact) {
      phase.textContent = 'Idle';
      phase.className = 'phase';
      $('currentEmpty').hidden = false;
      $('currentBody').hidden = true;
      return;
    }
    phase.textContent = PHASE_LABELS[exact.phase] || exact.phase || 'Preparing';
    phase.className = `phase ${exact.phase || ''}`;
    $('currentEmpty').hidden = true;
    $('currentBody').hidden = false;

    $('videoTitle').textContent = titleCase(exact.title) || 'Untitled video';
    const urlEl = $('videoUrl');
    urlEl.textContent = exact.url || '';
    urlEl.href = exact.url || '#';
    urlEl.hidden = !exact.url;

    const duration = Number(exact.duration) || 0;
    const coverage = Number(exact.coverageSeconds) || 0;
    const percent = exact.complete ? 100
      : duration > 0 ? Math.min(100, Math.round((coverage / duration) * 100)) : 0;
    $('progressBar').style.width = `${percent}%`;

    $('statStatus').textContent = exact.complete
      ? 'Complete'
      : exact.phase === 'failed' ? 'Failed — live continues' : `Preparing · ${percent}%`;
    $('statSource').textContent = SOURCE_LABELS[exact.source] || exact.source
      || (exact.phase === 'failed' ? 'None — live only' : 'Discovering…');
    $('statChunks').textContent = exact.chunksTotal > 0
      ? `${exact.chunksDone} / ${exact.chunksTotal}`
      : '—';
    const lead = Number(exact.leadSeconds);
    $('statLead').textContent = Number.isFinite(lead)
      ? (lead >= 60 ? `${fmtTime(lead)} ✓` : fmtTime(lead))
      : '—';
    $('statCoverage').textContent = duration > 0
      ? `${fmtTime(coverage)} / ${fmtTime(duration)}`
      : fmtTime(coverage);
    $('statCues').textContent = String(exact.cueCount || 0);
    $('statPlayhead').textContent = Number.isFinite(Number(exact.playhead))
      ? fmtTime(exact.playhead) : '—';
    $('statLanguages').textContent =
      `${(exact.sourceLanguage || live.sourceLanguage || 'auto').toUpperCase()} → ` +
      `${(exact.targetLanguage || live.targetLanguage || 'en').toUpperCase()}`;

    const errorEl = $('exactError');
    errorEl.hidden = !exact.error;
    errorEl.textContent = exact.error
      ? `Exact preparation stopped: ${plainReason(exact.error)} Live captions keep running.`
      : '';
    $('currentHint').textContent = exact.complete
      ? 'Exact captions are ready and saved. Replaying this video loads them instantly.'
      : exact.phase === 'failed'
        ? 'Every exact source was tried — see Source attempts below for why each one did not work.'
        : 'All sources race in parallel; the priority winner cancels the rest. ' +
          'Audio only is downloaded in chunks (2 min primer → 5 min → 10 min); ' +
          'captions switch to Exact automatically at 60s lead.';
    renderAttempts(exact);
  }

  // ---- saved caption files (IndexedDB) -----------------------------------
  async function downloadSrt(meta, button) {
    if (!cache || !engine) return;
    button.disabled = true;
    try {
      const hit = await cache.get(meta.key, meta.fingerprint || null);
      if (!hit?.cues?.length) throw new Error('empty');
      const srt = engine.exportSRT(hit.cues);
      const filename = engine.srtFilename(
        meta.fingerprint?.title || 'lingo-captions', meta.targetLanguage || 'en');
      const url = URL.createObjectURL(new Blob([srt], {type: 'text/plain;charset=utf-8'}));
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = filename;
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
    } catch {
      button.textContent = 'Unavailable';
    } finally {
      button.disabled = false;
      void refreshCache();
    }
  }

  async function refreshCache() {
    const list = $('cacheList');
    if (!cache) {
      $('cacheSummary').textContent = 'Unavailable';
      $('cacheEmpty').textContent = 'Caption cache is unavailable in this context.';
      return;
    }
    let metas = [];
    let stats = null;
    try {
      [metas, stats] = await Promise.all([cache.list(), cache.stats()]);
    } catch { /* IndexedDB busy; next refresh retries */ }
    $('cacheSummary').textContent = stats
      ? `${stats.files} / ${stats.maxFiles} files · ${fmtBytes(stats.bytes)}`
      : `${metas.length} files`;
    $('cacheEmpty').hidden = metas.length > 0;
    list.replaceChildren(...metas.map((meta) => {
      const fp = meta.fingerprint || {};
      const row = document.createElement('li');
      row.className = 'cache-row';

      const main = document.createElement('div');
      main.className = 'cache-main';
      const title = document.createElement('div');
      title.className = 'cache-title';
      title.textContent = titleCase(fp.title) || fp.normalizedUrl || 'Untitled video';
      const metaLine = document.createElement('div');
      metaLine.className = 'cache-meta';
      metaLine.textContent = [
        fp.duration ? fmtTime(fp.duration) : null,
        `${meta.cueCount || 0} cues`,
        `${(meta.sourceLanguage || 'auto').toUpperCase()} → ${(meta.targetLanguage || 'en').toUpperCase()}`,
        fmtBytes(meta.bytes),
        `saved ${fmtDate(meta.createdAt)}`,
        fp.site || null
      ].filter(Boolean).join(' · ');
      main.append(title, metaLine);

      const actions = document.createElement('div');
      actions.className = 'cache-actions';
      const download = document.createElement('button');
      download.type = 'button';
      download.className = 'row-button';
      download.textContent = 'Download SRT';
      download.addEventListener('click', () => void downloadSrt(meta, download));
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'row-button danger';
      remove.textContent = 'Delete';
      remove.addEventListener('click', async () => {
        remove.disabled = true;
        await cache.delete(meta.key).catch(() => {});
        void refreshCache();
      });
      actions.append(download, remove);
      row.append(main, actions);
      return row;
    }));
  }

  $('refreshButton').addEventListener('click', () => {
    void refreshStatus();
    void refreshCache();
  });
  void refreshStatus();
  void refreshCache();
  setInterval(() => { void refreshStatus(); }, 1500);
  setInterval(() => { void refreshCache(); }, 6000);
})();
