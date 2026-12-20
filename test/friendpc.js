// A second PC for the tests: a Linux machine in a Docker container (test/farfriend/) with
// its own network stack, NAT, DNS and certificate store, and no checkout. It is handed a
// published download, a read-only copy of the game, and optionally the Rust server built
// for Linux; the tests reach it only through published ports on this PC's loopback.
// Used by test/farfriend.js (a whole game across the internet) and test/intercept.js
// (antivirus-style HTTPS interception).
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const puppeteer = require('puppeteer-core');
const { sleep, relayOrigin } = require('./lib');

const IMAGE = 'fh-farfriend', NAME = 'fh-farfriend';
const PORTS = { devtools: 9223, node: 8421, rust: 8431 };
const GAME = process.env.FH_GAME_DIR || 'D:/SteamLibrary/steamapps/common/Fear & Hunger';
const RELAY = relayOrigin();
const RELAY_IP = new URL(RELAY).hostname;
if (!/^\d+\.\d+\.\d+\.\d+$/.test(RELAY_IP)) throw new Error('the friend\'s line expects the relay at an IPv4 address, not ' + RELAY_IP);

const docker = (a, ms) => spawnSync('docker', a, { encoding: 'utf8', timeout: ms || 120000 });
const inFriend = (cmd, ms) => docker(['exec', NAME, 'sh', '-c', cmd], ms);

// zip: the Linux download; line: near|far|awful|clean; rust: a Linux fh-together to run too;
// antivirus: an HTTPS-scanning antivirus was installed before anything started (intercept.sh).
function startFriend({ zip, line, rust, rebuild, work, antivirus }) {
    if (docker(['version', '--format', '{{.Server.Version}}'], 20000).status !== 0) throw new Error('Docker is not running: start Docker Desktop, then run this again.');
    if (rebuild || docker(['image', 'inspect', IMAGE], 20000).status !== 0) {
        const b = docker(['build', '-t', IMAGE, path.join(__dirname, 'farfriend')], 900000);
        if (b.status !== 0) throw new Error('docker build failed\n' + (b.stderr || '').slice(-1500));
    }
    docker(['rm', '-f', NAME], 60000);
    fs.mkdirSync(work, { recursive: true });
    const dist = fs.mkdtempSync(path.join(work, 'dist-'));
    fs.copyFileSync(zip, path.join(dist, 'friend.zip'));
    if (rust) fs.copyFileSync(rust, path.join(dist, 'fh-together'));
    const run = docker(['run', '-d', '--name', NAME, '--cap-add', 'NET_ADMIN',
        '-e', 'RELAY_IP=' + RELAY_IP, '-e', 'FAR_LINE=' + (line || 'clean'), '-e', 'ANTIVIRUS=' + (antivirus ? 1 : 0),
        '--mount', `type=bind,src=${dist},dst=/dist,readonly`,
        '--mount', `type=bind,src=${GAME},dst=/game,readonly`,
        '-p', `127.0.0.1:${PORTS.devtools}:9223`, '-p', `127.0.0.1:${PORTS.node}:8421`, '-p', `127.0.0.1:${PORTS.rust}:8431`, IMAGE], 60000);
    if (run.status !== 0) throw new Error('docker run failed: ' + run.stderr);
}

async function friendReady() {
    const started = Date.now();
    while (Date.now() - started < 300000) {
        const logs = docker(['logs', NAME], 20000);
        const out = (logs.stdout || '') + (logs.stderr || '');
        if (/entry: ready/.test(out)) return out;
        if (/entry: (no download|server did not start)/.test(out) || docker(['inspect', '-f', '{{.State.Running}}', NAME]).stdout.trim() !== 'true') {
            throw new Error('the friend\'s PC did not start:\n' + out.slice(-2000));
        }
        await sleep(2000);
    }
    throw new Error('the friend\'s PC took over 5 minutes to start');
}

function stopFriend() { docker(['rm', '-f', NAME], 60000); }

