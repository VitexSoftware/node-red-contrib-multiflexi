module.exports = function (RED) {
    'use strict';

    const { postJob } = require('./lib/postJob');
    const { resolveServer } = require('./lib/connection');

    /**
     * MultiFlexi RunTemplate node.
     *
     * Default mode is designOnly: the node is a graph identity for Deploy sync
     * to MultiFlexi. Eventor schedules the real job — this node only passes
     * messages through so NR debug sidebar still works.
     *
     * Set designOnly=false for ad-hoc Inject → schedule (manual / escape hatch).
     */
    function MultiFlexiRunTemplateNode(config) {
        RED.nodes.createNode(this, config);
        const node = this;
        node.server = RED.nodes.getNode(config.server);
        node.runtemplateId = config.runtemplateId;
        node.executor = config.executor || '';
        node.scheduled = config.scheduled || 'now';
        node.recordLauncher = config.recordLauncher === true || config.recordLauncher === 'true';
        node.launcherUserId = config.launcherUserId || '';
        // Default true: chains are executed by MultiFlexi eventor after Deploy sync.
        node.designOnly = config.designOnly !== false && config.designOnly !== 'false';

        let staticEnv = {};
        try {
            (JSON.parse(config.env || '[]') || []).forEach(function (pair) {
                if (pair && pair.key) {
                    staticEnv[pair.key] = pair.value;
                }
            });
        } catch (e) {
            staticEnv = {};
        }

        node.on('input', function (msg, send, done) {
            send = send || function () { node.send.apply(node, arguments); };
            done = done || function (err) { if (err) { node.error(err, msg); } };

            if (node.designOnly) {
                node.status({
                    fill: 'grey',
                    shape: 'ring',
                    text: 'design → MF RT #' + (node.runtemplateId || '?'),
                });
                msg.multiflexi = msg.multiflexi || {};
                msg.multiflexi.runtemplate_id = parseInt(node.runtemplateId, 10) || null;
                send([msg, null]);
                done();
                return;
            }

            const server = resolveServer(node.server);
            if (!server || !server.baseUrl) {
                done(new Error('No MultiFlexi connection configured (set MULTIFLEXI_URL + MULTIFLEXI_API_TOKEN, or a multiflexi-config node)'));
                return;
            }

            const runtemplateId = parseInt(msg.runtemplate_id || node.runtemplateId, 10);
            if (!runtemplateId) {
                done(new Error('No runtemplate_id set'));
                return;
            }

            const env = Object.assign({}, staticEnv, (msg.payload && msg.payload.env) || {});

            const body = {
                runtemplate_id: runtemplateId,
                scheduled: msg.scheduled || node.scheduled || 'now',
                schedule_type: msg.schedule_type || 'adhoc-api',
            };
            if (node.executor) {
                body.executor = node.executor;
            }
            if (Object.keys(env).length > 0) {
                body.env = env;
            }

            const launchedBy = msg.launched_by
                || (msg.multiflexi && msg.multiflexi.launched_by)
                || (node.recordLauncher && node.launcherUserId ? node.launcherUserId : null);
            if (launchedBy) {
                body.launched_by = launchedBy;
                body.schedule_type = msg.schedule_type || 'event';
            }

            node.status({ fill: 'blue', shape: 'dot', text: 'scheduling #' + runtemplateId });

            postJob(server, body)
                .then((result) => {
                    msg.payload = result;
                    node.status({ fill: 'green', shape: 'dot', text: 'job ' + (result.job_id || result.id || 'scheduled') });
                    send([msg, null]);
                    done();
                })
                .catch((err) => {
                    node.status({ fill: 'red', shape: 'ring', text: 'failed' });
                    done(err);
                });
        });
    }

    RED.nodes.registerType('multiflexi-runtemplate', MultiFlexiRunTemplateNode);
};
