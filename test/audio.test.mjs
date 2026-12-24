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

function loadWavFixture(relPath) {
  const buf = fs.readFileSync(path.resolve(import.meta.dirname, relPath));
  assert.equal(buf.toString('ascii', 0, 4), 'RIFF');
  assert.equal(buf.toString('ascii', 8, 12), 'WAVE');
  const sr = buf.readUInt32LE(24);
  const dataOffset = 44;
  const dataLen = buf.readUInt32LE(40);
  const sampleCount = Math.floor(dataLen / 2);
  const samples = new Float32Array(sampleCount);
  for (let i = 0; i < sampleCount; i++) {
    samples[i] = buf.readInt16LE(dataOffset + i * 2) / 32768;
  }
  return { sampleRate: sr, samples };
}

function runCoreOnFloat32(noiseMode, inputSamples, sr = 16000) {
  const core = new PcmGateCore({ sampleRate: sr, noiseMode });
  const blockSize = 1024;
  const chunks = [];
  const gains = [];
  let total = 0;
  for (let offset = 0; offset < inputSamples.length; offset += blockSize) {
    const end = Math.min(inputSamples.length, offset + blockSize);
    const out = core.process(inputSamples.subarray(offset, end));
    gains.push(core.ffCurrentGain ?? core.currentGain ?? 1);
    for (const pkt of out) {
      if (!pkt.audio) continue;
      const arr = new Int16Array(pkt.audio);
      chunks.push(arr);
      total += arr.length;
    }
  }
  const flushed = core.flush();
  if (flushed?.audio) {
    const arr = new Int16Array(flushed.audio);
    chunks.push(arr);
    total += arr.length;
  }
  const merged = new Int16Array(total);
  let pos = 0;
  for (const c of chunks) {
    merged.set(c, pos);
    pos += c.length;
  }
  return { pcm: merged, core, gains };
}

function runVadOnInt16(samples, sr = 16000) {
  const utterances = [];
  const vad = new VadSegmenter({ sampleRate: sr, onUtterance: u => utterances.push(u) });
  const pcmBytes = int16ToUint8(samples);
  for (let offset = 0; offset < pcmBytes.byteLength; offset += 2048) {
    vad.push(pcmBytes.subarray(offset, Math.min(pcmBytes.byteLength, offset + 2048)));
  }
  vad.flush();
  return utterances;
}

function peakAbsInt16(samples, startSample = 0, endSample = samples.length) {
  let maxAbs = 0;
  for (let i = Math.max(0, startSample); i < Math.min(samples.length, endSample); i++) {
    const a = Math.abs(samples[i]);
    if (a > maxAbs) maxAbs = a;
  }
  return maxAbs;
}

function maxNormalizedCrossCorr(refSamples, outInt16, maxLag = 256) {
  let best = -1;
  const start = Math.floor(refSamples.length * 0.35);
  const end = Math.floor(refSamples.length * 0.80);
  for (let lag = 0; lag <= maxLag; lag++) {
    let dot = 0;
    let eRef = 0;
    let eOut = 0;
    for (let i = start; i < end && i + lag < outInt16.length; i++) {
      const r = refSamples[i];
      const o = outInt16[i + lag] / 32768;
      dot += r * o;
      eRef += r * r;
      eOut += o * o;
    }
    const denom = Math.sqrt(eRef * eOut);
    if (denom > 0) {
      const corr = dot / denom;
      if (corr > best) best = corr;
    }
  }
  return best;
}

function int16SliceRms(samples, startSec, endSec, sr = 16000) {
  const s0 = Math.max(0, Math.floor(startSec * sr));
  const s1 = Math.min(samples.length, Math.floor(endSec * sr));
  let e = 0;
  for (let i = s0; i < s1; i++) {
    const n = samples[i] / 32768;
    e += n * n;
  }
  return s1 > s0 ? Math.sqrt(e / (s1 - s0)) : 0;
}

function int16ToUint8(samples) {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < samples.length; i++) view.setInt16(i * 2, samples[i], true);
  return bytes;
}

