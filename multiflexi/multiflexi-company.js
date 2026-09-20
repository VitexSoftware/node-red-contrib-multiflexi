module.exports = function (RED) {
    'use strict';

    /**
     * Generic MultiFlexi Company node.
     *
     * Stamps the selected company onto the message
     * (msg.company = { id, name }, msg.company_id = id). Identity is chosen
     * in the editor (autosuggest from the catalog), not via a per-company
     * palette type.
     */
    function MultiFlexiCompanyNode(config) {
        RED.nodes.createNode(this, config);
        const node = this;
        node.companyId = config.companyId;
        node.companyName = config.companyName || '';

        node.on('input', function (msg, send, done) {
            send = send || function () { node.send.apply(node, arguments); };
            done = done || function (err) { if (err) { node.error(err, msg); } };

            const id = parseInt(msg.company_id || node.companyId, 10);
            if (!id) {
                done(new Error('No company_id set'));
                return;
            }

            const name = msg.company && msg.company.name
                ? msg.company.name
                : (node.companyName || '');
            msg.company = { id: id, name: name };
            msg.company_id = id;
            node.status({ fill: 'green', shape: 'dot', text: name || ('#' + id) });
            send(msg);
            done();
        });
    }

    RED.nodes.registerType('multiflexi-company', MultiFlexiCompanyNode);
};
