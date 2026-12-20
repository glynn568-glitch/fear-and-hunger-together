// End-to-end verification for fh-coop v2 features in headless Chrome against the real game:
//   1. 6-character room code relay (relay/server.js + tools/relay-client.js)
//   2. Unified #coop-lobby modal + clickable character cards + Map 10 auto-confirm
//   3. #coop-prompt contextual hint + shared switch/variable sync
//   4. Battle spectating via WebCodecs VP9 (CLIP=2) under relayOnly mode
//   5. Bed save inside FH_DATA/FH_SAVES + Continue directly from #coop-lobby
//   6. AI partner driven through tools/cdp.js (--brain none)
const fs = require('fs');
const path = require('path');
const { startRelay } = require('../relay/server');
const { startServer, launch, openPlayer, waitFor, sleep } = require('./lib');
const { checker } = require('./common');
const install = require('./helpers');
const { choose, lobbyInFront, clickLobby, watch, playIn, toTitle, errorsOf } = require('./lobbylib');

const census = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'client', 'census.json'), 'utf8'));
const onceSet = new Set(census.once || []);
const lootSwSet = new Set(census.swLoot || []);
const floorSwSet = new Set(census.swFloor || []);
const sharedSwitch = (census.sw || []).find((n) => !lootSwSet.has(n) && !floorSwSet.has(n) && n > 10 && n < 200);
const sharedVar = (census.va || []).find((n) => !onceSet.has(n) && n > 10 && n < 200);

