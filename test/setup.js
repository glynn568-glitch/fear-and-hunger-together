// F8 on a PC with nothing to drive a partner: the host gets a panel to pick
// how it thinks. A pretend OpenAI-style service on this PC stands in for the
// real ones: a bad key is refused, a good one fills the model list, and the
// pick is kept (in a file of the test's own) and a partner called in.
process.env.FH_BOT_ARGS = '--brain none';
process.env.FH_MIND = 'none';
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
process.env.FH_MIND_FILE = path.join(os.tmpdir(), 'fh-setup-' + process.pid + '.json');
const { startServer, launch, openPlayer, waitFor, sleep } = require('./lib');
const { checker } = require('./common');
const install = require('./helpers');

async function press(page, code) {
    await page.keyboard.down(code); await sleep(130); await page.keyboard.up(code); await sleep(250);
}

(async () => {
    const check = checker();
    const port = 8476;
    const service = http.createServer((req, res) => {
        req.resume();
        req.on('end', () => {
            const good = req.headers.authorization === 'Bearer good-key-123';
            res.writeHead(good ? 200 : 401, { 'Content-Type': 'application/json' });
            if (!good) return res.end('{"error":{"message":"bad key"}}');
            if (req.method === 'GET') return res.end(JSON.stringify({ data: [{ id: 'tiny-embed' }, { id: 'model-big' }, { id: 'model-mini' }] }));
            res.end(JSON.stringify({ choices: [{ message: { content: '{"ok":true}' } }] }));
        });
    });
    await new Promise((r) => service.listen(0, '127.0.0.1', r));
    const url = 'http://127.0.0.1:' + service.address().port + '/v1';
    const server = await startServer(port);
    const browser = await launch();
    let a;
    const why = () => a.evaluate(() => document.querySelector('#coop-setup .why').textContent);
    try {
        a = await openPlayer(browser, `http://localhost:${port}/?name=Ann`, 'Ann');
        await waitFor(a, () => window.SceneManager && SceneManager._scene instanceof Scene_Title && window.Coop && Coop.connected, 90000, 'title');
        await a.evaluate(install);
        await a.evaluate(() => T.quickStart(1, 27, 67));
        await waitFor(a, () => T.onMap(), 60000, 'Ann on the map');
        await a.evaluate(() => { T.settle(); T.begin(); for (const ev of $gameMap.events()) if (/guard|enemy|chaser/i.test(ev.event().name)) ev.erase(); });
        await waitFor(a, () => Coop.world.live, 10000, 'Ann live');

        await press(a, 'F8');
        await waitFor(a, () => document.querySelector('#coop-setup.open .plays button.on'), 15000, 'the setup panel with its choices');
        const shown = await a.evaluate(() => {
            const el = document.getElementById('coop-setup');
            const r = el.getBoundingClientRect();
            const top = document.elementFromPoint(r.left + r.width / 2, r.top + 10);
            return { onTop: el.contains(top), focused: document.activeElement === el.querySelector('.plays button.on') && !el.querySelector('.minds').offsetHeight && el.querySelector('[data-do=anyway]').offsetWidth > 0,
                minds: Array.from(el.querySelectorAll('.minds button')).map((b) => b.getAttribute('data-mind')), padHeld: Coop.padHeld() };
        });
        check('with no AI on the PC, F8 leads with the character and the option to play without AI', shown.onTop && shown.focused, JSON.stringify(shown));
        check('it offers Claude Code, Codex, Grok Build, the API services, local models, any address and none',
            ['claude', 'codex-cli', 'grok-cli', 'anthropic', 'xai', 'openai', 'gemini', 'openrouter', 'ollama', 'lmstudio', 'hermes', 'openai-url', 'none'].every((m) => shown.minds.includes(m)), shown.minds.join(','));
        check('a controller drives the panel while it is open (pad.js looked for a class it never had)', shown.padHeld);

        await press(a, 'Enter');
        await sleep(200);
        check('Enter on the collapsed panel does not call a partner in',
            await a.evaluate(() => document.getElementById('coop-setup').classList.contains('open') && !Coop.others().some((p) => p.bot))
            && !fs.existsSync(process.env.FH_MIND_FILE));

        await a.click('#coop-setup [data-do=configure]');
        await a.click('#coop-setup [data-mind=anthropic]');
        await a.click('#coop-setup [data-field=key]');
        const x = await a.evaluate(() => $gamePlayer.x);
        await a.keyboard.type('hello');
        await press(a, 'Enter');
        const said = await why();
        check('something that is not a key is turned away, and typing does not move the character', /does not look like/.test(said) && (await a.evaluate(() => $gamePlayer.x)) === x, said);

        await a.evaluate((u) => {
            document.querySelector('#coop-setup [data-mind=openai-url]').click();
            const box = document.getElementById('coop-setup');
            box.querySelector('[data-field=url]').value = u;
            box.querySelector('[data-field=key]').value = 'wrong-key-123';
            box.querySelector('[data-field=model]').value = 'model-mini';
            box.querySelector('[data-do=save]').click();
        }, url);
        await waitFor(a, () => /refused/.test(document.querySelector('#coop-setup .why').textContent), 20000, 'the bad key checked');
        check('a key the service refuses is turned away and not kept', !fs.existsSync(process.env.FH_MIND_FILE), await why());

        await a.evaluate(() => {
            const box = document.getElementById('coop-setup');
            box.querySelector('[data-field=model]').value = '';
            const key = box.querySelector('[data-field=key]');
            key.value = 'good-key-123';
            key.dispatchEvent(new Event('change'));
        });
        await waitFor(a, () => document.querySelector('#coop-setup [data-field=model]').value, 15000, 'the model list');
        const list = await a.evaluate(() => ({ model: document.querySelector('#coop-setup [data-field=model]').value, options: Array.from(document.querySelectorAll('#fh-setup-models option')).map((o) => o.value) }));
        check('a good key fills the model list from the service, a fast one picked, no embedding models', list.model === 'model-mini' && list.options.includes('model-big') && !list.options.includes('tiny-embed'), JSON.stringify(list));

        await a.evaluate(() => document.querySelector('#coop-setup [data-do=save]').click());
        await waitFor(a, () => !document.querySelector('#coop-setup.open'), 20000, 'the panel closes');
        const kept = JSON.parse(fs.readFileSync(process.env.FH_MIND_FILE, 'utf8'));
        check('the pick is kept on this PC with its address, model and key', kept.brain === 'openai' && kept.url === url && kept.model === 'model-mini' && kept.keys['openai-url'] === 'good-key-123', JSON.stringify(Object.assign({}, kept, { keys: Object.keys(kept.keys) })));
        await waitFor(a, () => Coop.others().some((p) => p.bot === 1 && p.st === 'map'), 90000, 'the partner arrives');
        check('saving calls a partner in', true);
        await press(a, 'F8');
        await waitFor(a, () => !Coop.others().some((p) => p.bot), 20000, 'the partner leaves');

        // A pick is kept now, so F8 calls a partner in straight away; the panel is
        // opened from the Together panel's button instead, and this time: no AI.
        const cleared = await a.evaluate(() => {
            Coop.openPartnerSetup();
            return !document.querySelector('#coop-setup .plays button') && !document.querySelector('#coop-setup .minds button');
        });
        check('reopening Partner settings clears stale character and service buttons', cleared);
        await waitFor(a, () => document.querySelector('#coop-setup.open .plays button.on'), 15000, 'the panel again');
        const anywayLabel = await a.evaluate(() => document.querySelector('#coop-setup [data-do=anyway]').textContent);
        check('a saved mind offers to call in with that service on the collapsed button',
            /^Call in with (Other \(OpenAI-style\)|Any OpenAI service)$/.test(anywayLabel), anywayLabel);
        // Who it plays: picked here, kept with the rest, and the next one called in is that one
        // (Ragnvaldr: Ann plays Cahara, and a pick someone already plays falls back to a free one).
        const first = await a.evaluate(() => document.querySelector('#coop-setup .plays button.on').getAttribute('data-plays'));
        await a.evaluate(() => document.querySelector('#coop-setup [data-plays=outlander]').click());
        const readMind = () => { try { return JSON.parse(fs.readFileSync(process.env.FH_MIND_FILE, 'utf8')); } catch (e) { return {}; } };
        for (let i = 0; i < 30 && readMind().plays !== 'outlander'; i++) await sleep(100);
        const picked = readMind();
        check('"Plays as" starts on any free one, and a pick is kept beside the mind and its key',
            first === '' && picked.plays === 'outlander' && picked.brain === 'openai' && picked.keys['openai-url'] === 'good-key-123',
            JSON.stringify({ first, plays: picked.plays, brain: picked.brain }));
        await a.evaluate(() => document.querySelector('#coop-setup [data-do=anyway]').click());
        await waitFor(a, () => Coop.others().some((p) => p.bot === 1 && p.st === 'map'), 90000, 'the partner arrives');
        check('"call it in without AI" still brings a partner that follows and fights', !(await a.evaluate(() => !!document.querySelector('#coop-setup.open'))));
        const who = await a.evaluate(() => { const p = Coop.others().find((x) => x.bot === 1); return { name: p.name, ini: p.ini }; });
        check('the partner called in after the pick plays Ragnvaldr',
            who.name === 'Ragnvaldr' && Array.isArray(who.ini) && who.ini.indexOf(664) >= 0, JSON.stringify(who));

        // A mind saved while a partner is in switches that partner (11/11: he changed minds
        // because the first was out of usage; "from now on" left the one beside him mute).
        const idBefore = await a.evaluate(() => Coop.others().find((x) => x.bot === 1).id);
        // With its body: what it holds comes back with it (11/03, a partner restarted came back a fresh knight).
        await a.evaluate((id) => { $gameParty.gainItem($dataArmors[36], 1); $gameParty.loseItem($dataArmors[36], 1); Coop.sendTo(id, 'give', { kind: 'armor', id: 36 }); }, idBefore);
        await a.keyboard.down('Tab');
        await waitFor(a, () => /Crow Mauler soul/.test(document.getElementById('coop-sheets').textContent), 8000, 'the partner is holding the soul');
        await a.keyboard.up('Tab');
        await a.evaluate(() => Coop.openPartnerSetup());
        await waitFor(a, () => document.querySelector('#coop-setup.open .plays button.on'), 15000, 'the panel a third time');
        await a.click('#coop-setup [data-do=configure]');
        await a.click('#coop-setup [data-mind=none]');
        await a.evaluate(() => document.querySelector('#coop-setup [data-do=save]').click());
        await waitFor(a, () => !document.querySelector('#coop-setup.open'), 20000, 'the panel closes');
        await waitFor(a, (id) => Coop.others().some((p) => p.bot === 1 && p.st === 'map' && p.id !== id), 90000, 'the partner comes back', idBefore);
        await sleep(3000);
        await a.keyboard.down('Tab');
        const soul = await waitFor(a, () => /Crow Mauler soul/.test(document.getElementById('coop-sheets').textContent), 8000, 'the soul back with the partner').then(() => true, () => false);
        await a.keyboard.up('Tab');
        const back = await a.evaluate(() => { const p = Coop.others().find((x) => x.bot === 1); return { name: p.name, bots: Coop.others().filter((x) => x.bot).length }; });
        check('a mind saved with a partner in sends that partner out and brings the same one back, what it holds too', back.name === 'Ragnvaldr' && back.bots === 1 && soul, JSON.stringify(Object.assign(back, { soul })));
        await press(a, 'F8');
        await waitFor(a, () => !Coop.others().some((p) => p.bot), 20000, 'the partner leaves');
    } catch (e) {
        console.error(e);
        check('test ran to the end', false);
    }
    const code = check.finish([a].filter(Boolean));
    await browser.close();
    server.kill();
    service.close();
    try { fs.unlinkSync(process.env.FH_MIND_FILE); } catch (e) { /* gone */ }
    process.exit(code);
})();
