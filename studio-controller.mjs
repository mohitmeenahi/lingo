/**
 * studio-controller.mjs — Obsidian Visual Captions Studio controller.
 * Manages Look (20 presets), Position (16:9 drag & keyboard snap), Text & Advanced tabs,
 * live 16:9 scenic preview video, and per-option Reset + Undo integration.
 */

import {CAPTION_PRESETS, DEFAULT_SETTINGS} from './core.mjs';
import {iconMarkup} from './icons.mjs';

export const DEFAULT_CS = Object.freeze({...DEFAULT_SETTINGS.captionStyle});

export const LOOK_FIELDS = [
  'textSize', 'textColor', 'textOpacity', 'outline', 'outlineColor',
  'bgColor', 'bgOpacity', 'bgPadding', 'bgRadius', 'fontWeight',
  'lineHeight', 'fontFamily', 'uppercase'
];

export const STUDIO_FONTS = {
  system: 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
  bold: '"Arial Black", "Helvetica Neue", system-ui, sans-serif',
  serif: 'Georgia, "Times New Roman", serif',
  rounded: '"SF Pro Rounded", "Hiragino Maru Gothic ProN", system-ui, sans-serif',
  mono: 'ui-monospace, "SF Mono", Menlo, monospace',
  trebuchet: '"Trebuchet MS", "Segoe UI", sans-serif'
};

export const SWATCH_COLORS = ['#ffffff', '#ffe600', '#57caff', '#43e5a0', '#ff94b2', '#ffb86b'];

const WEIGHT_LABELS = {400: 'Light', 500: 'Normal', 600: 'Semibold', 700: 'Bold', 800: 'Extra bold'};

const HOME_FEATURED = [
  {id: 'normal', label: 'Clean', poster: 'assets/look-clean.jpg', video: 'assets/look-clean.mp4'},
  {id: 'cinema', label: 'Cinema', poster: 'assets/look-cinema.jpg', video: 'assets/look-cinema.mp4'},
  {id: 'anime', label: 'Anime', poster: 'assets/look-anime.jpg', video: 'assets/look-anime.mp4'}
];

const DESCRIPTIVE_GALLERY_NAMES = {
  normal: 'Clean (Default)',
  youtube: 'Crisp Box',
  netflix: 'Shadow Clean',
  anime: 'Anime Bold',
  fansub: 'Classic Yellow',
  bbc: 'Broadcast Slate',
  tiktok: 'Bold Pop',
  hormozi: 'Gold Punch',
  capcut: 'Heavy Boxed',
  karaoke: 'Stage Karaoke',
  appletv: 'Translucent Pill',
  peelaBox: 'Yellow Slate',
  halka: 'Soft Frosted',
  bada: 'Large Slate',
  vintage: 'Cinema Serif',
  beast: 'Cyber Cyan',
  neon: 'Neon Violet',
  cyan: 'Slate Cyan',
  cinema: 'Cinema Editorial',
  plain: 'Minimal Clear'
};

const SNAP_TARGETS = [1 / 3, 0.5, 2 / 3];
const PRESET_POS = {
  'auto-video': [0.5, 0.86],
  'bottom-center': [0.5, 0.86],
  'bottom-left': [0.18, 0.86],
  'bottom-right': [0.82, 0.86],
  'top-center': [0.5, 0.16],
  'top-left': [0.18, 0.16],
  'top-right': [0.82, 0.16]
};

