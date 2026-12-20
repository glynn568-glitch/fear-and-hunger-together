// Runs on a cloud Windows PC (GitHub Actions, test/cloudcheck.js starts it): a stranger's
// machine in a Microsoft data centre, clean profile, stock certificate store, its own
// internet route. It runs the executable under test as a friend would and joins the room
// that this repo's owner is hosting at home, through the public relay. It has no copy of
// the game: a stand-in folder lets the executable start, and the handshake carries the
// host's real build so the host lets it in. Then the same through an HTTPS interceptor
// (what antivirus web shields do), first untrusted (must be refused), then with its
// authority in Windows' trusted list (must work, as a browser would).
//
// Env: EXE, CODE, HOST_FP, HOST_BUILD, HOST_MOD, HOST_VERSION, RELAY, NAME
const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const tls = require('tls');
const { spawn, execFileSync } = require('child_process');

const E = process.env;
const RELAY = new URL(E.RELAY || 'https://135.148.200.37');
const results = [];
const check = (name, ok, detail) => { results.push(!!ok); console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? '  ' + detail : '')); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'fhcheck-'));

function stubGame() {
    const dir = path.join(work, 'game');
    fs.mkdirSync(path.join(dir, 'www', 'data'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'www', 'index.html'), '<html></html>');
    fs.writeFileSync(path.join(dir, 'www', 'data', 'System.json'), JSON.stringify({ gameTitle: 'Fear & Hunger', versionId: Number(E.HOST_BUILD) || 1 }));
    return dir;
}

