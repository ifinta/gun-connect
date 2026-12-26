/**
 * qr_scanner_bridge.js — Offline camera-based QR code scanner bridge for Rust/WASM.
 *
 * Uses vendored zxing-wasm (reader build: zxing_reader.js + zxing_reader.wasm)
 * with zero external URLs or CDN dependencies.
 *
 * Exposes window.__qr_scanner_bridge with:
 *   scan()    — opens a full-screen camera overlay, decodes a QR code from a
 *               1:1 native-resolution central ROI, returns Promise<string>.
 *               Rejects with "cancelled" if the user closes/cancels.
 *   preload() — eagerly loads and initializes the zxing-wasm reader module.
 */
(function () {
    "use strict";

    // Capture script URL synchronously (this file is loaded via classic <script>).
    var SCRIPT_URL =
        (typeof document !== "undefined" &&
            document.currentScript &&
            document.currentScript.src) ||
        window.location.href;

    var READER_JS_URL = new URL("./zxing_reader.js", SCRIPT_URL).href;

    var CAMERA_CONSTRAINTS = {
        audio: false,
        video: {
            facingMode: { ideal: "environment" },
            width: { ideal: 1920, min: 1280 },
            height: { ideal: 1080, min: 720 },
        },
    };

    var FALLBACK_CAMERA_CONSTRAINTS = {
        audio: false,
        video: {
            facingMode: { ideal: "environment" },
            width: { ideal: 1920 },
            height: { ideal: 1080 },
        },
    };

    var READER_OPTIONS = {
        formats: ["QRCode"],
        tryHarder: true,
        tryRotate: true,
        tryInvert: true,
        maxNumberOfSymbols: 1,
    };

    var ROI_RATIO = 0.75;
    var FRAME_INTERVAL_MS = 80; // ~12.5 fps throttle

    var zxingMod = null;
    var initPromise = null;

    function locateWasm(path) {
        return new URL("./" + path, SCRIPT_URL).href;
    }

    function ensureZXing() {
        if (zxingMod) return Promise.resolve(zxingMod);
        if (initPromise) return initPromise;

        initPromise = import(READER_JS_URL)
            .then(function (mod) {
                return Promise.resolve(
                    mod.prepareZXingModule({
                        overrides: { locateFile: locateWasm },
                        fireImmediately: true,
                    })
                ).then(function () {
                    zxingMod = mod;
                    return mod;
                });
            })
            .catch(function (err) {
                initPromise = null;
                throw err;
            });

        return initPromise;
    }

    /**
     * preload() → Promise<void>
     *
     * Warms up zxing_reader.js and zxing_reader.wasm ahead of scan().
     */
    function preload() {
        return ensureZXing().then(function () {
            return undefined;
        });
    }

    function getTrackCapabilities(track) {
        if (!track || typeof track.getCapabilities !== "function") {
            return null;
        }
        try {
            return track.getCapabilities() || null;
        } catch (_) {
            return null;
        }
    }

    function supportsContinuousFocus(caps) {
        return Boolean(
            caps &&
                Array.isArray(caps.focusMode) &&
                caps.focusMode.indexOf("continuous") !== -1
        );
    }

    function applyContinuousFocus(track, caps) {
        if (!track || typeof track.applyConstraints !== "function") return;
        if (!supportsContinuousFocus(caps)) return;
        try {
            var p = track.applyConstraints({
                advanced: [{ focusMode: "continuous" }],
            });
            if (p && typeof p.catch === "function") {
                p.catch(function () {});
            }
        } catch (_) {}
    }

    function openCameraStream() {
        if (
            !navigator.mediaDevices ||
            typeof navigator.mediaDevices.getUserMedia !== "function"
        ) {
            return Promise.reject(new Error("Camera API unavailable"));
        }
        return navigator.mediaDevices
            .getUserMedia(CAMERA_CONSTRAINTS)
            .catch(function (err) {
                if (
                    err &&
                    (err.name === "OverconstrainedError" ||
                        err.name === "ConstraintNotSatisfiedError")
                ) {
                    return navigator.mediaDevices.getUserMedia(
                        FALLBACK_CAMERA_CONSTRAINTS
                    );
                }
                throw err;
            });
    }

    function buildOverlay() {
        var overlay = document.createElement("div");
        overlay.style.cssText =
            "position:fixed;inset:0;background:#000;z-index:9999;" +
            "display:flex;align-items:center;justify-content:center;" +
            "overflow:hidden;touch-action:manipulation;font-family:sans-serif;";

        var video = document.createElement("video");
        video.setAttribute("playsinline", "");
        video.setAttribute("autoplay", "");
        video.setAttribute("muted", "");
        video.muted = true;
        video.style.cssText =
            "width:100%;height:100%;object-fit:cover;display:block;cursor:pointer;";

        // Centered square viewfinder guide aligned with the 75% central ROI crop.
        var guide = document.createElement("div");
        guide.style.cssText =
            "position:fixed;top:50%;left:50%;" +
            "transform:translate(-50%,-50%);" +
            "width:75vmin;height:75vmin;max-width:75vw;max-height:75vh;" +
            "box-sizing:border-box;border:2px solid rgba(255,255,255,0.85);" +
            "border-radius:16px;pointer-events:none;z-index:9999;" +
            "box-shadow:0 0 0 9999px rgba(0,0,0,0.45);";

        var hint = document.createElement("div");
        hint.textContent = "Point camera at QR code";
        hint.style.cssText =
            "position:fixed;left:50%;bottom:max(28px,env(safe-area-inset-bottom,20px));" +
            "transform:translateX(-50%);color:#fff;background:rgba(0,0,0,0.55);" +
            "padding:8px 16px;border-radius:999px;font-size:0.9rem;" +
            "white-space:nowrap;pointer-events:none;z-index:10000;";

        var torchBtn = document.createElement("button");
        torchBtn.type = "button";
        torchBtn.setAttribute("aria-label", "Toggle flashlight");
        torchBtn.textContent = "\u26A1";
        torchBtn.style.cssText =
            "display:none;position:fixed;" +
            "top:max(16px,env(safe-area-inset-top,16px));left:16px;" +
            "font-size:1.4rem;background:rgba(255,255,255,0.22);color:#fff;" +
            "border:1px solid rgba(255,255,255,0.35);border-radius:50%;" +
            "width:48px;height:48px;cursor:pointer;z-index:10000;";

        var cancelBtn = document.createElement("button");
        cancelBtn.type = "button";
        cancelBtn.setAttribute("aria-label", "Cancel QR scan");
        cancelBtn.textContent = "\u2715";
        cancelBtn.style.cssText =
            "position:fixed;" +
            "top:max(16px,env(safe-area-inset-top,16px));right:16px;" +
            "font-size:1.8rem;line-height:1;background:rgba(255,255,255,0.25);" +
            "color:#fff;border:none;border-radius:50%;width:48px;height:48px;" +
            "cursor:pointer;z-index:10000;";

        overlay.appendChild(video);
        overlay.appendChild(guide);
        overlay.appendChild(hint);
        overlay.appendChild(torchBtn);
        overlay.appendChild(cancelBtn);

        return {
            overlay: overlay,
            video: video,
            hint: hint,
            torchBtn: torchBtn,
            cancelBtn: cancelBtn,
        };
    }

    /**
     * scan() → Promise<string>
     *
     * Opens a full-screen camera overlay with a central square ROI guide,
     * decodes QR codes with zxing-wasm at 1:1 native camera resolution, and
     * resolves with the first valid QR code text. Rejects with "cancelled"
     * when the user taps ✕ (or presses Escape).
     */
    async function scan() {
        var mod = await ensureZXing();

        var ui = buildOverlay();
        var overlay = ui.overlay;
        var video = ui.video;
        var hint = ui.hint;
        var torchBtn = ui.torchBtn;
        var cancelBtn = ui.cancelBtn;

        document.body.appendChild(overlay);

        var stream = null;
        var videoTrack = null;
        var trackCaps = null;
        var torchOn = false;
        var rafId = null;
        var settled = false;
        var decoding = false;
        var lastCaptureMs = 0;

        var canvas = document.createElement("canvas");
        var ctx = canvas.getContext("2d", { willReadFrequently: true });

        function cleanup() {
            if (rafId !== null) {
                cancelAnimationFrame(rafId);
                rafId = null;
            }
            if (stream) {
                try {
                    stream.getTracks().forEach(function (track) {
                        try {
                            track.stop();
                        } catch (_) {}
                    });
                } catch (_) {}
                stream = null;
            }
            videoTrack = null;
            try {
                video.pause();
            } catch (_) {}
            try {
                video.srcObject = null;
            } catch (_) {}
            document.removeEventListener("keydown", onKeyDown);
            if (overlay.parentNode) {
                overlay.parentNode.removeChild(overlay);
            }
        }

        function onKeyDown() {}

        return new Promise(function (resolve, reject) {
            function finishResolve(text) {
                if (settled) return;
                settled = true;
                cleanup();
                resolve(text);
            }

            function finishReject(reason) {
                if (settled) return;
                settled = true;
                cleanup();
                reject(reason);
            }

            onKeyDown = function (evt) {
                if (evt && evt.key === "Escape") {
                    finishReject("cancelled");
                }
            };
            document.addEventListener("keydown", onKeyDown);

            cancelBtn.onclick = function () {
                finishReject("cancelled");
            };

            video.onclick = function () {
                if (videoTrack && supportsContinuousFocus(trackCaps)) {
                    applyContinuousFocus(videoTrack, trackCaps);
                    hint.textContent = "Refocusing\u2026";
                    setTimeout(function () {
                        if (!settled) {
                            hint.textContent = "Point camera at QR code";
                        }
                    }, 900);
                }
            };

            torchBtn.onclick = function () {
                if (!videoTrack || !trackCaps || !trackCaps.torch) return;
                var nextTorch = !torchOn;
                try {
                    var p = videoTrack.applyConstraints({
                        advanced: [{ torch: nextTorch }],
                    });
                    torchOn = nextTorch;
                    torchBtn.style.background = torchOn
                        ? "rgba(255,215,0,0.85)"
                        : "rgba(255,255,255,0.22)";
                    torchBtn.style.color = torchOn ? "#111" : "#fff";
                    if (p && typeof p.catch === "function") {
                        p.catch(function () {
                            torchOn = !nextTorch;
                            torchBtn.style.background = torchOn
                                ? "rgba(255,215,0,0.85)"
                                : "rgba(255,255,255,0.22)";
                            torchBtn.style.color = torchOn ? "#111" : "#fff";
                        });
                    }
                } catch (_) {}
            };

            function tick(now) {
                if (settled) return;
                rafId = requestAnimationFrame(tick);

                if (decoding) return;
                if (now - lastCaptureMs < FRAME_INTERVAL_MS) return;

                var vw = video.videoWidth;
                var vh = video.videoHeight;
                if (!vw || !vh || video.readyState < 2 || !ctx) return;

                var roiSize = Math.floor(Math.min(vw, vh) * ROI_RATIO);
                if (roiSize <= 0) return;

                var sx = Math.floor((vw - roiSize) / 2);
                var sy = Math.floor((vh - roiSize) / 2);

                if (canvas.width !== roiSize || canvas.height !== roiSize) {
                    canvas.width = roiSize;
                    canvas.height = roiSize;
                }

                // Crop central square ROI at native 1:1 camera pixel resolution.
                ctx.drawImage(
                    video,
                    sx,
                    sy,
                    roiSize,
                    roiSize,
                    0,
                    0,
                    roiSize,
                    roiSize
                );

                var imageData;
                try {
                    imageData = ctx.getImageData(0, 0, roiSize, roiSize);
                } catch (_) {
                    return;
                }

                lastCaptureMs = now;
                decoding = true;

                mod.readBarcodesFromImageData(imageData, READER_OPTIONS)
                    .then(function (results) {
                        if (settled) return;
                        if (Array.isArray(results)) {
                            for (var i = 0; i < results.length; i++) {
                                var r = results[i];
                                if (r && r.isValid && r.text) {
                                    finishResolve(r.text);
                                    return;
                                }
                            }
                        }
                    })
                    .catch(function () {
                        // Ignore transient decode errors and keep scanning.
                    })
                    .then(function () {
                        decoding = false;
                    });
            }

            openCameraStream()
                .then(function (mediaStream) {
                    if (settled) {
                        mediaStream.getTracks().forEach(function (t) {
                            try {
                                t.stop();
                            } catch (_) {}
                        });
                        return;
                    }

                    stream = mediaStream;
                    var tracks = mediaStream.getVideoTracks();
                    videoTrack = tracks && tracks.length > 0 ? tracks[0] : null;
                    trackCaps = getTrackCapabilities(videoTrack);

                    if (videoTrack) {
                        applyContinuousFocus(videoTrack, trackCaps);
                    }
                    if (trackCaps && trackCaps.torch) {
                        torchBtn.style.display = "block";
                    }
                    if (supportsContinuousFocus(trackCaps)) {
                        hint.textContent = "Point camera at QR code \u2022 tap to refocus";
                    }

                    video.srcObject = mediaStream;
                    return video.play().then(function () {
                        if (!settled) {
                            rafId = requestAnimationFrame(tick);
                        }
                    });
                })
                .catch(function (err) {
                    var msg = (err && (err.message || err.name)) || String(err);
                    finishReject("Camera error: " + msg);
                });
        });
    }

    window.__qr_scanner_bridge = {
        scan: scan,
        preload: preload,
    };
})();
