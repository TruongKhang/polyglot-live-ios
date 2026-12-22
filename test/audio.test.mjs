import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { SpeechSession } from '../www/js/speech.js';
import { encodeWav, VadSegmenter } from '../www/js/vad.js';
import { PcmGateCore } from '../www/js/audio-worklet.js';
import * as PolyglotAudioDSP from '../www/js/audio-dsp.js';

function pcmBlock(durationMs, amplitude = 0, sampleRate = 16000, freqHz = 1000) {
  const samples = Math.round((durationMs / 1000) * sampleRate);
  const bytes = new Uint8Array(samples * 2);
  if (amplitude !== 0) {
    const view = new DataView(bytes.buffer);
    for (let i = 0; i < samples; i++) {
      const value = Math.round(amplitude * Math.sin((2 * Math.PI * freqHz * i) / sampleRate));
      view.setInt16(i * 2, Math.max(-32768, Math.min(32767, value)), true);
    }
  }
  return bytes;
}

function mixBlocks(durationMs, tones, sampleRate = 16000) {
  const samples = Math.round((durationMs / 1000) * sampleRate);
  const bytes = new Uint8Array(samples * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < samples; i++) {
    let sum = 0;
    for (const [freqHz, amplitude] of tones) {
      sum += amplitude * Math.sin((2 * Math.PI * freqHz * i) / sampleRate);
    }
    view.setInt16(i * 2, Math.max(-32768, Math.min(32767, Math.round(sum))), true);
  }
  return bytes;
}

function rmsOfInt16(samples) {
  let energy = 0;
  for (let i = 0; i < samples.length; i++) {
    const n = samples[i] / 32768;
    energy += n * n;
  }
  return Math.sqrt(energy / samples.length);
}

function readAscii(bytes, start, end) {
  return String.fromCharCode(...bytes.subarray(start, end));
}

function loadWorkletProcessor(sr = 16000) {
  let Processor;
  let registeredName = '';
  const output = [];
  const context = {
    AudioWorkletProcessor: class {
      constructor() {
        this.port = { postMessage: data => output.push(data) };
      }
    },
    registerProcessor: (name, implementation) => {
      registeredName = name;
      Processor = implementation;
    },
    Int16Array,
    Math,
    sampleRate: sr,
  };
  const workletPath = path.resolve(import.meta.dirname, '../www/js/audio-worklet.js');
  const source = fs.readFileSync(workletPath, 'utf8').replace(/\bexport\s*\{[^}]*\};?\s*$/, '');
  vm.runInNewContext(source, context);
  return { Processor, registeredName, output };
}

test('PcmGateCore imports cleanly without AudioWorkletProcessor, emits 1024-sample packets, and flushes tails', () => {
  assert.equal(typeof globalThis.AudioWorkletProcessor, 'undefined');
  const packets = [];
  const core = new PcmGateCore({
    sampleRate: 16000,
    noiseMode: 'passthrough',
    onPacket: pkt => packets.push(pkt),
  });

  const samples = new Float32Array(1024);
  samples[0] = -2;
  samples[1] = 2;
  const returned = core.process(samples);
  assert.equal(returned.length, 1);
  assert.equal(packets.length, 1);
  assert.equal(packets[0].audio.byteLength, 2048);
  const pcm = new Int16Array(packets[0].audio);
  assert.equal(pcm[0], -32768);
  assert.equal(pcm[1], 32767);

  core.process(new Float32Array(128).fill(0.5));
  const tail = core.flush();
  assert.equal(packets.length, 2);
  assert.equal(tail.audio.byteLength, 256);
  assert.equal(tail.flushed, true);

  const emptyFlush = core.flush();
  assert.equal(packets.length, 3);
  assert.equal(emptyFlush.audio, undefined);
  assert.equal(emptyFlush.flushed, true);
});