function startExe(port, extra) {
    const env = { ...E, PORT: String(port), FH_GAME: stubGame(), FH_DATA: path.join(work, 'data-' + port), FH_APP_ROOT: path.join(work, 'app-' + port), ...extra };
    for (const k of ['CODE', 'HOST_FP', 'HOST_BUILD', 'HOST_MOD', 'HOST_VERSION']) delete env[k];
    const proc = spawn(E.EXE, ['--serve'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    proc.out = '';
    proc.stdout.on('data', (d) => { proc.out += d; });
    proc.stderr.on('data', (d) => { proc.out += d; });
    return new Promise((resolve, reject) => {
        const t = setInterval(() => { if (/open http:\/\/localhost:\d+\//.test(proc.out)) { clearInterval(t); resolve(proc); } }, 100);
        proc.on('exit', (c) => { clearInterval(t); reject(new Error('exe exited ' + c + ': ' + proc.out.slice(-400))); });
        setTimeout(() => { clearInterval(t); reject(new Error('exe start timeout: ' + proc.out.slice(-400))); }, 30000);
    });
}

const post = async (port, what, body) => (await fetch(`http://127.0.0.1:${port}/coop/app/${what}`, {
    method: 'POST', headers: { 'x-fh-app': '1', 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(30000),
})).json();

// The page's socket, as client/net.js opens it, but carrying the host's build.
function handshake(port, name) {
    const q = new URLSearchParams({ fp: E.HOST_FP, build: E.HOST_BUILD, mod: E.HOST_MOD, v: E.HOST_VERSION });
    return new Promise((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/coop/ws?${q}`);
        const got = { hello: null, nameok: false, peers: 0 };
        const done = () => { clearTimeout(timer); try { ws.close(); } catch (e) { /* gone */ } resolve(got); };
        const timer = setTimeout(done, 25000);
        ws.onmessage = (ev) => {
            let m; try { m = JSON.parse(ev.data); } catch (e) { return; }
            if (m.t === 'hello') { got.hello = m; got.peers = (m.peers || []).length; ws.send(JSON.stringify({ t: 'name', name, token: 'cloud-' + name })); }
            if (m.t === 'nameok') { got.nameok = true; setTimeout(done, 3000); }
        };
        ws.onerror = () => done();
        ws.onclose = () => done();
    });
}

async function joinAndGreet(port, name) {
    const app = await post(port, 'join', { link: E.CODE, fromTitle: true });
    if (app.mode !== 'joined') return { ok: false, why: app.error || JSON.stringify(app).slice(0, 200) };
    const h = await handshake(port, name);
    await post(port, 'leave', { fromTitle: true }).catch(() => {});
    return { ok: !!(h.hello && h.hello.id > 0 && h.nameok), why: h.hello ? (h.nameok ? '' : 'no nameok') : 'no hello', peers: h.peers };
}

function openssl() {
    for (const p of ['C:\\Program Files\\Git\\usr\\bin\\openssl.exe', 'C:\\Program Files\\OpenSSL\\bin\\openssl.exe', 'openssl']) {
        try { execFileSync(p, ['version'], { stdio: 'ignore' }); return p; } catch (e) { /* next */ }
    }
    throw new Error('no openssl');
}

// An interceptor on 127.0.0.1:9443 with its own authority, passing everything on to the relay.
function interceptor() {
    const o = openssl(), d = path.join(work, 'mitm');
    fs.mkdirSync(d, { recursive: true });
    const run = (args) => execFileSync(o, args, { cwd: d, stdio: 'pipe' });
    run(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=Example Antivirus Web Shield Root', '-keyout', 'ca.key', '-out', 'ca.pem']);
    run(['req', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=127.0.0.1', '-keyout', 'leaf.key', '-out', 'leaf.csr']);
    fs.writeFileSync(path.join(d, 'leaf.ext'), 'subjectAltName=IP:127.0.0.1\nextendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\n');
    run(['x509', '-req', '-in', 'leaf.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-days', '2', '-extfile', 'leaf.ext', '-out', 'leaf.pem']);
    const server = https.createServer({ key: fs.readFileSync(path.join(d, 'leaf.key')), cert: fs.readFileSync(path.join(d, 'leaf.pem')) }, (req, res) => {
        const up = https.request({ host: RELAY.hostname, port: 443, path: req.url, method: req.method, headers: { ...req.headers, host: RELAY.host } }, (r) => {
            res.writeHead(r.statusCode, r.headers); r.pipe(res);
        });
        up.on('error', () => { res.writeHead(502); res.end(); });
        req.pipe(up);
    });
    server.on('upgrade', (req, sock, head) => {
        const up = tls.connect({ host: RELAY.hostname, port: 443 }, () => {
            const lines = [`${req.method} ${req.url} HTTP/1.1`];
            for (let i = 0; i < req.rawHeaders.length; i += 2) lines.push(`${req.rawHeaders[i]}: ${/^host$/i.test(req.rawHeaders[i]) ? RELAY.host : req.rawHeaders[i + 1]}`);
            up.write(lines.join('\r\n') + '\r\n\r\n');
            if (head && head.length) up.write(head);
            sock.pipe(up); up.pipe(sock);
        });
        up.on('error', () => sock.destroy());
        sock.on('error', () => up.destroy());
    });
    return new Promise((resolve) => server.listen(9443, '127.0.0.1', () => resolve({ server, ca: path.join(d, 'ca.pem') })));
}

(async () => {
    const name = E.NAME || ('Cloud' + process.platform.slice(0, 3));
    let a, b, mitm;
    try {
        console.log(`cloud check on ${os.type()} ${os.release()}, ${os.hostname()}; node ${process.version}`);
        const r = await fetch(RELAY.origin + '/probe/AAAAAA', { signal: AbortSignal.timeout(15000) });
        check('this PC reaches the relay over HTTPS with its own certificates', r.status === 404, 'HTTP ' + r.status);

        a = await startExe(8499, {});
        const j = await joinAndGreet(8499, name);
        check('the executable joins the room by code and is greeted by the host', j.ok, j.why + (j.peers ? `; ${j.peers} already in the room` : ''));

        if (process.platform === 'win32') {
            mitm = await interceptor();
            b = await startExe(8498, { FH_RELAY_URL: 'https://127.0.0.1:9443' });
            const refused = await joinAndGreet(8498, name + 'X');
            check('an interceptor Windows does not trust is refused', !refused.ok, refused.why);
            const report = await (await fetch('http://127.0.0.1:8498/coop/app/report', { headers: { 'x-fh-app': '1' }, signal: AbortSignal.timeout(15000) })).text();
            const compact = String(E.CODE || '').replace('-', '');
            check('copied report omits the room code after a probe failure', !report.includes(E.CODE) && (!compact || !report.includes(compact)));
            b.kill(); await sleep(500);
            // What an antivirus does when it is installed: its authority goes into Windows' trusted list.
            execFileSync('certutil', ['-addstore', '-f', 'Root', mitm.ca], { stdio: 'pipe' });
            b = await startExe(8498, { FH_RELAY_URL: 'https://127.0.0.1:9443' });
            const through = await joinAndGreet(8498, name + 'AV');
            check('with the interceptor\'s authority in Windows\' trusted list (antivirus HTTPS scanning), it still joins', through.ok, through.why);
        }
    } catch (e) {
        check('no step failed: ' + e.message, false);
    } finally {
        for (const p of [a, b]) if (p) { p.kill(); }
        if (mitm) mitm.server.close();
        if (a && results.includes(false)) console.log('--- executable said\n' + a.out.slice(-2000) + (b ? '\n--- intercepted executable said\n' + b.out.slice(-2000) : ''));
        const failed = results.filter((x) => !x).length;
        console.log(failed ? `${failed} FAILED` : `all ${results.length} passed`);
        process.exit(failed ? 1 : 0);
    }
})();
