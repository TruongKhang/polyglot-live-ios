/* Capture mono PCM in 64 ms packets with STFT decision-directed Wiener denoiser + voice gate. */
const FFT_SIZE = 256;
const FFT_HALF = FFT_SIZE >> 1;
const FFT_HOP = 128;

const BIT_REV = new Uint16Array(FFT_SIZE);
for (let i = 0; i < FFT_SIZE; i++) {
  let x = i;
  let r = 0;
  for (let b = 0; b < 8; b++) {
    r = (r << 1) | (x & 1);
    x >>= 1;
  }
  BIT_REV[i] = r;
}

const SQRT_HANN = new Float32Array(FFT_SIZE);
for (let i = 0; i < FFT_SIZE; i++) {
  SQRT_HANN[i] = Math.sin((Math.PI * (i + 0.5)) / FFT_SIZE);
}

const TWIDDLE_COS = new Float32Array(FFT_HALF);
const TWIDDLE_SIN = new Float32Array(FFT_HALF);
for (let i = 0; i < FFT_HALF; i++) {
  const angle = (-2 * Math.PI * i) / FFT_SIZE;
  TWIDDLE_COS[i] = Math.cos(angle);
  TWIDDLE_SIN[i] = Math.sin(angle);
}

function fft256(re, im, inverse) {
  for (let i = 0; i < FFT_SIZE; i++) {
    const j = BIT_REV[i];
    if (j > i) {
      const tr = re[i]; re[i] = re[j]; re[j] = tr;
      const ti = im[i]; im[i] = im[j]; im[j] = ti;
    }
  }
  const sign = inverse ? -1 : 1;
  for (let size = 2; size <= FFT_SIZE; size <<= 1) {
    const half = size >> 1;
    const step = FFT_SIZE / size;
    for (let i = 0; i < FFT_SIZE; i += size) {
      for (let k = 0; k < half; k++) {
        const tw = k * step;
        const wr = TWIDDLE_COS[tw];
        const wi = sign * TWIDDLE_SIN[tw];
        const p = i + k;
        const q = p + half;
        const qr = re[q] * wr - im[q] * wi;
        const qi = re[q] * wi + im[q] * wr;
        re[q] = re[p] - qr;
        im[q] = im[p] - qi;
        re[p] += qr;
        im[p] += qi;
      }
    }
  }
  if (inverse) {
    const invN = 1 / FFT_SIZE;
    for (let i = 0; i < FFT_SIZE; i++) {
      re[i] *= invN;
      im[i] *= invN;
    }
  }
}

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

function softLimit(x) {
  const ax = Math.abs(x);
  if (ax <= 0.85) return x;
  const limited = 0.85 + 0.13 * Math.tanh((ax - 0.85) / 0.13);
  return x < 0 ? -limited : limited;
}

class PcmGateCore {
  constructor(options = {}) {
    this.buffer = new Int16Array(1024);
    this.index = 0;
    this.noiseMode = options.noiseMode || 'passthrough';
    this.sr = typeof options.sampleRate === 'number' && options.sampleRate > 0 ? options.sampleRate : 16000;
    this.onPacket = typeof options.onPacket === 'function' ? options.onPacket : null;
    if (this.noiseMode === 'far-field') this.initFarField();
    else this.initVoiceGate();
  }

  emitPacket(msg, packetsOut) {
    if (packetsOut) packetsOut.push(msg);
    if (this.onPacket) this.onPacket(msg);
  }

  setNoiseMode(rawMode) {
    const nextMode = (rawMode === 'raw-dialogue' || rawMode === 'far-field') ? rawMode : 'voice-focus';
    if (nextMode === 'voice-focus' && this.noiseMode !== 'voice-focus') {
      this.initVoiceGate();
    } else if (nextMode === 'far-field' && this.noiseMode !== 'far-field') {
      this.initFarField();
    }
    this.noiseMode = nextMode;
  }

  flush() {
    if (this.index) {
      const tail = this.buffer.slice(0, this.index);
      const msg = { audio: tail.buffer, level: 0, flushed: true };
      this.index = 0;
      this.emitPacket(msg);
      return msg;
    }
    const msg = { flushed: true };
    this.emitPacket(msg);
    return msg;
  }

