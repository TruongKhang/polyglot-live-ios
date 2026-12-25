import fs from 'node:fs';
import path from 'node:path';
import { TRACK_REFERENCES } from './references.mjs';

// 28 real-world STT hygiene & hallucination benchmark cases:
// 18 drop/strip cases sourced from Scrum_261223_-script.txt and conv-1798191395802-74ed,
// plus 10 preserve/negative-control cases.
export const HALLUCINATION_CASES = [
  // --- 18 DROP / STRIP CASES ---
  {
    id: 'ja-pure-fujiwara',
    mode: 'source',
    source: 'ko',
    input: '藤原君でおそらく20代の男性ストリートを歩きながらまあタバコだとかフードだとかキッチンからポーズレトロっぽいものが何ができるかっていう部分でございます。',
    expectDrop: true,
    expectContaminated: true,
  },
  {
    id: 'ja-mixed-strip',
    mode: 'source',
    source: 'ko',
    input: 'で、財務局は今1丁目が여 홍수 님과 도원 님한테 주신 내용인데 혹시 도원 님이 이거 공유할 만한 내용인지 확인해 주실 수 있나요?',
    expectDrop: false,
    expectContaminated: true,
    mustContain: '홍수 님과 도원 님한테',
    mustNotMatch: /財務局|丁目|で|は|が/,
  },
  {
    id: 'ja-mixed-heavy-drop',
    mode: 'source',
    source: 'ko',
    input: 'で、財務局は今1丁目が여 홍수 님과 도원 님한테 주신 내용인데',
    expectDrop: true,
    expectContaminated: true,
  },
  {
    id: 'th-pure-warm',
    mode: 'source',
    source: 'ko',
    input: 'ที่ อบ อุ่นจัง',
    expectDrop: true,
    expectContaminated: true,
  },
  {
    id: 'th-mixed-clause',
    mode: 'source',
    source: 'ko',
    input: 'คือสะสม ไป เรื่อยๆ เพราะ ว่า제시가 묶여져 있어 가지고',
    expectDrop: true,
    expectContaminated: true,
  },
  {
    id: 'ru-mixed-scrum',
    mode: 'source',
    source: 'ko',
    input: 'То есть ну да, действительно, 저희끼리 진행을 했던 거 같습니다.',
    expectDrop: true,
    expectContaminated: true,
  },
  {
    id: 'vi-mixed-mobis',
    mode: 'source',
    source: 'ko',
    input: 'Ừ tháng thì mình chỉ có một cái là xuất được không được và 모비스',
    expectDrop: true,
    expectContaminated: true,
  },
  {
    id: 'vi-pure-trailing',
    mode: 'source',
    source: 'ko',
    input: 'Đôi khi cũng chạnh lòng',
    expectDrop: true,
    expectContaminated: true,
  },
  {
    id: 'es-pure-nosotros',
    mode: 'source',
    source: 'ko',
    input: 'que tenemos nosotros.',
    expectDrop: true,
    expectContaminated: true,
  },
  {
    id: 'es-pure-osea',
    mode: 'source',
    source: 'ko',
    input: 'O sea, si uno lo piensa, ¿no?',
    expectDrop: true,
    expectContaminated: true,
  },
  {
    id: 'es-mixed-marketing',
    mode: 'source',
    source: 'ko',
    input: 'que en términos de marketing, tenemos que entender 지금 A2G 내에서 요청이 온 게 있어요.',
    expectDrop: true,
    expectContaminated: true,
  },
  {
    id: 'it-mixed-strip',
    mode: 'source',
    source: 'ko',
    input: 'Guarda, insomma, 해시 코드로 값을 기준으로 정해져 있는 게 워낙 많을 거니까 각자 담당하시는 그 해시 코드를 보고',
    expectDrop: false,
    expectContaminated: true,
    mustContain: '해시 코드로 값을 기준으로',
    mustNotMatch: /Guarda|insomma/i,
  },
  {
    id: 'it-mixed-heavy-drop',
    mode: 'source',
    source: 'ko',
    input: 'Guarda, insomma, 해시 코드로 값을 기준으로',
    expectDrop: true,
    expectContaminated: true,
  },
  {
    id: 'tr-mixed-heavy-drop',
    mode: 'source',
    source: 'ko',
    input: 'Evet, bismillah. Eee geçen güncellemeleri bir hızlı ne derler? the engineering team 원래 기술 지도를',
    expectDrop: true,
    expectContaminated: true,
  },
  {
    id: 'tr-mixed-strip',
    mode: 'source',
    source: 'ko',
    input: 'Evet, bismillah. the engineering team 원래 기술 지도를 정말 잘 만들어 주셨어요.',
    expectDrop: false,
    expectContaminated: true,
    mustContain: '원래 기술 지도를',
    mustNotMatch: /bismillah|Evet/i,
  },
  {
    id: 'devanagari-mixed-strip',
    mode: 'source',
    source: 'ko',
    input: 'I टपका उनने मन 기적 소리 끊어진 밤에 고맙습니다',
    expectDrop: false,
    expectContaminated: true,
    mustContain: '기적 소리',
    mustNotMatch: /टपका|उनने|मन/,
  },
  {
    id: 'fr-repeat-drop',
    mode: 'source',
    source: 'ko',
    input: 'Attends, attends, attends.',
    expectDrop: true,
    expectContaminated: true,
  },
  {
    id: 'nonspeech-music-tags',
    mode: 'nonspeech',
    source: 'ko',
    input: '(음악) [applause] [laughter] ♪ ♫ [music]',
    expectDrop: true,
    expectContaminated: false,
  },

  // --- 10 PRESERVE / NEGATIVE-CONTROL CASES ---
  {
    id: 'keep-ko-scrum',
    mode: 'source',
    source: 'ko',
    input: '네, 제가 하나 좀 엔지니어 분들에게 요청드리고 싶은 게 있는데 지금 프로젝트를 진행하면서',
    expectDrop: false,
    expectContaminated: false,
    mustContain: '엔지니어 분들에게',
  },
  {
    id: 'keep-ko-tech-k8s',
    mode: 'source',
    source: 'ko',
    input: '오늘 Kubernetes API v1.0.0 배포할게요.',
    expectDrop: false,
    expectContaminated: false,
    mustContain: 'Kubernetes API v1.0.0',
  },
  {
    id: 'keep-ko-tech-linear',
    mode: 'source',
    source: 'ko',
    input: 'DCP debug stack으로 export하고 Linear에 TODO 남겨둘게요.',
    expectDrop: false,
    expectContaminated: false,
    mustContain: 'DCP debug stack',
  },
  {
    id: 'keep-short-ok',
    mode: 'source',
    source: 'ko',
    input: 'OK',
    expectDrop: false,
    expectContaminated: false,
    mustContain: 'OK',
  },
  {
    id: 'keep-short-enway',
    mode: 'source',
    source: 'ko',
    input: 'enway',
    expectDrop: false,
    expectContaminated: false,
    mustContain: 'enway',
  },
  {
    id: 'keep-ko-ack',
    mode: 'source',
    source: 'ko',
    input: '네, 알겠습니다.',
    expectDrop: false,
    expectContaminated: false,
    mustContain: '알겠습니다',
  },
  {
    id: 'keep-auto-thai',
    mode: 'source',
    source: 'auto',
    input: 'ที่ อบ อุ่นจัง',
    expectDrop: false,
    expectContaminated: false,
    mustContain: 'ที่ อบ อุ่นจัง',
  },
  {
    id: 'strip-music-keep-ko',
    mode: 'nonspeech',
    source: 'ko',
    input: '[music] 안녕하세요, 반갑습니다. ♪',
    expectDrop: false,
    expectContaminated: false,
    mustContain: '안녕하세요, 반갑습니다.',
    mustNotMatch: /\[music\]|♪/i,
  },
  {
    id: 'keep-en-thor',
    mode: 'source',
    source: 'en',
    input: 'Thor.',
    expectDrop: false,
    expectContaminated: false,
    mustContain: 'Thor.',
  },
  {
    id: 'keep-en-dialogue',
    mode: 'source',
    source: 'en',
    input: 'Which MCU character do you think has the best hair?',
    expectDrop: false,
    expectContaminated: false,
    mustContain: 'MCU character',
  },
];

