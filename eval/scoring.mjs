export function normForCer(str = '') {
  return String(str || '')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '');
}

export function levenshtein(a, b) {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = new Uint32Array(n + 1);
  let curr = new Uint32Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      const del = prev[j] + 1;
      const ins = curr[j - 1] + 1;
      const sub = prev[j - 1] + cost;
      curr[j] = del < ins ? (del < sub ? del : sub) : (ins < sub ? ins : sub);
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[n];
}

export function computeCer(hypothesis, reference) {
  const h = normForCer(hypothesis);
  const r = normForCer(reference);
  if (!r.length) return 0;
  return Number((levenshtein(h, r) / r.length).toFixed(4));
}

export function scoreCer(cer) {
  const safe = Number.isFinite(cer) ? Math.max(0, cer) : 1;
  return Number((Math.max(0, Math.min(1, 1 - Math.min(1, safe))) * 100).toFixed(2));
}

export function scoreLinear(value, lowBad, highGood) {
  if (!Number.isFinite(value) || !Number.isFinite(lowBad) || !Number.isFinite(highGood) || lowBad === highGood) {
    return 0;
  }
  const t = (value - lowBad) / (highGood - lowBad);
  return Number((Math.max(0, Math.min(1, t)) * 100).toFixed(2));
}

export function computeCharNgramF1(hypothesis, reference, n = 4) {
  const h = String(hypothesis || '').toLowerCase().replace(/\s+/g, ' ').trim();
  const r = String(reference || '').toLowerCase().replace(/\s+/g, ' ').trim();
  if (!r.length) return h.length ? 100 : 0;
  if (!h.length) return 0;
  const maxN = Math.max(1, Math.min(n, Math.min(h.length, r.length)));
  let totalF = 0;
  for (let k = 1; k <= maxN; k++) {
    const hCounts = new Map();
    const rCounts = new Map();
    for (let i = 0; i <= h.length - k; i++) {
      const g = h.slice(i, i + k);
      hCounts.set(g, (hCounts.get(g) || 0) + 1);
    }
    for (let i = 0; i <= r.length - k; i++) {
      const g = r.slice(i, i + k);
      rCounts.set(g, (rCounts.get(g) || 0) + 1);
    }
    let overlap = 0;
    for (const [g, count] of hCounts.entries()) {
      const rc = rCounts.get(g) || 0;
      if (rc > 0) overlap += Math.min(count, rc);
    }
    const hTotal = Math.max(1, h.length - k + 1);
    const rTotal = Math.max(1, r.length - k + 1);
    const prec = overlap / hTotal;
    const rec = overlap / rTotal;
    totalF += (prec + rec > 0) ? (2 * prec * rec) / (prec + rec) : 0;
  }
  return Number(((totalF / maxN) * 100).toFixed(2));
}

export function computeTermRecall(text, keyTerms) {
  if (!Array.isArray(keyTerms) || !keyTerms.length) return 100;
  const haystack = String(text || '').toLowerCase();
  if (!haystack.trim()) return 0;
  let hits = 0;
  for (const term of keyTerms) {
    const needle = String(term || '').toLowerCase().trim();
    if (!needle) continue;
    const stem = needle.length >= 6 && needle.endsWith('s') ? needle.slice(0, -1) : needle;
    if (haystack.includes(needle) || haystack.includes(stem)) hits++;
  }
  return Number(((hits / keyTerms.length) * 100).toFixed(2));
}

export function countPrefixChurn(prevText, nextText) {
  if (!prevText || !nextText) return 0;
  if (/^(Waiting|Translating|Translation unavailable)/i.test(prevText)) return 0;
  if (/^(Waiting|Translating|Translation unavailable)/i.test(nextText)) return 0;
  const p = String(prevText).trim().split(/\s+/).filter(Boolean);
  const n = String(nextText).trim().split(/\s+/).filter(Boolean);
  if (p.length < 3 || n.length < 3) return 0;
  const compareLen = Math.min(p.length - 2, n.length);
  for (let i = 0; i < compareLen; i++) {
    if (p[i] !== n[i]) return 1;
  }
  return 0;
}

