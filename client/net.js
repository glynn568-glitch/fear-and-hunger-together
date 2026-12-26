//=============================================================================
// fh-coop: connection to the relay, the list of other players, message bus.
//=============================================================================
var Coop = {
    id: 0,
    name: '',
    peers: new Map(), // id -> { id, name, mapId, x, y, state, hp, ... }
    connected: false,
    _handlers: {},
    _binaryHandlers: {},
    _ws: null,
    _retry: 0,
    log: [],
};

Coop.note = function (text) {
    Coop.log.push(text);
    if (Coop.log.length > 400) Coop.log.shift();
    // And into the host's log, so a session can be read back from the host's PC
    // afterwards. Kept while the line is down and sent once it is back.
    Coop._notesOut.push({ at: Date.now(), text: String(text) });
    if (Coop._notesOut.length > 200) Coop._notesOut.shift();
    console.log('[coop] ' + text);
};
Coop._notesOut = [];
setInterval(function () {
    const ws = Coop._ws;
    if (!Coop._notesOut.length || !ws || ws.readyState !== 1) return;
    const now = Date.now();
    // A note held back by a dropped line says when it was made. One still waiting to learn
    // why the line died (how long, which close) stays queued until the page can say.
    const batch = Coop._notesOut.splice(0, 50);
    const later = [];
    const lines = [];
    for (const n of batch) {
        if (n.hold) { later.push(n); continue; }
        lines.push((now - n.at > 5000 ? '[' + new Date(n.at).toTimeString().slice(0, 8) + '] ' : '') + n.text);
    }
    if (later.length) Coop._notesOut.unshift.apply(Coop._notesOut, later);
    if (!lines.length) return;
    Coop.send({ t: 'notes', lines });
}, 2000);

// Script errors go in the log too, for a bug report.
window.addEventListener('error', function (e) {
    Coop.note('script error: ' + e.message + (e.filename ? ' (' + String(e.filename).replace(/^.*\//, '') + ':' + e.lineno + ')' : ''));
});
window.addEventListener('unhandledrejection', function (e) {
    Coop.note('script error: ' + (e.reason && (e.reason.stack || e.reason.message) || e.reason));
});

Coop.on = function (type, fn) {
    (Coop._handlers[type] = Coop._handlers[type] || []).push(fn);
};

Coop.emit = function (type, msg) {
    const list = Coop._handlers[type];
    if (!list) return;
    for (const fn of list) {
        try { fn(msg); } catch (e) {
            console.error('[coop] handler for ' + type + ' failed', e);
            Coop.note('script error in the ' + type + ' handler: ' + (e && (e.stack || e.message) || e));
            // A join that broke halfway would leave this player playing alone without knowing.
            if (type === 'world' && Coop.toast) Coop.toast('Joining failed. Go back to the title and Continue again.', 20000);
        }
    }
};

Coop.send = function (msg) {
    const ws = Coop._ws;
    if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg));
};

// Message for one player only.
Coop.sendTo = function (id, kind, body) {
    Coop.send(Object.assign({}, body, { t: 'to', to: id, k: kind }));
};

// Binary payloads (battle frames) carry a two-byte header: kind, target id.
// The relay swaps the target for the sender before passing it on.
let binScratch = new Uint8Array(65536);
function binBuf(size) {
    if (binScratch.length < size) {
        let cap = binScratch.length;
        while (cap < size) cap *= 2;
        binScratch = new Uint8Array(cap);
    }
    return binScratch;
}
function asBytes(buffer) {
    return ArrayBuffer.isView(buffer)
        ? new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength)
        : new Uint8Array(buffer);
}

Coop.sendBinary = function (kind, targetId, buffer) {
    const ws = Coop._ws;
    if (!ws || ws.readyState !== 1) return false;
    if (ws.bufferedAmount > 262144) return false; // link is behind; drop this one
    const src = asBytes(buffer);
    const total = src.byteLength + 2;
    const out = binBuf(total);
    out[0] = kind;
    out[1] = targetId;
    out.set(src, 2);
    ws.send(out.subarray(0, total));
    return true;
};

