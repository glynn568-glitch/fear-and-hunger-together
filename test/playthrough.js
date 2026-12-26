// Regression suite for the live 0.2.6 co-op playthrough bugs (2026-12-24):
//   #1  Optimize skips TRAIT_EQUIP_LOCK cursed gear (Ring of the still-blood, Penance armor)
//   #2  Intercepted battle / post-spectate restores pitch-black screen, clears 410/202, protects forced move routes, keeps 2968 private
//   #3  Non-owner phantom bump behind walls/bars, far snaps, and stale evbump are rejected; genuine adjacent bump works
//   #5  Remote solid event (Map 11 sw 652) auto-nudges trapped player (live and post-spectate) + Ctrl+Shift+U recovery
//   #6  Online simultaneous battle collision merges higher ID into lower ID without flee side effects; Map 136 IF_WIN brings guest to Map 137
//   #7  Troop-only battle switches (1807, 1808, 2002, 2003, 2185) never sync across peers
//   #8  Multi-tile stationary boss cluster (Map 160 EV505/EV504) joins active fight instead of duplicating; roaming enemies stay separate
//   #9  Throne switches (1839/1845/2286) stay local; 2748 No_Legarde suppressed when teammate carries Le'garde; 1847 clears 2748
//   #10 Post-win guest protection pauses Map 160 EV140 blight_incoming while owner's ending cutscene runs
//   #12b Fleeing as non-owner stuns enemy on map owner and grants brief local flee immunity
const { twoPlayers, checker, sleep, waitFor } = require('./common');

async function moveTo(pages, mapId, coords, serial = false) {
    const go = async (p, i) => {
        await p.evaluate((m, x, y) => {
            if ($gameMap && $gameMap._interpreter) $gameMap._interpreter.clear();
            if ($gameMessage) $gameMessage.clear();
            $gamePlayer.setTransparent(false);
            $gameScreen.startTint([0, 0, 0, 0], 1);
            $gameScreen.startFadeIn(1);
            $gamePlayer.reserveTransfer(m, x, y, 2, 0);
        }, mapId, coords[i][0], coords[i][1]);
        await waitFor(p, (m) => $gameMap.mapId() === m && SceneManager._scene instanceof Scene_Map && !$gamePlayer.isTransferring() && SceneManager._scene.isActive(),
            20000, p.label + ' on map ' + mapId, mapId);
    };
    if (serial) { for (let i = 0; i < pages.length; i++) await go(pages[i], i); }
    else await Promise.all(pages.map(go));
    await sleep(350);
}

async function winBattle(p) {
    await p.evaluate(() => {
        for (const m of $gameTroop.members()) { m.setHp(0); m.die(); }
        BattleManager.processVictory();
    });
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
        const done = await p.evaluate(() => !(SceneManager._scene instanceof Scene_Battle) && !Coop.battle);
        if (done) return;
        await p.evaluate(() => { if ($gameMessage.isBusy()) $gameMessage.clear(); });
        await p.keyboard.press('Enter');
        await sleep(120);
    }
}

