//=============================================================================
// fh-coop: dying. While another player is still alive, death is not the end:
// the dead player watches them, and can be called back at a ritual circle.
// Calling someone back spends the circle, or two soul stones carried there. Nobody left alive ends the run.
//=============================================================================
(function () {
    // Each ritual circle and the switch the game turns on once it is used up.
    const EXHAUSTED = [409, 476, 486, 2046, 2445];

    // Per protagonist: the game's "killed" and "body lies here" switches.
    const KILLED_FLAGS = { 1: [274, 281], 3: [275, 282], 4: [276, 283], 5: [277, 284] };
    const HUNGRY_BUT_ALIVE = 100; // "weak from hunger" starts at 108, "ill" at 88
    // Per protagonist: the game's "lost" switches for arm 1, arm 2, leg 1, leg 2.
    // With both arms and both legs gone the game sets DISABLED (common event 40),
    // and nearly every map then asks "Quit breathing / Hold on!".
    const LIMBS = { 1: [36, 37, 38, 39], 3: [248, 249, 250, 251], 4: [252, 253, 254, 255], 5: [256, 257, 258, 259] };
    const DISABLED = 41;
    // Fire-trap deaths (sw 1811/1812/2086/202/410) disable the menu, set a $burning
    // sprite, and trigger an autorun death loop on 13 maps until cleared.
    const BURN_FLAGS = [202, 410, 1811, 1812, 2086];
    // Bed-ambush resting state (997) and per-player death-trap latches (Trortur torture,
    // Lizardman skinning, Francois burn, Alone_in_dorm, boulder crush) cleared on revival.
    const DEATH_TRAP_FLAGS = [997, 136, 286, 287, 288, 289, 350, 351, 2103, 2104, 2105, 2794, 3038];
    // How the game takes a limb: a "cut" state, then its dismemberment event.
    const CUT = { arm: 3, leg: 14 };
    const HELPLESS = 13; // "Can't do shit", put on a protagonist with nothing left
    const DISMEMBER = 240;
    // Every ending plays out on this map (its event 4 picks the page by the ending's switch).
    const ENDING_MAP = 86;
    const SMASH_PIT = 62;
    const ENDINGS = [1889, 1890, 1891, 1892, 2249, 2647]; // D, C, B, A, S, C2; none = E

    Coop.dead = false;
    let realGameover = false;

    // Someone on the ending map is in the credits of a run that is over: not alive in this one.
    function living() {
        return Coop.others().filter((p) => p.st && p.st !== 'title' && p.st !== 'dead' && p.m !== ENDING_MAP);
    }
    Coop.livingPeers = living;

    function deadPeers() {
        return Coop.others().filter((p) => p.st === 'dead');
    }

    //--- intercepting the game over -----------------------------------------

    const _goto = SceneManager.goto;
    SceneManager.goto = function (sceneClass) {
        // The Game Over that closes an ending is the real one.
        const ended = window.$gameMap && $gameMap.mapId() === ENDING_MAP;
        // Dying with someone's ending on its way here: they wait for it among the dead (it takes them along).
        if (sceneClass === Scene_Gameover && Coop.world.live && !realGameover && !Coop.dead && !ended && (living().length > 0 || endingDue())) {
            Coop.dead = true;
            // Whatever they were in the middle of (the enemy that killed them) never
            // finishes here: let it go, or it stands frozen for everyone else.
            if (window.$gameMap) for (const ev of $gameMap.events()) if (ev._locked) ev.unlock();
            // The smash pit's third blow ends in this game over, so its scene never stands the guard down
            // (2933, 2934, shared) or forgets the blows (2937, 2938): a reload did that. Here the run goes on:
            // he stood frozen for everyone, and this player, called back, died again when next thrown in.
            // Running it now: an event's number stays on the interpreter after it ends (Grok 11/14).
            if (window.$gameMap && $gameMap.mapId() === SMASH_PIT && $gameMap._interpreter.isRunning() && $gameMap._interpreter.eventId() === 1) {
                for (const id of [2933, 2934, 2937, 2938]) $gameSwitches.setValue(id, false);
            }
            Coop.reportPresence(true);
            _goto.call(this, Scene_CoopDead);
            return;
        }
        _goto.call(this, sceneClass);
    };

    // A blow whose player is gone (their line dropped, or they reloaded or left mid-blow) never ends: the blow
    // is that player's scene alone, so 2934 stayed on and he stood there for everyone for the rest of the run.
    // Once nobody in the pit has been in a scene for three seconds, whoever is there stands him down, as the
    // blow's own end does (the count is the struck player's own).
    let blowAlone = 0;
    const _pitMapUpdate = Game_Map.prototype.update;
    Game_Map.prototype.update = function (sceneActive) {
        _pitMapUpdate.call(this, sceneActive);
        if (this._mapId !== SMASH_PIT || !Coop.world.live || !$gameSwitches.value(2934)
            || this.isEventRunning() || Coop.peersHere().some((p) => p.st === 'event')) { blowAlone = 0; return; }
        if (!blowAlone) { blowAlone = Date.now(); return; }
        if (Date.now() - blowAlone < 3000) return;
        blowAlone = 0;
        $gameSwitches.setValue(2933, false);
        $gameSwitches.setValue(2934, false);
    };

    // Dead when the game was saved: loading it brings them back dead, to
    // wait for whoever loads the same save alive.
    Coop.returnDead = function () {
        Coop.dead = true;
        Coop.reportPresence(true);
        _goto.call(SceneManager, Scene_CoopDead);
    };

    const _extract = DataManager.extractSaveContents;
    DataManager.extractSaveContents = function (contents) {
        // A loaded game is as dead or alive as it was saved, whatever came before it.
        Coop.dead = false;
        Coop.deadFromSave = !!(contents.coop && contents.coop.dead);
        Coop.afterSpectate = null;
        _extract.call(this, contents);
        if (!Coop.deadFromSave) return;
        // Whatever killed them was mid-script; none of it resumes.
        $gameMap._interpreter.clear();
        $gameTemp.clearCommonEvent();
        $gameMessage.clear();
        $gameScreen.clear();
        $gameTimer.stop();
        Coop.afterSpectate = Coop.returnDead;
    };

    function endTheRun() {
        realGameover = true;
        Coop.dead = false;
        SceneManager.goto(Scene_Gameover);
        realGameover = false;
    }

    //--- the scene the dead sit in ------------------------------------------

    function Scene_CoopDead() { this.initialize.apply(this, arguments); }
    Scene_CoopDead.prototype = Object.create(Scene_Base.prototype);
    Scene_CoopDead.prototype.constructor = Scene_CoopDead;
    window.Scene_CoopDead = Scene_CoopDead;

    Scene_CoopDead.prototype.create = function () {
        Scene_Base.prototype.create.call(this);
        this._watching = 0;
        this._alone = 0;
    };

    Scene_CoopDead.prototype.start = function () {
        Scene_Base.prototype.start.call(this);
        AudioManager.fadeOutBgm(2);
        AudioManager.fadeOutBgs(2);
        this.startFadeIn(60, false);
    };

    Scene_CoopDead.prototype.watch = function (peer) {
        if (this._watching === peer.id) return;
        if (this._watching) Coop.sendTo(this._watching, 'watch', { on: false });
        this._watching = peer.id;
        Coop.viewer.show(peer.id);
        Coop.sendTo(peer.id, 'watch', { on: true });
        banner.textContent = 'You are dead. ' + peer.name + ' can call you back at a ritual circle. Hold ' + Coop.keyName('Esc') + ' to give this character up: what you carry passes to them, and you can start another.';
        banner.style.display = '';
    };

    Scene_CoopDead.prototype.update = function () {
        Scene_Base.prototype.update.call(this);
        if (playEnding()) return;
        if (!Coop.dead) return; // being revived; the scene is on its way out
        if (!Coop.connected) {
            // Cut off, not abandoned: wait for the line to come back.
            this._alone = 0;
            banner.textContent = 'You are dead. Reconnecting to the others...';
            banner.style.display = '';
            this._watching = 0;
            return;
        }
        // Giving this character up: back to the title, to start another.
        this._quit = Input.isPressed('cancel') || Input.isPressed('escape') ? (this._quit || 0) + 1 : 0;
        if (this._quit > 120) { Coop.letGo(); return; }
        const alive = Coop.deadFromSave && !Coop.world.live ? [] : living();
        if (!alive.length) {
            if (Coop.deadFromSave) {
                // Nobody to watch yet, and nobody whose death would end the run.
                if (this._watching) { Coop.viewer.hide(); this._watching = 0; }
                banner.textContent = 'You were dead when this was saved. Once a partner has loaded their save of this run, they can call you back at a ritual circle. Hold ' + Coop.keyName('Esc') + ' to go back to the title.';
                banner.style.display = '';
                return;
            }
            // Give the other machines a moment to report before calling it.
            if (++this._alone > 240) endTheRun();
            return;
        }
        this._alone = 0;
        const current = alive.find((p) => p.id === this._watching);
        if (!current) this.watch(alive[0]);
        else if (alive.length > 1 && (Input.isTriggered('right') || Input.isTriggered('left'))) {
            this.watch(alive[(alive.indexOf(current) + 1) % alive.length]);
        }
    };

    // Giving a dead character up: what they carried passes to a living
    // partner, and this player goes back to the title to start another.
    Coop.letGo = function () {
        if (!Coop.dead) return;
        const heirs = Coop.world.live ? living() : [];
        const heir = heirs.find((p) => p.st !== 'away') || heirs[0];
        if (heir) Coop.sendTo(heir.id, 'inherit', Object.assign({ name: Coop.name }, belongings()));
        Coop.dead = false;
        Coop.toast(heir ? 'You let this character go. What they carried passes to ' + heir.name + '.' : Coop.deadFromSave ? 'Back to the title. Your save is as it was.' : 'You let this character go.', 5000);
        SceneManager.goto(Scene_Title);
    };

    Scene_CoopDead.prototype.terminate = function () {
        Scene_Base.prototype.terminate.call(this);
        if (this._watching) Coop.sendTo(this._watching, 'watch', { on: false });
        Coop.viewer.hide();
        banner.style.display = 'none';
    };

    const banner = document.createElement('div');
    banner.id = 'coop-dead';
    banner.style.cssText = 'position:fixed;left:0;right:0;bottom:7%;z-index:55;text-align:center;pointer-events:none;display:none;'
        + 'font:18px Georgia,"Times New Roman",serif;color:#c9b8a0;text-shadow:0 0 4px #000,0 0 4px #000,0 0 6px #000;';
    (document.body ? Promise.resolve() : new Promise((r) => window.addEventListener('DOMContentLoaded', r)))
        .then(() => document.body.appendChild(banner));

    // The living let the dead watch.
    Coop.on('to:watch', function (msg) {
        if (msg.on) Coop.stream.add(msg.from); else Coop.stream.remove(msg.from);
    });

    //--- calling someone back -----------------------------------------------

    // Between maps the old events are still listed but the map's data is not loaded.
    function circleSwitch(ev) {
        return window.$dataMap ? circleSwitchOf(ev.event()) : 0;
    }
    // From an event's data, so a partner can look for circles on maps it is not on.
    function circleSwitchOf(data) {
        if (!data || !/^circle\d/i.test(data.name)) return 0;
        for (const page of data.pages) {
            const c = page.conditions;
            if (c.switch1Valid && EXHAUSTED.indexOf(c.switch1Id) >= 0) return c.switch1Id;
            if (c.switch2Valid && EXHAUSTED.indexOf(c.switch2Id) >= 0) return c.switch2Id;
            for (const cmd of page.list) {
                if (cmd.code === 121 && EXHAUSTED.indexOf(cmd.parameters[0]) >= 0) return cmd.parameters[0];
            }
        }
        return 0;
    }

    Coop.circleSwitchOf = circleSwitchOf;

    function isCircle(ev) {
        return !!window.$dataMap && /^circle\d/i.test(ev.event().name);
    }

    // Soul stones carried to a circle are spent in the circle's place, so the circle stays
    // (and a spent circle can still call someone back). Two, about half a recruit's price.
    // Not on Hard, whose beds offer no saving either: no undo there.
    const STONES = 2, HARD = 2190;
    function soulStone() {
        // Off with the host's balance switch: two stones never stand in for a circle.
        if (Coop.balance === false) return null;
        const item = $dataItems[115];
        return item && /soul stone/i.test(item.name) && $gameParty.numItems(item) >= STONES && !$gameSwitches.value(HARD) ? item : null;
    }
    Coop.soulStone = soulStone;

    // The circle is spent when the dead player's machine says they are up,
    // not when the call goes out: a call nobody answers costs nothing.
    // Stones leave the bag with the call (else they could be handed over meanwhile) and come back if it fails.
    let calling = null; // { peerId, switchId, name, at, limb, giver, stone, paid, timer }
    // at: where the circle was used, { m, x, y }; giver: the actor whose limb it is.
    function refund() {
        if (calling && calling.paid) $gameParty.gainItem(calling.paid, STONES);
    }
    function revive(peer, switchId, at, limb, giver, stone) {
        if (calling) { clearTimeout(calling.timer); refund(); }
        const paid = stone && soulStone();
        if (paid) $gameParty.loseItem(paid, STONES);
        calling = { peerId: peer.id, switchId, name: peer.name, at, limb, giver, stone, paid, timer: setTimeout(function () {
            if (calling) Coop.toast(calling.name + ' did not answer. ' + (calling.stone ? 'The soul stones are untouched.' : 'The circle is untouched.'), 5000);
            refund();
            calling = null;
        }, 6000) };
        Coop.sendTo(peer.id, 'revive', { m: at.m, x: at.x, y: at.y, ts: at.m === $gameMap.mapId() ? $gameMap.tilesetId() : 0, by: Coop.name, limb });
    }
    Coop.on('to:revived', function (msg) {
        if (!calling || calling.peerId !== msg.from) return;
        clearTimeout(calling.timer);
        const stone = calling.paid;
        if (!stone) $gameSwitches.setValue(calling.switchId, true);
        // The limb they came back with was this player's.
        const giver = msg.limb && calling.limb === msg.limb && $gameActors.actor(calling.giver);
        if (giver) {
            giver.addState(CUT[calling.limb]);
            $gameTemp.reserveCommonEvent(DISMEMBER);
        }
        $gameScreen.startFlash([150, 20, 20, 200], 90);
        $gameScreen.startShake(4, 6, 60);
        Coop.toast((stone ? 'The soul stones crumble to dust. ' : 'The circle goes dark. ') + calling.name + ' draws breath.', 5000);
        calling = null;
    });

    // Someone with no limbs left would only quit breathing again on arrival.
    // The circle takes them back only with a limb of the caller's.
    let gift = null; // { peerId, switchId, name, at }: waiting to be asked
    let giftOffer = null; // the same plus giver, while the choice is up
    Coop.on('to:limbless', function (msg) {
        if (!calling || calling.peerId !== msg.from) return;
        clearTimeout(calling.timer);
        gift = { peerId: calling.peerId, switchId: calling.switchId, name: calling.name, at: calling.at, stone: calling.stone };
        refund(); // paid again if a limb is given
        calling = null;
    });
    // The limbs this actor still has to give.
    function spareLimbs(actor) {
        const l = actor && LIMBS[actor.actorId()];
        return l ? ['arm', 'leg'].filter((k) => !$gameSwitches.value(k === 'arm' ? l[1] : l[3])) : [];
    }
    function askGift() {
        if (!gift || $gameMap.isEventRunning() || Coop.battle || Coop.dead) return;
        // Asked only at the circle: anywhere else the moment has passed.
        if ($gameMap.mapId() !== gift.at.m) { gift = null; return; }
        const leader = $gameParty.leader();
        giftOffer = Object.assign(gift, { giver: leader && leader.actorId() });
        gift = null;
        const choices = spareLimbs(leader).map((k) => ['Give ' + (k === 'arm' ? 'an' : 'a') + ' ' + k, "Coop.giftAnswer('" + k + "')"]);
        choices.push(['Step away', 'Coop.giftAnswer(null)']);
        $gameMap._interpreter.setup(choiceList([giftOffer.name + ' has no limbs left to crawl with.', 'The circle will take one of yours.'], choices), 0);
    }
    Coop.giftAnswer = function (limb) {
        const g = giftOffer;
        giftOffer = null;
        if (!g || !limb || !spareLimbs($gameActors.actor(g.giver)).includes(limb)) return;
        const peer = Coop.peers.get(g.peerId);
        if (peer && peer.st === 'dead' && (g.stone ? soulStone() : !$gameSwitches.value(g.switchId))) revive(peer, g.switchId, g.at, limb, g.giver, g.stone);
    };

    // Everything a party is carrying or wearing, as plain counts.
    function belongings() {
        const out = { items: Object.assign({}, $gameParty._items), weapons: Object.assign({}, $gameParty._weapons), armors: Object.assign({}, $gameParty._armors) };
        for (const actor of $gameParty.allMembers()) {
            for (const item of actor.equips()) {
                if (!item) continue;
                const table = DataManager.isWeapon(item) ? out.weapons : out.armors;
                table[item.id] = (table[item.id] || 0) + 1;
            }
        }
        return out;
    }

    // What someone who gave their character up was carrying passes to a
    // partner, taken in once that partner is free to receive it.
    const inherited = [];
    Coop.on('to:inherit', function (msg) { inherited.push(msg); });
    const _mapUpdateInherit = Scene_Map.prototype.update;
    Scene_Map.prototype.update = function () {
        _mapUpdateInherit.call(this);
        playEnding();
        askGift();
        if (!inherited.length || Coop.battle || Coop.dead || !Coop.world.live) return;
        const msg = inherited.shift();
        let n = 0;
        for (const [key, table] of [['items', $dataItems], ['weapons', $dataWeapons], ['armors', $dataArmors]]) {
            for (const id in msg[key] || {}) {
                const item = table[Number(id)];
                const count = Math.min($gameParty.maxItems(item), Number(msg[key][id]) || 0);
                if (item && item.name && count > 0) { $gameParty.gainItem(item, count); n += count; }
            }
        }
        if (n) {
            SoundManager.playUseItem();
            Coop.toast(msg.name + ' has let their character go. What they carried is yours now (' + n + ' thing' + (n === 1 ? '' : 's') + ').', 7000);
        }
    };

    // Using a live circle while a partner lies dead offers to spend it on
    // them. The offer runs as an ordinary event script so every message
    // plugin the game uses treats it like any other choice.
    let offer = null; // { peerId, eventId, switchId, stone }
    let bypass = false;

    // A message and a choice as event commands; each choice runs its script, if any.
    // The last choice is the default and what cancel picks.
    function choiceList(lines, choices) {
        const last = choices.length - 1;
        const list = [{ code: 101, indent: 0, parameters: ['', 0, 0, 2] }];
        for (const line of lines) list.push({ code: 401, indent: 0, parameters: [line] });
        list.push({ code: 102, indent: 0, parameters: [choices.map((c) => c[0]), last, last, 2, 0] });
        choices.forEach(function (c, n) {
            list.push({ code: 402, indent: 0, parameters: [n, c[0]] });
            if (c[1]) list.push({ code: 355, indent: 1, parameters: [c[1]] });
            list.push({ code: 0, indent: 1, parameters: [] });
        });
        list.push({ code: 404, indent: 0, parameters: [] });
        list.push({ code: 0, indent: 0, parameters: [] });
        return list;
    }

    Coop.circleAnswer = function (n) {
        const o = offer;
        offer = null;
        if (!o) return;
        const ev = $gameMap.event(o.eventId);
        if (n >= 0 && n < o.peers.length) {
            const peer = Coop.peers.get(o.peers[n]);
            if (peer && peer.st === 'dead' && (o.stone ? soulStone() : !$gameSwitches.value(o.switchId))) revive(peer, o.switchId, { m: $gameMap.mapId(), x: $gamePlayer.x, y: $gamePlayer.y }, null, null, o.stone);
        } else if (n === o.peers.length && ev) {
            bypass = true;
            ev.start();
            bypass = false;
        }
    };

    const _start = Game_Event.prototype.start;
    Game_Event.prototype.start = function () {
        if (!bypass && Coop.world.live && this._trigger === 0 && isCircle(this) && !$gameMap.isEventRunning()) {
            const dead = deadPeers();
            const switchId = dead.length ? circleSwitch(this) : 0;
            const stone = !!(switchId && soulStone());
            if (switchId && (stone || !$gameSwitches.value(switchId))) {
                offer = { peerId: dead[0].id, peers: dead.map((p) => p.id), eventId: this._eventId, switchId, stone };
                const name = dead[0].name;
                const callChoices = dead.length === 1
                    ? [['Call ' + name + ' back', 'Coop.circleAnswer(0)']]
                    : dead.map((p, i) => ['Call ' + p.name + ' back', 'Coop.circleAnswer(' + i + ')']);
                const prompt = dead.length === 1
                    ? 'The circle could call ' + name + ' back from the dark.'
                    : 'The circle could call someone back from the dark.';
                $gameMap._interpreter.setup(choiceList([prompt, stone ? 'Two of your soul stones would be spent in its place.' : 'It would be spent.'],
                    callChoices.concat([['Use the circle yourself', 'Coop.circleAnswer(' + dead.length + ')'], ['Step away', null]])), 0);
                return;
            }
        }
        _start.call(this);
    };

    Coop.on('to:revive', function (msg) {
        if (!Coop.dead) return;
        const limbs = $gameParty.leader() && LIMBS[$gameParty.leader().actorId()];
        const limbless = limbs && $gameSwitches.value(limbs[1]) && $gameSwitches.value(limbs[3]);
        if (limbless && !CUT[msg.limb]) { Coop.sendTo(msg.from, 'limbless', {}); return; }
        Coop.dead = false;
        Coop.deadFromSave = false;
        for (const id of BURN_FLAGS) $gameSwitches.setValue(id, false);
        for (const id of DEATH_TRAP_FLAGS) if ($gameSwitches.value(id)) $gameSwitches.setValue(id, false);
        if (Coop.world.live && !$gameSwitches.value(79)) $gameSwitches.setValue(79, true);
        $gameSystem.enableMenu();
        const leader = $gameParty.leader();
        if (leader) {
            leader.removeState(leader.deathStateId());
            leader.setHp(1);
            if (/^\$burning/.test(leader.characterName())) {
                const base = $dataActors[leader.actorId()];
                if (base) leader.setCharacterImage(base.characterName, base.characterIndex);
            }
            // The game keeps hunger as experience points and starves a
            // character below 58. Someone who starved comes back hungry and
            // weak, not about to starve again on the spot.
            if (leader.currentExp() < HUNGRY_BUT_ALIVE) leader.changeExp(HUNGRY_BUT_ALIVE, false);
            // The world may have this character down as killed, with a body
            // lying somewhere. They are neither any more.
            for (const id of KILLED_FLAGS[leader.actorId()] || []) $gameSwitches.setValue(id, false);
            // The caller's own limb, sewn on: the second of that kind comes back.
            if (limbless) {
                $gameSwitches.setValue(msg.limb === 'arm' ? limbs[1] : limbs[3], false);
                $gameSwitches.setValue(DISABLED, false);
                leader.removeState(HELPLESS);
            }
        }
        // Whatever killed this player was mid-script; none of it resumes.
        $gameMap._interpreter.clear();
        $gameTemp.clearCommonEvent();
        $gameMessage.clear();
        $gameScreen.clear();
        $gameTimer.stop();
        Coop.transferTo(msg, 2); // with the caller's tileset there
        $gamePlayer.setTransparent(false);
        $gamePlayer.setWalkAnime(true);
        $gamePlayer.setStepAnime(false);
        $gamePlayer.setMoveSpeed(4);
        $gamePlayer.refresh();
        SceneManager.goto(Scene_Map);
        Coop.sendTo(msg.from, 'revived', { limb: limbless ? msg.limb : null });
        if (limbless) $gameTemp.reserveCommonEvent(DISMEMBER); // the game redraws the body
        Coop.toast(msg.by + ' called you back' + (limbless ? ' with their own ' + msg.limb : '') + '. You have one breath of life left.', 6000);
        Coop.reportPresence(true);
    });

    //--- endings -----------------------------------------------------------

    // His ruling (10/18): the ending plays for everyone. Whoever heads into it
    // takes the others along, the dead too, with the same ending switches.
    // The first one in decides which: everyone plays exactly that ending. A player partway along another
    // route (ending A's switch comes on long before its door) does not get a mix of the two.
    let ending = null; // { sw, ini, x, y }: the ending to play on this machine
    let endingSent = false;
    const endingDue = () => !!ending;

    // Ending S is told as the person who earned it (map 86 picks the page by INITIAL_*): Cahara's crown,
    // D'arce's Le'garde. Everyone hears that one, not a story of their own that never happened.
    const INITIALS = [661, 662, 663, 664];
    const ENDING_S = 2249, WALK_OUT_S = 2662, CROWN = 2664, ROUTE_CROWN = 661, ROUTE_SOULS = 664;
    const GATE = 74; // the fortress's way out, where 2662 turns walking out into S
    function tellerOfS() {
        const own = INITIALS.filter((id) => $gameSwitches.value(id));
        // The way out (a world flag) belongs to whoever earned it: Cahara with the crown (hard mode, Cahara in
        // the digger's party) or Ragnvaldr with every soul (CE 248). Only there: 2662 stays on for good, and an S
        // reached another way (Le'garde raised, the god beaten) is its finisher's.
        if (!$gameSwitches.value(WALK_OUT_S) || $gameMap.mapId() !== GATE || Coop.world.mine.has('sw' + WALK_OUT_S)) return own;
        const played = [ROUTE_CROWN, ROUTE_SOULS].filter((id) => Coop.others().some((p) => p.st && p.st !== 'title' && p.ini && p.ini.indexOf(id) >= 0));
        if (played.length === 1) return played;
        // Both played by others: 2664 is only "the chest was opened", so it is a guess between the two.
        if (played.length === 2) return [$gameSwitches.value(CROWN) ? ROUTE_CROWN : ROUTE_SOULS];
        return own;
    }
    function setExactly(ids, wanted) {
        for (const id of ids) $gameSwitches.setValue(id, wanted.indexOf(id) >= 0);
    }

    const _reserveTransfer = Game_Player.prototype.reserveTransfer;
    Game_Player.prototype.reserveTransfer = function (mapId, x, y) {
        // Someone's ending came while this player was winning their own way out (a fight, a scene): theirs stands.
        if (mapId === ENDING_MAP && ending) {
            setExactly(ENDINGS, ending.sw || []);
            if (ending.ini) setExactly(INITIALS, ending.ini);
            endingSent = true;
            ending = null;
        }
        _reserveTransfer.apply(this, arguments);
        if (mapId !== ENDING_MAP || endingSent || !Coop.world.live) return;
        endingSent = true;
        const sw = ENDINGS.filter((id) => $gameSwitches.value(id));
        let ini = null;
        if (sw.indexOf(ENDING_S) >= 0) {
            ini = tellerOfS();
            setExactly(INITIALS, ini);
        }
        for (const p of Coop.others()) if (p.st && p.st !== 'title') Coop.sendTo(p.id, 'ending', { sw, ini, x, y, run: Coop.world.runId });
    };
    // Only an ending of this run: someone still in the credits of the last one is not this run's ending.
    Coop.on('to:ending', function (msg) { if (!endingSent && Coop.world.live && (!msg.run || msg.run === Coop.world.runId)) ending = msg; });

    // That message died with a dropped line: someone on the ending map says which one it is.
    let endingAsked = 0, endingAskN = 0;
    setInterval(function () {
        if (ending || endingSent || !Coop.world.live || !Coop.connected || Date.now() - endingAsked < 2000) return;
        // Each of them in turn: one there without an ending to give does not answer.
        const all = Coop.others().filter((p) => p.m === ENDING_MAP && p.st && p.st !== 'title');
        if (!all.length) return;
        const there = all[(endingAskN++) % all.length];
        endingAsked = Date.now();
        Coop.sendTo(there.id, 'ending?', {});
    }, 500);
    Coop.on('to:ending?', function (msg) {
        if (!endingSent || !window.$gameSwitches) return;
        const sw = ENDINGS.filter((id) => $gameSwitches.value(id));
        Coop.sendTo(msg.from, 'ending', { sw, ini: sw.indexOf(ENDING_S) >= 0 ? INITIALS.filter((id) => $gameSwitches.value(id)) : null, x: 8, y: 7, run: Coop.world.runId });
    });

    // The ending's Game Over ends the run for this player, there and then: sitting on that screen
    // must not keep it open, or the partner's next New Game is this finished run again.
    const _gameoverStart = Scene_Gameover.prototype.start;
    Scene_Gameover.prototype.start = function () {
        _gameoverStart.call(this);
        if (window.$gameMap && $gameMap.mapId() === ENDING_MAP && Coop.world.live) {
            Coop.world.leave();
            Coop.reportPresence(true);
        }
    };

    let unseenOnArrival = false;
    const _endingArrive = Game_Player.prototype.performTransfer;
    Game_Player.prototype.performTransfer = function () {
        _endingArrive.apply(this, arguments);
        if (unseenOnArrival && $gameMap.mapId() === ENDING_MAP) { unseenOnArrival = false; this.setTransparent(true); }
    };

    // Taken along once out of any fight. True when it happens.
    function playEnding() {
        const scene = SceneManager._scene;
        if (!ending || SceneManager.isSceneChanging() || $gameParty.inBattle() || $gamePlayer.isTransferring()) return false;
        const e = ending;
        ending = null;
        endingSent = true;
        setExactly(ENDINGS, e.sw || []);
        if (e.ini) setExactly(INITIALS, e.ini);
        Coop.dead = false;
        Coop.deadFromSave = false;
        const leader = $gameParty.leader();
        if (leader && leader.isDead()) { leader.removeState(leader.deathStateId()); leader.setHp(1); }
        // Whatever was under way here does not carry on into the ending.
        $gameMap._interpreter.clear();
        $gameTemp.clearCommonEvent();
        $gameMessage.clear();
        $gameScreen.clear();
        $gameTimer.stop();
        // Unseen on arrival, as the scenes that go there leave the one who walks in. Set again on arrival:
        // a parallel event of the map left behind (the Void's) can still show them on the way out.
        $gamePlayer.setTransparent(true);
        unseenOnArrival = true;
        $gamePlayer.reserveTransfer(ENDING_MAP, e.x, e.y, 2, 0);
        if (!(scene instanceof Scene_Map)) SceneManager.goto(Scene_Map);
        Coop.reportPresence(true);
        return true;
    }

    //--- housekeeping -------------------------------------------------------

    // Back at the title screen, this player is out of the world.
    const _titleStart = Scene_Title.prototype.start;
    Scene_Title.prototype.start = function () {
        _titleStart.call(this);
        Coop.dead = false;
        Coop.deadFromSave = false;
        Coop.afterSpectate = null;
        Coop.battle = null;
        ending = null;
        endingSent = false;
        gift = giftOffer = null;
        Coop.world.leave();
        Coop.viewer.hide();
        Coop.reportPresence(true);
    };
})();
