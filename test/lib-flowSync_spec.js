'use strict';
var should = require('should');
var flowSync = require('../multiflexi/lib/flowSync');

describe('flowSync', function () {
    function pack(nodes, wires) { return { name: 'T', nodes: nodes, wires: wires || [] }; }

    it('warns about RunTemplate without id and missing trigger', function () {
        var w = flowSync.validatePack(pack([{ id: 'a', type: 'multiflexi-runtemplate', name: '', config: {} }]));
        w.join('|').should.containEql('no RunTemplate selected');
        w.join('|').should.containEql('no trigger');
    });

    it('accepts a trigger RunTemplate', function () {
        var w = flowSync.validatePack(pack([{ id: 'a', type: 'multiflexi-runtemplate', config: { runtemplateId: 5, trigger: true } }]));
        w.should.have.length(0);
    });

    it('detects cycles', function () {
        var nodes = [
            { id: 'a', type: 'multiflexi-runtemplate', config: { runtemplateId: 1, trigger: true } },
            { id: 'b', type: 'multiflexi-runtemplate', config: { runtemplateId: 2 } },
        ];
        var w = flowSync.validatePack(pack(nodes, [{ from: 'a', to: 'b' }, { from: 'b', to: 'a' }]));
        w.join('|').should.containEql('cycle');
    });

    it('maps failed exit code to red status', function () {
        var s = flowSync.stepToStatus({ status: 'completed', job_id: 7, exitcode: 3 });
        s.fill.should.equal('red');
        s.text.should.equal('#7 exit 3');
        flowSync.stepToStatus({ status: 'completed', job_id: 7, exitcode: 0 }).fill.should.equal('green');
    });
});
