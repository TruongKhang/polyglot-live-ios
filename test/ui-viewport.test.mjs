import { test } from 'node:test';
import assert from 'node:assert/strict';
import { launchCdpSession } from './helpers/cdp-harness.mjs';

const VIEWPORTS = [
  // Portrait iPhone 13-17 matrix
  { name: 'iPhone 13 mini', width: 375, height: 812, safeTop: 50, safeBottom: 34, safeLeft: 0, safeRight: 0 },
  { name: 'iPhone 13 / 14', width: 390, height: 844, safeTop: 47, safeBottom: 34, safeLeft: 0, safeRight: 0 },
  { name: 'iPhone 14 Pro / 15 / 16', width: 393, height: 852, safeTop: 59, safeBottom: 34, safeLeft: 0, safeRight: 0 },
  { name: 'iPhone 16 Pro / 17 / 17 Pro', width: 402, height: 874, safeTop: 62, safeBottom: 34, safeLeft: 0, safeRight: 0 },
  { name: 'iPhone 17 Air', width: 420, height: 912, safeTop: 62, safeBottom: 34, safeLeft: 0, safeRight: 0 },
  { name: 'iPhone 13 Pro Max / 14 Plus', width: 428, height: 926, safeTop: 47, safeBottom: 34, safeLeft: 0, safeRight: 0 },
  { name: 'iPhone 14 Pro Max / 15 Plus / 16 Plus', width: 430, height: 932, safeTop: 59, safeBottom: 34, safeLeft: 0, safeRight: 0 },
  { name: 'iPhone 16 Pro Max / 17 Pro Max', width: 440, height: 956, safeTop: 62, safeBottom: 34, safeLeft: 0, safeRight: 0 },
  // Landscape iPhone 13-17 matrix
  { name: 'iPhone 13 mini Landscape', width: 812, height: 375, safeTop: 0, safeBottom: 21, safeLeft: 50, safeRight: 50 },
  { name: 'iPhone 13 / 14 Landscape', width: 844, height: 390, safeTop: 0, safeBottom: 21, safeLeft: 47, safeRight: 47 },
  { name: 'iPhone 16 Pro / 17 Landscape', width: 874, height: 402, safeTop: 0, safeBottom: 21, safeLeft: 62, safeRight: 62 },
  { name: 'iPhone 17 Pro Max Landscape', width: 956, height: 440, safeTop: 0, safeBottom: 21, safeLeft: 62, safeRight: 62 },
];

async function assertLayoutHealthy(session, label, controlSelectors, { checkVertical = true } = {}) {
  const report = await session.eval(`(() => {
    const selectors = ${JSON.stringify(controlSelectors)};
    const innerWidth = window.innerWidth;
    const innerHeight = window.innerHeight;
    const scrollWidth = document.documentElement.scrollWidth;
    const rects = [];
    const clipped = [];

    for (const sel of selectors) {
      const el = document.querySelector(sel);
      if (!el) continue;
      const style = getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') continue;
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      const item = { sel, left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
      rects.push(item);
      if (r.left < -1 || r.right > innerWidth + 1) {
        clipped.push({ ...item, reason: 'horizontal-clip', innerWidth });
      }
      if (${checkVertical ? 'true' : 'false'} && (r.top < -1 || r.bottom > innerHeight + 1)) {
        clipped.push({ ...item, reason: 'vertical-clip', innerHeight });
      }
    }

    const overlaps = [];
    for (let i = 0; i < rects.length; i++) {
      for (let j = i + 1; j < rects.length; j++) {
        const a = rects[i];
        const b = rects[j];
        const overlapX = Math.min(a.right, b.right) - Math.max(a.left, b.left);
        const overlapY = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
        if (overlapX > 2 && overlapY > 2) {
          overlaps.push({ a: a.sel, b: b.sel, overlapX, overlapY });
        }
      }
    }

    return { innerWidth, innerHeight, scrollWidth, clipped, overlaps, checkedCount: rects.length };
  })()`);

  assert.ok(
    report.scrollWidth <= report.innerWidth + 1,
    `${label}: horizontal overflow scrollWidth=${report.scrollWidth} > innerWidth=${report.innerWidth}`,
  );
  assert.deepEqual(report.clipped, [], `${label}: clipped controls detected`);
  assert.deepEqual(report.overlaps, [], `${label}: overlapping controls detected`);
  assert.ok(report.checkedCount > 0, `${label}: expected at least one visible control`);
}

