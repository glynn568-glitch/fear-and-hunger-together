// Brings two players to the dungeon gate on map 1, in one world.
const { startServer, launch, openPlayer, waitFor, sleep } = require('./lib');
const install = require('./helpers');

async function twoPlayers(port, opts) {
    const o = Object.assign({ ax: 27, ay: 67, bx: 28, by: 67, actorA: 1, actorB: 3 }, opts);
    const server = await startServer(port, o.env);
    // FH_TEST_JOIN=1: B plays through a server of its own that joins A's, as a
    // friend on another PC would (`FH_TEST_JOIN=1 node test/run.js battle death`).
    const joiner = process.env.FH_TEST_JOIN ? await startServer(port + 100, { FH_JOIN: `http://localhost:${port}/` }) : null;
    const browser = await launch();
    const a = await openPlayer(browser, `http://localhost:${port}/?name=Ann`, 'A');
    const b = await openPlayer(browser, `http://localhost:${joiner ? port + 100 : port}/?name=Bo`, 'B');
    try {
        for (const p of [a, b]) {
            await waitFor(p, () => window.SceneManager && SceneManager._scene instanceof Scene_Title && window.Coop && Coop.connected, 90000, 'title + connection');
            await p.evaluate(install);
        }
        await a.evaluate((act, x, y) => T.quickStart(act, x, y), o.actorA, o.ax, o.ay);
        await waitFor(a, () => T.onMap(), 60000, 'A on map');
        await a.evaluate(() => T.settle());
        await a.evaluate(() => T.begin());
        await waitFor(a, () => Coop.world.live, 10000, 'A live');
        await b.evaluate((act, x, y) => T.quickStart(act, x, y), o.actorB, o.bx, o.by);
        await waitFor(b, () => T.onMap(), 60000, 'B on map');
        await b.evaluate(() => T.settle());
        await b.evaluate(() => T.begin());
        await waitFor(b, () => Coop.world.live, 10000, 'B live');
    } catch (e) {
        // The test never gets its pages to print: what each was saying, to see why without running it again.
        for (const p of [a, b]) console.log(`--- ${p.label}, last lines\n` + p.logs.filter((l) => !/CanvasTextAlign|Lightmask|DisplayObjectContainer|groupEnd/.test(l)).slice(-20).map((l) => '  ' + l.slice(0, 240)).join('\n'));
        await browser.close().catch(() => {});
        server.kill();
        if (joiner) joiner.kill();
        throw e;
    }
    await sleep(500);
    const idA = await a.evaluate(() => Coop.id), idB = await b.evaluate(() => Coop.id);
    return { server, joiner, browser, a, b, idA, idB, close: async () => { await browser.close(); server.kill(); if (joiner) joiner.kill(); } };
}

function checker() {
    const results = [];
    const check = (name, ok, detail) => {
        results.push(!!ok);
        console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? '  ' + detail : ''));
    };
    check.finish = (pages) => {
        for (const p of pages || []) {
            // Chrome can reclaim a video frame between headless tabs under load.
            const errs = p.errors.filter((e) => !/VideoFrame was garbage collected/.test(e));
            check(p.label + ' has no script errors', errs.length === 0, errs.slice(0, 3).join(' || ').slice(0, 700));
        }
        const failed = results.filter((r) => !r).length;
        // What each page was saying last, to see why without running it again.
        // Failed requests and Chrome's word on its GPU process are always shown; the base game's
        // CanvasTextAlign warning never is.
        if (failed) for (const p of pages || []) {
            const lines = p.logs.filter((l) => !/CanvasTextAlign/.test(l));
            const shown = process.env.FH_TEST_LOGS ? lines : lines.filter((l) => /^\[(http|requestfailed|chrome)/.test(l)).slice(-10).concat(lines.slice(-15));
            console.log(`--- ${p.label}, last lines\n` + shown.map((l) => '  ' + l.slice(0, 240)).join('\n'));
        }
        console.log(failed ? `${failed} FAILED` : `all ${results.length} passed`);
        return failed ? 1 : 0;
    };
    return check;
}

// Runs the game's head count (common event 49) and then asks its usual
// recruiting question, "party size is not 4", the way its events do.
const canRecruit = (page) => page.evaluate(() => {
    const flag = 3600;
    $gameSwitches._data[flag] = false;
    const interp = new Game_Interpreter();
    interp.setup([
        { code: 117, indent: 0, parameters: [49] },
        { code: 111, indent: 0, parameters: [1, 34, 0, 4, 5] },
        { code: 121, indent: 1, parameters: [flag, flag, 0] },
        { code: 0, indent: 1, parameters: [] },
        { code: 412, indent: 0, parameters: [] },
        { code: 0, indent: 0, parameters: [] },
    ], 0);
    for (let i = 0; i < 600 && interp.isRunning(); i++) interp.update();
    return { can: !!$gameSwitches._data[flag], counted: $gameVariables.value(34), stuck: interp.isRunning() };
});

// True once this page sees n others here; presence takes a moment to cross.
const sees = (page, n) => waitFor(page, (n) => Coop.peersHere().length === n, 10000, n + ' here', n).then(() => true, () => false);

// Only for the keyboard on the PC running this menu. Input.date changes
// when MV samples a new press. A tap entirely between frames can be lost.
// Never repeat an input the game saw, or a key in transit from a guest.
async function tapMenu(page, code) {
    const last = await page.evaluate(() => Input.date);
    for (let tap = 0; tap < 3; tap++) {
        await page.keyboard.down(code);
        await sleep(130);
        await page.keyboard.up(code);
        await sleep(220);
        if (await page.evaluate(() => Input.date) !== last) return;
    }
    throw new Error(page.label + ': game did not sample ' + code);
}

// Send both DOM events on the local page. Waiting for the driver to release
// a key can repeat Escape or take a second step. For the regression, leave
// the driver waiting past key repeat while the game samples the release.
async function tapLocal(page, code, late = false) {
    await page.evaluate((code, late) => {
        const keyCode = { Enter: 13, Escape: 27, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, KeyZ: 90 }[code];
        if (!keyCode) throw new Error('Unknown local key ' + code);
        const send = (type) => document.dispatchEvent(new KeyboardEvent(type, {
            code, key: code === 'KeyZ' ? 'z' : code, keyCode, which: keyCode, bubbles: true, cancelable: true,
        }));
        const update = Input.update;
        let polls = 0;
        window._tapDone = false;
        Input.update = function () {
            update.call(this);
            if (++polls === 4) send('keyup');
            if (polls === (late ? Input.keyRepeatWait + 6 : 8)) {
                Input.update = update;
                window._tapDone = true;
            }
        };
        send('keydown');
    }, code, late);
    await page.waitForFunction(() => window._tapDone, { polling: 'raf', timeout: 5000 });
}

// In the disposable remote walk, a hound can wake up between choosing a
// tile and taking a step. Each page reloads _moveType, so pause movement
// on the event instance instead. The real hunt runs in hounds.js.
function pauseWalkEncounters(events = $gameMap.events()) {
    for (const e of events) {
        if (!e || !e.event().pages.some((pg) => pg.list.some((c) => c.code === 301))) continue;
        e.start = function () {};
        e.updateSelfMovement = function () {};
    }
}

module.exports = { twoPlayers, checker, sleep, waitFor, canRecruit, sees, tapMenu, tapLocal, pauseWalkEncounters };
