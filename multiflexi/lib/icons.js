'use strict';

/**
 * Resolve and cache MultiFlexi entity icons for Node-RED node appearance.
 *
 * Sources (same host as MultiFlexi web):
 *   companylogo.php?id=           — company logo
 *   appimage.php?uuid=            — application icon (also disk under images/)
 *   credentialimage.php?id=       — credential-type / prototype logo
 *
 * RunTemplate icons are a diagonal composite: company underneath, application
 * on top (ImageMagick `convert`).
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const { URL } = require('url');
const { execFileSync } = require('child_process');

const APP_IMAGE_DIRS = [
    '/usr/share/multiflexi/images',
    '/usr/share/multiflexi-web/images',
];

/**
 * @param {object} opts
 * @param {string} opts.iconsDir  writable icons directory (module icons/)
 * @param {string} [opts.appUrl]  MultiFlexi web base, e.g. http://127.0.0.1/multiflexi/
 * @param {object} [opts.log]
 */
function createIconService(opts) {
    const iconsDir = opts.iconsDir;
    const log = opts.log || { warn: function () {}, info: function () {} };

    function appUrl() {
        let base = (opts.appUrl
            || process.env.MULTIFLEXI_APP_URL
            || 'http://127.0.0.1/multiflexi/').trim();
        if (base.charAt(base.length - 1) !== '/') {
            base += '/';
        }
        if (!/^https?:\/\//i.test(base)) {
            base = 'http://127.0.0.1' + (base.charAt(0) === '/' ? '' : '/') + base;
        }
        return base;
    }

    function ensureDir() {
        fs.mkdirSync(iconsDir, { recursive: true });
    }

    function fetchBuffer(absoluteUrl) {
        return new Promise(function (resolve, reject) {
            let target;
            try {
                target = new URL(absoluteUrl);
            } catch (e) {
                return reject(e);
            }
            // On multi-vhost Apache, 127.0.0.1 often hits the wrong site.
            // MULTIFLEXI_APP_HOST forces the Host header while still dialing
            // the URL host (typically loopback).
            const forceHost = (process.env.MULTIFLEXI_APP_HOST || '').trim();
            const headers = {};
            if (forceHost) {
                headers.Host = forceHost;
            }
            const transport = target.protocol === 'https:' ? https : http;
            const req = transport.get({
                protocol: target.protocol,
                hostname: target.hostname,
                port: target.port || (target.protocol === 'https:' ? 443 : 80),
                path: target.pathname + target.search,
                headers: headers,
                timeout: 8000,
                // Allow self-signed / public-name loopback when needed
                rejectUnauthorized: process.env.MULTIFLEXI_APP_TLS_INSECURE !== '1',
            }, function (res) {
                // Follow a single redirect (e.g. http→https or trailing slash)
                if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                    res.resume();
                    return fetchBuffer(res.headers.location).then(resolve, reject);
                }
                if (res.statusCode !== 200) {
                    res.resume();
                    return reject(new Error('HTTP ' + res.statusCode));
                }
                const ct = (res.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
                const chunks = [];
                res.on('data', function (c) { chunks.push(c); });
                res.on('end', function () {
                    resolve({ buffer: Buffer.concat(chunks), contentType: ct });
                });
            });
            req.on('error', reject);
            req.on('timeout', function () { req.destroy(new Error('timeout')); });
        });
    }

    function extFor(contentType, fallback) {
        if (contentType.indexOf('svg') !== -1) { return 'svg'; }
        if (contentType.indexOf('png') !== -1) { return 'png'; }
        if (contentType.indexOf('jpeg') !== -1 || contentType.indexOf('jpg') !== -1) { return 'jpg'; }
        if (contentType.indexOf('gif') !== -1) { return 'gif'; }
        if (contentType.indexOf('webp') !== -1) { return 'webp'; }
        return fallback || 'png';
    }

    function writeIcon(filename, buffer) {
        ensureDir();
        fs.writeFileSync(path.join(iconsDir, filename), buffer);
        return filename;
    }

    function readAppFromDisk(uuid) {
        if (!uuid) { return null; }
        for (let i = 0; i < APP_IMAGE_DIRS.length; i++) {
            const candidate = path.join(APP_IMAGE_DIRS[i], uuid + '.svg');
            if (fs.existsSync(candidate)) {
                return { buffer: fs.readFileSync(candidate), contentType: 'image/svg+xml' };
            }
        }
        return null;
    }

    /**
     * Rasterise any image buffer to a PNG of the given box size (for compositing).
     */
    function toPngFile(srcPath, destPath, size) {
        execFileSync('convert', [
            srcPath,
            '-background', 'none',
            '-resize', size + 'x' + size,
            destPath,
        ], { timeout: 15000 });
    }

    /**
     * Company underneath (bottom-left), application on top (top-right), diagonal overlap.
     */
    function compositeRunTemplate(companySrc, appSrc, destFilename) {
        ensureDir();
        const tmpDir = path.join(iconsDir, '.tmp');
        fs.mkdirSync(tmpDir, { recursive: true });
        const coPng = path.join(tmpDir, 'co-' + process.pid + '.png');
        const appPng = path.join(tmpDir, 'app-' + process.pid + '.png');
        const outPath = path.join(iconsDir, destFilename);
        try {
            toPngFile(companySrc, coPng, 48);
            toPngFile(appSrc, appPng, 48);
            // 64×64 canvas: company bottom-left, app top-right with ~10% more
            // diagonal separation than the previous +2+14 / +14+2 layout so
            // the company logo stays easier to recognise under the app icon.
            execFileSync('convert', [
                '-size', '64x64', 'xc:none',
                coPng, '-geometry', '+1+15', '-composite',
                appPng, '-geometry', '+15+1', '-composite',
                outPath,
            ], { timeout: 15000 });
            return destFilename;
        } finally {
            try { fs.unlinkSync(coPng); } catch (e) { /* ignore */ }
            try { fs.unlinkSync(appPng); } catch (e) { /* ignore */ }
        }
    }

    function cacheHttpIcon(filenameStem, url) {
        return fetchBuffer(url).then(function (img) {
            if (!img.buffer.length) {
                throw new Error('empty image');
            }
            const ext = extFor(img.contentType, 'png');
            const filename = filenameStem + '.' + ext;
            writeIcon(filename, img.buffer);
            return { filename: filename, path: path.join(iconsDir, filename) };
        });
    }

    function ensureCompanyIcon(companyId) {
        const id = parseInt(companyId, 10);
        if (!id) {
            return Promise.resolve(null);
        }
        const existing = ['png', 'svg', 'jpg'].map(function (ext) {
            return 'mf-company-' + id + '.' + ext;
        }).find(function (f) { return fs.existsSync(path.join(iconsDir, f)); });
        if (existing) {
            return Promise.resolve(existing);
        }
        return cacheHttpIcon('mf-company-' + id, appUrl() + 'companylogo.php?id=' + id)
            .then(function (r) { return r.filename; })
            .catch(function (e) {
                log.warn('multiflexi-icons: company ' + id + ': ' + e.message);
                return null;
            });
    }

    function ensureAppIcon(uuid) {
        if (!uuid) {
            return Promise.resolve(null);
        }
        const stem = 'mf-app-' + String(uuid).replace(/[^a-zA-Z0-9_-]/g, '');
        const existing = ['svg', 'png'].map(function (ext) {
            return stem + '.' + ext;
        }).find(function (f) { return fs.existsSync(path.join(iconsDir, f)); });
        if (existing) {
            return Promise.resolve(existing);
        }
        const disk = readAppFromDisk(uuid);
        if (disk) {
            const ext = extFor(disk.contentType, 'svg');
            return Promise.resolve(writeIcon(stem + '.' + ext, disk.buffer));
        }
        return cacheHttpIcon(stem, appUrl() + 'appimage.php?uuid=' + encodeURIComponent(uuid))
            .then(function (r) { return r.filename; })
            .catch(function (e) {
                log.warn('multiflexi-icons: app ' + uuid + ': ' + e.message);
                return null;
            });
    }

    function ensureCredentialIcon(credentialId) {
        const id = parseInt(credentialId, 10);
        if (!id) {
            return Promise.resolve(null);
        }
        const existing = ['png', 'svg', 'jpg'].map(function (ext) {
            return 'mf-credential-' + id + '.' + ext;
        }).find(function (f) { return fs.existsSync(path.join(iconsDir, f)); });
        if (existing) {
            return Promise.resolve(existing);
        }
        return cacheHttpIcon('mf-credential-' + id, appUrl() + 'credentialimage.php?id=' + id)
            .then(function (r) { return r.filename; })
            .catch(function (e) {
                log.warn('multiflexi-icons: credential ' + id + ': ' + e.message);
                return null;
            });
    }

    /**
     * @param {{ id: number, company_id?: number, app_uuid?: string }} rt
     */
    function ensureRunTemplateIcon(rt) {
        const id = parseInt(rt && rt.id, 10);
        if (!id) {
            return Promise.resolve(null);
        }
        const dest = 'mf-rt-' + id + '.png';
        if (fs.existsSync(path.join(iconsDir, dest))) {
            return Promise.resolve(dest);
        }
        return Promise.all([
            ensureCompanyIcon(rt.company_id),
            ensureAppIcon(rt.app_uuid),
        ]).then(function (pair) {
            const coFile = pair[0];
            const appFile = pair[1];
            if (!coFile && !appFile) {
                return null;
            }
            // If only one side is available, use it alone (still better than default).
            if (!coFile || !appFile) {
                const only = coFile || appFile;
                const src = path.join(iconsDir, only);
                try {
                    toPngFile(src, path.join(iconsDir, dest), 64);
                    return dest;
                } catch (e) {
                    log.warn('multiflexi-icons: rt ' + id + ' single: ' + e.message);
                    return only;
                }
            }
            try {
                return compositeRunTemplate(
                    path.join(iconsDir, coFile),
                    path.join(iconsDir, appFile),
                    dest,
                );
            } catch (e) {
                log.warn('multiflexi-icons: rt ' + id + ' composite: ' + e.message);
                return appFile || coFile;
            }
        });
    }

    return {
        appUrl: appUrl,
        ensureCompanyIcon: ensureCompanyIcon,
        ensureAppIcon: ensureAppIcon,
        ensureCredentialIcon: ensureCredentialIcon,
        ensureRunTemplateIcon: ensureRunTemplateIcon,
    };
}

module.exports = { createIconService: createIconService };
