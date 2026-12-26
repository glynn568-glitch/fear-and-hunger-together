// A fight seen over narrow links (FH_RATE: about 4 and 1 Mbit/s to each player),
// with Hide my IP at its default: the guest's picture is video through the
// relay, and it, the owner's messages and the guest's keys stay fresh instead
// of queueing up behind pictures for seconds.
const { twoPlayers, checker, sleep, waitFor } = require('./common');
const { shot } = require('./lib');

async function link(check, port, rate, lag, label, opts = {}) {
    const jitter = opts.jitter || 0;
    const env = { FH_RELAY: null, FH_RATE: String(rate), FH_LAG: String(lag) };
    if (jitter) env.FH_JITTER = String(jitter);
    const w = await twoPlayers(port, { env });
    const { a, b } = w;
    try {
        check(label + ': pictures go through the host', await a.evaluate(() => Coop.relayOnly));
        await a.evaluate(() => { BattleManager.setup(1, false, true); SceneManager.push(Scene_Battle); });
        await waitFor(a, () => BattleManager._phase === 'input', 30000, 'the fight is under way');
        await b.evaluate((id) => Coop.askToJoinBattle(id), w.idA);
        await waitFor(b, () => SceneManager._scene instanceof Scene_CoopSpectate && Coop.viewer.frames > 3, 30000, 'the guest sees the fight');
        await waitFor(a, () => Coop.battle && Coop.battle.guests.size === 1, 30000, 'the guest is in');
        // The picture settles to what the link carries.
        await sleep(6000);
        // Messages from the owner travel the same narrow link as the pictures.
        await b.evaluate(() => { window.PINGS = []; Coop.on('to:zping', (m) => PINGS.push(Date.now() - m.at)); Coop.viewer.ages = []; window.F0 = Coop.viewer.frames; });
        await a.evaluate(() => { window.UP = 0; const sb = Coop.sendBinary; Coop.sendBinary = function (k, id, buf) { const ok = sb.apply(this, arguments); if (ok) UP += buf.byteLength; return ok; }; });
        await a.evaluate(() => { window.PINGER = setInterval(() => { for (const id of Coop.battle.guests.keys()) Coop.sendTo(id, 'zping', { at: Date.now() }); }, 250); });
        await a.evaluate(() => { window.KEYLAG = []; Coop.on('to:bin', (m) => { if (m.at) KEYLAG.push(Date.now() - m.at); }); });
        await b.evaluate(() => { const send = Coop.sendTo; Coop.sendTo = function (id, kind, body) { if (kind === 'bin') body.at = Date.now(); return send.call(this, id, kind, body); }; });
        const t0 = Date.now();
        // The owner's screen keeps changing, as in a real turn.
        for (let i = 0; i < 16; i++) { const k = ['Enter', 'ArrowDown', 'ArrowDown', 'Escape'][i % 4]; await a.keyboard.down(k); await sleep(80); await a.keyboard.up(k); await sleep(240); }
        for (let i = 0; i < 6; i++) { await b.keyboard.down('ArrowDown'); await sleep(90); await b.keyboard.up('ArrowDown'); await sleep(250); }
        const secs = (Date.now() - t0) / 1000;
        await a.evaluate(() => clearInterval(PINGER));
        const got = await b.evaluate(() => ({ ages: Coop.viewer.ages.slice(), pings: PINGS.slice(), frames: Coop.viewer.frames - F0, clip: Coop.viewer.clip }));
        const keys = await a.evaluate(() => KEYLAG.slice());
        const up = await a.evaluate(() => UP);
        const clipState = await a.evaluate(() => ({ codec: Coop.stream.clip.codec, qmode: Coop.stream.clip.qmode, qp: Coop.stream.clip.qp, rate: Coop.stream.clip.rate }));
        const q = (list, p) => { const s = list.slice().sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.floor(s.length * p))] : Infinity; };
        const detail = `${got.clip ? 'video' : 'stills'} ${Math.round(up * 8 / secs / 1000)} kbit/s, ${(got.frames / secs).toFixed(1)} pictures/s, qp=${clipState.qp}, rate=${Math.round(clipState.rate / 1000)}k, age typical ${q(got.ages, 0.5)} p95 ${q(got.ages, 0.95)} ms; messages typical ${q(got.pings, 0.5)} p95 ${q(got.pings, 0.95)} ms; keys worst ${q(keys, 1)} ms`;
        console.log(label + ': ' + detail);
        check(label + ': the picture is video, not stills', got.clip, detail);
        check(label + ': pictures keep coming', got.frames / secs >= 25, detail);
        check(label + ': pictures are fresh', q(got.ages, 0.5) < 300 + lag + jitter && q(got.ages, 0.95) < 700 + lag + jitter * 2, detail);
        check(label + ': the owner\'s messages do not wait behind pictures', got.pings.length >= 20 && q(got.pings, 0.95) < 700 + lag + jitter * 2, detail);
        check(label + ': the guest\'s keys reach the owner at once', keys.length >= 6 && q(keys, 1) < 300 + (lag + jitter) * 2, detail);
        if (opts.checkSlowStart) {
            // Verify natural congestion recording into _linkEst (high queuing delay -> clipPace records estimate)
            // and the 6-ACK startup ramp on Fight 2 without an initial control stall.
            const estRecorded = await a.evaluate((guestId) => {
                const out = Coop.stream._out.get(guestId);
                if (!out) return null;
                Coop.stream._linkEst.delete(guestId);
                out.min = 120;
                out.minAt = performance.now();
                out.late = 260;
                out.highStreak = 2;
                Coop.stream.clip.pacedAt = performance.now() - 1000;
                const prevRate = Coop.stream.clip.rate;
                out.q.push({ size: 2000, at: performance.now() - 450, mark: 'c999999', pace: true });
                out.bytes += 2000;
                Coop.emit('to:fseen', { from: guestId, s: 999999 });
                const est = Coop.stream._linkEst.get(guestId);
                return { prevRate, afterRate: Coop.stream.clip.rate, est };
            }, w.idB);
            check(label + ': congestion backoff records watcher link estimate naturally in _linkEst',
                !!(estRecorded && estRecorded.est && estRecorded.est.rate < estRecorded.prevRate),
                JSON.stringify(estRecorded));

            // Prove the startup slow-start cap on the live encoder/send path at high rate (>=2.5 Mbps):
            // at acks=0 with 60 KB already in flight, delta frames must pause (56 KB cap),
            // whereas by acks=2 the same 60 KB stays below BDP and flows immediately.
            const rampCheck = await a.evaluate((guestId) => new Promise((resolve) => {
                const out = Coop.stream._out.get(guestId);
                if (!out) { resolve({ ok: false, why: 'no out' }); return; }
                const savedAcks = out.acks, savedBytes = out.bytes, savedQ = out.q.slice(), savedRate = Coop.stream.clip.rate;
                Coop.stream.clip.rate = Math.max(Coop.stream.clip.rate, 2500000);
                let sentAt0 = 0, sentAt2 = 0, phase = 0;
                const origSend = Coop.sendBinary;
                const origEmit = Coop.emit;
                Coop.emit = function (k) {
                    if (phase === 0 && k === 'to:fseen') return;
                    return origEmit.apply(this, arguments);
                };
                Coop.sendBinary = function (k, id, buf) {
                    if (k === 2 && id === guestId) {
                        if (phase === 0) sentAt0++;
                        else sentAt2++;
                    }
                    return origSend.apply(this, arguments);
                };
                out.acks = 0;
                out.bytes = 60000;
                out.q.length = 0;
                out.at = performance.now();
                setTimeout(() => {
                    phase = 1;
                    Coop.emit = origEmit;
                    out.acks = 2;
                    out.bytes = 60000;
                    out.q.length = 0;
                    out.at = performance.now();
                    setTimeout(() => {
                        Coop.sendBinary = origSend;
                        out.acks = savedAcks;
                        out.bytes = savedBytes;
                        out.q = savedQ;
                        Coop.stream.clip.rate = savedRate;
                        resolve({ ok: sentAt0 === 0 && sentAt2 > 0, sentAt0, sentAt2 });
                    }, 350);
                }, 350);
            }), w.idB);
            check(label + ': startup slow-start caps acks=0 burst to 56 KB before opening to BDP by acks=2',
                rampCheck.ok, JSON.stringify(rampCheck));

            await a.evaluate(() => BattleManager.abort());
            await waitFor(a, () => SceneManager._scene instanceof Scene_Map && !Coop.battle && Coop.stream.watchers.size === 0, 15000, 'fight 1 ended');
            await waitFor(b, () => SceneManager._scene instanceof Scene_Map && !Coop.battle, 15000, 'guest back after fight 1');
            await waitFor(a, () => Coop.peersHere().some((p) => p.st === 'map'), 8000, 'A sees B on map before fight 2');
            await b.evaluate(() => { window.PINGS2 = []; Coop.on('to:zping2', (m) => PINGS2.push(Date.now() - m.at)); });
            await a.evaluate((guestId) => {
                // Re-stamp the recorded congestion estimate right before Fight 2 starts so no late Fight 1 ACK clears it.
                Coop.stream._linkEst.set(guestId, { rate: 1100000, at: Date.now() });
                window.SEED_RATE = 0;
                window.MAX_BYTES_BEFORE_ACK = 0;
                const origSend = Coop.sendBinary;
                window._origSendBin2 = origSend;
                Coop.sendBinary = function (k, id, buf) {
                    if (k === 2 && !window.SEED_RATE) window.SEED_RATE = Coop.stream.clip.rate;
                    const out = Coop.stream._out.get(guestId);
                    if (k === 2 && out && (out.acks || 0) === 0) {
                        window.MAX_BYTES_BEFORE_ACK = Math.max(window.MAX_BYTES_BEFORE_ACK, out.bytes + (buf ? buf.byteLength : 0));
                    }
                    return origSend.apply(this, arguments);
                };
                BattleManager.setup(1, true, true);
                SceneManager.push(Scene_Battle);
            }, w.idB);
            await waitFor(a, () => BattleManager._phase === 'input', 30000, 'fight 2 under way');
            await b.evaluate((id) => { if (!Coop.battle) Coop.askToJoinBattle(id); }, w.idA);
            await waitFor(b, () => SceneManager._scene instanceof Scene_CoopSpectate && Coop.viewer.frames > 3, 30000, 'guest sees fight 2');
            await a.evaluate(() => { window.PINGER2 = setInterval(() => { for (const id of Coop.stream.watchers) Coop.sendTo(id, 'zping2', { at: Date.now() }); }, 200); });
            await sleep(2200);
            const ss = await a.evaluate(() => {
                clearInterval(window.PINGER2);
                if (window._origSendBin2) Coop.sendBinary = window._origSendBin2;
                return { seedRate: window.SEED_RATE, nowRate: Coop.stream.clip.rate, maxBytesBeforeAck: window.MAX_BYTES_BEFORE_ACK };
            });
            const p2 = await b.evaluate(() => PINGS2.slice());
            check(label + ': second fight slow-starts from bounded link estimate with gentle initial ACK ramp and no control stall',
                ss.seedRate >= 900000 && ss.seedRate <= 1500000 && ss.maxBytesBeforeAck > 0 && ss.maxBytesBeforeAck <= 64000
                && p2.length >= 6 && q(p2, 0.95) < 700 + lag * 2,
                JSON.stringify({ ss, p95: q(p2, 0.95), n: p2.length }));
            await a.evaluate(() => BattleManager.abort());
            await waitFor(a, () => SceneManager._scene instanceof Scene_Map && !Coop.battle, 15000, 'fight 2 ended');
            await waitFor(b, () => SceneManager._scene instanceof Scene_Map && !Coop.battle, 15000, 'guest back after fight 2');
        }
        if (opts.checkQuality) {
            await sleep(700);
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
            await sleep(600);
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
            await shot(b, 'slowlink-320ms-viewer');
            check(label + ': quantizer stays crisp (no high-RTT mush)',
                clipState.qmode && clipState.qp > 0 && clipState.qp <= 136 && lit > 200 && meanDiff < 12,
                `qp=${clipState.qp}, lit=${lit}, meanChannelDiff=${meanDiff.toFixed(2)}`);

            // Stale vkey retry from before the latest keyframe must not stall delta frames;
            // a current vkey (matching the last keyframe) must still request recovery.
            const vkeyCheck = await a.evaluate((guestId) => {
                const out = Coop.stream._out.get(guestId);
                if (!out) return { ok: false, why: 'no out' };
                const seq = out.keySeq || Coop.stream.clip.seq || 10;
                out.keySeq = seq;
                out.keyAt = performance.now();
                Coop.stream.clip.need.delete(guestId);
                Coop.emit('to:vkey', { from: guestId, ks: seq - 1 });
                const staleAdded = Coop.stream.clip.need.has(guestId);
                Coop.emit('to:vkey', { from: guestId, ks: seq });
                const freshAdded = Coop.stream.clip.need.has(guestId);
                Coop.stream.clip.need.delete(guestId);
                // Also verify the real viewer wire send (Coop.sendTo(..., 'vkey', ...)) preserves the
                // routing envelope { t: 'to', to, k: 'vkey' } even if a payload collides on t/to/k.
                const sent = [];
                const origSend = Coop.send;
                Coop.send = function (m) { if (m) sent.push(m); };
                try {
                    Coop.sendTo(guestId, 'vkey', { ks: seq });
                    Coop.sendTo(guestId, 'vkey', { k: 99, to: 999, t: 'bad', ks: seq });
                } finally { Coop.send = origSend; }
                const wireOk = sent.length === 2
                    && sent.every((m) => m.t === 'to' && m.to === guestId && m.k === 'vkey' && m.ks === seq);
                return { ok: !staleAdded && freshAdded && wireOk, staleAdded, freshAdded, wireOk, sent, seq };
            }, w.idB);
            check(label + ': stale high-RTT vkey retry does not stall delta frames while fresh vkey recovers',
                vkeyCheck.ok, JSON.stringify(vkeyCheck));

            // Ending the fight must reset Clip.rate to CLIP_START_RATE so the next fight starts crisp.
            await a.evaluate(() => { Coop.stream.clip.rate = 500000; BattleManager.abort(); });
            await waitFor(a, () => SceneManager._scene instanceof Scene_Map && !Coop.battle, 15000, 'fight ended');
            await waitFor(b, () => SceneManager._scene instanceof Scene_Map && !Coop.battle, 15000, 'guest returned');
            const resetRate = await a.evaluate(() => Coop.stream.clip.rate);
            check(label + ': ending a fight resets stream rate for the next battle', resetRate >= 2000000, 'rate=' + resetRate);
        }
    } catch (e) { console.error(e); check(label + ': ran to the end', false); }
    const errs = [a, b].map((p) => p.errors);
    check(label + ': no script errors', !errs[0].length && !errs[1].length, [...errs[0], ...errs[1]].slice(0, 3).join(' || ').slice(0, 500));
    await w.close();
}

(async () => {
    const check = checker();
    await link(check, 8495, 500000, 40, '4 Mbit/s');
    await link(check, 8496, 130000, 80, '1 Mbit/s', { checkSlowStart: true });
    await link(check, 8495, 220000, 160, '320 ms RTT + jitter', { jitter: 70, checkQuality: true });
    process.exit(check.finish([]));
})();
