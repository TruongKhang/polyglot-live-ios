import { LANGUAGES } from './core.js';

const DB_NAME = 'polyglot-live-db';
const DB_VERSION = 1;
const CONVERSATIONS_STORE = 'conversations';
const KEYSTORE_STORE = 'keystore';

let idSequence = 0;

function makeConversationId() {
  return `conv-${Date.now()}-${++idSequence}`;
}

function sanitizeIsoDate(value, fallback) {
  if (typeof value === 'string' && !Number.isNaN(Date.parse(value))) {
    return new Date(value).toISOString();
  }
  return fallback;
}

function sanitizeStringList(items, maxItems = 12, maxLen = 500) {
  if (!Array.isArray(items)) return [];
  const out = [];
  for (const item of items) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim().slice(0, maxLen);
    if (trimmed) out.push(trimmed);
    if (out.length >= maxItems) break;
  }
  return out;
}

function sanitizeSegment(segment, fallbackTarget = 'en') {
  if (!segment || typeof segment !== 'object' || typeof segment.text !== 'string') return null;
  const text = segment.text.trim().slice(0, 10000);
  if (!text) return null;
  const start = Number.isFinite(segment.start) ? Math.max(0, segment.start) : 0;
  const end = Number.isFinite(segment.end) ? Math.max(start, segment.end) : start;
  return {
    id: typeof segment.id === 'string' && segment.id.trim() ? segment.id.trim().slice(0, 80) : `seg-${Date.now()}`,
    text,
    translation: typeof segment.translation === 'string' ? segment.translation.slice(0, 16000) : '',
    speaker: Number.isInteger(segment.speaker) && segment.speaker >= 0 ? segment.speaker : null,
    language: typeof segment.language === 'string' && segment.language.trim() ? segment.language.trim().slice(0, 32) : 'auto',
    target: typeof segment.target === 'string' && segment.target.trim() ? segment.target.trim().slice(0, 15) : fallbackTarget,
    start,
    end,
    final: segment.final !== false,
    done: segment.done === true,
    refined: segment.refined === true,
  };
}

function sanitizeSummary(summary) {
  const s = summary && typeof summary === 'object' ? summary : {};
  const status = ['pending', 'ready', 'failed'].includes(s.status) ? s.status : 'pending';
  return {
    title: typeof s.title === 'string' ? s.title.trim().slice(0, 160) : '',
    overview: typeof s.overview === 'string' ? s.overview.trim().slice(0, 4000) : '',
    keyPoints: sanitizeStringList(s.keyPoints, 12, 500),
    actionItems: sanitizeStringList(s.actionItems, 12, 500),
    languages: sanitizeStringList(s.languages, 20, 48),
    generatedAt: s.generatedAt ? sanitizeIsoDate(s.generatedAt, '') : '',
    status,
    error: typeof s.error === 'string' ? s.error.trim().slice(0, 500) : '',
  };
}

function sanitizeConversation(input = {}) {
  const now = new Date().toISOString();
  const id = typeof input.id === 'string' && /^conv-[a-z0-9-]{1,64}$/i.test(input.id)
    ? input.id
    : makeConversationId();
  const source = input.source === 'auto' || Object.hasOwn(LANGUAGES, input.source) ? input.source : 'auto';
  const target = Object.hasOwn(LANGUAGES, input.target) ? input.target : 'en';
  const rawSegments = Array.isArray(input.segments) ? input.segments.slice(0, 5000) : [];
  const segments = [];
  for (const item of rawSegments) {
    const clean = sanitizeSegment(item, target);
    if (clean) segments.push(clean);
  }
  const speakers = new Set(segments.map(s => s.speaker).filter(s => s !== null));
  const summary = sanitizeSummary(input.summary);
  const title = (typeof input.title === 'string' && input.title.trim())
    ? input.title.trim().slice(0, 160)
    : (summary.title || 'Conversation');

  return {
    id,
    title,
    createdAt: sanitizeIsoDate(input.createdAt, now),
    endedAt: sanitizeIsoDate(input.endedAt, now),
    duration: Number.isFinite(input.duration) && input.duration >= 0 ? input.duration : 0,
    source,
    target,
    segments,
    captionCount: segments.length,
    speakerCount: speakers.size,
    summary,
  };
}

function openHistoryDatabase(dbName = DB_NAME) {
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
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Failed to open IndexedDB.'));
  });
}

function createIndexedDbAdapter(dbName = DB_NAME) {
  let dbPromise = null;
  const getDb = () => {
    if (!dbPromise) {
      dbPromise = openHistoryDatabase(dbName).catch(err => {
        dbPromise = null;
        throw err;
      });
    }
    return dbPromise;
  };

  return {
    async loadAll() {
      const db = await getDb();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(CONVERSATIONS_STORE, 'readonly');
        const store = tx.objectStore(CONVERSATIONS_STORE);
        const req = store.getAll();
        req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
        req.onerror = () => reject(req.error || new Error('Failed to read conversations.'));
      });
    },
    async saveAll(items) {
      const db = await getDb();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(CONVERSATIONS_STORE, 'readwrite');
        const store = tx.objectStore(CONVERSATIONS_STORE);
        store.clear();
        for (const item of items) {
          store.put(item);
        }
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error || new Error('Failed to save conversations.'));
        tx.onabort = () => reject(tx.error || new Error('Failed to save conversations.'));
      });
    },
  };
}

