'use strict';

/**
 * Sync MultiFlexi subgraph from Node-RED to MultiFlexi POST /flow/.
 *
 * Node-RED is the visual editor; MultiFlexi eventor executes the stored graph.
 * Sync runs after flows start (Deploy) and via admin POST /multiflexi/flow/sync.
 */

var fs = require('fs');
var path = require('path');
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

/**
 * Static checks on one Deploy payload. Returns human readable warnings.
 *
 * @param {object} pack payload from buildDeployPayloads
 * @returns {string[]}
 */
function validatePack(pack) {
    var warnings = [];
    var ids = {};
    var hasTrigger = false;

    pack.nodes.forEach(function (n) {
        ids[n.id] = n;
        var label = n.name || n.type + ' ' + n.id;
        if (n.type === 'multiflexi-runtemplate') {
            var rt = parseInt(n.config.runtemplateId || n.config.runtemplate_id || 0, 10);
            if (!(rt > 0)) { warnings.push('"' + label + '": no RunTemplate selected'); }
            if (n.config.trigger) { hasTrigger = true; }
        }
        if (n.type === 'multiflexi-event') { hasTrigger = true; }
    });

    if (!hasTrigger) {
        warnings.push('Flow "' + pack.name + '" has no trigger (event node or RunTemplate with Trigger enabled); it can only be started manually');
    }

    pack.wires.forEach(function (w) {
        if (!ids[w.to]) {
            warnings.push('Wire from "' + (ids[w.from] ? (ids[w.from].name || ids[w.from].type) : w.from) + '" leads to a node that is not executed by MultiFlexi');
        }
    });

    // Cycle detection (DFS, colours 1 = visiting, 2 = done).
    var adj = {};
    pack.wires.forEach(function (w) { (adj[w.from] = adj[w.from] || []).push(w.to); });
    var colour = {};
    var cyclic = false;
    function visit(id) {
        if (cyclic || !ids[id]) { return; }
        if (colour[id] === 1) { cyclic = true; return; }
        if (colour[id] === 2) { return; }
        colour[id] = 1;
        (adj[id] || []).forEach(visit);
        colour[id] = 2;
    }
    Object.keys(ids).forEach(visit);
    if (cyclic) { warnings.push('Flow "' + pack.name + '" contains a cycle'); }

    return warnings;
}

/**
 * Tab ids this Node-RED instance has synced. Only these may be disabled later, so
 * several Node-RED instances (or migrated flows) sharing one MultiFlexi stay independent.
 */
function ownedTabsFile(RED) {
    return path.join((RED.settings && RED.settings.userDir) || '.', 'multiflexi-synced-tabs.json');
}

function readOwnedTabs(RED) {
    try {
        var list = JSON.parse(fs.readFileSync(ownedTabsFile(RED), 'utf8'));
        return Array.isArray(list) ? list : [];
    } catch (e) {
        return [];
    }
}

function writeOwnedTabs(RED, list) {
    try { fs.writeFileSync(ownedTabsFile(RED), JSON.stringify(list), 'utf8'); } catch (e) { /* read-only userDir: disabling is then skipped */ }
}

/**
 * Disable MultiFlexi flows whose Node-RED tab was deleted or no longer holds MultiFlexi nodes.
 */
function disableStale(server, activeTabs, ownedTabs, log) {
    return apiRequest(server, 'GET', '/flows.json?limit=1000', null).then(function (list) {
        var rows = Array.isArray(list) ? list : (list && list.data) || [];
        var chain = Promise.resolve();
        var disabled = [];
        rows.forEach(function (row) {
            if (!row.nodered_tab_id || !row.enabled || activeTabs[row.nodered_tab_id]) { return; }
            if (ownedTabs.indexOf(row.nodered_tab_id) === -1) { return; }
            if (String(row.nodered_tab_id).indexOf('migrated-event-rule-') === 0) { return; }
            chain = chain.then(function () {
                return apiRequest(server, 'POST', '/flow/' + row.id + '/disable.json', null).then(function () {
                    if (log) { log.info('[multiflexi] Disabled flow ' + row.id + ' (tab ' + row.nodered_tab_id + ' gone)'); }
                    disabled.push(row.nodered_tab_id);
                });
            });
        });
        return chain.then(function () { return disabled; });
    });
}

var lastSync = { at: null, ok: null, error: null, warnings: [], flows: [] };

