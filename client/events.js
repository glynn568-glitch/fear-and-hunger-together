//=============================================================================
// fh-coop: wandering events (enemies, NPCs). One player on each map lets them
// roam; everyone else shows them where that player says they are.
//=============================================================================
(function () {
    const Ev = Coop.events = {
        owners: {}, // mapId -> player id simulating that map
        holds: new Map(), // 'mapId:eventId' -> { by, k: 'talk' | 'battle', won, tr, e }
        beaten: new Map(), // 'mapId:eventId' -> when someone else last won a fight with it
        beatenTroops: new Map(), // 'mapId:troopId' -> { at, e } for multi-tile boss clusters
        stunUntil: new Map(), // 'mapId:eventId' -> ms enemy stays stunned on map owner after peer fled
        fleeImmunity: new Map(), // 'mapId:eventId' -> ms local player cannot be immediately re-caught after fleeing
        _known: new Map(), // eventId -> 'x,y,d' last sent or received on this map
        _mapId: 0,
        _touch: new Set(), // puppet events that moved and may have reached the player
        _ownerHasBump: false, // map owner sends explicit evbump on genuine bumps (0.2.7+)
        _swapped: false,
        _swappedTarget: null,
        _bumpSent: new Map(), // 'peerId:eventId' -> ms throttle for evbump
        _postWin: null, // { owner, mapId, grace, until, sawEnd }
    };

    let sharedFrame = -1, sharedVal = false;
    let ownerFrame = -1, ownerVal = true;
    function invalidateFrameCache() { sharedFrame = -1; ownerFrame = -1; }

    Coop.on('owner', function (msg) {
        const prev = Ev.owners[msg.mapId];
        Ev.owners[msg.mapId] = msg.id;
        invalidateFrameCache();
        if (window.$gameMap && msg.mapId === $gameMap.mapId() && prev !== msg.id) Ev._ownerHasBump = false;
    });
    for (const evName of ['p', 'leave', 'to:files', 'entered', 'offline']) Coop.on(evName, invalidateFrameCache);

    Ev.sharedMap = function () {
        // A partner whose copy of this map differs has other events on it: not shared with them.
        if (window.Graphics && sharedFrame === Graphics.frameCount) return sharedVal;
        const peers = Coop.world.live ? Coop.peersHere() : null;
        const mapId = peers && peers.length ? $gameMap.mapId() : 0;
        const val = !!(mapId && !peers.some((p) => Coop.mapDiffersWith(p, mapId)));
        if (window.Graphics) { sharedFrame = Graphics.frameCount; sharedVal = val; }
        return val;
    };

    // True when this machine decides where the map's events wander.
    Ev.amOwner = function () {
        if (window.Graphics && ownerFrame === Graphics.frameCount) return ownerVal;
        let val = true;
        if (Ev.sharedMap()) {
            const owner = Ev.owners[$gameMap.mapId()];
            val = !owner || owner === Coop.id || !Coop.peers.has(owner);
        }
        if (window.Graphics) { ownerFrame = Graphics.frameCount; ownerVal = val; }
        return val;
    };

    // A fight whose player's line dropped goes on on their machine: its
    // enemy stays where it is until they are back out of the fight, or five
    // minutes have passed without them (they are not coming back to it).
    const HOLD_GRACE = 300000;
    // How long an enemy just beaten in someone else's fight cannot be started here.
    const BEATEN_GUARD = 8000;

    // The player behind a hold, here now (back under a new id, too), or null.
    function holderOf(hold) {
        const peer = Coop.peers.get(hold.by);
        if (peer) return peer;
        if (!hold.gone || !hold.name) return null;
        for (const p of Coop.peers.values()) if (p.name.toLowerCase() === hold.name.toLowerCase()) return p;
        return null;
    }

    Ev.holdOf = function (eventId) {
        if (!Ev.holds.size) return null;
        const key = $gameMap.mapId() + ':' + eventId;
        const hold = Ev.holds.get(key);
        if (!hold || !hold.gone) return hold || null;
        const back = holderOf(hold);
        if ((back && ['map', 'event', 'dead'].indexOf(back.st) >= 0) || Date.now() - hold.gone > HOLD_GRACE) {
            Ev.holds.delete(key);
            return null;
        }
        return hold;
    };

    // When someone else last won a fight with this event here (0: never).
    Ev.beatenAt = function (eventId) {
        return Ev.beaten.get($gameMap.mapId() + ':' + eventId) || 0;
    };
    Ev.markBeaten = function (mapId, eventId, troopId) {
        const now = Date.now();
        Ev.beaten.set(mapId + ':' + eventId, now);
        if (troopId > 0) Ev.beatenTroops.set(mapId + ':' + troopId, { at: now, e: eventId });
    };

    // Multi-tile boss/encounter trigger clusters (e.g. Map 160 EV286/486/504/505,
    // Map 146 EV327/329..332, Map 136 EV6/18/19): stationary triggers within 12 tiles
    // launching the same non-object troop that either share a world switch write or
    // do not track independent self-switches.
    function enemyFights(e) {
        if (!e) return false;
        if (e.actions && e.actions.length) return true;
        return !(e.traits || []).some((t) => t.code === 11 && t.dataId === 5 && t.value === 0);
    }
    function troopHasFoe(id) {
        const troop = window.$dataTroops && $dataTroops[id];
        if (!troop || !troop.members || !troop.members.length) return false;
        return troop.members.some((m) => m && window.$dataEnemies && enemyFights($dataEnemies[m.enemyId]));
    }
    Ev.troopHasFoe = troopHasFoe;

    let pageInfoMemo = new WeakMap();
    for (const evName of ['census', 'demote', 'rules']) Coop.on(evName, function () { pageInfoMemo = new WeakMap(); });
    function pageBattleMeta(page) {
        if (!page || !Array.isArray(page.list)) return null;
        if (pageInfoMemo.has(page)) return pageInfoMemo.get(page);
        const tids = [];
        const sharedWrites = [];
        const sharedReads = [];
        let writesSs = false;
        const cond = page.conditions || {};
        if (Coop.world && Coop.world.isShared) {
            if (cond.switch1Valid && Coop.world.isShared('sw', cond.switch1Id)) sharedReads.push(cond.switch1Id);
            if (cond.switch2Valid && Coop.world.isShared('sw', cond.switch2Id) && sharedReads.indexOf(cond.switch2Id) < 0) sharedReads.push(cond.switch2Id);
        }
        for (const c of page.list) {
            if (!c) continue;
            if (c.code === 301 && c.parameters[0] === 0 && c.parameters[1] > 0 && tids.indexOf(c.parameters[1]) < 0) tids.push(c.parameters[1]);
            else if (c.code === 121 && c.parameters[2] === 0 && Coop.world && Coop.world.isShared) {
                for (let id = c.parameters[0]; id <= c.parameters[1]; id++) {
                    if (Coop.world.isShared('sw', id) && sharedWrites.indexOf(id) < 0) sharedWrites.push(id);
                }
            } else if (c.code === 111 && c.parameters[0] === 0 && Coop.world && Coop.world.isShared
                && Coop.world.isShared('sw', c.parameters[1]) && sharedReads.indexOf(c.parameters[1]) < 0) {
                sharedReads.push(c.parameters[1]);
            } else if (c.code === 123 && c.parameters[1] === 0) writesSs = true;
        }
        const condKey = [cond.switch1Valid ? cond.switch1Id : 0, cond.switch2Valid ? cond.switch2Id : 0,
            cond.variableValid ? cond.variableId + '=' + cond.variableValue : ''].join(',');
        const img = (page.image && page.image.characterName) || '';
        const meta = { move: page.moveType, trig: page.trigger, img, condKey, tids, sharedWrites, sharedReads, writesSs };
        pageInfoMemo.set(page, meta);
        return meta;
    }

    function eventSharedReads(evData) {
        const reads = new Set();
        for (const p of (evData && evData.pages) || []) {
            const m = pageBattleMeta(p);
            if (m) for (const id of m.sharedReads) reads.add(id);
        }
        return reads;
    }

    function battlePagesFor(id, evData, troopId) {
        const live = window.$gameMap && $gameMap.event ? $gameMap.event(id) : null;
        const active = live && live.page ? pageBattleMeta(live.page()) : null;
        if (active && active.tids.indexOf(troopId) >= 0) return active.move === 0 ? [active] : [];
        return (evData.pages || []).map(pageBattleMeta).filter((m) => m && m.move === 0 && m.tids.indexOf(troopId) >= 0);
    }

    Ev.sameCluster = function (idA, idB, troopId) {
        if (!idA || !idB) return false;
        if (idA === idB) return true;
        if (!(troopId > 0) || !troopHasFoe(troopId) || !window.$dataMap || !Array.isArray($dataMap.events)) return false;
        const a = $dataMap.events[idA], b = $dataMap.events[idB];
        if (!a || !b) return false;
        if (Math.abs(a.x - b.x) + Math.abs(a.y - b.y) > 12) return false;
        const pa = battlePagesFor(idA, a, troopId);
        const pb = battlePagesFor(idB, b, troopId);
        if (!pa.length || !pb.length) return false;
        const ra = eventSharedReads(a), rb = eventSharedReads(b);
        for (const ma of pa) {
            for (const mb of pb) {
                const overlap = ma.sharedWrites.filter((sw) => mb.sharedWrites.indexOf(sw) >= 0);
                if (overlap.length) {
                    const aOnlyRead = ma.sharedWrites.some((sw) => mb.sharedWrites.indexOf(sw) < 0 && ra.has(sw));
                    const bOnlyRead = mb.sharedWrites.some((sw) => ma.sharedWrites.indexOf(sw) < 0 && rb.has(sw));
                    const sharedRead = overlap.some((sw) => ra.has(sw) && rb.has(sw));
                    if (sharedRead && !(aOnlyRead && bOnlyRead)) return true;
                    if (!aOnlyRead && !bOnlyRead && ma.sharedWrites.length === mb.sharedWrites.length && overlap.length === ma.sharedWrites.length) return true;
                }
                if (!ma.sharedWrites.length && !mb.sharedWrites.length && !ma.writesSs && !mb.writesSs
                    && !ma.img && !mb.img && ma.trig === mb.trig && ma.condKey === mb.condKey) return true;
            }
        }
        return false;
    };

    Ev.battleHoldFor = function (eventId, troopId) {
        const direct = eventId ? Ev.holdOf(eventId) : null;
        if (direct && direct.k === 'battle') return direct;
        if (!eventId || !window.$gameMap) return null;
        const prefix = $gameMap.mapId() + ':';
        for (const [key, raw] of Ev.holds) {
            if (!key.startsWith(prefix) || raw.k !== 'battle') continue;
            const otherId = raw.e || Number(key.slice(prefix.length));
            const hold = Ev.holdOf(otherId);
            const tr = (hold && hold.tr) || troopId || 0;
            if (hold && hold.k === 'battle' && tr > 0 && Ev.sameCluster(eventId, otherId, tr)) return hold;
        }
        return null;
    };

    Ev.beatenFor = function (eventId, troopId) {
        const direct = eventId ? Ev.beatenAt(eventId) : 0;
        if (direct) return direct;
        if (!eventId || !window.$gameMap) return 0;
        const prefix = $gameMap.mapId() + ':';
        if (troopId > 0) {
            const rec = Ev.beatenTroops.get(prefix + troopId);
            if (rec && Ev.sameCluster(eventId, rec.e, troopId)) return rec.at;
        }
        for (const [key, rec] of Ev.beatenTroops) {
            if (!key.startsWith(prefix)) continue;
            const tr = Number(key.slice(prefix.length));
            if (tr > 0 && Ev.sameCluster(eventId, rec.e, tr)) return rec.at;
        }
        return 0;
    };

    // Post-flee stun (owner pauses enemy after peer flees) and brief local flee immunity.
    Ev.isStunned = function (eventId) {
        if (!Ev.stunUntil.size) return false;
        const key = $gameMap.mapId() + ':' + eventId;
        const until = Ev.stunUntil.get(key);
        if (!until) return false;
        if (Date.now() < until) return true;
        Ev.stunUntil.delete(key);
        return false;
    };
    Ev.isFleeImmune = function (eventId) {
        if (!Ev.fleeImmunity.size) return false;
        const key = $gameMap.mapId() + ':' + eventId;
        const until = Ev.fleeImmunity.get(key);
        if (!until) return false;
        if (Date.now() < until) return true;
        Ev.fleeImmunity.delete(key);
        return false;
    };
    Ev.grantFleeImmunity = function (mapId, eventId, ms) {
        if (!mapId || !eventId) return;
        Ev.fleeImmunity.set(mapId + ':' + eventId, Date.now() + (ms || 2000));
    };

    // Protect a battle guest on the map while the fight owner's post-win cutscene /
    // ending transfer is running (e.g. Map 160 EV140 blight_incoming during EV505 ending).
    Ev.setPostWinGuard = function (ownerId, mapId) {
        if (!ownerId || !mapId) return;
        const now = Date.now();
        Ev._postWin = { owner: ownerId, mapId, grace: now + 2500, until: now + 20000, sawEnd: 0 };
    };
    Ev.clearPostWinGuard = function () { Ev._postWin = null; };
    Ev.postWinProtected = function () {
        const g = Ev._postWin;
        if (!g || !Coop.world.live || !window.$gameMap) return false;
        const now = Date.now();
        if ($gameMap.mapId() !== g.mapId || now > g.until) { Ev._postWin = null; return false; }
        const peer = Coop.peers.get(g.owner);
        if (peer && peer.m === 86) {
            if (!g.sawEnd) g.sawEnd = now;
            if (now - g.sawEnd < 3000) return true;
            Ev._postWin = null;
            return false;
        }
        if (now < g.grace) return true;
        const prefix = g.mapId + ':';
        for (const [key, hold] of Ev.holds) {
            if (key.startsWith(prefix) && hold.by === g.owner && hold.k === 'talk' && hold.won) return true;
        }
        if (peer && peer.m === g.mapId && peer.st === 'event') return true;
        Ev._postWin = null;
        return false;
    };

    //--- who the event goes after -------------------------------------------

    function eligible(peer) {
        return peer.st === 'map' || peer.st === 'event';
    }

    // The nearest other player if they are closer than the local one.
    function remoteTarget(ev) {
        let best = null;
        let bestDist = Math.abs(ev.x - $gamePlayer.x) + Math.abs(ev.y - $gamePlayer.y);
        for (const peer of Coop.peersHere()) {
            if (!eligible(peer)) continue;
            const d = Math.abs(ev.x - peer.x) + Math.abs(ev.y - peer.y);
            if (d < bestDist) { best = peer; bestDist = d; }
        }
        return best;
    }

    // Run fn with the player's tile swapped for the target's, so the chase
    // plugin and the engine's "toward player" moves aim at them instead.
    function aimedAt(peer, fn) {
        const px = $gamePlayer._x, py = $gamePlayer._y;
        $gamePlayer._x = peer.x;
        $gamePlayer._y = peer.y;
        Ev._swapped = true;
        Ev._swappedTarget = peer;
        try { return fn(); } finally {
            $gamePlayer._x = px;
            $gamePlayer._y = py;
            Ev._swapped = false;
            Ev._swappedTarget = null;
        }
    }

    // Whether ev can legitimately reach tile (x, y) in direction d (same tile or
    // directly in front with unobstructed map passability — never through walls/bars).
    function canReachTile(ev, x, y, d) {
        if (ev.x === x && ev.y === y) return true;
        if (!ev.isNormalPriority()) return false;
        const dir = d || ev.direction();
        const fx = $gameMap.roundXWithDirection(ev.x, dir);
        const fy = $gameMap.roundYWithDirection(ev.y, dir);
        if (fx !== x || fy !== y) return false;
        return ev.isThrough() || ev.isMapPassable(ev.x, ev.y, dir);
    }
    Ev.canReachTile = canReachTile;

    const _checkEventTriggerTouch = Game_Event.prototype.checkEventTriggerTouch;
    const _updateSelfMovement = Game_Event.prototype.updateSelfMovement;
    Game_Event.prototype.updateSelfMovement = function () {
        if (!Coop.world.live) return _updateSelfMovement.call(this);
        if (Ev.holdOf(this._eventId) || Ev.isStunned(this._eventId)) return;
        if (!Ev.amOwner()) return;
        const target = Ev.sharedMap() ? remoteTarget(this) : null;
        if (!target) { _updateSelfMovement.call(this); return; }
        // The game stops every event while its player is in a scene or reading
        // (YEP_StopMapMovement). Here the map goes on for the others, so only what is
        // nearest to that player stands still (field 11/11: talking to someone, he was
        // walked up to and surrounded; arriving by the lift, caught before he stood).
        if (target.st === 'event') return;
        aimedAt(target, () => _updateSelfMovement.call(this));
        // On its way to them it may have walked into this player instead.
        if (this._trigger === 2 && !this.isMoving() && !Ev.isFleeImmune(this._eventId) && !Ev.postWinProtected()) {
            const onSame = $gamePlayer.pos(this.x, this.y);
            const onFront = !this.isMovementSucceeded() && canReachTile(this, $gamePlayer.x, $gamePlayer.y, this.direction());
            if (onSame || onFront) _checkEventTriggerTouch.call(this, $gamePlayer.x, $gamePlayer.y);
        }
    };

    // The engine only moves events near the local camera. The owner has to
    // keep events near the other players moving too.
    const _isNearTheScreen = Game_Event.prototype.isNearTheScreen;
    Game_Event.prototype.isNearTheScreen = function () {
        if (_isNearTheScreen.call(this)) return true;
        if (!Coop.world.live) return false;
        for (const peer of Coop.peersHere()) {
            if (Math.abs(this.x - peer.x) <= 13 && Math.abs(this.y - peer.y) <= 10) return true;
        }
        return false;
    };

    // Step direction from ev's tile to an adjacent tile (handles Direction-Fixed events).
    function stepDir(ev, x, y) {
        if (x === $gameMap.roundXWithDirection(ev.x, 2) && y === $gameMap.roundYWithDirection(ev.y, 2)) return 2;
        if (x === $gameMap.roundXWithDirection(ev.x, 4) && y === $gameMap.roundYWithDirection(ev.y, 4)) return 4;
        if (x === $gameMap.roundXWithDirection(ev.x, 6) && y === $gameMap.roundYWithDirection(ev.y, 6)) return 6;
        if (x === $gameMap.roundXWithDirection(ev.x, 8) && y === $gameMap.roundYWithDirection(ev.y, 8)) return 8;
        return ev.direction();
    }

    Game_Event.prototype.checkEventTriggerTouch = function (x, y) {
        const dir = stepDir(this, x, y);
        if (Ev._swapped) {
            // The owner's simulation genuinely bumped into the remote target. Notify them so
            // they can verify live adjacency/passability on their own screen before fighting.
            const target = Ev._swappedTarget;
            if (target && this._trigger === 2 && !this.isJumping() && this.isNormalPriority()
                && $gamePlayer.pos(x, y) && (this.isThrough() || this.isMapPassable(this.x, this.y, dir))) {
                const key = target.id + ':' + this._eventId;
                const now = Date.now();
                if (now - (Ev._bumpSent.get(key) || 0) >= 250) {
                    Ev._bumpSent.set(key, now);
                    Coop.sendTo(target.id, 'evbump', { m: $gameMap.mapId(), e: this._eventId, x: this.x, y: this.y, d: dir, tx: x, ty: y });
                }
            }
            return; // it reached the other player, not this one
        }
        if (Coop.world.live && this._trigger === 2) {
            if (Ev.isFleeImmune(this._eventId) || Ev.postWinProtected()) return;
            if (!canReachTile(this, x, y, dir)) return;
        }
        _checkEventTriggerTouch.call(this, x, y);
    };

    //--- holds: an event someone is talking to or fighting ------------------

    // won: the fight with it has just been won (sent once, as the fight ends).
    // opts: optional { troopId, fled }.
    function sendHold(eventId, kind, won, opts) {
        if (!Coop.world.live) return;
        const msg = { t: 'evh', m: $gameMap.mapId(), e: eventId, k: kind };
        if (won) msg.won = true;
        if (opts && opts.troopId > 0) msg.tr = opts.troopId;
        if (opts && opts.fled) msg.fled = true;
        // What the scene has just set (the boss's "dead" switch) goes out before
        // the word that the scene is over: the world's writes leave once a frame,
        // and a partner who heard "over" first could start the fight again.
        Coop.world.flush();
        Coop.send(msg);
    }
    Ev.sendHold = sendHold;

    const _lock = Game_Event.prototype.lock;
    Game_Event.prototype.lock = function () {
        const was = this._locked;
        _lock.call(this);
        if (!was && this._locked) sendHold(this._eventId, 'talk');
    };

    const _unlock = Game_Event.prototype.unlock;
    Game_Event.prototype.unlock = function () {
        const was = this._locked;
        _unlock.call(this);
        if (was && !this._locked) sendHold(this._eventId, null);
    };

    Coop.on('evh', function (msg) {
        if (Coop.mapDiffersWith(Coop.peers.get(msg.from), msg.m)) return;
        const key = msg.m + ':' + msg.e;
        if (msg.k === 'battle') Coop.note((Coop.peers.get(msg.from) || {}).name + ' is fighting event ' + msg.e + ' on map ' + msg.m);
        // The dead are using nothing (0.1.8 and before could still say they were).
        if (msg.k && (Coop.peers.get(msg.from) || {}).st === 'dead') return;
        if (msg.won) {
            Ev.beaten.set(key, Date.now());
            if (msg.tr > 0) Ev.beatenTroops.set(msg.m + ':' + msg.tr, { at: Date.now(), e: msg.e });
        }
        if (msg.fled) Ev.stunUntil.set(key, Date.now() + 1800);
        // A 'talk' hold that comes with a win is the winner's scene settling what the win changes.
        // On a simultaneous battle collision, keep the lower-ID winner's active battle hold intact.
        if (msg.k) {
            const prev = Ev.holds.get(key);
            if (msg.k === 'battle' && prev && prev.k === 'battle' && !prev.gone && prev.by < msg.from && Coop.peers.has(prev.by)) return;
            Ev.holds.set(key, { by: msg.from, k: msg.k, name: (Coop.peers.get(msg.from) || {}).name || '', won: !!msg.won, tr: msg.tr || 0, e: msg.e });
        } else if (Ev.holds.has(key) && Ev.holds.get(key).by === msg.from) Ev.holds.delete(key);
    });

    // Gone from here: what they were talking to is free, what they were
    // fighting is not (their fight goes on without a line to here).
    Coop.on('leave', function (peer) {
        for (const [key, hold] of Ev.holds) {
            if (hold.by !== peer.id) continue;
            if (hold.k === 'battle') { if (!hold.gone) { hold.gone = Date.now(); hold.name = peer.name; } } else {
                // Gone while their win was still settling: what it set may come
                // later (their game plays on), so the beaten enemy waits a while again.
                if (hold.won) Ev.beaten.set(key, Date.now());
                Ev.holds.delete(key);
            }
        }
    });
    // The same tab back under another name: its page was loaded again, so a fight it dropped out of is over.
    Coop.on('was', function (msg) {
        for (const [key, hold] of Ev.holds) if (hold.by === msg.was && hold.gone) Ev.holds.delete(key);
    });
    // Dead, or back at the title: they let go of whatever they were using
    // (0.1.8 and before left these behind). A player only just heard of counts
    // as at the title until they say where they are, so only a report counts.
    Coop.on('p', function (msg) {
        if (msg.st !== 'dead' && msg.st !== 'title') return;
        const peer = Coop.peers.get(msg.from);
        for (const [key, hold] of Ev.holds) {
            // A fight whose line dropped, its player back under a new id.
            const theirs = hold.by === msg.from || (hold.gone && peer && hold.name && hold.name.toLowerCase() === peer.name.toLowerCase());
            if (theirs) Ev.holds.delete(key);
        }
    });
    // Off to another map (or first heard of, back after a dropped line, on this one).
    Coop.on('peermap', function (peer) {
        for (const [key, hold] of Ev.holds) if (hold.by === peer.id && key.split(':')[0] !== String(peer.m)) Ev.holds.delete(key);
    });

    // An enemy another player is already fighting cannot start a second,
    // separate fight. Touching it (or a sibling trigger in the same boss cluster)
    // asks to join theirs.
    const _start = Game_Event.prototype.start;
    Game_Event.prototype.start = function () {
        if (Coop.world.live) {
            // Map 142 EV25/27/29/30/31 trigger Ending A (1893) when carrying The Girl (actor 2)
            // or Ending B (1899) otherwise, immediately locking the menu and tinting the screen.
            // Hold the trigger when a living teammate carries The Girl so Ending A stays open.
            if ($gameMap.mapId() === 142 && [25, 27, 29, 30, 31].indexOf(this._eventId) >= 0
                && !$gameSwitches.value(1893) && !$gameSwitches.value(1899)
                && $gameParty._actors.indexOf(2) < 0 && Coop.teammateHasActor) {
                const holder = Coop.teammateHasActor(2);
                if (holder) {
                    const now = Date.now();
                    if (now - (Ev._girlWarnAt || 0) > 4000) {
                        Ev._girlWarnAt = now;
                        Coop.note('held Map 142 altar trigger EV' + this._eventId + ': ' + holder.name + ' has the Girl');
                        if (Coop.toast) Coop.toast(holder.name + ' has the Girl. Let them step forward first.', 7000);
                    }
                    return;
                }
            }
            const meta = pageBattleMeta(this.page && this.page());
            const tid = meta && meta.tids.length ? meta.tids[0] : 0;
            const hold = Ev.holdOf(this._eventId) || (meta && meta.tids.length ? Ev.battleHoldFor(this._eventId, tid) : null);
            if (hold && hold.k === 'battle') {
                const holder = holderOf(hold);
                if (holder) {
                    if (Coop.askToJoinBattle) Coop.askToJoinBattle(holder.id);
                    return;
                }
                if (hold.gone) return;
            }
            // Just beaten in someone else's fight, and their scene is still setting
            // what the win changes (the Cave Mother's body, 10/20): started here now,
            // it would be fought again at full health.
            if (hold && hold.k === 'talk' && hold.won) return;
            // Nor for a few seconds after: the line may bring what the win set a
            // moment after the word that it is over.
            const beaten = Ev.beatenFor(this._eventId, tid);
            if (beaten && Date.now() - beaten < BEATEN_GUARD) return;
        }
        _start.call(this);
    };

    //--- positions ----------------------------------------------------------

    function stamp(ev) {
        return (((ev._x + 256) & 0x1fff) << 17) | (((ev._y + 256) & 0x1fff) << 4) | (ev._direction & 15);
    }
    Ev.markKnown = function (ev) {
        if (ev) Ev._known.set(ev._eventId, stamp(ev));
    };

    function resetKnown() {
        Ev._known.clear();
        Ev._touch.clear();
        Ev._ownerHasBump = false;
        Ev._mapId = $gameMap.mapId();
        for (const ev of $gameMap.events()) Ev._known.set(ev._eventId, stamp(ev));
        const arrival = Ev._arrival;
        Ev._arrival = null;
        if (arrival && arrival.m === Ev._mapId) for (const row of arrival.e) applyMove(row, true);
    }

    // Someone arrived: the owner tells them where everything stands.
    Coop.on('peermap', function (peer) {
        if (!window.$gameMap || !Coop.world.live || peer.m !== $gameMap.mapId()) return;
        if (!Ev.amOwner()) return;
        const all = $gameMap.events().map((ev) => [ev._eventId, ev._x, ev._y, ev._direction, ev._moveSpeed, ev._erased ? 1 : 0]);
        Coop.sendTo(peer.id, 'evall', { m: $gameMap.mapId(), e: all });
    });

    function applyMove(row, snap) {
        const ev = $gameMap.event(row[0]);
        if (!ev) return;
        const [, x, y, d, speed, erased] = row;
        if (ev._locked || ev._starting || ev._moveRouteForcing) { // this player is using or force-moving it; catch up after
            return;
        }
        if (erased && !ev._erased) { ev._erased = true; ev.refresh(); }
        // A kept location already placed this event. An arrival picture that
        // still has it on the map's original square would put the shelf back.
        if (snap && Coop.world.el) {
            const kept = Coop.world.el[$gameMap.mapId() + ',' + row[0]];
            const home = ev.event();
            if (kept && home && x === home.x && y === home.y && (kept[0] !== home.x || kept[1] !== home.y)) return;
        }
        const moved = ev._x !== x || ev._y !== y;
        const far = Math.abs(x - ev._x) + Math.abs(y - ev._y) > 2;
        if (snap || far) {
            if (moved) { ev.setPosition(x, y); ev.refreshBushDepth(); }
        } else {
            ev._x = x;
            ev._y = y;
        }
        if (speed) ev._moveSpeed = speed;
        if (d && !ev.isDirectionFixed()) ev._direction = d;
        Ev._known.set(ev._eventId, stamp(ev));
        // Never trigger an encounter directly from an arrival sync or far snap.
        if (!snap && !far && ev._trigger === 2 && (moved || !Ev._ownerHasBump)) Ev._touch.add(ev._eventId);
    }

    // A map being loaded again (a revive onto the same map) has no data yet.
    Coop.on('ev', function (msg) {
        if (!window.$gameMap || !window.$dataMap || !Coop.world.live || msg.m !== $gameMap.mapId() || msg.m !== Ev._mapId) return;
        if (Coop.mapDiffersWith(Coop.peers.get(msg.from), msg.m)) return;
        if (msg.bump && msg.from === Ev.owners[msg.m]) Ev._ownerHasBump = true;
        for (const row of msg.e) applyMove(row, false);
    });

    // The owner's simulation genuinely bumped into this player. Only start the touch
    // if the enemy is visually here and unobstructed on this player's own screen right now.
    Coop.on('to:evbump', function (msg) {
        if (!window.$gameMap || !window.$dataMap || !Coop.world.live || Ev.amOwner() || msg.m !== $gameMap.mapId()) return;
        if (Coop.mapDiffersWith(Coop.peers.get(msg.from), msg.m)) return;
        if (msg.from === Ev.owners[msg.m]) Ev._ownerHasBump = true;
        if (!(SceneManager._scene instanceof Scene_Map) || $gameMap.isEventRunning() || $gamePlayer.isTransferring()
            || Coop.battle || Coop.dead || Ev.postWinProtected()) return;
        const ev = $gameMap.event(msg.e);
        if (!ev || ev._erased || ev._trigger !== 2 || ev.isJumping() || !ev.isNormalPriority()
            || Ev.holdOf(ev._eventId) || Ev.isFleeImmune(ev._eventId)) return;
        // Reject stale bumps when the enemy is visually far away or the player already moved out of reach.
        if (Math.abs(ev._realX - msg.x) + Math.abs(ev._realY - msg.y) > 1.5
            || Math.abs(ev.x - msg.x) + Math.abs(ev.y - msg.y) > 1) return;
        const d = msg.d || ev.direction();
        if (canReachTile(ev, $gamePlayer.x, $gamePlayer.y, d)) {
            _checkEventTriggerTouch.call(ev, $gamePlayer.x, $gamePlayer.y);
            return;
        }
        if (ev._followerTouch && $gamePlayer.followers) {
            const followers = $gamePlayer.followers().visibleFollowers();
            for (const f of followers) {
                if (canReachTile(ev, f.x, f.y, d)) {
                    _checkEventTriggerTouch.call(ev, f.x, f.y);
                    return;
                }
            }
        }
    });

    // The owner's full picture can land before this machine has run the new
    // map for a single frame; it is kept and applied on that first frame.
    Coop.on('to:evall', function (msg) {
        if (!window.$gameMap || Coop.mapDiffersWith(Coop.peers.get(msg.from), msg.m)) return;
        if (msg.m === Ev._mapId && msg.m === $gameMap.mapId() && window.$dataMap) for (const row of msg.e) applyMove(row, true);
        else Ev._arrival = msg;
    });

    Coop.on('eve', function (msg) {
        if (!window.$gameMap || !Coop.world.live || msg.m !== $gameMap.mapId()) return;
        if (Coop.mapDiffersWith(Coop.peers.get(msg.from), msg.m)) return;
        const ev = $gameMap.event(msg.e);
        if (ev && !ev._erased) { ev._erased = true; ev.refresh(); }
    });

    const _erase = Game_Event.prototype.erase;
    Game_Event.prototype.erase = function () {
        const was = this._erased;
        _erase.call(this);
        if (!was && Coop.world.live) Coop.send({ t: 'eve', m: $gameMap.mapId(), e: this._eventId });
    };

    // A followed event that steps onto this player's tile touches them. Adjacent-tile
    // bumps come from the owner's explicit evbump (with live passability check); for an
    // older owner without evbump, enforce passability here so enemies never strike through walls.
    function checkTouches() {
        if ($gameMap.isEventRunning() || $gamePlayer.isTransferring() || Coop.battle || Coop.dead || Ev.postWinProtected()) return;
        for (const id of Ev._touch) {
            const ev = $gameMap.event(id);
            if (!ev || ev._erased || ev._trigger !== 2 || ev.isMoving()) continue;
            Ev._touch.delete(id);
            if (Ev.holdOf(id) || Ev.isFleeImmune(id) || ev.isJumping()) continue;
            if ($gamePlayer.pos(ev.x, ev.y)) {
                _checkEventTriggerTouch.call(ev, $gamePlayer.x, $gamePlayer.y);
                if (ev.isStarting()) return;
            } else if (!Ev._ownerHasBump && canReachTile(ev, $gamePlayer.x, $gamePlayer.y, ev.direction())) {
                _checkEventTriggerTouch.call(ev, $gamePlayer.x, $gamePlayer.y);
                if (ev.isStarting()) return;
            }
        }
    }

    function broadcastMoves() {
        const owner = Ev.amOwner();
        const out = [];
        for (const ev of $gameMap.events()) {
            const now = stamp(ev);
            const before = Ev._known.get(ev._eventId);
            if (now === before) continue;
            Ev._known.set(ev._eventId, now);
            // Followers only report real moves (a cutscene walked the event);
            // which way it faces is the owner's call.
            if (!owner && before !== undefined && (before >> 4) === (now >> 4)) continue;
            out.push([ev._eventId, ev._x, ev._y, ev._direction, ev._moveSpeed, ev._erased ? 1 : 0]);
        }
        if (out.length) Coop.send(owner ? { t: 'ev', m: $gameMap.mapId(), e: out, bump: 1 } : { t: 'ev', m: $gameMap.mapId(), e: out });
    }

    const _mapUpdate = Game_Map.prototype.update;
    Game_Map.prototype.update = function (sceneActive) {
        _mapUpdate.call(this, sceneActive);
        if (!Coop.world.live) return;
        if (Ev._mapId !== this.mapId()) resetKnown();
        if (!Ev.sharedMap()) {
            // Alone here: just keep the record current so nothing is "new" later.
            if (Graphics.frameCount % 30 === 0) for (const ev of this.events()) Ev._known.set(ev._eventId, stamp(ev));
            return;
        }
        broadcastMoves();
        if (sceneActive && !Ev.amOwner()) checkTouches();
    };

    const _setup = Game_Map.prototype.setup;
    Game_Map.prototype.setup = function (mapId) {
        _setup.call(this, mapId);
        invalidateFrameCache();
        Ev._mapId = 0; // forces a fresh record on the first update
        Ev._touch.clear();
    };

    // The yard's bark timer is each machine's own (Map074 hound_TIMER, variable 211):
    // one more every 10 frames, and at 250 it turns HOUNDS_ARE_COMING (1781) on, about
    // 42 s. While anyone is still on the way in, hold it on every page of the run. A
    // hound reached the host while a friend sat through the opening (11/22). The same
    // variable arms the forest hounds later; holding it does not touch them otherwise.
    const BARK = 211;
    Ev.barkHeld = function () {
        const L = Coop.lobby;
        if (L && ((L.line && L.line.length) || (L.held && L.held.length))) return true;
        if (!Coop.others) return false;
        for (const p of Coop.others()) {
            if (p.alone) continue; // playing a game of their own: not coming in
            // Map 10 is the opening. Before the run: a game is up and the world is not joined.
            if (p.m === 10) return true;
            if ((p.st || 'title') === 'title' && p.up) return true;
        }
        return false;
    };
    const _barkSet = Game_Variables.prototype.setValue;
    Game_Variables.prototype.setValue = function (id, value) {
        // 100 and 180 (yard) and 220 (forest) are bark lines that then add one.
        // Holding that exact count would say the line again every frame (11/22).
        if (id === BARK && value > (this._data[id] || 0) && Ev.barkHeld() && [100, 180, 220].indexOf(this._data[id] || 0) < 0) return;
        _barkSet.call(this, id, value);
    };

    // A yellow mage dancing on the overworld (switch 343) casts Hurting from a
    // separate parallel event (EV176/172/300) every ~2 s. In solo play entering
    // the fight pauses the map; in co-op a partner left outside the fight (busy
    // with a message, or apart) had all four limbs taken while the mage was
    // already locked in battle with someone else. Hold the dance event while
    // the mage on this map is in a fight or just beaten.
    const YELLOW_DANCE = 343;
    function yellowMageHeld() {
        if (!Coop.world.live || !window.$gameMap) return false;
        for (const ev of $gameMap.events()) {
            if (!ev || ev._erased) continue;
            const hold = Ev.holdOf(ev._eventId);
            const beaten = Ev.beatenAt(ev._eventId);
            const held = (hold && (hold.k === 'battle' || (hold.k === 'talk' && hold.won)))
                || (beaten && Date.now() - beaten < BEATEN_GUARD);
            if (!held) continue;
            const data = ev.event();
            if (data && data.pages && data.pages.some((p) => p.conditions && p.conditions.switch1Valid && p.conditions.switch1Id === YELLOW_DANCE)) return true;
        }
        return false;
    }
    const battlePageMemo = new WeakMap();
    function pageHasBattle(page) {
        if (!page || !Array.isArray(page.list)) return false;
        if (battlePageMemo.has(page)) return battlePageMemo.get(page);
        const has = page.list.some((c) => c && (c.code === 301 || (c.code === 117 && window.$dataCommonEvents
            && $dataCommonEvents[c.parameters[0]] && ($dataCommonEvents[c.parameters[0]].list || []).some((x) => x && x.code === 301))));
        battlePageMemo.set(page, has);
        return has;
    }

    const _updateParallel = Game_Event.prototype.updateParallel;
    Game_Event.prototype.updateParallel = function () {
        const page = this.page && this.page();
        if (page && page.conditions && page.conditions.switch1Valid && page.conditions.switch1Id === YELLOW_DANCE && yellowMageHeld()) return;
        if (page && Ev.postWinProtected() && pageHasBattle(page)) return;
        _updateParallel.call(this);
    };
})();
