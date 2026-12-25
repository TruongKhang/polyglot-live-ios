import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DRIVE_SCOPE,
  generatePkcePair,
  deriveIosRedirectUri,
  buildGoogleAuthUrl,
  exchangeAuthCode,
  refreshAccessToken,
  GoogleDriveClient,
  DriveSyncManager,
} from '../www/js/drive-sync.js';
import { HistoryStore } from '../www/js/history.js';
import { AudioStore } from '../www/js/audio-store.js';
import { normalizeSettings } from '../www/js/core.js';

test('PKCE, auth URL, iOS redirect URI derivation, and normalizeSettings Drive fields work properly', async () => {
  const pkce = await generatePkcePair();
  assert.ok(pkce.verifier.length >= 43);
  assert.ok(pkce.challenge.length >= 43);
  assert.notEqual(pkce.verifier, pkce.challenge);
  assert.ok(pkce.state.length >= 16);

  const authUrl = new URL(buildGoogleAuthUrl({
    clientId: '12345-abc.apps.googleusercontent.com',
    redirectUri: 'com.googleusercontent.apps.12345-abc:/oauth2redirect',
    codeChallenge: pkce.challenge,
    state: pkce.state,
  }));
  assert.equal(authUrl.searchParams.get('scope'), DRIVE_SCOPE);
  assert.equal(authUrl.searchParams.get('code_challenge_method'), 'S256');

  const ios = deriveIosRedirectUri('12345-abc.apps.googleusercontent.com');
  assert.equal(ios.scheme, 'com.googleusercontent.apps.12345-abc');
  assert.equal(ios.redirectUri, 'com.googleusercontent.apps.12345-abc:/oauth2redirect');
  assert.throws(() => deriveIosRedirectUri('bad-id'), /valid Google OAuth Client ID/);

  const settings = normalizeSettings({ googleDriveClientId: '  123-xyz.apps.googleusercontent.com\n ', googleDriveSyncEnabled: false });
  assert.equal(settings.googleDriveClientId, '123-xyz.apps.googleusercontent.com');
  assert.equal(settings.googleDriveSyncEnabled, false);
});

