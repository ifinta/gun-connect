#!/usr/bin/env node
/**
 * bundle.js — Bundle all build assets into app.html with a dynamic service-worker deployment.
 *             Saves the embedded app as app.html, a bootloader index.html, and a generated sw.js.
 *
 * Usage:  node bundle.js <source-folder> <deploy-folder> <base-path> <app-version> [message-prefix]
 */

const fs   = require('fs');
const path = require('path');
const zlib = require('zlib');

// ── CLI args ─────────────────────────────────────────────────────────────────
const srcFolder    = process.argv[2];
const deployFolder = process.argv[3];
const basePath     = (process.argv[4] || '').replace(/^\/|\/$/g, '');
const appVersion   = process.argv[5];
const customMsgPrefix = process.argv[6];
const appName    = basePath;
const basePrefix = basePath ? `/${basePath}/` : '/';

if (!srcFolder || !deployFolder || !appVersion) {
    console.error('Usage: node bundle.js <source-folder> <deploy-folder> <base-path> <app-version> [message-prefix]');
    process.exit(1);
}

if (!fs.existsSync(srcFolder)) {
    console.error(`Error: source folder not found: ${srcFolder}`);
    process.exit(1);
}

// ── Mime type map ────────────────────────────────────────────────────────────
const MIME_BY_EXT = {
    '.html':        'text/html',
    '.css':         'text/css',
    '.js':          'application/javascript',
    '.json':        'application/json',
    '.map':         'application/json',
    '.webmanifest': 'application/manifest+json',
    '.png':         'image/png',
    '.ico':         'image/x-icon',
    '.svg':         'image/svg+xml',
    '.wasm':        'application/wasm',
    '.woff':        'font/woff',
    '.woff2':       'font/woff2',
};

// ── Collect files recursively ────────────────────────────────────────────────
function walkDir(dir, base) {
    let results = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        const rel  = path.join(base, entry.name);
        if (entry.isDirectory()) {
            results = results.concat(walkDir(full, rel));
        } else if (entry.isFile()) {
            results.push(rel);
        }
    }
    return results;
}

const SKIP = new Set(['sw.js', 'index.html']);
const allFiles = walkDir(srcFolder, '').filter(f => !SKIP.has(f));

// ── Build the compressed ASSETS and MIME objects ─────────────────────────────
const compactAssets = {};
const mimeTypes = {};
let totalRaw = 0;
let totalCompact = 0;

for (const relPath of allFiles) {
    const absPath  = path.join(srcFolder, relPath);
    const buf      = fs.readFileSync(absPath);
    const ext      = path.extname(relPath).toLowerCase();
    const mime     = MIME_BY_EXT[ext] || 'application/octet-stream';
    const key      = relPath.split(path.sep).join('/');

    mimeTypes[key] = mime;
    totalRaw      += buf.length;

    // Minden asset tömörítése maxos (level 9) gzip-eléssel
    const gzBuf = zlib.gzipSync(buf, { level: 9 });
    compactAssets[key] = gzBuf.toString('base64');
    totalCompact += gzBuf.length;
}

// ── Marker used for JSON extraction ──────────────────────────────────────────
const MARKER = '__EMBEDDED_ASSETS_START__';

// ── Generate HTML by inserting all compressed assets before </body> ──────────
function generateAppIndexHtml(htmlFile, dataSection, extraScriptSection = '') {
    const html = fs.readFileSync(path.join(srcFolder, htmlFile), 'utf8');
    const bodyClose = html.lastIndexOf('</body>');
    if (bodyClose === -1) {
        console.error('Error: </body> not found in ' + htmlFile);
        process.exit(1);
    }
    const injected = extraScriptSection
    ? `${dataSection}\n${extraScriptSection}\n`
    : `${dataSection}\n`;

    return html.slice(0, bodyClose) + injected + html.slice(bodyClose);
}

// ── Output generálás (index.html + app.html + sw.js) ─────────────────────────
const outFolder = basePath ? path.join(deployFolder, basePath) : deployFolder;
fs.mkdirSync(outFolder, { recursive: true });

