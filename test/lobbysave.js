// The lobby carrying a save on, a start called off, and "away": the real title, real keys,
// the load screen and its fade (test/lobby.js has a new run and the late Join).
//   1  carrying a save on: the host chooses it on the load screen, the friend is ready, Start loads both
//   2  the host's page reloads with a start under way: the friend is brought back to the title
//   3  someone idle at the title is away and does not hold Start up
//   4  a friend who has only a save of another run brings that character into a new run (his ruling 11/21)
const { startServer, launch, openPlayer, waitFor, sleep } = require('./lib');
const { checker } = require('./common');
const install = require('./helpers');
const { titleReady, hud, hudIs, key, lobbyIs, lobbyState, clickLobby, clickCard, watch, playIn, toTitle, who, errorsOf } = require('./lobbylib');

const PORT = 8542;

(async () => {
    const check = checker();
    let server, joiner, browser, pages = [];
    try {
        server = await startServer(PORT, { FH_MIND: 'none' });
        // The joiner's PC keeps no room of its own: a spec trace (FH_LOBBY_TRACE) is the host's alone.
        joiner = await startServer(PORT + 100, { FH_JOIN: `http://localhost:${PORT}/`, FH_LOBBY_TRACE: null });
        browser = await launch();
        const a = await openPlayer(browser, `http://localhost:${PORT}/?name=Ann`, 'Ann');
        const b = await openPlayer(browser, `http://localhost:${PORT + 100}/?name=Bo`, 'Bo');
        pages = [a, b];
        for (const p of pages) { await waitFor(p, titleReady, 90000, p.label + ' at the title'); await p.evaluate(install); await p.evaluate(watch); }
        const errors = async (label) => { const errs = await errorsOf(pages); check(label + ': no script errors', errs.length === 0, errs.join(' || ').slice(0, 600)); };

        // A night played and saved, without its opening: Ann as Enki founds it, Bo as D'arce is in it,
        // Ann saves and Bo's game saves alongside.
        await a.evaluate(() => T.quickStart(4, 27, 67));
        await waitFor(a, () => T.onMap(), 60000, 'Ann on the map');
        await a.evaluate(() => { T.settle(); T.begin(); });
        await waitFor(a, () => Coop.world.live, 15000, 'Ann in');
        await b.evaluate(() => T.quickStart(3, 27, 66));
        await waitFor(b, () => T.onMap(), 60000, 'Bo on the map');
        await b.evaluate(() => { T.settle(); T.begin(); });
        await waitFor(b, () => Coop.world.live, 15000, 'Bo in');
        await sleep(500);
        await a.evaluate(() => { $gameSystem.onBeforeSave(); DataManager.saveGame(1); });
        const saved = await waitFor(b, () => { const info = DataManager.loadGlobalInfo() || []; return info.some((i) => i && i.coopRun === Coop.world.runId); }, 20000, 'Bo saved alongside').then(() => true, () => false);
        const runId = await a.evaluate(() => Coop.world.runId);
        check('a night played and saved by both', saved && !!runId, JSON.stringify({ saved, runId }));
        await toTitle(a);
        await waitFor(a, () => Coop.lobby.isOpen() && Coop.lobby.founded, 10000, 'Ann at title with run still under way');
        const stHostInProg = await lobbyState(a);
        check('host at title while friend is still in says who is in and how to load a save',
            stHostInProg.saves.length === 0
            && /Bo still in/.test(stHostInProg.runText) && !/New run/.test(stHostInProg.runText)
            && /Bo is still in the run.*load a save.*return to the title/i.test(stHostInProg.why),
            JSON.stringify(stHostInProg));
        await toTitle(b);
        await waitFor(a, () => Coop.lobby.on && !Coop.lobby.founded, 10000, 'run ended once Bo returned to title');

        //--- 1. carrying a save on -------------------------------------------------
        check('the run ended: the host chooses again', await lobbyIs(a) && (await lobbyState(a)).saves.some((s) => s.slot === '1'), JSON.stringify(await lobbyState(a)));
        // Bug #11: newest save shows a Latest badge, playtime, and clock time; Map 73 intro saves are labeled Intro.
        const pickerInfo = await a.evaluate(() => {
            const raw1 = StorageManager.load(1);
            const c = JsonEx.parse(raw1);
            c.map._mapId = 73;
            c.coop = Object.assign({}, c.coop || {}, { runId: '', stamp: 0 });
            StorageManager.save(6, JsonEx.stringify(c));
            const info = DataManager.loadGlobalInfo() || [];
            const now = Date.now();
            info[1] = Object.assign({}, info[1], { timestamp: now, playtime: '03:12:40' });
            info[6] = Object.assign({}, info[1], { timestamp: now - 3600000, playtime: '00:00:54', coopRun: '' });
            DataManager.saveGlobalInfo(info);
            Coop.lobby.render();
            const btns = Array.from(document.querySelectorAll('#coop-lobby [data-save-slot]')).map((b) => ({
                slot: b.dataset.saveSlot,
                latest: !!b.querySelector('.save-latest'),
                main: (b.querySelector('.save-main') || {}).textContent || '',
                meta: (b.querySelector('.save-meta') || {}).textContent || '',
            }));
            StorageManager.remove(6);
            info[6] = null;
            DataManager.saveGlobalInfo(info);
            Coop.lobby.render();
            return btns;
        });
        check('host save picker marks newest save Latest with playtime/clock and labels Map 73 Intro',
            pickerInfo.length >= 2 && pickerInfo[0].slot === '1' && pickerInfo[0].latest
            && /03:12:40/.test(pickerInfo[0].meta) && /\d{1,2}:\d{2}\s[AP]M/.test(pickerInfo[0].meta)
            && pickerInfo[1].slot === '6' && !pickerInfo[1].latest
            && /Intro/.test(pickerInfo[1].main) && /00:00:54/.test(pickerInfo[1].meta),
            JSON.stringify(pickerInfo));
        // A save with no character in it yet, the newest, so it lists at the front (11/24 review: only a buzz).
        await a.evaluate(() => {
            const chars = [661, 662, 663, 664], was = chars.map((s) => $gameSwitches._data[s]);
            for (const s of chars) $gameSwitches._data[s] = false;
            $gameSystem.onBeforeSave();
            DataManager.saveGame(5);
            chars.forEach((s, i) => { $gameSwitches._data[s] = was[i]; });
            Coop.lobby.render();
        });
        await clickLobby(a, '[data-save-slot="5"]');
        await sleep(300);
        const noChar = await a.evaluate(() => ({ open: Coop.lobby.isOpen(), live: Coop.world.live, toast: (document.getElementById('coop-toast') || {}).textContent || '', why: (document.querySelector('#coop-lobby [data-field=why]') || {}).textContent || '' }));
        check('a save with no character in it says so, and the lobby stays open', noChar.open && !noChar.live && /no character in it/.test(noChar.toast), JSON.stringify(noChar));
        await a.evaluate(() => { StorageManager.remove(5); Coop.lobby.render(); });
        await clickLobby(a, '[data-save-slot="1"]');
        await waitFor(a, () => !!document.querySelector('#coop-lobby [data-save-slot="1"].on'), 10000, 'Ann save 1 selected');
        check('choosing a save loads nothing: lobby shows the save selected', !(await a.evaluate(() => Coop.world.live)) && (await lobbyState(a)).startDisabled && /waiting on Bo/.test((await lobbyState(a)).startText), JSON.stringify(await lobbyState(a)));
        await waitFor(b, () => /Continue/.test((document.querySelector('#coop-lobby [data-part=run]') || {}).textContent || ''), 10000, 'Bo sees Continue run');
        check('the friend sees Continue and their own save on D\'arce', !!(await lobbyState(b)).cards.find((c) => c.char === 662 && c.acts.some((x) => x.act === 'own')) && (await lobbyState(b)).cards.find((c) => c.char === 663).taken, JSON.stringify(await lobbyState(b)));
        await sleep(400);
        check('the corner list says which run, on the host\'s row', /^Ann continuing.*, Enki \| Bo choosing/.test(await hud(b)), await hud(b));
        const offered = (await lobbyState(b)).cards.find((c) => c.char === 662);
        check('a suggested save is not ready while the host is waiting', !/Ready/.test(offered.badge) &&
            offered.acts.every((a) => !/Ready/.test(a.text)) && (await lobbyState(a)).startDisabled, JSON.stringify(offered));
        check('the matching save comes before Start fresh in D-pad and Tab order',
            await b.evaluate(() => document.querySelector('#coop-lobby .coop-card[data-char="662"] button')?.dataset.cardAct === 'own'));
        await b.click('#coop-lobby .coop-card[data-char="662"] .card-name');
        await waitFor(a, () => { const s = document.querySelector('#coop-lobby [data-do=start]'); return s && !s.disabled; }, 10000, 'Start enabled');
        // The host can enable Start before the joiner's copy of the same update arrives.
        // Wait for the room's reply on Bo's PC, then check the rendered card separately.
        await waitFor(b, (id) => Coop.lobby.run?.runId === id && Coop.lobby.rows[Coop.id]?.ready,
            10000, 'Bo receives confirmation of the save', runId);
        const choice = await b.evaluate(() => {
            const row = Coop.lobby.rows[Coop.id];
            return { pick: row.pick, has: row.has, slot: Coop.lobby.mine?.slot };
        });
        check('the card itself defaults to the matching save instead of starting over',
            !choice.pick && choice.has === 662 && choice.slot === 1, JSON.stringify(choice));
        if (choice.pick) await clickCard(b, 'own', 662);
        const confirmed = (await lobbyState(b)).cards.find((c) => c.char === 662);
        check('Ready appears on the confirmed save with its slot',
            confirmed?.mine && /^Ready · /.test(confirmed.badge) && /Slot 1$/.test(confirmed.badge) &&
            confirmed.acts.some((x) => x.act === 'own' && x.slot === '1' && x.big), JSON.stringify(confirmed));
        check('chosen', !(await lobbyState(a)).startDisabled && await hudIs(a, /Bo D'arce/), await hud(a));
        await clickLobby(a, '[data-do=start]');
        const live = () => SceneManager._scene instanceof Scene_Map && Coop.world.live && !$gamePlayer.isTransferring() && SceneManager._scene.isActive();
        const loadedA = await waitFor(a, live, 40000, 'Ann in').then(() => true, () => false);
        const loadedB = await waitFor(b, live, 40000, 'Bo in').then(() => true, () => false);
        const runs = [await a.evaluate(() => Coop.world.runId), await b.evaluate(() => Coop.world.runId)];
        check('Start loads both saves into the run they were saved in', loadedA && loadedB && runs[0] === runId && runs[1] === runId, JSON.stringify({ loadedA, loadedB, runs, runId }));
        const wa3 = await who(a), wb3 = await who(b);
        check('each is who their save is', wa3.is.join() === '663' && wb3.is.join() === '662', JSON.stringify({ wa3, wb3 }));
        await sleep(1500);
        check('each sees the other in the dungeon again', (await a.evaluate(() => Coop.others().some((p) => p.name === 'Bo' && p.st !== 'title'))) && (await b.evaluate(() => Coop.others().some((p) => p.name === 'Ann' && p.st !== 'title'))));
        await errors('carrying a save on');
        // 11/21: the joiner's PC kept nothing past "joined". Its page's notes (the lobby as it saw it) go in its own log.
        let joinerLog = '';
        try { joinerLog = require('fs').readFileSync(require('path').join(require('path').dirname(joiner.saves), 'server-' + (PORT + 100) + '.log'), 'utf8'); } catch (e) { /* none */ }
        check('the joiner\'s own PC keeps its lobby in its log', /note Bo: lobby: on/.test(joinerLog) && /note Bo: lobby modal: /.test(joinerLog),
            joinerLog.split('\n').filter((l) => / note /.test(l)).slice(0, 8).join(' || '));

        //--- 2. the host's page reloads with a start under way -------------------------
        await toTitle(b);
        await toTitle(a);
        await lobbyIs(a);
        await clickCard(a, 'hostpick', 661);
        await lobbyIs(b);
        await waitFor(b, () => !!document.querySelector('#coop-lobby [data-card-act=other][data-char="662"]'), 10000, 'Bo sees a save from another run for other run');
        check('a new run: the friend\'s save is of another run, offered as a save from another run', !!(await lobbyState(b)).cards.find((c) => c.char === 662 && c.acts.some((x) => x.act === 'other' && /Other run · Slot/.test(x.text))), JSON.stringify(await lobbyState(b)));
        await clickCard(b, 'pick', 664);
        await waitFor(a, () => { const s = document.querySelector('#coop-lobby [data-do=start]'); return s && !s.disabled; }, 10000, 'Start ready');
        await clickLobby(a, '[data-do=start]');
        await waitFor(b, () => SceneManager._scene instanceof Scene_Map, 20000, 'Bo\'s game to start').catch(() => {});
        await a.reload({ waitUntil: 'domcontentloaded' });
        const back = await waitFor(b, titleReady, 30000, 'Bo back at the title').then(() => true, () => false);
        check('the host\'s page reloads during the start: the friend is brought back to the title', back && !(await b.evaluate(() => Coop.world.live || Coop.lobby.going)));
        await waitFor(a, titleReady, 90000, 'Ann at the title again');
        await a.evaluate(install);
        await a.evaluate(watch);
        check('and the lobby starts over: the host chooses', await lobbyIs(a) && await lobbyIs(b) && /Waiting for Ann/.test((await lobbyState(b)).runText), JSON.stringify([await lobbyState(a), await lobbyState(b)]));
        await errors('a start called off');

        //--- 3. away --------------------------------------------------------------------
        await clickCard(a, 'hostpick', 661);
        await waitFor(a, () => { const s = document.querySelector('#coop-lobby [data-do=start]'); return s && s.disabled && /waiting on Bo/.test(s.textContent); }, 10000, 'Start waiting on Bo');
        check('someone here who has not chosen holds Start up', (await lobbyState(a)).startDisabled && /waiting on Bo/.test((await lobbyState(a)).startText), JSON.stringify(await lobbyState(a)));
        // What Bo's page said and what it took for a key, for the day this check fails (it did once, 11/11).
        await b.evaluate(() => {
            window.__said = [];
            const t0 = Date.now();
            const send = Coop.send;
            Coop.send = function (m) { if (m && m.t === 'lobby') window.__said.push((Date.now() - t0) + ' ' + m.do + ' ' + m.on); return send.apply(this, arguments); };
            for (const type of ['keydown', 'mousedown', 'touchstart']) document.addEventListener(type, (e) => window.__said.push((Date.now() - t0) + ' ' + type + ' ' + (e.code || '')), true);
            Coop.lobby.awayAfter = 1500;
        });
        const awayOk = await waitFor(a, () => { const s = document.querySelector('#coop-lobby [data-do=start]'); return s && !s.disabled; }, 10000, 'Start enabled while away').then(() => true, () => false) && await hudIs(a, /Bo away/);
        check('idle at the title: away, and Start no longer waits for them', awayOk, (await hud(a)) + ' || Bo: ' + JSON.stringify(await b.evaluate(() => ({
            said: window.__said, latest: Input._latestButton, held: Object.keys(Input._currentState).filter((k) => Input._currentState[k]), pads: Array.from(navigator.getGamepads ? navigator.getGamepads() : []).filter(Boolean).length,
            row: Coop.lobby.rows[Coop.id], on: Coop.lobby.on, host: Coop.lobby.host, id: Coop.id,
        }))) + ' || Ann: ' + JSON.stringify(await a.evaluate(() => ({ rows: Coop.lobby.rows, others: Coop.others().map((p) => [p.id, p.name, p.st, p.up]) }))));
        await b.evaluate(() => { Coop.lobby.awayAfter = 300000; });
        await key(b, 'ArrowDown');
        check('a key: here again, and waited for', await waitFor(a, () => { const s = document.querySelector('#coop-lobby [data-do=start]'); return s && s.disabled && /waiting on Bo/.test(s.textContent); }, 10000, 'Start waiting on Bo again').then(() => true, () => false) && await hudIs(a, /Bo choosing/), await hud(a));
        await b.evaluate(() => { Coop.lobby.awayAfter = 500; });
        await waitFor(b, () => !!(Coop.lobby.rows[Coop.id] || {}).away, 10000, 'Bo away again');
        await b.evaluate(() => {
            const btn = document.querySelector('#coop-lobby.open [data-card-act="pick"][data-char="664"]');
            btn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
            btn.click();
            Coop.lobby.awayAfter = 300000;
        });
        const clickAwayOk = await waitFor(b, () => { const r = Coop.lobby.rows[Coop.id] || {}; return !r.away && !!r.ready; }, 3000, 'click while away clears away and readies').then(() => true, () => false);
        check('clicking a character card while away clears away and readies on the first click', clickAwayOk, JSON.stringify(await b.evaluate(() => Coop.lobby.rows[Coop.id])));
        await clickLobby(b, '[data-do=unready]');
        await waitFor(b, () => !(Coop.lobby.rows[Coop.id] || {}).ready, 10000, 'Bo unready before saved-other section');
        await errors('away');

        //--- 4. a save of another run, brought into this one --------------------------
        // 11/21 live: pho's friend had only saves of other runs, and nothing on screen offered them. His ruling: the
        // host's run takes priority and nobody's save is blocked; the character comes in as saved, the world is the host's.
        const saved4 = await b.evaluate(() => {
            const info = DataManager.loadGlobalInfo() || [];
            const slot = info.findIndex((i, n) => n > 0 && i && i.coopRun);
            const c = JsonEx.parse(StorageManager.load(slot));
            const lead = c.actors._data[c.party._actors[0]];
            return { slot, runId: c.coop.runId, level: lead._level, items: Object.keys(c.party._items).length };
        });
        // A save made while dead (the alongside save keeps you as you are) is no character to bring: here as Ragnvaldr.
        await b.evaluate((slot) => {
            const c = JsonEx.parse(StorageManager.load(slot));
            c.switches._data[662] = false;
            c.switches._data[664] = true;
            c.coop.dead = true;
            StorageManager.save(5, JsonEx.stringify(c));
            const info = DataManager.loadGlobalInfo() || [];
            info[5] = Object.assign({}, info[slot], { timestamp: Date.now() });
            DataManager.saveGlobalInfo(info);
            Coop.lobby.render();
        }, saved4.slot);
        await sleep(300);
        const st4 = await lobbyState(b);
        check('a save made dead is not offered',
            st4.cards.find((c) => c.char === 662).acts.some((x) => x.act === 'other')
            && !st4.cards.find((c) => c.char === 664).acts.some((x) => x.act === 'other'),
            JSON.stringify(st4));
        await clickCard(b, 'other', 662);
        await sleep(200);
        const st4Confirm = await lobbyState(b);
        check('a save of another run asks first, and says what it means',
            st4Confirm.cards.find((c) => c.char === 662).acts.some((x) => x.act === 'other' && x.text === 'Confirm import')
            && /progress stays behind/.test(st4Confirm.why),
            JSON.stringify(st4Confirm));
        await clickCard(b, 'other', 662);
        await waitFor(a, () => { const s = document.querySelector('#coop-lobby [data-do=start]'); return s && !s.disabled; }, 10000, 'Start enabled after confirm');
        await waitFor(b, () => !!(Coop.lobby.rows[Coop.id] || {}).ready, 10000, 'Bo sees D\'arce ready');
        check('brought: card shows D\'arce ready, and the host can start', (await lobbyState(b)).cards.find((c) => c.char === 662).mine && !(await lobbyState(a)).startDisabled && await hudIs(a, /Bo D'arce/), JSON.stringify(await lobbyState(b)));
        // The room lists the players it called before it tells them to start.
        // Hold go and the messages behind it in wire order. The guest's page
        // stalls through the opening, so it also stops reporting title frames.
        await clickLobby(b, '[data-do=together]');
        for (const p of pages) await p.evaluate(() => {
            const receive = Coop._receive, report = Coop.reportPresence;
            const pending = window.heldStart = [];
            Coop._receive = function (msg) {
                if (!pending.length && msg.t !== 'go') return receive.call(this, msg);
                if (!pending.length && Coop.id !== Coop.lobby.host) Coop.reportPresence = () => {};
                pending.push(msg);
            };
            window.releaseStart = () => {
                Coop._receive = receive;
                Coop.reportPresence = report;
                delete window.releaseStart;
                delete window.heldStart;
                for (const m of pending) receive.call(Coop, m);
            };
        });
        await clickLobby(a, '[data-do=start]');
        for (const p of pages) await waitFor(p, () => window.heldStart.length && Coop.lobby.line.includes(Coop.id) && !Coop.lobby.isOpen(),
            10000, 'called and waiting for the start command');
        const guest = await b.evaluate(() => {
            const open = Coop.together.isOpen();
            Coop.together.close();
            const w = SceneManager._scene._commandWindow;
            return { open, active: w.active, visible: w.visible };
        });
        check('closing Together during Start leaves the guest title menu disabled',
            guest.open && !guest.active && !guest.visible, JSON.stringify(guest));
        const menu = await a.evaluate(() => {
            const w = SceneManager._scene._commandWindow;
            return { visible: w.visible, active: w.active, command: w.currentSymbol() };
        });
        await key(a, 'Enter');
        const beforeGo = await a.evaluate(() => ({
            scene: SceneManager._scene.constructor.name,
            title: SceneManager._scene instanceof Scene_Title && !SceneManager.isSceneChanging(),
        }));
        check('Confirm between Start and the opening cannot choose Continue', !menu.visible && !menu.active && beforeGo.title,
            JSON.stringify({ menu, beforeGo }));
        await a.evaluate(() => window.releaseStart());
        const ann4 = (await playIn([a], 300000))[0];
        await waitFor(b, () => window.heldStart.some((m) => m.t === 'lobby' && m.founded && m.line.includes(Coop.id)),
            10000, 'the new run arrived while the guest was still called');
        await b.evaluate(() => {
            const load = DataManager.loadGame;
            DataManager.loadGame = function (slot) {
                DataManager.loadGame = load;
                window.importedSlot = slot;
                return load.apply(this, arguments);
            };
            window.releaseStart();
        });
        await waitFor(b, () => !!window.importedSlot || (Coop.lobby.isOpen() && !Coop.lobby.going), 15000, 'guest load decision');
        const slot4 = await b.evaluate(() => window.importedSlot || 0);
        check('the delayed guest loads the confirmed slot after the new run arrives', slot4 === saved4.slot, JSON.stringify({ slot4, saved4 }));
        if (!slot4) throw new Error('The guest returned to the title without loading a save');
        const bo4 = await waitFor(b, () => SceneManager._scene instanceof Scene_Map && Coop.world.live && !$gamePlayer.isTransferring(), 60000, 'Bo in').then(() => true, () => false);
        const runA = await a.evaluate(() => Coop.world.runId);
        const wa4 = await who(a), wb4 = await who(b);
        check('the host entered as the character chosen for the new run', wa4.is.join() === '661', JSON.stringify(wa4));
        check('the host starts a new run, and the friend comes in as the save of the other run', ann4 && bo4 && runA && runA !== saved4.runId
            && (await b.evaluate(() => Coop.world.runId)) === runA && wb4.is.join() === '662', JSON.stringify({ ann4, bo4, runA, saved4, wb4 }));
        const kept4 = await b.evaluate(() => ({ level: $gameParty.leader().level, items: Object.keys($gameParty._items).length }));
        check('as saved: the same level and the same things', kept4.level === saved4.level && kept4.items === saved4.items, JSON.stringify({ kept4, saved4 }));
        const beside = await waitFor(b, () => { const ann = Coop.others().find((p) => p.name === 'Ann'); return !!ann && ann.m === $gameMap.mapId() && !$gamePlayer.isTransferring(); }, 20000, 'Bo beside Ann').then(() => true, () => false);
        check('set down beside the host, not where the other run left them', beside, JSON.stringify(await b.evaluate(() => ({ m: $gameMap.mapId(), others: Coop.others().map((p) => [p.name, p.m]) }))));
        check('the other run\'s save is still there, untouched', await b.evaluate((slot, runId) => { const i = (DataManager.loadGlobalInfo() || [])[slot]; return !!i && i.coopRun === runId; }, saved4.slot, saved4.runId), JSON.stringify(saved4));
        await errors('a save of another run');
    } catch (e) {
        console.error(e);
        check('test ran to the end', false);
    }
    const code = check.finish(pages);
    if (browser) await browser.close();
    for (const s of [server, joiner]) if (s) s.kill();
    process.exit(code);
})();
