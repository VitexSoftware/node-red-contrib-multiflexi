'use strict';

/**
 * Sync MultiFlexi subgraph from Node-RED to MultiFlexi POST /flow/.
 *
 * Node-RED is the visual editor; MultiFlexi eventor executes the stored graph.
 * Sync runs after flows start (Deploy) and via admin POST /multiflexi/flow/sync.
 */

var http = require('http');
var https = require('https');
var { URL } = require('url');
var { buildAuthHeader } = require('./postJob');
var { resolveServer } = require('./connection');

var EXECUTABLE = {
    'multiflexi-event': true,
    'multiflexi-runtemplate': true,
    'multiflexi-map': true,
    'multiflexi-artifact': true,
    'multiflexi-company': true,
    'multiflexi-application': true,
    'multiflexi-credential': true,
    'switch': true,
    'delay': true,
    'link in': true,
    'link out': true,
    'catch': true,
};

var IGNORABLE = {
    tab: true,
    subflow: true,
    comment: true,
    junction: true,
    group: true,
    status: true,
    debug: true,
    complete: true,
};

function apiRequest(server, method, pathSuffix, body) {
    return new Promise(function (resolve, reject) {
        var base = (server.baseUrl || '').replace(/\/+$/, '');
        var target;
        try {
            target = new URL(base + pathSuffix);
        } catch (e) {
            return reject(e);
        }

        var transport = target.protocol === 'https:' ? https : http;
        var payload = body ? JSON.stringify(body) : null;
        var authHeader = buildAuthHeader(server.credentials || {});
        var headers = { Accept: 'application/json' };
        if (payload) {
            headers['Content-Type'] = 'application/json';
            headers['Content-Length'] = Buffer.byteLength(payload);
        }
        if (authHeader) {
            headers.Authorization = authHeader;
        }

        var req = transport.request({
            method: method,
            hostname: target.hostname,
            port: target.port || (target.protocol === 'https:' ? 443 : 80),
            path: target.pathname + target.search,
            headers: headers,
        }, function (res) {
            var data = '';
            res.on('data', function (chunk) { data += chunk; });
            res.on('end', function () {
                var parsed = data;
                try { parsed = JSON.parse(data); } catch (e) { /* keep */ }
                if (res.statusCode >= 200 && res.statusCode < 300) {
                    resolve(parsed);
                } else {
                    reject(new Error('HTTP ' + res.statusCode + ': ' + JSON.stringify(parsed)));
                }
            });
        });
        req.on('error', reject);
        if (payload) { req.write(payload); }
        req.end();
    });
}

/**
 * Build Deploy payloads keyed by Node-RED tab id (z).
 *
 * @param {object} RED
 * @returns {Array<object>}
 */
function buildDeployPayloads(RED) {
    var byTab = {};
    var tabs = {};

    if (typeof RED.nodes.eachNode !== 'function') {
        return [];
    }

    RED.nodes.eachNode(function (n) {
        if (!n || !n.id) { return; }
        if (n.type === 'tab') {
            tabs[n.id] = n;
            byTab[n.id] = byTab[n.id] || { tab: n, nodes: [], wires: [] };
            byTab[n.id].tab = n;
            return;
        }
        var z = n.z;
        if (!z) { return; }
        byTab[z] = byTab[z] || {
            tab: tabs[z] || { id: z, label: z },
            nodes: [],
            wires: [],
        };

        if (IGNORABLE[n.type] || !EXECUTABLE[n.type]) {
            return;
        }

        var config = {};
        Object.keys(n).forEach(function (key) {
            if (key.charAt(0) === '_' || key === 'credentials') { return; }
            if (['id', 'type', 'name', 'x', 'y', 'z', 'wires'].indexOf(key) !== -1) { return; }
            config[key] = n[key];
        });

        // Normalise map env mapping key for the PHP interpreter.
        if (n.type === 'multiflexi-map' && config.envMapping && !config.env_mapping) {
            try {
                config.env_mapping = typeof config.envMapping === 'string'
                    ? JSON.parse(config.envMapping)
                    : config.envMapping;
            } catch (e) {
                config.env_mapping = {};
            }
        }

        byTab[z].nodes.push({
            id: n.id,
            type: n.type,
            name: n.name || '',
            x: n.x,
            y: n.y,
            config: config,
        });

        var outs = n.wires || [];
        for (var port = 0; port < outs.length; port++) {
            (outs[port] || []).forEach(function (toId) {
                byTab[z].wires.push({
                    from: n.id,
                    from_port: port,
                    to: toId,
                    to_port: 0,
                });
            });
        }
    });

    return Object.keys(byTab).map(function (tabId) {
        var pack = byTab[tabId];
        if (!pack.nodes.length) { return null; }
        var label = (pack.tab && (pack.tab.label || pack.tab.name)) || tabId;
        return {
            nodered_tab_id: tabId,
            name: label,
            enabled: true,
            nodes: pack.nodes,
            wires: pack.wires,
        };
    }).filter(Boolean);
}

function syncAll(RED, log) {
    var server = resolveServer(null);
    if (!server || !server.baseUrl) {
        if (log) {
            log.warn('[multiflexi] Flow sync skipped: set MULTIFLEXI_URL + MULTIFLEXI_API_TOKEN');
        }
        return Promise.resolve({ skipped: true, reason: 'no connection' });
    }

    var packs = buildDeployPayloads(RED);
    if (!packs.length) {
        return Promise.resolve({ synced: 0, flows: [] });
    }

    var results = [];
    var chain = Promise.resolve();
    packs.forEach(function (body) {
        chain = chain.then(function () {
            return apiRequest(server, 'POST', '/flow/', body).then(function (res) {
                var id = (res && (res.id || (res.data && res.data.id))) || '?';
                if (log) {
                    log.info('[multiflexi] Synced flow "' + body.name + '" → id ' + id);
                }
                results.push({ name: body.name, id: id, nodered_tab_id: body.nodered_tab_id });
            });
        });
    });

    return chain.then(function () {
        return { synced: results.length, flows: results };
    });
}

/**
 * @param {object} RED
 */
function register(RED) {
    var syncing = false;
    var pending = false;

    function runSync(reason) {
        if (syncing) {
            pending = true;
            return;
        }
        syncing = true;
        syncAll(RED, RED.log).catch(function (err) {
            RED.log.error('[multiflexi] Flow sync (' + reason + ') failed: ' + err.message);
        }).then(function () {
            syncing = false;
            if (pending) {
                pending = false;
                runSync('queued');
            }
        });
    }

    // After every Deploy that (re)starts flows, persist the executable subgraph.
    RED.events.on('flows:started', function () {
        runSync('flows:started');
    });

    RED.httpAdmin.post(
        '/multiflexi/flow/sync',
        RED.auth.needsPermission('multiflexi.write'),
        function (req, res) {
            syncAll(RED, RED.log)
                .then(function (result) { res.json(result); })
                .catch(function (err) { res.status(502).json({ error: err.message }); });
        }
    );

    RED.httpAdmin.get(
        '/multiflexi/flow/executable',
        RED.auth.needsPermission('multiflexi.read'),
        function (req, res) {
            res.json({
                executable: Object.keys(EXECUTABLE),
                ignorable: Object.keys(IGNORABLE),
                interpreter_capability: '1.0.0',
            });
        }
    );
}

module.exports = {
    register: register,
    buildDeployPayloads: buildDeployPayloads,
    syncAll: syncAll,
    EXECUTABLE: EXECUTABLE,
};