function createMemoryAdapter() {
  let data = [];
  return {
    async loadAll() {
      return data.map(item => structuredClone(item));
    },
    async saveAll(items) {
      data = items.map(item => structuredClone(item));
    },
  };
}

function normalizeAdapter(storage, dbName) {
  if (!storage) {
    return typeof indexedDB !== 'undefined' ? createIndexedDbAdapter(dbName) : createMemoryAdapter();
  }
  if (typeof storage.loadAll === 'function' && typeof storage.saveAll === 'function') {
    return storage;
  }
  if (typeof storage.list === 'function' && typeof storage.save === 'function') {
    return {
      async loadAll() {
        const rows = await storage.list();
        if (!Array.isArray(rows)) return [];
        if (typeof storage.get === 'function') {
          const full = [];
          for (const row of rows) {
            if (row && Array.isArray(row.segments)) full.push(row);
            else if (row?.id) {
              const item = await storage.get(row.id);
              if (item) full.push(item);
            }
          }
          return full;
        }
        return rows;
      },
      async saveAll(items) {
        const existing = await storage.list();
        const nextIds = new Set(items.map(i => i.id));
        if (Array.isArray(existing) && typeof storage.delete === 'function') {
          for (const row of existing) {
            if (row?.id && !nextIds.has(row.id)) await storage.delete(row.id);
          }
        }
        for (const item of items) {
          await storage.save(item);
        }
      },
    };
  }
  throw new Error('Invalid HistoryStore storage adapter.');
}

class HistoryStore {
  constructor(options = {}, maxEntriesArg = 100) {
    let storage = null;
    let maxEntries = 100;
    let dbName = DB_NAME;

    if (options && typeof options === 'object' && (
      typeof options.loadAll === 'function'
      || typeof options.saveAll === 'function'
      || typeof options.list === 'function'
    )) {
      storage = options;
      maxEntries = Number.isFinite(maxEntriesArg) ? maxEntriesArg : 100;
    } else if (options && typeof options === 'object') {
      storage = options.storage || null;
      maxEntries = Number.isFinite(options.maxEntries) ? options.maxEntries : 100;
      dbName = options.dbName || DB_NAME;
    }

    this.maxEntries = Math.max(1, maxEntries);
    this.adapter = normalizeAdapter(storage, dbName);
  }

  async load() {
    try {
      const parsed = await this.adapter.loadAll();
      if (!Array.isArray(parsed)) return [];
      return parsed.map(item => sanitizeConversation(item));
    } catch {
      return [];
    }
  }

  async persist(items) {
    await this.adapter.saveAll(items);
  }

  async list() {
    const items = await this.load();
    return items
      .sort((a, b) => Date.parse(b.endedAt || b.createdAt) - Date.parse(a.endedAt || a.createdAt))
      .map(item => ({
        id: item.id,
        title: item.title,
        createdAt: item.createdAt,
        endedAt: item.endedAt,
        duration: item.duration,
        source: item.source,
        target: item.target,
        captionCount: item.captionCount,
        speakerCount: item.speakerCount,
        summaryStatus: item.summary.status,
        overview: item.summary.overview,
        searchText: item.segments
          .map(seg => `${seg.text || ''} ${seg.translation || ''}`.trim())
          .filter(Boolean)
          .join(' ')
          .slice(0, 6000),
      }));
  }

  async get(id) {
    if (typeof id !== 'string' || !id) return null;
    const items = await this.load();
    return items.find(item => item.id === id) || null;
  }

  async save(input) {
    const clean = sanitizeConversation(input);
    const existing = await this.load();
    const items = existing
      .filter(item => item.id !== clean.id)
      .sort((a, b) => Date.parse(b.endedAt || b.createdAt) - Date.parse(a.endedAt || a.createdAt));
    items.unshift(clean);
    const trimmed = items.slice(0, this.maxEntries);
    await this.persist(trimmed);
    return clean;
  }

  async updateSummary(id, summaryInput) {
    if (typeof id !== 'string' || !id) return null;
    const items = await this.load();
    const index = items.findIndex(item => item.id === id);
    if (index === -1) return null;
    const summary = sanitizeSummary(summaryInput);
    const updated = {
      ...items[index],
      title: summary.title || items[index].title,
      summary,
    };
    items[index] = updated;
    await this.persist(items);
    return updated;
  }

  async delete(id) {
    if (typeof id !== 'string' || !id) return false;
    const items = await this.load();
    const next = items.filter(item => item.id !== id);
    if (next.length === items.length) return false;
    await this.persist(next);
    return true;
  }

  async remove(id) {
    return this.delete(id);
  }
}

export { HistoryStore, sanitizeConversation, sanitizeSegment, sanitizeSummary };
