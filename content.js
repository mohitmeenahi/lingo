(() => {
  // Re-injection (e.g. after an extension reload) replaces the previous
  // instance instead of leaving an orphaned listener that never fires.
  const previous = window.__lingoSubtitleOverlay;
  if (previous) {
    if (typeof previous.teardown !== 'function') return;
    try { previous.teardown(); } catch (e) { /* already gone */ }
  }
  const CaptionTrackCtor = window.LingoCaptionTrack;
  if (typeof CaptionTrackCtor !== 'function') return; // caption-track.js must load first
  const listenerAC = new AbortController();
  const sig = { signal: listenerAC.signal };

  // Caption appearance defaults; overridden per-key by
  // settings.captionStyle in each overlay message.
  const DEFAULTS = {
    position: 'auto-video',
    textSize: 19,
    sourceSize: 15,
    textColor: '#ffffff',
    sourceColor: '',
    textOpacity: 100,
    sourceOpacity: 88,
    outline: 'light',
    outlineColor: '#000000',
    bgColor: '#000000',
    bgOpacity: 0,
    bgPadding: 12,
    bgRadius: 6,
    delayMode: 'auto',
    delayMs: 0,
    bottom: 40,
    width: 1000,
    autoScale: true,
    autoSync: true,
    fontWeight: 600,
    lineHeight: 1.35,
    fontFamily: 'system',
    align: 'center',
    uppercase: false,
    fade: false,
    autoEmoji: false,
    sourceOrder: 'source-top',
    posLeft: null,
    posTop: null,
    posFracX: null,
    posFracY: null
  };
  let style = { ...DEFAULTS };
  let styleSignature = '';

  const host = document.createElement('div');
  const arabicFont = chrome.runtime.getURL('assets/vazirmatn-arabic.woff2');
  const latinFont = chrome.runtime.getURL('assets/vazirmatn-latin.woff2');
  host.id = 'lingo-subtitle-host';
  document.getElementById(host.id)?.remove(); // stale host from a crashed instance
  host.style.cssText = 'position:fixed;left:0;top:0;width:100vw;height:0;overflow:visible;z-index:2147483647;pointer-events:none;display:none;';
  const shadow = host.attachShadow({ mode: 'open' });
  shadow.innerHTML = `
    <style>
      @font-face { font-family:Vazirmatn; src:url('${arabicFont}') format('woff2'); font-weight:100 900; unicode-range:U+0600-06FF,U+0750-077F,U+08A0-08FF,U+FB50-FDFF,U+FE70-FEFF; }
      @font-face { font-family:Vazirmatn; src:url('${latinFont}') format('woff2'); font-weight:100 900; unicode-range:U+0000-05FF; }
      :host { all: initial; }
      .box { position:fixed; left:0; top:0; display:inline-block; max-width:100%; cursor:grab;
             min-width:180px; min-height:44px; box-sizing:border-box;
             user-select:none; -webkit-user-select:none; touch-action:none; pointer-events:auto;
             border-radius:10px; }
      .box::before { content:''; position:absolute; inset:-14px -18px; }
      .box:hover { outline:1px dashed rgba(140,200,255,.45); outline-offset:5px; }
      .box:focus-visible { outline:2px solid rgba(100,195,255,.9); outline-offset:5px; }
      .box:active { cursor:grabbing; }
      .box.quiet { opacity:0; pointer-events:none; }
      .box.fade { transition:opacity 180ms cubic-bezier(.32,.72,0,1); }
      .lines, .lines p { pointer-events:none; }
      .lines p { margin:0; text-wrap:balance; white-space:pre-line; unicode-bidi:plaintext; }
      .lines p.placeholder { opacity:.6; }
      .lines p .emoji { text-shadow:none; font-family:"Apple Color Emoji","Segoe UI Emoji","Noto Color Emoji",sans-serif; }
      .resize { position:absolute; right:-8px; bottom:-8px; width:32px; height:32px; cursor:nwse-resize;
                touch-action:none; opacity:0; transition:opacity 150ms ease; }
      .resize::after { content:''; position:absolute; right:2px; bottom:2px; width:10px; height:10px;
                border-right:2.5px solid rgba(255,255,255,.65); border-bottom:2.5px solid rgba(255,255,255,.65);
                border-bottom-right-radius:5px; }
      .box:hover .resize, .box:focus-visible .resize { opacity:1; }

      .exact-pill {
        appearance:none; -webkit-appearance:none; margin:0; box-sizing:border-box;
        position:fixed; left:0; top:0; z-index:2147483647; isolation:isolate;
        display:none; align-items:center; gap:7px;
        height:25px; padding:0 11px 0 9px; border-radius:999px;
        pointer-events:auto; cursor:pointer; user-select:none;
        font:600 11.5px/1 -apple-system,BlinkMacSystemFont,"SF Pro Text","Inter",system-ui,sans-serif;
        font-variant-numeric:tabular-nums; letter-spacing:.01em; white-space:nowrap;
        color:#f1f3f7;
        background:linear-gradient(180deg, #272b34 0%, #171a20 100%);
        border:1px solid #090b0f;
        box-shadow:inset 0 1px 0 rgba(255,255,255,.18), inset 0 -1px 0 rgba(0,0,0,.45), 0 4px 12px rgba(0,0,0,.55);
        opacity:.88;
        transform:translate3d(0,0,0);
        transition:opacity 180ms cubic-bezier(.23,1,.32,1), transform 180ms cubic-bezier(.23,1,.32,1), border-color 180ms ease;
      }
      .exact-pill:hover { opacity:1; }
      .exact-pill:focus-visible { opacity:1; outline:2px solid #68b5ff; outline-offset:2px; }
      .exact-pill .pill-dot {
        width:7px; height:7px; border-radius:50%; flex:none;
        background:radial-gradient(circle at 35% 30%, rgba(255,255,255,.32), #434956 58%, #1d2028 100%);
        box-shadow:inset 0 -1px 1px rgba(0,0,0,.6), 0 1px 0 rgba(255,255,255,.12);
      }
      .exact-pill[data-tone="exact"] {
        background:linear-gradient(180deg, #1b2f22 0%, #121e17 100%);
        border-color:rgba(48,209,88,.54);
        color:#d8ffe3;
      }
      .exact-pill[data-tone="exact"] .pill-dot {
        background:radial-gradient(circle at 35% 30%, #dcffe6 0%, #30d158 52%, #138433 100%);
        box-shadow:0 0 8px rgba(48,209,88,.78), inset 0 -1px 1px rgba(0,0,0,.25);
      }
      .exact-pill[data-tone="preparing"] {
        background:linear-gradient(180deg, #212a3a 0%, #151b26 100%);
        border-color:rgba(90,175,255,.45);
        color:#dbeeff;
      }
      .exact-pill[data-tone="preparing"] .pill-dot {
        background:radial-gradient(circle at 35% 30%, #e0f2ff 0%, #4ba1ff 55%, #115dc4 100%);
        box-shadow:0 0 7px rgba(75,161,255,.72);
      }
      .exact-pill[data-tone="error"] {
        background:linear-gradient(180deg, #32241a 0%, #201610 100%);
        border-color:rgba(245,166,35,.48);
        color:#ffe5bd;
      }
      .exact-pill[data-tone="error"] .pill-dot {
        background:radial-gradient(circle at 35% 30%, #fff2cc 0%, #f5a623 55%, #9a5d07 100%);
        box-shadow:0 0 7px rgba(245,166,35,.72);
      }

      .lingo-toast {
        position:fixed; left:50%; bottom:88px; z-index:2147483647; isolation:isolate;
        padding:9px 16px; border-radius:999px;
        background:linear-gradient(180deg, #262a33 0%, #161920 100%); color:#f1f3f7;
        font:600 12.5px/1 -apple-system,BlinkMacSystemFont,"SF Pro Text",system-ui,sans-serif;
        border:1px solid #090b0f;
        box-shadow:inset 0 1px 0 rgba(255,255,255,.16), 0 8px 24px rgba(0,0,0,.62);
        pointer-events:none; white-space:nowrap;
        opacity:0; transform:translate3d(-50%, 8px, 0);
        transition:opacity 180ms cubic-bezier(.23,1,.32,1), transform 180ms cubic-bezier(.23,1,.32,1);
      }
      .lingo-toast.is-visible {
        opacity:1; transform:translate3d(-50%, 0, 0);
      }

      @media (prefers-reduced-transparency: reduce) {
        .exact-pill, .exact-pill[data-tone], .lingo-toast {
          backdrop-filter:none; -webkit-backdrop-filter:none;
          background:rgba(12,16,28,.96);
        }
      }
      @media (prefers-reduced-motion: reduce) {
        .box.fade, .resize, .exact-pill, .lingo-toast {
          transition:none;
        }
      }
    </style>
    <button type="button" class="exact-pill" title="Synced captions — click to export SRT" aria-label="Synced captions — click to export SRT"><i class="pill-dot" aria-hidden="true"></i><span class="pill-label"></span></button>
    <div class="box" role="status" aria-live="polite" tabindex="0" aria-label="Captions — drag to move, arrow keys nudge, double-click resets">
      <div class="lines" dir="auto"></div>
      <div class="resize" title="Drag to resize"></div>
    </div>`;
  document.documentElement.append(host);

  const exactPill = shadow.querySelector('.exact-pill');
  const exactPillLabel = shadow.querySelector('.pill-label');
  const box = shadow.querySelector('.box');
  const linesEl = shadow.querySelector('.lines');
  const resizeGrip = shadow.querySelector('.resize');
  const tracks = { source: new CaptionTrackCtor(), translated: new CaptionTrackCtor() };
  let current = { active: false, sourceEnabled: false, translatedEnabled: false, placeholder: 'Waiting for translation…' };
  let timer = null;
  let pollTimer = null;
  let hovering = false;
  let dragState = null;
  let resizeState = null;
  let cachedVideo = null;
  let cachedIframe = null;
  let cachedBoxWidth = 0;
  let cachedBoxHeight = 0;
  let cachedPillWidth = 110;
  let lastScale = 1;
  let videoRO = null;
  let boxRO = null;
  let pillRO = null;
  let mediaMO = null;
  let lastPagePath = `${location.pathname}${location.search}`;

  if (window.ResizeObserver) {
    boxRO = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const w = entry.contentRect.width;
        const h = entry.contentRect.height;
        if (Math.abs(w - cachedBoxWidth) > 2 || Math.abs(h - cachedBoxHeight) > 2) {
          cachedBoxWidth = w;
          cachedBoxHeight = h;
          queuePlace();
        }
      }
    });
    boxRO.observe(box);

    pillRO = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const w = entry.borderBoxSize?.[0]?.inlineSize || entry.contentRect.width + 20;
        if (w > 0 && Math.abs(w - cachedPillWidth) > 2) {
          cachedPillWidth = w;
          queuePlace();
        }
      }
    });
    pillRO.observe(exactPill);
  }

  function hexToRgba(hex, alpha) {
    const m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
    if (!m) return `rgba(0,0,0,${alpha})`;
    const n = parseInt(m[1], 16);
    return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${alpha})`;
  }

  function edgeShadow(kind, color) {
    const c = color || '#000000';
    switch (kind) {
      case 'none': return 'none';
      case 'shadow': return `0 2px 5px ${hexToRgba(c, .9)}`;
      case 'strong': return `-2px -2px 0 ${c},2px -2px 0 ${c},-2px 2px 0 ${c},2px 2px 0 ${c},0 3px 6px ${hexToRgba(c, .95)}`;
      case 'raised': return `0 -2px 0 ${hexToRgba(c, .85)},0 2px 4px ${hexToRgba(c, .6)}`;
      case 'depressed': return `0 2px 0 ${hexToRgba(c, .85)},0 -1px 3px ${hexToRgba(c, .6)}`;
      default: return `-1px -1px 0 ${c},1px -1px 0 ${c},-1px 1px 0 ${c},1px 1px 0 ${c},0 2px 5px ${hexToRgba(c, .9)}`;
    }
  }

  const FONTS = {
    system: 'system-ui,-apple-system,"Segoe UI",Roboto,Vazirmatn,sans-serif',
    bold: '"Arial Black",Arial,Vazirmatn,sans-serif',
    serif: 'Georgia,"Times New Roman",Vazirmatn,serif',
    mono: 'ui-monospace,Menlo,Consolas,Vazirmatn,monospace',
    rounded: '"Comic Sans MS","Chalkboard SE","Segoe UI",Vazirmatn,sans-serif',
    trebuchet: '"Trebuchet MS","Lucida Grande","Segoe UI",Vazirmatn,sans-serif'
  };

  // ---- video tracking (cached reference + MutationObserver, zero 10Hz scans) ----

  function queryDeep(selector, root = document, maxNodes = 900) {
    const out = [];
    const seen = new Set();
    const roots = [root];
    let visited = 0;
    while (roots.length && visited < maxNodes) {
      const r = roots.shift();
      if (!r?.querySelectorAll) continue;
      try {
        for (const el of r.querySelectorAll(selector)) {
          if (!seen.has(el)) { seen.add(el); out.push(el); }
        }
        for (const el of r.querySelectorAll('*')) {
          visited += 1;
          if (visited >= maxNodes) break;
          if (el.id === 'lingo-subtitle-host') continue;
          if (el.shadowRoot && roots.length < 32) roots.push(el.shadowRoot);
        }
      } catch {}
    }
    return out;
  }

  function pickVideo() {
    let best = null;
    let bestScore = 0;
    const fsEl = document.fullscreenElement;
    for (const video of queryDeep('video')) {
      if (exact.manualMode && Number.isInteger(exact.manualTargetVideoIndex)) {
        const all = queryDeep('video');
        const chosen = all[exact.manualTargetVideoIndex];
        if (chosen && chosen.isConnected) {
          cachedVideo = chosen;
          return chosen;
        }
      }
      const r = video.getBoundingClientRect();
      const visW = Math.min(r.right, innerWidth) - Math.max(r.left, 0);
      const visH = Math.min(r.bottom, innerHeight) - Math.max(r.top, 0);
      const playing = !video.paused && !video.ended;
      if (visW < 200 || visH < 120) { if (!playing || visW < 120 || visH < 68) continue; }
      const computed = getComputedStyle(video);
      if (computed.visibility === 'hidden' || Number(computed.opacity) === 0) continue;
      let score = visW * visH;
      if (playing) score *= 10;
      if (playing && !video.muted) score *= 3;
      if (video.readyState > 0) score *= 1.5;
      if (video.muted && video.loop) score *= 0.15;
      const reel = video.closest?.('ytd-reel-video-renderer');
      if (reel) {
        score *= reel.hasAttribute('is-active') ? 8 : 0.04;
      }
      if (fsEl && (video === fsEl || fsEl.contains(video))) score *= 12;
      if (video === cachedVideo) score *= 1.4;
      if (score > bestScore) { bestScore = score; best = video; }
    }
    cachedVideo = best;
    return best;
  }

  // Fast connected-video lookup for 100ms exactTick (avoids full DOM traversal)
  function getActiveVideoFast() {
    if (cachedVideo && cachedVideo.isConnected && !cachedVideo.ended) {
      return cachedVideo;
    }
    return pickVideo();
  }

  const IFRAME_IGNORE_RE = /(?:doubleclick|googlesyndication|googleadservices|disqus\.com|facebook\.com\/plugins|recaptcha|hcaptcha|turnstile)/i;
  function pickPlayerIframe(targetFrameUrl = '') {
    let best = null;
    let bestScore = 0;
    const fsEl = document.fullscreenElement;
    let targetOriginPath = '';
    try {
      if (targetFrameUrl) {
        const u = new URL(targetFrameUrl);
        targetOriginPath = `${u.origin}${u.pathname}`;
      }
    } catch {}
    for (const frame of queryDeep('iframe')) {
      const r = frame.getBoundingClientRect();
      const visW = Math.min(r.right, innerWidth) - Math.max(r.left, 0);
      const visH = Math.min(r.bottom, innerHeight) - Math.max(r.top, 0);
      if (visW < 240 || visH < 140) continue;
      const computed = getComputedStyle(frame);
      if (computed.visibility === 'hidden' || Number(computed.opacity) === 0) continue;
      const src = frame.getAttribute('src') || frame.src || '';
      if (!targetFrameUrl && IFRAME_IGNORE_RE.test(src)) continue;
      let score = visW * visH;
      if (fsEl && (frame === fsEl || fsEl.contains(frame))) score *= 14;
      if (targetFrameUrl && src) {
        if (src === targetFrameUrl) score *= 25;
        else if (targetOriginPath && src.startsWith(targetOriginPath)) score *= 15;
        else {
          try { if (new URL(src, location.href).origin === new URL(targetFrameUrl).origin) score *= 4; } catch {}
        }
      } else {
        const aspect = visW / Math.max(1, visH);
        if (aspect < 0.45 || aspect > 2.8) score *= 0.25;
      }
      if (frame === cachedIframe) score *= 1.3;
      if (score > bestScore) { bestScore = score; best = frame; }
    }
    cachedIframe = best;
    return best;
  }

  function iframeRect(frame) {
    const r = frame.getBoundingClientRect();
    const left = Math.max(0, r.left), top = Math.max(0, r.top);
    const right = Math.min(innerWidth, r.right), bottom = Math.min(innerHeight, r.bottom);
    return { left, top, right, bottom, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
  }

  function targetPlayerBox({ fast = false } = {}) {
    const video = fast ? getActiveVideoFast() : pickVideo();
    if (video) return { video, iframe: null, pic: pictureRect(video) };
    if (cachedIframe && cachedIframe.isConnected) {
      return { video: null, iframe: cachedIframe, pic: iframeRect(cachedIframe) };
    }
    const iframe = pickPlayerIframe(remotePlayhead.frameUrl);
    if (iframe) return { video: null, iframe, pic: iframeRect(iframe) };
    return { video: null, iframe: null, pic: null };
  }

  // Invalidate cached video only when a video element is added/removed
  if (typeof MutationObserver === 'function' && document.documentElement) {
    let moTimer = 0;
    mediaMO = new MutationObserver((records) => {
      for (const rec of records) {
        for (const node of rec.removedNodes) {
          if (node === cachedVideo || (node.contains && cachedVideo && node.contains(cachedVideo))) {
            cachedVideo = null;
          }
          if (node === cachedIframe || (node.contains && cachedIframe && node.contains(cachedIframe))) {
            cachedIframe = null;
          }
        }
        if (rec.addedNodes.length && !moTimer) {
          moTimer = setTimeout(() => {
            moTimer = 0;
            if (!cachedVideo || !cachedVideo.isConnected) pickVideo();
          }, 250);
        }
      }
    });
    mediaMO.observe(document.documentElement, { childList: true, subtree: true });
  }

  // The actual picture area inside the element box (letterbox/pillarbox).
  function pictureRect(video) {
    const r = video.getBoundingClientRect();
    const vw = video.videoWidth, vh = video.videoHeight;
    if (!vw || !vh) return r;
    const fit = getComputedStyle(video).objectFit;
    const contain = Math.min(r.width / vw, r.height / vh);
    const scale = fit === 'cover' ? Math.max(r.width / vw, r.height / vh)
      : fit === 'none' ? 1
      : fit === 'scale-down' ? Math.min(1, contain)
      : contain;
    const w = vw * scale, h = vh * scale;
    const pos = getComputedStyle(video).objectPosition || '50% 50%';
    let fracX = null, fracY = null;
    for (const token of pos.trim().split(/\s+/)) {
      if (token === 'left') fracX = 0;
      else if (token === 'right') fracX = 1;
      else if (token === 'top') fracY = 0;
      else if (token === 'bottom') fracY = 1;
      else if (token === 'center') { if (fracX === null) fracX = 0.5; else if (fracY === null) fracY = 0.5; }
      else if (token.endsWith('%')) {
        const v = Number(token.slice(0, -1)) / 100;
        if (fracX === null) fracX = v; else if (fracY === null) fracY = v;
      }
    }
    const left = r.left + (r.width - w) * (fracX ?? 0.5);
    const top = r.top + (r.height - h) * (fracY ?? 0.5);
    const cl = Math.max(left, r.left), ct = Math.max(top, r.top);
    const cr = Math.min(left + w, r.right), cb = Math.min(top + h, r.bottom);
    return { left: cl, top: ct, right: cr, bottom: cb, width: cr - cl, height: cb - ct };
  }

  function ensureParent() {
    const fs = document.fullscreenElement;
    const parent = fs && fs.tagName !== 'VIDEO' && fs.tagName !== 'IFRAME'
      ? fs : document.documentElement;
    if (host.parentNode !== parent) parent.appendChild(host);
  }

  function setStyle(el, prop, value) {
    if (el.style[prop] !== value) el.style[prop] = value;
  }

  function validFrac(v) {
    return (typeof v === 'number' && Number.isFinite(v))
      ? Math.max(0, Math.min(1, v)) : null;
  }

  function applyFontScale(pic) {
    const effectiveH = pic && pic.height > pic.width * 1.15
      ? Math.min(pic.height, pic.width * 1.25)
      : pic?.height;
    const scale = style.autoScale && pic
      ? Math.max(0.6, Math.min(2.2, effectiveH / 480)) : 1;
    if (Math.abs(scale - lastScale) < 0.02) return;
    lastScale = scale;
    styleLines();
  }

  function estimatedBoxHeight() {
    return cachedBoxHeight ||
      ((current.sourceEnabled ? style.sourceSize : 0) + style.textSize) *
        style.lineHeight * lastScale + 10;
  }

  function setBoxPosition(left, top, width, textAlign) {
    setStyle(box, 'width', width + 'px');
    setStyle(box, 'textAlign', textAlign);
    setStyle(box, 'transform', `translate3d(${Math.round(left)}px, ${Math.round(top)}px, 0)`);
  }

  // Position the caption box using composited translate3d(x, y, 0).
  function place() {
    ensureParent();
    const KNOWN = ['auto-video', 'video-relative', 'custom',
      'bottom-center', 'bottom-left', 'bottom-right',
      'top-center', 'top-left', 'top-right'];
    let pos = KNOWN.includes(style.position) ? style.position : 'auto-video';
    if (pos === 'custom' && (style.posLeft === null || style.posTop === null)) pos = 'auto-video';
    const { video, pic } = targetPlayerBox({ fast: true });
    placeExactPill(pic);
    applyFontScale(pic);
    let width = Math.min(style.width, innerWidth - 24);
    const boxH = estimatedBoxHeight();

    if (pos === 'custom') {
      const left = Math.max(0, Math.min(innerWidth - 120, style.posLeft));
      const top = Math.max(0, Math.min(innerHeight - 40, style.posTop));
      setBoxPosition(left, top, width, 'center');
      return;
    }

    if (pos === 'video-relative' && pic) {
      width = Math.min(style.width, Math.max(200, pic.width - 32));
      const fracX = validFrac(style.posFracX) ?? 0.5;
      const fracY = validFrac(style.posFracY) ?? 0.92;
      const boxHalfW = Math.min(width / 2, Math.max(60, (cachedBoxWidth || 300) / 2));
      const loX = pic.left + boxHalfW, hiX = pic.right - boxHalfW;
      const anchorX = loX > hiX ? pic.left + pic.width / 2
        : Math.max(loX, Math.min(hiX, pic.left + fracX * pic.width));
      const loY = pic.top + Math.min(boxH, Math.max(0, pic.height - 4));
      const anchorY = Math.max(loY, Math.min(pic.bottom - 4, pic.top + fracY * pic.height));
      setBoxPosition(anchorX - width / 2, anchorY - boxH, width, 'center');
      return;
    }

    if (pos === 'auto-video' || pos === 'video-relative') {
      if (pic && pic.width > 0 && pic.height > 0) {
        const isPortrait = pic.height > pic.width * 1.15;
        const isShorts = isPortrait && (
          Boolean(video?.closest?.('ytd-reel-video-renderer, #shorts-container, ytd-shorts'))
          || /\/shorts\//i.test(location.pathname)
        );
        const rightInset = isShorts ? Math.min(58, Math.round(pic.width * 0.15)) : 16;
        const leftInset = isShorts ? 10 : 16;
        width = Math.min(style.width, Math.max(160, pic.width - leftInset - rightInset));
        const left = isShorts
          ? Math.max(4, Math.min(innerWidth - width - 4, pic.left + leftInset))
          : Math.max(4, Math.min(innerWidth - width - 4, pic.left + (pic.width - width) / 2));
        const offset = isShorts
          ? Math.max(84, Math.min(132, Math.round(pic.height * 0.17)))
          : isPortrait
            ? Math.max(44, Math.min(92, Math.round(pic.height * 0.11)))
            : Math.max(14, Math.min(36, pic.height * 0.035));
        const top = Math.max(8, pic.bottom - offset - boxH);
        setBoxPosition(left, top, width, 'center');
        return;
      }
      pos = 'bottom-center';
    }

    const isTop = pos.startsWith('top');
    const area = pic || { left: 0, top: 0, right: innerWidth, bottom: innerHeight,
                          width: innerWidth, height: innerHeight };
    width = Math.min(width, Math.max(200, area.width - 32));
    const edge = pic ? 16 : 24;
    const bottomEdge = pic ? 16 : Math.max(16, Number(style.bottom) || 40);
    const top = isTop ? (area.top + edge) : Math.max(8, area.bottom - bottomEdge - boxH);
    if (pos.endsWith('left')) {
      setBoxPosition(area.left + edge, top, width, 'left');
    } else if (pos.endsWith('right')) {
      setBoxPosition(Math.max(4, area.right - width - edge), top, width, 'right');
    } else {
      setBoxPosition(area.left + (area.width - width) / 2, top, width, 'center');
    }
  }

  let placeQueued = false;
  function queuePlace() {
    if (placeQueued) return;
    placeQueued = true;
    requestAnimationFrame(() => { placeQueued = false; place(); });
  }
  addEventListener('resize', queuePlace, sig);
  addEventListener('scroll', queuePlace, { passive: true, capture: true, signal: listenerAC.signal });
  if (window.visualViewport) {
    visualViewport.addEventListener('resize', queuePlace, sig);
    visualViewport.addEventListener('scroll', queuePlace, sig);
  }
  const onFullscreen = () => {
    ensureParent();
    queuePlace();
    setTimeout(place, 150);
    setTimeout(place, 450);
  };
  document.addEventListener('fullscreenchange', onFullscreen, sig);
  document.addEventListener('webkitfullscreenchange', onFullscreen, sig);
  const onSpaNavigate = () => {
    const nextPath = `${location.pathname}${location.search}`;
    if (nextPath !== lastPagePath) {
      lastPagePath = nextPath;
      cachedVideo = null;
      cachedIframe = null;
      if (exact.manualMode) {
        try {
          chrome.runtime.sendMessage({type: 'library-check-route', url: location.href}, (res) => {
            if (chrome.runtime.lastError || !res?.keep) {
              clearManualPlayback();
            } else {
              exact.manualUrl = location.href;
              queuePlace();
              exactTick();
            }
          });
        } catch {
          clearManualPlayback();
        }
      } else if (exact.phase !== 'idle') {
        exactReset();
      }
    }
    queuePlace();
    setTimeout(place, 200);
  };
  addEventListener('yt-navigate-finish', onSpaNavigate, sig);
  addEventListener('popstate', onSpaNavigate, sig);

  // ---- styling --------------------------------------------------------------

  function styleLines() {
    const sourceOnly = current.sourceEnabled && !current.translatedEnabled;
    for (const p of linesEl.children) {
      const isSource = p.dataset.kind === 'source' && !sourceOnly;
      const base = isSource ? style.sourceSize : style.textSize;
      p.style.fontSize = Math.round(base * lastScale) + 'px';
      p.style.fontWeight = isSource ? Math.min(500, style.fontWeight) : style.fontWeight;
      p.style.lineHeight = style.lineHeight;
      p.style.color = isSource && style.sourceColor ? style.sourceColor : style.textColor;
      const opacity = (isSource ? style.sourceOpacity : style.textOpacity) / 100;
      p.style.opacity = p.classList.contains('placeholder') ? '.6'
        : String(p.classList.contains('older') ? opacity * 0.55 : opacity);
      p.style.textShadow = edgeShadow(style.outline, style.outlineColor);
      p.style.fontFamily = FONTS[style.fontFamily] || FONTS.system;
      p.style.textAlign = style.align;
      p.style.textTransform = style.uppercase ? 'uppercase' : 'none';
    }
  }

  function applyBoxStyle() {
    box.style.background = hexToRgba(style.bgColor, Math.max(0, Math.min(100, style.bgOpacity)) / 100);
    box.style.padding = `2px ${style.bgPadding}px`;
    box.style.borderRadius = style.bgRadius + 'px';
    box.classList.toggle('fade', Boolean(style.fade));
    styleLines();
  }

  // ---- auto emoji -----------------------------------------------------------

  const EMOJI_RULES = [
    ['😂', /\b(haha+|lol|funny|hilarious|laugh\w*|joke|jaja+)\b|笑/, 2],
    ['❤️', /\b(love|adore|darling|sweetheart|kiss|hug|amor)\b|好き|愛/, 2],
    ['😢', /\b(sad|cry\w*|tears|lonely|heartbroken|triste)\b|悲しい|泣/, 2],
    ['😡', /\b(angry|furious|hate|annoyed)\b|怒/, 2],
    ['😲', /\b(wow|no way|unbelievable|shocked|increible)\b|すごい|びっくり/, 2],
    ['😱', /\b(scared|afraid|terrified|ghost|horror)\b|怖い/, 2],
    ['😋', /\b(delicious|tasty|yummy|ramen|sushi|pizza|burger|hungry)\b|美味しい|おいしい/, 2],
    ['🎉', /\b(birthday|party|celebrat\w*|festival)\b|誕生日|おめでとう/, 2],
    ['😴', /\b(sleepy|tired|exhausted|good night)\b|眠い|おやすみ/, 2],
    ['🤒', /\b(sick|fever|headache|hospital)\b|病気/, 2],
    ['😊', /\b(happy|glad|wonderful|yay|enjoy\w*|awesome|perfect|congratulations|feliz)\b|嬉しい|楽しい/, 1],
    ['💰', /\b(money|rich|salary|expensive|dinero)\b|お金/, 1],
    ['✈️', /\b(travel\w*|trip|flight|airport|vacation|viaje)\b|旅行/, 1],
    ['🎵', /\b(music|song|sing\w*|guitar|piano)\b|音楽|歌/, 1],
    ['🎮', /\b(game|gaming|video game)\b|ゲーム/, 1],
    ['🌧️', /\b(rain\w*|snow\w*|storm)\b|雨|雪/, 1],
    ['☕', /\b(coffee|tea|beer|wine)\b|コーヒー|ビール/, 1],
    ['🐱', /\b(cat|kitten)\b|猫/, 1],
    ['🐶', /\b(dog|puppy)\b|犬/, 1]
  ];
  let emojiLock = { base: '', emojis: '' };
  function pickEmojis(text) {
    if (/\p{Extended_Pictographic}/u.test(text)) return '';
    const lower = ' ' + text.toLowerCase() + ' ';
    const scored = [];
    for (const [emoji, re, weight] of EMOJI_RULES) {
      const m = re.exec(lower);
      if (!m) continue;
      if (/\b(not|no|never|don't|doesn't|isn't|can't)\b[^.!?]{0,20}$/.test(lower.slice(0, m.index))) continue;
      scored.push({ emoji, score: weight + (/!/.test(text) && weight === 2 ? 0.5 : 0), at: m.index });
    }
    if (!scored.length) return '';
    scored.sort((a, b) => b.score - a.score || a.at - b.at);
    if (scored[1] && scored[1].score >= 2 && scored[0].score >= 2) {
      return scored[0].emoji + scored[1].emoji;
    }
    return scored[0].emoji;
  }
  function emojisFor(text) {
    if (emojiLock.base && text.startsWith(emojiLock.base) && emojiLock.emojis) return emojiLock.emojis;
    const emojis = pickEmojis(text);
    emojiLock = { base: text, emojis };
    return emojis;
  }

  // ---- rendering with optional user delay -----------------------------------

  const queue = [];
  let lastKey = '';
  let shownKey = '';
  let delayTimer = null;

  function pushSnapshot(snapshot) {
    if (snapshot.key === lastKey) return;
    lastKey = snapshot.key;
    queue.push({ at: Date.now(), ...snapshot });
    if (queue.length > 200) queue.splice(0, queue.length - 200);
    scheduleRender();
    renderDue();
  }

  function scheduleRender() {
    if (delayTimer) { clearTimeout(delayTimer); delayTimer = null; }
    const cutoff = Date.now() - style.delayMs;
    const next = queue.find((item) => item.at > cutoff);
    if (next) {
      delayTimer = setTimeout(() => {
        delayTimer = null;
        renderDue();
        scheduleRender();
      }, next.at + style.delayMs - Date.now());
    }
  }

  function renderDue() {
    if (!current.active) return;
    const cutoff = Date.now() - style.delayMs;
    let due = null;
    for (const item of queue) {
      if (item.at <= cutoff) due = item;
      else break;
    }
    if (!due) return;
    while (queue.length && queue[0] !== due) queue.shift();

    const renderKey = due.key + '|' + style.autoEmoji + '|' + style.sourceOrder;
    if (renderKey === shownKey) return;
    shownKey = renderKey;

    const source = due.sourceLines.map((l) => ({ ...l, kind: 'source' }));
    const translated = due.translatedLines.map((l) => ({ ...l, kind: 'translation' }));
    const ordered = style.sourceOrder === 'source-bottom'
      ? [...translated, ...source] : [...source, ...translated];
    renderLinesToDom(ordered, { animateFade: Boolean(ordered.length) });
  }

  function renderLinesToDom(ordered, { animateFade = true } = {}) {
    const emojiTarget = style.autoEmoji
      ? (ordered.find((l) => l.current !== false && !l.placeholder && l.kind === 'translation')
        || ordered.find((l) => l.current !== false && !l.placeholder)) : null;
    linesEl.replaceChildren(...ordered.map((line) => {
      const p = document.createElement('p');
      p.textContent = line.text;
      if (line === emojiTarget) {
        const emojis = emojisFor(line.text);
        if (emojis) {
          const span = document.createElement('span');
          span.className = 'emoji';
          span.textContent = ' ' + emojis;
          p.appendChild(span);
        }
      }
      p.dataset.kind = line.kind;
      if (line.current === false) p.className = 'older';
      if (line.placeholder) p.className = 'placeholder';
      return p;
    }));
    styleLines();
    updateQuiet(ordered.length === 0);
    place();
    if (animateFade && style.fade && ordered.length &&
        !matchMedia('(prefers-reduced-motion: reduce)').matches) {
      const baseTransform = box.style.transform || 'translate3d(0, 0, 0)';
      box.animate(
        [{ transform: `${baseTransform} translate3d(0, 5px, 0)`, opacity: .85 }, { transform: baseTransform, opacity: 1 }],
        { duration: 140, easing: 'cubic-bezier(.2,.8,.25,1)' }
      );
    }
  }

  let quietWanted = false;
  function updateQuiet(empty) {
    quietWanted = empty;
    box.classList.toggle('quiet',
      empty && !hovering && !dragState && !resizeState);
  }

  function refresh() {
    if (exactActive()) { exactTick(); return; }
    const sourceLines = current.sourceEnabled ? tracks.source.visible() : [];
    const translatedLines = current.translatedEnabled ? tracks.translated.visible() : [];
    const everSpoken = current.translatedEnabled ? tracks.translated.spoken : tracks.source.spoken;
    pushSnapshot({
      sourceLines, translatedLines, everSpoken,
      placeholder: current.placeholder,
      key: JSON.stringify([sourceLines, translatedLines, everSpoken, current.placeholder])
    });
    renderDue();
    if (!current.active && timer !== null) { clearInterval(timer); timer = null; }
  }

  function updateHostVisibility() {
    const showCaptions = current.active && (current.sourceEnabled || current.translatedEnabled);
    const showPill = Boolean(exactPillState.visible);
    host.style.display = (showCaptions || showPill) ? 'block' : 'none';
    box.style.display = showCaptions ? 'inline-block' : 'none';
  }

  // ---- Exact & synced captions: cue store, auto-switch, subtle green pill ----
  const ExactEngine = window.LingoExact || null;
  const exact = {
    store: ExactEngine ? new ExactEngine.CueStore() : null,
    auto: ExactEngine ? new ExactEngine.AutoSwitch() : null,
    phase: 'idle', frontier: 0, coverageStart: 0, coveredRanges: [], duration: 0,
    etaSeconds: NaN, complete: false, source: '', timer: null, shownKey: '', lastT: null,
    lastPillSig: '', lastMovedAt: 0, lastMovedT: -1, lastCueChangedAt: 0,
    autoSyncShiftSec: 0, autoSyncDriftSec: 0, autoSyncActive: false,
    timingLocked: false, provenance: '', adPlaying: false,
    rVfcId: null, rVfcVideo: null,
    manualMode: false, manualKey: '', manualTitle: '', manualUrl: '', manualRole: 'translated',
    manualTargetVideoIndex: null
  };
  function detectAdPlayback(video) {
    if (!video) return false;
    try {
      const player = video.closest?.('.html5-video-player, [data-ad-playing], .video-js');
      if (player && (player.classList.contains('ad-showing') || player.classList.contains('ad-interrupting') || player.getAttribute('data-ad-playing') === 'true')) {
        return true;
      }
    } catch {}
    return false;
  }
  function videoFrameClockActive(video) {
    return Boolean(
      video
      && exact.rVfcVideo === video
      && exact.rVfcId !== null
      && !video.paused
      && !video.ended
    );
  }
  function scheduleExactFrame() {
    if (!ExactEngine || !current.active || exact.phase === 'off') return;
    const video = getActiveVideoFast();
    if (video && typeof video.requestVideoFrameCallback === 'function' && !video.paused && !video.ended) {
      if (exact.rVfcVideo === video && exact.rVfcId !== null) return;
      if (exact.rVfcVideo && exact.rVfcId !== null && typeof exact.rVfcVideo.cancelVideoFrameCallback === 'function') {
        try { exact.rVfcVideo.cancelVideoFrameCallback(exact.rVfcId); } catch {}
      }
      exact.rVfcVideo = video;
      exact.rVfcId = video.requestVideoFrameCallback((_now, metadata) => {
        exact.rVfcId = null;
        if (!current.active || exact.phase === 'off') return;
        const frameTime = Number.isFinite(metadata?.mediaTime) ? metadata.mediaTime : undefined;
        exactTick(frameTime);
        scheduleExactFrame();
      });
    }
    // Heartbeat only. While requestVideoFrameCallback is armed, a second
    // timer would render the same cue again and fight the presentation clock.
    if (exact.timer === null) {
      exact.timer = setInterval(() => {
        const live = getActiveVideoFast();
        if (videoFrameClockActive(live)) return;
        exactTick();
        scheduleExactFrame();
      }, 250);
    }
  }
  const remotePlayhead = {
    time: 0, duration: 0, paused: true, rate: 1, wallAt: 0, received: false, frameUrl: ''
  };
  function currentExactPlayhead(video) {
    const remoteFresh = remotePlayhead.received
      && (!remotePlayhead.paused && (performance.now() - remotePlayhead.wallAt) < 12000);
    if (video && !(video.paused && remoteFresh)) {
      return {
        time: Number(video.currentTime) || 0,
        duration: Number.isFinite(video.duration) ? video.duration : 0,
        paused: Boolean(video.paused),
        ok: true
      };
    }
    if (!remotePlayhead.received) return { time: 0, duration: 0, paused: true, ok: false };
    let t = remotePlayhead.time;
    if (!remotePlayhead.paused) {
      t += ((performance.now() - remotePlayhead.wallAt) / 1000) * (remotePlayhead.rate || 1);
    }
    if (remotePlayhead.duration > 0) t = Math.min(t, remotePlayhead.duration);
    return { time: Math.max(0, t), duration: remotePlayhead.duration || 0, paused: remotePlayhead.paused, ok: true };
  }
  const exactActive = () => Boolean(exact.auto && exact.auto.mode === 'exact'
    && current.active && exact.phase !== 'off' && exact.store?.length);

  let exactPillState = { visible: false, text: '', tone: 'live' };
  function placeExactPill(pic) {
    if (!exactPillState.visible) { setStyle(exactPill, 'display', 'none'); return; }
    setStyle(exactPill, 'display', 'inline-flex');
    const rect = exactPill.getBoundingClientRect();
    const pillW = Math.max(84, Math.ceil(rect.width) || exactPill.offsetWidth || cachedPillWidth || 120);
    const pillH = Math.max(24, Math.ceil(rect.height) || exactPill.offsetHeight || 24);
    let x;
    let y;
    const visLeft = pic ? Math.max(0, pic.left) : 0;
    const visTop = pic ? Math.max(0, pic.top) : 0;
    const visRight = pic ? Math.min(innerWidth, pic.right) : 0;
    const visBottom = pic ? Math.min(innerHeight, pic.bottom) : 0;
    const visW = visRight - visLeft;
    const visH = visBottom - visTop;
    if (pic && visW >= 160 && visH >= 90) {
      const preferredX = visW >= pillW + 40 ? visRight - pillW - 12 : visLeft + 12;
      x = Math.max(8, Math.min(innerWidth - pillW - 8, preferredX));
      y = Math.max(8, Math.min(innerHeight - pillH - 8, visTop + 12));
    } else {
      x = Math.max(8, Math.min(innerWidth - pillW - 8, innerWidth - pillW - 16));
      y = Math.max(8, Math.min(innerHeight - pillH - 8, 14));
    }
    setStyle(exactPill, 'transform', `translate3d(${Math.round(x)}px, ${Math.round(y)}px, 0)`);
  }
  function renderExactPill(pill) {
    exactPillState = {
      visible: Boolean(pill?.visible && pill?.text),
      text: String(pill?.text || ''),
      tone: ['exact', 'preparing', 'live', 'error'].includes(pill?.tone) ? pill.tone : 'live'
    };
    exactPillLabel.textContent = exactPillState.text;
    exactPill.dataset.tone = exactPillState.tone;
    const canExport = Boolean(exact.store?.length);
    const pillTitle = canExport ? `${exactPillState.text} — click to export SRT` : exactPillState.text;
    exactPill.title = pillTitle;
    exactPill.setAttribute('aria-label', pillTitle);
    updateHostVisibility();
    const { pic } = targetPlayerBox({ fast: true });
    placeExactPill(pic);
  }
  exactPill.addEventListener('click', () => {
    try { chrome.runtime.sendMessage({ type: 'lingo-exact-pill-click' }); } catch (e) { /* orphaned */ }
  }, sig);

  function buildExactPill(displayPhase, lead) {
    if (exact.manualMode) {
      const count = exact.store?.length || 0;
      const delaySec = Math.round(((Number(style.delayMs) || 0) / 1000) * 100) / 100;
      const leadTag = delaySec ? ` · ${delaySec > 0 ? `+${delaySec}` : delaySec}s` : '';
      return {
        visible: Boolean(count),
        tone: 'exact',
        text: `Library · ${count} cues${leadTag}`
      };
    }
    const autoOn = Boolean(style.autoSync || exact.autoSyncActive);
    const effectivePhase = (displayPhase === 'idle' && autoOn && current.active) ? 'synced-live' : displayPhase;
    return ExactEngine.pillState({
      phase: effectivePhase,
      lead,
      etaSeconds: exact.etaSeconds,
      complete: exact.complete,
      autoSyncActive: autoOn,
      timingLocked: Boolean(exact.timingLocked),
      delayMode: style.delayMode || 'auto',
      delayMs: style.delayMs
    });
  }

  function renderExactCue(t) {
    if (exact.adPlaying) {
      if (exact.shownKey !== '__ad__') {
        exact.shownKey = '__ad__';
        renderLinesToDom([], { animateFade: false });
      }
      return;
    }
    const probeLockedCue = exact.store.cueAt(t, { shift: 0 });
    const locked = Boolean(exact.timingLocked || probeLockedCue?.timingLocked);
    let shift = 0;
    if (!locked) {
      const mode = style.delayMode || (Number(style.delayMs) !== 0 ? 'manual' : 'auto');
      if (mode === 'manual') {
        shift = Math.max(-3, Math.min(3, -((Number(style.delayMs) || 0) / 1000)));
      } else if (style.autoSync || exact.autoSyncActive) {
        shift = Math.max(-3, Math.min(3, Number(exact.autoSyncDriftSec) || 0));
      }
    }
    const cue = exact.store.cueAt(t, { shift });
    const key = cue
      ? `${cue.id}|${cue.start}|${cue.end}|${cue.source || ''}|${cue.translated || ''}|${current.sourceEnabled}|${current.translatedEnabled}|${style.sourceOrder}|${style.autoEmoji}`
      : '';
    if (key === exact.shownKey) return;
    exact.shownKey = key;
    exact.lastCueChangedAt = performance.now();
    const sourceLine = current.sourceEnabled && cue?.source
      ? { text: cue.source, kind: 'source', current: true } : null;
    const translatedText = cue?.translated || (!current.sourceEnabled ? cue?.source : '');
    const translatedLine = current.translatedEnabled && translatedText
      ? { text: translatedText, kind: 'translation', current: true } : null;
    const ordered = style.sourceOrder === 'source-bottom'
      ? [translatedLine, sourceLine] : [sourceLine, translatedLine];
    const lines = ordered.filter(Boolean);
    renderLinesToDom(lines, { animateFade: Boolean(lines.length) });
  }

  function exactTick(frameMediaTime) {
    if (!ExactEngine || !current.active || exact.phase === 'off') return;
    const autoOn = Boolean(style.autoSync || exact.autoSyncActive);
    if (exact.phase === 'idle' && !autoOn && !exactPillState.visible) return;
    const video = getActiveVideoFast();
    exact.adPlaying = detectAdPlayback(video);
    const head = currentExactPlayhead(video);
    if (!head.ok) {
      const pill = buildExactPill(exact.phase, 0);
      const pillSig = `${pill.visible}|${pill.tone}|${pill.text}`;
      if (pillSig !== exact.lastPillSig) {
        exact.lastPillSig = pillSig;
        renderExactPill(pill);
      }
      return;
    }
    const t = Number.isFinite(frameMediaTime) ? frameMediaTime : head.time;
    const now = performance.now();
    if (Math.abs(t - exact.lastMovedT) > 0.08) {
      exact.lastMovedT = t;
      exact.lastMovedAt = now;
    }
    const seek = exact.lastT !== null && Math.abs(t - exact.lastT) > 2.5;
    if (seek) {
      tracks.source.clear();
      tracks.translated.clear();
      queue.length = 0;
    }
    exact.lastT = t;

    const matchRange = exact.coveredRanges.find(([s, e]) => t >= s - 1 && t <= e + 0.5)
      || (exact.frontier > 0 && t >= exact.coverageStart - 1 && t <= exact.frontier + 0.5
        ? [exact.coverageStart, exact.frontier] : null);
    const lead = matchRange ? Math.max(0, matchRange[1] - t) : 0;
    const coverageEnd = matchRange ? matchRange[1] : exact.frontier;

    const stalledWhilePlaying = Boolean(
      video && video.readyState >= 3 && t > 0.5 && !head.paused
      && exact.lastMovedAt > 0 && (now - exact.lastMovedAt) > 4500
    );
    const rawCovered = Boolean(exact.store?.length) && (Boolean(matchRange) || Boolean(exact.store.cueAt(t)));
    const noUpcomingCueInIncompleteGap = !rawCovered && !exact.complete && exact.phase === 'preparing'
      && exact.store?.length && !exact.store.cueAt(t, {shift: 0})
      && !exact.store.nextCueAfter(t) && exact.lastCueChangedAt > 0 && (now - exact.lastCueChangedAt) > 4500;
    const covered = !stalledWhilePlaying && !noUpcomingCueInIncompleteGap && rawCovered;

    if (exact.store?.length) {
      if (seek && covered && (exact.phase === 'failed' || exact.phase === 'idle' || exact.phase === 'live-only' || lead < 60)) {
        // Instant rewind into any saved/covered range even <60s or after download failure
        exact.auto.mode = 'exact';
      } else {
        const result = exact.auto.update({
          playhead: t,
          lead,
          covered,
          coverageEnd,
          duration: exact.duration || head.duration,
          prepAlive: (exact.phase === 'failed' || exact.phase === 'live-only' || exact.phase === 'idle')
            ? Boolean(covered) : !stalledWhilePlaying,
          atCueBoundary: true,
          seek
        });
        if (result.changed && result.mode === 'live') {
          exact.shownKey = '';
          refresh();
        }
      }
    }

    const displayPhase = exactActive()
      ? (exact.source === 'cache' ? 'cached' : 'exact')
      : exact.phase;
    const pill = buildExactPill(displayPhase, lead);
    const pillSig = `${pill.visible}|${pill.tone}|${pill.text}`;
    if (pillSig !== exact.lastPillSig) {
      exact.lastPillSig = pillSig;
      renderExactPill(pill);
    }
    if (exactActive()) renderExactCue(t);
  }

  function handleExactMessage(message, isCues) {
    if (!ExactEngine) return;
    if (message.phase === 'off') {
      exactReset();
      renderExactPill({visible: false, text: '', tone: 'live'});
      refresh();
      return;
    }
    if (isCues && Array.isArray(message.cues) && message.cues.length) {
      if (Array.isArray(message.replaceRange) && message.replaceRange.length >= 2 && typeof exact.store.replaceRange === 'function') {
        exact.store.replaceRange(Number(message.replaceRange[0]), Number(message.replaceRange[1]), message.cues, {onlyQuality: 'live'});
      } else {
        exact.store.add(message.cues);
      }
    }
    if (message.phase) exact.phase = message.phase;
    if (Number(message.frontier) > 0) {
      exact.frontier = Math.max(exact.frontier, Number(message.frontier));
    }
    if (Number.isFinite(Number(message.coverageStart))) {
      exact.coverageStart = Number(message.coverageStart);
    }
    if (Array.isArray(message.coveredRanges)) {
      exact.coveredRanges = message.coveredRanges
        .filter((r) => Array.isArray(r) && r.length >= 2 && Number.isFinite(Number(r[0])) && Number.isFinite(Number(r[1])))
        .map(([s, e]) => [Number(s), Number(e)]);
    }
    if (Number(message.duration) > 0) exact.duration = Number(message.duration);
    if (Number.isFinite(Number(message.etaSeconds))) exact.etaSeconds = Number(message.etaSeconds);
    if (message.complete) exact.complete = true;
    if (message.source) exact.source = message.source;
    if (message.provenance) exact.provenance = message.provenance;
    if (message.timingLocked !== undefined) exact.timingLocked = Boolean(message.timingLocked);
    if (message.autoSyncActive !== undefined) exact.autoSyncActive = Boolean(message.autoSyncActive);
    if (exact.phase === 'failed' && !exact.coveredRanges.length) {
      exact.auto.reset();
      exact.shownKey = '';
    }
    scheduleExactFrame();
    exactTick();
  }

  function exactReset() {
    if (exact.rVfcVideo && exact.rVfcId !== null && typeof exact.rVfcVideo.cancelVideoFrameCallback === 'function') {
      try { exact.rVfcVideo.cancelVideoFrameCallback(exact.rVfcId); } catch {}
    }
    exact.rVfcId = null;
    exact.rVfcVideo = null;
    if (exact.timer !== null) { clearInterval(exact.timer); exact.timer = null; }
    const toast = shadow.querySelector('.lingo-toast');
    if (toast) {
      clearTimeout(toast._hideTimer);
      clearTimeout(toast._visTimer);
    }
    if (ExactEngine) {
      exact.store = new ExactEngine.CueStore();
      exact.auto.reset();
    }
    exact.phase = 'idle';
    exact.frontier = 0;
    exact.coverageStart = 0;
    exact.coveredRanges = [];
    exact.duration = 0;
    exact.etaSeconds = NaN;
    exact.complete = false;
    exact.source = '';
    exact.shownKey = '';
    exact.lastT = null;
    exact.lastPillSig = '';
    exact.autoSyncShiftSec = 0;
    exact.autoSyncDriftSec = 0;
    exact.autoSyncActive = false;
    remotePlayhead.received = false;
    remotePlayhead.time = 0;
    remotePlayhead.duration = 0;
    remotePlayhead.paused = true;
    remotePlayhead.frameUrl = '';
    renderExactPill(null);
  }

  function downloadExactSrt(message) {
    if (!message.srt) return;
    const url = URL.createObjectURL(
      new Blob(['\ufeff', message.srt], { type: 'application/x-subrip' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = String(message.filename || 'captionflow-captions.srt');
    document.documentElement.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    showToast('Precision SRT saved');
  }

  function showToast(text) {
    let toast = shadow.querySelector('.lingo-toast');
    if (!toast) {
      toast = document.createElement('div');
      toast.className = 'lingo-toast';
      toast.setAttribute('role', 'status');
      shadow.appendChild(toast);
    }
    toast.textContent = text;
    clearTimeout(toast._hideTimer);
    clearTimeout(toast._visTimer);
    host.style.display = 'block';
    toast.classList.add('is-visible');
    toast._hideTimer = setTimeout(() => {
      toast.classList.remove('is-visible');
      toast._visTimer = setTimeout(updateHostVisibility, 200);
    }, 4500);
  }

  function applyCaptionSettings(settings = {}) {
    const captionStyle = settings.captionStyle || {};
    const signature = JSON.stringify(captionStyle);
    if (signature !== styleSignature) {
      styleSignature = signature;
      const live = (dragState || resizeState)
        ? { position: style.position, posFracX: style.posFracX, posFracY: style.posFracY,
            posLeft: style.posLeft, posTop: style.posTop,
            width: style.width, textSize: style.textSize, sourceSize: style.sourceSize }
        : null;
      style = { ...DEFAULTS, ...captionStyle, ...(live || {}) };
      exact.shownKey = '';
      exact.lastPillSig = '';
      applyBoxStyle();
      return true;
    }
    return false;
  }

  function render(message) {
    const settings = message.settings || {};
    const output = message.output || settings.onPageOutput || settings;
    if (applyCaptionSettings(settings)) {
      scheduleRender();
      renderDue();
      if (ExactEngine && current.active && exact.phase !== 'off') exactTick();
    }
    current = {
      active: Boolean(message.active),
      sourceEnabled: Boolean(output.sourceSubtitlesEnabled),
      translatedEnabled: Boolean(output.translatedSubtitlesEnabled),
      placeholder: 'Waiting for translation…'
    };
    updateHostVisibility();
    if (message.exactPill) renderExactPill(message.exactPill);
    else if (!current.active) renderExactPill(null);

    const options = {
      mode: settings.subtitleMode,
      lines: settings.subtitleLines,
      holdMs: (Number(settings.subtitleHoldSeconds) || 6) * 1000
    };
    for (const track of Object.values(tracks)) track.configure(options);
    if (exact.manualMode) {
      exact.shownKey = '';
      exact.autoSyncShiftSec = 0;
      exact.autoSyncDriftSec = 0;
      exact.autoSyncActive = false;
      exact.lastPillSig = '';
      current.active = true;
      updateHostVisibility();
      exactTick();
      place();
      return;
    }
    if (!current.active) {
      for (const track of Object.values(tracks)) track.clear();
      queue.length = 0;
      exactReset();
      lastKey = '';
      shownKey = '';
      linesEl.replaceChildren();
      hovering = false;
      if (delayTimer) { clearTimeout(delayTimer); delayTimer = null; }
      if (pollTimer !== null) { clearInterval(pollTimer); pollTimer = null; }
    } else {
      tracks.source.push(message.sourceText, message.sourceSeq ?? null);
      tracks.translated.push(message.translatedText, message.translatedSeq ?? null);
      if (timer === null) timer = setInterval(refresh, 250);
      if (pollTimer === null) pollTimer = setInterval(poll, 700);
      if (ExactEngine && style.autoSync) {
        scheduleExactFrame();
      }
    }
    refresh();
    place();
  }

  // Keep the caption glued to the video (or video iframe) as it moves/resizes/scrolls.
  let lastTargetRect = null;
  function poll() {
    const curPath = `${location.pathname}${location.search}`;
    if (curPath !== lastPagePath) onSpaNavigate();
    const { video, iframe } = targetPlayerBox({ fast: true });
    const targetEl = video || iframe;
    if (window.ResizeObserver) {
      if (targetEl && !videoRO) {
        videoRO = new ResizeObserver(queuePlace);
        videoRO.observe(targetEl);
        videoRO._v = targetEl;
      } else if (targetEl && videoRO._v !== targetEl) {
        videoRO.disconnect();
        videoRO.observe(targetEl);
        videoRO._v = targetEl;
      } else if (!targetEl && videoRO) {
        videoRO.disconnect();
        videoRO = null;
      }
    }
    if (video && video._lingoWatched !== true) {
      video._lingoWatched = true;
      const onPlayState = () => { queuePlace(); scheduleExactFrame(); if (exactActive() || exact.manualMode) exactTick(); };
      const onSeekEvent = () => {
        if (exact.manualMode || exactActive()) {
          exact.shownKey = '';
          exact.lastT = null;
          exactTick();
        }
      };
      video.addEventListener('loadedmetadata', onPlayState, sig);
      video.addEventListener('durationchange', onPlayState, sig);
      video.addEventListener('resize', queuePlace, sig);
      video.addEventListener('play', onPlayState, sig);
      video.addEventListener('playing', onPlayState, sig);
      video.addEventListener('pause', onPlayState, sig);
      video.addEventListener('waiting', onPlayState, sig);
      video.addEventListener('ratechange', onPlayState, sig);
      video.addEventListener('timeupdate', () => { if (exactActive() || exact.manualMode) exactTick(); }, sig);
      video.addEventListener('ended', onPlayState, sig);
      video.addEventListener('seeked', onSeekEvent, sig);
      video.addEventListener('seeking', onSeekEvent, sig);
    }
    if (host.style.display !== 'none') {
      const r = targetEl?.getBoundingClientRect?.() || null;
      const sigRect = r ? `${Math.round(r.left)}|${Math.round(r.top)}|${Math.round(r.width)}|${Math.round(r.height)}` : 'none';
      if (sigRect !== lastTargetRect) {
        lastTargetRect = sigRect;
        place();
      }
    }
  }

  // ---- drag & keyboard position ---------------------------------------------

  function sendStylePatch(patch) {
    try { chrome.runtime.sendMessage({ type: 'caption-style', patch }); } catch (e) { /* orphaned */ }
  }

  box.addEventListener('pointerdown', (event) => {
    if (event.target === resizeGrip || resizeState) return;
    if (!event.isPrimary || event.button !== 0) return;
    const boxRect = box.getBoundingClientRect();
    dragState = {
      id: event.pointerId,
      startX: event.clientX, startY: event.clientY,
      anchorX: boxRect.left + boxRect.width / 2,
      anchorY: boxRect.bottom,
      dx: event.clientX - boxRect.left, dy: event.clientY - boxRect.top,
      moved: false
    };
    try { box.setPointerCapture(event.pointerId); } catch (e) { /* window fallback */ }
    event.preventDefault();
  }, sig);
  addEventListener('pointermove', (event) => {
    if (!dragState || event.pointerId !== dragState.id) return;
    if (!event.buttons) { endDrag(event); return; }
    const moveX = event.clientX - dragState.startX;
    const moveY = event.clientY - dragState.startY;
    if (!dragState.moved && Math.hypot(moveX, moveY) < 5) return;
    dragState.moved = true;
    const { pic } = targetPlayerBox({ fast: true });
    if (pic && pic.width > 0 && pic.height > 0) {
      style.position = 'video-relative';
      style.posFracX = Math.round(Math.max(0, Math.min(1,
        (dragState.anchorX + moveX - pic.left) / pic.width)) * 10000) / 10000;
      style.posFracY = Math.round(Math.max(0, Math.min(1,
        (dragState.anchorY + moveY - pic.top) / pic.height)) * 10000) / 10000;
    } else {
      style.position = 'custom';
      style.posLeft = Math.round(Math.max(0, Math.min(innerWidth - 120, event.clientX - dragState.dx)));
      style.posTop = Math.round(Math.max(0, Math.min(innerHeight - 40, event.clientY - dragState.dy)));
    }
    updateQuiet(quietWanted);
    place();
  }, sig);
  function endDrag(event) {
    if (!dragState || event.pointerId !== dragState.id) return;
    const moved = dragState.moved;
    dragState = null;
    updateQuiet(quietWanted);
    if (!moved) return;
    sendStylePatch(style.position === 'video-relative'
      ? { position: 'video-relative', posFracX: style.posFracX, posFracY: style.posFracY,
          posLeft: null, posTop: null }
      : { position: 'custom', posLeft: style.posLeft, posTop: style.posTop });
  }
  addEventListener('pointerup', endDrag, sig);
  addEventListener('pointercancel', endDrag, sig);
  box.addEventListener('lostpointercapture', (event) => {
    if (!event.buttons) endDrag(event);
  }, sig);
  box.addEventListener('dblclick', () => {
    style.position = 'auto-video';
    style.posLeft = null;
    style.posTop = null;
    style.posFracX = null;
    style.posFracY = null;
    sendStylePatch({ position: 'auto-video', posLeft: null, posTop: null,
                     posFracX: null, posFracY: null });
    place();
  }, sig);
  box.addEventListener('keydown', (event) => {
    if (event.key === 'Home') {
      event.preventDefault();
      style.position = 'auto-video';
      style.posLeft = null;
      style.posTop = null;
      style.posFracX = null;
      style.posFracY = null;
      sendStylePatch({ position: 'auto-video', posLeft: null, posTop: null, posFracX: null, posFracY: null });
      place();
      return;
    }
    const step = event.shiftKey ? 0.05 : 0.01;
    const moves = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] };
    const m = moves[event.key];
    if (!m) return;
    event.preventDefault();
    const { pic } = targetPlayerBox({ fast: true });
    if (pic && pic.width > 0 && pic.height > 0) {
      const fx = validFrac(style.posFracX) ?? 0.5;
      const fy = validFrac(style.posFracY) ?? 0.90;
      style.position = 'video-relative';
      style.posFracX = Math.round(Math.max(0.05, Math.min(0.95, fx + m[0])) * 10000) / 10000;
      style.posFracY = Math.round(Math.max(0.08, Math.min(0.96, fy + m[1])) * 10000) / 10000;
      sendStylePatch({ position: 'video-relative', posFracX: style.posFracX, posFracY: style.posFracY, posLeft: null, posTop: null });
    } else {
      const px = event.shiftKey ? 32 : 8;
      style.position = 'custom';
      style.posLeft = Math.round(Math.max(0, Math.min(innerWidth - 120, (style.posLeft ?? innerWidth / 2) + Math.sign(m[0]) * px)));
      style.posTop = Math.round(Math.max(0, Math.min(innerHeight - 40, (style.posTop ?? innerHeight - 80) + Math.sign(m[1]) * px)));
      sendStylePatch({ position: 'custom', posLeft: style.posLeft, posTop: style.posTop });
    }
    place();
  }, sig);
  box.addEventListener('mouseenter', () => { hovering = true; updateQuiet(quietWanted); }, sig);
  box.addEventListener('mouseleave', () => { hovering = false; updateQuiet(quietWanted); }, sig);

  // ---- corner resize ------------------------------------------------------------

  resizeGrip.addEventListener('pointerdown', (event) => {
    if (dragState || !event.isPrimary || event.button !== 0) return;
    resizeState = {
      id: event.pointerId,
      x: event.clientX, y: event.clientY,
      width: style.width, textSize: style.textSize, sourceSize: style.sourceSize
    };
    try { resizeGrip.setPointerCapture(event.pointerId); } catch (e) { /* window fallback */ }
    event.preventDefault();
    event.stopPropagation();
  }, sig);
  addEventListener('pointermove', (event) => {
    if (!resizeState || event.pointerId !== resizeState.id) return;
    if (!event.buttons) { endResize(event); return; }
    const scale = Math.max(0.6, Math.min(2.2,
      1 + ((event.clientX - resizeState.x) + (event.clientY - resizeState.y)) / 2 / 220));
    style.width = Math.round(Math.max(300, Math.min(1600, resizeState.width * scale)));
    style.textSize = Math.round(Math.max(12, Math.min(40, resizeState.textSize * scale)));
    style.sourceSize = Math.round(Math.max(10, Math.min(32, resizeState.sourceSize * scale)));
    applyBoxStyle();
    place();
  }, sig);
  function endResize(event) {
    if (!resizeState || event.pointerId !== resizeState.id) return;
    resizeState = null;
    updateQuiet(quietWanted);
    sendStylePatch({ width: style.width, textSize: style.textSize, sourceSize: style.sourceSize });
  }
  addEventListener('pointerup', endResize, sig);
  addEventListener('pointercancel', endResize, sig);
  resizeGrip.addEventListener('lostpointercapture', (event) => {
    if (!event.buttons) endResize(event);
  }, sig);

  // Alt+C toggles caption visibility (not while typing).
  addEventListener('keydown', (event) => {
    if (!event.altKey || event.code !== 'KeyC' || event.repeat) return;
    const t = event.target;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
    event.preventDefault();
    try { chrome.runtime.sendMessage({ type: 'caption-toggle' }); } catch (e) { /* orphaned */ }
  }, sig);

  function clearManualPlayback() {
    exact.manualMode = false;
    exact.manualKey = '';
    exact.manualTitle = '';
    exact.manualUrl = '';
    exact.manualRole = 'translated';
    exact.manualTargetVideoIndex = null;
    current = {active: false, sourceEnabled: false, translatedEnabled: false, placeholder: ''};
    exactReset();
    linesEl.replaceChildren();
    updateHostVisibility();
  }

  function loadManualLibraryTrack(message) {
    if (!ExactEngine || !message?.track?.cues?.length) return;
    const t = message.track;
    exactReset();
    exact.manualMode = true;
    exact.manualKey = String(t.key || '');
    exact.manualTitle = String(t.title || 'Saved captions');
    exact.manualUrl = String(t.url || location.href);
    exact.manualRole = String(t.role || 'translated');
    exact.manualTargetVideoIndex = Number.isInteger(message.targetVideoIndex) ? message.targetVideoIndex : null;
    applyCaptionSettings(message.settings || {});
    const out = message.output || message.settings?.onPageOutput || {};
    const wantSrc = Boolean(out.sourceSubtitlesEnabled);
    const wantTr = Boolean(out.translatedSubtitlesEnabled);
    current = {
      active: true,
      sourceEnabled: exact.manualRole === 'original' ? (wantSrc || !wantTr) : wantSrc,
      translatedEnabled: exact.manualRole === 'original' ? (wantTr && !wantSrc) : (wantTr || !wantSrc),
      placeholder: ''
    };
    exact.store = new ExactEngine.CueStore(t.cues);
    const lastEnd = t.cues[t.cues.length - 1].end || 1;
    exact.duration = Math.max(1, lastEnd);
    exact.frontier = lastEnd;
    exact.coverageStart = 0;
    exact.coveredRanges = [[0, Math.max(lastEnd, 1)]];
    exact.complete = true;
    exact.source = 'library';
    exact.phase = 'exact';
    exact.auto.mode = 'exact';
    exact.autoSyncActive = false;
    if (pollTimer === null) pollTimer = setInterval(poll, 700);
    scheduleExactFrame();
    updateHostVisibility();
    poll();
    exactTick();
    place();
    showToast(`Playing "${exact.manualTitle.slice(0, 32)}"`);
  }

  function exportManualLibrarySrt() {
    if (!exact.manualMode || !exact.store?.cues?.length || !ExactEngine) return;
    downloadExactSrt({
      srt: ExactEngine.exportSRT(exact.store),
      filename: ExactEngine.srtFilename(exact.manualTitle || 'library-captions', 'srt')
    });
  }

  applyBoxStyle();
  const onMessage = (message) => {
    if (message?.type === 'lingo-overlay') {
      if (exact.manualMode && !message.active) return;
      if (message.active && exact.manualMode) clearManualPlayback();
      render(message);
    } else if (message?.type === 'lingo-library-load') loadManualLibraryTrack(message);
    else if (message?.type === 'lingo-library-clear') clearManualPlayback();
    else if (message?.type === 'lingo-library-export-srt') exportManualLibrarySrt();
    else if (message?.type === 'lingo-library-settings') {
      if (exact.manualMode) {
        applyCaptionSettings(message.settings || {});
        const out = message.output || message.settings?.onPageOutput || {};
        const wantSrc = Boolean(out.sourceSubtitlesEnabled);
        const wantTr = Boolean(out.translatedSubtitlesEnabled);
        current.sourceEnabled = exact.manualRole === 'original' ? (wantSrc || !wantTr) : wantSrc;
        current.translatedEnabled = exact.manualRole === 'original' ? (wantTr && !wantSrc) : (wantTr || !wantSrc);
        exact.shownKey = '';
        exactTick();
        place();
      }
    }
    else if (message?.type === 'lingo-toast') showToast(String(message.text || ''));
    else if (message?.type === 'lingo-exact-cues') handleExactMessage(message, true);
    else if (message?.type === 'lingo-exact-pill') {
      if (message.phase) handleExactMessage(message, false);
      else renderExactPill(message);
    } else if (message?.type === 'lingo-exact-playhead') {
      remotePlayhead.time = Math.max(0, Number(message.currentTime) || 0);
      if (Number(message.duration) > 0) remotePlayhead.duration = Number(message.duration);
      remotePlayhead.paused = Boolean(message.paused);
      remotePlayhead.rate = Number(message.rate) || 1;
      if (message.frameUrl) remotePlayhead.frameUrl = String(message.frameUrl);
      remotePlayhead.wallAt = performance.now();
      remotePlayhead.received = true;
      queuePlace();
      exactTick();
    } else if (message?.type === 'lingo-exact-autosync') {
      const rawDrift = Number(message.driftSec ?? message.offsetSec ?? 0);
      exact.autoSyncDriftSec = Math.max(-4.25, Math.min(4.25, Number.isFinite(rawDrift) ? rawDrift : 0));
      exact.autoSyncShiftSec = Math.max(-5, Math.min(5, Number(message.offsetSec) || 0));
      exact.autoSyncActive = true;
      exactTick();
    } else if (message?.type === 'lingo-exact-srt') downloadExactSrt(message);
  };
  chrome.runtime.onMessage.addListener(onMessage);
  const api = { render, teardown };
  function teardown() {
    listenerAC.abort();
    if (timer !== null) { clearInterval(timer); timer = null; }
    if (pollTimer !== null) { clearInterval(pollTimer); pollTimer = null; }
    if (delayTimer) { clearTimeout(delayTimer); delayTimer = null; }
    if (exact.timer !== null) { clearInterval(exact.timer); exact.timer = null; }
    const toast = shadow.querySelector('.lingo-toast');
    if (toast) {
      clearTimeout(toast._hideTimer);
      clearTimeout(toast._visTimer);
    }
    cachedVideo = null;
    cachedIframe = null;
    if (videoRO) { videoRO.disconnect(); videoRO = null; }
    if (boxRO) { boxRO.disconnect(); boxRO = null; }
    if (pillRO) { pillRO.disconnect(); pillRO = null; }
    if (mediaMO) { mediaMO.disconnect(); mediaMO = null; }
    try { chrome.runtime.onMessage.removeListener(onMessage); } catch (e) { /* orphaned */ }
    host.remove();
    if (window.__lingoSubtitleOverlay === api) delete window.__lingoSubtitleOverlay;
  }
  window.__lingoSubtitleOverlay = api;
})();
