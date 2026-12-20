// Playing on a controller (a Steam Deck): every key-only action has a button,
// the mod's panels are worked with the D-pad, A and B, and prompts name the
// button once a controller is in use. The pad is simulated in the page.
const { twoPlayers, checker, sleep, waitFor } = require('./common');
const { openPlayer } = require('./lib');
const install = require('./helpers');

const BTN = { A: 0, B: 1, LT: 6, RT: 7, VIEW: 8, START: 9, L3: 10, R3: 11, UP: 12, DOWN: 13 };

// A standard-layout pad the page reads instead of a real one.
function plugIn() {
    const pad = { index: 0, id: 'test pad', connected: true, mapping: 'standard', timestamp: 0, axes: [0, 0, 0, 0], buttons: [] };
    for (let i = 0; i < 17; i++) pad.buttons.push({ pressed: false, touched: false, value: 0 });
    window.PAD = pad;
    pad.polls = 0;
    Object.defineProperty(navigator, 'getGamepads', { configurable: true, value: () => {
        if (pad.buttons[0].pressed && pad.skip > 0) { pad.skip--; return []; }
        pad.polls++;
        return window.PAD2 ? [pad, PAD2] : [pad];
    } });
}
const hold = (page, i, on) => page.evaluate((i, on) => {
    PAD.buttons[i].pressed = on;
    PAD.buttons[i].value = on ? 1 : 0;
    return PAD.polls;
}, i, on);
async function tap(page, i) {
    const sampled = (last) => page.waitForFunction((n) => PAD.polls >= n + 6, { polling: 'raf', timeout: 5000 }, last);
    const start = await hold(page, i, true);
    try { await sampled(start); } finally {
        const released = await hold(page, i, false);
        await sampled(released);
    }
    await sleep(250);
}