  initVoiceGate() {
    const sr = this.sr;
    this.hp1 = makeHighpass(300, sr, 0.5411961);
    this.hp2 = makeHighpass(300, sr, 1.3065630);
    this.lp = makeLowpass(3400, sr, Math.SQRT1_2);
    this.voiceNoiseFloor = 0.0025;
    this.minFloor = 0.0015;
    this.maxFloor = 0.06;
    this.minSpeechRms = 0.0055;
    this.floorGain = 0.18;
    this.currentGain = 1.0;
    this.targetGain = 1.0;
    this.hangSamples = Math.round(0.28 * sr);
    this.hangRemaining = 0;
    this.attackAlpha = 1 - Math.exp(-1 / (0.004 * sr));
    this.releaseAlpha = 1 - Math.exp(-1 / (0.05 * sr));
    this.windowSamples = Math.round(0.5 * sr);
    this.windowAccum = 0;
    this.windowValues = [];

    this.stftIn = new Float32Array(FFT_SIZE);
    this.stftOut = new Float32Array(FFT_SIZE);
    this.stftHopOut = new Float32Array(FFT_HOP);
    this.fftRe = new Float32Array(FFT_SIZE);
    this.fftIm = new Float32Array(FFT_SIZE);
    this.noisePsd = new Float32Array(FFT_HALF + 1);
    this.prevCleanPsd = new Float32Array(FFT_HALF + 1);
    this.binGain = new Float32Array(FFT_HALF + 1);
    this.smoothGain = new Float32Array(FFT_HALF + 1);
    this.binFloor = new Float32Array(FFT_HALF + 1);
    this.stftFrames = 0;
    this.stftPos = 0;

    const binHz = sr / FFT_SIZE;
    this.lowVoiceBin = Math.max(1, Math.floor(300 / binHz));
    this.highVoiceBin = Math.min(FFT_HALF, Math.ceil(3400 / binHz));
    for (let k = 0; k <= FFT_HALF; k++) {
      const hz = k * binHz;
      if (hz < 150) this.binFloor[k] = 0.35;
      else if (hz >= 300 && hz <= 3400) this.binFloor[k] = 0.45;
      else this.binFloor[k] = 0.38;
      this.noisePsd[k] = 1e-6;
    }
  }

  initFarField() {
    this.initVoiceGate();
    const sr = this.sr;
    const binHz = sr / FFT_SIZE;
    for (let k = 0; k <= FFT_HALF; k++) {
      const hz = k * binHz;
      if (hz < 150) this.binFloor[k] = 0.30;
      else if (hz >= 300 && hz <= 3400) this.binFloor[k] = 0.72;
      else this.binFloor[k] = 0.55;
      this.noisePsd[k] = 1e-7;
    }
    this.ffVoiceNoiseFloor = 0.0010;
    this.ffMinFloor = 0.00015;
    this.ffMaxFloor = 0.03;
    this.ffMinSpeechRms = 0.0006;
    this.ffLastBandSnr = 0;
    this.ffLastFlatness = 1;
    this.ffSpeechStreak = 0;
    this.ffHangSamples = Math.round(0.32 * sr);
    this.ffHangRemaining = 0;
    this.ffWindowSamples = Math.round(0.5 * sr);
    this.ffWindowAccum = 0;
    this.ffWindowValues = [];
    this.ffTargetRms = 0.14;
    this.ffMinGain = 0.5;
    this.ffMaxGain = 12.0;
    this.ffAgcGain = 1.0;
    this.ffCurrentGain = 1.0;
    this.ffTargetOutGain = 1.0;
    this.ffAgcDuckAlpha = 1 - Math.exp(-1 / (0.012 * sr));
    this.ffAgcLiftAlpha = 1 - Math.exp(-1 / (0.055 * sr));
    this.ffAgcRelaxAlpha = 1 - Math.exp(-1 / (1.500 * sr));
    this.ffOutAttackAlpha = 1 - Math.exp(-1 / (0.004 * sr));
    this.ffOutReleaseAlpha = 1 - Math.exp(-1 / (0.040 * sr));
  }