test('PolyglotAudioDSP far-field disables noiseSuppression and builds presence-boosted chain without compressor', () => {
  const constraints = PolyglotAudioDSP.getMediaConstraints('default', 'far-field');
  assert.equal(constraints.noiseSuppression, false);
  assert.equal(constraints.echoCancellation, false);
  assert.equal(constraints.autoGainControl, true);

  const created = [];
  const mockCtx = {
    createBiquadFilter: () => {
      const node = { kind: 'biquad', type: '', frequency: { value: 0 }, Q: { value: 0 }, gain: { value: 0 }, connect() {}, disconnect() {} };
      created.push(node);
      return node;
    },
    createDynamicsCompressor: () => { throw new Error('far-field must not insert DynamicsCompressor before worklet AGC'); },
  };
  const src = { connect() {}, disconnect() {} };
  const chain = PolyglotAudioDSP.createVoiceChain(mockCtx, src, 'far-field');
  assert.equal(created.length, 3);
  assert.equal(created[0].type, 'highpass');
  assert.equal(created[0].frequency.value, 110);
  assert.equal(created[1].type, 'peaking');
  assert.equal(created[1].frequency.value, 2600);
  assert.equal(created[1].gain.value, 4.5);
  assert.equal(created[2].type, 'lowpass');
  assert.equal(created[2].frequency.value, 7200);
  assert.equal(chain.outputNode, created[2]);
});

test('far-field Gate 1: natural multi-speaker Scrum 261223 room boost and VadSegmenter capture', () => {
  const meta = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, 'fixtures/scrum-261223-farfield.json'), 'utf8'));
  const { sampleRate: sr, samples } = loadWavFixture('fixtures/scrum-261223-farfield.wav');
  assert.equal(sr, 16000);
  const [sil0, sil1] = meta.silenceRangeSec;
  const [sp0, sp1] = meta.speechRangeSec;

  const vfNat = runCoreOnFloat32('voice-focus', samples, sr);
  const rawNat = runCoreOnFloat32('raw-dialogue', samples, sr);
  const ffNat = runCoreOnFloat32('far-field', samples, sr);
  const vfNatRms = int16SliceRms(vfNat.pcm, sp0, sp1, sr);
  const rawNatRms = int16SliceRms(rawNat.pcm, sp0, sp1, sr);
  const ffNatRms = int16SliceRms(ffNat.pcm, sp0, sp1, sr);
  const ffNatSilRms = int16SliceRms(ffNat.pcm, sil0, sil1, sr);

  assert.ok(ffNatRms >= 0.04, `expected natural far-field speech RMS >= 0.04, got ${ffNatRms.toFixed(5)}`);
  assert.ok(ffNatRms >= rawNatRms * 5.0, `expected natural far-field >= raw*5.0 (+14 dB), got ff=${ffNatRms.toFixed(5)} raw=${rawNatRms.toFixed(5)}`);
  assert.ok(ffNatRms >= vfNatRms * 8.0, `expected natural far-field >= voice-focus*8.0 (+18 dB), got ff=${ffNatRms.toFixed(5)} vf=${vfNatRms.toFixed(5)}`);
  assert.ok(ffNatSilRms < 0.003, `expected preceding 2s office silence < 0.003, got ${ffNatSilRms.toFixed(5)}`);
  assert.ok(runVadOnInt16(ffNat.pcm, sr).length >= 1, 'expected far-field output to trigger VadSegmenter');

  // Multi-speaker (3 distinct real Korean speakers from Scrum 261223).
  const msMeta = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, 'fixtures/scrum-261223-multispeaker.json'), 'utf8'));
  const ms = loadWavFixture('fixtures/scrum-261223-multispeaker.wav');
  const msRaw = runCoreOnFloat32('raw-dialogue', ms.samples, sr);
  const msFf = runCoreOnFloat32('far-field', ms.samples, sr);
  assert.equal(msMeta.speakers.length, 3);
  for (const spk of msMeta.speakers) {
    const [a, b] = spk.rangeSec;
    const rawRms = int16SliceRms(msRaw.pcm, a, b, sr);
    const ffRms = int16SliceRms(msFf.pcm, a, b, sr);
    assert.ok(ffRms >= 0.04, `expected speaker ${spk.id} far-field RMS >= 0.04, got ${ffRms.toFixed(5)}`);
    assert.ok(ffRms >= rawRms * 3.0, `expected speaker ${spk.id} far-field >= raw*3.0 (+9.5 dB), got ff=${ffRms.toFixed(5)} raw=${rawRms.toFixed(5)}`);
  }
});

