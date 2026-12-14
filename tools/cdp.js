// Minimal Chrome DevTools Protocol client over ws: launches Chrome/Edge and
// drives one page for tools/bot.js without shipping puppeteer-core (~20 MB).
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { WebSocket } = require('ws');

function parsePort(text) {
    const m = /DevTools listening on ws:\/\/[^:]+:(\d+)/.exec(String(text || ''));
    return m ? Number(m[1]) : 0;
}

async function findPort(proc, userDataDir) {
    return new Promise((resolve, reject) => {
        let settled = false;
        let said = '';
        const done = (port) => {
            if (settled) return;
            settled = true;
            clearInterval(poll);
            clearTimeout(timer);
            resolve(port);
        };
        const fail = (err) => {
            if (settled) return;
            settled = true;
            clearInterval(poll);
            clearTimeout(timer);
            reject(err);
        };
        const onData = (d) => {
            said = (said + d).slice(-4000);
            const port = parsePort(said);
            if (port) done(port);
        };
        if (proc.stderr) proc.stderr.on('data', onData);
        if (proc.stdout) proc.stdout.on('data', onData);
        proc.once('error', (e) => fail(new Error('could not launch browser: ' + e.message)));
        proc.once('exit', (code) => fail(new Error('browser exited (' + code + ') before DevTools opened: ' + said.trim().split('\n').pop())));
        // Fallback: DevToolsActivePort written inside userDataDir on Windows/Flatpak.
        const portFile = userDataDir && path.join(userDataDir, 'DevToolsActivePort');
        const poll = setInterval(() => {
            if (!portFile) return;
            try {
                const lines = fs.readFileSync(portFile, 'utf8').trim().split(/\r?\n/);
                const n = Number(lines[0]);
                if (n > 0) done(n);
            } catch (e) { /* not written yet */ }
        }, 120);
        const timer = setTimeout(() => fail(new Error('browser DevTools port timeout')), 25000);
    });
}

