// What players reported, checked where no other suite does (the rest of the
// ledger in TASKS.md names the suite for each report).
//   10/14: "the mouse picks the target": the fight's target follows a resting mouse.
//   10/14: the partner "came in with no legs": a knight's lost legs were the world's.
const { twoPlayers, checker, sleep, waitFor } = require('./common');

const LIMBS = [36, 37, 38, 39, 248, 249, 250, 251, 252, 253, 254, 255, 256, 257, 258, 259]; // the four protagonists' arms and legs

(async () => {
    const check = checker();
    let s;
    try {
        s = await twoPlayers(8524);
        const { a, b } = s;

        // A real mouse moved and wheeled over the game moves nothing the game reads.
        const before = await a.evaluate(() => [TouchInput._mouseOverX, TouchInput._mouseOverY, TouchInput.x, TouchInput.y, TouchInput.wheelY]);
        for (const [x, y] of [[200, 200], [450, 300], [700, 500]]) { await a.mouse.move(x, y); await sleep(60); }
        await a.mouse.wheel({ deltaY: 240 });
        await sleep(300);
        const after = await a.evaluate(() => [TouchInput._mouseOverX, TouchInput._mouseOverY, TouchInput.x, TouchInput.y, TouchInput.wheelY]);
        check('a resting or moving mouse picks nothing (targets stay on the keyboard)', JSON.stringify(before) === JSON.stringify(after), JSON.stringify({ before, after }));

        // Entering the world pushes live presence right away instead of waiting for the next frame tick.
        const pushedOnEnter = await a.evaluate(() => {
            const origSend = Coop.send;
            const sent = [];
            Coop.send = function (m) {
                if (m && m.t === 'p') sent.push(m);
                return origSend.call(this, m);
            };
            try { Coop.emit('entered', { mode: 'again' }); } finally { Coop.send = origSend; }
            return sent.some((m) => m.st && m.st !== 'title');
        });
        check('entering the world sends live presence immediately', pushedOnEnter);

        // #coop-prompt and Coop.peerInReach stay hidden on map 86 (ending) and when either player is transparent.
        for (const p of [a, b]) {
            await p.evaluate(() => {
                for (const ev of $gameMap.events()) if (/hound|guard|enemy|chaser|dog/i.test(ev.event().name)) ev.erase();
            });
        }
        await a.evaluate(() => { $gamePlayer.locate(27, 67); $gamePlayer.setDirection(6); });
        await b.evaluate(() => { $gamePlayer.locate(28, 67); $gamePlayer.setDirection(4); });
        await waitFor(a, () => {
            const el = document.getElementById('coop-prompt');
            return !!Coop.peerInReach() && el && el.style.display === 'block';
        }, 10000, 'A sees interact prompt near B').catch(() => {});
        const shown = await a.evaluate(() => {
            const el = document.getElementById('coop-prompt');
            return !!(el && el.style.display === 'block');
        });
        await a.evaluate(() => $gamePlayer.setTransparent(true));
        await waitFor(a, () => {
            const el = document.getElementById('coop-prompt');
            return !Coop.peerInReach() && el && el.style.display === 'none';
        }, 5000, 'prompt hides when A is transparent').catch(() => {});
        const localTrans = await a.evaluate(() => ({
            reach: !!Coop.peerInReach(),
            disp: document.getElementById('coop-prompt').style.display,
        }));
        await a.evaluate(() => $gamePlayer.setTransparent(false));
        await waitFor(a, () => {
            const el = document.getElementById('coop-prompt');
            return !!Coop.peerInReach() && el && el.style.display === 'block';
        }, 5000, 'prompt returns when A is visible').catch(() => {});
        await b.evaluate(() => $gamePlayer.setTransparent(true));
        await waitFor(a, () => {
            const p = Coop.others().find((x) => x.m === 1);
            const el = document.getElementById('coop-prompt');
            return p && p.tr && !Coop.peerInReach() && el && el.style.display === 'none';
        }, 5000, 'prompt hides when B is transparent').catch(() => {});
        const peerTrans = await a.evaluate(() => ({
            reach: !!Coop.peerInReach(),
            disp: document.getElementById('coop-prompt').style.display,
        }));
        await b.evaluate(() => $gamePlayer.setTransparent(false));
        await waitFor(a, () => {
            const el = document.getElementById('coop-prompt');
            return !!Coop.peerInReach() && el && el.style.display === 'block';
        }, 5000, 'prompt returns when B is visible').catch(() => {});
        const map86Reach = await a.evaluate(() => {
            const wasMap = $gameMap._mapId;
            const peer = Coop.others().find((x) => x.m === wasMap);
            const wasPeerMap = peer ? peer.m : 0;
            try {
                $gameMap._mapId = 86;
                if (peer) peer.m = 86;
                return !!Coop.peerInReach();
            } finally {
                $gameMap._mapId = wasMap;
                if (peer) peer.m = wasPeerMap;
            }
        });
        check('interact prompt stays hidden when either player is transparent or on ending map 86',
            shown && !localTrans.reach && localTrans.disp === 'none' && !peerTrans.reach && peerTrans.disp === 'none' && !map86Reach,
            JSON.stringify({ shown, localTrans, peerTrans, map86Reach }));

        // B's character loses limbs: nobody else's character does, and nobody
        // taking that character later starts without them. The world still syncs.
        await b.evaluate((ids) => { for (const id of ids) $gameSwitches.setValue(id, true); $gameSwitches.setValue(2901, true); }, LIMBS);
        await waitFor(a, () => $gameSwitches.value(2901), 5000, 'A hears a world switch').catch(() => {});
        const lost = await a.evaluate((ids) => ids.filter((id) => $gameSwitches.value(id)), LIMBS);
        check('a protagonist\'s lost limbs stay with whoever plays them', lost.length === 0 && await a.evaluate(() => $gameSwitches.value(2901)), 'shared: ' + lost);

        // Partner's INITIAL_* hides wandering NPC doubles (invisible single-switch pages),
        // without hijacking compound protagonist-variant events like map 143 EV166.
        await waitFor(a, () => Coop.takenCharacters().includes(662), 5000, 'A sees B as Knight');
        await a.evaluate(() => $gamePlayer.reserveTransfer(143, 41, 24, 2, 0));
        await waitFor(a, () => $gameMap.mapId() === 143 && T.onMap(), 10000, 'A on map 143');
        const husk = await a.evaluate(() => {
            $gameSwitches.setValue(2078, true);
            $gameMap.refresh();
            const ev = $gameMap.event(166);
            return { page: ev._pageIndex, img: ev.characterName() };
        });
        check('map 143 EV166 matches own protagonist rather than partner\'s', husk.page === 0 && husk.img === '$naked_mercenary', JSON.stringify(husk));

        await a.evaluate(() => $gamePlayer.reserveTransfer(16, 10, 10, 2, 0));
        await waitFor(a, () => $gameMap.mapId() === 16 && T.onMap(), 10000, 'A on map 16');
        const npc = await a.evaluate(() => {
            $gameSwitches.setValue(692, true);
            $gameMap.refresh();
            const ev = $gameMap.event(89);
            return { page: ev._pageIndex, img: ev.characterName() };
        });
        check('taken partner\'s wandering double stays hidden', npc.page === 8 && npc.img === '', JSON.stringify(npc));

        // Map 160 opening fade-in (sw 2644 and self-switch 160,483,A) must stay private
        // so both players run their own arrival fade-in when entering together.
        await b.evaluate(() => {
            $gameSwitches.setValue(2644, true);
            $gameSelfSwitches.setValue([160, 483, 'A'], true);
            $gameSwitches.setValue(2902, true);
        });
        await waitFor(a, () => $gameSwitches.value(2902), 5000, 'A hears canary 2902').catch(() => {});
        const voidIntro = await a.evaluate(() => ({
            sw2644: $gameSwitches.value(2644),
            ss160: $gameSelfSwitches.value([160, 483, 'A']),
            sharedSw: Coop.world.isShared('sw', 2644),
            sharedSs: Coop.world.isShared('ss', '160,483,A'),
            canary: $gameSwitches.value(2902),
        }));
        check('map 160 EV483 arrival flags (sw 2644 and self-switch 160,483,A) stay private',
            !voidIntro.sw2644 && !voidIntro.ss160 && !voidIntro.sharedSw && !voidIntro.sharedSs && voidIntro.canary,
            JSON.stringify(voidIntro));

        // Troop-wide lethal wipe (command 331: -1, decrease, >= 9999, allow KO) must
        // knock out hidden parts too so later appear commands (troop 191 p7 -> p10)
        // cannot bring them into battle alive after the body died.
        await a.evaluate(() => { BattleManager.setup(191, true, true); SceneManager.push(Scene_Battle); });
        await waitFor(a, () => SceneManager._scene instanceof Scene_Battle && BattleManager._phase === 'input', 15000, 'A in troop 191');
        const wipe = await a.evaluate(() => {
            const members = $gameTroop.members();
            members[0].setHp(Math.floor(members[0].mhp * 0.7));
            const run = (list) => {
                const it = new Game_Interpreter();
                it.setup(list);
                while (it.isRunning() && it.executeCommand()) {}
            };
            run($gameTroop.troop().pages[7].list);
            const afterWipe = {
                allDead: $gameTroop.isAllDead(),
                ko: members.slice(1, 5).map((m) => m.isDeathStateAffected()),
            };
            run([1, 2, 3, 4].map((idx) => ({ code: 335, indent: 0, parameters: [idx] })).concat([{ code: 0, indent: 0, parameters: [] }]));
            const afterAppear = {
                allDead: $gameTroop.isAllDead(),
                alive: $gameTroop.aliveMembers().length,
                hidden: members.slice(1, 5).map((m) => m.isHidden()),
            };
            return { afterWipe, afterAppear };
        });
        check('troop-wide 9999 wipe kills hidden parts too so later appear commands do not revive the fight',
            wipe.afterWipe.allDead && wipe.afterWipe.ko.every(Boolean)
            && wipe.afterAppear.allDead && wipe.afterAppear.alive === 0 && wipe.afterAppear.hidden.every(Boolean),
            JSON.stringify(wipe));
        await a.evaluate(() => BattleManager.abort());
        await waitFor(a, () => SceneManager._scene instanceof Scene_Map && !Coop.battle && T.onMap(), 15000, 'A back from troop 191');
    } catch (e) { console.error(e); check('test ran to the end', false); }
    const code = check.finish(s ? [s.a, s.b] : []);
    if (s) await s.close();
    process.exit(code);
})();