test('iPhone 13-17 portrait and landscape viewport layout, safe-areas, and dialogs render without clipping or overlap', async () => {
  const session = await launchCdpSession();

  try {
    await session.navigate();
    await session.waitFor('typeof window.polyglot === "object"');

    // Seed one history record (with saved WAV audio) so History, Summary, Audio bar, and Full script views have realistic content.
    await session.eval(`(async () => {
      const wavLen = 44 + 16000;
      const wav = new Uint8Array(wavLen);
      const dv = new DataView(wav.buffer);
      'RIFF'.split('').forEach((c, i) => wav[i] = c.charCodeAt(0));
      dv.setUint32(4, 36 + 16000, true);
      'WAVEfmt '.split('').forEach((c, i) => wav[8 + i] = c.charCodeAt(0));
      dv.setUint32(16, 16, true);
      dv.setUint16(20, 1, true);
      dv.setUint16(22, 1, true);
      dv.setUint32(24, 16000, true);
      dv.setUint32(28, 32000, true);
      dv.setUint16(32, 2, true);
      dv.setUint16(34, 16, true);
      'data'.split('').forEach((c, i) => wav[36 + i] = c.charCodeAt(0));
      dv.setUint32(40, 16000, true);

      const db = await new Promise((resolve, reject) => {
        const req = indexedDB.open('polyglot-live-db', 2);
        req.onupgradeneeded = () => {
          const d = req.result;
          if (!d.objectStoreNames.contains('conversations')) d.createObjectStore('conversations', { keyPath: 'id' });
          if (!d.objectStoreNames.contains('keystore')) d.createObjectStore('keystore', { keyPath: 'id' });
          if (!d.objectStoreNames.contains('recordings')) d.createObjectStore('recordings', { keyPath: 'id' });
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      await new Promise((resolve, reject) => {
        const tx = db.transaction('recordings', 'readwrite');
        tx.objectStore('recordings').put({
          id: 'conv-viewport-seed',
          bytes: wav,
          meta: { mimeType: 'audio/wav', ext: 'wav', sizeBytes: wavLen, durationSec: 0.5, sampleRate: 16000, channels: 1, source: 'recorded' },
        });
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
      db.close();

      await window.polyglot.saveHistory({
        id: 'conv-viewport-seed',
        title: 'Design & API Sync',
        createdAt: '2026-12-19T10:00:00.000Z',
        endedAt: '2026-12-19T10:05:00.000Z',
        duration: 300,
        source: 'ko',
        target: 'en',
        audio: { mimeType: 'audio/wav', ext: 'wav', sizeBytes: wavLen, durationSec: 0.5, sampleRate: 16000, channels: 1, source: 'recorded' },
        segments: [
          { id: 's1', text: '오늘 회의에서 새 디자인을 확정합시다.', translation: 'Let us finalize the new design in today’s meeting.', speaker: 0, language: 'ko', target: 'en', start: 0, end: 4, final: true, done: true },
          { id: 's2', text: '네, 바로 정리해서 공유할게요.', translation: 'Yes, I will organize and share it right away.', speaker: 1, language: 'ko', target: 'en', start: 5, end: 9, final: true, done: true },
        ],
        summary: {
          status: 'ready',
          title: 'Design & API Sync',
          overview: 'Speakers agreed to finalize the new design and share notes immediately.',
          keyPoints: ['Finalize new design today', 'Share organized summary'],
          actionItems: ['Send final mockups to the team'],
        },
      });
    })()`);

    // Trigger sample conversation captions once for live/presentation checks.
    await session.click('#demo-button');
    await session.waitFor('document.querySelectorAll("#transcript .caption-row").length >= 1');

    for (const vp of VIEWPORTS) {
      await session.setViewport({ width: vp.width, height: vp.height, deviceScaleFactor: 3, mobile: true });
      await session.eval(`(() => {
        const root = document.documentElement.style;
        root.setProperty('--safe-top', '${vp.safeTop}px');
        root.setProperty('--safe-bottom', '${vp.safeBottom}px');
        root.setProperty('--safe-left', '${vp.safeLeft}px');
        root.setProperty('--safe-right', '${vp.safeRight}px');
      })()`);

      // 1. Standard Live view
      await session.click('#nav-live');
      await session.waitFor('!document.getElementById("live-view").hidden');
      await assertLayoutHealthy(session, `${vp.name} [Live]`, [
        '#sidebar-toggle', '#pin-button', '#export-format', '#export-button',
        '#source-language', '#swap-languages', '#target-language', '#focus-button', '#record-button',
      ]);

      // 2. Presentation view
      await session.click('#focus-button');
      await session.waitFor('document.body.classList.contains("presentation")');
      await assertLayoutHealthy(session, `${vp.name} [Presentation]`, [
        '#sidebar-toggle', '#pin-button', '#source-language', '#swap-languages',
        '#target-language', '#focus-button', '#record-button',
      ]);
      const sourceHidden = await session.eval(`(() => {
        const el = document.querySelector('#transcript .source-cell');
        return el ? getComputedStyle(el).display === 'none' : true;
      })()`);
      assert.equal(sourceHidden, true, `${vp.name} [Presentation]: source-cell must be hidden`);
      await session.click('#focus-button');

      // 3. History view
      await session.click('#nav-history');
      await session.waitFor('!document.getElementById("history-view").hidden && document.querySelectorAll("#history-list .history-card").length >= 1');
      await assertLayoutHealthy(session, `${vp.name} [History]`, [
        '#sidebar-toggle', '#pin-button', '#history-search', '#history-new-button', '.history-delete-btn',
      ]);

      // 4. Summary view + Audio bar + Full Script view
      await session.click('.history-card');
      await session.waitFor('!document.getElementById("summary-view").hidden && !document.getElementById("summary-cards").hidden && !document.getElementById("summary-audio-bar").hidden');
      await assertLayoutHealthy(session, `${vp.name} [Summary]`, [
        '#sidebar-toggle', '#pin-button', '#summary-back', '#summary-export-format',
        '#summary-export-button', '#toggle-script-button', '#summary-new-button',
        '#export-audio-button', '#improve-audio-button', '#summary-audio-player',
        '#summary-level-brief', '#summary-level-standard', '#summary-level-detailed',
        '#copy-summary-button', '#regenerate-summary-button',
      ], { checkVertical: false });

      await session.click('#toggle-script-button');
      await session.waitFor('!document.getElementById("summary-script-panel").hidden');
      await assertLayoutHealthy(session, `${vp.name} [Summary Script]`, [
        '#sidebar-toggle', '#pin-button', '#hide-script-button',
      ], { checkVertical: false });

      // 5. Sidebar drawer
      await session.click('#sidebar-toggle');
      await session.waitFor('document.body.classList.contains("sidebar-open") && getComputedStyle(document.getElementById("sidebar")).visibility === "visible" && document.getElementById("sidebar").getBoundingClientRect().left >= -1');
      await assertLayoutHealthy(session, `${vp.name} [Sidebar]`, [
        '#sidebar-close', '#nav-live', '#nav-history', '#new-session', '#connection-button',
      ], { checkVertical: false });
      await session.click('#sidebar-close');
      await session.waitFor('!document.body.classList.contains("sidebar-open")');

      // 6. Settings dialog & New conversation dialog
      await session.click('#connection-button');
      await session.waitFor('document.getElementById("settings-dialog").open === true');
      await assertLayoutHealthy(session, `${vp.name} [Settings Dialog]`, [
        '#close-settings', '#gemini-key', '#stt-provider', '#drive-client-id', '#drive-signin-button', '#forget-button', '#test-button',
      ], { checkVertical: false });
      await session.click('#close-settings');
      await session.waitFor('document.getElementById("settings-dialog").open === false');

      await session.click('#sidebar-toggle');
      await session.waitFor('document.body.classList.contains("sidebar-open")');
      await session.click('#new-session');
      await session.waitFor('document.getElementById("new-dialog").open === true');
      await assertLayoutHealthy(session, `${vp.name} [New Dialog]`, [
        '#new-source-language', '#new-target-language', '#cancel-new', '#confirm-new',
      ], { checkVertical: false });
      await session.click('#cancel-new');
      await session.waitFor('document.getElementById("new-dialog").open === false');
    }

    assert.deepEqual(session.consoleErrors, []);
    assert.deepEqual(session.pageErrors, []);
  } finally {
    await session.close();
  }
});
