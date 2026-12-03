// web/sound.js — data-over-sound (ggwave + Web Audio API)
//
// Exposes a single `soundInit()` factory used to transmit short text between
// nearby devices over the speaker/microphone. Plain ES module, no bundler,
// no npm, no Node imports. Browser-only.
//
// The ggwave library must be loaded beforehand as a classic <script> (not ESM):
//
//   <script src="ggwave.js"></script>
//
// which sets `window.ggwave_factory`. `await window.ggwave_factory()` resolves
// to the ggwave Module (embind API: getDefaultParameters / init / encode /
// decode / free / ProtocolId / ...).
//
// ggwave's internal + default encode/decode sample rate is 48000 Hz (read from
// getDefaultParameters(): sampleRate / sampleRateInp / sampleRateOut are all
// 48000, and sampleFormatInp/sampleFormatOut are F32). `encode()` returns the
// waveform as an Int8Array view over WASM heap memory holding raw little-endian
// Float32 PCM samples (4 bytes per sample). `decode()` accepts those raw bytes.

import { createEchoCanceller } from "./aec.js";

const GG_SAMPLE_RATE = 48000; // ggwave internal + encode/decode rate (see getDefaultParameters)
const GG_PROTOCOL_AUDIBLE_FAST = 1; // numeric fallback for ProtocolId.GGWAVE_PROTOCOL_AUDIBLE_FAST
const TX_VOLUME = 10; // 0..100; audible/robust without clipping typical phone speakers
const RX_BUFFER_SIZE = 4096; // ScriptProcessorNode buffer (samples)

function resampleLinear(src, fromRate, toRate) {
  if (fromRate === toRate) return src;
  const ratio = fromRate / toRate;
  const outLen = Math.max(1, Math.floor(src.length / ratio));
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const i0 = Math.floor(pos);
    const i1 = Math.min(i0 + 1, src.length - 1);
    const frac = pos - i0;
    out[i] = src[i0] * (1.0 - frac) + src[i1] * frac;
  }
  return out;
}

// Copy an Int8Array byte view of F32 samples into a fresh Float32Array owned by
// JS. Critical: ggwave's typed_memory_view() points into WASM heap memory, which
// can be reallocated (detaching the view) by a later init()/encode()/decode().
function toFloat32(bytes) {
  const n = Math.floor(bytes.byteLength / 4);
  const view = new Float32Array(bytes.buffer, bytes.byteOffset, n);
  return view.slice(); // slice() = copy into a JS-owned buffer
}

// Raw little-endian bytes of a Float32Array (what ggwave.decode() expects).
function toBytes(f32) {
  return new Int8Array(f32.buffer, f32.byteOffset, f32.byteLength);
}

function unavailable() {
  const noop = () => {};
  return {
    available: false,
    broadcast: async () => {},
    listen: () => noop,
  };
}

