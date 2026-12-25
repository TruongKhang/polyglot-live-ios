import {
  LANGUAGES,
  STT_PROVIDERS,
  SUMMARY_LEVELS,
  DEFAULT_SUMMARY_LEVEL,
  normalizeSummaryLevel,
  DEFAULT_GEMINI_MODEL,
  DEFAULT_POLISH_MODEL,
  GEMINI_LIVE_STT_MODEL,
  GEMINI_LIVE_TRANSLATE_MODEL,
  translationModelForAttempt,
  normalizeSettings,
  exportTranscript,
  summarizeConversation,
  transcribeAudioOffline,
  TranslationQueue,
  translate,
  bytesToBase64,
  base64ToBytes,
  timeoutSignal,
} from './core.js';
import { SpeechSession } from './speech.js';
import { HistoryStore } from './history.js';
import { AudioStore, SessionAudioRecorder } from './audio-store.js';
import { EncryptedKeyStore } from './security.js';
import {
  generatePkcePair,
  deriveIosRedirectUri,
  buildGoogleAuthUrl,
  exchangeAuthCode,
  DriveSyncManager,
} from './drive-sync.js';

const DRIVE_SYNC_STORAGE_KEY = 'polyglot.drive-sync.v1';
const MAX_IMPORT_AUDIO_BYTES = 150 * 1024 * 1024;
const MAX_INLINE_CHUNK_BYTES = 18 * 1024 * 1024;

const SETTINGS_STORAGE_KEY = 'polyglot.settings.v1';
const SUPPORTED_SAMPLE_RATES = [16000, 22050, 24000, 32000, 44100, 48000, 96000];
const KEY_PAGES = {
  gemini: 'https://aistudio.google.com/apikey',
  groq: 'https://console.groq.com/keys',
  deepgram: 'https://console.deepgram.com/',
  soniox: 'https://console.soniox.com/',
  googleCloud: 'https://console.cloud.google.com/apis/credentials',
};

class BridgeEmitter {
  constructor() {
    this._listeners = new Map();
  }

  on(event, fn) {
    if (!this._listeners.has(event)) this._listeners.set(event, []);
    this._listeners.get(event).push(fn);
    return this;
  }

  once(event, fn) {
    const wrapper = (...args) => {
      this.removeListener(event, wrapper);
      fn(...args);
    };
    wrapper._original = fn;
    return this.on(event, wrapper);
  }

  removeListener(event, fn) {
    const list = this._listeners.get(event);
    if (!list) return this;
    this._listeners.set(event, list.filter(item => item !== fn && item._original !== fn));
    return this;
  }

  removeAllListeners(event) {
    if (event === undefined) this._listeners.clear();
    else this._listeners.delete(event);
    return this;
  }

  _hasListeners(event) {
    const list = this._listeners.get(event);
    return Boolean(list && list.length > 0);
  }

  _emit(event, ...args) {
    const list = this._listeners.get(event);
    if (!list || list.length === 0) return;
    for (const fn of [...list]) {
      fn(...args);
    }
  }
}

export function createBridgeWebSocketClass(nativePlugin = null) {
  const hasNativeWs = Boolean(
    nativePlugin
    && typeof nativePlugin.wsConnect === 'function'
    && typeof nativePlugin.wsSend === 'function'
    && typeof nativePlugin.wsClose === 'function',
  );

  if (hasNativeWs) {
    const socketsById = new Map();
    let wsSeq = 0;
    let listenersAttached = false;

    const ensureNativeListeners = () => {
      if (listenersAttached || typeof nativePlugin.addListener !== 'function') return;
      listenersAttached = true;

      nativePlugin.addListener('wsOpen', payload => {
        const sock = socketsById.get(payload?.id);
        if (!sock) return;
        sock._readyState = 1;
        sock._emit('open');
      });

      nativePlugin.addListener('wsMessage', payload => {
        const sock = socketsById.get(payload?.id);
        if (!sock) return;
        if (payload?.isBinary) {
          const bytes = base64ToBytes(payload.data || '');
          sock._emit('message', bytes, true);
        } else {
          sock._emit('message', payload?.data ?? '', false);
        }
      });

      nativePlugin.addListener('wsError', payload => {
        const sock = socketsById.get(payload?.id);
        if (!sock) return;
        const statusCode = Number(payload?.statusCode);
        if (Number.isFinite(statusCode) && statusCode >= 400 && sock._hasListeners('unexpected-response')) {
          sock._readyState = 3;
          socketsById.delete(sock._id);
          sock._emit('unexpected-response', {}, { statusCode, resume() {} });
          return;
        }
        sock._emit('error', new Error(payload?.message || 'WebSocket connection failed.'));
      });

      nativePlugin.addListener('wsClose', payload => {
        const sock = socketsById.get(payload?.id);
        if (!sock) return;
        sock._readyState = 3;
        socketsById.delete(sock._id);
        sock._emit('close', payload?.code || 1000, payload?.reason || '');
      });
    };

    return class NativeBridgeWebSocket extends BridgeEmitter {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSING = 2;
      static CLOSED = 3;

      constructor(url, options = {}) {
        super();
        ensureNativeListeners();
        this._id = `ws-${Date.now()}-${++wsSeq}`;
        this._readyState = 0;
        this._bufferedAmount = 0;
        socketsById.set(this._id, this);

        Promise.resolve(
          nativePlugin.wsConnect({
            id: this._id,
            url,
            headers: options?.headers || {},
            protocols: Array.isArray(options?.protocols) ? options.protocols : [],
          }),
        ).catch(error => {
          if (!socketsById.has(this._id)) return;
          this._readyState = 3;
          socketsById.delete(this._id);
          this._emit('error', error instanceof Error ? error : new Error(String(error || 'WebSocket error')));
          this._emit('close', 1006, '');
        });
      }

      get readyState() {
        return this._readyState;
      }

      get bufferedAmount() {
        return this._bufferedAmount;
      }

      send(data) {
        if (this._readyState !== 1) return;
        if (typeof data === 'string') {
          void nativePlugin.wsSend({ id: this._id, data, isBinary: false }).catch(() => {});
          return;
        }
        let bytes;
        if (data instanceof Uint8Array) {
          bytes = data;
        } else if (data instanceof ArrayBuffer) {
          bytes = new Uint8Array(data);
        } else if (ArrayBuffer.isView(data)) {
          bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        } else {
          bytes = new Uint8Array(0);
        }
        void nativePlugin.wsSend({
          id: this._id,
          data: bytesToBase64(bytes),
          isBinary: true,
        }).catch(() => {});
      }

      close(code = 1000, reason = '') {
        if (this._readyState >= 2) return;
        this._readyState = 2;
        void nativePlugin.wsClose({ id: this._id, code, reason }).catch(() => {});
      }

      terminate() {
        if (this._readyState === 3) return;
        this._readyState = 2;
        void nativePlugin.wsClose({ id: this._id, code: 1000, reason: 'terminated' }).catch(() => {});
      }
    };
  }

  return class BrowserBridgeWebSocket extends BridgeEmitter {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;

    constructor(url, options = {}) {
      super();
      const NativeWS = globalThis.WebSocket;
      if (typeof NativeWS !== 'function') {
        throw new Error('WebSocket is not available in this environment.');
      }

      let finalUrl = url;
      let protocols = Array.isArray(options?.protocols) ? [...options.protocols] : undefined;
      const headers = options?.headers || {};

      if (url.includes('generativelanguage.googleapis.com') && headers['x-goog-api-key'] && !url.includes('key=')) {
        const sep = url.includes('?') ? '&' : '?';
        finalUrl = `${url}${sep}key=${encodeURIComponent(headers['x-goog-api-key'])}`;
      } else if (url.includes('api.deepgram.com') && headers.Authorization) {
        const token = String(headers.Authorization).replace(/^Token\s+/i, '').trim();
        if (token) protocols = ['token', token];
      }

      this._ws = protocols?.length ? new NativeWS(finalUrl, protocols) : new NativeWS(finalUrl);
      this._ws.binaryType = 'arraybuffer';

      this._ws.onopen = () => this._emit('open');
      this._ws.onerror = err => this._emit('error', err instanceof Error ? err : new Error('WebSocket error'));
      this._ws.onclose = event => this._emit('close', event?.code || 1006, event?.reason || '');
      this._ws.onmessage = async event => {
        const raw = event?.data;
        if (typeof Blob !== 'undefined' && raw instanceof Blob) {
          try {
            const buf = await raw.arrayBuffer();
            this._emit('message', new Uint8Array(buf), true);
          } catch {
            this._emit('message', '', false);
          }
          return;
        }
        if (raw instanceof ArrayBuffer) {
          this._emit('message', new Uint8Array(raw), true);
          return;
        }
        if (ArrayBuffer.isView(raw)) {
          this._emit('message', new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength), true);
          return;
        }
        this._emit('message', raw ?? '', false);
      };
    }

    get readyState() {
      return this._ws.readyState;
    }

    get bufferedAmount() {
      return this._ws.bufferedAmount || 0;
    }

    send(data) {
      this._ws.send(data);
    }

    close(code, reason) {
      try {
        if (code !== undefined) this._ws.close(code, reason);
        else this._ws.close();
      } catch {}
    }

    terminate() {
      try {
        this._ws.close();
      } catch {}
    }
  };
}