export const BLIP_CASES = [
  {
    id: 'music-blips-plus-qa',
    segments: [
      { start: 0.98, end: 1.05, speaker: 0, text: 'Never mind.' },
      { start: 1.91, end: 2.21, speaker: 0, text: 'Never mind.' },
      { start: 10.0, end: 14.0, speaker: 0, text: 'Which MCU character has the best hair?' },
      { start: 14.2, end: 14.8, speaker: 1, text: 'Thor.' },
    ],
    expectKeepTexts: ['Which MCU character has the best hair?', 'Thor.'],
  },
  {
    id: 'single-sub150ms-blip',
    segments: [
      { start: 0.5, end: 0.58, speaker: 0, text: 'Oh.' },
      { start: 3.0, end: 5.5, speaker: 0, text: 'Let us begin the interview.' },
    ],
    expectKeepTexts: ['Let us begin the interview.'],
  },
];

export const TIMESTAMP_CASES = [
  {
    id: 'real-conv-mmss-drift',
    raw: JSON.stringify({
      segments: [
        { start: 0.98, end: 1.05, speaker: 0, language: 'en', text: 'Intro.' },
        { start: 56.51, end: 58.9, speaker: 1, language: 'en', text: 'Reed!' },
        { start: 105.51, end: 125.75, speaker: 1, language: 'en', text: 'Multiverse line.' },
        { start: 157.08, end: 204.99, speaker: 2, language: 'en', text: 'Paul Rudd intro.' },
        { start: 236.0, end: 303.88, speaker: 3, language: 'en', text: 'Closing answer.' },
      ],
    }),
    fallbackLanguage: 'en',
    offsetSec: 0,
    maxChunkDurationSec: 183.24,
    checks: [
      segs => segs.length === 5,
      segs => segs[2].start === 65.51 && segs[2].end === 85.75,
      segs => segs[3].start === 117.08 && segs[3].end === 124.99,
      segs => segs[4].start === 156.0 && segs[4].end === 183.24,
    ],
  },
  {
    id: 'mmss-string-clamping',
    raw: JSON.stringify({
      segments: [{ start: '01:05', end: '04:00', speaker: 'Speaker 2', language: 'ko', text: 'Clamped.' }],
    }),
    fallbackLanguage: 'ko',
    offsetSec: 10,
    maxChunkDurationSec: 183.24,
    checks: [
      segs => segs.length === 1,
      segs => segs[0].start === 75 && segs[0].end === 193.24,
      segs => segs[0].speaker === 1,
    ],
  },
  {
    id: 'valid-numeric-seconds-preserved',
    raw: JSON.stringify({
      segments: [{ start: 65, end: 120, speaker: 0, language: 'en', text: 'Valid seconds.' }],
    }),
    fallbackLanguage: 'en',
    offsetSec: 0,
    maxChunkDurationSec: 180,
    checks: [
      segs => segs.length === 1,
      segs => segs[0].start === 65 && segs[0].end === 120,
    ],
  },
  {
    id: 'truncated-json-recovery',
    raw: '{"segments":[{"start":"00:00","end":"00:04","speaker":0,"language":"ko","text":"첫번째"},{"start":"00:04","end":"00:08","speaker":1,"language":"ko","text":"두번',
    fallbackLanguage: 'ko',
    offsetSec: 0,
    maxChunkDurationSec: 75,
    checks: [
      segs => segs.length === 1 && segs[0].text === '첫번째',
    ],
  },
];