export async function soundInit() {
  // 1) ggwave must already be loaded as a classic script.
  if (typeof window === "undefined" || typeof window.ggwave_factory !== "function") {
    return unavailable();
  }
  // 2) Web Audio + getUserMedia must be present.
  const hasWebAudio =
    typeof window.AudioContext !== "undefined" ||
    typeof window.webkitAudioContext !== "undefined";
  const hasMic = !!(
    navigator.mediaDevices &&
    typeof navigator.mediaDevices.getUserMedia === "function"
  );
  if (!hasWebAudio || !hasMic) {
    return unavailable();
  }

  // 3) Resolve the ggwave Module. Never throw out of soundInit.
  let mod;
  try {
    mod = await window.ggwave_factory();
  } catch (_e) {
    return unavailable();
  }
  if (!mod || typeof mod.init !== "function" || typeof mod.encode !== "function") {
    return unavailable();
  }

  const AudioContextCtor = window.AudioContext || window.webkitAudioContext;

  let audioCtx = null; // shared, lazily created
  let txInstance = null; // encode instance (default 48 kHz params)
  let rxInstance = null; // decode instance (sampleRateInp set to ctx rate)
  let rxInstanceRate = 0;

  // --- known-reference echo canceller state (lets RX run while TX: full-duplex) ---
  let aec = null;        // NLMS canceller, created once the ctx rate is known
  let aecTaps = 0;
  let txRef = null;      // Float32Array: the samples we are currently playing (ctx rate)
  let txRefRate = 0;
  let txRefStartMic = 0; // mic sample index txRef[0] lines up with (filter absorbs latency)
  let micCount = 0;      // running total of mic samples consumed by listen()

  function getAudioContext() {
    if (!audioCtx) audioCtx = new AudioContextCtor();
    return audioCtx;
  }

  function getProtocolId() {
    // Prefer the embind enum object; fall back to the numeric id.
    try {
      if (mod.ProtocolId && mod.ProtocolId.GGWAVE_PROTOCOL_AUDIBLE_FAST != null) {
        return mod.ProtocolId.GGWAVE_PROTOCOL_AUDIBLE_FAST;
      }
    } catch (_e) { /* ignore */ }
    return GG_PROTOCOL_AUDIBLE_FAST;
  }

  function getTxInstance() {
    // NOTE: ggwave instance handles are numbers starting at 0, so test with
    // `== null` (not truthiness) — handle 0 is valid.
    if (txInstance == null) {
      const params = mod.getDefaultParameters();
      params.operatingMode = params.operatingMode | (mod.GGWAVE_OPERATING_MODE_TX ?? 4);
      const inst = mod.init(params);
      txInstance = inst == null || inst < 0 ? null : inst;
    }
    return txInstance;
  }

  function getRxInstance(rate) {
    if (rxInstance == null || rxInstanceRate !== rate) {
      if (rxInstance != null) {
        try { mod.free(rxInstance); } catch (_e) { /* ignore */ }
        rxInstance = null;
      }
      const params = mod.getDefaultParameters();
      params.sampleRateInp = rate;
      params.operatingMode = params.operatingMode | (mod.GGWAVE_OPERATING_MODE_RX ?? 2);
      const inst = mod.init(params);
      rxInstance = inst == null || inst < 0 ? null : inst;
      rxInstanceRate = rate;
    }
    return rxInstance;
  }

  async function broadcast(text) {
    if (text == null) return;
    const str = String(text);
    if (str.length === 0) return;

    let ctx;
    try { ctx = getAudioContext(); } catch (_e) { return; }
    // Autoplay policy: resume a suspended context (called from a user gesture
    // in our app, but resume() anyway to be safe).
    if (ctx.state === "suspended") {
      try { await ctx.resume(); } catch (_e) { /* keep going */ }
    }

    let waveform;
    try {
      const inst = getTxInstance();
      if (inst == null) return;
      waveform = mod.encode(inst, str, getProtocolId(), TX_VOLUME);
    } catch (_e) {
      return;
    }
    if (!waveform || waveform.byteLength === 0) return;

    // Immediately copy out of WASM heap, then reinterpret as F32 samples.
    const f48 = toFloat32(waveform);
    if (f48.length === 0) return;

    // Resample 48 kHz -> AudioContext rate (linear is fine for this purpose).
    const samples = resampleLinear(f48, GG_SAMPLE_RATE, ctx.sampleRate);

    // Keep these samples as the AEC reference: the mic hears an echo of exactly
    // this waveform, so the canceller can subtract it while we simultaneously
    // listen (full-duplex). Stored at ctx rate so no per-block resample is needed.
    txRef = samples;
    txRefRate = ctx.sampleRate;

    return new Promise((resolve) => {
      try {
        const buffer = ctx.createBuffer(1, samples.length, ctx.sampleRate);
        buffer.getChannelData(0).set(samples);
        const source = ctx.createBufferSource();
        source.buffer = buffer;
        source.connect(ctx.destination);
        source.onended = () => resolve();
        txRefStartMic = micCount; // anchor reference[0] to the mic clock at playback start
        source.start();
      } catch (_e) {
        txRef = null; // playback failed -> nothing to cancel
        resolve(); // playback failed
      }
    });
  }

  function listen(onText) {
    const handler = typeof onText === "function" ? onText : () => {};
    let stopped = false;
    let stream = null;
    let source = null;
    let processor = null;
    let zeroGain = null;
    let rx = null;

    let ctx;
    try { ctx = getAudioContext(); } catch (_e) { /* no-op below */ }

    function stop() {
      stopped = true;
      if (processor) {
        try { processor.onaudioprocess = null; processor.disconnect(); } catch (_e) {}
        processor = null;
      }
      if (source) {
        try { source.disconnect(); } catch (_e) {}
        source = null;
      }
      if (zeroGain) {
        try { zeroGain.disconnect(); } catch (_e) {}
        zeroGain = null;
      }
      if (stream) {
        try { stream.getTracks().forEach((t) => t.stop()); } catch (_e) {}
        stream = null;
      }
    }

    if (!ctx) return stop;

    // Create the echo canceller once. taps spans >= ~85 ms so the speaker->mic
    // latency + echo tail fit inside the filter; stepSize 0.2 converges fast
    // enough to be useful within a short ggwave broadcast (see test-aec.mjs).
    if (!aec) {
      aecTaps = Math.max(4096, Math.ceil(ctx.sampleRate * 0.085));
      aec = createEchoCanceller({ taps: aecTaps, stepSize: 0.2 });
    }

    navigator.mediaDevices
      .getUserMedia({
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
          sampleRate: { ideal: GG_SAMPLE_RATE },
        },
      })
      .then((s) => {
        if (stopped) {
          s.getTracks().forEach((t) => t.stop());
          return;
        }
        stream = s;

        try {
          // RX instance must know the actual AudioContext sample rate: the
          // MediaStreamSource resamples the mic track to ctx.sampleRate, and the
          // ScriptProcessorNode emits ctx.sampleRate Float32 samples.
          rx = getRxInstance(ctx.sampleRate);
        } catch (_e) {
          stop();
          return;
        }
        if (rx == null) {
          stop();
          return;
        }

        try {
          if (ctx.state === "suspended") ctx.resume().catch(() => {});

          source = ctx.createMediaStreamSource(s);
          processor = ctx.createScriptProcessor(RX_BUFFER_SIZE, 1, 1);
          zeroGain = ctx.createGain();
          zeroGain.gain.value = 0; // keep the node live without audible feedback

          processor.onaudioprocess = (e) => {
            if (stopped || rx == null) return;
            try {
              const input = e.inputBuffer.getChannelData(0);
              const n = input.length;

              // Echo-cancel the block: subtract our own TX (txRef) from the mic
              // so only the far-end signal remains. The reference sample for mic
              // sample `g` is txRef[g - txRefStartMic]; the NLMS taps absorb the
              // actual speaker->mic latency (a constant offset just shifts which
              // coefficient holds the echo path). Advance the mic clock for every
              // sample so the reference stays aligned across blocks.
              let out = input;
              if (aec && txRef) {
                if (txRefRate !== ctx.sampleRate) {
                  txRef = resampleLinear(txRef, txRefRate, ctx.sampleRate);
                  txRefRate = ctx.sampleRate;
                }
                out = new Float32Array(n);
                for (let j = 0; j < n; j++) {
                  const ri = micCount - txRefStartMic;
                  const ref = ri >= 0 && ri < txRef.length ? txRef[ri] : 0;
                  out[j] = aec.process(ref, input[j]);
                  micCount++;
                }
                // Free the reference once it is fully played out (echo tail included).
                if (micCount - txRefStartMic > txRef.length + aecTaps) txRef = null;
              } else {
                micCount += n; // keep the mic clock running even when silent
              }

              const res = mod.decode(rx, toBytes(out));
              if (res && res.length > 0) {
                const text = new TextDecoder("utf-8").decode(res);
                handler(text);
              }
            } catch (_e) { /* ignore per-chunk decode errors */ }
          };

          source.connect(processor);
          processor.connect(zeroGain);
          zeroGain.connect(ctx.destination);
        } catch (_e) {
          stop();
        }
      })
      .catch(() => {
        // Mic denied or unavailable -> listen() no-ops.
        stop();
      });

    return stop;
  }

  return {
    available: true,
    broadcast,
    listen,
  };
}
