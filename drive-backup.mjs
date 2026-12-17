/**
 * drive-backup.mjs — Optional Google Drive backup client (local-first).
 * Uses least-privilege `drive.file` scope targeting user-visible "Lingo Backups"
 * folder by default, with optional user-disclosed `drive.appdata` storage mode.
 * Zero embedded client secrets, zero token logging, honest setup-required state
 * when no OAuth client_id is configured.
 */

export const DRIVE_SCOPE_VISIBLE = 'https://www.googleapis.com/auth/drive.file';
export const DRIVE_SCOPE_APPDATA = 'https://www.googleapis.com/auth/drive.appdata';
export const DRIVE_FOLDER_NAME = 'CaptionFlow Backups';
export const DRIVE_STATE_KEY = 'driveBackupState';
export const DRIVE_ALARM_NAME = 'lingo-drive-auto-backup';

export const DEFAULT_DRIVE_STATE = Object.freeze({
  connected: false,
  email: '',
  displayName: '',
  clientId: '',
  storageMode: 'visible', // 'visible' ('drive.file' -> Lingo Backups/) | 'appdata' ('drive.appdata')
  autoBackup: false, // Explicitly OFF by default
  lastBackupAt: 0,
  lastBackupFilename: '',
  lastBackupTrackCount: 0,
  lastError: '',
  folderId: ''
});

function normalizeDriveState(raw = {}) {
  const s = raw && typeof raw === 'object' ? raw : {};
  return {
    connected: Boolean(s.connected),
    email: String(s.email || ''),
    displayName: String(s.displayName || ''),
    clientId: String(s.clientId || '').trim(),
    storageMode: s.storageMode === 'appdata' ? 'appdata' : 'visible',
    autoBackup: Boolean(s.autoBackup),
    lastBackupAt: Number(s.lastBackupAt) || 0,
    lastBackupFilename: String(s.lastBackupFilename || ''),
    lastBackupTrackCount: Number(s.lastBackupTrackCount) || 0,
    lastError: String(s.lastError || ''),
    folderId: String(s.folderId || '')
  };
}

export function getManifestOAuthClientId() {
  try {
    return String(globalThis.chrome?.runtime?.getManifest?.()?.oauth2?.client_id || '').trim();
  } catch {
    return '';
  }
}

export function resolveDriveSetupStatus(state = DEFAULT_DRIVE_STATE) {
  const ch = globalThis.chrome;
  const manifestClientId = getManifestOAuthClientId();
  const clientId = manifestClientId || state.clientId || '';
  const hasIdentityApi = Boolean(ch?.identity);
  const canGetAuthToken = Boolean(manifestClientId && ch?.identity?.getAuthToken);
  const canWebAuthFlow = Boolean(clientId && ch?.identity?.launchWebAuthFlow);
  return {
    configured: Boolean(clientId),
    source: manifestClientId ? 'manifest' : (state.clientId ? 'custom' : 'none'),
    clientId,
    hasIdentityApi,
    canGetAuthToken,
    canWebAuthFlow,
    redirectUri: (() => {
      try { return ch?.identity?.getRedirectURL?.('oauth2') || ''; } catch { return ''; }
    })()
  };
}

export async function loadDriveState() {
  const res = await globalThis.chrome?.storage?.local?.get?.(DRIVE_STATE_KEY).catch(() => ({}));
  return normalizeDriveState(res?.[DRIVE_STATE_KEY]);
}

export async function saveDriveState(patch) {
  const prev = await loadDriveState();
  const next = normalizeDriveState({...prev, ...patch});
  await globalThis.chrome?.storage?.local?.set?.({[DRIVE_STATE_KEY]: next}).catch(() => {});
  return next;
}

async function readSessionAccessToken() {
  const res = await globalThis.chrome?.storage?.session?.get?.('driveAccessToken').catch(() => ({}));
  const rec = res?.driveAccessToken;
  if (!rec?.token || (rec.expiresAt && rec.expiresAt <= Date.now() + 30000)) return '';
  return String(rec.token);
}

async function writeSessionAccessToken(token, expiresInSec = 3500) {
  const ch = globalThis.chrome;
  if (!token) {
    await ch?.storage?.session?.remove?.('driveAccessToken').catch(() => {});
    return;
  }
  await ch?.storage?.session?.set?.({
    driveAccessToken: {
      token: String(token),
      expiresAt: Date.now() + Math.max(60, Number(expiresInSec) || 3500) * 1000
    }
  }).catch(() => {});
}

export async function requestDrivePermissions() {
  const ch = globalThis.chrome;
  if (!ch?.permissions?.request) return false;
  return ch.permissions.request({permissions: ['identity']});
}