(async () => {
    const check = checker();
    let s = null;
    try {
        s = await twoPlayers(8578);
        const { a, b } = s;

        //--- #1: Optimize skips TRAIT_EQUIP_LOCK cursed gear (manual equip still allowed) ---
        const opt = await a.evaluate(() => {
            const actor = $gameParty.leader();
            const normalBody = $dataArmors.find((x) => x && x.etypeId === 4 && actor.canEquip(x)
                && !(x.traits || []).some((t) => t.code === Game_BattlerBase.TRAIT_EQUIP_LOCK));
            actor.clearEquipments();
            $gameParty.gainItem($dataArmors[28], 1); // Ring of the still-blood (code 53)
            $gameParty.gainItem($dataArmors[54], 1); // Penance armor (code 53)
            if (normalBody) $gameParty.gainItem(normalBody, 1);
            actor.optimizeEquipments();
            const eqIds = actor.equips().map((e) => (e ? e.id : 0));
            const lockedSkipped = !eqIds.includes(28) && !eqIds.includes(54);
            const normalPicked = !normalBody || eqIds.includes(normalBody.id);
            actor.changeEquip(4, $dataArmors[28]);
            const manualAllowed = actor.equips()[4] && actor.equips()[4].id === 28;
            actor.forceChangeEquip(4, null);
            $gameParty.loseItem($dataArmors[28], 1);
            $gameParty.loseItem($dataArmors[54], 1);
            if (normalBody) { actor.forceChangeEquip(3, null); $gameParty.loseItem(normalBody, 1); }
            return { lockedSkipped, normalPicked, manualAllowed, eqIds, normalBodyId: normalBody ? normalBody.id : 0 };
        });
        check('#1 Optimize skips TRAIT_EQUIP_LOCK cursed gear while equipping unlocked gear and allowing manual equip',
            opt.lockedSkipped && opt.normalPicked && opt.manualAllowed, JSON.stringify(opt));

        //--- #7 & #12a: Battle-only, Nas'hrah burn (2086), affinity latches, boss curses, death traps, infection vars, and TerraxLighting D stay private ---
        const PRIVATE_SW = [80, 373, 374, 376, 377, 378, 379, 1534, 1728, 1729, 1746, 1807, 1808, 2002, 2003, 2086,
            2169, 2170, 2172, 2185, 2747, 2766, 286, 350, 351, 2103, 2105, 2794, 3038];
        const PRIVATE_VA = [230, 238, 261, 262];
        await b.evaluate((ids, vids) => {
            for (const id of ids) $gameSwitches.setValue(id, true);
            for (const vid of vids) $gameVariables.setValue(vid, 7);
            $gameSelfSwitches.setValue([125, 360, 'D'], true);
            $gameSelfSwitches.setValue([12, 12, 'A'], true);
            $gameSwitches.setValue(2901, true);
        }, PRIVATE_SW, PRIVATE_VA);
        await waitFor(a, () => $gameSwitches.value(2901), 6000, 'A hears canary 2901').catch(() => {});
        const troopCheck = await a.evaluate((ids, vids) => ({
            canary: $gameSwitches.value(2901),
            leaked: ids.filter((id) => $gameSwitches.value(id) || Coop.world.isShared('sw', id)),
            leakedVa: vids.filter((vid) => $gameVariables.value(vid) === 7 || Coop.world.isShared('va', vid)),
            terraxShared: Coop.world.isShared('ss', '125,360,D') || $gameSelfSwitches.value([125, 360, 'D']),
            skinSsShared: Coop.world.isShared('ss', '12,12,A') || $gameSelfSwitches.value([12, 12, 'A']),
        }), PRIVATE_SW, PRIVATE_VA);
        await b.evaluate((ids, vids) => {
            for (const id of ids) $gameSwitches.setValue(id, false);
            for (const vid of vids) $gameVariables.setValue(vid, 0);
        }, PRIVATE_SW, PRIVATE_VA);
        check('#7 battle-only, boss-curse, death-trap switches, infection/curse vars, and skinning self-switches never sync',
            troopCheck.canary && troopCheck.leaked.length === 0 && troopCheck.leakedVa.length === 0 && !troopCheck.skinSsShared,
            JSON.stringify(troopCheck));
        check('#12a TerraxLighting conditional light self-switch (125,360,D) stays private',
            troopCheck.canary && !troopCheck.terraxShared, JSON.stringify(troopCheck));

        //--- #5: Remote solid event auto-nudges trapped player (live + post-spectate + Ctrl+Shift+U) ---
        await moveTo([a, b], 11, [[45, 53], [50, 53]]);
        await a.evaluate(() => $gameSwitches.setValue(652, false));
        await waitFor(b, () => !$gameSwitches.value(652), 5000, 'sw 652 off on B');
        await b.evaluate(() => $gamePlayer.locate(50, 53));
        const freeBefore = await b.evaluate(() => !Coop.playerTrappedInSolid());
        await a.evaluate(() => $gameSwitches.setValue(652, true));
        await waitFor(b, () => $gameSwitches.value(652) && ($gamePlayer.x !== 50 || $gamePlayer.y !== 53), 6000, 'B nudged off (50,53)').catch(() => {});
        const liveNudge = await b.evaluate(() => ({
            sw652: $gameSwitches.value(652),
            x: $gamePlayer.x, y: $gamePlayer.y,
            trapped: Coop.playerTrappedInSolid(),
        }));
        check('#5 live remote sw 652 auto-nudges player out of newly solid tile',
            freeBefore && liveNudge.sw652 && (liveNudge.x !== 50 || liveNudge.y !== 53) && !liveNudge.trapped,
            JSON.stringify({ freeBefore, liveNudge }));

        // Ctrl+Shift+U manually frees a player placed inside solid events.
        await b.evaluate(() => $gamePlayer.locate(50, 53));
        const trappedManual = await b.evaluate(() => Coop.playerTrappedInSolid());
        await b.evaluate(() => {
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'U', code: 'KeyU', ctrlKey: true, shiftKey: true, bubbles: true }));
        });
        const afterUnstick = await b.evaluate(() => ({ x: $gamePlayer.x, y: $gamePlayer.y, trapped: Coop.playerTrappedInSolid() }));
        check('#5 Ctrl+Shift+U also nudges player out of a solid tile trap',
            trappedManual && (afterUnstick.x !== 50 || afterUnstick.y !== 53) && !afterUnstick.trapped,
            JSON.stringify({ trappedManual, afterUnstick }));

        // Post-spectate return nudge: free before spectating -> sw 652 turns on while spectating -> auto-nudged on map return.
        await a.evaluate(() => $gameSwitches.setValue(652, false));
        await waitFor(b, () => !$gameSwitches.value(652), 5000, 'sw 652 reset on B');
        await b.evaluate(() => $gamePlayer.locate(50, 53));
        await a.evaluate(() => { BattleManager.setup(1, true, true); SceneManager.push(Scene_Battle); });
        await waitFor(a, () => BattleManager._phase === 'input', 20000, 'A battle for #5 spectate');
        await b.evaluate((id) => Coop.askToJoinBattle(id), s.idA);
        await waitFor(b, () => SceneManager._scene instanceof Scene_CoopSpectate, 15000, 'B spectating');
        await a.evaluate(() => { $gameSwitches.setValue(652, true); Coop.world.flush(); BattleManager.abort(); });
        await waitFor(b, () => SceneManager._scene instanceof Scene_Map && !Coop.battle && SceneManager._scene.isActive(), 15000, 'B back from spectate');
        await waitFor(b, () => $gameSwitches.value(652) && ($gamePlayer.x !== 50 || $gamePlayer.y !== 53), 6000, 'B nudged after spectate').catch(() => {});
        const specNudge = await b.evaluate(() => ({ sw652: $gameSwitches.value(652), x: $gamePlayer.x, y: $gamePlayer.y, trapped: Coop.playerTrappedInSolid() }));
        check('#5 returning from spectate onto a newly solid tile auto-nudges player free',
            specNudge.sw652 && (specNudge.x !== 50 || specNudge.y !== 53) && !specNudge.trapped, JSON.stringify(specNudge));

        // 0.2.8 #5 wall-crossing guard: Map 111 EV269 @(30,31) sits right above an impassable wall
        // separating the corridor from the locked treasure room at (30,32). Even with a peer waiting
        // on the other side of the wall at (30,32), auto-nudge must stay on the same side (y <= 31).
        await moveTo([a, b], 111, [[30, 31], [30, 32]]);
        await a.evaluate(() => {
            $gameSwitches.setValue(2646, false);
            $gameMap._interpreter.clear();
            $gameMessage.clear();
            for (const ev of $gameMap.events()) if (ev && ev._trigger === 3) { ev._starting = false; ev.erase(); }
        });
        await b.evaluate(() => Coop.reportPresence(true));
        await waitFor(a, () => Coop.peersHere().some((p) => p.x === 30 && p.y === 32), 6000, 'A sees B across wall at (30,32)');
        const wallNudge = await a.evaluate(() => {
            $gameSwitches.setValue(2646, true);
            $gameMap.refresh();
            $gameMap._interpreter.clear();
            $gameTemp.clearCommonEvent();
            $gameMessage.clear();
            $gamePlayer._moveRouteForcing = false;
            $gamePlayer.setTransparent(false);
            $gamePlayer.setThrough(false);
            for (const ev of $gameMap.events()) {
                if (!ev) continue;
                ev._starting = false;
                if (ev._trigger === 3) ev.erase();
            }
            $gamePlayer.locate(30, 31);
            const blockedSouth = !($gameMap.isPassable(30, 31, 2) && $gameMap.isPassable(30, 32, 8));
            const trapped = Coop.playerTrappedInSolid();
            const running = $gameMap.isEventRunning();
            const moved = Coop.nudgeOutOfSolid(false);
            return { blockedSouth, trapped, running, moved, x: $gamePlayer.x, y: $gamePlayer.y, stillTrapped: Coop.playerTrappedInSolid() };
        });
        check('#5 nudgeOutOfSolid escapes solid tile on Map 111 EV269 without crossing wall into (30,32)',
            wallNudge.blockedSouth && wallNudge.trapped && wallNudge.moved && wallNudge.y <= 31 && !wallNudge.stillTrapped,
            JSON.stringify(wallNudge));

        // 0.2.8 #6: Leaving battle (owner) and spectate (guest) emits st:'map' immediately on Scene_Map.start
        // without emitting a bogus st:'battle' / st:'menu' packet during terminate / leaveSpectate.
        await moveTo([a, b], 11, [[45, 53], [46, 53]]);
        for (const p of [a, b]) {
            await p.evaluate(() => {
                $gameMap._interpreter.clear();
                $gameMessage.clear();
                for (const ev of $gameMap.events()) if (ev && ev._trigger === 3) { ev._starting = false; ev.erase(); }
                Coop.reportPresence(true);
            });
            await waitFor(p, () => !$gameMap.isEventRunning() && !$gameMessage.isBusy(), 6000, p.label + ' idle before #6 battle');
        }
        await waitFor(a, () => Coop.peersHere().some((p) => p.st === 'map'), 6000, 'A sees B on map before #6');
        await a.evaluate(() => { BattleManager.setup(1, true, true); SceneManager.push(Scene_Battle); });
        await waitFor(a, () => BattleManager._phase === 'input', 20000, 'A battle for #6 presence');
        await waitFor(b, () => SceneManager._scene instanceof Scene_CoopSpectate && Coop.battle && Coop.battle.role === 'guest', 15000, 'B spectating for #6 presence');
        for (const p of [a, b]) {
            await p.evaluate(() => {
                window._pLog = [];
                window._mapUpdateSeen = false;
                window._origMapUpdP = Scene_Map.prototype.update;
                Scene_Map.prototype.update = function () {
                    window._mapUpdateSeen = true;
                    return window._origMapUpdP.apply(this, arguments);
                };
                window._origSendP = Coop.send;
                Coop.send = function (m) {
                    if (m && m.t === 'p') window._pLog.push({ st: m.st, br: m.br, scene: SceneManager._scene && SceneManager._scene.constructor.name, afterUpdate: !!window._mapUpdateSeen });
                    return window._origSendP.apply(this, arguments);
                };
            });
        }
        await a.evaluate(() => BattleManager.abort());
        await waitFor(a, () => SceneManager._scene instanceof Scene_Map && !Coop.battle && SceneManager._scene.isActive(), 15000, 'A back on map for #6');
        await waitFor(b, () => SceneManager._scene instanceof Scene_Map && !Coop.battle && SceneManager._scene.isActive(), 15000, 'B back on map for #6');
        const pLogs = await Promise.all([a, b].map((p) => p.evaluate(() => {
            if (window._origSendP) { Coop.send = window._origSendP; window._origSendP = null; }
            if (window._origMapUpdP) { Scene_Map.prototype.update = window._origMapUpdP; window._origMapUpdP = null; }
            return window._pLog || [];
        })));
        const firstMapA = pLogs[0].find((e) => e.st === 'map');
        const firstMapB = pLogs[1].find((e) => e.st === 'map');
        const staleA = pLogs[0].some((e) => e.st === 'battle' && e.br === '');
        const staleB = pLogs[1].some((e) => e.st === 'menu');
        check('#6 leaving battle/spectate emits st:"map" immediately on Scene_Map.start without stale intermediate state',
            !!firstMapA && !firstMapA.afterUpdate && !staleA && !!firstMapB && !firstMapB.afterUpdate && !staleB,
            JSON.stringify({ a: pLogs[0].slice(0, 4), b: pLogs[1].slice(0, 4) }));

        //--- #2: Intercepted battle & post-spectate restore pitch-black screen, clear 410/202, protect forced move routes, keep 2968 private ---
        await b.evaluate(() => { $gameSwitches.setValue(2968, true); $gameSwitches.setValue(2905, true); });
        await waitFor(a, () => $gameSwitches.value(2905), 5000, 'A hears canary 2905').catch(() => {});
        const hideLatch = await a.evaluate(() => ({ canary: $gameSwitches.value(2905), sw2968: $gameSwitches.value(2968), shared: Coop.world.isShared('sw', 2968) }));
        await b.evaluate(() => $gameSwitches.setValue(2968, false));
        check('#2 Trortur hide switch 2968 stays private', hideLatch.canary && !hideLatch.sw2968 && !hideLatch.shared, JSON.stringify(hideLatch));

        await moveTo([a, b], 53, [[50, 35], [30, 35]], true);
        // Ensure A is map owner, test that remote ev packet never clobbers B's forced move route on EV132.
        await waitFor(a, () => Coop.events.amOwner(), 8000, 'A owns map 53').catch(() => {});
        const routeKept = await (async () => {
            await b.evaluate(() => {
                const ev = $gameMap.event(132);
                ev.locate(53, 35);
                ev.forceMoveRoute({ list: [{ code: 15, parameters: [120] }, { code: 0 }], repeat: false, skippable: false, wait: false });
            });
            await a.evaluate(() => {
                const ev = $gameMap.event(132);
                ev.locate(53, 37);
                Coop.send({ t: 'ev', m: 53, e: [[132, 53, 37, 2, 4, 0]], bump: 1 });
            });
            await sleep(500);
            return b.evaluate(() => {
                const ev = $gameMap.event(132);
                const pos = [ev.x, ev.y];
                ev._moveRouteForcing = false;
                return pos;
            });
        })();
        check('#2 remote event sync does not overwrite an event mid-forced move route',
            routeKept[0] === 53 && routeKept[1] === 35, JSON.stringify(routeKept));

        // A holds EV286 in battle; B runs EV286's black-screen pre-battle setup and hits command301.
        await a.evaluate(() => {
            $gameMap._interpreter.setup([{ code: 301, indent: 0, parameters: [0, 17, true, true] }, { code: 0, indent: 0, parameters: [] }], 286);
        });
        await waitFor(a, () => Coop.battle && Coop.battle.role === 'owner' && BattleManager._phase === 'input', 20000, 'A in EV286 fight');
        await waitFor(b, () => { const h = Coop.events.holdOf(286); return h && h.k === 'battle'; }, 6000, 'B hears EV286 hold');
        await b.evaluate(() => {
            $gameScreen.startTint([-255, -255, -255, 0], 1);
            $gameScreen.startFadeOut(1);
            $gamePlayer.setTransparent(true);
            $gameSystem.disableMenu();
            $gameSwitches.setValue(410, true);
            $gameSwitches.setValue(202, true);
            window._ce66Seen = false;
            const origRes = $gameTemp.reserveCommonEvent;
            window._origResCe = origRes;
            $gameTemp.reserveCommonEvent = function (id) {
                if (id === 66) window._ce66Seen = true;
                return origRes.apply(this, arguments);
            };
        });
        await sleep(150);
        await b.evaluate(() => {
            $gameSwitches.setValue(146, false);
            const list = $dataMap.events[286].pages[0].list;
            const idx = list.findIndex((c) => c && c.code === 301);
            const indent = list[idx].indent;
            const end = list.findIndex((c, i) => i > idx && c && c.code === 604 && c.indent === indent);
            const pre = [
                { code: 211, indent, parameters: [0] },
                { code: 135, indent, parameters: [0] },
            ];
            const slice = pre.concat(list.slice(idx, end + 1), [{ code: 0, indent, parameters: [] }]);
            $gameMap._interpreter.setup(slice, 286);
            // Simulate a prior Show Choices (choice 0) at the same indent: skipped 301 must not run IF_WIN (601 -> sw 146).
            $gameMap._interpreter._branch[indent] = 0;
        });
        await waitFor(b, () => SceneManager._scene instanceof Scene_CoopSpectate && Coop.battle && Coop.battle.role === 'guest', 15000, 'B joins EV286 fight');
        const mid2 = await b.evaluate(() => {
            if (window._origResCe) { $gameTemp.reserveCommonEvent = window._origResCe; window._origResCe = null; }
            return {
                sw410: $gameSwitches.value(410), sw202: $gameSwitches.value(202), sw146: $gameSwitches.value(146),
                ce66: !!window._ce66Seen, transparent: $gamePlayer.isTransparent(), menu: $gameSystem.isMenuEnabled(),
            };
        });
        await a.evaluate(() => BattleManager.abort());
        await waitFor(b, () => SceneManager._scene instanceof Scene_Map && !Coop.battle && SceneManager._scene.isActive(), 15000, 'B back on map 53');
        await waitFor(b, () => $gameScreen.brightness() === 255 && $gameScreen.tone()[0] > -100, 5000, 'B screen fade/tint restored').catch(() => {});
        const post2 = await b.evaluate(() => ({
            bright: $gameScreen.brightness(),
            tone: $gameScreen.tone().slice(),
        }));
        check('#2 intercepted EV286 clears 410/202, restores visibility/menu, skips stale IF_WIN branch, reserves CE 66, and restores screen',
            !mid2.sw410 && !mid2.sw202 && !mid2.sw146 && mid2.ce66 && !mid2.transparent && mid2.menu && post2.bright === 255 && post2.tone[0] > -100,
            JSON.stringify({ mid2, post2 }));

        //--- #3: Non-owner phantom bump behind walls/bars, far snap, stale evbump vs genuine bump + #12b flee stun ---
        await moveTo([a, b], 75, [[10, 10], [12, 10]], true);
        await waitFor(a, () => Coop.events.amOwner(), 8000, 'A owns map 75');
        // Find a real impassable wall pair and a real open adjacent pair on Map 75 for EV28 (trig=2).
        const pairs = await a.evaluate(() => {
            const ev = $gameMap.event(28);
            ev.setThrough(false);
            ev.setPriorityType(1);
            let wall = null, open = null;
            const dirs = [[2, 0, 1], [4, -1, 0], [6, 1, 0], [8, 0, -1]];
            for (let y = 5; y < $gameMap.height() - 5 && (!wall || !open); y++) {
                for (let x = 5; x < $gameMap.width() - 5 && (!wall || !open); x++) {
                    if (!$gameMap.isValid(x, y)) continue;
                    const anyPass = dirs.some(([d]) => $gameMap.isPassable(x, y, d));
                    if (!anyPass) continue;
                    for (const [d, dx, dy] of dirs) {
                        const nx = x + dx, ny = y + dy;
                        if (!$gameMap.isValid(nx, ny)) continue;
                        const pass = ev.isMapPassable(x, y, d);
                        if (!pass && !wall) wall = { ex: x, ey: y, px: nx, py: ny, d };
                        if (pass && !open && !$gameMap.eventsXyNt(nx, ny).length && dirs.some(([dd]) => $gameMap.isPassable(nx, ny, dd)) && x > 10 && y > 10 && Math.abs(x - 46) < 20 && Math.abs(y - 23) < 20) open = { ex: x, ey: y, px: nx, py: ny, d };
                    }
                }
            }
            return { wall, open };
        });
        check('#3 found real wall and open pairs on Map 75', !!(pairs.wall && pairs.open), JSON.stringify(pairs));

        // (a) Wall/bars separation: enemy cannot start combat through an impassable wall.
        await b.evaluate((p) => {
            $gamePlayer.locate(p.px, p.py);
            const ev = $gameMap.event(28);
            ev.setThrough(false);
            ev.setPriorityType(1);
            ev.locate(p.ex, p.ey);
            ev.setDirection(p.d);
            Coop.events.markKnown(ev);
            ev.checkEventTriggerTouch(p.px, p.py);
        }, pairs.wall);
        await sleep(300);
        const wallBattle = await b.evaluate(() => !!Coop.battle || $gameMap.isEventRunning());
        check('#3 enemy separated by impassable wall/bars cannot trigger combat', !wallBattle, 'wallBattle=' + wallBattle);

        // (b) Stale evbump when enemy's logical tile arrived adjacent but sprite is still visually > 1.5 tiles away is rejected.
        await b.evaluate((p) => {
            $gamePlayer.locate(p.px, p.py);
            const ev = $gameMap.event(28);
            ev.setThrough(false);
            ev.setPriorityType(1);
            ev.locate(p.ex, p.ey);
            ev.setDirection(p.d);
            Coop.events.markKnown(ev);
            ev._realX = p.ex + 3;
            ev._realY = p.ey;
        }, pairs.open);
        await a.evaluate((idB, p) => {
            Coop.sendTo(idB, 'evbump', { m: 75, e: 28, x: p.ex, y: p.ey, d: p.d, tx: p.px, ty: p.py });
        }, s.idB, pairs.open);
        await sleep(400);
        const staleBattle = await b.evaluate(() => !!Coop.battle || $gameMap.isEventRunning());
        check('#3 stale evbump when enemy is visually > 1.5 tiles away is rejected', !staleBattle, 'staleBattle=' + staleBattle);

        // (c) Far snap (> 2 tiles) via ev packet does not auto-touch B.
        await b.evaluate((p) => {
            const ev = $gameMap.event(28);
            ev.locate(p.ex + 5, p.ey);
            Coop.events.markKnown(ev);
        }, pairs.open);
        await a.evaluate((p) => {
            Coop.send({ t: 'ev', m: 75, e: [[28, p.ex, p.ey, p.d, 4, 0]], bump: 1 });
        }, pairs.open);
        await sleep(400);
        const snapBattle = await b.evaluate(() => !!Coop.battle || $gameMap.isEventRunning());
        check('#3 far position snap does not trigger phantom touch combat', !snapBattle, 'snapBattle=' + snapBattle);

        // (d) Positive control: genuine unobstructed adjacent bump from owner triggers combat on B!
        await b.evaluate((p) => {
            $gamePlayer.locate(p.px, p.py);
            const ev = $gameMap.event(28);
            ev.setThrough(false);
            ev.setPriorityType(1);
            ev.locate(p.ex, p.ey);
            ev.setDirection(p.d);
            Coop.reportPresence(true);
        }, pairs.open);
        await waitFor(a, (p) => {
            const peer = Coop.peersHere()[0];
            return peer && peer.x === p.px && peer.y === p.py;
        }, 6000, 'A sees B at open tile', pairs.open);
        await b.evaluate((p) => {
            const ev = $gameMap.event(28);
            ev.locate(p.ex, p.ey);
            ev.setDirection(p.d);
        }, pairs.open);
        await a.evaluate((p) => {
            $gamePlayer.locate(Math.max(1, p.ex - 10), p.ey);
            const ev = $gameMap.event(28);
            ev.setThrough(false);
            ev.setPriorityType(1);
            ev.locate(p.ex, p.ey);
            ev.setDirection(p.d);
            // Drive real owner moveStraight toward B while swapped onto B.
            const peer = Coop.peersHere()[0];
            const px = $gamePlayer._x, py = $gamePlayer._y;
            $gamePlayer._x = peer.x; $gamePlayer._y = peer.y;
            Coop.events._swapped = true; Coop.events._swappedTarget = peer;
            try { ev.moveStraight(p.d); } finally {
                $gamePlayer._x = px; $gamePlayer._y = py;
                Coop.events._swapped = false; Coop.events._swappedTarget = null;
            }
        }, pairs.open);
        const realBumpOk = await waitFor(b, () => !!Coop.battle && Coop.battle.role === 'owner' && BattleManager._phase === 'input',
            20000, 'B enters combat on genuine adjacent bump').then(() => true, () => false);
        check('#3 genuine unobstructed adjacent owner bump still starts combat on follower', realBumpOk);

        // (e) #12b: Fleeing as non-owner stuns enemy on map owner and grants local flee immunity.
        if (realBumpOk) {
            await b.evaluate(() => {
                BattleManager._escaped = true;
                BattleManager.abort();
            });
            const [stunned, bFlee] = await Promise.all([
                waitFor(a, () => Coop.events.isStunned(28), 6000, 'A stuns EV28 after B fled').then(() => true, () => false),
                (async () => {
                    await waitFor(b, () => SceneManager._scene instanceof Scene_Map && !Coop.battle && SceneManager._scene.isActive(), 15000, 'B returned from fled battle');
                    return b.evaluate(() => {
                        const immune = Coop.events.isFleeImmune(28);
                        const ev = $gameMap.event(28);
                        ev.checkEventTriggerTouch($gamePlayer.x, $gamePlayer.y);
                        return { immune, retriggered: !!Coop.battle || $gameMap.isEventRunning() };
                    });
                })(),
            ]);
            check('#12b fleeing as non-owner stuns enemy on map owner and blocks immediate re-catch',
                stunned && bFlee.immune && !bFlee.retriggered, JSON.stringify({ stunned, bFlee }));
        } else {
            check('#12b fleeing as non-owner stuns enemy on map owner and blocks immediate re-catch', false, 'skipped because bump did not start');
        }

        // Mixed-version safety: map ownership handoff must reset _ownerHasBump so a legacy 0.2.6 owner's touches still work.
        const bumpReset = await b.evaluate((origOwner) => {
            Coop.events._ownerHasBump = true;
            Coop.emit('owner', { mapId: 75, id: 99 });
            const after = Coop.events._ownerHasBump;
            Coop.emit('owner', { mapId: 75, id: origOwner });
            return { after };
        }, s.idA);
        check('#3 map ownership change resets _ownerHasBump for mixed-version 0.2.6 owners',
            bumpReset.after === false, JSON.stringify(bumpReset));

        //--- #6: Online simultaneous battle collision tie-breaker & Map 136 EV6 IF_WIN transfer to Map 137 ---
        await moveTo([a, b], 136, [[19, 11], [19, 12]]);
        await a.evaluate(() => { $gameSwitches.setValue(1809, false); Coop.world.flush(); });
        await waitFor(b, () => !$gameSwitches.value(1809), 5000, 'sw 1809 off on B');
        // Buffer outgoing evh on both A and B so both enter BattleManager.setup online before hearing each other.
        for (const p of [a, b]) {
            await p.evaluate(() => {
                window._heldEvh = [];
                window._origSendEvh = Coop.send;
                Coop.send = function (msg) {
                    if (msg && msg.t === 'evh' && msg.k === 'battle') { window._heldEvh.push(msg); return; }
                    return window._origSendEvh.apply(this, arguments);
                };
            });
        }
        await Promise.all([
            a.evaluate(() => {
                const list = $dataMap.events[6].pages[0].list;
                const idx = list.findIndex((c) => c && c.code === 301);
                $gameMap._interpreter.setup(list.slice(idx), 6);
            }),
            b.evaluate(() => {
                const list = $dataMap.events[6].pages[0].list;
                const idx = list.findIndex((c) => c && c.code === 301);
                $gameMap._interpreter.setup(list.slice(idx), 6);
            }),
        ]);
        await Promise.all([
            waitFor(a, () => Coop.battle && Coop.battle.role === 'owner' && window._heldEvh.length > 0, 15000, 'A entered EV6 fight'),
            waitFor(b, () => Coop.battle && Coop.battle.role === 'owner' && window._heldEvh.length > 0, 15000, 'B entered EV6 fight'),
        ]);
        // Release the simultaneous evh messages: lower ID (A) stays owner, higher ID (B) aborts cleanly and joins A!
        for (const p of [a, b]) {
            await p.evaluate(() => {
                const orig = window._origSendEvh;
                Coop.send = orig;
                for (const m of window._heldEvh) orig.call(Coop, m);
                window._heldEvh = [];
            });
        }
        await waitFor(b, () => SceneManager._scene instanceof Scene_CoopSpectate && Coop.battle && Coop.battle.role === 'guest', 20000, 'B merged into A fight').catch(() => {});
        await waitFor(a, () => Coop.battle && Coop.battle.role === 'owner' && BattleManager._phase === 'input'
            && (Coop.battle.guests.size + Coop.battle.pending.length) >= 1, 20000, 'A has B in EV6 fight').catch(() => {});
        const merged = await Promise.all([
            a.evaluate(() => ({ role: Coop.battle && Coop.battle.role, guests: Coop.battle ? Coop.battle.guests.size + Coop.battle.pending.length : 0 })),
            b.evaluate(() => ({ role: Coop.battle && Coop.battle.role, scene: SceneManager._scene.constructor.name })),
        ]);
        check('#6 online simultaneous battle collision merges higher ID into lower ID cleanly',
            merged[0].role === 'owner' && merged[0].guests >= 1 && merged[1].role === 'guest' && merged[1].scene === 'Scene_CoopSpectate',
            JSON.stringify(merged));

        // Now A wins Map 136 EV6 -> IF_WIN transfers to Map 137 -> both A and B arrive on Map 137!
        await winBattle(a);
        const on137A = await waitFor(a, () => $gameMap.mapId() === 137 && SceneManager._scene instanceof Scene_Map && !$gamePlayer.isTransferring(), 20000, 'A on map 137').then(() => true, () => false);
        const on137B = await waitFor(b, () => $gameMap.mapId() === 137 && SceneManager._scene instanceof Scene_Map && !$gamePlayer.isTransferring(), 20000, 'B brought to map 137').then(() => true, () => false);
        check('#6 Map 136 EV6 IF_WIN transfer brings joined guest to Map 137 too', on137A && on137B, JSON.stringify({ on137A, on137B }));

        //--- #8: Multi-tile boss cluster (Map 160 EV505/EV504) & #10: Post-win parallel ambush protection (EV140) ---
        await moveTo([a, b], 160, [[58, 41], [57, 41]]);
        await a.evaluate(() => {
            $gameSwitches.setValue(1847, true);
            $gameSwitches.setValue(2748, false);
            $gameSwitches.setValue(1875, false);
            $gameSwitches.setValue(2830, false);
            Coop.world.flush();
        });
        await waitFor(b, () => $gameSwitches.value(1847) && !$gameSwitches.value(2748), 6000, 'Map 160 switches synced');
        await a.evaluate(() => {
            // Include a post-win cutscene Wait (360 frames) so A stays in EV505's post-win scene during #10.
            $gameMap._interpreter.setup([
                { code: 301, indent: 0, parameters: [0, 126, false, true] },
                { code: 230, indent: 0, parameters: [360] },
                { code: 0, indent: 0, parameters: [] },
            ], 505);
        });
        await waitFor(a, () => Coop.battle && Coop.battle.role === 'owner' && BattleManager._phase === 'input', 20000, 'A in EV505 troop 126');
        await waitFor(b, () => { const h = Coop.events.holdOf(505); return h && h.k === 'battle'; }, 6000, 'B hears EV505 hold');
        // B triggers sibling cluster event EV504 -> must join A's fight, not start a second one!
        await b.evaluate(() => {
            $gameMap._interpreter.setup([{ code: 301, indent: 0, parameters: [0, 126, false, true] }, { code: 0, indent: 0, parameters: [] }], 504);
        });
        await waitFor(b, () => SceneManager._scene instanceof Scene_CoopSpectate && Coop.battle && Coop.battle.role === 'guest', 15000, 'B joins EV505 via EV504').catch(() => {});
        const clusterOk = await b.evaluate(() => ({ role: Coop.battle && Coop.battle.role, scene: SceneManager._scene.constructor.name }));
        // Negative controls: unrelated stationary/roaming checks stay false, and independent
        // enemies sharing a troop (disjoint death switches, visible NPC sprites, or only a
        // map-wide aggro switch like Map 16's 570) must NEVER be grouped by sameCluster.
        const clusterNeg = await a.evaluate(() => {
            const unrelated = Coop.events.sameCluster(505, 140, 126);
            const evs = $dataMap.events;
            const origLen = evs.length;
            const id1 = origLen, id2 = origLen + 1, id3 = origLen + 2, id4 = origLen + 3, id5 = origLen + 4, id6 = origLen + 5;
            evs[id1] = { id: id1, x: 20, y: 20, pages: [
                { moveType: 0, trigger: 0, image: { characterName: 'cavedweller' }, conditions: {}, list: [{ code: 301, parameters: [0, 35] }, { code: 121, parameters: [570, 570, 0] }, { code: 121, parameters: [571, 571, 0] }] },
                { moveType: 0, trigger: 0, image: { characterName: '' }, conditions: { switch1Valid: true, switch1Id: 571 }, list: [] },
            ] };
            evs[id2] = { id: id2, x: 22, y: 20, pages: [
                { moveType: 0, trigger: 0, image: { characterName: 'cavedweller' }, conditions: {}, list: [{ code: 301, parameters: [0, 35] }, { code: 121, parameters: [570, 570, 0] }, { code: 121, parameters: [572, 572, 0] }] },
                { moveType: 0, trigger: 0, image: { characterName: '' }, conditions: { switch1Valid: true, switch1Id: 572 }, list: [] },
            ] };
            evs[id3] = { id: id3, x: 20, y: 20, pages: [{ moveType: 0, trigger: 0, image: { characterName: '' }, conditions: {}, list: [{ code: 301, parameters: [0, 35] }, { code: 121, parameters: [571, 571, 0] }] }] };
            evs[id4] = { id: id4, x: 22, y: 20, pages: [{ moveType: 0, trigger: 0, image: { characterName: '' }, conditions: {}, list: [{ code: 301, parameters: [0, 35] }, { code: 121, parameters: [572, 572, 0] }] }] };
            evs[id5] = { id: id5, x: 20, y: 20, pages: [{ moveType: 0, trigger: 0, image: { characterName: 'cavedweller' }, conditions: {}, list: [{ code: 301, parameters: [0, 35] }] }] };
            evs[id6] = { id: id6, x: 22, y: 20, pages: [{ moveType: 0, trigger: 0, image: { characterName: 'cavedweller' }, conditions: {}, list: [{ code: 301, parameters: [0, 35] }] }] };
            try {
                return {
                    unrelated,
                    villagersGlobalAggro: Coop.events.sameCluster(id1, id2, 35),
                    disjointNoSs: Coop.events.sameCluster(id3, id4, 35),
                    spritesNoWrites: Coop.events.sameCluster(id5, id6, 35),
                    // Ending D p2 (New Gods troop 122, invisible trigger tiles, no shared writes) still matches.
                    endingD: Coop.events.sameCluster(504, 505, 122),
                };
            } finally { evs.length = origLen; }
        });
        check('#8 multi-tile boss cluster (EV504/EV505) joins active fight while independent enemies sharing a troop stay separate',
            clusterOk.role === 'guest' && clusterOk.scene === 'Scene_CoopSpectate'
            && !clusterNeg.unrelated && !clusterNeg.villagersGlobalAggro && !clusterNeg.disjointNoSs && !clusterNeg.spritesNoWrites && clusterNeg.endingD,
            JSON.stringify({ clusterOk, clusterNeg }));

        // #10: Win EV505 together; B returns to Map 160 with EV140 (blight_incoming parallel ambush, troop 191) armed!
        await b.evaluate(() => {
            $gameSwitches.setValue(2830, false);
            $gameSwitches.setValue(2512, true);
        });
        await winBattle(a);
        await waitFor(b, () => SceneManager._scene instanceof Scene_Map && !Coop.battle && SceneManager._scene.isActive(), 20000, 'B back on Map 160 after EV505 win');
        // Fast-forward EV140's parallel interpreter straight to its code 301 ambush (as if its wait timer just expired!).
        await b.evaluate(() => {
            const ev140 = $gameMap.event(140);
            if (ev140 && ev140._interpreter) {
                ev140._interpreter.setup([{ code: 301, indent: 0, parameters: [0, 191, false, true] }, { code: 0, indent: 0, parameters: [] }], 140);
            }
        });
        await sleep(1000);
        const postWin = await b.evaluate(() => ({
            protected: Coop.events.postWinProtected(),
            inBattle: !!Coop.battle,
            scene: SceneManager._scene.constructor.name,
        }));
        check('#10 post-win guest protection pauses Map 160 EV140 blight ambush while owner cutscene runs',
            postWin.protected && !postWin.inBattle && postWin.scene === 'Scene_Map', JSON.stringify(postWin));
        // #10 high-RTT regression: a late to:bjoin arriving right after the fight ends must still
        // receive won/ev/evMap/tr on to:bend so the guest gets post-win ambush protection on slow links.
        const lateJoinBend = await a.evaluate((guestId) => {
            let sent = null;
            const origSend = Coop.send;
            Coop.send = function (m) { if (m && m.t === 'to' && m.k === 'bend' && m.to === guestId) sent = m; };
            try { Coop.emit('to:bjoin', { from: guestId }); } finally { Coop.send = origSend; }
            return sent;
        }, s.idB);
        check('#10 late bjoin arriving just after win still receives won/ev/evMap metadata on bend',
            !!(lateJoinBend && lateJoinBend.aborted && lateJoinBend.won && lateJoinBend.ev === 505 && lateJoinBend.evMap === 160),
            JSON.stringify(lateJoinBend));
        await b.evaluate(() => {
            $gameSwitches.setValue(2512, false);
            $gameSwitches.setValue(2830, true);
            Coop.events.clearPostWinGuard();
        });

        // #6 negative control: after winning EV505, A walking through an unrelated normal door (trigger <= 1, eventId !== 505)
        // must NOT send to:btransfer or forcibly teleport B off Map 160.
        await b.evaluate(() => {
            window._gotDoorTransfer = 0;
            Coop.on('to:btransfer', () => { window._gotDoorTransfer++; });
        });
        await a.evaluate(() => {
            const door = $gameMap.events().find((e) => e && e._eventId !== 505 && e._trigger <= 1);
            $gameMap._interpreter.clear();
            $gameMap._interpreter.setup([{ code: 201, indent: 0, parameters: [0, 146, 10, 10, 2, 0] }, { code: 0, indent: 0, parameters: [] }], door ? door._eventId : 1);
        });
        await waitFor(a, () => $gameMap.mapId() === 146 && SceneManager._scene instanceof Scene_Map && !$gamePlayer.isTransferring(), 15000, 'A walked through normal door to map 146');
        await sleep(800);
        const bStayed = await b.evaluate(() => ({
            mapId: $gameMap.mapId(),
            transferring: $gamePlayer.isTransferring(),
            gotTransfer: window._gotDoorTransfer || 0,
        }));
        check('#6 normal door transfer after a won fight does not forcibly yank partner off the map',
            bStayed.mapId === 160 && !bStayed.transferring && bStayed.gotTransfer === 0, JSON.stringify(bStayed));

        //--- #9: Throne 1839 stays local; 2748 No_Legarde suppressed when teammate carries Le'garde; 1847 clears 2748 ---
        await moveTo([a, b], 146, [[10, 10], [11, 10]]);
        await a.evaluate(() => {
            for (const id of [1839, 1845, 2286, 1847, 2748]) $gameSwitches.setValue(id, false);
            if (!$gameParty._actors.includes(6)) $gameParty.addActor(6);
            Coop.world.flush();
            Coop.reportPresence(true);
        });
        await b.evaluate(() => {
            for (const id of [1839, 1845, 2286, 1847, 2748]) $gameSwitches._data[id] = false;
        });
        await waitFor(b, () => Coop.others().some((p) => Array.isArray(p.pa) && p.pa.includes(6)), 8000, 'B sees A carrying Le\'garde');
        await b.evaluate(() => {
            $gameSwitches.setValue(1839, true);
            $gameSwitches.setValue(1845, true);
            $gameSwitches.setValue(2286, true);
            $gameSwitches.setValue(2748, true);
            $gameSwitches.setValue(2902, true);
        });
        await waitFor(a, () => $gameSwitches.value(2902), 6000, 'A hears canary 2902').catch(() => {});
        const throne = await Promise.all([
            a.evaluate(() => ({
                canary: $gameSwitches.value(2902),
                sw1839: $gameSwitches.value(1839),
                sw1845: $gameSwitches.value(1845),
                sw2286: $gameSwitches.value(2286),
                sw2748: $gameSwitches.value(2748),
            })),
            b.evaluate(() => ({ sw2748: $gameSwitches.value(2748) })),
        ]);
        check('#9 throne switches stay local and 2748 No_Legarde is suppressed when living teammate carries Le\'garde',
            throne[0].canary && !throne[0].sw1839 && !throne[0].sw1845 && !throne[0].sw2286
            && !throne[0].sw2748 && !throne[1].sw2748, JSON.stringify(throne));

        // #9 Void recovery: if B sits and arrives in Map 160 (Void) with 1847 & 2748 both off,
        // 2748 stays off while A holds Le'garde, then turns on automatically once A loses Le'garde
        // so B can never be softlocked in the Void.
        await b.evaluate(() => { Coop.world._voidLegardeWaitMs = 1500; $gamePlayer.reserveTransfer(160, 57, 41, 2, 0); });
        await waitFor(b, () => $gameMap.mapId() === 160 && SceneManager._scene instanceof Scene_Map && !$gamePlayer.isTransferring(), 20000, 'B in Map 160 Void');
        await sleep(2200);
        const stayedOff = await b.evaluate(() => !$gameSwitches.value(2748) && !$gameSwitches.value(1847));
        await a.evaluate(() => { $gameParty.removeActor(6); Coop.reportPresence(true); });
        await waitFor(b, () => $gameSwitches.value(2748), 8000, 'B auto-recovers 2748 in Void after A loses Le\'garde').catch(() => {});
        await waitFor(a, () => $gameSwitches.value(2748), 6000, 'A receives recovered 2748').catch(() => {});
        const voidRec = await Promise.all([
            b.evaluate(() => $gameSwitches.value(2748)),
            a.evaluate(() => $gameSwitches.value(2748)),
        ]);
        check('#9 Void player auto-recovers 2748 if teammate loses Le\'garde (no Void softlock)',
            stayedOff && voidRec[0] && voidRec[1], JSON.stringify({ stayedOff, voidRec }));

        // Even if a legacy peer set 2748 earlier, turning 1847 on clears 2748 on both machines.
        await b.evaluate(() => { $gameSwitches._data[2748] = true; });
        await a.evaluate(() => {
            $gameSwitches._data[2748] = true;
            $gameSwitches.setValue(1847, true);
            Coop.world.flush();
        });
        await waitFor(b, () => $gameSwitches.value(1847) && !$gameSwitches.value(2748), 6000, '1847 clears 2748 on B').catch(() => {});
        const cleared = await Promise.all([
            a.evaluate(() => ({ sw1847: $gameSwitches.value(1847), sw2748: $gameSwitches.value(2748) })),
            b.evaluate(() => ({ sw1847: $gameSwitches.value(1847), sw2748: $gameSwitches.value(2748) })),
        ]);
        check('#9 turning 1847 on clears stale 2748 so Ending C cannot be shadowed by Ending D',
            cleared[0].sw1847 && !cleared[0].sw2748 && cleared[1].sw1847 && !cleared[1].sw2748, JSON.stringify(cleared));

        //--- 0.2.8 #13: Parallel-event battle (Map 124 EV100 Black Witch dream room) sets eventId (even with
        // an unrelated main interpreter eventId), cleans up its own interpreter on merge, & transfers guest on win ---
        await moveTo([a, b], 124, [[52, 20], [53, 20]]);
        for (const p of [a, b]) {
            await p.evaluate(() => {
                $gameMap._interpreter.clear();
                $gameMessage.clear();
                for (const ev of $gameMap.events()) {
                    if (ev && ev._trigger === 3) { ev._starting = false; ev.erase(); }
                    if (ev && ev._eventId === 100 && ev._interpreter) ev._interpreter.clear();
                }
                Coop.reportPresence(true);
            });
        }
        await waitFor(b, () => !$gameMap.isEventRunning() && !$gameMessage.isBusy(), 6000, 'B idle on Map 124');
        await waitFor(a, () => Coop.peersHere().some((p) => p.st === 'map'), 6000, 'A sees B idle on Map 124');
        await a.evaluate(() => {
            // Put an active unrelated script (event 1) on the main interpreter so pendingBattleEventId must win (A3).
            $gameMap._interpreter.setup([{ code: 230, indent: 0, parameters: [600] }, { code: 0, indent: 0, parameters: [] }], 1);
            const ev100 = $gameMap.event(100);
            if (ev100 && ev100._interpreter) {
                const realList = $dataMap.events[100].pages[0].list;
                const idx = realList.findIndex((c) => c && c.code === 301);
                const end = realList.findIndex((c, i) => i > idx && c && c.code === 604 && c.indent === realList[idx].indent);
                // Slice EV100's real battle block (code 301..604) with first transfer branch active.
                ev100._interpreter.setup(realList.slice(idx, end + 1).concat([{ code: 0, indent: 0, parameters: [] }]), 100);
            }
        });
        await waitFor(a, () => Coop.battle && Coop.battle.role === 'owner' && BattleManager._phase === 'input', 20000, 'A in Map 124 EV100 parallel fight');
        await waitFor(b, () => SceneManager._scene instanceof Scene_CoopSpectate && Coop.battle && Coop.battle.role === 'guest', 15000, 'B auto-joins Map 124 EV100 fight');
        const parInfo = await Promise.all([
            a.evaluate(() => ({ eventId: Coop.battle && Coop.battle.eventId, guests: Coop.battle ? Coop.battle.guests.size + Coop.battle.pending.length : 0 })),
            b.evaluate(() => ({ hold: Coop.events.holdOf(100) })),
        ]);
        // Also verify A4: merging a parallel battle uses b.interp (not an unrelated $gameMap._interpreter).
        await b.evaluate(() => {
            window._a4MainWaitBefore = $gameMap._interpreter._waitMode;
        });
        await winBattle(a);
        const onExitA = await waitFor(a, () => $gameMap.mapId() !== 124 && SceneManager._scene instanceof Scene_Map && !$gamePlayer.isTransferring(), 20000, 'A exited dream room').then(() => true, () => false);
        const exitMapA = await a.evaluate(() => $gameMap.mapId());
        const onExitB = await waitFor(b, (m) => $gameMap.mapId() === m && SceneManager._scene instanceof Scene_Map && !$gamePlayer.isTransferring(), 20000, 'B exited dream room', exitMapA).then(() => true, () => false);
        check('#13 parallel battle (Map 124 EV100) prefers pending eventId over main interpreter, sends hold, and brings guest out on win',
            parInfo[0].eventId === 100 && parInfo[0].guests >= 1 && !!(parInfo[1].hold && parInfo[1].hold.k === 'battle') && onExitA && onExitB,
            JSON.stringify({ parInfo, exitMapA, onExitA, onExitB }));

        // A4 check: colliding parallel battle cleans up its own parallel interpreter (CE 66) without hijacking main interpreter.
        await moveTo([a, b], 124, [[52, 20], [53, 20]]);
        for (const p of [a, b]) {
            await p.evaluate(() => {
                $gameMap._interpreter.clear();
                $gameMessage.clear();
                for (const ev of $gameMap.events()) {
                    if (ev && ev._trigger === 3) { ev._starting = false; ev.erase(); }
                    if (ev && ev._eventId === 100 && ev._interpreter) ev._interpreter.clear();
                }
            });
        }
        const a4Check = await b.evaluate(() => {
            // Put an unrelated branchless script on the main interpreter while EV100 runs its own battle with IF_WIN CE 66.
            $gameMap._interpreter.setup([{ code: 230, indent: 0, parameters: [120] }, { code: 0, indent: 0, parameters: [] }], 1);
            const ev100 = $gameMap.event(100);
            const par = ev100 && ev100._interpreter;
            par.setup([
                { code: 301, indent: 0, parameters: [0, 96, true, true] },
                { code: 601, indent: 0, parameters: [] },
                { code: 117, indent: 1, parameters: [66] },
                { code: 604, indent: 0, parameters: [] },
                { code: 0, indent: 0, parameters: [] },
            ], 100);
            par._index = 1; // right after code 301
            window._a4Ce66 = false;
            const origRes = $gameTemp.reserveCommonEvent;
            $gameTemp.reserveCommonEvent = function (id) { if (id === 66) window._a4Ce66 = true; return origRes.apply(this, arguments); };
            try {
                Coop.battle = { role: 'owner', fight: 'a4', guests: new Map(), invited: new Map(), pending: [], winLate: [], invOf: 0, myInv: null, ctl: '', eventId: 100, interp: par, mapId: 124, troopId: 96, mergingTo: 1, over: true, end: 'merged' };
                Scene_Battle.prototype.terminate.call({ _statusWindow: null, _spriteset: null, _windowLayer: null, _fadeDuration: 0 });
            } catch (e) {
                /* Scene_Base.terminate may touch AudioManager; check state */
            } finally {
                $gameTemp.reserveCommonEvent = origRes;
                Coop.battle = null;
            }
            const mainWait = $gameMap._interpreter._waitMode;
            $gameMap._interpreter.clear();
            par.clear();
            return { ce66: !!window._a4Ce66, mainWait };
        });
        check('#13 A4 merged parallel battle runs cleanup on its own interpreter without hijacking main interpreter',
            a4Check.ce66 && a4Check.mainWait !== 'coopFight', JSON.stringify(a4Check));

        //--- 0.2.8 #14: Ending A Girl altar guard on Map 142 EV25..31 & 1899 (plus A2 late-undo & A5 bot skip) ---
        await moveTo([a, b], 142, [[31, 26], [32, 26]]);
        await a.evaluate(() => {
            for (const id of [1893, 1899]) $gameSwitches.setValue(id, false);
            if (!$gameParty._actors.includes(2)) $gameParty.addActor(2);
            Coop.world.flush();
            Coop.reportPresence(true);
        });
        await b.evaluate(() => {
            for (const id of [1893, 1899]) $gameSwitches._data[id] = false;
            $gameSystem.enableMenu();
        });
        await waitFor(b, () => Coop.others().some((p) => Array.isArray(p.pa) && p.pa.includes(2)), 8000, 'B sees A carrying The Girl');
        const girlBlock = await b.evaluate(() => {
            $gameMap.event(25).start();
            const running = $gameMap.isEventRunning() || $gameMap.event(25).isStarting();
            const menu = $gameSystem.isMenuEnabled();
            // A2: simulate EV25 already having set 410/202, disabled menu, and faded pitch black before
            // the Girl holder reconnected and setValue(1899, true) fired.
            $gameSwitches.setValue(410, true);
            $gameSwitches.setValue(202, true);
            $gameSystem.disableMenu();
            $gameScreen.startTint([-255, -255, -255, 0], 1);
            $gameSwitches.setValue(1899, true);
            $gameSwitches.setValue(2908, true);
            // A5: verify AI bot carrying Actor 2 does NOT trigger teammateHasActor(2).
            const peerA = Coop.others()[0];
            const wasBot = peerA.bot;
            peerA.bot = 1;
            const botBlocks = !!Coop.teammateHasActor(2);
            peerA.bot = wasBot;
            return {
                running, menu,
                sw1899: $gameSwitches.value(1899),
                sw410After: $gameSwitches.value(410),
                sw202After: $gameSwitches.value(202),
                menuAfter: $gameSystem.isMenuEnabled(),
                tintTargetAfter: $gameScreen._toneTarget ? $gameScreen._toneTarget[0] : -999,
                botBlocks,
            };
        });
        await waitFor(a, () => $gameSwitches.value(2908), 6000, 'A hears canary 2908').catch(() => {});
        const aGirl = await a.evaluate(() => ({ canary: $gameSwitches.value(2908), sw1899: $gameSwitches.value(1899) }));
        // Turning 1893 on clears any stale 1899 on both machines.
        await b.evaluate(() => { $gameSwitches._data[1899] = true; });
        await a.evaluate(() => { $gameSwitches._data[1899] = true; $gameSwitches.setValue(1893, true); Coop.world.flush(); });
        await waitFor(b, () => $gameSwitches.value(1893) && !$gameSwitches.value(1899), 6000, '1893 clears 1899 on B').catch(() => {});
        const girlClear = await Promise.all([
            a.evaluate(() => ({ sw1893: $gameSwitches.value(1893), sw1899: $gameSwitches.value(1899) })),
            b.evaluate(() => ({ sw1893: $gameSwitches.value(1893), sw1899: $gameSwitches.value(1899) })),
        ]);
        check('#14 Map 142 altar EV25/1899 held for human Girl holder (not bots), undoes pre-1899 black/menu lock, and 1893 clears 1899',
            !girlBlock.running && girlBlock.menu && !girlBlock.sw1899
            && !girlBlock.sw410After && !girlBlock.sw202After && girlBlock.menuAfter && girlBlock.tintTargetAfter === 0
            && !girlBlock.botBlocks && aGirl.canary && !aGirl.sw1899
            && girlClear[0].sw1893 && !girlClear[0].sw1899 && girlClear[1].sw1893 && !girlClear[1].sw1899,
            JSON.stringify({ girlBlock, aGirl, girlClear }));

        //--- 0.2.8 #15 (B2 + B4 + P1): Revival restores visibility, Resting (997), START (79), death traps, and offers 2nd dead peer ---
        await moveTo([a, b], 1, [[15, 10], [16, 10]]);
        const revCheck = await b.evaluate((idA) => {
            Coop.dead = true;
            $gamePlayer.setTransparent(true);
            $gameSwitches._data[997] = true;
            $gameSwitches._data[351] = true;
            $gameSwitches._data[3038] = true;
            $gameSwitches._data[79] = false;
            $gameSystem.disableMenu();
            Coop.emit('to:revive', { from: idA, m: 1, x: 15, y: 10, ts: $gameMap.tilesetId(), by: 'Ann', limb: null });
            return {
                dead: Coop.dead,
                transparent: $gamePlayer.isTransparent(),
                sw997: $gameSwitches.value(997),
                sw351: $gameSwitches.value(351),
                sw3038: $gameSwitches.value(3038),
                sw79: $gameSwitches.value(79),
                menu: $gameSystem.isMenuEnabled(),
            };
        }, s.idA);
        await waitFor(b, () => SceneManager._scene instanceof Scene_Map && !$gamePlayer.isTransferring(), 10000, 'B back on map 1 after revive');
        check('#15 B2/P1 revival clears invisibility, bed-ambush 997, death-trap latches, and restores START (79) and menu',
            !revCheck.dead && !revCheck.transparent && !revCheck.sw997 && !revCheck.sw351 && !revCheck.sw3038 && revCheck.sw79 && revCheck.menu,
            JSON.stringify(revCheck));

        const multiDead = await a.evaluate(() => {
            // Find the real ritual circle event on Map 1 (or any circle event) and test with 2 dead peers.
            const circle = $gameMap.events().find((ev) => ev && /^circle\d/i.test(ev.event().name));
            if (!circle) return { ok: false, why: 'no circle on map 1' };
            const sw = Coop.circleSwitchOf(circle.event());
            if (sw) $gameSwitches._data[sw] = false;
            const fake1 = { id: 201, name: 'DeadOne', st: 'dead', m: 1 };
            const fake2 = { id: 202, name: 'DeadTwo', st: 'dead', m: 1 };
            Coop.peers.set(201, fake1);
            Coop.peers.set(202, fake2);
            let sentTo = 0;
            const origSendTo = Coop.sendTo;
            Coop.sendTo = function (id, kind) { if (kind === 'revive') sentTo = id; return origSendTo.apply(this, arguments); };
            try {
                $gameMap._interpreter.clear();
                circle.start();
                const list = $gameMap._interpreter._list || [];
                const choiceCmd = list.find((c) => c && c.code === 102);
                const labels = choiceCmd ? choiceCmd.parameters[0] : [];
                Coop.circleAnswer(1); // pick DeadTwo!
                $gameMap._interpreter.clear();
                return { ok: true, labels, sentTo };
            } finally {
                Coop.sendTo = origSendTo;
                Coop.peers.delete(201);
                Coop.peers.delete(202);
            }
        });
        check('#15 B4 ritual circle offers every dead player and lets teammates revive the second dead peer',
            multiDead.ok && multiDead.labels.some((s) => /DeadOne/.test(s)) && multiDead.labels.some((s) => /DeadTwo/.test(s)) && multiDead.sentTo === 202,
            JSON.stringify(multiDead));
    } catch (e) {
        console.error(e);
        check('test ran to the end', false);
    }
    const code = check.finish(s ? [s.a, s.b] : []);
    if (s) await s.close();
    process.exit(code);
})();