(async () => {
    const check = checker();
    let s, t;
    try {
        s = await twoPlayers(8538);
        const { a } = s;
        await a.evaluate(plugIn);
        await a.evaluate(() => {
            window.CE = [];
            const r = Game_Temp.prototype.reserveCommonEvent;
            Game_Temp.prototype.reserveCommonEvent = function (id) { CE.push(id); return r.apply(this, arguments); };
            window.KEYS = [];
            document.addEventListener('keydown', (e) => KEYS.push(e.code + (e.ctrlKey && e.shiftKey ? '+cs' : '')), true);
        });

        // The game's own key-only actions.
        await tap(a, BTN.RT);
        check('RT lights the torch (the game\'s T)', await a.evaluate(() => CE.includes(289)), JSON.stringify(await a.evaluate(() => CE)));
        await a.evaluate(() => { $gameTemp.clearCommonEvent(); $gameMap._interpreter.clear(); });
        await sleep(300);
        await tap(a, BTN.L3);
        check('L3 phases (the game\'s C)', await a.evaluate(() => CE.includes(257)), JSON.stringify(await a.evaluate(() => CE)));
        await a.evaluate(() => { $gameTemp.clearCommonEvent(); $gameMap._interpreter.clear(); });

        // The mod's keys.
        await hold(a, BTN.LT, true);
        await sleep(400);
        const sheetOn = await a.evaluate(() => document.getElementById('coop-sheets').classList.contains('on'));
        await hold(a, BTN.LT, false);
        await sleep(400);
        const sheetOff = await a.evaluate(() => !document.getElementById('coop-sheets').classList.contains('on'));
        check('LT held shows everyone\'s gear, let go hides it', sheetOn && sheetOff);
        await tap(a, BTN.R3);
        check('R3 is follow (F)', await a.evaluate(() => KEYS.includes('KeyF')));
        const viewport = a.viewport();
        await a.setViewport({ width: 1024, height: 540 });
        await tap(a, BTN.VIEW);
        const help = await a.evaluate(() => { const h = document.getElementById('coop-help'); return { shown: h.style.display !== 'none', pad: h.querySelector('footer.pad').style.display !== 'none', text: h.innerText }; });
        check('View opens how playing together works, with the controller\'s buttons', help.shown && help.pad && /RT/.test(help.text), JSON.stringify({ shown: help.shown, pad: help.pad }));
        check('controller help fits a short screen including keyboard-only shortcuts', await a.evaluate(() => {
            const el = document.getElementById('coop-help'), r = el.getBoundingClientRect();
            return r.top >= 5 && r.bottom <= innerHeight - 5 && el.scrollHeight <= el.clientHeight && /Ctrl\+Shift\+B/.test(el.innerText);
        }));
        await tap(a, BTN.VIEW);
        check('View again closes it', await a.evaluate(() => document.getElementById('coop-help').style.display === 'none'));
        await a.setViewport({ width: 640, height: 480 });
        await tap(a, BTN.VIEW);
        check('controller help also fits a narrow short screen', await a.evaluate(() => {
            const el = document.getElementById('coop-help'), r = el.getBoundingClientRect();
            return el.style.display !== 'none' && r.top >= 2 && r.bottom <= innerHeight - 2 && el.scrollHeight <= el.clientHeight;
        }));
        await tap(a, BTN.VIEW);
        await a.setViewport(viewport);

        // Talking: Start opens the line, B closes it, and the game does not move meanwhile.
        await tap(a, BTN.START);
        check('Start opens the chat line', await a.evaluate(() => document.activeElement && document.activeElement.closest('#coop-chat') !== null));
        const before = await a.evaluate(() => [$gamePlayer.x, $gamePlayer.y]);
        await hold(a, BTN.DOWN, true); await sleep(700); await hold(a, BTN.DOWN, false);
        check('while typing, the D-pad does not walk', JSON.stringify(before) === JSON.stringify(await a.evaluate(() => [$gamePlayer.x, $gamePlayer.y])));
        await hold(a, BTN.B, true); await sleep(400);
        check('B closes the chat line', await a.evaluate(() => !(document.activeElement && document.activeElement.closest('#coop-chat'))));
        check('and the B that closed it opens no menu, held or let go', await a.evaluate(() => !Input.isPressed('cancel') && !(SceneManager._scene instanceof Scene_Menu)));
        await hold(a, BTN.B, false); await sleep(500);
        check('still no menu once it is let go', await a.evaluate(() => !(SceneManager._scene instanceof Scene_Menu)));
        // A sends a line: the A still held does not then press OK in the game.
        await tap(a, BTN.START);
        await a.evaluate(() => { document.activeElement.value = 'hi'; });
        await hold(a, BTN.A, true); await sleep(400);
        const sent = await a.evaluate(() => ({ closed: !(document.activeElement && document.activeElement.closest('#coop-chat')), ok: Input.isPressed('ok') }));
        await hold(a, BTN.A, false); await sleep(300);
        check('A sends a line, and the held A is not OK in the game', sent.closed && !sent.ok, JSON.stringify(sent));

        // A second pad (a Deck's own and one plugged in): one holding RT presses T once, not over and over.
        await a.evaluate(() => {
            const two = JSON.parse(JSON.stringify(PAD)); two.index = 1; window.PAD2 = two;
            KEYS.length = 0;
            PAD2.buttons[7].pressed = true;
        });
        await sleep(800);
        await a.evaluate(() => { PAD2.buttons[7].pressed = false; });
        await sleep(300);
        const ts = await a.evaluate(() => KEYS.filter((k) => k === 'KeyT').length);
        check('two pads: RT held on the second presses T once', ts === 1, ts + ' presses');
        await a.evaluate(() => { $gameTemp.clearCommonEvent(); $gameMap._interpreter.clear(); delete window.PAD2; });

        // Unstuck: View and Start held together.
        await hold(a, BTN.VIEW, true); await hold(a, BTN.START, true);
        await sleep(2400);
        await hold(a, BTN.VIEW, false); await hold(a, BTN.START, false);
        await sleep(300);
        const keys = await a.evaluate(() => KEYS);
        check('View+Start held is unstuck, and neither opens anything on its own', keys.includes('KeyU+cs') && await a.evaluate(() => document.getElementById('coop-help').style.display === 'none' && !(document.activeElement && document.activeElement.closest('#coop-chat'))), keys.join(' '));

        // Prompts name the button while a controller is in use, the key once the keyboard is.
        check('prompts name the button on a controller', await a.evaluate(() => [Coop.keyName('F'), Coop.keyName('Esc'), Coop.keyName('R')].join()) === 'R3,B,RT');
        await a.keyboard.press('KeyQ');
        check('and the key again after a key is pressed', await a.evaluate(() => Coop.keyName('F')) === 'F');

        await a.evaluate(() => { $gameParty.gainGold(11); SceneManager.push(Scene_GameEnd); });
        await waitFor(a, () => SceneManager._scene instanceof Scene_GameEnd && SceneManager._scene.isActive(), 8000, 'end menu');
        const gold = await a.evaluate(() => { SceneManager._scene.commandToTitle(); return $gameParty.gold(); });
        await waitFor(a, () => Coop.lobby.isOpen() && !!document.querySelector('#coop-lobby [data-do=resume]'), 12000, 'resume in lobby');
        const newPick = '#coop-lobby [data-card-act="join"][data-char="661"]';
        await a.focus(newPick);
        await tap(a, BTN.A);
        const focusedPick = () => a.evaluate((sel) => document.activeElement === document.querySelector(sel)
            && document.activeElement.textContent, newPick);
        check('A keeps the same character focused for confirmation', await focusedPick() === 'Confirm new');
        await tap(a, BTN.B);
        check('B backs out without losing the selected character or the return', await focusedPick() === 'Join as New'
            && await a.evaluate(() => !!Coop.resumeLabel() && !Coop.lobby.going));
        await a.focus(newPick);
        await tap(a, BTN.A);
        await tap(a, BTN.RT);
        await waitFor(a, () => T.onMap() && Coop.world.live, 12000, 'RT resumes through the lobby');
        check('resuming clears the pending fresh start before the next lobby visit', await a.evaluate(() => !Coop.lobby.confirm));
        check('RT resumes the character through the lobby', await a.evaluate(() => $gameParty.gold()) === gold);

        // The lobby and Together panels at the title: D-pad, A and B navigate the HTML modals cleanly.
        t = await openPlayer(s.browser, 'http://localhost:8538/?name=Cy', 'C');
        await waitFor(t, () => window.SceneManager && SceneManager._scene instanceof Scene_Title && window.Coop && Coop.connected && Coop.lobby && Coop.lobby.isOpen() && !SceneManager.isSceneChanging(), 90000, 'C in the title lobby');
        await t.evaluate(install);
        await t.evaluate(plugIn);
        await sleep(800);
        await t.evaluate(() => { const b = document.querySelector('#coop-lobby [data-do=together]'); if (b) b.focus(); });
        await sleep(200);
        // Miss the first 20 polls of A. A fixed 150 ms tap would be gone
        // by the time the game reads this controller.
        await t.evaluate(() => { PAD.skip = 20; });
        await tap(t, BTN.A);
        await waitFor(t, () => Coop.together.isOpen(), 5000, 'panel open').catch(() => {});
        check('A on Together inside the lobby opens the panel', await t.evaluate(() => Coop.together.isOpen()));
        await sleep(300);
        const focused = () => t.evaluate(() => {
            const el = document.activeElement;
            if (!el?.closest('#coop-together.open')) return '';
            return el.tagName + ':' + (el.type || '') + ':' + (el.textContent || el.placeholder || '');
        });
        const first = await focused();
        await tap(t, BTN.DOWN);
        const second = await focused();
        check('the D-pad moves between the panel\'s buttons', first && second && first !== second, first + ' -> ' + second);
        if (/checkbox/.test(second)) {
            const was = await t.evaluate(() => document.activeElement.checked);
            await tap(t, BTN.A);
            check('A ticks a checkbox', await t.evaluate((was) => document.activeElement.checked === !was, was));
        }
        await tap(t, BTN.B);
        const after = await t.evaluate(() => ({ open: Coop.together.isOpen(), lobby: Coop.lobby.isOpen(), scene: SceneManager._scene.constructor.name, menuActive: !!(SceneManager._scene._commandWindow && SceneManager._scene._commandWindow.active) }));
        check('B closes Together back to the lobby on Scene_Title', !after.open && after.lobby && after.scene === 'Scene_Title' && !after.menuActive, JSON.stringify(after));
    } catch (e) { console.error(e); check('test ran to the end', false); }
    const code = check.finish(s ? [s.a, s.b].concat(t ? [t] : []) : []);
    if (s) await s.close();
    process.exit(code);
})();
