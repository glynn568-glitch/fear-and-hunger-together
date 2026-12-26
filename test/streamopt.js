// Verifies 0.2.5 battle streaming improvements on real Chrome pages:
//   1. AV1 4:4:4 + quantizer mode: lower bandwidth, sharp pixels, full 60 fps, coalesced ACKs.
//   2. Event-driven guest key sending + owner edge queue: rapid bursts never eaten, out-of-turn blocked.
//   3. Binary multicast (kind=3) across multiple watchers + 0.2.4 VP9 mixed-version fallback.
const { startServer, launch, openPlayer, waitFor } = require('./lib');
const { twoPlayers, checker, sleep, tapLocal } = require('./common');
const install = require('./helpers');

function ownerMenu(guest) {
    const s = SceneManager._scene;
    const cmd = s._actorCommandWindow;
    const menu = ['actorCommand', 'enemy', 'partyCommand', 'skill', 'item', 'actor']
        .find((name) => s['_' + name + 'Window']?.isOpenAndActive());
    return { actor: BattleManager.actor()?.actorId() ?? null, menu: menu || (s._partyCommandWindow.active ? 'party opening' : 'none'),
        idx: cmd.index(), symbol: cmd.currentSymbol(), target: menu === 'enemy' && !!s._enemyWindow.enemy(),
        edges: Coop.battle.guests.get(guest)?.edges?.length ?? -1 };
}

// Keep the navigation cadence and check which menu actually took the key.
async function ownerTap(page, guest, key, expected, actor = 1, late = false) {
    const start = Date.now();
    await tapLocal(page, key, late);
    await sleep(Math.max(0, 300 - (Date.now() - start)));
    const state = await page.evaluate(ownerMenu, guest);
    if (state.actor !== actor || state.menu !== expected || (expected === 'enemy' && !state.target)) {
        throw new Error(key + ' expected ' + expected + ' for actor ' + actor + ', got ' + JSON.stringify(state));
    }
    return state;
}

