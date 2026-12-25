import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import {
  computeCer,
  scoreCer,
  scoreLinear,
  computeCharNgramF1,
  computeTermRecall,
  countPrefixChurn,
  computeDiarizationTurnF1,
  computeTimestampMae,
  computeForeignContaminationRate,
  computeHallucinationF1,
  computeWeightedScore,
  compareAgainstBaseline,
} from '../eval/scoring.mjs';
import { HALLUCINATION_CASES, HOLDOUT_HYGIENE_CASES, BLIP_CASES, TIMESTAMP_CASES, discoverLiveTracks } from '../eval/cases.mjs';
import { TRACK_REFERENCES } from '../eval/references.mjs';
import {
  evaluateLiveStreamTrack,
  evaluateOfflineTrack,
  evaluateTranslationQuality,
  evaluateSummaryQuality,
  evaluateLiveTrack,
} from '../eval/live-eval.mjs';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('eval scoring computes continuous metrics, CER, chrF, turn F1, timestamp MAE, and prefix churn', () => {
  assert.equal(computeCer('안녕하세요!', '안녕하세요'), 0);
  assert.equal(scoreCer(0), 100);
  assert.equal(scoreLinear(15, 5, 25), 50);
  assert.equal(scoreLinear(30, 5, 25), 100);
  assert.equal(scoreLinear(1, 5, 25), 0);
  assert.equal(scoreLinear(1200, 6000, 1200), 100);
  assert.equal(scoreLinear(3600, 6000, 1200), 50);

  assert.equal(computeCharNgramF1('hello world', 'hello world', 4), 100);
  const partialF1 = computeCharNgramF1('hello there friend', 'hello world friend', 4);
  assert.ok(partialF1 > 30 && partialF1 < 95);

  assert.equal(computeTermRecall('An illegally parked car covered its license plate.', ['illegal', 'license plate', 'camera']), 66.67);
  assert.equal(countPrefixChurn('I went to the store today', 'I went to the market today'), 0);
  assert.equal(countPrefixChurn('I really liked that movie today', 'I actually hated that movie today'), 1);

  const diar = computeDiarizationTurnF1(
    [
      { speaker: 0, start: 1.5, end: 4.0 },
      { speaker: 1, start: 4.6, end: 7.0 },
      { speaker: 2, start: 7.8, end: 10.0 },
    ],
    [
      { speaker: 'A', start: 1.5, end: 4.0 },
      { speaker: 'B', start: 4.6, end: 7.1 },
      { speaker: 'C', start: 7.7, end: 10.2 },
    ],
  );
  assert.equal(diar.score, 100);
  assert.equal(diar.turnF1, 100);

  const tsGood = computeTimestampMae(
    [{ start: 1.6, end: 3.9 }, { start: 4.6, end: 7.0 }],
    [{ start: 1.5, end: 4.0 }, { start: 4.6, end: 7.1 }],
    10.2,
  );
  assert.equal(tsGood.boundsOk, true);
  assert.ok(tsGood.score > 90);

  const tsOver = computeTimestampMae([{ start: 0, end: 303 }], [{ start: 0, end: 183 }], 183.24);
  assert.equal(tsOver.boundsOk, false);
  assert.ok(tsOver.score < 30);

  const cleanKo = computeForeignContaminationRate('네, 오늘 스크럼 회의를 시작하겠습니다.', 'ko');
  assert.equal(cleanKo.cleanScore, 100);
  const dirtyKo = computeForeignContaminationRate('藤原君 que tenemos nosotros 오늘 회의', 'ko');
  assert.ok(dirtyKo.rate > 0.2 && dirtyKo.markers.includes('que tenemos'));
  assert.equal(computeHallucinationF1([{ expectedDrop: true, actualDrop: true }, { expectedDrop: true, actualDrop: false }]).recall, 0.5);
  assert.equal(computeWeightedScore([{ weight: 0.5, score: 100 }, { weight: 0.5, score: 80 }]), 90);
});

