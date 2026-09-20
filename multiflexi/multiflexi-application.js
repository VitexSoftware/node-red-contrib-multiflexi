module.exports = function (RED) {
    'use strict';

    /**
     * Generic MultiFlexi Application node.
     * Stamps msg.application / msg.app_id / msg.app_uuid. Icon = app image.
     */
    function MultiFlexiApplicationNode(config) {
        RED.nodes.createNode(this, config);
        const node = this;
        node.appId = config.appId;
        node.appUuid = config.appUuid || '';
        node.appName = config.appName || '';

        node.on('input', function (msg, send, done) {
            send = send || function () { node.send.apply(node, arguments); };
            done = done || function (err) { if (err) { node.error(err, msg); } };

            const id = parseInt(msg.app_id || node.appId, 10);
            const uuid = (msg.app_uuid || node.appUuid || '').trim();
            if (!id && !uuid) {
                done(new Error('No application id/uuid set'));
                return;
            }

            const name = (msg.application && msg.application.name)
                ? msg.application.name
                : (node.appName || '');
            msg.application = { id: id || null, uuid: uuid || null, name: name };
            if (id) { msg.app_id = id; }
            if (uuid) { msg.app_uuid = uuid; }
            node.status({ fill: 'green', shape: 'dot', text: name || uuid || ('#' + id) });
            send(msg);
            done();
        });
    }

    RED.nodes.registerType('multiflexi-application', MultiFlexiApplicationNode);
};