(async () => {
    const check = checker();
    let s = null;
    try {
        //--- Part 1: 2-player AV1 4:4:4 + quantizer + ACKs + input edge queue ---
        s = await twoPlayers(8772, { env: { FH_RELAY: null } });
        const { a, b, idA, idB } = s;

        await a.evaluate(() => { BattleManager.setup(1, true, true); SceneManager.push(Scene_Battle); });
        await waitFor(b, () => SceneManager._scene instanceof Scene_CoopSpectate && Coop.viewer.clip, 20000, 'B gets stream');
        await waitFor(a, () => BattleManager._phase === 'input' && BattleManager.actor(), 25000, 'A at command input');
        await sleep(1200);

        const av1Cap = await Promise.all([
            a.evaluate(() => VideoEncoder.isConfigSupported({ codec: 'av01.1.04M.08', width: 816, height: 624, framerate: 60, latencyMode: 'realtime', bitrateMode: 'quantizer' }).then((r) => !!r.supported, () => false)),
            b.evaluate(() => VideoDecoder.isConfigSupported({ codec: 'av01.1.04M.08', optimizeForLatency: true }).then((r) => !!r.supported, () => false)),
        ]);
        const wantCodec = av1Cap[0] && av1Cap[1] ? 'av01.1.04M.08' : 'vp09.00.10.08';
        const cap = await Promise.all([
            a.evaluate(() => ({ codec: Coop.stream.clip.codec, qmode: Coop.stream.clip.qmode, mcast: Coop.mcast })),
            b.evaluate(() => ({ codec: Coop.viewer.codec, mcast: Coop.mcast, keyKind: Coop.viewer._keyKind })),
        ]);
        check('negotiated AV1 4:4:4 quantizer mode and room mcast support',
            cap[0].codec === wantCodec && cap[0].qmode === true && cap[0].mcast === true &&
            cap[1].codec === wantCodec && cap[1].mcast === true && cap[1].keyKind === 'bin',
            JSON.stringify({ wantCodec, cap }));

        // Sample steady visual accuracy between owner WebGL canvas (inside render, before compositor clear) and guest decoded canvas
        await sleep(400);
        const imgA = await a.evaluate(() => new Promise((resolve) => {
            const orig = Graphics.render;
            Graphics.render = function (stage) {
                orig.call(this, stage);
                if (!this._rendered) return;
                Graphics.render = orig;
                const c = document.createElement('canvas'); c.width = 204; c.height = 156;
                const x = c.getContext('2d'); x.drawImage(Graphics._canvas, 0, 0, 204, 156);
                resolve(Array.from(x.getImageData(0, 0, 204, 156).data));
            };
        }));
        await sleep(350);
        const imgB = await b.evaluate(() => {
            const c = document.createElement('canvas'); c.width = 204; c.height = 156;
            const x = c.getContext('2d'); x.drawImage(Coop.viewer.el, 0, 0, 204, 156);
            return Array.from(x.getImageData(0, 0, 204, 156).data);
        });
        let absSum = 0, lit = 0;
        for (let i = 0; i < imgA.length; i += 4) {
            absSum += Math.abs(imgA[i] - imgB[i]) + Math.abs(imgA[i + 1] - imgB[i + 1]) + Math.abs(imgA[i + 2] - imgB[i + 2]);
            if (imgB[i] + imgB[i + 1] + imgB[i + 2] > 60) lit++;
        }
        const meanDiff = absSum / (imgA.length * 0.75);
        check('guest decoded picture accurately matches owner WebGL canvas', lit > 200 && meanDiff < 12,
            `lit=${lit}, meanChannelDiff=${meanDiff.toFixed(2)}`);

        // Wait past key repeat once, outside the timed sample.
        const tap = (key, menu, actor, late) => ownerTap(a, idB, key, menu, actor, late);
        await tap('Enter', 'enemy');
        const delayed = await tap('Escape', 'actorCommand', 1, true);
        check('a delayed driver leaves the owner on Attack after one Escape',
            delayed.idx === 0 && delayed.symbol === 'attack', JSON.stringify(delayed));

        // Measure 4s active menu navigation: bandwidth, fps, and coalesced ACKs
        await b.evaluate(() => {
            window._ackCount = 0;
            window._f0 = Coop.viewer.frames;
            const orig = Coop.sendTo;
            window._origSendTo = orig;
            Coop.sendTo = function (id, kind) {
                if (kind === 'fseen') window._ackCount++;
                return orig.apply(this, arguments);
            };
        });
        await a.evaluate(() => {
            window._bytesSent = 0;
            const orig = Coop.sendBinary;
            window._origSendBin = orig;
            Coop.sendBinary = function (k, id, buf) {
                const ok = orig.apply(this, arguments);
                if (ok) window._bytesSent += buf.byteLength;
                return ok;
            };
        });

        const t0 = Date.now();
        for (let i = 0; i < 3; i++) {
            await tap('Enter', 'enemy');
            await tap('ArrowDown', 'enemy');
            await tap('ArrowDown', 'enemy');
            await tap('Escape', 'actorCommand');
        }
        const secs = (Date.now() - t0) / 1000;
        const stats = await Promise.all([
            a.evaluate(() => { Coop.sendBinary = window._origSendBin; return window._bytesSent; }),
            b.evaluate(() => { Coop.sendTo = window._origSendTo; return { frames: Coop.viewer.frames - window._f0, acks: window._ackCount }; }),
        ]);
        const kbps = Math.round(stats[0] * 8 / secs / 1000);
        const fps = stats[1].frames / secs;
        const ackRatio = stats[1].acks / Math.max(1, stats[1].frames);
        check('AV1 quantizer keeps low bandwidth, high fps, and coalesced ACKs',
            kbps < 800 && fps >= 25 && ackRatio <= 0.65,
            `${kbps} kbit/s, ${fps.toFixed(1)} fps, ${stats[1].acks}/${stats[1].frames} acks (${(ackRatio * 100).toFixed(0)}%)`);

        // See both guest taps arrive before checking the owner's input queue.
        await a.evaluate((guest) => {
            window._guestDowns = 0;
            Coop.on('to:bin', (msg) => {
                if (msg.from === guest && msg.s?.down) window._guestDowns++;
            });
        }, idB);
        // Verify keydown flushes synchronously without waiting for next frame
        const syncFlush = await b.evaluate(() => {
            let syncSent = 0;
            const orig = Coop.sendTo;
            Coop.sendTo = function (id, kind, body) {
                if (kind === 'bin' && body && body.s && body.s.down) syncSent++;
                return orig.apply(this, arguments);
            };
            const dn = new KeyboardEvent('keydown', { keyCode: 40, which: 40, bubbles: true });
            Object.defineProperty(dn, 'keyCode', { get: () => 40 });
            document.dispatchEvent(dn);
            const got = syncSent;
            const up = new KeyboardEvent('keyup', { keyCode: 40, which: 40, bubbles: true });
            Object.defineProperty(up, 'keyCode', { get: () => 40 });
            document.dispatchEvent(up);
            Coop.sendTo = orig;
            return got;
        });
        check('guest keydown dispatches bin immediately without frame-poll delay', syncFlush === 1, 'syncSent=' + syncFlush);

        // Out-of-turn taps sent during A's turn must not advance A or leak onto B's turn
        await b.evaluate((owner) => {
            Coop.sendTo(owner, 'bin', { s: { down: 1 } });
            Coop.sendTo(owner, 'bin', { s: {} });
        }, idA);
        await waitFor(a, () => window._guestDowns >= 2, 4000, 'both out-of-turn taps on owner');
        await sleep(250);
        const aHold = await a.evaluate(ownerMenu, idB);
        check('out-of-turn taps are discarded and do not queue onto guest turn',
            aHold.actor === 1 && aHold.menu === 'actorCommand' && aHold.idx === 0 &&
            aHold.symbol === 'attack' && aHold.edges === 0, JSON.stringify(aHold));

        // Advance A to B's turn, then fire a jitter-coalesced double-tap burst (<1 ms apart)
        await tap('KeyZ', 'enemy');
        await tap('KeyZ', 'actorCommand', 3);
        await sleep(350);
        const idxBefore = await a.evaluate(() => SceneManager._scene._actorCommandWindow.index());
        await b.evaluate((owner) => {
            Coop.sendTo(owner, 'bin', { s: { down: 1 } });
            Coop.sendTo(owner, 'bin', { s: {} });
            Coop.sendTo(owner, 'bin', { s: { down: 1 } });
            Coop.sendTo(owner, 'bin', { s: {} });
        }, idA);
        await waitFor(a, (prev) => SceneManager._scene._actorCommandWindow.index() === prev + 2, 4000, 'double-tap cursor +2', idxBefore).catch(() => {});
        const idxAfter = await a.evaluate(() => SceneManager._scene._actorCommandWindow.index());
        check('rapid jitter-coalesced double-tap burst advances cursor twice without dropping a tap',
            idxBefore === 0 && idxAfter === idxBefore + 2, `${idxBefore} -> ${idxAfter}`);

        // Verify runtime quantizer encode failure falls back AV1 -> VP9 quantizer -> VP9 VBR without disabling video
        await a.evaluate(() => {
            window._origEncEncode = VideoEncoder.prototype.encode;
            window._av1QThrows = 0;
            window._vp9QThrows = 0;
            VideoEncoder.prototype.encode = function (frame, opts) {
                if (opts && opts.av1) { window._av1QThrows++; throw new TypeError('quantizer not supported'); }
                if (opts && opts.vp9) { window._vp9QThrows++; throw new TypeError('quantizer not supported'); }
                return window._origEncEncode.call(this, frame, opts);
            };
        });
        await waitFor(a, () => !Coop.stream.clip.failed && Coop.stream.clip.codec === 'vp09.00.10.08' && Coop.stream.clip.qmode === false, 10000, 'A falls back to VP9 VBR').catch(() => {});
        await waitFor(b, () => Coop.viewer.codec === 'vp09.00.10.08', 10000, 'B receives VP9 fallback').catch(() => {});
        const fb0 = await b.evaluate(() => Coop.viewer.frames);
        for (const k of ['ArrowDown', 'ArrowUp']) {
            await a.keyboard.down(k); await sleep(80); await a.keyboard.up(k); await sleep(320);
        }
        await waitFor(b, (f0) => Coop.viewer.frames - f0 >= 10, 5000, 'VP9 VBR fallback renders >= 10 frames', fb0).catch(() => {});
        const fb1 = await b.evaluate(() => Coop.viewer.frames);
        // Verify VP9 VBR fallback enforces the 1.2 Mbps quality floor even under congestion backoff.
        const vbrFloor = await a.evaluate(async (guestId) => {
            Coop.stream.clip.rate = 1300000;
            const out = Coop.stream._out.get(guestId);
            if (out) {
                out.bytes = 1000;
                out.at = performance.now() - 2500;
            }
            const deadline = performance.now() + 2500;
            while (performance.now() < deadline && Coop.stream.clip.rate === 1300000) {
                await new Promise((r) => setTimeout(r, 40));
            }
            return Coop.stream.clip.rate;
        }, idB);
        const aFallback = await a.evaluate(() => {
            if (window._origEncEncode) VideoEncoder.prototype.encode = window._origEncEncode;
            return {
                failed: Coop.stream.clip.failed,
                codec: Coop.stream.clip.codec,
                qmode: Coop.stream.clip.qmode,
                av1Throws: window._av1QThrows,
                vp9Throws: window._vp9QThrows,
            };
        });
        check('runtime quantizer failure falls back from AV1/VP9 quantizer to VP9 VBR with live video and 1.2 Mbps quality floor',
            !aFallback.failed && aFallback.codec === 'vp09.00.10.08' && aFallback.qmode === false &&
            aFallback.vp9Throws >= 1 && (wantCodec !== 'av01.1.04M.08' || aFallback.av1Throws >= 1) && (fb1 - fb0) >= 10
            && vbrFloor >= 1200000,
            JSON.stringify({ aFallback, frames: fb1 - fb0, vbrFloor }));

        await a.evaluate(() => BattleManager.abort());
        await waitFor(a, () => SceneManager._scene instanceof Scene_Map && !Coop.battle, 15000, 'A back on map');
        await waitFor(b, () => SceneManager._scene instanceof Scene_Map && !Coop.battle, 15000, 'B back on map');

        // After the transient quantizer error clears, the next battle recovers quantizer mode automatically.
        await waitFor(a, () => Coop.peersHere().some((p) => p.st === 'map'), 8000, 'A sees B on map before recovery battle');
        await a.evaluate(() => { BattleManager.setup(1, true, true); SceneManager.push(Scene_Battle); });
        await waitFor(a, () => BattleManager._phase === 'input', 20000, 'A input on recovery battle');
        await waitFor(b, (wc) => SceneManager._scene instanceof Scene_CoopSpectate && Coop.viewer.frames > 5 && Coop.viewer.codec === wc, 15000, 'B receives recovered quantizer codec', wantCodec).catch(() => {});
        const recovered = await Promise.all([
            a.evaluate(() => ({ codec: Coop.stream.clip.codec, qmode: Coop.stream.clip.qmode, qp: Coop.stream.clip.qp })),
            b.evaluate(() => ({ codec: Coop.viewer.codec, frames: Coop.viewer.frames })),
        ]);
        check('next battle recovers quantizer mode after a transient VP9 VBR fallback',
            recovered[0].qmode === true && recovered[0].codec === wantCodec && recovered[1].codec === wantCodec && recovered[1].frames > 5,
            JSON.stringify({ wantCodec, recovered }));
        await a.evaluate(() => BattleManager.abort());
        await waitFor(a, () => SceneManager._scene instanceof Scene_Map && !Coop.battle, 15000, 'A back on map after recovery');
        await waitFor(b, () => SceneManager._scene instanceof Scene_Map && !Coop.battle, 15000, 'B back on map after recovery');
        // A1 regression: if Fight 2 starts and the owner sends a pre-show keyframe (>36 KB) before
        // guest B's Viewer.show opens, B's later to:vcan must clear out.bytes/out.q so Fight 2 renders
        // immediately (< 1000 ms) instead of stalling 2 s behind the 36 KB startup ramp and slashing Clip.rate.
        await waitFor(a, () => Coop.peersHere().some((p) => p.st === 'map'), 8000, 'A sees B on map before A1 test');
        await b.evaluate(() => {
            window._showOpenedAt = 0;
            window._firstFrameAt = 0;
            window._origViewerShow = Coop.viewer.show;
            Coop.viewer.show = function (fromId) {
                const self = this, args = Array.prototype.slice.call(arguments);
                setTimeout(() => {
                    Coop.viewer.show = window._origViewerShow;
                    window._showOpenedAt = performance.now();
                    window._origViewerShow.apply(self, args);
                    const poll = setInterval(() => {
                        if (Coop.viewer.frames > 0) {
                            window._firstFrameAt = performance.now();
                            clearInterval(poll);
                        } else if (!Coop.viewer.active) clearInterval(poll);
                    }, 10);
                }, 180);
            };
        });
        await a.evaluate((guestId) => {
            Coop.stream._linkEst.clear();
            // Seed a stale unacknowledged 64 KB pre-show burst sent right before guest's Viewer.show opened.
            const origAdd = Coop.stream.add;
            window._origStreamAddA1 = origAdd;
            Coop.stream.add = function (id) {
                origAdd.call(this, id);
                if (id === guestId) {
                    const out = { bytes: 64000, q: [{ size: 64000, at: performance.now(), mark: 'c99999', pace: false }], at: performance.now(), min: Infinity, minAt: 0, late: 0, highStreak: 0, acks: 0, made: performance.now(), ackAt: 0, keySeq: 99999, keyAt: performance.now() };
                    Coop.stream._out.set(id, out);
                }
            };
            BattleManager.setup(1, true, true);
            SceneManager.push(Scene_Battle);
        }, idB);
        await waitFor(b, () => window._firstFrameAt > 0, 10000, 'B first picture on A1 test').catch(() => {});
        await waitFor(a, () => BattleManager._phase === 'input', 20000, 'A input on A1 test');
        const a1Res = await Promise.all([
            b.evaluate(() => ({ frames: Coop.viewer.frames, firstMs: window._firstFrameAt && window._showOpenedAt ? Math.round(window._firstFrameAt - window._showOpenedAt) : 99999 })),
            a.evaluate(() => {
                if (window._origStreamAddA1) { Coop.stream.add = window._origStreamAddA1; window._origStreamAddA1 = null; }
                return { rate: Coop.stream.clip.rate, linkEst: Coop.stream._linkEst.size };
            }),
        ]);
        check('A1 delayed Viewer.show after pre-show keyframe clears in-flight bytes on vcan without 2 s stall or rate slash',
            a1Res[0].frames > 0 && a1Res[0].firstMs < 1000 && a1Res[1].rate >= 2000000 && a1Res[1].linkEst === 0,
            JSON.stringify(a1Res));
        await a.evaluate(() => BattleManager.abort());
        await waitFor(a, () => SceneManager._scene instanceof Scene_Map && !Coop.battle, 15000, 'A back after A1');
        await waitFor(b, () => SceneManager._scene instanceof Scene_Map && !Coop.battle, 15000, 'B back after A1');

        // B3 regression: if every decoder codec errors transiently during Fight 1 (setting canDecode=false),
        // Fight 2's Viewer.show resets transient decoder failures and renders video again cleanly.
        await b.evaluate(() => {
            const OrigVD = window.VideoDecoder;
            window._origVdB3 = OrigVD;
            window._decErrsB3 = [];
            window.VideoDecoder = function (init) {
                if (init && init.error) window._decErrsB3.push(init.error);
                return new OrigVD(init);
            };
            Object.assign(window.VideoDecoder, OrigVD);
            window.VideoDecoder.prototype = OrigVD.prototype;
        });
        await waitFor(a, () => Coop.peersHere().some((p) => p.st === 'map'), 8000, 'A sees B on map before B3 fight 1');
        await a.evaluate(() => { BattleManager.setup(1, true, true); SceneManager.push(Scene_Battle); });
        await waitFor(a, () => BattleManager._phase === 'input', 20000, 'A input B3 fight 1');
        await waitFor(b, () => SceneManager._scene instanceof Scene_CoopSpectate && Coop.viewer.frames > 3, 15000, 'B sees B3 fight 1');
        // Trip transient decoder errors for both AV1 and VP9 so canDecode becomes false in Fight 1.
        await b.evaluate(() => {
            const fn = window._decErrsB3 && window._decErrsB3[window._decErrsB3.length - 1];
            if (fn) fn(new Error('transient decode error 1'));
        });
        await sleep(300);
        await b.evaluate(() => {
            const fn = window._decErrsB3 && window._decErrsB3[window._decErrsB3.length - 1];
            if (fn) fn(new Error('transient decode error 2'));
            if (window._origVdB3) { window.VideoDecoder = window._origVdB3; window._origVdB3 = null; }
        });
        await a.evaluate(() => BattleManager.abort());
        await waitFor(a, () => SceneManager._scene instanceof Scene_Map && !Coop.battle, 15000, 'A back after B3 fight 1');
        await waitFor(b, () => SceneManager._scene instanceof Scene_Map && !Coop.battle, 15000, 'B back after B3 fight 1');
        await waitFor(a, () => Coop.peersHere().some((p) => p.st === 'map'), 8000, 'A sees B on map before B3 fight 2');
        await a.evaluate(() => { BattleManager.setup(1, true, true); SceneManager.push(Scene_Battle); });
        await waitFor(a, () => BattleManager._phase === 'input', 20000, 'A input B3 fight 2');
        await waitFor(b, () => SceneManager._scene instanceof Scene_CoopSpectate && Coop.viewer.frames > 5, 15000, 'B recovers video on B3 fight 2').catch(() => {});
        const b3Frames = await b.evaluate(() => ({ frames: Coop.viewer.frames, clip: Coop.viewer.clip, codec: Coop.viewer.codec }));
        check('B3 next battle recovers decoder after transient AV1+VP9 decode errors',
            b3Frames.clip && b3Frames.frames > 5 && !!b3Frames.codec, JSON.stringify(b3Frames));
        await a.evaluate(() => BattleManager.abort());
        await waitFor(a, () => SceneManager._scene instanceof Scene_Map && !Coop.battle, 15000, 'A back after B3 fight 2');
        await waitFor(b, () => SceneManager._scene instanceof Scene_Map && !Coop.battle, 15000, 'B back after B3 fight 2');
        const part1Errs = [...a.errors, ...b.errors].filter((e) => !/VideoFrame was garbage collected/.test(e));
        check('part 1 players had no script errors', part1Errs.length === 0, part1Errs.slice(0, 3).join(' || '));
        await s.close();
        s = null;

        //--- Part 2: 3-player binary multicast (kind=3) + 0.2.4 VP9 fallback ---
        const server = await startServer(8773, { FH_RELAY: null });
        const browser = await launch();
        let code = 1;
        const players = [
            { name: 'Ann', actor: 1, x: 27, y: 67 },
            { name: 'Bo', actor: 3, x: 28, y: 67 },
            { name: 'Cy', actor: 4, x: 27, y: 66 },
        ];
        const pages = [];
        try {
            for (const p of players) pages.push(await openPlayer(browser, `http://localhost:8773/?name=${p.name}`, p.name));
            for (const pg of pages) {
                await waitFor(pg, () => window.SceneManager && SceneManager._scene instanceof Scene_Title && window.Coop && Coop.connected, 120000, pg.label + ' title');
                await pg.evaluate(install);
            }
            for (let i = 0; i < players.length; i++) {
                const p = players[i], pg = pages[i];
                await pg.evaluate((act, x, y) => T.quickStart(act, x, y), p.actor, p.x, p.y);
                await waitFor(pg, () => T.onMap(), 60000, p.label + ' on map');
                await pg.evaluate(() => { T.settle(); T.begin(); });
                await waitFor(pg, () => Coop.world.live, 15000, p.label + ' live');
            }
            await sleep(800);
            const [pa, pb, pc] = pages;
            const idAnn = await pa.evaluate(() => Coop.id);

            await pa.evaluate(() => {
                window._mcast = 0;
                window._unicast = 0;
                const om = Coop.sendBinaryMulti;
                const ou = Coop.sendBinary;
                Coop.sendBinaryMulti = function (k, ids) { if (k === 3 && ids.length === 2) window._mcast++; return om.apply(this, arguments); };
                Coop.sendBinary = function (k) { if (k === 2) window._unicast++; return ou.apply(this, arguments); };
            });

            const av1Part2 = await Promise.all([
                pa.evaluate(() => VideoEncoder.isConfigSupported({ codec: 'av01.1.04M.08', width: 816, height: 624, framerate: 60, latencyMode: 'realtime', bitrateMode: 'quantizer' }).then((r) => !!r.supported, () => false)),
                pb.evaluate(() => VideoDecoder.isConfigSupported({ codec: 'av01.1.04M.08', optimizeForLatency: true }).then((r) => !!r.supported, () => false)),
                pc.evaluate(() => VideoDecoder.isConfigSupported({ codec: 'av01.1.04M.08', optimizeForLatency: true }).then((r) => !!r.supported, () => false)),
            ]);
            const wantCodec2 = av1Part2.every(Boolean) ? 'av01.1.04M.08' : 'vp09.00.10.08';

            await pc.evaluate(() => {
                const OrigVD = window.VideoDecoder;
                window.VideoDecoder = function (init) {
                    window._lastDecError = init && init.error;
                    return new OrigVD(init);
                };
                Object.assign(window.VideoDecoder, OrigVD);
                window.VideoDecoder.prototype = OrigVD.prototype;
            });

            await pa.evaluate(() => { BattleManager.setup(1, true, true); SceneManager.push(Scene_Battle); });
            for (const pg of [pb, pc]) {
                await waitFor(pg, (wc) => SceneManager._scene instanceof Scene_CoopSpectate && Coop.viewer.clip && Coop.viewer.codec === wc, 25000, pg.label + ' gets ' + wantCodec2, wantCodec2);
            }
            await waitFor(pa, () => BattleManager._phase === 'input' && BattleManager.actor(), 30000, '3-player input');

            const fBefore = await Promise.all([pb, pc].map((pg) => pg.evaluate(() => Coop.viewer.frames)));
            await pa.evaluate(() => { window._mcast = 0; window._unicast = 0; });
            // Move cursor on owner so frames change and stream continuously
            for (let i = 0; i < 6; i++) {
                await pa.keyboard.down(i % 2 ? 'ArrowUp' : 'ArrowDown'); await sleep(70);
                await pa.keyboard.up(i % 2 ? 'ArrowUp' : 'ArrowDown'); await sleep(230);
            }
            const fAfter = await Promise.all([pb, pc].map((pg) => pg.evaluate(() => Coop.viewer.frames)));
            const counts = await pa.evaluate(() => ({ mcast: window._mcast, unicast: window._unicast }));
            check('3-player fight uses kind=3 binary multicast with zero unicast duplication',
                counts.mcast >= 20 && counts.unicast === 0 && (fAfter[0] - fBefore[0]) >= 20 && (fAfter[1] - fBefore[1]) >= 20,
                JSON.stringify({ counts, b: fAfter[0] - fBefore[0], c: fAfter[1] - fBefore[1] }));

            // Simulate Cy as a 0.2.4 client sending legacy VP9-only vcan (no pref)
            await pc.evaluate((owner) => Coop.sendTo(owner, 'vcan', { c: 'vp09.00.10.08' }), idAnn);
            await waitFor(pa, () => Coop.stream.clip.codec === 'vp09.00.10.08', 10000, 'owner switches to VP9');
            await waitFor(pb, () => Coop.viewer.codec === 'vp09.00.10.08', 10000, 'B switches to VP9');
            await waitFor(pc, () => Coop.viewer.codec === 'vp09.00.10.08', 10000, 'C switches to VP9');
            const fDown0 = await Promise.all([pb, pc].map((pg) => pg.evaluate(() => Coop.viewer.frames)));
            await sleep(1200);
            const fDown1 = await Promise.all([pb, pc].map((pg) => pg.evaluate(() => Coop.viewer.frames)));
            const qmode = await pa.evaluate(() => Coop.stream.clip.qmode);
            check('legacy 0.2.4 vcan cleanly downgrades active room to VP9 quantizer for all watchers',
                qmode === true && (fDown1[0] - fDown0[0]) >= 10 && (fDown1[1] - fDown0[1]) >= 10,
                JSON.stringify({ qmode, b: fDown1[0] - fDown0[0], c: fDown1[1] - fDown0[1] }));

            if (wantCodec2 === 'av01.1.04M.08') {
                await pc.evaluate((owner) => Coop.sendTo(owner, 'vcan', { c: 'vp09.00.10.08', pref: ['av01.1.04M.08', 'vp09.00.10.08'] }), idAnn);
                await waitFor(pa, () => Coop.stream.clip.codec === 'av01.1.04M.08', 10000, 'owner restores AV1');
                await waitFor(pb, () => Coop.viewer.codec === 'av01.1.04M.08', 10000, 'B restores AV1');
                await waitFor(pc, () => Coop.viewer.codec === 'av01.1.04M.08', 10000, 'C restores AV1');
                await pc.evaluate(() => window._lastDecError && window._lastDecError(new Error('simulated av1 decode error')));
                await waitFor(pa, () => Coop.stream.clip.codec === 'vp09.00.10.08', 10000, 'owner switches to VP9 after decFail').catch(() => {});
                await waitFor(pb, () => Coop.viewer.codec === 'vp09.00.10.08', 10000, 'B switches to VP9 after decFail').catch(() => {});
                await waitFor(pc, () => Coop.viewer.codec === 'vp09.00.10.08', 10000, 'C switches to VP9 after decFail').catch(() => {});
                const fDec0 = await Promise.all([pb, pc].map((pg) => pg.evaluate(() => Coop.viewer.frames)));
                for (let i = 0; i < 4; i++) {
                    await pa.keyboard.down(i % 2 ? 'ArrowUp' : 'ArrowDown'); await sleep(70);
                    await pa.keyboard.up(i % 2 ? 'ArrowUp' : 'ArrowDown'); await sleep(200);
                }
                const fDec1 = await Promise.all([pb, pc].map((pg) => pg.evaluate(() => Coop.viewer.frames)));
                const decState = await Promise.all([
                    pa.evaluate(() => ({ codec: Coop.stream.clip.codec, qmode: Coop.stream.clip.qmode })),
                    pb.evaluate(() => Coop.viewer.codec),
                    pc.evaluate(() => Coop.viewer.codec),
                ]);
                check('AV1 decoder error falls back cleanly to VP9 for all watchers',
                    decState[0].codec === 'vp09.00.10.08' && decState[0].qmode === true &&
                    decState[1] === 'vp09.00.10.08' && decState[2] === 'vp09.00.10.08' &&
                    (fDec1[0] - fDec0[0]) >= 10 && (fDec1[1] - fDec0[1]) >= 10,
                    JSON.stringify({ decState, b: fDec1[0] - fDec0[0], c: fDec1[1] - fDec0[1] }));
            }

            await pa.evaluate(() => BattleManager.abort());
            code = check.finish(pages);
        } finally {
            await browser.close();
            server.kill();
        }
        process.exit(code);
    } catch (e) {
        console.error(e);
        if (s) await s.close().catch(() => {});
        check('test ran to the end', false);
        process.exit(check.finish([]));
    }
})();
