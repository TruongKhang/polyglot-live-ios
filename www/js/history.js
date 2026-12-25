import { LANGUAGES, SUMMARY_LEVELS, DEFAULT_SUMMARY_LEVEL, normalizeSummaryLevel } from './core.js';
import { normalizeAudioMeta } from './audio-store.js';

const DB_NAME = 'polyglot-live-db';
const DB_VERSION = 2;
const CONVERSATIONS_STORE = 'conversations';
const KEYSTORE_STORE = 'keystore';
const RECORDINGS_STORE = 'recordings';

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

function sanitizeSummarySections(items, maxSections = 24) {
  if (!Array.isArray(items)) return [];
  const out = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const heading = typeof item.heading === 'string' ? item.heading.trim().slice(0, 200) : '';
    const timeRange = typeof item.timeRange === 'string' ? item.timeRange.trim().slice(0, 64) : '';
    const summary = typeof item.summary === 'string' ? item.summary.trim().slice(0, 4000) : '';
    const bullets = sanitizeStringList(item.bullets, 16, 800);
    if (!heading && !summary && !bullets.length) continue;
    out.push({ heading, timeRange, summary, bullets });
    if (out.length >= maxSections) break;
  }
  return out;
}

function sanitizeSummaryVariant(summary, fallbackLevel = DEFAULT_SUMMARY_LEVEL) {
  const s = summary && typeof summary === 'object' ? summary : {};
  const level = normalizeSummaryLevel(s.level || fallbackLevel);
  const status = ['pending', 'ready', 'failed'].includes(s.status) ? s.status : 'pending';
  return {
    level,
    title: typeof s.title === 'string' ? s.title.trim().slice(0, 160) : '',
    overview: typeof s.overview === 'string' ? s.overview.trim().slice(0, 16000) : '',
    sections: sanitizeSummarySections(s.sections, 24),
    keyPoints: sanitizeStringList(s.keyPoints, 25, 800),
    actionItems: sanitizeStringList(s.actionItems, 25, 800),
    openQuestions: sanitizeStringList(s.openQuestions, 15, 600),
    languages: sanitizeStringList(s.languages, 20, 48),
    generatedAt: s.generatedAt ? sanitizeIsoDate(s.generatedAt, '') : '',
    status,
    error: typeof s.error === 'string' ? s.error.trim().slice(0, 500) : '',
  };
}

function sanitizeSummary(summary) {
  const s = summary && typeof summary === 'object' ? summary : {};
  const activeLevel = normalizeSummaryLevel(s.level || DEFAULT_SUMMARY_LEVEL);
  const levels = {};
  if (s.levels && typeof s.levels === 'object' && !Array.isArray(s.levels)) {
    for (const key of Object.keys(SUMMARY_LEVELS)) {
      const entry = s.levels[key];
      if (entry && typeof entry === 'object') {
        levels[key] = sanitizeSummaryVariant({ ...entry, level: key }, key);
      }
    }
  }

  const baseVariant = sanitizeSummaryVariant({ ...s, level: activeLevel }, activeLevel);
  if (Object.keys(levels).length === 0 && (baseVariant.status === 'ready' || baseVariant.status === 'failed')) {
    levels[activeLevel] = baseVariant;
  }

  const activeVariant = levels[activeLevel] || baseVariant;
  return {
    level: activeLevel,
    title: activeVariant.title,
    overview: activeVariant.overview,
    sections: activeVariant.sections,
    keyPoints: activeVariant.keyPoints,
    actionItems: activeVariant.actionItems,
    openQuestions: activeVariant.openQuestions,
    languages: activeVariant.languages,
    generatedAt: activeVariant.generatedAt,
    status: activeVariant.status,
    error: activeVariant.error,
    levels,
  };
}