// EGYETLEN LÉPCSŐ: Összes asset becsomagolása egy JSON-be, és injektálása az app.html-be
const allAssetsJson = JSON.stringify({ assets: compactAssets, mime: mimeTypes });
const appDataSection = `<script type="application/json" id="${MARKER}">\n${allAssetsJson}\n</script>`;

// Fixen beágyazott Service Worker kezelő és frissítő script
const appPrefix = basePath;

const swBootstrapScript = `    <script>
let APP_NAME = ${JSON.stringify(appPrefix)};
let PREFIX = ${JSON.stringify(appPrefix)};

if ('serviceWorker' in navigator) {

    // 1. Háttérben futó frissítés-ellenőrző ciklus (10 másodpercenként)
    function tick() {
        console.log("[App] checking for updates...");
        navigator.serviceWorker.ready.then(reg => {
            reg.update();
        });
        setTimeout(tick, 10000);
    }

    // 2. Banner megjelenítése (elmentve a várakozó workert a gombra)
    var _swRefreshing = false;
    function _showRefreshBanner(waitingWorker) {
        if (_swRefreshing) return;
        var banner = document.getElementById('sw-update-banner');
        if (banner) {
            banner.style.display = 'block';
            document.getElementById('sw-refresh-btn').waitingWorker = waitingWorker;
        }
    }

    // 3. A HTML-ben lévő Refresh gomb eseménykezelője
    document.getElementById('sw-refresh-btn').addEventListener('click', function() {
        console.log('[App] setting hints flag and triggering SW takeover...');
        localStorage.setItem(PREFIX + '_show_hints', '1');

        // Megkérjük a várakozó új SW-t, hogy lépjen életbe (SKIP_WAITING)
        var worker = this.waitingWorker;
        if (worker) {
            worker.postMessage({ action: 'SKIP_WAITING' });
        } else {
            window.location.reload();
        }
    });

    // 4. Amikor az új SW átveszi az irányítást -> Tiszta újratöltés
    navigator.serviceWorker.addEventListener('controllerchange', function() {
        if (_swRefreshing) return;
        _swRefreshing = true;
        console.log('[App] new Service Worker active — reloading page now ✓');
        window.location.reload();
    });

    // 5. Meglévő SW regisztráció lekérése (vagy regisztrálás, ha direktben nyitották meg az app.html-t)
    navigator.serviceWorker.getRegistration(\`/\${PREFIX}/\`).then(function(existingReg) {
        if (existingReg) {
            return existingReg;
        }
        return navigator.serviceWorker.register(\`/\${PREFIX}/sw.js\`, {
            scope: \`/\${PREFIX}/\`,
            updateViaCache: 'none'
        });
    }).then(function(reg) {
        console.log('[App] Service Worker active/monitored, scope:', reg.scope);

        // A: Ha már eleve ott vár a háttérben az új verzió (pl. egy korábbi lapnyitásból)
        if (reg.waiting) {
            _showRefreshBanner(reg.waiting);
        }

        // B: Ha futás közben érkezik meg és települ le az új verzió
        reg.addEventListener('updatefound', () => {
            const newWorker = reg.installing;
            if (newWorker) {
                newWorker.addEventListener('statechange', () => {
                    // Csak akkor mutatjuk, ha teljesen letöltődött (installed) ÉS ez egy frissítés
                    if (newWorker.state === 'installed' && navigator.serviceWorker.controller) {
                        console.log('[App] New update installed and waiting');
                        _showRefreshBanner(newWorker);
                    }
                });
            }
        });
    }).catch(function(err) {
        console.log('[App] Service Worker setup failed:', err.message || err);
    });

    // Ciklus indítása
    tick();

    // 6. ÚJRATÖLTÉS UTÁN: A meglévő Hints Modal és verziók ellenőrzése
    if (localStorage.getItem(PREFIX + '_show_hints') === '1') {
        localStorage.removeItem(PREFIX + '_show_hints');

        var lastSeen = localStorage.getItem(PREFIX + '_hints_seen') || '1970-01-01T00:00';
        var hints = document.querySelectorAll('#hints-content .hint');
        var hasNew = false;
        var newest = lastSeen;

        hints.forEach(function(el) {
            var v = el.getAttribute('data-version') || '';
            if (v > lastSeen) {
                hasNew = true;
                if (v > newest) newest = v;
            } else {
                el.style.display = 'none';
            }
        });

        // Csak akkor nyitjuk meg a beágyazott modalt, ha van valóban új hír
        if (hasNew) {
            document.getElementById('hints-modal').style.display = 'block';
            document.getElementById('hints-refresh-btn').addEventListener('click', function() {
                localStorage.setItem(PREFIX + '_hints_seen', newest);
                document.getElementById('hints-modal').style.display = 'none';
            });
        }
    }
} else {
    document.body.innerHTML = '<p>Service Workers are not supported in this browser. A PWA App needs it!</p>';
}
</script>`;

