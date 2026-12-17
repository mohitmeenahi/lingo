// Lingo Session dashboard: live + exact-prep status (polled via background)
// and the IndexedDB exact/partial caption cache (read directly — same extension origin).
(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const engine = window.LingoExact || null;
  const cache = engine ? new engine.ExactCache() : null;
  const failover = window.LingoExactFailover || null;

  const SOURCE_LABELS = failover?.SOURCE_LABELS || {
    'cache': 'Saved file (cache)',
    'youtube-timedtext': 'YouTube subtitle track',
    'youtube-audio': 'YouTube audio stream (audio-only)',
    'subtitle-track': 'Subtitle track file',
    'cue-track': 'Player subtitle cues (loaded)',
    'hls-subtitle-rendition': 'HLS subtitle rendition',
    'dash-text-rendition': 'DASH subtitle rendition',
    'provider': 'Provider adapter (JW/Vimeo/Cloudflare/Brightcove/Mux/Bunny)',
    'embed-extractor': 'Embed page & packed-script extractor',
    'external-subtitles': 'External subtitle DB (matched by IMDb ID)',
    'hls-audio-rendition': 'HLS audio only',
    'dash-audio-rendition': 'DASH audio only',
    'audio-file': 'Sniffed audio file',
    'direct-audio-track': 'Direct audio track only',
    'segment-template': 'Segment-template audio only',
    'hls-muxed-audio': 'HLS muxed audio extraction (video discarded)',
    'dash-muxed-audio': 'DASH muxed audio extraction (video discarded)',
    'native-ytdlp': 'Local yt-dlp helper (optional companion)',
    'mse-capture': 'MSE captured audio (rolling)',
    'pcm-rolling': 'Captured tab audio (rolling, low-latency)'
  };
  let latestStatus = null;
  let bannerDismissed = false;
  let lastAttemptsSig = '';
  let lastChunksSig = '';
  let lastCacheSig = '';

  chrome.storage?.local?.get?.('sessionBannerDismissed')
    .then((r) => { bannerDismissed = Boolean(r?.sessionBannerDismissed); })
    .catch(() => {});

  const ATTEMPT_STATUS = {
    running: ['Trying…', 'running'],
    retrying: ['Retrying…', 'retrying'],
    succeeded: ['Worked', 'succeeded'],
    failed: ['Failed', 'failed'],
    miss: ['Not cached', 'miss'],
    skipped: ['Not on page', 'skipped'],
    fallback: ['Live fallback', 'fallback'],
    cancelled: ['Cancelled — race lost', 'cancelled'],
    aborted: ['Stopped', 'skipped']
  };
  const PHASE_LABELS = {
    preparing: 'Preparing Precision…',
    exact: 'Synced (Precision)',
    cached: 'Synced (Cached)',
    'live-only': 'Live · 2-min checkpoints',
    failed: 'Precision unavailable · Live'
  };

  const SENSITIVE_QP_RE = /^(?:sig|signature|token|access_token|key|api_key|apikey|hdnea|hmac|exp|expires|policy|key-pair-id|auth|pass|secret|credential|session|lsig|lsparams|x-amz-.*)$/i;
  function redactUrlQuery(rawUrl) {
    const str = String(rawUrl || '').trim();
    if (!str) return '';
    try {
      const u = new URL(str);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return str;
      for (const k of [...u.searchParams.keys()]) {
        if (SENSITIVE_QP_RE.test(k) || String(u.searchParams.get(k) || '').length > 48) {
          u.searchParams.set(k, '***');
        }
      }
      u.hash = '';
      return u.toString();
    } catch {
      return str.replace(/([?&](?:sig|signature|token|key|hdnea|hmac|auth|expires|policy|x-amz-[^=]+)=)[^&\s]+/gi, '$1***');
    }
  }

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

  // ---- failover attempt log (signature-diffed to avoid DOM flicker) --------
  function renderAttempts(exact) {
    const attempts = (Array.isArray(exact?.attempts) ? [...exact.attempts] : [])
      .sort((a, b) => (a.priority ?? 99) - (b.priority ?? 99)
        || (a.seq || 0) - (b.seq || 0));
    const hasRetrying = attempts.some((a) => a.status === 'retrying');
    const sig = JSON.stringify({
      attempts,
      winner: exact?.race?.winner || '',
      retryingBucket: hasRetrying ? Math.floor(Date.now() / 1000) : 0
    });
    if (sig === lastAttemptsSig) return;
    lastAttemptsSig = sig;

    const list = $('attemptList');
    const skippedList = $('skippedList');
    const skippedGroup = $('skippedGroup');
    $('attemptsEmpty').hidden = attempts.length > 0;
    const isAbsentSkip = (a) => a.status === 'skipped'
      && ['no_subtitle_source', 'no_cue_track', 'no_hls_source', 'no_dash_source',
        'no_provider_ref', 'no_audio_source', 'no_direct_source', 'no_segment_observations',
        'not_youtube', 'exact_mse_unavailable',
        'native_not_configured', 'native_host_missing', 'no_embed_url',
        'no_external_imdb_id'].includes(a.reason);
    const primary = [];
    const absent = [];
    for (const a of attempts) {
      if (isAbsentSkip(a)) absent.push(a);
      else primary.push(a);
    }
    const failed = primary.filter((a) => a.status === 'failed').length;
    const cancelled = primary.filter((a) => a.status === 'cancelled').length;
    const racing = primary.filter(
      (a) => a.status === 'running' || a.status === 'retrying').length;
    const worked = primary.find((a) => a.status === 'succeeded');
    const raceWinner = exact?.race?.winner;
    $('attemptsSummary').textContent = !attempts.length ? '—'
      : worked ? `${SOURCE_LABELS[worked.source] || worked.source} ✓` +
          (cancelled ? ` · ${cancelled} cancelled` : '')
        : racing > 1 ? `Racing ${racing} sources in parallel…`
          : raceWinner ? `${SOURCE_LABELS[raceWinner] || raceWinner} won the race…`
            : `${primary.length} active/tried` +
              (failed ? ` · ${failed} failed` : '') +
              (absent.length ? ` · ${absent.length} absent` : '');

    const buildRow = (attempt) => {
      let [statusText, statusClass] =
        ATTEMPT_STATUS[attempt.status] || [attempt.status || '—', 'skipped'];
      if (attempt.reason === 'exact_groq_unavailable') {
        statusText = 'Needs Groq';
        statusClass = 'fallback';
      }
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
          : ['jw', 'vimeo', 'cloudflare', 'brightcove', 'wistia', 'dailymotion', 'mux', 'bunny']
              .includes(attempt.origin) ? ` · via ${attempt.origin}`
          : /^[a-z]{2,3}$/.test(attempt.origin || '')
              ? ` · ${attempt.origin.toUpperCase()}` : '') +
        (attempt.try > 1 ? ` · try ${attempt.try}` : '');
      const detail = document.createElement('div');
      detail.className = 'attempt-detail';
      const parts = [];
      if (attempt.reason) parts.push(plainReason(attempt.reason, attempt.httpStatus));
      else if (attempt.status === 'succeeded') parts.push('Precision captions are coming from this source.');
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

      const diag = attempt.diag && typeof attempt.diag === 'object' ? attempt.diag : null;
      if (diag) {
        const diagEl = document.createElement('div');
        diagEl.className = 'attempt-diag';
        const chips = [];
        if (diag.stage) chips.push(`stage: ${diag.stage}`);
        if (attempt.httpStatus) chips.push(`HTTP ${attempt.httpStatus}`);
        if (diag.container) chips.push(`container: ${diag.container}`);
        if (diag.codecs) chips.push(`codecs: ${diag.codecs}`);
        if (diag.audioCodec) chips.push(`audio: ${diag.audioCodec}`);
        if (diag.variantCount != null) chips.push(`variants: ${diag.variantCount}`);
        if (diag.variantIndex != null) chips.push(`variant #${Number(diag.variantIndex) + 1}`);
        if (diag.packetSize) chips.push(`TS ${diag.packetSize}B`);
        if (diag.segmentsFetched != null) chips.push(`segs: ${diag.segmentsFetched}`);
        if (diag.bytesAudio) chips.push(`audio: ${fmtBytes(diag.bytesAudio)}`);
        if (diag.bytesDiscarded) chips.push(`video discarded: ${fmtBytes(diag.bytesDiscarded)}`);
        if (diag.referer) chips.push(`referer: ${redactUrlQuery(diag.referer)}`);
        if (diag.frame) chips.push(`frame: ${redactUrlQuery(diag.frame)}`);
        if (diag.url) chips.push(redactUrlQuery(diag.url));
        if (diag.note) chips.push(diag.note);
        for (const text of chips.slice(0, 8)) {
          const chip = document.createElement('span');
          chip.className = 'diag-chip';
          chip.textContent = text;
          diagEl.append(chip);
        }
        if (diagEl.childNodes.length) main.append(diagEl);
      }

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
    };

    list.replaceChildren(...primary.map(buildRow));
    if (skippedGroup && skippedList) {
      skippedGroup.hidden = absent.length === 0;
      $('skippedSummary').textContent =
        `${absent.length} source type${absent.length === 1 ? '' : 's'} not detected on this page`;
      skippedList.replaceChildren(...absent.map(buildRow));
    }
  }

  function titleCase(text) {
    const value = String(text || '').trim();
    return value ? value.charAt(0).toUpperCase() + value.slice(1) : '';
  }

  function renderActionBanner(data) {
    const banner = $('actionBanner');
    if (!banner || !data) return;
    const d = data.diagnostics || {};
    if (d.exactPrepEnabled === false) {
      banner.hidden = true;
      return;
    }
    const needHost = d.hostPermission === false || d.groqPermissionGranted === false;
    const needGroqKey = d.hasGroqKey === false;
    const needGroqConsent = d.hasGroqKey && d.hasGroqConsent === false;
    if ((!needHost && !needGroqKey && !needGroqConsent) || bannerDismissed) {
      banner.hidden = true;
      return;
    }
    banner.hidden = false;
    const ctaBtn = $('actionBannerBtn');
    if (needGroqKey) {
      $('actionBannerTitle').textContent = 'Add your free Groq API key to unlock third-party audio download';
      $('actionBannerText').textContent = 'Live Gemini captions run without it, while background audio download (HLS, DASH, MP4, FLV) needs a Groq Whisper key.';
      ctaBtn.hidden = true;
    } else if (needHost) {
      $('actionBannerTitle').textContent = 'Site access restricted in Brave settings';
      $('actionBannerText').textContent = 'Restore site & Groq access in Brave extension settings so third-party audio downloads can run automatically.';
      ctaBtn.textContent = 'Manage in Brave settings';
      ctaBtn.dataset.mode = 'extensions';
      ctaBtn.hidden = false;
    } else if (needGroqConsent) {
      $('actionBannerTitle').textContent = 'Confirm Groq Whisper consent to download audio';
      $('actionBannerText').textContent = 'Your Groq key is saved. Allow short audio chunks to go to Groq Whisper so third-party audio download can start.';
      ctaBtn.textContent = 'Allow Groq Whisper & Retry';
      ctaBtn.dataset.mode = 'consent';
      ctaBtn.hidden = false;
    }
  }

  function renderDiagnostics(data, exact) {
    const panel = $('diagPanel');
    const summary = $('diagSummary');
    if (!panel || !summary) return;
    renderActionBanner(data);
    const d = data?.diagnostics || null;
    const ed = exact?.diagnostics || null;
    if (!d && !ed) {
      panel.hidden = true;
      return;
    }
    const parts = [];
    if (d) {
      parts.push(`<all_urls>: ${d.hostPermission ? 'yes' : 'no'}`);
      parts.push(`Groq key: ${d.hasGroqKey ? 'yes' : 'no'}`);
      parts.push(`Groq consent: ${d.hasGroqConsent ? 'yes' : 'no'}`);
      parts.push(`Groq access: ${d.groqPermissionGranted ? 'yes' : 'no'}`);
      parts.push(`Gemini key: ${d.hasGeminiKey ? 'yes' : 'no'}`);
      if (d.sniffedTotal != null) parts.push(`sniffed: ${d.sniffedTotal} (HLS:${d.sniffedHls || 0}, DASH:${d.sniffedDash || 0}, audio:${d.sniffedAudio || 0})`);
      if (d.playerFrames != null) parts.push(`player frames: ${d.playerFrames}`);
      if (d.tabMediaFrames != null) parts.push(`media frames: ${d.tabMediaFrames}`);
      if (d.lateCandidatesSent) parts.push(`late pushed: ${d.lateCandidatesSent}`);
    }
    if (ed) {
      if (ed.audioBytesFetched) parts.push(`audio fetched: ${fmtBytes(ed.audioBytesFetched)}`);
      parts.push(ed.videoBytesDiscarded
        ? `video discarded: ${fmtBytes(ed.videoBytesDiscarded)} (0 B video stored)`
        : '0 B video stored');
      if (ed.lastStage) parts.push(`last stage: ${ed.lastStage}`);
      if (ed.activeContainer) parts.push(`container: ${ed.activeContainer}`);
      if (ed.activeCodecs) parts.push(`codecs: ${ed.activeCodecs}`);
      if (ed.lastError) parts.push(`last err: ${ed.lastError}`);
    }
    panel.hidden = parts.length === 0;
    summary.textContent = parts.join(' · ');
  }

  function sanitizeAttemptForDebug(a) {
    if (!a || typeof a !== 'object') return a;
    if (!a.diag || typeof a.diag !== 'object') return a;
    return {
      ...a,
      diag: {
        ...a.diag,
        ...(a.diag.url ? {url: redactUrlQuery(a.diag.url)} : {}),
        ...(a.diag.referer ? {referer: redactUrlQuery(a.diag.referer)} : {}),
        ...(a.diag.frame ? {frame: redactUrlQuery(a.diag.frame)} : {})
      }
    };
  }

  function buildDebugPayload() {
    const data = latestStatus || {};
    const exact = data.exact || null;
    return {
      exportedAt: new Date().toISOString(),
      version: chrome.runtime?.getManifest?.().version || 'unknown',
      userAgent: navigator.userAgent,
      live: data.live || null,
      diagnostics: data.diagnostics || null,
      exact: exact ? {
        phase: exact.phase,
        source: exact.source,
        complete: exact.complete,
        savedInCache: Boolean(exact.savedInCache),
        duration: exact.duration,
        coverageSeconds: exact.coverageSeconds,
        leadSeconds: exact.leadSeconds,
        chunksDone: exact.chunksDone,
        chunksTotal: exact.chunksTotal,
        chunks: Array.isArray(exact.chunks) ? exact.chunks : [],
        cueCount: exact.cueCount,
        playhead: exact.playhead,
        sourceLanguage: exact.sourceLanguage,
        targetLanguage: exact.targetLanguage,
        error: exact.error,
        race: exact.race,
        diagnostics: exact.diagnostics || null,
        attempts: Array.isArray(exact.attempts) ? exact.attempts.map(sanitizeAttemptForDebug) : []
      } : null
    };
  }

  // ---- current session ---------------------------------------------------
  async function refreshStatus() {
    let data = null;
    try {
      data = await chrome.runtime.sendMessage({type: 'session-status'});
    } catch { /* background asleep/restarting; next poll retries */ }
    if (data) latestStatus = data;
    const live = data?.live || {active: false, status: 'idle'};
    const exact = data?.exact || null;

    document.querySelector('.brand-mark')?.classList.toggle('is-active', Boolean(live.active));
    const pill = $('livePill');
    pill.className = `pill${live.active ? ' live' : live.error ? ' error' : ''}`;
    const liveStatusLabel = live.status === 'connected' ? 'Active'
      : live.status === 'connecting' ? 'Connecting…'
      : live.status ? titleCase(live.status) : 'Active';
    $('livePillText').textContent = live.active
      ? `Live · ${liveStatusLabel}`
      : live.error ? 'Live error' : 'Not running';
    $('liveHint').textContent = live.active
      ? `Live captions are active${live.sourceTitle ? ` on “${live.sourceTitle}”` : ''}.`
      : 'Live captions are not running right now.';

    const exactEnabled = Boolean(data?.diagnostics?.exactPrepEnabled ?? live.exactPrepEnabled);
    const exactToggleBtn = $('sessionExactToggle');
    if (exactToggleBtn) {
      exactToggleBtn.classList.toggle('on', exactEnabled);
      exactToggleBtn.setAttribute('aria-checked', String(exactEnabled));
    }
    const retryBtn = $('retryExactButton');
    if (retryBtn) {
      const isFailed = exact?.phase === 'failed';
      retryBtn.classList.toggle('sk-sheen', isFailed);
      const sweep = retryBtn.querySelector('.sk-sweep');
      if (sweep) sweep.hidden = !isFailed;
      retryBtn.disabled = !live.active || !exactEnabled;
    }
    renderActionBanner(data);
    const phase = $('exactPhase');
    const attemptsSection = document.querySelector('.attempts');
    if (!exact && !live.active) {
      phase.textContent = exactEnabled ? 'Idle' : 'Live only · Precision OFF';
      phase.className = 'phase';
      $('currentEmpty').hidden = false;
      const emptyText = $('currentEmptyText');
      const emptyBtn = $('emptyEnableExactBtn');
      if (emptyText) {
        emptyText.textContent = exactEnabled
          ? 'No active session. Open a video and press Start in CaptionFlow — live captions, subtitle discovery, and Precision synchronization run automatically.'
          : 'Precision Mode is OFF; subtitle discovery & live 2-minute checkpoints continue saving automatically when running.';
      }
      if (emptyBtn) emptyBtn.hidden = exactEnabled;
      $('currentBody').hidden = true;
      return;
    }

    if (!exact && live.active) {
      const ph = data?.playhead || {};
      const duration = Number(ph.duration) || 0;
      const coverage = Number(live.coverageSeconds) || 0;
      const cueCount = Number(live.cueCount) || 0;
      const playheadSec = Number.isFinite(Number(live.playhead)) ? Number(live.playhead) : Number(ph.currentTime);
      phase.textContent = PHASE_LABELS['live-only'];
      phase.className = 'phase';
      $('currentEmpty').hidden = true;
      $('currentBody').hidden = false;

      $('videoTitle').textContent = titleCase(live.sourceTitle || ph.title) || 'Active live session';
      const rawUrl = live.url || ph.url || '';
      const cleanUrl = redactUrlQuery(rawUrl);
      const urlEl = $('videoUrl');
      urlEl.textContent = cleanUrl;
      urlEl.href = rawUrl || '#';
      urlEl.hidden = !rawUrl;

      const percent = duration > 0 ? Math.min(100, Math.round((coverage / duration) * 100)) : 0;
      const progressEl = $('progressBar')?.parentElement;
      if (progressEl) progressEl.classList.remove('active');
      $('progressBar')?.style.setProperty('--progress', String(percent / 100));

      $('statStatus').textContent = 'Live · 2-min checkpoints active';
      $('statSource').textContent = exactEnabled ? 'Live Gemini' : 'Live · Precision OFF';
      $('statChunks').textContent = '—';
      $('statLead').textContent = '—';
      $('statCoverage').textContent = duration > 0 ? `${fmtTime(coverage)} / ${fmtTime(duration)}` : fmtTime(coverage);
      $('statCues').textContent = String(cueCount);
      $('statPlayhead').textContent = Number.isFinite(playheadSec) ? fmtTime(playheadSec) : '—';
      const detectedLang = String(live.sourceLanguage || '').trim().toUpperCase();
      const tgtLang = String(live.targetLanguage || 'en').toUpperCase();
      $('statLanguages').textContent = detectedLang && detectedLang !== 'AUTO'
        ? `AUTO (${detectedLang}) → ${tgtLang}`
        : `AUTO → ${tgtLang}`;

      const errorEl = $('exactError');
      errorEl.hidden = !live.error;
      errorEl.textContent = live.error ? plainReason(live.error) : '';
      renderChunks({cueCount, chunks: [], diagnostics: {}}, live);
      $('currentHint').textContent = exactEnabled
        ? 'Live captions and automatic 2-minute checkpoints are active.'
        : 'Precision Mode is OFF. Subtitle discovery and live 2-minute checkpoints continue saving automatically for instant rewind.';
      if (attemptsSection) attemptsSection.hidden = true;
      renderDiagnostics(data, null);
      return;
    }

    if (attemptsSection) attemptsSection.hidden = false;
    const displayPhaseKey = exact.phase === 'failed'
      ? 'failed'
      : exact.savedInCache ? 'cached'
      : exact.complete ? 'exact'
      : (exact.phase || 'preparing');
    phase.textContent = PHASE_LABELS[displayPhaseKey] || exact.phase || 'Preparing';
    phase.className = `phase ${displayPhaseKey}`;
    $('currentEmpty').hidden = true;
    $('currentBody').hidden = false;

    $('videoTitle').textContent = titleCase(exact.title) || 'Untitled video';
    const cleanExactUrl = redactUrlQuery(exact.url || '');
    const urlEl = $('videoUrl');
    urlEl.textContent = cleanExactUrl;
    urlEl.href = exact.url || '#';
    urlEl.hidden = !exact.url;

    const duration = Number(exact.duration) || 0;
    const coverage = Number(exact.coverageSeconds) || 0;
    const percent = exact.phase === 'failed' ? 0
      : exact.complete ? 100
      : duration > 0 ? Math.min(100, Math.round((coverage / duration) * 100)) : 0;
    const progressEl = $('progressBar')?.parentElement;
    if (progressEl) progressEl.classList.toggle('active', exact.phase === 'preparing' && !exact.complete);
    $('progressBar')?.style.setProperty('--progress', String(percent / 100));

    $('statStatus').textContent = exact.phase === 'failed'
      ? 'Live checkpoints active'
      : exact.complete ? (exact.savedInCache ? 'Complete · saved' : 'Complete · ready') : `Preparing · ${percent}%`;
    $('statSource').textContent = SOURCE_LABELS[exact.source] || exact.source
      || (exact.phase === 'failed' ? 'Live checkpoints' : 'Discovering…');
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
    const detectedLang = String(exact.sourceLanguage || live.sourceLanguage || '').trim().toUpperCase();
    const tgtLang = String(exact.targetLanguage || live.targetLanguage || 'en').toUpperCase();
    $('statLanguages').textContent = detectedLang && detectedLang !== 'AUTO'
      ? `AUTO (${detectedLang}) → ${tgtLang}`
      : `AUTO → ${tgtLang}`;

    const errorEl = $('exactError');
    errorEl.hidden = !exact.error;
    errorEl.textContent = exact.error
      ? `Background download stopped: ${plainReason(exact.error)} Live captions & 2-minute checkpoints keep saving.`
      : '';
    renderChunks(exact, live);
    $('currentHint').textContent = exact.phase === 'failed'
      ? 'Every download source was tried — see Source attempts below. Live captions continue saving 2-minute checkpoints for instant rewind.'
      : exact.savedInCache
        ? 'Captions are ready and saved on this device. Replaying or seeking loads them instantly.'
        : exact.complete
          ? 'Captions are ready for this video.'
          : 'Audio-only chunks process in parallel and switch to Precision automatically at 60s lead.';
    renderDiagnostics(data, exact);
    renderAttempts(exact);
  }

  function renderChunks(exact, live = null) {
    const panel = $('chunksPanel');
    const grid = $('chunkGrid');
    const metaEl = $('chunksMeta');
    const exportBtn = $('exportCurrentSrtBtn');
    if (!panel || !grid) return;
    const chunks = Array.isArray(exact?.chunks) ? exact.chunks : [];
    const ed = exact?.diagnostics || {};
    const totalCues = Math.max(Number(exact?.cueCount) || 0, Number(live?.cueCount) || 0);
    const canExportLive = Boolean(live?.active) || totalCues > 0;
    if (exportBtn) exportBtn.hidden = !canExportLive;
    if (!chunks.length && !ed.audioBytesFetched && !canExportLive) {
      panel.hidden = true;
      lastChunksSig = '';
      return;
    }
    panel.hidden = false;
    const metaParts = [];
    if (chunks.length) {
      metaParts.push(`${exact.chunksDone || 0} of ${chunks.length} ready`);
      metaParts.push('2m primer → 5m → 10m');
    } else if (live?.active) {
      metaParts.push('2-min automatic checkpoints');
    }
    if (ed.audioBytesFetched) metaParts.push(`${fmtBytes(ed.audioBytesFetched)} audio`);
    metaParts.push(ed.videoBytesDiscarded ? `${fmtBytes(ed.videoBytesDiscarded)} video discarded` : '0 B video stored');
    if (exact.timingMode) metaParts.push(`Timing: ${exact.timingLocked ? 'Locked' : exact.timingMode}`);
    if (exact.sourceSelectionMode) metaParts.push(`Mode: ${exact.sourceSelectionMode}`);
    if (exact.audioProcessingEnabled === false) metaParts.push('Audio OFF');
    if (exact.persistenceState) metaParts.push(`Vault: ${exact.persistenceState}`);
    if (metaEl) metaEl.textContent = metaParts.join(' · ');

    const chunksSig = JSON.stringify(chunks);
    if (chunksSig === lastChunksSig) return;
    lastChunksSig = chunksSig;

    if (!chunks.length) {
      grid.replaceChildren();
      return;
    }
    grid.replaceChildren(...chunks.map((chunk) => {
      const pill = document.createElement('div');
      pill.className = `chunk-pill ${chunk.status || 'queued'}`;
      const fill = document.createElement('div');
      fill.className = 'chunk-pill-fill';
      const pct = Math.max(0, Math.min(100, Number(chunk.percent) || 0));
      fill.style.setProperty('--progress', String(pct / 100));
      const top = document.createElement('div');
      top.className = 'chunk-pill-top';
      const label = document.createElement('span');
      label.textContent = `#${chunk.index}`;
      const state = document.createElement('span');
      state.className = 'chunk-pill-state';
      state.textContent = chunk.status === 'done' ? 'Ready'
        : chunk.status === 'active' ? `${chunk.percent || 0}%`
        : 'Queued';
      top.append(label, state);
      const time = document.createElement('div');
      time.className = 'chunk-pill-time';
      time.textContent = `${fmtTime(chunk.startSec)} – ${fmtTime(chunk.endSec)}`;
      pill.append(fill, top, time);
      return pill;
    }));
  }

  // ---- saved caption files (IndexedDB: complete + partial checkpoints) ----
  async function downloadSrt(meta, button) {
    if (!cache || !engine) return;
    button.disabled = true;
    try {
      const hit = meta.status === 'partial' && typeof cache.getPartial === 'function'
        ? await cache.getPartial(meta.key, meta.fingerprint || null)
        : await cache.get(meta.key, meta.fingerprint || null);
      if (!hit?.cues?.length) throw new Error('empty');
      const srt = engine.exportSRT(hit.cues);
      const filename = engine.srtFilename(
        meta.fingerprint?.title || 'captionflow-captions', meta.targetLanguage || 'en');
      const url = URL.createObjectURL(new Blob([srt], {type: 'text/plain;charset=utf-8'}));
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = filename;
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
    } catch {
      button.textContent = 'Unavailable';
      setTimeout(() => { if (button.isConnected) button.textContent = 'Download SRT'; }, 1600);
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
    try {
      metas = await cache.list();
    } catch { /* IndexedDB busy; next refresh retries */ }
    const totalBytes = metas.reduce((sum, m) => sum + (Number(m.bytes) || 0), 0);
    const maxFiles = cache.maxFiles || 1000;
    $('cacheSummary').textContent = `${metas.length} / ${maxFiles} files · ${fmtBytes(totalBytes)}`;
    $('cacheEmpty').hidden = metas.length > 0;

    const cacheSig = JSON.stringify(metas.map((m) => ({
      key: m.key, status: m.status, cueCount: m.cueCount, bytes: m.bytes, lastAccess: m.lastAccess
    })));
    if (cacheSig === lastCacheSig) return;
    lastCacheSig = cacheSig;

    list.replaceChildren(...metas.map((meta) => {
      const fp = meta.fingerprint || {};
      const row = document.createElement('li');
      row.className = 'cache-row';

      const main = document.createElement('div');
      main.className = 'cache-main';
      const titleRow = document.createElement('div');
      titleRow.className = 'cache-title-row';
      const title = document.createElement('div');
      title.className = 'cache-title';
      title.textContent = titleCase(fp.title) || fp.normalizedUrl || 'Untitled video';
      const badge = document.createElement('span');
      const isPartial = meta.status === 'partial';
      badge.className = `cache-badge${isPartial ? ' partial' : ''}`;
      badge.textContent = isPartial ? 'Checkpoint' : 'Complete';
      titleRow.append(title, badge);

      const metaLine = document.createElement('div');
      metaLine.className = 'cache-meta';
      metaLine.textContent = [
        fp.duration ? fmtTime(fp.duration) : null,
        `${meta.cueCount || 0} cues`,
        `${(meta.sourceLanguage || 'auto').toUpperCase()} → ${(meta.targetLanguage || 'en').toUpperCase()}`,
        fmtBytes(meta.bytes),
        `saved ${fmtDate(meta.updatedAt || meta.createdAt)}`,
        fp.site || null
      ].filter(Boolean).join(' · ');
      main.append(titleRow, metaLine);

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
        if (isPartial && typeof cache.deletePartial === 'function') {
          await cache.deletePartial(meta.key).catch(() => {});
        } else {
          await cache.delete(meta.key).catch(() => {});
        }
        lastCacheSig = '';
        void refreshCache();
      });
      actions.append(download, remove);
      row.append(main, actions);
      return row;
    }));
  }

  $('copyDebugButton').addEventListener('click', async () => {
    const btn = $('copyDebugButton');
    const original = btn.textContent;
    try {
      await refreshStatus();
      const text = JSON.stringify(buildDebugPayload(), null, 2);
      await navigator.clipboard.writeText(text);
      btn.textContent = 'Copied';
    } catch {
      btn.textContent = 'Copy failed';
    } finally {
      setTimeout(() => { btn.textContent = original; }, 1600);
    }
  });
  $('exportDebugButton').addEventListener('click', async () => {
    await refreshStatus();
    const json = JSON.stringify(buildDebugPayload(), null, 2);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const url = URL.createObjectURL(new Blob([json], {type: 'application/json'}));
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `lingo-debug-${stamp}.json`;
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  });
  $('refreshButton').addEventListener('click', () => {
    lastCacheSig = '';
    void refreshStatus();
    void refreshCache();
  });
  const setExactPrep = async (enabled) => {
    await chrome.runtime.sendMessage({type: 'toggle-exact-prep', enabled}).catch(() => {});
    setTimeout(() => { void refreshStatus(); }, 250);
  };
  $('sessionExactToggle')?.addEventListener('click', () => {
    const curOn = $('sessionExactToggle')?.classList.contains('on');
    void setExactPrep(!curOn);
  });
  $('emptyEnableExactBtn')?.addEventListener('click', () => void setExactPrep(true));
  $('retryExactButton')?.addEventListener('click', async () => {
    const btn = $('retryExactButton');
    btn.disabled = true;
    await chrome.runtime.sendMessage({type: 'retry-exact'}).catch(() => {});
    setTimeout(() => { btn.disabled = false; void refreshStatus(); }, 600);
  });
  $('actionSettingsBtn')?.addEventListener('click', () => {
    void chrome.runtime.openOptionsPage();
  });
  $('actionBannerDismiss')?.addEventListener('click', () => {
    bannerDismissed = true;
    chrome.storage?.local?.set?.({sessionBannerDismissed: true}).catch(() => {});
    const banner = $('actionBanner');
    if (banner) banner.hidden = true;
  });
  $('exportCurrentSrtBtn')?.addEventListener('click', async () => {
    const btn = $('exportCurrentSrtBtn');
    btn.disabled = true;
    try {
      const res = await chrome.runtime.sendMessage({target: 'offscreen', type: 'exact-export-srt'});
      if (!res?.ok || !res.srt) throw new Error(res?.error || 'exact_no_cues');
      const url = URL.createObjectURL(new Blob([res.srt], {type: 'text/plain;charset=utf-8'}));
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = res.filename || 'captionflow-captions.srt';
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
    } catch {
      btn.textContent = 'Not ready';
      setTimeout(() => { btn.textContent = 'Download SRT'; }, 1400);
    } finally {
      btn.disabled = false;
    }
  });
  $('actionBannerBtn')?.addEventListener('click', async () => {
    const btn = $('actionBannerBtn');
    if (btn.dataset.mode === 'extensions') {
      if (chrome.runtime?.id) {
        void chrome.tabs.create({url: `chrome://extensions/?id=${chrome.runtime.id}`});
      }
      return;
    }
    btn.disabled = true;
    try {
      const stored = await chrome.storage.local.get('settings').catch(() => ({}));
      const next = {...(stored?.settings || {}), consentVersion: 1, groqAudioConsentVersion: 1};
      await chrome.storage.local.set({settings: next});
      await chrome.runtime.sendMessage({type: 'audio', config: next}).catch(() => {});
      await chrome.runtime.sendMessage({type: 'retry-exact'}).catch(() => {});
      setTimeout(() => { void refreshStatus(); }, 500);
    } finally {
      btn.disabled = false;
    }
  });
  void refreshStatus();
  void refreshCache();
  setInterval(() => { if (document.visibilityState === 'visible') void refreshStatus(); }, 1500);
  setInterval(() => { if (document.visibilityState === 'visible') void refreshCache(); }, 6000);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      void refreshStatus();
      void refreshCache();
    }
  });
})();
