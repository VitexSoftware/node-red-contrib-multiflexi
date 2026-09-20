'use strict';

const { buildBaseUrl, getConnection, resolveServer } = require('../multiflexi/lib/connection');

describe('lib/connection.js', function () {
    var savedUrl;
    var savedToken;

    beforeEach(function () {
        savedUrl = process.env.MULTIFLEXI_URL;
        savedToken = process.env.MULTIFLEXI_API_TOKEN;
        delete process.env.MULTIFLEXI_URL;
        delete process.env.MULTIFLEXI_API_TOKEN;
    });

    afterEach(function () {
        if (savedUrl === undefined) {
            delete process.env.MULTIFLEXI_URL;
        } else {
            process.env.MULTIFLEXI_URL = savedUrl;
        }
        if (savedToken === undefined) {
            delete process.env.MULTIFLEXI_API_TOKEN;
        } else {
            process.env.MULTIFLEXI_API_TOKEN = savedToken;
        }
    });

    it('buildBaseUrl appends the version path', function () {
        buildBaseUrl('http://host/multiflexi/api').should.equal(
            'http://host/multiflexi/api/VitexSoftware/MultiFlexi/1.0.0',
        );
    });

    it('buildBaseUrl leaves an already-versioned URL alone', function () {
        var full = 'http://host/api/VitexSoftware/MultiFlexi/1.0.0';
        buildBaseUrl(full).should.equal(full);
    });

    it('getConnection returns null without env', function () {
        (getConnection() === null).should.be.true();
    });

    it('getConnection returns a bearer connection when env is set', function () {
        process.env.MULTIFLEXI_URL = 'http://localhost/multiflexi/api';
        process.env.MULTIFLEXI_API_TOKEN = 'tok-abc';
        var c = getConnection();
        c.baseUrl.should.equal('http://localhost/multiflexi/api/VitexSoftware/MultiFlexi/1.0.0');
        c.credentials.token.should.equal('tok-abc');
    });

    it('resolveServer prefers an explicit config node', function () {
        process.env.MULTIFLEXI_URL = 'http://env/api';
        process.env.MULTIFLEXI_API_TOKEN = 'tok';
        var explicit = { baseUrl: 'http://explicit/api/VitexSoftware/MultiFlexi/1.0.0', credentials: { token: 'other' } };
        resolveServer(explicit).should.equal(explicit);
    });

    it('resolveServer falls back to the singleton', function () {
        process.env.MULTIFLEXI_URL = 'http://env/api';
        process.env.MULTIFLEXI_API_TOKEN = 'tok';
        resolveServer(null).credentials.token.should.equal('tok');
    });
});