function sanitizeCloudMeta(cloud) {
  if (!cloud || typeof cloud !== 'object' || Array.isArray(cloud)) return null;
  const conversationFileId = typeof cloud.conversationFileId === 'string' ? cloud.conversationFileId.trim().slice(0, 160) : '';
  const audioFileId = typeof cloud.audioFileId === 'string' ? cloud.audioFileId.trim().slice(0, 160) : '';
  const syncedAt = cloud.syncedAt ? sanitizeIsoDate(cloud.syncedAt, '') : '';
  if (!conversationFileId && !audioFileId && !syncedAt) return null;
  return { conversationFileId, audioFileId, syncedAt };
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
  const rawOriginalSegments = Array.isArray(input.originalSegments) ? input.originalSegments.slice(0, 5000) : [];
  const originalSegments = [];
  for (const item of rawOriginalSegments) {
    const clean = sanitizeSegment(item, target);
    if (clean) originalSegments.push(clean);
  }
  const originalDuration = Number.isFinite(input.originalDuration) && input.originalDuration >= 0 ? input.originalDuration : 0;
  const speakers = new Set(segments.map(s => s.speaker).filter(s => s !== null));
  const summary = sanitizeSummary(input.summary);
  const title = (typeof input.title === 'string' && input.title.trim())
    ? input.title.trim().slice(0, 160)
    : (summary.title || 'Conversation');
  const createdAt = sanitizeIsoDate(input.createdAt, now);
  const endedAt = sanitizeIsoDate(input.endedAt, now);
  const updatedAt = sanitizeIsoDate(input.updatedAt, endedAt || createdAt);
  const audio = normalizeAudioMeta(input.audio);
  const audioRefined = input.audioRefined === true;
  const audioRefinedAt = input.audioRefinedAt ? sanitizeIsoDate(input.audioRefinedAt, '') : '';
  const cloud = sanitizeCloudMeta(input.cloud);

  return {
    id,
    title,
    createdAt,
    endedAt,
    updatedAt,
    duration: Number.isFinite(input.duration) && input.duration >= 0 ? input.duration : 0,
    source,
    target,
    segments,
    originalSegments,
    originalDuration,
    captionCount: segments.length,
    speakerCount: speakers.size,
    audio,
    audioRefined,
    audioRefinedAt,
    cloud,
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
      if (!db.objectStoreNames.contains(RECORDINGS_STORE)) {
        db.createObjectStore(RECORDINGS_STORE, { keyPath: 'id' });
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
    let onRemove = null;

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
      onRemove = typeof options.onRemove === 'function' ? options.onRemove : null;
    }

    this.maxEntries = Math.max(1, maxEntries);
    this.adapter = normalizeAdapter(storage, dbName);
    this.onRemove = onRemove;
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
      .map(item => {
        const readyFallback = item.summary.status === 'ready'
          ? item.summary
          : ['standard', 'detailed', 'brief']
            .map(lvl => item.summary.levels?.[lvl])
            .find(variant => variant?.status === 'ready' && variant.overview);
        const transcriptSearch = item.segments
          .map(seg => `${seg.text || ''} ${seg.translation || ''}`.trim())
          .filter(Boolean)
          .join(' ');
        const sectionSearch = Object.values(item.summary.levels || {})
          .flatMap(variant => (variant?.sections || []).map(sec => `${sec.heading || ''} ${sec.summary || ''}`.trim()))
          .filter(Boolean)
          .join(' ');
        const combinedSearch = [transcriptSearch, sectionSearch].filter(Boolean).join(' ').slice(0, 6000);
        return {
          id: item.id,
          title: item.title,
          createdAt: item.createdAt,
          endedAt: item.endedAt,
          updatedAt: item.updatedAt,
          duration: item.duration,
          source: item.source,
          target: item.target,
          captionCount: item.captionCount,
          speakerCount: item.speakerCount,
          summaryStatus: readyFallback ? 'ready' : item.summary.status,
          summaryLevel: readyFallback?.level || item.summary.level || DEFAULT_SUMMARY_LEVEL,
          overview: readyFallback?.overview || item.summary.overview,
          hasAudio: Boolean(item.audio),
          audioRefined: Boolean(item.audioRefined),
          cloudSynced: Boolean(item.cloud?.conversationFileId),
          hasCloudAudio: Boolean(item.cloud?.audioFileId),
          searchText: combinedSearch,
        };
      });
  }

  async get(id) {
    if (typeof id !== 'string' || !id) return null;
    const items = await this.load();
    return items.find(item => item.id === id) || null;
  }

  async save(input) {
    const clean = sanitizeConversation(
      input && input.updatedAt ? input : { ...input, updatedAt: new Date().toISOString() },
    );
    const existing = await this.load();
    const items = existing
      .filter(item => item.id !== clean.id)
      .sort((a, b) => Date.parse(b.endedAt || b.createdAt) - Date.parse(a.endedAt || a.createdAt));
    items.unshift(clean);
    const trimmed = items.slice(0, this.maxEntries);
    const evicted = items.slice(this.maxEntries);
    await this.persist(trimmed);
    if (this.onRemove) {
      for (const old of evicted) {
        try { await this.onRemove(old.id); } catch {}
      }
    }
    return clean;
  }

  async updateAudio(id, audioInput) {
    if (typeof id !== 'string' || !id) return null;
    const items = await this.load();
    const index = items.findIndex(item => item.id === id);
    if (index === -1) return null;
    const existing = items[index];
    const audio = normalizeAudioMeta(audioInput);
    const updated = {
      ...existing,
      audio,
      duration: existing.duration > 0 ? existing.duration : (audio?.durationSec || 0),
      updatedAt: new Date().toISOString(),
    };
    items[index] = updated;
    await this.persist(items);
    return updated;
  }

  async updateCloud(id, cloudPatch) {
    if (typeof id !== 'string' || !id) return null;
    const items = await this.load();
    const index = items.findIndex(item => item.id === id);
    if (index === -1) return null;
    const existing = items[index];
    const merged = cloudPatch === null
      ? null
      : sanitizeCloudMeta({ ...(existing.cloud || {}), ...(cloudPatch && typeof cloudPatch === 'object' ? cloudPatch : {}) });
    const updated = {
      ...existing,
      cloud: merged,
    };
    items[index] = updated;
    await this.persist(items);
    return updated;
  }

  async updateSegments(id, segmentsInput, meta = {}) {
    if (typeof id !== 'string' || !id) return null;
    const items = await this.load();
    const index = items.findIndex(item => item.id === id);
    if (index === -1) return null;
    const existing = items[index];
    const rawSegments = Array.isArray(segmentsInput) ? segmentsInput.slice(0, 5000) : [];
    const target = meta.target && Object.hasOwn(LANGUAGES, meta.target) ? meta.target : existing.target;
    const segments = [];
    for (const item of rawSegments) {
      const clean = sanitizeSegment(item, target);
      if (clean) segments.push(clean);
    }
    const speakers = new Set(segments.map(s => s.speaker).filter(s => s !== null));
    const maxEnd = segments.reduce((max, s) => Math.max(max, Number.isFinite(s.end) ? s.end : 0), 0);
    const nextDuration = Number.isFinite(meta.duration) && meta.duration >= 0
      ? meta.duration
      : Math.max(existing.duration || 0, maxEnd);
    const hasExistingBackup = Array.isArray(existing.originalSegments) && existing.originalSegments.length > 0;
    const originalSegments = hasExistingBackup
      ? existing.originalSegments
      : (!existing.audioRefined && existing.segments.length > 0 ? existing.segments : []);
    const originalDuration = hasExistingBackup
      ? (existing.originalDuration || 0)
      : (!existing.audioRefined && existing.segments.length > 0 ? (existing.duration || 0) : 0);
    const activeLevel = normalizeSummaryLevel(meta.summaryLevel || existing.summary?.level || DEFAULT_SUMMARY_LEVEL);
    const resetSummary = sanitizeSummary({ level: activeLevel, status: 'pending', levels: {} });
    const updated = {
      ...existing,
      source: meta.source === 'auto' || Object.hasOwn(LANGUAGES, meta.source) ? meta.source : existing.source,
      target,
      duration: nextDuration,
      segments,
      originalSegments,
      originalDuration,
      captionCount: segments.length,
      speakerCount: speakers.size,
      audio: meta.audio !== undefined ? normalizeAudioMeta(meta.audio) : existing.audio,
      audioRefined: true,
      audioRefinedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      summary: resetSummary,
    };
    items[index] = updated;
    await this.persist(items);
    return updated;
  }

  async restoreOriginalSegments(id) {
    if (typeof id !== 'string' || !id) return null;
    const items = await this.load();
    const index = items.findIndex(item => item.id === id);
    if (index === -1) return null;
    const existing = items[index];
    if (!Array.isArray(existing.originalSegments) || existing.originalSegments.length === 0) return null;
    const segments = existing.originalSegments;
    const speakers = new Set(segments.map(s => s.speaker).filter(s => s !== null));
    const activeLevel = normalizeSummaryLevel(existing.summary?.level || DEFAULT_SUMMARY_LEVEL);
    const resetSummary = sanitizeSummary({ level: activeLevel, status: 'pending', levels: {} });
    const updated = {
      ...existing,
      duration: existing.originalDuration > 0 ? existing.originalDuration : existing.duration,
      segments,
      originalSegments: [],
      originalDuration: 0,
      captionCount: segments.length,
      speakerCount: speakers.size,
      audioRefined: false,
      audioRefinedAt: '',
      updatedAt: new Date().toISOString(),
      summary: resetSummary,
    };
    items[index] = updated;
    await this.persist(items);
    return updated;
  }

  async updateSummary(id, summaryInput) {
    if (typeof id !== 'string' || !id) return null;
    const items = await this.load();
    const index = items.findIndex(item => item.id === id);
    if (index === -1) return null;
    const existing = items[index];
    const targetLevel = normalizeSummaryLevel(summaryInput?.level || existing.summary?.level || DEFAULT_SUMMARY_LEVEL);
    const nextVariant = sanitizeSummaryVariant({ ...summaryInput, level: targetLevel }, targetLevel);
    const mergedLevels = { ...(existing.summary?.levels || {}), [targetLevel]: nextVariant };
    const summary = sanitizeSummary({ ...nextVariant, level: targetLevel, levels: mergedLevels });
    const updated = {
      ...existing,
      title: (nextVariant.status === 'ready' && nextVariant.title) ? nextVariant.title : existing.title,
      updatedAt: new Date().toISOString(),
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
    if (this.onRemove) {
      try { await this.onRemove(id); } catch {}
    }
    return true;
  }

  async remove(id) {
    return this.delete(id);
  }
}

export { HistoryStore, sanitizeConversation, sanitizeSegment, sanitizeSummary, sanitizeSummaryVariant, sanitizeCloudMeta };
