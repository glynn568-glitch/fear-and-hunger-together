//=============================================================================
// fh-coop: where everyone is. Sends this player's position and draws the
// other players as characters on the map.
//=============================================================================
(function () {
    //--- what state am I in -------------------------------------------------

    Coop.myState = function () {
        const scene = SceneManager._scene;
        if (!scene || !window.$gameMap || !Coop.world.live) return 'title';
        if (Coop.dead || scene instanceof Scene_Gameover) return 'dead';
        // A fight goes on with the window hidden (fixes.js keeps the game running).
        if (scene instanceof Scene_Battle || (window.Scene_CoopSpectate && scene instanceof Scene_CoopSpectate)) return 'battle';
        if (Coop.battle && Coop.battle.role === 'guest') return 'battle';
        // Otherwise a hidden window means nobody is looking; say so, so nobody waits on them.
        if (document.hidden && !navigator.webdriver) return 'away';
        if (scene instanceof Scene_Map) return $gameMap.isEventRunning() ? 'event' : 'map';
        return 'menu';
    };

    // INITIAL_MERCENARY / KNIGHT / DARKPRIEST / OUTLANDER: which protagonist
    // this player started as. The game hides that character's wandering
    // double from the player; here it must be hidden from everyone.
    const STARTED_AS = [661, 662, 663, 664];

    Coop.takenCharacters = function () {
        const taken = [];
        if (!Coop.world.live) return taken;
        for (const peer of Coop.others()) {
            if (peer.st && peer.st !== 'title' && peer.ini) for (const id of peer.ini) if (taken.indexOf(id) < 0) taken.push(id);
        }
        return taken;
    };

    // Only an invisible page whose sole condition is INITIAL_* hides a taken
    // protagonist's wandering double (or its encounter tile). Compound pages
    // that pair another switch with INITIAL_* (e.g. map 143 EV166, map 86 EV4)
    // pick this player's own variant and must not see a partner's switch.
    function isTakenHidePage(page) {
        const c = page && page.conditions;
        if (!c || !c.switch1Valid || c.switch2Valid || c.variableValid || c.selfSwitchValid || c.itemValid || c.actorValid) return false;
        if (STARTED_AS.indexOf(c.switch1Id) < 0) return false;
        return !(page.image && page.image.characterName);
    }

    const _meetsConditions = Game_Event.prototype.meetsConditions;
    Game_Event.prototype.meetsConditions = function (page) {
        const taken = isTakenHidePage(page) ? Coop.takenCharacters() : [];
        if (!taken.length) return _meetsConditions.call(this, page);
        const data = $gameSwitches._data;
        const before = taken.map((id) => data[id]);
        for (const id of taken) data[id] = true;
        try { return _meetsConditions.call(this, page); } finally {
            taken.forEach((id, i) => { data[id] = before[i]; });
        }
    };

    // The companions walking behind this player, as the others should see them.
    function followersNow() {
        const f = $gamePlayer.followers();
        if (!f.isVisible() || $gamePlayer.isTransparent()) return undefined;
        const out = f.visibleFollowers().filter((c) => c.characterName()).map((c) => [c.characterName(), c.characterIndex(), c.x, c.y, c.direction()]);
        return out.length ? out : undefined;
    }

    // The game's helper checks use the actor's own arms and equipment. Only
    // advertise an eligible leader, never the local copy of another player's actor.
    const lastArm = { 1: 37, 3: 249, 4: 253, 5: 257, 6: 262, 9: 386 };
    function canAssist(actor, state) {
        if (!actor || state !== 'map' || !actor.isAlive() || $gameSwitches.value(1210)) return 0;
        const id = actor.actorId();
        return lastArm[id] && !$gameSwitches.value(lastArm[id]) && !actor.isEquipped($dataArmors[54]) ? id : 0;
    }

    function snapshot() {
        const state = Coop.myState();
        if (state === 'title') {
            // "title" is anyone not in the shared world. up: a game is running here all the same (the
            // opening, a save loading, playing alone), which the lobby must not take for idling at the title.
            const scene = SceneManager._scene;
            const up = scene && !(scene instanceof Scene_Title || scene instanceof Scene_Boot || scene instanceof Scene_Load || scene instanceof Scene_Options) ? 1 : 0;
            // alone: refused into a game of its own (another run, or someone has this character). It is not on
            // the way in, so the yard hounds and the lobby's call do not wait on it (11/22 review).
            const alone = Coop.world.otherRun || Coop.world.sameAs ? 1 : 0;
            return Coop.isBot ? { st: 'title', m: 0, up: up, alone: alone, bot: 1 } : { st: 'title', m: 0, up: up, alone: alone };
        }
        const leader = $gameParty.leader();
        const light = Coop.myLight ? Coop.myLight() : { lr: 0, lc: '' };
        return {
            lr: light.lr,
            lc: light.lc,
            st: state,
            m: $gameMap.mapId(),
            ts: $gameMap.tilesetId(), // a door can change it after the move (Ancient city): who follows needs it too
            nt: $gameSwitches.value(798) ? 1 : 0, // Ma'habre by its own doors, not by the Passages: no running out of time there
            x: $gamePlayer.x,
            y: $gamePlayer.y,
            d: $gamePlayer.direction(),
            cn: $gamePlayer.characterName(),
            ci: $gamePlayer.characterIndex(),
            sp: $gamePlayer.realMoveSpeed(),
            tr: $gamePlayer.isTransparent() ? 1 : 0,
            hp: leader ? leader.hp : 0,
            mhp: leader ? leader.mhp : 0,
            an: leader ? leader.name() : '',
            ai: leader ? leader.actorId() : 0,
            pa: Coop.ownMembers ? Coop.ownMembers().map((a) => a.actorId()) : $gameParty._actors.slice(0, 8),
            assist: canAssist(leader, state),
            ini: STARTED_AS.filter((id) => $gameSwitches.value(id)),
            ps: $gameParty.size(),
            br: Coop.battle ? (Coop.battle.role === 'guest' ? 'g' : 'o') : '',
            oe: Coop.battle && Coop.battle.scenery ? 1 : 0, // object troop (iron bars, a door): nothing to fight
            bot: Coop.isBot ? 1 : 0,
            act: Coop.isBot && Coop.botActivity ? String(Coop.botActivity()).slice(0, 40) : undefined,
            fl: followersNow() || 0, // 0, not left out: a field left out keeps its old value on the other side
            pl: Coop.partyLeader || 0, // whose line this player walks in (party.js)
        };
    }

    let lastSent = '';
    let lastTime = 0;
    let lastMapKey = '';
    Coop.reportPresence = function (force) {
        if (!Coop.connected) return;
        const now = Date.now();
        // Don't build a follower list or stringify a frame we cannot send.
        if (!force && now - lastTime < 40) return;
        const snap = snapshot();
        const text = JSON.stringify(snap);
        if (!force && text === lastSent && now - lastTime < 2000) return;
        lastSent = text;
        lastTime = now;
        snap.t = 'p';
        Coop.send(snap);
        // The relay tracks which map each player is on and who can simulate it.
        // A player reading dialogue has their map half-frozen, so only a
        // player walking around is asked to run the map for the others.
        const canOwn = snap.st === 'map';
        const mapKey = snap.m + ':' + canOwn;
        if (mapKey !== lastMapKey) {
            lastMapKey = mapKey;
            Coop.send({ t: 'map', mapId: snap.m, canOwn });
        }
    };

    Coop.on('online', function () { lastSent = ''; lastMapKey = ''; });
    // The frame loop stops in a hidden tab, so this one report is sent by hand.
    document.addEventListener('visibilitychange', function () { Coop.reportPresence(true); });
    Coop.on('join', function () { lastSent = ''; });

    const _updateMain = SceneManager.updateMain;
    SceneManager.updateMain = function () {
        _updateMain.call(this);
        Coop.reportPresence(false);
    };

    //--- the other players as map characters --------------------------------

    function Game_CoopAvatar() {
        this.initialize.apply(this, arguments);
    }
    Game_CoopAvatar.prototype = Object.create(Game_Character.prototype);
    Game_CoopAvatar.prototype.constructor = Game_CoopAvatar;
    window.Game_CoopAvatar = Game_CoopAvatar;

    Game_CoopAvatar.prototype.initialize = function (peerId) {
        Game_Character.prototype.initialize.call(this);
        this._peerId = peerId;
        this._placed = false;
        this._mapId = 0;
        this._steps = []; // tiles they have stepped onto, still to be walked here
        this._walking = false;
    };

    // A partner's steps are walked here a moment after they arrive, one after
    // another. Their position comes once per step; on a shaky line (Wi-Fi, the
    // tunnel) the next one is often a little late, and their character stopped
    // between tiles until it came: the stutter he saw (10/21). With a step
    // always in hand they walk without a break. Behind by more than two steps
    // (a burst after a long stall), they walk faster until caught up.
    const WALK_DELAY = 200; // ms
    const CATCH_UP = 1.5; // speed while more than two steps behind
    const WALK_TAIL = 6; // frames at 60 Hz
    Game_CoopAvatar.prototype.update = function () {
        const q = this._steps;
        if (!this.isMoving()) {
            if (q.length && (this._walking || q[0].at <= Date.now())) {
                const s = q.shift();
                this.setDirection(s.d);
                this._x = s.x;
                this._y = s.y;
                this._walking = true;
            // A brief underrun isn't a new walk. Don't charge the initial
            // 200 ms again when the next step is only a few frames late.
            } else if (!q.length && this._stopCount >= WALK_TAIL) this._walking = false;
        }
        Game_Character.prototype.update.call(this);
    };
    Game_CoopAvatar.prototype.distancePerFrame = function () {
        const d = Game_Character.prototype.distancePerFrame.call(this);
        if (this._steps.length > 2) return d * CATCH_UP;
        // Only ease the end of the last known step. This gives a late
        // packet a few extra frames without ever guessing the next tile.
        if (this._walking && !this._steps.length) {
            const left = Math.max(Math.abs(this._x - this._realX), Math.abs(this._y - this._realY));
            if (left < WALK_TAIL * d) return Math.max(d * 0.375, left / WALK_TAIL);
        }
        return d;
    };

    Game_CoopAvatar.prototype.peer = function () {
        return Coop.peers.get(this._peerId);
    };

    Game_CoopAvatar.prototype.sync = function (p) {
        if (this.characterName() !== p.cn || this.characterIndex() !== p.ci) this.setImage(p.cn || '', p.ci || 0);
        this.setMoveSpeed(p.sp || 4);
        this.setTransparent(!!p.tr);
        // Measured from the last tile they were known on, not from where their
        // character has walked to here (it is a moment behind).
        const last = this._steps.length ? this._steps[this._steps.length - 1] : { x: this._x, y: this._y };
        const far = Math.abs(p.x - last.x) + Math.abs(p.y - last.y) > 2 || this._steps.length > 4;
        if (!this._placed || this._mapId !== p.m || far) {
            this._steps.length = 0;
            this._walking = false;
            this.locate(p.x, p.y);
            this.setDirection(p.d || 2);
            this._placed = true;
            this._mapId = p.m;
        } else if (p.x !== last.x || p.y !== last.y) {
            this._steps.push({ x: p.x, y: p.y, d: p.d || 2, at: Date.now() + WALK_DELAY });
        } else if (this._steps.length) {
            last.d = p.d || 2;
        } else {
            this.setDirection(p.d || 2);
        }
        // Whoever walks behind them: placed the same way, a step behind.
        const fl = Array.isArray(p.fl) ? p.fl : [];
        this._trail = this._trail || [];
        this._trail.length = Math.min(this._trail.length, fl.length);
        fl.forEach((row, i) => {
            const t = this._trail[i] || (this._trail[i] = new Game_CoopAvatar(this._peerId));
            t.sync({ cn: row[0], ci: row[1], x: row[2], y: row[3], d: row[4], m: p.m, sp: p.sp, tr: p.tr });
        });
    };

    Game_CoopAvatar.prototype.trail = function () { return this._trail || []; };

    // Avatars never block and are never blocked; each player's own machine
    // decides where that player can walk.
    Game_CoopAvatar.prototype.isCollidedWithCharacters = function () { return false; };
    Game_CoopAvatar.prototype.isMapPassable = function () { return true; };

    Coop.avatars = new Map();

    Coop.avatarFor = function (id) {
        let a = Coop.avatars.get(id);
        if (!a) { a = new Game_CoopAvatar(id); Coop.avatars.set(id, a); }
        return a;
    };

    // Players standing on the map this machine is showing.
    // Asked many times a frame (once per map event), so the answer is kept
    // for the frame.
    let hereFrame = -1;
    let hereList = [];
    Coop.peersHere = function () {
        if (!window.$gameMap || !Coop.world.live) return [];
        if (hereFrame === Graphics.frameCount) return hereList;
        const mapId = $gameMap.mapId();
        hereList = Coop.others().filter((p) => p.m === mapId && p.st && p.st !== 'title' && p.st !== 'dead');
        hereFrame = Graphics.frameCount;
        return hereList;
    };
    function forgetHere() { hereFrame = -1; }

    Coop.on('p', function (msg) {
        const peer = Coop.peers.get(msg.from);
        if (!peer) return;
        const wasMap = peer.m;
        const was = { m: peer.m, x: peer.x, y: peer.y };
        const wasTaken = String(peer.ini) + peer.st;
        Object.assign(peer, msg);
        forgetHere();
        const late = lateTileset;
        if (late && late.id === msg.from && Date.now() < late.until && window.$gameMap && peer.m === late.m && $gameMap.mapId() === late.m
            && !$gamePlayer.isTransferring() && peer.ts && $gameMap.tilesetId() !== peer.ts) $gameMap.changeTileset(peer.ts);
        if (wasTaken !== String(peer.ini) + peer.st && window.$gameMap && Coop.world.live) {
            $gameMap.requestRefresh();
            if (msg.ini && msg.ini.length && $gameSwitches && msg.ini.some((id) => $gameSwitches.value(id)) && !peer._sameWarned) {
                peer._sameWarned = true;
                if (Coop.toast) Coop.toast(peer.name + ' is playing the same character as you. Fighting side by side needs two different characters.', 9000);
            }
        }
        peer._moved = true;
        if (msg.st === 'title') peer.m = 0;
        if (wasMap !== peer.m) {
            offerFollow(peer, was);
            Coop.emit('peermap', peer);
        }
    });

    Coop.on('leave', function (peer) {
        Coop.avatars.delete(peer.id);
        forgetHere();
        if (window.$gameMap && Coop.world.live) $gameMap.requestRefresh();
    });
    Coop.on('entered', function () {
        forgetHere();
        Coop.reportPresence(true);
    });

    //--- following a partner who just left ----------------------------------
    // Nobody is dragged anywhere: a trap, a hole in the floor or a teleport
    // takes only the player who stepped on it. But when a partner standing
    // close by vanishes to another map, the one left behind is offered a way
    // after them for a few seconds.

    const FOLLOW_RANGE = 8; // tiles
    const FOLLOW_FOR = 9000; // ms the offer stands
    let followOffer = null; // { id, until }

    const followBox = document.createElement('div');
    followBox.id = 'coop-follow';
    followBox.style.cssText = 'position:fixed;left:50%;bottom:16%;transform:translateX(-50%);z-index:57;pointer-events:none;display:none;'
        + 'font:17px Georgia,"Times New Roman",serif;padding:6px 16px;border:1px solid #b08a3c;background:rgba(14,9,8,0.85);color:#f2d28a;white-space:nowrap;';
    const promptBox = document.createElement('div');
    promptBox.id = 'coop-prompt';
    (document.body ? Promise.resolve() : new Promise((r) => window.addEventListener('DOMContentLoaded', r))).then(() => {
        document.body.appendChild(followBox);
        document.body.appendChild(promptBox);
    });

    function freeToFollow() {
        const scene = SceneManager._scene;
        return Coop.world.live && !Coop.dead && !Coop.battle && scene instanceof Scene_Map && scene.isActive() && !SceneManager.isSceneChanging()
            && !$gamePlayer.isTransferring() && !$gameSwitches.value(1210) && $gameMap.mapId() !== 86 && !$gamePlayer.isTransparent() && !$gameMap.isEventRunning() && !$gameMessage.isBusy();
    }

    function followTarget() {
        if (!followOffer || Date.now() > followOffer.until) return null;
        const peer = Coop.peers.get(followOffer.id);
        if (!peer || !peer.m || peer.m === 86 || peer.m === $gameMap.mapId() || (peer.st !== 'map' && peer.st !== 'event')) return null;
        return peer;
    }

    function offerFollow(peer, was) {
        if (!window.$gameMap || !Coop.world.live || Coop.dead) return;
        // Gone on again from this map: any old offer after them was for an earlier
        // way out. (Moving on from somewhere else, a door into a door, it still stands.)
        if (followOffer && followOffer.id === peer.id && was.m === $gameMap.mapId()) followOffer = null;
        if (was.m !== $gameMap.mapId() || !peer.m || peer.m === was.m) return;
        if (Math.abs(was.x - $gamePlayer.x) + Math.abs(was.y - $gamePlayer.y) > FOLLOW_RANGE) return;
        followOffer = { id: peer.id, until: Date.now() + FOLLOW_FOR };
    }

    // To where another player stands, with the tileset they have there: a door can change it after its
    // transfer (Ancient city 114 -> 111 sets 30, the map's own is 28), and arriving any other way skips that.
    let arriveTileset = null;
    // The door changes it just after its move, so the partner's word on it can come a moment after
    // the follow: for a few seconds after arriving, their next word on it counts too.
    let lateTileset = null;
    // The Passages of Ma'habre keep where their reader goes back to (variables 102-104), and maps 26 and
    // 164 send anyone on them back there when their time runs out. Whoever came along without reading
    // them had nowhere: "map 0", a black screen for good. Their way back is where they came from.
    const TIMED_VISIT = [26, 164];
    function keepWayBack(toMap) {
        if (TIMED_VISIT.includes($gameMap.mapId()) || !$gameMap.mapId() || !TIMED_VISIT.includes(toMap)) return;
        $gameVariables.setValue(102, $gameMap.mapId());
        $gameVariables.setValue(103, $gamePlayer.x);
        $gameVariables.setValue(104, $gamePlayer.y);
        $gameVariables.setValue(101, 0);
    }
    Coop.transferTo = function (peer, d) {
        keepWayBack(peer.m);
        if (TIMED_VISIT.includes(peer.m) && peer.nt !== undefined) $gameSwitches.setValue(798, !!peer.nt);
        $gamePlayer.reserveTransfer(peer.m, peer.x, peer.y, d || peer.d || 2, 0);
        arriveTileset = { id: peer.id, m: peer.m, ts: peer.ts };
        lateTileset = null;
    };
    // A way back that was never kept (a save from before this, a walk onto those maps): to a partner if
    // there is one, else nowhere. Never to a map that does not exist.
    const _reserveNowhere = Game_Player.prototype.reserveTransfer;
    Game_Player.prototype.reserveTransfer = function (mapId) {
        if (mapId > 0) return _reserveNowhere.apply(this, arguments);
        // Not onto the ending map: that is reached with its ending (death.js), never by standing on it.
        const peer = Coop.world.live && Coop.others().find((p) => p.m > 0 && p.m !== 86 && !TIMED_VISIT.includes(p.m) && ['map', 'event', 'menu', 'battle'].includes(p.st));
        Coop.note('a transfer to map ' + mapId + (peer ? ': going to ' + peer.name + ' instead' : ': stayed'));
        if (peer) _reserveNowhere.call(this, peer.m, peer.x, peer.y, 2, 0);
    };
    const _performTransfer = Game_Player.prototype.performTransfer;
    Game_Player.prototype.performTransfer = function () {
        const t = this.isTransferring() ? arriveTileset : null;
        if (this.isTransferring()) arriveTileset = null;
        _performTransfer.apply(this, arguments);
        if (!t) return;
        // Their latest word: it can come in while this map loads.
        const peer = Coop.peers.get(t.id);
        const ts = (peer && peer.m === t.m && peer.ts) || t.ts;
        if (ts && $gameMap.mapId() === t.m && $gameMap.tilesetId() !== ts) $gameMap.changeTileset(ts);
        lateTileset = { id: t.id, m: t.m, until: Date.now() + 5000 };
    };

    Coop.follow = function () {
        const peer = followTarget();
        if (!peer || !freeToFollow()) return false;
        followOffer = null;
        Coop.transferTo(peer);
        if (Coop.toast) Coop.toast('You go after ' + peer.name + '.', 2500);
        return true;
    };

    setInterval(function () {
        const peer = window.$gameMap && Coop.world.live ? followTarget() : null;
        let followShown = false;
        if (!peer) {
            followOffer = followOffer && Date.now() <= followOffer.until && Coop.peers.has(followOffer.id) ? followOffer : null;
            followBox.style.display = 'none';
        } else {
            const scale = Coop.uiScale(1, 2.4, 0.75);
            followBox.style.fontSize = Math.round(17 * scale) + 'px';
            followBox.textContent = peer.name + ' has gone on. Press ' + Coop.keyName('F') + ' to follow (' + Math.ceil((followOffer.until - Date.now()) / 1000) + ')';
            followShown = freeToFollow();
            followBox.style.display = followShown ? '' : 'none';
        }
        const near = !followShown && !Coop.battle && (!Coop.viewer || !Coop.viewer.active)
            && window.$dataMap && window.$gameMap && $gameMap.mapId() > 0 && window.$gamePlayer
            && Coop.world.live && Coop.peerInReach
            && SceneManager._scene instanceof Scene_Map && SceneManager._scene.isActive()
            && !SceneManager.isSceneChanging() && !$gameMap.isEventRunning() && !$gameMessage.isBusy()
            ? Coop.peerInReach() : null;
        if (near) {
            const scale = Coop.uiScale(1, 2.4, 0.75);
            const actKey = Coop.keyName('Enter');
            promptBox.style.fontSize = Math.round(15 * scale) + 'px';
            promptBox.textContent = near.st === 'battle'
                ? 'Press ' + actKey + ' to join ' + near.name + '\'s fight'
                : near.bot
                    ? near.name + ' \u00b7 ' + actKey + ' Act \u00b7 ' + Coop.keyName('Y') + ' Talk'
                    : near.name + ' \u00b7 ' + actKey + ' Trade / Heal / Party';
            promptBox.style.display = 'block';
        } else {
            promptBox.style.display = 'none';
        }
    }, 200);

    document.addEventListener('keydown', function (e) {
        if (e.code !== 'KeyF' || e.repeat || e.ctrlKey || e.altKey || e.metaKey) return;
        if (e.target && /^(INPUT|TEXTAREA)$/.test(e.target.tagName)) return;
        if (followTarget()) Coop.follow();
    });

    // The server turned a friend away for a different game or a different Together (11/22). The host's page says so.
    Coop.on('turned', function (msg) {
        const text = String(msg.text || '').slice(0, 300);
        if (!text) return;
        if (Coop.toast) Coop.toast(text, 12000);
        Coop.note(text);
    });

    // Say which kind of world this player has walked into: a save from
    // character creation carries no world of its own, so it joins whatever
    // run is under way.
    Coop.on('entered', function (msg) {
        if (!Coop.toast) return;
        if (Coop.world._resumeNote) {
            Coop.toast(Coop.world._resumeNote, 7000);
            Coop.world._resumeNote = '';
            return;
        }
        if (msg.mode === 'again') return; // a reconnect, not an arrival
        const names = Coop.others().filter((p) => p.st && p.st !== 'title').map((p) => p.name);
        const when = Coop.world.when;
        if (msg.founded && msg.newer) {
            const slot = Coop.world.slotsOf(msg.runId)[msg.newer];
            Coop.toast('The world is as it was at the save of ' + when(msg.stamp) + '.\nThis run was saved again after that, on ' + when(msg.newer)
                + (slot ? ' (your slot ' + slot + '). If that is the one you meant, go back to the title and load it now, before anyone joins you.'
                    : ', and you have no save from then. If a partner played on without you, let them load first.'), 16000);
        } else if (msg.founded && msg.stamp) Coop.toast('The world is as it was at the save of ' + when(msg.stamp) + '.', 5000);
        else if (msg.founded) Coop.toast('A new world begins.', 3500);
        else if (msg.behind) Coop.toast(msg.by + ' has carried this run on from a later save than any of yours (' + when(msg.stamp) + ').\nYou join as you were when you last saved; what happened since has happened.', 12000);
        else if (names.length) Coop.toast('Joined ' + names.join(' and ') + '.', 3000);
    });

    const _mapUpdate = Game_Map.prototype.update;
    Game_Map.prototype.update = function (sceneActive) {
        _mapUpdate.call(this, sceneActive);
        for (const peer of Coop.peersHere()) {
            const avatar = Coop.avatarFor(peer.id);
            if (peer._moved) { avatar.sync(peer); peer._moved = false; }
            avatar.update();
            for (const t of avatar.trail()) t.update();
        }
    };

    //--- drawing ------------------------------------------------------------

    function makeLabel(text) {
        const bitmap = new Bitmap(160, 22);
        bitmap.fontSize = 14;
        bitmap.outlineWidth = 3;
        bitmap.outlineColor = 'rgba(0, 0, 0, 0.9)';
        bitmap.textColor = '#d8c9a8';
        bitmap.drawText(text, 0, 0, 160, 22, 'center');
        const sprite = new Sprite(bitmap);
        sprite.anchor.x = 0.5;
        sprite.anchor.y = 1;
        return sprite;
    }

    const _createCharacters = Spriteset_Map.prototype.createCharacters;
    Spriteset_Map.prototype.createCharacters = function () {
        _createCharacters.call(this);
        this._coopSprites = new Map(); // peer id -> { sprite, label, text }
    };

    Spriteset_Map.prototype.updateCoopAvatars = function () {
        const here = new Map(Coop.peersHere().map((p) => [p.id, p]));
        for (const [id, entry] of this._coopSprites) {
            if (!here.has(id)) {
                this._tilemap.removeChild(entry.sprite);
                this._coopSprites.delete(id);
            }
        }
        this.updateCoopTrails(here);
        for (const [id, peer] of here) {
            let entry = this._coopSprites.get(id);
            if (!entry) {
                const sprite = new Sprite_Character(Coop.avatarFor(id));
                this._tilemap.addChild(sprite);
                entry = { sprite, label: null, text: '' };
                this._coopSprites.set(id, entry);
            }
            const text = peer.name + (peer.st === 'battle' ? ' (fighting)' : '');
            if (entry.text !== text) {
                if (entry.label) entry.sprite.removeChild(entry.label);
                entry.label = makeLabel(text);
                entry.sprite.addChild(entry.label);
                entry.text = text;
            }
            entry.label.y = -(entry.sprite.bitmap ? entry.sprite.patternHeight() || 48 : 48) - 2;
            entry.label.visible = !Coop.avatarFor(id).isTransparent();
        }
    };

    // Sprites for the companions behind each other player, added and dropped as they come and go.
    Spriteset_Map.prototype.updateCoopTrails = function (here) {
        this._coopTrail = this._coopTrail || new Map(); // character -> sprite
        const want = new Set();
        for (const id of here.keys()) for (const t of Coop.avatarFor(id).trail()) want.add(t);
        for (const [t, sprite] of this._coopTrail) {
            if (!want.has(t)) { this._tilemap.removeChild(sprite); this._coopTrail.delete(t); }
        }
        for (const t of want) {
            if (this._coopTrail.has(t)) continue;
            const sprite = new Sprite_Character(t);
            this._tilemap.addChild(sprite);
            this._coopTrail.set(t, sprite);
        }
    };

    const _spritesetUpdate = Spriteset_Map.prototype.update;
    Spriteset_Map.prototype.update = function () {
        _spritesetUpdate.call(this);
        if (this._coopSprites) this.updateCoopAvatars();
    };

    //--- helpers used by other modules --------------------------------------

    // The other player standing on, or directly in front of, this player.
    Coop.peerInReach = function () {
        if (!window.$dataMap || !window.$gameMap || !$gameMap.mapId() || !window.$gamePlayer) return null;
        if ($gameMap.mapId() === 86 || $gamePlayer.isTransparent()) return null;
        const x = $gamePlayer.x, y = $gamePlayer.y, d = $gamePlayer.direction();
        const fx = $gameMap.roundXWithDirection(x, d), fy = $gameMap.roundYWithDirection(y, d);
        return Coop.peersHere().find((p) => !p.tr && ((p.x === x && p.y === y) || (p.x === fx && p.y === fy))) || null;
    };

    Coop.distanceTo = function (peer) {
        return Math.abs(peer.x - $gamePlayer.x) + Math.abs(peer.y - $gamePlayer.y);
    };
})();