function defaultSettingsStorage() {
  if (typeof globalThis.localStorage !== 'undefined') {
    return globalThis.localStorage;
  }
  const map = new Map();
  return {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, val) => { map.set(key, String(val)); },
    removeItem: key => { map.delete(key); },
  };
}

export function createPolyglotBridge(options = {}) {
  const nativePlugin = options.nativePlugin ?? globalThis.Capacitor?.Plugins?.PolyglotNative ?? null;
  const fetchImpl = options.fetchImpl || globalThis.fetch?.bind(globalThis);
  const navigatorObj = options.navigatorObj || globalThis.navigator;
  const windowObj = options.windowObj || (typeof window !== 'undefined' ? window : globalThis);
  const documentObj = options.documentObj || (typeof document !== 'undefined' ? document : null);
  const settingsStorage = options.settingsStorage || defaultSettingsStorage();
  const oauthHandler = typeof options.oauthHandler === 'function' ? options.oauthHandler : null;

  const audioStore = options.audioStore || new AudioStore();
  const historyStore = options.historyStore || new HistoryStore({
    onRemove: id => { void audioStore.delete(id); },
  });
  const keyStore = options.keyStore || new EncryptedKeyStore({ nativePlugin });
  const WebSocketImpl = options.WebSocketImpl || createBridgeWebSocketClass(nativePlugin);

  let settings = normalizeSettings();
  let keys = { gemini: '', deepgram: '', groq: '', soniox: '' };
  let storageWarning = '';
  let speech = null;
  let sessionRecorder = null;
  let lastFinalizedAudio = null;
  const activeBlobUrls = new Set();
  let pinned = false;
  let wakeLockSentinel = null;
  let initialized = false;
  let initPromise = null;

  const eventListeners = new Set();
  const segmentsById = new Map();
  const nativeListenerHandles = [];

  const emit = event => {
    if (event?.type === 'segment' && event.segment?.final) {
      const prev = segmentsById.get(event.segment.id);
      segmentsById.set(
        event.segment.id,
        prev
          ? { ...prev, ...event.segment, start: Math.min(prev.start ?? event.segment.start, event.segment.start ?? prev.start) }
          : { ...event.segment },
      );
    }
    if (event?.type === 'stopped') {
      if (!pinned) {
        void applyWakeLock(false);
      }
    }
    for (const listener of [...eventListeners]) {
      try {
        listener(event);
      } catch { /* ignore subscriber errors */ }
    }
  };

  const makeRetryQueue = () => new TranslationQueue(
    job => translate({
      ...job,
      source: settings.source,
      refineContext: false,
      customVocabulary: settings.customVocabulary,
      model: translationModelForAttempt(settings.model, job.attempt || 0),
      timeoutMs: (job.attempt || 0) === 0 ? 6000 : 8000,
      key: keys.gemini,
      fetchImpl,
    }),
    emit,
    2,
    { maxActiveFinal: 2, maxRateLimitRetries: 3, usesModelFallback: true, fallbackRetryMs: 250 },
  );

  let retryQueue = makeRetryQueue();

  const persistNonSecretSettings = () => {
    try {
      const safeData = { ...settings };
      settingsStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(safeData));
    } catch { /* ignore storage quota issues */ }
  };

  const loadDriveSyncState = () => {
    try {
      const raw = settingsStorage.getItem(DRIVE_SYNC_STORAGE_KEY);
      return raw ? JSON.parse(raw) : { folders: null, pendingDeletes: {}, lastSyncAt: '' };
    } catch {
      return { folders: null, pendingDeletes: {}, lastSyncAt: '' };
    }
  };

  const saveDriveSyncState = state => {
    try {
      settingsStorage.setItem(DRIVE_SYNC_STORAGE_KEY, JSON.stringify(state));
    } catch { /* ignore quota issues */ }
  };

  const driveSync = options.driveSync || new DriveSyncManager({
    historyStore,
    audioStore,
    loadAuth: () => keyStore.loadDriveAuth?.() ?? null,
    saveAuth: auth => keyStore.saveDriveAuth?.(auth),
    clearAuth: () => keyStore.clearDriveAuth?.(),
    loadSyncState: loadDriveSyncState,
    saveSyncState: saveDriveSyncState,
    getClientConfig: () => ({
      clientId: settings.googleDriveClientId,
      clientSecret: '',
      syncEnabled: settings.googleDriveSyncEnabled !== false,
    }),
    emit,
    fetchImpl,
  });

  const publicSettings = () => ({
    ...settings,
    hasGemini: Boolean(keys.gemini),
    hasDeepgram: Boolean(keys.deepgram),
    hasGroq: Boolean(keys.groq),
    hasSoniox: Boolean(keys.soniox),
    driveStatus: driveSync.getStatus(),
    encryptionAvailable: keyStore.isEncryptionAvailable(),
    storageWarning,
    languages: LANGUAGES,
    sttProviders: STT_PROVIDERS,
    summaryLevels: SUMMARY_LEVELS,
  });

  const validateRequiredKeys = () => {
    if (settings.sttProvider === 'soniox') {
      if (!keys.soniox) throw new Error('Add your Soniox API key in Connection settings, or switch STT to Gemini Live.');
      return;
    }
    if (!keys.gemini) throw new Error('Add your Gemini API key in Connection settings first.');
    if (settings.sttProvider === 'groq' && !keys.groq) {
      throw new Error('Add your Groq API key in Connection settings, or switch STT to Gemini Audio.');
    }
    if (settings.sttProvider === 'deepgram' && !keys.deepgram) {
      throw new Error('Add your Deepgram API key in Connection settings, or switch STT to Gemini Audio.');
    }
  };

  const applyWakeLock = async enabled => {
    const disabled = Boolean(enabled);
    if (nativePlugin && typeof nativePlugin.setIdleTimerDisabled === 'function') {
      try {
        await nativePlugin.setIdleTimerDisabled({ disabled });
      } catch {}
      return;
    }
    if (disabled) {
      if (!wakeLockSentinel && navigatorObj?.wakeLock?.request) {
        try {
          wakeLockSentinel = await navigatorObj.wakeLock.request('screen');
          wakeLockSentinel?.addEventListener?.('release', () => { wakeLockSentinel = null; });
        } catch {}
      }
    } else if (wakeLockSentinel) {
      try {
        await wakeLockSentinel.release();
      } catch {}
      wakeLockSentinel = null;
    }
  };

  const ensureInitialized = async () => {
    if (initialized) return;
    if (!initPromise) {
      initPromise = (async () => {
        try {
          const raw = settingsStorage.getItem(SETTINGS_STORAGE_KEY);
          if (raw) {
            const parsed = JSON.parse(raw);
            settings = normalizeSettings(parsed);
          }
        } catch {
          storageWarning = 'Saved settings could not be opened. Please check your preferences.';
        }

        try {
          const loaded = await keyStore.loadKeys();
          keys = {
            gemini: typeof loaded?.gemini === 'string' ? loaded.gemini : '',
            deepgram: typeof loaded?.deepgram === 'string' ? loaded.deepgram : '',
            groq: typeof loaded?.groq === 'string' ? loaded.groq : '',
            soniox: typeof loaded?.soniox === 'string' ? loaded.soniox : '',
          };
        } catch {
          storageWarning = 'Saved API keys could not be unlocked. Please enter your keys again.';
        }

        if (!keyStore.isEncryptionAvailable()) {
          settings.remember = false;
        }

        if (nativePlugin && typeof nativePlugin.addListener === 'function') {
          try {
            const h1 = await nativePlugin.addListener('audioInterruption', payload => {
              emit({
                type: 'audio-interruption',
                phase: payload?.type || payload?.phase || 'began',
                shouldResume: Boolean(payload?.shouldResume),
              });
            });
            const h2 = await nativePlugin.addListener('audioRouteChange', payload => {
              emit({
                type: 'audio-route-change',
                reason: payload?.reason || '',
              });
            });
            if (h1) nativeListenerHandles.push(h1);
            if (h2) nativeListenerHandles.push(h2);
          } catch {}
        }

        initialized = true;
      })();
    }
    await initPromise;
  };

  const api = {
    async settings() {
      await ensureInitialized();
      return publicSettings();
    },

    async saveSettings(input) {
      await ensureInitialized();
      if (speech && !speech.closed) {
        throw new Error('Stop listening before changing connection settings.');
      }
      if (!input || typeof input !== 'object') {
        throw new Error('Invalid settings.');
      }

      const nextKeys = { ...keys };
      for (const name of ['gemini', 'deepgram', 'groq', 'soniox']) {
        if (typeof input[name] === 'string' && input[name].trim()) {
          if (input[name].length > 2048 || /[\r\n]/.test(input[name])) {
            throw new Error('The API key contains invalid characters.');
          }
          nextKeys[name] = input[name].trim();
        }
      }

      const oldKeys = { ...keys };
      const oldSettings = { ...settings };
      keys = nextKeys;
      settings = normalizeSettings(input);

      try {
        await keyStore.saveKeys(keys, { remember: settings.remember });
        persistNonSecretSettings();
      } catch (error) {
        keys = oldKeys;
        settings = oldSettings;
        throw error;
      }

      speech?.dispose();
      speech = null;
      retryQueue?.dispose();
      retryQueue = makeRetryQueue();
      storageWarning = '';
      return publicSettings();
    },

    async forgetKeys() {
      await ensureInitialized();
      if (speech && !speech.closed) {
        throw new Error('Stop listening first.');
      }
      speech?.dispose();
      speech = null;
      retryQueue?.dispose();
      retryQueue = makeRetryQueue();
      await keyStore.forgetKeys();
      keys = { gemini: '', deepgram: '', groq: '', soniox: '' };
      settings.remember = false;
      persistNonSecretSettings();
      return publicSettings();
    },

    async testConnection(candidateSettings = null) {
      await ensureInitialized();
      const testSettings = candidateSettings && typeof candidateSettings === 'object'
        ? normalizeSettings({ ...settings, ...candidateSettings })
        : settings;
      const testKeys = {
        gemini: (typeof candidateSettings?.gemini === 'string' && candidateSettings.gemini.trim())
          ? candidateSettings.gemini.trim()
          : keys.gemini,
        groq: (typeof candidateSettings?.groq === 'string' && candidateSettings.groq.trim())
          ? candidateSettings.groq.trim()
          : keys.groq,
        deepgram: (typeof candidateSettings?.deepgram === 'string' && candidateSettings.deepgram.trim())
          ? candidateSettings.deepgram.trim()
          : keys.deepgram,
        soniox: (typeof candidateSettings?.soniox === 'string' && candidateSettings.soniox.trim())
          ? candidateSettings.soniox.trim()
          : keys.soniox,
      };

      if (testSettings.sttProvider === 'soniox') {
        if (!testKeys.soniox) throw new Error('Save your Soniox API key first.');
        await new Promise((resolve, reject) => {
          const socket = new WebSocketImpl('wss://stt-rt.soniox.com/transcribe-websocket', { handshakeTimeout: 12000 });
          const timer = setTimeout(() => { socket.terminate(); reject(new Error('Soniox connection timed out.')); }, 13000);
          timer.unref?.();
          socket.on('error', () => { clearTimeout(timer); reject(new Error('Soniox connection failed. Check your network.')); });
          socket.on('open', () => {
            socket.send(JSON.stringify({
              api_key: testKeys.soniox,
              model: 'stt-rt-v6',
              audio_format: 'pcm_s16le',
              sample_rate: 16000,
              num_channels: 1,
            }));
            socket.send('');
          });
          socket.on('message', data => {
            try {
              const text = typeof data === 'string' ? data : ArrayBuffer.isView(data) ? new TextDecoder().decode(data) : String(data);
              const msg = JSON.parse(text);
              if (msg.error_code) {
                clearTimeout(timer);
                socket.terminate();
                reject(new Error(msg.error_message || `Soniox error (${msg.error_code}).`));
              } else {
                clearTimeout(timer);
                socket.close();
                resolve();
              }
            } catch { /* ignore */ }
          });
          socket.on('close', () => { clearTimeout(timer); resolve(); });
        });
        return 'Soniox real-time STT + translation connection is working.';
      }

      if (!testKeys.gemini) throw new Error('Save your Gemini API key first.');
      if (testSettings.sttProvider === 'groq' && !testKeys.groq) throw new Error('Save your Groq API key first.');
      if (testSettings.sttProvider === 'deepgram' && !testKeys.deepgram) throw new Error('Save your Deepgram API key first.');

      const geminiRes = await fetchImpl(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(testSettings.model)}`,
        {
          headers: { 'x-goog-api-key': testKeys.gemini },
          signal: timeoutSignal(15000),
        },
      );
      if (!geminiRes.ok) {
        if (geminiRes.status === 404) throw new Error(`Gemini model "${testSettings.model}" was not found. Check the model name.`);
        if (geminiRes.status === 401 || geminiRes.status === 403 || geminiRes.status === 400) {
          throw new Error(`Gemini rejected the API key (HTTP ${geminiRes.status}).`);
        }
        throw new Error(`Gemini connection failed (HTTP ${geminiRes.status}). Check your key and network.`);
      }

      if (testSettings.sttProvider === 'groq') {
        const groqRes = await fetchImpl('https://api.groq.com/openai/v1/models', {
          headers: { Authorization: `Bearer ${testKeys.groq}` },
          signal: timeoutSignal(15000),
        });
        if (!groqRes.ok) {
          throw new Error(`Groq connection failed (HTTP ${groqRes.status}). Check your Groq API key.`);
        }
        return 'Gemini + Groq Whisper connections are working.';
      }

      if (testSettings.sttProvider === 'deepgram') {
        const lang = testSettings.source === 'auto' ? 'multi' : testSettings.source;
        await new Promise((resolve, reject) => {
          const socket = new WebSocketImpl(
            `wss://api.deepgram.com/v1/listen?model=nova-3&language=${encodeURIComponent(lang)}`,
            {
              headers: { Authorization: `Token ${testKeys.deepgram}` },
              handshakeTimeout: 15000,
            },
          );
          let settled = false;
          let onError;
          let onUnexpectedResponse;
          let onClose;
          let onOpen;
          const finish = fn => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            socket.removeListener?.('error', onError);
            socket.removeListener?.('unexpected-response', onUnexpectedResponse);
            socket.removeListener?.('close', onClose);
            socket.removeListener?.('open', onOpen);
            fn();
          };
          const timer = setTimeout(() => {
            finish(() => {
              socket.terminate();
              reject(new Error('Deepgram connection timed out.'));
            });
          }, 16000);
          timer.unref?.();
          onError = () => finish(() => reject(new Error('Deepgram connection failed. Check your key and credits.')));
          onUnexpectedResponse = (_request, res) => {
            res?.resume?.();
            finish(() => {
              socket.terminate();
              reject(new Error(`Deepgram rejected the key (HTTP ${res?.statusCode}).`));
            });
          };
          onClose = code => finish(() => reject(new Error(`Deepgram connection closed before opening (code ${code || 1006}).`)));
          onOpen = () => {
            finish(() => {
              socket.send(JSON.stringify({ type: 'CloseStream' }));
              socket.close();
              resolve();
            });
          };
          socket.once('error', onError);
          socket.once('unexpected-response', onUnexpectedResponse);
          socket.once('close', onClose);
          socket.once('open', onOpen);
        });
        return 'Gemini + Deepgram connections are working.';
      }

      if (testSettings.sttProvider === 'gemini-live-translate') {
        const liveOk = await new Promise((resolve, reject) => {
          const socket = new WebSocketImpl(
            'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent',
            {
              headers: { 'x-goog-api-key': testKeys.gemini },
              handshakeTimeout: 10000,
            },
          );
          const timer = setTimeout(() => { socket.terminate(); resolve(false); }, 10000);
          timer.unref?.();
          socket.on('error', () => { clearTimeout(timer); resolve(false); });
          socket.on('unexpected-response', (_req, res) => {
            res?.resume?.();
            clearTimeout(timer);
            socket.terminate();
            if (res?.statusCode === 401 || res?.statusCode === 403) reject(new Error(`Gemini rejected the API key (HTTP ${res.statusCode}).`));
            else resolve(false);
          });
          socket.on('open', () => {
            socket.send(JSON.stringify({
              setup: {
                model: `models/${GEMINI_LIVE_TRANSLATE_MODEL}`,
                generationConfig: {
                  responseModalities: ['AUDIO'],
                  translationConfig: { targetLanguageCode: testSettings.target || 'en' },
                },
                inputAudioTranscription: {},
                outputAudioTranscription: {},
              },
            }));
          });
          socket.on('message', data => {
            try {
              const text = typeof data === 'string' ? data : ArrayBuffer.isView(data) ? new TextDecoder().decode(data) : String(data);
              const msg = JSON.parse(text);
              if (msg.setupComplete !== undefined) { clearTimeout(timer); socket.close(); resolve(true); }
              else if (msg.error) { clearTimeout(timer); socket.terminate(); resolve(false); }
            } catch { /* ignore */ }
          });
          socket.on('close', () => { clearTimeout(timer); resolve(false); });
        });
        return liveOk
          ? 'Gemini Live Translate (single-hop) is working.'
          : 'Gemini translation is working (Gemini Live Translate unavailable on this key; app will auto-fallback to Gemini Live Streaming).';
      }

      if (testSettings.sttProvider === 'gemini-live') {
        const liveOk = await new Promise((resolve, reject) => {
          const socket = new WebSocketImpl(
            'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent',
            {
              headers: { 'x-goog-api-key': testKeys.gemini },
              handshakeTimeout: 10000,
            },
          );
          let settled = false;
          const finish = fn => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            fn();
          };
          const timer = setTimeout(() => {
            finish(() => {
              socket.terminate();
              resolve(false);
            });
          }, 10000);
          timer.unref?.();
          socket.on('error', () => finish(() => resolve(false)));
          socket.on('unexpected-response', (_req, res) => {
            res?.resume?.();
            finish(() => {
              socket.terminate();
              if (res?.statusCode === 401 || res?.statusCode === 403) {
                reject(new Error(`Gemini rejected the API key (HTTP ${res.statusCode}).`));
              } else {
                resolve(false);
              }
            });
          });
          socket.on('open', () => {
            socket.send(JSON.stringify({
              setup: {
                model: `models/${GEMINI_LIVE_STT_MODEL}`,
                generationConfig: { responseModalities: ['TEXT'] },
                inputAudioTranscription: {},
              },
            }));
          });
          socket.on('message', data => {
            try {
              const text = typeof data === 'string'
                ? data
                : ArrayBuffer.isView(data)
                  ? new TextDecoder().decode(data)
                  : String(data);
              const msg = JSON.parse(text);
              if (msg.setupComplete !== undefined) {
                finish(() => {
                  socket.close();
                  resolve(true);
                });
              } else if (msg.error) {
                finish(() => {
                  socket.terminate();
                  resolve(false);
                });
              }
            } catch { /* ignore non-JSON */ }
          });
          socket.on('close', () => finish(() => resolve(false)));
        });
        return liveOk
          ? 'Gemini Live streaming + Gemini translation are working.'
          : 'Gemini translation is working (Gemini Live unavailable on this key; app will auto-fallback to Gemini Audio).';
      }

      return 'Gemini API connection is working (translation + audio).';
    },

    async start(input) {
      await ensureInitialized();
      validateRequiredKeys();
      if (speech && !speech.closed) {
        throw new Error('A listening session is already running.');
      }
      if (!SUPPORTED_SAMPLE_RATES.includes(input?.sampleRate)) {
        throw new Error('This microphone sample rate is not supported.');
      }
      if (nativePlugin && typeof nativePlugin.configureAudioSession === 'function') {
        await nativePlugin.configureAudioSession({ noiseMode: settings.noiseMode }).catch(() => {});
      }
      await applyWakeLock(true);
      speech?.dispose();
      sessionRecorder?.discard();
      lastFinalizedAudio = null;
      sessionRecorder = new SessionAudioRecorder(input.sampleRate, 1);
      speech = new SpeechSession(settings, keys, emit, { WebSocketImpl, fetchImpl });
      try {
        await speech.start(input.sampleRate, input.offset);
      } catch (error) {
        speech.dispose();
        speech = null;
        sessionRecorder?.discard();
        sessionRecorder = null;
        if (!pinned) await applyWakeLock(false);
        throw error;
      }
      return true;
    },

    audio(buffer) {
      if (speech && !speech.closed && !speech.paused) {
        sessionRecorder?.append(buffer);
      }
      speech?.audio(buffer);
    },

    async pause() {
      speech?.pause();
      return true;
    },

    async resume() {
      if (nativePlugin && typeof nativePlugin.configureAudioSession === 'function') {
        await nativePlugin.configureAudioSession({ noiseMode: settings.noiseMode }).catch(() => {});
      }
      await applyWakeLock(true);
      await speech?.resume();
      return true;
    },

    async stop() {
      speech?.stop();
      if (sessionRecorder) {
        const finalized = sessionRecorder.finalize();
        sessionRecorder = null;
        if (finalized) {
          lastFinalizedAudio = finalized;
        }
      }
      if (!pinned) await applyWakeLock(false);
      return true;
    },

    async hasPendingAudio() {
      return Boolean(lastFinalizedAudio || sessionRecorder?.hasAudio());
    },

    async reset() {
      speech?.dispose();
      speech = null;
      sessionRecorder?.discard();
      sessionRecorder = null;
      lastFinalizedAudio = null;
      retryQueue?.dispose();
      retryQueue = makeRetryQueue();
      segmentsById.clear();
      if (!pinned) await applyWakeLock(false);
      return true;
    },

    async setTarget(target) {
      await ensureInitialized();
      if (!Object.hasOwn(LANGUAGES, target)) throw new Error('Invalid target language.');
      settings.target = target;
      persistNonSecretSettings();
      await speech?.setTarget(target);
      return true;
    },

    async setSource(source) {
      await ensureInitialized();
      if (source !== 'auto' && !Object.hasOwn(LANGUAGES, source)) throw new Error('Invalid spoken language.');
      settings.source = source;
      persistNonSecretSettings();
      await speech?.setSource(source);
      return true;
    },

    async setLanguages(input) {
      await ensureInitialized();
      const source = input?.source;
      const target = input?.target;
      if (source !== 'auto' && !Object.hasOwn(LANGUAGES, source)) throw new Error('Invalid spoken language.');
      if (!Object.hasOwn(LANGUAGES, target)) throw new Error('Invalid target language.');
      settings.source = source;
      settings.target = target;
      persistNonSecretSettings();
      await speech?.setLanguages(source, target);
      return { source: settings.source, target: settings.target };
    },

    async setNoiseMode(mode) {
      await ensureInitialized();
      if (!['voice-focus', 'far-field', 'raw-dialogue'].includes(mode)) throw new Error('Invalid audio mode.');
      settings.noiseMode = mode;
      persistNonSecretSettings();
      return publicSettings();
    },

    async retry(id) {
      await ensureInitialized();
      if (!keys.gemini) throw new Error('Add your Gemini API key in Connection settings.');
      const previous = typeof id === 'string' ? segmentsById.get(id) : null;
      if (!previous) throw new Error('This caption is not available for retry.');
      const segment = { ...previous, target: settings.target };
      speech?.queue?.cancel(id);
      emit({ type: 'segment', segment });
      retryQueue.submit(segment, []);
      return true;
    },

    async pin(value) {
      pinned = value === true;
      await applyWakeLock(pinned || Boolean(speech && !speech.closed && !speech.paused));
      return pinned;
    },

    async openKeyPage(provider) {
      if (!Object.hasOwn(KEY_PAGES, provider)) throw new Error('Unsupported link.');
      const url = KEY_PAGES[provider];
      if (nativePlugin && typeof nativePlugin.openExternal === 'function') {
        await nativePlugin.openExternal({ url });
        return true;
      }
      windowObj?.open?.(url, '_blank', 'noopener,noreferrer');
      return true;
    },

    async export({ segments, format }) {
      if (!['txt', 'json', 'srt'].includes(format) || !Array.isArray(segments) || segments.length > 20000) {
        throw new Error('Invalid transcript export.');
      }
      const clean = segments
        .filter(s => s && typeof s.text === 'string')
        .map(s => ({
          text: s.text.slice(0, 10000),
          translation: typeof s.translation === 'string' ? s.translation.slice(0, 16000) : '',
          speaker: Number.isInteger(s.speaker) ? s.speaker : null,
          target: String(s.target || '').slice(0, 15),
          start: Number.isFinite(s.start) ? Math.max(0, s.start) : 0,
          end: Number.isFinite(s.end) ? Math.max(0, s.end) : 0,
          final: s.final === true,
          done: s.done === true,
          unconfirmed: s.unconfirmed === true,
        }));
      const content = exportTranscript(clean, format);
      const filename = `Polyglot-${new Date().toISOString().slice(0, 10)}.${format}`;
      const mimeType = format === 'json'
        ? 'application/json'
        : format === 'srt'
          ? 'application/x-subrip'
          : 'text/plain;charset=utf-8';

      if (nativePlugin && typeof nativePlugin.shareFile === 'function') {
        const res = await nativePlugin.shareFile({
          filename,
          mimeType,
          content,
          isBase64: false,
        });
        return res?.completed !== false;
      }

      if (navigatorObj?.share && typeof File === 'function') {
        try {
          const file = new File([content], filename, { type: mimeType });
          if (!navigatorObj.canShare || navigatorObj.canShare({ files: [file] })) {
            await navigatorObj.share({ files: [file], title: filename });
            return true;
          }
        } catch (error) {
          if (error?.name === 'AbortError') return false;
        }
      }

      if (documentObj && typeof Blob === 'function' && typeof URL?.createObjectURL === 'function') {
        const blob = new Blob([content], { type: mimeType });
        const url = URL.createObjectURL(blob);
        const anchor = documentObj.createElement('a');
        anchor.href = url;
        anchor.download = filename;
        anchor.style.display = 'none';
        documentObj.body.append(anchor);
        anchor.click();
        anchor.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        return true;
      }

      return false;
    },

    async listHistory() {
      await ensureInitialized();
      return historyStore.list();
    },

    async getHistory(id) {
      await ensureInitialized();
      if (typeof id !== 'string' || !id) throw new Error('Invalid conversation ID.');
      const item = await historyStore.get(id);
      if (!item) throw new Error('Conversation not found.');
      return item;
    },

    async saveHistory(input) {
      await ensureInitialized();
      const hasSegments = input && Array.isArray(input.segments) && input.segments.length > 0;
      const pendingAudio = lastFinalizedAudio;
      if (!hasSegments && !pendingAudio) {
        throw new Error('Cannot save an empty conversation.');
      }
      const rand = Math.floor(Math.random() * 0xffff).toString(16).padStart(4, '0');
      const id = typeof input?.id === 'string' && /^conv-[a-z0-9-]{1,64}$/i.test(input.id)
        ? input.id
        : `conv-${Date.now()}-${rand}`;
      let audioMeta = input?.audio || null;
      if (pendingAudio) {
        try {
          audioMeta = await audioStore.save(id, pendingAudio.bytes, pendingAudio);
        } catch {
          audioMeta = null;
        }
        lastFinalizedAudio = null;
      }
      const duration = Math.max(Number(input?.duration) || 0, Number(audioMeta?.durationSec) || 0);
      const saved = await historyStore.save({
        ...input,
        id,
        duration,
        segments: hasSegments ? input.segments : [],
        audio: audioMeta,
      });
      if (settings.googleDriveSyncEnabled !== false) {
        void driveSync.pushConversation(saved.id);
      }
      return saved;
    },

    async getAudioUrl(id) {
      await ensureInitialized();
      if (typeof id !== 'string' || !/^conv-[a-z0-9-]{1,64}$/i.test(id)) throw new Error('Invalid conversation ID.');
      const entry = await audioStore.get(id);
      if (!entry) {
        const record = await historyStore.get(id);
        if (record?.cloud?.audioFileId || (record?.audio && driveSync.isConnected())) {
          return {
            url: '',
            availableInCloud: true,
            mimeType: record.audio?.mimeType || 'audio/wav',
            ext: record.audio?.ext || 'wav',
            sizeBytes: record.audio?.sizeBytes || 0,
            durationSec: record.audio?.durationSec || record.duration || 0,
            source: record.audio?.source || 'recorded',
            originalName: record.audio?.originalName || '',
          };
        }
        return null;
      }
      if (typeof Blob === 'undefined' || typeof URL?.createObjectURL !== 'function') {
        return null;
      }
      const url = URL.createObjectURL(new Blob([entry.bytes], { type: entry.meta.mimeType }));
      activeBlobUrls.add(url);
      return {
        url,
        availableInCloud: false,
        mimeType: entry.meta.mimeType,
        ext: entry.meta.ext,
        sizeBytes: entry.meta.sizeBytes,
        durationSec: entry.meta.durationSec || 0,
        source: entry.meta.source || 'recorded',
        originalName: entry.meta.originalName || '',
      };
    },

    async getAudioBytes(id) {
      await ensureInitialized();
      if (typeof id !== 'string' || !/^conv-[a-z0-9-]{1,64}$/i.test(id)) throw new Error('Invalid conversation ID.');
      const entry = await audioStore.get(id);
      if (!entry) return null;
      return { bytes: entry.bytes, mimeType: entry.meta.mimeType };
    },

    revokeAudioUrl(url) {
      if (typeof url === 'string' && activeBlobUrls.has(url)) {
        activeBlobUrls.delete(url);
        try { URL.revokeObjectURL(url); } catch {}
      }
    },

    async exportAudio(id) {
      await ensureInitialized();
      if (typeof id !== 'string' || !/^conv-[a-z0-9-]{1,64}$/i.test(id)) throw new Error('Invalid conversation ID.');
      const record = await historyStore.get(id);
      if (!record) throw new Error('Conversation not found.');
      let entry = await audioStore.get(id);
      if (!entry && record.cloud?.audioFileId) {
        await driveSync.ensureLocalAudio(id);
        entry = await audioStore.get(id);
      }
      if (!entry) throw new Error('No saved audio found for this conversation.');
      const safeTitle = String(record.title || 'Polyglot')
        .replace(/[<>:"/\\|?*\x00-\x1f]/g, '')
        .replace(/\s+/g, '-')
        .slice(0, 60) || 'Polyglot';
      const dateStamp = (record.createdAt || new Date().toISOString()).slice(0, 10);
      const filename = `${safeTitle}-${dateStamp}.${entry.meta.ext || 'wav'}`;
      const mimeType = entry.meta.mimeType || 'audio/wav';

      if (nativePlugin && typeof nativePlugin.shareFile === 'function') {
        const res = await nativePlugin.shareFile({
          filename,
          mimeType,
          content: bytesToBase64(entry.bytes),
          isBase64: true,
        });
        return res?.completed !== false;
      }

      if (navigatorObj?.share && typeof File === 'function') {
        try {
          const file = new File([entry.bytes], filename, { type: mimeType });
          if (!navigatorObj.canShare || navigatorObj.canShare({ files: [file] })) {
            await navigatorObj.share({ files: [file], title: filename });
            return true;
          }
        } catch (error) {
          if (error?.name === 'AbortError') return false;
        }
      }

      if (documentObj && typeof Blob === 'function' && typeof URL?.createObjectURL === 'function') {
        const blob = new Blob([entry.bytes], { type: mimeType });
        const url = URL.createObjectURL(blob);
        const anchor = documentObj.createElement('a');
        anchor.href = url;
        anchor.download = filename;
        anchor.style.display = 'none';
        documentObj.body.append(anchor);
        anchor.click();
        anchor.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        return true;
      }

      return false;
    },

    async refineHistoryFromAudio(input) {
      await ensureInitialized();
      if (!keys.gemini) throw new Error('Add your Gemini API key in Connection settings.');
      const id = typeof input === 'string' ? input : input?.id;
      if (typeof id !== 'string' || !/^conv-[a-z0-9-]{1,64}$/i.test(id)) throw new Error('Invalid conversation ID.');
      const record = await historyStore.get(id);
      if (!record) throw new Error('Conversation not found.');
      let entry = await audioStore.get(id);
      if (!entry && record.cloud?.audioFileId) {
        await driveSync.ensureLocalAudio(id);
        entry = await audioStore.get(id);
      }
      if (!entry) throw new Error('No saved audio found for this conversation.');

      const chunks = Array.isArray(input?.chunks) && input.chunks.length > 0
        ? input.chunks.map(c => {
          const b = c?.bytes instanceof Uint8Array ? c.bytes : new Uint8Array(c?.bytes || 0);
          if (!b.byteLength || b.byteLength > MAX_INLINE_CHUNK_BYTES) {
            throw new Error('Audio chunk exceeds the 18 MB inline upload limit.');
          }
          return {
            bytes: b,
            startSec: Number.isFinite(c.startSec) ? c.startSec : 0,
            durationSec: Number.isFinite(c.durationSec) ? c.durationSec : 0,
            mimeType: typeof c.mimeType === 'string' ? c.mimeType : 'audio/wav',
          };
        })
        : null;

      const source = (input?.source === 'auto' || Object.hasOwn(LANGUAGES, input?.source)) ? input.source : record.source;
      const target = Object.hasOwn(LANGUAGES, input?.target) ? input.target : record.target;
      const model = settings.polishModel || settings.model || DEFAULT_POLISH_MODEL;
      const fallbackModels = [...new Set([settings.polishModel, settings.model, DEFAULT_POLISH_MODEL, DEFAULT_GEMINI_MODEL, 'gemini-3.6-flash'].filter(Boolean))];

      const result = await transcribeAudioOffline({
        audioBytes: entry.bytes,
        mimeType: entry.meta.mimeType,
        chunks,
        source,
        target,
        customVocabulary: settings.customVocabulary,
        model,
        fallbackModels,
        key: keys.gemini,
        fetchImpl,
        onProgress: progress => emit({ type: 'refine-progress', id, ...progress }),
      });

      if (result.segments.length === 0) {
        throw new Error(
          record.segments.length > 0
            ? 'Gemini did not detect clear speech in the saved audio. Your original script was kept unchanged.'
            : 'No clear speech was detected in the saved audio.',
        );
      }

      const audioDuration = Number(entry.meta?.durationSec) || Number(record.audio?.durationSec) || 0;
      const maxSegEnd = result.segments.reduce((m, s) => Math.max(m, s.end || 0), 0);
      const nextDuration = audioDuration > 0 ? audioDuration : Math.max(record.duration || 0, maxSegEnd);
      const updated = await historyStore.updateSegments(id, result.segments, {
        source,
        target,
        duration: nextDuration,
        summaryLevel: settings.summaryLevel || DEFAULT_SUMMARY_LEVEL,
      });
      if (updated && settings.googleDriveSyncEnabled !== false) {
        void driveSync.pushConversation(updated.id);
      }
      return updated;
    },

    async restoreOriginalScript(id) {
      await ensureInitialized();
      if (typeof id !== 'string' || !/^conv-[a-z0-9-]{1,64}$/i.test(id)) throw new Error('Invalid conversation ID.');
      const restored = await historyStore.restoreOriginalSegments(id);
      if (!restored) throw new Error('No original script backup is available for this conversation.');
      if (settings.googleDriveSyncEnabled !== false) {
        void driveSync.pushConversation(restored.id);
      }
      return restored;
    },

    async importAudio(input) {
      await ensureInitialized();
      if (!keys.gemini) throw new Error('Add your Gemini API key in Connection settings.');
      if (!input || !input.bytes) throw new Error('No audio file provided.');
      const raw = input.bytes instanceof Uint8Array
        ? input.bytes
        : input.bytes instanceof ArrayBuffer
          ? new Uint8Array(input.bytes)
          : ArrayBuffer.isView(input.bytes)
            ? new Uint8Array(input.bytes.buffer, input.bytes.byteOffset, input.bytes.byteLength)
            : new Uint8Array(input.bytes);
      if (!raw.byteLength) throw new Error('Audio file is empty.');
      if (raw.byteLength > MAX_IMPORT_AUDIO_BYTES) {
        throw new Error('Audio file is too large (maximum 150 MB).');
      }

      const originalName = typeof input.originalName === 'string'
        ? input.originalName.split(/[\\/]/).pop().slice(0, 180)
        : 'imported-audio.wav';
      const mimeType = typeof input.mimeType === 'string' ? input.mimeType : 'audio/wav';
      const source = (input.source === 'auto' || Object.hasOwn(LANGUAGES, input.source)) ? input.source : settings.source;
      const target = Object.hasOwn(LANGUAGES, input.target) ? input.target : settings.target;
      const durationSec = Number.isFinite(input.durationSec) && input.durationSec >= 0 ? input.durationSec : 0;
      const rand = Math.floor(Math.random() * 0xffff).toString(16).padStart(4, '0');
      const id = `conv-${Date.now()}-${rand}`;

      const chunks = Array.isArray(input.chunks) && input.chunks.length > 0
        ? input.chunks.map(c => {
          const b = c?.bytes instanceof Uint8Array ? c.bytes : new Uint8Array(c?.bytes || 0);
          if (!b.byteLength || b.byteLength > MAX_INLINE_CHUNK_BYTES) {
            throw new Error('Audio chunk exceeds the 18 MB inline upload limit.');
          }
          return {
            bytes: b,
            startSec: Number.isFinite(c.startSec) ? c.startSec : 0,
            durationSec: Number.isFinite(c.durationSec) ? c.durationSec : 0,
            mimeType: typeof c.mimeType === 'string' ? c.mimeType : 'audio/wav',
          };
        })
        : null;

      const audioMeta = await audioStore.save(id, raw, {
        mimeType,
        originalName,
        durationSec,
        source: 'imported',
      });

      try {
        const model = settings.polishModel || settings.model || DEFAULT_POLISH_MODEL;
        const fallbackModels = [...new Set([settings.polishModel, settings.model, DEFAULT_POLISH_MODEL, DEFAULT_GEMINI_MODEL, 'gemini-3.6-flash'].filter(Boolean))];
        const result = await transcribeAudioOffline({
          audioBytes: raw,
          mimeType: audioMeta.mimeType,
          chunks,
          source,
          target,
          customVocabulary: settings.customVocabulary,
          model,
          fallbackModels,
          key: keys.gemini,
          fetchImpl,
          onProgress: progress => emit({ type: 'refine-progress', id, ...progress }),
        });

        const now = new Date().toISOString();
        const maxSegEnd = result.segments.reduce((m, s) => Math.max(m, s.end || 0), 0);
        const authDuration = Number(audioMeta?.durationSec) || durationSec || 0;
        const nextDuration = authDuration > 0 ? authDuration : maxSegEnd;
        const baseTitle = originalName.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim().slice(0, 120) || 'Imported audio';
        const saved = await historyStore.save({
          id,
          title: baseTitle,
          createdAt: now,
          endedAt: now,
          duration: nextDuration,
          source,
          target,
          segments: result.segments,
          audio: audioMeta,
          audioRefined: true,
          audioRefinedAt: now,
          summary: { status: 'pending', level: settings.summaryLevel || DEFAULT_SUMMARY_LEVEL },
        });
        if (settings.googleDriveSyncEnabled !== false) {
          void driveSync.pushConversation(saved.id);
        }
        return saved;
      } catch (error) {
        await audioStore.delete(id).catch(() => {});
        throw error;
      }
    },

    async summarizeHistory(idOrOpts, options = {}) {
      await ensureInitialized();
      const id = typeof idOrOpts === 'object' && idOrOpts !== null ? idOrOpts.id : idOrOpts;
      const requestedLevel = typeof idOrOpts === 'object' && idOrOpts !== null
        ? idOrOpts.level
        : (typeof options === 'string' ? options : options?.level);
      const force = typeof idOrOpts === 'object' && idOrOpts !== null
        ? idOrOpts.force === true
        : (typeof options === 'object' && options !== null && options.force === true);
      if (typeof id !== 'string' || !id) throw new Error('Invalid conversation ID.');
      const record = await historyStore.get(id);
      if (!record) throw new Error('Conversation not found.');
      const level = normalizeSummaryLevel(requestedLevel || settings.summaryLevel || DEFAULT_SUMMARY_LEVEL);
      const cached = record.summary?.levels?.[level];
      if (!force && cached?.status === 'ready' && cached.overview) {
        return (await historyStore.updateSummary(id, { ...cached, level })) || {
          ...record,
          summary: { ...record.summary, ...cached, level, levels: { ...(record.summary?.levels || {}), [level]: cached } },
        };
      }
      try {
        const summary = await summarizeConversation({
          segments: record.segments,
          source: record.source,
          target: record.target,
          level,
          customVocabulary: settings.customVocabulary,
          model: settings.polishModel || settings.model || DEFAULT_POLISH_MODEL,
          fallbackModels: [...new Set([settings.polishModel, settings.model, DEFAULT_POLISH_MODEL, DEFAULT_GEMINI_MODEL, 'gemini-3.6-flash'].filter(Boolean))],
          key: keys.gemini,
          fetchImpl,
        });
        const updated = (await historyStore.updateSummary(id, summary)) || { ...record, summary };
        if (settings.googleDriveSyncEnabled !== false) {
          void driveSync.pushConversation(id);
        }
        return updated;
      } catch (error) {
        const failedVariant = {
          level,
          status: 'failed',
          error: error.message || 'Could not generate summary.',
        };
        return (await historyStore.updateSummary(id, failedVariant)) || { ...record, summary: failedVariant };
      }
    },

    async deleteHistory(id) {
      await ensureInitialized();
      if (typeof id !== 'string' || !id) throw new Error('Invalid conversation ID.');
      const existing = await historyStore.get(id);
      await historyStore.delete(id);
      if (existing) {
        void driveSync.queueDelete(id, existing.cloud);
      }
      return historyStore.list();
    },

    async driveStatus() {
      await ensureInitialized();
      await driveSync.ensureHydrated();
      return driveSync.getStatus();
    },

    async driveSignIn(input = {}) {
      await ensureInitialized();
      const clientId = typeof input?.clientId === 'string' && input.clientId.trim()
        ? input.clientId.trim()
        : settings.googleDriveClientId;
      if (!clientId) {
        throw new Error('Enter your Google OAuth Client ID first.');
      }
      settings.googleDriveClientId = clientId;
      persistNonSecretSettings();

      let tokens;
      if (oauthHandler) {
        tokens = await oauthHandler({ clientId, fetchImpl });
      } else if (nativePlugin && typeof nativePlugin.startOAuthSession === 'function') {
        const { scheme, redirectUri } = deriveIosRedirectUri(clientId);
        const pkce = await generatePkcePair();
        const authUrl = buildGoogleAuthUrl({
          clientId,
          redirectUri,
          codeChallenge: pkce.challenge,
          state: pkce.state,
        });
        const res = await nativePlugin.startOAuthSession({ url: authUrl, callbackScheme: scheme });
        const callbackUrl = new URL(res?.callbackUrl || '');
        const errorParam = callbackUrl.searchParams.get('error');
        if (errorParam) throw new Error(`Google sign-in was cancelled (${errorParam}).`);
        const code = callbackUrl.searchParams.get('code');
        const state = callbackUrl.searchParams.get('state');
        if (!code || state !== pkce.state) throw new Error('Invalid OAuth callback state.');
        tokens = await exchangeAuthCode({
          code,
          clientId,
          codeVerifier: pkce.verifier,
          redirectUri,
          fetchImpl,
        });
      } else {
        throw new Error('Google Drive sign-in requires the Polyglot Live iOS app.');
      }

      const status = await driveSync.connectWithTokens(tokens);
      try {
        await driveSync.syncNow();
      } catch { /* status carries error */ }
      return { ...status, ...driveSync.getStatus() };
    },

    async driveSignOut() {
      await ensureInitialized();
      return driveSync.disconnect();
    },

    async driveSync() {
      await ensureInitialized();
      return driveSync.syncNow();
    },

    async downloadAudioFromDrive(id) {
      await ensureInitialized();
      if (typeof id !== 'string' || !/^conv-[a-z0-9-]{1,64}$/i.test(id)) throw new Error('Invalid conversation ID.');
      await driveSync.ensureLocalAudio(id);
      return api.getAudioUrl(id);
    },

    onEvent(callback) {
      if (typeof callback !== 'function') return () => {};
      eventListeners.add(callback);
      return () => eventListeners.delete(callback);
    },

    dispose() {
      speech?.dispose();
      speech = null;
      sessionRecorder?.discard();
      sessionRecorder = null;
      lastFinalizedAudio = null;
      for (const url of activeBlobUrls) {
        try { URL.revokeObjectURL(url); } catch {}
      }
      activeBlobUrls.clear();
      retryQueue?.dispose();
      segmentsById.clear();
      eventListeners.clear();
      for (const handle of nativeListenerHandles.splice(0)) {
        try { handle?.remove?.(); } catch {}
      }
      void applyWakeLock(false);
    },
  };

  return api;
}

let defaultBridge = null;

export function initBridge(options = {}) {
  if (!defaultBridge) {
    defaultBridge = createPolyglotBridge(options);
    if (typeof window !== 'undefined') {
      window.polyglot = defaultBridge;
    }
  }
  return defaultBridge;
}

export const bridgeReady = (() => {
  if (typeof window !== 'undefined') {
    if (!window.polyglot) {
      initBridge();
    } else {
      defaultBridge = window.polyglot;
    }
    return Promise.resolve(window.polyglot);
  }
  return Promise.resolve(null);
})();