  processFarFieldSlice(channel, start, end, packetsOut) {
    const len = end - start;
    if (len <= 0) return 0;

    let rawEnergy = 0;
    let voiceEnergy = 0;
    let peak = 0;
    for (let i = start; i < end; i++) {
      const sample = Math.max(-1, Math.min(1, channel[i]));
      const absSample = Math.abs(sample);
      if (absSample > peak) peak = absSample;
      rawEnergy += sample * sample;
      const v = stepBiquad(this.lp, stepBiquad(this.hp2, stepBiquad(this.hp1, sample)));
      voiceEnergy += v * v;
    }

    const rms = Math.sqrt(rawEnergy / len);
    const crest = peak / Math.max(rms, 1e-6);
    const voiceRms = Math.min(Math.sqrt(voiceEnergy / len), rms);
    const voiceRatio = voiceRms / Math.max(rms, 1e-6);

    const active = this.ffHangRemaining > 0;
    if (voiceRms > 0 && !active && this.ffLastBandSnr < 2.0 && crest < 5.0) {
      this.ffWindowValues.push(voiceRms);
    }
    this.ffWindowAccum += len;
    if (this.ffWindowAccum >= this.ffWindowSamples) {
      if (this.ffWindowValues.length > 0) {
        this.ffWindowValues.sort((a, b) => a - b);
        const q50 = this.ffWindowValues[Math.floor((this.ffWindowValues.length - 1) * 0.50)];
        const blend = q50 < this.ffVoiceNoiseFloor ? 0.55 : 0.4;
        this.ffVoiceNoiseFloor = Math.max(
          this.ffMinFloor,
          Math.min(this.ffMaxFloor, this.ffVoiceNoiseFloor * (1 - blend) + q50 * blend),
        );
        this.ffWindowValues.length = 0;
      }
      this.ffWindowAccum = 0;
    }

    const startThreshold = Math.max(this.ffMinSpeechRms, this.ffVoiceNoiseFloor * 2.15);
    const sustainThreshold = Math.max(this.ffMinSpeechRms * 0.65, this.ffVoiceNoiseFloor * 1.40);
    const threshold = active ? sustainThreshold : startThreshold;
    const ratioThreshold = active ? 0.18 : 0.24;
    const isImpulsive = crest >= 5.2;
    const snrOk = this.stftFrames > 10 && (active ? this.ffLastBandSnr >= 1.4 : this.ffLastBandSnr >= 2.2);
    const tonalOk = active
      ? (this.ffLastFlatness < 0.80 || this.ffLastBandSnr >= 3.0)
      : (this.ffLastFlatness < 0.65);
    const frameSpeech = voiceRms >= threshold && voiceRatio >= ratioThreshold && snrOk && tonalOk && (active || !isImpulsive);
    if (frameSpeech) {
      this.ffSpeechStreak = Math.min(8, this.ffSpeechStreak + 1);
    } else {
      this.ffSpeechStreak = 0;
    }
    let isSpeech = active ? frameSpeech : this.ffSpeechStreak >= 4;

    const frameFactor = (alpha) => 1 - Math.pow(1 - alpha, len);
    if (isSpeech) {
      const noiseAwareCap = Math.min(this.ffMaxGain, Math.max(2.5, 0.028 / Math.max(this.ffVoiceNoiseFloor, 0.0005)));
      const desiredGain = Math.max(this.ffMinGain, Math.min(noiseAwareCap, this.ffTargetRms / Math.max(voiceRms, 0.001)));
      const a = desiredGain < this.ffAgcGain ? frameFactor(this.ffAgcDuckAlpha) : frameFactor(this.ffAgcLiftAlpha);
      this.ffAgcGain += (desiredGain - this.ffAgcGain) * a;
      this.ffTargetOutGain = this.ffAgcGain;
    } else if (active) {
      this.ffTargetOutGain = this.ffAgcGain;
    } else {
      const relaxTarget = Math.min(this.ffAgcGain, 2.0);
      this.ffAgcGain += (relaxTarget - this.ffAgcGain) * frameFactor(this.ffAgcRelaxAlpha);
      if (isImpulsive || this.ffLastFlatness >= 0.65) {
        this.ffTargetOutGain = 0.45;
      } else {
        this.ffTargetOutGain = Math.min(0.65, Math.max(0.35, this.ffAgcGain * 0.15));
      }
    }

    let outEnergy = 0;
    for (let i = start; i < end; i++) {
      const sample = Math.max(-1, Math.min(1, channel[i]));
      if (this.stftPos === 0) {
        this.stftIn.copyWithin(0, FFT_HOP);
      }
      this.stftIn[FFT_HOP + this.stftPos] = sample;
      const outSampleRaw = this.stftHopOut[this.stftPos];
      this.stftPos++;

      const alpha = this.ffTargetOutGain > this.ffCurrentGain ? this.ffOutAttackAlpha : this.ffOutReleaseAlpha;
      this.ffCurrentGain += (this.ffTargetOutGain - this.ffCurrentGain) * alpha;
      const rawAbs = Math.abs(outSampleRaw);
      if (rawAbs * this.ffCurrentGain > 0.85) {
        const safeGain = 0.75 / Math.max(rawAbs, 1e-4);
        if (safeGain < this.ffCurrentGain) this.ffCurrentGain = safeGain;
        if (safeGain < this.ffAgcGain) this.ffAgcGain = Math.max(this.ffMinGain, safeGain);
        if (safeGain < this.ffTargetOutGain) this.ffTargetOutGain = Math.max(this.ffMinGain, safeGain);
      }
      const outSample = softLimit(outSampleRaw * this.ffCurrentGain);
      this.buffer[this.index++] = outSample < 0 ? Math.round(outSample * 32768) : Math.round(outSample * 32767);
      outEnergy += outSample * outSample;

      if (this.index === this.buffer.length) {
        this.emitPacket({ audio: this.buffer.buffer, level: Math.sqrt(outEnergy / len) }, packetsOut);
        this.buffer = new Int16Array(1024);
        this.index = 0;
      }

      if (this.stftPos === FFT_HOP) {
        const spec = this.runStftFrame(isSpeech, true);
        this.ffLastBandSnr = spec.bandSnr;
        this.ffLastFlatness = spec.flatness;
        if (this.stftFrames > 10 && spec.flatness > 0.82 && spec.bandSnr < 2.2) {
          isSpeech = false;
        }
        this.stftPos = 0;
      }
    }

    if (isSpeech) {
      this.ffHangRemaining = this.ffHangSamples;
    } else {
      if (this.ffHangRemaining > 0) {
        this.ffHangRemaining = Math.max(0, this.ffHangRemaining - len);
      }
      if (!active && this.ffLastBandSnr < 2.0 && crest < 5.0) {
        const fAlpha = voiceRms < this.ffVoiceNoiseFloor ? 0.25 : 0.08;
        this.ffVoiceNoiseFloor = Math.max(
          this.ffMinFloor,
          Math.min(this.ffMaxFloor, this.ffVoiceNoiseFloor * (1 - fAlpha) + voiceRms * fAlpha),
        );
      }
    }

    return outEnergy;
  }

