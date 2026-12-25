import { bytesToBase64, base64ToBytes } from './core.js';

const DB_NAME = 'polyglot-live-db';
const DB_VERSION = 2;
const CONVERSATIONS_STORE = 'conversations';
const KEYSTORE_STORE = 'keystore';
const RECORDINGS_STORE = 'recordings';
const RECORD_ID = 'encrypted-keys';
const DRIVE_RECORD_ID = 'encrypted-drive-auth';
const CRYPTO_KEY_ID = 'aes-gcm-key';
const DEFAULT_SERVICE = 'com.polyglotlive.ios.keys';
const DEFAULT_ACCOUNT = 'api-keys';
const DRIVE_ACCOUNT = 'google-drive-auth';

const kvCryptoKeyMap = new WeakMap();
const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();

function emptyKeys() {
  return { gemini: '', deepgram: '', groq: '', soniox: '' };
}

function sanitizeKeyValue(value) {
  if (typeof value !== 'string') return '';
  if (value.length > 2048 || /[\r\n]/.test(value)) {
    throw new Error('The API key contains invalid characters.');
  }
  return value.trim();
}

function sanitizeKeys(input = {}) {
  return {
    gemini: sanitizeKeyValue(input?.gemini),
    deepgram: sanitizeKeyValue(input?.deepgram),
    groq: sanitizeKeyValue(input?.groq),
    soniox: sanitizeKeyValue(input?.soniox),
  };
}

function openKeystoreDatabase(dbName = DB_NAME) {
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
    req.onerror = () => reject(req.error || new Error('Failed to open keystore database.'));
  });
}

function createIndexedDbStorage(dbName = DB_NAME) {
  let dbPromise = null;
  const getDb = () => {
    if (!dbPromise) {
      dbPromise = openKeystoreDatabase(dbName).catch(err => {
        dbPromise = null;
        throw err;
      });
    }
    return dbPromise;
  };

  const getEntry = async id => {
    const db = await getDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(KEYSTORE_STORE, 'readonly');
      const store = tx.objectStore(KEYSTORE_STORE);
      const req = store.get(id);
      req.onsuccess = () => resolve(req.result ?? null);
      req.onerror = () => reject(req.error || new Error('Failed to read keystore entry.'));
    });
  };

  const putEntry = async entry => {
    const db = await getDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(KEYSTORE_STORE, 'readwrite');
      const store = tx.objectStore(KEYSTORE_STORE);
      store.put(entry);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('Failed to write keystore entry.'));
      tx.onabort = () => reject(tx.error || new Error('Failed to write keystore entry.'));
    });
  };

  const deleteEntry = async id => {
    const db = await getDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(KEYSTORE_STORE, 'readwrite');
      const store = tx.objectStore(KEYSTORE_STORE);
      store.delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('Failed to delete keystore entry.'));
      tx.onabort = () => reject(tx.error || new Error('Failed to delete keystore entry.'));
    });
  };

  return {
    async getRecord() {
      const entry = await getEntry(RECORD_ID);
      return entry ? entry.payload : null;
    },
    async setRecord(payload) {
      await putEntry({ id: RECORD_ID, payload });
    },
    async removeRecord() {
      await deleteEntry(RECORD_ID);
    },
    async getCryptoKey() {
      const entry = await getEntry(CRYPTO_KEY_ID);
      return entry ? entry.key : null;
    },
    async setCryptoKey(key) {
      await putEntry({ id: CRYPTO_KEY_ID, key });
    },
    async removeCryptoKey() {
      await deleteEntry(CRYPTO_KEY_ID);
    },
    async getDriveRecord() {
      const entry = await getEntry(DRIVE_RECORD_ID);
      return entry ? entry.payload : null;
    },
    async setDriveRecord(payload) {
      await putEntry({ id: DRIVE_RECORD_ID, payload });
    },
    async removeDriveRecord() {
      await deleteEntry(DRIVE_RECORD_ID);
    },
  };
}

