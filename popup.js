import {GROQ_AUDIO_CONSENT_VERSION, groqReadinessError, normalizeSettings, outputMix, updateOutputMix, usesGroqAudio} from './core.mjs';

const $ = (selector) => document.querySelector(selector);
const CONSENT_VERSION = 1;
let settings = normalizeSettings();
let bootstrap = null;
let timer = null;
let updateInfo = null;
let isActive = false;

/* ---------- Caption style state (settings.captionStyle) ---------- */
const DEFAULT_CS = {
  position: 'auto-video', textSize: 19, sourceSize: 15,
  textColor: '#ffffff', textOpacity: 100, outline: 'light', outlineColor: '#000000',
  bgColor: '#000000', bgOpacity: 0, bgPadding: 12, bgRadius: 6,
  delayMs: -750, bottom: 40, sourceColor: '', width: 1000, autoScale: true,
  fontWeight: 600, lineHeight: 1.35, fontFamily: 'system', align: 'center',
  uppercase: false, fade: false, autoEmoji: false,
  sourceOrder: 'source-top', sourceOpacity: 88,
  posLeft: null, posTop: null, posFracX: null, posFracY: null
};
const CS_FIELDS = ['position', 'textSize', 'autoScale', 'textColor', 'outline', 'bgOpacity',
  'delayMs', 'sourceSize', 'sourceOpacity', 'sourceOrder', 'textOpacity',
  'outlineColor', 'bgColor', 'fontWeight', 'lineHeight', 'fontFamily', 'align',
  'width', 'bottom', 'bgPadding', 'bgRadius', 'uppercase', 'fade', 'autoEmoji'];
const CS_NUMERIC = ['textSize', 'sourceSize', 'textOpacity', 'bgOpacity', 'bgPadding', 'bgRadius',
  'delayMs', 'bottom', 'width', 'fontWeight', 'lineHeight', 'sourceOpacity'];
const WEIGHT_LABELS = {400: 'Light', 500: 'Normal', 600: 'Semibold', 700: 'Bold', 800: 'Extra bold'};
const CS_LABELS = {
  textSize: (v) => v + 'px', sourceSize: (v) => v + 'px',
  textOpacity: (v) => v + '%', sourceOpacity: (v) => v + '%', bgOpacity: (v) => v + '%',
  bgPadding: (v) => v + 'px', bgRadius: (v) => v + 'px',
  delayMs: (v) => v === 0 ? 'Live' : v < 0 ? (Math.abs(v) / 1000).toString() + 's early' : (v / 1000).toString() + 's late',
  bottom: (v) => v + 'px', width: (v) => v + 'px',
  fontWeight: (v) => WEIGHT_LABELS[v] || String(v),
  lineHeight: (v) => Number(v).toFixed(2)
};
function cs() {
  if (!settings.captionStyle || typeof settings.captionStyle !== 'object') settings.captionStyle = {};
  for (const [k, v] of Object.entries(DEFAULT_CS)) if (!(k in settings.captionStyle)) settings.captionStyle[k] = v;
  return settings.captionStyle;
}

/* Fallback presets — replaced by CAPTION_PRESETS from core.mjs when present. */
const LOOK = {textSize: 19, textColor: '#ffffff', textOpacity: 100, outline: 'light', outlineColor: '#000000', bgColor: '#000000', bgOpacity: 0, fontWeight: 600, fontFamily: 'system', uppercase: false, bgRadius: 6, bgPadding: 12};
const FALLBACK_PRESETS = [
  {id: 'normal', label: 'Normal', full: 'Normal', style: {...LOOK}},
  {id: 'youtube', label: 'YouTube', full: 'YouTube style', style: {...LOOK, bgOpacity: 75, outline: 'none', bgRadius: 4}},
  {id: 'yellow', label: 'Yellow', full: 'Yellow', style: {...LOOK, textColor: '#ffe600', outline: 'strong', fontWeight: 700}},
  {id: 'yellowBg', label: 'Yellow box', full: 'Yellow box', style: {...LOOK, textColor: '#ffe600', bgOpacity: 75, outline: 'none', fontWeight: 700}},
  {id: 'lightBg', label: 'Soft bg', full: 'Soft bg', style: {...LOOK, bgOpacity: 35}},
  {id: 'big', label: 'Large', full: 'Large', style: {...LOOK, textSize: 26, outline: 'strong'}},
  {id: 'plain', label: 'No outline', full: 'No outline', style: {...LOOK, outline: 'none'}},
  {id: 'netflix', label: 'Netflix', full: 'Netflix style', style: {...LOOK, textSize: 21, outline: 'shadow', fontWeight: 500}},
  {id: 'prime', label: 'Prime', full: 'Prime Video style', style: {...LOOK, bgOpacity: 60, outline: 'none', bgRadius: 8, bgPadding: 16}},
  {id: 'karaoke', label: 'Karaoke', full: 'Karaoke', style: {...LOOK, textColor: '#ffe600', textSize: 24, outline: 'strong', fontWeight: 800, uppercase: true}},
  {id: 'neon', label: 'Neon', full: 'Neon cyan', style: {...LOOK, textColor: '#00e5ff', outline: 'strong', fontWeight: 700}},
  {id: 'pink', label: 'Pink pop', full: 'Pink pop', style: {...LOOK, textColor: '#ff80ab', outline: 'strong', fontWeight: 700}},
  {id: 'terminal', label: 'Terminal', full: 'Terminal', style: {...LOOK, textColor: '#69f0ae', fontFamily: 'mono', bgOpacity: 70, outline: 'none', bgRadius: 2}},
  {id: 'serif', label: 'Classic', full: 'Classic', style: {...LOOK, fontFamily: 'serif', outline: 'shadow', fontWeight: 500}},
  {id: 'rounded', label: 'Rounded', full: 'Rounded', style: {...LOOK, fontFamily: 'rounded', bgOpacity: 45, outline: 'none', bgRadius: 16, bgPadding: 16}},
  {id: 'small', label: 'Small', full: 'Small', style: {...LOOK, textSize: 15, fontWeight: 500}},
  {id: 'cinema', label: 'Cinema', full: 'Cinema wide', style: {...LOOK, textSize: 20, outline: 'shadow', fontWeight: 500}},
  {id: 'contrast', label: 'Contrast', full: 'High contrast', style: {...LOOK, bgOpacity: 80, outline: 'none', fontWeight: 700, textSize: 21}},
  {id: 'glass', label: 'Soft glass', full: 'Soft glass', style: {...LOOK, bgOpacity: 35, outline: 'none', bgRadius: 14, bgPadding: 18}},
  {id: 'raised', label: 'Raised', full: 'Raised', style: {...LOOK, outline: 'raised', fontWeight: 700, textSize: 21}}
];
let PRESETS = FALLBACK_PRESETS;
/* Presets are look-only: never position, language/source, delay or layout. */
const LOOK_FIELDS = ['textSize', 'textColor', 'textOpacity', 'outline', 'outlineColor',
  'bgColor', 'bgOpacity', 'bgPadding', 'bgRadius', 'fontWeight', 'lineHeight',
  'fontFamily', 'uppercase'];
