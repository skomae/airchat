// cssmodem.js — LoRa-like chirp-spread-spectrum (CSS) acoustic modem.
//
// Pure DSP in plain JavaScript (ES module, no bundler). No Web Audio, no DOM,
// no dependencies. Browser- and Node-compatible.
//
// Framing (one frame, all values are symbol indices 0..255):
//   [ 8 preamble base up-chirps ]
//   [ sync 0xAA, 0x55 ]  [ length byte ]  [ payload bytes ]  [ XOR checksum ]
// where every field AFTER the preamble (sync, length, payload, checksum) is
// protected by a (3,1) repetition code with majority vote.
//
// FEC choice: a (3,1) repetition code with majority vote. Chosen over
// Reed-Solomon for simplicity and dependency-free code; it corrects any single
// symbol error per triple. Repetition is applied uniformly to sync, length,
// payload and checksum (not just the payload) so a lone symbol error anywhere
// in the frame cannot sink it. The ~21 dB CSS processing gain
// (B * symbol_duration = 4000 Hz * 64 ms = 256 = 2^SF) already keeps the raw
// symbol error rate tiny well below 0 dB SNR; repetition coding removes the
// residual errors and lets the frame round-trip several dB lower.

export const Fs = 48000;
export const f0 = 1500;
export const B = 4000;
export const SF = 8;
export const Ns = 1 << SF;                 // 256 symbols
export const N = Math.round(Fs * Ns / B);  // 3072 samples per chirp
export const SYM_SHIFT = N / Ns;           // 12 samples of cyclic shift / symbol
export const SYMBOL_DURATION = N / Fs;     // 0.064 s
export const SYMBOL_RATE = B / Ns;         // 15.625 sym/s

export const PREAMBLE_LEN = 8;
export const FEC_REP = 3;                  // (3,1) repetition code
const SYNC1 = 0xAA;
const SYNC2 = 0x55;
const GUARD_LEAD = Math.round(0.2 * Fs);   // leading silence (samples)
const GUARD_TAIL = Math.round(0.3 * Fs);   // trailing silence (samples)

// --- base up-chirp (complex, length N) ---------------------------------------
// phase[n] = 2*PI * ( f0*n/Fs + (B/(2*N/Fs)) * (n/Fs)^2 )
// Instantaneous frequency = f0 + (B/T)*t sweeps f0 -> f0+B linearly.
// (f0 + B/2) * (N/Fs) = 224.0 cycles exactly, so the chirp starts and ends in
// phase across the N-sample boundary (e^{j*phi[0]} == e^{j*phi[N]}).
const BASE_RE = new Float64Array(N);
const BASE_IM = new Float64Array(N);
{
  const T = N / Fs;
  const k = B / (2 * T); // quadratic phase coefficient
  for (let n = 0; n < N; n++) {
    const t = n / Fs;
    const p = 2 * Math.PI * (f0 * t + k * t * t);
    BASE_RE[n] = Math.cos(p);
    BASE_IM[n] = Math.sin(p);
  }
}

// --- FFT (own implementation, radix-2 core + radix-3 stage) ------------------
function nextPow2(n) {
  let p = 1;
  while (p < n) p <<= 1;
  return p;
}

// In-place iterative radix-2 Cooley-Tukey FFT (forward, e^{-j2pi/N} convention).
function fftRadix2(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      let t = re[i]; re[i] = re[j]; re[j] = t;
      t = im[i]; im[i] = im[j]; im[j] = t;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = -2 * Math.PI / len;
    const wRe = Math.cos(ang), wIm = Math.sin(ang);
    const half = len >> 1;
    for (let i = 0; i < n; i += len) {
      let curRe = 1, curIm = 0;
      for (let j = 0; j < half; j++) {
        const a = i + j, b = i + j + half;
        const vRe = re[b] * curRe - im[b] * curIm;
        const vIm = re[b] * curIm + im[b] * curRe;
        re[b] = re[a] - vRe;
        im[b] = im[a] - vIm;
        re[a] += vRe;
        im[a] += vIm;
        const nRe = curRe * wRe - curIm * wIm;
        curIm = curRe * wIm + curIm * wRe;
        curRe = nRe;
      }
    }
  }
}

// In-place inverse radix-2 FFT (includes 1/n scaling).
function ifftRadix2(re, im) {
  const n = re.length;
  for (let i = 0; i < n; i++) im[i] = -im[i];
  fftRadix2(re, im);
  for (let i = 0; i < n; i++) { re[i] /= n; im[i] = -im[i] / n; }
}

// 3072-point DFT via mixed-radix Cooley-Tukey: N = 3 * 1024 (radix-3 outer,
// radix-2 inner). N = 3072 is not a power of two, so a pure radix-2 FFT cannot
// be used at the exact chirp length; this gives the exact 3072-point spectrum.
const _T1R = new Float64Array(1024), _T1I = new Float64Array(1024);
const _T2R = new Float64Array(1024), _T2I = new Float64Array(1024);
{
  for (let n2 = 0; n2 < 1024; n2++) {
    const a1 = -2 * Math.PI * n2 / 3072;
    _T1R[n2] = Math.cos(a1); _T1I[n2] = Math.sin(a1);
    const a2 = -2 * Math.PI * 2 * n2 / 3072;
    _T2R[n2] = Math.cos(a2); _T2I[n2] = Math.sin(a2);
  }
}

