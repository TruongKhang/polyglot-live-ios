function toUint8Array(input) {
  if (input instanceof Uint8Array) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  if (input instanceof ArrayBuffer) {
    return new Uint8Array(input);
  }
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  return new Uint8Array(input || 0);
}

function concatUint8Arrays(chunks, totalBytes) {
  let length = totalBytes;
  if (typeof length !== 'number') {
    length = 0;
    for (const c of chunks) length += c.byteLength;
  }
  const out = new Uint8Array(length);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

function writeAscii(bytes, offset, text) {
  for (let i = 0; i < text.length; i++) {
    bytes[offset + i] = text.charCodeAt(i);
  }
}

/**
 * Wraps little-endian signed 16-bit PCM bytes in a RIFF/WAVE header.
 */
function encodeWav(pcmBytes, sampleRate = 16000, channels = 1) {
  const pcm = toUint8Array(pcmBytes);
  const dataSize = pcm.byteLength;
  const out = new Uint8Array(44 + dataSize);
  const view = new DataView(out.buffer);
  const blockAlign = channels * 2;
  const byteRate = sampleRate * blockAlign;

  writeAscii(out, 0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeAscii(out, 8, 'WAVE');
  writeAscii(out, 12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 16, true);
  writeAscii(out, 36, 'data');
  view.setUint32(40, dataSize, true);

  out.set(pcm, 44);
  return out;
}

function makeHighpassBiquad(cutoffHz, sampleRate, q = Math.SQRT1_2) {
  const omega = (2 * Math.PI * Math.min(cutoffHz, sampleRate * 0.45)) / sampleRate;
  const cos = Math.cos(omega);
  const sin = Math.sin(omega);
  const alpha = sin / (2 * q);
  const a0 = 1 + alpha;
  return {
    b0: ((1 + cos) / 2) / a0,
    b1: -(1 + cos) / a0,
    b2: ((1 + cos) / 2) / a0,
    a1: (-2 * cos) / a0,
    a2: (1 - alpha) / a0,
    x1: 0, x2: 0, y1: 0, y2: 0,
  };
}

function makeLowpassBiquad(cutoffHz, sampleRate, q = Math.SQRT1_2) {
  const omega = (2 * Math.PI * Math.min(cutoffHz, sampleRate * 0.45)) / sampleRate;
  const cos = Math.cos(omega);
  const sin = Math.sin(omega);
  const alpha = sin / (2 * q);
  const a0 = 1 + alpha;
  return {
    b0: ((1 - cos) / 2) / a0,
    b1: (1 - cos) / a0,
    b2: ((1 - cos) / 2) / a0,
    a1: (-2 * cos) / a0,
    a2: (1 - alpha) / a0,
    x1: 0, x2: 0, y1: 0, y2: 0,
  };
}

function stepBiquad(f, x) {
  const y = f.b0 * x + f.b1 * f.x1 + f.b2 * f.x2 - f.a1 * f.y1 - f.a2 * f.y2;
  f.x2 = f.x1;
  f.x1 = x;
  f.y2 = f.y1;
  f.y1 = y;
  return y;
}

/**
 * Adaptive energy-based Voice Activity Detector that groups 16-bit mono PCM
 * packets into bounded utterances with voice-band (300–3400 Hz) gating,
 * pre-roll, soft breath-pause splitting, and trailing silence trimming.
 */
class VadSegmenter {
  constructor(options = {}) {
    this.sampleRate = options.sampleRate || 16000;
    this.fixedSpeechThreshold = Number.isFinite(options.speechThreshold) ? options.speechThreshold : null;
    this.minSpeechThreshold = options.minSpeechThreshold ?? 0.0055;
    this.initialNoiseFloor = options.initialNoiseFloor ?? 0.0025;
    this.maxVoiceNoiseFloor = options.maxVoiceNoiseFloor ?? 0.06;
    this.voiceStartRatio = options.voiceStartRatio ?? 0.35;
    this.voiceSustainRatio = options.voiceSustainRatio ?? 0.25;
    this.preRollMs = options.preRollMs ?? 300;
    this.silenceMs = options.silenceMs ?? 400;
    this.softSplitMs = options.softSplitMs ?? 2600;
    this.softSilenceMs = options.softSilenceMs ?? 160;
    this.minSpeechMs = options.minSpeechMs ?? 180;
    this.maxUtteranceMs = options.maxUtteranceMs ?? 4800;
    this.keepTrailingSilenceMs = options.keepTrailingSilenceMs ?? 150;
    this.forcedOverlapMs = options.forcedOverlapMs ?? 250;
    this.onUtterance = options.onUtterance || (() => {});

    this.maxPreRollBytes = Math.max(0, Math.round((this.preRollMs / 1000) * this.sampleRate) * 2);
    this.reset(0);
  }

  reset(offset = 0) {
    this.audioTime = Math.max(0, Number(offset) || 0);
    this.noiseFloor = this.initialNoiseFloor;
    this.voiceNoiseFloor = this.initialNoiseFloor;
    // Cascaded 300 Hz 4th-order Butterworth HP + 3400 Hz 2nd-order LP (voice-band 300–3400 Hz).
    this.voiceHp1 = makeHighpassBiquad(300, this.sampleRate, 0.5411961);
    this.voiceHp2 = makeHighpassBiquad(300, this.sampleRate, 1.3065630);
    this.voiceLp = makeLowpassBiquad(3400, this.sampleRate, Math.SQRT1_2);
    this.preRoll = [];
    this.preRollBytes = 0;
    this.activeChunks = [];
    this.activeBytes = 0;
    this.speechStart = this.audioTime;
    this.speaking = false;
    this.silenceAccumMs = 0;
    this.voicedMs = 0;
    this.trailingSilentChunks = 0;
  }

  push(pcmInput) {
    const viewSrc = toUint8Array(pcmInput);
    if (viewSrc.byteLength === 0 || viewSrc.byteLength % 2 !== 0) return;
    // Copy chunk bytes so caller buffer reuse/transfers cannot mutate queued audio.
    const chunk = new Uint8Array(viewSrc);

    const samples = chunk.byteLength / 2;
    const durationSec = samples / this.sampleRate;
    const durationMs = durationSec * 1000;
    const dataView = new DataView(chunk.buffer, chunk.byteOffset, chunk.byteLength);

    let energy = 0;
    let voiceEnergy = 0;
    for (let offset = 0; offset < chunk.byteLength; offset += 2) {
      const normalized = dataView.getInt16(offset, true) / 32768;
      energy += normalized * normalized;
      const filtered = stepBiquad(this.voiceLp, stepBiquad(this.voiceHp2, stepBiquad(this.voiceHp1, normalized)));
      voiceEnergy += filtered * filtered;
    }
    const rms = Math.sqrt(energy / samples);
    const rawVoiceRms = Math.sqrt(voiceEnergy / samples);
    // Clamp by broadband RMS so IIR filter decay tails never extend silence chunks.
    const voiceRms = Math.min(rawVoiceRms, rms);
    const voiceRatio = voiceRms / Math.max(rms, 1e-6);

    let silent;
    if (this.fixedSpeechThreshold !== null) {
      silent = rms < this.fixedSpeechThreshold;
    } else {
      const startThreshold = Math.max(this.minSpeechThreshold, this.voiceNoiseFloor * 2.5);
      const sustainThreshold = Math.max(this.minSpeechThreshold * 0.65, this.voiceNoiseFloor * 1.7);
      silent = this.speaking
        ? (voiceRms < sustainThreshold || voiceRatio < this.voiceSustainRatio)
        : (voiceRms < startThreshold || voiceRatio < this.voiceStartRatio);
    }

    const chunkStart = this.audioTime;
    this.audioTime += durationSec;

    if (!this.speaking) {
      if (!silent) {
        this.speaking = true;
        this.silenceAccumMs = 0;
        this.voicedMs = durationMs;
        this.trailingSilentChunks = 0;
        const preRollSec = (this.preRollBytes / 2) / this.sampleRate;
        this.speechStart = Math.max(0, chunkStart - preRollSec);
        this.activeChunks = [...this.preRoll, { buf: chunk, durationMs, silent: false }];
        this.activeBytes = this.preRollBytes + chunk.byteLength;
        this.preRoll = [];
        this.preRollBytes = 0;
      } else {
        if (this.fixedSpeechThreshold === null) {
          const voiceAlpha = voiceRms < this.voiceNoiseFloor ? 0.12 : (voiceRatio < this.voiceStartRatio ? 0.04 : 0.02);
          this.voiceNoiseFloor = Math.max(
            0.0015,
            Math.min(this.maxVoiceNoiseFloor, this.voiceNoiseFloor * (1 - voiceAlpha) + voiceRms * voiceAlpha)
          );
          const alpha = rms < this.noiseFloor ? 0.12 : 0.02;
          this.noiseFloor = Math.max(
            0.0015,
            Math.min(this.maxVoiceNoiseFloor, this.noiseFloor * (1 - alpha) + rms * alpha)
          );
        }
        if (this.maxPreRollBytes > 0) {
          this.preRoll.push({ buf: chunk, durationMs, silent: true });
          this.preRollBytes += chunk.byteLength;
          while (this.preRollBytes > this.maxPreRollBytes && this.preRoll.length > 0) {
            const dropped = this.preRoll.shift();
            this.preRollBytes -= dropped.buf.byteLength;
          }
        }
      }
      if (!this.speaking) return;
    } else {
      this.activeChunks.push({ buf: chunk, durationMs, silent });
      this.activeBytes += chunk.byteLength;
      if (!silent) {
        this.voicedMs += durationMs;
        this.silenceAccumMs = 0;
        this.trailingSilentChunks = 0;
      } else {
        this.silenceAccumMs += durationMs;
        this.trailingSilentChunks++;
      }
    }

    const activeDurationMs = ((this.activeBytes / 2) / this.sampleRate) * 1000;
    const softTriggered = activeDurationMs >= this.softSplitMs && this.silenceAccumMs >= this.softSilenceMs;
    const forcedSplit = !softTriggered && this.silenceAccumMs < this.silenceMs && activeDurationMs >= this.maxUtteranceMs;
    if (this.silenceAccumMs >= this.silenceMs || softTriggered || forcedSplit) {
      this.emitUtterance(this.audioTime, { forcedSplit });
    }
  }

  flush() {
    if (this.speaking && this.activeBytes > 0) {
      this.emitUtterance(this.audioTime);
    }
    this.preRoll = [];
    this.preRollBytes = 0;
    this.activeChunks = [];
    this.activeBytes = 0;
    this.speaking = false;
    this.silenceAccumMs = 0;
    this.voicedMs = 0;
    this.trailingSilentChunks = 0;
  }

  emitUtterance(endTime, { forcedSplit = false } = {}) {
    const chunks = this.activeChunks;
    const voicedMs = this.voicedMs;
    const trailingSilentCount = this.trailingSilentChunks;

    this.activeChunks = [];
    this.activeBytes = 0;
    this.speaking = false;
    this.silenceAccumMs = 0;
    this.voicedMs = 0;
    this.trailingSilentChunks = 0;

    if (voicedMs < this.minSpeechMs || chunks.length === 0) return;

    // Keep only a short trailing-silence margin so uploaded WAV payloads stay compact.
    const voiceEndIndex = Math.max(1, chunks.length - trailingSilentCount);
    let keptEndIndex = voiceEndIndex;
    let keptSilentMs = 0;
    for (let i = voiceEndIndex; i < chunks.length; i++) {
      if (keptSilentMs >= this.keepTrailingSilenceMs) break;
      keptSilentMs += chunks[i].durationMs;
      keptEndIndex = i + 1;
    }

    let trimmedMs = 0;
    for (let i = keptEndIndex; i < chunks.length; i++) {
      trimmedMs += chunks[i].durationMs;
    }

    const keptBuffers = chunks.slice(0, keptEndIndex).map(item => item.buf);
    const pcm = concatUint8Arrays(keptBuffers);
    const effectiveEnd = Math.max(this.speechStart, endTime - (trimmedMs / 1000));
    const speechDurationMs = ((pcm.byteLength / 2) / this.sampleRate) * 1000;

    if (forcedSplit && this.forcedOverlapMs > 0 && chunks.length > 0) {
      const overlap = [];
      let overlapMs = 0;
      let overlapBytes = 0;
      for (let i = chunks.length - 1; i >= 0; i--) {
        if (overlapMs >= this.forcedOverlapMs) break;
        const entry = chunks[i];
        overlap.unshift({ buf: entry.buf, durationMs: entry.durationMs, silent: entry.silent });
        overlapMs += entry.durationMs;
        overlapBytes += entry.buf.byteLength;
      }
      this.preRoll = overlap;
      this.preRollBytes = overlapBytes;
    }

    this.onUtterance({
      wav: encodeWav(pcm, this.sampleRate, 1),
      pcm,
      start: this.speechStart,
      end: effectiveEnd,
      duration: speechDurationMs / 1000,
    });
  }
}

export { encodeWav, VadSegmenter };
