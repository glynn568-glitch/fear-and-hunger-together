// Step 5: events are in the same place for both players.
const { twoPlayers, checker, sleep, waitFor } = require('./common');
const { shot } = require('./lib');

(async () => {
    const check = checker();
    let s;
    try {
        s = await twoPlayers(8433);
        const { a, b, idA } = s;
        check('A simulates the map, B follows', await a.evaluate(() => Coop.events.amOwner()) && !(await b.evaluate(() => Coop.events.amOwner())),
            JSON.stringify(await b.evaluate(() => Coop.events.owners)));
        const info = await a.evaluate(() => {
            const movers = $gameMap.events().filter((e) => e._moveType !== 0 && !e._erased);
            return { total: $gameMap.events().length, movers: movers.length, first: movers.length ? movers[0]._eventId : 0 };
        });
        console.log('map events', JSON.stringify(info));
        // Walk one event three tiles on the owner's machine.
        const id = info.first;
        const before = await b.evaluate((id) => { const e = $gameMap.event(id); return [e.x, e.y]; }, id);
        await a.evaluate((id) => { const e = $gameMap.event(id); e.setThrough(true); e.forceMoveRoute({ list: [{ code: 1 }, { code: 1 }, { code: 1 }, { code: 0 }], repeat: false, skippable: true, wait: false }); }, id);
        await sleep(2500);
        const onA = await a.evaluate((id) => { const e = $gameMap.event(id); return [e.x, e.y]; }, id);
        const onB = await b.evaluate((id) => { const e = $gameMap.event(id); return [e.x, e.y, e._realX, e._realY]; }, id);
        check('an event walked by A arrives at the same tile for B', onA[0] === onB[0] && onA[1] === onB[1] && (onA[1] !== before[1]), `${before} -> A ${onA} B ${onB}`);
        check('B glides it there rather than snapping', onB[2] === onB[0] && onB[3] === onB[1]);
        // Let the map run; every event must stay in the same place on both.
        await sleep(5000);
        const ea = await a.evaluate(() => T.events()), eb = await b.evaluate(() => T.events());
        const la = ea.split(';'), lb = eb.split(';');
        const diff = la.filter((row, i) => row !== lb[i]);
        check('all event positions agree after 5 s of play', diff.length === 0, diff.slice(0, 6).join(' | '));
        await a.evaluate((id) => $gameMap.eraseEvent(id), id);
        await sleep(400);
        check('an erased event disappears for B too', await b.evaluate((id) => $gameMap.event(id)._erased, id));
        // B walks an event (as a cutscene would); A must follow.
        const id2 = await b.evaluate(() => $gameMap.events().find((e) => !e._erased && e._moveType === 0 && e._priorityType === 1)._eventId);
        await b.evaluate((id) => { const e = $gameMap.event(id); e.setThrough(true); e.forceMoveRoute({ list: [{ code: 4 }, { code: 0 }], repeat: false, skippable: true, wait: false }); }, id2);
        await sleep(1200);
        const p2a = await a.evaluate((id) => { const e = $gameMap.event(id); return [e.x, e.y]; }, id2);
        const p2b = await b.evaluate((id) => { const e = $gameMap.event(id); return [e.x, e.y]; }, id2);
        check('an event walked by the follower reaches the owner', p2a[0] === p2b[0] && p2a[1] === p2b[1], `A ${p2a} B ${p2b}`);
        // Owner opens a menu: the other player takes over the map.
        await a.evaluate(() => SceneManager.push(Scene_Menu));
        await sleep(800);
        check('when A opens a menu, B takes over the map', await b.evaluate(() => Coop.events.amOwner()));
        await a.evaluate(() => SceneManager.pop());
        await sleep(800);
        check('exactly one owner afterwards', (await a.evaluate(() => Coop.events.amOwner())) !== (await b.evaluate(() => Coop.events.amOwner())));
        // Yellow Mage overworld Hurting (Map 11 EV176, switch 343) must pause for partners
        // on the map while another player is fighting the Yellow Mage (EV39), and resume if unheld.
        for (const p of [a, b]) await p.evaluate(() => $gamePlayer.reserveTransfer(11, 38, 63, 2, 0));
        for (const p of [a, b]) await waitFor(p, () => $gameMap.mapId() === 11 && SceneManager._scene instanceof Scene_Map && !$gamePlayer.isTransferring(), 20000, 'on map 11');
        await a.evaluate(() => Coop.events.sendHold(39, 'battle'));
        await waitFor(b, () => { const h = Coop.events.holdOf(39); return h && h.k === 'battle'; }, 8000, 'B sees battle hold on Yellow Mage');
        await b.evaluate(() => {
            for (const id of [248, 249, 250, 251, 344]) $gameSwitches.setValue(id, false);
            $gameSwitches.setValue(242, true);
            $gameSwitches.setValue(343, true);
        });
        await sleep(3000);
        const whileHeld = await b.evaluate(() => [248, 249, 250, 251].filter((id) => $gameSwitches.value(id)));
        check('Yellow Mage overworld Hurting pauses for a partner while someone fights the mage', whileHeld.length === 0, JSON.stringify(whileHeld));
        await a.evaluate(() => Coop.events.sendHold(39, null));
        await waitFor(b, () => !Coop.events.holdOf(39), 8000, 'B sees Yellow Mage hold released');
        const cutAfter = await waitFor(b, () => [248, 249, 250, 251].some((id) => $gameSwitches.value(id)), 8000, 'Hurting resumes once fight hold ends').then(() => true, () => false);
        await b.evaluate(() => $gameSwitches.setValue(343, false));
        check('Yellow Mage overworld Hurting resumes once the fight hold ends without a kill', cutAfter);
        console.log('screenshot', await shot(b, 'events-b'));
    } catch (e) { console.error(e); check('test ran to the end', false); }
    const code = check.finish(s ? [s.a, s.b] : []);
    if (s) await s.close();
    process.exit(code);
})();
