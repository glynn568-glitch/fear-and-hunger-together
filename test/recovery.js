// The host keeps checkpoints. A joining PC keeps its own beds. Restart the
// actual page to discard its storage cache before testing either recovery.
const fs = require('fs');
const path = require('path');
const { openPlayer, waitFor } = require('./lib');
const { twoPlayers, checker } = require('./common');
const install = require('./helpers');

(async () => {
    const check = checker();
    const s = await twoPlayers(8559);
    const { a, b, server, browser } = s;
    const own = s.joiner || server;
    const slot = (key) => path.join(own.saves, 'players', 'bo', key + '.rpgsave');
    const park = path.join(server.saves, 'parked', 'bo.json');
    const pages = [a, b];
    async function reopen(p, hostPage) {
        const watcher = hostPage || a;
        await p.close({ runBeforeUnload: false });
        await waitFor(watcher, () => Coop.peers.size === 0, 15000, 'Bo gone');
        const next = await openPlayer(browser, 'http://localhost:' + own.port + '/?name=Bo', 'Bo' + pages.length);
        pages.push(next);
        await waitFor(next, () => window.SceneManager && SceneManager._scene instanceof Scene_Title &&
            window.Coop && Coop.connected && Coop.name === 'Bo' && Coop.lobby.founded, 60000, 'Bo at title');
        await next.evaluate(install);
        return next;
    }
    async function bed(p, id, gold) {
        return p.evaluate((n, amount) => {
            $gameParty._gold = amount;
            $gameSystem.onBeforeSave();
            if (!DataManager.saveGame(n)) return 0;
            return DataManager.loadGlobalInfo()[n].coopStamp;
        }, id, gold);
    }
    async function inspect(p, id) {
        return p.evaluate((n) => {
            const info = DataManager.loadGlobalInfo()[n];
            try {
                const c = JsonEx.parse(StorageManager.load(n));
                return { gold: c.party._gold, stamp: c.coop.stamp, info: info.coopStamp, run: c.coop.runId,
                    listed: Coop.world.slotsOf(c.coop.runId)[c.coop.stamp] };
            } catch (e) { return {}; }
        }, id);
    }
    try {
        const run = await b.evaluate(() => Coop.world.runId);
        // A partner can be sent home from a perfectly safe map. Both launchers try
        // parkNow() first and can close the page before compression finishes.
        const direct = await b.evaluate(() => {
            const send = Coop.send;
            let plain = 0;
            Coop.send = function (msg) {
                if (msg.t === 'park' && msg.blob && !msg.gz) plain = msg.n;
                return send.apply(this, arguments);
            };
            try { return { n: Coop.parkNow(), plain }; }
            finally { Coop.send = send; }
        });
        check('an explicit checkpoint leaves before the caller can close the page', direct.n > 0 && direct.plain === direct.n);
        await waitFor(b, (n) => Coop._parkAck === n, 15000, 'immediate checkpoint on disk', direct.n);

        // Delay only the last step of compression. Let the same player enter the same
        // run with a new socket and no newer checkpoint to hide a stale delivery.
        const oldId = await b.evaluate(() => {
            const read = FileReader.prototype.readAsDataURL, send = Coop.send;
            const probe = window.parkProbe = { sent: [], restore() { Coop.send = send; } };
            Coop.send = function (msg) {
                if (msg.t === 'park') probe.sent.push({ n: msg.n, compressed: !!msg.gz, part: msg.part,
                    length: (msg.gz || '').length, more: msg.more });
                return send.apply(this, arguments);
            };
            FileReader.prototype.readAsDataURL = function (blob) {
                FileReader.prototype.readAsDataURL = read;
                probe.n = Coop._parkWait;
                probe.release = () => new Promise((resolve, reject) => {
                    this.addEventListener('loadend', () => setTimeout(resolve, 0), { once: true });
                    this.addEventListener('error', reject, { once: true });
                    read.call(this, blob);
                });
            };
            Coop.parkSoon();
            return Coop.id;
        });
        await waitFor(b, () => !!window.parkProbe.release, 10000, 'routine compression started');
        await b.evaluate(() => Coop._ws.close());
        await waitFor(b, (id, r) => Coop.connected && Coop.id !== id && Coop.world.live && Coop.world.runId === r,
            30000, 'same run on a new connection', oldId, run);
        const current = await b.evaluate(() => Coop.id);
        await waitFor(a, (id, prev) => !Coop.peers.has(prev) && Coop.peers.get(id)?.name === 'Bo',
            15000, 'host sees replacement connection', current, oldId);
        const stale = await b.evaluate(async () => {
            const p = window.parkProbe;
            await p.release();
            return { unchanged: p.n === Coop._parkWait, sent: p.sent.some((m) => m.n === p.n) };
        });
        check('rejoining the same run discards compression from the old connection', stale.unchanged && !stale.sent);
        await b.evaluate(() => Coop.parkSoon());
        await waitFor(b, () => window.parkProbe.sent.some((m) => m.n > window.parkProbe.n && m.compressed && Coop._parkAck === m.n),
            15000, 'new compressed checkpoint acknowledged');
        check('a fresh compressed checkpoint reaches disk after reconnect', JSON.parse(fs.readFileSync(park, 'utf8')).runId === run);
        const pieces = await b.evaluate(() => window.parkProbe.sent.filter((m) => m.n === Coop._parkAck));
        check('the compressed checkpoint used ordered pieces of at most 12 KiB', pieces.length > 1 &&
            pieces.every((m, i) => m.part === 12288 * i && m.length > 0 && m.length <= 12288 && m.more === (i + 1 < pieces.length)));

        // Withhold permission for the next piece. An exit must not wait for it.
        await b.evaluate(() => {
            const p = window.parkProbe, receive = Coop._receive;
            Coop._receive = function (msg) {
                if (msg.t !== 'parknext') return receive.apply(this, arguments);
                Coop._receive = receive;
                p.held = msg;
            };
            Coop.parkSoon();
        });
        await waitFor(b, () => !!window.parkProbe.held, 15000, 'first piece received');
        const exit = await b.evaluate(() => {
            const p = window.parkProbe, held = p.held;
            Coop._receive({ ...held, part: held.part + 4 });
            const waiting = Coop._parkAck < held.n && p.sent.filter((m) => m.n === held.n).length === 1;
            const id = Coop.parkNow();
            Coop._receive(held);
            return { id, waiting, stopped: p.sent.filter((m) => m.n === held.n).length === 1,
                immediate: p.sent.some((m) => m.n === id && !m.compressed) };
        });
        check('a partial upload yields to an immediate exit and ignores a late continuation',
            exit.waiting && exit.stopped && exit.immediate, JSON.stringify(exit));
        await waitFor(b, (id) => Coop._parkAck === id, 15000, 'exit supersedes the unfinished checkpoint', exit.id);
        const beforeFailure = await b.evaluate(() => {
            const Stream = window.CompressionStream;
            window.CompressionStream = function () {
                window.CompressionStream = Stream;
                throw new Error('compression unavailable');
            };
            Coop.parkSoon();
            return Coop._parkWait;
        });
        try {
            await waitFor(b, (n) => window.parkProbe.sent.some((m) => m.n > n && !m.compressed && Coop._parkAck === m.n),
                15000, 'plain checkpoint after compression failure', beforeFailure);
        } catch (e) {
            check('a broken compressor still sends a plain checkpoint', false, e.message);
            throw e;
        }
        check('a broken compressor falls back to a plain checkpoint without losing the map', await b.evaluate(() => {
            window.parkProbe.restore();
            delete window.parkProbe;
            return T.onMap() && Coop.world.live;
        }));

        const first = await bed(b, 1, 11);
        const second = await bed(b, 1, 22);
        const last = await bed(b, 1, 33);
        await bed(b, 2, 44);
        const latest = await bed(b, 2, 55);
        const missing = await bed(b, 3, 66);
        await bed(b, 3, 77);
        check('the bed writes are distinct and have a world', first > 0 && second > first && last > second && latest > last && missing > latest);
        const n = await b.evaluate(() => { $gameParty._gold = 88; return Coop.parkNow(); });
        await waitFor(b, (id) => id && Coop._parkAck >= id, 10000, 'parked', n);
        const original = fs.readFileSync(park, 'utf8');
        const serialization = await b.evaluate(() => {
            const make = DataManager.makeSaveContents, stamp = Coop.world.saveStamp;
            DataManager.makeSaveContents = () => { throw new Error('snapshot interrupted'); };
            try { return !Coop.parkNow() && Coop.world.saveStamp === stamp && Coop.log.some((l) => l.includes('snapshot interrupted')); }
            catch (e) { return false; }
            finally { DataManager.makeSaveContents = make; }
        });
        check('a serialization error leaves the game running and the old checkpoint intact', serialization && fs.readFileSync(park, 'utf8') === original);
        const fail = async (bad) => {
            await b.evaluate((invalid) => {
                window.parkResult = '';
                for (const t of ['parkno', 'parkok']) Coop.on(t, () => { window.parkResult = t; });
                const blob = invalid ? '{"party":{}}' : JsonEx.stringify(DataManager.makeSaveContents());
                Coop.send({ t: 'park', blob, runId: Coop.world.runId, n: 999 });
            }, bad);
            await waitFor(b, () => !!window.parkResult, 10000, 'park answer');
            return await b.evaluate(() => window.parkResult === 'parkno') && fs.readFileSync(park, 'utf8') === original;
        };
        fs.mkdirSync(park + '.tmp');
        check('a failed staging write leaves the last checkpoint byte-for-byte intact', await fail(false));
        fs.rmdirSync(park + '.tmp');
        check('an incomplete checkpoint cannot replace a playable one', await fail(true));
        // Keep the retry check independent even when running a broken twin.
        if (fs.readFileSync(park, 'utf8') !== original) fs.writeFileSync(park, original);
        fs.truncateSync(slot('file1'), 37);
        fs.unlinkSync(slot('file3'));
        const title = await reopen(b);
        await waitFor(title, () => !!Coop.resumeLabel(), 10000, 'first offer');
        const old = await inspect(title, 1), good = await inspect(title, 2), lost = await inspect(title, 3);
        check('a truncated bed uses exactly the previous generation and its original lobby stamp',
            old.gold === 22 && old.stamp === second && old.info === second && old.listed === 1 && old.run === run, JSON.stringify(old));
        check('an intact newer bed always wins', good.gold === 55 && good.stamp === latest && good.info === latest, JSON.stringify(good));
        check('a missing primary still has a usable slot', lost.gold === 66 && lost.info === missing && lost.listed === 3, JSON.stringify(lost));
        check('recovery leaves damaged evidence and missing files alone', fs.statSync(slot('file1')).size === 37 && !fs.existsSync(slot('file3')));
        await title.evaluate(() => {
            // Lose the reply just before the client can apply it.
            const emit = Coop.emit;
            Coop.emit = function (t, msg) {
                if (t === 'parkdata') { window.gotPark = !!msg.blob; return; }
                return emit.apply(this, arguments);
            };
            Coop.resumeRun();
        });
        await waitFor(title, () => window.gotPark, 10000, 'delivery');
        check('a dropped reply does not consume the checkpoint', fs.existsSync(park) && fs.readFileSync(park, 'utf8') === original);
        if (fs.existsSync(park)) {
            const again = await reopen(title);
            await waitFor(again, () => !!Coop.resumeLabel(), 10000, 'second offer');
            await again.evaluate(() => {
                const extract = DataManager.extractSaveContents;
                DataManager.extractSaveContents = function () {
                    DataManager.extractSaveContents = extract;
                    window.failedOnce = true;
                    throw new Error('restore interrupted');
                };
                Coop.resumeRun();
            });
            await waitFor(again, () => window.failedOnce && !!Coop.resumeLabel(), 10000, 'retry after local load failure');
            check('failed extraction offers a fresh retry without changing the next bed load',
                await again.evaluate(() => !Coop.world._nextHow && !Coop.resuming) && fs.readFileSync(park, 'utf8') === original);
            await again.evaluate(() => Coop.resumeRun());
            await waitFor(again, () => T.onMap() && Coop.world.live && Coop._parkAck > 0, 30000, 'resume and repark');
            check('retry rejoins with post-bed progress and replaces the checkpoint once safe',
                await again.evaluate((id) => Coop.world.runId === id && $gameParty.gold() === 88, run) && fs.readFileSync(park, 'utf8') !== original);
            await again.evaluate(() => {
                Coop.on('parkdata', (m) => { window.replay = !!m.blob; });
                Coop.send({ t: 'park!' });
            });
            await waitFor(again, () => typeof window.replay === 'boolean', 10000, 'no replay');
            check('a live player cannot replay a checkpoint', !await again.evaluate(() => window.replay));
            const fresh = await bed(again, 1, 99);
            fs.writeFileSync(slot('file1'), 'broken');
            const back = await reopen(again);
            await waitFor(back, () => !!Coop.resumeLabel(), 10000, 'last offer');
            const saved = await inspect(back, 1);
            check('saving over a damaged primary never rotates it over the good backup', fresh && saved.gold === 22 && saved.info === second, JSON.stringify(saved));
            // End the live run. Only now is loading a bed of this run allowed.
            await a.close({ runBeforeUnload: false });
            await waitFor(back, () => !Coop.lobby.founded && !Coop.peers.size, 15000, 'run ended');
            const loaded = await back.evaluate(() => {
                Coop.on('entered', (msg) => { window.confirmedBed = msg.stamp; });
                if (!DataManager.loadGame(1)) return false;
                SceneManager.goto(Scene_Map);
                $gameSystem.onAfterLoad();
                return true;
            });
            if (loaded) await waitFor(back, () => T.onMap() && Coop.world.live, 30000, 'recovered map');
            const result = loaded && await back.evaluate(() => ({ run: Coop.world.runId, stamp: window.confirmedBed,
                gold: $gameParty.gold(), actor: $gameParty.leader().actorId() }));
            check('Continue loads the recovered bed into its matching world', result && result.run === run &&
                result.stamp === second && result.gold === 22 && result.actor === 3, JSON.stringify(result));

            // Bring Ann back into Run A to exercise local Quit-to-Title failure, global/double-damage recovery,
            // expired Resume UI refresh, and cross-run human checkpoint isolation.
            const a2 = await openPlayer(browser, 'http://localhost:' + server.port + '/?name=Ann', 'Ann2');
            pages.push(a2);
            await waitFor(a2, () => window.SceneManager && SceneManager._scene instanceof Scene_Title &&
                window.Coop && Coop.connected && Coop.name === 'Ann' && Coop.lobby.founded, 60000, 'Ann2 at title');
            await a2.evaluate(install);
            await a2.evaluate(() => T.quickStart(1, 27, 67));
            await waitFor(a2, () => T.onMap(), 60000, 'Ann2 on map');
            await a2.evaluate(() => { T.settle(); T.begin(); });
            await waitFor(a2, (id) => Coop.world.live && Coop.world.runId === id, 15000, 'Ann2 live in Run A', run);
            await waitFor(back, () => Coop.others().some((p) => !p.bot && p.st && p.st !== 'title'), 15000, 'Bo sees Ann2');

            // Failed local Quit-to-Title return clears stale snapshot and gives an honest message
            await back.evaluate(() => { SceneManager.push(Scene_GameEnd); });
            await waitFor(back, () => SceneManager._scene instanceof Scene_GameEnd &&
                SceneManager._scene._commandWindow && SceneManager._scene._commandWindow.isOpenAndActive(), 8000, 'GameEnd');
            await back.evaluate(() => SceneManager._scene.commandToTitle());
            await waitFor(back, () => SceneManager._scene instanceof Scene_Title && !SceneManager.isSceneChanging() && !!Coop.resumeLabel(), 15000, 'local return offered');
            await back.evaluate(() => {
                const extract = DataManager.extractSaveContents;
                DataManager.extractSaveContents = function () {
                    DataManager.extractSaveContents = extract;
                    const origToast = Coop.toast;
                    window.localFailToast = '';
                    Coop.toast = function (msg) { window.localFailToast = String(msg || ''); return origToast.apply(this, arguments); };
                    throw new Error('local corrupt');
                };
                Coop.resumeRun();
            });
            await waitFor(back, () => !!window.localFailToast, 8000, 'local failure toast');
            const localFail = await back.evaluate(() => ({ toast: window.localFailToast, label: Coop.resumeLabel() }));
            check('failed local return clears stale snapshot without offering Retry Resume',
                !/Retry Resume/i.test(localFail.toast) && /Could not resume/i.test(localFail.toast) && !localFail.label,
                JSON.stringify(localFail));

            // Corrupted global.rpgsave recovers from previous0, and a double-damaged bed slot is cleared
            check('saving a bed keeps previous0 backup of the save list', fs.existsSync(slot('previous0')));
            fs.writeFileSync(slot('global'), 'broken');
            fs.writeFileSync(slot('file3'), 'broken');
            fs.writeFileSync(slot('previous3'), 'broken');
            const gback = await reopen(back, a2);
            const rec2 = await inspect(gback, 2);
            const slot3 = await gback.evaluate((id) => ({
                info: DataManager.loadGlobalInfo()[3] ?? null,
                valid: DataManager.isThisGameFile(3),
                listed: Object.values(Coop.world.slotsOf(id)).includes(3),
            }), run);
            check('a corrupted save list recovers from previous0',
                rec2.gold === 55 && rec2.stamp === latest && rec2.info === latest, JSON.stringify(rec2));
            check('a double-damaged bed slot is cleared from Continue and the run index',
                slot3.info === null && !slot3.valid && !slot3.listed, JSON.stringify(slot3));

            // Corrupted global.rpgsave with no previous0 does not lock out future saves
            fs.writeFileSync(slot('global'), 'broken');
            fs.unlinkSync(slot('previous0'));
            const nolock = await reopen(gback, a2);
            await nolock.evaluate(() => T.quickStart(3, 27, 67));
            await waitFor(nolock, () => T.onMap(), 60000, 'Bo back on map without global');
            await nolock.evaluate(() => { T.settle(); T.begin(); });
            await waitFor(nolock, (id) => Coop.world.live && Coop.world.runId === id, 15000, 'Bo live in Run A', run);
            const repairedStamp = await bed(nolock, 2, 123);
            const repaired = await inspect(nolock, 2);
            check('a corrupted save list without previous0 still lets the player save',
                repairedStamp > 0 && repaired.gold === 123 && fs.readFileSync(slot('global'), 'utf8') !== 'broken',
                JSON.stringify({ repairedStamp, repaired }));
            const pk = await nolock.evaluate(() => { $gameParty._gold = 88; return Coop.parkNow(); });
            await waitFor(nolock, (id) => id && Coop._parkAck >= id, 10000, 'reparked for cross-run test', pk);

            // Expired checkpoint reply immediately clears the lobby Resume button
            const exp = await reopen(nolock, a2);
            await waitFor(exp, () => !!Coop.resumeLabel(), 10000, 'offer before expiry');
            await waitFor(exp, () => !!document.querySelector('#coop-lobby.open [data-do=resume]'), 10000, 'lobby Resume visible');
            const parkBytes = fs.readFileSync(park, 'utf8');
            fs.unlinkSync(park);
            await exp.evaluate(() => {
                Coop.on('parkdata', () => {
                    window.afterExpiredResumeBtn = !!document.querySelector('#coop-lobby [data-do=resume]');
                });
            });
            await exp.click('#coop-lobby [data-do=resume]');
            await waitFor(exp, () => typeof window.afterExpiredResumeBtn === 'boolean' && !Coop.resuming, 10000, 'empty parkdata handled');
            check('an expired checkpoint reply clears the lobby Resume button immediately',
                await exp.evaluate(() => window.afterExpiredResumeBtn === false));
            fs.writeFileSync(park, parkBytes);

            // Cross-run human checkpoint: starting a new run hides and refuses an old run's checkpoint
            await exp.close({ runBeforeUnload: false });
            await waitFor(a2, () => Coop.peers.size === 0, 15000, 'exp gone');
            await a2.close({ runBeforeUnload: false });
            const a3 = await openPlayer(browser, 'http://localhost:' + server.port + '/?name=Ann', 'Ann3');
            pages.push(a3);
            await waitFor(a3, () => window.SceneManager && SceneManager._scene instanceof Scene_Title &&
                window.Coop && Coop.connected && Coop.name === 'Ann' && !Coop.lobby.founded && Coop.peers.size === 0, 90000, 'Ann3 in clean lobby');
            await a3.evaluate(install);
            await a3.evaluate(() => T.quickStart(1, 27, 67));
            await waitFor(a3, () => T.onMap(), 60000, 'Ann3 on map');
            await a3.evaluate(() => { T.settle(); T.begin(); });
            await waitFor(a3, (id) => Coop.world.live && Coop.world.runId !== id, 15000, 'Ann3 founded Run B', run);
            const runB = await a3.evaluate(() => Coop.world.runId);
            const boCross = await openPlayer(browser, 'http://localhost:' + own.port + '/?name=Bo', 'BoCross');
            pages.push(boCross);
            await waitFor(boCross, () => window.SceneManager && SceneManager._scene instanceof Scene_Title &&
                window.Coop && Coop.connected && Coop.name === 'Bo' && Coop.lobby.founded, 60000, 'BoCross sees Run B');
            await boCross.evaluate(install);
            const cross = await boCross.evaluate((oldRun) => new Promise((resolve) => {
                const out = { label: Coop.resumeLabel() };
                const timer = setTimeout(() => resolve(Object.assign(out, { timeout: true })), 10000);
                const finish = (extra) => { clearTimeout(timer); resolve(Object.assign(out, extra)); };
                Coop.on('parked', (m) => {
                    out.has = !!m.has;
                    Coop.send({ t: 'park!' });
                });
                Coop.on('parkdata', (m) => {
                    out.blob = m && m.blob;
                    Coop.send({ t: 'world?', how: 'park', ini: [662], runId: oldRun });
                });
                Coop.on('worldbusy', (m) => finish({ busy: m && m.runId }));
                for (const t of ['world', 'worldclash', 'worldstale', 'worldwhen', 'worldhost', 'worldfail']) {
                    Coop.on(t, (m) => finish({ got: t, worldRun: m && m.runId }));
                }
                Coop.send({ t: 'park?' });
            }), run);
            check('an old-run checkpoint is never offered or admitted into a new run',
                !cross.label && !cross.has && cross.blob === null && cross.busy === runB && !cross.got && !cross.timeout, JSON.stringify(cross));
        }
        process.exitCode = check.finish(pages);
    } finally { await s.close(); }
})().catch((e) => { console.error(e); process.exitCode = 1; });
