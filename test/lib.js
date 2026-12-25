// Shared helpers for the browser-driven tests: start the server, open the
// game in headless Chrome, and reach into the running engine.
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const puppeteer = require('puppeteer-core');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(__dirname, 'out');
const CHROME = process.env.CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';

let nextSavesSeq = 0;
async function startServer(port, env) {
    const tag = port ? String(port) : ('0-' + process.pid + '-' + (++nextSavesSeq));
    const saves = (env && env.FH_SAVES) || path.join(OUT, 'saves-' + tag);
    const data = (env && env.FH_DATA) || path.join(OUT, 'data-' + tag);
    if (!(env && env.FH_SAVES)) fs.rmSync(saves, { recursive: true, force: true });
    if (!(env && env.FH_DATA)) fs.rmSync(data, { recursive: true, force: true });
    // A broken twin (test/twins.js) is put in as Node loads the server.
    const twin = process.env.FH_TWIN ? ['-r', path.join(__dirname, 'twin-hook.js')] : [];
    const mergedEnv = Object.fromEntries(Object.entries({
        ...process.env,
        FH_RELAY: process.env.FH_TEST_RELAY ? null : '0',
        PORT: String(port),
        FH_DATA: data,
        FH_SAVES: saves,
        ...(env || {}),
    }).filter(([, v]) => v !== null));
    const useRust = process.env.FH_SERVER === 'rust' && !process.env.FH_TWIN;
    if (env && env.FH_SETTINGS === null && (internet || env.FH_TEST_DEFAULT_RELAY)) {
        // Both loaders merge the checkout's settings into an otherwise fresh profile.
        // Mirror each package without supplying a relay URL or replacing an upgrade fixture.
        if (!path.resolve(data).startsWith(OUT + path.sep)) throw new Error('Expected a disposable relay test profile');
        if (useRust) {
            mergedEnv.FH_APP_ROOT = path.join(data, 'app');
            fs.mkdirSync(mergedEnv.FH_APP_ROOT, { recursive: true });
            delete mergedEnv.FH_CLIENT_DIR; // Exercise the executable's embedded client.
        } else {
            const settings = path.join(data, 'settings.json');
            fs.mkdirSync(data, { recursive: true });
            if (!fs.existsSync(settings)) fs.writeFileSync(settings, '{"relay":""}\n', { flag: 'wx' });
        }
    }
    const rustBin = path.join(ROOT, 'native', 'target', 'release', process.platform === 'win32' ? 'fh-together.exe' : 'fh-together');
    const proc = spawn(useRust ? rustBin : process.execPath, useRust ? ['--serve'] : [...twin, path.join(ROOT, 'server.js')], {
        // Direct fight video unless a suite asks otherwise (FH_TEST_RELAY=1: every suite with
        // Hide my IP at its default); null leaves a setting at its default.
        env: mergedEnv, stdio: ['ignore', 'pipe', 'pipe'],
    });
    proc.saves = saves;
    proc.dataDir = data;
    proc.port = port;
    proc.stderr.on('data', (d) => process.stderr.write('[server] ' + d));
    await new Promise((resolve, reject) => {
        // A server already on the port (another test, or another project's) is not ours to test against.
        let buf = '';
        proc.stdout.on('data', (d) => {
            buf += String(d);
            const m = /open http:\/\/localhost:(\d+)\//.exec(buf);
            if (buf.includes('already running')) reject(new Error('port ' + port + ' is taken by another server'));
            else if (m) { proc.port = Number(m[1]); resolve(); }
            else if (buf.includes('open http')) resolve();
        });
        proc.on('exit', (code) => reject(new Error('server exited ' + code)));
        setTimeout(() => reject(new Error('server start timeout')), 30000);
    });
    return proc;
}

