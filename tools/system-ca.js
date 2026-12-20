// Secure connections trust the operating system's certificates too, not only the list
// bundled with Node.js. Antivirus "HTTPS scanning" and office proxies re-sign every
// connection with their own authority, which they add to the system's list: with Node's
// list alone those players could not reach the relay while their browser worked
// (12/18, test/intercept.js). The bundled list stays, so nothing that worked before stops.
// Older Linux runtimes read the extra roots at startup, before server.js can run.
const tls = require('tls');

function trustSystem() {
    if (typeof tls.getCACertificates !== 'function' || typeof tls.setDefaultCACertificates !== 'function') return false;
    try {
        const system = tls.getCACertificates('system');
        if (!system.length) return false;
        tls.setDefaultCACertificates([...new Set([...tls.getCACertificates('default'), ...system])]);
        return true;
    } catch (e) {
        return false;
    }
}

function linuxBundle(platform, trusted, extra, exists) {
    if (platform !== 'linux' || trusted || extra) return '';
    return ['/etc/ssl/certs/ca-certificates.crt', '/etc/pki/tls/certs/ca-bundle.crt',
        '/etc/ssl/ca-bundle.pem', '/etc/ssl/cert.pem'].find(exists) || '';
}

const trusted = trustSystem();
if (require.main === module) {
    process.stdout.write(linuxBundle(process.platform, trusted, process.env.NODE_EXTRA_CA_CERTS, require('fs').existsSync));
}
module.exports = { trustSystem, trusted, linuxBundle };