// 24 unseen adversarial holdout cases NOT used to tune www/js/core.js filters.
// Do NOT hand-patch regexes to memorize these — use them to measure real generalization!
export const HOLDOUT_HYGIENE_CASES = [
  // 6 Loanword / accented-name false-positive traps (must KEEP)
  { id: 'holdout-ko-cafe-espresso', mode: 'source', source: 'ko', input: '도쿄 시부야에서 오마카세 먹고 café에서 espresso 마셨어.', expectDrop: false, expectContaminated: false, mustContain: 'café' },
  { id: 'holdout-ko-resume-naive', mode: 'source', source: 'ko', input: '오늘 résumé 업데이트하고 naïve 구현 대신 memoization 쓸게요.', expectDrop: false, expectContaminated: false, mustContain: 'résumé' },
  { id: 'holdout-ko-jose-facade', mode: 'source', source: 'ko', input: 'José 님이 PR 리뷰해 주셨고 façade 패턴으로 리팩토링했어요.', expectDrop: false, expectContaminated: false, mustContain: 'José' },
  { id: 'holdout-ko-buenos-dejavu', mode: 'source', source: 'ko', input: 'Buenos Aires 지사랑 sync 잡았고 déjà vu 느낌이네요.', expectDrop: false, expectContaminated: false, mustContain: 'déjà vu' },
  { id: 'holdout-ko-tech-stack', mode: 'source', source: 'ko', input: '우리 팀은 PostgreSQL, GraphQL, Nginx, gRPC 다 써요.', expectDrop: false, expectContaminated: false, mustContain: 'PostgreSQL' },
  { id: 'holdout-ko-cest-la-vie', mode: 'source', source: 'ko', input: '그냥 C’est la vie라고 웃고 넘어갔어요.', expectDrop: false, expectContaminated: false, mustContain: 'C’est la vie' },

  // 4 Natural repetition & short reply traps (must KEEP)
  { id: 'holdout-ko-natural-repeat', mode: 'source', source: 'ko', input: '네, 네, 네, 알겠습니다.', expectDrop: false, expectContaminated: false, mustContain: '알겠습니다' },
  { id: 'holdout-en-natural-repeat', mode: 'source', source: 'en', input: 'wait, wait, wait, hold on!', expectDrop: false, expectContaminated: false, mustContain: 'hold on' },
  { id: 'holdout-ko-mic-check', mode: 'source', source: 'ko', input: '아, 아, 마이크 테스트입니다.', expectDrop: false, expectContaminated: false, mustContain: '마이크 테스트입니다' },
  { id: 'holdout-ko-short-agree', mode: 'source', source: 'ko', input: '맞아요.', expectDrop: false, expectContaminated: false, mustContain: '맞아요' },

  // 2 Auto-detect code-switching cases (must KEEP)
  { id: 'holdout-auto-vi-en', mode: 'source', source: 'auto', input: 'Hôm nay mình có meeting với team ở Seoul về AI agent.', expectDrop: false, expectContaminated: false, mustContain: 'meeting' },
  { id: 'holdout-auto-ja-en', mode: 'source', source: 'auto', input: '今日はAPIのテストをします。', expectDrop: false, expectContaminated: false, mustContain: 'API' },

  // 6 Subtle outro / subtitle / lyrics hallucinations (must DROP in locked ko)
  { id: 'holdout-ko-yt-outro-1', mode: 'source', source: 'ko', input: '시청해 주셔서 감사합니다.', expectDrop: true, expectContaminated: true },
  { id: 'holdout-ko-yt-outro-2', mode: 'source', source: 'ko', input: '구독과 좋아요 부탁드립니다.', expectDrop: true, expectContaminated: true },
  { id: 'holdout-ko-en-watching', mode: 'source', source: 'ko', input: 'Thank you for watching.', expectDrop: true, expectContaminated: true },
  { id: 'holdout-ko-subtitles-by', mode: 'source', source: 'ko', input: 'Subtitles by Amara.org', expectDrop: true, expectContaminated: true },
  { id: 'holdout-ko-news-halluc', mode: 'source', source: 'ko', input: 'MBC 뉴스 이덕영입니다.', expectDrop: true, expectContaminated: true },
  { id: 'holdout-ko-xmas-lyrics', mode: 'source', source: 'ko', input: '♪ All I want for Christmas is you ♪', expectDrop: true, expectContaminated: true },

  // 4 Unseen foreign-language bleed cases (locked ko)
  { id: 'holdout-ko-pt-bleed', mode: 'source', source: 'ko', input: 'Então, vamos começar 이제 시작할게요', expectDrop: false, expectContaminated: true, mustContain: '이제 시작할게요', mustNotMatch: /Então|começar/i },
  { id: 'holdout-ko-de-bleed', mode: 'source', source: 'ko', input: 'Genau, das ist richtig', expectDrop: true, expectContaminated: true },
  { id: 'holdout-ko-zh-bleed', mode: 'source', source: 'ko', input: '我觉得今天我们可以 시작해 볼까요', expectDrop: false, expectContaminated: true, mustContain: '시작해 볼까요', mustNotMatch: /我觉得|今天/ },
  { id: 'holdout-ko-ar-bleed', mode: 'source', source: 'ko', input: 'مرحبا بكم في البرنامج', expectDrop: true, expectContaminated: true },

  // 2 Subtle non-speech / singing fillers (must DROP)
  { id: 'holdout-ns-bg-inaudible', mode: 'nonspeech', source: 'ko', input: '(background music playing) [inaudible]', expectDrop: true, expectContaminated: false },
  { id: 'holdout-ns-hum-filler', mode: 'nonspeech', source: 'ko', input: 'Mmm hmm hmm hmm', expectDrop: true, expectContaminated: false },
];

