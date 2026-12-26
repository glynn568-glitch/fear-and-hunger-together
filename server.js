// Serves the Steam install of Fear & Hunger to a browser, overlays the co-op
// client on top of it, and relays messages between the players.
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const zlib = require('zlib');
const { WebSocketServer, WebSocket } = require('ws');
require('./tools/system-ca'); // before any secure connection is made

const paths = require('./tools/paths');
if (!process.env.FH_SAVES && !process.env.FH_DATA) {
    paths.migrateLegacy(path.join(__dirname, 'data'), paths.dataDir());
}
const { findGame, SETTINGS, readGameJson } = require('./tools/find-game');
const GAME = findGame();
// The first game only: Termina, or any other RPG Maker game in the folder picked, is not it.
let gameTitle = '';
try { gameTitle = String(readGameJson(path.join(GAME, 'data', 'System.json')).gameTitle || ''); } catch (e) { /* no game there */ }
const otherGame = gameTitle && (!/fear\s*&?\s*hunger/i.test(gameTitle) || /termina|\b2\b/i.test(gameTitle));
if (!GAME || !fs.existsSync(path.join(GAME, 'index.html')) || otherGame) {
    console.error('Fear & Hunger was not found' + (GAME ? ' at ' + GAME : '') + (otherGame ? ' (that folder holds "' + gameTitle + '")' : '') + '.\n'
        + 'Put its folder in settings.json, for example:  "game": "D:\\\\SteamLibrary\\\\steamapps\\\\common\\\\Fear & Hunger"');
    process.exit(1);
}
// Which build of the game this is; players on different builds are kept apart.
const { fingerprint, fileHashes, ensureCensus, modPrint } = require('./tools/version');
const BUILD = Object.assign(fingerprint(GAME), modPrint());
// Each data file's hash: players compare them to find the maps they cannot share enemies on.
const FILE_HASHES = JSON.stringify(fileHashes(GAME));
if (ensureCensus(GAME, BUILD.fp)) console.log('This copy of the game is a different build from the last one seen here; the census was rebuilt for it.');
// Left with a census of another copy (its rebuild failed): two players must not share by
// different ones, so a host on one hands it to every joiner, and a joiner on one takes the host's.
let censusFp = '';
try { censusFp = JSON.parse(fs.readFileSync(path.join(__dirname, 'client', 'census.json'), 'utf8')).fp || ''; } catch (e) { /* none */ }
const CENSUS_STALE = censusFp !== BUILD.fp;
const { Room, writeWhy } = require('./room'); // reads the census
const { Partners } = require('./partners');
const { Tunnel } = require('./tools/tunnel');
const { RelayHost, parseTarget } = require('./tools/relay-client');

// Blank in existing settings means follow the shipped default. A host can
// prefer Cloudflare and still join someone else's room by code.
const relayOverride = (process.env.FH_RELAY_URL || '').trim();
const configuredRelay = relayOverride || String(SETTINGS.relay || '').trim();
const preferTunnel = configuredRelay.toLowerCase() === 'cloudflare';
const customRelay = !!configuredRelay && !preferTunnel;
const testRelay = (process.env.FH_TEST_DEFAULT_RELAY || '').trim();
const testTunnel = !testRelay && !relayOverride && (process.env.FH_TUNNEL_FAKE || process.env.FH_QUICK_SERVICE);
const RELAY_URL = (customRelay ? configuredRelay : testRelay ||
    fs.readFileSync(path.join(__dirname, 'relay', 'default.txt'), 'utf8').trim()).replace(/\/+$/, '');

// FH_JOIN: play in a friend's game. This server serves this PC's own copy of
// the game and passes only the co-op traffic (the socket and the save files)
// on to the friend's server, the host.
// The game's Together panel switches this while the server runs (/coop/app).
let JOIN = null;
function parseJoin(link) {
    return parseTarget(link, RELAY_URL);
}
function joinLogTarget(j) {
    return j.kind === 'code' ? 'relay room' : j.origin;
}
if (process.env.FH_JOIN) {
    try { JOIN = parseJoin(process.env.FH_JOIN); } catch (e) {
        console.error('That is not a room code or link from a host (' + e.message + ').');
        process.exit(1);
    }
}
const PORT = process.env.PORT !== undefined && process.env.PORT !== '' ? Number(process.env.PORT) : 8420;
let ACTUAL_PORT = PORT;
const CLIENT = path.join(__dirname, 'client');
const DATA = paths.dataDir();
const SAVES = paths.savesDir();

// Everything the console shows (partners' lines included) also goes to a file,
// so a session can be read back after the window is closed.
fs.mkdirSync(path.dirname(SAVES), { recursive: true });
fs.mkdirSync(DATA, { recursive: true });
// The last five sessions stay readable too: each start moves the older logs up
// one (server-8420.1.log is the session before this one). Only once this server
// has the port: a second start that finds one running must not move its log away.
const logBase = () => path.join(process.env.FH_SAVES ? path.dirname(SAVES) : DATA, 'server-' + ACTUAL_PORT + '.log');
const older = (n) => logBase().replace(/\.log$/, '.' + n + '.log');
let LOG = null;
const early = [];
function openLog() {
    if (LOG) return;
    const LOG_FILE = logBase();
    for (let n = 3; n >= 0; n--) {
        try { fs.renameSync(n ? older(n) : LOG_FILE, older(n + 1)); } catch (e) { /* not there yet */ }
    }
    LOG = fs.createWriteStream(LOG_FILE, { flags: 'w' });
    LOG.on('error', () => { /* a log that cannot be written is no reason to stop */ });
    for (const line of early.splice(0)) LOG.write(line);
}
for (const level of ['log', 'error']) {
    const orig = console[level];
    console[level] = function (...args) {
        orig.apply(console, args);
        const line = new Date().toTimeString().slice(0, 8) + ' ' + args.map((a) => (typeof a === 'string' ? a : require('util').inspect(a))).join(' ') + '\n';
        if (LOG) LOG.write(line); else early.push(line);
    };
}

const MIME = {
    '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8', '.css': 'text/css; charset=utf-8',
    '.png': 'image/png', '.jpg': 'image/jpeg', '.ogg': 'audio/ogg', '.m4a': 'audio/mp4',
    '.webm': 'video/webm', '.mp4': 'video/mp4', '.ttf': 'font/ttf', '.otf': 'font/otf',
    '.woff': 'font/woff', '.txt': 'text/plain; charset=utf-8',
};
const COMPRESSIBLE = new Set(['.html', '.js', '.json', '.css', '.txt']);

