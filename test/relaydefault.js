// The same Host button on a fresh install, after an upgrade, and during an outage.
// Only the service addresses are stand-ins. Both apps run the real relay clients.
const fs = require('fs');
const path = require('path');
const http = require('http');
const dgram = require('dgram');
const { WebSocketServer } = require('ws');
const { once } = require('events');
const { startRelay } = require('../relay/server');
const { startServer, launch, openPlayer, waitFor, sleep, OUT } = require('./lib');
const { checker } = require('./common');
const { titleReady, lobbyInFront, clickLobby } = require('./lobbylib');

const check = checker();
const apps = [], pages = [];
const local = (port) => 'http://127.0.0.1:' + port;
const fake = 'http://localhost:9999';
const host = { on: true, private: true };
const join = (link) => ({ link, fromTitle: true });
const codeReady = (s) => s.mode === 'online' && s.ready && s.relay && !s.cloudflareFallback &&
    /^[A-Z2-9]{3}-[A-Z2-9]{3}$/.test(s.code) && s.link === s.code;
const linkReady = (s) => s.mode === 'online' && s.ready && s.private && !s.relay && !s.code &&
    s.link.startsWith(fake + '/') && /\?k=[0-9a-f]{16}$/.test(s.link);

async function app(primary, setting, env) {
    fs.mkdirSync(OUT, { recursive: true });
    const dir = fs.mkdtempSync(path.join(OUT, 'relaydefault-'));
    if (setting !== undefined) fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ relay: setting }));
    const proc = await startServer(0, {
        FH_DATA: dir, FH_SETTINGS: null, FH_JOIN: null, FH_RELAY: null, FH_RELAY_URL: null,
        FH_TEST_DEFAULT_RELAY: primary, FH_TUNNEL_FAKE: fake, FH_TUNNEL_FAKE_DROP: null,
        FH_QUICK_SERVICE: null, FH_NS: null, FH_DOH: null, ...env,
    });
    apps.push(proc);
    const origin = 'http://localhost:' + proc.port;
    const api = async (route = '', body) => {
        const r = await fetch(origin + '/coop/app' + route, {
            method: body ? 'POST' : 'GET', headers: { 'x-fh-app': '1', 'content-type': 'application/json' },
            body: JSON.stringify(body), signal: AbortSignal.timeout(20000),
        });
        return r.json();
    };
    return { origin, api };
}

// Answer the tunnel's actual A queries locally. Hold publication past the /online reply.
const dns = dgram.createSocket('udp4');
let published = false, asked = 0;
dns.on('message', (q, from) => {
    asked++;
    let end = 12;
    while (q[end]) end += q[end] + 1;
    const reply = Buffer.from(q.subarray(0, end + 5));
    reply.writeUInt16BE(published ? 0x8400 : 0x8403, 2);
    reply.writeUInt16BE(published ? 1 : 0, 6);
    reply.fill(0, 8, 12);
    const address = Buffer.from([0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, 127, 0, 0, 1]);
    dns.send(published ? Buffer.concat([reply, address]) : reply, from.port, from.address);
});

