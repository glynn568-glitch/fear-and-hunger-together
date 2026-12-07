// The AI partner with no model at all (no subscription, no key): it still
// takes orders from plain words and answers them, says what it needs, and in
// a fight heals a partner close to death before it attacks.
const { startServer, launch, openPlayer, waitFor, sleep } = require('./lib');
const { checker } = require('./common');
const install = require('./helpers');
const installBot = require('../tools/bot-page');

// Keep a bear trap on its armed page. Its parallel compares its own tile to other
// characters and would set self switch A again; holding it leaves the graphic up.
function holdTraps(ids) {
    if (!Game_Event.prototype._trapHoldInstalled) {
        const orig = Game_Event.prototype.updateParallel;
        Game_Event.prototype.updateParallel = function () {
            if (this._trapHeld) return;
            orig.call(this);
        };
        Game_Event.prototype._trapHoldInstalled = true;
    }
    let pick = null;
    const armedPage = (ev) => {
        const page = ev && ev.page();
        const graphic = (page && page.image && page.image.characterName) || '';
        const cond = (page && page.conditions) || {};
        const ok = !!(page && ev && !ev._erased && /beartrap/i.test(graphic) && !(cond.selfSwitchValid && cond.selfSwitchCh === 'A') && (page.list || []).some((cmd) => cmd && cmd.code));
        return { ok, graphic, page: ev ? ev._pageIndex : -1 };
    };
    for (const id of ids) {
        const ev = $gameMap.event(id);
        if (!ev) continue;
        ev._erased = false;
        $gameSelfSwitches.setValue([$gameMap.mapId(), id, 'A'], false);
        ev.refresh();
        ev._trapHeld = true;
        ev._interpreter = null;
        const state = armedPage(ev);
        if (!pick || (state.ok && !pick.ok)) pick = state;
    }
    return pick ? { graphic: pick.graphic, armed: pick.ok, page: pick.page } : { graphic: '', armed: false, page: -1 };
}

// Tiles where this page's follower actually walks, traps counted as floor.
// Same order as Nav.search: careful first, then not; stop on the leader or beside them.

