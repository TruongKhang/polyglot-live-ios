import { bridgeReady, initBridge } from './native-bridge.js';
import { AudioCapture } from './audio-capture.js';

const api = window.polyglot || initBridge();
const $ = id => document.getElementById(id);

let config;
let recording = false;
let paused = false;
let starting = false;
let stopping = false;
let demoTimers = [];
let demoActive = false;
let follow = true;
let focusMode = false;
let pinned = false;
let toastTimer;
let startedAt = 0;
let elapsed = 0;
let sessionOffset = 0;
let sessionStartedAt = '';
let stopResolve = null;
let resumeAfterSettings = false;
let currentView = 'live';
let activeSummary = null;
let activeSummaryLevel = 'standard';
let summaryRequestSeq = 0;
let refiningAudio = false;
let importingAudio = false;
let downloadingAudio = false;
let driveStatus = { connected: false, email: '', displayName: '', syncing: false, lastSyncAt: '', needsReconnect: false, error: '', folderName: 'Polyglot Live' };
let currentAudioObjectUrl = '';
let activeProvider = null;
let scriptVisible = false;
let historyItems = [];
const SUMMARY_LEVEL_META = {
  brief: { label: 'Brief', hint: 'Quick highlights & key takeaways' },
  standard: { label: 'Standard', hint: 'Balanced overview & topic breakdown' },
  detailed: { label: 'Detailed', hint: 'Comprehensive topic-by-topic deep dive' },
};
let translationRafId = 0;
let translationTimerId = 0;
let scrollTimer = 0;
let lastScrollAt = 0;
let programmaticScrollUntil = 0;
let touchStartY = null;

const pendingTranslationIds = new Set();
const rows = new Map();
const languageNames = new Intl.DisplayNames(['en'], { type: 'language' });

const NOISE_MODE_LABELS = {
  'voice-focus': 'Voice focus active',
  'far-field': 'Far-field boost active',
  'raw-dialogue': 'Raw studio mode',
};

const STT_META = {
  'gemini-live': {
    title: 'Gemini Live Streaming',
    detail: 'Source-locked · real-time captions',
    short: 'Gemini Live',
    footer: 'Powered by Gemini Live + Gemini',
    hint: 'Source-locked Verbatim ASR (gemini-transcribe-live-1) paired with Gemini translation. Best accuracy and prevents foreign-language drift in locked-language meetings.',
  },
  'gemini-live-translate': {
    title: 'Gemini Live Translate',
    detail: 'Experimental · single-hop auto-detect',
    short: 'Gemini Live Translate',
    footer: 'Powered by Gemini Live Translate',
    hint: 'Experimental single-hop WebSocket audio-to-translation (gemini-4-live-translate). Auto-detects languages and may drift into unrelated languages on quiet or noisy room audio.',
  },
  gemini: {
    title: 'Gemini Audio STT',
    detail: 'Free tier · pause-based single call',
    short: 'Gemini',
    footer: 'Powered by Gemini (Audio STT + Translation)',
    hint: 'Uses your single Gemini API key on the free tier. Speaks in natural pauses (VAD) with high Korean/English accuracy.',
  },
  groq: {
    title: 'Groq Whisper STT',
    detail: 'Free daily tier · VAD utterances',
    short: 'Gemini + Groq',
    footer: 'Powered by Gemini + Groq Whisper',
    hint: 'Uses Whisper Large v3 Turbo on Groq’s recurring free daily tier (separate Groq API key required).',
  },
  deepgram: {
    title: 'Deepgram Nova-3 STT',
    detail: '$200 free credit · live streaming',
    short: 'Gemini + Deepgram',
    footer: 'Powered by Gemini + Deepgram',
    hint: 'Sub-second WebSocket streaming with speaker labels. Note: select Korean explicitly instead of Auto-detect for Korean speech.',
  },
  soniox: {
    title: 'Soniox Real-Time',
    detail: 'Unified STT + translation · paid API',
    short: 'Soniox',
    footer: 'Powered by Soniox Real-Time (stt-rt-v6)',
    hint: 'Unified streaming STT + translation over one WebSocket with native mid-sentence code-switching and diarization.',
  },
};

const capture = new AudioCapture({
  onAudio: buffer => api.audio(buffer),
  onLevel: rawLevel => {
    if ((!recording && !stopping) || paused) return;
    const level = Math.min(1, rawLevel * 7);
    const meter = $('level-meter');
    if (!meter) return;
    [...meter.children].forEach((bar, i) => {
      bar.style.height = `${4 + level * (10 + (i % 4) * 5)}px`;
      bar.style.backgroundColor = level > 0.05 ? '#91b06d' : '';
    });
  },
  onInterrupt: () => {
    if (recording && !paused && !stopping && !starting) {
      void pauseListening();
    }
  },
  onEnded: () => {
    if (recording) {
      void stopListening();
    }
  },
});

const displayLanguage = code => {
  if (code === 'multi') return 'Mixed languages';
  if (!code || code === 'auto') return 'Auto-detected';
  if (config?.languages && Object.hasOwn(config.languages, code)) return config.languages[code];
  try {
    return languageNames.of(code);
  } catch {
    return code.charAt(0).toUpperCase() + code.slice(1);
  }
};

function isConfigured() {
  if (config?.sttProvider === 'soniox') return Boolean(config.hasSoniox);
  if (!config?.hasGemini) return false;
  if (config.sttProvider === 'groq') return config.hasGroq;
  if (config.sttProvider === 'deepgram') return config.hasDeepgram;
  return true;
}

function setSidebarOpen(open) {
  const isOpen = Boolean(open);
  document.body.classList.toggle('sidebar-open', isOpen);
  const backdrop = $('sidebar-backdrop');
  if (backdrop) backdrop.hidden = !isOpen;
  const toggle = $('sidebar-toggle');
  if (toggle) toggle.setAttribute('aria-expanded', String(isOpen));
}

function toast(message, error = false) {
  clearTimeout(toastTimer);
  $('toast').textContent = message;
  $('toast').classList.toggle('error', error);
  $('toast').hidden = false;
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, error ? 9000 : 4500);
}

function formatTime(seconds) {
  const total = Math.floor(seconds);
  return total >= 3600
    ? `${Math.floor(total / 3600)}:${String(Math.floor(total / 60) % 60).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`
    : `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

function formatShortDate(iso) {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function nowElapsed() {
  return elapsed + (recording && !paused ? (Date.now() - startedAt) / 1000 : 0);
}

function resetLevelMeter() {
  const meter = $('level-meter');
  if (!meter) return;
  for (const bar of meter.children) {
    bar.style.height = '';
    bar.style.backgroundColor = '';
  }
}

function setFollow(next, { manual = false } = {}) {
  follow = Boolean(next);
  if (!follow && scrollTimer) {
    clearTimeout(scrollTimer);
    scrollTimer = 0;
  }
  const btn = $('follow-button');
  if (!btn) return;
  btn.setAttribute('aria-pressed', String(follow));
  btn.textContent = follow ? 'Auto-scroll on ↓' : (manual ? 'Auto-scroll off' : 'Jump to latest ↓');
  btn.classList.toggle('jump-latest', !follow && !manual);
}

function scrollToEnd(immediate = false, smooth = false) {
  if (!follow) return;
  const scroller = $('transcript-scroll');
  if (!scroller) return;
  const runScroll = useSmooth => {
    scrollTimer = 0;
    if (!follow) return;
    lastScrollAt = Date.now();
    programmaticScrollUntil = Date.now() + (useSmooth ? 450 : 80);
    const targetTop = scroller.scrollHeight;
    if (useSmooth && typeof scroller.scrollTo === 'function') {
      scroller.scrollTo({ top: targetTop, behavior: 'smooth' });
    } else {
      scroller.scrollTop = targetTop;
    }
  };
  if (immediate) {
    if (scrollTimer) { clearTimeout(scrollTimer); scrollTimer = 0; }
    runScroll(smooth);
    return;
  }
  const now = Date.now();
  const wait = 140 - (now - lastScrollAt);
  if (wait <= 0) {
    if (scrollTimer) { clearTimeout(scrollTimer); scrollTimer = 0; }
    runScroll(false);
  } else if (!scrollTimer) {
    scrollTimer = setTimeout(() => runScroll(false), wait);
  }
}

function updateStats() {
  const finals = [...rows.values()].filter(row => row.segment.final);
  $('caption-count').textContent = String(finals.length);
  const speakers = new Set(finals.map(row => row.segment.speaker).filter(s => s !== null));
  $('speaker-count').textContent = speakers.size ? String(speakers.size) : '—';
  $('export-button').disabled = rows.size === 0;
}

function setStatus(text) {
  $('feed-status').replaceChildren();
  const dot = document.createElement('span');
  dot.className = 'status-dot';
  $('feed-status').append(dot, document.createTextNode(text));
}

function updateSwapState() {
  const canSwap = Boolean(config && config.source !== 'auto' && config.source !== config.target && !starting && !stopping);
  $('swap-languages').disabled = !canSwap;
}

function showView(view) {
  if (currentView === 'summary' && view !== 'summary') {
    pauseSummaryAudio();
  }
  currentView = view;
  $('live-view').hidden = view !== 'live';
  $('summary-view').hidden = view !== 'summary';
  $('history-view').hidden = view !== 'history';
  $('nav-live').classList.toggle('nav-current', view === 'live');
  $('nav-history').classList.toggle('nav-current', view === 'history' || view === 'summary');
  $('breadcrumb-current').textContent = view === 'live' ? 'Live conversation'
    : view === 'summary' ? 'Conversation summary'
    : 'History';
  setSidebarOpen(false);
  if (view === 'live') scrollToEnd(true);
}

function pauseSummaryAudio() {
  const player = $('summary-audio-player');
  if (!player) return;
  try { player.pause(); } catch {}
}

function syncRestoreOriginalButton(record) {
  const btn = $('restore-original-button');
  if (!btn) return;
  const canRestore = Boolean(
    record?.audioRefined
    && Array.isArray(record?.originalSegments)
    && record.originalSegments.length > 0,
  );
  btn.hidden = !canRestore;
  btn.disabled = refiningAudio || downloadingAudio;
}

function clearSummaryAudio() {
  const player = $('summary-audio-player');
  if (player) {
    try { player.pause(); } catch {}
    player.removeAttribute('src');
    try { player.load(); } catch {}
  }
  if (currentAudioObjectUrl) {
    api.revokeAudioUrl?.(currentAudioObjectUrl);
    currentAudioObjectUrl = '';
  }
  if ($('summary-audio-bar')) $('summary-audio-bar').hidden = true;
  if ($('summary-audio-meta')) $('summary-audio-meta').textContent = '';
  if ($('summary-refined-badge')) $('summary-refined-badge').hidden = true;
  if ($('summary-audio-progress')) $('summary-audio-progress').hidden = true;
  if ($('download-audio-button')) $('download-audio-button').hidden = true;
  if ($('restore-original-button')) $('restore-original-button').hidden = true;
  if (player) player.hidden = false;
}

function updateDriveUI() {
  const connected = Boolean(driveStatus?.connected);
  const needsReconnect = Boolean(driveStatus?.needsReconnect);
  const syncing = Boolean(driveStatus?.syncing);
  if ($('history-sync-button')) {
    $('history-sync-button').hidden = !connected;
    $('history-sync-button').disabled = syncing;
    $('history-sync-button').querySelector('span').textContent = syncing ? 'Syncing…' : 'Sync';
  }
  if ($('drive-signin-button')) {
    $('drive-signin-button').hidden = connected && !needsReconnect;
    $('drive-signin-button').querySelector('span').textContent = needsReconnect ? 'Reconnect Google' : 'Sign in with Google';
  }
  if ($('drive-sync-button')) {
    $('drive-sync-button').hidden = !connected || needsReconnect;
    $('drive-sync-button').disabled = syncing;
    $('drive-sync-button').querySelector('span').textContent = syncing ? 'Syncing…' : 'Sync now';
  }
  if ($('drive-signout-button')) {
    $('drive-signout-button').hidden = !connected;
  }
  const statusEl = $('drive-auth-status');
  if (statusEl) {
    statusEl.classList.toggle('connected', connected && !needsReconnect && !driveStatus?.error);
    statusEl.classList.toggle('error', Boolean(needsReconnect || driveStatus?.error));
    if (syncing) {
      statusEl.textContent = 'Syncing with Google Drive…';
    } else if (needsReconnect) {
      statusEl.textContent = driveStatus.error || 'Google Drive sign-in expired. Please reconnect.';
    } else if (driveStatus?.error) {
      statusEl.textContent = driveStatus.error;
    } else if (connected) {
      const who = driveStatus.email || driveStatus.displayName || 'Google account';
      const when = driveStatus.lastSyncAt ? ` · Last synced ${formatShortDate(driveStatus.lastSyncAt)}` : '';
      statusEl.textContent = `Connected as ${who}${when}`;
    } else {
      statusEl.textContent = 'Not connected · recordings stay on this device only';
    }
  }
}

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} B`;
}