export function computeDiarizationTurnF1(predictedSegments, referenceTurns, toleranceSec = 2.0) {
  const segs = Array.isArray(predictedSegments) ? predictedSegments : [];
  const turns = Array.isArray(referenceTurns) ? referenceTurns : [];
  const predSpeakers = new Set(segs.map(s => s.speaker).filter(s => Number.isInteger(s)));
  const detectedSpeakers = predSpeakers.size || (segs.length > 0 ? 1 : 0);
  const refSpeakers = new Set(turns.map(t => t.speaker).filter(Boolean));
  const expectedSpeakers = refSpeakers.size || 1;

  if (turns.length === 0) {
    return { turnF1: 100, precision: 100, recall: 100, detectedSpeakers, expectedSpeakers, score: 100 };
  }
  if (expectedSpeakers <= 1) {
    const score = detectedSpeakers <= 1 ? 100 : detectedSpeakers === 2 ? 80 : Math.max(0, 100 - (detectedSpeakers - 1) * 25);
    return { turnF1: score, precision: score, recall: 100, detectedSpeakers, expectedSpeakers, score: Number(score.toFixed(2)) };
  }

  const refBounds = [];
  for (let i = 1; i < turns.length; i++) {
    if (turns[i].speaker !== turns[i - 1].speaker) refBounds.push(Number(turns[i].start) || 0);
  }
  const predBounds = [];
  for (let i = 1; i < segs.length; i++) {
    const prevSpk = Number.isInteger(segs[i - 1].speaker) ? segs[i - 1].speaker : null;
    const currSpk = Number.isInteger(segs[i].speaker) ? segs[i].speaker : null;
    if (prevSpk !== null && currSpk !== null && currSpk !== prevSpk) {
      predBounds.push(Number(segs[i].start) || 0);
    }
  }

  let matched = 0;
  const usedRef = new Set();
  for (const pb of predBounds) {
    let bestIdx = -1;
    let bestDist = Infinity;
    for (let j = 0; j < refBounds.length; j++) {
      if (usedRef.has(j)) continue;
      const dist = Math.abs(pb - refBounds[j]);
      if (dist <= toleranceSec && dist < bestDist) {
        bestDist = dist;
        bestIdx = j;
      }
    }
    if (bestIdx !== -1) {
      usedRef.add(bestIdx);
      matched++;
    }
  }
  const prec = predBounds.length > 0 ? matched / predBounds.length : 0;
  const rec = refBounds.length > 0 ? matched / refBounds.length : 0;
  const turnF1 = (prec + rec > 0) ? ((2 * prec * rec) / (prec + rec)) * 100 : 0;
  const countRatio = Math.min(detectedSpeakers, expectedSpeakers) / Math.max(detectedSpeakers, expectedSpeakers, 1);
  const score = Number((0.6 * turnF1 + 0.4 * countRatio * 100).toFixed(2));
  return {
    turnF1: Number(turnF1.toFixed(2)),
    precision: Number((prec * 100).toFixed(2)),
    recall: Number((rec * 100).toFixed(2)),
    detectedSpeakers,
    expectedSpeakers,
    score,
  };
}

export function computeTimestampMae(predictedSegments, referenceTurns, durationSec = 0) {
  const segs = Array.isArray(predictedSegments) ? predictedSegments : [];
  if (!segs.length) return { maeSec: 0, monotonicOk: false, boundsOk: false, score: 0 };

  let monotonicOk = true;
  let prevStart = -0.01;
  let maxEnd = 0;
  for (const seg of segs) {
    const st = Number(seg.start) || 0;
    const en = Number(seg.end) || 0;
    if (st < prevStart - 0.5 || en < st) monotonicOk = false;
    prevStart = Math.max(prevStart, st);
    maxEnd = Math.max(maxEnd, en);
  }
  const boundsOk = !(durationSec >= 5 && maxEnd > durationSec + 1.5);

  const turns = Array.isArray(referenceTurns) ? referenceTurns : [];
  let maeSec = 0;
  if (turns.length > 0) {
    const firstErr = Math.abs((Number(segs[0].start) || 0) - (Number(turns[0].start) || 0));
    const lastErr = Math.abs((Number(segs.at(-1).end) || 0) - (Number(turns.at(-1).end) || 0));
    const errs = [firstErr, lastErr];
    for (const seg of segs) {
      let best = Infinity;
      for (const turn of turns) {
        best = Math.min(best, Math.abs((Number(seg.start) || 0) - (Number(turn.start) || 0)));
      }
      if (Number.isFinite(best)) errs.push(best);
    }
    maeSec = Number((errs.reduce((a, b) => a + b, 0) / errs.length).toFixed(2));
  }

  let score = scoreLinear(maeSec, 6.0, 0.3);
  if (!monotonicOk) score = Math.max(0, score - 35);
  if (!boundsOk) score = Math.max(0, score - 40);
  return { maeSec, monotonicOk, boundsOk, score: Number(score.toFixed(2)) };
}