function syncAll(RED, log) {
    var server = resolveServer(null);
    if (!server || !server.baseUrl) {
        if (log) {
            log.warn('[multiflexi] Flow sync skipped: set MULTIFLEXI_URL + MULTIFLEXI_API_TOKEN');
        }
        return Promise.resolve({ skipped: true, reason: 'no connection' });
    }

    var packs = buildDeployPayloads(RED);
    var activeTabs = {};
    var warnings = [];
    var errors = [];
    var results = [];
    var chain = Promise.resolve();

    packs.forEach(function (body) {
        activeTabs[body.nodered_tab_id] = true;
        warnings = warnings.concat(validatePack(body));
        chain = chain.then(function () {
            return apiRequest(server, 'POST', '/flow/', body).then(function (res) {
                var id = (res && (res.id || (res.data && res.data.id))) || '?';
                if (log) {
                    log.info('[multiflexi] Synced flow "' + body.name + '" → id ' + id);
                }
                results.push({ name: body.name, id: id, nodered_tab_id: body.nodered_tab_id });
            }, function (err) {
                // One rejected tab must not block the others.
                errors.push('Flow "' + body.name + '": ' + err.message);
            });
        });
    });

    return chain.then(function () {
        return disableStale(server, activeTabs, readOwnedTabs(RED), log).catch(function (err) {
            errors.push('Disabling removed flows: ' + err.message);
            return [];
        });
    }).then(function (disabled) {
        var owned = readOwnedTabs(RED).filter(function (t) { return !!activeTabs[t] || disabled.indexOf(t) === -1; });
        results.forEach(function (r) { if (owned.indexOf(r.nodered_tab_id) === -1) { owned.push(r.nodered_tab_id); } });
        writeOwnedTabs(RED, owned.filter(function (t) { return disabled.indexOf(t) === -1 || activeTabs[t]; }));
        lastSync = {
            at: new Date().toISOString(),
            ok: errors.length === 0,
            error: errors.join('; ') || null,
            warnings: warnings,
            flows: results,
        };
        return { synced: results.length, flows: results, disabled: disabled, warnings: warnings, errors: errors };
    });
}

/**
 * @param {object} RED
 */
function publishSyncState(RED, result) {
    if (RED.comms && typeof RED.comms.publish === 'function') {
        RED.comms.publish('multiflexi/flow-sync', {
            ok: !(result.errors && result.errors.length),
            errors: result.errors || [],
            warnings: result.warnings || [],
            synced: result.synced || 0,
        }, false);
    }
}

var STEP_STATUS = {
    pending: { fill: 'grey', shape: 'ring' },
    ready: { fill: 'yellow', shape: 'ring' },
    waiting_job: { fill: 'blue', shape: 'dot' },
    waiting_delay: { fill: 'blue', shape: 'ring' },
    completed: { fill: 'green', shape: 'dot' },
    failed: { fill: 'red', shape: 'dot' },
    skipped: { fill: 'grey', shape: 'dot' },
};

/**
 * Translate one flow_run_step row into a Node-RED node status.
 */
function stepToStatus(step) {
    var base = STEP_STATUS[step.status] || { fill: 'grey', shape: 'ring' };
    var text = step.status;
    if (step.job_id) {
        text = '#' + step.job_id + (step.exitcode !== null && step.exitcode !== undefined ? ' exit ' + step.exitcode : ' ' + step.status);
        if (step.exitcode !== null && step.exitcode !== undefined && String(step.exitcode) !== '0') {
            base = { fill: 'red', shape: 'dot' };
        }
    }
    if (step.error) { text += ': ' + String(step.error).slice(0, 40); }
    return { fill: base.fill, shape: base.shape, text: text };
}

/**
 * Show the newest run of every synced flow on its nodes.
 */
function refreshNodeStatus(RED) {
    var server = resolveServer(null);
    if (!server || !server.baseUrl) { return Promise.resolve(); }
    return apiRequest(server, 'GET', '/flows.json?limit=1000', null).then(function (list) {
        var rows = (Array.isArray(list) ? list : (list && list.data) || []).filter(function (r) { return r.nodered_tab_id; });
        return Promise.all(rows.map(function (row) {
            return apiRequest(server, 'GET', '/flow/' + row.id + '/runs.json?limit=1', null).then(function (runs) {
                var run = (Array.isArray(runs) ? runs : (runs && runs.data) || [])[0];
                if (!run) { return null; }
                return apiRequest(server, 'GET', '/flow-run/' + run.id + '.json', null).then(function (full) {
                    ((full && full.steps) || []).forEach(function (step) {
                        var node = RED.nodes.getNode(step.nr_node_id);
                        if (node && typeof node.status === 'function' && node.type !== 'multiflexi-map') {
                            node.status(stepToStatus(step));
                        }
                    });
                });
            });
        }));
    });
}

