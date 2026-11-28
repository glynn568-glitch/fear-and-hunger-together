// The browser's GPU process dies under a running game (11/27: Chrome/Edge 158's Skia Graphite did that
// now and then): every page of that browser loses its WebGL context at once and can never draw again.
// Each page parks its place, reloads, and carries on from it without a key pressed. A third loss in
// ten minutes stops with a message instead of reloading for ever.
const { execSync } = require('child_process');
const puppeteer = require('puppeteer-core');
const { twoPlayers, checker, sleep, waitFor } = require('./common');
const { shot, openPlayer } = require('./lib');
const CHROME = process.env.CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const install = require('./helpers');

// Ends this browser's GPU process the way the 11/24 gates saw it end (Chrome starts a new one).
function killGpu(browser) {
    const out = execSync(`powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter 'ParentProcessId=${browser.process().pid}' | Where-Object { $_.CommandLine -match 'type=gpu-process' } | ForEach-Object { $_.ProcessId }"`).toString();
    const pids = out.split(/\s+/).filter(Boolean);
    for (const pid of pids) execSync('taskkill /F /PID ' + pid, { stdio: 'ignore' });
    return pids.length;
}
const where = (p) => p.evaluate(() => ({ map: $gameMap.mapId(), x: $gamePlayer.x, y: $gamePlayer.y }));
// Back in the shared world after the page reloaded itself (the reload drops the test helpers).
async function back(p, what) {
    await waitFor(p, () => window.SceneManager && SceneManager._scene instanceof Scene_Map && SceneManager._scene.isActive()
        && !SceneManager.isSceneChanging() && window.Coop && Coop.world.live && !$gamePlayer.isTransferring(), 45000, what);
    await p.evaluate(install);
}
const reloads = (p) => p.evaluate(() => performance.getEntriesByType('navigation')[0].type);
const printed = (p) => p.evaluate(() => { const e = document.getElementById('ErrorPrinter'); return e ? e.innerText.replace(/\s+/g, ' ').trim() : ''; });