const DISALLOWED_KO_SCRIPT_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\u0e00-\u0e7f\u0400-\u04ff\u0900-\u097f\u0600-\u06ff\u0370-\u03ff\u1e00-\u1eff\u0102-\u0103\u0110-\u0111\u0128-\u0129\u0168-\u0169\u01a0-\u01a1\u01af-\u01b0]/g;
const KO_HALLUCINATION_PHRASES = [
  'que tenemos',
  'o sea',
  'guarda, insomma',
  'bismillah',
  'attends, attends',
  'ni me acuerdo',
];

export function computeForeignContaminationRate(text, source = 'ko') {
  const raw = String(text || '').trim();
  if (!raw || source === 'auto') {
    return { rate: 0, foreignChars: 0, totalChars: 0, cleanScore: 100, markers: [] };
  }
  const letters = raw.replace(/[\s\p{P}\p{S}\d]+/gu, '');
  const totalChars = letters.length;
  if (!totalChars) {
    return { rate: 0, foreignChars: 0, totalChars: 0, cleanScore: 100, markers: [] };
  }
  let foreignChars = 0;
  const markers = [];
  if (source === 'ko') {
    const matches = letters.match(DISALLOWED_KO_SCRIPT_RE);
    foreignChars = matches ? matches.length : 0;
    const lower = raw.toLowerCase();
    for (const phrase of KO_HALLUCINATION_PHRASES) {
      if (lower.includes(phrase)) {
        markers.push(phrase);
        foreignChars += Math.min(totalChars, phrase.replace(/\s+/g, '').length);
      }
    }
  }
  const rate = Number(Math.min(1, foreignChars / totalChars).toFixed(4));
  const cleanScore = Number(((1 - rate) * 100).toFixed(2));
  return { rate, foreignChars, totalChars, cleanScore, markers };
}

export function computeHallucinationF1(outcomes) {
  if (!Array.isArray(outcomes) || !outcomes.length) {
    return { precision: 0, recall: 0, f1: 0, passed: 0, total: 0, score: 0 };
  }
  let tp = 0;
  let fp = 0;
  let fn = 0;
  let passed = 0;
  for (const item of outcomes) {
    if (item.expectedDrop) {
      if (item.actualDrop) { tp++; passed++; }
      else fn++;
    } else if (item.actualDrop) {
      fp++;
    } else if (item.expectedCleanKeep === false || item.actualKept !== false) {
      passed++;
    }
  }
  const precision = tp + fp > 0 ? tp / (tp + fp) : 1;
  const recall = tp + fn > 0 ? tp / (tp + fn) : 1;
  const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;
  return {
    precision: Number(precision.toFixed(4)),
    recall: Number(recall.toFixed(4)),
    f1: Number(f1.toFixed(4)),
    passed,
    total: outcomes.length,
    score: Number((f1 * 100).toFixed(2)),
  };
}

export function computeWeightedScore(dimensions) {
  if (!Array.isArray(dimensions) || !dimensions.length) return 0;
  let weightedSum = 0;
  let totalWeight = 0;
  for (const dim of dimensions) {
    const w = Number(dim.weight) || 0;
    const s = Number.isFinite(dim.score) ? Math.max(0, Math.min(100, dim.score)) : 0;
    if (w <= 0) continue;
    weightedSum += s * w;
    totalWeight += w;
  }
  if (totalWeight <= 0) return 0;
  return Number((weightedSum / totalWeight).toFixed(2));
}

