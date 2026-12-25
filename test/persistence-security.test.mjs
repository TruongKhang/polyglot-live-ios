import { test } from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { HistoryStore, sanitizeConversation, sanitizeSegment, sanitizeSummary } from '../www/js/history.js';
import { SessionAudioRecorder, AudioStore } from '../www/js/audio-store.js';
import { EncryptedKeyStore } from '../www/js/security.js';
import { LANGUAGES } from '../www/js/core.js';

function createKvStorageMock() {
  const map = new Map();
  let cryptoKey = null;
  return {
    map,
    async getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    async setItem(key, value) {
      map.set(key, String(value));
    },
    async removeItem(key) {
      map.delete(key);
    },
    async getCryptoKey() {
      return cryptoKey;
    },
    async setCryptoKey(key) {
      cryptoKey = key;
    },
    async removeCryptoKey() {
      cryptoKey = null;
    },
    snapshot() {
      return JSON.stringify([...map.entries()]);
    },
  };
}

test('sanitizeConversation normalizes fields, speaker counts, and segment bounds', () => {
  const clean = sanitizeConversation({
    id: 'bad id!',
    source: 'ko',
    target: 'en',
    duration: -5,
    segments: [
      { id: 's1', text: '  안녕  ', translation: 'Hello', speaker: 0, language: 'ko', target: 'en', start: 1, end: 2, final: true, done: true, refined: true },
      { id: 's2', text: '   ', translation: 'ignored' },
      { id: 's3', text: 'Hi', translation: 'Hi', speaker: 1, language: 'en', target: 'en', start: 3, end: 4, final: true, done: true },
    ],
    summary: { status: 'ready', title: 'Greeting', overview: 'Said hello.', keyPoints: ['Greeted'], actionItems: [] },
  });

  assert.match(clean.id, /^conv-/);
  assert.equal(clean.duration, 0);
  assert.equal(clean.captionCount, 2);
  assert.equal(clean.speakerCount, 2);
  assert.equal(clean.segments[0].text, '안녕');
  assert.equal(clean.segments[0].refined, true);
  assert.equal(clean.title, 'Greeting');

  assert.equal(sanitizeSegment({ text: '   ' }), null);
  assert.equal(sanitizeSummary({ status: 'bad', keyPoints: [' a ', 123, ''] }).status, 'pending');
});

