// One co-op session. The server is a relay plus the keeper of what must
// outlive a browser tab: the shared world state of the current run.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// JsonEx can save a top-level object by reference (in particular the
// player). Validate the envelope without running game code on the server.
function validCheckpoint(blob, runId) {
    if (typeof blob !== 'string' || typeof runId !== 'string' || !runId) return false;
    try {
        const c = JSON.parse(blob);
        return c.coop.runId === runId && c.map._mapId > 0 &&
            ['system', 'screen', 'timer', 'switches', 'variables', 'selfSwitches', 'actors', 'party', 'map', 'player']
                .every((k) => c[k] && (typeof c[k]['@'] === 'string' || Number.isInteger(c[k]['@r'])));
    } catch (e) { return false; }
}

// A checkpoint is a whole save (1.7 MB of JSON early on, more later). Sent as it is every half
// minute, it held up everything a far player sent behind it for seconds: their partner froze, then
// jumped (12/18, test/farfriend.js). Guests of a host that says parkGz send it gzipped in base64
// instead, a tenth of the size. Older guests still send the plain blob. A bounded inflate, so a
// small message cannot unpack into something huge.
const PARK_MAX = 24 * 1024 * 1024;
const PARK_PART = 12 * 1024;
// One unfinished gzip per live connection. A whole save or a new first
// piece supersedes it. Progress never touches the previous file on disk.
function parkPart(peer, msg) {
    const { n, part, more, gz } = msg;
    const pending = peer.parkUpload;
    peer.parkUpload = null;
    if (!Number.isInteger(n) || n <= 0 || n > 0x7fffffff || !Number.isSafeInteger(part) || part < 0 ||
        typeof more !== 'boolean' || typeof gz !== 'string' || !gz.length || gz.length > PARK_PART ||
        (more && (gz.length !== PARK_PART || gz.endsWith('='))) || part + gz.length > PARK_MAX ||
        gz.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(gz)) return null;
    if (part && (!pending || pending.n !== n || pending.gz.length !== part)) return null;
    const data = part ? pending.gz + gz : gz;
    if (!more) return data;
    peer.parkUpload = { n, gz: data };
    return '';
}

function parkBlob(msg) {
    if (typeof msg.blob === 'string') return Buffer.byteLength(msg.blob) > PARK_MAX ? null : msg.blob;
    if (typeof msg.gz !== 'string' || msg.gz.length > PARK_MAX) return null;
    try {
        return require('zlib').gunzipSync(Buffer.from(msg.gz, 'base64'), { maxOutputLength: PARK_MAX }).toString('utf8');
    } catch (e) { return null; }
}

// Synchronous: a send-home can close its page the instant we acknowledge.
function writeCheckpoint(file, parked) {
    const tmp = file + '.tmp';
    try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(tmp, JSON.stringify(parked), { flush: true });
        fs.renameSync(tmp, file);
    } catch (e) {
        try { fs.unlinkSync(tmp); } catch (_) { /* no staged file */ }
        throw e;
    }
}

const LAG = Number(process.env.FH_LAG || 0);
// FH_WRITES_TRACE=<file>|<kind><key> (e.g. out.ndjson|va88): one line per thing the room does with
// that one key, to check real runs against spec/writes/Writes.tla (Room.traceWrite). A floor switch
// (fs3451) is traced on every floor at once, against spec/floors/Floors.tla.
const WRITES_TRACE = (() => {
    const m = /^(.*)\|(sw|va|ss|el|fs)(.+)$/.exec(process.env.FH_WRITES_TRACE || '');
    return m && { file: m[1], kind: m[2], key: m[3] };
})();
const traced = (kind, key) => !!WRITES_TRACE && kind === WRITES_TRACE.kind
    && (kind === 'fs' ? String(key).split(',')[1] : String(key)) === WRITES_TRACE.key;
const HOST_WAIT = Number(process.env.FH_HOST_WAIT) || 120000; // how long someone in first waits for the host to start or continue
const TITLE_GHOST = Number(process.env.FH_TITLE_GHOST) || 10000; // ms a player in the run may say "title" before they are taken out of it
const LINE_TITLE = Number(process.env.FH_LINE_TITLE) || 15000; // ms someone called in may still say "title" before the call is dropped
const LINE_HOLD = Number(process.env.FH_LINE_HOLD) || 30000; // ms the call and the character of someone whose line dropped are kept for them
const CHARACTERS = [661, 662, 663, 664]; // the switch the opening sets for each protagonist (client/state.js STARTED_AS)
const CHARACTER_NAMES = { 661: 'Cahara', 662: "D'arce", 663: 'Enki', 664: 'Ragnvaldr' };
const RATE = Number(process.env.FH_RATE || 0);
const JITTER = Number(process.env.FH_JITTER || 0);
const METER_LOG_MS = Number(process.env.FH_METER_LOG_MS) || 60000; // how often a player's meter goes in the log
const NOTES_PER_MIN = 120; // a player's notes kept in the host's log, at most, each minute

