# js-gundb

Shared GUN/SEA runtime scripts and first-party Rust/WASM bridge wrappers for the [Iceberg Protocol](https://zsozso.info) ecosystem.

## Contents

| File | Type | Purpose |
| --- | --- | --- |
| `gun.js` | Third-party (Zlib OR MIT OR Apache-2.0) | GUN decentralized graph database (`amark/gun`, version `0.2020`) |
| `sea.js` | Third-party (Zlib OR MIT OR Apache-2.0) | GUN SEA cryptography module (`amark/gun`) |
| `gun_bridge.js` | First-party (Apache-2.0) | Thin JS bridge (`window.__gun_bridge`) exposing GUN graph ops and `exportGunGraph` / `importGunGraph` for offline P2P sync |
| `sea_bridge.js` | First-party (Apache-2.0) | Thin JS bridge (`window.__sea_bridge`) exposing GUN SEA crypto ops to Rust/WASM |

## Consumer Attachment (`git subtree`)

- `db` (`zsozso-db`): attached at `js/`
- `admin`, `gun-connect`, `proof-of-zsozso`: attached at `js-gundb/`

```bash
# Pull upstream updates into a consumer repo
git subtree pull --prefix=js-gundb git@github.com:ifinta/js-gundb.git main --squash

# Push local subtree edits back upstream
git subtree push --prefix=js-gundb git@github.com:ifinta/js-gundb.git main
```

*(Use `--prefix=js` inside `db`.)*

## License & Notices

- First-party code: Apache License, Version 2.0 ([`LICENSE`](./LICENSE))
- Attribution & AI collaboration notice: [`NOTICE`](./NOTICE)
- Vendored third-party licenses (`gun.js`, `sea.js`): [`THIRD_PARTY_LICENSES.md`](./THIRD_PARTY_LICENSES.md)