function normalizePresets(raw) {
  const list = Array.isArray(raw) ? raw : raw && typeof raw === 'object'
    ? Object.entries(raw).map(([id, p]) => ({id, ...(p || {})})) : [];
  const out = [];
  for (const p of list) {
    if (!p || typeof p !== 'object') continue;
    const style = p.style || p.look || p.settings || p.captionStyle || p;
    const clean = {};
    for (const k of LOOK_FIELDS) if (k in style) clean[k] = style[k];
    if (!Object.keys(clean).length) continue;
    const NAMES = {normal:'Normal', fansub:'Fansub', peelaBox:'Yellow box', halka:'Soft bg', bada:'Large', plain:'No outline'};
    const nm = NAMES[p.id] || p.label || p.name || p.full || p.id || 'Style';
    out.push({id: p.id || p.name || String(out.length), label: nm, full: nm, style: clean});
  }
  return out.length ? out : null;
}
async function loadPresets() {
  try {
    const core = await import('./core.mjs');
    const fromCore = normalizePresets(core.CAPTION_PRESETS);
    if (fromCore) PRESETS = fromCore;
    const coreDefaults = core.DEFAULT_SETTINGS?.captionStyle;
    if (coreDefaults) for (const k of Object.keys(DEFAULT_CS)) if (k in coreDefaults) DEFAULT_CS[k] = coreDefaults[k];
  } catch { /* inline fallback presets stay */ }
  buildPresetGrid();
  markActivePreset();
}

