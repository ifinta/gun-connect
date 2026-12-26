# todo:

---

## GitHub Pages deploy — eljárás új app felhúzásához

Minta: `gun-connect`, `admin`, `proof-of-zsozso`. GH Pages URL ugyanaz mint a
live, csak `ifinta.github.io/<prefix>/` alatt (`admin`, `gun-connect`,
`proof-of-zsozso`).

### Lokálisan (egyszer per app)

1. **`build.sh`** — `-ghpages` flag támogatás:
   - `GHPAGES=false` arg parser, `APP_VERSION` infix `-gh-` vagy `-app-`.
   - Shared JS/WASM assets staged from `js-common/`, `js-gundb/`, and `js-store/` `git subtree` directories flat into `${DIST_DIR}/` (excluding build-only `js-common/bundle.js`).
   - `node js-common/bundle.js "${DIST_DIR}" deploy "${PREFIX}"` bundles runtime assets into `index.html` and copies `sw.js`.
2. **`.github/workflows/deploy.yml`** — másolás gun-connect-ből, csak az
   `upload-pages-artifact` lépés `path:` sorát kell az app deploy mappájára
   cserélni (`deploy/<prefix>`).
3. **Commit + push** main ágra.

### GitHub UI (egyszer per repo)

- **Settings → Secrets and variables → Actions**: `CARGO_SSH_KEY`
  (ugyanaz az SSH private key, amit a többi appnál; deploy key read-only
  access-szel a privát `zsozso-common` / `-db` / `-ledger` / `-store` repókhoz).
  Secrets nem oszthatók meg repók között — minden új appban újra kell rakni.
- **Settings → Pages → Source**: `GitHub Actions` (NEM "Deploy from a branch").
- (Opcionális) **Settings → Environments → github-pages**: `main`-re szűkített
  deployment branches.

### Lokális teszt `-ghpages` build-del

```bash
./build.sh -ghpages
npx serve deploy/ -l 8080   # → http://localhost:8080/<prefix>/
```

### Ismert buktatók

- Ha `cargo fetch` "Permission denied (publickey)" hibával bukik → a
  `CARGO_SSH_KEY` secret hiányzik vagy nincs bekötve minden privát
  függőség repóba.
- Ha a deploy job panaszkodik hogy "Pages site not yet created" → a
  Settings → Pages source még nincs `GitHub Actions`-re állítva.
- `Dioxus.toml` `base_path` lokálisan módosul a `build.sh` sed-jétől
  (dirty working tree) — commit előtt visszaállítani.

---

## LOG rendszer — peer-review pontok (2026-04)

Kanonikus forrás: `js-common/log_bridge.js` (`git subtree`, `window.__LOG_CONFIG`
paraméterezéssel az `index.html`-ben); `sw.js` per-app.

Sor-formátum (grep-barát):
`YYYY-MM-DD HH:MM:SS.MMM APP:<app> LL:<level> <szöveg>` — `<level>` ∈ {LOG, ERR, SW, SWE}.

### Kész

- [x] **7** — `get_all()` verseny: `pullSwLogs()` promise-alapú, awaitelt olvasás, 1500 ms timeout.
- [x] **9** — Időbélyeg `YYYY-MM-DD HH:MM:SS.MMM` (ISO-közeli).
- [x] **10** — Három ring-méret (MEMORY_MAX / MAX_DB_ENTRIES / __SW_LOG_MAX) kommentált + kereszthivatkozott.
- [x] **Formátum** — `APP:` és `LL:` előtagok.

### To remember

- [ ] **3** — `pushSwLine` dedup már TS-levágott kulcsot használ és a legfrissebbet tartja meg; okosabb LRU-t később.
- [ ] **6** — `readAllLines` sort stabilitásra épít; ha kell, secondary key-ként az `id`-t vesszük.

### After test — we have time for it

- [ ] **1** — `trimDbIfNeeded` fire-and-forget a `persistLine`-ban: `catch` / burst-védelem.
- [ ] **2** — SW ring nem perzisztens (iOS): SW-ből közvetlenül IDB, vagy IDB-bootolás.
- [ ] **4** — `MESSAGE_PREFIX` vs `SW_LOG_EVENT` drift: 5 s-os silent-SW warning.
- [ ] **5** — `version()` cold-start detektálás a DB-ből is.

JSON payload + szűrő UI törölve — marad a plain-text grep-barát formátum.


---

## Development Methodology

