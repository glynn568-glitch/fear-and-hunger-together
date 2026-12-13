// Hexen anywhere on a map with no table of its own (the prison, map 37), where the table runs on
// events the mod puts there. His session 12/11: the arrow keys walked him through the map's west
// door with the table open, and on the floor below it held him with nothing reading his keys.
const { twoPlayers, checker, sleep, waitFor } = require('./common');

const MAP = 37, DOOR = { x: 2, y: 38 }, BELOW = 75;

(async () => {
    const check = checker();
    let s;
    try {
        s = await twoPlayers(8742);
        const { a, b } = s;
        const ours = () => b.errors.filter((e) => !/physical_attack_animation/.test(e));
        const who = await Promise.all([a, b].map((p) => p.evaluate(() => ({ decides: Coop.decides, can: Coop.canEditRules ? Coop.canEditRules() : null }))));
        const decider = who[0].decides ? a : b;
        await decider.evaluate(() => { ConfigManager.coopHexen = true; ConfigManager.save(); Coop.sendRules(); });
        await waitFor(b, () => Coop.rules.hexen === true, 5000, 'Hexen anywhere on ' + JSON.stringify(who));
        await b.evaluate((m, d) => { $gamePlayer.reserveTransfer(m, d.x + 1, d.y, 4, 0); }, MAP, DOOR);
        await waitFor(b, (m) => $gameMap.mapId() === m && SceneManager._scene instanceof Scene_Map && SceneManager._scene.isActive() && !$gamePlayer.isTransferring(), 20000, 'map ' + MAP, MAP);
        await waitFor(b, () => !$gameMap.isEventRunning(), 20000, 'the prison settled');
        // Nothing walks into the player on its own (a fight is started on purpose below).
        await b.evaluate(() => { Game_Event.prototype.updateSelfMovement = function () {}; });
        const state = () => b.evaluate(() => ({
            map: $gameMap.mapId(), x: $gamePlayer.x, y: $gamePlayer.y, v166: $gameVariables.value(166),
            sw: [1210, 1212, 1213].map((i) => $gameSwitches.value(i) ? 1 : 0).join(''), canMove: $gamePlayer.canMove(),
            pictures: [10, 58, 80].map((i) => ($gameScreen.picture(i) || {})._name || '').join(','),
        }));
        const door = await b.evaluate((d) => ({ pass: $gamePlayer.canPass($gamePlayer.x, $gamePlayer.y, 4), at: [$gamePlayer.x, $gamePlayer.y], door: $gameMap.eventsXy(d.x, d.y).map((e) => e.eventId()) }), DOOR);
        check('next to the west door, which is a step to the left', door.pass && door.door.length > 0, JSON.stringify(door));

        const open = async () => {
            await b.keyboard.press('h');
            await waitFor(b, () => $gameMessage.isChoice() && SceneManager._scene?._messageWindow?._choiceWindow?.isOpenAndActive(), 5000, 'Hexen question');
            await b.evaluate(() => { const w = SceneManager._scene._messageWindow._choiceWindow; w.select(0); w.processOk(); });
            return waitFor(b, () => $gameSwitches.value(1210) && $gameSwitches.value(1212) && $gameSwitches.value(1213), 12000, 'Hexen table open').then(() => true, () => false);
        };
        const press = async (key, n) => {
            for (let i = 0; i < n; i++) { await b.keyboard.down(key); await sleep(220); await b.keyboard.up(key); await sleep(220); }
        };

        const opened = await open();
        const before = await state();
        await press('ArrowLeft', 3);
        await sleep(600);
        const after = await state();
        // Whether an arrow moves the cursor depends on the skill it is on: Right from the first one does.
        await b.evaluate(() => $gameVariables.setValue(166, 1));
        await sleep(300);
        await press('ArrowRight', 1);
        await sleep(400);
        const cursor = await state();
        check('with the table open the arrow keys move its cursor, not the character through the door',
            opened && after.map === MAP && after.x === before.x && after.y === before.y && after.sw === '111' && cursor.v166 !== 1 && cursor.x === before.x,
            JSON.stringify({ opened, before, after, cursor }));

        // A fight while it is open: the game loads the map's file again on the way back.
        await b.evaluate(() => { BattleManager.setup(1, true, false); SceneManager.push(Scene_Battle); });
        await waitFor(b, () => SceneManager._scene instanceof Scene_Battle && BattleManager._phase && BattleManager._phase !== 'init', 20000, 'fight');
        await sleep(1000);
        await b.evaluate(() => BattleManager.abort());
        await waitFor(b, () => SceneManager._scene instanceof Scene_Map && SceneManager._scene.isActive(), 30000, 'back from the fight');
        await sleep(800);
        await b.evaluate(() => $gameVariables.setValue(166, 1));
        await sleep(300);
        const back = await state();
        await press('ArrowRight', 1);
        await sleep(400);
        const stillWorks = await state();
        await press('Escape', 1);
        const escaped = await waitFor(b, () => !$gameSwitches.value(1210) && !$gameMap.isEventRunning() && !$gameScreen.picture(10) && $gamePlayer.canMove(), 8000, 'Esc closes the table').then(() => true, () => false);
        check('back from a fight the open table still answers its keys, and Esc closes it',
            back.sw === '111' && stillWorks.v166 !== 1 && escaped && ours().length === 0,
            JSON.stringify({ back, stillWorks, escaped, errors: ours().slice(0, 2) }));

        // Moved to another map with it open (a trap, a scene): it closes instead of holding the player.
        const again = await open();
        check('the table opens again', again);
        await b.evaluate((m) => { $gamePlayer.reserveTransfer(m, 49, 10, 4, 0); }, BELOW);
        await waitFor(b, (m) => $gameMap.mapId() === m && !$gamePlayer.isTransferring(), 20000, 'the floor below', BELOW);
        const closed = await waitFor(b, () => !$gameSwitches.value(1210) && !$gameMap.isEventRunning() && !$gameScreen.picture(10) && $gamePlayer.canMove(), 10000, 'the table closed').then(() => true, () => false);
        check('carried to another map with the table open, the table closes and the character can move again',
            closed && ours().length === 0, JSON.stringify({ closed, now: await state(), errors: ours().slice(0, 2) }));

        // Use the real picture coordinates on a letterboxed Deck-sized display.
        // The press must survive until the table's parallel event reads it.
        await b.setViewport({ width: 1280, height: 800 });
        const point = (symbol) => b.evaluate((symbol) => {
            const canvas = Graphics._canvas.getBoundingClientRect();
            let x = 324, y = 225; // Dash (node 12)
            if (symbol === 'devour') { x = 183; y = 372; } // node 41, read by the second event
            else if (symbol !== 'dash') {
                const menu = symbol === 'coopHexen';
                const w = menu ? SceneManager._scene._commandWindow : SceneManager._scene._messageWindow._choiceWindow;
                const i = menu ? w.findSymbol(symbol) : symbol;
                if (i < 0) throw Error('No Hexen command');
                const r = w.itemRect(i);
                x = w.x + w.padding + r.x + r.width / 2;
                y = w.y + w.padding + r.y + r.height / 2;
            }
            return [canvas.left + x * canvas.width / Graphics.width, canvas.top + y * canvas.height / Graphics.height];
        }, symbol);
        const click = async (symbol) => {
            const xy = await point(symbol);
            await b.mouse.move(...xy);
            await b.mouse.click(...xy);
        };
        const choice = (pattern) => waitFor(b, (pattern) => SceneManager._scene instanceof Scene_Map
            && SceneManager._scene._messageWindow?._choiceWindow?.isOpenAndActive() && new RegExp(pattern).test($gameMessage.choices()[0]),
        7000, pattern + ' prompt', pattern);
        const wheel = () => waitFor(b, () => [1210, 1212, 1213].every((id) => $gameSwitches.value(id))
            && !$gameMessage.isBusy() && SceneManager._scene?._messageWindow?._choiceWindow?.isOpen() === false, 10000, 'wheel ready for a click');
        const clear = () => waitFor(b, () => !$gameSwitches.value(1210) && !$gameMap.isEventRunning()
            && !Coop._localEvents.size && !$gameScreen.picture(10) && $gamePlayer.canMove(), 9000, 'back to walking');
        const start = await b.evaluate(() => {
            const actor = $gameParty.leader();
            $gameSwitches.setValue(1182, true);
            $gameSwitches.setValue(1187, true);
            $gameSwitches.setValue(1188, false);
            $gameSwitches.setValue(1183, true);
            $gameSwitches.setValue(1192, false);
            actor.forgetSkill(71);
            $gameParty.gainItem($dataItems[116], 2);
            return [$gamePlayer.x, $gamePlayer.y, $gameParty.numItems($dataItems[116])];
        });
        await press('Escape', 1);
        await waitFor(b, () => SceneManager._scene instanceof Scene_Menu && SceneManager._scene._commandWindow?.isOpenAndActive(), 7000, 'pause menu');
        // Scene_Map exists before the map file arrives and creates its
        // windows. Exercise that interval on every menu return in this case.
        await b.evaluate(() => {
            const ready = Scene_Map.prototype.isReady;
            let until;
            Scene_Map.prototype.isReady = function () {
                if (!until) until = performance.now() + 400;
                if (performance.now() < until) return false;
                Scene_Map.prototype.isReady = ready;
                return ready.call(this);
            };
        });
        await click('coopHexen');
        await choice('Use the Hexen');
        check('a mouse click on the pause menu Hexen icon opens its question', true);
        await click(0);
        await wheel();
        await click('dash');
        await choice('Yes');
        const dash = await b.evaluate(() => $gameMessage.allText());
        await click(1);
        await wheel();
        check('declining Dash with the mouse spends nothing', /Dash/.test(dash) && await b.evaluate((n) =>
            !$gameParty.leader().isLearnedSkill(71) && $gameParty.numItems($dataItems[116]) === n, start[2]), dash);
        await click('dash');
        await choice('Yes');
        await click(0);
        await waitFor(b, () => SceneManager._scene?._messageWindow?.pause && /engraved/.test($gameMessage.allText()), 9500, 'learned message');
        // Leave the window inside the initial pause even on a busy worker.
        await b.evaluate(() => SceneManager._scene._messageWindow.startWait(30));
        await b.mouse.click(600, 600);
        await wheel();
        await b.mouse.click(610, 320, { button: 'right' });
        await clear();
        const afterClick = await b.evaluate(() => [$gamePlayer.x, $gamePlayer.y, $gameParty.numItems($dataItems[116]),
            $gameParty.leader().isLearnedSkill(71), Graphics._canvas.style.cursor]);
        check('mouse learns Dash once, right-click closes cleanly and no click walks the player',
            afterClick[0] === start[0] && afterClick[1] === start[1] && afterClick[2] === start[2] - 1 && afterClick[3]
            && afterClick[4] !== 'pointer', JSON.stringify(afterClick));
        await b.keyboard.press('h');
        await choice('Use the Hexen');
        await click(0);
        await wheel();
        // Slow only the skill event, then move off the node before it polls.
        await b.evaluate(() => {
            const reader = $gameMap.events().find((e) => e._interpreter && e.page() && e.page().list.some((c) =>
                c.code === 111 && c.parameters[0] === 1 && c.parameters[1] === 166 && c.parameters[3] === 41));
            reader._interpreter.wait(20);
        });
        await click('devour');
        await b.mouse.move(...await point('dash'));
        await choice('Yes');
        check('a slow table uses the clicked skill even if the pointer has moved', await b.evaluate(() => /Devour/.test($gameMessage.allText())));
        await click(1);
        await wheel();
        await b.mouse.move(...await point('dash'));
        await b.mouse.click(...await point('dash'), { button: 'right' });
        await clear();
        check('reopening retains Dash and removes the hover cursor on exit', await b.evaluate(() =>
            $gameParty.leader().isLearnedSkill(71) && Graphics._canvas.style.cursor !== 'pointer'));
        await b.evaluate(() => {
            const pad = { index: 0, id: 'test pad', connected: true, mapping: 'standard', timestamp: 0,
                axes: [0, 0, 0, 0], buttons: Array.from({ length: 17 }, () => ({ pressed: false, value: 0 })) };
            Object.defineProperty(navigator, 'getGamepads', { configurable: true, value: () => [pad] });
        });
        const tap = async (button) => {
            const hold = (down) => b.evaluate((i, down) => {
                navigator.getGamepads()[0].buttons[i] = { pressed: down, value: +down };
            }, button, down);
            await hold(true);
            await sleep(160);
            await hold(false);
            await sleep(200);
        };
        await b.keyboard.press('h');
        await choice('Use the Hexen');
        await tap(0); // A
        await wheel();
        await b.mouse.move(...await point('dash'));
        await tap(1); // B
        await clear();
        check('switching from mouse to controller exits without a stuck pointer or second purchase',
            await b.evaluate((n) => Graphics._canvas.style.cursor !== 'pointer' && $gameParty.numItems($dataItems[116]) === n - 1, start[2]));
    } catch (e) { console.error(e); check('test ran to the end', false); }
    const code = check.finish(s ? [s.a, s.b] : []);
    if (s) await s.close();
    process.exit(code);
})();
