import { getMediaConstraints, createVoiceChain } from './audio-dsp.js';
import { PcmGateCore } from './audio-worklet.js';

export const SUPPORTED_SAMPLE_RATES = [16000, 22050, 24000, 32000, 44100, 48000, 96000];

export function isSupportedSampleRate(rate) {
  return SUPPORTED_SAMPLE_RATES.includes(Number(rate));
}

export class PcmResampler {
  constructor(inputRate, outputRate = 16000) {
    this.inputRate = Number(inputRate) || 16000;
    this.outputRate = Number(outputRate) || 16000;
    this.ratio = this.inputRate / this.outputRate;
    this.phase = 0;
    this.prevSample = 0;
    this.hasPrev = false;
  }

  process(int16Input) {
    const input = int16Input instanceof Int16Array
      ? int16Input
      : new Int16Array(
          int16Input instanceof ArrayBuffer ? int16Input : int16Input.buffer,
          int16Input.byteOffset || 0,
          Math.floor(int16Input.byteLength / 2),
        );
    if (!input.length) return new Int16Array(0);
    if (this.inputRate === this.outputRate) return input;

    const out = [];
    let pos = this.phase;
    const prev = this.hasPrev ? this.prevSample : input[0];

    while (pos < input.length) {
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const s0 = idx === 0 && pos < 0 ? prev : input[Math.max(0, idx)];
      const s1 = idx + 1 < input.length ? input[idx + 1] : s0;
      const sample = Math.round(s0 + (s1 - s0) * frac);
      out.push(Math.max(-32768, Math.min(32767, sample)));
      pos += this.ratio;
    }

    this.phase = pos - input.length;
    this.prevSample = input[input.length - 1];
    this.hasPrev = true;
    return new Int16Array(out);
  }

  reset() {
    this.phase = 0;
    this.prevSample = 0;
    this.hasPrev = false;
  }
}

export class AudioCapture {
  constructor(handlers = {}) {
    this.onAudio = handlers.onAudio || (() => {});
    this.onLevel = handlers.onLevel || (() => {});
    this.onInterrupt = handlers.onInterrupt || (() => {});
    this.onEnded = handlers.onEnded || (() => {});
    this.onRouteChange = handlers.onRouteChange || (() => {});

    this.media = null;
    this.audioContext = null;
    this.source = null;
    this.voiceChain = null;
    this.worklet = null;
    this.scriptNode = null;
    this.gateCore = null;
    this.mute = null;
    this.resampler = null;
    this.targetSampleRate = 16000;
    this.noiseMode = 'voice-focus';
    this.active = false;
    this.paused = false;
    this.flushing = false;
    this.flushResolve = null;
    this.lifecycleCleanup = [];
  }

