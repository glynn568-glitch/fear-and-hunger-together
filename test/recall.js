// A tab can finish loading before the older local host's socket closes.
// Keep the old tab at the title until the other page has founded the run.
process.env.FH_BOT_ARGS = '--brain none';
const { startServer, launch, openPlayer, waitFor } = require('./lib');
const { checker } = require('./common');
const install = require('./helpers');

(async () => {
    const check = checker();
    const server = await startServer(0);
    const browser = await launch();
    const title = () => window.SceneManager && SceneManager._scene instanceof Scene_Title && window.Coop && Coop.connected && Coop.name;
    const partner = () => Coop.others().some((p) => p.bot && p.st === 'map');
    try {
        const url = 'http://localhost:' + server.port + '/?name=';
        const first = await openPlayer(browser, url + 'Ann', 'older tab');
        await waitFor(first, title, 60000, 'first title');
        const host = await first.evaluate(() => Coop.id);
        const page = await openPlayer(browser, url + 'Bo', 'newer tab');
        await waitFor(page, title, 60000, 'second title');
        await waitFor(page, (id) => Coop.lobby.host === id, 15000, 'older tab hosts', host);
        await page.evaluate(install);
        await page.evaluate(() => T.quickStart(1, 27, 67));
        await waitFor(page, () => T.onMap(), 60000, 'map');
        await page.evaluate(() => { T.settle(); T.begin(); });
        await waitFor(page, () => Coop.world.live, 15000, 'run started');
        await page.evaluate(() => Coop.send({ t: 'partner', toggle: true }));
        await waitFor(page, partner, 90000, 'partner arrived');
        const before = await page.evaluate(() => {
            window.ended = false;
            Coop.on('runover', () => { window.ended = true; });
            $gameSystem.onBeforeSave();
            if (!DataManager.saveGame(1)) throw new Error('bed failed');
            const name = Coop.others().find((p) => p.bot).name;
            const run = Coop.world.runId;
            SceneManager.goto(Scene_Title);
            return { name, run };
        });
        await waitFor(page, () => window.ended && SceneManager._scene instanceof Scene_Title &&
            !Coop.world.live && !Coop.others().some((p) => p.bot), 40000, 'partner went home');
        await page.evaluate(() => {
            if (!DataManager.loadGame(1)) throw new Error('load failed');
            SceneManager.goto(Scene_Map);
            $gameSystem.onAfterLoad();
        });
        await waitFor(page, () => T.onMap() && Coop.world.live && Coop.lobby.founded, 30000, 'bed loaded');
        check('the old tab still hosts when the new one finishes loading',
            await page.evaluate((id) => Coop.lobby.host === id && !Coop.others().some((p) => p.bot), host));
        await first.close({ runBeforeUnload: false });
        await waitFor(page, () => Coop.lobby.host === Coop.id, 35000, 'new tab hosts');
        const back = await waitFor(page, partner, 45000, 'automatic recall').then(() => true, () => false);
        const now = await page.evaluate(() => ({ names: Coop.others().filter((p) => p.bot).map((p) => p.name), run: Coop.world.runId }));
        check('host handoff recalls exactly the original partner without another F8',
            back && now.names.length === 1 && now.names[0] === before.name && now.run === before.run, JSON.stringify(now));
        process.exitCode = check.finish([first, page]);
    } finally { await browser.close(); server.kill(); }
})().catch((e) => { console.error(e); process.exitCode = 1; });