(async () => {
    const check = checker();
    const port = 8467;
    const server = await startServer(port);
    const logs = [];
    server.stdout.on('data', (d) => logs.push(String(d)));
    const browser = await launch();
    let a, bot;
    const said = (page, re) => page.evaluate((src) => [...document.querySelectorAll('#coop-chat .line')].some((l) => new RegExp(src).test(l.textContent)), re.source);
    try {
        a = await openPlayer(browser, `http://localhost:${port}/?name=Ann`, 'Ann');
        bot = await openPlayer(browser, `http://localhost:${port}/?name=Claude`, 'bot');
        for (const p of [a, bot]) await waitFor(p, () => window.SceneManager && SceneManager._scene instanceof Scene_Title && window.Coop && Coop.connected, 90000, 'title + connection');
        await a.evaluate(install);
        // What tools/bot.js hands the page when there is no model: every question answered with nothing.
        await bot.exposeFunction('fhBrainCharacter', () => {});
        await bot.exposeFunction('fhBrain', async () => null);
        await bot.evaluate(installBot, { character: 'knight', follow: '' });

        await a.evaluate(() => T.quickStart(1, 27, 67));
        await waitFor(a, () => T.onMap(), 60000, 'Ann on the map');
        await a.evaluate(() => { T.settle(); T.begin(); });
        await waitFor(a, () => Coop.world.live, 10000, 'Ann live');
        await waitFor(bot, () => BOT.status().character === 'knight' && SceneManager._scene instanceof Scene_Map && Coop.world.live, 60000, 'the bot joins as the knight');
        for (const p of [a, bot]) await p.evaluate(() => { for (const ev of $gameMap.events()) if (/guard|enemy|chaser/i.test(ev.event().name)) ev.erase(); });
        await sleep(1500);

        // Troop 91 is iron bars (enemy 224): an object, and it does not resist bleed. The scimitar's on-hit does.
        const bleed = await a.evaluate(() => {
            const actor = $gameParty.leader();
            const weapon = $dataWeapons[44];
            const slot = actor.equipSlots().indexOf(weapon.etypeId);
            if (slot < 0) return { err: 'no weapon slot' };
            const equip = actor._equips[slot];
            const prev = equip.object();
            const rnd = Math.random;
            let foeId = 0;
            for (let i = 1; i < $dataEnemies.length; i++) {
                const e = $dataEnemies[i];
                if (!e || !(e.actions && e.actions.length)) continue;
                if ((e.traits || []).some((t) => t.code === 14 && t.dataId === 29 && t.value >= 1)) continue;
                foeId = i;
                break;
            }
            equip.setObject(weapon);
            try {
                Math.random = function () { return 0; };
                const action = new Game_Action(actor);
                action.setAttack();
                const effect = { value1: 1, value2: 0 };
                $gameTroop.setup(91);
                const door = $gameTroop.members()[0];
                door.clearResult();
                action.itemEffectAddAttackState(door, effect);
                const foe = new Game_Enemy(foeId, 0, 0);
                foe.clearResult();
                action.itemEffectAddAttackState(foe, effect);
                return {
                    door: door.isStateAffected(29), doorAdded: door.result().addedStates.slice(),
                    enemyId: door.enemyId(), troop: $gameTroop._troopId, foe: foe.isStateAffected(29), foeId, attackStates: actor.attackStates().slice(),
                };
            } finally {
                Math.random = rnd;
                equip.setObject(prev);
                actor.refresh();
                if ($gameTroop.clear) $gameTroop.clear();
            }
        });
        check('a scimitar does not bleed an iron-bars door, and still bleeds a foe',
            bleed.door === false && bleed.doorAdded && bleed.doorAdded.indexOf(29) < 0 && bleed.foe === true && bleed.troop === 91 && bleed.enemyId === 224,
            JSON.stringify(bleed));

        //--- orders in plain words ----------------------------------------------
        await a.evaluate(() => Coop.say('Wait here!'));
        await waitFor(bot, () => BOT.mode === 'wait', 10000, 'the bot takes the wait order');
        await sleep(800);
        check('told to wait, it waits and says so', await said(a, /Claude: Waiting here\./));
        let noted = false;
        for (let i = 0; i < 16 && !noted; i++) {
            noted = /note Claude: heard Ann: "Wait here!" -> wait/.test(logs.join(''));
            if (!noted) await sleep(500);
        }
        await bot.evaluate(() => { const me = $gameParty.leader(); me.setHp(Math.max(1, me.hp - 1)); });
        let hurt = false;
        for (let i = 0; i < 20 && !hurt; i++) { await sleep(200); hurt = await bot.evaluate(() => BOT.mode === 'follow'); }
        await a.evaluate(() => Coop.say('Wait here!'));
        await waitFor(bot, () => BOT.mode === 'wait', 8000, 'waiting again');
        const left = await bot.evaluate(async () => {
            const ann = Coop.others().find((p) => !p.bot);
            const m = ann.m;
            // Not m + 1. That is map 2, the character-creation map: the bot
            // chases a partner off the map, and map 2's EV001 is an autorun
            // (35 commands, no switch) that leaves the bot stuck. A map the
            // game does not have still counts as "left", and the transfer
            // stays shut (fixes.js).
            const gone = 9999;
            let mode = BOT.mode;
            for (let i = 0; i < 25 && mode === 'wait'; i++) {
                ann.m = gone;
                await new Promise((r) => setTimeout(r, 200));
                mode = BOT.mode;
            }
            BOT.errand = null;
            ann.m = m;
            return mode;
        });
        check('a wait ends when it is hurt or the one who said it leaves the map, and the line is in the host log', noted && hurt && left === 'follow', 'noted ' + noted + ' hurt ' + hurt + ' mode ' + left);
        await a.evaluate(() => { $gamePlayer.locate(27, 61); });
        await a.evaluate(() => Coop.say('ok come with me'));
        await waitFor(bot, () => BOT.mode === 'follow', 10000, 'the bot takes the follow order');
        await waitFor(bot, () => Math.abs($gamePlayer.y - 61) <= 3, 15000, 'the bot walks after Ann');
        check('told to come, it follows', await said(a, /Claude: Coming\./));
        await a.evaluate(() => Coop.say('how are you holding up'));
        await sleep(1500);
        check('asked how it is, it says its health and hunger', await said(a, /Claude: \d+ of \d+, /));
        await a.evaluate(() => Coop.say('hand me your torch'));
        await waitFor(a, () => $gameParty.numItems($dataItems[5]) === 1, 20000, 'Ann receives the torch');
        check('asked for its torch, it walks over and hands it across', await bot.evaluate(() => $gameParty.numItems($dataItems[5]) === 0));
        const before = await bot.evaluate(() => BOT.lines.length);
        await a.evaluate(() => Coop.say('lovely weather'));
        await sleep(1500);
        check('small talk it cannot read gets no answer and changes nothing', (await bot.evaluate(() => BOT.lines.length)) === before && (await bot.evaluate(() => BOT.mode)) === 'follow');

        // Lines that read like an order and are not (review 10/22): no order, or the right one.
        const lines = {
            'you can go first': null, 'I need to go home soon': null, 'go home': 'leave',
            'stay close': 'follow', 'stay with me': 'follow', 'stay here': 'wait', "don't wait": null, "don't follow me": null,
            "I'll give you a herb": null, 'give me a second': null, "it's quiet in here": null, 'be quiet': 'quiet',
            'search the room with me': null, 'go look around': 'explore', 'stop': 'wait', 'keep going': null,
            // Grok's (10/22)
            "how come you're still back there": null, "I can't wait to get out": null, "there's a scout ahead": null,
            "I'll use a herb on you once I'm there": null, 'wait in line': 'wait', 'bear with me': null, 'come on': null,
            "it's no use": null, 'give me a herb': 'say', 'come here': 'follow',
            // The speaker is the one waiting. "you should wait" is still an order.
            'i think i have to wait for u to go to the main menu': null, 'i have to wait': null, "i'm gonna wait": null, "i'll wait for u": null,
            'i think you should wait': 'wait',
        };
        const got = await bot.evaluate((ls) => Object.keys(ls).map((l) => { const r = BOT.plainReply(l); return [l, r ? r.order || (r.give ? 'give' : r.say ? 'say' : '') : null]; }), lines);
        const wrong = got.filter(([l, o]) => (o || null) !== lines[l]);
        check('lines that only sound like orders are not taken as orders', !wrong.length, JSON.stringify(wrong));
        // The model says "wait" anyway. A bare yea, and a line about the speaker waiting, must not become one.
        const mis = await bot.evaluate(async () => {
            const ann = Coop.others().find((p) => !p.bot);
            const brain = window.fhBrain;
            const prev = { mode: BOT.mode, with: BOT.with, quiet: BOT.quiet };
            const waitThink = async () => { for (let i = 0; i < 30 && BOT.thinking; i++) await new Promise((r) => setTimeout(r, 50)); await new Promise((r) => setTimeout(r, 50)); };
            window.fhBrain = async (kind) => (kind === 'chat' ? { say: 'Holding here.', order: 'wait' } : null);
            try {
                BOT.mode = 'follow';
                BOT.askedYou = null;
                BOT.waitFor = null;
                const before = BOT.lines.length;
                Coop.emit('heard', { from: ann.id, name: 'Ann', text: 'i think i have to wait for u to go to the main menu' });
                await waitThink();
                const speaker = { mode: BOT.mode, said: BOT.lines.slice(before) };
                BOT.mode = 'follow';
                Coop.emit('heard', { from: ann.id, name: 'Ann', text: 'yea' });
                await waitThink();
                const yea = { mode: BOT.mode, said: BOT.lines.slice(before) };
                Coop.peers.set(4242, { id: 4242, name: 'Enki', an: 'Enki', st: 'map', m: $gameMap.mapId(), x: 2, y: 2, bot: 0, hp: 100, mhp: 100 });
                let calls = 0;
                window.fhBrain = async (kind) => { if (kind === 'chat') calls++; return { say: "I'll press it.", order: 'wait' }; };
                BOT.mode = 'follow';
                const linesAt = BOT.lines.length;
                Coop.emit('heard', { from: 4242, name: 'Enki', text: 'you must press it to continue' });
                await waitThink();
                const cold = { calls, mode: BOT.mode, said: BOT.lines.length - linesAt };
                // Right after it answered Enki: a line without its name is still not for it.
                calls = 0;
                BOT.lastSpokeAt = Date.now();
                BOT.mode = 'follow';
                Coop.emit('heard', { from: 4242, name: 'Enki', text: 'you, grab that' });
                await waitThink();
                const warm = { calls, mode: BOT.mode };
                // Its name at the end of the line is its name.
                calls = 0;
                Coop.emit('heard', { from: 4242, name: 'Enki', text: 'ok stop yapping so much claude' });
                await waitThink();
                const named = { calls };
                // Someone at the title is still a person here: 11/03, Enki's join failed and he
                // showed at the title, so it took every line from either of them as its own.
                calls = 0;
                Coop.peers.get(4242).st = 'title';
                Coop.emit('heard', { from: ann.id, name: 'Ann', text: 'bro' });
                await waitThink();
                const titled = { calls };
                Coop.peers.get(4242).st = 'map';
                // It answers Ann with a question: Ann's unnamed answer is for it, Enki's is not.
                calls = 0;
                window.fhBrain = async (kind) => { if (kind === 'chat') calls++; return { say: 'Which herb, Ann?' }; };
                Coop.emit('heard', { from: ann.id, name: 'Ann', text: "D'arce, look at this" });
                await waitThink();
                const askedAnn = !!(BOT.askedYou && BOT.askedYou.id === ann.id);
                calls = 0;
                Coop.emit('heard', { from: 4242, name: 'Enki', text: 'yes' });
                await waitThink();
                const enkiYes = calls;
                Coop.emit('heard', { from: ann.id, name: 'Ann', text: 'the red one' });
                await waitThink();
                const annAnswer = calls - enkiYes;
                BOT.askedYou = null;
                window.fhBrain = async (kind) => { if (kind === 'chat') calls++; return { say: "I'll press it.", order: 'wait' }; };
                // Its own question, then a yes: what it said it would do goes through.
                window.fhBrain = async () => ({ say: 'Going.', order: 'explore' });
                BOT.mode = 'follow';
                BOT.askedYou = { id: 4242, until: Date.now() + 5000 };
                Coop.emit('heard', { from: 4242, name: 'Enki', text: 'yes' });
                await waitThink();
                const answered = BOT.mode;
                BOT.askedYou = null;
                return { speaker, yea, cold, warm, named, titled, answered, asked: { askedAnn, enkiYes, annAnswer } };
            } finally {
                window.fhBrain = brain;
                Coop.peers.delete(4242);
                BOT.mode = 'follow';
                BOT.with = ann ? ann.id : prev.with;
                BOT.waitFor = null;
                BOT.quiet = prev.quiet;
                BOT.askedYou = null;
                if (BOT.aside) BOT.aside.splice(0);
            }
        });
        check('a line about the speaker waiting, or a bare yea, is not taken as wait even when the model says so',
            mis.speaker.mode === 'follow' && mis.speaker.said.length === 0 && mis.yea.mode === 'follow' && mis.yea.said.length === 0,
            JSON.stringify({ speaker: mis.speaker, yea: mis.yea }));
        check('a yes to its own question goes through with what it said', mis.answered === 'explore', String(mis.answered));
        check('a question it puts to Ann opens only Ann\'s answer to it, not Enki\'s',
            mis.asked.askedAnn && mis.asked.enkiYes === 0 && mis.asked.annAnswer === 1, JSON.stringify(mis.asked));
        check('with two people only its name is for it: not "you", not the line after it spoke, not with one at the title; the name at the end is',
            mis.cold.calls === 0 && mis.cold.mode === 'follow' && mis.cold.said === 0 && mis.warm.calls === 0 && mis.titled.calls === 0 && mis.named.calls === 1,
            JSON.stringify({ cold: mis.cold, warm: mis.warm, titled: mis.titled, named: mis.named }));
        const followed = await bot.evaluate(async () => {
            const ann = Coop.others().find((p) => !p.bot);
            Coop.peers.set(4242, { id: 4242, name: 'Enki', st: 'map', m: $gameMap.mapId(), x: $gamePlayer.x, y: $gamePlayer.y, bot: 0, hp: 100, mhp: 100, an: 'Enki' });
            Coop.emit('heard', { from: 4242, name: 'Enki', text: 'Claude, follow me' });
            for (let i = 0; i < 20 && BOT.with !== 4242; i++) await new Promise((r) => setTimeout(r, 100));
            const afterFollow = BOT.said;
            const withId = BOT.with;
            Coop.emit('heard', { from: 4242, name: 'Enki', text: 'Claude, join my party' });
            for (let i = 0; i < 20 && Coop.partyLeader !== 4242; i++) await new Promise((r) => setTimeout(r, 100));
            const leader = Coop.partyLeader;
            Coop.leaveParty();
            Coop.peers.delete(4242);
            BOT.with = ann ? ann.id : 0;
            BOT.mode = 'follow';
            BOT.waitFor = null;
            return { afterFollow, withId, leader };
        });
        check('follow and party orders stick to the one who said them', followed.withId === 4242 && /Enki/.test(followed.afterFollow) && followed.leader === 4242, JSON.stringify(followed));

        // A grab the troop forces at the end of this turn (brief.grab) means guard now. Its line in the log
        // ("The monster takes a step closer...") shows only as it lands: guarding after it wastes the turn.
        const guardPicks = await bot.evaluate(() => {
            const base = { allies: [{ i: 0, hp: 100, mhp: 100, how: 'unhurt' }], items: [], enemies: [{ i: 0, name: 'Guard [torso]', how: 'unhurt', hit: 95, strikes: true, blows: 2 }] };
            const windup = 'The monster takes a step closer...';
            return [BOT.plainPick(Object.assign({}, base, { log: [], grab: windup })).do,
                BOT.plainPick(Object.assign({}, base, { log: [windup, 'Guard'], grab: '' })).do];
        });
        check('it guards in the turn a grab comes, not after its line shows', guardPicks.join() === 'guard,attack', guardPicks.join());
        // One player's guard makes a grab miss for everyone: with Ann already guarding this turn, it attacks.
        const covered = await bot.evaluate(() => {
            const base = { turn: 1, you: "D'arce", attack: { weapon: 'Sword' }, skills: [], items: [], log: [], allies: [{ i: 0, name: 'Ann', how: 'unhurt', hp: 100, mhp: 100, states: [] }], enemies: [{ i: 0, name: 'Priest [torso]', how: 'unhurt', states: [], hit: 95, strikes: false, ends: true, blows: 8 }] };
            BOT.chantSaid = false;
            const before = BOT.lines.length;
            const grab = Object.assign({}, base, { grab: 'The monster takes a step closer...', guarded: 'Ann' });
            const chant = Object.assign({}, base, { grab: 'Priest chants something...', guarded: 'Ann' });
            const out = { grab: BOT.plainPick(grab).do, chant: BOT.plainPick(chant).do, text: BOT.briefText(grab), said: BOT.lines.slice(before).length };
            BOT.chantSaid = false;
            return out;
        });
        check('with Ann already guarding in that turn, it attacks instead, and the brief says why',
            covered.grab === 'attack' && covered.chant === 'attack' && covered.said === 0 && /Ann is guarding, which makes it miss for everyone/.test(covered.text) && !/Wind-up/.test(covered.text), JSON.stringify(covered));
        // Priests, from the data: torso is the kill; the lantern wave does nothing guard
        // must answer; one "Priest chants something..." means the next turn is the lethal chant.
        const priests = await bot.evaluate(() => {
            const enemies = [
                { i: 0, name: 'Priest [torso]', how: 'unhurt', states: [], hit: 95, strikes: false, ends: true, blows: 8 },
                { i: 1, name: 'Priest [right arm]', how: 'unhurt', states: [], hit: 95, strikes: true, blows: 1 },
                { i: 2, name: 'Priest [head]', how: 'unhurt', states: [], hit: 80, strikes: false, blows: 1 },
            ];
            const base = { turn: 1, you: "D'arce", attack: { weapon: 'Sword' }, skills: [], items: [], allies: [{ i: 0, name: 'Ann', how: 'unhurt', hp: 100, mhp: 100, states: [] }], enemies };
            BOT.fightOrder = null;
            BOT.chantSaid = false;
            const torso = BOT.plainPick(Object.assign({ grab: '', log: [] }, base));
            const wave = BOT.plainPick(Object.assign({ grab: '', log: ['Priest waves his lantern...'] }, base));
            const forced = Object.assign({ grab: 'The monster takes a step closer...', log: [] }, base);
            const windup = { pick: BOT.plainPick(forced).do, text: /Wind-up: "The monster takes a step closer\.\.\." comes this turn/.test(BOT.briefText(forced)), idle: /Wind-up/.test(BOT.briefText(Object.assign({}, base, { grab: '', log: ['The yellow mage forms magical hand signs...'] }))) };
            // A chant already in the log is not the one coming (Priest3's chant asks nothing of a guard).
            const pastChant = BOT.plainPick(Object.assign({ grab: '', log: ['Priest chants something...'] }, base));
            const chantBrief = Object.assign({ grab: 'Priest chants something...', log: [] }, base);
            const before = BOT.lines.length;
            const text = BOT.briefText(chantBrief);
            const chant = BOT.plainPick(chantBrief);
            BOT.plainPick(chantBrief);
            const said = BOT.lines.slice(before);
            const chat = [...document.querySelectorAll('#coop-chat .line')].filter((l) => /Guard now, the chant!/.test(l.textContent)).length;
            return { torso, wave, windup, pastChant, chant, said, chat, line: (text.match(/The chant comes this turn: guard now or it can kill the whole party\./) || [''])[0] };
        });
        check('vs a priest, with no order, it goes for the torso', priests.torso.do === 'attack' && priests.torso.target === 0, JSON.stringify(priests.torso));
        check('a lantern wave is not a wind-up', priests.wave.do !== 'guard', JSON.stringify(priests.wave));
        check('a grab coming is a wind-up: it guards and the brief names it; filler gets no such line',
            priests.windup.pick === 'guard' && priests.windup.text && !priests.windup.idle, JSON.stringify(priests.windup));
        check('in the turn the chant comes it guards, the brief says so, and it says so in chat once; a chant already shown is not that turn',
            priests.chant.do === 'guard' && priests.pastChant.do === 'attack' && priests.line.length > 0 && priests.said.length === 1 && /Guard now, the chant!/.test(priests.said[0]) && priests.chat === 1,
            JSON.stringify({ chant: priests.chant, pastChant: priests.pastChant, said: priests.said, chat: priests.chat, line: priests.line }));
        // Enemies Grok named from the data: the part to cut is the one that takes fewest blows among
        // those that strike or kill (blows = hits needed / chance to hit).
        const bosses = await bot.evaluate(() => {
            const pick = (enemies) => { const b = { allies: [], items: [], grab: '', log: [], enemies: enemies.map((e, i) => Object.assign({ i, how: 'unhurt' }, e)) }; return b.enemies[BOT.plainPick(b).target].name; };
            return {
                // Moonless: only the head howls (44% to hit); the torso is 1400 HP.
                moonless: pick([{ name: 'Moonless [torso]', strikes: false, blows: 3 / 0.95 }, { name: 'Moonless [head]', strikes: true, blows: 1 / 0.44 }, { name: 'Moonless [paw]', strikes: false, blows: 1 }]),
                // Old guardian: a harmless 2400 HP head, arms that throw boulders.
                guardian: pick([{ name: 'Old guardian [head]', strikes: false, blows: 4 / 0.92 }, { name: 'Old guardian [left arm]', strikes: true, blows: 3 / 0.95 }]),
                // A body with no parts.
                rat: pick([{ name: 'Rat', strikes: true, blows: 1 }]),
            };
        });
        check('Moonless: the head that howls; Old guardian: the arms that throw; a rat: the rat', bosses.moonless === 'Moonless [head]' && bosses.guardian === 'Old guardian [left arm]' && bosses.rat === 'Rat', JSON.stringify(bosses));
        const jamAndHead = await bot.evaluate(() => {
            const mk = (enemies) => ({ turn: 1, you: "D'arce", attack: { weapon: 'Sword' }, skills: [], allies: [], items: [], grab: '', log: [], enemies: enemies.map((e, i) => Object.assign({ i, how: 'unhurt', hit: 95, states: [] }, e)) });
            const phaseA = mk([
                { name: 'Wheel [2nd]', jam: 'hit', blows: 1 / 0.95 },
                { name: 'Wheel [3rd]', jam: 'hit', blows: 1 / 0.95 },
                { name: 'Wheel [1st]', ends: true, blows: 30 / 0.14 },
            ]);
            const phaseB = mk([
                { name: 'Wheel [2nd]', jam: 'skip', blows: 100 / 0.95 },
                { name: 'Wheel [3rd]', jam: 'hit', blows: 1 / 0.95 },
                { name: 'Wheel [1st]', ends: true, blows: 30 / 0.14 },
            ]);
            const phaseC = mk([
                { name: 'Wheel [2nd]', jam: 'skip', blows: 1 / 0.95 },
                { name: 'Wheel [3rd]', jam: 'skip', blows: 1 / 0.95 },
                { name: 'Wheel [1st]', ends: true, blows: 2 / 0.95 },
            ]);
            const nameless = mk([
                { name: 'Nameless [torso]', ends: true, blows: 7 / 0.95 },
                { name: 'Nameless [head]', ends: true, blows: 4 / 0.95 },
            ]);
            return {
                pickA: BOT.plainPick(phaseA).target,
                pickB: BOT.plainPick(phaseB).target,
                pickC: BOT.plainPick(phaseC).target,
                textB: BOT.briefText(phaseB),
                nameless: BOT.plainPick(nameless).target,
            };
        });
        check('AI jams unjammed parts, avoids already-jammed ones, hits exposed ends target, and picks low-evasion head over torso',
            jamAndHead.pickA === 0 && jamAndHead.pickB === 1 && jamAndHead.pickC === 2 && jamAndHead.nameless === 1
            && /one hit jams it/.test(jamAndHead.textB) && /already jammed: do not hit/.test(jamAndHead.textB),
            JSON.stringify(jamAndHead));
        const outOfReach = await bot.evaluate(async () => {
            const brain = window.fhBrain;
            const order = BOT.fightOrder;
            const ms = BOT.fightMs.slice();
            const mk = (enemies) => ({ turn: 1, you: "D'arce", attack: { weapon: 'Sword' }, skills: [], allies: [{ i: 0, name: 'Ann', how: 'unhurt', hp: 100, mhp: 100, states: [] }], items: [], grab: '', log: [], enemies: enemies.map((e, i) => Object.assign({ i, how: 'unhurt', states: [] }, e)) });
            const far = mk([{ name: 'Far foe', hit: 0, strikes: false, ends: true, blows: 40 }]);
            const mixed = mk([
                { name: 'High dodge [head]', hit: 0, strikes: false, ends: true, blows: 2 },
                { name: 'High dodge [torso]', hit: 95, strikes: false, ends: true, blows: 6 },
            ]);
            const gnomeZero = mk([{ name: 'Far gnome', hit: 0, strikes: true, inflicts: ['Bleeding'], blows: 20 }]);
            try {
                BOT.fightOrder = null;
                BOT.fightMs = [];
                window.fhBrain = async () => ({ do: 'guard' });
                const zeroModel = await BOT.decide(gnomeZero);
                return {
                    farPick: BOT.plainPick(far),
                    farText: BOT.briefText(far),
                    mixedPick: BOT.plainPick(mixed),
                    zeroModel,
                };
            } finally {
                window.fhBrain = brain;
                BOT.fightOrder = order;
                BOT.fightMs = ms;
            }
        });
        check('AI guards when every enemy is out of reach (0% hit), hits reachable parts, and does not overrule guard at 0% hit',
            outOfReach.farPick.do === 'guard' && /out of weapon reach/.test(outOfReach.farText)
            && outOfReach.mixedPick.do === 'attack' && outOfReach.mixedPick.target === 1
            && outOfReach.zeroModel.do === 'guard',
            JSON.stringify(outOfReach));
        // Grok Build took 9-25 s a fight turn (10/23): a model that slow plays its fights by the same rules, at once.
        const slow = await bot.evaluate(async () => {
            const brief = { turn: 1, you: 'D\'arce', attack: { weapon: 'Sword' }, skills: [], items: [], grab: '', log: [],
                allies: [{ i: 0, name: 'Ann', how: 'unhurt', hp: 100, mhp: 100, states: [] }],
                enemies: [{ i: 0, name: 'Guard [left arm]', how: 'unhurt', states: [], hit: 90, strikes: true, blows: 1 }, { i: 1, name: 'Guard [torso]', how: 'unhurt', states: [], hit: 95, ends: true, blows: 2 }] };
            BOT.fightMs = [3000, 2500];
            const quickIsSlow = BOT.slowFights();
            BOT.fightMs = [19000, 3000]; // one slow turn (a cold start) is not a slow model
            const oneSlowIsSlow = BOT.slowFights();
            BOT.fightMs = [21000, 9500, 3000];
            const slowIsSlow = BOT.slowFights();
            const t0 = Date.now();
            const pick = await BOT.decide(brief);
            const ms = Date.now() - t0;
            const last = BOT.picks[BOT.picks.length - 1];
            BOT.talked(1200);
            BOT.talked(900);
            const backAfterQuickTalk = !BOT.slowFights();
            BOT.fightMs = [];
            return { quickIsSlow, oneSlowIsSlow, slowIsSlow, ms, pick, slowFlag: last.slow, backAfterQuickTalk };
        });
        check('a model slower than 8 s a fight turn hands its fights to the rules of thumb at once; a quick one keeps them',
            !slow.quickIsSlow && !slow.oneSlowIsSlow && slow.slowIsSlow && slow.backAfterQuickTalk && slow.ms < 500 && slow.slowFlag && slow.pick.target === 0, JSON.stringify(slow));
        const ordered = await bot.evaluate(async () => {
            const ann = Coop.others().find((p) => !p.bot);
            const was = Coop.battle;
            Coop.battle = { role: 'guest' };
            BOT.fightOrder = null;
            try {
                Coop.emit('heard', { from: ann.id, name: 'Ann', text: 'take the head' });
                for (let i = 0; i < 20 && !(BOT.fightOrder && BOT.fightOrder.kind === 'attack'); i++) await new Promise((r) => setTimeout(r, 100));
                const brief = { turn: 1, you: 'D\'arce', attack: { weapon: 'Sword' }, skills: [], grab: '', log: [], allies: [{ i: 0, name: 'Ann', how: 'hurt', hp: 80, mhp: 100, states: [] }], items: [],
                    enemies: [{ i: 0, name: 'Guard [left arm]', how: 'unhurt', states: [], hit: 90, strikes: true, blows: 1 }, { i: 1, name: 'Guard [head]', how: 'unhurt', states: [], hit: 40, strikes: false, blows: 4 }] };
                const head = { pick: BOT.plainPick(brief), text: BOT.briefText ? BOT.briefText(brief) : '' };
                Coop.emit('heard', { from: ann.id, name: 'Ann', text: 'guard' });
                for (let i = 0; i < 20 && !(BOT.fightOrder && BOT.fightOrder.kind === 'guard'); i++) await new Promise((r) => setTimeout(r, 100));
                const guard = BOT.plainPick({ grab: '', log: [], allies: [{ i: 0, hp: 100, mhp: 100, how: 'unhurt' }], items: [], enemies: [{ i: 0, name: 'Rat', how: 'unhurt', strikes: true, blows: 1 }] });
                return { head, guard };
            } finally {
                Coop.battle = was;
                BOT.fightOrder = null;
            }
        });
        check('a fight order from chat is kept, said in the brief, and the fallback obeys it',
            ordered.head.pick.do === 'attack' && ordered.head.pick.target === 1 && /told you:/.test(ordered.head.text) && /head/.test(ordered.head.text) && ordered.guard.do === 'guard',
            JSON.stringify({ pick: ordered.head.pick, guard: ordered.guard, line: (ordered.head.text.match(/told you:[^\n]*/ ) || [''])[0] }));

        // A fight order sticks only while this body is in the fight. An item or a skill is one turn.
        const spent = await bot.evaluate(async () => {
            const ann = Coop.others().find((p) => !p.bot);
            const was = Coop.battle;
            const brain = window.fhBrain;
            const ms = BOT.fightMs.slice();
            const settle = async (pred) => { for (let i = 0; i < 20 && !pred(); i++) await new Promise((r) => setTimeout(r, 100)); };
            const rat = {
                turn: 1, you: "D'arce", attack: { weapon: 'Sword' }, skills: [],
                items: [{ id: 132, name: 'Red herb', count: 1 }],
                grab: '', log: [],
                allies: [{ i: 0, name: 'Ann', how: 'unhurt', hp: 100, mhp: 100, states: [] }],
                enemies: [{ i: 0, name: 'Rat', how: 'unhurt', states: [], hit: 95, strikes: true, ends: false, blows: 1 }],
            };
            const headBrief = {
                turn: 1, you: "D'arce", attack: { weapon: 'Sword' }, skills: [], items: [],
                grab: '', log: [],
                allies: [{ i: 0, name: 'Ann', how: 'unhurt', hp: 100, mhp: 100, states: [] }],
                enemies: [
                    { i: 0, name: 'Guard [left arm]', how: 'unhurt', states: [], hit: 90, strikes: true, blows: 1 },
                    { i: 1, name: 'Guard [head]', how: 'unhurt', states: [], hit: 40, strikes: false, blows: 4 },
                ],
            };
            Coop.battle = null;
            BOT.fightOrder = null;
            BOT.fightMs = [];
            try {
                Coop.emit('heard', { from: ann.id, name: 'Ann', text: 'use red herb' });
                await settle(() => BOT.fightOrder && BOT.fightOrder.kind === 'item');
                const mapHerb = BOT.fightOrder && BOT.fightOrder.kind;
                Coop.emit('heard', { from: ann.id, name: 'Ann', text: 'guard' });
                await settle(() => BOT.fightOrder && BOT.fightOrder.kind === 'guard');
                const mapGuard = BOT.fightOrder && BOT.fightOrder.kind;
                const mapPick = BOT.plainPick(rat);
                Coop.battle = { role: 'guest' };
                BOT.fightOrder = null;
                Coop.emit('heard', { from: ann.id, name: 'Ann', text: 'take the head' });
                await settle(() => BOT.fightOrder && BOT.fightOrder.kind === 'attack');
                const head1 = BOT.plainPick(headBrief);
                const head2 = BOT.plainPick(headBrief);
                const headKept = BOT.fightOrder && BOT.fightOrder.kind;
                Coop.emit('heard', { from: ann.id, name: 'Ann', text: 'guard' });
                await settle(() => BOT.fightOrder && BOT.fightOrder.kind === 'guard');
                const guard1 = BOT.plainPick(rat);
                const guard2 = BOT.plainPick(rat);
                const guardKept = BOT.fightOrder && BOT.fightOrder.kind;
                Coop.emit('heard', { from: ann.id, name: 'Ann', text: 'use red herb' });
                await settle(() => BOT.fightOrder && BOT.fightOrder.kind === 'item');
                const herb1 = BOT.plainPick(rat);
                const herbLeft = BOT.fightOrder && BOT.fightOrder.kind;
                const herbText = BOT.briefText(rat);
                const herb2 = BOT.plainPick(rat);
                BOT.fightOrder = { kind: 'skill', what: 'fast attack', by: 'Ann' };
                const skillBrief = Object.assign({}, rat, { items: [], skills: [{ id: 66, name: 'Fast attack', usable: true }] });
                const skill1 = BOT.plainPick(skillBrief);
                const skillLeft = BOT.fightOrder && BOT.fightOrder.kind;
                const skill2 = BOT.plainPick(skillBrief);
                BOT.fightOrder = { kind: 'item', what: 'red herb', by: 'Ann' };
                window.fhBrain = async () => ({ do: 'item', id: 132, target: 0 });
                const model1 = await BOT.decide(rat);
                const model1FromModel = !!(BOT.picks[BOT.picks.length - 1] && BOT.picks[BOT.picks.length - 1].model);
                const modelLeft = BOT.fightOrder && BOT.fightOrder.kind;
                window.fhBrain = async () => null;
                const model2 = await BOT.decide(rat);
                // Gnomes: a guard the model picks on its own is overruled; called for by a grab coming, it stands.
                BOT.fightOrder = null;
                const gnomes = Object.assign({}, rat, { grab: '', log: [], enemies: [0, 1, 2].map((i) => ({ i, name: 'Cavegnome', how: i ? 'unhurt' : 'hurt', states: [], hit: 95, strikes: true, inflicts: ['Bleeding', 'Infection arm', 'Infection leg'], blows: i ? 3 : 1 })) });
                window.fhBrain = async () => ({ do: 'guard' });
                const gnome1 = await BOT.decide(gnomes);
                const gnome1Overruled = !!BOT.picks[BOT.picks.length - 1].overruled;
                const gnomeTold = /Cavegnome .*even through a guard/.test(BOT.briefText(gnomes));
                const gnome2 = await BOT.decide(Object.assign({}, gnomes, { grab: 'The monster takes a step closer...' }));
                return { mapHerb, mapGuard, mapPick, head1, head2, headKept, guard1, guard2, guardKept, herb1, herbLeft, herbTold: /told you:/.test(herbText), herb2, skill1, skillLeft, skill2, model1, model1FromModel, modelLeft, model2, gnome1, gnome1Overruled, gnomeTold, gnome2 };
            } finally {
                window.fhBrain = brain;
                Coop.battle = was;
                BOT.fightOrder = null;
                BOT.fightMs = ms;
            }
        });
        check('a fight order from the map is forgotten; an item or skill is used once; a guard or a part lasts the fight',
            !spent.mapHerb && !spent.mapGuard && spent.mapPick.do === 'attack' && spent.mapPick.target === 0
            && spent.head1.target === 1 && spent.head2.target === 1 && spent.headKept === 'attack'
            && spent.guard1.do === 'guard' && spent.guard2.do === 'guard' && spent.guardKept === 'guard'
            && spent.herb1.do === 'item' && spent.herb1.id === 132 && spent.herb1.target === 0 && !spent.herbLeft && !spent.herbTold && spent.herb2.do === 'attack'
            && spent.skill1.do === 'skill' && spent.skill1.id === 66 && spent.skill1.target === 0 && !spent.skillLeft && spent.skill2.do === 'attack'
            && spent.model1FromModel && spent.model1.do === 'item' && spent.model1.id === 132 && !spent.modelLeft && spent.model2.do === 'attack',
            JSON.stringify(spent));
        check('vs cavegnomes it is told their bites go through a guard; a guard it picks unasked becomes a blow on the weakest, a wind-up still gets one',
            spent.gnomeTold && spent.gnome1.do === 'attack' && spent.gnome1.target === 0 && spent.gnome1Overruled && spent.gnome2.do === 'guard',
            JSON.stringify({ gnome1: spent.gnome1, overruled: spent.gnome1Overruled, told: spent.gnomeTold, gnome2: spent.gnome2 }));

        const oneName = await bot.evaluate(() => {
            const ann = Coop.others().find((p) => !p.bot);
            Coop.peers.set(4242, { id: 4242, name: 'Enki', an: 'Enki', st: 'map', m: $gameMap.mapId(), x: 2, y: 2, bot: 0, hp: 100, mhp: 100 });
            try {
                return ['joining your party, Ann.', 'Ann, joining you, Ann.', 'following you, Claude.', 'Right behind you.', 'What about Enki?']
                    .map((s) => BOT.addressSay(ann, s));
            } finally { Coop.peers.delete(4242); }
        });
        check('a line names the one it answers once: no "Ann, ... , Ann", no echo of its own name',
            JSON.stringify(oneName) === JSON.stringify(['joining your party, Ann.', 'Ann, joining you.', 'Ann, following you.', 'Ann, right behind you.', 'Ann, what about Enki?']),
            JSON.stringify(oneName));
        const ruName = await bot.evaluate(() => {
            const enki = { id: 4242, name: 'Enki', an: 'Enki', st: 'map', m: $gameMap.mapId(), x: 2, y: 2, bot: 0, hp: 100, mhp: 100 };
            Coop.peers.set(4242, enki);
            const lang = BOT.language;
            BOT.language = 'Russian';
            try {
                return { plain: BOT.addressSay(enki, 'Хорошо, Энки'), both: BOT.addressSay(enki, 'Enki, Хорошо, Энки'), alone: BOT.addressSay(enki, 'Хорошо') };
            } finally { Coop.peers.delete(4242); BOT.language = lang; }
        });
        check('a Russian spelling of a name is the name, so it is not said twice',
            ruName.plain === 'Хорошо, Энки' && ruName.both === 'Enki, Хорошо.' && ruName.alone === 'Enki, Хорошо',
            JSON.stringify(ruName));
        const loot = await bot.evaluate(() => {
            const has = (list) => BOT.pageGives({ list: list.concat({ code: 0, indent: 0, parameters: [] }) });
            return {
                crate: has([{ code: 126, indent: 0, parameters: [15, 0, 0, 1] }]),
                soul: has([{ code: 126, indent: 1, parameters: [115, 1, 0, 1] }, { code: 126, indent: 1, parameters: [116, 0, 0, 1] }]),
            };
        });
        const started = await bot.evaluate(() => {
            const ev = $gameMap.events().find((e) => e.page() && !e.isStarting());
            const key = $gameMap.mapId() + ':' + ev.eventId();
            BOT.visited.delete(key);
            BOT.pressing = key;
            ev.start();
            $gameMap._interpreter.clear();
            ev._starting = false;
            if (ev.unlock) ev.unlock();
            return { visited: BOT.visited.has(key), cleared: BOT.pressing === '' };
        });
        const cured = await bot.evaluate(async () => {
            const me = $gameParty.leader();
            BOT.aside.splice(0);
            const bleed = async () => {
                const from = BOT.lines.length;
                $gameParty.gainItem($dataItems[8], 1);
                me.clearResult(); // a state an action just removed cannot come back until this
                me.addState(5);
                for (let i = 0; i < 40 && me.isStateAffected(5); i++) await new Promise((r) => setTimeout(r, 200));
                return BOT.lines.slice(from);
            };
            $gameParty.loseItem($dataItems[8], 99);
            me.removeState(5);
            const want = true;
            BOT.lastSpokeAt = Date.now(); // it spoke a moment ago: the line must not wait out the remark gap
            const said = await bleed();
            const gone = !me.isStateAffected(5);
            const told = BOT.aside.join(' / ');
            BOT.quiet = true;
            const hushed = await bleed();
            BOT.quiet = false;
            // Told to speak Russian: the model says it, not a fixed English line.
            const brain = window.fhBrain, tongue = BOT.language, asked = [];
            window.fhBrain = (kind, text) => { asked.push(text); return Promise.resolve({ say: 'Кровь остановилась.' }); };
            BOT.language = 'Russian';
            BOT.lastSpokeAt = Date.now();
            const foreign = await bleed();
            await new Promise((r) => setTimeout(r, 200));
            const translated = BOT.lines.slice(-1)[0];
            window.fhBrain = brain;
            BOT.language = tongue;
            return { want, gone, told, said, hushed, foreign, translated, reachedModel: asked.some((t) => /Bleeding's stopped/.test(t)), clothLeft: $gameParty.numItems($dataItems[8]) };
        });
        check('what it spends on itself goes in its next message, so it does not ask for what it just used', cured.want && cured.gone && /no longer bleeding/.test(cured.told), JSON.stringify(cured));
        check('it says out loud that it cured itself, at once', cured.said.join() === "Used my Cloth fragment. Bleeding's stopped.", JSON.stringify(cured.said));
        check('told to be quiet, it does not', cured.hushed.length === 0 && cured.clothLeft === 0, JSON.stringify(cured));
        check('in another language the model says it, no fixed English line', cured.reachedModel && cured.translated === 'Кровь остановилась.' && !cured.foreign.some((l) => /Used my/.test(l)), JSON.stringify(cured));
        const parks = await bot.evaluate(() => {
            $gameMap._interpreter.setup([{ code: 230, indent: 0, parameters: [600] }, { code: 0, indent: 0, parameters: [] }], 0);
            const normal = Coop.parkNow();
            const leaving = Coop.parkNow('leaving');
            $gameMap._interpreter.clear();
            return { normal, leaving };
        });
        check('in a scene no ordinary park is taken, but one sent home is parked as it stands', !parks.normal && parks.leaving > 0, JSON.stringify(parks));
        check('a search that started counts as done, so it is not pressed again', started.visited && started.cleared, JSON.stringify(started));
        check('remains that only offer Soul stone -> soul are not loot; a crate is', loot.crate && !loot.soul, JSON.stringify(loot));

        const named = await bot.evaluate(async () => {
            const ann = Coop.others().find((p) => !p.bot);
            const prev = { mode: BOT.mode, with: BOT.with, waitFor: BOT.waitFor, quiet: BOT.quiet };
            const settle = async (pred) => { for (let i = 0; i < 20 && !pred(); i++) await new Promise((r) => setTimeout(r, 100)); };
            Coop.peers.set(4242, { id: 4242, name: 'Enki', an: 'Enki', st: 'map', m: $gameMap.mapId(), x: 2, y: 2, bot: 0, hp: 100, mhp: 100 });
            try {
                BOT.mode = 'wait';
                BOT.with = 0;
                BOT.waitFor = null;
                BOT.aside.splice(0);
                Coop.emit('heard', { from: ann.id, name: 'Ann', text: "D'arce, follow me" });
                await settle(() => BOT.mode === 'follow');
                const darce = { mode: BOT.mode, with: BOT.with };
                BOT.mode = 'follow';
                Coop.emit('heard', { from: ann.id, name: 'Ann', text: 'Okay, wait here' });
                await settle(() => BOT.mode === 'wait');
                const okay = BOT.mode;
                BOT.mode = 'follow';
                Coop.emit('heard', { from: ann.id, name: 'Ann', text: 'Claude can you wait' });
                await settle(() => BOT.mode === 'wait');
                const can = BOT.mode;
                BOT.mode = 'wait';
                const asideAt = BOT.aside.length;
                Coop.emit('heard', { from: ann.id, name: 'Ann', text: 'Claude is slow' });
                await settle(() => BOT.aside.length > asideAt);
                const about = { mode: BOT.mode, aside: BOT.aside.slice(asideAt).join(' | ') };
                return { darce, okay, can, about, who: BOT.character, ann: ann && ann.id };
            } finally {
                Coop.peers.delete(4242);
                BOT.mode = 'follow';
                BOT.with = ann ? ann.id : prev.with;
                BOT.waitFor = null;
                BOT.quiet = prev.quiet;
                BOT.aside.splice(0);
            }
        });
        check('D\'arce and "Claude can you" reach it; with two people, an unnamed "Okay, wait here" and a line about it do not',
            named.darce.mode === 'follow' && named.darce.with === named.ann && named.okay === 'follow' && named.can === 'wait'
            && named.about.mode === 'wait' && /Claude is slow/.test(named.about.aside),
            JSON.stringify(named));

        const quietBrief = await bot.evaluate(() => {
            const ann = Coop.others().find((p) => !p.bot);
            const prev = { quiet: BOT.quiet, chantSaid: BOT.chantSaid };
            BOT.quiet = true;
            BOT.chantSaid = false;
            const chantBrief = {
                turn: 1, you: "D'arce", attack: { weapon: 'Sword' }, skills: [], items: [],
                allies: [{ i: 0, name: 'Ann', how: 'unhurt', hp: 100, mhp: 100, states: [] }],
                enemies: [{ i: 0, name: 'Priest [torso]', how: 'unhurt', states: [], hit: 95, strikes: false, ends: true, blows: 8 }],
                log: [], grab: 'Priest chants something...',
            };
            const before = BOT.lines.length;
            const text = BOT.briefText(chantBrief);
            const said = BOT.lines.slice(before);
            BOT.quiet = prev.quiet;
            BOT.chantSaid = prev.chantSaid;
            return { said, line: /The chant comes this turn/.test(text) };
        });
        check('building a fight brief does not speak',
            quietBrief.said.length === 0 && quietBrief.line,
            JSON.stringify(quietBrief));

        // Two players, two standing orders. The newer one is taken, and both stay visible.
        const weighed = await bot.evaluate(async () => {
            const ann = Coop.others().find((p) => !p.bot);
            const prev = { mode: BOT.mode, with: BOT.with, waitFor: BOT.waitFor, quiet: BOT.quiet };
            const settle = async (pred) => { for (let i = 0; i < 20 && !pred(); i++) await new Promise((r) => setTimeout(r, 100)); };
            const here = { st: 'map', m: $gameMap.mapId(), x: 2, y: 2, bot: 0, hp: 100, mhp: 100 };
            if (Coop.leaveParty) Coop.leaveParty();
            Coop.peers.set(4243, Object.assign({ id: 4243, name: 'Pho', an: 'Pho' }, here));
            Coop.peers.set(4242, Object.assign({ id: 4242, name: 'Enki', an: 'Enki' }, here));
            BOT.orders = {};
            BOT.orderFrom = 0;
            BOT.mode = 'follow';
            BOT.with = ann ? ann.id : 0;
            BOT.waitFor = null;
            const before = BOT.lines.length;
            try {
                Coop.emit('heard', { from: 4243, name: 'Pho', text: 'Claude, wait here' });
                await settle(() => BOT.mode === 'wait' && BOT.orders && BOT.orders['4243']);
                const sitWait = BOT.situationText();
                // A fight order in between does not replace the wait on record.
                Coop.emit('heard', { from: 4243, name: 'Pho', text: 'Claude, guard' });
                await new Promise((r) => setTimeout(r, 600));
                Coop.emit('heard', { from: 4242, name: 'Enki', text: 'Claude, follow me' });
                await settle(() => BOT.mode === 'follow' && BOT.with === 4242);
                const lines = BOT.lines.slice(before);
                const sit = BOT.situationText();
                const had = !!(BOT.orders && BOT.orders['4243']);
                Coop._dropPeer(4243);
                const still = !!(BOT.orders && BOT.orders['4243']);
                const after = BOT.situationText();
                return { mode: BOT.mode, with: BOT.with, lines, sit, sitWait, had, still, after };
            } finally {
                Coop.peers.delete(4242);
                Coop.peers.delete(4243);
                BOT.orders = {};
                BOT.orderFrom = 0;
                BOT.mode = 'follow';
                BOT.with = ann ? ann.id : prev.with;
                BOT.waitFor = null;
                BOT.quiet = prev.quiet;
                if (BOT.aside) BOT.aside.splice(0);
            }
        });
        const weighedLines = (weighed.lines || []).join(' | ');
        check('pho says wait (then guard), Enki says follow, and both orders stay in view',
            weighed.mode === 'follow' && weighed.with === 4242
            && /Pho, waiting here\./.test(weighedLines) && (weighed.lines || []).filter((l) => /Following Enki\. Pho, I'm off\./.test(l)).length === 1
            && /Orders:/.test(weighed.sit) && /Pho \([^)]+\): wait here/.test(weighed.sit) && /Enki \([^)]+\): follow me/.test(weighed.sit)
            && /You are following Enki\./.test(weighed.sit) && /you follow Enki/.test(weighed.sit)
            && /you wait where Pho told you/.test(weighed.sitWait) && /You wait where Pho told you\./.test(weighed.sitWait),
            JSON.stringify({ mode: weighed.mode, with: weighed.with, lines: weighedLines.slice(0, 300), sit: String(weighed.sit || '').slice(0, 400), wait: String(weighed.sitWait || '').slice(0, 300) }));
        check('a player leaving clears their order',
            weighed.had && !weighed.still && /Enki \([^)]+\): follow me/.test(weighed.after) && !/Pho \([^)]+\):/.test(weighed.after),
            JSON.stringify({ had: weighed.had, still: weighed.still, after: String(weighed.after || '').slice(0, 400) }));

        // Told to wait by the second player, it goes back to that player when the wait ends.
        const backTo = await bot.evaluate(async () => {
            const ann = Coop.others().find((p) => !p.bot);
            const settle = async (pred) => { for (let i = 0; i < 30 && !pred(); i++) await new Promise((r) => setTimeout(r, 100)); };
            Coop.peers.set(4242, { id: 4242, name: 'Enki', an: 'Enki', st: 'map', m: $gameMap.mapId(), x: 2, y: 2, bot: 0, hp: 100, mhp: 100 });
            try {
                Coop.emit('heard', { from: 4242, name: 'Enki', text: 'Claude, wait here' });
                await settle(() => BOT.mode === 'wait' && BOT.waitFor);
                const waited = BOT.mode === 'wait';
                if (BOT.waitFor) BOT.waitFor.hp = 1e9; // as if hurt: the wait ends
                await settle(() => BOT.mode !== 'wait');
                // Enki dies: it goes with Ann meanwhile, and back to Enki once they are up.
                Coop.peers.get(4242).st = 'dead';
                const whileDead = (BOT.leader() || {}).id;
                Coop.peers.get(4242).st = 'map';
                const revived = (BOT.leader() || {}).id;
                return { waited, mode: BOT.mode, with: BOT.with, whileDead, revived, ann: ann && ann.id };
            } finally {
                Coop.peers.delete(4242);
                BOT.orders = {};
                BOT.orderFrom = 0;
                BOT.mode = 'follow';
                BOT.with = ann ? ann.id : 0;
                BOT.waitFor = null;
            }
        });
        check('told to wait by the second player, it follows that player when the wait ends',
            backTo.waited && backTo.mode === 'follow' && backTo.with === 4242, JSON.stringify(backTo));
        check('the one it follows dead, it goes with the living player until they are up',
            backTo.whileDead === backTo.ann && backTo.revived === 4242, JSON.stringify(backTo));

        //--- needs, said out loud -------------------------------------------------
        // Anything already on the map counts as searched, or a crate in reach would be eaten instead of asked for.
        await bot.evaluate(() => {
            for (const ev of $gameMap.events()) BOT.visited.add($gameMap.mapId() + ':' + ev.eventId());
            for (const it of $gameParty.items()) $gameParty.loseItem(it, 99);
            $gameParty.leader().changeExp(85, false);
            BOT.forage = null;
            BOT.mode = 'follow';
        });
        let asked = '';
        for (let i = 0; i < 40 && !asked; i++) { await sleep(500); asked = await bot.evaluate(() => BOT.lines.find((l) => /out of food/.test(l)) || ''); }
        // Said on the bot's side first; on a bad line it reaches Ann a moment later.
        let heard = false;
        for (let i = 0; i < 20 && asked && !heard; i++) { heard = await said(a, /Claude: I'm out of food./); if (!heard) await sleep(500); }
        check('hungry with nothing to eat, it asks for food', heard, asked);

        // A crate a few tiles off the line. Hungry, following: take it and eat, rather than ask again.
        const planted = await bot.evaluate(() => {
            const me = $gameParty.leader();
            for (const it of $gameParty.items()) $gameParty.loseItem(it, 99);
            me.changeExp(85, false);
            BOT.mode = 'follow';
            BOT.forage = null;
            BOT.errand = null;
            const who = Coop.others().find((p) => !p.bot);
            const px = $gamePlayer.x, py = $gamePlayer.y;
            const step = (x, y, nx, ny) => {
                const dx = nx - x, dy = ny - y;
                if (Math.abs(dx) + Math.abs(dy) !== 1) return false;
                const d = dx === 1 ? 6 : dx === -1 ? 4 : dy === 1 ? 2 : 8;
                return $gameMap.isValid(nx, ny) && $gameMap.isPassable(x, y, d) && $gameMap.isPassable(nx, ny, 10 - d);
            };
            const blocked = (x, y) => $gameMap.eventsXyNt(x, y).some((ev) => !ev._erased && ev.isNormalPriority())
                || $gameMap.eventsXy(x, y).some((ev) => /beartrap|spike_trap/i.test((ev.page() && ev.page().image && ev.page().image.characterName) || ''));
            let spot = null;
            for (const dist of [3, 2, 4]) {
                if (spot) break;
                for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
                    const x = px + dx * dist, y = py + dy * dist;
                    if (!$gameMap.isValid(x, y) || blocked(x, y)) continue;
                    if (who && who.x === x && who.y === y) continue;
                    const armed = (x, y) => $gameMap.eventsXy(x, y).some((ev) => {
                        const page = ev.page();
                        if (!page || ev._erased) return false;
                        if (!/beartrap|spike_trap/i.test((page.image && page.image.characterName) || '')) return false;
                        const c = page.conditions || {};
                        if (c.selfSwitchValid && c.selfSwitchCh === 'A') return false;
                        return (page.list || []).some((cmd) => cmd && cmd.code);
                    });
                    let open = true;
                    for (let i = 0; i < dist; i++) if (!step(px + dx * i, py + dy * i, px + dx * (i + 1), py + dy * (i + 1))) open = false;
                    for (let i = 0; i <= dist; i++) if (armed(px + dx * i, py + dy * i)) open = false;
                    if (!open) continue;
                    spot = { x, y };
                    break;
                }
            }
            if (!spot) return { why: 'no open tile within 4 of the bot' };
            const blank = (list, selfSwitch) => ({
                conditions: { actorId: 1, actorValid: false, itemId: 1, itemValid: false, selfSwitchCh: 'A', selfSwitchValid: !!selfSwitch, switch1Id: 1, switch1Valid: false, switch2Id: 1, switch2Valid: false, variableId: 1, variableValid: false, variableValue: 0 },
                directionFix: false, image: { tileId: 0, characterName: '', direction: 2, pattern: 1, characterIndex: 0 }, list,
                moveFrequency: 3, moveRoute: { list: [{ code: 0, parameters: [] }], repeat: true, skippable: false, wait: false },
                moveSpeed: 3, moveType: 0, priorityType: 1, stepAnime: false, through: false, trigger: 0, walkAnime: true,
            });
            const id = $dataMap.events.length;
            $dataMap.events[id] = {
                id, name: 'forageCrate', note: '', x: spot.x, y: spot.y,
                pages: [
                    blank([{ code: 126, indent: 0, parameters: [15, 0, 0, 1] }, { code: 123, indent: 0, parameters: ['A', 0] }, { code: 0, indent: 0, parameters: [] }], false),
                    blank([{ code: 0, indent: 0, parameters: [] }], true),
                ],
            };
            $gameMap._events[id] = new Game_Event($gameMap.mapId(), id);
            return { id, x: spot.x, y: spot.y, from: [px, py], exp: me.currentExp() };
        });
        let ate = null;
        for (let i = 0; i < 40 && !(ate && ate.exp > 85 && ate.eggs === 0); i++) {
            await sleep(500);
            ate = await bot.evaluate(() => ({ exp: $gameParty.leader().currentExp(), eggs: $gameParty.numItems($dataItems[15]), x: $gamePlayer.x, y: $gamePlayer.y }));
        }
        check('hungry and following, it detours to food nearby and eats it', !!(planted && !planted.why && ate && ate.exp > 85 && ate.eggs === 0), JSON.stringify({ planted, ate }));
        await bot.evaluate((id) => {
            if (id && $gameMap._events[id]) $gameMap._events[id] = null;
            if ($gameMap._interpreter) $gameMap._interpreter.clear();
            if ($gameMessage) $gameMessage.clear();
            if ($gameTemp) $gameTemp.clearCommonEvent();
            $gameParty.leader().changeExp(140, false);
            BOT.forage = null;
            BOT.mode = 'follow';
        }, planted && planted.id);

        // A bear trap laid on the partner's way (the item lays one where the player stands, so
        // Map001's three wait out of reach until then): following, it never steps on the armed
        // trap; once sprung, the trap is floor again.
        const trapIds = await bot.evaluate(() => $gameMap.events().filter((ev) => /^bearTrap/i.test(ev.event().name)).map((ev) => ev.eventId()));
        for (const pg of [a, bot]) await pg.evaluate((ids) => { $gameMap.event(ids[0]).locate(27, 66); }, trapIds);
        await a.evaluate(holdTraps, trapIds);
        const held = await bot.evaluate(holdTraps, trapIds);
        await a.evaluate(() => { $gamePlayer.locate(27, 61); T.settle(); });
        await bot.evaluate(() => {
            for (const ev of $gameMap.events()) BOT.visited.add($gameMap.mapId() + ':' + ev.eventId());
            $gameMap._interpreter.clear(); $gameMessage.clear(); $gameTemp.clearCommonEvent();
            $gamePlayer.locate(27, 67);
            BOT.mode = 'follow'; BOT.forage = null; BOT.trail = null; BOT.errand = null;
            window.__xy = [];
            window.__xyTimer = setInterval(() => { window.__xy.push($gamePlayer.x + ',' + $gamePlayer.y); }, 30);
        });
        await sleep(7000);
        const walked = await bot.evaluate(() => { clearInterval(window.__xyTimer); return { trail: window.__xy, at: [$gamePlayer.x, $gamePlayer.y], trap: Coop.trapAt(27, 66) }; });
        // The same trap, a scripted route onto it: the wrap must not refuse, or Wait for Completion hangs.
        const routeAt = await bot.evaluate((ids) => {
            $gameMap.event(ids[0]).locate(27, 66);
            BOT.mode = 'wait'; BOT.forage = null; BOT.trail = null; BOT.errand = null; BOT.goal = null;
            $gameMap._interpreter.clear(); $gameMessage.clear(); $gameTemp.clearCommonEvent();
            $gamePlayer.locate(27, 67);
            // The game's own speed check (common event 40, parallel) forces a one-step route on the player every few
            // frames; under load one can replace this route before its step. Paused here, on this page only.
            for (const ce of $gameMap._commonEvents) if (ce._commonEventId === 40) { ce.__update = ce.update; ce.update = function () {}; }
            const pass = $gamePlayer.canPass(27, 67, 8);
            const trap = Coop.trapAt(27, 66);
            $gamePlayer.forceMoveRoute({ list: [{ code: 4 }, { code: 0 }], repeat: false, skippable: false, wait: true });
            return { pass, trap, from: [$gamePlayer.x, $gamePlayer.y], forcing: $gamePlayer.isMoveRouteForcing() };
        }, trapIds);
        let forced = null;
        for (let i = 0; i < 15; i++) {
            await sleep(200);
            forced = await bot.evaluate(() => ({ forcing: $gamePlayer.isMoveRouteForcing(), at: [$gamePlayer.x, $gamePlayer.y], trap: Coop.trapAt(27, 66) }));
            if (forced && !forced.forcing) break;
        }
        check('a forced move route onto an armed trap finishes and the body moves',
            !!(routeAt && routeAt.pass && routeAt.trap && routeAt.forcing && forced && !forced.forcing && forced.at[0] === 27 && forced.at[1] === 66 && forced.trap),
            JSON.stringify({ routeAt, forced }));
        await bot.evaluate(() => {
            for (const ce of $gameMap._commonEvents) if (ce.__update) { ce.update = ce.__update; delete ce.__update; }
            if ($gamePlayer.isMoveRouteForcing()) $gamePlayer.processRouteEnd();
            BOT.mode = 'follow';
            $gamePlayer.locate(27, 67);
            $gameMap._interpreter.clear(); $gameMessage.clear();
        });
        await bot.evaluate((id) => { $gameSelfSwitches.setValue([$gameMap.mapId(), id, 'A'], true); $gameMap.event(id).refresh(); }, trapIds[0]);
        const sprung = await bot.evaluate(() => Coop.trapAt(27, 66));
        const moved = walked.trail.some((s) => s !== '27,67');
        check('following past an armed bear trap, it never stands on the trap, and once sprung it may',
            held.armed && walked.trap && moved && !walked.trail.includes('27,66') && !sprung,
            JSON.stringify({ held, at: walked.at, onTrap: walked.trail.includes('27,66'), moved, armedTrap: walked.trap, sprungTrap: sprung }));
        // Every kind of trap is read from what its event does, not from its look: the nail board by
        // the stairs (Map001 rusty_nail, touch: bleeding + leg infection) and an arrow trap (the
        // real Map003 page, which watches a plate event's tile) are hazards; plain floor is not.
        const kinds = await bot.evaluate(async () => {
            const nail = $gameMap.events().find((ev) => ev.event().name === 'rusty_nail');
            const m3 = await (await fetch('data/Map003.json')).json();
            const arrow = m3.events.find((e) => e && e.name === 'arrow_check');
            const plate = $gameMap.event(4);
            const id = $dataMap.events.length;
            const page = JSON.parse(JSON.stringify(arrow.pages[0]));
            for (const c of page.list) if (c.code === 122 && c.parameters[3] === 3 && c.parameters[5] > 0) c.parameters[5] = 4;
            $dataMap.events[id] = { id, name: 'arrow_check', note: '', x: 0, y: 0, pages: [page] };
            $gameMap._events[id] = new Game_Event($gameMap.mapId(), id);
            $gameMap._events[id]._trapHeld = true; // watched only: its own run would fire the arrow
            await new Promise((r) => setTimeout(r, 350));
            const r = { nail: Coop.hazardAt(nail.x, nail.y), nailNext: Coop.hazardAt(nail.x + 1, nail.y), plate: Coop.hazardAt(plate.x, plate.y), floor: Coop.hazardAt(27, 63) };
            $gameMap._events[id].erase();
            return r;
        });
        check('a nail board and an arrow trap are hazards, the floor beside them is not', kinds.nail && kinds.plate && !kinds.nailNext && !kinds.floor, JSON.stringify(kinds));
        // ...and following, it steps around the nail board as it does a bear trap.
        await bot.evaluate(() => { if (window.__xyTimer) clearInterval(window.__xyTimer); });
        const nailId = await bot.evaluate(() => $gameMap.events().find((ev) => ev.event().name === 'rusty_nail').eventId());
        for (const pg of [a, bot]) await pg.evaluate((id) => { $gameMap.event(id).locate(27, 66); }, nailId);
        await a.evaluate(() => { $gamePlayer.locate(27, 61); T.settle(); });
        await bot.evaluate(() => {
            $gameMap._interpreter.clear(); $gameMessage.clear(); $gameTemp.clearCommonEvent();
            for (const ev of $gameMap.events()) if (/^bearTrap/i.test(ev.event().name)) ev.locate(13, 22);
            $gamePlayer.locate(27, 67);
            BOT.mode = 'follow'; BOT.forage = null; BOT.trail = null; BOT.errand = null; BOT.goal = null;
            window.__xy = [];
            window.__xyTimer = setInterval(() => { window.__xy.push($gamePlayer.x + ',' + $gamePlayer.y); }, 30);
        });
        await sleep(7000);
        const nailWalk = await bot.evaluate(() => { clearInterval(window.__xyTimer); return { trail: window.__xy, at: [$gamePlayer.x, $gamePlayer.y], bleeding: $gameParty.leader().isStateAffected(5) }; });
        check('following past the nail board, it never steps on it', nailWalk.trail.some((s) => s !== '27,67') && !nailWalk.trail.includes('27,66') && !nailWalk.bleeding, JSON.stringify({ at: nailWalk.at, onNail: nailWalk.trail.includes('27,66'), bleeding: nailWalk.bleeding }));
        await bot.evaluate((id) => { $gameMap.event(id).locate(44, 42); }, nailId);
        await a.evaluate((id) => { $gameMap.event(id).locate(44, 42); }, nailId);
        await bot.evaluate(() => {
            if (window.__xyTimer) clearInterval(window.__xyTimer);
            if ($gameMap._interpreter) $gameMap._interpreter.clear();
            if ($gameMessage) $gameMessage.clear();
            $gamePlayer.locate(27, 61);
            BOT.mode = 'follow';
            BOT.forage = null;
            BOT.trail = null;
            BOT.errand = null;
            BOT.stuck = 0;
            $gameParty.leader().changeExp(140, false);
        });
        await a.evaluate(() => { $gamePlayer.locate(27, 62); T.settle(); });
        await sleep(400);

        // No model: the brief still names what is in reach. Nothing walks off to a circle on its own.
        const around = await bot.evaluate(() => {
            try {
            const px = $gamePlayer.x, py = $gamePlayer.y;
            const step = (x, y, nx, ny) => {
                const dx = nx - x, dy = ny - y;
                if (Math.abs(dx) + Math.abs(dy) !== 1) return false;
                const d = dx === 1 ? 6 : dx === -1 ? 4 : dy === 1 ? 2 : 8;
                return $gameMap.isValid(nx, ny) && $gameMap.isPassable(x, y, d) && $gameMap.isPassable(nx, ny, 10 - d);
            };
            const armed = (x, y) => $gameMap.eventsXy(x, y).some((ev) => {
                const page = ev.page();
                if (!page || ev._erased) return false;
                return /beartrap|spike_trap/i.test((page.image && page.image.characterName) || '');
            });
            const blocked = (x, y) => $gameMap.eventsXyNt(x, y).some((ev) => !ev._erased && ev.isNormalPriority()) || armed(x, y);
            const find = (dists, taken) => {
                for (const dist of dists) {
                    for (const [dx, dy] of [[0, 1], [1, 0], [0, -1], [-1, 0]]) {
                        const x = px + dx * dist, y = py + dy * dist;
                        if (!$gameMap.isValid(x, y) || blocked(x, y)) continue;
                        if (taken.some((t) => t.x === x && t.y === y)) continue;
                        let open = true;
                        for (let i = 0; i < dist; i++) if (!step(px + dx * i, py + dy * i, px + dx * (i + 1), py + dy * (i + 1)) || armed(px + dx * i, py + dy * i)) open = false;
                        if (open) return { x, y };
                    }
                }
                return null;
            };
            const circleAt = find([2, 3, 1], []);
            const bodyAt = find([2, 1, 3, 4], circleAt ? [circleAt] : []);
            if (!bodyAt || !circleAt) return { why: 'no open tiles', bodyAt, circleAt };
            const blank = (list, selfSwitch, through) => ({
                conditions: { actorId: 1, actorValid: false, itemId: 1, itemValid: false, selfSwitchCh: 'A', selfSwitchValid: !!selfSwitch, switch1Id: 1, switch1Valid: false, switch2Id: 1, switch2Valid: false, variableId: 1, variableValid: false, variableValue: 0 },
                directionFix: false, image: { tileId: 0, characterName: '', direction: 2, pattern: 1, characterIndex: 0 }, list,
                moveFrequency: 3, moveRoute: { list: [{ code: 0, parameters: [] }], repeat: true, skippable: false, wait: false },
                moveSpeed: 3, moveType: 0, priorityType: through ? 0 : 1, stepAnime: false, through: !!through, trigger: 0, walkAnime: true,
            });
            const add = (name, spot, pages) => {
                const id = $dataMap.events.length;
                $dataMap.events[id] = { id, name, note: '', x: spot.x, y: spot.y, pages };
                $gameMap._events[id] = new Game_Event($gameMap.mapId(), id);
                return id;
            };
            const body = add('body', bodyAt, [blank([{ code: 126, indent: 0, parameters: [37, 0, 0, 1] }, { code: 123, indent: 0, parameters: ['A', 0] }, { code: 0, indent: 0, parameters: [] }], false, false)]);
            const circle = add('circle1', circleAt, [blank([{ code: 121, indent: 0, parameters: [2445, 2445, 0] }, { code: 0, indent: 0, parameters: [] }], false, true)]);
            const sit = BOT.situationText();
            const goal = BOT.goal && BOT.goal.id;
            for (const id of [body, circle]) if ($gameMap._events[id]) $gameMap._events[id] = null;
            return { body, circle, sit, goal };
            } catch (e) { return { why: String(e && e.stack || e).slice(0, 400) }; }
        });
        const aroundLine = around && around.sit ? (around.sit.split('Around you:')[1] || '') : '';
        check('the situation lists a nearby body and a circle with ids',
            !!(around && !around.why && aroundLine.includes('b' + around.body) && aroundLine.includes('c' + around.circle) && /ritual circle (?:un)?spent/.test(aroundLine) && !around.goal),
            JSON.stringify(around && around.why ? around : { body: around && around.body, circle: around && around.circle, goal: around && around.goal, around: aroundLine.slice(0, 240) }));

        //--- a fight: Ann near death, the bot carrying a herb ---------------------
        await bot.evaluate(() => { $gameParty.gainItem($dataItems[132], 1); }); // Red herb
        await a.evaluate(() => {
            window.picks = [];
            const orig = Coop.applyPick;
            Coop.applyPick = function (actor, pick) { const r = orig.apply(this, arguments); window.picks.push({ actor: actor.actorId(), pick, r, log: Coop.battleBrief(actor).log.slice(-3) });
                // The herb check done, Ann is kept standing: a guard's blow at 10% would end the fight.
                if (actor.actorId() === 3) { const me = $gameParty.leader(); me.setHp(me.mhp); }
                return r; };
        });
        const bx = await bot.evaluate(() => [$gamePlayer.x, $gamePlayer.y]);
        await a.evaluate((x, y) => { $gamePlayer.locate(x, y + 1); }, bx[0], bx[1]);
        await sleep(1500);
        await a.evaluate(() => { BattleManager.setup(90, true, true); SceneManager.push(Scene_Battle); });
        let joinedBars = false;
        for (let i = 0; i < 8; i++) {
            if (await bot.evaluate(() => SceneManager._scene instanceof Scene_CoopSpectate || (Coop.battle && Coop.battle.role === 'guest'))) joinedBars = true;
            await sleep(500);
        }
        check('an iron-bars fight has nothing to fight, so the partner stays out', !joinedBars);
        await a.evaluate(() => { if (Coop.battle) BattleManager.abort(); });
        await waitFor(a, () => SceneManager._scene instanceof Scene_Map && !Coop.battle, 15000, 'Ann leaves the iron bars');
        await waitFor(bot, () => SceneManager._scene instanceof Scene_Map && !Coop.battle, 15000, 'the bot was not in the iron bars');
        await waitFor(a, () => !SceneManager.isSceneChanging() && SceneManager._scene._gabWindow, 15000, "Ann's map is up again");
        // Walking in Ann's line it does come along: a party mate is in her fights, doors and bars too.
        const annId = await a.evaluate(() => Coop.id);
        const botId = await bot.evaluate(() => Coop.id);
        await bot.evaluate((id) => Coop.joinParty(id), annId);
        await waitFor(a, (id) => Coop.peers.get(id).pl === Coop.id, 5000, 'Ann sees the bot in her line', botId);
        await a.evaluate(() => { BattleManager.setup(90, true, true); SceneManager.push(Scene_Battle); });
        let barsInLine = false;
        for (let i = 0; i < 20 && !barsInLine; i++) {
            barsInLine = await bot.evaluate(() => SceneManager._scene instanceof Scene_CoopSpectate || (Coop.battle && Coop.battle.role === 'guest'));
            if (!barsInLine) await sleep(500);
        }
        check('walking in her line, the partner comes into her iron-bars fight', barsInLine);
        await waitFor(a, () => SceneManager._scene instanceof Scene_Battle && SceneManager._scene.isActive() && (BattleManager._phase === 'input' || BattleManager._phase === 'turn'), 20000, "Ann's bars fight has begun");
        await a.evaluate(() => { BattleManager.abort(); });
        await waitFor(a, () => SceneManager._scene instanceof Scene_Map && !Coop.battle, 15000, 'Ann leaves the bars again');
        await waitFor(bot, () => SceneManager._scene instanceof Scene_Map && !Coop.battle, 15000, 'the bot is back from the bars');
        await bot.evaluate(() => Coop.leaveParty());
        await waitFor(a, (id) => !Coop.peers.get(id).pl, 5000, 'the bot is out of her line', botId);
        await waitFor(a, () => !SceneManager.isSceneChanging() && SceneManager._scene._gabWindow, 15000, "Ann's map is up once more");
        // Its leader sits as a guest in Ann's bars fight: it comes along too, and Ann lets it.
        await a.evaluate(() => { BattleManager.setup(90, true, true); SceneManager.push(Scene_Battle); });
        await waitFor(a, () => Coop.battle && Coop.battle.role === 'owner' && SceneManager._scene instanceof Scene_Battle, 15000, 'Ann at the bars with a guest');
        await a.evaluate(() => { Coop.battle.guests.set(4243, { name: 'Enki', actors: [6], prior: { 6: $gameActors._data[6] }, inv: null, input: {}, inputAt: Date.now() }); });
        await bot.evaluate(() => {
            Coop.peers.set(4243, { id: 4243, name: 'Enki', st: 'battle', br: 'g', m: $gameMap.mapId(), x: $gamePlayer.x, y: $gamePlayer.y, _inWorld: true });
            Coop.partyLeader = 4243;
        });
        let barsAsGuest = false;
        for (let i = 0; i < 20 && !barsAsGuest; i++) {
            barsAsGuest = await bot.evaluate(() => SceneManager._scene instanceof Scene_CoopSpectate || (Coop.battle && Coop.battle.role === 'guest'));
            if (!barsAsGuest) await sleep(500);
        }
        check('its leader a guest in a door fight, the partner in their line comes too', barsAsGuest);
        await a.evaluate(() => { BattleManager.abort(); });
        await waitFor(a, () => SceneManager._scene instanceof Scene_Map && !Coop.battle, 15000, 'Ann leaves the bars a third time');
        await bot.evaluate(() => { Coop.leaveParty(); Coop.peers.delete(4243); });
        await waitFor(bot, () => SceneManager._scene instanceof Scene_Map && !Coop.battle, 15000, 'the bot is back from the bars again');
        await waitFor(a, () => !SceneManager.isSceneChanging() && SceneManager._scene._gabWindow, 15000, "Ann's map is up yet again");
        await a.evaluate(() => { const me = $gameParty.leader(); me.setHp(Math.max(1, Math.floor(me.mhp * 0.1))); BattleManager.setup(1, true, true); SceneManager.push(Scene_Battle); });
        await waitFor(bot, () => SceneManager._scene instanceof Scene_CoopSpectate, 10000, 'the bot is pulled into Ann\'s fight');
        await waitFor(a, () => BattleManager._phase === 'input' && BattleManager.actor() && BattleManager.actor().actorId() === 1, 20000, 'Ann chooses first');
        // Ann sits on her move for over 25 s (the clock set back): the partner is still
        // asked for its own the moment hers is in, however long hers took.
        await a.evaluate(() => {
            Coop.battle.ctlAt = Date.now() - 30000;
            for (const g of Coop.battle.guests.values()) g.touchedAt = Date.now() - 30000;
            Coop.applyPick(BattleManager.actor(), { do: 'guard' });
        });
        let asked1 = false;
        for (let i = 0; i < 30 && !asked1; i++) { await sleep(500); asked1 = await a.evaluate(() => window.picks.some((p) => p.actor === 3)); }
        check('after the host took over 25 s on their move, the partner still gets its turn', asked1);
        await waitFor(a, () => window.picks.some((p) => p.actor === 3), 15000, 'the bot sends its move');
        const p1 = await a.evaluate(() => window.picks.find((p) => p.actor === 3));
        check('with Ann close to death, its move is the herb, on her', p1.pick.do === 'item' && p1.pick.id === 132 && p1.pick.target === 0 && p1.r === '', JSON.stringify(p1));

        // The next rounds: Ann keeps choosing, the bot's move is watched.
        async function nextPick(n) {
            for (let i = 0; i < 60; i++) {
                const p = await a.evaluate((k) => window.picks.filter((q) => q.actor === 3)[k] || null, n);
                if (p) return p;
                // Ann guards, so nothing but the bot's blows comes off.
                await a.evaluate(() => { if (BattleManager.isInputting() && BattleManager.actor() && BattleManager.actor().actorId() === 1) Coop.applyPick(BattleManager.actor(), { do: 'guard' }); });
                if (await a.evaluate(() => $gameMessage.isBusy())) { await a.keyboard.down('KeyZ'); await sleep(130); await a.keyboard.up('KeyZ'); }
                await sleep(1000);
            }
            console.log('no pick from the bot; owner state:', await a.evaluate(() => { const b = Coop.battle; return JSON.stringify({ scene: SceneManager._scene.constructor.name, phase: BattleManager._phase, inputting: BattleManager.isInputting(), actor: BattleManager.actor() && BattleManager.actor().actorId(), idx: BattleManager._actionInputIndex, msg: $gameMessage.isBusy() && $gameMessage.allText().slice(0, 80), b: b && { role: b.role, turnSeq: b.turnSeq, turnKey: b.turnKey, ctl: b.ctl, ctlAge: Date.now() - b.ctlAt, guests: b.guests && [...b.guests].map(([id, g]) => ({ id, actors: g.actors, quit: g.quit, touchedAge: Date.now() - (g.touchedAt || 0) })) }, troop: $gameTroop.aliveMembers().map((m) => m.name() + ' ' + m.hp + '/' + m.mhp), sw: [16, 17, 1281].map((i) => $gameSwitches.value(i)), v19: $gameVariables.value(19), banner: (document.getElementById('coop-turn') || {}).textContent, interp: $gameTroop._interpreter.isRunning() }); }));
            console.log('bot state:', await bot.evaluate(() => JSON.stringify({ scene: SceneManager._scene.constructor.name, battle: Coop.battle && Coop.battle.role, thinking: BOT.thinking, last: BOT.lastBrief && BOT.lastBrief.turn, picks: (BOT.picks || []).slice(-3) })));
            return null;
        }
        // From here the guard does nothing (its grab can end the fight at random); its pages still run.
        await a.evaluate(() => { Game_Enemy.prototype.makeActions = function () { this.clearActions(); }; });
        const nameOf =(i) => a.evaluate((k) => { const e = $gameTroop.members()[k]; return e ? e.name() : 'none (' + SceneManager._scene.constructor.name + ', alive ' + $gameTroop.aliveMembers().map((m) => m.name()).join('/') + ')'; }, i);
        // A guard the way players take one: the cleaver arm, the stinger, then the torso;
        // the head (44% to hit) only once it cannot dodge.
        const order = [];
        let n = 1;
        // Guard turns (a wind-up seen) are right too; the next attack is the one counted.
        async function nextAttack() { for (;;) { const p = await nextPick(n++); if (!p || p.pick.do === 'attack') return p; } }
        for (let k = 0; k < 3; k++) {
            const p = await nextAttack();
            const t = p && await nameOf(p.pick.target);
            order.push(t + (p ? '' : ' (' + await a.evaluate(() => [BattleManager._phase, BattleManager.actor() && BattleManager.actor().actorId(), $gameMessage.isBusy(), JSON.stringify(Coop.battle && [...Coop.battle.guests.values()].map((g) => [g.actors, g.quit]))].join(' ')) + ')'));
            // That part comes off before the next round, as the blow would have done.
            // The blow on the torso lands after this: a crit past 75% ends the fight (troop 1 page 8), so it cannot now.
            await a.evaluate((k) => { const e = $gameTroop.members()[k]; if (e && !/torso/.test(e.name())) { e.setHp(0); e.die(); } const me = $gameParty.leader(); me.setHp(me.mhp); const body = $gameTroop.members()[0]; if (e === body) body.addParam(0, 100000); body.setHp(body.mhp); }, p ? p.pick.target : -1);
        }
        if (order.some((o) => !/^Guard/.test(o))) console.log('bot side: ' + JSON.stringify(await bot.evaluate(() => ({ scene: SceneManager._scene.constructor.name, battle: Coop.battle && { role: Coop.battle.role, owner: Coop.battle.owner, refused: Coop.battle.refused }, picks: BOT.picks.slice(-4), thinking: BOT.thinking, log: (Coop.log || []).slice(-15) }))) + ' | owner side: ' + JSON.stringify(await a.evaluate(() => ({ seq: Coop.battle && Coop.battle.turnSeq, log: (Coop.log || []).slice(-15) }))));
        if (order.some((o) => !/^Guard/.test(o))) console.log(JSON.stringify(await a.evaluate(() => window.picks.filter((p) => p.actor === 3).slice(-4))));
        check('against a guard it cuts the cleaver arm, then the stinger, then the torso', order.join() === 'Guard [left arm],Guard [stinger],Guard [torso]', order.join(' > '));
        // What the guard's own fight does once both legs are off: Weakness (state 62) on the head.
        await a.evaluate(() => { $gameTroop.members()[1].addState(62); });
        const p4 = await nextAttack();
        const t4 = p4 && await nameOf(p4.pick.target);
        if (!p4) console.log('bot side: ' + JSON.stringify(await bot.evaluate(() => ({ scene: SceneManager._scene.constructor.name, battle: Coop.battle && { role: Coop.battle.role, owner: Coop.battle.owner, refused: Coop.battle.refused }, picks: BOT.picks.slice(-4), thinking: BOT.thinking, log: (Coop.log || []).slice(-15) }))) + ' | owner side: ' + JSON.stringify(await a.evaluate(() => ({ scene: SceneManager._scene.constructor.name, phase: BattleManager._phase, actor: BattleManager.actor() && BattleManager.actor().actorId(), busy: $gameMessage.isBusy(), text: $gameMessage._texts, choices: $gameMessage._choices, alive: $gameTroop.aliveMembers().map((m) => m.name() + ' ' + m.hp), seq: Coop.battle && Coop.battle.turnSeq, picks: window.picks.length, log: (Coop.log || []).slice(-15) }))));
        check('once the head cannot dodge, it goes for the head', p4 && /head/.test(t4), t4 + ' ' + JSON.stringify(p4));
    } catch (e) { console.error(e); check('test ran to the end', false); }
    const code = check.finish([a, bot].filter(Boolean));
    await browser.close();
    server.kill();
    process.exit(code);
})();