let refuse = false, attempts = 0, probes = 0, probeReply;
const silent = new WebSocketServer({ noServer: true });
const outage = http.createServer((req, res) => {
    if (req.url.startsWith('/probe/')) {
        probes++;
        if (probeReply) return probeReply(req, res);
    }
    res.writeHead(503).end();
});
outage.on('upgrade', (req, socket, head) => {
    if (!refuse) return silent.handleUpgrade(req, socket, head, (ws) => silent.emit('connection', ws));
    if (req.url === '/host') attempts++;
    socket.end('HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
});

let browser, relay;
async function run() {
    relay = await startRelay(0);
    const port = relay.port, primary = local(port);
    dns.bind(0, '127.0.0.1');
    await once(dns, 'listening');
    const fresh = await app(primary);
    const first = await fresh.api('/online', host);
    check('a fresh Host creates a real room on the default relay', codeReady(first) && relay.rooms.has(first.code.replace('-', '')));
    if (!codeReady(first)) return;
    await fresh.api('/online', { on: false, private: true });

    const delayed = { FH_NS: '127.0.0.1:' + dns.address().port, FH_DOH: primary + '/dns-query' };
    const upgraded = await app(primary, '', delayed);
    browser = await launch();
    const a = await openPlayer(browser, upgraded.origin + '/?name=Ann', 'host');
    pages.push(a);
    await waitFor(a, titleReady, 90000, 'title');
    await a.evaluate(() => {
        window.copies = [];
        navigator.clipboard.writeText = async (text) => { window.copies.push(text); };
        Coop.together.open();
    });
    const click = async (what) => {
        const [response] = await Promise.all([
            a.waitForResponse((r) => r.url().endsWith('/coop/app/online') && r.request().method() === 'POST' &&
                JSON.parse(r.request().postData()).on === (what !== 'offline'), { timeout: 25000 }),
            a.click('#coop-together [data-do=' + what + ']'),
        ]);
        return response.json();
    };
    const stop = async () => {
        const state = await click('offline');
        await waitFor(a, () => !document.querySelector('#coop-together [data-do=online]').hidden, 5000, 'host controls');
        return state;
    };
    const panel = () => a.evaluate(() => {
        const field = (key) => document.querySelector('#coop-together [data-field=' + key + ']');
        return {
            code: field('code').textContent, codeShown: !!field('code').offsetWidth,
            link: field('link').value, shown: !!field('link').offsetWidth, copies: window.copies,
            copy: document.querySelector('#coop-together [data-do=copy]').innerText.trim(),
            status: document.querySelector('#coop-together .status').textContent,
        };
    });
    const online = await click('online');
    check('an existing blank relay setting also selects room codes', codeReady(online) && online.private && !asked);
    if (!codeReady(online)) return;
    await waitFor(a, () => window.copies.length, 5000, 'first copy');
    const before = await panel();
    check('the code appears once with Copy code and reaches the clipboard', before.codeShown && before.code === online.code &&
        !before.shown && before.copy === 'Copy code' && before.link === online.code && before.copies.length === 1 && before.copies[0] === online.code);
    const friend = await fresh.api('/join', join(online.code));
    check('a clean install accepts the upgraded host’s code', friend.mode === 'joined');
    if (friend.mode !== 'joined') return;
    const b = await openPlayer(browser, fresh.origin + '/?name=Bo', 'guest');
    pages.push(b);
    // A named socket can join while the guest is still loading the title scene.
    await waitFor(b, titleReady, 90000, 'guest title');
    for (const [page, name] of [[a, 'Bo'], [b, 'Ann']]) {
        await waitFor(page, (n) => window.Coop && Coop.connected && Array.from(Coop.peers.values()).some((p) => p.name === n), 20000, 'peer ' + name, name);
    }
    check('both players see each other through the default relay', relay.rooms.get(online.code.replace('-', '')).joiners.size === 1);
    check('a guest arriving reveals the host lobby', await lobbyInFront(a));
    check('the guest reaches the lobby after startup', await lobbyInFront(b));
    await clickLobby(a, '[data-do=together]');
    await waitFor(a, () => Coop.together.isOpen(), 5000, 'host reopens Together');
    await b.close();
    check('the guest can leave the room', (await fresh.api('/leave', { fromTitle: true })).mode === 'local');

    const manual = await app(primary, ' CloUdFlare ');
    const link = await manual.api('/online', host);
    check('the Cloudflare preference applies only to hosting', linkReady(link) && link.cloudflareDefault && !link.cloudflareFallback &&
        (await manual.api('/join', join(online.code))).mode === 'joined');
    check('the Cloudflare guest can leave the room', (await manual.api('/leave', { fromTitle: true })).mode === 'local');

    // Never silently replace a room that already has a shared code with a different invite.
    relay.rooms.get(online.code.replace('-', '')).host.terminate();
    await waitFor(a, () => !document.querySelector('#coop-together [data-do=online]').hidden, 8000, 'room dropped');
    const lost = await upgraded.api(), afterDrop = await panel();
    check('a lost room goes local and clears the invite without switching providers',
        lost.mode === 'local' && lost.droppedAt && !lost.ready && !lost.code && !lost.link && !lost.cloudflareFallback && !asked &&
        !afterDrop.codeShown && !afterDrop.code && !afterDrop.shown && !afterDrop.link && afterDrop.copies.length === 1 &&
        await a.evaluate(() => /room disconnected/i.test(document.querySelector('#coop-together .why').textContent)));
    await relay.close();
    relay = null;

    // Keep the same client and primary address. A refused connection must not leave a stale code.
    outage.listen(port, '127.0.0.1');
    await once(outage, 'listening');
    // Stop in Together after the handshake but before the code arrives.
    const connection = () => once(silent, 'connection', { signal: AbortSignal.timeout(8000) });
    const connected = connection();
    const creating = click('online').catch(() => ({}));
    await connected;
    const stopped = await stop();
    const cancelled = await creating;
    check('Stop cancels a pending room without starting Cloudflare', [stopped, cancelled, await upgraded.api()].every((s) =>
        s.mode === 'local' && !s.link && !s.code && !s.cloudflareFallback) && !asked && (await panel()).copies.length === 1);

    const stalled = await app(primary);
    const opened = connection();
    const timed = stalled.api('/online', host).catch(() => ({}));
    await opened;
    refuse = true;
    const pending = await click('online');
    check('a 503 starts the private backup and waits for publication', attempts === 1 && asked > 0 && pending.private &&
        pending.mode === 'online' && pending.cloudflareFallback && !pending.ready && !pending.code);
    if (!pending.cloudflareFallback) return;
    await waitFor(a, () => /Cloudflare/.test(document.querySelector('#coop-together .status').textContent), 5000, 'pending backup');
    const early = await panel();
    check('pending backup clears the code and leaves the clipboard alone', /Cloudflare/.test(early.status) &&
        !early.codeShown && !early.code && !early.shown && !early.link && early.copies.length === 1 && early.copies[0] === online.code);
    published = true;
    await waitFor(a, () => window.copies.length >= 2, 8000, 'backup copy');
    const ready = await upgraded.api(), later = await panel();
    check('one published backup link replaces the room code', linkReady(ready) && ready.cloudflareFallback && !later.codeShown &&
        !later.code && later.shown && later.copy === 'Copy link' && /Cloudflare/.test(later.status) &&
        later.link === ready.link && later.copies.length === 2 && later.copies[1] === ready.link);
    await stop();
    const timeout = await timed;
    check('a WebSocket that never issues a code also reaches the backup', timeout.cloudflareFallback && linkReady(timeout));
    const deadline = Date.now() + 3000;
    while (silent.clients.size && Date.now() < deadline) await sleep(50);
    check('cancelled and timed out relay connections both close', silent.clients.size === 0);
    for (const ws of silent.clients) ws.terminate();
    await new Promise((resolve) => outage.close(resolve));
    relay = await startRelay(port);
    const recovered = await click('online');
    check('the next Host tries room codes again', codeReady(recovered) && relay.rooms.has(recovered.code.replace('-', '')));
    if (!codeReady(recovered)) return;
    await waitFor(a, () => window.copies.length >= 3, 5000, 'recovered copy');
    outage.listen(0, '127.0.0.1');
    await once(outage, 'listening');
    const forced = await app(local(outage.address().port), 'cloudflare', { FH_RELAY_URL: ' ' + primary + '/ ' });
    const overridden = await forced.api('/online', host);
    check('an explicit environment URL overrides the tunnel preference and default address',
        codeReady(overridden) && relay.rooms.has(overridden.code.replace('-', '')));
    const custom = await app(primary, local(outage.address().port), { FH_RELAY_URL: '   ' });
    const rejected = await custom.api('/online', host);
    check('a custom relay failure stays private to that relay', attempts === 2 && !!rejected.error && (await custom.api()).mode === 'local');
    const wrong = recovered.code === 'ABC-234' ? 'DEF567' : 'ABC234';
    for (const [reason, reply] of [
        ['503 even when the default has the room', null],
        ['a sign-in page', (_, res) => res.writeHead(200, { 'Content-Type': 'text/html' }).end('<html>Sign in</html>')],
        ['a redirect to the working room', (req, res) => res.writeHead(302, { Location: primary + req.url }).end()],
        ['a valid answer for a different code', (_, res) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true, code: wrong }))],
    ]) {
        probeReply = reply;
        const count = probes;
        const refused = await custom.api('/join', join(recovered.code));
        check('a custom relay guest stays local after ' + reason, probes === count + 1 && !!refused.error && (await custom.api()).mode === 'local');
    }
    await stop();
    await a.click('#coop-together [data-do=more]');
    const explicit = await click('cloudflare');
    check('the Cloudflare button works even with a healthy primary', linkReady(explicit) && !explicit.cloudflareFallback);
}

(async () => {
    try { await run(); } catch (e) { console.error(e); check('test ran to the end', false); }
    const code = check.finish(pages);
    if (browser) await browser.close();
    for (const p of apps) p.kill();
    for (const ws of silent.clients) ws.terminate();
    silent.close();
    outage.close();
    dns.close();
    if (relay) await relay.close();
    process.exit(code);
})();
