// A player whose antivirus or office network intercepts HTTPS ("certificate mismatch").
//
// Antivirus "HTTPS scanning" (Avast, AVG, Kaspersky, ESET...) and office proxies take over
// every secure connection and show their own certificate, signed by an authority they add
// to the system's trusted list. Browsers then work; a program that trusts only a list of
// its own does not. This runs on a second PC (test/friendpc.js) whose connections to the
// relay go through such an interceptor, and checks both servers a player can run there:
// the Node one (Linux download) and the Rust one (the Windows executable's code, built
// for Linux). Each must join a real room and host one with the interceptor trusted, and
// must refuse the relay when the interceptor's authority is not trusted (an attacker).
//
//   node test/intercept.js                     this checkout (candidate download + Rust build)
//   node test/intercept.js --zip Z --rust R    given builds
//   node test/intercept.js --zip Z --rust R --expect-refused
//                                              a build without the fix: must FAIL under a trusted
//                                              interceptor (proves this test catches the bug)
//
// Needs Docker Desktop and the internet. The Rust build for Linux:
//   docker run --rm -v <repo>:/src:ro -v fh-linux-target:/target -e CARGO_TARGET_DIR=/target rust:1-bookworm \
//     cargo build --release --manifest-path /src/native/Cargo.toml   (then copy /target/release/fh-together)
const fs = require('fs');
const path = require('path');
const { sleep, OUT, ROOT, guestHello } = require('./lib');
const { checker } = require('./common');
const { PORTS, RELAY, inFriend, startFriend, friendReady, stopFriend, startHost, candidateZip, latestLinuxZip } = require('./friendpc');

const args = process.argv.slice(2);
const opt = (name, fallback) => { const i = args.indexOf('--' + name); return i >= 0 && args[i + 1] ? args[i + 1] : fallback; };
const DIR = path.join(OUT, 'intercept');
const RELEASED_ZIP = latestLinuxZip();
const HOST_EXE = path.resolve(opt('host-exe', path.join(ROOT, 'dist', 'FearAndHunger-Together', 'Fear & Hunger Together.exe')));
const EXPECT_REFUSED = args.includes('--expect-refused');
const HOST_PORT = 8497;
const head = { 'x-fh-app': '1', 'content-type': 'application/json' };

const post = async (port, what, body) => {
    const r = await fetch(`http://127.0.0.1:${port}/coop/app/${what}`, { method: 'POST', headers: head, body: JSON.stringify(body), signal: AbortSignal.timeout(30000) });
    return r.json();
};

async function hostCode(port) {
    let app = await post(port, 'online', { on: true, private: true });
    for (let i = 0; i < 20 && app.mode === 'online' && !app.ready; i++) {
        await sleep(1000);
        app = await (await fetch(`http://127.0.0.1:${port}/coop/app`, { headers: head })).json();
    }
    return app;
}

async function probe(code) {
    const r = await fetch(RELAY + '/probe/' + code.replace('-', ''), { signal: AbortSignal.timeout(15000) });
    return r.status;
}

// Join the Windows host's room from one of the friend's servers; then leave again.
async function joins(port, code) {
    const app = await post(port, 'join', { link: code, fromTitle: true });
    let hello = false, why = app.error || '';
    if (app.mode === 'joined') {
        try { hello = await guestHello(port, `ws://localhost:${port}/coop/ws`); } catch (e) { why = e.message; }
    }
    await post(port, 'leave', { fromTitle: true }).catch(() => {});
    return { ok: app.mode === 'joined' && hello, why };
}

// Host a room from one of the friend's servers; the published relay must list it.
async function hosts(port) {
    const app = await hostCode(port);
    const listed = app.code ? await probe(app.code) === 200 : false;
    await post(port, 'online', { on: false }).catch(() => {});
    return { ok: !!(app.relay && app.ready && listed), why: app.error || (app.code ? (listed ? '' : 'not listed') : 'no code') };
}

