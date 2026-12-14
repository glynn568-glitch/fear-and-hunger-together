// The host's game decides which run is played. A friend who gets into the
// dungeon first waits for the host to start or continue one, and then joins
// it, instead of founding a run of their own that the host cannot join.
// Not for ever: a host who does not start lets them go on alone, and a host
// waiting as the dead (loaded a save they died in) holds nobody up.
const { startServer, launch, openPlayer, waitFor, sleep } = require('./lib');
const install = require('./helpers');
const { checker } = require('./common');

const hud = (p) => p.evaluate(() => (document.getElementById('coop-hud') ? document.getElementById('coop-hud').innerText : ''));

// A host on this PC and a friend through their own server.
async function pair(browser, port, env) {
    const host = await startServer(port, env);
    const joiner = await startServer(port + 100, Object.assign({ FH_JOIN: `http://localhost:${port}/` }, env));
    const a = await openPlayer(browser, `http://localhost:${port}/?name=Ann`, 'host');
    const b = await openPlayer(browser, `http://localhost:${port + 100}/?name=Bo`, 'friend');
    for (const p of [a, b]) {
        await waitFor(p, () => window.SceneManager && SceneManager._scene instanceof Scene_Title && window.Coop && Coop.connected && Coop.peers.size === 1, 90000, 'title + connection');
        await p.evaluate(install);
    }
    await sleep(600);
    return { a, b, close: async () => { await a.close(); await b.close(); host.kill(); joiner.kill(); } };
}

const friendEnters = async (b) => {
    await b.evaluate(() => T.quickStart(3, 28, 67));
    await waitFor(b, () => T.onMap(), 60000, 'friend on map');
    await b.evaluate(() => T.begin());
};

// Same swing title.js uses: 400 landed hits, states the morning star added.
function balanceSwing() {
    const actor = $gameActors.actor(1), keep = actor._equips[0].object();
    $gameTroop.setup(1);
    actor._equips[0].setObject($dataWeapons[38]);
    actor.refresh();
    const n = {};
    let landed = 0, added = 0;
    for (let i = 0; landed < 400 && i < 4000; i++) {
        const t = $gameTroop.members()[i % 4];
        t.recoverAll();
        t.clearStates();
        const act = new Game_Action(actor);
        act.setAttack();
        act.apply(t);
        if (!(t.result().isHit() && t.isAlive())) continue;
        landed++;
        for (const sid of t.result().addedStates) { n[sid] = (n[sid] || 0) + 1; added++; }
    }
    const st = $dataStates[29];
    const hrgT = st.traits.find((x) => x.code === 22 && x.dataId === 7);
    const item = $dataItems[115];
    if ($gameParty.numItems(item) < 2) $gameParty.gainItem(item, 2);
    let stone = 'missing';
    if (window.Coop && Coop.soulStone) { const got = Coop.soulStone(); stone = got ? got.id : null; }
    actor._equips[0].setObject(keep);
    actor.refresh();
    $gameTroop.clear();
    return {
        bleed: landed ? (n[29] || 0) / landed : null, stun: landed ? (n[28] || 0) / landed : null,
        added, landed, hrg: hrgT ? hrgT.value : null, auto: st.autoRemovalTiming, turns: st.maxTurns,
        stone, run: window.Coop ? Coop.balance : null,
    };
}