test('HistoryStore CRUD, newest-first sort, 100-entry cap, 6000-char searchText, search matching, and corrupt recovery', async () => {
  let backing = [];
  const adapter = {
    async loadAll() {
      return backing.map(x => structuredClone(x));
    },
    async saveAll(items) {
      backing = items.map(x => structuredClone(x));
    },
  };

  const store = new HistoryStore(adapter, 2);
  assert.deepEqual(await store.list(), []);

  const first = await store.save({
    id: 'conv-1',
    title: 'First chat',
    createdAt: '2026-12-17T10:00:00.000Z',
    endedAt: '2026-12-17T10:05:00.000Z',
    duration: 300,
    source: 'ko',
    target: 'en',
    segments: [{ id: 'a', text: '안녕', translation: 'Hello', start: 0, end: 1, final: true, done: true }],
    summary: { status: 'pending' },
  });

  const second = await store.save({
    id: 'conv-2',
    title: 'Second chat',
    createdAt: '2026-12-17T11:00:00.000Z',
    endedAt: '2026-12-17T11:10:00.000Z',
    duration: 600,
    source: 'vi',
    target: 'en',
    segments: [{ id: 'b', text: 'Xin chào', translation: 'Hello', start: 0, end: 1, final: true, done: true }],
    summary: { status: 'pending' },
  });

  const reloaded = new HistoryStore(adapter, 2);
  const listed = await reloaded.list();
  assert.deepEqual(listed.map(i => i.id), [second.id, first.id]);
  assert.match(listed[1].searchText, /안녕/);
  assert.match(listed[0].searchText, /Xin chào/);

  const updated = await reloaded.updateSummary('conv-1', {
    status: 'ready',
    title: 'Design Review Kickoff',
    overview: 'Reviewed the design.',
    keyPoints: ['Approved layout'],
    actionItems: ['Share mockups'],
  });
  assert.equal(updated.title, 'Design Review Kickoff');
  assert.equal((await reloaded.get('conv-1')).summary.overview, 'Reviewed the design.');

  // Verify search fields cover title, overview/summary, transcript (searchText), and language.
  const searchRows = await reloaded.list();
  const matchesQuery = (row, q) => {
    const hay = `${row.title} ${row.overview} ${row.searchText} ${LANGUAGES[row.source] || row.source} ${LANGUAGES[row.target] || row.target}`.toLowerCase();
    return hay.includes(q.toLowerCase());
  };
  assert.ok(searchRows.some(r => matchesQuery(r, 'Design Review')));
  assert.ok(searchRows.some(r => matchesQuery(r, 'Reviewed the design')));
  assert.ok(searchRows.some(r => matchesQuery(r, 'Xin chào')));
  assert.ok(searchRows.some(r => matchesQuery(r, 'Vietnamese')));

  // Adding a 3rd entry evicts the oldest entry beyond maxEntries=2.
  await reloaded.save({
    id: 'conv-3',
    title: 'Third chat',
    endedAt: '2026-12-17T12:00:00.000Z',
    segments: [{ id: 'c', text: 'Test', translation: 'Test', start: 0, end: 1 }],
  });
  assert.equal((await reloaded.list()).length, 2);
  assert.equal(await reloaded.delete('conv-3'), true);
  assert.equal(await reloaded.remove('missing'), false);

  // Default 100-entry cap & 6000-char searchText truncation.
  const defaultStore = new HistoryStore();
  assert.equal(defaultStore.maxEntries, 100);
  const longText = 'word '.repeat(2000);
  await defaultStore.save({
    id: 'conv-long',
    title: 'Long',
    segments: [{ id: 'l1', text: longText, translation: longText, start: 0, end: 1 }],
  });
  const longList = await defaultStore.list();
  assert.equal(longList[0].searchText.length, 6000);

  for (let i = 0; i < 105; i++) {
    await defaultStore.save({
      id: `conv-cap-${i}`,
      title: `Chat ${i}`,
      endedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
      segments: [{ id: `s-${i}`, text: `msg ${i}`, translation: `tr ${i}`, start: 0, end: 1 }],
    });
  }
  assert.equal((await defaultStore.list()).length, 100);

  // Failing/corrupt adapter falls back cleanly to empty list.
  const corruptStore = new HistoryStore({
    async loadAll() { throw new Error('corrupt DB'); },
    async saveAll() {},
  });
  assert.deepEqual(await corruptStore.list(), []);
});

test('HistoryStore caches multiple summary levels non-destructively and migrates legacy records', async () => {
  const legacy = sanitizeConversation({
    id: 'conv-legacy',
    title: 'Legacy Chat',
    segments: [{ id: 's1', text: 'Hi', translation: 'Hi', start: 0, end: 1 }],
    summary: { status: 'ready', title: 'Legacy Summary', overview: 'Old format summary.', keyPoints: ['One'] },
  });
  assert.equal(legacy.summary.level, 'standard');
  assert.equal(legacy.summary.levels.standard.status, 'ready');
  assert.equal(legacy.summary.levels.standard.overview, 'Old format summary.');

  let backing = [];
  const store = new HistoryStore({
    async loadAll() { return backing.map(x => structuredClone(x)); },
    async saveAll(items) { backing = items.map(x => structuredClone(x)); },
  }, 10);

  await store.save({
    id: 'conv-multi',
    title: 'Fallback Title',
    endedAt: '2026-12-22T10:00:00.000Z',
    segments: [{ id: 's1', text: 'Discussion', translation: 'Discussion', start: 0, end: 60 }],
    summary: { status: 'pending' },
  });

  const withStandard = await store.updateSummary('conv-multi', {
    level: 'standard',
    status: 'ready',
    title: 'Product Roadmap Review',
    overview: 'Standard overview paragraph.',
    sections: [{ heading: 'Q1 Goals', timeRange: '00:00 – 01:00', summary: 'Aligned on goals.', bullets: ['Ship v2'] }],
    keyPoints: ['Ship v2'],
    actionItems: ['Finalize specs'],
    openQuestions: ['Pricing tier?'],
  });
  assert.equal(withStandard.title, 'Product Roadmap Review');
  assert.equal(withStandard.summary.levels.standard.sections.length, 1);

  const withDetailed = await store.updateSummary('conv-multi', {
    level: 'detailed',
    status: 'ready',
    title: 'Detailed Product Roadmap Review',
    overview: 'D'.repeat(6500),
    sections: [{ heading: 'Deep Dive', timeRange: '00:00 – 01:00', summary: 'Detailed notes.', bullets: ['Detail 1', 'Detail 2'] }],
    keyPoints: Array.from({ length: 16 }, (_, i) => `Point ${i + 1}`),
    actionItems: Array.from({ length: 14 }, (_, i) => `Action ${i + 1}`),
    openQuestions: ['Risk A?', 'Risk B?'],
  });
  assert.equal(withDetailed.summary.overview.length, 6500);
  assert.equal(withDetailed.summary.keyPoints.length, 16);
  assert.equal(withDetailed.summary.actionItems.length, 14);
  assert.equal(withDetailed.summary.levels.standard.overview, 'Standard overview paragraph.');

  const afterFailedBrief = await store.updateSummary('conv-multi', {
    level: 'brief',
    status: 'failed',
    error: 'Gemini busy.',
  });
  assert.equal(afterFailedBrief.title, 'Detailed Product Roadmap Review');
  assert.equal(afterFailedBrief.summary.levels.brief.status, 'failed');
  assert.equal(afterFailedBrief.summary.levels.standard.status, 'ready');
  assert.equal(afterFailedBrief.summary.levels.detailed.status, 'ready');

  const listed = await store.list();
  assert.equal(listed[0].summaryStatus, 'ready');
  assert.equal(listed[0].overview, 'Standard overview paragraph.');
  assert.match(listed[0].searchText, /Deep Dive/);
});

