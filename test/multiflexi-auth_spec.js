'use strict';

describe('multiflexi-auth.js', function () {
    var server, base, loginOutcome, authModule, requestedRequests;

    beforeEach(function (done) {
        loginOutcome = 'success'; // 'success' | 'badpassword' | 'error' | 'suffix-required'
        requestedRequests = [];
        var http = require('http');
        server = http.createServer(function (req, res) {
            requestedRequests.push({ method: req.method, url: req.url });
            if (loginOutcome === 'suffix-required') {
                if (req.method === 'GET' && req.url.indexOf('/login') !== -1 && req.url.indexOf('.json') === -1) {
                    res.writeHead(404);
                    res.end();
                    return;
                }
                if (req.method === 'POST' && req.url.indexOf('login.json') !== -1) {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ token: 'abc123', user: { id: 42, login: 'erin' } }));
                    return;
                }
                res.writeHead(404);
                res.end();
                return;
            }
            if (loginOutcome === 'success') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ token: 'abc123', user: { id: 7, login: 'alice' }, message: 'Token generated' }));
            } else if (loginOutcome === 'badpassword') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ message: 'invalid password' }));
            } else {
                res.writeHead(500);
                res.end('error');
            }
        });
        server.listen(0, '127.0.0.1', function () {
            base = 'http://127.0.0.1:' + server.address().port;
            process.env.MULTIFLEXI_URL = base;
            delete require.cache[require.resolve('../multiflexi/multiflexi-auth.js')];
            delete require.cache[require.resolve('../multiflexi/lib/connection.js')];
            authModule = require('../multiflexi/multiflexi-auth.js');
            authModule._authenticatedSessions.clear();
            done();
        });
    });

    afterEach(function (done) {
        delete process.env.MULTIFLEXI_URL;
        server.close(done);
    });

    it('getUser() denies a username that never authenticated', function () {
        return authModule.users('nobody').then(function (user) {
            (user === null).should.be.true();
        });
    });

    it('authenticate() with valid credentials returns a read-only user and keeps the token', function () {
        return authModule.authenticate('alice', 'correct-password').then(function (user) {
            user.username.should.equal('alice');
            user.permissions.should.equal('read');
            var session = authModule.getSession('alice');
            session.token.should.equal('abc123');
            session.userId.should.equal(7);
        });
    });

    it('authenticate() with invalid credentials returns null and grants no session', function () {
        loginOutcome = 'badpassword';
        return authModule.authenticate('mallory', 'wrong').then(function (user) {
            (user === null).should.be.true();
            return authModule.users('mallory');
        }).then(function (user) {
            (user === null).should.be.true();
            (authModule.getSession('mallory') === null).should.be.true();
        });
    });

    it('getUser() resolves a session created by a prior authenticate() success', function () {
        return authModule.authenticate('bob', 'correct-password').then(function () {
            return authModule.users('bob');
        }).then(function (user) {
            user.username.should.equal('bob');
        });
    });

    it('expired sessions are denied', function () {
        return authModule.authenticate('carol', 'correct-password').then(function () {
            authModule._authenticatedSessions.get('carol').expiresAt = Date.now() - 1;
            return authModule.users('carol');
        }).then(function (user) {
            (user === null).should.be.true();
        });
    });

    it('never grants blanket admin ("*") permissions to any authenticated user', function () {
        return authModule.authenticate('dave', 'correct-password').then(function (user) {
            user.permissions.should.not.equal('*');
        });
    });

    it('grants "*" to usernames listed in MULTIFLEXI_NODERED_ADMINS', function () {
        process.env.MULTIFLEXI_NODERED_ADMINS = 'erin,dave';
        delete require.cache[require.resolve('../multiflexi/multiflexi-auth')];
        authModule = require('../multiflexi/multiflexi-auth');
        return authModule.authenticate('erin', 'correct-password').then(function (user) {
            user.permissions.should.equal('*');
            delete process.env.MULTIFLEXI_NODERED_ADMINS;
            delete require.cache[require.resolve('../multiflexi/multiflexi-auth')];
            authModule = require('../multiflexi/multiflexi-auth');
        });
    });

    it('retries with POST + .json suffix when GET + bare path is unsupported (multiflexi-server convention)', function () {
        loginOutcome = 'suffix-required';
        return authModule.authenticate('erin', 'correct-password').then(function (user) {
            user.username.should.equal('erin');
            authModule.getSession('erin').userId.should.equal(42);
            requestedRequests.some(function (r) { return r.method === 'POST'; }).should.be.true();
        });
    });
});
