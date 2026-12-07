// Runs inside the bot's browser tab. A partner that joins the world as one
// of the protagonists nobody has taken, keeps near a player, fights its own
// turns, talks, takes orders, and when its partner dies walks to a ritual
// circle to call them back.
//
// Decisions go to a language model through window.fhBrain(kind, text) (see
// tools/brain.js); with no model, or a slow one, it falls back on rules of thumb.
module.exports = function installBot(options) {
    const CHARACTERS = {
        knight: { actor: 3, select: 242, initial: 662, soul: 1181 },
        outlander: { actor: 5, select: 244, initial: 664, soul: 1183 },
        priest: { actor: 4, select: 243, initial: 663, soul: 1184 },
        mercenary: { actor: 1, select: 246, initial: 661, soul: 1182 },
    };
    // The names the intro writes onto the actors (the database still says Knight, Mercenary...);
    // a partner skips that event, and this is what players call them.
    const STORY = { knight: "D'arce", outlander: 'Ragnvaldr', priest: 'Enki', mercenary: 'Cahara' };
    const CALLED = STORY;
    const THINK_LIMIT = 20000; // ms a fight turn waits for the model before falling back
    const QUIET = 180000; // ms between unprompted remarks
    const NOTE_GAP = 9000; // ms between batches of things that happened
    const SIGHT = 8; // tiles: what counts as around it, and how far a goal may pull it from the leader
    const GOAL_LEASH = 8;

    const BOT = window.BOT = {
        said: '', wanted: options.character || '', joinedAt: 0, lastHop: 0, stuck: 0, lastPress: 0, character: '',
        mode: 'follow', errand: null, goal: null, journal: [], beenMaps: new Set(), notes: [], aside: [], lastNoteAt: 0, lastSpokeAt: 0, thinking: 0, picks: [], lines: [],
        with: 0, waitFor: null, fightOrder: null, orders: {}, orderFrom: 0, wasDead: false, deadSilent: false, lastBrief: null,
        language: 'English',
    };
    if (options.follow) BOT.withName = options.follow;
    let withMissed = 0; // when the one we follow vanished; a short drop is not a new leader
    Coop.isBot = true;
    Coop.world.lead = !!options.lead; // only a test's host bot founds a run (room.js 'world?')
    // Shown beside its name in everyone's corner list.
    Coop.botActivity = function () {
        if (BOT.thinking > 0) return 'thinking...';
        if (Coop.dead) return 'dead, waiting for a circle';
        if (BOT.errand && BOT.errand.kind === 'circle') return 'going to a ritual circle';
        if (BOT.errand && BOT.errand.kind === 'follow') return 'coming after you';
        if (BOT.mode === 'explore') return 'exploring';
        if (Coop.partyLeader) return 'walking in line';
        if (BOT.mode === 'wait') return 'waiting';
        if (BOT.giving) return 'handing something over';
        return 'following';
    };

    function log(text) {
        if (BOT.said !== text) { BOT.said = text; console.log('[bot] ' + text); }
    }

    //--- talking to the model ---------------------------------------------------

    // English unless a player tells it otherwise. Said on every message: a long thread drifts.
    const LATIN = 'English|French|German|Spanish|Italian|Portuguese|Polish|Dutch|Latin|Gaelic|Turkish|Swedish|Finnish|Norwegian|Danish';
    const OTHER = 'Russian|Ukrainian|Chinese|Mandarin|Japanese|Korean|Arabic|Greek|Hindi';
    const TONGUE = '(' + LATIN + '|' + OTHER + ')';
    const ASKS_TONGUE = [
        new RegExp('(?<!(?:no|not|stop|dont|don\'t|never|i|you)\\s)\\b(?:speak|talk|answer|reply|write)(?:\\s+(?:only|just|in|to me in))*\\s+' + TONGUE + '\\b', 'i'),
        new RegExp('\\b(?:just|only|back to)\\s+' + TONGUE + '\\b', 'i'),
        new RegExp('\\b' + TONGUE + '\\s+only\\b', 'i'),
    ];
    function tongueAsked(text) {
        for (const re of ASKS_TONGUE) {
            const m = re.exec(String(text || ''));
            if (m) return m[1].charAt(0).toUpperCase() + m[1].slice(1).toLowerCase();
        }
        return '';
    }
    // A slip into another alphabet is dropped: other Latin-script languages cannot be told apart this way.
    function inTongue(say) {
        if (new RegExp('^(' + OTHER + ')$').test(BOT.language)) return true;
        return !/(?![\p{Script=Latin}])\p{L}/u.test(String(say || ''));
    }
    BOT.tongueAsked = tongueAsked;

    function think(kind, text, limit) {
        if (BOT.deadSilent || Coop.dead) return Promise.resolve(null);
        if (typeof window.fhBrain !== 'function') return Promise.resolve(null);
        // Overheard lines never start a call. They ride on the next real one.
        if (BOT.aside.length) text = 'Overheard:\n' + BOT.aside.splice(0).join('\n') + '\n' + text;
        text = 'Language: every word of "say" in ' + BOT.language + ', nothing else mixed in.\n' + text;
        // Chat and notes already carry the bag. A choice or a fight turn did not, and it named keys it was not holding.
        if (text.indexOf('Your bag:') < 0) {
            try { if (window.$gameParty) text += '\nYour bag: ' + bagText() + '.'; } catch (e) { /* the party is not in yet */ }
        }
        BOT.thinking++;
        const t0 = Date.now();
        const ask = window.fhBrain(kind, text).then((r) => {
            if (r && kind !== 'battle' && BOT.talked) BOT.talked(Date.now() - t0);
            if (r && r.say && !inTongue(r.say)) { log('dropped a line not in ' + BOT.language + ': ' + r.say + ' | asked: ' + String(text).slice(-400).replace(/\s+/g, ' ')); r.say = ''; }
            return r || null;
        }, () => null);
        const late = new Promise((r) => setTimeout(() => r(null), limit || 60000));
        return Promise.race([ask, late]).finally(() => { BOT.thinking--; });
    }

    // to: the person this answers; a question in it opens their reply to it.
    function speak(text, prompted, to) {
        text = String(text || '').trim();
        if (!text || BOT.deadSilent) return;
        // Off on its own, what it finds is worth hearing sooner.
        const gap = BOT.mode === 'explore' ? 60000 : QUIET;
        if (!prompted && (BOT.quiet || Date.now() - BOT.lastSpokeAt < gap)) return;
        BOT.lastSpokeAt = Date.now();
        BOT.lines.push(text);
        // A question put to someone: their answer, named or not, is for it for a while.
        if (to && /\?/.test(text)) BOT.askedYou = { id: to, until: Date.now() + 15000 };
        console.log('[bot] says: ' + text);
        Coop.say(text);
    }

    function note(text) {
        BOT.notes.push(text);
    }

    // The people it plays with. A test run's host (options.lead) plays with
    // everyone; a partner told whom to follow counts that one as a person.
    function humans() {
        return Coop.others().filter((p) => !p.bot || options.lead || (options.follow && p.name.toLowerCase() === options.follow.toLowerCase()));
    }

    let mapNames = {};
    fetch('coop/mapnames.json').then((r) => (r.ok ? r.json() : {})).then((n) => { mapNames = n || {}; }).catch(() => {});
    function placeName(id) { return mapNames[id] || 'map ' + id; }

    //--- hunger and the bag ---------------------------------------------------

    // The game keeps hunger as experience points: 157 is full, below 58 starves.
    const HUNGER = ['full', 'fed', 'hungry', 'weak with hunger', 'starving'];
    function hunger(actor) {
        const e = actor ? actor.currentExp() : 157;
        return e >= 140 ? 'full' : e >= 108 ? 'fed' : e >= 88 ? 'hungry' : e >= 58 ? 'weak with hunger' : 'starving';
    }
    function isFood(item) {
        return !!item && DataManager.isItem(item) && item.effects.some((e) => e.code === 44 && $dataCommonEvents[e.dataId] && /^FOOD_/.test($dataCommonEvents[e.dataId].name));
    }
    // Food that also makes you ill: anything that adds a state besides the
    // game's own markers for eating a small, medium or large meal (51-53).
    function spoils(item) {
        return item.effects.some((e) => e.code === 21 && e.dataId > 0 && [51, 52, 53].indexOf(e.dataId) < 0);
    }
    // How much a piece of food fills, from the amount its common event adds.
    function filling(item) {
        for (const e of item.effects) {
            const ce = e.code === 44 && $dataCommonEvents[e.dataId];
            const set = ce && ce.list.find((c) => c.code === 122 && c.parameters[0] === 106);
            if (set) return set.parameters[4];
        }
        return 0;
    }
    function bagText() {
        const rows = [];
        for (const it of $gameParty.items()) rows.push('item ' + it.id + ' ' + it.name + ' x' + $gameParty.numItems(it) + (isFood(it) ? ' (food)' : ''));
        for (const w of $gameParty.weapons()) rows.push('weapon ' + w.id + ' ' + w.name);
        for (const a of $gameParty.armors()) rows.push('armor ' + a.id + ' ' + a.name);
        const me = $gameParty.leader();
        const worn = me ? me.equips().filter(Boolean).map((e) => e.name) : [];
        return (rows.length ? rows.join(', ') : 'nothing') + (worn.length ? '. Wearing: ' + worn.join(', ') : '');
    }

    // Using something on yourself the way the game's menu does: effects on
    // you, then whatever common event it runs (food is eaten that way).
    function useOnSelf(item) {
        const me = $gameParty.leader();
        // Food takes effect in a common event a frame later; one thing at a time.
        if (!me || !item || !$gameParty.hasItem(item) || !me.canUse(item) || $gameMap.isEventRunning() || $gameTemp.isCommonEventReserved() || $gamePlayer.isTransferring()) return false;
        const action = new Game_Action(me);
        action.setItemObject(item);
        me.useItem(item);
        action.apply(me);
        action.applyGlobal();
        log('used ' + item.name);
        return true;
    }

    // Eats when hungry: the smallest thing that does the job.
    // Food in the bag, or a crate a few tiles off, is handled without a word.
    // Ask only once there is none and nothing nearby.
    let lastHunger = '';
    let toldHunger = false;
    function keepFed() {
        const me = $gameParty.leader();
        if (!me || me.isDead()) return;
        const h = hunger(me);
        if (h !== lastHunger) {
            if (lastHunger && HUNGER.indexOf(h) > HUNGER.indexOf(lastHunger)) toldHunger = false;
            lastHunger = h;
        }
        if (lastHunger && HUNGER.indexOf(h) >= 2) {
            const food = $gameParty.items().some(isFood);
            const near = !food && foodNearby();
            if (!food && !near && !toldHunger) {
                toldHunger = true;
                note('You are ' + h + '. You have no food. Ask your partner for some, plainly.');
                BOT.lastNoteAt = 0;
            }
        }
        if (me.currentExp() >= 100 || $gameMap.isEventRunning() || $gameMessage.isBusy()) return;
        const room = 157 - me.currentExp();
        const giving = BOT.giving && BOT.giving.item;
        const edible = $gameParty.items().filter((f) => isFood(f) && f !== giving && me.canUse(f));
        // Spoiled things (rotten meat, dirt) only once hunger is worse than they are.
        const desperate = me.currentExp() < 88;
        const clean = edible.filter((f) => !spoils(f));
        const foods = (clean.length || !desperate ? clean : edible).sort((a, b) => filling(a) - filling(b));
        const pick = foods.find((f) => filling(f) >= Math.min(room, 30)) || foods[foods.length - 1];
        if (pick && useOnSelf(pick)) journal('ate ' + pick.name);
    }

    // Tends its own wounds the way a careful player would: binds bleeding,
    // treats infection and poison, and heals only when close to death, since
    // healing is scarce. With nothing to hand it says so, once, to its partner.
    const CURES = [
        { states: [5], items: [8], what: 'bleeding', ask: 'a cloth fragment to bind it', gone: "Bleeding's stopped." },
        { states: [55, 56], items: [94, 135], what: 'infected', ask: 'a green herb', gone: "Infection's gone." },
        { states: [17, 90], items: [52, 135], what: 'poisoned', ask: 'a white vial', gone: "Poison's gone." },
    ];
    const HEALS = [132, 95, 28, 67, 167]; // red herb, blue herb, blue vial, light blue vial, elixir of body
    const toldNeed = new Set();
    let wellAt = 0;
    // A partner about to spend their own herb on this needs to hear it now, not after the remark gap.
    function tellUsed(line) {
        if (BOT.quiet) return;
        if (BOT.language === 'English' || typeof window.fhBrain !== 'function') { speak(line, true); return; }
        think('note', 'Tell your partner, in a few words: ' + line).then((r) => { if (r && r.say) speak(r.say, true); });
    }
    function keepWell() {
        const me = $gameParty.leader();
        if (!me || me.isDead() || $gameParty.inBattle() || $gameMap.isEventRunning() || $gameMessage.isBusy()) return;
        // One thing at a time, with a moment to see whether it worked.
        if (Date.now() - wellAt < 2500) return;
        const used = (it) => { if (!useOnSelf(it)) return false; wellAt = Date.now(); return true; };
        const has = (id) => $gameParty.hasItem($dataItems[id]) && me.canUse($dataItems[id]);
        for (const c of CURES) {
            if (!c.states.some((s) => me.isStateAffected(s))) { toldNeed.delete(c.what); continue; }
            const id = c.items.find(has);
            if (id) { if (used($dataItems[id])) { journal('used ' + $dataItems[id].name + ' on ' + c.what); BOT.aside.push('You just used your ' + $dataItems[id].name + ' on yourself: no longer ' + c.what + '.'); tellUsed('Used my ' + $dataItems[id].name + '. ' + c.gone); return; } }
            if (!toldNeed.has(c.what)) { toldNeed.add(c.what); note('You are ' + c.what + ' and have nothing for it. Ask your partner for ' + c.ask + ', plainly.'); BOT.lastNoteAt = 0; }
        }
        if (me.hp > me.mhp * 0.25) { toldNeed.delete('hurt'); return; }
        const heals = HEALS.filter(has);
        if (heals.length) { const it = $dataItems[heals[0]]; if (used(it)) { journal('used ' + it.name); BOT.aside.push('You just used your ' + it.name + ' on yourself.'); tellUsed('Used my ' + it.name + '.'); return; } }
        // Out on its own, it turns back to whoever sent it rather than die alone where nobody can call it back.
        // Once: a test run's host, or a walker with no way on foot, is sent exploring again at once.
        if (BOT.mode === 'explore' && !options.lead && !toldNeed.has('hurt')) {
            BOT.mode = 'follow';
            const back = (BOT.orderName && peerNamed(BOT.orderName)) || peerById(BOT.orderFrom);
            if (back) stick(back);
            else BOT.with = BOT.orderFrom || 0;
            BOT.explore = null;
            if (BOT.errand && BOT.errand.kind === 'explore') BOT.errand = null;
            journal('turned back, close to death');
            toldNeed.add('hurt');
            note('You are close to death (' + me.hp + '/' + me.mhp + ') and have nothing to heal with, so you stopped exploring and are going back to your partner. Tell them.');
            BOT.lastNoteAt = 0;
            return;
        }
        if (!toldNeed.has('hurt')) { toldNeed.add('hurt'); note('You are close to death (' + me.hp + '/' + me.mhp + ') and have nothing to heal with. Tell your partner.'); BOT.lastNoteAt = 0; }
    }

    // Handing something to a partner: steps beside them first.
    function kindOf(item) {
        return DataManager.isWeapon(item) ? 'weapon' : DataManager.isArmor(item) ? 'armor' : 'item';
    }
    // True while still walking over.
    function handOver() {
        const g = BOT.giving;
        if (!g) return false;
        const peer = Coop.peers.get(g.peer);
        if (!peer || Date.now() > g.until || peer.m !== $gameMap.mapId() || !$gameParty.hasItem(g.item, true)) {
            if (peer && Date.now() > g.until) note('You could not reach ' + peer.name + ' to hand over ' + g.item.name + '.');
            BOT.giving = null;
            return false;
        }
        if (Coop.distanceTo(peer) > 1) return true;
        // Something worn comes off first.
        const me = $gameParty.leader();
        if (!$gameParty.hasItem(g.item, false) && me) {
            const slot = me.equips().indexOf(g.item);
            if (slot >= 0) me.changeEquip(slot, null);
        }
        if ($gameParty.hasItem(g.item, false)) {
            $gameParty.loseItem(g.item, 1);
            Coop.sendTo(peer.id, 'give', { kind: kindOf(g.item), id: g.item.id });
            if (Coop.parkSoon) Coop.parkSoon();
            log('handed ' + g.item.name + ' to ' + peer.name);
        }
        BOT.giving = null;
        return false;
    }

    // What ails it right now (infected, bleeding, a limb gone...). The game's
    // internal machinery is named in capitals and left out.
    function conditionsOf(actor) {
        return actor.states().map((st) => st.name).filter((n) => n && n !== n.toUpperCase());
    }
    let lastConditions = null;
    function watchConditions() {
        const me = $gameParty.leader();
        if (!me) return;
        const now = conditionsOf(me);
        if (lastConditions) {
            const gained = now.filter((n) => lastConditions.indexOf(n) < 0);
            const lost = lastConditions.filter((n) => now.indexOf(n) < 0);
            if (gained.length) note('You are now: ' + gained.join(', ') + '.');
            if (lost.length) note('You are no longer: ' + lost.join(', ') + '.');
        }
        lastConditions = now;
    }

    // What roams near it: the game's chasing events (they start a fight on
    // touch), named as the map names them, with how far off they are.
    function enemiesInSight() {
        // Between maps the old events are still listed while $dataMap is not loaded, or is the next map.
        // (A timer reads this: once mid-transfer it hit an event id the next map has not got, a crash.)
        if (!window.$gameMap || !window.$dataMap || !(SceneManager._scene instanceof Scene_Map) || $gamePlayer.isTransferring()) return [];
        const out = [];
        for (const ev of $gameMap.events()) {
            if (ev._erased || ev._trigger !== 2 || !ev.characterName() || ev.isTransparent()) continue;
            const page = ev.page();
            if (!page || !page.list.some((c) => c.code === 301)) continue;
            const d = Math.abs(ev.x - $gamePlayer.x) + Math.abs(ev.y - $gamePlayer.y);
            if (d > 8) continue;
            const raw = String(ev.event().name || '');
            const name = /^ev\d*$/i.test(raw) ? 'something' : raw.replace(/[_\d]+$/, '').replace(/_/g, ' ').toLowerCase() || 'something';
            out.push({ d, text: name + ' ' + d + ' steps away' });
        }
        return out.sort((a, b) => a.d - b.d).slice(0, 4).map((o) => o.text);
    }

    // What this body can actually do. Said so it stops agreeing to the rest.
    function limitsText() {
        return 'You can follow, wait, join a party, explore, give, and use an item on yourself. In a fight you can guard, attack a part, use a skill, or use an item. You cannot climb, jump, open a menu, equip, or stay still in a fight.';
    }

    function inFight() {
        const scene = SceneManager._scene;
        if (scene && (scene instanceof Scene_Battle || scene instanceof Scene_CoopSpectate)) return true;
        if (Coop.battle && Coop.battle.role) return true;
        const who = leader();
        return !!(who && who.st === 'battle');
    }

    // A fight order is only one this body is in. The leader fighting nearby is not that.
    function ordersInFight() {
        const scene = SceneManager._scene;
        if (scene instanceof Scene_Battle || scene instanceof Scene_CoopSpectate) return true;
        return !!(Coop.battle && Coop.battle.role);
    }

    // A rolling memory of what this run already did, so the next reply does not do it again.
    function journal(line) {
        const text = String(line || '').replace(/\s+/g, ' ').trim();
        if (!text) return;
        BOT.journal.push(text.slice(0, 140));
        if (BOT.journal.length > 10) BOT.journal.splice(0, BOT.journal.length - 10);
    }

    function thingName(ev, fallback) {
        const raw = String(ev && ev.event ? ev.event().name : '');
        const name = /^ev\d*$/i.test(raw) ? '' : raw.replace(/[_\d]+$/g, '').replace(/_/g, ' ').trim().toLowerCase();
        return name || fallback;
    }

    function isTrapGraphic(ev) {
        if (!ev || ev._erased) return false;
        const page = ev.page && ev.page();
        const graphic = (page && page.image && page.image.characterName) || (ev.characterName && ev.characterName()) || '';
        return /beartrap|spike_trap/i.test(graphic);
    }

    // A bed offers rest. The blanket on some of them is loot; the bed itself is not searched on a whim.
    function isBed(ev) {
        const page = ev && ev.page && ev.page();
        if (!page || ev._erased || !ev.isTriggerIn([0])) return false;
        return page.list.some((c) => (c.code === 102 && (c.parameters[0] || []).some((s) => /rest/i.test(String(s)))) || (c.code === 401 && /\bbed\b/i.test(String(c.parameters[0] || ''))));
    }

    // A command that adds to the bag. Gold takes its operation first, items and gear second; a
    // spent item (the Tinderbox, the Explosive Vial: a Yes/No that defaults to Yes) is not loot.
    function gives(c, i, list) {
        if (!((c.code === 125 && c.parameters[0] === 0) || ((c.code === 126 || c.code === 127 || c.code === 128) && c.parameters[1] === 0))) return false;
        // A swap is not loot: every guard's remains hold Soul stone -> Lesser soul, on the page for good.
        for (let j = i - 1; list && j >= 0 && list[j].indent >= c.indent; j--) {
            if (list[j].indent === c.indent && list[j].code === 126 && list[j].parameters[1] === 1) return false;
        }
        return true;
    }
    function pageGives(page) {
        return !!page && page.list.some(gives);
    }

    // The leader is in a bed's menu or its event, standing on that bed.
    function leaderResting() {
        const who = leader();
        if (!who || !window.$gameMap || who.m !== $gameMap.mapId()) return false;
        if (who.st !== 'event' && who.st !== 'menu') return false;
        return $gameMap.events().some((ev) => isBed(ev) && Math.abs(ev.x - who.x) + Math.abs(ev.y - who.y) <= 1);
    }

    function canReach(x, y, eventId, adjacent) {
        if (!window.$gamePlayer) return false;
        const d = Math.abs(x - $gamePlayer.x) + Math.abs(y - $gamePlayer.y);
        if (d > SIGHT) return false;
        if (d === 0) return true;
        if (!window.$dataMap || !Nav.path) return false;
        const steps = Nav.path(x, y, eventId || 0, !!adjacent);
        return !!steps && steps.length <= SIGHT;
    }

    // What is in sight on this map: nearest first, a handful. The nearest unsearched
    // container and the nearest circle stay on the list, so a row of doors cannot hide them.
    function sightList() {
        if (!window.$gameMap || !window.$dataMap || !(SceneManager._scene instanceof Scene_Map) || $gamePlayer.isTransferring()) return [];
        if ($gameMap.mapId()) BOT.beenMaps.add($gameMap.mapId());
        const pool = [];
        const seen = new Set();
        const add = (row) => { if (!seen.has(row.id)) { seen.add(row.id); pool.push(row); } };
        for (const ev of lootHere()) {
            if (isTrapGraphic(ev) || isBed(ev)) continue;
            const d = Math.abs(ev.x - $gamePlayer.x) + Math.abs(ev.y - $gamePlayer.y);
            if (d > SIGHT || !canReach(ev.x, ev.y, ev.eventId(), ev.isNormalPriority())) continue;
            const label = thingName(ev, 'body');
            add({ id: 'b' + ev.eventId(), kind: 'loot', ev: ev.eventId(), x: ev.x, y: ev.y, d, label, text: 'b' + ev.eventId() + ' ' + label });
        }
        for (const ev of $gameMap.events()) {
            if (!ev || ev._erased || isTrapGraphic(ev)) continue;
            if (Coop.world && Coop.world.othersScene(ev)) continue;
            const sw = Coop.circleSwitchOf && Coop.circleSwitchOf(ev.event());
            if (!sw) continue;
            const d = Math.abs(ev.x - $gamePlayer.x) + Math.abs(ev.y - $gamePlayer.y);
            if (d > SIGHT || !canReach(ev.x, ev.y, ev.eventId(), ev.isNormalPriority())) continue;
            const spent = !!$gameSwitches.value(sw);
            add({ id: 'c' + ev.eventId(), kind: 'circle', ev: ev.eventId(), x: ev.x, y: ev.y, d, label: 'ritual circle', text: 'c' + ev.eventId() + ' ritual circle ' + (spent ? 'spent' : 'unspent') });
        }
        for (const ev of $gameMap.events()) {
            if (!ev || ev._erased || isTrapGraphic(ev) || !isBed(ev)) continue;
            if (Coop.world && Coop.world.othersScene(ev)) continue;
            const d = Math.abs(ev.x - $gamePlayer.x) + Math.abs(ev.y - $gamePlayer.y);
            if (d > SIGHT || !canReach(ev.x, ev.y, ev.eventId(), ev.isNormalPriority())) continue;
            add({ id: 'r' + ev.eventId(), kind: 'bed', ev: ev.eventId(), x: ev.x, y: ev.y, d, label: 'bed', text: 'r' + ev.eventId() + ' bed' });
        }
        for (const ex of Nav.exits($dataMap, $gameMap.mapId())) {
            if (BOT.beenMaps.has(ex.to) || trapAt(ex.x, ex.y)) continue;
            const ev = $gameMap.event(ex.ev);
            if (!ev || ev._erased || isTrapGraphic(ev)) continue;
            if (Coop.world && Coop.world.othersScene(ev)) continue;
            const d = Math.abs(ex.x - $gamePlayer.x) + Math.abs(ex.y - $gamePlayer.y);
            if (d > SIGHT || !canReach(ex.x, ex.y, ex.ev, ev.isNormalPriority())) continue;
            add({ id: 'd' + ex.ev, kind: 'door', ev: ex.ev, x: ex.x, y: ex.y, d, to: ex.to, label: 'door', text: 'd' + ex.ev + ' door' });
        }
        for (const ev of $gameMap.events()) {
            if (!ev || ev._erased || isTrapGraphic(ev) || !ev.characterName() || ev.isTransparent() || !ev.isTriggerIn([0])) continue;
            const page = ev.page();
            if (!page || page.list.some((c) => c.code === 301)) continue;
            if (!page.list.some((c) => c.code && c.code !== 108 && c.code !== 408)) continue;
            if (isBed(ev) || pageGives(page)) continue;
            if (Coop.circleSwitchOf && Coop.circleSwitchOf(ev.event())) continue;
            if (Coop.world && Coop.world.othersScene(ev)) continue;
            const d = Math.abs(ev.x - $gamePlayer.x) + Math.abs(ev.y - $gamePlayer.y);
            if (d > SIGHT || !canReach(ev.x, ev.y, ev.eventId(), ev.isNormalPriority())) continue;
            const label = thingName(ev, 'someone');
            add({ id: 'n' + ev.eventId(), kind: 'npc', ev: ev.eventId(), x: ev.x, y: ev.y, d, label, text: 'n' + ev.eventId() + ' ' + label });
        }
        pool.sort((a, b) => a.d - b.d || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
        const loot = pool.find((s) => s.kind === 'loot');
        const circle = pool.find((s) => s.kind === 'circle');
        const rest = pool.filter((s) => s !== loot && s !== circle);
        return [loot, circle].filter(Boolean).concat(rest).slice(0, 8).sort((a, b) => a.d - b.d || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    }

    // While following, a goal may not drag it off. Exploring has no leash.
    function tooFarFromLeader(x, y) {
        if (BOT.mode === 'explore' || BOT.mode === 'wait') return false;
        if (BOT.mode !== 'follow' && !Coop.partyLeader) return false;
        const who = leader();
        if (!who || !who.m || !window.$gameMap || who.m !== $gameMap.mapId()) return true;
        return Math.abs(x - who.x) + Math.abs(y - who.y) > GOAL_LEASH;
    }

    // A goal id from the latest brief. A circle is never taken up: it is only named.
    function acceptGoal(id) {
        if (!id || inFight() || BOT.deadSilent || Coop.dead || BOT.mode === 'wait' || BOT.errand) return;
        const hit = sightList().find((s) => s.id === String(id));
        if (!hit || hit.kind === 'circle') return;
        if (hit.kind === 'door' && BOT.mode !== 'explore') {
            const who = leader();
            if (!who || hit.to !== who.m) return;
        }
        if (hit.kind === 'bed' && !leaderResting()) return;
        if (tooFarFromLeader(hit.x, hit.y)) return;
        BOT.forage = null;
        BOT.goal = { id: hit.id, kind: hit.kind, ev: hit.ev, map: $gameMap.mapId(), x: hit.x, y: hit.y, to: hit.to || 0, label: hit.label, tries: 0, steps: null };
    }

    function peerById(id) {
        if (id == null || id === '' || !Coop.peers) return null;
        return Coop.peers.get(id) || Coop.peers.get(Number(id)) || Coop.peers.get(String(id)) || null;
    }
    function peerNamed(name) {
        if (!name || /^Player \d+$/.test(name) || !Coop.peers) return null;
        const want = String(name).toLowerCase();
        for (const p of Coop.peers.values()) if (p.name && p.name.toLowerCase() === want && !/^Player \d+$/.test(p.name)) return p;
        return null;
    }
    function stick(peer) {
        if (!peer) { BOT.with = 0; BOT.withName = ''; withMissed = 0; return; }
        BOT.with = peer.id;
        if (peer.name && !/^Player \d+$/.test(peer.name)) BOT.withName = peer.name;
        withMissed = 0;
    }
    // A dropped line comes back under a new id. The order is off the list at once (they did leave)
    // and put back if that name returns before the wait is over.
    const orderHold = new Map();
    const ORDER_FOR = 20000;
    function reclaimOrders() {
        const now = Date.now();
        for (const [name, held] of orderHold) {
            if (now - held.at >= ORDER_FOR) { orderHold.delete(name); continue; }
            const p = peerNamed(name);
            if (!p || p.bot || !p.st || p.st === 'dead') continue;
            if (p.st === 'title') {
                if (p._inWorld) orderHold.delete(name); // they went back to the title on purpose
                continue;
            }
            BOT.orders[String(p.id)] = held.order;
            if (held.from) { BOT.orderFrom = p.id; BOT.orderName = p.name; }
            orderHold.delete(name);
        }
    }
    // A player who has left is not still giving orders.
    function pruneOrders() {
        if (!BOT.orders) BOT.orders = {};
        reclaimOrders();
        for (const id of Object.keys(BOT.orders)) {
            const p = peerById(id);
            if (!p || p.bot || !p.st || p.st === 'title') delete BOT.orders[id];
        }
    }
    Coop.on('leave', function (peer) {
        if (!peer || peer.id == null || !BOT.orders) return;
        const key = String(peer.id);
        const o = BOT.orders[key];
        delete BOT.orders[key];
        const name = (o && o.name) || peer.name;
        if (o && name && !/^Player \d+$/.test(name)) orderHold.set(name.toLowerCase(), { order: o, at: Date.now(), from: String(BOT.orderFrom) === key });
        if (String(BOT.orderFrom) === key) {
            if (name && !/^Player \d+$/.test(name)) BOT.orderName = name;
            BOT.orderFrom = 0;
        }
    });
    function ago(at) {
        const s = Math.max(0, Math.round((Date.now() - (at || Date.now())) / 1000));
        if (s < 60) return s + ' s ago';
        const m = Math.round(s / 60);
        if (m < 60) return m + ' min ago';
        return Math.round(m / 60) + ' h ago';
    }
    // Who this body is actually with, said so a second order can be weighed against it.
    function commitment() {
        if (BOT.mode === 'wait') {
            const n = BOT.waitFor && peerById(BOT.waitFor.id);
            return n ? 'You wait where ' + n.name + ' told you.' : 'You are waiting.';
        }
        if (Coop.partyLeader) {
            const p = peerById(Coop.partyLeader);
            if (p) return 'You are walking in ' + p.name + "'s party.";
        }
        if (BOT.mode === 'explore') return 'You are exploring on your own.';
        if (BOT.mode === 'follow') {
            const who = leader();
            return who ? 'You are following ' + who.name + '.' : '';
        }
        return '';
    }
    function ordersLine() {
        pruneOrders();
        const list = [];
        for (const id of Object.keys(BOT.orders)) {
            const o = BOT.orders[id];
            if (!o) continue;
            const p = peerById(id);
            list.push({ at: o.at || 0, name: (p && p.name) || o.name || 'Someone', text: o.text || o.kind || 'something' });
        }
        if (!list.length) return '';
        list.sort((a, b) => a.at - b.at);
        const now = commitment();
        return 'Orders: ' + list.map((o) => o.name + ' (' + ago(o.at) + '): ' + o.text).join('. ') + '.' + (now ? ' ' + now : '');
    }
    const STANCE = { wait: 1, follow: 1, party: 1, explore: 1 };
    function orderWords(raw, kind) {
        const t = String(raw || '').replace(/\s+/g, ' ').trim().replace(/^(?:hey |ok |yo |oi )?(?:[A-Za-z][\w']{0,16},\s*)+/i, '').trim();
        return (t || kind || '').slice(0, 80);
    }
    // Newest stance wins. Overriding someone else's standing order is said once, naming both.
    function noteOrder(peer, kind, raw, at) {
        if (!peer || peer.bot || !kind) return '';
        if (!BOT.orders) BOT.orders = {};
        at = at || Date.now();
        const prev = BOT.orderFrom;
        const old = prev && String(prev) !== String(peer.id) ? BOT.orders[String(prev)] : null;
        // A fight, quiet or use order does not replace the stance this player left on record.
        const mine = BOT.orders[String(peer.id)];
        if (STANCE[kind] || !mine || !STANCE[mine.kind]) BOT.orders[String(peer.id)] = { name: peer.name, kind: kind, text: orderWords(raw, kind), at: at };
        let line = '';
        if (STANCE[kind] && old && old.name && old.name !== peer.name && STANCE[old.kind]) {
            const go = kind === 'wait' ? 'Waiting here. ' : kind === 'explore' ? 'Looking around. ' : 'Following ' + peer.name + '. ';
            line = go + old.name + ", I'm off.";
        }
        if (STANCE[kind]) { BOT.orderFrom = peer.id; BOT.orderName = peer.name; BOT.stanceAt = at; }
        return line;
    }
    // Latin letters, plus Russian ones so "Энки" is Enki. Used only when a line is named.
    const CYRILLIC = { а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z', и: 'i', й: 'i', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'h', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'sh', ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya' };
    function foldName(s) {
        const raw = String(s || '').toLowerCase().replace(/['’]/g, '');
        let t = '';
        for (const ch of raw) t += Object.prototype.hasOwnProperty.call(CYRILLIC, ch) ? CYRILLIC[ch] : ch;
        t = t.replace(/[^a-z0-9]+/g, '');
        if (t === 'darse') return 'darce';
        if (t === 'kahara') return 'cahara';
        if (t === 'klod') return 'claude';
        return t;
    }
    function foldLine(s) {
        const raw = String(s || '').toLowerCase().replace(/['’]/g, '');
        let t = '';
        for (const ch of raw) {
            if (Object.prototype.hasOwnProperty.call(CYRILLIC, ch)) t += CYRILLIC[ch];
            else t += /[a-z0-9]/.test(ch) ? ch : ' ';
        }
        return t.replace(/\s+/g, ' ').trim();
    }
    function mentionsName(text, name) {
        const esc = String(name || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        if (esc && new RegExp('(^|[^\\p{L}\\p{N}])' + esc + '(?![\\p{L}\\p{N}])', 'iu').test(text)) return true;
        const who = foldName(name);
        return !!who && new RegExp('(?:^| )' + who + '(?: |$)').test(foldLine(text));
    }
    function addressSay(peer, say) {
        let text = String(say || '').trim();
        if (!text || !peer || !peer.name) return text;
        const esc = String(peer.name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        // One name to a line: drop a closing ", Name" if the line opens with it, or if
        // it is this partner's own name echoed back ("following you, Claude").
        const tail = /,\s*([^,.!?]+)([.!?]*)$/.exec(text);
        if (tail) {
            const who = foldName(tail[1]);
            const head = text.slice(0, tail.index);
            const peerFold = foldName(peer.name);
            const own = who && who !== peerFold && (namesOfMine().indexOf(who) >= 0 || [Coop.name, BOT.character, CALLED[BOT.character], 'Claude'].filter(Boolean).some((n) => foldName(n) === who));
            const twice = who === peerFold && mentionsName(head, peer.name);
            if (who && (own || twice)) text = head + (tail[2] || '.');
        }
        const people = humans().filter((p) => p.st && p.st !== 'title');
        if (people.length < 2) return text;
        if (mentionsName(text, peer.name)) return text;
        const rest =/^[A-Z]/.test(text) && !/^I\b/.test(text) ? text.charAt(0).toLowerCase() + text.slice(1) : text;
        return peer.name + ', ' + rest;
    }
    function situation() {
        const me = window.$gameParty && $gameParty.leader();
        const rows = [];
        const dead = Coop.dead || (me && me.isDead());
        if (dead) rows.push('DEAD. You are dead.');
        else if (me && window.$gameMap) {
            const waitName = BOT.mode === 'wait' && BOT.waitFor && peerById(BOT.waitFor.id);
            const followWho = BOT.mode === 'follow' && !Coop.partyLeader && leader();
            rows.push('You: ' + me.name() + ', ' + me.hp + '/' + me.mhp + ' HP, Mind ' + me.mp + '/' + me.mmp + (me.mp < me.mmp * 0.35 ? ' (your mind is going)' : '') + ', ' + hunger(me) + ', in ' + placeName($gameMap.mapId()) + (BOT.mode === 'wait' ? (waitName ? ', you wait where ' + waitName.name + ' told you' : ', waiting where told') : '') + (followWho ? ', you follow ' + followWho.name : '') + (BOT.errand && BOT.errand.kind === 'circle' ? ', on your way to a ritual circle' : '') + (BOT.mode === 'explore' ? ', exploring on your own' : '') + (Coop.partyLeader && Coop.peers.has(Coop.partyLeader) ? ', walking in ' + Coop.peers.get(Coop.partyLeader).name + "'s party" : '') + (BOT.quiet ? ', keeping quiet' : '') + '.');
            rows.push('Your condition: ' + (conditionsOf(me).join(', ') || 'nothing wrong') + '. Your bag: ' + bagText() + '.');
        }
        rows.push(limitsText());
        for (const p of humans()) {
            if (!p.st || p.st === 'title') { rows.push(p.name + ' is not in the dungeon.'); continue; }
            const where = window.$gameMap && p.m === $gameMap.mapId() ? (Coop.distanceTo(p) <= 6 ? 'beside you' : 'nearby') : 'in ' + placeName(p.m);
            rows.push(p.name + (p.an ? ' (' + p.an + ')' : '') + ': ' + (p.st === 'dead' ? 'DEAD' : p.hp + '/' + p.mhp + ' HP') + (p.st === 'battle' ? ', IN A FIGHT' : '') + ', ' + where + '.');
        }
        const told = ordersLine();
        if (told) rows.push(told);
        const seen = enemiesInSight();
        rows.push(seen.length ? 'Enemies in sight: ' + seen.join(', ') + '.' : 'No enemy in sight.');
        if (!dead && window.$gameMap && SceneManager._scene instanceof Scene_Map) {
            const around = sightList();
            rows.push(around.length ? 'Around you: ' + around.map((s) => s.text).join(', ') + '.' : 'Around you: nothing.');
            if (BOT.journal.length) rows.push('So far: ' + BOT.journal.join(' | ') + '.');
        }
        return rows.join(' ');
    }

    BOT.situationText = situation;
    BOT.addressSay = addressSay;
    BOT.pageGives = pageGives;

    // Every so often, what happened goes to the model, which may remark on it.
    setInterval(function () {
        if (!BOT.notes.length || Date.now() - BOT.lastNoteAt < NOTE_GAP || !Coop.world.live || Coop.dead || BOT.deadSilent || inFight()) return;
        BOT.lastNoteAt = Date.now();
        const text = BOT.notes.splice(0).join('\n') + '\n' + situation() + '\nRemark only if it is worth it.';
        think('note', text).then((r) => {
            // A need is said even soon after another line; only "quiet" holds it.
            if (!r) {
                const need = plainNote(text);
                const meNow = window.$gameParty && $gameParty.leader();
                const askFood = /out of food/.test(need || '');
                // Said only once hunger is still bad and nothing edible is in the bag or within reach.
                const eased = !meNow || HUNGER.indexOf(hunger(meNow)) < 2 || $gameParty.items().some(isFood) || foodNearby();
                if (need && !BOT.quiet && !(askFood && eased)) speak(need, true);
                return;
            }
            if (r.say) speak(r.say, false);
            if (r.use) obey({ use: r.use }, null);
            else if (r.goal) acceptGoal(r.goal);
        });
    }, 1000);

    //--- who to stay with -----------------------------------------------------

    // Still in the room, and they meant to go: the title or dead, after we had seen them in the dungeon.
    function meantToLeave(peer) {
        return !!(peer && peer._inWorld && (peer.st === 'title' || peer.st === 'dead'));
    }
    // The player to stick to: a named one if asked for, else a person in the world.
    function leader() {
        if (options.lead) return null; // the host follows nobody
        reclaimOrders();
        const inWorld = Coop.others().filter((p) => p.st && p.st !== 'title');
        if (options.follow) {
            const named = inWorld.find((p) => p.name.toLowerCase() === options.follow.toLowerCase());
            if (named) { stick(named); return named; }
            const gone = peerNamed(options.follow);
            if (meantToLeave(gone)) { withMissed = 0; return null; }
            // A short drop comes back under a new id. Don't switch to someone else, and don't go home.
            withMissed = withMissed || Date.now();
            return null;
        }
        const people = inWorld.filter((p) => !p.bot);
        // follow / party stick to the one who said it, not whoever joined first. Dead, they wait for a
        // circle; meanwhile it stays with whoever is still on their feet.
        if (BOT.with || BOT.withName) {
            const named = (BOT.with && inWorld.find((p) => p.id === BOT.with))
                || (BOT.withName && inWorld.find((p) => p.name.toLowerCase() === String(BOT.withName).toLowerCase()));
            if (named && (named.st !== 'dead' || !people.some((p) => p.st !== 'dead'))) { stick(named); return named; }
            if (!named) {
                const still = peerNamed(BOT.withName) || peerById(BOT.with);
                if (meantToLeave(still)) withMissed = 0;
                else {
                    withMissed = withMissed || Date.now();
                    if (Date.now() - withMissed < ORDER_FOR) return null;
                }
            }
        }
        return people.find((p) => p.st !== 'dead') || people[0] || inWorld.find((p) => p.st !== 'dead') || null;
    }

    function freeCharacter() {
        const taken = new Set();
        for (const p of Coop.others()) for (const id of p.ini || []) taken.add(id);
        const order = [BOT.wanted, 'knight', 'outlander', 'priest', 'mercenary'].filter(Boolean);
        return order.find((name) => CHARACTERS[name] && !taken.has(CHARACTERS[name].initial) && !BOT.refused.has(name)) || null;
    }

    // Someone took this character a moment earlier (two partners called in
    // together, or a player who had not shown it yet). Left alone it would play
    // on in a world of its own; it goes back and comes in as somebody else.
    BOT.refused = new Set();
    Coop.on('worldclash', function (msg) {
        if (!BOT.character) return;
        BOT.refused.add(BOT.character);
        if (BOT.refused.size >= Object.keys(CHARACTERS).length) BOT.refused.clear(); // try them all again
        if (BOT.wanted === BOT.character) BOT.wanted = '';
        log(msg.name + ' already plays the ' + BOT.character + '; coming in as someone else');
        BOT.character = '';
        BOT.joinedAt = 0;
        SceneManager.goto(Scene_Title);
    });

    // Skips the intro: becomes the character, fed as the intro would have
    // left them, and appears beside the leader.
    BOT.join = function () {
        // Sent home, or already dead: never a fresh character over that body.
        if (BOT.leaving || Coop.dead) return false;
        const who = leader();
        const name = freeCharacter();
        if (!who || !who.m || !name) return false;
        const c = CHARACTERS[name];
        BOT.character = name;
        DataManager.setupNewGame();
        for (const id of [c.select, c.initial, c.soul]) $gameSwitches._data[id] = true;
        $gameParty._actors = [c.actor];
        const actor = $gameActors.actor(c.actor);
        actor.changeExp(actor.currentExp() + 99, false);
        if (options.story && STORY[name]) actor.setName(STORY[name]);
        // What the intro would have handed over.
        $gameParty.gainItem($dataItems[5], 1); // Torch
        $gamePlayer.refresh();
        // A new game starts with the player invisible; the intro this bot
        // skips is what normally reveals them.
        $gamePlayer.setTransparent(false);
        Coop.transferTo(who, 2);
        SceneManager.goto(Scene_Map);
        BOT.joinedAt = Date.now();
        BOT.needStart = true;
        BOT.mode = 'follow';
        // No model behind it: say so once, plainly, so silence is not mistaken for a fault.
        if (options.brainless && !BOT.toldBrainless) {
            BOT.toldBrainless = true;
            setTimeout(() => Coop.say('(No AI model is connected, so I follow and fight but cannot talk. The README says how to connect one.)'), 4000);
        }
        log('joining ' + who.name + ' as the ' + name);
        if (window.fhBrainCharacter) window.fhBrainCharacter(name);
        return true;
    };

    // The way a person comes in (options.lead, options.intro): New Game and
    // the game's own opening, as a character nobody has taken.
    BOT.start = function () {
        const scene = SceneManager._scene;
        const name = freeCharacter();
        if (!(scene instanceof Scene_Title) || !name) return false;
        BOT.character = name;
        BOT.joinedAt = Date.now();
        BOT.intro = true;
        log('New Game, to play the ' + name);
        if (window.fhBrainCharacter) window.fhBrainCharacter(name);
        scene.commandNewGame();
        return true;
    };

    // The opening, played through: the character picker (map 10, EV004 reads
    // left/right/ok into variable 9), the name screen, then questions and text.
    const PICKER = { mercenary: 1, knight: 2, priest: 3, outlander: 4 };
    function introStep(scene) {
        if (scene instanceof Scene_Name) {
            const w = scene._inputWindow;
            if (w && w.active) { w.select(89); press('ok'); } // the name screen's OK
            return true;
        }
        if (!(scene instanceof Scene_Map) || !window.$gameMap) return false;
        // While the picker is up the action key picks whoever is shown, so it
        // is only pressed once the wanted one is.
        if ($gameMap.mapId() === 10 && $gameSwitches.value(296) && !$gameSwitches.value(214)) {
            const want = PICKER[BOT.character];
            press($gameVariables.value(9) === want ? 'ok' : 'right');
            return true;
        }
        if ($gameMessage.isChoice()) { chooseInDialogue(scene); return true; }
        if ($gameMessage.isBusy()) {
            BOT.msgSince = BOT.msgSince || Date.now();
            if (Date.now() - BOT.msgSince > 400) { press('ok'); BOT.msgSince = 0; }
            return true;
        }
        // Between texts the opening waits for the action key now and then.
        press('ok');
        return true;
    }

    // Which protagonist the loaded party leads with.
    function characterOf(actorId) {
        return Object.keys(CHARACTERS).find((k) => CHARACTERS[k].actor === actorId) || '';
    }
    function becameCharacter() {
        const name = characterOf($gameParty._actors[0]);
        if (!name) return;
        BOT.character = name;
        if (options.story && STORY[name]) { const me = $gameParty.leader(); if (me) me.setName(STORY[name]); }
        if (window.fhBrainCharacter) window.fhBrainCharacter(name);
    }

    // Coming back to a run rather than starting over, the way a person would:
    //   dropped out a moment ago   carry on from there (the R at the title)
    //   the run goes on another day   Continue, on its own save from that run
    // Only with neither does it turn up as somebody new.
    Coop.on('parked', function (msg) { BOT.parked = !!msg.has; BOT.parkKnown = true; });
    // The host hands its park over once, so a slow line (a big save at 4 Mbit takes seconds) is waited for.
    // Back from home alive, it joins the player; dead, it stays where it fell.
    Coop.on('parkdata', function (msg) { BOT.awaitPark = 0; BOT.fromHome = !!(msg && msg.home && msg.droppedAs !== 'dead'); });
    // This is put in once the title is up, so the title's own question may already have been answered.
    if (Coop.connected && Coop.name) Coop.send({ t: 'park?' });
    BOT.comeBack = function () {
        if (BOT.parked) {
            BOT.parked = false;
            BOT.joinedAt = Date.now();
            BOT.cameBack = 'park';
            BOT.awaitPark = Date.now();
            Coop.send({ t: 'park!' });
            log('carrying on from where I dropped out');
            return true;
        }
        const on = Coop.world.on;
        if (!on) return false;
        const slots = Coop.world.slotsOf(on.runId);
        const stamps = Object.keys(slots).map(Number).sort((a, b) => b - a);
        const stamp = slots[on.stamp] ? on.stamp : stamps[0];
        const key = on.runId + ':' + stamp;
        if (!stamp || BOT.triedSave === key) return false;
        BOT.triedSave = key;
        BOT.joinedAt = Date.now();
        if (!DataManager.loadGame(slots[stamp])) return false;
        BOT.cameBack = 'save';
        SceneManager.goto(Scene_Map);
        $gameSystem.onAfterLoad();
        log('carrying on our run from my save (slot ' + slots[stamp] + ')');
        return true;
    };

    function press(name) {
        if (Date.now() - BOT.lastPress < 320) return;
        BOT.lastPress = Date.now();
        Input._currentState[name] = true;
        setTimeout(function () { Input._currentState[name] = false; }, 110);
    }

    //--- fights -----------------------------------------------------------------

    function briefText(brief, err) {
        const rows = [];
        rows.push('Turn ' + brief.turn + '. You choose for ' + brief.you + '.' + (err ? ' Your last choice could not be used (' + err + '); choose again.' : ''));
        rows.push('Your side: ' + brief.allies.map((a) => a.i + ' ' + a.name + (a.player ? ' (' + a.player + ')' : '') + ' ' + a.how + ' ' + a.hp + '/' + a.mhp + (a.states.length ? ' [' + a.states.join(', ') + ']' : '')).join('; '));
        rows.push('Enemies: ' + brief.enemies.map((e) => e.i + ' ' + e.name + ' ' + e.how + (e.states.length ? ' [' + e.states.join(', ') + ']' : '') + (e.strikes ? ' (attacks)' : '') + (e.inflicts && e.inflicts.length ? ' (its blows give ' + e.inflicts.join(', ') + ' even through a guard)' : '') + (e.ends ? ' (bring it down and the enemy falls)' : '') + (e.pullsBack ? ' (it grabs every turn until it is hurt at all: then it pulls back)' : '') + (e.jam === 'hit' ? ' (heals to full; one hit jams it to expose the main part)' : e.jam === 'skip' ? ' (heals to full, already jammed: do not hit)' : '') + (e.hit === 0 ? ' (out of weapon reach: plain attacks miss)' : '') + ' ' + e.hit + '% to hit, about ' + Math.max(1, Math.round(e.blows)) + ' blows').join('; '));
        if (brief.log.length) rows.push('Lately: ' + brief.log.join(' / '));
        const opts = ['attack with ' + brief.attack.weapon + ' (target an enemy number)', 'guard'];
        for (const k of brief.skills) if (k.usable) opts.push('skill ' + k.id + ' ' + k.name + (k.about ? ': ' + k.about : ''));
        for (const it of brief.items) opts.push('item ' + it.id + ' ' + it.name + ' x' + it.count + (it.about ? ': ' + it.about : ''));
        rows.push('Options: ' + opts.join(' | '));
        if (brief.grab && brief.guarded) rows.push('"' + brief.grab + '" comes this turn, but ' + brief.guarded + ' is guarding, which makes it miss for everyone. No need to guard.');
        else if (chantDue(brief)) rows.push('The chant comes this turn: guard now or it can kill the whole party.');
        else if (windUp(brief)) rows.push('Wind-up: "' + brief.grab + '" comes this turn, and only a guard in this turn makes it miss. Guard.');
        if (BOT.fightOrder) {
            const o = BOT.fightOrder;
            const what = o.kind === 'guard' ? 'guard' : o.kind === 'item' ? 'use ' + (o.what || 'that') : 'the ' + (o.what || 'part');
            rows.push((o.by || 'Your partner') + ' told you: ' + what + '. Do that unless it would get you killed.');
        }
        rows.push(limitsText());
        rows.push('Target numbers: enemy number for attacks, your-side number for help. Reply {"do","id","target","say"}.');
        return rows.join('\n');
    }

    // Rules of thumb when there is no answer, the way players fight: heal
    // whoever on our side is about to die, finish a part that is nearly off,
    // take the head only when it is easy to hit (a guard's is, once both legs
    // are off), else the parts that strike, then the body. On a guard that is
    // the cleaver arm, the stinger, then the torso, as players fight it.
    // The chant that kills unless someone guards comes this turn, and no player has chosen to guard yet.
    function chantDue(brief) {
        return /chant/i.test(brief.grab || '') && !brief.guarded;
    }
    function sayChant() {
        if (BOT.chantSaid) return;
        BOT.chantSaid = true;
        speak('Guard now, the chant!', true);
    }
    // A wind-up is a grab coming this turn (brief.grab) that no player is guarding against yet: one
    // guard covers everyone. Its line shows only as it lands; any line that trails off, in the log, is
    // past or filler.
    function windUp(brief) {
        return !!brief.grab && !brief.guarded;
    }
    function fallbackPick(brief) {
        // The chant, then a real wind-up: both override an attack order. A guard order is below.
        if (chantDue(brief)) { sayChant(); return { do: 'guard' }; }
        if (windUp(brief)) return { do: 'guard' };
        const order = BOT.fightOrder;
        if (order && order.kind === 'guard') return { do: 'guard' };
        if (order && order.kind === 'attack' && order.what) {
            const want = String(order.what).toLowerCase();
            const hit = brief.enemies.filter((e) => e.how !== 'gone').find((e) => e.name.toLowerCase().indexOf(want) >= 0);
            if (hit) return { do: 'attack', target: hit.i };
        }
        // An item or a skill was asked for once. A part or a guard stands until the fight ends.
        if (order && (order.kind === 'item' || order.kind === 'skill') && order.what) {
            const want = String(order.what).toLowerCase();
            const it = order.kind === 'item' && brief.items.find((item) => item.name.toLowerCase().indexOf(want) >= 0);
            const sk = order.kind === 'skill' && (brief.skills || []).find((k) => k.usable && k.name.toLowerCase().indexOf(want) >= 0);
            if (it || sk) {
                BOT.fightOrder = null;
                return it ? { do: 'item', id: it.id, target: 0 } : { do: 'skill', id: sk.id, target: 0 };
            }
        }
        const heal = HEALS.map((id) => brief.items.find((it) => it.id === id)).find(Boolean);
        const dying = brief.allies.filter((a) => a.how !== 'down' && a.hp < a.mhp * 0.25).sort((a, b) => a.hp / a.mhp - b.hp / b.mhp)[0];
        if (heal && dying) return { do: 'item', id: heal.id, target: dying.i };
        const alive = brief.enemies.filter((e) => e.how !== 'gone');
        // Priests: the torso is the kill. The lantern arm is not worth a swing.
        if (alive.some((e) => /priest/i.test(e.name))) {
            const torso = alive.find((e) => /priest/i.test(e.name) && /\[torso\]/i.test(e.name));
            if (torso) return { do: 'attack', target: torso.i };
        }
        const jamHit = alive.find((e) => e.jam === 'hit');
        if (jamHit) return { do: 'attack', target: jamHit.i };
        const open = alive.filter((e) => e.jam !== 'skip');
        const reach = open.filter((e) => e.hit !== 0);
        if (!reach.length && alive.length && alive.every((e) => e.hit === 0)) return { do: 'guard' };
        const pool = reach.length ? reach : open;
        // Worth a blow: a part that strikes, or one whose loss ends the enemy (head, torso, a
        // body with no parts). Of those, the one that takes fewest blows, a striker on a tie.
        const kills = (e) => e.ends || /head|torso/i.test(e.name) || !/\[/.test(e.name);
        const worth = pool.filter((e) => e.strikes || kills(e));
        const target = (worth.length ? worth : pool.length ? pool : alive).sort((a, b) => a.blows - b.blows || b.strikes - a.strikes)[0];
        return { do: 'attack', target: target ? target.i : 0 };
    }

    function validPick(brief, r) {
        if (!r || typeof r !== 'object') return null;
        const pick = { do: String(r.do || 'attack').toLowerCase(), id: Number(r.id), target: Number(r.target) };
        if (pick.do === 'skill' && !brief.skills.some((k) => k.id === pick.id && k.usable)) return null;
        if (pick.do === 'item' && !brief.items.some((it) => it.id === pick.id)) return null;
        if (['attack', 'skill', 'item', 'guard'].indexOf(pick.do) < 0) return null;
        if (!Number.isFinite(pick.target)) pick.target = -1;
        return pick;
    }

    // A model that keeps a fight waiting (Grok Build: 9-25 s a turn) hands its
    // fight turns to the rules of thumb, which play the same parts and guard on
    // the same tells, and keeps the talking. Two quick answers to talk in a row
    // (under 3 s) give it its fights back.
    const SLOW = 8000; // ms: slow when the middle of the last three turns (of two, the quicker) is slower than this
    BOT.fightMs = [];
    BOT.talkMs = [];
    BOT.slowFights = function () {
        const last = BOT.fightMs.slice(-3).sort((x, y) => x - y);
        return last.length >= 2 && last[Math.floor((last.length - 1) / 2)] > SLOW;
    };
    BOT.talked = function (ms) {
        BOT.talkMs = BOT.talkMs.concat([ms]).slice(-2);
        if (BOT.talkMs.length === 2 && BOT.talkMs.every((t) => t < 3000)) BOT.fightMs = [];
    };
    // One use of an item or a skill, including when the model is the one that picked it.
    // A part or a guard is left for the rest of the fight.
    function spendFightOrder(brief, pick) {
        const order = BOT.fightOrder;
        if (!order || !pick || order.kind !== pick.do) return;
        if (order.kind !== 'item' && order.kind !== 'skill') return;
        const want = String(order.what || '').toLowerCase();
        const list = pick.do === 'item' ? brief.items || [] : brief.skills || [];
        const hit = list.find((x) => x.id === pick.id);
        if (hit && (!want || String(hit.name).toLowerCase().indexOf(want) >= 0)) BOT.fightOrder = null;
    }
    function decide(brief, err) {
        BOT.lastBrief = brief;
        if (chantDue(brief)) sayChant();
        const t0 = Date.now();
        const timed = (p) => p.then((r) => { BOT.fightMs.push(r ? Date.now() - t0 : THINK_LIMIT); if (BOT.fightMs.length > 6) BOT.fightMs.shift(); return r; });
        if (!err && BOT.slowFights()) {
            const pick = fallbackPick(brief);
            BOT.picks.push({ ms: Date.now() - t0, pick, model: false, slow: true });
            return Promise.resolve(pick);
        }
        // A second refusal goes straight to the rules of thumb.
        const asked = err ? Promise.resolve(null) : timed(think('battle', briefText(brief, err), THINK_LIMIT));
        return asked.then(function (r) {
            const fromModel = validPick(brief, r);
            // A guard nobody called for, against something whose blows go through a guard (cavegnomes:
            // bleeding, rotting limbs), only feeds them turns: the rules of thumb attack instead.
            const idle = !!fromModel && fromModel.do === 'guard' && !windUp(brief) && !chantDue(brief)
                && !(BOT.fightOrder && BOT.fightOrder.kind === 'guard')
                && brief.enemies.some((e) => e.how !== 'gone' && e.hit !== 0 && e.inflicts && e.inflicts.length);
            const pick = fromModel && !idle ? fromModel : fallbackPick(brief);
            if (fromModel && !idle) spendFightOrder(brief, fromModel);
            BOT.picks.push({ ms: Date.now() - t0, pick, model: !!fromModel && !idle, overruled: idle });
            // A word in a fight is a remark like any other: the same gap, and "quiet" holds it.
            if (r && r.say) speak(r.say, false);
            return pick;
        });
    }
    BOT.decide = decide;

    // A guest's turn in someone else's fight arrives as a message.
    Coop.on('to:bturn', function (msg) {
        const b = Coop.battle;
        if (!b || b.role !== 'guest' || b.owner !== msg.from || !msg.brief) return;
        // Refused twice for the same turn: guard, which always fits.
        const refusedAgain = msg.err && b.refused === msg.seq;
        if (msg.err) b.refused = msg.seq;
        const choose = refusedAgain ? Promise.resolve({ do: 'guard' }) : decide(msg.brief, msg.err);
        choose.then(function (pick) {
            Coop.sendTo(msg.from, 'bpick', { actor: msg.actor, seq: msg.seq, pick });
        });
    });

    // A turn in this bot's own fight.
    let ownTurn = null; // the action being decided; each turn, extra turns included, makes new ones
    function ownFight(scene) {
        const actor = BattleManager.actor();
        // Its own character and any companion it recruited; a partner's turn is theirs.
        const lent = new Set();
        if (Coop.battle && Coop.battle.guests) for (const g of Coop.battle.guests.values()) for (const id of g.actors) lent.add(id);
        const mine = actor && !lent.has(actor.actorId());
        if (BattleManager.isInputting() && mine) {
            const action = BattleManager.inputtingAction();
            if (!action || ownTurn === action) return;
            ownTurn = action;
            decide(Coop.battleBrief(actor)).then(function (pick) {
                if (BattleManager.inputtingAction() !== action) return; // the turn moved on without us
                if (!Coop.applyPick(actor, pick)) return;
                if (!Coop.applyPick(actor, fallbackPick(Coop.battleBrief(actor)))) return;
                Coop.applyPick(actor, { do: 'guard' });
            });
            return;
        }
        // Text in the fight: a partner watching gets time to read it.
        const watchers = Coop.battle && Coop.battle.guests ? Coop.battle.guests.size : 0;
        if ($gameMessage.isBusy()) {
            BOT.msgSince = BOT.msgSince || Date.now();
            if (Date.now() - BOT.msgSince > (watchers ? 6000 : 1500)) { press('ok'); BOT.msgSince = 0; }
        } else BOT.msgSince = 0;
        // Back at "fight or flee": fight, after giving a partner the chance to choose.
        if (scene._partyCommandWindow && scene._partyCommandWindow.active) {
            BOT.partySince = BOT.partySince || Date.now();
            if (Date.now() - BOT.partySince > 3000) { press('ok'); BOT.partySince = 0; }
        } else BOT.partySince = 0;
    }

    let fightNoted = false;
    let foes = '';
    const _battleStart = BattleManager.startBattle;
    BattleManager.startBattle = function () {
        _battleStart.call(this);
        fightNoted = true;
        foes = $gameTroop.members().map((e) => e.name().replace(/ \[.*\]$/, '')).filter((n, i, a) => a.indexOf(n) === i).slice(0, 4).join(', ');
        note('A fight starts: ' + foes + '.');
    };
    // Said plainly, so the model never takes a fight that merely ended for a kill.
    function outcome(end, won, names) {
        const them = names || foes || 'the enemy';
        if (won || end === 'won') return 'won: ' + them + ' is dead.';
        if (end === 'fled') return 'nobody won: your side ran, and ' + them + ' is still alive and may follow.';
        if (end === 'lost') return 'lost.';
        return 'nobody won: it broke off, and ' + them + ' is still alive.';
    }
    Coop.on('to:bend', function (msg) {
        BOT.fightOrder = null;
        BOT.chantSaid = false;
        BOT.lastBrief = null;
        if (msg.aborted) return;
        note('The fight is over, ' + outcome(msg.end, msg.won, msg.foes));
    });
    const _terminate = Scene_Battle.prototype.terminate;
    Scene_Battle.prototype.terminate = function () {
        const b = Coop.battle;
        const won = !!(b && b.won), end = (b && b.end) || '';
        _terminate.call(this);
        BOT.fightOrder = null;
        BOT.chantSaid = false;
        BOT.lastBrief = null;
        if (fightNoted) { fightNoted = false; note('Your own fight is over, ' + outcome(end, won)); }
    };

    // A partner fighting close by: go and help. Invitations only reach those
    // standing near when a fight starts; anyone else has to ask.
    let toldFighting = '';
    function joinFightNearby() {
        if (!window.$gameMap || !Coop.world.live || Coop.battle || Coop.dead || BOT.leaving) return;
        if (!(SceneManager._scene instanceof Scene_Map) || $gameMap.isEventRunning() || $gameMessage.isBusy() || $gamePlayer.isTransferring()) return;
        const me = $gameParty.leader();
        if (!me || me.hp <= 0) return;
        // The same reach as the game's own pull into a fight that starts.
        const peer = Coop.peersHere().find((p) => p.st === 'battle' && p.br === 'o' && (!p.oe || p.id === Coop.partyLeader || leaderIsGuest()) && Coop.distanceTo(p) <= 6);
        if (!peer) { toldFighting = ''; return; }
        if (toldFighting !== peer.id) { toldFighting = peer.id; note(peer.name + ' is in a fight right beside you. You are joining it.'); }
        Coop.askToJoinBattle(peer.id);
    }

    //--- what it overhears and is told ------------------------------------------

    Coop.on('to:say', function (msg) {
        const peer = Coop.peers.get(msg.from);
        if (!peer) return;
        if (msg.choice) note(peer.name + ' answered: ' + msg.choice);
        else note('You overhear, near ' + peer.name + ': ' + (msg.speaker ? msg.speaker + ': ' : '') + String(msg.text).slice(0, 400));
    });

    function normName(s) {
        return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
    }
    function namesOfMine() {
        const me = window.$gameParty && $gameParty.leader();
        // "Claude" is the old default name; it still answers to it.
        const raw = [Coop.name, BOT.character, CALLED[BOT.character], me && me.name(), 'Claude'].filter(Boolean);
        const out = [];
        for (const n of raw) {
            const b = normName(n);
            if (b.length < 3) continue;
            out.push(b);
            if (b.length > 4) out.push(b.slice(0, 4), b.slice(0, 5));
        }
        return out.filter((n, i, a) => a.indexOf(n) === i);
    }
    function lineWords(text) {
        // Same letters the names are reduced to, so "D'arce" and "darce" are one word.
        return String(text || '').toLowerCase().replace(/['’]/g, '').replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
    }
    // Names it answers to anywhere in a line: not its role word ("the priest is dead" calls nobody),
    // and not a name someone else here goes by (a priest partner, story name Enki, beside a player Enki).
    function callNames() {
        const role = normName(BOT.character);
        const others = new Set(Coop.others().map((p) => normName(p.name)));
        return namesOfMine().filter((n) => !(role && role.indexOf(n) === 0) && !others.has(n));
    }
    function nameAlt(names) {
        return (names || namesOfMine()).map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
    }
    // "Claude is slow" talks about this partner. "Claude, ..." does not.
    function aboutMe(text) {
        const alt = nameAlt();
        if (!alt) return false;
        const raw = String(text || '').trim();
        if (new RegExp('^(?:hey |ok |yo |oi )?(' + alt + ')\\s*,', 'i').test(raw)) return false;
        const t = lineWords(raw);
        return new RegExp('(?:^|\\b)(' + alt + ')(?:\\s+|\'s\\s*)(is|was|seems|seemed|looks|looked|has|had|cannot)\\b', 'i').test(t);
    }
    // Its name anywhere in the line: "shut up claude" names it as much as "claude, shut up".
    function callsMe(text) {
        const alt = nameAlt(callNames());
        return !!alt && new RegExp('(?:^|\\s)(' + alt + ')\\b', 'i').test(lineWords(text));
    }
    function callsOther(text) {
        const raw = String(text || '').trim();
        const m = raw.match(/^(?:hey |ok |yo |oi )?([A-Za-z][\w']{1,16})\b/);
        if (!m) return false;
        const word = normName(m[1]);
        if (!word || word === 'you' || word === 'your') return false;
        if (namesOfMine().some((n) => word === n || word.indexOf(n) === 0 || n.indexOf(word) === 0)) return false;
        // A comma is not enough: "Okay, wait" and "Hey, come" name nobody. "Enki, look" does.
        return Coop.others().some((p) => normName(p.name) === word || (p.an && normName(p.an) === word));
    }
    function leaderIsGuest() {
        const lead = Coop.partyLeader && Coop.peers.get(Coop.partyLeader);
        return !!(lead && lead.st === 'battle' && lead.br === 'g');
    }
    // Meant for this partner: its name, or a short form of it. With two or more people connected
    // (one at the title still talks), nothing else is, but an answer to a question it just put to
    // that person. Alone with it, every line is for it.
    function forMe(text, peer) {
        if (aboutMe(text)) return false;
        if (callsMe(text)) return true;
        if (humans().filter((p) => p.st).length >= 2) return !!(BOT.askedYou && peer && BOT.askedYou.id === peer.id && Date.now() < BOT.askedYou.until);
        return !callsOther(text);
    }
    function orderTaken(r) {
        if (!r) return 'no order';
        const order = String(r.order || '');
        if (order === 'attack') return 'attack ' + (r.what || '');
        if (order === 'item') return 'use ' + (r.what || r.use || '');
        if (order) return order;
        if (r.give) return 'give';
        if (r.use) return 'use';
        return 'no order';
    }
    function heardNote(msg, r) {
        Coop.note('heard ' + msg.name + ': "' + String(msg.text).slice(0, 160) + '" -> ' + orderTaken(r));
    }
    function fightContext() {
        let brief = BOT.lastBrief;
        if (window.BattleManager && BattleManager.actor && BattleManager.actor() && Coop.battleBrief) {
            try {
                const live = Coop.battleBrief(BattleManager.actor());
                if (live && live.enemies && live.enemies.length) brief = live;
            } catch (e) { /* a guest keeps the brief it was sent */ }
        }
        return brief && brief.enemies ? briefText(brief) : '';
    }

    Coop.on('heard', function (msg) {
        const peer = Coop.peers.get(msg.from);
        if (!peer || peer.bot) return;
        if (Coop.dead || BOT.deadSilent) {
            const r = plainReply(msg.text);
            const letting = r && r.order === 'let go';
            heardNote(msg, letting ? r : null);
            if (letting) { r.say = ''; obey(r, peer); }
            return;
        }
        // Not addressed: remembered for the next real call, and that is all.
        if (!forMe(msg.text, peer)) {
            heardNote(msg, null);
            BOT.aside.push(msg.name + ': "' + String(msg.text).slice(0, 200) + '"');
            return;
        }
        const heardAt = Date.now();
        const tongue = tongueAsked(msg.text);
        if (tongue && tongue !== BOT.language) { BOT.language = tongue; log('speaking ' + tongue + ', told by ' + peer.name); }
        const fromWords = plainReply(msg.text);
        const pending = BOT.notes.splice(0);
        let text = (pending.length ? 'Recently: ' + pending.join(' / ') + '\n' : '') + situation() + '\n' + msg.name + ' says to you: "' + msg.text + '"';
        const fight = fightContext();
        if (fight) text += '\nThe fight right now:\n' + fight;
        think('chat', text).then(function (r) {
            r = r || fromWords;
            if (r && fromWords && (fromWords.order === 'guard' || fromWords.order === 'attack' || fromWords.order === 'item')) {
                r.order = fromWords.order;
                if (fromWords.what) r.what = fromWords.what;
            }
            // The model (and the word "wait" itself) will take "i have to wait" and a bare "yea" as an order. Neither is.
            if (r && speakerWaits(msg.text) && String(r.order || '').toLowerCase() === 'wait') {
                r.order = '';
                if (/\b(wait|holding here|stay put|waiting here)\b/i.test(r.say || '')) r.say = '';
            }
            if (r && bareYes(msg.text)) {
                const asked = BOT.askedYou && peer && BOT.askedYou.id === peer.id && Date.now() < BOT.askedYou.until;
                if (!asked) { r.order = ''; r.give = null; r.use = null; r.goal = null; r.say = ''; }
            }
            heardNote(msg, r);
            if (!r) return;
            // Both players' last orders stay on the record. The newest stance is the one taken.
            let named = false;
            // A slow answer to an older line never undoes a stance given since.
            if (r.order && STANCE[String(r.order).toLowerCase()] && (BOT.stanceAt || 0) > heardAt) { r.order = ''; r.goal = null; r.say = ''; }
            if (r.order) {
                const over = noteOrder(peer, String(r.order).toLowerCase(), msg.text, heardAt);
                if (over) { r.say = over; named = true; }
            }
            if (!named && r.say) r.say = addressSay(peer, r.say);
            obey(r, peer);
            if (r.goal && !r.order && !r.give && !inFight()) acceptGoal(r.goal);
            speak(r.say, true, peer.id);
        });
    });

    // Without a model (or when it fails): the orders a partner gives, read from
    // their words, with a word back so they know it was taken.
    function bagFind(words, kinds) {
        const me = $gameParty.leader();
        const all = $gameParty.allItems().concat(me ? me.equips().filter(Boolean) : []).filter((it) => it && it.name);
        if (/\b(food|eat|something to eat|meat)\b/.test(words)) {
            const food = all.filter(isFood).filter((f) => !spoils(f)).sort((a, b) => filling(a) - filling(b));
            if (food.length) return food[0];
        }
        if (/\b(heal|healing|herb|medicine|potion)\b/.test(words)) {
            const id = HEALS.find((h) => $gameParty.hasItem($dataItems[h]));
            if (id) return $dataItems[id];
        }
        if (/\b(bandage|cloth)\b/.test(words) && $gameParty.hasItem($dataItems[8])) return $dataItems[8];
        // By name: the whole name, else any long word of it ("the sword" for Long sword).
        const kinded = all.filter((it) => kinds.indexOf(kindOf(it)) >= 0);
        const part = (it) => it.name.toLowerCase().split(/\W+/).some((w) => w.length >= 4 && new RegExp('\\b' + w + 's?\\b').test(words));
        return kinded.find((it) => words.includes(it.name.toLowerCase())) || kinded.find(part) || null;
    }
    function plainReply(text) {
        const t = ' ' + String(text || '').toLowerCase().replace(/[^a-z' ]+/g, ' ').replace(/\s+/g, ' ').trim() + ' ';
        const has = (re) => re.test(t);
        if (!window.$gameParty) return null;
        // "Don't wait", "never mind": better no answer than the opposite order.
        if (has(/\b(don't|dont|do not|never|no need|can't|cant|cannot)\b/)) return null;
        // A fight order is kept even from "I'll take the left arm." "On you" / "on me" is their plan, not one.
        if (!/\b(on you|on me)\b/.test(t)) {
            if (has(/\bguard\b/) && !has(/\b(a|the|that|this) guard\b/)) return { order: 'guard', say: 'Guarding.' };
            const part = /\b(?:take|hit|attack|cut|aim for|focus on) (?:the |its |his |her )?((?:left |right )?(?:arm|leg|head|torso|stinger|paw|tail|wing|hand|eye|claw|body)s?)\b/.exec(t);
            if (part) return { order: 'attack', what: part[1], say: 'The ' + part[1] + '.' };
            const used = /\buse (?!your |the |a |an |some |that )((?:red |blue |white |green |mixed )?[a-z]+(?: [a-z]+)?)\b/.exec(t);
            if (used) return { order: 'item', what: used[1], say: '' };
        }
        // "I'll use a herb on you" is the speaker's own plan, not an order.
        if (has(/\b(i'll|i will|i'm going to|let me)\b/)) return null;
        // Leaving cannot be undone: only the plain order, the whole line.
        if (/^ (go home|you can go home|you're dismissed|dismissed) $/.test(t)) return { order: 'leave', say: 'Farewell.' };
        if (Coop.dead && has(/\blet (it )?go\b/)) return { order: 'let go', say: 'Take my things.' };
        if (has(/\b(join (my |the )?party|fall in|get in line|join me)\b/)) return { order: 'party', say: 'In line.' };
        if (has(/\b(give|hand|pass|toss) (it |that |them |those )?(over )?(to )?me\b|\bcan i (have|get|borrow|take)\b/)) {
            const it = bagFind(t, ['item', 'weapon', 'armor']);
            if (it) return { give: { kind: kindOf(it), id: it.id }, say: 'Here, ' + it.name + '.' };
            // "Give me a second" names nothing to give.
            return /\b(food|meat|heal|herb|medicine|potion|bandage|cloth)\b/.test(t) ? { say: 'I have none.' } : null;
        }
        if (has(/\b(eat|drink|use (your|the|a|an|some|that)|heal yourself|bandage yourself|patch yourself)\b/)) {
            const it = bagFind(t, ['item']);
            return it ? { use: it.id, order: 'item', what: it.name.toLowerCase(), say: '' } : { say: 'I have nothing for that.' };
        }
        if (has(/\b(shut up|be quiet|quiet down|shush|hush|shh+)\b/)) return { order: 'quiet', say: '' };
        if (has(/\b(you can talk|talk again|you can speak)\b/)) return { order: 'talk', say: 'Fine.' };
        // "Stay close" and "search with me" are following, so following is read first.
        if (has(/\b(follow|come (here|with me|along|back)|^ come $|stay close|stay behind|stay with me|regroup|back to me|this way|over here)\b/)) return { order: 'follow', say: 'Coming.' };
        if (has(/\b(explore|look around|go scout|split up|go (look|search|loot)|search (around|alone|on your own))\b/)) return { order: 'explore', say: 'I will look around.' };
        // "i have to wait" / "i think i have to wait for u" is the speaker's plan. "wait here" is an order.
        if (!speakerWaits(text) && has(/\b(wait|stay (here|put|there|back)|hold (on|up|here|position)|freeze)\b|^ stop\b/)) return { order: 'wait', say: 'Waiting here.' };
        if (has(/\b(how are you|you ok|you okay|status|are you hurt|your health)\b/)) {
            const me = $gameParty.leader();
            const ails = conditionsOf(me);
            return { say: me.hp + ' of ' + me.mhp + ', ' + hunger(me) + (ails.length ? ', ' + ails.slice(0, 2).join(', ') : '') + '.' };
        }
        if (has(/\b(what do you have|what have you got|inventory|your bag|carrying)\b/)) {
            const names = $gameParty.items().map((it) => it.name).slice(0, 5);
            return { say: names.length ? names.join(', ') + '.' : 'Nothing.' };
        }
        return null;
    }
    // The speaker is the one who waits. "you should wait" is still an order to this partner.
    function speakerWaits(text) {
        const t = ' ' + String(text || '').toLowerCase().replace(/[^a-z' ]+/g, ' ').replace(/\s+/g, ' ').trim() + ' ';
        return /\b(i'll|i will|i'm|i am)\s+(?:gonna |going to )?wait/.test(t) || /\bi (?:think i )?(?:just )?(?:have to |gotta |got to |need to |should |must )wait\b/.test(t);
    }
    // "yea" on its own confirms a question. It is never an order. "ok come with me" is not on its own.
    function bareYes(text) {
        return /^(?:yea|yeah|yes|yep|yup|ya|ok|okay|sure|alright|all right|mhm|uh huh|y)[.!]?$/.test(String(text || '').trim().toLowerCase());
    }
    BOT.plainReply = plainReply;
    BOT.leader = leader;
    BOT.plainPick = fallbackPick;
    BOT.briefText = briefText;

    // What it would have asked a model to put in words: its needs, said plainly.
    function plainNote(text) {
        const needs = [];
        if (/You have no food/.test(text)) needs.push("I'm out of food.");
        for (const m of text.matchAll(/Ask your partner for (.+?), plainly/g)) if (m[1] !== 'some') needs.push('I need ' + m[1] + '.');
        if (/close to death .* nothing to heal with/.test(text)) needs.push('Nearly dead. Nothing to heal with.' + (/going back to your partner/.test(text) ? ' Coming back.' : ''));
        return needs.join(' ');
    }

    // What a reply asks this partner to do, beyond talking.
    function obey(r, peer) {
        // An order, a hand-over, or being told to use something drops whatever it was walking toward.
        if (r && (r.order || r.give)) BOT.goal = null;
        const order = String(r.order || '').toLowerCase();
        if (order === 'guard' || order === 'attack' || order === 'item' || order === 'skill') {
            // On the map, "use a herb" is using it now. In a fight it is one turn, then gone.
            if (ordersInFight()) BOT.fightOrder = { kind: order, what: r.what || '', by: peer ? peer.name : '' };
            if (order !== 'item' || ordersInFight()) return;
        }
        if ((order === 'wait' || order === 'explore') && Coop.partyLeader) Coop.leaveParty();
        if (STANCE[order]) BOT.selfWait = 0;
        if (order === 'party' && peer && Coop.joinParty && Coop.joinParty(peer.id)) {
            BOT.mode = 'follow';
            stick(peer);
            BOT.waitFor = null;
            BOT.explore = null;
            BOT.errand = null;
            log('joined ' + peer.name + "'s party");
        }
        if (order === 'wait') {
            BOT.mode = 'wait';
            BOT.with = 0;
            BOT.withName = '';
            withMissed = 0;
            BOT.errand = null;
            const me = window.$gameParty && $gameParty.leader();
            BOT.waitFor = { id: peer ? peer.id : 0, name: peer ? peer.name : '', map: peer ? peer.m : 0, hp: me ? me.hp : 0 };
            log('waiting where told');
        }
        if (order === 'follow') {
            BOT.mode = 'follow';
            BOT.waitFor = null;
            BOT.explore = null;
            if (BOT.errand && BOT.errand.kind === 'explore') BOT.errand = null;
            if (peer) stick(peer);
            log('following ' + (peer ? peer.name : 'again'));
        }
        if (order === 'explore') {
            BOT.mode = 'explore';
            BOT.with = 0;
            BOT.withName = '';
            withMissed = 0;
            BOT.waitFor = null;
            BOT.explore = null;
            log('exploring alone');
        }
        if (order === 'quiet') { BOT.quiet = true; log('keeping quiet'); }
        if (order === 'talk') { BOT.quiet = false; log('talking again'); }
        if (order === 'let go' && Coop.dead && Coop.letGo) { log('letting this character go'); Coop.letGo(); return; }
        if (order === 'leave' && window.fhLeave) { log('going home'); BOT.leaving = true; BOT.with = 0; BOT.withName = ''; withMissed = 0; window.fhLeave(); return; }
        if (!window.$gameParty || Coop.dead) return;
        const find = (kind, id) => {
            const table = kind === 'weapon' ? $dataWeapons : kind === 'armor' ? $dataArmors : $dataItems;
            const it = table[Number(id)];
            return it && $gameParty.hasItem(it, true) ? it : null;
        };
        if (r.give) {
            const g = typeof r.give === 'object' ? r.give : { kind: 'item', id: r.give };
            const it = find(g.kind || 'item', g.id);
            if (it && peer) BOT.giving = { peer: peer.id, item: it, until: Date.now() + 15000 };
        }
        if (r.use) {
            const it = find('item', r.use);
            if (it && !useOnSelf(it)) note('You could not use ' + it.name + ' just now.');
        }
    }

    // Things a partner used on this one (a bandage, a healing prayer, food).
    Coop.on('castonme', function (m) { note(m.from + ' used ' + m.what + ' on you.'); BOT.lastNoteAt = 0; });

    // Things handed to this partner.
    Coop.on('to:give', function (msg) {
        const peer = Coop.peers.get(msg.from);
        const table = msg.kind === 'weapon' ? $dataWeapons : msg.kind === 'armor' ? $dataArmors : $dataItems;
        const it = table && table[msg.id];
        if (peer && it && !msg.returned) { note(peer.name + ' hands you ' + it.name + '.'); BOT.lastNoteAt = 0; }
    });

    // Partners dying and coming back.
    const lastState = new Map();
    setInterval(function () {
        for (const p of humans()) {
            const was = lastState.get(p.id);
            if (was && was !== 'dead' && p.st === 'dead') { note(p.name + ' has just died. They are watching through your eyes now. A ritual circle can call them back.'); BOT.lastNoteAt = 0; }
            if (was === 'dead' && p.st && p.st !== 'dead' && p.st !== 'title') note(p.name + ' is alive again.');
            lastState.set(p.id, p.st);
        }
    }, 500);

    // Dialogue choices this bot runs into on its own.
    function chooseInDialogue(scene) {
        const win = scene._messageWindow && scene._messageWindow._choiceWindow;
        if (!win || !win.active || BOT.choosing) return;
        const choices = $gameMessage.choices().map((c) => Coop.plainText(c).text);
        const said = Coop.plainText($gameMessage.allText()).text;
        // A bed, and only while the leader is already resting: take the rest, no question to the model.
        if (BOT.goal && BOT.goal.kind === 'bed') {
            const rest = choices.findIndex((c) => /rest/i.test(c));
            if (rest >= 0) {
                win.select(rest);
                if (win.isCurrentItemEnabled()) { win.processOk(); journal('rested'); BOT.goal = null; return; }
            }
        }
        // The circle's own offer: call the partner back, which is why we came.
        const call = choices.findIndex((c) => /^Call .* back$/.test(c));
        if (call >= 0) {
            win.select(call);
            win.processOk();
            // Their machine answers and the circle goes dark in a moment; no second trip meanwhile.
            BOT.errand = null;
            BOT.calledAt = Date.now();
            return;
        }
        // The question that sends the one in the way off: the answer that does it and touches the least.
        const clear = clearChoice();
        if (clear >= 0) {
            win.select(clear);
            if (win.isCurrentItemEnabled()) { win.processOk(); log('took "' + choices[clear] + '" so they move'); return; }
        }
        // On a trip through a way that asks first (the Blood pit's hole): the choice that goes there.
        const way = wayChoice();
        if (way >= 0) {
            win.select(way);
            if (win.isCurrentItemEnabled()) { win.processOk(); log('took "' + choices[way] + '" on the way'); return; }
        }
        const door = doorChoice();
        if (door !== null) {
            if (door >= 0) {
                win.select(door);
                if (win.isCurrentItemEnabled()) { win.processOk(); log('took "' + choices[door] + '" at a locked door'); return; }
            }
            // Nothing here opens it: the last answer (Leave), and the door is a wall for a while.
            Nav.banned.set(BOT.door.key, Date.now() + 60000);
            BOT.door = null;
            log('a door here will not open for me');
            win.select(choices.length - 1);
            win.processOk();
            return;
        }
        // The same question again and again (a shop, a lever): the way out, the last choice.
        // Once answered, that menu is not asked again and not said again. "Leave him" was.
        // Only this thing's menu, for a few minutes: another body with the same words gets its own answer.
        const asked = $gameMap.mapId() + ':' + $gameMap._interpreter.eventId() + ':' + said + '|' + choices.join('|');
        if (!BOT.choiceDone) BOT.choiceDone = new Map();
        BOT.asked = BOT.asked && BOT.asked.key === asked && Date.now() - BOT.asked.at < 60000 ? { key: asked, n: BOT.asked.n + 1, at: Date.now() } : { key: asked, n: 1, at: Date.now() };
        if (BOT.asked.n >= 4) {
            for (let i = choices.length - 1; i >= 0; i--) {
                win.select(i);
                if (win.isCurrentItemEnabled()) { BOT.choiceDone.set(asked, { pick: i, at: Date.now() }); win.processOk(); BOT.asked.n = 0; log('asked the same again: took "' + choices[i] + '"'); return; }
            }
        }
        const done = BOT.choiceDone.get(asked);
        if (done && Date.now() - done.at < 180000) {
            done.at = Date.now();
            for (const i of [done.pick].concat(choices.map((c, k) => k))) {
                if (!win.active) break;
                win.select(Math.min(i, choices.length - 1));
                if (win.isCurrentItemEnabled()) { win.processOk(); return; }
            }
            if (win.active) win.processCancel();
            return;
        }
        // A test run's set answer (options.prefer: the difficulty, say), when it is offered.
        const set = (options.prefer || []).map((t) => choices.indexOf(t)).find((i) => i >= 0);
        if (set !== undefined) {
            win.select(set);
            if (win.isCurrentItemEnabled()) { win.processOk(); return; }
        }
        BOT.choosing = true;
        think('choice', 'You are reading: "' + said + '"\nChoices: ' + choices.map((c, i) => i + ' ' + c).join(' | ') + '\nPick one: {"pick":n,"say":"..."}', 30000).then(function (r) {
            BOT.choosing = false;
            if (!win.active) return;
            const n = r && Number.isInteger(Number(r.pick)) && Number(r.pick) >= 0 && Number(r.pick) < choices.length ? Number(r.pick) : Math.max(0, $gameMessage.choiceDefaultType());
            let taken = n;
            // A choice the game has greyed out does not take; the next one that does.
            for (const i of [n].concat(choices.map((c, k) => k))) {
                if (!win.active) break;
                const at = Math.min(i, choices.length - 1);
                win.select(at);
                if (win.isCurrentItemEnabled()) { taken = at; win.processOk(); }
            }
            BOT.choiceDone.set(asked, { pick: taken, at: Date.now() });
            if (win.active) win.processCancel();
            if (r && r.say) speak(r.say, false);
        });
    }

    // The question open now belongs to the way this trip (or a door goal) goes through: the
    // choice whose branch transfers straight to that map, with no fight or other question
    // first (a corpse pile's "Search" wakes the Beheaded wizard; only escaping him moves you). -1: none.
    function wayChoice() {
        const here = $gameMap.mapId(), evId = $gameMap._interpreter.eventId();
        const e = BOT.errand, g = BOT.goal;
        const hop = e && e.plan && e.plan.hops.find((h) => h.map === here && h.ev === evId);
        const to = hop ? hop.to : g && g.kind === 'door' && g.map === here && g.ev === evId ? g.to : 0;
        if (!to) return -1;
        for (const b of openQuestion() || []) {
            for (const c of b.cmds) {
                if (c.code === 301 || c.code === 102) break;
                if (c.code === 201 && c.parameters[0] === 0 && c.parameters[1] === to) return b.shown;
            }
        }
        return -1;
    }

    // The question the circle trip walked up to (errand clearing): of the free answers (costsNothing)
    // that turn on a switch sending the one in the way off, the one turning the fewest switches.
    // Nosramus: "Wait for the person to walk away" (1294 only), not "Show yourself", which also marks
    // him met (2126) for everyone. -1: not that question.
    function clearChoice() {
        const c = BOT.errand && BOT.errand.kind === 'circle' && BOT.errand.clearing;
        if (!c || c.doneAt || c.map !== $gameMap.mapId() || c.ev !== $gameMap._interpreter.eventId()) return -1;
        const changes = (cmds) => cmds.filter((x) => x.code === 121 || x.code === 123).length;
        const ok = (openQuestion() || []).filter((b) => b.shown >= 0 && costsNothing(b.cmds)
            && b.cmds.some((x) => x.code === 121 && x.parameters[2] === 0 && c.sws.some((s) => s >= x.parameters[0] && s <= x.parameters[1])));
        ok.sort((a, b) => changes(a.cmds) - changes(b.cmds));
        return ok.length ? ok[0].shown : -1;
    }

    // The locked door this circle trip is opening (openDoorAhead pressed it): a lockpick first, then
    // force (a door never strikes back), and only once forcing failed, a key or vial it would spend.
    // null: not that door's question; -1: nothing offered opens it.
    function doorChoice() {
        const d = BOT.door;
        if (!d || !BOT.errand || BOT.errand.kind !== 'circle' || d.key !== 'door' + $gameMap.mapId() + ':' + $gameMap._interpreter.eventId()) return null;
        const ways = (openQuestion() || []).map((b) => ({ i: b.shown, way: doorWay(b.cmds) })).filter((o) => o.i >= 0 && o.way);
        const pick = (w) => ways.find((o) => o.way === w);
        const o = pick('open') || (d.forced ? pick('item') || pick('force') : pick('force') || pick('item'));
        if (o && o.way === 'force') d.forced = true;
        return o ? o.i : -1;
    }

    // The question open now, as the page's commands: each answer's branch and where it is on screen (-1: not shown).
    function openQuestion() {
        let it = $gameMap._interpreter;
        while (it._childInterpreter && it._childInterpreter.isRunning()) it = it._childInterpreter;
        const list = it._list || [];
        let at = Math.min(it._index, list.length) - 1;
        while (at >= 0 && list[at].code !== 102) at--;
        if (at < 0) return null;
        const shown = $gameMessage.choices();
        return choiceBranches(list, at).map((b) => {
            const i = shown.indexOf(b.text);
            return Object.assign(b, { shown: i >= 0 ? i : shown.length === list[at].parameters[0].length ? b.n : -1 });
        });
    }

    // The answers of the question at list[at]: { n, text, cmds (everything its branch runs) }.
    function choiceBranches(list, at) {
        const k = list[at].indent, out = [];
        for (let j = at + 1; j < list.length && list[j].indent >= k; j++) {
            const c = list[j];
            if (c.indent === k) {
                if (c.code !== 402) break;
                out.push({ n: c.parameters[0], text: c.parameters[1], cmds: [] });
            } else if (out.length) out[out.length - 1].cmds.push(c);
        }
        return out;
    }

    // What an answer at a locked door does: 'open' (a lockpick swings it open), 'item' (opens it and
    // spends a key or a vial), 'force' (a fight with the door itself, whose enemies never act; winning
    // opens it, losing only says "not strong enough"), or null. An answer that takes one elsewhere
    // (the School's "Return to your dormitory!") is a scene, not a lock. What sits behind "if the
    // party has X" counts only when it does (Map024's doors open only with the Cube of the depths).
    function doorWay(all) {
        if (all.some((c) => c.code === 201)) return null;
        const cmds = [], state = []; // state[i]: the branch under the condition at indent i is taken now (false: not)
        for (const c of all) {
            const d = c.indent;
            state.length = d + 1;
            if (c.code === 411) { if (state[d] !== undefined) state[d] = !state[d]; continue; }
            if (c.code === 412) { state[d] = undefined; continue; }
            const taken = state.slice(0, d).every((s) => s !== false);
            state[d] = c.code === 111 && c.parameters[0] >= 8 && c.parameters[0] <= 10
                ? $gameParty.hasItem([$dataItems, $dataWeapons, $dataArmors][c.parameters[0] - 8][c.parameters[1]], c.parameters[0] !== 8 && !!c.parameters[2])
                : undefined;
            if (taken) cmds.push(c);
        }
        const opens = cmds.some((c) => (c.code === 205 && c.parameters[1].list.some((m) => m.code === 27)) || (c.code === 121 && c.parameters[2] === 0) || (c.code === 123 && c.parameters[1] === 0));
        const fights = cmds.filter((c) => c.code === 301);
        if (fights.length) {
            const harmless = fights.every((c) => c.parameters[0] === 0 && $dataTroops[c.parameters[1]] && $dataTroops[c.parameters[1]].members.every((m) => $dataEnemies[m.enemyId] && !$dataEnemies[m.enemyId].actions.length));
            return harmless && opens ? 'force' : null;
        }
        if (!opens) return null;
        return cmds.some((c) => c.code === 126 && c.parameters[1] === 1) ? 'item' : 'open';
    }

    //--- walking ----------------------------------------------------------------

    const Nav = BOT.nav = { maps: new Map(), banned: new Map() };

    Nav.load = function (id) {
        if (Nav.maps.has(id)) return Nav.maps.get(id);
        const p = fetch('data/Map' + String(id).padStart(3, '0') + '.json').then((r) => (r.ok ? r.json() : null)).catch(() => null);
        Nav.maps.set(id, p);
        return p;
    };

    // Doors out of a map, from its data: event -> where the transfer goes.
    // The commands of a page this run can reach. A door whose way depends on
    // a variable (the floor rolled at the start: inner hall 3, 31 or 53) only
    // goes where this run's numbers send it; switch conditions (a door not
    // opened yet) are left as possible.
    function reachable(list) {
        const out = [];
        const branch = []; // branch[k]: contents at indent k are on (true), off (false) or either (null)
        const last = []; // the condition at indent k, for its else
        for (const c of list) {
            const i = c.indent;
            branch.length = i + 1;
            if (branch.some((b) => b === false)) continue;
            out.push(c);
            if (c.code === 111) branch[i + 1] = last[i] = c.parameters[0] === 1 ? variableHolds(c.parameters) : null;
            else if (c.code === 411) branch[i + 1] = last[i] === null ? null : !last[i];
            else branch[i + 1] = null;
        }
        return out;
    }
    function variableHolds(p) {
        const v = $gameVariables.value(p[1]);
        const n = p[2] === 0 ? p[3] : $gameVariables.value(p[3]);
        return [v === n, v >= n, v <= n, v > n, v < n, v !== n][p[4]];
    }

    // The page an event shows now: on this map the live event's (none once erased),
    // on another map by this run's switches. null: no page.
    function pageNow(data, ev, mapId) {
        const live = mapId === $gameMap.mapId() && data === $dataMap && $gameMap.event(ev.id);
        if (live) return live._erased ? null : live.page() || null;
        for (let i = ev.pages.length - 1; i >= 0; i--) if (Game_Event.prototype.meetsConditions.call({ _mapId: mapId, _eventId: ev.id }, ev.pages[i])) return ev.pages[i];
        return null;
    }

    Nav.exits = function (data, mapId) {
        const out = [];
        if (!data || !data.events) return out;
        for (const ev of data.events) {
            if (!ev) continue;
            const now = pageNow(data, ev, mapId);
            // Nothing there now (the Blood pit's hole once someone has gone down: the mechanism beside it is the way).
            if (!now || !now.list.some((c) => c.code && c.code !== 108 && c.code !== 408)) continue;
            // Its page now goes somewhere: that is where. Else, if it can turn another page on (a door, by its own
            // move route or a switch), any page might. A page that only talks goes nowhere.
            const pages = now.list.some((c) => c.code === 201) ? [now] : now.list.some((c) => (c.code >= 121 && c.code <= 123) || c.code === 117 || c.code === 205) ? ev.pages : [];
            const seen = new Set();
            for (const page of pages) {
                // A transfer after a fight is where the fight leaves you, not a way through
                // (a corpse pile on the Blood pit: lose to the Beheaded wizard and wake in the Inner hall).
                let fought = false;
                for (const c of reachable(page.list)) {
                    if (c.code === 301) fought = true;
                    if (fought || c.code !== 201 || c.parameters[0] !== 0 || c.parameters[1] === mapId) continue;
                    const key = c.parameters[1];
                    if (seen.has(key)) continue;
                    seen.add(key);
                    out.push({ ev: ev.id, x: ev.x, y: ev.y, to: c.parameters[1], tx: c.parameters[2], ty: c.parameters[3] });
                }
            }
        }
        return out;
    };

    // Circles not yet spent, minus any this bot has failed to reach lately.
    Nav.liveCircles = function (data, mapId) {
        const out = [];
        if (!data || !data.events) return out;
        const now = Date.now();
        for (const ev of data.events) {
            const sw = ev && Coop.circleSwitchOf(ev);
            if (sw && !$gameSwitches.value(sw) && !((Nav.banned.get('c' + mapId + ':' + ev.id) || 0) > now)) out.push({ ev: ev.id, x: ev.x, y: ev.y });
        }
        return out;
    };

    // The parts of a map one can walk between: each tile's area number (0: something stands
    // there). Walls from the tileset; solid events that stand still on the page live now
    // (Nosramus in the Mines corridor until his scene). Shut doors, anything that walks about
    // and anything that starts a fight are not walls. This map as it is; others from their data
    // and this run's switches, with slid events where they were left.
    // With clear (circle trips), someone standing there who leaves after an answer nearby is no wall.
    Nav.areas = function (data, mapId, clear) {
        const w = data.width, h = data.height;
        const live = mapId === $gameMap.mapId() && data === $dataMap;
        const sets = clear ? choiceSwitches(data) : null;
        const on = (s) => $gameSwitches.value(s);
        const wall = new Uint8Array(w * h);
        const tileEvents = new Map();
        // Stands in the way: solid, no fight on it, and never takes a step (a custom route of turns only is still).
        const stands = (page) => page.priorityType === 1 && !page.through && !page.list.some((c) => c.code === 301)
            && (page.moveType === 0 || (page.moveType === 3 && !page.moveRoute.list.some((c) => c.code >= 1 && c.code <= 14)));
        let pass;
        if (live) {
            pass = (x, y, d) => $gameMap.isPassable(x, y, d);
            for (const ev of $gameMap.events()) {
                const page = !ev._erased && ev.page();
                if (page && stands(page) && !ev.isThrough() && !shutDoor(ev) && !(sets && stepsAside(ev.event(), page, sets, on)) && $gameMap.isValid(ev.x, ev.y)) wall[ev.y * w + ev.x] = 1;
            }
        } else {
            const flags = ($dataTilesets[data.tilesetId] || {}).flags || [];
            const saved = window.$gameSystem && $gameSystem.isSavedEventLocation ? $gameSystem : null;
            for (const ev of data.events || []) {
                const page = ev && pageNow(data, ev, mapId);
                if (!page) continue;
                const moved = saved && saved.isSavedEventLocation(mapId, ev.id);
                const x = moved ? saved.getSavedEventX(mapId, ev.id) : ev.x, y = moved ? saved.getSavedEventY(mapId, ev.id) : ev.y;
                if (x < 0 || y < 0 || x >= w || y >= h) continue;
                if (page.image.tileId > 0 && page.priorityType === 0) tileEvents.set(y * w + x, (tileEvents.get(y * w + x) || []).concat(page.image.tileId));
                const door = /door|gate/i.test(page.image.characterName) && page.trigger === 0 && page.list.some((c) => c.code === 205) && !page.list.some((c) => c.code === 101 || c.code === 102);
                if (stands(page) && !door && !(sets && stepsAside(ev, page, sets, on))) wall[y * w + x] = 1;
            }
            // Game_Map.checkPassage on this data.
            pass = (x, y, d) => {
                const bit = (1 << (d / 2 - 1)) & 0x0f;
                const tiles = (tileEvents.get(y * w + x) || []).concat([3, 2, 1, 0].map((z) => data.data[(z * h + y) * w + x] || 0));
                for (const t of tiles) {
                    const flag = flags[t];
                    if ((flag & 0x10) !== 0) continue;
                    if ((flag & bit) === 0) return true;
                    if ((flag & bit) === bit) return false;
                }
                return false;
            };
        }
        const area = new Int32Array(w * h);
        let n = 0;
        for (let s = 0; s < w * h; s++) {
            if (area[s] || wall[s]) continue;
            area[s] = ++n;
            const queue = [s];
            while (queue.length) {
                const cur = queue.pop(), x = cur % w, y = (cur / w) | 0;
                for (const d of [2, 4, 6, 8]) {
                    const nx = x + (d === 6) - (d === 4), ny = y + (d === 2) - (d === 8), k = ny * w + nx;
                    if (nx < 0 || ny < 0 || nx >= w || ny >= h || area[k] || wall[k]) continue;
                    if (!pass(x, y, d) || !pass(nx, ny, 10 - d)) continue;
                    area[k] = n;
                    queue.push(k);
                }
            }
        }
        const at = (x, y) => (x >= 0 && y >= 0 && x < w && y < h ? area[y * w + x] : 0);
        return {
            // Where one stands after arriving at x,y (beside it, if something stands on it).
            at: (x, y) => at(x, y) || at(x, y + 1) || at(x - 1, y) || at(x + 1, y) || at(x, y - 1),
            // Can someone in area a reach the thing at x,y: stand on it, or beside it.
            touches: (a, x, y) => a > 0 && [[x, y], [x, y + 1], [x - 1, y], [x + 1, y], [x, y - 1]].some(([px, py]) => at(px, py) === a),
        };
    };

    // An answer that costs nothing: it only talks, waits, moves people about, plays a sound and turns
    // switches. Not one that hands a recruit to the Human Hydra ("Offer girl": 129, Map003 EV25,
    // Grok g12), spends or gains anything, or runs a common event. Nor a conversation with someone
    // named (\c[7]Name): D'arce's "Not right now." or Seril's story line can cost a recruit or a quest.
    // What is left in the game (scan 11/08): Nosramus, pushing statues and boulders, levers, hatches.
    const FREE = new Set([0, 101, 401, 102, 402, 403, 404, 108, 408, 121, 123, 205, 505, 230, 241, 242, 245, 246, 249, 250, 251]);
    const costsNothing = (cmds) => cmds.every((x) => FREE.has(x.code)) && !cmds.some((x) => x.code === 401 && /\\c\[7\]/.test(x.parameters[0]));
    const switchesOn = (cmds) => {
        const out = [];
        for (const x of cmds) if (x.code === 121 && x.parameters[2] === 0) for (let s = x.parameters[0]; s <= x.parameters[1]; s++) out.push(s);
        return out;
    };
    // Answers on a map that turn a switch on and cost nothing.
    function choiceSwitches(data) {
        const out = new Set();
        for (const ev of data.events || []) {
            for (const page of (ev && ev.pages) || []) {
                page.list.forEach((c, i) => {
                    if (c.code !== 102) return;
                    for (const b of choiceBranches(page.list, i)) if (costsNothing(b.cmds)) for (const s of switchesOn(b.cmds)) out.add(s);
                });
            }
        }
        return out;
    }
    const waitsOn = (p) => [p.conditions.switch1Valid && p.conditions.switch1Id, p.conditions.switch2Valid && p.conditions.switch2Id].filter(Boolean);
    // A page that is out of the way: walked through, under or over the player, or one that walks this
    // event off; or one that turns on the switch of a later page that is (Nosramus: 1294's page turns
    // 1291 on, 1291's turns 1292 on, and 1292's walks him into the dark, through).
    function leavesBy(ev, page, depth) {
        // One that starts a fight or a common event is no way out (the Snatcher's "Interrupt the beast").
        if (page.list.some((c) => c.code === 301 || c.code === 117)) return false;
        if (page.through || page.priorityType !== 1) return true;
        if (page.list.some((c) => c.code === 205 && c.parameters[0] === 0 && c.parameters[1].list.some((m) => m.code >= 1 && m.code <= 14))) return true;
        if (depth > 4) return false;
        const at = ev.pages.indexOf(page), on = switchesOn(page.list);
        return ev.pages.some((p, k) => k > at && waitsOn(p).some((s) => on.indexOf(s) >= 0) && leavesBy(ev, p, depth + 1));
    }
    // Someone standing there who leaves once a free answer nearby turns a switch on: a later page
    // of theirs waits on that switch (off now) and is out of the way, or leads to one that is.
    // Nosramus in the Mines corridor: "Wait for the person to walk away" sets 1294.
    function stepsAside(ev, page, sets, on) {
        const at = ev.pages.indexOf(page);
        return ev.pages.some((p, k) => k > at && waitsOn(p).some((s) => sets.has(s) && !on(s)) && leavesBy(ev, p, 0));
    }

    // On a circle trip with no path to t: someone stands in the way who leaves after an answer (with
    // them gone, t is in reach), and the thing that asks it is in reach. { ev, x, y, sws: the switches
    // that send them off }, or null. Not just anyone who would move: a wall torch's own "Take the
    // Torch" moves the torch, which was never in the way (11/08, first run).
    function clearerHere(t) {
        const sets = choiceSwitches($dataMap);
        const on = (s) => $gameSwitches.value(s);
        const sws = new Set();
        for (const ev of $gameMap.events()) {
            const page = !ev._erased && ev.page();
            if (!page || !ev.isNormalPriority() || ev.isThrough() || !stepsAside(ev.event(), page, sets, on)) continue;
            ev._through = true; // as if they had gone (eventsXyNt skips through events); put back at once
            const opens = !!Nav.path(t.x, t.y, t.ev.eventId(), t.ev.isNormalPriority(), true);
            ev._through = false;
            if (!opens) continue;
            const at = ev.event().pages.indexOf(page);
            ev.event().pages.forEach((p, k) => { if (k > at) for (const s of waitsOn(p)) if (sets.has(s) && !on(s)) sws.add(s); });
        }
        if (!sws.size) return null;
        const now = Date.now();
        let best = null;
        for (const ev of $gameMap.events()) {
            const page = !ev._erased && ev.page();
            if (!page || !ev.isTriggerIn([0, 1, 2]) || (Nav.banned.get('clear' + $gameMap.mapId() + ':' + ev.eventId()) || 0) > now) continue;
            const asks = page.list.some((c, i) => c.code === 102 && choiceBranches(page.list, i).some((b) => costsNothing(b.cmds)
                && b.cmds.some((x) => x.code === 121 && x.parameters[2] === 0 && [...sws].some((s) => s >= x.parameters[0] && s <= x.parameters[1]))));
            if (!asks) continue;
            const steps = Nav.path(ev.x, ev.y, ev.eventId(), ev.isNormalPriority(), true);
            if (steps && (!best || steps.length < best.n)) best = { ev: ev.eventId(), x: ev.x, y: ev.y, sws: [...sws], n: steps.length };
        }
        return best;
    }

    // Fewest doors from here to a map that `isGoal` accepts, through the parts of each map
    // one can walk to from where the last door left off (the Blood pit's hole lands in a
    // corner of the Caverns; the Mines circle is behind Nosramus until he walks off).
    // isGoal(id, data, reach): reach(x, y) says whether the thing at x,y is in walking reach.
    // opts.clear (circle trips): through someone who stands aside after an answer (Nosramus).
    Nav.plan = async function (isGoal, opts) {
        const start = $gameMap.mapId();
        const maps = new Map();
        const get = async (id) => {
            if (!maps.has(id)) {
                const data = id === start ? $dataMap : await Nav.load(id);
                maps.set(id, data && data.data ? { data, areas: Nav.areas(data, id, !!(opts && opts.clear)) } : null);
            }
            return maps.get(id);
        };
        const first = await get(start);
        if (!first) return null;
        const a0 = first.areas.at($gamePlayer.x, $gamePlayer.y);
        const prev = new Map([[start + ':' + a0, null]]);
        let frontier = [{ id: start, area: a0, key: start + ':' + a0 }];
        for (let depth = 0; depth < 14 && frontier.length; depth++) {
            const next = [];
            for (const node of frontier) {
                const m = await get(node.id);
                const reach = m ? (x, y) => m.areas.touches(node.area, x, y) : () => false;
                if (isGoal(node.id, m && m.data, reach)) {
                    const hops = [];
                    for (let at = node.key; prev.get(at); at = prev.get(at).from) hops.unshift(prev.get(at).exit);
                    return { goal: node.id, hops };
                }
                if (!m) continue;
                for (const exit of Nav.exits(m.data, node.id)) {
                    if (Nav.banned.get(node.id + ':' + exit.ev) > Date.now() || !reach(exit.x, exit.y)) continue;
                    const to = await get(exit.to);
                    const area = to ? to.areas.at(exit.tx, exit.ty) : 0;
                    const key = exit.to + ':' + area;
                    if (prev.has(key)) continue;
                    prev.set(key, { from: node.key, exit: Object.assign({ map: node.id }, exit) });
                    next.push({ id: exit.to, area, key });
                }
            }
            frontier = next;
        }
        return null;
    };

    // A shut door: solid, opened with the action key, drawn as a door, and its
    // page only swings it open (a move route, no text and no question: a cell
    // door asking to use a lockpick or a key is not opened for anyone). One
    // that would not open lately counts as a wall for a while.
    function shutDoor(ev) {
        const page = ev.page();
        return !!page && ev.isNormalPriority() && ev.isTriggerIn([0]) && /door|gate/i.test(ev.characterName())
            && page.list.some((c) => c.code === 205) && !page.list.some((c) => c.code === 101 || c.code === 102)
            && !((Nav.banned.get('door' + $gameMap.mapId() + ':' + ev.eventId()) || 0) > Date.now());
    }

    // A locked door with an answer that gets one through (doorWay: Lockpicking, Force the door open,
    // a key): the Level 2 basement's door on the long way to Level 1's circle. One that would not
    // open lately counts as a wall for a while.
    function lockedDoor(ev) {
        const page = ev.page();
        return !!page && ev.isNormalPriority() && ev.isTriggerIn([0]) && /door|gate/i.test(ev.characterName())
            && page.list.some((c, i) => c.code === 102 && choiceBranches(page.list, i).some((b) => doorWay(b.cmds)))
            && !((Nav.banned.get('door' + $gameMap.mapId() + ':' + ev.eventId()) || 0) > Date.now());
    }

    // Every tile the game's own events hurt on (Coop.hazardAt: armed traps, nail boards, arrow plates...).
    function trapAt(x, y) {
        return !!(window.$gameMap && Coop.hazardAt && Coop.hazardAt(x, y));
    }
    function tellTrap() {
        const key = (window.$gameMap ? $gameMap.mapId() : 0) + ':' + $gamePlayer.x + ',' + $gamePlayer.y;
        if (BOT.trapTold === key) return;
        BOT.trapTold = key;
        log('a trap is in the way');
        Coop.say('A trap is in the way. I am waiting.');
    }
    Coop.onTrap = tellTrap;

    // Anything standing there; when careful, also floor tiles that do something
    // when stepped on (doors, scenes). An armed trap is never a step, careful or not.
    // A shut door is not in the way: it gets opened on the way through. With force, nor is a locked
    // one, nor a monster (walked into, it is fought; one whose fight takes you away still is).
    function blockedByEvent(x, y, except, careful, force) {
        if (!window.$dataMap) return true; // between maps: stand still
        if (!Nav.throughTraps && trapAt(x, y)) return true;
        return $gameMap.eventsXyNt(x, y).some((ev) => ev.eventId() !== except && ((ev.isNormalPriority() && !shutDoor(ev) && !(force && (lockedDoor(ev) || foe(ev)))) || (ev.page() && ev.isTriggerIn([1, 2]) && (careful || takesAway(ev)))));
    }
    // Something that starts a fight with whoever touches it.
    function foe(ev) {
        const page = ev.page();
        return !!page && ev.isTriggerIn([1, 2]) && page.list.some((c) => c.code === 301);
    }
    // A tile that sends whoever steps on it to another map is never on the way.
    function takesAway(ev) {
        return ev.page().list.some((c) => c.code === 201);
    }

    // A step was blocked: if a shut door is what stands there, face it and
    // press the action key, as a player would. True while that is under way.
    // A door that stays shut after a few tries (locked) is left for a while. With force, a locked
    // door is pressed too (doorChoice answers it).
    function openDoorAhead(player, dir, force) {
        if (!dir || !window.$dataMap) return false;
        const x = $gameMap.roundXWithDirection(player.x, dir), y = $gameMap.roundYWithDirection(player.y, dir);
        const door = $gameMap.eventsXyNt(x, y).find((ev) => shutDoor(ev) || (force && lockedDoor(ev)));
        if (!door) return false;
        const key = 'door' + $gameMap.mapId() + ':' + door.eventId();
        const now = Date.now();
        const d = BOT.door && BOT.door.key === key ? BOT.door : (BOT.door = { key, tries: 0, at: 0 });
        if (now - d.at < 1500) return true; // its swing takes a moment
        if (++d.tries > 3) {
            Nav.banned.set(key, now + 60000);
            BOT.door = null;
            log('a door here will not open for me');
            return false;
        }
        player.setDirection(dir);
        press('ok');
        d.at = now;
        return true;
    }

    // Tile by tile on this map, around walls and anything standing in the way.
    // Around anything that triggers underfoot too, unless there is no other way. With force (a
    // circle trip), through a locked door or a monster when even that finds nothing.
    Nav.path = function (goalX, goalY, eventId, adjacentOk, force) {
        return Nav.search(goalX, goalY, eventId, adjacentOk, true) || Nav.search(goalX, goalY, eventId, adjacentOk, false)
            || (force ? Nav.search(goalX, goalY, eventId, adjacentOk, false, true) : null);
    };
    Nav.search = function (goalX, goalY, eventId, adjacentOk, careful, force) {
        const w = $dataMap.width, h = $dataMap.height;
        const sx = $gamePlayer.x, sy = $gamePlayer.y;
        const prev = new Int32Array(w * h).fill(-1);
        const goal = (x, y) => (x === goalX && y === goalY) || (adjacentOk && Math.abs(x - goalX) + Math.abs(y - goalY) === 1);
        const queue = [sy * w + sx];
        prev[sy * w + sx] = sy * w + sx;
        const now = Date.now();
        while (queue.length) {
            const cur = queue.shift();
            const x = cur % w, y = (cur / w) | 0;
            if (goal(x, y)) {
                const steps = [];
                for (let at = cur; at !== sy * w + sx; at = prev[at]) steps.unshift(at);
                return steps.map((i) => ({ x: i % w, y: (i / w) | 0 }));
            }
            for (const d of [2, 4, 6, 8]) {
                const nx = $gameMap.roundXWithDirection(x, d), ny = $gameMap.roundYWithDirection(y, d);
                if (!$gameMap.isValid(nx, ny) || prev[ny * w + nx] >= 0) continue;
                if (!$gameMap.isPassable(x, y, d) || !$gameMap.isPassable(nx, ny, 10 - d)) continue;
                // The goal tile is allowed through blockedByEvent; a trap is not a place to stand, even as the goal.
                if (!Nav.throughTraps && trapAt(nx, ny)) continue;
                const isGoal = nx === goalX && ny === goalY;
                if (!isGoal && blockedByEvent(nx, ny, eventId, careful, force)) continue;
                if ((Nav.banned.get(nx + ',' + ny) || 0) > now) continue;
                prev[ny * w + nx] = cur;
                queue.push(ny * w + nx);
            }
        }
        return null;
    };

    // Off this tile, any way that is open.
    function stepAside(player) {
        const free = [2, 4, 6, 8].filter((d) => player.canPass(player.x, player.y, d) && !trapAt($gameMap.roundXWithDirection(player.x, d), $gameMap.roundYWithDirection(player.y, d)));
        if (free.length) player.executeMove(free[Math.randomInt(free.length)]);
    }

    function dirTo(x, y) {
        const dx = x - $gamePlayer.x, dy = y - $gamePlayer.y;
        if (Math.abs(dx) >= Math.abs(dy) && dx) return dx > 0 ? 6 : 4;
        return dy > 0 ? 2 : dy < 0 ? 8 : 0;
    }

    // Trips on foot, through the doors, with whatever lives between:
    //   circle  a partner lies dead; walk to a circle that can call them back
    //   follow  a partner went through a door; go after them
    async function startErrand(dead) {
        // A circle errand goes its own way: out of anyone's line first (party.js would pull it back).
        BOT.goal = null;
        if (Coop.partyLeader) Coop.leaveParty();
        BOT.errand = { kind: 'circle', for: dead.id, name: dead.name, since: Date.now(), plan: null, planning: true, map: 0, steps: null, tries: 0, replans: 0 };
        log('walking to a ritual circle for ' + dead.name);
        await replan();
    }

    async function startChase(who) {
        BOT.goal = null;
        BOT.errand = { kind: 'follow', for: who.id, name: who.name, goalMap: who.m, since: Date.now(), plan: null, planning: true, map: 0, steps: null, tries: 0, replans: 0 };
        log('going after ' + who.name + ' to ' + placeName(who.m));
        await replan();
    }

    // No way through on foot: catch up with them the quick way.
    function jumpTo(who) {
        BOT.errand = null;
        BOT.lastHop = Date.now();
        BOT.stuck = 0;
        // On foot only (options.walkOnly, for test runs): no jumping; look for a way out instead.
        if (options.walkOnly) {
            if (BOT.mode !== 'explore') log('no way on foot to ' + (who ? who.name : 'them') + '; looking for a way out');
            BOT.mode = 'explore';
            BOT.lost = Date.now();
            return;
        }
        if (who && who.m && !$gamePlayer.isTransferring()) {
            Coop.transferTo(who, 2);
            log('no way on foot; catching up with ' + who.name + ' on ' + placeName(who.m));
        }
    }

    async function replan() {
        const e = BOT.errand;
        if (!e) return;
        e.planning = true;
        e.steps = null;
        const isGoal = e.kind === 'circle' ? (id, data, reach) => Nav.liveCircles(data, id).some((c) => reach(c.x, c.y)) : (id) => id === e.goalMap;
        // Going round in circles: give it up rather than burn the night on it.
        const plan = ++e.replans > 20 ? null : await Nav.plan(isGoal, { clear: e.kind === 'circle' });
        if (BOT.errand !== e) return;
        e.planning = false;
        e.plan = plan;
        e.map = $gameMap.mapId();
        if (!plan) {
            if (e.kind === 'follow') { jumpTo(Coop.peers.get(e.for)); return; }
            if (e.kind === 'explore') { Nav.banned.set('m' + e.goalMap, Date.now() + 600000); BOT.errand = null; return; }
            // Said plainly, model or not: the dead partner needs to know to let go.
            Coop.say('I cannot find a ritual circle I can reach from here. If none turns up, hold Esc to let go.');
            log('no way to a working circle');
            BOT.errand = null;
            BOT.noWayUntil = Date.now() + 120000;
            return;
        }
        log((e.kind === 'circle' ? 'circle on ' : 'after them to ') + placeName(plan.goal) + ', ' + plan.hops.length + ' door(s) away');
    }

    // Where the errand wants to stand next on this map, and the event there.
    function errandTarget() {
        const e = BOT.errand;
        if (!e || !e.plan || !window.$dataMap) return null;
        const here = $gameMap.mapId();
        // First to whatever asks the question that sends the one in the way off (clearerHere).
        if (e.clearing && !e.clearing.doneAt && e.clearing.map === here) {
            const ev = $gameMap.event(e.clearing.ev);
            if (ev && ev.page()) return { x: ev.x, y: ev.y, ev, clear: true };
        }
        if (here === e.plan.goal && e.kind !== 'circle') return { arrived: true };
        if (here === e.plan.goal) {
            const live = Nav.liveCircles($dataMap, here);
            const c = live
                .map((c) => ({ c, ev: $gameMap.event(c.ev) }))
                .filter((o) => o.ev && o.ev.page() && o.ev.isTriggerIn([0]))
                .sort((a, b) => $gameMap.distance($gamePlayer.x, $gamePlayer.y, a.c.x, a.c.y) - $gameMap.distance($gamePlayer.x, $gamePlayer.y, b.c.x, b.c.y))[0];
            // Unspent but not usable right now: look elsewhere for a while.
            if (!c) for (const l of live) banCircle(here, l.ev);
            return c ? { x: c.ev.x, y: c.ev.y, ev: c.ev, circle: here } : null;
        }
        const hop = e.plan.hops.find((h) => h.map === here);
        if (!hop) return null;
        const ev = $gameMap.event(hop.ev);
        return ev ? { x: ev.x, y: ev.y, ev, hop } : null;
    }

    // The way a page wants the player to face, if it asks (the Blood pit's mechanism: left). 0: any.
    function facingAsked(ev) {
        const page = ev.page();
        const c = page && page.list.find((c) => c.code === 111 && c.parameters[0] === 6 && c.parameters[1] === -1);
        return c ? c.parameters[2] : 0;
    }

    function banCircle(mapId, eventId) {
        Nav.banned.set('c' + mapId + ':' + eventId, Date.now() + 180000);
    }

    // Where this step failed for good: that door or that circle is off the plan for a while.
    function giveUpOn(t) {
        if (t.hop) Nav.banned.set(t.hop.map + ':' + t.hop.ev, Date.now() + 180000);
        if (t.circle) banCircle(t.circle, t.ev.eventId());
    }

    function errandStep(player) {
        const e = BOT.errand;
        if (!e || e.planning) return;
        if ($gameMap.mapId() !== e.map) {
            // Through a door. Still on the plan, or somewhere it did not expect.
            const expected = e.plan && (e.plan.goal === $gameMap.mapId() || e.plan.hops.some((h) => h.map === $gameMap.mapId()));
            // Back on a map it already left on this trip: the way bounced it.
            const back = (e.been = e.been || []).indexOf($gameMap.mapId()) >= 0;
            if (e.been.indexOf(e.map) < 0) e.been.push(e.map);
            if (back) e.bounces = (e.bounces || 0) + 1;
            e.map = $gameMap.mapId();
            e.steps = null;
            e.tries = 0;
            if (e.bounces > 4) {
                log('going round in circles; giving this trip up');
                if (e.kind === 'follow') jumpTo(Coop.peers.get(e.for));
                else { BOT.errand = null; if (e.kind === 'circle') BOT.noWayUntil = Date.now() + 120000; }
                return;
            }
            if (!expected || back) { replan(); return; }
        }
        if (e.clearing && e.clearing.map !== $gameMap.mapId()) e.clearing = null;
        // The answer is given (by anyone): they move off. A moment for that before any "no path".
        if (e.clearing && !e.clearing.doneAt && e.clearing.sws.some((s) => $gameSwitches.value(s))) { e.clearing.doneAt = Date.now(); e.steps = null; log('they are moving out of the way'); }
        const t = errandTarget();
        if (t && t.arrived) { BOT.errand = null; log('caught up on ' + placeName($gameMap.mapId())); return; }
        if (!t) { replan(); return; }
        const solid = t.ev.isNormalPriority();
        const atGoal = solid ? Math.abs(t.x - player.x) + Math.abs(t.y - player.y) === 1 : t.x === player.x && t.y === player.y;
        if (atGoal) {
            if (solid) player.setDirection(dirTo(t.x, t.y));
            else if (facingAsked(t.ev)) player.setDirection(facingAsked(t.ev));
            if (t.ev.isTriggerIn([0])) press('ok');
            else if (solid) player.executeMove(dirTo(t.x, t.y)); // bump to set off a touch door
            else { player.executeMove(10 - player.direction()); } // off and on again
            if (++e.tries > 12) {
                // This will not open for us. Another way, for a while.
                log('the way at ' + t.x + ',' + t.y + ' did not take me; trying another');
                if (t.clear) { Nav.banned.set('clear' + $gameMap.mapId() + ':' + t.ev.eventId(), Date.now() + 180000); e.clearing = null; }
                giveUpOn(t);
                e.tries = 0;
                replan();
            }
            return;
        }
        if (!e.steps || !e.steps.length) {
            e.steps = Nav.path(t.x, t.y, t.ev.eventId(), solid, e.kind === 'circle');
            if (!e.steps) {
                if (e.clearing && e.clearing.doneAt && Date.now() - e.clearing.doneAt < 20000) return; // still walking off
                // Someone stands in the way who leaves after an answer: go and give it (circle trips only:
                // it spends a scene for everyone, worth it to call a partner back, not to follow one).
                const c = e.kind === 'circle' && !e.clearing && !t.clear && clearerHere(t);
                if (c) { e.clearing = Object.assign(c, { map: $gameMap.mapId() }); log('someone stands in the way; going to ' + c.x + ',' + c.y + ' so they move'); return; }
                if (t.clear) Nav.banned.set('clear' + $gameMap.mapId() + ':' + t.ev.eventId(), Date.now() + 180000);
                e.clearing = null;
                log('no path from ' + player.x + ',' + player.y + ' to ' + t.x + ',' + t.y + '; trying another way');
                giveUpOn(t);
                replan();
                return;
            }
        }
        if (!e.steps.length) { e.steps = null; stepAside(player); return; } // on the goal's own tile
        const next = e.steps[0];
        const x = player.x, y = player.y;
        player.executeMove(dirTo(next.x, next.y));
        if (player.x === next.x && player.y === next.y) { e.steps.shift(); BOT.stuck = 0; return; }
        if (player.x === x && player.y === y && openDoorAhead(player, dirTo(next.x, next.y), e.kind === 'circle')) { BOT.stuck = 0; return; }
        if (player.x === x && player.y === y && ++BOT.stuck > 6) {
            // Something is standing there. Around it.
            Nav.banned.set(next.x + ',' + next.y, Date.now() + 4000);
            e.steps = null;
            BOT.stuck = 0;
        }
    }

    // Own walking never lands on a trap. A forced route (the game walking this body) still does.
    const _moveStraight = Game_Player.prototype.moveStraight;
    Game_Player.prototype.moveStraight = function (d) {
        if (!this.isMoveRouteForcing() && trapAt($gameMap.roundXWithDirection(this.x, d), $gameMap.roundYWithDirection(this.y, d))) { this.setMovementSuccess(false); return; }
        _moveStraight.call(this, d);
    };
    const _locate = Game_Player.prototype.locate;
    Game_Player.prototype.locate = function (x, y) {
        // A door follow transfers onto the leader. A step onto a trap still does not.
        if (!this.isTransferring() && trapAt(x, y)) return;
        _locate.call(this, x, y);
    };

    // What a search just now is about to pick up, so the journal can name it a moment later.
    function rememberLoot(label) {
        BOT.looting = { label: label || 'body', until: Date.now() + 4000 };
    }

    // Walk to a goal from the latest reply and do the obvious thing there.
    // A circle is never used. A bed is used only while the leader is already resting.
    // A door is opened only when it stays on the leader's map, unless this body is exploring.
    function goalStep(player) {
        const g = BOT.goal;
        if (!g) return false;
        if (inFight() || BOT.mode === 'wait' || Coop.dead || BOT.deadSilent) { BOT.goal = null; return false; }
        if (!window.$gameMap || $gameMap.mapId() !== g.map) { BOT.goal = null; return false; }
        const who = leader();
        if (who && who.m && who.m !== $gameMap.mapId() && BOT.mode !== 'explore') { BOT.goal = null; return false; }
        if (g.kind === 'circle') { BOT.goal = null; return false; }
        if (g.kind === 'door' && BOT.mode !== 'explore' && (!who || g.to !== who.m)) { BOT.goal = null; return false; }
        if (g.kind === 'bed' && !leaderResting()) { BOT.goal = null; return false; }
        if (tooFarFromLeader(g.x, g.y)) { BOT.goal = null; return false; }
        const ev = g.ev && $gameMap.event(g.ev);
        if (!ev || ev._erased) { BOT.goal = null; return false; }
        if (g.kind === 'loot') {
            const gives = ev.page() && pageGives(ev.page());
            if (!gives || BOT.visited.has(g.map + ':' + g.ev)) { BOT.goal = null; return false; }
        }
        const solid = ev.isNormalPriority();
        const at = solid ? Math.abs(ev.x - player.x) + Math.abs(ev.y - player.y) === 1 : ev.x === player.x && ev.y === player.y;
        if (at) {
            if (solid) player.setDirection(dirTo(ev.x, ev.y));
            if (g.kind === 'loot') rememberLoot(g.label);
            if (g.kind === 'door' && !ev.isTriggerIn([0])) player.executeMove(dirTo(ev.x, ev.y));
            else press('ok');
            g.tries = (g.tries || 0) + 1;
            // One press for a person. A search that does not resolve is left after a few tries.
            if (g.kind === 'npc') { journal('spoke to ' + g.label); BOT.goal = null; }
            else if (g.tries > 6) {
                if (g.kind === 'loot') BOT.visited.add(g.map + ':' + g.ev);
                if (g.kind === 'door' && g.to) BOT.beenMaps.add(g.to);
                BOT.goal = null;
            }
            return true;
        }
        if (!g.steps || !g.steps.length) {
            g.steps = Nav.path(ev.x, ev.y, ev.eventId(), solid);
            if (!g.steps) { BOT.goal = null; return false; }
        }
        const next = g.steps[0];
        if (!next || trapAt(next.x, next.y) || tooFarFromLeader(next.x, next.y)) { BOT.goal = null; return false; }
        const bx = player.x, by = player.y;
        player.executeMove(dirTo(next.x, next.y));
        if (player.x === next.x && player.y === next.y) g.steps.shift();
        else if (player.x === bx && player.y === by && openDoorAhead(player, dirTo(next.x, next.y))) return true;
        else if (player.x === bx && player.y === by) { BOT.goal = null; return false; }
        return true;
    }

    // Every time the engine asks the player for input, this decides the step.
    Game_Player.prototype.moveByInput = function () {
        if (!Coop.world.live || this.isMoving() || !this.canMove()) return;
        if (BOT.errand) return errandStep(this);
        if (BOT.goal && goalStep(this)) return;
        if (BOT.giving && handOver()) {
            const peer = Coop.peers.get(BOT.giving.peer);
            const dir = peer ? this.findDirectionTo(peer.x, peer.y) : 0;
            if (dir > 0 && !trapAt($gameMap.roundXWithDirection(this.x, dir), $gameMap.roundYWithDirection(this.y, dir))) this.executeMove(dir);
            return;
        }
        if ((BOT.mode === 'follow' || Coop.partyLeader) && BOT.mode !== 'wait' && forageStep(this)) return;
        if (Coop.partyLeader && Coop.partyStep(this)) return;
        // A wait it chose itself (nothing left to search) is tried again in a while: doors open, bans run out.
        if (BOT.mode === 'wait' && BOT.selfWait && Date.now() - BOT.selfWait > 120000) { BOT.selfWait = 0; BOT.mode = 'explore'; BOT.explore = null; }
        if (BOT.mode === 'wait') return;
        if (BOT.mode === 'explore') return exploreStep(this);
        const who = leader();
        if (!who || who.m !== $gameMap.mapId() || who.st === 'dead') return;
        const dist = Math.abs(who.x - this.x) + Math.abs(who.y - this.y);
        if (dist === 0) {
            // Standing on the same tile hides the bot behind the player; step off.
            stepAside(this);
            return;
        }
        if (dist <= 2) { BOT.stuck = 0; BOT.trail = null; return; }
        let dir;
        {
            // Round corners, through rooms and shut doors: a proper path,
            // worked out again whenever they have moved on. (The engine's own
            // short-range step treats a shut door as a wall.)
            const t = BOT.trail;
            if (!t || t.x !== who.x || t.y !== who.y || !t.steps.length) {
                const steps = Nav.path(who.x, who.y, 0, true);
                BOT.trail = steps ? { x: who.x, y: who.y, steps } : null;
            }
            const next = BOT.trail && BOT.trail.steps[0];
            if (next) { dir = dirTo(next.x, next.y); BOT.trapTold = ''; }
            else if (BOT.trail) dir = 0;
            else {
                // No way that stays off the traps. The engine's own step would walk onto one.
                Nav.throughTraps = true;
                const risky = Nav.search(who.x, who.y, 0, true, false);
                Nav.throughTraps = false;
                if (risky && risky.some((s) => trapAt(s.x, s.y))) { tellTrap(); dir = 0; }
                else dir = this.findDirectionTo(who.x, who.y);
            }
        }
        const x = this.x, y = this.y;
        if (dir > 0) this.executeMove(dir);
        if (BOT.trail && BOT.trail.steps.length && this.x === BOT.trail.steps[0].x && this.y === BOT.trail.steps[0].y) BOT.trail.steps.shift();
        if (this.x === x && this.y === y && openDoorAhead(this, dir)) { BOT.stuck = 0; return; }
        if (this.x === x && this.y === y) { BOT.stuck++; BOT.trail = null; } else BOT.stuck = 0;
    };
    //--- exploring alone --------------------------------------------------------

    // Told to explore, it searches what it has not searched (bodies, barrels,
    // chests: anything whose page gives items when you interact), then goes
    // through a door to somewhere it has not been. It says what it finds.
    BOT.visited = new Set(); // "map:event" searched already
    BOT.seenMaps = new Map(); // map id -> when last there

    // The developer's test tiles on the entrance (invisible; they hand over
    // the Passages, keys and companions): never touched.
    const CHEATS = new Set(['1:140', '1:323']);
    function lootHere() {
        if (!window.$dataMap) return [];
        const now = Date.now();
        return $gameMap.events().filter((ev) => {
            const key = $gameMap.mapId() + ':' + ev.eventId();
            if (ev._erased || CHEATS.has(key) || BOT.visited.has(key) || (Nav.banned.get('x' + key) || 0) > now) return false;
            if (isTrapGraphic(ev) || isBed(ev)) return false;
            const page = ev.page();
            if (!page || !ev.isTriggerIn([0])) return false;
            if (Coop.world && Coop.world.othersScene(ev)) return false;
            return pageGives(page);
        });
    }
    // Clean food sitting in a container close enough to step over to.
    function foodNearby() {
        if (!window.$gamePlayer) return false;
        return lootHere().some((ev) => {
            if (Math.abs(ev.x - $gamePlayer.x) + Math.abs(ev.y - $gamePlayer.y) > 4) return false;
            return ev.page().list.some((c) => c.code === 126 && isFood($dataItems[c.parameters[0]]));
        });
    }
    // While following or in a line: a body, barrel, chest or crate a few tiles off the walk.
    // Not a trip of its own, and never something that would start on somebody else.
    function forageStep(player) {
        if (BOT.mode === 'wait' || BOT.mode === 'explore' || BOT.errand) { BOT.forage = null; return false; }
        if (!(BOT.mode === 'follow' || Coop.partyLeader)) { BOT.forage = null; return false; }
        const who = leader();
        if (!who || who.m !== $gameMap.mapId() || who.st === 'dead') { BOT.forage = null; return false; }
        if (Math.abs(who.x - player.x) + Math.abs(who.y - player.y) > 6) { BOT.forage = null; return false; }
        let f = BOT.forage;
        if (!f || f.map !== $gameMap.mapId()) {
            if (Math.abs(who.x - player.x) + Math.abs(who.y - player.y) > 3) return false;
            const near = lootHere().filter((ev) => {
                const d = Math.abs(ev.x - player.x) + Math.abs(ev.y - player.y);
                return d > 0 && d <= 4;
            });
            if (!near.length) return false;
            const me = $gameParty.leader();
            const hungry = me && me.currentExp() < 100;
            const givesFood = (ev) => ev.page().list.some((c) => c.code === 126 && isFood($dataItems[c.parameters[0]]));
            near.sort((a, b) => (hungry && givesFood(a) !== givesFood(b) ? (givesFood(a) ? -1 : 1) : 0) || Math.abs(a.x - player.x) + Math.abs(a.y - player.y) - (Math.abs(b.x - player.x) + Math.abs(b.y - player.y)));
            const ev = near[0];
            const solid = ev.isNormalPriority();
            const steps = Nav.path(ev.x, ev.y, ev.eventId(), solid);
            if (!steps || steps.length > 6) return false;
            f = BOT.forage = { id: ev.eventId(), map: $gameMap.mapId(), steps, tries: 0 };
        }
        const ev = $gameMap.event(f.id);
        const page = ev && ev.page();
        if (!ev || ev._erased || !pageGives(page) || BOT.visited.has(f.map + ':' + f.id)) { BOT.forage = null; return false; }
        const solid = ev.isNormalPriority();
        const at = solid ? Math.abs(ev.x - player.x) + Math.abs(ev.y - player.y) === 1 : ev.x === player.x && ev.y === player.y;
        if (at) {
            if (solid) player.setDirection(dirTo(ev.x, ev.y));
            rememberLoot(thingName(ev, 'body'));
            BOT.pressing = f.map + ':' + f.id;
            press('ok');
            if (++f.tries > 4) { BOT.visited.add(f.map + ':' + f.id); BOT.forage = null; }
            return true;
        }
        if (!f.steps || !f.steps.length) {
            f.steps = Nav.path(ev.x, ev.y, ev.eventId(), solid);
            if (!f.steps || f.steps.length > 6) { BOT.forage = null; return false; }
        }
        const next = f.steps[0];
        if (!next || trapAt(next.x, next.y)) { BOT.forage = null; return false; }
        const bx = player.x, by = player.y;
        player.executeMove(dirTo(next.x, next.y));
        if (player.x === next.x && player.y === next.y) f.steps.shift();
        else if (player.x === bx && player.y === by) { BOT.forage = null; return false; }
        return true;
    }

    // Everything else here that does something when used, not tried yet.
    function pokeHere() {
        const now = Date.now();
        return $gameMap.events().filter((ev) => {
            const key = $gameMap.mapId() + ':' + ev.eventId();
            if (ev._erased || CHEATS.has(key) || BOT.visited.has(key) || (Nav.banned.get('x' + key) || 0) > now) return false;
            const page = ev.page();
            return !!page && ev.isTriggerIn([0]) && page.list.length > 1;
        });
    }

    // The nearest door to a map it has not been on. A test run's host never
    // runs out: with all seen, the one it was on longest ago.
    function unseenDoor() {
        const here = $gameMap.mapId();
        const now = Date.now();
        const when = (x) => BOT.seenMaps.get(x.to) || 0;
        return Nav.exits($dataMap, here)
            .filter((x) => (options.lead || !BOT.seenMaps.has(x.to)) && !((Nav.banned.get('m' + x.to) || 0) > now) && !((Nav.banned.get(here + ':' + x.ev) || 0) > now))
            .sort((a, b) => when(a) - when(b) || $gameMap.distance($gamePlayer.x, $gamePlayer.y, a.x, a.y) - $gameMap.distance($gamePlayer.x, $gamePlayer.y, b.x, b.y))[0];
    }

    function exploreStep(player) {
        BOT.seenMaps.set($gameMap.mapId(), Date.now());
        let x = BOT.explore;
        if (!x || x.map !== $gameMap.mapId()) x = BOT.explore = { map: $gameMap.mapId(), target: 0, steps: null, tries: 0 };
        let ev = x.target ? $gameMap.event(x.target) : null;
        if (!ev || BOT.visited.has(x.map + ':' + x.target)) {
            const byDistance = (a, b) => $gameMap.distance(player.x, player.y, a.x, a.y) - $gameMap.distance(player.x, player.y, b.x, b.y);
            let near = lootHere().sort(byDistance)[0];
            // Nothing left to search here: on to somewhere new.
            const door = near ? null : unseenDoor();
            // A test run's host with no way on tries what a curious player would: each lever, sign or door once.
            if (!near && !door && options.lead) near = pokeHere().sort(byDistance)[0];
            if (!near) {
                if (door) {
                    BOT.errand = { kind: 'explore', for: 0, name: '', goalMap: door.to, since: Date.now(), plan: { goal: door.to, hops: [Object.assign({ map: $gameMap.mapId() }, door)] }, planning: false, map: $gameMap.mapId(), steps: null, tries: 0, replans: 0 };
                    log('exploring on into ' + placeName(door.to));
                } else if (!x.done) {
                    x.done = true;
                    // Nothing new one door away: the nearest place not yet seen, however many doors off.
                    const now = Date.now();
                    Nav.plan((id) => !BOT.seenMaps.has(id) && !((Nav.banned.get('m' + id) || 0) > now)).then(function (plan) {
                        // Something else came first (a circle trip): planned again once that is over.
                        if (BOT.mode !== 'explore' || BOT.errand || BOT.explore !== x) { x.done = false; return; }
                        // Or any door it can walk to and has not taken lately, seen or not: a map can be in
                        // pieces joined only through another map (Ancient city 111 <-> 114), which no plan by maps sees.
                        const here = $gameMap.mapId(), used = BOT.usedDoors = BOT.usedDoors || new Map();
                        const open = !plan && Nav.exits($dataMap, here).find((d) => {
                            const ev = $gameMap.event(d.ev);
                            return ev && ev.page() && !((used.get(here + ':' + d.ev) || 0) > Date.now() - 300000) && !((Nav.banned.get(here + ':' + d.ev) || 0) > Date.now()) && Nav.path(d.x, d.y, d.ev, ev.isNormalPriority());
                        });
                        if (open) {
                            used.set(here + ':' + open.ev, Date.now());
                            plan = { goal: open.to, hops: [Object.assign({ map: here }, open)] };
                        }
                        if (plan) {
                            x.done = false;
                            BOT.errand = { kind: 'explore', for: 0, name: '', goalMap: plan.goal, since: Date.now(), plan, planning: false, map: here, steps: null, tries: 0, replans: 0 };
                            log('exploring on toward ' + placeName(plan.goal) + ', ' + plan.hops.length + ' door(s) away');
                            return;
                        }
                        if (BOT.doneSaid !== $gameMap.mapId()) {
                            BOT.doneSaid = $gameMap.mapId();
                            note('You have searched everything you can reach from here. Tell your partner, and wait for them.');
                            BOT.lastNoteAt = 0;
                        }
                        BOT.mode = 'wait';
                        BOT.selfWait = Date.now();
                    });
                }
                return;
            }
            x.target = near.eventId();
            x.steps = null;
            x.tries = 0;
            ev = near;
        }
        const solid = ev.isNormalPriority();
        const at = solid ? Math.abs(ev.x - player.x) + Math.abs(ev.y - player.y) === 1 : ev.x === player.x && ev.y === player.y;
        if (at) {
            if (solid) player.setDirection(dirTo(ev.x, ev.y));
            rememberLoot(thingName(ev, 'body'));
            BOT.pressing = x.map + ':' + x.target;
            press('ok');
            // Searched once it has been tried; the event itself says what was there.
            if (++x.tries > 3) BOT.visited.add(x.map + ':' + x.target);
            return;
        }
        if (!x.steps || !x.steps.length) {
            x.steps = Nav.path(ev.x, ev.y, ev.eventId(), solid);
            if (!x.steps) { Nav.banned.set('x' + x.map + ':' + x.target, Date.now() + 300000); x.target = 0; return; }
        }
        if (!x.steps.length) { x.steps = null; stepAside(player); return; } // on the goal's own tile
        const next = x.steps[0];
        const bx = player.x, by = player.y;
        player.executeMove(dirTo(next.x, next.y));
        if (player.x === next.x && player.y === next.y) { x.steps.shift(); BOT.stuck = 0; return; }
        if (player.x === bx && player.y === by && openDoorAhead(player, dirTo(next.x, next.y))) { BOT.stuck = 0; return; }
        if (player.x === bx && player.y === by && ++BOT.stuck > 6) {
            Nav.banned.set(next.x + ',' + next.y, Date.now() + 4000);
            x.steps = null;
            BOT.stuck = 0;
        }
    }

    // A search that started is a search done: the presses after it only re-read the same body.
    const _eventStart = Game_Event.prototype.start;
    Game_Event.prototype.start = function () {
        if (BOT.pressing && BOT.pressing === $gameMap.mapId() + ':' + this.eventId()) {
            BOT.visited.add(BOT.pressing);
            BOT.pressing = '';
        }
        _eventStart.call(this);
    };

    // What it picks up while out on its own.
    const _gainItem = Game_Party.prototype.gainItem;
    Game_Party.prototype.gainItem = function (item, amount, includeEquip) {
        _gainItem.call(this, item, amount, includeEquip);
        if (item && amount > 0 && BOT.mode === 'explore' && this === window.$gameParty && !this.inBattle() && Coop.world.live) note('You found ' + item.name + (amount > 1 ? ' x' + amount : '') + '.');
        if (item && amount > 0 && this === window.$gameParty && !this.inBattle() && Coop.world.live && BOT.looting && Date.now() < BOT.looting.until) {
            journal('searched the ' + BOT.looting.label + ': ' + item.name);
            BOT.looting = null;
        }
        // A weapon or armour better than what it wears goes on, as a player would.
        // Not for what its own change of clothes hands back (each piece taken off is a
        // gain: 10/21 that scheduled another change per piece, until the page froze).
        if (item && amount > 0 && (DataManager.isWeapon(item) || DataManager.isArmor(item)) && this === window.$gameParty && !this.inBattle() && Coop.world.live && !BOT.dressing) {
            const me = this.leader();
            if (me) BOT.dressing = setTimeout(function () {
                if ($gameParty.inBattle() || BOT.giving) { BOT.dressing = 0; return; }
                const before = me.equips().map((e) => e && e.name).join();
                try { me.optimizeEquipments(); } finally { BOT.dressing = 0; }
                if (me.equips().map((e) => e && e.name).join() !== before) log('now wearing ' + me.equips().filter(Boolean).map((e) => e.name).join(', '));
            }, 0);
        }
    };

    Game_Player.prototype.updateDashing = function () {
        if (BOT.errand) { this._dashing = !$gameMap.isDashDisabled(); return; }
        const who = leader();
        this._dashing = !!who && who.m === $gameMap.mapId() && Coop.distanceTo(who) > 5 && !$gameMap.isDashDisabled();
    };

    //--- the loop ---------------------------------------------------------------

    // A wait ends when this body is attacked, or the one who said it leaves the map.
    function breakWait() {
        if (BOT.mode !== 'wait' || !BOT.waitFor) return '';
        const w = BOT.waitFor;
        const me = window.$gameParty && $gameParty.leader();
        if (SceneManager._scene instanceof Scene_Battle || (Coop.battle && Coop.battle.role === 'owner')) return 'a fight started';
        if (me && me.hp < w.hp) return 'hurt';
        let peer = w.id && Coop.peers.get(w.id);
        if ((!peer || /^Player \d+$/.test(peer.name || '')) && w.name) {
            const named = peerNamed(w.name);
            if (named) { w.id = named.id; peer = named; w.missed = 0; }
        }
        if (!peer) {
            if (!w.id && !w.name) return '';
            w.missed = w.missed || Date.now();
            if (Date.now() - w.missed < ORDER_FOR) return '';
            return 'they left';
        }
        if (!peer.st || peer.st === 'dead') return 'they left';
        if (peer.st === 'title') return peer._inWorld ? 'they left' : '';
        if (w.map && peer.m && peer.m !== w.map) return 'they left the map';
        return '';
    }
    function dropWait(why) {
        // Back to the one who said wait, while they are still about; else whoever is.
        const w = BOT.waitFor;
        const teller = (w && w.name && peerNamed(w.name)) || (w && w.id && Coop.peers.get(w.id));
        BOT.mode = 'follow';
        if (teller && teller.st && teller.st !== 'title') stick(teller);
        else { BOT.with = 0; BOT.withName = ''; withMissed = 0; }
        BOT.waitFor = null;
        log('the wait is over');
        Coop.note('the wait is over (' + why + ')');
    }

    BOT.tick = function () {
        const scene = SceneManager._scene;
        if (!scene || !Coop.connected || BOT.leaving) return;
        if (scene instanceof Scene_Title || scene instanceof Scene_Gameover) {
            BOT.errand = null;
            if (scene instanceof Scene_Title && scene.isReady && !scene.isReady()) return;
            if (scene instanceof Scene_Gameover) { press('ok'); return; }
            if (Date.now() - BOT.joinedAt < 5000) return; // on its way in
            // A park that just landed leaves the title on the next frame: a new game now would overwrite it.
            if (SceneManager.isSceneChanging()) return;
            if (BOT.awaitPark && Date.now() - BOT.awaitPark < 60000) return;
            BOT.cameBack = ''; // whatever it was, it did not get it onto the map
            // The host says whether it kept a dropped session; wait a moment for that.
            BOT.titleAt = BOT.titleAt || Date.now();
            if (!BOT.parkKnown && Date.now() - BOT.titleAt < 4000) return;
            // A test run that has ended stays ended (options.once).
            if (options.lead && options.once && BOT.played) { log('the run is over'); return; }
            if (options.lead) { if (!BOT.comeBack()) BOT.start(); return; }
            // By the opening, only once the leader's character is known, so as not to take the same one.
            if (!BOT.leaving && !Coop.dead && leader() && leader().st !== 'dead' && (!options.intro || (leader().ini || []).length)) { if (!BOT.comeBack()) (options.intro ? BOT.start() : BOT.join()); }
            else log('waiting at the title for a player to be in the dungeon');
            return;
        }
        if (Coop.world.live) BOT.played = true;
        if (BOT.intro && Coop.world.live) { BOT.intro = false; becameCharacter(); }
        if (BOT.intro && !(window.$gameSwitches && $gameSwitches.value(79)) && introStep(scene)) return;
        // A name asked for later in the game (some events do): the one offered.
        if (scene instanceof Scene_Name) { introStep(scene); return; }
        BOT.titleAt = 0;
        BOT.parkKnown = false;
        if (BOT.cameBack && scene instanceof Scene_Map && scene.isActive()) {
            // Called back after F8 sent it home: its own body, at the player's side like any call.
            const who = BOT.cameBack === 'park' && BOT.fromHome && leader();
            BOT.cameBack = '';
            becameCharacter();
            const near = who && who.m === $gameMap.mapId() && Math.abs(who.x - $gamePlayer.x) + Math.abs(who.y - $gamePlayer.y) <= 3;
            if (who && who.m && !near && !$gamePlayer.isTransferring()) { Coop.transferTo(who, 2); log('back from home; joining ' + who.name); }
        }
        if (BOT.needStart && scene instanceof Scene_Map && scene.isActive() && !$gamePlayer.isTransferring()) {
            BOT.needStart = false;
            $gameSwitches.setValue(79, true); // the game's own "the run has begun"
        }
        if (!Coop.dead && BOT.wasDead && scene instanceof Scene_Map) {
            BOT.wasDead = false;
            BOT.deadSilent = false;
            note('You are alive again.');
        }
        if (Coop.dead) {
            if (!BOT.wasDead) {
                BOT.wasDead = true;
                speak('Dead.', true);
                BOT.deadSilent = true;
            }
            BOT.goal = null;
            BOT.errand = null;
            log('dead; a ritual circle can bring me back');
            return;
        }
        const who = leader();
        if (scene instanceof Scene_CoopSpectate) { BOT.goal = null; log('fighting beside ' + (who ? who.name : 'someone')); return; }
        if (scene instanceof Scene_Battle) {
            BOT.goal = null;
            const fought = breakWait();
            if (fought) dropWait(fought);
            log('in a fight of my own');
            ownFight(scene);
            return;
        }
        if (!(scene instanceof Scene_Map)) { press('cancel'); return; }
        if (!Coop.world.live) {
            const shut = Coop.world.otherRun || Coop.world.sameAs;
            BOT.outSince = shut ? BOT.outSince || Date.now() : 0;
            if (shut && Date.now() - BOT.outSince > 5000) {
                BOT.outSince = 0;
                BOT.parked = false;
                log('that was a different run from theirs; back to the title');
                SceneManager.goto(Scene_Title);
            }
            return;
        }
        BOT.outSince = 0;
        const whyWait = breakWait();
        if (whyWait) dropWait(whyWait);
        keepFed();
        keepWell();
        watchConditions();
        if ($gameMessage.isChoice()) { chooseInDialogue(scene); return; }
        if ($gameMessage.isBusy()) {
            // A partner watching through these eyes gets a moment to read.
            BOT.msgSince = BOT.msgSince || Date.now();
            if (Date.now() - BOT.msgSince > 2200) { press('ok'); BOT.msgSince = 0; }
            return;
        }
        BOT.msgSince = 0;
        if ($gameMap.isEventRunning()) return;
        // A partner lies dead: go and get them.
        const dead = humans().find((p) => p.st === 'dead');
        const circleTrip = BOT.errand && BOT.errand.kind === 'circle';
        if (dead && !circleTrip && !(BOT.noWayUntil > Date.now()) && !(Date.now() - (BOT.calledAt || 0) < 10000)) { startErrand(dead); return; }
        if (circleTrip && (!dead || dead.id !== BOT.errand.for)) { BOT.errand = null; log('the errand is over'); return; }
        if (circleTrip) { log('on the way to a circle for ' + BOT.errand.name); return; }
        // A test run's host has nobody to follow: it goes on into the dungeon.
        if (options.lead) { if (BOT.mode !== 'explore') { BOT.mode = 'explore'; BOT.explore = null; } return; }
        if (!who) {
            // A short drop of the one we follow is not "everyone has left".
            if ((BOT.withName || options.follow) && withMissed && Date.now() - withMissed < ORDER_FOR) {
                BOT.aloneSince = 0;
                log('waiting for ' + (BOT.withName || options.follow) + ' to come back');
                return;
            }
            // Nobody left to follow. A bot must not keep a world going on its
            // own: the next player to start would walk into whatever it did there.
            BOT.aloneSince = BOT.aloneSince || Date.now();
            if (Date.now() - BOT.aloneSince > 12000) {
                BOT.aloneSince = 0;
                BOT.joinedAt = Date.now();
                log('everyone has left; going back to the title to wait');
                SceneManager.goto(Scene_Title);
            } else log('nobody to follow');
            return;
        }
        BOT.aloneSince = 0;
        if (who.st === 'dead') { log(who.name + ' is dead; waiting'); return; }
        if (BOT.mode === 'wait') { BOT.errand = null; log('waiting where told'); return; }
        // In someone's party the line itself takes this partner through doors (party.js).
        if (Coop.partyLeader) { BOT.errand = null; log('walking in ' + who.name + "'s party"); return; }
        // Cut off and looking for a way: back to following once together, or to try again in a while.
        if (BOT.lost && (who.m === $gameMap.mapId() || Date.now() - BOT.lost > 45000)) { BOT.lost = 0; BOT.mode = 'follow'; BOT.explore = null; BOT.errand = null; }
        if (BOT.mode === 'explore') { log('exploring alone'); return; }
        const sameMap = who.m === $gameMap.mapId();
        if (!sameMap && BOT.goal) BOT.goal = null;
        if (sameMap) BOT.lastSeen = { id: who.id, m: who.m, x: who.x, y: who.y };
        const chase = BOT.errand && BOT.errand.kind === 'follow' ? BOT.errand : null;
        // Close by when they went through: after them at once, the way a
        // person does with F. Walking is for when it was too far off for that.
        if (!sameMap && walkedOut(who) && Coop.follow && Coop.follow()) { BOT.errand = null; log('went after ' + who.name + ' through the door'); return; }
        if (!sameMap && who.m && !$gamePlayer.isTransferring()) {
            // They went through a door: after them, on foot. Somewhere new
            // since setting off, or too long on the way: think again, or jump.
            if (!chase || chase.for !== who.id) { startChase(who); return; }
            if (chase.goalMap !== who.m) { chase.goalMap = who.m; chase.since = Date.now(); replan(); return; }
            if (Date.now() - chase.since > 60000) { jumpTo(who); return; }
            log('going after ' + who.name);
            return;
        }
        if (chase && sameMap) BOT.errand = null;
        // Hopelessly cut off on the same map (half a minute without a step): the quick way.
        if (sameMap && BOT.stuck > 1800 && Date.now() - BOT.lastHop > 4000) { jumpTo(who); return; }
        if (sameMap) log('following ' + who.name);
    };

    // They left by a way out of this map (a door, stairs, an edge), not carried
    // off by a scene (captured, a fall, a death): only then straight after them.
    function walkedOut(who) {
        const seen = BOT.lastSeen;
        if (!seen || seen.id !== who.id || seen.m !== $gameMap.mapId() || !window.$dataMap) return false;
        return Nav.exits($dataMap, seen.m).some((x) => x.to === who.m && Math.abs(x.x - seen.x) + Math.abs(x.y - seen.y) <= 2);
    }

    let lastMap = 0, partyAskedAt = 0;
    setInterval(function () {
        try {
            BOT.tick();
            joinFightNearby();
            // A test run's partner (options.party) walks in its leader's party once they stand together.
            if (options.party && !Coop.partyLeader && !Coop.dead && Coop.world.live && Date.now() - partyAskedAt > 3000 && SceneManager._scene instanceof Scene_Map && Coop.joinParty) {
                const who = leader();
                if (who && who.st !== 'dead' && who.m === $gameMap.mapId() && Coop.distanceTo(who) <= 3) { partyAskedAt = Date.now(); if (Coop.joinParty(who.id)) { stick(who); log('joined ' + who.name + "'s party"); } }
            }
            if (window.$gameMap && Coop.world.live && SceneManager._scene instanceof Scene_Map && $gameMap.mapId() !== lastMap) {
                if (lastMap) note('You are now in ' + placeName($gameMap.mapId()) + '.');
                lastMap = $gameMap.mapId();
                BOT.beenMaps.add(lastMap);
            }
        } catch (e) { console.error('[bot] ' + (e && e.stack || e)); }
    }, 150);
    Coop.reportPresence(true);

    BOT.status = function () {
        const scene = SceneManager._scene;
        const me = window.$gameParty && $gameParty.leader();
        return {
            said: BOT.said, scene: scene ? scene.constructor.name : '', live: Coop.world.live, connected: Coop.connected,
            map: window.$gameMap ? $gameMap.mapId() : 0, x: window.$gamePlayer ? $gamePlayer.x : 0, y: window.$gamePlayer ? $gamePlayer.y : 0,
            hp: me ? me.hp : 0, character: BOT.character, mode: BOT.mode, errand: BOT.errand ? { kind: BOT.errand.kind, name: BOT.errand.name, goal: BOT.errand.plan && BOT.errand.plan.goal } : null,
        };
    };
};