function fft3072(re, im) {
  const M = 1024;
  const W3r = -0.5, W3i = -0.8660254037844386;       // W_3^1
  const W3r2 = -0.5, W3i2 = 0.8660254037844386;      // W_3^2
  const outRe = new Float64Array(3072), outIm = new Float64Array(3072);
  for (let k1 = 0; k1 < 3; k1++) {
    const gRe = new Float64Array(M), gIm = new Float64Array(M);
    if (k1 === 0) {
      for (let n2 = 0; n2 < M; n2++) {
        gRe[n2] = re[n2] + re[M + n2] + re[2 * M + n2];
        gIm[n2] = im[n2] + im[M + n2] + im[2 * M + n2];
      }
    } else if (k1 === 1) {
      for (let n2 = 0; n2 < M; n2++) {
        const x0r = re[n2], x0i = im[n2];
        const x1r = re[M + n2], x1i = im[M + n2];
        const x2r = re[2 * M + n2], x2i = im[2 * M + n2];
        const w1r = W3r * x1r - W3i * x1i, w1i = W3r * x1i + W3i * x1r;
        const w2r = W3r2 * x2r - W3i2 * x2i, w2i = W3r2 * x2i + W3i2 * x2r;
        const sr = x0r + w1r + w2r, si = x0i + w1i + w2i;
        const tr = _T1R[n2], ti = _T1I[n2];
        gRe[n2] = sr * tr - si * ti;
        gIm[n2] = sr * ti + si * tr;
      }
    } else {
      for (let n2 = 0; n2 < M; n2++) {
        const x0r = re[n2], x0i = im[n2];
        const x1r = re[M + n2], x1i = im[M + n2];
        const x2r = re[2 * M + n2], x2i = im[2 * M + n2];
        const w1r = W3r2 * x1r - W3i2 * x1i, w1i = W3r2 * x1i + W3i2 * x1r;
        const w2r = W3r * x2r - W3i * x2i, w2i = W3r * x2i + W3i * x2r;
        const sr = x0r + w1r + w2r, si = x0i + w1i + w2i;
        const tr = _T2R[n2], ti = _T2I[n2];
        gRe[n2] = sr * tr - si * ti;
        gIm[n2] = sr * ti + si * tr;
      }
    }
    fftRadix2(gRe, gIm);
    for (let k2 = 0; k2 < M; k2++) {
      outRe[k1 + 3 * k2] = gRe[k2];
      outIm[k1 + 3 * k2] = gIm[k2];
    }
  }
  re.set(outRe);
  im.set(outIm);
}

// --- encoding ----------------------------------------------------------------

function asciiBytes(text) {
  const bytes = [];
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c > 255) throw new Error('cssmodem: only ASCII (0..255) payloads supported');
    bytes.push(c);
  }
  return bytes;
}

// Full symbol stream for a payload: preamble + repetition-coded
// (sync, length, payload, checksum). Exposed for testing.
export function encodeToSymbols(text) {
  const bytes = asciiBytes(text);
  const L = bytes.length;
  if (L > 255) throw new Error('cssmodem: payload too long (max 255 bytes)');
  let checksum = L; // XOR of [length, ...payload]
  for (const b of bytes) checksum ^= b;

  const symbols = [];
  for (let i = 0; i < PREAMBLE_LEN; i++) symbols.push(0);
  const rep = (v) => { symbols.push(v, v, v); };
  rep(SYNC1);
  rep(SYNC2);
  rep(L);
  for (const b of bytes) rep(b);
  rep(checksum);
  return symbols;
}

// Encode a payload string into a real Float32Array of audio samples.
//
// Symbol s is the base chirp shifted in FREQUENCY by s * (B/Ns) Hz, i.e.
//   c_s[n] = c[n] * exp(j*2*pi*s*n/N)
// and we transmit its real part cos(phi[n] + 2*pi*s*n/N). This is the standard
// CSS construction: dechirping (multiply by conj(base chirp)) yields the exact
// complex tone exp(j*2*pi*s*n/N) -> FFT bin s with full energy. (The spec's
// "cyclic time shift by s*N/Ns samples" is equivalent to this frequency shift
// only for a critically-sampled chirp where N == Ns; here N = 12*Ns, so a
// literal time shift would split the dechirped energy between bin s and bin
// s-Ns. The frequency-shift form is what makes it land exactly in bin s.)
export function encode(text) {
  const symbols = encodeToSymbols(text);
  const total = GUARD_LEAD + symbols.length * N + GUARD_TAIL;
  const out = new Float32Array(total);
  for (let i = 0; i < symbols.length; i++) {
    const s = symbols[i];
    const base = GUARD_LEAD + i * N;
    for (let n = 0; n < N; n++) {
      const w = 2 * Math.PI * s * n / N;
      out[base + n] = BASE_RE[n] * Math.cos(w) - BASE_IM[n] * Math.sin(w);
    }
  }
  return out;
}

