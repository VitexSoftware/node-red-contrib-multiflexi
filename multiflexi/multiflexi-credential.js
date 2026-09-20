module.exports = function (RED) {
    'use strict';

    /**
     * Generic MultiFlexi Credential node.
     * Stamps msg.credential. Icon = credential-type / prototype logo.
     */
    function MultiFlexiCredentialNode(config) {
        RED.nodes.createNode(this, config);
        const node = this;
        node.credentialId = config.credentialId;
        node.credentialName = config.credentialName || '';

        node.on('input', function (msg, send, done) {
            send = send || function () { node.send.apply(node, arguments); };
            done = done || function (err) { if (err) { node.error(err, msg); } };

            const id = parseInt(msg.credential_id || node.credentialId, 10);
            if (!id) {
                done(new Error('No credential_id set'));
                return;
            }

            const name = (msg.credential && msg.credential.name)
                ? msg.credential.name
                : (node.credentialName || '');
            msg.credential = { id: id, name: name };
            msg.credential_id = id;
            node.status({ fill: 'green', shape: 'dot', text: name || ('#' + id) });
            send(msg);
            done();
        });
    }

    RED.nodes.registerType('multiflexi-credential', MultiFlexiCredentialNode);
};
