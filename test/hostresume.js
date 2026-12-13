// Starting through the lobby leaves a pick in the room. A quick start does not.
// A host returning from the menu must never replay the opening through that pick.
const { startServer, launch, openPlayer, waitFor } = require('./lib');
const { checker } = require('./common');
const install = require('./helpers');
const { titleReady, clickLobby, clickCard, watch, playIn, quitToTitle, errorsOf } = require('./lobbylib');
const PORT = 8968;

(async () => {
    const check = checker(), pages = [];
    let server, joiner, browser;
    try {
        server = await startServer(PORT, { FH_MIND: 'none' });
        joiner = await startServer(PORT + 100, { FH_JOIN: `http://localhost:${PORT}/`, FH_LOBBY_TRACE: null });
        browser = await launch();
        for (const [port, name] of [[PORT, 'Ann'], [PORT + 100, 'Bo']]) {
            const p = await openPlayer(browser, `http://localhost:${port}/?name=${name}`, name);
            pages.push(p);
            await waitFor(p, titleReady, 90000, name + ' at the title');
            await p.evaluate(install);
            await p.evaluate(watch);
        }
        const [a, b] = pages;
        await clickCard(a, 'hostpick', 661);
        await clickCard(b, 'pick', 664);
        await clickLobby(a, '[data-do=start]');
        for (const p of pages) await waitFor(p, () => SceneManager._scene instanceof Scene_Map, 30000, p.label + ' opening');
        const entered = await playIn(pages, 300000);
        check('both players enter through the lobby', entered[0] && entered[1]);
        for (const p of pages) await p.evaluate(() => T.settle());
        await waitFor(a, () => T.onMap() && SceneManager._scene.isMenuEnabled() && !$gameMessage.isBusy()
            && Coop.others().some((p) => p.name === 'Bo' && p.st && p.st !== 'title'), 15000, 'friend playing on');
        const before = await a.evaluate(() => {
            $gameParty.gainItem($dataItems[1], 3);
            return { items: $gameParty.numItems($dataItems[1]), run: Coop.world.runId, map: $gameMap.mapId() };
        });
        await quitToTitle(a);
        await waitFor(a, () => Coop.resumeLabel() && Coop.lobby.rows[Coop.id]?.pick === 661
            && document.querySelector('#coop-lobby [data-do=resume]') && !SceneManager.isSceneChanging(), 15000, 'host still owns Cahara');
        const footer = await a.evaluate(() => Array.from(document.querySelectorAll('#coop-lobby [data-part=acts] button'), (b) => b.dataset.do));
        check('only Resume is offered for the retained pick in the footer', footer.join() === 'resume', JSON.stringify(footer));
        await clickLobby(a, '.coop-card.mine[data-char="661"] .card-name');
        await waitFor(a, () => T.onMap() && Coop.world.live || Coop.lobby.going, 20000, 'card result');
        const after = await a.evaluate(() => ({
            opening: Coop.lobby.going, items: $gameParty.numItems($dataItems[1]), run: Coop.world.runId,
            map: $gameMap.mapId(), cahara: $gameSwitches.value(661),
        }));
        check('clicking the original card restores the same character and unsaved items without a new opening',
            !after.opening && after.cahara && after.run === before.run && before.items >= 3
            && after.items === before.items && after.map === before.map, JSON.stringify({ before, after }));
        check('friend stayed in that run', await b.evaluate((run) => Coop.world.live && Coop.world.runId === run, before.run));
        const errors = await errorsOf(pages);
        check('no script errors', !errors.length, errors.join(' || ').slice(0, 600));
    } catch (e) { console.error(e); check('test ran to the end', false); }
    const code = check.finish(pages);
    if (browser) await browser.close();
    for (const s of [server, joiner]) if (s) s.kill();
    process.exit(code);
})();