export function compareAgainstBaseline(report, baseline, options = {}) {
  const strict = Boolean(options?.strict);
  if (report?.capability && Array.isArray(report.capability.dimensions)) {
    const dimComparisons = {};
    const regressions = [];
    const improvements = [];
    const baseCap = baseline?.capability || {};
    const baseDims = baseCap.dimensions || {};

    if (report.ciGate && !report.ciGate.passed) {
      const failedNames = (report.ciGate.checks || []).filter(c => !c.passed).map(c => c.name);
      regressions.push({
        id: 'ciGate',
        name: 'CI Regression Gate',
        score: null,
        baseScore: null,
        delta: null,
        reasons: [`failed checks: ${failedNames.join(', ')}`],
      });
    }

    const reportDimIds = new Set();
    for (const dim of report.capability.dimensions) {
      reportDimIds.add(dim.id);
      const base = baseDims[dim.id];
      const baseScore = Number.isFinite(base?.score) ? base.score : null;
      const effectiveMinScore = (strict && baseScore !== null)
        ? baseScore
        : (Number.isFinite(base?.minScore) ? base.minScore : 0);
      const effectiveMaxDrop = strict
        ? 0
        : (Number.isFinite(base?.maxDrop) ? base.maxDrop : 2.5);
      const delta = baseScore !== null ? Number((dim.score - baseScore).toFixed(2)) : null;
      const drop = baseScore !== null ? Number((baseScore - dim.score).toFixed(4)) : 0;
      const headroom = Number((100 - dim.score).toFixed(2));
      const belowFloor = baseScore !== null && dim.score < effectiveMinScore;
      const droppedTooMuch = baseScore !== null && drop > effectiveMaxDrop;
      const failed = belowFloor || droppedTooMuch;

      const reasons = [];
      if (strict && failed) {
        reasons.push(`score ${dim.score.toFixed(2)} < baseline ${baseScore.toFixed(2)} (strict no-regression)`);
      } else {
        if (belowFloor) reasons.push(`score ${dim.score.toFixed(2)} < floor ${effectiveMinScore}`);
        if (droppedTooMuch) reasons.push(`dropped ${(baseScore - dim.score).toFixed(2)} > maxDrop ${effectiveMaxDrop}`);
      }

      dimComparisons[dim.id] = {
        baseScore,
        minScore: effectiveMinScore,
        maxDrop: effectiveMaxDrop,
        delta,
        headroom,
        belowFloor,
        droppedTooMuch,
        failed,
        reasons,
      };
      if (failed) regressions.push({ id: dim.id, name: dim.name, score: dim.score, baseScore, delta, reasons });
      else if (delta !== null && delta > 0) improvements.push({ id: dim.id, name: dim.name, score: dim.score, baseScore, delta });
    }

    for (const [baseDimId, baseDim] of Object.entries(baseDims)) {
      if (!reportDimIds.has(baseDimId)) {
        regressions.push({
          id: baseDimId,
          name: baseDim?.name || baseDimId,
          score: null,
          baseScore: Number.isFinite(baseDim?.score) ? baseDim.score : null,
          delta: null,
          reasons: ['missing baseline dimension in eval report'],
        });
      }
    }

    const baseOverall = Number.isFinite(baseCap.overallScore) ? baseCap.overallScore : null;
    const rawOverallMinScore = Number.isFinite(baseCap.overallMinScore) ? baseCap.overallMinScore : 0;
    const rawOverallMaxDrop = Number.isFinite(baseCap.overallMaxDrop) ? baseCap.overallMaxDrop : 2.0;
    const effectiveOverallMin = (strict && baseOverall !== null) ? baseOverall : rawOverallMinScore;
    const effectiveOverallMaxDrop = strict ? 0 : rawOverallMaxDrop;
    const overallDelta = baseOverall !== null ? Number((report.capability.overallScore - baseOverall).toFixed(2)) : null;
    const overallDrop = baseOverall !== null ? Number((baseOverall - report.capability.overallScore).toFixed(4)) : 0;
    const overallBelowFloor = baseOverall !== null && report.capability.overallScore < effectiveOverallMin;
    const overallDroppedTooMuch = baseOverall !== null && overallDrop > effectiveOverallMaxDrop;
    if (overallBelowFloor || overallDroppedTooMuch) {
      const reason = strict
        ? `overall ${report.capability.overallScore.toFixed(2)} < baseline ${baseOverall.toFixed(2)} (strict no-regression)`
        : overallBelowFloor
          ? `overall ${report.capability.overallScore.toFixed(2)} < floor ${effectiveOverallMin}`
          : `overall dropped ${(baseOverall - report.capability.overallScore).toFixed(2)} > maxDrop ${effectiveOverallMaxDrop}`;
      regressions.push({
        id: 'overall',
        name: 'Overall Capability Score',
        score: report.capability.overallScore,
        baseScore: baseOverall,
        delta: overallDelta,
        reasons: [reason],
      });
    }

    return {
      schemaVersion: 2,
      strict,
      passed: regressions.length === 0 && (report.ciGate ? report.ciGate.passed : true),
      baseOverall,
      overallMinScore: effectiveOverallMin,
      overallMaxDrop: effectiveOverallMaxDrop,
      overallDelta,
      regressions,
      improvements,
      dimensions: dimComparisons,
    };
  }

  const dimComparisons = {};
  const regressions = [];
  const improvements = [];
  const baseDims = baseline?.dimensions || {};

  for (const dim of report.dimensions || []) {
    const base = baseDims[dim.id];
    const baseScore = Number.isFinite(base?.score) ? base.score : null;
    const minScore = Number.isFinite(base?.minScore) ? base.minScore : 90;
    const maxDrop = Number.isFinite(base?.maxDrop) ? base.maxDrop : 2.0;
    const delta = baseScore !== null ? Number((dim.score - baseScore).toFixed(2)) : null;
    const belowFloor = dim.score < minScore;
    const droppedTooMuch = baseScore !== null && (baseScore - dim.score) > maxDrop;
    const failed = !dim.passed || belowFloor || droppedTooMuch;

    const reasons = [];
    if (!dim.passed) reasons.push('checks failed');
    if (belowFloor) reasons.push(`score ${dim.score.toFixed(2)} < floor ${minScore}`);
    if (droppedTooMuch) reasons.push(`dropped ${(baseScore - dim.score).toFixed(2)} > maxDrop ${maxDrop}`);

    dimComparisons[dim.id] = { baseScore, minScore, maxDrop, delta, belowFloor, droppedTooMuch, failed, reasons };
    if (failed) regressions.push({ id: dim.id, name: dim.name, score: dim.score, baseScore, delta, reasons });
    else if (delta !== null && delta > 0) improvements.push({ id: dim.id, name: dim.name, score: dim.score, baseScore, delta });
  }

  const baseOverall = Number.isFinite(baseline?.overallScore) ? baseline.overallScore : null;
  const overallMinScore = Number.isFinite(baseline?.overallMinScore) ? baseline.overallMinScore : 92;
  const overallMaxDrop = Number.isFinite(baseline?.overallMaxDrop) ? baseline.overallMaxDrop : 1.0;
  const overallDelta = baseOverall !== null ? Number((report.overallScore - baseOverall).toFixed(2)) : null;
  if (report.overallScore < overallMinScore) {
    regressions.push({ id: 'overall', name: 'Overall Polyglot Score', score: report.overallScore, baseScore: baseOverall, delta: overallDelta, reasons: [`overall ${report.overallScore.toFixed(2)} < floor ${overallMinScore}`] });
  } else if (baseOverall !== null && (baseOverall - report.overallScore) > overallMaxDrop) {
    regressions.push({ id: 'overall', name: 'Overall Polyglot Score', score: report.overallScore, baseScore: baseOverall, delta: overallDelta, reasons: [`overall dropped ${(baseOverall - report.overallScore).toFixed(2)} > maxDrop ${overallMaxDrop}`] });
  }

  return {
    passed: regressions.length === 0 && (report.dimensions || []).every(d => d.passed),
    baseOverall,
    overallMinScore,
    overallMaxDrop,
    overallDelta,
    regressions,
    improvements,
    dimensions: dimComparisons,
  };
}