// --- decoding ----------------------------------------------------------------

// Demodulate one symbol directly from the real samples (no Hilbert transform).
// The transmitted real signal is cos(phi_s). Multiplying by conj(base chirp)
//   y[n] = cos(phi_s) * (cos(phi) - j*sin(phi)) = 1/2 * e^{j(phi_s - phi)} + 1/2 * e^{-j(phi_s + phi)}
// The first term is an exact complex tone at bin s (magnitude N/2); the second
// ("image") term lives at negative frequencies -> high FFT bins (~2368..2880),
// outside the 0..Ns-1 search range, so argmax over bins 0..Ns-1 is exact.
function demodSymbol(samples, start) {
  const re = new Float64Array(N), im = new Float64Array(N);
  for (let n = 0; n < N; n++) {
    const x = samples[start + n];
    re[n] = x * BASE_RE[n];   // Re(x * conj(c))
    im[n] = -x * BASE_IM[n];  // Im(x * conj(c))
  }
  fft3072(re, im);
  let best = 0, bestMag = -1;
  for (let k = 0; k < Ns; k++) {
    const m = re[k] * re[k] + im[k] * im[k];
    if (m > bestMag) { bestMag = m; best = k; }
  }
  return best;
}

// Detect the frame start by cross-correlating the real signal with the full
// preamble reference (PREAMBLE_LEN concatenated base up-chirps). A clean peak
// has magnitude ~= PREAMBLE_LEN * N/2; the largest spurious peak a (3,1)
// repetition-coded run of identical symbols can produce is ~= 3 * N/2, so the
// true peak wins by a wide margin even under heavy noise.
export function demodulate(samples) {
  const M = samples.length;
  if (M < N * (PREAMBLE_LEN + 1)) return null;

  const refLen = PREAMBLE_LEN * N;
  const m2c = nextPow2(M + refLen - 1);
  const XRe = new Float64Array(m2c), XIm = new Float64Array(m2c);
  const RRe = new Float64Array(m2c), RIm = new Float64Array(m2c);
  for (let n = 0; n < M; n++) XRe[n] = samples[n];
  for (let n = 0; n < refLen; n++) RRe[n] = BASE_RE[n % N];
  fftRadix2(XRe, XIm);
  fftRadix2(RRe, RIm);
  for (let k = 0; k < m2c; k++) {
    const xr = XRe[k], xi = XIm[k], rr = RRe[k], ri = RIm[k];
    XRe[k] = xr * rr + xi * ri;   // Re(X * conj(R))
    XIm[k] = xi * rr - xr * ri;   // Im(X * conj(R))
  }
  ifftRadix2(XRe, XIm);

  let frameStart = -1, peak = -1;
  const limit = M - refLen;
  for (let k = 0; k <= limit; k++) {
    const m = XRe[k] * XRe[k] + XIm[k] * XIm[k];
    if (m > peak) { peak = m; frameStart = k; }
  }
  const expectPeak = PREAMBLE_LEN * (N / 2); // clean peak ~= 8 * 1536
  if (frameStart < 0 || peak < (0.25 * expectPeak) * (0.25 * expectPeak)) return null;

  const nSymbols = Math.floor((M - frameStart) / N);
  const symbols = new Int32Array(nSymbols);
  for (let i = 0; i < nSymbols; i++) {
    symbols[i] = demodSymbol(samples, frameStart + i * N);
  }
  return { frameStart, symbols, peak: Math.sqrt(peak) };
}

// Reassemble bytes from an aligned symbol stream (skips preamble detection).
// Returns the payload string or null on sync/length/checksum failure.
export function decodeSymbols(symbols) {
  const n = symbols.length;
  let pos = PREAMBLE_LEN;
  function vote() {
    if (pos + FEC_REP > n) return -1;
    const a = symbols[pos], b = symbols[pos + 1], c = symbols[pos + 2];
    pos += FEC_REP;
    if (a === b || a === c) return a;
    if (b === c) return b;
    return a; // all three differ: no majority, keep first (checksum will reject)
  }
  const sync1 = vote();
  const sync2 = vote();
  if (sync1 !== SYNC1 || sync2 !== SYNC2) return null;
  const L = vote();
  if (L < 0 || L > 255) return null;
  const bytes = [];
  for (let i = 0; i < L; i++) {
    const b = vote();
    if (b < 0) return null;
    bytes.push(b);
  }
  const checksum = vote();
  if (checksum < 0) return null;
  let expected = L;
  for (const b of bytes) expected ^= b;
  if (checksum !== expected) return null;
  return String.fromCharCode(...bytes);
}

// Full decode: detect preamble, demodulate, reassemble, verify.
export function decode(samples) {
  const d = demodulate(samples);
  if (!d) return null;
  return decodeSymbols(d.symbols);
}