function encodePcm16WavBuffer(samples, sampleRate = 16000) {
  const dataBytes = samples.length * 2;
  const out = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(out);
  const writeStr = (off, s) => { for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i)); };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, dataBytes, true);
  let off = 44;
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(off, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    off += 2;
  }
  return new Uint8Array(out);
}

async function decodeAudioForOffline(rawBytes, mimeType = 'audio/wav') {
  const cleanMime = String(mimeType || '').split(';')[0].trim().toLowerCase();
  const isWav = cleanMime === 'audio/wav' || cleanMime === 'audio/x-wav'
    || (rawBytes.byteLength >= 12 && rawBytes[0] === 0x52 && rawBytes[1] === 0x49 && rawBytes[2] === 0x46 && rawBytes[3] === 0x46);
  if (isWav) {
    return { durationSec: 0, chunks: null };
  }
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  const OfflineCtx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  if (!AudioCtx || !OfflineCtx) return { durationSec: 0, chunks: null };

  let ctx = null;
  try {
    ctx = new AudioCtx();
    const copy = rawBytes.slice().buffer;
    const decoded = await ctx.decodeAudioData(copy);
    const durationSec = Number(decoded.duration.toFixed(2));
    if (durationSec <= 75 && rawBytes.byteLength <= 10 * 1024 * 1024) {
      return { durationSec, chunks: null };
    }
    const targetRate = 16000;
    const totalOutFrames = Math.max(1, Math.ceil(decoded.duration * targetRate));
    const offline = new OfflineCtx(1, totalOutFrames, targetRate);
    const srcNode = offline.createBufferSource();
    srcNode.buffer = decoded;
    srcNode.connect(offline.destination);
    srcNode.start(0);
    const rendered = await offline.startRendering();
    const pcm = rendered.getChannelData(0);

    const targetFrames = 75 * targetRate;
    const searchFrames = 10 * targetRate;
    const minFrames = 12 * targetRate;
    const winFrames = Math.round(0.25 * targetRate);
    const chunks = [];
    let cursor = 0;
    while (cursor < pcm.length) {
      let cut = pcm.length;
      if (pcm.length - cursor > targetFrames + minFrames) {
        const ideal = cursor + targetFrames;
        const lo = Math.max(cursor + minFrames, ideal - searchFrames);
        const hi = Math.min(pcm.length - minFrames, ideal + searchFrames);
        let bestRms = Infinity;
        cut = ideal;
        for (let p = lo; p + winFrames <= hi; p += winFrames) {
          let sumSq = 0;
          for (let j = p; j < p + winFrames; j++) sumSq += pcm[j] * pcm[j];
          const rms = Math.sqrt(sumSq / winFrames);
          if (rms < bestRms) { bestRms = rms; cut = p + Math.floor(winFrames / 2); }
        }
      }
      chunks.push({
        bytes: encodePcm16WavBuffer(pcm.subarray(cursor, cut), targetRate),
        startSec: Number((cursor / targetRate).toFixed(3)),
        durationSec: Number(((cut - cursor) / targetRate).toFixed(3)),
        mimeType: 'audio/wav',
      });
      cursor = cut;
    }
    return { durationSec, chunks };
  } catch {
    return { durationSec: 0, chunks: null };
  } finally {
    await ctx?.close?.().catch(() => {});
  }
}

async function loadSummaryAudio(record) {
  const bar = $('summary-audio-bar');
  const player = $('summary-audio-player');
  if (!bar || !player || !record?.id) return;
  try {
    const info = await api.getAudioUrl(record.id);
    if (activeSummary?.id !== record.id) {
      if (info?.url) api.revokeAudioUrl?.(info.url);
      return;
    }
    if (!info || (!info.url && !info.availableInCloud)) {
      clearSummaryAudio();
      return;
    }
    const parts = [
      info.durationSec > 0 ? formatTime(info.durationSec) : '',
      info.ext ? info.ext.toUpperCase() : '',
      info.sizeBytes > 0 ? formatBytes(info.sizeBytes) : '',
      info.source === 'imported' ? 'Imported' : 'Recorded',
    ].filter(Boolean);
    if (info.availableInCloud && !info.url) {
      player.removeAttribute('src');
      player.hidden = true;
      if ($('download-audio-button')) {
        $('download-audio-button').hidden = false;
        $('download-audio-button').disabled = downloadingAudio;
      }
      $('summary-audio-meta').textContent = ['In Google Drive', ...parts].join(' · ');
      $('summary-refined-badge').hidden = !record.audioRefined;
      $('improve-audio-button').disabled = refiningAudio || downloadingAudio;
      $('export-audio-button').disabled = downloadingAudio;
      syncRestoreOriginalButton(record);
      bar.hidden = false;
      return;
    }
    if ($('download-audio-button')) $('download-audio-button').hidden = true;
    player.hidden = false;
    if (currentAudioObjectUrl && currentAudioObjectUrl !== info.url) {
      api.revokeAudioUrl?.(currentAudioObjectUrl);
    }
    currentAudioObjectUrl = info.url;
    player.src = info.url;
    $('summary-audio-meta').textContent = parts.join(' · ');
    $('summary-refined-badge').hidden = !record.audioRefined;
    $('improve-audio-button').disabled = refiningAudio;
    $('export-audio-button').disabled = false;
    syncRestoreOriginalButton(record);
    bar.hidden = false;
  } catch {
    clearSummaryAudio();
  }
}

function updateNoiseModeBadge() {
  const mode = (config?.noiseMode === 'raw-dialogue' || config?.noiseMode === 'far-field')
    ? config.noiseMode
    : 'voice-focus';
  const summary = $('noise-mode-summary');
  const badge = $('noise-mode-badge');
  const quickSelect = $('quick-noise-mode');
  if (summary) summary.textContent = NOISE_MODE_LABELS[mode];
  if (badge) {
    badge.classList.toggle('raw', mode === 'raw-dialogue');
    badge.classList.toggle('far-field', mode === 'far-field');
  }
  if (quickSelect && quickSelect.value !== mode) quickSelect.value = mode;
}

function refreshConfig() {
  const ready = isConfigured();
  const meta = STT_META[config.sttProvider] || STT_META['gemini-live'];
  $('connection-title').textContent = ready ? 'APIs connected' : 'Connect your APIs';
  $('connection-description').textContent = ready ? `${meta.short} configured` : meta.short;
  $('stt-summary-title').textContent = meta.title;
  $('stt-summary-detail').textContent = meta.detail;
  $('footer-providers').textContent = meta.footer;
  updateNoiseModeBadge();

  const badge = $('connection-badge');
  badge.classList.toggle('ready', ready);
  badge.replaceChildren(document.createElement('span'), document.createTextNode(ready ? 'APIs configured' : 'Setup needed'));

  $('source-language').value = config.source;
  $('target-language').value = config.target;
  $('new-source-language').value = config.source;
  $('new-target-language').value = config.target;
  $('source-label').textContent = config.source === 'auto' ? 'Auto-detect' : (config.languages[config.source] || config.source);
  $('target-label').textContent = config.languages[config.target] || config.target;
  updateSwapState();
}

function setRecordUI(state) {
  document.body.classList.toggle('capturing', state === 'listening');
  document.body.classList.toggle('paused', state === 'paused');

  const active = state === 'listening' || state === 'paused';
  const effective = active && activeProvider ? activeProvider : config?.sttProvider;
  const meta = STT_META[effective] || STT_META['gemini-live'];
  const busy = state === 'connecting' || state === 'stopping';

  $('end-button').hidden = !active;
  $('end-button').disabled = busy;
  $('live-nav-dot').hidden = !active;

  $('record-button').disabled = busy;
  $('record-button').querySelector('span').textContent = state === 'listening' ? 'Pause'
    : state === 'paused' ? 'Resume'
    : state === 'connecting' ? 'Connecting…'
    : state === 'stopping' ? 'Finishing…'
    : 'Start listening';
  $('record-button').querySelector('use').setAttribute('href',
    state === 'listening' ? '#i-pause' : state === 'paused' ? '#i-play' : '#i-mic');

  $('recording-title').textContent = state === 'listening' ? 'Listening & translating live'
    : state === 'paused' ? 'Paused'
    : state === 'connecting' ? 'Connecting your microphone'
    : state === 'stopping' ? 'Finishing the last captions'
    : rows.size ? 'Conversation ended'
    : 'Ready to listen';

  $('recording-subtitle').textContent = state === 'listening' ? `Streaming to ${meta.title}`
    : state === 'paused' ? 'Finished spoken captions · tap Resume to continue'
    : rows.size ? 'Export your transcript above, or start a new conversation'
    : isConfigured() ? 'Tap Start listening when you are ready'
    : 'Connect your Gemini API key to start live captions';

  $('microphone').disabled = busy;
  $('connection-button').disabled = busy;
  $('new-session').disabled = busy;
  $('input-dot').classList.toggle('on', state === 'listening');
  updateSwapState();

  if (state === 'listening') setStatus('Listening · translating as you speak');
  else if (state === 'paused') setStatus('Paused · tap Resume to continue listening');
  else if (state === 'connecting') setStatus('Connecting to live speech recognition…');
  else if (state === 'stopping') setStatus('Finishing the last speech segments…');
  else setStatus(rows.size ? 'Conversation ended · captions kept in memory' : 'Ready when you are');
}

function joinTranslationParts(committedText, liveText) {
  if (!committedText) return liveText || '';
  if (!liveText) return committedText;
  return !/\s$/.test(committedText) && !/^\s/.test(liveText)
    ? `${committedText} ${liveText}`
    : `${committedText}${liveText}`;
}

