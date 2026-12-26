//=============================================================================
// fh-coop: fighting together. Whoever touches the enemy runs the real battle.
// Players nearby lend their characters to that party for the fight, watch the
// owner's screen as a stream, and send their key presses back. Each player
// commands only their own characters.
//=============================================================================
(function () {
    const JOIN_RANGE = 6; // tiles; closer players are pulled into the fight
    const JOIN_WAIT = 3500; // ms the first turn waits for their answer

    Coop.battle = null;
    const Stream = Coop.stream;
    const Viewer = Coop.viewer;

    //=========================================================================
    // The scene a battle guest sits in
    //=========================================================================

    function Scene_CoopSpectate() { this.initialize.apply(this, arguments); }
    Scene_CoopSpectate.prototype = Object.create(Scene_Base.prototype);
    Scene_CoopSpectate.prototype.constructor = Scene_CoopSpectate;
    window.Scene_CoopSpectate = Scene_CoopSpectate;

    Scene_CoopSpectate.prototype.start = function () {
        Scene_Base.prototype.start.call(this);
        const b = Coop.battle;
        if (b && b.role === 'guest') { Viewer.show(b.owner); Viewer._keyKind = 'bin'; }
    };

    Scene_CoopSpectate.prototype.update = function () {
        Scene_Base.prototype.update.call(this);
        const b = Coop.battle;
        if (!b || b.role !== 'guest') {
            if (!SceneManager.isSceneChanging()) this.popScene();
            return;
        }
        Viewer.sendKeys('bin');
        // One of the two lines dropped: the fight goes on over there, and
        // this player gets back into it once the owner is reachable again.
        if (b.lost) {
            const back = peerNamed(b.ownerName);
            if (back && Coop.connected && Date.now() - (b.askedBack || 0) > 1500) {
                b.askedBack = Date.now();
                Coop.sendTo(back.id, 'bback', { fight: b.fight });
            }
            if (Date.now() - b.lost > LOST_WAIT) { stepOut(b, 'Could not get back into the fight. You carry the wounds of the rounds already fought.'); return; }
        }
        // No picture for a while (their tab is hidden, their machine hung):
        // offer a way out, back to how this player was before the fight.
        if (Date.now() - Viewer.lastFrameAt > 6000) {
            if (!b.warned || Date.now() - b.warned > 4000) {
                b.warned = Date.now();
                Coop.toast('No picture from ' + b.ownerName + '. Hold ' + Coop.keyName('Esc') + ' to step out of the fight.', 4000);
            }
            b.quitHeld = Input.isPressed('cancel') || Input.isPressed('escape') ? (b.quitHeld || 0) + 1 : 0;
            if (b.quitHeld > 60) stepOut(b);
        } else {
            b.quitHeld = 0;
        }
    };

    Scene_CoopSpectate.prototype.terminate = function () {
        Scene_Base.prototype.terminate.call(this);
        Viewer.hide();
    };

    function peerName(id) {
        const p = Coop.peers.get(id);
        return p ? p.name : 'the other player';
    }

    // A player whose line dropped comes back under a new id, with the same name.
    function sameName(a, b) {
        return !!a && String(a).toLowerCase() === String(b || '').toLowerCase();
    }
    function peerNamed(name) {
        for (const p of Coop.peers.values()) if (sameName(p.name, name)) return p;
        return null;
    }

    // Both players see the same battle window. Keep the chooser in the
    // existing name column, and leave single-player battles alone.
    const _drawBattleName = Window_BattleStatus.prototype.drawActorName;
    Window_BattleStatus.prototype.drawActorName = function (actor, x, y, width) {
        const b = Coop.battle;
        if (!b || b.role !== 'owner' || !b.guests.size || this !== SceneManager._scene._statusWindow
            || !BattleManager.isInputting() || BattleManager.actor() !== actor) {
            return _drawBattleName.apply(this, arguments);
        }
        const who = controller(b);
        const name = who === Coop.id ? Coop.name : who ? peerName(who) : 'Anyone';
        if (!name || name === actor.name()) return _drawBattleName.apply(this, arguments);
        const size = this.contents.fontSize;
        const space = actor.allIcons().length ? (width || 150) : this.basicAreaRect(0).width;
        const actorWidth = this.textWidth(actor.name());
        this.contents.fontSize = Math.round(size * 0.72);
        const available = Math.floor(space * 0.43);
        const letters = Array.from(name);
        let label = name;
        while (letters.length && this.textWidth(label) > available) {
            letters.pop();
            label = letters.join('') + '…';
        }
        const offset = Math.min(actorWidth + 10, space - this.textWidth(label) - 2);
        this.contents.fontSize = size;
        _drawBattleName.call(this, actor, x, y, offset - 8);
        const color = this.contents.textColor;
        this.contents.fontSize = Math.round(size * 0.72);
        this.changeTextColor(this.normalColor());
        const opacity = this.contents.paintOpacity;
        this.contents.paintOpacity = 192;
        this.drawText(label, x + offset, y, space - offset);
        this.contents.paintOpacity = opacity;
        this.changeTextColor(color);
        this.contents.fontSize = size;
    };

    // Announce control to assistive technology without covering the game.
    const turnBox = document.createElement('div');
    turnBox.id = 'coop-turn';
    turnBox.setAttribute('role', 'status');
    turnBox.style.cssText = 'position:absolute;z-index:57;pointer-events:none;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap;display:none;';
    (document.body ? Promise.resolve() : new Promise((r) => window.addEventListener('DOMContentLoaded', r))).then(() => document.body.appendChild(turnBox));
    function showTurn(text) {
        turnBox.style.display = text ? '' : 'none';
        turnBox.textContent = text;
    }

    //=========================================================================
    // Guest side: lending characters to someone else's fight
    //=========================================================================

    function partySnapshot() {
        return {
            actors: $gameParty._actors.map((id) => [id, JsonEx.stringify($gameActors.actor(id))]),
            inv: { items: $gameParty._items, weapons: $gameParty._weapons, armors: $gameParty._armors },
        };
    }

    // Empty when this player is free to step into someone's fight;
    // otherwise the reason they are not.
    function whyNotJoin() {
        if (!Coop.world.live) return 'not in the world yet';
        if (Coop.battle) return 'already in a fight';
        if (Coop.dead) return 'dead';
        const scene = SceneManager._scene;
        if (!(scene instanceof Scene_Map) || SceneManager.isSceneChanging() || !scene.isActive()) return 'not on the map';
        if (scene._fadeDuration > 0) return 'map still fading in';
        if ($gameSwitches.value(1210)) return 'using the Hexen';
        if ($gamePlayer.isTransferring()) return 'changing maps';
        if ($gameMessage.isBusy() || ($gameMap.isEventRunning() && $gameMap._interpreter._waitMode !== 'coopFight')) return 'busy with an event';
        const leader = $gameParty.leader();
        return leader && leader.isAlive() ? '' : 'no living character';
    }
    function canJoin() { return !whyNotJoin(); }

    // A player caught mid-step (walking through a door, a map still fading
    // in) is not refusing; they answer as soon as they are free. The owner
    // lets latecomers in at the start of the next turn.
    const PASSING = ['map still fading in', 'changing maps', 'not on the map'];

    function answerInvite(msg, triesLeft) {
        // A partner keeps out of doors and bars, unless it walks in that player's line.
        const lead = Coop.partyLeader && Coop.peers.get(Coop.partyLeader);
        if (msg.scenery && Coop.isBot && Coop.partyLeader !== msg.from && !(lead && lead.st === 'battle' && lead.br === 'g')) {
            Coop.note('stayed out of ' + peerName(msg.from) + "'s fight: nothing to fight");
            Coop.sendTo(msg.from, 'bdecline', {});
            return;
        }
        const why = whyNotJoin();
        if (why && PASSING.indexOf(why) >= 0 && triesLeft > 0 && Coop.peers.has(msg.from)) {
            setTimeout(function () { answerInvite(msg, triesLeft - 1); }, 150);
            return;
        }
        // A party member's fight waits out the leader's event. Declining here
        // would drop it, and the member would fight alone.
        if (why === 'busy with an event' && Coop.holdsPartyFight && Coop.holdsPartyFight(msg.from)) {
            if (!msg._held) {
                msg._held = true;
                Coop.note('holding off: ' + peerName(msg.from) + ' is in the party and you are busy');
                Coop.sendTo(msg.from, 'bhold', {});
            }
            const peer = Coop.peers.get(msg.from);
            // "In a fight" can arrive after the invite. Keep the seat until it does, and while it lasts.
            if (peer && peer.st === 'battle') msg._sawFight = true;
            const tries = msg._holdTries || 0;
            if (peer && peer.st !== 'dead' && peer.st !== 'title' && (peer.st === 'battle' || (!msg._sawFight && tries < 40))) {
                msg._holdTries = tries + 1;
                setTimeout(function () { answerInvite(msg, triesLeft); }, 200);
            }
            return;
        }
        if (why) {
            Coop.note('stayed out of ' + peerName(msg.from) + "'s fight: " + why);
            Coop.sendTo(msg.from, 'bdecline', {});
            return;
        }
        const snap = partySnapshot();
        Coop.battle = { role: 'guest', owner: msg.from, ownerName: peerName(msg.from), fight: msg.fight || '', backup: JSON.stringify(snap), since: Date.now(), mine: [] };
        Coop.sendTo(msg.from, 'bjoin', Object.assign({ fight: msg.fight || '' }, snap));
        SceneManager.push(Scene_CoopSpectate);
        Coop.reportPresence(true);
    }

    Coop.on('to:binvite', function (msg) {
        answerInvite(msg, 20);
    });

    // From the owner of this player's fight, also under the new id he came back with.
    function fromOwner(b, msg) {
        return b.owner === msg.from || (!!b.lost && sameName(peerName(msg.from), b.ownerName));
    }

    Coop.on('to:bsync', function (msg) {
        const b = Coop.battle;
        if (b && b.role === 'guest' && fromOwner(b, msg) && Array.isArray(msg.actors)) b.backup = JSON.stringify({ actors: msg.actors, inv: msg.inv });
    });

    Coop.on('to:bwait', function (msg) {
        const b = Coop.battle;
        if (b && b.role === 'guest' && b.owner === msg.from) Coop.toast('You join the fight at the start of the next turn.', 4000);
    });

    Coop.on('to:bstart', function (msg) {
        const b = Coop.battle;
        if (b && b.role === 'guest' && b.owner === msg.from) b.mine = msg.actors;
    });

    Coop.on('to:bctl', function (msg) {
        const b = Coop.battle;
        if (!b || b.role !== 'guest' || b.owner !== msg.from) return;
        if (msg.who === Coop.id) showTurn('Your turn: choose for ' + msg.actor);
        else if (msg.who === -1) showTurn('Anyone may choose for ' + msg.actor);
        else if (msg.who) showTurn(peerName(msg.who) + ' is choosing for ' + msg.actor);
        else showTurn('');
    });

    function restoreParty(snap) {
        for (const [id, json] of snap.actors) $gameActors._data[id] = JsonEx.parse(json);
        $gameParty._items = snap.inv.items;
        $gameParty._weapons = snap.inv.weapons;
        $gameParty._armors = snap.inv.armors;
        $gamePlayer.refresh();
    }

    // Pre-battle events across F&H tint the screen pitch black (or white on Map 160)
    // right before command301 and rely on the Troop Turn 0 event to restore brightness.
    // Intercepting command301 or aborting a duplicate fight skips Troop Turn 0 and IF_WIN/IF_ESCAPE
    // cleanup (CE 66, private switches like 410/202), so restore both safely.
    function restorePreBattleScreen() {
        if (!window.$gameScreen) return;
        const tone = $gameScreen.tone ? $gameScreen.tone() : null;
        const target = $gameScreen._toneTarget;
        const extreme = (t) => t && ((t[0] <= -200 && t[1] <= -200 && t[2] <= -200) || (t[0] >= 200 && t[1] >= 200 && t[2] >= 200));
        if (extreme(tone) || extreme(target)) $gameScreen.startTint([0, 0, 0, 0], 15);
        if ($gameScreen.brightness && $gameScreen.brightness() < 255) $gameScreen.startFadeIn(15);
    }

    function preBattleHiddenFlags(interp, uptoIndex) {
        let hide = false, menuOff = false;
        if (!interp || !interp._list) return { hide, menuOff };
        const end = Math.min(uptoIndex, interp._list.length);
        for (let i = 0; i < end; i++) {
            const c = interp._list[i];
            if (!c) continue;
            if (c.code === 211) hide = c.parameters[0] === 0;
            else if (c.code === 135) menuOff = c.parameters[0] === 0;
        }
        return { hide, menuOff };
    }

    function cleanupSkippedBattle(interp, fromIndex) {
        restorePreBattleScreen();
        if (!interp || !interp._list) return;
        const list = interp._list;
        const baseIndent = interp._indent;
        const start = fromIndex == null ? interp._index + 1 : fromIndex;
        let inCleanup = false;
        let hasBranches = false;
        let needsCe66 = false;
        let restoreVis = false;
        let restoreMenu = false;
        for (let i = start; i < list.length; i++) {
            const c = list[i];
            if (!c || c.indent < baseIndent) break;
            if (c.indent === baseIndent) {
                if (c.code === 601 || c.code === 602) { inCleanup = true; hasBranches = true; continue; }
                if (c.code === 603 || c.code === 604) { inCleanup = false; hasBranches = true; if (c.code === 604) break; continue; }
                break;
            }
            if (!inCleanup || c.indent !== baseIndent + 1) continue;
            if (c.code === 117 && c.parameters[0] === 66) needsCe66 = true;
            if (c.code === 211 && c.parameters[0] === 1) restoreVis = true;
            if (c.code === 135 && c.parameters[0] === 1) restoreMenu = true;
            if (c.code === 121 && c.parameters[2] === 1) {
                for (let id = c.parameters[0]; id <= c.parameters[1]; id++) {
                    if (!Coop.world.isShared('sw', id)) $gameSwitches.setValue(id, false);
                }
            }
        }
        if (hasBranches) {
            const pre = preBattleHiddenFlags(interp, start);
            if (pre.hide) restoreVis = true;
            if (pre.menuOff) restoreMenu = true;
        }
        if (restoreVis && window.$gamePlayer && $gamePlayer.isTransparent()) $gamePlayer.setTransparent(false);
        if (restoreMenu && window.$gameSystem && !$gameSystem.isMenuEnabled()) $gameSystem.enableMenu();
        if (needsCe66 && window.$gameTemp) $gameTemp.reserveCommonEvent(66);
    }

    let postSpectateCleanup = false;
    let needMapPresence = false;
    function leaveSpectate() {
        showTurn('');
        Coop.battle = null;
        postSpectateCleanup = true;
        needMapPresence = true;
        if (!(SceneManager._scene instanceof Scene_CoopSpectate)) Coop.reportPresence(true);
    }

    // Fights this player has had the last word on: a result for one of them
    // that turns up later (the owner sent it while this player was away) is old.
    const settled = new Set();

    // Back from the fight with the characters as it left them.
    function comeHome(b, msg) {
        settled.add(b.fight);
        restoreParty(msg);
        leaveSpectate();
        const leader = $gameParty.leader();
        if (!leader || leader.isDead()) {
            // This player's own character fell in the fight. The game ends a
            // run on that from inside its battle scripts, which ran on the
            // owner's machine for the owner's character only.
            Coop.afterSpectate = function () { SceneManager.goto(Scene_Gameover); };
        }
    }

    // Out of the fight before it ends: as of the last round fought. Their
    // characters fight on over there; nothing from it comes back.
    function stepOut(b, why) {
        const owner = peerNamed(b.ownerName);
        if (owner) Coop.sendTo(owner.id, 'bquit', {});
        settled.add(b.fight);
        restoreParty(JSON.parse(b.backup));
        if (why) Coop.toast(why, 6000);
        leaveSpectate();
    }

    Coop.on('to:bend', function (msg) {
        const b = Coop.battle;
        if (!b || b.role !== 'guest' || !fromOwner(b, msg)) return;
        // A late copy of an earlier fight's result never ends this one.
        if (msg.fight && b.fight && msg.fight !== b.fight) return;
        if (msg.aborted) {
            if (msg.won && msg.ev) {
                Coop.events.markBeaten(msg.evMap, msg.ev, msg.tr || 0);
                Coop.events.setPostWinGuard(msg.from, msg.evMap);
            } else if ((msg.fled || msg.end === 'fled') && msg.ev) {
                Coop.events.grantFleeImmunity(msg.evMap, msg.ev, 2000);
            }
            settled.add(b.fight);
            restoreParty(JSON.parse(b.backup));
            if (msg.reason) Coop.toast(msg.reason);
            leaveSpectate();
            return;
        }
        if (msg.won && msg.ev) {
            Coop.events.markBeaten(msg.evMap, msg.ev, msg.tr || 0);
            Coop.events.setPostWinGuard(msg.from, msg.evMap);
        } else if ((msg.fled || msg.end === 'fled') && msg.ev) {
            Coop.events.grantFleeImmunity(msg.evMap, msg.ev, 2000);
        }
        comeHome(b, msg);
        if (msg.won) Coop.toast('The fight is won. Anything it dropped went to ' + msg.by + ', who started it.', 5000);
    });

    // The owner is reachable again and this player is back in the fight.
    Coop.on('to:bresume', function (msg) {
        const b = Coop.battle;
        const peer = Coop.peers.get(msg.from);
        if (!b || b.role !== 'guest' || !b.lost || !peer || !sameName(peer.name, b.ownerName) || msg.fight !== b.fight) return;
        b.owner = msg.from;
        b.lost = 0;
        Viewer.show(msg.from);
        Viewer._keyKind = 'bin';
        Coop.note('back in ' + peer.name + "'s fight");
        Coop.toast('Back in the fight.', 3000);
        Coop.reportPresence(true);
    });

    // It ended while this player was away, and nothing was kept for them.
    Coop.on('to:bgone', function (msg) {
        const b = Coop.battle;
        const peer = Coop.peers.get(msg.from);
        if (!b || b.role !== 'guest' || !b.lost || !peer || !sameName(peer.name, b.ownerName) || msg.fight !== b.fight) return;
        stepOut(b, 'The fight ended while you were away. You carry the wounds of the rounds you were in.');
    });

    // Runs once the guest or battle owner is back on the map scene.
    const _mapStart = Scene_Map.prototype.start;
    Scene_Map.prototype.start = function () {
        _mapStart.call(this);
        if (postSpectateCleanup) {
            postSpectateCleanup = false;
            if (!$gameMap.isEventRunning()) restorePreBattleScreen();
        }
        if (Coop.afterSpectate) {
            const fn = Coop.afterSpectate;
            Coop.afterSpectate = null;
            fn();
        }
        if (needMapPresence) {
            needMapPresence = false;
            if (SceneManager._scene === this && !SceneManager.isSceneChanging()) Coop.reportPresence(true);
        }
    };

    // A fight this player dropped out of (crashed tab, closed laptop) ended
    // without them; the host kept what became of their characters.
    const owed = [];
    Coop.on('owed', function (msg) {
        if (msg.fight && settled.has(msg.fight)) return;
        const b = Coop.battle;
        // Still waiting in that fight's seat: this is how it ended.
        if (b && b.role === 'guest' && msg.fight && msg.fight === b.fight) {
            comeHome(b, msg);
            Coop.toast('The fight ended while you were away. Your characters carry what happened to them there.', 7000);
            return;
        }
        owed.push(msg);
    });
    Coop.settleOwed = function () {
        if (!owed.length || Coop.battle || Coop.dead || !(SceneManager._scene instanceof Scene_Map) || $gameMap.isEventRunning()) return;
        const msg = owed.shift();
        if (msg.fight) settled.add(msg.fight);
        restoreParty(msg);
        Coop.toast('The fight you dropped out of ended without you. Your characters carry what happened to them there.', 7000);
        const leader = $gameParty.leader();
        if (!leader || leader.isDead()) SceneManager.goto(Scene_Gameover);
    };
    let pendingWinTransfer = null;
    Coop.on('to:btransfer', function (msg) {
        if (!Coop.world.live || Coop.dead || !(msg.m > 0) || msg.m === 86) return;
        pendingWinTransfer = { from: msg.from, fromMap: msg.fromMap, m: msg.m, x: msg.x, y: msg.y, d: msg.d || 2, until: Date.now() + 10000 };
    });

    const _mapUpdateOwed = Scene_Map.prototype.update;
    Scene_Map.prototype.update = function () {
        _mapUpdateOwed.call(this);
        if (owed.length) Coop.settleOwed();
        if (pendingWinTransfer && this.isActive() && !SceneManager.isSceneChanging() && !Coop.battle && !Coop.dead && !$gamePlayer.isTransferring()) {
            const t = pendingWinTransfer;
            if (Date.now() > t.until || $gameMap.mapId() !== t.fromMap) pendingWinTransfer = null;
            else if (!$gameMap.isEventRunning() && !$gameMessage.isBusy()) {
                pendingWinTransfer = null;
                Coop.events.clearPostWinGuard();
                Coop.transferTo({ id: t.from, m: t.m, x: t.x, y: t.y, d: t.d }, t.d);
            }
        }
    };

    // The owner gone from here, or this player's own line down: their
    // characters are still in that fight, so this player waits for it.
    const LOST_WAIT = 45000;
    Coop.on('leave', function (peer) {
        const b = Coop.battle;
        if (b && b.role === 'guest' && b.owner === peer.id && !b.lost) {
            b.lost = Date.now();
            Coop.note((Coop.connected ? peer.name + ' dropped out' : 'lost the line') + ' mid-fight; waiting to get back in');
            Coop.toast(Coop.connected ? peer.name + ' dropped out of the fight. Waiting for them to come back.' : 'Connection lost. Waiting to get back into the fight.', 5000);
        }
    });

    //=========================================================================
    // Asking to join a fight already under way
    //=========================================================================

    let lastAsk = 0;
    Coop.askToJoinBattle = function (peerId) {
        if (!canJoin(false) || Date.now() - lastAsk < 1500) return;
        lastAsk = Date.now();
        Coop.sendTo(peerId, 'bask', {});
    };

    Coop.on('to:bask', function (msg) {
        const b = Coop.battle;
        if (b && b.role === 'owner') {
            const asker = Coop.peers.get(msg.from);
            if (b.scenery && asker && asker.bot && !(Coop.inMyParty && Coop.inMyParty(msg.from)) && !b.guests.has(asker.pl)) {
                Coop.sendTo(msg.from, 'bdecline', {});
                return;
            }
            if (!b.guests.has(msg.from) && !b.invited.has(msg.from)) {
                b.invited.set(msg.from, Date.now() + JOIN_WAIT);
                Coop.sendTo(msg.from, 'binvite', { auto: false, fight: b.fight, scenery: b.scenery ? 1 : 0 });
            }
        } else if (b && b.role === 'guest') {
            Coop.sendTo(msg.from, 'bredirect', { to: b.owner });
        }
    });

    Coop.on('to:bredirect', function (msg) {
        if (Coop.peers.has(msg.to) && canJoin(false)) Coop.sendTo(msg.to, 'bask', {});
    });

    // Pressing the action key at another player: join their fight if they
    // are in one, otherwise hand them something. Anything the map itself
    // has to offer on that tile comes first.
    const _triggerButtonAction = Game_Player.prototype.triggerButtonAction;
    Game_Player.prototype.triggerButtonAction = function () {
        if (_triggerButtonAction.call(this)) return true;
        if (Input.isTriggered('ok') && Coop.world.live && !$gameMap.isEventRunning() && !$gameMap.isAnyEventStarting()) {
            const peer = Coop.peerInReach();
            if (peer && peer.st === 'battle') { Coop.askToJoinBattle(peer.id); return true; }
            if (peer && ['map', 'event', 'menu'].indexOf(peer.st) >= 0 && Coop.offerGift) return Coop.offerGift(peer);
        }
        return false;
    };

    //=========================================================================
    // Owner side
    //=========================================================================

    let pendingBattleEventId = 0;
    let pendingBattleInterp = null;
    const _setup = BattleManager.setup;
    BattleManager.setup = function (troopId, canEscape, canLose) {
        _setup.call(this, troopId, canEscape, canLose);
        // A fight begun while the line is down is still this world's fight.
        if (!(Coop.world.live || Coop.world.cut) || (Coop.battle && Coop.battle.role === 'guest')) return;
        const b = Coop.battle = {
            role: 'owner',
            fight: Coop.name + '@' + Date.now().toString(36),
            guests: new Map(), // player id -> { actors: [ids], inv, input }
            invited: new Map(), // player id -> deadline
            pending: [],
            winLate: [], // guests whose late bjoin arrived during battleEnd after a win
            invOf: 0, // whose inventory $gameParty is holding right now (0 = mine)
            myInv: null,
            ctl: '',
            eventId: pendingBattleEventId || $gameMap._interpreter.eventId() || 0,
            interp: pendingBattleInterp || $gameMap._interpreter,
            mapId: $gameMap.mapId(),
            troopId: troopId,
        };
        pendingBattleEventId = 0;
        pendingBattleInterp = null;
        b.offline = !Coop.world.live;
        b.scenery = !troopHasFoe(troopId);
        if (b.eventId) Coop.events.sendHold(b.eventId, 'battle', false, { troopId });
        Coop.note('fight: troop ' + troopId + (b.eventId ? ' from event ' + b.eventId : '') + ' on map ' + b.mapId);
        for (const peer of Coop.peersHere()) {
            if (b.scenery && peer.bot && !(Coop.inMyParty && Coop.inMyParty(peer.id))) continue;
            // A party mate is pulled in from anywhere on the map.
            if ((peer.st === 'map' || peer.st === 'event') && (Coop.distanceTo(peer) <= JOIN_RANGE || (Coop.inMyParty && Coop.inMyParty(peer.id)))) {
                b.invited.set(peer.id, Date.now() + JOIN_WAIT);
                Coop.sendTo(peer.id, 'binvite', { auto: true, fight: b.fight, scenery: b.scenery ? 1 : 0 });
            }
        }
    };

    // A troop is a real fight when some member can fight. Iron bars, doors and
    // other scenery have no actions and the "object" element; an empty troop neither.
    function enemyFights(e) {
        if (!e) return false;
        if (e.actions && e.actions.length) return true;
        const object = (e.traits || []).some((t) => t.code === 11 && t.dataId === 5 && t.value === 0);
        return !object;
    }
    function troopHasFoe(id) {
        const troop = window.$dataTroops && $dataTroops[id];
        if (!troop || !troop.members || !troop.members.length) return false;
        return troop.members.some((m) => m && enemyFights($dataEnemies[m.enemyId]));
    }

    // Two players in the same enemy's scene at once (both talking to the
    // priests, or stepping on sibling tiles of a multi-tile boss trigger): the one
    // whose scene reaches the fight second goes into the first one's fight, not into
    // a second, separate fight with the same enemy.
    let joinAfter = null; // { id, until }: whose fight to ask into once this scene is over
    const _command301 = Game_Interpreter.prototype.command301;
    Game_Interpreter.prototype.command301 = function () {
        const troopId = this._params[0] === 0 ? this._params[1] : (this._params[0] === 1 ? $gameVariables.value(this._params[1]) : 0);
        const onMap = Coop.world.live && this._eventId && this._mapId === $gameMap.mapId();
        // Hold parallel/auto ambush battles on this map while a winning partner's post-boss cutscene runs.
        if (onMap && Coop.events.postWinProtected()) {
            const ev = $gameMap.event(this._eventId);
            if (ev && ev._trigger >= 3) {
                this._branch[this._indent] = -1;
                restorePreBattleScreen();
                return true;
            }
        }
        const hold = onMap ? Coop.events.battleHoldFor(this._eventId, troopId) : null;
        if (hold && hold.k === 'battle') {
            if (Coop.peers.has(hold.by)) joinAfter = { id: hold.by, until: Date.now() + 15000 };
            Coop.note('event ' + this._eventId + ' is already in ' + (hold.name || 'someone') + "'s fight: going into that one");
            this._branch[this._indent] = -1;
            cleanupSkippedBattle(this);
            // A fight with no won/lost branches goes straight on to what follows it, and at the end of the
            // game that is an ending (the new gods, the Void): this scene waits to see how that fight ends.
            const next = this._list[this._index + 1];
            if (!next || [601, 602, 603].indexOf(next.code) < 0) {
                const pre = preBattleHiddenFlags(this, this._index);
                this._coopPreHide = pre.hide;
                this._coopPreMenuOff = pre.menuOff;
                this._coopFightSince = Date.now();
                this._coopFightTroop = troopId;
                this.setWaitMode('coopFight');
            }
            return true; // its won/fled/lost branches are skipped; the fight's owner plays them
        }
        // This scene was under way before the enemy was beaten in someone else's
        // fight (its player was pulled into that fight mid-scene, or stood in it
        // meanwhile): the fight it was heading for is over.
        const beaten = onMap ? Coop.events.beatenFor(this._eventId, troopId) : 0;
        if (beaten && this._coopSince && this._coopSince <= beaten) {
            Coop.note('event ' + this._eventId + ' was beaten in another fight: not fought again');
            this._branch[this._indent] = -1;
            cleanupSkippedBattle(this);
            return true;
        }
        // Capture parallel-event battle IDs (Map 124 EV100 Black Witch dream room, Map 160 EV140 Blight)
        // where $gameMap._interpreter.eventId() is 0, while excluding shared arrow_check bow triggers.
        const srcEv = onMap ? $gameMap.event(this._eventId) : null;
        const isArrow = !!(srcEv && srcEv.event && srcEv.event() && srcEv.event().name === 'arrow_check');
        pendingBattleEventId = onMap && !isArrow ? this._eventId : 0;
        pendingBattleInterp = onMap && !isArrow ? this : null;
        try { return _command301.call(this); } finally { pendingBattleEventId = 0; pendingBattleInterp = null; }
    };
    const _updateWaitMode = Game_Interpreter.prototype.updateWaitMode;
    Game_Interpreter.prototype.updateWaitMode = function () {
        if (this._waitMode !== 'coopFight') return _updateWaitMode.call(this);
        const hold = Coop.world.live ? Coop.events.battleHoldFor(this._eventId, this._coopFightTroop || 0) : null;
        if (hold && hold.k === 'battle') return true;
        this._waitMode = '';
        // Not beaten after all: nothing of what comes after the fight is earned. The scene ends here.
        if (Coop.events.beatenFor(this._eventId, this._coopFightTroop || 0) < this._coopFightSince) {
            if (this._coopPreHide && window.$gamePlayer && $gamePlayer.isTransparent()) $gamePlayer.setTransparent(false);
            if (this._coopPreMenuOff && window.$gameSystem && !$gameSystem.isMenuEnabled()) $gameSystem.enableMenu();
            this._coopPreHide = false;
            this._coopPreMenuOff = false;
            this.command115();
        }
        return false;
    };
    // When each scene began, so a fight won meanwhile can be told apart. A
    // common event a scene calls counts from the scene.
    const _interpreterSetup = Game_Interpreter.prototype.setup;
    Game_Interpreter.prototype.setup = function (list, eventId) {
        _interpreterSetup.call(this, list, eventId);
        this._coopSince = Date.now();
    };
    const _setupChild = Game_Interpreter.prototype.setupChild;
    Game_Interpreter.prototype.setupChild = function (list, eventId) {
        _setupChild.call(this, list, eventId);
        this._childInterpreter._coopSince = this._coopSince;
    };
    function peerStillFighting(id) {
        const peer = Coop.peers.get(id);
        if (!peer) return false;
        if (peer.st === 'battle') return true;
        for (const hold of Coop.events.holds.values()) if (hold.by === id && hold.k === 'battle') return true;
        return false;
    }
    setInterval(function () {
        if (!joinAfter) return;
        if (Coop.battle && Coop.battle.mergingTo) return;
        if (Coop.battle || Date.now() > joinAfter.until || !peerStillFighting(joinAfter.id)) { joinAfter = null; return; }
        if (canJoin()) Coop.askToJoinBattle(joinAfter.id);
    }, 200);

    // Everyone hears again which enemy is in this fight: a player who has
    // just come back, or this one, back after its own line dropped.
    function holdAgain() {
        const b = Coop.battle;
        if (b && b.role === 'owner' && b.eventId && b.mapId === $gameMap.mapId() && !b.over) Coop.events.sendHold(b.eventId, 'battle', false, { troopId: b.troopId });
    }
    Coop.on('join', holdAgain);
    Coop.on('entered', holdAgain);
    // Back for long enough that any clash with another fight on the same enemy has shown.
    Coop.on('entered', function () {
        const b = Coop.battle;
        if (b && b.role === 'owner' && b.offline) setTimeout(function () { if (Coop.battle === b) b.offline = false; }, 10000);
    });

    // Two players entered the same enemy (or sibling boss trigger) before hearing
    // each other's evh: an offline fight always yields; on an online collision before
    // combat progresses, the higher player ID cleanly aborts its duplicate local fight
    // (without flee/lose/tint side effects) and joins the lower ID's fight.
    Coop.on('evh', function (msg) {
        const b = Coop.battle;
        if (!b || b.role !== 'owner' || b.over || b.mergingTo || msg.k !== 'battle' || msg.m !== b.mapId) return;
        const sameEv = msg.e === b.eventId;
        const sameCluster = !sameEv && b.eventId && b.troopId && msg.tr === b.troopId && Coop.events.sameCluster(b.eventId, msg.e, b.troopId);
        if (!sameEv && !sameCluster) return;
        if (b.offline) {
            b.offline = false;
            Coop.note('fight called off: ' + peerName(msg.from) + ' was already fighting this enemy');
            Coop.toast(peerName(msg.from) + ' was already fighting this enemy while your line was down. Your fight is called off.', 7000);
            BattleManager.abort();
            return;
        }
        const early = !b.guests.size && $gameTroop.turnCount() === 0 && BattleManager._phase !== 'turn' && BattleManager._phase !== 'action';
        if (Coop.id > msg.from && early) {
            b.mergingTo = msg.from;
            b.over = true;
            b.end = 'merged';
            if (BattleManager._eventCallback) BattleManager._eventCallback(-1);
            BattleManager._eventCallback = null;
            joinAfter = { id: msg.from, until: Date.now() + 15000 };
            Coop.note('fight collision on event ' + b.eventId + ': merging into ' + peerName(msg.from) + "'s fight");
            BattleManager.abort();
        } else if (Coop.id < msg.from) {
            // Reassert the winning hold so 3rd players never lose the battle lock when the collider aborts.
            holdAgain();
        }
    });

    function abortedEndMeta(b) {
        const fled = !b.won && !b.mergingTo && (!!BattleManager._escaped || b.end === 'fled');
        return {
            aborted: true,
            won: !!b.won,
            end: b.end || '',
            fled: !!fled,
            fight: b.fight || '',
            ev: b.eventId || 0,
            evMap: b.mapId || 0,
            tr: b.troopId || 0,
        };
    }

    Coop.on('to:bjoin', function (msg) {
        const b = Coop.battle;
        if (!b || b.role !== 'owner' || !BattleManager._phase || BattleManager._phase === 'battleEnd') {
            if (b && b.role === 'owner') {
                b.invited.delete(msg.from);
                if (b.won && b.winLate && b.winLate.indexOf(msg.from) < 0) b.winLate.push(msg.from);
                Coop.sendTo(msg.from, 'bend', abortedEndMeta(b));
                return;
            }
            const recent = lastEnded && Date.now() - lastEnded.at < 15000 && (!msg.fight || msg.fight === lastEnded.fight) ? lastEnded : null;
            if (recent && recent.meta.won) {
                if (postWinTransfer && postWinTransfer.fight === recent.fight && Date.now() < postWinTransfer.until) {
                    if (postWinTransfer.guests.indexOf(msg.from) < 0) postWinTransfer.guests.push(msg.from);
                } else if (recent.transfer && Date.now() - recent.transfer.at < 8000 && Coop.peers.has(msg.from)) {
                    Coop.sendTo(msg.from, 'btransfer', recent.transfer.msg);
                }
            }
            Coop.sendTo(msg.from, 'bend', recent ? recent.meta : { aborted: true });
            return;
        }
        b.invited.delete(msg.from);
        msg.name = peerName(msg.from);
        b.pending.push(msg);
        Coop.note(msg.name + ' asks into this fight' + (b.started ? ' (under way: in at the next turn)' : ''));
        // They watch from now, not a black screen until they are let in;
        // once the fight is under way that is at the next turn.
        Stream.add(msg.from);
        if (b.started) Coop.sendTo(msg.from, 'bwait', {});
    });

    // A guest whose line dropped, under the id they came back with.
    function rekey(b, oldId, newId) {
        const g = b.guests.get(oldId);
        b.guests.delete(oldId);
        b.guests.set(newId, g);
        if (b.invOf === oldId) b.invOf = newId;
        g.away = 0;
        g.quit = false;
        g.input = {};
        g.edges = [];
        g.inputAt = Date.now();
        Stream.remove(oldId);
        if (!Stream.watchers.has(newId)) Stream.add(newId);
        b.ctl = ''; // whose turn it is gets said again
        b.turnKey = ''; // and a partner choosing by message is asked again
    }
    function guestNamed(b, name) {
        for (const [id, g] of b.guests) if (sameName(g.name, name)) return id;
        return 0;
    }

    // A guest who lost sight of this fight asks to be let back in.
    Coop.on('to:bback', function (msg) {
        const b = Coop.battle;
        const peer = Coop.peers.get(msg.from);
        if (!peer) return;
        if (!b || b.role !== 'owner' || msg.fight !== b.fight) {
            // It ended while they were on their way back: what it left them, from here,
            // since the copy kept on the host reaches them only once they are back in the world.
            const kept = handedOff.get(msg.fight + '|' + String(peer.name).toLowerCase());
            if (kept) Coop.sendTo(msg.from, 'bend', kept.end); else Coop.sendTo(msg.from, 'bgone', { fight: msg.fight });
            return;
        }
        const was = guestNamed(b, peer.name);
        if (was) {
            rekey(b, was, msg.from);
            Coop.note(peer.name + ' is back in the fight');
            Coop.toast(peer.name + ' is back in the fight.', 2500);
        } else {
            // Not let in yet: they still are, at the next turn.
            const waiting = b.pending.find((m) => sameName(m.name, peer.name));
            if (!waiting) { Coop.sendTo(msg.from, 'bgone', { fight: msg.fight }); return; }
            waiting.from = msg.from;
            Stream.add(msg.from);
        }
        Coop.sendTo(msg.from, 'bresume', { fight: b.fight });
    });

    // A guest gave up on a frozen picture. Their characters fight on under
    // the owner's hand; nothing from here on is sent back to them.
    Coop.on('to:bquit', function (msg) {
        const b = Coop.battle;
        const id = b && b.role === 'owner' ? guestNamed(b, peerName(msg.from)) : 0;
        if (id) {
            const g = b.guests.get(id);
            g.quit = true;
            // Their guard, chosen for this turn, stands until the next time everyone chooses.
            const lead = $gameActors.actor(g.actors[0]);
            g.stoodGuard = !!lead && (lead.isStateAffected(GUARD_STATE) || lead._actions.some((x) => x.isGuard()));
            Stream.remove(msg.from);
        }
    });

    Coop.on('to:bdecline', function (msg) {
        const b = Coop.battle;
        if (b && b.role === 'owner') b.invited.delete(msg.from);
    });

    // The leader is busy in an event: keep their seat until they can step in.
    Coop.on('to:bhold', function (msg) {
        const b = Coop.battle;
        if (!b || b.role !== 'owner' || msg.from !== Coop.partyLeader || !b.invited.has(msg.from)) return;
        b.invited.set(msg.from, Date.now() + 60000);
    });

    function ownerOf(actorId) {
        const b = Coop.battle;
        if (!b || b.role !== 'owner') return 0;
        for (const [id, g] of b.guests) if (!g.quit && g.actors.indexOf(actorId) >= 0 && Coop.peers.has(id)) return id;
        return 0;
    }

    // Whose bag a character draws on: their player's, even with that player
    // away or stepped out and the owner choosing for them.
    function bagOf(actorId) {
        const b = Coop.battle;
        if (!b || b.role !== 'owner') return 0;
        for (const [id, g] of b.guests) if (g.actors.indexOf(actorId) >= 0) return id;
        return 0;
    }

    // Leaders stand in front so every player's own character is on screen.
    function guestActorIds(b) {
        const ids = new Set();
        for (const g of b.guests.values()) for (const id of g.actors) ids.add(id);
        return ids;
    }

    function arrangeParty(b) {
        const lent = guestActorIds(b);
        const mine = $gameParty._actors.filter((id) => !lent.has(id));
        const lead = mine.slice(0, 1);
        const rest = mine.slice(1);
        for (const g of b.guests.values()) {
            lead.push(g.actors[0]);
            rest.push.apply(rest, g.actors.slice(1));
        }
        $gameParty._actors = lead.concat(rest);
    }

    function integrate(b) {
        if (!b.pending.length) return;
        for (const msg of b.pending.splice(0)) {
            if (!Coop.peers.has(msg.from)) continue;
            // Back in after stepping out (or under a new id): their characters
            // and bag never left this fight and go on as it left them; the bag
            // they bring could be from before it, after a reload.
            const was = guestNamed(b, msg.name);
            if (was) {
                rekey(b, was, msg.from);
                const g = b.guests.get(msg.from);
                Coop.sendTo(msg.from, 'bstart', { actors: g.actors });
                Coop.toast(msg.name + ' is back in the fight.', 2500);
                continue;
            }
            // A character both players hold cannot be lent; without the
            // guest's own character there is nothing to join with.
            const free = msg.actors.filter(([id]) => $gameParty._actors.indexOf(id) < 0);
            if (!free.length || free[0][0] !== msg.actors[0][0]) {
                Coop.sendTo(msg.from, 'bend', { aborted: true, reason: 'You cannot join: your character is already in that party.' });
                Stream.remove(msg.from);
                continue;
            }
            const taken = [];
            const prior = {}; // what this world had under those ids, put back afterwards
            for (const [id, json] of free) {
                prior[id] = $gameActors._data[id];
                $gameActors._data[id] = JsonEx.parse(json);
                taken.push(id);
            }
            b.guests.set(msg.from, { name: peerName(msg.from), actors: taken, prior, inv: msg.inv, input: {}, edges: [], inputAt: Date.now() });
            b.offline = false; // a fight with someone in it is not called off
            arrangeParty(b);
            for (const id of taken) $gameActors.actor(id).onBattleStart();
            Coop.sendTo(msg.from, 'bstart', { actors: taken });
            if (!Stream.watchers.has(msg.from)) Stream.add(msg.from);
            Coop.toast(peerName(msg.from) + ' joins the fight.', 2500);
        }
        const scene = SceneManager._scene;
        if (scene && scene._statusWindow) scene._statusWindow.refresh();
    }

    // What a guest's characters and bag look like right now, in the shape
    // the guest's machine takes them back in.
    function guestState(b, id, g) {
        const bag = b.invOf === id ? { items: $gameParty._items, weapons: $gameParty._weapons, armors: $gameParty._armors } : g.inv;
        return { actors: g.actors.map((aid) => [aid, JsonEx.stringify($gameActors.actor(aid))]), inv: bag };
    }

    // After every round each guest is sent their characters as they stand.
    // If the fight is cut short for them (their picture stalls, the owner
    // vanishes) they keep the wounds of the rounds already fought instead of
    // snapping back to how they walked in.
    const _endTurn = BattleManager.endTurn;
    BattleManager.endTurn = function () {
        _endTurn.call(this);
        const b = Coop.battle;
        if (!b || b.role !== 'owner') return;
        for (const [id, g] of b.guests) if (!g.quit && Coop.peers.has(id)) Coop.sendTo(id, 'bsync', guestState(b, id, g));
    };

    // Each turn starts by letting in whoever asked. The very first turn waits
    // a moment for the players standing next to the fight to answer.
    const _startInput = BattleManager.startInput;
    BattleManager.startInput = function () {
        const b = Coop.battle;
        if (b && b.role === 'owner') {
            const now = Date.now();
            for (const [id, deadline] of b.invited) {
                const peer = Coop.peers.get(id);
                if (!peer || peer.st === 'dead' || peer.st === 'title' || (b.mapId && peer.m && peer.m !== b.mapId)) {
                    b.invited.delete(id);
                    continue;
                }
                // Still in the event that kept them out: the fight does not start without them,
                // for a minute and a half at most (a long scene, or someone gone from the keys).
                if (id === Coop.partyLeader && peer.st === 'event' && now - (b.heldSince || (b.heldSince = now)) < 90000) {
                    b.invited.set(id, now + JOIN_WAIT);
                    continue;
                }
                if (now > deadline) b.invited.delete(id);
            }
            if (b.invited.size) return; // phase is unchanged, so this is asked again next frame
            integrate(b);
            b.started = true;
        }
        if (b && b.guests) for (const g of b.guests.values()) g.stoodGuard = false;
        _startInput.call(this);
    };

    //--- whose keys count ---------------------------------------------------

    const IDLE_TURN = 25000; // ms a guest may sit on their turn before anyone can take it

    function controller(b) {
        if (BattleManager.isInputting() && BattleManager.actor()) {
            const who = ownerOf(BattleManager.actor().actorId()) || Coop.id;
            if (who !== Coop.id) {
                // A guest who has walked away from the keyboard does not hold
                // the fight hostage: after a while anyone may choose for them.
                const g = b.guests.get(who);
                const since = Math.max(b.ctlAt || 0, g ? g.touchedAt || 0 : 0);
                if (since && Date.now() - since > IDLE_TURN) return 0;
            }
            return who;
        }
        return 0; // messages, choices, the party command: anyone may press
    }

    function sameInput(a, b) {
        let ka = 0, kb = 0;
        for (const k in a) { ka++; if (a[k] !== b[k]) return false; }
        for (const k in b) kb++;
        return ka === kb;
    }

    Coop.on('to:bin', function (msg) {
        const b = Coop.battle;
        const g = b && b.role === 'owner' ? b.guests.get(msg.from) : null;
        if (g) {
            const next = msg.s || {};
            if (!sameInput(g.input, next)) {
                Stream._urgent = true;
                g.touchedAt = Date.now();
                if (!g.edges) g.edges = [];
                if (g.edges.length >= 8) g.edges.shift();
                g.edges.push(next);
            }
            g.input = next;
            g.inputAt = Date.now();
        }
    });

    const _inputUpdate = Input.update;
    Input.update = function () {
        const b = Coop.battle;
        if (!b || b.role !== 'owner' || !b.guests.size || !(SceneManager._scene instanceof Scene_Battle)) return _inputUpdate.call(this);
        const who = controller(b);
        const local = this._currentState;
        let state;
        const chooser = who && who !== Coop.id ? b.guests.get(who) : null;
        if (who === Coop.id) {
            for (const g of b.guests.values()) if (g.edges) g.edges.length = 0;
            state = local;
        } else {
            // Every key the engine has seen must be present, pressed or not,
            // or a key held when control changed hands would never register
            // as released.
            state = {};
            for (const k in this._previousState) state[k] = false;
            if (who !== 0) for (const g of b.guests.values()) if (g !== chooser && g.edges) g.edges.length = 0;
            // A guest whose machine has gone silent does not get to stall the fight. A partner who
            // chooses by message never sends keys, so the host's keys do not stand in for its turn
            // (a back pressed there rewinds the turn and the pick arrives for one that is gone).
            const bot = chooser && Coop.peers.get(who) && Coop.peers.get(who).bot;
            if (chooser && (bot || Date.now() - chooser.inputAt < 5000)) {
                const step = chooser.edges && chooser.edges.length ? chooser.edges.shift() : chooser.input;
                for (const k in step) state[k] = !!step[k];
            } else {
                for (const k in local) state[k] = !!local[k];
                for (const g of b.guests.values()) {
                    const step = g.edges && g.edges.length ? g.edges.shift() : g.input;
                    for (const k in step) if (step[k]) state[k] = true;
                }
            }
        }
        // The pad is read into the real state first; its press and release
        // edges would otherwise be lost in the stand-in object.
        const poll = this._pollGamepads;
        if (state !== local) {
            poll.call(this);
            this._pollGamepads = function () {};
        }
        this._currentState = state;
        try { _inputUpdate.call(this); } finally {
            this._currentState = local;
            this._pollGamepads = poll;
        }
    };

    //--- players who choose by message (the AI partner) ---------------------

    // What the fight looks like to someone choosing for `actor`, in words: a
    // model reads this. Wounds are described, never counted, as the game
    // itself never shows an enemy's numbers.
    function condition(b) {
        if (b.isDead() || b.hp <= 0) return b.isEnemy() ? 'gone' : 'down';
        const f = b.hp / Math.max(1, b.mhp);
        return f >= 0.99 ? 'unhurt' : f >= 0.75 ? 'scratched' : f >= 0.4 ? 'hurt' : f > 0.15 ? 'badly hurt' : 'near death';
    }
    // States the game uses as internal machinery are named in capitals.
    function stateNames(b) {
        return b.states().map((s) => s.name).filter((n) => n && n !== n.toUpperCase());
    }
    // What an enemy's blows leave on you that a guard does not keep off. Guard (state 2) resists only
    // arm and leg cuts; a cavegnome's Gnaw gives Bleeding and arm/leg Infection (the limb rots) through it.
    function inflicts(e) {
        const kept = ($dataStates[2].traits || []).filter((t) => t.code === 14).map((t) => t.dataId);
        const out = [];
        for (const a of e.enemy().actions) {
            for (const f of ($dataSkills[a.skillId] || {}).effects || []) {
                const n = f.code === 21 && f.dataId > 0 && kept.indexOf(f.dataId) < 0 && $dataStates[f.dataId].name;
                if (n && n !== n.toUpperCase() && out.indexOf(n) < 0) out.push(n);
            }
        }
        return out;
    }
    const battleLog = [];
    const _addText = Window_BattleLog.prototype.addText;
    Window_BattleLog.prototype.addText = function (text) {
        _addText.call(this, text);
        const line = Coop.plainText ? Coop.plainText(text).text : String(text);
        if (line && battleLog[battleLog.length - 1] !== line) battleLog.push(line);
        if (battleLog.length > 40) battleLog.shift();
    };
    // A grab (the guard's charge, the night lurch's leap, the priest's chant, the harvestman's arms) comes at
    // the END of a turn: a turn-end page of the troop forces a move ("The monster takes a step closer...")
    // whose common event turns on a switch, and that switch's page asks at once whether the protagonist
    // guarded this turn (switch 1281), else the coin decides. The line shows only as the grab comes, so the
    // guard has to be chosen before it: this runs those pages ahead, on copies of the switches and variables
    // (their counters, the parts still on), and names the move one of them forces when this turn ends.
    // Two parts pick a grab as their own move instead, in the turn (the salmonsnake's tongue, once out; a
    // guard acts first in a turn). Other lines that trail off, forced or picked ("The yellow mage forms
    // magical hand signs..."), ask nothing of a guard; a blow forced at a turn's end lands after every
    // guard is down.
    const grabsOf = {};
    function grabMoves(troop) {
        if (grabsOf[troop.id]) return grabsOf[troop.id];
        const asks = new Set(troop.pages.filter((p) => p.conditions.switchValid && p.list.some((c) => c.code === 111 && c.parameters[0] === 0 && c.parameters[1] === JUST_GUARD)).map((p) => p.conditions.switchId));
        const turnsOn = (ce) => (($dataCommonEvents[ce] || {}).list || []).some((c) => c.code === 121 && c.parameters[2] === 0 && [...asks].some((id) => id >= c.parameters[0] && id <= c.parameters[1]));
        const moves = new Set();
        if (asks.size) for (const k of $dataSkills) if (k && k.effects.some((f) => f.code === 44 && turnsOn(f.dataId))) moves.add(k.id);
        return (grabsOf[troop.id] = moves);
    }
    const DRY_RUN = [0, 111, 411, 412, 121, 122, 339]; // conditions, switches, variables, forced moves
    function grabComing() {
        const troop = $gameTroop.troop(), moves = grabMoves(troop);
        if (!moves.size) return '';
        for (const e of $gameTroop.aliveMembers()) {
            const own = e.canMove() && e.enemy().actions.find((a) => moves.has(a.skillId));
            if (own) return $dataSkills[own.skillId].name;
        }
        // Writes to the real ones are sent to every player.
        const dry = (real) => { const copy = Object.create(Object.getPrototypeOf(real)); copy._data = real._data.slice(); copy.setValue = function (id, v) { this._data[id] = v; }; return copy; };
        const run = new Game_Interpreter();
        let name = '';
        // As the engine forces it: on a part still standing (cut the guard's cleaver arm and its charge never comes).
        run.command339 = function () {
            if (this._params[0] === 0 && moves.has(this._params[2])) this.iterateBattler(0, this._params[1], (e) => { if (!name && !e.isDeathStateAffected()) name = $dataSkills[this._params[2]].name; });
            return true;
        };
        const switches = $gameSwitches, variables = $gameVariables;
        $gameSwitches = dry(switches);
        $gameVariables = dry(variables);
        try {
            for (const page of troop.pages) {
                if (!page.conditions.turnEnding || !page.list.some((c) => c.code === 339 && moves.has(c.parameters[2]))) continue;
                run.setup(page.list.filter((c) => DRY_RUN.indexOf(c.code) >= 0));
                while (run.isRunning() && run.executeCommand()) { /* nothing kept here waits */ }
            }
        } finally {
            $gameSwitches = switches;
            $gameVariables = variables;
        }
        return name;
    }
    // Part index -> it has a grab of its own now, and a troop page turns it back into a form without one as
    // soon as it is hurt at all (the salmonsnake's tongue, hit while out: it snatches every turn until then).
    function pullsBack(i) {
        const troop = $gameTroop.troop(), moves = grabMoves(troop), e = $gameTroop.members()[i];
        if (!e || !e.enemy().actions.some((a) => moves.has(a.skillId))) return false;
        return troop.pages.some((p) => p.conditions.enemyValid && p.conditions.enemyIndex === i && p.conditions.enemyHp >= 99
            && p.list.some((c) => c.code === 336 && c.parameters[0] === i && !$dataEnemies[c.parameters[1]].actions.some((a) => moves.has(a.skillId))));
    }
    // A forced action with no skill left by its turn (the battler's actions made anew meanwhile; marathon 10/28,
    // Lord of flies) is dropped, as the engine drops an invalid action on a normal turn: the force is undone,
    // with what YEP kept from before it. Started, it read the missing skill and stopped the game.
    const _processForcedAction = BattleManager.processForcedAction;
    BattleManager.processForcedAction = function () {
        const battler = this._actionForcedBattler, action = battler && battler.currentAction();
        if (battler && !(action && action.item())) {
            this._actionForcedBattler = null;
            if (action) battler.removeCurrentAction();
            const kept = this._forceActionQueue && this._forceActionQueue.shift();
            if (kept) this.resetPreForceActionSettings(kept);
            return;
        }
        _processForcedAction.call(this);
    };
    const _battleStart = BattleManager.startBattle;
    BattleManager.startBattle = function () {
        battleLog.length = 0;
        const b = Coop.battle;
        if (b && b.role === 'owner' && b.mergingTo) {
            // Collision resolved before Scene_Battle.start ran: abort cleanly without running Turn 0.
            this._phase = 'aborting';
            return;
        }
        _battleStart.call(this);
    };

    // Part index -> the health share (%) at which a troop page wipes out every part.
    function endsAt() {
        const out = {};
        for (const page of $gameTroop.troop().pages) {
            const c = page.conditions;
            if (c.enemyValid && page.list.some((cmd) => (cmd.code === 331 && cmd.parameters[0] === -1 && cmd.parameters[1] === 1 && cmd.parameters[3] >= 999)
                || (cmd.code === 333 && cmd.parameters[0] === -1 && cmd.parameters[1] === 0 && cmd.parameters[2] === 1))) {
                out[c.enemyIndex] = Math.max(out[c.enemyIndex] || 0, c.enemyHp);
            }
        }
        return out;
    }

    // Part index -> 'hit' when it heals back to full on any hit but one hit jams
    // it to expose the main target (troops 73, 75, 146), 'skip' once already
    // jammed, covered by an ally this turn, or the main target is weakened, else ''.
    function jamRole(i, actor) {
        const troop = $gameTroop.troop(), e = $gameTroop.members()[i];
        if (!e || e.isHidden() || e.isDead()) return '';
        const page = troop.pages.find((p) => p.conditions.enemyValid && p.conditions.enemyIndex === i
            && p.conditions.enemyHp >= 99 && p.list.some((c) => c.code === 331 && c.parameters[1] === 0 && c.parameters[3] >= 999));
        if (!page) return '';
        if ($gameTroop.aliveMembers().some((m) => m.isStateAffected(74))) return 'skip';
        const list = page.list;
        for (let k = 0; k + 1 < list.length; k++) {
            const c = list[k], next = list[k + 1];
            if (c.code === 111 && c.parameters[0] === 0 && c.parameters[2] === 0
                && next.code === 331 && next.parameters[1] === 0 && next.parameters[3] >= 999
                && $gameSwitches.value(c.parameters[1])) return 'skip';
        }
        for (const c of list) {
            if (c.code === 333 && c.parameters[0] === i && c.parameters[1] === 0 && e.isStateAffected(c.parameters[2])) return 'skip';
            if (c.code === 121 && c.parameters[2] === 0 && $gameSwitches.value(c.parameters[0])) return 'skip';
        }
        if ($gameParty.battleMembers().some((a) => a !== actor && a._actions.some((act) => act && act.item() && act.isForOpponent() && act._targetIndex === i))) return 'skip';
        return 'hit';
    }

    Coop.battleBrief = function (actor) {
        const b = Coop.battle;
        const whose = function (a) {
            const owner = b && b.role === 'owner' ? ownerOf(a.actorId()) : 0;
            return owner ? peerName(owner) : Coop.name;
        };
        const brief = {
            turn: $gameTroop.turnCount() + 1,
            you: actor.name(),
            // hit: the chance a plain attack lands on that part (a guard's head 44% until both legs are off).
            // strikes: the part has moves of its own (a guard's cleaver arm and stinger; its legs have none).
            // blows: attacks it would take to cut it off with this weapon, misses counted.
            // ends: the troop's own pages end the whole enemy when this part falls to a share of
            // its health (a guard's torso at 75%: "TORSO DESTROYED", 9999 to every part).
            enemies: $gameTroop.members().map((e, i) => {
                if (e.isHidden()) return null;
                const hit = Math.max(0, Math.min(1, actor.hit * (1 - e.eva)));
                const swing = new Game_Action(actor);
                swing.setAttack();
                const dmg = Math.max(1, swing.evalDamageFormula(e) * swing.calcElementRate(e) * (swing.isPhysical() ? e.pdr : 1));
                const at = endsAt()[i];
                const left = at == null ? e.hp : e.hp - e.mhp * at / 100;
                const jam = jamRole(i, actor);
                const blows = jam === 'hit' ? 1 / Math.max(0.05, hit) : Math.ceil(Math.max(1, left) / dmg) / Math.max(0.05, hit);
                return { i, name: e.name(), how: condition(e), states: stateNames(e), hit: Math.round(hit * 100), strikes: e.enemy().actions.length > 0, inflicts: inflicts(e), ends: at != null, pullsBack: pullsBack(i), jam, blows };
            }).filter((e) => e && (e.how !== 'gone' || /\[/.test(e.name))),
            allies: $gameParty.battleMembers().map((a, i) => ({ i, name: a.name(), player: whose(a), hp: a.hp, mhp: a.mhp, how: condition(a), states: stateNames(a) })),
            attack: { weapon: (actor.weapons()[0] || { name: 'bare hands' }).name },
            skills: actor.skills().filter((k) => k.name).map((k) => ({ id: k.id, name: k.name, usable: actor.canUse(k), about: String(k.description || '').replace(/\s+/g, ' ').trim().slice(0, 140) })),
            items: [],
            log: battleLog.slice(-12),
            // A grab that comes this turn unless a player guards in it.
            grab: grabComing(),
        };
        // A player who has already chosen to guard this turn: one guard makes the grab miss for everyone.
        brief.guarded = brief.grab ? playerLeads().filter((a) => a !== actor && a._actions.some((x) => x.isGuard())).map(whose)[0] || '' : '';
        const list = function () {
            return $gameParty.items().filter((it) => it.occasion === 0 || it.occasion === 1).filter((it) => actor.canUse(it))
                .map((it) => ({ id: it.id, name: it.name, count: $gameParty.numItems(it), about: String(it.description || '').replace(/\s+/g, ' ').trim().slice(0, 120) }));
        };
        brief.items = withBagOf(actor, list);
        return brief;
    };

    // Sets the move for the character choosing right now, on the machine
    // running the fight. Returns '' when done, or why it could not be.
    Coop.applyPick = function (actor, pick) {
        const scene = SceneManager._scene;
        if (!(scene instanceof Scene_Battle) || !BattleManager.isInputting() || BattleManager.actor() !== actor) return 'not their turn';
        const action = BattleManager.inputtingAction();
        if (!action || !pick) return 'nothing to set';
        const kind = pick.do;
        if (kind === 'guard') action.setGuard();
        else if (kind === 'skill') {
            const skill = $dataSkills[Number(pick.id)];
            if (!skill || actor.skills().indexOf(skill) < 0 || !actor.canUse(skill)) return 'cannot use that skill';
            action.setSkill(skill.id);
        } else if (kind === 'item') {
            const item = $dataItems[Number(pick.id)];
            const ok = withBagOf(actor, () => !!item && $gameParty.numItems(item) > 0 && actor.canUse(item));
            if (!ok) return 'cannot use that item';
            action.setItem(item.id);
        } else action.setAttack();
        if (action.needsSelection()) {
            const unit = action.isForOpponent() ? $gameTroop : $gameParty;
            const members = action.isForOpponent() ? unit.members() : unit.battleMembers();
            let index = Number(pick.target);
            const target = members[index];
            const fits = target && (action.isForDeadFriend() ? target.isDead() : target.isAlive());
            if (!fits) {
                if (action.isForOpponent()) {
                    // Missing or gone: the first part still standing.
                    index = members.findIndex((m) => m.isAlive());
                } else index = members.indexOf(actor);
                if (index < 0) return 'no one to target';
            }
            action.setTarget(index);
        }
        // A key press would have deactivated the command window on its way here;
        // the round does not run while any input window is still active.
        for (const w of [scene._actorCommandWindow, scene._partyCommandWindow]) if (w) w.deactivate();
        for (const w of [scene._skillWindow, scene._itemWindow, scene._enemyWindow, scene._actorWindow]) if (w) { w.deactivate(); w.hide(); }
        scene.selectNextCommand();
        return '';
    };

    Coop.on('to:bpick', function (msg) {
        const b = Coop.battle;
        const g = b && b.role === 'owner' ? b.guests.get(msg.from) : null;
        if (!g || g.quit || g.actors.indexOf(msg.actor) < 0) return;
        // An answer to a turn that has since passed (it took too long, someone chose for it) is dropped.
        if (msg.seq !== b.turnSeq) return;
        const actor = $gameActors.actor(msg.actor);
        const why = Coop.applyPick(actor, msg.pick);
        if (why) Coop.sendTo(msg.from, 'bturn', { actor: msg.actor, seq: b.turnSeq, brief: BattleManager.actor() === actor ? Coop.battleBrief(actor) : null, err: why });
        else g.touchedAt = Date.now();
    });

    //--- a well-timed guard ---------------------------------------------------

    // Guarding in the turn a grab comes (the guard's charge, the night lurch's
    // leap, the priest's chant) makes it miss. The grab comes at the turn's end,
    // when every guard is already down, so the game keeps the guard in switch
    // 1281: its "Just Guard" event, run by each guard, leaves it on if THE
    // protagonist is guarding, and the turn's end turns it off. On the machine
    // running the fight that is the owner's character alone. In a shared fight
    // every player's own character counts.
    const JUST_GUARD = 1281;
    const JUST_GUARD_EVENTS = [153, 171];
    const GUARD_STATE = 2;
    // Each player's own character in a shared fight (none in a fight of one).
    function playerLeads() {
        const b = Coop.battle;
        if (!b || b.role !== 'owner' || !b.guests.size) return [];
        const leads = [$gameParty._actors.filter((id) => !guestActorIds(b).has(id))[0]];
        for (const g of b.guests.values()) if (!g.quit || g.stoodGuard) leads.push(g.actors[0]);
        return leads.map((id) => id && $gameActors.actor(id)).filter((a) => a && a.isAlive());
    }
    function playersGuarding() {
        return playerLeads().some((a) => a.isStateAffected(GUARD_STATE));
    }
    // The event's "is the protagonist guarding" question.
    function asksProtagonistGuard(interpreter) {
        const p = interpreter._params;
        return p[0] === 4 && p[2] === 6 && p[3] === GUARD_STATE && $gameParty.inBattle()
            && JUST_GUARD_EVENTS.some((id) => $dataCommonEvents[id] && $dataCommonEvents[id].list === interpreter._list);
    }
    const _command111 = Game_Interpreter.prototype.command111;
    Game_Interpreter.prototype.command111 = function () {
        if (asksProtagonistGuard(this) && playersGuarding()) {
            this._branch[this._indent] = true;
            return true;
        }
        return _command111.call(this);
    };
    Coop.playersGuarding = playersGuarding;

    //--- whose items are used -----------------------------------------------

    function holdInventory(b, who) {
        if (b.invOf === who) return;
        const current = { items: $gameParty._items, weapons: $gameParty._weapons, armors: $gameParty._armors };
        if (b.invOf === 0) b.myInv = current; else if (b.guests.has(b.invOf)) b.guests.get(b.invOf).inv = current;
        const next = who === 0 ? b.myInv : b.guests.get(who).inv;
        $gameParty._items = next.items;
        $gameParty._weapons = next.weapons;
        $gameParty._armors = next.armors;
        b.invOf = who;
    }

    function inventoryOwner(b) {
        if (b.over) return 0;
        if (BattleManager.isInputting() && BattleManager.actor()) return bagOf(BattleManager.actor().actorId());
        const subject = BattleManager._subject;
        if (subject && subject.isActor()) return bagOf(subject.actorId());
        return 0;
    }

    // Item checks and item use can happen in the same frame the acting
    // character changes, so they look in the right bag themselves.
    function withBagOf(battler, fn) {
        const b = Coop.battle;
        if (!b || b.role !== 'owner' || !b.guests.size) return fn();
        const before = b.invOf;
        holdInventory(b, battler.isActor() ? bagOf(battler.actorId()) : 0);
        try { return fn(); } finally { holdInventory(b, before); }
    }
    const _meetsItemConditions = Game_BattlerBase.prototype.meetsItemConditions;
    Game_BattlerBase.prototype.meetsItemConditions = function (item) {
        return withBagOf(this, () => _meetsItemConditions.call(this, item));
    };
    const _consumeItem = Game_Battler.prototype.consumeItem;
    Game_Battler.prototype.consumeItem = function (item) {
        withBagOf(this, () => _consumeItem.call(this, item));
    };
    const _tradeItemWithParty = Game_Actor.prototype.tradeItemWithParty;
    Game_Actor.prototype.tradeItemWithParty = function (newItem, oldItem) {
        return withBagOf(this, () => _tradeItemWithParty.call(this, newItem, oldItem));
    };

    // Spoils and anything else handed out as the fight ends go in the bag
    // of the player who started it, not of whoever struck last.
    for (const name of ['processVictory', 'processEscape', 'processAbort', 'processDefeat']) {
        const orig = BattleManager[name];
        BattleManager[name] = function () {
            const b = Coop.battle;
            if (b && b.role === 'owner') {
                b.over = true;
                if (name === 'processVictory') b.won = true;
                // How it ended, for whoever was told only "it is over".
                if (!b.end) b.end = { processVictory: 'won', processEscape: 'fled', processAbort: 'broke off', processDefeat: 'lost' }[name];
                if (b.guests.size) holdInventory(b, 0);
            }
            return orig.apply(this, arguments);
        };
    }

    // Scene_Battle only runs BattleManager.update between inputs, so this
    // hangs off the scene, which updates every frame.
    const _sceneBattleUpdate = Scene_Battle.prototype.update;
    Scene_Battle.prototype.update = function () {
        const b = Coop.battle;
        if (b && b.role === 'owner' && b.mergingTo && BattleManager._phase !== 'aborting' && BattleManager._phase !== 'battleEnd') {
            BattleManager.abort();
        }
        if (b && b.role === 'owner' && b.guests.size) {
            holdInventory(b, inventoryOwner(b));
            // Which action is being chosen: a character with two actions a turn chooses twice.
            const turnKey = (BattleManager.isInputting() && BattleManager.actor() ? BattleManager.actor().actorId() + '.' + BattleManager.actor()._actionInputIndex : 0) + ':' + BattleManager.isInputting();
            const newTurn = turnKey !== b.turnKey;
            // Stamped before asking whose it is: a turn just begun has not been sat on,
            // however long the one before it took.
            if (newTurn) b.ctlAt = Date.now();
            const who = controller(b);
            const key = who + ':' + turnKey;
            if (newTurn) {
                b.turnKey = turnKey;
                b.turnSeq = (b.turnSeq || 0) + 1;
                // A partner who chooses by message is told what they are choosing about.
                const peer = who && who !== Coop.id ? Coop.peers.get(who) : null;
                if (peer && peer.bot && BattleManager.actor()) Coop.sendTo(who, 'bturn', { actor: BattleManager.actor().actorId(), seq: b.turnSeq, brief: Coop.battleBrief(BattleManager.actor()) });
            }
            if (key !== b.ctl) {
                b.ctl = key;
                const actor = BattleManager.actor() ? BattleManager.actor().name() : '';
                const inputting = BattleManager.isInputting() && !!BattleManager.actor();
                this._statusWindow.refresh();
                for (const id of b.guests.keys()) Coop.sendTo(id, 'bctl', { who: inputting ? who || -1 : 0, actor });
                if (!inputting) showTurn('');
                else if (who === Coop.id) showTurn('Your turn: choose for ' + actor);
                else if (who) showTurn('Waiting for ' + peerName(who) + ' to choose for ' + actor);
                else showTurn('Anyone may choose for ' + actor);
            }
        } else if (b && b.role === 'owner' && b.ctl) {
            b.ctl = '';
            this._statusWindow.refresh();
            showTurn('');
        }
        _sceneBattleUpdate.call(this);
    };

    //--- the end ------------------------------------------------------------

    // Post-win IF_WIN map transfer (e.g. Map 136 EV6 -> Map 137): bring joined guests across cleanly.
    // Only fires for the winning battle event itself or an autorun (_trigger === 3), never normal doors.
    let postWinTransfer = null;
    let lastEnded = null;
    const _winReserveTransfer = Game_Player.prototype.reserveTransfer;
    Game_Player.prototype.reserveTransfer = function (mapId, x, y, d, fadeType) {
        const running = Coop.world && Coop.world._running;
        const activeId = window.$gameMap
            ? ((running && running._mapId === $gameMap.mapId() && running._eventId > 0 ? running._eventId : 0)
                || ($gameMap.isEventRunning() && $gameMap._interpreter && $gameMap._interpreter.eventId ? $gameMap._interpreter.eventId() : 0))
            : 0;
        if (postWinTransfer && Coop.world.live && Date.now() < postWinTransfer.until && window.$gameMap
            && $gameMap.mapId() === postWinTransfer.mapId && mapId > 0 && mapId !== postWinTransfer.mapId && mapId !== 86
            && activeId > 0) {
            const activeEv = $gameMap.event(activeId);
            const fromBattleOrAuto = activeId === postWinTransfer.eventId || (activeEv && activeEv._trigger === 3);
            if (fromBattleOrAuto) {
                const pwt = postWinTransfer;
                postWinTransfer = null;
                const transferMsg = { fromMap: pwt.mapId, m: mapId, x, y, d: d || 2 };
                if (lastEnded && lastEnded.fight === pwt.fight) lastEnded.transfer = { at: Date.now(), msg: transferMsg };
                for (const gid of pwt.guests) {
                    if (Coop.peers.has(gid)) Coop.sendTo(gid, 'btransfer', transferMsg);
                }
            }
        }
        return _winReserveTransfer.call(this, mapId, x, y, d, fadeType);
    };

    // Runs after the engine has cleaned up the battle, so the characters go
    // home in the state the fight left them.
    const _terminate = Scene_Battle.prototype.terminate;
    Scene_Battle.prototype.terminate = function () {
        _terminate.call(this);
        const b = Coop.battle;
        if (!b || b.role !== 'owner') return;
        if (b.guests.size) holdInventory(b, 0);
        const foes = $gameTroop.members().map((e) => e.name().replace(/ \[.*\]$/, '')).filter((n, i, a) => a.indexOf(n) === i).slice(0, 4).join(', ');
        const fled = !b.won && !b.mergingTo && (!!BattleManager._escaped || b.end === 'fled');
        const endKind = b.end || '';
        const winGuests = [];
        for (const [id, g] of b.guests) {
            if (g.quit) continue;
            if (b.won) winGuests.push(id);
            const state = guestState(b, id, g);
            const end = Object.assign({ won: !!b.won, end: endKind, fled: !!fled, foes, by: Coop.name, fight: b.fight, ev: b.eventId || 0, evMap: b.mapId || 0, tr: b.troopId || 0 }, state);
            if (Coop.peers.has(id)) Coop.sendTo(id, 'bend', end);
            else {
                keepHandedOff(b.fight, g.name, end);
                // Kept for them, even if this line is down right now.
                const owe = Object.assign({ t: 'owed', name: g.name, fight: b.fight }, state);
                if (Coop.connected) Coop.send(owe); else unsentOwed.push(owe);
            }
            Stream.remove(id);
        }
        const lent = guestActorIds(b);
        for (const g of b.guests.values()) {
            for (const aid of g.actors) {
                if (g.prior[aid] === undefined) delete $gameActors._data[aid]; else $gameActors._data[aid] = g.prior[aid];
            }
        }
        const abortEnd = abortedEndMeta(b);
        for (const id of b.invited.keys()) Coop.sendTo(id, 'bend', abortEnd);
        for (const msg of b.pending) {
            if (b.won && winGuests.indexOf(msg.from) < 0) winGuests.push(msg.from);
            Coop.sendTo(msg.from, 'bend', abortEnd);
            Stream.remove(msg.from);
        }
        if (b.won && b.winLate) for (const id of b.winLate) if (winGuests.indexOf(id) < 0) winGuests.push(id);
        if (b.won && winGuests.length && b.mapId && b.eventId) {
            postWinTransfer = { fight: b.fight, mapId: b.mapId, eventId: b.eventId, guests: winGuests, until: Date.now() + 15000 };
        }
        lastEnded = { fight: b.fight, meta: abortEnd, at: Date.now(), transfer: null };
        if (lent.size) {
            $gameParty._actors = $gameParty._actors.filter((id) => !lent.has(id));
            $gamePlayer.refresh();
        }
        if (b.mergingTo) {
            // Merged into peer's fight: release our own colliding hold (never the winner's),
            // undo pre-battle tint/local flags, and wait on branchless events just like command301.
            if (b.eventId && b.mapId === $gameMap.mapId()) Coop.events.sendHold(b.eventId, null);
            let interp = b.interp || ($gameMap && $gameMap._interpreter);
            while (interp && interp._childInterpreter) interp = interp._childInterpreter;
            if (interp && interp._list) {
                cleanupSkippedBattle(interp, interp._index);
                const next = interp._list[interp._index];
                if (!next || [601, 602, 603].indexOf(next.code) < 0) {
                    const pre = preBattleHiddenFlags(interp, interp._index);
                    interp._coopPreHide = pre.hide;
                    interp._coopPreMenuOff = pre.menuOff;
                    interp._coopFightSince = Date.now();
                    interp._coopFightTroop = b.troopId || 0;
                    interp.setWaitMode('coopFight');
                }
            } else {
                restorePreBattleScreen();
            }
        } else if (b.eventId && b.mapId === $gameMap.mapId()) {
            const ev = $gameMap.event(b.eventId);
            if (fled) Coop.events.grantFleeImmunity(b.mapId, b.eventId, 2000);
            Coop.events.sendHold(b.eventId, ev && ev._locked ? 'talk' : null, !!b.won, { troopId: b.troopId, fled });
        }
        Coop.battle = null;
        showTurn('');
        needMapPresence = true;
        if (!(SceneManager._nextScene instanceof Scene_Map)) Coop.reportPresence(true);
    };

    const unsentOwed = [];
    // Results kept on the host for guests who were gone when the fight ended,
    // by fight and name, for half an hour as on the host.
    const handedOff = new Map();
    function keepHandedOff(fight, name, end) {
        const now = Date.now();
        for (const [k, v] of handedOff) if (now - v.at > 30 * 60 * 1000) handedOff.delete(k);
        handedOff.set(fight + '|' + String(name).toLowerCase(), { end, at: now });
    }
    Coop.on('online', function () { for (const owe of unsentOwed.splice(0)) Coop.send(owe); });

    // A guest gone mid-fight (or this player's own line down) keeps their
    // seat: the owner chooses for their characters until they are back.
    Coop.on('leave', function (peer) {
        const b = Coop.battle;
        if (!b || b.role !== 'owner') return;
        b.invited.delete(peer.id);
        const g = b.guests.get(peer.id);
        if (g && !g.away) {
            g.away = Date.now();
            Coop.note(g.name + ' dropped out mid-fight; their seat is kept');
        }
    });
})();