function alive(pid) {
    try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

const GPU_DIED = 'chrome: its GPU process died';

async function launch() {
    // Profiles left by earlier runs (they exit too soon to remove their own);
    // one still in use by a running test cannot be removed and is skipped.
    fs.mkdirSync(OUT, { recursive: true });
    for (const name of fs.readdirSync(OUT)) {
        const m = /^chrome-profile-(\d+)$/.exec(name);
        if (!m || Number(m[1]) === process.pid || alive(Number(m[1]))) continue;
        try { fs.rmSync(path.join(OUT, name), { recursive: true, force: true }); } catch (e) { /* in use after all */ }
    }
    const profile = path.join(OUT, 'chrome-profile-' + process.pid);
    // The real GPU by default; FH_TEST_GPU=0 renders in software (leaves the card to a game).
    const gl = process.env.FH_TEST_GPU === '0'
        ? ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader']
        : ['--use-angle=d3d11'];
    const browser = await puppeteer.launch({
        executablePath: CHROME,
        headless: 'new',
        args: ['--autoplay-policy=no-user-gesture-required', '--mute-audio', '--window-size=900,700',
            ...gl, '--ignore-gpu-blocklist',
            // Linux under WSL runs everything as root, where Chrome will not start sandboxed.
            ...(process.getuid && process.getuid() === 0 ? ['--no-sandbox'] : []),
            '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows',
            // Chrome's own warnings and errors, read below.
            '--enable-logging=stderr', '--log-level=1',
            // Chrome 158 (installed here 11/23) draws its pages through Skia Graphite on Dawn/D3D, and under it
            // its GPU process dies now and then (exit 34; 11/27 test/gpustress.js: 7 in 717 cycles, 0 in 737
            // without). The launchers turn it off for players too, so the tests draw as players do.
            '--disable-features=SkiaGraphite',
            // After a second GPU crash Chrome blocks WebGL for the site; the game then reloads into its
            // canvas renderer, which draws the people on a black map (11/27). The launchers say this too.
            '--disable-domain-blocking-for-3d-apis'],
        userDataDir: profile,
    });
    // What Chrome says about its GPU process goes into every page's log. On 11/24 that process died
    // in the middle of gates 1 and 2: every page of its browser lost WebGL at once, the game stopped on
    // "The graphics driver reset", and the test only saw a title or a map that never came.
    // Exit code 34 is Chrome giving up on its GPU process after the graphics driver lost the device
    // ("some drivers can't recover from errors"). The suite's stderr says so, for test/run.js.
    browser.pages_ = [];
    const proc = browser.process();
    if (proc && proc.stderr) proc.stderr.on('data', (d) => {
        for (const line of String(d).split('\n')) {
            if (!/gpu|GPU|watchdog|D3D|DXGI|[Dd]evice (lost|removed|hung|reset)|context lost|ANGLE|angle/.test(line) || /CONSOLE/.test(line)) continue;
            for (const p of browser.pages_) p.logs.push('[chrome] ' + line.trim().slice(0, 300));
            if (/GPU process exited unexpectedly/.test(line)) process.stderr.write(GPU_DIED + ': ' + line.trim().slice(0, 200) + '\n');
        }
    });
    return browser;
}

// A broken twin of a client file (test/twins.js): the page is handed that file
// with its fix taken out, whichever server it asks. slow: { 'lobby.js': ms } holds
// those co-op scripts back that long, as a slow PC loads them.
async function serveTwin(page, slow) {
    const { TWINS, twinSource } = require('./twins');
    const t = TWINS[process.env.FH_TWIN];
    const twin = t && t.file.startsWith('client/') ? t.file.slice('client/'.length) : null;
    const late = slow || {};
    const names = [...new Set([twin, ...Object.keys(late)].filter(Boolean))];
    if (!names.length) return;
    const cdp = await page.target().createCDPSession();
    cdp.on('Fetch.requestPaused', (e) => {
        const name = names.find((n) => e.request.url.includes('/coop/' + n));
        const answer = () => (name === twin
            ? cdp.send('Fetch.fulfillRequest', {
                requestId: e.requestId, responseCode: 200,
                responseHeaders: [{ name: 'Content-Type', value: twin.endsWith('.css') ? 'text/css; charset=utf-8' : 'application/javascript; charset=utf-8' }, { name: 'Cache-Control', value: 'no-store' }],
                body: Buffer.from(twinSource(process.env.FH_TWIN, t.file, fs.readFileSync(path.join(ROOT, t.file), 'utf8'))).toString('base64'),
            })
            : cdp.send('Fetch.continueRequest', { requestId: e.requestId })).catch(() => { /* page gone */ });
        setTimeout(answer, late[name] || 0);
    });
    await cdp.send('Fetch.enable', { patterns: names.map((n) => ({ urlPattern: '*/coop/' + n + '*', requestStage: 'Request' })) });
}

// Open one player's tab. Each gets its own incognito context so local storage
// is not shared between the two players.
async function openPlayer(browser, url, label, slow) {
    const context = await browser.createBrowserContext();
    const page = await context.newPage();
    await page.setViewport({ width: 900, height: 700 });
    page.errors = [];
    page.logs = [];
    if (browser.pages_) browser.pages_.push(page);
    page.on('pageerror', (e) => page.errors.push(String(e && e.stack || e)));
    page.on('console', (m) => {
        const text = m.text();
        page.logs.push(`[${m.type()}] ${text}`);
        if (m.type() === 'error') page.errors.push(text);
    });
    page.on('requestfailed', (r) => page.logs.push(`[requestfailed] ${r.url()} ${r.failure() && r.failure().errorText}`));
    page.on('response', (r) => { if (r.status() >= 400) page.logs.push(`[http ${r.status()}] ${r.url()}`); });
    page.label = label;
    // Each player owns its own incognito context. Closing only the tab
    // (Target.closeTarget) leaves that context alive; under parallel load Chrome
    // can delay closing its WebSocket for 8-15+ s after page.close() resolves.
    // Disposing the context tears down its network stack right away.
    const origClose = page.close.bind(page);
    page.close = async function (opts) {
        if (!(opts && opts.runBeforeUnload) && context.id && !context.closed
            && context.targets().filter((t) => t.type() === 'page').length <= 1) {
            return context.close();
        }
        return origClose(opts);
    };
    await serveTwin(page, slow);
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    return page;
}

// The internet gate must exercise the shipped default, even on a developer's PC with
// a local relay or fake tunnel in the environment. Only the explicit tunnel run opts out.
const publicRelay = process.env.FH_TEST_PUBLIC_RELAY === '1';
const publicTunnel = process.env.FH_TEST_TUNNEL === '1';
if (publicRelay && publicTunnel) throw new Error('Select only one internet test mode');
const internet = publicRelay || publicTunnel;
const internetEnv = {
    FH_RELAY_URL: publicTunnel ? 'cloudflare' : null, FH_SETTINGS: null, FH_JOIN: null, FH_RELAY: null,
    FH_TEST_DEFAULT_RELAY: null, FH_TUNNEL_FAKE: null, FH_QUICK_SERVICE: null, FH_NS: null, FH_DOH: null,
};

function relayOrigin() {
    const origin = fs.readFileSync(path.join(ROOT, 'relay', 'default.txt'), 'utf8').trim().replace(/\/+$/, '');
    const u = new URL(origin);
    if (u.protocol !== 'https:' || u.origin !== origin) throw new Error('Expected the shipped HTTPS relay origin');
    return origin;
}

// Check the room on the published service, independently of either game's settings.
async function probeRoom(code, open) {
    const compact = code.replace('-', '');
    const r = await fetch(relayOrigin() + '/probe/' + compact, { redirect: 'error', signal: AbortSignal.timeout(15000) });
    const body = await r.json();
    return r.status === (open ? 200 : 404) && body.ok === open && body.code === compact;
}

// An HTTP probe or a WebSocket upgrade alone can succeed with no game at the other end.
// Use the same build fields as client/net.js. A local room would grant this first player host rights.
async function guestHello(port, socketUrl) {
    const WebSocket = require('ws');
    const build = await (await fetch(`http://localhost:${port}/coop/hello`)).json();
    const query = new URLSearchParams({ fp: build.fp, build: build.build, mod: build.mod, v: build.version });
    return new Promise((resolve, reject) => {
        const ws = new WebSocket(socketUrl + '?' + query, { handshakeTimeout: 10000 });
        const timer = setTimeout(() => fail('timeout'), 15000);
        function fail(reason) {
            clearTimeout(timer);
            reject(new Error('No guest game handshake (' + reason + ')'));
            ws.terminate();
        }
        ws.on('error', (e) => fail(e.code || 'socket error'));
        ws.on('close', (code) => { clearTimeout(timer); reject(new Error('Socket closed before game handshake (' + code + ')')); });
        ws.on('message', (data) => {
            let msg;
            try { msg = JSON.parse(data); } catch (e) { return fail('invalid message'); }
            if (msg.t !== 'hello') return;
            clearTimeout(timer);
            resolve(msg.id > 0 && msg.relayOnly === true && msg.mayDecide === false);
            ws.close();
        });
    });
}

async function checkInvite(app, check, relay) {
    const valid = app.mode === 'online' && app.private === true && (relay
        ? app.relay === true && /^[A-HJ-NP-Z2-9]{3}-[A-HJ-NP-Z2-9]{3}$/.test(app.code) && app.link === app.code
        : !app.relay && /^https:\/\/[a-z0-9-]+\.trycloudflare\.com\/\?k=[0-9a-f]+$/.test(app.link || ''));
    check(relay ? 'the default host gives a private room code' : 'the host is online through a private tunnel', valid);
    check('the invite is ready', app.ready === true);
    if (!valid || !app.ready) throw new Error('No working invite (' + (app.error ? 'hosting failed' : 'not ready') + ')');
    if (relay) check('the published HTTPS relay confirms this exact room', await probeRoom(app.code, true));
}

// The host goes online, privately, the way the Together panel does it, and follows on until
// Cloudflare has published the link. Stopped and started again at once (to change Hide my IP, say):
// the old cloudflared's exit once took the new tunnel's place, and no link came.
// Cloudflare refuses a quick tunnel now and then, more often when several are asked for at once
// (the internet gate brings up three suites together). The app's answer says to try again in a
// minute, and so does this; any other failure is the test's to report.
async function goOnline(port, check) {
    const head = { 'x-fh-app': '1', 'content-type': 'application/json' };
    const online = (on) => fetch(`http://localhost:${port}/coop/app/online`, { method: 'POST', headers: head, body: JSON.stringify({ on, private: true }) }).then((r) => r.json());
    let app;
    for (let tries = 0; tries < 4; tries++) {
        const first = await online(true);
        const stopped = await online(false);
        if (publicRelay) {
            check('the first room was ready before stopping', first.relay && first.ready && !!first.code);
            check('Stop hosting removes the invite', stopped.mode === 'local' && !stopped.link && !stopped.code);
        }
        app = await online(true);
        if (publicRelay || !/gave out no link/.test(app.error || '')) break;
        await sleep(60000);
    }
    for (let i = 0; i < 60 && app.mode === 'online' && !app.ready; i++) {
        await sleep(2000);
        app = await (await fetch(`http://localhost:${port}/coop/app`, { headers: head })).json();
    }
    await checkInvite(app, check, publicRelay);
    return app;
}

async function waitFor(page, fn, timeout, what, ...args) {
    try {
        await page.waitForFunction(fn, { timeout: timeout || 30000, polling: 100 }, ...args);
    } catch (e) {
        const why = e.name === 'TimeoutError' ? 'timed out' : e.message;
        throw new Error(`${page.label}: ${why} waiting for ${what || fn}`, { cause: e });
    }
}

async function shot(page, name) {
    fs.mkdirSync(OUT, { recursive: true });
    const file = path.join(OUT, name + '.png');
    // A picture left open in a viewer is locked; that must not fail a test.
    try { await page.screenshot({ path: file }); } catch (e) { return file + ' (not written: ' + e.code + ')'; }
    return file;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

module.exports = { startServer, launch, openPlayer, goOnline, waitFor, shot, sleep, OUT, ROOT, GPU_DIED,
    internet, internetEnv, publicRelay, relayOrigin, probeRoom, guestHello, checkInvite };