// A published Windows executable, copied into a fresh folder with a fresh profile, so
// nothing in this checkout can stand in for what it embeds.
function startHost({ exe, port, home }) {
    fs.rmSync(home, { recursive: true, force: true });
    fs.mkdirSync(path.join(home, 'data'), { recursive: true });
    const copy = path.join(home, path.basename(exe));
    fs.copyFileSync(exe, copy);
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^FH_/.test(k)));
    Object.assign(env, { PORT: String(port), FH_DATA: path.join(home, 'data'), FH_SAVES: path.join(home, 'data', 'saves'), FH_APP_ROOT: path.join(home, 'app') });
    const proc = spawn(copy, ['--serve'], { cwd: home, env, stdio: ['ignore', 'pipe', 'pipe'] });
    const out = fs.createWriteStream(path.join(home, 'host.log'));
    proc.stdout.pipe(out); proc.stderr.pipe(out);
    return new Promise((resolve, reject) => {
        let buf = '';
        proc.stdout.on('data', (d) => { buf += d; if (/open http:\/\/localhost:\d+\//.test(buf)) resolve(proc); });
        proc.on('exit', (c) => reject(new Error('host exited ' + c + ': ' + buf.slice(-500))));
        setTimeout(() => reject(new Error('host start timeout')), 30000);
    });
}

async function openFriend() {
    const browser = await puppeteer.connect({ browserURL: `http://127.0.0.1:${PORTS.devtools}`, defaultViewport: null });
    browser.pages_ = [];
    return browser;
}

// The published Linux download with this checkout's packaged files in place of its own
// (the same list tools/package.js ships), for testing a fix before it is released.
function candidateZip(released, work) {
    const ROOT = path.join(__dirname, '..');
    const tar = process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
    const stage = path.join(work, 'candidate');
    fs.rmSync(stage, { recursive: true, force: true });
    fs.mkdirSync(stage, { recursive: true });
    spawnSync(tar, ['-xf', released, '-C', stage]);
    const top = fs.readdirSync(stage)[0];
    const app = path.join(stage, top, 'app');
    if (!fs.existsSync(path.join(app, 'server.js'))) throw new Error('unexpected download layout in ' + released);
    for (const f of require('../tools/package').FILES) {
        fs.mkdirSync(path.dirname(path.join(app, f)), { recursive: true });
        fs.copyFileSync(path.join(ROOT, f), path.join(app, f));
    }
    fs.cpSync(path.join(ROOT, 'client'), path.join(app, 'client'), { recursive: true });
    fs.rmSync(path.join(app, 'client', 'mapnames.json'), { force: true });
    fs.copyFileSync(path.join(ROOT, 'play.sh'), path.join(stage, top, 'play.sh'));
    const zip = path.join(work, 'candidate-linux.zip');
    fs.rmSync(zip, { force: true });
    const r = spawnSync(tar, ['-a', '-c', '-f', zip, top], { cwd: stage, encoding: 'utf8' });
    if (r.status !== 0) throw new Error('could not zip the candidate: ' + r.stderr);
    return zip;
}

// Returns dist/FearAndHunger-Together-<version>-linux.zip when present, otherwise the newest
// semver-tagged Linux zip in dist/ (so a version bump never breaks --candidate before packaging).
function latestLinuxZip() {
    const ROOT = path.join(__dirname, '..');
    const dist = path.join(ROOT, 'dist');
    const version = require('../package.json').version;
    const exact = path.join(dist, `FearAndHunger-Together-${version}-linux.zip`);
    if (fs.existsSync(exact)) return exact;
    const found = fs.existsSync(dist)
        ? fs.readdirSync(dist)
            .map((name) => {
                const m = /^FearAndHunger-Together-(\d+)\.(\d+)\.(\d+)-linux\.zip$/.exec(name);
                return m ? { name, v: [Number(m[1]), Number(m[2]), Number(m[3])] } : null;
            })
            .filter(Boolean)
            .sort((a, b) => (b.v[0] - a.v[0]) || (b.v[1] - a.v[1]) || (b.v[2] - a.v[2]))
        : [];
    if (!found.length) throw new Error('no FearAndHunger-Together-<version>-linux.zip found in ' + dist);
    return path.join(dist, found[0].name);
}

module.exports = { IMAGE, NAME, PORTS, GAME, RELAY, RELAY_IP, docker, inFriend, startFriend, friendReady, stopFriend, startHost, openFriend, candidateZip, latestLinuxZip };
