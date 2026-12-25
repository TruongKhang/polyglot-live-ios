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

export function compareAgainstBaseline(report, baseline) {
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
  const overallBelowFloor = report.overallScore < overallMinScore;
  const overallDroppedTooMuch = baseOverall !== null && (baseOverall - report.overallScore) > overallMaxDrop;

  if (overallBelowFloor) {
    regressions.push({
      id: 'overall',
      name: 'Overall Polyglot Score',
      score: report.overallScore,
      baseScore: baseOverall,
      delta: overallDelta,
      reasons: [`overall ${report.overallScore.toFixed(2)} < floor ${overallMinScore}`],
    });
  } else if (overallDroppedTooMuch) {
    regressions.push({
      id: 'overall',
      name: 'Overall Polyglot Score',
      score: report.overallScore,
      baseScore: baseOverall,
      delta: overallDelta,
      reasons: [`overall dropped ${(baseOverall - report.overallScore).toFixed(2)} > maxDrop ${overallMaxDrop}`],
    });
  }

  const passed = regressions.length === 0 && (report.dimensions || []).every(d => d.passed);
  return {
    passed,
    baseOverall,
    overallMinScore,
    overallMaxDrop,
    overallDelta,
    regressions,
    improvements,
    dimensions: dimComparisons,
  };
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
  lines.push(
    `${'Dimension'.padEnd(28)} ${'Wt'.padStart(5)} ${'Score'.padStart(7)} ${'Base'.padStart(7)} ${'Delta'.padStart(7)} ${'Status'.padStart(8)}  Summary`,
  );
  lines.push('-'.repeat(104));
  for (const dim of report.dimensions || []) {
    const cmp = comparison?.dimensions?.[dim.id];
    const baseStr = cmp?.baseScore != null ? cmp.baseScore.toFixed(1) : '—';
    const deltaStr = cmp ? formatDelta(cmp.delta) : '—';
    const status = (cmp ? !cmp.failed : dim.passed) ? 'PASS' : 'FAIL';
    const wtStr = `${Math.round(dim.weight * 100)}%`;
    lines.push(
      `${dim.name.padEnd(28)} ${wtStr.padStart(5)} ${dim.score.toFixed(1).padStart(7)} ${baseStr.padStart(7)} ${deltaStr.padStart(7)} ${status.padStart(8)}  ${dim.summary || ''}`,
    );
  }
  lines.push('-'.repeat(104));
  const baseOverallStr = comparison?.baseOverall != null ? comparison.baseOverall.toFixed(1) : '—';
  const overallDeltaStr = comparison ? formatDelta(comparison.overallDelta) : '—';
  const overallStatus = comparison ? (comparison.passed ? 'PASS' : 'FAIL') : (report.passed ? 'PASS' : 'FAIL');
  lines.push(
    `${'OVERALL SCORE'.padEnd(28)} ${'100%'.padStart(5)} ${report.overallScore.toFixed(1).padStart(7)} ${baseOverallStr.padStart(7)} ${overallDeltaStr.padStart(7)} ${overallStatus.padStart(8)}  ${report.durationMs} ms`,
  );

  if (report.live) {
    lines.push('');
    lines.push(`Live Real-Audio AI Eval — Overall: ${report.live.overallScore.toFixed(1)} | Avg CER: ${(report.live.avgCer * 100).toFixed(1)}% | Avg Purity: ${report.live.avgPurity.toFixed(1)}% | Avg RTF: ${report.live.avgRtf}x`);
    lines.push('-'.repeat(104));
    for (const tr of report.live.tracks || []) {
      const cerStr = tr.cer !== null ? `${(tr.cer * 100).toFixed(1)}%` : 'n/a';
      lines.push(
        `  ${tr.id.padEnd(26)} score=${tr.trackScore.toFixed(1).padStart(5)}  CER=${cerStr.padStart(6)}  purity=${tr.purityScore.toFixed(1)}%  spk=${tr.detectedSpeakers}/${tr.expectedSpeakers || '?'}  RTF=${tr.rtf}x  sum=${tr.summaryStatus}`,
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
    `- **Overall Score:** **${report.overallScore.toFixed(2)} / 100** (${overallStatus})`,
    `- **Duration:** ${report.durationMs} ms`,
    '',
    '| Dimension | Weight | Score | Baseline | Delta | Status | Summary |',
    '| --- | ---: | ---: | ---: | ---: | :---: | --- |',
  ];
  for (const dim of report.dimensions || []) {
    const cmp = comparison?.dimensions?.[dim.id];
    const baseStr = cmp?.baseScore != null ? cmp.baseScore.toFixed(2) : '—';
    const deltaStr = cmp ? formatDelta(cmp.delta) : '—';
    const status = (cmp ? !cmp.failed : dim.passed) ? 'PASS' : 'FAIL';
    lines.push(`| ${dim.name} | ${Math.round(dim.weight * 100)}% | ${dim.score.toFixed(2)} | ${baseStr} | ${deltaStr} | ${status} | ${dim.summary || ''} |`);
  }

  if (report.live) {
    lines.push('', '## Live Real-Audio AI Eval', '');
    lines.push(`- **Live Overall Score:** **${report.live.overallScore.toFixed(2)} / 100**`);
    lines.push(`- **Avg CER:** ${(report.live.avgCer * 100).toFixed(2)}% | **Avg Purity:** ${report.live.avgPurity.toFixed(2)}% | **Avg RTF:** ${report.live.avgRtf}x`);
    lines.push('', '| Track | Score | CER | Purity | Diarization | Timestamps | Intro Rej. | Translation | Summary | RTF |', '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: | ---: |');
    for (const tr of report.live.tracks || []) {
      const cerStr = tr.cer !== null ? `${(tr.cer * 100).toFixed(1)}%` : 'n/a';
      lines.push(`| ${tr.id} | ${tr.trackScore.toFixed(1)} | ${cerStr} | ${tr.purityScore.toFixed(1)} | ${tr.diarizationScore.toFixed(0)} | ${tr.timestampScore.toFixed(0)} | ${tr.introRejectionScore.toFixed(0)} | ${tr.translationScore.toFixed(0)} | ${tr.summaryStatus} (${tr.summaryScore.toFixed(0)}) | ${tr.rtf}x |`);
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
