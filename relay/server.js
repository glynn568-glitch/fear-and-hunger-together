// Stateless WebSocket room-code relay for Fear & Hunger Together.
// Zero game logic: pairs a host with up to 6 joiners by a 6-character code.
//   node relay/server.js             (listens on PORT or 8787)
//   const { startRelay } = require('./relay/server');
const crypto = require('crypto');
const http = require('http');
const { WebSocketServer, WebSocket } = require('ws');

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const MAX_JOINERS = 6;
const TYPE_TEXT = 1;
const TYPE_BINARY = 2;

function normalizeCode(raw) {
    const clean = String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    return /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}$/.test(clean) ? clean : '';
}

function randomCode(taken) {
    for (let attempt = 0; attempt < 64; attempt++) {
        const bytes = crypto.randomBytes(6);
        let code = '';
        for (let i = 0; i < 6; i++) code += ALPHABET[bytes[i] & 31];
        if (!taken.has(code)) return code;
    }
    return '';
}

function startRelay(port) {
    const rooms = new Map(); // code -> { host, joiners: Map<cid, ws>, nextCid: 1 }

    const server = http.createServer((req, res) => {
        let u;
        try { u = new URL(req.url, 'http://x'); } catch (e) { res.writeHead(400); res.end(); return; }
        if (u.pathname === '/health') {
            res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify({ ok: true, rooms: rooms.size }));
            return;
        }
        const probe = /^\/probe\/([A-Za-z0-9-]+)$/.exec(u.pathname);
        if (probe) {
            const code = normalizeCode(probe[1]);
            const ok = !!(code && rooms.has(code));
            res.writeHead(ok ? 200 : 404, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify({ ok, code }));
            return;
        }
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('fh-coop relay');
    });

    const wss = new WebSocketServer({ server, maxPayload: 32 * 1024 * 1024 });

    function freeCid(room) {
        for (let i = 0; i < 254; i++) {
            const cid = room.nextCid;
            room.nextCid = room.nextCid >= 254 ? 1 : room.nextCid + 1;
            if (!room.joiners.has(cid)) return cid;
        }
        return 0;
    }

    function binaryBuffered(ws) {
        return (ws && ws._fhBinBytes) || 0;
    }

    function sendBin(ws, data) {
        if (!ws || ws.readyState !== WebSocket.OPEN) return;
        if (!ws._fhBinBound) {
            ws._fhBinBound = true;
            ws.once('close', () => { ws._fhBinBytes = 0; });
        }
        const n = Buffer.byteLength(data);
        ws._fhBinBytes = (ws._fhBinBytes || 0) + n;
        let done = false;
        const finish = () => {
            if (done) return;
            done = true;
            ws._fhBinBytes = Math.max(0, (ws._fhBinBytes || 0) - n);
        };
        try { ws.send(data, { binary: true }, finish); } catch (e) { finish(); throw e; }
    }

    function sendCtrl(ws, obj) {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
    }

    wss.on('connection', (ws, req) => {
        let u;
        try { u = new URL(req.url, 'http://x'); } catch (e) { ws.close(1008, 'bad url'); return; }

        if (u.pathname === '/host') {
            const code = randomCode(rooms);
            if (!code) { ws.close(1013, 'busy'); return; }
            const room = { code, host: ws, joiners: new Map(), nextCid: 1 };
            rooms.set(code, room);
            sendCtrl(ws, { t: 'hosted', code });

            ws.on('message', (data, isBinary) => {
                if (!isBinary) {
                    let msg;
                    try { msg = JSON.parse(data); } catch (e) { return; }
                    if (!msg || typeof msg !== 'object') return;
                    if (msg.t === '_ping') { sendCtrl(ws, { t: '_pong', at: msg.at }); return; }
                    if (msg.t === '_close') {
                        const j = room.joiners.get(Number(msg.cid));
                        if (j) {
                            room.joiners.delete(Number(msg.cid));
                            const c = Number(msg.code);
                            const validCode = (c === 1000 || (c >= 3000 && c <= 4999)) ? c : 1000;
                            try { j.close(validCode, String(msg.reason || '').slice(0, 120)); } catch (e) { /* already gone */ }
                        }
                    }
                    return;
                }
                const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
                if (buf.length < 2) return;
                const kind = buf[0];
                const cid = buf[1];
                const j = room.joiners.get(cid);
                if (!j || j.readyState !== WebSocket.OPEN) return;
                const payload = buf.subarray(2);
                if (kind === TYPE_TEXT) j.send(payload.toString('utf8'));
                else if (kind === TYPE_BINARY && binaryBuffered(j) <= 512 * 1024) sendBin(j, payload);
            });

            const closeRoom = () => {
                if (rooms.get(code) !== room) return;
                rooms.delete(code);
                for (const j of room.joiners.values()) {
                    try { j.close(1001, 'Host closed room'); } catch (e) { /* gone */ }
                }
                room.joiners.clear();
            };
            ws.on('close', closeRoom);
            ws.on('error', closeRoom);
            return;
        }

        const joinMatch = /^\/join\/([A-Za-z0-9-]+)$/.exec(u.pathname);
        if (joinMatch) {
            const code = normalizeCode(joinMatch[1]);
            const room = code && rooms.get(code);
            if (!room || room.host.readyState !== WebSocket.OPEN) { ws.close(4404, 'Room not found'); return; }
            if (room.joiners.size >= MAX_JOINERS) { ws.close(4403, 'Room full'); return; }
            const cid = freeCid(room);
            if (!cid) { ws.close(4403, 'Room full'); return; }

            room.joiners.set(cid, ws);
            sendCtrl(room.host, { t: '_open', cid, query: u.search || '' });

            ws.on('message', (data, isBinary) => {
                if (room.host.readyState !== WebSocket.OPEN) return;
                if (isBinary && binaryBuffered(room.host) > 512 * 1024) return;
                const body = Buffer.isBuffer(data) ? data : Buffer.from(data);
                const out = Buffer.allocUnsafe(2 + body.length);
                out[0] = isBinary ? TYPE_BINARY : TYPE_TEXT;
                out[1] = cid;
                body.copy(out, 2);
                if (isBinary) sendBin(room.host, out);
                else room.host.send(out, { binary: true });
            });

            const dropJoiner = (codeArg, reason) => {
                if (room.joiners.get(cid) !== ws) return;
                room.joiners.delete(cid);
                sendCtrl(room.host, { t: '_close', cid, code: codeArg || 1006, reason: String(reason || '').slice(0, 120) });
            };
            ws.on('close', (c, r) => dropJoiner(c, r));
            ws.on('error', () => dropJoiner(1006, 'error'));
            return;
        }

        ws.close(1008, 'unknown path');
    });

    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port == null ? 8787 : port, '0.0.0.0', () => {
            const addr = server.address();
            resolve({
                port: addr.port,
                url: 'ws://127.0.0.1:' + addr.port,
                rooms,
                close: () => new Promise((res) => {
                    for (const ws of wss.clients) try { ws.terminate(); } catch (e) { /* ignore */ }
                    wss.close(() => server.close(res));
                }),
            });
        });
    });
}

module.exports = { startRelay, normalizeCode, ALPHABET, TYPE_TEXT, TYPE_BINARY };

if (require.main === module) {
    const port = Number(process.env.PORT || 8787);
    startRelay(port).then((r) => console.log('fh-coop relay listening on :' + r.port));
}
