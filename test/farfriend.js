// A friend on another PC, as close as one desk can get to it.
//
// The friend is a separate Linux machine (a Docker container, test/farfriend/) with its own
// network stack, NAT, DNS and certificate store. It has no checkout, no Node.js and no repo
// files to shadow anything: it gets the published Linux download and a read-only copy of
// the game, unpacks it as a first-time player and runs play.sh. Its line to the public relay
// can be made near, far or awful (delay, jitter, loss, bandwidth) and cut dead mid-run.
// The host is this PC running the published Windows executable from a fresh folder and
// profile. Both meet only through the real relay over the internet, by room code.
//
//   node test/farfriend.js                 far line (170 ms +-40, 0.7% loss)
//   node test/farfriend.js --line awful    380 ms +-120, 3% loss, 1.5 Mbit/s
//   node test/farfriend.js --line near     30 ms +-8
//   --friend-zip PATH   another Linux download (default: dist/ for package.json's version)
//   --host-exe PATH     another Windows executable (default: dist/FearAndHunger-Together)
//   --candidate         this checkout: its Linux download and native/target/release/fh-together.exe
//   --swap              the friend hosts and this PC joins
//   --keep              leave the friend's PC running afterwards (docker rm -f fh-farfriend)
//
// Needs Docker Desktop (Linux containers) and the internet. Output lands in test/out/farfriend/.
const fs = require('fs');
const path = require('path');
const { launch, openPlayer, waitFor, sleep, OUT, ROOT } = require('./lib');
const install = require('./helpers');
const { checker, tapLocal, pauseWalkEncounters } = require('./common');
const { choose, watch, playIn, lobbyInFront } = require('./lobbylib');
const { RELAY, inFriend, startFriend, friendReady, stopFriend, startHost, openFriend, latestLinuxZip } = require('./friendpc');

const args = process.argv.slice(2);
const opt = (name, fallback) => { const i = args.indexOf('--' + name); return i >= 0 && args[i + 1] ? args[i + 1] : fallback; };
const LINE = opt('line', 'far');
const SWAP = args.includes('--swap');
const KEEP = args.includes('--keep');
const CANDIDATE = args.includes('--candidate');
const RELEASED_ZIP = latestLinuxZip();
let FRIEND_ZIP = path.resolve(opt('friend-zip', RELEASED_ZIP));
const HOST_EXE = path.resolve(opt('host-exe', CANDIDATE ? path.join(ROOT, 'native', 'target', 'release', 'fh-together.exe')
    : path.join(ROOT, 'dist', 'FearAndHunger-Together', 'Fear & Hunger Together.exe')));
const HOST_PORT = 8496;
const DIR = path.join(OUT, 'farfriend');
const log = (s) => console.log('[farfriend] ' + s);
const atTitle = () => window.SceneManager && SceneManager._scene instanceof Scene_Title && SceneManager.isCurrentSceneStarted() &&
    !SceneManager.isSceneChanging() && window.Coop && Coop.connected;
const nameFocused = () => document.activeElement === document.querySelector('#coop-together.open [data-field=name]');

