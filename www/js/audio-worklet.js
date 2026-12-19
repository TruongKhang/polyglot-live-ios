/* Capture mono PCM in 64 ms packets. AudioContext handles device resampling. */
function makeHighpass(cutoffHz, sr, q) {
  const omega = (2 * Math.PI * Math.min(cutoffHz, sr * 0.45)) / sr;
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

function makeLowpass(cutoffHz, sr, q) {
  const omega = (2 * Math.PI * Math.min(cutoffHz, sr * 0.45)) / sr;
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

class PcmGateCore {
  constructor(options = {}) {
    this.buffer = new Int16Array(1024);
    this.index = 0;
    this.noiseMode = options.noiseMode === 'raw-dialogue'
      ? 'raw-dialogue'
      : (options.noiseMode === 'voice-focus' ? 'voice-focus' : 'passthrough');
    this.sr = typeof options.sampleRate === 'number' && options.sampleRate > 0 ? options.sampleRate : 16000;
    this.onPacket = typeof options.onPacket === 'function' ? options.onPacket : null;
    this.initVoiceGate();
  }

  setNoiseMode(noiseMode) {
    const nextMode = noiseMode === 'raw-dialogue' ? 'raw-dialogue' : 'voice-focus';
    if (nextMode === 'voice-focus' && this.noiseMode !== 'voice-focus') {
      this.initVoiceGate();
    }
    this.noiseMode = nextMode;
  }

  initVoiceGate() {
    const sr = this.sr;
    // Cascaded 300 Hz high-pass (4th-order Butterworth) + 3400 Hz low-pass sidechain
    // voice-energy estimator for robust low-frequency hum and music rejection.
    this.hp1 = makeHighpass(300, sr, 0.5411961);
    this.hp2 = makeHighpass(300, sr, 1.3065630);
    this.lp = makeLowpass(3400, sr, Math.SQRT1_2);
    this.voiceNoiseFloor = 0.0025;
    this.minFloor = 0.0015;
    this.maxFloor = 0.06;
    this.minSpeechRms = 0.0055;
    this.floorGain = 0.18; // ~ -15 dB soft attenuation, never hard-zeroed
    this.currentGain = 1.0;
    this.targetGain = 1.0;
    this.hangSamples = Math.round(0.256 * sr); // 256 ms hang-time
    this.hangRemaining = 0;
    this.attackAlpha = 1 - Math.exp(-1 / (0.004 * sr));
    this.releaseAlpha = 1 - Math.exp(-1 / (0.045 * sr));
    this.windowSamples = Math.round(0.5 * sr); // 500 ms lower-quartile noise-floor window
    this.windowAccum = 0;
    this.windowValues = [];
  }

  emitPacket(packet, packetsOut = null) {
    if (packetsOut) packetsOut.push(packet);
    this.onPacket?.(packet);
  }

  flush() {
    let packet;
    if (this.index) {
      const tail = this.buffer.slice(0, this.index);
      packet = { audio: tail.buffer, level: 0, flushed: true };
      this.index = 0;
    } else {
      packet = { flushed: true };
    }
    this.onPacket?.(packet);
    return packet;
  }

  processSlice(channel, start, end, packetsOut = null) {
    const len = end - start;
    if (len <= 0) return 0;

    if (this.noiseMode !== 'voice-focus') {
      let energy = 0;
      for (let i = start; i < end; i++) {
        const sample = Math.max(-1, Math.min(1, channel[i]));
        this.buffer[this.index++] = sample < 0 ? sample * 32768 : sample * 32767;
        energy += sample * sample;
        if (this.index === this.buffer.length) {
          this.emitPacket({ audio: this.buffer.buffer, level: Math.sqrt(energy / len) }, packetsOut);
          this.buffer = new Int16Array(1024);
          this.index = 0;
        }
      }
      return energy;
    }

    let rawEnergy = 0;
    let voiceEnergy = 0;
    for (let i = start; i < end; i++) {
      const sample = Math.max(-1, Math.min(1, channel[i]));
      rawEnergy += sample * sample;
      const v = stepBiquad(this.lp, stepBiquad(this.hp2, stepBiquad(this.hp1, sample)));
      voiceEnergy += v * v;
    }

    const rms = Math.sqrt(rawEnergy / len);
    const voiceRms = Math.min(Math.sqrt(voiceEnergy / len), rms);
    const voiceRatio = voiceRms / Math.max(rms, 1e-6);

    // Track 500 ms lower-quartile (25th-percentile) voice-band energy so steady
    // cafe noise and rhythmic music raise the floor without drifting on speech peaks.
    if (voiceRms > 0) this.windowValues.push(voiceRms);
    this.windowAccum += len;
    if (this.windowAccum >= this.windowSamples) {
      if (this.windowValues.length > 0) {
        this.windowValues.sort((a, b) => a - b);
        const q25 = this.windowValues[Math.floor((this.windowValues.length - 1) * 0.25)];
        const blend = q25 < this.voiceNoiseFloor ? 0.5 : 0.6;
        this.voiceNoiseFloor = Math.max(
          this.minFloor,
          Math.min(this.maxFloor, this.voiceNoiseFloor * (1 - blend) + q25 * blend)
        );
        this.windowValues.length = 0;
      }
      this.windowAccum = 0;
    }

    const startThreshold = Math.max(this.minSpeechRms, this.voiceNoiseFloor * 2.2);
    const sustainThreshold = Math.max(this.minSpeechRms * 0.65, this.voiceNoiseFloor * 1.55);

    const active = this.hangRemaining > 0;
    const threshold = active ? sustainThreshold : startThreshold;
    const ratioThreshold = active ? 0.25 : 0.35;
    const isSpeech = voiceRms >= threshold && voiceRatio >= ratioThreshold;

    if (isSpeech) {
      this.hangRemaining = this.hangSamples;
      this.targetGain = 1.0;
    } else {
      if (this.hangRemaining > 0) {
        this.hangRemaining = Math.max(0, this.hangRemaining - len);
      }
      this.targetGain = this.hangRemaining > 0 ? 1.0 : this.floorGain;

      const alpha = voiceRms < this.voiceNoiseFloor ? 0.1 : (voiceRatio < 0.35 ? 0.04 : 0.02);
      this.voiceNoiseFloor = Math.max(
        this.minFloor,
        Math.min(this.maxFloor, this.voiceNoiseFloor * (1 - alpha) + voiceRms * alpha)
      );
    }

    let outEnergy = 0;
    for (let i = start; i < end; i++) {
      const alpha = this.targetGain > this.currentGain ? this.attackAlpha : this.releaseAlpha;
      this.currentGain += (this.targetGain - this.currentGain) * alpha;
      const sample = Math.max(-1, Math.min(1, channel[i] * this.currentGain));
      this.buffer[this.index++] = sample < 0 ? sample * 32768 : sample * 32767;
      outEnergy += sample * sample;
      if (this.index === this.buffer.length) {
        this.emitPacket({ audio: this.buffer.buffer, level: Math.sqrt(outEnergy / len) }, packetsOut);
        this.buffer = new Int16Array(1024);
        this.index = 0;
      }
    }
    return outEnergy;
  }

  process(channel) {
    if (!channel || !channel.length) return [];
    const packets = [];
    const sliceSize = 128;
    for (let offset = 0; offset < channel.length; offset += sliceSize) {
      this.processSlice(channel, offset, Math.min(channel.length, offset + sliceSize), packets);
    }
    return packets;
  }
}

if (typeof AudioWorkletProcessor !== 'undefined') {
  class PCMCapture extends AudioWorkletProcessor {
    constructor() {
      super();
      const sr = typeof sampleRate === 'number' && sampleRate > 0 ? sampleRate : 16000;
      this.core = new PcmGateCore({
        sampleRate: sr,
        noiseMode: 'passthrough',
        onPacket: msg => {
          if (msg.audio) this.port.postMessage(msg, [msg.audio]);
          else this.port.postMessage(msg);
        },
      });

      this.port.onmessage = event => {
        const data = event.data;
        if (data === 'flush') {
          this.core.flush();
          return;
        }
        if (data && typeof data === 'object' && data.type === 'config') {
          this.core.setNoiseMode(data.noiseMode);
        }
      };
    }

    process(inputs) {
      const channel = inputs[0]?.[0];
      if (!channel) return true;
      this.core.process(channel);
      return true;
    }
  }
  registerProcessor('pcm-capture', PCMCapture);
}

export { PcmGateCore };