function setTranslationDOM(element, committedText, liveText = '', { isTranslating = false, isStreaming = false } = {}) {
  const textEl = element.querySelector('.translation-text');
  const committedEl = element.querySelector('.translation-committed');
  const liveEl = element.querySelector('.translation-live');
  if (committedEl && liveEl) {
    committedEl.textContent = committedText;
    const needsSpace = Boolean(committedText && liveText && !/\s$/.test(committedText) && !/^\s/.test(liveText));
    liveEl.textContent = liveText ? (needsSpace ? ` ${liveText}` : liveText) : '';
  } else {
    textEl.textContent = joinTranslationParts(committedText, liveText);
  }
  textEl.classList.toggle('translating', isTranslating);
  textEl.classList.toggle('streaming-cursor', isStreaming && !isTranslating);
}

function setStateLabel(stateEl, label) {
  if (!stateEl) return;
  stateEl.textContent = label;
  stateEl.classList.toggle('state-done', label === 'Translated');
}

function syncParagraphGrouping(container) {
  if (!container) return;
  let prev = null;
  for (const row of container.querySelectorAll('.caption-row')) {
    const isContinuation = Boolean(
      prev
      && prev.dataset.speaker === row.dataset.speaker
      && prev.dataset.target === row.dataset.target
      && prev.dataset.language === row.dataset.language
      && (Number(row.dataset.start) - Number(prev.dataset.end)) <= 30,
    );
    row.classList.toggle('paragraph-continuation', isContinuation);
    prev = row;
  }
}

function createCaptionElement(segment, translationText = '', stateLabel = '', refined = false) {
  const element = document.createElement('article');
  element.className = 'caption-row';
  if (refined) element.classList.add('refined');
  element.dataset.speaker = String(segment.speaker ?? 'none');
  element.dataset.target = segment.target || '';
  element.dataset.language = segment.language || '';
  element.dataset.start = String(segment.start ?? 0);
  element.dataset.end = String(segment.end ?? segment.start ?? 0);
  element.innerHTML = '<div class="caption-cell source-cell"><div class="caption-meta"><span class="speaker-avatar"></span><span class="speaker-name"></span><span class="caption-time"></span><span class="caption-language"></span></div><p class="caption-text source-text" dir="auto"></p></div><div class="caption-cell"><div class="caption-meta"><svg><use href="#i-arrow"/></svg><span class="translation-language"></span><span class="caption-language translation-state"></span><button class="copy-paragraph-btn" type="button" aria-label="Copy translated paragraph" title="Copy translation">Copy</button></div><p class="caption-text translation-text" dir="auto"><span class="translation-committed"></span><span class="translation-live"></span></p><div class="caption-error" hidden></div><button class="retry-button" type="button" hidden>Retry translation</button></div>';

  element.querySelector('.source-text').textContent = segment.text;
  const avatar = element.querySelector('.speaker-avatar');
  avatar.textContent = segment.speaker === null ? '•' : String(segment.speaker + 1);
  avatar.className = `speaker-avatar speaker-${(segment.speaker ?? 0) % 3}`;
  element.querySelector('.speaker-name').textContent = segment.speaker === null ? 'Speaker' : `Speaker ${segment.speaker + 1}`;
  element.querySelector('.caption-time').textContent = formatTime(segment.start);
  element.querySelector('.source-cell .caption-language').textContent = displayLanguage(segment.language);
  element.querySelector('.translation-language').textContent = config?.languages?.[segment.target] || segment.target || 'Translation';
  setStateLabel(element.querySelector('.translation-state'), stateLabel);
  element.querySelector('.copy-paragraph-btn')?.addEventListener('click', () => {
    const text = element.querySelector('.translation-text')?.textContent?.trim() || '';
    if (!text) return;
    navigator.clipboard?.writeText(text).then(() => toast('Translation copied.')).catch(() => {});
  });
  setTranslationDOM(element, translationText || '[Not translated]', '');
  return element;
}

function paintRowTranslation(row) {
  const hasContent = Boolean(row.committedText || row.liveText || row.translation);
  if (!hasContent) return;
  const committed = row.committedText || (!row.liveText ? row.translation : '');
  const live = row.liveText || '';
  setTranslationDOM(row.element, committed, live, {
    isTranslating: false,
    isStreaming: !row.done && row.streaming !== false,
  });
  setStateLabel(
    row.element.querySelector('.translation-state'),
    row.segment.unconfirmed ? 'Speech unconfirmed'
      : !row.segment.final ? 'Live · may revise'
      : row.done ? (row.refined ? 'Refined' : 'Translated')
      : row.segment.paragraphOpen && committed ? 'Updating translation…'
      : 'Translating',
  );
}

function flushPendingTranslations() {
  if (translationRafId) {
    cancelAnimationFrame(translationRafId);
    translationRafId = 0;
  }
  if (translationTimerId) {
    clearTimeout(translationTimerId);
    translationTimerId = 0;
  }
  if (!pendingTranslationIds.size) return;
  const ids = [...pendingTranslationIds];
  pendingTranslationIds.clear();
  for (const id of ids) {
    const row = rows.get(id);
    if (row) paintRowTranslation(row);
  }
  scrollToEnd();
}

function scheduleRenderTranslation(id) {
  pendingTranslationIds.add(id);
  if (document.hidden) {
    flushPendingTranslations();
    return;
  }
  if (!translationRafId) {
    translationRafId = requestAnimationFrame(() => {
      translationRafId = 0;
      flushPendingTranslations();
    });
  }
  if (!translationTimerId) {
    translationTimerId = setTimeout(() => {
      translationTimerId = 0;
      flushPendingTranslations();
    }, 50);
  }
}

function upsertSegment(segment) {
  $('empty-state').hidden = true;
  $('empty-state').style.display = 'none';
  let row = rows.get(segment.id);
  const isNew = !row;
  if (!row) {
    const element = createCaptionElement(segment, 'Waiting for translation…', segment.final ? 'Translating' : 'Live · may revise');
    setTranslationDOM(element, 'Waiting for translation…', '', { isTranslating: true });
    $('transcript').append(element);
    row = { element, segment: { ...segment }, translation: '', committedText: '', liveText: '', done: false, streaming: false, refined: false };
    element.querySelector('.retry-button').addEventListener('click', () => api.retry(segment.id).catch(error => toast(error.message, true)));
    rows.set(segment.id, row);
  }
  const prevText = row.segment.text || '';
  const targetChanged = row.segment.target !== segment.target;
  const finalChanged = !row.segment.final && segment.final;
  const textChanged = prevText !== (segment.text || '');
  const hasExisting = Boolean(row.translation || row.committedText || row.liveText);
  const shrunkOnSplit = !segment.paragraphOpen && prevText && (segment.text || '').length < prevText.length - 2;
  row.segment = { ...segment };
  row.element.dataset.speaker = String(segment.speaker ?? 'none');
  row.element.dataset.target = segment.target || '';
  row.element.dataset.language = segment.language || '';
  row.element.dataset.start = String(segment.start ?? 0);
  row.element.dataset.end = String(segment.end ?? segment.start ?? 0);
  row.element.classList.toggle('interim', !segment.final);
  row.element.classList.toggle('paragraph-open', Boolean(segment.paragraphOpen));
  row.element.querySelector('.source-text').textContent = segment.text;
  const avatar = row.element.querySelector('.speaker-avatar');
  avatar.textContent = segment.speaker === null ? '•' : String(segment.speaker + 1);
  avatar.className = `speaker-avatar speaker-${(segment.speaker ?? 0) % 3}`;
  row.element.querySelector('.speaker-name').textContent = segment.speaker === null ? 'Speaker' : `Speaker ${segment.speaker + 1}`;
  row.element.querySelector('.caption-time').textContent = formatTime(segment.start);
  row.element.querySelector('.source-cell .caption-language').textContent = displayLanguage(segment.language);
  row.element.querySelector('.translation-language').textContent = config.languages[segment.target] || segment.target;
  row.element.querySelector('.caption-error').hidden = true;
  row.element.querySelector('.retry-button').hidden = true;

  const stateEl = row.element.querySelector('.translation-state');
  if (targetChanged) {
    pendingTranslationIds.delete(segment.id);
    row.translation = '';
    row.committedText = '';
    row.liveText = '';
    row.done = false;
    row.streaming = false;
    row.refined = false;
    row.element.classList.remove('refined');
    setTranslationDOM(row.element, 'Translating…', '', { isTranslating: true });
    setStateLabel(stateEl, segment.unconfirmed ? 'Speech unconfirmed' : 'Translating');
  } else if (finalChanged && hasExisting && shrunkOnSplit) {
    pendingTranslationIds.delete(segment.id);
    row.translation = '';
    row.committedText = '';
    row.liveText = '';
    row.done = false;
    row.streaming = false;
    setTranslationDOM(row.element, 'Translating…', '', { isTranslating: true });
    setStateLabel(stateEl, segment.unconfirmed ? 'Speech unconfirmed' : 'Translating');
  } else if (hasExisting) {
    if (textChanged && (finalChanged || segment.paragraphOpen)) {
      row.done = false;
    }
    setStateLabel(stateEl, segment.unconfirmed ? 'Speech unconfirmed'
      : !segment.final ? 'Live · may revise'
      : row.done ? (row.refined ? 'Refined' : 'Translated')
      : 'Updating translation…');
  } else {
    setStateLabel(stateEl, segment.unconfirmed ? 'Speech unconfirmed' : segment.final ? 'Translating' : 'Live · may revise');
    if (!isNew && finalChanged) {
      setTranslationDOM(row.element, 'Translating…', '', { isTranslating: true });
    }
  }
  syncParagraphGrouping($('transcript'));
  updateStats();
  scrollToEnd();
}

function updateTranslation(event) {
  const row = rows.get(event.id);
  if (!row || row.segment.target !== event.target) return;
  const isDone = Boolean(event.done);
  const hasSplit = typeof event.committedText === 'string';
  let nextCommitted = '';
  let nextLive = '';
  if (isDone || !hasSplit) {
    nextCommitted = String(event.text || '');
    nextLive = '';
  } else {
    nextCommitted = event.committedText;
    nextLive = typeof event.liveText === 'string' ? event.liveText : '';
    if (!nextCommitted && !nextLive && event.text) {
      nextCommitted = String(event.text);
    }
  }
  const combinedText = typeof event.text === 'string' && event.text.length > 0
    ? event.text
    : joinTranslationParts(nextCommitted, nextLive);
  row.committedText = nextCommitted;
  row.liveText = nextLive;
  row.translation = combinedText;
  row.done = isDone;
  row.streaming = event.streaming !== undefined ? Boolean(event.streaming) : !isDone;
  row.error = false;
  scheduleRenderTranslation(event.id);
}