// Client scripts, in load order. They are appended to the plugin list so they
// load after every plugin the game ships with.
const COOP_SCRIPTS = ['net', 'common', 'pad', 'fixes', 'state', 'presence', 'events', 'stream', 'battle', 'death', 'save', 'recover', 'trade', 'party', 'pointer', 'talk', 'chat', 'setup', 'together', 'lobby', 'sheet', 'light', 'rules', 'ui', 'meter'];

// A link pasted into a chat program shows as a card saying what it is. The
// program fetches the page and the picture itself, with no cookie, so the
// picture's address carries the key the link came with.
function linkCard(req, url) {
    const host = /^[\w.\-:\[\]]+$/.test(req.headers.host || '') ? req.headers.host : 'localhost';
    const proto = req.headers['x-forwarded-proto'] === 'https' || req.headers['cf-connecting-ip'] ? 'https' : 'http';
    const k = KEY && url.searchParams.get('k') === KEY ? '?k=' + KEY : '';
    return [
        '<meta property="og:type" content="website">',
        '<meta property="og:title" content="Fear &amp; Hunger co-op">',
        '<meta property="og:description" content="A friend\'s Fear &amp; Hunger game. Each player plays from their own copy.">',
        `<meta property="og:image" content="${proto}://${host}/coop/icon.png${k}">`,
        '<link rel="icon" href="coop/icon.png">',
        '<meta name="theme-color" content="#7a1f17">',
    ].join('\n        ');
}

// What someone on another PC sees at the host's link: how to join with their
// own copy of the game.
const DOWNLOAD = 'https://github.com/glynn568-glitch/fear-and-hunger-together/releases/latest';
function joinPage(req, url) {
    const host = /^[\w.\-:\[\]]+$/.test(req.headers.host || '') ? req.headers.host : 'localhost';
    const proto = req.headers['x-forwarded-proto'] === 'https' || req.headers['cf-connecting-ip'] ? 'https' : 'http';
    const link = `${proto}://${host}/` + (KEY ? '?k=' + KEY : '');
    return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
        <title>Fear &amp; Hunger co-op</title>
        ${linkCard(req, url)}
        <style>
        body { background: #120c0b; color: #d9cbb8; font: 17px/1.5 Georgia, serif; margin: 0; padding: 48px 16px; }
        main { max-width: 34em; margin: 0 auto; }
        h1 { color: #c9442f; font-weight: normal; font-size: 26px; margin: 0 0 18px; }
        ol { padding-left: 1.3em; } li { margin: 6px 0; }
        input { width: 100%; box-sizing: border-box; background: #1e1513; color: #f0e4d2; border: 1px solid #5a2a20; padding: 10px; font: 15px monospace; }
        </style></head><body><main>
        <h1>A friend is hosting Fear &amp; Hunger</h1>
        <p>You play from your own copy of the game (Steam or itch).</p>
        <ol>
        <li>Get <a href="${DOWNLOAD}" style="color:#e0a27a">Fear &amp; Hunger Together</a> (free) and run it once.</li>
        <li>Press the button below, or pick <b>Together</b> on the title screen and paste this link:</li>
        </ol>
        <input readonly value="${link}" onclick="this.select()">
        <p style="margin-top:22px"><a id="open" href="fhtogether://join?link=${encodeURIComponent(link)}" style="display:inline-block;background:#5a2018;border:1px solid #a0533c;color:#f0e4d2;padding:10px 18px;text-decoration:none">Open in Fear &amp; Hunger Together</a></p>
        <p style="color:#9d8f7a;font-size:15px">Already have it? The button opens it and offers to join.</p>
        <p id="hint" style="display:none;color:#e0a27a;font-size:15px">Nothing opened, or Windows asked which app to use? Then Fear &amp; Hunger Together isn't installed yet: <a href="${DOWNLOAD}" style="color:#e0a27a">get it here</a> (free), start it once, then press the button again.</p>
        <script>document.getElementById('open').addEventListener('click', function () { setTimeout(function () { document.getElementById('hint').style.display = 'block'; }, 3000); });</script>
        </main></body></html>`;
}

function indexHtml(req, url) {
    let html = fs.readFileSync(path.join(GAME, 'index.html'), 'utf8');
    // Only the engine's own scripts. Other mod loaders (Mattie's overwrites
    // this page) would run alongside the co-op and fight it.
    html = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>\s*/gi, (tag) => {
        const src = /\bsrc\s*=\s*["']([^"']+)["']/i.exec(tag);
        return src && /^js\/(libs\/[\w.\-]+|rpg_\w+|plugins|main)\.js$/.test(src[1]) ? tag : '';
    });
    // The window shows this mod's icon, not the game's.
    html = html.replace(/<link\b[^>]*\brel="(icon|apple-touch-icon)"[^>]*>\s*/gi, '');
    html = html.replace('<title>', linkCard(req, url) + '\n        <link rel="stylesheet" href="coop/coop.css">\n        $&');
    // Which build this copy is; the host compares it with its own.
    const build = { fp: BUILD.fp, build: BUILD.build, mod: BUILD.mod, version: BUILD.version, joined: !!JOIN, stale: CENSUS_STALE };
    html = html.replace('<title>', '<script>window.COOP_BUILD = ' + JSON.stringify(build) + ';</script>\n        $&');
    html = html.replace('<script type="text/javascript" src="js/libs/pixi.js">',
        '<script type="text/javascript" src="coop/shim.js"></script>\n        $&');
    html = html.replace('<script type="text/javascript" src="js/main.js">',
        '<script type="text/javascript" src="coop/boot.js"></script>\n        $&');
    return html;
}

const gzCache = new Map(); // path -> { mtimeMs, buf }
function gzipped(file, stat) {
    const hit = gzCache.get(file);
    if (hit && hit.mtimeMs === stat.mtimeMs) return hit.buf;
    const buf = zlib.gzipSync(fs.readFileSync(file), { level: 6 });
    gzCache.set(file, { mtimeMs: stat.mtimeMs, buf });
    return buf;
}

function sendFile(req, res, file, cache) {
    fs.stat(file, (err, stat) => {
        if (err || !stat.isFile()) { res.writeHead(404); res.end('not found'); return; }
        const ext = path.extname(file).toLowerCase();
        const etag = `"${stat.size}-${Math.floor(stat.mtimeMs)}"`;
        const head = {
            'Content-Type': MIME[ext] || 'application/octet-stream',
            'Cache-Control': cache ? 'public, max-age=604800' : 'no-cache',
            'ETag': etag,
            'Accept-Ranges': 'bytes',
        };
        if (req.headers['if-none-match'] === etag) { res.writeHead(304, head); res.end(); return; }
        if (COMPRESSIBLE.has(ext) && /\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
            const buf = gzipped(file, stat);
            res.writeHead(200, { ...head, 'Content-Encoding': 'gzip', 'Content-Length': buf.length, 'Vary': 'Accept-Encoding' });
            res.end(req.method === 'HEAD' ? undefined : buf);
            return;
        }
        const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
        if (range) {
            const start = range[1] ? Number(range[1]) : Math.max(0, stat.size - Number(range[2]));
            const end = range[1] && range[2] ? Math.min(Number(range[2]), stat.size - 1) : stat.size - 1;
            if (start > end || start >= stat.size) { res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` }); res.end(); return; }
            res.writeHead(206, { ...head, 'Content-Range': `bytes ${start}-${end}/${stat.size}`, 'Content-Length': end - start + 1 });
            if (req.method === 'HEAD') { res.end(); return; }
            fs.createReadStream(file, { start, end }).pipe(res);
            return;
        }
        res.writeHead(200, { ...head, 'Content-Length': stat.size });
        if (req.method === 'HEAD') { res.end(); return; }
        fs.createReadStream(file).pipe(res);
    });
}

