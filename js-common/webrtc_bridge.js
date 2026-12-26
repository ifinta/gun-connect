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
    var COMPACT_SIGNAL_PREFIX = "Z1:";
    var MAX_DECOMPRESSED_SIGNAL_BYTES = 64 * 1024;
    var MAX_Z1_BYTES = 16 * 1024;
    var Z1_VERSION = 1;
    var Z1_DEFAULT_MID = "0";
    var Z1_DEFAULT_SESSION_ID = "0";
    var Z1_DEFAULT_M_PORT = 9;
    var Z1_DEFAULT_SCTP_PORT = 5000;
    var Z1_DEFAULT_MAX_MSG_SIZE = 262144;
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

    function normalizeSignalOpts(opts) {
        if (typeof opts === "boolean") {
            return { preferMyceliumV6: opts, compactZ1: false };
        }
        if (opts && typeof opts === "object") {
            return {
                preferMyceliumV6: Boolean(opts.preferMyceliumV6),
                compactZ1: Boolean(opts.compactZ1),
            };
        }
        return { preferMyceliumV6: false, compactZ1: false };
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

    // ── Signal codec: Z1: (stateless compact binary for QR) / ZSOZSO_RTCZ: / ZSOZSO_RTC: ──

    var UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
    var ICE_UFRAG_RE = /^[A-Za-z0-9+/]{4,255}$/;
    var ICE_PWD_RE = /^[A-Za-z0-9+/]{22,255}$/;
    var DIGITS_RE = /^\d+$/;
    var B64URL_RE = /^[A-Za-z0-9_-]+$/;
    var FINGERPRINT_RE = /^sha-256 ([0-9a-fA-F]{2}(?::[0-9a-fA-F]{2}){31})$/i;
    var M_LINE_RE = /^m=application (\d+) UDP\/DTLS\/SCTP webrtc-datachannel$/;
    var Z1_SETUP_NAMES = ["actpass", "active", "passive"];
    var Z1_TYP_NAMES = ["host", "srflx", "prflx", "relay"];
    var Z1_TCPTYPE_NAMES = ["active", "passive", "so"];

    function signalFormatTag(encoded) {
        if (typeof encoded === "string") {
            if (encoded.indexOf(COMPACT_SIGNAL_PREFIX) === 0) return "Z1";
            if (encoded.indexOf(COMPRESSED_SIGNAL_PREFIX) === 0) return "RTCZ";
        }
        return "RTC";
    }

    function z1Error(reason, byteLen) {
        var suffix = typeof byteLen === "number" ? " (len=" + byteLen + ")" : "";
        return new Error("Z1 decode failed: " + reason + suffix);
    }

    function utf8Encode(str) {
        if (typeof TextEncoder === "function") {
            return new TextEncoder().encode(str);
        }
        var out = [];
        for (var i = 0; i < str.length; i++) {
            var code = str.charCodeAt(i);
            if (code > 127) return null;
            out.push(code);
        }
        return new Uint8Array(out);
    }

    function utf8Decode(bytes) {
        if (typeof TextDecoder === "function") {
            return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        }
        var s = "";
        for (var i = 0; i < bytes.length; i++) {
            if (bytes[i] > 127) throw z1Error("bad_utf8", bytes.length);
            s += String.fromCharCode(bytes[i]);
        }
        return s;
    }

    function isAsciiBytes(str) {
        for (var i = 0; i < str.length; i++) {
            var c = str.charCodeAt(i);
            if (c < 0x21 || c > 0x7e) return false;
        }
        return true;
    }

    function parseUuidBytes(uuid) {
        if (typeof uuid !== "string" || !UUID_RE.test(uuid)) return null;
        var hex = uuid.replace(/-/g, "");
        var out = new Uint8Array(16);
        for (var i = 0; i < 16; i++) {
            out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
        }
        return out;
    }

    function formatUuidBytes(bytes, offset) {
        var hex = "";
        for (var i = 0; i < 16; i++) {
            hex += bytes[offset + i].toString(16).padStart(2, "0");
        }
        return (
            hex.slice(0, 8) + "-" +
            hex.slice(8, 12) + "-" +
            hex.slice(12, 16) + "-" +
            hex.slice(16, 20) + "-" +
            hex.slice(20, 32)
        );
    }

    function parseIpv4Bytes(ip) {
        if (typeof ip !== "string") return null;
        var parts = ip.split(".");
        if (parts.length !== 4) return null;
        var out = new Uint8Array(4);
        for (var i = 0; i < 4; i++) {
            var p = parts[i];
            if (!DIGITS_RE.test(p) || (p.length > 1 && p[0] === "0")) return null;
            var n = parseInt(p, 10);
            if (n < 0 || n > 255) return null;
            out[i] = n;
        }
        return out;
    }

    function parseIpv6Bytes(ip) {
        if (typeof ip !== "string" || ip.indexOf(":") === -1 || ip.indexOf("%") !== -1) return null;
        if (ip.indexOf(".") !== -1) return null;
        var halves = ip.split("::");
        if (halves.length > 2) return null;
        var left = halves[0] ? halves[0].split(":") : [];
        var right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
        var missing;
        if (halves.length === 2) {
            missing = 8 - (left.length + right.length);
            if (missing < 1) return null;
        } else {
            if (left.length !== 8) return null;
            missing = 0;
        }
        var groups = [];
        var i;
        for (i = 0; i < left.length; i++) {
            if (!/^[0-9a-fA-F]{1,4}$/.test(left[i])) return null;
            groups.push(parseInt(left[i], 16));
        }
        for (i = 0; i < missing; i++) groups.push(0);
        for (i = 0; i < right.length; i++) {
            if (!/^[0-9a-fA-F]{1,4}$/.test(right[i])) return null;
            groups.push(parseInt(right[i], 16));
        }
        if (groups.length !== 8) return null;
        var out = new Uint8Array(16);
        for (i = 0; i < 8; i++) {
            out[i * 2] = (groups[i] >> 8) & 0xff;
            out[i * 2 + 1] = groups[i] & 0xff;
        }
        return out;
    }

    function formatIpv6Bytes(bytes, offset) {
        var groups = new Array(8);
        var i;
        for (i = 0; i < 8; i++) {
            groups[i] = (bytes[offset + i * 2] << 8) | bytes[offset + i * 2 + 1];
        }
        // RFC 5952 longest run of >= 2 zero groups (first wins on tie).
        var bestStart = -1;
        var bestLen = 0;
        var curStart = -1;
        var curLen = 0;
        for (i = 0; i < 8; i++) {
            if (groups[i] === 0) {
                if (curStart === -1) {
                    curStart = i;
                    curLen = 1;
                } else {
                    curLen += 1;
                }
                if (curLen > bestLen) {
                    bestStart = curStart;
                    bestLen = curLen;
                }
            } else {
                curStart = -1;
                curLen = 0;
            }
        }
        if (bestLen < 2) {
            return groups.map(function (g) { return g.toString(16); }).join(":");
        }
        var head = groups.slice(0, bestStart).map(function (g) { return g.toString(16); }).join(":");
        var tail = groups.slice(bestStart + bestLen).map(function (g) { return g.toString(16); }).join(":");
        return head + "::" + tail;
    }

    function encodeZ1Addr(addr) {
        if (typeof addr !== "string" || !addr || /\s/.test(addr)) return null;
        var v4 = parseIpv4Bytes(addr);
        if (v4) return { kind: 0, bytes: v4 };
        if (addr.indexOf(":") !== -1) {
            var v6 = parseIpv6Bytes(addr);
            return v6 ? { kind: 1, bytes: v6 } : null;
        }
        if (/\.local$/i.test(addr) && addr.length === 42) {
            var uuid = parseUuidBytes(addr.slice(0, 36));
            if (uuid) return { kind: 2, bytes: uuid };
        }
        var host = utf8Encode(addr);
        if (!host || host.length === 0 || host.length > 255) return null;
        return { kind: 3, bytes: host };
    }

    function parseUintRange(str, min, max) {
        if (typeof str !== "string" || !DIGITS_RE.test(str)) return null;
        var n = Number(str);
        if (!isFinite(n) || Math.floor(n) !== n || n < min || n > max) return null;
        return n;
    }

    function pushU16(out, v) {
        out.push((v >>> 8) & 0xff, v & 0xff);
    }

    function pushU32(out, v) {
        out.push((v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
    }

    function pushBytes(out, bytes) {
        for (var i = 0; i < bytes.length; i++) out.push(bytes[i]);
    }

    function pushAsciiStr(out, str) {
        for (var i = 0; i < str.length; i++) out.push(str.charCodeAt(i));
    }

    function encodeZ1(type, senderId, sdp) {
        if (type !== "offer" && type !== "answer") return null;
        var senderBytes = parseUuidBytes(senderId);
        if (!senderBytes) return null;
        if (typeof sdp !== "string" || !sdp) return null;

        var lines = sdp.split(/\r?\n/);
        var mCount = 0;
        var mPort = Z1_DEFAULT_M_PORT;
        var sessionId = Z1_DEFAULT_SESSION_ID;
        var hasOrigin = false;
        var groupMid = null;
        var mid = null;
        var emitIceTrickle = false;
        var ufrag = null;
        var pwd = null;
        var fpBytes = null;
        var setupCode = null;
        var sctpPort = null;
        var maxMsgSize = null;
        var candidates = [];

        for (var li = 0; li < lines.length; li++) {
            var line = lines[li];
            if (!line) continue;
            if (line.indexOf("o=") === 0) {
                var oParts = line.slice(2).trim().split(/\s+/);
                if (oParts.length >= 2 && DIGITS_RE.test(oParts[1]) && oParts[1].length <= 255) {
                    if (hasOrigin && oParts[1] !== sessionId) return null;
                    sessionId = oParts[1];
                    hasOrigin = true;
                }
            } else if (line.indexOf("a=group:BUNDLE ") === 0) {
                var gm = line.slice("a=group:BUNDLE ".length).trim();
                if (!gm || /\s/.test(gm) || !isAsciiBytes(gm) || gm.length > 255) return null;
                if (groupMid !== null && groupMid !== gm) return null;
                groupMid = gm;
            } else if (line.indexOf("m=") === 0) {
                mCount += 1;
                if (mCount > 1) return null;
                var mMatch = M_LINE_RE.exec(line);
                if (!mMatch) return null;
                var parsedMPort = parseUintRange(mMatch[1], 0, 65535);
                if (parsedMPort === null) return null;
                mPort = parsedMPort;
            } else if (line.indexOf("a=sctpmap:") === 0) {
                return null;
            } else if (line.indexOf("a=ice-ufrag:") === 0) {
                var uf = line.slice("a=ice-ufrag:".length);
                if (!ICE_UFRAG_RE.test(uf)) return null;
                if (ufrag !== null && ufrag !== uf) return null;
                ufrag = uf;
            } else if (line.indexOf("a=ice-pwd:") === 0) {
                var pw = line.slice("a=ice-pwd:".length);
                if (!ICE_PWD_RE.test(pw)) return null;
                if (pwd !== null && pwd !== pw) return null;
                pwd = pw;
            } else if (line.indexOf("a=ice-options:") === 0) {
                var optsList = line.slice("a=ice-options:".length).trim().split(/\s+/);
                if (optsList.indexOf("trickle") !== -1) {
                    emitIceTrickle = true;
                }
            } else if (line.indexOf("a=fingerprint:") === 0) {
                var fpMatch = FINGERPRINT_RE.exec(line.slice("a=fingerprint:".length));
                if (!fpMatch) return null;
                var fpHex = fpMatch[1].replace(/:/g, "");
                var fpArr = new Uint8Array(32);
                for (var fi = 0; fi < 32; fi++) {
                    fpArr[fi] = parseInt(fpHex.slice(fi * 2, fi * 2 + 2), 16);
                }
                if (fpBytes !== null) {
                    for (var fc = 0; fc < 32; fc++) {
                        if (fpBytes[fc] !== fpArr[fc]) return null;
                    }
                }
                fpBytes = fpArr;
            } else if (line.indexOf("a=setup:") === 0) {
                var sVal = line.slice("a=setup:".length).trim();
                var sIdx = Z1_SETUP_NAMES.indexOf(sVal);
                if (sIdx === -1) return null;
                if (setupCode !== null && setupCode !== sIdx) return null;
                setupCode = sIdx;
            } else if (line.indexOf("a=mid:") === 0) {
                var mVal = line.slice("a=mid:".length).trim();
                if (!mVal || !isAsciiBytes(mVal) || mVal.length > 255) return null;
                if (mid !== null && mid !== mVal) return null;
                mid = mVal;
            } else if (line.indexOf("a=sctp-port:") === 0) {
                var sp = parseUintRange(line.slice("a=sctp-port:".length).trim(), 0, 65535);
                if (sp === null) return null;
                if (sctpPort !== null && sctpPort !== sp) return null;
                sctpPort = sp;
            } else if (line.indexOf("a=max-message-size:") === 0) {
                var mm = parseUintRange(line.slice("a=max-message-size:".length).trim(), 0, 0xffffffff);
                if (mm === null) return null;
                if (maxMsgSize !== null && maxMsgSize !== mm) return null;
                maxMsgSize = mm;
            } else if (line.indexOf("a=candidate:") === 0) {
                var cp = line.slice("a=candidate:".length).trim().split(/\s+/);
                if (cp.length < 8 || cp[1] !== "1" || cp[6] !== "typ") return null;
                var foundation = cp[0];
                if (!foundation || !isAsciiBytes(foundation) || foundation.length > 127) return null;
                var proto = cp[2].toLowerCase();
                var isTcp = proto === "tcp" ? 1 : proto === "udp" ? 0 : -1;
                if (isTcp === -1) return null;
                var priority = parseUintRange(cp[3], 0, 0xffffffff);
                if (priority === null) return null;
                var addrEnc = encodeZ1Addr(cp[4]);
                if (!addrEnc) return null;
                var port = parseUintRange(cp[5], 0, 65535);
                if (port === null) return null;
                var typIdx = Z1_TYP_NAMES.indexOf(cp[7]);
                if (typIdx === -1) return null;

                var tcpTypeCode = 0;
                var hasTcpType = false;
                var raddrEnc = null;
                var rport = null;
                for (var ci = 8; ci < cp.length; ci += 2) {
                    if (ci + 1 >= cp.length) return null;
                    var key = cp[ci];
                    var val = cp[ci + 1];
                    if (key === "tcptype") {
                        var tIdx = Z1_TCPTYPE_NAMES.indexOf(val);
                        if (tIdx === -1) return null;
                        tcpTypeCode = tIdx;
                        hasTcpType = true;
                    } else if (key === "raddr") {
                        raddrEnc = encodeZ1Addr(val);
                        if (!raddrEnc) return null;
                    } else if (key === "rport") {
                        rport = parseUintRange(val, 0, 65535);
                        if (rport === null) return null;
                    } else if (key === "generation") {
                        if (val !== "0") return null;
                    } else if (key === "network-id" || key === "network-cost" || key === "ufrag") {
                        // Safe to drop on compact QR signaling.
                    } else {
                        return null;
                    }
                }
                if (isTcp === 1 && !hasTcpType) return null;
                if (isTcp === 0 && hasTcpType) return null;
                if ((raddrEnc !== null) !== (rport !== null)) return null;

                candidates.push({
                    foundation: foundation,
                    isTcp: isTcp,
                    priority: priority,
                    addrEnc: addrEnc,
                    port: port,
                    typIdx: typIdx,
                    tcpTypeCode: tcpTypeCode,
                    raddrEnc: raddrEnc,
                    rport: rport,
                });
            }
        }

        if (mCount !== 1 || !ufrag || !pwd || !fpBytes || setupCode === null) return null;
        if (candidates.length > 255) return null;

        // Strict RFC 5245 / DTLS role validation.
        var isAnswer = type === "answer" ? 1 : 0;
        if (isAnswer === 0 && setupCode !== 0) return null;
        if (isAnswer === 1 && setupCode !== 1 && setupCode !== 2) return null;

        var resolvedMid = mid !== null ? mid : (groupMid !== null ? groupMid : Z1_DEFAULT_MID);
        if (groupMid !== null && groupMid !== resolvedMid) return null;
        var resolvedSctpPort = sctpPort !== null ? sctpPort : Z1_DEFAULT_SCTP_PORT;
        var resolvedMaxMsg = maxMsgSize !== null ? maxMsgSize : Z1_DEFAULT_MAX_MSG_SIZE;

        var customMid = resolvedMid !== Z1_DEFAULT_MID;
        var customSessId = sessionId !== Z1_DEFAULT_SESSION_ID;
        var customMPort = mPort !== Z1_DEFAULT_M_PORT;
        var hasExt = customMid || customSessId || !emitIceTrickle || customMPort;
        var hasSctpPort = resolvedSctpPort !== Z1_DEFAULT_SCTP_PORT;
        var hasMaxMsg = resolvedMaxMsg !== Z1_DEFAULT_MAX_MSG_SIZE;

        var header = Z1_VERSION
            | (isAnswer ? 0x04 : 0)
            | ((setupCode & 0x03) << 3)
            | (hasExt ? 0x20 : 0)
            | (hasSctpPort ? 0x40 : 0)
            | (hasMaxMsg ? 0x80 : 0);

        var out = [];
        out.push(header);
        pushBytes(out, senderBytes);
        pushBytes(out, fpBytes);
        if (hasSctpPort) pushU16(out, resolvedSctpPort);
        if (hasMaxMsg) pushU32(out, resolvedMaxMsg);
        if (hasExt) {
            var extFlags = (customMid ? 0x01 : 0)
                | (customSessId ? 0x02 : 0)
                | (emitIceTrickle ? 0x04 : 0)
                | (customMPort ? 0x08 : 0);
            out.push(extFlags);
            if (customMid) {
                out.push(resolvedMid.length);
                pushAsciiStr(out, resolvedMid);
            }
            if (customSessId) {
                out.push(sessionId.length);
                pushAsciiStr(out, sessionId);
            }
            if (customMPort) {
                pushU16(out, mPort);
            }
        }
        out.push(ufrag.length);
        pushAsciiStr(out, ufrag);
        out.push(pwd.length);
        pushAsciiStr(out, pwd);
        out.push(candidates.length);

        for (var k = 0; k < candidates.length; k++) {
            var c = candidates[k];
            var hasRel = c.raddrEnc !== null ? 1 : 0;
            var cFlags = (c.addrEnc.kind & 0x03)
                | (c.isTcp ? 0x04 : 0)
                | ((c.typIdx & 0x03) << 3)
                | ((c.isTcp ? (c.tcpTypeCode & 0x03) : 0) << 5)
                | (hasRel ? 0x80 : 0);
            out.push(cFlags);

            var fNum = DIGITS_RE.test(c.foundation) && (c.foundation === "0" || c.foundation[0] !== "0")
                ? parseUintRange(c.foundation, 0, 0xffffffff)
                : null;
            if (fNum !== null) {
                out.push(0x80);
                pushU32(out, fNum);
            } else {
                out.push(c.foundation.length & 0x7f);
                pushAsciiStr(out, c.foundation);
            }
            pushU32(out, c.priority);
            if (c.addrEnc.kind === 3) out.push(c.addrEnc.bytes.length);
            pushBytes(out, c.addrEnc.bytes);
            pushU16(out, c.port);
            if (hasRel) {
                out.push(c.raddrEnc.kind & 0x03);
                if (c.raddrEnc.kind === 3) out.push(c.raddrEnc.bytes.length);
                pushBytes(out, c.raddrEnc.bytes);
                pushU16(out, c.rport);
            }
        }

        if (out.length > MAX_Z1_BYTES) return null;
        return COMPACT_SIGNAL_PREFIX + bytesToBase64Url(new Uint8Array(out));
    }

    function decodeZ1(b64url) {
        if (typeof b64url !== "string" || !b64url || !B64URL_RE.test(b64url)) {
            throw z1Error("bad_base64url", typeof b64url === "string" ? b64url.length : 0);
        }
        var bytes;
        try {
            bytes = base64UrlToBytes(b64url);
        } catch (_) {
            throw z1Error("bad_base64url", b64url.length);
        }
        var total = bytes.length;
        if (total < 1 + 16 + 32 + 3 || total > MAX_Z1_BYTES) {
            throw z1Error("bad_length", total);
        }
        var offset = 0;

        function need(n) {
            if (offset + n > total) throw z1Error("truncated", total);
        }
        function readU8() {
            need(1);
            return bytes[offset++];
        }
        function readU16() {
            need(2);
            var v = (bytes[offset] << 8) | bytes[offset + 1];
            offset += 2;
            return v;
        }
        function readU32() {
            need(4);
            var v = (
                (bytes[offset] * 0x1000000) +
                ((bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3])
            );
            offset += 4;
            return v;
        }
        function readAscii(len) {
            need(len);
            var s = "";
            for (var i = 0; i < len; i++) {
                var b = bytes[offset + i];
                if (b < 0x21 || b > 0x7e) throw z1Error("bad_ascii", total);
                s += String.fromCharCode(b);
            }
            offset += len;
            return s;
        }
        function readAddr(kind) {
            if (kind === 0) {
                need(4);
                var ip4 = bytes[offset] + "." + bytes[offset + 1] + "." + bytes[offset + 2] + "." + bytes[offset + 3];
                offset += 4;
                return ip4;
            }
            if (kind === 1) {
                need(16);
                var ip6 = formatIpv6Bytes(bytes, offset);
                offset += 16;
                return ip6;
            }
            if (kind === 2) {
                need(16);
                var mdns = formatUuidBytes(bytes, offset) + ".local";
                offset += 16;
                return mdns;
            }
            if (kind === 3) {
                var hLen = readU8();
                if (hLen === 0) throw z1Error("bad_host_len", total);
                need(hLen);
                var host = utf8Decode(bytes.subarray(offset, offset + hLen));
                offset += hLen;
                if (!host || /\s/.test(host)) throw z1Error("bad_host", total);
                return host;
            }
            throw z1Error("bad_addr_kind", total);
        }

        var header = readU8();
        var version = header & 0x03;
        if (version !== Z1_VERSION) throw z1Error("bad_version", total);
        var isAnswer = (header & 0x04) !== 0;
        var setupCode = (header >> 3) & 0x03;
        if (setupCode === 3) throw z1Error("bad_setup", total);
        if (!isAnswer && setupCode !== 0) throw z1Error("offer_requires_actpass", total);
        if (isAnswer && setupCode !== 1 && setupCode !== 2) throw z1Error("answer_forbids_actpass", total);
        var hasExt = (header & 0x20) !== 0;
        var hasSctpPort = (header & 0x40) !== 0;
        var hasMaxMsg = (header & 0x80) !== 0;

        need(16);
        var senderId = formatUuidBytes(bytes, offset);
        offset += 16;

        need(32);
        var fpParts = new Array(32);
        for (var fi = 0; fi < 32; fi++) {
            fpParts[fi] = bytes[offset + fi].toString(16).toUpperCase().padStart(2, "0");
        }
        offset += 32;
        var fingerprint = fpParts.join(":");

        var sctpPort = hasSctpPort ? readU16() : Z1_DEFAULT_SCTP_PORT;
        var maxMsgSize = hasMaxMsg ? readU32() : Z1_DEFAULT_MAX_MSG_SIZE;

        var mid = Z1_DEFAULT_MID;
        var sessionId = Z1_DEFAULT_SESSION_ID;
        var emitIceTrickle = true;
        var mPort = Z1_DEFAULT_M_PORT;
        if (hasExt) {
            var extFlags = readU8();
            if ((extFlags & 0xf0) !== 0) throw z1Error("bad_ext_flags", total);
            if ((extFlags & 0x01) !== 0) {
                var midLen = readU8();
                if (midLen === 0) throw z1Error("bad_mid_len", total);
                mid = readAscii(midLen);
            }
            if ((extFlags & 0x02) !== 0) {
                var sLen = readU8();
                if (sLen === 0) throw z1Error("bad_sess_len", total);
                sessionId = readAscii(sLen);
                if (!DIGITS_RE.test(sessionId)) throw z1Error("bad_sess_id", total);
            }
            emitIceTrickle = (extFlags & 0x04) !== 0;
            if ((extFlags & 0x08) !== 0) {
                mPort = readU16();
            }
        }

        var ufragLen = readU8();
        if (ufragLen < 4) throw z1Error("bad_ufrag_len", total);
        var ufrag = readAscii(ufragLen);
        if (!ICE_UFRAG_RE.test(ufrag)) throw z1Error("bad_ufrag", total);

        var pwdLen = readU8();
        if (pwdLen < 22) throw z1Error("bad_pwd_len", total);
        var pwd = readAscii(pwdLen);
        if (!ICE_PWD_RE.test(pwd)) throw z1Error("bad_pwd", total);

        var candCount = readU8();
        var candLines = [];
        var allIpv6 = candCount > 0;
        for (var ci = 0; ci < candCount; ci++) {
            var cFlags = readU8();
            var addrKind = cFlags & 0x03;
            var isTcp = (cFlags & 0x04) !== 0;
            var typCode = (cFlags >> 3) & 0x03;
            var tcpCode = (cFlags >> 5) & 0x03;
            var hasRel = (cFlags & 0x80) !== 0;
            if (isTcp && tcpCode === 3) throw z1Error("bad_tcptype", total);
            if (!isTcp && tcpCode !== 0) throw z1Error("bad_udp_tcptype", total);
            if (addrKind !== 1) allIpv6 = false;

            var fTag = readU8();
            var foundation;
            if ((fTag & 0x80) !== 0) {
                if (fTag !== 0x80) throw z1Error("bad_foundation_tag", total);
                foundation = String(readU32());
            } else {
                if (fTag === 0) throw z1Error("bad_foundation_len", total);
                foundation = readAscii(fTag);
            }
            var priority = readU32();
            var addr = readAddr(addrKind);
            var port = readU16();
            var line = "a=candidate:" + foundation + " 1 " + (isTcp ? "tcp" : "udp") +
                " " + priority + " " + addr + " " + port + " typ " + Z1_TYP_NAMES[typCode];
            if (hasRel) {
                var rKind = readU8();
                var rAddr = readAddr(rKind);
                var rPort = readU16();
                line += " raddr " + rAddr + " rport " + rPort;
            }
            if (isTcp) {
                line += " tcptype " + Z1_TCPTYPE_NAMES[tcpCode];
            }
            line += " generation 0";
            candLines.push(line);
        }

        if (offset !== total) throw z1Error("trailing_bytes", total);

        var cLine = allIpv6 ? "c=IN IP6 ::" : "c=IN IP4 0.0.0.0";
        var sdpLines = [
            "v=0",
            "o=- " + sessionId + " 2 IN IP4 127.0.0.1",
            "s=-",
            "t=0 0",
            "a=group:BUNDLE " + mid,
            "a=msid-semantic: WMS",
            "m=application " + mPort + " UDP/DTLS/SCTP webrtc-datachannel",
            cLine,
            "a=ice-ufrag:" + ufrag,
            "a=ice-pwd:" + pwd,
        ];
        if (emitIceTrickle) sdpLines.push("a=ice-options:trickle");
        sdpLines.push("a=fingerprint:sha-256 " + fingerprint);
        sdpLines.push("a=setup:" + Z1_SETUP_NAMES[setupCode]);
        sdpLines.push("a=mid:" + mid);
        sdpLines.push("a=sctp-port:" + sctpPort);
        sdpLines.push("a=max-message-size:" + maxMsgSize);
        for (var j = 0; j < candLines.length; j++) sdpLines.push(candLines[j]);

        return {
            type: isAnswer ? "answer" : "offer",
            senderId: senderId,
            sdp: sdpLines.join("\r\n") + "\r\n",
        };
    }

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
            logInfo("CompressionStream unavailable, falling back to raw signal");
            return rawSignal;
        }
    }

    async function encodeSignal(payload, opts) {
        if (opts && opts.compactZ1 === true) {
            var z1 = encodeZ1(payload.type, payload.senderId, payload.sdp);
            if (z1 !== null) {
                return z1;
            }
            logInfo("Z1 encode unsupported for SDP, falling back to RTCZ");
        }
        var raw = SIGNAL_PREFIX + JSON.stringify({
            type: payload.type,
            senderId: payload.senderId,
            sdp: payload.sdp,
        });
        return encodeCompressedSignal(raw);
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
        if (trimmed.indexOf(COMPACT_SIGNAL_PREFIX) === 0) {
            return decodeZ1(trimmed.slice(COMPACT_SIGNAL_PREFIX.length));
        }
        if (trimmed.indexOf(COMPRESSED_SIGNAL_PREFIX) === 0) {
            trimmed = await inflateSignalString(trimmed.slice(COMPRESSED_SIGNAL_PREFIX.length));
        }
        if (!trimmed || trimmed.indexOf(SIGNAL_PREFIX) !== 0) {
            throw new Error("Invalid signaling payload: missing prefix");
        }
        var parsed;
        try {
            parsed = JSON.parse(trimmed.slice(SIGNAL_PREFIX.length));
        } catch (_) {
            throw new Error("Invalid signaling payload: bad JSON (len=" + trimmed.length + ")");
        }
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
        var sigOpts = normalizeSignalOpts(opts);
        var preferMyceliumV6 = sigOpts.preferMyceliumV6;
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
            var encoded = await encodeSignal(
                { type: "offer", senderId: SENDER_ID, sdp: pc.localDescription.sdp },
                sigOpts
            );
            logInfo(
                "Offer created (fmt=" + signalFormatTag(encoded) +
                " raw=" + raw.length + "B encoded=" + encoded.length +
                "B cands=" + phaseMetrics.candidateCount +
                " gatherMs=" + phaseMetrics.gatherMs +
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
        var sigOpts = normalizeSignalOpts(opts);
        var preferMyceliumV6 = sigOpts.preferMyceliumV6;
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
            var encoded = await encodeSignal(
                { type: "answer", senderId: SENDER_ID, sdp: pc.localDescription.sdp },
                sigOpts
            );
            logInfo(
                "Answer created (fmt=" + signalFormatTag(encoded) +
                " raw=" + raw.length + "B encoded=" + encoded.length +
                "B cands=" + phaseMetrics.candidateCount +
                " gatherMs=" + phaseMetrics.gatherMs +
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
