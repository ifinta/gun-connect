/**
 * gun_bridge.js — Thin JS bridge between GUN.js and Rust/WASM.
 *
 * Exposes window.__gun_bridge with simple functions that Rust calls
 * via js_sys::eval / js_sys::Function / wasm_bindgen.
 *
 * GUN must be loaded before this script (via <script src="https://cdn.jsdelivr.net/npm/gun/gun.js">).
 */
(function () {
    "use strict";

    // The single GUN instance (created by gun_bridge_init)
    let _gun = null;

    // Active .on() subscriptions keyed by numeric ID
    const _subscriptions = {};
    let _nextSubId = 1;

    /**
     * Initialise the GUN instance with the given peer URLs.
     * @param {string} peersJson - JSON array of peer URLs, e.g. '["https://gun-manhattan.herokuapp.com/gun"]'
     */
    function init(peersJson) {
        console.log("[gun_bridge.init] peersJson=", peersJson);
        if (_gun) {
            console.log("[gun_bridge.init] Already initialised, adding any new peers");
            const peers = JSON.parse(peersJson || "[]");
            if (peers.length > 0) {
                _gun.opt({ peers: peers });
                console.log("[gun_bridge.init] Added peers to existing instance:", peers);
            }
            return;
        }
        const peers = JSON.parse(peersJson || "[]");
        console.log("[gun_bridge.init] Creating GUN instance with peers:", peers);
        _gun = Gun({ peers: peers });
        console.log("[gun_bridge.init] GUN instance created:", _gun ? "ok" : "null");
    }

    /**
     * Navigate a GUN chain along a path.
     * @param {string[]} path - Array of keys
     * @returns {GunInstance} - The chained reference
     */
    function _ref(path) {
        console.log("[gun_bridge._ref] Navigating path:", path);
        let ref = _gun;
        for (const key of path) {
            ref = ref.get(key);
        }
        return ref;
    }

    /**
     * gun.get(path).once(cb) — read once.
     * Returns a Promise that resolves to JSON string of the value (or "null").
     * @param {string} pathJson - JSON array of keys, e.g. '["users","alice","name"]'
     * @returns {Promise<string>} - JSON-encoded value
     */
    function get(pathJson) {
        console.log("[gun_bridge.get] pathJson=", pathJson);
        return new Promise(function (resolve) {
            const path = JSON.parse(pathJson);
            console.log("[gun_bridge.get] Parsed path:", path);
            _ref(path).once(function (data) {
                var result = JSON.stringify(data === undefined ? null : data);
                console.log("[gun_bridge.get] .once() data:", result);
                resolve(result);
            });
            // Safety timeout — if GUN finds nothing it may never call back
            setTimeout(function () {
                console.log("[gun_bridge.get] Safety timeout fired for path:", pathJson);
                resolve("null");
            }, 3000);
        });
    }

    /**
     * gun.get(path).put(value) — write/update.
     * @param {string} pathJson - JSON array of keys
     * @param {string} valueJson - JSON-encoded value to write
     * @returns {Promise<string>} - "ok" or error string
     */
    function put(pathJson, valueJson) {
        console.log("[gun_bridge.put] pathJson=", pathJson, "valueJson=", valueJson);
        return new Promise(function (resolve) {
            const path = JSON.parse(pathJson);
            const value = JSON.parse(valueJson);
            console.log("[gun_bridge.put] Parsed path:", path, "value:", value);
            _ref(path).put(value, function (ack) {
                console.log("[gun_bridge.put] ack:", ack);
                if (ack.err) {
                    console.log("[gun_bridge.put] ERROR:", ack.err);
                    resolve("err:" + ack.err);
                } else {
                    console.log("[gun_bridge.put] Success");
                    resolve("ok");
                }
            });
            // Safety timeout for the ack
            setTimeout(function () {
                console.log("[gun_bridge.put] Safety timeout fired");
                resolve("ok");
            }, 5000);
        });
    }

    /**
     * gun.get(path).on(cb) — subscribe to real-time changes.
     * The Rust side passes a callback ID; JS stores the subscription
     * and writes incoming data into a queue that Rust can poll.
     * @param {string} pathJson - JSON array of keys
     * @returns {number} subscription ID
     */
    function on(pathJson) {
        console.log("[gun_bridge.on] pathJson=", pathJson);
        const path = JSON.parse(pathJson);
        const subId = _nextSubId++;
        const queue = [];
        _subscriptions[subId] = { queue: queue, ref: null };

        const gunRef = _ref(path);
        _subscriptions[subId].ref = gunRef;

        gunRef.on(function (data, key) {
            console.log("[gun_bridge.on] subId=", subId, "data:", data, "key:", key);
            queue.push(JSON.stringify({ data: data === undefined ? null : data, key: key }));
        });

        console.log("[gun_bridge.on] Subscribed, subId=", subId);
        return subId;
    }

    /**
     * Poll queued updates for a given subscription.
     * Returns a JSON array of {data, key} objects, or "[]" if nothing new.
     * @param {number} subId
     * @returns {string} JSON array
     */
    function poll(subId) {
        const sub = _subscriptions[subId];
        if (!sub) {
            console.log("[gun_bridge.poll] No subscription for subId=", subId);
            return "[]";
        }
        const items = sub.queue.splice(0);
        if (items.length > 0) {
            console.log("[gun_bridge.poll] subId=", subId, "items count:", items.length);
        }
        return "[" + items.join(",") + "]";
    }

    /**
     * gun.get(path).off() — unsubscribe.
     * @param {number} subId
     */
    function off(subId) {
        console.log("[gun_bridge.off] subId=", subId);
        const sub = _subscriptions[subId];
        if (sub && sub.ref) {
            sub.ref.off();
            console.log("[gun_bridge.off] Unsubscribed");
        }
        delete _subscriptions[subId];
    }

    /**
     * gun.get(path).put(SEA.sign(value, pair)) — write with SEA signature.
     * Signs the value with the provided SEA key pair before storing.
     * @param {string} pathJson - JSON array of keys
     * @param {string} valueJson - JSON-encoded value to write
     * @param {string} pairJson - JSON SEA key pair { pub, priv, epub, epriv }
     * @returns {Promise<string>} - "ok" or error string
     */
    async function putSigned(pathJson, valueJson, pairJson) {
        console.log("[gun_bridge.putSigned] pathJson=", pathJson, "valueJson=", valueJson);
        var path = JSON.parse(pathJson);
        var value = JSON.parse(valueJson);
        var pair = JSON.parse(pairJson);
        console.log("[gun_bridge.putSigned] Signing value with SEA...");
        var signed = await Gun.SEA.sign(value, pair);
        console.log("[gun_bridge.putSigned] SEA.sign result:", signed);
        if (signed === undefined) {
            console.log("[gun_bridge.putSigned] ERROR: SEA sign failed");
            return "err:SEA sign failed";
        }
        return new Promise(function (resolve) {
            console.log("[gun_bridge.putSigned] Putting signed value at path:", path);
            _ref(path).put(signed, function (ack) {
                console.log("[gun_bridge.putSigned] ack:", ack);
                if (ack.err) {
                    console.log("[gun_bridge.putSigned] ERROR:", ack.err);
                    resolve("err:" + ack.err);
                } else {
                    console.log("[gun_bridge.putSigned] Success");
                    resolve("ok");
                }
            });
            setTimeout(function () {
                console.log("[gun_bridge.putSigned] Safety timeout fired");
                resolve("ok");
            }, 5000);
        });
    }

    /**
     * Dump the full local GUN graph, attempting to unwrap SEA-signed values
     * and decrypt SEA-encrypted values using the provided key pair.
     *
     * For each string value in the graph:
     *   - If it starts with "SEA": extract the "m" (message) field (signed data).
     *   - Otherwise: try Gun.SEA.decrypt(value, pair); on failure keep original.
     *
     * @param {string|null} pairJson - JSON SEA key pair, or null/empty if none
     * @returns {Promise<string>} - Pretty-printed JSON of the processed graph
     */
    async function dump(pairJson) {
        console.log("[gun_bridge.dump] starting, hasPair=", !!pairJson);
        if (!_gun) {
            console.log("[gun_bridge.dump] ERROR: GUN not initialised");
            return JSON.stringify({ error: "GUN not initialised" });
        }

        var pair = null;
        if (pairJson) {
            try { pair = JSON.parse(pairJson); } catch (e) { pair = null; }
        }

        var graph = _gun._.graph || {};
        var result = {};

        for (var soul in graph) {
            if (!graph.hasOwnProperty(soul)) continue;
            var node = graph[soul];
            var cleaned = {};
            for (var key in node) {
                if (!node.hasOwnProperty(key)) continue;
                if (key === "_") continue; // skip GUN metadata
                var val = node[key];
                if (typeof val === "string" && val.indexOf("SEA") === 0) {
                    // SEA-signed envelope: SEA{"m":"...","s":"..."}
                    try {
                        var seaJson = val.substring(3);
                        var parsed = JSON.parse(seaJson);
                        if (parsed && parsed.m !== undefined) {
                            cleaned[key] = { _sea_signed: true, value: parsed.m };
                        } else {
                            cleaned[key] = val;
                        }
                    } catch (e) {
                        cleaned[key] = val;
                    }
                } else if (typeof val === "string" && pair) {
                    // Try to decrypt with the user's key pair
                    try {
                        var dec = await Gun.SEA.decrypt(val, pair);
                        if (dec !== undefined) {
                            cleaned[key] = { _sea_decrypted: true, value: dec };
                        } else {
                            cleaned[key] = val;
                        }
                    } catch (e) {
                        cleaned[key] = val;
                    }
                } else {
                    cleaned[key] = val;
                }
            }
            result[soul] = cleaned;
        }

        var json = JSON.stringify(result, null, 2);
        console.log("[gun_bridge.dump] done, size=", json.length);
        return json;
    }

    /**
     * Add a peer to the live GUN instance.
     * @param {string} peerUrl - The peer relay URL to connect to
     */
    function addPeer(peerUrl) {
        console.log("[gun_bridge.addPeer] peerUrl=", peerUrl);
        if (!_gun) {
            console.log("[gun_bridge.addPeer] ERROR: GUN not initialised");
            return;
        }
        _gun.opt({ peers: [peerUrl] });
        console.log("[gun_bridge.addPeer] Peer added:", peerUrl);
    }

    /**
     * Check if a GUN relay is reachable by attempting a fetch to its URL.
     * GUN relays serve a short HTML page on HTTP GET, so a successful
     * fetch (any 2xx) means the relay is up.
     * @param {string} relayUrl - The relay URL, e.g. "https://gun-relay.example.com/gun"
     * @param {number} timeoutMs - Timeout in milliseconds (default 5000)
     * @returns {Promise<string>} - JSON: {"ok":true} or {"ok":false,"error":"..."}
     */
    async function checkRelay(relayUrl, timeoutMs) {
        timeoutMs = timeoutMs || 5000;
        console.log("[gun_bridge.checkRelay] url=", relayUrl, "timeout=", timeoutMs);
        try {
            var controller = new AbortController();
            var timer = setTimeout(function () { controller.abort(); }, timeoutMs);
            var resp = await fetch(relayUrl, {
                method: "GET",
                mode: "no-cors",
                signal: controller.signal,
            });
            clearTimeout(timer);
            // mode: "no-cors" gives opaque response (status=0, type="opaque") if CORS
            // blocks. That still proves the server is reachable.
            console.log("[gun_bridge.checkRelay] response type=", resp.type, "status=", resp.status);
            return JSON.stringify({ ok: true });
        } catch (e) {
            console.log("[gun_bridge.checkRelay] ERROR:", e.message || e);
            return JSON.stringify({ ok: false, error: String(e.message || e) });
        }
    }

    /**
     * Merge a source node into a target node map using GunDB HAM state timestamps
     * when present so newer field writes always win.
     * @param {Object} targetGraph - Mutable destination graph map
     * @param {string} soul - Node soul identifier
     * @param {Object} node - Incoming GunDB node
     * @returns {boolean} - True if any field in targetGraph was added or updated
     */
    function _mergeNodeIntoMap(targetGraph, soul, node) {
        if (!node || typeof node !== "object") return false;
        var existing = targetGraph[soul];
        if (!existing || typeof existing !== "object") {
            targetGraph[soul] = JSON.parse(JSON.stringify(node));
            return true;
        }
        var inStates = (node._ && node._[">"]) || {};
        var exStates = (existing._ && existing._[">"]) || {};
        var changed = false;
        for (var key in node) {
            if (!node.hasOwnProperty(key) || key === "_") continue;
            var inState = typeof inStates[key] === "number" ? inStates[key] : -1;
            var exState = typeof exStates[key] === "number" ? exStates[key] : -1;
            if (!existing.hasOwnProperty(key) || inState > exState || (inState === -1 && exState === -1 && JSON.stringify(existing[key]) !== JSON.stringify(node[key]))) {
                existing[key] = node[key];
                if (!existing._ || typeof existing._ !== "object") {
                    existing._ = { "#": soul, ">": {} };
                }
                if (!existing._[">"] || typeof existing._[">"] !== "object") {
                    existing._[">"] = {};
                }
                if (inState >= 0) {
                    existing._[">"][key] = inState;
                }
                changed = true;
            }
        }
        return changed;
    }

    /**
     * Read all persisted GunDB nodes from localStorage (using Gun's prefix).
     * @returns {Object} - Graph object keyed by soul
     */
    function _readPersistedGunGraph() {
        var merged = {};
        if (typeof localStorage === "undefined") return merged;
        var prefixes = [];
        var optFile = _gun && _gun._ && _gun._.opt && _gun._.opt.file;
        if (typeof optFile === "string" && optFile) {
            prefixes.push(optFile);
        }
        if (prefixes.indexOf("gun/") === -1) {
            prefixes.push("gun/");
        }
        for (var i = 0; i < prefixes.length; i++) {
            try {
                var raw = localStorage.getItem(prefixes[i]);
                if (!raw) continue;
                var parsed = JSON.parse(raw);
                if (!parsed || typeof parsed !== "object") continue;
                for (var soul in parsed) {
                    if (!parsed.hasOwnProperty(soul)) continue;
                    _mergeNodeIntoMap(merged, soul, parsed[soul]);
                }
            } catch (e) {
                console.log("[gun_bridge._readPersistedGunGraph] parse skipped for", prefixes[i], e.message || e);
            }
        }
        return merged;
    }

    /**
     * Ensure a local offline Gun instance exists when importing/exporting without a relay.
     * @returns {GunInstance|null}
     */
    function _ensureGun() {
        if (!_gun && typeof Gun === "function") {
            _gun = Gun({ peers: [] });
        }
        return _gun;
    }

    /**
     * Export the full local GunDB graph (persisted localStorage merged with in-memory graph),
     * preserving Gun `_` CRDT state metadata and SEA signatures.
     * @returns {Promise<{graph: Object, nodeCount: number}>}
     */
    async function exportGunGraph() {
        var merged = _readPersistedGunGraph();
        if (_gun && _gun._ && _gun._.graph) {
            var memGraph = _gun._.graph;
            for (var soul in memGraph) {
                if (!memGraph.hasOwnProperty(soul)) continue;
                _mergeNodeIntoMap(merged, soul, memGraph[soul]);
            }
        }
        var nodeCount = Object.keys(merged).length;
        console.log("[gun_bridge.exportGunGraph] exported nodes=", nodeCount);
        return { graph: merged, nodeCount: nodeCount };
    }

    /**
     * Import an incoming GunDB graph payload into the local Gun instance so
     * GunDB's HAM CRDT timestamps and SEA signatures reconcile automatically.
     * @param {Object|string} graphPayload - Either `{ graph: { [soul]: node } }` or `{ [soul]: node }`
     * @returns {Promise<number>} - Number of new or updated nodes merged
     */
    async function importGunGraph(graphPayload) {
        if (!graphPayload) return 0;
        var payload = graphPayload;
        if (typeof payload === "string") {
            payload = JSON.parse(payload);
        }
        var incoming = (payload && typeof payload === "object" && payload.graph && typeof payload.graph === "object")
            ? payload.graph
            : payload;
        if (!incoming || typeof incoming !== "object") return 0;

        var gun = _ensureGun();
        if (!gun) {
            console.log("[gun_bridge.importGunGraph] ERROR: Gun not loaded");
            return 0;
        }

        // Snapshot current graph to measure how many souls actually advance/insert
        var baseline = _readPersistedGunGraph();
        if (gun._ && gun._.graph) {
            for (var bs in gun._.graph) {
                if (!gun._.graph.hasOwnProperty(bs)) continue;
                _mergeNodeIntoMap(baseline, bs, gun._.graph[bs]);
            }
        }

        var crdtPut = {};
        var plainPut = [];
        var mergedCount = 0;

        for (var soul in incoming) {
            if (!incoming.hasOwnProperty(soul)) continue;
            var node = incoming[soul];
            if (!node || typeof node !== "object") continue;

            if (_mergeNodeIntoMap(baseline, soul, node)) {
                mergedCount += 1;
            }

            if (node._ && typeof node._ === "object" && node._[">"]) {
                // Ensure soul reference matches key so Gun CRDT + SEA verification match cleanly
                var copy = JSON.parse(JSON.stringify(node));
                if (!copy._["#"]) copy._["#"] = soul;
                crdtPut[soul] = copy;
            } else {
                var fields = {};
                for (var fk in node) {
                    if (!node.hasOwnProperty(fk) || fk === "_") continue;
                    fields[fk] = node[fk];
                }
                plainPut.push({ soul: soul, fields: fields });
            }
        }

        var crdtSouls = Object.keys(crdtPut);
        if (crdtSouls.length > 0) {
            // Ingest through Gun's CRDT pipeline so HAM state timestamps and SEA signatures reconcile
            if (gun._ && gun._.root && typeof gun._.root.on === "function") {
                gun._.root.on("in", { put: crdtPut });
            } else if (typeof gun.on === "function") {
                gun.on("in", { put: crdtPut });
            } else {
                for (var ci = 0; ci < crdtSouls.length; ci++) {
                    var cs = crdtSouls[ci];
                    gun.get(cs).put(crdtPut[cs]);
                }
            }
        }

        for (var pi = 0; pi < plainPut.length; pi++) {
            gun.get(plainPut[pi].soul).put(plainPut[pi].fields);
        }

        // Persist reconciled graph to localStorage immediately when available
        if (typeof localStorage !== "undefined" && (crdtSouls.length > 0 || plainPut.length > 0)) {
            try {
                var storeKey = (gun._ && gun._.opt && gun._.opt.file) || "gun/";
                localStorage.setItem(storeKey, JSON.stringify(baseline));
            } catch (e) {
                console.log("[gun_bridge.importGunGraph] localStorage persist warning:", e.message || e);
            }
        }

        console.log("[gun_bridge.importGunGraph] merged=", mergedCount, "crdt=", crdtSouls.length, "plain=", plainPut.length);
        return mergedCount;
    }

    // Expose on window
    window.__gun_bridge = {
        init: init,
        addPeer: addPeer,
        get: get,
        put: put,
        putSigned: putSigned,
        on: on,
        poll: poll,
        off: off,
        dump: dump,
        checkRelay: checkRelay,
        exportGunGraph: exportGunGraph,
        importGunGraph: importGunGraph,
    };
})();
