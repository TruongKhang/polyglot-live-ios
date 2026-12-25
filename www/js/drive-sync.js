const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
const ROOT_FOLDER_NAME = 'Polyglot Live';
const CONVERSATIONS_FOLDER_NAME = 'conversations';
const RECORDINGS_FOLDER_NAME = 'recordings';
const RESUMABLE_CHUNK_BYTES = 4 * 1024 * 1024;
const OAUTH_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const DRIVE_API_BASE = 'https://www.googleapis.com/drive/v3';
const DRIVE_UPLOAD_BASE = 'https://www.googleapis.com/upload/drive/v3';
const FOLDER_MIME = 'application/vnd.google-apps.folder';
const CONV_ID_STEM_RE = /^(conv-[a-z0-9-]{1,64})(?:\.[a-z0-9]+)?$/i;

const utf8Encoder = new TextEncoder();

function base64UrlEncode(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.byteLength; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(i + chunk, bytes.byteLength)));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function generatePkcePair() {
  const cryptoObj = globalThis.crypto;
  if (!cryptoObj?.getRandomValues || !cryptoObj?.subtle) {
    throw new Error('WebCrypto is unavailable for Google OAuth PKCE.');
  }
  const verifierBytes = new Uint8Array(32);
  cryptoObj.getRandomValues(verifierBytes);
  const verifier = base64UrlEncode(verifierBytes);
  const digest = await cryptoObj.subtle.digest('SHA-256', utf8Encoder.encode(verifier));
  const challenge = base64UrlEncode(new Uint8Array(digest));
  const stateBytes = new Uint8Array(16);
  cryptoObj.getRandomValues(stateBytes);
  const state = base64UrlEncode(stateBytes);
  return { verifier, challenge, state };
}

function deriveIosRedirectUri(clientId = '') {
  const trimmed = String(clientId || '').trim();
  const match = trimmed.match(/^([a-z0-9._-]+)\.apps\.googleusercontent\.com$/i);
  if (!match) {
    throw new Error('Enter a valid Google OAuth Client ID ending in .apps.googleusercontent.com.');
  }
  const scheme = `com.googleusercontent.apps.${match[1]}`;
  return { scheme, redirectUri: `${scheme}:/oauth2redirect` };
}

function buildGoogleAuthUrl({ clientId, redirectUri, codeChallenge, state, loginHint = '' }) {
  if (!clientId || !redirectUri || !codeChallenge || !state) {
    throw new Error('Missing required OAuth parameters.');
  }
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: DRIVE_SCOPE,
    access_type: 'offline',
    prompt: 'consent',
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
    state,
  });
  if (loginHint) params.set('login_hint', loginHint);
  return `${OAUTH_AUTH_URL}?${params.toString()}`;
}

