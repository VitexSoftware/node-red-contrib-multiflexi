'use strict';

var http = require('http');
var https = require('https');
var { URL } = require('url');
var { buildAuthHeader } = require('./lib/postJob');
var { resolveServer } = require('./lib/connection');

/**
 * MultiFlexi Map node.
 *
 * Design-time binding editor: env_mapping is stored in node config and synced
 * to MultiFlexi on Deploy (flow_node.config). Eventor applies the mapping at
 * runtime. Optional localMode still transforms msg for ad-hoc NR debugging.
 */

// ---------------------------------------------------------------------------
// Shared HTTP helper — makes a JSON request to the MultiFlexi REST API.
// ---------------------------------------------------------------------------

function apiRequest(server, method, pathSuffix, body) {
    return new Promise(function (resolve, reject) {
        var base = server.baseUrl.replace(/\/+$/, '');
        var target;
        try {
            target = new URL(base + pathSuffix);
        } catch (e) {
            return reject(e);
        }

        var transport = target.protocol === 'https:' ? https : http;
        var payload = body ? JSON.stringify(body) : null;

        var authHeader = buildAuthHeader(server.credentials);

        var headers = { 'Accept': 'application/json' };
        if (payload) {
            headers['Content-Type'] = 'application/json';
            headers['Content-Length'] = Buffer.byteLength(payload);
        }
        if (authHeader) {
            headers['Authorization'] = authHeader;
        }

        var options = {
            method: method,
            hostname: target.hostname,
            port: target.port || (target.protocol === 'https:' ? 443 : 80),
            path: target.pathname + target.search,
            headers: headers,
        };

        var req = transport.request(options, function (res) {
            var data = '';
            res.on('data', function (chunk) { data += chunk; });
            res.on('end', function () {
                var parsed = data;
                try { parsed = JSON.parse(data); } catch (e) { /* keep raw */ }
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

// ---------------------------------------------------------------------------
// dot-path / JSONPath resolver used in local-mode transforms
// ---------------------------------------------------------------------------

function resolvePath(obj, selector) {
    if (!selector || typeof selector !== 'string') { return undefined; }
    // Strip leading "$." (JSONPath style)
    var path = selector.replace(/^\$\./, '');
    var parts = path.split('.');
    var cur = obj;
    for (var i = 0; i < parts.length; i++) {
        if (cur === null || cur === undefined) { return undefined; }
        cur = cur[parts[i]];
    }
    return cur;
}

// ---------------------------------------------------------------------------
// Module export
// ---------------------------------------------------------------------------

module.exports = function (RED) {

    function MultiFlexiMapNode(config) {
        RED.nodes.createNode(this, config);
        var node = this;

        node.server = RED.nodes.getNode(config.server);
        node.sourceRuntemplateId = config.sourceRuntemplateId || '';
        node.targetRuntemplateId = config.targetRuntemplateId || '';
        node.localMode = config.localMode === true || config.localMode === 'true';

        // env_mapping is stored as a JSON string in the node config.
        var envMapping = {};
        try {
            envMapping = JSON.parse(config.envMapping || '{}') || {};
        } catch (e) {
            envMapping = {};
        }

        node.on('input', function (msg, send, done) {
            send = send || function () { node.send.apply(node, arguments); };
            done = done || function (err) { if (err) { node.error(err, msg); } };

            if (node.localMode && Object.keys(envMapping).length > 0) {
                // Apply the env_mapping locally: resolve each selector against
                // msg.payload and accumulate into msg.payload.env.
                var source = (msg.payload && typeof msg.payload === 'object') ? msg.payload : {};
                var env = Object.assign({}, (msg.payload && msg.payload.env) || {});

                Object.keys(envMapping).forEach(function (targetKey) {
                    var selector = envMapping[targetKey];
                    // @file:<producesName> selectors cannot be resolved locally;
                    // pass the selector value as-is so the downstream node at
                    // least sees the configured name.
                    if (typeof selector === 'string' && selector.indexOf('@file:') === 0) {
                        env[targetKey] = selector;
                    } else {
                        var value = resolvePath(source, selector);
                        if (value !== undefined) {
                            env[targetKey] = String(value);
                        }
                    }
                });

                if (!msg.payload || typeof msg.payload !== 'object') {
                    msg.payload = {};
                }
                msg.payload.env = env;
                node.status({ fill: 'green', shape: 'dot', text: 'mapped (local)' });
            } else {
                // Design mode: the mapping is stored with the flow on Deploy and
                // applied by multiflexi-eventor. Pass messages through unchanged.
                node.status({
                    fill: 'grey',
                    shape: 'ring',
                    text: 'mapping (eventor)',
                });
            }

            send(msg);
            done();
        });
    }

    RED.nodes.registerType('multiflexi-map', MultiFlexiMapNode);

    // -----------------------------------------------------------------------
    // Admin HTTP endpoints used by the editor UI.
    // -----------------------------------------------------------------------

    function resolveMapServer(reqOrBody) {
        var serverId = (reqOrBody && (reqOrBody.server || (reqOrBody.query && reqOrBody.query.server))) || null;
        if (reqOrBody && reqOrBody.query && reqOrBody.query.server) {
            serverId = reqOrBody.query.server;
        }
        var serverNode = serverId ? RED.nodes.getNode(serverId) : null;
        return resolveServer(serverNode);
    }

    /**
     * GET /multiflexi/map/runtemplates
     * RunTemplates visible to the user from the MultiFlexi catalog, each with the
     * data contract of its application (produces, consumes, environment, exitcodes).
     * Optional ?server=<configNodeId>; otherwise uses the host singleton.
     */
    RED.httpAdmin.get(
        '/multiflexi/map/runtemplates',
        RED.auth.needsPermission('multiflexi.read'),
        function (req, res) {
            var server = resolveMapServer(req);
            if (!server || !server.baseUrl) {
                return res.status(400).json({ error: 'No MultiFlexi connection configured' });
            }
            apiRequest(server, 'GET', '/nodered/catalog.json', null)
                .then(function (data) { res.json((data && data.runtemplates) || []); })
                .catch(function (err) { res.status(502).json({ error: err.message }); });
        }
    );
};
