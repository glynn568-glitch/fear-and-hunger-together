// Host-side relay client and join-target parser (6-char room code, LAN IP, or URL).
const EventEmitter = require('events');
const { WebSocket } = require('ws');
const { normalizeCode, TYPE_TEXT, TYPE_BINARY } = require('../relay/server');

function formatCode(code) {
    const c = normalizeCode(code);
    return c ? c.slice(0, 3) + '-' + c.slice(3) : '';
}

function relayAddress(relayUrl) {
    let u;
    try { u = new URL(String(relayUrl).trim()); } catch (e) { /* handled below */ }
    if (!u || !u.host || !/^(https?|wss?):$/.test(u.protocol)) throw new Error('Use an HTTP, HTTPS, WS or WSS relay address.');
    return u;
}

function wsOrigin(relayUrl) {
    const u = relayAddress(relayUrl);
    const proto = (u.protocol === 'https:' || u.protocol === 'wss:') ? 'wss:' : 'ws:';
    return proto + '//' + u.host + u.pathname.replace(/\/+$/, '');
}

function httpOrigin(relayUrl) {
    const u = relayAddress(relayUrl);
    const proto = (u.protocol === 'https:' || u.protocol === 'wss:') ? 'https:' : 'http:';
    return proto + '//' + u.host + u.pathname.replace(/\/+$/, '');
}

// Parses whatever the player pasted into "Join a friend":
//   - 6-char room code ("K7M-2P9" or "k7m2p9") -> { kind: 'code', code, wsOrigin, httpOrigin, display }
//   - LAN IP / host:port ("192.168.1.12" or "192.168.1.12:8420") -> { kind: 'url', origin, key, link }
//   - Full http(s) / ws(s) URL -> { kind: 'url', origin, key, link }
function parseTarget(input, relayUrl) {
    const raw = String(input || '').trim();
    if (!raw) throw new Error('Enter a room code or host link.');
    const code = normalizeCode(raw);
    if (code && !raw.includes('://') && !raw.includes('.')) {
        if (!relayUrl) throw new Error('Room codes need a relay address, or ask your friend for their full link.');
        return {
            kind: 'code',
            code,
            display: formatCode(code),
            wsOrigin: wsOrigin(relayUrl),
            httpOrigin: httpOrigin(relayUrl),
            link: formatCode(code),
        };
    }
    const normalized = /^https?:\/\//i.test(raw) ? raw : 'http://' + raw;
    const u = new URL(normalized);
    if (!/^https?:$/.test(u.protocol)) throw new Error('not a web link');
    if (!u.port && /^\d+\.\d+\.\d+\.\d+$/.test(u.hostname)) u.port = '8420';
    const key = u.searchParams.get('k') || '';
    return { kind: 'url', origin: u.origin, key, link: u.origin + '/' + (key ? '?k=' + key : '') };
}

class VirtualSocket extends EventEmitter {
    constructor(host, cid) {
        super();
        this._host = host;
        this._cid = cid;
        this.readyState = WebSocket.OPEN;
        this.isAlive = true;
    }

    get bufferedAmount() {
        return this._host.ws ? this._host.ws.bufferedAmount : 0;
    }

    get binaryBufferedAmount() {
        return this._host.binaryBufferedAmount;
    }

    send(data, opts) {
        if (this.readyState !== WebSocket.OPEN) return;
        const isBinary = !!(opts && opts.binary) || (typeof data !== 'string');
        if (isBinary && this._host.binaryBufferedAmount > 512 * 1024) return;
        const body = Buffer.isBuffer(data) ? data : (typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data));
        const out = Buffer.allocUnsafe(2 + body.length);
        out[0] = isBinary ? TYPE_BINARY : TYPE_TEXT;
        out[1] = this._cid;
        body.copy(out, 2);
        this._host._sendFramed(out, isBinary);
    }

    ping() {
        // The host->relay WebSocket stays alive with _ping/_pong; joiner sockets mirror open state.
        if (this.readyState === WebSocket.OPEN) this.emit('pong');
    }

    close(code, reason) {
        if (this.readyState !== WebSocket.OPEN) return;
        this.readyState = WebSocket.CLOSED;
        this._host.closeClient(this._cid, code, reason);
        this.emit('close', code || 1000, reason || '');
    }

    terminate() {
        this.close(1006, 'terminated');
    }

    _remoteClose(code, reason) {
        if (this.readyState === WebSocket.CLOSED) return;
        this.readyState = WebSocket.CLOSED;
        this.emit('close', code || 1006, reason || '');
    }
}

class RelayHost {
    constructor(relayUrl, onClient) {
        this.relayUrl = wsOrigin(relayUrl);
        this.onClient = onClient;
        this.ws = null;
        this.code = '';
        this.formatted = '';
        this.ready = false;
        this.clients = new Map(); // cid -> VirtualSocket
        this.onDrop = null;
        this._beat = null;
    }

    get binaryBufferedAmount() {
        return this.ws ? (this.ws._fhBinBytes || 0) : 0;
    }