test('compareAgainstBaseline schema v2 enforces CI Gate pass AND capability floors/maxDrop', () => {
  const baseline = {
    schemaVersion: 2,
    capability: {
      overallScore: 80,
      overallMinScore: 75,
      overallMaxDrop: 2.0,
      dimensions: {
        acoustic_headroom: { score: 82, minScore: 77, maxDrop: 2.5 },
        unseen_hygiene_holdout: { score: 78, minScore: 73, maxDrop: 2.5 },
      },
    },
  };
  const ok = compareAgainstBaseline({
    ciGate: { passed: true, checks: [{ id: 'a', name: 'A', passed: true }] },
    capability: {
      overallScore: 80,
      dimensions: [
        { id: 'acoustic_headroom', name: 'Acoustic', score: 82, weight: 0.5 },
        { id: 'unseen_hygiene_holdout', name: 'Holdout', score: 78, weight: 0.5 },
      ],
    },
  }, baseline);
  assert.equal(ok.passed, true);
  assert.equal(ok.dimensions.acoustic_headroom.headroom, 18);

  const gateFail = compareAgainstBaseline({
    ciGate: { passed: false, checks: [{ id: 'x', name: 'DSP Gate', passed: false }] },
    capability: {
      overallScore: 85,
      dimensions: [
        { id: 'acoustic_headroom', name: 'Acoustic', score: 85, weight: 0.5 },
        { id: 'unseen_hygiene_holdout', name: 'Holdout', score: 85, weight: 0.5 },
      ],
    },
  }, baseline);
  assert.equal(gateFail.passed, false);
  assert.ok(gateFail.regressions.some(r => r.id === 'ciGate'));

  const capDrop = compareAgainstBaseline({
    ciGate: { passed: true, checks: [] },
    capability: {
      overallScore: 77,
      dimensions: [
        { id: 'acoustic_headroom', name: 'Acoustic', score: 79, weight: 0.5 },
        { id: 'unseen_hygiene_holdout', name: 'Holdout', score: 75, weight: 0.5 },
      ],
    },
  }, baseline);
  assert.equal(capDrop.passed, false);
  assert.ok(capDrop.regressions.some(r => r.id === 'unseen_hygiene_holdout'));
  assert.ok(capDrop.regressions.some(r => r.id === 'overall'));
});

test('cases include 28 regression + 24 unseen holdout cases and gold TRACK_REFERENCES', () => {
  assert.equal(HALLUCINATION_CASES.length, 28);
  assert.equal(HOLDOUT_HYGIENE_CASES.length, 24);
  assert.equal(BLIP_CASES.length, 2);
  assert.equal(TIMESTAMP_CASES.length, 4);
  assert.ok(Object.keys(TRACK_REFERENCES).length >= 9);

  const tracks = discoverLiveTracks(ROOT_DIR);
  const ms = tracks.find(t => t.id === 'scrum-261223-multispeaker');
  assert.ok(ms);
  assert.equal(ms.expectedSpeakers, 3);
  assert.equal(ms.turns.length, 3);
  assert.ok(ms.referenceTranslation.length > 10);
  assert.ok(ms.keyFacts.length >= 2);
});