(async () => {
    const check = checker();
    let relay, host, joiner, browser, pages = [];
    try {
        relay = await startRelay(0);
        const relayHttp = 'http://127.0.0.1:' + relay.port;
        host = await startServer(0, {
            FH_RELAY_URL: relayHttp,
            FH_RELAY: '1',
            FH_MIND: 'none',
            FH_BOT_ARGS: '--brain none',
        });
        // The launcher keeps the previous build's output. Give this guest a private log.
        const guestDir = fs.mkdtempSync(path.join(path.dirname(host.saves), 'relay-report-'));
        fs.writeFileSync(path.join(guestDir, 'launcher.log'), 'online with room code K7M-2P9 (private)\nleft K7M2P9\n');
        joiner = await startServer(0, { FH_RELAY_URL: relayHttp, FH_SAVES: path.join(guestDir, 'saves') });

        browser = await launch();
        const a = await openPlayer(browser, `http://localhost:${host.port}/`, 'Ann');
        const b = await openPlayer(browser, `http://localhost:${joiner.port}/`, 'Bo');
        pages = [a, b];
        for (const p of pages) {
            await waitFor(p, () => window.SceneManager && SceneManager._scene instanceof Scene_Title &&
                SceneManager.isCurrentSceneStarted() && !SceneManager.isSceneChanging() && window.Coop && Coop.connected, 90000, p.label + ' at title');
            await p.evaluate(install);
            await p.evaluate(watch);
        }

        // 1. 6-character room code hosting & joining through Together modal
        await choose(a, 'Together');
        await a.click('#coop-together [data-do=online]');
        await waitFor(a, () => /^[A-Z2-9]{3}-[A-Z2-9]{3}$/.test(document.querySelector('#coop-together [data-field=code]').textContent.trim()), 15000, 'host room code');
        const code = await a.evaluate(() => document.querySelector('#coop-together [data-field=code]').textContent.trim());
        check('host publishes 6-char room code', /^[A-Z2-9]{3}-[A-Z2-9]{3}$/.test(code));

        const nameFocused = () => document.activeElement === document.querySelector('#coop-together.open [data-field=name]');
        const enterName = async (p, name) => {
            await p.keyboard.type(name);
            await p.keyboard.press('Enter');
        };
        check('the unnamed host keeps the code and can type a name', await a.evaluate(nameFocused));
        await enterName(a, 'Ann');
        await waitFor(a, () => Coop.name === 'Ann' && Coop.decides === true, 5000, 'host name accepted');
        const missing = code === 'ABC-234' ? 'DEF-567' : 'ABC-234';
        await choose(b, 'Together');
        check('hosting offers a code first and Join waits for an invite', await b.evaluate(() => {
            const box = document.querySelector('#coop-together.open');
            return box.querySelector('[data-do=online]').textContent === 'Create room code' &&
                !box.querySelector('[data-do=cloudflare]').offsetWidth && box.querySelector('[data-do=join]').disabled;
        }));
        const guestViewport = b.viewport();
        await b.setViewport({ width: 1024, height: 540 });
        const join = async (value) => {
            await b.click('#coop-together.open [data-field=join]');
            await b.keyboard.down('Control');
            await b.keyboard.press('a');
            await b.keyboard.up('Control');
            await b.keyboard.type(value);
            if (!await b.evaluate((want) => document.activeElement.value === want, value)) throw new Error('Code did not replace the previous entry');
            await b.click('#coop-together.open [data-do=join]');
        };
        await join(missing);
        await waitFor(b, () => /Nobody is hosting/.test(document.querySelector('#coop-together .why').textContent), 15000, 'unused code refused');
        check('refused code leaves the panel open', await b.evaluate(() => Coop.together.isOpen()));
        for (const height of [540, 600]) {
            await b.setViewport({ width: 1024, height });
            check('the wrong code and the whole error are visible at ' + height + 'px', await b.evaluate((value) => {
                const box = document.querySelector('#coop-together.open'), field = box.querySelector('[data-field=join]');
                const panel = box.getBoundingClientRect(), error = box.querySelector('.why').getBoundingClientRect();
                const input = field.getBoundingClientRect();
                return field.value === value && input.top >= panel.top && error.height > 0 && error.top >= input.bottom &&
                    error.top - input.bottom < 48 && error.bottom <= Math.min(innerHeight, panel.bottom);
            }, missing));
        }
        await b.setViewport(guestViewport);
        await join(code.replace('-', ''));
        await waitFor(b, () => Coop.connected && Array.from(Coop.peers.values()).some((p) => p.name === 'Ann'), 15000, 'joiner sees host');
        await waitFor(b, nameFocused, 5000, 'guest can enter a name');
        await b.evaluate(() => Coop.on('nametaken', () => { window.__taken = true; }));
        await enterName(b, 'Ann');
        await waitFor(b, () => window.__taken, 5000, 'duplicate name rejected');
        check('a duplicate name leaves both panels open for correction', await b.evaluate(nameFocused) &&
            await a.evaluate(() => Coop.together.isOpen() && !Coop.lobby.on));
        // Leave before correcting the rejected name. The local room would happily
        // accept it on reconnect and open the wrong player's saves.
        await b.click('#coop-together.open [data-do=leave]');
        await waitFor(b, () => Coop.connected && !Coop.peers.size &&
            document.querySelector('#coop-together.open [data-do=join]').offsetWidth &&
            document.querySelector('#coop-together.open [data-rule=loot]').offsetWidth, 15000, 'local room after Leave');
        await waitFor(a, () => !Coop.peers.size, 15000, 'guest left the host');
        const fresh = await b.evaluate(() => !Coop.name && !Coop.loadName() &&
            !document.querySelector('#coop-together [data-field=name]').value);
        check('Leave after a refused name keeps a fresh profile unnamed', fresh);
        if (!fresh) throw new Error('rejected name came back on Leave');
        await join(code);
        await waitFor(b, () => Coop.connected && Array.from(Coop.peers.values()).some((p) => p.name === 'Ann'), 15000, 'guest rejoins');
        await waitFor(b, nameFocused, 5000, 'name prompt after rejoining');
        await b.evaluate(() => { window.__taken = false; });
        await enterName(b, 'Ann');
        await waitFor(b, () => window.__taken, 5000, 'duplicate rejected again');
        await waitFor(b, nameFocused, 5000, 'guest can correct the duplicate in place');
        await enterName(b, 'Bo');
        await waitFor(a, () => Array.from(Coop.peers.values()).some((p) => p.name === 'Bo'), 15000, 'host sees joiner');
        await waitFor(b, () => Coop.loadName() === 'Bo', 5000, 'accepted name remembered');
        check('friend joins via 6-char room code', true);

        // Read what each player would paste, including the refused invite from before joining.
        for (const p of pages) {
            check(p.label + ' reaches the lobby after correcting the name', await lobbyInFront(p));
            await p.evaluate(() => {
                navigator.clipboard.writeText = async (text) => { window.__report = text; };
            });
            if (p === a) {
                await clickLobby(a, '[data-do=copy]');
                check('the host can still copy the same room code', await a.evaluate(() => window.__report) === code);
                await a.evaluate(() => { window.__report = ''; });
            }
            await clickLobby(p, '[data-do=together]');
            await p.click('#coop-together.open [data-do=report]');
            await waitFor(p, () => !!window.__report, 8000, 'copy relay report');
            const report = await p.evaluate(() => window.__report);
            const events = p === a ? /online with room code/.test(report) : /could not join .*Nobody is hosting/.test(report) && /:\d\d joined /.test(report) && /left \(code\)/.test(report);
            check(p.label + ' copied report keeps relay events but omits room codes', events &&
                [code, missing, 'K7M-2P9'].every((c) => !report.includes(c) && !report.includes(c.replace('-', ''))));
        }

        for (const p of pages) await p.click('#coop-together.open [data-do=close]');

        // 2. #coop-lobby opens cleanly and hides Window_TitleCommand
        for (const p of pages) {
            await waitFor(p, () => Coop.lobby && Coop.lobby.isOpen() && SceneManager._scene && SceneManager._scene._commandWindow && !SceneManager._scene._commandWindow.visible, 15000, p.label + ' lobby modal');
        }
        check('#coop-lobby opens and hides RPG Maker title menu', true);

        await a.evaluate(() => {
            const btn = document.querySelector('#coop-lobby [data-card-act="hostpick"][data-char="661"]');
            if (btn) btn.click();
        });
        await waitFor(a, () => Coop.lobby.rows[Coop.id] && Coop.lobby.rows[Coop.id].pick === 661, 10000, 'Ann picks Cahara');

        // Refused atomic claim on Cahara (already taken by Ann) must leave Bo unready and say why.
        await b.evaluate(() => { Coop.send({ t: 'lobby', do: 'claim', pick: 661, ready: true }); });
        await waitFor(b, () => /Cahara is taken/.test((document.querySelector('#coop-lobby [data-field=why]') || {}).textContent || ''), 10000, 'Bo claim refused for taken Cahara');
        check('atomic claim refuses already-taken character', await b.evaluate(() => !((Coop.lobby.rows[Coop.id] || {}).ready)));

        await b.evaluate(() => {
            const btn = document.querySelector('#coop-lobby [data-card-act="pick"][data-char="663"]');
            if (btn) btn.click();
        });
        await waitFor(b, () => Coop.lobby.rows[Coop.id] && Coop.lobby.rows[Coop.id].pick === 663 && Coop.lobby.rows[Coop.id].ready === true, 10000, 'Bo picks Enki + ready');
        check('character cards claim Cahara and Enki atomically', true);

        await waitFor(a, () => {
            const s = document.querySelector('#coop-lobby [data-do="start"]');
            return s && !s.disabled;
        }, 10000, 'Start enabled');
        // With the world reply in flight, a stray Enter can open the
        // partner menu on the first playable frame, before either player moves.
        await b.evaluate(() => {
            const receive = Coop._receive;
            Coop._receive = function (msg) {
                if (msg.t !== 'world') return receive.apply(this, arguments);
                Coop._receive = receive;
                const probe = window.entryProbe = { confirms: 0, delivered: false };
                const deliver = () => {
                    if (probe.delivered) return;
                    probe.delivered = true;
                    document.removeEventListener('keydown', confirm, true);
                    receive.call(this, msg);
                };
                function confirm(e) {
                    if (e.code !== 'Enter') return;
                    probe.confirms++;
                    deliver();
                }
                document.addEventListener('keydown', confirm, true);
                setTimeout(deliver, 1500);
            };
        });
        await a.evaluate(() => document.querySelector('#coop-lobby [data-do="start"]').click());

        const done = await playIn(pages, 120000);
        check('both spawn through Map 10 opening into shared run', done.every(Boolean));
        const arrival = await b.evaluate(() => ({ ...window.entryProbe, live: Coop.world.live, choices: $gameMessage.choices() }));
        check('no extra Confirm reaches the guest during world entry', arrival.delivered && !arrival.confirms &&
            arrival.live && !arrival.choices.length, JSON.stringify(arrival));

        const stateA = await a.evaluate(() => ({ runId: Coop.world.runId, map: $gameMap.mapId(), ch: $gameSwitches.value(661) }));
        const stateB = await b.evaluate(() => ({ runId: Coop.world.runId, map: $gameMap.mapId(), ch: $gameSwitches.value(663) }));
        check('shared runId and protagonist switches match', !!stateA.runId && stateA.runId === stateB.runId && stateA.map > 0 && stateA.map === stateB.map && stateA.ch && stateB.ch, JSON.stringify({ stateA, stateB }));

        // 3. #coop-prompt + shared switch/variable sync
        const pos = await a.evaluate(() => ({ x: $gamePlayer.x, y: $gamePlayer.y }));
        await a.evaluate((x, y) => { $gamePlayer.locate(x, y); $gamePlayer.setDirection(6); }, pos.x, pos.y);
        await b.evaluate((x, y) => { $gamePlayer.locate(x + 1, y); $gamePlayer.setDirection(4); }, pos.x, pos.y);
        await waitFor(a, () => {
            const el = document.getElementById('coop-prompt');
            return el && el.style.display === 'block' && /Bo/.test(el.textContent);
        }, 10000, '#coop-prompt shows near peer');
        check('#coop-prompt shows nearby peer action hint', await a.evaluate(() => document.getElementById('coop-prompt').textContent));

        await a.evaluate((sw, va) => {
            $gameSwitches.setValue(sw, true);
            $gameVariables.setValue(va, 4242);
        }, sharedSwitch, sharedVar);
        await waitFor(b, (sw, va) => $gameSwitches.value(sw) === true && $gameVariables.value(va) === 4242, 10000, 'switch+var sync', sharedSwitch, sharedVar);
        check('shared switch and variable sync across relay', true, `sw=${sharedSwitch}, var=${sharedVar}`);

        // 4. Battle spectating via WebCodecs VP9 (CLIP=2) under relayOnly mode
        for (const p of [a, b]) {
            await waitFor(p, () => SceneManager._scene instanceof Scene_Map && !$gameMap.isEventRunning() && !$gameMessage.isBusy() && !$gamePlayer.isTransferring(), 15000, p.label + ' idle before battle');
        }
        await a.evaluate(() => { BattleManager.setup(1, true, true); SceneManager.push(Scene_Battle); });
        await waitFor(a, () => SceneManager._scene instanceof Scene_Battle && SceneManager._scene.isActive() && !SceneManager.isSceneChanging() && ['start', 'input', 'turn'].includes(BattleManager._phase), 20000, 'Ann battle active');
        await waitFor(b, () => SceneManager._scene instanceof Scene_CoopSpectate && Coop.viewer.clip === true && Coop.viewer.frames > 5, 25000, 'Bo watches WebCodecs battle stream');
        const viewStats = await b.evaluate(() => ({ clip: !!Coop.viewer.clip, video: !!Coop.viewer.video, frames: Coop.viewer.frames }));
        check('battle spectator receives WebCodecs VP9 frames over relay', viewStats.clip && !viewStats.video && viewStats.frames > 5, JSON.stringify(viewStats));
        await a.evaluate(() => BattleManager.abort());
        await waitFor(a, () => SceneManager._scene instanceof Scene_Map, 15000, 'Ann returns to map');
        await waitFor(b, () => SceneManager._scene instanceof Scene_Map, 15000, 'Bo returns to map');

        // 5. Bed save in isolated FH_SAVES + Continue directly from #coop-lobby
        await a.evaluate(() => { $gameSystem.onBeforeSave(); DataManager.saveGame(1); });
        await waitFor(b, () => {
            const info = DataManager.loadGlobalInfo() || [];
            return info.some((i) => i && i.coopRun === Coop.world.runId);
        }, 20000, 'Bo saves alongside in FH_SAVES');
        const hostSaveFile = path.join(host.saves, 'players', 'ann', 'file1.rpgsave');
        const joinSaveFile = path.join(joiner.saves, 'players', 'bo', 'file1.rpgsave');
        check('save files stored inside FH_SAVES user data dirs', fs.existsSync(hostSaveFile) && fs.existsSync(joinSaveFile), hostSaveFile);

        await toTitle(b);
        await toTitle(a);
        await waitFor(a, () => Coop.lobby.isOpen() && !!document.querySelector('#coop-lobby [data-save-slot="1"]'), 15000, 'Host lobby lists save slot 1');
        await a.evaluate(() => document.querySelector('#coop-lobby [data-save-slot="1"]').click());
        await waitFor(b, () => Coop.lobby.isOpen() && !!document.querySelector('#coop-lobby [data-card-act="own"][data-char="663"]'), 15000, 'Joiner sees own save card button');
        await b.evaluate(() => document.querySelector('#coop-lobby [data-card-act="own"][data-char="663"]').click());
        await waitFor(b, () => Coop.lobby.rows[Coop.id] && Coop.lobby.rows[Coop.id].ready === true, 10000, 'Joiner readied own save');
        await waitFor(a, () => {
            const s = document.querySelector('#coop-lobby [data-do="start"]');
            return s && !s.disabled;
        }, 10000, 'Start enabled for save');
        await a.evaluate(() => document.querySelector('#coop-lobby [data-do="start"]').click());

        await waitFor(a, (rid) => T.onMap() && Coop.world.live && Coop.world.runId === rid, 60000, 'Ann continues saved run', stateA.runId);
        await waitFor(b, (rid) => T.onMap() && Coop.world.live && Coop.world.runId === rid, 60000, 'Bo continues saved run', stateA.runId);
        check('both continue saved run directly from #coop-lobby', true);

        // 6. AI partner via tools/cdp.js (--brain none)
        await a.evaluate(() => Coop.send({ t: 'partner', on: true, anyway: true }));
        await waitFor(a, () => Array.from(Coop.peers.values()).some((p) => p.bot && p.st && p.st !== 'title'), 60000, 'AI partner arrives on map');
        check('AI partner launches and enters map via tools/cdp.js', true);
        await a.evaluate(() => Coop.send({ t: 'partner', on: false }));
        await waitFor(a, () => !Array.from(Coop.peers.values()).some((p) => p.bot), 15000, 'AI partner leaves cleanly');
        check('AI partner goes home cleanly', true);

        const errs = await errorsOf(pages);
        check('no client script errors during v2 E2E', errs.length === 0, errs.join(' || ').slice(0, 600));
    } catch (e) {
        for (const p of pages) {
            const snap = await p.evaluate(() => ({
                scene: window.SceneManager && SceneManager._scene ? SceneManager._scene.constructor.name : '',
                world: window.Coop ? { live: Coop.world.live, runId: Coop.world.runId, entering: Coop.world._entering, hostWait: Coop.world.hostWait } : null,
                lobby: window.Coop ? { on: Coop.lobby.on, going: Coop.lobby.going, line: Coop.lobby.line, mine: Coop.lobby.mine, run: Coop.lobby.run, rows: Coop.lobby.rows } : null,
                log: window.Coop ? Coop.log.slice(-18) : [],
            })).catch(() => null);
            console.log(`--- ${p.label} diagnostic ---`, JSON.stringify(snap));
            console.log(p.logs.filter((l) => !/CanvasTextAlign|Lightmask/.test(l)).slice(-15).join('\n'));
        }
        console.error(e);
        check('test ran to the end', false, e && e.message);
    } finally {
        if (browser) await browser.close().catch(() => {});
        if (joiner) joiner.kill();
        if (host) host.kill();
        if (relay) await relay.close().catch(() => {});
    }
    process.exit(check.finish(pages));
})();
