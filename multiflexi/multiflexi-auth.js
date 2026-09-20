'use strict';

/**
 * Node-RED adminAuth module for MultiFlexi.
 *
 * Validates Node-RED admin login against the MultiFlexi REST API's /login
 * endpoint (real password check). On success the MultiFlexi API token and
 * user id are kept in an in-memory session so the editor can call
 * RBAC-scoped MultiFlexi endpoints on behalf of the logged-in person.
 *
 * Runtime job scheduling does NOT use these tokens — flows call MultiFlexi
 * with the service-account token from MULTIFLEXI_API_TOKEN (see
 * lib/connection.js). Editor sessions are only for catalog autosuggest and
 * marking explicit ad-hoc launches with launched_by.
 *
 * Every successfully-authenticated MultiFlexi user gets read-only Node-RED
 * access by default. Full edit access is reserved for the deployment admin
 * (see Ansible multiflexi_server_nodered_admin_*). Mapping MultiFlexi RBAC
 * roles onto Node-RED permissions can be refined later.
 *
 * Usage in settings.js:
 *   adminAuth: require('node-red-contrib-multiflexi/multiflexi/multiflexi-auth'),
 *
 * Configure the MultiFlexi API base URL via the MULTIFLEXI_URL environment
 * variable (default: http://localhost/multiflexi/api).
 */

const http = require('http');
const https = require('https');
const { buildBaseUrl } = require('./lib/connection');

const DEFAULT_PERMISSIONS = 'read';
// Comma-separated MultiFlexi logins that get full Node-RED editor access ("*").
// Everyone else gets read-only. The editor login form requests scope "*", so
// without at least one admin listed here the password grant fails with
// invalid_grant even when MultiFlexi credentials are correct.
const ADMIN_USERS = String(process.env.MULTIFLEXI_NODERED_ADMINS || '')
    .split(',')
    .map(function (s) { return s.trim(); })
    .filter(Boolean);
// How long a successful authenticate() result remains valid for getUser()
// lookups (node-red's bearer-token flow calls getUser() repeatedly without
// re-invoking authenticate()). Kept short so a disabled/removed MultiFlexi
// account loses Node-RED access reasonably quickly too.
const SESSION_TTL_MS = 5 * 60 * 1000;

function permissionsFor(username) {
    if (ADMIN_USERS.indexOf('*') !== -1 || ADMIN_USERS.indexOf(username) !== -1) {
        return '*';
    }
    return DEFAULT_PERMISSIONS;
}

function loginBaseUrl() {
    return buildBaseUrl(process.env.MULTIFLEXI_URL || 'http://localhost/multiflexi/api');
}

// username -> { permissions, token, userId, expiresAt }
// Populated ONLY by a successful authenticate() call. getUser() never fabricates.
const authenticatedSessions = new Map();

function tryLogin(method, loginUrl, username, password) {
    return new Promise(function (resolve) {
        let parsed;
        try {
            parsed = new URL(loginUrl);
            parsed.searchParams.set('username', username);
            parsed.searchParams.set('password', password);
        } catch (_) {
            return resolve({ ok: false, retryable: false });
        }

        const options = {
            hostname: parsed.hostname,
            port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
            path: parsed.pathname + parsed.search,
            method: method,
            headers: { Accept: 'application/json' },
            timeout: 5000,
        };

        const mod = parsed.protocol === 'https:' ? https : http;
        const req = mod.request(options, function (res) {
            let data = '';
            res.on('data', function (chunk) { data += chunk; });
            res.on('end', function () {
                // GET /login is often unavailable (405) or broken (500) on
                // suffix-routed installs — fall through to POST /login.json.
                if (res.statusCode === 404 || res.statusCode === 405
                    || res.statusCode === 500 || res.statusCode === 501) {
                    resolve({ ok: false, retryable: true });
                    return;
                }

                let parsedBody = null;
                try { parsedBody = JSON.parse(data); } catch (_) { /* ignore */ }

                const token = parsedBody && parsedBody.token;
                const userId = parsedBody && parsedBody.user && parsedBody.user.id
                    ? parsedBody.user.id
                    : (parsedBody && parsedBody.user_id ? parsedBody.user_id : null);

                resolve({
                    ok: res.statusCode === 200 && !!token,
                    retryable: false,
                    token: token || null,
                    userId: userId || null,
                });
            });
        });
        req.on('error', function () { resolve({ ok: false, retryable: false }); });
        req.on('timeout', function () { req.destroy(); resolve({ ok: false, retryable: false }); });
        req.end();
    });
}

function authenticate(username, password) {
    const loginUrl = loginBaseUrl() + '/login';
    return tryLogin('GET', loginUrl, username, password).then(function (result) {
        return result.retryable ? tryLogin('POST', loginUrl + '.json', username, password) : result;
    }).then(function (result) {
        if (!result.ok) {
            return null;
        }

        const permissions = permissionsFor(username);
        authenticatedSessions.set(username, {
            permissions: permissions,
            token: result.token,
            userId: result.userId,
            expiresAt: Date.now() + SESSION_TTL_MS,
        });

        return { username: username, permissions: permissions };
    });
}

