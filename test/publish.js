// A new link Cloudflare has not published yet (on a bad day, for minutes):
// the host is not handed a link that does not work yet, it is copied as soon
// as it does; a friend who pastes a link too soon is told to try again in a
// minute, not that nobody is hosting. "As soon as it does" is asked of
// trycloudflare.com's own nameservers: a public resolver asked too early kept
// the link from him for 90 s (10/20).
const { startServer, launch, openPlayer, waitFor } = require('./lib');
const { checker } = require('./common');

const HOST = 8484, FRIEND = 8584, DNS = 8684, REFUSED = 8785, SERVICE = 8885, ZONE = 8721, DEAF = 8722;
const { addressIn, whyStopped, Tunnel } = require('../tools/tunnel');
const dgram = require('dgram');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const panel = (p) => p.evaluate(() => {
    const box = document.getElementById('coop-together');
    const el = box.querySelector('[data-part=link]');
    return { status: box.querySelector('.status').textContent, why: box.querySelector('.why').textContent, linkShown: !el.hidden, link: box.querySelector('[data-field=link]').value };
});

(async () => {
    const check = checker();
    // What cloudflared 2026.10.0 says, word for word: with an address, and when Cloudflare is out of reach.
    const box = 'INF |  https://pads-through-samba-context.trycloudflare.com                                      |';
    const unreachable = 'failed to request quick Tunnel: Post "https://api.trycloudflare.com/tunnel": context deadline exceeded (Client.Timeout exceeded while awaiting headers)';
    check('the tunnel\'s address is read from what cloudflared says', addressIn('INF Requesting new quick Tunnel on trycloudflare.com...\n' + box) === 'https://pads-through-samba-context.trycloudflare.com');
    check('...and Cloudflare\'s own service, named in its errors, is never taken for it', addressIn('INF Requesting new quick Tunnel on trycloudflare.com...\n' + unreachable) === '');
    check('Cloudflare out of reach is put in words', /could not be reached.*internet connection/.test(whyStopped(1, unreachable))
        && /busy day/.test(whyStopped(1, 'quick tunnel provisioning failed with status 429')));

    // Stop hosting then Host online at once: the old cloudflared exiting late must not abort the new tunnel.
    {
        const EventEmitter = require('events');
        const cp = require('child_process');
        const origSpawn = cp.spawn;
        const procs = [];
        let mt = null;
        const tunnelPath = require.resolve('../tools/tunnel');
        let u1 = '', u2 = '', dropped = 0;
        try {
            cp.spawn = () => {
                const p = new EventEmitter();
                p.stderr = new EventEmitter();
                p.kill = () => {};
                procs.push(p);
                return p;
            };
            delete require.cache[tunnelPath];
            const { Tunnel: MockTunnel } = require('../tools/tunnel');
            mt = new MockTunnel(8420);
            mt.onDrop = () => { dropped++; };
            const p1 = mt.start();
            const waitP1 = Date.now() + 5000;
            while (procs.length < 1 && Date.now() < waitP1) await sleep(5);
            if (procs[0]) procs[0].stderr.emit('data', Buffer.from('INF |  https://first-restart-test.trycloudflare.com  |\n'));
            u1 = await p1;
            mt.stop();
            const p2 = mt.start();
            const waitP2 = Date.now() + 5000;
            while (procs.length < 2 && Date.now() < waitP2) await sleep(5);
            procs[0].emit('exit', 1);
            if (procs[1]) procs[1].stderr.emit('data', Buffer.from('INF |  https://second-restart-test.trycloudflare.com  |\n'));
            u2 = await Promise.race([p2.catch((e) => 'ERR:' + e.message), sleep(1000).then(() => 'TIMEOUT')]);
        } finally {
            if (mt) mt.stop();
            cp.spawn = origSpawn;
            delete require.cache[tunnelPath];
        }
        check('restarting hosting at once survives the old tunnel process exiting late',
            u1 === 'https://first-restart-test.trycloudflare.com' && u2 === 'https://second-restart-test.trycloudflare.com' && dropped === 0,
            JSON.stringify({ u1, u2, dropped }));
    }

    // Cloudflare's service refuses a new address (as it does when busy, or after many in a
    // short time): the real cloudflared is told so by a stand-in, and the panel says what to do.
    const service = require('http').createServer((req, res) => { res.writeHead(429, { 'Content-Type': 'text/plain' }); res.end('error code: 1015'); });
    await new Promise((r) => service.listen(SERVICE, '127.0.0.1', r));
    // Cloudflare's DNS, standing in: a name does not exist until it is published.
    const published = new Set();
    // trycloudflare.com's own nameservers, asked over UDP as the tunnel asks them. They remember nothing.
    const zoneAsked = {};
    let aliasOnly = false, aliasReplies = 0;
    const zone = dgram.createSocket('udp4');
    zone.on('message', (q, from) => {
        let at = 12;
        const labels = [];
        while (q[at]) { labels.push(q.toString('latin1', at + 1, at + 1 + q[at])); at += q[at] + 1; }
        const name = labels.join('.').toLowerCase();
        zoneAsked[name] = (zoneAsked[name] || 0) + 1;
        const yes = published.has(name);
        const alias = aliasOnly && name === 'localhost' && !yes;
        if (alias) aliasReplies++;
        const head = Buffer.alloc(12);
        q.copy(head, 0, 0, 2);
        head.writeUInt16BE(0x8400 | (q.readUInt16BE(2) & 0x0100) | (yes || alias ? 0 : 3), 2); // an authoritative answer, or "no such name"
        head.writeUInt16BE(1, 4);
        head.writeUInt16BE(yes || alias ? 1 : 0, 6);
        // CNAME localhost -> a.localhost, without any IPv4 address for it.
        const answer = alias ? Buffer.from([0xc0, 12, 0, 5, 0, 1, 0, 0, 0, 60, 0, 4, 1, 97, 0xc0, 12])
            : yes ? Buffer.from([0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, 127, 0, 0, 1]) : Buffer.alloc(0);
        zone.send(Buffer.concat([head, q.subarray(12, at + 5), answer]), from.port, from.address);
    });
    await new Promise((r) => zone.bind(ZONE, '127.0.0.1', r));
    // A public resolver over HTTPS (1.1.1.1): asked about a name before it exists, it went on
    // saying so for about a minute after it did (10/20).
    const dohAsked = {}, nxAt = {};
    let nxMemory = 60000;
    let probes = 0, reachable = false;
    const dns = require('http').createServer((req, res) => {
        if (req.url === '/coop/hello') {
            probes++;
            res.writeHead(reachable ? 403 : 200);
            res.end(reachable ? 'Ask the host for the full link.' : '<html>Sign in to this network</html>');
            return;
        }
        const name = new URL(req.url, 'http://x').searchParams.get('name');
        if (name === '127.0.0.1') { res.writeHead(503); res.end(); return; }
        dohAsked[name] = (dohAsked[name] || 0) + 1;
        const remembered = Date.now() - (nxAt[name] || -Infinity) < nxMemory;
        const yes = published.has(name) && !remembered;
        if (!yes && !remembered) nxAt[name] = Date.now();
        res.setHeader('Content-Type', 'application/dns-json');
        res.end(JSON.stringify(yes ? { Status: 0, Answer: [{ type: 1, data: '127.0.0.1' }] } : { Status: 3 }));
    });
    await new Promise((r) => dns.listen(DNS, '127.0.0.1', r));

    // Start the watch in the past. The tunnel has registered with an edge, but
    // neither registration nor 90 seconds passing publishes the invite in DNS.
    function watchLate(t) {
        const now = Date.now;
        Date.now = () => now() - 95000;
        try { t.watchPublished(); } finally { Date.now = now; }
    }
    {
        process.env.FH_NS = '127.0.0.1:' + ZONE;
        const name = 'delayed-zone.invalid';
        const t = new Tunnel(0);
        t.url = 'https://' + name;
        t.registered = true;
        let copies = 0;
        t.onReady = () => { copies++; };
        watchLate(t);
        const start = Date.now();
        while (!zoneAsked[name] && !t.ready && Date.now() - start < 3000) await sleep(50);
        await sleep(200);
        check('after 90s registration cannot override a missing DNS name', !t.ready && !copies && zoneAsked[name] > 0,
            JSON.stringify({ ready: t.ready, copies, queries: zoneAsked[name] || 0 }));
        published.add(name);
        const t0 = Date.now();
        while (!t.ready && Date.now() - t0 < 8000) await sleep(100);
        check('a late publication makes the original invite ready exactly once', t.ready && copies === 1 && zoneAsked[name] >= 2);
        t.stop();
        delete process.env.FH_NS;
    }

    // Where nothing answers on UDP port 53 (blocked here), DNS over HTTPS is asked instead, and
    // still waited for. Which server is asked is the point here, so this resolver remembers nothing.
    const deaf = dgram.createSocket('udp4');
    await new Promise((r) => deaf.bind(DEAF, '127.0.0.1', r));
    {
        nxMemory = 0;
        process.env.FH_NS = '127.0.0.1:' + DEAF;
        process.env.FH_DOH = `http://127.0.0.1:${DNS}/dns-query`;
        const blocked = new Tunnel(0);
        blocked.url = `http://127.0.0.1:${DNS}`;
        blocked.registered = true;
        blocked.watchPublished();
        const name = 'blocked-port-zz9q.trycloudflare.com';
        const t = new Tunnel(0);
        t.url = 'https://' + name;
        t.registered = true;
        watchLate(t);
        const t0 = Date.now();
        while (!dohAsked[name] && !t.ready && Date.now() - t0 < 20000) await sleep(100);
        const fellBack = Date.now() - t0;
        while (!t.ready && dohAsked[name] < 2 && Date.now() - t0 < 20000) await sleep(100);
        check('after 90s DNS over HTTPS still holds the link while it says no such name', !t.ready && dohAsked[name] >= 2,
            'over HTTPS after ' + (fellBack / 1000).toFixed(1) + ' s, asked ' + (dohAsked[name] || 0) + 'x, ready ' + t.ready);
        published.add(name);
        const t1 = Date.now();
        while (!t.ready && Date.now() - t1 < 10000) await sleep(100);
        check('...and handed out once it answers', t.ready && dohAsked[name] >= 3, ((Date.now() - t1) / 1000).toFixed(1) + ' s');
        t.stop();
        while (!probes && !blocked.ready && Date.now() - t0 < 25000) await sleep(100);
        check('when DNS checks fail a sign-in page cannot confirm the invite', probes > 0 && !blocked.ready);
        reachable = true;
        const retry = Date.now();
        while (!blocked.ready && Date.now() - retry < 7000) await sleep(100);
        check('the game answering the keyless check confirms the link even with DNS checks blocked', blocked.ready && probes >= 2);
        blocked.stop();
        delete process.env.FH_NS;
        delete process.env.FH_DOH;
        nxMemory = 60000;
    }

    const host = await startServer(HOST, { FH_TUNNEL_FAKE: `http://localhost:${HOST}`, FH_NS: '127.0.0.1:' + ZONE, FH_DOH: `http://127.0.0.1:${DNS}/dns-query`, FH_TUNNEL_FAKE_DROP: '8000' });
    const friend = await startServer(FRIEND);
    const refused = await startServer(REFUSED, { FH_QUICK_SERVICE: `http://127.0.0.1:${SERVICE}` });
    const browser = await launch();
    let a, b, c;
    try {
        c = await openPlayer(browser, `http://localhost:${REFUSED}/?name=Cy`, 'refused');
        await waitFor(c, () => window.SceneManager && SceneManager._scene instanceof Scene_Title && window.Coop && Coop.connected && window.Coop.together, 90000, 'title');
        await c.evaluate(() => { Coop.together.open(); Coop.together.act('online'); });
        await waitFor(c, () => /Could not go online/.test(document.querySelector('#coop-together .why').textContent), 60000, 'refused host is answered');
        const no = await panel(c);
        const hostErrorBelowHost = (page) => page.evaluate(() => {
            const box = document.querySelector('#coop-together.open');
            const host = box.querySelector('[data-part=host]').getBoundingClientRect();
            const join = box.querySelector('[data-part=join]').getBoundingClientRect();
            const error = box.querySelector('.why').getBoundingClientRect();
            const panel = box.getBoundingClientRect();
            return error.height > 0 && host.height > 0 && join.height > 0 &&
                error.top >= host.bottom - 2 && error.bottom <= join.top + 2 && error.bottom <= panel.bottom;
        });
        check('a host Cloudflare gives no address is told to try again, not left waiting',
            /Try again in a minute/.test(no.why) && /Just you/.test(no.status) && !no.linkShown && await hostErrorBelowHost(c), JSON.stringify(no));

        a = await openPlayer(browser, `http://localhost:${HOST}/?name=Ann`, 'host');
        b = await openPlayer(browser, `http://localhost:${FRIEND}/?name=Bo`, 'friend');
        for (const p of [a, b]) await waitFor(p, () => window.SceneManager && SceneManager._scene instanceof Scene_Title && window.Coop && Coop.connected && window.Coop.together, 90000, 'title');
        await a.browserContext().overridePermissions(`http://localhost:${HOST}`, ['clipboard-read', 'clipboard-write', 'clipboard-sanitized-write']);

        await a.evaluate(async () => {
            await navigator.clipboard.writeText('before hosting');
            Coop.together.open();
            Coop.together.act('online');
        });
        await waitFor(a, () => !document.querySelector('#coop-together [data-do=offline]').hidden
            && !/^Going online/.test(document.querySelector('#coop-together .status').textContent), 20000, 'hosting started');
        const early = await panel(a);
        check('a pending invite tells the host to wait and leaves the field and clipboard alone',
            !early.linkShown && !early.link && /^Waiting for Cloudflare/.test(early.status)
            && await a.evaluate(() => navigator.clipboard.readText()) === 'before hosting', JSON.stringify(early));
        // Still unpublished a few seconds on, and trycloudflare.com's nameservers are being asked meanwhile.
        await sleep(6000);
        const still = await panel(a);
        check('...nor while its nameservers still say the name does not exist', !still.linkShown && zoneAsked.localhost >= 2, JSON.stringify(still) + ' asked ' + zoneAsked.localhost + 'x');
        aliasOnly = true;
        const until = Date.now() + 5000;
        while (aliasReplies < 2 && Date.now() < until) await sleep(100);
        const alias = await panel(a);
        check('an alias alone cannot publish or copy the invite', aliasReplies >= 2 && !alias.linkShown && !alias.link
            && /^Waiting for Cloudflare/.test(alias.status) && await a.evaluate(() => navigator.clipboard.readText()) === 'before hosting',
            'CNAME replies ' + aliasReplies);
        published.add('localhost');
        const t0 = Date.now();
        const copied = await waitFor(a, () => /Link copied/.test(document.querySelector('#coop-together .why').textContent), 20000, 'the link is copied once it works').then(() => true, () => false);
        const secs = (Date.now() - t0) / 1000;
        check('it is copied within seconds of Cloudflare publishing it, not a minute later', copied && secs < 6, copied ? secs.toFixed(1) + ' s' : 'not within 20 s');
        check('...and the public resolver was never asked (it would have remembered "no such name" for a minute)', !dohAsked.localhost, 'asked ' + (dohAsked.localhost || 0) + 'x');
        const later = await panel(a);
        const clip = await a.evaluate(() => navigator.clipboard.readText());
        check('once it works it is shown and copied', later.linkShown && /^Online\. Send/.test(later.status) && clip === later.link && /\?k=[0-9a-f]{16}$/.test(clip), JSON.stringify(later) + ' clipboard ' + clip);

        // A friend pastes a quick-tunnel link that does not exist (yet).
        await b.setViewport({ width: 1024, height: 540 });
        await b.evaluate(() => { Coop.together.open(); document.querySelector('#coop-together [data-field=join]').value = 'https://not-published-yet-zz9q.trycloudflare.com/?k=0123456789abcdef'; Coop.together.act('join'); });
        await waitFor(b, () => document.querySelector('#coop-together .why').textContent && !/Joining/.test(document.querySelector('#coop-together .why').textContent), 20000, 'the friend is answered');
        const said = (await panel(b)).why;
        check('a friend who pastes it too soon is told to try again in a minute', /not live yet.*Try again in a minute/.test(said), said);

        check('the whole link error and the room code alternative fit beside the invite', /ask the host for a room code/i.test(said) &&
            await b.evaluate(() => {
                const box = document.querySelector('#coop-together.open');
                const input = box.querySelector('[data-field=join]').getBoundingClientRect();
                const error = box.querySelector('.why').getBoundingClientRect();
                const panel = box.getBoundingClientRect();
                return input.top >= panel.top && error.height > 0 && error.top >= input.bottom && error.bottom <= panel.bottom;
            }));

        // The host's tunnel drops by itself (FH_TUNNEL_FAKE_DROP): friends hold a dead link now.
        await waitFor(a, () => /stopped working/.test(document.querySelector('#coop-together .why').textContent), 30000, 'the host is told the link died');
        const dead = await panel(a);
        check('a host whose tunnel dropped is told to host again and send the new link', /Create a new invite/.test(dead.why) && /Just you/.test(dead.status) && !dead.linkShown
            && await hostErrorBelowHost(a) && await a.evaluate(() => /stopped working/.test(document.getElementById('coop-toast').textContent)), JSON.stringify(dead));
    } catch (e) { console.error(e); check('test ran to the end', false); }
    const code = check.finish([a, b, c].filter(Boolean));
    await browser.close();
    host.kill(); friend.kill(); refused.kill(); dns.close(); service.close(); zone.close(); deaf.close();
    process.exit(code);
})();