export async function connectGoogleDrive({clientId = '', storageMode = 'visible'} = {}) {
  const prev = await loadDriveState();
  const effectiveClientId = String(clientId || getManifestOAuthClientId() || prev.clientId || '').trim();
  if (!effectiveClientId) {
    throw new Error('drive_oauth_not_configured');
  }
  const granted = await requestDrivePermissions().catch(() => false);
  if (!granted) {
    throw new Error('drive_permission_denied');
  }
  if (!chrome.identity) {
    throw new Error('drive_identity_unavailable');
  }

  const scope = storageMode === 'appdata' ? DRIVE_SCOPE_APPDATA : DRIVE_SCOPE_VISIBLE;
  let token = '';
  let expiresIn = 3500;

  if (getManifestOAuthClientId() && chrome.identity.getAuthToken) {
    token = await new Promise((resolve, reject) => {
      chrome.identity.getAuthToken({interactive: true, scopes: [scope]}, (tok) => {
        if (chrome.runtime.lastError || !tok) {
          reject(new Error(chrome.runtime.lastError?.message || 'drive_auth_failed'));
        } else {
          resolve(tok);
        }
      });
    });
  } else if (chrome.identity.launchWebAuthFlow) {
    // Public Chrome App / Web OAuth implicit-token flow with explicit consent (no secret embedded)
    const redirectUri = chrome.identity.getRedirectURL('oauth2');
    const stateNonce = Array.from(crypto.getRandomValues(new Uint8Array(12)))
      .map((b) => b.toString(16).padStart(2, '0')).join('');
    const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    authUrl.searchParams.set('client_id', effectiveClientId);
    authUrl.searchParams.set('redirect_uri', redirectUri);
    authUrl.searchParams.set('response_type', 'token');
    authUrl.searchParams.set('scope', `${scope} email profile`);
    authUrl.searchParams.set('include_granted_scopes', 'true');
    authUrl.searchParams.set('prompt', 'consent');
    authUrl.searchParams.set('state', stateNonce);

    const callbackUrl = await chrome.identity.launchWebAuthFlow({
      url: authUrl.toString(),
      interactive: true
    });
    const hash = new URL(callbackUrl).hash.replace(/^#/, '');
    const params = new URLSearchParams(hash);
    if (params.get('state') !== stateNonce) throw new Error('drive_oauth_state_mismatch');
    token = params.get('access_token') || '';
    expiresIn = Number(params.get('expires_in')) || 3500;
    if (!token) throw new Error(params.get('error') || 'drive_token_missing');
  } else {
    throw new Error('drive_identity_unavailable');
  }

  await writeSessionAccessToken(token, expiresIn);

  // Fetch user identity cleanly (non-sensitive display info only)
  const aboutRes = await fetch('https://www.googleapis.com/drive/v3/about?fields=user(displayName,emailAddress)', {
    headers: {Authorization: `Bearer ${token}`}
  });
  if (!aboutRes.ok) {
    await writeSessionAccessToken('');
    throw new Error(`drive_profile_http_${aboutRes.status}`);
  }
  const about = await aboutRes.json().catch(() => ({}));
  const email = String(about?.user?.emailAddress || '');
  const displayName = String(about?.user?.displayName || '');

  return saveDriveState({
    connected: true,
    clientId: getManifestOAuthClientId() ? '' : effectiveClientId,
    storageMode: storageMode === 'appdata' ? 'appdata' : 'visible',
    email,
    displayName,
    lastError: '',
    folderId: ''
  });
}

async function acquireActiveToken(interactive = false) {
  const cached = await readSessionAccessToken();
  if (cached) return cached;
  const st = await loadDriveState();
  if (!st.connected) throw new Error('drive_not_connected');
  if (getManifestOAuthClientId() && chrome.identity?.getAuthToken) {
    const scope = st.storageMode === 'appdata' ? DRIVE_SCOPE_APPDATA : DRIVE_SCOPE_VISIBLE;
    const tok = await new Promise((resolve, reject) => {
      chrome.identity.getAuthToken({interactive, scopes: [scope]}, (t) => {
        if (chrome.runtime.lastError || !t) {
          reject(new Error(interactive ? (chrome.runtime.lastError?.message || 'drive_reauth_required') : 'drive_reauth_required'));
        } else {
          resolve(t);
        }
      });
    });
    await writeSessionAccessToken(tok, 3500);
    return tok;
  }
  throw new Error('drive_reauth_required');
}

export async function disconnectGoogleDrive() {
  const token = await readSessionAccessToken();
  if (token) {
    try {
      await fetch(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(token)}`, {method: 'POST'});
    } catch {}
    if (chrome.identity?.removeCachedAuthToken) {
      await new Promise((resolve) => chrome.identity.removeCachedAuthToken({token}, resolve));
    }
  }
  await writeSessionAccessToken('');
  await chrome.alarms?.clear?.(DRIVE_ALARM_NAME).catch(() => {});
  return saveDriveState({
    connected: false,
    email: '',
    displayName: '',
    autoBackup: false,
    folderId: '',
    lastError: ''
  });
}

async function ensureLingoDriveFolder(token, state) {
  if (state.storageMode === 'appdata') return 'appDataFolder';
  if (state.folderId) {
    const chk = await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(state.folderId)}?fields=id,trashed`, {
      headers: {Authorization: `Bearer ${token}`}
    }).catch(() => null);
    if (chk?.ok) {
      const meta = await chk.json().catch(() => null);
      if (meta?.id && !meta.trashed) return meta.id;
    }
  }
  const q = encodeURIComponent(`name='${DRIVE_FOLDER_NAME}' and mimeType='application/vnd.google-apps.folder' and trashed=false`);
  const listRes = await fetch(`https://www.googleapis.com/drive/v3/files?q=${q}&spaces=drive&fields=files(id,name)`, {
    headers: {Authorization: `Bearer ${token}`}
  });
  if (!listRes.ok) throw new Error(`drive_folder_lookup_${listRes.status}`);
  const listJson = await listRes.json().catch(() => ({}));
  const existing = listJson?.files?.[0]?.id;
  if (existing) {
    await saveDriveState({folderId: existing});
    return existing;
  }
  const createRes = await fetch('https://www.googleapis.com/drive/v3/files?fields=id', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      name: DRIVE_FOLDER_NAME,
      mimeType: 'application/vnd.google-apps.folder'
    })
  });
  if (!createRes.ok) throw new Error(`drive_folder_create_${createRes.status}`);
  const created = await createRes.json().catch(() => ({}));
  if (!created?.id) throw new Error('drive_folder_missing_id');
  await saveDriveState({folderId: created.id});
  return created.id;
}