test('live-eval evaluators score live streaming, offline 2-stage, translation judge, and 3-level summary fact recall', async () => {
  const track = discoverLiveTracks(ROOT_DIR).find(t => t.id === 'scrum-261223-multispeaker');

  class MockLiveSocket extends EventEmitter {
    constructor() { super(); this.readyState = 1; this.bufferedAmount = 0; queueMicrotask(() => this.emit('open')); }
    send(raw) {
      if (typeof raw !== 'string') return;
      const msg = JSON.parse(raw);
      if (msg.setup) queueMicrotask(() => this.emit('message', JSON.stringify({ setupComplete: {} })));
      if (msg.realtimeInput?.audioStreamEnd) {
        queueMicrotask(() => this.emit('message', JSON.stringify({
          serverContent: { inputTranscription: { text: '예시가 적혀져 있어 가지고', finished: true } },
        })));
      }
    }
    close() { this.readyState = 3; this.emit('close'); }
    terminate() { this.readyState = 3; this.emit('close'); }
  }

  const streamRes = await evaluateLiveStreamTrack({
    track,
    key: 'mock-key',
    target: 'en',
    pace: Infinity,
    waitAfterStopMs: 80,
    WebSocketImpl: MockLiveSocket,
    fetchImpl: async () => new Response('data: {"candidates":[{"content":{"parts":[{"text":"Because an example is written down."}]},"finishReason":"STOP"}]}\n\ndata: [DONE]\n\n', {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    }),
  });
  assert.equal(streamRes.skipped, false);
  assert.ok(streamRes.streamScore > 40);

  const offlineRes = await evaluateOfflineTrack({
    track,
    key: 'mock-key',
    target: 'en',
    fetchImpl: async (_url, opts) => {
      const body = JSON.parse(opts.body);
      const isStage1 = Boolean(body.contents[0].parts.some(p => p.inlineData));
      const payload = isStage1
        ? { segments: [
          { start: '00:01.6', end: '00:03.9', speaker: 0, language: 'ko', text: '예시가 적혀져 있어 가지고' },
          { start: '00:04.7', end: '00:07.0', speaker: 1, language: 'ko', text: '지금 프로젝트를 진행하면서' },
          { start: '00:07.8', end: '00:10.0', speaker: 2, language: 'ko', text: '어 저는 솔직히 말씀드리면' },
        ] }
        : { translations: [
          { id: 'seg-off-1', translation: 'Because an example is written down.' },
          { id: 'seg-off-2', translation: 'While working on the current project.' },
          { id: 'seg-off-3', translation: 'Um, to be honest with you.' },
        ] };
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(payload) }] } }] }));
    },
  });
  assert.equal(offlineRes.cer, 0);
  assert.equal(offlineRes.diarizationScore, 100);

  const transRes = await evaluateTranslationQuality({
    segments: offlineRes.segments,
    track,
    source: 'ko',
    target: 'en',
    key: 'mock-key',
    useJudge: true,
    fetchImpl: async () => new Response(JSON.stringify({
      candidates: [{ content: { parts: [{ text: JSON.stringify({ adequacy: 9, fluency: 8, terminology: 9, noHallucination: 10, note: 'accurate' }) }] } }],
    })),
  });
  assert.ok(transRes.score > 85 && transRes.judgeScore === 90);

  const sumRes = await evaluateSummaryQuality({
    segments: offlineRes.segments,
    track,
    source: 'ko',
    target: 'en',
    key: 'mock-key',
    useJudge: true,
    fetchImpl: async (_url, opts) => {
      const sys = JSON.parse(opts.body).systemInstruction.parts[0].text;
      if (/fact-checker/i.test(sys)) {
        return new Response(JSON.stringify({
          candidates: [{ content: { parts: [{ text: JSON.stringify({ briefFactsHit: 2, standardFactsHit: 3, detailedFactsHit: 3, hallucinatedClaims: 0, note: 'grounded' }) }] } }],
        }));
      }
      return new Response(JSON.stringify({
        candidates: [{ content: { parts: [{ text: JSON.stringify({ title: 'Scrum', overview: 'Detailed scrum overview text.', sections: [], keyPoints: ['Fact 1'], actionItems: [], openQuestions: [] }) }] } }],
      }));
    },
  });
  assert.equal(sumRes.summaryStatus, 'ready');
  assert.equal(sumRes.factRecallScore, 100);
  assert.equal(sumRes.groundingScore, 100);

  const combined = await evaluateLiveTrack({
    track,
    key: 'mock-key',
    target: 'en',
    liveMode: 'offline',
    useJudge: false,
    fetchImpl: async (_url, opts) => {
      const body = JSON.parse(opts.body);
      if (body.contents[0].parts.some(p => p.inlineData)) {
        return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify({ segments: [{ start: '00:01.6', end: '00:03.9', speaker: 0, language: 'ko', text: '예시가 적혀져 있어 가지고' }] }) }] } }] }));
      }
      if (/interpreter/i.test(body.systemInstruction.parts[0].text)) {
        return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify({ translations: [{ id: 'seg-off-1', translation: 'Because an example is written down.' }] }) }] } }] }));
      }
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify({ title: 'S', overview: 'Example written down on project.', sections: [], keyPoints: ['example'], actionItems: [], openQuestions: [] }) }] } }] }));
    },
  });
  assert.ok(combined.trackScore > 0 && combined.trackScore <= 100);
});
