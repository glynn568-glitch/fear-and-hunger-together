//=============================================================================
// fh-coop: unified battle / death spectator streaming and remote input/audio.
// Direct WebRTC P2P canvas stream when direct IPs are allowed; WebCodecs VP9
// (CLIP=2) over the WebSocket/relay with ACK pacing for private rooms or
// whenever WebRTC is unavailable.
//=============================================================================
(function () {
    const CLIP = 2; // binary message kind: encoded video chunk
    const CLIP_MCAST = 3; // binary message kind: multicast video chunk to multiple watchers
    const CLIP_VP9 = 'vp09.00.10.08';
    const CLIP_AV1 = 'av01.1.04M.08'; // AV1 High 4:4:4 8-bit: crisp pixel-art text/HP/sprites
    const CLIP_FLAG_KEY = 1;
    const CLIP_FLAG_AV1 = 2;
    const CLIP_MAX_RATE = 4000000;
    const CLIP_START_RATE = 2500000;
    const CLIP_MIN_RATE = 450000;
    const CLIP_VBR_MIN_RATE = 1200000;
    const CLIP_SEED_MIN_RATE = 900000;
    const CLIP_LINK_HALF_LIFE = 60000;
    const CLIP_WS_BACKPRESSURE = 96000;

    const Stream = Coop.stream = {
        watchers: new Set(),
        onVideo: new Set(),
        _out: new Map(),
        _linkEst: new Map(),
        _busy: false,
        _last: 0,
        _grabbed: 0,
        _canvas: null,
        _ctx: null,
        _audioDepth: 0,
        _urgent: false,
        noVideo: false,
    };
    const Clip = Stream.clip = {
        want: new Set(),
        need: new Set(),
        caps: new Map(),
        enc: null,
        w: 0,
        h: 0,
        codec: '',
        qmode: false,
        qp: 0,
        seq: 0,
        ts: 0,
        key: false,
        keyAt: 0,
        rate: CLIP_START_RATE,
        pacedAt: 0,
        keys: 0,
        gotOut: false,
        failed: !window.VideoEncoder,
    };

    const Viewer = Coop.viewer = {
        active: false,
        from: 0,
        el: null,
        ctx: null,
        _seq: 0,
        _drawn: 0,
        frames: 0,
        lastFrameAt: 0,
        clip: false,
        codec: '',
        video: false,
        videoSize: null,
        _savedBgm: null,
        _savedBgs: null,
        _keyKind: '',
    };

    const clipConfig = (w, h, codec, qmode) => {
        const cfg = {
            codec: codec || CLIP_VP9,
            width: w,
            height: h,
            framerate: 60,
            latencyMode: 'realtime',
        };
        if (qmode) cfg.bitrateMode = 'quantizer';
        else cfg.bitrate = Math.max(CLIP_VBR_MIN_RATE, Clip.rate);
        return cfg;
    };
    let encChecked = false, encAv1Q = false, encVp9Q = false, encVp9Vbr = false;
    let supAv1Q = false, supVp9Q = false, supVp9Vbr = false;
    let av1ZeroFails = 0, vp9QZeroFails = 0, vp9VbrZeroFails = 0;
    let directFailed = false;
    if (!Clip.failed) {
        Promise.all([
            VideoEncoder.isConfigSupported(clipConfig(816, 624, CLIP_AV1, true)).then((r) => !!r.supported, () => false),
            VideoEncoder.isConfigSupported(clipConfig(816, 624, CLIP_VP9, true)).then((r) => !!r.supported, () => false),
            VideoEncoder.isConfigSupported(clipConfig(816, 624, CLIP_VP9, false)).then((r) => !!r.supported, () => false),
        ]).then(([a1, vq, vv]) => {
            supAv1Q = encAv1Q = a1;
            supVp9Q = encVp9Q = vq;
            supVp9Vbr = encVp9Vbr = vv;
            encChecked = true;
            if (!a1 && !vq && !vv) Clip.failed = true;
            else if (Clip.want.size) Clip.key = true;
        });
    }

    let canDecode = false, canDecodeAv1 = false, canDecodeVp9 = false;
    let supDecodeAv1 = false, supDecodeVp9 = false;
    let decAv1ZeroFails = 0, decVp9ZeroFails = 0;
    const decReadyPromise = window.VideoDecoder
        ? Promise.all([
            VideoDecoder.isConfigSupported({ codec: CLIP_AV1, optimizeForLatency: true }).then((r) => !!r.supported, () => false),
            VideoDecoder.isConfigSupported({ codec: CLIP_VP9, optimizeForLatency: true }).then((r) => !!r.supported, () => false),
        ]).then(([a1, vp9]) => {
            supDecodeAv1 = canDecodeAv1 = a1;
            supDecodeVp9 = canDecodeVp9 = vp9;
            canDecode = a1 || vp9;
            return canDecode;
        })
        : Promise.resolve(false);

    // What the watchers should see, copied once per drawn frame. A battle
    // guest's own canvas is hidden behind the picture they are being sent;
    // anyone watching them is shown that picture instead.
    function grab(now) {
        if (Stream._grabbed === now) return Stream._canvas;
        Stream._grabbed = now;
        const src = Viewer.active && Viewer.el ? (Viewer.pictureSource ? Viewer.pictureSource() : Viewer.el) : Graphics._canvas;
        const w = (src && src.width) || Graphics.width || 816;
        const h = (src && src.height) || Graphics.height || 624;
        if (!Stream._canvas) {
            Stream._canvas = document.createElement('canvas');
            Stream._ctx = Stream._canvas.getContext('2d', { alpha: false });
        }
        const c = Stream._canvas;
        if (c.width !== w || c.height !== h) {
            c.width = w;
            c.height = h;
        }
        Stream._ctx.drawImage(src, 0, 0, c.width, c.height);
        return c;
    }

    //--- Clip (WebCodecs AV1 4:4:4 / VP9 over WS binary) ----------------------
    function outOf(id) {
        let out = Stream._out.get(id);
        if (!out) Stream._out.set(id, out = { bytes: 0, q: [], at: 0, min: Infinity, minAt: 0, late: 0, highStreak: 0, acks: 0, made: performance.now(), ackAt: 0, keySeq: 0, keyAt: 0 });
        return out;
    }

    // Verified against Chromium WebCodecs AV1 (av01.1.04M.08) and VP9 (vp09.00.10.08):
    // both take 0..255 qindex. Keep AV1 in 52..116 (42.3..38.4 dB) and VP9 in 42..108
    // (38.8..35.5 dB) so battle text stays crisp even under congestion while active menus
    // remain compact.
    function clipQp(codec, key) {
        const t = Math.max(0, Math.min(1, (CLIP_MAX_RATE - Clip.rate) / (CLIP_MAX_RATE - CLIP_MIN_RATE)));
        if (codec === CLIP_AV1) {
            const delta = Math.round(52 + t * 64);
            return key ? Math.min(136, delta + 20) : delta;
        }
        const delta = Math.round(42 + t * 66);
        return key ? Math.min(126, delta + 18) : delta;
    }

    function clipRate(rate, now) {
        const minRate = (Clip.enc && !Clip.qmode) ? CLIP_VBR_MIN_RATE : CLIP_MIN_RATE;
        rate = Math.round(Math.max(minRate, Math.min(CLIP_MAX_RATE, rate)));
        Clip.pacedAt = now;
        if (rate === Clip.rate) return;
        Clip.rate = rate;
        if (!Clip.enc || Clip.qmode) return;
        try { Clip.enc.configure(clipConfig(Clip.w, Clip.h, Clip.codec, false)); } catch (e) { clipFail(e); }
    }

    // The video's bitrate follows the slowest watcher's link: smooth queuing delay
    // with EWMA and scale thresholds with baseline RTT so long-distance jitter
    // does not crush quality, while sustained queuing backs off promptly.
    function clipPace(took, out, now, id) {
        out.min = Math.min(took, out.min + (now - out.minAt) * 0.005);
        out.minAt = now;
        if (!Clip.enc) return;
        const rawLate = Math.max(0, took - out.min);
        out.late = out.late ? out.late * 0.65 + rawLate * 0.35 : rawLate;
        const highThresh = Math.max(115, out.min * 0.45);
        const lowThresh = Math.max(45, out.min * 0.22);
        if (out.late > highThresh) {
            out.highStreak = (out.highStreak || 0) + 1;
            if (out.highStreak >= 2 && now - Clip.pacedAt > 600) {
                out.highStreak = 0;
                clipRate(Clip.rate * 0.82, now);
                if (id) Stream._linkEst.set(id, { rate: Clip.rate, at: Date.now() });
            }
        } else {
            out.highStreak = 0;
            if (out.late < lowThresh && now - Clip.pacedAt > 1200) {
                clipRate(Clip.rate * 1.15, now);
                if (id && Stream._linkEst.has(id)) {
                    if (Clip.rate >= CLIP_START_RATE) Stream._linkEst.delete(id);
                    else Stream._linkEst.set(id, { rate: Clip.rate, at: Date.now() });
                }
            }
        }
    }

    // Scale in-flight window to bandwidth-delay product using the watcher's baseline RTT
    // so 250-450 ms lines stay smooth without stalling on ACKs or bloating narrow links.
    // Cap the first un-ACKed burst (acks=0) to 56 KB (enough for a keyframe plus several
    // deltas so coalesced ACKs fire within 1 RTT even on 400-600 ms lossy WAN links, while
    // halving the blind burst on narrow ~1 Mbps lines), then double on ACK 1 and open to
    // full BDP by ACK 2.
    function clipAheadFor(out, urgent) {
        const rttSec = Number.isFinite(out.min) ? Math.max(0.05, Math.min(0.6, out.min / 1000)) : 0.25;
        const bdp = (Clip.rate / 8) * Math.max(0.22, rttSec * 1.4);
        const base = Math.max(36000, Math.min(260000, bdp));
        const target = urgent ? Math.min(320000, base * 1.35) : base;
        const acks = out.acks || 0;
        if (acks === 0) return Math.min(target, 56000);
        if (acks === 1) return Math.min(target, Math.max(96000, Math.round((56000 + target) * 0.5)));
        return target;
    }

    function roomFor(id, now, urgent) {
        const out = outOf(id);
        if (out.bytes && now - out.at > 2000) {
            out.bytes = 0;
            out.q.length = 0;
            const heard = (other) => other !== id && Stream.watchers.has(other) && now - (outOf(other).ackAt || 0) < 2000;
            if (Clip.enc && Clip.want.has(id) && !Array.from(Clip.want).some(heard)) clipRate(Clip.rate * 0.65, now);
            if (Clip.enc && Clip.want.has(id) && Clip.pacedAt === now) Stream._linkEst.set(id, { rate: Clip.rate, at: Date.now() });
        }
        return out.bytes < clipAheadFor(out, urgent);
    }

    function recordSend(id, size, now, mark, pace) {
        const out = outOf(id);
        if (!out.bytes) out.at = now;
        out.bytes += size;
        out.q.push({ size, at: now, mark, pace: !!pace });
    }

    function send(kind, id, buf, now, mark, pace) {
        if (!Coop.sendBinary(kind, id, buf)) return false;
        recordSend(id, buf.byteLength, now, mark, pace);
        return true;
    }

    Coop.on('to:fseen', function (msg) {
        const out = Stream._out.get(msg.from);
        if (!out) return;
        const mark = msg.s ? 'c' + msg.s : 'f' + msg.g;
        const i = out.q.findIndex((item) => item.mark === mark);
        if (i < 0) return;
        const done = out.q.splice(0, i + 1);
        for (const item of done) out.bytes -= item.size;
        const now = performance.now();
        out.at = out.ackAt = now;
        out.acks = (out.acks || 0) + 1;
        if (done[i].pace) clipPace(now - done[i].at, out, now, msg.from);
    });

    function pickCodec(ids) {
        if (!encChecked || Clip.failed) return null;
        if (encAv1Q && ids.length && ids.every((id) => Clip.caps.get(id) && Clip.caps.get(id).has(CLIP_AV1))) {
            return { codec: CLIP_AV1, qmode: true };
        }
        if (encVp9Q) return { codec: CLIP_VP9, qmode: true };
        if (encVp9Vbr) return { codec: CLIP_VP9, qmode: false };
        return null;
    }

    function clipSeedRate(ids) {
        const now = Date.now();
        let seeded = CLIP_START_RATE;
        for (const id of ids) {
            const est = Stream._linkEst.get(id);
            if (!est) continue;
            const age = Math.max(0, now - est.at);
            if (age > CLIP_LINK_HALF_LIFE * 6) { Stream._linkEst.delete(id); continue; }
            const decay = Math.pow(0.5, age / CLIP_LINK_HALF_LIFE);
            const estNow = Math.round(CLIP_START_RATE - (CLIP_START_RATE - est.rate) * decay);
            if (estNow < seeded) seeded = estNow;
        }
        return Math.max(CLIP_SEED_MIN_RATE, Math.min(CLIP_START_RATE, seeded));
    }

    function clipResetFallbacks() {
        if (supAv1Q && !encAv1Q && av1ZeroFails < 2) encAv1Q = true;
        if (supVp9Q && !encVp9Q && vp9QZeroFails < 2) encVp9Q = true;
        if (supVp9Vbr && !encVp9Vbr && vp9VbrZeroFails < 2) encVp9Vbr = true;
        if (Clip.failed && window.VideoEncoder && (encAv1Q || encVp9Q || encVp9Vbr)) Clip.failed = false;
    }

    function clipStop() {
        if (Clip.enc) { try { Clip.enc.close(); } catch (e) {} }
        Clip.enc = null;
        Clip.codec = '';
        Clip.qmode = false;
        Clip.qp = 0;
        Clip.gotOut = false;
        // Start every fresh battle/spectate stream crisp instead of inheriting a prior fight's dip.
        Clip.rate = CLIP_START_RATE;
        Clip.pacedAt = 0;
    }

    function clipFail(e) {
        const wasAv1 = Clip.codec === CLIP_AV1;
        const wasQ = Clip.qmode;
        const hadOut = Clip.gotOut;
        clipStop();
        if (wasAv1 && (encVp9Q || encVp9Vbr)) {
            Coop.note('AV1 encoder fell back to VP9: ' + (e && e.message || e));
            if (!hadOut) av1ZeroFails++;
            encAv1Q = false;
            for (const id of Clip.want) Clip.need.add(id);
            Clip.key = true;
            return;
        }
        if (wasQ && encVp9Vbr) {
            Coop.note('VP9 quantizer encoder fell back to bitrate mode: ' + (e && e.message || e));
            if (!hadOut) vp9QZeroFails++;
            encVp9Q = false;
            for (const id of Clip.want) Clip.need.add(id);
            Clip.key = true;
            return;
        }
        Coop.note('video encoder failed: ' + (e && e.message || e));
        if (!hadOut) vp9VbrZeroFails++;
        encVp9Vbr = false;
        Clip.failed = true;
    }

    function clipStart(want, ids) {
        const src = Viewer.active && Viewer.el ? Viewer.el : Graphics._canvas;
        const w = (src && src.width) || Graphics.width || 816;
        const h = (src && src.height) || Graphics.height || 624;
        if (Clip.enc && (Clip.w !== w || Clip.h !== h || Clip.codec !== want.codec || Clip.qmode !== want.qmode)) {
            clipStop();
            for (const id of Clip.want) Clip.need.add(id);
        }
        if (Clip.enc || Clip.failed) return !!Clip.enc;
        const codec = want.codec;
        const qmode = want.qmode;
        Clip.rate = clipSeedRate(ids || Array.from(Clip.want));
        if (!qmode && Clip.rate < CLIP_VBR_MIN_RATE) Clip.rate = CLIP_VBR_MIN_RATE;
        Clip.gotOut = false;
        try {
            const enc = Clip.enc = new VideoEncoder({
                output: (chunk) => { if (Clip.enc === enc) clipOut(chunk, codec); },
                error: (e) => { if (Clip.enc === enc) clipFail(e); },
            });
            Clip.codec = codec;
            Clip.qmode = qmode;
            enc.configure(clipConfig(Clip.w = w, Clip.h = h, codec, qmode));
        } catch (e) { clipFail(e); }
        Clip.key = true;
        return !!Clip.enc;
    }

    function clipOut(chunk, codec) {
        Clip.gotOut = true;
        if (Clip.qmode) {
            if (codec === CLIP_AV1) av1ZeroFails = 0;
            else vp9QZeroFails = 0;
        } else {
            vp9VbrZeroFails = 0;
        }
        const key = chunk.type === 'key';
        if (key) Clip.keys = (Clip.keys || 0) + 1;
        const buf = new ArrayBuffer(chunk.byteLength + 13);
        const view = new DataView(buf);
        view.setUint8(0, (key ? CLIP_FLAG_KEY : 0) | (codec === CLIP_AV1 ? CLIP_FLAG_AV1 : 0));
        view.setUint32(1, ++Clip.seq);
        view.setFloat64(5, chunk.timestamp / 1000);
        chunk.copyTo(new Uint8Array(buf, 13));
        const now = performance.now();
        const eligible = [];
        for (const id of Clip.want) {
            if (!Stream.watchers.has(id) || (Stream.onVideo && Stream.onVideo.has(id))) continue;
            if (Clip.need.has(id) && !key) continue;
            eligible.push(id);
        }
        if (!eligible.length) return;
        const mark = 'c' + Clip.seq;
        if (Coop.mcast && eligible.length > 1) {
            for (let i = 0; i < eligible.length; i += 8) {
                const batch = eligible.slice(i, i + 8);
                const ok = batch.length > 1
                    ? Coop.sendBinaryMulti(CLIP_MCAST, batch, buf)
                    : Coop.sendBinary(CLIP, batch[0], buf);
                if (ok) {
                    for (const id of batch) {
                        recordSend(id, buf.byteLength, now, mark, !key);
                        if (key) { const o = outOf(id); o.keySeq = Clip.seq; o.keyAt = now; }
                        Clip.need.delete(id);
                    }
                } else {
                    for (const id of batch) Clip.need.add(id);
                }
            }
            return;
        }
        for (const id of eligible) {
            if (send(CLIP, id, buf, now, mark, !key)) {
                if (key) { const o = outOf(id); o.keySeq = Clip.seq; o.keyAt = now; }
                Clip.need.delete(id);
            } else Clip.need.add(id);
        }
    }

    function clipFrame(ids, now) {
        const want = pickCodec(ids);
        if (!want || !clipStart(want, ids) || Clip.enc.encodeQueueSize > 1) return;
        // Keep the shared WebSocket send queue shallow so control traffic (rtt, inputs, state) never bloats.
        if (Coop._ws && Coop._ws.bufferedAmount > CLIP_WS_BACKPRESSURE) return;
        const urgent = Stream._urgent;
        const room = ids.filter((id) => roomFor(id, now, urgent));
        if (!room.length) return;
        if (room.length < ids.length && ids.some((id) => room.indexOf(id) < 0 && now - (outOf(id).ackAt || outOf(id).made) < 1000)) return;
        Stream._urgent = false;
        let key = Clip.key || (room.some((id) => Clip.need.has(id)) && now - Clip.keyAt > 1000);
        if (key) { Clip.key = false; Clip.keyAt = now; }
        const ts = Clip.ts = Math.max(Date.now() * 1000, Clip.ts + 1);
        const src = Viewer.active && Viewer.el ? (Viewer.pictureSource ? Viewer.pictureSource() : Viewer.el) : Graphics._canvas;
        let frame;
        if (src === Graphics._canvas && !directFailed) {
            try { frame = new VideoFrame(src, { timestamp: ts }); } catch (e) { directFailed = true; }
        }
        if (!frame) frame = new VideoFrame(grab(now), { timestamp: ts });
        const opts = { keyFrame: key };
        if (Clip.qmode) {
            const q = Clip.qp = clipQp(Clip.codec, key);
            if (Clip.codec === CLIP_AV1) opts.av1 = { quantizer: q };
            else opts.vp9 = { quantizer: q };
        } else {
            Clip.qp = 0;
        }
        try { Clip.enc.encode(frame, opts); } catch (e) { clipFail(e); } finally { frame.close(); }
    }

    Stream.capture = function () {
        if (!Stream.watchers.size) return;
        const src = Viewer.active && Viewer.el ? (Viewer.pictureSource ? Viewer.pictureSource() : Viewer.el) : Graphics._canvas;
        if (!src) return;
        if (!Clip.want.size || Clip.failed) { if (Clip.enc) clipStop(); return; }
        if (Clip.enc && Clip.enc.encodeQueueSize > 1) return;
        if (Coop._ws && Coop._ws.bufferedAmount > CLIP_WS_BACKPRESSURE) return;
        const clip = [];
        for (const id of Stream.watchers) {
            if (Clip.want.has(id) && !(Stream.onVideo && Stream.onVideo.has(id))) clip.push(id);
        }
        if (clip.length) clipFrame(clip, performance.now()); else if (Clip.enc) clipStop();
    };

    Coop.on('to:vcan', function (msg) {
        const pref = Array.isArray(msg.pref)
            ? msg.pref.filter((c) => c === CLIP_AV1 || c === CLIP_VP9)
            : (msg.c === CLIP_VP9 ? [CLIP_VP9] : []);
        if (pref.length && !Clip.failed) {
            const out = Stream._out.get(msg.from);
            if (out) { out.bytes = 0; out.q.length = 0; out.keySeq = 0; out.keyAt = 0; }
            Clip.caps.set(msg.from, new Set(pref));
            Clip.want.add(msg.from);
            Clip.need.add(msg.from);
            Clip.key = true;
        } else {
            Clip.caps.delete(msg.from);
            Clip.want.delete(msg.from);
            Clip.need.delete(msg.from);
        }
    });
    Coop.on('to:vkey', function (msg) {
        const out = Stream._out.get(msg.from);
        const now = performance.now();
        // On high-RTT lines (>500 ms), a second vkey retry can arrive after we already
        // sent a newer keyframe. Ignore stale retries so delta frames are not held back
        // for a full second waiting on Clip.keyAt cooldown.
        if (out && !Clip.need.has(msg.from) && out.keyAt) {
            const rtt = Number.isFinite(out.min) ? out.min : 350;
            const staleNew = typeof msg.ks === 'number' && out.keySeq && msg.ks < out.keySeq && (now - out.keyAt) < Math.max(1200, rtt * 2.5);
            const staleOld = msg.ks == null && (now - out.keyAt) < Math.min(1000, rtt + 350);
            if (staleNew || staleOld) return;
        }
        if (out) { out.bytes = 0; out.q.length = 0; }
        Clip.need.add(msg.from);
    });

    const _render = Graphics.render;
    Graphics.render = function (stage) {
        _render.call(this, stage);
        if (this._rendered || Viewer.active) Stream.capture();
    };

    //--- Audio RPC -------------------------------------------------------------
    const AUDIO_CALLS = [
        'playBgm', 'stopBgm', 'fadeOutBgm', 'fadeInBgm',
        'playBgs', 'stopBgs', 'fadeOutBgs', 'fadeInBgs',
        'playMe', 'stopMe', 'fadeOutMe', 'playSe', 'stopSe', 'playStaticSe',
    ];
    for (const name of AUDIO_CALLS) {
        const orig = AudioManager[name];
        if (typeof orig !== 'function') continue;
        AudioManager[name] = function () {
            const top = Stream._audioDepth === 0;
            Stream._audioDepth++;
            try { return orig.apply(this, arguments); } finally {
                Stream._audioDepth--;
                if (top && Stream.watchers.size && !Viewer.active) {
                    const args = Array.prototype.slice.call(arguments);
                    for (const id of Stream.watchers) Coop.sendTo(id, 'baud', { f: name, a: args });
                }
            }
        };
    }

    Coop.on('to:baud', function (msg) {
        if (!Viewer.active || msg.from !== Viewer.from) return;
        Stream._audioDepth++;
        try {
            if (msg.f === 'sync' && Array.isArray(msg.a)) {
                if (msg.a[0] && msg.a[0].name) AudioManager.playBgm(msg.a[0]); else AudioManager.stopBgm();
                if (msg.a[1] && msg.a[1].name) AudioManager.playBgs(msg.a[1]); else AudioManager.stopBgs();
            } else if (AUDIO_CALLS.indexOf(msg.f) >= 0 && typeof AudioManager[msg.f] === 'function') {
                AudioManager[msg.f].apply(AudioManager, msg.a || []);
            }
        } finally {
            Stream._audioDepth--;
        }
    });

    //--- WebCodecs Decoder -----------------------------------------------------
    const Dec = { from: 0, codec: '', dec: null, waiting: true, gotOut: false, seq: 0, keySeq: 0, askedAt: 0, ackCount: 0, ackAt: 0, ackSeq: 0, ackTimer: 0 };

    function decResetFallbacks() {
        if (supDecodeAv1 && !canDecodeAv1 && decAv1ZeroFails < 2) canDecodeAv1 = true;
        if (supDecodeVp9 && !canDecodeVp9 && decVp9ZeroFails < 2) canDecodeVp9 = true;
        canDecode = canDecodeAv1 || canDecodeVp9;
    }

    function flushAck(fromId) {
        if (Dec.ackTimer) { clearTimeout(Dec.ackTimer); Dec.ackTimer = 0; }
        if (!Dec.ackCount || !fromId || !Viewer.active || Viewer.from !== fromId) return;
        const seq = Dec.ackSeq;
        Dec.ackCount = 0;
        Dec.ackAt = performance.now();
        Coop.sendTo(fromId, 'fseen', { s: seq });
    }

    function decStop() {
        if (Dec.ackTimer) { clearTimeout(Dec.ackTimer); Dec.ackTimer = 0; }
        if (Dec.dec) { try { Dec.dec.close(); } catch (e) {} }
        Dec.dec = null;
        Dec.from = 0;
        Dec.codec = '';
        Dec.gotOut = false;
        Dec.keySeq = 0;
        Dec.ackCount = 0;
        Dec.ackAt = 0;
        Dec.ackSeq = 0;
    }

    function decFail(fromId, e) {
        const wasAv1 = Dec.codec === CLIP_AV1;
        const hadOut = Dec.gotOut;
        decStop();
        if (wasAv1 && canDecodeVp9) {
            Coop.note('AV1 decoder fell back to VP9: ' + (e && e.message || e));
            if (!hadOut) decAv1ZeroFails++;
            canDecodeAv1 = false;
            canDecode = canDecodeVp9;
            if (Viewer.active && Viewer.from === fromId) Coop.sendTo(fromId, 'vcan', { c: CLIP_VP9, pref: [CLIP_VP9] });
            return;
        }
        Coop.note('video decoder failed: ' + (e && e.message || e));
        if (!hadOut) {
            if (wasAv1) decAv1ZeroFails++;
            else decVp9ZeroFails++;
        }
        if (wasAv1) canDecodeAv1 = false; else canDecodeVp9 = false;
        canDecode = canDecodeAv1 || canDecodeVp9;
        if (Viewer.active && Viewer.from === fromId) Coop.sendTo(fromId, 'vcan', { c: '', pref: [] });
    }

    function decStart(fromId, codec) {
        decStop();
        const use = codec || CLIP_VP9;
        if (use === CLIP_AV1 ? !canDecodeAv1 : !canDecodeVp9) return false;
        Dec.from = fromId;
        Dec.codec = use;
        Dec.waiting = true;
        Dec.gotOut = false;
        const dec = Dec.dec = new VideoDecoder({
            output: function (frame) {
                try {
                    if (Dec.dec !== dec || !Viewer.active || Viewer.from !== fromId || !Viewer.ctx || Viewer.video) return;
                    Dec.gotOut = true;
                    if (use === CLIP_AV1) decAv1ZeroFails = 0; else decVp9ZeroFails = 0;
                    Viewer.ctx.drawImage(frame, 0, 0, Viewer.el.width, Viewer.el.height);
                    Viewer.clip = true;
                    Viewer.codec = use;
                    Viewer.frames++;
                    Viewer.lastFrameAt = Date.now();
                    if (Viewer.ages) Viewer.ages.push(Date.now() - frame.timestamp / 1000);
                } finally {
                    frame.close();
                }
            },
            error: function (e) { if (Dec.dec === dec) decFail(fromId, e); },
        });
        dec.configure({ codec: use, optimizeForLatency: true });
        return true;
    }

    Coop.onBinary(CLIP, function (fromId, data) {
        if (!data) return;
        const isView = ArrayBuffer.isView(data);
        const buf = isView ? data.buffer : data;
        const off = isView ? data.byteOffset : 0;
        const len = data.byteLength;
        if (len < 14) return;
        if (!Viewer.active || fromId !== Viewer.from || Viewer.video || !canDecode) return;
        const view = new DataView(buf, off, len);
        const flags = view.getUint8(0);
        const key = (flags & CLIP_FLAG_KEY) === CLIP_FLAG_KEY;
        const codec = (flags & CLIP_FLAG_AV1) ? CLIP_AV1 : CLIP_VP9;
        const seq = view.getUint32(1);
        const grabbedAt = view.getFloat64(5);
        const now = performance.now();
        Dec.ackSeq = seq;
        Dec.ackCount++;
        if (key || Dec.waiting || Dec.codec !== codec || Dec.ackCount >= 3 || now - Dec.ackAt >= 50) {
            flushAck(fromId);
        } else if (!Dec.ackTimer) {
            Dec.ackTimer = setTimeout(() => {
                Dec.ackTimer = 0;
                flushAck(fromId);
            }, 45);
        }
        if (!Dec.dec || Dec.from !== fromId || Dec.codec !== codec) {
            try { if (!decStart(fromId, codec)) return; } catch (e) { decFail(fromId, e); return; }
        }
        if (!key && (Dec.waiting || seq !== Dec.seq + 1)) {
            Dec.waiting = true;
            if (now - Dec.askedAt > 500) { Dec.askedAt = now; Coop.sendTo(fromId, 'vkey', { ks: Dec.keySeq }); }
            return;
        }
        Dec.waiting = false;
        Dec.seq = seq;
        if (key) Dec.keySeq = seq;
        try {
            Dec.dec.decode(new EncodedVideoChunk({
                type: key ? 'key' : 'delta',
                timestamp: grabbedAt * 1000,
                data: new Uint8Array(buf, off + 13, len - 13),
            }));
        } catch (e) {
            Dec.waiting = true;
        }
    });

    //--- Direct WebRTC P2P Video -----------------------------------------------
    const hasRtc = !!(window.RTCPeerConnection && HTMLCanvasElement.prototype.captureStream);
    const ICE = { iceServers: [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] }] };
    const DEAD = ['failed', 'disconnected', 'closed'];
    const out = new Map();
    let media = null;
    let incoming = null;
    let videoEl = null;

    function startSharp(description) {
        const lines = description.sdp.split('\r\n');
        const video = lines.findIndex((l) => l.startsWith('m=video'));
        if (video < 0) return description;
        const hint = 'x-google-start-bitrate=5000;x-google-min-bitrate=2500;x-google-max-bitrate=8000';
        const result = [];
        lines.forEach(function (line, i) {
            const map = i > video ? /^a=rtpmap:(\d+) (VP8|VP9|H264|AV1)\//.exec(line) : null;
            const fmtp = i > video ? /^a=fmtp:(\d+) (.*)$/.exec(line) : null;
            if (fmtp && !/apt=/.test(fmtp[2]) && !/x-google-start-bitrate/.test(line)) { result.push(line + ';' + hint); return; }
            result.push(line);
            if (map && !lines.some((l) => l.startsWith('a=fmtp:' + map[1] + ' '))) result.push('a=fmtp:' + map[1] + ' ' + hint);
        });
        return { type: description.type, sdp: result.join('\r\n') };
    }

    function canSendRtc() {
        return hasRtc && !Stream.noVideo && !Viewer.active && !!Graphics._canvas && !Coop.relayOnly;
    }

    function stopOut(id, tell) {
        const link = out.get(id);
        out.delete(id);
        Stream.onVideo.delete(id);
        if (tell) Coop.sendTo(id, 'rtco', { stop: true });
        if (link && link.pc) { try { link.pc.close(); } catch (e) {} }
        if (!out.size && media) {
            for (const t of media.getTracks()) t.stop();
            media = null;
        }
    }

    // Private hosting switched on: any direct call already up is hung up; the relay carries on.
    Coop.on('relay', function (msg) {
        if (!msg.on) return;
        pendingRtc.clear();
        for (const id of Array.from(out.keys())) stopOut(id, true);
        if (incoming) stopIn();
    });

    function startOut(id) {
        if (!canSendRtc() || out.has(id) || !Coop.peers.has(id)) return;
        try {
            if (!media) media = Graphics._canvas.captureStream(60);
        } catch (e) {
            return;
        }
        const pc = new RTCPeerConnection(ICE);
        const link = { pc, queue: [], ready: false };
        out.set(id, link);
        const senders = [];
        for (const track of media.getVideoTracks()) {
            track.contentHint = 'detail';
            senders.push(pc.addTrack(track, media));
        }
        pc.onicecandidate = function (e) { if (e.candidate) Coop.sendTo(id, 'rtco', { c: e.candidate }); };
        pc.onconnectionstatechange = function () {
            if (DEAD.indexOf(pc.connectionState) >= 0 && out.get(id) === link) stopOut(id, false);
        };
        pc.createOffer().then((offer) => pc.setLocalDescription(offer)).then(function () {
            for (const sender of senders) {
                try {
                    const p = sender.getParameters();
                    p.encodings = p.encodings && p.encodings.length ? p.encodings : [{}];
                    p.encodings[0].maxBitrate = 8000000;
                    p.encodings[0].maxFramerate = 60;
                    p.encodings[0].scaleResolutionDownBy = 1;
                    p.degradationPreference = 'maintain-resolution';
                    sender.setParameters(p).catch(() => {});
                } catch (e) {}
            }
            if (out.get(id) === link) Coop.sendTo(id, 'rtco', { sdp: pc.localDescription });
        }).catch(() => stopOut(id, false));
    }

    Coop.on('to:rtca', function (msg) {
        const link = out.get(msg.from);
        if (!link) return;
        if (msg.bad) { stopOut(msg.from, false); return; }
        if (msg.ok) { Stream.onVideo.add(msg.from); return; }
        if (msg.sdp) {
            link.pc.setRemoteDescription(startSharp(msg.sdp)).then(function () {
                link.ready = true;
                for (const c of link.queue.splice(0)) link.pc.addIceCandidate(c).catch(() => {});
            }).catch(() => stopOut(msg.from, true));
        } else if (msg.c) {
            if (link.ready) link.pc.addIceCandidate(msg.c).catch(() => {}); else link.queue.push(msg.c);
        }
    });

    function stopIn() {
        const link = incoming;
        incoming = null;
        Viewer.video = false;
        Viewer.videoSize = null;
        if (link) {
            if (link.reader) { try { link.reader.cancel(); } catch (e) {} }
            if (link.pc) { try { link.pc.close(); } catch (e) {} }
        }
        if (videoEl) { videoEl.srcObject = null; videoEl.remove(); videoEl = null; }
    }

    function giveUpRtc(from) {
        Coop.sendTo(from, 'rtca', { bad: true });
        stopIn();
    }

    function paintRtc(link, source, width, height) {
        if (incoming !== link || !Viewer.active || !Viewer.ctx) return;
        Viewer.ctx.drawImage(source, 0, 0, Viewer.el.width, Viewer.el.height);
        if (!Viewer.video) {
            Viewer.video = true;
            Coop.sendTo(link.from, 'rtca', { ok: true });
        }
        Viewer.videoSize = { w: width, h: height };
        Viewer.frames++;
        Viewer.lastFrameAt = Date.now();
    }

    function readRtcFrames(link, track) {
        if (window.MediaStreamTrackProcessor) {
            if (link.reader) { try { link.reader.cancel(); } catch (e) {} }
            const reader = link.reader = new MediaStreamTrackProcessor({ track }).readable.getReader();
            // Read to the end, even after the picture stopped mattering, so queued VideoFrames get closed.
            (function step() {
                reader.read().then(function (result) {
                    if (result.done) return;
                    const frame = result.value;
                    try { paintRtc(link, frame, frame.displayWidth, frame.displayHeight); } finally { frame.close(); }
                    step();
                }, () => { /* stream ended */ });
            })();
            return;
        }
        videoEl = document.createElement('video');
        videoEl.muted = true;
        videoEl.autoplay = true;
        videoEl.playsInline = true;
        videoEl.style.cssText = 'position:fixed;left:0;top:0;width:2px;height:2px;opacity:0.01;pointer-events:none;z-index:0;';
        document.body.appendChild(videoEl);
        videoEl.srcObject = new MediaStream([track]);
        videoEl.play().catch(() => {});
        if (videoEl.requestVideoFrameCallback) {
            (function onFrame() {
                if (incoming !== link || !videoEl) return;
                if (videoEl.videoWidth) paintRtc(link, videoEl, videoEl.videoWidth, videoEl.videoHeight);
                videoEl.requestVideoFrameCallback(onFrame);
            })();
        }
    }

    const pendingRtc = new Map();

    function onRtco(msg) {
        if (msg.stop) { stopIn(); return; }
        if (msg.sdp) {
            stopIn();
            if (Coop.relayOnly) return;
            const pc = new RTCPeerConnection(ICE);
            const link = incoming = { from: msg.from, pc, queue: [], ready: false, reader: null };
            pc.ontrack = function (e) {
                if (incoming !== link) return;
                try { e.receiver.jitterBufferTarget = 0; } catch (err) { /* older browser */ }
                try { e.receiver.playoutDelayHint = 0; } catch (err) { /* older browser */ }
                readRtcFrames(link, e.track);
            };
            pc.onicecandidate = function (e) { if (e.candidate) Coop.sendTo(msg.from, 'rtca', { c: e.candidate }); };
            pc.onconnectionstatechange = function () {
                if (DEAD.indexOf(pc.connectionState) >= 0 && incoming === link) giveUpRtc(msg.from);
            };
            pc.setRemoteDescription(msg.sdp).then(function () {
                link.ready = true;
                for (const c of link.queue.splice(0)) pc.addIceCandidate(c).catch(() => {});
                return pc.createAnswer();
            }).then((answer) => pc.setLocalDescription(answer)).then(function () {
                if (incoming === link) Coop.sendTo(msg.from, 'rtca', { sdp: pc.localDescription });
            }).catch(() => { if (incoming === link) giveUpRtc(msg.from); });
            setTimeout(() => { if (incoming === link && !Viewer.video) giveUpRtc(msg.from); }, 20000);
        } else if (msg.c && incoming && incoming.from === msg.from) {
            if (incoming.ready) incoming.pc.addIceCandidate(msg.c).catch(() => {}); else incoming.queue.push(msg.c);
        }
    }

    Coop.on('to:rtco', function (msg) {
        if (!hasRtc) return;
        // Offers can arrive while Scene_CoopSpectate is still queued on SceneManager.
        if (!Viewer.active || msg.from !== Viewer.from) {
            if (msg.stop) { pendingRtc.delete(msg.from); return; }
            if (msg.sdp) { pendingRtc.set(msg.from, { msgs: [msg], at: Date.now() }); return; }
            if (msg.c) {
                const p = pendingRtc.get(msg.from);
                if (p) p.msgs.push(msg);
            }
            return;
        }
        onRtco(msg);
    });

    //--- Public Stream & Viewer lifecycle -------------------------------------
    function forget(id) {
        Stream.watchers.delete(id);
        Stream._out.delete(id);
        Clip.need.delete(id);
        stopOut(id, false);
    }

    Stream.add = function (id) {
        Stream.watchers.add(id);
        Stream._out.delete(id);
        if (Clip.want.has(id)) { Clip.need.add(id); Clip.key = true; }
        Coop.sendTo(id, 'baud', { f: 'sync', a: [AudioManager._currentBgm, AudioManager._currentBgs] });
        startOut(id);
    };

    Stream.remove = function (id) {
        forget(id);
        Coop.sendTo(id, 'rtco', { stop: true });
        if (!Stream.watchers.size) { clipStop(); clipResetFallbacks(); }
    };

    Coop.on('leave', function (peer) {
        forget(peer.id);
        Stream._linkEst.delete(peer.id);
        pendingRtc.delete(peer.id);
        Clip.want.delete(peer.id);
        Clip.caps.delete(peer.id);
        if (!Stream.watchers.size) { clipStop(); clipResetFallbacks(); }
    });
    Coop.on('offline', function () {
        for (const id of Array.from(Stream.watchers)) forget(id);
        Stream._linkEst.clear();
        pendingRtc.clear();
        Clip.want.clear();
        Clip.caps.clear();
        clipStop();
        clipResetFallbacks();
        if (Viewer.active) Viewer.hide();
    });

    function sendVcan(fromId) {
        if (!canDecode) return;
        const pref = [];
        if (canDecodeAv1) pref.push(CLIP_AV1);
        if (canDecodeVp9) pref.push(CLIP_VP9);
        Coop.sendTo(fromId, 'vcan', { c: canDecodeVp9 ? CLIP_VP9 : (pref[0] || ''), pref });
    }

    Viewer.pictureSource = function () {
        return Viewer.el;
    };

    Viewer.show = function (fromId) {
        if (!Viewer.active) {
            Viewer._savedBgm = AudioManager.saveBgm();
            Viewer._savedBgs = AudioManager.saveBgs();
        }
        if (Viewer.from !== fromId) stopIn();
        for (const id of Array.from(out.keys())) stopOut(id, true);
        if (!Viewer.el) {
            const c = document.createElement('canvas');
            c.id = 'coop-viewer';
            c.style.zIndex = 5;
            c.style.background = '#000';
            c.style.pointerEvents = 'none';
            document.body.appendChild(c);
            Viewer.el = c;
            Viewer.ctx = c.getContext('2d', { alpha: false });
        }
        Viewer.el.width = Graphics.width || 816;
        Viewer.el.height = Graphics.height || 624;
        Viewer.ctx.fillStyle = '#000';
        Viewer.ctx.fillRect(0, 0, Viewer.el.width, Viewer.el.height);
        if (Graphics._centerElement) Graphics._centerElement(Viewer.el);
        Viewer.el.style.display = '';
        Viewer.active = true;
        Viewer.from = fromId;
        Viewer.frames = 0;
        Viewer.lastFrameAt = Date.now();
        Viewer.clip = false;
        Viewer.codec = '';
        Viewer.video = false;
        Viewer.videoSize = null;
        Viewer._keyKind = '';
        lastKeys = '';
        lastKeysAt = 0;
        decStop();
        decResetFallbacks();
        const pend = pendingRtc.get(fromId);
        pendingRtc.delete(fromId);
        if (pend && Date.now() - pend.at < 15000) for (const m of pend.msgs) onRtco(m);
        if (canDecode) sendVcan(fromId);
        else decReadyPromise.then((ok) => { if (ok && Viewer.active && Viewer.from === fromId) sendVcan(fromId); });
    };

    Viewer.hide = function () {
        const was = Viewer.active;
        Viewer.active = false;
        Viewer.from = 0;
        Viewer.clip = false;
        Viewer.codec = '';
        Viewer.video = false;
        Viewer.videoSize = null;
        Viewer._keyKind = '';
        stopIn();
        decStop();
        if (Viewer.el) Viewer.el.style.display = 'none';
        if (was) {
            AudioManager.stopMe();
            AudioManager.stopSe();
            if (Viewer._savedBgm) AudioManager.replayBgm(Viewer._savedBgm); else AudioManager.stopBgm();
            if (Viewer._savedBgs) AudioManager.replayBgs(Viewer._savedBgs); else AudioManager.stopBgs();
            Viewer._savedBgm = null;
            Viewer._savedBgs = null;
            for (const id of Stream.watchers) startOut(id);
        }
    };

    const _updateAllElements = Graphics._updateAllElements;
    if (typeof _updateAllElements === 'function') {
        Graphics._updateAllElements = function () {
            _updateAllElements.call(this);
            if (Viewer.el && Graphics._centerElement) Graphics._centerElement(Viewer.el);
        };
    }

    let lastKeys = '';
    let lastKeysAt = 0;
    function flushKeys() {
        if (!Viewer.active || !Viewer.from || !Viewer._keyKind) return;
        const state = {};
        for (const name in Input._currentState) if (Input._currentState[name]) state[name] = 1;
        const text = JSON.stringify(state);
        const now = Date.now();
        if (text === lastKeys && now - lastKeysAt < 500) return;
        lastKeys = text;
        lastKeysAt = now;
        Coop.sendTo(Viewer.from, Viewer._keyKind, { s: state });
    }
    Viewer.sendKeys = function (kind) {
        Viewer._keyKind = kind;
        flushKeys();
    };
    const _onKeyDown = Input._onKeyDown;
    Input._onKeyDown = function () {
        _onKeyDown.apply(this, arguments);
        if (Viewer.active && Viewer._keyKind) flushKeys();
    };
    const _onKeyUp = Input._onKeyUp;
    Input._onKeyUp = function () {
        _onKeyUp.apply(this, arguments);
        if (Viewer.active && Viewer._keyKind) flushKeys();
    };
    const _inputClear = Input.clear;
    Input.clear = function () {
        _inputClear.apply(this, arguments);
        if (Viewer.active && Viewer._keyKind) flushKeys();
    };
})();
