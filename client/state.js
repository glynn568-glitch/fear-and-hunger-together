//=============================================================================
// fh-coop: the shared world. Switches, variables and self switches marked
// "world" in the census are mirrored between players, and so is a kept
// event location once a scene that writes a shared flag moves it. The rest
// stay local.
//=============================================================================
(function () {
    const census = JSON.parse(Coop.fetchSync('GET', 'coop/census.json').text);
    const worldSw = new Set(census.sw);
    const worldVa = new Set(census.va);
    const privateSs = new Set(census.ssPrivate);
    const lootSs = new Set(census.ssLoot || []);
    const lootSw = new Set(census.swLoot || []);
    // Switches the same on everyone's game only on one floor at a time: the black witch's, which wake
    // her on the Ancient city's inside (114) and on the Grand library (116) both. Shared per floor.
    const floorSw = new Set(census.swFloor || []);
    const START = census.start;

    // The host's run options (Options > General), the same for everyone in the run.
    Coop.rules = { balance: true, loot: false, hexen: false };
    // A self switch that stays on this machine: the census's private ones and, with the host's
    // Instanced loot on, every crate, chest, body and coin marked taken. The same for the shared
    // switches that mark a container taken (chest1, bookshelf1, captains_desk).
    const ssLocal = (key) => privateSs.has(key) || (Coop.rules.loot && lootSs.has(key));
    const swShared = (id) => worldSw.has(id) && !(Coop.rules.loot && lootSw.has(id));

    const World = Coop.world = {
        live: false, // true once this player is in the dungeon and synced
        cut: false, // was live when the line dropped, and not back in yet
        runId: '',
        demoted: new Set(), // keys that turned out to flap; kept local from then on
        _out: [],
        _flap: new Map(),
        _entering: false,
        el: {}, // 'map,event' -> [x, y, direction] of a kept event a shared scene moved
        fs: {}, // 'map,switch' -> 1: the floor switches that are on, on each floor (this game's switch shows its floor's)
        census,
    };
    let shareMemo = new WeakMap();

    // Each data file's hash, this copy's and every partner's. On a map whose
    // file differs between two players, its events are different events: the
    // enemies there are not shared with that player (events.js), nor are its
    // self switches. The rest of the world is.
    let myFiles = {};
    try { myFiles = JSON.parse(Coop.fetchSync('GET', 'coop/files.json').text) || {}; } catch (e) { /* an older server: nothing to compare */ }
    const mapFileNames = [];
    const mapFile = (mapId) => mapFileNames[mapId] || (mapFileNames[mapId] = 'Map' + String(mapId).padStart(3, '0') + '.json');
    Coop.mapDiffersWith = function (peer, mapId) {
        if (!peer || !peer.files) return false;
        const name = mapFile(mapId);
        return peer.files[name] !== myFiles[name];
    };
    Coop.mapDiffers = function (mapId) {
        return Coop.others().some((p) => Coop.mapDiffersWith(p, mapId));
    };
    function sendFiles(to) { if (Object.keys(myFiles).length) Coop.sendTo(to, 'files', { h: myFiles }); }
    Coop.on('online', function () { for (const id of Coop.peers.keys()) sendFiles(id); });
    Coop.on('join', function (peer) { if (peer && peer.id) sendFiles(peer.id); });
    Coop.on('to:files', function (msg) {
        const peer = Coop.peers.get(msg.from);
        if (!peer || !msg.h || typeof msg.h !== 'object') return;
        peer.files = msg.h;
        const differ = Object.keys(Object.assign({}, msg.h, myFiles)).filter((n) => msg.h[n] !== myFiles[n]);
        if (!differ.length) return;
        Coop.note('game files differ from ' + peer.name + ' in ' + differ.length + ': ' + differ.slice(0, 12).join(', '));
        const maps = differ.filter((n) => /^Map\d+\.json$/.test(n)).length;
        if (maps && Coop.toast) Coop.toast('Your game files differ from ' + peer.name + '\'s on ' + maps + ' map' + (maps > 1 ? 's' : '') + '. On those, each of you meets your own enemies.', 9000);
    });

    // Joining a host whose game files differ from this copy's (a mod, a
    // changed install): the host's census decides what is shared, so both
    // sides mirror exactly the same switches.
    Coop.on('census', function (msg) {
        const c = msg.census;
        if (!c || !Array.isArray(c.sw) || !Array.isArray(c.va)) return;
        worldSw.clear(); for (const id of c.sw) worldSw.add(id);
        worldVa.clear(); for (const id of c.va) worldVa.add(id);
        privateSs.clear(); for (const k of c.ssPrivate || []) privateSs.add(k);
        lootSs.clear(); for (const k of c.ssLoot || []) lootSs.add(k);
        lootSw.clear(); for (const id of c.swLoot || []) lootSw.add(id);
        floorSw.clear(); for (const id of c.swFloor || []) floorSw.add(id);
        // Due scenes are private and decided by this copy's maps. An older host
        // census has no list; keep the one this client booted with.
        if (!Array.isArray(c.dueScenes)) c.dueScenes = World.census.dueScenes;
        World.census = c;
        shareMemo = new WeakMap();
        Coop.note('the host\'s game files differ from this copy\'s; sharing by the host\'s census');
        if (World._toldDiffers) return;
        World._toldDiffers = true;
        if (Coop.toast) Coop.toast('Your game files differ from the host\'s (a mod, or a changed install). You can play. If something looks wrong, verify the game files in Steam.', 12000);
    });

    World.isShared = function (kind, key) {
        if (World.demoted.has(kind + key)) return false;
        // A floor switch counts as shared for what a page writes and whose scene it is; its value travels per floor.
        if (kind === 'sw') return swShared(key) || floorSw.has(key);
        if (kind === 'fs') return floorSw.has(floorOf(key)[1]) && !Coop.mapDiffers(floorOf(key)[0]);
        if (kind === 'va') return worldVa.has(key);
        if (kind === 'el') return !Coop.mapDiffers(Number(String(key).split(',')[0]));
        if (kind !== 'ss') return false;
        if (Coop._localEvents && Coop._localEvents.has(String(key).split(',').slice(0, 2).join(','))) return false;
        return !ssLocal(String(key)) && !Coop.mapDiffers(Number(String(key).split(',')[0]));
    };

    // A world key that changes many times in a few seconds is some script's
    // scratch flag the census missed. Stop sharing it and say so.
    function flapping(kind, key) {
        const now = Date.now();
        const k = kind + key;
        let f = World._flap.get(k);
        if (!f || now - f.since > 5000) { f = { since: now, n: 0 }; World._flap.set(k, f); }
        if (++f.n <= 10) return false;
        World.demoted.add(k);
        Coop.note('stopped sharing ' + k + ' (it changes too often)');
        Coop.send({ t: 'demote', key: k });
        return true;
    }

    function sameEl(a, b) {
        return !!(a && b && a[0] === b[0] && a[1] === b[1] && a[2] === b[2]);
    }

    // A floor switch's key, 'map,switch', as [map, switch].
    function floorOf(key) { return String(key).split(',').map(Number); }
    // Whose a flag is (World.mine) goes by the switch the pages read, on whichever floor.
    function mineKey(kind, key) { return kind === 'fs' ? 'sw' + floorOf(key)[1] : kind + key; }

    function queue(kind, key, value) {
        if (!World.live) return;
        if (!World.isShared(kind, key)) return;
        if (kind === 'el') {
            if (!Array.isArray(value) || value.length !== 3) return;
            if (sameEl(World.el[key], value)) return;
            value = value.slice();
        }
        if (flapping(kind, key)) return;
        if (kind === 'el') World.el[key] = value.slice();
        World._out.push([kind, key, value]);
        onTheWay(kind, key);
    }

    // This machine's writes the room has not answered yet, per key: the room answers each batch
    // with 'wk' (room.js 'w'). A partner's write to a key with one of ours still on the way reached
    // the room before ours, and the room ends on ours; applied here, it would leave this machine on
    // the partner's value for good. Moonless's body, set down at each player's own feet, lay at the
    // other one's feet on each screen (test/samefuzz.js, 11/13). Model: spec/Writes.tla.
    const inFlight = new Map(); // kind + key -> writes on the way
    let batches = []; // the keys of each batch sent and not answered, oldest first
    // Counted as it is made (queue), not as it is sent: a message in between is already behind it.
    function onTheWay(kind, key) { inFlight.set(kind + key, (inFlight.get(kind + key) || 0) + 1); }
    function sendWrites(list, counted) {
        if (!counted) for (const [kind, key] of list) onTheWay(kind, key);
        batches.push(list.map(([kind, key]) => kind + key));
        Coop.send({ t: 'w', w: list });
    }
    Coop.on('wk', function () {
        const batch = batches.shift();
        if (!batch) return;
        for (const k of batch) {
            const n = inFlight.get(k) - 1;
            if (n > 0) inFlight.set(k, n); else inFlight.delete(k);
        }
    });

    World.flush = function () {
        if (!World._out.length) return;
        sendWrites(World._out, true);
        World._out = [];
    };

    // A command list writes a shared flag when it sets one, or calls a common
    // event that does. Remembered per list. Whether a self switch is shared
    // depends on the event running the list, so that part is checked later.
    function listFlags(list, seen) {
        if (!list) return { sw: false, letters: '' };
        if (shareMemo.has(list)) return shareMemo.get(list);
        const top = !seen;
        seen = seen || new Set();
        if (seen.has(list)) return { sw: false, letters: '' };
        seen.add(list);
        let sw = false;
        let letters = '';
        for (const c of list) {
            if (!c) continue;
            if (c.code === 121 && c.parameters) {
                for (let id = c.parameters[0]; id <= c.parameters[1]; id++) if (World.isShared('sw', id)) { sw = true; break; }
            } else if (c.code === 123 && c.parameters && letters.indexOf(c.parameters[0]) < 0) {
                letters += c.parameters[0];
            } else if (c.code === 117 && $dataCommonEvents) {
                const ce = $dataCommonEvents[c.parameters[0]];
                if (ce && ce.list) {
                    const sub = listFlags(ce.list, seen);
                    if (sub.sw) sw = true;
                    for (const ch of sub.letters) if (letters.indexOf(ch) < 0) letters += ch;
                }
            }
        }
        const out = { sw: sw, letters: letters };
        if (sw || top) shareMemo.set(list, out);
        return out;
    }

    function listShares(interp) {
        if (!interp || !interp._list) return false;
        if (interp._shareFromParent) return true;
        const flags = listFlags(interp._list);
        if (flags.sw) return true;
        if (!flags.letters || !interp._eventId) return false;
        for (const ch of flags.letters) {
            if (World.isShared('ss', interp._mapId + ',' + interp._eventId + ',' + ch)) return true;
        }
        return false;
    }

    function routeWalks(route) {
        const list = route && route.list;
        if (!list) return false;
        for (let i = 0; i < list.length; i++) {
            const code = list[i] && list[i].code;
            if (code >= 1 && code <= 14) return true;
        }
        return false;
    }

    // Events a shared scene has told to walk, waiting until the walk lands.
    const pending = new Map();

    function publishEl(mapId, eventId, x, y, d) {
        if (!mapId || !(eventId > 0) || Coop.mapDiffers(mapId)) return;
        if (!Number.isInteger(x) || !Number.isInteger(y) || !Number.isInteger(d)) return;
        const key = mapId + ',' + eventId;
        if (World.demoted.has('el' + key)) return;
        const value = [x, y, d];
        // Not in a run yet: keep it so the save can contribute it on the way in.
        if (!World.live) {
            if (!sameEl(World.el[key], value)) World.el[key] = value.slice();
            return;
        }
        queue('el', key, value);
    }

    function publishSaved(key) {
        const saved = $gameSystem && $gameSystem._savedEventLocations;
        const loc = saved && saved[key];
        if (!loc) return;
        const parts = String(key).split(',');
        publishEl(Number(parts[0]), Number(parts[1]), loc[0], loc[1], loc[2]);
    }

    function noteMoved(interp, param) {
        if (param < 0 || !interp.isOnCurrentMap()) return; // the player is not a kept event
        const id = param > 0 ? param : interp._eventId;
        if (id <= 0) return;
        // Something that walks by itself (the Crow Mauler set down by his scene) is no fixture:
        // its old spot, reapplied at a reconnect, would drop it back there.
        const ev = $gameMap.event(id);
        const page = ev && ev.page();
        if (page && page.moveType !== 0) return;
        pending.set($gameMap.mapId() + ',' + id, 1);
    }

    // A page change clears the forced route while the last step is still
    // moving (the shelf's switch 132). Publish the tile it actually lands on.
    function flushPending(leaving) {
        if (!pending.size || !$gameMap) return;
        const here = $gameMap.mapId();
        for (const key of [...pending.keys()]) {
            const parts = key.split(',');
            const mapId = Number(parts[0]);
            const eventId = Number(parts[1]);
            if (leaving || here !== mapId) {
                publishSaved(key);
                pending.delete(key);
                continue;
            }
            const ev = $gameMap.event(eventId);
            if (!ev) {
                publishSaved(key);
                pending.delete(key);
                continue;
            }
            if (ev.isMoving() || ev.isMoveRouteForcing()) continue;
            publishEl(mapId, eventId, ev.x, ev.y, ev.direction());
            pending.delete(key);
        }
    }

    // Which map $dataMap holds. A loaded save restores $gameMap at once, but
    // its map file loads only after the fade: until then $dataMap is the
    // title's map (72) or the last one played, and an event's home or page
    // read from it belongs to another map. A world reply landing in that
    // window is owed to the map until its file is in.
    let dataMapId = 0;
    const _loadMapData = DataManager.loadMapData;
    DataManager.loadMapData = function (mapId) {
        dataMapId = mapId;
        _loadMapData.call(this, mapId);
    };
    function mapReady() {
        return !!(window.$gameMap && window.$dataMap && $dataMap.events && dataMapId === $gameMap.mapId());
    }
    const owedEl = new Set(); // event ids on map owedMap, to place once its file is in
    let owedMap = 0;
    let owedStop = false;

    function placeHere(eventId, pos) {
        if (mapReady()) return placeEl(eventId, pos);
        if (owedMap !== $gameMap.mapId()) owedEl.clear();
        owedMap = $gameMap.mapId();
        owedEl.add(eventId);
        return false;
    }

    function payOwed() {
        if (!mapReady()) return;
        const mapId = $gameMap.mapId();
        // A load given up before its map came in: those were another map's.
        if (owedMap !== mapId) owedEl.clear();
        for (const eventId of owedEl) {
            const pos = World.el[mapId + ',' + eventId];
            placeEl(eventId, pos || null);
            if (!pos && $gameSystem._savedEventLocations) delete $gameSystem._savedEventLocations[[mapId, eventId]];
        }
        owedEl.clear();
        if (owedStop) {
            owedStop = false;
            if (stopDueRunning()) $gameMap.requestRefresh();
        }
    }

    const _keptMapLoaded = Scene_Map.prototype.onMapLoaded;
    Scene_Map.prototype.onMapLoaded = function () {
        _keptMapLoaded.call(this);
        payOwed();
    };

    function placeEl(eventId, pos) {
        const ev = $gameMap.event(eventId);
        if (!ev || ev._locked || ev._starting) return false;
        let x, y, d;
        if (pos) {
            x = pos[0];
            y = pos[1];
            d = pos[2];
        } else {
            const data = ev.event();
            x = data.x;
            y = data.y;
            d = ev._originalDirection || ev.direction();
        }
        if (ev.x === x && ev.y === y && (!d || ev.direction() === d)) {
            if (Coop.events && Coop.events.markKnown) Coop.events.markKnown(ev);
            return false;
        }
        ev.setPosition(x, y);
        if (d) ev.setDirection(d);
        ev.refreshBushDepth();
        if (Coop.events && Coop.events.markKnown) Coop.events.markKnown(ev);
        return true;
    }

    function applyEl(key, value) {
        const parts = String(key).split(',');
        const mapId = Number(parts[0]);
        const eventId = Number(parts[1]);
        if (!mapId || !eventId) return false;
        if (!value) {
            const had = !!World.el[key];
            delete World.el[key];
            // setDirection writes the spot back; drop that after the snap home.
            if ($gameMap && $gameMap.mapId() === mapId) placeHere(eventId, null);
            if ($gameSystem && $gameSystem._savedEventLocations) delete $gameSystem._savedEventLocations[[mapId, eventId]];
            return had;
        }
        if (World.demoted.has('el' + key) || Coop.mapDiffers(mapId)) return false;
        if (!Array.isArray(value) || value.length !== 3) return false;
        const x = value[0], y = value[1], d = value[2];
        if (!Number.isInteger(x) || !Number.isInteger(y) || !Number.isInteger(d)) return false;
        const same = sameEl(World.el[key], value);
        World.el[key] = [x, y, d];
        if ($gameSystem) {
            if ($gameSystem._savedEventLocations === undefined) $gameSystem._savedEventLocations = {};
            $gameSystem._savedEventLocations[[mapId, eventId]] = [x, y, d];
        }
        let moved = false;
        // The same spot again is a reconnect's full table, not a move: whatever walked it since stands.
        if (!same && $gameMap && $gameMap.mapId() === mapId) moved = placeHere(eventId, [x, y, d]);
        return moved || !same;
    }

    const _setupChild = Game_Interpreter.prototype.setupChild;
    Game_Interpreter.prototype.setupChild = function (list, eventId) {
        _setupChild.call(this, list, eventId);
        if (this._childInterpreter) this._childInterpreter._shareFromParent = listShares(this);
    };

    const _cmd205 = Game_Interpreter.prototype.command205;
    Game_Interpreter.prototype.command205 = function () {
        const param = this._params[0];
        const route = this._params[1];
        const share = listShares(this);
        const walks = routeWalks(route);
        const ok = _cmd205.call(this);
        if (share && walks) noteMoved(this, param);
        return ok;
    };

    const _cmd203 = Game_Interpreter.prototype.command203;
    Game_Interpreter.prototype.command203 = function () {
        const param = this._params[0];
        const type = this._params[1];
        const other = this._params[2];
        const share = listShares(this);
        const ok = _cmd203.call(this);
        if (share) {
            noteMoved(this, param);
            if (type === 2) noteMoved(this, other);
        }
        return ok;
    };

    const _keptMapUpdate = Game_Map.prototype.update;
    Game_Map.prototype.update = function (sceneActive) {
        _keptMapUpdate.call(this, sceneActive);
        flushPending(false);
    };

    const _keptMapSetup = Game_Map.prototype.setup;
    Game_Map.prototype.setup = function (mapId) {
        if (mapId !== this._mapId) flushPending(true);
        // Fresh events take their spots from the saved table, which already holds the owed ones,
        // and a scene stop owed to the old map is not the new one's to judge.
        owedEl.clear();
        owedStop = false;
        // Before the events pick their pages: the new floor's switches as the run has them.
        if (World.live) showFloor(mapId);
        _keptMapSetup.call(this, mapId);
    };

    // This game's floor switches set to the run's value on the floor it stands on: on arriving there, and when
    // the room's table comes in. A wake on another floor never shows here, and one on this floor shows to
    // whoever arrives while she is out. Alone (out of the world) the game keeps its own, as it always did.
    function showFloor(mapId) {
        if (!mapId || !window.$gameSwitches) return false;
        let changed = false;
        for (const id of floorSw) {
            const on = !!World.fs[mapId + ',' + id];
            if (!!$gameSwitches._data[id] === on) continue;
            $gameSwitches._data[id] = on;
            World.mine.delete('sw' + id);
            changed = true;
        }
        return changed;
    }

    //--- outgoing: watch every write ----------------------------------------

    Coop.teammateHasActor = function (actorId) {
        if (!World.live) return null;
        return Coop.others().find((p) => !p.bot && p.st && p.st !== 'title' && p.st !== 'dead' && Array.isArray(p.pa) && p.pa.indexOf(actorId) >= 0) || null;
    };

    function teammateHasLegarde() {
        if (!World.live) return null;
        return Coop.others().find((p) => p.st && p.st !== 'title' && p.st !== 'dead' && Array.isArray(p.pa) && p.pa.indexOf(6) >= 0) || null;
    }

    let voidNoLegardeSince = 0;
    let voidCheckedAt = 0;
    // If a player sat on the throne while a teammate held Le'garde, 2748 was kept off
    // so Ending C stays open. If that teammate later dies, loses Le'garde, or leaves
    // before ascending, restore 2748 on Map 160/185 so the player in the Void is never
    // softlocked with both 1847 and 2748 off.
    function checkVoidLegarde() {
        const now = Date.now();
        if (now - voidCheckedAt < 500) return;
        voidCheckedAt = now;
        const mapId = window.$gameMap ? $gameMap.mapId() : 0;
        const selfHas = !!(window.$gameParty && $gameParty._actors && $gameParty._actors.indexOf(6) >= 0);
        if (!World.live || (mapId !== 160 && mapId !== 185) || !window.$gameSwitches
            || $gameSwitches._data[1847] || $gameSwitches._data[2748] || selfHas || teammateHasLegarde()) {
            voidNoLegardeSince = 0;
            return;
        }
        if (!voidNoLegardeSince) { voidNoLegardeSince = now; return; }
        if (now - voidNoLegardeSince >= (World._voidLegardeWaitMs || 10000)) {
            voidNoLegardeSince = 0;
            Coop.note('turning switch 2748 on in the Void: no living teammate has Le\'garde');
            $gameSwitches.setValue(2748, true);
        }
    }

    const _swSet = Game_Switches.prototype.setValue;
    Game_Switches.prototype.setValue = function (id, value) {
        // Map 146 EV004 sets 2748 (No_Legarde) if the sitting player does not carry Le'garde
        // (actor 6), overriding Ending C (1847) with Ending D (2748). Do not set 2748 when a
        // living teammate holds Le'garde or Le'garde has already ascended (1847).
        if (id === 2748 && value && World.live) {
            if (this._data[1847]) return;
            const holder = teammateHasLegarde();
            if (holder) {
                Coop.note('kept switch 2748 off: ' + holder.name + ' has Le\'garde');
                if (Coop.toast) Coop.toast(holder.name + ' has Le\'garde. Let them approach the throne so Le\'garde can ascend.', 7000);
                return;
            }
        }
        // Map 142 EV25/27/29/30/31 set 1899 (Gro-goroth_scene, Ending B) if the stepping player
        // does not carry The Girl (actor 2), overriding Ending A (1893). Keep 1899 off while a
        // living teammate holds The Girl or 1893 is already on.
        if (id === 1899 && value && World.live) {
            if (this._data[1893]) return;
            const holder = Coop.teammateHasActor(2);
            if (holder) {
                Coop.note('kept switch 1899 off: ' + holder.name + ' has the Girl');
                if (Coop.toast) Coop.toast(holder.name + ' has the Girl. Let them step forward first.', 7000);
                // EV25/27/29/30/31 already set 410/202, disabled the menu, and faded black
                // before reaching sw 1899; undo those if the holder reconnected mid-fade.
                if (this._data[410]) _swSet.call(this, 410, false);
                if (this._data[202]) _swSet.call(this, 202, false);
                if (window.$gameSystem && !$gameSystem.isMenuEnabled()) $gameSystem.enableMenu();
                if (window.$gameScreen) $gameScreen.startTint([0, 0, 0, 0], 15);
                return;
            }
        }
        const before = !!this._data[id];
        _swSet.call(this, id, value);
        const after = !!this._data[id];
        if (before !== after) {
            if (after) World.mine.add('sw' + id); else World.mine.delete('sw' + id);
            if (after && byHand()) claim(id); else if (!after) claims.delete(id);
            if (floorSw.has(id)) writeFloor(id, after); else queue('sw', id, after ? 1 : 0);
            if (id === 1847 && after && this._data[2748]) {
                _swSet.call(this, 2748, false);
                World.mine.delete('sw2748');
                queue('sw', 2748, 0);
            }
            if (id === 1893 && after && this._data[1899]) {
                _swSet.call(this, 1899, false);
                World.mine.delete('sw1899');
                queue('sw', 1899, 0);
            }
            if (id === START && after) World.enter();
        } else if (after && byHand() && World.isShared('sw', id)) {
            // Already on, by someone who did the same a moment ago: this player's scene
            // is as much theirs (the lift, 11/11: pho rode down, Enki three seconds after;
            // the arrival was "pho's", so Enki stood hidden at the bottom for good).
            World.mine.add('sw' + id);
            claim(id);
        } else if (after && !claims.has(id) && World.isShared('sw', id) && ownChain()) {
            // The same from a step of this player's own scene (11/11: Enki pulled the Blue Sin without the
            // book; its rumbling page turns on 3142, which pho's cave-in had turned on minutes before, so the
            // mine never came down on him and the page rumbled every two seconds for good).
            World.mine.add('sw' + id);
            claim(id);
        }
    };

    // A floor switch is written for the floor this player stands on (the door's own room change runs before
    // the door moves them, so it is the floor being left).
    function writeFloor(id, on) {
        const mapId = $gameMap && $gameMap.mapId();
        if (!mapId) return;
        const key = mapId + ',' + id;
        if (on) World.fs[key] = 1; else delete World.fs[key];
        queue('fs', key, on ? 1 : 0);
    }

    // A flag a scene this player started by hand has just turned on stands here until
    // that scene turns it off itself: the other rider's arrival turning it off must not
    // take this one's arrival away. Twenty seconds at most, then the world's word counts.
    const CLAIM = 20000;
    const claims = new Map(); // switch id -> { at, off: an "off" from someone else is owed }
    function byHand() { return World.live && World._inScene && World._sceneByHand; }
    function claim(id) {
        const c = { at: Date.now(), off: false };
        claims.set(id, c);
        setTimeout(function () {
            if (claims.get(id) !== c) return;
            claims.delete(id);
            if (c.off && window.$gameSwitches && apply('sw', id, 0)) { World.mine.delete('sw' + id); $gameMap.requestRefresh(); }
        }, CLAIM);
    }
    function claimed(kind, key, value) {
        const c = kind === 'sw' && claims.get(key);
        if (!c) return false;
        // On again since (the first rider back at the mechanism): no off is owed any more.
        if (value) { c.off = false; return false; }
        if (!$gameSwitches._data[key]) return false;
        c.off = true;
        return true;
    }
    // Only a scene that hides its player or sends them somewhere: what the flag opens is then
    // where it sets them down again, and each of them needs it. A plate that only turns a
    // flag on does not count: stepped on by a second player while the first is in the scene it
    // opened, it must not start that scene again for them (Francois's plate, Map125 EV323:
    // hidden and thrown into his fight; Grok g13).
    function carriesOff(list) {
        return !!list && list.some((c) => c.code === 201 || (c.code === 211 && c.parameters[0] === 0));
    }
    const _updateInterpreter = Game_Map.prototype.updateInterpreter;
    Game_Map.prototype.updateInterpreter = function () {
        World._inScene = true;
        try { _updateInterpreter.call(this); } finally { World._inScene = false; }
    };
    const _setupStartingEvent = Game_Map.prototype.setupStartingEvent;
    Game_Map.prototype.setupStartingEvent = function () {
        // An item or skill used from the menu is by hand too (it comes in as a reserved common event).
        const reserved = $gameTemp.isCommonEventReserved() && $gameTemp.reservedCommonEvent();
        World._sceneByHand = !!reserved && carriesOff(reserved.list);
        return _setupStartingEvent.call(this);
    };
    const _setupStartingMapEvent = Game_Map.prototype.setupStartingMapEvent;
    Game_Map.prototype.setupStartingMapEvent = function () {
        const ev = this.events().find((e) => e.isStarting());
        const started = _setupStartingMapEvent.call(this);
        // Pressed, walked onto or touched: not a scene that began by itself.
        if (started && ev) World._sceneByHand = ev._trigger <= 2 && carriesOff(this._interpreter._list);
        return started;
    };

    // Shared loot: a container's page hands out its find, shows it, and only then marks it taken,
    // so a partner who opened it while the message was up found it full too. The mark is set as
    // soon as the page is sure to set it: at the start for a crate, on "Open" for a chest. Sure
    // means the mark is written further on in the same block, at the same depth, and nothing in
    // between can leave the page or jump outside that stretch. The game already holds the page
    // it runs, so the page turning over under it changes nothing.
    let claimMemo = new WeakMap();
    Coop.on('census', function () { claimMemo = new WeakMap(); });
    // For each command of an event's page: the loot mark (['ss', key] or ['sw', id]) it is sure to set.
    function claimPoints(list, mapId, eventId) {
        let pts = claimMemo.get(list);
        if (pts) return pts;
        const markAt = list.map((c) => {
            if (c.code === 123 && c.parameters[1] === 0) {
                const key = [mapId, eventId, c.parameters[0]].join(',');
                return lootSs.has(key) ? ['ss', key] : null;
            }
            if (c.code !== 121 || c.parameters[2] !== 0) return null;
            for (let id = c.parameters[0]; id <= c.parameters[1]; id++) if (lootSw.has(id)) return ['sw', id];
            return null;
        });
        pts = new Array(list.length).fill(null);
        if (markAt.some(Boolean)) {
            const labels = {};
            list.forEach((c, i) => { if (c.code === 118) labels[c.parameters[0]] = i; });
            for (let i = 0; i < list.length; i++) {
                const d = list[i].indent;
                const jumps = [];
                for (let j = i; j < list.length; j++) {
                    const c = list[j];
                    if (c.indent < d || c.code === 115 || c.code === 113) break;
                    if (c.code === 119) { jumps.push(labels[c.parameters[0]]); continue; }
                    if (c.indent !== d || !markAt[j]) continue;
                    if (jumps.every((t) => t !== undefined && t >= i && t < j && list[t].indent >= d)) pts[i] = markAt[j];
                    break;
                }
            }
        }
        claimMemo.set(list, pts);
        return pts;
    }
    // A recruit joins one player. The flag that closes the recruit's event (a shared switch or letter a page of
    // the event reads, set in the same block as the Add Actor: before it for the Girl's cage, after it for a
    // skeleton's body) already on and not this game's: a partner raised the skeleton or took the person in
    // while this game's page was still on its way there.
    function recruitClose(list, i, mapId, eventId) {
        const ev = window.$dataMap && $dataMap.events[eventId];
        if (!ev) return null;
        const reads = new Set();
        for (const p of ev.pages) {
            const k = p.conditions;
            if (k.switch1Valid) reads.add('sw' + k.switch1Id);
            if (k.switch2Valid) reads.add('sw' + k.switch2Id);
            if (k.selfSwitchValid) reads.add('ss' + [mapId, eventId, k.selfSwitchCh].join(','));
        }
        const closes = (c, d) => {
            if (c.indent !== d) return null;
            if (c.code === 121 && c.parameters[2] === 0) {
                for (let id = c.parameters[0]; id <= c.parameters[1]; id++) if (reads.has('sw' + id) && World.isShared('sw', id)) return 'sw' + id;
            }
            if (c.code === 123 && c.parameters[1] === 0) {
                const key = [mapId, eventId, c.parameters[0]].join(',');
                if (reads.has('ss' + key) && World.isShared('ss', key)) return 'ss' + key;
            }
            return null;
        };
        const scan = (list, i) => {
            const d = list[i].indent;
            for (let j = i - 1; j >= 0 && list[j].indent >= d; j--) { const f = closes(list[j], d); if (f) return f; }
            for (let j = i + 1; j < list.length; j++) {
                const c = list[j];
                if (c.indent < d || c.code === 115 || c.code === 113 || c.code === 119) return null;
                const f = closes(c, d);
                if (f) return f;
            }
            return null;
        };
        const close = scan(list, i);
        const actor = list[i].parameters[0];
        const add = (c, who) => c.code === 129 && c.parameters[1] === 0 && (who === undefined ? c.parameters[0] !== actor : c.parameters[0] === who);
        if (!close || !list.some((c, j) => j !== i && add(c) && scan(list, j) === close)) return close;
        // Two taken in at once close on one flag (the Void's third page, 2 and 7, on 2611). The other's own
        // flag is the one their page alone closes (7's is 2612): one partner taking 2 a moment before leaves 7.
        for (const p of ev.pages) {
            for (let j = 0; j < p.list.length; j++) {
                if (!add(p.list[j], actor)) continue;
                const own = scan(p.list, j);
                if (own && own !== close) return own;
            }
        }
        return close;
    }
    function joinedElsewhere(list, i, mapId, eventId) {
        const close = recruitClose(list, i, mapId, eventId);
        if (!close || World.mine.has(close)) return false;
        return close.startsWith('sw') ? $gameSwitches.value(Number(close.slice(2))) : $gameSelfSwitches.value(close.slice(2));
    }

    // Instanced loot: the few writes the census skips (lootSkip), a search turning the enemy's own
    // "dead" switch back off. Kept per player, the partner would meet that enemy alive again.
    // They are tagged on the map's own commands: the game's large-choices plugin runs a copy of
    // the page from its first choice on, and the copy keeps the tag. Tagged on every load of the
    // map's file: back from a battle or the menu, the game loads it again without a map setup.
    function tagSkips() {
        if (!window.$dataMap || !Array.isArray($dataMap.events)) return;
        for (const ev of $dataMap.events) for (const page of (ev && ev.pages) || []) for (const c of page.list) delete c.coopSkip;
        for (const [key, at] of Object.entries(World.census.lootSkip || {})) {
            const [m, e, pi] = key.split(',').map(Number);
            const ev = m === dataMapId && $dataMap.events[e];
            const list = ev && ev.pages[pi] && ev.pages[pi].list;
            // A host's census for other game files may point anywhere: only a switch turned off.
            for (const i of at) if (list && list[i] && list[i].code === 121 && list[i].parameters[2] === 1) list[i].coopSkip = true;
        }
    }
    const _onLoad = DataManager.onLoad;
    DataManager.onLoad = function (object) {
        _onLoad.apply(this, arguments);
        if (object === window.$dataMap) tagSkips();
    };
    Coop.on('census', tagSkips);
    const _executeCommand = Game_Interpreter.prototype.executeCommand;
    Game_Interpreter.prototype.executeCommand = function () {
        if (World.live && this._depth === 0 && this._eventId > 0 && this._list && this._mapId === $gameMap.mapId()) {
            const add = this._list[this._index];
            if (add && add.code === 129 && add.parameters[1] === 0 && joinedElsewhere(this._list, this._index, this._mapId, this._eventId)) {
                if (Coop.toast) Coop.toast('That one has already joined a partner.', 6000);
                this._index++;
                return true;
            }
            if (Coop.rules.loot) {
                const c = this._list[this._index];
                if (c && c.coopSkip) { this._index++; return true; }
            } else {
                const mark = claimPoints(this._list, this._mapId, this._eventId)[this._index];
                if (mark && World.isShared(mark[0], mark[1])) {
                    if (mark[0] === 'ss' && !$gameSelfSwitches.value(mark[1])) $gameSelfSwitches.setValue(mark[1], true);
                    if (mark[0] === 'sw' && !$gameSwitches.value(mark[1])) $gameSwitches.setValue(mark[1], true);
                }
            }
        }
        return _executeCommand.call(this);
    };

    const _vaSet = Game_Variables.prototype.setValue;
    Game_Variables.prototype.setValue = function (id, value) {
        const before = this._data[id] || 0;
        _vaSet.call(this, id, value);
        const after = this._data[id] || 0;
        if (before !== after && (typeof after === 'number' || typeof after === 'string')) queue('va', id, after);
    };

    const _ssSet = Game_SelfSwitches.prototype.setValue;
    Game_SelfSwitches.prototype.setValue = function (key, value) {
        const k = String(key);
        const before = !!this._data[k];
        _ssSet.call(this, key, value);
        if (before !== !!value) {
            if (value) World.mine.add('ss' + k); else World.mine.delete('ss' + k);
            queue('ss', k, value ? 1 : 0);
        }
    };

    //--- incoming -----------------------------------------------------------

    function apply(kind, key, value) {
        if (kind === 'sw') {
            if (!swShared(key) || World.demoted.has('sw' + key)) return false;
            if (key === 2748 && value && $gameSwitches._data[1847]) return false;
            if (key === 1899 && value && $gameSwitches._data[1893]) return false;
            if (!!$gameSwitches._data[key] === !!value) return false;
            $gameSwitches._data[key] = !!value;
            if (key === 1847 && value && $gameSwitches._data[2748]) $gameSwitches._data[2748] = false;
            if (key === 1893 && value && $gameSwitches._data[1899]) $gameSwitches._data[1899] = false;
        } else if (kind === 'va') {
            if (!worldVa.has(key) || World.demoted.has('va' + key)) return false;
            if (($gameVariables._data[key] || 0) === value) return false;
            $gameVariables._data[key] = value;
        } else if (kind === 'ss') {
            key = String(key);
            if ((Coop._localEvents && Coop._localEvents.has(key.split(',').slice(0, 2).join(','))) || ssLocal(key) || World.demoted.has('ss' + key)) return false;
            if (Coop.mapDiffers(Number(key.split(',')[0]))) return false;
            if (!!$gameSelfSwitches._data[key] === !!value) return false;
            if (value) $gameSelfSwitches._data[key] = true; else delete $gameSelfSwitches._data[key];
        } else if (kind === 'el') {
            return applyEl(key, value);
        } else if (kind === 'fs') {
            // Kept for its floor; this game's switch only when that is where it stands.
            key = String(key);
            const [mapId, id] = floorOf(key);
            if (!World.isShared('fs', key)) return false;
            if (value) World.fs[key] = 1; else delete World.fs[key];
            if (!$gameMap || $gameMap.mapId() !== mapId || !!$gameSwitches._data[id] === !!value) return false;
            $gameSwitches._data[id] = !!value;
        } else return false;
        return true;
    }

    Coop.on('w', function (msg) {
        if (!World.live || !window.$gameSwitches) return;
        let changed = false;
        for (const [kind, key, value] of msg.w) {
            // One of ours to it is on the way: the room puts that one after this.
            if (inFlight.has(kind + key)) continue;
            if (claimed(kind, key, value)) continue;
            // Only a write that changed it makes it theirs: both pulling the lever at once, both ride.
            if (apply(kind, key, value)) { changed = true; World.mine.delete(mineKey(kind, key)); }
        }
        if (changed) {
            World._remoteChanged = true;
            $gameMap.requestRefresh();
        }
    });

    // If a remote switch/self-switch turns the local player's tile solid (or boxes
    // them in) after a map refresh, nudge them to the nearest free walkable tile.
    let pendingNudgeMap = 0;
    let wasFreeOnMap = false;
    const _nudgeMapTerminate = Scene_Map.prototype.terminate;
    Scene_Map.prototype.terminate = function () {
        wasFreeOnMap = !!(World.live && window.$gameMap && window.$gamePlayer && Coop.playerTrappedInSolid && !Coop.playerTrappedInSolid());
        _nudgeMapTerminate.call(this);
    };
    const _nudgeMapSetup = Game_Map.prototype.setup;
    Game_Map.prototype.setup = function (mapId) {
        World._remoteChanged = false;
        _nudgeMapSetup.call(this, mapId);
    };
    const _nudgeMapRefresh = Game_Map.prototype.refresh;
    Game_Map.prototype.refresh = function () {
        const remote = !!World._remoteChanged;
        World._remoteChanged = false;
        const onMap = remote && World.live && SceneManager._scene instanceof Scene_Map && window.$gamePlayer && Coop.playerTrappedInSolid;
        const wasFree = onMap && !Coop.playerTrappedInSolid();
        _nudgeMapRefresh.call(this);
        if (wasFree && Coop.playerTrappedInSolid()) {
            if (!Coop.nudgeOutOfSolid(false)) pendingNudgeMap = this.mapId();
        } else if (remote && World.live && !(SceneManager._scene instanceof Scene_Map) && wasFreeOnMap && this.mapId()) {
            pendingNudgeMap = this.mapId();
        }
    };
    const _nudgeMapUpdate = Scene_Map.prototype.update;
    Scene_Map.prototype.update = function () {
        _nudgeMapUpdate.call(this);
        if (pendingNudgeMap && window.$gameMap && pendingNudgeMap !== $gameMap.mapId()) pendingNudgeMap = 0;
        if (pendingNudgeMap && World.live && this.isActive() && !SceneManager.isSceneChanging()
            && !Coop.battle && !Coop.dead && !$gamePlayer.isTransferring() && !$gameMap.isEventRunning()
            && !$gamePlayer.isMoveRouteForcing()) {
            pendingNudgeMap = 0;
            if (Coop.nudgeOutOfSolid && !Coop.nudgeOutOfSolid(false) && Coop.playerTrappedInSolid && Coop.playerTrappedInSolid() && Coop.toast) {
                Coop.toast('Blocked by a newly solid tile. Press Ctrl+Shift+U to get unstuck.', 7000);
            }
        }
    };

    Coop.on('demote', function (msg) {
        World.demoted.add(msg.key);
    });

    //--- whose scene --------------------------------------------------------
    // A scene that starts by itself (autorun, parallel) because of a world
    // flag someone else turned on, and that acts on the player (moves them,
    // starts a fight, changes the party or their body, ends the game), is
    // theirs: it plays on their machine, and what it changes reaches
    // everyone from there. Played here as well, the elevator took a partner
    // anywhere on the map along, and Trortur's table killed whoever else was
    // there, then anyone who walked in later.
    World.mine = new Set(); // 'sw12', 'ss1,5,A': world flags this machine turned on itself
    const ACTS = new Set([201, 353, 301, 129, 311, 312, 313, 314, 315, 321, 322, 126, 127, 128]);
    // The same done from a script line.
    const ACTS_SCRIPT = /reserveTransfer|Scene_Gameover|addActor|removeActor|gainItem|loseItem|BattleManager\.setup|setHp|addState|changeEquip|\$gamePlayer\.(locate|setPosition|moveStraight|moveDiagonally|jump|forceMoveRoute)/;
    const actsMemo = new WeakMap();
    function actsOnPlayer(list, seen) {
        if (!list) return false;
        if (actsMemo.has(list)) return actsMemo.get(list);
        const top = !seen;
        seen = seen || new Set();
        if (seen.has(list)) return false; // a common event calling itself: answered where it began
        seen.add(list);
        let yes = false;
        for (const c of list) {
            if (ACTS.has(c.code) || ((c.code === 355 || c.code === 655) && ACTS_SCRIPT.test(String(c.parameters[0])))) { yes = true; break; }
            // A move route on the player walks them (the lift's arrival walks its rider
            // out: played here too, it walked the partner, and its own copy of the ride
            // mixed with the rider's reports and left the cage hanging a tile up, 10/21).
            if (c.code === 205 && c.parameters[0] === -1) { yes = true; break; }
            const ce = c.code === 117 && $dataCommonEvents[c.parameters[0]];
            if (ce && actsOnPlayer(ce.list, seen)) { yes = true; break; }
        }
        if (yes || top) actsMemo.set(list, yes); // a "no" is final only when worked out from the top
        return yes;
    }
    // A step of such a scene acts too, though it only waits and sets the next flag (the Beacon of the
    // Depths: run by a bystander too, its tint and light stayed on their screen for good, since the last
    // step, which acts, is not theirs to undo them; the Girl's question at the pit: whoever answered first
    // got the god's fight, and if they lost it the one she spoke to stood there with no way on).
    function setsOn(list, mapId, eventId) {
        const on = { sw: new Set(), letters: new Set() };
        const seen = new Set();
        (function walk(cmds) {
            if (!cmds || seen.has(cmds)) return;
            seen.add(cmds);
            for (const c of cmds) {
                if (c.code === 121 && c.parameters[2] === 0) { for (let id = c.parameters[0]; id <= c.parameters[1]; id++) if (World.isShared('sw', id)) on.sw.add(id); }
                else if (c.code === 123 && c.parameters[1] === 0 && World.isShared('ss', [mapId, eventId, c.parameters[0]].join(','))) on.letters.add(c.parameters[0]);
                else if (c.code === 117) { const ce = $dataCommonEvents[c.parameters[0]]; if (ce) walk(ce.list); }
            }
        })(list);
        return on;
    }
    let leadsMemo = new WeakMap();
    function leadsToActing(page, mapId, eventId, seen) {
        if (leadsMemo.has(page)) return leadsMemo.get(page);
        if (seen.has(page)) return false; // a loop of steps: answered where it began
        seen.add(page);
        const top = seen.size === 1;
        let yes = actsOnPlayer(page.list);
        if (!yes && window.$dataMap && $dataMap.events) {
            const on = setsOn(page.list, mapId, eventId);
            for (const data of $dataMap.events) {
                if (!data || yes) continue;
                for (const next of data.pages) {
                    if (next === page || (next.trigger !== 3 && next.trigger !== 4)) continue;
                    const c = next.conditions;
                    const opens = (c.switch1Valid && on.sw.has(c.switch1Id)) || (c.switch2Valid && on.sw.has(c.switch2Id))
                        || (data.id === eventId && c.selfSwitchValid && on.letters.has(c.selfSwitchCh));
                    if (opens && leadsToActing(next, mapId, data.id, seen)) { yes = true; break; }
                }
            }
        }
        if (yes || top) leadsMemo.set(page, yes); // a "no" is final only when worked out from the top
        return yes;
    }
    Coop.on('census', function () { leadsMemo = new WeakMap(); });
    // The last scenes of the end game belong to whoever stands there alone. Le'garde waits on the next plane
    // for whoever sits on the chair next (M140 EV4: else that player stands there unseen with no menu and the
    // chair is shut for good), the Void's arrival sets its visitor down, and the god's fight at the pit must
    // still be there when the one who started it fell or left.
    const WHOEVER_IS_THERE = new Set(['140,4', '140,18', '142,24', '142,26', '142,70', '125,320', '146,320', '160,483', '160,485', '185,483', '185,485']);
    // The shared flags a page stands on say whose scene it is (a private one is only this machine's state).
    function sharedFlags(mapId, eventId, page) {
        const c = page.conditions;
        const flags = [];
        if (c.switch1Valid) flags.push(['sw', c.switch1Id]);
        if (c.switch2Valid) flags.push(['sw', c.switch2Id]);
        if (c.selfSwitchValid) flags.push(['ss', [mapId, eventId, c.selfSwitchCh].join(',')]);
        return flags.filter(([kind, key]) => World.isShared(kind, key));
    }
    // Not only while in the world: a save being loaded is out of it until it is back in.
    World.othersScene = function (ev) {
        const page = ev.page();
        if (!page || (page.trigger !== 3 && page.trigger !== 4)) return false;
        if (WHOEVER_IS_THERE.has(ev._mapId + ',' + ev._eventId) && !Coop.peersHere().length) return false;
        const shared = sharedFlags(ev._mapId, ev._eventId, page);
        if (!shared.length || shared.some(([kind, key]) => World.mine.has(kind + key))) return false;
        return leadsToActing(page, ev._mapId, ev._eventId, new Set());
    };
    // The page an event's interpreter was started on. The event can turn to another page while that one still
    // runs (its own write flips it), and Show Choices swaps the running list for a copy (HIME_LargeChoices),
    // so the page is noted when the interpreter is set up. Its number, not the page: a running parallel
    // page's interpreter goes into the save, and the page would take its whole list along.
    const _interpSetup = Game_Interpreter.prototype.setup;
    Game_Interpreter.prototype.setup = function (list, eventId) {
        _interpSetup.call(this, list, eventId);
        const data = this._depth === 0 && this._eventId > 0 && window.$dataMap && $dataMap.events && $dataMap.events[this._eventId];
        this._coopPage = data ? data.pages.findIndex((p) => p.list === list) : -1;
    };
    // The outermost interpreter running now (a called common event runs inside its caller's).
    const _interpUpdate = Game_Interpreter.prototype.update;
    Game_Interpreter.prototype.update = function () {
        if (this._depth > 0) return _interpUpdate.call(this);
        const was = World._running;
        World._running = this;
        try { return _interpUpdate.call(this); } finally { World._running = was; }
    };
    // A step of this player's own scene: a page that started by itself (autorun or parallel) and stands on a
    // shared flag of this player's, with none of anyone else's. A page on private flags alone (an arrow in
    // flight, a bed) says nothing about whose scene it is.
    function ownChain() {
        const it = World._running;
        const data = it && it._coopPage >= 0 && it._mapId === $gameMap.mapId() && $dataMap.events[it._eventId];
        const page = data && data.pages[it._coopPage];
        if (!World.live || !page || (page.trigger !== 3 && page.trigger !== 4)) return false;
        const shared = sharedFlags(it._mapId, it._eventId, page);
        return shared.length > 0 && shared.every(([kind, key]) => World.mine.has(kind + key));
    }
    // A latch that means "a fight just ended and a scene is due" (census.dueScenes).
    function duePage(ev) {
        // A save loading: the events stand there before their map's data does.
        const page = ev && mapReady() && ev.event() ? ev.page() : null;
        const ids = World.census && World.census.dueScenes;
        if (!page || !ids || !ids.length) return false;
        const c = page.conditions;
        return (c.switch1Valid && ids.indexOf(c.switch1Id) >= 0) || (c.switch2Valid && ids.indexOf(c.switch2Id) >= 0);
    }
    // From the moment a save is restored until the server says which run this is,
    // that scene must not start: the answer can be "someone else's run".
    function dueHeld(ev) {
        return !World.live && (World._entering || World._holdDue) && duePage(ev);
    }
    const _checkAuto = Game_Event.prototype.checkEventTriggerAuto;
    Game_Event.prototype.checkEventTriggerAuto = function () {
        if (this._trigger === 3 && (World.othersScene(this) || dueHeld(this))) return;
        _checkAuto.call(this);
    };
    const _updateParallel = Game_Event.prototype.updateParallel;
    Game_Event.prototype.updateParallel = function () {
        if (this._interpreter && !this._interpreter.isRunning() && (World.othersScene(this) || dueHeld(this))) return;
        _updateParallel.call(this);
    };
    // A save taken in the middle of one of these: joining must not finish it.
    function stopDueRunning() {
        // The world reply can land while the map file is still loading: the
        // pages are judged once it is in, before the first map update runs them.
        if (!mapReady()) { owedStop = true; return false; }
        let stopped = false;
        const halt = (interp, ev) => {
            if (!interp || !interp.isRunning() || !duePage(ev)) return;
            interp.clear();
            if (ev) ev._starting = false;
            stopped = true;
        };
        const map = $gameMap;
        if (map._interpreter) halt(map._interpreter, map.event(map._interpreter.eventId()));
        for (const ev of map.events()) halt(ev._interpreter, ev);
        return stopped;
    }

    //--- entering the world -------------------------------------------------
    // Until the game's own START switch turns on, the player is in the title
    // screen or the intro and nothing is shared. At that moment this machine
    // either founds the world (first one in) or adopts the one already there.

    // The game keeps a character's body, hunger and death in flags named
    // after the character. Two players as the same protagonist would be
    // writing over each other, so the second one stays out of the shared world.
    const STARTED_AS = [661, 662, 663, 664];
    function sameCharacterAs() {
        const mine = STARTED_AS.filter((id) => $gameSwitches.value(id));
        if (!mine.length) return '';
        for (const peer of Coop.others()) {
            // A player under this one's own name is this tab's old line, which the host has
            // not yet noticed is dead (back within seconds of a drop); this name replaces it.
            if (Coop.name && String(peer.name).toLowerCase() === Coop.name.toLowerCase()) continue;
            // Someone in the credits of a finished run (the ending map, 86) plays nobody in this one.
            if (peer.m === 86) continue;
            if (peer.st && peer.st !== 'title' && peer.ini && peer.ini.some((id) => mine.indexOf(id) >= 0)) return peer.name;
        }
        return '';
    }

    // How this player comes to the world, which decides what the server allows:
    //   new   a new game (or a save from before the dungeon)
    //   load  a save file
    //   park  carrying on after a dropped connection
    //   again the same session reconnecting
    World._how = 'new';

    // This player's save slots from one run, by the moment each was saved.
    World.slotsOf = function (runId) {
        const out = {};
        if (!runId) return out;
        const all = DataManager.loadGlobalInfo() || [];
        let learned = false;
        all.forEach(function (info, slot) {
            if (!info || info.coopRun !== runId) return;
            if (info.coopStamp === undefined) {
                // Saved before slots were labelled with their moment; the file itself knows.
                let json = '';
                try { json = StorageManager.load(slot) || ''; } catch (e) { /* unreadable: leave it out */ }
                const m = /"coop":\{[^{}]*"stamp":(\d+)/.exec(json);
                info.coopStamp = m ? Number(m[1]) : 0;
                learned = true;
            }
            if (info.coopStamp) out[info.coopStamp] = slot;
        });
        if (learned) DataManager.saveGlobalInfo(all);
        return out;
    };

    World.when = function (stamp) {
        return new Date(stamp).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    };

    // The run someone else is playing right now, while this player is still at the title.
    World.on = null;
    let heldRules = null;
    Coop.on('online', function () { World.on = null; });
    if (Coop.decides === undefined) Coop.decides = false; // set from nameok, which can beat this file (null: a line up, no nameok yet)
    Coop.on('nameok', function (msg) {
        World.on = msg.run || null;
        Coop.decides = !!msg.decides;
        // Their saved run options are the run's, from here on. A joiner's ticks are not.
        Coop.sendRules();
    });
    // The host person moved (two on the host's PC, the first gone). The run's options stay as they are: their
    // Options show them, theirs to change from here on. Their own saved ones may be from before the first changed
    // one, so they are not sent (nameok's, the run's first word, are). Taken before deciding: no send.
    Coop.on('decides', function (msg) {
        if (msg.on && !Coop.decides && window.ConfigManager) {
            ConfigManager.coopBalance = Coop.rules.balance;
            ConfigManager.coopLoot = Coop.rules.loot;
            ConfigManager.coopHexen = Coop.rules.hexen;
        }
        Coop.decides = !!msg.on;
        Coop.mayDecide = false;
        if (!Coop.decides && heldRules) {
            const r = heldRules;
            heldRules = null;
            setRules(r, false);
        }
    });
    Coop.on('run', function (msg) { World.on = msg.run || null; });

    World.enter = function () {
        // Already in, or a world? is already out. This sends nothing, so a due
        // scene must not stay held when that answer is not coming.
        if (World.live || World._entering) {
            if (World.live || !Coop.connected) {
                World._holdDue = false;
                if (!Coop.connected) World._entering = false;
            }
            return;
        }
        const clash = sameCharacterAs();
        World.sameAs = clash;
        if (clash) {
            World._holdDue = false;
            Coop.note('not joining the shared world: same character as ' + clash);
            if (Coop.toast) Coop.toast(clash + ' is already playing this character, so you are on your own in this game. Start again as someone else to play together.', 14000);
            return;
        }
        World._entering = true;
        Coop.send({
            t: 'world?', runId: World.runId, stamp: World.loadedStamp || 0, how: World._how,
            ini: STARTED_AS.filter((id) => $gameSwitches.value(id)),
            have: World._how === 'load' ? Object.keys(World.slotsOf(World.runId)).map(Number) : [],
            dead: !!Coop.deadFromSave,
            lead: World.lead ? 1 : 0, // a test's bot playing by itself (tools/bot-page.js); a partner never founds a run
            rules: myRules(), // the room takes only the host's
        });
        if (!Coop.connected) { World._entering = false; World._holdDue = false; } // offline: play alone, sync on reconnect
    };

    function localShared() {
        const out = [];
        const sw = $gameSwitches._data, va = $gameVariables._data, ss = $gameSelfSwitches._data;
        for (const id of worldSw) if (sw[id] && swShared(id)) out.push(['sw', id, 1]);
        for (const id of worldVa) if (va[id]) out.push(['va', id, va[id]]);
        for (const k in ss) if (ss[k] && World.isShared('ss', k)) out.push(['ss', k, 1]);
        for (const k in World.el) if (World.isShared('el', k)) out.push(['el', k, World.el[k].slice()]);
        for (const k in World.fs) if (World.isShared('fs', k)) out.push(['fs', k, 1]);
        return out;
    }

    Coop.on('worldbusy', function () {
        World._entering = false;
        World._holdDue = false;
        World.otherRun = true;
        if (Coop.toast) Coop.toast('The others are in a different run, so you are playing this save alone. Load the save you share with them, or start a new game, to join.', 12000);
    });

    // The server took someone else as this protagonist a moment earlier.
    Coop.on('worldclash', function (msg) {
        World._entering = false;
        World._holdDue = false;
        World.sameAs = msg.name;
        if (Coop.toast) Coop.toast(msg.name + ' is already playing this character, so you are on your own in this game. Start again as someone else to play together.', 14000);
    });

    // Loading a save into a run this player has already been part of would
    // bring back a body from the past: alive again, holding things they have
    // since handed over. The run has to end, or they come back as someone new.
    Coop.on('worldstale', function (msg) {
        World._entering = false;
        World._holdDue = false;
        const others = (msg.others || []).join(' and ') || 'the others';
        if (Coop.toast) Coop.toast('That save is from earlier in a run ' + others + ' still ' + ((msg.others || []).length === 1 ? 'is' : 'are') + ' playing, so it cannot be loaded into it. Start a new character to rejoin them, or load it together once everyone has stopped.', 16000);
        World._bounce = true; // back to the title, once the scene now loading has settled
    });

    // Loaded dead, with nobody alive in the run yet: ask again until someone is.
    Coop.on('worldwait', function () {
        World._entering = false;
        World.waiting = true;
        clearTimeout(World._waitTimer);
        World._waitTimer = setTimeout(function () {
            if (World.waiting && !World.live && Coop.deadFromSave && Coop.connected) World.enter();
        }, 2500);
    });

    // In before the host: their game decides which run this is. Asked again
    // until they have started or continued one.
    World.hostWait = '';
    Coop.on('worldhost', function (msg) {
        World._entering = false;
        if (World.hostWait !== msg.by && Coop.toast) Coop.toast('Waiting for ' + msg.by + ' to start or continue a game. You join their run once they do.', 9000);
        World.hostWait = msg.by;
        clearTimeout(World._hostTimer);
        World._hostTimer = setTimeout(function () {
            // (Not from the title: an answer that came in after the game was left asks for nothing.)
            if (World.hostWait && !World.live && Coop.connected && !(SceneManager._scene instanceof Scene_Title)) World.enter();
        }, 2500);
    });
    Coop.on('run', function () { if (World.hostWait && !World.live && Coop.connected) World.enter(); });

    // The others carried this run on from a different save than the one just
    // loaded. If this player has theirs from that same moment it is loaded
    // in its place; if all they have is from later, they cannot come in.
    Coop.on('worldwhen', function (msg) {
        World._entering = false;
        World._holdDue = false;
        const slot = msg.swap && !World._swapped ? World.slotsOf(msg.runId)[msg.stamp] : 0;
        if (slot) {
            World._swapped = true;
            World._reload = slot;
            // Said now, and again once the right save is in, so it is not talked over.
            World._resumeNote = msg.by + ' has carried this run on from the save of ' + World.when(msg.stamp) + '.\nYou are on yours from that same moment (slot ' + slot + ').';
            if (Coop.toast) Coop.toast(World._resumeNote, 9000);
            return;
        }
        if (Coop.toast) Coop.toast(msg.by + ' has carried this run on from an earlier save (' + World.when(msg.stamp) + ') than yours, and you have none from then.\nAsk them to load the later one, or start a new character to join.', 16000);
        World._bounce = true;
    });

    // The ask threw on the host. Saying nothing left this page "entering", in the dungeon, looking like co-op (11/22).
    Coop.on('worldfail', function (msg) {
        const why = String(msg && msg.why || 'something went wrong').slice(0, 180);
        const text = 'Could not enter the shared world (' + why + '). You are back at the title.';
        if (World.live) { try { Coop.send({ t: 'leftworld' }); } catch (e) { /* still leaving */ } }
        World.live = false;
        World._entering = false;
        World._holdDue = false;
        World.hostWait = '';
        World.waiting = false;
        World._bringBy = 0;
        if (Coop.toast) Coop.toast(text, 9000);
        Coop.note(text);
        World._bounce = true;
    });

    // The run the others were in has ended; a player who was shut out of it tries again.
    Coop.on('runover', function () {
        World.on = null;
        if (World.otherRun && window.$gameSwitches && $gameSwitches.value(START)) {
            World.otherRun = false;
            World.enter();
        }
    });

    // The run options: Balance changes and Instanced loot. The host's saved choices
    // (pointer.js keeps them with the game's options) are the run's.
    function myRules() {
        const c = window.ConfigManager || {};
        return { balance: c.coopBalance !== false, loot: c.coopLoot === true, hexen: c.coopHexen === true };
    }
    // Said to everyone when the host changes one during the run (Options, General). Only then: the
    // defaults a restarted server says on the way back in are no change of the host's (Grok 11/14).
    const RULE_SAID = {
        loot: ['Instanced loot is off: an emptied chest stays empty for everyone.', 'Instanced loot is on: from now on, each of you finds your own loot.'],
        balance: ['Balance changes are off.', 'Balance changes are on.'],
        hexen: ['Hexen anywhere is off.', 'Hexen anywhere is on: open it from the menu or press H on the map.'],
    };
    function setRules(r, say) {
        const wasOwn = Coop.rules.loot;
        const said = [];
        for (const name in Coop.rules) {
            if (typeof r[name] !== 'boolean') continue;
            if (r[name] !== Coop.rules[name]) said.push(RULE_SAID[name][+r[name]]);
            Coop.rules[name] = r[name];
        }
        if (say && said.length && World.live && Coop.toast) Coop.toast(said.join(' '), 6000);
        if (wasOwn !== Coop.rules.loot) shareMemo = new WeakMap(); // which lists write a shared flag moved
        if (Coop.setBalance) Coop.setBalance(Coop.rules.balance);
        // Instanced loot turned off: what this player took is taken for everyone from here on, so
        // the shared world is the same on every machine again (Grok g16).
        if (wasOwn && !Coop.rules.loot && World.live && window.$gameSelfSwitches) {
            for (const k of lootSs) if ($gameSelfSwitches._data[k]) queue('ss', k, 1);
            for (const id of lootSw) if ($gameSwitches._data[id]) queue('sw', id, 1);
        }
    }
    // The host's machine: its choices become the run's, and the room is told.
    Coop.sendRules = function () {
        if (!(Coop.canEditRules ? Coop.canEditRules() : Coop.decides)) return;
        setRules(myRules(), true);
        if (Coop.connected) Coop.send({ t: 'rules', rules: myRules() });
    };
    // The room's word, except on the host's own machine: a restarted server forgets, and
    // says the defaults until told again. The host's saved choices stand and are sent back.
    // Before this line's nameok, whose they are is not known yet: kept until it comes (Grok 11/14).
    function roomRules(r, say) {
        if (!r || typeof r !== 'object') return;
        if (Coop.decides === null) { heldRules = r; if (!Coop.mayDecide) setRules(r, false); return; }
        if (!Coop.decides) { setRules(r, say); return; }
        const mine = myRules();
        setRules(mine, say);
        if (Object.keys(mine).some((name) => r[name] !== mine[name])) Coop.send({ t: 'rules', rules: mine });
    }
    Coop.on('rules', function (msg) { roomRules(msg.rules, true); });
    // Named: the room's word kept till now is a joiner's to take (the host's own were just sent).
    Coop.on('nameok', function () { const r = heldRules; heldRules = null; if (r && !Coop.decides) setRules(r); });
    if (Coop.helloRules) roomRules(Coop.helloRules, false);

    function holdsRecruit(id) {
        const actor = (World.census.recruits || {})[id];
        if (!actor || !window.$gameParty || $gameParty._actors.indexOf(actor) < 0) return false;
        return actor !== $gameParty._actors[0];
    }

    Coop.on('world', function (msg) {
        roomRules(msg.rules); // first: Instanced loot decides which of these facts are shared
        World._entering = false;
        World._holdDue = false;
        World.otherRun = false;
        if (!window.$gameSwitches) return;
        const wasRun = World.runId;
        World.runId = msg.runId;
        World._how = 'again';
        World.loadedStamp = 0; // from here on the world is the live one, not a save's
        World.waiting = false;
        World.hostWait = '';
        World._swapped = false;
        World.on = null; // in it now; nothing to be pointed at
        const server = msg.world;
        let changed = false;
        // A character brought from another run: none of that run's world flags are this machine's doing here.
        if (msg.other) World.mine.clear();
        // Whose flags they were was only a guess; what the run already has is the run's.
        if (World.mineGuessed && !msg.founded) for (const kind of ['sw', 'ss', 'fs']) for (const key in server[kind] || {}) World.mine.delete(mineKey(kind, key));
        World.mineGuessed = false;
        for (const kind of ['sw', 'va', 'ss', 'el', 'fs']) {
            const table = server[kind] || {};
            for (const key in table) {
                const k = kind === 'ss' || kind === 'el' || kind === 'fs' ? key : Number(key);
                // A line that dropped mid-ride: the off held back in 'w' is held back here too.
                if (claimed(kind, k, table[key])) continue;
                if (apply(kind, k, table[key])) { changed = true; World.mine.delete(mineKey(kind, k)); }
            }
        }
        let mine = [];
        if (msg.mode === 'join') {
            // Arriving in someone else's world: it is exactly what the server
            // says it is. Anything this machine believed beyond that is dropped.
            for (const [kind, key, value] of localShared()) {
                if (server[kind] && key in server[kind]) continue;
                if (kind === 'el' && wasRun === msg.runId) { mine.push([kind, key, value]); continue; }
                if (kind === 'sw' && holdsRecruit(key)) { mine.push([kind, key, value]); continue; }
                if (claimed(kind, key, 0)) continue;
                if (apply(kind, key, 0)) { changed = true; World.mine.delete(mineKey(kind, key)); }
            }
            if (mine.length) sendWrites(mine);
            // A carried "the scene is due" latch would autorun here and pay
            // everyone again. The founder's own, and a reconnect's, still is.
            if (stopDueRunning()) changed = true;
            for (const id of (World.census.dueScenes || [])) {
                World.mine.delete('sw' + id);
                if ($gameSwitches._data[id]) { $gameSwitches._data[id] = false; changed = true; }
            }
        } else {
            // Founding it, or back after a dropped line: what this machine
            // knows and the server does not is contributed.
            mine = localShared().filter(([kind, key]) => !(server[kind] && key in server[kind]));
            if (mine.length) sendWrites(mine);
        }
        // Out of the world it kept its own across doors: from here on, the floor it stands on as the run has it.
        if (window.$gameMap && showFloor($gameMap.mapId())) changed = true;
        World.live = true;
        World.cut = false;
        if (changed && window.$gameMap) {
            World._remoteChanged = true;
            $gameMap.requestRefresh();
        }
        Coop.note((msg.founded ? 'founded the world' : 'joined the world') + ' (' + mine.length + ' facts contributed)' + (msg.other ? ', brought from another run' : ''));
        // Where they stood was in the other run's world: they come in beside the others (bringOver).
        if (msg.other) {
            World._bringBy = Date.now() + 15000;
            if (Coop.toast) Coop.toast('You brought ' + ($gameParty.leader() ? $gameParty.leader().name() : 'your character') + ' from another run: level, gear and items came along. The world and story are this run\'s; that run\'s progress stays behind.', 12000);
        }
        Coop.emit('entered', msg);
    });

    // Someone who brought a character from another run is set down beside someone already in this one
    // (the host first), as soon as there is somebody on a map to stand beside.
    // No deadline: a fight longer than 15 seconds used to leave them on the other run's map (11/22).
    World._bringBy = 0;
    setInterval(function () {
        if (!World._bringBy || !World.live) return;
        const scene = SceneManager._scene;
        if (!(scene instanceof Scene_Map) || !scene.isActive() || $gamePlayer.isTransferring() || $gameMessage.isBusy() || $gameMap.isEventRunning()) return;
        // A fight still has a place on the map. Stand there, beside it.
        const here = (p) => p.m > 0 && p.m !== 86 && ['map', 'event', 'menu', 'battle'].includes(p.st);
        const others = Coop.others().filter(here);
        const by = others.find((p) => p.id === (Coop.lobby && Coop.lobby.host)) || others[0];
        if (!by) return;
        World._bringBy = 0;
        Coop.note('brought from another run: set down beside ' + by.name + ' on map ' + by.m);
        Coop.transferTo(by, 2);
    }, 250);

    Coop.on('online', function (msg) {
        if (msg) roomRules(msg.rules);
        // Reconnected mid-game: resync from the server's copy.
        if (window.$gameSwitches && $gameSwitches.value(START) && !World.otherRun && !(SceneManager._scene instanceof Scene_Title)) {
            World.live = false;
            World._entering = false;
            World.enter();
        } else {
            // Not asking again. Whatever was in flight died with the old line.
            World._entering = false;
            World._holdDue = false;
        }
    });

    // Back, but not into this world: fights from here on are this player's own.
    for (const t of ['worldbusy', 'worldclash', 'worldstale', 'worldwait', 'worldwhen', 'worldhost']) Coop.on(t, function (msg) {
        World.cut = false;
        if (t !== 'worldhost') World.hostWait = '';
        if (t !== 'worldhost' && t !== 'worldwait') Coop.note('not let into the run: ' + t + (msg && msg.name ? ' (' + msg.name + ')' : ''));
    });

    Coop.on('offline', function () {
        World.cut = World.live || !!World.cut;
        World.live = false;
        // That line's answers are lost with it; what the room has, the next 'world' says.
        World._out = [];
        inFlight.clear();
        batches = [];
    });

    World.leave = function () {
        World.cut = false;
        World.hostWait = '';
        World.otherRun = false;
        World.sameAs = '';
        World._bringBy = 0; // left the run: nowhere left to be set down
        // A walk still in progress keeps the last tile it landed on, including
        // when this player leaves the run before the route finishes.
        if ($gameSystem) flushPending(true);
        if (World.live) World.flush();
        if (World.live) Coop.send({ t: 'leftworld' });
        World.live = false;
        World.waiting = false;
        World._entering = false;
        World._out = [];
        voidNoLegardeSince = 0;
    };

    // A fresh game or a loaded one starts unsynced.
    const _setupNewGame = DataManager.setupNewGame;
    DataManager.setupNewGame = function () {
        World.mineGuessed = false;
        World.leave();
        World.el = {};
        World.fs = {};
        World.runId = '';
        World.mine.clear();
        claims.clear();
        World._how = 'new';
        World._swapped = false;
        _setupNewGame.call(this);
    };

    const _makeSaveContents = DataManager.makeSaveContents;
    DataManager.makeSaveContents = function () {
        const contents = _makeSaveContents.call(this);
        const el = {};
        for (const k in World.el) {
            const p = World.el[k];
            if (Array.isArray(p) && p.length === 3) el[k] = [p[0], p[1], p[2]];
        }
        contents.coop = { runId: World.runId, stamp: World.saveStamp || 0, name: Coop.name, dead: !!Coop.dead, mine: Array.from(World.mine), el: el, fs: Object.keys(World.fs) };
        return contents;
    };

    const _extractSaveContents = DataManager.extractSaveContents;
    DataManager.extractSaveContents = function (contents) {
        World.leave();
        // Hold due-scene autoruns across the restore: the map can refresh
        // before the server has said whether this save is joining a run.
        World._holdDue = true;
        _extractSaveContents.call(this, contents);
        World.runId = contents.coop ? contents.coop.runId : '';
        // An older save does not say whose flags were whose: all of them its player's, as they were then.
        World.mineGuessed = !(contents.coop && contents.coop.mine);
        claims.clear();
        World.mine = new Set(contents.coop && contents.coop.mine ? contents.coop.mine
            : $gameSwitches._data.map((on, id) => (on ? 'sw' + id : '')).filter(Boolean).concat(Object.keys($gameSelfSwitches._data).map((k) => 'ss' + k)));
        World.loadedStamp = contents.coop ? contents.coop.stamp : 0;
        World._how = World._nextHow || 'load';
        World._nextHow = '';
        World.el = {};
        const kept = contents.coop && contents.coop.el;
        if (kept) for (const k in kept) {
            const p = kept[k];
            if (Array.isArray(p) && p.length === 3 && Number.isInteger(p[0]) && Number.isInteger(p[1]) && Number.isInteger(p[2])) World.el[k] = [p[0], p[1], p[2]];
        } else {
            // From before locations were shared: the plugin's table has them, among every wanderer.
            const home = World.census.kept || {};
            const saved = ($gameSystem && $gameSystem._savedEventLocations) || {};
            for (const k in home) {
                const p = saved[k];
                if (p && (p[0] !== home[k][0] || p[1] !== home[k][1])) World.el[k] = [p[0], p[1], p[2]];
            }
        }
        // Every floor's switches as the save kept them (a run carried on from saves alone still has her out on
        // the floor nobody saved on, Grok 11/17). Its own switches are no word on its floor: a game that took a
        // door while its line was down still shows the floor it left (Grok, round 2); the way back in sets them.
        World.fs = {};
        const floors = contents.coop && contents.coop.fs;
        if (Array.isArray(floors)) {
            for (const k of floors) if (/^\d+,\d+$/.test(k)) World.fs[k] = 1;
        } else {
            // From before floors were kept: the floor the save stands on, as its switches show.
            const here = $gameMap.mapId();
            if (here) for (const id of floorSw) if ($gameSwitches._data[id]) World.fs[here + ',' + id] = 1;
        }
        if ($gameSwitches.value(START)) World.enter();
        else World._holdDue = false;
    };

    const _sceneUpdate = SceneManager.updateScene;
    SceneManager.updateScene = function () {
        _sceneUpdate.call(this);
        World.flush();
        checkVoidLegarde();
        if (World._bounce && this.isCurrentSceneStarted() && !this.isSceneChanging()) {
            World._bounce = false;
            if (!(this._scene instanceof Scene_Title)) this.goto(Scene_Title);
        }
        if (World._reload && this.isCurrentSceneStarted() && !this.isSceneChanging()) {
            const slot = World._reload;
            World._reload = 0;
            if (DataManager.loadGame(slot)) {
                this.goto(Scene_Map);
                $gameSystem.onAfterLoad();
            } else {
                // The toast above already said this slot was loaded. It was not (11/22).
                World._resumeNote = '';
                const unread = 'Slot ' + slot + ' could not be read. Continue and pick it, or come in as someone new.';
                if (Coop.toast) Coop.toast(unread, 9000);
                Coop.note(unread);
                this.goto(Scene_Title);
            }
        }
    };

    // Used by the tests and the desync check: a short fingerprint of the
    // shared state as this machine sees it.
    World.fingerprint = function () {
        const parts = [];
        for (const id of worldSw) if ($gameSwitches._data[id] && swShared(id) && !World.demoted.has('sw' + id)) parts.push('s' + id);
        for (const id of worldVa) if ($gameVariables._data[id] && !World.demoted.has('va' + id)) parts.push('v' + id + '=' + $gameVariables._data[id]);
        for (const k of Object.keys($gameSelfSwitches._data).sort()) if (!ssLocal(k) && !World.demoted.has('ss' + k)) parts.push('x' + k);
        for (const k of Object.keys(World.el).sort()) {
            if (World.demoted.has('el' + k) || Coop.mapDiffers(Number(String(k).split(',')[0]))) continue;
            const p = World.el[k];
            if (p) parts.push('e' + k + '=' + p[0] + ':' + p[1] + ':' + p[2]);
        }
        for (const k of Object.keys(World.fs).sort()) if (World.isShared('fs', k)) parts.push('f' + k);
        return parts.join(';');
    };
})();