// Resolve a URL path inside a root folder; null if it escapes the root.
function resolveIn(root, rel) {
    const file = path.normalize(path.join(root, rel));
    return file === root || file.startsWith(root + path.sep) ? file : null;
}

// When FH_KEY is set (the start script sets it before opening a tunnel), a
// visitor needs the key once, in the link; after that a cookie carries it.
let KEY = process.env.FH_KEY || ''; // a fresh one each time the game goes online from the Together panel
// The host's own browser. Requests that came in through the tunnel also
// arrive from this machine, but carry the visitor's address.
// A page reached under any other name is some web site that pointed its own
// domain at this PC (DNS rebinding), not this PC's player.
const LOOPBACK_NAME = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;
function isHost(req) {
    const addr = req.socket.remoteAddress || '';
    // A joiner's server passing its player's traffic on is never the host.
    if (req.headers['x-fh-join']) return false;
    const viaTunnel = req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'];
    return !viaTunnel && LOOPBACK_NAME.test(req.headers.host || '') && (addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1');
}
function allowed(req, url) {
    // Not online: only what this PC opens under its own name.
    if (!KEY) return LOOPBACK_NAME.test(req.headers.host || '');
    if (isHost(req)) return true; // the host's own browser needs no key
    if (url.searchParams.get('k') === KEY) return true;
    return (req.headers.cookie || '').split(/;\s*/).includes('fhk=' + KEY);
}

// Each player's saves live on that player's own PC, under their name.
function storeFile(pathname) {
    const m = /^\/coop\/store\/([\w \-']{1,16})\/(global|(?:file|previous)\d{1,3})$/.exec(pathname);
    return m ? path.join(SAVES, 'players', m[1].trim().toLowerCase(), m[2] + '.rpgsave') : null;
}

function handleStore(req, res, file) {
    if (req.method === 'GET') {
        fs.readFile(file, 'utf8', (err, text) => {
            if (err) { res.writeHead(404); res.end(); return; }
            res.writeHead(200, { 'Content-Type': MIME['.txt'], 'Cache-Control': 'no-store' });
            res.end(text);
        });
    } else if (req.method === 'PUT') {
        const chunks = [];
        let size = 0;
        req.on('data', (c) => { size += c.length; if (size > 64 * 1024 * 1024) req.destroy(); else chunks.push(c); });
        // A throw here used to kill the process: nothing handles uncaughtException (11/22).
        req.on('end', () => {
            let why = '';
            try {
                fs.mkdirSync(path.dirname(file), { recursive: true });
                fs.writeFileSync(file + '.tmp', Buffer.concat(chunks), { flush: true });
                fs.renameSync(file + '.tmp', file);
            } catch (e) {
                try { fs.unlinkSync(file + '.tmp'); } catch (_) { /* no staged file */ }
                why = writeWhy(e);
                console.error('could not write a save: ' + (e && e.message));
            }
            try {
                if (why) { res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(why); }
                else { res.writeHead(204); res.end(); }
            } catch (e) { /* the browser went away */ }
        });
    } else if (req.method === 'DELETE') {
        fs.rm(file, { force: true }, () => { res.writeHead(204); res.end(); });
    } else { res.writeHead(405); res.end(); }
}

const server = http.createServer((req, res) => {
    let pathname, url;
    try { url = new URL(req.url, 'http://x'); pathname = decodeURIComponent(url.pathname); } catch (e) { res.writeHead(400); res.end(); return; }
    if (!allowed(req, url)) { res.writeHead(403, { 'Content-Type': MIME['.txt'] }); res.end('Ask the host for the full link.'); return; }
    // A joining server is for its own PC's player only: nobody else on the network gets the game or a seat.
    if (JOIN && !isHost(req)) { res.writeHead(403, { 'Content-Type': MIME['.txt'] }); res.end('This PC is playing in a friend\'s game.'); return; }
    if (KEY && url.searchParams.get('k') === KEY) res.setHeader('Set-Cookie', `fhk=${KEY}; Path=/; Max-Age=2592000; SameSite=Lax`);
    // What a joiner's server asks before it switches over: is this a game, and the same build?
    if (pathname === '/coop/hello') {
        res.writeHead(200, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ fh: 'together', fp: BUILD.fp, build: BUILD.build, mod: BUILD.mod, version: BUILD.version, hosting: !JOIN }));
        return;
    }
    if (pathname === '/coop/app' || pathname.startsWith('/coop/app/')) { handleApp(req, res, pathname); return; }
    // Joining: this PC's saves stay on this PC. The host is not where they are kept.
    if (JOIN && pathname.startsWith('/coop/store/')) { proxyStore(req, res); return; }
    // Hosting: the game itself is only for this PC. Everyone else plays from
    // their own copy and reaches this server only for the socket and saves.
    if (!JOIN && !isHost(req) && !pathname.startsWith('/coop/store/')) {
        if (pathname === '/coop/icon.png') { sendFile(req, res, path.join(CLIENT, 'icon.png'), true); return; }
        res.writeHead(pathname === '/' || pathname === '/index.html' ? 200 : 403, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-cache' });
        res.end(joinPage(req, url));
        return;
    }
    // Save files: another PC's player reaches only their own, by the token
    // their tab sent with its name. This PC (and its AI partners) may reach any.
    const storeName = /^\/coop\/store\/([\w \-']{1,16})\//.exec(pathname);
    if (storeName && !isHost(req) && !room.ownsName(storeName[1], req.headers['x-fh-token'])) {
        res.writeHead(403, { 'Content-Type': MIME['.txt'] }); res.end('not your saves'); return;
    }
    const index = /^\/coop\/store\/([\w \-']{1,16})\/index$/.exec(pathname);
    if (index) {
        const dir = path.join(SAVES, 'players', index[1].trim().toLowerCase());
        fs.readdir(dir, (err, names) => {
            const keys = err ? [] : names.filter((n) => n.endsWith('.rpgsave')).map((n) => n.slice(0, -8));
            res.writeHead(200, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-store' });
            res.end(JSON.stringify(keys));
        });
        return;
    }
    const store = storeFile(pathname);
    if (store) { handleStore(req, res, store); return; }
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); res.end(); return; }

    if (pathname === '/' || pathname === '/index.html') {
        res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-cache' });
        res.end(indexHtml(req, url));
        return;
    }
    if (pathname === '/coop/files.json') {
        res.writeHead(200, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-cache' });
        res.end(FILE_HASHES);
        return;
    }
    if (pathname === '/coop/scripts.json') {
        res.writeHead(200, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-cache' });
        res.end(JSON.stringify(COOP_SCRIPTS.filter((n) => fs.existsSync(path.join(CLIENT, n + '.js')))));
        return;
    }
    // The saves from playing the game alone, for this PC's own page to bring
    // into co-op (Together, "Bring mine in"). Nothing else of that folder.
    const solo = /^\/coop\/solo\/(global|file\d{1,3})$/.exec(pathname);
    if (solo) {
        if (!isHost(req)) { res.writeHead(403); res.end(); return; }
        fs.readFile(path.join(GAME, 'save', solo[1] + '.rpgsave'), 'utf8', (err, text) => {
            if (err) { res.writeHead(404); res.end(); return; }
            res.writeHead(200, { 'Content-Type': MIME['.txt'], 'Cache-Control': 'no-store' });
            res.end(text);
        });
        return;
    }
    if (pathname.startsWith('/coop/')) {
        const file = resolveIn(CLIENT, pathname.slice('/coop/'.length));
        if (!file) { res.writeHead(403); res.end(); return; }
        sendFile(req, res, file, false);
        return;
    }
    // The install's own save folder is never served. The test is made on the
    // resolved file, so no spelling of the path gets around it.
    const file = resolveIn(GAME, pathname.slice(1));
    const ownSaves = path.join(GAME, 'save').toLowerCase();
    if (!file || file.toLowerCase() === ownSaves || file.toLowerCase().startsWith(ownSaves + path.sep)) { res.writeHead(403); res.end(); return; }
    const top = pathname.split('/')[1];
    sendFile(req, res, file, top === 'img' || top === 'audio' || top === 'movies' || top === 'fonts');
});

// Only a page this server sent may open the socket; any other site a
// player has open in their browser may not.
function sameOrigin(req) {
    const origin = req.headers.origin;
    if (!origin) return true; // not a browser
    try { return new URL(origin).host === req.headers.host; } catch (e) { return false; }
}

const room = new Room(SAVES);
const wss = new WebSocketServer({
    server, path: '/coop/ws', maxPayload: 32 * 1024 * 1024,
    verifyClient: (info) => sameOrigin(info.req) && allowed(info.req, new URL(info.req.url, 'http://x')),
});
room.partners = new Partners(PORT, SETTINGS);
room.partners.parked = (name) => !!room.readParked(name, true);
// A partner that could not start, or fell over: the host hears why.
room.partners.onFail = (name, why) => {
    for (const p of room.peers.values()) if (p.host) room.send(p, { t: 'partnernote', text: name + ' could not stay: ' + String(why).slice(0, 160) });
};
const localSockets = new Set();
function acceptSocket(ws, req, hostConn) {
    const q = new URL(req.url, 'http://x').searchParams;
    const theirs = { fp: q.get('fp') || '', build: q.get('build') || '?', mod: q.get('mod') || '', version: q.get('v') || '?', stale: q.get('stale') === '1' };
    // Another release of the game, or of this mod, cannot share a world. The
    // same release with data files that differ (a mod, a changed install) can:
    // the host's census then decides what is shared, on both sides.
    if (theirs.build !== BUILD.build || theirs.mod !== BUILD.mod) {
        const who = String(q.get('name') || '').replace(/[^\w \-']/g, '').trim().slice(0, 16);
        const gameOff = theirs.build !== BUILD.build;
        const text = (who || 'A player') + ' was turned away: ' + (gameOff
            ? 'they have Fear & Hunger ' + theirs.build + ', you have ' + BUILD.build + '. Update both to the newest.'
            : 'they have Together ' + theirs.version + ', you have ' + BUILD.version + '. Use the same download.');
        console.log(text + ' (game ' + theirs.build + '/' + theirs.fp + ', mod ' + theirs.version + '/' + theirs.mod + ')');
        try { ws.send(JSON.stringify({ t: 'version', game: gameOff, mine: { build: BUILD.build, version: BUILD.version }, yours: { build: theirs.build, version: theirs.version } })); } catch (e) { /* already gone */ }
        for (const p of room.peers.values()) if (p.host && !room.isBot(p)) room.send(p, { t: 'turned', text });
        try { ws.close(4001, 'version'); } catch (e) { /* already gone */ }
        return;
    }
    if (hostConn) {
        localSockets.add(ws);
        ws.on('close', () => localSockets.delete(ws));
        try { ws.send(JSON.stringify({ t: 'appstate', state: appState() })); } catch (e) { /* ignore */ }
    }
    const differs = theirs.fp !== BUILD.fp || ((theirs.stale || CENSUS_STALE) && !hostConn);
    if (differs) console.log('a player whose game files or census differ from this one\'s joined (theirs ' + theirs.fp + (theirs.stale ? ', census of another copy' : '') + ', ours ' + BUILD.fp + (CENSUS_STALE ? ', census of another copy' : '') + '); they share by this census');
    if (JOIN) {
        if (!hostConn) { ws.close(4004, 'not from this PC'); return; }
        passOn(ws, req);
        return;
    }
    room.accept(ws, hostConn);
    if (differs) {
        try { ws.send(JSON.stringify({ t: 'census', census: JSON.parse(fs.readFileSync(path.join(CLIENT, 'census.json'), 'utf8')) })); } catch (e) { console.error('could not send the census: ' + e.message); }
    }
}
wss.on('connection', (ws, req) => acceptSocket(ws, req, isHost(req)));

// --- the Together panel --------------------------------------------------------
// Host online or not, join a friend or leave. Only the browser on this PC may
// ask, and only with the x-fh-app header, which a page from another site
// cannot send to this server without being refused first by the browser.
const tunnel = new Tunnel(PORT);
let relayHost = null;
let hosting = null; // identity protects a new request against an old connection finishing late
let cloudflareFallback = false;
let online = false; // hosting through the relay or tunnel
let offer = ''; // a join code or link handed over by the launcher
let offerAt = 0; // when: the same link clicked twice is offered twice
let droppedAt = 0; // when the connection last dropped by itself: the panel tells the host
tunnel.onDrop = () => hostingDropped('tunnel');
tunnel.onReady = () => broadcastAppState();

function stopHosting() {
    hosting = null;
    online = false;
    cloudflareFallback = false;
    tunnel.stop();
    if (relayHost) { relayHost.stop(); relayHost = null; }
    KEY = process.env.FH_KEY || '';
}

function hostingDropped(provider) {
    stopHosting();
    droppedAt = Date.now();
    console.log('the ' + provider + ' dropped; not online any more');
    broadcastAppState();
}

async function startHosting(job, useTunnel) {
    if (!useTunnel && !preferTunnel && !testTunnel) {
        try {
            const host = new RelayHost(RELAY_URL, (vs, req) => acceptSocket(vs, req, false));
            relayHost = host;
            host.onDrop = () => { if (hosting === job) hostingDropped('relay'); };
            await host.start();
            if (hosting !== job) return;
            online = true;
            console.log('online with room code' + (room.relayOnly ? ' (private)' : ''));
            return;
        } catch (e) {
            if (hosting !== job) return;
            if (relayHost) { relayHost.stop(); relayHost = null; }
            // Never move a custom server's players to a different provider on failure.
            if (customRelay) throw e;
            cloudflareFallback = true;
            console.log('could not create a room code; trying Cloudflare');
        }
    }
    KEY = require('crypto').randomBytes(8).toString('hex');
    await tunnel.start();
    if (hosting !== job) return;
    online = true;
    console.log('online through Cloudflare' + (room.relayOnly ? ' (private)' : ''));
    if (!(await tunnel.whenReady(8000)) && hosting === job) console.log('the link is not published yet; waiting for Cloudflare');
}

function listSavedPlayers() {
    const dir = path.join(SAVES, 'players');
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return []; }
    return entries.filter((entry) => {
        if (!entry.isDirectory()) return false;
        try {
            return fs.readdirSync(path.join(dir, entry.name), { withFileTypes: true })
                .some((slot) => slot.isFile() && /^(?:file\d+|previous[1-9]\d*)\.rpgsave$/i.test(slot.name));
        } catch (e) { return false; }
    }).map((entry) => entry.name).sort();
}

function appState() {
    const isRelay = !!(online && relayHost && relayHost.code);
    const ready = online && (isRelay ? relayHost.ready : tunnel.ready);
    const link = online ? (isRelay ? relayHost.formatted : (tunnel.url ? tunnel.url + '/?k=' + KEY : '')) : '';
    return {
        mode: JOIN ? 'joined' : online ? 'online' : 'local',
        link,
        code: isRelay ? relayHost.formatted : '',
        relay: isRelay,
        cloudflareDefault: !!(preferTunnel || testTunnel),
        cloudflareFallback: online && cloudflareFallback,
        ready,
        joined: JOIN ? JOIN.link : '',
        private: !!room.relayOnly,
        offer: offer,
        offerAt: offerAt,
        droppedAt: droppedAt,
        savedPlayers: listSavedPlayers(),
    };
}

function broadcastAppState() {
    const payload = JSON.stringify({ t: 'appstate', state: appState() });
    for (const ws of localSockets) {
        if (ws.readyState === WebSocket.OPEN) try { ws.send(payload); } catch (e) { /* closing */ }
    }
}

// What a player pastes into a bug report: versions, mode, and the end of this
// PC's logs. Nothing that opens a door: link keys, API keys and the Windows
// user name in paths are taken out.
function bugReport() {
    const lines = (file) => { try { return fs.readFileSync(file, 'utf8').split(/\r?\n/); } catch (e) { return null; } };
    const tail = (file, n) => { const l = lines(file); return l ? l.slice(-n).join('\n') : '(none)'; };
    const data = process.env.FH_SAVES ? path.dirname(SAVES) : DATA;
    // The players' meters (a line each a minute) have their own short section, so a
    // long session's report still shows what happened.
    const log = lines(logBase());
    const isMeter = (l) => /^\S+ meter /.test(l);
    // So do the players' own notes, which a long session has many of.
    const isNote = (l) => /^\S+ note /.test(l);
    const text = [
        'Fear & Hunger Together ' + BUILD.version + ' (mod ' + BUILD.mod + '), game build ' + BUILD.build + ' (' + BUILD.fp + ')',
        'mode: ' + appState().mode + (room.relayOnly ? ', private' : '') + '; players here: ' + room.peers.size,
        'Node ' + process.version + ', ' + os.type() + ' ' + os.release() + ', ' + new Date().toISOString(),
        '', '--- server log (end) ---', log ? log.filter((l) => !isMeter(l) && !isNote(l)).slice(-300).join('\n') : '(none)',
        '', '--- meters (latest) ---', log ? log.filter(isMeter).slice(-8).join('\n') || '(none yet)' : '(none)',
        '', '--- players\' notes (end) ---', log ? log.filter(isNote).slice(-150).join('\n') || '(none yet)' : '(none)',
        // A previous launcher's log can contain displayed or compact room codes.
        '', '--- launcher log (end) ---', tail(path.join(data, 'launcher.log'), 40)
            .replace(/\b(online with room code |(?:joined|left) (?:room )?|could not join )[A-Z2-9]{3}-?[A-Z2-9]{3}\b/g, '$1(code)'),
    ].join('\n');
    const home = os.homedir();
    return text.split(home).join('~')
        .replace(/([?&]k=)[0-9a-zA-Z]+/g, '$1(key)').replace(/fhk=[0-9a-zA-Z]+/g, 'fhk=(key)')
        .replace(/\b(sk-[A-Za-z0-9_-]{8})[A-Za-z0-9_-]+/g, '$1(rest of key)').replace(/\bxai-[A-Za-z0-9_-]+/g, 'xai-(key)').replace(/\bAIza[A-Za-z0-9_-]{20,}/g, 'AIza(key)');
}

// The page reconnects by itself, through whatever this server now is.
function reconnectPages() {
    for (const ws of wss.clients) ws.close(4003, 'mode');
}

// Asks the link's server (or checks a room code against the relay) before switching over to it.
// A refused certificate is not a dead line: say what it is (12/18: a player read "certificate
// mismatch" from something on their PC while the game said to check the internet). Same words
// as native/src/server.rs tls_why.
function tlsWhy(cause) {
    const c = String(cause || '');
    if (/CERT_NOT_YET_VALID|CERT_HAS_EXPIRED/.test(c)) return 'The relay\'s certificate looks out of date to this PC. Check that this PC\'s date and time are right.';
    if (/CERT|SELF_SIGNED|UNABLE_TO_(GET|VERIFY)|ALTNAME|certificate/i.test(c)) {
        return 'Something on this PC or network (often antivirus web protection or a school or office filter) is intercepting the secure connection to the relay. Allow Fear & Hunger Together in it, or ask the host for a Cloudflare link.';
    }
    return '';
}

async function probeHost(j) {
    if (j.kind === 'code') {
        let res;
        // Once more on a reset socket: fetch keeps the last probe's connection, and a minute later
        // (a second try at a code) the relay has closed it (12/18, test/intercept.js: ECONNRESET).
        for (let attempt = 0; ; attempt++) {
            try {
                res = await fetch(j.httpOrigin + '/probe/' + j.code, { signal: AbortSignal.timeout(10000), redirect: 'error' });
                break;
            } catch (e) {
                const cause = (e && e.cause && (e.cause.code || e.cause.message)) || (e && e.message) || '';
                if (attempt === 0 && /ECONNRESET|EPIPE|UND_ERR_SOCKET|other side closed/.test(cause)) continue;
                const safeCause = String(cause).split(j.code).join('(code)');
                console.log('relay probe failed: ' + safeCause);
                return tlsWhy(cause) || 'Cannot reach the relay server. Check your internet connection.';
            }
        }
        if (res.status === 404) return 'Nobody is hosting with that code. Check the code or ask your friend.';
        if (!res.ok) return 'Cannot reach that room code right now.';
        const info = await res.json().catch(() => null);
        if (!info || info.ok !== true || info.code !== j.code) return 'Cannot reach that room code right now.';
        return '';
    }
    let res;
    try {
        res = await fetch(j.origin + '/coop/hello', { headers: joinHeaders(j), signal: AbortSignal.timeout(10000) });
    } catch (e) {
        // A brand-new link Cloudflare has not published yet: not found, for now.
        if (e && e.cause && (e.cause.code === 'ENOTFOUND' || e.cause.code === 'EAI_AGAIN')) return 'That link is not live yet or has expired. Try again in a minute. If it still fails, ask the host for a room code.';
        return 'Cannot reach that link. Is your friend still hosting?';
    }
    if (res.status === 401 || res.status === 403) return 'That link is old or cut short. Ask your friend to copy it again.';
    if (res.status === 404 || res.status === 530 || res.status === 502) return 'Nobody is hosting at that link any more. Ask the host for a room code or a new link.';
    let hello = null;
    try { hello = await res.json(); } catch (e) { /* not ours */ }
    if (!hello || hello.fh !== 'together') return 'That link is not a Fear & Hunger Together game.';
    if (!hello.hosting) return 'That player is not hosting; they joined someone else.';
    if (hello.build !== BUILD.build) return 'Your copy of Fear & Hunger is a different version from your friend\'s (yours ' + BUILD.build + ', theirs ' + hello.build + '). Update both to the newest.';
    if (hello.mod !== BUILD.mod) return 'Your Fear & Hunger Together is not the same version as your friend\'s (yours ' + BUILD.version + ', theirs ' + hello.version + '). Use the same download.';
    return '';
}

function readJson(req) {
    return new Promise((resolve) => {
        let text = '';
        req.on('data', (c) => { text += c; if (text.length > 4096) req.destroy(); });
        req.on('end', () => { try { resolve(JSON.parse(text || '{}')); } catch (e) { resolve({}); } });
    });
}

async function handleApp(req, res, pathname) {
    const reply = (code, body) => { res.writeHead(code, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-store' }); res.end(JSON.stringify(body)); };
    if (!isHost(req) || req.headers['x-fh-app'] !== '1') { reply(403, { error: 'only from this PC' }); return; }
    if (req.method === 'GET' && pathname === '/coop/app') { reply(200, appState()); return; }
    if (req.method === 'GET' && pathname === '/coop/app/report') {
        res.writeHead(200, { 'Content-Type': MIME['.txt'], 'Cache-Control': 'no-store' });
        res.end(bugReport());
        return;
    }
    if (req.method !== 'POST') { reply(405, {}); return; }
    const body = await readJson(req);
    if (pathname === '/coop/app/online') {
        if (JOIN) { reply(200, { error: 'You are in a friend\'s game. Leave it first.' }); return; }
        if (body.on && hosting && !online) { reply(200, { error: 'Already connecting. Please wait.' }); return; }
        room.relayOnly = !!body.private;
        // Every page, a joiner's too, stops or starts direct video at once.
        room.broadcast({ t: 'relay', on: room.relayOnly });
        if (!body.on) {
            stopHosting();
        } else if (!online) {
            const job = {};
            hosting = job;
            try {
                await startHosting(job, body.cloudflare === true);
            } catch (e) {
                if (hosting === job) {
                    const why = cloudflareFallback ? 'Could not create a room code or start Cloudflare. ' : 'Could not go online: ';
                    stopHosting();
                    reply(200, { error: why + e.message });
                    return;
                }
            }
        }
        broadcastAppState();
        reply(200, appState());
        return;
    }
    if (pathname === '/coop/app/join') {
        if (!body.fromTitle) { reply(200, { error: 'Go back to the title screen first.' }); return; }
        let j;
        try { j = parseJoin(body.link); } catch (e) { reply(200, { error: e.message || 'Enter a 6-character room code or host link.' }); return; }
        const why = await probeHost(j);
        // Kept on this PC too: a friend who cannot join is the one whose log gets sent (11/22 review C9).
        if (why) { console.log('could not join ' + joinLogTarget(j) + ': ' + why); reply(200, { error: why }); return; }
        stopHosting();
        JOIN = j;
        offer = '';
        console.log('joined ' + joinLogTarget(j));
        reconnectPages();
        broadcastAppState();
        reply(200, appState());
        return;
    }
    // The launcher's window was closed: partners, tunnel and server go, cleanly.
    if (pathname === '/coop/app/quit') {
        reply(200, {});
        console.log('the game window was closed; stopping');
        setTimeout(stopAll, 100);
        return;
    }
    // The launcher hands over a link or code someone clicked; the panel offers it.
    if (pathname === '/coop/app/offer') {
        try { offer = parseJoin(body.link).link; offerAt = Date.now(); } catch (e) { reply(200, { error: 'not a link' }); return; }
        broadcastAppState();
        reply(200, appState());
        return;
    }
    if (pathname === '/coop/app/leave') {
        if (!body.fromTitle) { reply(200, { error: 'Go back to the title screen first.' }); return; }
        if (JOIN) { console.log('left ' + joinLogTarget(JOIN)); JOIN = null; reconnectPages(); }
        broadcastAppState();
        reply(200, appState());
        return;
    }
    reply(404, {});
}

// --- joining a host ----------------------------------------------------------
const joinHeaders = (j = JOIN) => (j.key ? { cookie: 'fhk=' + j.key, 'x-fh-join': '1' } : { 'x-fh-join': '1' });

// The page's socket, passed on to the host's. Messages sent before the host
// answers wait in order. Binary messages are fight pictures: when the line
// to the host falls behind they are dropped, as the page itself does, so
// nothing piles up here.
const BEHIND = 512000;
function binaryBuffered(ws) { return (ws && ws._fhBinBytes) || 0; }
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
// A line to the host can die without a word: through the Cloudflare tunnel a
// dead line is often never closed (10/20: the host gave up on a friend at
// 20:39:02, and his game played on alone for minutes). So the host is pinged,
// and a line that has brought nothing back for DEAD_AFTER is cut; the page
// then reconnects as after any drop. Any bytes count, so a slow line busy
// with a big message is not taken for a dead one.
const PING_EVERY = 3000, DEAD_AFTER = 10000;
function passOn(local, req) {
    const u = new URL(req.url, 'http://x');
    // The host turns another build away before any name message. A name this PC already
    // sent (this server is still up; the host's was restarted) is the one the host should say.
    if (!u.searchParams.get('name') && notesKept.name) u.searchParams.set('name', notesKept.name);
    const target = JOIN.kind === 'code'
        ? JOIN.wsOrigin + '/join/' + JOIN.code + u.search
        : JOIN.origin.replace(/^http/, 'ws') + '/coop/ws' + u.search;
    // A dead line can swallow the handshake too: given up on, and tried again.
    const up = new WebSocket(target, Object.assign({ maxPayload: 32 * 1024 * 1024, handshakeTimeout: 10000 }, JOIN.kind === 'code' ? {} : { headers: joinHeaders() }));
    const waiting = [];
    let failed = false;
    local.on('message', (data, isBinary) => {
        if (!isBinary) keepNotes(data);
        if (up.readyState === WebSocket.OPEN) {
            if (isBinary) {
                if (binaryBuffered(up) > BEHIND) return;
                sendBin(up, data);
            } else up.send(data, { binary: false });
        } else if (!isBinary) waiting.push(data);
    });
    let socket = null, heard = 0;
    up.on('upgrade', (res) => { socket = res.socket; });
    up.on('open', () => {
        for (const d of waiting.splice(0)) up.send(d, { binary: false });
        heard = Date.now();
        if (socket) socket.on('data', () => { heard = Date.now(); });
        const beat = setInterval(() => {
            if (up.readyState !== WebSocket.OPEN) { clearInterval(beat); return; }
            if (Date.now() - heard > DEAD_AFTER) {
                clearInterval(beat);
                console.log('nothing from the host for ' + Math.round((Date.now() - heard) / 1000) + ' s; the line is dead, reconnecting');
                if (local.readyState === WebSocket.OPEN) local.send(JSON.stringify({ t: 'hostdown' }));
                up.terminate();
                return;
            }
            up.ping();
        }, PING_EVERY);
    });
    up.on('message', (data, isBinary) => {
        if (!isBinary && data.length > 16 && data.toString('utf8', 0, 16) === '{"t":"worldcopy"') { if (data.length <= 8 * 1024 * 1024) keepWorld(data); return; }
        if (local.readyState !== WebSocket.OPEN) return;
        if (isBinary) {
            if (binaryBuffered(local) > BEHIND) return;
            sendBin(local, data);
        } else local.send(data, { binary: false });
    });
    up.on('unexpected-response', (r, res) => {
        failed = true;
        r.destroy(); // with this listener the ws library leaves the refused request open

        // Only a refused key is final. Anything else (the host restarting, the
        // tunnel answering for a server that is down) is retried.
        if (res.statusCode === 401 || res.statusCode === 403) {
            const why = 'The host turned the link away: the key in it is wrong or old. Ask for the link again.';
            console.log('joining failed: ' + why);
            if (local.readyState === WebSocket.OPEN) local.send(JSON.stringify({ t: 'joinfail', why }));
            local.close(4002, 'joinfail');
            return;
        }
        console.log('the host answered ' + res.statusCode + '; trying again');
        if (local.readyState === WebSocket.OPEN) local.send(JSON.stringify({ t: 'hostdown' }));
        local.close(1011, 'host unavailable');
    });
    up.on('error', (err) => {
        if (failed) return;
        console.log('the host could not be reached: ' + err.message);
        if (local.readyState === WebSocket.OPEN) local.send(JSON.stringify({ t: 'hostdown' }));
        local.close(1011, 'host unreachable');
    });
    up.on('close', (code, reason) => {
        if (failed) return;
        if (code === 4404 || code === 4403) {
            const why = code === 4404 ? 'Nobody is hosting with that room code any more.' : 'That room is full.';
            if (local.readyState === WebSocket.OPEN) local.send(JSON.stringify({ t: 'joinfail', why }));
            local.close(4002, 'joinfail');
            return;
        }
        local.close(code >= 4000 && code < 5000 ? code : 1011, String(reason || '').slice(0, 100));
    });
    local.on('close', () => { if (up.readyState === WebSocket.OPEN || up.readyState === WebSocket.CONNECTING) up.terminate(); });
    local.on('error', () => up.terminate());
}

// The page's own notes (the lobby as it saw it, refusals, fights, script errors) go to the host's log, and
// to this PC's too: on 11/21 a joiner's PC kept nothing past "joined" and the evidence sat on the host's Deck.
const notesKept = { at: 0, n: 0, name: '' };
function keepNotes(data) {
    if (data.length < 12) return;
    const head = data.toString('utf8', 0, 12);
    if (head !== '{"t":"notes"' && head !== '{"t":"name",') return;
    let msg;
    try { msg = JSON.parse(data); } catch (e) { return; }
    if (msg.t === 'name') { notesKept.name = String(msg.name || '').slice(0, 16); return; }
    if (!Array.isArray(msg.lines)) return;
    // As the host's: at most 120 lines a minute, so a page throwing in a loop does not fill the disk.
    if (Date.now() - notesKept.at >= 60000) { notesKept.at = Date.now(); notesKept.n = 0; }
    for (const line of msg.lines.slice(0, 50)) {
        if (typeof line !== 'string' || ++notesKept.n > 120) continue;
        console.log('note ' + (notesKept.name || 'this PC') + ': ' + line.slice(0, 500));
    }
}

// The run's world at a bed, as the host froze it: kept here as well, so this
// player can host the run another night.
function keepWorld(data) {
    try {
        const msg = JSON.parse(data);
        const run = String(msg.runId || '').replace(/[^\w-]/g, '');
        const stamp = Number(msg.stamp);
        const world = msg.world;
        if (!run || !Number.isSafeInteger(stamp) || stamp <= 0 || !world || typeof world !== 'object' || Array.isArray(world)) return;
        const dir = path.join(SAVES, 'runs', run);
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, `world@${stamp}.json`);
        fs.writeFileSync(file + '.tmp', JSON.stringify(world));
        fs.renameSync(file + '.tmp', file);
        // The last twenty beds of a run are plenty to carry it on from.
        const beds = fs.readdirSync(dir).map((n) => /^world@(\d+)\.json$/.exec(n)).filter(Boolean).map((m) => Number(m[1])).sort((a, b) => b - a);
        // unlinkSync, not rmSync: Node 24's rmSync does nothing at all in a folder whose name is not plain ASCII (José, Иван).
        for (const old of beds.slice(20)) try { fs.unlinkSync(path.join(dir, `world@${old}.json`)); } catch (e) { /* gone already */ }
    } catch (e) { console.error('could not keep a copy of the run: ' + e.message); }
}

// A joining player's saves live on their own PC, so whoever hosts another
// night, everyone still has theirs. Files left on the host under the same
// name are not listed or copied: before 0.1.3 every save was filed on the
// host, and a new friend who typed a name used there before was handed that
// person's files (11/22). Those files stay on the host's disk, untouched.
function proxyStore(req, res) {
    let pathname;
    try { pathname = decodeURIComponent(new URL(req.url, 'http://x').pathname); } catch (e) { res.writeHead(400); res.end(); return; }
    const own = storeFile(pathname);
    const index = /^\/coop\/store\/([\w \-']{1,16})\/index$/.exec(pathname);
    if (!own && !index) { res.writeHead(404); res.end(); return; }
    if (index) {
        const dir = path.join(SAVES, 'players', index[1].trim().toLowerCase());
        let mine = [];
        try { if (fs.existsSync(dir)) mine = fs.readdirSync(dir).filter((n) => n.endsWith('.rpgsave')).map((n) => n.slice(0, -8)); }
        catch (e) { console.error('could not list saves: ' + (e && e.message)); }
        res.writeHead(200, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(mine));
        return;
    }
    // Missing on this PC means they have no save under that name. Do not copy one left on the host (11/22).
    handleStore(req, res, own);
}

// Stopping takes what it started with it: AI partners, relay and tunnel.
function stopAll() { room.partners.stopAll(); tunnel.stop(); if (relayHost) relayHost.stop(); process.exit(0); }
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, stopAll);

// Starting it twice is the common mistake; say so plainly instead of a stack trace.
function onListenError(err) {
    if (err && err.code === 'EADDRINUSE') {
        console.log(`The co-op server is already running on this PC (port ${PORT}).`);
        console.log(`Nothing more to start: open http://localhost:${PORT}/ in Chrome.`);
        if (process.env.FH_PARTNER) console.log('To bring in an AI partner, press F8 in the game.');
        process.exit(0);
    }
    throw err;
}
server.on('error', onListenError);
wss.on('error', onListenError);

// This PC only: the tunnel and a joiner's server both come in from here, and
// nothing else on the network gets an answer (nor a firewall prompt for it).
// "localhost" may mean either loopback address, so both are answered.
if (PORT > 0) {
    require('net').createServer((socket) => server.emit('connection', socket))
        .on('error', () => { /* no IPv6 on this PC */ }).listen(PORT, '::1');
}
server.listen(PORT, '127.0.0.1', () => {
    ACTUAL_PORT = server.address().port;
    if (PORT === 0) {
        require('net').createServer((socket) => server.emit('connection', socket))
            .on('error', () => { /* no IPv6 on this PC */ }).listen(ACTUAL_PORT, '::1');
    }
    room.partners.port = ACTUAL_PORT;
    tunnel.port = ACTUAL_PORT;
    openLog();
    // Hermes's proxy, if a partner thinks with it, is this server's to stop (only now: a second start must not).
    require('./tools/brain').ownHermes(ACTUAL_PORT);
    console.log(`fh-coop serving ${GAME}`);
    console.log(`open http://localhost:${ACTUAL_PORT}/`);
    // Started "with an AI partner": one is called in right away and waits at the title.
    if (process.env.FH_PARTNER) room.partners.start(new Set());
});
