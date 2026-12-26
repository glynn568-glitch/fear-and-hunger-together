//=============================================================================
// fh-coop: fixes for the base game and for running it in a browser tab.
//=============================================================================
(function () {
    // The freeze. The engine skips drawing while its skip counter is not
    // exactly zero, and sets that counter from a wall-clock difference. When
    // the clock steps backwards the counter goes negative, never returns to
    // zero, and the picture stops for good while the game runs on underneath.
    Graphics.render = function (stage) {
        if (this._skipCount <= 0) {
            const startTime = Date.now();
            if (stage) {
                this._renderer.render(stage);
                if (this._renderer.gl && this._renderer.gl.flush) this._renderer.gl.flush();
            }
            const elapsed = Date.now() - startTime;
            this._skipCount = Math.max(0, Math.min(Math.floor(elapsed / 15), this._maxSkip));
            this._rendered = true;
        } else {
            this._skipCount--;
            this._rendered = false;
        }
        this.frameCount++;
    };

    // When it starts, the engine pushes every element already on the page
    // behind its canvas. The co-op panels belong in front of it.
    const _modifyExisting = Graphics._modifyExistingElements;
    Graphics._modifyExistingElements = function () {
        const ours = Array.prototype.map.call(document.querySelectorAll('[id^="coop-"]'), (el) => [el, el.style.zIndex]);
        _modifyExisting.call(this);
        for (const [el, z] of ours) el.style.zIndex = z;
    };

    // A lost WebGL context (the browser's GPU process died, a driver reset, a long sleep) cannot be
    // drawn on again: Chrome hands back a new context, but the tilemap and the lighting keep objects
    // of the dead one and the picture stays black (11/27: Chrome's GPU process killed under the game,
    // with and without the scene rebuilt). So the page parks the player's place on the host, reloads,
    // and recover.js carries on from it without asking (test/gpulost.js). In a fight nothing is parked:
    // the drop rules of any dropped line apply. A third loss within ten minutes stops and says so,
    // rather than reloading for ever.
    window.addEventListener('load', function () {
        const canvas = Graphics._canvas;
        if (!canvas) return;
        // The losses of the last ten minutes, kept across this page's own reloads.
        const losses = function () {
            try { return JSON.parse(sessionStorage.getItem('fhcoop.gpulost') || '[]').filter((t) => Date.now() - t < 600000); } catch (err) { return []; }
        };
        // A browser not started by our launchers blocks WebGL for the page after a second GPU crash, and the
        // game comes back on its canvas renderer: the people on a black map (11/27). The park waits on the host.
        if (!Graphics.isWebGL()) {
            if (losses().length) {
                Graphics.printError('The browser switched its graphics off', 'Close the browser and open the game again to carry on from where you were.');
                SceneManager.stop();
            }
            return;
        }
        let gone = false;
        canvas.addEventListener('webglcontextlost', function (e) {
            e.preventDefault();
            if (gone) return;
            gone = true;
            const times = losses();
            AudioManager.stopAll();
            const inWorld = !!(window.Coop && Coop.world && Coop.world.live);
            const n = window.Coop && Coop.parkNow ? (Coop.parkNow() || Coop.parkNow('leaving')) : 0;
            SceneManager.stop();
            if (times.length >= 2) {
                Graphics.printError('The graphics driver keeps resetting', 'Reload this page to carry on from where you were.');
                return;
            }
            try {
                sessionStorage.setItem('fhcoop.gpulost', JSON.stringify(times.concat(Date.now())));
                sessionStorage.setItem('fhcoop.gpuback', JSON.stringify({ at: Date.now(), inWorld: inWorld }));
            } catch (err) { /* reloads all the same; the title then offers the park */ }
            if (window.Coop && Coop.note) Coop.note('graphics context lost: ' + (n ? 'place parked, ' : '') + 'reloading');
            const begin = Date.now();
            (function reload() {
                if (!n || (Coop._parkAck || 0) >= n || Date.now() - begin > 3000) location.reload();
                else setTimeout(reload, 100);
            })();
        });
    });

    // The game steps its logic 60 times a second but redraws on every
    // screen refresh. On a 240 Hz monitor that is the same picture drawn
    // four times over. Draw only when something has actually been stepped.
    let stepped = 0;
    let drawn = -1;
    const _updateScene = SceneManager.updateScene;
    SceneManager.updateScene = function () {
        stepped++;
        _updateScene.call(this);
    };
    const _renderScene = SceneManager.renderScene;
    SceneManager.renderScene = function () {
        if (stepped === drawn) return;
        drawn = stepped;
        _renderScene.call(this);
    };

    // A tick that throws is caught here and drawn as the red screen. It never reaches the
    // page's error listener, so the log and the bug report had no stack (11/22).
    const _catchException = SceneManager.catchException;
    SceneManager.catchException = function (e) {
        const name = e instanceof Error ? e.name : 'UnknownError';
        const message = e instanceof Error ? e.message : String(e);
        const bits = (e instanceof Error && e.stack ? String(e.stack) : '').split(/\n/).map((s) => s.trim()).filter(Boolean).slice(0, 4);
        const text = name + ': ' + message + (bits.length ? ' | ' + bits.join(' | ') : '');
        if (window.Coop && Coop.note) Coop.note(Coop._scriptError = 'script error: ' + text);
        _catchException.call(this, e);
    };

    // A sound that will not load (one map's background loop is simply
    // missing from the game, and any link can hiccup) is not worth stopping
    // the game for. It is skipped and noted in the console.
    AudioManager.checkWebAudioError = function (webAudio) {
        if (webAudio && webAudio.isError() && !webAudio._coopWarned) {
            webAudio._coopWarned = true;
            console.warn('[coop] sound did not load, carrying on without it: ' + webAudio.url);
        }
    };
    // Files now come over a network, so a failed load is retried for longer
    // before the engine puts up its "Retry" screen.
    ResourceHandler._defaultRetryInterval = [500, 1000, 2000, 3000, 5000, 8000];

    // In a browser tab the engine leaves the picture at its native 816x624.
    // Fill the window instead, as the desktop build does.
    Graphics._defaultStretchMode = function () { return true; };

    // Closing or reloading the tab mid-run asks first.
    window.addEventListener('beforeunload', function (e) {
        if (window.Coop && Coop.world && Coop.world.live && !navigator.webdriver) {
            e.preventDefault();
            e.returnValue = '';
        }
    });

    // A shared switch can flip tiles underneath a partner from walkable to solid
    // (Salmonsnake head on Map 11, 12/24), entombing them. Detect solid-event or
    // 4-way tile traps and step them to the nearest free walkable tile.
    function solidEventAt(x, y) {
        return $gameMap.eventsXyNt(x, y).some((ev) => !ev._erased && ev.isNormalPriority());
    }
    function playerCanStep(x, y) {
        return [2, 4, 6, 8].some((d) => $gamePlayer.canPass(x, y, d));
    }
    function walkableEscapeTile(x, y) {
        if (!$gameMap.isValid(x, y) || solidEventAt(x, y)) return false;
        return [2, 4, 6, 8].some((d) => {
            if (!$gamePlayer.canPass(x, y, d)) return false;
            const nx = $gameMap.roundXWithDirection(x, d);
            const ny = $gameMap.roundYWithDirection(y, d);
            return $gamePlayer.canPass(nx, ny, $gamePlayer.reverseDir(d));
        });
    }
    function mapEdgePassable(x, y, d) {
        const nx = $gameMap.roundXWithDirection(x, d);
        const ny = $gameMap.roundYWithDirection(y, d);
        return $gameMap.isValid(nx, ny) && $gameMap.isPassable(x, y, d) && $gameMap.isPassable(nx, ny, $gamePlayer.reverseDir(d));
    }
    Coop.playerTrappedInSolid = function () {
        if (!window.$gameMap || !window.$gamePlayer || $gamePlayer.isThrough()) return false;
        const px = $gamePlayer.x, py = $gamePlayer.y;
        return solidEventAt(px, py) || !playerCanStep(px, py);
    };
    Coop.nudgeOutOfSolid = function (manual) {
        if (!(SceneManager._scene instanceof Scene_Map) || !window.$gameMap || !window.$gamePlayer) return false;
        const mapId = $gameMap.mapId();
        if (!manual && (mapId === 10 || mapId === 86 || $gamePlayer.isTransferring() || $gamePlayer.isThrough()
            || $gamePlayer.isTransparent() || $gamePlayer.isMoveRouteForcing() || $gameMap.isEventRunning()
            || Coop.dead || Coop.battle)) return false;
        if (!Coop.playerTrappedInSolid()) return false;
        const px = $gamePlayer.x, py = $gamePlayer.y;
        const peers = Coop.peersHere ? Coop.peersHere() : [];
        const safe = (x, y) => !$gameMap.eventsXy(x, y).some((ev) => !ev._erased && ev.isTriggerIn([1, 2]))
            && !(Coop.trapAt && Coop.trapAt(x, y));
        // Phase 1 follows only map-passable edges (traversing solid events, never map walls)
        // so solid events adjacent to walls (e.g. Map 111 EV269/270, Map 113 EV239) cannot
        // nudge players across walls into locked rooms. Only fall back to unconstrained BFS
        // for genuine 4-way map-tile traps (no map-passable exit) or manual unstuck.
        function searchEscape(respectWalls) {
            const seen = new Set([px + ',' + py]);
            const queue = [[px, py, 0]];
            let best = null, bestDist = Infinity, fallback = null;
            while (queue.length) {
                const [x, y, dist] = queue.shift();
                if (dist > bestDist) break;
                if (dist > 0 && walkableEscapeTile(x, y)) {
                    if (safe(x, y)) {
                        const peerScore = peers.length ? Math.min.apply(null, peers.map((p) => Math.abs(p.x - x) + Math.abs(p.y - y))) : 0;
                        if (!best || peerScore < best.peerScore) { best = { x, y, peerScore }; bestDist = dist; }
                    } else if (!fallback) {
                        fallback = { x, y };
                    }
                }
                if (dist >= 10) continue;
                for (const d of [4, 6, 8, 2]) {
                    const nx = $gameMap.roundXWithDirection(x, d);
                    const ny = $gameMap.roundYWithDirection(y, d);
                    if (!$gameMap.isValid(nx, ny)) continue;
                    if (respectWalls && !mapEdgePassable(x, y, d)) continue;
                    const key = nx + ',' + ny;
                    if (seen.has(key)) continue;
                    seen.add(key);
                    queue.push([nx, ny, dist + 1]);
                }
            }
            return best || fallback;
        }
        let dest = searchEscape(true);
        if (!dest && (manual || ![2, 4, 6, 8].some((d) => mapEdgePassable(px, py, d)))) dest = searchEscape(false);
        if (!dest) return false;
        $gamePlayer.locate(dest.x, dest.y);
        $gamePlayer.refreshBushDepth();
        if (Coop.reportPresence) Coop.reportPresence(true);
        if (Coop.note) Coop.note('nudged out of solid tile (' + px + ',' + py + ') -> (' + dest.x + ',' + dest.y + ') on map ' + mapId);
        if (!manual && Coop.toast) Coop.toast('Moved clear of a newly blocked tile.', 4000);
        return true;
    };

    // The game has scripts that can leave the player locked in place with
    // nothing running that will ever release them. Ctrl+Shift+U drops
    // whatever script is holding the map and hands control back.
    document.addEventListener('keydown', function (e) {
        if (!(e.ctrlKey && e.shiftKey && e.code === 'KeyU')) return;
        e.preventDefault();
        if (!(SceneManager._scene instanceof Scene_Map) || !window.$gameMap) return;
        $gameMap._interpreter.clear();
        $gameMessage.clear();
        $gameTemp.clearCommonEvent();
        for (const ev of $gameMap.events()) { ev._starting = false; if (ev._locked) ev.unlock(); }
        $gamePlayer.setThrough(false);
        $gamePlayer._moveRouteForcing = false;
        $gamePlayer._waitCount = 0;
        const scene = SceneManager._scene;
        if (scene._messageWindow) { scene._messageWindow.terminateMessage(); scene._messageWindow.close(); }
        if ($gameScreen.brightness() < 255) $gameScreen.startFadeIn(30);
        const tone = $gameScreen.tone ? $gameScreen.tone() : null;
        if (tone && tone[0] <= -200 && tone[1] <= -200 && tone[2] <= -200) $gameScreen.startTint([0, 0, 0, 0], 30);
        if ($gamePlayer.isTransparent()) $gamePlayer.setTransparent(false);
        if (window.$gameSystem && !$gameSystem.isMenuEnabled()) $gameSystem.enableMenu();
        const nudged = Coop.nudgeOutOfSolid(true);
        if (window.Coop && Coop.toast) Coop.toast(nudged ? 'Unstuck: moved clear of a blocked tile and dropped the running script.' : 'Unstuck: the running script was dropped.');
    });

    // The engine's error line is an empty strip across the middle of the
    // screen, above everything, even with no error in it: it ate the clicks
    // meant for any box beneath it (the link box in Together). Only what is
    // printed in it (a Retry button) takes the mouse now.
    const strip = document.createElement('style');
    strip.textContent = '#ErrorPrinter { pointer-events: none; } #ErrorPrinter * { pointer-events: auto; }';
    document.head.appendChild(strip);

    // The engine turns off the right-click menu on every element on the page,
    // the mod's text boxes too, so a link could not be pasted with the mouse.
    // A box being typed in gets its menu back.
    const RIGHT_CLICK = function (e) {
        const el = e.target;
        if (el && /^(INPUT|TEXTAREA)$/.test(el.tagName)) el.oncontextmenu = null;
    };
    document.addEventListener('focusin', RIGHT_CLICK, true);
    document.addEventListener('mousedown', RIGHT_CLICK, true);

    // The game is played on the keyboard; its own plugin turns off mouse
    // clicks, but the battle plugin still picks a target wherever the mouse
    // rests, and the keyboard cannot move off it. The mouse is off here too.
    TouchInput._onWheel = function () {};
    // The title, its load screen, and the Hexen Table take the mouse (his playtest 11/14: Together,
    // over the title, is worked with the mouse, and the menu beneath it was not). Pointing at a line
    // or Hexen skill node picks it, a click chooses it. Only what lands on the game's own picture
    // counts: a click in the mod's boxes never reaches a menu beneath.
    const mouseScene = () => SceneManager._scene instanceof Scene_Title || SceneManager._scene instanceof Scene_Load;
    const hexenOpen = () => !!(SceneManager._scene instanceof Scene_Map && window.$gameSwitches && $gameSwitches.value(1210));
    const hexenReady = () => hexenOpen() && $gameSwitches.value(1212) && $gameSwitches.value(1213) && !(window.$gameMessage && $gameMessage.isBusy());
    // The table's own question before it opens ("Use the Hexen", "Curse equipment", "Leave") takes it too (his session 12/11).
    const hexenAsks = () => !!(SceneManager._scene instanceof Scene_Map && window.$gameMessage && $gameMessage.isChoice() && $gameMessage.choices().some((c) => /Use the Hexen/i.test(c)));
    const hexenMouse = () => hexenOpen() || hexenAsks();
    const HEXEN_NODES = [
        [1, 241, 107], [2, 291, 133], [3, 369, 101], [4, 417, 101],
        [11, 233, 161], [12, 283, 186], [13, 409, 156], [14, 469, 138],
        [21, 139, 209], [22, 194, 210], [23, 431, 227], [24, 546, 222], [25, 216, 260],
        [31, 163, 263], [32, 527, 273], [33, 586, 264],
        [41, 142, 333], [42, 195, 342],
        [51, 164, 383], [52, 435, 379], [53, 546, 340],
        [61, 225, 436], [62, 270, 460], [63, 367, 462], [64, 419, 446], [65, 507, 413],
    ];
    function hexenHit(event) {
        const cx = Graphics.pageToCanvasX(event.pageX);
        const cy = Graphics.pageToCanvasY(event.pageY);
        let best = 0, bestD = 30 * 30;
        for (let k = 0; k < HEXEN_NODES.length; k++) {
            const dx = cx - (HEXEN_NODES[k][1] + 41);
            const dy = cy - (HEXEN_NODES[k][2] + 38.5);
            const d = dx * dx + dy * dy;
            if (d <= bestD) { bestD = d; best = HEXEN_NODES[k][0]; }
        }
        return best;
    }
    // The parallel events poll only every few steps. Keep the clicked node
    // until its own event reads it, even if the mouse moves or a frame stalls.
    let hexenClick = null;
    let hexenPointer = false;
    function tableClick(interpreter, key) {
        if (key !== hexenClick.key || !hexenReady() || !interpreter.isOnCurrentMap()) return false;
        const event = $gameMap.event(interpreter.eventId());
        const page = event && event.page();
        if (!page || page.list !== interpreter._list || !page.conditions.switch1Valid || page.conditions.switch1Id !== 1210) return false;
        const node = hexenClick.node;
        // Two different events listen for OK. Only one has this node.
        if (node && !page.list.some((c) => c.code === 111 && c.parameters[0] === 1 && c.parameters[1] === 166 && c.parameters[3] === node)) return false;
        hexenClick = null;
        if (node) $gameVariables.setValue(166, node);
        return true;
    }
    // A quick press and release between frames is triggered, but never held.
    const _messageTriggered = Window_Message.prototype.isTriggered;
    Window_Message.prototype.isTriggered = function () {
        return (this.pause && TouchInput.isTriggered() && hexenOpen()) || _messageTriggered.call(this);
    };
    const _processMapTouch = Scene_Map.prototype.processMapTouch;
    Scene_Map.prototype.processMapTouch = function () {
        if (hexenOpen()) return;
        _processMapTouch.call(this);
    };
    const onPicture = (event) => event.target === Graphics._canvas || event.target === Graphics._upperCanvas;
    function activeList() {
        const layer = SceneManager._scene && SceneManager._scene._windowLayer;
        return layer ? layer.children.find((w) => w instanceof Window_Selectable && w.isOpenAndActive()) : null;
    }
    function listHit(w, event) {
        return w.hitTest(w.canvasToLocalX(Graphics.pageToCanvasX(event.pageX)), w.canvasToLocalY(Graphics.pageToCanvasY(event.pageY)));
    }
    function hoverList(w, event) {
        if (!w) return;
        const i = listHit(w, event);
        if (i >= 0 && i !== w.index() && w.isCursorMovable()) { w.select(i); SoundManager.playCursor(); }
    }
    // Why a click on the open table did nothing. His co-op session 12/11: the skills ignored the
    // mouse, which no run here could make happen.
    function hexenMissed(event) {
        if (!(window.$gameSwitches && $gameSwitches.value(1210)) || (window.$gameMessage && $gameMessage.isBusy())) return;
        if (hexenMouse() && onPicture(event) && hexenReady()) return;
        const t = event.target, scene = SceneManager._scene;
        if (window.Coop && Coop.note) Coop.note('hexen: a click not taken ' + JSON.stringify({ scene: scene && scene.constructor.name, on: t && (t.id || t.tagName), sw1212: $gameSwitches.value(1212), sw1213: $gameSwitches.value(1213) }));
    }
    TouchInput._onMouseDown = function (event) {
        if (event.button === 0) hexenMissed(event);
        if (event.button === 0 && onPicture(event) && SceneManager._scene instanceof Scene_Menu) {
            const w = SceneManager._scene._commandWindow;
            const i = w && w.isOpenAndActive() && !SceneManager.isSceneChanging() ? listHit(w, event) : -1;
            if (i >= 0 && w.commandSymbol(i) === 'coopHexen') {
                w.select(i);
                w.processOk();
            }
            return;
        }
        if (event.button === 0 && mouseScene() && onPicture(event)) this._onLeftButtonDown(event);
        if (!hexenMouse() || !onPicture(event)) return;
        if (hexenReady()) {
            if (hexenClick) return;
            const node = event.button === 0 && hexenHit(event);
            if (node || event.button === 2) {
                hexenClick = { key: node ? 'ok' : 'cancel', node, steps: 90 };
                Graphics._canvas.style.cursor = '';
                hexenPointer = false;
            }
        } else if (event.button === 0) {
            const message = SceneManager._scene._messageWindow;
            if (message && message.pause && !message.isAnySubWindowActive()) message._waitCount = 0;
            hoverList(activeList(), event);
            this._onLeftButtonDown(event);
        } else if (event.button === 2) {
            this._onRightButtonDown(event);
        }
    };
    TouchInput._onMouseMove = function (event) {
        if (hexenMouse() && onPicture(event)) {
            if (hexenClick) return;
            if (hexenReady()) {
                const id = hexenHit(event);
                hexenPointer = !!id;
                if (Graphics._canvas) Graphics._canvas.style.cursor = id ? 'pointer' : '';
                if (id && $gameVariables.value(166) !== id) {
                    $gameVariables.setValue(166, id);
                    SoundManager.playCursor();
                }
                return;
            }
            if (Graphics._canvas && Graphics._canvas.style.cursor === 'pointer') Graphics._canvas.style.cursor = '';
            hoverList(activeList(), event);
            return;
        }
        if (Graphics._canvas && Graphics._canvas.style.cursor === 'pointer') Graphics._canvas.style.cursor = '';
        const w = mouseScene() && onPicture(event) && activeList();
        hoverList(w, event);
    };

    // Host run option "Hexen anywhere": opens the unmodified local Map001 Hexen
    // UI events transiently on any map when pressing H, keeping them private to this PC.
    Coop._localEvents = Coop._localEvents || new Set();
    const HEXEN_IDS = [232, 246, 247, 248, 249, 250];
    let hexenTemplates = null;
    let pocketHexen = null;
    let pendingHexenFromMenu = false;

    function loadHexenTemplates() {
        if (hexenTemplates) return hexenTemplates;
        if (!Coop.fetchSync) return null;
        try {
            const res = Coop.fetchSync('GET', 'data/Map001.json');
            if (res.status !== 200) return null;
            const data = JSON.parse(res.text);
            const tpls = HEXEN_IDS.map((id) => data && data.events && data.events[id]);
            if (tpls.some((t) => !t || !Array.isArray(t.pages))) return null;
            hexenTemplates = tpls;
            return hexenTemplates;
        } catch (e) {
            return null;
        }
    }

    function existingHexenOpener() {
        if (!window.$gameMap) return null;
        return $gameMap.events().find((ev) => {
            const d = ev && !ev._erased && ev.event();
            if (!d || !Array.isArray(d.pages) || !d.pages[0]) return false;
            const hasPage = d.pages.some((p) => p.conditions && p.conditions.switch1Valid && p.conditions.switch1Id === 1210);
            const hasChoice = (d.pages[0].list || []).some((c) => c.code === 102 && Array.isArray(c.parameters[0]) && c.parameters[0].some((s) => /Use the Hexen/i.test(s)));
            return hasPage && hasChoice;
        }) || null;
    }

    // Whether this map has a Hexen table to run an open one: the game's own, or Hexen anywhere's.
    const tableMaps = new WeakMap();
    function tableHere() {
        if (pocketHexen && pocketHexen.ids.length) return pocketHexen.mapId === $gameMap.mapId();
        if (!tableMaps.has($dataMap)) tableMaps.set($dataMap, !!existingHexenOpener());
        return tableMaps.get($dataMap);
    }
    // A table on screen with no table on the map closes the way its own Esc closes it. His session
    // 12/11: he walked off the map with Hexen anywhere open, and the table came along without the
    // events that read its keys, and held him there.
    function closeLostTable() {
        for (const id of [1212, 1213, 1210]) $gameSwitches.setValue(id, false);
        const tpls = loadHexenTemplates();
        if (tpls) $gameMap._interpreter.setup(tpls[1].pages[1].list.filter((c) => c.code !== 123), 0);
    }
    // With a table open the arrow keys move its cursor. They walked the character too, behind the
    // table and through a door to another map (the same session).
    const _hexenCanMove = Game_Player.prototype.canMove;
    Game_Player.prototype.canMove = function () {
        return !hexenOpen() && _hexenCanMove.call(this);
    };

    function overlayOpen() {
        if (document.querySelector('#coop-chat.open, #coop-lobby.open, #coop-together.open, #coop-setup.open')) return true;
        const help = document.getElementById('coop-help');
        return !!(help && help.style.display !== 'none');
    }

    function canOpenHexen(fromMenu) {
        const scene = window.SceneManager && SceneManager._scene;
        if (!(Coop.rules && Coop.rules.hexen)) return false;
        if (!fromMenu && (!(scene instanceof Scene_Map) || !scene.isActive() || SceneManager.isSceneChanging())) return false;
        if (Coop.dead || Coop.battle || (window.$gameParty && $gameParty.inBattle())) return false;
        if (!window.$gameMap || !window.$dataMap || !window.$gamePlayer) return false;
        if ($gameMap.isEventRunning() || $gamePlayer.isTransferring() || (window.$gameMessage && $gameMessage.isBusy())) return false;
        if (!window.$gameSwitches || $gameSwitches.value(1210)) return false;
        const mapId = $gameMap.mapId();
        if (mapId === 10 || mapId === 86) return false;
        return !overlayOpen();
    }

    function cleanupPocketHexen(sameMap) {
        const cur = pocketHexen;
        if (!cur) return;
        pocketHexen = null;
        for (const id of cur.ids) {
            Coop._localEvents.delete(cur.mapId + ',' + id);
            if (sameMap) {
                if (window.$gameMap && Array.isArray($gameMap._events)) delete $gameMap._events[id];
                if (window.$dataMap && Array.isArray($dataMap.events)) delete $dataMap.events[id];
            }
        }
        if (sameMap && cur.origDataLen && window.$dataMap && Array.isArray($dataMap.events)) {
            $dataMap.events.length = cur.origDataLen;
        }
        if (sameMap && cur.origEvLen && window.$gameMap && Array.isArray($gameMap._events)) {
            $gameMap._events.length = cur.origEvLen;
        }
        if (cur.exitId && window.$gameSelfSwitches && $gameSelfSwitches._data) {
            delete $gameSelfSwitches._data[cur.mapId + ',' + cur.exitId + ',A'];
        }
        if (sameMap && cur.usedTable && cur.tone && cur.tone.some((v) => v !== 0) && window.$gameScreen) {
            $gameScreen.startTint(cur.tone, 15);
        }
    }

    Coop.openHexen = function () {
        if (!canOpenHexen()) return false;
        const mapId = $gameMap.mapId();
        const tone = window.$gameScreen && $gameScreen.tone ? $gameScreen.tone().slice() : [0, 0, 0, 0];
        const existing = existingHexenOpener();
        if (existing) {
            pocketHexen = { mapId, ids: [], exitId: 0, origDataLen: 0, origEvLen: 0, tone, started: false, usedTable: false };
            existing.start();
            return true;
        }
        const tpls = loadHexenTemplates();
        if (!tpls) return false;
        const origDataLen = $dataMap.events.length;
        const origEvLen = $gameMap._events.length;
        const base = origDataLen + 1;
        const ids = [], clones = {};
        for (let i = 0; i < tpls.length; i++) {
            const id = base + i;
            const clone = JSON.parse(JSON.stringify(tpls[i]));
            clone.id = id;
            clone.x = -1;
            clone.y = -1;
            for (const p of clone.pages) {
                if (!p) continue;
                p.image = Object.assign({}, p.image, { characterName: '', tileId: 0 });
                p.through = true;
                p.priorityType = 0;
            }
            Coop._localEvents.add(mapId + ',' + id);
            $dataMap.events[id] = clones[id] = clone;
            $gameMap._events[id] = new Game_Event(mapId, id);
            ids.push(id);
        }
        $gameMap.refresh();
        pocketHexen = { mapId, ids, clones, exitId: base + 1, origDataLen, origEvLen, tone, started: false, usedTable: false };
        $gameMap._events[base].start();
        return true;
    };

    const _hexenMapUpdate = Scene_Map.prototype.update;
    Scene_Map.prototype.update = function () {
        _hexenMapUpdate.call(this);
        // Don't keep a click if a modded table has no matching reader.
        if (hexenClick && (!this.isActive() || !hexenReady() || --hexenClick.steps <= 0)) hexenClick = null;
        if (hexenPointer && (!this.isActive() || !hexenReady())) {
            hexenPointer = false;
            Graphics._canvas.style.cursor = '';
        }
        if (pendingHexenFromMenu && this.isActive() && !SceneManager.isSceneChanging() && !(window.$gamePlayer && $gamePlayer.isTransferring())) {
            pendingHexenFromMenu = false;
            Coop.openHexen();
        }
        if (pocketHexen && $gameMap.mapId() !== pocketHexen.mapId) cleanupPocketHexen(false);
        if (hexenOpen() && this.isActive() && !$gameMap.isEventRunning() && !tableHere()) closeLostTable();
        if (!pocketHexen) return;
        if (window.$gameSwitches && $gameSwitches.value(1210)) pocketHexen.usedTable = true;
        const active = (window.$gameSwitches && $gameSwitches.value(1210))
            || $gameMap.isEventRunning()
            || !!(pocketHexen.exitId && window.$gameSelfSwitches && $gameSelfSwitches.value([pocketHexen.mapId, pocketHexen.exitId, 'A']));
        if (active) pocketHexen.started = true;
        else if (pocketHexen.started) cleanupPocketHexen(true);
    };

    document.addEventListener('keydown', function (e) {
        if (e.code !== 'KeyH' || e.repeat || e.ctrlKey || e.altKey || e.metaKey) return;
        if (e.target && /^(INPUT|TEXTAREA)$/.test(e.target.tagName)) return;
        if (Coop.openHexen()) e.preventDefault();
    });

    const _hexenMenuCommands = Window_MenuCommand.prototype.makeCommandList;
    Window_MenuCommand.prototype.makeCommandList = function () {
        _hexenMenuCommands.call(this);
        if (!(Coop.rules && Coop.rules.hexen)) return;
        const at = this._list.findIndex((c) => c.symbol === 'options');
        const entry = { name: 'Hexen', symbol: 'coopHexen', enabled: canOpenHexen(true), ext: null };
        if (at >= 0) this._list.splice(at, 0, entry);
        else this._list.push(entry);
    };
    const _hexenMenuDraw = Window_MenuCommand.prototype.drawItem;
    Window_MenuCommand.prototype.drawItem = function (index) {
        if (this.commandSymbol(index) === 'coopHexen') {
            const rect = this.itemRectForText(index);
            this.resetTextColor();
            this.changePaintOpacity(this.isCommandEnabled(index));
            this.drawIcon(273, rect.x - 4, rect.y + 2);
            return;
        }
        _hexenMenuDraw.call(this, index);
    };
    const _hexenMenuCreate = Scene_Menu.prototype.createCommandWindow;
    Scene_Menu.prototype.createCommandWindow = function () {
        _hexenMenuCreate.call(this);
        this._commandWindow.setHandler('coopHexen', function () {
            pendingHexenFromMenu = true;
            SceneManager.pop();
        });
    };

    // The hut village (map 22) has doors that lead to map 41, which the game
    // does not have; stepping on one would hang on a file that never loads.
    // A door to a map that does not exist stays shut.
    const _reserveTransfer = Game_Player.prototype.reserveTransfer;
    Game_Player.prototype.reserveTransfer = function (mapId, x, y, d, fadeType) {
        if (window.$dataMapInfos && mapId > 0 && !$dataMapInfos[mapId]) {
            console.warn('fh-coop: a door to map ' + mapId + ', which the game does not have, stays shut');
            return;
        }
        _reserveTransfer.call(this, mapId, x, y, d, fadeType);
    };

    // The Salmonsnake's second page on two of the Mines' three layouts (maps
    // 39 and 184) moves the player to the first layout's map 11, a copy of
    // the floor: the game's own slip. In co-op it took him away from his
    // partner into a fight they could not see or join (10/20). It stays on
    // the map it is on.
    const SNAKE_SLIP = { '39:263': 11, '184:263': 11 };
    const _command201 = Game_Interpreter.prototype.command201;
    Game_Interpreter.prototype.command201 = function () {
        const p = this._params;
        if (p[0] === 0 && SNAKE_SLIP[this._mapId + ':' + this._eventId] === p[1] && this._mapId === $gameMap.mapId()) {
            this._params = [0, this._mapId].concat(p.slice(2));
        }
        return _command201.call(this);
    };

    // A bear trap compares its tile with variables a parallel event fills with
    // each watched character's tile. On the prisons (maps 6, 37) and map 172 the
    // crossbow's own parallel writes its tile into the elite guard's (or the
    // skeleton's) pair every frame, after the copier, so the trap only ever sees
    // the crossbow and the elite guard walks over it (his report, 10/25). Any
    // other parallel page that fills a trap's pair from another character gets
    // spare variables of its own (past the game's list, so nothing else reads them).
    function trapOwners(map) {
        const owner = {};
        for (const ev of map.events) {
            if (!ev || !/^bearTrap/.test(ev.name)) continue;
            for (const page of ev.pages) {
                let vars = [];
                for (const c of page.list) {
                    const p = c.parameters;
                    if (c.code === 111 && p[0] === 1 && p[2] === 1) vars.push(p[3]);
                    if (c.code === 212 && p[0] > 0) { for (const v of vars) owner[v] = p[0]; vars = []; }
                    if (c.code === 412 && c.indent === 0) vars = [];
                }
            }
        }
        return owner;
    }
    // Variable <- a character's map X/Y (type 5) in a parallel page.
    function tileCopies(page, fn) {
        if (page.trigger !== 4) return;
        for (const c of page.list) {
            const p = c.parameters;
            if (c.code === 122 && p[0] === p[1] && p[3] === 3 && p[4] === 5 && p[5] > 0) fn(p[0], p[5]);
        }
    }
    // The engine keeps a variable only inside the game's list, and a plugin
    // (Olivia_MetaControls) reads the name of every variable asked for, so a
    // spare gets a blank name. A save from before 12/11 can hold a running page
    // whose spares this load never numbered: loading one in the prisons stopped
    // the game on the first nameless one.
    let gameVars = 0;
    function nameVars(id) {
        const names = $dataSystem.variables;
        while (names.length <= id) names.push('');
    }
    const _vaValue = Game_Variables.prototype.value;
    Game_Variables.prototype.value = function (id) {
        nameVars(id);
        return _vaValue.call(this, id);
    };
    function untangleTrapVars(map) {
        const owner = trapOwners(map);
        // Only a real tangle: two events fill the same pair from two characters.
        const writers = {};
        for (const ev of map.events) {
            if (!ev || /^bearTrap/.test(ev.name)) continue;
            for (const page of ev.pages) tileCopies(page, (v, ch) => { (writers[v] = writers[v] || new Set()).add(ev.id + ':' + ch); });
        }
        const tangled = (v) => {
            const all = [...(writers[v] || [])].map((k) => k.split(':').map(Number));
            return all.some(([e, ch]) => ch === owner[v] && all.some(([e2, ch2]) => e2 !== e && ch2 !== ch));
        };
        // Each map numbers its spares from the end of the game's own list, the same on every
        // load of it. Counted on from the last load, the next load got other numbers, and a
        // save kept its running pages with the old ones (12/11).
        let spare = gameVars;
        const take = () => { nameVars(spare); return spare++; };
        for (const ev of map.events) {
            if (!ev || /^bearTrap/.test(ev.name)) continue;
            for (const page of ev.pages) {
                const mine = {};
                tileCopies(page, (v, ch) => { if (owner[v] && ch !== owner[v] && tangled(v)) mine[v] = mine[v] || take(); });
                if (!Object.keys(mine).length) continue;
                page.list = page.list.map((c) => {
                    const p = c.parameters.slice();
                    if (c.code === 122) {
                        if (p[0] === p[1] && mine[p[0]]) p[0] = p[1] = mine[p[0]];
                        if (p[3] === 1 && mine[p[4]]) p[4] = mine[p[4]];
                    } else if (c.code === 111 && p[0] === 1) {
                        if (mine[p[1]]) p[1] = mine[p[1]];
                        if (p[2] === 1 && mine[p[3]]) p[3] = mine[p[3]];
                    } else return c;
                    return Object.assign({}, c, { parameters: p });
                });
            }
        }
    }

    // A name box's text is compared letter for letter: the empty scroll's
    // prayer works only as "O LORD", "TEACH", "BLACK ORB". But every Enter
    // (A on a pad) also adds the letter under the box's cursor, and once the
    // cursor has been on its space, finishing with Enter left "O LORD " and
    // no prayer (a Steam Deck player, 10/20; Windows players hit it too). A
    // space at either end is never meant, so it is left off; one made only
    // of spaces counts as empty, as the game already handles.
    Window_NameEdit.prototype.name = function () {
        return this._name.trim();
    };

    // Typing into a name box (the game's keyboard plugin) fought its grid of
    // letters. Space, Z and X type a letter and are also the grid's OK and
    // Cancel: "O LORD" typed with the space bar came out "O ALORD" (the
    // grid's letter went in too), or the box finished if its cursor was on
    // OK, and X rubbed a letter out. And Enter after a typed word added the
    // letter under the grid's cursor. Now a key that typed something does
    // nothing else while it is held, and while the player is typing, OK puts
    // in no grid letter (on the grid's OK it still finishes). Moving the
    // cursor is using the grid again: OK puts its letter in, as before.
    if (window.NameInputManager) {
        Window_NameInput.prototype.processHandling = function () {
            if (!this.isOpen() || !this.active) return;
            if (this._coopAt !== undefined && this._index !== this._coopAt) this._coopTyping = false;
            this._coopAt = this._index;
            const held = this._coopHeld = this._coopHeld || {};
            for (const b of Object.keys(held)) if (!Input.isPressed(b)) delete held[b];
            if (NameInputManager.checkInputText()) {
                this._coopTyping = true;
                for (const b of ['ok', 'cancel']) if (Input.isTriggered(b)) held[b] = true;
                if (this._editWindow.add(NameInputManager.getInputText())) SoundManager.playOk();
                else SoundManager.playBuzzer();
            }
            if (Input.isRepeated('backspace')) this.processBack();
            if (Input.isRepeated('cancel') && !held.cancel) this.processBack();
            if (Input.isRepeated('ok') && !held.ok) {
                if (this._coopTyping && this.character()) SoundManager.playBuzzer();
                else this.processOk();
            }
        };
    }

    // The scroll's verses (common event 84 asks for them as the names of
    // actors 25, 26 and 27) were compared capitals and all: "o lord teach
    // black orb" taught nothing. Case no longer counts for those three. They
    // are kept as typed, not put in capitals: one of the game's own verses
    // is "Brown vial".
    const VERSES = [25, 26, 27];
    const _command111 = Game_Interpreter.prototype.command111;
    Game_Interpreter.prototype.command111 = function () {
        const p = this._params;
        if (hexenClick && p[0] === 11 && tableClick(this, p[1])) {
            this._branch[this._indent] = true;
            return true;
        }
        const actor = p[0] === 4 && p[2] === 1 && VERSES.includes(p[1]) && $gameActors.actor(p[1]);
        if (!actor) return _command111.call(this);
        this._branch[this._indent] = actor.name().toUpperCase() === String(p[3]).toUpperCase();
        if (this._branch[this._indent] === false) this.skipBranch();
        return true;
    };

    // The game's speed check (common event 40, always running) sets the
    // player's speed with a one-command move route every seven frames or so,
    // and a forced route holds the player for that frame: about one press of
    // the action key in eight did nothing, in the game alone too. A route
    // that only changes settings (speed, frequency, see-through, image,
    // opacity, blend) no longer holds them.
    const _canMove = Game_Player.prototype.canMove;
    Game_Player.prototype.canMove = function () {
        if (_canMove.call(this)) return true;
        const route = this._moveRoute;
        if (!this._moveRouteForcing || !route || route.repeat || !route.list.every((c) => c.code === 0 || (c.code >= 29 && c.code <= 43))) return false;
        this._moveRouteForcing = false;
        try { return _canMove.call(this); } finally { this._moveRouteForcing = true; }
    };

    // A minimised window (or one the system counts as hidden) gets no
    // animation frames, and the game stops. Alone that is a pause; with others
    // in the world it would freeze a fight they are in, so a timer runs the
    // game instead. Each request supersedes the last, so a frame asked for
    // before the window hid never runs as a second loop when it shows again.
    let ticket = 0;
    const othersHere = () => window.Coop && Coop.world && Coop.world.live && Coop.peers.size > 0;
    // The beat comes from a worker: a hidden page's own timers are slowed to
    // one a second (one a minute after five) unless the browser was started
    // with the launcher's flags; a worker's are not.
    let beat = null, onBeat = null;
    function nextBeat(fn) {
        if (beat === null) {
            try {
                beat = new Worker(URL.createObjectURL(new Blob(['onmessage = function () { setTimeout(function () { postMessage(0); }, 16); };'], { type: 'text/javascript' })));
                beat.onmessage = function () { const f = onBeat; onBeat = null; if (f) f(); };
            } catch (e) { beat = false; }
        }
        if (!beat) { setTimeout(fn, 1000 / 60); return; }
        onBeat = fn;
        beat.postMessage(0);
    }
    SceneManager.requestUpdate = function () {
        if (this._stopped) return;
        const mine = ++ticket;
        const go = () => { if (mine === ticket) this.update(); };
        if (document.hidden && othersHere()) nextBeat(go); else requestAnimationFrame(go);
    };
    // Shown or hidden, or others arriving while hidden: the loop is asked for again,
    // on whichever clock now applies.
    const again = function () { if (!SceneManager._stopped && SceneManager._scene) SceneManager.requestUpdate(); };
    document.addEventListener('visibilitychange', again);
    for (const t of ['join', 'online', 'entered']) Coop.on(t, function () { if (document.hidden) again(); });

    // The engine drops every picture not drawn in the last frame from the card at each check
    // (maxIdle 1), and the game caches 10 M pixels. So each fight decoded and uploaded every
    // 2074x1382 battler sheet again, and the map its tiles after: 290+ ms frames on a Steam Deck.
    ImageCache.limit = Math.max(ImageCache.limit, 40e6);
    const _createRenderer = Graphics._createRenderer;
    Graphics._createRenderer = function () {
        _createRenderer.apply(this, arguments);
        if (this._renderer && this._renderer.textureGC) this._renderer.textureGC.maxIdle = 5 * 60 * 60;
    };

    // Every window paints its back pixel by pixel (adjustTone), twice as it opens: most of what a
    // fight start still cost after the pictures stayed on the card. The same skin, size and tone
    // always give the same back, so each is painted once and copied after.
    const backs = new Map();
    const _refreshBack = Window.prototype._refreshBack;
    Window.prototype._refreshBack = function () {
        const m = this._margin, w = this._width - m * 2, h = this._height - m * 2, skin = this._windowskin;
        if (!(w > 0 && h > 0 && skin && skin.isReady() && skin._url)) return _refreshBack.call(this);
        const key = skin._url + '|' + w + 'x' + h + '|' + this._colorTone.join(',');
        let done = backs.get(key);
        if (!done) {
            _refreshBack.call(this);
            done = this._windowBackSprite.bitmap.canvas;
            if (backs.size >= 64) backs.clear();
            backs.set(key, done);
            return;
        }
        const bitmap = new Bitmap(w, h);
        bitmap.context.drawImage(done, 0, 0);
        bitmap._setDirty();
        this._windowBackSprite.bitmap = bitmap;
        this._windowBackSprite.setFrame(0, 0, w, h);
        this._windowBackSprite.move(m, m);
    };

    // Weapons that say they stun, bleed or poison set it as the WIELDER's chance to suffer it
    // (state rate), so they did nothing. They now do it to what they hit, at modest rates. The
    // enemy bleed was never used by anything; it was 10% of max HP a turn for the whole fight
    // (a boss killer), now 5% for four turns. Both follow the host's balance switch. The load
    // cannot be undone, so the original and the patched form are both kept and the one
    // $dataWeapons / $dataStates hold is swapped when that choice arrives or changes.
    const ON_HIT = { 3: { 28: 0.2 }, 15: { 28: 0.2 }, 38: { 28: 0.12, 29: 0.35 }, 39: { 28: 0.12, 29: 0.35 },
        32: { 29: 0.45 }, 33: { 29: 0.45 }, 44: { 29: 0.25 }, 46: { 29: 0.25 }, 40: { 17: 0.2 }, 41: { 17: 0.25 } };
    Coop.weaponOnHit = ON_HIT;
    const weaponOn = {}, weaponOff = {};
    let bleedOn = null, bleedOff = null;
    let balanceOn = true;
    Coop.balance = true;
    function applyBalance() {
        if (typeof $dataWeapons !== 'undefined' && $dataWeapons) {
            const table = balanceOn ? weaponOn : weaponOff;
            for (const id in table) $dataWeapons[id] = table[id];
        }
        if (bleedOn && typeof $dataStates !== 'undefined' && $dataStates) $dataStates[29] = balanceOn ? bleedOn : bleedOff;
    }
    Coop.setBalance = function (on) {
        balanceOn = !!on;
        Coop.balance = balanceOn;
        applyBalance();
    };
    const _onLoad = DataManager.onLoad;
    DataManager.onLoad = function (object) {
        _onLoad.apply(this, arguments);
        if (object === window.$dataSystem) gameVars = object.variables.length;
        // Back from a fight or the menu the game loads the map's file again: Hexen anywhere's
        // events go back in, or the open table's events had no data and the next refresh threw.
        if (object === $dataMap && pocketHexen && pocketHexen.clones && !$gamePlayer.isTransferring() && $gameMap.mapId() === pocketHexen.mapId) {
            for (const id in pocketHexen.clones) object.events[id] = pocketHexen.clones[id];
        }
        if (object === $dataMap && Array.isArray(object.events) && window.$dataSystem) untangleTrapVars(object);
        if (object === $dataWeapons) {
            for (const id in ON_HIT) {
                if (weaponOff[id]) continue;
                const w = $dataWeapons[id];
                // Only the weapon the table means: it still carries the mistaken rate.
                if (!w || !w.traits.some((t) => t.code === 13 && ON_HIT[id][t.dataId])) continue;
                weaponOff[id] = JSON.parse(JSON.stringify(w));
                for (const sid in ON_HIT[id]) {
                    if (!w.traits.some((t) => t.code === 32 && t.dataId === +sid)) w.traits.push({ code: 32, dataId: +sid, value: ON_HIT[id][sid] });
                }
                weaponOn[id] = w;
            }
            applyBalance();
        }
        if (object === $dataStates && !bleedOff && $dataStates[29] && /bleed/i.test($dataStates[29].name)) {
            const s = $dataStates[29];
            bleedOff = JSON.parse(JSON.stringify(s));
            s.traits = s.traits.map((t) => (t.code === 22 && t.dataId === 7 ? { code: 22, dataId: 7, value: -0.05 } : t));
            s.autoRemovalTiming = 2; s.minTurns = 4; s.maxTurns = 4;
            bleedOn = s;
            applyBalance();
        }
    };

    // A door or iron bars has no actions and the object element. On-hit bleed and poison
    // are for a body; the battle log was saying the door bled (troop 91, enemy 224).
    function objectTroop(battler) {
        if (!battler || !battler.isEnemy || !battler.isEnemy()) return false;
        const e = battler.enemy && battler.enemy();
        if (!e || (e.actions && e.actions.length)) return false;
        return (e.traits || []).some((t) => t.code === 11 && t.dataId === 5 && t.value === 0);
    }
    const _addAttackState = Game_Action.prototype.itemEffectAddAttackState;
    Game_Action.prototype.itemEffectAddAttackState = function (target, effect) {
        if (objectTroop(target)) return;
        return _addAttackState.call(this, target, effect);
    };

    // Silver coins stopped at 99 like any item, and a long run finds more. Coins only, up to 999
    // (the shops read the count into a variable, which has no cap).
    const COIN = 59;
    const _maxItems = Game_Party.prototype.maxItems;
    Game_Party.prototype.maxItems = function (item) {
        return item && DataManager.isItem(item) && item.id === COIN ? 999 : _maxItems.call(this, item);
    };
    const _drawItemNumber = Window_ItemList.prototype.drawItemNumber;
    Window_ItemList.prototype.drawItemNumber = function (item, x, y, width) {
        if (!(this.needsNumber() && $gameParty.numItems(item) > 99)) return _drawItemNumber.call(this, item, x, y, width);
        this.drawText(':', x, y, width - this.textWidth('000'), 'right');
        this.drawText($gameParty.numItems(item), x, y, width, 'right');
    };

    // A few sound files are mastered far hotter than the rest (measured: punch1 is ~14 dB over
    // the median, and every mace or morning star swing plays it). Levels set by ear.
    const SE_GAIN = { punch1: 0.09, 'Dark_orb1_245883__sarithule__roper1911-heavy-beam-weapon-de-clicked_01': 0.12 };
    Coop.seGain = SE_GAIN;
    for (const name of ['playSe', 'playStaticSe']) {
        const orig = AudioManager[name];
        AudioManager[name] = function (se) {
            const g = se && SE_GAIN[se.name];
            return orig.call(this, g ? Object.assign({}, se, { volume: se.volume * g }) : se);
        };
    }

    // Map 101 (Passageway) EV54 forgot the switch 3520 (Filter Effects) gate that
    // every other filter map has, so with Filter Effects off it fights CE 309
    // (DISABLE_FILTER_EFFECTS) every frame and strobes the screen at 30 Hz.
    const _pluginCommand = Game_Interpreter.prototype.pluginCommand;
    Game_Interpreter.prototype.pluginCommand = function (command, args) {
        const cmd = String(command || '').toUpperCase();
        if ((cmd === 'CREATEFILTER' || cmd === 'SETFILTER') && window.$gameSwitches && !$gameSwitches.value(3520)) return;
        _pluginCommand.call(this, command, args);
    };

    // Optimize starts bestPerformance at -1000, so 0-stat cursed items carrying
    // TRAIT_EQUIP_LOCK (code 53: Ring of the still-blood, Thorned ring, Penance armor)
    // beat an empty slot and lock it permanently. Skip them during Optimize while
    // keeping manual equip and TRAIT_EQUIP_SEAL (54, two-handed weapons) intact.
    function isEquipLocked(item) {
        return !!(item && item.traits && item.traits.some((t) => t.code === Game_BattlerBase.TRAIT_EQUIP_LOCK));
    }
    const _bestEquipItem = Game_Actor.prototype.bestEquipItem;
    Game_Actor.prototype.bestEquipItem = function (slotId) {
        const hadOwn = Object.prototype.hasOwnProperty.call($gameParty, 'equipItems');
        const orig = $gameParty.equipItems;
        $gameParty.equipItems = function () {
            return orig.call(this).filter((item) => !isEquipLocked(item));
        };
        try { return _bestEquipItem.call(this, slotId); } finally {
            if (hadOwn) $gameParty.equipItems = orig; else delete $gameParty.equipItems;
        }
    };
    if (Game_Actor.prototype.bestEquipWeapon) {
        const _bestEquipWeapon = Game_Actor.prototype.bestEquipWeapon;
        Game_Actor.prototype.bestEquipWeapon = function (wtypeId) {
            const hadOwn = Object.prototype.hasOwnProperty.call($gameParty, 'weapons');
            const orig = $gameParty.weapons;
            $gameParty.weapons = function () {
                return orig.call(this).filter((item) => !isEquipLocked(item));
            };
            try { return _bestEquipWeapon.call(this, wtypeId); } finally {
                if (hadOwn) $gameParty.weapons = orig; else delete $gameParty.weapons;
            }
        };
    }

    // A troop-wide lethal wipe (command 331: -1, decrease, >= 9999, allow KO)
    // skips hidden members because changeHp checks isAlive(), and
    // HIME_EndPhaseTriggers runs later turn-end pages before checkBattleEnd().
    // A troop whose parts appear on a later page (troop 191 p7 -> p10) then
    // brings those parts in alive after the body died. Knock out hidden
    // members too when a troop-wide wipe kills every appeared enemy, and do not
    // unhide members that are already knocked out.
    const _command331 = Game_Interpreter.prototype.command331;
    Game_Interpreter.prototype.command331 = function () {
        const p = this._params;
        const ret = _command331.call(this);
        if (p[0] === -1 && p[1] === 1 && p[4] && this.operateValue(p[1], p[2], p[3]) <= -9999 && $gameTroop.isAllDead()) {
            for (const e of $gameTroop.members()) if (e.isHidden() && !e.isDeathStateAffected()) e.addNewState(e.deathStateId());
        }
        return ret;
    };
    const _command335 = Game_Interpreter.prototype.command335;
    Game_Interpreter.prototype.command335 = function () {
        const target = this._params[0];
        if (target >= 0) {
            const e = $gameTroop.members()[target];
            if (e && e.isDeathStateAffected()) return true;
        }
        return _command335.call(this);
    };
})();
