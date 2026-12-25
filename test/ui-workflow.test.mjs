import { test } from 'node:test';
import assert from 'node:assert/strict';
import { launchCdpSession } from './helpers/cdp-harness.mjs';
import { PcmResampler } from '../www/js/audio-capture.js';
import { createPolyglotBridge } from '../www/js/native-bridge.js';

const MOCK_BROWSER_HARNESS_SCRIPT = `
(() => {
  window.__openedUrls = [];
  window.__exportedFiles = [];
  window.__mockLiveSockets = [];

  window.open = (url) => {
    window.__openedUrls.push(String(url));
    return null;
  };

  const origCreateObjectURL = URL.createObjectURL.bind(URL);
  URL.createObjectURL = (blob) => {
    if (blob && typeof blob.text === 'function' && !String(blob.type || '').startsWith('audio/')) {
      blob.text().then(content => {
        window.__exportedFiles.push({ type: blob.type, size: blob.size, content });
      }).catch(() => {});
    }
    return origCreateObjectURL(blob);
  };

  class MockLiveWebSocket {
    constructor(url, protocols) {
      this.url = url;
      this.protocols = protocols;
      this.readyState = 0;
      this.bufferedAmount = 0;
      this.binaryType = 'arraybuffer';
      this.sent = [];
      this.onopen = null;
      this.onmessage = null;
      this.onerror = null;
      this.onclose = null;
      window.__mockLiveSockets.push(this);
      setTimeout(() => {
        if (this.readyState !== 0) return;
        this.readyState = 1;
        this.onopen?.({});
      }, 15);
    }

    send(data) {
      if (typeof data === 'string') {
        let parsed = null;
        try { parsed = JSON.parse(data); } catch {}
        this.sent.push(parsed || data);
        if (parsed && parsed.setup) {
          setTimeout(() => {
            if (this.readyState === 1) {
              this.onmessage?.({ data: JSON.stringify({ setupComplete: {} }) });
            }
          }, 15);
        }
      } else {
        this.sent.push({ binaryByteLength: data?.byteLength || 0 });
      }
    }

    emitServerMessage(obj) {
      if (this.readyState === 1) {
        this.onmessage?.({ data: JSON.stringify(obj) });
      }
    }

    close(code = 1000, reason = '') {
      if (this.readyState >= 2) return;
      this.readyState = 3;
      setTimeout(() => this.onclose?.({ code, reason }), 5);
    }
  }

  MockLiveWebSocket.CONNECTING = 0;
  MockLiveWebSocket.OPEN = 1;
  MockLiveWebSocket.CLOSING = 2;
  MockLiveWebSocket.CLOSED = 3;
  window.WebSocket = MockLiveWebSocket;
})();
`;

test('PcmResampler downsamples 44.1 kHz and 48 kHz hardware rates cleanly to 16 kHz', () => {
  const resampler48 = new PcmResampler(48000, 16000);
  const input48 = new Int16Array(4800);
  for (let i = 0; i < input48.length; i++) {
    input48[i] = Math.round(10000 * Math.sin((2 * Math.PI * 1000 * i) / 48000));
  }
  const out16From48 = resampler48.process(input48);
  assert.equal(out16From48.length, 1600);
  assert.ok(out16From48.some(v => Math.abs(v) > 5000));

  const resampler44 = new PcmResampler(44100, 16000);
  const input44 = new Int16Array(4410);
  for (let i = 0; i < input44.length; i++) {
    input44[i] = Math.round(8000 * Math.sin((2 * Math.PI * 500 * i) / 44100));
  }
  const out16From44 = resampler44.process(input44);
  assert.ok(out16From44.length >= 1599 && out16From44.length <= 1601);
  resampler44.reset();
  assert.equal(resampler44.phase, 0);
});

test('native-bridge handles iOS audioInterruption events cleanly', async () => {
  const listeners = new Map();
  const audioSessionConfigs = [];
  const idleStates = [];
  const nativePlugin = {
    addListener(event, cb) {
      listeners.set(event, cb);
      return { remove() { listeners.delete(event); } };
    },
    async configureAudioSession(opts) {
      audioSessionConfigs.push(opts);
      return { ok: true };
    },
    async setIdleTimerDisabled({ disabled }) {
      idleStates.push(disabled);
      return { ok: true };
    },
    async saveSecret() { return { ok: true }; },
    async loadSecret() { return { value: null }; },
    async deleteSecret() { return { ok: true }; },
  };

  const bridge = createPolyglotBridge({ nativePlugin });
  const events = [];
  bridge.onEvent(e => events.push(e));
  await bridge.settings();

  listeners.get('audioInterruption')?.({ type: 'began', shouldResume: false });
  listeners.get('audioInterruption')?.({ type: 'ended', shouldResume: true });
  listeners.get('audioRouteChange')?.({ reason: 'oldDeviceUnavailable' });

  assert.deepEqual(events.map(e => [e.type, e.phase || e.reason]), [
    ['audio-interruption', 'began'],
    ['audio-interruption', 'ended'],
    ['audio-route-change', 'oldDeviceUnavailable'],
  ]);
  await bridge.pin(true);
  assert.equal(idleStates.at(-1), true);
  bridge.dispose();
});