test('far-field Gate 2: realistic low-SNR (-10 dB over 100% room noise) and multi-tap reverberant speech', () => {
  const meta = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, 'fixtures/scrum-261223-farfield.json'), 'utf8'));
  const { sampleRate: sr, samples } = loadWavFixture('fixtures/scrum-261223-farfield.wav');
  const realSil = samples.subarray(0, Math.floor(2 * sr));
  const activeStart = Math.floor((meta.activeSpeechRangeSec?.[0] ?? 2.4) * sr);
  const activeSpeech = samples.subarray(activeStart);

  // 1. Low-SNR: speech-only attenuated -10 dB (0.316x) mixed over 100% unattenuated office room noise.
  const lowSnr = new Float32Array(realSil.length + activeSpeech.length);
  lowSnr.set(realSil, 0);
  for (let i = 0; i < activeSpeech.length; i++) {
    lowSnr[realSil.length + i] = realSil[i % realSil.length] + activeSpeech[i] * 0.316;
  }
  const lowVf = runCoreOnFloat32('voice-focus', lowSnr, sr);
  const lowRaw = runCoreOnFloat32('raw-dialogue', lowSnr, sr);
  const lowFf = runCoreOnFloat32('far-field', lowSnr, sr);
  const spEndSec = lowSnr.length / sr;
  const lowVfRms = int16SliceRms(lowVf.pcm, 2.0, spEndSec, sr);
  const lowRawRms = int16SliceRms(lowRaw.pcm, 2.0, spEndSec, sr);
  const lowFfRms = int16SliceRms(lowFf.pcm, 2.0, spEndSec, sr);
  const lowFfSilRms = int16SliceRms(lowFf.pcm, 0.0, 2.0, sr);

  assert.ok(lowFfRms >= lowRawRms * 4.0, `expected low-SNR far-field >= raw*4.0 (+12 dB), got ff=${lowFfRms.toFixed(5)} raw=${lowRawRms.toFixed(5)}`);
  assert.ok(lowFfRms >= lowVfRms * 6.0, `expected low-SNR far-field >= voice-focus*6.0, got ff=${lowFfRms.toFixed(5)} vf=${lowVfRms.toFixed(5)}`);
  assert.ok(lowFfSilRms < 0.003, `expected low-SNR silence < 0.003, got ${lowFfSilRms.toFixed(5)}`);
  assert.ok(runVadOnInt16(lowFf.pcm, sr).length >= 1, 'expected low-SNR far-field output to trigger VadSegmenter');

  // 2. Reverberant room: 6-tap decaying reflections (RT60 ~0.5s) mixed over 100% real office noise.
  const rev = new Float32Array(realSil.length + activeSpeech.length);
  rev.set(realSil, 0);
  const taps = [[0, 1.0], [190, 0.45], [410, 0.32], [790, 0.22], [1310, 0.14], [2100, 0.08]];
  for (let i = 0; i < activeSpeech.length; i++) {
    let s = realSil[i % realSil.length];
    for (const [d, g] of taps) {
      if (i >= d) s += activeSpeech[i - d] * g * 0.5;
    }
    rev[realSil.length + i] = s;
  }
  const revRaw = runCoreOnFloat32('raw-dialogue', rev, sr);
  const revFf = runCoreOnFloat32('far-field', rev, sr);
  const revRawRms = int16SliceRms(revRaw.pcm, 2.0, rev.length / sr, sr);
  const revFfRms = int16SliceRms(revFf.pcm, 2.0, rev.length / sr, sr);
  assert.ok(revFfRms >= revRawRms * 4.0, `expected reverberant far-field >= raw*4.0 (+12 dB), got ff=${revFfRms.toFixed(5)} raw=${revRawRms.toFixed(5)}`);
  assert.ok(runVadOnInt16(revFf.pcm, sr).length >= 1, 'expected reverberant far-field output to trigger VadSegmenter');
});