test('HistoryStore.save evicts the oldest entry by timestamp even when adapter loadAll returns records sorted ascending by id', async () => {
  const byId = new Map();
  const idbLikeAdapter = {
    async loadAll() {
      // Simulate IndexedDB objectStore.getAll(), which returns records sorted ascending by primary key (id), not by endedAt.
      return [...byId.values()]
        .sort((a, b) => a.id.localeCompare(b.id))
        .map(item => structuredClone(item));
    },
    async saveAll(items) {
      byId.clear();
      for (const item of items) {
        byId.set(item.id, structuredClone(item));
      }
    },
  };

  const store = new HistoryStore(idbLikeAdapter, 2);

  // Use ids whose lexicographical order differs from chronological endedAt order:
  // 'conv-a-newest' < 'conv-b-oldest' < 'conv-c-middle' by id, while oldest is conv-b-oldest.
  await store.save({
    id: 'conv-b-oldest',
    title: 'Oldest chat',
    endedAt: '2026-12-17T09:00:00.000Z',
    segments: [{ id: 's1', text: 'first', translation: 'first', start: 0, end: 1 }],
  });
  await store.save({
    id: 'conv-a-newest',
    title: 'Middle-then-newest chat',
    endedAt: '2026-12-17T11:00:00.000Z',
    segments: [{ id: 's2', text: 'second', translation: 'second', start: 0, end: 1 }],
  });
  await store.save({
    id: 'conv-c-middle',
    title: 'Latest saved (middle time)',
    endedAt: '2026-12-17T10:00:00.000Z',
    segments: [{ id: 's3', text: 'third', translation: 'third', start: 0, end: 1 }],
  });

  const listed = await store.list();
  assert.deepEqual(listed.map(item => item.id), ['conv-a-newest', 'conv-c-middle']);
  assert.equal(await store.get('conv-b-oldest'), null);
});

