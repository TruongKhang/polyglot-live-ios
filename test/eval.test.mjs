import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  computeCer,
  scoreCer,
  computeForeignContaminationRate,
  computeHallucinationF1,
  computeWeightedScore,
  compareAgainstBaseline,
} from '../eval/scoring.mjs';
import { HALLUCINATION_CASES, BLIP_CASES, TIMESTAMP_CASES, discoverLiveTracks } from '../eval/cases.mjs';
import { evaluateLiveTrack } from '../eval/live-eval.mjs';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('eval scoring computes CER, foreign contamination, F1, and weighted scores accurately', () => {
  assert.equal(computeCer('안녕하세요!', '안녕하세요'), 0);
  assert.equal(scoreCer(0), 100);
  assert.ok(computeCer('안녕하세', '안녕하세요') > 0 && computeCer('안녕하세', '안녕하세요') < 0.3);

  const cleanKo = computeForeignContaminationRate('네, 오늘 스크럼 회의를 시작하겠습니다.', 'ko');
  assert.equal(cleanKo.rate, 0);
  assert.equal(cleanKo.cleanScore, 100);

  const dirtyKo = computeForeignContaminationRate('藤原君 que tenemos nosotros 오늘 회의', 'ko');
  assert.ok(dirtyKo.rate > 0.2);
  assert.ok(dirtyKo.cleanScore < 80);
  assert.ok(dirtyKo.markers.includes('que tenemos'));

  const f1 = computeHallucinationF1([
    { expectedDrop: true, actualDrop: true },
    { expectedDrop: true, actualDrop: false },
    { expectedDrop: false, actualDrop: false, actualKept: true },
  ]);
  assert.equal(f1.precision, 1);
  assert.equal(f1.recall, 0.5);

  const overall = computeWeightedScore([
    { weight: 0.5, score: 100 },
    { weight: 0.5, score: 80 },
  ]);
  assert.equal(overall, 90);
});

test('compareAgainstBaseline detects floor violations and maxDrop regressions', () => {
  const baseline = {
    overallScore: 100,
    overallMinScore: 95,
    overallMaxDrop: 1.5,
    dimensions: {
      a: { score: 100, minScore: 95, maxDrop: 2.0 },
      b: { score: 98, minScore: 90, maxDrop: 2.0 },
    },
  };
  const ok = compareAgainstBaseline({
    overallScore: 99,
    dimensions: [
      { id: 'a', name: 'Dim A', score: 98, passed: true },
      { id: 'b', name: 'Dim B', score: 98, passed: true },
    ],
  }, baseline);
  assert.equal(ok.passed, true);
  assert.equal(ok.regressions.length, 0);

  const reg = compareAgainstBaseline({
    overallScore: 95,
    dimensions: [
      { id: 'a', name: 'Dim A', score: 94, passed: true },
      { id: 'b', name: 'Dim B', score: 95, passed: true },
    ],
  }, baseline);
  assert.equal(reg.passed, false);
  assert.ok(reg.regressions.some(r => r.id === 'a' && r.reasons.some(msg => /floor/.test(msg))));
  assert.ok(reg.regressions.some(r => r.id === 'b' && r.reasons.some(msg => /maxDrop/.test(msg))));
  assert.ok(reg.regressions.some(r => r.id === 'overall'));
});

test('eval cases cover 28 hallucination benchmarks and discover portable Scrum tracks', () => {
  assert.equal(HALLUCINATION_CASES.length, 28);
  assert.equal(BLIP_CASES.length, 2);
  assert.equal(TIMESTAMP_CASES.length, 4);

  const tracks = discoverLiveTracks(ROOT_DIR);
  const ids = tracks.map(t => t.id);
  assert.ok(ids.includes('scrum-261223-farfield'));
  assert.ok(ids.includes('scrum-261223-multispeaker'));
  const ms = tracks.find(t => t.id === 'scrum-261223-multispeaker');
  assert.equal(ms.expectedSpeakers, 3);
  assert.ok(ms.groundTruth.includes('예시가'));
});

test('evaluateLiveTrack scores 2-stage offline ASR, purity, diarization, timestamps, intro rejection, translation, and summary', async () => {
  const track = discoverLiveTracks(ROOT_DIR).find(t => t.id === 'scrum-261223-multispeaker');
  let callCount = 0;
  const mockFetch = async () => {
    callCount++;
    if (callCount === 1) {
      return new Response(JSON.stringify({
        candidates: [{ content: { parts: [{ text: JSON.stringify({ segments: [
          { start: '00:01.6', end: '00:03.9', speaker: 0, language: 'ko', text: '예시가 적혀져 있어 가지고' },
          { start: '00:04.7', end: '00:07.0', speaker: 1, language: 'ko', text: '지금 프로젝트를 진행하면서' },
          { start: '00:07.8', end: '00:10.0', speaker: 2, language: 'ko', text: '어 저는 솔직히 말씀드리면' },
        ] }) }] } }],
      }));
    }
    if (callCount === 2) {
      return new Response(JSON.stringify({
        candidates: [{ content: { parts: [{ text: JSON.stringify({ translations: [
          { id: 'seg-off-1', translation: 'Because an example is written down' },
          { id: 'seg-off-2', translation: 'While working on the current project' },
          { id: 'seg-off-3', translation: 'Um, to be honest with you' },
        ] }) }] } }],
      }));
    }
    return new Response(JSON.stringify({
      candidates: [{ content: { parts: [{ text: JSON.stringify({
        title: 'Scrum Engineering Sync',
        overview: 'Three speakers shared brief project remarks.',
        sections: [],
        keyPoints: ['Example documented', 'Ongoing project'],
        actionItems: [],
        openQuestions: [],
      }) }] } }],
    }));
  };

  const res = await evaluateLiveTrack({
    track,
    key: 'mock-key',
    target: 'en',
    fetchImpl: mockFetch,
  });
  assert.equal(callCount, 3);
  assert.equal(res.cer, 0);
  assert.equal(res.purityScore, 100);
  assert.equal(res.detectedSpeakers, 3);
  assert.equal(res.diarizationScore, 100);
  assert.equal(res.timestampScore, 100);
  assert.equal(res.introRejectionScore, 100);
  assert.equal(res.translationScore, 100);
  assert.equal(res.summaryStatus, 'ready');
  assert.equal(res.trackScore, 100);
});