(async () => {
    const check = checker();
    const browser = await launch();
    const pages = [];
    try {
        //--- the friend is first; the host starts; the friend joins the host's run
        let s = await pair(browser, 8498, {});
        let { a, b } = s;
        pages.push(a, b);
        // With the lobby (client/lobby.js) the friend's modal leaves the run choice to the host.
        await waitFor(b, () => Coop.lobby && Coop.lobby.isOpen(), 10000, 'friend lobby modal');
        const lobB = await b.evaluate(() => ({ runText: (document.querySelector('#coop-lobby [data-part=run]') || {}).textContent || '', hasHostRunBtn: !!document.querySelector('#coop-lobby [data-run], #coop-lobby [data-save-slot]') }));
        check('the friend\'s title leaves the run to the host', /Waiting for Ann to choose a run/.test(lobB.runText) && !lobB.hasHostRunBtn && /Ann/.test(await hud(b)), JSON.stringify(lobB) + ' / ' + await hud(b));
        check('the host\'s does not', !/sets the run/.test(await hud(a)), await hud(a));
        await friendEnters(b);
        await waitFor(b, () => Coop.world.hostWait === 'Ann', 10000, 'the friend is told to wait');
        await sleep(3000);
        check('the friend waits instead of founding a run of their own', await b.evaluate(() => !Coop.world.live && Coop.world.hostWait === 'Ann'));
        check('and is told so on screen', /waiting for Ann to start or continue a game/.test(await hud(b)), await hud(b));
        await a.evaluate(() => T.quickStart(1, 27, 67));
        await waitFor(a, () => T.onMap(), 60000, 'host on map');
        await a.evaluate(() => { $gameSwitches.setValue(25, true); T.begin(); });
        await waitFor(a, () => Coop.world.live, 10000, 'host live');
        await waitFor(b, () => Coop.world.live, 10000, 'friend joins the host\'s run');
        const runs = [await a.evaluate(() => Coop.world.runId), await b.evaluate(() => Coop.world.runId)];
        check('once the host is in, the friend joins the host\'s run', runs[0] && runs[0] === runs[1], runs.join(' vs '));
        check('and has the host\'s world', await b.evaluate(() => $gameSwitches.value(25) && !Coop.world.hostWait));
        await sleep(600); // the corner list redraws four times a second
        check('the waiting notice is gone', !/waiting for/.test(await hud(b)), await hud(b));
        await s.close();

        //--- a host who never starts: after the wait, the friend goes on alone
        s = await pair(browser, 8499, { FH_HOST_WAIT: '5000' });
        ({ a, b } = s);
        pages.push(a, b);
        await friendEnters(b);
        await waitFor(b, () => Coop.world.hostWait === 'Ann', 10000, 'the friend waits');
        await waitFor(b, () => Coop.world.live, 15000, 'the friend goes on alone');
        check('a host who does not start within the wait does not keep the friend out for ever', await b.evaluate(() => Coop.world.live && !Coop.world.hostWait));
        await s.close();

        //--- the host loads a save they died in: they wait for a living player, and hold nobody up
        s = await pair(browser, 8497, {});
        ({ a, b } = s);
        pages.push(a, b);
        await a.evaluate(() => Coop.send({ t: 'world?', how: 'load', dead: true, ini: [], runId: '', stamp: 0 }));
        await sleep(800);
        await friendEnters(b);
        await waitFor(b, () => Coop.world.live, 15000, 'the friend founds the run');
        check('a host waiting as the dead does not hold the friend up', await b.evaluate(() => Coop.world.live && !Coop.world.hostWait));
        await s.close();

        //--- Balance changes: the host's switch, on both games. Host 8502, joiner 8602.
        s = await pair(browser, 8502, {});
        ({ a, b } = s);
        pages.push(a, b);
        await friendEnters(b);
        await waitFor(b, () => Coop.world.hostWait === 'Ann', 10000, 'the friend waits for balance');
        await a.evaluate(() => T.quickStart(1, 27, 67));
        await waitFor(a, () => T.onMap(), 60000, 'host on map for balance');
        await a.evaluate(() => T.begin());
        await waitFor(a, () => Coop.world.live, 10000, 'host live for balance');
        await waitFor(b, () => Coop.world.live, 10000, 'friend in the host\'s run for balance');
        await sleep(400);
        await a.evaluate(() => SceneManager.push(Scene_Options));
        await waitFor(a, () => SceneManager._scene instanceof Scene_Options && SceneManager._scene._categoryWindow && !SceneManager.isSceneChanging(), 10000, 'host Options open');
        const offOpt = await a.evaluate(() => {
            const s = SceneManager._scene, cats = s._categoryWindow;
            cats.select(cats._list.findIndex((c) => c.name === 'General'));
            cats.updateHelp();
            const w = s._optionsWindow, i = w._list.findIndex((c) => c.symbol === 'coopBalance');
            const cat = window.Yanfly && Yanfly.Param && Yanfly.Param.OptionsCategories && Yanfly.Param.OptionsCategories.find((c) => c.Name === 'General');
            const opt = cat && cat.OptionsList.find((o) => o.Symbol === 'coopBalance');
            const help = opt ? JSON.parse(opt.HelpDesc) : '';
            // The help box shows two lines and cuts each at its edge: every line of ours must fit.
            const hw = s._helpWindow, cut = [];
            for (const o of cat ? cat.OptionsList : []) {
                if (!/^coop/.test(o.Symbol)) continue;
                const lines = JSON.parse(o.HelpDesc).split('\n');
                if (lines.length > 2) cut.push(o.Symbol + ': ' + lines.length + ' lines');
                for (const line of lines) if (hw.textWidth(line) > hw.contentsWidth()) cut.push(o.Symbol + ': ' + line);
            }
            if (i < 0) return { listed: false, symbols: w._list.map((c) => c.symbol), help, cut, decides: !!Coop.decides };
            const was = ConfigManager.coopBalance;
            w.select(i);
            w.processOk();
            return { listed: true, name: w.commandName(i), was, now: ConfigManager.coopBalance, saved: ConfigManager.makeData().coopBalance, help, cut, decides: !!Coop.decides };
        });
        check('Options lists Balance changes under General for the host, on, and OK turns it off',
            offOpt.listed === true && offOpt.name === 'Balance changes' && offOpt.was === true && offOpt.now === false && offOpt.saved === false
            && /^Weapons do what their text says/.test(offOpt.help) && /Set by the host/.test(offOpt.help),
            JSON.stringify(offOpt));
        check('the help of every co-op option fits its box', offOpt.cut.length === 0, JSON.stringify(offOpt.cut));
        await sleep(800);
        const off = await b.evaluate(balanceSwing);
        const sawOff = !!(off && off.added === 0 && off.landed > 0 && off.hrg === -0.1 && off.auto === 0 && off.stone === null);
        check('host turns balance off: the joiner\'s morning star inflicts nothing, bleed is the old one, and two soul stones call nobody', sawOff, JSON.stringify(off));
        const onOpt = await a.evaluate(() => {
            const w = SceneManager._scene && SceneManager._scene._optionsWindow;
            if (!w) return { listed: false };
            const i = w._list.findIndex((c) => c.symbol === 'coopBalance');
            if (i < 0) return { listed: false };
            w.select(i);
            w.processOk();
            return { now: ConfigManager.coopBalance };
        });
        await a.evaluate(() => { if (SceneManager._scene instanceof Scene_Options) SceneManager.pop(); });
        await sleep(800);
        const back = await b.evaluate(balanceSwing);
        check('host turns balance on again: the joiner\'s morning star rates return',
            !!(onOpt.now === true && sawOff && back.bleed > 0.25 && back.bleed < 0.45 && back.stun > 0.05 && back.stun < 0.2 && back.turns === 4 && back.hrg === -0.05 && back.auto === 2 && back.stone === 115),
            JSON.stringify({ onOpt, back }));
        await b.evaluate(() => SceneManager.push(Scene_Options));
        await waitFor(b, () => SceneManager._scene instanceof Scene_Options && SceneManager._scene._categoryWindow && !SceneManager.isSceneChanging(), 10000, 'joiner Options open');
        const flip = await b.evaluate(() => {
            const s = SceneManager._scene, cats = s._categoryWindow;
            cats.select(cats._list.findIndex((c) => c.name === 'General'));
            cats.updateHelp();
            const w = s._optionsWindow;
            const listed = w._list.some((c) => c.symbol === 'coopBalance');
            ConfigManager.coopBalance = false;
            ConfigManager.save();
            if (SceneManager._scene instanceof Scene_Options) SceneManager.pop();
            return { listed, choice: ConfigManager.coopBalance, run: Coop.balance };
        });
        await sleep(600);
        const still = await b.evaluate(balanceSwing);
        check('a joiner flipping its own option changes nothing',
            flip.listed === false && flip.choice === false && flip.run === true && still.run === true
            && still.bleed > 0.25 && still.bleed < 0.45 && still.stun > 0.05 && still.stun < 0.2 && still.hrg === -0.05 && still.stone === 115,
            JSON.stringify({ flip, still }));
        const hexOffBefore = await b.evaluate(() => ({ rule: Coop.rules.hexen, opened: Coop.openHexen(), busy: !!$gameMap.isEventRunning() }));
        check('Hexen anywhere is off by default and does not open on H', hexOffBefore.rule === false && hexOffBefore.opened === false && hexOffBefore.busy === false, JSON.stringify(hexOffBefore));
        await b.evaluate(() => { SceneManager.push(Scene_Menu); });
        await waitFor(b, () => SceneManager._scene instanceof Scene_Menu && SceneManager._scene._commandWindow && SceneManager._scene._commandWindow.active, 8000, 'menu opens while Hexen off');
        const menuOff = await b.evaluate(() => {
            const has = SceneManager._scene._commandWindow._list.some((c) => c.symbol === 'coopHexen');
            SceneManager.pop();
            return has;
        });
        await waitFor(b, () => SceneManager._scene instanceof Scene_Map && SceneManager._scene.isActive(), 8000, 'back from menu while Hexen off');
        const aSelfBefore = await a.evaluate(() => Object.keys($gameSelfSwitches._data).sort());
        await a.evaluate(() => { ConfigManager.coopHexen = true; ConfigManager.save(); });
        await waitFor(b, () => Coop.rules.hexen === true, 5000, 'joiner hears Hexen anywhere on');
        // Most maps are tinted; closing the table puts that tint back (this map's own
        // events tint it again a moment later, so the tints asked for are what is read).
        await b.evaluate(() => {
            $gameScreen.startTint([-68, -68, -34, 0], 0);
            const tint = Game_Screen.prototype.startTint;
            window.__tints = [];
            window.__tint = tint;
            let sawHexen = false;
            Game_Screen.prototype.startTint = function (tone, duration) {
                if (!sawHexen) {
                    if (tone[0] <= -200 || (window.$gameSwitches && $gameSwitches.value(1210))) sawHexen = true;
                    else return;
                }
                window.__tints.push(tone.join());
                return tint.call(this, tone, duration);
            };
        });
        await b.keyboard.press('h');
        const hexPrompt = await waitFor(b, () => window.$gameMessage && $gameMessage.isChoice() && SceneManager._scene && SceneManager._scene._messageWindow && SceneManager._scene._messageWindow._choiceWindow && SceneManager._scene._messageWindow._choiceWindow.active, 5000, 'Hexen choice prompt open').then(() => true, () => false);
        let hexOpened = false, hexClosed = false, hexMouse = null, rightClosed = false, promptHover = null;
        if (hexPrompt) {
            // The table's question is answered with the mouse: point at "Leave", then click "Use the Hexen".
            const item = (i) => b.evaluate((i) => {
                const w = SceneManager._scene._messageWindow._choiceWindow, rc = w.itemRect(i), r = Graphics._canvas.getBoundingClientRect();
                const cx = w.x + w.padding + rc.x + rc.width / 2 - w._scrollX, cy = w.y + w.padding + rc.y + rc.height / 2 - w._scrollY;
                return { x: r.left + cx * (r.width / Graphics.width), y: r.top + cy * (r.height / Graphics.height) };
            }, i);
            await waitFor(b, () => SceneManager._scene._messageWindow._choiceWindow.isOpen(), 3000, 'question box open');
            const leave = await item(2), use = await item(0);
            await b.mouse.move(leave.x, leave.y);
            await sleep(200);
            promptHover = await b.evaluate(() => SceneManager._scene._messageWindow._choiceWindow.index());
            await b.mouse.move(use.x, use.y);
            await sleep(200);
            await b.mouse.click(use.x, use.y);
            hexOpened = await waitFor(b, () => window.$gameSwitches && $gameSwitches.value(1210) && $gameSwitches.value(1212) && $gameSwitches.value(1213), 12000, 'Hexen table open').then(() => true, () => false);
            if (hexOpened) {
                const pt = await b.evaluate(() => {
                    const r = Graphics._canvas.getBoundingClientRect();
                    return {
                        x: r.left + 410 * (r.width / Graphics.width),
                        y: r.top + 139.5 * (r.height / Graphics.height),
                        missX: r.left + 8 * (r.width / Graphics.width),
                        missY: r.top + 8 * (r.height / Graphics.height),
                    };
                });
                await b.mouse.move(pt.x, pt.y);
                await sleep(200);
                hexMouse = await b.evaluate(() => ({ v166: $gameVariables.value(166), cur: Graphics._canvas.style.cursor }));
                await b.mouse.move(pt.missX, pt.missY);
                await sleep(120);
                hexMouse.offCur = await b.evaluate(() => Graphics._canvas.style.cursor);
                await b.mouse.click(pt.x, pt.y, { button: 'right' });
                rightClosed = await waitFor(b, () => window.$gameSwitches && !$gameSwitches.value(1210) && !$gameMap.isEventRunning() && !(Coop._localEvents && Coop._localEvents.size) && !$gameSwitches.value(410) && !$gameSwitches.value(202), 10000, 'Hexen closed by right-click').then(() => true, () => false);
            }
            if (!rightClosed) {
                await b.keyboard.down('Escape');
                await sleep(180);
                await b.keyboard.up('Escape');
                hexClosed = await waitFor(b, () => window.$gameSwitches && !$gameSwitches.value(1210) && !$gameMap.isEventRunning() && !(Coop._localEvents && Coop._localEvents.size) && !$gameSwitches.value(410) && !$gameSwitches.value(202), 10000, 'Hexen table closed cleanly').then(() => true, () => false);
            } else {
                hexClosed = true;
            }
        }
        const hexTint = await waitFor(b, () => window.__tints.includes('-68,-68,-34,0'), 3000, 'map tint back after Hexen').then(() => true, () => false);
        const tints = await b.evaluate(() => { Game_Screen.prototype.startTint = window.__tint; return window.__tints; });
        check('closing Hexen anywhere on a tinted map puts the tint back',
            hexClosed && hexTint && b.errors.length === 0,
            JSON.stringify({ hexClosed, tints, errors: b.errors.slice(0, 2) }));
        await b.evaluate(() => $gameScreen.startTint([-255, -255, -255, 0], 0));
        await b.keyboard.down('Control');
        await b.keyboard.down('Shift');
        await b.keyboard.press('KeyU');
        await b.keyboard.up('Shift');
        await b.keyboard.up('Control');
        const unstuckLit = await waitFor(b, () => $gameScreen.tone().join() === '0,0,0,0', 3000, 'unstuck lifts a black tint').then(() => true, () => false);
        check('unstuck lifts a black screen tint', unstuckLit && b.errors.length === 0,
            JSON.stringify({ tone: await b.evaluate(() => $gameScreen.tone().join()), errors: b.errors.slice(0, 2) }));
        await b.evaluate(() => { SceneManager.push(Scene_Menu); });
        await waitFor(b, () => SceneManager._scene instanceof Scene_Menu && SceneManager._scene._commandWindow && SceneManager._scene._commandWindow.active, 8000, 'menu opens while Hexen on');
        const menuOn = await b.evaluate(() => {
            const w = SceneManager._scene._commandWindow;
            const entry = w._list.find((c) => c.symbol === 'coopHexen');
            if (!entry) { SceneManager.pop(); return { has: false }; }
            w.selectSymbol('coopHexen');
            w.callOkHandler();
            return { has: true, enabled: !!entry.enabled };
        });
        let menuPrompt = false, menuClosed = false;
        if (menuOn.has) {
            menuPrompt = await waitFor(b, () => SceneManager._scene instanceof Scene_Map && window.$gameMessage && $gameMessage.isChoice() && SceneManager._scene._messageWindow && SceneManager._scene._messageWindow._choiceWindow && SceneManager._scene._messageWindow._choiceWindow.active, 8000, 'Hexen choice opens from menu').then(() => true, () => false);
            if (menuPrompt) {
                await b.evaluate(() => {
                    const w = SceneManager._scene._messageWindow._choiceWindow;
                    w.select(2);
                    w.processOk();
                });
                menuClosed = await waitFor(b, () => !$gameMap.isEventRunning() && !(Coop._localEvents && Coop._localEvents.size), 8000, 'menu Hexen closes cleanly').then(() => true, () => false);
            }
        }
        const aSelfAfter = await a.evaluate(() => Object.keys($gameSelfSwitches._data).sort());
        await a.evaluate(() => { ConfigManager.coopHexen = false; ConfigManager.save(); });
        await waitFor(b, () => Coop.rules.hexen === false, 5000, 'joiner hears Hexen anywhere off');
        check('Hexen anywhere opens on H, exits cleanly, and keeps self-switches private',
            hexPrompt && hexOpened && hexClosed && JSON.stringify(aSelfAfter) === JSON.stringify(aSelfBefore),
            JSON.stringify({ hexPrompt, hexOpened, hexClosed, aSelfBefore, aSelfAfter }));
        check('Hexen anywhere also appears in the pause menu for controller/Deck users and opens cleanly',
            !menuOff && menuOn.has && menuOn.enabled && menuPrompt && menuClosed,
            JSON.stringify({ menuOff, menuOn, menuPrompt, menuClosed }));
        check('Hexen Table supports mouse hover selection and right-click exit',
            !!(hexMouse && hexMouse.v166 === 3 && hexMouse.cur === 'pointer' && hexMouse.offCur === '' && rightClosed),
            JSON.stringify({ hexMouse, rightClosed, hexClosed }));
        check('the table\'s question takes the mouse: pointing picks a line, a click opens the table',
            promptHover === 2 && hexOpened, JSON.stringify({ promptHover, hexOpened }));
        await s.close();
    } catch (e) { console.error(e); check('test ran to the end', false); }
    const code = check.finish(pages);
    await browser.close();
    process.exit(code);
})();
