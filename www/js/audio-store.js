import { encodeWav } from './vad.js';

const DB_NAME = 'polyglot-live-db';
const DB_VERSION = 2;
const CONVERSATIONS_STORE = 'conversations';
const KEYSTORE_STORE = 'keystore';
const RECORDINGS_STORE = 'recordings';
const ID_RE = /^conv-[a-z0-9-]{1,64}$/i;
const MIN_RECORDING_SEC = 0.3;
const MAX_RECORDING_BYTES = 120 * 1024 * 1024;

const ALLOWED_AUDIO_MIMES = Object.freeze({
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/wave': 'wav',
  'audio/mp4': 'm4a',
  'audio/m4a': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/ogg': 'ogg',
  'audio/webm': 'webm',
  'audio/flac': 'flac',
  'audio/x-flac': 'flac',
  'audio/aac': 'aac',
});

const EXT_TO_MIME = Object.freeze({
  wav: 'audio/wav',
  m4a: 'audio/mp4',
  mp4: 'audio/mp4',
  mp3: 'audio/mpeg',
  ogg: 'audio/ogg',
  webm: 'audio/webm',
  flac: 'audio/flac',
  aac: 'audio/aac',
});

function canonicalMime(mimeType, ext = '') {
  const cleanMime = typeof mimeType === 'string' ? mimeType.split(';')[0].trim().toLowerCase() : '';
  if (cleanMime && Object.hasOwn(ALLOWED_AUDIO_MIMES, cleanMime)) {
    if (cleanMime === 'audio/x-wav' || cleanMime === 'audio/wave') return 'audio/wav';
    if (cleanMime === 'audio/x-m4a' || cleanMime === 'audio/m4a') return 'audio/mp4';
    if (cleanMime === 'audio/mp3') return 'audio/mpeg';
    if (cleanMime === 'audio/x-flac') return 'audio/flac';
    return cleanMime;
  }
  const cleanExt = String(ext || '').replace(/^\./, '').trim().toLowerCase();
  return EXT_TO_MIME[cleanExt] || '';
}

function extFromName(filename = '') {
  const idx = String(filename || '').lastIndexOf('.');
  if (idx === -1) return '';
  return String(filename).slice(idx + 1).toLowerCase();
}

function mimeToExt(mimeType, fallbackName = '') {
  const cleanMime = typeof mimeType === 'string' ? mimeType.split(';')[0].trim().toLowerCase() : '';
  if (cleanMime && Object.hasOwn(ALLOWED_AUDIO_MIMES, cleanMime)) {
    return ALLOWED_AUDIO_MIMES[cleanMime];
  }
  const nameExt = extFromName(fallbackName);
  return Object.hasOwn(EXT_TO_MIME, nameExt) ? nameExt : 'wav';
}

function baseName(filename = '') {
  return String(filename || '').split(/[\\/]/).pop().slice(0, 180);
}

function normalizeAudioMeta(input) {
  if (!input || typeof input !== 'object') return null;
  const ext = typeof input.ext === 'string' && Object.hasOwn(EXT_TO_MIME, input.ext.replace(/^\./, '').toLowerCase())
    ? input.ext.replace(/^\./, '').toLowerCase()
    : mimeToExt(input.mimeType, input.originalName);
  const mimeType = canonicalMime(input.mimeType, ext) || EXT_TO_MIME[ext] || 'audio/wav';
  const sizeBytes = Number.isFinite(input.sizeBytes) && input.sizeBytes >= 0 ? Math.floor(input.sizeBytes) : 0;
  const durationSec = Number.isFinite(input.durationSec) && input.durationSec >= 0 ? Number(input.durationSec.toFixed(2)) : 0;
  const sampleRate = Number.isFinite(input.sampleRate) && input.sampleRate > 0 ? Math.round(input.sampleRate) : 16000;
  const channels = Number.isInteger(input.channels) && input.channels > 0 && input.channels <= 8 ? input.channels : 1;
  const source = input.source === 'imported' ? 'imported' : 'recorded';
  const originalName = typeof input.originalName === 'string' ? baseName(input.originalName) : '';
  return {
    mimeType,
    ext,
    sizeBytes,
    durationSec,
    sampleRate,
    channels,
    source,
    ...(originalName ? { originalName } : {}),
  };
}