test('far-field Gate 3: near-speaker to far-speaker handoff recovers immediately without cutting distant voice', () => {
  const meta = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, 'fixtures/scrum-261223-farfield.json'), 'utf8'));
  const { sampleRate: sr, samples } = loadWavFixture('fixtures/scrum-261223-farfield.wav');
  const realSil = samples.subarray(0, Math.floor(2 * sr));
  const activeStart = Math.floor((meta.activeSpeechRangeSec?.[0] ?? 2.4) * sr);
  const activeSpeech = samples.subarray(activeStart);

  // [2.0s real silence] + [2.0s loud close speaker (12x)] + [0.4s real silence] + [3.5s quiet far speaker (1x)]
  const handoff = new Float32Array(Math.floor(7.9 * sr));
  handoff.set(realSil, 0);
  for (let i = 0; i < 2 * sr; i++) {
    handoff[2 * sr + i] = Math.max(-0.9, Math.min(0.9, activeSpeech[i] * 12));
  }
  handoff.set(realSil.subarray(0, Math.floor(0.4 * sr)), 4 * sr);
  handoff.set(activeSpeech.subarray(0, Math.floor(3.5 * sr)), Math.floor(4.4 * sr));

  const hoRaw = runCoreOnFloat32('raw-dialogue', handoff, sr);
  const hoFf = runCoreOnFloat32('far-field', handoff, sr);

  const openRawRms = int16SliceRms(hoRaw.pcm, 4.4, 4.9, sr);
  const openFfRms = int16SliceRms(hoFf.pcm, 4.4, 4.9, sr);
  const fullRawRms = int16SliceRms(hoRaw.pcm, 4.4, 7.9, sr);
  const fullFfRms = int16SliceRms(hoFf.pcm, 4.4, 7.9, sr);

  assert.ok(openFfRms >= openRawRms * 2.5, `expected first 0.5s after handoff >= raw*2.5 (+8 dB), got ff=${openFfRms.toFixed(5)} raw=${openRawRms.toFixed(5)}`);
  assert.ok(fullFfRms >= fullRawRms * 5.0, `expected full 3.5s after handoff >= raw*5.0 (+14 dB), got ff=${fullFfRms.toFixed(5)} raw=${fullRawRms.toFixed(5)}`);
  assert.ok(fullFfRms >= 0.04, `expected full 3.5s after handoff RMS >= 0.04, got ${fullFfRms.toFixed(5)}`);
});

test('far-field Gate 4: rejects keyboard/mouse clicks, 6s real office silence, and HVAC hum', () => {
  const meta = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, 'fixtures/scrum-261223-farfield.json'), 'utf8'));
  const { sampleRate: sr, samples } = loadWavFixture('fixtures/scrum-261223-farfield.wav');

  // 1. Real 6s office silence.
  const silLen = Math.floor((meta.silenceRangeSec[1] - meta.silenceRangeSec[0]) * sr);
  const realSilence = new Float32Array(silLen * 3);
  for (let r = 0; r < 3; r++) realSilence.set(samples.subarray(0, silLen), r * silLen);

  const silOut = runCoreOnFloat32('far-field', realSilence, sr);
  const outSilRms = int16SliceRms(silOut.pcm, 0.5, 5.5, sr);
  assert.ok(outSilRms < 0.003, `expected room silence RMS < 0.003, got ${outSilRms.toFixed(5)}`);
  assert.ok(outSilRms / meta.silenceRms < 1.2, `expected silence ratio < 1.2 (strictly no noise pumping), got ${(outSilRms / meta.silenceRms).toFixed(3)}`);
  assert.equal(runVadOnInt16(silOut.pcm, sr).length, 0, 'pure real office silence must produce 0 false utterances');

  // 2. Steady synthetic 80 Hz + 200 Hz HVAC hum (4 seconds).
  const hum = new Float32Array(sr * 4);
  for (let i = 0; i < hum.length; i++) {
    const t = i / sr;
    hum[i] = 0.05 * Math.sin(2 * Math.PI * 80 * t) + 0.05 * Math.sin(2 * Math.PI * 200 * t);
  }
  const humOut = runCoreOnFloat32('far-field', hum, sr);
  assert.equal(runVadOnInt16(humOut.pcm, sr).length, 0, 'steady HVAC hum must produce 0 false utterances');

  // 3. Keyboard/mouse click transients (30 ms decaying broadband impulses every 0.6s over 5s real silence).
  const clicks = new Float32Array(sr * 5);
  for (let i = 0; i < clicks.length; i++) clicks[i] = samples[i % silLen];
  for (let t = 1.0; t < 4.5; t += 0.6) {
    const idx = Math.floor(t * sr);
    for (let k = 0; k < Math.floor(0.03 * sr); k++) {
      clicks[idx + k] += 0.08 * Math.exp(-k / 80) * (((k * 1103515245) % 1000) / 500 - 1);
    }
  }
  const clkRaw = runCoreOnFloat32('raw-dialogue', clicks, sr);
  const clkFf = runCoreOnFloat32('far-field', clicks, sr);
  const rawPeak = peakAbsInt16(clkRaw.pcm, sr, clkRaw.pcm.length);
  const ffPeak = peakAbsInt16(clkFf.pcm, sr, clkFf.pcm.length);
  const maxGainAfterWarmup = Math.max(...clkFf.gains.slice(16));
  assert.ok(ffPeak <= rawPeak * 1.25, `expected click peak <= raw*1.25, got ff=${ffPeak} raw=${rawPeak}`);
  assert.ok(maxGainAfterWarmup < 2.0, `expected click maxGain < 2.0 after warmup, got ${maxGainAfterWarmup.toFixed(2)}`);
  assert.equal(runVadOnInt16(clkFf.pcm, sr).length, 0, 'keyboard/mouse clicks must produce 0 false utterances');
});