function refineTranslation(event) {
  const row = rows.get(event.id);
  if (!row || row.segment.target !== event.target) return;
  const hasSplit = typeof event.committedText === 'string';
  const nextCommitted = hasSplit ? event.committedText : String(event.text || '');
  const nextLive = hasSplit && typeof event.liveText === 'string' ? event.liveText : '';
  const combinedText = typeof event.text === 'string' && event.text.length > 0
    ? event.text
    : joinTranslationParts(nextCommitted, nextLive);
  if (!row.done && !hasSplit && !nextLive) return;
  if (row.translation === combinedText && row.committedText === nextCommitted && row.liveText === nextLive) return;
  const isDone = event.done !== undefined ? Boolean(event.done) : !nextLive;
  const isStreaming = event.streaming !== undefined ? Boolean(event.streaming) : !isDone;
  pendingTranslationIds.delete(event.id);
  row.committedText = nextCommitted;
  row.liveText = nextLive;
  row.translation = combinedText;
  row.refined = true;
  row.done = isDone;
  row.streaming = isStreaming;
  setTranslationDOM(row.element, nextCommitted, nextLive, {
    isTranslating: false,
    isStreaming,
  });
  row.element.querySelector('.translation-state').textContent = isDone ? 'Refined' : 'Updating translation…';
  row.element.classList.add('refined');
  row.element.classList.remove('refine-flash');
  void row.element.offsetWidth;
  row.element.classList.add('refine-flash');
}

api.onEvent(event => {
  if (event.type === 'segment') upsertSegment(event.segment);
  else if (event.type === 'translation') updateTranslation(event);
  else if (event.type === 'translation-refine') refineTranslation(event);
  else if (event.type === 'translation-error') {
    const row = rows.get(event.id);
    if (!row) return;
    pendingTranslationIds.delete(event.id);
    row.done = false;
    row.streaming = false;
    row.error = true;
    const error = row.element.querySelector('.caption-error');
    error.textContent = event.message;
    error.hidden = false;
    row.element.querySelector('.retry-button').hidden = false;
    row.element.querySelector('.translation-state').textContent = 'Needs retry';
    row.element.querySelector('.translation-text').classList.remove('streaming-cursor');
    if (!row.translation && !row.committedText && !row.liveText) {
      setTranslationDOM(row.element, 'Translation unavailable', '');
    }
  } else if (event.type === 'connected') {
    activeProvider = event.provider || config?.sttProvider || 'gemini-live';
    const meta = STT_META[activeProvider] || STT_META['gemini-live'];
    const fallbackNote = config?.sttProvider && activeProvider !== config.sttProvider ? ' (fallback)' : '';
    $('footer-providers').textContent = `${meta.footer}${fallbackNote}`;
    if (recording) setRecordUI(paused ? 'paused' : 'listening');
  } else if (event.type === 'activity') {
    if (recording && !paused) {
      setStatus(event.busy ? 'Listening · translating speech…' : 'Listening · translating as you speak');
    }
  } else if (event.type === 'notice') {
    toast(event.message, true);
  } else if (event.type === 'drive-status') {
    driveStatus = { ...driveStatus, ...event };
    updateDriveUI();
  } else if (event.type === 'drive-progress') {
    if (event.direction === 'download' && activeSummary?.id === event.id && $('summary-audio-progress-text')) {
      $('summary-audio-progress').hidden = false;
      $('summary-audio-progress-text').textContent = `Downloading audio from Google Drive (${event.percent || 0}%)…`;
    }
  } else if (event.type === 'history-updated') {
    void refreshHistoryList();
  } else if (event.type === 'refine-progress') {
    let label;
    if (event.stage === 'translating') {
      label = event.batchCount > 1
        ? `Translating dialogue batch ${event.batchIndex || 1} of ${event.batchCount} (${event.percent || 0}%)…`
        : `Translating dialogue with full context (${event.percent || 0}%)…`;
    } else {
      label = event.chunkCount > 1
        ? `Transcribing audio part ${Math.min(event.chunkIndex + 1, event.chunkCount)} of ${event.chunkCount} (${event.percent || 0}%)…`
        : 'Transcribing audio with Gemini…';
    }
    if (importingAudio && $('history-import-progress-text')) {
      $('history-import-progress').hidden = false;
      $('history-import-progress-text').textContent = label;
    } else if (refiningAudio && activeSummary?.id === event.id && $('summary-audio-progress-text')) {
      $('summary-audio-progress').hidden = false;
      $('summary-audio-progress-text').textContent = label;
    }
  } else if (event.type === 'audio-interruption') {
    if (event.phase === 'began') {
      if (recording && !paused && !stopping && !starting) {
        void pauseListening();
      }
    } else if (event.phase === 'ended') {
      if (recording && paused) {
        toast('Audio interruption ended. Tap Resume to continue listening.');
      }
    }
  } else if (event.type === 'audio-route-change') {
    if (!recording && !starting) {
      void loadDevices();
    } else if (event.reason === 'oldDeviceUnavailable' && recording && !paused) {
      void pauseListening();
    }
  } else if (event.type === 'paused') {
    if (recording && !paused) {
      elapsed = nowElapsed();
      paused = true;
      capture.setPaused(true);
      resetLevelMeter();
      setRecordUI('paused');
    }
  } else if (event.type === 'resumed') {
    if (recording && paused) {
      paused = false;
      capture.setPaused(false);
      startedAt = Date.now();
      setRecordUI('listening');
    }
  } else if (event.type === 'stopped') {
    void cleanupAudio();
    activeProvider = null;
    if (config) $('footer-providers').textContent = (STT_META[config.sttProvider] || STT_META['gemini-live']).footer;
    if (recording) {
      if (!paused) elapsed = nowElapsed();
      recording = false;
      paused = false;
    }
    starting = false;
    stopping = false;
    setRecordUI('idle');
    stopResolve?.();
    stopResolve = null;
    if (event.unexpected) toast(event.message, true);
  }
});

async function cleanupAudio() {
  await capture.cleanup();
  resetLevelMeter();
}

async function loadDevices() {
  try {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    const devices = await navigator.mediaDevices.enumerateDevices();
    const selected = $('microphone').value;
    $('microphone').replaceChildren(new Option('System default microphone', 'default'));
    for (const device of devices.filter(d => d.kind === 'audioinput' && d.deviceId !== 'default' && d.deviceId !== 'communications')) {
      $('microphone').append(new Option(device.label || `Microphone ${$('microphone').length}`, device.deviceId));
    }
    if ([...$('microphone').options].some(o => o.value === selected)) $('microphone').value = selected;
  } catch { /* System default remains usable before microphone permission. */ }
}

async function startListening() {
  if (recording || starting || stopping) return;
  if (!isConfigured()) { openSettings(); return; }
  if (demoActive || $('transcript').querySelector('.demo-banner')) await clearConversation(false);
  showView('live');
  starting = true;
  setRecordUI('connecting');
  try {
    const deviceId = $('microphone').value;
    const noiseMode = config?.noiseMode || 'voice-focus';
    const maxCaptionTime = Math.max(0, ...[...rows.values()].map(row => row.segment.end || 0));
    sessionOffset = Math.max(elapsed, maxCaptionTime);

    await capture.start({
      deviceId,
      noiseMode,
      onBeforeStart: ({ sampleRate }) => api.start({ sampleRate, offset: sessionOffset }),
    });

    if (!sessionStartedAt) sessionStartedAt = new Date().toISOString();
    recording = true;
    paused = false;
    startedAt = Date.now();
    setRecordUI('listening');
    void loadDevices();
    $('empty-state').querySelector('h2').textContent = 'Go ahead. We’re listening.';
    $('empty-state').querySelector('p').textContent = 'Your captions will appear here as you speak.';
  } catch (error) {
    await cleanupAudio();
    await api.stop().catch(() => {});
    recording = false;
    paused = false;
    stopping = false;
    setRecordUI('idle');
    const message = error.name === 'NotAllowedError'
      ? 'Microphone access is blocked. Allow microphone access for Polyglot Live in iOS Settings.'
      : error.name === 'NotFoundError'
        ? 'No microphone was found. Connect one and try again.'
        : error.message;
    toast(message, true);
  } finally {
    starting = false;
    updateSwapState();
  }
}

async function pauseListening() {
  if (!recording || paused || stopping || starting) return;
  await capture.flush();
  capture.setPaused(true);
  elapsed = nowElapsed();
  paused = true;
  resetLevelMeter();
  try {
    await api.pause();
    setRecordUI('paused');
  } catch (error) {
    paused = false;
    capture.setPaused(false);
    startedAt = Date.now();
    setRecordUI('listening');
    toast(error.message, true);
  }
}

async function resumeListening() {
  if (!recording || !paused || stopping || starting) return;
  if (demoActive || $('transcript').querySelector('.demo-banner')) {
    await clearConversation(false);
    return;
  }
  setRecordUI('connecting');
  try {
    await capture.resumeContextIfNeeded();
    await api.resume();
    capture.setPaused(false);
    paused = false;
    startedAt = Date.now();
    setRecordUI('listening');
  } catch (error) {
    setRecordUI('paused');
    toast(error.message, true);
  }
}

async function stopListening() {
  if (!recording || stopping) return;
  stopping = true;
  setRecordUI('stopping');
  if (!paused) {
    await capture.flush();
    elapsed = nowElapsed();
  }
  paused = false;
  recording = false;
  await cleanupAudio();
  const stoppedPromise = new Promise(resolve => {
    const timer = setTimeout(resolve, 2500);
    stopResolve = () => { clearTimeout(timer); resolve(); };
  });
  try {
    await api.stop();
    await stoppedPromise;
  } catch (error) {
    stopResolve = null;
    stopping = false;
    setRecordUI('idle');
    toast(error.message, true);
  }
}

async function waitForPendingTranslations(maxWaitMs = 10000) {
  const startedWait = Date.now();
  const deadline = startedWait + maxWaitMs;
  const retriedIds = new Set();
  while (Date.now() < deadline) {
    const failedFinals = [...rows.values()].filter(r => r.segment.final && !r.done && r.error && !retriedIds.has(r.segment.id));
    if (failedFinals.length > 0 && Date.now() - startedWait >= 4500) {
      for (const row of failedFinals) {
        retriedIds.add(row.segment.id);
        row.error = false;
        await api.retry(row.segment.id).catch(() => {});
      }
    }
    const hasPending = [...rows.values()].some(r => r.segment.final && !r.done && !r.error);
    if (!hasPending) break;
    await new Promise(resolve => setTimeout(resolve, 150));
  }
}

function buildFallbackTitle(sourceCode, targetCode, whenIso) {
  const srcLabel = sourceCode === 'auto' ? 'Auto-detect' : (config.languages[sourceCode] || sourceCode);
  const dstLabel = config.languages[targetCode] || targetCode;
  const datePart = formatShortDate(whenIso);
  return datePart ? `${srcLabel} → ${dstLabel} · ${datePart}` : `${srcLabel} → ${dstLabel}`;
}

async function endConversation() {
  if (starting || stopping) return;
  const startedIso = sessionStartedAt || new Date().toISOString();
  if (recording) await stopListening();
  await waitForPendingTranslations(10000);

  const segments = [...rows.values()]
    .filter(row => row.segment.text?.trim())
    .map(row => ({
      ...row.segment,
      translation: row.translation,
      done: row.done,
      refined: row.refined === true,
    }));

  const hasPendingAudio = !segments.length && await api.hasPendingAudio().catch(() => false);
  if (!segments.length && !hasPendingAudio) {
    await clearConversation(false);
    toast('No speech was recorded in this session.');
    return;
  }

  const endedIso = new Date().toISOString();
  const totalDuration = Math.max(elapsed, ...segments.map(s => s.end || 0));

  try {
    const saved = await api.saveHistory({
      title: buildFallbackTitle(config.source, config.target, startedIso),
      createdAt: startedIso,
      endedAt: endedIso,
      duration: totalDuration,
      source: config.source,
      target: config.target,
      segments,
      summary: { status: 'pending' },
    });
    await clearConversation(false);
    await refreshHistoryList();
    await openSummary(saved, { autoSummarize: saved.segments.length > 0 });
  } catch (error) {
    toast('Could not save conversation: ' + error.message, true);
  }
}