  runStftFrame(frameIsSpeech, freezeNoiseOnSpeech = false) {
    const re = this.fftRe;
    const im = this.fftIm;
    for (let i = 0; i < FFT_SIZE; i++) {
      re[i] = this.stftIn[i] * SQRT_HANN[i];
      im[i] = 0;
    }
    fft256(re, im, false);

    this.stftFrames++;
    const warming = this.stftFrames <= 10;
    const ddAlpha = 0.96;

    let logGeo = 0;
    let arith = 0;
    let voicePow = 0;
    let noisePow = 0;

    for (let k = 0; k <= FFT_HALF; k++) {
      const psd = re[k] * re[k] + im[k] * im[k];
      if (warming) {
        const wAlpha = 1 / this.stftFrames;
        this.noisePsd[k] = Math.max(1e-7, this.noisePsd[k] * (1 - wAlpha) + psd * wAlpha);
      } else {
        const nPrev = this.noisePsd[k];
        if (freezeNoiseOnSpeech) {
          if (psd < nPrev) {
            this.noisePsd[k] = Math.max(1e-7, nPrev * 0.80 + psd * 0.20);
          } else if (!frameIsSpeech && psd < nPrev * 4.0) {
            this.noisePsd[k] = Math.max(1e-7, nPrev * 0.96 + psd * 0.04);
          }
        } else if (psd < nPrev) {
          this.noisePsd[k] = Math.max(1e-7, nPrev * 0.85 + psd * 0.15);
        } else if (!frameIsSpeech) {
          this.noisePsd[k] = Math.max(1e-7, nPrev * 0.97 + psd * 0.03);
        } else {
          this.noisePsd[k] = Math.max(1e-7, nPrev * 0.998 + psd * 0.002);
        }
      }

      const n = this.noisePsd[k];
      const postSnr = Math.max(0, psd / n - 1);
      const priorSnr = ddAlpha * (this.prevCleanPsd[k] / n) + (1 - ddAlpha) * postSnr;
      let g = priorSnr / (priorSnr + 1);
      if (g < this.binFloor[k]) g = this.binFloor[k];
      if (g > 1) g = 1;
      this.binGain[k] = g;
      this.prevCleanPsd[k] = psd * g * g;

      if (k >= this.lowVoiceBin && k <= this.highVoiceBin) {
        const safeP = Math.max(psd, 1e-10);
        logGeo += Math.log(safeP);
        arith += safeP;
        voicePow += psd;
        noisePow += n;
      }
    }

    this.smoothGain[0] = this.binGain[0];
    this.smoothGain[FFT_HALF] = this.binGain[FFT_HALF];
    for (let k = 1; k < FFT_HALF; k++) {
      const s = 0.2 * this.binGain[k - 1] + 0.6 * this.binGain[k] + 0.2 * this.binGain[k + 1];
      this.smoothGain[k] = this.binGain[k] > 0.85 ? this.binGain[k] : s;
    }

    for (let k = 0; k <= FFT_HALF; k++) {
      const g = this.smoothGain[k];
      re[k] *= g;
      im[k] *= g;
      if (k > 0 && k < FFT_HALF) {
        const mirror = FFT_SIZE - k;
        re[mirror] *= g;
        im[mirror] *= g;
      }
    }

    fft256(re, im, true);

    for (let i = 0; i < FFT_HOP; i++) {
      this.stftHopOut[i] = this.stftOut[i] + re[i] * SQRT_HANN[i];
    }
    for (let i = 0; i < FFT_HOP; i++) {
      this.stftOut[i] = this.stftOut[i + FFT_HOP] + re[i + FFT_HOP] * SQRT_HANN[i + FFT_HOP];
      this.stftOut[i + FFT_HOP] = 0;
    }

    const vBins = Math.max(1, this.highVoiceBin - this.lowVoiceBin + 1);
    const flatness = arith > 0 ? Math.exp(logGeo / vBins) / (arith / vBins) : 1;
    const bandSnr = noisePow > 0 ? voicePow / noisePow : 0;
    return { flatness, bandSnr };
  }