const copy = {
  fa: {
    updateReadyTitle: (v) => `نسخهٔ ${v} آماده است`, updateReadyBody: 'برای استفاده از بهبودها، اکستنشن را به‌روز کن.', updateNow: 'به‌روزرسانی و راه‌اندازی دوباره', updatedTitle: (v) => `به نسخهٔ ${v} به‌روز شد`, updatedBody: 'تغییرات تازه را ببین.', whatsNew: 'تغییرات ↗', dismiss: 'بستن', update_blocked_active: 'برای به‌روزرسانی، اول ترجمهٔ در حال اجرا را متوقف کن.', update_blocked_player: 'برای به‌روزرسانی، اول پلیر هماهنگ را ببند.', update_not_ready: 'نسخهٔ جدید هنوز دانلود نشده است.',
    tagline: 'ترجمهٔ زندهٔ همین تب', ready: 'آمادهٔ ترجمه', connecting: 'در حال اتصال…', connected: 'ترجمهٔ زنده فعال است', error: 'خطا در اتصال',
    setupNeeded: 'راه‌اندازی کوتاه لازم است', setupMessage: 'کلید Gemini را وارد کن و حتماً اجازهٔ ارسال صدای تب به Google Gemini را تأیید کن.', openSettings: 'بازکردن تنظیمات',
    language: 'زبان مقصد', playbackMode: 'روش پخش', lowLatency: 'داخل همین صفحه', lowLatencyHelp: 'سریع‌ترین حالت برای صدا و زیرنویس زنده', synchronized: 'ضبط و پلیر هماهنگ', synchronizedHelp: 'ضبط جلوتر ادامه دارد؛ پلیر مستقل Seek و Fullscreen دارد', bestSync: 'سینک پایدار',
    start: 'شروع ترجمه', stop: 'توقف ترجمه', startHint: 'صدای همین تب ترجمه می‌شود', syncHint: 'ضبط و پلیر هماهنگ در تب تازه باز می‌شود', stopHint: 'جلسه و دریافت صدا متوقف می‌شود',
    yourOutput: 'خروجی انتخاب‌شده', edit: 'ویرایش', selectedCount: (count) => `${count} مورد فعال`, noOutput: 'هیچ خروجی‌ای فعال نیست',
    originalAudio: 'صدای اصلی', dubbedAudio: 'صدای دوبله', sourceSubtitles: 'زیرنویس اصلی', translatedSubtitles: 'زیرنویس ترجمه',
    source: 'گفتار اصلی', translated: 'ترجمهٔ زنده', waiting: 'منتظر صدا…', waitingTranslation: 'ترجمه اینجا نمایش داده می‌شود…',
    downloadReady: 'چهار فایل در Downloads ذخیره شدند.', privacyGoogle: 'پس از زدن «شروع»، صدای تب انتخاب‌شده فقط به Google Gemini فرستاده می‌شود.', privacyPrecise: 'در حالت دقیق، بازه‌های کوتاه صدای تب مستقیماً به Groq Whisper می‌روند؛ سپس متن برای ترجمه و ساخت صدا به Google Gemini فرستاده می‌شود.', help:'راهنما ↗', project: 'پروژه ↗',
    api_key_missing: 'کلید Gemini را در تنظیمات وارد کن.', api_key_invalid: 'کلید Gemini معتبر نیست.', consent_required: 'اجازهٔ پردازش صدا را در تنظیمات تأیید کن.',
    gemini_socket_failed: 'اتصال مستقیم به Gemini برقرار نشد؛ پروکسی مرورگر را بررسی کن.', gemini_socket_closed: 'اتصال Gemini بسته شد.', gemini_socket_timeout: 'پاسخی از Gemini دریافت نشد.', gemini_token_failed: 'Google توکن کوتاه‌عمر صادر نکرد؛ کلید و اتصال را بررسی کن.', gemini_quota_exceeded: 'سهمیهٔ Gemini تمام شده است؛ کمی بعد دوباره امتحان کن.', groq_key_missing:'برای زمان‌بندی Whisper، کلید Groq را در تنظیمات وارد کن.', groq_consent_required:'برای حالت دقیق، اجازهٔ ارسال بازه‌های کوتاه صدا به Groq Whisper را در تنظیمات تأیید کن.', groq_permission_missing:'برای حالت دقیق، در تنظیمات دسترسی Chrome به Groq را فعال کن.', groq_auth_failed:'کلید Groq معتبر نیست.', groq_access_forbidden:'Chrome به Groq دسترسی ندارد؛ api.groq.com را از پروکسی سیستم یا مرورگر عبور بده.', groq_connection_failed:'اتصال Chrome به Groq برقرار نشد؛ پروکسی را بررسی کن.', groq_quota_exceeded:'سهمیهٔ Groq فعلاً تمام شده است.', capture_store_write_failed:'ذخیرهٔ محلی ضبط متوقف شد؛ فضای دیسک و دسترسی ذخیره‌سازی را بررسی کن.',
    active_tab_missing: 'تب فعالی پیدا نشد.', capture_failed: 'دریافت صدا از این تب ممکن نشد.', source_resume_failed:'ویدیوی تب منبع خودکار پخش نشد؛ پخش را یک‌بار دستی شروع کن و دوباره امتحان کن.', synchronized_player_unavailable: 'این تب امکان ساخت پلیر هماهنگ را نمی‌دهد؛ حالت داخل صفحه را انتخاب کن.', synchronized_player_failed: 'بافر ویدئو ساخته نشد؛ حالت داخل صفحه را امتحان کن.', downloads_permission_missing: 'برای ذخیرهٔ چهار خروجی، دسترسی Downloads لازم است.'
  },
  en: {
    updateReadyTitle: (v) => `Version ${v} is ready`, updateReadyBody: 'Update the extension to get the latest improvements.', updateNow: 'Update and restart', updatedTitle: (v) => `Updated to version ${v}`, updatedBody: 'See what changed.', whatsNew: 'What’s new ↗', dismiss: 'Dismiss', update_blocked_active: 'Stop the running translation before updating.', update_blocked_player: 'Close the synchronized player before updating.', update_not_ready: 'The new version has not finished downloading yet.',
    tagline: 'Translate this tab live', ready: 'Ready', connecting: 'Connecting…', connected: 'Live translation is active', error: 'Connection error',
    setupNeeded: 'Quick setup required', setupMessage: 'Add your Gemini key and explicitly confirm permission to send selected-tab audio to Google Gemini.', openSettings: 'Open settings',
    language: 'Target language', playbackMode: 'Playback', lowLatency: 'On this page', lowLatencyHelp: 'Fastest live audio and subtitle path', synchronized: 'Synchronized recorder & player', synchronizedHelp: 'Capture runs ahead; the independent player can seek and fullscreen', bestSync: 'Stable sync',
    start: 'Start', stop: 'Stop', startHint: 'Translate this tab', syncHint: 'Opens the synchronized player', stopHint: 'Stops capture and the session',
    yourOutput: 'Selected output', edit: 'Edit', selectedCount: (count) => `${count} enabled`, noOutput: 'No output is enabled',
    originalAudio: 'Original audio', dubbedAudio: 'Dubbed audio', sourceSubtitles: 'Source subtitles', translatedSubtitles: 'Translated subtitles',
    source: 'Source speech', translated: 'Live translation', waiting: 'Waiting for audio…', waitingTranslation: 'Translation appears here…',
    downloadReady: 'Four files were saved to Downloads.', privacyGoogle: 'After you press Start, selected-tab audio goes only to Google Gemini.', privacyPrecise: 'In precise mode, short selected-tab audio windows go directly to Groq Whisper; transcript text then goes to Google Gemini for translation and voice generation.', help:'Guide ↗', project: 'Project ↗',
    api_key_missing: 'Add your Gemini key in Settings.', api_key_invalid: 'The Gemini key is invalid.', consent_required: 'Confirm audio processing in Settings.',
    gemini_socket_failed: 'Could not connect to Gemini; check the browser proxy.', gemini_socket_closed: 'The Gemini connection closed.', gemini_socket_timeout: 'Gemini did not respond in time.', gemini_token_failed: 'Google could not issue a short-lived token; check the key and connection.', gemini_quota_exceeded: 'The Gemini quota is exhausted; try again shortly.', groq_key_missing:'Add a Groq key in Settings to use Whisper timing.', groq_consent_required:'Confirm permission for short audio windows to go to Groq Whisper in Settings.', groq_permission_missing:'Allow Chrome access to Groq in Settings to use precise mode.', groq_auth_failed:'The Groq key is invalid.', groq_access_forbidden:'Chrome cannot reach Groq; route api.groq.com through the browser or system proxy.', groq_connection_failed:'Chrome could not connect to Groq; check the proxy.', groq_quota_exceeded:'The Groq quota is temporarily exhausted.', capture_store_write_failed:'Local capture storage stopped; check available disk space and storage access.',
    active_tab_missing: 'No active tab was found.', capture_failed: 'Could not capture audio from this tab.', source_resume_failed:'The source video could not resume automatically. Play it once, then try again.', synchronized_player_unavailable: 'This tab cannot provide synchronized video; use on-page mode.', synchronized_player_failed: 'The video buffer could not start; try on-page mode.', downloads_permission_missing: 'Downloads access is required to save four outputs.'
  },
  'zh-Hans': {
    updateReadyTitle: (v) => `版本 ${v} 已就绪`, updateReadyBody: '更新扩展以获得最新改进。', updateNow: '更新并重新启动', updatedTitle: (v) => `已更新到版本 ${v}`, updatedBody: '查看更新内容。', whatsNew: '更新内容 ↗', dismiss: '关闭', update_blocked_active: '更新前请先停止正在运行的翻译。', update_blocked_player: '更新前请先关闭同步播放器。', update_not_ready: '新版本尚未下载完成。',
    tagline: '实时翻译当前标签页', ready: '准备就绪', connecting: '连接中…', connected: '实时翻译已开启', error: '连接出错',
    setupNeeded: '需要简单设置', setupMessage: '请填入 Gemini 密钥,并明确确认允许将所选标签页的音频发送到 Google Gemini。', openSettings: '打开设置',
    language: '目标语言', playbackMode: '播放方式', lowLatency: '在本页', lowLatencyHelp: '最快的实时音频与字幕方案', synchronized: '同步录制器与播放器', synchronizedHelp: '录制会先行;独立播放器可跳转和全屏', bestSync: '稳定同步',
    start: '开始翻译', stop: '停止翻译', startHint: '将会翻译本标签页的音频', syncHint: '同步录制器与播放器会在新标签页打开', stopHint: '停止本次录制与会话',
    yourOutput: '已选输出', edit: '编辑', selectedCount: (count) => `${count} 项已启用`, noOutput: '未启用任何输出',
    originalAudio: '原始音频', dubbedAudio: '配音', sourceSubtitles: '原文字幕', translatedSubtitles: '译文字幕',
    source: '原话', translated: '实时翻译', waiting: '等待音频…', waitingTranslation: '翻译内容显示于此…',
    downloadReady: '四个文件已保存到下载目录。', privacyGoogle: '按下"开始"后,所选标签页的音频只会发送到 Google Gemini。', privacyPrecise: '在精准模式下,所选标签页的短音频片段会直接发送到 Groq Whisper;随后文本会发送到 Google Gemini 进行翻译和配音。', help:'指南 ↗', project: '项目 ↗',
    api_key_missing: '请在设置中填入 Gemini 密钥。', api_key_invalid: 'Gemini 密钥无效。', consent_required: '请在设置中确认音频处理授权。',
    gemini_socket_failed: '无法连接到 Gemini;请检查浏览器代理。', gemini_socket_closed: 'Gemini 连接已关闭。', gemini_socket_timeout: 'Gemini 未在规定时间内响应。', gemini_token_failed: 'Google 无法签发短期令牌;请检查密钥和网络。', gemini_quota_exceeded: 'Gemini 配额已耗尽;请稍后再试。', groq_key_missing:'请在设置中填入 Groq 密钥以使用 Whisper 计时。', groq_consent_required:'请在设置中确认允许将短音频片段发送到 Groq Whisper。', groq_permission_missing:'请在设置中允许 Chrome 访问 Groq 以使用精准模式。', groq_auth_failed:'Groq 密钥无效。', groq_access_forbidden:'Chrome 无法访问 Groq;请让 api.groq.com 通过浏览器或系统代理。', groq_connection_failed:'Chrome 无法连接到 Groq;请检查代理。', groq_quota_exceeded:'Groq 配额暂时已耗尽。', capture_store_write_failed:'本地录制存储已停止;请检查可用磁盘空间和存储权限。',
    active_tab_missing: '未找到活动标签页。', capture_failed: '无法从此标签页捕获音频。', source_resume_failed:'源视频无法自动恢复播放。请手动播放一次后重试。', synchronized_player_unavailable: '此标签页无法提供同步视频;请使用页面内模式。', synchronized_player_failed: '视频缓冲无法启动;请尝试页面内模式。', downloads_permission_missing: '保存四路输出需要下载权限。'
  }
};
function t(key) { return copy[settings.locale]?.[key] ?? copy.en[key] ?? key; }
function send(message) { return chrome.runtime.sendMessage(message); }

/* Persist whole settings, throttled 60ms; live-update running session. */
let writeTimer = null;
let lastFlush = 0;
let settingsLoaded = false;
function flushWrites() {
  if (!settingsLoaded) return;
  clearTimeout(writeTimer); writeTimer = null; lastFlush = Date.now();
  chrome.storage.local.set({settings});
  if (isActive) send({type: 'audio', config: settings}).catch(() => {});
}
function scheduleWrite() {
  const now = Date.now();
  if (now - lastFlush >= 60) flushWrites();
  else { clearTimeout(writeTimer); writeTimer = setTimeout(flushWrites, 60); }
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flushWrites(); });