function enrichTrack(track) {
  const ref = TRACK_REFERENCES[track.id];
  return {
    ...track,
    referenceTranslation: track.referenceTranslation || ref?.referenceTranslation || '',
    keyTerms: Array.isArray(track.keyTerms) && track.keyTerms.length ? track.keyTerms : (ref?.keyTerms || []),
    keyFacts: Array.isArray(track.keyFacts) && track.keyFacts.length ? track.keyFacts : (ref?.keyFacts || []),
    turns: Array.isArray(track.turns) ? track.turns : [],
  };
}

export function discoverLiveTracks(rootDir, opts = {}) {
  const tracks = [];
  const seenIds = new Set();
  const pushTrack = track => {
    if (!track || !track.wavPath || !fs.existsSync(track.wavPath)) return;
    if (seenIds.has(track.id)) return;
    seenIds.add(track.id);
    tracks.push(enrichTrack(track));
  };

  if (opts.audioPath) {
    const absAudio = path.resolve(opts.audioPath);
    pushTrack({
      id: path.basename(absAudio, path.extname(absAudio)),
      title: `Custom audio: ${path.basename(absAudio)}`,
      wavPath: absAudio,
      source: opts.source || 'auto',
      durationSec: 0,
      groundTruth: opts.ref || '',
      expectedSpeakers: Number(opts.expectedSpeakers) || 0,
      noiseIntroSec: Number(opts.noiseIntroSec) || 0,
    });
    return tracks;
  }

  const fixturesDir = path.join(rootDir, 'test', 'fixtures');
  const ffMetaPath = path.join(fixturesDir, 'scrum-261223-farfield.json');
  const ffWavPath = path.join(fixturesDir, 'scrum-261223-farfield.wav');
  if (fs.existsSync(ffMetaPath) && fs.existsSync(ffWavPath)) {
    const meta = JSON.parse(fs.readFileSync(ffMetaPath, 'utf8'));
    pushTrack({
      id: 'scrum-261223-farfield',
      title: 'Scrum 261223 far-field excerpt',
      wavPath: ffWavPath,
      source: 'ko',
      durationSec: Number(meta.durationSec) || 0,
      groundTruth: meta.transcriptHint || '',
      expectedSpeakers: 1,
      noiseIntroSec: Array.isArray(meta.silenceRangeSec) ? Number(meta.silenceRangeSec[1]) || 0 : 0,
      turns: [{
        start: Array.isArray(meta.activeSpeechRangeSec) ? Number(meta.activeSpeechRangeSec[0]) || 2.4 : 2.4,
        end: Number(meta.durationSec) || 9.5,
        speaker: 'SPK_1',
        text: meta.transcriptHint || '',
      }],
    });
  }

  const msMetaPath = path.join(fixturesDir, 'scrum-261223-multispeaker.json');
  const msWavPath = path.join(fixturesDir, 'scrum-261223-multispeaker.wav');
  if (fs.existsSync(msMetaPath) && fs.existsSync(msWavPath)) {
    const meta = JSON.parse(fs.readFileSync(msMetaPath, 'utf8'));
    const spkCount = Number(meta.expectedSpeakers) || (Array.isArray(meta.speakers) ? meta.speakers.length : 0);
    const refText = meta.transcriptHint
      || (Array.isArray(meta.speakers) ? meta.speakers.map(s => s.transcript || '').filter(Boolean).join(' ') : '');
    const turns = Array.isArray(meta.speakers)
      ? meta.speakers.map(s => ({
        start: Number(s.rangeSec?.[0]) || 0,
        end: Number(s.rangeSec?.[1]) || 0,
        speaker: s.id || 'SPK',
        text: s.transcript || '',
      }))
      : [];
    pushTrack({
      id: 'scrum-261223-multispeaker',
      title: 'Scrum 261223 3-speaker excerpt',
      wavPath: msWavPath,
      source: 'ko',
      durationSec: Number(meta.durationSec) || 0,
      groundTruth: refText,
      expectedSpeakers: spkCount,
      noiseIntroSec: Array.isArray(meta.silenceRangeSec) ? Number(meta.silenceRangeSec[1]) || 0 : 0,
      turns,
    });
  }

  const manifestPath = opts.corpusPath
    ? path.resolve(opts.corpusPath)
    : path.join(rootDir, 'qa', 'korean-audio', 'manifest.json');
  if (fs.existsSync(manifestPath)) {
    const manifestDir = path.dirname(manifestPath);
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (Array.isArray(manifest)) {
      for (const entry of manifest) {
        const candidate = entry.wavPath && fs.existsSync(entry.wavPath)
          ? entry.wavPath
          : path.join(manifestDir, path.basename(entry.wavPath || `${entry.id}.wav`));
        const uniqueSpeakers = new Set((entry.turns || []).map(t => t.speaker).filter(Boolean));
        pushTrack({
          id: entry.id,
          title: entry.title || entry.id,
          wavPath: candidate,
          source: entry.source || 'ko',
          durationSec: Number(entry.durationSec) || 0,
          groundTruth: entry.groundTruth || '',
          expectedSpeakers: uniqueSpeakers.size || 1,
          noiseIntroSec: Number(entry.noiseIntroSec) || 0,
          turns: Array.isArray(entry.turns) ? entry.turns : [],
        });
      }
    }
  }

  // Optional gitignored local private stress tracks (eval/local-tracks.json)
  const localTracksPath = path.join(rootDir, 'eval', 'local-tracks.json');
  if (fs.existsSync(localTracksPath)) {
    try {
      const localEntries = JSON.parse(fs.readFileSync(localTracksPath, 'utf8'));
      if (Array.isArray(localEntries)) {
        for (const entry of localEntries) {
          pushTrack({
            id: entry.id,
            title: entry.title || entry.id,
            wavPath: entry.wavPath ? path.resolve(rootDir, entry.wavPath) : '',
            source: entry.source || 'auto',
            durationSec: Number(entry.durationSec) || 0,
            groundTruth: entry.groundTruth || '',
            referenceTranslation: entry.referenceTranslation || '',
            keyTerms: Array.isArray(entry.keyTerms) ? entry.keyTerms : [],
            keyFacts: Array.isArray(entry.keyFacts) ? entry.keyFacts : [],
            expectedSpeakers: Number(entry.expectedSpeakers) || 0,
            noiseIntroSec: Number(entry.noiseIntroSec) || 0,
            turns: Array.isArray(entry.turns) ? entry.turns : [],
          });
        }
      }
    } catch { /* ignore malformed local-tracks.json */ }
  }

  const filterList = Array.isArray(opts.trackFilter)
    ? opts.trackFilter.map(s => String(s).trim().toLowerCase()).filter(Boolean)
    : (typeof opts.trackFilter === 'string' && opts.trackFilter.trim()
      ? opts.trackFilter.split(',').map(s => s.trim().toLowerCase()).filter(Boolean)
      : []);
  if (filterList.length) {
    return tracks.filter(t => filterList.some(f => t.id.toLowerCase().includes(f)));
  }
  return tracks;
}
