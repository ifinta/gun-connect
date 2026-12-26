/**
 * webrtc_bridge.js — Offline WebRTC DataChannel bridge for Rust/WASM.
 *
 * Designed for clipboard-based and QR-based Offer/Answer signaling with zero internet
 * or STUN servers (iceServers: []). Includes:
 *   - Built-in heartbeat (__ping / __pong) and idempotent DataChannel attach
 *   - Monotonic connection generation ID (connId) to prevent stale teardowns
 *   - Unified ZSOZSO_RTCZ: deflate-raw + base64url compression (with ZSOZSO_RTC: fallback)
 *   - Phase 2 early-exit ICE gathering (soft=120ms, hard=400ms, Mycelium 400::/7 fast-path=20ms)
 *   - visibilitychange, lastTeardownReason, and millisecond phase timing diagnostics
 *
 * Signal formats:
 *   ZSOZSO_RTCZ:<base64url(deflate-raw(ZSOZSO_RTC:{...}))>   (preferred compact format)
 *   ZSOZSO_RTC:{"type":"offer"|"answer","senderId":"...","sdp":"..."}  (legacy / fallback)
 *
 * Options parameter (opts) accepted by createOffer/acceptOffer/*AndCopy:
 *   boolean (`preferMyceliumV6`) or `{ preferMyceliumV6?: boolean }`
 *
 * Exposes window.__webrtc_bridge with:
 *   createOffer(opts?)            — creates PC + reliable DataChannel("zsozso-p2p"), returns signal string
 *   createOfferAndCopy(opts?)     — synchronously initiates ClipboardItem Promise write for iOS Safari
 *   acceptOffer(offerStr, opts?)  — accepts remote offer (raw or RTCZ), creates answer, returns signal string
 *   acceptOfferAndCopy(str, opts?)— synchronously initiates ClipboardItem Promise write for iOS Safari
 *   acceptAnswer(ansStr)          — completes handshake on initiator side (raw or RTCZ)
 *   copyText(text)                — synchronously writes text via ClipboardItem / writeText
 *   sendMessage(text)             — sends user string over open DataChannel
 *   pollMessages()                — drains and returns array of received user message strings
 *   getStatus()                   — returns { state, role, connId, lastTeardownReason }
 *   getSenderId()                 — returns unique senderId generated for this page load
 *   getMetrics()                  — returns phase timing + candidate + teardown diagnostics snapshot
 *   markTxStart()                 — marks start of burst payload transmission (txMs)
 *   markTxDone(label?)            — finalizes and logs txMs + bufferedAmount
 *   waitForDrain(connId, ms?)     — waits until dc.bufferedAmount === 0 for connId (or timeout)
 *   closeChannel(connId?, reason?)— cleanly closes active DataChannel if connId matches (or omitted)
 */
