'use strict';

/**
 * Implicit MultiFlexi API connection for host-bound Node-RED.
 *
 * When Node-RED is deployed next to MultiFlexi, the instance URL and a
 * service-account bearer token come from the environment — nodes do not
 * ask the user for a different host or credentials.
 *
 *   MULTIFLEXI_URL        — API root, e.g. http://localhost/multiflexi/api
 *   MULTIFLEXI_API_TOKEN  — bearer token for the Node-RED service account
 *
 * A legacy multiflexi-config node (standalone installs) still wins when a
 * flow node has `server` set.
 */

const API_VERSION_SUFFIX = '/VitexSoftware/MultiFlexi/1.0.0';

/**
 * Build the versioned API base URL from MULTIFLEXI_URL.
 *
 * @param {string} [raw] override or env value
 * @returns {string} base URL without trailing slash, or ''
 */
function buildBaseUrl(raw) {
    const root = String(raw || process.env.MULTIFLEXI_URL || '').replace(/\/+$/, '');
    if (!root) {
        return '';
    }
    if (root.indexOf('/VitexSoftware/MultiFlexi/') !== -1) {
        return root;
    }
    return root + API_VERSION_SUFFIX;
}

/**
 * Return the implicit service connection, or null when env is incomplete.
 *
 * @returns {{ baseUrl: string, credentials: { token: string } }|null}
 */
function getConnection() {
    const baseUrl = buildBaseUrl();
    const token = String(process.env.MULTIFLEXI_API_TOKEN || '').trim();
    if (!baseUrl || !token) {
        return null;
    }
    return {
        baseUrl: baseUrl,
        credentials: { token: token },
    };
}

/**
 * Resolve the MultiFlexi connection for a node.
 *
 * Prefer an explicit multiflexi-config node (legacy / standalone), otherwise
 * fall back to the env-backed singleton.
 *
 * @param {object|null} serverNode result of RED.nodes.getNode(config.server)
 * @returns {{ baseUrl: string, credentials: object }|null}
 */
function resolveServer(serverNode) {
    if (serverNode && serverNode.baseUrl) {
        return serverNode;
    }
    return getConnection();
}

module.exports = {
    API_VERSION_SUFFIX: API_VERSION_SUFFIX,
    buildBaseUrl: buildBaseUrl,
    getConnection: getConnection,
    resolveServer: resolveServer,
};