/* Undo toast (caption style + source-subtitle flag) */
let undoSnapshot = null;
let undoTimer = null;
function showUndo(text, fullSettings = null) {
  undoSnapshot = {
    fullSettings: fullSettings ? JSON.parse(JSON.stringify(fullSettings)) : null,
    captionStyle: {...cs()},
    captionPreset: settings.captionPreset,
    hold: settings.subtitleHoldSeconds,
    onSource: settings.onPageOutput?.sourceSubtitlesEnabled,
    syncSource: settings.synchronizedOutput?.sourceSubtitlesEnabled
  };
  $('#toastText').textContent = text;
  $('#toast').style.display = 'flex';
  clearTimeout(undoTimer);
  undoTimer = setTimeout(() => { $('#toast').style.display = 'none'; }, 10000);
}
$('#undoBtn').addEventListener('click', () => {
  if (!undoSnapshot) return;
  if (undoSnapshot.fullSettings) {
    settings = normalizeSettings(undoSnapshot.fullSettings);
    undoSnapshot = null;
    $('#toast').style.display = 'none';
    flushWrites();
    renderSettings();
    showCaptionValues();
    return;
  }
  settings.captionStyle = {...undoSnapshot.captionStyle};
  settings.captionPreset = undoSnapshot.captionPreset;
  settings.subtitleHoldSeconds = undoSnapshot.hold;
  settings = updateOutputMix(settings, 'low-latency', {sourceSubtitlesEnabled: undoSnapshot.onSource});
  settings = updateOutputMix(settings, 'synchronized', {sourceSubtitlesEnabled: undoSnapshot.syncSource});
  undoSnapshot = null;
  $('#toast').style.display = 'none';
  flushWrites();
  renderSettings();
  showCaptionValues();
});

function translate() {
  settings.locale = 'en'; // popup UI is English-only
  const locale = settings.locale;
  document.documentElement.lang = locale;
  document.documentElement.dir = locale === 'fa' ? 'rtl' : 'ltr';
  document.querySelectorAll('[data-i18n]').forEach((node) => { node.textContent = t(node.dataset.i18n); });
  document.querySelectorAll('[data-i18n-aria]').forEach((node) => { node.setAttribute('aria-label', t(node.dataset.i18nAria)); });
  $('#helpLink').href = `https://github.com/msmahdinejad/avorythm/blob/main/docs/HELP${locale === 'fa' ? '.fa' : locale === 'zh-Hans' ? '.zh-CN' : ''}.md`;
}
function languageName(code) {
  try {
    const names = new Intl.DisplayNames([settings.locale], {type: 'language'});
    return `${names.of(code) || names.of(code.split('-')[0]) || code} · ${code}`;
  } catch { return code; }
}
function fillLanguages() {
  if (!bootstrap) return;
  $('#targetLanguage').replaceChildren(...bootstrap.languages.map((code) => {
    const option = document.createElement('option');
    option.value = code;
    option.textContent = languageName(code);
    option.selected = code === settings.targetLanguage;
    return option;
  }));
}
function setupError() {
  if (!bootstrap?.api_key_set) return 'api_key_missing';
  if (settings.consentVersion !== CONSENT_VERSION) return 'consent_required';
  return groqReadinessError(settings, bootstrap);
}

/* Output chips — 4, tappable, bound to active mode's mix */
const OUTPUT_CHIPS = [
  ['originalAudioEnabled', 'Original audio'],
  ['dubAudioEnabled', 'Dubbed audio'],
  ['sourceSubtitlesEnabled', 'Original captions'],
  ['translatedSubtitlesEnabled', 'Output captions']
];
function renderChips() {
  const mix = outputMix(settings, settings.playbackMode);
  const onCount = OUTPUT_CHIPS.filter(([k]) => mix[k]).length;
  $('#outputCount').textContent = onCount + ' on';
  $('#outputChips').replaceChildren(...OUTPUT_CHIPS.map(([key, label]) => {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'output-chip' + (mix[key] ? ' on' : '');
    chip.textContent = label;
    chip.setAttribute('aria-pressed', String(Boolean(mix[key])));
    chip.addEventListener('click', () => {
      settings = updateOutputMix(settings, settings.playbackMode, {[key]: !outputMix(settings, settings.playbackMode)[key]});
      scheduleWrite();
      renderChips();
      syncLang();
      updatePreview();
    });
    return chip;
  }));
}

function perfectionOn() {
  return settings.playbackMode === 'synchronized'
    && settings.syncCaptionEngine === 'whisper'
    && Number(settings.syncBufferSeconds) >= 60
    && settings.syncVoiceModel === 'gemini-3.8-flash-tts'
    && !outputMix(settings, 'synchronized').sourceSubtitlesEnabled
    && outputMix(settings, 'synchronized').translatedSubtitlesEnabled;
}
function renderBufferChips() {
  document.querySelectorAll('#bufferChips .buffer-chip').forEach((chip) => {
    const on = Number(chip.dataset.buffer) === Number(settings.syncBufferSeconds);
    chip.classList.toggle('on', on);
    chip.setAttribute('aria-pressed', String(on));
    chip.disabled = isActive;
  });
}
document.querySelectorAll('#bufferChips .buffer-chip').forEach((chip) => {
  chip.addEventListener('click', () => {
    if (isActive || !settingsLoaded) return;
    settings = {...settings, syncBufferSeconds: Number(chip.dataset.buffer)};
    flushWrites();
    renderSettings();
  });
});
function renderPerfection() {
  const btn = $('#perfectionButton');
  if (!btn) return;
  const on = perfectionOn();
  btn.classList.toggle('on', on);
  btn.setAttribute('aria-pressed', String(on));
  btn.disabled = isActive;
  $('#perfectionTitle').textContent = on ? '✓ Perfection' : 'Perfection';
  renderBufferChips();
}
$('#perfectionButton').addEventListener('click', () => {
  if (isActive || !settingsLoaded) return;
  showUndo('Perfection mode on', settings);
  settings = {
    ...settings,
    playbackMode: 'synchronized',
    syncCaptionEngine: 'whisper',
    syncBufferSeconds: 60,
    syncVoiceModel: 'gemini-3.8-flash-tts',
    captionStyle: {...settings.captionStyle, delayMs: -750}
  };
  settings = updateOutputMix(settings, 'synchronized', {sourceSubtitlesEnabled: false, translatedSubtitlesEnabled: true});
  flushWrites();
  renderSettings(); // setup notice shows Groq key/consent/permission reason if missing
  showCaptionValues();
});

/* Quick setup — one click: perfection settings + both consents + remember-key
   on + Groq host permission. Only API keys themselves can't be auto-filled. */
