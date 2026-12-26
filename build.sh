#!/usr/bin/env bash
# build.sh — build the app and create deployment bundle
#
# Pipeline:
#   1. Run `dx build --release --platform web --features web`
#   2. Stage output into dist/ (preserves manually-added files like gun.js)
#   3. Stamp a fresh APP_VERSION into dist/<app>/sw.js and dist/<app>/index.html
#   4. Run bundle.js to create the deployment in deploy/<prefix>/
#
# Usage:
#   ./build.sh          — build + bundle for live server
#   ./build.sh -ghpages — build + bundle for GitHub Pages
#   ./build.sh --dry    — print the new APP_VERSION without building
APP_NAME="gun-connect"
PREFIX="gun-connect"

set -euo pipefail

DRY=false
GHPAGES=false
for arg in "$@"; do
  case "$arg" in
    --dry) DRY=true ;;
    -ghpages) GHPAGES=true ;;
  esac
done

# ── 1. Generate CACHE_NAME ────────────────────────────────────────────────────
BUILD_TS="$(date +%Y%m%d-%H%M)"
GIT_HASH="$(git rev-parse --short=8 HEAD)"

if $GHPAGES; then
  APP_VERSION="${APP_NAME}-gh-${BUILD_TS}-${GIT_HASH}"
else
  APP_VERSION="${APP_NAME}-app-${BUILD_TS}-${GIT_HASH}"
fi

echo "APP_VERSION → ${APP_VERSION}"
$DRY && exit 0

# ── 2. Build ──────────────────────────────────────────────────────────────────
echo "Running: dx build --release --platform web --features web"
dx build --release --platform web --features web

# ── 3. Stage to dist ──────────────────────────────────────────────────
DX_OUT="target/dx/${APP_NAME}/release/web/public"
DIST_DIR="dist/${PREFIX}"

echo "Staging ${DX_OUT}/ → ${DIST_DIR}/"
rm -rf "${DIST_DIR}/assets"
mkdir -p "${DIST_DIR}/assets"
cp -r "${DX_OUT}/." "${DIST_DIR}/"
rm -rf "${DX_OUT}"

# Copy app static assets and shared JS/WASM subtree runtime files flat into dist
# (exclude build-only js-common/bundle.js from dist/)
cp sw.js manifest.json favicon.ico icon-192.png icon-512.png "${DIST_DIR}/"
cp js-gundb/gun.js js-gundb/gun_bridge.js js-gundb/sea.js js-gundb/sea_bridge.js \
   js-store/passkey_bridge.js \
   js-common/log_bridge.js js-common/webrtc_bridge.js \
   js-common/qr_scanner_bridge.js js-common/zxing_reader.js js-common/zxing_reader.wasm \
   "${DIST_DIR}/"

# Smart-contract WASM (sc-deploy/*.wasm) is embedded into the app binary at
# compile time via include_bytes!, so it does not need to be copied into dist/.

# ── 4. Stamp CACHE_NAME ──────────────────────────────────────────────────────
sed -i "s|.*var APP_VERSION =.*|var APP_VERSION = '${APP_VERSION}';|" "${DIST_DIR}/sw.js"
echo "Stamped ${DIST_DIR}/sw.js"

sed -i "s|window.__APP_VERSION = '[^']*'|window.__APP_VERSION = '${APP_VERSION}'|" "${DIST_DIR}/index.html"
echo "Stamped ${DIST_DIR}/index.html"

# ── 5. Bundle for deployment ─────────────────────────────────────────────────
echo "Running: node js-common/bundle.js ${DIST_DIR} deploy ${PREFIX}"
node js-common/bundle.js "${DIST_DIR}" deploy "${PREFIX}"

echo ""
echo "Copying icons and manifest file to deploy folder"
cp manifest.json favicon.ico icon-192.png icon-512.png "deploy/${PREFIX}/"

echo ""
echo "✓ Build complete — APP_VERSION: ${APP_VERSION}"
echo "  Deploy from: deploy/${PREFIX}/"
echo "  Test:        npx serve deploy/ -l 8080  →  http://localhost:8080/${PREFIX}/"