export async function uploadZipToGoogleDrive({zipBytes, filename, trackCount, interactive = true} = {}) {
  const st = await loadDriveState();
  const token = await acquireActiveToken(interactive);
  const parentId = await ensureLingoDriveFolder(token, st);

  const boundary = `lingo_zip_${Date.now()}_${Math.random().toString(16).slice(2)}`;
  const metadata = JSON.stringify({
    name: filename || `captionflow-captions-backup-${new Date().toISOString().slice(0, 10)}.zip`,
    parents: [parentId],
    mimeType: 'application/zip'
  });
  const enc = new TextEncoder();
  const part1 = enc.encode(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n--${boundary}\r\nContent-Type: application/zip\r\n\r\n`);
  const part3 = enc.encode(`\r\n--${boundary}--`);
  const body = new Uint8Array(part1.byteLength + zipBytes.byteLength + part3.byteLength);
  body.set(part1, 0);
  body.set(zipBytes, part1.byteLength);
  body.set(part3, part1.byteLength + zipBytes.byteLength);

  const res = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,modifiedTime,size', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': `multipart/related; boundary=${boundary}`
    },
    body
  });
  if (!res.ok) {
    const errMsg = `drive_upload_http_${res.status}`;
    await saveDriveState({lastError: errMsg});
    throw new Error(errMsg);
  }
  const fileMeta = await res.json().catch(() => ({}));
  return saveDriveState({
    lastBackupAt: Date.now(),
    lastBackupFilename: fileMeta.name || filename,
    lastBackupTrackCount: Number(trackCount) || 0,
    lastError: ''
  });
}

export async function listDriveBackups({interactive = true} = {}) {
  const st = await loadDriveState();
  const token = await acquireActiveToken(interactive);
  const parentId = await ensureLingoDriveFolder(token, st);
  const spaces = st.storageMode === 'appdata' ? 'appDataFolder' : 'drive';
  const q = encodeURIComponent(`'${parentId}' in parents and trashed=false and (mimeType='application/zip' or name contains '.zip')`);
  const res = await fetch(`https://www.googleapis.com/drive/v3/files?q=${q}&spaces=${spaces}&orderBy=modifiedTime desc&pageSize=10&fields=files(id,name,modifiedTime,size)`, {
    headers: {Authorization: `Bearer ${token}`}
  });
  if (!res.ok) throw new Error(`drive_list_http_${res.status}`);
  const data = await res.json().catch(() => ({}));
  return Array.isArray(data?.files) ? data.files : [];
}

export async function downloadDriveBackupBytes(fileId, {interactive = true} = {}) {
  if (!fileId) throw new Error('drive_file_id_missing');
  const token = await acquireActiveToken(interactive);
  const res = await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`, {
    headers: {Authorization: `Bearer ${token}`}
  });
  if (!res.ok) throw new Error(`drive_download_http_${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
}

export async function setDriveAutoBackup(enabled) {
  const on = Boolean(enabled);
  const st = await saveDriveState({autoBackup: on, lastError: ''});
  if (chrome.alarms) {
    if (on && st.connected) {
      await chrome.alarms.create(DRIVE_ALARM_NAME, {periodInMinutes: 1440});
    } else {
      await chrome.alarms.clear(DRIVE_ALARM_NAME).catch(() => {});
    }
  }
  return st;
}