async function clearConversation(autoStart = false) {
  if (recording) await stopListening();
  await api.reset();
  demoTimers.forEach(clearTimeout);
  demoTimers = [];
  demoActive = false;
  recording = false;
  paused = false;
  starting = false;
  stopping = false;
  activeProvider = null;
  if (config) $('footer-providers').textContent = (STT_META[config.sttProvider] || STT_META['gemini-live']).footer;
  sessionStartedAt = '';
  if (translationRafId) { cancelAnimationFrame(translationRafId); translationRafId = 0; }
  if (translationTimerId) { clearTimeout(translationTimerId); translationTimerId = 0; }
  if (scrollTimer) { clearTimeout(scrollTimer); scrollTimer = 0; }
  setFollow(true);
  pendingTranslationIds.clear();
  rows.clear();
  $('transcript').replaceChildren();
  elapsed = 0;
  $('duration').textContent = '00:00';
  $('empty-state').hidden = false;
  $('empty-state').style.display = '';
  $('empty-state').querySelector('h2').textContent = 'A place for every voice.';
  $('empty-state').querySelector('p').innerHTML = 'Tap <strong>Start listening</strong> when you’re ready and watch<br>your conversation become translated captions.';
  updateStats();
  setRecordUI('idle');
  if (autoStart && isConfigured()) void startListening();
}

function toggleMainControl() {
  if (starting || stopping) return;
  if (!recording) void startListening();
  else if (paused) void resumeListening();
  else void pauseListening();
}

function setScriptVisible(visible) {
  scriptVisible = visible;
  $('summary-content').hidden = visible;
  $('summary-script-panel').hidden = !visible;
  const label = visible ? 'Hide script' : 'View full script';
  $('toggle-script-button').querySelector('span').textContent = label;
  $('summary-script-footer-button').querySelector('span').textContent = label;
  if (visible) $('summary-script-scroll').scrollTop = 0;
}

function normalizeSummaryLevelUI(level) {
  const key = typeof level === 'string' ? level.trim().toLowerCase() : '';
  return Object.hasOwn(SUMMARY_LEVEL_META, key) ? key : 'standard';
}

function resolveSummaryVariant(record, level) {
  const lvl = normalizeSummaryLevelUI(level);
  const summary = record?.summary || {};
  const cached = summary.levels?.[lvl];
  if (cached && typeof cached === 'object') return cached;
  const hasLevels = summary.levels && Object.keys(summary.levels).length > 0;
  if (summary.level === lvl || (!hasLevels && lvl === 'standard')) {
    return summary;
  }
  return {
    level: lvl,
    status: 'idle',
    title: '',
    overview: '',
    sections: [],
    keyPoints: [],
    actionItems: [],
    openQuestions: [],
    error: '',
  };
}

function renderSummaryOverview(container, text) {
  container.replaceChildren();
  const content = String(text || '').trim() || 'No overview available.';
  const paragraphs = content.split(/\n{2,}/).map(p => p.trim()).filter(Boolean);
  paragraphs.forEach((paragraph, index) => {
    if (index > 0) container.append(document.createTextNode('\n'));
    const p = document.createElement('p');
    p.textContent = paragraph;
    container.append(p);
  });
}

function formatSummaryMarkdown(record, variant, level) {
  const meta = SUMMARY_LEVEL_META[normalizeSummaryLevelUI(level)] || SUMMARY_LEVEL_META.standard;
  const lines = [`# ${record?.title || variant?.title || 'Conversation'} (${meta.label} Summary)`, ''];
  if (variant?.overview) {
    lines.push('## Overview', variant.overview, '');
  }
  if (Array.isArray(variant?.sections) && variant.sections.length) {
    lines.push('## Topic Breakdown', '');
    for (const section of variant.sections) {
      const timeSuffix = section.timeRange ? ` (${section.timeRange})` : '';
      lines.push(`### ${section.heading || 'Topic'}${timeSuffix}`);
      if (section.summary) lines.push(section.summary);
      for (const bullet of (section.bullets || [])) lines.push(`- ${bullet}`);
      lines.push('');
    }
  }
  if (Array.isArray(variant?.keyPoints) && variant.keyPoints.length) {
    lines.push('## Key Points', ...variant.keyPoints.map(item => `- ${item}`), '');
  }
  if (Array.isArray(variant?.actionItems) && variant.actionItems.length) {
    lines.push('## Action Items & Decisions', ...variant.actionItems.map(item => `- ${item}`), '');
  }
  if (Array.isArray(variant?.openQuestions) && variant.openQuestions.length) {
    lines.push('## Open Questions & Follow-ups', ...variant.openQuestions.map(item => `- ${item}`), '');
  }
  return lines.join('\n').trim();
}

function copyTextToClipboard(text) {
  if (navigator.clipboard?.writeText) {
    return navigator.clipboard.writeText(text).catch(() => fallbackCopyText(text));
  }
  return fallbackCopyText(text);
}

function fallbackCopyText(text) {
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.opacity = '0';
  document.body.append(area);
  area.select();
  try { document.execCommand('copy'); } finally { area.remove(); }
}

function renderSummary(record, preferredLevel) {
  activeSummary = record;
  const level = normalizeSummaryLevelUI(preferredLevel || record.summary?.level || config?.summaryLevel || 'standard');
  activeSummaryLevel = level;
  const levelMeta = SUMMARY_LEVEL_META[level] || SUMMARY_LEVEL_META.standard;
  $('summary-title').textContent = record.title || 'Conversation';

  const meta = $('summary-meta');
  meta.replaceChildren();
  const srcLabel = record.source === 'auto' ? 'Auto-detect' : (config.languages[record.source] || record.source);
  const dstLabel = config.languages[record.target] || record.target;
  const pills = [
    formatShortDate(record.endedAt || record.createdAt),
    `${srcLabel} → ${dstLabel}`,
    formatTime(record.duration || 0),
    `${record.captionCount} captions`,
    ...(record.speakerCount ? [`${record.speakerCount} speakers`] : []),
  ].filter(Boolean);
  for (const label of pills) {
    const span = document.createElement('span');
    span.className = 'meta-pill';
    span.textContent = label;
    meta.append(span);
  }
  if ($('summary-refined-badge')) {
    $('summary-refined-badge').hidden = !record.audioRefined;
  }
  syncRestoreOriginalButton(record);

  for (const btn of document.querySelectorAll('.summary-level-tab')) {
    const tabLevel = btn.dataset.summaryLevel;
    const isActive = tabLevel === level;
    const isCached = record.summary?.levels?.[tabLevel]?.status === 'ready';
    btn.classList.toggle('active', isActive);
    btn.classList.toggle('cached', isCached);
    btn.setAttribute('aria-selected', String(isActive));
  }
  $('summary-level-hint').textContent = levelMeta.hint;
  $('summary-level-badge').textContent = levelMeta.label;
  $('summary-loading-text').textContent = `Generating ${levelMeta.label.toLowerCase()} summary with Gemini…`;

  const summary = resolveSummaryVariant(record, level);
  const hasSegments = Array.isArray(record.segments) && record.segments.length > 0;
  const isPending = hasSegments && summary.status === 'pending';
  const isFailed = !hasSegments || summary.status === 'failed';
  const hasReady = hasSegments && summary.status === 'ready';

  $('copy-summary-button').disabled = !hasReady;
  $('regenerate-summary-button').disabled = isPending || !hasSegments;
  $('retry-summary-button').hidden = !hasSegments;
  $('summary-loading').hidden = !isPending;
  $('summary-error-box').hidden = !isFailed;
  if (isFailed) {
    $('summary-error-text').textContent = !hasSegments
      ? 'No speech captions were detected yet. Check your spoken language or click "Improve script from audio" to transcribe the saved audio.'
      : (summary.error || 'Could not generate summary. You can still view or export the full script.');
  }

  $('summary-cards').hidden = !hasReady;
  if (hasReady) {
    renderSummaryOverview($('summary-overview'), summary.overview);

    const sectionsCard = $('summary-sections-card');
    const sectionsList = $('summary-sections');
    sectionsList.replaceChildren();
    const sections = Array.isArray(summary.sections) ? summary.sections : [];
    sectionsCard.hidden = sections.length === 0;
    $('summary-sections-count').textContent = sections.length ? `${sections.length} ${sections.length === 1 ? 'topic' : 'topics'}` : '';
    for (const section of sections) {
      const item = document.createElement('div');
      item.className = 'summary-section-item';

      const head = document.createElement('div');
      head.className = 'summary-section-head';
      const heading = document.createElement('h3');
      heading.className = 'summary-section-title';
      heading.textContent = section.heading || 'Topic';
      head.append(heading);
      if (section.timeRange) {
        const badge = document.createElement('span');
        badge.className = 'summary-section-time';
        badge.textContent = section.timeRange;
        head.append(badge);
      }
      item.append(head);

      if (section.summary) {
        const desc = document.createElement('p');
        desc.className = 'summary-section-summary';
        desc.textContent = section.summary;
        item.append(desc);
      }
      if (section.bullets?.length) {
        const ul = document.createElement('ul');
        ul.className = 'summary-list summary-section-bullets';
        for (const bullet of section.bullets) {
          const li = document.createElement('li');
          li.textContent = bullet;
          ul.append(li);
        }
        item.append(ul);
      }
      sectionsList.append(item);
    }

    const pointsList = $('summary-points');
    pointsList.replaceChildren();
    if (summary.keyPoints?.length) {
      for (const point of summary.keyPoints) {
        const li = document.createElement('li');
        li.textContent = point;
        pointsList.append(li);
      }
    } else {
      const li = document.createElement('li');
      li.textContent = 'No distinct key points recorded.';
      pointsList.append(li);
    }

    const actionsList = $('summary-actions');
    actionsList.replaceChildren();
    const hasActions = Boolean(summary.actionItems?.length);
    $('summary-actions-card').hidden = !hasActions;
    $('summary-two-col').classList.toggle('single-col', !hasActions);
    for (const action of (summary.actionItems || [])) {
      const li = document.createElement('li');
      li.textContent = action;
      actionsList.append(li);
    }

    const questionsList = $('summary-questions');
    questionsList.replaceChildren();
    const hasQuestions = Boolean(summary.openQuestions?.length);
    $('summary-questions-card').hidden = !hasQuestions;
    for (const question of (summary.openQuestions || [])) {
      const li = document.createElement('li');
      li.textContent = question;
      questionsList.append(li);
    }
  }

  const scriptList = $('summary-script-list');
  scriptList.replaceChildren();
  $('script-line-count').textContent = `${record.segments.length} ${record.segments.length === 1 ? 'paragraph' : 'paragraphs'}`;
  for (const seg of record.segments) {
    const stateLabel = seg.refined ? 'Refined' : seg.done ? 'Translated' : seg.translation ? 'Incomplete' : 'Not translated';
    const rowEl = createCaptionElement(seg, seg.translation, stateLabel, seg.refined === true);
    scriptList.append(rowEl);
  }
  syncParagraphGrouping(scriptList);
}