test('EncryptedKeyStore encrypts with non-extractable WebCrypto AES-GCM key, leaves no plaintext, and supports remember=false & forgetKeys', async () => {
  const kv = createKvStorageMock();
  const secrets = {
    gemini: 'AIzaSyTestSecretGeminiKey_1234567890',
    deepgram: 'dg_secret_token_abcdef_987654',
    groq: 'gsk_secret_groq_key_zyxwvut',
    soniox: '',
  };

  const store = new EncryptedKeyStore({ storage: kv, crypto: webcrypto });
  const saveRes = await store.saveKeys(secrets, { remember: true });
  assert.deepEqual(saveRes, {
    remembered: true,
    encrypted: true,
    hasGemini: true,
    hasDeepgram: true,
    hasGroq: true,
  });

  // Non-extractable AES-GCM-256 CryptoKey verified.
  const storedKey = await kv.getCryptoKey();
  assert.ok(storedKey);
  assert.equal(storedKey.extractable, false);
  assert.equal(storedKey.algorithm.name, 'AES-GCM');
  assert.equal(storedKey.algorithm.length, 256);

  // No plaintext substring appears anywhere in persisted storage.
  const dumped = kv.snapshot();
  assert.ok(dumped.includes('ciphertext'));
  assert.ok(dumped.includes('iv'));
  assert.equal(dumped.includes(secrets.gemini), false);
  assert.equal(dumped.includes(secrets.deepgram), false);
  assert.equal(dumped.includes(secrets.groq), false);

  // Reload in a fresh store sharing the same encrypted storage & key.
  const reloaded = new EncryptedKeyStore({ storage: kv, crypto: webcrypto });
  const loaded = await reloaded.loadKeys();
  assert.deepEqual(loaded, secrets);

  // remember: false keeps keys in memory and wipes persisted encrypted records.
  const memOnly = await reloaded.saveKeys(secrets, { remember: false });
  assert.equal(memOnly.remembered, false);
  assert.deepEqual(reloaded.getMemoryKeys(), secrets);
  assert.equal(kv.map.size, 0);
  assert.equal(await kv.getCryptoKey(), null);

  // Re-save then forgetKeys() wipes both memory and persisted storage.
  await reloaded.saveKeys(secrets, { remember: true });
  assert.equal(kv.map.size, 1);
  const forgot = await reloaded.forgetKeys();
  assert.equal(forgot.remembered, false);
  assert.equal(forgot.hasGemini, false);
  assert.deepEqual(reloaded.getMemoryKeys(), { gemini: '', deepgram: '', groq: '', soniox: '' });
  assert.equal(kv.map.size, 0);
  assert.equal(await kv.getCryptoKey(), null);

  await assert.rejects(
    reloaded.saveKeys({ gemini: 'bad\nkey' }, { remember: true }),
    /invalid characters/,
  );
});

test('EncryptedKeyStore delegates to native iOS Keychain plugin when available', async () => {
  const keychain = new Map();
  const calls = [];
  const nativePlugin = {
    async saveSecret({ service, account, value }) {
      calls.push({ op: 'save', service, account });
      keychain.set(`${service}:${account}`, value);
      return { ok: true };
    },
    async loadSecret({ service, account }) {
      calls.push({ op: 'load', service, account });
      return { value: keychain.get(`${service}:${account}`) ?? null };
    },
    async deleteSecret({ service, account }) {
      calls.push({ op: 'delete', service, account });
      keychain.delete(`${service}:${account}`);
      return { ok: true };
    },
  };

  const kv = createKvStorageMock();
  const store = new EncryptedKeyStore({ nativePlugin, storage: kv, crypto: webcrypto });
  const secrets = { gemini: 'gem-native-1', deepgram: 'dg-native-2', groq: 'groq-native-3', soniox: '' };

  await store.saveKeys(secrets, { remember: true });
  assert.equal(kv.map.size, 0, 'native Keychain mode should not write WebCrypto storage records');
  assert.equal(calls.at(-1).op, 'save');

  const fresh = new EncryptedKeyStore({ nativePlugin, storage: kv, crypto: webcrypto });
  assert.deepEqual(await fresh.loadKeys(), secrets);

  await fresh.saveKeys(secrets, { remember: false });
  assert.equal(keychain.size, 0);
  assert.deepEqual(fresh.getMemoryKeys(), secrets);

  await fresh.saveKeys(secrets, { remember: true });
  await fresh.forgetKeys();
  assert.equal(keychain.size, 0);
  assert.deepEqual(fresh.getMemoryKeys(), { gemini: '', deepgram: '', groq: '', soniox: '' });
});