// Track queued binary (video) bytes separately from text control/save traffic so a large
// world snapshot or checkpoint upload does not trigger the 512 KB video drop threshold.
function binaryBuffered(ws) {
    if (!ws) return 0;
    if (typeof ws.binaryBufferedAmount === 'number') return ws.binaryBufferedAmount;
    return ws._fhBinBytes || 0;
}
function sendSocket(ws, data, binary) {
    if (!ws || ws.readyState !== 1) return;
    if (!binary) { ws.send(data, { binary: false }); return; }
    if (typeof ws.binaryBufferedAmount === 'number') { ws.send(data, { binary: true }); return; }
    if (!ws._socket && ws.send.length < 3) { ws.send(data, { binary: true }); return; }
    if (!ws._fhBinBound && typeof ws.once === 'function') {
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
    try {
        ws.send(data, { binary: true }, finish);
    } catch (e) {
        finish();
        throw e;
    }
}
let ONCE = [];
try { ONCE = JSON.parse(fs.readFileSync(path.join(__dirname, 'client', 'census.json'), 'utf8')).once || []; } catch (e) { /* no census yet */ }

class Room {
    constructor(saveDir) {
        this.saveDir = saveDir;
        this.peers = new Map(); // id -> peer
        this.nextId = 1;
        this.freedAt = new Map(); // player id -> when its connection closed
        this.goneTabs = new Map(); // a dropped player's tab token -> { id, name, at }: the same tab back under another name
        this.decider = null; // the host person last told so (tellDecider)
        this.runId = '';
        this.world = { sw: {}, va: {}, ss: {}, el: {}, fs: {} };
        this.rules = { balance: true, loot: false, hexen: false }; // the host's run options (Balance changes, Instanced loot, Hexen anywhere), for everyone
        this.founded = false; // a run is in progress with at least one player in it
        this.entered = new Set(); // names that have been in the current run since it was founded
        this.baseStamp = 0; // the save the run was carried on from, if it was
        this.baseBy = '';
        this.owed = new Map(); // name -> fight results waiting for a player who dropped out, oldest first
        this.sentHome = new Map(); // partner name -> { at, fight: '' | 'owner' | 'guest' }: F8 sent it home (keepHome)
        this.chatSeen = new Map(); // ids of the last chat lines passed on, oldest first
        this.mapOwners = new Map(); // mapId -> peer id simulating that map's events
        this.dirty = false;
        this._recall = null; // partners sent home because the last person left: { names, runId }
        // The lobby (docs: spec/Lobby.tla). run: what the host chose for this night, until it is founded.
        // line: names called in by Start or Join and not in yet.
        // held: someone called whose line dropped, by name, until their page is back or LINE_HOLD is up.
        this.lobby = { run: null, line: new Set(), held: new Map() };
        this.trace('Init', null);
        this.relayOnly = process.env.FH_RELAY !== '0'; // private hosting (the default): no direct browser-to-browser video
        setInterval(() => this.persist(), 5000).unref();
        // A machine that went to sleep or lost its network never says
        // goodbye; one that misses a ping is dropped so the rest move on.
        setInterval(() => {
            for (const peer of this.peers.values()) {
                if (peer.ws.isAlive === false) { peer.ws.terminate(); this.drop(peer, 'no answer to a ping'); continue; }
                peer.ws.isAlive = false;
                try { peer.ws.ping(); } catch (e) { /* closing */ }
            }
        }, 15000).unref();
    }

    runDir(runId) {
        return path.join(this.saveDir, 'runs', String(runId).replace(/[^\w-]/g, ''));
    }

    persist() {
        if (!this.dirty || !this.runId) return;
        const dir = this.runDir(this.runId);
        const file = path.join(dir, 'world.json');
        // A throw here used to kill the process: nothing handles uncaughtException (11/22).
        // Left dirty, so the next pass tries again.
        try {
            fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(file + '.tmp', JSON.stringify(this.world));
            fs.renameSync(file + '.tmp', file);
            this.dirty = false;
        } catch (e) { console.error('could not save the world: ' + (e && e.message)); }
    }

    readWorld(runId, stamp) {
        const dir = this.runDir(runId);
        // A save from a bed reads that bed's world only: the live world.json
        // may be from a later night, or from when this PC last hosted it.
        for (const name of stamp ? [`world@${Number(stamp)}.json`] : ['world.json']) {
            try { return JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')); } catch (e) { /* try next */ }
        }
        return null;
    }

    // host: the connection is the host's own browser (this PC, not the tunnel).
    accept(ws, host) {
        const id = this.freshId();
        if (!id) { console.log('turned away a connection: no free player number'); ws.close(1013, 'full'); return; }
        const peer = { ws, id, name: 'Player ' + id, mapId: 0, live: false, canOwn: false, host: !!host, at: Date.now(), heard: 0 };
        this.peers.set(id, peer);
        console.log('player ' + id + ' connected' + (host ? ' (this PC)' : ''));
        // now is this machine's clock. A friend receives this same hello through their own server,
        // and a bed is numbered from it, so a page whose clock is wrong still sorts (11/22).
        this.send(peer, { t: 'hello', id, peers: this.roster(), relayOnly: this.relayOnly, rules: this.rules, now: Date.now(), mayDecide: !!(peer.host && !this.hostPerson()), mcast: true, parkGz: true, parkParts: true });
        this.broadcast({ t: 'join', id, name: peer.name, host: peer.host }, id);
        ws.on('message', (raw, isBinary) => {
            peer.heard = Date.now();
            if (isBinary) { this.onBinary(peer, raw); return; }
            let msg;
            try { msg = JSON.parse(raw); } catch (e) { return; }
            if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;
            try { this.onMessage(peer, msg); } catch (e) {
                console.error('bad message from player ' + peer.id, e.message);
                // An ask that throws never answered, and the page stayed "entering" alone (11/22).
                if (msg.t === 'world?') this.send(peer, { t: 'worldfail', why: String(e && e.message || 'failed').slice(0, 180) });
            }
            this.tellDecider();
        });
        ws.isAlive = true;
        ws.on('pong', () => { ws.isAlive = true; });
        ws.on('close', (code) => this.drop(peer, 'closed ' + code));
        ws.on('error', (e) => this.drop(peer, 'error ' + (e && e.message)));
    }

    // Ids travel in one byte (1-250). A free one not used for ten minutes is
    // preferred; failing that, the one freed longest ago.
    freshId() {
        let id = 0, oldest = Infinity;
        for (let i = 0; i < 250; i++) {
            if (this.nextId > 250) this.nextId = 1;
            const n = this.nextId++;
            if (this.peers.has(n)) continue;
            const freed = this.freedAt.get(n) || 0;
            if (Date.now() - freed > 600000) return n;
            if (freed < oldest) { oldest = freed; id = n; }
        }
        return id;
    }

    // A dropped player's tab is back under another name: what was theirs under the old id and name is this one's.
    tellWas(peer, was) {
        if (was.name.toLowerCase() === peer.name.toLowerCase()) return; // the same name: everyone matches it already
        this.broadcast({ t: 'was', id: peer.id, was: was.id, name: peer.name });
    }

    // Whether the tab holding this token is the player of this name, here now.
    ownsName(name, token) {
        const want = String(name || '').trim().toLowerCase();
        if (!token || !want) return false;
        for (const p of this.peers.values()) if (p.named && p.token === String(token) && p.name.toLowerCase() === want) return true;
        return false;
    }

    // The person hosting (their own browser on this PC), not an AI partner run from here.
    hostPerson() {
        return [...this.peers.values()].find((p) => p.host && p.named && !p.deadWait && !this.isBot(p)) || null;
    }

    canSetRules(peer) {
        const host = this.hostPerson();
        return peer === host || (!!peer.host && !this.isBot(peer) && !host);
    }

    // nameok says whose word the run's options are; this says it again when that moves. Only two people on
    // the host's PC can move it: the first leaves (or waits dead), and the other's Options show the run's.
    tellDecider() {
        const now = this.hostPerson(), was = this.decider;
        if (now === was) return;
        this.decider = now;
        if (was && this.peers.get(was.id) === was) this.send(was, { t: 'decides', on: false });
        if (now) this.send(now, { t: 'decides', on: true });
        // Another tab on the host's PC still unnamed was told it might decide (hello's mayDecide): no more.
        if (now) for (const p of this.peers.values()) if (p.host && !p.named && p !== now) this.send(p, { t: 'decides', on: false });
        // An older local tab can close *after* its successor has loaded.
        // There will be no second world? to trigger the pending recall.
        if (now && now.live && this._recall) this.maybeRecall();
    }

    // The host's word on the run options: only the ones that exist, only on or off. True if one moved.
    takeRules(rules) {
        if (!rules || typeof rules !== 'object') return false;
        let moved = false;
        for (const name in this.rules) {
            if (typeof rules[name] !== 'boolean' || rules[name] === this.rules[name]) continue;
            this.rules[name] = rules[name];
            moved = true;
        }
        if (moved) this.dirty = true;
        return moved;
    }

    // An AI partner: one this server started, or any that says so itself.
    isBot(peer) {
        if (peer.last && peer.last.bot) return true;
        return !!(this.partners && peer.named && this.partners.allNames().some((n) => n.toLowerCase() === peer.name.toLowerCase()));
    }

    // The run being played, for someone at the title deciding what to load.
    runNow() {
        return this.founded && this.baseStamp ? { runId: this.runId, stamp: this.baseStamp, by: this.baseBy } : null;
    }

    // Which save a run was last carried on from is kept beside its world, so
    // a dropped line or a restarted server does not forget it.
    readBase(runId) {
        try { return JSON.parse(fs.readFileSync(path.join(this.runDir(runId), 'base.json'), 'utf8')); } catch (e) { return null; }
    }

    writeBase() {
        try {
            fs.mkdirSync(this.runDir(this.runId), { recursive: true });
            fs.writeFileSync(path.join(this.runDir(this.runId), 'base.json'), JSON.stringify({ stamp: this.baseStamp, by: this.baseBy }));
        } catch (e) { /* the next save writes it */ }
    }

    // What someone at the title is told about the run being played: nothing,
    // if they have already been in it (their saves are from its past).
    runFor(peer) {
        return peer.named && this.entered.has(peer.name.toLowerCase()) ? null : this.runNow();
    }

    // The last time a run was saved, by anyone.
    latestStamp(runId) {
        let latest = 0;
        try {
            for (const file of fs.readdirSync(this.runDir(runId))) {
                const m = /^world@(\d+)\.json$/.exec(file);
                if (m) latest = Math.max(latest, Number(m[1]));
            }
        } catch (e) { /* never saved */ }
        return latest;
    }

    roster() {
        return [...this.peers.values()].map((p) => ({ id: p.id, name: p.name, mapId: p.mapId, last: p.last || null, host: p.host }));
    }

    // Everything leaves through here. FH_LAG (ms) holds each message back by
    // that long, give or take a third, in order: a slow link for the tests.
    // FH_RATE (bytes a second) narrows it: each message also waits for the ones
    // ahead of it, while the socket's own buffer stays empty, as behind a tunnel.
    // FH_JITTER (ms) adds up to that much more to each message, still in order:
    // a line that is now and then late, as on Wi-Fi.
    deliver(peer, data, binary) {
        const ws = peer.ws;
        if (!LAG && !RATE && !JITTER) { sendSocket(ws, data, !!binary); return; }
        let start = Date.now();
        if (RATE) start = peer.wire = Math.max(peer.wire || 0, start) + data.length / RATE * 1000;
        const due = Math.max(start + LAG * (0.67 + Math.random() * 0.66) + Math.random() * JITTER, (peer.lastDue || 0) + 1);
        peer.lastDue = due;
        // One queue per player, let out in order: separate timers can fire out of
        // order, and a real line (one TCP stream) never reorders.
        const q = peer.lagQ || (peer.lagQ = []);
        q.push({ data, binary, due });
        if (q.length === 1) this.drainLag(peer);
    }

    drainLag(peer) {
        const q = peer.lagQ;
        while (q.length && q[0].due <= Date.now()) {
            const m = q.shift();
            sendSocket(peer.ws, m.data, !!m.binary);
        }
        if (q.length) setTimeout(() => this.drainLag(peer), Math.max(1, q[0].due - Date.now()));
    }

    send(peer, msg) {
        this.deliver(peer, JSON.stringify(msg), false);
    }

    broadcast(msg, exceptId) {
        const raw = JSON.stringify(msg);
        for (const p of this.peers.values()) {
            if (p.id !== exceptId) this.deliver(p, raw, false);
        }
    }

    onBinary(peer, raw) {
        if (raw.length < 2) return;
        if (raw[0] === 3) {
            const count = raw[1];
            if (raw.length < 4 || count < 1 || count > 8 || raw.length <= 2 + count) return;
            const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
            const payload = buf.subarray(2 + count);
            const out = Buffer.allocUnsafe(2 + payload.length);
            out[0] = 2;
            out[1] = peer.id;
            payload.copy(out, 2);
            const seen = new Set();
            for (let i = 0; i < count; i++) {
                const tid = buf[2 + i];
                if (tid === peer.id || seen.has(tid)) continue;
                seen.add(tid);
                const target = this.peers.get(tid);
                if (!target || target.ws.readyState !== 1) continue;
                if (binaryBuffered(target.ws) > 512000) continue; // receiver is behind; drop video before bloating control traffic
                this.deliver(target, out, true);
            }
            return;
        }
        const target = this.peers.get(raw[1]);
        if (!target || target.ws.readyState !== 1) return;
        if (binaryBuffered(target.ws) > 512000) return; // receiver is behind; drop video before bloating control traffic
        raw[1] = peer.id;
        this.deliver(target, raw, true);
    }

    // A pick from the partner panel, as tools/brain.js takes it. A key left
    // empty means the one kept for that service (tools/brain.js keyFor).
    mindPick(msg) {
        const custom = msg.brain === 'openai-url';
        return { brain: custom ? 'openai' : String(msg.brain || ''), model: String(msg.model || '').trim().slice(0, 120),
            url: custom ? String(msg.url || '').trim().slice(0, 300) : '', key: String(msg.key || '').trim() };
    }

    // Character switches already published (who plays the knight, and so on).
    takenInitials() {
        const s = new Set();
        for (const p of this.peers.values()) if (Array.isArray(p.ini)) for (const id of p.ini) s.add(id);
        return s;
    }

    parkFile(name) {
        return path.join(this.saveDir, 'parked', String(name).toLowerCase().replace(/[^a-z0-9 _'-]/g, '') + '.json');
    }

    markParked(name, droppedAs) {
        try {
            const file = this.parkFile(name);
            const parked = JSON.parse(fs.readFileSync(file, 'utf8'));
            parked.droppedAs = droppedAs;
            writeCheckpoint(file, parked);
        } catch (e) { /* nothing parked */ }
    }

    deliverOwed(peer) {
        const key = peer.name.toLowerCase();
        const list = this.owed.get(key);
        if (!list) return;
        this.owed.delete(key);
        for (const owed of list) if (Date.now() - owed.at < 30 * 60 * 1000) this.send(peer, { t: 'owed', fight: owed.fight, actors: owed.actors, inv: owed.inv });
    }

    unpark(name) {
        // unlinkSync, not rmSync: Node 24's rmSync does nothing at all in a folder whose name is not plain ASCII (José, Иван).
        try { fs.unlinkSync(this.parkFile(name)); } catch (e) { /* nothing parked */ }
    }

    // A partner F8 sends home keeps its body for the rest of that run, alive or dead (his calls, 11/20), apart
    // from the parks of people: a person who takes its name later is not offered it.
    homeFile(name) {
        return path.join(this.saveDir, 'parked', 'home', path.basename(this.parkFile(name)));
    }

    keepHome(name) {
        const sent = this.sentHome.get(name.toLowerCase());
        this.sentHome.delete(name.toLowerCase());
        try {
            const parked = JSON.parse(fs.readFileSync(this.parkFile(name), 'utf8'));
            // Parked before a fight it was sent home from: no walking that fight back (recover.js's rule
            // for a drop). A park made after the press (the fight ended in time) is as it stands, and a death
            // stays a death.
            if (sent && sent.fight && parked.at < sent.at && parked.droppedAs !== 'dead') parked.droppedAs = sent.fight;
            writeCheckpoint(this.homeFile(name), parked);
            this.unpark(name);
        } catch (e) { /* nothing parked: sent home mid-fight before its first park */ }
    }

    // Good for twenty minutes: long enough to restart a browser, too short to be a save. A partner's
    // body kept from F8 has no clock: it is good for its run, and another run turns it away at the
    // door ('world?', worldbusy), after which the partner comes in as someone new.
    readParked(name, partner) {
        if (partner) {
            try { return Object.assign(JSON.parse(fs.readFileSync(this.homeFile(name), 'utf8')), { home: true }); } catch (e) { /* none kept */ }
        }
        try {
            const parked = JSON.parse(fs.readFileSync(this.parkFile(name), 'utf8'));
            if (Date.now() - parked.at > 20 * 60 * 1000) { this.unpark(name); return null; }
            return parked;
        } catch (e) { return null; }
    }

    resumeFor(peer) {
        if (!peer.named || peer.live) return null;
        const bot = this.isBot(peer);
        const parked = this.readParked(peer.name, bot);
        if (!parked || !validCheckpoint(parked.blob, parked.runId)) return null;
        // A checkpoint from a different run stays behind so neither a bot nor a
        // human brings an old-run body into a fresh run through Resume.
        if (this.founded && parked.runId && parked.runId !== this.runId) return null;
        return parked;
    }

    //--- the lobby ---------------------------------------------------------------
    // Two or more people at the title: the host says what this night is, the others say ready,
    // and the host's Start calls everyone in at once. Only the host's game founds the run
    // ('world?' below); an AI partner comes in after the people. The rules are spec/Lobby.tla's.

    // The people here: named, and not an AI partner.
    people() {
        return [...this.peers.values()].filter((p) => p.named && !this.isBot(p));
    }

    // At the title screen itself. Presence says "title" for anyone not in the shared world;
    // "up" with it means a game is running on that page (the opening, a save loading).
    atTitle(peer) {
        return !peer.live && (!peer.last || (peer.last.st === 'title' && !peer.last.up));
    }

    inLine(peer) {
        return this.lobby.line.has(peer.name.toLowerCase());
    }

    // The run someone at the title would come into: the host's choice, or the one under way (its id
    // either way, so their page tells its saves of this run from those of other runs).
    lobbyRun(peer) {
        if (!this.founded) return this.lobby.run;
        const run = this.runFor(peer);
        return run ? { kind: 'save', runId: run.runId, stamp: run.stamp } : { kind: 'new', runId: this.runId };
    }

    // What someone would come in as: the character they picked, else the save they would load (their
    // own of this run, or one of another run they chose to bring: his ruling 11/21, no save is blocked).
    lobbyChar(peer) {
        const lob = peer.lob || {};
        return lob.pick || lob.has || 0;
    }

    // A Ready or Join sent with the pick it follows stands only if the room took that pick: one
    // it dropped (someone took that character first) would otherwise go in as the earlier one (Grok 11/14).
    asPicked(lob, msg) {
        return msg.pick === undefined || (CHARACTERS.indexOf(msg.pick) >= 0 ? msg.pick : 0) === (lob.pick || 0);
    }

    // Characters taken in the run: whoever is in it, and whoever has been called.
    lobbyBusy() {
        const out = new Set();
        for (const p of this.peers.values()) {
            if (p.live && Array.isArray(p.ini)) for (const id of p.ini) out.add(id);
            else if (p.named && this.inLine(p)) out.add(this.lobbyChar(p));
        }
        for (const hold of this.lobby.held.values()) out.add(hold.char);
        out.delete(0);
        return out;
    }

    // The night is to be chosen again. Whoever was called has a game already starting: it may not
    // found a run on its way back to the title ('world?', calledOff).
    lobbyReset() {
        for (const p of this.peers.values()) if (p.named && this.inLine(p)) p.calledOff = true;
        this.lobby.run = null;
        this.lobby.line.clear();
        for (const hold of this.lobby.held.values()) clearTimeout(hold.timer);
        this.lobby.held.clear();
        for (const p of this.peers.values()) if (p.lob) { p.lob.ready = false; p.lob.pick = 0; p.lob.has = 0; }
    }

    // Everyone is told the whole of it whenever any of it changes.
    lobbyTell() {
        const host = this.hostPerson();
        const people = this.people();
        const on = people.length >= 2 && (this.founded || !!host);
        const rows = {};
        for (const p of people) {
            const lob = p.lob || {};
            rows[p.id] = { ready: !!lob.ready, pick: lob.pick || 0, has: lob.has || 0, away: !!lob.away };
        }
        const line = [...this.peers.values()].filter((p) => p.named && this.inLine(p)).map((p) => p.id);
        const held = [...this.lobby.held.values()].map((hold) => hold.char);
        for (const p of this.peers.values()) {
            if (!p.named) continue;
            const msg = JSON.stringify({ t: 'lobby', on, run: this.lobbyRun(p), host: host ? host.id : 0, founded: this.founded, line, held, rows });
            if (msg === p.lobbySent) continue;
            p.lobbySent = msg;
            this.deliver(p, msg, false);
        }
    }

    // Who has a character here: someone at the title who would come in as it, someone in the run, or a held call.
    whoHas(char, except) {
        for (const p of this.peers.values()) {
            if (p === except || !p.named) continue;
            if (p.live && Array.isArray(p.ini) && p.ini.indexOf(char) >= 0) return p.name;
            if (!p.live && this.lobbyChar(p) === char) return p.name;
        }
        for (const hold of this.lobby.held.values()) if (hold.char === char) return hold.name;
        return 'someone';
    }

    // A person's word in the lobby. Each case is one action of the spec, with its guards. A word the
    // room does not take is answered with the reason (lobbyno), and the host's log keeps it: refusals
    // nobody saw were both of 11/21's "nothing works" moments.
    lobbySay(peer, msg) {
        if (!peer.named || this.isBot(peer)) return;
        const host = this.hostPerson();
        const lob = peer.lob || (peer.lob = {});
        const character = (v) => (CHARACTERS.indexOf(v) >= 0 ? v : 0);
        const others = this.people().filter((p) => p !== peer);
        const no = (why) => {
            console.log('lobby: ' + peer.name + "'s " + msg.do + ' refused: ' + why);
            this.send(peer, { t: 'lobbyno', do: msg.do, why });
        };
        const taken = (char) => (CHARACTER_NAMES[char] || 'That character') + ' is taken by ' + this.whoHas(char, peer) + '.';
        const notAtTitle = 'Your game is still running. Try again once you are back at the title.';
        const onTheWay = 'Someone is already on the way in. Wait until they are in.';
        let called = [];
        switch (msg.do) {
        case 'run': { // ChooseRun: the host says what this night is, and nobody stays ready
            if (peer !== host) { no('Only the host chooses the run.'); break; }
            if (this.founded) { no('A run is already under way.'); break; }
            if (this.lobby.line.size) { no(onTheWay); break; }
            if (!this.atTitle(peer)) { no(notAtTitle); break; }
            this.lobbyReset();
            const run = msg.run || {};
            if (run.kind === 'new' && character(msg.pick)) {
                this.lobby.run = { kind: 'new' };
                lob.pick = character(msg.pick);
            } else if (run.kind === 'save' && character(msg.has)) {
                this.lobby.run = { kind: 'save', runId: String(run.runId || '').replace(/[^\w-]/g, '').slice(0, 40), stamp: Number(run.stamp) || 0, map: run.map | 0 };
                lob.has = character(msg.has);
            }
            this.trace('ChooseRun', peer, { run: this.lobby.run ? this.lobby.run.kind : 'none', c: lob.pick || lob.has || 0 });
            break;
        }
        case 'has': { // which character this person's own save is (their page works it out: no answer)
            const has = character(msg.has);
            if (has === (lob.has || 0) || peer.live || this.inLine(peer)) break;
            // Carrying a save on, the host is who the save they chose is ('run' said it).
            if (peer === host && !this.founded && this.lobby.run && this.lobby.run.kind === 'save') break;
            // What they would load just changed: ready was for the other one.
            if (!lob.pick) lob.ready = false;
            lob.has = has;
            this.trace('Has', peer, { c: has });
            break;
        }
        case 'pick': { // Pick: a character nobody else here has, and nobody in the run
            const run = this.lobbyRun(peer);
            if (!run) { no('The host has not chosen the run yet.'); break; }
            if (!this.atTitle(peer)) { no(notAtTitle); break; }
            if (this.inLine(peer)) { no('You are already on your way in.'); break; }
            if (lob.ready) { no('You have chosen already. Choose again once the room has caught up.'); break; }
            if (peer === host && run.kind !== 'new') { no('You are carrying your save on, so you come in as who it is.'); break; }
            const want = character(msg.pick);
            if (!want && peer === host) { no('Choose a character.'); break; }
            if (want && (others.some((p) => this.lobbyChar(p) === want) || this.lobbyBusy().has(want))) { no(taken(want)); break; }
            lob.pick = want;
            this.trace('Pick', peer, { c: want });
            break;
        }
        case 'ready': { // Ready, Unready
            if (peer === host) break;
            if (!msg.on) {
                if (!lob.ready || this.inLine(peer)) break;
                if (!this.atTitle(peer)) { no(notAtTitle); break; }
                lob.ready = false;
                this.trace('Unready', peer);
                break;
            }
            if (lob.ready) break;
            // The pick this follows was refused and said why; this one goes with it.
            if (!this.asPicked(lob, msg)) break;
            if (lob.away) { no('You were away. Press any key and try again.'); break; }
            if (this.founded) { no('The run is already under way: join it instead.'); break; }
            if (this.lobby.line.size) { no(onTheWay); break; }
            if (!this.lobby.run) { no('The host has not chosen the run yet.'); break; }
            if (!this.atTitle(peer)) { no(notAtTitle); break; }
            const mine = this.lobbyChar(peer);
            if (!mine) { no('Choose who you come in as first.'); break; }
            // Theirs alone: not the host's, and not anyone's who is already ready.
            if (others.some((p) => (p === host || (p.lob && p.lob.ready)) && this.lobbyChar(p) === mine)) { no(taken(mine)); break; }
            lob.ready = true;
            this.trace('Ready', peer);
            break;
        }
        case 'away': // GoAway, Back: five minutes without a key at the title (the page says it: no answer)
            if (!msg.on) { if (lob.away) { lob.away = false; this.trace('Back', peer); } break; }
            if (peer === host || lob.away || lob.ready || !this.atTitle(peer)) break;
            lob.away = true;
            this.trace('GoAway', peer);
            break;
        case 'start': { // Start: only with every person here, at the title and not away, ready
            if (peer !== host) { no('Only the host starts the run.'); break; }
            if (this.founded) { no('The run is already under way.'); break; }
            if (this.lobby.line.size) { no(onTheWay); break; }
            if (!this.lobby.run) { no('Choose the run first.'); break; }
            if (!this.atTitle(peer)) { no(notAtTitle); break; }
            if (!this.lobbyChar(peer)) { no('Choose who you come in as first.'); break; }
            const waiting = others.filter((p) => this.atTitle(p) && !(p.lob && p.lob.away) && !(p.lob && p.lob.ready));
            if (waiting.length) { no('Waiting on ' + waiting.map((p) => p.name).join(' and ') + ' to choose who they come in as.'); break; }
            called = [peer].concat(others.filter((p) => p.lob && p.lob.ready));
            for (const p of called) this.lobby.line.add(p.name.toLowerCase());
            this.trace('Start', peer);
            break;
        }
        case 'join': { // Join: into a run under way
            if (this.inLine(peer)) break;
            // The pick this follows was refused and said why; this one goes with it.
            if (!this.asPicked(lob, msg)) break;
            if (!this.founded) { no('The run has not started yet.'); break; }
            if (!this.atTitle(peer)) { no(notAtTitle); break; }
            if (lob.away) { no('You were away. Press any key and try again.'); break; }
            const mine = this.lobbyChar(peer);
            if (!mine) { no('Choose who you come in as first.'); break; }
            if (this.lobbyBusy().has(mine)) { no(taken(mine)); break; }
            this.lobby.line.add(peer.name.toLowerCase());
            this.trace('Join', peer);
            called.push(peer);
            break;
        }
        case 'claim': { // Atomic Pick + Ready (or Join if founded)
            const run = this.lobbyRun(peer);
            if (!run) { no('The host has not chosen the run yet.'); break; }
            if (!this.atTitle(peer)) { no(notAtTitle); break; }
            if (this.inLine(peer)) { no('You are already on your way in.'); break; }
            if (lob.away) { no('You were away. Press any key and try again.'); break; }
            if (peer !== host && lob.ready) { no('Unready first.'); break; }
            const wantPick = character(msg.pick);
            const wantHas = character(msg.has);
            const want = wantPick || wantHas;
            if (!want) { no('Choose a character.'); break; }
            if (peer === host && !this.founded && (run.kind !== 'new' || !wantPick)) { no('You are carrying your save on, so you come in as who it is.'); break; }
            if (msg.join || this.founded) {
                if (!this.founded) { no('The run has not started yet.'); break; }
                if (this.lobbyBusy().has(want)) { no(taken(want)); break; }
                lob.pick = wantPick;
                if (!wantPick) lob.has = wantHas;
                lob.ready = false;
                this.lobby.line.add(peer.name.toLowerCase());
                this.trace('ClaimJoin', peer, { p: wantPick, h: wantPick ? 0 : wantHas });
                called.push(peer);
                break;
            }
            if (this.lobby.line.size) { no(onTheWay); break; }
            if (others.some((p) => (p === host || (p.lob && p.lob.ready)) && this.lobbyChar(p) === want) || this.lobbyBusy().has(want)) {
                no(taken(want));
                break;
            }
            lob.pick = wantPick;
            if (!wantPick) lob.has = wantHas;
            lob.ready = peer !== host;
            this.trace('Claim', peer, { p: wantPick, h: wantPick ? 0 : wantHas });
            break;
        }
        case 'leave': // called, and not coming after all (their save is gone): as if their line had dropped
            if (!this.inLine(peer) || peer.live) break;
            this.lobbyGone(peer, true);
            break;
        default:
        }
        this.lobbyTell();
        for (const p of called) {
            this.trace('BeginLoad', p);
            this.send(p, { t: 'go', pick: p.lob.pick || 0, has: p.lob.pick ? 0 : p.lob.has || 0 });
        }
    }

    // Someone called in is gone (a dropped line, or back at the title without loading). The host
    // gone before the run exists calls the start off and clears the lobby: the run is theirs to choose.
    lobbyGone(peer, here) {
        if (!peer.named) return;
        const wasHost = !!peer.host && !this.isBot(peer) && (here ? peer === this.hostPerson() : !this.hostPerson());
        const who = peer.name.toLowerCase();
        const cancel = wasHost && !this.founded;
        // A dropped line is not a change of mind: the page may be playing on through its opening.
        // The call and the character stay theirs until it is back ('name', called) or LINE_HOLD is up.
        if (!here && !cancel && this.lobby.line.has(who)) {
            const lob = peer.lob || {};
            const timer = setTimeout(() => { this.holdEnds(who); this.lobbyTell(); }, LINE_HOLD);
            if (timer.unref) timer.unref();
            this.lobby.held.set(who, { name: peer.name, token: peer.token, char: this.lobbyChar(peer), pick: lob.pick || 0, has: lob.has || 0, timer });
        } else this.lobby.line.delete(who);
        if (peer.lob) { peer.lob.ready = false; peer.lob.away = false; }
        if (cancel) this.lobbyReset();
        this.trace(here ? 'GiveUp' : 'Drop', peer);
    }

    // Nobody came back for a held call (or whoever did is not that game): it is dropped.
    holdEnds(who) {
        const hold = this.lobby.held.get(who);
        if (!hold) return;
        clearTimeout(hold.timer);
        this.lobby.held.delete(who);
        this.lobby.line.delete(who);
        this.trace('HoldEnds', { name: hold.name });
    }

    // FH_WRITES_TRACE: what the room did with the traced key, and its value of it after. A floor
    // switch: its value on each floor that has one.
    traceWrite(event, peer, more) {
        if (!WRITES_TRACE) return;
        const table = this.world[WRITES_TRACE.kind] || {};
        let room = WRITES_TRACE.key in table ? table[WRITES_TRACE.key] : 0;
        if (WRITES_TRACE.kind === 'fs') {
            room = {};
            for (const k in table) if (k.split(',')[1] === WRITES_TRACE.key) room[k.split(',')[0]] = table[k];
        }
        try { fs.appendFileSync(WRITES_TRACE.file, JSON.stringify(Object.assign({ event, who: peer.name, room }, more || {})) + '\n'); } catch (e) { /* a test's own file */ }
    }

    // For checking real runs against the spec (spec/TraceLobby.tla): one line per action, written
    // once the room has done it, with what the room then holds.
    trace(event, peer, more) {
        if (!process.env.FH_LOBBY_TRACE) return;
        // The spec knows people, not names: someone renamed mid-run (test/lobbyroom.js) keeps the first name they
        // were seen with, and a tab back after its line dropped is the person its token first came as. A second
        // page on a token whose first is still connected (a duplicated tab, a reload not yet noticed) is someone
        // else to the spec, under its own name (11/24).
        const names = this.traceNames || (this.traceNames = new Map());
        const first = (name, token) => {
            if (token && !names.has(token)) names.set(token, name);
            return (token && names.get(token)) || name;
        };
        const as = (p) => {
            if (this.isBot(p)) return 'Partner';
            if (!p.traceAs) {
                const prior = p.token && names.get(p.token);
                const taken = prior && [...this.peers.values()].some((q) => q !== p && q.traceAs === prior);
                p.traceAs = prior && !taken ? prior : p.name;
                if (p.token && !prior) names.set(p.token, p.name);
            }
            return p.traceAs;
        };
        const named = [...this.peers.values()].filter((p) => p.named);
        const now = {
            founded: this.founded,
            run: this.lobby.run ? this.lobby.run.kind : 'none',
            line: named.filter((p) => this.inLine(p)).map(as).concat([...this.lobby.held.values()].map((hold) => first(hold.name, hold.token))).sort(),
            ready: named.filter((p) => p.lob && p.lob.ready).map(as).sort(),
            ins: named.filter((p) => p.live).map(as).sort(),
        };
        try { fs.appendFileSync(process.env.FH_LOBBY_TRACE, JSON.stringify(Object.assign({ event, who: peer ? as(peer) : '' }, more || {}, { now })) + '\n'); } catch (e) { /* a test's own file */ }
    }

    drop(peer, why) {
        if (!this.peers.delete(peer.id)) return;
        this.traceWrite('Breaks', peer);
        // Who came and went, and why: a session can be read back from the log.
        console.log('player ' + peer.id + ' (' + peer.name + ') left: ' + (why || 'dropped'));
        this.freedAt.set(peer.id, Date.now());
        // Vanishing mid-fight or while dead does not get to undo either:
        // the parked state remembers it, and carrying on picks up from there.
        const st = peer.last && peer.last.st;
        if (peer.named && (st === 'battle' || st === 'dead')) this.markParked(peer.name, st === 'dead' ? 'dead' : (peer.last.br === 'g' ? 'guest' : 'owner'));
        // Sent home by F8 and gone without coming to the title (dead: the title would throw the body away).
        if (peer.named && this.sentHome.has(peer.name.toLowerCase()) && !this.recallHolds(peer)) this.keepHome(peer.name);
        this.leaveMap(peer);
        this.leaveWorld(peer);
        this.lobbyGone(peer, false);
        this.broadcast({ t: 'leave', id: peer.id });
        // The same tab may come back under another name (his friend, 10/20: dropped mid-fight, back as someone
        // else, and the enemy stood frozen five minutes). Everyone is told who it was, after they heard it
        // leave (already back, its old line noticed dead only now); the token stays here. Back means its old line
        // said nothing since: a page loaded again goes quiet, a duplicated tab (Chrome copies the token) does not.
        if (peer.named && peer.token) {
            const back = [...this.peers.values()].find((p) => p.named && p.token === peer.token && peer.heard < p.at);
            if (back) this.tellWas(back, peer);
            else {
                const now = Date.now();
                for (const [t, g] of this.goneTabs) if (now - g.at > 300000) this.goneTabs.delete(t);
                this.goneTabs.set(peer.token, { id: peer.id, name: peer.name, at: now });
            }
        }
        this.tellDecider();
        this.lobbyTell();
    }

    // Back to the title on purpose. The last person takes the partners
    // with them; a partner sent home that way keeps the body just parked.
    wentToTitle(peer) {
        const was = peer.live;
        if (!this.isBot(peer)) this.endWithPartners(peer);
        // Sent home by F8, alive (a dead one never comes to the title: drop keeps it).
        const sent = this.sentHome.has(peer.name.toLowerCase());
        if (this.recallHolds(peer)) { /* kept to call back with the run */ } else if (sent) this.keepHome(peer.name); else this.unpark(peer.name);
        this.leaveWorld(peer);
        // In the spec's terms a partner that leaves the run by itself has dropped and come back.
        if (was && this.isBot(peer)) { this.trace('Drop', peer); this.trace('Connect', peer); }
        else if (was) this.trace('BackToTitle', peer);
        this.lobbyTell();
    }

    leaveWorld(peer) {
        peer.live = false;
        peer.parkUpload = null;
        peer.ini = null;
        if (![...this.peers.values()].some((p) => p.live)) {
            this.persist();
            if (this.founded) {
                this.broadcast({ t: 'runover' });
                // Whoever was still on the way in has no run to come into, and the next one is chosen afresh.
                this.lobbyReset();
            }
            this.founded = false; // the next player in decides which run this is
        }
    }

    // A partner sent home with the run, whose park this rule is keeping.
    recallHolds(peer) {
        const rec = this._recall;
        if (!rec || !peer || !peer.named) return false;
        const want = peer.name.toLowerCase();
        return rec.names.some((n) => String(n).toLowerCase() === want);
    }

    // The last person went back to the title on purpose. A partner never does,
    // so the run would otherwise stay up and the next New Game would be that
    // same run. Send the partners home too, and remember to call them back
    // when a person is in a world again. A dropped line does not come here.
    endWithPartners(peer) {
        if (!this.partners || this.isBot(peer)) return;
        if ([...this.peers.values()].some((p) => p !== peer && p.live && !this.isBot(p))) return;
        const names = this.partners.names();
        if (!names.length) return;
        this._recall = { names: names.slice(), runId: this.runId };
        for (const p of this.peers.values()) {
            if (!p.live || p === peer) continue;
            if (!this.recallHolds(p)) continue;
            p.live = false;
            p.parkUpload = null;
            p.ini = null;
            this.leaveMap(p);
        }
        for (const n of names) this.partners.stop(n);
    }

    // The host is in a world again: bring back the partners the title sent home.
    // The same run keeps the parked body. A new run must not: that body would
    // be refused (worldbusy) and the partner would never come in.
    maybeRecall() {
        const rec = this._recall;
        if (!rec || !this.partners || !this.founded) return;
        const host = this.hostPerson();
        if (!host || !host.live) return;
        // The process just sent home, or its tab not gone yet: starting now would
        // be a second body under the same name, and the name would be refused.
        const stillHere = (n) => this.partners.leaving.has(n) || this.partners.running.has(n)
            || [...this.peers.values()].some((p) => p.named && p.name.toLowerCase() === String(n).toLowerCase());
        if (rec.names.some(stillHere)) {
            clearTimeout(this._recallTimer);
            this._recallTimer = setTimeout(() => this.maybeRecall(), 200);
            if (this._recallTimer.unref) this._recallTimer.unref();
            return;
        }
        this._recall = null;
        clearTimeout(this._recallTimer);
        if (this.runId !== rec.runId) for (const n of rec.names) this.unpark(n);
        const taken = new Set([...this.peers.values()].filter((p) => p.named).map((p) => p.name.toLowerCase()));
        for (let i = 0; i < rec.names.length; i++) {
            this.partners.start(taken, this.takenInitials());
            for (const n of this.partners.names()) taken.add(n.toLowerCase());
        }
    }

    // One player simulates each map's wandering events and the rest follow.
    // Ownership goes to whoever is on the map with their map scene running.
    assignOwner(mapId) {
        const current = this.peers.get(this.mapOwners.get(mapId));
        if (current && current.mapId === mapId && current.canOwn) return;
        const heir = [...this.peers.values()].find((p) => p.mapId === mapId && p.canOwn);
        const id = heir ? heir.id : 0;
        if (this.mapOwners.get(mapId) === id) return;
        if (id) this.mapOwners.set(mapId, id); else this.mapOwners.delete(mapId);
        this.broadcast({ t: 'owner', mapId, id });
    }

    leaveMap(peer) {
        const mapId = peer.mapId;
        peer.mapId = 0;
        peer.canOwn = false;
        if (mapId) this.assignOwner(mapId);
    }

    onMessage(peer, msg) {
        msg.from = peer.id;
        switch (msg.t) {
        case 'name': {
            // Saves are filed under the name, so two players cannot share one.
            const name = String(msg.name || '').replace(/[^\w \-']/g, '').trim().slice(0, 16);
            if (!name) break;
            const token = String(msg.token || '').slice(0, 40);
            const clash = [...this.peers.values()].find((p) => p !== peer && p.named && p.name.toLowerCase() === name.toLowerCase());
            if (clash) {
                if (!token || clash.token !== token) { this.send(peer, { t: 'nametaken', name }); break; }
                // The same browser tab coming back before its old line was noticed dead.
                // terminate() in this turn drops the last bytes, and the page opens the line again (11/22).
                this.send(clash, { t: 'replaced' });
                const old = clash.ws;
                if (old.readyState === 1) old.close(4003, 'replaced');
                else try { old.terminate(); } catch (e) { /* already gone */ }
                this.drop(clash, 'its own tab came back');
            }
            const fresh = !peer.named;
            // A held call: the same tab back with its game still running as called takes it up again
            // (client/net.js says so); anyone else under that name is not that game
            // (first: a called person renamed onto it keeps their own call, below).
            const hold = this.lobby.held.get(name.toLowerCase());
            if (hold && fresh && msg.called && token && hold.token === token) {
                clearTimeout(hold.timer);
                this.lobby.held.delete(name.toLowerCase());
                peer.lob = { pick: hold.pick, has: hold.has };
            } else if (hold) this.holdEnds(name.toLowerCase());
            // The same person under another name: still called in, and still someone who has been
            // in this run (their saves of it stay from its past). Both are kept by name.
            const was = fresh ? '' : peer.name.toLowerCase();
            if (was && was !== name.toLowerCase()) {
                if (this.lobby.line.delete(was)) this.lobby.line.add(name.toLowerCase());
                if (this.entered.has(was)) this.entered.add(name.toLowerCase());
            }
            if (peer.name !== name) peer.parkUpload = null;
            peer.name = name;
            peer.named = true;
            peer.token = token;
            this.broadcast({ t: 'name', id: peer.id, name: peer.name });
            const gone = fresh && token ? this.goneTabs.get(token) : null;
            if (gone) { this.goneTabs.delete(token); this.tellWas(peer, gone); }
            this.send(peer, { t: 'nameok', name, run: this.runFor(peer), decides: peer === this.hostPerson() });
            if (fresh) this.trace('Connect', peer);
            this.lobbyTell();
            break;
        }
        case 'map': { // { mapId, canOwn }
            const mapId = msg.mapId | 0;
            if (peer.mapId !== mapId) this.leaveMap(peer);
            peer.mapId = mapId;
            peer.canOwn = !!msg.canOwn;
            if (mapId) {
                this.assignOwner(mapId);
                this.send(peer, { t: 'owner', mapId, id: this.mapOwners.get(mapId) || 0 });
            }
            break;
        }
        case 'world?': {
            // FH_TEST_BOOM: the roomfix suite proves a thrown ask is answered. A player's message cannot set this.
            if (process.env.FH_TEST_BOOM && msg.how === 'boom') throw new Error('boom');
            let founded = false;
            const who = peer.name.toLowerCase();
            const how = ['new', 'load', 'park', 'again'].indexOf(msg.how) >= 0 ? msg.how : 'new';
            // An AI partner comes in after the people: while anyone called is still on the way, it
            // waits, so whoever they turn out to be is known before it takes a character.
            if (this.isBot(peer) && this.lobby.line.size) { this.send(peer, { t: 'worldhost', by: [...this.lobby.line][0] }); break; }
            // It follows people into their run and never starts one: a run of its own, founded while the
            // only person in was off the line for a moment, would refuse that person their own run when
            // they came back (worldbusy). A test's bot that plays by itself says so (lead).
            if (this.isBot(peer) && !this.founded && !msg.lead) { this.send(peer, { t: 'worldhost', by: 'a player' }); break; }
            // Called in by a start that was then called off (the host's game dropped): this game goes
            // back to the title (client/lobby.js); it does not found a run of its own on the way.
            if (peer.calledOff && !this.founded) { this.send(peer, { t: 'worldhost', by: 'the host' }); break; }
            // Someone still reading an ending (map 86) is not holding the run open: it is over.
            // A New Game at this moment is a new run, not the finished one with its flags.
            // Only a New Game: a load or a carried-on line may be refused, or may be the ending's own player.
            if (how === 'new') for (const p of [...this.peers.values()]) if (p !== peer && p.live && p.last && p.last.m === 86) this.leaveWorld(p);
            const ini = Array.isArray(msg.ini) ? msg.ini.filter((n) => Number.isInteger(n)).slice(0, 8) : [];
            // One player per protagonist: the game keeps each character's
            // body and death in flags named after the character.
            // Someone the lobby has called holds their character from the call on: whoever comes in
            // uncalled (a game begun before the lobby, a line that dropped mid-load) yields to them.
            const called = this.inLine(peer);
            const twin = [...this.peers.values()].find((p) => p !== peer && p.named
                && (p.live && p.ini ? p.ini.some((n) => ini.indexOf(n) >= 0) : !called && this.inLine(p) && ini.indexOf(this.lobbyChar(p)) >= 0))
                || (!called && [...this.lobby.held.values()].find((hold) => ini.indexOf(hold.char) >= 0));
            if (twin) { this.send(peer, { t: 'worldclash', name: twin.name }); break; }
            // A save of another run (his ruling 11/21: the host's run takes priority, nobody's save is blocked):
            // that character comes in as saved, into this run's world, as someone arriving ('join' below); the
            // other run's story stays behind. An AI partner's body from another run is not brought: it comes in
            // as someone new (partners.js, keepHome).
            // A save made outside any run (alone, or in an opening before the world was joined) is another run's too.
            const other = this.founded && (how === 'load' ? String(msg.runId || '') !== this.runId : !!msg.runId && String(msg.runId) !== this.runId);
            if (other && this.isBot(peer)) {
                this.send(peer, { t: 'worldbusy', runId: this.runId });
                break;
            }
            if (other && how === 'park') {
                this.send(peer, { t: 'worldbusy', runId: this.runId });
                break;
            }
            // Nor may a save be loaded into a run its owner has already been
            // part of this session: that would be their body from the past.
            if (this.founded && how === 'load' && msg.runId && String(msg.runId) === this.runId && this.entered.has(who)) {
                this.send(peer, { t: 'worldstale', others: [...this.peers.values()].filter((p) => p.live && p !== peer).map((p) => p.name) });
                break;
            }
            // A run carried on from a save is carried on from one moment.
            // Whoever loads a different save of it is pointed at the right
            // one; someone who has none from that moment may still come in
            // as they last were, provided that was earlier.
            let behind = false;
            const stamp = Number(msg.stamp) || 0;
            if (this.founded && how === 'load' && !other && msg.runId && this.baseStamp && stamp !== this.baseStamp) {
                const have = Array.isArray(msg.have) ? msg.have.map(Number) : [];
                const swap = have.indexOf(this.baseStamp) >= 0;
                if (swap || stamp > this.baseStamp) {
                    this.send(peer, { t: 'worldwhen', runId: this.runId, stamp: this.baseStamp, by: this.baseBy, swap });
                    break;
                }
                behind = true;
            }
            // Someone loading a save they were dead in does not decide the
            // moment either: they wait for a living player to carry the run on.
            // (A host waiting like that does not hold anyone else up.)
            if (!this.founded && how === 'load' && msg.dead) { peer.deadWait = true; this.send(peer, { t: 'worldwait' }); break; }
            // The host's game says which run this is (a new one, or the save they
            // continue): anyone else in first, an AI partner too, waits for them
            // instead of starting a run of their own that the host's then cannot
            // join. Not for ever: a host who has not started after two minutes is
            // not coming, and the one waiting goes on alone.
            const host = this.hostPerson() || [...this.peers.values()].find((p) => p.host && !p.deadWait && !this.isBot(p));
            if (!this.founded && host && peer !== host && (!peer.host || this.isBot(peer))) {
                const now = Date.now();
                if (!peer.hostWaitSince || now - (peer.hostWaitLast || 0) > 15000) peer.hostWaitSince = now; // a fresh try starts a fresh wait
                peer.hostWaitLast = now;
                // Called in by the host's Start, there is no going on alone: the host's game is on its
                // way, or the start is called off (lobbyGone) and everyone is back at the title.
                if (now - peer.hostWaitSince < HOST_WAIT || this.inLine(host)) { this.send(peer, { t: 'worldhost', by: host.named ? host.name : 'the host' }); break; }
            }
            let mode = 'join';
            let newer = 0;
            if (this.founded && how === 'again' && this.entered.has(who) && String(msg.runId || '') === this.runId) mode = 'again';
            if (!this.founded) {
                mode = 'found';
                this.entered = new Set();
                const saved = msg.runId ? this.readWorld(msg.runId, msg.stamp) : null;
                // A save of a known run carries that run on, even on a PC that
                // holds no copy of its world: the founder's save holds what
                // the world was then, and partners' saves of the run still fit.
                const carried = !!msg.runId && (!!saved || how === 'load');
                const kept = carried && how !== 'load' && how !== 'new' ? this.readBase(msg.runId) : null;
                this.baseStamp = carried && how === 'load' ? stamp : (kept && Number(kept.stamp)) || 0;
                this.baseBy = kept && kept.by ? String(kept.by) : peer.name;
                const latest = this.baseStamp ? this.latestStamp(msg.runId) : 0;
                if (latest > this.baseStamp) newer = latest;
                this.persist();
                this.runId = carried ? String(msg.runId) : crypto.randomBytes(6).toString('hex');
                this.world = saved || { sw: {}, va: {}, ss: {}, el: {}, fs: {} };
                for (const k of ['sw', 'va', 'ss', 'el', 'fs']) this.world[k] = this.world[k] || {};
                // The run's options travel with its world (world.json, the beds, the copies): a restarted
                // server would otherwise say the defaults to whoever is back before the host, and with
                // Instanced loot off their own finds would be written into the shared world (Grok g16).
                if (saved) this.takeRules(saved.rules);
                this.world.rules = this.rules;
                this.founded = true;
                this.dirty = true;
                founded = true;
                if (carried && how === 'load') this.writeBase();
            }
            this.lobby.line.delete(who);
            // From here on the run is the one under way (lobbyRun). Founded by someone the lobby did not
            // call (the host away, a game begun before the others came): what was said for another
            // night, ready and picks, does not carry into this one.
            if (founded && !called) this.lobbyReset();
            else if (founded) this.lobby.run = null;
            if (peer.lob) peer.lob.ready = false;
            if (!peer.live && (how === 'new' || how === 'load')) this.unpark(peer.name);
            peer.live = true;
            peer.ini = ini;
            peer.deadWait = false;
            peer.hostWaitSince = 0;
            this.trace('Arrive', peer, { c: ini[0] || 0 });
            this.entered.add(who);
            // The host's game says what the run's options are.
            // Told to the one entering here, and to everyone already in if they moved.
            if (peer === this.hostPerson() && this.takeRules(msg.rules)) this.broadcast({ t: 'rules', rules: this.rules }, peer.id);
            this.send(peer, { t: 'world', runId: this.runId, world: this.world, founded, mode, stamp: this.baseStamp, by: this.baseBy, behind, other, newer, rules: this.rules });
            if (other) console.log(peer.name + ' brought a character from another run (' + String(msg.runId).slice(0, 40) + ') into this one');
            this.traceWrite('Asked', peer, { mode });
            if (founded) for (const p of this.peers.values()) if (p !== peer) this.send(p, { t: 'run', run: this.runFor(p) });
            this.deliverOwed(peer);
            if (peer === this.hostPerson()) this.maybeRecall();
            this.lobbyTell();
            break;
        }
        case 'lobby':
            this.lobbySay(peer, msg);
            break;
        case 'rules': // the host changes a run option; a joiner's word is dropped
            if (this.canSetRules(peer) && this.takeRules(msg.rules)) this.broadcast({ t: 'rules', rules: this.rules });
            break;
        case 'p': // where a player is; kept so that someone joining later
            // learns it at once, even from a player whose tab is asleep
            peer.last = msg;
            // Let in, but their game says title: the join never took (11/03, a world reply
            // that threw kept Enki in the run for good, and pho could not load his own save).
            // Ten seconds of that and they are out, as if they had gone back to the title.
            if (peer.live && msg.st === 'title') {
                if (!peer.titleSince) peer.titleSince = Date.now();
                else if (Date.now() - peer.titleSince > TITLE_GHOST) {
                    peer.titleSince = 0;
                    console.log(`player ${peer.id} (${peer.name || '?'}) said title while in the run; out of it`);
                    this.wentToTitle(peer);
                }
            } else peer.titleSince = 0;
            // Called in, and still at the title a while later: their game never started. The call
            // is dropped, so nobody (a partner, or everyone if this is the host) waits on them for ever.
            // Playing alone after a refusal (alone) is not coming in either, though their game runs.
            if (peer.named && !peer.live && msg.st === 'title' && (!msg.up || msg.alone) && this.inLine(peer)) {
                if (!peer.lineSince) peer.lineSince = Date.now();
                else if (Date.now() - peer.lineSince > LINE_TITLE) {
                    peer.lineSince = 0;
                    console.log(`player ${peer.id} (${peer.name}) was called in and stayed at the title; no longer waited for`);
                    this.lobbyGone(peer, true);
                    this.lobbyTell();
                }
            } else peer.lineSince = 0;
            if (msg.st === 'title' && !msg.up) peer.calledOff = false;
            this.broadcast(msg, peer.id);
            break;
        case 'partner': { // { toggle } F8, or { on }: call an AI partner in, or send one home
            const say = (text) => this.send(peer, { t: 'partnernote', text });
            if (!this.partners) { say('AI partners are not available on this server.'); break; }
            if (!peer.host) { say('Only the player hosting the game can call an AI partner.'); break; }
            // Already coming back because the last person left. A second start here
            // would be two bodies under the recall.
            if (this._recall) { say(this._recall.names.length > 1 ? 'Your partners are on the way back.' : 'Your partner is on the way back.'); break; }
            // The server knows about partners still starting up, which the game cannot see yet.
            const on = msg.toggle ? this.partners.names().length === 0 : !!msg.on;
            if (!on) {
                // Sent home from a fight: a fight cannot be parked, so the body it keeps is from before it.
                // It comes back the way a player who dropped out of that fight does (keepHome).
                const target = this.partners.names().pop();
                const body = target && [...this.peers.values()].find((p) => p.named && p.name.toLowerCase() === target.toLowerCase());
                if (target) this.sentHome.set(target.toLowerCase(), { at: Date.now(), fight: body && body.last && body.last.st === 'battle' ? (body.last.br === 'g' ? 'guest' : 'owner') : '' });
                const gone = this.partners.stop(target);
                say(gone ? gone + ' is going home.' : 'There is no AI partner here to send home.');
                break;
            }
            const partners = new Set(this.partners.allNames().map((n) => n.toLowerCase()));
            const taken = new Set();
            let people = 0;
            for (const p of this.peers.values()) if (p.named) { taken.add(p.name.toLowerCase()); if (!partners.has(p.name.toLowerCase())) people++; }
            if (people + this.partners.names().length >= 4) { say('There is no room for another partner: four characters at most.'); break; }
            const callIn = () => {
                const why = this.partners.start(taken, this.takenInitials());
                say(why || 'An AI partner is on the way. It joins once you are in the dungeon. Press Y to talk to it, F8 to send it home.');
            };
            // Nothing to think with: the host is asked first, unless they chose none themselves.
            const chosen = (require('./tools/find-game').SETTINGS.partner || {}).brain || require('./tools/brain').savedMind().brain;
            if (msg.anyway || chosen || this.partners.names().length) { callIn(); break; }
            if (this.partners.asking) break; // a second F8 while the first is still looking
            this.partners.asking = true;
            this.partners.mind().then((m) => {
                this.partners.asking = false;
                if (m.brain === 'none') this.send(peer, { t: 'partnersetup' }); else callIn();
            });
            break;
        }
        case 'partnerminds': // the host opened the partner panel: what could think here
            if (!this.partners || !peer.host) break;
            require('./tools/brain').minds().then((m) => this.send(peer, Object.assign({ t: 'partnerminds', plays: require('./tools/brain').savedMind().plays || '' }, m)), () => {});
            break;
        case 'partnerplays': // the host picked who the next partner plays
            if (!this.partners || !peer.host) break;
            if (['', 'knight', 'mercenary', 'priest', 'outlander'].indexOf(msg.plays) < 0) break;
            require('./tools/brain').savePlays(msg.plays);
            break;
        case 'partnermodels': { // the models a service offers, for the panel's list
            if (!this.partners || !peer.host) break;
            const brain = require('./tools/brain');
            const pick = this.mindPick(msg);
            brain.listModels(pick).then((models) => this.send(peer, { t: 'partnermodels', brain: msg.brain, models: models.slice(0, 200) }),
                (e) => this.send(peer, { t: 'partnermodels', brain: msg.brain, models: [], why: String(e && e.message || e).slice(0, 160) }));
            break;
        }
        case 'partnermind': { // the host picked how a partner thinks: checked, then kept on this PC
            if (!this.partners || !peer.host) break;
            const brain = require('./tools/brain');
            const pick = this.mindPick(msg);
            // In the log either way: 11/11 a pick that never landed left no trace of why.
            const bad = (text) => { console.log('partner mind ' + pick.brain + ' not kept: ' + text); this.send(peer, { t: 'partnermindbad', text }); };
            if (pick.key && !/^[\x21-\x7e]{8,300}$/.test(pick.key)) { bad('That does not look like a key.'); break; }
            if (pick.brain === 'openai' && !/^https?:\/\/\S+$/.test(pick.url)) { bad('Give the service\'s address, starting http:// or https://.'); break; }
            if (this.partners.checking) break; // Save pressed twice
            this.partners.checking = true;
            // A check that never comes back must not leave Save dead for the rest of the session.
            let late = false;
            const guard = setTimeout(() => { late = true; this.partners.checking = false; bad('It did not answer in time. Try Save again.'); }, 45000);
            brain.checkMind(pick).then((why) => {
                if (late) return;
                clearTimeout(guard);
                this.partners.checking = false;
                if (why) { bad(why); return; }
                brain.saveMind(pick);
                console.log('partner mind kept: ' + pick.brain + (pick.model ? ' (' + pick.model + ')' : ''));
                this.send(peer, { t: 'partnermindok' });
                const running = this.partners.names();
                const taken = new Set([...this.peers.values()].filter((p) => p.named).map((p) => p.name.toLowerCase()));
                if (running.length) {
                    // The partner already in thinks that way from now (11/11: he switched to
                    // another mind because the first was out, and "from now on" meant the
                    // one beside him stayed mute): home and straight back, same body.
                    this._recall = { names: running.slice(), runId: this.runId };
                    for (const n of running) this.partners.stop(n);
                    this.maybeRecall();
                    this.send(peer, { t: 'partnernote', text: 'Saved. Your partner steps out and comes back thinking that way.' });
                } else this.send(peer, { t: 'partnernote', text: 'Saved. ' + (this.partners.start(taken, this.takenInitials()) || 'An AI partner is on the way.') });
            }, (e) => { if (late) return; clearTimeout(guard); this.partners.checking = false; bad(String(e && e.message || e).slice(0, 160)); });
            break;
        }
        case 'leftworld':
            this.wentToTitle(peer);
            break;
        case 'park': // a player's own state, parked against a dropped connection
            // A partner sent home with the run parks after its live flag is cleared.
            if ((!peer.live && !this.recallHolds(peer)) || !peer.named) break;
            let blob = null;
            if ('part' in msg || 'more' in msg) {
                if (peer.live && this.founded && this.runId === msg.runId) {
                    const gz = parkPart(peer, msg);
                    if (gz === '') {
                        this.send(peer, { t: 'parknext', n: msg.n, part: peer.parkUpload.gz.length });
                        break;
                    }
                    if (gz) blob = parkBlob({ gz });
                } else peer.parkUpload = null;
            } else {
                peer.parkUpload = null;
                blob = parkBlob(msg);
            }
            if (blob === null || (this.founded && msg.runId !== this.runId) || !validCheckpoint(blob, msg.runId)) {
                this.send(peer, { t: 'parkno', why: 'incomplete checkpoint' });
                break;
            }
            try {
                writeCheckpoint(this.parkFile(peer.name), { at: Date.now(), runId: msg.runId, blob });
                if (this.isBot(peer)) {
                    try { fs.unlinkSync(this.homeFile(peer.name)); } catch (e) { /* no older body */ }
                }
            } catch (e) {
                const why = writeWhy(e);
                console.log('park failed for ' + peer.name + ': ' + (e && e.message));
                this.send(peer, { t: 'parkno', why });
                break;
            }
            this.send(peer, { t: 'parkok', n: msg.n | 0 });
            break;
        case 'park?': {
            // Before the name is in, "nothing" would be a wrong answer; it asks again on nameok.
            if (!peer.named) break;
            const parked = this.resumeFor(peer);
            this.send(peer, { t: 'parked', has: !!parked, ageSec: parked ? Math.round((Date.now() - parked.at) / 1000) : 0 });
            break;
        }
        case 'park!': {
            // Receipt can be lost before the map loads. The first safe park
            // replaces this copy. A live player cannot request it again.
            const parked = this.resumeFor(peer);
            this.send(peer, { t: 'parkdata', blob: parked ? parked.blob : null, droppedAs: parked ? parked.droppedAs || '' : '', home: !!(parked && parked.home) });
            break;
        }
        case 'owed': { // a fight ended for a guest who is no longer there to be told
            const name = String(msg.name || '').toLowerCase();
            if (!name || !Array.isArray(msg.actors)) break;
            const list = this.owed.get(name) || [];
            list.push({ fight: String(msg.fight || ''), actors: msg.actors, inv: msg.inv, at: Date.now() });
            this.owed.set(name, list);
            const there = [...this.peers.values()].find((p) => p.live && p.name.toLowerCase() === name);
            if (there) this.deliverOwed(there);
            break;
        }
        case 'w': // world writes: [kind, key, value]
            // Answered first, whatever becomes of it: the writer counts its writes on the way by
            // these (client/state.js inFlight), and a first throw sent back below comes after it.
            this.send(peer, { t: 'wk' });
            if (!peer.live || !Array.isArray(msg.w)) break;
            msg.w = msg.w.filter(validWrite);
            {
                // Some dice are thrown once per world (which enemies stand on
                // a floor). The first throw stands; a later one is sent back.
                const fixed = [];
                msg.w = msg.w.filter(([kind, key, value]) => {
                    if (kind !== 'va' || ONCE.indexOf(key) < 0 || !(key in this.world.va)) return true;
                    fixed.push(['va', key, this.world.va[key]]);
                    if (traced(kind, key)) this.traceWrite('Refuses', peer, { v: value });
                    return false;
                });
                if (fixed.length) this.send(peer, { t: 'w', w: fixed });
            }
            if (!msg.w.length) break;
            for (const [kind, key, value] of msg.w) {
                this.world[kind][key] = value;
                if (traced(kind, key)) this.traceWrite('Takes', peer, kind === 'fs' ? { m: String(key).split(',')[0], v: value } : { v: value });
            }
            this.dirty = true;
            for (const p of this.peers.values()) if (p.live && p.id !== peer.id) this.send(p, msg);
            break;
        case 'savepoint': { // freeze a copy of the world next to a save
            if (!this.runId || !peer.live) break;
            const dir = this.runDir(this.runId);
            try {
                writeCheckpoint(path.join(dir, `world@${Number(msg.stamp)}.json`), this.world);
            } catch (e) {
                // A save of this bed would carry on into an empty world (readWorld finds no world@ for it):
                // nobody saves alongside, and the saver is told to save again (11/22 review).
                this.dirty = true;
                console.error('could not keep the save: ' + (e && e.message));
                this.send(peer, { t: 'savefail', stamp: Number(msg.stamp), why: writeWhy(e) });
                break;
            }
            this.persist();
            this.broadcast(msg, peer.id);
            // Each player from another PC keeps this copy too, so any of them
            // can host the run another night (server.js keepWorld).
            const copy = JSON.stringify({ t: 'worldcopy', runId: this.runId, stamp: Number(msg.stamp), world: this.world });
            for (const p of this.peers.values()) if (!p.host && p.named && p.ws.bufferedAmount < 4 * 1024 * 1024) this.deliver(p, copy, false);
            break;
        }
        case 'demote':
            try {
                fs.mkdirSync(this.saveDir, { recursive: true });
                fs.appendFileSync(path.join(this.saveDir, 'demoted.log'), `${new Date().toISOString()} ${msg.key}\n`);
            } catch (e) { console.error('could not write the demote log: ' + (e && e.message)); }
            this.broadcast(msg, peer.id);
            break;
        case 'to': { // direct message to one peer
            // Private hosting: the browsers' handshake for a direct connection
            // never passes, so no player learns another's address. Watchers
            // keep the relayed stills. Enforced here, whatever page they run.
            if (this.relayOnly && /^rtc/.test(String(msg.k))) break;
            const target = this.peers.get(msg.to);
            if (target) this.send(target, msg);
            break;
        }
        case 'chat': {
            // A line said into a line that dropped is said again once the sender is back
            // (client/chat.js): each is passed on once, and the sender is told it arrived.
            const id = typeof msg.id === 'string' ? msg.id.slice(0, 24) : '';
            if (!id || !this.chatSeen.has(id)) this.broadcast(msg, peer.id);
            if (id) {
                this.chatSeen.set(id, true);
                if (this.chatSeen.size > 500) this.chatSeen.delete(this.chatSeen.keys().next().value);
                this.send(peer, { t: 'chatok', id });
            }
            break;
        }
        case 'relay': // the server's own word on private hosting, never a player's
            break;
        case 'rtt': // a page timing its line to the host: answered at once, to that page only
            this.send(peer, { t: 'rtt', at: msg.at });
            break;
        case 'stats': { // a player's own lag meter (every five seconds): a line a minute in the host's log
            const now = Date.now();
            if (msg.s && typeof msg.s === 'object' && now - (peer.statsAt || 0) >= METER_LOG_MS) {
                peer.statsAt = now;
                console.log('meter ' + (peer.name || 'player ' + peer.id) + ': ' + meterLine(msg.s));
            }
            this.broadcast(msg, peer.id); // and passed on as before: tools/stats.js listens for it
            break;
        }
        case 'notes': // a player's own notes (fights joined or skipped, script errors): kept in the host's log
            if (!Array.isArray(msg.lines)) break;
            // At most NOTES_PER_MIN lines a minute each: a page throwing in a loop must not fill the host's disk.
            if (Date.now() - (peer.notesAt || 0) >= 60000) { peer.notesAt = Date.now(); peer.notesN = 0; }
            for (const line of msg.lines.slice(0, 50)) {
                if (typeof line !== 'string') continue;
                const who = 'note ' + (peer.name || 'player ' + peer.id) + ': ';
                if (++peer.notesN === NOTES_PER_MIN + 1) console.log(who + '(more notes this minute left out)');
                if (peer.notesN > NOTES_PER_MIN) continue;
                console.log(who + line.slice(0, 300).replace(/[\r\n]+/g, ' '));
            }
            break;
        default: // everything else is relayed as-is
            this.broadcast(msg, peer.id);
        }
    }
}

// What a player's meter says, in one line: is it this machine, the line, or the fight picture.
function meterLine(s) {
    const n = (v) => (typeof v === 'number' ? v : '?');
    const parts = [n(s.stepsPerSec) + ' steps/s', 'screen ' + n(s.screenHz) + ' Hz', 'late ' + n(s.lateSteps), 'stalls ' + n(s.stalls)];
    // Which part is slow: the game's own steps or the drawing; and where, and how much memory.
    if (s.stepCostMs != null) parts.push('step ' + n(s.stepCostMs) + ' ms (worst ' + n(s.stepCostWorstMs) + ')');
    if (s.drawWorstMs != null) parts.push('draw worst ' + n(s.drawWorstMs) + ' ms');
    if (s.map) parts.push('map ' + n(s.map));
    if (s.heapMB != null) parts.push('heap ' + n(s.heapMB) + ' MB');
    if (s.lineMs != null) parts.push('line ' + n(s.lineMs) + ' ms (worst ' + n(s.lineWorstMs) + ')');
    if (s.keyToPictureMs != null) parts.push('key to picture ' + n(s.keyToPictureMs) + ' ms');
    if (s.watching) parts.push('watching ' + String(s.watching).slice(0, 20) + ' at ' + n(s.watchFps) + ' fps');
    if (s.streamingTo) parts.push('streaming to ' + n(s.streamingTo));
    if (s.hidden) parts.push('window hidden');
    // Software drawing (no GPU in that browser) runs the game at a fraction of 60.
    if (s.gpu) parts.push('gpu ' + String(s.gpu).slice(0, 48));
    return parts.join(', ');
}

// A world write is [kind, key, value]: a switch or variable id, a self
// switch key like "12,34,A", or a kept event "map,event" -> [x, y, direction].
// What a player is told when a save or a park cannot be written. The log keeps the technical line
// (it would name a folder on this PC). server.js uses it for save files too.
function writeWhy(e) {
    const code = e && e.code;
    if (code === 'ENOSPC') return 'the disk is full';
    if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') return 'the save folder cannot be written';
    if (code === 'EEXIST' || code === 'ENOTDIR' || code === 'EISDIR') return 'the save folder could not be made';
    return 'the save could not be written';
}

function validWrite(row) {
    if (!Array.isArray(row) || row.length !== 3) return false;
    const [kind, key, value] = row;
    if (kind !== 'sw' && kind !== 'va' && kind !== 'ss' && kind !== 'el' && kind !== 'fs') return false;
    if (kind === 'fs') return /^\d+,\d+$/.test(String(key)) && (value === 0 || value === 1); // a floor's switch: 'map,switch'
    if (kind === 'el') {
        if (!/^\d+,\d+$/.test(String(key)) || !Array.isArray(value) || value.length !== 3) return false;
        return value.every((n) => Number.isInteger(n) && n >= 0 && n <= 9999);
    }
    if (kind === 'ss' ? !/^\d+,\d+,[A-Z]$/.test(String(key)) : !(Number.isInteger(key) && key > 0 && key < 100000)) return false;
    return typeof value === 'number' || (kind === 'va' && typeof value === 'string' && value.length < 2000);
}

module.exports = { Room, writeWhy };