async function requestSummaryLevel(record, level, { force = false } = {}) {
  if (!record?.id) return;
  const targetId = record.id;
  const targetLevel = normalizeSummaryLevelUI(level);
  const reqSeq = ++summaryRequestSeq;
  const existingLevels = { ...(record.summary?.levels || {}) };
  const cached = existingLevels[targetLevel];

  if (!force && cached?.status === 'ready' && cached.overview) {
    const instantRecord = {
      ...record,
      summary: { ...record.summary, ...cached, level: targetLevel, levels: existingLevels },
    };
    renderSummary(instantRecord, targetLevel);
    api.summarizeHistory(targetId, { level: targetLevel }).then(updated => {
      if (reqSeq === summaryRequestSeq && activeSummary?.id === targetId && updated) {
        activeSummary = updated;
      }
    }).catch(() => {});
    return;
  }

  const pendingVariant = { ...(cached || {}), level: targetLevel, status: 'pending', error: '' };
  renderSummary({
    ...record,
    summary: {
      ...(record.summary || {}),
      level: targetLevel,
      levels: { ...existingLevels, [targetLevel]: pendingVariant },
    },
  }, targetLevel);

  try {
    const updated = await api.summarizeHistory(targetId, { level: targetLevel, force });
    if (reqSeq === summaryRequestSeq && activeSummary?.id === targetId) {
      renderSummary(updated, targetLevel);
    }
    await refreshHistoryList();
  } catch (error) {
    if (reqSeq === summaryRequestSeq && activeSummary?.id === targetId) {
      const failedVariant = { level: targetLevel, status: 'failed', error: error.message };
      renderSummary({
        ...record,
        summary: {
          ...(record.summary || {}),
          level: targetLevel,
          levels: { ...existingLevels, [targetLevel]: failedVariant },
        },
      }, targetLevel);
    }
  }
}

async function openSummary(record, { autoSummarize = false, level } = {}) {
  setScriptVisible(false);
  const initialLevel = normalizeSummaryLevelUI(
    level || (record.summary?.status === 'ready' ? (record.summary.level || 'standard') : (config?.summaryLevel || 'standard')),
  );
  renderSummary(record, initialLevel);
  showView('summary');
  void loadSummaryAudio(record);

  const variant = resolveSummaryVariant(record, initialLevel);
  if (autoSummarize && record.segments?.length > 0 && variant?.status !== 'ready') {
    await requestSummaryLevel(record, initialLevel, { force: false });
  }
}

async function improveSummaryFromAudio() {
  if (!activeSummary?.id || refiningAudio) return;
  if (!config?.hasGemini) { openSettings(); return; }
  const targetId = activeSummary.id;
  const targetLevel = activeSummaryLevel || config?.summaryLevel || 'standard';
  refiningAudio = true;
  $('improve-audio-button').disabled = true;
  $('export-audio-button').disabled = true;
  if ($('restore-original-button')) $('restore-original-button').disabled = true;
  $('summary-audio-progress').hidden = false;
  $('summary-audio-progress-text').textContent = 'Re-transcribing saved audio with Gemini…';
  try {
    let chunks = null;
    const audioMeta = activeSummary.audio;
    const isNonWav = audioMeta && audioMeta.ext !== 'wav' && audioMeta.mimeType !== 'audio/wav';
    const isLarge = audioMeta && (
      (audioMeta.sizeBytes || 0) > 10 * 1024 * 1024
      || (audioMeta.durationSec || 0) > 75
      || (activeSummary.duration || 0) > 75
    );
    if (isNonWav && isLarge && typeof api.getAudioBytes === 'function') {
      $('summary-audio-progress-text').textContent = 'Preparing large audio file for offline transcription…';
      const rawEntry = await api.getAudioBytes(targetId);
      if (rawEntry?.bytes) {
        chunks = (await decodeAudioForOffline(rawEntry.bytes, rawEntry.mimeType)).chunks;
      }
    }
    const updated = await api.refineHistoryFromAudio({
      id: targetId,
      source: activeSummary.source,
      target: activeSummary.target,
      chunks,
    });
    if (activeSummary?.id === targetId && updated) {
      renderSummary(updated, targetLevel);
      void loadSummaryAudio(updated);
      await refreshHistoryList();
      toast('Script improved from audio. Refreshing summary…');
      await requestSummaryLevel(updated, targetLevel, { force: true });
    }
  } catch (error) {
    toast(error.message || 'Could not improve script from audio.', true);
  } finally {
    refiningAudio = false;
    if ($('improve-audio-button')) $('improve-audio-button').disabled = false;
    if ($('export-audio-button')) $('export-audio-button').disabled = false;
    syncRestoreOriginalButton(activeSummary);
    if ($('summary-audio-progress')) $('summary-audio-progress').hidden = true;
  }
}

async function handleImportAudioFile(file) {
  if (!file || importingAudio) return;
  if (!config?.hasGemini) { openSettings(); return; }
  if (file.size > 150 * 1024 * 1024) {
    toast('Audio file is too large (maximum 150 MB).', true);
    return;
  }
  importingAudio = true;
  if ($('import-audio-button')) $('import-audio-button').disabled = true;
  if ($('history-empty-import-button')) $('history-empty-import-button').disabled = true;
  $('history-import-progress').hidden = false;
  $('history-import-progress-text').textContent = `Preparing "${file.name}" for offline transcription…`;
  try {
    const arrayBuffer = await file.arrayBuffer();
    const rawBytes = new Uint8Array(arrayBuffer);
    const decoded = await decodeAudioForOffline(rawBytes, file.type || '');
    $('history-import-progress-text').textContent = 'Transcribing and translating audio with Gemini…';
    const saved = await api.importAudio({
      bytes: rawBytes,
      mimeType: file.type || '',
      originalName: file.name,
      durationSec: decoded.durationSec,
      source: config.source,
      target: config.target,
      chunks: decoded.chunks,
    });
    await refreshHistoryList();
    toast(`Imported "${file.name}" (${saved.captionCount} paragraphs).`);
    await openSummary(saved, { autoSummarize: saved.segments.length > 0 });
  } catch (error) {
    toast(error.message || 'Could not import audio file.', true);
  } finally {
    importingAudio = false;
    if ($('import-audio-button')) $('import-audio-button').disabled = false;
    if ($('history-empty-import-button')) $('history-empty-import-button').disabled = false;
    $('history-import-progress').hidden = true;
    if ($('import-audio-input')) $('import-audio-input').value = '';
  }
}

function renderHistoryList() {
  const query = $('history-search').value.trim().toLowerCase();
  const filtered = query
    ? historyItems.filter(item => {
      const srcLabel = item.source === 'auto' ? 'auto-detect' : (config.languages[item.source] || item.source);
      const dstLabel = config.languages[item.target] || item.target;
      return [item.title, item.overview, srcLabel, dstLabel, item.searchText].some(v => String(v || '').toLowerCase().includes(query));
    })
    : historyItems;

  $('history-count').textContent = String(historyItems.length);
  const list = $('history-list');
  list.replaceChildren();
  $('history-empty').hidden = filtered.length > 0;

  if (historyItems.length > 0 && filtered.length === 0) {
    $('history-empty').querySelector('h2').textContent = 'No matching conversations.';
    $('history-empty').querySelector('p').textContent = 'Try another search keyword or clear the filter.';
  } else {
    $('history-empty').querySelector('h2').textContent = 'No saved conversations yet.';
    $('history-empty').querySelector('p').innerHTML = 'When you tap <strong>End</strong> during a conversation, its summary and full script are saved here automatically.';
  }

  for (const item of filtered) {
    const card = document.createElement('div');
    card.className = 'history-card';
    card.tabIndex = 0;

    const main = document.createElement('div');
    main.className = 'history-card-main';
    const title = document.createElement('h3');
    title.className = 'history-card-title';
    title.textContent = item.title || 'Conversation';
    const overview = document.createElement('p');
    overview.className = 'history-card-overview';
    overview.textContent = item.overview || (item.summaryStatus === 'failed' ? 'Summary not generated — open to view full script or retry.' : 'Open to view summary and full script.');

    const meta = document.createElement('div');
    meta.className = 'history-card-meta';
    const srcLabel = item.source === 'auto' ? 'Auto-detect' : (config.languages[item.source] || item.source);
    const dstLabel = config.languages[item.target] || item.target;
    for (const label of [formatShortDate(item.endedAt || item.createdAt), `${srcLabel} → ${dstLabel}`, formatTime(item.duration || 0), `${item.captionCount} captions`].filter(Boolean)) {
      const pill = document.createElement('span');
      pill.className = 'meta-pill';
      pill.textContent = label;
      meta.append(pill);
    }
    if (item.hasAudio) {
      const audioPill = document.createElement('span');
      audioPill.className = 'meta-pill meta-pill-audio';
      audioPill.textContent = 'Audio';
      meta.append(audioPill);
    }
    if (item.audioRefined) {
      const refinedPill = document.createElement('span');
      refinedPill.className = 'meta-pill meta-pill-refined';
      refinedPill.textContent = 'Refined';
      meta.append(refinedPill);
    }
    if (item.cloudSynced) {
      const drivePill = document.createElement('span');
      drivePill.className = 'meta-pill meta-pill-drive';
      drivePill.textContent = 'Drive';
      meta.append(drivePill);
    }
    main.append(title, overview, meta);

    const actions = document.createElement('div');
    actions.className = 'history-card-actions';
    const delBtn = document.createElement('button');
    delBtn.className = 'icon-button history-delete-btn';
    delBtn.type = 'button';
    delBtn.title = 'Delete conversation';
    delBtn.setAttribute('aria-label', 'Delete conversation');
    delBtn.innerHTML = '<svg><use href="#i-trash"/></svg>';
    delBtn.addEventListener('click', async event => {
      event.stopPropagation();
      try {
        historyItems = await api.deleteHistory(item.id);
        if (activeSummary?.id === item.id) {
          clearSummaryAudio();
          activeSummary = null;
        }
        renderHistoryList();
        toast('Conversation removed from history.');
      } catch (error) { toast(error.message, true); }
    });
    actions.append(delBtn);

    const openItem = async () => {
      try {
        const full = await api.getHistory(item.id);
        await openSummary(full, { autoSummarize: full.summary?.status === 'pending' });
      } catch (error) { toast(error.message, true); }
    };
    card.addEventListener('click', () => { void openItem(); });
    card.addEventListener('keydown', event => {
      if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); void openItem(); }
    });

    card.append(main, actions);
    list.append(card);
  }
}

async function refreshHistoryList() {
  try {
    historyItems = await api.listHistory();
    renderHistoryList();
  } catch { /* History count stays at 0 if unavailable. */ }
}