We follow **manual test-driven development** within an agile workflow:
1. Pick a small target from the TODO or a near-term goal
2. Implement the minimal change
3. Test manually in the browser (PWA on mobile and/or desktop)
4. If it works → commit. If not → iterate (fix → test again)
5. Update documentation **only when a step target is reached** — not at every micro-change

The architecture and critical logic of this project are the results of human-led AI-assisted engineering. This unique workflow ensures industrial-grade reliability and accelerated deployment.

> **Rule:** Don't update docs speculatively. Document what **is**, not what **might be**.

---

## Code Structure Vision

**Current (Phase 1+2):** 6 PWA apps + 4 shared Rust libraries (Cargo git deps) + 3 shared JS/WASM subtree repos (`js-common`, `js-gundb`, `js-store`). Relay management logic consolidated into `zsozso-ledger::relay`, and shared Dioxus UI components (`P2pConnectButton`, `LanguageSelector`, `UiError`) live in `zsozso-common` (`--features ui`).

**Later (Phase 3):** Expand shared UI components (auth gate, settings panel, key management UI, log viewer, tab bar), publish libraries as open source alongside `gun-connect`, and maintain the Soroban smart contract project:
- `proof-of-zsozso-sc` — a vault SC for ZSOZSO token locking on Stellar Mainnet

---

## Near-Term Targets

- **LOG:** ~~Every app sends logs to admin.~~ (Done via offline WebRTC P2P `P2pConnectButton`: clipboard `ZSOZSO_RTCZ:`/`ZSOZSO_RTC:` + compact `Z1:` QR signaling, Mycelium `400::/7` persistent ECDSA P-256 DTLS certs in `zsozso_rtc_meta`, `deflate-raw` compressed DataChannel batches, and `__zsozso_log_probe` shared-storage safety gate.)
- **GUN relay sharing:** `gun-connect` app manages relay discovery + sharing between apps/users. Relay discovery (3-phase XDR scanning) and publishing (ManageData transactions) now live in `zsozso-ledger::relay`. Both admin and gun-connect use thin wrappers that adapt Dioxus Signals to the library's callback interface. The `Ledger` trait now also exposes `horizon_url()` and `network_passphrase()`.
- **MLM network:** `mlm` and `merlin` apps — build and manage the Antarctica MLM hierarchy. Merlin is the root node.
- **Biometric sharing:** Understand and handle WebAuthn passkey sharing between PWA apps on the same device. Needs research + iteration to find a good solution.

---

## Tooling & Build Commands

### Everyday commands

```bash
# Dev server with hot-reload
dx serve --platform web

# Release build
./build.sh

# Dry run — show CACHE_NAME without building
./build.sh --dry
```

### When dependencies change or builds fail

```bash
# Remove lock file and re-resolve all dependencies
rm Cargo.lock
cargo update
```

This is needed when:
- A shared library (`zsozso-common`, `zsozso-db`, `zsozso-ledger`, `zsozso-store`) was updated
- Dependency conflicts arise after editing `Cargo.toml`
- Build errors point to version mismatches

### Updating dioxus-cli

```bash
# Fast: install pre-built binary (seconds, no compilation)
cargo binstall dioxus-cli --force

# Slow: build from source (minutes, compiles everything)
cargo install dioxus-cli --force
```

`cargo-binstall` downloads a pre-compiled binary from GitHub releases — **much faster** (seconds vs. 5-10+ minutes). The downside: the binary may lag behind the latest source by a few days. For day-to-day work, `binstall` is the right choice. Use source install only if you need a bleeding-edge fix not yet in a release.

