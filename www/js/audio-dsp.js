function normalizeNoiseMode(noiseMode) {
  if (noiseMode === 'raw-dialogue' || noiseMode === 'far-field') return noiseMode;
  return 'voice-focus';
}

/**
 * Build getUserMedia audio constraints tuned for capturing dialogue without
 * erasing speaker-played media/calls (echoCancellation always false).
 */
function getMediaConstraints(deviceId = 'default', noiseMode = 'voice-focus') {
  const mode = normalizeNoiseMode(noiseMode);
  return {
    deviceId: !deviceId || deviceId === 'default' ? undefined : { exact: deviceId },
    channelCount: 1,
    echoCancellation: false,
    noiseSuppression: mode === 'voice-focus',
    autoGainControl: true,
  };
}

/**
 * Connect a Web Audio processing chain in front of the PCM capture worklet.
 * - raw-dialogue: gentle 85 Hz high-pass only (preserves quiet/distant detail).
 * - far-field: 110 Hz high-pass -> 2.6 kHz presence boost (+4.5 dB) -> 7.2 kHz low-pass
 *   (no DynamicsCompressor so the worklet's Voice-Aware Adaptive AGC + Soft Limiter controls level).
 * - voice-focus: 105 Hz high-pass -> 2.2 kHz presence boost -> 6.8 kHz low-pass
 *   -> gentle DynamicsCompressor to suppress rumble/hiss and level foreground speech.
 */
function createVoiceChain(audioContext, sourceNode, noiseMode = 'voice-focus') {
  const mode = normalizeNoiseMode(noiseMode);
  const nodes = [];

  const highpass = audioContext.createBiquadFilter();
  highpass.type = 'highpass';
  highpass.frequency.value = mode === 'raw-dialogue' ? 85 : (mode === 'far-field' ? 110 : 105);
  highpass.Q.value = 0.707;
  nodes.push(highpass);

  if (mode === 'far-field') {
    const presence = audioContext.createBiquadFilter();
    presence.type = 'peaking';
    presence.frequency.value = 2600;
    presence.Q.value = 0.9;
    presence.gain.value = 4.5;
    nodes.push(presence);

    const lowpass = audioContext.createBiquadFilter();
    lowpass.type = 'lowpass';
    lowpass.frequency.value = 7200;
    lowpass.Q.value = 0.707;
    nodes.push(lowpass);
  } else if (mode !== 'raw-dialogue') {
    const presence = audioContext.createBiquadFilter();
    presence.type = 'peaking';
    presence.frequency.value = 2200;
    presence.Q.value = 1.0;
    presence.gain.value = 3.0;
    nodes.push(presence);

    const lowpass = audioContext.createBiquadFilter();
    lowpass.type = 'lowpass';
    lowpass.frequency.value = 6800;
    lowpass.Q.value = 0.707;
    nodes.push(lowpass);

    const compressor = audioContext.createDynamicsCompressor();
    compressor.threshold.value = -24;
    compressor.knee.value = 18;
    compressor.ratio.value = 3;
    compressor.attack.value = 0.005;
    compressor.release.value = 0.12;
    nodes.push(compressor);
  }

  let current = sourceNode;
  for (const node of nodes) {
    current.connect(node);
    current = node;
  }

  return {
    outputNode: current,
    disconnect() {
      try {
        sourceNode.disconnect(nodes[0]);
      } catch {}
      for (const node of nodes) {
        try {
          node.disconnect();
        } catch {}
      }
    },
  };
}

const api = { normalizeNoiseMode, getMediaConstraints, createVoiceChain };

globalThis.PolyglotAudioDSP = api;
if (typeof window !== 'undefined') {
  window.PolyglotAudioDSP = api;
}

export { normalizeNoiseMode, getMediaConstraints, createVoiceChain };