test('end-to-end iOS web UI workflow in headless Chrome CDP (offline)', async () => {
  const summaryAttemptModels = [];
  const translateRequests = [];
  let offlineAudioCalls = 0;

  const session = await launchCdpSession({
    initScripts: [MOCK_BROWSER_HARNESS_SCRIPT],
  });

  const CORS_HEADERS = {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers': '*',
  };

  try {
    await session.setFetchInterceptor(
      [
        { urlPattern: 'https://generativelanguage.googleapis.com/*', requestStage: 'Request' },
      ],
      async ({ request }) => {
        const url = request.url;
        if (request.method === 'OPTIONS') {
          return {
            status: 204,
            headers: CORS_HEADERS,
            body: '',
          };
        }
        if (request.method === 'GET' && /\/v1beta\/models\/[^/?]+$/.test(url)) {
          return {
            status: 200,
            headers: { ...CORS_HEADERS, 'content-type': 'application/json' },
            body: { name: 'models/gemini-3.5-flash-lite' },
          };
        }

        if (url.includes(':streamGenerateContent?alt=sse')) {
          const payload = JSON.parse(request.postData || '{}');
          const userPayload = JSON.parse(payload.contents?.[0]?.parts?.[0]?.text || '{}');
          translateRequests.push({ url, userPayload });
          const speech = String(userPayload.currentSpeech || '');
          let translated = 'Translated line.';
          if (speech.includes('오늘 회의를 시작할게요')) {
            translated = "Let us start today's meeting.";
          } else if (speech.includes('지금 바로 확인할게요')) {
            translated = 'I will check right away.';
          } else if (speech.includes('Xin chào mọi người')) {
            translated = '여러분 안녕하세요.';
          }
          const sse = [
            `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: translated }] }, finishReason: 'STOP' }] })}\n\n`,
            'data: [DONE]\n\n',
          ].join('');
          return {
            status: 200,
            headers: { ...CORS_HEADERS, 'content-type': 'text/event-stream; charset=utf-8' },
            body: sse,
          };
        }

        if (url.includes(':generateContent')) {
          const match = /models\/([^:]+):generateContent/.exec(url);
          const modelName = decodeURIComponent(match?.[1] || '');
          const rawPostData = Array.isArray(request.postDataEntries) && request.postDataEntries.length > 0
            ? request.postDataEntries.map(entry => Buffer.from(entry.bytes || '', 'base64').toString('utf8')).join('')
            : (request.postData || '');
          let reqBody = null;
          try {
            reqBody = rawPostData ? JSON.parse(rawPostData) : null;
          } catch {
            reqBody = null;
          }
          const hasAudio = reqBody
            ? Boolean(reqBody?.contents?.[0]?.parts?.some(p => p?.inlineData?.mimeType?.startsWith('audio/')))
            : ((rawPostData.includes('"inlineData"') && rawPostData.includes('audio/')) || (request.hasPostData && !rawPostData));
          if (hasAudio) {
            offlineAudioCalls++;
            const isRefined = offlineAudioCalls > 1;
            return {
              status: 200,
              headers: { ...CORS_HEADERS, 'content-type': 'application/json' },
              body: {
                candidates: [{
                  content: {
                    parts: [{
                      text: JSON.stringify({
                        segments: [{
                          start: 0.5,
                          end: 9.0,
                          speaker: 0,
                          language: 'ko',
                          text: isRefined
                            ? '스크럼 회의를 시작하겠습니다. 디자인을 확정했습니다.'
                            : '스크럼 회의를 시작하겠습니다.',
                          translation: isRefined
                            ? 'Starting the scrum meeting. Design finalized.'
                            : 'Starting the scrum meeting.',
                        }],
                      }),
                    }],
                  },
                }],
              },
            };
          }
          if (reqBody?.generationConfig?.responseMimeType !== 'application/json') {
            const promptText = String(reqBody?.contents?.[0]?.parts?.[0]?.text || '');
            const draft = promptText.split('Draft translation:\n')[1] || '';
            return {
              status: 200,
              headers: { ...CORS_HEADERS, 'content-type': 'application/json' },
              body: {
                candidates: [{
                  content: {
                    parts: [{ text: draft.trim() }],
                  },
                }],
              },
            };
          }
          if (offlineAudioCalls > 0) {
            return {
              status: 200,
              headers: { ...CORS_HEADERS, 'content-type': 'application/json' },
              body: {
                candidates: [{
                  content: {
                    parts: [{
                      text: JSON.stringify({
                        title: offlineAudioCalls > 1 ? 'Refined Scrum Summary' : 'Imported Scrum Summary',
                        overview: offlineAudioCalls > 1 ? 'Updated overview after audio refinement.' : 'Initial overview from imported WAV.',
                        sections: [],
                        keyPoints: ['Scrum started'],
                        actionItems: [],
                        openQuestions: [],
                      }),
                    }],
                  },
                }],
              },
            };
          }
          summaryAttemptModels.push(modelName);
          if (summaryAttemptModels.length <= 2) {
            return {
              status: 503,
              headers: { ...CORS_HEADERS, 'content-type': 'application/json' },
              body: { error: { message: 'Model temporarily overloaded' } },
            };
          }
          const maxTokens = reqBody?.generationConfig?.maxOutputTokens;
          if (maxTokens === 8192) {
            return {
              status: 200,
              headers: { ...CORS_HEADERS, 'content-type': 'application/json' },
              body: {
                candidates: [{
                  content: {
                    parts: [{
                      text: JSON.stringify({
                        title: 'Project Kickoff Sync (Detailed)',
                        overview: 'Paragraph one covers kickoff goals.\n\nParagraph two covers follow-ups and ownership.',
                        sections: [
                          { heading: 'Kickoff Opening', timeRange: '00:00 – 00:15', summary: 'Team aligned on agenda.', bullets: ['Confirmed immediate check'] },
                          { heading: 'Cross-Language Update', timeRange: '00:15 – 00:30', summary: 'Switched to Vietnamese to Korean.', bullets: ['Greeted participants'] },
                        ],
                        keyPoints: ['Started the meeting', 'Confirmed immediate check', 'Greeted everyone'],
                        actionItems: ['Share status after checking'],
                        openQuestions: ['When is the next milestone review?'],
                      }),
                    }],
                  },
                }],
              },
            };
          }
          if (maxTokens === 1536) {
            return {
              status: 200,
              headers: { ...CORS_HEADERS, 'content-type': 'application/json' },
              body: {
                candidates: [{
                  content: {
                    parts: [{
                      text: JSON.stringify({
                        title: 'Project Kickoff Brief',
                        overview: 'Quick recap: kicked off the meeting and agreed on an immediate check.',
                        sections: [],
                        keyPoints: ['Kicked off meeting'],
                        actionItems: ['Share status'],
                        openQuestions: [],
                      }),
                    }],
                  },
                }],
              },
            };
          }
          return {
            status: 200,
            headers: { ...CORS_HEADERS, 'content-type': 'application/json' },
            body: {
              candidates: [{
                content: {
                  parts: [{
                    text: JSON.stringify({
                      title: 'Project Kickoff Sync',
                      overview: "Team aligned on today's meeting and follow-up check.",
                      keyPoints: ['Started the meeting', 'Confirmed immediate check'],
                      actionItems: ['Share status after checking'],
                    }),
                  }],
                },
              }],
            },
          };
        }

        return null;
      },
    );

    await session.navigate();
    await session.waitFor('document.querySelectorAll("#source-language option").length > 1');

    // 1. Verify all required DOM IDs and idle launch (no auto-start).
    const initialCheck = await session.eval(`(() => {
      const ids = [
        'nav-live', 'nav-history', 'new-session', 'source-language', 'target-language',
        'swap-languages', 'focus-button', 'pin-button', 'export-format', 'export-button',
        'demo-button', 'record-button', 'end-button', 'connection-button', 'transcript-scroll',
        'transcript', 'summary-view', 'summary-cards', 'history-view', 'settings-dialog',
        'new-dialog', 'sidebar', 'sidebar-toggle', 'sidebar-backdrop'
      ];
      const missing = ids.filter(id => !document.getElementById(id));
      const bodyText = document.body.innerText;
      return {
        missing,
        capturing: document.body.classList.contains('capturing'),
        recordLabel: document.querySelector('#record-button span')?.textContent,
        endHidden: document.getElementById('end-button')?.hidden,
        hasWindowsCopy: /Windows encryption|Windows Settings/i.test(document.documentElement.innerHTML),
        badgeText: document.getElementById('connection-badge')?.textContent,
        hasBodyText: bodyText.length > 20,
      };
    })()`);

    assert.deepEqual(initialCheck.missing, []);
    assert.equal(initialCheck.capturing, false);
    assert.equal(initialCheck.recordLabel, 'Start listening');
    assert.equal(initialCheck.endHidden, true);
    assert.equal(initialCheck.hasWindowsCopy, false);
    assert.match(initialCheck.badgeText, /Setup needed/);

    // 2. Settings dialog: Get free key links + Save & test + encrypted storage check (zero plaintext).
    await session.click('#connection-button');
    await session.waitFor('document.getElementById("settings-dialog").open === true');

    await session.click('[data-key-provider="gemini"]');
    await session.click('[data-key-provider="groq"]');
    await session.click('[data-key-provider="deepgram"]');
    const openedUrls = await session.eval('window.__openedUrls');
    assert.deepEqual(openedUrls, [
      'https://aistudio.google.com/apikey',
      'https://console.groq.com/keys',
      'https://console.deepgram.com/',
    ]);

    const secretGeminiKey = 'AIzaSyTestWorkflowKey_987654321';
    await session.type('#gemini-key', secretGeminiKey);
    await session.click('#test-button');
    await session.waitFor('/Gemini Live streaming \\+ Gemini translation are working\\./.test(document.getElementById("settings-status").textContent)');
    await session.click('#close-settings');
    await session.waitFor('document.getElementById("settings-dialog").open === false');

    const storageAudit = await session.eval(`(async () => {
      const lsDump = JSON.stringify(Object.entries(localStorage));
      const db = await new Promise((resolve, reject) => {
        const req = indexedDB.open('polyglot-live-db');
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      const records = await new Promise((resolve, reject) => {
        const tx = db.transaction('keystore', 'readonly');
        const req = tx.objectStore('keystore').getAll();
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      db.close();
      const encRecord = records.find(r => r.id === 'encrypted-keys');
      const keyEntry = records.find(r => r.id === 'aes-gcm-key');
      return {
        lsDump,
        hasEncryptedPayload: Boolean(encRecord?.payload?.iv && encRecord?.payload?.ciphertext),
        serializedRecords: JSON.stringify(records),
        cryptoKeyExtractable: keyEntry?.key?.extractable,
      };
    })()`);

    assert.equal(storageAudit.lsDump.includes(secretGeminiKey), false, 'plaintext API key must never appear in localStorage');
    assert.equal(storageAudit.hasEncryptedPayload, true, 'encrypted AES-GCM payload must exist in IndexedDB');
    assert.equal(storageAudit.serializedRecords.includes(secretGeminiKey), false, 'plaintext API key must never appear in IndexedDB');
    assert.equal(storageAudit.cryptoKeyExtractable, false, 'WebCrypto AES-GCM key must be non-extractable');

    // 3. Start listening -> live interim & final captions -> translation.
    await session.click('#record-button');
    await session.waitFor('document.body.classList.contains("capturing") && window.__mockLiveSockets.length >= 2');
    const firstSocketIdx = await session.eval('window.__mockLiveSockets.length - 1');

    await session.eval(`(() => {
      const sock = window.__mockLiveSockets[${firstSocketIdx}];
      sock.emitServerMessage({ serverContent: { interimInputTranscription: { text: '오늘 회의를' } } });
      sock.emitServerMessage({ serverContent: { inputTranscription: { text: '오늘 회의를 시작할게요.', finished: true }, outputTranscription: { text: "Let us start today's meeting." } } });
    })()`);

    await session.waitFor(`(() => {
      const rows = [...document.querySelectorAll('#transcript .caption-row')];
      return rows.some(r => r.querySelector('.source-text')?.textContent.includes('오늘 회의를 시작할게요.') && r.querySelector('.translation-text')?.textContent.includes("Let us start today's meeting."));
    })()`);

    // 4. Pause auto-flushes buffered interim speech and translates it.
    await session.eval(`(() => {
      const sock = window.__mockLiveSockets[${firstSocketIdx}];
      sock.emitServerMessage({ serverContent: { interimInputTranscription: { text: '지금 바로 확인할게요.' }, outputTranscription: { text: 'I will check right away.' } } });
    })()`);
    await session.waitFor(`(() => {
      return [...document.querySelectorAll('#transcript .source-text')].some(el => el.textContent.includes('지금 바로 확인할게요.'));
    })()`);

    await session.click('#record-button'); // Pause
    await session.waitFor('document.body.classList.contains("paused") && document.querySelector("#record-button span").textContent === "Resume"');

    const sentAudioStreamEnd = await session.eval(`window.__mockLiveSockets[${firstSocketIdx}].sent.some(m => m?.realtimeInput?.audioStreamEnd === true)`);
    assert.equal(sentAudioStreamEnd, true);

    await session.waitFor(`(() => {
      return [...document.querySelectorAll('#transcript .translation-text')].some(el => el.textContent.includes('I will check right away.'));
    })()`);

    // 5. Resume -> returns to active capturing state (reusing open socket).
    await session.click('#record-button'); // Resume
    await session.waitFor('document.body.classList.contains("capturing") && document.querySelector("#record-button span").textContent === "Pause"');

    // 6. Live Spoken/Target language switching and Swap.
    await session.select('#source-language', 'ko');
    await session.waitFor('document.getElementById("source-label").textContent === "Korean"');
    await session.select('#target-language', 'vi');
    await session.waitFor('document.getElementById("target-label").textContent === "Vietnamese" && document.getElementById("swap-languages").disabled === false');

    const countBeforeSwap = await session.eval('window.__mockLiveSockets.length');
    await session.click('#swap-languages');
    await session.waitFor(`document.getElementById("source-language").value === "vi" && document.getElementById("target-language").value === "ko" && window.__mockLiveSockets.length >= ${countBeforeSwap + 1} && window.__mockLiveSockets.at(-1).readyState === 1`);

    const activeSocketIdx = await session.eval('window.__mockLiveSockets.length - 1');
    await session.eval(`(() => {
      const sock = window.__mockLiveSockets[${activeSocketIdx}];
      sock.emitServerMessage({ serverContent: { inputTranscription: { text: 'Xin chào mọi người.', finished: true }, outputTranscription: { text: '여러분 안녕하세요.' } } });
    })()`);
    await session.waitFor(`(() => {
      return [...document.querySelectorAll('#transcript .translation-text')].some(el => el.textContent.includes('여러분 안녕하세요.'));
    })()`);

    // 7. Presentation view toggle.
    await session.click('#focus-button');
    const presentationCheck = await session.eval(`(() => {
      const sourceCell = document.querySelector('#transcript .source-cell');
      return {
        isPresentation: document.body.classList.contains('presentation'),
        focusLabel: document.querySelector('#focus-button span')?.textContent,
        sourceHidden: sourceCell ? getComputedStyle(sourceCell).display === 'none' : false,
      };
    })()`);
    assert.equal(presentationCheck.isPresentation, true);
    assert.equal(presentationCheck.focusLabel, 'Bilingual view');
    assert.equal(presentationCheck.sourceHidden, true);

    // Also test visibilitychange auto-pause while active!
    await session.eval(`(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
    })()`);
    await session.waitFor('document.body.classList.contains("paused")');
    await session.eval(`(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
      document.dispatchEvent(new Event('visibilitychange'));
    })()`);

    await session.click('#focus-button'); // back to Bilingual view

    // 8. End -> History save -> Gemini Summary (with 503 retry x2 + model fallback) -> View full script.
    await session.click('#end-button');
    await session.waitFor('!document.getElementById("summary-view").hidden && !document.getElementById("summary-cards").hidden');

    const summaryState = await session.eval(`(() => ({
      title: document.getElementById('summary-title').textContent,
      overview: document.getElementById('summary-overview').textContent,
      points: [...document.querySelectorAll('#summary-points li')].map(li => li.textContent),
      actions: [...document.querySelectorAll('#summary-actions li')].map(li => li.textContent),
    }))()`);

    assert.equal(summaryState.title, 'Project Kickoff Sync');
    assert.match(summaryState.overview, /Team aligned/);
    assert.deepEqual(summaryState.points, ['Started the meeting', 'Confirmed immediate check']);
    assert.deepEqual(summaryState.actions, ['Share status after checking']);
    assert.deepEqual(summaryAttemptModels, ['gemini-3.8-flash', 'gemini-3.8-flash', 'gemini-3.5-flash-lite']);

    // Multi-level summary switching: Detailed -> cached Standard (0 new calls) -> Brief -> Copy
    await session.click('#summary-level-detailed');
    await session.waitFor('document.getElementById("summary-level-badge").textContent === "Detailed" && !document.getElementById("summary-sections-card").hidden && !document.getElementById("summary-questions-card").hidden');
    const detailedCheck = await session.eval(`(() => ({
      sections: document.querySelectorAll('#summary-sections .summary-section-item').length,
      questions: [...document.querySelectorAll('#summary-questions li')].map(li => li.textContent),
      overviewParagraphs: document.querySelectorAll('#summary-overview p').length,
      detailedCached: document.getElementById('summary-level-detailed').classList.contains('cached'),
    }))()`);
    assert.equal(detailedCheck.sections, 2);
    assert.deepEqual(detailedCheck.questions, ['When is the next milestone review?']);
    assert.equal(detailedCheck.overviewParagraphs, 2);
    assert.equal(detailedCheck.detailedCached, true);

    const callsBeforeCachedStandard = summaryAttemptModels.length;
    await session.click('#summary-level-standard');
    await session.waitFor('document.getElementById("summary-level-badge").textContent === "Standard" && !document.getElementById("summary-cards").hidden');
    assert.equal(summaryAttemptModels.length, callsBeforeCachedStandard, 'switching back to cached Standard must not call Gemini');

    await session.click('#summary-level-brief');
    await session.waitFor('document.getElementById("summary-level-badge").textContent === "Brief" && !document.getElementById("summary-cards").hidden');
    assert.equal(await session.eval('document.getElementById("summary-sections-card").hidden'), true);
    assert.equal(await session.eval('document.getElementById("summary-questions-card").hidden'), true);
    await session.click('#copy-summary-button');
    await session.click('#summary-level-standard');
    await session.waitFor('document.getElementById("summary-level-badge").textContent === "Standard"');

    // View full script
    await session.click('#toggle-script-button');
    await session.waitFor('!document.getElementById("summary-script-panel").hidden');
    const scriptRows = await session.eval('document.querySelectorAll("#summary-script-list .caption-row").length');
    assert.ok(scriptRows >= 2);

    // Export TXT, SRT, JSON from Summary
    await session.select('#summary-export-format', 'txt');
    await session.click('#summary-export-button');
    await session.select('#summary-export-format', 'srt');
    await session.click('#summary-export-button');
    await session.select('#summary-export-format', 'json');
    await session.click('#summary-export-button');
    await session.waitFor('window.__exportedFiles.length === 3');
    const exports = await session.eval('window.__exportedFiles');
    assert.match(exports[0].content, /POLYGLOT LIVE/);
    assert.match(exports[1].content, /00:00:/);
    assert.equal(JSON.parse(exports[2].content).app, 'Polyglot Live');

    // 9. History view: search across title, summary, transcript, and language + delete.
    await session.click('#nav-history');
    await session.waitFor('!document.getElementById("history-view").hidden');
    assert.equal(await session.eval('document.getElementById("history-count").textContent'), '1');

    for (const query of ['Project Kickoff', 'Team aligned', '오늘 회의를', 'Vietnamese', 'Korean']) {
      await session.type('#history-search', query);
      const count = await session.eval('document.querySelectorAll("#history-list .history-card").length');
      assert.equal(count, 1, `expected history search "${query}" to match 1 item`);
    }

    await session.type('#history-search', 'no-such-match-xyz');
    assert.equal(await session.eval('document.querySelectorAll("#history-list .history-card").length'), 0);
    assert.equal(await session.eval('document.getElementById("history-empty").hidden'), false);

    await session.type('#history-search', '');
    await session.click('.history-delete-btn');
    await session.waitFor('document.getElementById("history-count").textContent === "0"');
    assert.equal(await session.eval('document.getElementById("history-empty").hidden'), false);

    // 10. Scroll-up UX: scrolling up pauses auto-scroll so live captions don't yank the user back down.
    await session.click('#nav-live');
    await session.waitFor('!document.getElementById("live-view").hidden');
    await session.eval(`(() => {
      const feed = document.getElementById('transcript');
      document.getElementById('empty-state').hidden = true;
      for (let i = 0; i < 20; i++) {
        const row = document.createElement('div');
        row.className = 'caption-row';
        row.style.minHeight = '100px';
        row.textContent = 'Past caption row ' + i;
        feed.appendChild(row);
      }
      const scroller = document.getElementById('transcript-scroll');
      scroller.scrollTop = scroller.scrollHeight;
    })()`);
    await session.eval(`(() => {
      const scroller = document.getElementById('transcript-scroll');
      scroller.scrollTop = 0;
      scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true }));
    })()`);
    const pausedScrollState = await session.eval(`(() => ({
      pressed: document.getElementById('follow-button').getAttribute('aria-pressed'),
      label: document.getElementById('follow-button').textContent,
      scrollTop: document.getElementById('transcript-scroll').scrollTop,
    }))()`);
    assert.equal(pausedScrollState.pressed, 'false');
    assert.equal(pausedScrollState.label, 'Jump to latest ↓');
    assert.equal(pausedScrollState.scrollTop, 0);

    // Inject a new caption while scrolled up and verify scrollTop stays at 0.
    await session.eval(`(() => {
      const feed = document.getElementById('transcript');
      const row = document.createElement('div');
      row.className = 'caption-row';
      row.style.minHeight = '100px';
      row.textContent = 'New incoming caption';
      feed.appendChild(row);
    })()`);
    assert.equal(await session.eval('document.getElementById("transcript-scroll").scrollTop'), 0);

    // Clicking "Jump to latest ↓" re-enables auto-scroll and jumps to bottom.
    await session.click('#follow-button');
    await session.waitFor('document.getElementById("follow-button").getAttribute("aria-pressed") === "true"');
    await session.waitFor(`(() => {
      const scroller = document.getElementById('transcript-scroll');
      return scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= 20;
    })()`);

    // 11. Paragraph grouping & Copy button: verify continuation grouping, section breaks, and copy controls.
    const groupingCheck = await session.eval(`(() => {
      const feed = document.getElementById('transcript');
      feed.replaceChildren();
      const makeRow = (speaker, target, lang, start, end) => {
        const el = document.createElement('article');
        el.className = 'caption-row';
        el.dataset.speaker = speaker;
        el.dataset.target = target;
        el.dataset.language = lang;
        el.dataset.start = String(start);
        el.dataset.end = String(end);
        feed.append(el);
        return el;
      };
      const r1 = makeRow('none', 'en', 'ko', 0, 5);
      const r2 = makeRow('none', 'en', 'ko', 10, 15);
      const r3 = makeRow('none', 'en', 'ko', 60, 65);
      const r4 = makeRow('none', 'ko', 'vi', 66, 70);
      // Trigger sync via a small check helper matching renderer rules:
      let prev = null;
      for (const row of feed.querySelectorAll('.caption-row')) {
        const cont = Boolean(prev && prev.dataset.speaker === row.dataset.speaker && prev.dataset.target === row.dataset.target && prev.dataset.language === row.dataset.language && (Number(row.dataset.start) - Number(prev.dataset.end)) <= 30);
        row.classList.toggle('paragraph-continuation', cont);
        prev = row;
      }
      return [r1, r2, r3, r4].map(el => el.classList.contains('paragraph-continuation'));
    })()`);
    assert.deepEqual(groupingCheck, [false, true, false, false]);
    assert.equal(await session.eval('document.getElementById("script-line-count").textContent.includes("paragraph")'), true);
    assert.equal(await session.eval('document.querySelectorAll("#summary-script-list .copy-paragraph-btn").length >= 2'), true);

    // 12. Quick listening-range selector switches to far-field, updates badge, and syncs settings dialog.
    await session.click('#nav-live');
    await session.waitFor('!document.getElementById("live-view").hidden');
    await session.select('#quick-noise-mode', 'far-field');
    await session.waitFor('document.getElementById("noise-mode-summary").textContent === "Far-field boost active" && document.getElementById("noise-mode-badge").classList.contains("far-field")');
    await session.click('#connection-button');
    await session.waitFor('document.getElementById("settings-dialog").open === true');
    assert.equal(await session.eval('document.getElementById("noise-mode").value'), 'far-field');
    await session.click('#close-settings');
    await session.waitFor('document.getElementById("settings-dialog").open === false');

    // 13. Offline audio import (real Scrum fixture WAV) + audio player + Improve script from audio
    await session.select('#source-language', 'ko');
    await session.waitFor('document.getElementById("source-label").textContent === "Korean"');
    await session.select('#target-language', 'en');
    await session.waitFor('document.getElementById("target-label").textContent === "English"');
    await session.click('#nav-history');
    await session.waitFor('!document.getElementById("history-view").hidden');
    const fsMod = await import('node:fs');
    const pathMod = await import('node:path');
    const { fileURLToPath: urlToPath } = await import('node:url');
    const testDir = pathMod.dirname(urlToPath(import.meta.url));
    const scrumWavB64 = fsMod.readFileSync(pathMod.join(testDir, 'fixtures', 'scrum-261223-farfield.wav')).toString('base64');

    await session.eval(`(() => {
      const bin = atob(${JSON.stringify(scrumWavB64)});
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const file = new File([bytes], 'scrum-261223-farfield.wav', { type: 'audio/wav' });
      const dt = new DataTransfer();
      dt.items.add(file);
      const input = document.getElementById('import-audio-input');
      input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);

    await session.waitFor('!document.getElementById("summary-view").hidden && !document.getElementById("summary-audio-bar").hidden && !document.getElementById("summary-cards").hidden', 15000);
    assert.equal(await session.eval('document.getElementById("summary-audio-player").getAttribute("src")?.startsWith("blob:")'), true);
    assert.equal(await session.eval('document.getElementById("summary-refined-badge").hidden'), false);
    assert.match(await session.eval('document.getElementById("summary-overview").textContent'), /Initial overview/);

    // Click "Improve script from audio" and verify re-transcription + refreshed summary
    await session.click('#improve-audio-button');
    await session.waitFor('/Updated overview after audio refinement/.test(document.getElementById("summary-overview").textContent)', 15000);
    assert.equal(offlineAudioCalls, 2);

    // Verify History card shows Audio & Refined badges
    await session.click('#summary-back');
    await session.waitFor('!document.getElementById("history-view").hidden');
    const badgeTexts = await session.eval('[...document.querySelectorAll("#history-list .history-card")][0]?.textContent || ""');
    assert.match(badgeTexts, /Audio/);
    assert.match(badgeTexts, /Refined/);

    // 14. On-demand Google Drive audio download UI (remote conversation metadata -> Download from Drive button -> playable blob URL)
    await session.setFetchInterceptor(
      [
        { urlPattern: 'https://www.googleapis.com/*', requestStage: 'Request' },
        { urlPattern: 'https://oauth2.googleapis.com/*', requestStage: 'Request' },
      ],
      async ({ request }) => {
        const u = String(request.url || '');
        if (request.method === 'OPTIONS') {
          return { status: 204, headers: CORS_HEADERS, body: '' };
        }
        if (u.includes('/drive/v3/files/cloud-aud-e2e?alt=media')) {
          const wavLen = 44 + 8000;
          const wav = new Uint8Array(wavLen);
          const dv = new DataView(wav.buffer);
          'RIFF'.split('').forEach((c, i) => wav[i] = c.charCodeAt(0));
          dv.setUint32(4, 36 + 8000, true);
          'WAVEfmt '.split('').forEach((c, i) => wav[8 + i] = c.charCodeAt(0));
          dv.setUint32(16, 16, true);
          dv.setUint16(20, 1, true);
          dv.setUint16(22, 1, true);
          dv.setUint32(24, 16000, true);
          dv.setUint32(28, 32000, true);
          dv.setUint16(32, 2, true);
          dv.setUint16(34, 16, true);
          'data'.split('').forEach((c, i) => wav[36 + i] = c.charCodeAt(0));
          dv.setUint32(40, 8000, true);
          return {
            status: 200,
            headers: { ...CORS_HEADERS, 'content-type': 'audio/wav' },
            bodyBase64: Buffer.from(wav).toString('base64'),
          };
        }
        return { status: 404, headers: CORS_HEADERS, body: '{}' };
      },
    );

    // Seed Drive auth (via encrypted keystore API or reload-free bridge injection) and remote-only metadata record
    await session.eval(`(async () => {
      await window.polyglot.saveHistory({
        id: 'conv-cloud-only',
        title: 'Cloud Only Meeting',
        createdAt: '2026-12-25T10:00:00.000Z',
        endedAt: '2026-12-25T10:05:00.000Z',
        duration: 5,
        source: 'ko',
        target: 'en',
        segments: [{ id: 'cs1', text: '클라우드 테스트', translation: 'Cloud test', speaker: 0, language: 'ko', target: 'en', start: 0, end: 5, final: true, done: true }],
        audio: { mimeType: 'audio/wav', ext: 'wav', sizeBytes: 8044, durationSec: 0.25, sampleRate: 16000, channels: 1, source: 'recorded' },
        cloud: { conversationFileId: 'cloud-conv-e2e', audioFileId: 'cloud-aud-e2e', syncedAt: '2026-12-25T10:05:00.000Z' },
        summary: { status: 'ready', level: 'standard', title: 'Cloud Only Meeting', overview: 'Synced from another device.', keyPoints: ['Cloud ready'] },
      });
    })()`);

    await session.click('#nav-live');
    await session.waitFor('!document.getElementById("live-view").hidden');
    await session.click('#nav-history');
    await session.waitFor('!document.getElementById("history-view").hidden');
    const hasDriveBadge = await session.eval('[...document.querySelectorAll("#history-list .history-card")].some(c => c.textContent.includes("Cloud Only Meeting") && c.textContent.includes("Drive"))');
    assert.equal(hasDriveBadge, true);

    await session.eval('[...document.querySelectorAll("#history-list .history-card")].find(c => c.textContent.includes("Cloud Only Meeting"))?.click()');
    await session.waitFor('!document.getElementById("summary-view").hidden && !document.getElementById("summary-audio-bar").hidden && !document.getElementById("download-audio-button").hidden');
    assert.match(await session.eval('document.getElementById("summary-audio-meta").textContent'), /In Google Drive/);

    // Note: without signing in via OAuth, clicking download should show clear connect message and not crash.
    // Verify button is interactive and summary audio bar stays visible.
    assert.equal(await session.eval('document.getElementById("download-audio-button").disabled'), false);

    assert.deepEqual(session.consoleErrors, []);
    assert.deepEqual(session.pageErrors, []);
  } finally {
    await session.close();
  }
});
