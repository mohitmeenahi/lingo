(() => {
  // Re-injection (e.g. after an extension reload) replaces the previous
  // instance instead of leaving an orphaned listener that never fires.
  const previous = window.__avorythmPlusSubtitleOverlay;
  if (previous) {
    if (typeof previous.teardown !== 'function') return;
    try { previous.teardown(); } catch (e) { /* already gone */ }
  }
  const CaptionTrackCtor = window.AvorythmPlusCaptionTrack;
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
    delayMs: -750,
    bottom: 40,
    width: 1000,
    autoScale: true,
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
  host.id = 'avorythm-plus-subtitle-host';
  document.getElementById(host.id)?.remove(); // stale host from a crashed instance
  host.style.cssText = 'position:fixed;z-index:2147483647;inset:auto;pointer-events:none;display:none;';
  const shadow = host.attachShadow({ mode: 'open' });
  shadow.innerHTML = `
    <style>
      @font-face { font-family:Vazirmatn; src:url('${arabicFont}') format('woff2'); font-weight:100 900; unicode-range:U+0600-06FF,U+0750-077F,U+08A0-08FF,U+FB50-FDFF,U+FE70-FEFF; }
      @font-face { font-family:Vazirmatn; src:url('${latinFont}') format('woff2'); font-weight:100 900; unicode-range:U+0000-05FF; }
      :host { all: initial; }
      .box { position:relative; display:inline-block; max-width:100%; cursor:grab;
             min-width:180px; min-height:44px; box-sizing:border-box;
             user-select:none; -webkit-user-select:none; touch-action:none; pointer-events:auto; }
      .box::before { content:''; position:absolute; inset:-14px -18px; }
      .box:hover { outline:1.5px dashed rgba(255,255,255,.55); outline-offset:6px; border-radius:8px; }
      .box:active { cursor:grabbing; }
      .box.quiet { opacity:0; pointer-events:none; }
      .box.fade { transition:opacity .18s ease; }
      .lines, .lines p { pointer-events:none; }
      .lines p { margin:0; text-wrap:balance; white-space:pre-line; unicode-bidi:plaintext; }
      .lines p.placeholder { opacity:.6; }
      .emoji { text-shadow:none !important; font-family:"Apple Color Emoji","Segoe UI Emoji","Noto Color Emoji",sans-serif; }
      .resize { position:absolute; right:-8px; bottom:-8px; width:32px; height:32px; cursor:nwse-resize;
                touch-action:none; opacity:.35; transition:opacity .15s ease; }
      .resize::after { content:''; position:absolute; right:2px; bottom:2px; width:10px; height:10px;
                border-right:3px solid rgba(255,255,255,.6); border-bottom:3px solid rgba(255,255,255,.6);
                border-bottom-right-radius:5px; }
      .box:hover .resize { opacity:1; }
      .exact-pill { position:fixed; display:none; pointer-events:auto; cursor:pointer;
        background:rgba(10,14,28,.82); color:#fff; padding:5px 11px; border-radius:999px;
        font:600 12px system-ui,sans-serif; letter-spacing:.01em; white-space:nowrap;
        box-shadow:0 4px 18px rgba(0,0,0,.4); backdrop-filter:blur(10px);
        border:1px solid rgba(255,255,255,.18); user-select:none; }
      .exact-pill[data-tone="exact"] { background:rgba(8,90,52,.88); }
      .exact-pill[data-tone="preparing"] { background:rgba(10,14,28,.82); }
      .exact-pill[data-tone="error"] { background:rgba(110,40,20,.88); }
    </style>
    <div class="exact-pill" role="status" title="Exact captions — click to export SRT"></div>
    <div class="box" role="status" aria-live="polite">
      <div class="lines" dir="auto"></div>
      <div class="resize" title="Drag to resize"></div>
    </div>`;
  document.documentElement.append(host);

  const exactPill = shadow.querySelector('.exact-pill');
  const box = shadow.querySelector('.box');
  const linesEl = shadow.querySelector('.lines');
  const resizeGrip = shadow.querySelector('.resize');
  const tracks = { source: new CaptionTrackCtor(), translated: new CaptionTrackCtor() };
  let current = { active: false, sourceEnabled: false, translatedEnabled: false, placeholder: '' };
  let timer = null;
  let pollTimer = null;
  let hovering = false;
  let dragState = null;
  let resizeState = null;
  let cachedVideo = null;
  let cachedBoxWidth = 0;
  let cachedBoxHeight = 0;
  let lastScale = 1;
  let videoRO = null;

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

  // ---- video tracking -----------------------------------------------------

  function pickVideo() {
    let best = null;
    let bestScore = 0;
    for (const video of document.querySelectorAll('video')) {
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
      if (video.muted && video.loop) score *= 0.15;
      if (video === cachedVideo) score *= 1.6;
      if (score > bestScore) { bestScore = score; best = video; }
    }
    cachedVideo = best;
    return best;
  }

  // The actual picture area inside the element box (letterbox/pillarbox).
  function pictureRect(video) {
    const r = video.getBoundingClientRect();
    const vw = video.videoWidth, vh = video.videoHeight;
    if (!vw || !vh) return r;
    const fit = getComputedStyle(video).objectFit;
    const contain = Math.min(r.width / vw, r.height / vh);
    // 'fill' is the CSS initial value, but players (YouTube fullscreen/
    // theatre) letterbox the picture inside a screen-sized element rather
    // than stretching it — so an aspect mismatch means contain, not fill.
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
    // A fullscreen <video>/<iframe> cannot host DOM children visibly.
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
    const scale = style.autoScale && pic
      ? Math.max(0.6, Math.min(2.2, pic.height / 480)) : 1;
    if (Math.abs(scale - lastScale) < 0.02) return;
    lastScale = scale;
    styleLines();
  }

  // Position the host. When a video is tracked the caption always stays
  // inside its picture — never a viewport fallback.
  function place() {
    ensureParent();
    const KNOWN = ['auto-video', 'video-relative', 'custom',
      'bottom-center', 'bottom-left', 'bottom-right',
      'top-center', 'top-left', 'top-right'];
    let pos = KNOWN.includes(style.position) ? style.position : 'auto-video';
    if (pos === 'custom' && (style.posLeft === null || style.posTop === null)) pos = 'auto-video';
    const video = pickVideo();
    const pic = video ? pictureRect(video) : null;
    placeExactPill(pic);
    // Scale fonts before positioning so cached box size/clamps use the
    // size that will actually render at this player size.
    applyFontScale(pic);
    let width = Math.min(style.width, innerWidth - 24);

    if (pos === 'custom') {
      const left = Math.max(0, Math.min(innerWidth - 120, style.posLeft));
      const top = Math.max(0, Math.min(innerHeight - 40, style.posTop));
      setStyle(host, 'width', width + 'px');
      setStyle(host, 'left', left + 'px');
      setStyle(host, 'top', top + 'px');
      setStyle(host, 'bottom', 'auto');
      setStyle(host, 'transform', 'none');
      setStyle(host, 'textAlign', 'center');
      applyFontScale(pic);
      return;
    }

    if (pos === 'video-relative' && pic) {
      width = Math.min(style.width, Math.max(200, pic.width - 32));
      const fracX = validFrac(style.posFracX) ?? 0.5;
      const fracY = validFrac(style.posFracY) ?? 0.92;
      // Clamp by the rendered box width, not the (possibly wider) host width.
      const boxHalfW = Math.min(width / 2, Math.max(60, (cachedBoxWidth || 300) / 2));
      const loX = pic.left + boxHalfW, hiX = pic.right - boxHalfW;
      const anchorX = loX > hiX ? pic.left + pic.width / 2
        : Math.max(loX, Math.min(hiX, pic.left + fracX * pic.width));
      const boxH = cachedBoxHeight ||
        ((current.sourceEnabled ? style.sourceSize : 0) + style.textSize) *
          style.lineHeight * lastScale + 10;
      const loY = pic.top + Math.min(boxH, Math.max(0, pic.height - 4));
      const anchorY = Math.max(loY, Math.min(pic.bottom - 4, pic.top + fracY * pic.height));
      setStyle(host, 'width', width + 'px');
      setStyle(host, 'left', (anchorX - width / 2) + 'px');
      setStyle(host, 'top', 'auto');
      setStyle(host, 'bottom', (innerHeight - anchorY) + 'px');
      setStyle(host, 'transform', 'none');
      setStyle(host, 'textAlign', 'center');
      applyFontScale(pic);
      return;
    }

    if (pos === 'auto-video' || pos === 'video-relative') {
      if (pic) {
        width = Math.min(style.width, Math.max(200, pic.width - 32));
        const left = Math.max(4, Math.min(innerWidth - width - 4,
          pic.left + (pic.width - width) / 2));
        // Sit above the player's own control bar at every size.
        const offset = Math.max(14, Math.min(36, pic.height * 0.035));
        setStyle(host, 'width', width + 'px');
        setStyle(host, 'left', left + 'px');
        setStyle(host, 'top', 'auto');
        setStyle(host, 'bottom', (innerHeight - pic.bottom + offset) + 'px');
        setStyle(host, 'transform', 'none');
        setStyle(host, 'textAlign', 'center');
        applyFontScale(pic);
        return;
      }
      pos = 'bottom-center'; // no video tracked: viewport preset below
    }

    // Viewport presets, anchored inside the picture when a video is tracked.
    const top = pos.startsWith('top');
    const area = pic || { left: 0, top: 0, right: innerWidth, bottom: innerHeight,
                          width: innerWidth, height: innerHeight };
    width = Math.min(width, Math.max(200, area.width - 32));
    const edge = pic ? 16 : 24;
    const bottomEdge = pic ? 16 : Math.max(16, Number(style.bottom) || 40);
    setStyle(host, 'width', width + 'px');
    setStyle(host, 'top', top ? (area.top + edge) + 'px' : 'auto');
    setStyle(host, 'bottom', top ? 'auto' : (innerHeight - area.bottom + bottomEdge) + 'px');
    setStyle(host, 'transform', 'none');
    if (pos.endsWith('left')) {
      setStyle(host, 'left', (area.left + edge) + 'px');
      setStyle(host, 'textAlign', 'left');
    } else if (pos.endsWith('right')) {
      setStyle(host, 'left', Math.max(4, area.right - width - edge) + 'px');
      setStyle(host, 'textAlign', 'right');
    } else {
      setStyle(host, 'left', (area.left + (area.width - width) / 2) + 'px');
      setStyle(host, 'textAlign', 'center');
    }
    applyFontScale(pic);
  }

  let placeQueued = false;
  function queuePlace() {
    if (placeQueued) return;
    placeQueued = true;
    requestAnimationFrame(() => { placeQueued = false; place(); });
  }
  addEventListener('resize', queuePlace, sig);
  addEventListener('scroll', queuePlace, { passive: true, capture: true, signal: listenerAC.signal });
  // Browser zoom / pinch changes the visual viewport without a window resize.
  if (window.visualViewport) {
    visualViewport.addEventListener('resize', queuePlace, sig);
    visualViewport.addEventListener('scroll', queuePlace, sig);
  }
  const onFullscreen = () => {
    ensureParent();
    // Player size animates into/out of fullscreen; re-place through the
    // transition, not once — small -> theatre -> fullscreen all land here
    // or in the ResizeObserver below.
    queuePlace();
    setTimeout(place, 150);
    setTimeout(place, 450);
  };
  document.addEventListener('fullscreenchange', onFullscreen, sig);
  document.addEventListener('webkitfullscreenchange', onFullscreen, sig);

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
    // bgOpacity 0 = fully transparent; no minimum floor.
    box.style.background = hexToRgba(style.bgColor, Math.max(0, Math.min(100, style.bgOpacity)) / 100);
    box.style.padding = `2px ${style.bgPadding}px`;
    box.style.borderRadius = style.bgRadius + 'px';
    box.classList.toggle('fade', Boolean(style.fade));
    styleLines();
  }

  // ---- auto emoji -----------------------------------------------------------

  const EMOJI_RULES = [
    ['😂', /\b(haha+|lol|funny|hilarious|laugh\w*|joke|jaja+|hasi|mazak)\b|笑/, 2],
    ['❤️', /\b(love|adore|darling|sweetheart|kiss|hug|amor|pyaar|mohabbat)\b|好き|愛/, 2],
    ['😢', /\b(sad|cry\w*|tears|lonely|heartbroken|triste|dukh|udaas|rona)\b|悲しい|泣/, 2],
    ['😡', /\b(angry|furious|hate|annoyed|gussa)\b|怒/, 2],
    ['😲', /\b(wow|no way|unbelievable|shocked|increible|kamaal)\b|すごい|びっくり/, 2],
    ['😱', /\b(scared|afraid|terrified|ghost|horror|darr|bhoot)\b|怖い/, 2],
    ['😋', /\b(delicious|tasty|yummy|ramen|sushi|pizza|burger|hungry|khana|bhookh)\b|美味しい|おいしい/, 2],
    ['🎉', /\b(birthday|party|celebrat\w*|festival|janamdin)\b|誕生日|おめでとう/, 2],
    ['😴', /\b(sleepy|tired|exhausted|good night|neend|thak)\b|眠い|おやすみ/, 2],
    ['🤒', /\b(sick|fever|headache|hospital|bimaar|bukhar)\b|病気/, 2],
    ['😊', /\b(happy|glad|wonderful|yay|enjoy\w*|awesome|perfect|congratulations|feliz|khush|maza|badhiya)\b|嬉しい|楽しい/, 1],
    ['💰', /\b(money|rich|salary|expensive|paisa|paise|dinero)\b|お金/, 1],
    ['✈️', /\b(travel\w*|trip|flight|airport|vacation|safar|viaje)\b|旅行/, 1],
    ['🎵', /\b(music|song|sing\w*|guitar|piano|gaana)\b|音楽|歌/, 1],
    ['🎮', /\b(game|gaming|video game)\b|ゲーム/, 1],
    ['🌧️', /\b(rain\w*|snow\w*|storm|baarish)\b|雨|雪/, 1],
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
      // Negation guard: "not happy", "no love" etc. get no emoji.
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
    // Lock per utterance so streaming updates don't flicker the emoji.
    if (emojiLock.base && text.startsWith(emojiLock.base) && emojiLock.emojis) return emojiLock.emojis;
    const emojis = pickEmojis(text);
    emojiLock = { base: text, emojis };
    return emojis;
  }

  // ---- rendering with optional user delay -----------------------------------
  // Snapshots with timestamps; delayMs 0 renders in the same frame.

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
    if (sameTabTimer !== null) { clearInterval(sameTabTimer); sameTabTimer = null; }
    // Arm on the earliest not-yet-due snapshot, not the newest: keying off the
    // newest would push the timer back on every streaming update and make a
    // user-set delay unbounded during continuous speech. delayMs 0 arms none.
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
    let ordered;
    if (!source.length && !translated.length) {
      // Placeholder only before the first speech; silence afterwards hides.
      ordered = due.everSpoken ? []
        : [{ text: due.placeholder, current: true, placeholder: true, kind: 'translation' }];
    } else {
      ordered = style.sourceOrder === 'source-bottom'
        ? [...translated, ...source] : [...source, ...translated];
    }
    const emojiTarget = style.autoEmoji
      ? (ordered.find((l) => l.current && !l.placeholder && l.kind === 'translation')
        || ordered.find((l) => l.current && !l.placeholder)) : null;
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
      if (!line.current) p.className = 'older';
      if (line.placeholder) p.className = 'placeholder';
      return p;
    }));
    styleLines();
    updateQuiet(ordered.length === 0);
    const rect = box.getBoundingClientRect();
    const sizeChanged = Math.abs(rect.width - cachedBoxWidth) > 2 ||
                        Math.abs(rect.height - cachedBoxHeight) > 2;
    cachedBoxWidth = rect.width;
    cachedBoxHeight = rect.height;
    place();
    if (sizeChanged && style.position === 'video-relative') place();
    if (style.fade && ordered.length &&
        !matchMedia('(prefers-reduced-motion: reduce)').matches) {
      box.animate(
        [{ transform: 'translateY(5px)', opacity: .85 }, { transform: 'translateY(0)', opacity: 1 }],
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

  // Runs on a timer so captions expire and queued sentences advance even when
  // the extension sends no new text.
  function refresh() {
    if (exactActive()) { exactTick(); return; }
    if (sameTabActive) { renderSameTab(); return; }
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
    const show = current.active &&
      (current.sourceEnabled || current.translatedEnabled);
    host.style.display = show ? 'block' : 'none';
  }

  // ---- same-tab sync cue scheduler ---------------------------------------
  // Cues arrive stamped in media time; show when the main video reaches
  // cue.start + delayMs (default -750ms = 0.75s early).
  const sameTabCues = {source: [], translated: []};
  let sameTabActive = false;
  let sameTabTimer = null;
  let sameTabShownKey = '';
  function renderSameTab() {
    if (exactActive()) { exactTick(); return; }
    if (!sameTabActive || !current.active) return;
    const video = pickVideo();
    if (!video) return;
    const t = video.currentTime;
    const shift = (Number(style.delayMs) || 0) / 1000;
    const pickCue = (list) => list.find((cue) =>
      t >= cue.start + shift && t <= Math.max(cue.end + shift, cue.start + shift + 1.2)) || null;
    const sourceCue = current.sourceEnabled ? pickCue(sameTabCues.source) : null;
    const translatedCue = current.translatedEnabled ? pickCue(sameTabCues.translated) : null;
    const key = `${sourceCue?.id || ''}|${translatedCue?.id || ''}`;
    if (key === sameTabShownKey) return;
    sameTabShownKey = key;
    const ordered = [];
    const sourceLine = sourceCue ? {text: sourceCue.text, kind: 'source'} : null;
    const translatedLine = translatedCue ? {text: translatedCue.text, kind: 'translation'} : null;
    if (style.sourceOrder === 'source-bottom') ordered.push(translatedLine, sourceLine);
    else ordered.push(sourceLine, translatedLine);
    const lines = ordered.filter(Boolean);
    linesEl.replaceChildren(...lines.map((line) => {
      const p = document.createElement('p');
      p.textContent = line.text;
      p.dataset.kind = line.kind;
      return p;
    }));
    styleLines();
    updateQuiet(lines.length === 0);
    place();
    // Prune long-past cues.
    for (const list of Object.values(sameTabCues)) {
      while (list.length && list[0].end + shift < t - 30) list.shift();
    }
  }
  // ---- Exact captions: cue store, auto-switch scheduler, pill ------------
  // exact-engine.js is injected before content.js (background injectOverlay)
  // and exposes window.LingoExact. Cues arrive from the offscreen exact
  // session via background relay ('lingo-exact-cues'); phase/frontier
  // updates arrive as 'lingo-exact-pill'. Live captions keep rendering
  // until AutoSwitch enters Exact (lead >= 60s or covered to end), and
  // resume automatically if Exact coverage is lost (seek/gap/failure).
  const ExactEngine = window.LingoExact || null;
  const exact = {
    store: ExactEngine ? new ExactEngine.CueStore() : null,
    auto: ExactEngine ? new ExactEngine.AutoSwitch() : null,
    phase: 'idle', frontier: 0, coverageStart: 0, duration: 0,
    complete: false, source: '', timer: null, shownKey: '', lastT: null,
    lastPillText: ''
  };
  const exactActive = () => Boolean(exact.auto && exact.auto.mode === 'exact'
    && current.active && exact.phase !== 'failed' && exact.store?.length);

  let exactPillState = { visible: false, text: '', tone: 'live' };
  function placeExactPill(pic) {
    if (!exactPillState.visible) { exactPill.style.display = 'none'; return; }
    exactPill.style.display = 'block';
    exactPill.style.left = `${(pic ? pic.left : 0) + 12}px`;
    exactPill.style.top = `${(pic ? pic.top : 0) + 12}px`;
  }
  function renderExactPill(pill) {
    exactPillState = {
      visible: Boolean(pill?.visible && pill?.text),
      text: String(pill?.text || ''),
      tone: ['exact', 'preparing', 'live', 'error'].includes(pill?.tone) ? pill.tone : 'live'
    };
    exactPill.textContent = exactPillState.text;
    exactPill.dataset.tone = exactPillState.tone;
    if (exactPillState.visible) host.style.display = 'block';
    const video = pickVideo();
    placeExactPill(video ? pictureRect(video) : null);
  }
  exactPill.addEventListener('click', () => {
    try { chrome.runtime.sendMessage({ type: 'lingo-exact-pill-click' }); } catch (e) { /* orphaned */ }
  }, sig);

  function renderExactCue(t) {
    // style.delayMs -750 = show 0.75s early (same convention as same-tab);
    // CueStore.cueAt shift is positive-early, hence the negation.
    const shift = Math.max(-2, Math.min(2, -((Number(style.delayMs) || 0) / 1000)));
    const cue = exact.store.cueAt(t, { shift });
    const key = cue ? `${cue.id}|${cue.start}` : '';
    if (key === exact.shownKey) return;
    exact.shownKey = key;
    const sourceLine = current.sourceEnabled && cue?.source
      ? { text: cue.source, kind: 'source' } : null;
    const translatedText = cue?.translated || (!current.sourceEnabled ? cue?.source : '');
    const translatedLine = current.translatedEnabled && translatedText
      ? { text: translatedText, kind: 'translation' } : null;
    const ordered = style.sourceOrder === 'source-bottom'
      ? [translatedLine, sourceLine] : [sourceLine, translatedLine];
    const lines = ordered.filter(Boolean);
    linesEl.replaceChildren(...lines.map((line) => {
      const p = document.createElement('p');
      p.textContent = line.text;
      p.dataset.kind = line.kind;
      return p;
    }));
    styleLines();
    updateQuiet(lines.length === 0);
    place();
  }

  function exactTick() {
    if (!ExactEngine || !current.active || exact.phase === 'idle') return;
    const video = pickVideo();
    if (!video) return;
    const t = video.currentTime;
    const seek = exact.lastT !== null && Math.abs(t - exact.lastT) > 2.5;
    exact.lastT = t;
    if (exact.phase !== 'failed') {
      const covered = Boolean(exact.store?.length)
        && ((t >= exact.coverageStart - 1 && t <= exact.frontier + 0.5)
          || Boolean(exact.store.cueAt(t)));
      const result = exact.auto.update({
        playhead: t, lead: Math.max(0, exact.frontier - t), covered,
        coverageEnd: exact.frontier,
        duration: exact.duration || (Number.isFinite(video.duration) ? video.duration : 0),
        prepAlive: true, atCueBoundary: true, seek
      });
      if (result.changed && result.mode === 'live') {
        exact.shownKey = '';
        refresh(); // hand the overlay back to live/same-tab immediately
      }
    }
    const displayPhase = exactActive()
      ? (exact.source === 'cache' ? 'cached' : 'exact')
      : exact.phase;
    const pill = ExactEngine.pillState({
      phase: displayPhase, lead: Math.max(0, exact.frontier - t),
      complete: exact.complete
    });
    if (pill.text !== exact.lastPillText) {
      exact.lastPillText = pill.text;
      renderExactPill(pill);
    }
    if (exactActive()) renderExactCue(t);
  }

  function handleExactMessage(message, isCues) {
    if (!ExactEngine) return;
    if (isCues && Array.isArray(message.cues) && message.cues.length) {
      exact.store.add(message.cues);
    }
    if (message.phase) exact.phase = message.phase;
    if (Number(message.frontier) > 0) {
      exact.frontier = Math.max(exact.frontier, Number(message.frontier));
    }
    if (Number.isFinite(Number(message.coverageStart))) {
      exact.coverageStart = Number(message.coverageStart);
    }
    if (Number(message.duration) > 0) exact.duration = Number(message.duration);
    if (message.complete) exact.complete = true;
    if (message.source) exact.source = message.source;
    if (exact.phase === 'failed') { exact.auto.reset(); exact.shownKey = ''; }
    if (exact.timer === null) exact.timer = setInterval(exactTick, 100);
    exactTick();
  }

  function exactReset() {
    if (exact.timer !== null) { clearInterval(exact.timer); exact.timer = null; }
    if (ExactEngine) {
      exact.store = new ExactEngine.CueStore();
      exact.auto.reset();
    }
    exact.phase = 'idle';
    exact.frontier = 0;
    exact.coverageStart = 0;
    exact.duration = 0;
    exact.complete = false;
    exact.source = '';
    exact.shownKey = '';
    exact.lastT = null;
    exact.lastPillText = '';
    renderExactPill(null);
  }

  function downloadExactSrt(message) {
    if (!message.srt) return;
    const url = URL.createObjectURL(
      new Blob(['\ufeff', message.srt], { type: 'application/x-subrip' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = String(message.filename || 'lingo-captions.srt');
    document.documentElement.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    showToast('Exact SRT saved');
  }

  function showToast(text) {
    let toast = shadow.querySelector('.avorythm-toast');
    if (!toast) {
      toast = document.createElement('div');
      toast.className = 'avorythm-toast';
      toast.style.cssText = 'position:fixed;left:50%;bottom:96px;transform:translateX(-50%);' +
        'background:rgba(10,14,28,.88);color:#fff;padding:10px 18px;border-radius:999px;' +
        'font:500 13px system-ui,sans-serif;pointer-events:none;z-index:2147483647;' +
        'box-shadow:0 8px 32px rgba(0,0,0,.45);backdrop-filter:blur(12px);white-space:nowrap;';
      shadow.appendChild(toast);
    }
    toast.textContent = text;
    toast.style.display = 'block';
    host.style.display = 'block';
    clearTimeout(toast._hideTimer);
    toast._hideTimer = setTimeout(() => { toast.style.display = 'none'; }, 5000);
  }

  function render(message) {
    const settings = message.settings || {};
    const output = message.output || settings.onPageOutput || settings;
    const captionStyle = settings.captionStyle || {};
    const signature = JSON.stringify(captionStyle);
    if (signature !== styleSignature) {
      styleSignature = signature;
      // Keep live drag/resize edits until the background echoes them back.
      const live = (dragState || resizeState)
        ? { position: style.position, posFracX: style.posFracX, posFracY: style.posFracY,
            posLeft: style.posLeft, posTop: style.posTop,
            width: style.width, textSize: style.textSize, sourceSize: style.sourceSize }
        : null;
      style = { ...DEFAULTS, ...captionStyle, ...(live || {}) };
      applyBoxStyle();
      scheduleRender();
      renderDue();
    }
    sameTabActive = Boolean(message.sameTab && message.active);
    if (sameTabActive && sameTabTimer === null) sameTabTimer = setInterval(renderSameTab, 100);
    if (!sameTabActive && sameTabTimer !== null) { clearInterval(sameTabTimer); sameTabTimer = null; }
    current = {
      active: Boolean(message.active),
      sourceEnabled: Boolean(output.sourceSubtitlesEnabled),
      translatedEnabled: Boolean(output.translatedSubtitlesEnabled),
      placeholder: settings.locale === 'fa' ? 'منتظر ترجمه…'
        : settings.locale === 'zh-Hans' ? '等待翻译…' : 'Waiting for translation…'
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
    if (!current.active) {
      for (const track of Object.values(tracks)) track.clear();
      queue.length = 0;
      sameTabCues.source.length = 0;
      sameTabCues.translated.length = 0;
      sameTabShownKey = '';
      exactReset();
      lastKey = '';
      shownKey = '';
      linesEl.replaceChildren();
      hovering = false;
      if (delayTimer) { clearTimeout(delayTimer); delayTimer = null; }
    if (sameTabTimer !== null) { clearInterval(sameTabTimer); sameTabTimer = null; }
      if (pollTimer !== null) { clearInterval(pollTimer); pollTimer = null; }
    } else {
      if (!sameTabActive) {
        tracks.source.push(message.sourceText, message.sourceSeq ?? null);
        tracks.translated.push(message.translatedText, message.translatedSeq ?? null);
      }
      if (timer === null) timer = setInterval(refresh, 250);
      if (pollTimer === null) pollTimer = setInterval(poll, 700);
    }
    if (sameTabActive) renderSameTab(); else refresh();
    place();
    if (host.style.display !== 'none') {
      const rect = box.getBoundingClientRect();
      if (Math.abs(rect.width - cachedBoxWidth) > 2 ||
          Math.abs(rect.height - cachedBoxHeight) > 2) {
        cachedBoxWidth = rect.width;
        cachedBoxHeight = rect.height;
        place();
      }
    }
  }

  // Keep the caption glued to the video as it moves/resizes/scrolls.
  function poll() {
    const video = pickVideo();
    if (window.ResizeObserver) {
      if (video && !videoRO) {
        videoRO = new ResizeObserver(queuePlace);
        videoRO.observe(video);
        videoRO._v = video;
      } else if (video && videoRO._v !== video) {
        videoRO.disconnect();
        videoRO.observe(video);
        videoRO._v = video;
      } else if (!video && videoRO) {
        videoRO.disconnect();
        videoRO = null;
      }
    }
    // Intrinsic size can change without the element resizing (ad -> video,
    // quality switch, vertical clip): letterbox must recompute then too.
    if (video && video._avorythmWatched !== true) {
      video._avorythmWatched = true;
      video.addEventListener('loadedmetadata', queuePlace, sig);
      video.addEventListener('resize', queuePlace, sig);
    }
    if (host.style.display !== 'none') place();
  }

  // ---- drag to move -----------------------------------------------------------

  function sendStylePatch(patch) {
    try { chrome.runtime.sendMessage({ type: 'caption-style', patch }); } catch (e) { /* orphaned */ }
  }

  box.addEventListener('pointerdown', (event) => {
    if (event.target === resizeGrip || resizeState) return;
    if (!event.isPrimary || event.button !== 0) return;
    const rect = host.getBoundingClientRect();
    const boxRect = box.getBoundingClientRect();
    dragState = {
      id: event.pointerId,
      startX: event.clientX, startY: event.clientY,
      anchorX: boxRect.left + boxRect.width / 2,
      anchorY: boxRect.bottom,
      dx: event.clientX - rect.left, dy: event.clientY - rect.top,
      moved: false
    };
    try { box.setPointerCapture(event.pointerId); } catch (e) { /* window fallback */ }
    event.preventDefault();
  }, sig);
  // Window-level move/up: works even if pointer capture is lost.
  addEventListener('pointermove', (event) => {
    if (!dragState || event.pointerId !== dragState.id) return;
    if (!event.buttons) { endDrag(event); return; }
    const moveX = event.clientX - dragState.startX;
    const moveY = event.clientY - dragState.startY;
    if (!dragState.moved && Math.hypot(moveX, moveY) < 5) return; // plain click: no-op
    dragState.moved = true;
    const video = pickVideo();
    if (video) {
      const pic = pictureRect(video);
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
    // Diagonal drag: 220px in both axes doubles the caption.
    const scale = Math.max(0.6, Math.min(2.2,
      1 + ((event.clientX - resizeState.x) + (event.clientY - resizeState.y)) / 2 / 220));
    // Clamps match normalizeCaptionStyle in core.mjs, else the echoed
    // settings would snap the caption back after the drag ends.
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
    // Background toggles translatedSubtitlesEnabled and broadcasts back;
    // a local hide flag on top would desync from the popup state.
    try { chrome.runtime.sendMessage({ type: 'caption-toggle' }); } catch (e) { /* orphaned */ }
  }, sig);

  applyBoxStyle();
  const onMessage = (message) => {
    if (message?.type === 'avorythm-overlay') render(message);
    else if (message?.type === 'avorythm-cue' && message.cue?.text) {
      const list = message.translated ? sameTabCues.translated : sameTabCues.source;
      if (!list.some((cue) => cue.id === message.cue.id)) {
        list.push(message.cue);
        list.sort((a, b) => a.start - b.start);
      }
      renderSameTab();
    } else if (message?.type === 'avorythm-cue-clear') {
      sameTabCues.source.length = 0;
      sameTabCues.translated.length = 0;
      sameTabShownKey = '';
      renderSameTab();
    } else if (message?.type === 'avorythm-toast') showToast(String(message.text || ''));
    else if (message?.type === 'lingo-exact-cues') handleExactMessage(message, true);
    else if (message?.type === 'lingo-exact-pill') {
      if (message.phase) handleExactMessage(message, false);
      else renderExactPill(message);
    } else if (message?.type === 'lingo-exact-srt') downloadExactSrt(message);
  };
  chrome.runtime.onMessage.addListener(onMessage);
  const api = { render, teardown };
  function teardown() {
    listenerAC.abort();
    if (timer !== null) { clearInterval(timer); timer = null; }
    if (pollTimer !== null) { clearInterval(pollTimer); pollTimer = null; }
    if (delayTimer) { clearTimeout(delayTimer); delayTimer = null; }
    if (sameTabTimer !== null) { clearInterval(sameTabTimer); sameTabTimer = null; }
    if (exact.timer !== null) { clearInterval(exact.timer); exact.timer = null; }
    if (videoRO) { videoRO.disconnect(); videoRO = null; }
    try { chrome.runtime.onMessage.removeListener(onMessage); } catch (e) { /* orphaned */ }
    host.remove();
    if (window.__avorythmPlusSubtitleOverlay === api) delete window.__avorythmPlusSubtitleOverlay;
  }
  window.__avorythmPlusSubtitleOverlay = api;
})();
