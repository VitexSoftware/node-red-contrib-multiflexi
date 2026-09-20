'use strict';

const path = require('path');
const http = require('http');
const https = require('https');
const { URL } = require('url');
const { createStore } = require('./lib/catalog');
const { createIconService } = require('./lib/icons');
const { getConnection } = require('./lib/connection');
const { timingSafeTokenEqual } = require('./lib/tokenAuth');

/**
 * MultiFlexi Catalog node.
 *
 * Receives the MultiFlexi configuration catalog pushed by multiflexi-eventor:
 *   { event: "catalog.update", companies: [...], runtemplates: [...], credentials: [...] }
 *
 * Persists a lean catalog (and optional icons) to
 * <userDir>/multiflexi-catalog.json for the editor autosuggest / dropdowns
 * on the generic nodes (multiflexi-runtemplate, multiflexi-company, …).
 *
 * Does NOT register one palette node per entity — the palette stays short;
 * identity is chosen in each node's settings after it is placed on the canvas.
 */
module.exports = function (RED) {
    const iconsDir = path.join(__dirname, 'icons');
    const store = createStore({
        iconsDir: iconsDir,
        cacheFile: path.join(RED.settings.userDir || '.', 'multiflexi-catalog.json'),
        log: RED.log,
    });
    const icons = createIconService({
        iconsDir: iconsDir,
        log: RED.log,
    });

    /**
     * Warm the on-disk catalog cache from the MultiFlexi API so editor
     * autosuggest works even before the first eventor push.
     */
    function bootstrapCacheFromApi() {
        const conn = getConnection();
        if (!conn || !conn.baseUrl || !conn.credentials || !conn.credentials.token) {
            return;
        }
        const url = conn.baseUrl.replace(/\/+$/, '') + '/nodered/catalog.json';
        try {
            const { execFileSync } = require('child_process');
            const out = execFileSync('curl', [
                '-sS', '--max-time', '8',
                '-H', 'Accept: application/json',
                '-H', 'Authorization: Bearer ' + conn.credentials.token,
                url,
            ], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
            const catalog = JSON.parse(out);
            store.persist(catalog);
            RED.log.info('multiflexi-catalog: cached '
                + ((catalog.companies || []).length) + ' co / '
                + ((catalog.runtemplates || []).length) + ' rt / '
                + ((catalog.credentials || []).length) + ' cred from API');
            return;
        } catch (e) {
            RED.log.warn('multiflexi-catalog: sync cache bootstrap failed (' + (e.message || e) + ')');
        }

        let target;
        try {
            target = new URL(url);
        } catch (err) {
            return;
        }
        const mod = target.protocol === 'https:' ? https : http;
        const req = mod.request({
            method: 'GET',
            hostname: target.hostname,
            port: target.port || (target.protocol === 'https:' ? 443 : 80),
            path: target.pathname + target.search,
            headers: {
                Accept: 'application/json',
                Authorization: 'Bearer ' + conn.credentials.token,
            },
            timeout: 8000,
        }, function (res) {
            let data = '';
            res.on('data', function (c) { data += c; });
            res.on('end', function () {
                if (res.statusCode < 200 || res.statusCode >= 300) {
                    return;
                }
                try {
                    store.persist(JSON.parse(data));
                } catch (err) { /* ignore */ }
            });
        });
        req.on('error', function () { /* eventor push will fill later */ });
        req.on('timeout', function () { req.destroy(); });
        req.end();
    }

    bootstrapCacheFromApi();

    function MultiFlexiCatalogNode(config) {
        RED.nodes.createNode(this, config);
        const node = this;

        if (RED.settings.httpNodeRoot === false) {
            node.warn('node-red-contrib-multiflexi: httpNodeRoot is disabled; catalog node cannot register route');
            return;
        }

        const bodyParser = require('body-parser');
        let rawPath = (config.path || '/multiflexi-catalog').trim();
        if (rawPath[0] !== '/') { rawPath = '/' + rawPath; }
        node.path = rawPath;
        node.token = (node.credentials && node.credentials.token ? node.credentials.token : (config.token || '')).trim();
        node.appUrl = (config.appUrl || '/multiflexi/').trim();

        if (!node.token) {
            node.error('MultiFlexi catalog: no X-MultiFlexi-Token shared secret configured - refusing to register ' +
                node.path + ' (this endpoint would otherwise accept unauthenticated catalog pushes). Set a token on this node.');
            node.status({ fill: 'red', shape: 'ring', text: 'no shared secret - route disabled' });
            return;
        }

        const maxSize = RED.settings.multiflexiCatalogMaxLength || '4mb';
        const jsonParser = bodyParser.json({ limit: maxSize });

        function handlePost(req, res) {
            const incoming = (req.headers['x-multiflexi-token'] || '').trim();
            if (!timingSafeTokenEqual(incoming, node.token)) {
                res.sendStatus(401);
                node.warn('MultiFlexi catalog: rejected request with invalid X-MultiFlexi-Token from ' + req.ip);
                return;
            }

            res.sendStatus(200);

            const raw = req.body;
            if (!raw || typeof raw !== 'object') {
                node.status({ fill: 'yellow', shape: 'ring', text: 'empty body' });
                return;
            }

            store.process(raw, node.appUrl).then(function (catalog) {
                const counts =
                    catalog.companies.length + ' co / ' +
                    catalog.runtemplates.length + ' rt / ' +
                    catalog.credentials.length + ' cred';
                node.status({ fill: 'green', shape: 'dot', text: counts + ' @ ' + new Date().toLocaleTimeString() });
                node.send({ event: 'catalog.update', payload: catalog });
            }).catch(function (err) {
                node.status({ fill: 'red', shape: 'ring', text: 'ingest failed' });
                node.warn('MultiFlexi catalog ingest failed: ' + err.message);
            });
        }

        RED.httpNode.post(node.path, jsonParser, handlePost);

        node.on('close', function (done) {
            const stack = RED.httpNode._router && RED.httpNode._router.stack;
            if (stack) {
                for (let i = stack.length - 1; i >= 0; i--) {
                    const layer = stack[i];
                    if (layer.route && layer.route.path === node.path &&
                        layer.route.methods && layer.route.methods.post) {
                        stack.splice(i, 1);
                    }
                }
            }
            done();
        });
    }

    RED.nodes.registerType('multiflexi-catalog', MultiFlexiCatalogNode, {
        credentials: {
            token: { type: 'password' },
        },
    });

    // Editor autosuggest / dropdowns read this cache (RBAC catalog preferred).
    RED.httpAdmin.get('/multiflexi-catalog/list', RED.auth.needsPermission('multiflexi.read'), function (req, res) {
        res.json(store.read());
    });

    /**
     * Resolve (and cache) an icon for a MultiFlexi entity.
     * GET /multiflexi/icon/:kind?id=&uuid=
     * kind = company | runtemplate | credential | application
     * Returns { iconFile: "mf-….png" } relative to the module icons/ dir.
     */
    RED.httpAdmin.get('/multiflexi/icon/:kind', RED.auth.needsPermission('multiflexi.read'), function (req, res) {
        const kind = req.params.kind;
        const id = req.query.id;
        const uuid = req.query.uuid;
        let work;

        if (kind === 'company') {
            work = icons.ensureCompanyIcon(id);
        } else if (kind === 'application') {
            work = icons.ensureAppIcon(uuid || id);
        } else if (kind === 'credential') {
            work = icons.ensureCredentialIcon(id);
        } else if (kind === 'runtemplate') {
            const catalog = store.read();
            const list = (catalog && catalog.runtemplates) || [];
            let rt = list.find(function (r) { return String(r.id) === String(id); });
            if (!rt) {
                rt = {
                    id: parseInt(id, 10),
                    company_id: req.query.company_id ? parseInt(req.query.company_id, 10) : undefined,
                    app_uuid: uuid || req.query.app_uuid || undefined,
                };
            }
            work = icons.ensureRunTemplateIcon(rt);
        } else {
            return res.status(400).json({ error: 'Unknown kind' });
        }

        work.then(function (filename) {
            if (!filename) {
                return res.status(404).json({ error: 'Icon not available' });
            }
            res.json({ iconFile: filename });
        }).catch(function (err) {
            res.status(502).json({ error: err.message });
        });
    });
};
