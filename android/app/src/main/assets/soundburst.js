// soundburst.js — Web Audio TX/RX for the CSS chirp modem (noise-robust bursts).
//
// Unlike sound.js (ggwave SDP signaling), this carries short MESSAGE bursts over
// sound with the LoRa-like chirp modem. TX: encode text -> play samples. RX:
// capture the mic, accumulate, and periodically scan for a frame.
import * as modem from './cssmodem.js';

let sharedCtx = null;

function ensureCtx() {
  if (!sharedCtx) sharedCtx = new (window.AudioContext || window.webkitAudioContext)();
  return sharedCtx;
}

function resampleLinear(samples, fromRate, toRate) {
  if (fromRate === toRate) return samples;
  const ratio = fromRate / toRate;
  const out = new Float32Array(Math.round(samples.length / ratio));
  for (let i = 0; i < out.length; i++) {
    const src = i * ratio;
    const i0 = Math.floor(src);
    const i1 = Math.min(i0 + 1, samples.length - 1);
    out[i] = samples[i0] + (samples[i1] - samples[i0]) * (src - i0);
  }
  return out;
}

function append(a, b) {
  const out = new Float32Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

export async function soundBurstInit() {
  const available = typeof window !== 'undefined'
    && !!(window.AudioContext || window.webkitAudioContext)
    && !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia);

  return {
    available,

    // Encode text and play it through the speakers; resolves when playback ends.
    async broadcast(text) {
      const ctx = ensureCtx();
      await ctx.resume();
      const samples = modem.encode(String(text)); // Float32Array at modem.Fs
      const buffer = ctx.createBuffer(1, samples.length, modem.Fs);
      buffer.getChannelData(0).set(samples);
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(ctx.destination);
      return new Promise((resolve) => {
        source.onended = () => resolve();
        source.start();
      });
    },

    // Start capturing and decoding; onText(decodedString) fires on each frame.
    // Returns a stop() function.
    listen(onText) {
      let stopped = false;
      let mediaStream = null;
      let processor = null;
      let buf = new Float32Array(0);
      let timer = null;
      let ctx = null;

      (async () => {
        try {
          mediaStream = await navigator.mediaDevices.getUserMedia({
            audio: { sampleRate: modem.Fs, echoCancellation: false, noiseSuppression: false, autoGainControl: false },
          });
        } catch (e) {
          return; // mic denied — silently unavailable
        }
        if (stopped) { mediaStream.getTracks().forEach((t) => t.stop()); return; }
        ctx = ensureCtx();
        const srcNode = ctx.createMediaStreamSource(mediaStream);
        processor = ctx.createScriptProcessor(4096, 1, 1);
        processor.onaudioprocess = (e) => {
          if (stopped) return;
          const chunk = e.inputBuffer.getChannelData(0);
          buf = append(buf, resampleLinear(chunk, ctx.sampleRate, modem.Fs));
          // Cap the sliding window (~30 s) so decode stays bounded.
          const maxLen = Math.round(30 * modem.Fs);
          if (buf.length > maxLen) buf = buf.slice(buf.length - maxLen);
        };
        srcNode.connect(processor);
        processor.connect(ctx.destination);

        // Periodically scan the accumulated buffer for a frame.
        timer = setInterval(() => {
          if (stopped || buf.length < modem.N * (modem.PREAMBLE_LEN + 1)) return;
          const payload = modem.decode(buf);
          if (payload) {
            onText(payload);
            buf = new Float32Array(0); // reset after a successful decode
          }
        }, 1500);
      })();

      return () => {
        stopped = true;
        if (timer) clearInterval(timer);
        if (processor) { try { processor.disconnect(); } catch (e) {} }
        if (mediaStream) { try { mediaStream.getTracks().forEach((t) => t.stop()); } catch (e) {} }
      };
    },
  };
}