function register(RED) {
    var polling = false;
    var timer = setInterval(function () {
        if (polling) { return; }
        polling = true;
        refreshNodeStatus(RED).catch(function () { /* server may be down; keep last status */ }).then(function () { polling = false; });
    }, 10000);
    if (timer.unref) { timer.unref(); }
    RED.events.on('runtime-event', function () { /* keep loaded for 5.x compatibility */ });

    var syncing = false;
    var pending = false;

    function runSync(reason) {
        if (syncing) {
            pending = true;
            return;
        }
        syncing = true;
        syncAll(RED, RED.log).then(function (result) {
            (result.errors || []).forEach(function (e) {
                RED.log.error('[multiflexi] Flow sync (' + reason + ') failed: ' + e);
            });
            (result.warnings || []).forEach(function (w) {
                RED.log.warn('[multiflexi] ' + w);
            });
            publishSyncState(RED, result);
        }).catch(function (err) {
            RED.log.error('[multiflexi] Flow sync (' + reason + ') failed: ' + err.message);
            lastSync = { at: new Date().toISOString(), ok: false, error: err.message, warnings: [], flows: [] };
            publishSyncState(RED, { errors: [err.message], warnings: [] });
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
        '/multiflexi/flow/status',
        RED.auth.needsPermission('multiflexi.read'),
        function (req, res) {
            var server = resolveServer(null);
            if (!server || !server.baseUrl) {
                return res.json({ lastSync: lastSync, flows: [] });
            }
            apiRequest(server, 'GET', '/flows.json?limit=1000', null).then(function (list) {
                var rows = Array.isArray(list) ? list : (list && list.data) || [];
                var tabs = rows.filter(function (r) { return r.nodered_tab_id; });
                return Promise.all(tabs.map(function (row) {
                    return apiRequest(server, 'GET', '/flow/' + row.id + '/runs.json?limit=1', null).then(function (runs) {
                        var list2 = Array.isArray(runs) ? runs : (runs && runs.data) || [];
                        return { id: row.id, nodered_tab_id: row.nodered_tab_id, enabled: row.enabled, lastRun: list2[0] || null };
                    }, function () {
                        return { id: row.id, nodered_tab_id: row.nodered_tab_id, enabled: row.enabled, lastRun: null };
                    });
                }));
            }).then(function (flows) {
                res.json({ lastSync: lastSync, flows: flows });
            }).catch(function (err) { res.status(502).json({ error: err.message, lastSync: lastSync }); });
        }
    );

    RED.httpAdmin.get(
        '/multiflexi/flow/run-status/:runId',
        RED.auth.needsPermission('multiflexi.read'),
        function (req, res) {
            var server = resolveServer(null);
            if (!server || !server.baseUrl) { return res.status(400).json({ error: 'No MultiFlexi connection configured' }); }
            apiRequest(server, 'GET', '/flow-run/' + encodeURIComponent(req.params.runId) + '.json', null)
                .then(function (data) { res.json(data); })
                .catch(function (err) { res.status(502).json({ error: err.message }); });
        }
    );

    RED.httpAdmin.post(
        '/multiflexi/flow/run',
        RED.auth.needsPermission('multiflexi.write'),
        function (req, res) {
            var server = resolveServer(null);
            var tab = req.body && req.body.nodered_tab_id;
            if (!server || !server.baseUrl) { return res.status(400).json({ error: 'No MultiFlexi connection configured' }); }
            if (!tab) { return res.status(400).json({ error: 'nodered_tab_id required' }); }
            apiRequest(server, 'GET', '/flows.json?nodered_tab_id=' + encodeURIComponent(tab), null).then(function (list) {
                var rows = Array.isArray(list) ? list : (list && list.data) || [];
                if (!rows.length) { throw new Error('Flow not synced yet — Deploy first'); }
                return apiRequest(server, 'POST', '/flow/' + rows[0].id + '/run.json', { payload: (req.body && req.body.payload) || {} });
            }).then(function (data) { res.status(202).json(data); })
              .catch(function (err) { res.status(502).json({ error: err.message }); });
        }
    );

    RED.httpAdmin.get(
        '/multiflexi/flow/list',
        RED.auth.needsPermission('multiflexi.read'),
        function (req, res) {
            var server = resolveServer(null);
            if (!server || !server.baseUrl) { return res.status(400).json({ error: 'No MultiFlexi connection configured' }); }
            apiRequest(server, 'GET', '/flows.json?limit=1000', null).then(function (list) {
                var rows = Array.isArray(list) ? list : (list && list.data) || [];
                res.json(rows.map(function (r) {
                    return { id: r.id, name: r.name, nodered_tab_id: r.nodered_tab_id, enabled: r.enabled };
                }));
            }).catch(function (err) { res.status(502).json({ error: err.message }); });
        }
    );

    RED.httpAdmin.get(
        '/multiflexi/flow/:id/nodered',
        RED.auth.needsPermission('multiflexi.read'),
        function (req, res) {
            var server = resolveServer(null);
            if (!server || !server.baseUrl) { return res.status(400).json({ error: 'No MultiFlexi connection configured' }); }
            if (!/^[0-9]+$/.test(req.params.id)) { return res.status(400).json({ error: 'Invalid flow id' }); }
            apiRequest(server, 'GET', '/flow/' + req.params.id + '/nodered.json', null)
                .then(function (data) { res.json(Array.isArray(data) ? data : (data && data.data) || []); })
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
    validatePack: validatePack,
    stepToStatus: stepToStatus,
    disableStale: disableStale,
    syncAll: syncAll,
    EXECUTABLE: EXECUTABLE,
};
