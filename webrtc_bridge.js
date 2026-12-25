/**
 * webrtc_bridge.js — Offline WebRTC DataChannel bridge for Rust/WASM.
 *
 * Designed for clipboard-based and QR-based Offer/Answer signaling with zero internet
 * or STUN servers (iceServers: []). Includes a built-in heartbeat (__ping / __pong),
 * optional Mycelium IPv6 (400::/7) candidate prioritization, visibilitychange and
 * millisecond phase timing diagnostics (gatherMs, connectMs, txMs).
 *
 * Signal format:
 *   ZSOZSO_RTC:{"type":"offer"|"answer","senderId":"...","sdp":"..."}
 *
 * Options parameter (opts) accepted by createOffer/acceptOffer/*AndCopy:
 *   boolean (`preferMyceliumV6`) or `{ preferMyceliumV6?: boolean }`
 *
 * Exposes window.__webrtc_bridge with:
 *   createOffer(opts?)            — creates PC + reliable DataChannel("zsozso-p2p"), returns ZSOZSO_RTC string
 *   createOfferAndCopy(opts?)     — synchronously initiates ClipboardItem Promise write for iOS Safari
 *   acceptOffer(offerStr, opts?)  — accepts remote offer, creates answer, returns ZSOZSO_RTC string
 *   acceptOfferAndCopy(str, opts?)— synchronously initiates ClipboardItem Promise write for iOS Safari
 *   acceptAnswer(ansStr)          — completes handshake on initiator side
 *   copyText(text)                — synchronously writes text via ClipboardItem / writeText
 *   sendMessage(text)             — sends user string over open DataChannel
 *   pollMessages()                — drains and returns array of received user message strings
 *   getStatus()                   — returns { state: "disconnected"|"waiting"|"connected", role: "none"|"initiator"|"responder" }
 *   getSenderId()                 — returns unique senderId generated for this page load
 *   getMetrics()                  — returns phase timing + candidate diagnostics snapshot
 *   markTxStart()                 — marks start of burst payload transmission (txMs)
 *   markTxDone(label?)            — finalizes and logs txMs + bufferedAmount
 *   waitForDrain(timeoutMs?)      — waits until dc.bufferedAmount === 0 (or timeout)
 *   closeChannel()                — cleanly closes active DataChannel and PeerConnection
 */