async function pageWsUrl(port) {
    const base = 'http://127.0.0.1:' + port;
    for (let i = 0; i < 60; i++) {
        try {
            const res = await fetch(base + '/json/list', { signal: AbortSignal.timeout(2000) });
            if (res.ok) {
                const targets = await res.json();
                const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
                if (page) return page.webSocketDebuggerUrl;
            }
        } catch (e) { /* starting */ }
        await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('no browser page target found');
}

async function launchOnce(opts) {
    const o = opts || {};
    if (o.userDataDir) fs.mkdirSync(o.userDataDir, { recursive: true });
    // Remove stale DevToolsActivePort before spawning so we never read a previous run's port.
    if (o.userDataDir) { try { fs.unlinkSync(path.join(o.userDataDir, 'DevToolsActivePort')); } catch (e) { /* none */ } }
    const launchArgs = [
        '--remote-debugging-port=0',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-extensions',
        '--disable-sync',
        '--disable-features=Translate,SkiaGraphite',
        '--disable-domain-blocking-for-3d-apis',
        ...(o.userDataDir ? ['--user-data-dir=' + o.userDataDir] : []),
        ...(o.headless ? ['--headless=new'] : []),
        ...(process.getuid && process.getuid() === 0 ? ['--no-sandbox'] : []),
        ...(o.args || []),
    ];
    const proc = spawn(o.executablePath, launchArgs, {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: !!o.headless,
    });

    const killTree = () => {
        try {
            if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
            else proc.kill('SIGKILL');
        } catch (e) { /* already gone */ }
    };

    let ws = null;
    try {
        const port = await findPort(proc, o.userDataDir);
        const wsUrl = await pageWsUrl(port);
        ws = new WebSocket(wsUrl, { maxPayload: 32 * 1024 * 1024 });
        await new Promise((resolve, reject) => {
            ws.once('open', resolve);
            ws.once('error', reject);
        });
    } catch (e) {
        if (ws) try { ws.terminate(); } catch (e2) { /* ignore */ }
        killTree();
        throw e;
    }

    let seq = 0;
    const inflight = new Map();
    const listeners = { console: [], pageerror: [], dom: [] };
    const bindings = new Map();
    let bridgeReady = false;

    const send = (method, params) => new Promise((resolve, reject) => {
        if (!ws || ws.readyState !== WebSocket.OPEN) { reject(new Error('CDP socket closed')); return; }
        const id = ++seq;
        inflight.set(id, { resolve, reject });
        ws.send(JSON.stringify({ id, method, params: params || {} }));
    });

    const bridgeScript = (name) => [
        'window.__cdpSeq = window.__cdpSeq || 0;',
        'window.__cdpPending = window.__cdpPending || {};',
        'window.__cdpResolve = window.__cdpResolve || function (id, ok, val) {',
        '  var p = window.__cdpPending[id]; if (!p) return; delete window.__cdpPending[id];',
        '  if (ok) p[0](val); else p[1](new Error(val || "error"));',
        '};',
        'window[' + JSON.stringify(name) + '] = function () {',
        '  var args = Array.prototype.slice.call(arguments);',
        '  return new Promise(function (resolve, reject) {',
        '    var id = ++window.__cdpSeq; window.__cdpPending[id] = [resolve, reject];',
        '    window.__cdpBridge(JSON.stringify({ id: id, name: ' + JSON.stringify(name) + ', args: args }));',
        '  });',
        '};',
    ].join('\n');

    ws.on('message', (raw) => {
        let m;
        try { m = JSON.parse(raw); } catch (e) { return; }
        if (m.id != null) {
            const p = inflight.get(m.id);
            if (!p) return;
            inflight.delete(m.id);
            if (m.error) p.reject(new Error(m.error.message || 'CDP error'));
            else p.resolve(m.result || {});
            return;
        }
        if (m.method === 'Page.domContentEventFired') {
            for (const fn of listeners.dom.splice(0)) fn();
        } else if (m.method === 'Runtime.consoleAPICalled') {
            const args = (m.params && m.params.args) || [];
            const text = args.map((a) => (a.value !== undefined ? String(a.value) : (a.description || ''))).join(' ');
            const type = (m.params && m.params.type) || 'log';
            for (const fn of listeners.console) fn({ type: () => type, text: () => text });
        } else if (m.method === 'Runtime.exceptionThrown') {
            const d = (m.params && m.params.exceptionDetails) || {};
            const ex = d.exception || {};
            const msg = ex.description || ex.value || d.text || 'Script error';
            const err = Object.assign(new Error(String(msg).split('\n')[0]), { stack: String(msg) });
            for (const fn of listeners.pageerror) fn(err);
        } else if (m.method === 'Runtime.bindingCalled' && m.params && m.params.name === '__cdpBridge') {
            let call;
            try { call = JSON.parse(m.params.payload); } catch (e) { return; }
            const fn = bindings.get(call.name);
            Promise.resolve().then(() => (fn ? fn.apply(null, call.args || []) : null)).then(
                (val) => send('Runtime.evaluate', { expression: 'window.__cdpResolve && window.__cdpResolve(' + Number(call.id) + ', true, ' + JSON.stringify(val === undefined ? null : val) + ')' }).catch(() => {}),
                (err) => send('Runtime.evaluate', { expression: 'window.__cdpResolve && window.__cdpResolve(' + Number(call.id) + ', false, ' + JSON.stringify(String(err && err.message || err)) + ')' }).catch(() => {})
            );
        }
    });
    ws.on('close', () => {
        for (const p of inflight.values()) p.reject(new Error('CDP socket closed'));
        inflight.clear();
    });

    await send('Page.enable');
    await send('Runtime.enable');
    if (o.defaultViewport && o.defaultViewport.width && o.defaultViewport.height) {
        await send('Emulation.setDeviceMetricsOverride', {
            width: o.defaultViewport.width,
            height: o.defaultViewport.height,
            deviceScaleFactor: 1,
            mobile: false,
        }).catch(() => {});
    }

    const page = {
        on(ev, fn) { if (listeners[ev]) listeners[ev].push(fn); },
        async exposeFunction(name, fn) {
            bindings.set(name, fn);
            if (!bridgeReady) {
                bridgeReady = true;
                await send('Runtime.addBinding', { name: '__cdpBridge' });
            }
            const src = bridgeScript(name);
            await send('Page.addScriptToEvaluateOnNewDocument', { source: src });
            await send('Runtime.evaluate', { expression: src }).catch(() => {});
        },
        async goto(url) {
            const loaded = new Promise((resolve) => {
                const timer = setTimeout(resolve, 30000);
                listeners.dom.push(() => { clearTimeout(timer); resolve(); });
            });
            await send('Page.navigate', { url });
            await loaded;
        },
        async evaluate(fnOrExpr, ...args) {
            const serialized = args.map((a) => (a === undefined ? 'undefined' : JSON.stringify(a))).join(',');
            const expression = typeof fnOrExpr === 'function' ? '(' + fnOrExpr.toString() + ')(' + serialized + ')' : String(fnOrExpr);
            const res = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
            if (res.exceptionDetails) {
                const d = res.exceptionDetails;
                throw new Error((d.exception && (d.exception.description || d.exception.value)) || d.text || 'evaluate error');
            }
            return res.result ? res.result.value : undefined;
        },
        async waitForFunction(fn, waitOpts, ...args) {
            const wo = waitOpts || {};
            const timeout = wo.timeout || 30000;
            const polling = wo.polling || 250;
            const deadline = Date.now() + timeout;
            for (;;) {
                try {
                    const ok = await page.evaluate(fn, ...args);
                    if (ok) return ok;
                } catch (e) { /* page navigating or not ready yet */ }
                if (Date.now() >= deadline) throw new Error('waitForFunction timed out after ' + timeout + ' ms');
                await new Promise((r) => setTimeout(r, polling));
            }
        },
    };

    return {
        process: () => proc,
        pages: async () => [page],
        newPage: async () => page,
        async close() {
            if (ws) { try { ws.close(); } catch (e) { /* ignore */ } ws = null; }
            killTree();
        },
    };
}

async function launch(opts) {
    for (let attempt = 0; ; attempt++) {
        try {
            return await launchOnce(opts);
        } catch (e) {
            const msg = String(e && e.message || e);
            if (attempt >= 4 || !/ProcessSingleton|exited \(21\)/.test(msg)) throw e;
            await new Promise((r) => setTimeout(r, 1000));
        }
    }
}

module.exports = { launch };