async function exchangeAuthCode({ code, clientId, clientSecret = '', codeVerifier, redirectUri, fetchImpl = globalThis.fetch }) {
  if (!code || !clientId || !codeVerifier || !redirectUri) {
    throw new Error('Missing OAuth token exchange parameters.');
  }
  const body = new URLSearchParams({
    code,
    client_id: clientId,
    code_verifier: codeVerifier,
    redirect_uri: redirectUri,
    grant_type: 'authorization_code',
  });
  if (clientSecret) body.set('client_secret', clientSecret);

  const res = await fetchImpl(OAUTH_TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
  const payload = await res.json().catch(() => null);
  if (!res.ok || !payload?.access_token) {
    const msg = payload?.error_description || payload?.error || `Google token exchange failed (HTTP ${res.status}).`;
    const err = new Error(msg);
    err.status = res.status;
    throw err;
  }
  return {
    accessToken: payload.access_token,
    refreshToken: payload.refresh_token || '',
    expiresAt: Date.now() + Math.max(60, Number(payload.expires_in) || 3600) * 1000,
  };
}

async function refreshAccessToken({ refreshToken, clientId, clientSecret = '', fetchImpl = globalThis.fetch }) {
  if (!refreshToken || !clientId) {
    const err = new Error('Google Drive sign-in expired. Please sign in again.');
    err.authExpired = true;
    throw err;
  }
  const body = new URLSearchParams({
    refresh_token: refreshToken,
    client_id: clientId,
    grant_type: 'refresh_token',
  });
  if (clientSecret) body.set('client_secret', clientSecret);

  const res = await fetchImpl(OAUTH_TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
  const payload = await res.json().catch(() => null);
  if (!res.ok || !payload?.access_token) {
    const isExpired = res.status === 401 || (res.status === 400 && payload?.error === 'invalid_grant');
    const msg = isExpired
      ? 'Google Drive sign-in expired. Please sign in again.'
      : (payload?.error_description || payload?.error || `Google token refresh failed (HTTP ${res.status}).`);
    const err = new Error(msg);
    err.status = res.status;
    if (isExpired) err.authExpired = true;
    throw err;
  }
  return {
    accessToken: payload.access_token,
    refreshToken: payload.refresh_token || refreshToken,
    expiresAt: Date.now() + Math.max(60, Number(payload.expires_in) || 3600) * 1000,
  };
}

function escapeDriveQuery(val) {
  return String(val || '').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

function concatBytes(parts) {
  let total = 0;
  for (const p of parts) total += p.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out;
}

function randomHex(byteCount = 8) {
  const bytes = new Uint8Array(byteCount);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

function buildMultipartBody(metadata, contentBytes, contentType) {
  const boundary = `polyglot-${randomHex(8)}`;
  const part1 = utf8Encoder.encode(
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n`
    + `--${boundary}\r\nContent-Type: ${contentType}\r\n\r\n`,
  );
  const part2 = contentBytes instanceof Uint8Array ? contentBytes : new Uint8Array(contentBytes);
  const part3 = utf8Encoder.encode(`\r\n--${boundary}--`);
  return {
    contentType: `multipart/related; boundary=${boundary}`,
    body: concatBytes([part1, part2, part3]),
  };
}

class GoogleDriveClient {
  constructor({ getAccessToken, fetchImpl = globalThis.fetch }) {
    this.getAccessToken = getAccessToken;
    this.fetchImpl = fetchImpl;
  }

  async authedFetch(url, options = {}, { retryOn401 = true } = {}) {
    const token = await this.getAccessToken(false);
    const headers = { ...(options.headers || {}), Authorization: `Bearer ${token}` };
    const res = await this.fetchImpl(url, { ...options, headers });
    if (res.status === 401 && retryOn401) {
      const refreshed = await this.getAccessToken(true);
      const retryHeaders = { ...(options.headers || {}), Authorization: `Bearer ${refreshed}` };
      return this.fetchImpl(url, { ...options, headers: retryHeaders });
    }
    return res;
  }

  async parseError(res, fallback) {
    const payload = await res.json().catch(() => null);
    const msg = payload?.error?.message || fallback || `Google Drive request failed (HTTP ${res.status}).`;
    const err = new Error(msg);
    err.status = res.status;
    if (res.status === 401) err.authExpired = true;
    return err;
  }

  async getUserInfo() {
    const res = await this.authedFetch(`${DRIVE_API_BASE}/about?fields=user(emailAddress,displayName)`);
    if (!res.ok) throw await this.parseError(res, 'Could not read Google account info.');
    const data = await res.json();
    return {
      email: data?.user?.emailAddress || '',
      displayName: data?.user?.displayName || '',
    };
  }

  async checkFileExists(fileId) {
    if (!fileId) return false;
    const res = await this.authedFetch(`${DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}?fields=id,trashed`);
    if (res.status === 404) return false;
    if (!res.ok) throw await this.parseError(res, 'Could not verify Drive folder.');
    const data = await res.json();
    return Boolean(data?.id && !data?.trashed);
  }

  async findOrCreateFolder(name, parentId = 'root') {
    const q = `name='${escapeDriveQuery(name)}' and mimeType='${FOLDER_MIME}' and '${escapeDriveQuery(parentId)}' in parents and trashed=false`;
    const url = `${DRIVE_API_BASE}/files?q=${encodeURIComponent(q)}&fields=files(id,name)&pageSize=10`;
    const res = await this.authedFetch(url);
    if (!res.ok) throw await this.parseError(res, `Could not search for "${name}" folder.`);
    const data = await res.json();
    if (Array.isArray(data?.files) && data.files.length > 0 && data.files[0].id) {
      return data.files[0].id;
    }

    const createRes = await this.authedFetch(`${DRIVE_API_BASE}/files?fields=id,name`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name,
        mimeType: FOLDER_MIME,
        parents: parentId ? [parentId] : undefined,
      }),
    });
    if (!createRes.ok) throw await this.parseError(createRes, `Could not create "${name}" folder.`);
    const created = await createRes.json();
    return created.id;
  }

  async ensureFolderHierarchy(cached = null) {
    if (cached?.rootId && cached?.conversationsId && cached?.recordingsId) {
      try {
        const [rootOk, convOk, recOk] = await Promise.all([
          this.checkFileExists(cached.rootId),
          this.checkFileExists(cached.conversationsId),
          this.checkFileExists(cached.recordingsId),
        ]);
        if (rootOk && convOk && recOk) return cached;
      } catch {
        // Fall through to find/create hierarchy.
      }
    }
    const rootId = await this.findOrCreateFolder(ROOT_FOLDER_NAME, 'root');
    const [conversationsId, recordingsId] = await Promise.all([
      this.findOrCreateFolder(CONVERSATIONS_FOLDER_NAME, rootId),
      this.findOrCreateFolder(RECORDINGS_FOLDER_NAME, rootId),
    ]);
    return { rootId, conversationsId, recordingsId };
  }

  async listFolderFiles(folderId) {
    const files = [];
    let pageToken = '';
    do {
      const q = `'${escapeDriveQuery(folderId)}' in parents and trashed=false`;
      const params = new URLSearchParams({
        q,
        fields: 'nextPageToken,files(id,name,modifiedTime,size,mimeType,appProperties)',
        pageSize: '100',
      });
      if (pageToken) params.set('pageToken', pageToken);
      const res = await this.authedFetch(`${DRIVE_API_BASE}/files?${params.toString()}`);
      if (!res.ok) throw await this.parseError(res, 'Could not list Google Drive folder.');
      const data = await res.json();
      if (Array.isArray(data?.files)) files.push(...data.files);
      pageToken = data?.nextPageToken || '';
    } while (pageToken);
    return files;
  }

  async uploadJsonFile({ folderId, fileId = '', name, data, appProperties = {} }) {
    const jsonBytes = utf8Encoder.encode(JSON.stringify(data));
    const metadata = fileId
      ? { name, appProperties }
      : { name, mimeType: 'application/json', parents: [folderId], appProperties };
    const { contentType, body } = buildMultipartBody(metadata, jsonBytes, 'application/json; charset=UTF-8');
    const endpoint = fileId
      ? `${DRIVE_UPLOAD_BASE}/files/${encodeURIComponent(fileId)}?uploadType=multipart&fields=id,name,modifiedTime,size,appProperties`
      : `${DRIVE_UPLOAD_BASE}/files?uploadType=multipart&fields=id,name,modifiedTime,size,appProperties`;
    const res = await this.authedFetch(endpoint, {
      method: fileId ? 'PATCH' : 'POST',
      headers: { 'content-type': contentType },
      body,
    });
    if (!res.ok) throw await this.parseError(res, `Could not upload ${name} to Drive.`);
    return res.json();
  }

  async downloadJsonFile(fileId) {
    const res = await this.authedFetch(`${DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}?alt=media`);
    if (!res.ok) throw await this.parseError(res, 'Could not download conversation from Drive.');
    return res.json();
  }

  async uploadBinaryResumable({
    folderId,
    fileId = '',
    name,
    mimeType = 'audio/wav',
    bytes,
    appProperties = {},
    chunkSize = RESUMABLE_CHUNK_BYTES,
    onProgress,
  }) {
    const data = bytes instanceof Uint8Array
      ? bytes
      : bytes instanceof ArrayBuffer
        ? new Uint8Array(bytes)
        : ArrayBuffer.isView(bytes)
          ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
          : new Uint8Array(bytes || 0);
    const total = data.byteLength;
    if (!total) throw new Error('Audio recording is empty.');
    const safeChunk = Math.max(256 * 1024, Math.floor(chunkSize / (256 * 1024)) * (256 * 1024) || chunkSize);
    const metadata = fileId
      ? { name, appProperties }
      : { name, mimeType, parents: [folderId], appProperties };
    const initUrl = fileId
      ? `${DRIVE_UPLOAD_BASE}/files/${encodeURIComponent(fileId)}?uploadType=resumable&fields=id,name,modifiedTime,size,appProperties`
      : `${DRIVE_UPLOAD_BASE}/files?uploadType=resumable&fields=id,name,modifiedTime,size,appProperties`;

    const initRes = await this.authedFetch(initUrl, {
      method: fileId ? 'PATCH' : 'POST',
      headers: {
        'content-type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Type': mimeType,
        'X-Upload-Content-Length': String(total),
      },
      body: JSON.stringify(metadata),
    });
    if (!initRes.ok) throw await this.parseError(initRes, `Could not start resumable upload for ${name}.`);
    const uploadUrl = initRes.headers?.get?.('location') || initRes.headers?.get?.('Location');
    if (!uploadUrl) throw new Error('Google Drive did not return a resumable upload URL.');

    let offset = 0;
    while (offset < total) {
      const end = Math.min(total - 1, offset + safeChunk - 1);
      const slice = data.subarray(offset, end + 1);
      const chunkRes = await this.fetchImpl(uploadUrl, {
        method: 'PUT',
        headers: {
          'content-type': mimeType,
          'Content-Range': `bytes ${offset}-${end}/${total}`,
        },
        body: slice,
      });

      if (chunkRes.status === 200 || chunkRes.status === 201) {
        onProgress?.({ uploadedBytes: total, totalBytes: total, percent: 100 });
        return chunkRes.json();
      }
      if (chunkRes.status === 308) {
        const rangeHeader = chunkRes.headers?.get?.('range') || chunkRes.headers?.get?.('Range') || '';
        const rangeMatch = rangeHeader.match(/bytes=0-(\d+)/i);
        const nextOffset = rangeMatch ? Number(rangeMatch[1]) + 1 : end + 1;
        if (nextOffset <= offset) {
          throw new Error('Resumable upload stalled without advancing offset.');
        }
        offset = nextOffset;
        onProgress?.({ uploadedBytes: offset, totalBytes: total, percent: Math.round((offset / total) * 100) });
        continue;
      }
      throw await this.parseError(chunkRes, `Audio upload failed (HTTP ${chunkRes.status}).`);
    }

    throw new Error('Audio upload ended before completion.');
  }

  async downloadBinaryFile(fileId, onProgress) {
    const res = await this.authedFetch(`${DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}?alt=media`);
    if (!res.ok) throw await this.parseError(res, 'Could not download audio from Drive.');
    const bytes = new Uint8Array(await res.arrayBuffer());
    onProgress?.({ downloadedBytes: bytes.byteLength, totalBytes: bytes.byteLength, percent: 100 });
    return bytes;
  }

  async trashFile(fileId) {
    if (!fileId) return false;
    const res = await this.authedFetch(`${DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ trashed: true }),
    });
    if (res.status === 404) return false;
    if (!res.ok) throw await this.parseError(res, 'Could not remove file from Drive.');
    return true;
  }
}

function remoteConvId(file) {
  const propId = file?.appProperties?.polyglotId;
  if (typeof propId === 'string' && /^conv-[a-z0-9-]{1,64}$/i.test(propId)) return propId;
  const match = String(file?.name || '').match(CONV_ID_STEM_RE);
  return match ? match[1] : '';
}

function defaultSyncState() {
  return { folders: null, pendingDeletes: {}, lastSyncAt: '' };
}

class DriveSyncManager {
  constructor(options = {}) {
    this.historyStore = options.historyStore;
    this.audioStore = options.audioStore;
    this.loadAuth = options.loadAuth || (async () => null);
    this.saveAuth = options.saveAuth || (async () => {});
    this.clearAuth = options.clearAuth || (async () => {});
    this.loadSyncState = options.loadSyncState || (async () => defaultSyncState());
    this.saveSyncState = options.saveSyncState || (async () => {});
    this.getClientConfig = options.getClientConfig || (() => ({ clientId: '', clientSecret: '', syncEnabled: true }));
    this.emit = typeof options.emit === 'function' ? options.emit : (() => {});
    this.fetchImpl = options.fetchImpl || globalThis.fetch;

    this.auth = null;
    this.syncState = defaultSyncState();
    this.hydrated = false;
    this.syncing = false;
    this.needsReconnect = false;
    this.lastError = '';
    this._activeSyncPromise = null;

    this.client = new GoogleDriveClient({
      getAccessToken: forceRefresh => this.getValidAccessToken(forceRefresh),
      fetchImpl: this.fetchImpl,
    });
  }

  async ensureHydrated() {
    if (this.hydrated) return;
    try {
      this.auth = await Promise.resolve(this.loadAuth());
    } catch {
      this.auth = null;
    }
    try {
      const state = await Promise.resolve(this.loadSyncState());
      this.syncState = {
        folders: state?.folders || null,
        pendingDeletes: state?.pendingDeletes && typeof state.pendingDeletes === 'object' ? { ...state.pendingDeletes } : {},
        lastSyncAt: typeof state?.lastSyncAt === 'string' ? state.lastSyncAt : '',
      };
    } catch {
      this.syncState = defaultSyncState();
    }
    this.hydrated = true;
  }

  isConnected() {
    return Boolean(this.auth && (this.auth.refreshToken || this.auth.accessToken) && !this.needsReconnect);
  }

  getStatus() {
    return {
      connected: Boolean(this.auth && (this.auth.refreshToken || this.auth.accessToken)),
      email: this.auth?.email || '',
      displayName: this.auth?.displayName || '',
      syncing: this.syncing,
      lastSyncAt: this.syncState?.lastSyncAt || '',
      needsReconnect: this.needsReconnect,
      error: this.lastError,
      folderName: ROOT_FOLDER_NAME,
    };
  }

  emitStatus() {
    this.emit({ type: 'drive-status', ...this.getStatus() });
  }

  async getValidAccessToken(forceRefresh = false) {
    await this.ensureHydrated();
    if (!this.auth || (!this.auth.accessToken && !this.auth.refreshToken)) {
      const err = new Error('Google Drive is not connected.');
      err.authExpired = true;
      throw err;
    }
    const expiresSoon = !this.auth.expiresAt || Date.now() >= this.auth.expiresAt - 60_000;
    if (!forceRefresh && this.auth.accessToken && !expiresSoon) {
      return this.auth.accessToken;
    }
    const cfg = this.getClientConfig() || {};
    try {
      const refreshed = await refreshAccessToken({
        refreshToken: this.auth.refreshToken,
        clientId: cfg.clientId,
        clientSecret: cfg.clientSecret || '',
        fetchImpl: this.fetchImpl,
      });
      this.auth = { ...this.auth, ...refreshed };
      this.needsReconnect = false;
      this.lastError = '';
      await Promise.resolve(this.saveAuth(this.auth));
      return this.auth.accessToken;
    } catch (error) {
      if (error?.authExpired) {
        this.needsReconnect = true;
        this.lastError = error.message;
        this.emitStatus();
      }
      throw error;
    }
  }

  async connectWithTokens({ accessToken, refreshToken = '', expiresAt = 0 }) {
    await this.ensureHydrated();
    this.auth = {
      accessToken,
      refreshToken: refreshToken || this.auth?.refreshToken || '',
      expiresAt: expiresAt || (Date.now() + 3600_000),
      email: '',
      displayName: '',
    };
    this.needsReconnect = false;
    this.lastError = '';
    await Promise.resolve(this.saveAuth(this.auth));

    try {
      const info = await this.client.getUserInfo();
      this.auth = { ...this.auth, ...info };
      await Promise.resolve(this.saveAuth(this.auth));
    } catch { /* user info is non-fatal */ }

    const folders = await this.client.ensureFolderHierarchy(this.syncState.folders);
    this.syncState.folders = folders;
    await Promise.resolve(this.saveSyncState(this.syncState));
    this.emitStatus();
    return this.getStatus();
  }

  async disconnect() {
    await this.ensureHydrated();
    this.auth = null;
    this.needsReconnect = false;
    this.lastError = '';
    this.syncState = defaultSyncState();
    await Promise.resolve(this.clearAuth());
    await Promise.resolve(this.saveSyncState(this.syncState));
    this.emitStatus();
    return this.getStatus();
  }

  async ensureFolders(forceRefresh = false) {
    const folders = await this.client.ensureFolderHierarchy(forceRefresh ? null : this.syncState.folders);
    this.syncState.folders = folders;
    await Promise.resolve(this.saveSyncState(this.syncState));
    return folders;
  }

  async readLocalAudio(id, audioMeta) {
    if (!this.audioStore) return null;
    if (typeof this.audioStore.readBuffer === 'function') {
      return this.audioStore.readBuffer(id, audioMeta);
    }
    if (typeof this.audioStore.get === 'function') {
      const entry = await Promise.resolve(this.audioStore.get(id));
      if (!entry) return null;
      return { bytes: entry.bytes, mimeType: entry.meta?.mimeType || 'audio/wav', ext: entry.meta?.ext || 'wav', meta: entry.meta };
    }
    return null;
  }

  async writeLocalAudio(id, bytes, meta) {
    if (!this.audioStore) return null;
    if (typeof this.audioStore.saveBuffer === 'function') {
      return this.audioStore.saveBuffer(id, bytes, meta);
    }
    if (typeof this.audioStore.save === 'function') {
      return Promise.resolve(this.audioStore.save(id, bytes, meta));
    }
    return null;
  }

  async flushPendingDeletes(folders, remoteConvs, remoteRecs) {
    let deleted = 0;
    const ids = Object.keys(this.syncState.pendingDeletes || {});
    for (const id of ids) {
      const entry = this.syncState.pendingDeletes[id];
      const convFileId = entry?.conversationFileId || remoteConvs.get(id)?.id || '';
      const audioFileId = entry?.audioFileId || remoteRecs.get(id)?.id || '';
      try {
        if (convFileId) await this.client.trashFile(convFileId);
        if (audioFileId) await this.client.trashFile(audioFileId);
        delete this.syncState.pendingDeletes[id];
        remoteConvs.delete(id);
        remoteRecs.delete(id);
        deleted++;
      } catch (err) {
        if (err?.authExpired) throw err;
        // Keep entry for retry on next sync.
      }
    }
    if (deleted > 0) {
      await Promise.resolve(this.saveSyncState(this.syncState));
    }
    return deleted;
  }

  async uploadConversationRecord(record, folders, existingConvFileId = '', existingAudioFileId = '') {
    let audioFileId = existingAudioFileId || record.cloud?.audioFileId || '';
    const localAudio = await this.readLocalAudio(record.id, record.audio);
    if (localAudio && localAudio.bytes?.byteLength && !audioFileId) {
      const ext = localAudio.ext || record.audio?.ext || 'wav';
      const uploadedAudio = await this.client.uploadBinaryResumable({
        folderId: folders.recordingsId,
        name: `${record.id}.${ext}`,
        mimeType: localAudio.mimeType || record.audio?.mimeType || 'audio/wav',
        bytes: localAudio.bytes,
        appProperties: { polyglotId: record.id, polyglotType: 'audio' },
        onProgress: progress => this.emit({ type: 'drive-progress', id: record.id, direction: 'upload', ...progress }),
      });
      audioFileId = uploadedAudio?.id || '';
    }

    const now = new Date().toISOString();
    const updatedAt = record.updatedAt || record.endedAt || record.createdAt || now;
    const payloadToUpload = {
      ...record,
      updatedAt,
      cloud: {
        conversationFileId: existingConvFileId || record.cloud?.conversationFileId || '',
        audioFileId,
        syncedAt: now,
      },
    };
    const uploadedConv = await this.client.uploadJsonFile({
      folderId: folders.conversationsId,
      fileId: existingConvFileId || record.cloud?.conversationFileId || '',
      name: `${record.id}.json`,
      data: payloadToUpload,
      appProperties: {
        polyglotId: record.id,
        polyglotType: 'conversation',
        polyglotUpdatedAt: updatedAt,
      },
    });
    const conversationFileId = uploadedConv?.id || existingConvFileId || '';
    await Promise.resolve(this.historyStore.updateCloud(record.id, {
      conversationFileId,
      audioFileId,
      syncedAt: now,
    }));
    return { conversationFileId, audioFileId, syncedAt: now };
  }

  async syncNow() {
    await this.ensureHydrated();
    if (!this.isConnected()) return { status: this.getStatus(), uploaded: 0, downloaded: 0, deleted: 0 };
    if (this._activeSyncPromise) return this._activeSyncPromise;

    this._activeSyncPromise = (async () => {
      this.syncing = true;
      this.lastError = '';
      this.emitStatus();
      let uploaded = 0;
      let downloaded = 0;
      let deleted = 0;
      try {
        let folders = await this.ensureFolders(false);
        let convFiles;
        let recFiles;
        try {
          [convFiles, recFiles] = await Promise.all([
            this.client.listFolderFiles(folders.conversationsId),
            this.client.listFolderFiles(folders.recordingsId),
          ]);
        } catch (err) {
          if (err?.status === 404) {
            folders = await this.ensureFolders(true);
            [convFiles, recFiles] = await Promise.all([
              this.client.listFolderFiles(folders.conversationsId),
              this.client.listFolderFiles(folders.recordingsId),
            ]);
          } else {
            throw err;
          }
        }

        const remoteConvs = new Map();
        for (const f of convFiles) {
          const id = remoteConvId(f);
          if (id) remoteConvs.set(id, f);
        }
        const remoteRecs = new Map();
        for (const f of recFiles) {
          const id = remoteConvId(f);
          if (id) remoteRecs.set(id, f);
        }

        deleted = await this.flushPendingDeletes(folders, remoteConvs, remoteRecs);

        const localItems = await Promise.resolve(this.historyStore.load());
        const localById = new Map(localItems.map(item => [item.id, item]));
        const now = new Date().toISOString();

        for (const local of localItems) {
          const remoteConv = remoteConvs.get(local.id);
          const remoteRec = remoteRecs.get(local.id);
          if (!remoteConv) {
            await this.uploadConversationRecord(local, folders, '', remoteRec?.id || '');
            uploaded++;
            continue;
          }
          const localMs = Date.parse(local.updatedAt || local.endedAt || local.createdAt) || 0;
          const remoteMs = Date.parse(remoteConv.appProperties?.polyglotUpdatedAt || remoteConv.modifiedTime) || 0;
          if (localMs > remoteMs + 1000) {
            await this.uploadConversationRecord(local, folders, remoteConv.id, remoteRec?.id || local.cloud?.audioFileId || '');
            uploaded++;
          } else if (remoteMs > localMs + 1000) {
            const remoteJson = await this.client.downloadJsonFile(remoteConv.id);
            await Promise.resolve(this.historyStore.save({
              ...remoteJson,
              id: local.id,
              cloud: {
                conversationFileId: remoteConv.id,
                audioFileId: remoteRec?.id || remoteJson?.cloud?.audioFileId || local.cloud?.audioFileId || '',
                syncedAt: now,
              },
            }));
            downloaded++;
          } else {
            const audioId = remoteRec?.id || local.cloud?.audioFileId || '';
            if (!audioId) {
              const localAudio = await this.readLocalAudio(local.id, local.audio);
              if (localAudio?.bytes?.byteLength) {
                await this.uploadConversationRecord(local, folders, remoteConv.id, '');
                uploaded++;
                continue;
              }
            }
            if (local.cloud?.conversationFileId !== remoteConv.id || local.cloud?.audioFileId !== audioId) {
              await Promise.resolve(this.historyStore.updateCloud(local.id, {
                conversationFileId: remoteConv.id,
                audioFileId: audioId,
                syncedAt: now,
              }));
            }
          }
        }

        for (const [id, remoteConv] of remoteConvs) {
          if (localById.has(id) || this.syncState.pendingDeletes?.[id]) continue;
          const remoteRec = remoteRecs.get(id);
          const remoteJson = await this.client.downloadJsonFile(remoteConv.id);
          await Promise.resolve(this.historyStore.save({
            ...remoteJson,
            id,
            cloud: {
              conversationFileId: remoteConv.id,
              audioFileId: remoteRec?.id || remoteJson?.cloud?.audioFileId || '',
              syncedAt: now,
            },
          }));
          downloaded++;
        }

        this.syncState.lastSyncAt = now;
        await Promise.resolve(this.saveSyncState(this.syncState));
        if (downloaded > 0) {
          this.emit({ type: 'history-updated' });
        }
        return { status: this.getStatus(), uploaded, downloaded, deleted };
      } catch (error) {
        this.lastError = error?.message || 'Google Drive sync failed.';
        throw error;
      } finally {
        this.syncing = false;
        this._activeSyncPromise = null;
        this.emitStatus();
      }
    })();

    return this._activeSyncPromise;
  }

  async pushConversation(id) {
    await this.ensureHydrated();
    const cfg = this.getClientConfig() || {};
    if (!this.isConnected() || cfg.syncEnabled === false) return null;
    try {
      const record = await Promise.resolve(this.historyStore.get(id));
      if (!record) return null;
      const folders = await this.ensureFolders(false);
      const cloud = await this.uploadConversationRecord(
        record,
        folders,
        record.cloud?.conversationFileId || '',
        record.cloud?.audioFileId || '',
      );
      this.syncState.lastSyncAt = cloud.syncedAt;
      await Promise.resolve(this.saveSyncState(this.syncState));
      this.lastError = '';
      this.emitStatus();
      return cloud;
    } catch (error) {
      this.lastError = error?.message || 'Could not upload conversation to Drive.';
      this.emitStatus();
      return null;
    }
  }

  async queueDelete(id, cloudMeta = null) {
    await this.ensureHydrated();
    if (!id) return;
    if (!this.syncState.pendingDeletes) this.syncState.pendingDeletes = {};
    this.syncState.pendingDeletes[id] = {
      conversationFileId: cloudMeta?.conversationFileId || '',
      audioFileId: cloudMeta?.audioFileId || '',
      deletedAt: new Date().toISOString(),
    };
    await Promise.resolve(this.saveSyncState(this.syncState));
    if (!this.isConnected()) return;
    try {
      const folders = await this.ensureFolders(false);
      let convFileId = cloudMeta?.conversationFileId || '';
      let audioFileId = cloudMeta?.audioFileId || '';
      if (!convFileId || !audioFileId) {
        const [convFiles, recFiles] = await Promise.all([
          this.client.listFolderFiles(folders.conversationsId),
          this.client.listFolderFiles(folders.recordingsId),
        ]);
        if (!convFileId) convFileId = convFiles.find(f => remoteConvId(f) === id)?.id || '';
        if (!audioFileId) audioFileId = recFiles.find(f => remoteConvId(f) === id)?.id || '';
      }
      if (convFileId) await this.client.trashFile(convFileId);
      if (audioFileId) await this.client.trashFile(audioFileId);
      delete this.syncState.pendingDeletes[id];
      await Promise.resolve(this.saveSyncState(this.syncState));
    } catch (error) {
      this.lastError = error?.message || 'Pending Drive delete will retry next sync.';
      this.emitStatus();
    }
  }

  async ensureLocalAudio(id) {
    await this.ensureHydrated();
    const record = await Promise.resolve(this.historyStore.get(id));
    if (!record) throw new Error('Conversation not found.');
    const existing = await this.readLocalAudio(id, record.audio);
    if (existing?.bytes?.byteLength) return existing;

    if (!this.isConnected()) {
      throw new Error('Connect Google Drive in Connection settings to download this audio.');
    }

    let audioFileId = record.cloud?.audioFileId || '';
    if (!audioFileId) {
      const folders = await this.ensureFolders(false);
      const recFiles = await this.client.listFolderFiles(folders.recordingsId);
      audioFileId = recFiles.find(f => remoteConvId(f) === id)?.id || '';
    }
    if (!audioFileId) {
      throw new Error('No audio file found in Google Drive for this conversation.');
    }

    const bytes = await this.client.downloadBinaryFile(audioFileId, progress => {
      this.emit({ type: 'drive-progress', id, direction: 'download', ...progress });
    });
    const meta = {
      mimeType: record.audio?.mimeType || 'audio/wav',
      ext: record.audio?.ext || 'wav',
      durationSec: record.audio?.durationSec || record.duration || 0,
      sampleRate: record.audio?.sampleRate || 16000,
      channels: record.audio?.channels || 1,
      source: record.audio?.source || 'recorded',
      originalName: record.audio?.originalName || '',
    };
    const savedMeta = await this.writeLocalAudio(id, bytes, meta);
    await Promise.resolve(this.historyStore.updateCloud(id, {
      audioFileId,
      syncedAt: new Date().toISOString(),
    }));
    return { bytes, mimeType: savedMeta?.mimeType || meta.mimeType, ext: savedMeta?.ext || meta.ext, meta: savedMeta || meta };
  }
}

export {
  DRIVE_SCOPE,
  ROOT_FOLDER_NAME,
  CONVERSATIONS_FOLDER_NAME,
  RECORDINGS_FOLDER_NAME,
  RESUMABLE_CHUNK_BYTES,
  generatePkcePair,
  deriveIosRedirectUri,
  buildGoogleAuthUrl,
  exchangeAuthCode,
  refreshAccessToken,
  GoogleDriveClient,
  DriveSyncManager,
};