  processSlice(channel, start, end, packetsOut) {
    const len = end - start;
    if (len <= 0) return 0;

    if (this.noiseMode === 'far-field') {
      return this.processFarFieldSlice(channel, start, end, packetsOut);
    }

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

    if (voiceRms > 0) this.windowValues.push(voiceRms);
    this.windowAccum += len;
    if (this.windowAccum >= this.windowSamples) {
      if (this.windowValues.length > 0) {
        this.windowValues.sort((a, b) => a - b);
        const q25 = this.windowValues[Math.floor((this.windowValues.length - 1) * 0.25)];
        const blend = q25 < this.voiceNoiseFloor ? 0.5 : 0.6;
        this.voiceNoiseFloor = Math.max(
          this.minFloor,
          Math.min(this.maxFloor, this.voiceNoiseFloor * (1 - blend) + q25 * blend),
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
    let isSpeech = voiceRms >= threshold && voiceRatio >= ratioThreshold;

    let outEnergy = 0;
    for (let i = start; i < end; i++) {
      const sample = Math.max(-1, Math.min(1, channel[i]));
      if (this.stftPos === 0) {
        this.stftIn.copyWithin(0, FFT_HOP);
      }
      this.stftIn[FFT_HOP + this.stftPos] = sample;
      const outSampleRaw = this.stftHopOut[this.stftPos];
      this.stftPos++;

      const alpha = this.targetGain > this.currentGain ? this.attackAlpha : this.releaseAlpha;
      this.currentGain += (this.targetGain - this.currentGain) * alpha;
      const outSample = Math.max(-1, Math.min(1, outSampleRaw * this.currentGain));
      this.buffer[this.index++] = outSample < 0 ? outSample * 32768 : outSample * 32767;
      outEnergy += outSample * outSample;

      if (this.index === this.buffer.length) {
        this.emitPacket({ audio: this.buffer.buffer, level: Math.sqrt(outEnergy / len) }, packetsOut);
        this.buffer = new Int16Array(1024);
        this.index = 0;
      }

      if (this.stftPos === FFT_HOP) {
        const spec = this.runStftFrame(isSpeech);
        if (this.stftFrames > 10 && spec.flatness > 0.72 && spec.bandSnr < 3.0) {
          isSpeech = false;
        }
        this.stftPos = 0;
      }
    }

    if (isSpeech) {
      this.hangRemaining = this.hangSamples;
      this.targetGain = 1.0;
    } else {
      if (this.hangRemaining > 0) {
        this.hangRemaining = Math.max(0, this.hangRemaining - len);
      }
      this.targetGain = this.hangRemaining > 0 ? 1.0 : this.floorGain;
      const fAlpha = voiceRms < this.voiceNoiseFloor ? 0.1 : (voiceRatio < 0.35 ? 0.04 : 0.02);
      this.voiceNoiseFloor = Math.max(
        this.minFloor,
        Math.min(this.maxFloor, this.voiceNoiseFloor * (1 - fAlpha) + voiceRms * fAlpha),
      );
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