function syncSttProviderUI() {
  const provider = $('stt-provider').value;
  $('groq-key-wrap').hidden = provider !== 'groq';
  $('deepgram-key-wrap').hidden = provider !== 'deepgram';
  if ($('soniox-key-wrap')) $('soniox-key-wrap').hidden = provider !== 'soniox';
  $('stt-provider-hint').textContent = (STT_META[provider] || STT_META['gemini-live']).hint;
}

function clearSecretInputs() {
  $('gemini-key').value = '';
  $('groq-key').value = '';
  $('deepgram-key').value = '';
  if ($('soniox-key')) $('soniox-key').value = '';
}

function openSettings() {
  setSidebarOpen(false);
  clearSecretInputs();
  $('gemini-key').placeholder = config.hasGemini ? 'Key saved · leave blank to keep' : 'AIza…';
  $('groq-key').placeholder = config.hasGroq ? 'Key saved · leave blank to keep' : 'gsk_…';
  $('deepgram-key').placeholder = config.hasDeepgram ? 'Key saved · leave blank to keep' : 'Your Deepgram API key';
  if ($('soniox-key')) $('soniox-key').placeholder = config.hasSoniox ? 'Key saved · leave blank to keep' : 'Your Soniox API key';
  $('stt-provider').value = config.sttProvider;
  $('gemini-model').value = config.model;
  $('gemini-polish-model').value = config.polishModel ?? '';
  $('caption-speed').value = String(config.liveInterval ?? 1500);
  if ($('summary-level')) $('summary-level').value = normalizeSummaryLevelUI(config.summaryLevel);
  $('noise-mode').value = config.noiseMode || 'voice-focus';
  if ($('custom-vocabulary')) $('custom-vocabulary').value = config.customVocabulary || '';
  $('refine-context').checked = config.refineContext !== false;
  if ($('drive-client-id')) $('drive-client-id').value = config.googleDriveClientId || '';
  if ($('drive-auto-sync')) $('drive-auto-sync').checked = config.googleDriveSyncEnabled !== false;
  if (config.driveStatus) driveStatus = { ...driveStatus, ...config.driveStatus };
  updateDriveUI();
  const hasAnyKey = config.hasGemini || config.hasGroq || config.hasDeepgram || config.hasSoniox;
  $('remember-keys').checked = config.encryptionAvailable ? (hasAnyKey ? config.remember : true) : false;
  $('remember-keys').disabled = !config.encryptionAvailable;
  $('forget-button').disabled = !hasAnyKey;
  $('settings-status').textContent = config.storageWarning || (!config.encryptionAvailable ? 'On-device encryption is unavailable. Keys can be used for this session only.' : '');
  $('settings-status').classList.remove('error');
  syncSttProviderUI();
  $('settings-dialog').showModal();
}

async function openSettingsFromToolbar() {
  if (starting || stopping) return;
  resumeAfterSettings = recording && !paused;
  if (recording) await stopListening();
  openSettings();
}

async function saveSettings() {
  config = await api.saveSettings({
    source: $('source-language').value,
    target: $('target-language').value,
    sttProvider: $('stt-provider').value,
    model: $('gemini-model').value.trim(),
    polishModel: $('gemini-polish-model').value.trim(),
    liveInterval: Number($('caption-speed').value),
    summaryLevel: $('summary-level')?.value || 'standard',
    noiseMode: $('noise-mode').value || 'voice-focus',
    customVocabulary: $('custom-vocabulary')?.value || '',
    refineContext: $('refine-context').checked,
    googleDriveClientId: $('drive-client-id')?.value.trim() || '',
    googleDriveSyncEnabled: $('drive-auto-sync') ? $('drive-auto-sync').checked : true,
    remember: $('remember-keys').checked,
    gemini: $('gemini-key').value,
    groq: $('groq-key').value,
    deepgram: $('deepgram-key').value,
    soniox: $('soniox-key')?.value || '',
  });
  clearSecretInputs();
  $('gemini-key').placeholder = config.hasGemini ? 'Key saved · leave blank to keep' : 'AIza…';
  $('groq-key').placeholder = config.hasGroq ? 'Key saved · leave blank to keep' : 'gsk_…';
  $('deepgram-key').placeholder = config.hasDeepgram ? 'Key saved · leave blank to keep' : 'Your Deepgram API key';
  if ($('soniox-key')) $('soniox-key').placeholder = config.hasSoniox ? 'Key saved · leave blank to keep' : 'Your Soniox API key';
  refreshConfig();
}

function settingsError(error) {
  $('settings-status').textContent = error.message;
  $('settings-status').classList.add('error');
}

function startNewConversationFlow() {
  if (starting || stopping) return;
  setSidebarOpen(false);
  $('new-source-language').value = config.source;
  $('new-target-language').value = config.target;
  $('new-dialog').showModal();
}

$('sidebar-toggle')?.addEventListener('click', () => {
  setSidebarOpen(!document.body.classList.contains('sidebar-open'));
});
$('sidebar-close')?.addEventListener('click', () => setSidebarOpen(false));
$('sidebar-backdrop')?.addEventListener('click', () => setSidebarOpen(false));

$('nav-live').addEventListener('click', () => showView('live'));
$('nav-history').addEventListener('click', async () => {
  await refreshHistoryList();
  showView('history');
});

$('summary-back').addEventListener('click', async () => {
  await refreshHistoryList();
  showView('history');
});
$('toggle-script-button').addEventListener('click', () => setScriptVisible(!scriptVisible));
$('summary-script-footer-button').addEventListener('click', () => setScriptVisible(!scriptVisible));
$('hide-script-button').addEventListener('click', () => setScriptVisible(false));
for (const btn of document.querySelectorAll('.summary-level-tab')) {
  btn.addEventListener('click', () => {
    if (!activeSummary) return;
    const nextLevel = btn.dataset.summaryLevel;
    void requestSummaryLevel(activeSummary, nextLevel, { force: false });
  });
}
$('copy-summary-button')?.addEventListener('click', async () => {
  if (!activeSummary) return;
  const variant = resolveSummaryVariant(activeSummary, activeSummaryLevel);
  if (variant?.status !== 'ready') return;
  try {
    await copyTextToClipboard(formatSummaryMarkdown(activeSummary, variant, activeSummaryLevel));
    toast('Summary copied to clipboard.');
  } catch {
    toast('Could not copy summary.', true);
  }
});
$('regenerate-summary-button')?.addEventListener('click', () => {
  if (activeSummary) void requestSummaryLevel(activeSummary, activeSummaryLevel, { force: true });
});
$('retry-summary-button').addEventListener('click', () => {
  if (activeSummary) void requestSummaryLevel(activeSummary, activeSummaryLevel, { force: true });
});
$('summary-export-button').addEventListener('click', async () => {
  if (!activeSummary) return;
  try {
    const saved = await api.export({
      format: $('summary-export-format').value,
      segments: activeSummary.segments,
    });
    if (saved) toast('Conversation exported.');
  } catch (error) { toast(error.message, true); }
});
$('summary-delete-button').addEventListener('click', async () => {
  if (!activeSummary) return;
  try {
    clearSummaryAudio();
    historyItems = await api.deleteHistory(activeSummary.id);
    activeSummary = null;
    renderHistoryList();
    showView('history');
    toast('Conversation removed from history.');
  } catch (error) { toast(error.message, true); }
});
$('download-audio-button')?.addEventListener('click', async () => {
  if (!activeSummary?.id || downloadingAudio) return;
  const targetId = activeSummary.id;
  downloadingAudio = true;
  $('download-audio-button').disabled = true;
  $('summary-audio-progress').hidden = false;
  $('summary-audio-progress-text').textContent = 'Downloading audio from Google Drive…';
  try {
    await api.downloadAudioFromDrive(targetId);
    if (activeSummary?.id === targetId) {
      await loadSummaryAudio(activeSummary);
    }
    toast('Audio downloaded from Google Drive.');
  } catch (error) {
    toast(error.message || 'Could not download audio from Google Drive.', true);
  } finally {
    downloadingAudio = false;
    if ($('download-audio-button')) $('download-audio-button').disabled = false;
    if ($('summary-audio-progress')) $('summary-audio-progress').hidden = true;
  }
});
$('export-audio-button')?.addEventListener('click', async () => {
  if (!activeSummary?.id) return;
  try {
    const ok = await api.exportAudio(activeSummary.id);
    if (ok) toast('Audio exported.');
  } catch (error) { toast(error.message, true); }
});
$('restore-original-button')?.addEventListener('click', async () => {
  if (!activeSummary?.id || refiningAudio) return;
  const targetId = activeSummary.id;
  const targetLevel = activeSummaryLevel || config?.summaryLevel || 'standard';
  if ($('restore-original-button')) $('restore-original-button').disabled = true;
  try {
    const restored = await api.restoreOriginalScript(targetId);
    if (activeSummary?.id === targetId && restored) {
      renderSummary(restored, targetLevel);
      void loadSummaryAudio(restored);
      await refreshHistoryList();
      toast('Restored original live script. Refreshing summary…');
      await requestSummaryLevel(restored, targetLevel, { force: true });
    }
  } catch (error) {
    toast(error.message || 'Could not restore original script.', true);
  } finally {
    syncRestoreOriginalButton(activeSummary);
  }
});
$('improve-audio-button')?.addEventListener('click', () => {
  void improveSummaryFromAudio();
});
$('import-audio-button')?.addEventListener('click', () => $('import-audio-input')?.click());
$('history-empty-import-button')?.addEventListener('click', () => $('import-audio-input')?.click());
$('import-audio-input')?.addEventListener('change', event => {
  const file = event.target?.files?.[0];
  if (file) void handleImportAudioFile(file);
});
$('history-sync-button')?.addEventListener('click', async () => {
  try {
    const res = await api.driveSync();
    await refreshHistoryList();
    toast(`Synced with Google Drive (${res.uploaded} up, ${res.downloaded} down).`);
  } catch (error) {
    toast(error.message || 'Google Drive sync failed.', true);
  }
});
$('drive-signin-button')?.addEventListener('click', async () => {
  const clientId = $('drive-client-id')?.value.trim() || '';
  if (!clientId) {
    settingsError(new Error('Enter your Google OAuth Client ID first.'));
    return;
  }
  $('drive-signin-button').disabled = true;
  try {
    await saveSettings();
    driveStatus = await api.driveSignIn({ clientId });
    config = await api.settings();
    updateDriveUI();
    await refreshHistoryList();
    toast('Connected to Google Drive.');
  } catch (error) {
    settingsError(error);
  } finally {
    $('drive-signin-button').disabled = false;
  }
});
$('drive-sync-button')?.addEventListener('click', async () => {
  try {
    const res = await api.driveSync();
    await refreshHistoryList();
    toast(`Synced (${res.uploaded} up, ${res.downloaded} down).`);
  } catch (error) {
    settingsError(error);
  }
});
$('drive-signout-button')?.addEventListener('click', async () => {
  try {
    driveStatus = await api.driveSignOut();
    updateDriveUI();
    toast('Disconnected from Google Drive.');
  } catch (error) {
    settingsError(error);
  }
});
$('summary-new-button').addEventListener('click', startNewConversationFlow);
$('history-new-button').addEventListener('click', startNewConversationFlow);
$('history-search').addEventListener('input', renderHistoryList);

