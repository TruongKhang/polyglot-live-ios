import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_POLISH_MODEL,
  DEFAULT_GEMINI_MODEL,
  transcribeAudioOffline,
  summarizeConversation,
} from '../www/js/core.js';
import {
  computeCer,
  scoreCer,
  computeForeignContaminationRate,
} from './scoring.mjs';
import { discoverLiveTracks } from './cases.mjs';

const MIME_BY_EXT = {
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.mp4': 'audio/mp4',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.webm': 'audio/webm',
  '.flac': 'audio/flac',
  '.aac': 'audio/aac',
};

function guessMimeType(filePath) {
  return MIME_BY_EXT[path.extname(filePath).toLowerCase()] || 'audio/wav';
}

function inferWavDurationSec(bytes) {
  if (!bytes || bytes.byteLength < 44) return 0;
  const tag = off => String.fromCharCode(bytes[off], bytes[off + 1], bytes[off + 2], bytes[off + 3]);
  if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE') return 0;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let byteRate = 0;
  let dataSize = 0;
  let pos = 12;
  while (pos + 8 <= bytes.byteLength) {
    const id = tag(pos);
    const sz = view.getUint32(pos + 4, true);
    if (id === 'fmt ' && sz >= 16 && pos + 24 <= bytes.byteLength) {
      byteRate = view.getUint32(pos + 16, true);
    } else if (id === 'data') {
      dataSize = Math.min(sz, Math.max(0, bytes.byteLength - (pos + 8)));
      break;
    }
    pos += 8 + sz + (sz % 2);
  }
  return byteRate > 0 ? Number((dataSize / byteRate).toFixed(2)) : 0;
}

export async function evaluateLiveTrack({
  track,
  key,
  target = 'en',
  model = DEFAULT_POLISH_MODEL,
  fallbackModels = [DEFAULT_POLISH_MODEL, DEFAULT_GEMINI_MODEL, 'gemini-3.6-flash'],
  fetchImpl = globalThis.fetch,
}) {
  const bytes = new Uint8Array(fs.readFileSync(track.wavPath));
  const mimeType = guessMimeType(track.wavPath);
  const durationSec = Number(track.durationSec) > 0
    ? Number(track.durationSec)
    : inferWavDurationSec(bytes);
  const source = track.source || 'ko';

  const t0 = Date.now();
  const offline = await transcribeAudioOffline({
    audioBytes: bytes,
    mimeType,
    source,
    target,
    model,
    fallbackModels,
    key,
    fetchImpl,
  });
  const refineMs = Date.now() - t0;
  const segments = offline.segments || [];
  const fullText = segments.map(s => s.text || '').join(' ').trim();

  let cer = null;
  let asrScore = fullText.length > 0 ? 100 : 0;
  if (track.groundTruth && track.groundTruth.trim()) {
    cer = computeCer(fullText, track.groundTruth);
    asrScore = scoreCer(cer);
  }

  const purity = computeForeignContaminationRate(fullText, source);
  const purityScore = purity.cleanScore;

  const speakersSet = new Set(segments.map(s => s.speaker).filter(s => Number.isInteger(s)));
  const detectedSpeakers = speakersSet.size || (segments.length > 0 ? 1 : 0);
  const expectedSpeakers = Number(track.expectedSpeakers) || 0;
  let diarizationScore = 100;
  if (expectedSpeakers >= 2) {
    const spkRatio = Math.min(1, detectedSpeakers / expectedSpeakers);
    const segBonus = segments.length >= expectedSpeakers ? 1 : segments.length / expectedSpeakers;
    diarizationScore = Number(((spkRatio * 0.7 + segBonus * 0.3) * 100).toFixed(2));
  }

  let timestampScore = 100;
  if (segments.length > 0) {
    let monotonicOk = true;
    let prevStart = -0.01;
    let maxEnd = 0;
    for (const seg of segments) {
      if ((seg.start || 0) < prevStart - 0.5 || (seg.end || 0) < (seg.start || 0)) {
        monotonicOk = false;
      }
      prevStart = Math.max(prevStart, seg.start || 0);
      maxEnd = Math.max(maxEnd, seg.end || 0);
    }
    const boundsOk = !(durationSec >= 5 && maxEnd > durationSec + 1.5);
    timestampScore = (monotonicOk ? 50 : 0) + (boundsOk ? 50 : 0);
  } else {
    timestampScore = 0;
  }

  const noiseIntroSec = Number(track.noiseIntroSec) || 0;
  let introRejectionScore = 100;
  if (noiseIntroSec > 0) {
    const phantomCount = segments.filter(s => (s.end || 0) < noiseIntroSec - 0.5).length;
    introRejectionScore = Math.max(0, 100 - phantomCount * 50);
  }

  let translationScore = 0;
  if (segments.length > 0) {
    let good = 0;
    for (const seg of segments) {
      const tr = String(seg.translation || '').trim();
      if (!tr) continue;
      if (target === source) good++;
      else if (tr.length >= Math.max(1, Math.floor((seg.text || '').length * 0.15))) good++;
    }
    translationScore = Number(((good / segments.length) * 100).toFixed(2));
  }

  let summaryMs = 0;
  let summaryStatus = 'skipped';
  let summaryScore = 0;
  if (segments.length > 0) {
    const s0 = Date.now();
    try {
      const summary = await summarizeConversation({
        segments,
        source,
        target,
        level: 'standard',
        model,
        fallbackModels,
        key,
        fetchImpl,
      });
      summaryMs = Date.now() - s0;
      summaryStatus = summary.status || 'ready';
      const checks = [
        summary.status === 'ready',
        Boolean(summary.title && summary.title.trim()),
        Boolean(summary.overview && summary.overview.trim()),
        Array.isArray(summary.keyPoints) && summary.keyPoints.length >= 1,
      ];
      summaryScore = Number(((checks.filter(Boolean).length / checks.length) * 100).toFixed(2));
    } catch {
      summaryMs = Date.now() - s0;
      summaryStatus = 'failed';
      summaryScore = 0;
    }
  }

  const rtf = Number(((refineMs / 1000) / Math.max(1, durationSec || 1)).toFixed(3));
  const trackScore = Number((
    asrScore * 0.30
    + purityScore * 0.20
    + diarizationScore * 0.10
    + timestampScore * 0.10
    + introRejectionScore * 0.05
    + translationScore * 0.15
    + summaryScore * 0.10
  ).toFixed(2));

  return {
    id: track.id,
    title: track.title || track.id,
    source,
    target,
    durationSec,
    segmentCount: segments.length,
    detectedSpeakers,
    expectedSpeakers,
    cer,
    asrScore,
    purityScore,
    diarizationScore,
    timestampScore,
    introRejectionScore,
    translationScore,
    summaryStatus,
    summaryScore,
    trackScore,
    refineMs,
    summaryMs,
    rtf,
    modelUsed: offline.modelUsed,
    contaminationMarkers: purity.markers,
  };
}