test('exchangeAuthCode, refreshAccessToken, and GoogleDriveClient resumable upload work identically on iOS', async () => {
  const tokens = await exchangeAuthCode({
    code: 'code-1',
    clientId: 'cid.apps.googleusercontent.com',
    codeVerifier: 'ver-1',
    redirectUri: 'com.googleusercontent.apps.cid:/oauth2redirect',
    fetchImpl: async () => new Response(JSON.stringify({ access_token: 'acc-1', refresh_token: 'ref-1', expires_in: 3600 }), { status: 200 }),
  });
  assert.equal(tokens.accessToken, 'acc-1');
  assert.equal(tokens.refreshToken, 'ref-1');

  await assert.rejects(
    refreshAccessToken({
      refreshToken: 'revoked',
      clientId: 'cid.apps.googleusercontent.com',
      fetchImpl: async () => new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 }),
    }),
    err => err.authExpired === true,
  );

  const chunkSize = 256 * 1024;
  const totalBytes = chunkSize + 512;
  const bytes = new Uint8Array(totalBytes);
  bytes.fill(5);
  const ranges = [];
  const client = new GoogleDriveClient({
    getAccessToken: async () => 'tok-ios',
    fetchImpl: async (url, opts = {}) => {
      const u = String(url);
      if (u.includes('uploadType=resumable')) {
        return new Response('', { status: 200, headers: { location: 'https://upload.example/ios-1' } });
      }
      if (u === 'https://upload.example/ios-1') {
        ranges.push(opts.headers['Content-Range']);
        const match = opts.headers['Content-Range'].match(/bytes (\d+)-(\d+)\/(\d+)/);
        const end = Number(match[2]);
        if (end + 1 < totalBytes) return new Response('', { status: 308, headers: { Range: `bytes=0-${end}` } });
        return new Response(JSON.stringify({ id: 'aud-ios-1', name: 'conv-1.wav' }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    },
  });

  const uploaded = await client.uploadBinaryResumable({
    folderId: 'fld-rec',
    name: 'conv-1.wav',
    mimeType: 'audio/wav',
    bytes,
    chunkSize,
  });
  assert.equal(uploaded.id, 'aud-ios-1');
  assert.equal(ranges.length, 2);
});

test('DriveSyncManager reconciles push, pull (on-demand audio), conflict resolution, and deletes on iOS', async () => {
  let backing = [];
  const historyStore = new HistoryStore({
    storage: {
      async loadAll() { return backing.map(x => structuredClone(x)); },
      async saveAll(items) { backing = items.map(x => structuredClone(x)); },
    },
    maxEntries: 100,
  });
  const audioStore = new AudioStore();

  let nextId = 1;
  const remoteFiles = new Map();
  const makeId = p => `${p}-${nextId++}`;
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();

  const mockFetch = async (url, opts = {}) => {
    const u = String(url);
    const method = opts.method || 'GET';
    if (u.includes('/about?')) {
      return new Response(JSON.stringify({ user: { emailAddress: 'ios@example.com', displayName: 'iOS' } }), { status: 200 });
    }
    if (u.includes('/drive/v3/files?q=')) {
      const q = new URL(u).searchParams.get('q') || '';
      const nameMatch = q.match(/name='([^']+)'/);
      const parentMatch = q.match(/'([^']+)' in parents/);
      const files = [...remoteFiles.values()].filter(f => {
        if (f.trashed) return false;
        if (nameMatch && f.name !== nameMatch[1]) return false;
        if (parentMatch && !f.parents.includes(parentMatch[1])) return false;
        if (q.includes('folder') && f.mimeType !== 'application/vnd.google-apps.folder') return false;
        return true;
      });
      return new Response(JSON.stringify({ files }), { status: 200 });
    }
    if (u.includes('/drive/v3/files?fields=id,name') && method === 'POST') {
      const meta = JSON.parse(opts.body);
      const id = makeId('fld');
      remoteFiles.set(id, { id, name: meta.name, mimeType: meta.mimeType, parents: meta.parents || [], trashed: false });
      return new Response(JSON.stringify({ id, name: meta.name }), { status: 200 });
    }
    if (u.includes('uploadType=multipart')) {
      const raw = opts.body instanceof Uint8Array ? decoder.decode(opts.body) : String(opts.body);
      const parts = raw.split(/\r\n\r\n/);
      const meta = JSON.parse(parts[1].split(/\r\n--/)[0]);
      const jsonBody = parts[2].split(/\r\n--/)[0];
      const fileMatch = u.match(/\/files\/([^?]+)/);
      const id = fileMatch ? decodeURIComponent(fileMatch[1]) : makeId('convf');
      remoteFiles.set(id, {
        id,
        name: meta.name,
        mimeType: 'application/json',
        parents: meta.parents || [],
        appProperties: meta.appProperties || {},
        modifiedTime: new Date().toISOString(),
        bytes: encoder.encode(jsonBody),
        trashed: false,
      });
      return new Response(JSON.stringify({ id, name: meta.name, appProperties: meta.appProperties }), { status: 200 });
    }
    if (u.includes('uploadType=resumable')) {
      const meta = JSON.parse(opts.body);
      const id = makeId('audf');
      remoteFiles.set(id, {
        id,
        name: meta.name,
        mimeType: meta.mimeType || 'audio/wav',
        parents: meta.parents || [],
        appProperties: meta.appProperties || {},
        modifiedTime: new Date().toISOString(),
        bytes: new Uint8Array(0),
        trashed: false,
      });
      return new Response('', { status: 200, headers: { location: `https://upload.example/${id}` } });
    }
    if (u.startsWith('https://upload.example/') && method === 'PUT') {
      const id = u.split('/').pop();
      const f = remoteFiles.get(id);
      f.bytes = opts.body instanceof Uint8Array ? opts.body.slice() : new Uint8Array(opts.body);
      return new Response(JSON.stringify({ id, name: f.name }), { status: 200 });
    }
    const mediaMatch = u.match(/\/files\/([^?]+)\?alt=media/);
    if (mediaMatch) {
      const f = remoteFiles.get(decodeURIComponent(mediaMatch[1]));
      if (!f || f.trashed) return new Response('missing', { status: 404 });
      return new Response(f.bytes, { status: 200 });
    }
    const fileOpMatch = u.match(/\/files\/([^?]+)/);
    if (fileOpMatch && method === 'GET') {
      const f = remoteFiles.get(decodeURIComponent(fileOpMatch[1]));
      if (!f || f.trashed) return new Response('missing', { status: 404 });
      return new Response(JSON.stringify({ id: f.id, trashed: f.trashed }), { status: 200 });
    }
    if (fileOpMatch && method === 'PATCH') {
      const f = remoteFiles.get(decodeURIComponent(fileOpMatch[1]));
      if (f) f.trashed = true;
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    return new Response('unhandled', { status: 404 });
  };

  let savedAuth = null;
  let savedState = { folders: null, pendingDeletes: {}, lastSyncAt: '' };
  const mgr = new DriveSyncManager({
    historyStore,
    audioStore,
    loadAuth: () => savedAuth,
    saveAuth: a => { savedAuth = a; },
    clearAuth: () => { savedAuth = null; },
    loadSyncState: () => savedState,
    saveSyncState: s => { savedState = s; },
    getClientConfig: () => ({ clientId: 'cid.apps.googleusercontent.com', syncEnabled: true }),
    fetchImpl: mockFetch,
  });

  await mgr.connectWithTokens({ accessToken: 'tok', refreshToken: 'ref', expiresAt: Date.now() + 3600_000 });
  const folders = savedState.folders;

  const meta = await audioStore.save('conv-ios-local', new Uint8Array(600), { mimeType: 'audio/wav', durationSec: 1 });
  await historyStore.save({
    id: 'conv-ios-local',
    title: 'iOS Local',
    updatedAt: '2026-12-25T10:00:00.000Z',
    segments: [{ id: 's1', text: 'hi', translation: 'hi', start: 0, end: 1 }],
    audio: meta,
  });

  const rAudId = makeId('audf');
  remoteFiles.set(rAudId, {
    id: rAudId,
    name: 'conv-desk-1.wav',
    mimeType: 'audio/wav',
    parents: [folders.recordingsId],
    appProperties: { polyglotId: 'conv-desk-1', polyglotType: 'audio' },
    modifiedTime: '2026-12-25T10:05:00.000Z',
    bytes: new Uint8Array(1234),
    trashed: false,
  });
  const rConvId = makeId('convf');
  remoteFiles.set(rConvId, {
    id: rConvId,
    name: 'conv-desk-1.json',
    mimeType: 'application/json',
    parents: [folders.conversationsId],
    appProperties: { polyglotId: 'conv-desk-1', polyglotType: 'conversation', polyglotUpdatedAt: '2026-12-25T10:05:00.000Z' },
    modifiedTime: '2026-12-25T10:05:00.000Z',
    bytes: encoder.encode(JSON.stringify({
      id: 'conv-desk-1',
      title: 'From Desktop',
      updatedAt: '2026-12-25T10:05:00.000Z',
      segments: [{ id: 'd1', text: '데스크톱 회의', translation: 'Desktop meeting', start: 0, end: 2 }],
      audio: { mimeType: 'audio/wav', ext: 'wav', sizeBytes: 1234, durationSec: 2, source: 'recorded' },
    })),
    trashed: false,
  });

  const syncRes = await mgr.syncNow();
  assert.equal(syncRes.uploaded, 1);
  assert.equal(syncRes.downloaded, 1);
  assert.equal((await historyStore.get('conv-desk-1')).title, 'From Desktop');
  assert.equal(await audioStore.get('conv-desk-1'), null);

  const fetchedAudio = await mgr.ensureLocalAudio('conv-desk-1');
  assert.equal(fetchedAudio.bytes.byteLength, 1234);
  assert.ok(await audioStore.get('conv-desk-1'));

  const localAfter = await historyStore.get('conv-ios-local');
  await historyStore.delete('conv-ios-local');
  await mgr.queueDelete('conv-ios-local', localAfter.cloud);
  assert.equal(remoteFiles.get(localAfter.cloud.conversationFileId).trashed, true);
  assert.equal(remoteFiles.get(localAfter.cloud.audioFileId).trashed, true);
});