// ── Bootloader index.html generálása ─────────────────────────────────────────
function generateBootloaderHtml(appTitle, prefixPath) {
    const swUrl = `${prefixPath}sw.js`;
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${appTitle} — Loading...</title>
<link rel="manifest" href="manifest.json">
<link rel="icon" href="favicon.ico">
<link rel="apple-touch-icon" href="icon-192.png">
<style>
body {
    display: flex; flex-direction: column; align-items: center; justify-content: center;
    height: 100vh; margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    background: #f5f5f5; color: #333; text-align: center;
}
.spinner {
    width: 44px; height: 44px; border: 4px solid #e0e0e0; border-top-color: #17a2b8;
    border-radius: 50%; animation: spin 0.8s linear infinite; margin-bottom: 20px;
}
@keyframes spin { to { transform: rotate(360deg); } }
h2 { margin: 0 0 8px 0; font-size: 1.25rem; font-weight: 600; }
p { margin: 0; font-size: 0.9rem; color: #666; }
#error-box {
display: none; margin-top: 20px; padding: 12px 16px; background: #fff3f3;
border: 1px solid #dc3545; border-radius: 6px; color: #dc3545; font-size: 0.85rem; max-width: 340px;
}
</style>
</head>
<body>
<div class="spinner" id="loader-spinner"></div>
<h2 id="status-title">Starting application...</h2>
<p id="status-sub">Please wait a moment</p>
<div id="error-box"></div>

<script>
(async function() {
    const SW_URL = ${JSON.stringify(swUrl)};
    const SCOPE = ${JSON.stringify(prefixPath)};
    const APP_TARGET = 'app.html';

    const statusTitle = document.getElementById('status-title');
    const statusSub = document.getElementById('status-sub');
    const errorBox = document.getElementById('error-box');
    const spinner = document.getElementById('loader-spinner');

    function showError(msg) {
        spinner.style.display = 'none';
        statusTitle.textContent = 'Startup Failed';
        statusSub.textContent = '';
        errorBox.style.display = 'block';
        errorBox.textContent = msg;
    }

    if (!('serviceWorker' in navigator)) {
        showError('Service Workers are not supported in this browser.');
        return;
    }

    try {
        const reg = await navigator.serviceWorker.register(SW_URL, {
            scope: SCOPE,
            updateViaCache: 'none'
        });

        if (reg.installing) {
            statusSub.textContent = 'Installing application...';
            await new Promise((resolve) => {
                reg.installing.addEventListener('statechange', function(e) {
                    if (e.target.state === 'activated') resolve();
                });
            });
        } else {
            await navigator.serviceWorker.ready;
        }

        statusSub.textContent = 'Preparing resources...';
        const targetUrl = new URL(APP_TARGET, window.location.origin + SCOPE);
        const currentParams = new URLSearchParams(window.location.search);
        currentParams.forEach((val, key) => targetUrl.searchParams.set(key, val));

        window.location.replace(targetUrl.toString());
    } catch (err) {
        console.error('[Bootloader] Error:', err);
        showError('Failed to start the application: ' + (err.message || err));
    }
})();
<\/script>
</body>
</html>
`;}

// ── Service Worker (sw.js) dinamikus generálása ──────────────────────────────
function generateSwJs(appName, basePrefix, version, customMsgPrefix) {
    const msgPrefix = customMsgPrefix || appName.toUpperCase().replace(/[^A-Z0-9]/g, '_');

    return `// Generated file. If you change it, it will be overwritten by the next deployed one...
var MESSAGE_PREFIX = ${JSON.stringify(msgPrefix)};
var __BASE_PREFIX = ${JSON.stringify(basePrefix)};
var APP_NAME = ${JSON.stringify(appName)};
var APP_VERSION = ${JSON.stringify(version)};

// Cache version — it changes through every new software version and
// the constant at the end will be changes by developer only, if it is a need...
const CACHE_NAME = APP_VERSION+'-SW-v0.24.02';
function _ts() {
    const d = new Date();
    return d.getFullYear()
        + '-' + String(d.getMonth() + 1).padStart(2, '0')
        + '-' + String(d.getDate()).padStart(2, '0')
        + ' ' + String(d.getHours()).padStart(2, '0')
        + ':' + String(d.getMinutes()).padStart(2, '0')
        + ':' + String(d.getSeconds()).padStart(2, '0')
        + '.' + String(d.getMilliseconds()).padStart(3, '0');
}

// ── SW-side log ring buffer ──────────────────────────────────────────────────
var __SW_LOG_MAX = 1000;
var __swLogBuffer = [];

function _swLogPush(text) {
    __swLogBuffer.push(text);
    if (__swLogBuffer.length > __SW_LOG_MAX) __swLogBuffer.shift();
    // Push to all currently open clients
    self.clients.matchAll({ type: 'window' }).then(function(cls) {
        cls.forEach(function(c) {
            c.postMessage({ type: '__' + MESSAGE_PREFIX + '_SW_LOG', text: text });
        });
    });
}

// Grep-friendly line format: YYYY-MM-DD HH:MM:SS.MMM APP:<app> LL:SW <text>
const LOG = (...args) => {
    const text = args.map(a => typeof a === 'string' ? a : JSON.stringify(a)).join(' ');
    const entry = _ts() + ' APP:' + APP_NAME + ' LL:SW ' + text;
    console.log(\`[SW \${CACHE_NAME}]\`, ...args);
    _swLogPush(entry);
};

const ERR = (...args) => {
    const text = args.map(a => typeof a === 'string' ? a : JSON.stringify(a)).join(' ');
    const entry = _ts() + ' APP:' + APP_NAME + ' LL:SWE ' + text;
    console.error(\`[SW \${CACHE_NAME}]\`, ...args);
    _swLogPush(entry);
};

LOG('Script evaluated');
LOG('Base prefix:', __BASE_PREFIX);
LOG('Cache name:', CACHE_NAME);

// Legacy aliases (kept for backward compat with earlier handler code).
const LOG2 = function(...args) { LOG(...args); };
const ERR2 = function(...args) { ERR(...args); };

// Handle messages from clients (GET_LOGS, CLEAR_LOGS, SKIP_WAITING)
self.addEventListener('message', function(event) {
    if (!event.data) return;

    if (event.data.type === 'GET_LOGS') {
        var port = event.ports && event.ports[0];
        if (port) {
            port.postMessage({ logs: __swLogBuffer.slice() });
        }
    } else if (event.data.type === 'CLEAR_LOGS') {
        __swLogBuffer.length = 0;
    } else if (event.data.action === 'SKIP_WAITING') {
        LOG('SW: Received SKIP_WAITING signal from client. Taking over control...');
        self.skipWaiting();
    }
});

// ── Asset loading infrastructure ─────────────────────────────────────────────

var __ASSETS = null;

function _extractJson(html) {
    LOG('_extractJson: searching for asset tag in', html.length, 'chars');
    var el = html.indexOf('id="__EMBEDDED_ASSETS_START__"');
    if (el === -1) {
        ERR('_extractJson: asset tag not found in HTML');
        throw new Error('Asset tag not found');
    }
    var start = html.indexOf('>', el) + 1;
    var end = html.indexOf('<\\/script>', start);
    if (end === -1) end = html.indexOf('</script>', start);
    LOG('_extractJson: parsing JSON from position', start, 'to', end, '(' + (end - start) + ' chars)');
    var result = JSON.parse(html.substring(start, end));
    LOG('_extractJson: parsed OK, keys:', Object.keys(result.assets).length, 'embedded assets found');
    return result;
}

function _b64ToArrayBuffer(b64) {
    var bin = atob(b64);
    var len = bin.length;
    var bytes = new Uint8Array(len);
    for (var i = 0; i < len; i++) bytes[i] = bin.charCodeAt(i);
    return bytes.buffer;
}

async function _loadAssets() {
    if (__ASSETS) {
        return;
    }
    LOG('_loadAssets: cache/memory miss, loading configuration from local Cache Storage…');

    var fetchUrl = __BASE_PREFIX + 'app.html';

    try {
        var cache = await caches.open(CACHE_NAME);
        var cachedResp = await cache.match(fetchUrl);

        if (!cachedResp) {
            ERR('_loadAssets: CRITICAL — app.html is missing from Cache Storage!');
            throw new Error('Application app.html missing from cache storage.');
        }

        var appHtml = await cachedResp.text();
        LOG('_loadAssets: application HTML loaded from cache, size:', appHtml.length, 'chars');

        __ASSETS = _extractJson(appHtml);
        LOG('_loadAssets: asset extraction complete. Cache is warm and active. ✓');
    } catch (e) {
        ERR('_loadAssets: FAILED —', e.message);
        throw e;
    }
}

function _serveEmbedded(key) {
    if (!__ASSETS) {
        ERR('_serveEmbedded: assets not loaded yet, returning null for', key);
        return null;
    }
    var data = __ASSETS.assets[key];
    if (!data) {
        LOG('_serveEmbedded: no asset found for key:', key);
        return null;
    }
    var mime = __ASSETS.mime[key] || 'application/octet-stream';
    LOG('_serveEmbedded: serving', key, '(' + mime + ',', data.length, 'base64 chars)');

    // Decompress: base64 → gzip bytes → DecompressionStream → raw bytes
    var gzBuf = _b64ToArrayBuffer(data);
    var ds = new DecompressionStream('gzip');
    var writer = ds.writable.getWriter();
    writer.write(new Uint8Array(gzBuf));
    writer.close();
    return new Response(ds.readable, {
        status: 200,
        headers: {
            'Content-Type': mime,
            'Cache-Control': 'public, max-age=31536000, immutable'
        }
    });
}

function _escapeHTML(str) {
    if (!str) return '';
    return str.replace(/&/g, '&amp;')
              .replace(/</g, '&lt;')
              .replace(/>/g, '&gt;')
              .replace(/"/g, '&quot;')
              .replace(/'/g, '&#x27;');
}

function _serve404(message) {
    ERR('_serve404: returning 404 because: ', message);
    var safeMessage = _escapeHTML(message);
    var safeScope = JSON.stringify(__BASE_PREFIX);
    var safeAppCachePrefix = JSON.stringify(APP_NAME + '-');

    var resetScript = '<script>'
    + 'document.getElementById("sw-reset-link").addEventListener("click", async function(e) {'
    + '  e.preventDefault();'
    + '  var targetUrl = new URL(this.href, window.location.href);'
    + '  try {'
    + '    var targetScope = new URL(' + safeScope + ', window.location.origin).href;'
    + '    if ("serviceWorker" in navigator) {'
    + '      var regs = await navigator.serviceWorker.getRegistrations();'
    + '      for (var i = 0; i < regs.length; i++) {'
    + '        if (regs[i].scope === targetScope || regs[i].scope.startsWith(targetScope)) {'
    + '          await regs[i].unregister();'
    + '        }'
    + '      }'
    + '    }'
    + '    if ("caches" in window) {'
    + '      var keys = await caches.keys();'
    + '      for (var j = 0; j < keys.length; j++) {'
    + '        if (keys[j].startsWith(' + safeAppCachePrefix + ') || keys[j] === ' + JSON.stringify(CACHE_NAME) + ') {'
    + '          await caches.delete(keys[j]);'
    + '        }'
    + '      }'
    + '    }'
    + '  } catch (err) { console.error("SW cleanup failed:", err); }'
    + '  targetUrl.searchParams.set("_sw_reset", Date.now());'
    + '  window.location.replace(targetUrl.toString());'
    + '});'
    + '<\\/script>';

    var html = '<!DOCTYPE html><html><head><meta charset="UTF-8">'
    + '<meta name="viewport" content="width=device-width,initial-scale=1.0">'
    + '<title>404 — Not Found</title>'
    + '<style>body{display:flex;align-items:center;justify-content:center;height:100vh;margin:0;'
    + 'font-family:sans-serif;background:#f5f5f5;color:#333;text-align:center}'
    + 'h1{font-size:4em;margin:0;color:#dc3545}p{color:#666;margin:8px 0}'
    + 'a{color:#17a2b8;text-decoration:none;font-weight:bold;cursor:pointer}'
    + '</style></head><body><div>'
    + '<h1>404</h1>'
    + '<p>The requested resource was not found.</p>'
    + '<p style="font-size:0.85em;font-family:monospace;word-break:break-all">' + safeMessage + '</p>'
    + '<p style="margin-top:24px"><a id="sw-reset-link" href="' + __BASE_PREFIX + '">← Back to app</a></p>'
    + '</div>'
    + resetScript
    + '</body></html>';

    return new Response(html, {
        status: 404,
        headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store, no-cache, must-revalidate'
        }
    });
}

// ── Lifecycle events ─────────────────────────────────────────────────────────

self.addEventListener('install', event => {
    LOG('Install event — triggered for version:', APP_VERSION);
    var urlsToCache = [
        __BASE_PREFIX,
        __BASE_PREFIX + 'index.html',
        __BASE_PREFIX + 'app.html'
    ];

    event.waitUntil(
        caches.open(CACHE_NAME).then(cache => {
            LOG('Install: pre-caching application assets from network:', urlsToCache);
            return cache.addAll(urlsToCache);
        }).then(() => {
            LOG('Install: asset pre-caching successful, activating new Service Worker ✓');
        }).catch(e => {
            ERR('Install: pre-caching CRITICAL FAILURE —', e.message);
            throw e;
        })
    );
});

self.addEventListener('activate', event => {
    LOG('Activate event — cleaning old caches');
    // 1. Claim clients IMMEDIATELY
    LOG('Activate: claiming clients immediately');
    event.waitUntil(self.clients.claim());

    // 2. Then proceed with cleanup and notifications
    event.waitUntil(
        caches.keys().then(keys => {
            // kizárólag a saját app korábbi cache verzióit törli):
            const old = keys.filter(k => k.startsWith(APP_NAME + '-') && k !== CACHE_NAME);
            LOG('Existing caches:', keys, '| Deleting:', old);
            const isUpdate = old.length > 0;
            return Promise.all(old.map(k => {
                LOG('Activate: deleting cache:', k);
                return caches.delete(k);
            })).then(() => isUpdate);
        }).then(isUpdate => {
            LOG('Old caches deleted, calling clients.matchAll()');
            return self.clients.claim().then(() => isUpdate);
        }).then(isUpdate => {
            // Only notify clients to reload when we actually replaced an older version.
            if (isUpdate) {
                return self.clients.matchAll({ type: 'window' }).then(clients => {
                    LOG('Activate: sending update notification to', clients.length, 'client(s)');
                    clients.forEach(c => {
                        c.postMessage({ type: '__' + MESSAGE_PREFIX + '_SW_UPDATED' });
                        LOG('Activate: notified client', c.id);
                    });
                    LOG('Update detected — notified', clients.length, 'client(s) to reload');
                });
            } else {
                LOG('No old caches found — not an update, skipping reload notification');
            }
        })
    );
});

// ── Fetch handler (SPA / Dioxus — all navigation → index.html) ──────────────

self.addEventListener('fetch', function(event) {
    var url = new URL(event.request.url);

    // Cross-origin — fall through to normal network fetch
    if (url.origin !== self.location.origin) {
        return;
    }

    // Bootloader (Network-first, offline Cache fallback)
    if (url.pathname === __BASE_PREFIX || url.pathname === __BASE_PREFIX + 'index.html') {
        event.respondWith(
            fetch(event.request).then(function(networkResp) {
                if (networkResp && networkResp.ok) {
                    var respClone = networkResp.clone();
                    caches.open(CACHE_NAME).then(cache => cache.put(event.request, respClone));
                }
                return networkResp;
            }).catch(function() {
                return caches.open(CACHE_NAME).then(cache =>
                cache.match(event.request).then(cached => cached || cache.match(__BASE_PREFIX + 'index.html'))
                );
            })
        );
        return;
    }

    // Navigation requests → serve the cached app.html directly (SPA / client-side routing)
    if (event.request.mode === 'navigate') {
        LOG('Fetch: navigation request for', url.pathname, '→ serving app.html from cache');
        event.respondWith(
            caches.open(CACHE_NAME).then(cache => {
                return cache.match(__BASE_PREFIX + 'app.html');
            }).then(resp => {
                if (resp) {
                    LOG('Fetch: navigation → app.html served directly from Cache Storage ✓');
                    return resp;
                }
                // Maybe it is the first run...
                return _loadAssets().then(() => _serveEmbedded('app.html'));
             }).catch(function(e) {
                return _serve404(url.pathname + ' Fetch: navigation FAILED — ' + e.message);
            })
        );
        return;
    }

    // Strip the base prefix to get the embedded-asset key.
    var relative = url.pathname;

    if (__BASE_PREFIX !== '/' && relative.startsWith(__BASE_PREFIX)) {
        relative = relative.substring(__BASE_PREFIX.length);
    } else if (relative.startsWith('/')) {
        relative = relative.substring(1);
    }

    if (!relative || relative === '' || relative.endsWith('/')) {
        relative = 'app.html';
    }

    event.respondWith(
        _loadAssets().then(function() {
            var resp = _serveEmbedded(relative);

            if (resp) {
                return resp;
            }

            if (relative === 'manifest.json' || relative.endsWith('.png') || relative.endsWith('.ico')) {
                return fetch(event.request);
            }

            return _serve404(url.pathname + ' Fetch: asset not found: ' + relative + ' → 404');
        }).catch(function(e) {
            return _serve404(url.pathname + ' Fetch: error serving ' + relative + ' — ' + e.message);
        })
    );
});`;
}

const bootloaderHtml = generateBootloaderHtml(appName, basePrefix);
const appHtml        = generateAppIndexHtml("index.html", appDataSection, swBootstrapScript);
const swJsContent    = generateSwJs(appName, basePrefix, appVersion, customMsgPrefix);

fs.writeFileSync(path.join(outFolder, 'index.html'), bootloaderHtml, 'utf8');
fs.writeFileSync(path.join(outFolder, 'app.html'), appHtml, 'utf8');
fs.writeFileSync(path.join(outFolder, 'sw.js'), swJsContent, 'utf8');
// ── Riport / Summary ─────────────────────────────────────────────────────────
const swSize   = fs.statSync(path.join(outFolder, 'sw.js')).size;
const htmlSize = Buffer.byteLength(appHtml, 'utf8');
console.log(`Bundled ${allFiles.length} files — single-stage json-in-html + dioxus SPA mode`);
console.log(`  Generated index.html (bootloader), app.html, and sw.js`);
console.log(`  Base path: ${basePath ? '/' + basePath + '/' : '/ (root)'}`);
console.log(`  Raw assets size: ${(totalRaw / 1024).toFixed(1)} KB`);
console.log(`  Output sw.js: ${(swSize / 1024).toFixed(1)} KB (generated)`);
console.log(`  Output app.html (with all embedded assets): ${(htmlSize / 1024).toFixed(1)} KB`);
console.log(`  Compressed assets size: ${(totalCompact / 1024).toFixed(1)} KB (${(100 * totalCompact / totalRaw).toFixed(0)}% of raw)`);
console.log(`  Deploy folder: ${outFolder}/`);
console.log('');
for (const relPath of allFiles) {
    const size = fs.statSync(path.join(srcFolder, relPath)).size;
    const mime = mimeTypes[relPath.split(path.sep).join('/')];
    console.log(`  ${relPath} (${(size / 1024).toFixed(1)} KB) → ${mime}`);
}
