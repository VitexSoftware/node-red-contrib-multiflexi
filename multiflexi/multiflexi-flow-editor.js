module.exports = function (RED) {
    // Editor-side helper plugin; the runtime logic lives in lib/flowSync.js.
    RED.plugins.registerPlugin('multiflexi-flow-editor', {
        type: 'multiflexi-flow-editor',
        onadd: function () {},
    });
};