export function hexToRgba(hex, alpha) {
  const m = /^#([0-9a-f]{6})$/i.exec(hex || '#000000');
  if (!m) return `rgba(0,0,0,${alpha})`;
  const n = parseInt(m[1], 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${alpha})`;
}

export function edgeShadow(outline, color = '#000000') {
  const c = color || '#000000';
  if (outline === 'none') return 'none';
  if (outline === 'shadow') return `0 2px 6px ${c}, 0 0 2px ${c}`;
  if (outline === 'light') return `-1px -1px 0 ${c}, 1px -1px 0 ${c}, -1px 1px 0 ${c}, 1px 1px 0 ${c}, 0 2px 4px rgba(0,0,0,.6)`;
  if (outline === 'strong') return `-2px -2px 0 ${c}, 2px -2px 0 ${c}, -2px 2px 0 ${c}, 2px 2px 0 ${c}, 0 3px 6px rgba(0,0,0,.8)`;
  if (outline === 'raised') return `0 2px 0 ${c}, 0 3px 5px rgba(0,0,0,.65)`;
  if (outline === 'depressed') return `0 -1px 0 ${c}, 0 1px 2px rgba(0,0,0,.45)`;
  return 'none';
}

export function setRangeFill(el) {
  if (!el || el.type !== 'range') return;
  const min = Number(el.min || 0);
  const max = Number(el.max || 100);
  const val = Number(el.value || 0);
  const pct = max > min ? ((val - min) / (max - min)) * 100 : 0;
  el.style.setProperty('--fill', `${Math.max(0, Math.min(100, pct)).toFixed(1)}%`);
}

function getNormalizedPresets() {
  return CAPTION_PRESETS.map((p) => ({
    id: p.id,
    name: p.name,
    descriptiveName: DESCRIPTIVE_GALLERY_NAMES[p.id] || p.name,
    look: {...DEFAULT_CS, ...(p.look || {})}
  }));
}

function styleMiniSample(el, look) {
  el.style.background = hexToRgba(look.bgColor, (look.bgOpacity ?? 0) / 100);
  el.style.color = look.textColor || '#ffffff';
  el.style.fontWeight = String(look.fontWeight || 600);
  el.style.textShadow = edgeShadow(look.outline, look.outlineColor);
  el.style.fontFamily = STUDIO_FONTS[look.fontFamily] || STUDIO_FONTS.system;
  el.style.textTransform = look.uppercase ? 'uppercase' : 'none';
  el.style.opacity = String((look.textOpacity ?? 100) / 100);
}

export function createStudioController({
  getSettings,
  mutateSettings,
  onShowToast,
  onSyncHomeLooks,
  onSetSwitch,
  onPlaySound,
  onTabTransition,
  onRefreshMotion
}) {
  const presets = getNormalizedPresets();
  const stage = document.getElementById('studioStage');
  const video = document.getElementById('studioVideo');
  const box = document.getElementById('studioCaptionBox');
  const srcLine = document.getElementById('studioPreviewSource');
  const tgtLine = document.getElementById('studioPreviewTarget');
  const coordsLabel = document.getElementById('studioCoordsLabel');
  const contrastWarn = document.getElementById('studioContrastWarn');
  const playToggleBtn = document.getElementById('studioVideoPlayToggle');
  const timeLabel = document.getElementById('studioVideoTime');
  const guidesV = stage ? [...stage.querySelectorAll('.stage-guide.v')] : [];
  const guidesH = stage ? [...stage.querySelectorAll('.stage-guide.h')] : [];

  let activeTab = 'look';
  let dragState = null;
  let dragRaf = 0;
  let sampleTimers = [];
  let userPausedVideo = false;
  let stageVisible = false;

  const cs = () => {
    const s = getSettings();
    if (!s.captionStyle) s.captionStyle = {...DEFAULT_CS};
    return s.captionStyle;
  };

  const showSourceLine = () => Boolean(getSettings()?.onPageOutput?.sourceSubtitlesEnabled);

  function captureSnapshot() {
    const s = getSettings();
    return {
      captionStyle: {...cs()},
      captionPreset: s.captionPreset || 'normal',
      subtitleHoldSeconds: s.subtitleHoldSeconds ?? 6
    };
  }

  function restoreSnapshot(snap) {
    if (!snap) return;
    mutateSettings((s) => {
      s.captionStyle = {...snap.captionStyle};
      s.captionPreset = snap.captionPreset;
      s.subtitleHoldSeconds = snap.subtitleHoldSeconds;
    }, {immediate: true});
    refreshAll();
  }

  function applyPreset(presetId) {
    const found = presets.find((p) => p.id === presetId);
    if (!found) return;
    const prev = captureSnapshot();
    mutateSettings((s) => {
      const style = s.captionStyle || (s.captionStyle = {...DEFAULT_CS});
      for (const k of LOOK_FIELDS) {
        style[k] = k in found.look ? found.look[k] : DEFAULT_CS[k];
      }
      s.captionPreset = found.id;
    }, {immediate: true});
    refreshAll();
    onShowToast?.(`${found.descriptiveName} applied`, {
      undoLabel: 'Undo',
      onUndo: () => restoreSnapshot(prev)
    });
  }

  function detectActivePresetId() {
    const c = cs();
    for (const p of presets) {
      const match = LOOK_FIELDS.every((k) => {
        const a = c[k] ?? DEFAULT_CS[k];
        const b = p.look[k] ?? DEFAULT_CS[k];
        return typeof b === 'number' ? Math.abs(Number(a) - b) < 1e-9 : String(a).toLowerCase() === String(b).toLowerCase();
      });
      if (match) return p.id;
    }
    return 'custom';
  }

  /* ---- Home 3-Card Look Strip + Full Studio 20-Preset Gallery ---- */
  function renderHomeLooks() {
    const grid = document.getElementById('homeLookGrid');
    if (!grid) return;
    const activeId = detectActivePresetId();
    if (!grid.children.length) {
      HOME_FEATURED.forEach((item) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'look-card';
        btn.dataset.presetId = item.id;
        btn.title = `Apply ${item.label} look`;
        btn.setAttribute('aria-pressed', String(activeId === item.id));
        btn.innerHTML = `
          <img class="look-card-bg" src="${item.poster}" alt="">
          <span class="look-card-vignette" aria-hidden="true"></span>
          <span class="look-card-check" aria-hidden="true">${iconMarkup('check')}</span>
          <span class="look-card-name">${item.label}</span>
        `;
        btn.addEventListener('click', () => applyPreset(item.id));
        grid.appendChild(btn);
      });
    }
    grid.querySelectorAll('.look-card').forEach((card) => {
      const on = card.dataset.presetId === activeId;
      card.classList.toggle('active', on);
      card.setAttribute('aria-pressed', String(on));
    });
  }

  function renderStudioGallery() {
    const grid = document.getElementById('studioPresetGrid');
    if (!grid) return;
    const activeId = detectActivePresetId();
    if (!grid.children.length) {
      const posters = ['assets/look-clean.jpg', 'assets/look-cinema.jpg', 'assets/look-anime.jpg'];
      presets.forEach((p, idx) => {
        const poster = p.id === 'cinema' || p.id === 'vintage' ? 'assets/look-cinema.jpg'
          : p.id === 'anime' || p.id === 'neon' ? 'assets/look-anime.jpg'
            : posters[idx % posters.length];
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'look-card';
        btn.dataset.presetId = p.id;
        btn.innerHTML = `
          <img class="look-card-bg" src="${poster}" alt="">
          <span class="look-card-vignette" aria-hidden="true"></span>
          <span class="look-card-check" aria-hidden="true">${iconMarkup('check')}</span>
          <span class="look-card-sample">Hello! Subtitle preview</span>
          <span class="look-card-name">${p.descriptiveName}</span>
        `;
        styleMiniSample(btn.querySelector('.look-card-sample'), p.look);
        btn.addEventListener('click', () => applyPreset(p.id));
        grid.appendChild(btn);
      });
    }
    grid.querySelectorAll('.look-card').forEach((card) => {
      const on = card.dataset.presetId === activeId;
      card.classList.toggle('active', on);
      card.setAttribute('aria-pressed', String(on));
    });
  }

  /* ---- Live 16:9 Preview Video Lifecycle ---- */
  function syncVideoPlayback() {
    if (!video || !playToggleBtn) return;
    const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    const shouldPlay = stageVisible && !userPausedVideo && !reduceMotion && document.visibilityState === 'visible';
    if (shouldPlay) {
      video.muted = true;
      video.play?.().catch(() => {});
    } else {
      try { video.pause(); } catch {}
    }
    playToggleBtn.innerHTML = iconMarkup(shouldPlay ? 'square' : 'play');
  }

  function setVisible(visible) {
    stageVisible = Boolean(visible);
    syncVideoPlayback();
    if (visible) requestAnimationFrame(() => syncCaptionBoxPosition(false));
  }

  playToggleBtn?.addEventListener('click', () => {
    userPausedVideo = !userPausedVideo;
    syncVideoPlayback();
  });

  if (video) {
    const fmt = (sec) => {
      const s = Math.max(0, Math.floor(sec || 0));
      return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
    };
    video.addEventListener('timeupdate', () => {
      if (timeLabel) {
        const dur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 9;
        timeLabel.textContent = `${fmt(video.currentTime)} / ${fmt(dur)}`;
      }
    });
  }

  /* ---- 16:9 Drag & Snap Engine ---- */
  function validFrac(v, fallback) {
    const n = Number(v);
    return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : fallback;
  }

  function currentFrac() {
    const c = cs();
    if (c.position === 'video-relative' || c.position === 'custom') {
      return [validFrac(c.posFracX, 0.5), validFrac(c.posFracY, 0.86)];
    }
    return PRESET_POS[c.position] || [0.5, 0.86];
  }

  function zoneName(cx, cy) {
    const x = cx < 0.38 ? 'Left' : cx > 0.62 ? 'Right' : 'Center';
    const y = cy < 0.3 ? 'Top' : cy > 0.7 ? 'Bottom' : 'Middle';
    return `${y} · ${x} (${Math.round(cx * 100)}%, ${Math.round(cy * 100)}%)`;
  }

  function clampFrac(cx, cy) {
    if (!stage || !box) return [cx, cy];
    const r = stage.getBoundingClientRect();
    if (!r.width || !r.height) return [cx, cy];
    const hw = Math.min(0.48, box.offsetWidth / 2 / r.width);
    const hh = Math.min(0.48, box.offsetHeight / r.height);
    return [Math.max(hw, Math.min(1 - hw, cx)), Math.max(hh + 0.04, Math.min(0.90, cy))];
  }

  function syncCaptionBoxPosition(animate = true) {
    if (!stage || !box || dragState) return;
    const [rawX, rawY] = currentFrac();
    const [cx, cy] = clampFrac(rawX, rawY);
    const w = stage.clientWidth || 356;
    const h = stage.clientHeight || 200;
    const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    box.classList.toggle('no-anim', !animate || reduceMotion);
    box.style.transform = `translate3d(${Math.round(cx * w)}px, ${Math.round(cy * h)}px, 0) translate(-50%, -100%)`;
    if (coordsLabel) coordsLabel.textContent = zoneName(cx, cy);
  }

  function setCustomFrac(cx, cy, persist = true) {
    const [clx, cly] = clampFrac(cx, cy);
    mutateSettings((s) => {
      Object.assign(s.captionStyle, {
        position: 'video-relative',
        posFracX: Math.round(clx * 1000) / 1000,
        posFracY: Math.round(cly * 1000) / 1000
      });
    }, {immediate: persist});
    const modeSel = document.getElementById('stPositionMode');
    if (modeSel) modeSel.value = 'video-relative';
    const w = stage?.clientWidth || 356;
    const h = stage?.clientHeight || 200;
    if (box) {
      box.style.transform = `translate3d(${Math.round(clx * w)}px, ${Math.round(cly * h)}px, 0) translate(-50%, -100%)`;
    }
    if (coordsLabel) coordsLabel.textContent = zoneName(clx, cly);
  }

  function snapAxis(v, pxLen) {
    for (const target of SNAP_TARGETS) {
      if (Math.abs(v - target) * pxLen <= 8) return {val: target, hit: target};
    }
    return {val: v, hit: null};
  }

  stage?.addEventListener('pointerdown', (e) => {
    if (!e.isPrimary || e.button !== 0) return;
    const r = stage.getBoundingClientRect();
    const onBox = box?.contains(e.target);
    const [cx, cy] = currentFrac();
    dragState = {
      id: e.pointerId,
      rect: r,
      grabDx: onBox ? cx - (e.clientX - r.left) / r.width : 0,
      grabDy: onBox ? cy - (e.clientY - r.top) / r.height : 0
    };
    stage.setPointerCapture(e.pointerId);
    stage.classList.add('dragging');
    box?.classList.add('no-anim');
    e.preventDefault();
  });

  stage?.addEventListener('pointermove', (e) => {
    if (!dragState || e.pointerId !== dragState.id) return;
    if (dragRaf) cancelAnimationFrame(dragRaf);
    dragRaf = requestAnimationFrame(() => {
      dragRaf = 0;
      if (!dragState) return;
      const r = dragState.rect;
      const sx = snapAxis((e.clientX - r.left) / r.width + dragState.grabDx, r.width);
      const sy = snapAxis((e.clientY - r.top) / r.height + dragState.grabDy, r.height);
      guidesV.forEach((g, i) => g.classList.toggle('on', SNAP_TARGETS[i] === sx.hit));
      guidesH.forEach((g, i) => g.classList.toggle('on', SNAP_TARGETS[i] === sy.hit));
      setCustomFrac(sx.val, sy.val, false);
    });
  });

  function finishDrag(e) {
    if (!dragState || e.pointerId !== dragState.id) return;
    if (dragRaf) {
      cancelAnimationFrame(dragRaf);
      dragRaf = 0;
    }
    dragState = null;
    stage?.classList.remove('dragging');
    box?.classList.remove('no-anim');
    guidesV.concat(guidesH).forEach((g) => g.classList.remove('on'));
    const [cx, cy] = currentFrac();
    setCustomFrac(cx, cy, true);
  }
  stage?.addEventListener('pointerup', finishDrag);
  stage?.addEventListener('pointercancel', finishDrag);

  box?.addEventListener('keydown', (e) => {
    const step = e.shiftKey ? 0.05 : 0.015;
    if (e.key === 'Home') {
      e.preventDefault();
      resetSpot();
      return;
    }
    const map = {ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step]};
    const delta = map[e.key];
    if (!delta) return;
    e.preventDefault();
    const [cx, cy] = currentFrac();
    setCustomFrac(cx + delta[0], cy + delta[1], true);
  });

  function resetSpot() {
    mutateSettings((s) => {
      Object.assign(s.captionStyle, {position: 'auto-video', posFracX: null, posFracY: null, posLeft: null, posTop: null});
    }, {immediate: true});
    refreshAll();
    syncCaptionBoxPosition(true);
  }

  /* ---- Update Caption Stage Box Styles ---- */
  function updateStageCaptionStyles() {
    const c = cs();
    if (!box || !srcLine || !tgtLine) return;
    box.style.background = hexToRgba(c.bgColor, (c.bgOpacity ?? 0) / 100);
    box.style.padding = `4px ${Math.max(4, Math.round((c.bgPadding ?? 12) * 0.75))}px`;
    box.style.borderRadius = `${c.bgRadius ?? 6}px`;
    box.style.maxWidth = `${Math.max(30, Math.min(94, (c.width || 1000) / 12))}%`;

    const applyLine = (el, pxSize, weight, opacity) => {
      el.style.fontSize = `${pxSize}px`;
      el.style.fontWeight = String(weight);
      el.style.lineHeight = String(c.lineHeight ?? 1.35);
      el.style.color = c.textColor || '#ffffff';
      el.style.opacity = String((opacity ?? 100) / 100);
      el.style.textShadow = edgeShadow(c.outline, c.outlineColor);
      el.style.fontFamily = STUDIO_FONTS[c.fontFamily] || STUDIO_FONTS.system;
      el.style.textAlign = c.align || 'center';
      el.style.textTransform = c.uppercase ? 'uppercase' : 'none';
    };

    applyLine(tgtLine, Math.max(11, Math.min(24, (c.textSize || 19) * 0.68)), c.fontWeight || 600, c.textOpacity);
    applyLine(srcLine, Math.max(9.5, Math.min(18, (c.sourceSize || 15) * 0.65)), 500, c.sourceOpacity);
    srcLine.style.display = showSourceLine() ? 'block' : 'none';
    if (c.sourceOrder === 'source-bottom') box.append(srcLine);
    else box.prepend(srcLine);

    if (contrastWarn) {
      const dark = /^#([0-9a-f]{6})$/i.test(c.textColor || '') && parseInt(c.textColor.slice(1), 16) < 0x444444;
      const invisible = dark && Number(c.bgOpacity) === 0 && c.outline === 'none';
      contrastWarn.hidden = !invisible;
      if (invisible) contrastWarn.textContent = 'Dark text without an outline or background box is hard to read.';
    }
    syncCaptionBoxPosition(false);
  }

  /* ---- Bind Studio Inputs ---- */
  function buildSwatches() {
    const host = document.getElementById('stSwatches');
    if (!host || host.children.length) return;
    SWATCH_COLORS.forEach((hex) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'swatch-dot';
      btn.style.background = hex;
      btn.dataset.hex = hex;
      btn.title = hex;
      btn.ariaLabel = `Select color ${hex}`;
      btn.addEventListener('click', () => {
        mutateSettings((s) => { s.captionStyle.textColor = hex; s.captionPreset = 'custom'; }, {immediate: true});
        refreshAll();
      });
      host.appendChild(btn);
    });
  }

  function syncControlsFromSettings() {
    const s = getSettings();
    const c = cs();
    const bindVal = (id, val, labelId, txt) => {
      const el = document.getElementById(id);
      if (el) {
        el.value = val;
        setRangeFill(el);
      }
      const lbl = labelId ? document.getElementById(labelId) : null;
      if (lbl) lbl.textContent = txt;
    };

    bindVal('stPositionMode', c.position || 'auto-video');
    bindVal('stWidth', c.width ?? 1000, 'stWidthVal', `${c.width ?? 1000}px`);
    bindVal('stBottom', c.bottom ?? 40, 'stBottomVal', `${c.bottom ?? 40}px`);
    bindVal('stFontFamily', c.fontFamily || 'system');
    bindVal('stTextSize', c.textSize ?? 19, 'stTextSizeVal', `${c.textSize ?? 19}px`);
    bindVal('stFontWeight', c.fontWeight ?? 600, 'stFontWeightVal', WEIGHT_LABELS[c.fontWeight] || String(c.fontWeight ?? 600));
    bindVal('stLineHeight', c.lineHeight ?? 1.35, 'stLineHeightVal', Number(c.lineHeight ?? 1.35).toFixed(2));
    bindVal('stTextColor', c.textColor || '#ffffff');
    bindVal('stTextOpacity', c.textOpacity ?? 100, 'stTextOpacityVal', `${c.textOpacity ?? 100}%`);
    bindVal('stOutline', c.outline || 'light');
    bindVal('stOutlineColor', c.outlineColor || '#000000');
    bindVal('stBgOpacity', c.bgOpacity ?? 0, 'stBgOpacityVal', `${c.bgOpacity ?? 0}%`);
    bindVal('stBgColor', c.bgColor || '#000000');
    bindVal('stBgPadding', c.bgPadding ?? 12, 'stBgPaddingVal', `${c.bgPadding ?? 12}px`);
    bindVal('stBgRadius', c.bgRadius ?? 6, 'stBgRadiusVal', `${c.bgRadius ?? 6}px`);
    bindVal('stHoldSeconds', s.subtitleHoldSeconds ?? 6, 'stHoldSecondsVal', `${s.subtitleHoldSeconds ?? 6}s`);
    bindVal('stSourceSize', c.sourceSize ?? 15, 'stSourceSizeVal', `${c.sourceSize ?? 15}px`);
    bindVal('stSourceOpacity', c.sourceOpacity ?? 88, 'stSourceOpacityVal', `${c.sourceOpacity ?? 88}%`);
    bindVal('stSourceOrder', c.sourceOrder || 'source-top');

    onSetSwitch(document.getElementById('stAutoScale'), c.autoScale !== false);
    onSetSwitch(document.getElementById('stUppercase'), Boolean(c.uppercase));
    onSetSwitch(document.getElementById('stFade'), Boolean(c.fade));
    onSetSwitch(document.getElementById('stAutoEmoji'), Boolean(c.autoEmoji));

    document.querySelectorAll('#stAlignGroup .align-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.align === (c.align || 'center'));
    });
    document.querySelectorAll('#stSwatches .swatch-dot').forEach((d) => {
      d.classList.toggle('active', d.dataset.hex === String(c.textColor || '').toLowerCase());
    });
    const origNote = document.getElementById('stOriginalActiveNote');
    if (origNote) origNote.textContent = showSourceLine() ? 'Active on video' : 'Enable Original captions on Home';
  }

  function wireControls() {
    buildSwatches();
    const bindRange = (id, key, fmt, isTopSetting = false) => {
      const el = document.getElementById(id);
      if (!el) return;
      el.addEventListener('input', () => {
        const num = Number(el.value);
        setRangeFill(el);
        mutateSettings((s) => {
          if (isTopSetting) s[key] = num;
          else {
            s.captionStyle[key] = num;
            if (!['width', 'bottom'].includes(key)) s.captionPreset = 'custom';
          }
        });
        const lbl = document.getElementById(`${id}Val`);
        if (lbl) lbl.textContent = fmt(num);
        updateStageCaptionStyles();
        renderHomeLooks();
        renderStudioGallery();
      });
    };

    bindRange('stWidth', 'width', (v) => `${v}px`);
    bindRange('stBottom', 'bottom', (v) => `${v}px`);
    bindRange('stTextSize', 'textSize', (v) => `${v}px`);
    bindRange('stFontWeight', 'fontWeight', (v) => WEIGHT_LABELS[v] || String(v));
    bindRange('stLineHeight', 'lineHeight', (v) => v.toFixed(2));
    bindRange('stTextOpacity', 'textOpacity', (v) => `${v}%`);
    bindRange('stBgOpacity', 'bgOpacity', (v) => `${v}%`);
    bindRange('stBgPadding', 'bgPadding', (v) => `${v}px`);
    bindRange('stBgRadius', 'bgRadius', (v) => `${v}px`);
    bindRange('stHoldSeconds', 'subtitleHoldSeconds', (v) => `${v}s`, true);
    bindRange('stSourceSize', 'sourceSize', (v) => `${v}px`);
    bindRange('stSourceOpacity', 'sourceOpacity', (v) => `${v}%`);

    const bindSelect = (id, key) => {
      const el = document.getElementById(id);
      if (!el) return;
      el.addEventListener('change', () => {
        mutateSettings((s) => {
          s.captionStyle[key] = el.value;
          if (!['position', 'sourceOrder'].includes(key)) s.captionPreset = 'custom';
        }, {immediate: true});
        refreshAll();
      });
    };
    bindSelect('stPositionMode', 'position');
    bindSelect('stFontFamily', 'fontFamily');
    bindSelect('stOutline', 'outline');
    bindSelect('stSourceOrder', 'sourceOrder');

    const bindColor = (id, key) => {
      const el = document.getElementById(id);
      if (!el) return;
      el.addEventListener('input', () => {
        mutateSettings((s) => { s.captionStyle[key] = el.value; s.captionPreset = 'custom'; });
        refreshAll();
      });
    };
    bindColor('stTextColor', 'textColor');
    bindColor('stOutlineColor', 'outlineColor');
    bindColor('stBgColor', 'bgColor');

    const bindSwitch = (id, key) => {
      const el = document.getElementById(id);
      el?.addEventListener('click', () => {
        const next = !(cs()[key] ?? DEFAULT_CS[key]);
        mutateSettings((s) => {
          s.captionStyle[key] = next;
          if (key === 'uppercase') s.captionPreset = 'custom';
        }, {immediate: true});
        onPlaySound?.(next ? 'toggleOn' : 'toggleOff');
        refreshAll();
      });
    };
    bindSwitch('stAutoScale', 'autoScale');
    bindSwitch('stUppercase', 'uppercase');
    bindSwitch('stFade', 'fade');
    bindSwitch('stAutoEmoji', 'autoEmoji');

    document.querySelectorAll('#stAlignGroup .align-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        mutateSettings((s) => { s.captionStyle.align = btn.dataset.align; }, {immediate: true});
        refreshAll();
      });
    });

    document.querySelectorAll('[data-reset-key]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const key = btn.dataset.resetKey;
        const prev = captureSnapshot();
        mutateSettings((s) => {
          if (key === 'holdMs') s.subtitleHoldSeconds = 6;
          else s.captionStyle[key] = DEFAULT_CS[key];
        }, {immediate: true});
        refreshAll();
        onShowToast?.('Option reset', {undoLabel: 'Undo', onUndo: () => restoreSnapshot(prev)});
      });
    });

    document.getElementById('studioResetBtn')?.addEventListener('click', () => {
      const prev = captureSnapshot();
      mutateSettings((s) => {
        const {autoSync, delayMs} = s.captionStyle || {};
        s.captionStyle = {...DEFAULT_CS, autoSync: autoSync ?? true, delayMs: delayMs ?? -750};
        s.captionPreset = 'normal';
        s.subtitleHoldSeconds = 6;
      }, {immediate: true});
      onPlaySound?.('reset');
      refreshAll();
      onShowToast?.('Caption style reset', {undoLabel: 'Undo', onUndo: () => restoreSnapshot(prev)});
    });

    document.getElementById('studioResetPosBtn')?.addEventListener('click', () => {
      onPlaySound?.('reset');
      resetSpot();
    });

    document.getElementById('studioTestLinesBtn')?.addEventListener('click', () => {
      sampleTimers.forEach(clearTimeout);
      sampleTimers = [];
      const lines = ['Live subtitles start instantly.', 'Exact timestamps align cleanly.', 'This is how your subtitles will look!'];
      lines.forEach((line, i) => {
        sampleTimers.push(setTimeout(() => {
          if (tgtLine) tgtLine.textContent = line;
          syncCaptionBoxPosition(false);
        }, i * 1600));
      });
    });

    document.querySelectorAll('[data-studio-tab]').forEach((tab) => {
      tab.addEventListener('click', () => switchTab(tab.dataset.studioTab));
    });
  }

  function switchTab(tabName = 'look', {animate = true} = {}) {
    const order = ['look', 'position', 'text', 'advanced'];
    const prevIdx = order.indexOf(activeTab);
    const nextIdx = order.indexOf(tabName);
    const prevTab = activeTab;
    activeTab = tabName;
    document.querySelectorAll('[data-studio-tab]').forEach((t) => {
      const on = t.dataset.studioTab === tabName;
      t.classList.toggle('active', on);
      t.setAttribute('aria-selected', String(on));
    });
    const panes = {
      look: document.getElementById('studioPaneLook'),
      position: document.getElementById('studioPanePosition'),
      text: document.getElementById('studioPaneText'),
      advanced: document.getElementById('studioPaneAdvanced')
    };
    Object.entries(panes).forEach(([k, el]) => {
      if (el) el.hidden = k !== tabName;
    });
    if (animate && prevTab !== tabName) {
      onTabTransition?.(panes[tabName], {
        direction: nextIdx >= prevIdx ? 1 : -1,
        intensity: 'subtle',
        accent: 'rgba(138, 199, 255, 0.28)'
      });
    }
    onRefreshMotion?.();
    requestAnimationFrame(() => syncCaptionBoxPosition(false));
  }

  function refreshAll() {
    syncControlsFromSettings();
    updateStageCaptionStyles();
    renderHomeLooks();
    renderStudioGallery();
    onSyncHomeLooks?.(detectActivePresetId());
    onRefreshMotion?.();
  }

  wireControls();

  return {
    switchTab,
    setVisible,
    refreshAll,
    applyPreset,
    detectActivePresetId,
    destroy: () => sampleTimers.forEach(clearTimeout)
  };
}
