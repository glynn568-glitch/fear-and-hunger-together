// The lobby as two people meet it: the real title screen, its menu worked with real keys,
// the corner list read off the page, and the games it starts played from their first frame
// (the opening with its character picker). room.js's rules are test/lobbyroom.js; this is
// the page (client/lobby.js) and the whole way in. test/lobbysave.js carries a save on.
//   1  a new run: characters picked in the lobby, Start, both through the opening as picked
//   2  back at the title with the run under way: Join
// Always as friends really meet: Bo through a server of his own. Two pages on the host's PC
// are both "the host" to the room.
const { startServer, launch, openPlayer, goOnline, waitFor, sleep, internet, internetEnv, publicRelay, checkInvite } = require('./lib');
const { checker } = require('./common');
const install = require('./helpers');
const { titleReady, hud, hudIs, dimRows, key, choose, menuIs, lobbyIs, lobbyInFront, lobbyState, clickLobby, clickCard, watch, playIn, toTitle, who, errorsOf } = require('./lobbylib');

const PORT = 8541;

// One new run and one late Join over the public relay or an explicit Quick Tunnel.
// The long localhost suite below stays the default.
async function internetRun(check) {
    let server, joiner, browser, pages = [];
    try {
        server = await startServer(PORT, { ...internetEnv, FH_MIND: 'none' });
        let app = publicRelay ? null : await goOnline(PORT, check);
        joiner = await startServer(PORT + 100, { ...internetEnv, FH_LOBBY_TRACE: null, FH_MIND: 'none' });
        browser = await launch();
        const a = await openPlayer(browser, `http://localhost:${PORT}/?name=Ann`, 'Ann');
        const b = await openPlayer(browser, `http://localhost:${PORT + 100}/?name=Bo`, 'Bo');
        pages = [a, b];
        for (const p of pages) {
            await waitFor(p, titleReady, 120000, p.label + ' at the title');
            await p.evaluate(install);
            await p.evaluate(watch);
        }
        check('both came in under their names', await a.evaluate(() => Coop.name) === 'Ann' && await b.evaluate(() => Coop.name) === 'Bo');
        await choose(a, 'Together');
        if (publicRelay) {
            await a.evaluate(() => { navigator.clipboard.writeText = async (s) => { window.__invite = s; }; });
            await a.click('#coop-together [data-do=online]');
            await waitFor(a, () => {
                const field = document.querySelector('#coop-together [data-field=code]');
                return field && field.getClientRects().length && field.textContent && window.__invite;
            }, 30000, 'a visible and copied room code');
            app = await (await fetch(`http://localhost:${PORT}/coop/app`, { headers: { 'x-fh-app': '1' } })).json();
            await checkInvite(app, check, true);
            check('Together displays and copies the same public room code', await a.evaluate((code) =>
                document.querySelector('#coop-together [data-field=code]').textContent.trim() === code && window.__invite === code, app.code));
        } else {
            await waitFor(a, () => /trycloudflare\.com\/\?k=/.test((document.querySelector('[data-field=link]') || {}).value || ''), 15000, 'the link in Together');
            check('Together shows the tunnel link', await a.evaluate(() => document.querySelector('[data-field=link]').value) === app.link);
            // The tunnel fixture started before Together was opened to inspect the link.
            await a.click('#coop-together [data-do=close]');
        }
        await choose(b, 'Together');
        await b.type('#coop-together [data-field=join]', app.link);
        await b.click('#coop-together [data-do=join]');
        await waitFor(b, () => Coop.connected && Array.from(Coop.peers.values()).some((p) => p.name === 'Ann'), 20000, 'Bo sees Ann');
        await waitFor(b, () => Coop.lobby.on, 15000, 'Bo in the lobby').catch(() => {});
        check('two online at the title: the lobby opens for both', await lobbyInFront(a) && await lobbyInFront(b), JSON.stringify([await lobbyState(a), await lobbyState(b)]));
        await clickCard(a, 'hostpick', 663);
        await clickCard(b, 'pick', 664);
        await waitFor(a, () => { const s = document.querySelector('#coop-lobby [data-do=start]'); return s && !s.disabled; }, 10000, 'Start enabled online');
        check('everyone has chosen: Start', !(await lobbyState(a)).startDisabled, JSON.stringify(await lobbyState(a)));
        await clickLobby(a, '[data-do=start]');
        for (const p of pages) await waitFor(p, () => SceneManager._scene instanceof Scene_Map, 30000, p.label + '\'s game to start').catch(() => {});
        const inAB = await playIn(pages, 300000);
        check('both come through the opening into one run', inAB[0] && inAB[1] && (await a.evaluate(() => Coop.world.runId)) === (await b.evaluate(() => Coop.world.runId)), JSON.stringify(inAB));
        const wa = await who(a), wb = await who(b);
        check('each is the character picked in the lobby', wa.is.join() === '663' && wb.is.join() === '664', JSON.stringify({ wa, wb }));
        // In a game the corner list names the others, not yourself.
        const cornerA = await hud(a), cornerB = await hud(b);
        check('each corner list names the other', /^Bo /.test(cornerA) && /^Ann /.test(cornerB), cornerA + ' || ' + cornerB);
        for (const p of pages) await p.evaluate(() => T.settle());
        await toTitle(b);
        check('at the title with the run under way: Join card', await lobbyIs(b) && !!(await lobbyState(b)).cards.find((c) => c.char === 664 && c.acts.some((x) => x.act === 'join')), JSON.stringify(await lobbyState(b)));
        await clickCard(b, 'join', 664);
        await waitFor(b, () => SceneManager._scene instanceof Scene_Map, 30000, 'Bo in the opening');
        const inB = await playIn([b], 300000, true);
        const wb2 = await who(b);
        check('Join brings them in online, on a controller', inB[0] && wb2.is.join() === '664' && (await a.evaluate(() => Coop.world.runId)) === (await b.evaluate(() => Coop.world.runId)), JSON.stringify(wb2));
        const errs = await errorsOf(pages);
        check('no script errors', errs.length === 0, errs.join(' || ').slice(0, 600));
    } catch (e) {
        console.error(e);
        check('test ran to the end', false);
    }
    const code = check.finish(pages);
    if (browser) await browser.close();
    for (const s of [server, joiner]) if (s) s.kill();
    return code;
}