(function () {
    "use strict";

    var SIGNAL_PREFIX = "ZSOZSO_RTC:";
    var CHANNEL_LABEL = "zsozso-p2p";
    var ICE_TIMEOUT_MS = 1500;
    var MYCELIUM_EARLY_FINISH_MS = 20;
    var HEARTBEAT_INTERVAL_MS = 3000;
    var HEARTBEAT_TIMEOUT_MS = 15000;
    var PING_FRAME = "__ping";
    var PONG_FRAME = "__pong";
    var RTC_CONFIG = { iceServers: [] };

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
        // Fallback for non-secure or older contexts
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

    var SENDER_ID = generateSenderId();

    var currentPc = null;
    var currentDc = null;
    var currentState = "disconnected"; // "disconnected" | "waiting" | "connected"
    var currentRole = "none";          // "none" | "initiator" | "responder"
    var heartbeatTimer = null;
    var lastAliveMs = 0;
    var channelOpenedAtMs = null;
    var connectStartMs = null;
    var txStartMs = null;
    var gatheredCandidates = [];
    var inbox = [];

    var phaseMetrics = {
        role: "none",
        preferMyceliumV6: false,
        gatherMs: null,
        connectMs: null,
        txMs: null,
        candidateCount: 0,
        myceliumActive: false,
        selectedCandidate: null,
    };

    function resetMetrics(role, preferMyceliumV6) {
        gatheredCandidates = [];
        connectStartMs = null;
        channelOpenedAtMs = null;
        txStartMs = null;
        phaseMetrics = {
            role: role || "none",
            preferMyceliumV6: Boolean(preferMyceliumV6),
            gatherMs: null,
            connectMs: null,
            txMs: null,
            candidateCount: 0,
            myceliumActive: false,
            selectedCandidate: null,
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
            logInfo("state=" + nextState + " role=" + resolvedRole + (detail ? " (" + detail + ")" : ""));
        }
    }

    // ── Visibility diagnostics (critical for iOS 1-3s background window analysis) ──

    if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
        document.addEventListener("visibilitychange", function () {
            var sinceOpen = channelOpenedAtMs != null ? Math.round(nowMs() - channelOpenedAtMs) + "ms" : "n/a";
            var buffered = currentDc ? currentDc.bufferedAmount : "n/a";
            logInfo(
                "visibility=" + document.visibilityState +
                " state=" + currentState +
                " role=" + currentRole +
                " sinceOpen=" + sinceOpen +
                " bufferedAmount=" + buffered
            );
        });
    }

    // ── Signal codec: ZSOZSO_RTC:{"type":...,"senderId":...,"sdp":...} ──

    function encodeSignal(type, sdp) {
        return SIGNAL_PREFIX + JSON.stringify({
            type: type,
            senderId: SENDER_ID,
            sdp: sdp,
        });
    }

    function decodeSignal(raw) {
        var trimmed = String(raw || "").trim();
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

    function teardown(reason) {
        stopHeartbeat();
        var dc = currentDc;
        var pc = currentPc;
        currentDc = null;
        currentPc = null;
        channelOpenedAtMs = null;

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
            setState("disconnected", "none", reason || null);
        }
    }

    // ── ICE gathering helper (non-trickle with Mycelium IPv6 prioritization & diagnostics) ──

    function waitForIceGathering(pc, timeoutMs, preferMyceliumV6) {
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
            var timer = null;
            var earlyTimer = null;

            function finish(reason) {
                if (settled) return;
                settled = true;
                if (timer !== null) {
                    clearTimeout(timer);
                    timer = null;
                }
                if (earlyTimer !== null) {
                    clearTimeout(earlyTimer);
                    earlyTimer = null;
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
                if (info) {
                    gatheredCandidates.push(info);
                    logInfo("cand[" + gatheredCandidates.length + "]: " + formatCandidate(info));
                    if (useMycelium && info.isMycelium && earlyTimer === null) {
                        // Brief settle so pc.localDescription.sdp includes the 400::/7 candidate.
                        earlyTimer = setTimeout(function () {
                            finish("mycelium-v6-found");
                        }, MYCELIUM_EARLY_FINISH_MS);
                    }
                }
            }

            pc.addEventListener("icegatheringstatechange", onStateChange);
            pc.addEventListener("icecandidate", onCandidate);
            timer = setTimeout(function () {
                finish("timeout-" + timeoutMs + "ms");
            }, timeoutMs);
        });
    }

    // ── PeerConnection & DataChannel wiring ──

    function ensureWebRtc() {
        if (typeof RTCPeerConnection === "undefined") {
            throw new Error("RTCPeerConnection is not supported in this browser");
        }
    }

    function createPeerConnection() {
        ensureWebRtc();
        var pc = new RTCPeerConnection(RTC_CONFIG);

        pc.onicecandidateerror = function (evt) {
            if (pc !== currentPc) return;
            logError(
                "icecandidateerror code=" + (evt && evt.errorCode) +
                " text=" + (evt && evt.errorText) +
                " url=" + (evt && evt.url)
            );
        };

        pc.oniceconnectionstatechange = function () {
            if (pc !== currentPc) return;
            var iceState = pc.iceConnectionState;
            if (iceState === "disconnected") {
                logInfo("iceConnectionState=disconnected (waiting for recovery)");
                return;
            }
            logInfo("iceConnectionState=" + iceState);
            if (iceState === "failed" || iceState === "closed") {
                teardown("ice " + iceState);
            }
        };

        pc.onconnectionstatechange = function () {
            if (pc !== currentPc) return;
            var connState = pc.connectionState;
            if (connState === "disconnected") {
                logInfo("connectionState=disconnected (waiting for recovery)");
                return;
            }
            logInfo("connectionState=" + connState);
            if (connState === "failed" || connState === "closed") {
                teardown("peer connection " + connState);
            }
        };

        currentPc = pc;
        return pc;
    }

    function onChannelReady(dc, label) {
        channelOpenedAtMs = nowMs();
        if (connectStartMs != null) {
            phaseMetrics.connectMs = roundMs(channelOpenedAtMs - connectStartMs);
        }
        logInfo(
            label +
            " connectMs=" + phaseMetrics.connectMs +
            " gatherMs=" + phaseMetrics.gatherMs +
            " preferMyceliumV6=" + phaseMetrics.preferMyceliumV6 +
            " selected=[" + (phaseMetrics.selectedCandidate || "none") + "]"
        );
        setState("connected", currentRole, label);
        startHeartbeat(dc);
    }

    function attachDataChannel(pc, dc) {
        if (pc !== currentPc) return;
        currentDc = dc;
        logInfo("DataChannel attached: label=" + dc.label + ", readyState=" + dc.readyState);

        dc.onopen = function () {
            if (dc !== currentDc) return;
            onChannelReady(dc, "channel open");
        };

        dc.onclose = function () {
            if (dc !== currentDc) return;
            teardown("channel closed");
        };

        dc.onerror = function (evt) {
            if (dc !== currentDc) return;
            var detail = (evt && evt.error && evt.error.message) || (evt && evt.message) || "datachannel error";
            logError("DataChannel error: " + detail);
            teardown("channel error: " + detail);
        };

        dc.onmessage = function (evt) {
            if (dc !== currentDc) return;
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
                    teardown("pong send failed");
                }
                return;
            }
            if (text === PONG_FRAME) {
                return;
            }
            inbox.push(text);
            logInfo("rx: " + text.length + "B");
        };

        if (dc.readyState === "open") {
            onChannelReady(dc, "channel already open");
        }
    }

    // ── Public API ──

    async function createOffer(opts) {
        var preferMyceliumV6 = normalizePreferMycelium(opts);
        try {
            teardown(null);
            inbox = [];
            resetMetrics("initiator", preferMyceliumV6);
            setState("waiting", "initiator", "creating offer preferMyceliumV6=" + preferMyceliumV6);

            var pc = createPeerConnection();
            var dc = pc.createDataChannel(CHANNEL_LABEL, { ordered: true });
            attachDataChannel(pc, dc);

            var offer = await pc.createOffer();
            await pc.setLocalDescription(offer);
            await waitForIceGathering(pc, ICE_TIMEOUT_MS, preferMyceliumV6);

            if (pc !== currentPc || !pc.localDescription || !pc.localDescription.sdp) {
                throw new Error("Missing localDescription SDP after ICE gathering");
            }
            var encoded = encodeSignal("offer", pc.localDescription.sdp);
            logInfo(
                "Offer created (" + encoded.length + " chars, gatherMs=" + phaseMetrics.gatherMs +
                ", preferMyceliumV6=" + preferMyceliumV6 + ", senderId=" + SENDER_ID.slice(0, 8) + ")"
            );
            return encoded;
        } catch (e) {
            var msg = e && e.message ? e.message : String(e);
            logError("createOffer failed: " + msg);
            teardown("createOffer failed");
            throw e;
        }
    }

    async function acceptOffer(offerStr, opts) {
        var preferMyceliumV6 = normalizePreferMycelium(opts);
        try {
            var payload = decodeSignal(offerStr);
            if (payload.type !== "offer") {
                throw new Error("Expected offer payload, got " + payload.type);
            }
            if (payload.senderId === SENDER_ID) {
                throw new Error("Cannot accept our own offer");
            }

            teardown(null);
            inbox = [];
            resetMetrics("responder", preferMyceliumV6);
            connectStartMs = nowMs();
            setState(
                "waiting",
                "responder",
                "accepting offer from " + payload.senderId.slice(0, 8) + " preferMyceliumV6=" + preferMyceliumV6
            );

            var pc = createPeerConnection();
            pc.ondatachannel = function (evt) {
                if (pc !== currentPc) return;
                attachDataChannel(pc, evt.channel);
            };

            await pc.setRemoteDescription({ type: "offer", sdp: payload.sdp });
            var answer = await pc.createAnswer();
            await pc.setLocalDescription(answer);
            await waitForIceGathering(pc, ICE_TIMEOUT_MS, preferMyceliumV6);

            if (pc !== currentPc || !pc.localDescription || !pc.localDescription.sdp) {
                throw new Error("Missing localDescription SDP after ICE gathering");
            }
            var encoded = encodeSignal("answer", pc.localDescription.sdp);
            logInfo(
                "Answer created (" + encoded.length + " chars, gatherMs=" + phaseMetrics.gatherMs +
                ", preferMyceliumV6=" + preferMyceliumV6 + ", senderId=" + SENDER_ID.slice(0, 8) + ")"
            );
            return encoded;
        } catch (e) {
            var msg = e && e.message ? e.message : String(e);
            logError("acceptOffer failed: " + msg);
            teardown("acceptOffer failed");
            throw e;
        }
    }

    async function acceptAnswer(answerStr) {
        try {
            if (!currentPc || currentRole !== "initiator") {
                throw new Error("No pending offer to complete");
            }
            var payload = decodeSignal(answerStr);
            if (payload.type !== "answer") {
                throw new Error("Expected answer payload, got " + payload.type);
            }
            if (payload.senderId === SENDER_ID) {
                throw new Error("Cannot accept our own answer");
            }

            connectStartMs = nowMs();
            setState("waiting", "initiator", "accepting answer from " + payload.senderId.slice(0, 8));
            await currentPc.setRemoteDescription({ type: "answer", sdp: payload.sdp });
            logInfo("Remote answer accepted");
            return true;
        } catch (e) {
            var msg = e && e.message ? e.message : String(e);
            logError("acceptAnswer failed: " + msg);
            teardown("acceptAnswer failed");
            throw e;
        }
    }

    function sendMessage(text) {
        if (!currentDc || currentDc.readyState !== "open") {
            var err = "DataChannel is not open (state=" + (currentDc ? currentDc.readyState : "none") + ")";
            logError("sendMessage failed: " + err);
            throw new Error(err);
        }
        var payload = String(text == null ? "" : text);
        currentDc.send(payload);
        logInfo("tx: " + payload.length + "B bufferedAmount=" + currentDc.bufferedAmount);
        return true;
    }

    function pollMessages() {
        if (inbox.length === 0) return [];
        return inbox.splice(0, inbox.length);
    }

    function getStatus() {
        if (currentDc && currentDc.readyState === "open") {
            return { state: "connected", role: currentRole };
        }
        return { state: currentState, role: currentRole };
    }

    function getSenderId() {
        return SENDER_ID;
    }

    function getMetrics() {
        return {
            role: phaseMetrics.role,
            preferMyceliumV6: phaseMetrics.preferMyceliumV6,
            gatherMs: phaseMetrics.gatherMs,
            connectMs: phaseMetrics.connectMs,
            txMs: phaseMetrics.txMs,
            candidateCount: phaseMetrics.candidateCount,
            myceliumActive: phaseMetrics.myceliumActive,
            selectedCandidate: phaseMetrics.selectedCandidate,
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
            " txMs=" + phaseMetrics.txMs +
            " connectMs=" + phaseMetrics.connectMs +
            " gatherMs=" + phaseMetrics.gatherMs +
            " bufferedAmount=" + (currentDc ? currentDc.bufferedAmount : 0)
        );
    }

    function waitForDrain(timeoutMs) {
        var maxWait = typeof timeoutMs === "number" ? timeoutMs : 300;
        if (!currentDc || currentDc.readyState !== "open" || currentDc.bufferedAmount === 0) {
            return Promise.resolve(true);
        }
        var dc = currentDc;
        return new Promise(function (resolve) {
            var start = nowMs();
            var timer = setInterval(function () {
                if (dc !== currentDc || dc.readyState !== "open" || dc.bufferedAmount === 0) {
                    clearInterval(timer);
                    resolve(true);
                    return;
                }
                if (nowMs() - start >= maxWait) {
                    clearInterval(timer);
                    logInfo("waitForDrain timeout (" + maxWait + "ms) remaining bufferedAmount=" + dc.bufferedAmount);
                    resolve(false);
                }
            }, 15);
        });
    }

    function closeChannel() {
        teardown("manual close");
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
                    logInfo(label + " copied to clipboard");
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
        getMetrics: getMetrics,
        markTxStart: markTxStart,
        markTxDone: markTxDone,
        waitForDrain: waitForDrain,
        closeChannel: closeChannel,
    };

    logInfo("bridge ready (senderId=" + SENDER_ID.slice(0, 8) + ")");
})();