test('AudioWorklet PCMCapture registers pcm-capture and handles config & flush messages', () => {
  const { Processor, registeredName, output } = loadWorkletProcessor(16000);
  assert.equal(registeredName, 'pcm-capture');
  const capture = new Processor();
  const samples = new Float32Array(1024);
  samples[0] = -2;
  samples[1] = 2;
  capture.process([[samples]]);
  assert.equal(output.length, 1);
  assert.equal(output[0].audio.byteLength, 2048);
  const pcm = new Int16Array(output[0].audio);
  assert.equal(pcm[0], -32768);
  assert.equal(pcm[1], 32767);

  capture.process([[new Float32Array(128).fill(0.5)]]);
  capture.port.onmessage({ data: 'flush' });
  assert.equal(output.length, 2);
  assert.equal(output[1].audio.byteLength, 256);
  assert.equal(output[1].flushed, true);

  capture.port.onmessage({ data: 'flush' });
  assert.equal(output.length, 3);
  assert.equal(output[2].audio, undefined);
});

test('PcmGateCore voice-focus attenuates steady low-frequency hum near floorGain=0.18 while passing speech and switching modes', () => {
  const core = new PcmGateCore({ sampleRate: 16000, noiseMode: 'voice-focus' });
  assert.equal(core.floorGain, 0.18);

  const sr = 16000;
  const blockSize = 1024;
  let phase = 0;
  let lastHumRms = 0;
  let inputHumRms = 0;
  for (let p = 0; p < 19; p++) {
    const frame = new Float32Array(blockSize);
    let e = 0;
    for (let i = 0; i < blockSize; i++) {
      const t = (phase + i) / sr;
      const s = 0.25 * Math.sin(2 * Math.PI * 80 * t) + 0.25 * Math.sin(2 * Math.PI * 200 * t);
      frame[i] = s;
      e += s * s;
    }
    phase += blockSize;
    inputHumRms = Math.sqrt(e / blockSize);
    const out = core.process(frame);
    lastHumRms = rmsOfInt16(new Int16Array(out[out.length - 1].audio));
  }
  const humRatio = lastHumRms / inputHumRms;
  assert.ok(humRatio < 0.25, `expected steady hum to be attenuated by Wiener + gate, got ${humRatio.toFixed(3)}`);
  assert.ok(humRatio > 0.04, `expected soft attenuation (never hard-zeroed), got ${humRatio.toFixed(3)}`);

  let inputSpeechRms = 0;
  let lastSpeechRms = 0;
  for (let p = 0; p < 8; p++) {
    const frame = new Float32Array(blockSize);
    let e = 0;
    for (let i = 0; i < blockSize; i++) {
      const t = (phase + i) / sr;
      const s = 0.35 * Math.sin(2 * Math.PI * 1000 * t);
      frame[i] = s;
      e += s * s;
    }
    phase += blockSize;
    inputSpeechRms = Math.sqrt(e / blockSize);
    const out = core.process(frame);
    lastSpeechRms = rmsOfInt16(new Int16Array(out[out.length - 1].audio));
  }
  const speechRatio = lastSpeechRms / inputSpeechRms;
  assert.ok(speechRatio > 0.85, `expected speech-band signal near full level, got ${speechRatio.toFixed(3)}`);

  // Switching to raw-dialogue via setNoiseMode or worklet 'config' passes low-frequency hum unattenuated.
  const { Processor, output } = loadWorkletProcessor(16000);
  const rawCapture = new Processor();
  rawCapture.port.onmessage({ data: { type: 'config', noiseMode: 'voice-focus' } });
  rawCapture.port.onmessage({ data: { type: 'config', noiseMode: 'raw-dialogue' } });
  let rawHumRatio = 0;
  for (let p = 0; p < 12; p++) {
    const frame = new Float32Array(blockSize);
    let e = 0;
    for (let i = 0; i < blockSize; i++) {
      const t = (p * blockSize + i) / sr;
      const s = 0.25 * Math.sin(2 * Math.PI * 80 * t) + 0.25 * Math.sin(2 * Math.PI * 200 * t);
      frame[i] = s;
      e += s * s;
    }
    rawCapture.process([[frame]]);
    rawHumRatio = rmsOfInt16(new Int16Array(output[output.length - 1].audio)) / Math.sqrt(e / blockSize);
  }
  assert.ok(rawHumRatio > 0.98, `expected raw-dialogue pass-through, got ${rawHumRatio.toFixed(3)}`);
});

