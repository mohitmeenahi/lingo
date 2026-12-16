/**
 * icons.mjs — Local Lucide-style SVG icon primitives (stroke 1.75) + Lingo Prism emblem.
 * Structured with explicit semantic groups & transform classes for Living Glass 4.0
 * choreography. Bundled locally for strict MV3 CSP compliance with zero network calls.
 */

const BASE = 'viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"';

export const ICONS = Object.freeze({
  lingoLogo: `<svg viewBox="0 0 64 64" fill="none" aria-hidden="true"><defs><linearGradient id="lingoPrismGrad" x1="0" y1="1" x2="1" y2="0"><stop offset="0%" stop-color="#713cff"/><stop offset="55%" stop-color="#176aff"/><stop offset="100%" stop-color="#00d8ff"/></linearGradient><linearGradient id="lingoPrismHi" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#a78bfa" stop-opacity="0.9"/><stop offset="50%" stop-color="#6595ff" stop-opacity="0.35"/><stop offset="100%" stop-color="#67e8f9" stop-opacity="0.95"/></linearGradient></defs><path class="logo-prism-body" fill="url(#lingoPrismGrad)" fill-rule="evenodd" d="M8 12Q8 2 18 7L54 26Q64 32 54 39L18 58Q8 63 8 52ZM23 20V44L43 32Z"/><path class="logo-prism-rim" stroke="url(#lingoPrismHi)" stroke-width="2" d="M10 13Q10 5 18 9L52 27.5Q60 32 52 37.5L18 56Q10 60 10 51Z"/><path class="logo-prism-facet" fill="#d7eeff" fill-opacity="0.24" d="M23 20V32L43 32Z"/></svg>`,
  globe: `<svg ${BASE}><circle class="ic-globe-ring" cx="12" cy="12" r="10"/><g class="ic-globe-meridians"><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"/><path d="M2 12h20"/></g></svg>`,
  languages: `<svg ${BASE}><g class="ic-lang-a"><path d="m5 8 6 6"/><path d="m4 14 6-6 2-3"/><path d="M2 5h12"/><path d="M7 2h1"/></g><g class="ic-lang-b"><path d="m22 22-5-10-5 10"/><path d="M14 18h6"/></g></svg>`,
  arrowRight: `<svg ${BASE}><path class="ic-arrow-shaft" d="M5 12h14"/><path class="ic-arrow-head" d="m12 5 7 7-7 7"/></svg>`,
  arrowLeft: `<svg ${BASE}><path class="ic-arrow-head" d="m15 18-6-6 6-6"/></svg>`,
  chevronRight: `<svg ${BASE}><path d="m9 18 6-6-6-6"/></svg>`,
  chevronDown: `<svg ${BASE}><path d="m6 9 6 6 6-6"/></svg>`,
  play: `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path class="ic-play-tri" d="M7.5 4.8a1.2 1.2 0 0 1 1.85-1.01l11.2 7.2a1.2 1.2 0 0 1 0 2.02l-11.2 7.2A1.2 1.2 0 0 1 7.5 19.2V4.8Z"/></svg>`,
  square: `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2.4"/></svg>`,
  zap: `<svg viewBox="0 0 24 24" overflow="visible" fill="none" aria-hidden="true"><g class="zap-layer-bloom"><path class="zap-arc zap-ch-1 zap-bloom" pathLength="48" d="M10.4 7.8 6.8 4.4 8.2 2.2 4.1-1.8 5.4-4.6 1.8-8.2M6.8 4.4 2.8 5.2-0.6 3.5"/><path class="zap-arc zap-ch-2 zap-bloom" pathLength="48" d="M14.4 7.2 18.6 4.2 17.2 1.8 22.2-1.9 20.8-4.9 25.4-8.2M18.6 4.2 23.2 5.4 26.8 3.6"/><path class="zap-arc zap-ch-3 zap-bloom" pathLength="48" d="M8.6 15.8 4.8 19.1 6.3 21.6 1.6 25.4 2.8 28.4-1.4 31.8M4.8 19.1 0.4 18.1-2.8 20.2"/><path class="zap-arc zap-ch-4 zap-bloom" pathLength="48" d="M15.2 15.6 19.4 18.4 18.1 21.4 23.4 24.6 22.1 27.6 26.8 30.8M19.4 18.4 24.4 17.4 28.2 19.8"/><path class="zap-arc zap-ch-5 zap-bloom" pathLength="48" d="M6.2 12.1 1.6 9.8-0.8 12.4-5.4 10.2-9.1 12.6M1.6 9.8-0.9 6.2-4.2 5.1"/><path class="zap-arc zap-ch-6 zap-bloom" pathLength="48" d="M18.2 11.4 22.8 9.4 25.1 12.2 29.6 10.1 33.2 12.4M25.1 12.2 27.4 15.8 31.2 16.9"/></g><g class="zap-layer-mid"><path class="zap-arc zap-ch-1 zap-mid" pathLength="48" d="M10.4 7.8 6.8 4.4 8.2 2.2 4.1-1.8 5.4-4.6 1.8-8.2M6.8 4.4 2.8 5.2-0.6 3.5M4.1-1.8 7.2-3.8"/><path class="zap-arc zap-ch-2 zap-mid" pathLength="48" d="M14.4 7.2 18.6 4.2 17.2 1.8 22.2-1.9 20.8-4.9 25.4-8.2M18.6 4.2 23.2 5.4 26.8 3.6M22.2-1.9 20.4-4.6"/><path class="zap-arc zap-ch-3 zap-mid" pathLength="48" d="M8.6 15.8 4.8 19.1 6.3 21.6 1.6 25.4 2.8 28.4-1.4 31.8M4.8 19.1 0.4 18.1-2.8 20.2"/><path class="zap-arc zap-ch-4 zap-mid" pathLength="48" d="M15.2 15.6 19.4 18.4 18.1 21.4 23.4 24.6 22.1 27.6 26.8 30.8M19.4 18.4 24.4 17.4 28.2 19.8"/><path class="zap-arc zap-ch-5 zap-mid" pathLength="48" d="M6.2 12.1 1.6 9.8-0.8 12.4-5.4 10.2-9.1 12.6M1.6 9.8-0.9 6.2-4.2 5.1"/><path class="zap-arc zap-ch-6 zap-mid" pathLength="48" d="M18.2 11.4 22.8 9.4 25.1 12.2 29.6 10.1 33.2 12.4M25.1 12.2 27.4 15.8 31.2 16.9"/></g><g class="zap-layer-core"><path class="zap-arc zap-ch-1 zap-hi" pathLength="48" d="M10.4 7.8 6.8 4.4 8.2 2.2 4.1-1.8 5.4-4.6 1.8-8.2"/><path class="zap-arc zap-ch-2 zap-hi" pathLength="48" d="M14.4 7.2 18.6 4.2 17.2 1.8 22.2-1.9 20.8-4.9 25.4-8.2"/><path class="zap-arc zap-ch-3 zap-hi" pathLength="48" d="M8.6 15.8 4.8 19.1 6.3 21.6 1.6 25.4 2.8 28.4-1.4 31.8"/><path class="zap-arc zap-ch-4 zap-hi" pathLength="48" d="M15.2 15.6 19.4 18.4 18.1 21.4 23.4 24.6 22.1 27.6 26.8 30.8"/><path class="zap-arc zap-ch-5 zap-hi" pathLength="48" d="M6.2 12.1 1.6 9.8-0.8 12.4-5.4 10.2-9.1 12.6"/><path class="zap-arc zap-ch-6 zap-hi" pathLength="48" d="M18.2 11.4 22.8 9.4 25.1 12.2 29.6 10.1 33.2 12.4"/></g><path class="zap-bolt-core" fill="currentColor" stroke="currentColor" stroke-width="0.9" stroke-linejoin="round" d="M13 2 4.5 13.5H11l-1 8.5 9.5-12H13l0-8Z"/></svg>`,
  info: `<svg ${BASE}><circle class="ic-info-ring" cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/></svg>`,
  waveform: `<svg ${BASE}><path class="ic-eq-bar ic-eq-1" d="M3 10v4"/><path class="ic-eq-bar ic-eq-2" d="M7 7v10"/><path class="ic-eq-bar ic-eq-3" d="M11 4v16"/><path class="ic-eq-bar ic-eq-4" d="M15 8v8"/><path class="ic-eq-bar ic-eq-5" d="M19 6v12"/></svg>`,
  volume2: `<svg ${BASE}><polygon class="ic-speaker-cone" points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path class="ic-wave-inner" d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path class="ic-wave-outer" d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>`,
  sparkles: `<svg ${BASE}><path class="ic-spark-ray ray-1" d="M12 1.2v2.1"/><path class="ic-spark-ray ray-2" d="M12 20.7v2.1"/><path class="ic-spark-ray ray-3" d="M1.2 12h2.1"/><path class="ic-spark-ray ray-4" d="M20.7 12h2.1"/><path class="ic-spark-main" fill="currentColor" fill-opacity="0.22" stroke-width="1.85" d="m12 3-1.9 5.8a2 2 0 0 1-1.3 1.3L3 12l5.8 1.9a2 2 0 0 1 1.3 1.3L12 21l1.9-5.8a2 2 0 0 1 1.3-1.3L21 12l-5.8-1.9a2 2 0 0 1-1.3-1.3Z"/><path class="ic-spark-sub" d="M19.2 3.8v2.6M17.9 5.1h2.6"/><path class="ic-spark-sub2" d="M4.8 17.8v2.2M3.7 18.9h2.2"/></svg>`,
  captions: `<svg ${BASE}><rect class="ic-cc-frame" width="18" height="14" x="3" y="5" rx="2.5"/><g class="ic-cc-lines"><path class="ic-cc-l1" d="M7 11h2M13 11h4"/><path class="ic-cc-l2" d="M7 15h4M15 15h2"/></g></svg>`,
  layers: `<svg ${BASE}><path class="ic-layer-top" d="m12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z"/><path class="ic-layer-mid" d="m22 12.65-9.17 4.16a2 2 0 0 1-1.66 0L2 12.65"/><path class="ic-layer-bot" d="m22 17.65-9.17 4.16a2 2 0 0 1-1.66 0L2 17.65"/></svg>`,
  barChart: `<svg ${BASE}><line class="ic-bar ic-bar-1" x1="6" x2="6" y1="20" y2="14"/><line class="ic-bar ic-bar-2" x1="12" x2="12" y1="20" y2="4"/><line class="ic-bar ic-bar-3" x1="18" x2="18" y1="20" y2="10"/></svg>`,
  palette: `<svg ${BASE}><circle class="ic-palette-dot dot-1" cx="13.5" cy="6.5" r=".75" fill="currentColor"/><circle class="ic-palette-dot dot-2" cx="17.5" cy="10.5" r=".75" fill="currentColor"/><circle class="ic-palette-dot dot-3" cx="8.5" cy="7.5" r=".75" fill="currentColor"/><circle class="ic-palette-dot dot-4" cx="6.5" cy="12.5" r=".75" fill="currentColor"/><path class="ic-palette-body" d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.93 0 1.65-.75 1.65-1.69 0-.44-.18-.84-.44-1.13-.29-.29-.44-.67-.44-1.12a1.64 1.64 0 0 1 1.66-1.66H16c3.31 0 6-2.69 6-6 0-4.96-4.49-8.4-10-8.4Z"/></svg>`,
  home: `<svg ${BASE}><g class="ic-home-frame"><path d="M3 10a2 2 0 0 1 .71-1.53l7-6a2 2 0 0 1 2.58 0l7 6A2 2 0 0 1 21 10v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/></g><path class="ic-home-door" d="M15 21v-8a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v8"/></svg>`,
  settings: `<svg ${BASE}><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z"/></svg>`,
  check: `<svg ${BASE}><path class="ic-check-tick" d="M20 6 9 17l-5-5"/></svg>`,
  search: `<svg ${BASE}><circle class="ic-search-lens" cx="11" cy="11" r="8"/><path class="ic-search-handle" d="m21 21-4.3-4.3"/></svg>`,
  download: `<svg ${BASE}><path class="ic-tray" d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><g class="ic-arrow-down"><polyline points="7 10 12 15 17 10"/><line x1="12" x2="12" y1="15" y2="3"/></g></svg>`,
  trash: `<svg ${BASE}><g class="ic-trash-lid"><path d="M3 6h18"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></g><path class="ic-trash-bin" d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/></svg>`,
  copy: `<svg ${BASE}><rect class="ic-copy-front" width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>`,
  refresh: `<svg ${BASE}><path d="M3 12a9 9 0 0 1 15-6.7L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-15 6.7L3 16"/><path d="M8 16H3v5"/></svg>`,
  rotateCcw: `<svg ${BASE}><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg>`,
  eye: `<svg ${BASE}><path class="ic-eye-lid" d="M2.06 12.35a1 1 0 0 1 0-.7A10.75 10.75 0 0 1 21.94 11.65a1 1 0 0 1 0 .7A10.75 10.75 0 0 1 2.06 12.35Z"/><circle class="ic-eye-pupil" cx="12" cy="12" r="3"/></svg>`,
  eyeOff: `<svg ${BASE}><path d="M9.88 9.88a3 3 0 1 0 4.24 4.24"/><path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68"/><path d="M6.61 6.61A13.53 13.53 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61"/><line x1="2" x2="22" y1="2" y2="22"/></svg>`,
  sliders: `<svg ${BASE}><line class="ic-sl-1" x1="4" x2="20" y1="21" y2="21"/><line class="ic-sl-2" x1="4" x2="20" y1="14" y2="14"/><line class="ic-sl-3" x1="4" x2="20" y1="7" y2="7"/></svg>`,
  terminal: `<svg ${BASE}><polyline class="ic-term-prompt" points="4 17 10 11 4 5"/><line class="ic-term-caret" x1="12" x2="20" y1="19" y2="19"/></svg>`,
  shieldCheck: `<svg ${BASE}><path class="ic-shield-body" d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1Z"/><path class="ic-check-tick" d="m9 12 2 2 4-4"/></svg>`,
  x: `<svg ${BASE}><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>`,
  alertTriangle: `<svg ${BASE}><path class="ic-tri-frame" d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><path class="ic-tri-bang" d="M12 9v4"/><path d="M12 17h.01"/></svg>`,
  crosshair: `<svg ${BASE}><circle cx="12" cy="12" r="10"/><line x1="22" x2="18" y1="12" y2="12"/><line x1="6" x2="2" y1="12" y2="12"/><line x1="12" x2="12" y1="6" y2="2"/><line x1="12" x2="12" y1="22" y2="18"/></svg>`,
  alignLeft: `<svg ${BASE}><line x1="21" x2="3" y1="6" y2="6"/><line x1="15" x2="3" y1="12" y2="12"/><line x1="17" x2="3" y1="18" y2="18"/></svg>`,
  alignCenter: `<svg ${BASE}><line x1="21" x2="3" y1="6" y2="6"/><line x1="17" x2="7" y1="12" y2="12"/><line x1="19" x2="5" y1="18" y2="18"/></svg>`,
  alignRight: `<svg ${BASE}><line x1="21" x2="3" y1="6" y2="6"/><line x1="21" x2="9" y1="12" y2="12"/><line x1="21" x2="7" y1="18" y2="18"/></svg>`,
  externalLink: `<svg ${BASE}><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><g class="ic-ext-arrow"><path d="M15 3h6v6"/><path d="M10 14 21 3"/></g></svg>`,
  clock: `<svg ${BASE}><circle cx="12" cy="12" r="10"/><polyline class="ic-clock-hand" points="12 6 12 12 16 14"/></svg>`,
  key: `<svg ${BASE}><g class="ic-key-body"><path class="ic-key-shape" d="m21 2-2 2m-7.61 7.61a5.5 5.5 0 1 1-7.778 7.778 5.5 5.5 0 0 1 7.777-7.777Zm0 0L15.5 7.5m0 0 3 3L22 7l-3-3m-3.5 3.5L19 4"/></g></svg>`,
  database: `<svg ${BASE}><ellipse class="ic-db-top" cx="12" cy="5" rx="9" ry="3"/><path class="ic-db-body" d="M3 5v14a9 3 0 0 0 18 0V5"/><path class="ic-db-mid" d="M3 12a9 3 0 0 0 18 0"/></svg>`,
  folder: `<svg ${BASE}><path class="ic-folder-sheet" d="M6.5 9.5h11"/><path class="ic-folder-body" d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/></svg>`,
  upload: `<svg ${BASE}><path class="ic-tray" d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><g class="ic-arrow-up"><polyline points="17 8 12 3 7 8"/><line x1="12" x2="12" y1="3" y2="15"/></g></svg>`,
  cloud: `<svg ${BASE}><path class="ic-cloud-shape" d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/></svg>`,
  archive: `<svg ${BASE}><rect class="ic-archive-lid" width="20" height="5" x="2" y="3" rx="1"/><path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8"/><path d="M10 12h4"/></svg>`,
  fileText: `<svg ${BASE}><path class="ic-file-frame" d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path class="ic-file-fold" d="M14 2v4a2 2 0 0 0 2 2h4"/><g class="ic-file-lines"><path d="M10 9H8"/><path d="M16 13H8"/><path d="M16 17H8"/></g></svg>`,
  loader: `<svg ${BASE}><path d="M21 12a9 9 0 1 1-6.219-8.56"/></svg>`
});

let iconSeq = 0;

export function iconMarkup(name, className = 'icon-svg') {
  let raw = ICONS[name] || ICONS.info;
  if (name === 'lingoLogo') {
    iconSeq += 1;
    raw = raw
      .replace(/lingoPrismGrad/g, `lingoPrismGrad-${iconSeq}`)
      .replace(/lingoPrismHi/g, `lingoPrismHi-${iconSeq}`);
  }
  return raw.replace('<svg ', `<svg class="${className}" `);
}
