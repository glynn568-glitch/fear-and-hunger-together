// Cloudflare Worker + Durable Object room-code relay for Fear & Hunger Together.
// Matches relay/server.js wire framing:
//   - /host      -> creates a 6-char room code, pairs host on its RoomDO
//   - /join/CODE -> forwards joiner WS straight to that RoomDO
//   - /probe/CODE -> checks whether a host is currently live for CODE
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const MAX_JOINERS = 6;
const TYPE_TEXT = 1;
const TYPE_BINARY = 2;

function normalizeCode(raw) {
    const clean = String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    return /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}$/.test(clean) ? clean : '';
}

function randomCode() {
    const bytes = new Uint8Array(6);
    crypto.getRandomValues(bytes);
    let code = '';
    for (let i = 0; i < 6; i++) code += ALPHABET[bytes[i] & 31];
    return code;
}

export default {
    async fetch(request, env) {
        const url = new URL(request.url);
        if (url.pathname === '/health') {
            return new Response(JSON.stringify({ ok: true }), { headers: { 'content-type': 'application/json' } });
        }
        if (url.pathname === '/host') {
            for (let i = 0; i < 8; i++) {
                const code = randomCode();
                const stub = env.ROOMS.get(env.ROOMS.idFromName(code));
                const check = await stub.fetch('https://do/probe');
                if (check.status === 404) {
                    const fwd = new URL(request.url);
                    fwd.searchParams.set('code', code);
                    return stub.fetch(new Request(fwd.toString(), request));
                }
            }
            return new Response('busy', { status: 503 });
        }
        const probe = /^\/probe\/([A-Za-z0-9-]+)$/.exec(url.pathname);
        if (probe) {
            const code = normalizeCode(probe[1]);
            if (!code) return new Response('{"ok":false}', { status: 404, headers: { 'content-type': 'application/json' } });
            return env.ROOMS.get(env.ROOMS.idFromName(code)).fetch('https://do/probe');
        }
        const join = /^\/join\/([A-Za-z0-9-]+)$/.exec(url.pathname);
        if (join) {
            const code = normalizeCode(join[1]);
            if (!code) return new Response('Room not found', { status: 404 });
            return env.ROOMS.get(env.ROOMS.idFromName(code)).fetch(request);
        }
        return new Response('fh-coop relay', { status: 200 });
    },
};

export class RoomDO {
    constructor() {
        this.host = null;
        this.code = '';
        this.joiners = new Map();
        this.nextCid = 1;
        this.encoder = new TextEncoder();
        this.decoder = new TextDecoder();
    }

    freeCid() {
        for (let i = 0; i < 254; i++) {
            const cid = this.nextCid;
            this.nextCid = this.nextCid >= 254 ? 1 : this.nextCid + 1;
            if (!this.joiners.has(cid)) return cid;
        }
        return 0;
    }

    async fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === '/probe') {
            const ok = !!(this.host && this.host.readyState === 1);
            return new Response(JSON.stringify({ ok, code: this.code }), { status: ok ? 200 : 404, headers: { 'content-type': 'application/json' } });
        }
        if (request.headers.get('Upgrade') !== 'websocket') return new Response('Expected WebSocket', { status: 426 });

        const pair = new WebSocketPair();
        const [client, server] = Object.values(pair);
        server.accept();

        if (url.pathname === '/host') {
            if (this.host) { try { server.close(1013, 'in use'); } catch (e) {} return new Response(null, { status: 101, webSocket: client }); }
            this.code = url.searchParams.get('code') || '';
            this.host = server;
            server.send(JSON.stringify({ t: 'hosted', code: this.code }));

            server.addEventListener('message', (ev) => {
                if (typeof ev.data === 'string') {
                    let msg;
                    try { msg = JSON.parse(ev.data); } catch (e) { return; }
                    if (msg.t === '_ping') { server.send(JSON.stringify({ t: '_pong', at: msg.at })); return; }
                    if (msg.t === '_close') {
                        const j = this.joiners.get(Number(msg.cid));
                        if (j) {
                            this.joiners.delete(Number(msg.cid));
                            const c = Number(msg.code);
                            const valid = (c === 1000 || (c >= 3000 && c <= 4999)) ? c : 1000;
                            try { j.close(valid, String(msg.reason || '').slice(0, 120)); } catch (e) {}
                        }
                    }
                    return;
                }
                const buf = new Uint8Array(ev.data);
                if (buf.length < 2) return;
                const kind = buf[0];
                const cid = buf[1];
                const j = this.joiners.get(cid);
                if (!j) return;
                const payload = buf.subarray(2);
                try {
                    if (kind === TYPE_TEXT) j.send(this.decoder.decode(payload));
                    else if (kind === TYPE_BINARY) j.send(payload);
                } catch (e) { /* closing */ }
            });

            const closeAll = () => {
                this.host = null;
                for (const j of this.joiners.values()) try { j.close(1001, 'Host closed room'); } catch (e) {}
                this.joiners.clear();
            };
            server.addEventListener('close', closeAll);
            server.addEventListener('error', closeAll);
            return new Response(null, { status: 101, webSocket: client });
        }

        if (!this.host) { server.close(4404, 'Room not found'); return new Response(null, { status: 101, webSocket: client }); }
        if (this.joiners.size >= MAX_JOINERS) { server.close(4403, 'Room full'); return new Response(null, { status: 101, webSocket: client }); }
        const cid = this.freeCid();
        if (!cid) { server.close(4403, 'Room full'); return new Response(null, { status: 101, webSocket: client }); }

        this.joiners.set(cid, server);
        this.host.send(JSON.stringify({ t: '_open', cid, query: url.search || '' }));

        server.addEventListener('message', (ev) => {
            if (!this.host) return;
            const isText = typeof ev.data === 'string';
            const body = isText ? this.encoder.encode(ev.data) : new Uint8Array(ev.data);
            const out = new Uint8Array(2 + body.length);
            out[0] = isText ? TYPE_TEXT : TYPE_BINARY;
            out[1] = cid;
            out.set(body, 2);
            try { this.host.send(out); } catch (e) {}
        });

        const drop = (code, reason) => {
            if (this.joiners.get(cid) !== server) return;
            this.joiners.delete(cid);
            if (this.host) try { this.host.send(JSON.stringify({ t: '_close', cid, code: code || 1006, reason: String(reason || '').slice(0, 120) })); } catch (e) {}
        };
        server.addEventListener('close', (e) => drop(e.code, e.reason));
        server.addEventListener('error', () => drop(1006, 'error'));
        return new Response(null, { status: 101, webSocket: client });
    }
}