test('speech transport sends PCM bytes exactly and rejects invalid or oversized packets', () => {
  const speech = new SpeechSession({ sttProvider: 'deepgram' }, {}, () => {});
  const sent = [];
  speech.socket = { readyState: 1, bufferedAmount: 0, send: bytes => sent.push(bytes), terminate() {} };
  speech.audio(new Int16Array([-32768, 32767]).buffer);
  speech.audio(new Uint8Array(3).buffer);
  speech.audio(new Uint8Array(65538).buffer);
  assert.equal(sent.length, 1);
  assert.deepEqual([...sent[0]], [0, 128, 255, 127]);
  speech.stopping = true;
  speech.audio(new Int16Array([1, 2]).buffer);
  assert.equal(sent.length, 1);
  speech.dispose();
});

test('audio backpressure stops the stream and reports lost real-time connectivity', () => {
  const events = [];
  const sent = [];
  const speech = new SpeechSession({ sttProvider: 'deepgram' }, {}, event => events.push(event));
  speech.socket = { readyState: 1, bufferedAmount: 2 * 1024 * 1024, send: bytes => sent.push(bytes), terminate() {} };
  speech.audio(new Int16Array([1, 2]).buffer);
  assert.equal(speech.stopping, true);
  assert.match(events[0].message, /too slow/);
  assert.equal(JSON.parse(sent[0]).type, 'CloseStream');
  speech.dispose();
});

test('encodeWav writes a valid 44-byte RIFF/WAVE header around PCM16 data', () => {
  const pcm = new Uint8Array([1, 0, 255, 127]);
  const wav = encodeWav(pcm, 16000, 1);
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  assert.equal(wav.byteLength, 48);
  assert.equal(readAscii(wav, 0, 4), 'RIFF');
  assert.equal(view.getUint32(4, true), 40);
  assert.equal(readAscii(wav, 8, 12), 'WAVE');
  assert.equal(view.getUint32(24, true), 16000);
  assert.equal(view.getUint32(28, true), 32000);
  assert.equal(view.getUint16(34, true), 16);
  assert.equal(readAscii(wav, 36, 40), 'data');
  assert.equal(view.getUint32(40, true), 4);
  assert.deepEqual([...wav.subarray(44)], [1, 0, 255, 127]);
});

test('VadSegmenter includes pre-roll, trims trailing silence, soft-splits breath pauses, and drops short clicks', () => {
  const utterances = [];
  const vad = new VadSegmenter({
    sampleRate: 16000,
    preRollMs: 200,
    silenceMs: 450,
    softSplitMs: 900,
    softSilenceMs: 180,
    minSpeechMs: 250,
    maxUtteranceMs: 1400,
    keepTrailingSilenceMs: 130,
    onUtterance: item => utterances.push(item),
  });

  vad.push(pcmBlock(128, 10000));
  vad.push(pcmBlock(512, 0));
  assert.equal(utterances.length, 0);

  vad.reset(5);
  for (let i = 0; i < 3; i++) vad.push(pcmBlock(64, 0));
  for (let i = 0; i < 6; i++) vad.push(pcmBlock(64, 10000));
  for (let i = 0; i < 8; i++) vad.push(pcmBlock(64, 0));
  assert.equal(utterances.length, 1);
  assert.equal(utterances[0].start, 5);
  assert.ok(utterances[0].duration < 0.85, 'excess trailing silence should be trimmed');
  assert.equal(readAscii(utterances[0].wav, 0, 4), 'RIFF');

  for (let i = 0; i < 13; i++) vad.push(pcmBlock(64, 10000));
  for (let i = 0; i < 3; i++) vad.push(pcmBlock(64, 0));
  assert.equal(utterances.length, 2);

  for (let i = 0; i < 23; i++) vad.push(pcmBlock(64, 10000));
  assert.equal(utterances.length, 3);

  for (let i = 0; i < 5; i++) vad.push(pcmBlock(64, 10000));
  vad.flush();
  assert.equal(utterances.length, 4);
});