  createAudioContextSync() {
    const AudioCtx = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!AudioCtx) {
      throw new Error('Web Audio API is not available on this browser.');
    }
    let ctx;
    try {
      ctx = new AudioCtx({ sampleRate: 16000, latencyHint: 'interactive' });
    } catch {
      ctx = new AudioCtx({ latencyHint: 'interactive' });
    }
    let resumePromise = Promise.resolve();
    if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
      resumePromise = ctx.resume().catch(() => {});
    }
    return { ctx, resumePromise };
  }

  emitPacket(audioBuffer, level = 0, flushed = false) {
    if (flushed) {
      this.flushResolve?.();
    }
    if (!this.active && !this.flushing) return;
    if (this.paused && !this.flushing) return;

    if (audioBuffer && audioBuffer.byteLength > 0) {
      let payload = audioBuffer;
      if (this.resampler) {
        const resampled = this.resampler.process(audioBuffer);
        if (!resampled.length) return;
        payload = resampled.buffer;
      }
      this.onAudio(payload);
      if (typeof level === 'number') {
        this.onLevel(level);
      }
    }
  }

  attachLifecycleListeners(ctx, track) {
    const handleStateChange = () => {
      if (!this.active || this.paused) return;
      if (ctx.state === 'suspended' || ctx.state === 'interrupted') {
        this.onInterrupt(`audio-context-${ctx.state}`);
      }
    };
    ctx.onstatechange = handleStateChange;

    const handleVisibility = () => {
      if (!this.active || this.paused) return;
      if (document.visibilityState === 'hidden') {
        const isCapacitorNative = Boolean(globalThis.Capacitor?.isNativePlatform?.());
        if (!isCapacitorNative || ctx.state !== 'running') {
          this.onInterrupt('visibility-hidden');
        }
      }
    };
    document.addEventListener('visibilitychange', handleVisibility);

    const handlePageHide = () => {
      if (this.active && !this.paused) {
        this.onInterrupt('pagehide');
      }
    };
    window.addEventListener('pagehide', handlePageHide);

    if (track) {
      track.onended = () => {
        if (this.active) {
          this.onEnded();
        }
      };
    }

    this.lifecycleCleanup.push(() => {
      ctx.onstatechange = null;
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('pagehide', handlePageHide);
      if (track) track.onended = null;
    });
  }

  async start({ deviceId = 'default', noiseMode = 'voice-focus', onBeforeStart } = {}) {
    await this.cleanup();
    this.noiseMode = (noiseMode === 'raw-dialogue' || noiseMode === 'far-field') ? noiseMode : 'voice-focus';

    // Synchronously instantiate & resume AudioContext inside user-gesture call stack
    const { ctx, resumePromise } = this.createAudioContextSync();
    this.audioContext = ctx;

    try {
      const audioConstraints = getMediaConstraints(deviceId, this.noiseMode);
      this.media = await navigator.mediaDevices.getUserMedia({
        audio: audioConstraints,
        video: false,
      });

      await resumePromise;
      if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
        await ctx.resume();
      }

      const hwRate = Number(ctx.sampleRate) || 16000;
      if (isSupportedSampleRate(hwRate)) {
        this.targetSampleRate = hwRate;
        this.resampler = null;
      } else {
        this.targetSampleRate = 16000;
        this.resampler = new PcmResampler(hwRate, 16000);
      }

      if (typeof onBeforeStart === 'function') {
        await onBeforeStart({ sampleRate: this.targetSampleRate, hardwareSampleRate: hwRate });
      }

      this.source = ctx.createMediaStreamSource(this.media);
      this.voiceChain = createVoiceChain(ctx, this.source, this.noiseMode);
      this.mute = ctx.createGain();
      this.mute.gain.value = 0;

      const inputNode = this.voiceChain?.outputNode || this.source;
      const canUseWorklet = Boolean(ctx.audioWorklet && typeof globalThis.AudioWorkletNode === 'function');

      let workletStarted = false;
      if (canUseWorklet) {
        try {
          await ctx.audioWorklet.addModule('js/audio-worklet.js');
          const workletNode = new AudioWorkletNode(ctx, 'pcm-capture', {
            numberOfInputs: 1,
            numberOfOutputs: 1,
            outputChannelCount: [1],
          });
          workletNode.port.postMessage({ type: 'config', noiseMode: this.noiseMode });
          workletNode.port.onmessage = event => {
            const data = event.data || {};
            this.emitPacket(data.audio, data.level, Boolean(data.flushed));
          };
          inputNode.connect(workletNode);
          workletNode.connect(this.mute);
          this.worklet = workletNode;
          workletStarted = true;
        } catch {
          workletStarted = false;
        }
      }

      if (!workletStarted) {
        this.setupScriptProcessorFallback(ctx, inputNode);
      }

      this.mute.connect(ctx.destination);
      const track = this.media.getAudioTracks()[0] || null;
      this.attachLifecycleListeners(ctx, track);

      this.active = true;
      this.paused = false;
      return { sampleRate: this.targetSampleRate, hardwareSampleRate: hwRate, mode: workletStarted ? 'worklet' : 'script-processor' };
    } catch (error) {
      await this.cleanup();
      throw error;
    }
  }

  setupScriptProcessorFallback(ctx, inputNode) {
    if (typeof ctx.createScriptProcessor !== 'function') {
      throw new Error('Audio capture is not supported in this browser.');
    }
    const core = new PcmGateCore({
      sampleRate: ctx.sampleRate || 16000,
      noiseMode: this.noiseMode,
      onPacket: packet => {
        this.emitPacket(packet.audio, packet.level, Boolean(packet.flushed));
      },
    });
    if (typeof core.setNoiseMode === 'function') {
      core.setNoiseMode(this.noiseMode);
    }
    const processor = ctx.createScriptProcessor(1024, 1, 1);
    processor.onaudioprocess = event => {
      if (!this.active && !this.flushing) return;
      const input = event.inputBuffer.getChannelData(0);
      if (typeof core.process === 'function') {
        core.process(input);
      } else if (typeof core.processChannel === 'function') {
        core.processChannel(input);
      } else if (typeof core.processSlice === 'function') {
        core.processSlice(input, 0, input.length);
      }
      const output = event.outputBuffer.getChannelData(0);
      output.fill(0);
    };
    inputNode.connect(processor);
    processor.connect(this.mute);
    this.gateCore = core;
    this.scriptNode = processor;
  }

  setPaused(nextPaused) {
    this.paused = Boolean(nextPaused);
  }

  setNoiseMode(rawMode) {
    const nextMode = (rawMode === 'raw-dialogue' || rawMode === 'far-field') ? rawMode : 'voice-focus';
    this.noiseMode = nextMode;
    if (this.worklet) {
      this.worklet.port.postMessage({ type: 'config', noiseMode: nextMode });
    } else if (this.gateCore && typeof this.gateCore.setNoiseMode === 'function') {
      this.gateCore.setNoiseMode(nextMode);
    }
  }

  async resumeContextIfNeeded() {
    if (this.audioContext && this.audioContext.state === 'suspended' && typeof this.audioContext.resume === 'function') {
      await this.audioContext.resume().catch(() => {});
    }
  }

  async flush() {
    this.flushing = true;
    try {
      if (this.worklet) {
        await new Promise(resolve => {
          const timeout = setTimeout(resolve, 300);
          this.flushResolve = () => {
            clearTimeout(timeout);
            resolve();
          };
          this.worklet.port.postMessage('flush');
        });
        this.flushResolve = null;
      } else if (this.gateCore && typeof this.gateCore.flush === 'function') {
        this.gateCore.flush();
      }
    } finally {
      this.flushing = false;
      this.flushResolve = null;
    }
  }

  async cleanup() {
    this.active = false;
    this.paused = false;
    this.flushing = false;
    this.flushResolve = null;

    for (const fn of this.lifecycleCleanup.splice(0)) {
      try { fn(); } catch {}
    }

    try { this.worklet?.disconnect(); } catch {}
    try { this.scriptNode?.disconnect(); } catch {}
    if (this.scriptNode) this.scriptNode.onaudioprocess = null;
    try { this.voiceChain?.disconnect(); } catch {}
    try { this.source?.disconnect(); } catch {}
    try { this.mute?.disconnect(); } catch {}
    try { this.media?.getTracks().forEach(track => track.stop()); } catch {}

    if (this.audioContext && this.audioContext.state !== 'closed') {
      await this.audioContext.close().catch(() => {});
    }

    this.media = null;
    this.audioContext = null;
    this.source = null;
    this.voiceChain = null;
    this.worklet = null;
    this.scriptNode = null;
    this.gateCore = null;
    this.mute = null;
    this.resampler = null;
  }
}