(async () => {
    const check = checker();
    fs.mkdirSync(DIR, { recursive: true });
    let host;
    try {
        const zip = opt('zip', '') ? path.resolve(opt('zip')) : candidateZip(RELEASED_ZIP, DIR);
        const rust = path.resolve(opt('rust', path.join(DIR, 'fh-together-candidate')));
        for (const f of [zip, rust, HOST_EXE]) if (!fs.existsSync(f)) throw new Error('missing ' + f);
        console.log(`[intercept] friend: ${path.basename(zip)} + ${path.basename(rust)}${EXPECT_REFUSED ? ' (expected to be refused)' : ''}`);
        startFriend({ zip, rust, line: 'clean', work: DIR, rebuild: args.includes('--rebuild'), antivirus: true });
        const boot = await friendReady();
        check('the friend\'s PC runs both servers', /entry: server up/.test(boot) && /entry: rust server up/.test(boot), boot.split('\n').filter((l) => /^entry:/.test(l)).join(' | '));

        host = await startHost({ exe: HOST_EXE, port: HOST_PORT, home: path.join(DIR, 'host') });
        const room = await hostCode(HOST_PORT);
        if (!room.code) throw new Error('this PC could not host: ' + JSON.stringify(room));
        const servers = [['Node (Linux download)', PORTS.node], ['Rust (Windows executable code)', PORTS.rust]];

        for (const [name, port] of servers) {
            const j = await joins(port, room.code);
            check(`${name}: joins with nothing in the way`, j.ok, j.why);
        }

        const sees = (inFriend(`su player -c "curl -sv -o /dev/null ${RELAY}/probe/AAAAAA" 2>&1 | grep -i 'issuer' | head -1; true`).stdout || '');
        inFriend('intercept.sh on');
        const seen = (inFriend(`su player -c "curl -sv -o /dev/null -w 'HTTP %{http_code}' ${RELAY}/probe/AAAAAA" 2>&1 | grep -Ei 'issuer|HTTP [0-9]' ; true`).stdout || '');
        check('with the interceptor on, the player\'s connections show its certificate and the system accepts it (as a browser would)',
            /Example Antivirus/.test(seen) && /HTTP 404/.test(seen) && !/Example Antivirus/.test(sees), seen.replace(/\s+/g, ' ').trim());
        for (const [name, port] of servers) {
            const j = await joins(port, room.code);
            const h = await hosts(port);
            if (EXPECT_REFUSED) {
                check(`${name}: (build without the fix) cannot join through the trusted interceptor`, !j.ok, j.why);
            } else {
                check(`${name}: joins a room through the trusted interceptor`, j.ok, j.why);
                check(`${name}: hosts a room through the trusted interceptor`, h.ok, h.why);
            }
        }

        inFriend('intercept.sh untrusted');
        for (const [name, port] of servers) {
            const j = await joins(port, room.code);
            const h = await hosts(port);
            check(`${name}: refuses an interceptor nobody trusts (join)`, !j.ok, j.why);
            if (!EXPECT_REFUSED) {
                check(`${name}: and says the connection is being intercepted, not to check the internet`, /intercepting the secure connection/.test(j.why), j.why);
                const report = await (await fetch(`http://127.0.0.1:${port}/coop/app/report`, { headers: head, signal: AbortSignal.timeout(15000) })).text();
                const compact = room.code.replace('-', '');
                check(`${name}: copied report omits the room code after a probe failure`, !report.includes(room.code) && !report.includes(compact));
            }
            check(`${name}: refuses an interceptor nobody trusts (host)`, !h.ok, h.why);
        }
        inFriend('intercept.sh off');
    } catch (e) {
        check('no step failed: ' + e.message, false);
    } finally {
        const code = check.finish([]);
        for (const [what, cmd] of [['node', 'cat /tmp/server.log'], ['rust', 'cat /tmp/rust.log'], ['interceptor', 'cat /tmp/interceptor.log']]) {
            const r = inFriend(cmd, 20000);
            fs.writeFileSync(path.join(DIR, 'friend-' + what + '.log'), (r.stdout || '') + (r.stderr || ''));
        }
        if (host) host.kill();
        if (!args.includes('--keep')) stopFriend();
        process.exit(code);
    }
})();