    _sendFramed(out, isBinary) {
        const ws = this.ws;
        if (!ws || ws.readyState !== WebSocket.OPEN) return;
        if (!isBinary) { ws.send(out, { binary: true }); return; }
        if (!ws._fhBinBound) {
            ws._fhBinBound = true;
            ws.once('close', () => { ws._fhBinBytes = 0; });
        }
        const n = out.length;
        ws._fhBinBytes = (ws._fhBinBytes || 0) + n;
        let done = false;
        const finish = () => {
            if (done) return;
            done = true;
            ws._fhBinBytes = Math.max(0, (ws._fhBinBytes || 0) - n);
        };
        try { ws.send(out, { binary: true }, finish); } catch (e) { finish(); throw e; }
    }

    start() {
        if (this.ws && this.ws.readyState === WebSocket.OPEN && this.code) return Promise.resolve(this.formatted);
        return new Promise((resolve, reject) => {
            const ws = new WebSocket(this.relayUrl + '/host', { maxPayload: 32 * 1024 * 1024, handshakeTimeout: 10000 });
            this.ws = ws;
            let settled = false;
            const timer = setTimeout(() => {
                if (settled) return;
                settled = true;
                this.stop();
                reject(new Error('Relay did not answer within 10 seconds.'));
            }, 10000);
            this._cancel = () => {
                clearTimeout(timer);
                if (!settled) { settled = true; reject(new Error('Hosting stopped.')); }
            };

            ws.on('message', (data, isBinary) => {
                if (this.ws !== ws) return;
                if (!this.ready) {
                    let msg;
                    try { if (!isBinary) msg = JSON.parse(data); } catch (e) { /* invalid first frame */ }
                    const code = msg && msg.t === 'hosted' && typeof msg.code === 'string' && normalizeCode(msg.code);
                    if (!code) {
                        settled = true;
                        this.stop();
                        reject(new Error('The relay did not return a valid room code.'));
                        return;
                    }
                    this.code = code;
                    this.formatted = formatCode(code);
                    this.ready = true;
                    settled = true;
                    clearTimeout(timer);
                    resolve(this.formatted);
                    return;
                }
                if (!isBinary) {
                    let msg;
                    try { msg = JSON.parse(data); } catch (e) { return; }
                    if (!msg) return;
                    if (msg.t === '_pong') { this._lastPong = Date.now(); return; }
                    if (msg.t === '_open') {
                        const cid = Number(msg.cid);
                        const vs = new VirtualSocket(this, cid);
                        this.clients.set(cid, vs);
                        const req = { url: '/coop/ws' + (msg.query || ''), headers: { 'x-fh-join': '1' }, socket: { remoteAddress: 'relay' } };
                        this.onClient(vs, req);
                        return;
                    }
                    if (msg.t === '_close') {
                        const cid = Number(msg.cid);
                        const vs = this.clients.get(cid);
                        if (vs) {
                            this.clients.delete(cid);
                            vs._remoteClose(msg.code, msg.reason);
                        }
                    }
                    return;
                }
                const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
                if (buf.length < 2) return;
                const kind = buf[0];
                const cid = buf[1];
                const vs = this.clients.get(cid);
                if (!vs) return;
                const payload = buf.subarray(2);
                vs.emit('message', kind === TYPE_TEXT ? payload.toString('utf8') : payload, kind === TYPE_BINARY);
            });

            ws.on('open', () => {
                if (this.ws !== ws) return;
                this._lastPong = Date.now();
                this._beat = setInterval(() => {
                    if (Date.now() - this._lastPong > 45000) { dropped(new Error('relay ping timeout')); try { ws.terminate(); } catch (e) {} return; }
                    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t: '_ping', at: Date.now() }));
                }, 15000);
                if (this._beat.unref) this._beat.unref();
            });

            const dropped = (err) => {
                clearTimeout(timer);
                if (this.ws !== ws) return;
                if (this._beat) { clearInterval(this._beat); this._beat = null; }
                this._cancel = null;
                const wasReady = this.ready;
                this.ws = null;
                this.code = '';
                this.formatted = '';
                this.ready = false;
                for (const vs of this.clients.values()) vs._remoteClose(1006, 'relay closed');
                this.clients.clear();
                if (!settled) {
                    settled = true;
                    reject(new Error('Could not connect to the relay' + (err ? ': ' + err.message : '.')));
                } else if (wasReady && this.onDrop) {
                    this.onDrop();
                }
            };
            ws.on('error', dropped);
            ws.on('close', () => dropped(null));
        });
    }

    closeClient(cid, code, reason) {
        this.clients.delete(cid);
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
            this.ws.send(JSON.stringify({ t: '_close', cid, code, reason }));
        }
    }

    stop() {
        if (this._cancel) { this._cancel(); this._cancel = null; }
        const ws = this.ws;
        this.ws = null;
        this.code = '';
        this.formatted = '';
        this.ready = false;
        if (this._beat) { clearInterval(this._beat); this._beat = null; }
        for (const vs of this.clients.values()) vs._remoteClose(1000, 'stopped');
        this.clients.clear();
        if (ws) try { ws.close(); } catch (e) { /* gone */ }
    }
}

module.exports = { RelayHost, VirtualSocket, parseTarget, formatCode };