$('stt-provider').addEventListener('change', syncSttProviderUI);
for (const button of document.querySelectorAll('[data-key-provider]')) {
  button.addEventListener('click', () => {
    const provider = button.getAttribute('data-key-provider');
    if (provider) api.openKeyPage(provider).catch(error => settingsError(error));
  });
}

$('settings-form').addEventListener('submit', async event => {
  event.preventDefault();
  try {
    await saveSettings();
    const shouldResume = resumeAfterSettings;
    resumeAfterSettings = false;
    $('settings-dialog').close();
    toast('Connection settings saved.');
    if (shouldResume && isConfigured()) void startListening();
  } catch (error) {
    settingsError(error);
  }
});

$('test-button').addEventListener('click', async () => {
  if (!$('settings-form').reportValidity()) return;
  $('test-button').disabled = true;
  $('settings-status').classList.remove('error');
  $('settings-status').textContent = 'Checking API connection…';
  try {
    await saveSettings();
    $('settings-status').textContent = await api.testConnection();
  } catch (error) {
    settingsError(error);
  } finally {
    $('test-button').disabled = false;
  }
});

$('forget-button').addEventListener('click', async () => {
  try {
    resumeAfterSettings = false;
    config = await api.forgetKeys();
    refreshConfig();
    if (config.driveStatus) driveStatus = { ...driveStatus, ...config.driveStatus };
    updateDriveUI();
    setRecordUI('idle');
    $('settings-dialog').close();
    toast('Saved API keys removed.');
  } catch (error) { settingsError(error); }
});

$('close-settings').addEventListener('click', () => { clearSecretInputs(); $('settings-dialog').close(); });
$('settings-dialog').addEventListener('close', () => {
  clearSecretInputs();
  if (resumeAfterSettings) {
    resumeAfterSettings = false;
    if (isConfigured() && !recording) void startListening();
  }
});
$('connection-button').addEventListener('click', () => { void openSettingsFromToolbar(); });
$('connection-badge')?.addEventListener('click', () => { void openSettingsFromToolbar(); });

$('microphone').addEventListener('change', async () => {
  setSidebarOpen(false);
  if (!recording || starting || stopping) return;
  const wasPaused = paused;
  await stopListening();
  await startListening();
  if (wasPaused && recording) await pauseListening();
});

$('quick-noise-mode')?.addEventListener('change', async event => {
  const nextMode = event.target.value || 'voice-focus';
  try {
    config = await api.setNoiseMode(nextMode);
    refreshConfig();
    if ($('noise-mode')) $('noise-mode').value = config.noiseMode;
    capture.setNoiseMode(config.noiseMode);
    if (recording) {
      toast(
        config.noiseMode === 'far-field'
          ? 'Room / Far-field boost active · restart listening for full mic preset'
          : `${NOISE_MODE_LABELS[config.noiseMode] || 'Audio mode updated'} · restart listening for full mic preset`,
      );
    } else {
      toast(
        config.noiseMode === 'far-field'
          ? 'Switched to Room / Far-field mode'
          : `Switched to ${NOISE_MODE_LABELS[config.noiseMode] || config.noiseMode}`,
      );
    }
  } catch (error) {
    updateNoiseModeBadge();
    toast(error.message || 'Could not update audio mode.', true);
  }
});

$('end-button').addEventListener('click', () => { void endConversation(); });
$('record-button').addEventListener('click', toggleMainControl);

$('source-language').addEventListener('change', async event => {
  const nextSource = event.target.value;
  try {
    await api.setSource(nextSource);
    config.source = nextSource;
    const label = nextSource === 'auto' ? 'Auto-detect' : config.languages[nextSource];
    $('source-label').textContent = label;
    updateSwapState();
    toast(`Spoken language set to ${label}.`);
  } catch (error) {
    event.target.value = config.source;
    toast(error.message, true);
  }
});

$('target-language').addEventListener('change', async event => {
  try {
    await api.setTarget(event.target.value);
    config.target = event.target.value;
    $('target-label').textContent = config.languages[config.target];
    updateSwapState();
    toast('New captions will be translated into ' + config.languages[config.target] + '.');
  } catch (error) {
    event.target.value = config.target;
    toast(error.message, true);
  }
});

$('swap-languages').addEventListener('click', async () => {
  if (!config || config.source === 'auto' || config.source === config.target) return;
  const nextSource = config.target;
  const nextTarget = config.source;
  try {
    const updated = await api.setLanguages({ source: nextSource, target: nextTarget });
    config.source = updated.source;
    config.target = updated.target;
    refreshConfig();
    toast(`Swapped: ${config.languages[config.source]} → ${config.languages[config.target]}.`);
  } catch (error) {
    toast(error.message, true);
  }
});

$('focus-button').addEventListener('click', () => {
  focusMode = !focusMode;
  document.body.classList.toggle('presentation', focusMode);
  $('focus-button').setAttribute('aria-pressed', String(focusMode));
  $('focus-button').querySelector('span').textContent = focusMode ? 'Bilingual view' : 'Presentation view';
  scrollToEnd(true);
});

$('pin-button').addEventListener('click', async () => {
  try {
    pinned = await api.pin(!pinned);
    $('pin-button').setAttribute('aria-pressed', String(pinned));
    toast(pinned ? 'Screen will stay awake.' : 'Keep screen awake turned off.');
  } catch (error) { toast(error.message, true); }
});

$('follow-button').addEventListener('click', () => {
  if (!follow) {
    setFollow(true);
    scrollToEnd(true, true);
  } else {
    setFollow(false, { manual: true });
  }
});

(() => {
  const scroller = $('transcript-scroll');
  if (!scroller) return;
  scroller.addEventListener('wheel', event => {
    if (follow && event.deltaY < 0) {
      setFollow(false);
      scroller.scrollTop = scroller.scrollTop;
    }
  }, { passive: true });
  scroller.addEventListener('touchstart', event => {
    touchStartY = event.touches?.[0]?.clientY ?? null;
  }, { passive: true });
  scroller.addEventListener('touchmove', event => {
    if (!follow || touchStartY === null) return;
    const currentY = event.touches?.[0]?.clientY ?? touchStartY;
    if (currentY - touchStartY > 6) setFollow(false);
  }, { passive: true });
  const clearTouch = () => { touchStartY = null; };
  scroller.addEventListener('touchend', clearTouch, { passive: true });
  scroller.addEventListener('touchcancel', clearTouch, { passive: true });
  scroller.addEventListener('scroll', () => {
    const distanceFromBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
    if (follow && Date.now() > programmaticScrollUntil && distanceFromBottom > 40) {
      setFollow(false);
    } else if (!follow && distanceFromBottom <= 20 && scroller.scrollHeight > scroller.clientHeight + 20) {
      setFollow(true);
    }
  }, { passive: true });
})();

$('new-session').addEventListener('click', startNewConversationFlow);
$('cancel-new').addEventListener('click', () => $('new-dialog').close());
$('confirm-new').addEventListener('click', async () => {
  const nextSource = $('new-source-language').value;
  const nextTarget = $('new-target-language').value;
  $('new-dialog').close();
  if (nextSource !== config.source || nextTarget !== config.target) {
    try {
      const updated = await api.setLanguages({ source: nextSource, target: nextTarget });
      config.source = updated.source;
      config.target = updated.target;
      refreshConfig();
    } catch (error) {
      toast(error.message, true);
    }
  }
  showView('live');
  await clearConversation(false);
});

$('export-button').addEventListener('click', async () => {
  try {
    const saved = await api.export({
      format: $('export-format').value,
      segments: [...rows.values()].map(row => ({ ...row.segment, translation: row.translation, done: row.done })),
    });
    if (saved) toast('Conversation exported.');
  } catch (error) { toast(error.message, true); }
});

$('demo-button').addEventListener('click', async () => {
  if (starting || stopping) return;
  await clearConversation(false);
  demoActive = true;
  const banner = document.createElement('div');
  banner.className = 'demo-banner';
  banner.textContent = 'SAMPLE CONVERSATION · Prerecorded text with example English translations. No microphone or API calls. Tap Start listening to translate a real conversation into your chosen language.';
  $('transcript').append(banner);
  const samples = [
    { text: '안녕하세요! 오늘 회의에 와 주셔서 감사합니다.', language: 'ko', speaker: 0, translation: 'Hello! Thank you for joining the meeting today.' },
    { text: 'Cảm ơn bạn. Tôi rất vui được gặp mọi người.', language: 'vi', speaker: 1, translation: 'Thank you. I’m very happy to meet everyone.' },
    { text: 'Let’s begin. Could you share the latest project update?', language: 'en', speaker: 2, translation: 'Let’s begin. Could you share the latest project update?' },
    { text: '네, 새로운 디자인이 준비됐어요. 함께 살펴볼까요?', language: 'ko', speaker: 0, translation: 'Yes, the new design is ready. Shall we take a look together?' },
  ];
  setStatus('Sample conversation · example English translations');
  samples.forEach((sample, index) => {
    demoTimers.push(setTimeout(() => {
      const id = `demo-${index}`;
      upsertSegment({ ...sample, id, target: 'en', start: index * 4, end: index * 4 + 3, final: true });
      const words = sample.translation.split(' ');
      words.forEach((_word, n) => demoTimers.push(setTimeout(() => updateTranslation({ id, target: 'en', text: words.slice(0, n + 1).join(' '), done: n === words.length - 1 }), n * 65)));
      if (index === samples.length - 1) demoActive = false;
    }, index * 1900));
  });
});

document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && document.body.classList.contains('sidebar-open')) {
    setSidebarOpen(false);
    return;
  }
  if (document.querySelector('dialog[open]') || currentView !== 'live') return;
  if (event.ctrlKey && (event.key === 'Enter' || event.key === 'p' || event.key === 'P')) {
    event.preventDefault();
    toggleMainControl();
  }
});

setInterval(() => { if (!demoActive) $('duration').textContent = formatTime(nowElapsed()); }, 500);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && pendingTranslationIds.size) flushPendingTranslations();
});
window.addEventListener('pagehide', () => { void capture.cleanup(); });
window.addEventListener('beforeunload', () => { void capture.cleanup(); });
navigator.mediaDevices?.addEventListener?.('devicechange', () => { if (!recording && !starting) void loadDevices(); });

if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator && !window.Capacitor?.isNativePlatform?.()) {
  if (window.location.protocol === 'https:' || window.location.hostname === '127.0.0.1' || window.location.hostname === 'localhost') {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
}

(async () => {
  try {
    await bridgeReady;
    config = await api.settings();
    const languageEntries = Object.entries(config.languages);
    for (const id of ['source-language', 'new-source-language']) {
      $(id).replaceChildren(
        new Option('Auto-detect', 'auto'),
        ...languageEntries.map(([value, label]) => new Option(label, value)),
      );
    }
    for (const id of ['target-language', 'new-target-language']) {
      $(id).replaceChildren(
        ...languageEntries.map(([value, label]) => new Option(label, value)),
      );
    }
    refreshConfig();
    if (config.driveStatus) driveStatus = { ...driveStatus, ...config.driveStatus };
    updateDriveUI();
    setRecordUI('idle');
    showView('live');
    await Promise.all([loadDevices(), refreshHistoryList()]);
    if (config.storageWarning) toast(config.storageWarning, true);
  } catch (error) {
    toast('The app could not load settings: ' + error.message, true);
  }
})();