function getUser(username) {
    const session = authenticatedSessions.get(username);
    if (!session || session.expiresAt < Date.now()) {
        authenticatedSessions.delete(username);
        return Promise.resolve(null);
    }
    // Sliding expiry so an active editor session stays alive.
    session.expiresAt = Date.now() + SESSION_TTL_MS;
    return Promise.resolve({ username: username, permissions: session.permissions });
}

/**
 * Return the live MultiFlexi session for a Node-RED username, or null.
 *
 * @param {string} username
 * @returns {{ token: string, userId: number|null, permissions: string }|null}
 */
function getSession(username) {
    const session = authenticatedSessions.get(username);
    if (!session || session.expiresAt < Date.now()) {
        authenticatedSessions.delete(username);
        return null;
    }
    return {
        token: session.token,
        userId: session.userId,
        permissions: session.permissions,
    };
}

/**
 * Fetch JSON from the MultiFlexi API using a session bearer token.
 *
 * @param {string} pathSuffix e.g. '/nodered/catalog.json'
 * @param {string} token
 * @returns {Promise<object>}
 */
function apiGetWithToken(pathSuffix, token) {
    return new Promise(function (resolve, reject) {
        const base = loginBaseUrl();
        if (!base) {
            return reject(new Error('MULTIFLEXI_URL is not set'));
        }
        let target;
        try {
            target = new URL(base.replace(/\/+$/, '') + pathSuffix);
        } catch (e) {
            return reject(e);
        }
        const mod = target.protocol === 'https:' ? https : http;
        const req = mod.request({
            method: 'GET',
            hostname: target.hostname,
            port: target.port || (target.protocol === 'https:' ? 443 : 80),
            path: target.pathname + target.search,
            headers: {
                Accept: 'application/json',
                Authorization: 'Bearer ' + token,
            },
            timeout: 10000,
        }, function (res) {
            let data = '';
            res.on('data', function (chunk) { data += chunk; });
            res.on('end', function () {
                let parsed = data;
                try { parsed = JSON.parse(data); } catch (_) { /* keep raw */ }
                if (res.statusCode >= 200 && res.statusCode < 300) {
                    resolve(parsed);
                } else {
                    reject(new Error('HTTP ' + res.statusCode + ': ' + JSON.stringify(parsed)));
                }
            });
        });
        req.on('error', reject);
        req.on('timeout', function () { req.destroy(); reject(new Error('timeout')); });
        req.end();
    });
}

/**
 * Register editor admin endpoints that expose the MultiFlexi session.
 * Call from a node module that has RED (e.g. multiflexi-config.js).
 *
 * @param {object} RED Node-RED runtime
 */
function registerAdminRoutes(RED) {
    RED.httpAdmin.get(
        '/multiflexi/session',
        RED.auth.needsPermission('multiflexi.read'),
        function (req, res) {
            const username = req.user && req.user.username;
            const session = username ? getSession(username) : null;
            if (!session) {
                return res.status(401).json({ error: 'No MultiFlexi editor session' });
            }
            res.json({
                username: username,
                userId: session.userId,
                hasToken: !!session.token,
            });
        },
    );

    RED.httpAdmin.get(
        '/multiflexi/catalog',
        RED.auth.needsPermission('multiflexi.read'),
        function (req, res) {
            const username = req.user && req.user.username;
            const session = username ? getSession(username) : null;
            if (!session || !session.token) {
                return res.status(401).json({ error: 'No MultiFlexi editor session' });
            }
            apiGetWithToken('/nodered/catalog.json', session.token)
                .then(function (catalog) { res.json(catalog); })
                .catch(function (err) { res.status(502).json({ error: err.message }); });
        },
    );

    RED.httpAdmin.get(
        '/multiflexi/executors',
        RED.auth.needsPermission('multiflexi.read'),
        function (req, res) {
            const username = req.user && req.user.username;
            const session = username ? getSession(username) : null;
            const token = session && session.token
                ? session.token
                : String(process.env.MULTIFLEXI_API_TOKEN || '').trim();
            if (!token) {
                return res.status(401).json({ error: 'No MultiFlexi token available' });
            }
            apiGetWithToken('/nodered/executors.json', token)
                .then(function (data) {
                    res.json(Array.isArray(data) ? { executors: data } : (data || { executors: [] }));
                })
                .catch(function (err) {
                    // Older MultiFlexi packages lack /nodered/executors — fall
                    // back to the catalog payload (which may include executors)
                    // or a built-in Native-only list.
                    apiGetWithToken('/nodered/catalog.json', token)
                        .then(function (catalog) {
                            if (catalog && Array.isArray(catalog.executors) && catalog.executors.length) {
                                return res.json({ executors: catalog.executors });
                            }
                            res.json({
                                executors: [
                                    { id: 'Native', name: 'Native', description: 'Native process executor' },
                                ],
                            });
                        })
                        .catch(function () {
                            res.status(502).json({ error: err.message });
                        });
                });
        },
    );
}

module.exports = {
    type: 'credentials',
    users: getUser,
    authenticate: authenticate,
    getSession: getSession,
    registerAdminRoutes: registerAdminRoutes,
    apiGetWithToken: apiGetWithToken,
    // Exposed for tests only.
    _authenticatedSessions: authenticatedSessions,
};