test('adaptive VadSegmenter captures soft speech, short replies, and carries overlap on forced splits', () => {
  const utterances = [];
  const vad = new VadSegmenter({
    sampleRate: 16000,
    silenceMs: 380,
    softSplitMs: 900,
    softSilenceMs: 160,
    maxUtteranceMs: 700,
    forcedOverlapMs: 192,
    onUtterance: item => utterances.push(item),
  });

  for (let i = 0; i < 5; i++) vad.push(pcmBlock(64, 20));
  for (let i = 0; i < 3; i++) vad.push(pcmBlock(64, 350));
  for (let i = 0; i < 7; i++) vad.push(pcmBlock(64, 20));
  assert.equal(utterances.length, 1);
  assert.ok(utterances[0].duration >= 0.19);

  vad.reset(10);
  for (let i = 0; i < 11; i++) vad.push(pcmBlock(64, 8000));
  assert.equal(utterances.length, 2);
  assert.ok(vad.preRollBytes > 0, 'forced split should retain boundary overlap in preRoll');
  assert.ok(vad.preRoll.length >= 3, 'overlap should preserve ~192ms of trailing chunks');

  for (let i = 0; i < 4; i++) vad.push(pcmBlock(64, 8000));
  vad.flush();
  assert.equal(utterances.length, 3);
  assert.ok(utterances[2].duration >= 0.44, 'second segment should include 192ms overlap + 256ms new speech');
});

