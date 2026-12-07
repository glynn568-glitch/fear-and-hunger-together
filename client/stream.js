//=============================================================================
// fh-coop: unified battle / death spectator streaming and remote input/audio.
// Direct WebRTC P2P canvas stream when direct IPs are allowed; WebCodecs VP9
// (CLIP=2) over the WebSocket/relay with ACK pacing for private rooms or
// whenever WebRTC is unavailable.
//=============================================================================
(function () {
    const CLIP = 2; // binary message kind: encoded VP9 video chunk
    const CLIP_CODEC = 'vp09.00.10.08';
    const CLIP_BITRATE = 1500000;

    const Stream = Coop.stream = {
        watchers: new Set(),
        onVideo: new Set(),
        _out: new Map(),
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
        enc: null,
        w: 0,
        h: 0,
        seq: 0,
        ts: 0,
        key: false,
        keyAt: 0,
        rate: CLIP_BITRATE,
        pacedAt: 0,
        keys: 0,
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
        video: false,
        videoSize: null,
        _savedBgm: null,
        _savedBgs: null,
    };

    const clipConfig = (w, h) => ({
        codec: CLIP_CODEC,
        width: w,
        height: h,
        bitrate: Clip.rate,
        framerate: 60,
        latencyMode: 'realtime',
    });
    if (!Clip.failed) {
        VideoEncoder.isConfigSupported(clipConfig(816, 624)).then(
            (r) => { if (!r.supported) Clip.failed = true; },
            () => { Clip.failed = true; }
        );
    }

    let canDecode = false;
    const decReadyPromise = window.VideoDecoder
        ? VideoDecoder.isConfigSupported({ codec: CLIP_CODEC, optimizeForLatency: true }).then((r) => { canDecode = !!r.supported; return canDecode; }, () => false)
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

    //--- Clip (WebCodecs VP9 over WS binary CLIP=2) ----------------------------
    function outOf(id) {
        let out = Stream._out.get(id);
        if (!out) Stream._out.set(id, out = { bytes: 0, q: [], at: 0, min: Infinity, minAt: 0, made: performance.now(), ackAt: 0 });
        return out;
    }

    function clipRate(rate, now) {
        rate = Math.round(Math.max(200000, Math.min(CLIP_BITRATE, rate)));
        Clip.pacedAt = now;
        if (rate === Clip.rate) return;
        Clip.rate = rate;
        if (!Clip.enc) return;
        try { Clip.enc.configure(clipConfig(Clip.w, Clip.h)); } catch (e) { clipFail(e); }
    }

    // The video's bitrate follows the slowest watcher's link: pictures that take
    // longer to arrive than the link's own delay mean they are queueing.
    function clipPace(took, out, now) {
        out.min = Math.min(took, out.min + (now - out.minAt) * 0.005);
        out.minAt = now;
        if (!Clip.enc) return;
        const late = took - out.min;
        if (late > 150 && now - Clip.pacedAt > 400) clipRate(Clip.rate * 0.7, now);
        else if (late < 40 && now - Clip.pacedAt > 2000) clipRate(Clip.rate * 1.15, now);
    }

    const clipAhead = () => Math.max(24000, Clip.rate / 8 * 0.3);

    function roomFor(id, now, limit) {
        const out = outOf(id);
        if (out.bytes && now - out.at > 2000) {
            out.bytes = 0;
            out.q.length = 0;
            const heard = (other) => other !== id && Stream.watchers.has(other) && now - (outOf(other).ackAt || 0) < 2000;
            if (Clip.enc && Clip.want.has(id) && !Array.from(Clip.want).some(heard)) clipRate(Clip.rate * 0.7, now);
        }
        return out.bytes < limit;
    }

    function send(kind, id, buf, now, mark, pace) {
        if (!Coop.sendBinary(kind, id, buf)) return false;
        const out = outOf(id);
        if (!out.bytes) out.at = now;
        out.bytes += buf.byteLength;
        out.q.push({ size: buf.byteLength, at: now, mark, pace: !!pace });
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
        if (done[i].pace) clipPace(now - done[i].at, out, now);
    });

    function clipStop() {
        if (Clip.enc) { try { Clip.enc.close(); } catch (e) {} }
        Clip.enc = null;
    }

    function clipFail(e) {
        Coop.note('video encoder failed: ' + (e && e.message || e));
        clipStop();
        Clip.failed = true;
    }

    function clipStart() {
        const w = (Viewer.active && Viewer.el ? Viewer.el.width : Graphics.width) || 816;
        const h = (Viewer.active && Viewer.el ? Viewer.el.height : Graphics.height) || 624;
        if (Clip.enc && (Clip.w !== w || Clip.h !== h)) clipStop();
        if (Clip.enc || Clip.failed) return !!Clip.enc;
        try {
            Clip.enc = new VideoEncoder({ output: clipOut, error: clipFail });
            Clip.enc.configure(clipConfig(Clip.w = w, Clip.h = h));
        } catch (e) { clipFail(e); }
        Clip.key = true;
        return !!Clip.enc;
    }

    function clipOut(chunk) {
        const key = chunk.type === 'key';
        if (key) Clip.keys = (Clip.keys || 0) + 1;
        const buf = new ArrayBuffer(chunk.byteLength + 13);
        const view = new DataView(buf);
        view.setUint8(0, key ? 1 : 0);
        view.setUint32(1, ++Clip.seq);
        view.setFloat64(5, chunk.timestamp / 1000);
        chunk.copyTo(new Uint8Array(buf, 13));
        const now = performance.now();
        for (const id of Clip.want) {
            if (!Stream.watchers.has(id) || (Stream.onVideo && Stream.onVideo.has(id))) continue;
            if (Clip.need.has(id) && !key) continue;
            if (send(CLIP, id, buf, now, 'c' + Clip.seq, !key)) Clip.need.delete(id);
            else Clip.need.add(id);
        }
    }

    function clipFrame(ids, now) {
        if (!clipStart() || Clip.enc.encodeQueueSize > 1) return;
        const room = ids.filter((id) => roomFor(id, now, clipAhead()));
        if (!room.length) return;
        if (room.length < ids.length && ids.some((id) => room.indexOf(id) < 0 && now - (outOf(id).ackAt || outOf(id).made) < 1000)) return;
        let key = Clip.key || (room.some((id) => Clip.need.has(id)) && now - Clip.keyAt > 1000);
        if (key) { Clip.key = false; Clip.keyAt = now; }
        const ts = Clip.ts = Math.max(Date.now() * 1000, Clip.ts + 1);
        const frame = new VideoFrame(grab(now), { timestamp: ts });
        try { Clip.enc.encode(frame, { keyFrame: key }); } catch (e) { clipFail(e); } finally { frame.close(); }
    }

    Stream.capture = function () {
        if (!Stream.watchers.size) return;
        const src = Viewer.active && Viewer.el ? (Viewer.pictureSource ? Viewer.pictureSource() : Viewer.el) : Graphics._canvas;
        if (!src) return;
        const now = performance.now();
        const ids = Array.from(Stream.watchers).filter((id) => !(Stream.onVideo && Stream.onVideo.has(id)));
        const clip = Clip.failed ? [] : ids.filter((id) => Clip.want.has(id));
        if (clip.length) clipFrame(clip, now); else if (Clip.enc) clipStop();
    };

    Coop.on('to:vcan', function (msg) {
        if (msg.c === CLIP_CODEC && !Clip.failed) {
            Clip.want.add(msg.from);
            Clip.need.add(msg.from);
            Clip.key = true;
        } else {
            Clip.want.delete(msg.from);
            Clip.need.delete(msg.from);
        }
    });
    Coop.on('to:vkey', function (msg) {
        const out = Stream._out.get(msg.from);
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
    const Dec = { from: 0, dec: null, waiting: true, seq: 0, askedAt: 0 };

    function decStop() {
        if (Dec.dec) { try { Dec.dec.close(); } catch (e) {} }
        Dec.dec = null;
        Dec.from = 0;
    }

    function decFail(fromId, e) {
        Coop.note('video decoder failed: ' + (e && e.message || e));
        decStop();
        canDecode = false;
        if (Viewer.active && Viewer.from === fromId) Coop.sendTo(fromId, 'vcan', { c: '' });
    }

    function decStart(fromId) {
        decStop();
        if (!canDecode) return false;
        Dec.from = fromId;
        Dec.waiting = true;
        const dec = Dec.dec = new VideoDecoder({
            output: function (frame) {
                try {
                    if (Dec.dec !== dec || !Viewer.active || Viewer.from !== fromId || !Viewer.ctx || Viewer.video) return;
                    Viewer.ctx.drawImage(frame, 0, 0, Viewer.el.width, Viewer.el.height);
                    Viewer.clip = true;
                    Viewer.frames++;
                    Viewer.lastFrameAt = Date.now();
                    if (Viewer.ages) Viewer.ages.push(Date.now() - frame.timestamp / 1000);
                } finally {
                    frame.close();
                }
            },
            error: function (e) { if (Dec.dec === dec) decFail(fromId, e); },
        });
        dec.configure({ codec: CLIP_CODEC, optimizeForLatency: true });
        return true;
    }

    Coop.onBinary(CLIP, function (fromId, buffer) {
        if (buffer.byteLength < 14) return;
        const view = new DataView(buffer);
        const key = view.getUint8(0) === 1;
        const seq = view.getUint32(1);
        const grabbedAt = view.getFloat64(5);
        Coop.sendTo(fromId, 'fseen', { s: seq });
        if (!Viewer.active || fromId !== Viewer.from || Viewer.video || !canDecode) return;
        if (!Dec.dec || Dec.from !== fromId) {
            try { if (!decStart(fromId)) return; } catch (e) { decFail(fromId, e); return; }
        }
        if (!key && (Dec.waiting || seq !== Dec.seq + 1)) {
            Dec.waiting = true;
            const now = performance.now();
            if (now - Dec.askedAt > 500) { Dec.askedAt = now; Coop.sendTo(fromId, 'vkey', {}); }
            return;
        }
        Dec.waiting = false;
        Dec.seq = seq;
        try {
            Dec.dec.decode(new EncodedVideoChunk({
                type: key ? 'key' : 'delta',
                timestamp: grabbedAt * 1000,
                data: new Uint8Array(buffer, 13),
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
        if (!Stream.watchers.size) clipStop();
    };

    Coop.on('leave', function (peer) {
        forget(peer.id);
        pendingRtc.delete(peer.id);
        Clip.want.delete(peer.id);
        if (!Stream.watchers.size) clipStop();
    });
    Coop.on('offline', function () {
        for (const id of Array.from(Stream.watchers)) forget(id);
        pendingRtc.clear();
        Clip.want.clear();
        clipStop();
        if (Viewer.active) Viewer.hide();
    });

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
        Viewer.video = false;
        Viewer.videoSize = null;
        lastKeys = '';
        lastKeysAt = 0;
        decStop();
        const pend = pendingRtc.get(fromId);
        pendingRtc.delete(fromId);
        if (pend && Date.now() - pend.at < 15000) for (const m of pend.msgs) onRtco(m);
        if (canDecode) Coop.sendTo(fromId, 'vcan', { c: CLIP_CODEC });
        else decReadyPromise.then((ok) => { if (ok && Viewer.active && Viewer.from === fromId) Coop.sendTo(fromId, 'vcan', { c: CLIP_CODEC }); });
    };

    Viewer.hide = function () {
        const was = Viewer.active;
        Viewer.active = false;
        Viewer.from = 0;
        Viewer.clip = false;
        Viewer.video = false;
        Viewer.videoSize = null;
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
    Viewer.sendKeys = function (kind) {
        if (!Viewer.active || !Viewer.from) return;
        const state = {};
        for (const name in Input._currentState) if (Input._currentState[name]) state[name] = 1;
        const text = JSON.stringify(state);
        const now = Date.now();
        if (text === lastKeys && now - lastKeysAt < 500) return;
        lastKeys = text;
        lastKeysAt = now;
        Coop.sendTo(Viewer.from, kind, { s: state });
    };
})();