test('SessionAudioRecorder encodes WAV, discards short clips, and AudioStore + HistoryStore onRemove/updateSegments work together', async () => {
  const shortRec = new SessionAudioRecorder(16000, 1);
  shortRec.append(new Uint8Array(16000 * 2 * 0.1));
  assert.equal(shortRec.hasAudio(), false);
  assert.equal(shortRec.finalize(), null);

  const rec = new SessionAudioRecorder(16000, 1);
  rec.append(new Uint8Array(24000));
  rec.append(new Uint8Array(24000));
  assert.equal(rec.hasAudio(), true);
  const finalized = rec.finalize();
  assert.ok(finalized);
  assert.equal(finalized.mimeType, 'audio/wav');
  assert.equal(finalized.bytes.byteLength, 44 + 48000);
  assert.equal(finalized.durationSec, 1.5);

  const audioStore = new AudioStore();
  const removed = [];
  let backing = [];
  const historyStore = new HistoryStore({
    storage: {
      async loadAll() { return backing.map(x => structuredClone(x)); },
      async saveAll(items) { backing = items.map(x => structuredClone(x)); },
    },
    maxEntries: 2,
    onRemove: async id => {
      removed.push(id);
      await audioStore.delete(id);
    },
  });

  const meta1 = await audioStore.save('conv-ios-1', finalized.bytes, finalized);
  await historyStore.save({
    id: 'conv-ios-1',
    title: 'iOS Chat 1',
    endedAt: '2026-12-20T10:00:00.000Z',
    duration: 1.5,
    segments: [{ id: 's1', text: 'old', translation: 'old', start: 0, end: 1 }],
    audio: meta1,
    summary: { status: 'ready', level: 'standard', overview: 'Old summary.' },
  });

  const loadedAudio = await audioStore.get('conv-ios-1');
  assert.ok(loadedAudio);
  assert.equal(loadedAudio.bytes.byteLength, 44 + 48000);

  const list = await historyStore.list();
  assert.equal(list[0].hasAudio, true);
  assert.equal(list[0].audioRefined, false);

  const updated = await historyStore.updateSegments('conv-ios-1', [
    { text: '안녕하세요', translation: 'Hello', speaker: 0, language: 'ko', start: 0, end: 2 },
    { text: '네', translation: 'Yes', speaker: 1, language: 'ko', start: 2, end: 3 },
  ]);
  assert.equal(updated.audioRefined, true);
  assert.equal(updated.captionCount, 2);
  assert.equal(updated.speakerCount, 2);
  assert.equal(updated.summary.status, 'pending');
  assert.equal(updated.originalSegments.length, 1);
  assert.equal(updated.originalSegments[0].text, 'old');
  assert.equal(updated.originalDuration, 1.5);

  const updatedAgain = await historyStore.updateSegments('conv-ios-1', [
    { text: '두번째', translation: 'Second', speaker: 0, language: 'ko', start: 0, end: 8 },
  ]);
  assert.equal(updatedAgain.originalSegments.length, 1);
  assert.equal(updatedAgain.originalSegments[0].text, 'old');

  const restored = await historyStore.restoreOriginalSegments('conv-ios-1');
  assert.equal(restored.audioRefined, false);
  assert.equal(restored.audioRefinedAt, '');
  assert.equal(restored.segments.length, 1);
  assert.equal(restored.segments[0].text, 'old');
  assert.equal(restored.duration, 1.5);
  assert.deepEqual(restored.originalSegments, []);
  assert.equal(restored.originalDuration, 0);
  assert.equal(restored.summary.status, 'pending');
  assert.equal(await historyStore.restoreOriginalSegments('conv-ios-1'), null);

  // Save 2 more newer chats -> evicts conv-ios-1 and triggers onRemove -> deletes audio
  await historyStore.save({ id: 'conv-ios-2', title: 'iOS Chat 2', endedAt: '2026-12-20T11:00:00.000Z', segments: [{ id: 's2', text: '2', start: 0, end: 1 }] });
  await historyStore.save({ id: 'conv-ios-3', title: 'iOS Chat 3', endedAt: '2026-12-20T12:00:00.000Z', segments: [{ id: 's3', text: '3', start: 0, end: 1 }] });
  assert.ok(removed.includes('conv-ios-1'));
  assert.equal(await audioStore.get('conv-ios-1'), null);

  await assert.rejects(() => audioStore.save('../evil', new Uint8Array(10), { mimeType: 'audio/wav' }), /Invalid conversation ID/);
});

test('EncryptedKeyStore encrypts Google Drive auth tokens without exposing plaintext or affecting API keys', async () => {
  const kv = createKvStorageMock();
  const store = new EncryptedKeyStore({ storage: kv, crypto: webcrypto });
  await store.saveKeys({ gemini: 'gem-1', deepgram: '', groq: '', soniox: '' }, { remember: true });

  const driveAuth = {
    refreshToken: '1//secret-refresh-token-xyz',
    accessToken: 'ya29.secret-access-token',
    expiresAt: Date.now() + 3600_000,
    email: 'owner@example.com',
    displayName: 'Owner',
  };
  await store.saveDriveAuth(driveAuth);
  const dump = kv.snapshot();
  assert.equal(dump.includes(driveAuth.refreshToken), false);
  assert.equal(dump.includes(driveAuth.accessToken), false);

  const loaded = await store.loadDriveAuth();
  assert.equal(loaded.refreshToken, driveAuth.refreshToken);
  assert.equal(loaded.email, 'owner@example.com');
  assert.equal((await store.loadKeys()).gemini, 'gem-1');

  await store.clearDriveAuth();
  assert.equal(await store.loadDriveAuth(), null);
  assert.equal((await store.loadKeys()).gemini, 'gem-1');
});
