// web/test-aec.mjs — proves the known-reference echo canceller works.
//
// Simulates a full-duplex session: we transmit a random "reference" signal out
// the speaker while the mic picks up (a) a delayed, filtered copy of that
// reference (the echo) and (b) the far-end "desired" signal we actually want.
// The echo is ~10x louder than the desired signal, so the desired signal is
// unrecoverable WITHOUT cancellation. We stream reference+mic through the AEC
// and show the residual recovers the desired signal.
//
// stepSize note: the library default is 0.05 (per spec), but NLMS with 4096
// taps converges too slowly at 0.05 to cancel within a broadcast-length signal.
// 0.2 converges ~2x faster while keeping the steady-state residual small
// (~29 dB attenuation, >0.94 correlation in this test), which matters because a
// real ggwave preamble is only ~100 ms. The integration in sound.js uses 0.2 too.
//
// Run:  node web/test-aec.mjs

import { createEchoCanceller } from "./aec.js";
import assert from "assert";

// Deterministic PRNG so the test is reproducible run to run.
function mulberry32(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function rms(arr, from = 0, to = arr.length) {
  let s = 0;
  for (let i = from; i < to; i++) s += arr[i] * arr[i];
  return Math.sqrt(s / (to - from));
}

// Pearson correlation between a and b over [from, to).
function pearson(a, b, from = 0, to = Math.min(a.length, b.length)) {
  const n = to - from;
  let sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0;
  for (let i = from; i < to; i++) {
    const av = a[i], bv = b[i];
    sa += av; sb += bv;
    saa += av * av; sbb += bv * bv; sab += av * bv;
  }
  const num = n * sab - sa * sb;
  const den = Math.sqrt((n * saa - sa * sa) * (n * sbb - sb * sb));
  return den === 0 ? 0 : num / den;
}

const TAPS = 4096;     // ~85 ms at 48 kHz
const STEP = 0.2;      // faster convergence than the 0.05 default (see note)
const DELAY = 3000;    // speaker->mic latency (samples)
const FIR_TAPS = 800;  // echo tail (reverberation)
const N = 250000;      // total samples (~5.2 s at 48 kHz)
const WARMUP = 120000; // let coefficients converge before measuring

const rand = mulberry32(0x5eed);

// reference = our TX (loud), desired = far-end signal (quiet).
const ref = new Float32Array(N);
const desired = new Float32Array(N);
for (let i = 0; i < N; i++) {
  ref[i] = (rand() * 2 - 1) * 0.3;
  desired[i] = (rand() * 2 - 1) * 0.03;
}

// Random FIR echo path, normalized to unit energy.
const h = new Float32Array(FIR_TAPS);
let hn = 0;
for (let i = 0; i < FIR_TAPS; i++) { h[i] = rand() * 2 - 1; hn += h[i] * h[i]; }
hn = Math.sqrt(hn);
for (let i = 0; i < FIR_TAPS; i++) h[i] /= hn;

// echo = delayed + filtered reference; mic = echo + desired + tiny sensor noise.
const echo = new Float32Array(N);
const mic = new Float32Array(N);
const NOISE = 0.0005;
for (let i = 0; i < N; i++) {
  let acc = 0;
  for (let k = 0; k < FIR_TAPS; k++) {
    const s = i - DELAY - k;
    if (s >= 0) acc += h[k] * ref[s];
  }
  echo[i] = acc;
  mic[i] = acc + desired[i] + (rand() * 2 - 1) * NOISE;
}

const echoRMS = rms(echo, WARMUP);
const desiredRMS = rms(desired, WARMUP);
console.log(`echo RMS = ${echoRMS.toFixed(4)}, desired RMS = ${desiredRMS.toFixed(4)} (echo ${(echoRMS / desiredRMS).toFixed(1)}x louder)`);

// Stream through the canceller.
const aec = createEchoCanceller({ taps: TAPS, stepSize: STEP });
const residual = new Float32Array(N);
for (let i = 0; i < N; i++) residual[i] = aec.process(ref[i], mic[i]);

// What's left of the echo after subtracting the desired signal.
function leftover(arr, from, to) {
  let s = 0;
  for (let i = from; i < to; i++) { const d = arr[i] - desired[i]; s += d * d; }
  return Math.sqrt(s / (to - from));
}
const before = leftover(mic, WARMUP, N);      // echo + noise (desired unrecoverable)
const after = leftover(residual, WARMUP, N);  // residual echo + noise
const attenuation = 20 * Math.log10(before / after);
const corr = pearson(residual, desired, WARMUP);

console.log(`echo attenuated by ${attenuation.toFixed(1)} dB`);
console.log(`residual <-> desired correlation = ${corr.toFixed(4)}`);

assert.ok(attenuation > 20, `attenuation ${attenuation.toFixed(1)} dB <= 20 dB`);
assert.ok(corr >= 0.9, `correlation ${corr.toFixed(4)} < 0.9`);
console.log("PASS: own echo cancelled >20 dB and far-end signal recovered");