To install `cargo-binstall` itself (one-time):
```bash
cargo install cargo-binstall --locked
```
or install a precompiled binary: https://github.com/cargo-bins/cargo-binstall/issues/1634
((because the desktop:pici (bookworm) we use dioxus@0.7.5 . needs better clib :D I don't want to use sid, only for nvidia :D gpu ...))
---

## simple steps:
- setup a gun server
- ~~implement relay connection status display~~ (done — Info tab shows relay status with check button)

## known issues:
#### (not yet solved, but it isn't mandatory to correct it):
- The status not changing - partially - if I change the language and we are in an async function

## interapp communication (select approach later):
- GUN.js real-time sync — apps share data through the decentralized GUN database (already available)
- BroadcastChannel API — same-origin inter-tab messaging (instant, no server needed)
- SharedWorker — same-origin shared background thread between app tabs
- PostMessage — cross-origin iframe/window communication
- URL deep links — pass data between apps via URL parameters
- Clipboard — copy/paste public keys, addresses between apps
- Web Share API — native share sheet to pass data between apps
- Shared IndexedDB / localStorage — same-origin apps read/write shared storage

## bigger steps:
- ~~generate unique app icons~~ (done)
- a good graphics design (styles...(learn it) use components!)
- remove unused tabs (CYF, Zsozso, Networking, Log) and their controller methods
- ~~integrate db, ledger, store as git submodules instead of copied source~~ (done — now Cargo git deps via zsozso-common/zsozso-db/zsozso-ledger/zsozso-store)

# for dev's:

## Architecture

The application targets **PWA (Progressive Web App) only** — all code compiles to WebAssembly and runs in the browser. There are no desktop or native feature flags; the single `web` feature is the default.

```
src/
├── main.rs                  # Entry point — Dioxus web launch
├── i18n.rs                  # Language enum (English, Hungarian, French, German, Spanish)
├── sss.rs                   # Shamir's Secret Sharing over GF(256)
└── ui/                      # (db, ledger, store are Cargo git deps — not in src/)
    ├── mod.rs               # Dioxus UI entry — app() component
    ├── clipboard.rs         # Clipboard — navigator.clipboard API
    ├── actions.rs           # Async UI actions
    ├── state.rs             # Reactive wallet state (signals)
    ├── controller.rs        # AppController — bridges state ↔ actions
    ├── status.rs            # TxStatus enum
    ├── toast.rs             # UpdateNotification — SW update toast
    ├── view.rs              # Main view layout, auth gate, tab bar
    ├── tabs/
    │   ├── mod.rs           # Tab enum
    │   ├── info.rs          # Info tab — public key QR, relay status (MAIN TAB)
    │   └── settings.rs      # Settings tab — key management, GUN relay URL config
    └── i18n/                # UiI18n trait — all UI-facing strings
        ├── mod.rs
        ├── english.rs
        ├── hungarian.rs
        ├── french.rs
        ├── german.rs
        └── spanish.rs
```

### JS Bridges (via `git subtree`: `js-common/`, `js-gundb/`, `js-store/`)

| Bridge | Subtree Path | Rust module | Purpose |
|--------|--------------|-------------|---------|
| `__gun_bridge` | `js-gundb/gun_bridge.js` (+ `gun.js`) | `db::gundb` | GUN decentralised database & P2P graph sync |
| `__sea_bridge` | `js-gundb/sea_bridge.js` (+ `sea.js`) | `db::sea` | GUN SEA crypto |
| `__passkey_bridge` | `js-store/passkey_bridge.js` | `store::passkey` | WebAuthn + AES-GCM |
| `__gun_connect_log` | `js-common/log_bridge.js` (`window.__LOG_CONFIG`) | — | In-app IndexedDB log ring buffer |
| `__webrtc_bridge` | `js-common/webrtc_bridge.js` | `zsozso_common::ui::p2p_button` | Offline WebRTC DataChannel (`Z1:` QR, `RTCZ:`/`RTC:`, Mycelium DTLS cert) |
| `__qr_scanner_bridge` | `js-common/qr_scanner_bridge.js` (+ `zxing_reader.*`) | `zsozso_common::ui::p2p_button` | Offline camera QR scanner |

### Service Worker Update Strategy

- `index.html` registers the SW with `updateViaCache: 'none'`
- New SW calls `skipWaiting()` + `clients.claim()` for immediate activation
- `CACHE_NAME` in `sw.js` is stamped by `build.sh` on every deploy
- Toast polls `window.__ZSOZSO_UPDATE_READY` and shows a "Refresh" button

### Internationalization

| Trait | Module | Purpose |
|-------|--------|---------|
| `UiI18n` | `ui/i18n` | All UI-facing strings |
| `LedgerI18n` | `ledger/i18n` | Blockchain operation messages |
| `StoreI18n` | `store/i18n` | Secret storage messages |
| `ScI18n` | `ledger/sc/i18n` | Smart contract messages |
| `DbI18n` | `db/i18n` | Database messages |

### Target Platforms

| Platform | Status |
|----------|--------|
| Web (WASM/PWA) | ✅ Primary target |
| iOS Safari (PWA) | ✅ Share → "Add to Home Screen" |
| Android Chrome (PWA) | ✅ Menu → "Add to Home screen" |
| Desktop Chrome/Edge (PWA) | ✅ Address bar install icon |
