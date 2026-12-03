// web/aec.js — known-reference acoustic echo canceller (NLMS adaptive filter).
//
// Pure ES module, zero dependencies; runs in the browser and in Node.
//
// Purpose: cancel OUR OWN transmitted audio (the "reference") out of the
// microphone signal so the far-end device's audio (the "desired" signal) can
// be heard while we transmit — turning a half-duplex data-over-sound transport
// full-duplex.
//
// The filter self-trains as it runs: no separate calibration pass is needed.
// During a broadcast's preamble the coefficients converge to the echo path
// (speaker -> air -> microphone), after which the residual is (ideally) just
// the far-end signal plus noise.
//
// `taps` must span the speaker->mic latency PLUS the echo tail. 4096 taps at
// 48 kHz ~ 85 ms, enough to cover a typical phone's speaker->mic round trip
// (~5-50 ms) with margin for reverberation. At other sample rates choose
// taps so taps/sampleRate >= ~85 ms.

export function createEchoCanceller(opts = {}) {
  const taps = opts.taps ?? 4096;
  const stepSize = opts.stepSize ?? 0.05;
  const eps = 1e-6;

  const x = new Float32Array(taps); // circular history of reference samples
  const w = new Float32Array(taps); // adaptive coefficients (learned echo path)
  let head = 0; // write slot == index of the most recent reference sample

  // One sample in, one (echo-cancelled) sample out.
  function process(referenceSample, micSample) {
    x[head] = referenceSample;

    // Echo estimate: y[n] = sum_k w[k] * x[n-k], where x[n-k] is the reference
    // history (k = 0 is the most recent sample). Accumulate ||x||^2 in the
    // same pass for the NLMS normalizer.
    let y = 0;
    let norm = 0;
    let j = head;
    for (let k = 0; k < taps; k++) {
      const xk = x[j];
      y += w[k] * xk;
      norm += xk * xk;
      j -= 1;
      if (j < 0) j = taps - 1;
    }

    // Residual = mic - echo estimate. This is the echo-cancelled signal the
    // far end actually produced (plus noise), returned to the caller.
    const e = micSample - y;

    // Normalized-LMS update: w[k] += stepSize * e * x[n-k] / (||x||^2 + eps).
    const mu = stepSize / (norm + eps);
    j = head;
    for (let k = 0; k < taps; k++) {
      w[k] += mu * e * x[j];
      j -= 1;
      if (j < 0) j = taps - 1;
    }

    head += 1;
    if (head >= taps) head = 0;
    return e;
  }

  return { process };
}