(async () => {
    const check = checker();
    if (internet) process.exit(await internetRun(check));
    let server, joiner, browser, pages = [];
    try {
        server = await startServer(PORT, { FH_MIND: 'none' });
        // The joiner's PC keeps no room of its own: a spec trace (FH_LOBBY_TRACE) is the host's alone.
        joiner = await startServer(PORT + 100, { FH_JOIN: `http://localhost:${PORT}/`, FH_LOBBY_TRACE: null });
        browser = await launch();
        const a = await openPlayer(browser, `http://localhost:${PORT}/?name=Ann`, 'Ann');
        await waitFor(a, titleReady, 90000, 'Ann at the title');
        await a.evaluate(install);
        await a.evaluate(watch);
        await sleep(600);
        check('alone at the title: the game\'s own menu', await menuIs(a, ['New Game', 'Continue~', 'Together']), JSON.stringify(await a.evaluate(() => SceneManager._scene._commandWindow._list.map((c) => c.name))));
        const soloTogether = await a.evaluate(() => {
            const w = SceneManager._scene._commandWindow, i = w._list.findIndex((c) => c.name === 'Together');
            const r = w.itemRect(i), box = Graphics._canvas.getBoundingClientRect(), k = box.width / Graphics.width;
            return { x: box.left + (w.x + w.padding + r.x + r.width / 2) * k, y: box.top + (w.y + w.padding + r.y + r.height / 2) * k };
        });
        await a.mouse.move(soloTogether.x, soloTogether.y);
        await sleep(200);
        const hovered = await a.evaluate(() => SceneManager._scene._commandWindow.index());
        await a.mouse.click(soloTogether.x, soloTogether.y);
        await sleep(200);
        const clickedOpen = await a.evaluate(() => Coop.together.isOpen());
        await a.evaluate(() => Coop.together.close());
        check('solo title menu takes the mouse (hover and click on Together)', hovered === 2 && clickedOpen, JSON.stringify({ hovered, clickedOpen }));
        // Bo's PC is slow: lobby.js comes in 2 s after the line is up, and the room's one word on the lobby before it.
        const b = await openPlayer(browser, `http://localhost:${PORT + 100}/?name=Bo`, 'Bo', { 'lobby.js': 2000 });
        pages = [a, b];
        await waitFor(b, titleReady, 90000, 'Bo at the title');
        await b.evaluate(install);
        await b.evaluate(watch);
        const errors = async (label) => { const errs = await errorsOf(pages); check(label + ': no script errors', errs.length === 0, errs.join(' || ').slice(0, 600)); };

        //--- 1. a new run ------------------------------------------------------
        // The second page in, through its own server. Under load its lobby.js came in after the room had said
        // the lobby was on, and the room says it again only when it changes (gate 11/14): Bo sat out the lobby.
        await waitFor(b, () => Coop.lobby.on, 15000, 'Bo in the lobby').catch(() => {});
        check('two at the title: the lobby opens for the host and hides the title menu', await lobbyIs(a), JSON.stringify(await lobbyState(a)));
        const waitB = await lobbyIs(b) ? await lobbyState(b) : null;
        check('and the friend waits for the host to choose the run, shown in HUD', !!waitB && /Waiting for Ann to choose a run/.test(waitB.runText) && await hudIs(b, /Ann choosing the run/), JSON.stringify(waitB) + ' / ' + await hud(b));

        //--- run options in Together: the host ticks, the friend sees them and cannot tick
        // Each option: ticked +/-, greyed (faint) !, and ~ where it takes no clicks.
        const rulesBox = (p) => p.evaluate(() => Array.from(document.querySelectorAll('#coop-together [data-rule]'))
            .map((i) => i.getAttribute('data-rule') + (i.checked ? '+' : '-') + (i.disabled ? '!' : '') + (getComputedStyle(i.parentNode).pointerEvents === 'none' ? '~' : '')).join(' ')
            + ' | ' + document.querySelector('#coop-together [data-field=rulesby]').textContent);
        await a.evaluate(() => Coop.together.open());
        await b.evaluate(() => Coop.together.open());
        await sleep(300);
        check('Together shows the host the run options, to tick', /^loot- balance\+ hexen- \| $/.test(await rulesBox(a)), await rulesBox(a));
        // The friend's box, once the host's word has come down the line (80 ms each way on the gate's poor line).
        const boxSays = async (re) => { for (let end = Date.now() + 5000; Date.now() < end && !re.test(await rulesBox(b));) await sleep(100); return rulesBox(b); };
        await a.click('#coop-together [data-rule=loot]');
        const ticked = await boxSays(/^loot\+/);
        check('the friend\'s Together shows the host’s choices as text', /^loot\+~ balance\+~ hexen-~ \| set by the host$/.test(ticked)
            && await b.evaluate(() => Array.from(document.querySelectorAll('#coop-together [data-rule]')).every((i) =>
                !i.offsetWidth && i.parentNode.dataset.value === (i.checked ? 'On' : 'Off'))), ticked);
        check('and the corner list does not say it again (his playtest 11/14)', await hudIs(b, /^(?![\s\S]*Instanced loot)/), await hud(b));
        check('and the host\'s choice is kept', await a.evaluate(() => ConfigManager.coopLoot === true && Coop.rules.loot === true && ConfigManager.makeData().coopLoot === true));
        await b.click('#coop-together [data-rule=balance]').catch(() => {});
        await sleep(300);
        check('the friend cannot change them', await b.evaluate(() => Coop.rules.balance === true && ConfigManager.coopBalance === true) && /^loot\+~ balance\+~ hexen-~/.test(await rulesBox(b)), await rulesBox(b));
        await a.click('#coop-together [data-rule=loot]');
        const unticked = await boxSays(/^loot-/);
        check('ticked off: the friend\'s box follows', /^loot-~ balance\+~ hexen-~/.test(unticked), unticked);
        await a.evaluate(() => Coop.together.close());
        await b.evaluate(() => Coop.together.close());
        await sleep(300);

        check('host lobby offers New run and all 4 character cards', (await lobbyState(a)).saves.some((x) => x.run === 'new') && (await lobbyState(a)).cards.length === 4, JSON.stringify(await lobbyState(a)));
        await clickCard(a, 'hostpick', 663); // Enki -> also picks New run atomically
        await waitFor(a, () => {
            const s = document.querySelector('#coop-lobby [data-do=start]');
            return s && s.disabled && /waiting on Bo/.test(s.textContent);
        }, 10000, 'Start says waiting on Bo');
        const pickedHost = await lobbyState(a);
        check('host state says New run, who host picked, and whom Start waits on', pickedHost.saves.some((x) => x.run === 'new' && x.on) && pickedHost.cards.find((c) => c.char === 663).mine && pickedHost.startDisabled && /waiting on Bo/.test(pickedHost.startText), JSON.stringify(pickedHost));
        await waitFor(b, () => /Ann chose New run/.test((document.querySelector('#coop-lobby [data-part=run]') || {}).textContent || ''), 10000, 'friend sees New run');
        await sleep(300);
        check('the corner list says who is who, the run on the host\'s row', /^Ann new run, Enki \| Bo choosing/.test(await hud(b)), await hud(b));
        await a.evaluate(() => document.querySelector('#coop-lobby [data-do=start]').click());
        await sleep(300);
        check('a disabled Start does nothing', await a.evaluate(() => !Coop.lobby.going && !Coop.lobby.line.length));

        // Steam Deck 1280x800 layout & greyed taken card named with holder
        await b.setViewport({ width: 1280, height: 800 });
        await sleep(300);
        const fitsDeck = await b.evaluate(() => Array.from(document.querySelectorAll('#coop-lobby .coop-card, #coop-lobby [data-do=together]')).every((el) => {
            const r = el.getBoundingClientRect();
            return r.left >= 0 && r.top >= 0 && r.right <= 1280 && r.bottom <= 800;
        }));
        const enkiOnB = (await lobbyState(b)).cards.find((c) => c.char === 663);
        check('lobby cards sit inside 1280x800 Deck viewport and grey Enki with host name', fitsDeck && enkiOnB.taken && /Taken by Ann/.test(enkiOnB.badge) && enkiOnB.acts.length === 0, JSON.stringify({ fitsDeck, enkiOnB }));
        await b.setViewport({ width: 900, height: 700 });
        await sleep(200);

        await clickCard(b, 'pick', 662); // D'arce
        await waitFor(b, () => (Coop.lobby.rows[Coop.id] || {}).ready && (Coop.lobby.rows[Coop.id] || {}).pick === 662, 10000, 'Bo ready as D\'arce');
        check('clicking a character card claims and readies them', /Ready/.test((await lobbyState(b)).cards.find((c) => c.char === 662).badge), JSON.stringify(await lobbyState(b)));

        await clickCard(b, 'pick', 664); // Switch while ready -> unready + reclaim Ragnvaldr
        await waitFor(b, () => (Coop.lobby.rows[Coop.id] || {}).ready && (Coop.lobby.rows[Coop.id] || {}).pick === 664, 10000, 'Bo switches while ready to Ragnvaldr');
        check('clicking another card while ready switches and stays ready as the new character', (await lobbyState(b)).cards.find((c) => c.char === 664).mine && /Ready/.test((await lobbyState(b)).cards.find((c) => c.char === 664).badge), JSON.stringify(await lobbyState(b)));

        // Wire-level clash: a pick dropped by the room must not leave them ready as their old character.
        await b.evaluate(() => { Coop.send({ t: 'lobby', do: 'ready', on: false }); Coop.send({ t: 'lobby', do: 'pick', pick: 663 }); Coop.send({ t: 'lobby', do: 'ready', on: true, pick: 663 }); });
        await sleep(600);
        check('a pick the room drops does not ready them as their old one, and says why', await b.evaluate(() => { const r = Coop.lobby.rows[Coop.id] || {}; return !r.ready && r.pick === 664 && Coop.log.some((l) => /pick refused: Enki is taken by Ann/.test(l)); }), JSON.stringify(await b.evaluate(() => Coop.lobby.rows[Coop.id])));
        check('not ready: their row is dim, and Start waits on them', (await dimRows(a)).some((r) => /Bo choosing/.test(r)) && /Start \(waiting on Bo\)/.test((await lobbyState(a)).startText) && (await lobbyState(a)).startDisabled, JSON.stringify(await dimRows(a)));

        await clickCard(b, 'pick', 664);
        await waitFor(a, () => { const s = document.querySelector('#coop-lobby [data-do=start]'); return s && !s.disabled; }, 10000, 'Start enabled');
        check('everyone has chosen: Start', !(await lobbyState(a)).startDisabled && (await lobbyState(a)).startText === 'Start', JSON.stringify(await lobbyState(a)));
        check('chosen: their row is lit and says who', await hudIs(a, /Bo Ragnvaldr/) && !(await dimRows(a)).some((r) => /Bo/.test(r)), await hud(a));
        await clickLobby(a, '[data-do=start]');
        for (const p of [a, b]) await waitFor(p, () => SceneManager._scene instanceof Scene_Map, 20000, p.label + '\'s game to start').catch(() => {});
        check('Start starts both games at once', await a.evaluate(() => SceneManager._scene instanceof Scene_Map) && await b.evaluate(() => SceneManager._scene instanceof Scene_Map));
        const inAB = await playIn([a, b], 300000);
        check('both come through the opening into one run', inAB[0] && inAB[1] && (await a.evaluate(() => Coop.world.runId)) === (await b.evaluate(() => Coop.world.runId)), JSON.stringify(inAB));
        const wa = await who(a), wb = await who(b);
        check('each is the character picked in the lobby, and the picker showed that one', wa.is.join() === '663' && wa.shown === 3 && wb.is.join() === '664' && wb.shown === 4, JSON.stringify({ wa, wb }));
        check('the host\'s game founded the run', wa.founded && !wb.founded, JSON.stringify({ wa, wb }));
        await sleep(1500);
        check('each sees the other in the dungeon', (await a.evaluate(() => Coop.others().some((p) => p.name === 'Bo' && p.st !== 'title'))) && (await b.evaluate(() => Coop.others().some((p) => p.name === 'Ann' && p.st !== 'title'))));
        await errors('a new run');

        //--- 2. the run under way: Join ------------------------------------------
        for (const p of [a, b]) await p.evaluate(() => T.settle());
        await toTitle(b);
        check('at the title with the run under way: Join card', await lobbyIs(b) && !!(await lobbyState(b)).cards.find((c) => c.char === 664 && c.acts.some((x) => x.act === 'join')), JSON.stringify(await lobbyState(b)));
        await sleep(600);
        check('the corner list says who is in, and where, and who is not', /^Ann in( · [^|]*)? \| Bo not in/.test(await hud(b)), await hud(b));
        // The same for Join: Enki is Ann's in the run, so a pick the room drops must not call them in as their old one (664).
        await b.evaluate(() => { Coop.send({ t: 'lobby', do: 'pick', pick: 663 }); Coop.send({ t: 'lobby', do: 'join', pick: 663 }); });
        await sleep(600);
        check('a pick the room drops does not call them in as their old one', await b.evaluate(() => !Coop.lobby.going && Coop.lobby.line.indexOf(Coop.id) < 0 && SceneManager._scene instanceof Scene_Title), JSON.stringify(await b.evaluate(() => ({ going: Coop.lobby.going, line: Coop.lobby.line }))));
        await b.evaluate(() => { Coop.send({ t: 'lobby', do: 'claim', pick: 663, join: true }); });
        await sleep(300);
        check('a claim+join for a taken character is refused', await b.evaluate(() => !Coop.lobby.going && Coop.lobby.line.indexOf(Coop.id) < 0 && SceneManager._scene instanceof Scene_Title), JSON.stringify(await b.evaluate(() => ({ going: Coop.lobby.going, line: Coop.lobby.line }))));
        await b.evaluate(() => { window.__shown = 0; });
        await clickCard(b, 'join', 664);
        // The line drops while the opening plays (Grok g14): the page comes back to its call.
        await waitFor(b, () => SceneManager._scene instanceof Scene_Map && Coop.lobby.going, 30000, 'Bo in the opening');
        // The two clients receive the call separately. Hold the host's
        // lobby updates in order so the guest sees its new ID first.
        await a.evaluate((oldId) => {
            const emit = Coop.emit, held = [];
            Coop.emit = function (type, msg) {
                if (type === 'lobby' && (held.length || msg.line?.some((id) => id !== oldId && id !== Coop.id))) {
                    held.push(msg);
                    if (held.length === 1) setTimeout(() => {
                        Coop.emit = emit;
                        for (const update of held) Coop.emit('lobby', update);
                    }, 600);
                    return;
                }
                return emit.apply(this, arguments);
            };
        }, await b.evaluate(() => Coop.id));
        const idWas = await b.evaluate(() => { const id = Coop.id; Coop._ws.close(); return id; });
        await waitFor(b, (was) => Coop.connected && Coop.id !== was && Coop.lobby.line.includes(Coop.id),
            15000, 'Bo back on the line, still called', idWas);
        const idNow = await b.evaluate(() => Coop.id);
        await waitFor(a, (id) => Coop.lobby.line.includes(id), 15000, 'Ann sees the new call', idNow);
        const line = await a.evaluate(() => Coop.lobby.line.slice());
        const opening = await b.evaluate(() => Coop.lobby.going && !Coop.world.live && Coop.lobby.line.includes(Coop.id));
        check('a line that drops in the opening comes back to its call', idNow !== idWas && line.includes(idNow)
            && !line.includes(idWas) && opening, JSON.stringify({ idWas, idNow, line, opening }));
        // 11/21 item 4: the opening's picker, held to the pick, on a controller (his friend plays on a Deck).
        // From here on Bo's page presses only that pad. playIn plugs it, D-pad included: the name grid is
        // walked to OK, and pressing nothing on the held picker is still the check (11/22).
        const inB = await playIn([b], 300000, true);
        const wb2 = await who(b);
        check('Join brings them in on a controller, as the character they picked', inB[0] && wb2.is.join() === '664' && wb2.shown === 4 && (await a.evaluate(() => Coop.world.runId)) === (await b.evaluate(() => Coop.world.runId)), JSON.stringify(wb2));
        await errors('a late join');
    } catch (e) {
        console.error(e);
        check('test ran to the end', false);
    }
    const code = check.finish(pages);
    if (browser) await browser.close();
    for (const s of [server, joiner]) if (s) s.kill();
    process.exit(code);
})();