export function validateBaselineRatchet(report, prBaseline, baseBaseline) {
  const issues = [];
  if (prBaseline?.schemaVersion !== 2 || !prBaseline?.capability || typeof prBaseline.capability !== 'object') {
    issues.push('eval/baseline.json must use schemaVersion 2 with a capability object');
    return { passed: false, issues };
  }

  const baseCap = baseBaseline?.capability || {};
  const prCap = prBaseline.capability;
  const actualCap = report?.capability || {};

  if (!Number.isFinite(prCap.overallScore)) {
    issues.push('eval/baseline.json missing numeric capability.overallScore');
  } else {
    if (Number.isFinite(baseCap.overallScore) && prCap.overallScore < baseCap.overallScore) {
      issues.push(`eval/baseline.json lowered overallScore (${prCap.overallScore} < base ${baseCap.overallScore})`);
    }
    if (Number.isFinite(actualCap.overallScore) && prCap.overallScore > actualCap.overallScore) {
      issues.push(`eval/baseline.json overallScore (${prCap.overallScore}) exceeds measured score (${actualCap.overallScore})`);
    }
  }
  if (Number.isFinite(baseCap.overallMaxDrop) && Number.isFinite(prCap.overallMaxDrop) && prCap.overallMaxDrop > baseCap.overallMaxDrop) {
    issues.push(`eval/baseline.json loosened overallMaxDrop (${prCap.overallMaxDrop} > base ${baseCap.overallMaxDrop})`);
  }

  const prDims = prCap.dimensions || {};
  const baseDims = baseCap.dimensions || {};
  const actualById = new Map((actualCap.dimensions || []).map(d => [d.id, d]));

  for (const [id, baseDim] of Object.entries(baseDims)) {
    const prDim = prDims[id];
    if (!prDim || !Number.isFinite(prDim.score)) {
      issues.push(`eval/baseline.json removed required dimension "${id}"`);
      continue;
    }
    if (Number.isFinite(baseDim?.score) && prDim.score < baseDim.score) {
      issues.push(`eval/baseline.json lowered "${id}" (${prDim.score} < base ${baseDim.score})`);
    }
    if (Number.isFinite(baseDim?.maxDrop) && Number.isFinite(prDim.maxDrop) && prDim.maxDrop > baseDim.maxDrop) {
      issues.push(`eval/baseline.json loosened "${id}" maxDrop (${prDim.maxDrop} > base ${baseDim.maxDrop})`);
    }
  }

  for (const [id, prDim] of Object.entries(prDims)) {
    const actualDim = actualById.get(id);
    if (actualDim && Number.isFinite(prDim?.score) && prDim.score > actualDim.score) {
      issues.push(`eval/baseline.json "${id}" (${prDim.score}) exceeds measured score (${actualDim.score})`);
    }
  }

  return { passed: issues.length === 0, issues };
}

