# js-common

Shared first-party JavaScript/WASM runtime bridges, build tooling, and vendored QR scanner assets for the [Iceberg Protocol](https://zsozso.info) ecosystem.

## Contents

| File | Type | Purpose |
| --- | --- | --- |
| `webrtc_bridge.js` | First-party (Apache-2.0) | Offline WebRTC DataChannel bridge (`window.__webrtc_bridge`) with `Z1:` compact QR signaling, `ZSOZSO_RTCZ:`/`ZSOZSO_RTC:` clipboard signaling, Mycelium IPv6 `400::/7` fast-path & persistent ECDSA P-256 DTLS cert caching (`zsozso_rtc_meta`), heartbeat, and metrics |
| `qr_scanner_bridge.js` | First-party (Apache-2.0) | Offline camera QR scanner bridge (`window.__qr_scanner_bridge`) backed by vendored `zxing-wasm` |
| `log_bridge.js` | First-party (Apache-2.0) | Shared IndexedDB-backed log ring (`zsozso_logs`) parameterized via `window.__LOG_CONFIG` |
| `bundle.js` | First-party (Apache-2.0) | Build-only single-stage JSON-in-HTML PWA bundler (not copied into `dist/`) |
| `zxing_reader.js` | Third-party (MIT) | `zxing-wasm` JS wrapper |
| `zxing_reader.wasm` | Third-party (Apache-2.0 + Emscripten MIT/UIUC-NCSA) | `zxing-cpp` reader-only WebAssembly binary |

## `log_bridge.js` Configuration

Define `window.__LOG_CONFIG` in `index.html` immediately before `<script src="log_bridge.js"></script>`:

```html
<script>
  window.__LOG_CONFIG = {
    appName: 'admin',
    swLogEvent: '__ZSOZSO_ADMIN_SW_LOG',
    windowLogApi: '__admin_log',
    filenamePrefix: 'admin-log-'
  };
</script>
<script src="log_bridge.js"></script>
```

If omitted, safe defaults derived from `appName` (`'app'`, `'__APP_SW_LOG'`, `'__app_log'`, `'app-log-'`) are used.

## Consumer Attachment (`git subtree`)

- `zsozso-common`: attached at `js/`
- `admin`, `gun-connect`, `proof-of-zsozso`: attached at `js-common/`

```bash
# Pull upstream updates into a consumer repo
git subtree pull --prefix=js-common git@github.com:ifinta/js-common.git main --squash

# Push local subtree edits back upstream
git subtree push --prefix=js-common git@github.com:ifinta/js-common.git main
```

*(Use `--prefix=js` inside `zsozso-common`.)*

## License & Notices

- First-party code: Apache License, Version 2.0 ([`LICENSE`](./LICENSE))
- Attribution & AI collaboration notice: [`NOTICE`](./NOTICE)
- Vendored third-party licenses (`zxing-wasm`, `zxing-cpp`, Emscripten): [`THIRD_PARTY_LICENSES.md`](./THIRD_PARTY_LICENSES.md)