function createMemoryStorage() {
  let record = null;
  let driveRecord = null;
  let cryptoKey = null;
  return {
    async getRecord() {
      return record ? structuredClone(record) : null;
    },
    async setRecord(payload) {
      record = structuredClone(payload);
    },
    async removeRecord() {
      record = null;
    },
    async getDriveRecord() {
      return driveRecord ? structuredClone(driveRecord) : null;
    },
    async setDriveRecord(payload) {
      driveRecord = structuredClone(payload);
    },
    async removeDriveRecord() {
      driveRecord = null;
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
  };
}

function normalizeStorageAdapter(storage, dbName) {
  if (!storage) {
    return typeof indexedDB !== 'undefined' ? createIndexedDbStorage(dbName) : createMemoryStorage();
  }
  if (typeof storage.getRecord === 'function' && typeof storage.setRecord === 'function') {
    return storage;
  }
  if (typeof storage.getItem === 'function' && typeof storage.setItem === 'function') {
    const recordKey = RECORD_ID;
    return {
      async getRecord() {
        const raw = await storage.getItem(recordKey);
        if (!raw) return null;
        if (typeof raw === 'string') {
          try { return JSON.parse(raw); } catch { return null; }
        }
        return raw;
      },
      async setRecord(payload) {
        await storage.setItem(recordKey, JSON.stringify(payload));
      },
      async removeRecord() {
        await storage.removeItem?.(recordKey);
      },
      async getCryptoKey() {
        if (typeof storage.getCryptoKey === 'function') return storage.getCryptoKey();
        return kvCryptoKeyMap.get(storage) || null;
      },
      async setCryptoKey(key) {
        if (typeof storage.setCryptoKey === 'function') return storage.setCryptoKey(key);
        kvCryptoKeyMap.set(storage, key);
      },
      async removeCryptoKey() {
        if (typeof storage.removeCryptoKey === 'function') return storage.removeCryptoKey();
        kvCryptoKeyMap.delete(storage);
      },
      async getDriveRecord() {
        const raw = await storage.getItem(DRIVE_RECORD_ID);
        if (!raw) return null;
        if (typeof raw === 'string') {
          try { return JSON.parse(raw); } catch { return null; }
        }
        return raw;
      },
      async setDriveRecord(payload) {
        await storage.setItem(DRIVE_RECORD_ID, JSON.stringify(payload));
      },
      async removeDriveRecord() {
        await storage.removeItem?.(DRIVE_RECORD_ID);
      },
    };
  }
  throw new Error('Invalid EncryptedKeyStore storage adapter.');
}

class EncryptedKeyStore {
  constructor(options = {}) {
    this.nativePlugin = options.nativePlugin || null;
    this.service = options.service || DEFAULT_SERVICE;
    this.account = options.account || DEFAULT_ACCOUNT;
    this.crypto = options.crypto || globalThis.crypto;
    this.storage = normalizeStorageAdapter(options.storage || null, options.dbName || DB_NAME);
    this.memoryKeys = emptyKeys();
  }

  hasNativeKeychain() {
    return Boolean(
      this.nativePlugin
      && typeof this.nativePlugin.saveSecret === 'function'
      && typeof this.nativePlugin.loadSecret === 'function'
      && typeof this.nativePlugin.deleteSecret === 'function'
    );
  }

  isEncryptionAvailable() {
    return this.hasNativeKeychain() || Boolean(this.crypto?.subtle && typeof this.crypto.getRandomValues === 'function');
  }

  async ensureCryptoKey(createIfMissing = true) {
    let key = await this.storage.getCryptoKey();
    if (key) return key;
    if (!createIfMissing) return null;
    if (!this.crypto?.subtle) {
      throw new Error('WebCrypto is unavailable for key encryption.');
    }
    key = await this.crypto.subtle.generateKey(
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt'],
    );
    await this.storage.setCryptoKey(key);
    return key;
  }

  getMemoryKeys() {
    return { ...this.memoryKeys };
  }

  async loadKeys() {
    if (this.hasNativeKeychain()) {
      try {
        const res = await this.nativePlugin.loadSecret({
          service: this.service,
          account: this.account,
        });
        const raw = typeof res === 'string' ? res : res?.value;
        if (!raw) return emptyKeys();
        const parsed = JSON.parse(raw);
        this.memoryKeys = sanitizeKeys(parsed);
        return { ...this.memoryKeys };
      } catch {
        return emptyKeys();
      }
    }

    try {
      const record = await this.storage.getRecord();
      if (!record || typeof record.iv !== 'string' || typeof record.ciphertext !== 'string') {
        return emptyKeys();
      }
      const key = await this.ensureCryptoKey(false);
      if (!key || !this.crypto?.subtle) {
        return emptyKeys();
      }
      const iv = base64ToBytes(record.iv);
      const ciphertext = base64ToBytes(record.ciphertext);
      const plainBuffer = await this.crypto.subtle.decrypt(
        { name: 'AES-GCM', iv },
        key,
        ciphertext,
      );
      const parsed = JSON.parse(utf8Decoder.decode(new Uint8Array(plainBuffer)));
      this.memoryKeys = sanitizeKeys(parsed);
      return { ...this.memoryKeys };
    } catch {
      return emptyKeys();
    }
  }

  async saveKeys(keys, { remember = true } = {}) {
    const clean = sanitizeKeys(keys);
    this.memoryKeys = { ...clean };

    if (!remember) {
      await this.clearPersisted();
      return {
        remembered: false,
        encrypted: this.isEncryptionAvailable(),
        hasGemini: Boolean(clean.gemini),
        hasDeepgram: Boolean(clean.deepgram),
        hasGroq: Boolean(clean.groq),
      };
    }

    if (!this.isEncryptionAvailable()) {
      throw new Error('On-device encryption is unavailable. Turn off Remember API keys to use them for this session.');
    }

    if (this.hasNativeKeychain()) {
      await this.nativePlugin.saveSecret({
        service: this.service,
        account: this.account,
        value: JSON.stringify(clean),
      });
    } else {
      const key = await this.ensureCryptoKey(true);
      const iv = new Uint8Array(12);
      this.crypto.getRandomValues(iv);
      const encoded = utf8Encoder.encode(JSON.stringify(clean));
      const encryptedBuffer = await this.crypto.subtle.encrypt(
        { name: 'AES-GCM', iv },
        key,
        encoded,
      );
      await this.storage.setRecord({
        v: 1,
        iv: bytesToBase64(iv),
        ciphertext: bytesToBase64(new Uint8Array(encryptedBuffer)),
      });
    }

    return {
      remembered: true,
      encrypted: true,
      hasGemini: Boolean(clean.gemini),
      hasDeepgram: Boolean(clean.deepgram),
      hasGroq: Boolean(clean.groq),
    };
  }

  async clearPersisted() {
    if (this.hasNativeKeychain()) {
      try {
        await this.nativePlugin.deleteSecret({
          service: this.service,
          account: this.account,
        });
      } catch {}
    }
    try { await this.storage.removeRecord?.(); } catch {}
    try { await this.storage.removeCryptoKey?.(); } catch {}
  }

  async forgetKeys() {
    this.memoryKeys = emptyKeys();
    await this.clearPersisted();
    return {
      remembered: false,
      encrypted: this.isEncryptionAvailable(),
      hasGemini: false,
      hasDeepgram: false,
      hasGroq: false,
    };
  }

  async loadDriveAuth() {
    if (this.hasNativeKeychain()) {
      try {
        const res = await this.nativePlugin.loadSecret({
          service: this.service,
          account: DRIVE_ACCOUNT,
        });
        const raw = typeof res === 'string' ? res : res?.value;
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' ? parsed : null;
      } catch {
        return null;
      }
    }

    try {
      const record = await this.storage.getDriveRecord?.();
      if (!record || typeof record.iv !== 'string' || typeof record.ciphertext !== 'string') {
        return null;
      }
      const key = await this.ensureCryptoKey(false);
      if (!key || !this.crypto?.subtle) return null;
      const iv = base64ToBytes(record.iv);
      const ciphertext = base64ToBytes(record.ciphertext);
      const plainBuffer = await this.crypto.subtle.decrypt(
        { name: 'AES-GCM', iv },
        key,
        ciphertext,
      );
      const parsed = JSON.parse(utf8Decoder.decode(new Uint8Array(plainBuffer)));
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }

  async saveDriveAuth(authObj) {
    if (!authObj || typeof authObj !== 'object') {
      await this.clearDriveAuth();
      return;
    }
    const clean = {
      refreshToken: typeof authObj.refreshToken === 'string' ? authObj.refreshToken : '',
      accessToken: typeof authObj.accessToken === 'string' ? authObj.accessToken : '',
      expiresAt: Number.isFinite(authObj.expiresAt) ? authObj.expiresAt : 0,
      email: typeof authObj.email === 'string' ? authObj.email : '',
      displayName: typeof authObj.displayName === 'string' ? authObj.displayName : '',
    };
    if (!this.isEncryptionAvailable()) {
      throw new Error('On-device encryption is unavailable for Google Drive sign-in.');
    }
    if (this.hasNativeKeychain()) {
      await this.nativePlugin.saveSecret({
        service: this.service,
        account: DRIVE_ACCOUNT,
        value: JSON.stringify(clean),
      });
      return;
    }
    const key = await this.ensureCryptoKey(true);
    const iv = new Uint8Array(12);
    this.crypto.getRandomValues(iv);
    const encoded = utf8Encoder.encode(JSON.stringify(clean));
    const encryptedBuffer = await this.crypto.subtle.encrypt(
      { name: 'AES-GCM', iv },
      key,
      encoded,
    );
    await this.storage.setDriveRecord?.({
      v: 1,
      iv: bytesToBase64(iv),
      ciphertext: bytesToBase64(new Uint8Array(encryptedBuffer)),
    });
  }

  async clearDriveAuth() {
    if (this.hasNativeKeychain()) {
      try {
        await this.nativePlugin.deleteSecret({
          service: this.service,
          account: DRIVE_ACCOUNT,
        });
      } catch {}
    }
    try { await this.storage.removeDriveRecord?.(); } catch {}
  }
}

export { EncryptedKeyStore };