function formatDelta(delta) {
  if (delta === null || delta === undefined || !Number.isFinite(delta)) return '—';
  if (delta > 0) return `+${delta.toFixed(2)}`;
  if (delta < 0) return delta.toFixed(2);
  return '0.00';
}

export function formatConsoleTable(report, comparison = null) {
  const lines = [];
  const header = `Polyglot Live Evaluation — ${report.target.toUpperCase()} (${report.mode})`;
  lines.push(header);
  lines.push('='.repeat(header.length));
  if (comparison?.strict) lines.push('Policy: Strict no-regression (maxDrop = 0)');
  if (comparison?.baselineAudit) lines.push(`Baseline Integrity: ${comparison.baselineAudit.passed ? 'PASS' : 'FAIL'}`);

  if (report.ciGate && report.capability) {
    const gatePassCount = report.ciGate.checks.filter(c => c.passed).length;
    lines.push('');
    lines.push(`PART 1 — CI REGRESSION GATE: ${report.ciGate.passed ? 'PASS' : 'FAIL'} (${gatePassCount}/${report.ciGate.checks.length} suites)`);
    lines.push('-'.repeat(104));
    for (const chk of report.ciGate.checks) {
      lines.push(`  [${chk.passed ? 'PASS' : 'FAIL'}] ${chk.name.padEnd(28)} ${chk.summary || ''}`);
    }

    lines.push('');
    lines.push(`PART 2 — CAPABILITY BENCHMARK (continuous 0–100 with real headroom)`);
    lines.push('-'.repeat(104));
    lines.push(
      `${'Dimension'.padEnd(28)} ${'Wt'.padStart(5)} ${'Score'.padStart(7)} ${'Base'.padStart(7)} ${'Delta'.padStart(7)} ${'Headrm'.padStart(7)} ${'Status'.padStart(7)}  Summary`,
    );
    lines.push('-'.repeat(104));
    for (const dim of report.capability.dimensions) {
      const cmp = comparison?.dimensions?.[dim.id];
      const baseStr = cmp?.baseScore != null ? cmp.baseScore.toFixed(1) : '—';
      const deltaStr = cmp ? formatDelta(cmp.delta) : '—';
      const headroomStr = (100 - dim.score).toFixed(1);
      const status = (cmp ? !cmp.failed : true) ? 'OK' : 'REG!';
      const wtStr = `${Math.round(dim.weight * 100)}%`;
      lines.push(
        `${dim.name.padEnd(28)} ${wtStr.padStart(5)} ${dim.score.toFixed(1).padStart(7)} ${baseStr.padStart(7)} ${deltaStr.padStart(7)} ${headroomStr.padStart(7)} ${status.padStart(7)}  ${dim.summary || ''}`,
      );
    }
    lines.push('-'.repeat(104));
    const baseOverallStr = comparison?.baseOverall != null ? comparison.baseOverall.toFixed(1) : '—';
    const overallDeltaStr = comparison ? formatDelta(comparison.overallDelta) : '—';
    const overallHeadrm = (100 - report.capability.overallScore).toFixed(1);
    const overallStatus = comparison ? (comparison.passed ? 'PASS' : 'FAIL') : (report.passed ? 'PASS' : 'FAIL');
    lines.push(
      `${'CAPABILITY SCORE'.padEnd(28)} ${'100%'.padStart(5)} ${report.capability.overallScore.toFixed(1).padStart(7)} ${baseOverallStr.padStart(7)} ${overallDeltaStr.padStart(7)} ${overallHeadrm.padStart(7)} ${overallStatus.padStart(7)}  ${report.durationMs} ms`,
    );

    const holdout = report.capability.dimensions.find(d => d.id === 'unseen_hygiene_holdout');
    if (holdout?.metrics?.failedIds?.length) {
      lines.push(`  Holdout misses (${holdout.metrics.failedIds.length}): ${holdout.metrics.failedIds.join(', ')}`);
    }
  } else {
    lines.push(
      `${'Dimension'.padEnd(28)} ${'Wt'.padStart(5)} ${'Score'.padStart(7)} ${'Base'.padStart(7)} ${'Delta'.padStart(7)} ${'Status'.padStart(8)}  Summary`,
    );
    lines.push('-'.repeat(104));
    for (const dim of report.dimensions || []) {
      const cmp = comparison?.dimensions?.[dim.id];
      const baseStr = cmp?.baseScore != null ? cmp.baseScore.toFixed(1) : '—';
      const deltaStr = cmp ? formatDelta(cmp.delta) : '—';
      const status = (cmp ? !cmp.failed : dim.passed) ? 'PASS' : 'FAIL';
      lines.push(`${dim.name.padEnd(28)} ${`${Math.round(dim.weight * 100)}%`.padStart(5)} ${dim.score.toFixed(1).padStart(7)} ${baseStr.padStart(7)} ${deltaStr.padStart(7)} ${status.padStart(8)}  ${dim.summary || ''}`);
    }
  }

  if (report.live) {
    lines.push('');
    lines.push(`PART 3 — LIVE REAL-AUDIO AI CAPABILITY (${report.live.liveMode || 'offline'}) — Score: ${report.live.overallScore.toFixed(1)} | Avg CER: ${(report.live.avgCer * 100).toFixed(1)}% | Purity: ${report.live.avgPurity.toFixed(1)}% | RTF: ${report.live.avgRtf}x`);
    lines.push('-'.repeat(104));
    for (const dim of report.live.dimensions || []) {
      lines.push(`  ${dim.name.padEnd(28)} ${dim.score.toFixed(1).padStart(6)} / 100  (headroom ${(100 - dim.score).toFixed(1)})  ${dim.summary || ''}`);
    }
    lines.push('-'.repeat(104));
    for (const tr of report.live.tracks || []) {
      const cerStr = tr.cer !== null && tr.cer !== undefined ? `${(tr.cer * 100).toFixed(1)}%` : 'n/a';
      const liveCerStr = tr.liveCer !== null && tr.liveCer !== undefined ? `${(tr.liveCer * 100).toFixed(1)}%` : '—';
      lines.push(
        `  ${tr.id.padEnd(26)} score=${tr.trackScore.toFixed(1).padStart(5)}  offCER=${cerStr.padStart(6)}  liveCER=${liveCerStr.padStart(6)}  trans=${(tr.translationScore ?? 0).toFixed(0).padStart(3)}  sum=${(tr.summaryScore ?? 0).toFixed(0).padStart(3)}  RTF=${tr.rtf}x`,
      );
    }
  }

  if (comparison?.regressions?.length) {
    lines.push('');
    lines.push('REGRESSIONS:');
    for (const reg of comparison.regressions) {
      lines.push(`  - ${reg.name}: ${reg.reasons.join('; ')}`);
    }
  }
  return lines.join('\n');
}