// Multicast binary payload: [kind, count, id1..idN, ...buffer].
// The host's room fans it out server-side as [2, senderId, ...buffer].
Coop.sendBinaryMulti = function (kind, targetIds, buffer) {
    const ws = Coop._ws;
    if (!ws || ws.readyState !== 1 || !targetIds || !targetIds.length) return false;
    if (ws.bufferedAmount > 262144) return false;
    const n = Math.min(8, targetIds.length);
    const src = asBytes(buffer);
    const total = src.byteLength + 2 + n;
    const out = binBuf(total);
    out[0] = kind;
    out[1] = n;
    for (let i = 0; i < n; i++) out[2 + i] = targetIds[i];
    out.set(src, 2 + n);
    ws.send(out.subarray(0, total));
    return true;
};

Coop.onBinary = function (kind, fn) {
    Coop._binaryHandlers[kind] = fn;
};

Coop.others = function () {
    return Array.from(Coop.peers.values());
};

Coop.isAlone = function () {
    return Coop.peers.size === 0;
};

Coop.canEditRules = function () {
    return Coop.decides === true || (Coop.decides === null && !!Coop.mayDecide);
};

Coop.loadName = function () {
    let name = '';
    try { name = localStorage.getItem('fhcoop.name') || ''; } catch (e) { /* storage blocked */ }
    const fromUrl = new URLSearchParams(location.search).get('name');
    return (fromUrl || name || '').slice(0, 16);
};

function rememberName(name) {
    try { localStorage.setItem('fhcoop.name', name); } catch (e) { /* storage blocked */ }
}