(async () => {
    const check = checker();
    const t = await twoPlayers(8862);
    const { a, b, browser } = t;
    try {
        // 0. One PC alone, in the middle of a map load (where every 11/24 and 11/27 death came): A's page
        // parks mid-transfer and comes back on the new map; B is not touched and keeps playing.
        const navA0 = a.waitForNavigation({ timeout: 20000 }).then(() => true, () => false);
        const navB0 = b.waitForNavigation({ timeout: 8000 }).then(() => true, () => false);
        await a.evaluate(() => { $gamePlayer.reserveTransfer(74, 15, 22, 8, 0); Graphics._renderer.gl.getExtension('WEBGL_lose_context').loseContext(); });
        check('A alone reloads after losing its picture mid-transfer', await navA0);
        check('B, on the same browser but its own context, does not reload', !(await navB0));
        await back(a, 'A back in the world after a loss mid-transfer');
        check('A comes back where the transfer was taking them', JSON.stringify(await where(a)) === '{"map":74,"x":15,"y":22}', JSON.stringify(await where(a)));
        check('B played on: still in the world', await b.evaluate(() => Coop.world.live && SceneManager._scene instanceof Scene_Map));
        const idA0 = await a.evaluate(() => Coop.id);
        check('B sees A back (new connection)', await b.evaluate((id) => Coop.peers.has(id), idA0), 'A is ' + idA0);
        await a.evaluate(() => { $gamePlayer.reserveTransfer(1, 27, 67, 8, 0); });
        await back(a, 'A back at the gate');
        // A's count of losses starts again for the rest (as ten minutes later would).
        await a.evaluate(() => sessionStorage.removeItem('fhcoop.gpulost'));

        // 1. On the map: both pages come back where they stood, by themselves.
        await a.keyboard.down('ArrowUp'); await sleep(900); await a.keyboard.up('ArrowUp'); await sleep(800);
        const wa = await where(a), wb = await where(b);
        check('A walked away from the start first', wa.y !== 67, JSON.stringify(wa));
        const nav = [a, b].map((p) => p.waitForNavigation({ timeout: 20000 }).then(() => true, () => false));
        check('the GPU process is found and ended', killGpu(browser) > 0);
        const [navA, navB] = await Promise.all(nav);
        await back(a, 'A back in the world'); await back(b, 'B back in the world');
        check('A reloaded (the dead context is not drawn on again)', navA && (await reloads(a)) === 'reload');
        check('B reloaded too', navB && (await reloads(b)) === 'reload');
        check('A is where they stood, not at the last 30 s park', JSON.stringify(await where(a)) === JSON.stringify(wa), JSON.stringify(await where(a)));
        check('B is where they stood', JSON.stringify(await where(b)) === JSON.stringify(wb), JSON.stringify(await where(b)));
        check('no key was pressed: the carry-on offer is not left on screen', !(await a.evaluate(() => { const e = document.getElementById('coop-resume'); return e && e.style.display !== 'none'; })));
        check('A is told why', await a.evaluate(() => /graphics reset/i.test(Coop.world._resumeNote || '') || /graphics reset/i.test(document.body.innerText)),
            await a.evaluate(() => Coop.world._resumeNote || ''));
        await sleep(1500);
        check('the game draws again: A\'s canvas has a live context', await a.evaluate(() => !Graphics._renderer.gl.isContextLost()), await shot(a, 'gpulost-A-back'));
        const idB = await b.evaluate(() => Coop.id);
        check('A sees B (new connection) again', await a.evaluate((id) => Coop.peers.has(id), idB), 'B is ' + idB);

        // 2. In B's own fight: nothing is parked mid-fight, so the drop rules apply; B gets back to the map.
        await b.evaluate(() => { BattleManager.setup(1, true, true); SceneManager.push(Scene_Battle); });
        await waitFor(b, () => SceneManager._scene instanceof Scene_Battle && Coop.battle, 15000, 'B in a fight');
        await sleep(1500);
        const nav2 = [a, b].map((p) => p.waitForNavigation({ timeout: 20000 }).then(() => true, () => false));
        killGpu(browser);
        check('both pages reload again', (await Promise.all(nav2)).every(Boolean));
        await back(b, 'B back on the map after losing the picture mid-fight');
        await back(a, 'A back again');
        check('B is out of the fight and on the map', await b.evaluate(() => !Coop.battle && SceneManager._scene instanceof Scene_Map));
        check('nothing printed an error screen', !(await printed(a)) && !(await printed(b)), (await printed(a)) + (await printed(b)));

        // 3. Both reloads drew through WebGL again (Chrome blocks it for the page after a second crash
        // unless started with --disable-domain-blocking-for-3d-apis, as the launchers and lib.js do).
        check('after two crashes A still draws through WebGL', await a.evaluate(() => Graphics.isWebGL() && !Graphics._renderer.gl.isContextLost()));

        // 4. A third loss inside ten minutes: no more reloading, the page says so.
        await sleep(1500);
        killGpu(browser);
        await waitFor(a, () => !!document.getElementById('ErrorPrinter') && /keeps resetting/.test(document.getElementById('ErrorPrinter').innerText), 15000, 'A says the driver keeps resetting');
        check('third loss: A stops and says the graphics keep resetting', /keeps resetting/.test(await printed(a)));
    } catch (e) {
        check('ran to the end', false, e.message);
    }

    // 5. A plain browser that blocked WebGL after the crash: the game would come back on its canvas
    // renderer (the people on a black map), so it says what to do instead. Without a crash before, the
    // same browser plays as it would.
    const plain = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--mute-audio', '--disable-3d-apis'] });
    try {
        for (const crashed of [true, false]) {
            // openPlayer serves a twin's file as to the other pages; the loss is set, then the page reloads.
            const page = await openPlayer(plain, 'http://localhost:8862/?name=Cy', crashed ? 'plain after a crash' : 'plain');
            if (crashed) {
                await page.evaluate(() => sessionStorage.setItem('fhcoop.gpulost', JSON.stringify([Date.now()])));
                await page.reload({ waitUntil: 'domcontentloaded' });
            }
            await waitFor(page, () => window.Graphics && Graphics._renderer && SceneManager._scene, 60000, 'the game started');
            await sleep(3000);
            const said = await printed(page);
            if (crashed) check('no WebGL after a crash: the page says to reopen the game', /switched its graphics off/.test(said), said);
            else check('no WebGL and no crash: nothing said, the game runs', !said && await page.evaluate(() => !Graphics.isWebGL()), said);
        }
    } catch (e) {
        check('plain browser part ran', false, e.message);
    }
    await plain.close();
    // Chrome's own lines about WebGL after a context loss are expected here, not script errors.
    for (const p of [a, b]) p.errors = p.errors.filter((e) => !/WebGL|CONTEXT_LOST/.test(e));
    const code = check.finish([a, b]);
    await t.close();
    process.exit(code);
})();