export function formatMarkdownReport(report, comparison = null) {
  const overallStatus = (comparison ? comparison.passed : report.passed) ? 'PASS' : 'FAIL';
  const lines = [
    `# Polyglot Live Evaluation Report (${report.target.toUpperCase()})`,
    '',
    `- **Generated:** ${report.generatedAt}`,
    `- **Mode:** \`${report.mode}\``,
    `- **Status:** **${overallStatus}**`,
    `- **Duration:** ${report.durationMs} ms`,
  ];
  if (comparison?.strict) lines.push(`- **Policy:** Strict no-regression (\`maxDrop = 0\`)`);
  if (comparison?.baselineAudit) lines.push(`- **Baseline Integrity:** **${comparison.baselineAudit.passed ? 'PASS' : 'FAIL'}**`);

  if (report.ciGate && report.capability) {
    const gatePassCount = report.ciGate.checks.filter(c => c.passed).length;
    lines.push(`- **CI Regression Gate:** **${report.ciGate.passed ? 'PASS' : 'FAIL'}** (${gatePassCount}/${report.ciGate.checks.length})`);
    lines.push(`- **Capability Score:** **${report.capability.overallScore.toFixed(2)} / 100** (headroom: **${(100 - report.capability.overallScore).toFixed(2)}**)`);
    lines.push('', '## Part 1 — CI Regression Gate (PASS / FAIL)', '', '| Suite | Status | Summary |', '| --- | :---: | --- |');
    for (const chk of report.ciGate.checks) {
      lines.push(`| ${chk.name} | ${chk.passed ? 'PASS' : 'FAIL'} | ${chk.summary || ''} |`);
    }
    lines.push('', '## Part 2 — Capability Benchmark (Continuous 0–100)', '', '| Dimension | Weight | Score | Baseline | Delta | Headroom | Status | Summary |', '| --- | ---: | ---: | ---: | ---: | ---: | :---: | --- |');
    for (const dim of report.capability.dimensions) {
      const cmp = comparison?.dimensions?.[dim.id];
      const baseStr = cmp?.baseScore != null ? cmp.baseScore.toFixed(2) : '—';
      const deltaStr = cmp ? formatDelta(cmp.delta) : '—';
      const status = (cmp ? !cmp.failed : true) ? 'OK' : 'REG';
      lines.push(`| ${dim.name} | ${Math.round(dim.weight * 100)}% | ${dim.score.toFixed(2)} | ${baseStr} | ${deltaStr} | ${(100 - dim.score).toFixed(2)} | ${status} | ${dim.summary || ''} |`);
    }
    const holdout = report.capability.dimensions.find(d => d.id === 'unseen_hygiene_holdout');
    if (holdout?.metrics?.failedIds?.length) {
      lines.push('', `> **Unseen holdout misses (${holdout.metrics.failedIds.length}):** \`${holdout.metrics.failedIds.join('`, `')}\``);
    }
  }

  if (report.live) {
    lines.push('', `## Part 3 — Live Real-Audio AI Capability (\`${report.live.liveMode || 'offline'}\`)`, '');
    lines.push(`- **Live Capability Score:** **${report.live.overallScore.toFixed(2)} / 100**`);
    lines.push(`- **Avg CER:** ${(report.live.avgCer * 100).toFixed(2)}% | **Avg Purity:** ${report.live.avgPurity.toFixed(2)}% | **Avg RTF:** ${report.live.avgRtf}x`);
    lines.push('', '| Track | Score | Off CER | Live CER | Purity | Diar F1 | TS MAE | Trans | Summary | RTF |', '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
    for (const tr of report.live.tracks || []) {
      const cerStr = tr.cer !== null && tr.cer !== undefined ? `${(tr.cer * 100).toFixed(1)}%` : 'n/a';
      const liveCerStr = tr.liveCer !== null && tr.liveCer !== undefined ? `${(tr.liveCer * 100).toFixed(1)}%` : '—';
      lines.push(`| ${tr.id} | ${tr.trackScore.toFixed(1)} | ${cerStr} | ${liveCerStr} | ${tr.purityScore.toFixed(1)} | ${(tr.diarizationScore ?? 0).toFixed(0)} | ${tr.timestampMaeSec ?? 0}s | ${(tr.translationScore ?? 0).toFixed(0)} | ${(tr.summaryScore ?? 0).toFixed(0)} | ${tr.rtf}x |`);
    }
  }

  if (comparison?.regressions?.length) {
    lines.push('', '## Regressions', '');
    for (const reg of comparison.regressions) {
      lines.push(`- **${reg.name}:** ${reg.reasons.join('; ')}`);
    }
  }
  lines.push('');
  return lines.join('\n');
}
