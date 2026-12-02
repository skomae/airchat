# Air Chat

Serverless, peer-to-peer mesh chat for crowds. Runs as a PWA in any browser and as a native Android app (thin WebView shell) from the same code.

## Design

- **Identity** — a discardable P-256 keypair. Identity is the public key; a panic button destroys the key for deniable device attribution.
- **Messages** — signed `(author, seq, timestampMs, parent, content)` envelopes, content-addressed (message ID = SHA-256 of canonical bytes). Per-author monotonic seq.
- **Ordering** — feed by local receive time; threads are reply trees via parent hash.
- **Policy** — future-dated (>1h) messages are displayed but not forwarded (quarantine); messages older than 24h decay; soft TTL caps spread.
- **Codes** — each identity has a 7-digit short code and a 3-word code (both derived from the key) for shoutable recognition; full fingerprint for private verification.
- **Transport (prototype)** — WebRTC DataChannels, LAN host candidates only, manual copy-paste SDP signaling. No server.

## Layout

- `web/` — plain ES-module app (no build, no deps). `crypto.js` (identity/sign/codes), `envelope.js` (canonical encoding), `mesh.js` (WebRTC flood), `store.js` (ephemeral memory), `app.js` + `index.html` + `style.css` (UI), `manifest.webmanifest` + `sw.js` (PWA).
- `android/` — native WebView shell loading `web/` from assets.

## Run

```
# browser / PWA
cd web && python3 -m http.server 8777
open http://127.0.0.1:8777

# self-test (crypto/envelope)
cd web && node test.mjs

# Android
cd android && ./gradlew assembleDebug   # JDK 21 required
```

## Scope

Prototype covers WebRTC/LAN only. Sound signaling, BLE, and WiFi Direct are the next transport layer. A two-peer WebRTC handshake is the remaining manual verification gate.
