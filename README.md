# js-store

Shared WebAuthn passkey and Web Crypto bridge for the [Iceberg Protocol](https://zsozso.info) ecosystem.

## Contents

| File | Type | Purpose |
| --- | --- | --- |
| `passkey_bridge.js` | First-party (Apache-2.0) | WebAuthn Passkey (PRF) + AES-GCM Web Crypto bridge (`window.__passkey_bridge`) for `zsozso-store` |

## Consumer Attachment (`git subtree`)

- `store` (`zsozso-store`): attached at `js/`
- `admin`, `gun-connect`, `proof-of-zsozso`: attached at `js-store/`

```bash
# Pull upstream updates into a consumer repo
git subtree pull --prefix=js-store git@github.com:ifinta/js-store.git main --squash

# Push local subtree edits back upstream
git subtree push --prefix=js-store git@github.com:ifinta/js-store.git main
```

*(Use `--prefix=js` inside `store`.)*

## License & Notices

- First-party code: Apache License, Version 2.0 ([`LICENSE`](./LICENSE))
- Attribution & AI collaboration notice: [`NOTICE`](./NOTICE)