function quickSetupLeft() {
  const left = [];
  if (!bootstrap?.api_key_set) left.push('Gemini API key');
  if (!bootstrap?.groq_api_key_set) left.push('Groq API key');
  if (!bootstrap?.groq_permission_granted) left.push('Groq permission');
  return left;
}
function renderQuickSetup() {
  const el = $('#quickSetupStatus');
  if (!el || !bootstrap) return;
  const done = perfectionOn() && settings.consentVersion === CONSENT_VERSION
    && settings.groqAudioConsentVersion === GROQ_AUDIO_CONSENT_VERSION;
  const left = quickSetupLeft();
  el.textContent = !done ? ''
    : left.length ? `Add in Settings: ${left.join(', ')}`
    : '✓ Ready';
  $('#quickSetupButton').disabled = isActive;
  $('#quickRow').hidden = done && !left.length;
}
$('#quickSetupButton').addEventListener('click', async () => {
  if (isActive || !settingsLoaded) return;
  showUndo('Quick setup applied', settings);
  settings = {
    ...settings,
    playbackMode: 'synchronized',
    syncCaptionEngine: 'whisper',
    syncBufferSeconds: Math.max(60, Number(settings.syncBufferSeconds) || 60),
    syncVoiceModel: 'gemini-3.8-flash-tts',
    consentVersion: CONSENT_VERSION,
    groqAudioConsentVersion: GROQ_AUDIO_CONSENT_VERSION,
    captionStyle: {...settings.captionStyle, delayMs: -750}
    // targetLanguage untouched: last chosen output language stays
  };
  settings = updateOutputMix(settings, 'synchronized', {sourceSubtitlesEnabled: false, translatedSubtitlesEnabled: true});
  flushWrites();
  // Remember keys on this device by default (both providers).
  for (const provider of ['gemini', 'groq']) {
    try { await send({type: 'set-key-persistence', provider, remember: true}); } catch { /* key may not exist yet */ }
  }
  // Groq host permission (needs this user gesture).
  try {
    const granted = await chrome.permissions.request({origins: ['https://api.groq.com/*']});
    if (bootstrap) bootstrap.groq_permission_granted = granted;
  } catch { /* denied: status line reports it */ }
  try {
    const response = await send({type: 'bootstrap'});
    if (response?.ok) bootstrap = response.data;
  } catch { /* keep previous bootstrap */ }
  renderSettings();
  showCaptionValues();
  renderQuickSetup();
});

function renderSettings() {
  translate();
  renderPerfection();
  renderQuickSetup();
  fillLanguages();
  document.querySelectorAll('#modeSegmented button').forEach((b) =>
    b.classList.toggle('active', b.dataset.mode === settings.playbackMode));
  $('#bufferBlock').hidden = settings.playbackMode !== 'synchronized';
  $('#modeHelp').textContent = settings.playbackMode === 'synchronized'
    ? 'Captions land at the exact moment. Opens a separate player.'
    : 'Captions over the video on this page. Fastest start.';
  $('#actionHint').textContent = t(settings.playbackMode === 'synchronized' ? 'syncHint' : 'startHint');
  renderChips();
  const readinessError = setupError();
  $('#setupNotice').hidden = !readinessError;
  $('#setupMessage').textContent = readinessError ? t(readinessError) : t('setupMessage');
  $('#toggleButton').disabled = Boolean(readinessError);
  $('#privacyText').textContent = t(usesGroqAudio(settings) ? 'privacyPrecise' : 'privacyGoogle');
  renderUpdate();
  $('#languageBadge').textContent = `AUTO → ${settings.targetLanguage.toUpperCase()}`;
  syncLang();
}
function showError(message) {
  const box = $('#errorMessage');
  box.textContent = message ? (t(message) || message) : '';
  box.hidden = !message;
}
function renderUpdate() {
  const box = $('#updateNotice');
  const pending = updateInfo?.pending;
  const whatsNew = updateInfo?.whatsNew;
  box.hidden = !pending && !whatsNew;
  if (box.hidden) return;
  $('#updateTitle').textContent = pending ? t('updateReadyTitle')(pending.version) : t('updatedTitle')(whatsNew.version);
  $('#updateMessage').textContent = pending ? (updateInfo.blocked ? t(updateInfo.blocked) : t('updateReadyBody')) : t('updatedBody');
  $('#updateButton').hidden = !pending;
  $('#updateButton').textContent = t('updateNow');
  $('#updateButton').disabled = Boolean(updateInfo?.blocked);
  $('#whatsNewLink').hidden = Boolean(pending);
  $('#dismissUpdate').hidden = Boolean(pending);
}
async function refreshUpdate(check = false) {
  try {
    if (check) await send({type: 'check-update'});
    const response = await send({type: 'update-status'});
    if (response?.ok) updateInfo = {...response, playerOpen: response.blocked === 'update_blocked_player'};
  } catch { /* optional */ }
  renderUpdate();
}
function renderState(state) {
  isActive = Boolean(state.active);
  const status = state.status === 'connected' ? 'connected' : state.status === 'connecting' ? 'connecting' : state.status === 'error' ? 'error' : 'ready';
  $('#statusText').textContent = state.error ? t(state.error) : t(status);
  $('#statusDot').className = `status-dot ${isActive ? 'active' : ''} ${status}`;
  $('#toggleButton').classList.toggle('stopping', isActive);
  $('#toggleButton .action-icon').textContent = isActive ? '■' : '▶';
  $('#toggleButton b').textContent = t(isActive ? 'stop' : 'start');
  $('#actionHint').textContent = t(isActive ? 'stopHint' : settings.playbackMode === 'synchronized' ? 'syncHint' : 'startHint');
  $('#toggleButton').disabled = !isActive && Boolean(setupError());
  $('#targetLanguage').disabled = isActive;
  document.querySelectorAll('#modeSegmented button').forEach((b) => { b.disabled = isActive; });
  renderPerfection();
  $('#languageBadge').textContent = `${(state.sourceLanguage || 'AUTO').toUpperCase()} → ${settings.targetLanguage.toUpperCase()}`;
  $('#downloadReady').hidden = !state.recordingReady;
  showError(state.error || '');
  if (updateInfo) {
    const blocked = isActive ? 'update_blocked_active' : updateInfo.playerOpen ? 'update_blocked_player' : '';
    if (updateInfo.blocked !== blocked) { updateInfo.blocked = blocked; renderUpdate(); }
  }
}
async function refresh() {
  const response = await send({type: 'state'});
  if (response?.ok) renderState(response.state);
}
async function openSettings() { await chrome.runtime.openOptionsPage(); }
async function openSession() {
  const url = chrome.runtime.getURL('session.html');
  const open = await chrome.tabs.query({url: `${url}*`}).catch(() => []);
  if (open[0]?.id) {
    await chrome.tabs.update(open[0].id, {active: true});
    if (open[0].windowId) await chrome.windows.update(open[0].windowId, {focused: true}).catch(() => {});
  } else {
    await chrome.tabs.create({url});
  }
  window.close();
}