export async function runLiveAudioEval({
  rootDir,
  key,
  tracks = null,
  corpusPath = '',
  audioPath = '',
  trackFilter = '',
  source = 'auto',
  target = 'en',
  ref = '',
  model = DEFAULT_POLISH_MODEL,
  fallbackModels = [DEFAULT_POLISH_MODEL, DEFAULT_GEMINI_MODEL, 'gemini-3.6-flash'],
  fetchImpl = globalThis.fetch,
}) {
  if (!key) {
    throw new Error('GEMINI_API_KEY is not set. Export GEMINI_API_KEY in your shell to run --live real-audio eval.');
  }
  const selected = Array.isArray(tracks) && tracks.length
    ? tracks
    : discoverLiveTracks(rootDir, { corpusPath, audioPath, trackFilter, source, ref });
  if (!selected.length) {
    throw new Error('No live audio tracks found for evaluation.');
  }

  const results = [];
  for (const track of selected) {
    results.push(await evaluateLiveTrack({ track, key, target, model, fallbackModels, fetchImpl }));
  }

  const overallScore = Number((results.reduce((s, r) => s + r.trackScore, 0) / results.length).toFixed(2));
  const cerValues = results.map(r => r.cer).filter(v => v !== null && Number.isFinite(v));
  const avgCer = cerValues.length ? Number((cerValues.reduce((s, v) => s + v, 0) / cerValues.length).toFixed(4)) : 0;
  const avgPurity = Number((results.reduce((s, r) => s + r.purityScore, 0) / results.length).toFixed(2));
  const avgRtf = Number((results.reduce((s, r) => s + r.rtf, 0) / results.length).toFixed(3));

  return { overallScore, avgCer, avgPurity, avgRtf, tracks: results };
}