(function () {
    "use strict";

    var SIGNAL_PREFIX = "ZSOZSO_RTC:";
    var COMPRESSED_SIGNAL_PREFIX = "ZSOZSO_RTCZ:";
    var MAX_DECOMPRESSED_SIGNAL_BYTES = 64 * 1024;
    var CHANNEL_LABEL = "zsozso-p2p";
    var ICE_SOFT_TIMEOUT_MS = 120;
    var ICE_HARD_TIMEOUT_MS = 400;
    var MYCELIUM_EARLY_FINISH_MS = 20;
    var HEARTBEAT_INTERVAL_MS = 3000;
    var HEARTBEAT_TIMEOUT_MS = 15000;
    var PING_FRAME = "__ping";
    var PONG_FRAME = "__pong";
    var RTC_CONFIG = { iceServers: [] };
    var RTC_META_DB_NAME = "zsozso_rtc_meta";
    var RTC_META_DB_VERSION = 1;
    var RTC_META_CERT_STORE = "certs";
    var MYCELIUM_CERT_KEY = "mycelium_ecdsa_p256";
    var CERT_EXPIRY_MARGIN_MS = 86400 * 1000;
    var CERT_LIFETIME_MS = 365 * 86400 * 1000;

    var cachedMyceliumCert = null;
    var certIdbDisabled = false;
    var certDbPromise = null;
    var inFlightCertPromise = null;

    function nowMs() {
        if (typeof performance !== "undefined" && typeof performance.now === "function") {
            return performance.now();
        }
        return Date.now();
    }

    function roundMs(val) {
        return val == null ? null : Math.round(val);
    }

    function normalizePreferMycelium(opts) {
        if (typeof opts === "boolean") return opts;
        if (opts && typeof opts === "object") return Boolean(opts.preferMyceliumV6);
        return false;
    }

    function isMyceliumIpv6(addr) {
        if (!addr || addr.indexOf(":") === -1) return false;
        var first = addr.split(":")[0];
        if (!first) return false;
        var val = parseInt(first, 16);
        return !isNaN(val) && val >= 0x0400 && val <= 0x05ff;
    }

    function isLoopbackAddr(addr) {
        if (!addr) return false;
        var lower = addr.toLowerCase();
        return lower === "::1" || lower === "0:0:0:0:0:0:0:1" || lower.indexOf("127.") === 0;
    }

    function parseCandidateInfo(cand) {
        if (!cand || !cand.candidate) return null;
        var parts = String(cand.candidate).trim().split(/\s+/);
        // RFC 5245: foundation component transport priority address port "typ" type ...
        var ip = cand.address || (parts.length > 4 ? parts[4] : "");
        var port = cand.port != null ? cand.port : (parts.length > 5 ? parseInt(parts[5], 10) : null);
        var protocol = cand.protocol || (parts.length > 2 ? parts[2].toLowerCase() : "");
        var typeIdx = parts.indexOf("typ");
        var type = cand.type || (typeIdx !== -1 && parts[typeIdx + 1] ? parts[typeIdx + 1] : "unknown");
        var isIpv6 = ip.indexOf(":") !== -1;
        var isMdns = /\.local$/i.test(ip);
        var isMycelium = isMyceliumIpv6(ip);
        var isLoopback = isLoopbackAddr(ip);
        var kind = isMycelium
            ? "mycelium-v6"
            : isMdns
                ? "mdns"
                : isLoopback
                    ? "loopback"
                    : isIpv6
                        ? "ipv6"
                        : ip
                            ? "ipv4"
                            : "unknown";
        return {
            ip: ip,
            port: isNaN(port) ? null : port,
            protocol: protocol,
            type: type,
            kind: kind,
            isMycelium: isMycelium,
            isIpv6: isIpv6,
            isMdns: isMdns,
            isLoopback: isLoopback,
        };
    }

    function selectBestCandidate(candidates, preferMyceliumV6) {
        if (!candidates || candidates.length === 0) return null;
        var i;
        if (preferMyceliumV6) {
            for (i = 0; i < candidates.length; i++) {
                if (candidates[i].isMycelium) return candidates[i];
            }
        }
        for (i = 0; i < candidates.length; i++) {
            if (candidates[i].type === "host" && candidates[i].isIpv6 && !candidates[i].isLoopback) {
                return candidates[i];
            }
        }
        for (i = 0; i < candidates.length; i++) {
            if (candidates[i].type === "host" && !candidates[i].isMdns && !candidates[i].isLoopback) {
                return candidates[i];
            }
        }
        for (i = 0; i < candidates.length; i++) {
            if (candidates[i].type === "host" && candidates[i].isMdns) return candidates[i];
        }
        for (i = 0; i < candidates.length; i++) {
            if (candidates[i].type === "host") return candidates[i];
        }
        return candidates[0];
    }

    function formatCandidate(c) {
        if (!c) return "none";
        return c.kind + " " + c.ip + (c.port != null ? ":" + c.port : "") + " (" + c.type + "/" + c.protocol + ")";
    }

    function generateSenderId() {
        if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
            return crypto.randomUUID();
        }
        var bytes = new Uint8Array(16);
        if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
            crypto.getRandomValues(bytes);
        } else {
            for (var i = 0; i < 16; i++) {
                bytes[i] = Math.floor(Math.random() * 256);
            }
        }
        bytes[6] = (bytes[6] & 0x0f) | 0x40;
        bytes[8] = (bytes[8] & 0x3f) | 0x80;
        var hex = Array.from(bytes, function (b) { return b.toString(16).padStart(2, "0"); }).join("");
        return hex.slice(0, 8) + "-" + hex.slice(8, 12) + "-" + hex.slice(12, 16) + "-" + hex.slice(16, 20) + "-" + hex.slice(20);
    }

    function bytesToBase64Url(bytes) {
        var binary = "";
        for (var i = 0; i < bytes.length; i++) {
            binary += String.fromCharCode(bytes[i]);
        }
        return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    }

    function base64UrlToBytes(b64url) {
        var padded = String(b64url || "").replace(/-/g, "+").replace(/_/g, "/");
        var rem = padded.length % 4;
        if (rem === 2) padded += "==";
        else if (rem === 3) padded += "=";
        else if (rem === 1) throw new Error("Invalid base64url length");
        var binary = atob(padded);
        var bytes = new Uint8Array(binary.length);
        for (var i = 0; i < binary.length; i++) {
            bytes[i] = binary.charCodeAt(i);
        }
        return bytes;
    }

    var SENDER_ID = generateSenderId();

    var currentConnId = 0;
    var currentPc = null;
    var currentDc = null;
    var currentState = "disconnected"; // "disconnected" | "waiting" | "connected"
    var currentRole = "none";          // "none" | "initiator" | "responder"
    var lastTeardownReason = null;
    var MAX_CHUNK_CAP_BYTES = 16384;
    var DEFAULT_SCTP_MAX_BYTES = 65536;
    var BACKPRESSURE_HIGH_WATER_BYTES = 65536;
    var BACKPRESSURE_DRAIN_TIMEOUT_MS = 1000;

    var lastSentBytes = 0;
    var txCount = 0;
    var txBytes = 0;
    var maxBuffered = 0;
    var rxCount = 0;
    var rxBytes = 0;
    var heartbeatTimer = null;
    var lastAliveMs = 0;
    var channelOpenedAtMs = null;
    var connectStartMs = null;
    var txStartMs = null;
    var gatheredCandidates = [];
    var inbox = [];

    var phaseMetrics = {
        connId: 0,
        role: "none",
        preferMyceliumV6: false,
        gatherMs: null,
        connectMs: null,
        txMs: null,
        candidateCount: 0,
        myceliumActive: false,
        selectedCandidate: null,
        lastTeardownReason: null,
    };

    function utf8ByteLength(str) {
        if (typeof TextEncoder === "function") {
            return new TextEncoder().encode(str).length;
        }
        try {
            return unescape(encodeURIComponent(str)).length;
        } catch (_) {
            return str.length;
        }
    }

    function getSctpMaxMessageSize() {
        return (
            currentPc &&
            currentPc.sctp &&
            typeof currentPc.sctp.maxMessageSize === "number" &&
            currentPc.sctp.maxMessageSize > 0
        )
            ? currentPc.sctp.maxMessageSize
            : null;
    }

    function getMaxChunkBytes() {
        var sctpMax = getSctpMaxMessageSize() || DEFAULT_SCTP_MAX_BYTES;
        return Math.min(MAX_CHUNK_CAP_BYTES, Math.floor(sctpMax * 0.5));
    }

    function candidateKindHistogram(candidates) {
        if (!candidates || candidates.length === 0) return "none";
        var shortNames = {
            "mycelium-v6": "myc",
            "ipv4": "v4",
            "ipv6": "v6",
            "mdns": "mdns",
            "loopback": "lo",
        };
        var counts = {};
        var order = [];
        for (var i = 0; i < candidates.length; i++) {
            var key = shortNames[candidates[i].kind] || candidates[i].kind || "unknown";
            if (counts[key] === undefined) {
                counts[key] = 0;
                order.push(key);
            }
            counts[key] += 1;
        }
        return order.map(function (k) { return k + ":" + counts[k]; }).join(",");
    }

    function resetMetrics(connId, role, preferMyceliumV6) {
        gatheredCandidates = [];
        connectStartMs = null;
        channelOpenedAtMs = null;
        txStartMs = null;
        lastSentBytes = 0;
        txCount = 0;
        txBytes = 0;
        maxBuffered = 0;
        rxCount = 0;
        rxBytes = 0;
        phaseMetrics = {
            connId: connId,
            role: role || "none",
            preferMyceliumV6: Boolean(preferMyceliumV6),
            gatherMs: null,
            connectMs: null,
            txMs: null,
            candidateCount: 0,
            myceliumActive: false,
            selectedCandidate: null,
            lastTeardownReason: null,
        };
    }

    // ── Logging helpers (captured by log_bridge.js) ──

    function logInfo(msg) {
        console.log("[webrtc] " + msg);
    }

    function logError(msg) {
        console.error("[webrtc] " + msg);
    }

    function setState(nextState, nextRole, detail) {
        var resolvedRole = nextRole !== undefined ? nextRole : currentRole;
        if (currentState !== nextState || currentRole !== resolvedRole || detail) {
            currentState = nextState;
            currentRole = resolvedRole;
            logInfo(
                "state=" + nextState +
                " role=" + resolvedRole +
                " connId=" + currentConnId +
                (detail ? " (" + detail + ")" : "")
            );
        }
    }

    // ── Visibility diagnostics (critical for iOS 1-3s background window analysis) ──

    if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
        document.addEventListener("visibilitychange", function () {
            if (currentState === "disconnected" && currentConnId === 0) return;
            var sinceOpen = channelOpenedAtMs != null ? Math.round(nowMs() - channelOpenedAtMs) + "ms" : "n/a";
            var buffered = currentDc ? currentDc.bufferedAmount : "n/a";
            logInfo(
                "visibility=" + document.visibilityState +
                " state=" + currentState +
                " role=" + currentRole +
                " connId=" + currentConnId +
                " sinceOpen=" + sinceOpen +
                " bufferedAmount=" + buffered
            );
        });
    }

    // ── Signal codec: ZSOZSO_RTCZ: (deflate-raw + base64url) / ZSOZSO_RTC: fallback ──

    function encodeRawSignal(type, sdp) {
        return SIGNAL_PREFIX + JSON.stringify({
            type: type,
            senderId: SENDER_ID,
            sdp: sdp,
        });
    }

    async function encodeCompressedSignal(rawSignal) {
        if (
            typeof CompressionStream !== "function" ||
            typeof Blob !== "function" ||
            typeof Response !== "function"
        ) {
            return rawSignal;
        }
        try {
            var cs = new CompressionStream("deflate-raw");
            var stream = new Blob([rawSignal]).stream().pipeThrough(cs);
            var buf = await new Response(stream).arrayBuffer();
            var compressed = new Uint8Array(buf);
            var encoded = COMPRESSED_SIGNAL_PREFIX + bytesToBase64Url(compressed);
            return encoded.length < rawSignal.length ? encoded : rawSignal;
        } catch (e) {
            logInfo("CompressionStream unavailable, falling back to raw signal: " + (e && e.message ? e.message : e));
            return rawSignal;
        }
    }

    async function inflateSignalString(b64url) {
        if (
            typeof DecompressionStream !== "function" ||
            typeof Blob !== "function" ||
            typeof TextDecoder !== "function"
        ) {
            throw new Error("DecompressionStream unavailable for ZSOZSO_RTCZ payload");
        }
        var compressed = base64UrlToBytes(b64url);
        var ds = new DecompressionStream("deflate-raw");
        var reader = new Blob([compressed]).stream().pipeThrough(ds).getReader();
        var chunks = [];
        var total = 0;
        while (true) {
            var res = await reader.read();
            if (res.done) break;
            var chunk = res.value;
            total += chunk.byteLength;
            if (total > MAX_DECOMPRESSED_SIGNAL_BYTES) {
                try { await reader.cancel(); } catch (_) {}
                throw new Error("Decompressed signaling payload exceeds 64 KB limit");
            }
            chunks.push(chunk);
        }
        var merged = new Uint8Array(total);
        var offset = 0;
        for (var i = 0; i < chunks.length; i++) {
            merged.set(chunks[i], offset);
            offset += chunks[i].byteLength;
        }
        return new TextDecoder("utf-8", { fatal: true }).decode(merged);
    }

    async function decodeSignal(raw) {
        var trimmed = String(raw || "").trim();
        if (trimmed.indexOf(COMPRESSED_SIGNAL_PREFIX) === 0) {
            trimmed = await inflateSignalString(trimmed.slice(COMPRESSED_SIGNAL_PREFIX.length));
        }
        if (!trimmed || trimmed.indexOf(SIGNAL_PREFIX) !== 0) {
            throw new Error("Invalid signaling payload: missing " + SIGNAL_PREFIX + " prefix");
        }
        var parsed = JSON.parse(trimmed.slice(SIGNAL_PREFIX.length));
        if (!parsed || (parsed.type !== "offer" && parsed.type !== "answer")) {
            throw new Error("Invalid signaling payload: bad type");
        }
        if (typeof parsed.senderId !== "string" || !parsed.senderId) {
            throw new Error("Invalid signaling payload: missing senderId");
        }
        if (typeof parsed.sdp !== "string" || !parsed.sdp) {
            throw new Error("Invalid signaling payload: missing sdp");
        }
        return parsed;
    }

    // ── Heartbeat management ──

    function stopHeartbeat() {
        if (heartbeatTimer !== null) {
            clearInterval(heartbeatTimer);
            heartbeatTimer = null;
        }
        lastAliveMs = 0;
    }

    function startHeartbeat(dc) {
        stopHeartbeat();
        lastAliveMs = Date.now();
        heartbeatTimer = setInterval(function () {
            if (dc !== currentDc || dc.readyState !== "open") {
                stopHeartbeat();
                return;
            }
            var elapsed = Date.now() - lastAliveMs;
            if (elapsed > HEARTBEAT_TIMEOUT_MS) {
                logError("Heartbeat timeout (" + elapsed + "ms without pong/message) — closing dead channel");
                teardown("heartbeat timeout");
                return;
            }
            try {
                dc.send(PING_FRAME);
            } catch (e) {
                var msg = e && e.message ? e.message : String(e);
                logError("Heartbeat send failed: " + msg);
                teardown("heartbeat send failed");
            }
        }, HEARTBEAT_INTERVAL_MS);
    }

    // ── Cleanup ──

    function teardown(reason, expectedConnId) {
        if (typeof expectedConnId === "number" && expectedConnId !== currentConnId) {
            logInfo(
                "Ignored stale teardown (" + (reason || "none") + ") for connId=" +
                expectedConnId + " (active=" + currentConnId + ")"
            );
            return false;
        }
        stopHeartbeat();
        var dc = currentDc;
        var pc = currentPc;
        currentDc = null;
        currentPc = null;
        channelOpenedAtMs = null;

        if (reason) {
            lastTeardownReason = reason;
            phaseMetrics.lastTeardownReason = reason;
        }

        if (dc) {
            try { dc.onopen = dc.onclose = dc.onerror = dc.onmessage = null; } catch (_) {}
            try { dc.close(); } catch (_) {}
        }
        if (pc) {
            try {
                pc.oniceconnectionstatechange = null;
                pc.onconnectionstatechange = null;
                pc.onicecandidateerror = null;
                pc.ondatachannel = null;
            } catch (_) {}
            try { pc.close(); } catch (_) {}
        }
        if (reason || currentState !== "disconnected" || currentRole !== "none") {
            var rxSummary = rxCount > 0 ? " rxCount=" + rxCount + " rxBytes=" + rxBytes : "";
            var detail = (reason || "closed") + rxSummary;
            setState("disconnected", "none", detail);
        }
        return true;
    }

    // ── Phase 2 ICE gathering helper (early exit: soft=120ms, hard=400ms, Mycelium=20ms) ──

    function waitForIceGathering(pc, preferMyceliumV6) {
        var startMs = nowMs();
        var useMycelium = Boolean(preferMyceliumV6);
        gatheredCandidates = [];

        function finalize(reason) {
            var gatherMs = roundMs(nowMs() - startMs);
            var best = selectBestCandidate(gatheredCandidates, useMycelium);
            var hasMycelium = gatheredCandidates.some(function (c) { return c.isMycelium; });
            phaseMetrics.gatherMs = gatherMs;
            phaseMetrics.candidateCount = gatheredCandidates.length;
            phaseMetrics.myceliumActive = hasMycelium;
            phaseMetrics.selectedCandidate = best ? formatCandidate(best) : null;

            logInfo(
                "ICE gathering done (" + reason + ") gatherMs=" + gatherMs +
                " state=" + pc.iceGatheringState +
                " preferMyceliumV6=" + useMycelium +
                " candidates=" + gatheredCandidates.length +
                " kinds=" + candidateKindHistogram(gatheredCandidates) +
                " myceliumActive=" + hasMycelium +
                " selected=[" + formatCandidate(best) + "]"
            );
            if (useMycelium && !hasMycelium) {
                logError(
                    "WARN: ip6 mycelium enabled but no 400::/7 host candidate found on this device " +
                    "(falling back to " + formatCandidate(best) + ")"
                );
            }
        }

        if (pc.iceGatheringState === "complete") {
            finalize("already-complete");
            return Promise.resolve();
        }

        return new Promise(function (resolve) {
            var settled = false;
            var hardTimer = null;
            var softTimer = null;
            var myceliumTimer = null;

            function finish(reason) {
                if (settled) return;
                settled = true;
                if (hardTimer !== null) {
                    clearTimeout(hardTimer);
                    hardTimer = null;
                }
                if (softTimer !== null) {
                    clearTimeout(softTimer);
                    softTimer = null;
                }
                if (myceliumTimer !== null) {
                    clearTimeout(myceliumTimer);
                    myceliumTimer = null;
                }
                pc.removeEventListener("icegatheringstatechange", onStateChange);
                pc.removeEventListener("icecandidate", onCandidate);
                finalize(reason);
                resolve();
            }

            function onStateChange() {
                if (pc.iceGatheringState === "complete") {
                    finish("complete");
                }
            }

            function onCandidate(evt) {
                if (!evt.candidate) {
                    finish("null-candidate");
                    return;
                }
                var info = parseCandidateInfo(evt.candidate);
                if (!info) return;

                gatheredCandidates.push(info);

                if (useMycelium && info.isMycelium && myceliumTimer === null) {
                    // Brief settle so pc.localDescription.sdp includes the 400::/7 candidate.
                    myceliumTimer = setTimeout(function () {
                        finish("mycelium-v6-found");
                    }, MYCELIUM_EARLY_FINISH_MS);
                } else if (softTimer === null) {
                    // Phase 2 early exit for both modes: wait 120ms after first candidate for siblings.
                    softTimer = setTimeout(function () {
                        finish("soft-timeout-" + ICE_SOFT_TIMEOUT_MS + "ms");
                    }, ICE_SOFT_TIMEOUT_MS);
                }
            }

            pc.addEventListener("icegatheringstatechange", onStateChange);
            pc.addEventListener("icecandidate", onCandidate);
            hardTimer = setTimeout(function () {
                finish("hard-timeout-" + ICE_HARD_TIMEOUT_MS + "ms");
            }, ICE_HARD_TIMEOUT_MS);
        });
    }

    // ── PeerConnection & DataChannel wiring ──

    // ── Mycelium-only persistent ECDSA P-256 RTCCertificate cache ──

    function safeErrName(err) {
        if (err && typeof err.name === "string" && err.name) {
            return err.name.replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 40) || "Error";
        }
        return "Error";
    }

    function isValidCert(cert) {
        return Boolean(
            cert &&
            typeof cert === "object" &&
            typeof cert.expires === "number" &&
            isFinite(cert.expires) &&
            cert.expires > Date.now() + CERT_EXPIRY_MARGIN_MS
        );
    }

    function disableCertIdb(err) {
        if (!certIdbDisabled) {
            certIdbDisabled = true;
            certDbPromise = null;
            logInfo("mycelium cert: idb-fallback errName=" + safeErrName(err));
        }
    }

    function openCertDb() {
        if (certIdbDisabled || typeof indexedDB === "undefined" || !indexedDB) {
            return Promise.reject(new Error("IndexedDB unavailable"));
        }
        if (certDbPromise) return certDbPromise;
        certDbPromise = new Promise(function (resolve, reject) {
            var req;
            try {
                req = indexedDB.open(RTC_META_DB_NAME, RTC_META_DB_VERSION);
            } catch (e) {
                certDbPromise = null;
                reject(e);
                return;
            }
            req.onupgradeneeded = function () {
                var db = req.result;
                if (!db.objectStoreNames.contains(RTC_META_CERT_STORE)) {
                    db.createObjectStore(RTC_META_CERT_STORE, { keyPath: "key" });
                }
            };
            req.onsuccess = function () {
                var db = req.result;
                db.onversionchange = function () {
                    try { db.close(); } catch (_) {}
                    certDbPromise = null;
                };
                db.onclose = function () {
                    certDbPromise = null;
                };
                resolve(db);
            };
            req.onerror = function () {
                certDbPromise = null;
                reject(req.error || new Error("IndexedDBOpenError"));
            };
            req.onblocked = function () {
                certDbPromise = null;
                reject(new Error("IndexedDBBlocked"));
            };
        });
        return certDbPromise;
    }

    async function loadCertFromIdb() {
        if (certIdbDisabled) return null;
        try {
            var db = await openCertDb();
            var row = await new Promise(function (resolve, reject) {
                var tx;
                try {
                    tx = db.transaction(RTC_META_CERT_STORE, "readonly");
                } catch (e) {
                    reject(e);
                    return;
                }
                var settled = false;
                function fail(err) {
                    if (!settled) {
                        settled = true;
                        reject(err || new Error("IndexedDBReadError"));
                    }
                }
                tx.onerror = function () { fail(tx.error); };
                tx.onabort = function () { fail(tx.error || new Error("AbortError")); };
                var req;
                try {
                    req = tx.objectStore(RTC_META_CERT_STORE).get(MYCELIUM_CERT_KEY);
                } catch (e) {
                    fail(e);
                    return;
                }
                req.onsuccess = function () {
                    if (!settled) {
                        settled = true;
                        resolve(req.result || null);
                    }
                };
                req.onerror = function () { fail(req.error); };
            });
            return row && isValidCert(row.cert) ? row.cert : null;
        } catch (e) {
            disableCertIdb(e);
            return null;
        }
    }

    async function saveCertToIdb(cert) {
        if (certIdbDisabled || !isValidCert(cert)) return;
        try {
            var db = await openCertDb();
            await new Promise(function (resolve, reject) {
                var tx;
                try {
                    tx = db.transaction(RTC_META_CERT_STORE, "readwrite");
                } catch (e) {
                    reject(e);
                    return;
                }
                var settled = false;
                function fail(err) {
                    if (!settled) {
                        settled = true;
                        reject(err || new Error("IndexedDBWriteError"));
                    }
                }
                tx.oncomplete = function () {
                    if (!settled) {
                        settled = true;
                        resolve();
                    }
                };
                tx.onerror = function () { fail(tx.error); };
                tx.onabort = function () { fail(tx.error || new Error("AbortError")); };
                try {
                    var req = tx.objectStore(RTC_META_CERT_STORE).put({
                        key: MYCELIUM_CERT_KEY,
                        cert: cert,
                        expires: cert.expires,
                        updatedAt: Date.now(),
                    });
                    req.onerror = function () { fail(req.error); };
                } catch (e) {
                    fail(e);
                }
            });
        } catch (e) {
            disableCertIdb(e);
        }
    }

    function getOrCreateMyceliumCert() {
        if (isValidCert(cachedMyceliumCert)) {
            logInfo("mycelium cert: hit-mem");
            return Promise.resolve(cachedMyceliumCert);
        }
        if (inFlightCertPromise) {
            return inFlightCertPromise;
        }
        inFlightCertPromise = (async function () {
            var stored = await loadCertFromIdb();
            if (stored) {
                cachedMyceliumCert = stored;
                logInfo("mycelium cert: hit-idb");
                return stored;
            }
            if (
                typeof RTCPeerConnection !== "function" ||
                typeof RTCPeerConnection.generateCertificate !== "function"
            ) {
                logInfo("mycelium cert: ephemeral-fallback");
                return null;
            }
            var cert;
            try {
                // W3C WebRTC spec: `expires` is a relative duration in ms (max 365 days).
                cert = await RTCPeerConnection.generateCertificate({
                    name: "ECDSA",
                    namedCurve: "P-256",
                    expires: CERT_LIFETIME_MS,
                });
            } catch (e) {
                logError("mycelium cert: ephemeral-fallback errName=" + safeErrName(e));
                return null;
            }
            if (!isValidCert(cert)) {
                logInfo("mycelium cert: ephemeral-fallback");
                return null;
            }
            cachedMyceliumCert = cert;
            logInfo("mycelium cert: generated");
            await saveCertToIdb(cert);
            return cert;
        })();
        return inFlightCertPromise.finally(function () {
            inFlightCertPromise = null;
        });
    }

    function ensureWebRtc() {
        if (typeof RTCPeerConnection === "undefined") {
            throw new Error("RTCPeerConnection is not supported in this browser");
        }
    }

    function createPeerConnection(myConnId, cert) {
        ensureWebRtc();
        var pc;
        if (cert) {
            try {
                pc = new RTCPeerConnection({ iceServers: [], certificates: [cert] });
            } catch (e) {
                if (cert === cachedMyceliumCert) {
                    cachedMyceliumCert = null;
                }
                logError("mycelium cert: ephemeral-fallback errName=" + safeErrName(e));
                pc = new RTCPeerConnection(RTC_CONFIG);
            }
        } else {
            pc = new RTCPeerConnection(RTC_CONFIG);
        }

        pc.onicecandidateerror = function (evt) {
            if (pc !== currentPc || myConnId !== currentConnId) return;
            logError(
                "icecandidateerror code=" + (evt && evt.errorCode) +
                " text=" + (evt && evt.errorText) +
                " url=" + (evt && evt.url)
            );
        };

        pc.oniceconnectionstatechange = function () {
            if (pc !== currentPc || myConnId !== currentConnId) return;
            var iceState = pc.iceConnectionState;
            if (iceState === "disconnected") {
                logInfo("iceConnectionState=disconnected (waiting for recovery)");
                return;
            }
            if (iceState === "failed" || iceState === "closed") {
                logInfo("iceConnectionState=" + iceState);
                teardown("ice " + iceState, myConnId);
            }
        };

        pc.onconnectionstatechange = function () {
            if (pc !== currentPc || myConnId !== currentConnId) return;
            var connState = pc.connectionState;
            if (connState === "disconnected") {
                logInfo("connectionState=disconnected (waiting for recovery)");
                return;
            }
            if (connState === "failed" || connState === "closed") {
                logInfo("connectionState=" + connState);
                teardown("peer connection " + connState, myConnId);
            }
        };

        currentPc = pc;
        return pc;
    }

    function onChannelReady(dc, myConnId, label) {
        if (dc !== currentDc || myConnId !== currentConnId || dc.__zsozsoOpened) return;
        dc.__zsozsoOpened = true;
        channelOpenedAtMs = nowMs();
        if (connectStartMs != null) {
            phaseMetrics.connectMs = roundMs(channelOpenedAtMs - connectStartMs);
        }
        currentState = "connected";
        var sctpMax = getSctpMaxMessageSize();
        logInfo(
            "state=connected role=" + currentRole +
            " connId=" + myConnId +
            " (" + label + ")" +
            " connectMs=" + phaseMetrics.connectMs +
            " gatherMs=" + phaseMetrics.gatherMs +
            " preferMyceliumV6=" + phaseMetrics.preferMyceliumV6 +
            " sctpMaxMessageSize=" + (sctpMax != null ? sctpMax : "unknown") +
            " maxChunkBytes=" + getMaxChunkBytes() +
            " selected=[" + (phaseMetrics.selectedCandidate || "none") + "]"
        );
        startHeartbeat(dc);
    }

    function attachDataChannel(pc, dc, myConnId) {
        if (pc !== currentPc || myConnId !== currentConnId) return;
        currentDc = dc;

        dc.onopen = function () {
            if (dc !== currentDc || myConnId !== currentConnId) return;
            onChannelReady(dc, myConnId, "channel open");
        };

        dc.onclose = function () {
            if (dc !== currentDc || myConnId !== currentConnId) return;
            teardown("channel closed", myConnId);
        };

        dc.onerror = function (evt) {
            if (dc !== currentDc || myConnId !== currentConnId) return;
            var rtcErr = evt && evt.error;
            var name = (rtcErr && rtcErr.name) || (evt && evt.type) || "unknown";
            var detail = (rtcErr && rtcErr.message) || (evt && evt.message) || "datachannel error";
            var errorDetail = (rtcErr && rtcErr.errorDetail) || "none";
            var sctpCauseCode = (rtcErr && rtcErr.sctpCauseCode != null) ? rtcErr.sctpCauseCode : "none";
            var sctpMax = getSctpMaxMessageSize();
            var buffered = dc ? dc.bufferedAmount : "n/a";
            logError(
                "DataChannel error: name=" + name +
                " detail=" + detail +
                " errorDetail=" + errorDetail +
                " sctpCauseCode=" + sctpCauseCode +
                " lastSentBytes=" + lastSentBytes +
                " sctpMaxMessageSize=" + (sctpMax != null ? sctpMax : "unknown") +
                " bufferedAmount=" + buffered
            );
            teardown(
                "channel error: " + detail +
                (errorDetail !== "none" ? " (" + errorDetail + ")" : ""),
                myConnId
            );
        };

        dc.onmessage = function (evt) {
            if (dc !== currentDc || myConnId !== currentConnId) return;
            lastAliveMs = Date.now();
            var text = typeof evt.data === "string" ? evt.data : String(evt.data);
            if (text === PING_FRAME) {
                try {
                    if (dc.readyState === "open") {
                        dc.send(PONG_FRAME);
                    }
                } catch (e) {
                    var msg = e && e.message ? e.message : String(e);
                    logError("Pong send failed: " + msg);
                    teardown("pong send failed", myConnId);
                }
                return;
            }
            if (text === PONG_FRAME) {
                return;
            }
            inbox.push(text);
            rxCount += 1;
            rxBytes += utf8ByteLength(text);
        };

        if (dc.readyState === "open") {
            onChannelReady(dc, myConnId, "channel already open");
        }
    }

    // ── Public API ──

    async function createOffer(opts) {
        var preferMyceliumV6 = normalizePreferMycelium(opts);
        var myConnId = ++currentConnId;
        try {
            var cert = preferMyceliumV6 ? await getOrCreateMyceliumCert() : null;
            if (myConnId !== currentConnId) {
                throw new Error("Superseded by newer signaling request");
            }
            teardown(null);
            lastTeardownReason = null;
            inbox = [];
            resetMetrics(myConnId, "initiator", preferMyceliumV6);
            setState("waiting", "initiator", "creating offer preferMyceliumV6=" + preferMyceliumV6);

            var pc = createPeerConnection(myConnId, cert);
            var dc = pc.createDataChannel(CHANNEL_LABEL, { ordered: true });
            attachDataChannel(pc, dc, myConnId);

            var offer = await pc.createOffer();
            await pc.setLocalDescription(offer);
            await waitForIceGathering(pc, preferMyceliumV6);

            if (pc !== currentPc || myConnId !== currentConnId || !pc.localDescription || !pc.localDescription.sdp) {
                throw new Error("Missing localDescription SDP after ICE gathering");
            }
            var raw = encodeRawSignal("offer", pc.localDescription.sdp);
            var encoded = await encodeCompressedSignal(raw);
            logInfo(
                "Offer created (raw=" + raw.length + "B encoded=" + encoded.length +
                "B gatherMs=" + phaseMetrics.gatherMs +
                " connId=" + myConnId +
                " preferMyceliumV6=" + preferMyceliumV6 +
                " senderId=" + SENDER_ID.slice(0, 8) + ")"
            );
            return encoded;
        } catch (e) {
            var msg = e && e.message ? e.message : String(e);
            logError("createOffer failed: " + msg);
            teardown("createOffer failed", myConnId);
            throw e;
        }
    }

    async function acceptOffer(offerStr, opts) {
        var preferMyceliumV6 = normalizePreferMycelium(opts);
        var myConnId = ++currentConnId;
        try {
            var payload = await decodeSignal(offerStr);
            if (payload.type !== "offer") {
                throw new Error("Expected offer payload, got " + payload.type);
            }
            if (payload.senderId === SENDER_ID) {
                throw new Error("Cannot accept our own offer");
            }

            var cert = preferMyceliumV6 ? await getOrCreateMyceliumCert() : null;
            if (myConnId !== currentConnId) {
                throw new Error("Superseded by newer signaling request");
            }

            teardown(null);
            lastTeardownReason = null;
            inbox = [];
            resetMetrics(myConnId, "responder", preferMyceliumV6);
            connectStartMs = nowMs();
            setState(
                "waiting",
                "responder",
                "accepting offer from " + payload.senderId.slice(0, 8) + " preferMyceliumV6=" + preferMyceliumV6
            );

            var pc = createPeerConnection(myConnId, cert);
            pc.ondatachannel = function (evt) {
                if (pc !== currentPc || myConnId !== currentConnId) return;
                attachDataChannel(pc, evt.channel, myConnId);
            };

            await pc.setRemoteDescription({ type: "offer", sdp: payload.sdp });
            var answer = await pc.createAnswer();
            await pc.setLocalDescription(answer);
            await waitForIceGathering(pc, preferMyceliumV6);

            if (pc !== currentPc || myConnId !== currentConnId || !pc.localDescription || !pc.localDescription.sdp) {
                throw new Error("Missing localDescription SDP after ICE gathering");
            }
            var raw = encodeRawSignal("answer", pc.localDescription.sdp);
            var encoded = await encodeCompressedSignal(raw);
            logInfo(
                "Answer created (raw=" + raw.length + "B encoded=" + encoded.length +
                "B gatherMs=" + phaseMetrics.gatherMs +
                " connId=" + myConnId +
                " preferMyceliumV6=" + preferMyceliumV6 +
                " senderId=" + SENDER_ID.slice(0, 8) + ")"
            );
            return encoded;
        } catch (e) {
            var msg = e && e.message ? e.message : String(e);
            logError("acceptOffer failed: " + msg);
            teardown("acceptOffer failed", myConnId);
            throw e;
        }
    }

    async function acceptAnswer(answerStr) {
        var myConnId = currentConnId;
        try {
            if (!currentPc || currentRole !== "initiator") {
                throw new Error("No pending offer to complete");
            }
            var payload = await decodeSignal(answerStr);
            if (payload.type !== "answer") {
                throw new Error("Expected answer payload, got " + payload.type);
            }
            if (payload.senderId === SENDER_ID) {
                throw new Error("Cannot accept our own answer");
            }
            if (myConnId !== currentConnId || !currentPc) {
                throw new Error("Pending offer was replaced before answer completed");
            }

            connectStartMs = nowMs();
            setState("waiting", "initiator", "accepting answer from " + payload.senderId.slice(0, 8));
            await currentPc.setRemoteDescription({ type: "answer", sdp: payload.sdp });
            return true;
        } catch (e) {
            var msg = e && e.message ? e.message : String(e);
            logError("acceptAnswer failed: " + msg);
            teardown("acceptAnswer failed", myConnId);
            throw e;
        }
    }

    async function sendMessage(text) {
        function notOpenError() {
            var stateLabel = currentDc ? currentDc.readyState : "none";
            var err = "DataChannel is not open (state=" + stateLabel +
                ", connId=" + currentConnId +
                (lastTeardownReason ? ", lastTeardown=" + lastTeardownReason : "") + ")";
            logError("sendMessage failed: " + err);
            return new Error(err);
        }

        if (!currentDc || currentDc.readyState !== "open") {
            throw notOpenError();
        }
        var dc = currentDc;
        var myConnId = currentConnId;

        if (dc.bufferedAmount > BACKPRESSURE_HIGH_WATER_BYTES) {
            logInfo(
                "backpressure: waiting drain connId=" + myConnId +
                " bufferedAmount=" + dc.bufferedAmount
            );
            await waitForDrain(myConnId, BACKPRESSURE_DRAIN_TIMEOUT_MS);
            if (dc !== currentDc || myConnId !== currentConnId || dc.readyState !== "open") {
                throw notOpenError();
            }
        }

        var payload = String(text == null ? "" : text);
        var byteLen = utf8ByteLength(payload);
        lastSentBytes = byteLen;
        dc.send(payload);
        txCount += 1;
        txBytes += byteLen;
        if (dc.bufferedAmount > maxBuffered) {
            maxBuffered = dc.bufferedAmount;
        }
        return true;
    }

    function pollMessages() {
        if (inbox.length === 0) return [];
        return inbox.splice(0, inbox.length);
    }

    function getStatus() {
        var state = (currentDc && currentDc.readyState === "open") ? "connected" : currentState;
        return {
            state: state,
            role: currentRole,
            connId: currentConnId,
            lastTeardownReason: lastTeardownReason,
        };
    }

    function getSenderId() {
        return SENDER_ID;
    }

    function getMetrics() {
        return {
            connId: currentConnId,
            role: phaseMetrics.role,
            preferMyceliumV6: phaseMetrics.preferMyceliumV6,
            gatherMs: phaseMetrics.gatherMs,
            connectMs: phaseMetrics.connectMs,
            txMs: phaseMetrics.txMs,
            candidateCount: phaseMetrics.candidateCount,
            myceliumActive: phaseMetrics.myceliumActive,
            selectedCandidate: phaseMetrics.selectedCandidate,
            lastTeardownReason: lastTeardownReason,
            lastSentBytes: lastSentBytes,
            txCount: txCount,
            txBytes: txBytes,
            maxBuffered: maxBuffered,
            rxCount: rxCount,
            rxBytes: rxBytes,
            sctpMaxMessageSize: getSctpMaxMessageSize(),
            maxChunkBytes: getMaxChunkBytes(),
            bufferedAmount: currentDc ? currentDc.bufferedAmount : 0,
        };
    }

    function markTxStart() {
        txStartMs = nowMs();
        phaseMetrics.txMs = null;
    }

    function markTxDone(label) {
        if (txStartMs != null) {
            phaseMetrics.txMs = roundMs(nowMs() - txStartMs);
            txStartMs = null;
        }
        logInfo(
            "burst done" + (label ? " (" + label + ")" : "") +
            " connId=" + currentConnId +
            " txMs=" + phaseMetrics.txMs +
            " connectMs=" + phaseMetrics.connectMs +
            " gatherMs=" + phaseMetrics.gatherMs +
            " txCount=" + txCount +
            " txBytes=" + txBytes +
            " maxBuffered=" + maxBuffered +
            " bufferedAmount=" + (currentDc ? currentDc.bufferedAmount : 0)
        );
    }

    function waitForDrain(connIdOrTimeout, maybeTimeoutMs) {
        var expectedConnId = null;
        var maxWait = 300;
        if (arguments.length >= 2) {
            if (typeof connIdOrTimeout === "number") expectedConnId = connIdOrTimeout;
            if (typeof maybeTimeoutMs === "number") maxWait = maybeTimeoutMs;
        } else if (typeof connIdOrTimeout === "number") {
            maxWait = connIdOrTimeout;
        }

        if (expectedConnId !== null && expectedConnId !== currentConnId) {
            return Promise.resolve(false);
        }
        if (!currentDc || currentDc.readyState !== "open" || currentDc.bufferedAmount === 0) {
            return Promise.resolve(true);
        }
        var dc = currentDc;
        var activeId = expectedConnId !== null ? expectedConnId : currentConnId;
        return new Promise(function (resolve) {
            var start = nowMs();
            var timer = setInterval(function () {
                if (activeId !== currentConnId || dc !== currentDc || dc.readyState !== "open") {
                    clearInterval(timer);
                    resolve(false);
                    return;
                }
                if (dc.bufferedAmount === 0) {
                    clearInterval(timer);
                    resolve(true);
                    return;
                }
                if (nowMs() - start >= maxWait) {
                    clearInterval(timer);
                    logInfo(
                        "waitForDrain timeout (" + maxWait + "ms) connId=" + activeId +
                        " remaining bufferedAmount=" + dc.bufferedAmount
                    );
                    resolve(false);
                }
            }, 15);
        });
    }

    function closeChannel(expectedConnId, reason) {
        var connId = typeof expectedConnId === "number" ? expectedConnId : undefined;
        var closeReason = typeof reason === "string" && reason ? reason : "manual close";
        return teardown(closeReason, connId);
    }

    // ── ClipboardItem Promise writer (preserves iOS Safari user gesture across awaits) ──

    function writeTextPromise(textPromise) {
        var blobPromise = textPromise.then(function (text) {
            return new Blob([String(text)], { type: "text/plain" });
        });
        if (
            typeof ClipboardItem !== "undefined" &&
            navigator.clipboard &&
            typeof navigator.clipboard.write === "function"
        ) {
            return navigator.clipboard.write([
                new ClipboardItem({ "text/plain": blobPromise }),
            ]);
        }
        return textPromise.then(function (text) {
            if (!navigator.clipboard || typeof navigator.clipboard.writeText !== "function") {
                throw new Error("Clipboard API unavailable");
            }
            return navigator.clipboard.writeText(String(text));
        });
    }

    function runAndCopy(signalPromise, label) {
        var writePromise = writeTextPromise(signalPromise);
        // Prevent unhandled rejection if signalPromise rejects before writePromise is awaited.
        writePromise.catch(function () {});
        return signalPromise.then(function (text) {
            return writePromise.then(
                function () {
                    logInfo(label + " copied to clipboard (" + text.length + " chars)");
                    return { text: text, copied: true };
                },
                function (err) {
                    var msg = err && err.message ? err.message : String(err);
                    logError(label + " clipboard write failed: " + msg);
                    return { text: text, copied: false };
                }
            );
        });
    }

    function createOfferAndCopy(opts) {
        var offerPromise = createOffer(opts);
        return runAndCopy(offerPromise, "Offer");
    }

    function acceptOfferAndCopy(offerStr, opts) {
        var answerPromise = acceptOffer(offerStr, opts);
        return runAndCopy(answerPromise, "Answer");
    }

    function copyText(text) {
        var writePromise = writeTextPromise(Promise.resolve(String(text)));
        return writePromise.then(
            function () {
                logInfo("Payload copied to clipboard");
                return true;
            },
            function (err) {
                var msg = err && err.message ? err.message : String(err);
                logError("Clipboard write failed: " + msg);
                return false;
            }
        );
    }

    window.__webrtc_bridge = {
        createOffer: createOffer,
        createOfferAndCopy: createOfferAndCopy,
        acceptOffer: acceptOffer,
        acceptOfferAndCopy: acceptOfferAndCopy,
        acceptAnswer: acceptAnswer,
        copyText: copyText,
        sendMessage: sendMessage,
        pollMessages: pollMessages,
        getStatus: getStatus,
        getSenderId: getSenderId,
        getMaxChunkBytes: getMaxChunkBytes,
        getMetrics: getMetrics,
        markTxStart: markTxStart,
        markTxDone: markTxDone,
        waitForDrain: waitForDrain,
        closeChannel: closeChannel,
    };

    logInfo("bridge ready (senderId=" + SENDER_ID.slice(0, 8) + ")");
})();
