// 11/21 live, item 3: pho played his own run as Cahara on his own PC, went back to the title, joined Enki's game with a
// link, and Enki continued a save of another run. pho could come in only as D'arce: Cahara was greyed, and Enki's Start
// waited until he took D'arce. Here: the same moves, real title, real keys, the link switched from the title as the
// Together panel does it.
//   Cahara stays his to come in as, new or as his save from his own run (his ruling 11/21: no save is blocked).
const { startServer, launch, openPlayer, waitFor, sleep } = require('./lib');
const { checker } = require('./common');
const install = require('./helpers');
const { titleReady, hudIs, lobbyIs, lobbyState, clickLobby, clickCard, watch, toTitle, who, errorsOf } = require('./lobbylib');

const ENKI = 8560, PHO = 8660;

(async () => {
    const check = checker();
    let host, own, browser, pages = [];
    try {
        host = await startServer(ENKI, { FH_MIND: 'none' });
        own = await startServer(PHO, { FH_MIND: 'none' });
        browser = await launch();
        const e = await openPlayer(browser, `http://localhost:${ENKI}/?name=Enki`, 'Enki');
        const p = await openPlayer(browser, `http://localhost:${PHO}/?name=pho`, 'pho');
        pages = [e, p];
        for (const x of pages) { await waitFor(x, titleReady, 90000, x.label + ' at the title'); await x.evaluate(install); await x.evaluate(watch); }
        const errors = async (label) => { const errs = await errorsOf(pages); check(label + ': no script errors', errs.length === 0, errs.join(' || ').slice(0, 600)); };

        // Each plays a run of their own, alone on their own server, and saves it.
        const alone = async (x, actor) => {
            await x.evaluate((id) => T.quickStart(id, 27, 67), actor);
            await waitFor(x, () => T.onMap(), 60000, x.label + ' on the map');
            await x.evaluate(() => { T.settle(); T.begin(); });
            await waitFor(x, () => Coop.world.live, 15000, x.label + ' in');
            await x.evaluate(() => { $gameSystem.onBeforeSave(); DataManager.saveGame(1); });
            const run = await x.evaluate(() => Coop.world.runId);
            await toTitle(x);
            return run;
        };
        const runE = await alone(e, 4); // Enki
        const runP = await alone(p, 1); // Cahara
        check('two runs of their own, saved', !!runE && !!runP && runE !== runP, JSON.stringify({ runE, runP }));

        // pho joins Enki's game from the title, as the Together panel's Join does.
        const joined = await p.evaluate((link) => fetch('coop/app/join', { method: 'POST', headers: { 'x-fh-app': '1' }, body: JSON.stringify({ link, fromTitle: true }) })
            .then((r) => r.json()).then((j) => j.error || 'ok'), `http://localhost:${ENKI}/`);
        check('pho switches to Enki\'s link at the title', joined === 'ok', joined);
        await waitFor(p, () => Coop.connected && Coop.lobby.on && Coop.others().some((o) => o.name === 'Enki'), 30000, 'pho in Enki\'s lobby').catch(() => {});
        await waitFor(p, titleReady, 30000, 'pho at the title').catch(() => {});

        // Enki continues his save; pho chooses.
        await lobbyIs(e);
        await clickLobby(e, '[data-save-slot="1"]');
        await lobbyIs(p);
        await waitFor(p, () => !!document.querySelector('#coop-lobby [data-card-act="other"][data-char="661"]'), 15000, 'pho sees Cahara other-run save');
        const stP = await lobbyState(p);
        const cahara = stP.cards.find((c) => c.char === 661);
        const enki = stP.cards.find((c) => c.char === 663);
        check('Cahara is his: free new, and his own run\'s save offered',
            cahara && !cahara.taken && cahara.acts.some((x) => x.act === 'pick') && cahara.acts.some((x) => x.act === 'other') && enki && enki.taken && /Taken by Enki/.test(enki.badge),
            JSON.stringify(stP));
        await clickCard(p, 'other', 661);
        await sleep(200);
        await clickCard(p, 'other', 661);
        await waitFor(e, () => { const s = document.querySelector('#coop-lobby [data-do=start]'); return s && !s.disabled; }, 10000, 'Enki Start enabled');
        check('brought: Enki can start', !(await lobbyState(e)).startDisabled && await hudIs(e, /pho Cahara/), JSON.stringify(await lobbyState(e)));
        await clickLobby(e, '[data-do=start]');
        const live = () => SceneManager._scene instanceof Scene_Map && Coop.world.live && !$gamePlayer.isTransferring() && SceneManager._scene.isActive();
        const inE = await waitFor(e, live, 40000, 'Enki in').then(() => true, () => false);
        const inP = await waitFor(p, live, 40000, 'pho in').then(() => true, () => false);
        const wp = await who(p), we = await who(e);
        check('both in Enki\'s run: Enki as his save, pho as his Cahara', inE && inP && we.is.join() === '663' && wp.is.join() === '661'
            && (await p.evaluate(() => Coop.world.runId)) === runE && (await e.evaluate(() => Coop.world.runId)) === runE, JSON.stringify({ inE, inP, we, wp, runE }));
        // Both logs have the lobby as each PC saw it (item 1): pho's server is a joiner now.
        await sleep(2500);
        let log = '';
        try { log = require('fs').readFileSync(require('path').join(require('path').dirname(own.saves), 'server-' + PHO + '.log'), 'utf8'); } catch (err) { /* none */ }
        check('pho\'s own PC kept the lobby after the switch', /joined http/.test(log) && /note pho: lobby modal: .*Other run · Slot 1/.test(log), log.split('\n').filter((l) => / note pho/.test(l)).slice(-6).join(' || '));
        await errors('a switched link');
    } catch (err) {
        console.error(err);
        check('test ran to the end', false);
    }
    const code = check.finish(pages);
    if (browser) await browser.close();
    for (const s of [host, own]) if (s) s.kill();
    process.exit(code);
})();