/* ---------- Caption preview helpers ---------- */
function hexToRgba(hex, alpha) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
  if (!m) return `rgba(0,0,0,${alpha})`;
  const n = parseInt(m[1], 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${alpha})`;
}
function edgeShadow(style, color) {
  const c = color || '#000000';
  switch (style) {
    case 'none': return 'none';
    case 'shadow': return `0 2px 5px ${hexToRgba(c, .9)}`;
    case 'strong': return `-2px -2px 0 ${c},2px -2px 0 ${c},-2px 2px 0 ${c},2px 2px 0 ${c},0 3px 6px ${hexToRgba(c, .95)}`;
    case 'raised': return `0 -2px 0 ${hexToRgba(c, .85)},0 2px 4px ${hexToRgba(c, .6)}`;
    case 'depressed': return `0 2px 0 ${hexToRgba(c, .85)},0 -1px 3px ${hexToRgba(c, .6)}`;
    default: return `-1px -1px 0 ${c},1px -1px 0 ${c},-1px 1px 0 ${c},1px 1px 0 ${c},0 2px 5px ${hexToRgba(c, .9)}`;
  }
}
const FONTS = {
  system: 'system-ui,-apple-system,"Segoe UI",Roboto,sans-serif',
  bold: '"Arial Black",Arial,sans-serif',
  serif: 'Georgia,"Times New Roman",serif',
  rounded: '"Comic Sans MS","Chalkboard SE","Segoe UI",sans-serif',
  mono: 'ui-monospace,Menlo,Consolas,monospace',
  trebuchet: '"Trebuchet MS","Segoe UI",sans-serif'
};
function showSourceOn() { return Boolean(outputMix(settings, settings.playbackMode).sourceSubtitlesEnabled); }
function styleSample(el, size, weight, opacity) {
  const c = cs();
  el.style.fontSize = size + 'px';
  el.style.fontWeight = weight;
  el.style.lineHeight = c.lineHeight;
  el.style.color = c.textColor;
  el.style.opacity = opacity / 100;
  el.style.textShadow = edgeShadow(c.outline, c.outlineColor);
  el.style.fontFamily = FONTS[c.fontFamily] || FONTS.system;
  el.style.textAlign = c.align;
  el.style.textTransform = c.uppercase ? 'uppercase' : 'none';
}
function syncLang() {
  const both = showSourceOn();
  $('#langOutput').classList.toggle('active', !both);
  $('#langBoth').classList.toggle('active', both);
  for (const id of ['rowSourceSize', 'rowSourceOrder', 'rowSourceOpacity']) {
    document.getElementById(id)?.classList.toggle('dim', !both);
  }
}
function setSourceSubtitles(on) {
  settings = updateOutputMix(settings, 'low-latency', {sourceSubtitlesEnabled: on, ...(on ? {translatedSubtitlesEnabled: true} : {})});
  settings = updateOutputMix(settings, 'synchronized', {sourceSubtitlesEnabled: on, ...(on ? {translatedSubtitlesEnabled: true} : {})});
  scheduleWrite();
  renderChips();
  syncLang();
  updatePreview();
  markRestores();
}
$('#langOutput').addEventListener('click', () => setSourceSubtitles(false));
$('#langBoth').addEventListener('click', () => setSourceSubtitles(true));

function updatePreview() {
  const c = cs();
  const src = $('#previewSource');
  const tr = $('#previewText');
  const chip = $('#previewBox');
  chip.style.background = hexToRgba(c.bgColor, c.bgOpacity / 100);
  chip.style.padding = `2px ${c.bgPadding}px`;
  chip.style.borderRadius = c.bgRadius + 'px';
  chip.style.maxWidth = Math.max(30, Math.min(94, c.width / 12)) + '%';
  styleSample(tr, Math.max(11, Math.min(26, c.textSize * 0.62)), c.fontWeight, c.textOpacity);
  styleSample(src, Math.max(9, Math.min(20, c.sourceSize * 0.62)), 500, c.sourceOpacity);
  src.style.display = showSourceOn() ? 'block' : 'none';
  if (c.sourceOrder === 'source-bottom') chip.append(src); else chip.prepend(src);
  const warn = $('#warn');
  const dark = /^#([0-9a-f]{6})$/i.test(c.textColor) && parseInt(c.textColor.slice(1), 16) < 0x444444;
  if (dark && c.bgOpacity === 0 && c.outline === 'none') {
    warn.textContent = 'Dark text with no outline or background will be invisible. Turn one on.';
    warn.style.display = 'block';
  } else warn.style.display = 'none';
  markSwatches();
  markRestores();
  syncChip(false);
}

/* ---------- Presets ---------- */
let stylesExpanded = false;
function buildPresetGrid() {
  const grid = $('#presetGrid');
  grid.replaceChildren();
  PRESETS.forEach((preset, i) => {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'preset';
    card.dataset.preset = preset.id;
    card.title = preset.full;
    card.setAttribute('aria-label', preset.full);
    card.hidden = false;
    card.innerHTML = `<span class="tick">✓</span><span class="stageMini"><span class="aa">Aa</span></span><span class="name"></span>`;
    card.querySelector('.name').textContent = preset.label;
    const aa = card.querySelector('.aa');
    const s = {...DEFAULT_CS, ...preset.style};
    aa.style.background = hexToRgba(s.bgColor, s.bgOpacity / 100);
    aa.style.color = s.textColor;
    aa.style.fontWeight = s.fontWeight;
    aa.style.fontSize = Math.max(13, Math.min(23, s.textSize * 0.85)) + 'px';
    aa.style.textShadow = edgeShadow(s.outline, s.outlineColor);
    aa.style.fontFamily = FONTS[s.fontFamily] || FONTS.system;
    aa.style.textTransform = s.uppercase ? 'uppercase' : 'none';
    aa.style.opacity = (s.textOpacity ?? 100) / 100;
    aa.style.padding = `1px ${Math.max(2, Math.round((s.bgPadding ?? 12) / 2))}px`;
    aa.style.borderRadius = Math.min(12, s.bgRadius ?? 6) + 'px';
    card.addEventListener('click', () => {
      showUndo(preset.full + ' applied');
      /* Full look, no residue: look fields the preset omits go to default. */
      for (const k of LOOK_FIELDS) cs()[k] = k in preset.style ? preset.style[k] : DEFAULT_CS[k];
      settings.captionPreset = preset.id;
      scheduleWrite();
      showCaptionValues();
    });
    grid.appendChild(card);
  });
  const custom = document.createElement('div');
  custom.className = 'preset customTile';
  custom.id = 'customTile';
  custom.hidden = false;
  custom.innerHTML = `<span class="tick">✓</span><span class="stageMini"><span class="aa" id="customAa">Aa</span></span><span class="name">Custom</span>`;
  grid.appendChild(custom);
  $('#moreStyles').hidden = true; // horizontal scroll shows every style
}
$('#moreStyles').addEventListener('click', () => { stylesExpanded = !stylesExpanded; buildPresetGrid(); markActivePreset(); });
function markActivePreset() {
  const c = cs();
  let activeName = null;
  let activeId = null;
  for (const card of document.querySelectorAll('#presetGrid [data-preset]')) {
    const preset = PRESETS.find((p) => p.id === card.dataset.preset);
    /* Compare the whole look (preset value or default), so tweaking any
       look field — opacity, padding, radius included — drops to Custom. */
    const match = preset && LOOK_FIELDS.every((k) => {
      const v = k in preset.style ? preset.style[k] : DEFAULT_CS[k];
      return typeof v === 'number' ? Math.abs(Number(c[k]) - v) < 1e-9
        : String(c[k]).toLowerCase() === String(v).toLowerCase();
    });
    card.classList.toggle('active', Boolean(match));
    if (match && !activeName) { activeName = preset.full; activeId = preset.id; }
  }
  settings.captionPreset = activeId || 'custom';
  const hiddenActive = [...document.querySelectorAll('#presetGrid [data-preset].active')].some((c) => c.hidden);
  if (hiddenActive && !stylesExpanded) { stylesExpanded = true; buildPresetGrid(); return markActivePreset(); }
  document.getElementById('customTile')?.classList.toggle('active', !activeName);
  $('#presetStatus').textContent = activeName || 'Custom style';
  const aa = document.getElementById('customAa');
  if (aa) {
    aa.style.background = hexToRgba(c.bgColor, c.bgOpacity / 100);
    aa.style.color = c.textColor;
    aa.style.fontWeight = c.fontWeight;
    aa.style.fontSize = Math.max(13, Math.min(23, c.textSize * 0.85)) + 'px';
    aa.style.textShadow = edgeShadow(c.outline, c.outlineColor);
    aa.style.fontFamily = FONTS[c.fontFamily] || FONTS.system;
    aa.style.textTransform = c.uppercase ? 'uppercase' : 'none';
    aa.style.opacity = c.textOpacity / 100;
    aa.style.padding = `1px ${Math.max(2, Math.round(c.bgPadding / 2))}px`;
    aa.style.borderRadius = Math.min(12, c.bgRadius) + 'px';
  }
}

/* ---------- Stage (16:9 drag-to-place) ---------- */
const stage = $('#stage');
const previewVideo = $('#previewVideo');
if (previewVideo) {
  previewVideo.addEventListener('error', () => previewVideo.remove(), true);
  previewVideo.play?.().catch(() => {});
}
const chipEl = $('#previewBox');
const posLabel = $('#posLabel');
const guidesV = [...stage.querySelectorAll('.guide.v')];
const guidesH = [...stage.querySelectorAll('.guide.h')];
const SNAP_X = [1 / 3, 0.5, 2 / 3];
const SNAP_Y = [1 / 3, 0.5, 2 / 3];
const PRESET_POS = {
  'auto-video': [0.5, 0.84], 'bottom-center': [0.5, 0.84],
  'bottom-left': [0.18, 0.84], 'bottom-right': [0.82, 0.84],
  'top-center': [0.5, 0.16], 'top-left': [0.18, 0.16], 'top-right': [0.82, 0.16]
};
let stageDrag = null;
function validFrac(v, fallback) { return (typeof v === 'number' && Number.isFinite(v)) ? Math.max(0, Math.min(1, v)) : fallback; }
function chipFrac() {
  const c = cs();
  if (c.position === 'video-relative' || c.position === 'custom') return [validFrac(c.posFracX, 0.5), validFrac(c.posFracY, 0.92)];
  return PRESET_POS[c.position] || [0.5, 0.92];
}
function zoneName(cx, cy) {
  const x = cx < 0.38 ? 'Left' : cx > 0.62 ? 'Right' : 'Center';
  const y = cy < 0.3 ? 'Top' : cy > 0.7 ? 'Bottom' : 'Middle';
  return y + ' · ' + x;
}
function renderChip(cx, cy) {
  chipEl.style.left = (cx * 100) + '%';
  chipEl.style.top = (cy * 100) + '%';
  posLabel.textContent = zoneName(cx, cy) + ' · ' + Math.round(cx * 100) + '% / ' + Math.round(cy * 100) + '%';
}
function clampChip(cx, cy) {
  const r = stage.getBoundingClientRect();
  if (!r.width || !r.height) return [cx, cy];
  const hw = Math.min(0.5, chipEl.offsetWidth / 2 / r.width);
  const hh = Math.min(0.5, chipEl.offsetHeight / r.height);
  return [Math.max(hw, Math.min(1 - hw, cx)), Math.max(hh, Math.min(1 - hh, cy))];
}
function syncChip(animate = true) {
  if (stageDrag) return;
  const [cx, cy] = clampChip(...chipFrac());
  chipEl.style.transition = animate ? 'left .25s ease, top .25s ease' : 'none';
  renderChip(cx, cy);
}
function setRelPos(cx, cy) {
  [cx, cy] = clampChip(cx, cy);
  renderChip(cx, cy);
  const round = (v) => Math.round(v * 10000) / 10000;
  Object.assign(cs(), {position: 'video-relative', posFracX: round(cx), posFracY: round(cy)});
  $('#position').value = 'video-relative';
  scheduleWrite();
  markRestores();
}
function snapVal(v, targets, stagePx) {
  for (const t of targets) if (Math.abs(v - t) * stagePx <= 7) return {v: t, hit: t};
  return {v, hit: null};
}
stage.addEventListener('pointerdown', (e) => {
  if (!e.isPrimary || e.button !== 0) return;
  const r = stage.getBoundingClientRect();
  const onChip = chipEl.contains(e.target) || e.target === chipEl;
  const [cx, cy] = chipFrac();
  stageDrag = {id: e.pointerId, rect: r,
    grabDX: onChip ? cx - (e.clientX - r.left) / r.width : 0,
    grabDY: onChip ? cy - (e.clientY - r.top) / r.height : 0};
  stage.setPointerCapture(e.pointerId);
  stage.classList.add('dragging');
  chipEl.style.transition = 'none';
  e.preventDefault();
  applyStageDrag(e);
});
function applyStageDrag(e) {
  const r = stageDrag.rect;
  const sx = snapVal((e.clientX - r.left) / r.width + stageDrag.grabDX, SNAP_X, r.width);
  const sy = snapVal((e.clientY - r.top) / r.height + stageDrag.grabDY, SNAP_Y, r.height);
  guidesV.forEach((g, i) => g.classList.toggle('on', SNAP_X[i] === sx.hit));
  guidesH.forEach((g, i) => g.classList.toggle('on', SNAP_Y[i] === sy.hit));
  setRelPos(sx.v, sy.v);
}
stage.addEventListener('pointermove', (e) => {
  if (!stageDrag || e.pointerId !== stageDrag.id) return;
  if (!e.buttons) return endStageDrag(e);
  applyStageDrag(e);
});
function endStageDrag(e) {
  if (!stageDrag || e.pointerId !== stageDrag.id) return;
  stageDrag = null;
  stage.classList.remove('dragging');
  guidesV.concat(guidesH).forEach((g) => g.classList.remove('on'));
  flushWrites();
}
stage.addEventListener('pointerup', endStageDrag);
stage.addEventListener('pointercancel', endStageDrag);
stage.addEventListener('dblclick', () => resetPosition());
chipEl.addEventListener('keydown', (e) => {
  const step = e.shiftKey ? 0.05 : 0.01;
  const moves = {ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step]};
  if (e.key === 'Home') { setRelPos(0.5, 0.92); e.preventDefault(); return; }
  const m = moves[e.key];
  if (!m) return;
  e.preventDefault();
  const [cx, cy] = chipFrac();
  setRelPos(cx + m[0], cy + m[1]);
});
function resetPosition() {
  Object.assign(cs(), {position: 'auto-video', posFracX: null, posFracY: null, posLeft: null, posTop: null});
  $('#position').value = 'auto-video';
  scheduleWrite();
  syncChip();
  markRestores();
}
$('#resetPos').addEventListener('click', resetPosition);
const SCENES = ['scene-day', 'scene-night', 'scene-busy'];
const SCENE_NAMES = ['Day scene', 'Night scene', 'Colorful scene'];
let sceneIdx = 0;
$('#sceneBtn').addEventListener('click', () => {
  sceneIdx = (sceneIdx + 1) % SCENES.length;
  stage.className = 'stage ' + SCENES[sceneIdx] + (stageDrag ? ' dragging' : '');
  $('#sceneBtn').textContent = SCENE_NAMES[sceneIdx];
});
const holdEl = $('#holdMs');
function syncHold() { holdEl.value = settings.subtitleHoldSeconds ?? 6; setFill(holdEl); $('#holdMsVal').textContent = holdEl.value + 's'; }
holdEl.addEventListener('input', () => { settings.subtitleHoldSeconds = Number(holdEl.value); setFill(holdEl); $('#holdMsVal').textContent = holdEl.value + 's'; scheduleWrite(); markRestores(); });
let demoTimers = [];
$('#demoBtn').addEventListener('click', () => {
  demoTimers.forEach(clearTimeout);
  demoTimers = [];
  const c = cs();
  const tr = $('#previewText');
  const lines = ['Output line appears here.', 'That ramen was delicious!', 'Third line, same clean look.'];
  tr.style.opacity = '0';
  lines.forEach((line, i) => {
    demoTimers.push(setTimeout(() => {
      tr.textContent = line;
      tr.style.transition = c.fade ? 'opacity .18s ease' : 'none';
      tr.style.opacity = String(c.textOpacity / 100);
      demoTimers.push(setTimeout(() => { tr.style.opacity = '0'; }, 1600 + Math.min(2000, (settings.subtitleHoldSeconds||6)*200)));
    }, Math.max(0, i * 2400 + c.delayMs)));
  });
  demoTimers.push(setTimeout(() => {
    tr.textContent = 'Output line appears here';
    tr.style.opacity = String(c.textOpacity / 100);
  }, Math.max(0, lines.length * 2400 + c.delayMs + 400)));
});

/* ---------- Caption fields, swatches, restore ---------- */
function setFill(el) {
  if (el.type !== 'range') return;
  el.style.setProperty('--fill', ((el.value - el.min) / (el.max - el.min) * 100) + '%');
}
function showCaptionValues() {
  const c = cs();
  for (const key of CS_FIELDS) {
    const el = document.getElementById(key);
    if (!el) continue;
    if (el.type === 'checkbox') el.checked = Boolean(c[key]); else el.value = c[key];
    setFill(el);
    const label = document.getElementById(key + 'Val');
    if (label && CS_LABELS[key]) label.textContent = CS_LABELS[key](c[key]);
  }
  syncHold();
  updatePreview();
  markActivePreset();
  markRestores();
  markSwatches();
  syncChip();
}
for (const key of CS_FIELDS) {
  const el = document.getElementById(key);
  if (!el) continue;
  el.addEventListener('input', () => {
    const value = el.type === 'checkbox' ? el.checked : CS_NUMERIC.includes(key) ? Number(el.value) : el.value;
    cs()[key] = value;
    settings.captionPreset = 'custom';
    setFill(el);
    const label = document.getElementById(key + 'Val');
    if (label && CS_LABELS[key]) label.textContent = CS_LABELS[key](value);
    scheduleWrite();
    updatePreview();
    markActivePreset();
    markRestores();
    if (key === 'position') syncChip();
  });
}
const SWATCHES = [['#ffffff', 'White'], ['#ffe600', 'Yellow'], ['#00e5ff', 'Cyan'], ['#69f0ae', 'Green'],
  ['#ff80ab', 'Pink'], ['#ff5252', 'Red'], ['#82b1ff', 'Blue'], ['#000000', 'Black']];
for (const [color, name] of SWATCHES) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'swatch';
  b.style.background = color;
  b.title = name;
  b.setAttribute('aria-label', name);
  b.dataset.color = color;
  b.addEventListener('click', () => {
    $('#textColor').value = color;
    cs().textColor = color;
    settings.captionPreset = 'custom';
    scheduleWrite();
    updatePreview();
    markActivePreset();
  });
  $('#swatches').appendChild(b);
}
function markSwatches() {
  for (const b of $('#swatches').children) b.classList.toggle('sel', b.dataset.color === cs().textColor);
}
function isAtDefault(key) {
  const c = cs();
  if (key === 'position') return c.position === 'auto-video' && !c.posFracX && !c.posFracY;
  if (key === 'showSource') return !showSourceOn();
  if (key === 'holdMs') return (settings.subtitleHoldSeconds ?? 6) === 6;
  const a = c[key], b = DEFAULT_CS[key];
  if (typeof a === 'number' && typeof b === 'number') return Math.abs(a - b) < 1e-9;
  return String(a).toLowerCase() === String(b).toLowerCase();
}
function resetOption(key) {
  if (isAtDefault(key)) return;
  const el = document.getElementById(key);
  const label = key === 'showSource' ? 'Output only'
    : el?.closest('.row')?.querySelector('label')?.textContent || key;
  showUndo(label + ' reset to default');
  if (key === 'position') resetPosition();
  else if (key === 'showSource') setSourceSubtitles(false);
  else if (key === 'holdMs') { settings.subtitleHoldSeconds = 6; scheduleWrite(); }
  else { cs()[key] = DEFAULT_CS[key]; scheduleWrite(); }
  flushWrites();
  showCaptionValues();
}
for (const key of [...CS_FIELDS, 'showSource', 'holdMs']) {
  const row = key === 'showSource' ? $('#langSegmented') : document.getElementById(key)?.closest('.row');
  if (!row) continue;
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'restoreBtn';
  btn.dataset.resetFor = key;
  btn.textContent = '↺';
  btn.title = 'Reset to recommended default';
  btn.setAttribute('aria-label', 'Reset to recommended default');
  btn.addEventListener('click', () => resetOption(key));
  row.appendChild(btn);
}
function markRestores() {
  for (const btn of document.querySelectorAll('.restoreBtn')) {
    const atDef = isAtDefault(btn.dataset.resetFor);
    btn.classList.toggle('atDefault', atDef);
    btn.disabled = atDef;
    btn.closest('.row')?.classList.toggle('modified', !atDef);
  }
}
$('#resetAll').addEventListener('click', () => {
  showUndo('Caption defaults restored');
  settings.captionStyle = {...DEFAULT_CS};
  settings.captionPreset = 'normal';
  settings.subtitleHoldSeconds = 6;
  setSourceSubtitles(false);
  flushWrites();
  showCaptionValues();
});

/* Stage hamesha full size — compact-on-scroll hata diya (user: video hamesha badi rahe) */

/* ---------- Avorythm controls ---------- */
$('#settingsButton').addEventListener('click', openSettings);
$('#sessionButton')?.addEventListener('click', openSession);
$('#setupButton').addEventListener('click', openSettings);
$('#editOutputButton').addEventListener('click', openSettings);
$('#targetLanguage').addEventListener('change', () => { settings.targetLanguage = $('#targetLanguage').value; flushWrites(); renderSettings(); });
document.querySelectorAll('#modeSegmented button').forEach((b) => b.addEventListener('click', () => {
  settings.playbackMode = b.dataset.mode;
  scheduleWrite();
  renderSettings();
  updatePreview();
}));
$('#updateButton').addEventListener('click', async () => {
  $('#updateButton').disabled = true;
  const response = await send({type: 'apply-update'});
  if (!response?.ok) {
    updateInfo = {...updateInfo, blocked: response?.error || ''};
    showError(response?.error || 'error');
    renderUpdate();
  }
});
$('#dismissUpdate').addEventListener('click', async () => {
  await send({type: 'dismiss-update'});
  updateInfo = {...updateInfo, whatsNew: null};
  renderUpdate();
});
$('#toggleButton').addEventListener('click', async () => {
  $('#toggleButton').disabled = true;
  showError('');
  flushWrites();
  const current = await send({type: 'state'});
  if (!current.state.active) {
    // Exact captions fetch audio-only sources (direct MP4/WebM, HLS audio
    // rendition) from the video's CDN origin, which is unknown until Start.
    // Request the optional <all_urls> host permission inside this user
    // gesture; denial only disables that exact path — live captions and
    // the YouTube subtitle path still work.
    try {
      if (!await chrome.permissions.contains({origins: ['<all_urls>']})) {
        await chrome.permissions.request({origins: ['<all_urls>']});
      }
    } catch { /* denied/unavailable: exact audio fetch falls back to live */ }
  }
  const response = await send(current.state.active ? {type: 'stop'} : {type: 'start', config: settings});
  if (!response?.ok) showError(response?.error || 'error');
  await refresh();
});

(async () => {
  const [{settings: stored}, response] = await Promise.all([
    chrome.storage.local.get('settings'),
    send({type: 'bootstrap'})
  ]);
  if (!response?.ok) throw new Error(response?.error || 'bootstrap_failed');
  bootstrap = response.data;
  settings = normalizeSettings({...stored, ...bootstrap.settings});
  delete settings.settings; // drop nested copy older builds persisted
  settingsLoaded = true;
  cs();
  buildPresetGrid();
  renderSettings();
  showCaptionValues();
  void loadPresets();
  await refreshUpdate();
  await refresh();
  timer = setInterval(refresh, 750);
  void refreshUpdate(true);
})().catch((error) => showError(error.message));

window.addEventListener('unload', () => { clearInterval(timer); flushWrites(); });
