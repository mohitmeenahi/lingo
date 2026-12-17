/**
 * engine-adapter.mjs — Typed boundary adapter between Lingo Obsidian UI and MV3 engine.
 * Preserves all backend contracts (background.js, core.mjs, LingoExact, LingoExactFailover)
 * without fabricating status or leaking credentials.
 */

import {
  DEFAULT_SETTINGS,
  GROQ_AUDIO_CONSENT_VERSION,
  GROQ_ORPHEUS_VOICES,
  GROQ_VOICE_MODEL,
  ORPHEUS_TO_GEMINI_VOICE,
  GEMINI_TO_ORPHEUS_VOICE,
  VOICE_CATALOG,
  getCachedVoiceSample,
  groqReadinessError,
  normalizeSettings,
  outputMix,
  pcmBase64ToWavUrl,
  putCachedVoiceSample,
  updateOutputMix,
  usesGroqAudio,
  voiceSampleCacheKey
} from './core.mjs';

export const CONSENT_VERSION = 1;
export {
  DEFAULT_SETTINGS,
  GROQ_AUDIO_CONSENT_VERSION,
  GROQ_ORPHEUS_VOICES,
  GROQ_VOICE_MODEL,
  ORPHEUS_TO_GEMINI_VOICE,
  GEMINI_TO_ORPHEUS_VOICE,
  VOICE_CATALOG,
  groqReadinessError,
  normalizeSettings,
  outputMix,
  updateOutputMix,
  usesGroqAudio
};

export const SOURCE_LABELS = Object.freeze({
  'cache': 'Saved file (cache)',
  'youtube-timedtext': 'YouTube subtitle track',
  'youtube-audio': 'YouTube audio stream',
  'subtitle-track': 'Subtitle track file',
  'cue-track': 'Player cues',
  'hls-subtitle-rendition': 'HLS subtitles',
  'dash-text-rendition': 'DASH subtitles',
  'provider': 'Provider adapter',
  'embed-extractor': 'Embed extractor',
  'external-subtitles': 'External subtitles',
  'hls-audio-rendition': 'HLS audio',
  'dash-audio-rendition': 'DASH audio',
  'audio-file': 'Audio file',
  'direct-audio-track': 'Direct audio track',
  'segment-template': 'Segment template',
  'hls-muxed-audio': 'HLS muxed audio',
  'dash-muxed-audio': 'DASH muxed audio',
  'native-ytdlp': 'Local yt-dlp helper',
  'mse-capture': 'MSE audio',
  'pcm-rolling': 'Tab PCM fallback'
});

export function sendEngineMessage(message) {
  return chrome.runtime.sendMessage(message);
}

export async function loadBootstrapState() {
  const [{settings: stored, exactUnlockDismissed}, res] = await Promise.all([
    chrome.storage.local.get(['settings', 'exactUnlockDismissed']).catch(() => ({})),
    sendEngineMessage({type: 'bootstrap'}).catch((err) => ({ok: false, error: err?.message || 'bootstrap_failed'}))
  ]);
  if (!res?.ok) throw new Error(res?.error || 'bootstrap_failed');
  return {
    bootstrap: res.data,
    settings: normalizeSettings(res.data?.settings || stored),
    exactUnlockDismissed: String(exactUnlockDismissed || '')
  };
}

export async function fetchEngineState() {
  const res = await sendEngineMessage({type: 'state'}).catch(() => null);
  return res?.ok ? res.state : null;
}

export async function fetchSessionStatus() {
  const res = await sendEngineMessage({type: 'session-status'}).catch(() => null);
  return res?.ok ? res : null;
}

export async function persistSettings(settings) {
  const normalized = normalizeSettings(settings);
  await chrome.storage.local.set({settings: normalized}).catch(() => {});
  return normalized;
}

export async function saveGeminiKey(apiKey, remember) {
  return sendEngineMessage({type: 'set-key', apiKey, remember});
}

export async function clearGeminiKey() {
  return sendEngineMessage({type: 'clear-key'});
}

export async function saveGroqKey(apiKey, remember) {
  return sendEngineMessage({type: 'set-groq-key', apiKey, remember});
}

export async function clearGroqKey() {
  return sendEngineMessage({type: 'clear-groq-key'});
}