function toUint8Array(data) {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return new Uint8Array(0);
}

class SessionAudioRecorder {
  constructor(sampleRate = 16000, channels = 1, options = {}) {
    this.sampleRate = Number.isFinite(sampleRate) && sampleRate > 0 ? Math.round(sampleRate) : 16000;
    this.channels = Number.isInteger(channels) && channels > 0 && channels <= 8 ? channels : 1;
    this.maxBytes = Number.isFinite(options.maxBytes) && options.maxBytes > 0 ? options.maxBytes : MAX_RECORDING_BYTES;
    this.chunks = [];
    this.totalBytes = 0;
    this.finalized = false;
    this.discarded = false;
  }

  append(chunk) {
    if (this.finalized || this.discarded) return;
    const raw = toUint8Array(chunk);
    const frameBytes = this.channels * 2;
    const alignedLen = raw.byteLength - (raw.byteLength % frameBytes);
    if (alignedLen <= 0) return;
    const remaining = this.maxBytes - this.totalBytes;
    if (remaining <= 0) return;
    const cappedLen = Math.min(alignedLen, remaining - (remaining % frameBytes));
    if (cappedLen <= 0) return;
    const copy = new Uint8Array(cappedLen);
    copy.set(raw.subarray(0, cappedLen));
    this.chunks.push(copy);
    this.totalBytes += cappedLen;
  }

  getDurationSec() {
    const bytesPerSec = this.sampleRate * this.channels * 2;
    return bytesPerSec > 0 ? this.totalBytes / bytesPerSec : 0;
  }

  hasAudio() {
    return !this.discarded && this.getDurationSec() >= MIN_RECORDING_SEC;
  }

  finalize() {
    if (this.finalized || this.discarded) return null;
    if (!this.hasAudio()) {
      this.discard();
      return null;
    }
    const pcm = new Uint8Array(this.totalBytes);
    let offset = 0;
    for (const chunk of this.chunks) {
      pcm.set(chunk, offset);
      offset += chunk.byteLength;
    }
    this.chunks = [];
    this.finalized = true;
    const wavBytes = encodeWav(pcm, this.sampleRate, this.channels);
    const durationSec = Number((this.totalBytes / (this.sampleRate * this.channels * 2)).toFixed(2));
    return {
      bytes: wavBytes,
      mimeType: 'audio/wav',
      ext: 'wav',
      sizeBytes: wavBytes.byteLength,
      durationSec,
      sampleRate: this.sampleRate,
      channels: this.channels,
      source: 'recorded',
    };
  }

  discard() {
    this.discarded = true;
    this.chunks = [];
    this.totalBytes = 0;
  }
}

function openAudioDatabase(dbName = DB_NAME) {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(dbName, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(CONVERSATIONS_STORE)) {
        db.createObjectStore(CONVERSATIONS_STORE, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(KEYSTORE_STORE)) {
        db.createObjectStore(KEYSTORE_STORE, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(RECORDINGS_STORE)) {
        db.createObjectStore(RECORDINGS_STORE, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Failed to open audio database.'));
  });
}

function createIndexedDbAdapter(dbName = DB_NAME) {
  let dbPromise = null;
  const getDb = () => {
    if (!dbPromise) {
      dbPromise = openAudioDatabase(dbName).catch(err => {
        dbPromise = null;
        throw err;
      });
    }
    return dbPromise;
  };

  return {
    async put(entry) {
      const db = await getDb();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(RECORDINGS_STORE, 'readwrite');
        tx.objectStore(RECORDINGS_STORE).put(entry);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error || new Error('Failed to save audio recording.'));
        tx.onabort = () => reject(tx.error || new Error('Failed to save audio recording.'));
      });
    },
    async get(id) {
      const db = await getDb();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(RECORDINGS_STORE, 'readonly');
        const req = tx.objectStore(RECORDINGS_STORE).get(id);
        req.onsuccess = () => resolve(req.result ?? null);
        req.onerror = () => reject(req.error || new Error('Failed to read audio recording.'));
      });
    },
    async delete(id) {
      const db = await getDb();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(RECORDINGS_STORE, 'readwrite');
        tx.objectStore(RECORDINGS_STORE).delete(id);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error || new Error('Failed to delete audio recording.'));
        tx.onabort = () => reject(tx.error || new Error('Failed to delete audio recording.'));
      });
    },
  };
}