test('PolyglotAudioDSP builds safe media constraints and voice processing chains', () => {
  const defaultConstraints = PolyglotAudioDSP.getMediaConstraints();
  assert.equal(defaultConstraints.deviceId, undefined);
  assert.equal(defaultConstraints.channelCount, 1);
  assert.equal(defaultConstraints.echoCancellation, false);
  assert.equal(defaultConstraints.noiseSuppression, true);
  assert.equal(defaultConstraints.autoGainControl, true);

  const rawConstraints = PolyglotAudioDSP.getMediaConstraints('mic-123', 'raw-dialogue');
  assert.deepEqual(rawConstraints.deviceId, { exact: 'mic-123' });
  assert.equal(rawConstraints.echoCancellation, false);
  assert.equal(rawConstraints.noiseSuppression, false);
  assert.equal(rawConstraints.autoGainControl, true);

  function createMockContext() {
    const created = [];
    const makeNode = kind => {
      const node = {
        kind,
        type: '',
        frequency: { value: 0 },
        Q: { value: 0 },
        gain: { value: 0 },
        threshold: { value: 0 },
        knee: { value: 0 },
        ratio: { value: 0 },
        attack: { value: 0 },
        release: { value: 0 },
        connectedTo: [],
        disconnected: 0,
        connect(target) { this.connectedTo.push(target); },
        disconnect() { this.disconnected++; },
      };
      created.push(node);
      return node;
    };
    return {
      created,
      createBiquadFilter: () => makeNode('biquad'),
      createDynamicsCompressor: () => makeNode('compressor'),
    };
  }

  const source = {
    connectedTo: [],
    disconnectedArgs: [],
    connect(target) { this.connectedTo.push(target); },
    disconnect(arg) { this.disconnectedArgs.push(arg); },
  };

  const focusCtx = createMockContext();
  const focusChain = PolyglotAudioDSP.createVoiceChain(focusCtx, source, 'voice-focus');
  assert.equal(focusCtx.created.length, 4);
  const [hp, peaking, lp, comp] = focusCtx.created;
  assert.equal(hp.type, 'highpass');
  assert.equal(hp.frequency.value, 105);
  assert.equal(hp.Q.value, 0.707);
  assert.equal(peaking.type, 'peaking');
  assert.equal(peaking.frequency.value, 2200);
  assert.equal(peaking.Q.value, 1.0);
  assert.equal(peaking.gain.value, 3.0);
  assert.equal(lp.type, 'lowpass');
  assert.equal(lp.frequency.value, 6800);
  assert.equal(lp.Q.value, 0.707);
  assert.equal(comp.kind, 'compressor');
  assert.equal(comp.threshold.value, -24);
  assert.equal(comp.knee.value, 18);
  assert.equal(comp.ratio.value, 3);
  assert.equal(comp.attack.value, 0.005);
  assert.equal(comp.release.value, 0.12);
  assert.equal(source.connectedTo[0], hp);
  assert.equal(hp.connectedTo[0], peaking);
  assert.equal(peaking.connectedTo[0], lp);
  assert.equal(lp.connectedTo[0], comp);
  assert.equal(focusChain.outputNode, comp);
  focusChain.disconnect();
  assert.equal(source.disconnectedArgs[0], hp);
  for (const node of focusCtx.created) assert.equal(node.disconnected, 1);

  const rawCtx = createMockContext();
  const rawSource = {
    connectedTo: [],
    disconnectedArgs: [],
    connect(target) { this.connectedTo.push(target); },
    disconnect(arg) { this.disconnectedArgs.push(arg); },
  };
  const rawChain = PolyglotAudioDSP.createVoiceChain(rawCtx, rawSource, 'raw-dialogue');
  assert.equal(rawCtx.created.length, 1);
  assert.equal(rawCtx.created[0].type, 'highpass');
  assert.equal(rawCtx.created[0].frequency.value, 85);
  assert.equal(rawChain.outputNode, rawCtx.created[0]);
  rawChain.disconnect();
  assert.equal(rawCtx.created[0].disconnected, 1);
});

test('VadSegmenter rejects steady bass/music hum and detects foreground voice mixed over background noise', () => {
  const utterances = [];
  const vad = new VadSegmenter({
    sampleRate: 16000,
    silenceMs: 380,
    minSpeechMs: 180,
    onUtterance: item => utterances.push(item),
  });

  const bgTones = [[80, 3000], [200, 3000]];
  for (let i = 0; i < 64; i++) {
    vad.push(mixBlocks(64, bgTones));
  }
  vad.flush();
  assert.equal(utterances.length, 0, 'pure low-frequency background music/hum must not trigger utterances');
  assert.ok(vad.voiceNoiseFloor >= 0.0015 && vad.voiceNoiseFloor <= 0.06);

  const speechOverBg = [[80, 3000], [200, 3000], [1000, 4500], [1800, 2500]];
  for (let i = 0; i < 10; i++) vad.push(mixBlocks(64, bgTones));
  for (let i = 0; i < 8; i++) vad.push(mixBlocks(64, speechOverBg));
  for (let i = 0; i < 8; i++) vad.push(mixBlocks(64, bgTones));
  assert.equal(utterances.length, 1, 'foreground voice-band speech over background noise must be detected');
  assert.ok(utterances[0].duration >= 0.5);

  const fixedUtterances = [];
  const fixedVad = new VadSegmenter({
    sampleRate: 16000,
    speechThreshold: 0.05,
    silenceMs: 300,
    minSpeechMs: 180,
    onUtterance: item => fixedUtterances.push(item),
  });
  for (let i = 0; i < 6; i++) fixedVad.push(mixBlocks(64, bgTones));
  for (let i = 0; i < 6; i++) fixedVad.push(pcmBlock(64, 0));
  assert.equal(fixedUtterances.length, 1, 'fixedSpeechThreshold should still trigger on broadband RMS');
});