export async function setCredentialRemember(provider, remember) {
  return sendEngineMessage({type: 'set-key-persistence', provider, remember});
}

export async function startTranslation(config) {
  return sendEngineMessage({type: 'start', config: normalizeSettings(config)});
}

export async function stopTranslation() {
  return sendEngineMessage({type: 'stop'});
}

export async function toggleExactPrep(enabled) {
  return sendEngineMessage({type: 'toggle-exact-prep', enabled: Boolean(enabled)}).catch(() => ({ok: false}));
}

export async function setAudioProcessing(enabled) {
  return sendEngineMessage({type: 'set-audio-processing', enabled: enabled !== false}).catch(() => ({ok: false}));
}

export async function retryExactPrep() {
  return sendEngineMessage({type: 'retry-exact'}).catch(() => ({ok: false}));
}

export async function fetchUpdateStatus(checkNow = false) {
  return sendEngineMessage({type: checkNow ? 'check-update' : 'update-status'}).catch(() => null);
}

export async function applyExtensionUpdate() {
  return sendEngineMessage({type: 'apply-update'});
}

export async function dismissExtensionUpdate() {
  return sendEngineMessage({type: 'dismiss-update'}).catch(() => ({ok: false}));
}

export async function checkPermissionsSummary() {
  const [allSites, groqAccess, nativeReady] = await Promise.all([
    chrome.permissions?.contains?.({origins: ['<all_urls>']}).catch(() => true),
    chrome.permissions?.contains?.({origins: ['https://api.groq.com/*']}).catch(() => true),
    chrome.permissions?.contains?.({permissions: ['nativeMessaging']}).catch(() => false)
  ]);
  return {allSites: Boolean(allSites), groqAccess: Boolean(groqAccess), nativeReady: Boolean(nativeReady)};
}

export async function requestNativeMessagingPermission() {
  if (!chrome.permissions?.request) return false;
  return chrome.permissions.request({permissions: ['nativeMessaging']}).catch(() => false);
}

export async function testNativeHelper() {
  return sendEngineMessage({type: 'native-ytdlp-test'}).catch((err) => ({ok: false, error: err?.message || 'native_test_failed'}));
}

export function openExtensionPermissionsPage() {
  if (!chrome.runtime?.id) return;
  void chrome.tabs?.create?.({url: `chrome://extensions/?id=${chrome.runtime.id}`});
}

export function openExtensionTab(relPath) {
  const url = chrome.runtime?.getURL?.(relPath) || relPath;
  return chrome.tabs?.create?.({url});
}

export function redactSecrets(text) {
  return String(text || '')
    .replace(/AIza[0-9A-Za-z_-]{12,}/g, '[REDACTED_GEMINI_KEY]')
    .replace(/gsk_[0-9A-Za-z]{12,}/g, '[REDACTED_GROQ_KEY]')
    .replace(/sk-[0-9A-Za-z]{12,}/g, '[REDACTED_KEY]');
}

export async function requestVoiceAudition(settings) {
  const voiceName = settings.syncVoiceName || 'Kore';
  const voiceModel = settings.syncVoiceModel || 'gemini-3.8-flash-tts';
  const cacheKey = voiceSampleCacheKey(voiceModel, voiceName);
  const cached = await getCachedVoiceSample(cacheKey).catch(() => null);
  if (cached?.pcmBase64) {
    return {
      url: pcmBase64ToWavUrl(cached.pcmBase64, cached.sampleRate || 24000),
      cached: true
    };
  }
  const res = await sendEngineMessage({type: 'preview-voice', voiceName, voiceModel});
  if (!res?.ok || !res.pcmBase64) {
    throw new Error(res?.error || 'voice_preview_failed');
  }
  void putCachedVoiceSample(cacheKey, res.pcmBase64, res.sampleRate || 24000).catch(() => {});
  return {
    url: pcmBase64ToWavUrl(res.pcmBase64, res.sampleRate || 24000),
    cached: false
  };
}

export function getExactEngineRefs() {
  const engine = window.LingoExact || null;
  const cache = engine ? new engine.ExactCache() : null;
  const failover = window.LingoExactFailover || null;
  return {engine, cache, failover};
}
