import {
  DEFAULT_GEMINI_MODEL,
  DEFAULT_POLISH_MODEL,
  TRANSLATION_FALLBACK_MODELS,
  ModelHealthTracker,
  GEMINI_LIVE_STT_MODEL,
  GEMINI_LIVE_TRANSLATE_MODEL,
  LANGUAGES,
  toBcp47,
  toIso6391,
  parseCustomVocabulary,
  computeStablePrefix,
  bytesToBase64,
  filterNonSpeechTranscript,
  filterTranscriptForSource,
  mergeTranscript,
  findLiveSentenceSplit,
  sleep,
  splitBySpeaker,
  TranslationQueue,
  translate,
  polishTranslation,
  transcribeAndTranslateWithGemini,
  transcribeWithGemini,
  transcribeWithGroq,
} from './core.js';
import { VadSegmenter } from './vad.js';

function normalizeForDedupe(text = '') {
  return String(text || '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
}

const WS_OPEN = 1;
const utf8Decoder = new TextDecoder();

function decodeWsMessage(data) {
  if (typeof data === 'string') return data;
  if (data instanceof ArrayBuffer) return utf8Decoder.decode(new Uint8Array(data));
  if (ArrayBuffer.isView(data)) return utf8Decoder.decode(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
  if (data && typeof data.toString === 'function') return data.toString();
  return String(data ?? '');
}

class SimpleEventEmitter {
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

  _emit(event, ...args) {
    const list = this._listeners.get(event);
    if (!list || list.length === 0) return;
    for (const fn of [...list]) {
      fn(...args);
    }
  }
}

class BrowserWebSocketAdapter extends SimpleEventEmitter {
  constructor(url, options = {}) {
    super();
    const NativeWS = globalThis.WebSocket;
    if (typeof NativeWS !== 'function') {
      throw new Error('WebSocket is not available in this environment.');
    }

    let finalUrl = url;
    let protocols;
    const headers = options?.headers || {};
    if (url.includes('generativelanguage.googleapis.com') && headers['x-goog-api-key']) {
      const sep = url.includes('?') ? '&' : '?';
      finalUrl = `${url}${sep}key=${encodeURIComponent(headers['x-goog-api-key'])}`;
    } else if (url.includes('api.deepgram.com') && headers.Authorization) {
      const token = String(headers.Authorization).replace(/^Token\s+/i, '').trim();
      if (token) protocols = ['token', token];
    }

    this._ws = protocols ? new NativeWS(finalUrl, protocols) : new NativeWS(finalUrl);
    this._ws.binaryType = 'arraybuffer';

    this._ws.onopen = () => this._emit('open');
    this._ws.onerror = err => this._emit('error', err);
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
      this._emit('message', raw, typeof raw !== 'string');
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
}

function weightedTextLen(str = '') {
  let w = 0;
  for (const ch of String(str || '')) {
    w += /[\uac00-\ud7af\u3040-\u30ff\u4e00-\u9fff]/.test(ch) ? 2.5 : 1;
  }
  return w;
}

function joinTextParts(parts = []) {
  let out = '';
  for (const raw of parts) {
    const part = String(raw || '').trim();
    if (!part) continue;
    if (!out) {
      out = part;
      continue;
    }
    const noSpace = /[\u3040-\u30ff\u3400-\u9fff]$/.test(out) && /^[\u3040-\u30ff\u3400-\u9fff]/.test(part);
    out += (noSpace ? '' : ' ') + part;
  }
  return out;
}

class SpeechSession {
  constructor(settingsOrOptions = {}, keysArg, emitArg, depsArg = {}) {
    let settingsInput = settingsOrOptions;
    let keysInput = keysArg;
    let emitFn = emitArg;
    let deps = depsArg || {};

    if (
      typeof emitArg !== 'function'
      && keysArg === undefined
      && emitArg === undefined
      && settingsOrOptions
      && typeof settingsOrOptions === 'object'
      && ('settings' in settingsOrOptions || 'keys' in settingsOrOptions || 'onEvent' in settingsOrOptions || 'emit' in settingsOrOptions)
    ) {
      settingsInput = settingsOrOptions.settings || {};
      keysInput = settingsOrOptions.keys || {};
      emitFn = settingsOrOptions.onEvent || settingsOrOptions.emit || (() => {});
      deps = settingsOrOptions;
    }

    this.settings = { sttProvider: 'gemini-live', source: 'auto', liveInterval: 1500, noiseMode: 'voice-focus', refineContext: true, ...settingsInput };
    this.effectiveProvider = this.settings.sttProvider || 'gemini-live';
    this.keys = { ...(keysInput || {}) };
    this.emit = typeof emitFn === 'function' ? emitFn : (() => {});
    this.fetchImpl = deps.fetchImpl || globalThis.fetch;
    this.WebSocketImpl = deps.WebSocketImpl || BrowserWebSocketAdapter;
    this.translateFn = deps.translateFn || translate;
    this.transcribeAndTranslateFn = deps.transcribeAndTranslateFn || transcribeAndTranslateWithGemini;
    this.transcribeGeminiFn = deps.transcribeGeminiFn || transcribeWithGemini;
    this.transcribeGroqFn = deps.transcribeGroqFn || transcribeWithGroq;
    this.defaultSampleRate = deps.sampleRate || 16000;
    this.livePauseFallbackMs = deps.livePauseFallbackMs ?? 1200;
    this.liveStopFlushMs = deps.liveStopFlushMs ?? 1500;
    this.liveIdlePunctMs = deps.liveIdlePunctMs ?? 750;
    this.liveIdleNoPunctMs = deps.liveIdleNoPunctMs ?? 1800;
    this.orphanFlushMs = deps.orphanFlushMs ?? 5000;
    this.pendingOrphan = null;
    this.pendingOrphanTimer = null;
    this.sttRetryDelayMs = deps.sttRetryDelayMs ?? 700;
    this.paragraphGapMs = deps.paragraphGapMs ?? 6000;
    this.paragraphMaxWeightedChars = deps.paragraphMaxWeightedChars ?? 680;
    this.paragraphMerge = deps.paragraphMerge !== false;
    this.maxRetainedParagraphs = deps.maxRetainedParagraphs ?? 300;
    this.interimSuppressedUntil = 0;
    this.polishSuppressedUntil = 0;
    this.liveAutoReconnectMax = deps.liveAutoReconnectMax ?? 3;
    this.liveReconnectAttempts = 0;
    this.liveHealthyTimer = null;
    this.modelHealth = deps.modelHealth || new ModelHealthTracker();
    this.jobTriedModels = new Map();
    this.records = new Map();
    this.recentWindow = [];
    this.activeParagraph = null;
    this.clauseToParagraph = new Map();
    this.paragraphRecords = new Map();
    this.context = [];
    this.sequence = 0;
    this.pendingId = this.nextId();
    this.lastInterimAt = 0;
    this.lastInterimTranslatedText = '';
    this.closed = false;
    this.stopping = false;
    this.paused = false;
    this.reconnecting = false;
    this.liveReconnectQueued = false;
    this.liveReconnectPromise = null;
    this.sonioxReconnectQueued = false;
    this.sonioxReconnectPromise = null;
    this.offset = 0;
    this.maxEndTime = 0;
    this.sampleRate = this.defaultSampleRate;
    this.audioSecondsSent = 0;
    this.liveRawTurnBuffer = '';
    this.liveCommittedOffset = 0;
    this.liveModelTurnBuffer = '';
    this.liveModelCommittedOffset = 0;
    this.liveInterimText = '';
    this.liveIdleInterimPrefix = '';
    this.liveOutputTransBuffer = '';
    this.liveOutputCommittedOffset = 0;
    this.liveModelOutputCommittedOffset = 0;
    this.lastCommittedParagraphId = null;
    this.sonioxFinalOrig = '';
    this.sonioxFinalTrans = '';
    this.sonioxInterimOrig = '';
    this.sonioxInterimTrans = '';
    this.sonioxSpeaker = null;
    this.sonioxLanguage = '';
    this.sonioxStartMs = null;
    this.sonioxEndMs = null;
    this.liveReady = false;
    this.liveSetupTier = 0;
    this.liveMinimalSetup = false;
    this.liveNeedsReconnect = false;
    this.liveIdleTimer = null;
    this.livePendingAudio = [];
    this.livePendingAudioBytes = 0;
    this.maxPendingLiveAudioBytes = 160000;
    this.recentLiveCommitted = [];
    this.liveDedupeWindowMs = deps.liveDedupeWindowMs ?? 8000;
    this.polishControllers = new Set();
    this.pendingStart = null;
    this.pauseFlushTimer = null;
    this.sttQueue = [];
    this.activeStt = 0;
    this.sttConcurrency = 3;
    this.sttWaiters = [];
    this.sttBusy = false;
    this.sttControllers = new Set();
    this._pendingConnects = new Map();
    this.queue = new TranslationQueue(
      job => {
        const useRefinement = job.final === true && this.settings.refineContext !== false;
        const recentChunks = useRefinement
          ? this.recentWindow.filter(entry => entry.target === job.target && entry.id !== job.id).slice(-3)
          : [];
        const attempt = job.attempt || 0;
        const chosenModel = this.pickModelForJob(job);
        const firstByteTimeoutMs = attempt === 0 ? 3500 : 5000;
        const timeoutMs = attempt === 0 ? 7500 : 10000;
        return this.translateFn({
          ...job,
          source: this.settings.source,
          recentChunks,
          refineContext: useRefinement,
          customVocabulary: this.settings.customVocabulary,
          model: chosenModel,
          firstByteTimeoutMs,
          timeoutMs,
          key: this.keys.gemini,
          fetchImpl: this.fetchImpl,
        }).then(result => {
          this.modelHealth.markSuccess(chosenModel);
          this.jobTriedModels.delete(job.id);
          return result;
        }, error => {
          if (error?.name !== 'AbortError') {
            this.modelHealth.markFailure(chosenModel, error);
            if (error?.rateLimited || error?.status === 429) {
              this.interimSuppressedUntil = Math.max(this.interimSuppressedUntil, Date.now() + 60000);
              this.polishSuppressedUntil = Math.max(this.polishSuppressedUntil, Date.now() + 90000);
            }
          }
          throw error;
        });
      },
      event => this.handleQueueEvent(event),
      3,
      {
        maxActiveFinal: 2,
        maxRateLimitRetries: 5,
        usesModelFallback: true,
        fallbackRetryMs: 250,
        onRetry: info => console.warn('[translation-retry]', JSON.stringify(info)),
      },
    );
  }

  pickModelForJob(job) {
    const primary = this.settings.model || DEFAULT_GEMINI_MODEL;
    const attempt = job.attempt || 0;
    if (attempt === 0) {
      this.jobTriedModels.delete(job.id);
      const model = this.modelHealth.pickModel(primary, 0);
      this.jobTriedModels.set(job.id, new Set([model]));
      return model;
    }
    const tried = this.jobTriedModels.get(job.id) || new Set();
    const maxWalk = TRANSLATION_FALLBACK_MODELS.length + 1;
    for (let i = 0; i < maxWalk; i++) {
      const candidate = this.modelHealth.pickModel(primary, i);
      if (!tried.has(candidate)) {
        tried.add(candidate);
        this.jobTriedModels.set(job.id, tried);
        return candidate;
      }
    }
    const fallback = this.modelHealth.pickModel(primary, attempt);
    tried.add(fallback);
    this.jobTriedModels.set(job.id, tried);
    return fallback;
  }

  translationModelForAttempt(attempt = 0) {
    return this.modelHealth.pickModel(this.settings.model || DEFAULT_GEMINI_MODEL, attempt);
  }

  paragraphCommittedText(para) {
    if (!para) return '';
    return joinTextParts(para.clauses.map(c => c.text));
  }

  paragraphDisplayText(para) {
    if (!para) return '';
    const committed = this.paragraphCommittedText(para);
    return para.liveText ? joinTextParts([committed, para.liveText]) : committed;
  }

  computeParagraphTranslation(para) {
    if (para.polishedTranslation) {
      return {
        text: para.polishedTranslation,
        committedText: para.polishedTranslation,
        liveText: '',
        done: true,
        streaming: false,
        refined: true,
      };
    }

    const committedParts = [];
    const liveParts = [];
    let prefixAllDone = true;
    let allClausesDone = true;

    for (const clause of para.clauses) {
      if (prefixAllDone && clause.done) {
        if (clause.translation) committedParts.push(clause.translation);
      } else {
        prefixAllDone = false;
        if (!clause.done) allClausesDone = false;
        if (clause.translation) liveParts.push(clause.translation);
      }
    }

    if (para.liveText && para.liveTranslation) {
      if (para.liveStablePrefix && para.liveTranslation.startsWith(para.liveStablePrefix)) {
        committedParts.push(para.liveStablePrefix);
        const tail = para.liveTranslation.slice(para.liveStablePrefix.length).trimStart();
        if (tail) liveParts.push(tail);
      } else {
        liveParts.push(para.liveTranslation);
      }
    }

    const committedText = joinTextParts(committedParts);
    const liveText = joinTextParts(liveParts);
    const text = joinTextParts([committedText, liveText]);
    const streaming = !allClausesDone || Boolean(para.liveText);
    const done = !streaming && para.clauses.length > 0 && para.clauses.every(c => c.done);

    return { text, committedText, liveText, done, streaming, refined: false };
  }

  buildParagraphSegment(para, paragraphOpen) {
    const anyUnconfirmed = para.clauses.some(c => c.unconfirmed);
    return {
      id: para.id,
      text: this.paragraphDisplayText(para),
      speaker: para.speaker,
      language: para.language,
      final: true,
      paragraphOpen: Boolean(paragraphOpen),
      ...(anyUnconfirmed ? { unconfirmed: true } : {}),
      target: para.target,
      start: para.start,
      end: para.end,
    };
  }

  buildParagraphTranslationEvent(para, type = 'translation') {
    const computed = this.computeParagraphTranslation(para);
    return {
      type,
      id: para.id,
      text: computed.text,
      committedText: computed.committedText,
      liveText: computed.liveText,
      target: para.target,
      done: computed.done,
      streaming: computed.streaming,
      ...(computed.refined ? { refined: true } : {}),
    };
  }

  maybePolishSealedParagraph(para) {
    if (!para || !para.sealed || para.polishing || para.polished) return;
    if (!para.clauses.length || !para.clauses.every(c => c.done)) return;
    if (this.settings.refineContext === false || !this.keys.gemini || this.closed || this.stopping) return;
    if (Date.now() < this.polishSuppressedUntil) return;
    if (this.queue?.queue?.length >= 2) return;
    const polishModel = this.settings.polishModel || '';
    const liveModel = this.settings.model || DEFAULT_GEMINI_MODEL;
    if (!polishModel || polishModel === liveModel) return;
    if ((this.modelHealth.cooldownUntil.get(polishModel) || 0) > Date.now()) return;

    const fullSource = this.paragraphCommittedText(para);
    const currentTranslation = this.computeParagraphTranslation(para).text;
    if (weightedTextLen(fullSource) < 24 || !currentTranslation) return;

    para.polishing = true;
    const controller = new AbortController();
    this.polishControllers.add(controller);
    const context = this.context.slice(-2);

    polishTranslation({
      text: fullSource,
      currentTranslation,
      target: para.target,
      source: this.settings.source,
      context,
      customVocabulary: this.settings.customVocabulary,
      model: polishModel,
      key: this.keys.gemini,
      signal: controller.signal,
      fetchImpl: this.fetchImpl,
    }).then(polished => {
      this.modelHealth.markSuccess(polishModel);
      para.polished = true;
      para.polishing = false;
      if (this.closed || this.stopping || !polished || polished === currentTranslation) return;
      para.polishedTranslation = polished;
      const lastClause = para.clauses[para.clauses.length - 1];
      if (lastClause) {
        const entry = this.recentWindow.find(w => w.id === lastClause.clauseId);
        if (entry && entry.target === para.target) entry.translation = polished;
      }
      this.emit(this.buildParagraphTranslationEvent(para, 'translation-refine'));
    }).catch(error => {
      para.polishing = false;
      if (error?.name !== 'AbortError') {
        this.modelHealth.markFailure(polishModel, error);
      }
    }).finally(() => {
      this.polishControllers.delete(controller);
    });
  }

  canMergeIntoActiveParagraph(target, speaker) {
    if (!this.paragraphMerge) return false;
    const para = this.activeParagraph;
    if (!para || para.sealed) return false;
    if (this.paused || this.stopping || this.closed) return false;
    if (para.target !== target) return false;
    if (para.speaker !== speaker) return false;
    if (weightedTextLen(this.paragraphCommittedText(para)) >= this.paragraphMaxWeightedChars) return false;
    return true;
  }

  clearPendingOrphan() {
    if (this.pendingOrphanTimer) {
      clearTimeout(this.pendingOrphanTimer);
      this.pendingOrphanTimer = null;
    }
    this.pendingOrphan = null;
  }

  flushPendingOrphan(force = false) {
    const orphan = this.pendingOrphan;
    this.clearPendingOrphan();
    if (!orphan || this.closed) return;
    const norm = normalizeForDedupe(orphan.text);
    const hasPunct = /[.?!。？！…]["'”’)\]]*$/.test(orphan.text);
    if (!hasPunct && weightedTextLen(norm) <= 4) return;
    if (force && !norm) return;
    this.commitClause(orphan.text, orphan.start, orphan.end, { ...orphan.options, bypassOrphan: true });
  }

  pruneOldParagraphs() {
    if (this.paragraphRecords.size <= this.maxRetainedParagraphs) return;
    const keepCount = Math.max(10, this.maxRetainedParagraphs - 50);
    const toRemove = this.paragraphRecords.size - keepCount;
    let removed = 0;
    for (const [id, para] of this.paragraphRecords) {
      if (removed >= toRemove) break;
      if (!para.sealed || para === this.activeParagraph) continue;
      if (para.sealTimer) clearTimeout(para.sealTimer);
      for (const clause of para.clauses) {
        this.clauseToParagraph.delete(clause.clauseId);
        this.records.delete(clause.clauseId);
      }
      if (para.liveClauseId) this.clauseToParagraph.delete(para.liveClauseId);
      this.paragraphRecords.delete(id);
      removed++;
    }
  }

  armParagraphSealTimer(para) {
    if (!para || para.sealed || !this.paragraphMerge) return;
    if (para.sealTimer) {
      clearTimeout(para.sealTimer);
      para.sealTimer = null;
    }
    if (!(this.paragraphGapMs > 0)) return;
    const committed = this.paragraphCommittedText(para);
    const endsWithPunct = /[.?!。？！…]["'”’)\]]*$/.test(committed);
    const delayMs = (endsWithPunct || weightedTextLen(committed) >= 120)
      ? this.paragraphGapMs
      : Math.round(this.paragraphGapMs * 1.7);
    para.sealTimer = setTimeout(() => {
      para.sealTimer = null;
      if (this.activeParagraph === para && !para.sealed) {
        this.sealActiveParagraph(true);
      }
    }, delayMs);
    para.sealTimer.unref?.();
  }

  clearActiveLiveTail(clauseId = null) {
    const para = this.activeParagraph;
    if (!para || !para.liveText) return;
    if (clauseId && para.liveClauseId && para.liveClauseId !== clauseId) return;
    if (para.liveClauseId) {
      this.queue.cancel(para.liveClauseId);
      if (!para.clauses.some(c => c.clauseId === para.liveClauseId)) {
        this.clauseToParagraph.delete(para.liveClauseId);
      }
      para.liveClauseId = null;
    }
    para.liveText = '';
    para.liveTranslation = '';
    if (para.clauses.length > 0) {
      this.emit({ type: 'segment', segment: this.buildParagraphSegment(para, !para.sealed) });
      this.emit(this.buildParagraphTranslationEvent(para));
      this.armParagraphSealTimer(para);
    }
  }

  sealActiveParagraph(emitUpdate = true) {
    const para = this.activeParagraph;
    if (!para) return;
    if (para.sealTimer) {
      clearTimeout(para.sealTimer);
      para.sealTimer = null;
    }
    const hadLiveText = Boolean(para.liveText);
    if (para.liveClauseId) {
      this.queue.cancel(para.liveClauseId);
      if (!para.clauses.some(c => c.clauseId === para.liveClauseId)) {
        this.clauseToParagraph.delete(para.liveClauseId);
      }
      para.liveClauseId = null;
    }
    para.liveText = '';
    para.liveTranslation = '';
    para.sealed = true;
    this.activeParagraph = null;

    if (emitUpdate && para.clauses.length > 0) {
      this.emit({ type: 'segment', segment: this.buildParagraphSegment(para, false) });
      if (hadLiveText) {
        this.emit(this.buildParagraphTranslationEvent(para));
      }
    }
    this.maybePolishSealedParagraph(para);
    this.pruneOldParagraphs();
  }

  commitClause(rawText, start, end, options = {}) {
    let text = filterNonSpeechTranscript(rawText);
    const clauseId = options.clauseId || this.nextId();
    const speaker = options.speaker ?? null;
    const target = options.target || this.settings.target;
    const language = options.language || (this.settings.source === 'auto' ? 'auto' : this.settings.source);
    const unconfirmed = options.unconfirmed === true;
    const initialTranslation = typeof options.initialTranslation === 'string' ? options.initialTranslation : '';
    const initialDone = options.initialDone === true && Boolean(initialTranslation);
    const contextSnapshot = options.contextSnapshot || this.context;

    if (!text) {
      this.queue.cancel(clauseId);
      this.clearActiveLiveTail(clauseId);
      return null;
    }

    let safeStart = start ?? end ?? 0;
    const safeEnd = Math.max(safeStart, end ?? safeStart);

    if (this.paragraphMerge && !options.bypassOrphan) {
      if (this.pendingOrphan) {
        if (this.pendingOrphan.options.target === target && this.pendingOrphan.options.speaker === speaker) {
          const orphan = this.pendingOrphan;
          this.clearPendingOrphan();
          text = joinTextParts([orphan.text, text]);
          safeStart = Math.min(orphan.start, safeStart);
        } else {
          this.flushPendingOrphan(true);
        }
      }
      const endsWithPunct = /[.?!。？！…]["'”’)\]]*$/.test(text);
      if (
        !this.activeParagraph
        && !this.paused
        && !this.stopping
        && !unconfirmed
        && !initialDone
        && !endsWithPunct
        && weightedTextLen(text) < 8
      ) {
        this.queue.cancel(clauseId);
        this.clearActiveLiveTail(clauseId);
        this.pendingOrphan = {
          text,
          start: safeStart,
          end: safeEnd,
          options: { speaker, target, language, unconfirmed, contextSnapshot },
        };
        this.pendingOrphanTimer = setTimeout(() => this.flushPendingOrphan(false), this.orphanFlushMs);
        this.pendingOrphanTimer.unref?.();
        return null;
      }
    }

    this.maxEndTime = Math.max(this.maxEndTime, safeEnd);

    let para = this.activeParagraph;
    const canMerge = this.canMergeIntoActiveParagraph(target, speaker);
    if (!canMerge && para) {
      this.sealActiveParagraph(true);
      para = null;
    }

    if (!para) {
      para = {
        id: clauseId,
        start: safeStart,
        end: safeEnd,
        speaker,
        language,
        target,
        clauses: [],
        liveText: '',
        liveTranslation: '',
        liveClauseId: null,
        sealTimer: null,
        sealed: false,
      };
      this.activeParagraph = para;
      this.paragraphRecords.set(para.id, para);
    }

    const seededTranslation = initialTranslation || (para.liveClauseId === clauseId ? para.liveTranslation : '');
    if (para.sealTimer) {
      clearTimeout(para.sealTimer);
      para.sealTimer = null;
    }
    if (para.liveClauseId && para.liveClauseId !== clauseId && !para.clauses.some(c => c.clauseId === para.liveClauseId)) {
      this.clauseToParagraph.delete(para.liveClauseId);
    }
    para.liveText = '';
    para.liveTranslation = '';
    para.liveClauseId = null;
    para.end = Math.max(para.end, safeEnd);
    if (para.language === 'auto' && language && language !== 'auto') {
      para.language = language;
    }

    const clause = {
      clauseId,
      text,
      translation: seededTranslation,
      done: initialDone,
      refined: false,
      start: safeStart,
      end: safeEnd,
      unconfirmed,
    };
    para.clauses.push(clause);
    this.clauseToParagraph.set(clauseId, para);

    const clauseSegment = {
      id: clauseId,
      paragraphId: para.id,
      text,
      speaker,
      language,
      final: true,
      ...(unconfirmed ? { unconfirmed: true } : {}),
      target,
      start: safeStart,
      end: safeEnd,
    };
    this.records.set(clauseId, clauseSegment);

    const committedText = this.paragraphCommittedText(para);
    const shouldSealNow = !this.paragraphMerge
      || weightedTextLen(committedText) >= this.paragraphMaxWeightedChars
      || this.paused
      || this.stopping;

    const emittedSegment = this.buildParagraphSegment(para, !shouldSealNow);
    this.emit({ type: 'segment', segment: emittedSegment });

    if (initialDone) {
      this.recordFinalTranslation(clauseId, initialTranslation, target);
      this.emit(this.buildParagraphTranslationEvent(para));
    } else {
      this.queue.submit({
        id: clauseId,
        text,
        speaker,
        language,
        final: true,
        ...(unconfirmed ? { unconfirmed: true } : {}),
        target,
        start: safeStart,
        end: safeEnd,
      }, contextSnapshot);
    }

    this.context.push(text);
    this.context = this.context.slice(-5);

    if (shouldSealNow) {
      para.sealed = true;
      this.activeParagraph = null;
      this.maybePolishSealedParagraph(para);
      this.pruneOldParagraphs();
    } else {
      this.armParagraphSealTimer(para);
    }

    return emittedSegment;
  }

  emitInterimTail(clauseId, rawText, start, end, options = {}) {
    const text = filterNonSpeechTranscript(rawText);
    const speaker = options.speaker ?? null;
    const target = options.target || this.settings.target;
    const language = options.language || (this.settings.source === 'auto' ? 'auto' : this.settings.source);
    const submitToQueue = options.submitToQueue !== false;
    const liveTranslation = typeof options.liveTranslation === 'string' ? options.liveTranslation : undefined;

    if (!text) {
      this.clearActiveLiveTail(clauseId);
      return null;
    }

    const safeStart = start ?? end ?? 0;
    const safeEnd = Math.max(safeStart, end ?? safeStart);
    this.maxEndTime = Math.max(this.maxEndTime, safeEnd);

    const clauseSegment = {
      id: clauseId,
      text,
      speaker,
      language,
      final: false,
      target,
      start: safeStart,
      end: safeEnd,
    };

    if (this.canMergeIntoActiveParagraph(target, speaker)) {
      const para = this.activeParagraph;
      if (para.sealTimer) {
        clearTimeout(para.sealTimer);
        para.sealTimer = null;
      }
      if (para.liveClauseId && para.liveClauseId !== clauseId && !para.clauses.some(c => c.clauseId === para.liveClauseId)) {
        this.clauseToParagraph.delete(para.liveClauseId);
      }
      para.liveText = text;
      para.liveClauseId = clauseId;
      para.end = Math.max(para.end, safeEnd);
      if (liveTranslation !== undefined) para.liveTranslation = liveTranslation;
      this.clauseToParagraph.set(clauseId, para);

      const emittedSegment = this.buildParagraphSegment(para, true);
      this.emit({ type: 'segment', segment: emittedSegment });
      if (liveTranslation !== undefined) {
        this.emit(this.buildParagraphTranslationEvent(para));
      } else if (submitToQueue) {
        this.maybeSubmitInterim(clauseSegment);
      }
      return clauseSegment;
    }

    this.emit({ type: 'segment', segment: clauseSegment });
    if (liveTranslation !== undefined) {
      this.emit({ type: 'translation', id: clauseId, text: liveTranslation, target, done: false });
    } else if (submitToQueue) {
      this.maybeSubmitInterim(clauseSegment);
    }
    return clauseSegment;
  }

  handleQueueEvent(event) {
    if (event.type === 'translation-refine') {
      if (!this.applyRefinement(event.id, event.text, event.target)) return;
      const para = this.clauseToParagraph.get(event.id);
      if (para) {
        const clause = para.clauses.find(c => c.clauseId === event.id);
        if (clause) {
          clause.translation = event.text;
          clause.refined = true;
        }
        this.emit(this.buildParagraphTranslationEvent(para, 'translation-refine'));
        return;
      }
      this.emit(event);
      return;
    }

    if (event.type === 'translation-error') {
      this.jobTriedModels.delete(event.id);
      const para = this.clauseToParagraph.get(event.id);
      if (para) {
        this.emit({ ...event, id: para.id });
        return;
      }
      this.emit(event);
      return;
    }

    if (event.type === 'translation') {
      if (event.done) {
        this.recordFinalTranslation(event.id, event.text, event.target);
      }
      const para = this.clauseToParagraph.get(event.id);
      if (para) {
        const clause = para.clauses.find(c => c.clauseId === event.id);
        if (clause) {
          clause.translation = event.text;
          if (event.done) clause.done = true;
          this.emit(this.buildParagraphTranslationEvent(para));
          if (event.done && para.sealed) this.maybePolishSealedParagraph(para);
          return;
        }
        if (para.liveClauseId === event.id) {
          const nextText = String(event.text || '');
          if (para.liveStablePrefix && !nextText.startsWith(para.liveStablePrefix)) {
            para.liveStablePrefix = '';
          }
          if (para.livePrevTranslation) {
            const agreed = computeStablePrefix(para.livePrevTranslation, nextText, 2);
            if (agreed && agreed.length > (para.liveStablePrefix || '').length && nextText.startsWith(agreed)) {
              para.liveStablePrefix = agreed;
            }
          }
          para.livePrevTranslation = nextText;
          para.liveTranslation = nextText;
          this.emit({
            ...this.buildParagraphTranslationEvent(para),
            done: false,
            streaming: true,
          });
          return;
        }
        return;
      }
      this.emit(event);
      return;
    }

    this.emit(event);
  }

  recordFinalTranslation(id, text, target) {
    const record = this.records.get(id);
    if (!record || !record.final || !text) return;
    const existing = this.recentWindow.find(entry => entry.id === id);
    if (existing) {
      existing.original = record.text;
      existing.translation = text;
      existing.target = target;
      return;
    }
    this.recentWindow.push({ id, original: record.text, translation: text, target });
    if (this.recentWindow.length > 4) this.recentWindow = this.recentWindow.slice(-4);
  }

  applyRefinement(id, text, target) {
    const entry = this.recentWindow.find(item => item.id === id);
    if (!entry || entry.target !== target || !text || entry.translation === text) return false;
    if (entry.translation.length >= 20 && text.length > entry.translation.length * 2.2) return false;
    entry.translation = text;
    return true;
  }

  get sttChain() {
    return this.waitForStt();
  }

  nextId() { return `${Date.now()}-${++this.sequence}`; }

  provider() {
    return this.effectiveProvider;
  }

  waitForStt() {
    if (this.activeStt === 0 && this.sttQueue.length === 0) return Promise.resolve();
    return new Promise(resolve => this.sttWaiters.push(resolve));
  }

  resolveSttWaitersIfIdle() {
    const busy = this.activeStt > 0 || this.sttQueue.length > 0;
    if (busy !== this.sttBusy) {
      this.sttBusy = busy;
      if (!this.closed) this.emit({ type: 'activity', busy });
    }
    if (!busy && this.sttWaiters.length > 0) {
      const waiters = this.sttWaiters.splice(0);
      for (const resolve of waiters) resolve();
    }
  }

  async start(sampleRate, offset = 0) {
    this.sampleRate = sampleRate || this.defaultSampleRate || 16000;
    this.offset = Math.max(0, Number(offset) || 0);
    this.maxEndTime = this.offset;
    this.audioSecondsSent = 0;

    if (this.provider() === 'gemini-live-translate') {
      try {
        await this.connectGeminiLive();
        this.emit({ type: 'connected', provider: this.effectiveProvider });
        return;
      } catch (error) {
        if (!error?.fallbackEligible) throw error;
        this.effectiveProvider = 'gemini-live';
        this.liveMinimalSetup = false;
        this.liveReady = false;
        this.socket = null;
        this.emit({
          type: 'notice',
          message: 'Gemini Live Translate unavailable on this key; switched to Gemini Live Streaming.',
        });
      }
    }

    if (this.provider() === 'soniox') {
      await this.connectSoniox();
      this.emit({ type: 'connected', provider: this.effectiveProvider });
      return;
    }

    if (this.provider() === 'gemini-live') {
      try {
        await this.connectGeminiLive();
        this.emit({ type: 'connected', provider: this.effectiveProvider });
        return;
      } catch (error) {
        if (!error?.fallbackEligible) throw error;
        this.effectiveProvider = 'gemini';
        this.emit({
          type: 'notice',
          message: 'Gemini Live WebSocket unavailable on this key; switched to Gemini Audio mode.',
        });
      }
    }

    if (this.provider() === 'deepgram') {
      await this.connectDeepgram();
      this.emit({ type: 'connected', provider: this.effectiveProvider });
      return;
    }

    this.vad = new VadSegmenter({
      sampleRate: this.sampleRate,
      onUtterance: utterance => this.enqueueUtterance(utterance),
    });
    this.vad.reset(this.offset);
    this.emit({ type: 'connected', provider: this.effectiveProvider });
  }

  buildGeminiLiveSetup(tierOrMinimal = false) {
    const tier = typeof tierOrMinimal === 'number'
      ? Math.min(3, Math.max(0, Math.floor(tierOrMinimal)))
      : (tierOrMinimal ? 3 : 0);
    const minimal = tier >= 3;
    this.liveSetupUsedFallback = tier > 0;
    if (this.provider() === 'gemini-live-translate') {
      const sourceCode = this.settings.source || 'auto';
      const sourceName = sourceCode !== 'auto' ? (LANGUAGES[sourceCode] || sourceCode) : '';
      const sourceBcp47 = toBcp47(sourceCode);
      const targetCode = this.settings.target || 'en';
      const targetName = LANGUAGES[targetCode] || targetCode;
      const vocab = parseCustomVocabulary(this.settings.customVocabulary);
      const glossaryLine = vocab.length ? ` Domain glossary / proper nouns (preserve accurately): ${vocab.slice(0, 60).join(', ')}.` : '';

      const inputAudioTranscription = {};
      if (tier <= 1 && sourceBcp47) inputAudioTranscription.languageCodes = [sourceBcp47];
      if (tier === 0 && vocab.length) inputAudioTranscription.customVocabulary = vocab.slice(0, 1000);

      const setup = {
        model: `models/${GEMINI_LIVE_TRANSLATE_MODEL}`,
        generationConfig: {
          responseModalities: ['AUDIO'],
          translationConfig: {
            targetLanguageCode: minimal ? targetCode : (toBcp47(targetCode) || targetCode),
          },
        },
        inputAudioTranscription,
        outputAudioTranscription: {},
      };
      if (tier <= 2) {
        const promptText = sourceName
          ? `The speaker is speaking ${sourceName}. Transcribe spoken audio strictly in ${sourceName} and translate naturally and accurately into ${targetName}.${glossaryLine} Do not switch into or hallucinate unrelated languages on background noise, music, laughter, or unclear audio; if no clear ${sourceName} speech is present, stay silent. Never answer questions; only translate what is spoken.`
          : `Translate spoken dialogue naturally and accurately into ${targetName}.${glossaryLine} Ignore background music, applause, and non-speech noise. Never answer questions; only translate what is spoken.`;
        setup.systemInstruction = {
          parts: [{ text: promptText }],
        };
      }
      if (tier === 0) {
        setup.realtimeInputConfig = {
          activityHandling: 'NO_INTERRUPTION',
          automaticActivityDetection: {
            disabled: false,
            startOfSpeechSensitivity: this.settings.noiseMode === 'voice-focus' ? 'START_SENSITIVITY_LOW' : 'START_SENSITIVITY_HIGH',
            endOfSpeechSensitivity: 'END_SENSITIVITY_HIGH',
            prefixPaddingMs: this.settings.noiseMode === 'far-field' ? 350 : 300,
            silenceDurationMs: this.settings.noiseMode === 'far-field' ? 750 : 650,
          },
        };
      }
      return { setup };
    }

    if (minimal) {
      return {
        setup: {
          model: `models/${GEMINI_LIVE_STT_MODEL}`,
          generationConfig: { responseModalities: ['TEXT'] },
          inputAudioTranscription: {},
        },
      };
    }

    const inputAudioTranscription = { mode: 'VERBATIM' };
    const bcp47 = toBcp47(this.settings.source);
    if (bcp47) inputAudioTranscription.languageCodes = [bcp47];
    const vocab = parseCustomVocabulary(this.settings.customVocabulary);
    if (vocab.length) inputAudioTranscription.customVocabulary = vocab.slice(0, 1000);

    return {
      setup: {
        model: `models/${GEMINI_LIVE_STT_MODEL}`,
        generationConfig: { responseModalities: ['TEXT'] },
        inputAudioTranscription,
        realtimeInputConfig: {
          activityHandling: 'NO_INTERRUPTION',
          automaticActivityDetection: {
            disabled: false,
            startOfSpeechSensitivity: this.settings.noiseMode === 'voice-focus' ? 'START_SENSITIVITY_LOW' : 'START_SENSITIVITY_HIGH',
            endOfSpeechSensitivity: 'END_SENSITIVITY_HIGH',
            prefixPaddingMs: this.settings.noiseMode === 'far-field' ? 350 : 300,
            silenceDurationMs: this.settings.noiseMode === 'far-field' ? 750 : 650,
          },
        },
      },
    };
  }

  cancelPendingConnect(socket, reason = 'Connection aborted.') {
    if (!socket) return;
    const abortFn = this._pendingConnects.get(socket);
    if (abortFn) {
      const err = new Error(reason);
      err.superseded = true;
      abortFn(err);
    }
  }

  async connectGeminiLive() {
    if (this.provider() === 'gemini-live-translate') {
      let lastError;
      for (let tier = this.liveSetupTier; tier <= 3; tier++) {
        try {
          await this.connectGeminiLiveOnce(tier);
          this.liveSetupTier = tier;
          this.liveMinimalSetup = tier >= 3;
          return;
        } catch (error) {
          lastError = error;
          if (!error?.setupRejected || this.closed || this.stopping || tier === 3) {
            throw error;
          }
        }
      }
      throw lastError;
    }

    if (this.liveMinimalSetup) {
      return this.connectGeminiLiveOnce(true);
    }
    try {
      return await this.connectGeminiLiveOnce(false);
    } catch (error) {
      if (error?.setupRejected && !this.closed && !this.stopping) {
        this.liveMinimalSetup = true;
        return this.connectGeminiLiveOnce(true);
      }
      throw error;
    }
  }

  async connectGeminiLiveOnce(minimal = false) {
    const url = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';
    const socket = new this.WebSocketImpl(url, {
      headers: { 'x-goog-api-key': this.keys.gemini },
      handshakeTimeout: 15000,
      maxPayload: 2 * 1024 * 1024,
    });
    this.socket = socket;
    this.liveReady = false;

    await new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      const cleanup = () => {
        this._pendingConnects.delete(socket);
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        socket.removeListener('message', onSetupMessage);
        socket.removeListener('error', onSetupError);
        socket.removeListener('close', onSetupClose);
        socket.removeListener('unexpected-response', onUnexpectedResponse);
        socket.removeListener('open', onSetupOpen);
      };

      const fail = (err, fallbackEligible = false, setupRejected = false) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (fallbackEligible) err.fallbackEligible = true;
        if (setupRejected) err.setupRejected = true;
        reject(err);
      };

      this._pendingConnects.set(socket, err => fail(err, false, false));

      const onSetupMessage = data => {
        let msg;
        try {
          msg = JSON.parse(decodeWsMessage(data));
        } catch {
          return;
        }
        if (msg.error) {
          socket.terminate();
          fail(new Error(msg.error.message || 'Gemini Live setup failed.'), true, true);
          return;
        }
        if (msg.setupComplete !== undefined) {
          settled = true;
          cleanup();
          if (this.closed || this.stopping || this.socket !== socket) {
            socket.terminate();
            const err = new Error('Gemini Live closed during setup.');
            err.superseded = true;
            reject(err);
            return;
          }
          this.liveReady = true;
          this.liveNeedsReconnect = false;
          clearTimeout(this.liveHealthyTimer);
          this.liveHealthyTimer = setTimeout(() => { this.liveReconnectAttempts = 0; }, 15000);
          this.liveHealthyTimer.unref?.();
          this.flushPendingLiveAudio();
          resolve();
          if (msg.serverContent) this.consumeGeminiLive(msg);
        }
      };

      const onSetupError = () => {
        fail(new Error('Could not connect to Gemini Live. Check your Gemini API key and network.'), false, false);
      };

      const onSetupClose = code => {
        const err = new Error(`Gemini Live closed during setup (code ${code || 1006}).`);
        fail(err, true, true);
      };

      const onUnexpectedResponse = (_request, response) => {
        response?.resume?.();
        socket.terminate();
        const authFailure = response?.statusCode === 401 || response?.statusCode === 403;
        const msg = authFailure
          ? 'Gemini rejected the API key.'
          : `Gemini Live rejected the connection (HTTP ${response?.statusCode}).`;
        fail(new Error(msg), !authFailure, response?.statusCode === 400);
      };

      const onSetupOpen = () => {
        if (this.closed || this.stopping || this.socket !== socket) {
          socket.terminate();
          const err = new Error('Gemini Live closed during setup.');
          err.superseded = true;
          fail(err, false, false);
          return;
        }
        socket.send(JSON.stringify(this.buildGeminiLiveSetup(minimal)));
      };

      timer = setTimeout(() => {
        if (settled) return;
        socket.terminate();
        fail(new Error('Gemini Live connection timed out.'), true, false);
      }, 15000);
      timer.unref?.();

      socket.on('message', onSetupMessage);
      socket.once('error', onSetupError);
      socket.once('close', onSetupClose);
      socket.once('unexpected-response', onUnexpectedResponse);
      socket.once('open', onSetupOpen);
    });

    if (this.closed || this.stopping || this.socket !== socket) {
      socket.terminate();
      return;
    }

    socket.on('message', data => {
      if (this.closed || this.socket !== socket) return;
      try {
        this.consumeGeminiLive(JSON.parse(decodeWsMessage(data)));
      } catch {
        this.emit({ type: 'notice', message: 'A live speech response could not be read.' });
      }
    });

    socket.on('error', () => {
      if (!this.stopping && !this.closed && !this.reconnecting && this.socket === socket) {
        this.emit({ type: 'notice', message: 'Gemini Live connection failed. Check your internet connection.' });
      }
    });

    socket.on('close', () => {
      if (this.socket !== socket) return;
      clearTimeout(this.closeTimer);
      clearTimeout(this.pauseFlushTimer);
      clearTimeout(this.liveIdleTimer);
      this.liveReady = false;
      if (this.paused && !this.stopping && !this.closed) {
        this.finalizeLiveTurn(false);
        this.socket = null;
        return;
      }
      if (!this.closed && !this.reconnecting) {
        if (!this.stopping && this.liveReconnectAttempts < this.liveAutoReconnectMax) {
          this.liveReconnectAttempts++;
          this.socket = null;
          void this.reconnectGeminiLive();
          return;
        }
        this.finalizeLiveTurn(!this.stopping);
        this.closed = true;
        this.emit({
          type: 'stopped',
          unexpected: !this.stopping,
          message: this.stopping ? '' : 'Gemini Live connection ended. Start listening again to reconnect.',
        });
      }
    });
  }

  reconnectGeminiLive() {
    if (this.stopping || this.closed || this.paused || (this.provider() !== 'gemini-live' && this.provider() !== 'gemini-live-translate')) {
      return Promise.resolve();
    }
    if (this.reconnecting) {
      this.liveReconnectQueued = true;
      return this.liveReconnectPromise || Promise.resolve();
    }
    this.reconnecting = true;
    const run = (async () => {
      try {
        do {
          this.liveReconnectQueued = false;
          const oldSocket = this.socket;
          this.socket = null;
          this.liveReady = false;
          this.finalizeLiveTurn(false);
          this.offset = Math.max(this.offset, this.maxEndTime, this.offset + this.audioSecondsSent);
          this.audioSecondsSent = 0;

          if (oldSocket) {
            this.cancelPendingConnect(oldSocket, 'Gemini Live connection superseded.');
            oldSocket.removeAllListeners();
            try {
              if (oldSocket.readyState === WS_OPEN) {
                oldSocket.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }));
                oldSocket.close();
              } else {
                oldSocket.terminate();
              }
            } catch {
              oldSocket.terminate?.();
            }
          }

          if (this.closed || this.stopping || this.paused) break;

          await this.connectGeminiLive();
          if (!this.closed && !this.stopping && !this.paused && !this.liveReconnectQueued) {
            this.flushPendingLiveAudio();
          }
        } while (this.liveReconnectQueued && !this.closed && !this.stopping && !this.paused);
      } catch (error) {
        if (this.closed || this.stopping) {
          if (!this.closed) {
            this.closed = true;
            this.emit({ type: 'stopped', unexpected: false, message: '' });
          }
          return;
        }
        if (!this.closed) {
          this.closed = true;
          this.emit({ type: 'stopped', unexpected: true, message: error.message });
        }
      } finally {
        this.reconnecting = false;
        this.liveReconnectQueued = false;
        this.liveReconnectPromise = null;
      }
    })();
    this.liveReconnectPromise = run;
    return run;
  }

  consumeGeminiLive(message) {
    if (message.goAway && !this.stopping && !this.closed && !this.paused) {
      void this.reconnectGeminiLive();
    }
    if (message.error) {
      this.emit({ type: 'notice', message: message.error.message || 'Gemini Live reported an error.' });
      return;
    }
    const sc = message.serverContent;
    if (!sc) return;

    const nowTime = this.offset + this.audioSecondsSent;
    let updated = false;

    if (typeof sc.inputTranscription?.text === 'string') {
      const incomingText = sc.inputTranscription.text;
      if (this.liveIdleInterimPrefix && !this.liveRawTurnBuffer) {
        const prefixLen = this.liveIdleInterimPrefix.length;
        if (incomingText.toLowerCase().startsWith(this.liveIdleInterimPrefix.toLowerCase())) {
          this.liveCommittedOffset = prefixLen;
        }
        this.liveIdleInterimPrefix = '';
      }
      this.liveRawTurnBuffer = mergeTranscript(this.liveRawTurnBuffer, incomingText);
      this.liveInterimText = '';
      updated = true;
    }

    if (typeof sc.outputTranscription?.text === 'string' && this.provider() === 'gemini-live-translate') {
      const incoming = sc.outputTranscription.text;
      if (
        this.liveOutputTransBuffer
        && incoming.length >= 20
        && incoming.slice(0, 20).toLowerCase() === this.liveOutputTransBuffer.slice(0, 20).toLowerCase()
      ) {
        this.liveOutputTransBuffer = incoming;
      } else {
        const tail = this.liveOutputTransBuffer;
        let overlap = 0;
        if (tail && incoming) {
          const maxOv = Math.min(tail.length, incoming.length, 80);
          for (let k = maxOv; k >= 10; k--) {
            if (tail.slice(-k).toLowerCase() === incoming.slice(0, k).toLowerCase()) {
              overlap = k;
              break;
            }
          }
        }
        this.liveOutputTransBuffer = overlap > 0
          ? tail + incoming.slice(overlap)
          : mergeTranscript(tail, incoming);
      }
      updated = true;
    }

    if (Array.isArray(sc.modelTurn?.parts)) {
      let delta = '';
      for (const part of sc.modelTurn.parts) {
        if (typeof part?.text === 'string' && !part.thought) delta += part.text;
      }
      if (delta) {
        if (this.provider() === 'gemini-live-translate') {
          if (!this.liveOutputTransBuffer) this.liveModelTurnBuffer = mergeTranscript(this.liveModelTurnBuffer, delta);
          updated = true;
        } else {
          this.liveModelTurnBuffer = mergeTranscript(this.liveModelTurnBuffer, delta);
          if (!this.liveRawTurnBuffer) updated = true;
        }
      }
    }

    if (typeof sc.interimInputTranscription?.text === 'string') {
      this.liveInterimText = sc.interimInputTranscription.text;
      updated = true;
    }

    if (updated) {
      if (this.provider() === 'gemini-live-translate') {
        this.emitLiveInterim(nowTime);
      } else {
        this.commitCompletedLiveSentences(nowTime);
        if (this.combinedLiveText()) this.emitLiveInterim(nowTime);
        else this.clearActiveLiveTail(this.pendingId);
      }
    }

    const turnEnded = sc.inputTranscription?.finished === true
      || sc.turnComplete === true
      || sc.generationComplete === true;

    if (turnEnded) {
      this.finalizeLiveTurn(false, nowTime);
      if (this.stopping && this.socket?.readyState === WS_OPEN) {
        clearTimeout(this.closeTimer);
        this.socket.close();
      }
    } else if (this.paused && updated) {
      clearTimeout(this.pauseFlushTimer);
      this.pauseFlushTimer = setTimeout(() => this.finalizeLiveTurn(false), Math.min(400, this.livePauseFallbackMs));
      this.pauseFlushTimer.unref?.();
    }
  }

  inspectLiveText(text) {
    let cleaned = filterNonSpeechTranscript(text);
    if (this.records.size > 0) cleaned = cleaned.replace(/^[.,;:!?]+\s*/, '');
    return filterTranscriptForSource(cleaned, this.settings.source);
  }

  cleanLiveText(text) {
    return this.inspectLiveText(text).text;
  }

  rawCombinedLiveText() {
    const base = this.uncommittedLiveConfirmed();
    if (!this.liveInterimText) return base;
    const needsSpace = base && !/\s$/.test(base) && !/^\s/.test(this.liveInterimText);
    return base + (needsSpace ? ' ' : '') + this.liveInterimText;
  }

  uncommittedLiveConfirmed() {
    if (this.provider() === 'gemini-live-translate') return this.liveRawTurnBuffer.slice(this.liveCommittedOffset);
    if (this.liveRawTurnBuffer) return this.liveRawTurnBuffer.slice(this.liveCommittedOffset);
    return this.liveModelTurnBuffer.slice(this.liveModelCommittedOffset);
  }

  currentLiveDirectTranslation() {
    if (this.liveOutputTransBuffer) return this.liveOutputTransBuffer.slice(this.liveOutputCommittedOffset).trim();
    return this.liveModelTurnBuffer.slice(this.liveModelOutputCommittedOffset).trim();
  }

  combinedLiveText() {
    return this.inspectLiveText(this.rawCombinedLiveText()).text;
  }

  commitLiveSegment(rawText, start, end, unconfirmed = false, forceContaminated = false) {
    const inspected = this.inspectLiveText(rawText);
    const text = inspected.text;
    const contaminated = forceContaminated || inspected.contaminated;
    const clauseId = this.pendingId;
    if (!text) {
      this.queue.cancel(clauseId);
      this.clearActiveLiveTail(clauseId);
      this.pending = null;
      this.pendingStart = null;
      this.lastInterimAt = 0;
      this.lastInterimTranslatedText = '';
      return;
    }

    const norm = normalizeForDedupe(text);
    const now = Date.now();
    this.recentLiveCommitted = this.recentLiveCommitted.filter(entry => now - entry.ts <= this.liveDedupeWindowMs);
    if (weightedTextLen(norm) >= 10 && this.recentLiveCommitted.some(entry => entry.norm === norm || entry.norm.includes(norm))) {
      this.queue.cancel(clauseId);
      this.clearActiveLiveTail(clauseId);
      this.pending = null;
      this.pendingStart = null;
      this.lastInterimAt = 0;
      this.lastInterimTranslatedText = '';
      return;
    }
    this.recentLiveCommitted.push({ norm, ts: now });
    if (this.recentLiveCommitted.length > 6) this.recentLiveCommitted = this.recentLiveCommitted.slice(-6);

    this.queue.cancel(clauseId);
    const directTrans = (this.provider() === 'gemini-live-translate' && !contaminated) ? this.currentLiveDirectTranslation() : '';
    const committedSeg = this.commitClause(text, start, end, {
      clauseId,
      speaker: null,
      language: this.settings.source === 'auto' ? 'auto' : this.settings.source,
      target: this.settings.target,
      unconfirmed,
      ...(directTrans ? { initialTranslation: directTrans, initialDone: true } : {}),
    });
    if (committedSeg?.id) this.lastCommittedParagraphId = committedSeg.id;
    this.pendingId = this.nextId();
    this.pending = null;
    this.pendingStart = null;
    this.lastInterimAt = 0;
    this.lastInterimTranslatedText = '';
  }

  commitCompletedLiveSentences(nowTime) {
    const usingRaw = Boolean(this.liveRawTurnBuffer);
    while (true) {
      const buffer = usingRaw ? this.liveRawTurnBuffer : this.liveModelTurnBuffer;
      const offset = usingRaw ? this.liveCommittedOffset : this.liveModelCommittedOffset;
      const uncommitted = buffer.slice(offset);
      const split = findLiveSentenceSplit(uncommitted);
      if (!split) break;

      const start = this.pendingStart ?? this.pending?.start ?? nowTime;
      if (usingRaw) this.liveCommittedOffset += split.nextStart;
      else this.liveModelCommittedOffset += split.nextStart;
      this.commitLiveSegment(uncommitted.slice(0, split.endIndex), start, nowTime, false);
    }
  }

  scheduleLiveIdleFinalize() {
    clearTimeout(this.liveIdleTimer);
    this.liveIdleTimer = null;
    if (this.paused || this.stopping || this.closed) return;
    const text = this.combinedLiveText();
    if (!text) return;

    const endsWithPunct = /[.?!。？！…]["'”’)\]]*$/.test(text);
    const delayMs = endsWithPunct ? this.liveIdlePunctMs : this.liveIdleNoPunctMs;
    this.liveIdleTimer = setTimeout(() => {
      this.liveIdleTimer = null;
      if (this.paused || this.stopping || this.closed) return;
      const rawCommitText = this.rawCombinedLiveText();
      const { text: commitText, contaminated } = this.inspectLiveText(rawCommitText);
      if (!commitText) {
        this.clearActiveLiveTail(this.pendingId);
        return;
      }

      const nowTime = this.offset + this.audioSecondsSent;
      const start = this.pendingStart ?? this.pending?.start ?? nowTime;
      const end = Math.max(start, nowTime, this.pending?.end ?? 0);
      if (!this.liveRawTurnBuffer && !this.liveModelTurnBuffer) {
        this.liveIdleInterimPrefix = commitText;
      }
      this.liveCommittedOffset = this.liveRawTurnBuffer.length;
      this.liveModelCommittedOffset = this.liveModelTurnBuffer.length;
      this.liveOutputCommittedOffset = this.liveOutputTransBuffer.length;
      this.liveModelOutputCommittedOffset = this.liveModelTurnBuffer.length;
      this.liveInterimText = '';
      this.commitLiveSegment(rawCommitText, start, end, false, contaminated);
    }, delayMs);
    this.liveIdleTimer.unref?.();
  }

  maybeSubmitInterim(segment) {
    const interval = Number(this.settings.liveInterval);
    if (!Number.isFinite(interval) || interval <= 0) return;
    if (Date.now() < this.interimSuppressedUntil) return;
    if (weightedTextLen(segment.text) < 8) return;
    if (segment.text === this.lastInterimTranslatedText) return;
    if (
      this.lastInterimTranslatedText
      && segment.text.startsWith(this.lastInterimTranslatedText)
      && weightedTextLen(segment.text.slice(this.lastInterimTranslatedText.length)) < 8
    ) {
      return;
    }
    if (Date.now() - this.lastInterimAt < interval) return;
    this.lastInterimAt = Date.now();
    this.lastInterimTranslatedText = segment.text;
    this.queue.submit(segment, this.context);
  }

  emitLiveInterim(nowTime) {
    const isDirect = this.provider() === 'gemini-live-translate';
    const rawCombined = this.rawCombinedLiveText();
    const { text, contaminated } = this.inspectLiveText(rawCombined);
    const directTrans = isDirect ? this.currentLiveDirectTranslation() : undefined;
    if (!text) {
      if (isDirect && directTrans && !rawCombined.trim()) {
        this.appendTrailingDirectTranslation(directTrans);
        return;
      }
      this.clearActiveLiveTail(this.pendingId);
      return;
    }
    if (this.pendingStart === null) this.pendingStart = nowTime;
    const end = Math.max(this.pendingStart, nowTime);
    const segment = this.emitInterimTail(this.pendingId, text, this.pendingStart, end, {
      speaker: null,
      language: this.settings.source === 'auto' ? 'auto' : this.settings.source,
      target: this.settings.target,
      submitToQueue: !isDirect,
      ...(isDirect ? { liveTranslation: contaminated ? '' : (directTrans || '') } : {}),
    });
    if (!segment) return;
    this.pending = segment;
    this.scheduleLiveIdleFinalize();
  }

  appendTrailingDirectTranslation(directTrans) {
    const trimmed = String(directTrans || '').trim();
    if (!trimmed || !this.lastCommittedParagraphId) return;
    const para = this.paragraphRecords.get(this.lastCommittedParagraphId);
    if (!para || !para.clauses.length) return;
    const lastClause = para.clauses[para.clauses.length - 1];
    if (!lastClause) return;
    const prev = lastClause.translation || '';
    if (prev && prev.endsWith(trimmed)) return;
    lastClause.translation = joinTextParts([prev, trimmed]);
    lastClause.done = true;
    this.emit(this.buildParagraphTranslationEvent(para));
  }

  finalizeLiveTurn(unconfirmed = false, endTime = this.offset + this.audioSecondsSent) {
    clearTimeout(this.pauseFlushTimer);
    clearTimeout(this.liveIdleTimer);
    this.pauseFlushTimer = null;
    this.liveIdleTimer = null;
    const isDirect = this.provider() === 'gemini-live-translate';
    const rawCombined = this.rawCombinedLiveText();
    const { text, contaminated } = this.inspectLiveText(rawCombined);
    const directTrans = isDirect ? this.currentLiveDirectTranslation() : '';
    const start = this.pendingStart ?? this.pending?.start ?? endTime;
    const end = Math.max(start, endTime, this.pending?.end ?? 0);

    if (text) {
      this.commitLiveSegment(rawCombined, start, end, unconfirmed, contaminated);
    } else if (isDirect && directTrans && !rawCombined.trim()) {
      this.appendTrailingDirectTranslation(directTrans);
    } else {
      this.clearActiveLiveTail(this.pendingId);
    }

    this.liveRawTurnBuffer = '';
    this.liveCommittedOffset = 0;
    this.liveModelTurnBuffer = '';
    this.liveModelCommittedOffset = 0;
    this.liveOutputTransBuffer = '';
    this.liveOutputCommittedOffset = 0;
    this.liveModelOutputCommittedOffset = 0;
    this.liveInterimText = '';
    this.liveIdleInterimPrefix = '';
    this.pending = null;
    this.pendingStart = null;
    this.lastInterimTranslatedText = '';
  }

  async connectSoniox() {
    const socket = new this.WebSocketImpl('wss://stt-rt.soniox.com/transcribe-websocket', {
      handshakeTimeout: 15000,
      maxPayload: 2 * 1024 * 1024,
    });
    this.socket = socket;

    const terms = parseCustomVocabulary(this.settings.customVocabulary).slice(0, 100);
    const sourceIso = toIso6391(this.settings.source);
    const targetIso = toIso6391(this.settings.target) || 'en';
    const config = {
      api_key: this.keys.soniox,
      model: 'stt-rt-v6',
      audio_format: 'pcm_s16le',
      sample_rate: this.sampleRate,
      num_channels: 1,
      enable_language_identification: true,
      enable_speaker_diarization: true,
      enable_endpoint_detection: true,
      translation: { type: 'one_way', target_language: targetIso },
      ...(sourceIso ? { language_hints: [sourceIso] } : {}),
      ...(terms.length ? { context: { terms } } : {}),
    };

    await new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        socket.terminate();
        reject(new Error('Soniox connection timed out.'));
      }, 15000);
      timer.unref?.();
      socket.once('error', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error('Could not connect to Soniox. Check your API key and network.'));
      });
      socket.once('open', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.send(JSON.stringify(config));
        resolve();
      });
    });

    if (this.closed || this.socket !== socket) {
      socket.terminate();
      return;
    }

    socket.on('message', data => {
      if (this.closed || this.socket !== socket) return;
      try {
        this.consumeSoniox(JSON.parse(decodeWsMessage(data)));
      } catch {
        this.emit({ type: 'notice', message: 'A Soniox speech response could not be read.' });
      }
    });
    socket.on('error', () => {
      if (!this.stopping && !this.closed && !this.reconnecting && this.socket === socket) {
        this.emit({ type: 'notice', message: 'Soniox connection failed. Check your API key and internet connection.' });
      }
    });
    socket.on('close', () => {
      if (this.socket !== socket) return;
      clearTimeout(this.closeTimer);
      clearTimeout(this.pauseFlushTimer);
      if (this.paused && !this.stopping && !this.closed) {
        this.flushSonioxTurn(false);
        this.socket = null;
        return;
      }
      if (!this.closed && !this.reconnecting) {
        this.flushSonioxTurn(!this.stopping);
        this.closed = true;
        this.emit({
          type: 'stopped',
          unexpected: !this.stopping,
          message: this.stopping ? '' : 'Soniox connection ended. Start listening again to reconnect.',
        });
      }
    });
  }

  reconnectSoniox() {
    if (this.stopping || this.closed || this.paused || this.provider() !== 'soniox') {
      return Promise.resolve();
    }
    if (this.reconnecting) {
      this.sonioxReconnectQueued = true;
      return this.sonioxReconnectPromise || Promise.resolve();
    }
    this.reconnecting = true;
    const run = (async () => {
      try {
        do {
          this.sonioxReconnectQueued = false;
          const oldSocket = this.socket;
          this.socket = null;
          this.flushSonioxTurn(false);
          this.offset = Math.max(this.offset, this.maxEndTime, this.offset + this.audioSecondsSent);
          this.audioSecondsSent = 0;

          if (oldSocket) {
            oldSocket.removeAllListeners();
            try {
              if (oldSocket.readyState === WS_OPEN) {
                oldSocket.send('');
                oldSocket.close();
              } else {
                oldSocket.terminate();
              }
            } catch {
              oldSocket.terminate?.();
            }
          }

          if (this.closed || this.stopping || this.paused) break;

          await this.connectSoniox();
        } while (this.sonioxReconnectQueued && !this.closed && !this.stopping && !this.paused);
      } catch (error) {
        if (!this.closed) {
          this.closed = true;
          this.emit({ type: 'stopped', unexpected: true, message: error.message });
        }
      } finally {
        this.reconnecting = false;
        this.sonioxReconnectQueued = false;
        this.sonioxReconnectPromise = null;
      }
    })();
    this.sonioxReconnectPromise = run;
    return run;
  }

  consumeSoniox(message) {
    if (message.error_code) {
      this.emit({ type: 'notice', message: message.error_message || `Soniox error (${message.error_code}).` });
      if (message.error_code === 401 || message.error_code === 403) this.stop();
      return;
    }
    const tokens = Array.isArray(message.tokens) ? message.tokens : [];
    let interimOrig = '';
    let interimTrans = '';
    let sawEnd = false;
    let sawAny = false;

    for (const tok of tokens) {
      const txt = typeof tok?.text === 'string' ? tok.text : '';
      if (!txt) continue;
      if (txt === '<end>' || txt === '<fin>') {
        sawEnd = true;
        continue;
      }
      sawAny = true;
      const isTrans = tok.translation_status === 'translation';
      if (isTrans) {
        if (tok.is_final) this.sonioxFinalTrans += txt;
        else interimTrans += txt;
      } else {
        if (tok.speaker !== undefined && tok.speaker !== null) {
          const parsedSpk = Number.parseInt(String(tok.speaker), 10);
          if (Number.isInteger(parsedSpk)) this.sonioxSpeaker = parsedSpk >= 1 ? parsedSpk - 1 : parsedSpk;
        }
        if (tok.language) this.sonioxLanguage = String(tok.language);
        if (Number.isFinite(tok.start_ms) && this.sonioxStartMs === null) this.sonioxStartMs = tok.start_ms;
        if (Number.isFinite(tok.end_ms)) this.sonioxEndMs = tok.end_ms;
        if (tok.is_final) this.sonioxFinalOrig += txt;
        else interimOrig += txt;
      }
    }

    this.sonioxInterimOrig = interimOrig;
    this.sonioxInterimTrans = interimTrans;

    const nowTime = this.offset + this.audioSecondsSent;
    const displayOrig = (this.sonioxFinalOrig + this.sonioxInterimOrig).trim();
    const displayTrans = (this.sonioxFinalTrans + this.sonioxInterimTrans).trim();

    if (sawAny && displayOrig) {
      const start = this.sonioxStartMs !== null ? this.offset + this.sonioxStartMs / 1000 : nowTime;
      const end = this.sonioxEndMs !== null ? Math.max(start, this.offset + this.sonioxEndMs / 1000) : Math.max(start, nowTime);
      this.emitInterimTail(this.pendingId, displayOrig, start, end, {
        speaker: this.sonioxSpeaker,
        language: this.sonioxLanguage || (this.settings.source === 'auto' ? 'auto' : this.settings.source),
        target: this.settings.target,
        submitToQueue: false,
        liveTranslation: displayTrans,
      });
    }

    if (sawEnd || message.finished === true) {
      this.flushSonioxTurn(false);
      if (this.stopping && this.socket?.readyState === WS_OPEN) {
        clearTimeout(this.closeTimer);
        this.socket.close();
      }
    }
  }

  flushSonioxTurn(unconfirmed = false) {
    const orig = (this.sonioxFinalOrig + this.sonioxInterimOrig).trim();
    const trans = (this.sonioxFinalTrans + this.sonioxInterimTrans).trim();
    const speaker = this.sonioxSpeaker;
    const language = this.sonioxLanguage || (this.settings.source === 'auto' ? 'auto' : this.settings.source);
    const nowTime = this.offset + this.audioSecondsSent;
    const start = this.sonioxStartMs !== null ? this.offset + this.sonioxStartMs / 1000 : nowTime;
    const end = this.sonioxEndMs !== null ? Math.max(start, this.offset + this.sonioxEndMs / 1000) : Math.max(start, nowTime);

    this.sonioxFinalOrig = '';
    this.sonioxFinalTrans = '';
    this.sonioxInterimOrig = '';
    this.sonioxInterimTrans = '';
    this.sonioxSpeaker = null;
    this.sonioxLanguage = '';
    this.sonioxStartMs = null;
    this.sonioxEndMs = null;

    if (!orig) return;
    const filteredOrig = filterTranscriptForSource(orig, this.settings.source);
    if (!filteredOrig.text) return;
    const clauseId = this.pendingId;
    this.pendingId = this.nextId();
    this.commitClause(filteredOrig.text, start, end, {
      clauseId,
      speaker,
      language,
      target: this.settings.target,
      unconfirmed,
      ...(trans && !filteredOrig.contaminated ? { initialTranslation: trans, initialDone: true } : {}),
    });
  }

  async connectDeepgram() {
    const language = this.settings.source && this.settings.source !== 'auto' ? this.settings.source : 'multi';
    const query = new URLSearchParams({
      model: 'nova-3',
      language,
      encoding: 'linear16',
      sample_rate: String(this.sampleRate),
      channels: '1',
      interim_results: 'true',
      punctuate: 'true',
      smart_format: 'true',
      diarize_model: 'v1',
      endpointing: '300',
      utterance_end_ms: '1000',
      vad_events: 'true',
    });
    for (const term of parseCustomVocabulary(this.settings.customVocabulary).slice(0, 50)) {
      query.append('keyterm', term);
    }

    const socket = new this.WebSocketImpl(`wss://api.deepgram.com/v1/listen?${query}`, {
      headers: { Authorization: `Token ${this.keys.deepgram}` },
      handshakeTimeout: 15000,
      maxPayload: 2 * 1024 * 1024,
    });
    this.socket = socket;

    await new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      const cleanup = () => {
        this._pendingConnects.delete(socket);
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        socket.removeListener('error', onConnectError);
        socket.removeListener('close', onConnectClose);
        socket.removeListener('unexpected-response', onUnexpectedResponse);
        socket.removeListener('open', onOpen);
      };
      const settleError = err => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      this._pendingConnects.set(socket, settleError);

      const onConnectError = () => {
        socket.terminate?.();
        settleError(new Error('Could not connect to Deepgram. Check your API key, credits, and internet connection.'));
      };
      const onConnectClose = () => {
        settleError(new Error('Deepgram connection closed before opening.'));
      };
      const onUnexpectedResponse = (_request, response) => {
        response?.resume?.();
        socket.terminate();
        settleError(new Error(`Deepgram rejected the connection (HTTP ${response?.statusCode}). Check your key and available credits.`));
      };
      const onOpen = () => {
        if (settled) return;
        settled = true;
        cleanup();
        if (this.closed || this.stopping || this.socket !== socket) {
          socket.terminate();
          const err = new Error('Deepgram connection closed before opening.');
          err.superseded = true;
          reject(err);
          return;
        }
        resolve();
      };

      timer = setTimeout(() => {
        socket.terminate();
        settleError(new Error('Deepgram connection timed out.'));
      }, 15000);
      timer.unref?.();

      socket.once('error', onConnectError);
      socket.once('close', onConnectClose);
      socket.once('unexpected-response', onUnexpectedResponse);
      socket.once('open', onOpen);
    });

    if (this.closed || this.stopping || this.socket !== socket) {
      socket.terminate();
      return;
    }

    socket.on('message', data => {
      if (this.closed || this.socket !== socket) return;
      try {
        this.consume(JSON.parse(decodeWsMessage(data)));
      } catch {
        this.emit({ type: 'notice', message: 'An audio response could not be read.' });
      }
    });
    socket.on('error', () => {
      if (!this.stopping && !this.closed && !this.reconnecting && this.socket === socket) {
        this.emit({ type: 'notice', message: 'Speech connection failed. Check your Deepgram key and internet connection.' });
      }
    });
    socket.on('close', () => {
      if (this.socket !== socket) return;
      clearInterval(this.keepAlive);
      clearTimeout(this.closeTimer);
      clearTimeout(this.pauseFlushTimer);
      if (this.paused && !this.stopping && !this.closed) {
        this.finishInterim(false);
        this.socket = null;
        return;
      }
      if (!this.closed && !this.reconnecting) {
        this.closed = true;
        this.finishInterim(true);
        this.emit({
          type: 'stopped',
          unexpected: !this.stopping,
          message: this.stopping ? '' : 'Speech connection ended. Start listening again to reconnect.',
        });
      }
    });

    clearInterval(this.keepAlive);
    this.keepAlive = setInterval(() => {
      if (socket.readyState === WS_OPEN) {
        socket.send(JSON.stringify({ type: 'KeepAlive' }));
      }
    }, 3000);
    this.keepAlive.unref?.();
  }

  sendLiveAudioBuffer(chunk) {
    if (!this.liveReady || this.socket?.readyState !== WS_OPEN) return false;
    if (this.socket.bufferedAmount > 1024 * 1024) {
      this.emit({ type: 'notice', message: 'Network is too slow to keep up with live audio. Listening has stopped; reconnect to continue.' });
      this.stop();
      return false;
    }
    this.audioSecondsSent += (chunk.byteLength / 2) / this.sampleRate;
    this.socket.send(JSON.stringify({
      realtimeInput: {
        audio: {
          mimeType: `audio/pcm;rate=${this.sampleRate}`,
          data: bytesToBase64(chunk),
        },
      },
    }));
    return true;
  }

  flushPendingLiveAudio() {
    while (
      this.livePendingAudio.length > 0
      && this.liveReady
      && !this.paused
      && !this.closed
      && !this.stopping
      && this.socket?.readyState === WS_OPEN
    ) {
      const chunk = this.livePendingAudio.shift();
      this.livePendingAudioBytes -= chunk.byteLength;
      if (!this.sendLiveAudioBuffer(chunk)) break;
    }
  }

  audio(data) {
    if (this.stopping || this.closed || this.paused) return;
    if (!(data instanceof ArrayBuffer) && !ArrayBuffer.isView(data)) return;
    if (data.byteLength > 65536 || data.byteLength === 0 || data.byteLength % 2) return;
    const src = data instanceof ArrayBuffer
      ? new Uint8Array(data)
      : new Uint8Array(data.buffer, data.byteOffset || 0, data.byteLength);
    const chunk = new Uint8Array(src);

    if (this.provider() === 'gemini-live' || this.provider() === 'gemini-live-translate') {
      if (this.reconnecting || (!this.liveReady && !this.stopping && !this.closed)) {
        this.livePendingAudio.push(chunk);
        this.livePendingAudioBytes += chunk.byteLength;
        while (this.livePendingAudioBytes > this.maxPendingLiveAudioBytes && this.livePendingAudio.length > 0) {
          const dropped = this.livePendingAudio.shift();
          this.livePendingAudioBytes -= dropped.byteLength;
        }
        return;
      }
      this.sendLiveAudioBuffer(chunk);
      return;
    }

    if (this.provider() === 'soniox') {
      if (this.reconnecting || this.socket?.readyState !== WS_OPEN) return;
      if (this.socket.bufferedAmount > 1024 * 1024) {
        this.emit({ type: 'notice', message: 'Network is too slow to keep up with live audio. Listening has stopped; reconnect to continue.' });
        this.stop();
        return;
      }
      this.audioSecondsSent += (chunk.byteLength / 2) / this.sampleRate;
      this.socket.send(chunk);
      return;
    }

    if (this.provider() === 'deepgram') {
      if (this.reconnecting || this.socket?.readyState !== WS_OPEN) return;
      if (this.socket.bufferedAmount > 1024 * 1024) {
        this.emit({ type: 'notice', message: 'Network is too slow to keep up with live audio. Listening has stopped; reconnect to continue.' });
        this.stop();
        return;
      }
      this.socket.send(chunk);
      return;
    }

    this.vad?.push(chunk);
  }

  enqueueUtterance(utterance) {
    if (this.closed) return;
    this.maxEndTime = Math.max(this.maxEndTime, utterance.end || 0);
    this.sttQueue.push({
      id: this.nextId(),
      utterance,
      source: this.settings.source || 'auto',
      target: this.settings.target,
      provider: this.provider(),
    });
    this.pumpStt();
  }

  pumpStt() {
    while (!this.closed && this.activeStt < this.sttConcurrency && this.sttQueue.length > 0) {
      const job = this.sttQueue.shift();
      this.activeStt++;
      this.resolveSttWaitersIfIdle();
      this.runUtterance(job).finally(() => {
        this.activeStt--;
        this.pumpStt();
        this.resolveSttWaitersIfIdle();
      });
    }
    this.resolveSttWaitersIfIdle();
  }

  async runUtterance(job) {
    if (this.closed) return;
    const controller = new AbortController();
    this.sttControllers.add(controller);
    const { id, utterance, source, target, provider } = job;
    const fallbackLanguage = source === 'auto' ? 'auto' : source;
    const contextSnapshot = [...this.context];
    let emittedSource = false;

    try {
      if (provider === 'groq') {
        let result;
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            result = await this.transcribeGroqFn({
              wav: utterance.wav,
              source,
              key: this.keys.groq,
              signal: controller.signal,
              fetchImpl: this.fetchImpl,
            });
            break;
          } catch (error) {
            if (attempt === 0 && (error?.retryable || error?.rateLimited) && !this.closed && !controller.signal.aborted) {
              await sleep(this.sttRetryDelayMs, controller.signal);
              continue;
            }
            throw error;
          }
        }
        if (this.closed || !result?.text) return;
        const filtered = filterTranscriptForSource(result.text, source).text;
        if (!filtered) return;
        this.commitClause(filtered, utterance.start, utterance.end, {
          clauseId: id,
          speaker: null,
          language: result.language || fallbackLanguage,
          target,
          contextSnapshot,
        });
        return;
      }

      let lastText = '';
      let lastTrans = '';
      let lastLang = fallbackLanguage;

      const primaryModel = this.settings.model || DEFAULT_GEMINI_MODEL;
      let finalResult;
      for (let attempt = 0; attempt < 2; attempt++) {
        const attemptModel = attempt === 0
          ? primaryModel
          : (primaryModel === 'gemini-3.5-flash-lite' ? 'gemini-3.6-flash' : 'gemini-3.5-flash-lite');
        try {
          finalResult = await this.transcribeAndTranslateFn({
            wav: utterance.wav,
            source,
            target,
            context: contextSnapshot,
            model: attemptModel,
            key: this.keys.gemini,
            signal: controller.signal,
            fetchImpl: this.fetchImpl,
            onUpdate: state => {
              if (this.closed || state.empty) return;
              if (state.text && (state.text !== lastText || state.language !== lastLang)) {
                const filteredText = filterTranscriptForSource(state.text, source).text;
                if (filteredText) {
                  emittedSource = true;
                  lastText = state.text;
                  lastLang = state.language || lastLang;
                  this.emitInterimTail(id, filteredText, utterance.start, utterance.end, {
                    speaker: null,
                    language: lastLang,
                    target,
                    submitToQueue: false,
                  });
                }
              }
              if (state.translation && state.translation !== lastTrans && emittedSource) {
                lastTrans = state.translation;
                const para = this.clauseToParagraph.get(id);
                if (para && para.liveClauseId === id) {
                  para.liveTranslation = lastTrans;
                  this.emit({
                    ...this.buildParagraphTranslationEvent(para),
                    done: false,
                    streaming: true,
                  });
                } else {
                  this.emit({ type: 'translation', id, text: lastTrans, target, done: false });
                }
              }
            },
          });
          break;
        } catch (error) {
          if (attempt === 0 && (error?.retryable || error?.rateLimited) && !emittedSource && !this.closed && !controller.signal.aborted) {
            await sleep(this.sttRetryDelayMs, controller.signal);
            continue;
          }
          throw error;
        }
      }

      if (this.closed || finalResult.empty || !finalResult.text) {
        this.clearActiveLiveTail(id);
        return;
      }

      const filteredFinal = filterTranscriptForSource(finalResult.text, source);
      if (!filteredFinal.text) {
        this.clearActiveLiveTail(id);
        return;
      }

      this.commitClause(filteredFinal.text, utterance.start, utterance.end, {
        clauseId: id,
        speaker: null,
        language: finalResult.language || lastLang,
        target,
        ...(!filteredFinal.contaminated && finalResult.translation
          ? { initialTranslation: finalResult.translation, initialDone: true }
          : {}),
        contextSnapshot,
      });
    } catch (error) {
      if (!this.closed && error?.name !== 'AbortError') {
        if (emittedSource) {
          this.emit({ type: 'translation-error', id, message: error.message });
        } else {
          this.emit({ type: 'notice', message: error.message });
        }
      }
    } finally {
      this.sttControllers.delete(controller);
    }
  }

  consume(message) {
    if (message.type === 'Error') {
      this.emit({ type: 'notice', message: 'The speech service reported an error. Check the connection and restart listening.' });
      this.stop();
      return;
    }
    if (message.type !== 'Results') return;
    const alt = message.channel?.alternatives?.[0];
    if (!alt?.transcript?.trim()) return;
    const groups = splitBySpeaker(alt);
    if (!groups.length) return;
    if (message.is_final) {
      clearTimeout(this.pauseFlushTimer);
      this.queue.cancel(this.pendingId);
      for (let index = 0; index < groups.length; index++) {
        const group = groups[index];
        const start = this.offset + (group.start || message.start || 0);
        const end = this.offset + (group.end || ((message.start || 0) + (message.duration || 0)) || 0);
        this.commitClause(group.text, start, end, {
          clauseId: index === 0 ? this.pendingId : this.nextId(),
          speaker: group.speaker,
          language: group.language,
          target: this.settings.target,
        });
      }
      this.pendingId = this.nextId();
      this.lastInterimAt = 0;
      this.lastInterimTranslatedText = '';
      this.pending = null;
    } else {
      const group = groups[0];
      const start = this.offset + (message.start || 0);
      const end = this.offset + ((message.start || 0) + (message.duration || 0));
      const segment = this.emitInterimTail(this.pendingId, alt.transcript.trim(), start, end, {
        speaker: group.speaker,
        language: group.language,
        target: this.settings.target,
        submitToQueue: true,
      });
      if (!segment) return;
      this.pending = segment;
    }
  }

  finishInterim(unconfirmed = true) {
    if (!this.pending) return;
    const pending = this.pending;
    this.pending = null;
    const clauseId = pending.id || this.pendingId;
    this.pendingId = this.nextId();
    this.lastInterimAt = 0;
    this.lastInterimTranslatedText = '';
    this.commitClause(pending.text, pending.start, pending.end, {
      clauseId,
      speaker: pending.speaker ?? null,
      language: pending.language,
      target: pending.target || this.settings.target,
      unconfirmed,
    });
  }

  flush() {
    if (this.stopping || this.closed) return;
    this.sealActiveParagraph(true);
    if (this.provider() === 'gemini-live') {
      if (this.socket?.readyState === WS_OPEN) {
        this.socket.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }));
      }
      this.finalizeLiveTurn(false);
    } else if (this.provider() === 'deepgram') {
      if (this.socket?.readyState === WS_OPEN) {
        this.socket.send(JSON.stringify({ type: 'Finalize' }));
      }
      this.finishInterim(false);
    } else {
      this.vad?.flush();
    }
  }

  pause() {
    if (this.paused || this.stopping || this.closed) return;
    this.paused = true;
    clearTimeout(this.pauseFlushTimer);
    clearTimeout(this.liveIdleTimer);
    this.liveIdleTimer = null;
    this.flushPendingOrphan(true);
    this.sealActiveParagraph(true);

    if (this.provider() === 'gemini-live' || this.provider() === 'gemini-live-translate') {
      if (this.socket?.readyState === WS_OPEN) {
        this.socket.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }));
      }
      this.pauseFlushTimer = setTimeout(() => this.finalizeLiveTurn(false), this.livePauseFallbackMs);
      this.pauseFlushTimer.unref?.();
    } else if (this.provider() === 'soniox') {
      if (this.socket?.readyState === WS_OPEN) {
        this.socket.send(JSON.stringify({ type: 'finalize' }));
      }
      this.pauseFlushTimer = setTimeout(() => this.flushSonioxTurn(false), this.livePauseFallbackMs);
      this.pauseFlushTimer.unref?.();
    } else if (this.provider() === 'deepgram') {
      if (this.socket?.readyState === WS_OPEN) {
        this.socket.send(JSON.stringify({ type: 'Finalize' }));
      }
      this.pauseFlushTimer = setTimeout(() => this.finishInterim(false), this.livePauseFallbackMs);
      this.pauseFlushTimer.unref?.();
    } else {
      this.vad?.flush();
    }

    this.emit({ type: 'paused' });
  }

  async resume() {
    if (!this.paused || this.stopping || this.closed) return;
    clearTimeout(this.pauseFlushTimer);
    this.pauseFlushTimer = null;

    try {
      if (this.provider() === 'gemini-live' || this.provider() === 'gemini-live-translate') {
        if (this.liveNeedsReconnect && this.socket) {
          const stale = this.socket;
          this.socket = null;
          this.liveReady = false;
          this.cancelPendingConnect(stale, 'Gemini Live connection superseded.');
          stale.removeAllListeners();
          try {
            if (stale.readyState === WS_OPEN) stale.close();
            else stale.terminate();
          } catch {
            stale.terminate?.();
          }
        }
        if (this.closed || this.stopping) return;
        if (!this.socket || this.socket.readyState !== WS_OPEN || this.liveNeedsReconnect) {
          this.liveNeedsReconnect = false;
          this.offset = Math.max(this.offset, this.maxEndTime, this.offset + this.audioSecondsSent);
          this.audioSecondsSent = 0;
          await this.connectGeminiLive();
        }
      } else if (this.provider() === 'soniox' && (!this.socket || this.socket.readyState !== WS_OPEN || this.liveNeedsReconnect)) {
        this.liveNeedsReconnect = false;
        this.offset = Math.max(this.offset, this.maxEndTime, this.offset + this.audioSecondsSent);
        this.audioSecondsSent = 0;
        await this.connectSoniox();
      } else if (this.provider() === 'deepgram' && (!this.socket || this.socket.readyState !== WS_OPEN)) {
        this.offset = Math.max(this.offset, this.maxEndTime);
        await this.connectDeepgram();
      }
    } catch (error) {
      if (this.closed || this.stopping) return;
      if (error?.superseded) {
        this.paused = false;
        this.emit({ type: 'resumed' });
        return;
      }
      throw error;
    }

    if (this.closed || this.stopping) return;
    this.paused = false;
    this.emit({ type: 'resumed' });
  }

  async setTarget(target) {
    if (this.settings.target === target) return;
    this.flushPendingOrphan(true);
    this.sealActiveParagraph(true);
    this.settings.target = target;
    if (this.provider() === 'gemini-live-translate' && !this.stopping && !this.closed) {
      if (this.paused) this.liveNeedsReconnect = true;
      else if (this.socket || this.reconnecting) await this.reconnectGeminiLive();
    } else if (this.provider() === 'soniox' && !this.stopping && !this.closed) {
      if (this.paused) this.liveNeedsReconnect = true;
      else if (this.socket || this.reconnecting) await this.reconnectSoniox();
    }
  }

  async setSource(source) {
    if (this.settings.source === source) return;
    this.flushPendingOrphan(true);
    this.sealActiveParagraph(true);
    this.recentLiveCommitted = [];
    if (this.provider() === 'gemini-live' || this.provider() === 'gemini-live-translate') {
      this.settings.source = source;
      if (!this.liveMinimalSetup && !this.stopping && !this.closed) {
        if (this.paused) {
          this.liveNeedsReconnect = true;
        } else if (this.socket || this.reconnecting) {
          await this.reconnectGeminiLive();
        }
      }
      return;
    }
    if (this.provider() === 'soniox') {
      this.settings.source = source;
      if (!this.stopping && !this.closed && (this.socket || this.reconnecting)) {
        if (this.paused) this.liveNeedsReconnect = true;
        else await this.reconnectSoniox();
      }
      return;
    }
    if (this.provider() !== 'deepgram') {
      this.vad?.flush();
      this.settings.source = source;
      return;
    }

    this.settings.source = source;
    if (!this.socket || this.stopping || this.closed) return;

    this.reconnecting = true;
    const oldSocket = this.socket;
    this.socket = null;
    clearInterval(this.keepAlive);
    clearTimeout(this.closeTimer);
    this.finishInterim(false);
    this.offset = Math.max(this.offset, this.maxEndTime);

    this.cancelPendingConnect(oldSocket, 'Deepgram connection superseded.');
    oldSocket.removeAllListeners();
    try {
      if (oldSocket.readyState === WS_OPEN) {
        oldSocket.send(JSON.stringify({ type: 'CloseStream' }));
        oldSocket.close();
      } else {
        oldSocket.terminate();
      }
    } catch {
      oldSocket.terminate?.();
    }

    if (this.closed || this.stopping) {
      this.reconnecting = false;
      return;
    }

    try {
      await this.connectDeepgram();
      this.reconnecting = false;
    } catch (error) {
      this.reconnecting = false;
      if (this.closed || this.stopping) {
        if (!this.closed) {
          this.closed = true;
          this.emit({ type: 'stopped', unexpected: false, message: '' });
        }
        return;
      }
      if (!this.closed) {
        this.closed = true;
        this.emit({ type: 'stopped', unexpected: true, message: error.message });
      }
      throw error;
    }
  }

  async setLanguages(source, target) {
    const nextSource = source || this.settings.source;
    const nextTarget = target || this.settings.target;
    const sourceChanged = this.settings.source !== nextSource;
    const targetChanged = this.settings.target !== nextTarget;
    if (!sourceChanged && !targetChanged) return;
    this.flushPendingOrphan(true);
    this.sealActiveParagraph(true);
    if (sourceChanged) this.recentLiveCommitted = [];
    this.settings.source = nextSource;
    this.settings.target = nextTarget;
    if (this.provider() === 'gemini-live-translate' || this.provider() === 'gemini-live') {
      if (!this.stopping && !this.closed && (this.socket || this.reconnecting)) {
        const needReconnect = this.provider() === 'gemini-live-translate'
          ? (sourceChanged || targetChanged)
          : (sourceChanged && !this.liveMinimalSetup);
        if (needReconnect) {
          if (this.paused) this.liveNeedsReconnect = true;
          else await this.reconnectGeminiLive();
        }
      }
      return;
    }
    if (this.provider() === 'soniox') {
      if (!this.stopping && !this.closed && (this.socket || this.reconnecting)) {
        if (this.paused) this.liveNeedsReconnect = true;
        else await this.reconnectSoniox();
      }
      return;
    }
    if (this.provider() === 'deepgram') {
      if (sourceChanged && this.socket && !this.stopping && !this.closed) {
        this.settings.source = '';
        await this.setSource(nextSource);
      }
      return;
    }
    if (sourceChanged) this.vad?.flush();
  }

  retry(id) {
    const para = this.paragraphRecords.get(id);
    if (para && para.clauses.length > 0) {
      const fullText = this.paragraphCommittedText(para);
      for (const clause of para.clauses) {
        this.queue.cancel(clause.clauseId);
        if (clause.clauseId !== para.id) this.clauseToParagraph.delete(clause.clauseId);
      }
      if (para.liveClauseId) {
        this.queue.cancel(para.liveClauseId);
        para.liveClauseId = null;
      }
      para.liveText = '';
      para.liveTranslation = '';
      para.target = this.settings.target;
      para.clauses = [{
        clauseId: para.id,
        text: fullText,
        translation: '',
        done: false,
        refined: false,
        start: para.start,
        end: para.end,
        unconfirmed: false,
      }];
      this.clauseToParagraph.set(para.id, para);
      const segment = this.buildParagraphSegment(para, false);
      this.emit({ type: 'segment', segment });
      this.queue.submit(segment, []);
      return;
    }
    const segment = this.records.get(id);
    if (segment) {
      segment.target = this.settings.target;
      this.emit({ type: 'segment', segment });
      this.queue.submit(segment, []);
    }
  }

  stop() {
    if (this.stopping || this.closed) return;
    this.stopping = true;
    clearInterval(this.keepAlive);
    clearTimeout(this.pauseFlushTimer);
    clearTimeout(this.liveIdleTimer);
    this.liveIdleTimer = null;
    clearTimeout(this.liveHealthyTimer);
    this.liveHealthyTimer = null;
    this.flushPendingOrphan(true);
    this.sealActiveParagraph(true);

    if (this.provider() === 'gemini-live' || this.provider() === 'gemini-live-translate') {
      if (this.socket?.readyState === WS_OPEN) {
        this.socket.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }));
        this.closeTimer = setTimeout(() => {
          this.finalizeLiveTurn(false);
          if (this.socket?.readyState === WS_OPEN) this.socket.close();
          else this.socket?.terminate();
        }, this.liveStopFlushMs);
        this.closeTimer.unref?.();
      } else {
        this.finalizeLiveTurn(false);
        this.cancelPendingConnect(this.socket, 'Speech session stopped.');
        this.socket?.terminate();
        if (!this.closed) {
          this.closed = true;
          this.emit({ type: 'stopped', unexpected: false, message: '' });
        }
      }
      return;
    }

    if (this.provider() === 'soniox') {
      if (this.socket?.readyState === WS_OPEN) {
        this.socket.send('');
        this.closeTimer = setTimeout(() => {
          this.flushSonioxTurn(false);
          this.socket?.terminate();
        }, 3000);
        this.closeTimer.unref?.();
      } else {
        this.flushSonioxTurn(false);
        this.cancelPendingConnect(this.socket, 'Speech session stopped.');
        this.socket?.terminate();
        if (!this.closed) {
          this.closed = true;
          this.emit({ type: 'stopped', unexpected: false, message: '' });
        }
      }
      return;
    }

    if (this.provider() === 'deepgram') {
      if (this.socket?.readyState === WS_OPEN) {
        // CloseStream flushes all pending audio before the server closes the socket.
        this.socket.send(JSON.stringify({ type: 'CloseStream' }));
        this.closeTimer = setTimeout(() => this.socket?.terminate(), 5000);
      } else {
        this.cancelPendingConnect(this.socket, 'Speech session stopped.');
        this.socket?.terminate();
        if (!this.closed) {
          this.closed = true;
          this.emit({ type: 'stopped', unexpected: false, message: '' });
        }
      }
      return;
    }

    this.vad?.flush();
    let stopTimer;
    Promise.race([
      this.waitForStt(),
      new Promise(resolve => { stopTimer = setTimeout(resolve, 15000); }),
    ]).finally(() => {
      clearTimeout(stopTimer);
      if (!this.closed) {
        this.closed = true;
        this.emit({ type: 'stopped', unexpected: false, message: '' });
      }
    });
  }

  dispose() {
    this.closed = true;
    this.liveReconnectQueued = false;
    this.sonioxReconnectQueued = false;
    clearInterval(this.keepAlive);
    clearTimeout(this.closeTimer);
    clearTimeout(this.pauseFlushTimer);
    clearTimeout(this.liveIdleTimer);
    this.liveIdleTimer = null;
    clearTimeout(this.liveHealthyTimer);
    this.liveHealthyTimer = null;
    this.clearPendingOrphan();
    if (this.activeParagraph?.sealTimer) {
      clearTimeout(this.activeParagraph.sealTimer);
      this.activeParagraph.sealTimer = null;
    }
    for (const para of this.paragraphRecords.values()) {
      if (para.sealTimer) {
        clearTimeout(para.sealTimer);
        para.sealTimer = null;
      }
    }
    this.activeParagraph = null;
    this.clauseToParagraph.clear();
    this.paragraphRecords.clear();
    this.jobTriedModels.clear();
    this.livePendingAudio = [];
    this.livePendingAudioBytes = 0;
    this.sttQueue = [];
    this.recentLiveCommitted = [];
    for (const controller of this.polishControllers) controller.abort();
    this.polishControllers.clear();
    for (const controller of this.sttControllers) controller.abort();
    this.sttControllers.clear();
    const waiters = this.sttWaiters.splice(0);
    for (const resolve of waiters) resolve();
    this.queue.dispose();
    for (const [sock, abortFn] of [...this._pendingConnects.entries()]) {
      const err = new Error('Speech session disposed.');
      err.superseded = true;
      abortFn(err);
      try { sock.terminate?.(); } catch {}
    }
    this._pendingConnects.clear();
    this.socket?.terminate();
    this.keys = {};
  }
}

export { SpeechSession };
