# Gun Connect

PWA app for connecting a GUN relay node to a mobile device. Manages GUN database relay configuration and connectivity. Part of the [Iceberg Protocol](https://zsozso.info) ecosystem, built with Rust and [Dioxus](https://dioxuslabs.com/). Runs as a PWA in the browser via WebAssembly.

The architecture and critical logic of this project are the results of human-led AI-assisted engineering. This unique workflow ensures industrial-grade reliability and accelerated deployment.

## Tabs

- **Info** — Public key QR code display, relay connection status, app version
- **Settings** — Offline P2P WebRTC sync (`Log Sync` & two-way `GunDB Sync`), key management, biometric/PIN, language, GUN DB secret, GUN relay URL configuration, persistence

## Offline P2P Sync & Shared JS/WASM Subtrees

- **WebRTC P2P (`P2pConnectButton`):** Clipboard (`ZSOZSO_RTCZ:` / `ZSOZSO_RTC:`) and compact QR (`Z1:`) handshakes with optional Mycelium IPv6 (`400::/7`) fast-path and persistent ECDSA P-256 DTLS certs, plus `deflate-raw`-compressed DataChannel batch streaming for Log Sync and GunDB Sync.
- **Logging (`window.__LOG_CONFIG`):** `index.html` defines `window.__LOG_CONFIG` (`appName: 'gun-connect'`, `swLogEvent: '__GUN_CONNECT_SW_LOG'`, `windowLogApi: '__gun_connect_log'`, `filenamePrefix: 'gun-connect-log-'`) immediately before loading `log_bridge.js`.
- **Vendored subtrees:** `js-common/`, `js-gundb/`, and `js-store/`. `build.sh` copies runtime assets flat into `dist/gun-connect/` (excluding `bundle.js`) and runs `node js-common/bundle.js`.

## Installation

### iOS

- In Safari open the PWA App from web
- Select Share button
- Select "To Home Screen"
- The App Icon will be reachable on the Home Screen, the App gets the latest version of the code automatically

### Android

- In Chrome open the PWA App from web
- Tap the three-dot menu (⋮) in the top-right corner
- Select "Add to Home screen" or "Install app"
- The App Icon will be reachable on the Home Screen, the App gets the latest version of the code automatically

## Build & Run

```bash
# Clone
git clone git@github.com:ifinta/gun-connect.git
cd gun-connect

# Release build (stages JS/WASM subtrees and generates index.html, app.html, sw.js)
./build.sh

# Serve locally
python3 -m http.server 8080 --directory deploy
# → http://localhost:8080/gun-connect/

# Dry run
./build.sh --dry
```

Prerequisites: `rustup target add wasm32-unknown-unknown` and `cargo install dioxus-cli`.

## Related Repositories

- [zsozso.info](https://zsozso.info) — Project website & whitepaper
- [zsozso-common](https://github.com/ifinta/zsozso-common) — Language enum, i18n traits (Cargo git dep)
- [db](https://github.com/ifinta/db) — GUN.js database (Cargo git dep)
- [ledger](https://github.com/ifinta/ledger) — Stellar blockchain (Cargo git dep)
- [store](https://github.com/ifinta/store) — Encrypted persistence (Cargo git dep)
- [js-common](https://github.com/ifinta/js-common), [js-gundb](https://github.com/ifinta/js-gundb), [js-store](https://github.com/ifinta/js-store) — Shared JS/WASM subtrees