(async () => {
    const check = checker();
    fs.mkdirSync(DIR, { recursive: true });
    if (CANDIDATE && !opt('friend-zip', '')) FRIEND_ZIP = require('./friendpc').candidateZip(RELEASED_ZIP, DIR);
    for (const f of [FRIEND_ZIP, HOST_EXE]) if (!fs.existsSync(f)) { console.log('FAIL missing ' + f); process.exit(1); }
    let host, local, remote, pages = [];
    try {
        log(`friend: ${path.basename(FRIEND_ZIP)} on a ${LINE} line; this PC: ${path.basename(HOST_EXE)}; relay ${RELAY}${SWAP ? '; friend hosts' : ''}`);
        startFriend({ zip: FRIEND_ZIP, line: LINE, rebuild: args.includes('--rebuild'), work: DIR });
        const boot = await friendReady();
        check('the friend\'s PC unpacks the published download and starts it with its own Node.js', /entry: server up/.test(boot), (boot.match(/entry: unpacked .*/) || [''])[0]);

        // The line is what was asked for: the friend's connect time to the relay, and a clean path from this PC.
        const rtt = (cmd) => Number((inFriend(cmd, 30000).stdout || '').trim()) * 1000;
        const friendConnect = [];
        for (let i = 0; i < 5; i++) friendConnect.push(rtt(`curl -so /dev/null -w '%{time_connect}' ${RELAY}/probe/AAAAAA`));
        const median = friendConnect.sort((x, y) => x - y)[2];
        const want = { near: 20, far: 120, awful: 250, clean: 0 }[LINE] || 0;
        check(`the friend's line to the relay is ${LINE} (TCP connect ${Math.round(median)} ms)`, median >= want, friendConnect.map(Math.round).join(','));
        const tls = inFriend(`curl -sS -o /dev/null -w '%{ssl_verify_result} %{http_code}' ${RELAY}/probe/AAAAAA`, 30000);
        check('the friend\'s own certificate store accepts the relay', /^0 404$/.test((tls.stdout || '').trim()), (tls.stdout + tls.stderr).trim());

        host = await startHost({ exe: HOST_EXE, port: HOST_PORT, home: path.join(DIR, 'host') });
        local = await launch();
        remote = await openFriend();
        const mine = await openPlayer(local, `http://localhost:${HOST_PORT}/`, 'This PC');
        const theirs = await openPlayer(remote, 'http://localhost:8420/', 'Friend');
        const [a, b] = SWAP ? [theirs, mine] : [mine, theirs]; // a hosts, b joins
        pages = [a, b];
        for (const p of pages) {
            await waitFor(p, atTitle, 120000, p.label + ' at title');
            await p.evaluate(install);
            await p.evaluate(watch);
        }
        check('both reach the title on their own servers', true);

        // Hosting and joining by room code, through the Together panel.
        await choose(a, 'Together');
        await a.click('#coop-together [data-do=online]');
        await waitFor(a, () => /^[A-Z2-9]{3}-[A-Z2-9]{3}$/.test(document.querySelector('#coop-together [data-field=code]').textContent.trim()), 30000, 'room code');
        const code = await a.evaluate(() => document.querySelector('#coop-together [data-field=code]').textContent.trim());
        check(a.label + ' gets a room code from the public relay', true, code.slice(0, 1) + '**-***');
        await a.keyboard.type('Ann'); await a.keyboard.press('Enter');
        await waitFor(a, () => Coop.name === 'Ann' && Coop.decides === true, 10000, 'host name');

        await choose(b, 'Together');
        await b.click('#coop-together.open [data-field=join]');
        await b.keyboard.type(code);
        const joinAt = Date.now();
        await b.click('#coop-together.open [data-do=join]');
        await waitFor(b, () => Coop.connected && Array.from(Coop.peers.values()).some((p) => p.name === 'Ann'), 45000, 'joiner sees host')
            .catch(async (e) => { console.log('join panel says: ' + await b.evaluate(() => (document.querySelector('#coop-together .why') || {}).textContent)); throw e; });
        check(`${b.label} joins by code over the internet (${((Date.now() - joinAt) / 1000).toFixed(1)} s)`, true);
        await waitFor(b, nameFocused, 10000, 'guest name field');
        await b.keyboard.type('Bo'); await b.keyboard.press('Enter');
        await waitFor(a, () => Array.from(Coop.peers.values()).some((p) => p.name === 'Bo'), 30000, 'host sees joiner');
        check('the host sees the friend by name', true);
        for (const p of pages) check(p.label + ' reaches the lobby', await lobbyInFront(p));
        for (const p of pages) await p.click('#coop-together.open [data-do=close]').catch(() => {});

        // Characters, Start, and the opening into one shared run.
        await waitFor(a, () => !!document.querySelector('#coop-lobby [data-card-act="hostpick"][data-char="661"]'), 20000, 'host card');
        await a.evaluate(() => document.querySelector('#coop-lobby [data-card-act="hostpick"][data-char="661"]').click());
        await waitFor(a, () => Coop.lobby.rows[Coop.id] && Coop.lobby.rows[Coop.id].pick === 661, 20000, 'host picks Cahara');
        await waitFor(b, () => !!document.querySelector('#coop-lobby [data-card-act="pick"][data-char="663"]'), 20000, 'friend card');
        await b.evaluate(() => document.querySelector('#coop-lobby [data-card-act="pick"][data-char="663"]').click());
        await waitFor(b, () => Coop.lobby.rows[Coop.id] && Coop.lobby.rows[Coop.id].pick === 663 && Coop.lobby.rows[Coop.id].ready === true, 20000, 'friend picks Enki');
        await waitFor(a, () => { const s = document.querySelector('#coop-lobby [data-do="start"]'); return s && !s.disabled; }, 20000, 'Start enabled');
        await a.evaluate(() => document.querySelector('#coop-lobby [data-do="start"]').click());
        const done = await playIn(pages, 240000);
        check('both play through the opening into the dungeon', done.every(Boolean), JSON.stringify(done));
        const run = async (p) => p.evaluate(() => ({ runId: Coop.world.runId, map: $gameMap.mapId(), id: Coop.id }));
        const [ra, rb] = [await run(a), await run(b)];
        check('one shared run on the same map', !!ra.runId && ra.runId === rb.runId && ra.map === rb.map, JSON.stringify({ ra, rb }));

        // Walking: what each sees of the other is where the other actually stands.
        const seen = async (viewer, mover) => {
            const me = await mover.evaluate(() => ({ id: Coop.id, m: $gameMap.mapId(), x: $gamePlayer.x, y: $gamePlayer.y }));
            const deadline = Date.now() + 8000;
            let there = null;
            while (Date.now() < deadline) {
                there = await viewer.evaluate((id) => { const p = Coop.peers.get(id); return p ? { m: p.m, x: p.x, y: p.y } : null; }, me.id);
                if (there && there.m === me.m && there.x === me.x && there.y === me.y) return { ok: true, me, there };
                await sleep(150);
            }
            return { ok: false, me, there };
        };
        // A held arrow can cover several tiles and bump into a dialogue trigger.
        // Walk real, passable steps and require a new position before checking the peer.
        const walk = async (p, directions) => {
            const keys = { 2: 'ArrowDown', 4: 'ArrowLeft', 6: 'ArrowRight', 8: 'ArrowUp' };
            const idle = () => Coop.connected && Coop.world.live && SceneManager._scene instanceof Scene_Map &&
                SceneManager._scene.isActive() && !SceneManager.isSceneChanging() && $gamePlayer.canMove() &&
                !$gamePlayer.isMoving() && !$gamePlayer.isTransferring() && !$gameMap.isEventRunning() && !$gameMessage.isBusy();
            await waitFor(p, idle, 15000, p.label + ' can walk');
            const from = await p.evaluate(() => [$gamePlayer.x, $gamePlayer.y]);
            for (const preferred of directions) {
                const step = await p.evaluate((want) => {
                    const { x, y } = $gamePlayer;
                    const dir = [want, 8, 4, 6, 2].find((d) => {
                        if (!$gamePlayer.canPass(x, y, d)) return false;
                        const at = $gameMap.eventsXy($gameMap.roundXWithDirection(x, d), $gameMap.roundYWithDirection(y, d));
                        return !at.some((e) => e.isTriggerIn([1, 2]));
                    });
                    return { x, y, dir, next: dir && [$gameMap.roundXWithDirection(x, dir), $gameMap.roundYWithDirection(y, dir)] };
                }, preferred);
                if (!step.dir) throw new Error(p.label + ' has no clear step at ' + JSON.stringify(step));
                const key = keys[step.dir];
                await tapLocal(p, key, preferred === 8);
                await waitFor(p, idle, 10000, p.label + ' finished step ' + JSON.stringify(step));
                const landed = await p.evaluate(() => [$gamePlayer.x, $gamePlayer.y]);
                if (landed.join() !== step.next.join()) {
                    throw new Error(p.label + ' ' + key + ' landed at ' + landed + ' after ' + JSON.stringify(step));
                }
            }
            const to = await p.evaluate(() => [$gamePlayer.x, $gamePlayer.y]);
            if (from.join() === to.join()) throw new Error(p.label + ' did not move from ' + from);
            return { from, to };
        };
        for (const p of pages) await p.evaluate(pauseWalkEncounters);
        for (const [mover, viewer] of [[b, a], [a, b]]) {
            const { from, to } = await walk(mover, [4, 4, 8, 6, 2, 2, 6]);
            const s = await seen(viewer, mover);
            check(`${viewer.label} sees ${mover.label} where they stand after walking (${from} -> ${to})`, s.ok, JSON.stringify(s));
        }

        // Lag, both ways, for half a minute: a shared variable set once a second, timed until the
        // other game has it. A line that stalls (a big upload ahead of the moves) shows here.
        const census = JSON.parse(fs.readFileSync(path.join(ROOT, 'client', 'census.json'), 'utf8'));
        const onceSet = new Set(census.once || []);
        const vars = (census.va || []).filter((n) => !onceSet.has(n) && n > 10 && n < 200);
        // Keep the original budgets. Record the complete checkpoint transfer alongside
        // the lag samples even when no individual piece reaches the large-message log.
        const limit = { near: 1500, far: 2500, awful: 10000, clean: 1500 }[LINE] || 2500;
        for (const [from, to, va] of [[b, a, vars[0]], [a, b, vars[1]]]) {
            // What else the sender puts on its line meanwhile: the half-minute checkpoint is a whole save.
            const parts = await from.evaluate(() => {
                window.__big = [];
                const audit = window.__parkAudit = { count: 0, max: 0, bytes: 0 };
                const send = Coop.send;
                Coop.send = function (msg) {
                    try { const n = JSON.stringify(msg).length; if (n > 50000) window.__big.push({ at: Date.now(), t: msg.t, n }); } catch (e) { /* not ours */ }
                    if (msg.t === 'park' && msg.part === 0 && !audit.n) {
                        audit.n = msg.n;
                        audit.start = Date.now();
                    }
                    if (msg.t === 'park' && audit.n && msg.n === audit.n) {
                        audit.count++;
                        audit.bytes += msg.gz.length;
                        audit.max = Math.max(audit.max, msg.gz.length);
                    }
                    return send.apply(this, arguments);
                };
                Coop.on('parkok', (m) => { if (audit.n && m.n === audit.n) audit.ms = Date.now() - audit.start; });
                if (Coop.parkParts) Coop.parkSoon();
                return !!Coop.parkParts;
            });
            const probeStart = await from.evaluate(() => Date.now());
            const delays = [];
            for (let i = 1; i <= 30; i++) {
                const sent = Date.now();
                await from.evaluate((n, v) => $gameVariables.setValue(n, v), va, 7000 + i);
                let got = -1;
                while (Date.now() - sent < 20000) {
                    if (await to.evaluate((n) => $gameVariables.value(n), va) >= 7000 + i) { got = Date.now() - sent; break; }
                    await sleep(40);
                }
                delays.push(got < 0 ? 20000 : got);
                await sleep(Math.max(0, 1000 - (Date.now() - sent)));
            }
            const sorted = [...delays].sort((x, y) => x - y);
            const med = sorted[15], worst = sorted[29];
            const big = await from.evaluate((t0) => window.__big.map((m) => `${m.t} ${Math.round(m.n / 1024)} KB at +${((m.at - t0) / 1000).toFixed(1)} s`), probeStart);
            check(`${from.label} -> ${to.label}: every change arrives within ${limit} ms (median ${med}, worst ${worst})`, worst <= limit,
                delays.join(',') + (big.length ? '  large sends: ' + big.join('; ') : ''));
            if (parts) {
                const audit = await from.evaluate(() => window.__parkAudit);
                check(from.label + ' finished a checkpoint during the lag probe with at most 12 KiB per piece',
                    audit.count > 1 && audit.max <= 12288 && audit.ms >= 0, JSON.stringify(audit));
            }
        }

        // Shared world state both ways.
        const skip = new Set([...(census.swLoot || []), ...(census.swFloor || [])]);
        const sws = (census.sw || []).filter((n) => !skip.has(n) && n > 10 && n < 200);
        for (const [from, to, sw] of [[a, b, sws[0]], [b, a, sws[1]]]) {
            await from.evaluate((n) => $gameSwitches.setValue(n, true), sw);
            const ok = await to.waitForFunction((n) => $gameSwitches.value(n) === true, { timeout: 15000 }, sw).then(() => true, () => false);
            check(`a switch ${from.label} flips reaches ${to.label}`, ok, 'switch ' + sw);
        }

        // Fights watched live in BOTH directions (host -> guest AND guest -> host, so the
        // join proxy binary queue and relay host queue are both exercised over the real WAN line).
        for (const [fighter, watcher] of [[a, b], [b, a]]) {
            for (const p of pages) {
                await p.evaluate(() => { if (SceneManager._scene instanceof Scene_Battle) BattleManager.abort(); });
                await waitFor(p, () => SceneManager._scene instanceof Scene_Map && !Coop.battle && !$gameMap.isEventRunning() && !$gameMessage.isBusy() && !$gamePlayer.isTransferring(), 40000, p.label + ' idle');
            }
            await waitFor(fighter, () => Coop.peersHere().some((p) => p.st === 'map'), 15000, fighter.label + ' sees ' + watcher.label + ' on map');
            await fighter.evaluate(() => { BattleManager.setup(1, true, true); SceneManager.push(Scene_Battle); });
            await waitFor(fighter, () => SceneManager._scene instanceof Scene_Battle && SceneManager._scene.isActive() && ['start', 'input', 'turn'].includes(BattleManager._phase), 30000, fighter.label + ' battle');
            const watched = await watcher.waitForFunction(() => window.Scene_CoopSpectate && SceneManager._scene instanceof Scene_CoopSpectate && Coop.viewer && Coop.viewer.frames > 10, { timeout: 45000 }).then(() => true, () => false);
            let sustain = null;
            if (watched) {
                await watcher.evaluate(() => {
                    window.__vGap = { max: 0, last: Date.now(), f0: Coop.viewer.frames, vkeys: 0 };
                    const origTo = Coop.sendTo;
                    window.__origSendToV = origTo;
                    Coop.sendTo = function (id, kind, body) {
                        if (kind === 'vkey') window.__vGap.vkeys++;
                        return origTo.apply(this, arguments);
                    };
                    window.__vPoll = setInterval(() => {
                        const now = Date.now();
                        const f = Coop.viewer ? Coop.viewer.frames : 0;
                        if (f !== window.__vGap.prevF) {
                            const g = now - window.__vGap.last;
                            if (g > window.__vGap.max) window.__vGap.max = g;
                            window.__vGap.last = now;
                            window.__vGap.prevF = f;
                        }
                    }, 50);
                });
                for (let i = 0; i < 10; i++) {
                    const k = ['ArrowDown', 'ArrowDown', 'ArrowUp', 'ArrowUp'][i % 4];
                    await fighter.keyboard.down(k); await sleep(80); await fighter.keyboard.up(k); await sleep(260);
                }
                sustain = await watcher.evaluate(() => {
                    clearInterval(window.__vPoll);
                    if (window.__origSendToV) Coop.sendTo = window.__origSendToV;
                    const g = window.__vGap;
                    const tail = Date.now() - g.last;
                    return { added: (Coop.viewer ? Coop.viewer.frames : 0) - g.f0, maxGapMs: Math.max(g.max, tail), vkeys: g.vkeys };
                });
            }
            const vs = await watcher.evaluate(() => ({ scene: SceneManager._scene.constructor.name, frames: Coop.viewer && Coop.viewer.frames, clip: !!(Coop.viewer && Coop.viewer.clip), video: !!(Coop.viewer && Coop.viewer.video), codec: Coop.viewer && Coop.viewer.codec }));
            const enc = await fighter.evaluate(() => ({ codec: Coop.stream && Coop.stream.clip && Coop.stream.clip.codec, qp: Coop.stream && Coop.stream.clip && Coop.stream.clip.qp, rate: Coop.stream && Coop.stream.clip && Coop.stream.clip.rate }));
            const gapLimit = LINE === 'awful' ? 3500 : 2200;
            const smoothOk = watched && !!sustain && sustain.added >= 30 && sustain.maxGapMs <= gapLimit;
            check(`${watcher.label} watches ${fighter.label}'s fight as live video`, smoothOk, JSON.stringify(Object.assign(vs, { enc, sustain })));
            await fighter.evaluate(() => BattleManager.abort());
            await waitFor(fighter, () => SceneManager._scene instanceof Scene_Map, 20000, fighter.label + ' back on map');
            await waitFor(watcher, () => SceneManager._scene instanceof Scene_Map, 30000, watcher.label + ' back on map');
        }

        // The friend's line dies silently for 25 s (Wi-Fi drops), then comes back.
        // When the friend is the joiner, DEAD_AFTER (10 s) cuts the line and the friend
        // reconnects with a new player ID. When --swap is set, the friend is the host
        // (RelayHost keeps a 45 s pong timeout), so TCP rides out the 25 s blackout and
        // we verify changes are held during the blackout then delivered when restored.
        const friend = theirs, me = mine;
        if (!SWAP) {
            const before = await friend.evaluate(() => ({ id: Coop.id, runId: Coop.world.runId }));
            log('cutting the friend\'s line for 25 s');
            inFriend('line.sh cut');
            await sleep(25000);
            inFriend('line.sh restore');
            const deadline = Date.now() + 90000;
            let after = null;
            while (Date.now() < deadline) {
                after = await friend.evaluate(() => ({ id: Coop.id, runId: Coop.world.runId, connected: Coop.connected, live: Coop.world.live, scene: SceneManager._scene && SceneManager._scene.constructor.name }));
                if (after.connected && after.live && after.id && after.id !== before.id && after.scene === 'Scene_Map') break;
                await sleep(200);
            }
            const back = !!(after && after.connected && after.live && after.id && after.id !== before.id && after.scene === 'Scene_Map' && after.runId === before.runId);
            check('after a 25 s outage the friend reconnects into the same run', back, JSON.stringify({ before, after }));
            const gone = await me.waitForFunction((old, now) => !Coop.peers.has(old) && Coop.peers.has(now), { timeout: 30000 }, before.id, after && after.id).then(() => true, () => false);
            check('this PC drops the old connection and sees the friend\'s new one', gone);
        } else {
            const swOutage = sws[2];
            const want = !(await b.evaluate((n) => $gameSwitches.value(n), swOutage));
            const before = await b.evaluate(() => ({ id: Coop.id, runId: Coop.world.runId, name: Coop.name }));
            log('cutting the host\'s line for 25 s');
            inFriend('line.sh cut');
            await a.evaluate((n, v) => $gameSwitches.setValue(n, v), swOutage, want);
            await sleep(12000);
            const held = (await b.evaluate((n) => $gameSwitches.value(n), swOutage)) !== want;
            check('during a 25 s host blackout changes do not reach the joiner', held, 'switch ' + swOutage);
            await sleep(13000);
            inFriend('line.sh restore');
            const arrived = await b.waitForFunction((n, v) => $gameSwitches.value(n) === v, { timeout: 45000 }, swOutage, want).then(() => true, () => false);
            const after = await b.evaluate(() => ({ id: Coop.id, runId: Coop.world.runId, connected: Coop.connected, live: Coop.world.live, scene: SceneManager._scene && SceneManager._scene.constructor.name }));
            check('after the 25 s host blackout the room recovers and delivers the delayed change',
                arrived && after.connected && after.live && after.runId === before.runId && after.scene === 'Scene_Map',
                JSON.stringify({ before, after, arrived }));
            const once = await a.waitForFunction((name, now) => Array.from(Coop.peers.values()).filter((p) => p.name === name).length === 1 && Coop.peers.has(now) && Coop.peers.get(now).name === name,
                { timeout: 30000 }, before.name, after.id).then(() => true, () => false);
            check('the host still has This PC once after the blackout', once);
        }
        await walk(friend, [6, 4, 2]);
        const s2 = await seen(me, friend);
        check('and sees them walking again where they stand', s2.ok, JSON.stringify(s2));

        // An earlier slot from the same run can survive a failed save. Check the
        // exact bed after the blackout, including bytes fetched outside each cache.
        for (const p of pages) {
            await waitFor(p, () => Coop.connected && Coop.world.live && !Coop.battle && !Coop.tableBusy() &&
                SceneManager._scene instanceof Scene_Map && SceneManager._scene.isActive() && !SceneManager.isSceneChanging() &&
                !$gamePlayer.isMoving() && !$gameMap.isEventRunning() && !$gameMessage.isBusy() && !$gamePlayer.isTransferring(),
                30000, p.label + ' settled after walking');
        }
        const bed = await a.evaluate(() => {
            const before = Coop.world.saveStamp;
            $gameSystem.onBeforeSave();
            const ok = DataManager.saveGame(1);
            return { ok, before, run: Coop.world.runId, stamp: Coop.world.saveStamp };
        });
        check('the host writes a fresh bed in the original run', bed.ok && bed.run === ra.runId && bed.stamp > 0 && bed.stamp !== bed.before, JSON.stringify(bed));
        await waitFor(b, ({ run, stamp }) => Coop.world.runId === run &&
            (DataManager.loadGlobalInfo() || []).some((i) => i && i.coopRun === run && i.coopStamp === stamp),
            30000, 'the friend saves alongside the host at stamp ' + bed.stamp, bed);
        for (const p of pages) {
            const disk = await p.evaluate(({ run, stamp }) => {
                const load = (key) => {
                    const res = Coop.fetchSync('GET', 'coop/store/' + encodeURIComponent(Coop.name) + '/' + key);
                    if (res.status !== 200) throw new Error('reading ' + key + ' returned ' + res.status);
                    return LZString.decompressFromBase64(res.text);
                };
                const slot = JSON.parse(load('global')).findIndex((i) => i && i.coopRun === run && i.coopStamp === stamp);
                if (slot < 1) return { slot };
                const body = JsonEx.parse(load('file' + slot));
                return { slot, match: body.coop.runId === run && body.coop.stamp === stamp && body.coop.name === Coop.name,
                    playable: body.party instanceof Game_Party && body.actors instanceof Game_Actors };
            }, bed);
            check(p.label + ' reads their own character at the new save stamp from disk', disk.match && disk.playable, JSON.stringify(disk));
        }
        const winSaves = path.join(DIR, 'host', 'data', 'saves', 'players');
        const onWindows = fs.existsSync(winSaves) ? fs.readdirSync(winSaves).filter((n) => fs.existsSync(path.join(winSaves, n, 'global.rpgsave'))) : [];
        const onLinux = (inFriend('find /home/player -path "*players/*/global.rpgsave" 2>/dev/null').stdout || '').trim().split('\n').filter(Boolean).map((f) => f.split('/').slice(-2)[0]);
        check('each save is on its own player\'s PC', onWindows.join() === (SWAP ? 'bo' : 'ann') && onLinux.join() === (SWAP ? 'ann' : 'bo'), JSON.stringify({ onWindows, onLinux }));
    } catch (e) {
        check('no step failed: ' + e.message, false);
        // A live connection can still be waiting for a menu choice. Capture
        // both ends before closing the browsers, without copying dialogue.
        for (const p of pages) {
            const state = await p.evaluate(() => {
                const s = SceneManager._scene, m = window.$gameMap, player = window.$gamePlayer;
                const ip = m?._interpreter;
                return { scene: s?.constructor.name, connected: Coop.connected, live: Coop.world.live,
                    map: m?.mapId(), x: player?.x, y: player?.y, moving: player?.isMoving(),
                    canMove: s instanceof Scene_Map && player?.canMove(), event: ip?._eventId,
                    command: ip?._list?.[ip._index]?.code, wait: ip?._waitMode,
                    message: window.$gameMessage?.isBusy(), choice: window.$gameMessage?.isChoice() };
            }).catch(() => null);
            console.log(p.label + ' at failure', JSON.stringify(state));
        }
    } finally {
        const code = check.finish(pages);
        for (const [what, cmd] of [['server', 'cat /tmp/server.log'], ['chrome', 'tail -n 40 /tmp/chrome.log']]) {
            const r = inFriend(cmd, 20000);
            fs.writeFileSync(path.join(DIR, 'friend-' + what + '.log'), (r.stdout || '') + (r.stderr || ''));
        }
        if (remote) await remote.disconnect().catch(() => {});
        if (local) await local.close().catch(() => {});
        if (host) host.kill();
        if (!KEEP) stopFriend();
        process.exit(code);
    }
})();
