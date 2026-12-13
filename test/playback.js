// A real title return, private map UI and a co-op party assisting through the game's own common event.
const { quitToTitle } = require('./lobbylib');
const { twoPlayers, checker, waitFor, sleep } = require('./common');

(async () => {
    const check = checker();
    let s;
    try {
        s = await twoPlayers(8977, { actorB: 4 });
        const { a, b, idA } = s;
        await b.evaluate((id) => Coop.joinParty(id), idA);
        await waitFor(a, () => Coop.partyMates().length === 1, 5000, 'in one party');
        const samples = await a.evaluate(() => {
            const state = Coop.myState;
            let count = 0;
            Coop.myState = () => { count++; return state(); };
            try {
                Coop.reportPresence(true);
                for (let i = 0; i < 20; i++) Coop.reportPresence(false);
                Coop.reportPresence(true);
                return count;
            } finally { Coop.myState = state; }
        });
        check('skip snapshots inside the 40 ms limit but always deliver forced changes', samples === 2, samples);
        // A lobby update is also sent to the people who are still playing.
        const reads = await b.evaluate(() => {
            const load = DataManager.loadGlobalInfo;
            let count = 0;
            DataManager.loadGlobalInfo = function () { count++; return load.call(this); };
            try {
                Coop.lobby.render();
                return count;
            } finally { DataManager.loadGlobalInfo = load; }
        });
        check('a hidden lobby does not scan saves during play', reads === 0, reads);
        // Enki has one arm left. The normal branch needs another able party member.
        const tryHelp = () => b.evaluate(() => {
            const actor = $gameActors.actor(4);
            $gameSwitches.setValue(252, true);
            const it = $dataItems[140], action = new Game_Action(actor);
            action.setItemObject(it);
            actor.useItem(it);
            action.apply(actor);
            action.applyGlobal();
            const run = new Game_Interpreter();
            run.setupReservedCommonEvent();
            run.update();
            const ask = $gameMessage.choices().slice();
            if (ask.length) { $gameMessage.onChoice(0); $gameMessage.clear(); }
            for (let i = 0; i < 60 && run.isRunning() && !$gameMessage.isBusy(); i++) run.update();
            const result = { ask, text: $gameMessage.allText(), helper: $gameSwitches.value(1340), started: $gameSwitches.value(1298), own: $gameParty._actors.join() };
            $gameMessage.clear();
            for (const id of [1298, 1299, 1340, 1366, 252, 202, 410]) $gameSwitches.setValue(id, false);
            $gameScreen.startTint([0, 0, 0, 0], 0);
            actor.removeState(80);
            $gameSystem.enableMenu();
            $gamePlayer.setTransparent(false);
            return result;
        });
        await b.evaluate(() => $gameParty.gainItem($dataItems[140], 1));
        const help = await tryHelp();
        check('a nearby party mate qualifies for the Bonesaw helper branch without joining the local roster',
            help.ask.length === 3 && help.helper && help.started && help.own === '4', JSON.stringify(help));
        await a.evaluate(() => { $gameSwitches.setValue(37, true); Coop.reportPresence(true); });
        await waitFor(b, () => Coop.partyMates()[0].assist === 0, 5000, 'ineligible helper');
        // Give the parallel equipment event time to react even on a fast
        // connection. A must finish that message before opening the menu.
        await waitFor(a, () => SceneManager._scene?._messageWindow?.pause && /cannot hold weapons without arms/.test($gameMessage.allText()),
            6000, 'equipment message after losing eligibility');
        await a.keyboard.down('Enter');
        try {
            await waitFor(a, () => !$gameMessage.isBusy(), 5000, 'equipment message acknowledged');
        } finally { await a.keyboard.up('Enter'); }
        check('the helper remains ineligible after the equipment message', await b.evaluate(() =>
            Coop.partyMates()[0].assist === 0 && Coop.partyMates()[0].st === 'map'));
        const unable = await tryHelp();
        check('an ineligible teammate cannot help', !unable.helper && !unable.started && /no one/i.test(unable.text), JSON.stringify(unable));
        await a.evaluate(() => { $gameSwitches.setValue(37, false); Coop.reportPresence(true); });
        await b.evaluate(() => Coop.leaveParty());
        const alone = await tryHelp();
        check('alone, the original last-arm restriction still applies', !alone.helper && !alone.started && /no one/i.test(alone.text), JSON.stringify(alone));

        // A table is parallel. No message or main interpreter is busy while the wheel is up.
        await a.evaluate(() => { ConfigManager.coopHexen = true; ConfigManager.save(); });
        await waitFor(b, () => Coop.rules.hexen, 4000, 'Hexen enabled');
        await b.keyboard.press('h');
        await waitFor(b, () => SceneManager._scene._messageWindow._choiceWindow.isOpenAndActive(), 5000, 'table question');
        await b.evaluate(() => { const w = SceneManager._scene._messageWindow._choiceWindow; w.select(0); w.processOk(); });
        await waitFor(b, () => $gameSwitches.value(1213) && $gameSwitches.value(1212) && !$gameMap.isEventRunning(), 10000, 'wheel');
        const held = await b.evaluate(() => ({ parked: Coop.parkNow(), movable: $gamePlayer.canMove() }));
        check('an open wheel cannot be parked or walked through', !held.parked && !held.movable, JSON.stringify(held));
        await a.evaluate(() => { $gameSystem.onBeforeSave(); DataManager.saveGame(7); });
        await sleep(900);
        check('a bed save waits for the wheel to close', !await b.evaluate(() => StorageManager.exists(7)));
        await b.keyboard.down('Escape'); await sleep(220); await b.keyboard.up('Escape');
        await waitFor(b, () => !$gameSwitches.value(1210) && !$gameMap.isEventRunning() && StorageManager.exists(7), 9000, 'saved after exit');
        check('the matching save contains no table', await b.evaluate(() => !JsonEx.parse(StorageManager.load(7)).switches.value(1210)));

        // Recreate the live checkpoint on a map with no table controller.
        await b.evaluate(() => $gamePlayer.reserveTransfer(75, 41, 12, 2, 0));
        await waitFor(b, () => T.onMap() && $gameMap.mapId() === 75, 15000, 'map without a table');
        await b.evaluate(() => {
            T.settle();
            $gameActors.actor(4).learnSkill(71);
            for (const id of [1210, 1212, 1213, 202, 410]) $gameSwitches.setValue(id, true);
            $gameScreen.showPicture(10, 'the_hexen_bg', 0, 0, 0, 100, 100, 255, 0);
            $gameScreen.showPicture(59, 'the_hexen_sprint', 0, 0, 0, 100, 100, 255, 0);
            $gameScreen.startTint([-255, -255, -255, 0], 0);
            $gameSystem.disableMenu();
            SceneManager.goto(Scene_Map);
        });
        await waitFor(b, () => T.onMap() && !SceneManager.isSceneChanging(), 10000, 'old checkpoint map');
        await sleep(700);
        const recovered = await b.evaluate(() => ({ open: $gameSwitches.value(1210), image: !!($gameScreen.picture(10) || $gameScreen.picture(59)),
            menu: $gameSystem.isMenuEnabled(), dash: $gameActors.actor(4).isLearnedSkill(71), dark: $gameScreen.tone()[0] === -255 }));
        check('a stranded wheel clears on entry and keeps the learned skill', !recovered.open && !recovered.image && recovered.menu && recovered.dash && !recovered.dark, JSON.stringify(recovered));

        // A direct jump into GameEnd can interrupt an event and bypass the menu lock.
        // Wait for A to see B at the destination, then use the actual menu commands.
        await waitFor(a, (id) => T.onMap() && SceneManager._scene.isMenuEnabled() && !$gameMessage.isBusy()
            && Coop.peers.get(id) && Coop.peers.get(id).m === 75, 10000, 'menu available with partner on the next map', s.idB);
        const before = await a.evaluate(() => {
            $gameParty.gainItem($dataItems[1], 3);
            return { items: $gameParty.numItems($dataItems[1]), name: Coop.name, run: Coop.world.runId };
        });
        await quitToTitle(a);
        const resume = await a.$('#coop-lobby [data-do=resume]');
        const first = await a.evaluate(() => {
            const button = document.querySelector('#coop-lobby [data-part=acts] button');
            return { action: button && button.dataset.do, offer: Coop.resumeLabel(), run: Coop.lobby.run.runId };
        });
        check('the live character is the first action after Quit to Title', !!resume && first.action === 'resume' && first.run === before.run, JSON.stringify(first));
        if (resume) {
            await resume.click();
            await waitFor(a, () => T.onMap() && Coop.world.live, 15000, 'back in the same run');
            check('returning keeps changes since the last bed', before.items >= 3 && await a.evaluate((b) =>
                $gameParty.numItems($dataItems[1]) === b.items && Coop.name === b.name && Coop.world.runId === b.run, before));
        }
    } catch (e) { console.error(e); check('test ran to the end', false); }
    const code = check.finish(s ? [s.a, s.b] : []);
    if (s) await s.close();
    process.exit(code);
})();