function createMemoryAdapter() {
  const map = new Map();
  return {
    async put(entry) {
      map.set(entry.id, {
        id: entry.id,
        bytes: entry.bytes instanceof Uint8Array ? entry.bytes.slice() : entry.bytes,
        meta: entry.meta ? structuredClone(entry.meta) : null,
      });
    },
    async get(id) {
      const entry = map.get(id);
      if (!entry) return null;
      return {
        id: entry.id,
        bytes: entry.bytes instanceof Uint8Array ? entry.bytes.slice() : entry.bytes,
        meta: entry.meta ? structuredClone(entry.meta) : null,
      };
    },
    async delete(id) {
      map.delete(id);
    },
  };
}

class AudioStore {
  constructor(options = {}) {
    const storage = options?.storage || null;
    const dbName = options?.dbName || DB_NAME;
    this.adapter = storage || (typeof indexedDB !== 'undefined' ? createIndexedDbAdapter(dbName) : createMemoryAdapter());
  }

  async save(id, data, meta = {}) {
    if (typeof id !== 'string' || !ID_RE.test(id)) {
      throw new Error('Invalid conversation ID.');
    }
    const bytes = toUint8Array(data);
    if (!bytes.byteLength) {
      throw new Error('Audio data is empty.');
    }
    const ext = mimeToExt(meta.mimeType, meta.originalName);
    const mimeType = canonicalMime(meta.mimeType, ext);
    if (!mimeType || !Object.hasOwn(EXT_TO_MIME, ext)) {
      throw new Error('Unsupported audio file format.');
    }
    const cleanMeta = normalizeAudioMeta({
      ...meta,
      ext,
      mimeType,
      sizeBytes: bytes.byteLength,
    });
    const storedBytes = bytes.slice();
    await this.adapter.put({ id, bytes: storedBytes, meta: cleanMeta });
    return cleanMeta;
  }

  async get(id) {
    if (typeof id !== 'string' || !ID_RE.test(id)) return null;
    const entry = await this.adapter.get(id);
    if (!entry) return null;
    let bytes = entry.bytes;
    if (typeof Blob !== 'undefined' && bytes instanceof Blob) {
      bytes = new Uint8Array(await bytes.arrayBuffer());
    } else {
      bytes = toUint8Array(bytes);
    }
    if (!bytes.byteLength) return null;
    return {
      id: entry.id,
      bytes,
      meta: normalizeAudioMeta(entry.meta) || { mimeType: 'audio/wav', ext: 'wav', sizeBytes: bytes.byteLength, durationSec: 0, sampleRate: 16000, channels: 1, source: 'recorded' },
    };
  }

  async delete(id) {
    if (typeof id !== 'string' || !ID_RE.test(id)) return false;
    const existing = await this.adapter.get(id);
    await this.adapter.delete(id);
    return Boolean(existing);
  }

  async remove(id) {
    return this.delete(id);
  }
}

export {
  ALLOWED_AUDIO_MIMES,
  EXT_TO_MIME,
  normalizeAudioMeta,
  SessionAudioRecorder,
  AudioStore,
};