Coop.setName = function (name) {
    Coop.name = String(name || '').replace(/[^\w \-']/g, '').trim().slice(0, 16);
    // The room ignores an empty name. Otherwise only remember an accepted
    // choice: Leave reconnects locally and would retry a refused name there.
    if (!Coop.name) rememberName('');
    Coop.send({ t: 'name', name: Coop.name, token: Coop.token(), called: Coop.called() });
};

// The lobby called this page in and its game is running as called (client/lobby.js): said with
// the name, so a line that dropped on the way in comes back to its call and its character.
Coop.called = function () {
    if (!Coop.lobby || !Coop.lobby.going) return false;
    // At the title, or on the way back to it, no game is running; leaving it, one is starting.
    const next = SceneManager._nextScene || SceneManager._scene;
    return !(next instanceof Scene_Title);
};

// Identifies this tab across reconnects, so it can reclaim its own name.
Coop.token = function () {
    try {
        let t = sessionStorage.getItem('fhcoop.token');
        if (!t) { t = Math.random().toString(36).slice(2) + Date.now().toString(36); sessionStorage.setItem('fhcoop.token', t); }
        return t;
    } catch (e) { return ''; }
};

Coop.connect = function () {
    const scheme = location.protocol === 'https:' ? 'wss://' : 'ws://';
    if (Coop.refused) return; // another build, or a dead link: retrying cannot help
    // Two lines from one tab push each other off for ever (same token), each retry starting the next round.
    if (Coop._ws && Coop._ws.readyState <= 1) return;
    const b = window.COOP_BUILD || {};
    const query = '?fp=' + encodeURIComponent(b.fp || '') + '&build=' + encodeURIComponent(b.build || '')
        + '&mod=' + encodeURIComponent(b.mod || '') + '&v=' + encodeURIComponent(b.version || '') + (b.stale ? '&stale=1' : '')
        // The name, so a host on another version can say who it turned away (server.js 'turned').
        + (Coop.loadName() ? '&name=' + encodeURIComponent(Coop.loadName()) : '');
    const ws = new WebSocket(scheme + location.host + '/coop/ws' + query);
    ws.binaryType = 'arraybuffer';
    Coop._ws = ws;
    ws.onopen = function () {
        if (Coop._ws !== ws) return;
        Coop._retry = 0;
        const drop = Coop._drop;
        Coop._drop = null;
        if (!drop || !drop.note) return;
        const at = Coop._notesOut.indexOf(drop.note);
        if (at >= 0) Coop._notesOut.splice(at, 1);
        const secs = ((Date.now() - drop.at) / 1000).toFixed(1);
        const text = 'lost the connection, retrying (closed ' + (drop.code || 0) + ', down ' + secs + 's, hostdown ' + (drop.hostdown ? 'yes' : 'no') + ')';
        drop.note.text = text;
        drop.note.hold = false;
        // Coop.log keeps the short line: a check reads it the moment the socket dies, before this runs.
        console.log('[coop] ' + text);
        // Sent once our name is in, so the host's log names the player and not "Player N".
        Coop._heldDrop = drop.note;
    };
    ws.onmessage = function (ev) {
        if (Coop._ws !== ws) return;
        if (typeof ev.data !== 'string') {
            if (ev.data.byteLength < 2) return;
            const head = new Uint8Array(ev.data, 0, 2);
            const fn = Coop._binaryHandlers[head[0]];
            if (fn) fn(head[1], new Uint8Array(ev.data, 2));
            return;
        }
        let msg;
        try { msg = JSON.parse(ev.data); } catch (e) { return; }
        Coop._receive(msg);
    };
    ws.onclose = function (ev) {
        if (Coop._ws !== ws) return;
        const was = Coop.connected;
        Coop.connected = false;
        if (was) {
            // The short line is what the page sees at once. The host's copy, sent on the way back, says why.
            Coop.note('lost the connection, retrying');
            const note = Coop._notesOut[Coop._notesOut.length - 1];
            if (note) note.hold = true;
            Coop._drop = { code: ev && ev.code || 0, at: Date.now(), hostdown: !!Coop._sawHostDown, note: note };
            for (const id of Array.from(Coop.peers.keys())) Coop._dropPeer(id);
            Coop.emit('offline', {});
        }
        const fast = !!Coop._fastReconnect;
        Coop._fastReconnect = false;
        Coop._sawHostDown = false;
        Coop._retry = fast ? 0 : Math.min(Coop._retry + 1, 6);
        if (fast) Coop.connect();
        else setTimeout(Coop.connect, 500 * Coop._retry);
    };
    ws.onerror = function () { if (Coop._ws !== ws) return; /* onclose follows */ };
};

Coop.reconnectNow = function () {
    Coop.refused = null;
    Coop._retry = 0;
    if (!Coop._ws || Coop._ws.readyState === 3) {
        Coop._fastReconnect = false;
        Coop.connect();
    } else {
        Coop._fastReconnect = true;
    }
};

Coop._dropPeer = function (id) {
    const peer = Coop.peers.get(id);
    if (!peer) return;
    Coop.peers.delete(id);
    Coop.emit('leave', peer);
};

Coop._receive = function (msg) {
    switch (msg.t) {
    case 'relay':
        // "Hide my IP address" turned on or off on the host: no direct connections
        // between browsers while it is on. Only the server says this.
        if (msg.from) break;
        Coop.relayOnly = !!msg.on;
        Coop.emit('relay', msg);
        break;
    case 'hello':
        Coop.relayOnly = !!msg.relayOnly;
        Coop.mcast = !!msg.mcast;
        // A host that takes the half-minute checkpoint gzipped (recover.js). Missing on an older host.
        Coop.parkGz = !!msg.parkGz;
        Coop.parkParts = !!msg.parkParts;
        // How far this page's clock sits from the host's. The hello is the host's room even for a
        // friend (their server only passes it on). Missing on an older host: beds stay on this clock (11/22).
        Coop.clockOffset = typeof msg.now === 'number' ? msg.now - Date.now() : 0;
        Coop.now = () => Date.now() + (Coop.clockOffset || 0);
        // Whose game sets the run is this line's nameok to say. Not the last line's: a page that
        // hosted its own room and then joined a friend's would still be taken for the host.
        Coop.decides = null;
        Coop.mayDecide = !!msg.mayDecide;
        Coop.helloRules = msg.rules || null;
        Coop.id = msg.id;
        Coop.connected = true;
        Coop.peers.clear();
        for (const p of msg.peers) {
            if (p.id === Coop.id) continue;
            const peer = Object.assign({ id: p.id, name: p.name }, p.last || { st: 'title', m: 0 });
            peer.id = p.id;
            peer.host = !!p.host;
            peer._moved = true;
            Coop.peers.set(p.id, peer);
        }
        if (!Coop.name) Coop.name = Coop.loadName();
        if (Coop.name) Coop.send({ t: 'name', name: Coop.name, token: Coop.token(), called: Coop.called() });
        if (Coop._heldDrop) { Coop._notesOut.push(Coop._heldDrop); Coop._heldDrop = null; }
        Coop.note('connected as player ' + Coop.id + ', ' + Coop.peers.size + ' other(s) here');
        Coop.emit('online', msg);
        break;
    case 'join':
        Coop.peers.set(msg.id, { id: msg.id, name: msg.name, m: 0, st: 'title', host: !!msg.host });
        Coop.note(msg.name + ' joined');
        Coop.emit('join', Coop.peers.get(msg.id));
        break;
    case 'leave':
        if (Coop.peers.has(msg.id)) Coop.note(Coop.peers.get(msg.id).name + ' left');
        Coop._dropPeer(msg.id);
        break;
    case 'name': {
        const peer = Coop.peers.get(msg.id);
        if (peer) peer.name = msg.name;
        break;
    }
    case 'nameok':
        if (msg.name === Coop.name) rememberName(msg.name);
        // Whose game sets the run. Kept here: the reply can arrive before the
        // later scripts have registered, and they must not miss it.
        Coop.decides = !!msg.decides;
        Coop.mayDecide = false;
        Coop.emit('nameok', msg);
        break;
    case 'lobby':
        // Kept for lobby.js, which loads late: the room says it once, and again only when it changes,
        // so one heard before that file is up left a slow PC out of the lobby (gate 11/14).
        Coop.lastLobby = msg;
        Coop.emit('lobby', msg);
        break;
    case 'nametaken':
        // Someone here already has it; this player has to pick another.
        if (Coop.name.toLowerCase() === String(msg.name).toLowerCase()) Coop.name = '';
        Coop.emit('nametaken', msg);
        break;
    case 'to':
        Coop.emit('to:' + msg.k, msg);
        break;
    case 'version': // the host is on another build of the game or of this mod
        Coop.refused = msg.game
            ? 'Your copy of Fear & Hunger is a different version from the host\'s (yours ' + msg.yours.build + ', theirs ' + msg.mine.build + '). Update both to the newest.'
            : 'Your co-op mod is not the same as the host\'s (yours ' + msg.yours.version + ', theirs ' + msg.mine.version + '). Use the same download.';
        Coop.note(Coop.refused);
        Coop.emit('refused', { text: Coop.refused });
        break;
    case 'joinfail':
        Coop.refused = String(msg.why || 'The host could not be joined.');
        Coop.emit('refused', { text: Coop.refused });
        break;
    case 'hostdown': // the joiner's own server: the host has gone silent
        Coop._sawHostDown = true;
        Coop.emit('hostdown', msg);
        break;
    case 'replaced': // this tab's token came back on another line; retrying would only push that one off (11/22)
        Coop.refused = 'This game is open in another tab or window.';
        Coop.emit('refused', { text: Coop.refused });
        break;
    case 'decides':
        Coop.mayDecide = false;
        Coop.emit('decides', msg);
        break;
    case 'appstate':
        Coop.lastAppState = msg.state;
        Coop.emit('appstate', msg);
        break;
    default:
        Coop.emit(msg.t, msg);
    }
};

// Synchronous request to the server; used where the engine expects an
// immediate answer (save files).
Coop.fetchSync = function (method, url, body) {
    const xhr = new XMLHttpRequest();
    xhr.open(method, url, false);
    if (body != null) xhr.setRequestHeader('Content-Type', 'text/plain');
    // Proves to the host that this tab is the player whose saves these are.
    xhr.setRequestHeader('x-fh-token', Coop.token());
    try { xhr.send(body == null ? null : body); } catch (e) { return { status: 0, text: '' }; }
    return { status: xhr.status, text: xhr.responseText };
};

Coop.connect();