test('far-field Gate 5: boosts short quiet distant reply (350 ms) and triggers VadSegmenter', () => {
  const { sampleRate: sr, samples } = loadWavFixture('fixtures/scrum-261223-farfield.wav');
  const realSil = samples.subarray(0, Math.floor(2 * sr));
  const reply = samples.subarray(Math.floor(2.6 * sr), Math.floor(2.95 * sr));
  const scene = new Float32Array(realSil.length + reply.length + sr);
  scene.set(realSil, 0);
  scene.set(reply, realSil.length);
  scene.set(realSil.subarray(0, sr), realSil.length + reply.length);

  const raw = runCoreOnFloat32('raw-dialogue', scene, sr);
  const ff = runCoreOnFloat32('far-field', scene, sr);
  const rawRms = int16SliceRms(raw.pcm, 2.0, 2.35, sr);
  const ffRms = int16SliceRms(ff.pcm, 2.0, 2.35, sr);
  assert.ok(ffRms >= rawRms * 3.0, `expected 350 ms reply >= raw*3.0 (+9.5 dB), got ff=${ffRms.toFixed(5)} raw=${rawRms.toFixed(5)}`);
  assert.ok(runVadOnInt16(ff.pcm, sr).length >= 1, 'expected 350 ms distant reply to trigger VadSegmenter');
});

test('far-field Gate 6: soft-limits sudden close-speaker burst and preserves harmonic waveform fidelity', () => {
  const { sampleRate: sr, samples } = loadWavFixture('fixtures/scrum-261223-farfield.wav');
  const burstLen = Math.round(sr * 0.5);
  const combined = new Float32Array(samples.length + burstLen);
  for (let i = 0; i < samples.length; i++) combined[i] = samples[i] * 0.125;
  for (let i = 0; i < burstLen; i++) {
    combined[samples.length + i] = 0.8 * Math.sin((2 * Math.PI * 1000 * i) / sr);
  }

  const { pcm, core } = runCoreOnFloat32('far-field', combined, sr);
  const burstPeak = peakAbsInt16(pcm, samples.length, pcm.length);
  assert.ok(burstPeak < 32600, `expected soft limiter to prevent clipping (<32600), got maxAbs=${burstPeak}`);
  assert.ok(core.ffAgcGain < 1.5, `expected AGC gain to duck <1.5 after close-speaker burst, got ${core.ffAgcGain.toFixed(3)}`);

  // Clean steady harmonic speech surrogate (500 Hz + 1200 Hz, 1.5s).
  const tone = new Float32Array(Math.floor(1.5 * sr));
  for (let i = 0; i < tone.length; i++) {
    const t = i / sr;
    tone[i] = 0.025 * Math.sin(2 * Math.PI * 500 * t) + 0.015 * Math.sin(2 * Math.PI * 1200 * t);
  }
  const toneFf = runCoreOnFloat32('far-field', tone, sr);
  const tonePeak = peakAbsInt16(toneFf.pcm);
  const corr = maxNormalizedCrossCorr(tone, toneFf.pcm, 256);
  assert.ok(tonePeak < 32600, `expected harmonic tone peak < 32600, got ${tonePeak}`);
  assert.ok(corr >= 0.85, `expected harmonic waveform cross-correlation >= 0.85, got ${corr.toFixed(4)}`);
});
